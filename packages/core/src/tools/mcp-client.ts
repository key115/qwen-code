/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Client,
  SdkHttpError,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  type GetPromptResult,
  type JSONRPCMessage,
  type Prompt,
  type ReadResourceResult,
  type Resource,
  type SSEClientTransportOptions,
  type StreamableHTTPClientTransportOptions,
  type Transport,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { Client as GenAiMcpClient } from '@modelcontextprotocol/sdk/client/index.js';
import {
  GetPromptResultSchema,
  ListPromptsResultSchema,
  ListResourcesResultSchema,
  ListToolsResultSchema,
  ReadResourceResultSchema,
} from '@modelcontextprotocol/core';
import { parse } from 'shell-quote';
import type { Config, MCPServerConfig } from '../config/config.js';
import { AuthProviderType, isSdkMcpServerConfig } from '../config/config.js';
import { validateAgentPluginStdioRuntimePaths } from '../extension/agent-plugins-v1/mcp.js';
import { DiscoveredMCPTool } from './mcp-tool.js';
import type { McpToolAnnotations } from './mcp-tool.js';
import { SdkControlClientTransport } from './sdk-control-client-transport.js';
import {
  MCPServerStatus,
  recordMCPServerLastError,
  updateMCPServerStatus,
} from './mcp-status.js';
export {
  addMCPStatusChangeListener,
  getAllMCPServerStatuses,
  getMCPServerLastError,
  getMCPServerStatus,
  MCPServerStatus,
  recordMCPServerLastError,
  removeMCPServerStatus,
  removeMCPStatusChangeListener,
  updateMCPServerStatus,
} from './mcp-status.js';

import type { FunctionDeclaration } from '@google/genai';
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MCPOAuthProvider } from '../mcp/oauth-provider.js';
import { MCPOAuthTokenStorage } from '../mcp/oauth-token-storage.js';
import { OAuthUtils } from '../mcp/oauth-utils.js';
import type { OAuthCredentials } from '../mcp/token-storage/types.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { ResourceRegistry } from '../resources/resource-registry.js';
import {
  getErrorMessage,
  getErrorStatus,
  wrapLazyModuleLoadError,
} from '../utils/errors.js';
import {
  getOrCreateMcpDispatcher,
  loadUndici,
  preloadRuntimeFetchModule,
  resetDispatcherCache,
} from '../utils/runtimeFetchOptions.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  discoveryTimeoutFor,
  runWithTimeout,
} from './mcp-discovery-timeout.js';
import { retryWithBackoff } from './mcp-retry.js';
import { normalizePathEnvForWindows } from '../utils/windowsPath.js';
import { sanitizeChildEnv } from '../utils/sanitize-child-env.js';
import type {
  Unsubscribe,
  WorkspaceContext,
} from '../utils/workspaceContext.js';
import type { ToolRegistry } from './tool-registry.js';

// 【補足】このファイルの役割: MCP（Model Context Protocol）サーバーとの接続・ディスカバリーの中核。
//   - McpClient クラス: 1 つの MCP サーバーへの接続（connect/disconnect）、ツール・プロンプト・
//     リソースの発見（discover / discoverAndReturn）、状態管理を担う
//   - createTransport(): 設定（command / url / httpUrl / tcp / SDK サーバー）から
//     stdio・Streamable HTTP・SSE・WebSocket 等のトランスポートを作る
//   - OAuth 認証（401 応答の検出、保存済みトークンの利用、自動認証）
//   - discoverMcpTools() 系: 旧来のセッション単位モードのディスカバリー入口
// 主な呼び出し元: packages/core/src/tools/mcp-client-manager.ts（McpClientManager が
// サーバーごとに McpClient を生成）、mcp-transport-pool.ts / mcp-pool-entry.ts（プールモード）、
// packages/cli の /mcp 関連コマンド。ステータスの保持は mcp-status.ts に分離されている。
// 【補足】`@modelcontextprotocol/client`（SDK v2）と `@modelcontextprotocol/sdk`（旧 SDK）の
// 2 系統を import している点に注意（旧 SDK の Client 型は @google/genai 連携用）。

/**
 * Callback type for sending MCP messages to SDK servers via control plane
 *
 * 日本語
 * コントロールプレーン経由で SDK サーバー（SDK 利用者のプロセス内で動く MCP サーバー）へ
 * MCP メッセージを送るためのコールバック型。
 */
export type SendSdkMcpMessage = (
  serverName: string,
  message: JSONRPCMessage,
) => Promise<JSONRPCMessage>;

export const MCP_DEFAULT_TIMEOUT_MSEC = 10 * 60 * 1000; // default to 10 minutes （既定は 10 分。MCP リクエストのタイムアウト）
// Auto-negotiation `server/discover` otherwise inherits connect()'s
// timeout (10 minutes here, 60s SDK default). Silent legacy stdio
// servers never answer that probe; cap it so fallback fits inside
// the discovery window. Remote HTTP/SSE/WS skip the probe
// entirely (`mode: 'legacy'`): SDK v2 rejects HTTP probe timeouts
// with no `initialize` fallback. Modern-only remotes are deferred
// until that SDK gap closes.
//
// 日本語
// 自動バージョンネゴシエーションの `server/discover` は、何もしないと connect() の
// タイムアウト（ここでは 10 分、SDK 既定は 60 秒）を引き継ぐ。応答しない旧式の stdio
// サーバーはこのプローブに決して答えないので、フォールバックがディスカバリーの時間枠に
// 収まるよう上限をかける。リモートの HTTP/SSE/WS はプローブ自体を省略する
// （`mode: 'legacy'`）: SDK v2 は HTTP のプローブタイムアウトを `initialize` への
// フォールバック無しで reject するため。新方式専用のリモートは、その SDK の欠落が
// 解消されるまで対応を見送る。
export const MCP_VERSION_NEGOTIATION_PROBE_TIMEOUT_MS = 5_000;
/** Reserve a full handshake window after a silent stdio discovery probe. （応答の無い stdio ディスカバリープローブの後に、ハンドシェイク 1 回分の時間枠を確保する） */
export const MCP_VERSION_NEGOTIATION_FALLBACK_HEADROOM_MS =
  MCP_VERSION_NEGOTIATION_PROBE_TIMEOUT_MS;
export const MCP_APPS_EXTENSION_ID = 'io.modelcontextprotocol/ui';
export const MCP_APP_RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';
/**
 * Upper bound on `tools/list` round-trips for one server. The @google/genai
 * pager this walk replaced stopped after 100 tools, so a 100-page ceiling is
 * never stricter for a server that returns at least one tool per page.
 *
 * 日本語
 * 1 サーバーあたりの `tools/list` の往復回数の上限。この走査で置き換えた @google/genai の
 * ページャーは 100 ツールで止まっていたので、1 ページに最低 1 ツールを返すサーバーに対して
 * 100 ページの上限が以前より厳しくなることはない。
 * 【補足】ページネーション（nextCursor）を無限に返す不正なサーバー対策の上限でもある。
 */
export const MCP_MAX_TOOL_LIST_PAGES = 100;

const debugLogger = createDebugLogger('MCP');
const AUTOMATIC_MCP_OAUTH_TIMEOUT_MS = 60_000;
/**
 * Upper bound for the session-termination DELETE in `disconnect()`. The SDK
 * call has no timeout of its own; a live-but-unresponsive server must not
 * hang teardown (see `disconnect()`).
 *
 * 日本語
 * `disconnect()` でのセッション終了 DELETE の上限時間。SDK の呼び出し自体には
 * タイムアウトが無いので、生きているが応答しないサーバーが後始末をハングさせては
 * ならない（`disconnect()` を参照）。
 */
const TERMINATE_SESSION_TIMEOUT_MS = 2_000;

// 【補足】呼び出しコンテキスト（invocation context）を許可されたトランスポート/クライアントの集合。
// WeakSet はキーのオブジェクトが他から参照されなくなれば GC で自動的に消える集合
// （Java の WeakHashMap のキー集合に相当）なので、トランスポートを捨ててもメモリリークしない。
const invocationContextTransports = new WeakSet<Transport>();
const invocationContextClients = new WeakSet<Client>();

// 【補足】Client とトランスポートの対応付けを更新する: トランスポートが invocation context を
// 許可されていれば Client も許可集合に入れ、そうでなければ外す（再接続で
// トランスポートが差し替わったときのため、先に delete している）。
function bindInvocationContextPolicy(
  client: Client,
  transport: Transport,
): void {
  invocationContextClients.delete(client);
  if (invocationContextTransports.has(transport)) {
    invocationContextClients.add(client);
  }
}

const STREAMABLE_HTTP_GET_SSE_FALLBACK_STATUSES = new Set([400, 404, 422, 501]);
const STREAMABLE_HTTP_GET_SSE_ERROR_BODY_LIMIT = 512;
// The MCP undici dispatcher runs with headersTimeout: 0, bodyTimeout: 0
// (see getOrCreateMcpDispatcher in runtimeFetchOptions.ts), and every caller
// of the optional GET/SSE probe is fire-and-forget, so nothing above this
// wrapper will ever time out a body that sends headers but never completes.
// This excerpt is best-effort diagnostics only — bound it so a stalled body
// can't leak a reader/connection for the life of the process.
//
// 日本語
// MCP 用の undici ディスパッチャーは headersTimeout: 0, bodyTimeout: 0 で動作し
// （runtimeFetchOptions.ts の getOrCreateMcpDispatcher 参照）、任意の GET/SSE プローブの
// 呼び出し元はすべて撃ちっぱなしなので、ヘッダーは送るが本文が終わらない応答を
// このラッパーより上の誰もタイムアウトさせない。この抜粋はベストエフォートの診断用に
// 過ぎないので、止まった本文がプロセスの生存期間中ずっとリーダー/接続を漏らさないよう
// 時間を制限する。
const STREAMABLE_HTTP_GET_SSE_EXCERPT_TIMEOUT_MS = 2_000;

// 【補足】OAuth 認証が必要なときにユーザーへ表示する案内文を組み立てる。
// 対話モードなら /mcp ダイアログ、ヘッドレス/SDK 利用なら事前設定と一度の対話認証を案内する。
export function getMcpOAuthDialogInstruction(
  action: 'authenticate' | 're-authenticate',
  mcpServerName: string,
): string {
  return [
    `In interactive Qwen Code sessions, open the /mcp dialog to ${action}`,
    `with MCP server '${mcpServerName}'.`,
    `For headless or SDK usage, configure MCP OAuth with qwen mcp add --oauth-*`,
    `or settings.json, then ${action} once in an interactive session before connecting.`,
  ].join(' ');
}

// 【補足】SSE サーバーが 401 を返したときのトークン状態:
//   accepted-token-rejected = 保存済みトークンを送ったが拒否された
//   unusable = 保存済みトークンが期限切れ/更新不能
//   missing = OAuth 設定もトークンも無い
type SseOAuth401TokenState = 'accepted-token-rejected' | 'unusable' | 'missing';

function getSseOAuth401Message(
  mcpServerName: string,
  tokenState: SseOAuth401TokenState,
): string {
  if (tokenState === 'accepted-token-rejected') {
    return (
      `Stored OAuth token for SSE server '${mcpServerName}' was rejected. ` +
      getMcpOAuthDialogInstruction('re-authenticate', mcpServerName)
    );
  }

  if (tokenState === 'unusable') {
    return (
      `Stored OAuth tokens for SSE server '${mcpServerName}' are expired or could not be refreshed. ` +
      getMcpOAuthDialogInstruction('re-authenticate', mcpServerName)
    );
  }

  return (
    `401 error received for SSE server '${mcpServerName}' without OAuth configuration. ` +
    getMcpOAuthDialogInstruction('authenticate', mcpServerName)
  );
}

// 【補足】HTTP 応答本文の先頭（最大 STREAMABLE_HTTP_GET_SSE_ERROR_BODY_LIMIT バイト）だけを
// 診断ログ用に読み取る。`response.clone()` で複製（tee）してから読むので元の応答は消費しない。
// ストリームを ReadableStream のリーダーで少しずつ読み、上限に達したら cancel する。
async function readResponseBodyExcerpt(
  response: Response,
): Promise<string | undefined> {
  const reader = response.clone().body?.getReader();
  if (!reader) {
    return undefined;
  }

  const readLoop = async (): Promise<string | undefined> => {
    const decoder = new TextDecoder();
    let body = '';
    let bytesRead = 0;
    let truncated = false;
    while (bytesRead < STREAMABLE_HTTP_GET_SSE_ERROR_BODY_LIMIT) {
      const { done, value } = await reader.read();
      if (done) {
        body += decoder.decode();
        break;
      }

      const remaining = STREAMABLE_HTTP_GET_SSE_ERROR_BODY_LIMIT - bytesRead;
      if (value.byteLength > remaining) {
        body += decoder.decode(value.subarray(0, remaining), {
          stream: true,
        });
        bytesRead += remaining;
        truncated = true;
        reader.cancel().catch(() => {
          // Best-effort cleanup after collecting the bounded excerpt.
          // 上限付きの抜粋を集めた後のベストエフォートの後始末。
        });
        break;
      }

      body += decoder.decode(value, { stream: true });
      bytesRead += value.byteLength;
    }

    if (bytesRead >= STREAMABLE_HTTP_GET_SSE_ERROR_BODY_LIMIT && !truncated) {
      const { done } = await reader.read();
      if (!done) {
        truncated = true;
        reader.cancel().catch(() => {
          // Best-effort cleanup after collecting the bounded excerpt.
          // 上限付きの抜粋を集めた後のベストエフォートの後始末。
        });
      }
    }

    body += decoder.decode();
    const excerpt = body.trim();
    if (!excerpt) {
      return undefined;
    }
    return truncated ||
      excerpt.length > STREAMABLE_HTTP_GET_SSE_ERROR_BODY_LIMIT
      ? `${excerpt.slice(0, STREAMABLE_HTTP_GET_SSE_ERROR_BODY_LIMIT)}...`
      : excerpt;
  };

  try {
    return await runWithTimeout(
      readLoop(),
      STREAMABLE_HTTP_GET_SSE_EXCERPT_TIMEOUT_MS,
      'Streamable HTTP GET SSE fallback body excerpt',
    );
  } catch {
    // Timed out (or the read failed): drop the diagnostics and cancel this
    // clone's tee branch so the abandoned read settles instead of dangling.
    // Cancelling one branch alone does not run the underlying source's
    // cancel algorithm — it's the caller's response.body?.cancel() below
    // that cancels the sibling branch and actually releases the connection.
    // 日本語: タイムアウトした（または読み取りに失敗した）: 診断情報は捨て、この複製の tee 分岐を
    // cancel して、放棄された読み取りが宙ぶらりんにならず決着するようにする。片方の分岐を
    // cancel するだけでは元のソースの cancel 処理は走らない — 兄弟の分岐を cancel して実際に
    // 接続を解放するのは、呼び出し側の後続の response.body?.cancel()。
    reader.cancel().catch(() => {
      // Best-effort cleanup; the caller still returns the 405 sentinel.
      // ベストエフォートの後始末。呼び出し側はそれでも 405 の番兵応答を返す。
    });
    return undefined;
  }
}

// 【補足】リクエストが Streamable HTTP の「任意の GET SSE ストリーム」開始要求かを判定する:
// メソッドが GET、Last-Event-ID ヘッダーが無い（＝再開ではない）、Accept に text/event-stream を含む。
function isStreamableHttpGetSseRequest(init?: RequestInit): boolean {
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method !== 'GET') {
    return false;
  }

  const headers = new Headers(init?.headers);
  if (headers.has('last-event-id')) {
    return false;
  }

  const accept = headers.get('accept') ?? '';
  return accept
    .split(',')
    .map((value) => value.split(';')[0].trim().toLowerCase())
    .some((type) => type === 'text/event-stream');
}

/**
 * Whether the Agent Plugin transport must refuse redirects: it may only reach
 * the address it was configured with, and a configured or bearer credential
 * makes a forwarded 30x a credential leak.
 *
 * The SDK resolves redirects outside the compatibility fetch, against
 * `requestInit.redirect`, so both layers have to be told. Asking the same
 * question in one place keeps them from disagreeing.
 *
 * 日本語
 * Agent Plugin のトランスポートがリダイレクトを拒否すべきかどうか: 設定されたアドレスにしか
 * 到達してはならず、設定済みヘッダーや Bearer 認証情報がある場合、転送された 30x は
 * 認証情報の漏えいになる。
 *
 * SDK は互換用 fetch の外側で `requestInit.redirect` に従ってリダイレクトを解決するので、
 * 両方の層に伝える必要がある。同じ問いを 1 か所で判定することで、両者の食い違いを防ぐ。
 */
function agentPluginForbidsRedirect(
  mcpServerConfig: MCPServerConfig | undefined,
  headers: Headers | undefined,
): boolean {
  return (
    mcpServerConfig?.agentPluginV1 === true &&
    ((mcpServerConfig.headers !== undefined &&
      Object.keys(mcpServerConfig.headers).length > 0) ||
      headers?.has('authorization') === true)
  );
}

/**
 * Wraps fetch to preserve OAuth challenges before the SDK discards response
 * metadata and to normalize conventional "GET not supported" rejections of
 * the optional Streamable HTTP GET SSE request to the SDK's unsupported
 * sentinel: Spring AI rejects it with 400 (#4521), servers with no GET route
 * at all — e.g. the official SDK's stateless
 * `StreamableHTTPServerTransport` behind Express, whose default fallthrough
 * answers 404 — reject it with 404 (#8784). Some gateways map unsupported
 * optional GET requests to 422 or 501; these are normalized too. A raw 405
 * needs no rewriting (the SDK tolerates it natively) and 401 must stay
 * untouched (the OAuth challenge detection above depends on observing it).
 *
 * SDK coupling: `StreamableHTTPClientTransport._startOrAuthSse()` treats a
 * 405 response as "GET SSE unsupported" and continues in POST-only mode.
 * If the SDK changes that non-OK handling, update this wrapper in lockstep.
 *
 * 日本語
 * fetch を包み、SDK が応答のメタデータを捨てる前に OAuth のチャレンジ（WWW-Authenticate）を
 * 保存し、任意の Streamable HTTP GET SSE リクエストに対する慣習的な「GET 非対応」の拒否を
 * SDK の非対応番兵（405）に正規化する: Spring AI は 400 で拒否し（#4521）、GET ルートを
 * 持たないサーバー — 例: Express の背後にある公式 SDK のステートレスな
 * `StreamableHTTPServerTransport` は既定のフォールスルーで 404 を返す — は 404 で拒否する（#8784）。
 * 任意の GET を 422 や 501 に変換するゲートウェイもあり、これらも正規化する。生の 405 は
 * 書き換え不要（SDK がそのまま許容する）で、401 は触ってはならない（上の OAuth チャレンジ
 * 検出がそれを観測することに依存している）。
 *
 * SDK との結合: `StreamableHTTPClientTransport._startOrAuthSse()` は 405 応答を
 * 「GET SSE 非対応」として扱い、POST のみのモードで続行する。SDK がこの非 OK の
 * 扱いを変えたら、このラッパーも合わせて更新すること。
 *
 * 【補足】処理の流れ: (1) Agent Plugin ならリダイレクトを manual に → (2) 本来の fetch →
 * (3) 401 かつ OAuth 対応なら OAuth 必要フラグを記録 → (4) GET SSE で 400/404/422/501 なら
 * 本文の抜粋をログに出し、合成した 405 応答を返す。それ以外は元の応答をそのまま返す。
 * 【補足】高階関数: fetch と同じ型の関数を返す（Java でいえばデコレーターパターン）。
 */
export function createStreamableHttpCompatibilityFetch(
  mcpServerName: string,
  fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
  mcpServerConfig?: MCPServerConfig,
): typeof fetch {
  return async (input, init) => {
    const requestHeaders = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const stopAgentPluginRedirect = agentPluginForbidsRedirect(
      mcpServerConfig,
      requestHeaders,
    );
    const effectiveInit = stopAgentPluginRedirect
      ? { ...init, redirect: 'manual' as const }
      : init;
    const response = await fetchFn(input, effectiveInit);
    if (
      response.status === 401 &&
      mcpServerConfig &&
      supportsMcpOAuth(mcpServerConfig)
    ) {
      setMcpOAuthRequirement(
        mcpServerName,
        mcpServerConfig,
        response.headers.get('www-authenticate') ?? '',
      );
    }
    if (
      !isStreamableHttpGetSseRequest(effectiveInit) ||
      !STREAMABLE_HTTP_GET_SSE_FALLBACK_STATUSES.has(response.status)
    ) {
      return response;
    }

    const responseBody = await readResponseBodyExcerpt(response);
    await response.body?.cancel().catch(() => {
      // Best-effort body cleanup before returning a synthetic 405.
      // 合成した 405 を返す前の、ベストエフォートの本文後始末（接続を解放する）。
    });
    debugLogger.warn(
      `MCP server '${mcpServerName}' rejected the optional Streamable HTTP ` +
        `GET SSE stream with HTTP ${response.status}; continuing without ` +
        `the standalone GET stream. POST request streams remain enabled.` +
        (responseBody ? ` Response body: ${JSON.stringify(responseBody)}` : ''),
    );

    return new Response(null, {
      status: 405,
      statusText: 'Method Not Allowed',
    });
  };
}

// Streamable HTTP servers hold a long-lived GET SSE stream open for the
// lifetime of the connection (the SDK transport opens it after
// `notifications/initialized`, per the MCP spec). Against some servers,
// Node's built-in fetch stalls subsequent same-origin POSTs
// (tools/resources/prompts discovery) behind that stream until the SDK's
// request timeout fires (#7147 — reproduced by the reporter against
// Fastmail's MCP endpoint on Node 26.4). The transport therefore pins
// undici's own fetch with a dedicated dispatcher — both loaded lazily via
// loadUndici() so undici stays out of the eager startup closure (#7264),
// and the dispatcher shared through runtimeFetchOptions so MCP traffic
// honors an explicit --proxy or HTTP(S)_PROXY/NO_PROXY environment and
// uses the same disabled header/body timeouts as the LLM path (#7195).
//
// 日本語
// Streamable HTTP サーバーは接続の生存期間中、長時間の GET SSE ストリームを開いたままにする
// （MCP 仕様に従い、SDK トランスポートが `notifications/initialized` の後に開く）。一部の
// サーバーに対しては、Node 組み込みの fetch が同一オリジンへの後続の POST
// （tools/resources/prompts のディスカバリー）をそのストリームの後ろで詰まらせ、SDK の
// リクエストタイムアウトまで進まなくなる（#7147 — 報告者が Node 26.4 で Fastmail の MCP
// エンドポイントに対して再現）。そこでトランスポートは専用ディスパッチャー付きの undici の fetch を
// 固定で使う — どちらも loadUndici() で遅延ロードし、undici が起動時に即座に読み込まれる
// 依存の範囲に入らないようにする（#7264）。ディスパッチャーは runtimeFetchOptions を通じて共有し、
// MCP の通信が明示的な --proxy や HTTP(S)_PROXY/NO_PROXY 環境変数に従い、LLM 経路と同じ
// 無効化されたヘッダー/本文タイムアウトを使うようにする（#7195）。
const mcpUndiciFetch: typeof fetch = (async (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => {
  // preload populates the sync cache the shared dispatcher builders read.
  // preload は、共有ディスパッチャーの生成処理が読む同期キャッシュを埋める。
  await preloadRuntimeFetchModule();
  const { fetch: undiciFetch } = await loadUndici();
  return undiciFetch(input as Parameters<typeof undiciFetch>[0], {
    ...(init as Parameters<typeof undiciFetch>[1]),
    dispatcher: getOrCreateMcpDispatcher(),
  });
}) as unknown as typeof fetch;

// Test-only override: unit tests stub `globalThis.fetch`, which the
// dedicated undici fetch above deliberately bypasses. Follows the
// `_reset*ForTest` convention (see utils/cleanup.ts).
// 日本語: テスト専用の上書き: ユニットテストは `globalThis.fetch` をスタブ化するが、上の専用 undici fetch は
// それを意図的に迂回する。`_reset*ForTest` の命名規約に従う（utils/cleanup.ts 参照）。
let mcpFetchOverrideForTest: typeof fetch | undefined;
export function _setMcpFetchForTest(fn?: typeof fetch): void {
  mcpFetchOverrideForTest = fn;
}

// Test-only: clears the shared dispatcher cache so a test can re-evaluate
// `isTlsVerificationDisabled()` / proxy configuration under a different
// environment. Kept under its historical name; delegates to the shared
// runtimeFetchOptions cache the MCP dispatcher now lives in.
// 日本語: テスト専用: 共有ディスパッチャーのキャッシュをクリアし、テストが別の環境で
// `isTlsVerificationDisabled()` / プロキシ設定を再評価できるようにする。歴史的な名前のまま残し、
// MCP ディスパッチャーが現在置かれている runtimeFetchOptions の共有キャッシュに委譲する。
export function _resetMcpFetchDispatcherForTest(): void {
  resetDispatcherCache();
}

// 【補足】Streamable HTTP トランスポートに渡す fetch を作る。テスト用上書きがあればそれを、
// 無ければ undici の専用 fetch を土台にし、互換ラッパー（OAuth 検出・GET SSE の正規化）で包む。
function createMcpStreamableHttpFetch(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
): typeof fetch {
  return createStreamableHttpCompatibilityFetch(
    mcpServerName,
    mcpFetchOverrideForTest ?? mcpUndiciFetch,
    mcpServerConfig,
  );
}

// 【補足】ディスカバリーで見つかったプロンプト。SDK の Prompt 型に、提供元サーバー名と
// 実際に prompts/get を呼ぶ invoke 関数を足したもの（`&` は交差型 = 両方の型のプロパティを持つ）。
export type DiscoveredMCPPrompt = Prompt & {
  serverName: string;
  invoke: (params: Record<string, unknown>) => Promise<GetPromptResult>;
};

/**
 * A resource advertised by an MCP server (`resources/list`), tagged with
 * the originating server so the read path (`readMcpResource`) and the
 * `/mcp` view can address it by `(serverName, uri)`. Unlike prompts,
 * resources carry no bound `invoke` closure — they are read on demand by
 * URI via `ToolRegistry.readMcpResource`.
 *
 * 日本語
 * MCP サーバーが（`resources/list` で）公開するリソースに、提供元サーバー名を付けたもの。
 * 読み取り経路（`readMcpResource`）と `/mcp` ビューが `(serverName, uri)` で指定できるようにする。
 * プロンプトと違い、束縛された `invoke` クロージャは持たない — 必要なときに
 * `ToolRegistry.readMcpResource` で URI を指定して読む。
 */
export type DiscoveredMCPResource = Resource & {
  serverName: string;
};

// 【補足】バージョンネゴシエーションの方式。legacy = 従来の initialize ハンドシェイクのみ、
// auto = まず server/discover でプローブし、応答が無ければ（timeoutMs 後に）legacy にフォールバック。
export type McpVersionNegotiation =
  | { mode: 'legacy' }
  | { mode: 'auto'; probe: { timeoutMs: number } };

/**
 * External stdio clients negotiate automatically only when explicitly opted
 * in. Internal, remote, and default stdio transports stay on legacy.
 *
 * 日本語
 * 外部の stdio クライアントは、明示的にオプトインした場合（versionNegotiation: 'auto'）にだけ
 * 自動ネゴシエーションを行う。内部（SDK）・リモート・既定の stdio トランスポートは legacy のまま。
 * 【補足】プローブのタイムアウトは「5 秒」と「ディスカバリー上限 − フォールバック用の余裕 5 秒」の
 * 小さいほう。0 以下になる（ディスカバリー上限が短すぎる）なら legacy に戻す。
 */
export function mcpVersionNegotiationFor(
  cfg: MCPServerConfig,
): McpVersionNegotiation {
  if (
    cfg.versionNegotiation !== 'auto' ||
    isSdkMcpServerConfig(cfg) ||
    !cfg.command ||
    cfg.httpUrl ||
    cfg.url ||
    cfg.tcp
  ) {
    return { mode: 'legacy' };
  }
  const discoveryTimeoutMs = discoveryTimeoutFor(cfg);
  const probeTimeoutMs = Math.min(
    MCP_VERSION_NEGOTIATION_PROBE_TIMEOUT_MS,
    discoveryTimeoutMs - MCP_VERSION_NEGOTIATION_FALLBACK_HEADROOM_MS,
  );
  if (probeTimeoutMs <= 0) {
    return { mode: 'legacy' };
  }
  return {
    mode: 'auto',
    probe: { timeoutMs: probeTimeoutMs },
  };
}

// 【補足】SDK の MCP Client インスタンスを生成する。クライアント名・バージョン、ネゴシエーション方式、
// ページ数上限、および MCP Apps 拡張（ツールの UI を HTML リソースで返す仕組み）の対応を宣言する。
// 呼び出し元: McpClient のコンストラクターと connectToMcpServer()（プール経路も McpClient 経由で使う）。
export function createMcpClient(name: string, cfg: MCPServerConfig): Client {
  return new Client(
    { name, version: '0.0.1' },
    {
      versionNegotiation: mcpVersionNegotiationFor(cfg),
      // Keep listing until the server ends pagination. The SDK still stops on
      // repeated cursors, while its default 64-page cap turns larger valid
      // catalogs into a discovery failure that this module reports as empty.
      // 日本語: サーバーがページネーションを終えるまで一覧取得を続ける（0 = SDK 側の上限なし）。
      // SDK は同じカーソルの繰り返しでは止まるが、既定の 64 ページ上限だと正当な大規模カタログが
      // ディスカバリー失敗になり、このモジュールでは空として報告されてしまう。
      listMaxPages: 0,
      capabilities: {
        extensions: {
          [MCP_APPS_EXTENSION_ID]: {
            mimeTypes: [MCP_APP_RESOURCE_MIME_TYPE],
          },
        },
      },
    },
  );
}

// 【補足】MCP Apps: ツールの `_meta.ui.resourceUri`（新形式）または `_meta['ui/resourceUri']`
// （旧形式）から、UI 用リソースの URI を取り出す。`ui://` で始まる文字列だけを有効とする。
export function getMcpAppResourceUri(tool: {
  _meta?: Record<string, unknown>;
}): string | undefined {
  const ui = tool._meta?.['ui'];
  const nested =
    typeof ui === 'object' && ui !== null && !Array.isArray(ui)
      ? (ui as Record<string, unknown>)['resourceUri']
      : undefined;
  const value = nested ?? tool._meta?.['ui/resourceUri'];
  return typeof value === 'string' && value.startsWith('ui://')
    ? value
    : undefined;
}

// 【補足】`_meta.ui.visibility`（ツールを誰に見せるか: "model" / "app" など）を取り出す。
// 未指定なら undefined、配列でなければ空配列（＝誰にも見せない扱い）を返す。
// `(value): value is string =>` は型ガード（type predicate）で、filter 後の型を string[] に絞る。
function getMcpAppVisibility(tool: {
  _meta?: Record<string, unknown>;
}): readonly string[] | undefined {
  const ui = tool._meta?.['ui'];
  if (typeof ui !== 'object' || ui === null || Array.isArray(ui))
    return undefined;
  const visibility = (ui as Record<string, unknown>)['visibility'];
  if (visibility === undefined) return undefined;
  return Array.isArray(visibility)
    ? visibility.filter((value): value is string => typeof value === 'string')
    : [];
}

/** SEP-1865: omit tools whose visibility does not include `"model"`. （SEP-1865: visibility に `"model"` を含まないツールは除外する（LLM には見せない）） */
export function isMcpToolVisibleToModel(tool: {
  _meta?: Record<string, unknown>;
}): boolean {
  const visibility = getMcpAppVisibility(tool);
  return visibility === undefined || visibility.includes('model');
}

/**
 * Enum representing the overall MCP discovery state
 *
 * 日本語
 * MCP ディスカバリー全体の状態を表す列挙型。
 */
export enum MCPDiscoveryState {
  /** Discovery has not started yet （ディスカバリーはまだ始まっていない） */
  NOT_STARTED = 'not_started',
  /** Discovery is currently in progress （ディスカバリー実行中） */
  IN_PROGRESS = 'in_progress',
  /** Discovery has completed (with or without errors) （ディスカバリー完了。エラーの有無は問わない） */
  COMPLETED = 'completed',
}

/**
 * A client for a single MCP server.
 *
 * This class is responsible for connecting to, discovering tools from, and
 * managing the state of a single MCP server.
 *
 * 日本語
 * 1 つの MCP サーバー用のクライアント。
 *
 * このクラスは、1 つの MCP サーバーへの接続、そこからのツール発見、
 * およびそのサーバーの状態管理を担当する。
 * 【補足】内部に SDK の Client（JSON-RPC の送受信）とトランスポート（stdio / HTTP など）を持つ。
 * 典型的な使い方: new McpClient(...) → connect() → discover()（レジストリに登録）
 * または discoverAndReturn()（登録せず返すだけ。プールモード用）→ disconnect()。
 */
export class McpClient {
  private client: Client;
  private transport: Transport | undefined;
  private status: MCPServerStatus = MCPServerStatus.DISCONNECTED;
  private isDisconnecting = false;
  /**
   * captures the most recent error
   * delivered to the SDK Client's `onerror` callback. The pool entry's
   *  silent-drop block (the DISCONNECTED-on-active branch inside
   * `PoolEntry.statusChangeListener`) reads this via
   * `getLastTransportError()` to thread the upstream cause (EPIPE,
   * OAuth 401, server crash) into the `'failed'` event's `lastError`
   * string instead of emitting only the synthetic
   * `'transport disconnected (silent transport drop)'` marker. Reset
   * at the top of `connect()` so a successful reconnect clears stale
   * state. No reset on `disconnect()` — McpClient instances are GC'd
   * at pool entry teardown; field staleness has no observable
   * consumer post-disconnect.
   *
   * 日本語
   * SDK Client の `onerror` コールバックに渡された直近のエラーを保持する。プールエントリの
   * 無言切断ブロック（`PoolEntry.statusChangeListener` 内の active 時 DISCONNECTED の分岐）が
   * `getLastTransportError()` 経由でこれを読み、合成マーカー
   * `'transport disconnected (silent transport drop)'` だけでなく、上流の原因（EPIPE、
   * OAuth 401、サーバークラッシュ）を `'failed'` イベントの `lastError` に通す。
   * `connect()` の先頭でリセットし、再接続に成功したら古い状態が消えるようにする。
   * `disconnect()` ではリセットしない — McpClient のインスタンスはプールエントリの破棄時に
   * GC され、切断後にこのフィールドの古さを観測する利用者はいない。
   */
  private lastTransportError?: Error;
  private instructions: string | undefined;

  constructor(
    private readonly serverName: string,
    private readonly serverConfig: MCPServerConfig,
    private readonly toolRegistry: ToolRegistry,
    private readonly promptRegistry: PromptRegistry,
    private readonly workspaceContext: WorkspaceContext,
    private readonly debugMode: boolean,
    private readonly sendSdkMcpMessage?: SendSdkMcpMessage,
  ) {
    this.client = createMcpClient(
      `qwen-cli-mcp-client-${this.serverName}`,
      this.serverConfig,
    );
  }

  /**
   * Connects to the MCP server.
   *
   * 日本語
   * MCP サーバーに接続する。
   * 【補足】手順:
   *   1. 状態リセット（切断中フラグ、invocation context、OAuth 必要フラグ、前回のエラー）→ CONNECTING
   *   2. createTransport() で設定に応じたトランスポートを作成
   *   3. onerror ハンドラーと roots/list ハンドラー（ワークスペースのディレクトリを返す）を登録
   *   4. SDK の client.connect()（initialize ハンドシェイク）→ サーバーの instructions を取得 → CONNECTED
   *   失敗時: ネットワーク系かつ OAuth 対応なら 401 を判定して OAuth 必要フラグ or プローブ候補に登録し、
   *   DISCONNECTED にして原因を記録してから再 throw する。
   */
  async connect(): Promise<void> {
    this.isDisconnecting = false;
    invocationContextClients.delete(this.client);
    clearMcpOAuthRequirement(this.serverName, this.serverConfig);
    // clear stale upstream error from
    // any prior connect/disconnect cycle. The silent-drop reader
    // is otherwise satisfied by `undefined` and falls back to the
    // synthetic marker — but a stale error from a previous incarnation
    // would mis-attribute a fresh transport drop to an old cause.
    // 日本語: 以前の接続/切断サイクルで残った古い上流エラーを消す。無言切断の読み手は
    // `undefined` なら合成マーカーにフォールバックするので問題ないが、以前の世代の古いエラーが
    // 残っていると、新しいトランスポートの切断を古い原因のせいにしてしまう。
    this.lastTransportError = undefined;
    this.updateStatus(MCPServerStatus.CONNECTING);
    try {
      this.transport = await this.createTransport();

      this.client.onerror = (error) => {
        // Legacy Streamable HTTP can wrap a JSON-RPC -32601 response in a
        // transport error. Discovery treats that response as an absent
        // optional method, so it must not poison the healthy connection.
        // 日本語: 旧式の Streamable HTTP は JSON-RPC の -32601（メソッド未定義）応答をトランスポート
        // エラーに包むことがある。ディスカバリーはその応答を「任意メソッドが無いだけ」と扱うので、
        // 健全な接続を汚染してはならない（自分から切断中の場合も無視する）。
        if (this.isDisconnecting || isBenignMcpMethodNotFound(error)) {
          return;
        }
        // capture the upstream error
        // BEFORE the synchronous `updateStatus(DISCONNECTED)` cascades
        // to PoolEntry's statusChangeListener. The listener's
        // silent-drop block reads `lastTransportError` inline; setting
        // it ahead of `updateStatus` guarantees the field is populated
        // by the time the listener fires.
        // 日本語: 同期的な `updateStatus(DISCONNECTED)` が PoolEntry の statusChangeListener へ
        // 波及する「前に」上流エラーを記録する。リスナーの無言切断ブロックはその場で
        // `lastTransportError` を読むので、`updateStatus` より先に設定すればリスナー発火時には
        // 必ず値が入っている。
        this.lastTransportError = error;
        // Use getErrorMessage (not `error.toString()`) so the underlying
        // syscall behind opaque wrappers like undici's `TypeError: fetch
        // failed` (e.g. `ECONNREFUSED`, a proxy `502`) is surfaced instead of
        // a bare "fetch failed". Critical for diagnosing local-server /
        // proxy connectivity issues.
        // 日本語: `error.toString()` ではなく getErrorMessage を使い、undici の
        // `TypeError: fetch failed` のような中身の見えないラッパーの裏にある実際の原因
        // （例: `ECONNREFUSED`、プロキシの `502`）を表示する。ローカルサーバーや
        // プロキシの接続問題の診断に不可欠。
        debugLogger.error(
          `MCP ERROR (${this.serverName}): ${getErrorMessage(error)}`,
        );
        this.updateStatus(MCPServerStatus.DISCONNECTED);
      };

      this.client.registerCapabilities({
        roots: {},
      });

      this.client.setRequestHandler('roots/list', async () => {
        const roots = [];
        for (const dir of this.workspaceContext.getDirectories()) {
          roots.push({
            uri: pathToFileURL(dir).toString(),
            name: basename(dir),
          });
        }
        return {
          roots,
        };
      });

      await this.client.connect(this.transport, {
        timeout: this.serverConfig.timeout,
      });
      this.instructions = this.client.getInstructions();
      bindInvocationContextPolicy(this.client, this.transport);

      this.updateStatus(MCPServerStatus.CONNECTED);
    } catch (error) {
      this.instructions = undefined;
      if (
        hasNetworkTransport(this.serverConfig) &&
        supportsMcpOAuth(this.serverConfig)
      ) {
        const key = oauthRecoveryKey(this.serverName, this.serverConfig);
        const oauthChallenge = getMcpOAuthChallengeFromError(error);
        if (oauthChallenge.confirmed401) {
          setMcpOAuthRequirement(
            this.serverName,
            this.serverConfig,
            oauthChallenge.wwwAuthenticate,
          );
        } else {
          mcpServerOAuthProbeCandidates.add(key);
        }
      }
      this.updateStatus(MCPServerStatus.DISCONNECTED);
      // Preserve the cause: the manager's discovery catch swallows this
      // error (best-effort discovery), leaving the status registry's enum as
      // the only other witness. Recording it lets status consumers (e.g.
      // `qwen mcp reconnect`) tell the user WHY the connection failed
      // instead of a bare "status: disconnected" (issue #9944).
      // Same guard as `updateStatus()`: a late rejection from a doomed
      // in-flight connect (server disabled/removed mid-connect) must not
      // resurrect a cause entry that `removeMCPServerStatus` already dropped.
      // 日本語: 原因を保存する: マネージャーのディスカバリーの catch はこのエラーを握りつぶす
      // （ベストエフォートのディスカバリー）ので、ステータスレジストリの列挙値以外に証拠が残らない。
      // 記録しておけば、ステータスの利用者（例: `qwen mcp reconnect`）が単なる
      // "status: disconnected" ではなく「なぜ」接続に失敗したかをユーザーに伝えられる（issue #9944）。
      // `updateStatus()` と同じガード: 失敗が確定した実行中の接続（接続途中でサーバーが無効化/削除された）
      // からの遅れた reject が、`removeMCPServerStatus` が既に消した原因エントリを復活させてはならない。
      if (!this.isDisconnecting) {
        recordMCPServerLastError(this.serverName, getErrorMessage(error));
      }
      throw error;
    }
  }

  /**
   * Discovers tools and prompts from the MCP server.
   *
   * On error, the client's status is flipped to DISCONNECTED before the
   * error is re-thrown. Without this, a server that connects successfully
   * but then crashes (or returns no tools, or whose `tools/list` call
   * rejects) would remain `CONNECTED` in the global status registry, and
   * `Config.getFailedMcpServerNames()` — which filters by
   * `status !== CONNECTED` — would silently omit it from the
   * non-interactive failure banner. The caller (manager) still catches
   * and logs; we just need the status registry to reflect reality.
   *
   * 日本語
   * MCP サーバーからツールとプロンプト（とリソース）を発見し、レジストリに登録する。
   *
   * エラー時は、再 throw する前にクライアントのステータスを DISCONNECTED に変える。
   * これが無いと、接続には成功したがその後クラッシュした（またはツールを返さない、
   * `tools/list` が reject した）サーバーがグローバルなステータスレジストリで `CONNECTED` のまま残り、
   * `status !== CONNECTED` で絞り込む `Config.getFailedMcpServerNames()` が非対話モードの
   * 失敗バナーから黙って除外してしまう。呼び出し側（マネージャー）は引き続き catch してログに
   * 出すので、ここではステータスレジストリが実態を反映するようにするだけでよい。
   *
   * @param opts.preserveStatusOnFailure Leave the status untouched when
   *   discovery fails, instead of flipping it to DISCONNECTED. For callers
   *   that hold a live transport which must outlive a discovery failure —
   *   the `readResource` lazy-spawn path, where `readResource()` itself
   *   refuses to serve a non-CONNECTED client, so the flip would turn a
   *   best-effort discovery into a failed read. Defaults to `false`.
   *   （ディスカバリーが失敗しても DISCONNECTED に変えず、ステータスをそのままにする。
   *   ディスカバリーの失敗後も生かしておくべき稼働中トランスポートを持つ呼び出し側のため —
   *   `readResource` の遅延起動経路では `readResource()` 自体が CONNECTED でないクライアントを
   *   拒否するので、状態を変えるとベストエフォートのディスカバリーが読み取り失敗に化けてしまう。
   *   既定は `false`）
   */
  async discover(
    cliConfig: Config,
    opts?: { preserveStatusOnFailure?: boolean },
  ): Promise<void> {
    // legacy
    // `discover()` path (used by non-pool sessions and any direct
    // McpClient consumers) MUST apply config filters at discovery
    // time — pre-PR `this.discoverTools(cliConfig)` defaulted
    // `applyConfigFilters` to `true`, so `trust: true` server config
    // → tool's trust set; `includeTools`/`excludeTools` filtered out
    // disallowed tools. The refactor routed `discover()` through
    // `discoverAndReturn` which used to hardcode
    // `{ applyConfigFilters: false }` (matching pool semantics where
    // `SessionMcpView.applyTools` is the authoritative filter), but
    // that broke the legacy path: trust silently became `undefined`
    // (operators saw unexpected permission prompts) and include/
    // exclude filters were ignored. Now `discoverAndReturn` defaults
    // to applying filters; pool callers explicitly opt out.
    //
    // 日本語
    // 従来の `discover()` 経路（非プールのセッションと McpClient を直接使う利用者が使う）は、
    // ディスカバリー時に設定のフィルターを「必ず」適用しなければならない — PR 以前の
    // `this.discoverTools(cliConfig)` は `applyConfigFilters` の既定が `true` で、サーバー設定の
    // `trust: true` → ツールの trust が設定され、`includeTools`/`excludeTools` が許可されない
    // ツールを除外していた。リファクタリングで `discover()` は `discoverAndReturn` を経由する
    // ようになったが、当初そちらは `{ applyConfigFilters: false }` を固定していた（プールの意味論、
    // つまり `SessionMcpView.applyTools` が正のフィルターである前提に合わせて）。そのため従来経路が
    // 壊れた: trust が黙って `undefined` になり（運用者は想定外の許可プロンプトを見た）、
    // include/exclude フィルターも無視された。現在は `discoverAndReturn` の既定がフィルター適用で、
    // プールの呼び出し側が明示的にオプトアウトする。
    const { tools, prompts, resources } = await this.discoverAndReturn(
      cliConfig,
      { preserveStatusOnFailure: opts?.preserveStatusOnFailure },
    );
    for (const tool of tools) {
      this.toolRegistry.registerTool(tool);
    }
    for (const prompt of prompts) {
      this.promptRegistry.registerPrompt(prompt);
    }
    // Resources are registered via the Config-owned `ResourceRegistry`
    // rather than a constructor-injected field. `this.promptRegistry` is
    // already `cliConfig.getPromptRegistry()` on this non-pool path, so
    // this is the same single global registry — fetching it here avoids
    // threading a 4th registry through all ~20 `new McpClient(...)` sites.
    //
    // Clear-then-register makes re-discovery (health-monitor reconnect,
    // incremental settings-change discovery) idempotent: a resource the
    // server dropped between discoveries must not linger in the registry.
    // Mirrors `SessionMcpView.applyResources`' remove-then-register on the
    // pool path.
    //
    // Guard on `resources.length > 0`: `listMcpResources` swallows ALL errors
    // (including transient network failures / timeouts) and returns [], so an
    // unconditional clear would silently purge a server's resources whenever a
    // `resources/list` call transiently fails while tools/prompts succeed. We
    // only replace the set when we actually got one back. (Trade-off: a server
    // that legitimately drops to zero resources keeps the stale set until a
    // non-empty discovery — far less harmful than wiping good resources.)
    //
    // 日本語
    // リソースはコンストラクターで注入したフィールドではなく、Config が所有する `ResourceRegistry`
    // 経由で登録する。この非プール経路では `this.promptRegistry` は既に `cliConfig.getPromptRegistry()`
    // なので、これは同じ単一のグローバルレジストリ — ここで取得すれば、約 20 か所ある
    // `new McpClient(...)` すべてに 4 つ目のレジストリを通さずに済む。
    //
    // 「消してから登録」により再ディスカバリー（ヘルスモニターの再接続、設定変更時の増分
    // ディスカバリー）が冪等になる: ディスカバリーの間にサーバーが取り下げたリソースが
    // レジストリに残ってはならない。プール経路の `SessionMcpView.applyResources` の
    // 「外してから登録」と同じ。
    //
    // `resources.length > 0` を条件にする: `listMcpResources` は「すべての」エラー（一時的な
    // ネットワーク障害やタイムアウトを含む）を握りつぶして [] を返すので、無条件にクリアすると、
    // tools/prompts は成功したのに `resources/list` だけが一時的に失敗したときに、サーバーの
    // リソースを黙って消してしまう。実際に取得できたときだけ集合を置き換える。（トレードオフ:
    // 本当にリソースが 0 件になったサーバーは、空でないディスカバリーまで古い集合が残る —
    // 正しいリソースを消すよりはるかに害が少ない。）
    const resourceRegistry = cliConfig.getResourceRegistry();
    if (resources.length > 0) {
      resourceRegistry.removeResourcesByServer(this.serverName);
      for (const resource of resources) {
        resourceRegistry.registerResource(resource);
      }
    }
  }

  /**
   * Pure discovery — returns tools and prompts WITHOUT registering them.
   *
   * pool path: a single shared `McpClient` produces this
   * snapshot once; per-session `SessionMcpView` instances each
   * register a filtered/decorated copy into their own registries.
   *
   * Behavior mirrors `discover()` for error handling: status flips to
   * DISCONNECTED on any failure (so the global status registry +
   * `getFailedMcpServerNames()` reflect reality), then re-throws.
   * `opts.preserveStatusOnFailure` opts out of the flip.
   *
   * Returns the same combined "no prompts or tools" error that `discover()`
   * raised previously, so callers that distinguish "server up but empty" from
   * "server down" still get the right signal.
   *
   * 日本語
   * 純粋なディスカバリー — ツールとプロンプトを登録「せずに」返す。
   *
   * プール経路: 共有の `McpClient` 1 つがこのスナップショットを 1 回だけ作り、セッションごとの
   * `SessionMcpView` がそれぞれ、フィルター/装飾したコピーを自分のレジストリに登録する。
   *
   * エラー処理は `discover()` と同じ: どんな失敗でもステータスを DISCONNECTED に変え（グローバルな
   * ステータスレジストリと `getFailedMcpServerNames()` が実態を反映するように）、再 throw する。
   * `opts.preserveStatusOnFailure` でこの変更をオプトアウトできる。
   *
   * 以前 `discover()` が投げていたのと同じ「プロンプトもツールも無い」複合エラーを返すので、
   * 「サーバーは動いているが空」と「サーバーが落ちている」を区別する呼び出し側は正しい信号を得られる。
   * 【補足】ツール一覧・プロンプト一覧・リソース一覧の取得は互いに独立なので Promise.all で並列実行する。
   *
   * @param opts.applyConfigFilters Whether to apply `includeTools` /
   *   `excludeTools` filtering and set the `trust` field on returned
   *   tools at discovery time. Defaults to `true` (legacy `discover()`
   *   semantics). Pool callers pass `false` because per-session
   *   `SessionMcpView.applyTools` is the authoritative filter
   *   (otherwise pool-mode trust + filtering would apply twice
   *   inconsistently across sessions).
   *   （ディスカバリー時に `includeTools` / `excludeTools` のフィルタリングを行い、返すツールに
   *   `trust` を設定するかどうか。既定は `true`（従来の `discover()` の意味論）。プールの呼び出し側は
   *   `false` を渡す。セッションごとの `SessionMcpView.applyTools` が正のフィルターだからで、
   *   そうしないとプールモードで trust とフィルタリングがセッション間で不整合なまま二重に適用される）
   * @param opts.preserveStatusOnFailure Skip the DISCONNECTED flip.
   *   See `discover()`. Defaults to `false`.
   *   （DISCONNECTED への変更をスキップする。`discover()` 参照。既定は `false`）
   */
  async discoverAndReturn(
    cliConfig: Config,
    opts?: {
      applyConfigFilters?: boolean;
      preserveStatusOnFailure?: boolean;
    },
  ): Promise<{
    tools: DiscoveredMCPTool[];
    prompts: DiscoveredMCPPrompt[];
    resources: DiscoveredMCPResource[];
  }> {
    if (this.status !== MCPServerStatus.CONNECTED) {
      throw new Error('Client is not connected.');
    }

    try {
      // Prompts, resources, and tools are independent reads with no data
      // dependency; run them concurrently (the SDK client multiplexes
      // requests by JSON-RPC id) to save round-trips per server at startup.
      // Each helper retries transient errors internally, then swallows
      // permanent errors and returns [], so Promise.all never rejects here.
      // 日本語: プロンプト・リソース・ツールはデータ依存の無い独立した読み取りなので並行実行し
      // （SDK クライアントは JSON-RPC の id でリクエストを多重化する）、起動時のサーバーごとの往復を
      // 減らす。各ヘルパーは一時的なエラーを内部でリトライし、恒久的なエラーは握りつぶして [] を
      // 返すので、ここで Promise.all が reject することはない。
      // 【補足】Promise.all は Java の CompletableFuture.allOf に近いが、結果を配列で受け取れる
      // （分割代入 `const [a, b, c] = ...` で取り出している）。
      const [prompts, resources, toolDiscovery] = await Promise.all([
        listMcpPrompts(this.serverName, this.client),
        listMcpResources(this.serverName, this.client),
        discoverToolsWithMetadata(
          this.serverName,
          this.serverConfig,
          this.client,
          cliConfig,
          { applyConfigFilters: opts?.applyConfigFilters ?? true },
        ),
      ]);
      const tools = applyListingAppResourceUi(toolDiscovery.tools, resources);

      // 【補足】プロンプト・ツール・リソースがすべて 0 件なら「何も無い」エラーにする。
      // ただし visibility（モデル非表示）で除外されたツールがあった場合は、サーバーは
      // 実際には何かを提供しているので失敗扱いにしない。
      if (
        prompts.length === 0 &&
        tools.length === 0 &&
        resources.length === 0 &&
        !toolDiscovery.hadVisibilityFilteredTools
      ) {
        throw new Error('No prompts, tools, or resources found on the server.');
      }

      return { tools, prompts, resources };
    } catch (error) {
      // Skipped for `preserveStatusOnFailure` callers: "discovery found
      // nothing" is not "the transport is down" — a transient list blip is
      // indistinguishable from a server that advertises nothing, and the
      // lazy-spawn read path's `readResource()` refuses to serve a client
      // this flip just marked DISCONNECTED.
      // 日本語: `preserveStatusOnFailure` の呼び出し側ではスキップする: 「ディスカバリーで何も
      // 見つからなかった」は「トランスポートが落ちている」ではない — 一時的な一覧取得の失敗は
      // 何も公開していないサーバーと区別できず、遅延起動の読み取り経路の `readResource()` は、
      // ここで DISCONNECTED にされたクライアントへの読み取りを拒否してしまう。
      if (!opts?.preserveStatusOnFailure) {
        this.updateStatus(MCPServerStatus.DISCONNECTED);
      }
      // Same carrier as `connect()`'s catch: the manager swallows this error
      // for best-effort discovery; keep the cause retrievable for status
      // consumers (issue #9944). Gated like the status write so a server
      // removed mid-discovery doesn't get an orphan cause entry resurrected.
      // 日本語: `connect()` の catch と同じ原因の受け渡し: マネージャーはベストエフォートの
      // ディスカバリーのためこのエラーを握りつぶすので、ステータスの利用者が原因を取得できるよう
      // 残しておく（issue #9944）。ステータス書き込みと同じ条件にし、ディスカバリー途中で削除された
      // サーバーについて、宙に浮いた原因エントリが復活しないようにする。
      if (!this.isDisconnecting) {
        recordMCPServerLastError(this.serverName, getErrorMessage(error));
      }
      throw error;
    }
  }

  /**
   * Disconnects from the MCP server.
   *
   * The intentional DISCONNECTED status update must reach the global
   * registry — `getFailedMcpServerNames()` filters on `status !== CONNECTED`
   * and the Footer's MCP health pill subscribes to the registry. Going
   * through `updateStatus()` would have it swallowed by the
   * `isDisconnecting` guard whose only purpose is to suppress LATE writes
   * from a stale `connect()` catch. We therefore write the local field and
   * the global registry directly, then flip `isDisconnecting = true` to
   * shut down propagation from any in-flight `connect()` / `discover()`
   * whose catch will fire after the transport has been torn down.
   *
   * 日本語
   * MCP サーバーから切断する。
   *
   * 意図的な DISCONNECTED のステータス更新はグローバルレジストリに届かなければならない —
   * `getFailedMcpServerNames()` は `status !== CONNECTED` で絞り込み、フッターの MCP ヘルス表示は
   * レジストリを購読している。`updateStatus()` を通すと、古い `connect()` の catch からの「遅れた」
   * 書き込みを抑止することだけが目的の `isDisconnecting` ガードに飲み込まれてしまう。そこで
   * ローカルのフィールドとグローバルレジストリに直接書き込み、その後 `isDisconnecting = true` にして、
   * トランスポート破棄後に catch が発火する実行中の `connect()` / `discover()` からの伝播を止める。
   */
  async disconnect(): Promise<void> {
    // Set the local status BEFORE flipping `isDisconnecting`. A concurrent
    // `discover()` reading `this.status` would otherwise see the stale
    // CONNECTED value and try to register tools that we're about to drop.
    // 日本語: `isDisconnecting` を立てる「前に」ローカルのステータスを設定する。そうしないと、
    // 並行する `discover()` が `this.status` の古い CONNECTED を読み、これから捨てるツールを
    // 登録しようとしてしまう。
    this.status = MCPServerStatus.DISCONNECTED;
    updateMCPServerStatus(this.serverName, MCPServerStatus.DISCONNECTED);
    this.isDisconnecting = true;
    if (this.transport) {
      // Streamable HTTP only: the SDK's `transport.close()` aborts local
      // state but leaves the server-side session alive. Per spec, a client
      // that no longer needs a session SHOULD terminate it explicitly
      // (`terminateSession()` sends the DELETE). Without this, a session we
      // abandon keeps occupying the server: single-session HTTP servers
      // then reject every later `initialize` with "Server already
      // initialized" (issue #9944 — e.g. the internal reconnect path or a
      // later `qwen mcp reconnect` can never recover them), and
      // multi-session servers accumulate orphaned sessions. Best-effort —
      // a dead/unreachable server must not block teardown. Must run BEFORE
      // `close()` aborts the transport's request machinery.
      // 日本語: Streamable HTTP のみ: SDK の `transport.close()` はローカルの状態を中断するが、
      // サーバー側のセッションは生かしたままにする。仕様では、セッションが不要になったクライアントは
      // 明示的に終了すべき（SHOULD）とされる（`terminateSession()` が DELETE を送る）。これが無いと、
      // 放棄したセッションがサーバーを占有し続ける: 単一セッションの HTTP サーバーは以後のすべての
      // `initialize` を "Server already initialized" で拒否し（issue #9944 — 例: 内部の再接続経路や
      // 後の `qwen mcp reconnect` では二度と回復できない）、複数セッションのサーバーには孤児
      // セッションが溜まる。ベストエフォート — 死んだ/到達不能なサーバーが後始末を妨げてはならない。
      // `close()` がトランスポートのリクエスト機構を中断する「前に」実行する必要がある。
      // 【補足】`as { terminateSession?: ... }` は構造的型付けによるダックタイピング:
      // メソッドが存在するトランスポート（Streamable HTTP）の場合だけ呼ぶ。
      const streamableTransport = this.transport as {
        terminateSession?: () => Promise<void>;
      };
      if (typeof streamableTransport.terminateSession === 'function') {
        try {
          // Bound the DELETE: the SDK's `terminateSession()` has no timeout
          // of its own (the MCP undici dispatcher runs with
          // `headersTimeout: 0, bodyTimeout: 0`), and the transport's abort
          // controller is only aborted by `close()` below — after this
          // await. A live-but-unresponsive server would otherwise hang
          // `disconnect()` (and every teardown caller) indefinitely. On
          // timeout `runWithTimeout` rejects into the catch below (logged,
          // then falls through to `close()`, which aborts the still-in-flight
          // request) — same contract as the pool spawn/restart bounds.
          // 日本語: DELETE の時間を制限する: SDK の `terminateSession()` 自体にはタイムアウトが無く
          // （MCP の undici ディスパッチャーは `headersTimeout: 0, bodyTimeout: 0` で動く）、
          // トランスポートの AbortController が中断されるのはこの await の「後」の `close()` だけ。
          // そうしないと、生きているが応答しないサーバーが `disconnect()`（と後始末の全呼び出し元）を
          // 無期限にハングさせる。タイムアウト時は `runWithTimeout` が下の catch に reject し
          // （ログを出してから `close()` に進み、実行中のリクエストを中断する）— プールの
          // spawn/restart の上限と同じ契約。
          await runWithTimeout(
            streamableTransport.terminateSession(),
            TERMINATE_SESSION_TIMEOUT_MS,
            `terminateSession for server '${this.serverName}'`,
          );
        } catch (error) {
          debugLogger.debug(
            `Could not terminate MCP session for server '${this.serverName}' during disconnect (continuing): ${getErrorMessage(error)}`,
          );
        }
      }
      await this.transport.close();
    }
    this.client.close();
    this.instructions = undefined;
  }

  /**
   * Returns the current status of the client.
   *
   * 日本語
   * クライアントの現在のステータスを返す（このインスタンス固有の値。グローバル Map とは別）。
   */
  getStatus(): MCPServerStatus {
    return this.status;
  }

  /**
   * The OS pid of the spawned MCP child process, if this is a stdio
   * transport and the child is currently alive. Returns `undefined`
   * for remote transports (sse / http / websocket) and for stdio
   * transports that have not yet connected or have already exited.
   *
   * `PoolEntry.forceShutdown` reads this to enumerate
   * descendant pids (via `listDescendantPids`) before calling
   * `client.disconnect()`, so wrapper processes like
   * `npx @modelcontextprotocol/server-X` and `uvx ...` don't leak.
   *
   * 日本語
   * stdio トランスポートで子プロセスが生きている場合、起動した MCP 子プロセスの OS の pid を返す。
   * リモートトランスポート（sse / http / websocket）や、まだ接続していない/既に終了した
   * stdio トランスポートでは `undefined` を返す。
   *
   * `PoolEntry.forceShutdown` はこれを読み、`client.disconnect()` を呼ぶ前に
   * （`listDescendantPids` で）子孫の pid を列挙して、`npx @modelcontextprotocol/server-X` や
   * `uvx ...` のようなラッパープロセスが漏れないようにする。
   */
  getTransportPid(): number | undefined {
    const t = this.transport as { pid?: number | null } | undefined;
    if (!t || typeof t.pid !== 'number' || t.pid <= 0) return undefined;
    return t.pid;
  }

  /**
   * expose the most recent SDK Client
   * `onerror` payload so PoolEntry's silent-drop block can thread
   * the upstream cause (EPIPE, OAuth 401, server-side crash) into the
   * `'failed'` event's `lastError` string. Returns `undefined` if no
   * error has been observed since the last `connect()`. Caller falls
   * back to the synthetic marker on `undefined`. Population site: the
   * `client.onerror` arrow inside `connect()` (this file). Consumer:
   * the silent-drop block inside `PoolEntry.statusChangeListener`.
   *
   * 日本語
   * SDK Client の `onerror` に渡された直近のエラーを公開し、PoolEntry の無言切断ブロックが
   * 上流の原因（EPIPE、OAuth 401、サーバー側のクラッシュ）を `'failed'` イベントの `lastError` に
   * 通せるようにする。直前の `connect()` 以降エラーが観測されていなければ `undefined` を返し、
   * 呼び出し側は合成マーカーにフォールバックする。設定箇所: `connect()` 内の `client.onerror`
   * アロー関数（このファイル）。利用箇所: `PoolEntry.statusChangeListener` 内の無言切断ブロック。
   */
  getLastTransportError(): Error | undefined {
    return this.lastTransportError;
  }

  // 【補足】initialize 応答でサーバーが返した instructions（LLM 向けの利用説明）。
  // McpClientManager.getServerInstructions() が集め、モデル向けのリマインダーに組み込まれる。
  getInstructions(): string | undefined {
    return this.instructions;
  }

  clearOAuthState(): void {
    clearMcpOAuthRequirement(this.serverName, this.serverConfig);
  }

  // 【補足】MCP の resources/read を実行してリソース内容を取得する。
  // 呼び出し元は McpClientManager.readResource()（さらにその上流が ToolRegistry.readMcpResource で、
  // read_mcp_resource ツールや `@server:uri` 展開から使われる）。
  // 結果は mcp-resource-content.ts の formatMcpResourceContents() で LLM 用に整形される。
  async readResource(
    uri: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReadResourceResult> {
    if (this.status !== MCPServerStatus.CONNECTED) {
      throw new Error('Client is not connected.');
    }

    // No `getServerCapabilities()?.resources` precheck, to match the lenient
    // `listMcpResources` discovery path: a server that answers `resources/list`
    // but under-declares the `resources` capability would otherwise have its
    // resources discovered, listed in `/mcp`, and offered in `@server:`
    // completion, yet fail on read with a misleading "does not support
    // resources" error. The v2 typed helper skips the wire request when the
    // capability is omitted, so modern sessions use it only when `resources`
    // is declared; otherwise we issue the same raw request as the legacy path.
    // 日本語: `getServerCapabilities()?.resources` の事前チェックはしない。寛容な `listMcpResources` の
    // ディスカバリー経路と揃えるため: `resources/list` には答えるが `resources` 機能の宣言が不十分な
    // サーバーだと、リソースは発見され `/mcp` に一覧され `@server:` 補完にも出るのに、読み取りで
    // 「resources に対応していない」という誤解を招くエラーで失敗してしまう。v2 の型付きヘルパーは
    // 機能が宣言されていないと通信自体を省略するので、新しいセッションでは `resources` が宣言されて
    // いるときだけそれを使い、そうでなければ従来経路と同じ生のリクエストを送る。
    if (canUseModernTypedHelper(this.client, 'resources')) {
      return this.client.readResource({ uri }, options);
    }
    return this.client.request(
      { method: 'resources/read', params: { uri } },
      ReadResourceResultSchema,
      options,
    );
  }

  private updateStatus(status: MCPServerStatus): void {
    this.status = status;
    // Once disconnect has begun, don't propagate further status changes to
    // the global registry. An in-flight `connect()` whose catch block fires
    // after `disableMcpServer` has already removed the entry would otherwise
    // silently resurrect the server and the Footer's MCP health pill would
    // continue to count it as offline.
    // 日本語: 切断が始まった後は、それ以上のステータス変更をグローバルレジストリに伝播しない。
    // そうしないと、`disableMcpServer` が既にエントリを削除した後に catch が発火した実行中の
    // `connect()` が、黙ってサーバーを復活させ、フッターの MCP ヘルス表示がそれをオフラインとして
    // 数え続けてしまう。
    if (this.isDisconnecting) {
      return;
    }
    updateMCPServerStatus(this.serverName, status);
  }

  private async createTransport(): Promise<Transport> {
    return createTransport(
      this.serverName,
      this.serverConfig,
      this.debugMode,
      this.sendSdkMcpMessage,
    );
  }
}

/**
 * Track the overall MCP discovery state
 *
 * 日本語
 * MCP ディスカバリー全体の状態を保持する（モジュールレベルのグローバル変数）。
 */
let mcpDiscoveryState: MCPDiscoveryState = MCPDiscoveryState.NOT_STARTED;

/**
 * Map to track which MCP servers have been discovered to require OAuth
 *
 * 日本語
 * OAuth が必要と判明した MCP サーバーを記録する Map（キーはサーバー名）。
 */
export const mcpServerRequiresOAuth: Map<string, boolean> = new Map();

// 【補足】OAuth 関連のモジュールレベル状態。キーは oauthRecoveryKey()（サーバー名 + \0 + URL）。
//   - mcpServerOAuthChallenges: 401 応答の WWW-Authenticate ヘッダー値
//   - mcpServerOAuthRequirements: OAuth 必要と確定したキー
//   - mcpServerOAuthProbeCandidates: 接続失敗したが 401 か未確定で、HEAD プローブで確かめる候補
//   - mcpServerOAuthProbeInFlight: 実行中のプローブ（同じキーの重複プローブをまとめる）
//   - mcpServerOAuthProbeVersions: クリアごとに増える版数。古いプローブ結果を捨てるために使う
//   - automaticOAuthInFlight / automaticOAuthQueue: 自動 OAuth を 1 つずつ直列に実行するための状態
const mcpServerOAuthChallenges = new Map<string, string>();
const mcpServerOAuthRequirements = new Set<string>();
const mcpServerOAuthProbeCandidates = new Set<string>();
const mcpServerOAuthProbeInFlight = new Map<string, Promise<boolean>>();
const mcpServerOAuthProbeVersions = new Map<string, number>();
const automaticOAuthInFlight = new Map<string, Promise<boolean>>();
let automaticOAuthQueue: Promise<void> = Promise.resolve();

/**
 * Get the current MCP discovery state
 *
 * 日本語
 * 現在の MCP ディスカバリー状態を取得する。
 */
export function getMCPDiscoveryState(): MCPDiscoveryState {
  return mcpDiscoveryState;
}

/**
 * expose a setter so
 * `McpClientManager.discoverAllMcpToolsViaPool` can update the
 * module-global `mcpDiscoveryState`. Pre-fix the pool path only
 * updated the manager-local state, leaving the global at
 * `NOT_STARTED` while pool discovery was running or already
 * complete — `GET /workspace/mcp` and the MCP preflight cell read
 * the global and reported `not_started` for a workspace whose
 * discovery had finished. Per-session managers don't have the
 * concept of "ALL workspace discovery complete" anymore in pool
 * mode, so the pool path becomes the canonical writer when active.
 *
 * 日本語
 * `McpClientManager.discoverAllMcpToolsViaPool` がモジュールグローバルな `mcpDiscoveryState` を
 * 更新できるよう setter を公開する。修正前のプール経路はマネージャー内のローカル状態しか更新せず、
 * プールのディスカバリーが実行中または完了済みでもグローバルは `NOT_STARTED` のままだった —
 * `GET /workspace/mcp` と MCP のプリフライト表示はグローバルを読むので、ディスカバリーが終わった
 * ワークスペースについて `not_started` と報告していた。プールモードではセッションごとの
 * マネージャーは「ワークスペースの全ディスカバリー完了」という概念をもう持たないので、
 * プール有効時はプール経路が正式な書き込み役になる。
 */
export function setMCPDiscoveryState(state: MCPDiscoveryState): void {
  mcpDiscoveryState = state;
}

/**
 * Extract WWW-Authenticate header from error message string.
 * This is a more robust approach than regex matching.
 *
 * 日本語
 * エラーメッセージ文字列から WWW-Authenticate ヘッダーを抽出する。
 * 正規表現でのマッチングより堅牢な方法。
 * 【注意: 実装との差異】「正規表現より堅牢」とあるが、実装は複数の正規表現パターンを順に試している。
 * 【補足】SDK がエラーを文字列化してヘッダー情報を失う場合に備え、メッセージ本文から拾い出す。
 *
 * @param errorString The error message string （エラーメッセージ文字列）
 * @returns The www-authenticate header value if found, null otherwise （見つかれば www-authenticate ヘッダーの値、無ければ null）
 */
function extractWWWAuthenticateHeader(errorString: string): string | null {
  // Try multiple patterns to extract the header
  // ヘッダーを抽出するため複数のパターン（ヘッダー形式、JSON 形式、単引用符形式）を試す
  const patterns = [
    /www-authenticate:\s*([^\n\r]+)/i,
    /WWW-Authenticate:\s*([^\n\r]+)/i,
    /"www-authenticate":\s*"([^"]+)"/i,
    /'www-authenticate':\s*'([^']+)'/i,
  ];

  for (const pattern of patterns) {
    const match = errorString.match(pattern);
    if (match) {
      return match[1].trim();
    }
  }

  return null;
}

// 【補足】OAuth 状態のキー: `サーバー名\0URL`。同名でも URL が変われば別の状態として扱う
// （\0 はサーバー名に含まれ得ない区切り文字として使っている）。
function oauthRecoveryKey(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
): string {
  return `${mcpServerName}\0${mcpServerConfig.httpUrl ?? mcpServerConfig.url ?? ''}`;
}

// 【補足】MCP 標準の OAuth（動的ディスカバリー）を使える設定か。authProviderType が未指定か
// DYNAMIC_DISCOVERY の場合のみ true（Google 認証やサービスアカウント等の別方式なら false）。
function supportsMcpOAuth(mcpServerConfig: MCPServerConfig): boolean {
  return (
    !mcpServerConfig.authProviderType ||
    mcpServerConfig.authProviderType === AuthProviderType.DYNAMIC_DISCOVERY
  );
}

// 【補足】エラーから「401 が確定したか」と WWW-Authenticate の値を取り出す。
// ステータスコードが取れなければ、メッセージ中に単独の "401" があるかで判定する。
function getMcpOAuthChallengeFromError(error: unknown): {
  confirmed401: boolean;
  wwwAuthenticate: string;
} {
  const errorString = getErrorMessage(error);
  return {
    confirmed401:
      getErrorStatus(error) === 401 || /(^|\D)401(\D|$)/.test(errorString),
    wwwAuthenticate: extractWWWAuthenticateHeader(errorString) ?? '',
  };
}

// 【補足】OAuth が必要と確定したことを記録する（プローブ候補から外し、チャレンジ値を保存）。
// 新しい WWW-Authenticate が空なら以前の値を保持する。
function setMcpOAuthRequirement(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  wwwAuthenticate: string,
): void {
  const key = oauthRecoveryKey(mcpServerName, mcpServerConfig);
  mcpServerOAuthProbeCandidates.delete(key);
  mcpServerOAuthRequirements.add(key);
  mcpServerOAuthChallenges.set(
    key,
    wwwAuthenticate || mcpServerOAuthChallenges.get(key) || '',
  );
  mcpServerRequiresOAuth.set(mcpServerName, true);
}

// 【補足】OAuth 必要状態をクリアする（connect() の先頭などで呼ばれる）。版数を進めることで、
// 実行中の古いプローブが後から「OAuth 必要」を書き戻すのを防ぐ。同名サーバーの他 URL の
// 要求が残っていなければ mcpServerRequiresOAuth からも削除する。
function clearMcpOAuthRequirement(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
): void {
  const key = oauthRecoveryKey(mcpServerName, mcpServerConfig);
  mcpServerOAuthProbeVersions.set(
    key,
    (mcpServerOAuthProbeVersions.get(key) ?? 0) + 1,
  );
  mcpServerOAuthProbeCandidates.delete(key);
  mcpServerOAuthRequirements.delete(key);
  mcpServerOAuthChallenges.delete(key);
  const serverPrefix = `${mcpServerName}\0`;
  if (
    ![...mcpServerOAuthRequirements].some((candidate) =>
      candidate.startsWith(serverPrefix),
    )
  ) {
    mcpServerRequiresOAuth.delete(mcpServerName);
  }
}

// 【補足】MCP サーバーが OAuth を要求しているかを判定する（true = OAuth が必要）。
// 判定の順序:
//   1. ネットワーク系トランスポートでない / MCP OAuth 非対応 → false
//   2. エラーが渡され 401 が確定 → 記録して true
//   3. エラー無しで、プローブ候補でも確定済みでもない → false
//   4. 既に確定済み → true
//   5. 実行中のプローブがあればその結果を共有、無ければ HEAD リクエスト（5 秒タイムアウト、
//      リダイレクト追従なし）を送り、401 なら記録して true。版数が変わっていたら結果を捨てる。
// 呼び出し元: packages/core/src/tools/mcp-client-manager.ts など（接続失敗後の OAuth 判定）。
export async function probeMcpServerForOAuth(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  error?: unknown,
): Promise<boolean> {
  if (
    !hasNetworkTransport(mcpServerConfig) ||
    !supportsMcpOAuth(mcpServerConfig)
  ) {
    return false;
  }

  const key = oauthRecoveryKey(mcpServerName, mcpServerConfig);
  if (error !== undefined) {
    const challenge = getMcpOAuthChallengeFromError(error);
    if (challenge.confirmed401) {
      setMcpOAuthRequirement(
        mcpServerName,
        mcpServerConfig,
        challenge.wwwAuthenticate,
      );
      return true;
    }
  } else if (
    !mcpServerOAuthProbeCandidates.has(key) &&
    !mcpServerOAuthRequirements.has(key)
  ) {
    return false;
  }

  if (mcpServerOAuthRequirements.has(key)) {
    return true;
  }

  const existingProbe = mcpServerOAuthProbeInFlight.get(key);
  if (existingProbe) {
    return existingProbe;
  }
  const probeVersion = mcpServerOAuthProbeVersions.get(key) ?? 0;

  const probe = (async () => {
    try {
      const response = await fetch(
        mcpServerConfig.httpUrl || mcpServerConfig.url!,
        {
          method: 'HEAD',
          headers: {
            ...mcpServerConfig.headers,
            Accept: mcpServerConfig.httpUrl
              ? 'application/json'
              : 'text/event-stream',
          },
          redirect: 'manual',
          signal: AbortSignal.timeout(5000),
        },
      );
      if (response.status === 401) {
        if ((mcpServerOAuthProbeVersions.get(key) ?? 0) !== probeVersion) {
          return false;
        }
        setMcpOAuthRequirement(
          mcpServerName,
          mcpServerConfig,
          response.headers.get('www-authenticate') ?? '',
        );
        return true;
      }
    } catch (fetchError) {
      debugLogger.debug(
        `Failed to probe MCP server for OAuth challenge: ${getErrorMessage(fetchError)}`,
      );
    }

    mcpServerOAuthProbeCandidates.delete(key);
    return false;
  })().finally(() => {
    mcpServerOAuthProbeInFlight.delete(key);
  });
  mcpServerOAuthProbeInFlight.set(key, probe);
  return probe;
}

/**
 * Handle automatic OAuth discovery and authentication for a server.
 *
 * 日本語
 * サーバーに対する OAuth の自動ディスカバリーと認証を処理する。
 * 【補足】手順: (1) WWW-Authenticate からリソースメタデータ URI を取り出し、OAuth 設定
 * （認可 URL・トークン URL・スコープ）を発見（無ければサーバーのベース URL から発見を試みる）→
 * (2) MCPOAuthProvider.authenticate() でブラウザを使った認可フローを実行し、トークンを保存する。
 * 失敗はすべてログに出して false を返す（例外は投げない）。
 *
 * @param mcpServerName The name of the MCP server （MCP サーバー名）
 * @param mcpServerConfig The MCP server configuration （MCP サーバー設定）
 * @param wwwAuthenticate The www-authenticate header value （www-authenticate ヘッダーの値）
 * @returns True if OAuth was successfully configured and authenticated, false otherwise （OAuth の設定と認証に成功すれば true、それ以外は false）
 */
async function handleAutomaticOAuth(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  wwwAuthenticate: string,
): Promise<boolean> {
  try {
    debugLogger.info(`'${mcpServerName}' requires OAuth authentication`);

    // Always try to parse the resource metadata URI from the www-authenticate header
    // まず www-authenticate ヘッダーからリソースメタデータの URI を解析してみる
    let oauthConfig;
    const resourceMetadataUri =
      OAuthUtils.parseWWWAuthenticateHeader(wwwAuthenticate);
    if (resourceMetadataUri) {
      oauthConfig = await retryWithBackoff(
        () => OAuthUtils.discoverOAuthConfig(resourceMetadataUri),
        `${mcpServerName}/oauth-discovery`,
        { maxRetries: 1 },
      );
    } else if (hasNetworkTransport(mcpServerConfig)) {
      // Fallback: try to discover OAuth config from the base URL
      // フォールバック: ベース URL（プロトコル + ホスト）から OAuth 設定の発見を試みる
      const serverUrl = new URL(
        mcpServerConfig.httpUrl || mcpServerConfig.url!,
      );
      const baseUrl = `${serverUrl.protocol}//${serverUrl.host}`;
      oauthConfig = await retryWithBackoff(
        () => OAuthUtils.discoverOAuthConfig(baseUrl),
        `${mcpServerName}/oauth-discovery`,
        { maxRetries: 1 },
      );
    }

    if (!oauthConfig) {
      debugLogger.error(
        `Could not configure OAuth for server '${mcpServerName}'. ` +
          getMcpOAuthDialogInstruction('authenticate', mcpServerName),
      );
      return false;
    }

    // OAuth configuration discovered - proceed with authentication
    // OAuth 設定を発見できた — 認証に進む

    // Create OAuth configuration for authentication
    // 認証用の OAuth 設定を作る
    const oauthAuthConfig = {
      enabled: true,
      authorizationUrl: oauthConfig.authorizationUrl,
      tokenUrl: oauthConfig.tokenUrl,
      scopes: oauthConfig.scopes || [],
    };

    // Perform OAuth authentication
    // Pass the server URL for proper discovery
    // OAuth 認証を実行する。正しくディスカバリーできるようサーバー URL も渡す。
    const serverUrl = mcpServerConfig.httpUrl || mcpServerConfig.url;
    debugLogger.info(
      `Starting OAuth authentication for server '${mcpServerName}'...`,
    );
    const authProvider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    await authProvider.authenticate(mcpServerName, oauthAuthConfig, serverUrl);

    debugLogger.info(
      `OAuth authentication successful for server '${mcpServerName}'`,
    );
    return true;
  } catch (error) {
    debugLogger.error(
      `Failed to handle automatic OAuth for server '${mcpServerName}': ${getErrorMessage(error)}`,
    );
    return false;
  }
}

// 【補足】自動 OAuth に 60 秒の上限をかける。Promise.race で recovery とタイマーを競争させ、
// タイムアウト時は false で解決する（reject しない）。ユーザーがブラウザで認可を放置しても
// 接続処理全体が止まらないようにするため。finally でタイマーを確実に解除する。
async function withAutomaticOAuthTimeout(
  recovery: Promise<boolean>,
  mcpServerName: string,
): Promise<boolean> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<boolean>((resolve) => {
    timeout = setTimeout(() => {
      debugLogger.error(
        `Timed out handling automatic OAuth for server '${mcpServerName}'. ` +
          getMcpOAuthDialogInstruction('authenticate', mcpServerName),
      );
      resolve(false);
    }, AUTOMATIC_MCP_OAUTH_TIMEOUT_MS);
  });

  try {
    return await Promise.race([recovery, timedOut]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

// 【補足】OAuth が必要と確定したサーバーについて、自動 OAuth（ブラウザ起動を伴う）を試みる。
// 条件: ブラウザ起動が許可されている、MCP OAuth 対応、httpUrl を持つか oauth.enabled、
// かつ mcpServerOAuthRequirements に登録済み。同じキーの実行中処理があれば共有し、
// 異なるサーバーの OAuth は automaticOAuthQueue で直列化する（ブラウザで複数の認可画面が
// 同時に開くのを防ぐ）。キューは成功/失敗どちらでも次に進めるよう undefined に変換して繋ぐ。
export async function attemptAutomaticMcpOAuth(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  allowBrowserLaunch: boolean,
): Promise<boolean> {
  if (
    !allowBrowserLaunch ||
    !supportsMcpOAuth(mcpServerConfig) ||
    (!mcpServerConfig.httpUrl && !mcpServerConfig.oauth?.enabled)
  ) {
    return false;
  }

  const key = oauthRecoveryKey(mcpServerName, mcpServerConfig);
  if (!mcpServerOAuthRequirements.has(key)) {
    return false;
  }
  const existing = automaticOAuthInFlight.get(key);
  if (existing) {
    return existing;
  }

  const recovery = automaticOAuthQueue
    .then(() =>
      withAutomaticOAuthTimeout(
        handleAutomaticOAuth(
          mcpServerName,
          mcpServerConfig,
          mcpServerOAuthChallenges.get(key) ?? '',
        ),
        mcpServerName,
      ),
    )
    .finally(() => {
      automaticOAuthInFlight.delete(key);
    });
  automaticOAuthInFlight.set(key, recovery);
  automaticOAuthQueue = recovery.then(
    () => undefined,
    () => undefined,
  );
  return recovery;
}

/**
 * Create a transport with OAuth token for the given server configuration.
 *
 * 日本語
 * 指定したサーバー設定に対し、OAuth トークン付きのトランスポートを作る
 * （httpUrl なら Streamable HTTP、url なら SSE。どちらも Authorization: Bearer ヘッダーを付ける）。
 *
 * @param mcpServerName The name of the MCP server （MCP サーバー名）
 * @param mcpServerConfig The MCP server configuration （MCP サーバー設定）
 * @param accessToken The OAuth access token （OAuth のアクセストークン）
 * @returns The transport with OAuth token, or null if creation fails （OAuth トークン付きのトランスポート。作成に失敗したら null）
 */
async function createTransportWithOAuth(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  accessToken: string,
): Promise<StreamableHTTPClientTransport | SSEClientTransport | null> {
  try {
    if (mcpServerConfig.httpUrl) {
      // Create HTTP transport with OAuth token
      // OAuth トークン付きの HTTP トランスポートを作る
      const oauthHeaders = {
        ...mcpServerConfig.headers,
        Authorization: `Bearer ${accessToken}`,
      };
      const oauthTransportOptions: StreamableHTTPClientTransportOptions = {
        fetch: createMcpStreamableHttpFetch(mcpServerName, mcpServerConfig),
        requestInit: {
          headers: oauthHeaders,
          ...(agentPluginForbidsRedirect(
            mcpServerConfig,
            new Headers(oauthHeaders),
          )
            ? { redirect: 'manual' as const }
            : {}),
        },
      };

      return new StreamableHTTPClientTransport(
        new URL(mcpServerConfig.httpUrl),
        oauthTransportOptions,
      );
    } else if (mcpServerConfig.url) {
      // Create SSE transport with OAuth token in Authorization header
      // Authorization ヘッダーに OAuth トークンを入れた SSE トランスポートを作る
      return new SSEClientTransport(new URL(mcpServerConfig.url), {
        requestInit: {
          headers: {
            ...mcpServerConfig.headers,
            Authorization: `Bearer ${accessToken}`,
          },
        },
      });
    }

    return null;
  } catch (error) {
    debugLogger.error(
      `Failed to create OAuth transport for server '${mcpServerName}': ${getErrorMessage(error)}`,
    );
    return null;
  }
}

/**
 * Discovers tools from all configured MCP servers and registers them with the tool registry.
 * It orchestrates the connection and discovery process for each server defined in the
 * configuration, as well as any server specified via a command-line argument.
 *
 *
 * 日本語
 * 設定されたすべての MCP サーバーからツールを発見し、ツールレジストリに登録する。
 * 設定で定義された各サーバー、およびコマンドライン引数で指定されたサーバーについて、
 * 接続とディスカバリーの処理を取りまとめる。
 * 【補足】旧来の（プールを使わない）一括ディスカバリー経路。各サーバーの connectAndDiscover() を
 * Promise.all で並行実行し、終了時（成否に関わらず finally）に状態を COMPLETED にする。
 *
 * @param mcpServers A record of named MCP server configurations. （名前付きの MCP サーバー設定の集合）
 * @param mcpServerCommand An optional command string for a dynamically specified MCP server. （動的に指定された MCP サーバー用の任意のコマンド文字列）
 * @param toolRegistry The central registry where discovered tools will be registered. （発見したツールを登録する中央レジストリ）
 * @returns A promise that resolves when the discovery process has been attempted for all servers. （全サーバーのディスカバリーを試み終えたら解決する Promise）
 */

export async function discoverMcpTools(
  mcpServers: Record<string, MCPServerConfig>,
  mcpServerCommand: string | undefined,
  toolRegistry: ToolRegistry,
  promptRegistry: PromptRegistry,
  debugMode: boolean,
  workspaceContext: WorkspaceContext,
  cliConfig: Config,
): Promise<void> {
  mcpDiscoveryState = MCPDiscoveryState.IN_PROGRESS;
  try {
    mcpServers = populateMcpServerCommand(
      mcpServers,
      mcpServerCommand,
      cliConfig.getTargetDir(),
    );

    const discoveryPromises = Object.entries(mcpServers).map(
      ([mcpServerName, mcpServerConfig]) =>
        connectAndDiscover(
          mcpServerName,
          mcpServerConfig,
          toolRegistry,
          promptRegistry,
          debugMode,
          workspaceContext,
          cliConfig,
        ),
    );
    await Promise.all(discoveryPromises);
  } finally {
    mcpDiscoveryState = MCPDiscoveryState.COMPLETED;
  }
}

// 【補足】設定 `mcp.serverCommand`（Config の mcpServerCommand）で渡されたコマンド文字列を shell-quote で引数に分解し、
// `mcp` という名前のサーバーとして設定に追加する。さらに cwd が渡されていれば、cwd 未指定の
// stdio サーバーにセッションの cwd を補う。
/** Visible for Testing （テストのために公開） */
export function populateMcpServerCommand(
  mcpServers: Record<string, MCPServerConfig>,
  mcpServerCommand: string | undefined,
  cwd?: string,
): Record<string, MCPServerConfig> {
  let result = mcpServers;
  if (mcpServerCommand) {
    const cmd = mcpServerCommand;
    const args = parse(cmd, process.env) as string[];
    if (args.some((arg) => typeof arg !== 'string')) {
      throw new Error('failed to parse mcpServerCommand: ' + cmd);
    }
    result = {
      ...result,
      mcp: {
        command: args[0],
        args: args.slice(1),
        cwd,
      },
    };
  }
  if (cwd === undefined) return result;
  // Stamp the session cwd onto implicit stdio servers so a worktree
  // relocation rebinds them (cwd is part of the pool fingerprint). The
  // predicate mirrors mcpTransportOf's order — tcp before command — so a
  // config carrying both stays a websocket server and is not stamped.
  // 日本語: 暗黙の（cwd 未指定の）stdio サーバーにセッションの cwd を刻み、worktree の移動時に
  // 再バインドされるようにする（cwd はプールの指紋の一部）。判定条件は mcpTransportOf の順序
  // — command より tcp が先 — に合わせてあり、両方を持つ設定は websocket サーバーのままで
  // cwd は刻まれない。
  return Object.fromEntries(
    Object.entries(result).map(([name, server]) => [
      name,
      server.command !== undefined &&
      server.httpUrl === undefined &&
      server.url === undefined &&
      server.tcp === undefined &&
      server.type !== 'sdk' &&
      server.cwd === undefined
        ? { ...server, cwd }
        : server,
    ]),
  );
}

/**
 * Connects to an MCP server and discovers available tools, registering them with the tool registry.
 * This function handles the complete lifecycle of connecting to a server, discovering tools,
 * and cleaning up resources if no tools are found.
 *
 *
 * 日本語
 * MCP サーバーに接続して利用可能なツールを発見し、ツールレジストリに登録する。
 * サーバーへの接続、ツールの発見、ツールが見つからなかった場合のリソース後始末までの
 * ライフサイクル全体を扱う。
 * 【補足】McpClient クラスを使わず、SDK の Client を直接扱う旧来の経路。エラーは throw せず
 * ログとステータス（DISCONNECTED）に反映するだけ。
 *
 * @param mcpServerName The name identifier for this MCP server （この MCP サーバーの名前）
 * @param mcpServerConfig Configuration object containing connection details （接続の詳細を含む設定オブジェクト）
 * @param toolRegistry The registry to register discovered tools with （発見したツールを登録するレジストリ）
 * @param sendSdkMcpMessage Optional callback for SDK MCP servers to route messages via control plane. （SDK MCP サーバー用に、コントロールプレーン経由でメッセージを送る任意のコールバック）
 * @returns Promise that resolves when discovery is complete （ディスカバリー完了時に解決する Promise）
 */
export async function connectAndDiscover(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  toolRegistry: ToolRegistry,
  promptRegistry: PromptRegistry,
  debugMode: boolean,
  workspaceContext: WorkspaceContext,
  cliConfig: Config,
  sendSdkMcpMessage?: SendSdkMcpMessage,
): Promise<void> {
  updateMCPServerStatus(mcpServerName, MCPServerStatus.CONNECTING);

  let mcpClient: Client | undefined;
  try {
    mcpClient = await connectToMcpServer(
      mcpServerName,
      mcpServerConfig,
      debugMode,
      workspaceContext,
      sendSdkMcpMessage,
    );

    mcpClient.onerror = (error) => {
      // Match the pooled client path above: a legacy transport may surface an
      // optional method's JSON-RPC -32601 as an error callback, even though
      // discovery correctly treats it as "method not found".
      // 日本語: 上のプール用クライアントの経路と合わせる: 旧式のトランスポートは、ディスカバリーが
      // 正しく「メソッドが無い」と扱う任意メソッドの JSON-RPC -32601 を、エラーコールバックとして
      // 通知してくることがある。
      if (isBenignMcpMethodNotFound(error)) {
        return;
      }
      debugLogger.error(`MCP ERROR (${mcpServerName}):`, error.toString());
      updateMCPServerStatus(mcpServerName, MCPServerStatus.DISCONNECTED);
    };

    // Attempt to discover prompts, resources, and tools
    // プロンプト・リソース・ツールの発見を試みる（この経路では順番に実行する）
    const prompts = await discoverPrompts(
      mcpServerName,
      mcpClient,
      promptRegistry,
    );
    const resources = await discoverResources(
      mcpServerName,
      mcpClient,
      cliConfig.getResourceRegistry(),
    );
    const toolDiscovery = await discoverToolsWithMetadata(
      mcpServerName,
      mcpServerConfig,
      mcpClient,
      cliConfig,
    );
    const tools = applyListingAppResourceUi(toolDiscovery.tools, resources);

    // If we found no prompts, resources, or tools, it's a failed discovery
    // プロンプト・リソース・ツールのどれも見つからなければ、ディスカバリー失敗とする
    if (
      prompts.length === 0 &&
      resources.length === 0 &&
      tools.length === 0 &&
      !toolDiscovery.hadVisibilityFilteredTools
    ) {
      throw new Error('No prompts, tools, or resources found on the server.');
    }

    // If we found anything, the server is connected
    // 何か見つかればサーバーは接続済み
    updateMCPServerStatus(mcpServerName, MCPServerStatus.CONNECTED);
    // A successful connect proves authentication works now — clear the sticky
    // 401 marker so later unrelated outages aren't mislabeled as auth failures.
    // 接続成功は現在認証が機能している証拠 — 残っている 401 の印を消し、後で無関係な障害が
    // 起きたときに認証失敗と誤表示されないようにする。
    clearMcpOAuthRequirement(mcpServerName, mcpServerConfig);

    // Register any discovered tools
    // 発見したツールを登録する
    for (const tool of tools) {
      toolRegistry.registerTool(tool);
    }
  } catch (error) {
    if (mcpClient) {
      mcpClient.close();
    }
    debugLogger.error(
      `Error connecting to MCP server '${mcpServerName}': ${getErrorMessage(
        error,
      )}`,
    );
    updateMCPServerStatus(mcpServerName, MCPServerStatus.DISCONNECTED);
  }
}

/**
 * Applies resource listing UI metadata (`_meta.ui`) to matching discovered tools.
 *
 * 日本語
 * リソース一覧の UI メタデータ（`_meta.ui`）を、対応する発見済みツールに適用する。
 * 【補足】MCP Apps: ツールの appResourceUri と一致する URI のリソースが `_meta.ui` を持っていれば、
 * その UI 情報でツールを装飾した新しいインスタンスに置き換える（元のツールは変更しない）。
 *
 * @param tools Discovered tools. （発見済みのツール）
 * @param resources Resources whose `_meta.ui` decorates matching tools. （`_meta.ui` で対応ツールを装飾するリソース）
 * @returns The updated tool list. （更新後のツール一覧）
 */
function applyListingAppResourceUi(
  tools: DiscoveredMCPTool[],
  resources: readonly DiscoveredMCPResource[],
): DiscoveredMCPTool[] {
  if (tools.length === 0 || resources.length === 0) return tools;
  const uiByUri = new Map<string, Record<string, unknown>>();
  for (const resource of resources) {
    const meta = resource._meta;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) continue;
    const ui = meta['ui'];
    if (!ui || typeof ui !== 'object' || Array.isArray(ui)) continue;
    uiByUri.set(resource.uri, ui as Record<string, unknown>);
  }
  if (uiByUri.size === 0) return tools;
  return tools.map((tool) => {
    const listingUi = tool.appResourceUri
      ? uiByUri.get(tool.appResourceUri)
      : undefined;
    return listingUi ? tool.withAppResourceUi(listingUi) : tool;
  });
}

// 【補足】discoverToolsWithMetadata() の結果からツール一覧だけを返す公開ラッパー。
export async function discoverTools(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  mcpClient: Client,
  cliConfig: Config,
  opts?: { applyConfigFilters?: boolean },
): Promise<DiscoveredMCPTool[]> {
  return (
    await discoverToolsWithMetadata(
      mcpServerName,
      mcpServerConfig,
      mcpClient,
      cliConfig,
      opts,
    )
  ).tools;
}

// 【補足】ツールディスカバリーの結果。hadVisibilityFilteredTools は「モデル非表示や名前衝突で
// 除外したツールがあった」ことを示し、0 件でもサーバーを「空」扱いしないために使う。
type ToolDiscoveryResult = {
  tools: DiscoveredMCPTool[];
  hadVisibilityFilteredTools: boolean;
};

// 【補足】MCP サーバーの tools/list を取得し、DiscoveredMCPTool（LLM が呼べるツール）の配列に変換する中核処理。
// 手順:
//   1. listTools(): カーソルを辿って全ページ取得（ページ上限・カーソル重複で停止）し、
//      同名ツールが複数宣言されていればそのグループごと除外する
//   2. @google/genai の mcpToTool() で FunctionDeclaration（関数呼び出し用スキーマ）に変換
//      （retryWithBackoff で一時的エラーをリトライ）
//   3. 生のツール一覧から annotations（readOnlyHint 等）と MCP Apps の UI リソース URI を収集
//   4. 各宣言について: 名前無し→スキップ、include/exclude フィルター、visibility 判定を行い
//      DiscoveredMCPTool を生成（trust・タイムアウト・アノテーション等を設定）
// 呼び出し元: McpClient.discoverAndReturn()、connectAndDiscover()、discoverTools()。
// エラーは握りつぶして空配列を返す（Method not found 以外はログに出す）。
async function discoverToolsWithMetadata(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  mcpClient: Client,
  cliConfig: Config,
  opts?: { applyConfigFilters?: boolean },
): Promise<ToolDiscoveryResult> {
  try {
    // 【補足】動的 import（await import(...)）で @google/genai を遅延ロードし、起動時の読み込みを軽くする。
    const { mcpToTool } = await import('@google/genai');
    const listedTools: Array<
      Awaited<ReturnType<Client['listTools']>>['tools'][number]
    > = [];
    let collidedToolNames: string[] = [];
    let didListTools = false;
    // Clients without getProtocolEra (tests and the genai adapter) keep the
    // typed helper. Modern sessions use it only when `tools` is declared;
    // otherwise the v2 helper returns [] without a wire request.
    // 日本語: getProtocolEra を持たないクライアント（テストや genai アダプター）は型付きヘルパーを使い続ける。
    // 新しいセッションでは `tools` が宣言されているときだけそれを使う。そうでないと v2 ヘルパーは
    // 通信せずに [] を返してしまう。
    const requestTools = async (params?: { cursor?: string }) =>
      typeof mcpClient.getProtocolEra !== 'function' ||
      canUseModernTypedHelper(mcpClient, 'tools')
        ? await mcpClient.listTools(params)
        : await mcpClient.request(
            { method: 'tools/list', params: params ?? {} },
            ListToolsResultSchema,
          );
    // Walk the whole cursor chain inside one call: the duplicate counts have to
    // span every page, and a retry (which restarts at the first page) must
    // start from empty bookkeeping. @google/genai is then handed a single
    // terminal page — its pager terminates by counting yielded tools, so a page
    // filtered down to nothing would leave it issuing tools/list forever when a
    // server repeats a cursor.
    // 日本語: 1 回の呼び出しの中でカーソルの連鎖をすべて辿る: 重複数は全ページにまたがって数える
    // 必要があり、リトライ（先頭ページからやり直す）は空の集計から始めなければならないため。
    // その後 @google/genai には終端の 1 ページだけを渡す — genai のページャーは返されたツール数を
    // 数えて終了を判定するので、フィルターで空になったページがあると、サーバーがカーソルを
    // 繰り返す場合に tools/list を永遠に発行し続けてしまう。
    const listTools = async () => {
      const tools: typeof listedTools = [];
      const declarationCounts = new Map<string, number>();
      const seenCursors = new Set<string>();
      let pages = 0;
      let cursor: string | undefined;
      do {
        if (pages >= MCP_MAX_TOOL_LIST_PAGES) {
          // A server that mints a fresh cursor per call never repeats one and
          // never terminates the chain, so bound the walk itself.
          // 日本語: 呼び出しごとに新しいカーソルを発行するサーバーはカーソルを繰り返さず連鎖も終えないので、
          // 走査そのものに上限をかける。
          debugLogger.warn(
            `MCP server '${mcpServerName}' stopped paginating tools/list ` +
              `after ${MCP_MAX_TOOL_LIST_PAGES} pages.`,
          );
          break;
        }
        pages++;
        const result = await requestTools(
          cursor === undefined ? undefined : { cursor },
        );
        for (const tool of result.tools) {
          tools.push(tool);
          declarationCounts.set(
            tool.name,
            (declarationCounts.get(tool.name) ?? 0) + 1,
          );
        }
        const next = result.nextCursor;
        // @google/genai's pager treats a falsy cursor as the end of the chain,
        // so `''` is terminal here too — otherwise the last page is fetched
        // twice and every tool on it is counted as a duplicate.
        // 日本語: @google/genai のページャーは falsy なカーソルを連鎖の終わりとみなすので、ここでも `''` を
        // 終端とする — そうしないと最後のページを 2 回取得し、そのページの全ツールが重複として数えられる。
        if (!next) break;
        // A server that ignores the cursor would otherwise loop here forever.
        // カーソルを無視するサーバーだと、ここで永遠にループしてしまう（同じカーソルが再び来たら止める）。
        if (seenCursors.has(next)) {
          debugLogger.warn(
            `MCP server '${mcpServerName}' repeated cursor '${next}' while ` +
              `listing tools; stopping after ${tools.length} declarations.`,
          );
          break;
        }
        seenCursors.add(next);
        cursor = next;
      } while (cursor !== undefined);
      didListTools = true;
      listedTools.length = 0;
      listedTools.push(...tools);
      collidedToolNames = [...declarationCounts]
        .filter(([, count]) => count > 1)
        .map(
          ([name, count]) => `'${name}' (${count} conflicting declarations)`,
        );
      // A duplicated name has no single command behind `tools/call`, so no
      // declaration of it can be advertised safely: drop the whole group
      // rather than electing an arbitrary one (#15741).
      // 日本語: 重複した名前の裏には `tools/call` で呼ぶ単一のコマンドが無いので、どの宣言も安全に公開できない:
      // 任意の 1 つを選ぶのではなく、そのグループ全体を除外する（#15741）。
      return {
        tools: tools.filter((tool) => declarationCounts.get(tool.name) === 1),
        nextCursor: undefined,
      };
    };
    // @google/genai still types this structural adapter against SDK v1. Its
    // discovery path only calls listTools(); execution stays on the v2 client.
    // Legacy listTools must remain lenient because some servers implement
    // tools/list without declaring the tools capability during initialization.
    // 日本語: @google/genai はこの構造的なアダプターをいまだに SDK v1 の型で扱う。genai のディスカバリー経路は
    // listTools() しか呼ばず、実行は v2 クライアントのまま。一部のサーバーは初期化時に tools 機能を宣言せずに
    // tools/list を実装しているので、従来の listTools は寛容なままでなければならない。
    // 【補足】`as unknown as T` は型を強制的に変換する二段キャスト（Java の無検査キャストに近い）。
    const discoveryClient = { listTools } as unknown as GenAiMcpClient;
    const mcpCallableTool = mcpToTool(discoveryClient, {
      timeout: mcpServerConfig.timeout ?? MCP_DEFAULT_TIMEOUT_MSEC,
    });
    const tool = await retryWithBackoff(
      () => mcpCallableTool.tool(),
      `${mcpServerName}/tools/list`,
    );

    if (!Array.isArray(tool.functionDeclarations)) {
      // This is a valid case for a prompt-only server
      // プロンプトだけを提供するサーバーでは正当なケース
      return { tools: [], hadVisibilityFilteredTools: false };
    }

    if (collidedToolNames.length > 0) {
      debugLogger.warn(
        `MCP server '${mcpServerName}' returned duplicate tool names ` +
          `${collidedToolNames.join(', ')}. Skipping every declaration of ` +
          `each duplicated name.`,
      );
    }

    // Fetch raw tool list from MCP client to get annotations (readOnlyHint, etc.)
    // that are not preserved by mcpToTool's functionDeclarations conversion.
    // 日本語: mcpToTool の functionDeclarations 変換では失われるアノテーション（readOnlyHint など）を得るため、
    // MCP クライアントから生のツール一覧を取得する（通常は上の listTools で取得済みのものを再利用する）。
    const annotationsMap = new Map<string, McpToolAnnotations>();
    const appResourceUriMap = new Map<string, string>();
    try {
      if (!didListTools) await listTools();
      for (const mcpTool of listedTools) {
        if (mcpTool.annotations) {
          annotationsMap.set(mcpTool.name, mcpTool.annotations);
        }
        const resourceUri = getMcpAppResourceUri(mcpTool);
        if (resourceUri) appResourceUriMap.set(mcpTool.name, resourceUri);
      }
    } catch {
      // If listTools fails, proceed without annotations — non-critical
      // listTools が失敗してもアノテーション無しで続行する — 致命的ではない
      debugLogger.error(
        `Failed to fetch tool annotations from MCP server '${mcpServerName}'`,
      );
    }

    const mcpTimeout = mcpServerConfig.timeout ?? MCP_DEFAULT_TIMEOUT_MSEC;
    const applyConfigFilters = opts?.applyConfigFilters ?? true;
    const discoveredTools: DiscoveredMCPTool[] = [];
    let hadVisibilityFilteredTools = false;
    for (const funcDecl of tool.functionDeclarations) {
      try {
        if (!funcDecl.name) {
          // emit the
          // malformed-funcDecl warning inline rather than calling
          // `isEnabled` solely for its side effect. Pre-fix
          // `isEnabled(funcDecl, ...)` was invoked just to trigger
          // the warn log inside it (return value ignored), which
          // misuses isEnabled as a logging helper. The warning text
          // is the same as the one in isEnabled (line 1618-1620);
          // keeping it here keeps the call site readable and lets
          // isEnabled stay a pure predicate.
          // 日本語: 不正な funcDecl（名前無し）の警告は、副作用目的で `isEnabled` を呼ぶのではなくその場で出す。
          // 修正前は内部の warn ログを出すためだけに `isEnabled(funcDecl, ...)` を呼んでおり（戻り値は無視）、
          // isEnabled をログ用ヘルパーとして誤用していた。警告文は isEnabled 内のもの（line 1618-1620）と同じ。
          // ここに置くことで呼び出し箇所が読みやすくなり、isEnabled を純粋な判定関数のままにできる。
          debugLogger.warn(
            `Discovered a function declaration without a name from MCP server '${mcpServerName}'. Skipping.`,
          );
          continue;
        }

        if (
          applyConfigFilters &&
          !isEnabled(funcDecl, mcpServerName, mcpServerConfig)
        ) {
          continue;
        }

        const listed = listedTools.find(
          (mcpTool) => mcpTool.name === funcDecl.name,
        );
        const appVisibility = listed ? getMcpAppVisibility(listed) : undefined;
        // 【補足】モデルに見せないツールは、"app"（MCP Apps の UI からだけ呼ぶ）向けなら登録は残し、
        // そうでなければ完全にスキップする。
        if (listed && !isMcpToolVisibleToModel(listed)) {
          hadVisibilityFilteredTools = true;
          if (!appVisibility?.includes('app')) continue;
        }

        discoveredTools.push(
          new DiscoveredMCPTool(
            mcpCallableTool,
            mcpServerName,
            funcDecl.name!,
            funcDecl.description ?? '',
            funcDecl.parametersJsonSchema ?? { type: 'object', properties: {} },
            applyConfigFilters ? mcpServerConfig.trust : undefined,
            undefined,
            cliConfig,
            mcpClient, // raw MCP Client for direct callTool with progress （進捗通知付きで callTool を直接呼ぶための生の MCP Client）
            mcpTimeout,
            cliConfig?.getMcpToolIdleTimeoutMs?.(),
            annotationsMap.get(funcDecl.name!),
            mcpServerConfig.alwaysLoadTools === true,
            invocationContextClients.has(mcpClient),
            appResourceUriMap.get(funcDecl.name!),
            undefined,
            {
              appResourceMaxBytes: mcpServerConfig.appResourceMaxBytes,
              appResourceTimeoutMs: mcpServerConfig.appResourceTimeoutMs,
              // Raw, not defaulted: lets App warnings tell a written
              // `timeout` from `MCP_DEFAULT_TIMEOUT_MSEC`.
              // 既定値を補わない生の値: App の警告が、明示的に書かれた `timeout` と
              // `MCP_DEFAULT_TIMEOUT_MSEC` を区別できるようにする。
              timeout: mcpServerConfig.timeout,
              extensionName: mcpServerConfig.extensionName,
              scope: mcpServerConfig.scope,
            },
            appVisibility,
          ),
        );
      } catch (error) {
        debugLogger.error(
          `Error discovering tool: '${
            funcDecl.name
          }' from MCP server '${mcpServerName}': ${(error as Error).message}`,
        );
      }
    }
    // A server whose every declaration collided is not an empty server: the
    // caller must not report it as "found nothing" and mark it DISCONNECTED,
    // since the warning above already named the colliding tools.
    // 日本語: すべての宣言が衝突したサーバーは空のサーバーではない: 衝突したツール名は上の警告で
    // 既に示しているので、呼び出し側が「何も見つからない」と報告して DISCONNECTED にしてはならない。
    return {
      tools: discoveredTools,
      hadVisibilityFilteredTools:
        hadVisibilityFilteredTools || collidedToolNames.length > 0,
    };
  } catch (error) {
    if (!isMethodNotFound(error)) {
      debugLogger.error(
        `Error discovering tools from ${mcpServerName}: ${getErrorMessage(
          error,
        )}`,
      );
    }
    return { tools: [], hadVisibilityFilteredTools: false };
  }
}

/**
 * True when an MCP request failed because the method is not implemented.
 * JSON-RPC guarantees the numeric code (`-32601`), so that is the primary,
 * precise check. The message fallback (for transports that drop the code)
 * keeps the original case-sensitive exact substring `'Method not found'` —
 * deliberately NOT a broad `/method not found/i`, which would also swallow
 * unrelated errors like "Error in method not found handler: ...". Transport
 * wrappers use the stricter JSON-RPC body/status predicate below; a wrapper
 * that fails that gate is not treated as a method-not-found message.
 *
 * 日本語
 * MCP リクエストが「メソッド未実装」で失敗した場合に true。JSON-RPC は数値コード（`-32601`）を
 * 保証するので、それが主要で正確な判定になる。メッセージによるフォールバック（コードを落とす
 * トランスポート向け）は、元の大文字小文字を区別した完全な部分文字列 `'Method not found'` を維持する
 * — 意図的に広い `/method not found/i` にはしない。そうすると "Error in method not found handler: ..." の
 * ような無関係なエラーまで飲み込んでしまうため。トランスポートのラッパーには下のより厳しい JSON-RPC の
 * 本文/ステータス判定を使い、その関門を通らないラッパーは method-not-found のメッセージとは扱わない。
 */
function isMethodNotFound(error: unknown): boolean {
  // Use the same JSON-RPC body predicate as the status callback. This keeps
  // transport-wrapped -32601 responses quiet even when their message wording
  // is not the literal "Method not found".
  // 日本語: ステータスコールバックと同じ JSON-RPC 本文の判定を使う。これにより、メッセージの文言が
  // 文字どおりの "Method not found" でなくても、トランスポートに包まれた -32601 応答を静かに扱える。
  if (isBenignMcpMethodNotFound(error)) return true;
  // A recognized transport error that fails the body/status gate must not
  // fall through to the message substring, which could hide a 401 or 503.
  // 日本語: 本文/ステータスの関門を通らなかった既知のトランスポートエラーは、メッセージの部分文字列判定に
  // 進ませてはならない（401 や 503 を隠してしまう可能性がある）。
  if (isLegacyMcpTransportError(error)) return false;
  const code = (error as { code?: unknown } | null)?.code;
  // Direct protocol errors reach discovery as request rejections rather than
  // transport callbacks, so retain the numeric JSON-RPC fallback for them.
  // 日本語: プロトコルエラーそのものは、トランスポートのコールバックではなくリクエストの reject として
  // ディスカバリーに届くので、それら向けに数値の JSON-RPC コードによる判定を残す。
  if (code === -32601) return true;
  return error instanceof Error && error.message.includes('Method not found');
}

// 【補足】旧 SSE トランスポートのエラーメッセージ形式 "Error POSTing to endpoint (HTTP nnn): <本文>" に一致する正規表現。
// 1 番目のキャプチャが HTTP ステータス、2 番目が応答本文。
const LEGACY_MCP_SSE_ERROR_PATTERN =
  /^Error POSTing to endpoint(?: \(HTTP (\d{3})\))?:\s*([\s\S]*)$/u;

// 【補足】SDK の HTTP エラー（SdkHttpError）または旧 SSE 形式のエラーかどうか。
function isLegacyMcpTransportError(error: unknown): boolean {
  return (
    error instanceof SdkHttpError ||
    (error instanceof Error && LEGACY_MCP_SSE_ERROR_PATTERN.test(error.message))
  );
}

const LEGACY_MCP_METHOD_NOT_FOUND_STATUSES = new Set([400, 404, 405, 422, 501]);

/**
 * Legacy HTTP transports may surface JSON-RPC method-not-found as a structured
 * HTTP error or as a plain error message containing `(HTTP nnn): {body}`.
 * Only allow HTTP 400, 404, 405, 422, or 501 with a valid JSON-RPC body;
 * 401, 403, missing/other statuses, and unrelated transport errors must still
 * retire the connection.
 *
 * 日本語
 * 旧式の HTTP トランスポートは、JSON-RPC の method-not-found を構造化された HTTP エラーとして、
 * または `(HTTP nnn): {body}` を含む単なるエラーメッセージとして通知することがある。
 * HTTP 400、404、405、422、501 かつ正しい JSON-RPC 本文の場合だけ許容する。401、403、
 * ステータス無し/その他のステータス、無関係なトランスポートエラーでは、引き続き接続を終了させる。
 * 【補足】判定手順: (1) トランスポートエラーか → (2) ステータスを構造化データ or メッセージ先頭から取得 →
 * (3) 許容ステータスか → (4) 本文中の最初の `{` 以降を JSON として解析し、jsonrpc='2.0' かつ
 * error.code=-32601 か。
 */
function isBenignMcpMethodNotFound(error: unknown): boolean {
  if (!isLegacyMcpTransportError(error)) return false;

  const sdkHttpError = error instanceof SdkHttpError ? error : undefined;
  const legacySseResponse =
    error instanceof Error
      ? error.message.match(LEGACY_MCP_SSE_ERROR_PATTERN)
      : undefined;
  const embeddedStatus = legacySseResponse?.[1];
  const sdkHttpStatus = sdkHttpError?.data?.['status'];
  const sdkHttpResponseText = sdkHttpError?.data?.['text'];
  const responseText =
    typeof sdkHttpResponseText === 'string'
      ? sdkHttpResponseText
      : legacySseResponse?.[2];
  // Prefer transport-owned structured status. Older SSE transports expose
  // only a plain SDK-generated `Error POSTing ... (HTTP nnn): <body>` message;
  // parse status only from that prefix, never from the peer-controlled body.
  // 日本語: トランスポートが持つ構造化されたステータスを優先する。古い SSE トランスポートは SDK が生成した
  // `Error POSTing ... (HTTP nnn): <body>` という単なるメッセージしか出さないので、ステータスはその接頭部分
  // からだけ解析し、相手（サーバー）が制御できる本文からは決して取らない。
  const status =
    typeof sdkHttpStatus === 'number'
      ? sdkHttpStatus
      : embeddedStatus === undefined
        ? undefined
        : Number(embeddedStatus);
  // Legacy servers and gateways use more than HTTP 400 for this JSON-RPC
  // response. Keep the accepted mappings explicit so authentication errors
  // and unrelated server failures still retire the connection.
  // 日本語: 旧式のサーバーやゲートウェイは、この JSON-RPC 応答に HTTP 400 以外も使う。許容する対応を明示的に
  // 保ち、認証エラーや無関係なサーバー障害では引き続き接続を終了させる。
  if (
    status === undefined ||
    !LEGACY_MCP_METHOD_NOT_FOUND_STATUSES.has(status)
  ) {
    return false;
  }
  if (responseText === undefined) return false;

  const jsonStart = responseText.indexOf('{');
  if (jsonStart === -1) return false;
  try {
    const payload = JSON.parse(responseText.slice(jsonStart)) as {
      jsonrpc?: unknown;
      error?: { code?: unknown };
    };
    return payload.jsonrpc === '2.0' && payload.error?.code === -32601;
  } catch {
    return false;
  }
}

/**
 * v2 typed list/read helpers return empty (or skip the call) when the
 * server omitted that capability. Use them only when the capability is
 * declared; otherwise fall back to a raw request so under-declared
 * servers stay visible.
 *
 * 日本語
 * v2 の型付き list/read ヘルパーは、サーバーがその機能（capability）を省略していると空を返す
 * （または呼び出し自体を省略する）。機能が宣言されているときだけそれを使い、そうでなければ
 * 生のリクエストにフォールバックして、宣言が不十分なサーバーも見えるようにする。
 * 【補足】`?.()` はメソッドが存在する場合だけ呼ぶオプショナル呼び出し。
 */
function canUseModernTypedHelper(
  mcpClient: Client,
  capability: 'prompts' | 'resources' | 'tools',
): boolean {
  return (
    mcpClient.getProtocolEra?.() === 'modern' &&
    Boolean(mcpClient.getServerCapabilities?.()?.[capability])
  );
}

/**
 * Pure prompt listing. Asks the MCP server for its prompts and returns
 * enriched `DiscoveredMCPPrompt[]` (with `serverName` + bound `invoke`)
 * WITHOUT registering them anywhere. pool uses this so a single
 * shared transport can produce the snapshot once and let each session's
 * `SessionMcpView` register into its own registry.
 *
 * Returns `[]` on protocol errors or when the server has no prompts —
 * matches `discoverPrompts` swallow-and-continue behavior.
 *
 * We deliberately do NOT skip the wire request when
 * `getServerCapabilities()?.prompts` is absent. A non-trivial number of
 * real MCP servers implement `prompts/list` but under-declare (or omit)
 * the `prompts` capability in their `initialize` response; the v2 typed
 * helper returns `[]` without a request in that case. Modern sessions
 * therefore use the helper only when the capability is declared;
 * otherwise we issue the same raw `prompts/list` request as the legacy
 * path. A server that truly lacks prompts answers with JSON-RPC error code
 * `-32601`, which the catch below swallows silently; legacy HTTP wrappers are
 * accepted only when their status and response body pass the transport gate.
 *
 * 日本語
 * 純粋なプロンプト一覧取得。MCP サーバーにプロンプトを問い合わせ、拡張した `DiscoveredMCPPrompt[]`
 * （`serverName` と束縛済みの `invoke` 付き）を、どこにも登録「せずに」返す。プールはこれを使い、
 * 共有トランスポート 1 つでスナップショットを 1 回だけ作り、各セッションの `SessionMcpView` が
 * それぞれのレジストリに登録できるようにする。
 *
 * プロトコルエラー時やサーバーにプロンプトが無いときは `[]` を返す — `discoverPrompts` の
 * 「握りつぶして続行」と同じ振る舞い。
 *
 * `getServerCapabilities()?.prompts` が無くても、意図的に通信を省略しない。実際の MCP サーバーの
 * 少なくない数が `prompts/list` を実装しながら、`initialize` 応答で `prompts` 機能を不十分に宣言
 * （または省略）しており、その場合 v2 の型付きヘルパーは通信せずに `[]` を返す。そのため新しい
 * セッションでは機能が宣言されているときだけヘルパーを使い、そうでなければ従来経路と同じ生の
 * `prompts/list` リクエストを送る。本当にプロンプトを持たないサーバーは JSON-RPC エラーコード `-32601` で
 * 答え、下の catch が静かに握りつぶす。旧式の HTTP ラッパーは、ステータスと応答本文がトランスポートの
 * 関門を通る場合だけ受け入れる。
 */
export async function listMcpPrompts(
  mcpServerName: string,
  mcpClient: Client,
): Promise<DiscoveredMCPPrompt[]> {
  try {
    const response = await retryWithBackoff(
      () =>
        canUseModernTypedHelper(mcpClient, 'prompts')
          ? mcpClient.listPrompts()
          : mcpClient.request(
              { method: 'prompts/list', params: {} },
              ListPromptsResultSchema,
            ),
      `${mcpServerName}/prompts/list`,
    );

    return response.prompts.map((prompt) => ({
      ...prompt,
      serverName: mcpServerName,
      invoke: (params: Record<string, unknown>) =>
        invokeMcpPrompt(mcpServerName, mcpClient, prompt.name, params),
    }));
  } catch (error) {
    // It's okay if this fails, not all servers will have prompts.
    // Don't log an error if the method is not found, which is a common case.
    // 失敗しても問題ない。すべてのサーバーがプロンプトを持つわけではない。
    // メソッドが見つからない場合はよくあるケースなので、エラーログは出さない。
    if (!isMethodNotFound(error)) {
      debugLogger.error(
        `Error discovering prompts from ${mcpServerName}: ${getErrorMessage(
          error,
        )}`,
      );
    }
    return [];
  }
}

/**
 * Discovers prompts AND registers them into the supplied PromptRegistry.
 * Thin wrapper over `listMcpPrompts` that preserves the historical
 * `Promise<Prompt[]>` signature (used by `connectAndDiscover`, standalone
 * qwen, and existing tests). New code should prefer `listMcpPrompts`
 * for testability.
 *
 * 日本語
 * プロンプトを発見し、さらに渡された PromptRegistry に登録する。`listMcpPrompts` の薄いラッパーで、
 * 歴史的な `Promise<Prompt[]>` シグネチャ（`connectAndDiscover`、スタンドアロンの qwen、既存テストが使用）を
 * 維持している。新しいコードはテストしやすさのため `listMcpPrompts` を使うこと。
 *
 * @param mcpServerName The name of the MCP server. （MCP サーバー名）
 * @param mcpClient The active MCP client instance. （稼働中の MCP クライアントインスタンス）
 * @param promptRegistry The registry to register discovered prompts into. （発見したプロンプトを登録するレジストリ）
 */
export async function discoverPrompts(
  mcpServerName: string,
  mcpClient: Client,
  promptRegistry: PromptRegistry,
): Promise<Prompt[]> {
  const enriched = await listMcpPrompts(mcpServerName, mcpClient);
  for (const prompt of enriched) {
    promptRegistry.registerPrompt(prompt);
  }
  // Preserve historical return type: raw Prompt (without serverName/invoke).
  // Callers only ever inspected `length`, but the type contract is preserved.
  // 日本語: 歴史的な戻り値の型を保つ: 生の Prompt（serverName/invoke 無し）を返す。呼び出し側は `length` しか
  // 見ていないが、型の契約は維持する。
  // 【補足】分割代入の残余（`...rest`）で serverName と invoke を取り除いたオブジェクトを作っている。
  return enriched.map(({ serverName: _s, invoke: _i, ...rest }) => rest);
}

/**
 * Invokes a prompt on a connected MCP client.
 *
 * 日本語
 * 接続済みの MCP クライアントでプロンプトを呼び出す（MCP の prompts/get）。
 * 【補足】DiscoveredMCPPrompt.invoke から呼ばれ、スラッシュコマンドとして MCP プロンプトを
 * 実行するときに使われる。エラーはログ（Method not found 以外）に出した上で再 throw する。
 *
 * @param mcpServerName The name of the MCP server. （MCP サーバー名）
 * @param mcpClient The active MCP client instance. （稼働中の MCP クライアントインスタンス）
 * @param promptName The name of the prompt to invoke. （呼び出すプロンプト名）
 * @param promptParams The parameters to pass to the prompt. （プロンプトに渡す引数）
 * @returns A promise that resolves to the result of the prompt invocation. （プロンプト呼び出しの結果に解決する Promise）
 */
export async function invokeMcpPrompt(
  mcpServerName: string,
  mcpClient: Client,
  promptName: string,
  promptParams: Record<string, unknown>,
): Promise<GetPromptResult> {
  try {
    const params = {
      name: promptName,
      arguments: promptParams as Record<string, string>,
    };
    const response =
      mcpClient.getProtocolEra?.() === 'modern'
        ? await mcpClient.getPrompt(params)
        : await mcpClient.request(
            { method: 'prompts/get', params },
            GetPromptResultSchema,
          );

    return response;
  } catch (error) {
    if (!isMethodNotFound(error)) {
      debugLogger.error(
        `Error invoking prompt '${promptName}' from ${mcpServerName} ${promptParams}: ${getErrorMessage(
          error,
        )}`,
      );
    }
    throw error;
  }
}

/**
 * Lists resources advertised by an MCP server (`resources/list`) WITHOUT
 * registering them anywhere — the pool uses this so a single shared
 * transport can produce the snapshot once and let each session register
 * into its own registry. Mirrors `listMcpPrompts`.
 *
 * As with prompts, we do NOT skip the wire request when
 * `getServerCapabilities()?.resources` is absent: some servers expose
 * resources but under-declare the capability. The v2 typed helper returns
 * `[]` without a request in that case, so modern sessions use it only
 * when `resources` is declared; otherwise we issue the same raw request
 * as the legacy path. A server with no resources answers `-32601 Method
 * not found`, swallowed below.
 *
 * When the capability is declared, the v2 helper also aggregates cursor
 * pagination. Legacy sessions preserve the existing first-page behavior.
 *
 * 日本語
 * MCP サーバーが（`resources/list` で）公開するリソースを、どこにも登録「せずに」一覧する — プールは
 * これを使い、共有トランスポート 1 つでスナップショットを 1 回だけ作り、各セッションが自分の
 * レジストリに登録できるようにする。`listMcpPrompts` と同じ構成。
 *
 * プロンプトと同様、`getServerCapabilities()?.resources` が無くても通信を省略しない: リソースを
 * 公開しながら機能の宣言が不十分なサーバーがあるため。v2 の型付きヘルパーはその場合に通信せず `[]` を
 * 返すので、新しいセッションでは `resources` が宣言されているときだけ使い、そうでなければ従来経路と
 * 同じ生のリクエストを送る。リソースを持たないサーバーは `-32601 Method not found` で答え、
 * 下で握りつぶされる。
 *
 * 機能が宣言されている場合、v2 ヘルパーはカーソルによるページネーションもまとめて処理する。
 * 従来のセッションは既存の「最初のページだけ」の挙動を保つ。
 */
export async function listMcpResources(
  mcpServerName: string,
  mcpClient: Client,
): Promise<DiscoveredMCPResource[]> {
  try {
    const response = await retryWithBackoff(
      () =>
        canUseModernTypedHelper(mcpClient, 'resources')
          ? mcpClient.listResources()
          : mcpClient.request(
              { method: 'resources/list', params: {} },
              ListResourcesResultSchema,
            ),
      `${mcpServerName}/resources/list`,
    );

    return response.resources.map((resource) => ({
      ...resource,
      serverName: mcpServerName,
    }));
  } catch (error) {
    // It's okay if this fails; not all servers expose resources. Don't log
    // when the method is simply absent (the common case for tool-only
    // servers).
    // 日本語: 失敗しても問題ない。すべてのサーバーがリソースを公開するわけではない。メソッドが単に
    // 無いだけの場合（ツールだけを提供するサーバーではよくある）はログに出さない。
    if (!isMethodNotFound(error)) {
      debugLogger.error(
        `Error discovering resources from ${mcpServerName}: ${getErrorMessage(
          error,
        )}`,
      );
    }
    return [];
  }
}

/**
 * Discovers resources AND registers them into the supplied
 * `ResourceRegistry`. Thin wrapper over `listMcpResources`, mirroring
 * `discoverPrompts`.
 *
 * 日本語
 * リソースを発見し、さらに渡された `ResourceRegistry` に登録する。`listMcpResources` の薄いラッパーで、
 * `discoverPrompts` と同じ構成。
 *
 * @param mcpServerName The name of the MCP server. （MCP サーバー名）
 * @param mcpClient The active MCP client instance. （稼働中の MCP クライアントインスタンス）
 * @param resourceRegistry The registry to register discovered resources into. （発見したリソースを登録するレジストリ）
 */
export async function discoverResources(
  mcpServerName: string,
  mcpClient: Client,
  resourceRegistry: ResourceRegistry,
): Promise<DiscoveredMCPResource[]> {
  const resources = await listMcpResources(mcpServerName, mcpClient);
  for (const resource of resources) {
    resourceRegistry.registerResource(resource);
  }
  return resources;
}

/**
 * @visiblefortesting
 * Checks if the MCP server configuration has a network transport URL (SSE or HTTP).
 * （MCP サーバー設定がネットワークトランスポートの URL（SSE または HTTP）を持つかを調べる。
 * 【補足】tcp（WebSocket）は含まない点に注意。OAuth 判定などに使われる。）
 * @param config The MCP server configuration. （MCP サーバー設定）
 * @returns True if a `url` or `httpUrl` is present, false otherwise. （`url` か `httpUrl` があれば true、無ければ false）
 */
export function hasNetworkTransport(config: MCPServerConfig): boolean {
  return !!(config.url || config.httpUrl);
}

/**
 * Creates and connects an MCP client to a server based on the provided configuration.
 * It determines the appropriate transport (Stdio, SSE, or Streamable HTTP) and
 * establishes a connection. It also applies a patch to handle request timeouts.
 *
 * 日本語
 * 渡された設定に基づいて MCP クライアントを作成し、サーバーに接続する。適切なトランスポート
 * （Stdio、SSE、Streamable HTTP）を判断して接続を確立する。リクエストタイムアウトを扱うための
 * パッチも適用する。
 * 【注意: 実装との差異】現在の実装にタイムアウト用の「パッチ」は見当たらず、connect() に
 * timeout オプションを渡しているだけ。
 * 【補足】処理の流れ:
 *   1. SDK Client を作成し、roots 機能と roots/list ハンドラーを登録。ワークスペースのディレクトリ
 *      変更時に notifications/roots/list_changed を送るリスナーを登録（onclose で解除）
 *   2. SSE サーバー（OAuth 明示設定なし）なら、保存済み OAuth 資格情報の有無を事前に記録
 *   3. createTransport() → connect()。成功すれば返す
 *   4. 失敗時は probeMcpServerForOAuth() で 401 かを判定。OAuth が必要なら:
 *      - SSE（明示設定なし）: 自動 OAuth は起動せず、トークン状態に応じたメッセージで throw
 *      - HTTP / OAuth 明示設定: WWW-Authenticate があれば自動 OAuth → トークン付きトランスポートで再接続。
 *        無ければ保存済みトークンで再接続を試みる
 *   5. OAuth 不要なら元のエラーを再 throw
 *
 * @param mcpServerName The name of the MCP server, used for logging and identification. （MCP サーバー名。ログと識別に使う）
 * @param mcpServerConfig The configuration specifying how to connect to the server. （サーバーへの接続方法を指定する設定）
 * @param sendSdkMcpMessage Optional callback for SDK MCP servers to route messages via control plane. （SDK MCP サーバー用に、コントロールプレーン経由でメッセージを送る任意のコールバック）
 * @returns A promise that resolves to a connected MCP `Client` instance. （接続済みの MCP `Client` インスタンスに解決する Promise）
 * @throws An error if the connection fails or the configuration is invalid. （接続に失敗した場合、または設定が不正な場合にエラー）
 */
export async function connectToMcpServer(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  debugMode: boolean,
  workspaceContext: WorkspaceContext,
  sendSdkMcpMessage?: SendSdkMcpMessage,
): Promise<Client> {
  clearMcpOAuthRequirement(mcpServerName, mcpServerConfig);
  const mcpClient = createMcpClient('qwen-code-mcp-client', mcpServerConfig);

  mcpClient.registerCapabilities({
    roots: {
      listChanged: true,
    },
  });

  mcpClient.setRequestHandler('roots/list', async () => {
    const roots = [];
    for (const dir of workspaceContext.getDirectories()) {
      roots.push({
        uri: pathToFileURL(dir).toString(),
        name: basename(dir),
      });
    }
    return {
      roots,
    };
  });

  let unlistenDirectories: Unsubscribe | undefined =
    workspaceContext.onDirectoriesChanged(async () => {
      try {
        await mcpClient.notification({
          method: 'notifications/roots/list_changed',
        });
      } catch (_) {
        // If this fails, its almost certainly because the connection was closed
        // and we should just stop listening for future directory changes.
        // 日本語: 失敗したのはほぼ確実に接続が閉じられたためなので、今後のディレクトリ変更の監視をやめる。
        unlistenDirectories?.();
        unlistenDirectories = undefined;
      }
    });

  // Attempt to pro-actively unsubscribe if the mcp client closes. This API is
  // very brittle though so we don't have any guarantees, hence the try/catch
  // above as well.
  //
  // Be a good steward and don't just bash over onclose.
  //
  // 日本語
  // MCP クライアントが閉じたら、能動的に購読解除を試みる。ただしこの API は非常に脆く保証が無いので、
  // 上でも try/catch している。
  //
  // 行儀よく、既存の onclose を上書きで潰さない（元のハンドラーも呼ぶ）。
  const oldOnClose = mcpClient.onclose;
  mcpClient.onclose = () => {
    oldOnClose?.();
    unlistenDirectories?.();
    unlistenDirectories = undefined;
  };

  // Snapshot credentials before createTransport. Its internal getValidToken
  // call may refresh or purge stored tokens, so the later 401 handler needs
  // this pre-check to distinguish "had credentials, now unusable" from
  // "never had OAuth configuration."
  // 日本語: createTransport の前に資格情報の有無を記録しておく。その内部の getValidToken 呼び出しが
  // 保存済みトークンを更新したり削除したりすることがあるので、後の 401 処理が「資格情報はあったが今は
  // 使えない」と「OAuth 設定が一度も無かった」を区別するために、この事前チェックが必要。
  let hadStoredSseOAuthCredentials = false;

  if (
    mcpServerConfig.url &&
    !mcpServerConfig.httpUrl &&
    !mcpServerConfig.oauth?.enabled
  ) {
    const tokenStorage = new MCPOAuthTokenStorage();
    try {
      hadStoredSseOAuthCredentials = Boolean(
        await tokenStorage.getCredentials(mcpServerName),
      );
    } catch (error) {
      debugLogger.warn(
        `Failed to pre-read stored OAuth credentials for SSE server '${mcpServerName}': ${getErrorMessage(error)}`,
      );
    }
  }

  try {
    const transport = await createTransport(
      mcpServerName,
      mcpServerConfig,
      debugMode,
      sendSdkMcpMessage,
    );
    try {
      await mcpClient.connect(transport, {
        timeout: mcpServerConfig.timeout ?? MCP_DEFAULT_TIMEOUT_MSEC,
      });
      bindInvocationContextPolicy(mcpClient, transport);
      clearMcpOAuthRequirement(mcpServerName, mcpServerConfig);
      return mcpClient;
    } catch (error) {
      unlistenDirectories?.();
      unlistenDirectories = undefined;
      await transport.close();
      throw error;
    }
  } catch (error) {
    unlistenDirectories?.();
    unlistenDirectories = undefined;
    const requiresOAuth = await probeMcpServerForOAuth(
      mcpServerName,
      mcpServerConfig,
      error,
    );
    if (requiresOAuth) {
      // Only trigger automatic OAuth discovery for HTTP servers or when OAuth is explicitly configured
      // For SSE servers, we should not trigger new OAuth flows automatically
      // 自動 OAuth ディスカバリーは HTTP サーバーか、OAuth が明示的に設定されている場合だけ起動する。
      // SSE サーバーでは新しい OAuth フローを自動的に開始すべきではない。
      const shouldTriggerOAuth =
        mcpServerConfig.httpUrl || mcpServerConfig.oauth?.enabled;

      if (!shouldTriggerOAuth) {
        // For SSE servers without explicit OAuth config, report whether
        // the 401 came after trying stored credentials or without any OAuth setup.
        // 日本語: OAuth の明示設定が無い SSE サーバーでは、401 が保存済み資格情報を試した後に来たのか、
        // OAuth の設定が何も無い状態で来たのかを報告する。
        const tokenStorage = new MCPOAuthTokenStorage();
        let credentials: OAuthCredentials | null = null;
        try {
          credentials = await tokenStorage.getCredentials(mcpServerName);
        } catch (credentialError) {
          debugLogger.error(
            `Failed to re-read stored OAuth credentials for SSE server '${mcpServerName}' after 401: ${getErrorMessage(credentialError)}`,
          );
        }
        let tokenState: SseOAuth401TokenState =
          credentials || hadStoredSseOAuthCredentials ? 'unusable' : 'missing';
        if (credentials) {
          const authProvider = new MCPOAuthProvider(tokenStorage);
          try {
            tokenState = (await authProvider.getValidToken(mcpServerName, {
              // Pass client ID if available
              // 利用可能ならクライアント ID を渡す
              clientId: credentials.clientId,
            }))
              ? 'accepted-token-rejected'
              : 'unusable';
          } catch (tokenError) {
            debugLogger.error(
              `Failed to validate stored OAuth token for SSE server '${mcpServerName}': ${getErrorMessage(tokenError)}`,
            );
            tokenState = 'unusable';
          }
        }
        const oauthMessage = getSseOAuth401Message(mcpServerName, tokenState);
        debugLogger.warn(oauthMessage);
        throw new Error(oauthMessage);
      }

      const wwwAuthenticate =
        mcpServerOAuthChallenges.get(
          oauthRecoveryKey(mcpServerName, mcpServerConfig),
        ) ?? '';

      if (wwwAuthenticate) {
        debugLogger.debug(
          `Received 401 with www-authenticate header: ${wwwAuthenticate}`,
        );

        // Try automatic OAuth discovery and authentication
        // OAuth の自動ディスカバリーと認証を試みる
        const oauthSuccess = await handleAutomaticOAuth(
          mcpServerName,
          mcpServerConfig,
          wwwAuthenticate,
        );
        if (oauthSuccess) {
          // Retry connection with OAuth token
          // OAuth トークンで接続を再試行する
          debugLogger.info(
            `Retrying connection to '${mcpServerName}' with OAuth token...`,
          );

          // Get the valid token - we need to create a proper OAuth config
          // The token should already be available from the authentication process
          // 有効なトークンを取得する — 適切な OAuth 設定を作る必要がある。
          // トークンは認証処理で既に保存されているはず。
          const tokenStorage = new MCPOAuthTokenStorage();
          const credentials = await tokenStorage.getCredentials(mcpServerName);
          if (credentials) {
            const authProvider = new MCPOAuthProvider(tokenStorage);
            const accessToken = await authProvider.getValidToken(
              mcpServerName,
              {
                // Pass client ID if available
                // 利用可能ならクライアント ID を渡す
                clientId: credentials.clientId,
              },
            );

            if (accessToken) {
              // Create transport with OAuth token
              // OAuth トークン付きのトランスポートを作る
              const oauthTransport = await createTransportWithOAuth(
                mcpServerName,
                mcpServerConfig,
                accessToken,
              );
              if (oauthTransport) {
                try {
                  await mcpClient.connect(oauthTransport, {
                    timeout:
                      mcpServerConfig.timeout ?? MCP_DEFAULT_TIMEOUT_MSEC,
                  });
                  // Connection successful with OAuth
                  // OAuth での接続に成功
                  clearMcpOAuthRequirement(mcpServerName, mcpServerConfig);
                  return mcpClient;
                } catch (retryError) {
                  debugLogger.error(
                    `Failed to connect with OAuth token: ${getErrorMessage(
                      retryError,
                    )}`,
                  );
                  throw retryError;
                }
              } else {
                debugLogger.error(
                  `Failed to create OAuth transport for server '${mcpServerName}'`,
                );
                throw new Error(
                  `Failed to create OAuth transport for server '${mcpServerName}'`,
                );
              }
            } else {
              debugLogger.error(
                `Failed to get OAuth token for server '${mcpServerName}'`,
              );
              throw new Error(
                `Failed to get OAuth token for server '${mcpServerName}'`,
              );
            }
          } else {
            debugLogger.error(
              `Failed to get credentials for server '${mcpServerName}' after successful OAuth authentication`,
            );
            throw new Error(
              `Failed to get credentials for server '${mcpServerName}' after successful OAuth authentication`,
            );
          }
        } else {
          const oauthMessage =
            `Failed to handle automatic OAuth for server '${mcpServerName}'. ` +
            getMcpOAuthDialogInstruction('authenticate', mcpServerName);
          debugLogger.error(oauthMessage);
          throw new Error(oauthMessage);
        }
      } else {
        // No www-authenticate header found, but we got a 401
        // For HTTP servers and explicitly configured OAuth, try to discover
        // OAuth configuration from the base URL. SSE servers without explicit
        // OAuth are handled above before this branch.
        // 日本語: www-authenticate ヘッダーは無いが 401 を受け取った。HTTP サーバーや OAuth が明示設定された
        // サーバーでは、ベース URL から OAuth 設定の発見を試みる。明示的な OAuth 設定の無い SSE サーバーは、
        // この分岐より前（上）で処理済み。
        debugLogger.info(
          `Attempting OAuth discovery for '${mcpServerName}'...`,
        );

        if (hasNetworkTransport(mcpServerConfig)) {
          const serverUrl = new URL(
            mcpServerConfig.httpUrl || mcpServerConfig.url!,
          );
          const baseUrl = `${serverUrl.protocol}//${serverUrl.host}`;

          let oauthConfig: Awaited<
            ReturnType<typeof OAuthUtils.discoverOAuthConfig>
          >;
          try {
            // Try to discover OAuth configuration from the base URL
            // ベース URL から OAuth 設定の発見を試みる
            // 【補足】retryWithBackoff は一時的なネットワークエラーのときだけ指数バックオフで再試行する（mcp-retry.ts）。
            oauthConfig = await retryWithBackoff(
              () => OAuthUtils.discoverOAuthConfig(baseUrl),
              `${mcpServerName}/oauth-discovery`,
              { maxRetries: 1 },
            );
          } catch (discoveryError) {
            const oauthMessage =
              `OAuth discovery failed for server '${mcpServerName}'. ` +
              getMcpOAuthDialogInstruction('authenticate', mcpServerName) +
              ` Original error: ${getErrorMessage(discoveryError)}`;
            debugLogger.error(oauthMessage);
            throw new Error(oauthMessage, { cause: discoveryError });
          }

          if (oauthConfig) {
            debugLogger.info(
              `Discovered OAuth configuration from base URL for server '${mcpServerName}'`,
            );

            // Create OAuth configuration for authentication
            // 認証用の OAuth 設定を作る
            const oauthAuthConfig = {
              enabled: true,
              authorizationUrl: oauthConfig.authorizationUrl,
              tokenUrl: oauthConfig.tokenUrl,
              scopes: oauthConfig.scopes || [],
            };

            // Perform OAuth authentication
            // Pass the server URL for proper discovery
            // OAuth 認証を実行する。正しくディスカバリーできるようサーバー URL も渡す。
            const authServerUrl =
              mcpServerConfig.httpUrl || mcpServerConfig.url;
            debugLogger.info(
              `Starting OAuth authentication for server '${mcpServerName}'...`,
            );
            const authProvider = new MCPOAuthProvider(
              new MCPOAuthTokenStorage(),
            );
            await authProvider.authenticate(
              mcpServerName,
              oauthAuthConfig,
              authServerUrl,
            );

            // Retry connection with OAuth token
            // OAuth トークンで接続を再試行する
            const tokenStorage = new MCPOAuthTokenStorage();
            const credentials =
              await tokenStorage.getCredentials(mcpServerName);
            if (credentials) {
              const authProvider = new MCPOAuthProvider(tokenStorage);
              const accessToken = await authProvider.getValidToken(
                mcpServerName,
                {
                  // Pass client ID if available
                  // 利用可能ならクライアント ID を渡す
                  clientId: credentials.clientId,
                },
              );
              if (accessToken) {
                // Create transport with OAuth token
                // OAuth トークン付きのトランスポートを作る
                const oauthTransport = await createTransportWithOAuth(
                  mcpServerName,
                  mcpServerConfig,
                  accessToken,
                );
                if (oauthTransport) {
                  try {
                    await mcpClient.connect(oauthTransport, {
                      timeout:
                        mcpServerConfig.timeout ?? MCP_DEFAULT_TIMEOUT_MSEC,
                    });
                    // Connection successful with OAuth
                    // OAuth での接続に成功
                    clearMcpOAuthRequirement(mcpServerName, mcpServerConfig);
                    return mcpClient;
                  } catch (retryError) {
                    debugLogger.error(
                      `Failed to connect with OAuth token: ${getErrorMessage(
                        retryError,
                      )}`,
                    );
                    throw retryError;
                  }
                } else {
                  const oauthMessage =
                    `Failed to create OAuth transport for server '${mcpServerName}'. ` +
                    getMcpOAuthDialogInstruction('authenticate', mcpServerName);
                  debugLogger.error(oauthMessage);
                  throw new Error(oauthMessage);
                }
              } else {
                const oauthMessage =
                  `Failed to get OAuth token for server '${mcpServerName}'. ` +
                  getMcpOAuthDialogInstruction('authenticate', mcpServerName);
                debugLogger.error(oauthMessage);
                throw new Error(oauthMessage);
              }
            } else {
              const oauthMessage =
                `Failed to get stored credentials for server '${mcpServerName}'. ` +
                getMcpOAuthDialogInstruction('authenticate', mcpServerName);
              debugLogger.error(oauthMessage);
              throw new Error(oauthMessage);
            }
          } else {
            debugLogger.error(
              `Could not configure OAuth for server '${mcpServerName}'. ` +
                getMcpOAuthDialogInstruction('authenticate', mcpServerName),
            );
            throw new Error(
              `OAuth configuration failed for server '${mcpServerName}'. ` +
                getMcpOAuthDialogInstruction('authenticate', mcpServerName),
            );
          }
        } else {
          debugLogger.error(
            `'${mcpServerName}' requires authentication but no OAuth configuration found`,
          );
          throw new Error(
            `MCP server '${mcpServerName}' requires authentication. ` +
              getMcpOAuthDialogInstruction('authenticate', mcpServerName),
          );
        }
      }
    } else {
      // Handle other connection errors
      // Create a concise error message
      // その他の接続エラーを処理する。簡潔なエラーメッセージを作る
      // （DNS 解決失敗・接続拒否はネットワークエラーとして分かりやすい文言にし、サンドボックス内なら注記を足す）。
      const errorMessage = (error as Error).message || String(error);
      const isNetworkError =
        errorMessage.includes('ENOTFOUND') ||
        errorMessage.includes('ECONNREFUSED');

      let conciseError: string;
      if (isNetworkError) {
        conciseError = `Cannot connect to '${mcpServerName}' - server may be down or URL incorrect`;
      } else {
        conciseError = `Connection failed for '${mcpServerName}': ${errorMessage}`;
      }

      if (process.env['SANDBOX']) {
        conciseError += ` (check sandbox availability)`;
      }

      throw new Error(conciseError);
    }
  }
}

/**
 * Loads a Google auth provider on demand: google-auth-library would otherwise
 * ride along in every process that imports this module, MCP servers or not.
 * As a separate chunk it can be gone after a background update replaced
 * `dist`, which is reported as a restart rather than a connection error.
 *
 * 日本語
 * Google 認証プロバイダーを必要なときにだけ読み込む: そうしないと google-auth-library が、MCP サーバーの
 * 有無に関わらず、このモジュールを import するすべてのプロセスに一緒に読み込まれてしまう。
 * 別チャンクなので、バックグラウンド更新で `dist` が置き換えられた後には存在しないことがあり、
 * その場合は接続エラーではなく「再起動が必要」として報告される（wrapLazyModuleLoadError）。
 */
function loadGoogleAuthModule<T>(load: () => Promise<T>): Promise<T> {
  return load().catch((error: unknown) => {
    throw wrapLazyModuleLoadError(
      error,
      'Google authentication for MCP servers',
    );
  });
}

// 【補足】サーバー設定から MCP のトランスポート（通信路）を作る。判定の優先順位:
//   1. SDK MCP サーバー（type: 'sdk'）→ SdkControlClientTransport（コントロールプレーン経由）
//   2. authProviderType = SERVICE_ACCOUNT_IMPERSONATION → Google SA なりすまし認証付き HTTP/SSE
//   3. authProviderType = GOOGLE_CREDENTIALS → Google 資格情報付き HTTP/SSE
//   4. それ以外: OAuth 設定または保存済みトークンからアクセストークンを取得し、
//      httpUrl → Streamable HTTP、url → SSE、command → stdio（子プロセス起動）
// 【補足】tcp（WebSocket）はここでは扱わない（該当しなければ最後のエラーになる）。
// 呼び出し元: McpClient.createTransport()、connectToMcpServer()。
/** Visible for Testing （テストのために公開） */
export async function createTransport(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  debugMode: boolean,
  sendSdkMcpMessage?: SendSdkMcpMessage,
): Promise<Transport> {
  if (isSdkMcpServerConfig(mcpServerConfig)) {
    if (!sendSdkMcpMessage) {
      throw new Error(
        `SDK MCP server '${mcpServerName}' requires sendSdkMcpMessage callback`,
      );
    }
    return new SdkControlClientTransport({
      serverName: mcpServerName,
      sendMcpMessage: sendSdkMcpMessage,
      debugMode,
    });
  }

  if (
    mcpServerConfig.authProviderType ===
    AuthProviderType.SERVICE_ACCOUNT_IMPERSONATION
  ) {
    const { ServiceAccountImpersonationProvider } = await loadGoogleAuthModule(
      () => import('../mcp/sa-impersonation-provider.js'),
    );
    const provider = new ServiceAccountImpersonationProvider(mcpServerConfig);
    const transportOptions:
      | StreamableHTTPClientTransportOptions
      | SSEClientTransportOptions = {
      authProvider: provider,
    };

    if (mcpServerConfig.httpUrl) {
      (transportOptions as StreamableHTTPClientTransportOptions).fetch =
        createMcpStreamableHttpFetch(mcpServerName, mcpServerConfig);
      return new StreamableHTTPClientTransport(
        new URL(mcpServerConfig.httpUrl),
        transportOptions,
      );
    } else if (mcpServerConfig.url) {
      // Default to SSE if only url is provided
      // url だけが指定されていれば SSE を既定とする
      return new SSEClientTransport(
        new URL(mcpServerConfig.url),
        transportOptions,
      );
    }
    throw new Error(
      'No URL configured for ServiceAccountImpersonation MCP Server',
    );
  }

  if (
    mcpServerConfig.authProviderType === AuthProviderType.GOOGLE_CREDENTIALS
  ) {
    const { GoogleCredentialProvider } = await loadGoogleAuthModule(
      () => import('../mcp/google-auth-provider.js'),
    );
    const provider = new GoogleCredentialProvider(mcpServerConfig);
    const transportOptions:
      | StreamableHTTPClientTransportOptions
      | SSEClientTransportOptions = {
      authProvider: provider,
    };
    if (mcpServerConfig.httpUrl) {
      (transportOptions as StreamableHTTPClientTransportOptions).fetch =
        createMcpStreamableHttpFetch(mcpServerName, mcpServerConfig);
      return new StreamableHTTPClientTransport(
        new URL(mcpServerConfig.httpUrl),
        transportOptions,
      );
    } else if (mcpServerConfig.url) {
      return new SSEClientTransport(
        new URL(mcpServerConfig.url),
        transportOptions,
      );
    }
    throw new Error('No URL configured for Google Credentials MCP server');
  }

  // Check if we have OAuth configuration or stored tokens
  // OAuth 設定または保存済みトークンがあるかを確認する
  let accessToken: string | null = null;
  let hasOAuthConfig = mcpServerConfig.oauth?.enabled;

  if (hasOAuthConfig && mcpServerConfig.oauth) {
    const tokenStorage = new MCPOAuthTokenStorage();
    const authProvider = new MCPOAuthProvider(tokenStorage);
    accessToken = await authProvider.getValidToken(
      mcpServerName,
      mcpServerConfig.oauth,
    );

    if (!accessToken) {
      debugLogger.error(
        `The MCP server '${mcpServerName}' requires OAuth authentication. ` +
          getMcpOAuthDialogInstruction('authenticate', mcpServerName),
      );
      throw new Error(
        `The MCP server '${mcpServerName}' requires OAuth authentication. ` +
          getMcpOAuthDialogInstruction('authenticate', mcpServerName),
      );
    }
  } else {
    // Check if we have stored OAuth tokens for this server (from previous authentication)
    // このサーバー用の保存済み OAuth トークン（以前の認証で得たもの）があるかを確認する
    const tokenStorage = new MCPOAuthTokenStorage();
    const credentials = await tokenStorage.getCredentials(mcpServerName);
    if (credentials) {
      const authProvider = new MCPOAuthProvider(tokenStorage);
      accessToken = await authProvider.getValidToken(mcpServerName, {
        // Pass client ID if available
        // 利用可能ならクライアント ID を渡す
        clientId: credentials.clientId,
      });

      if (accessToken) {
        hasOAuthConfig = true;
        debugLogger.debug(
          `Found stored OAuth token for server '${mcpServerName}'`,
        );
      } else {
        debugLogger.warn(
          `Stored OAuth credentials exist for server '${mcpServerName}' but no valid token could be obtained. Transport will be created without authentication; expect a 401. ` +
            getMcpOAuthDialogInstruction('re-authenticate', mcpServerName),
        );
      }
    }
  }

  if (mcpServerConfig.httpUrl) {
    const transportOptions: StreamableHTTPClientTransportOptions = {
      fetch: createMcpStreamableHttpFetch(mcpServerName, mcpServerConfig),
    };

    // Set up headers with OAuth token if available
    // OAuth トークンがあればヘッダーに設定する
    if (hasOAuthConfig && accessToken) {
      transportOptions.requestInit = {
        headers: {
          ...mcpServerConfig.headers,
          Authorization: `Bearer ${accessToken}`,
        },
      };
    } else if (mcpServerConfig.headers) {
      transportOptions.requestInit = {
        headers: mcpServerConfig.headers,
      };
    }

    // The compatibility fetch answers the request it issues, but the SDK
    // resolves a redirect before that, against this field.
    // 互換用 fetch は自分が発行したリクエストには対処するが、SDK はそれより前にこのフィールドに従って
    // リダイレクトを解決するので、ここでも manual を指定する。
    if (
      transportOptions.requestInit &&
      agentPluginForbidsRedirect(
        mcpServerConfig,
        new Headers(transportOptions.requestInit.headers as HeadersInit),
      )
    ) {
      transportOptions.requestInit.redirect = 'manual';
    }

    return new StreamableHTTPClientTransport(
      new URL(mcpServerConfig.httpUrl),
      transportOptions,
    );
  }

  if (mcpServerConfig.url) {
    const transportOptions: SSEClientTransportOptions = {};

    // Set up headers with OAuth token if available
    // OAuth トークンがあればヘッダーに設定する
    if (hasOAuthConfig && accessToken) {
      transportOptions.requestInit = {
        headers: {
          ...mcpServerConfig.headers,
          Authorization: `Bearer ${accessToken}`,
        },
      };
    } else if (mcpServerConfig.headers) {
      transportOptions.requestInit = {
        headers: mcpServerConfig.headers,
      };
    }

    return new SSEClientTransport(
      new URL(mcpServerConfig.url),
      transportOptions,
    );
  }

  if (mcpServerConfig.command) {
    validateAgentPluginStdioRuntimePaths(mcpServerConfig);
    if (mcpServerConfig.cwd && !existsSync(mcpServerConfig.cwd)) {
      throw new Error(
        `MCP server '${mcpServerName}': configured cwd does not exist: ${mcpServerConfig.cwd}`,
      );
    }

    // Normalize process.env PATH first (merge PATH+Path → single PATH on
    // Windows), then apply server-specific overrides on top so that a server
    // config providing its own PATH fully replaces the parent value instead of
    // being merged with a stale case-variant.
    // 日本語: まず process.env の PATH を正規化し（Windows では PATH と Path を 1 つの PATH に統合）、その上に
    // サーバー固有の上書きを適用する。これにより、自前の PATH を持つサーバー設定は、大文字小文字違いの古い値と
    // 混ざらず親の値を完全に置き換える。
    // 【補足】sanitizeChildEnv は子プロセスに渡すべきでない環境変数（秘密情報など）を取り除く。
    const inherited = normalizePathEnvForWindows(sanitizeChildEnv(process.env));
    // The Desktop AppImage exports its bundled Python's PYTHONHOME/PYTHONPATH
    // globally, and a stdio MCP server's own interpreter then looks for its
    // standard library under the AppImage mount and crashes at startup
    // (#11718). Strip both from the inherited environment under the desktop
    // shell only — the CLI leaves a user's own Python setup untouched, and an
    // explicit `env` entry in the server config below still wins.
    // 日本語: デスクトップ版の AppImage は同梱 Python の PYTHONHOME/PYTHONPATH をグローバルに export しており、
    // stdio MCP サーバー自身のインタープリターが AppImage のマウント下で標準ライブラリを探して起動時に
    // クラッシュする（#11718）。デスクトップシェル下でのみ、継承した環境から両方を取り除く — CLI では
    // ユーザー自身の Python 設定には手を付けず、下のサーバー設定で明示した `env` は引き続き優先される。
    if (process.env['QWEN_CODE_DESKTOP'] === '1') {
      delete inherited['PYTHONHOME'];
      delete inherited['PYTHONPATH'];
    }
    const env = {
      ...inherited,
      ...(mcpServerConfig.env || {}),
    };

    const transport = new StdioClientTransport({
      command: mcpServerConfig.command,
      args: mcpServerConfig.args || [],
      env: env as Record<string, string>,
      cwd: mcpServerConfig.cwd,
      stderr: 'pipe',
    });
    // 【補足】stdio（ローカル子プロセス）トランスポートだけを invocation context 許可対象として登録する。
    invocationContextTransports.add(transport);
    // 【補足】stderr は 'pipe' で受け取り、デバッグモードのときだけログに流す。
    if (debugMode) {
      transport.stderr!.on('data', (data) => {
        const stderrStr = data.toString().trim();
        debugLogger.debug(`MCP STDERR (${mcpServerName}):`, stderrStr);
      });
    }
    return transport;
  }

  throw new Error(
    `Invalid configuration: missing httpUrl (for Streamable HTTP), url (for SSE), and command (for stdio).`,
  );
}

// 【補足】サーバー設定の includeTools / excludeTools に基づき、ツールを有効にするかを判定する。
// excludeTools が優先。includeTools は完全一致か `name(` で始まる指定（引数付きの書式）に一致すればよい。
/** Visible for testing （テストのために公開） */
export function isEnabled(
  funcDecl: FunctionDeclaration,
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
): boolean {
  if (!funcDecl.name) {
    debugLogger.warn(
      `Discovered a function declaration without a name from MCP server '${mcpServerName}'. Skipping.`,
    );
    return false;
  }
  const { includeTools, excludeTools } = mcpServerConfig;

  // excludeTools takes precedence over includeTools
  // excludeTools は includeTools より優先される
  if (excludeTools && excludeTools.includes(funcDecl.name)) {
    return false;
  }

  return (
    !includeTools ||
    includeTools.some(
      (tool) => tool === funcDecl.name || tool.startsWith(`${funcDecl.name}(`),
    )
  );
}
