/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド `/recap` の定義。
// 現在のセッションの会話を 1 行に要約（recap）して表示する。要約の生成は
// packages/core/src/services/sessionRecap.ts の generateSessionRecap() が、メインの会話履歴を汚さない
// 別リクエスト（side query）として LLM に依頼する。
// 対話モードでは「離席中の要約（away_recap）」と同じ履歴アイテムとして表示し、それ以外のモードでは
// メッセージとして返す（非対話側の分岐も実装されているが、supportedModes を指定していない組み込みコマンドは
// packages/cli/src/services/commandUtils.ts の getEffectiveSupportedModes() により対話モードのみ扱いになる）。
import {
  type SlashCommand,
  type CommandContext,
  type SlashCommandActionReturn,
  CommandKind,
} from './types.js';
import { generateSessionRecap } from '@qwen-code/qwen-code-core';
import type { HistoryItemAwayRecap } from '../types.js';
import { t } from '../../i18n/index.js';

export const recapCommand: SlashCommand = {
  name: 'recap',
  kind: CommandKind.BUILT_IN,
  get description() {
    return t('Generate a one-line session recap now');
  },
  action: async (
    context: CommandContext,
  ): Promise<void | SlashCommandActionReturn> => {
    const { config } = context.services;
    // 【補足】呼び出し側から中断シグナルが渡されない場合は、決して発火しないダミーのシグナルを用意する
    // （以降のコードで null チェックを不要にするため）。
    const abortSignal = context.abortSignal ?? new AbortController().signal;

    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }

    // 【補足】対話モードでは、モデルのターン実行中（idle でない、または保留中アイテムがある）なら拒否する。
    // 応答途中の履歴を要約しても意味がなく、並行して LLM を呼ぶことにもなるため。
    // isIdleRef は React の ref（`.current` で最新値を読む可変の入れ物）。
    if (context.executionMode === 'interactive') {
      const turnInFlight =
        !context.ui.isIdleRef.current || context.ui.pendingItem !== null;
      if (turnInFlight) {
        return {
          type: 'message',
          messageType: 'error',
          content: t(
            'Cannot run /recap while another operation is in progress.',
          ),
        };
      }
    }

    // 【補足】失敗時や会話が短すぎる場合は null が返る（例外は投げないベストエフォート設計）。
    const recap = await generateSessionRecap(config, abortSignal);

    // 【補足】ユーザーが ESC で中断していたら、何も表示せずに終える。
    if (abortSignal.aborted) return;

    if (!recap) {
      return {
        type: 'message',
        messageType: 'info',
        content: t('Not enough conversation context for a recap yet.'),
      };
    }

    if (context.executionMode === 'interactive') {
      const item: HistoryItemAwayRecap = {
        type: 'away_recap',
        text: recap,
      };
      context.ui.addItem(item, Date.now());
      return;
    }

    return { type: 'message', messageType: 'info', content: recap };
  },
};
