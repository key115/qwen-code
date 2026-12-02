/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/skills` コマンドの定義。スキル（SKILL.md で定義される再利用可能な手順書）の
// 管理パネル（'skills_manage' ダイアログ）を開く。
// - 対話モード: ダイアログを開く（閲覧・検索・有効/無効の切替・起動をダイアログ側で行う）。
// - ACP モード: ダイアログを描画できないため、読み取り専用のスキル一覧テキストを返す。
// スキルの取得は Config.getSkillManager()（packages/core のスキル管理）経由。

import {
  CommandKind,
  type CommandContext,
  type SlashCommand,
  type SlashCommandActionReturn,
} from './types.js';
import { MessageType } from '../types.js';
import { t } from '../../i18n/index.js';
import { normalizeSkillPriority } from '@qwen-code/qwen-code-core';
import { skillOriginLabel } from '../utils/skill-level-label.js';

export const skillsCommand: SlashCommand = {
  name: 'skills',
  get description() {
    return t('Open the skills panel (browse, search, toggle, pick).');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'acp'] as const,
  // Accepting `/skills` from the auto-completion popup (e.g. typing
  // `/skil<Enter>`) submits immediately rather than inserting `/skills `
  // and forcing a second Enter — `/skills` has no required arg, the bare
  // action just opens the dialog. See `SlashCommand.submitOnAccept`.
  //
  // 日本語
  // 自動補完ポップアップから `/skills` を確定すると（例: `/skil<Enter>`）、`/skills ` を挿入して
  // もう一度 Enter を押させるのではなく即座に送信する。`/skills` には必須引数がなく、
  // 引数なしの action はダイアログを開くだけだから。`SlashCommand.submitOnAccept` を参照。
  submitOnAccept: true,
  action: async (
    context: CommandContext,
  ): Promise<void | SlashCommandActionReturn> => {
    // `/skills` is dialog-only. Any trailing args are ignored — the dialog
    // is the single entry for browsing, search, toggle, and skill launch.
    //
    // 日本語
    // `/skills` はダイアログ専用。後ろに続く引数はすべて無視する。閲覧・検索・切替・スキル起動は
    // すべてダイアログが唯一の入口になる。
    const skillManager = context.services.config?.getSkillManager();
    if (!skillManager) {
      // 【補足】対話モードでは履歴に直接エラー行を追加して何も返さない（void）。それ以外のモードでは
      // 履歴 UI が無いので、'message' アクションとして返して呼び出し側に表示を任せる。
      if (context.executionMode === 'interactive') {
        context.ui.addItem(
          {
            type: MessageType.ERROR,
            text: t('Could not retrieve skill manager.'),
          },
          Date.now(),
        );
        return;
      }
      return {
        type: 'message' as const,
        messageType: 'error' as const,
        content: t('Could not retrieve skill manager.'),
      };
    }

    if (context.executionMode === 'interactive') {
      return { type: 'dialog', dialog: 'skills_manage' };
    }

    // ACP / non-interactive: dialog can't render; fall back to a read-only
    // listing so users in those contexts still get something useful from
    // the bare command.
    //
    // 日本語
    // ACP / 非対話モード: ダイアログを描画できないので、読み取り専用の一覧表示にフォールバックする。
    // そうした環境のユーザーも、引数なしのコマンドから有用な情報を得られるようにするため。
    // 【補足】絞り込みは 2 段階: (1) ユーザーが呼び出せるスキル（userInvocable !== false）、
    // (2) 設定（skills.disabled）で無効化されていないスキル。0 件になった理由ごとに案内文を変える。
    const skills = await skillManager.listSkills();
    const userInvocableSkills = skills.filter(
      (skill) => skill.userInvocable !== false,
    );
    const visibleSkills = userInvocableSkills.filter(
      (skill) => context.services.config?.isSkillEnabled(skill) ?? true,
    );
    if (visibleSkills.length === 0) {
      const content =
        skills.length > 0 && userInvocableSkills.length === 0
          ? t('All skills are marked as non-user-invocable.')
          : userInvocableSkills.length === 0
            ? t('No skills are currently available.')
            : t(
                'All available skills are disabled. Edit ~/.qwen/settings.json or .qwen/settings.json (skills.disabled) to re-enable.',
              );
      return {
        type: 'message' as const,
        messageType: 'info' as const,
        content,
      };
    }
    // 【補足】優先度（priority）の降順、同じなら名前の昇順で並べる。`||` は左辺が 0（同順位）のときだけ
    // 右辺の比較結果を使う、比較関数の連結によく使われる書き方。[...arr] で元配列を変えずにコピーしてからソートする。
    const sortedSkills = [...visibleSkills].sort(
      (a, b) =>
        normalizeSkillPriority(b.priority) -
          normalizeSkillPriority(a.priority) || a.name.localeCompare(b.name),
    );
    // 【補足】説明文を 1 行にまとめ、max 文字を超える場合は末尾を「…」にして切り詰める。
    const sanitize = (text: string, max: number): string => {
      const oneLine = text.replace(/[\r\n]+/g, ' ').trim();
      return oneLine.length <= max
        ? oneLine
        : `${oneLine.slice(0, Math.max(0, max - 1))}…`;
    };
    const lines = sortedSkills.map(
      (s) =>
        `  - ${s.name}${s.description ? `  ${sanitize(s.description, 80)}` : ''}` +
        `${s.level ? `  ${skillOriginLabel(s)}` : ''}`,
    );
    return {
      type: 'message' as const,
      messageType: 'info' as const,
      content: `${t('Available skills:')}\n\n${lines.join('\n')}`,
    };
  },
};
