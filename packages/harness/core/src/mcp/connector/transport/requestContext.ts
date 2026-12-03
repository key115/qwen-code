/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: HTTP ヘッダーを持たないトランスポート（stdio など）で、
// 「どのモデルリクエスト群（request set）から発生したツール呼び出しか」を MCP サーバーへ伝える。
// HTTP 系では X-RequestSet-ID ヘッダーで送っている情報を、JSON-RPC の `params._meta` に埋め込む。
// - 現在のコンテキストは ../../tools/mcp-model-context.ts の mcpModelContext
//   （Node.js の AsyncLocalStorage。Java の ThreadLocal に相当し、async 呼び出しの連鎖を通じて値を引き継ぐ）から取得する。
// - 呼び出し元: ../stdioConnector.ts の buildStdioTransport()（トランスポートをラップ）。
import type { JSONRPCMessage } from '@modelcontextprotocol/client';
import {
  mcpModelContext,
  type McpModelInfo,
} from '../../tools/mcp-model-context.js';

/** Request-group context carried on stdio `tools/call` requests. （stdio の `tools/call` リクエストに載せるリクエスト群コンテキストの `_meta` キー） */
export const MCP_REQUEST_CONTEXT_META_KEY = 'com.qoder/request-context-v1';

/**
 * Mirrors the HTTP `X-RequestSet-ID` header for headerless transports: every
 * stdio `tools/call` in a Qoder model context carries the parent request-group
 * id under `params._meta["com.qoder/request-context-v1"].requestSetId`.
 * Omitted when the active context has no request-set id. Existing `_meta` and
 * other fields in the context object are preserved.
 *
 * 日本語
 * ヘッダーを持たないトランスポート向けに HTTP の `X-RequestSet-ID` ヘッダーを模したもの。
 * Qoder のモデルコンテキスト内で行われる stdio の `tools/call` には、親のリクエスト群 ID を
 * `params._meta["com.qoder/request-context-v1"].requestSetId` として必ず載せる。
 * 現在のコンテキストに request-set ID が無ければ付与しない。既存の `_meta` や、
 * コンテキストオブジェクト内の他のフィールドは保持する。
 *
 * 【補足】処理の流れ:
 *   1. requestSetId が無い／メソッドが tools/call でない／id が無い（= 通知）なら元のメッセージをそのまま返す
 *   2. 既存の params・_meta・コンテキストをコピーし（元オブジェクトは書き換えない＝イミュータブル更新）
 *   3. requestSetId を上書きした新しいメッセージを返す
 * `'method' in message` は TypeScript の in 演算子による型の絞り込み（JSON-RPC はリクエスト/
 * レスポンス/通知のユニオン型なので、プロパティの有無で種類を判別する）。
 */
export function withRequestContextMeta(
  message: JSONRPCMessage,
  info: McpModelInfo | undefined,
): JSONRPCMessage {
  const requestSetId = info?.requestSetId;
  if (!requestSetId) return message;
  if (!('method' in message) || message.method !== 'tools/call') return message;
  if (!('id' in message)) return message;
  const params =
    'params' in message && message.params !== undefined
      ? message.params
      : ({} as Record<string, unknown>);
  const existingMeta = (params as { _meta?: unknown })._meta;
  const meta = isRecord(existingMeta) ? { ...existingMeta } : {};
  const existingContext = meta[MCP_REQUEST_CONTEXT_META_KEY];
  meta[MCP_REQUEST_CONTEXT_META_KEY] = {
    ...(isRecord(existingContext) ? existingContext : {}),
    requestSetId,
  };
  return {
    ...message,
    params: { ...params, _meta: meta },
  } as JSONRPCMessage;
}

// 【補足】戻り値型 `value is Record<...>` は「型ガード」。true を返した後、呼び出し側で value が
// その型として扱われる（Java の instanceof 後のキャストを自動で行うイメージ）。配列と null は除外する。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface RequestContextTransport {
  send(message: JSONRPCMessage, options?: unknown): Promise<void>;
}

/** Wraps a headerless transport so its tool calls carry the request context. （ヘッダーを持たないトランスポートをラップし、ツール呼び出しにリクエストコンテキストを載せる） */
// 【補足】新しいラッパーオブジェクトは作らず、渡されたトランスポートの send メソッドを
// 差し替えて同じオブジェクトを返す（モンキーパッチ）。元の send は bind で this を固定して保持し、
// 送信のたびに AsyncLocalStorage から現在のコンテキストを取り出して _meta を付与する。
export function withRequestContextMetaTransport<
  T extends RequestContextTransport,
>(transport: T): T {
  const send = transport.send.bind(transport);
  transport.send = (message, options) =>
    send(withRequestContextMeta(message, mcpModelContext.getStore()), options);
  return transport;
}
