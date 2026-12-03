/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandContext } from '../commands/types.js';
import type { ExtensionUpdateAction } from '../state/extensions.js';

/**
 * Creates a UI context object with no-op functions.
 * Useful for non-interactive environments where UI operations
 * are not applicable.
 */
// 呼んでも何も起きない関数を持つ UI コンテキストを作る。
// UI 操作を適用できない非対話環境で使う。
// 【補足】このファイルの役割: スラッシュコマンドは本来 TUI の画面操作（CommandContext['ui']）を呼ぶ前提で書かれている。
// 非対話モード（qwen -p "..." のように 1 回だけ実行して終わるモード）でも同じコマンドを動かせるよう、
// 画面操作をすべて空実装に置き換えたオブジェクトを返す。呼び出し元: nonInteractiveCliCommands.ts。
// 【注意: 実装との差異】「何も起きない関数」とあるが、addItem だけは例外で、text を持つ項目を
// error/warning なら標準エラー出力（stderr）、info なら標準出力（stdout）に書き出す（それ以外の type は捨てる）。
// 【補足】`CommandContext['ui']` は型の一部を取り出すインデックスアクセス型。引数名の先頭の `_` は「使わない引数」の慣習。
export function createNonInteractiveUI(): CommandContext['ui'] {
  return {
    addItem: (item, _timestamp) => {
      if ('text' in item && item.text) {
        if (item.type === 'error') {
          process.stderr.write(`Error: ${item.text}\n`);
        } else if (item.type === 'warning') {
          process.stderr.write(`Warning: ${item.text}\n`);
        } else if (item.type === 'info') {
          process.stdout.write(`${item.text}\n`);
        }
      }
      return 0;
    },
    updateItem: () => {},
    clear: () => {},
    setDebugMessage: (_message) => {},
    loadHistory: (_newHistory) => {},
    resumeSession: async (_resumedSessionData, _postLoadInput) => false,
    pendingItem: null,
    setPendingItem: (_item) => {},
    toggleCorgiMode: () => {},
    toggleDebugProfiler: () => {},
    toggleVimEnabled: async () => false,
    reloadCommands: () => {},
    openAgentConfigDialog: () => {},
    extensionsUpdateState: new Map(),
    dispatchExtensionStateUpdate: (_action: ExtensionUpdateAction) => {},
    addConfirmUpdateExtensionRequest: (_request) => {},
    setConfirmationRequest: (_request) => {},
    removeComponent: () => {},
    removeFullScreenComponent: () => {},
    setFullScreenComponent: (_content) => {},
    viewWorkflowSessions: () => {},
    setCustomDialog: () => {},
    fullScreenPanel: {
      open: () => {},
      close: () => {},
      toggle: () => {},
      register: () => {},
      unregister: () => {},
      isOpen: () => false,
    },
    toggleShortcutsHelp: () => {},
    // 【補足】登録すると「解除関数」を返す API なので、空実装でも空の解除関数を返す形にしている。
    registerCancellable: () => () => {},
  };
}
