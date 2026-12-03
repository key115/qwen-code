/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 端末から届くマウスイベントのエスケープシーケンス
// （例: ESC [ < 0 ; 10 ; 5 M）を識別するための定数と判定関数。
// 端末は標準入力にキー入力とマウスイベントを混ぜて送ってくるため、キー入力処理側
// （mouse.ts や hooks/useKeypress 系）が「このバイト列はマウスイベント（の途中）か」を判断するのに使う。
// SGR 方式（ESC [ < ...）は座標を 10 進数文字列で送る新しい形式、X11 方式（ESC [ M + 3 バイト）は
// 座標を 1 バイトずつ送る古い形式。

export const ESC = '\u001B';
export const SGR_EVENT_PREFIX = `${ESC}[<`;
export const X11_EVENT_PREFIX = `${ESC}[M`;

// eslint-disable-next-line no-control-regex
export const SGR_MOUSE_REGEX = /^\x1b\[<(\d+);(\d+);(\d+)([mM])/; // SGR mouse events（SGR 方式のマウスイベント。）
// X11 is ESC [ M followed by 3 bytes.
// X11 の形式は ESC、開き角括弧、M の後に 3 バイトが続く。
// eslint-disable-next-line no-control-regex
export const X11_MOUSE_REGEX = /^\x1b\[M([\s\S]{3})/;

// 【補足】バッファーが SGR マウスシーケンスになり得るかを判定する。
// 入力はチャンク（断片）で届くので「ESC [」までしか来ていない段階でも true を返し、
// 続きのバイトを待ってから解釈するために使う。空文字列も「これから来るかもしれない」ので true。
export function couldBeSGRMouseSequence(buffer: string): boolean {
  if (buffer.length === 0) return true;
  // Check if buffer is a prefix of a mouse sequence starter
  // バッファーがマウスシーケンスの開始部分の途中までと一致するかを調べる。
  if (SGR_EVENT_PREFIX.startsWith(buffer)) return true;
  // Check if buffer is a mouse sequence prefix
  // バッファーがマウスシーケンスの先頭部分かを調べる。
  if (buffer.startsWith(SGR_EVENT_PREFIX)) return true;

  return false;
}

// 【補足】SGR と X11 の両方式について、マウスシーケンス（の途中）になり得るかを判定する。
// mouse.ts から呼ばれ、マウス入力をキー入力と誤解釈しないためのバッファリング判断に使われる。
export function couldBeMouseSequence(buffer: string): boolean {
  if (buffer.length === 0) return true;

  // Check SGR prefix
  // SGR 方式の接頭部を調べる。
  if (
    SGR_EVENT_PREFIX.startsWith(buffer) ||
    buffer.startsWith(SGR_EVENT_PREFIX)
  )
    return true;
  // Check X11 prefix
  // X11 方式の接頭部を調べる。
  if (
    X11_EVENT_PREFIX.startsWith(buffer) ||
    buffer.startsWith(X11_EVENT_PREFIX)
  )
    return true;

  return false;
}
