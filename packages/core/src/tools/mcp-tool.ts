/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバーが公開するツールを、Qwen Code の通常のツール
// （BaseDeclarativeTool）として LLM に提供するためのラッパー DiscoveredMCPTool と、その 1 回の
// 呼び出しを表す DiscoveredMCPToolInvocation を定義する。主な責務:
//   1. 権限: trust 設定に応じた既定の許可（allow/ask）と、確認ダイアログの詳細生成
//   2. 実行: MCP の tools/call を呼び出し（進捗通知・タイムアウト・中断シグナル対応）、
//      接続断なら再接続して安全な場合だけ再実行（replay）する
//   3. 結果変換: MCP のコンテンツブロック（text/image/audio/resource/resource_link）を
//      Gemini 形式の Part[]（LLM 向け）と表示用文字列（UI 向け）に変換し、大きすぎる出力を切り詰める
//   4. MCP Apps: ツールに UI リソース（text/html;profile=mcp-app）があれば読み込み、UI 表示用に渡す
// 生成元: packages/core/src/tools/mcp-client.ts（ツールのディスカバリー時に DiscoveredMCPTool を作り
// ToolRegistry に登録する）。実行は packages/core/src/core/coreToolScheduler.ts が build() → execute() で行う。

import { measureToolOutput } from './tool-output-size.js';
import { safeJsonStringify } from '../utils/safeJsonStringify.js';
import type {
  ToolCallConfirmationDetails,
  ToolInvocation,
  ToolMcpConfirmationDetails,
  ToolResult,
  ToolResultDisplay,
  ToolConfirmationPayload,
  McpToolProgressData,
  McpAppResultDisplay,
  McpAppResourceCsp,
  McpAppResourcePermissions,
  McpAppToolResult,
  ToolConfirmationOutcome,
} from './tools.js';
import type { PermissionDecision } from '../permissions/types.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import type { CallableTool, FunctionCall, Part } from '@google/genai';
import { StructuredToolError, ToolErrorType } from './tool-error.js';
import type { Config, MCPServerConfig } from '../config/config.js';
import { BUNDLED_GENERATED_UI_URI } from '../config/generated-ui.js';
import { truncateToolOutput } from './truncation.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  clampInlineMediaPart,
  getMaxInlineMediaBytes,
  TOOL_RESULT_MEDIA_REMEDY,
} from '../core/inlineMediaLimit.js';
import {
  boundImageBuffer,
  ImageViewError,
  sniffBoundableImageMime,
} from '../utils/image-view.js';
import { getErrorMessage, isAbortError } from '../utils/errors.js';
import {
  getAllMCPServerStatuses,
  getMCPServerStatus,
  MCPServerStatus,
} from './mcp-status.js';
import {
  getInvocationContext,
  INVOCATION_CONTEXT_META_KEY,
} from '../utils/invocation-context.js';
import {
  generateLegacyMcpToolName,
  LEGACY_REDUCTION_HEAD_LENGTH,
  normalizeToolNameForProvider,
} from '../utils/tool-name-utils.js';
import { buildMcpClassifierInput } from './mcp-classifier-input.js';
import {
  boundedAppLimit,
  effectiveAppResourceTimeoutMs,
  MCP_APP_RESOURCE_MAX_BYTES_CEILING,
  MCP_APP_RESOURCE_MAX_BYTES_DEFAULT,
  MCP_APP_RESOURCE_TIMEOUT_DEFAULT_MS,
  MCP_APP_RESOURCE_TIMEOUT_MAX_MS,
  MCP_APP_RESOURCE_TIMEOUT_MIN_MS,
} from './mcp-app-resource-limits.js';

const debugLogger = createDebugLogger('MCP_TOOL');

/**
 * The dead-session responses an HTTP server emits right after a restart: it
 * comes back with a fresh `mcp-session-id` space and answers our stale id
 * with a `-32001` whose message phrases the session as not found /
 * terminated / expired. TWO decision sites must agree on exactly these
 * variants and both consume this single pattern:
 *
 *  - `MCP_CONNECTION_ERROR_PATTERNS` below (drives `shouldAttemptReconnect`)
 *  - the execution-timeout carve-out in `isExecutionTimeoutFailure`
 *
 * A divergence between the two would misroute a covered variant — either
 * into a hard EXECUTION_TIMEOUT the user has to retry by hand (carve-out
 * narrower than the matcher) or past the reconnect matcher (matcher narrower
 * than the carve-out). Keep this the single source of truth.
 *
 * 日本語
 * HTTP サーバーが再起動直後に返す「セッション消失（dead-session）」応答: サーバーは新しい `mcp-session-id`
 * 空間で戻ってきて、こちらの古い ID に対して、セッションが not found / terminated / expired であると表現する
 * メッセージ付きの `-32001` を返す。2 つの判断箇所がまさにこの変種について一致している必要があり、
 * どちらもこの 1 つのパターンを使う:
 *
 *  - 下の `MCP_CONNECTION_ERROR_PATTERNS`（`shouldAttemptReconnect` を駆動する）
 *  - `isExecutionTimeoutFailure` での実行タイムアウトの除外規則
 *
 * 両者が食い違うと、対象の変種が誤った経路に流れる — 除外規則の方が狭ければ、ユーザーが手動で再試行しなければ
 * ならない確定的な EXECUTION_TIMEOUT に、マッチャーの方が狭ければ再接続マッチャーをすり抜ける。
 * これを唯一の正とすること。
 */
const MCP_DEAD_SESSION_ERROR_PATTERN =
  /session (not found|terminated|expired)/i;

// 【補足】エラーメッセージがこれらのいずれかに一致すると「接続断」とみなし、再接続を試みる
// （shouldAttemptReconnect() で使用）。
const MCP_CONNECTION_ERROR_PATTERNS = [
  /ECONNREFUSED/i,
  /ENOTFOUND/i,
  /ECONNRESET/i,
  /ETIMEDOUT/i,
  /connection (closed|lost)/i,
  /not connected/i,
  /disconnected/i,
  /transport closed/i,
  // The server no longer knows our session id (see
  // `MCP_DEAD_SESSION_ERROR_PATTERN`) — the canonical failure right after an
  // HTTP server restart. Reconnect (a fresh `initialize`) is the remedy.
  // 日本語
  // サーバーがこちらのセッション ID をもう知らない（`MCP_DEAD_SESSION_ERROR_PATTERN` 参照）— HTTP サーバー
  // 再起動直後の典型的な失敗。再接続（新しい `initialize`）が対処法。
  MCP_DEAD_SESSION_ERROR_PATTERN,
];
// The MCP SDK's generic `RequestTimeout` code. It is emitted for both
// client-configured timeouts (`timeout` / `resetTimeoutOnProgress`) and
// server-side timeouts, so both collapse into a single EXECUTION_TIMEOUT
// classification here.
// 日本語
// MCP SDK の汎用的な `RequestTimeout` コード。クライアント側で設定したタイムアウト（`timeout` /
// `resetTimeoutOnProgress`）とサーバー側のタイムアウトの両方で発行されるので、ここではどちらも 1 つの
// EXECUTION_TIMEOUT 分類にまとめる。
const MCP_REQUEST_TIMEOUT_CODE = -32001;

// Structural dead-session signal. Per the MCP spec, an HTTP server that no
// longer recognizes a request's `mcp-session-id` (the canonical state right
// after a restart) MUST answer the POST with 404; the SDK surfaces that as
// a `StreamableHTTPError` whose `code` is the HTTP status. The prose a
// server wraps the 404 in is NOT spec-pinned — "Unknown session" is just as
// dead as "Session not found" — so the structural code must trigger
// recovery on its own, alongside `MCP_DEAD_SESSION_ERROR_PATTERN` (which
// only covers enumerated phrasings) (issue #9944).
// 日本語
// 構造的なセッション消失のシグナル。MCP 仕様では、リクエストの `mcp-session-id` をもう認識しない HTTP サーバー
// （再起動直後の典型的な状態）は POST に 404 で応答しなければならない（MUST）。SDK はそれを `code` が HTTP
// ステータスである `StreamableHTTPError` として表面化させる。サーバーが 404 に添える文言は仕様で固定されていない
// — "Unknown session" も "Session not found" と同じくセッション消失である — ので、列挙した言い回ししか
// カバーしない `MCP_DEAD_SESSION_ERROR_PATTERN` と並んで、この構造的なコード単独でも復旧を起動しなければ
// ならない（issue #9944）。
const MCP_DEAD_SESSION_HTTP_CODE = 404;

// 【補足】エラーオブジェクトの code が -32001（JSON-RPC の RequestTimeout）かを構造的に判定する。
// `'code' in error` は「プロパティが存在するか」の実行時チェックで、型の絞り込みにも使われる。
function isMcpRequestTimeout(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === MCP_REQUEST_TIMEOUT_CODE
  );
}

// The v2 SDK (`@modelcontextprotocol/client`) reports its own request
// timeouts as `SdkError` with a string code, never as JSON-RPC `-32001` —
// that code now only ever arrives from the server, so attributing it to the
// host's own limit misstates the failure. Structural check (like
// `isMcpRequestTimeout`) to keep the SDK import contained in mcp-client.ts.
// 日本語
// v2 SDK（`@modelcontextprotocol/client`）は自身のリクエストタイムアウトを、JSON-RPC の `-32001` ではなく
// 文字列コード付きの `SdkError` として報告する — したがって `-32001` は今やサーバーからしか届かず、それを
// ホスト側の制限によるものとみなすと失敗の説明を誤る。SDK の import を mcp-client.ts に閉じ込めておくため、
// （`isMcpRequestTimeout` と同様に）構造的にチェックする。
const MCP_SDK_REQUEST_TIMEOUT_CODE = 'REQUEST_TIMEOUT';

function isMcpSdkRequestTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'SdkError' &&
    (error as { code?: unknown }).code === MCP_SDK_REQUEST_TIMEOUT_CODE
  );
}

// 【補足】エラーの code が HTTP 404（セッション消失）かを判定する。
function isMcpDeadSessionHttpError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === MCP_DEAD_SESSION_HTTP_CODE
  );
}

/**
 * A `-32001` rejection only tells us the request never got a response. That is
 * a genuine execution timeout while the transport is believed healthy, but
 * when the server is known to be DISCONNECTED the same code just means the
 * connection died mid-request — which `handleReconnectOnError` can still
 * recover from by reconnecting and retrying. Classifying that as
 * EXECUTION_TIMEOUT would turn a recoverable transport failure into a hard
 * error the user has to retry by hand.
 *
 * Deliberately checks for a *recorded* DISCONNECTED rather than
 * `getMCPServerStatus(...) !== CONNECTED`: that getter reports DISCONNECTED
 * for servers it has never seen, so the simpler comparison would misroute
 * every timeout from a server whose status was never registered. Default to
 * "timeout" and only divert on positive evidence the transport is dead.
 *
 * 日本語
 * `-32001` での拒否は「リクエストに応答が無かった」ことしか教えてくれない。トランスポートが健全だと
 * 思われている間なら本物の実行タイムアウトだが、サーバーが DISCONNECTED だと分かっている場合、同じコードは
 * リクエストの途中で接続が切れたことを意味するにすぎない — その場合 `handleReconnectOnError` が再接続と
 * 再試行で復旧できる。それを EXECUTION_TIMEOUT と分類すると、復旧可能なトランスポート障害が、ユーザーが手動で
 * 再試行しなければならない確定的なエラーに変わってしまう。
 *
 * `getMCPServerStatus(...) !== CONNECTED` ではなく、「記録された」DISCONNECTED を意図的にチェックしている:
 * そのゲッターは一度も見たことのないサーバーにも DISCONNECTED を返すため、単純な比較だと状態が一度も登録
 * されていないサーバーからのタイムアウトをすべて誤った経路に流してしまう。既定は「タイムアウト」とし、
 * トランスポートが死んでいるという積極的な証拠がある場合だけ振り分けを変える。
 */
function isExecutionTimeoutFailure(
  error: unknown,
  serverName: string,
  signal: AbortSignal,
): boolean {
  // A `-32001` that lands while the parent signal is aborted is the SDK's
  // abort rejection (forwarded by createParentAbortRace) or a timeout that
  // raced with a cancel. Classifying it as EXECUTION_TIMEOUT would count a
  // user cancellation against the timeout SLI, so the abort side wins.
  // 日本語
  // 親シグナルが中断済みの間に届いた `-32001` は、SDK の中断による拒否（createParentAbortRace が転送）か、
  // キャンセルと競合したタイムアウトである。EXECUTION_TIMEOUT と分類するとユーザーのキャンセルがタイムアウトの
  // SLI（サービスレベル指標）に計上されてしまうので、中断の側を優先する。
  if (signal.aborted) return false;
  if (!isMcpRequestTimeout(error)) return false;
  // `-32001` doubles as the server's dead-session response code when it no
  // longer recognizes our `mcp-session-id` (typical right after an HTTP
  // server restart). That is a dead connection `handleReconnectOnError` can
  // repair, not an execution timeout — without this carve-out the error
  // would be reported as a timeout whenever the client-side status has not
  // flipped to DISCONNECTED yet (e.g. servers that keep no GET SSE stream),
  // and the reconnect path would never run (issue #9944). Consumes the same
  // `MCP_DEAD_SESSION_ERROR_PATTERN` as `MCP_CONNECTION_ERROR_PATTERNS` so
  // the reconnect matcher and this carve-out can never drift apart.
  // 日本語
  // `-32001` は、サーバーがこちらの `mcp-session-id` をもう認識しないときのセッション消失応答コードも兼ねる
  // （HTTP サーバー再起動直後に典型的）。それは `handleReconnectOnError` が修復できる切れた接続であって実行
  // タイムアウトではない — この除外規則が無いと、クライアント側の状態がまだ DISCONNECTED に変わっていない場合
  // （例: GET の SSE ストリームを保持しないサーバー）には常にタイムアウトとして報告され、再接続経路が一度も
  // 走らなかった（issue #9944）。再接続マッチャーとこの除外規則が決してずれないよう、
  // `MCP_CONNECTION_ERROR_PATTERNS` と同じ `MCP_DEAD_SESSION_ERROR_PATTERN` を使う。
  if (MCP_DEAD_SESSION_ERROR_PATTERN.test(getErrorMessage(error))) {
    return false;
  }
  const statuses = getAllMCPServerStatuses();
  return !(
    statuses.has(serverName) &&
    statuses.get(serverName) === MCPServerStatus.DISCONNECTED
  );
}

// 【補足】親の中断シグナル（AbortSignal）による結果を、SDK からの通常の結果/例外と区別するための目印。
// Symbol は一意な値なので、MCP サーバーの返す任意のオブジェクトと衝突しない。
const PARENT_ABORT_OUTCOME = Symbol('parent_abort_outcome');

type ParentAbortOutcome = {
  [PARENT_ABORT_OUTCOME]: true;
  reason: unknown;
};

function createToolCallAbortError(): Error {
  return Object.assign(new Error('Tool call aborted'), { name: 'AbortError' });
}

function isParentAbortOutcome(value: unknown): value is ParentAbortOutcome {
  return (
    typeof value === 'object' && value !== null && PARENT_ABORT_OUTCOME in value
  );
}

// 【補足】ツール呼び出しの Promise と Promise.race で競わせるための「中断時に resolve する Promise」を作る。
// signal が abort されると ParentAbortOutcome で resolve し、forwardAbort で SDK 側の呼び出しにも中断を伝える。
// dispose() でリスナーを外す（呼び出し完了後のリスナーのリーク防止）。
function createParentAbortRace(
  signal: AbortSignal,
  forwardAbort?: (reason: unknown) => void,
): {
  promise: Promise<ParentAbortOutcome>;
  dispose: () => void;
} {
  let onAbort: (() => void) | undefined;
  const promise = new Promise<ParentAbortOutcome>((resolve) => {
    onAbort = () => {
      const reason = createToolCallAbortError();
      // Freeze the parent outcome before forwarding to the SDK, whose abort
      // rejection uses the same -32001 code as a genuine request timeout.
      // Ordering-safe: resolve() queues its Promise.race reaction as a
      // microtask before forwardAbort triggers the SDK rejection, so the
      // parent outcome always wins the race.
      // 日本語
      // SDK に中断を転送する前に、親側の結果を確定させる。SDK の中断による拒否は本物のリクエストタイムアウトと
      // 同じ -32001 コードを使うため。順序の安全性: resolve() は forwardAbort が SDK の拒否を引き起こすより前に
      // Promise.race の反応をマイクロタスクとしてキューに積むので、親側の結果が常に race に勝つ。
      resolve({ [PARENT_ABORT_OUTCOME]: true, reason });
      forwardAbort?.(reason);
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });

  return {
    promise,
    dispose: () => {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    },
  };
}

type ToolParams = Record<string, unknown>;

/**
 * Minimal interface for the raw MCP Client's callTool method.
 * This avoids a direct import of the MCP SDK in this file,
 * keeping the dependency contained in mcp-client.ts.
 *
 * 日本語
 * 生の MCP Client の callTool メソッドに対する最小限のインターフェース。
 * このファイルで MCP SDK を直接 import せず、依存を mcp-client.ts に閉じ込めておくためのもの。
 * 【補足】TypeScript は構造的型付け（structural typing）なので、SDK の Client クラスが implements を
 * 宣言していなくても、同じ形のメソッドを持っていればこの型として渡せる（Java の名前的型付けとの違い）。
 */
export interface McpDirectClient {
  callTool(
    params: {
      name: string;
      arguments?: Record<string, unknown>;
      _meta?: Record<string, unknown>;
    },
    options?: {
      onprogress?: (progress: {
        progress: number;
        total?: number;
        message?: string;
      }) => void;
      timeout?: number;
      signal?: AbortSignal;
    },
  ): Promise<McpCallToolResult>;
  readResource?(
    params: { uri: string },
    options?: { timeout?: number; signal?: AbortSignal },
  ): Promise<McpReadResourceResult>;
}

/** The result shape returned by MCP SDK Client.callTool(). （MCP SDK の Client.callTool() が返す結果の形） */
type McpCallToolResult = McpAppToolResult;

// 【補足】resources/read の結果の形。`[key: string]: unknown` はインデックスシグネチャで、
// 宣言以外の任意のプロパティも許す（仕様拡張に備えて緩く受ける）。
interface McpReadResourceResult {
  contents: Array<{
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
    _meta?: Record<string, unknown>;
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}

// 【補足】MCP Apps（ツールが UI を持つ拡張）の UI リソースとして認める MIME タイプ。
const MCP_APP_RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';

// `extensionName`/`scope` ride along so a limit warning can name the source
// that actually declares the server — a `mcpServers.<name>` settings path is
// destructive advice for an extension-declared server (a same-named settings
// entry replaces the whole server object) and ineffective for a project one.
// `timeout` is the raw written value: `mcpTimeout` arrives already defaulted
// (`timeout ?? MCP_DEFAULT_TIMEOUT_MSEC`), so only this field tells a written
// server `timeout` apart from the default.
// 日本語
// `extensionName`/`scope` も一緒に持たせ、制限に関する警告が、実際にサーバーを宣言している設定元を示せる
// ようにする — 拡張機能が宣言したサーバーに `mcpServers.<name>` という設定パスを案内すると破壊的な助言になり
// （同名の設定エントリがサーバーのオブジェクト全体を置き換える）、プロジェクトのサーバーには効果がない。
// `timeout` は書かれたままの生の値: `mcpTimeout` は既定値適用済み（`timeout ?? MCP_DEFAULT_TIMEOUT_MSEC`）で
// 届くので、サーバーに `timeout` が書かれているのか既定値なのかはこのフィールドでしか区別できない。
// 【補足】`Pick<T, 'a' | 'b'>` は T から指定したプロパティだけを取り出した型を作るユーティリティ型。
type McpAppResourceLimits = Pick<
  MCPServerConfig,
  | 'appResourceMaxBytes'
  | 'appResourceTimeoutMs'
  | 'extensionName'
  | 'scope'
  | 'timeout'
>;

// Discriminated union for MCP Content Blocks to ensure type safety.
// 日本語
// 型安全性を確保するための、MCP コンテンツブロックの判別可能なユニオン型（discriminated union）。
// 【補足】共通の `type` プロパティの値で分岐すると（switch (block.type)）、各 case 内で型が自動的に
// 絞り込まれる。Java の sealed interface + パターンマッチに近い。
type McpTextBlock = {
  type: 'text';
  text: string;
};

type McpMediaBlock = {
  type: 'image' | 'audio';
  mimeType: string;
  data: string;
};

type McpResourceBlock = {
  type: 'resource';
  resource: {
    text?: string;
    blob?: string;
    mimeType?: string;
  };
};

type McpResourceLinkBlock = {
  type: 'resource_link';
  uri: string;
  title?: string;
  name?: string;
};

type McpContentBlock =
  | McpTextBlock
  | McpMediaBlock
  | McpResourceBlock
  | McpResourceLinkBlock;

/**
 * MCP Tool Annotations as defined in the MCP specification.
 * These provide hints about a tool's behavior to help clients make decisions
 * about tool approval and safety.
 *
 * 日本語
 * MCP 仕様で定義されたツールのアノテーション。ツールの振る舞いについてのヒントを提供し、クライアントが
 * ツールの承認や安全性について判断するのを助ける。
 * 【補足】readOnlyHint=読み取り専用、destructiveHint=破壊的変更あり、idempotentHint=冪等、
 * openWorldHint=外部世界（ネットワーク等）とやり取りする。いずれもサーバーの自己申告にすぎない。
 * このファイルでは readOnlyHint / idempotentHint が「再接続後に再実行して安全か」の判断に使われる。
 */
export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

// 【補足】MCP ツールの「1 回の呼び出し」を表すクラス。DiscoveredMCPTool.createInvocation() で
// LLM が指定した引数（params）ごとに生成され、coreToolScheduler が権限確認 → execute() を行う。
// retryCount は再接続後の再実行の回数で、MAX_RECONNECT_RETRIES に達したら諦める。
class DiscoveredMCPToolInvocation extends BaseToolInvocation<
  ToolParams,
  ToolResult
> {
  private static readonly MAX_RECONNECT_RETRIES = 3;
  private static readonly UNSAFE_REPLAY_ERROR_MESSAGE =
    'MCP tool execution may have completed before the connection failed. Automatic replay was skipped because the call could not be verified as safe to replay. Do not retry automatically; verify the outcome before trying again.';

  constructor(
    private readonly mcpTool: CallableTool,
    readonly serverName: string,
    readonly serverToolName: string,
    readonly displayName: string,
    readonly registeredToolName: string,
    readonly permissionAliases: readonly string[],
    readonly trust?: boolean,
    params: ToolParams = {},
    private readonly cliConfig?: Config,
    private readonly mcpClient?: McpDirectClient,
    private readonly mcpTimeout?: number,
    private readonly mcpToolIdleTimeoutMs?: number,
    private readonly annotations?: McpToolAnnotations,
    private readonly allowInvocationContext: boolean = false,
    private readonly appResourceUri?: string,
    private readonly appResourceUi?: Record<string, unknown>,
    private readonly retryCount: number = 0,
    private readonly appResourceLimits?: McpAppResourceLimits,
    private readonly onAppResult?: (result: McpAppToolResult) => void,
  ) {
    super(params);
  }

  /**
   * The producer-carried identity permission matchers read the server
   * boundary from; see {@link ToolInvocation.mcpIdentity}.
   *
   * 日本語
   * 権限マッチャーがサーバーの境界を読み取るための、生成側が持つ識別情報。
   * {@link ToolInvocation.mcpIdentity} を参照。
   */
  get mcpIdentity(): { serverName: string; serverToolName: string } {
    return { serverName: this.serverName, serverToolName: this.serverToolName };
  }

  /**
   * MCP tool default permission based on trust:
   * - trust: true in a trusted folder → 'allow' (server explicitly trusted by user config)
   * - All other MCP tools → 'ask'
   *
   * 日本語
   * trust に基づく MCP ツールの既定の権限:
   * - 信頼済みフォルダで trust: true → 'allow'（ユーザー設定でサーバーが明示的に信頼されている）
   * - それ以外の MCP ツール → 'ask'（実行前にユーザーへ確認）
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    // MCP servers explicitly marked as trusted bypass confirmation,
    // but only when the workspace folder is also trusted (security gate).
    // 日本語
    // 明示的に trusted とされた MCP サーバーは確認を省略するが、ワークスペースのフォルダも信頼されている
    // 場合に限る（セキュリティ上の関門）。
    if (this.trust === true && this.cliConfig?.isTrustedFolder()) {
      return 'allow';
    }
    return 'ask';
  }

  /**
   * Constructs confirmation dialog details for an MCP tool call.
   * （MCP ツール呼び出しの確認ダイアログの詳細を組み立てる。permissionRules には登録名を入れ、
   * 「常に許可」を選んだときの永続化ルールとして coreToolScheduler / 権限マネージャーが使う）
   */
  override async getConfirmationDetails(
    _abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    const permissionRule = this.registeredToolName;

    const confirmationDetails: ToolMcpConfirmationDetails = {
      type: 'mcp',
      title: 'Confirm MCP Tool Execution',
      serverName: this.serverName,
      toolName: this.serverToolName,
      toolDisplayName: this.displayName,
      permissionRules: [permissionRule],
      onConfirm: async (
        _outcome: ToolConfirmationOutcome,
        _payload?: ToolConfirmationPayload,
      ) => {
        // No-op: persistence is handled by coreToolScheduler via PM rules
        // （何もしない: 永続化は coreToolScheduler が権限マネージャー（PM）のルールで行う）
      },
    };
    return confirmationDetails;
  }

  // 【補足】サーバーへの再接続を試みる。ToolRegistry.discoverToolsForServer() で当該サーバーのツールを
  // 削除・再ディスカバリーし（第 2 引数 reconnect は App 呼び出しのときだけ true で、プールモードでは
  // McpClientManager がプールエントリを再起動する）、ensureTool() で同じ登録名の新しい DiscoveredMCPTool を
  // 取り直して返す。
  // 失敗時は例外を投げずに null を返す（呼び出し元が元のエラーを投げ直す）。
  private async attemptReconnect(): Promise<DiscoveredMCPTool | null> {
    if (!this.cliConfig) {
      return null;
    }

    try {
      debugLogger.info(
        `Attempting to reconnect MCP server '${this.serverName}'...`,
      );
      const toolRegistry = this.cliConfig.getToolRegistry();
      await toolRegistry.discoverToolsForServer(
        this.serverName,
        this.onAppResult !== undefined,
      );

      const newTool = await toolRegistry.ensureTool(this.registeredToolName);
      if (newTool instanceof DiscoveredMCPTool) {
        debugLogger.info(
          `Successfully reconnected to MCP server '${this.serverName}'`,
        );
        return newTool;
      }
      return null;
    } catch (error) {
      debugLogger.error(
        `Failed to reconnect MCP server '${this.serverName}': ${error}`,
      );
      return null;
    }
  }

  // 【補足】ツール実行のエラー時に呼ばれ、接続断なら再接続して（安全な場合だけ）再実行する。
  // 判定の流れ:
  //   1. 中断済み / 接続エラーでない / cliConfig なし → 元のエラーを投げる
  //   2. 再実行が安全でない（canSafelyReplay() が false）→ 次回の呼び出しのために再接続だけ行い、
  //      「完了していた可能性がある」旨のエラーを投げる（副作用の二重適用を防ぐ）
  //   3. リトライ回数に余裕があれば再接続し、新しいツールで Invocation を作り直して再帰的に execute()
  //   4. それでもだめなら元のエラーを投げる
  private async handleReconnectOnError(
    error: unknown,
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
  ): Promise<ToolResult> {
    debugLogger.error(`MCP server error '${this.serverName}': ${error}`);

    if (signal.aborted) {
      throw error;
    }

    if (!this.shouldAttemptReconnect(error)) {
      throw error;
    }

    if (!this.cliConfig) {
      throw error;
    }

    if (!this.canSafelyReplay()) {
      // This specific call cannot be auto-replayed — its outcome is ambiguous
      // and re-running it could apply the side effect twice. The dead
      // connection itself is still repairable though: re-initialize the
      // server session and reload the tool registry so the NEXT call does not
      // inherit the stale session (issue #9944). Pre-fix, tools without
      // `readOnlyHint`/`idempotentHint` annotations never reached
      // `attemptReconnect`, so an HTTP server that restarted with a new
      // `mcp-session-id` stayed unusable until a full session restart.
      // Best-effort: if the reconnect fails we throw the same error as
      // before.
      // 日本語
      // この呼び出しは自動で再実行できない — 結果が曖昧で、再実行すると副作用が二重に適用されうる。
      // ただし切れた接続そのものは修復可能: サーバーのセッションを再初期化してツールレジストリを読み直し、
      // 「次の」呼び出しが古いセッションを引き継がないようにする（issue #9944）。修正前は、
      // `readOnlyHint`/`idempotentHint` アノテーションの無いツールは `attemptReconnect` に到達しなかったため、
      // 新しい `mcp-session-id` で再起動した HTTP サーバーはセッション全体を再起動するまで使えなかった。
      // ベストエフォート: 再接続に失敗しても、以前と同じエラーを投げる。
      await this.attemptReconnect();
      throw new Error(DiscoveredMCPToolInvocation.UNSAFE_REPLAY_ERROR_MESSAGE);
    }

    if (this.retryCount < DiscoveredMCPToolInvocation.MAX_RECONNECT_RETRIES) {
      debugLogger.info(
        `Reconnection attempt ${this.retryCount + 1}/${DiscoveredMCPToolInvocation.MAX_RECONNECT_RETRIES} for MCP server '${this.serverName}'`,
      );
      const newTool = await this.attemptReconnect();
      if (newTool) {
        // 【補足】`newTool['mcpTool']` のようなブラケット記法は private メンバーへのアクセスで、
        // TypeScript の private チェックを（意図的に）すり抜ける書き方。【推測】同じファイル内の密結合な
        // クラス同士なので、getter を増やさずに済ませている。
        // 注意: onAppResult は渡していないが、App 呼び出しのエラーは executeWithDirectClient の catch 内で
        // 別処理され、この関数には来ない。
        const newInvocation = new DiscoveredMCPToolInvocation(
          newTool['mcpTool'],
          this.serverName,
          this.serverToolName,
          this.displayName,
          newTool.name,
          newTool.permissionAliases,
          newTool.trust,
          this.params,
          this.cliConfig,
          newTool['mcpClient'],
          newTool['mcpTimeout'],
          this.mcpToolIdleTimeoutMs,
          newTool.annotations,
          newTool['allowInvocationContext'] === true,
          newTool['appResourceUri'],
          newTool.appResourceUi,
          this.retryCount + 1,
          newTool.appResourceLimits,
        );
        if (!newInvocation.canSafelyReplay()) {
          throw new Error(
            DiscoveredMCPToolInvocation.UNSAFE_REPLAY_ERROR_MESSAGE,
          );
        }
        return newInvocation.execute(signal, updateOutput);
      }
    } else if (
      this.retryCount >= DiscoveredMCPToolInvocation.MAX_RECONNECT_RETRIES
    ) {
      debugLogger.error(
        `Max reconnection attempts (${DiscoveredMCPToolInvocation.MAX_RECONNECT_RETRIES}) reached for MCP server '${this.serverName}'`,
      );
    }

    throw error;
  }

  // 【補足】再接続後に同じ呼び出しを自動で再実行（replay）してよいかの判定。条件:
  //   - サーバーが trust: true、かつワークスペースが信頼済みフォルダ、かつアノテーションがある
  //   - readOnlyHint=true でも destructiveHint=true や idempotentHint=false と矛盾する申告なら不可
  //   - idempotentHint=true（冪等）または readOnlyHint=true（読み取り専用）なら可
  // 信頼されていないサーバーの自己申告は信用しない、という安全側の設計。
  private canSafelyReplay(): boolean {
    if (
      this.trust !== true ||
      this.cliConfig?.isTrustedFolder() !== true ||
      !this.annotations
    ) {
      return false;
    }

    if (
      this.annotations.readOnlyHint === true &&
      (this.annotations.destructiveHint === true ||
        this.annotations.idempotentHint === false)
    ) {
      return false;
    }

    return (
      this.annotations.idempotentHint === true ||
      this.annotations.readOnlyHint === true
    );
  }

  // 【補足】エラーが「再接続すべき接続断」かを判定する。中断エラーは対象外。状態が DISCONNECTED、
  // HTTP 404（セッション消失）、または接続エラーの文言パターンに一致すれば true。
  private shouldAttemptReconnect(error: unknown): boolean {
    if (isAbortError(error)) {
      return false;
    }

    // An executor-boundary guard authorizes one concrete invocation attempt.
    // A transport error is ambiguous: the MCP server may have applied the
    // side effect before its response was lost. Reusing the original allow
    // decision for an internal reconnect would turn one authorization into
    // multiple execution attempts. App calls only repair and never replay.
    // 日本語
    // 実行境界のガード（tool invocation guard）は、具体的な 1 回の呼び出しの試行を承認するものである。
    // トランスポートエラーは曖昧で、応答が失われる前に MCP サーバーが副作用を適用済みかもしれない。
    // 内部の再接続で元の許可判断を使い回すと、1 回の承認が複数回の実行試行に化けてしまう。
    // App の呼び出しは修復だけで、再実行は決してしない。
    if (!this.onAppResult && this.cliConfig?.getToolInvocationGuard?.()) {
      return false;
    }

    if (getMCPServerStatus(this.serverName) === MCPServerStatus.DISCONNECTED) {
      return true;
    }

    // Spec-pinned structural signal: HTTP 404 on the session POST means the
    // server no longer knows our `mcp-session-id`, regardless of the prose
    // it wrapped the 404 in — the patterns below only cover enumerated
    // phrasings (issue #9944).
    // 日本語
    // 仕様で定められた構造的シグナル: セッションの POST に対する HTTP 404 は、404 に添えられた文言に関係なく、
    // サーバーがこちらの `mcp-session-id` をもう知らないことを意味する — 下のパターンは列挙した言い回ししか
    // カバーしない（issue #9944）。
    if (isMcpDeadSessionHttpError(error)) {
      return true;
    }

    const message = getErrorMessage(error);
    return MCP_CONNECTION_ERROR_PATTERNS.some((pattern) =>
      pattern.test(message),
    );
  }

  // 【補足】ツール実行の入口。coreToolScheduler から呼ばれる。signal はユーザーのキャンセル（Esc 等）、
  // updateOutput は実行中の進捗を UI に流すためのコールバック。
  async execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
  ): Promise<ToolResult> {
    // 【補足】同梱の Generated UI サーバーが、このセッションで無効化されている場合は実行させない。
    if (
      this.cliConfig?.isBundledGeneratedUiServer?.(this.serverName) &&
      !this.cliConfig.getBundledGeneratedUiStatus().enabled
    ) {
      throw new Error('Bundled Generated UI is unavailable for this session.');
    }
    // Use direct MCP client if available (supports progress notifications),
    // otherwise fall back to the @google/genai mcpToTool wrapper.
    // 日本語
    // 使えるなら直接の MCP クライアントを使い（進捗通知に対応）、そうでなければ @google/genai の
    // mcpToTool ラッパーにフォールバックする。
    if (this.mcpClient) {
      return this.executeWithDirectClient(signal, updateOutput);
    }
    if (this.onAppResult) {
      throw new Error('MCP App tool calls require a direct MCP client.');
    }
    return this.executeWithCallableTool(signal);
  }

  /**
   * Execute using the raw MCP SDK Client, which supports progress
   * notifications via the onprogress callback. This enables real-time
   * streaming of progress updates to the user during long-running
   * MCP tool calls (e.g., browser automation).
   *
   * 日本語
   * onprogress コールバックによる進捗通知に対応した、生の MCP SDK Client を使って実行する。
   * 長時間かかる MCP ツール呼び出し（例: ブラウザ自動操作）の間、進捗をリアルタイムにユーザーへ流せる。
   *
   * 【補足】3 種類の打ち切りを組み合わせている:
   *   - 親の中断（ユーザーのキャンセル）: createParentAbortRace で callTool と競わせ、SDK にも転送
   *   - アイドルタイムアウト（mcpToolIdleTimeoutMs）: 進捗通知が来るたびにリセットされる無応答タイマー
   *   - リクエストタイムアウト（mcpTimeout）: SDK の callTool の timeout オプション
   * AbortSignal.any([...]) は複数のシグナルのどれかが中断されると中断される合成シグナルを作る。
   */
  private async executeWithDirectClient(
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
  ): Promise<ToolResult> {
    if (signal.aborted) {
      throw createToolCallAbortError();
    }

    // Create an AbortController for idle timeout
    // （アイドルタイムアウト用の AbortController を作る）
    const idleTimeoutController = new AbortController();
    const parentAbortController = new AbortController();
    const parentAbortRace = createParentAbortRace(signal, (reason) => {
      parentAbortController.abort(reason);
    });
    let idleTimeoutId: ReturnType<typeof setTimeout> | undefined;
    let idleTimeoutWon = false;

    // Combine the external signal with our idle timeout controller
    // （外部のシグナルとアイドルタイムアウトのコントローラーを合成する）
    const combinedSignal = AbortSignal.any([
      parentAbortController.signal,
      idleTimeoutController.signal,
    ]);

    const resetIdleTimeout = () => {
      if (idleTimeoutId) {
        clearTimeout(idleTimeoutId);
      }
      if (this.mcpToolIdleTimeoutMs && this.mcpToolIdleTimeoutMs > 0) {
        const timer = setTimeout(() => {
          if (signal.aborted) {
            return;
          }
          idleTimeoutWon = true;
          const error = new Error(
            `MCP tool '${this.serverToolName}' on server '${this.serverName}' ` +
              `did not respond within ${this.mcpToolIdleTimeoutMs}ms idle timeout`,
          );
          error.name = 'AbortError';
          idleTimeoutController.abort(error);
        }, this.mcpToolIdleTimeoutMs);
        timer.unref();
        idleTimeoutId = timer;
      }
    };

    try {
      // Start the idle timeout
      // （アイドルタイムアウトを開始する）
      resetIdleTimeout();

      // 【補足】サーバー設定で許可されている場合のみ、セッション ID やプロンプト ID などの呼び出し文脈を
      // MCP リクエストの `_meta` に載せてサーバーへ渡す（許可が無ければ情報を漏らさない）。
      const invocationContext = this.allowInvocationContext
        ? getInvocationContext()
        : undefined;
      const callPromise = this.mcpClient!.callTool(
        {
          name: this.serverToolName,
          arguments: this.params as Record<string, unknown>,
          ...(invocationContext
            ? {
                _meta: {
                  [INVOCATION_CONTEXT_META_KEY]: {
                    version: invocationContext.version,
                    sessionId: invocationContext.sessionId,
                    promptId: invocationContext.promptId,
                    ...(invocationContext.originatorClientId
                      ? {
                          originatorClientId:
                            invocationContext.originatorClientId,
                        }
                      : {}),
                  },
                },
              }
            : {}),
        },
        {
          onprogress: (progress) => {
            // Reset idle timeout on progress
            // （進捗が届いたらアイドルタイムアウトをリセットする）
            resetIdleTimeout();

            if (updateOutput && !this.onAppResult) {
              const progressData: McpToolProgressData = {
                type: 'mcp_tool_progress',
                progress: progress.progress,
                ...(progress.total != null && { total: progress.total }),
                ...(progress.message != null && { message: progress.message }),
              };
              updateOutput(progressData);
            }
          },
          timeout: this.mcpTimeout,
          signal: combinedSignal,
        },
      );
      const outcome = await Promise.race([
        callPromise,
        parentAbortRace.promise,
      ]);
      if (isParentAbortOutcome(outcome)) {
        throw outcome.reason;
      }
      const callToolResult = outcome;

      if (idleTimeoutId) {
        clearTimeout(idleTimeoutId);
        idleTimeoutId = undefined;
      }

      // 【補足】MCP App（UI 側）からの呼び出しの場合は、結果を UI へ直接渡し、LLM には短い要約だけ返す。
      if (this.onAppResult) {
        this.onAppResult(callToolResult);
        const summary = callToolResult.isError
          ? 'MCP App tool reported an error.'
          : 'MCP App tool completed.';
        return {
          llmContent: summary,
          returnDisplay: summary,
          ...(callToolResult.isError ? { isError: true } : {}),
        };
      }

      const result = await this.buildMcpToolResult(
        wrapMcpCallToolResultAsParts(this.serverToolName, callToolResult),
        signal,
      );
      if (result.isError) return result;

      const appDisplay = await this.loadMcpAppDisplay(
        callToolResult,
        result.returnDisplay,
        signal,
      );

      return appDisplay ? { ...result, returnDisplay: appDisplay } : result;
    } catch (error) {
      if (this.onAppResult) {
        if (signal.aborted) throw createToolCallAbortError();
        if (
          idleTimeoutWon ||
          isExecutionTimeoutFailure(error, this.serverName, signal)
        ) {
          throw new StructuredToolError(
            'MCP App tool call timed out.',
            ToolErrorType.EXECUTION_TIMEOUT,
          );
        }
        // Repair the connection for later calls without replaying this attempt.
        // （今回の試行は再実行せず、後続の呼び出しのために接続だけ修復する）
        if (this.shouldAttemptReconnect(error)) await this.attemptReconnect();
        throw new StructuredToolError(
          'MCP App tool call failed.',
          ToolErrorType.EXECUTION_FAILED,
        );
      }
      // `idleTimeoutWon` is our own client-side timer firing, so it is an
      // execution timeout regardless of what the transport thinks.
      // 日本語
      // `idleTimeoutWon` はこちら側（クライアント側）のタイマーが発火したことを表すので、トランスポートが
      // どう判断していようと実行タイムアウトである。
      if (
        idleTimeoutWon ||
        isExecutionTimeoutFailure(error, this.serverName, signal)
      ) {
        throw new StructuredToolError(
          getErrorMessage(error),
          ToolErrorType.EXECUTION_TIMEOUT,
        );
      }
      return this.handleReconnectOnError(error, signal, updateOutput);
    } finally {
      // Clear the idle timeout in all cases
      // （どの場合でもアイドルタイムアウトを解除し、中断リスナーも外す）
      if (idleTimeoutId) {
        clearTimeout(idleTimeoutId);
      }
      parentAbortRace.dispose();
    }
  }

  /**
   * `boundedAppLimit` plus the diagnostic the silent fallback otherwise
   * lacks: `mcpServers` carries no per-key schema, so a hand-edited
   * `"appResourceMaxBytes": "4194304"` reaches here untyped and would be
   * dropped without a trace while the limit warning names the key.
   *
   * 日本語
   * `boundedAppLimit` に、黙ったフォールバックでは欠けてしまう診断ログを加えたもの: `mcpServers` にはキーごとの
   * スキーマが無いので、手で編集した `"appResourceMaxBytes": "4194304"`（文字列）のような値が型検査されずに
   * ここへ届き、制限に関する警告がそのキー名を挙げている一方で、跡形もなく捨てられてしまうため。
   */
  private appResourceLimit(
    value: number | null | undefined,
    fallback: number,
    min: number,
    max: number,
    key: 'appResourceMaxBytes' | 'appResourceTimeoutMs' | 'timeout',
  ): number {
    // `!= null`, not `!== undefined`, for every key routed through here:
    // `mcpServers` carries no per-key runtime validation, so a hand-written
    // `null` reaches this helper, and every other reader of those fields
    // treats null as unset -- production resolves the server timeout with
    // `timeout ?? MCP_DEFAULT_TIMEOUT_MSEC` and the pool fingerprint collapses
    // the two spellings. Warning on it would announce, on every App load, a
    // discard the rest of the codebase does not make.
    // 日本語
    // ここを通るすべてのキーについて `!== undefined` ではなく `!= null` を使う: `mcpServers` にはキーごとの
    // 実行時検証が無いので、手書きの `null` がこのヘルパーに届く。そして、これらのフィールドを読む他のすべての
    // 箇所は null を未設定として扱う — 本番ではサーバーのタイムアウトを `timeout ?? MCP_DEFAULT_TIMEOUT_MSEC` で
    // 決め、プールのフィンガープリントも 2 つの書き方を同一視する。null で警告すると、App を読み込むたびに、
    // コードベースの他の部分では行っていない「破棄」を告知してしまう。
    if (value != null && effectiveAppResourceTimeoutMs(value) === null) {
      debugLogger.warn(
        `Ignoring non-finite MCP App resource limit ${this.appLimitSettingRef(key)} (${typeof value === 'string' ? JSON.stringify(value) : String(value)}); falling back to ${fallback}`,
      );
    }
    return boundedAppLimit(value ?? undefined, fallback, min, max);
  }

  /**
   * Name the setting an operator must change, in the source that declares
   * the server: the `mcpServers.<name>.<key>` settings path is only valid
   * for settings-declared servers — configuration sources replace whole
   * server objects by precedence, so a partial same-named settings entry
   * would shadow an extension's or project's server rather than merge.
   *
   * 日本語
   * 運用者が変更すべき設定を、サーバーを宣言している設定元の言葉で示す: `mcpServers.<name>.<key>` という
   * 設定パスが有効なのは settings で宣言されたサーバーだけである — 設定元は優先順位に従ってサーバーの
   * オブジェクトを丸ごと置き換えるので、同名の部分的な settings エントリは、拡張機能やプロジェクトのサーバーと
   * マージされるのではなく、それを覆い隠してしまう。
   */
  private appLimitSettingRef(
    key: 'appResourceMaxBytes' | 'appResourceTimeoutMs' | 'timeout',
  ): string {
    const extensionName = this.appResourceLimits?.extensionName;
    if (extensionName) {
      return `${key} for server '${this.serverName}' declared by extension '${extensionName}'`;
    }
    if (this.appResourceLimits?.scope === 'project') {
      return `${key} for server '${this.serverName}' declared in .mcp.json`;
    }
    return `mcpServers.${this.serverName}.${key}`;
  }

  // 【補足】ツールに MCP App の UI リソース（appResourceUri）がある場合、resources/read で HTML を読み込み、
  // サイズ上限・タイムアウト・MIME タイプを検証して、UI 表示用の McpAppResultDisplay を組み立てる。
  // App リソースが無い / readResource 非対応 / 中断された場合は undefined（通常のテキスト表示のまま）。
  // 読み込みに失敗した場合は html を空にし、警告文 + fallbackText を表示用テキストとして返す。
  private async loadMcpAppDisplay(
    toolResult: McpCallToolResult,
    fallbackText: string,
    signal: AbortSignal,
  ): Promise<McpAppResultDisplay | undefined> {
    if (!this.appResourceUri || !this.mcpClient?.readResource) return undefined;

    const configuredMaxBytes = this.appResourceLimits?.appResourceMaxBytes;
    const configuredTimeoutMs = this.appResourceLimits?.appResourceTimeoutMs;
    const maxBytes = this.appResourceLimit(
      configuredMaxBytes,
      MCP_APP_RESOURCE_MAX_BYTES_DEFAULT,
      1,
      MCP_APP_RESOURCE_MAX_BYTES_CEILING,
      'appResourceMaxBytes',
    );
    const defaultTimeoutMs = boundedAppLimit(
      this.mcpTimeout,
      MCP_APP_RESOURCE_TIMEOUT_DEFAULT_MS,
      1,
      MCP_APP_RESOURCE_TIMEOUT_DEFAULT_MS,
    );
    const timeoutMs = this.appResourceLimit(
      configuredTimeoutMs,
      defaultTimeoutMs,
      MCP_APP_RESOURCE_TIMEOUT_MIN_MS,
      MCP_APP_RESOURCE_TIMEOUT_MAX_MS,
      'appResourceTimeoutMs',
    );
    // Warn on a written-but-non-finite server `timeout` here, beside the two
    // sibling keys, rather than on the failure path: the operator must learn
    // the value was ignored on every load, not only when a read times out.
    // The returned number is deliberately unused -- `defaultTimeoutMs` above
    // owns the deadline and must stay on the already-defaulted `mcpTimeout`.
    //
    // A written `null` is read as unset for this key exactly as it is for the
    // two siblings -- the policy and its rationale live in
    // `appResourceLimit`, so this call is passed unguarded like they are.
    //
    // The fallback named is `timeoutMs`, the deadline this read is actually
    // given: an explicit `appResourceTimeoutMs` outranks the App resource
    // default, so naming the constant would point the operator at a number
    // the read never uses.
    //
    // 日本語
    // 書かれているが有限数でないサーバーの `timeout` について、失敗経路ではなくここで、2 つの兄弟キーと並べて
    // 警告する: 値が無視されたことを、読み込みがタイムアウトしたときだけでなく毎回の読み込みで運用者に知らせる
    // 必要があるため。戻り値は意図的に使わない — 期限は上の `defaultTimeoutMs` が持ち、それは既定値適用済みの
    // `mcpTimeout` に基づいたままでなければならない。
    //
    // 書かれた `null` は、2 つの兄弟キーと全く同じく、このキーでも未設定として読む — 方針とその理由は
    // `appResourceLimit` にあるので、この呼び出しも兄弟と同様に無条件で渡す。
    //
    // フォールバックとして示す値は、この読み込みに実際に与えられる期限である `timeoutMs`: 明示的な
    // `appResourceTimeoutMs` は App リソースの既定値より優先されるので、定数を示すと、読み込みが決して使わない
    // 数値を運用者に案内してしまう。
    this.appResourceLimit(
      this.appResourceLimits?.timeout,
      timeoutMs,
      1,
      MCP_APP_RESOURCE_TIMEOUT_DEFAULT_MS,
      'timeout',
    );
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    try {
      const resource = await this.mcpClient.readResource(
        { uri: this.appResourceUri },
        {
          timeout: timeoutMs,
          signal: AbortSignal.any([signal, timeoutSignal]),
        },
      );
      // 【補足】検証: 要求した URI の内容があるか → MIME が mcp-app か → text（または base64 の blob）が
      // あるか → バイト数が上限以下か。いずれかに違反すれば例外を投げ、下の catch で警告表示に切り替える。
      const content = resource.contents.find(
        (entry) => entry.uri === this.appResourceUri,
      );
      if (!content) {
        throw new Error(
          `resource ${this.appResourceUri} was not returned by the server`,
        );
      }
      if (content.mimeType !== MCP_APP_RESOURCE_MIME_TYPE) {
        throw new Error(
          `resource must return ${MCP_APP_RESOURCE_MIME_TYPE} for ${this.appResourceUri}`,
        );
      }
      const html =
        typeof content.text === 'string'
          ? content.text
          : typeof content.blob === 'string'
            ? Buffer.from(content.blob, 'base64').toString('utf8')
            : undefined;
      if (!html) throw new Error('resource did not return HTML content');
      const htmlBytes = Buffer.byteLength(html, 'utf8');
      if (htmlBytes > maxBytes) {
        throw new Error(
          `resource HTML is ${htmlBytes} bytes, exceeding the ${maxBytes} byte host limit (${this.appLimitSettingRef('appResourceMaxBytes')})`,
        );
      }

      const metadata = getMcpAppResourceMetadata(
        content._meta,
        this.appResourceUi,
      );
      return {
        type: 'mcp_app',
        ...(this.appResourceUri === BUNDLED_GENERATED_UI_URI &&
        this.cliConfig?.isBundledGeneratedUiServer?.(this.serverName)
          ? { requiredFeature: 'generated-ui' as const }
          : {}),
        serverName: this.serverName,
        resourceUri: this.appResourceUri,
        html,
        toolResult,
        toolArguments: this.params,
        fallbackText,
        ...metadata,
      };
    } catch (error) {
      if (signal.aborted) return undefined;
      const cause = getErrorMessage(error);
      // Name the key that produced this deadline -- and, when that key is
      // already pinned at the App resource cap, the one that can go past it.
      //
      // Without an explicit `appResourceTimeoutMs` the deadline derives from
      // the server `timeout` through
      // `boundedAppLimit(mcpTimeout, DEFAULT, 1, DEFAULT)`, so a `timeout`
      // at or above DEFAULT yields exactly DEFAULT. Reporting only
      // `appResourceTimeoutMs` there hides both which key produced the limit
      // and why raising it changed nothing, and points at a key the operator
      // never set. Below DEFAULT the cap is not binding and raising
      // `timeout` does work, so naming the cap would only mislead.
      //
      // "Derived from `timeout`" is decided on the WRITTEN value, never on
      // `mcpTimeout`: that one is `timeout ?? MCP_DEFAULT_TIMEOUT_MSEC` and is
      // finite even when nothing was written. A written value that is not a
      // finite number (a hand-edited `"60000"` string -- `mcpServers` is not
      // validated at runtime) is ignored by `boundedAppLimit` too, so the
      // App resource default owns the deadline and is the key to name.
      //
      // 日本語
      // この期限を生んだキーを示す — そして、そのキーが既に App リソースの上限に張り付いている場合は、上限を
      // 超えられる方のキーも示す。
      //
      // 明示的な `appResourceTimeoutMs` が無い場合、期限はサーバーの `timeout` から
      // `boundedAppLimit(mcpTimeout, DEFAULT, 1, DEFAULT)` で導かれるので、DEFAULT 以上の `timeout` はちょうど
      // DEFAULT になる。そこで `appResourceTimeoutMs` だけを報告すると、どのキーが制限を生んだのかも、なぜそれを
      // 上げても何も変わらなかったのかも隠れてしまい、運用者が設定していないキーを指すことになる。DEFAULT 未満
      // なら上限は効いておらず `timeout` を上げれば効果があるので、上限を示すと誤解を招くだけである。
      //
      // 「`timeout` から導かれた」かどうかは、`mcpTimeout` ではなく「書かれた」値で判断する: `mcpTimeout` は
      // `timeout ?? MCP_DEFAULT_TIMEOUT_MSEC` であり、何も書かれていなくても有限数だからである。有限数でない
      // 書かれた値（手で編集した `"60000"` という文字列 — `mcpServers` は実行時に検証されない）は
      // `boundedAppLimit` でも無視されるので、App リソースの既定値が期限を持ち、それが示すべきキーとなる。
      const hasExplicitAppTimeout =
        effectiveAppResourceTimeoutMs(configuredTimeoutMs) !== null;
      const writtenServerTimeout = this.appResourceLimits?.timeout;
      const derivedFromServerTimeout =
        !hasExplicitAppTimeout &&
        effectiveAppResourceTimeoutMs(writtenServerTimeout) !== null;
      const capIsBinding =
        derivedFromServerTimeout &&
        defaultTimeoutMs === MCP_APP_RESOURCE_TIMEOUT_DEFAULT_MS;
      const timeoutRef = capIsBinding
        ? `${this.appLimitSettingRef('timeout')}, capped at ${MCP_APP_RESOURCE_TIMEOUT_DEFAULT_MS} ms; only appResourceTimeoutMs lifts that cap`
        : derivedFromServerTimeout
          ? this.appLimitSettingRef('timeout')
          : hasExplicitAppTimeout
            ? this.appLimitSettingRef('appResourceTimeoutMs')
            : `${this.appLimitSettingRef('appResourceTimeoutMs')} (default ${MCP_APP_RESOURCE_TIMEOUT_DEFAULT_MS} ms)`;
      const reason =
        timeoutSignal.aborted ||
        (error instanceof Error && error.name === 'TimeoutError') ||
        isMcpSdkRequestTimeout(error)
          ? `resource read timed out (limit: ${timeoutMs} ms; ${timeoutRef})`
          : cause;
      const warning = `Warning: MCP App '${this.appResourceUri}' from '${this.serverName}' could not be displayed: ${reason}`;
      // On the timeout branch `reason` replaces the underlying message, so
      // keep it on the log line; on the passthrough branch it is the same
      // string and appending it again would just duplicate it.
      // 日本語
      // タイムアウトの分岐では `reason` が元のメッセージを置き換えるので、元のメッセージもログ行に残す。
      // そのまま渡す分岐では同じ文字列なので、もう一度付けても重複するだけ。
      debugLogger.warn(
        reason === cause ? warning : `${warning} (cause: ${cause})`,
      );
      return {
        type: 'mcp_app',
        ...(this.appResourceUri === BUNDLED_GENERATED_UI_URI &&
        this.cliConfig?.isBundledGeneratedUiServer?.(this.serverName)
          ? { requiredFeature: 'generated-ui' as const }
          : {}),
        serverName: this.serverName,
        resourceUri: this.appResourceUri,
        html: '',
        toolResult,
        toolArguments: this.params,
        fallbackText: [warning, fallbackText].filter(Boolean).join('\n\n'),
      };
    }
  }

  /**
   * Fallback: execute using the @google/genai CallableTool wrapper.
   * This path does NOT support progress notifications.
   *
   * 日本語
   * フォールバック: @google/genai の CallableTool ラッパーを使って実行する。
   * この経路は進捗通知に対応していない。
   */
  private async executeWithCallableTool(
    signal: AbortSignal,
  ): Promise<ToolResult> {
    if (signal.aborted) {
      throw createToolCallAbortError();
    }

    const functionCalls: FunctionCall[] = [
      {
        name: this.serverToolName,
        args: this.params,
      },
    ];
    const parentAbortRace = createParentAbortRace(signal);

    // Race MCP tool call with abort signal to respect cancellation
    // （キャンセルを尊重するため、MCP ツール呼び出しと中断シグナルを競わせる）
    try {
      const callPromise = this.mcpTool.callTool(functionCalls);
      const outcome = await Promise.race([
        callPromise,
        parentAbortRace.promise,
      ]);
      if (isParentAbortOutcome(outcome)) {
        throw outcome.reason;
      }
      return await this.buildMcpToolResult(outcome, signal);
    } catch (error) {
      if (isExecutionTimeoutFailure(error, this.serverName, signal)) {
        throw new StructuredToolError(
          getErrorMessage(error),
          ToolErrorType.EXECUTION_TIMEOUT,
        );
      }
      return this.handleReconnectOnError(error, signal);
    } finally {
      parentAbortRace.dispose();
    }
  }

  // 【補足】MCP の生の応答（functionResponse を含む Part[]）を ToolResult に変換する。手順:
  //   1. エラー応答（isError）なら error 配下にネストされた内容を平らにする
  //   2. 画像ブロックをサイズ上限内に縮小（boundImages）
  //   3. MCP コンテンツブロックを Gemini の Part[] に変換（transformMcpContentToParts）
  //   4. インライン媒体（画像/音声）のサイズを制限（clampInlineMedia）
  //   5. 大きすぎるテキストを切り詰め、全文はファイルに退避（truncateTextParts）
  // llmContent は LLM に渡す内容、returnDisplay は UI に表示する文字列。
  private async buildMcpToolResult(
    rawResponseParts: Part[],
    signal: AbortSignal,
  ) {
    const functionResponse = rawResponseParts[0]?.functionResponse;
    const response = functionResponse?.response;
    // The SDK nests the entire CallToolResult under error on failure.
    // （失敗時、SDK は CallToolResult 全体を error の下にネストする）
    const error = response?.['error'] as typeof response;
    const isError =
      error?.['isError'] === true || error?.['isError'] === 'true';
    const parts =
      isError && functionResponse
        ? [
            {
              functionResponse: {
                ...functionResponse,
                response: { content: [], ...error, ...response },
              },
            },
          ]
        : rawResponseParts;
    const transformedParts = await this.clampInlineMedia(
      transformMcpContentToParts(await this.boundImages(parts, signal)),
    );
    const truncated = await this.truncateTextParts(transformedParts);

    return {
      llmContent: truncated.parts,
      rawOutputSize: measureToolOutput(transformedParts, this.cliConfig),
      returnDisplay: getDisplayFromPartsWithPersistedOutput(
        isError ? truncated.parts : transformedParts,
        truncated.persistedOutputFiles,
      ),
      persistedOutputFiles: truncated.persistedOutputFiles,
      ...(isError ? { isError: true } : {}),
    };
  }

  private boundImages(
    rawResponseParts: Part[],
    signal: AbortSignal,
  ): Promise<Part[]> {
    return boundMcpImageBlocks(
      rawResponseParts,
      signal,
      `${this.serverName}/${this.serverToolName}`,
    );
  }

  private async clampInlineMedia(parts: Part[]): Promise<Part[]> {
    return clampMcpInlineMedia(parts, await this.isOmniMediaDeliveryActive());
  }

  /**
   * Whether the omni funnel (`processToolResultOmniMedia`) takes over this
   * result's image, audio and video parts. It uploads by reference under its
   * own ceilings and bounds any part it keeps inline, so the inline clamp must
   * not pre-empt it. `isOmniEnabled()` runs first so non-omni sessions skip
   * the dynamic import, as in `fileUtils`.
   *
   * 日本語
   * omni の処理経路（`processToolResultOmniMedia`）がこの結果の画像・音声・動画の Part を引き受けるかどうか。
   * omni は独自の上限のもとで参照としてアップロードし、インラインに残す Part も自分で制限するので、インラインの
   * 縮小処理が先回りしてはならない。`fileUtils` と同様に `isOmniEnabled()` を先に評価し、omni でないセッションでは
   * 動的 import（dynamic import）を省く。
   */
  private async isOmniMediaDeliveryActive(): Promise<boolean> {
    if (!this.cliConfig?.isOmniEnabled?.()) return false;
    const omni = await this.cliConfig.loadOmniMediaReader();
    return omni.isOmniDeliveryActive(this.cliConfig);
  }

  /**
   * Truncates text parts in the transformed result if they exceed the
   * configured threshold. Non-text parts (images, audio, etc.) are preserved.
   *
   * 日本語
   * 変換済みの結果のうち、設定されたしきい値を超えるテキスト Part を切り詰める。テキスト以外の Part
   * （画像、音声など）はそのまま残す。
   * 【補足】切り詰めた場合、全文は一時ファイルに保存され（persistedOutputFiles）、LLM はプレビューと
   * ファイルパスを受け取る【推測: truncateToolOutput の仕様に基づく】。
   */
  private async truncateTextParts(parts: Part[]): Promise<{
    parts: Part[];
    persistedOutputFiles?: string[];
  }> {
    if (!this.cliConfig) {
      return { parts };
    }

    const result: Part[] = [];
    const persistedOutputFiles: string[] = [];
    let persistenceAttempted = false;
    for (const part of parts) {
      if (part.text && !part.inlineData) {
        const truncated = await truncateToolOutput(
          this.cliConfig,
          this.registeredToolName,
          part.text,
          // Per-tool char budget; mirrors DiscoveredMCPTool.maxOutputChars
          // (10x the global default, since MCP servers return large structured
          // output). char-only (lines: Infinity) so the global line cap can't
          // undercut the 500k char budget — many short lines (structured JSON,
          // tables) would otherwise truncate while chars remain. Consistent
          // with the shell tool's in-tool truncation.
          // 日本語
          // ツールごとの文字数予算。DiscoveredMCPTool.maxOutputChars と同じ（MCP サーバーは大きな構造化出力を
          // 返すので、グローバル既定の 10 倍）。文字数のみで制限し（lines: Infinity）、グローバルの行数上限が
          // 50 万文字の予算を下回らないようにする — さもないと短い行が多い出力（構造化 JSON や表）は、文字数に
          // 余裕があっても切り詰められてしまう。shell ツール内部の切り詰めと同じ扱い。
          {
            layer: 'producer',
            source: 'per_tool',
            threshold: 500_000,
            previewChars: 2000,
            lines: Number.POSITIVE_INFINITY,
          },
        );
        result.push({ text: truncated.content });
        persistenceAttempted ||= truncated.content !== part.text;
        if (truncated.outputFile) {
          persistedOutputFiles.push(truncated.outputFile);
        }
      } else {
        result.push(part);
      }
    }
    return {
      parts: result,
      ...(persistenceAttempted ? { persistedOutputFiles } : {}),
    };
  }

  // 【補足】UI の確認画面などに表示する呼び出しの説明。引数を JSON 文字列化したもの。
  getDescription(): string {
    return safeJsonStringify(this.params);
  }
}

/**
 * A truncated alias keeps 28 characters up front. Require a preserved server
 * boundary: internal `__` or a trailing `_` can imitate its separator.
 * Different keys can still share this spelling; grants use the registry guard.
 *
 * 日本語
 * 切り詰められた別名（エイリアス）は先頭の 28 文字を保持する。サーバーの境界が保たれていることを要件とする:
 * 内部の `__` や末尾の `_` は区切り文字を偽装しうるため。異なるキーが同じ綴りを共有することはなおありうるので、
 * 許可の付与にはレジストリ側のガードを使う。
 * 【補足】旧形式のツール名は長すぎる名前を短縮していたため、権限ルールの別名として旧名を使ってよいのは、
 * 短縮後も "mcp__<server>__" の境界が判別できる場合に限る、という判定。
 */
function legacyReductionVouchesForServer(serverName: string): boolean {
  const serverPrefixLength = 'mcp__'.length + serverName.length;
  if (
    serverPrefixLength + 2 > LEGACY_REDUCTION_HEAD_LENGTH &&
    serverPrefixLength !== LEGACY_REDUCTION_HEAD_LENGTH
  ) {
    return false;
  }
  const legacyServerKey = generateLegacyMcpToolName(serverName);
  return !legacyServerKey.includes('__') && !legacyServerKey.endsWith('_');
}

// 【補足】MCP サーバーのツール 1 つを、Qwen Code のツール（宣言 + 呼び出し生成）として表すクラス。
// packages/core/src/tools/mcp-client.ts のディスカバリー処理で生成され、ToolRegistry に登録される。
// ツール名は既定で `mcp__<サーバー名>__<ツール名>`（generateValidName で API の制約に合わせて正規化）。
export class DiscoveredMCPTool extends BaseDeclarativeTool<
  ToolParams,
  ToolResult
> {
  // MCP servers often return large structured payloads; allow 10x the global
  // budget (mirrors Claude Code's MCP `maxResultSizeChars`) before the
  // scheduler offloads. truncateTextParts uses the same ceiling per text part.
  // 日本語
  // MCP サーバーは大きな構造化データを返すことが多いので、スケジューラーが退避する前にグローバル予算の
  // 10 倍まで許す（Claude Code の MCP `maxResultSizeChars` に倣う）。truncateTextParts もテキスト Part ごとに
  // 同じ上限を使う。
  override get maxOutputChars(): number {
    return 500_000;
  }

  /**
   * Raw identity first; keep truncated legacy aliases only with a preserved
   * server boundary. The registry checks grants for competing claimants.
   *
   * 日本語
   * 生の識別名を最優先とし、切り詰められた旧形式の別名は、サーバーの境界が保たれている場合にだけ残す。
   * 競合する名乗り手がいる場合の許可の付与はレジストリがチェックする。
   * 【補足】権限ルール（例: settings の allow リスト）でこのツールに一致させる別名の一覧。
   */
  get permissionAliases(): readonly string[] {
    const rawLength = `mcp__${this.serverName}__${this.serverToolName}`.length;
    return this.disabledToolAliases.filter(
      (alias) =>
        alias.length === rawLength ||
        legacyReductionVouchesForServer(this.serverName),
    );
  }

  /**
   * Disabled entries retain ungated spellings: withholding a lossy alias
   * would re-enable a previously disabled tool. Over-matching fails closed.
   *
   * 日本語
   * 無効化（disabled）のエントリでは、境界チェックを通さない綴りもすべて保持する: 情報が欠落した別名を
   * 除外すると、以前に無効化したツールが再び有効になってしまうため。過剰に一致しても安全側（閉じる側）に倒れる。
   * 【補足】正規名（this.name）と異なる場合だけ、生の名前 `mcp__<server>__<tool>` と旧形式の短縮名を返す。
   */
  get disabledToolAliases(): readonly string[] {
    const rawName = `mcp__${this.serverName}__${this.serverToolName}`;
    const legacyName = generateLegacyMcpToolName(rawName);
    return [
      ...(rawName === this.name ? [] : [rawName]),
      ...(legacyName === this.name || legacyName === rawName
        ? []
        : [legacyName]),
    ];
  }

  constructor(
    private readonly mcpTool: CallableTool,
    readonly serverName: string,
    readonly serverToolName: string,
    description: string,
    override readonly parameterSchema: unknown,
    readonly trust?: boolean,
    nameOverride?: string,
    private readonly cliConfig?: Config,
    private readonly mcpClient?: McpDirectClient,
    private readonly mcpTimeout?: number,
    private readonly mcpToolIdleTimeoutMs?: number,
    readonly annotations?: McpToolAnnotations,
    alwaysLoad = false,
    private readonly allowInvocationContext: boolean = false,
    readonly appResourceUri?: string,
    readonly appResourceUi?: Record<string, unknown>,
    readonly appResourceLimits?: McpAppResourceLimits,
    readonly appVisibility?: readonly string[],
  ) {
    // 【補足】BaseDeclarativeTool へ渡す。名前は nameOverride が無ければ `mcp__<サーバー名>__<ツール名>` を
    // 正規化したもの、表示名は "<ツール名> (<サーバー名> MCP Server)"。readOnlyHint=true なら Kind.Read として扱う。
    super(
      nameOverride ??
        generateValidName(`mcp__${serverName}__${serverToolName}`),
      `${serverToolName} (${serverName} MCP Server)`,
      description,
      annotations?.readOnlyHint === true ? Kind.Read : Kind.Other,
      parameterSchema,
      true, // isOutputMarkdown （出力を Markdown として表示する）
      true, // canUpdateOutput — enables streaming progress for MCP tools （MCP ツールの進捗ストリーミングを有効にする）
      true, // shouldDefer — MCP tools use ToolSearch + ToolCall to keep the
      //   initial tool-declaration list small when many MCP servers are attached.
      //   （MCP ツールは ToolSearch + ToolCall を使い、多数の MCP サーバーが接続されていても
      //   最初に送るツール宣言の一覧を小さく保つ＝遅延ロード）
      alwaysLoad,
      // searchHint: server name boosts fuzzy matching when the user references
      // the server in their query ("send a slack message").
      // （searchHint: ユーザーが問い合わせでサーバーに言及したとき（"send a slack message"）、
      // サーバー名があいまい一致（fuzzy matching）の順位を上げる）
      `mcp ${serverName}`,
    );
  }

  /**
   * AUTO-mode classifier projection.
   *
   * Forwards the server name, the server-side tool name, the server's
   * self-reported annotations, and a bounded copy of the arguments (see
   * `mcp-classifier-input.ts` for the caps). Without the arguments the
   * classifier can only see the tool name, cannot apply its
   * data-exfiltration or external-write rules, and — being told to err on
   * the side of blocking — rejects most MCP calls outright, which pushes
   * users toward blanket `mcp__server` allow rules that skip the
   * classifier entirely.
   *
   * The arguments are the agent's own output (already sent to the model
   * provider as a function call), so forwarding them to a classifier on
   * the same model configuration is not a new disclosure. Deployments that
   * route the classifier elsewhere can opt out with
   * `permissions.autoMode.mcp.forwardArguments: false`, which restores the
   * name-only projection.
   *
   * 日本語
   * AUTO モードの分類器（classifier）向けの投影（projection）。
   *
   * サーバー名、サーバー側のツール名、サーバーが自己申告したアノテーション、そして上限付きの引数のコピー
   * （上限は `mcp-classifier-input.ts` を参照）を渡す。引数が無いと分類器はツール名しか見られず、
   * データ持ち出し（data-exfiltration）や外部への書き込みのルールを適用できない。そして「迷ったらブロック側に
   * 倒せ」と指示されているため、ほとんどの MCP 呼び出しを即座に拒否してしまい、ユーザーを、分類器を完全に
   * 素通りする包括的な `mcp__server` 許可ルールへと追いやってしまう。
   *
   * 引数はエージェント自身の出力（既に関数呼び出しとしてモデルのプロバイダーに送信済み）なので、同じモデル
   * 設定の分類器に渡しても新たな情報開示にはならない。分類器を別の場所へ送るデプロイ環境では
   * `permissions.autoMode.mcp.forwardArguments: false` でオプトアウトでき、名前だけの投影に戻る。
   * 【補足】オプトアウト時は空文字列を返す。
   */
  override toAutoClassifierInput(
    params: ToolParams,
  ): Record<string, unknown> | string {
    if (
      this.cliConfig?.getAutoModeSettings?.()?.mcp?.forwardArguments === false
    ) {
      return '';
    }
    return buildMcpClassifierInput({
      serverName: this.serverName,
      serverToolName: this.serverToolName,
      annotations: this.annotations,
      params,
    });
  }

  asFullyQualifiedTool(): DiscoveredMCPTool {
    return new DiscoveredMCPTool(
      this.mcpTool,
      this.serverName,
      this.serverToolName,
      this.description,
      this.parameterSchema,
      this.trust,
      generateValidName(`mcp__${this.serverName}__${this.serverToolName}`),
      this.cliConfig,
      this.mcpClient,
      this.mcpTimeout,
      this.mcpToolIdleTimeoutMs,
      this.annotations,
      this.alwaysLoad,
      this.allowInvocationContext,
      this.appResourceUri,
      this.appResourceUi,
      this.appResourceLimits,
      this.appVisibility,
    );
  }

  withAppResourceUi(
    appResourceUi: Record<string, unknown> | undefined,
  ): DiscoveredMCPTool {
    if (appResourceUi === this.appResourceUi) return this;
    return new DiscoveredMCPTool(
      this.mcpTool,
      this.serverName,
      this.serverToolName,
      this.description,
      this.parameterSchema,
      this.trust,
      this.name,
      this.cliConfig,
      this.mcpClient,
      this.mcpTimeout,
      this.mcpToolIdleTimeoutMs,
      this.annotations,
      this.alwaysLoad,
      this.allowInvocationContext,
      this.appResourceUri,
      appResourceUi,
      this.appResourceLimits,
      this.appVisibility,
    );
  }

  /**
   * Return a clone of this tool with a different `trust` value while
   * keeping every other field (including the shared underlying
   * `CallableTool` / MCP transport) identical.
   *
   * Kept as the trust-only convenience used by non-pool callers. Pooled
   * session views use `withSessionConfig` because eager loading can differ
   * between sessions too.
   *
   * 日本語
   * `trust` の値だけを変え、他のすべてのフィールド（共有している内部の `CallableTool` / MCP トランスポートを
   * 含む）は同一のまま、このツールの複製を返す。
   *
   * プールを使わない呼び出し元向けの、trust だけを変える簡易メソッドとして残している。プールのセッションビューは、
   * 先行ロード（eager loading）の設定もセッションごとに異なりうるため `withSessionConfig` を使う。
   */
  withTrust(trust: boolean | undefined): DiscoveredMCPTool {
    return this.withSessionConfig(trust, this.alwaysLoad);
  }

  /**
   * Return a per-session projection of metadata that does not belong to the
   * shared MCP transport snapshot. Trust, eager loading, and the runtime
   * Config belong to the session, without changing the canonical tool.
   *
   * 日本語
   * 共有される MCP トランスポートのスナップショットに属さないメタデータを、セッションごとに投影した複製を返す。
   * trust、先行ロード、実行時の Config はセッションに属するもので、正規のツール自体は変更しない。
   * 【補足】値がすべて同じなら新しいインスタンスを作らず this を返す（不変オブジェクト的な設計）。
   * 呼び出し元は packages/core/src/tools/session-mcp-view.ts（セッションビュー）や tool-registry.ts。
   */
  withSessionConfig(
    trust: boolean | undefined,
    alwaysLoad: boolean,
    cliConfig: Config | undefined = this.cliConfig,
  ): DiscoveredMCPTool {
    if (
      trust === this.trust &&
      alwaysLoad === this.alwaysLoad &&
      cliConfig === this.cliConfig
    )
      return this;
    return new DiscoveredMCPTool(
      this.mcpTool,
      this.serverName,
      this.serverToolName,
      this.description,
      this.parameterSchema,
      trust,
      // Preserve the original name (do NOT re-call generateValidName)
      // — equal-by-name is the registry's deduplication key, and a
      // different name would race-register two tools in the same
      // session.
      // （元の名前を保持する（generateValidName を再度呼ばない）— 名前が等しいことがレジストリの
      // 重複排除キーであり、名前が異なると同じセッションに 2 つのツールが競合して登録されてしまう）
      this.name,
      cliConfig,
      this.mcpClient,
      this.mcpTimeout,
      this.mcpToolIdleTimeoutMs,
      this.annotations,
      alwaysLoad,
      this.allowInvocationContext,
      this.appResourceUri,
      this.appResourceUi,
      this.appResourceLimits,
      this.appVisibility,
    );
  }

  // 【補足】MCP Apps の可視性（appVisibility）。未指定なら App（UI）とモデル（LLM）の両方から見える。
  // 'model' を含まないツールは tool-registry.ts で LLM 向けの一覧から除外される。
  get isAppVisible(): boolean {
    return (
      this.appVisibility === undefined || this.appVisibility.includes('app')
    );
  }

  get isModelVisible(): boolean {
    return (
      this.appVisibility === undefined || this.appVisibility.includes('model')
    );
  }

  // 【補足】MCP App（UI 側）からのツール呼び出し用に Invocation を作る。引数を検証し、結果は onResult で
  // UI へ直接返す。呼び出し元: packages/cli/src/acp-integration/session/Session.ts。
  buildForApp(
    params: ToolParams,
    onResult: (result: McpAppToolResult) => void,
    cliConfig: Config | undefined = this.cliConfig,
  ): ToolInvocation<ToolParams, ToolResult> {
    const validationError = this.validateToolParams(params);
    if (validationError) throw new Error(validationError);
    return this.createInvocation(params, onResult, cliConfig);
  }

  // 【補足】BaseDeclarativeTool.build() から呼ばれ、1 回分の呼び出し（DiscoveredMCPToolInvocation）を作る。
  // retryCount は 0 から始まる。onAppResult は buildForApp() 経由のときだけ渡される。
  protected createInvocation(
    params: ToolParams,
    onAppResult?: (result: McpAppToolResult) => void,
    cliConfig: Config | undefined = this.cliConfig,
  ): ToolInvocation<ToolParams, ToolResult> {
    return new DiscoveredMCPToolInvocation(
      this.mcpTool,
      this.serverName,
      this.serverToolName,
      this.displayName,
      this.name,
      this.permissionAliases,
      this.trust,
      params,
      cliConfig,
      this.mcpClient,
      this.mcpTimeout,
      this.mcpToolIdleTimeoutMs,
      this.annotations,
      this.allowInvocationContext,
      this.appResourceUri,
      this.appResourceUi,
      0,
      this.appResourceLimits,
      onAppResult,
    );
  }
}

function getMcpAppResourceMetadata(
  meta: Record<string, unknown> | undefined,
  listingUi?: Record<string, unknown>,
): {
  csp?: McpAppResourceCsp;
  permissions?: McpAppResourcePermissions;
} {
  const ui = getRecord(meta?.['ui']) ?? listingUi;
  const rawCsp = getRecord(ui?.['csp']);
  const rawPermissions = getRecord(ui?.['permissions']);
  const csp = rawCsp
    ? {
        ...readStringArray(rawCsp, 'connectDomains'),
        ...readStringArray(rawCsp, 'resourceDomains'),
        ...readStringArray(rawCsp, 'frameDomains'),
        ...readStringArray(rawCsp, 'baseUriDomains'),
      }
    : undefined;
  const permissions = rawPermissions
    ? Object.fromEntries(
        ['camera', 'microphone', 'geolocation', 'clipboardWrite']
          .filter((key) => getRecord(rawPermissions[key]))
          .map((key) => [key, {}]),
      )
    : undefined;
  return {
    ...(csp && Object.keys(csp).length > 0 ? { csp } : {}),
    ...(permissions && Object.keys(permissions).length > 0
      ? { permissions: permissions as McpAppResourcePermissions }
      : {}),
  };
}

function getRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readStringArray(
  value: Record<string, unknown>,
  key: keyof McpAppResourceCsp,
): Partial<McpAppResourceCsp> {
  const entry = value[key];
  return Array.isArray(entry) && entry.every((item) => typeof item === 'string')
    ? { [key]: entry }
    : {};
}

/**
 * Wraps a raw MCP CallToolResult into the Part[] format that the
 * existing transform/display functions expect. This bridges the gap
 * between the raw MCP SDK response and the @google/genai Part format.
 *
 * 日本語
 * 生の MCP CallToolResult を、既存の変換・表示関数が期待する Part[] 形式に包む。生の MCP SDK の応答と
 * @google/genai の Part 形式との橋渡しをする。
 * 【補足】isError のときは `{ error: result }` に包む。これは executeWithCallableTool 経路（SDK が失敗時に
 * error の下にネストする）と同じ形にそろえ、buildMcpToolResult() を共通で使えるようにするため。
 */
function wrapMcpCallToolResultAsParts(
  toolName: string,
  result: {
    content?: Array<{ [key: string]: unknown }>;
    isError?: boolean;
  },
): Part[] {
  const response = result.isError ? { error: result } : result;
  return [
    {
      functionResponse: {
        name: toolName,
        response,
      },
    },
  ];
}

// 【補足】以下の transform*Block 関数は、MCP のコンテンツブロック 1 つを Gemini の Part に変換する。
// 画像/音声は「どのツールが何の MIME のデータを返したか」の説明テキストと inlineData の 2 Part にする。
function transformTextBlock(block: McpTextBlock): Part {
  return { text: block.text };
}

function transformImageAudioBlock(
  block: McpMediaBlock,
  toolName: string,
): Part[] {
  return [
    {
      text: `[Tool '${toolName}' provided the following ${
        block.type
      } data with mime-type: ${block.mimeType}]`,
    },
    {
      inlineData: {
        mimeType: block.mimeType,
        data: block.data,
      },
    },
  ];
}

/**
 * Shrink oversized images in an MCP result to the same visual budget
 * `read_file` applies, before the result is rendered into parts, so each
 * envelope names the mime the model actually receives.
 *
 * Admission and the resulting mime come from the bytes, not the server's
 * label, which MCP makes optional and servers get wrong: an image block or
 * resource blob whose magic bytes say JPEG, PNG or WebP is bounded, and one
 * that already fits keeps its bytes but takes the sniffed mime. Anything
 * else, including formats the renderer cannot output, never reaches it.
 * `subject` names the server and tool in renderer errors, since these bytes
 * have no file path.
 *
 * 日本語
 * Part へ変換する前に、MCP の結果に含まれる大きすぎる画像を `read_file` と同じ見た目の予算まで縮小し、
 * 各エンベロープ（説明テキスト）がモデルに実際に届く MIME を示すようにする。
 *
 * 対象にするかどうかと結果の MIME は、サーバーのラベルではなくバイト列から決める（MCP ではラベルは任意で、
 * サーバーが間違えることもある）: マジックバイトが JPEG・PNG・WebP を示す画像ブロックやリソースの blob は縮小し、
 * 既に収まっているものはバイト列をそのままにして判定した MIME を採用する。それ以外（レンダラーが出力できない
 * 形式を含む）はレンダラーに渡さない。これらのバイト列にはファイルパスが無いので、`subject` がレンダラーの
 * エラーでサーバーとツールを示す。
 * 【補足】呼び出し元は DiscoveredMCPToolInvocation.boundImages()（buildMcpToolResult の手順 2）。
 * 変更が無ければ元の配列をそのまま返す。
 */
async function boundMcpImageBlocks(
  rawResponseParts: Part[],
  signal: AbortSignal,
  subject: string,
): Promise<Part[]> {
  const funcResponse = rawResponseParts?.[0]?.functionResponse;
  const content = funcResponse?.response?.['content'];
  if (!funcResponse || !Array.isArray(content)) return rawResponseParts;

  const inlineByteCeiling = getMaxInlineMediaBytes();
  let changed = false;
  const boundedContent: McpContentBlock[] = [];
  // Sequential on purpose: one image in the renderer at a time.
  // （意図的に逐次処理: レンダラーで同時に扱う画像は 1 枚だけにする）
  for (const block of content as McpContentBlock[]) {
    const media =
      block.type === 'image'
        ? { data: block.data, mimeType: block.mimeType }
        : block.type === 'resource' && block.resource?.blob
          ? { data: block.resource.blob, mimeType: block.resource.mimeType }
          : undefined;
    // 16 base64 characters decode to the 12 bytes the sniffer needs.
    // （base64 の 16 文字をデコードすると、判定器（sniffer）が必要とする 12 バイトになる）
    const sniffedMime =
      typeof media?.data === 'string'
        ? sniffBoundableImageMime(
            Buffer.from(media.data.slice(0, 16), 'base64'),
          )
        : null;
    if (!media || !sniffedMime) {
      boundedContent.push(block);
      continue;
    }
    let bounded: { data: string; mimeType: string } | undefined;
    try {
      const view = await boundImageBuffer(
        Buffer.from(media.data, 'base64'),
        `${subject} ${sniffedMime}`,
        signal,
        inlineByteCeiling,
      );
      bounded = view
        ? { data: view.bytes.toString('base64'), mimeType: view.mimeType }
        : { data: media.data, mimeType: sniffedMime };
    } catch (error) {
      if (!(error instanceof ImageViewError)) {
        throw error;
      }
      const message = `Unable to bound MCP image from ${subject} (${media.mimeType}): ${getErrorMessage(error)}`;
      // A missing renderer fails every image of every call, so surface it.
      // （レンダラーが無いとすべての呼び出しのすべての画像が失敗するので、warn で目立たせる）
      if (error.code === 'renderer_unavailable') {
        debugLogger.warn(message);
      } else {
        debugLogger.debug(message);
      }
    }
    // Unconfirmed bytes keep the server's label.
    // （確認できなかったバイト列はサーバーのラベルのままにする）
    if (
      !bounded ||
      (bounded.data === media.data && bounded.mimeType === media.mimeType)
    ) {
      boundedContent.push(block);
      continue;
    }
    changed = true;
    boundedContent.push(
      block.type === 'resource'
        ? {
            ...block,
            resource: {
              ...block.resource,
              blob: bounded.data,
              mimeType: bounded.mimeType,
            },
          }
        : { ...block, ...bounded },
    );
  }
  if (!changed) return rawResponseParts;
  return [
    {
      ...rawResponseParts[0],
      functionResponse: {
        ...funcResponse,
        response: { ...funcResponse.response, content: boundedContent },
      },
    },
    ...rawResponseParts.slice(1),
  ];
}

/**
 * Replace inline media over the inline limit with a text placeholder: images
 * the renderer could not bring under it, and audio or other blobs, which
 * `read_file` likewise refuses above the limit. Under omni delivery image,
 * audio and video parts are left to the funnel, which uploads them by
 * reference or clamps what it keeps inline.
 *
 * 日本語
 * インライン上限を超えるインライン媒体をテキストのプレースホルダーに置き換える: レンダラーが上限未満に
 * できなかった画像と、音声やその他の blob（`read_file` も上限超過では同様に拒否する）が対象。omni 配信が
 * 有効な場合、画像・音声・動画の Part は omni の処理経路（funnel）に任せる。そちらが参照としてアップロードするか、
 * インラインに残すものを自分で制限する。
 */
function clampMcpInlineMedia(
  parts: Part[],
  omniDeliveryActive: boolean,
): Part[] {
  const inlineByteCeiling = getMaxInlineMediaBytes();
  return parts.map((part) => {
    const mimeType = part.inlineData?.mimeType;
    if (
      !part.inlineData ||
      (omniDeliveryActive && /^(image|audio|video)\//.test(mimeType ?? ''))
    ) {
      return part;
    }
    return clampInlineMediaPart(
      part,
      inlineByteCeiling,
      TOOL_RESULT_MEDIA_REMEDY,
    );
  });
}

function transformResourceBlock(
  block: McpResourceBlock,
  toolName: string,
): Part | Part[] | null {
  const resource = block.resource;
  if (resource?.text) {
    return { text: resource.text };
  }
  if (resource?.blob) {
    const mimeType = resource.mimeType || 'application/octet-stream';
    return [
      {
        text: `[Tool '${toolName}' provided the following embedded resource with mime-type: ${mimeType}]`,
      },
      {
        inlineData: {
          mimeType,
          data: resource.blob,
        },
      },
    ];
  }
  return null;
}

// 【補足】resource_link はデータ本体を持たないので、タイトル（無ければ名前）と URI だけをテキストにする。
function transformResourceLinkBlock(block: McpResourceLinkBlock): Part {
  return {
    text: `Resource Link: ${block.title || block.name} at ${block.uri}`,
  };
}

/**
 * Transforms the raw MCP content blocks from the SDK response into a
 * standard GenAI Part array.
 *
 * 日本語
 * SDK の応答に含まれる生の MCP コンテンツブロックを、標準的な GenAI の Part 配列に変換する。
 * 【補足】structuredContent があれば JSON 文字列の Part として先頭に加える。content が配列でなければ
 * structuredContent だけ、それも無ければエラー文言の Part を返す。未知の type のブロックは捨てる。
 *
 * @param sdkResponse The raw Part[] array from `mcpTool.callTool()`. （`mcpTool.callTool()` から得た生の Part[] 配列）
 * @returns A clean Part[] array ready for the scheduler. （スケジューラーにそのまま渡せる整った Part[] 配列）
 */
function transformMcpContentToParts(sdkResponse: Part[]): Part[] {
  const funcResponse = sdkResponse?.[0]?.functionResponse;
  const mcpContent = funcResponse?.response?.['content'] as McpContentBlock[];
  const toolName = funcResponse?.name || 'unknown tool';
  // Structured MCP output can contain required follow-up arguments (for
  // example CUA snapshot IDs and element tokens) absent from the text summary.
  // Preserve it for both ordinary tool turns and nested exec calls.
  // 日本語
  // 構造化された MCP 出力には、テキストの要約には無い、後続呼び出しに必須の引数（例: CUA のスナップショット ID や
  // 要素トークン）が含まれうる。通常のツールターンでも、入れ子の exec 呼び出しでも保持する。
  const structured = funcResponse?.response?.['structuredContent'];
  const structuredParts: Part[] =
    structured !== undefined ? [{ text: JSON.stringify(structured) }] : [];

  if (!Array.isArray(mcpContent)) {
    return structuredParts.length
      ? structuredParts
      : [{ text: '[Error: Could not parse tool response]' }];
  }

  const transformed = mcpContent.flatMap(
    (block: McpContentBlock): Part | Part[] | null => {
      switch (block.type) {
        case 'text':
          return transformTextBlock(block);
        case 'image':
        case 'audio':
          return transformImageAudioBlock(block, toolName);
        case 'resource':
          return transformResourceBlock(block, toolName);
        case 'resource_link':
          return transformResourceLinkBlock(block);
        default:
          return null;
      }
    },
  );

  const contentParts = transformed.filter(
    (part): part is Part => part !== null,
  );
  // Servers may already provide the compatibility JSON block recommended by
  // MCP. Do not double it when the exact serialized payload is already present.
  // （サーバーが MCP の推奨する互換用 JSON ブロックを既に含めている場合がある。完全に同じシリアライズ結果が
  // 既にあるなら二重に入れない）
  return contentParts.some((part) => part.text === structuredParts[0]?.text)
    ? contentParts
    : [...structuredParts, ...contentParts];
}

/**
 * Builds a human-readable display string from transformed Part[].
 * Text parts are shown directly; inline data is summarized by mime type.
 *
 * 日本語
 * 変換済みの Part[] から人間が読める表示用文字列を組み立てる。
 * テキストの Part はそのまま表示し、インラインデータは MIME タイプで要約する（例: "[image/png]"）。
 */
function getDisplayFromParts(parts: Part[]): string {
  if (parts.length === 0) {
    return '';
  }

  const displayParts: string[] = [];
  for (const part of parts) {
    if (part.text !== undefined) {
      displayParts.push(part.text);
    } else if (part.inlineData) {
      displayParts.push(`[${part.inlineData.mimeType}]`);
    }
  }

  return displayParts.join('\n');
}

// 【補足】表示用文字列の末尾に、切り詰め時に全文を退避したファイルのパス一覧を付け加える。
function getDisplayFromPartsWithPersistedOutput(
  parts: Part[],
  persistedOutputFiles: string[] | undefined,
): string {
  const display = getDisplayFromParts(parts);
  if (!persistedOutputFiles?.length) return display;

  const paths = persistedOutputFiles.map((file) => `- ${file}`).join('\n');
  return `${display}\nOutput too long and was saved to:\n${paths}`;
}

// 【補足】ツール名をプロバイダー（LLM API）が受け付ける形式に正規化する。実体は normalizeToolNameForProvider。
/** Visible for testing （テストのために公開している） */
export function generateValidName(name: string) {
  return normalizeToolNameForProvider(name);
}
