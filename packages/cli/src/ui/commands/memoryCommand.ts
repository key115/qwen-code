/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド `/memory` の定義。
// - 引数なし（対話モード）: メモリ管理ダイアログを開く（type: 'dialog', dialog: 'memory'）
// - `migrate-worktree <path>`: 別のチェックアウト（git worktree 等）にあった旧プロジェクトメモリを、
//   LLM が提案する差分として現在のプロジェクトメモリへ移行する（プレビュー → 確認 → 適用 の 2 段階）。
//   本体は packages/core/src/memory/worktree-migration.ts。
// - `migrate-team`: チームメモリのメタデータ移行をバックグラウンドタスクとしてスケジュールする
//   （MemoryManager.scheduleMetadataMigration()）。
// ACP モードでは migrate-worktree だけが使える。登録先: packages/cli/src/services/BuiltinCommandLoader.ts
import type {
  CommandContext,
  MessageActionReturn,
  SlashCommand,
} from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';
import { MessageType } from '../types.js';
import { sanitizeTerminalLine } from '../utils/textUtils.js';

const MIGRATE_WORKTREE = 'migrate-worktree';

// 【補足】MessageActionReturn を作る短縮ヘルパー。
// `MessageActionReturn['messageType']` はインデックスアクセス型で、そのプロパティの型（'info' | 'error' | ...）を取り出す。
function migrationMessage(
  content: string,
  messageType: MessageActionReturn['messageType'] = 'info',
): MessageActionReturn {
  return { type: 'message', messageType, content };
}

// 【補足】`/memory migrate-worktree <path>` の本体。処理の流れ:
//   1. 前提条件チェック（管理メモリが有効・信頼済みフォルダ・仮ワークスペースでない・実行環境の制約なし・
//      確認ダイアログ関数と中断シグナルがある）。満たさなければエラー
//   2. worktree-migration.js を動的 import し、prepareWorktreeMemoryMigration() で移行計画（LLM 提案）を作る
//   3. 追加/更新するトピックファイルと衝突をプレビューとして表示し、confirmAction() でユーザーに確認
//   4. 承認されたら plan.apply() で書き込み、refreshMemoryInstruction() でシステム指示のメモリ部分を再構築
// ACP モードではエラーを 'warning' として返す（IDE 側の表示都合と思われる【推測】）。
async function migrateWorktree(
  context: CommandContext,
  source: string,
): Promise<MessageActionReturn> {
  if (!source) {
    return migrationMessage(
      t(
        'Enter one old checkout or memory directory with /memory migrate-worktree <path>.',
      ),
    );
  }
  const config = context.services.config;
  const signal = context.abortSignal;
  const errorMessageType =
    context.executionMode === 'acp' ? 'warning' : 'error';
  if (
    !config?.isManagedMemoryAvailable() ||
    !config.isTrustedFolder() ||
    config.isProvisionalWorkspace() ||
    config.getExecutionEnvironment() ||
    !context.confirmAction ||
    !signal
  ) {
    return migrationMessage(
      t(
        'Worktree memory migration requires a trusted session with managed memory and interactive confirmation.',
      ),
      errorMessageType,
    );
  }

  try {
    // 【補足】動的 import で、移行処理のモジュールは実際に使うときだけ読み込む（起動時コストを抑える）。
    const { prepareWorktreeMemoryMigration } = await import(
      '@qwen-code/qwen-code-core/memory/worktree-migration.js'
    );
    const plan = await prepareWorktreeMemoryMigration(config, source, signal);
    const conflicts = plan.conflicts.map((conflict) =>
      t('Conflict: {{conflict}}', {
        conflict: sanitizeTerminalLine(conflict),
      }),
    );
    if (plan.topics.length === 0) {
      return migrationMessage(
        [t('No project memory changes were proposed.'), ...conflicts].join(
          '\n',
        ),
      );
    }

    // 【補足】プレビューに出す文字列は LLM やファイル由来なので、sanitizeTerminalLine() で
    // ANSI エスケープや改行などを除去し、端末表示の乗っ取り（エスケープシーケンス注入）を防ぐ。
    const preview = [
      t('Source memory directory: {{path}}', {
        path: sanitizeTerminalLine(plan.source),
      }),
      t('Target memory directory: {{path}}', {
        path: sanitizeTerminalLine(plan.target),
      }),
      '',
      ...plan.topics.map(({ filename, summary, update }) =>
        update
          ? t('Update {{filename}}: {{summary}}', {
              filename,
              summary: sanitizeTerminalLine(summary),
            })
          : t('Add {{filename}}: {{summary}}', {
              filename,
              summary: sanitizeTerminalLine(summary),
            }),
      ),
      ...conflicts,
    ].join('\n');
    const title = t('Apply these project memory changes?');
    const interactive = context.executionMode === 'interactive';
    if (interactive) {
      context.ui.addItem({ type: MessageType.INFO, text: preview }, Date.now());
    }
    const confirmed = await context.confirmAction(
      interactive
        ? `${title}\n\n${t('Use Page Up or Page Down to review the preview above.')}`
        : title,
      preview,
    );
    // 【補足】キャンセル判定: ユーザーが拒否 / ESC で中断済み / beginCommit() が false（もう確定できない）。
    // beginCommit() 成功後はこのコマンドを ESC で取り消せなくなる（書き込み途中で放棄されないようにするため）。
    if (!confirmed || signal.aborted || context.beginCommit?.() === false) {
      return migrationMessage(t('Worktree memory migration cancelled.'));
    }

    await plan.apply();
    const { refreshMemoryInstruction } = await import(
      '@qwen-code/qwen-code-core/memory/refresh.js'
    );
    await refreshMemoryInstruction(config, {
      logContext: 'worktree migration',
    });
    return migrationMessage(
      t('Applied project memory changes to {{count}} topic file(s).', {
        count: String(plan.topics.length),
      }),
    );
  } catch (error) {
    if (signal.aborted) {
      return migrationMessage(t('Worktree memory migration cancelled.'));
    }
    // 【補足】ESTALE: 計画作成後に対象トピックが他から変更されていた（楽観的ロックの衝突に相当）。
    // 計画を作り直すよう案内する。
    if (
      error instanceof Error &&
      (error as NodeJS.ErrnoException).code === 'ESTALE'
    ) {
      return migrationMessage(
        t(
          'Project memory conflict. A topic changed after the plan was prepared. Prepare a new migration plan.',
        ),
        errorMessageType,
      );
    }
    return migrationMessage(
      t('Worktree memory migration failed: {{message}}', {
        message: sanitizeTerminalLine(
          error instanceof Error ? error.message : String(error),
        ),
      }),
      errorMessageType,
    );
  }
}

export const memoryCommand: SlashCommand = {
  name: 'memory',
  argumentHint: '[migrate-team | migrate-worktree <path>]',
  get description() {
    return t('Open the memory manager.');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'acp'] as const,
  action: async (context, args) => {
    const action = args.trim();
    const [subcommand] = action.split(/\s+/, 1);
    if (subcommand === MIGRATE_WORKTREE) {
      const source = action.slice(MIGRATE_WORKTREE.length).trim();
      // 【補足】パス全体が同じ種類の引用符（" または '）で囲まれていれば外す。
      // `\1` は 1 つ目のキャプチャ（開き引用符）と同じ文字で閉じていることを要求する後方参照。
      return migrateWorktree(
        context,
        source.replace(/^(["'])([\s\S]*)\1$/, '$2'),
      );
    }
    if (!action && context.executionMode !== 'acp') {
      return { type: 'dialog', dialog: 'memory' };
    }
    if (context.executionMode === 'acp') {
      return migrationMessage(t('Usage: /memory migrate-worktree <path>'));
    }
    if (action !== 'migrate-team') {
      return {
        type: 'message',
        messageType: 'error',
        content: t(
          'Usage: /memory migrate-team or /memory migrate-worktree <path>',
        ),
      };
    }
    const config = context.services.config;
    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }
    if (!config.getTeamMemoryEnabled() || !config.isTrustedFolder()) {
      return {
        type: 'message',
        messageType: 'error',
        content: t(
          'Team memory migration requires enabled team memory in a trusted project.',
        ),
      };
    }
    // 【補足】移行はバックグラウンドタスクとして予約されるだけで、ここでは完了を待たない。
    // 既に完了済みなどの理由でスキップされた場合は status='skipped' と理由が返る。
    const result = await config.getMemoryManager().scheduleMetadataMigration({
      projectRoot: config.getProjectRoot(),
      scope: 'team',
      config,
    });
    if (result.status === 'skipped') {
      return {
        type: 'message',
        messageType: 'info',
        content:
          result.skippedReason === 'complete'
            ? t('Team memory metadata is already complete.')
            : t('Team memory migration was not started: {{reason}}', {
                reason: result.skippedReason ?? 'unknown',
              }),
      };
    }
    return {
      type: 'message',
      messageType: 'info',
      content: t('Team memory migration started (task {{taskId}}).', {
        taskId: result.taskId ?? 'unknown',
      }),
    };
  },
};
