/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Key } from '../hooks/useKeypress.js';
import type { KeyBindingConfig } from './keyBindings.js';
import {
  Command,
  defaultKeyBindingConfig,
  loadCustomKeybindings,
} from './keyBindings.js';

// 【補足】このファイルの役割: keyBindings.ts の対応表（Command → KeyBinding[]）から、
// 「Command ごとの照合関数」の表（KeyMatchers）を作る。UI コンポーネントは
// `keyMatchers[Command.SUBMIT](key)` のように書くだけで、そのキーが送信操作かを判定できる。
// - 起動時: interactiveCli.tsx が loadKeyMatchers() でユーザー設定込みの表を作る。
// - 実行時: ui/hooks/useKeyMatchers.tsx の useKeyMatchers() フック経由で各コンポーネントが参照する
//   （例: ui/components/shared/text-buffer.ts、ModelSelector.tsx）。

/**
 * Checks if a key matches any of the bindings for a command
 */
// キーがコマンドのいずれかの割り当てに一致するか確認する。
function matchCommand(
  command: Command,
  key: Key,
  config: KeyBindingConfig = defaultKeyBindingConfig,
): boolean {
  const bindings = config.get(command);
  if (!bindings) return false;
  return bindings.some((binding) => binding.matches(key));
}

/**
 * Key matcher function type
 */
// キーを照合する関数の型。
type KeyMatcher = (key: Key) => boolean;

/**
 * Type for key matchers mapped to Command enum
 */
// Command の列挙値とキー照合関数を対応付ける型。
// 【補足】`[C in Command]` は TypeScript のマップ型（mapped type）。Command の全値をキーとして持つ
// オブジェクト型を自動生成する。Java でいえば EnumMap<Command, Predicate<Key>> を型レベルで表したもの。
export type KeyMatchers = {
  readonly [C in Command]: KeyMatcher;
};

/**
 * Creates key matchers from a key binding configuration
 */
// キー割り当ての設定から照合関数を作る。
export function createKeyMatchers(
  config: KeyBindingConfig = defaultKeyBindingConfig,
): KeyMatchers {
  // 【補足】空オブジェクトを `as` で型アサーション（キャスト）し、直後のループで全 Command 分を埋める。
  // 各照合関数はクロージャーとして config を捕捉するため、後から設定を差し替えるには表ごと作り直す。
  const matchers = {} as { [C in Command]: KeyMatcher };

  for (const command of Object.values(Command)) {
    matchers[command] = (key: Key) => matchCommand(command, key, config);
  }

  return matchers as KeyMatchers;
}

/**
 * Default key binding matchers using the default configuration
 */
// 既定の設定を使ったキー割り当ての照合関数。
export const defaultKeyMatchers: KeyMatchers = createKeyMatchers(
  defaultKeyBindingConfig,
);

// Re-export Command for convenience
// 利用しやすいよう Command を再エクスポートする。
export { Command };

/**
 * Loads and creates key matchers including user customizations.
 */
// ユーザーのカスタム設定を含めてキー割り当てを読み込み、照合関数を作る。
export async function loadKeyMatchers(): Promise<{
  matchers: KeyMatchers;
  config: KeyBindingConfig;
  errors: string[];
}> {
  // 【補足】contextOverrides（コンテキスト別の新方式の割り当て）はここでは使わないため、
  // 先頭が `_` の変数名に受けて「意図的に未使用」であることを示している。
  const {
    config,
    contextOverrides: _contextOverrides,
    errors,
  } = await loadCustomKeybindings();
  return {
    matchers: createKeyMatchers(config),
    config,
    errors,
  };
}
