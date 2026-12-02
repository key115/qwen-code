/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンに ACP（Agent Client Protocol）の HTTP/WebSocket
// トランスポートを取り付ける入口。エクスポート関数 mountAcpHttp() が server.ts（createServeApp 内の
// `acpHandleRef.current = mountAcpHttp(app, primaryBridge, {...})`）から呼ばれ、次を登録する:
//   - POST/GET/DELETE `/acp`（プライマリ・ワークスペース用。GET は SSE ストリーム）
//   - POST/GET/DELETE `/workspaces/:workspace/acp`（Phase 4: ワークスペースごとのマウント）
//   - HTTP サーバーの 'upgrade' リスナー（`/acp`・`/workspaces/:ws/acp` の WebSocket、`/cdp` の CDP トンネル、
//     音声ストリームなどの追加 WS ルート、Java 管理ターミナルの転送）
// 実際の JSON-RPC メソッド処理は dispatch.ts の AcpDispatcher、接続とストリームの状態管理は
// connection-registry.ts の ConnectionRegistry/AcpConnection、下り送信は sse-stream.ts / ws-stream.ts が担う。
// このファイルの主な関心事は「ルーティング」「認証・オリジン検査などのセキュリティ境界」
// 「接続／ストリームのライフサイクル（猶予期間付きの回収・再接続）」「ワークスペースの drain（撤去中）制御」。
// 戻り値の AcpHttpHandle は server.ts / run-qwen-serve.ts 側で破棄・メトリクス取得・ワークスペース撤去時の連携に使われる。

import type { IncomingMessage } from 'node:http';
import { TLSSocket } from 'node:tls';
import type { Duplex } from 'node:stream';
import type { Application, Request, Response } from 'express';
import { WebSocketServer, type WebSocket } from 'ws';
import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG,
  Storage,
} from '@qwen-code/qwen-code-core';
import { normalizeSessionIdForLookup } from '../../config/session-id.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import type { DaemonWorkspaceService } from '../workspace-service/types.js';
import {
  singleTokenCredentials,
  type DesktopRelayCredentialClaim,
  type ListenerScopedCredentials,
} from '../local-control/credentials.js';
import {
  listenerIdentityOf,
  listenerIdentityOfSocket,
} from '../local-control/listener-identity.js';
import type { SseAdmissionCaps } from '../daemon-status.js';
import {
  checkSseAdmission,
  countSseStream,
  evaluateSseAdmission,
} from '../sse-occupancy.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';
import { resolveAcpHttpEnabled } from '../acp-http-enabled.js';
import type { DeviceFlowRegistry } from '../auth/device-flow.js';
import {
  originIsExplicitlyAllowed,
  type ParsedAllowOriginPatterns,
} from '../auth.js';
import {
  canonicalHost,
  formatHostForAuthority,
  isLoopbackBind,
} from '../loopback-binds.js';
import {
  AcpDispatcher,
  type LegacyStandaloneSessionRestorer,
  type LiveSessionIsolation,
} from './dispatch.js';
import { WorkspaceRememberTaskLane } from '../workspace-remember.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import {
  isPortableAbsolutePath,
  resolveManagedWorkspaceRuntimeByPathSelector,
  resolveWorkspaceEntryFromParam,
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import {
  ConnectionRegistry,
  type AcpConnection,
  type AcpConnectionDiagnostic,
} from './connection-registry.js';
import {
  ACP_PRE_ATTACH_MAX_FRAMES_GLOBAL,
  ACP_PRE_ATTACH_MAX_PAYLOAD_BYTES_GLOBAL,
  AcpPreAttachBudget,
  type AcpPreAttachBudgetSnapshot,
} from './pre-attach-budget.js';
import { SseStream } from './sse-stream.js';
import { WsStream } from './ws-stream.js';
import type { RateLimitTier } from '../rate-limit.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import type { RequestedSessionIdAdmission } from '../session-id-admission.js';
import {
  RPC,
  error as rpcError,
  isNotification,
  isRequest,
  isResponse,
  logSafe,
  parseInbound,
  type JsonRpcInbound,
} from './json-rpc.js';
import {
  parseEventEpochHeader,
  parseLastEventId,
} from '../sse-last-event-id.js';
import {
  ClientMcpWsConnection,
  type ClientMcpServerProvider,
} from './client-mcp-ws.js';
import { createClientMcpServerProvider } from './client-mcp-sender-registry.js';
import type {
  CdpTunnelRegistry,
  CdpBridgeEndpoint,
} from '../cdp-tunnel/cdp-tunnel-registry.js';
import {
  isCdpInboundFrameType,
  type CdpOutboundFrame,
} from '../cdp-tunnel/cdp-reverse-link.js';
import { attachCdpClient } from '../cdp-tunnel/cdp-ws.js';
import {
  QWEN_CDP_MCP_COMMAND_ENV,
  resolveCdpMcpCommand,
} from '../cdp-mcp-command.js';
import { safeWsSend } from './safe-ws-send.js';

// 【補足】ACP Streamable HTTP の接続識別ヘッダー。initialize の応答で `Acp-Connection-Id` を払い出し、
// 以降の POST/GET/DELETE でクライアントが送り返す。セッション単位の SSE を開くときは
// `Acp-Session-Id` も付ける。Node.js はヘッダー名を小文字化するので小文字で定義している。
export const ACP_CONNECTION_HEADER = 'acp-connection-id';
export const ACP_SESSION_HEADER = 'acp-session-id';

/** Pathname of the Plan C CDP-tunnel endpoint (issue #5626). （Plan C の CDP トンネル用エンドポイントのパス名） */
const CDP_PATH = '/cdp';

// 【補足】ワークスペースが drain 中（撤去処理中で新規操作を受け付けない状態）でも通してよいメッセージかを判定する。
// 許可されるのは「進行中の処理を終わらせるための」メッセージだけ:
//   1. デーモンがこの接続（またはこの接続が所有するセッション）に送った保留中リクエスト
//      （権限確認など）への応答 — 応答しないとエージェント側が待ち続けるため。
//   2. この接続が所有するセッションへの `session/cancel` — 実行中プロンプトを止めるため。
// 呼び出し元: handleAcpPost() と WS の handleWsMessage()（どちらもこのファイル内）。
function isActiveDrainCorrelation(
  registry: ConnectionRegistry,
  conn: AcpConnection,
  message: JsonRpcInbound,
): boolean {
  if (isResponse(message) && typeof message.id === 'string') {
    const pending = registry.findPendingClientRequest(message.id);
    return (
      pending !== undefined &&
      (pending.conn === conn || conn.ownsSession(pending.req.sessionId))
    );
  }
  if (
    !(isRequest(message) || isNotification(message)) ||
    message.method !== 'session/cancel'
  ) {
    return false;
  }
  const params =
    message.params !== null && typeof message.params === 'object'
      ? (message.params as { sessionId?: unknown })
      : undefined;
  return (
    typeof params?.sessionId === 'string' &&
    conn.ownsSession(normalizeSessionIdForLookup(params.sessionId))
  );
}

/** Prefix of workspace-qualified WebSocket routes. （ワークスペース指定付き WebSocket ルートの接頭辞） */
const PLURAL_WS_PREFIX = '/workspaces/';
const PLURAL_ACP_WS_SUFFIX = '/acp';
const PLURAL_VOICE_WS_SUFFIX = '/voice/stream';

/**
 * Extract the raw (undecoded, un-normalized) pathname from a request-target.
 * Unlike `new URL(target).pathname`, this does NOT collapse `.`/`..` segments
 * or resolve percent-encoding, so a traversal like `/workspaces/%2e%2e/acp`
 * cannot be normalized into `/acp` and silently bound to the primary mount.
 *
 * 日本語
 * リクエストターゲットから、生の（デコードも正規化もしていない）パス名を取り出す。
 * `new URL(target).pathname` と違い `.`/`..` セグメントの畳み込みやパーセントエンコードの解決を行わないので、
 * `/workspaces/%2e%2e/acp` のようなパストラバーサルが `/acp` に正規化され、黙ってプライマリのマウントに
 * 結び付けられることがない。
 * 【補足】やっていることは「`?`（クエリ）と `#`（フラグメント）より前を切り出す」だけ。
 */
function rawRequestPathname(reqUrl: string | undefined): string {
  const target = reqUrl ?? '/';
  const qIdx = target.indexOf('?');
  const hIdx = target.indexOf('#');
  let end = target.length;
  if (qIdx >= 0) end = Math.min(end, qIdx);
  if (hIdx >= 0) end = Math.min(end, hIdx);
  return target.slice(0, end);
}

/**
 * Match `/workspaces/<selector><suffix>` (with an optional single trailing
 * slash) against a RAW request-target pathname and return the still-encoded
 * selector, or null when the shape does not match. Rejects empty selectors,
 * extra path segments (slash/backslash), and dot-segment traversal shapes --
 * including percent-encoded variants -- so decoding afterwards can never
 * reintroduce a `/` or `..` that bypassed classification.
 *
 * 日本語
 * 生のリクエストターゲットのパス名を `/workspaces/<selector><suffix>`（末尾スラッシュ 1 個は任意）と照合し、
 * エンコードされたままのセレクターを返す。形が合わなければ null。空のセレクター、余分なパスセグメント
 * （スラッシュ／バックスラッシュ）、ドットセグメントによるトラバーサルの形（パーセントエンコード版も含む）を
 * 拒否するので、後でデコードしても、分類をすり抜けた `/` や `..` が再び現れることはない。
 * 【補足】例: `/workspaces/abc123/acp` → 'abc123'、`/workspaces/%2Fhome%2Fme/acp` → '%2Fhome%2Fme'
 * （呼び出し側で decodeURIComponent して '/home/me' のパス指定として解決）、`/workspaces/../acp` → null。
 * `%2F` は拒否しない点に注意（パスをセレクターにするために必要。デコード後の値はパスとして扱われるだけで、
 * URL のルーティングには影響しない）。
 */
function pluralWorkspaceRawSelector(
  rawPath: string,
  suffix: string,
): string | null {
  let p = rawPath;
  if (p.endsWith(`${suffix}/`)) {
    p = p.slice(0, -1);
  }
  if (
    !p.startsWith(PLURAL_WS_PREFIX) ||
    !p.endsWith(suffix) ||
    p.length <= PLURAL_WS_PREFIX.length + suffix.length
  ) {
    return null;
  }
  const selector = p.slice(PLURAL_WS_PREFIX.length, p.length - suffix.length);
  if (
    selector.length === 0 ||
    selector.includes('/') ||
    selector.includes('\\')
  ) {
    return null;
  }
  const lower = selector.toLowerCase();
  if (
    lower === '.' ||
    lower === '..' ||
    lower === '%2e' ||
    lower === '%2e%2e' ||
    lower === '.%2e' ||
    lower === '%2e.'
  ) {
    return null;
  }
  return selector;
}

/**
 * `clientInfo.name` an extension must send on `/acp` to claim the CDP bridge.
 * Cross-package protocol constant — kept in sync with `CDP_BRIDGE_CLIENT_NAME`
 * in `packages/chrome-extension/src/background/service-worker.ts` (the two
 * packages can't share a module).
 *
 * 日本語
 * 拡張機能が CDP ブリッジを名乗るために `/acp` で送るべき `clientInfo.name`。
 * パッケージをまたぐプロトコル定数 — `packages/chrome-extension/src/background/service-worker.ts` の
 * `CDP_BRIDGE_CLIENT_NAME` と同期させておくこと（2 つのパッケージはモジュールを共有できない）。
 */
const CDP_BRIDGE_CLIENT_NAME = 'qwen-cdp-bridge';
// 【補足】CDP ブリッジ接続時にエージェントへ自動登録するランタイム MCP サーバー名。
const CHROME_DEVTOOLS_MCP_SERVER_NAME = 'chrome-devtools';
// 【補足】デスクトップリレー用の資格情報（DesktopRelayCredentialClaim）で接続してきたクライアントに
// 許可する clientInfo.name と、登録を許すクライアントホスト MCP サーバー名。資格情報の利用範囲を
// この 1 サーバー・1 セッションに限定するために使う（handleWsMessage 内の検査を参照）。
const DESKTOP_RELAY_CLIENT_NAME = 'qwen-desktop-relay';
const DESKTOP_RELAY_SERVER_NAME = 'desktop-node-repl';
// 【補足】ランタイム MCP 登録が「ACP チャネル未準備」で失敗したときの再試行間隔と回数（最大約 5 秒）。
const RUNTIME_MCP_RETRY_DELAY_MS = 250;
const RUNTIME_MCP_RETRY_ATTEMPTS = 20;

// 【補足】ローカルの MCP 子プロセス（chrome-devtools アダプター）が `/cdp` に接続するための WS URL の
// ホスト部を作る。ワイルドカードバインド（0.0.0.0 / ::）は接続先にならないので 127.0.0.1 に置き換え、
// IPv6 アドレスは URL 用に `[...]` で囲む。
function formatCdpEndpointHost(hostname: string | undefined): string {
  const host = hostname?.trim() || '127.0.0.1';
  if (host === '0.0.0.0' || host === '::' || host === '[::]') {
    return '127.0.0.1';
  }
  const unbracketed =
    host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return unbracketed.includes(':') ? `[${unbracketed}]` : unbracketed;
}

// 【補足】ブリッジからのエラーが「ACP チャネル（エージェント子プロセスとの通信路）がまだ使えない」
// ものかを判定する。この場合だけ再試行に意味がある（ensureChromeDevToolsMcpRegistered 内で使用）。
// `?.` はオプショナルチェーン（途中が null/undefined なら undefined を返す）。
function isAcpChannelUnavailable(err: unknown): boolean {
  return (
    (err as { data?: { errorKind?: unknown } } | undefined)?.data?.errorKind ===
    'acp_channel_unavailable'
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 【補足】chrome-devtools ランタイム MCP サーバーの起動設定を組み立てる。コマンドは環境変数
// （QWEN_CDP_MCP_COMMAND_ENV、cdp-mcp-command.ts 参照）で指定され、アダプターは同梱されていない。
// 引数 `--wsEndpoint ws://<host>:<port>/cdp` で、子プロセスがこのデーモンの `/cdp` 経由で
// 実ブラウザのタブを操作する。ポート不明・コマンド未設定なら undefined（登録しない）。
// RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG は「同名の互換でない実行時 MCP サーバーが既にあれば追加をスキップ」
// を意味するフラグ（core の mcp-client-manager.ts の addRuntimeMcpServer で解釈される）。
// 設定ファイル側に同名サーバーがある場合は、結果の shadowedSettings を見て mountAcpHttp 内で取り消す。
function buildChromeDevToolsMcpRuntimeConfig(
  localPort: number | undefined,
  hostname: string | undefined,
  env: Readonly<NodeJS.ProcessEnv>,
): Record<string, unknown> | undefined {
  if (
    localPort === undefined ||
    !Number.isInteger(localPort) ||
    localPort <= 0
  ) {
    return undefined;
  }
  const command = resolveCdpMcpCommand(env);
  if (!command) {
    writeStderrLine(
      `qwen serve: set ${QWEN_CDP_MCP_COMMAND_ENV} to enable browser automation MCP (no adapter is bundled)`,
    );
    return undefined;
  }
  return {
    command,
    args: [
      '--wsEndpoint',
      `ws://${formatCdpEndpointHost(hostname)}:${localPort}/cdp`,
    ],
    alwaysLoadTools: true,
    [RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG]: true,
  };
}

/**
 * Browsers cannot set an `Authorization` header on a WebSocket, so the Web
 * Shell authenticates the `/voice/stream` (and `/acp`) upgrade by offering the
 * bearer token as a `Sec-WebSocket-Protocol` subprotocol of the form
 * `qwen-bearer.<base64url(token)>`. Kept in sync with the encoder in
 * `packages/web-shell/client/voice/useVoiceCapture.ts`.
 *
 * 日本語
 * ブラウザは WebSocket に `Authorization` ヘッダーを設定できない。そのため Web Shell は
 * `/voice/stream`（および `/acp`）のアップグレードを、ベアラートークンを `qwen-bearer.<base64url(token)>`
 * という形の `Sec-WebSocket-Protocol` サブプロトコルとして提示することで認証する。
 * `packages/web-shell/client/voice/useVoiceCapture.ts` のエンコーダーと同期させておくこと。
 */
export const WS_BEARER_SUBPROTOCOL_PREFIX = 'qwen-bearer.';

/**
 * Pull the bearer credential off a WS upgrade request. Prefer the standard
 * `Authorization: Bearer <token>` header (non-browser clients); fall back to
 * the `qwen-bearer.*` subprotocol (browser clients). Returns `undefined` when
 * neither is present or parseable.
 *
 * 日本語
 * WS アップグレードリクエストからベアラー資格情報を取り出す。標準の `Authorization: Bearer <token>`
 * ヘッダー（ブラウザ以外のクライアント）を優先し、無ければ `qwen-bearer.*` サブプロトコル
 * （ブラウザのクライアント）にフォールバックする。どちらも無いか解釈できなければ `undefined` を返す。
 * 【補足】ここでは取り出すだけで検証はしない。検証は upgradeListener 内の upgradeCredentials.verify() が行う。
 */
function extractUpgradeBearer(req: IncomingMessage): string | undefined {
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.includes(' ')) {
    const scheme = authHeader.slice(0, authHeader.indexOf(' ')).toLowerCase();
    if (scheme === 'bearer') {
      const credentials = authHeader.slice(authHeader.indexOf(' ') + 1).trim();
      if (credentials) return credentials;
    }
  }
  const offered = req.headers['sec-websocket-protocol'];
  if (offered) {
    for (const raw of offered.split(',')) {
      const entry = raw.trim();
      if (!entry.startsWith(WS_BEARER_SUBPROTOCOL_PREFIX)) continue;
      const encoded = entry.slice(WS_BEARER_SUBPROTOCOL_PREFIX.length);
      // `Buffer.from(_, 'base64url')` never throws — malformed input just
      // decodes to garbage bytes, which fail the constant-time hash compare
      // at the call site. An empty decode means "no credential offered".
      //
      // 日本語
      // `Buffer.from(_, 'base64url')` は例外を投げない — 不正な入力は意味の無いバイト列にデコードされるだけで、
      // 呼び出し側の定数時間ハッシュ比較で不一致になる。デコード結果が空なら「資格情報の提示なし」とみなす。
      const decoded = Buffer.from(encoded, 'base64url').toString('utf8');
      if (decoded) return decoded;
    }
  }
  return undefined;
}

/**
 * Grace window after the connection-scoped SSE stream closes before the
 * connection is reaped (if not reconnected and no session stream is live).
 * Long enough to ride out a transient blip / reconnect, short enough to free
 * `ownedSessions` + a `maxConnections` slot well before the 30-min idle TTL.
 *
 * 日本語
 * 接続単位の SSE ストリームが閉じてから、（再接続されず、生きたセッションストリームも無ければ）接続を
 * 回収するまでの猶予時間。一時的な瞬断／再接続をやり過ごせる程度に長く、かつ 30 分のアイドル TTL より
 * ずっと早く `ownedSessions` と `maxConnections` の枠を解放できる程度に短くしている。
 */
const CONN_GRACE_MS = 10_000;

/**
 * Grace window after a SESSION-scoped SSE stream closes at the transport level
 * (proxy idle-close, network blip) without an explicit `session/close`. The
 * binding — ownership, in-flight prompt, bridge-client — is kept alive so a
 * reconnect within the window resumes via ring replay (§1.8) instead of being
 * rejected (403) and re-spawning. Short enough to bound the runaway-prompt
 * cost if the client never returns. Mirrors `CONN_GRACE_MS`.
 *
 * 日本語
 * セッション単位の SSE ストリームが、明示的な `session/close` なしにトランスポートレベルで閉じた
 * （プロキシのアイドル切断、ネットワークの瞬断）後の猶予時間。この間は紐付け — 所有権、実行中のプロンプト、
 * ブリッジのクライアント — を生かしておき、猶予内の再接続はリングリプレイ（§1.8）で再開できるようにする
 * （403 で拒否されて再起動し直すのではなく）。クライアントが戻ってこない場合に、暴走したプロンプトの
 * コストを抑えられる程度に短くしている。`CONN_GRACE_MS` と同じ値。
 */
const SESSION_GRACE_MS = 10_000;

// 【補足】レート制限の対象外とするメソッド（ハートビートとメタデータ更新。頻繁に送られる軽量な操作）。
// POST /acp と WS の両方の経路で参照される。
const WS_EXEMPT_METHODS = new Set([
  '_qwen/session/heartbeat',
  '_qwen/session/update_metadata',
]);

// 【補足】読み取り専用のメソッド一覧。レート制限の 'read' 段階（tier）に分類される。
// レート制限の段階は: session/prompt 系 → 'prompt'、ここに載っているもの → 'read'、それ以外 → 'mutation'。
// 名前は WS_ だが POST /acp の経路でも同じ分類に使われる。
const WS_READ_METHODS = new Set([
  'session/list',
  '_qwen/session/context',
  '_qwen/session/supported_commands',
  '_qwen/session/context_usage',
  '_qwen/session/tasks',
  '_qwen/session/agents',
  '_qwen/session/agent_trace',
  '_qwen/session/attachments',
  '_qwen/session/lsp',
  '_qwen/session/saved_workflow',
  '_qwen/session/artifacts',
  '_qwen/workspace/mcp',
  '_qwen/workspace/skills',
  '_qwen/workspace/providers',
  '_qwen/workspace/env',
  '_qwen/workspace/preflight',
  '_qwen/workspace/session_groups/list',
  '_qwen/workspace/trust',
  '_qwen/workspace/permissions',
  '_qwen/workspace/voice',
  '_qwen/workspace/tools',
  '_qwen/workspace/mcp/tools',
  '_qwen/workspace/mcp/resources',
  '_qwen/workspace/agents/list',
  '_qwen/workspace/agents/get',
  '_qwen/workspace/memory',
  '_qwen/workspace/memory/remember/get',
  '_qwen/workspace/memory/forget/get',
  '_qwen/workspace/memory/dream/get',
  '_qwen/workspace/auth/status',
  '_qwen/workspace/auth/device_flow/get',
  '_qwen/file/read',
  '_qwen/file/read_bytes',
  '_qwen/file/stat',
  '_qwen/file/list',
  '_qwen/file/glob',
]);

// 【補足】ブラウザが送ってきた Origin ヘッダーが「このデーモン自身のループバックアドレス
// （localhost / 127.0.0.1 / [::1] / ループバックのバインドホスト）＋同じポート」かを判定する。
// WS アップグレード時の CSRF（CSWSH: Cross-Site WebSocket Hijacking）対策の一部。
// 不正な origin 文字列では `new URL` が例外を投げるが、呼び出し側の try/catch で 403 にしている。
function isSameLoopbackOrigin(
  origin: string,
  localPort?: number,
  hostname?: string,
): boolean {
  if (!localPort) return false;
  const parsed = new URL(origin);
  // Both schemes: under `--tls-cert/--tls-key` the loopback ACP client
  // speaks https, so its Origin header carries `https://`.
  // 両方のスキーム: `--tls-cert/--tls-key` 指定時はループバックの ACP クライアントが https で話すため、
  // Origin ヘッダーは `https://` になる。
  const allowed = new Set([
    `http://localhost:${localPort}`,
    `http://127.0.0.1:${localPort}`,
    `http://[::1]:${localPort}`,
    `https://localhost:${localPort}`,
    `https://127.0.0.1:${localPort}`,
    `https://[::1]:${localPort}`,
  ]);
  const boundHost =
    hostname && isLoopbackBind(hostname)
      ? formatHostForAuthority(hostname)
      : undefined;
  if (boundHost) {
    allowed.add(`http://${boundHost}:${localPort}`);
    allowed.add(`https://${boundHost}:${localPort}`);
  }
  // RFC 7230 §5.4: browsers omit the port in the Origin header when it
  // matches the scheme default (http→80, https→443).
  // RFC 7230 §5.4: ポートがスキームの既定値（http→80、https→443）と一致する場合、
  // ブラウザは Origin ヘッダーからポートを省略する。
  if (localPort === 80) {
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      allowed.add(`http://${host}`);
    }
    if (boundHost) {
      allowed.add(`http://${boundHost}`);
    }
  } else if (localPort === 443) {
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      allowed.add(`https://${host}`);
    }
    if (boundHost) {
      allowed.add(`https://${boundHost}`);
    }
  }
  return allowed.has(parsed.origin.toLowerCase());
}

/**
 * Cap on concurrent fire-and-forget client-MCP register/unregister dispatches
 * per WS connection. `mcp_register`/`mcp_unregister` are dispatched off the
 * serialized message queue (not awaited), so without a guard a burst of frames
 * would each independently trigger a provider round-trip — DoS amplification.
 *
 * 日本語
 * WS 接続ごとに、投げっぱなし（fire-and-forget）で同時実行するクライアント MCP の登録／登録解除の上限数。
 * `mcp_register`/`mcp_unregister` は直列化されたメッセージキューの外で（await せずに）実行されるため、
 * 歯止めが無いと、大量のフレームがそれぞれ独立にプロバイダーとの往復を起こしてしまう — DoS の増幅になる。
 */
const MAX_INFLIGHT_MCP_DISPATCH = 8;

// 【補足】mountAcpHttp() のオプション。server.ts の createServeApp から渡される。
// 必須は boundWorkspace（プライマリのワークスペースパス）、workspace、requestedSessionIdAdmission、
// workspaceRememberLane のみで、他は機能ごとのオプトインや注入ポイント。
export interface MountAcpHttpOptions {
  boundWorkspace: string;
  /** Process-level fallback for embedded mounts and parent-process runtimes. （組み込みマウントや親プロセス上のランタイム向けの、プロセス単位のフォールバック環境変数） */
  daemonEnv?: Readonly<NodeJS.ProcessEnv>;
  workspace: DaemonWorkspaceService;
  fsFactory?: WorkspaceFileSystemFactory;
  deviceFlowRegistry?: DeviceFlowRegistry;
  enabled?: boolean;
  path?: string;
  maxConnections?: number;
  /**
   * Daemon-wide stream admission caps (issue #17554), shared with the REST
   * surfaces. Absent means unlimited (direct embeds / unit fixtures). The
   * per-mount ACP connection cap remains as the protocol-level bound.
   *
   * 日本語
   * デーモン全体のストリーム受け入れ上限（issue #17554）。REST 側のストリームと共有する。
   * 未指定なら無制限（直接埋め込みやユニットテストの fixture）。マウントごとの ACP 接続上限
   * （maxConnections）はプロトコルレベルの上限として別途残る。
   */
  sseAdmissionCaps?: SseAdmissionCaps;
  /** Bearer token for WS auth (WS bypasses Express middleware). （WS 認証用のベアラートークン。WS は Express のミドルウェアを通らないため） */
  token?: string;
  /**
   * Listener-scoped credentials. Supersedes `token` when set: the LAN listener
   * attached by Local Control accepts a different credential than the primary
   * one, which a single token cannot express. Falls back to `token` so callers
   * that predate Local Control keep working unchanged.
   *
   * 日本語
   * リスナー（待ち受けソケット）単位の資格情報。指定されると `token` より優先される: Local Control が
   * 追加する LAN リスナーはプライマリとは別の資格情報を受け付けるが、単一のトークンではそれを表現できない。
   * 未指定なら `token` にフォールバックするので、Local Control 以前からの呼び出し側はそのまま動く。
   */
  credentials?: ListenerScopedCredentials;
  /**
   * Parsed `--allow-origin` allowlist. The WS CSRF check (CSWSH defence)
   * rejects non-loopback origins; origins in this allowlist are also accepted,
   * so a browser extension (`chrome-extension://<id>`) can open the reverse
   * tool channel. Mirrors the REST CORS allowlist (`allowOriginCors`).
   *
   * 日本語
   * パース済みの `--allow-origin` 許可リスト。WS の CSRF 検査（CSWSH 対策）はループバック以外のオリジンを
   * 拒否するが、この許可リストにあるオリジンは受け入れるので、ブラウザ拡張機能（`chrome-extension://<id>`）が
   * 逆方向のツールチャネルを開ける。REST の CORS 許可リスト（`allowOriginCors`）と同じ内容。
   */
  allowedOrigins?: ParsedAllowOriginPatterns;
  /** Hostname the daemon is listening on; used by local MCP child processes. （デーモンが待ち受けているホスト名。ローカルの MCP 子プロセスが使う） */
  hostname?: string;
  /** Effective direct session shell policy for ACP initialize/dispatch. （ACP の initialize/ディスパッチで使う、直接セッションシェル実行の有効ポリシー） */
  sessionShellCommandEnabled?: boolean;
  archiveCoordinator?: SessionArchiveCoordinator;
  /**
   * The daemon-wide session-id admission shared with every other transport.
   * Required: a mount-local fallback could not see draining generations, so
   * the host must inject the shared instance (as `createServeApp` does).
   *
   * 日本語
   * 他のすべてのトランスポートと共有する、デーモン全体のセッション ID 受け入れ管理（クライアントが
   * 指定したセッション ID を使ってよいかの判定）。必須: マウント内に独自の代替を作ると drain 中の
   * 世代（generation）が見えないため、ホスト側が共有インスタンスを注入しなければならない
   * （`createServeApp` がそうしている）。
   */
  requestedSessionIdAdmission: RequestedSessionIdAdmission;
  /** Shared lane for sessionless workspace remember tasks. （セッションに属さないワークスペースの remember タスク用の共有レーン） */
  workspaceRememberLane: WorkspaceRememberTaskLane;
  // 【補足】key はクライアント識別子（IP など）とワークスペースの組、tier は 'prompt' | 'read' | 'mutation'。
  // false を返したら制限超過。POST /acp の経路でも同じ関数を使う。
  /** Rate limit checker for WS messages (WS bypasses Express middleware). （WS メッセージ用のレート制限チェッカー。WS は Express のミドルウェアを通らないため） */
  checkRate?: (key: string, tier: RateLimitTier) => boolean;
  /**
   * Opt-in: accept client-hosted MCP servers over the WS (issue #5626,
   * Phase 2 "reverse tool channel"). When true, inbound `mcp_register` /
   * `mcp_message` / `mcp_unregister` frames are handled per-connection. Off by
   * default — the public contract is still settling.
   *
   * 日本語
   * オプトイン: クライアント側でホストされた MCP サーバーを WS 経由で受け入れる（issue #5626、
   * Phase 2「逆方向ツールチャネル」）。true のとき、受信した `mcp_register`／`mcp_message`／
   * `mcp_unregister` フレームを接続ごとに処理する。公開仕様がまだ固まっていないため既定ではオフ。
   */
  clientMcpOverWs?: boolean;
  /**
   * Injection point for the deep wiring into the agent's live MCP stack. When
   * supplied, an `mcp_register` frame registers a real SDK-type runtime MCP
   * server whose discovery + tool calls round-trip over the WS. When omitted,
   * `mcp_register` is rejected with a structured `not_wired` error (the WS
   * framing + correlation still work, but no agent-visible server is created).
   *
   * Single shared instance — used by the round-trip test, which injects one
   * provider for the whole server. Production wires the per-connection
   * {@link clientMcpProviderFactory} instead (so each WS connection gets its
   * own runtime-MCP originator id). When both are set the factory wins.
   *
   * 日本語
   * エージェントの稼働中 MCP スタックへ深く結線するための注入ポイント。指定されると、`mcp_register` フレームで
   * 実際の SDK 型ランタイム MCP サーバーが登録され、その探索（discovery）とツール呼び出しが WS を往復する。
   * 省略時は `mcp_register` が構造化された `not_wired` エラーで拒否される（WS のフレーム処理と対応付けは
   * 動くが、エージェントから見えるサーバーは作られない）。
   *
   * 単一の共有インスタンス — サーバー全体に 1 つのプロバイダーを注入する往復テストで使われる。
   * 本番では接続ごとの {@link clientMcpProviderFactory} を結線する（各 WS 接続が自分専用の
   * ランタイム MCP 発行元 ID を持つように）。両方指定された場合はファクトリーが優先される。
   */
  clientMcpProvider?: ClientMcpServerProvider;
  /**
   * Per-WS-connection provider factory (issue #5626, production wiring). Called
   * once per connection (lazily, on the first client-MCP frame) with the
   * connection's stable id, so runtime-MCP mutations the provider performs are
   * attributed to that connection. Takes precedence over
   * {@link clientMcpProvider}.
   *
   * 日本語
   * WS 接続ごとのプロバイダーファクトリー（issue #5626、本番の結線）。接続ごとに 1 回（最初のクライアント MCP
   * フレームが来た時点で遅延的に）、その接続の安定した ID を引数に呼ばれるので、プロバイダーが行う
   * ランタイム MCP の変更はその接続に帰属する。{@link clientMcpProvider} より優先される。
   */
  clientMcpProviderFactory?: (connectionId: string) => ClientMcpServerProvider;
  /**
   * Opt-in: tunnel raw CDP to a real browser tab over the reverse `/acp` WS
   * (Plan C, issue #5626). When true, a `/cdp` upgrade branch accepts a loopback
   * puppeteer client and inbound `cdp_*` frames are routed to the bound reverse
   * link. Off by default.
   *
   * 日本語
   * オプトイン: 逆方向の `/acp` WS 経由で、生の CDP（Chrome DevTools Protocol）を実ブラウザのタブへ
   * トンネルする（Plan C、issue #5626）。true のとき、`/cdp` アップグレード分岐がループバックの puppeteer
   * クライアントを受け付け、受信した `cdp_*` フレームは結び付けられた逆方向リンクへ転送される。既定ではオフ。
   */
  cdpTunnelOverWs?: boolean;
  /**
   * Process-scoped registry that pairs the extension `/acp` reverse connection
   * with the `/cdp` endpoint. Required when {@link cdpTunnelOverWs} is on;
   * ignored otherwise.
   *
   * 日本語
   * 拡張機能の `/acp` 逆方向接続と `/cdp` エンドポイントを対にする、プロセス単位のレジストリ。
   * {@link cdpTunnelOverWs} が有効なときは必須で、それ以外では無視される。
   */
  cdpTunnelRegistry?: CdpTunnelRegistry;
  /**
   * Phase 4 (issue #6378): the daemon's workspace registry. When present and it
   * has non-primary runtimes, `/workspaces/:workspace/acp` mounts a per-runtime
   * ACP dispatcher for each registered workspace. Legacy `/acp` stays bound to
   * the primary runtime.
   *
   * 日本語
   * Phase 4（issue #6378）: デーモンのワークスペースレジストリ。指定され、かつプライマリ以外のランタイムが
   * あれば、`/workspaces/:workspace/acp` が登録済みワークスペースごとにランタイム単位の ACP ディスパッチャーを
   * マウントする。従来の `/acp` は引き続きプライマリのランタイムに結び付く。
   */
  workspaceRegistry?: WorkspaceRegistry;
  /** Live primary trust decision for legacy `/acp` operations. （従来の `/acp` 操作で使う、プライマリ・ワークスペースが信頼済みかの現時点の判定） */
  isPrimaryWorkspaceTrusted?: () => boolean;
  /**
   * Additional non-ACP WebSocket routes (e.g. `/voice/stream`) that reuse this
   * upgrade listener's security checks. Matched paths skip the ACP init flow.
   *
   * 日本語
   * このアップグレードリスナーのセキュリティ検査を再利用する、ACP 以外の追加 WebSocket ルート
   * （例: `/voice/stream`）。一致したパスは ACP の初期化手順を飛ばす。
   */
  extraWsRoutes?: readonly ExtraWsRoute[];
  // 【補足】managed-agent-server（Java）連携用。matches() でパスが一致したアップグレードは、
  // ホスト／オリジン検査の後、ベアラー検証をせずに forward() へ生ソケットごと引き渡される
  // （プライマリリスナーかつループバック接続のときだけ）。tracked は dispose 時に破棄するソケットの集合。
  /** Java's one-time terminal ticket replaces daemon bearer verification. （Java 側が発行する使い捨てのターミナルチケットが、デーモンのベアラー検証の代わりになる） */
  managedTerminalUpgrade?: {
    matches: (rawPath: string) => boolean;
    forward: (
      req: IncomingMessage,
      socket: Duplex,
      head: Buffer,
      tracked: Set<Duplex>,
    ) => void;
  };
  // 【補足】`/workspaces/:workspace/voice/stream` の WS 接続ハンドラー。指定時のみそのパスを受け付ける。
  workspaceVoiceConnection?: (
    runtime: WorkspaceRuntime,
    ws: WebSocket,
    req: IncomingMessage,
  ) => void;
  // 【補足】以下 2 つは provenance が 'live-conversation'（稼働中の会話から作られた）セカンダリランタイムの
  // ディスパッチャーにだけ渡される（createSecondaryAcpMount 参照）。詳細は dispatch.ts の型定義を参照。
  liveSessionIsolation?: LiveSessionIsolation;
  standaloneSessionService?: LegacyStandaloneSessionRestorer;
}

/**
 * A non-ACP WebSocket route that shares the daemon's single upgrade listener
 * (and therefore its loopback / host-allowlist / CSRF / bearer-token checks)
 * instead of attaching a second `'upgrade'` listener — the ACP listener
 * `socket.destroy()`s unknown paths, so a competing listener can't coexist.
 *
 * 日本語
 * 2 つ目の `'upgrade'` リスナーを付けるのではなく、デーモン唯一のアップグレードリスナー（したがって
 * そのループバック／ホスト許可リスト／CSRF／ベアラートークンの検査）を共有する、ACP 以外の WebSocket ルート。
 * ACP のリスナーは未知のパスを `socket.destroy()` するため、競合するリスナーは共存できない。
 */
export interface ExtraWsRoute {
  path: string;
  /** The route resolves its own workspace lifecycle instead of using primary. （このルートはプライマリを使わず、自分でワークスペースのライフサイクルを解決する。プライマリが drain 中でも拒否されない） */
  bypassPrimaryDrain?: boolean;
  onConnection: (ws: WebSocket, req: IncomingMessage) => void;
}

/**
 * Per-workspace ACP mount. Phase 4 (issue #6378) turns the single-runtime
 * `/acp` into one mount per workspace runtime: each owns its own
 * `ConnectionRegistry` + `AcpDispatcher` (built from that runtime's bridge /
 * workspace / fsFactory / device-flow / remember-lane), while the HTTP handlers
 * and the single WS upgrade listener select the mount by URL path. CDP-bridge
 * runtime-MCP wiring stays primary-only, so non-primary mounts get no-op CDP
 * hooks.
 *
 * 日本語
 * ワークスペースごとの ACP マウント。Phase 4（issue #6378）では、単一ランタイムだった `/acp` を
 * ワークスペースランタイムごとに 1 つのマウントへ分ける: 各マウントは自分専用の `ConnectionRegistry` +
 * `AcpDispatcher`（そのランタイムのブリッジ／ワークスペース／fsFactory／デバイスフロー／remember レーンから
 * 構築）を持ち、HTTP ハンドラーと唯一の WS アップグレードリスナーが URL パスでマウントを選ぶ。
 * CDP ブリッジのランタイム MCP 結線はプライマリ専用のままなので、プライマリ以外のマウントには
 * 何もしない CDP フックが入る。
 *
 * 【補足】フィールドの意味: workspaceCwd はワークスペースのパス、routeLabel はログ用のルート名、
 * rateLimitScope はレート制限キーのワークスペース部分、webSockets は WS 接続の集合（撤去時に一斉 close）、
 * pendingWebSockets は initialize 未完了の WS（ワークスペースの活動量判定に含める）、
 * draining は撤去中フラグ（唯一の可変フィールド）。
 */
interface RuntimeAcpMount {
  /** Whether this mount is the daemon's primary runtime. CDP-tunnel claims and
   *  chrome-devtools MCP wiring are primary-only.
   *  （このマウントがデーモンのプライマリランタイムか。CDP トンネルの取得と chrome-devtools MCP の結線は
   *  プライマリ専用） */
  readonly primary: boolean;
  readonly workspaceCwd: string;
  readonly routeLabel: string;
  readonly rateLimitScope: string;
  readonly registry: ConnectionRegistry;
  readonly dispatcher: AcpDispatcher;
  readonly workspaceRememberLane: WorkspaceRememberTaskLane;
  readonly webSockets: Set<WebSocket>;
  readonly pendingWebSockets: Set<WebSocket>;
  draining: boolean;
  readonly ensureChromeDevToolsMcpRegistered: (
    localPort: number | undefined,
    originatorClientId: string,
  ) => void;
  readonly removeChromeDevToolsMcpIfUnused: (
    originatorClientId: string,
  ) => void;
  readonly clientMcpProviderFactory?: (
    connectionId: string,
  ) => ClientMcpServerProvider;
}

// 【補足】レート制限のキー。クライアント（IP アドレス等）とワークスペースの組を JSON 配列文字列にする。
// ワークスペースごとに別の枠になり、区切り文字の衝突も JSON 化で避けられる。
function workspaceRateLimitKey(
  mount: RuntimeAcpMount,
  clientKey: string,
): string {
  return JSON.stringify([clientKey, mount.rateLimitScope]);
}

/** Per-mount ACP connection counts (primary + each trusted secondary). （マウントごとの ACP 接続数。プライマリと、信頼済みの各セカンダリ） */
export interface AcpHttpMountSnapshot {
  /** Workspace id, or `null` for the primary/legacy `/acp` mount. （ワークスペース ID。プライマリ／従来の `/acp` マウントでは `null`） */
  workspaceId: string | null;
  primary: boolean;
  connectionCount: number;
  wsStreams: number;
  preAttachGuardFailures: number;
}

export interface AcpHttpConnectionDiagnostic extends AcpConnectionDiagnostic {
  workspaceId: string | null;
  workspaceCwd: string;
  primary: boolean;
}

// 【補足】daemon-status.ts などのステータス／メトリクス出力が getSnapshot() 経由でこれを読む。
/** Aggregate ACP HTTP observability across every mounted runtime. （マウント済みの全ランタイムを合算した ACP HTTP の観測値） */
export interface AcpHttpSnapshot {
  connectionCount: number;
  connectionStreams: number;
  sessionStreams: number;
  sseStreams: number;
  wsStreams: number;
  pendingClientRequests: number;
  bufferedConnectionFrames: number;
  bufferedSessionFrames: number;
  pendingDeliveryFrames: number;
  preAttach: AcpPreAttachBudgetSnapshot;
  mounts: AcpHttpMountSnapshot[];
  connections: AcpHttpConnectionDiagnostic[];
}

// 【補足】mountAcpHttp() の戻り値。server.ts が acpHandleRef に保持し、主に run-qwen-serve.ts が使う:
//   - シャットダウン（dispose）、メトリクス取得（daemon-status.ts が getSnapshot()）
//   - ワークスペース撤去: drainRuntime で beginWorkspaceDrain → disposeRuntime で commitWorkspaceRemoval
//     （セカンダリのみ）→ disposeWorkspace → getWorkspaceActivity().memoryTasks が 0 になるまで待つ。
//     ランタイムが再び有効になったら cancelWorkspaceDrain。
//   - HTTP サーバーへの WS 取り付け（attachServer）と、Local Control の LAN リスナー解除時の detachServer。
export interface AcpHttpHandle {
  dispose(): void;
  registry: ConnectionRegistry;
  /**
   * Aggregate connection snapshot across the primary mount and every trusted
   * secondary runtime — so daemon metrics report all workspaces' ACP
   * connections, not just the primary's.
   *
   * 日本語
   * プライマリのマウントと信頼済みの全セカンダリランタイムを合算した接続スナップショット —
   * デーモンのメトリクスがプライマリだけでなく全ワークスペースの ACP 接続を報告できるようにする。
   */
  getSnapshot(): AcpHttpSnapshot;
  beginWorkspaceDrain(workspaceId: string): void;
  cancelWorkspaceDrain(workspaceId: string): void;
  getWorkspaceActivity(workspaceId: string): {
    acpConnections: number;
    memoryTasks: number;
  };
  /**
   * Return the remember lane for a workspace, creating a secondary mount on
   * demand for trusted non-primary runtimes. Returns undefined once the handle
   * is disposed (callers answer 503) or for an unknown/untrusted runtime.
   *
   * 日本語
   * ワークスペースの remember レーンを返す。信頼済みのプライマリ以外のランタイムについては、必要に応じて
   * セカンダリマウントをその場で作る。ハンドルが破棄済み（呼び出し側は 503 を返す）、または未知／未信頼の
   * ランタイムでは undefined を返す。
   */
  ensureWorkspaceRememberLane(
    workspaceId: string,
  ): WorkspaceRememberTaskLane | undefined;
  /** Non-creating lane lookup for read routes; undefined when no mount exists. （読み取りルート用の、作成を伴わないレーン検索。マウントが無ければ undefined） */
  getWorkspaceRememberLane(
    workspaceId: string,
  ): WorkspaceRememberTaskLane | undefined;
  /** Commit memory teardown while sockets remain open for terminal events. （終端イベントを送るためにソケットは開いたまま、メモリ関連の後始末を確定する） */
  commitWorkspaceRemoval(workspaceId: string): void;
  disposeWorkspace(workspaceId: string): void;
  // 【補足】`import('node:http').Server` は型だけをその場でインポートする記法（import 文を増やさずに型参照できる）。
  /** Attach HTTP server post-listen to enable WebSocket upgrade. （listen 後の HTTP サーバーを取り付け、WebSocket アップグレードを有効にする） */
  attachServer(server: import('node:http').Server): void;
  /**
   * Stop serving upgrades on `server` and close the sockets already upgraded
   * off it. Used when Local Control's LAN listener goes away; the primary
   * listener is detached by `dispose()` instead.
   *
   * 日本語
   * `server` でのアップグレード受け付けを止め、そこから既にアップグレード済みのソケットを閉じる。
   * Local Control の LAN リスナーが無くなるときに使う。プライマリのリスナーは代わりに `dispose()` で外される。
   */
  detachServer(server: import('node:http').Server): void;
}

// 【補足】ワークスペースランタイムで実効となる環境変数を返す。'runtime-overlay' モードでは
// ランタイム固有の環境だけを使い（デーモンの環境を継承しない）、それ以外はランタイムの環境が無ければ
// デーモンの環境にフォールバックする。ディスパッチャーへ遅延評価の関数として渡される。
function runtimeEffectiveEnv(
  runtime: WorkspaceRuntime,
  daemonEnv: Readonly<NodeJS.ProcessEnv>,
): Readonly<NodeJS.ProcessEnv> {
  if (runtime.env.mode === 'runtime-overlay') {
    // An empty overlay must stay isolated instead of inheriting daemon values.
    // オーバーレイが空でも、デーモンの値を継承せずに隔離されたままでなければならない。
    return runtime.env.effectiveEnv ?? {};
  }
  return runtime.env.effectiveEnv ?? daemonEnv;
}

/**
 * Mount the official ACP Streamable HTTP transport (RFD #721) on an
 * existing Express app, backed by the shared `HttpAcpBridge`. Additive:
 * the REST surface (`/session/*`) is untouched (design doc §6).
 *
 * Wire shape (single `/acp` endpoint):
 *   - POST   {initialize}  → 200 + capabilities JSON + `Acp-Connection-Id`
 *   - POST   {other}       → 202; reply delivered on a long-lived SSE stream
 *   - GET    (conn header) → connection-scoped SSE stream
 *   - GET    (conn+session)→ session-scoped SSE stream
 *   - DELETE               → 202; tears the connection down
 *
 * 日本語
 * 既存の Express アプリに、共有の `HttpAcpBridge` を土台とした公式の ACP Streamable HTTP トランスポート
 * （RFD #721）をマウントする。追加的な変更であり、REST 側（`/session/*`）には手を付けない（設計書 §6）。
 *
 * 通信の形（単一の `/acp` エンドポイント）:
 *   - POST   {initialize}  → 200 + capabilities の JSON + `Acp-Connection-Id`
 *   - POST   {その他}      → 202。応答は長寿命の SSE ストリームで届く
 *   - GET    (接続ヘッダー) → 接続単位の SSE ストリーム
 *   - GET    (接続+セッション)→ セッション単位の SSE ストリーム
 *   - DELETE               → 202。接続を破棄する
 *
 * 【補足】典型的な流れ（HTTP の場合）:
 *   1. POST initialize → Acp-Connection-Id を受け取る
 *   2. GET（接続 ID のみ）で接続ストリームを開く（session/new の応答などが届く）
 *   3. POST session/new → 202。応答（sessionId）は接続ストリームに届く
 *   4. GET（接続 ID + セッション ID）でセッションストリームを開く（エージェントの出力イベントが届く）
 *   5. POST session/prompt → 202。進行状況と最終応答はストリームで届く
 * WebSocket の場合は 1 本のソケットで送受信をすべて行う（upgradeListener 以降を参照）。
 * 無効化されている（opts.enabled / resolveAcpHttpEnabled() が false）場合は何も登録せず undefined を返す。
 */
export function mountAcpHttp(
  app: Application,
  bridge: HttpAcpBridge,
  opts: MountAcpHttpOptions,
): AcpHttpHandle | undefined {
  const enabled = opts.enabled ?? resolveAcpHttpEnabled();
  if (!enabled) return undefined;

  const daemonEnv = opts.daemonEnv ?? process.env;
  const primarySessionRuntimeBaseDir =
    opts.workspaceRegistry?.primary.sessionRuntimeBaseDir ??
    Storage.getRuntimeBaseDir();
  const archiveCoordinator =
    opts.archiveCoordinator ?? new SessionArchiveCoordinator();
  const requestedSessionIdAdmission = opts.requestedSessionIdAdmission;
  const getPrimaryEnv = () =>
    opts.workspaceRegistry
      ? runtimeEffectiveEnv(opts.workspaceRegistry.primary, daemonEnv)
      : daemonEnv;
  const path = opts.path ?? '/acp';
  const preAttachBudget = new AcpPreAttachBudget({
    maxFrames: ACP_PRE_ATTACH_MAX_FRAMES_GLOBAL,
    maxBytes: ACP_PRE_ATTACH_MAX_PAYLOAD_BYTES_GLOBAL,
  });
  // 【補足】ディスパッチャーとレジストリは相互参照（レジストリのコールバックがディスパッチャーを使い、
  // ディスパッチャーはレジストリを受け取る）なので、先にレジストリを作り、ディスパッチャーは後から
  // この参照オブジェクト経由で渡す（React の useRef に似た「箱」パターン）。
  const dispatcherRef: { current?: AcpDispatcher } = {};
  // Lifecycle gate: once `dispose()` runs, late/in-flight HTTP requests get a
  // 503 instead of racing torn-down registries (issue #6378 daemon shutdown).
  // ライフサイクルの門番: `dispose()` 実行後は、遅れて来た／処理中の HTTP リクエストに対し、破棄済みの
  // レジストリと競合させずに 503 を返す（issue #6378 デーモンのシャットダウン）。
  let disposed = false;
  const rejectIfDisposed = (res: Response): boolean => {
    if (!disposed) return false;
    res.status(503).json({
      error: 'ACP HTTP transport has been disposed',
      code: 'server_disposed',
    });
    return true;
  };
  // 【補足】破棄済み、またはマウントが drain 中なら 503（Retry-After: 5）を返して true。
  // GET/DELETE はこちらを使う。POST は drain 中でも後始末用メッセージを通す必要があるので、
  // rejectIfDisposed だけを先に呼び、drain の判定は個別に行う。
  const rejectIfUnavailable = (
    mount: RuntimeAcpMount,
    res: Response,
  ): boolean => {
    if (rejectIfDisposed(res)) return true;
    if (!mount.draining) return false;
    res.set('Retry-After', '5');
    res.status(503).json({
      error: 'Workspace runtime is being removed',
      code: 'workspace_draining',
      workspaceCwd: mount.workspaceCwd,
    });
    return true;
  };
  // When a session/connection tears down with a permission still pending,
  // cancel it on the bridge so the agent's prompt isn't left blocked.
  //
  // 日本語
  // 権限確認（permission）が保留中のままセッション／接続が破棄されたら、ブリッジ上でそれをキャンセルし、
  // エージェントのプロンプトが待ちっぱなしにならないようにする。
  // 【補足】ConnectionRegistry の引数: (1) 保留中の権限リクエストを放棄するコールバック、
  // (2) ブリッジからクライアントを切り離すコールバック、(3) 最大接続数、(4) アイドル TTL（undefined で
  // 既定の 30 分）、(5) デーモン全体の pre-attach 予算（全マウントで共有）。
  const registry = new ConnectionRegistry(
    (req, clientId) => {
      // Defensive, matching the `detachClient` callback below: if a future
      // refactor introduces async work between registry and dispatcher
      // creation, a teardown racing in here must not crash
      // `abandonPendingForSession`. Log and report "not cancelled" instead of
      // throwing through the teardown path.
      //
      // 日本語
      // 防御的な処理（下の `detachClient` コールバックと同様）: 将来のリファクタリングでレジストリと
      // ディスパッチャーの生成の間に非同期処理が入っても、ここに競合して入ってきた破棄処理が
      // `abandonPendingForSession` をクラッシュさせてはならない。破棄処理の経路に例外を投げる代わりに、
      // ログを出して「キャンセルしなかった」と報告する。
      if (!dispatcherRef.current) {
        writeStderrLine(
          'qwen serve: /acp abandonPending called before dispatcher initialized (skipped)',
        );
        return false;
      }
      return dispatcherRef.current.cancelAbandonedPermission(req, clientId);
    },
    // Best-effort bridge detach so a torn-down connection's bridge-stamped
    // client ids don't linger in the bridge's voter/known-client sets.
    // ベストエフォートでブリッジから切り離し、破棄された接続にブリッジが付与したクライアント ID が、
    // ブリッジの投票者（voter）／既知クライアントの集合に残り続けないようにする。
    // 【補足】`void promise.catch(...)` は「結果を待たない（投げっぱなし）が、reject は必ず処理する」の定石。
    (sessionId, clientId) => {
      void bridge.detachClient(sessionId, clientId).catch((err: unknown) => {
        writeStderrLine(
          `qwen serve: /acp detachClient(${sessionId}) failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    },
    opts.maxConnections,
    undefined,
    preAttachBudget,
  );
  // 【補足】chrome-devtools ランタイム MCP の登録状態（プライマリ専用）。
  //   cdpMcpRegistered: 登録済み、cdpMcpRegistering: 登録処理中の Promise（並行登録の防止と完了待ちに使う）、
  //   cdpMcpTerminalSkipLogged: 恒久的に登録しないと決まった（トークン認証あり・コマンド未設定・
  //   設定ファイルで定義済み）ことを示し、以後の試行とログを抑止する。
  let cdpMcpRegistered = false;
  let cdpMcpRegistering: Promise<void> | undefined;
  let cdpMcpTerminalSkipLogged = false;

  // 【補足】chrome-devtools ランタイム MCP をブリッジから削除する（失敗はログのみ）。
  async function removeChromeDevToolsMcp(
    originatorClientId: string,
  ): Promise<void> {
    if (!cdpMcpRegistered) return;
    cdpMcpRegistered = false;
    try {
      await bridge.removeRuntimeMcpServer(
        CHROME_DEVTOOLS_MCP_SERVER_NAME,
        originatorClientId,
      );
    } catch (err) {
      writeStderrLine(
        `qwen serve: failed to remove ${CHROME_DEVTOOLS_MCP_SERVER_NAME} runtime MCP: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  // 【補足】CDP ブリッジ接続（拡張機能）が閉じたときに呼ばれる。他に有効な CDP ブリッジが無ければ
  // chrome-devtools MCP を削除する。登録処理中ならその完了を待ってから再確認する（登録と削除の競合防止）。
  // 即時実行の async 関数 `(async () => {...})()` を void で投げっぱなしにし、例外は catch でログに残す。
  function removeChromeDevToolsMcpIfUnused(originatorClientId: string): void {
    void (async () => {
      if (opts.cdpTunnelRegistry?.hasActive()) return;
      if (cdpMcpRegistering) await cdpMcpRegistering;
      if (opts.cdpTunnelRegistry?.hasActive()) return;
      await removeChromeDevToolsMcp(originatorClientId);
    })().catch((err) => {
      writeStderrLine(
        `qwen serve: failed to clean up ${CHROME_DEVTOOLS_MCP_SERVER_NAME} runtime MCP: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  }

  // 【補足】拡張機能が CDP ブリッジとして WS 接続したときに呼ばれ、エージェントに chrome-devtools MCP を
  // 登録する（エージェントがブラウザ操作ツールを使えるようにする）。手順:
  //   1. ベアラートークン認証が有効なら登録しない（`/cdp` がベアラー認証を要求する一方、
  //      buildChromeDevToolsMcpRuntimeConfig が作る接続 URL にはトークンを載せないため）。
  //   2. 登録済み・登録中・恒久スキップ済みなら何もしない。
  //   3. 起動設定を作れなければ恒久スキップ。
  //   4. addRuntimeMcpServer を呼ぶ。ACP チャネル未準備のエラーなら、CDP ブリッジが有効な間は
  //      最大 RUNTIME_MCP_RETRY_ATTEMPTS 回、RUNTIME_MCP_RETRY_DELAY_MS 間隔で再試行する。
  //   5. 結果が skipped ならログのみ。shadowedSettings（設定ファイルに同名定義あり）なら取り消して恒久スキップ。
  //   6. 登録中にブリッジが切断されていたら、すぐ削除する。
  function ensureChromeDevToolsMcpRegistered(
    localPort: number | undefined,
    originatorClientId: string,
  ): void {
    if (opts.token) {
      if (!cdpMcpTerminalSkipLogged) {
        writeStderrLine(
          `qwen serve: ${CHROME_DEVTOOLS_MCP_SERVER_NAME} runtime MCP skipped because /cdp requires bearer auth`,
        );
        cdpMcpTerminalSkipLogged = true;
      }
      return;
    }
    if (cdpMcpRegistered || cdpMcpRegistering || cdpMcpTerminalSkipLogged) {
      return;
    }
    const runtimeConfig = buildChromeDevToolsMcpRuntimeConfig(
      localPort,
      opts.hostname,
      daemonEnv,
    );
    if (!runtimeConfig) {
      cdpMcpTerminalSkipLogged = true;
      return;
    }
    cdpMcpRegistering = (async () => {
      try {
        let result: Awaited<ReturnType<typeof bridge.addRuntimeMcpServer>>;
        for (let attempt = 0; ; attempt++) {
          try {
            result = await bridge.addRuntimeMcpServer(
              CHROME_DEVTOOLS_MCP_SERVER_NAME,
              runtimeConfig,
              originatorClientId,
            );
            break;
          } catch (err) {
            if (
              !isAcpChannelUnavailable(err) ||
              attempt >= RUNTIME_MCP_RETRY_ATTEMPTS ||
              !opts.cdpTunnelRegistry?.hasActive()
            ) {
              throw err;
            }
            await delay(RUNTIME_MCP_RETRY_DELAY_MS);
          }
        }
        if ((result as { skipped?: boolean }).skipped) {
          writeStderrLine(
            `qwen serve: ${CHROME_DEVTOOLS_MCP_SERVER_NAME} runtime MCP skipped: ${
              (result as { reason?: string }).reason ?? 'unknown'
            }`,
          );
          return;
        }
        if ((result as { shadowedSettings?: boolean }).shadowedSettings) {
          await bridge
            .removeRuntimeMcpServer(
              CHROME_DEVTOOLS_MCP_SERVER_NAME,
              originatorClientId,
            )
            .catch(() => {});
          cdpMcpTerminalSkipLogged = true;
          writeStderrLine(
            `qwen serve: ${CHROME_DEVTOOLS_MCP_SERVER_NAME} runtime MCP skipped because settings already define it`,
          );
          return;
        }
        cdpMcpRegistered = true;
        if (!opts.cdpTunnelRegistry?.hasActive()) {
          await removeChromeDevToolsMcp(originatorClientId);
        }
      } catch (err) {
        writeStderrLine(
          `qwen serve: failed to add ${CHROME_DEVTOOLS_MCP_SERVER_NAME} runtime MCP: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } finally {
        cdpMcpRegistering = undefined;
      }
    })();
  }

  // 【補足】プライマリ用のディスパッチャー（dispatch.ts）。JSON-RPC メソッドを実際にブリッジ（エージェント
  // 子プロセスとの橋渡し）へ振り分ける。後半の引数は「呼ばれた時点の最新状態」を返す関数として渡している:
  // 信頼判定（ワークスペースが active かつ trusted か）、世代ガード（撤去済み世代への操作を拒否する
  // assertOpen）、現在のプライマリランタイムのブリッジ等。プライマリはワークスペース再構成で
  // 入れ替わり得るため、値を固定せず毎回レジストリから引く。
  const dispatcher = new AcpDispatcher(
    bridge,
    opts.boundWorkspace,
    getPrimaryEnv,
    opts.workspace,
    opts.workspaceRememberLane,
    requestedSessionIdAdmission,
    opts.fsFactory,
    opts.deviceFlowRegistry,
    opts.sessionShellCommandEnabled === true,
    registry,
    archiveCoordinator,
    opts.isPrimaryWorkspaceTrusted ??
      (() => {
        const entry = opts.workspaceRegistry?.primaryEntry;
        return entry
          ? entry.state === 'active' && entry.current?.runtime.trusted === true
          : true;
      }),
    () => {
      const guard = opts.workspaceRegistry?.primaryEntry.current?.guard;
      return guard ? () => guard.assertOpen() : undefined;
    },
    undefined,
    primarySessionRuntimeBaseDir,
    () => {
      const runtime = opts.workspaceRegistry?.primary;
      return runtime
        ? {
            bridge: runtime.bridge,
            sessionRuntimeBaseDir: runtime.sessionRuntimeBaseDir,
            workspaceId: runtime.workspaceId,
          }
        : {
            bridge,
            sessionRuntimeBaseDir: primarySessionRuntimeBaseDir,
          };
    },
  );
  dispatcherRef.current = dispatcher;

  // Phase 4: the primary runtime's mount. Non-primary mounts are added later in
  // this milestone; the HTTP handlers and WS upgrade listener resolve the mount
  // by URL path and delegate to these same helpers.
  //
  // 日本語
  // Phase 4: プライマリランタイムのマウント。プライマリ以外のマウントはこのマイルストーンの後半で追加される。
  // HTTP ハンドラーと WS アップグレードリスナーは URL パスでマウントを解決し、同じヘルパーに処理を委ねる。
  const primaryMount: RuntimeAcpMount = {
    primary: true,
    workspaceCwd: opts.boundWorkspace,
    routeLabel: logSafe(path),
    rateLimitScope: opts.workspaceRegistry?.primary.workspaceId ?? 'primary',
    registry,
    dispatcher,
    workspaceRememberLane: opts.workspaceRememberLane,
    webSockets: new Set(),
    pendingWebSockets: new Set(),
    draining: false,
    ensureChromeDevToolsMcpRegistered,
    removeChromeDevToolsMcpIfUnused,
    clientMcpProviderFactory: opts.clientMcpProviderFactory,
  };

  // DELETE /acp handler, parameterized by the resolved mount so the legacy
  // `/acp` and the Phase 4 `/workspaces/:workspace/acp` share one implementation.
  // DELETE /acp のハンドラー。解決済みのマウントを引数に取るので、従来の `/acp` と Phase 4 の
  // `/workspaces/:workspace/acp` が 1 つの実装を共有できる。
  const handleAcpDelete = (
    mount: RuntimeAcpMount,
    req: Request,
    res: Response,
  ): void => {
    if (rejectIfUnavailable(mount, res)) return;
    const connectionId = headerOf(req, ACP_CONNECTION_HEADER);
    if (!connectionId) {
      res.status(400).json({ error: 'Missing Acp-Connection-Id' });
      return;
    }
    // NOTE: like every other route, DELETE is gated by deployment-level
    // operator authority, not by ownership of this ACP connection. Any
    // authorized caller may therefore tear down any connection (same posture
    // as the REST `DELETE /session/:id`). A per-connection secret would add
    // intra-operator isolation; deferred with the rest of the multi-tenant
    // hardening (design §7).
    //
    // 日本語
    // 注意: 他のすべてのルートと同様、DELETE はこの ACP 接続の所有者かどうかではなく、デプロイ単位の
    // オペレーター権限で制御されている。したがって認可された呼び出し元なら誰でも任意の接続を破棄できる
    // （REST の `DELETE /session/:id` と同じ方針）。接続ごとの秘密値を設ければオペレーター内での隔離が
    // 可能になるが、それはマルチテナント向けの他の強化策とともに先送りしている（設計 §7）。
    const existed = mount.registry.delete(connectionId);
    if (existed) {
      writeStderrLine(
        `qwen serve: ${mount.routeLabel} connection deleted ${connectionId.slice(0, 8)} (remaining=${mount.registry.size})`,
      );
    }
    res.status(202).end();
  };

  // ── POST /acp ──────────────────────────────────────────────────────
  // ── POST /acp（クライアント→デーモンの JSON-RPC 送信） ──
  // 【補足】処理の流れ:
  //   1. Content-Type 検査（415）、バッチ配列の拒否（501）、JSON-RPC として解釈（400）
  //   2. drain 中なら、応答と session/cancel 以外は 503
  //   3. initialize なら接続を作成して 200 で即時応答（Acp-Connection-Id ヘッダー付き）
  //   4. それ以外は接続 ID ヘッダーで接続を特定（400/404）、drain 中の追加検査、レート制限（429）
  //   5. 202 を返してから dispatcher.handle() で非同期に処理。応答は SSE ストリームで届く
  const handleAcpPost = async (
    mount: RuntimeAcpMount,
    req: Request,
    res: Response,
  ): Promise<void> => {
    if (rejectIfDisposed(res)) return;
    // RFD: Content-Type MUST be application/json; otherwise 415.
    // RFD: Content-Type は application/json でなければならない。そうでなければ 415。
    const ct = req.headers['content-type'];
    if (!ct || !ct.startsWith('application/json')) {
      res.status(415).json({ error: 'Content-Type must be application/json' });
      return;
    }
    // RFD: batch JSON-RPC arrays → 501 Not Implemented.
    // RFD: JSON-RPC のバッチ配列 → 501 Not Implemented。
    if (Array.isArray(req.body)) {
      res
        .status(501)
        .json({ error: 'Batch JSON-RPC requests are not supported' });
      return;
    }
    const parsed = parseInbound(req.body);
    if (!parsed.ok) {
      writeStderrLine(
        `qwen serve: ${mount.routeLabel} malformed request from ${req.socket?.remoteAddress}: ${parsed.error.error.message}`,
      );
      res.status(400).json(parsed.error);
      return;
    }
    const message = parsed.message;
    // 【補足】drain 中でも受け付ける候補: 応答（isResponse）と session/cancel。ここでは大まかに通し、
    // 接続特定後に isActiveDrainCorrelation で「この接続のものか」を厳密に確認する。
    const cleanupMessage =
      (isRequest(message) || isNotification(message)) &&
      message.method === 'session/cancel';
    if (mount.draining && !isResponse(message) && !cleanupMessage) {
      res.set('Retry-After', '5');
      res.status(503).json({
        error: 'Workspace runtime is being removed',
        code: 'workspace_draining',
        workspaceCwd: mount.workspaceCwd,
      });
      return;
    }

    // `initialize` mints a connection and replies inline (200 + JSON).
    // `initialize` は接続を新規発行し、その場で応答する（200 + JSON）。
    if (isRequest(message) && message.method === 'initialize') {
      // 【補足】remote-access リスナー（リモートアクセス経由）から来た接続は、切断されても実行中の
      // プロンプトを止めない設定にする（connection-registry.ts の AcpConnection 参照。リモート入口の
      // 資格情報が取り消されたり回線が切れたりしても、実行中のジョブは最後まで走らせる）。
      const conn = mount.registry.create(isLoopbackReq(req));
      if (conn)
        conn.preserveRunningPromptsOnDisconnect =
          listenerIdentityOf(req).kind === 'remote-access';
      if (!conn) {
        // Connection cap reached — shed load rather than grow unbounded.
        // 接続数の上限に達した — 際限なく増やすのではなく負荷を切り捨てる。
        writeStderrLine(
          `qwen serve: ${mount.routeLabel} connection cap reached (max=${mount.registry.connectionCap}), rejecting initialize`,
        );
        res.setHeader('Retry-After', '5');
        res
          .status(503)
          .json(
            rpcError(
              message.id,
              RPC.INTERNAL_ERROR,
              'Too many ACP connections; retry later',
            ),
          );
        return;
      }
      const requestedVersion =
        message.params &&
        typeof message.params === 'object' &&
        !Array.isArray(message.params)
          ? (message.params as Record<string, unknown>)['protocolVersion']
          : undefined;
      res.setHeader('Acp-Connection-Id', conn.connectionId);
      res.status(200).json({
        // success envelope: clients correlate by the request id.
        // 成功応答のエンベロープ: クライアントはリクエスト ID で対応付ける。
        jsonrpc: '2.0',
        id: message.id,
        result: mount.dispatcher.buildInitializeResult(
          conn.connectionId,
          requestedVersion,
        ),
      });
      writeStderrLine(
        `qwen serve: ${mount.routeLabel} connection established ${conn.connectionId.slice(0, 8)} ` +
          `(loopback=${conn.fromLoopback}, active=${mount.registry.size})`,
      );
      return;
    }

    const connHeader = headerOf(req, ACP_CONNECTION_HEADER);
    if (!connHeader) {
      res
        .status(400)
        .json(
          rpcError(
            isRequest(message) ? message.id : null,
            RPC.INVALID_REQUEST,
            'Missing Acp-Connection-Id',
          ),
        );
      return;
    }
    const conn = mount.registry.get(connHeader);
    if (!conn) {
      res
        .status(404)
        .json(
          rpcError(
            isRequest(message) ? message.id : null,
            RPC.INVALID_REQUEST,
            'Unknown Acp-Connection-Id',
          ),
        );
      return;
    }
    if (mount.draining) {
      if (!isActiveDrainCorrelation(mount.registry, conn, message)) {
        res.set('Retry-After', '5');
        res.status(503).json({
          error: 'Workspace runtime is being removed',
          code: 'workspace_draining',
          workspaceCwd: mount.workspaceCwd,
        });
        return;
      }
    }

    // Rate limit ACP HTTP POST (mirrors the WS checkRate path).
    // ACP の HTTP POST にレート制限をかける（WS の checkRate 経路と同じ）。
    // 【補足】キーは送信元 IP（IPv4 射影アドレスの `::ffff:` 接頭辞を除去）＋ワークスペース。
    // 通知と応答には制限をかけない（isRequest のときだけ）。
    if (opts.checkRate && isRequest(message)) {
      const m = message.method;
      if (!WS_EXEMPT_METHODS.has(m)) {
        const tier: RateLimitTier =
          m === 'session/prompt' || m === '_qwen/session/prompt'
            ? 'prompt'
            : WS_READ_METHODS.has(m)
              ? 'read'
              : 'mutation';
        const httpKey = (req.socket?.remoteAddress ?? 'http-unknown').replace(
          /^::ffff:/,
          '',
        );
        if (!opts.checkRate(workspaceRateLimitKey(mount, httpKey), tier)) {
          res.setHeader('Retry-After', '5');
          res.status(429).json({
            error: 'Rate limit exceeded',
            code: 'rate_limit_exceeded',
            tier,
          });
          return;
        }
      }
    }

    // Per RFD: non-initialize POST acks 202; the reply rides an SSE stream.
    // RFD に従い、initialize 以外の POST は 202 で受理だけを返す。応答は SSE ストリームに乗る。
    res.status(202).end();
    // Response already sent — `handle` delivers everything else over SSE, so
    // swallow+log any late rejection rather than let it escape as an
    // unhandled rejection (which could take the daemon down).
    //
    // 日本語
    // HTTP 応答は送信済み — 残りはすべて `handle` が SSE で届けるので、遅れて発生した reject は
    // 未処理の reject（unhandled rejection。デーモンを落としかねない）として漏らさず、握りつぶしてログに残す。
    await mount.dispatcher
      .handle(
        conn,
        message,
        headerOf(req, ACP_SESSION_HEADER),
        isLoopbackReq(req),
      )
      .catch((err: unknown) => {
        writeStderrLine(
          `qwen serve: ${mount.routeLabel} handle error: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
  };

  app.post(path, (req: Request, res: Response) =>
    handleAcpPost(primaryMount, req, res),
  );

  // ── GET /acp (SSE) ─────────────────────────────────────────────────
  // ── GET /acp（SSE: デーモン→クライアントの下りストリーム） ──
  // 【補足】Acp-Session-Id ヘッダーの有無で 2 種類のストリームを開く:
  //   - 無し: 接続単位のストリーム（JSON-RPC 応答、デーモン発リクエストなど）。切断後 CONN_GRACE_MS で回収。
  //   - 有り: セッション単位のストリーム（エージェントの出力イベント）。dispatcher.pumpSessionEvents() で
  //     イベントバスからイベントを汲み出し続ける。Last-Event-ID による再開（リプレイ）に対応。
  const handleAcpGet = (
    mount: RuntimeAcpMount,
    req: Request,
    res: Response,
  ): void => {
    if (rejectIfUnavailable(mount, res)) return;
    // RFD: Accept MUST include text/event-stream; otherwise 406.
    // RFD: Accept は text/event-stream を含まなければならない。そうでなければ 406。
    const accept = req.headers['accept'] ?? '';
    if (!accept.includes('text/event-stream')) {
      res
        .status(406)
        .json({ error: 'Accept header must include text/event-stream' });
      return;
    }
    const connHeader = headerOf(req, ACP_CONNECTION_HEADER);
    if (!connHeader) {
      res.status(400).json({ error: 'Missing Acp-Connection-Id' });
      return;
    }
    const conn = mount.registry.get(connHeader);
    if (!conn) {
      res.status(404).json({ error: 'Unknown Acp-Connection-Id' });
      return;
    }
    const rawSessionId = headerOf(req, ACP_SESSION_HEADER);
    const sessionId = rawSessionId
      ? normalizeSessionIdForLookup(rawSessionId)
      : undefined;

    // Authorization BEFORE resource admission (review R1-3): a foreign
    // session id must keep its terminal 403 even at saturation — a retryable
    // 503 would send the client into an endless back-off against a request
    // that can never succeed, and log a refusal for a request that would
    // have consumed no slot.
    //
    // 日本語
    // リソースの受け入れ判定より「前に」認可を行う（レビュー R1-3）: 他者のセッション ID は、満杯の状況でも
    // 最終的な 403 のままでなければならない — 再試行可能な 503 を返すと、決して成功しないリクエストに対して
    // クライアントを延々とバックオフ再試行させ、しかも枠を消費しないはずのリクエストについて拒否ログを残してしまう。
    if (sessionId && !conn.ownsSession(sessionId)) {
      res.status(403).json({ error: 'Session not owned by this connection' });
      return;
    }

    // Shared stream admission (issue #17554): ACP SSE pins a listener slot
    // exactly like the REST event stream, so it counts against the same
    // aggregate cap and per-listener clamps.
    //
    // 日本語
    // 共有のストリーム受け入れ判定（issue #17554）: ACP の SSE は REST のイベントストリームとまったく同じように
    // リスナーの枠を 1 つ占有するので、同じ全体上限とリスナーごとの制限に計上する。
    // 【補足】checkSseAdmission は拒否時に自分で応答（503 等）を書き込み false を返す（sse-occupancy.ts）。
    if (
      !checkSseAdmission({
        surface: 'acpSse',
        req,
        res,
        caps: opts.sseAdmissionCaps,
      })
    ) {
      return;
    }

    if (!sessionId) {
      // Connection-scoped stream. onClose logs the disconnect so a
      // half-dead connection (conn stream gone, replies silently buffering)
      // leaves an operator breadcrumb.
      //
      // 日本語
      // 接続単位のストリーム。onClose で切断をログに残すので、半死の接続（接続ストリームは無くなり、
      // 応答が黙ってバッファされ続けている）があってもオペレーターが追跡できる手がかりが残る。
      const connId = conn.connectionId;
      const stream = new SseStream(
        res,
        () => {
          writeStderrLine(
            `qwen serve: ${mount.routeLabel} connection stream closed (${connId.slice(0, 8)})`,
          );
          // Grace-period reap: a dead connection otherwise locks its
          // ownedSessions + counts against maxConnections for the full 30-min
          // idle TTL. After the grace window, reap UNLESS a reconnect
          // re-attached the conn stream (clears the timer) OR a session
          // stream is still live (client is active — only the conn stream
          // blipped, don't kill its sessions/prompts) OR a session is itself
          // mid-reconnect within its OWN grace window (`hasRecoverableSession`)
          // — reaping then would 404 the imminent session resume and abort the
          // in-flight prompt before SESSION_GRACE_MS promised.
          //
          // 日本語
          // 猶予期間付きの回収: 死んだ接続は、そうしなければ 30 分のアイドル TTL の間ずっと ownedSessions を
          // 握り、maxConnections の枠を占有してしまう。猶予期間が過ぎたら回収する。ただし次の場合は除く:
          // 再接続で接続ストリームが付け直された（タイマーが解除される）、セッションストリームがまだ生きている
          // （クライアントは活動中で、瞬断したのは接続ストリームだけ — そのセッション／プロンプトを殺さない）、
          // あるいはセッション自体が自分の猶予期間内で再接続中（`hasRecoverableSession`）— このとき回収すると、
          // 間もなく来るセッション再開が 404 になり、SESSION_GRACE_MS が約束するより早く実行中のプロンプトが中断される。
          conn.clearGraceTimer();
          // Reap iff the grace has elapsed and this dead conn stream is still
          // current with nothing live or mid-reconnect. Shared by the grace
          // timer and the post-session-grace re-check (below) so a connection
          // blocked from reaping by a then-recoverable session doesn't linger
          // until the 30-min idle sweep after that session finally tears down.
          //
          // 日本語
          // 猶予が経過し、この死んだ接続ストリームがまだ「現在の」ストリームで、生きているもの・再接続中のものが
          // 何も無い場合に限って回収する。猶予タイマーと、下の「セッション猶予後の再確認」とで共有するので、
          // その時点では回復可能だったセッションに回収を阻まれた接続が、そのセッションが最終的に破棄された後も
          // 30 分のアイドル掃除まで居残ることがない。
          // 【補足】`conn.connStream === stream` の同一性チェックにより、再接続で新しいストリームが付いた後に
          // 古いタイマーが発火しても、新しい接続を誤って回収しない。
          const reapConnIfDead = () => {
            if (
              mount.registry.get(connId) === conn &&
              conn.connStream === stream &&
              conn.connGraceExpired &&
              !conn.hasLiveSessionStream() &&
              !conn.hasRecoverableSession()
            ) {
              writeStderrLine(
                `qwen serve: ${mount.routeLabel} reaping connection ${connId.slice(0, 8)} (conn stream gone, no live session stream)`,
              );
              mount.registry.delete(connId);
            }
          };
          conn.connGraceTimer = setTimeout(() => {
            conn.connGraceExpired = true;
            reapConnIfDead();
          }, CONN_GRACE_MS);
          conn.connGraceTimer.unref?.();
          // When a session's reclaim grace expires it may have been the last
          // thing blocking this reap; re-evaluate then too.
          // セッションの再取得猶予が切れたとき、それがこの回収を阻んでいた最後の要因だった可能性があるので、
          // そのときにも再評価する。
          conn.onSessionGraceExpired = reapConnIfDead;
        },
        () => conn.touch(),
      );
      // 【補足】countSseStream で占有数を計上し（res の close で自動解放される）、ヘッダーを送ってから
      // 接続に登録する。attachConnStream は溜まっていたバッファの吐き出しと猶予タイマーの解除も行う。
      countSseStream('acpSse', req, res);
      stream.open();
      conn.attachConnStream(stream);
      return;
    }

    // Session-scoped stream — ownership was verified above the admission
    // gate (created via session/new or attached via session/load|resume).
    // Stops one connection eavesdropping on another's session event stream.
    //
    // 日本語
    // セッション単位のストリーム — 所有権は受け入れ判定の前で確認済み（session/new で作成したか、
    // session/load|resume で結び付けたもの）。ある接続が他の接続のセッションのイベントを盗み見るのを防ぐ。

    // Fresh controller per stream so a reconnect gets a live (non-aborted)
    // signal; `attachSessionStream` installs it and tears down any prior
    // stream/subscription. onClose aborts THIS stream's controller — a
    // stale stream closing can't cancel a newer subscription.
    //
    // 日本語
    // ストリームごとに新しいコントローラーを作るので、再接続では生きた（中断されていない）シグナルが得られる。
    // `attachSessionStream` がそれを設定し、以前のストリーム／購読を破棄する。onClose は「この」ストリームの
    // コントローラーだけを中断する — 古いストリームが閉じても新しい購読をキャンセルできない。
    // 【補足】AbortController は中断シグナル（AbortSignal）を発行する標準 API。signal を pumpSessionEvents に
    // 渡し、abort() するとイベントの汲み出しループが終了する（Java の Future.cancel / 割り込みフラグに近い）。
    const ac = new AbortController();
    const stream = new SseStream(
      res,
      () => {
        // Transport-level close (tab close / network drop / proxy idle-close):
        // stop THIS stream's event pump only. The prompt + ownership are NOT
        // torn down here — `detachSessionStream` (below) keeps them across a
        // grace window so a reconnect can resume (§1.8). Only an expired grace,
        // an explicit `session/close`, or connection teardown aborts the prompt.
        //
        // 日本語
        // トランスポートレベルの切断（タブを閉じた／ネットワーク断／プロキシのアイドル切断）: 「この」ストリームの
        // イベント汲み出しだけを止める。プロンプトと所有権はここでは破棄しない — 下の `detachSessionStream` が
        // 猶予期間の間それらを保持し、再接続で再開できるようにする（§1.8）。プロンプトを中断するのは、
        // 猶予の期限切れ、明示的な `session/close`、接続の破棄のいずれかだけ。
        ac.abort();
      },
      () => conn.touch(),
    );
    // Resume cursor: an EventSource/SSE client auto-resends the last `id:` it
    // saw as `Last-Event-ID` on reconnect. Drives the EventBus ring replay so
    // content frames produced during a mid-turn proxy gap are recovered (§1.8).
    //
    // 日本語
    // 再開カーソル: EventSource/SSE クライアントは、再接続時に最後に受け取った `id:` を自動的に
    // `Last-Event-ID` として送り直す。これが EventBus のリングバッファからのリプレイを駆動し、ターンの途中で
    // プロキシが切れていた間に生成された内容フレームを取り戻せる（§1.8）。
    const lastEventId = parseLastEventId(
      headerOf(req, 'last-event-id'),
      '/acp ',
    );
    // Epoch token paired with the resume cursor (DAEMON-001). Invalid values
    // degrade to "not provided" so the bus falls back to the numeric
    // stale-cursor heuristic.
    //
    // 日本語
    // 再開カーソルと対になるエポック（世代）トークン（DAEMON-001）。不正な値は「指定なし」に格下げされ、
    // バスは数値ベースの「古いカーソル」判定のヒューリスティックにフォールバックする。
    // 【補足】エポックはイベントバスが作り直される（デーモン再起動など）たびに変わる値。カーソル（イベント ID）
    // だけだと、別世代のバスの ID と取り違える恐れがあるため、エポックで同じ世代かを確かめる。
    const eventEpoch = parseEventEpochHeader(
      headerOf(req, 'x-qwen-event-epoch'),
      '/acp ',
    );
    // Advertise the current bus epoch BEFORE `stream.open()` flushes headers
    // so every subscription (including the first, cursor-less one) learns the
    // epoch to pair with its resume cursor on later reconnects.
    //
    // 日本語
    // `stream.open()` がヘッダーを送り出す「前に」現在のバスのエポックを通知しておく。こうすると、
    // すべての購読（カーソル無しの最初の購読も含む）が、後の再接続で再開カーソルと組にすべきエポックを知ることができる。
    const busEpoch = mount.dispatcher.getSessionEventEpoch(sessionId);
    if (busEpoch !== undefined) {
      res.setHeader('X-Qwen-Event-Epoch', busEpoch);
    }
    // Open (write SSE headers + `retry:`) BEFORE attaching, so the protocol
    // handshake precedes any buffered frames the attach flushes.
    // 結び付け（attach）の「前に」開く（SSE ヘッダーと `retry:` を書き込む）ので、attach が吐き出す
    // バッファ済みフレームより先にプロトコルのハンドシェイクが送られる。
    countSseStream('acpSse', req, res);
    stream.open();
    // Pass the resume cursor INTO attach: when resuming, attach skips flushing
    // id-bearing buffered frames because the ring replay below redelivers every
    // bus event after `lastEventId` exactly once — including any frame lost
    // in-flight to the dead socket (whose id sits below the buffer's ids but
    // above the client's cursor). Advancing the cursor past the buffer instead
    // would silently drop that frame; flushing AND replaying would double-send.
    // Id-less JSON-RPC replies are still flushed (they aren't ring events).
    //
    // 日本語
    // 再開カーソルを attach に「渡す」: 再開時、attach は id 付きのバッファ済みフレームを吐き出さない。
    // 下のリングリプレイが `lastEventId` より後のすべてのバスイベントをちょうど 1 回ずつ再送するからである
    // — 死んだソケットへ送信途中で失われたフレーム（その id はバッファ内の id より小さいが、クライアントの
    // カーソルより大きい）も含めて。代わりにカーソルをバッファの先まで進めると、そのフレームが黙って
    // 欠落する。吐き出しとリプレイの両方を行うと二重送信になる。id の無い JSON-RPC 応答は
    // （リングのイベントではないので）引き続き吐き出される。
    conn.attachSessionStream(sessionId, stream, ac, lastEventId);
    // When the pump settles, branch on WHY:
    //  • the transport closed the stream (proxy idle-close / tab close) →
    //    DETACH with a grace window: keep ownership + the in-flight prompt so a
    //    reconnect resumes (§1.8); full teardown only if no reconnect arrives.
    //  • the pump ended while the stream is still open (subprocess done /
    //    iterator error) → the stream is a zombie; full close now.
    // Both are identity-guarded so a stale stream can't act on a newer one.
    // INVARIANT (cross-file, mirrors the CONTRACT comment in
    // `connection-registry.ts` `attachSessionStream`): the identity checks below
    // (`conn.sessions.get(sessionId)?.stream === stream`) are load-bearing and
    // depend on `attachSessionStream` installing the NEW stream BEFORE the old
    // one's pump settles here. If a refactor closed the old stream first, this
    // settling pump would see `stream !== current` and fall into the "superseded"
    // no-op while the reclaim is mid-flight — skipping detach-with-grace and
    // aborting the prompt instead of keeping it alive for reconnect. The
    // identity guard, not a flag, is what keeps a stale close from tearing down a
    // fresh reclaim. Covered by connection-registry.test.ts "detachSessionStream
    // is a no-op for a stale stream after reclaim (identity guard)".
    //
    // 日本語
    // 汲み出し（pump）が終わったら、その「理由」で分岐する:
    //  • トランスポートがストリームを閉じた（プロキシのアイドル切断／タブを閉じた）→ 猶予期間付きで
    //    切り離す（DETACH）: 所有権と実行中のプロンプトを保持し、再接続で再開できるようにする（§1.8）。
    //    再接続が来なかった場合にだけ完全に破棄する。
    //  • ストリームが開いたまま汲み出しが終わった（サブプロセス終了／イテレーターのエラー）→ そのストリームは
    //    ゾンビなので、今すぐ完全に閉じる。
    // どちらも同一性チェックで守られており、古いストリームが新しいストリームに作用することはない。
    // 不変条件（ファイルをまたぐもの。`connection-registry.ts` の `attachSessionStream` にある CONTRACT
    // コメントと対応）: 下の同一性チェック（`conn.sessions.get(sessionId)?.stream === stream`）は必須の
    // 仕組みであり、`attachSessionStream` が古いストリームの汲み出しがここで終わる「前に」新しいストリームを
    // 設定することに依存している。リファクタリングで古いストリームを先に閉じるように変えると、ここで終わった
    // 汲み出しは `stream !== current` を見て「置き換え済み」の何もしない分岐に入り、再取得の途中で
    // 猶予付き切り離しを飛ばして、再接続のために生かしておくべきプロンプトを中断してしまう。
    // 古い close が新しい再取得を壊さないようにしているのはフラグではなく同一性チェックである。
    // connection-registry.test.ts の "detachSessionStream is a no-op for a stale stream after reclaim
    // (identity guard)" で検証されている。
    const onPumpSettled = () => {
      if (stream.isClosed) {
        // Transport-closed → detach-with-grace. detachSessionStream logs the
        // detach breadcrumb itself (with the grace window).
        // トランスポートが閉じた → 猶予付きで切り離す。切り離しのログは detachSessionStream 自身が
        // （猶予時間とともに）出力する。
        conn.detachSessionStream(sessionId, stream, SESSION_GRACE_MS);
      } else if (conn.sessions.get(sessionId)?.stream === stream) {
        // Pump ended while the stream is still open (subprocess done / iterator
        // error) → the stream is a zombie; full close now. Logged so the
        // operator trail can tell this apart from a transport-close detach.
        // ストリームが開いたまま汲み出しが終わった（サブプロセス終了／イテレーターのエラー）→ ゾンビなので
        // 今すぐ完全に閉じる。トランスポート切断による切り離しと区別できるようログに残す。
        writeStderrLine(
          `qwen serve: ${mount.routeLabel} session stream pump ended while open ` +
            `(${logSafe(sessionId)}) — closing`,
        );
        conn.closeSessionStream(sessionId);
      } else {
        // Guard mismatch: a stale stream's pump settled after a newer reclaim
        // already took over. No-op, but log it so the trail isn't silent.
        // チェック不一致: 新しい再取得が既に引き継いだ後で、古いストリームの汲み出しが終わった。
        // 何もしないが、記録が途切れないようログは残す。
        writeStderrLine(
          `qwen serve: ${mount.routeLabel} session stream pump settled for a superseded ` +
            `stream (${logSafe(sessionId)}) — no-op`,
        );
      }
    };
    // 【補足】セッションイベントの汲み出しを開始する（await しない）。pumpSessionEvents は ac.signal が
    // abort されるか、イベント源が終わるまで解決しない長寿命の Promise。成功・失敗どちらでも onPumpSettled へ。
    void mount.dispatcher
      .pumpSessionEvents(conn, sessionId, ac.signal, lastEventId, eventEpoch)
      .then(onPumpSettled, (err: unknown) => {
        writeStderrLine(
          `qwen serve: ${mount.routeLabel} event pump error (${logSafe(sessionId)}, lastEventId=${
            lastEventId ?? 'none'
          }): ${logSafe(err instanceof Error ? err.message : String(err))}`,
        );
        onPumpSettled();
      });
  };

  app.get(path, (req: Request, res: Response) => {
    handleAcpGet(primaryMount, req, res);
  });

  // ── DELETE /acp ────────────────────────────────────────────────────
  // ── DELETE /acp（接続の破棄） ──
  app.delete(path, (req: Request, res: Response) => {
    handleAcpDelete(primaryMount, req, res);
  });

  // ── Phase 4: workspace-qualified ACP (/workspaces/:workspace/acp) ────
  // One dispatcher + connection registry per non-primary runtime, bound to that
  // runtime's bridge / workspace / fsFactory / remember-lane. CDP-bridge
  // runtime-MCP and reverse client-MCP stay primary-only in this milestone;
  // per-runtime device-flow lands in a later milestone.
  //
  // 日本語
  // ── Phase 4: ワークスペース指定付き ACP（/workspaces/:workspace/acp） ──
  // プライマリ以外のランタイムごとに、ディスパッチャー + 接続レジストリを 1 組ずつ用意し、そのランタイムの
  // ブリッジ／ワークスペース／fsFactory／remember レーンに結び付ける。CDP ブリッジのランタイム MCP と
  // 逆方向クライアント MCP は、このマイルストーンではプライマリ専用のまま。ランタイムごとのデバイスフローは
  // 後のマイルストーンで入る。
  // 【注意: 実装との差異】逆方向クライアント MCP については、下の createSecondaryAcpMount 内で
  // セカンダリにも clientMcpProviderFactory が結線されており（「Reverse client-MCP over WS is per-runtime」の
  // コメント参照）、「プライマリ専用」という記述は現状と合っていない。なおデバイスフローは、ランタイムごとの
  // レジストリこそ未実装だが、デーモン共通のレジストリを共有する形でセカンダリにも渡されている（下のコメント参照）。
  const createSecondaryAcpMount = (rt: WorkspaceRuntime): RuntimeAcpMount => {
    const secondaryDispatcherRef: { current?: AcpDispatcher } = {};
    const secondaryRegistry = new ConnectionRegistry(
      (req, clientId) => {
        if (!secondaryDispatcherRef.current) return false;
        return secondaryDispatcherRef.current.cancelAbandonedPermission(
          req,
          clientId,
        );
      },
      (sessionId, clientId) => {
        void rt.bridge
          .detachClient(sessionId, clientId)
          .catch((err: unknown) => {
            writeStderrLine(
              `qwen serve: /workspaces/${rt.workspaceId}/acp detachClient(${sessionId}) failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          });
      },
      opts.maxConnections,
      undefined,
      preAttachBudget,
    );
    const workspaceRememberLane = new WorkspaceRememberTaskLane(
      rt.bridge,
      rt.workspaceCwd,
    );
    // 【補足】世代ガード（generation guard）: ワークスペースが再構成されると新しい「世代」のランタイムが作られる。
    // 古い世代への操作を assertOpen() で拒否するため、レジストリに登録中の世代がこのランタイムならその guard を、
    // そうでなければランタイム自身が持つ guard を使う。
    const registeredGeneration = opts.workspaceRegistry?.getEntryByWorkspaceId(
      rt.workspaceId,
    )?.current;
    const generationGuard =
      registeredGeneration?.runtime === rt
        ? registeredGeneration.guard
        : rt.generationGuard;
    const secondaryDispatcher = new AcpDispatcher(
      rt.bridge,
      rt.workspaceCwd,
      () => runtimeEffectiveEnv(rt, daemonEnv),
      rt.workspaceService,
      workspaceRememberLane,
      requestedSessionIdAdmission,
      rt.routeFileSystemFactory,
      // Phase 4: secondary mounts share the daemon-global device-flow registry
      // (single instance per daemon; OAuth credentials are global state). The
      // registry's event sink fans out to each trusted bridge, so a secondary
      // ACP client's device_flow calls resolve against a real registry and its
      // events reach that workspace's bridge -- without a per-runtime registry.
      //
      // 日本語
      // Phase 4: セカンダリのマウントはデーモン共通のデバイスフローレジストリを共有する（デーモンに 1 つだけ。
      // OAuth の資格情報はグローバルな状態）。レジストリのイベント送出先は信頼済みの各ブリッジへ分配されるので、
      // セカンダリの ACP クライアントの device_flow 呼び出しは実在のレジストリに対して解決され、そのイベントは
      // そのワークスペースのブリッジへ届く — ランタイムごとのレジストリを持たずに済む。
      opts.deviceFlowRegistry,
      opts.sessionShellCommandEnabled === true,
      secondaryRegistry,
      archiveCoordinator,
      () => rt.trusted,
      () => (generationGuard ? () => generationGuard.assertOpen() : undefined),
      rt.provenance === 'live-conversation'
        ? opts.liveSessionIsolation
        : undefined,
      rt.sessionRuntimeBaseDir,
      () => ({
        bridge: rt.bridge,
        sessionRuntimeBaseDir: rt.sessionRuntimeBaseDir,
        workspaceId: rt.workspaceId,
      }),
      rt.provenance === 'live-conversation'
        ? opts.standaloneSessionService
        : undefined,
    );
    secondaryDispatcherRef.current = secondaryDispatcher;
    return {
      primary: false,
      workspaceCwd: rt.workspaceCwd,
      routeLabel: `/workspaces/${logSafe(rt.workspaceId)}/acp`,
      rateLimitScope: rt.workspaceId,
      registry: secondaryRegistry,
      dispatcher: secondaryDispatcher,
      workspaceRememberLane,
      webSockets: new Set(),
      pendingWebSockets: new Set(),
      draining: false,
      ensureChromeDevToolsMcpRegistered: () => {},
      removeChromeDevToolsMcpIfUnused: () => {},
      // Reverse client-MCP over WS is per-runtime: a connection on this
      // workspace's ACP registers client-hosted MCP servers in this runtime's
      // sender registry + bridge only. Only wired when the reverse channel is
      // enabled (mirrors the primary mount).
      //
      // 日本語
      // WS 経由の逆方向クライアント MCP はランタイム単位: このワークスペースの ACP 上の接続は、
      // クライアントホストの MCP サーバーをこのランタイムの送信者レジストリ + ブリッジにだけ登録する。
      // 逆方向チャネルが有効なときだけ結線する（プライマリのマウントと同じ）。
      clientMcpProviderFactory:
        opts.clientMcpOverWs === true
          ? (connectionId: string) =>
              createClientMcpServerProvider(
                rt.clientMcpSenderRegistry,
                rt.bridge,
                connectionId,
              )
          : undefined,
    };
  };

  // 【補足】セカンダリマウントの表（キーはワークスペース ID）と、drain 中のワークスペース ID の集合。
  // drainingWorkspaceIds を別に持つのは、drain 開始後に遅れて作られたマウントにも draining を引き継ぐため
  // （getOrCreateSecondaryMount 参照）。
  const secondaryMounts = new Map<string, RuntimeAcpMount>();
  const drainingWorkspaceIds = new Set<string>();
  const primaryWorkspaceId = opts.workspaceRegistry?.primaryEntry.workspaceId;
  const mountForWorkspace = (
    workspaceId: string,
  ): RuntimeAcpMount | undefined =>
    workspaceId === primaryWorkspaceId
      ? primaryMount
      : secondaryMounts.get(workspaceId);
  // 【補足】信頼済み・非プライマリ・内部用でないランタイムについて、セカンダリマウントを取得（無ければ作成）する。
  // 条件を満たさなければ undefined。
  const getOrCreateSecondaryMount = (
    rt: WorkspaceRuntime,
  ): RuntimeAcpMount | undefined => {
    if (rt.primary || !rt.trusted || isInternalWorkspaceRuntime(rt)) {
      return undefined;
    }
    const existing = secondaryMounts.get(rt.workspaceId);
    if (existing) return existing;
    const mount = createSecondaryAcpMount(rt);
    if (drainingWorkspaceIds.has(rt.workspaceId)) {
      mount.draining = true;
      mount.workspaceRememberLane.beginDrain();
    }
    secondaryMounts.set(rt.workspaceId, mount);
    return mount;
  };
  for (const rt of opts.workspaceRegistry?.list() ?? []) {
    // Only trusted non-primary runtimes get a mount: untrusted workspaces are
    // rejected (403) before any mount lookup on both the HTTP and WS paths, so
    // allocating a dispatcher/registry/remember-lane for them is pure waste and
    // would pollute the aggregate snapshot with always-zero entries.
    //
    // 日本語
    // マウントを持つのは信頼済みの非プライマリランタイムだけ: 未信頼のワークスペースは HTTP・WS どちらの経路でも
    // マウント検索の前に（403 で）拒否されるので、そのためにディスパッチャー／レジストリ／remember レーンを
    // 確保するのは純粋な無駄であり、集計スナップショットを常にゼロのエントリで汚してしまう。
    if (!rt.primary && rt.trusted) {
      getOrCreateSecondaryMount(rt);
    }
  }

  // Resolve the mount for a `/workspaces/:workspace/acp` request. Unknown
  // selectors 400 via the shared resolver; untrusted non-primary workspaces are
  // rejected here (no ACP child is spawned). Read/teardown refinement for
  // untrusted workspaces is deferred to a later milestone.
  //
  // 日本語
  // `/workspaces/:workspace/acp` リクエストのマウントを解決する。未知のセレクターは共有のリゾルバーで 400 になり、
  // 未信頼の非プライマリワークスペースはここで拒否される（ACP の子プロセスは起動されない）。未信頼
  // ワークスペースに対する読み取り／破棄の扱いの改善は、後のマイルストーンに先送りしている。
  // 【補足】解決に失敗したときは、この関数が応答（400/403/503 等）を書き込んで null を返す。
  // ワークスペースの状態が active か draining のときだけ通す（draining はマウント側で 503 か後始末だけ許可）。
  const resolvePluralMount = (
    req: Request,
    res: Response,
  ): RuntimeAcpMount | null => {
    const workspaceRegistry = opts.workspaceRegistry;
    if (!workspaceRegistry) {
      res.status(400).json({
        error: 'Workspace-qualified ACP is not enabled on this daemon',
        code: 'workspace_mismatch',
      });
      return null;
    }
    const entry = resolveWorkspaceEntryFromParam(workspaceRegistry, req, res);
    if (!entry) return null;
    const rt = entry.current?.runtime;
    if (!rt || (entry.state !== 'active' && entry.state !== 'draining')) {
      sendWorkspaceRuntimeUnavailable(res, entry);
      return null;
    }
    if (!rt.primary && !rt.trusted) {
      res.status(403).json({
        error: `Workspace "${rt.workspaceCwd}" is not trusted.`,
        code: 'untrusted_workspace',
        workspaceCwd: rt.workspaceCwd,
        workspaceId: rt.workspaceId,
      });
      return null;
    }
    if (rt.primary) return primaryMount;
    const mount = getOrCreateSecondaryMount(rt);
    if (!mount) {
      res.status(400).json({
        error: `Workspace "${rt.workspaceCwd}" has no registered ACP mount`,
        code: 'workspace_mismatch',
        workspaceCwd: rt.workspaceCwd,
        workspaceId: rt.workspaceId,
      });
      return null;
    }
    return mount;
  };

  // 【補足】ワークスペースレジストリが渡されたときだけ `/workspaces/:workspace/acp` の HTTP ルートを登録する。
  // `:workspace` は Express のパスパラメーター（ワークスペース ID か、エンコードした絶対パス）。
  const workspaceQualifiedAcpEnabled = opts.workspaceRegistry !== undefined;
  const pluralAcpPath = '/workspaces/:workspace/acp';
  if (workspaceQualifiedAcpEnabled) {
    app.post(pluralAcpPath, (req: Request, res: Response) => {
      const mount = resolvePluralMount(req, res);
      if (!mount) return;
      return handleAcpPost(mount, req, res);
    });
    app.get(pluralAcpPath, (req: Request, res: Response) => {
      const mount = resolvePluralMount(req, res);
      if (!mount) return;
      handleAcpGet(mount, req, res);
    });
    app.delete(pluralAcpPath, (req: Request, res: Response) => {
      const mount = resolvePluralMount(req, res);
      if (!mount) return;
      handleAcpDelete(mount, req, res);
    });
  }

  // ── WebSocket upgrade (ACP RFD) ────────────────────────────────────
  // ── WebSocket アップグレード（ACP RFD） ──
  // 【補足】HTTP サーバーの 'upgrade' イベント（クライアントが `Upgrade: websocket` を送ったとき）を
  // 自前で処理する。WS は Express のミドルウェア（認証・ホスト検査など）を通らないため、ここで同等の検査を
  // 自分で行う。upgradeListener の処理順:
  //   1. パスの分類（生のパスで判定。未知のパスは即 destroy）
  //   2. Host ヘッダー許可リスト（DNS リバインディング対策）
  //   3. Origin 検査（CSWSH 対策）
  //   4. Java 管理ターミナルなら転送して終了
  //   5. ベアラー認証（トークン未設定ならループバックのみ許可）
  //   6. `/cdp` → CDP トンネルへ、`/workspaces/:ws/voice/stream` → 音声へ
  //   7. ACP: マウント解決、drain 検査、ストリーム受け入れ判定 → handleUpgrade で WS を確立
  //   8. 確立後は最初のメッセージで initialize を要求し、以後のメッセージを直列キューで処理する
  // 拒否時は生ソケットに HTTP ステータス行を直接書いてから destroy する（まだ WS になっていないため）。
  let wss: WebSocketServer | undefined;
  let upgradeListener:
    | ((req: IncomingMessage, socket: Duplex, head: Buffer) => void)
    | undefined;
  // A Set, not a single server: while Local Control is on, the same app is
  // served by both the primary listener and the LAN listener, and each needs
  // its own `'upgrade'` registration. The `ExtraWsRoute` invariant is
  // unchanged — still exactly ONE listener per server, and still this one.
  //
  // 日本語
  // 単一のサーバーではなく Set にしている: Local Control が有効な間は、同じアプリがプライマリのリスナーと
  // LAN のリスナーの両方から提供され、それぞれに `'upgrade'` の登録が必要になる。`ExtraWsRoute` の
  // 不変条件は変わらない — サーバーごとにリスナーはちょうど 1 つで、それはこのリスナーである。
  const upgradeServers = new Set<import('node:http').Server>();
  const managedTerminalSockets = new Set<Duplex>();
  const upgradeCredentials =
    opts.credentials ?? singleTokenCredentials(opts.token);

  // 【補足】attachServer() から呼ばれ、HTTP サーバーに 'upgrade' リスナーを取り付ける。
  // 初回だけ WebSocketServer と upgradeListener を作り、2 台目以降のサーバー（LAN リスナー）には
  // 同じリスナーを登録するだけにする。
  function setupWebSocket(httpServer: import('node:http').Server): void {
    if (disposed || upgradeServers.has(httpServer)) return;
    if (wss) {
      // The `WebSocketServer` is `noServer: true` and therefore server-
      // agnostic, so a second listener reuses it rather than building a
      // parallel one — which would give the LAN its own client set, its own
      // `maxPayload`, and its own shutdown path to get wrong.
      //
      // 日本語
      // `WebSocketServer` は `noServer: true` なので特定のサーバーに依存しない。そのため 2 つ目のリスナーは
      // 並行して別のものを作らずにこれを再利用する — 別に作ると、LAN 側が独自のクライアント集合、独自の
      // `maxPayload`、独自のシャットダウン経路を持つことになり、どれかを誤りやすくなる。
      upgradeServers.add(httpServer);
      httpServer.on('upgrade', upgradeListener!);
      return;
    }
    wss = new WebSocketServer({
      noServer: true,
      maxPayload: 10 * 1024 * 1024,
      // Browsers authenticate the upgrade by offering the bearer token as a
      // `qwen-bearer.*` subprotocol (see extractUpgradeBearer). Never echo that
      // secret-bearing value back in the handshake response — select the first
      // non-secret subprotocol instead. The web-shell offers a non-secret
      // marker (`qwen-ws`) alongside the bearer one precisely so there is always
      // a safe value to select: selecting none would make strict WS clients
      // (e.g. the `ws` library) reject the handshake with "Server sent no
      // subprotocol". ACP clients offer no subprotocol, so this is a no-op for
      // them.
      //
      // 日本語
      // ブラウザはベアラートークンを `qwen-bearer.*` サブプロトコルとして提示してアップグレードを認証する
      // （extractUpgradeBearer を参照）。秘密を含むその値を、ハンドシェイクの応答で決してそのまま返さない —
      // 代わりに秘密を含まない最初のサブプロトコルを選ぶ。Web Shell は、選べる安全な値が必ずあるように、
      // ベアラーのものと並べて秘密を含まない目印（`qwen-ws`）を提示している: 何も選ばないと、厳格な WS
      // クライアント（例: `ws` ライブラリ）が「Server sent no subprotocol」としてハンドシェイクを拒否するため。
      // ACP クライアントはサブプロトコルを提示しないので、彼らにとっては何の影響もない。
      // 【補足】maxPayload は受信フレームの最大サイズ（10 MiB）。noServer: true は「自分で listen せず、
      // handleUpgrade() で外から渡されたソケットだけを扱う」モード。
      handleProtocols: (protocols) => {
        for (const proto of protocols) {
          if (!proto.startsWith(WS_BEARER_SUBPROTOCOL_PREFIX)) return proto;
        }
        return false;
      },
    });
    upgradeServers.add(httpServer);

    upgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (disposed) {
        socket.destroy();
        return;
      }
      const rawAddr =
        (socket as unknown as { remoteAddress?: string }).remoteAddress ??
        'ws-unknown';
      const localPort = (socket as { localPort?: number }).localPort;
      const logReject = (reason: string) => {
        writeStderrLine(
          `qwen serve: WebSocket upgrade rejected (${reason}) from ${rawAddr}`,
        );
      };
      // `/cdp` is the Plan C CDP-tunnel endpoint (issue #5626): a loopback
      // puppeteer client connects to drive a real tab. It reuses the SAME
      // loopback / host-allowlist / auth / CSRF checks below, then upgrades into
      // the CDP glue instead of the ACP handshake. Off unless opted in.
      // Phase 4 security: classify the upgrade path from the RAW request-target
      // rather than `url.pathname`. WHATWG URL normalizes dot-segments, so
      // `/workspaces/%2e%2e/acp` would collapse to `/acp` and silently bind to
      // the primary mount. `rawRequestPathname` keeps it un-normalized and
      // `pluralWorkspaceRawSelector` rejects traversal / backslash / empty
      // selectors for both ACP and Voice workspace-qualified routes.
      //
      // 日本語
      // `/cdp` は Plan C の CDP トンネル用エンドポイント（issue #5626）: ループバックの puppeteer クライアントが
      // 接続して実際のタブを操作する。下にある「同じ」ループバック／ホスト許可リスト／認証／CSRF の検査を再利用し、
      // その後 ACP のハンドシェイクではなく CDP の接続処理へアップグレードする。オプトインしない限り無効。
      // Phase 4 のセキュリティ: アップグレードのパスは `url.pathname` ではなく生のリクエストターゲットから分類する。
      // WHATWG URL はドットセグメントを正規化するので、`/workspaces/%2e%2e/acp` が `/acp` に畳み込まれ、
      // 黙ってプライマリのマウントに結び付いてしまう。`rawRequestPathname` は正規化せずに保ち、
      // `pluralWorkspaceRawSelector` は ACP と音声の両方のワークスペース指定付きルートについて、
      // トラバーサル／バックスラッシュ／空のセレクターを拒否する。
      const rawPath = rawRequestPathname(req.url);
      const isCdpPath =
        opts.cdpTunnelOverWs === true &&
        opts.cdpTunnelRegistry !== undefined &&
        rawPath === CDP_PATH;
      const managedTerminalUpgrade = opts.managedTerminalUpgrade?.matches(
        rawPath,
      )
        ? opts.managedTerminalUpgrade
        : undefined;
      const extraRoute = opts.extraWsRoutes?.find(
        (route) => route.path === rawPath,
      );
      const pluralRawSelector = workspaceQualifiedAcpEnabled
        ? pluralWorkspaceRawSelector(rawPath, PLURAL_ACP_WS_SUFFIX)
        : null;
      const isPluralAcpShape = pluralRawSelector !== null;
      const pluralVoiceRawSelector = opts.workspaceVoiceConnection
        ? pluralWorkspaceRawSelector(rawPath, PLURAL_VOICE_WS_SUFFIX)
        : null;
      const isPluralVoiceShape = pluralVoiceRawSelector !== null;
      if (
        rawPath !== path &&
        !isCdpPath &&
        !managedTerminalUpgrade &&
        !extraRoute &&
        !isPluralAcpShape &&
        !isPluralVoiceShape
      ) {
        logReject(`unknown-path ${logSafe(rawPath)}`);
        socket.destroy();
        return;
      }

      // 【補足】upgradeListenerIdentity は「どのリスナー（待ち受けソケット）経由で来たか」:
      //   'primary'（通常の qwen serve のポート）、'local-control'（LAN ペアリング用リスナー）、
      //   'remote-access'（リモートアクセス用リスナー）など。リスナーごとに許可するホスト・オリジン・
      //   資格情報が異なる（local-control/listener-identity.ts 参照）。
      // authenticatedRemoteBind は「プライマリがループバック以外（例: 0.0.0.0）にバインドされ、かつ
      // 認証が必須」の状態。この場合は Host 検査を緩め、代わりに同一オリジンとベアラー認証で守る。
      const fromLoopback = isLoopbackSocket(socket);
      const upgradeListenerIdentity = listenerIdentityOfSocket(socket);
      const host = (req.headers['host'] ?? '').toLowerCase();
      const authenticatedRemoteBind =
        upgradeListenerIdentity.kind === 'primary' &&
        opts.hostname !== undefined &&
        !isLoopbackBind(canonicalHost(opts.hostname)) &&
        !upgradeCredentials.isOpen(upgradeListenerIdentity);

      // Host allowlist: mirror REST surface's hostAllowlist middleware
      // (auth.ts:196). Prevents DNS-rebinding attacks where a malicious
      // domain resolves to 127.0.0.1 and the browser sends the
      // attacker's Host header. Match the full host:port string like
      // the REST middleware does; extract port from the socket.
      //
      // 日本語
      // ホスト許可リスト: REST 側の hostAllowlist ミドルウェア（auth.ts:196）と同じ。悪意あるドメインが
      // 127.0.0.1 に名前解決され、ブラウザが攻撃者の Host ヘッダーを送ってくる DNS リバインディング攻撃を防ぐ。
      // REST のミドルウェアと同様に host:port の文字列全体で照合し、ポートはソケットから取り出す。
      // 【補足】プライマリ以外のリスナーは、そのリスナー固有の authority（host:port）か、ブラウザのオリジンの
      // ホストと一致する場合だけ許可する。プライマリはループバック接続のときだけ下の許可リストで検査する
      // （ただし authenticatedRemoteBind の場合は、Java 管理ターミナル以外この検査を省く）。
      if (upgradeListenerIdentity.kind !== 'primary') {
        const authority = upgradeListenerIdentity.authority;
        const browserHost =
          upgradeListenerIdentity.origin === undefined
            ? undefined
            : new URL(upgradeListenerIdentity.origin).host.toLowerCase();
        if (
          authority === undefined ||
          (host !== authority && host !== browserHost)
        ) {
          logReject(`host-not-allowed ${host || '(missing)'}`);
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
      } else if (
        // Java terminal tickets must not inherit an authenticated bind's
        // relaxed Host check.
        // Java のターミナルチケットは、認証付きバインドの緩い Host 検査を引き継いではならない。
        fromLoopback &&
        (managedTerminalUpgrade !== undefined || !authenticatedRemoteBind)
      ) {
        const allowed = new Set([
          `localhost:${localPort}`,
          `127.0.0.1:${localPort}`,
          `[::1]:${localPort}`,
          `host.docker.internal:${localPort}`,
        ]);
        if (opts.hostname && isLoopbackBind(opts.hostname)) {
          allowed.add(`${formatHostForAuthority(opts.hostname)}:${localPort}`);
        }
        // RFC 7230 §5.4: browsers omit the port suffix when it matches the
        // scheme default (http→80, https→443). On TLS/port 443 the browser
        // sends `Host: localhost`, which won't match `localhost:443` and
        // every WS upgrade is rejected. Mirror the REST host allowlist
        // (auth.ts) and accept the port-less forms on default ports.
        //
        // 日本語
        // RFC 7230 §5.4: ポートがスキームの既定値（http→80、https→443）と一致する場合、ブラウザは
        // ポート部分を省略する。TLS/443 番ポートではブラウザが `Host: localhost` を送るので
        // `localhost:443` と一致せず、すべての WS アップグレードが拒否されてしまう。REST のホスト許可リスト
        // （auth.ts）と同様に、既定ポートではポート無しの形も受け入れる。
        if (localPort === 80 || localPort === 443) {
          allowed.add('localhost');
          allowed.add('127.0.0.1');
          allowed.add('[::1]');
          allowed.add('host.docker.internal');
          if (opts.hostname && isLoopbackBind(opts.hostname)) {
            allowed.add(formatHostForAuthority(opts.hostname));
          }
        }
        if (!allowed.has(host)) {
          logReject(`host-not-allowed ${host || '(missing)'}`);
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
      }

      // CSRF: reject cross-origin WS upgrades. Browser-initiated requests
      // to 127.0.0.1 carry the external origin, so this check must apply
      // to loopback too (CSWSH defence).
      //
      // 日本語
      // CSRF: クロスオリジンの WS アップグレードを拒否する。ブラウザから 127.0.0.1 への要求には外部の
      // オリジンが付くので、この検査はループバックにも適用しなければならない（CSWSH 対策）。
      // 【補足】Origin ヘッダーが無い（ブラウザ以外のクライアント）場合は検査しない。ブラウザは WS 接続時に
      // 必ず Origin を付けるので、ブラウザ経由の攻撃はここで止まる。
      const origin = req.headers['origin'];
      if (origin) {
        try {
          const isLoopbackOrigin = isSameLoopbackOrigin(
            origin,
            localPort,
            opts.hostname,
          );
          // `--allow-origin` allowlist, shared with the REST matcher: static
          // origins and loopback port wildcards let an explicitly permitted
          // origin — a browser extension's `chrome-extension://<id>`, or the
          // desktop shell's `http://127.0.0.1:<ephemeral>` — past the CSWSH
          // wall. The `*` literal stays REST-only by design.
          //
          // 日本語
          // `--allow-origin` の許可リスト（REST の照合処理と共有）: 静的なオリジンとループバックのポート
          // ワイルドカードにより、明示的に許可されたオリジン — ブラウザ拡張機能の `chrome-extension://<id>` や、
          // デスクトップシェルの `http://127.0.0.1:<一時ポート>` — が CSWSH の壁を通れる。
          // `*` の指定は設計上 REST 専用のまま（WS には効かない）。
          // 【補足】最終的な許可判定: remote-access リスナーはそのリスナー専用の許可オリジンのみ。それ以外は
          // ループバックの同一オリジン／許可リスト／local-control リスナーのオリジン／認証付きリモートバインドでの
          // 同一オリジン（isPrimaryOrigin）のいずれかに該当すれば許可。
          const isAllowlistedOrigin =
            opts.allowedOrigins !== undefined &&
            originIsExplicitlyAllowed(opts.allowedOrigins, origin);
          const isListenerOrigin =
            upgradeListenerIdentity.kind === 'local-control' &&
            upgradeListenerIdentity.origin === origin.toLowerCase();
          const scheme =
            socket instanceof TLSSocket && socket.encrypted ? 'https' : 'http';
          const isPrimaryOrigin =
            authenticatedRemoteBind &&
            new URL(`${scheme}://${host}`).origin === origin;
          const allowed =
            upgradeListenerIdentity.kind === 'remote-access'
              ? upgradeListenerIdentity.allowedOrigins?.allows(origin) === true
              : isLoopbackOrigin ||
                isAllowlistedOrigin ||
                isListenerOrigin ||
                isPrimaryOrigin;
          if (!allowed) {
            logReject(`origin-not-allowed ${origin}`);
            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
            socket.destroy();
            return;
          }
        } catch {
          logReject('invalid-origin');
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
      }

      // 【補足】Java 管理ターミナル: プライマリリスナーかつループバックからの接続に限り、ベアラー検証を
      // 行わずに生ソケットごと転送する（認証は Java 側の使い捨てチケットで行われる）。
      if (managedTerminalUpgrade) {
        if (upgradeListenerIdentity.kind !== 'primary' || !fromLoopback) {
          logReject('managed-terminal-primary-loopback-required');
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
        managedTerminalUpgrade.forward(
          req,
          socket,
          head,
          managedTerminalSockets,
        );
        return;
      }

      // Auth: WS bypasses Express middleware. Same posture as REST:
      // loopback without token = allow; non-loopback/token-mismatch = reject.
      //
      // Scoped to the listener the upgrade arrived on, exactly as the REST
      // gate is: an upgrade reaching the LAN listener must carry the pairing
      // credential, and the runtime token does not satisfy it. Without this
      // the subprotocol path would be a way around the scoping that
      // `bearerAuth` enforces for plain HTTP.
      //
      // 日本語
      // 認証: WS は Express のミドルウェアを通らない。方針は REST と同じ:
      // トークン無しのループバック = 許可、ループバック以外／トークン不一致 = 拒否。
      //
      // REST の認証ゲートとまったく同じく、アップグレードが届いたリスナーの範囲で判定する: LAN リスナーに
      // 届いたアップグレードはペアリング用の資格情報を持っていなければならず、実行時トークンではそれを満たせない。
      // これが無いと、サブプロトコル経由の経路が、通常の HTTP に対して `bearerAuth` が課している範囲制限を
      // 回避する抜け道になってしまう。
      // 【補足】isOpen() は「このリスナーでは認証不要（トークン未設定）」を意味する。
      // desktopRelayClaim はデスクトップリレー用の使い捨て資格情報が使われた場合の利用範囲
      // （セッション ID など）。これが付いた接続は、後の handleWsMessage で 1 サーバー・1 セッションに制限される。
      let desktopRelayClaim: DesktopRelayCredentialClaim | undefined;
      if (!upgradeCredentials.isOpen(upgradeListenerIdentity)) {
        // Accept the token from `Authorization` (non-browser clients) or the
        // `qwen-bearer.*` subprotocol (browsers, which can't set Authorization
        // on a WebSocket). Hash-compare in constant time, same posture as REST.
        //
        // 日本語
        // トークンは `Authorization`（ブラウザ以外のクライアント）か `qwen-bearer.*` サブプロトコル
        // （WebSocket に Authorization を設定できないブラウザ）から受け取る。REST と同じく、
        // 定数時間でハッシュ比較する（タイミング攻撃対策）。
        const presented = extractUpgradeBearer(req);
        desktopRelayClaim =
          presented && upgradeListenerIdentity.kind === 'primary'
            ? upgradeCredentials.consumeDesktopRelayCredential?.(
                presented,
                rawPath,
              )
            : undefined;
        if (
          !presented ||
          (!desktopRelayClaim &&
            !upgradeCredentials.verify(presented, upgradeListenerIdentity))
        ) {
          logReject('auth-mismatch');
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
      } else if (!fromLoopback) {
        logReject('non-loopback-without-token');
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      // ── /cdp branch: hand the upgraded socket to the CDP-tunnel glue ──
      // ── /cdp 分岐: アップグレードしたソケットを CDP トンネルの接続処理へ引き渡す ──
      // 【補足】handleUpgrade のコールバックは WS ハンドシェイク完了後に呼ばれる。その間に dispose された
      // 場合に備え、1012（Service Restart）で閉じる。
      if (isCdpPath) {
        wss!.handleUpgrade(req, socket, head, (ws: WebSocket) => {
          if (disposed) {
            ws.close(1012, 'Server shutting down');
            return;
          }
          attachCdpClient(ws, opts.cdpTunnelRegistry!, writeStderrLine);
        });
        return;
      }

      // 【補足】ワークスペース指定付きの音声ストリーム `/workspaces/:ws/voice/stream`。セレクターをデコードし、
      // ID か絶対パスで管理下のランタイムを探す。見つからない／内部用なら 400、未信頼なら 403。
      if (isPluralVoiceShape) {
        let selector: string;
        try {
          selector = decodeURIComponent(pluralVoiceRawSelector!);
        } catch {
          logReject('workspace-selector-decode-error');
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        const wsRegistry = opts.workspaceRegistry;
        const runtime = wsRegistry
          ? (wsRegistry.getManagedByWorkspaceId(selector) ??
            (isPortableAbsolutePath(selector)
              ? resolveManagedWorkspaceRuntimeByPathSelector(
                  wsRegistry,
                  selector,
                )
              : undefined))
          : undefined;
        if (!runtime) {
          logReject(`workspace-mismatch ${logSafe(selector)}`);
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        if (isInternalWorkspaceRuntime(runtime)) {
          logReject(`workspace-mismatch ${logSafe(selector)}`);
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        if (!runtime.trusted) {
          logReject(`untrusted-workspace ${runtime.workspaceId}`);
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
        wss!.handleUpgrade(req, socket, head, (ws: WebSocket) => {
          if (disposed) {
            ws.close(1012, 'Server shutting down');
            return;
          }
          opts.workspaceVoiceConnection!(runtime, ws, req);
        });
        return;
      }

      // ── Phase 4: resolve the target ACP mount for this upgrade ──
      // Legacy `/acp` binds to the primary mount; `/workspaces/:workspace/acp`
      // resolves the registered runtime's mount. The shared security checks
      // above already ran uniformly; workspace resolution/trust happens only
      // after them, and the raw URL is decoded here (WS bypasses Express).
      //
      // 日本語
      // ── Phase 4: このアップグレードの対象となる ACP マウントを解決する ──
      // 従来の `/acp` はプライマリのマウントに結び付き、`/workspaces/:workspace/acp` は登録済みランタイムの
      // マウントに解決される。上の共通のセキュリティ検査は既に一律に実行済みで、ワークスペースの解決／信頼判定は
      // その後にだけ行う。生の URL はここでデコードする（WS は Express を通らないため）。
      // 【補足】HTTP 版の resolvePluralMount と同じ判定を、生ソケットへの HTTP ステータス書き込みで行っている
      // （400: セレクター不正・未知・内部用、503: ランタイムが active/draining でない、または世代が古い、
      //  403: 未信頼）。
      let activeMount = primaryMount;
      if (isPluralAcpShape) {
        let selector: string;
        try {
          // Decode only after the shape/traversal checks passed, so decoding
          // cannot reintroduce a `/` or `..` that bypassed classification.
          // 形とトラバーサルの検査を通過した後でのみデコードするので、デコードによって分類をすり抜けた
          // `/` や `..` が再び現れることはない。
          selector = decodeURIComponent(pluralRawSelector!);
        } catch {
          logReject('workspace-selector-decode-error');
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        const wsRegistry = opts.workspaceRegistry;
        if (!wsRegistry) {
          logReject(`workspace-mismatch ${logSafe(selector)}`);
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        const rt =
          wsRegistry.getManagedByWorkspaceId(selector) ??
          (isPortableAbsolutePath(selector)
            ? resolveManagedWorkspaceRuntimeByPathSelector(wsRegistry, selector)
            : undefined);
        if (!rt) {
          logReject(`workspace-mismatch ${logSafe(selector)}`);
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        if (isInternalWorkspaceRuntime(rt)) {
          logReject(`workspace-mismatch ${logSafe(selector)}`);
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        const entry = wsRegistry.getEntryByWorkspaceId(rt.workspaceId);
        if (
          !entry ||
          (entry.state !== 'active' && entry.state !== 'draining') ||
          entry.current?.runtime !== rt
        ) {
          logReject(`workspace-unavailable ${rt.workspaceId}`);
          socket.write(
            'HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\n\r\n',
          );
          socket.destroy();
          return;
        }
        if (!rt.primary && !rt.trusted) {
          logReject(`untrusted-workspace ${rt.workspaceId}`);
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
        const resolvedMount = rt.primary
          ? primaryMount
          : getOrCreateSecondaryMount(rt);
        if (!resolvedMount) {
          logReject(`workspace-acp-no-mount ${rt.workspaceId}`);
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        activeMount = resolvedMount;
      }

      // 【補足】対象マウントが drain 中なら新規 WS 接続を 503 で拒否する（bypassPrimaryDrain の追加ルートは除く。
      // 追加ルートの場合 activeMount はプライマリのままなので、プライマリの drain 状態を見ることになる）。
      if (extraRoute?.bypassPrimaryDrain !== true && activeMount.draining) {
        logReject(`workspace-draining ${activeMount.routeLabel}`);
        socket.write(
          'HTTP/1.1 503 Service Unavailable\r\nRetry-After: 5\r\n\r\n',
        );
        socket.destroy();
        return;
      }

      // Shared stream admission (issue #17554): an ACP WS connection pins a
      // listener slot exactly like an SSE stream. Refuse BEFORE the upgrade
      // so the client sees an HTTP 503, not a successful 101 followed by a
      // close. Extra WS routes (voice etc.) keep their own gates.
      //
      // 日本語
      // 共有のストリーム受け入れ判定（issue #17554）: ACP の WS 接続は SSE ストリームとまったく同じように
      // リスナーの枠を 1 つ占有する。アップグレードの「前に」拒否するので、クライアントには 101 成功の後に
      // close されるのではなく HTTP 503 が見える。追加の WS ルート（音声など）は独自の門番を持つ。
      if (!extraRoute) {
        const refusal = evaluateSseAdmission(
          listenerIdentityOfSocket(socket).kind,
          opts.sseAdmissionCaps,
        );
        if (refusal) {
          logReject(
            `sse-connection-limit scope=${refusal.scope} active=${refusal.active} limit=${refusal.limit}`,
          );
          socket.write(
            'HTTP/1.1 503 Service Unavailable\r\nRetry-After: 5\r\n\r\n',
          );
          socket.destroy();
          return;
        }
      }

      wss!.handleUpgrade(req, socket, head, (ws: WebSocket) => {
        if (disposed) {
          ws.close(1012, 'Server shutting down');
          return;
        }
        // Non-ACP routes (e.g. voice) own their own protocol — hand the
        // upgraded socket off and skip the ACP initialize handshake.
        // ACP 以外のルート（例: 音声）は独自のプロトコルを持つ — アップグレード済みソケットを引き渡し、
        // ACP の initialize ハンドシェイクは飛ばす。
        if (extraRoute) {
          extraRoute.onConnection(ws, req);
          return;
        }
        // The upgrade req is a raw IncomingMessage; occupancy only reads
        // its socket to resolve the listener tag.
        // アップグレードの req は素の IncomingMessage だが、占有数の計上はリスナーの識別のために
        // そのソケットを読むだけなので（Express の Request として扱っても問題ない）。
        // 【補足】countSseStream は解放関数を返す。WS の 'close' で releaseWsOccupancy() を呼んで枠を返す。
        const releaseWsOccupancy = countSseStream(
          'acpWs',
          req as unknown as Request,
        );
        activeMount.webSockets.add(ws);
        activeMount.pendingWebSockets.add(ws);
        // 【補足】この WS 接続ごとの状態（クロージャ変数）。
        //   initialized: initialize を受け付けたか。30 秒以内に initialize が来なければ 1002 で切断する。
        //   connRef: initialize で作られた AcpConnection。
        //   messageQueue: 受信メッセージを 1 つずつ順に処理するための Promise チェーン（直列キュー）。
        let initialized = false;
        const initTimer = setTimeout(() => {
          if (!initialized) {
            writeStderrLine(
              `qwen serve: ${activeMount.routeLabel} WS initialize timeout (30s) from ${rawAddr}`,
            );
            ws.close(1002, 'Initialize timeout');
          }
        }, 30_000);
        initTimer.unref?.();
        let connRef: AcpConnection | undefined;
        let messageQueue = Promise.resolve();
        // Per-connection client-hosted MCP holder (issue #5626). Created
        // lazily on the first client-MCP frame; disposed on WS close.
        // 接続ごとのクライアントホスト MCP の保持オブジェクト（issue #5626）。最初のクライアント MCP フレームで
        // 遅延生成され、WS の close で破棄される。
        let clientMcp: ClientMcpWsConnection | undefined;
        // In-flight fire-and-forget client-MCP register/unregister dispatches.
        // `mcp_register`/`mcp_unregister` are dispatched off the message queue
        // (not awaited), so a burst would otherwise spawn unbounded concurrent
        // provider round-trips. Capped by MAX_INFLIGHT_MCP_DISPATCH below.
        //
        // 日本語
        // 投げっぱなしで実行中のクライアント MCP 登録／登録解除の数。`mcp_register`/`mcp_unregister` は
        // メッセージキューの外で（await せずに）実行されるので、そうしないと大量に来た場合に無制限の並行
        // プロバイダー往復が発生する。下で MAX_INFLIGHT_MCP_DISPATCH により上限をかける。
        let clientMcpInflightDispatch = 0;
        // Per-connection CDP-tunnel bridge unregister (Plan C, issue #5626),
        // called on WS close.
        // 接続ごとの CDP トンネルブリッジの登録解除関数（Plan C、issue #5626）。WS の close で呼ばれる。
        let cdpBridgeUnregister: (() => void) | undefined;
        // The registered CDP bridge endpoint. Its `routeInbound` starts as a
        // no-op and is reassigned by the `/cdp` glue when a puppeteer client binds.
        // 登録済みの CDP ブリッジのエンドポイント。その `routeInbound` は最初は何もしない関数で、
        // puppeteer クライアントが結び付いたときに `/cdp` の接続処理が差し替える。
        let cdpEndpoint: CdpBridgeEndpoint | undefined;
        const wsKey = rawAddr.startsWith('::ffff:')
          ? rawAddr.slice(7)
          : rawAddr;

        ws.on('error', (err) => {
          writeStderrLine(
            `qwen serve: ${activeMount.routeLabel} WS error: ${err instanceof Error ? err.message : String(err)}`,
          );
        });

        // Clear handshake state and tear down client-hosted MCP servers when
        // the socket goes away. WsStream's onClose handles ACP teardown.
        // ソケットが無くなったら、ハンドシェイクの状態を片付け、クライアントホストの MCP サーバーを破棄する。
        // ACP 側の後始末は WsStream の onClose が行う。
        ws.on('close', () => {
          clearTimeout(initTimer);
          releaseWsOccupancy();
          activeMount.webSockets.delete(ws);
          activeMount.pendingWebSockets.delete(ws);
          if (clientMcp) {
            void clientMcp.dispose('WS closed').catch(() => {});
            clientMcp = undefined;
          }
          if (cdpBridgeUnregister) {
            cdpBridgeUnregister();
            cdpBridgeUnregister = undefined;
            activeMount.removeChromeDevToolsMcpIfUnused(
              connRef?.connectionId ?? 'cdp-bridge',
            );
          }
        });

        // 【補足】受信メッセージは messageQueue に繋いで 1 つずつ処理する（前のメッセージの処理が終わるまで
        // 次は始まらない）。これで JSON-RPC の順序が保たれる。ただし長時間かかる処理（session/prompt や
        // mcp_register）はキューの外で実行しないとデッドロックするので、handleWsMessage 内で個別に扱う。
        ws.on('message', (rawData: Buffer | string) => {
          messageQueue = messageQueue
            .then(() => handleWsMessage(rawData))
            .catch((err) => {
              writeStderrLine(
                `qwen serve: ${activeMount.routeLabel} WS message handler error: ${err instanceof Error ? err.message : String(err)}`,
              );
            });
        });

        // 【補足】WS の受信メッセージ 1 件を処理する。判定の順序:
        //   1. テキスト化 → JSON パース（失敗は Parse error）→ バッチ配列は拒否
        //   2. デスクトップリレー資格情報の範囲検査（初期化後はクライアント MCP フレームのみ、特定サーバー・セッションのみ）
        //   3. drain 中: 保留中の mcp_message 応答、この接続の後始末用メッセージ、CDP フレーム以外は拒否
        //   4. クライアント MCP フレーム（mcp_register / mcp_message / mcp_unregister）
        //   5. CDP トンネルフレーム（cdp_*）
        //   6. JSON-RPC として解釈。未初期化なら initialize を要求し、接続と WsStream を作成
        //   7. 初期化後: セッションストリームの遅延結び付け、レート制限、dispatcher.handle() へ
        async function handleWsMessage(
          rawData: Buffer | string,
        ): Promise<void> {
          if (disposed) {
            ws.close(1012, 'Server shutting down');
            return;
          }
          let text: string;
          try {
            text =
              typeof rawData === 'string' ? rawData : rawData.toString('utf8');
          } catch {
            ws.close(1003, 'Only text frames supported');
            return;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            ws.send(
              JSON.stringify(rpcError(null, RPC.PARSE_ERROR, 'Parse error')),
            );
            return;
          }

          if (Array.isArray(parsed)) {
            ws.send(
              JSON.stringify({
                error: 'Batch JSON-RPC not supported',
              }),
            );
            return;
          }

          const frameType =
            parsed !== null && typeof parsed === 'object'
              ? (parsed as { type?: unknown }).type
              : undefined;
          const isClientMcpFrame =
            parsed !== null &&
            typeof parsed === 'object' &&
            ClientMcpWsConnection.isClientMcpFrameType(frameType);
          // 【補足】デスクトップリレー資格情報で接続したクライアントは、initialize 後はクライアント MCP フレームしか
          // 送れず、しかも DESKTOP_RELAY_SERVER_NAME のサーバーと、資格情報に紐づくセッションにしか登録できない。
          // 範囲外の操作は 1008（Policy Violation）で切断、または mcp_error を返す。
          if (desktopRelayClaim && initialized && !isClientMcpFrame) {
            ws.close(1008, 'Desktop relay credential scope violation');
            return;
          }
          if (desktopRelayClaim && isClientMcpFrame) {
            const frame = parsed as Record<string, unknown>;
            if (
              frame['server'] !== DESKTOP_RELAY_SERVER_NAME ||
              (frameType === 'mcp_register' &&
                frame['sessionId'] !== desktopRelayClaim.sessionId)
            ) {
              ws.send(
                JSON.stringify({
                  type: 'mcp_error',
                  code: 'credential_scope_violation',
                  message:
                    'desktop relay credential is scoped to one server and session',
                }),
              );
              return;
            }
          }
          if (
            activeMount.draining &&
            frameType === 'mcp_message' &&
            clientMcp !== undefined &&
            parsed !== null &&
            typeof parsed === 'object'
          ) {
            // Only replies to requests pending on this connection resolve here.
            // ここで解決されるのは、この接続で保留中のリクエストへの応答だけ。
            // 【補足】drain 中でも、エージェントが待っている MCP 応答は届けないと処理が終わらないため通す。
            const result = await clientMcp.handleFrame(
              parsed as Record<string, unknown>,
            );
            if (result.kind === 'message_resolved') return;
          }
          // 【補足】drain 中: この接続の後始末用メッセージ（isActiveDrainCorrelation）以外は拒否する。
          // ただし CDP トンネルのフレームは、ルーティングできた場合は通す（ブラウザ操作の応答を止めないため）。
          if (
            activeMount.draining &&
            !(
              connRef !== undefined &&
              (isResponse(parsed) ||
                isRequest(parsed) ||
                isNotification(parsed)) &&
              isActiveDrainCorrelation(activeMount.registry, connRef, parsed)
            )
          ) {
            if (
              opts.cdpTunnelOverWs === true &&
              cdpEndpoint !== undefined &&
              parsed !== null &&
              typeof parsed === 'object' &&
              isCdpInboundFrameType(frameType) &&
              cdpEndpoint.routeInbound(parsed as Record<string, unknown>)
            ) {
              return;
            }
            ws.send(
              JSON.stringify(
                rpcError(
                  isRequest(parsed) ? parsed.id : null,
                  RPC.INTERNAL_ERROR,
                  'Workspace runtime is being removed',
                  {
                    code: 'workspace_draining',
                    workspaceCwd: activeMount.workspaceCwd,
                  },
                ),
              ),
            );
            return;
          }

          // ── Client-hosted MCP frames (issue #5626) ───────────────────
          // These are NOT JSON-RPC envelopes — they carry a `type`
          // discriminator (`mcp_register` / `mcp_message` / `mcp_unregister`)
          // and ride the same WS as the ACP stream. Intercept before
          // `parseInbound` (which would reject them as malformed JSON-RPC).
          //
          // 日本語
          // ── クライアントホスト MCP のフレーム（issue #5626） ──
          // これらは JSON-RPC のエンベロープではない — `type` による判別子（`mcp_register` / `mcp_message` /
          // `mcp_unregister`）を持ち、ACP のストリームと同じ WS に乗ってくる。`parseInbound`（不正な JSON-RPC
          // として拒否してしまう）の前で横取りする。
          // 【補足】「クライアントホスト MCP」とは、Web UI や拡張機能などクライアント側で動く MCP サーバーを、
          // この WS を通してエージェントのツールとして登録する仕組み。ツール呼び出しはデーモン→クライアントへ
          // mcp_message として送られ、クライアントの応答も mcp_message で返ってくる（client-mcp-ws.ts）。
          if (
            opts.clientMcpOverWs === true &&
            parsed !== null &&
            typeof parsed === 'object' &&
            isClientMcpFrame
          ) {
            // Client-MCP requires an initialized connection (the ACP handshake
            // establishes the connection identity + stream first).
            // クライアント MCP には初期化済みの接続が必要（ACP のハンドシェイクが先に接続の識別とストリームを確立する）。
            if (!initialized) {
              ws.send(
                JSON.stringify({
                  type: 'mcp_error',
                  code: 'not_initialized',
                  message: 'initialize the ACP connection before mcp_register',
                }),
              );
              return;
            }

            const frameType = (parsed as { type?: unknown }).type;

            // Rate-limit the reverse client-MCP channel: an initialized client
            // can otherwise spam mcp_register/mcp_unregister (each drives runtime
            // MCP add/remove/discovery) without consuming the daemon's configured
            // mutation budget. mcp_message is a correlation reply on the hot path,
            // so it rides the lighter 'read' tier. Only enforced when a limiter
            // is configured (mirrors the JSON-RPC checkRate block below).
            //
            // 日本語
            // 逆方向のクライアント MCP チャネルにレート制限をかける: そうしないと、初期化済みのクライアントは
            // デーモンに設定された変更系（mutation）の予算を消費せずに mcp_register/mcp_unregister（それぞれが
            // ランタイム MCP の追加／削除／探索を引き起こす）を連打できてしまう。mcp_message はホットパス上の
            // 対応付け応答なので、軽い 'read' 段階に乗せる。リミッターが設定されているときだけ適用する
            // （下の JSON-RPC 用 checkRate ブロックと同様）。
            if (opts.checkRate) {
              const tier: RateLimitTier =
                frameType === 'mcp_message' ? 'read' : 'mutation';
              if (
                !opts.checkRate(workspaceRateLimitKey(activeMount, wsKey), tier)
              ) {
                safeWsSend(
                  ws,
                  JSON.stringify({
                    type: 'mcp_error',
                    code: 'rate_limited',
                    message: 'Rate limit exceeded',
                  }),
                  'client-MCP',
                );
                return;
              }
            }

            if (!clientMcp) {
              // Prefer the per-connection factory (production) so the
              // provider's runtime-MCP mutations are attributed to THIS
              // connection; fall back to the single shared provider (tests).
              // `connRef` is set above once `initialized` is true.
              //
              // 日本語
              // 接続ごとのファクトリー（本番）を優先し、プロバイダーによるランタイム MCP の変更が「この」接続に
              // 帰属するようにする。無ければ単一の共有プロバイダー（テスト）にフォールバックする。
              // `initialized` が true になった時点で `connRef` は上で設定済み。
              const provider = activeMount.clientMcpProviderFactory
                ? activeMount.clientMcpProviderFactory(
                    connRef?.connectionId ?? 'ws-unknown',
                  )
                : opts.clientMcpProvider;
              clientMcp = new ClientMcpWsConnection(
                (frame) => safeWsSend(ws, JSON.stringify(frame), 'client-MCP'),
                provider,
              );
            }

            const sendClientMcpAck = (
              result: Awaited<ReturnType<ClientMcpWsConnection['handleFrame']>>,
            ): void => {
              // `message_resolved` correlates a client→daemon response — no
              // ack frame (the awaiting agent request resolves directly).
              // `ignored` is silent. Everything else gets a structured ack.
              //
              // 日本語
              // `message_resolved` はクライアント→デーモンの応答を対応付けたもの — ack フレームは送らない
              // （待っていたエージェントのリクエストが直接解決される）。`ignored` は何も返さない。
              // それ以外はすべて構造化された ack を返す。
              // 【補足】`Awaited<ReturnType<...>>` は「メソッドの戻り値の Promise を解いた型」を取り出す
              // 型レベルの演算（Java には無い、型から型を計算する仕組み）。
              if (result.kind === 'registered') {
                safeWsSend(
                  ws,
                  JSON.stringify({
                    type: 'mcp_registered',
                    server: result.server,
                    toolCount: result.toolCount,
                  }),
                  'client-MCP',
                );
              } else if (result.kind === 'unregistered') {
                safeWsSend(
                  ws,
                  JSON.stringify({
                    type: 'mcp_unregistered',
                    server: result.server,
                  }),
                  'client-MCP',
                );
              } else if (result.kind === 'error') {
                safeWsSend(
                  ws,
                  JSON.stringify({
                    type: 'mcp_error',
                    code: result.code,
                    message: result.message,
                  }),
                  'client-MCP',
                );
              }
            };

            // `mcp_register` / `mcp_unregister` await a provider round-trip
            // that ITSELF needs `mcp_message` response frames delivered on
            // THIS same serialized queue — awaiting it inline would deadlock
            // (responses queued behind the still-in-flight register). Mirror
            // the `session/prompt` pattern: dispatch off the queue and ack when
            // it resolves. NOTE the naming: register/unregister still EXPECT a
            // response frame (`mcp_registered`/`mcp_error`) — they're just
            // dispatched off-queue, not awaited inline. `mcp_message` is itself a
            // synchronous correlation response, so it stays inline (keeps
            // ordering) and needs no ack.
            //
            // 日本語
            // `mcp_register` / `mcp_unregister` はプロバイダーとの往復を待つが、その往復自体が、「この」同じ
            // 直列キューで配送される `mcp_message` 応答フレームを必要とする — インラインで await すると
            // デッドロックする（応答が、処理中の register の後ろでキューに詰まる）。`session/prompt` と同じ
            // パターンにする: キューの外で実行し、解決したら ack を返す。名前に注意: register/unregister も
            // 応答フレーム（`mcp_registered`/`mcp_error`）を「期待する」— キューの外で実行されるだけで、
            // インラインで await されないということ。`mcp_message` はそれ自体が同期的な対応付け応答なので、
            // インラインのまま（順序を保つ）で ack も不要。
            const dispatchOffQueue = frameType !== 'mcp_message';
            if (dispatchOffQueue) {
              // DoS guard: the dispatch below is NOT awaited, so a burst of
              // register/unregister frames would otherwise spawn unbounded
              // concurrent provider round-trips. Reject once at the cap.
              // DoS 対策: 下の実行は await されないので、そうしないと大量の register/unregister フレームが
              // 無制限の並行プロバイダー往復を生む。上限に達したら拒否する。
              if (clientMcpInflightDispatch >= MAX_INFLIGHT_MCP_DISPATCH) {
                writeStderrLine(
                  `qwen serve: ${activeMount.routeLabel} client-MCP inflight cap hit (${MAX_INFLIGHT_MCP_DISPATCH}); rejecting ${String(frameType)} frame`,
                );
                safeWsSend(
                  ws,
                  JSON.stringify({
                    type: 'mcp_error',
                    code: 'too_many_inflight',
                    message: `too many concurrent client-MCP registrations (max ${MAX_INFLIGHT_MCP_DISPATCH})`,
                  }),
                  'client-MCP',
                );
                return;
              }

              clientMcpInflightDispatch++;
            }
            const handleP = clientMcp
              .handleFrame(parsed as Record<string, unknown>)
              .then(sendClientMcpAck, (err: unknown) => {
                const message =
                  err instanceof Error ? err.message : String(err);
                writeStderrLine(
                  `qwen serve: ${activeMount.routeLabel} client-mcp frame error: ${message}`,
                );
                // handleFrame normally returns a structured {kind:'error'};
                // this branch is an UNEXPECTED rejection. mcp_register /
                // mcp_unregister callers block on a response frame, so without
                // an mcp_error here they hang. mcp_message is a reply (not a
                // request), so it needs no ack.
                //
                // 日本語
                // handleFrame は通常、構造化された {kind:'error'} を返す。この分岐は「想定外の」reject。
                // mcp_register / mcp_unregister の呼び出し側は応答フレームを待って止まっているので、ここで
                // mcp_error を返さないと固まってしまう。mcp_message は（リクエストではなく）応答なので ack は不要。
                if (dispatchOffQueue) {
                  safeWsSend(
                    ws,
                    JSON.stringify({
                      type: 'mcp_error',
                      code: 'internal_error',
                      message,
                    }),
                    'client-MCP',
                  );
                }
              })
              .finally(() => {
                if (dispatchOffQueue) clientMcpInflightDispatch--;
              });
            // 【補足】mcp_message だけはキュー内で完了を待つ（順序維持）。register/unregister は handleP を
            // 待たずに return し、キューを先へ進める（finally で inflight カウントを戻す）。
            if (frameType === 'mcp_message') {
              await handleP;
            }
            return;
          }

          // ── CDP-tunnel frames (Plan C, issue #5626) ──────────────────
          // The extension's `cdp_*` frames on this `/acp` socket are NOT
          // JSON-RPC, so intercept before `parseInbound` and route to the bound
          // `/cdp` reverse link. `routeInbound` is a no-op until a puppeteer
          // client binds.
          //
          // 日本語
          // ── CDP トンネルのフレーム（Plan C、issue #5626） ──
          // この `/acp` ソケット上の拡張機能からの `cdp_*` フレームは JSON-RPC ではないので、`parseInbound` の前で
          // 横取りし、結び付けられた `/cdp` の逆方向リンクへ転送する。`routeInbound` は puppeteer クライアントが
          // 結び付くまでは何もしない。
          if (
            opts.cdpTunnelOverWs === true &&
            cdpEndpoint !== undefined &&
            parsed !== null &&
            typeof parsed === 'object' &&
            isCdpInboundFrameType((parsed as { type?: unknown }).type)
          ) {
            cdpEndpoint.routeInbound(parsed as Record<string, unknown>);
            return;
          }

          const inbound = parseInbound(parsed);
          if (!inbound.ok) {
            ws.send(JSON.stringify(inbound.error));
            return;
          }
          const message = inbound.message;

          // 【補足】未初期化の WS: 最初のメッセージは initialize リクエストでなければならない（違えば 1002 で切断）。
          // initialize なら clientInfo.name を確認し、接続（AcpConnection）と WsStream を作って応答を返す。
          if (!initialized) {
            if (!isRequest(message) || message.method !== 'initialize') {
              ws.send(
                JSON.stringify(
                  rpcError(
                    isRequest(message) ? message.id : null,
                    RPC.INVALID_REQUEST,
                    'First message must be initialize',
                  ),
                ),
              );
              ws.close(1002, 'Protocol error');
              return;
            }

            const clientName =
              message.params &&
              typeof message.params === 'object' &&
              !Array.isArray(message.params)
                ? (
                    (message.params as Record<string, unknown>)[
                      'clientInfo'
                    ] as { name?: string } | undefined
                  )?.name
                : undefined;
            if (desktopRelayClaim && clientName !== DESKTOP_RELAY_CLIENT_NAME) {
              ws.send(
                JSON.stringify(
                  rpcError(
                    message.id,
                    RPC.INVALID_REQUEST,
                    'Desktop relay credential requires the desktop relay client',
                  ),
                ),
              );
              ws.close(1008, 'Desktop relay credential scope violation');
              return;
            }

            const conn = activeMount.registry.create(fromLoopback);
            if (conn)
              conn.preserveRunningPromptsOnDisconnect =
                upgradeListenerIdentity.kind === 'remote-access';
            if (!conn) {
              ws.send(
                JSON.stringify(
                  rpcError(
                    message.id,
                    RPC.INTERNAL_ERROR,
                    'Too many connections',
                  ),
                ),
              );
              ws.close(1013, 'Connection cap');
              return;
            }

            const requestedVersion =
              message.params &&
              typeof message.params === 'object' &&
              !Array.isArray(message.params)
                ? (message.params as Record<string, unknown>)['protocolVersion']
                : undefined;

            // WS: single socket serves as conn stream + all session streams.
            // WS: 1 本のソケットが接続ストリームと全セッションストリームを兼ねる。
            // 【補足】onClose（WS が閉じたとき）の処理:
            //   - 通常の接続: 即座に接続をレジストリから削除する（実行中プロンプトも中断される）。
            //   - preserveRunningPromptsOnDisconnect（remote-access 経由）の接続: 各セッションを
            //     SESSION_GRACE_MS の猶予付きで切り離し、猶予切れの時点で生きたストリームも回復可能な
            //     セッションも無ければ接続を削除する。最後に 1 回即時評価もしておく（セッションが無い場合など）。
            const stream = new WsStream(
              ws,
              () => {
                writeStderrLine(
                  `qwen serve: ${activeMount.routeLabel} WS closed (${conn.connectionId.slice(0, 8)})`,
                );
                if (!conn.preserveRunningPromptsOnDisconnect) {
                  activeMount.registry.delete(conn.connectionId);
                  return;
                }
                conn.onSessionGraceExpired = () => {
                  if (
                    !conn.hasLiveSessionStream() &&
                    !conn.hasRecoverableSession()
                  ) {
                    activeMount.registry.delete(conn.connectionId);
                  }
                };
                for (const binding of conn.sessions.values()) {
                  if (binding.stream)
                    conn.detachSessionStream(
                      binding.sessionId,
                      binding.stream,
                      SESSION_GRACE_MS,
                    );
                }
                conn.onSessionGraceExpired();
              },
              () => conn.touch(),
            );
            conn.attachConnStream(stream);

            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: message.id,
                result: activeMount.dispatcher.buildInitializeResult(
                  conn.connectionId,
                  requestedVersion,
                ),
              }),
            );

            initialized = true;
            activeMount.pendingWebSockets.delete(ws);
            clearTimeout(initTimer);
            connRef = conn;
            writeStderrLine(
              `qwen serve: ${activeMount.routeLabel} WS established ${conn.connectionId.slice(0, 8)} (loopback=${fromLoopback}, active=${activeMount.registry.size})`,
            );
            // Plan C (issue #5626): register this connection as the active CDP
            // bridge eagerly so a `/cdp` puppeteer client can bind immediately
            // (otherwise the extension never surfaces as the bridge until it
            // sends a `cdp_*` frame, which it won't until attached — a deadlock).
            // Gate on `clientInfo.name`: web UI / Zed agents share this `/acp`
            // endpoint, and an un-gated last-writer-wins would let an agent steal
            // the bridge with `cdp_*` frames it can't answer.
            //
            // 日本語
            // Plan C（issue #5626）: この接続を有効な CDP ブリッジとして先回りで登録し、`/cdp` の puppeteer
            // クライアントがすぐに結び付けるようにする（そうしないと、拡張機能は `cdp_*` フレームを送るまで
            // ブリッジとして現れないが、結び付けられるまでそれを送らない — デッドロック）。
            // `clientInfo.name` で条件を絞る: Web UI や Zed のエージェントもこの `/acp` エンドポイントを共有するので、
            // 条件なしの「最後に書いた者が勝つ」方式だと、応答できない `cdp_*` フレームでエージェントがブリッジを
            // 奪えてしまう。
            if (
              activeMount.primary &&
              opts.cdpTunnelOverWs === true &&
              opts.cdpTunnelRegistry !== undefined &&
              clientName === CDP_BRIDGE_CLIENT_NAME
            ) {
              cdpEndpoint = {
                connectionId: conn.connectionId,
                send: (frame: CdpOutboundFrame) =>
                  safeWsSend(ws, JSON.stringify(frame), 'CDP'),
                routeInbound: () => false,
              };
              cdpBridgeUnregister =
                opts.cdpTunnelRegistry.register(cdpEndpoint);
              activeMount.ensureChromeDevToolsMcpRegistered(
                localPort,
                conn.connectionId,
              );
              writeStderrLine(
                `qwen serve: ${activeMount.routeLabel} connection ${conn.connectionId.slice(0, 8)} registered as CDP bridge`,
              );
            }
            return;
          }

          // Subsequent messages
          // 2 件目以降のメッセージ
          const conn = connRef;
          if (!conn || conn.destroyed) {
            ws.send(
              JSON.stringify(
                rpcError(null, RPC.INTERNAL_ERROR, 'Connection lost'),
              ),
            );
            ws.close(1011, 'Connection lost');
            return;
          }

          // Lazy session stream attachment for WS
          // WS 用のセッションストリームの遅延結び付け
          // 【補足】SSE ではクライアントがセッションごとに GET を開くが、WS には別ストリームが無い。そこで、
          // この接続が所有するセッション宛てのリクエストを初めて受けた時点で、接続ストリーム（同じ WS）を
          // そのセッションのストリームとして結び付け、イベントの汲み出し（pumpSessionEvents）を開始する。
          // 汲み出しが終わったら、まだ同じストリーム・同じ AbortController の結び付けである場合に限り閉じる
          // （新しい結び付けを誤って閉じないための同一性チェック）。
          if (
            isRequest(message) &&
            message.params &&
            typeof message.params === 'object'
          ) {
            const rawSid = (message.params as Record<string, unknown>)[
              'sessionId'
            ];
            const sid =
              typeof rawSid === 'string'
                ? normalizeSessionIdForLookup(rawSid)
                : rawSid;
            if (typeof sid === 'string' && conn.ownsSession(sid)) {
              const binding = conn.sessions.get(sid);
              if (
                binding &&
                !binding.stream &&
                conn.connStream &&
                !conn.connStream.isClosed
              ) {
                const ac = new AbortController();
                conn.attachSessionStream(sid, conn.connStream, ac);
                const myAbort = ac;
                const cleanupSession = () => {
                  const b = conn.sessions.get(sid);
                  if (b?.stream === conn.connStream && b?.abort === myAbort) {
                    conn.closeSessionStream(sid);
                  }
                };
                void activeMount.dispatcher
                  .pumpSessionEvents(conn, sid, ac.signal)
                  .then(cleanupSession, (err: unknown) => {
                    writeStderrLine(
                      `qwen serve: ${activeMount.routeLabel} WS pump error (${sid}): ${err instanceof Error ? err.message : String(err)}`,
                    );
                    cleanupSession();
                  });
              }
            }
          }

          if (opts.checkRate && isRequest(message)) {
            const m = message.method;
            if (WS_EXEMPT_METHODS.has(m)) {
              // Heartbeat + metadata update: exempt from rate limiting
              // (mirrors REST resolveTier returning null for heartbeat)
              // ハートビートとメタデータ更新: レート制限の対象外
              // （REST の resolveTier がハートビートに null を返すのと同じ）
            } else {
              const tier: RateLimitTier =
                m === 'session/prompt' || m === '_qwen/session/prompt'
                  ? 'prompt'
                  : WS_READ_METHODS.has(m)
                    ? 'read'
                    : 'mutation';
              if (
                !opts.checkRate(workspaceRateLimitKey(activeMount, wsKey), tier)
              ) {
                ws.send(
                  JSON.stringify(
                    rpcError(
                      message.id,
                      RPC.INTERNAL_ERROR,
                      'Rate limit exceeded',
                    ),
                  ),
                );
                return;
              }
            }
          }

          // Prompt is long-running (minutes); awaiting it would block
          // permission votes and cancel requests queued behind it → deadlock.
          // Fire-and-forget so the message queue stays unblocked.
          //
          // 日本語
          // プロンプトは長時間（数分）かかる。それを await すると、後ろに並んだ権限の投票やキャンセル要求を
          // 塞いでしまう → デッドロック。投げっぱなしにしてメッセージキューを詰まらせないようにする。
          // 【補足】プロンプト以外のメッセージは await して順序を保つ。dispatcher.handle の例外は catch でログに残す。
          const isPrompt =
            isRequest(message) &&
            (message.method === 'session/prompt' ||
              message.method === '_qwen/session/prompt');
          const dispatchP = activeMount.dispatcher
            .handle(conn, message, undefined, fromLoopback)
            .catch((err: unknown) => {
              writeStderrLine(
                `qwen serve: ${activeMount.routeLabel} WS handle error: ${err instanceof Error ? err.message : String(err)}`,
              );
            });
          if (!isPrompt) await dispatchP;
        }
      });
    };
    httpServer.on('upgrade', upgradeListener!);

    writeStderrLine(`qwen serve: /acp WebSocket transport enabled on ${path}`);
  }

  // 【補足】AcpHttpHandle の実装（オブジェクトリテラル）。各メソッドは上で定義したクロージャ変数
  // （registry, secondaryMounts, wss など）を直接参照する。
  return {
    // 【補足】デーモン終了時の後始末: upgrade リスナー解除 → 各レジストリと remember レーンの破棄 →
    // Java ターミナルのソケット破棄 → 全 WS クライアントに 1012（Server shutting down）を送って閉じる。
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (upgradeListener) {
        for (const server of upgradeServers) {
          server.removeListener('upgrade', upgradeListener);
        }
        upgradeServers.clear();
        upgradeListener = undefined;
      }
      registry.dispose();
      opts.workspaceRememberLane.dispose();
      // Phase 4: dispose every non-primary runtime's ACP connection registry too,
      // so their sweep timers + live connections are torn down on shutdown.
      // Phase 4: プライマリ以外の各ランタイムの ACP 接続レジストリも破棄し、シャットダウン時にその
      // 掃除タイマーと生きている接続を片付ける。
      for (const mount of secondaryMounts.values()) {
        mount.workspaceRememberLane.dispose();
        mount.registry.dispose();
      }
      drainingWorkspaceIds.clear();
      for (const socket of managedTerminalSockets) socket.destroy();
      managedTerminalSockets.clear();
      if (wss) {
        for (const client of wss.clients) {
          client.close(1012, 'Server shutting down');
        }
        wss.close();
        wss = undefined;
      }
    },
    registry,
    // 【補足】drain 開始: マウントの draining を立て、remember レーンも drain させる。マウントがまだ無くても
    // drainingWorkspaceIds に記録しておき、後で作られたマウントに引き継ぐ。cancelWorkspaceDrain はその逆。
    beginWorkspaceDrain: (workspaceId) => {
      drainingWorkspaceIds.add(workspaceId);
      const mount = mountForWorkspace(workspaceId);
      if (!mount) return;
      mount.draining = true;
      mount.workspaceRememberLane.beginDrain();
    },
    cancelWorkspaceDrain: (workspaceId) => {
      drainingWorkspaceIds.delete(workspaceId);
      const mount = mountForWorkspace(workspaceId);
      if (!mount) return;
      mount.draining = false;
      mount.workspaceRememberLane.cancelDrain();
    },
    // 【補足】ワークスペースの残存活動量。acpConnections は確立済み接続数 + initialize 待ちの WS 数、
    // memoryTasks は remember レーンで処理中のタスク数。撤去処理がこれを見て完了を待つ。
    getWorkspaceActivity: (workspaceId) => {
      const mount = mountForWorkspace(workspaceId);
      return {
        acpConnections:
          (mount?.registry.size ?? 0) + (mount?.pendingWebSockets.size ?? 0),
        memoryTasks: mount?.workspaceRememberLane.pendingCount() ?? 0,
      };
    },
    ensureWorkspaceRememberLane: (workspaceId) => {
      // Match every other entry point in this module: after dispose() the
      // resolver's 503 is the right answer, and creating a mount here would
      // leak a dispatcher/registry/lane nothing will ever tear down.
      //
      // 日本語
      // このモジュールの他のすべての入口と揃える: dispose() 後はリゾルバーの 503 が正しい答えであり、
      // ここでマウントを作ると、誰も破棄しないディスパッチャー／レジストリ／レーンがリークしてしまう。
      if (disposed) return undefined;
      const existing = mountForWorkspace(workspaceId);
      if (existing) return existing.workspaceRememberLane;
      const rt = opts.workspaceRegistry?.getByWorkspaceId(workspaceId);
      if (!rt) return undefined;
      const mount = getOrCreateSecondaryMount(rt);
      return mount?.workspaceRememberLane;
    },
    getWorkspaceRememberLane: (workspaceId) =>
      mountForWorkspace(workspaceId)?.workspaceRememberLane,
    commitWorkspaceRemoval: (workspaceId) => {
      const mount = secondaryMounts.get(workspaceId);
      mount?.workspaceRememberLane.dispose();
    },
    // 【補足】ワークスペースのマウントを破棄する。プライマリの場合はマウント自体は残し（従来の `/acp` は
    // 常に存在する）、WS を 1012 で閉じて接続をクリアするだけ（ランタイム再構成）。セカンダリの場合は
    // マウントを表から外し、remember レーン破棄 → WS close → レジストリ破棄を、途中で例外が出ても
    // 後続が必ず実行されるよう try/finally を入れ子にして行う。
    disposeWorkspace: (workspaceId) => {
      drainingWorkspaceIds.delete(workspaceId);
      const mount = mountForWorkspace(workspaceId);
      if (!mount) return;
      if (mount.primary) {
        for (const ws of mount.webSockets) {
          ws.close(1012, 'Workspace runtime reconfigured');
        }
        mount.registry.clear();
        return;
      }
      secondaryMounts.delete(workspaceId);
      try {
        mount.workspaceRememberLane.dispose();
      } finally {
        try {
          for (const ws of mount.webSockets) {
            ws.close(1012, 'Workspace removed');
          }
        } finally {
          mount.registry.dispose();
        }
      }
    },
    // 【補足】全マウントのレジストリのスナップショットを集め、合計値・マウント別の内訳・接続ごとの診断情報
    // （ワークスペース情報を付加）を組み立てる。pre-attach 予算はデーモン全体で 1 つなのでそのまま載せる。
    getSnapshot: () => {
      const perMount = [
        {
          workspaceId: null as string | null,
          primary: true,
          workspaceCwd: primaryMount.workspaceCwd,
          snap: registry.getSnapshot(),
        },
      ];
      for (const [workspaceId, mount] of secondaryMounts) {
        perMount.push({
          workspaceId,
          primary: false,
          workspaceCwd: mount.workspaceCwd,
          snap: mount.registry.getSnapshot(),
        });
      }
      const preAttach = preAttachBudget.snapshot();
      return {
        connectionCount: perMount.reduce(
          (n, m) => n + m.snap.connectionCount,
          0,
        ),
        connectionStreams: perMount.reduce(
          (n, m) => n + m.snap.connectionStreams,
          0,
        ),
        sessionStreams: perMount.reduce((n, m) => n + m.snap.sessionStreams, 0),
        sseStreams: perMount.reduce((n, m) => n + m.snap.sseStreams, 0),
        wsStreams: perMount.reduce((n, m) => n + m.snap.wsStreams, 0),
        pendingClientRequests: perMount.reduce(
          (n, m) => n + m.snap.pendingClientRequests,
          0,
        ),
        bufferedConnectionFrames: perMount.reduce(
          (n, m) => n + m.snap.bufferedConnectionFrames,
          0,
        ),
        bufferedSessionFrames: perMount.reduce(
          (n, m) => n + m.snap.bufferedSessionFrames,
          0,
        ),
        pendingDeliveryFrames: preAttach.pendingDeliveryFrames,
        preAttach,
        mounts: perMount.map((m) => ({
          workspaceId: m.workspaceId,
          primary: m.primary,
          connectionCount: m.snap.connectionCount,
          wsStreams: m.snap.wsStreams,
          preAttachGuardFailures: m.snap.preAttachGuardFailures,
        })),
        connections: perMount.flatMap((mount) =>
          mount.snap.connections.map((connection) => ({
            ...connection,
            workspaceId: mount.workspaceId,
            workspaceCwd: mount.workspaceCwd,
            primary: mount.primary,
          })),
        ),
      };
    },
    attachServer(server: import('node:http').Server) {
      setupWebSocket(server);
    },
    detachServer(server: import('node:http').Server) {
      if (!upgradeServers.delete(server)) return;
      if (upgradeListener) server.removeListener('upgrade', upgradeListener);
      // Closing the listener does not close sockets already upgraded off it.
      // Local Control's disable must actually cut the phone off — leaving a
      // live ACP socket open would mean the pairing token is revoked but the
      // session it opened continues, which is the opposite of what the user
      // asked for. 1001 "going away" is the honest code: the endpoint is
      // disappearing, and clients treat it as non-retryable.
      //
      // 日本語
      // リスナーを閉じても、そこから既にアップグレード済みのソケットは閉じない。Local Control の無効化は
      // 実際にスマートフォンとの接続を断たなければならない — 生きた ACP ソケットを開いたままにすると、ペアリング
      // トークンは取り消されたのに、それで開いたセッションは続いてしまい、ユーザーの求めたことと正反対になる。
      // 1001「going away」が正直なコードである: エンドポイントが消えつつあり、クライアントはこれを再試行不能として扱う。
      // 【注意: 実装との差異】下のコードは client.close(1001) ではなく client.terminate()（close ハンドシェイク無しで
      // ソケットを即時破棄）を呼んでいるため、クライアントは 1001 を受け取らず、異常切断（多くの実装で 1006）として
      // 観測するはず。切断するという目的は果たされている。
      // 【補足】ws ライブラリの非公開フィールド `_socket` から元の TCP ソケットを取り、その server が対象の
      // HTTP サーバーと一致するクライアントだけを切る（他のリスナー経由の接続は残す）。
      if (!wss) return;
      for (const client of wss.clients) {
        const clientSocket = (
          client as unknown as { _socket?: { server?: unknown } }
        )._socket;
        if (clientSocket?.server === server) {
          client.terminate();
        }
      }
    },
  };
}

// 【補足】リクエストヘッダーを 1 つの文字列として取り出す（同名ヘッダーが複数あって配列になった場合は先頭を使う）。
function headerOf(req: Request, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * True when the request's KERNEL-stamped peer address is loopback. Mirrors
 * the REST surface's `detectFromLoopback` (NOT derived from forgeable
 * headers like `X-Forwarded-For`). Replicated here rather than imported
 * from `server.ts` to avoid a server↔acp-http import cycle.
 *
 * 日本語
 * リクエストの、カーネルが付与した接続元アドレスがループバックであれば true。REST 側の `detectFromLoopback` と
 * 同じ（`X-Forwarded-For` のような偽造可能なヘッダーからは導出しない）。`server.ts` から import せずに
 * ここへ複製しているのは、server↔acp-http の循環 import を避けるため。
 * 【補足】こちらは WS アップグレード時の生ソケット用。HTTP リクエスト用は下の isLoopbackReq。
 */
function isLoopbackSocket(socket: Duplex): boolean {
  const addr = (socket as unknown as { remoteAddress?: string }).remoteAddress;
  if (typeof addr !== 'string') return false;
  return (
    addr === '::1' || addr.startsWith('127.') || addr.startsWith('::ffff:127.')
  );
}

function isLoopbackReq(req: Request): boolean {
  const addr = req.socket?.remoteAddress;
  if (typeof addr !== 'string') return false;
  // Match the REST surface's `detectFromLoopback`: the full 127.0.0.0/8
  // range + the IPv4-mapped block, not just three exact literals (a
  // container peer on 127.0.0.2 is legal loopback).
  //
  // 日本語
  // REST 側の `detectFromLoopback` と揃える: 3 つの固定リテラルだけでなく、127.0.0.0/8 の全範囲と
  // IPv4 射影アドレス（`::ffff:127.x`）のブロックも対象にする（127.0.0.2 のコンテナ相手も正当なループバック）。
  return (
    addr === '::1' || addr.startsWith('127.') || addr.startsWith('::ffff:127.')
  );
}
