/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebSocket } from 'ws';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { isServeDebugMode } from '../debug-mode.js';

// 【補足】このファイルの役割: `/acp` WebSocket へ「例外を絶対に投げない」送信を行う小さなヘルパー。
// 主な呼び出し元:
//   - index.ts の WS メッセージ処理（クライアントホスト MCP の mcp_registered / mcp_error 応答、
//     ClientMcpWsConnection への送信関数、CDP ブリッジ endpoint の send）
//   - cdp-tunnel/cdp-ws.ts（`/cdp` 側の puppeteer クライアントから来たフレームを拡張機能側へ転送）
// 非同期処理の後でソケットが既に閉じていても、デーモンを落とさずに黙って捨てる（デバッグ時のみログ）。

/**
 * Send `payload` on `ws` only if the socket is still open. Post-async sends —
 * client-MCP acks/requests that await a provider round-trip, and CDP frames
 * pushed in from the `/cdp` glue — can race the extension disconnecting: a bare
 * `ws.send()` on a CLOSED/CLOSING socket throws, and (unguarded, outside the
 * message handler's try/catch) that rejection can take the daemon down. Match
 * `WsStream`'s instance-level `OPEN` check so a late send is a silent no-op.
 *
 * `context` labels the dropped frame's surface (e.g. `CDP`, `client-MCP`) so a
 * tunnel that's been quietly cut shows up in the logs under `QWEN_SERVE_DEBUG`
 * instead of disappearing without a trace.
 *
 * 日本語
 * ソケットがまだ開いている場合にだけ `ws` に `payload` を送る。非同期処理の後の送信 —
 * プロバイダーとの往復を待つクライアント MCP の ack／リクエストや、`/cdp` の接続処理から
 * 押し込まれる CDP フレーム — は、拡張機能の切断と競合（race）し得る。CLOSED/CLOSING の
 * ソケットに素の `ws.send()` を行うと例外が投げられ、（メッセージハンドラの try/catch の外で
 * 無防備なまま）その reject がデーモンを落としかねない。`WsStream` と同じくインスタンスの
 * `OPEN` 定数で状態を確認し、遅れて来た送信は何もしない（no-op）ようにする。
 *
 * `context` は破棄されたフレームの出どころ（例: `CDP`, `client-MCP`）を示すラベル。
 * 黙って切れたトンネルが痕跡なく消えるのではなく、`QWEN_SERVE_DEBUG` 有効時のログに現れるようにする。
 *
 * 【補足】`context = 'frame'` は既定値付き引数（省略時に 'frame'）。Java のオーバーロードの代わりに使われる。
 */
export function safeWsSend(
  ws: WebSocket,
  payload: string,
  context = 'frame',
): void {
  // 【補足】OPEN の場合でも ws.send が同期的に例外を投げる可能性があるため try で包む。
  // OPEN 以外（CONNECTING/CLOSING/CLOSED）は送信せずに捨てる。
  if (ws.readyState === ws.OPEN) {
    try {
      ws.send(payload);
    } catch (err) {
      if (isServeDebugMode()) {
        try {
          writeStderrLine(
            `qwen serve: failed to send ${context} frame on /acp socket: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        } catch {
          // stderr gone; preserve the no-throw contract.
          // stderr が使えない。例外を投げないという約束を守る。
        }
      }
    }
    return;
  }
  if (isServeDebugMode()) {
    try {
      writeStderrLine(
        `qwen serve: dropped ${context} frame on non-OPEN /acp socket (readyState=${ws.readyState})`,
      );
    } catch {
      // stderr gone (e.g. EPIPE on a piped/closed log) — preserve the no-throw
      // contract; a dropped debug line must never take the daemon down.
      //
      // 日本語
      // stderr が使えない（例: パイプ先／閉じたログへの書き込みで EPIPE）。例外を投げないという
      // 約束を守る。デバッグ行 1 つが失われてもデーモンを落としてはならない。
    }
  }
}
