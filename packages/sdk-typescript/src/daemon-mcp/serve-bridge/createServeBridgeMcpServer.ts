/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Factory: wraps `qwen serve` HTTP API as an MCP server.
 */
/**
 * 日本語
 * ファクトリ: `qwen serve` の HTTP API を MCP サーバーとして包む。
 *
 * 【補足】このファイルの役割: DaemonClient（daemon の HTTP クライアント）と共有状態 BridgeState を作り、
 * tools/ 配下のツール群（health・session_*・prompt・ワークスペース読み書き等）を
 * createSdkMcpServer() で 1 つの MCP サーバーにまとめる。呼び出し元は bin.ts（stdio 起動）と、
 * SDK 利用者（index.ts 経由で公開）。
 */

import { DaemonClient } from '../../daemon/DaemonClient.js';
import { createSdkMcpServer } from '../createSdkMcpServer.js';
import type { McpSdkServerConfigWithInstance } from '../createSdkMcpServer.js';
import type { ServeBridgeMcpServerOptions, BridgeState } from './types.js';
import { startSessionCleanup, stopEventStream } from './sse.js';
import { allTools } from './tools/index.js';

/** Strip trailing slashes without regex (avoids CodeQL ReDoS flag). （正規表現を使わずに末尾のスラッシュを取り除く。CodeQL の ReDoS 警告を避けるため） */
function stripTrailingSlashes(url: string): string {
  let end = url.length;
  // 【補足】0x2f は '/' の文字コード。末尾から '/' でない位置まで end を戻す。
  while (end > 0 && url.charCodeAt(end - 1) === 0x2f) end--;
  return end === url.length ? url : url.slice(0, end);
}

/**
 * Create an MCP server that proxies `qwen serve` HTTP endpoints as MCP tools.
 *
 * @example
 * ```typescript
 * import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
 * import { createServeBridgeMcpServer } from '@qwen-code/sdk';
 *
 * const server = createServeBridgeMcpServer({
 *   daemonUrl: 'http://127.0.0.1:4170',
 *   token: process.env.QWEN_DAEMON_TOKEN,
 * });
 *
 * const transport = new StdioServerTransport();
 * await server.instance.connect(transport);
 * ```
 *
 * 日本語
 * `qwen serve` の HTTP エンドポイントを MCP ツールとして中継（proxy）する MCP サーバーを作る。
 *
 */
export function createServeBridgeMcpServer(
  opts: ServeBridgeMcpServerOptions,
): McpSdkServerConfigWithInstance {
  // 【補足】全ツールハンドラーで共有する可変状態。defaultSessionId は session_create で設定され、
  // session_id 省略時の既定セッションになる。eventStreams はセッションごとの SSE 接続を保持する。
  // allowGlobalScope は安全側（false）が既定。
  const state: BridgeState = {
    client: new DaemonClient({
      baseUrl: opts.daemonUrl,
      token: opts.token,
    }),
    daemonUrl: stripTrailingSlashes(opts.daemonUrl),
    token: opts.token,
    defaultSessionId: undefined,
    workspaceCwd: opts.workspaceCwd,
    eventStreams: new Map(),
    allowGlobalScope: opts.allowGlobalScope ?? false,
  };

  const tools = allTools(state);

  // Start periodic cleanup of idle SSE connections
  // アイドル状態の SSE 接続を定期的に掃除する処理を開始する
  const stopCleanup = startSessionCleanup(state);

  const server = createSdkMcpServer({
    name: 'qwen-serve-bridge',
    version: '1.0.0',
    tools,
  });

  // Stop cleanup timer and abort all active SSE streams when server closes.
  // Use the SDK's onclose lifecycle hook (Protocol.onclose) instead of
  // monkey-patching close() — the SDK calls onclose after transport shutdown
  // and internal state cleanup, which is the supported extension point.
  //
  // 日本語
  // サーバー終了時に、掃除タイマーを止め、動作中の SSE ストリームをすべて中断する。
  // close() をモンキーパッチ（monkey-patching: 既存メソッドを実行時に差し替える）せず、
  // SDK のライフサイクルフック onclose（Protocol.onclose）を使う。SDK はトランスポート停止と
  // 内部状態の後始末の後に onclose を呼ぶので、これが正式な拡張ポイントである。
  server.instance.server.onclose = () => {
    stopCleanup();
    // 【補足】[...keys()] で配列にコピーしてから回す。stopEventStream が Map から削除するため、
    // 反復中の Map を直接変更しないようにしている。
    for (const sessionId of [...state.eventStreams.keys()]) {
      stopEventStream(state, sessionId);
    }
  };

  return server;
}
