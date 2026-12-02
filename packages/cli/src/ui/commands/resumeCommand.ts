/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/resume`（別名 `/continue`）コマンドの定義。過去のセッションを再開する。
// 引数によって 'resume' ダイアログへの渡し方を変える:
// - 引数なし: セッション選択画面を開く。
// - セッション ID（UUID 形式）: 存在すれば、そのセッションを直接指定してダイアログ処理へ渡す。
// - それ以外: カスタムタイトル（/rename で付けた名前）として検索し、1 件ならそれを、複数なら候補だけの選択画面を開く。
// 実際の再開処理は slashCommandProcessor.ts の case 'dialog' 内の 'resume' 分岐が受け持つ。

import type { SlashCommand, SlashCommandActionReturn } from './types.js';
import { CommandKind } from './types.js';
import { isValidSessionId } from '../../config/config.js';
import { t } from '../../i18n/index.js';

export const resumeCommand: SlashCommand = {
  name: 'resume',
  altNames: ['continue'],
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  get description() {
    return t('Resume a previous session');
  },
  action: async (context, args): Promise<SlashCommandActionReturn> => {
    const arg = args.trim();

    // No argument — show picker
    // 引数なし — 選択画面を表示する。
    if (!arg) {
      return { type: 'dialog', dialog: 'resume' };
    }

    const { config } = context.services;
    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config is not available.'),
      };
    }

    // Try as session UUID
    // セッションの UUID として試す。
    if (isValidSessionId(arg)) {
      const sessionService = config.getSessionService();
      const exists = await sessionService.sessionExists(arg);
      if (exists) {
        return { type: 'dialog', dialog: 'resume', sessionId: arg };
      }
      return {
        type: 'message',
        messageType: 'error',
        content: t('No session found with ID "{{id}}".', { id: arg }),
      };
    }

    // Try as custom title
    // カスタムタイトルとして試す。
    const sessionService = config.getSessionService();
    const matches = await sessionService.findSessionsByTitle(arg);

    if (matches.length === 1) {
      return {
        type: 'dialog',
        dialog: 'resume',
        sessionId: matches[0].sessionId,
      };
    }

    if (matches.length > 1) {
      // Multiple matches — show picker with only the matching sessions
      // 複数一致 — 一致したセッションだけを並べた選択画面を表示する。
      return { type: 'dialog', dialog: 'resume', matchedSessions: matches };
    }

    return {
      type: 'message',
      messageType: 'error',
      content: t('No session found with title "{{title}}".', { title: arg }),
    };
  },
};
