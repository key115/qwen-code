/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getAutoSkillCuratorStatus,
  restoreArchivedAutoSkill,
  runAutoSkillCurator,
  setAutoSkillPinned,
  type AutoSkillCuratorEntry,
  type AutoSkillCuratorRunResult,
  type AutoSkillCuratorStatus,
  type Config,
} from '@qwen-code/qwen-code-core';
import { t } from '../../i18n/index.js';
import type {
  CommandContext,
  MessageActionReturn,
  SlashCommand,
} from './types.js';
import { CommandKind } from './types.js';

// 【補足】このファイルの役割: スラッシュコマンド `/curator` とそのサブコマンドの定義。
// 「自動生成スキル（auto-skill）」= エージェントが作業から学習して `.qwen/skills/` に自動生成した
// プロジェクトスキルのライフサイクル（active → stale → archived）を手動で確認・操作する。
// 実処理はすべて packages/core/src/skills/skill-curator.ts の関数に委譲する。
//   /curator（または /curator status）: 状態表示
//   /curator run [--dry-run]           : 整理（stale 判定・アーカイブ）を手動実行
//   /curator pin|unpin <directory>     : 自動整理の対象外にする／戻す
//   /curator restore <directory>       : アーカイブ済みスキルを復元
// 変更系の操作は mutationGuard() で安全モード・未信頼フォルダーを拒否する。
// 組み込みコマンドとして packages/cli/src/services/BuiltinCommandLoader.ts で登録される。

// 【補足】MessageActionReturn（履歴にメッセージを表示する戻り値）を作る小さなヘルパー。
// `MessageActionReturn['messageType']` はインデックスアクセス型で、型のプロパティの型だけを取り出す
// TypeScript の構文（Java には無い）。既定値 'info' 付きの引数になっている。
function message(
  content: string,
  messageType: MessageActionReturn['messageType'] = 'info',
): MessageActionReturn {
  return { type: 'message', messageType, content };
}

// 【補足】スキルファイルを変更する操作の前に呼ぶ安全チェック。拒否する場合はエラーメッセージを返し、
// 許可する場合は undefined を返す（呼び出し側は `if (blocked) return blocked;` で早期リターンする）。
// - 安全モード（safe mode）では変更を禁止。
// - 未信頼のワークスペース（/trust していないフォルダー）でも禁止。クローンしたばかりの
//   リポジトリのスキルを勝手に動かしたり復元したりしないため。
function mutationGuard(config: Config): MessageActionReturn | undefined {
  if (config.isSafeMode()) {
    return message(
      t('Auto-skill curator changes are disabled in safe mode.'),
      'error',
    );
  }
  if (!config.isTrustedFolder()) {
    return message(
      t(
        'Auto-skill curator changes are only available in trusted workspaces. Trust this folder via `/trust` and try again.',
      ),
      'error',
    );
  }
  return undefined;
}

// 【補足】スキルの追加・移動後に SkillManager のキャッシュを更新し、変更をすぐに
// 利用可能なスキル一覧へ反映させる。`getSkillManager()?.` は SkillManager が無い場合に何もしない。
async function refreshSkillCache(config: Config): Promise<void> {
  try {
    await config.getSkillManager()?.refreshCache();
  } catch {
    // Cache refresh is best-effort. The primary mutation already succeeded,
    // so do not turn a transient refresh failure into a misleading retry.
    //
    // 日本語
    // キャッシュの再読み込みはベストエフォート（できればやる）。本来の変更はすでに成功しているので、
    // 一時的な再読み込み失敗をエラー扱いにして、誤解を招く再試行を促さないようにする。
  }
}

// 【補足】表示名。スキル名（SKILL.md の name）とディレクトリ名が同じならディレクトリ名だけ、
// 異なれば「スキル名 (ディレクトリ名)」とする。pin/restore の引数にはディレクトリ名を使うため併記する。
function displayName(entry: AutoSkillCuratorEntry): string {
  return entry.skillName === entry.directoryName
    ? entry.directoryName
    : `${entry.skillName} (${entry.directoryName})`;
}

// 【補足】`/curator status` の出力文字列を作る。最終実行時刻と各状態の件数を並べ、
// stale・ピン留め・アーカイブ済みのスキルがあれば一覧を追加する。
function formatStatus(status: AutoSkillCuratorStatus): string {
  const lines = [
    t('Auto-skill curator'),
    t('Last run: {{time}}', { time: status.lastRunAt ?? t('never') }),
    t('Active: {{count}}', { count: String(status.active.length) }),
    t('Stale: {{count}}', { count: String(status.stale.length) }),
    t('Archived: {{count}}', { count: String(status.archived.length) }),
  ];
  if (status.stale.length > 0) {
    lines.push('', t('Stale skills:'));
    lines.push(...status.stale.map((entry) => `  ${displayName(entry)}`));
  }
  const pinned = [...status.active, ...status.stale].filter(
    (entry) => entry.pinned,
  );
  if (pinned.length > 0) {
    lines.push('', t('Pinned skills:'));
    lines.push(...pinned.map((entry) => `  ${displayName(entry)}`));
  }
  if (status.archived.length > 0) {
    lines.push('', t('Archived skills:'));
    lines.push(...status.archived.map((entry) => `  ${displayName(entry)}`));
  }
  return lines.join('\n');
}

// 【補足】`/curator run` の結果を文字列にする。dryRun（試行のみ）の場合は
// 「アーカイブされる予定」として表示し、実際には何も移動していないことを示す。
// - seeded: 初めて観測されたスキル（使用記録の起点を作った）
// - skippedCollisions: アーカイブ先に同名ディレクトリがあり移動できなかったもの
// - skippedErrors: リネーム（移動）に失敗したもの
function formatRun(result: AutoSkillCuratorRunResult): string {
  const prefix = result.dryRun
    ? t('Dry run complete.')
    : t('Curator run complete.');
  const lines = [
    prefix,
    t('Checked: {{count}}', { count: String(result.checked) }),
    t('First observed: {{count}}', { count: String(result.seeded.length) }),
    t('Marked stale: {{count}}', {
      count: String(result.markedStale.length),
    }),
    t('Reactivated: {{count}}', {
      count: String(result.reactivated.length),
    }),
    t('{{verb}}: {{count}}', {
      verb: result.dryRun ? t('Would archive') : t('Archived'),
      count: String(result.archived.length),
    }),
    t('Skipped archive collisions: {{count}}', {
      count: String(result.skippedCollisions.length),
    }),
    t('Skipped rename errors: {{count}}', {
      count: String(result.skippedErrors.length),
    }),
  ];
  if (result.archived.length > 0) {
    lines.push(
      '',
      result.dryRun ? t('Archive candidates:') : t('Archived skills:'),
    );
    lines.push(...result.archived.map((name) => `  ${name}`));
  }
  if (result.skippedCollisions.length > 0) {
    lines.push('', t('Skipped archive collisions:'));
    lines.push(
      ...result.skippedCollisions.map(
        (name) =>
          `  ${name} — remove or rename .qwen/archived-skills/${name} to re-archive`,
      ),
    );
  }
  if (result.skippedErrors.length > 0) {
    lines.push('', t('Skipped rename errors:'));
    lines.push(...result.skippedErrors.map((name) => `  ${name}`));
  }
  return lines.join('\n');
}

// 【補足】状態表示の action。`/curator` 単体と `/curator status` の両方で使う（読み取り専用なので
// mutationGuard は不要）。
async function statusAction(
  context: CommandContext,
): Promise<MessageActionReturn> {
  const config = context.services.config;
  if (!config) return message(t('Config not loaded.'), 'error');
  try {
    return message(
      formatStatus(await getAutoSkillCuratorStatus(config.getProjectRoot())),
    );
  } catch (error) {
    return message(
      t('Failed to read auto-skill curator status: {{message}}', {
        message: error instanceof Error ? error.message : String(error),
      }),
      'error',
    );
  }
}

const statusCommand: SlashCommand = {
  name: 'status',
  get description() {
    return t('Show project auto-skill lifecycle status.');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: statusAction,
};

const runCommand: SlashCommand = {
  name: 'run',
  get description() {
    return t('Run project auto-skill lifecycle maintenance.');
  },
  argumentHint: '[--dry-run]',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (context, args) => {
    const config = context.services.config;
    if (!config) return message(t('Config not loaded.'), 'error');
    // 【補足】引数は空か `--dry-run` のみ受け付ける。dry-run はファイルを変更しないので
    // mutationGuard をスキップし、未信頼フォルダーでも結果を確認できる。
    const normalized = args.trim();
    if (normalized !== '' && normalized !== '--dry-run') {
      return message(t('Usage: /curator run [--dry-run]'), 'error');
    }
    if (normalized !== '--dry-run') {
      const blocked = mutationGuard(config);
      if (blocked) return blocked;
    }
    try {
      const result = await runAutoSkillCurator(config.getProjectRoot(), {
        dryRun: normalized === '--dry-run',
      });
      // 【補足】実際にアーカイブ（スキルディレクトリの移動）が起きたときだけキャッシュを更新する。
      if (!result.dryRun && result.archived.length > 0) {
        await refreshSkillCache(config);
      }
      return message(formatRun(result));
    } catch (error) {
      return message(
        t('Failed to run auto-skill curator: {{message}}', {
          message: error instanceof Error ? error.message : String(error),
        }),
        'error',
      );
    }
  },
};

const restoreCommand: SlashCommand = {
  name: 'restore',
  get description() {
    return t('Restore an archived project auto-skill.');
  },
  argumentHint: '<directory>',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (context, args) => {
    const config = context.services.config;
    if (!config) return message(t('Config not loaded.'), 'error');
    const directoryName = args.trim();
    if (!directoryName) {
      return message(t('Usage: /curator restore <directory>'), 'error');
    }
    const blocked = mutationGuard(config);
    if (blocked) return blocked;
    try {
      await restoreArchivedAutoSkill(config.getProjectRoot(), directoryName);
      await refreshSkillCache(config);
      return message(
        t('Restored auto-skill: {{name}}', { name: directoryName }),
      );
    } catch (error) {
      return message(
        t('Failed to restore auto-skill: {{message}}', {
          message: error instanceof Error ? error.message : String(error),
        }),
        'error',
      );
    }
  },
  // 【補足】引数の補完候補: アーカイブ済みスキルのディレクトリ名のうち、入力途中の文字列で始まるもの。
  // 補完でエラーを出しても入力の邪魔になるだけなので、失敗時は空配列を返す。
  completion: async (context, partialArg) => {
    const config = context.services.config;
    if (!config) return [];
    try {
      const status = await getAutoSkillCuratorStatus(config.getProjectRoot());
      return status.archived
        .map((entry) => entry.directoryName)
        .filter((name) => name.startsWith(partialArg));
    } catch {
      return [];
    }
  },
};

// 【補足】pin / unpin サブコマンドを作るファクトリー関数。`'pin' | 'unpin'` は文字列リテラルの
// ユニオン型（この 2 値しか受け付けない。Java の enum に近い使い方）。
// pinned=true ならピン留め（自動整理の対象外）、false なら解除。補完候補は、現在の状態が
// 目標と異なる（`entry.pinned !== pinned`）active/stale スキルだけに絞る。
function pinCommand(name: 'pin' | 'unpin', pinned: boolean): SlashCommand {
  return {
    name,
    get description() {
      return pinned
        ? t('Exclude an auto-skill from automatic maintenance.')
        : t('Return a pinned auto-skill to automatic maintenance.');
    },
    argumentHint: '<directory>',
    kind: CommandKind.BUILT_IN,
    supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
    action: async (context, args) => {
      const config = context.services.config;
      if (!config) return message(t('Config not loaded.'), 'error');
      const directoryName = args.trim();
      if (!directoryName) {
        return message(
          pinned
            ? t('Usage: /curator pin <directory>')
            : t('Usage: /curator unpin <directory>'),
          'error',
        );
      }
      const blocked = mutationGuard(config);
      if (blocked) return blocked;
      try {
        await setAutoSkillPinned(
          config.getProjectRoot(),
          directoryName,
          pinned,
        );
        return message(
          pinned
            ? t('Pinned auto-skill: {{name}}', { name: directoryName })
            : t('Unpinned auto-skill: {{name}}', { name: directoryName }),
        );
      } catch (error) {
        return message(
          t('Failed to update auto-skill pin: {{message}}', {
            message: error instanceof Error ? error.message : String(error),
          }),
          'error',
        );
      }
    },
    completion: async (context, partialArg) => {
      const config = context.services.config;
      if (!config) return [];
      try {
        const status = await getAutoSkillCuratorStatus(config.getProjectRoot());
        return [...status.active, ...status.stale]
          .filter((entry) => entry.pinned !== pinned)
          .map((entry) => entry.directoryName)
          .filter((directoryName) => directoryName.startsWith(partialArg));
      } catch {
        return [];
      }
    },
  };
}

const pinAutoSkillCommand = pinCommand('pin', true);
const unpinAutoSkillCommand = pinCommand('unpin', false);

// 【補足】親コマンド。サブコマンド無しで `/curator` と打った場合は statusAction を実行する。
// subCommands の解決（`/curator run` → runCommand など）はコマンドプロセッサー側が行う。
export const curatorCommand: SlashCommand = {
  name: 'curator',
  get description() {
    return t('Maintain project auto-skills based on recent use.');
  },
  argumentHint:
    '[status|run [--dry-run]|pin <directory>|unpin <directory>|restore <directory>]',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: statusAction,
  subCommands: [
    statusCommand,
    runCommand,
    pinAutoSkillCommand,
    unpinAutoSkillCommand,
    restoreCommand,
  ],
};
