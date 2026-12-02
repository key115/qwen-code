/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: qwen serve デーモンが作る HTTP(S) サーバーで受け付けた全ソケットに
// TCP keepalive を有効化するヘルパー。
// 呼び出し元: run-qwen-serve.ts（メインサーバー）、local-control/service.ts（ローカル制御サーバー）。

import type { Server } from 'node:http';

/** Idle delay before the first TCP keepalive probe on accepted sockets. （受け付けたソケットで最初の TCP keepalive プローブを送るまでのアイドル時間） */
export const SOCKET_KEEPALIVE_IDLE_MS = 30_000;

/**
 * Enable TCP keepalive on every socket a listener accepts. Lets the kernel
 * reap half-open connections whose peer vanished without FIN/RST while the
 * socket sits idle (e.g. pooled keep-alive HTTP connections, NAT-dropped
 * pairing clients).
 *
 * Boundary with the SSE writer-stall reaper (routes/sse-events.ts):
 * keepalive does NOT catch a live peer that stopped reading — its TCP
 * stack still ACKs the probes — and never fires on a connection that keeps
 * sending heartbeats. Those cases belong to the application-level reaper,
 * which evicts writers stuck on `drain`.
 *
 * Registered on every server the daemon creates (primary, local-control,
 * remote-access); for HTTPS the 'connection' event carries the raw socket
 * before the TLS handshake, so the setting applies to the underlying TCP
 * connection either way.
 *
 * 日本語
 * リスナーが受け付けたすべてのソケットで TCP keepalive を有効にする。ソケットがアイドル状態の間に、
 * 相手が FIN/RST を送らずに消えた半開き（half-open）接続をカーネルが回収できるようにする
 * （例: プールされた keep-alive の HTTP 接続、NAT に落とされたペアリングクライアント）。
 *
 * SSE の書き込み停滞回収（writer-stall reaper, routes/sse-events.ts）との役割分担:
 * keepalive は「生きているが読み取りを止めた相手」は検出しない（相手の TCP スタックは
 * プローブに ACK を返し続けるため）。また、ハートビートを送り続けている接続では発火しない。
 * それらはアプリケーション層の reaper の担当で、`drain` 待ちで詰まった writer を退去させる。
 *
 * デーモンが作るすべてのサーバー（primary、local-control、remote-access）に登録される。
 * HTTPS の場合も 'connection' イベントは TLS ハンドシェイク前の生ソケットを渡すので、
 * いずれにせよ設定は下層の TCP 接続に適用される。
 *
 * 【補足】setKeepAlive(true, 30000) は「30 秒無通信なら OS がプローブを送り始める」設定。
 * プローブ間隔や再試行回数は OS の既定値に従う。
 */
export function enableSocketKeepalive(server: Server): void {
  server.on('connection', (socket) => {
    socket.setKeepAlive(true, SOCKET_KEEPALIVE_IDLE_MS);
  });
}
