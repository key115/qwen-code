/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: キー割り当て（キーバインド）を React の Context で UI 全体に配る仕組み。
// - KeyMatchers: 「このキー入力は○○コマンドか」を判定する関数群（例: keyMatchers[Command.SUBMIT](key)）。
// - KeyBindingConfig: 各コマンドにどのキーが割り当てられているかの設定（UI のヒント表示用）。
// Context は「props を何段も受け渡さずに、下位のコンポーネントから値を取り出せる」仕組み（DI コンテナに少し近い）。
// Provider の設置場所: packages/harness/cli/src/interactiveCli.tsx の <KeyMatchersProvider>。
// useKeyMatchers() は InputPrompt.tsx、各種 Browser/Dialog コンポーネント、text-buffer.ts などから広く呼ばれる。

import type React from 'react';
import { createContext, useContext } from 'react';
import { defaultKeyMatchers, type KeyMatchers } from '../key/keyMatchers.js';
import {
  defaultKeyBindingConfig,
  type KeyBindingConfig,
} from '../key/keyBindings.js';

export const KeyMatchersContext =
  createContext<KeyMatchers>(defaultKeyMatchers);
export const KeyBindingConfigContext = createContext<KeyBindingConfig>(
  defaultKeyBindingConfig,
);

export const KeyMatchersProvider = ({
  children,
  value,
  config = defaultKeyBindingConfig,
}: {
  children: React.ReactNode;
  value: KeyMatchers;
  config?: KeyBindingConfig;
}): React.JSX.Element => (
  <KeyBindingConfigContext.Provider value={config}>
    <KeyMatchersContext.Provider value={value}>
      {children}
    </KeyMatchersContext.Provider>
  </KeyBindingConfigContext.Provider>
);

/**
 * Hook to retrieve the currently active key matchers.
 * Defaults to defaultKeyMatchers if no provider is present, allowing tests to run without explicit wrappers.
 */
// 現在有効なキー照合ルールを取得するフック。
// プロバイダーがなければ defaultKeyMatchers を使うので、テスト用に明示的なラッパーを用意する必要はない。
export function useKeyMatchers(): KeyMatchers {
  return useContext(KeyMatchersContext);
}

/** Retrieves the bindings used by the active matcher set for UI hints. */
// UI の操作ヒントを表示するため、現在有効なキー照合ルールが使用するキー割り当てを取得する。
export function useKeyBindingConfig(): KeyBindingConfig {
  return useContext(KeyBindingConfigContext);
}
