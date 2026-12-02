/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Key } from './hooks/useKeypress.js';
import type { KeyBinding, KeyBindingConfig } from '../config/keyBindings.js';
import { Command, defaultKeyBindings } from '../config/keyBindings.js';

// 【補足】このファイルの役割: キー入力（useKeypress が生成する Key オブジェクト）が、
// config/keyBindings.ts で定義された「コマンド → キー割り当て」のどれに一致するかを判定する。
// 判定ロジックはデータ駆動で、割り当ての定義だけを変えれば挙動が変わる。
// エクスポートされた keyMatchers は ui/components/shared/TextInput.tsx、
// ui/components/shared/ScrollableList.tsx などから keyMatchers[Command.XXX](key) の形で使われる。

/**
 * Matches a KeyBinding against an actual Key press
 * Pure data-driven matching logic
 *
 * 日本語
 * 1 つのキー割り当て（KeyBinding）が実際のキー押下（Key）に一致するかを判定する。
 * 純粋にデータ駆動の照合ロジック。
 */
function matchKeyBinding(keyBinding: KeyBinding, key: Key): boolean {
  // Either key name or sequence must match (but not both should be defined)
  // キー名またはシーケンス（端末が送る生の文字列）のどちらかが一致する必要がある（両方を定義すべきではない）。
  let keyMatches = false;

  if (keyBinding.key !== undefined) {
    keyMatches = keyBinding.key === key.name;
  } else if (keyBinding.sequence !== undefined) {
    keyMatches = keyBinding.sequence === key.sequence;
  } else {
    // Neither key nor sequence defined - invalid binding
    // key も sequence も定義されていない — 不正な割り当てとして常に不一致を返す。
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
  //
  // 日本語
  // 修飾キーの確認:
  // 割り当て側が undefined = この修飾キーは無視する
  // 割り当て側が true  = 修飾キーが押されている必要がある（Key 側の値が truthy）
  // 割り当て側が false = 修飾キーが押されていてはならない（Key 側の値が falsy か undefined）
  //
  // !!key.X で undefined を false に正規化することで、shift: false を要求する割り当てが、
  // shift が false の Key にも省略された Key にも一致する（テストのモックで部分的な Key
  // オブジェクトを作る場合によくある）。
  // 【補足】command と meta はどちらも key.meta と比較している点に注意（macOS の Cmd キーも
  // 端末上では meta として届くため、と【推測】）。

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
 *
 * 日本語
 * キー照合関数の型（Key を受け取り一致するかを boolean で返す）。
 */
type KeyMatcher = (key: Key) => boolean;

/**
 * Type for key matchers mapped to Command enum
 *
 * 日本語
 * Command の列挙値とキー照合関数を対応付ける型。
 */
// 【補足】[C in Command] はマップ型（mapped type）。Command 列挙の全メンバーをキーに持つ
// オブジェクト型を生成する。Java の EnumMap<Command, KeyMatcher> を型レベルで表したもの。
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
  // 【補足】空オブジェクトを as で型付けし、直後のループで全 Command を埋める。
  // 各関数は config をクロージャで捕捉するため、カスタム設定ごとに独立した照合関数群になる。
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
