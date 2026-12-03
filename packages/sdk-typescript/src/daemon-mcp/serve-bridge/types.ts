/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Type definitions for serve-bridge MCP server.
 *
 * Runtime implementations are in:
 * - ./sse.ts — SSE stream lifecycle (startEventStream, stopEventStream, createPromptCollector)
 * - ./helpers.ts — Utility functions (handler, resolveSessionId)
 *
 * Tool modules should import runtime functions directly from their source files,
 * not from this module, to avoid circular dependency risks.
 *
 * 日本語
 * serve-bridge MCP サーバーの型定義。
 *
 * 実行時の実装は次のファイルにある:
 * - ./sse.ts — SSE ストリームのライフサイクル（startEventStream, stopEventStream, createPromptCollector）
 * - ./helpers.ts — ユーティリティ関数（handler, resolveSessionId）
 *
 * ツールモジュールは実行時の関数をこのモジュール経由ではなく定義元のファイルから直接 import すること。
 * 循環依存（circular dependency）の危険を避けるため。
 *
 * 【補足】このファイルの役割: 型（interface）のみを置く。interface はコンパイル後に消えるため、
 * どこから import しても循環依存の実害が出ない。
 */

import type { DaemonClient } from '../../daemon/DaemonClient.js';

/**
 * Options for creating a serve-bridge MCP server.
 * 日本語: serve-bridge MCP サーバー作成時のオプション。
 */
export interface ServeBridgeMcpServerOptions {
  /** Daemon base URL (e.g. "http://127.0.0.1:4170"). （daemon のベース URL） */
  daemonUrl: string;
  /** Bearer token for daemon auth. （daemon 認証用の Bearer トークン） */
  token?: string;
  /** Workspace CWD for auto-session creation. （自動セッション作成時に使うワークスペースの作業ディレクトリ） */
  workspaceCwd?: string;
  /** Allow tools to write to global scope (memory, agents). Defaults to false for security. （ツールがグローバルスコープ（memory, agents）に書き込むのを許可するか。安全のため既定は false） */
  allowGlobalScope?: boolean;
}

/**
 * Tracks a per-prompt message collection cycle.
 * Created before sending a prompt, resolved when _meta arrives or prompt returns.
 *
 * 日本語
 * プロンプト 1 回分のメッセージ収集サイクルを追跡する。
 * プロンプト送信前に作られ、_meta が届くかプロンプト API が返った時点で解決（resolve）される。
 * 【補足】texts に SSE で届いたエージェントの応答テキスト断片を溜め、promise で完了を待つ。
 * resolve は promise を解決する関数（Java の CompletableFuture.complete に相当）。
 */
export interface PromptCollector {
  texts: string[];
  resolve: () => void;
  promise: Promise<void>;
  resolved: boolean;
  /** Set when the collector is resolved due to SSE disconnect or stopEventStream, not _meta. （_meta ではなく、SSE 切断や stopEventStream によって解決されたときに立つ） */
  interrupted?: boolean;
}

/**
 * Persistent SSE connection for a session.
 * Established at session_create, torn down at session_close.
 *
 * 日本語
 * セッションごとの常時接続 SSE。
 * session_create で確立し、session_close で破棄する。
 * 【補足】abortCtrl.abort() を呼ぶと fetch による SSE 読み込みが中断される（AbortController は Java の
 * Future.cancel に近い中断の仕組み）。
 */
export interface SessionEventStream {
  sessionId: string;
  abortCtrl: AbortController;
  /** Current active prompt collector (null when idle). （現在動作中のプロンプト収集器。アイドル時は null） */
  activeCollector: PromptCollector | null;
  /** Timestamp of last activity (prompt sent or chunk received). （最後の活動時刻。プロンプト送信またはチャンク受信時に更新） */
  lastActivityMs: number;
}

/**
 * Mutable bridge state shared across all tool handlers.
 * 日本語: すべてのツールハンドラーで共有する可変なブリッジ状態。
 */
export interface BridgeState {
  client: DaemonClient;
  /** Daemon base URL for raw fetch calls to endpoints not in DaemonClient. （DaemonClient に無いエンドポイントを生の fetch で呼ぶときの daemon ベース URL） */
  daemonUrl: string;
  /** Bearer token for auth headers in raw fetch calls. （生の fetch 呼び出しの認証ヘッダーに使う Bearer トークン） */
  token: string | undefined;
  // 【補足】session_create／session_attach で設定される「現在のセッション」。ツールで session_id を省略するとこれが使われる。
  defaultSessionId: string | undefined;
  workspaceCwd: string | undefined;
  /** Persistent SSE connections keyed by sessionId. （sessionId をキーにした常時接続 SSE の一覧） */
  eventStreams: Map<string, SessionEventStream>;
  /** Whether global scope writes are allowed (default: false). （グローバルスコープへの書き込みを許可するか（既定: false）） */
  allowGlobalScope: boolean;
}
