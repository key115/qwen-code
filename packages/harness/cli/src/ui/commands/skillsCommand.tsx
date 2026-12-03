/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CommandContext,
  type SlashCommand,
  type SlashCommandActionReturn,
  CommandKind,
} from './types.js';
import { type HistoryItemInfo, MessageType } from '../types.js';

import { getErrorMessage } from '@qwen-code/core';
import { linkSkill } from '../../utils/skillUtils.js';
import {
  requestConsentInteractive,
  skillsConsentString,
} from '../../utils/skillConsent.js';

// 【補足】このファイルの役割: `/skills` コマンドの定義。
// スキル（SKILL.md を持つ、エージェントに追加の手順・知識を与えるパッケージ）を管理する。
// - `/skills`          … スキル一覧ブラウザのダイアログ（skillBrowser）を開く。
// - `/skills link`     … ローカルのスキルディレクトリをシンボリックリンクで登録する
//                        （utils/skillUtils.ts の linkSkill()）。
// - `/skills reload`   … ディスク上のスキルを再探索し、増減をメッセージで報告する。

// 【補足】`/skills link <path> [--scope user|workspace]` の処理。
// 1. 引数を空白で分割し、先頭をリンク元パス、`--scope X` または `--scope=X` をスコープとして解釈する
//    （workspace 以外の値はすべて user 扱い）。
// 2. linkSkill() にログ出力用と同意確認用のコールバックを渡す。同意確認では、リンク対象スキルの
//    説明文を作り、確認ダイアログ（setConfirmationRequest）でユーザーに Yes/No を尋ねる。
//    外部のスキルはエージェントの振る舞いを変えるため、無断で取り込まないための安全策。
// 3. 成功したら config.reloadSkills() でスキル一覧を更新する。失敗は catch してエラー表示する。
async function linkAction(
  context: CommandContext,
  args: string,
): Promise<void | SlashCommandActionReturn> {
  const parts = args.trim().split(/\s+/);
  const sourcePath = parts[0];

  if (!sourcePath) {
    context.ui.addItem({
      type: MessageType.ERROR,
      text: 'Usage: /skills link <path> [--scope user|workspace]',
    });
    return;
  }

  let scopeArg = 'user';
  if (parts.length >= 3 && parts[1] === '--scope') {
    scopeArg = parts[2];
  } else if (parts.length >= 2 && parts[1].startsWith('--scope=')) {
    scopeArg = parts[1].split('=')[1];
  }

  const scope = scopeArg === 'workspace' ? 'workspace' : 'user';

  try {
    await linkSkill(
      sourcePath,
      scope,
      (msg) =>
        context.ui.addItem({
          type: MessageType.INFO,
          text: msg,
        }),
      async (skills, targetDir) => {
        const consentString = await skillsConsentString(
          skills,
          sourcePath,
          targetDir,
          true,
        );
        return requestConsentInteractive(
          consentString,
          context.ui.setConfirmationRequest.bind(context.ui),
        );
      },
    );

    context.ui.addItem({
      type: MessageType.INFO,
      text: `Successfully linked skills from "${sourcePath}" (${scope}).`,
    });

    if (context.services.agentContext?.config) {
      await context.services.agentContext.config.reloadSkills();
    }
  } catch (error) {
    context.ui.addItem({
      type: MessageType.ERROR,
      text: `Failed to link skills: ${getErrorMessage(error)}`,
    });
  }
}

// 【補足】`/skills reload` の処理。
// 1. 再読み込み前のスキル名集合（beforeNames）を記録する。
// 2. 100ms 経っても終わらなければ「Reloading...」の保留表示（pendingItem）を出す。
//    すぐ終わる場合に一瞬だけ表示されるのを防ぐための遅延表示。
// 3. reloadSkills() 完了後、表示していた場合は最低 500ms 見せてから消す（ちらつき防止）。
// 4. reloadCommands() でスラッシュコマンド一覧も更新する（スキルはコマンドとしても呼べるため）。
// 5. 前後の名前集合を比較し、追加数・削除数をメッセージに含めて報告する。
async function reloadAction(
  context: CommandContext,
): Promise<void | SlashCommandActionReturn> {
  const config = context.services.agentContext?.config;
  if (!config) {
    context.ui.addItem({
      type: MessageType.ERROR,
      text: 'Could not retrieve configuration.',
    });
    return;
  }

  const skillManager = config.getSkillManager();
  const beforeNames = new Set(skillManager.getSkills().map((s) => s.name));

  const startTime = Date.now();
  let pendingItemSet = false;
  const pendingTimeout = setTimeout(() => {
    context.ui.setPendingItem({
      type: MessageType.INFO,
      text: 'Reloading agent skills...',
    });
    pendingItemSet = true;
  }, 100);

  try {
    await config.reloadSkills();

    clearTimeout(pendingTimeout);
    if (pendingItemSet) {
      // If we showed the pending item, make sure it stays for at least 500ms
      // total to avoid a "flicker" where it appears and immediately disappears.
      // 保留項目を表示した場合は、すぐに消えてちらつくのを防ぐため、合計で少なくとも 500ms は表示する。
      const elapsed = Date.now() - startTime;
      const minVisibleDuration = 500;
      if (elapsed < minVisibleDuration) {
        await new Promise((resolve) =>
          setTimeout(resolve, minVisibleDuration - elapsed),
        );
      }
      context.ui.setPendingItem(null);
    }

    context.ui.reloadCommands();

    const afterSkills = skillManager.getSkills();
    const afterNames = new Set(afterSkills.map((s) => s.name));

    const added = afterSkills.filter((s) => !beforeNames.has(s.name));
    const removedCount = [...beforeNames].filter(
      (name) => !afterNames.has(name),
    ).length;

    let successText = 'Agent skills reloaded successfully.';
    const details: string[] = [];

    if (added.length > 0) {
      details.push(
        `${added.length} newly available skill${added.length > 1 ? 's' : ''}`,
      );
    }
    if (removedCount > 0) {
      details.push(
        `${removedCount} skill${removedCount > 1 ? 's' : ''} no longer available`,
      );
    }

    if (details.length > 0) {
      successText += ` ${details.join(' and ')}.`;
    }

    context.ui.addItem({
      type: 'info',
      text: successText,
      icon: '✓ ',
      color: 'green',
    } as HistoryItemInfo);
  } catch (error) {
    clearTimeout(pendingTimeout);
    if (pendingItemSet) {
      context.ui.setPendingItem(null);
    }
    context.ui.addItem({
      type: MessageType.ERROR,
      text: `Failed to reload skills: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

// 【補足】requiredStartupGates: ['commands'] は、起動時のコマンド読み込みが完了するまで
// このコマンドの実行を待たせる指定（スキル一覧はコマンド読み込みに依存するため）。
// subCommands は `/skills link` のようなサブコマンドの定義で、サブコマンド名が無い場合は親の action が動く。
export const skillsCommand: SlashCommand = {
  name: 'skills',
  description: 'Manage agent skills',
  kind: CommandKind.BUILT_IN,
  isSafeConcurrent: true,
  requiredStartupGates: ['commands'],
  subCommands: [
    {
      name: 'link',
      description:
        'Link an agent skill from a local path. Usage: /skills link <path> [--scope user|workspace]',
      kind: CommandKind.BUILT_IN,
      isSafeConcurrent: true,
      action: linkAction,
    },
    {
      name: 'reload',
      altNames: ['refresh'],
      description:
        'Reload the list of discovered skills. Usage: /skills reload',
      kind: CommandKind.BUILT_IN,
      isSafeConcurrent: true,
      action: reloadAction,
    },
  ],
  action: async (): Promise<SlashCommandActionReturn> => ({
    type: 'dialog',
    dialog: 'skillBrowser',
  }),
};
