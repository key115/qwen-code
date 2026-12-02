/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Terminal Platform Constants
 *
 * This file contains terminal-related constants used throughout the application,
 * specifically for handling keyboard inputs and terminal protocols.
 *
 * 日本語
 * 端末プラットフォームの定数。
 *
 * このファイルには、アプリケーション全体で使う端末関連の定数、特にキーボード入力と
 * 端末プロトコルの処理に関するものをまとめている。
 * 【補足】ほとんどは ui/contexts/KeypressContext.tsx（生のキー入力シーケンスの解析）で使われる。
 * CTRL_EXIT_PROMPT_DURATION_MS は ui/AppContainer.tsx と ui/opentui/exit-guard.ts、
 * VSCODE_SHIFT_ENTER_SEQUENCE は ./terminalSetup.ts で使われる。
 */

/**
 * Kitty keyboard protocol sequences for enhanced keyboard input.
 * @see https://sw.kovidgoyal.net/kitty/keyboard-protocol/
 *
 * 日本語
 * 拡張キーボード入力のための Kitty キーボードプロトコルのシーケンス。
 * 【補足】Ctrl+C は Kitty 形式では ESC [ 99 ; 5 u（99 は 'c' の文字コード、5 = 1 + Ctrl(4)）。
 * 先頭の ESC は含まず、KeypressContext 側で `${ESC}${KITTY_CTRL_C}` として比較する。
 */
export const KITTY_CTRL_C = '[99;5u';

/**
 * Kitty keyboard protocol keycodes
 *
 * 日本語
 * Kitty キーボードプロトコルのキーコード（Enter=13、テンキーの Enter=57414、Tab=9、Backspace=127）。
 */
export const KITTY_KEYCODE_ENTER = 13;
export const KITTY_KEYCODE_NUMPAD_ENTER = 57414;
export const KITTY_KEYCODE_TAB = 9;
export const KITTY_KEYCODE_BACKSPACE = 127;

/**
 * Kitty modifier decoding constants
 *
 * In Kitty/Ghostty, the modifier parameter is encoded as (1 + bitmask).
 * Some terminals also set bit 7 (i.e., add 128) when reporting event types.
 *
 * 日本語
 * Kitty の修飾キー値をデコードするための定数。
 *
 * Kitty / Ghostty では、修飾キーのパラメーターは（1 + ビットマスク）として符号化される。
 * 一部の端末は、イベント種別（押下・リピート・解放）を報告する際にビット 7 も立てる（つまり 128 を足す）。
 */
export const KITTY_MODIFIER_BASE = 1; // Base value per spec before bitmask decode （仕様上、ビットマスクをデコードする前に差し引く基準値）
export const KITTY_MODIFIER_EVENT_TYPES_OFFSET = 128; // Added when event types are included （イベント種別を含む場合に加算される値）

/**
 * Modifier bit flags for Kitty/Xterm-style parameters.
 *
 * Per spec, the modifiers parameter encodes (1 + bitmask) where:
 * - 1: no modifiers
 * - bit 0 (1): Shift
 * - bit 1 (2): Alt/Option (reported as "alt" in spec; we map to meta)
 * - bit 2 (4): Ctrl
 * - bit 3 (8): Super (Windows key / macOS Command; we map to meta)
 *
 * Some terminals add 128 to the entire modifiers field when reporting event types.
 * See: https://sw.kovidgoyal.net/kitty/keyboard-protocol/#modifiers
 *
 * 日本語
 * Kitty / Xterm 形式のパラメーターにおける修飾キーのビットフラグ。
 *
 * 仕様では、修飾キーのパラメーターは（1 + ビットマスク）を表し、各ビットの意味は次のとおり:
 * - 1: 修飾キーなし
 * - ビット 0（1）: Shift
 * - ビット 1（2）: Alt / Option（仕様では "alt" と呼ぶが、ここでは meta に対応付ける）
 * - ビット 2（4）: Ctrl
 * - ビット 3（8）: Super（Windows キー / macOS の Command。ここでは meta に対応付ける）
 *
 * 一部の端末は、イベント種別を報告する際に修飾キーのフィールド全体に 128 を足す。
 * 【補足】例: パラメーター 6 → 6 - 1 = 5 = Shift(1) + Ctrl(4)。
 */
export const MODIFIER_SHIFT_BIT = 1;
export const MODIFIER_ALT_BIT = 2;
export const MODIFIER_CTRL_BIT = 4;
export const MODIFIER_SUPER_BIT = 8;

/**
 * Timing constants for terminal interactions
 *
 * 日本語
 * 端末操作のタイミングに関する定数。
 * 【補足】Ctrl+C（や Ctrl+D）を 1 回押すと「もう一度押すと終了」と表示し、この時間（1 秒）以内に
 * 再度押されたら終了する。誤操作による終了を防ぐための猶予。
 */
export const CTRL_EXIT_PROMPT_DURATION_MS = 1000;

/**
 * VS Code terminal integration constants
 *
 * 日本語
 * VS Code の端末連携に関する定数。
 * 【補足】値はバックスラッシュ + CR + LF。./terminalSetup.ts が VS Code のキーバインド設定に書き込み、
 * Shift+Enter でこの文字列を送らせる。受信側はバックスラッシュ直後の改行を「送信ではなく改行入力」と解釈する。
 */
export const VSCODE_SHIFT_ENTER_SEQUENCE = '\\\r\n';

/**
 * Backslash + Enter detection window in milliseconds.
 * Used to detect Shift+Enter pattern where backslash
 * is followed by Enter within this timeframe.
 *
 * 日本語
 * バックスラッシュ + Enter を検出する時間枠（ミリ秒）。バックスラッシュの直後にこの時間内で Enter が
 * 続いた場合に、Shift+Enter のパターンとして検出するために使う。
 * 【補足】人間が手で \ と Enter を打つ場合は 5ms より間隔が空くので、端末が一度に送ってきた
 * VSCODE_SHIFT_ENTER_SEQUENCE と区別できる。
 */
export const BACKSLASH_ENTER_DETECTION_WINDOW_MS = 5;

/**
 * Maximum expected length of a Kitty keyboard protocol sequence.
 * Format: ESC [ <keycode> ; <modifiers> u/~
 * Example: \x1b[13;2u (Shift+Enter) = 8 chars
 * Longest reasonable: \x1b[127;15~ = 11 chars (Del with all modifiers)
 * We use 12 to provide a small buffer.
 *
 * 日本語
 * Kitty キーボードプロトコルのシーケンスとして想定する最大長。
 * 形式: ESC [ <キーコード> ; <修飾キー> u または ~
 * 例: \x1b[13;2u（Shift+Enter）= 8 文字
 * 妥当な最長: \x1b[127;15~ = 11 文字（すべての修飾キー付きの Del）
 * 少し余裕を持たせて 12 を使う。
 * 【注意: 実装との差異】この JSDoc は「12 を使う」と書いているが、実際の値は 32。すぐ下の行コメントの
 * とおり後から増やされ、JSDoc が更新されていない。
 */
// Increased to accommodate parameterized forms and occasional colon subfields
// while still being small enough to avoid pathological buffering.
//
// 日本語
// パラメーター付きの形式や、ときどき現れるコロン区切りのサブフィールドにも対応できるよう増やした。
// それでも、異常なバッファリングを避けられる程度には小さい値にしている。
// 【補足】KeypressContext は、この長さを超えても終端しないバッファを Kitty シーケンスではないとみなす。
export const MAX_KITTY_SEQUENCE_LENGTH = 32;

/**
 * Character codes for common escape sequences
 *
 * 日本語
 * よく使うエスケープシーケンスの文字コード（ESC=27、'['=91、'1'=49、'2'=50）。
 */
export const CHAR_CODE_ESC = 27;
export const CHAR_CODE_LEFT_BRACKET = 91;
export const CHAR_CODE_1 = 49;
export const CHAR_CODE_2 = 50;
