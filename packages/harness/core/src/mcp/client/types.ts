/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Public surface of the session-agnostic MCP connection. Kept apart from the
// class so an owner (the global manager, a session) can depend on the shapes
// without importing the implementation.
//
// 日本語
// セッションに依存しない MCP 接続の公開インターフェース（型定義）。実装クラスとは別ファイルに
// 分けてあり、所有者（グローバルマネージャーやセッション）が実装を import せずに型だけに
// 依存できるようにしている。
//
// 【補足】このファイルの役割: client/mcpClient.ts の McpClient を生成・利用する側
// （mcpManager.ts、sessionMcpManager/ 配下）が使う型をまとめている。すべて `import type` なので
// 実行時の循環 import は起きない（型は JavaScript 出力時に消える）。

import type { Resource } from '@modelcontextprotocol/client';
import type { MCPServerConfig } from '../mcpServerConfig.js';
import type { DiscoveredMCPPrompt } from '../tools/mcp-prompt.js';
import type { McpClientContext } from '../mcpClientContext.js';
import type { McpElicitationHandler } from '../elicitation.js';
import type { MCPServerStatus } from './mcpClient.js';
import type { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import type { McpServerKey } from '../server-key.js';
import type { McpClient } from './mcpClient.js';

/**
 * Outward notifications from one pooled connection. The owner reacts to these;
 * the client itself never writes to a registry, gates a server, or touches a
 * session. Status changes and catalog changes both flow through here, so a
 * session sees a server's tools appear, change, or its connection drop without
 * polling.
 *
 * 日本語
 * プールされた 1 本の接続から外向きに出る通知。所有者がこれに反応する。クライアント自身は
 * レジストリへの書き込み、サーバーのゲート（利用可否の判定）、セッションへの操作を一切行わない。
 * 状態の変化もカタログ（ツール・プロンプト・リソース一覧）の変化もここを通るので、セッションは
 * ポーリングせずに、サーバーのツールが現れた・変わった・接続が切れたことを知れる。
 *
 * 【補足】型の構造は「(4 種類のユニオン) & { generation? }」。`&` は交差型で、どの種類の
 * イベントにも generation フィールドが追加される。type フィールドで種類を判別する。
 * - status: 接続状態の変化（reason に理由）
 * - tools / prompts / resources: 各一覧が更新された
 */
export type McpClientEvent = (
  | {
      readonly type: 'status';
      readonly status: MCPServerStatus;
      readonly reason?: string;
    }
  | { readonly type: 'tools'; readonly tools: readonly DiscoveredMCPTool[] }
  | {
      readonly type: 'prompts';
      readonly prompts: readonly DiscoveredMCPPrompt[];
    }
  | { readonly type: 'resources'; readonly resources: readonly Resource[] }
) & {
  /** Attempt that produced this event; owners drop events from replaced attempts. （このイベントを生んだ接続試行の世代番号。所有者は、置き換えられた古い試行からのイベントを捨てる） */
  readonly generation?: number;
};

// 【補足】イベントを受け取るコールバックの型。戻り値は void か Promise<void>（非同期でもよい）。
// McpClient は内部のキュー（emitQueue）でイベントを順番に配送する。
export type McpClientListener = (
  event: McpClientEvent,
) => void | Promise<void>;

/**
 * Contributes `_meta` to each outgoing tool call on this connection. Awaited, so
 * a provider can also hold the call until its own state is settled. Process-level
 * concerns (e.g. a shared credential identity) attach here rather than per session.
 *
 * 日本語
 * この接続から送る各ツール呼び出しに `_meta`（MCP リクエストのメタデータ）を付け加える関数。
 * 戻り値は await されるので、提供側は自分の状態が確定するまで呼び出しを待たせることもできる。
 * プロセス全体に関わる情報（例: 共有された資格情報の識別子）はセッション単位ではなくここで付与する。
 */
export type McpClientCallMetadataProvider = (
  client: McpClient,
) =>
  | Promise<Record<string, unknown> | undefined>
  | Record<string, unknown>
  | undefined;

/** Per-connect options. （connect() 呼び出しごとのオプション） */
export interface McpClientConnectRequest {
  readonly signal?: AbortSignal;
  /**
   * Whether this attempt may run an interactive OAuth flow. Prewarm passes
   * false; session registrations pass true.
   *
   * 日本語
   * この接続試行で、対話的な OAuth フロー（ブラウザでのログイン等）を実行してよいか。
   * 事前ウォームアップ（prewarm）は false、セッションへの登録時は true を渡す。
   * 【補足】起動直後の裏での事前接続でいきなりブラウザが開くのを防ぐための区別。
   */
  readonly allowAuthentication?: boolean;
}

/** Everything a pooled, session-agnostic connection needs at construction. （プールされセッションに依存しない接続を生成するのに必要なものすべて。McpClient のコンストラクター引数） */
export interface McpClientInit {
  readonly serverKey: McpServerKey;
  readonly serverName: string;
  readonly serverConfig: MCPServerConfig;
  readonly clientVersion: string;
  readonly debugMode: boolean;
  /**
   * Session-agnostic host capabilities: diagnostics, sanitization and trust.
   * Deliberately carries no elicitation bridge and no session id — a pooled
   * connection is shared across sessions, so session-specific behaviour (roots
   * beyond the project path, elicitation, per-session gating) belongs to the
   * owner, not here.
   *
   * 日本語
   * セッションに依存しないホスト機能: 診断、サニタイズ（無害化）、信頼判定。
   * elicitation（サーバーからユーザーへの入力要求）のブリッジやセッション ID は意図的に持たない。
   * プールされた接続は複数セッションで共有されるため、セッション固有の振る舞い（プロジェクトパス
   * 以外の roots、elicitation、セッションごとのゲート）は所有者側の責務であり、ここではない。
   */
  readonly hostContext: McpClientContext;
  readonly listener: McpClientListener;
  /** Contributes `_meta` to each outgoing tool call. （送信する各ツール呼び出しに `_meta` を付与する） */
  readonly callMetadataProvider?: McpClientCallMetadataProvider;
  /** Contributes per-session request `_meta`; resolved from the active call context. （セッションごとのリクエスト `_meta` を付与する。現在実行中の呼び出しコンテキストから解決される） */
  readonly requestMetaProvider?: () => Record<string, unknown> | undefined;
  /**
   * Per-session elicitation wiring. Only session-owned servers receive one;
   * plugin and disk-configured servers must not.
   *
   * 日本語
   * セッションごとの elicitation の配線。セッションが所有するサーバーだけが受け取る。
   * プラグイン由来やディスク上の設定ファイル由来のサーバーには渡してはならない。
   */
  readonly elicitationHandler?: McpElicitationHandler;
}
