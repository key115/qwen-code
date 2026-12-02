/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed セッションのリモート端末（PTY）へ WebSocket 接続する際の
// サブプロトコル（Sec-WebSocket-Protocol ヘッダー）の組み立てと、端末 ID の採番を行う。
// 主な呼び出し元: ManagedTerminalPanel.tsx（new WebSocket(url, managedTerminalProtocols(ticket))）、
// ManagedSessionsPage.tsx（newManagedTerminalId() で端末 ID を採番）。
// 【補足】ブラウザの WebSocket API は任意の Authorization ヘッダーを付けられないため、
// 認証チケットを `qwen-bearer.<ticket>` というサブプロトコル名に埋め込んで送る方式をとっている。
export const MANAGED_TERMINAL_SUBPROTOCOL = 'qwen-ws';
export const MANAGED_TERMINAL_BEARER_PREFIX = 'qwen-bearer.';

/**
 * The ticket is already base64url. The Managed relay consumes it verbatim,
 * unlike the daemon terminal whose token is base64url-encoded here.
 *
 * 日本語
 * チケットはすでに base64url 形式になっている。Managed のリレーはそれをそのまま受け取るため、
 * ここで base64url エンコードするデーモン端末のトークンとは扱いが異なる。
 */
export function managedTerminalProtocols(ticket: string): string[] {
  return [
    MANAGED_TERMINAL_SUBPROTOCOL,
    `${MANAGED_TERMINAL_BEARER_PREFIX}${ticket}`,
  ];
}

// 【補足】モジュールスコープの連番カウンタ。同一ミリ秒内に複数採番しても ID が衝突しないようにする。
let nextTerminalId = 0;

/** Stable per-Session id; reconnect reuse is what restores the PTY. （セッションごとに安定した ID。再接続時に同じ ID を再利用することで PTY が復元される） */
export function newManagedTerminalId(now = Date.now()): string {
  nextTerminalId += 1;
  return `managed-${now.toString(36)}-${nextTerminalId.toString(36)}`;
}
