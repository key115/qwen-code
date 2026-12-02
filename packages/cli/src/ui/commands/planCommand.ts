/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド `/plan` の定義。
// 承認モード（ApprovalMode）を PLAN に切り替え、エージェントにツールを実行させずに分析・計画だけを行わせる。
// - `/plan`: plan モードに入る（入る前のモードは Config 側が覚えている）
// - `/plan <prompt>`: plan モードに入ったうえで、そのプロンプトを送信する（submit_prompt）
// - `/plan exit`: getPrePlanMode() で plan モードに入る前の承認モードに戻す
// Config.setApprovalMode()（packages/core/src/config/config.ts）は、派生 Config からの呼び出しや
// セッションエージェントで許可されないモードなどの場合に例外を投げるため、例外メッセージをそのままエラー表示に使う。
// 対話モード（TUI）専用。
import {
  type CommandContext,
  CommandKind,
  type SlashCommand,
  type MessageActionReturn,
  type SubmitPromptActionReturn,
} from './types.js';
import { t } from '../../i18n/index.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core';

export const planCommand: SlashCommand = {
  name: 'plan',
  get description() {
    return t('Switch to plan mode or exit plan mode');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  action: async (
    context: CommandContext,
    args: string,
  ): Promise<MessageActionReturn | SubmitPromptActionReturn> => {
    const { config } = context.services;
    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Configuration is not available.'),
      };
    }

    const trimmedArgs = args.trim();
    const currentMode = config.getApprovalMode();

    if (trimmedArgs === 'exit') {
      if (currentMode !== ApprovalMode.PLAN) {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Not in plan mode. Use "/plan" to enter plan mode first.'),
        };
      }
      try {
        config.setApprovalMode(config.getPrePlanMode());
      } catch (e) {
        return {
          type: 'message',
          messageType: 'error',
          content: (e as Error).message,
        };
      }
      return {
        type: 'message',
        messageType: 'info',
        content: t('Exited plan mode. Previous approval mode restored.'),
      };
    }

    if (currentMode !== ApprovalMode.PLAN) {
      try {
        config.setApprovalMode(ApprovalMode.PLAN);
      } catch (e) {
        return {
          type: 'message',
          messageType: 'error',
          content: (e as Error).message,
        };
      }

      // 【補足】content は文字列ではなく Part 配列（[{ text }]、@google/genai のメッセージ形式）で渡している。
      // plan モードに切り替えた直後に、このプロンプトがモデルへ送信される。
      if (trimmedArgs) {
        return {
          type: 'submit_prompt',
          content: [{ text: trimmedArgs }],
        };
      }

      return {
        type: 'message',
        messageType: 'info',
        content: t(
          'Enabled plan mode. The agent will analyze and plan without executing tools.',
        ),
      };
    }

    // Already in plan mode
    // すでに plan モードの場合（引数があればそのままプロンプトとして送信する）。
    if (trimmedArgs) {
      return {
        type: 'submit_prompt',
        content: [{ text: trimmedArgs }],
      };
    }

    return {
      type: 'message',
      messageType: 'info',
      content: t('Already in plan mode. Use "/plan exit" to exit plan mode.'),
    };
  },
};
