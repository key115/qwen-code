/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 開発者向けデバッグ用スラッシュコマンドの定義。
// キー入力のルーティング（どの画面・ダイアログがキー入力を受け取るか）を調べるため、
// components/KeyboardDebugPanel.tsx を mode="contexts" で開き、キー入力コンテキストの一覧（有効/無効・優先順位）だけ表示する。
// isDevelopment（NODE_ENV === 'development'）のときだけコマンドオブジェクトを作り、それ以外は null。
// services/BuiltinCommandLoader.ts も isDevelopment のときだけ登録するので、通常の利用者には見えない。

import { isDevelopment } from '../../installation/source.js';
import { CommandKind, type SlashCommand } from './types.js';
import { KeyboardDebugPanel } from '../components/KeyboardDebugPanel.js';

/**
 * /keyboard-contexts — Phase 3, Step 3.4 debug command.
 *
 * Shows a compact view of all 15 keyboard contexts with their
 * active/inactive state and layer priority. Lighter alternative
 * to /keyboard-debug when you only need to see context states.
 *
 * Only available in development builds.
 */
// /keyboard-contexts は開発ビルド専用のデバッグコマンド（フェーズ 3、ステップ 3.4）。
// 15 個のキー入力コンテキストの有効・無効とレイヤーの優先順位を簡潔に表示する。
// 状態だけを確認する場合は /keyboard-debug より表示量が少ない。
export const keyboardContextsCommand: SlashCommand | null = isDevelopment
  ? {
      name: 'keyboard-contexts',
      kind: CommandKind.BUILT_IN,
      isSafeConcurrent: true,
      description: 'Show all keyboard contexts and their active/inactive state',
      autoExecute: true,
      // 【補足】hidden: true でコマンド一覧や補完候補には出さない（名前を直接入力すれば実行できる）。
      hidden: true,
      action: (context) => ({
        type: 'custom_dialog',
        component: (
          <KeyboardDebugPanel
            mode="contexts"
            onClose={() => context.ui.removeComponent()}
          />
        ),
      }),
    }
  : null;
