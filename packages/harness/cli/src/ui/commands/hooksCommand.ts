/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /hooks スラッシュコマンドの定義。
// フック（ツール実行前後などに外部コマンドを走らせる仕組み）の管理パネル 'hookBrowser' ダイアログを開くだけの薄いコマンド。
// ダイアログの実処理は ui/hooks/slashCommandProcessor.ts の 'hookBrowser' 分岐から表示される。

import type {
  SlashCommand,
  CommandContext,
  OpenDialogActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import type { MessageActionReturn } from '@qwen-code/core';

/**
 * Open the hooks management panel
 */
// フック管理画面を開く。
function panelAction(
  context: CommandContext,
): MessageActionReturn | OpenDialogActionReturn {
  const agentContext = context.services.agentContext;
  const config = agentContext?.config;
  // 【補足】設定（Config）の読み込み前に呼ばれた場合はパネルを開けないため、エラーメッセージを返す。
  if (!config) {
    return {
      type: 'message',
      messageType: 'error',
      content: 'Config not loaded.',
    };
  }

  return { type: 'dialog', dialog: 'hookBrowser' };
}

export const hooksCommand: SlashCommand = {
  name: 'hooks',
  description: 'Open hooks management panel',
  kind: CommandKind.BUILT_IN,
  // 【補足】パネルを開くだけで会話状態を変えないので、応答ストリーミング中でも実行できる。
  isSafeConcurrent: true,
  autoExecute: true,
  action: panelAction,
};
