/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 処理中に入力して待機キューに積んだメッセージを
// 「今すぐ送信（send now）」するショートカットの表示ラベルを決める。Composer.tsx から呼ばれる。

import { Command, type KeyBindingConfig } from '../key/keyBindings.js';
import { formatKeyBinding } from '../key/keybindingUtils.js';
import { terminalCapabilityManager } from './terminalCapabilityManager.js';

/**
 * Label for the "<key> to send now" hint under the queued-message list, or ''
 * when the hint should stay hidden.
 *
 * Lives outside constants/shortcuts.ts because keyBindings.ts imports that
 * module; importing the key tables back from there would create a cycle.
 */
// 待機メッセージの一覧の下に表示する「<key> to send now」のヒントラベル。
// 非表示にする場合は空文字列。
// keyBindings.ts が constants/shortcuts.ts をインポートするため、ここで使うキーの表を同モジュールから逆にインポートして循環依存を作らないよう、外に置いている。
export function getSendNowShortcut(
  config: KeyBindingConfig,
  canDistinguishModifiedEnter: boolean = terminalCapabilityManager.canDistinguishModifiedEnter(),
): string {
  // 【補足】canDistinguishModifiedEnter の既定値は端末能力の検出結果。引数で渡せるのはテスト用。
  // SEND_NOW に割り当てられた最初のキーだけを表示対象にする。割り当てが無ければヒント自体を出さない。
  const binding = config.get(Command.SEND_NOW)?.[0];
  if (!binding) return '';

  // A modified Enter only reaches the app when the terminal encodes the
  // modifier (Kitty protocol or modifyOtherKeys). Elsewhere it arrives as a
  // bare Enter, so advertising it would promise a key that cannot fire.
  // Any other key the user bound works everywhere and is always shown.
  // 修飾キーを伴う Enter がアプリにそのまま届くのは、端末が Kitty プロトコルまたは modifyOtherKeys で修飾キーを符号化する場合だけ。
  // それ以外では通常の Enter として届くため、実行できない操作を案内しない。
  // ユーザーが割り当てた他のキーはどこでも使えるため常に表示する。
  const isModifiedEnter =
    binding.name === 'enter' &&
    (binding.ctrl || binding.shift || binding.alt || binding.cmd);
  if (isModifiedEnter && !canDistinguishModifiedEnter) return '';

  return formatKeyBinding(binding);
}
