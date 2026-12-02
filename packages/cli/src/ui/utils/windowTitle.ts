/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { sanitizeForOsc } from './osc8.js';
import { ICON } from '../constants.js';
import { StreamingState } from '../types.js';

// 【補足】このファイルの役割: ターミナルのウィンドウ/タブのタイトルを決めて書き込む。
// タイトル変更は OSC（Operating System Command）エスケープシーケンス `ESC ] 番号 ; 文字列 BEL` を標準出力に書くことで行う。
// 呼び出し元: ui/startInteractiveUI.tsx（起動時に設定し、終了時に空にする）、ui/AppContainer.tsx（セッション名や
// 応答状態に応じて更新）、ui/opentui/start-opentui-ui.tsx。
export const DEFAULT_WINDOW_TITLE = 'qwen';

// 【補足】ターミナルマルチプレクサー（tmux / GNU screen / Zellij / dvtm）の中で動いているかを判定する環境変数名。
const MULTIPLEXER_ENV_KEYS = ['TMUX', 'STY', 'ZELLIJ', 'DVTM'] as const;

// 【補足】タイトルに制御文字が混ざると、エスケープシーケンスを途中で終わらせて任意の端末命令を注入できてしまうため必ず無害化する。
/** Strip control characters and BiDi/line-separator controls. （制御文字と、双方向テキスト（BiDi）・行区切りの制御文字を取り除く） */
export function sanitizeWindowTitle(title: string): string {
  return sanitizeForOsc(title);
}

/**
 * Computes the window title for the Qwen Code application.
 *
 * Priority chain:
 *  1. CLI_TITLE environment variable (if set)
 *  2. folderName — typically the basename of the workspace directory
 *  3. DEFAULT_WINDOW_TITLE ('qwen')
 *
 *
 * 日本語
 * Qwen Code のウィンドウタイトルを計算する。
 *
 * 優先順位:
 *  1. 環境変数 CLI_TITLE（設定されていれば）
 *  2. folderName — 通常はワークスペースディレクトリのベース名（`Qwen - <名前>` の形になる）
 *  3. DEFAULT_WINDOW_TITLE（'qwen'）
 *
 * 【注意: 実装との差異】CLI_TITLE が無ければ常に `Qwen - ${folderName || DEFAULT_WINDOW_TITLE}` を使うため、
 * folderName が無い場合の結果は 'qwen' 単独ではなく 'Qwen - qwen' になる。
 *
 * @param folderName - Optional workspace folder name for project identification. （プロジェクト識別用の任意のワークスペースフォルダー名）
 * @returns The computed window title. （計算したウィンドウタイトル）
 */
export function computeWindowTitle(folderName?: string): string {
  return sanitizeWindowTitle(
    process.env['CLI_TITLE'] || `Qwen - ${folderName || DEFAULT_WINDOW_TITLE}`,
  );
}

/**
 * Writes the terminal window title escape sequences.
 *
 * Pads the title to 80 characters to prevent taskbar / dock icon resizing
 * when the title length changes between updates.
 *
 * On Windows, also sets `process.title` so the title appears in Task Manager.
 *
 * In terminal multiplexers (tmux, screen), only OSC 2 (window title) is
 * written to avoid cluttering the multiplexer's window list with padded
 * titles. Outside multiplexers, both OSC 0 (icon name + window title)
 * and OSC 2 are written for full terminal integration.
 *
 * 日本語
 * ターミナルのウィンドウタイトルを設定するエスケープシーケンスを書き込む。
 *
 * 更新のたびにタイトルの長さが変わってタスクバーや Dock のアイコンがリサイズされないよう、80 文字に空白で詰める（padding）。
 *
 * Windows では `process.title` も設定し、タスクマネージャーにもタイトルが表示されるようにする。
 *
 * ターミナルマルチプレクサー（tmux、screen）の中では、空白で詰めたタイトルがマルチプレクサーのウィンドウ一覧を
 * 散らかさないよう、OSC 2（ウィンドウタイトル）だけを書く。マルチプレクサーの外では、ターミナルとの完全な統合のため
 * OSC 0（アイコン名 + ウィンドウタイトル）と OSC 2 の両方を書く。
 *
 * 【補足】write は実際の出力関数（例: `(v) => process.stdout.write(v)`）。タイトルが空なら空タイトルを送ってリセットする
 * （終了時の後片付けに使われる）。`\x1b]2;...\x07` = ESC ] 2 ; タイトル BEL。
 */
export function writeTerminalTitle(
  write: (value: string) => void,
  title: string,
): void {
  const clean = sanitizeWindowTitle(title);
  if (process.platform === 'win32') {
    process.title = clean;
  }
  const inMultiplexer = MULTIPLEXER_ENV_KEYS.some((k) => !!process.env[k]);
  if (clean.length === 0) {
    if (inMultiplexer) {
      write('\x1b]2;\x07');
    } else {
      write('\x1b]0;\x07\x1b]2;\x07');
    }
    return;
  }
  if (inMultiplexer) {
    write(`\x1b]2;${clean}\x07`);
  } else {
    const padded = clean.substring(0, 80).padEnd(80, ' ');
    write(`\x1b]0;${padded}\x07\x1b]2;${padded}\x07`);
  }
}

/**
 * Formats the terminal window title based on session name and fallback, with
 * an optional leading status symbol (mirroring Claude Code's tab status
 * icons, e.g. ◐ working / ✳︎ awaiting confirmation).
 *
 * Priority:
 *  1. sessionName — from /rename, auto-title, or --resume
 *  2. computeWindowTitle(folderName) — CLI_TITLE, project folder, or default
 *
 *
 * 日本語
 * セッション名とフォールバックからターミナルのウィンドウタイトルを整形する。先頭に任意で状態記号を付けられる
 * （Claude Code のタブ状態アイコンにならったもの。例: ◐ 応答中 / ✳︎ 確認待ち）。
 *
 * 優先順位:
 *  1. sessionName — /rename、自動タイトル、または --resume によるもの
 *  2. computeWindowTitle(folderName) — CLI_TITLE、プロジェクトフォルダー、または既定値
 *
 * @param sessionName - Current session name, or null if not set. （現在のセッション名。未設定なら null）
 * @param folderName - Optional workspace folder name for the fallback chain. （フォールバック用の任意のワークスペースフォルダー名）
 * @param statusPrefix - Optional leading status symbol (e.g. "◐ "), sanitized
 *   with the title. Callers derive it from the streaming state.
 *   （任意の先頭状態記号（例: "◐ "）。タイトルと一緒に無害化される。呼び出し側がストリーミング状態から求める）
 * @returns The formatted title string with control characters removed. （制御文字を除いた整形済みタイトル）
 */
export function formatSessionWindowTitle(
  sessionName: string | null,
  folderName?: string,
  statusPrefix = '',
): string {
  const base = sessionName
    ? sanitizeWindowTitle(sessionName)
    : computeWindowTitle(folderName);
  return sanitizeWindowTitle(statusPrefix + base);
}

/**
 * Returns the leading status symbol for the window/tab title based on the
 * streaming state, mirroring Claude Code's tab status icons (◐ working,
 * ✳︎ awaiting confirmation). Idle gets no prefix.
 *
 * 日本語
 * ストリーミング状態に応じて、ウィンドウ/タブのタイトル先頭に付ける状態記号を返す。Claude Code のタブ状態アイコン
 * （◐ 応答中、✳︎ 確認待ち）にならっている。待機中（Idle）は記号なし。
 * 【補足】呼び出し元は ui/AppContainer.tsx。戻り値を formatSessionWindowTitle() の statusPrefix に渡す。
 */
export function titleStatusPrefix(streamingState: StreamingState): string {
  switch (streamingState) {
    case StreamingState.Responding:
      return `${ICON.CIRCLE_LEFT_HALF} `;
    case StreamingState.WaitingForConfirmation:
      return `${ICON.SPARKLE} `;
    default:
      return '';
  }
}
