/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ホスト型ランタイムで MCP（Model Context Protocol）サーバーを扱う内部 HTTP
// プロトコル（v3）の型定義と定数。MCP サーバーの設定（configure）、ツール/リソース/プロンプトの探索（discover）、
// 呼び出し（invoke）、状態照会/取り消し（lookup）、接続解放（release）の各リクエストと応答の形を定義する。
// 主な利用箇所: packages/cli/src/serve/managed-mcp-routes.ts（ルート実装）、
// packages/cli/src/serve/managed-mcp-runtime.ts（MCP 接続の実体）、
// packages/cli/src/serve/hosted-mcp-session.ts（セッション側の記録と呼び出し）。
import type { OperationGrant } from './managed-extension-record.js';
import type { ManagedSessionKey } from './managed-session-records.js';

// 【補足】プロトコル名、モデルに見せる MCP 呼び出し用ツール名（managed_mcp_call）、内部ルート、
// 同時接続数の上限（16）。
export const MANAGED_MCP_PROTOCOL = 'managed-mcp/1';
export const MANAGED_MCP_TOOL = 'managed_mcp_call';
export const MANAGED_MCP_ROUTE = '/internal/managed-runtime/v3/mcp';
export const MANAGED_MCP_MAX_CONNECTIONS = 16;

// 【補足】探索結果の状態: complete（完全）/ partial（一部のみ取得）/ failed（失敗）/ stale（古い、再検証が必要）。
export type ManagedMcpDiscoveryState =
  | 'complete'
  | 'partial'
  | 'failed'
  | 'stale';

// 【補足】ある MCP サーバーの探索結果（カタログ）。サーバー改訂・設定改訂・接続世代・カタログ改訂の
// 4 つの番号で「どの時点のどの接続で得た一覧か」を特定し、古い情報での呼び出しを防ぐ。
// tools / resources / prompts は MCP 標準の 3 種類の機能一覧。
export interface ManagedMcpCatalog {
  readonly serverId: string;
  readonly serverRevision: number;
  readonly definitionDigest: string;
  readonly configRevision: number;
  readonly connectionGeneration: number;
  readonly catalogRevision: number;
  readonly tools: ReadonlyArray<{
    readonly name: string;
    readonly description?: string;
    readonly inputSchema: Record<string, unknown>;
  }>;
  readonly resources: ReadonlyArray<{
    readonly name: string;
    readonly uri: string;
    readonly description?: string;
    readonly mimeType?: string;
  }>;
  readonly prompts: ReadonlyArray<{
    readonly name: string;
    readonly description?: string;
    readonly arguments?: ReadonlyArray<{
      readonly name: string;
      readonly description?: string;
      readonly required?: boolean;
    }>;
  }>;
  readonly discovery: {
    readonly tools: ManagedMcpDiscoveryState;
    readonly resources: ManagedMcpDiscoveryState;
    readonly prompts: ManagedMcpDiscoveryState;
  };
}

// 【補足】操作の識別（セッション + 操作 ID）とサーバーの識別（ID + 改訂）。各リクエスト型で多重継承する
// （TypeScript の interface は複数の extends が可能）。
interface OperationIdentity {
  readonly sessionKey: ManagedSessionKey;
  readonly operationId: string;
}

interface ServerIdentity {
  readonly serverId: string;
  readonly serverRevision: number;
}

// 【補足】MCP サーバーの設定を適用する。grant は操作許可（managed-operation-grant-gate.ts で検証）。
export interface ManagedMcpConfigure extends OperationIdentity, ServerIdentity {
  readonly kind: 'mcp-configure';
  readonly configRevision: number;
  readonly definitionDigest: string;
  readonly grant: OperationGrant;
}

// 【補足】指定接続世代で機能一覧を探索する。revalidate: true なら既存カタログの再検証。
export interface ManagedMcpDiscover extends OperationIdentity, ServerIdentity {
  readonly kind: 'mcp-discover';
  readonly connectionGeneration: number;
  readonly revalidate?: true;
  readonly grant: OperationGrant;
}

// 【補足】MCP 呼び出し。request.kind でツール呼び出し / リソース読み取り / プロンプト取得を区別する。
// 設定・接続・カタログの各改訂番号が現在と一致しなければランタイム側で拒否される【推測】。
export interface ManagedMcpInvoke extends OperationIdentity, ServerIdentity {
  readonly kind: 'mcp-invoke';
  readonly configRevision: number;
  readonly connectionGeneration: number;
  readonly catalogRevision: number;
  readonly grant: OperationGrant;
  readonly request:
    | {
        readonly kind: 'tool_call';
        readonly name: string;
        readonly arguments: Record<string, unknown>;
      }
    | { readonly kind: 'resource_read'; readonly uri: string }
    | {
        readonly kind: 'prompt_get';
        readonly name: string;
        readonly arguments: Record<string, string>;
      };
}

// 【補足】既存操作（targetOperationId）の状態照会または取り消し。
export interface ManagedMcpLookup extends OperationIdentity {
  readonly kind: 'mcp-status' | 'mcp-cancel';
  readonly targetOperationId: string;
}

// 【補足】指定世代の接続を解放する。
export interface ManagedMcpRelease extends OperationIdentity, ServerIdentity {
  readonly kind: 'mcp-release';
  readonly connectionGeneration: number;
  readonly grant: OperationGrant;
}

// 【補足】kind で判別する全リクエストのユニオン型。
export type ManagedMcpControl =
  | ManagedMcpConfigure
  | ManagedMcpDiscover
  | ManagedMcpInvoke
  | ManagedMcpLookup
  | ManagedMcpRelease;

// 【補足】操作の状態ビュー（応答）。outcome_unknown は実行されたか不明な状態。
export interface ManagedMcpOperationView {
  readonly operationId: string;
  readonly state: 'running' | 'settled' | 'outcome_unknown';
  readonly catalog?: ManagedMcpCatalog;
  readonly response?: Record<string, unknown>;
  readonly error?: { readonly code: string };
}

// 【補足】HTTP リクエスト/レスポンスの外側の封筒（プロトコル版とランタイムセッション ID を含む）。
export interface ManagedMcpRequest {
  readonly protocolVersion: 1;
  readonly runtimeSessionId: string;
  readonly operation: ManagedMcpControl;
}

export interface ManagedMcpResponse {
  readonly protocolVersion: 1;
  readonly runtimeSessionId: string;
  readonly operation: ManagedMcpOperationView;
}
