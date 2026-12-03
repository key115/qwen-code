/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: ブラウザーの KeyboardEvent に倣った 'keydown' イベントのクラス。
// TerminalEvent（terminal-event.ts）を継承し、events/dispatcher.ts でノード木をキャプチャー/バブリング
// しながら <Box onKeyDown> に届けるためのもの。input-event.ts の InputEvent（EventEmitter で配信、
// useInput 用）とは別系統。
// 【補足】現時点でこのフォーク内に `new KeyboardEvent(...)` を生成する箇所は見当たらない
// （型は components/Box.tsx の onKeyDown で参照される）。

import type { ParsedKey } from '../parse-keypress.js';
import { TerminalEvent } from './terminal-event.js';

/**
 * Keyboard event dispatched through the DOM tree via capture/bubble.
 *
 * Follows browser KeyboardEvent semantics: `key` is the literal character
 * for printable keys ('a', '3', ' ', '/') and a multi-char name for
 * special keys ('down', 'return', 'escape', 'f1'). The idiomatic
 * printable-char check is `e.key.length === 1`.
 */
// DOM ツリー内でキャプチャーとバブリングを通じて配信するキーイベント。
// ブラウザーの KeyboardEvent のように、表示可能なキーの key は入力文字そのもの、特殊キーの key は down、return、escape、f1 など複数文字の名前。
// 表示文字かを調べる一般的な方法は e.key.length === 1。
export class KeyboardEvent extends TerminalEvent {
  readonly key: string;
  readonly ctrl: boolean;
  readonly shift: boolean;
  readonly meta: boolean;
  readonly superKey: boolean;
  readonly fn: boolean;

  constructor(parsedKey: ParsedKey) {
    super('keydown', { bubbles: true, cancelable: true });

    this.key = keyFromParsed(parsedKey);
    this.ctrl = parsedKey.ctrl;
    this.shift = parsedKey.shift;
    this.meta = parsedKey.meta || parsedKey.option;
    this.superKey = parsedKey.super;
    this.fn = parsedKey.fn;
  }
}

// 【補足】ParsedKey からブラウザー風の key 文字列を決める。例:
// Ctrl+C → 'c'、'3' → '3'、下矢印 → 'down'（ブラウザーの 'ArrowDown' ではなく parse-keypress の名前）。
// `??` で sequence / name が undefined の場合に空文字列にしている。
function keyFromParsed(parsed: ParsedKey): string {
  const seq = parsed.sequence ?? '';
  const name = parsed.name ?? '';

  // Ctrl combos: sequence is a control byte (\x03 for ctrl+c), name is the
  // letter. Browsers report e.key === 'c' with e.ctrlKey === true.
  // Ctrl の組み合わせでは実際のシーケンスは制御バイト（Ctrl+C なら 0x03）、name は英字。
  // ブラウザーは e.key を c、e.ctrlKey を true として報告する。
  if (parsed.ctrl) return name;

  // Single printable char (space through ~, plus anything above ASCII):
  // use the literal char. Browsers report e.key === '3', not 'Digit3'.
  // 空白から ~ までと ASCII より上の文字を含む表示可能な 1 文字には、その文字をそのまま使う。
  // ブラウザーでは e.key は Digit3 ではなく 3。
  if (seq.length === 1) {
    const code = seq.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f) return seq;
  }

  // Special keys (arrows, F-keys, return, tab, escape, etc.): sequence is
  // either an escape sequence (\x1b[B) or a control byte (\r, \t), so use
  // the parsed name. Browsers report e.key === 'ArrowDown'.
  // 矢印、ファンクションキー、Return、Tab、Escape などの特殊キーでは実際の値がエスケープシーケンスまたは制御バイトなので、解析後の名前を使う。
  // ブラウザーの e.key はたとえば ArrowDown。
  return name || seq;
}
