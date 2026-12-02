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
