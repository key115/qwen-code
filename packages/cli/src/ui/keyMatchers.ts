/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Key } from './hooks/useKeypress.js';
import type { KeyBinding, KeyBindingConfig } from '../config/keyBindings.js';
import { Command, defaultKeyBindings } from '../config/keyBindings.js';

/**
 * Matches a KeyBinding against an actual Key press
 * Pure data-driven matching logic
 */
function matchKeyBinding(keyBinding: KeyBinding, key: Key): boolean {
  // Either key name or sequence must match (but not both should be defined)
  let keyMatches = false;

  if (keyBinding.key !== undefined) {
    keyMatches = keyBinding.key === key.name;
  } else if (keyBinding.sequence !== undefined) {
    keyMatches = keyBinding.sequence === key.sequence;
  } else {
    // Neither key nor sequence defined - invalid binding
    return false;
  }

  if (!keyMatches) {
    return false;
  }

  // Check modifiers:
  // binding undefined = ignore this modifier
  // binding true  = modifier must be pressed (key value must be truthy)
  // binding false = modifier must NOT be pressed (key value falsy or undefined)
  //
  // Using !!key.X normalizes undefined → false so that a binding requiring
  // shift: false matches keys where shift is either false or omitted (common
  // in test mocks that construct partial Key objects).

  if (keyBinding.ctrl !== undefined && !!key.ctrl !== keyBinding.ctrl) {
    return false;
  }

  if (keyBinding.shift !== undefined && !!key.shift !== keyBinding.shift) {
    return false;
  }

  if (keyBinding.command !== undefined && !!key.meta !== keyBinding.command) {
    return false;
  }

  if (keyBinding.paste !== undefined && !!key.paste !== keyBinding.paste) {
    return false;
  }

  if (keyBinding.meta !== undefined && !!key.meta !== keyBinding.meta) {
    return false;
  }

  return true;
}

/**
 * Checks if a key matches any of the bindings for a command
 *
 * 日本語
 * キーがコマンドのいずれかの割り当てに一致するか確認する。
 */
function matchCommand(
  command: Command,
  key: Key,
  config: KeyBindingConfig = defaultKeyBindings,
): boolean {
  const bindings = config[command];
  return bindings.some((binding) => matchKeyBinding(binding, key));
}

/**
 * Key matcher function type
 */
type KeyMatcher = (key: Key) => boolean;

/**
 * Type for key matchers mapped to Command enum
 *
 * 日本語
 * Command の列挙値とキー照合関数を対応付ける型。
 */
export type KeyMatchers = {
  readonly [C in Command]: KeyMatcher;
};

/**
 * Creates key matchers from a key binding configuration
 *
 * 日本語
 * キー割り当ての設定から照合関数を作る。
 */
export function createKeyMatchers(
  config: KeyBindingConfig = defaultKeyBindings,
): KeyMatchers {
  const matchers = {} as { [C in Command]: KeyMatcher };

  for (const command of Object.values(Command)) {
    matchers[command] = (key: Key) => matchCommand(command, key, config);
  }

  return matchers as KeyMatchers;
}

/**
 * Default key binding matchers using the default configuration
 *
 * 日本語
 * 既定の設定を使ったキー割り当ての照合関数。
 */
export const keyMatchers: KeyMatchers = createKeyMatchers(defaultKeyBindings);

// Re-export Command for convenience
//
// 日本語
// 利用しやすいよう Command を再エクスポートする。
export { Command };
