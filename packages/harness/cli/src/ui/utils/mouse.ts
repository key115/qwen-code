/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { enableMouseEvents, disableMouseEvents } from '@qwen-code/core';
import {
  SGR_MOUSE_REGEX,
  X11_MOUSE_REGEX,
  SGR_EVENT_PREFIX,
  X11_EVENT_PREFIX,
  couldBeMouseSequence as inputCouldBeMouseSequence,
} from './input.js';

// 【補足】このファイルの役割: 端末から標準入力に届くマウスのエスケープシーケンス（SGR 形式・X11 形式）を
// 解析し、「左クリック」「ホイール上」などの MouseEvent オブジェクトに変換する。
// 呼び出し元: ui/contexts/KeypressContext.tsx（入力バイト列からマウス部分を切り出す）、
// ui/contexts/MouseContext.tsx（マウスイベントを購読しているコンポーネントへ配信する）。
// マウス報告の有効化・無効化（enableMouseEvents/disableMouseEvents）は core の実装を再エクスポートしている。

export type MouseEventName =
  | 'left-press'
  | 'left-release'
  | 'right-press'
  | 'right-release'
  | 'middle-press'
  | 'middle-release'
  | 'scroll-up'
  | 'scroll-down'
  | 'scroll-left'
  | 'scroll-right'
  | 'move'
  | 'double-click';

export interface MouseEvent {
  name: MouseEventName;
  col: number;
  row: number;
  shift: boolean;
  meta: boolean;
  ctrl: boolean;
  button: 'left' | 'middle' | 'right' | 'none';
  /**
   * Set to `true` by a handler to signal that this event has been consumed.
   * Subsequent handlers should check this flag and skip processing when set.
   */
  // イベントを処理したハンドラーが true に設定する。
  // 後続のハンドラーはこのフラグを確認し、設定済みなら処理を省く。
  handled?: boolean;
}

// 【補足】ハンドラーの戻り値 boolean は「処理した」ことを示す用途【推測】（void でもよい）。
export type MouseHandler = (event: MouseEvent) => void | boolean;

export function getMouseEventName(
  buttonCode: number,
  isRelease: boolean,
): MouseEventName | null {
  // 【補足】ボタンコードはビットフィールド: 下位 2 ビット = ボタン（0 左 / 1 中 / 2 右 / 3 解放）、
  // 4 = Shift、8 = Meta、16 = Ctrl、32 = 移動（ドラッグ含む）、64 = ホイール。
  // 例: 64 = ホイール上、65 = ホイール下、66/67 = 横スクロール、32 = 左ボタンを押したままの移動。
  const isMove = (buttonCode & 32) !== 0;

  if (buttonCode === 66) {
    return 'scroll-left';
  } else if (buttonCode === 67) {
    return 'scroll-right';
  } else if ((buttonCode & 64) === 64) {
    if ((buttonCode & 1) === 0) {
      return 'scroll-up';
    } else {
      return 'scroll-down';
    }
  } else if (isMove) {
    return 'move';
  } else {
    const button = buttonCode & 3;
    const type = isRelease ? 'release' : 'press';
    switch (button) {
      case 0:
        return `left-${type}`;
      case 1:
        return `middle-${type}`;
      case 2:
        return `right-${type}`;
      default:
        return null;
    }
  }
}

function getButtonFromCode(code: number): MouseEvent['button'] {
  const button = code & 3;
  switch (button) {
    case 0:
      return 'left';
    case 1:
      return 'middle';
    case 2:
      return 'right';
    default:
      return 'none';
  }
}

// 【補足】SGR 形式（ESC [ < ボタン ; 列 ; 行 M/m）を解析する。末尾が M なら押下、m なら解放。
// 戻り値の length は消費したバイト数で、呼び出し側が入力バッファから取り除くのに使う。
export function parseSGRMouseEvent(
  buffer: string,
): { event: MouseEvent; length: number } | null {
  const match = buffer.match(SGR_MOUSE_REGEX);

  if (match) {
    const buttonCode = parseInt(match[1], 10);
    const col = parseInt(match[2], 10);
    const row = parseInt(match[3], 10);
    const action = match[4];
    const isRelease = action === 'm';

    const shift = (buttonCode & 4) !== 0;
    const meta = (buttonCode & 8) !== 0;
    const ctrl = (buttonCode & 16) !== 0;

    const name = getMouseEventName(buttonCode, isRelease);

    if (name) {
      return {
        event: {
          name,
          ctrl,
          meta,
          shift,
          col,
          row,
          button: getButtonFromCode(buttonCode),
        },
        length: match[0].length,
      };
    }
    return null;
  }

  return null;
}

// 【補足】古い X11 形式（ESC [ M + 3 バイト）を解析する。各バイトは値 + 32 で符号化されている
// （制御文字を避けるため）ので 32 を引いて戻す。座標は 223 を超えると表現できない制約がある。
export function parseX11MouseEvent(
  buffer: string,
): { event: MouseEvent; length: number } | null {
  const match = buffer.match(X11_MOUSE_REGEX);
  if (!match) return null;

  // The 3 bytes are in match[1]
  // 該当する 3 バイトは match[1] に入っている。
  const b = match[1].charCodeAt(0) - 32;
  const col = match[1].charCodeAt(1) - 32;
  const row = match[1].charCodeAt(2) - 32;

  const shift = (b & 4) !== 0;
  const meta = (b & 8) !== 0;
  const ctrl = (b & 16) !== 0;
  const isMove = (b & 32) !== 0;
  const isWheel = (b & 64) !== 0;

  let name: MouseEventName | null = null;

  if (isWheel) {
    const button = b & 3;
    switch (button) {
      case 0:
        name = 'scroll-up';
        break;
      case 1:
        name = 'scroll-down';
        break;
      default:
        break;
    }
  } else if (isMove) {
    name = 'move';
  } else {
    const button = b & 3;
    if (button === 3) {
      // X11 reports 'release' (3) for all button releases without specifying which one.
      // We'll default to 'left-release' as a best-effort guess if we don't track state.
      // X11 は、どのボタンを離した場合も種類を明示せず release（3）を返す。
      // 状態を追跡していない場合は、推定として left-release を既定にする。
      name = 'left-release';
    } else {
      switch (button) {
        case 0:
          name = 'left-press';
          break;
        case 1:
          name = 'middle-press';
          break;
        case 2:
          name = 'right-press';
          break;
        default:
          break;
      }
    }
  }

  if (name) {
    let button = getButtonFromCode(b);
    if (name === 'left-release' && button === 'none') {
      button = 'left';
    }

    return {
      event: {
        name,
        ctrl,
        meta,
        shift,
        col,
        row,
        button,
      },
      length: match[0].length,
    };
  }
  return null;
}

export function parseMouseEvent(
  buffer: string,
): { event: MouseEvent; length: number } | null {
  return parseSGRMouseEvent(buffer) || parseX11MouseEvent(buffer);
}

// 【補足】バッファがマウスシーケンスの「途中まで」しか届いていないかを判定する。true なら呼び出し側は
// キー入力として解釈せず、続きのバイトが届くのを待つ。これが無いと、分割されて届いたマウス報告の断片が
// 文字として入力欄に入ってしまう。
export function isIncompleteMouseSequence(buffer: string): boolean {
  if (!inputCouldBeMouseSequence(buffer)) return false;

  // If it matches a complete sequence, it's not incomplete.
  // 完全なシーケンスに一致するなら未完ではない。
  if (parseMouseEvent(buffer)) return false;

  if (buffer.startsWith(X11_EVENT_PREFIX)) {
    // X11 needs exactly 3 bytes after prefix.
    // X11 は接頭部の後にちょうど 3 バイトを必要とする。
    return buffer.length < X11_EVENT_PREFIX.length + 3;
  }

  if (buffer.startsWith(SGR_EVENT_PREFIX)) {
    // SGR sequences end with 'm' or 'M'.
    // If it doesn't have it yet, it's incomplete.
    // Add a reasonable max length check to fail early on garbage.
    // SGR シーケンスは m または M で終わる。
    // なければ未完とし、無意味な入力を早く退けられるよう妥当な長さの上限も調べる。
    return !/[mM]/.test(buffer) && buffer.length < 50;
  }

  // It's a prefix of the prefix (e.g. "ESC" or "ESC [")
  // ESC 単独や ESC と開き角括弧だけなど、接頭部の途中までが届いている。
  return true;
}

export { enableMouseEvents, disableMouseEvents };
