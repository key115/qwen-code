/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /init スラッシュコマンドの定義。
// プロジェクトを解析してコンテキストファイル（例: QWEN.md）を作らせるプロンプトを生成する。
// プロンプト本体は packages/harness/core/src/commands/init.ts の performInit() が組み立て、
// 戻り値 { type: 'submit_prompt' } を ui/hooks/slashCommandProcessor.ts がモデルへ送信する。
// 対話モードでは InitModeSelector（同ディレクトリ）でモード（quick など）をユーザーに選ばせる。

import React from 'react';
import type {
  CommandContext,
  SlashCommand,
  SlashCommandActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import { performInit, type InitMode } from '@qwen-code/core';
import { InitModeSelector } from './InitModeSelector.js';

export const initCommand: SlashCommand = {
  name: 'init',
  description: 'Analyzes the project and creates a tailored context file',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  action: async (
    context: CommandContext,
    _args: string,
  ): Promise<SlashCommandActionReturn | void> => {
    const config = context.services.agentContext?.config;
    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: 'Configuration not available.',
      };
    }

    // 【補足】非対話モード（例: qwen -p "/init" のようなヘッドレス実行）ではダイアログを出せないので、
    // 確認なしで 'quick' モードのプロンプトを返す。
    if (!config.isInteractive()) {
      return performInit({
        mode: 'quick',
        contextFileName: config.getCurrentContextFileName(),
      });
    }

    // Wait for user to pick a mode via TUI before sending prompt
    // TUI でユーザーがモードを選んでからプロンプトを送る。
    // 【補足】コールバック式のダイアログを Promise で包み、await で選択結果を待てるようにしている。
    // 選択時は onSelect で選んだモード、キャンセル時は onClose で null を resolve する。
    // どちらの場合も setCustomDialog(null) でダイアログを閉じる。
    const mode = await new Promise<InitMode | null>((resolve) => {
      context.ui.setCustomDialog(
        React.createElement(InitModeSelector, {
          contextFileName: config.getCurrentContextFileName(),
          onSelect: (selected: InitMode) => {
            context.ui.setCustomDialog(null);
            resolve(selected);
          },
          onClose: () => {
            context.ui.setCustomDialog(null);
            resolve(null);
          },
        }),
      );
    });

    // 【補足】キャンセル時は何も送信せず終了する（void を返す）。
    if (mode === null) {
      return;
    }

    return performInit({
      mode,
      contextFileName: config.getCurrentContextFileName(),
    }) as SlashCommandActionReturn;
  },
};
