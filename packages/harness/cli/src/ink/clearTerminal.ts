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
 * Cross-platform terminal clearing with scrollback support.
 * Detects modern terminals that support ESC[3J for clearing scrollback.
 */
// スクロール履歴も含めて各 OS の端末を消去する。
// 履歴を消す ESC[3J に対応した端末を判定する。

// 【補足】このファイルの役割: 端末画面を消去するための ANSI エスケープシーケンス（文字列）を作る。
// 実際に書き込むのは terminal.ts で、描画差分（patch）の type が 'clearTerminal' なら getClearTerminalSequence()、
// 'eraseViewport' なら getEraseViewportSequence(rows) の結果を出力バッファーに足す。
// 主なシーケンス: ESC[2J=画面消去、ESC[3J=スクロールバック（画面外に流れた履歴）消去、ESC[H=カーソルを左上へ、
// ESC[2K=行消去。古い Windows コンソールは ESC[3J を解釈できないため、環境変数で端末の種類を判定して切り替える。

import {
  CURSOR_HOME,
  csi,
  cursorDown,
  ERASE_LINE,
  ERASE_SCREEN,
  ERASE_SCROLLBACK,
} from './termio/csi.js';
import { LINK_END } from './termio/osc.js';

// HVP (Horizontal Vertical Position) - legacy Windows cursor home
// 従来の Windows でカーソルを原点に移す HVP（水平・垂直位置）。
const CURSOR_HOME_WINDOWS = csi(0, 'f');

// 【補足】WT_SESSION は Windows Terminal が子プロセスに設定する環境変数。
function isWindowsTerminal(): boolean {
  return process.platform === 'win32' && !!process.env['WT_SESSION'];
}

function isMintty(): boolean {
  // mintty 3.1.5+ sets TERM_PROGRAM to 'mintty'
  // mintty 3.1.5 以降は TERM_PROGRAM に mintty を設定する。
  if (process.env['TERM_PROGRAM'] === 'mintty') {
    return true;
  }
  // GitBash/MSYS2/MINGW use mintty and set MSYSTEM
  // GitBash、MSYS2、MINGW は mintty を使い MSYSTEM を設定する。
  if (process.platform === 'win32' && process.env['MSYSTEM']) {
    return true;
  }
  return false;
}

function isModernWindowsTerminal(): boolean {
  // Windows Terminal sets WT_SESSION environment variable
  // Windows Terminal は環境変数 WT_SESSION を設定する。
  if (isWindowsTerminal()) {
    return true;
  }

  // VS Code integrated terminal on Windows with ConPTY support
  // Windows で ConPTY に対応した VS Code の統合端末。
  if (
    process.platform === 'win32' &&
    process.env['TERM_PROGRAM'] === 'vscode' &&
    process.env['TERM_PROGRAM_VERSION']
  ) {
    return true;
  }

  // mintty (GitBash/MSYS2/Cygwin) supports modern escape sequences
  // GitBash、MSYS2、Cygwin が使う mintty は新しいエスケープシーケンスに対応する。
  if (isMintty()) {
    return true;
  }

  return false;
}

/**
 * Returns the ANSI escape sequence to clear the terminal including scrollback.
 * Automatically detects terminal capabilities.
 */
// 端末の機能を自動判定し、スクロール履歴を含めて消去するための ANSI シーケンスを返す。
export function getClearTerminalSequence(): string {
  if (process.platform === 'win32') {
    if (isModernWindowsTerminal()) {
      return ERASE_SCREEN + ERASE_SCROLLBACK + CURSOR_HOME;
    } else {
      // Legacy Windows console - can't clear scrollback
      // 従来の Windows コンソールではスクロール履歴を消せない。
      return ERASE_SCREEN + CURSOR_HOME_WINDOWS;
    }
  }
  return ERASE_SCREEN + ERASE_SCROLLBACK + CURSOR_HOME;
}

/**
 * Erase the active viewport without changing native scrollback row identity.
 * Cursor movement deliberately uses CUD rather than LF so the erase cannot
 * create new scrollback rows at the bottom margin.
 */
// 端末のスクロール履歴で各行の対応を変えず、表示中の範囲だけを消す。
// 下端で新たな履歴行を作らないよう、カーソル移動には LF ではなく CUD を使う。
// 【補足】手順: ハイパーリンク終端（LINK_END）と属性リセット（ESC[0m）で装飾状態を戻し、左上へ移動
// → rows 行分「行消去 → 1 行下へ（CUD = ESC[1B）」を繰り返す → 最後に再び左上へ戻る。
// LF（改行）だと最下行で画面がスクロールして履歴行が増えてしまうため、スクロールを起こさない CUD を使う。
export function getEraseViewportSequence(rows: number): string {
  const viewportRows = Math.max(0, Math.floor(rows));
  let sequence = LINK_END + '\x1b[0m' + CURSOR_HOME;

  for (let row = 0; row < viewportRows; row++) {
    sequence += ERASE_LINE;
    if (row + 1 < viewportRows) {
      sequence += cursorDown(1);
    }
  }

  return sequence + CURSOR_HOME;
}

/**
 * Clears the terminal screen. On supported terminals, also clears scrollback.
 */
// 端末画面を消去する。
// 対応する端末ではスクロール履歴も消す。
// 【補足】モジュール読み込み時に 1 回だけ評価した定数。実行中に環境が変わらない前提で、
// 呼び出し側は関数を呼ばずに文字列として使える。
export const clearTerminal = getClearTerminalSequence();
