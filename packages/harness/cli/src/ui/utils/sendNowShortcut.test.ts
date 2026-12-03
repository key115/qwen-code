/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: sendNowShortcut.ts の getSendNowShortcut() の単体テスト。
// 応答中に入力して待機キューに積んだメッセージを「今すぐ送信（send now）」するキーのヒント表示
// （Composer.tsx で表示）が、端末の能力とユーザーのキー割り当てに応じて正しく出し分けられるかを検証する。
// 第 2 引数 canDistinguishModifiedEnter は「端末が Ctrl+Enter と Enter を区別できるか」で、
// 本番では端末能力検出の結果が既定値として入るが、テストでは true/false を直接渡して両方を試す。

import { describe, it, expect } from 'vitest';
import {
  Command,
  defaultKeyBindingConfig,
  KeyBinding,
  type KeyBindingConfig,
} from '../key/keyBindings.js';
import { formatKeyBinding } from '../key/keybindingUtils.js';
import { getSendNowShortcut } from './sendNowShortcut.js';

// 【補足】既定のキー割り当て表をコピーし、SEND_NOW コマンドだけを指定のキーに差し替えるヘルパー。
// new Map(既存Map) でコピーするので、共有の defaultKeyBindingConfig は汚さない。
function withSendNow(bindings: KeyBinding[]): KeyBindingConfig {
  const config = new Map(defaultKeyBindingConfig);
  config.set(Command.SEND_NOW, bindings);
  return config;
}

describe('getSendNowShortcut', () => {
  // 【補足】既定の割り当て（Ctrl+Enter）は、端末が修飾付き Enter を区別できるときだけ表示される。
  it('shows Ctrl+Enter when the terminal reports modified Enter', () => {
    expect(getSendNowShortcut(defaultKeyBindingConfig, true)).toBe(
      formatKeyBinding(new KeyBinding('ctrl+enter')),
    );
  });

  // 【補足】区別できない端末では Ctrl+Enter が普通の Enter として届くので、押しても効かないキーを案内しない。
  it('hides Ctrl+Enter when the terminal cannot tell it from Enter', () => {
    expect(getSendNowShortcut(defaultKeyBindingConfig, false)).toBe('');
  });

  // 【補足】ユーザーが割り当てを空にした場合はヒント自体を出さない。
  it('hides the hint when the user unbound send-now', () => {
    expect(getSendNowShortcut(withSendNow([]), true)).toBe('');
  });

  // 【補足】Enter 以外のキー（Ctrl+G）はどの端末でも届くので、端末能力に関係なく表示する。
  it('shows a non-Enter key regardless of terminal support', () => {
    const ctrlG = new KeyBinding('ctrl+g');
    expect(getSendNowShortcut(withSendNow([ctrlG]), false)).toBe(
      formatKeyBinding(ctrlG),
    );
  });

  // 【補足】複数割り当てがある場合は先頭（ユーザーが追加したもの）を表示する。
  // 先頭が Ctrl+G なので、端末が修飾 Enter を区別できなくてもヒントが出る。
  it('uses the first binding, which is the one a user added', () => {
    const config = withSendNow([
      new KeyBinding('ctrl+g'),
      new KeyBinding('ctrl+enter'),
    ]);
    expect(getSendNowShortcut(config, false)).toBe(
      formatKeyBinding(new KeyBinding('ctrl+g')),
    );
  });
});
