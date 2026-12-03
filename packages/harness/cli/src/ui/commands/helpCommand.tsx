/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /help スラッシュコマンドの定義。
// アプリの使い方とキーボードショートカットを一覧表示する Help コンポーネントを開く。
// コマンドは packages/harness/cli/src/services/BuiltinCommandLoader.ts で組み込みコマンドとして登録され、
// 戻り値 { type: 'custom_dialog', component } は ui/hooks/slashCommandProcessor.ts が受け取って画面に表示する。
// .tsx なのは、action 内で JSX（<Help ... />）を直接書いて React 要素を返すため。

import { CommandKind, type SlashCommand } from './types.js';
import { Help } from '../components/Help.js';

export const helpCommand: SlashCommand = {
  name: 'help',
  kind: CommandKind.BUILT_IN,
  description: 'Show application help and keyboard shortcuts',
  autoExecute: true,
  // 【補足】Help の onClose で context.ui.removeComponent() を呼び、表示中のダイアログを閉じて入力欄に戻す。
  action: async (context) => ({
    type: 'custom_dialog',
    component: <Help onClose={() => context.ui.removeComponent()} />,
  }),
};
