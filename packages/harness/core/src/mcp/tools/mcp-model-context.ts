/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: MCP ツール呼び出し 1 回分の「呼び出し元の文脈」（モデル名・セッション ID・
// 作業ディレクトリなど）を、関数の引数で引き回さずに下層の MCP トランスポートへ届けるための入れ物。
// Node.js の AsyncLocalStorage は Java の ThreadLocal に近いもので、`mcpModelContext.run(info, fn)` の中で
// 起動された非同期処理（await の先も含む）からだけ `mcpModelContext.getStore()` で info を取り出せる。
// 値をセットするのは packages/harness/core/src/mcp/tools/mcp-tool.ts（mcpModelContext.run）。
// 接続（コネクション）はセッション間でプールされ共有されるため、セッション固有の情報は接続ではなく呼び出しごとに運ぶ必要がある。
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Model } from '../../provider/model/model.js';

// 【補足】1 回の MCP 呼び出しに付随する情報。HTTP ヘッダーなどに変換されて MCP サーバーへ送られる。
export interface McpModelInfo {
  displayName: string;
  key: string;
  /** Current session ID, forwarded to MCP calls as X-Qoder-Session-Id. （現在のセッション ID。MCP 呼び出しに X-Qoder-Session-Id として転送される） */
  sessionId?: string;
  /**
   * Current request-set ID, forwarded to MCP HTTP calls as X-RequestSet-ID.
   * The session ID is additionally forwarded as X-Session-ID.
   *
   * 日本語
   * 現在のリクエストセット ID。MCP の HTTP 呼び出しに X-RequestSet-ID として転送される。
   * セッション ID は追加で X-Session-ID としても転送される。
   */
  requestSetId?: string;
  /**
   * Exact model selected for the calling request. Core only passes it through;
   * product transports derive their own metadata (e.g. headers) from it.
   * May carry connection material on direct-connection models, so never log or
   * serialize it.
   *
   * 日本語
   * この呼び出しのリクエストで選ばれた正確なモデル。core は値を素通しするだけで、
   * 各製品のトランスポートがそこから独自のメタデータ（例: ヘッダー）を導き出す。
   * 直接接続（direct-connection）モデルでは接続情報（認証情報など）を含むことがあるため、
   * 決してログ出力やシリアライズをしないこと。
   */
  modelEntry?: Model;
  /**
   * Absolute working directory of the session issuing the call. Connections are
   * pooled across sessions, so the per-session directory travels with the call
   * rather than living on the connection.
   *
   * 日本語
   * 呼び出しを発行したセッションの作業ディレクトリ（絶対パス）。接続はセッション間で
   * プールされるため、セッションごとのディレクトリは接続に持たせず、呼び出しと一緒に運ぶ。
   */
  cwd?: string;
  /** Every workspace directory of the calling session, cwd included. （呼び出し元セッションのすべてのワークスペースディレクトリ。cwd も含む） */
  workspaceDirectories?: readonly string[];
}

// 【補足】プロセス全体で 1 つだけのコンテキスト格納庫。run() で値を設定したスコープ内でのみ getStore() が値を返す
// （スコープ外では undefined）。複数セッションが並行して MCP を呼んでも互いの値は混ざらない。
export const mcpModelContext = new AsyncLocalStorage<McpModelInfo>();
