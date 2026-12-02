/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI の Ink UI 全体で共有する定数（UI 幅、ストリーミング描画の間引き間隔、
// ツール状態記号、アイコン、スピナーのフレーム）を定義する。
// - ICON / SPINNER_FRAMES などは Ink 版 UI と ui/opentui/ 配下の別レンダラーの両方から参照され、
//   値を一箇所にまとめることで両者の表示がずれないようにしている。
// - SHELL_COMMAND_NAME は ui/hooks/shellCommandProcessor.ts や components/messages/ToolMessage.tsx で使われる。
const EstimatedArtWidth = 59;
const BoxBorderWidth = 1;
export const BOX_PADDING_X = 1;

// Calculate width based on art, padding, and border
// ロゴアート幅・パディング・枠線からUI幅を計算する（59 + 1×2 + 1×2 ≒ 63）
export const UI_WIDTH =
  EstimatedArtWidth + BOX_PADDING_X * 2 + BoxBorderWidth * 2; // ~63

// 【補足】LLM のストリーミング応答を画面に反映する際のデバウンス（debounce、まとめて間引く）間隔（ミリ秒）。
export const STREAM_DEBOUNCE_MS = 100;

export const SHELL_COMMAND_NAME = 'Shell Command';

export const SHELL_NAME = 'Shell';

// Tool status symbols used in ToolMessage component
// ToolMessage コンポーネントで使うツール実行状態の記号
// 【補足】`as const` で各値をリテラル型として固定し、オブジェクトを読み取り専用にしている。
export const TOOL_STATUS = {
  SUCCESS: '✓',
  PENDING: 'o',
  EXECUTING: '⊷',
  CONFIRMING: '?',
  CANCELED: '-',
  ERROR: 'x',
} as const;

// Variation Selector 15 (U+FE0E) is zero-width in string-width but forces
// the terminal to render the preceding glyph in narrow (1-column) text
// presentation. This ensures CJK terminals (which would otherwise render
// East-Asian-Width "Ambiguous" glyphs as 2 columns) agree with Ink's
// layout engine (which always measures them as 1 column).
//
// 日本語
// 異体字セレクタ 15（Variation Selector 15、U+FE0E）は string-width では幅 0 として扱われるが、
// 端末に直前の記号を「狭い（1 桁）テキスト表示」で描画させる効果がある。これにより、
// 東アジアの文字幅が「曖昧（Ambiguous）」な記号を 2 桁で描画しがちな CJK（日中韓）環境の端末でも、
// 常に 1 桁として計測する Ink のレイアウトエンジンと表示幅が一致する。
// 【補足】日本語環境の端末で ◆ や ● などがずれて表示される問題への対策。
const _VS15 = '\uFE0E';
export const ICON = {
  DIAMOND: `◆${_VS15}`,
  CIRCLE_FILLED: `●${_VS15}`,
  TRIANGLE: `△${_VS15}`,
  CIRCLE_EMPTY: `○${_VS15}`,
  BULLSEYE: `◎${_VS15}`,
  REFERENCE: `※${_VS15}`,
  THEREFORE: `∴${_VS15}`,
  BECAUSE: `∵${_VS15}`,
  STAR: `★${_VS15}`,
  SPARKLE: `✳${_VS15}`,
  RADIO_FILLED: `◉${_VS15}`,
  CIRCLE_LEFT_HALF: `◐${_VS15}`,
  CHECK: `✓${_VS15}`,
  CROSS: `✖${_VS15}`,
} as const;

// cli-spinners' `dots`, the frames ink's responding spinner animates. Shared so
// a frame or rate change cannot land in one renderer only.
//
// 日本語
// cli-spinners パッケージの `dots`。Ink 版の応答中スピナーがアニメーションするフレーム列。
// 共有定数にしているのは、フレームや速度の変更が片方のレンダラー（Ink / OpenTUI）だけに
// 反映される事態を防ぐため。SPINNER_INTERVAL_MS は 1 フレームあたりの表示時間（ミリ秒）。
export const SPINNER_FRAMES = [
  '⠋',
  '⠙',
  '⠹',
  '⠸',
  '⠼',
  '⠴',
  '⠦',
  '⠧',
  '⠇',
  '⠏',
];

export const SPINNER_INTERVAL_MS = 80;

/**
 * The frame drawn while a call is parked on a confirmation: ink's
 * `LoadingIndicator` passes it as `nonRespondingDisplay`, so both renderers stop
 * animating and show this one instead. Shared so the value cannot drift.
 *
 * 日本語
 * ツール呼び出しがユーザー確認待ちで止まっている間に描画するフレーム。Ink の `LoadingIndicator`
 * （components/LoadingIndicator.tsx）がこれを `nonRespondingDisplay` として渡すため、両レンダラーとも
 * アニメーションを止めてこの 1 フレームを表示する。値がずれないよう共有している。
 */
export const WAITING_SPINNER_FRAME = '⠏';
