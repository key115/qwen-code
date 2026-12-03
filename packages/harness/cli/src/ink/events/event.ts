/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: Ink 独自イベントの最小の基底クラス。
// 「同じイベントの残りのリスナーを呼ばない」ための stopImmediatePropagation() だけを持つ。
// events/emitter.ts の EventEmitter.emit() がこのフラグを見てリスナー呼び出しを打ち切る。
// 派生クラス: click-event.ts の ClickEvent、input-event.ts の InputEvent、
// terminal-event.ts の TerminalEvent（さらに KeyboardEvent・FocusEvent などの基底）。
// フィールド名の先頭 `_` と private は、外部から直接書き換えさせないための慣習と修飾子。
export class Event {
  private _didStopImmediatePropagation = false;

  didStopImmediatePropagation(): boolean {
    return this._didStopImmediatePropagation;
  }

  stopImmediatePropagation(): void {
    this._didStopImmediatePropagation = true;
  }
}
