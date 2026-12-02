/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellTheme } from '../../themeContext';

// 【補足】このファイルの役割: Web Shell の端末（ターミナル）パネルと、デーモンの端末 WebSocket との
// 通信プロトコル上の定数、および xterm.js の配色テーマを定義する。
// 利用箇所: terminal/TerminalPanel.tsx（ローカルデーモンの端末）、
// managed/ManagedTerminalPanel.tsx（Managed 環境の中継経由の端末）。
// 【補足】CONTROL_FRAME_PREFIX: 先頭が NUL 文字（\x00）のテキストフレームは端末出力ではなく
// 制御メッセージ（JSON。例: リサイズ通知、終了通知）として扱う。
export const CONTROL_FRAME_PREFIX = '\x00';
/** Exponential backoff bounds for automatic WebSocket reconnection. （WebSocket 自動再接続の指数バックオフ（exponential backoff）の下限・上限ミリ秒） */
export const RECONNECT_INITIAL_MS = 500;
export const RECONNECT_MAX_MS = 10_000;
/**
 * Close codes that end the terminal instead of reconnecting. 4003 is the
 * Managed relay's synthesized "worker lost" code (TerminalRelayHandler
 * TERMINAL_LOST_CLOSE_CODE); the daemon's own terminal never sends it, so the
 * shared local panel is unaffected. Keep the two sides in sync.
 *
 * 日本語
 * 再接続せずに端末を終了させるクローズコード。4003 は Managed 中継（relay）が合成する
 * 「ワーカー喪失」コード（TerminalRelayHandler の TERMINAL_LOST_CLOSE_CODE）であり、デーモン自身の
 * 端末は決して送らないので、共有のローカルパネルには影響しない。両側の定義を同期させておくこと。
 * 【補足】4000〜4999 はアプリケーションが自由に使える WebSocket クローズコードの範囲。
 */
export const NON_RETRYABLE_CLOSE_CODES = new Set([
  4000, 4001, 4002, 4003, 4004,
]);

// 【補足】ブラウザの WebSocket API は任意の HTTP ヘッダーを付けられないため、認証トークンを
// サブプロトコル（Sec-WebSocket-Protocol ヘッダー）に `qwen-bearer.<base64url 化したトークン>` として載せて送る
// （TerminalPanel.tsx の bearerSubprotocol() を参照）。
// 'qwen-ws' はその方式を使うことを示す識別用サブプロトコル。
export const WS_AUTH_SUBPROTOCOL = 'qwen-ws';
export const WS_BEARER_SUBPROTOCOL_PREFIX = 'qwen-bearer.';

// 【補足】Web Shell のテーマ（light / dark）に対応する xterm.js の配色を返す。
export function xtermTheme(theme: WebShellTheme) {
  return theme === 'light'
    ? {
        background: '#ffffff',
        foreground: '#1a1a1a',
        cursor: '#1a1a1a',
        // An unset selectionBackground defaults to white in xterm and blends
        // into the white terminal background, leaving text selection with no
        // visible highlight in the light theme. Pin the light-theme selection
        // blue instead so selected terminal text stays visible.
        // selectionBackground を指定しないと xterm では白が既定となり、白い端末背景に溶け込んで、
        // ライトテーマでは選択範囲が見えなくなる。そこでライトテーマの選択色を青に固定し、
        // 選択したテキストが見えるようにする。
        selectionBackground: '#bdd8fe',
      }
    : {
        background: '#0a0a0a',
        foreground: '#e0e6f0',
        cursor: '#e0e6f0',
      };
}
