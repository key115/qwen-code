/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

/**
 * ANSI Parser Module
 *
 * A semantic ANSI escape sequence parser inspired by ghostty, tmux, and iTerm2.
 *
 * Key features:
 * - Semantic output: produces structured actions, not string tokens
 * - Streaming: can parse input incrementally via Parser class
 * - Style tracking: maintains text style state across parse calls
 * - Comprehensive: supports SGR, CSI, OSC, ESC sequences
 *
 * Usage:
 *
 * ```typescript
 * import { Parser } from './termio.js'
 *
 * const parser = new Parser()
 * const actions = parser.feed('\x1b[31mred\x1b[0m')
 * // => [{ type: 'text', graphemes: [...], style: { fg: { type: 'named', name: 'red' }, ... } }]
 * ```
 */
// ANSI パーサーモジュール
//
// ghostty、tmux、iTerm2 を参考にした、意味を解釈する（semantic）ANSI エスケープシーケンスパーサー。
//
// 主な特徴:
// - 意味ベースの出力: 文字列トークンではなく、構造化されたアクション（Action）を生成する
// - ストリーミング: Parser クラスで入力を少しずつ（インクリメンタルに）解析できる
// - スタイル追跡: feed() の呼び出しをまたいでテキストスタイルの状態を保持する
// - 網羅性: SGR、CSI、OSC、ESC の各シーケンスに対応する
//
// 使い方は上のコード例を参照（赤色の 'red' という文字列を解析すると、前景色 red のテキストアクションが得られる）。
//
// 【補足】このファイルの役割: termio/ 配下（parser.ts, types.ts）の公開 API をまとめて再エクスポートする
// バレル（barrel）ファイル。現時点では各モジュールは termio/parser.js などを直接 import しており
// （例: packages/harness/cli/src/ink/components/Ansi.tsx）、このファイル経由の import は見当たらない。
// 【補足】`export type { ... }` は型だけを再エクスポートする構文で、コンパイル後の JavaScript からは消える
// （verbatimModuleSyntax 有効時は型と値の export を区別して書く必要がある）。

// Parser
// 解析を行う Parser クラス。
export { Parser } from './termio/parser.js';
// Types
// 型
export type {
  Action,
  Color,
  CursorAction,
  CursorDirection,
  EraseAction,
  Grapheme,
  LinkAction,
  ModeAction,
  NamedColor,
  ScrollAction,
  TextSegment,
  TextStyle,
  TitleAction,
  UnderlineStyle,
} from './termio/types.js';
// 【補足】値（関数）の再エクスポート。colorsEqual / stylesEqual は色・スタイルの等価比較、defaultStyle は初期スタイルを生成する関数。
export { colorsEqual, defaultStyle, stylesEqual } from './termio/types.js';
