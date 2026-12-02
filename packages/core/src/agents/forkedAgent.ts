/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unified forked-agent execution primitive.
 *
 * The two execution paths are selected by whether cacheSafeParams is supplied:
 *
 *   WITH cacheSafeParams  → LlmChat single-turn, shares parent prompt
 *                            cache (systemInstruction + history). Tools are
 *                            stripped by default (NO_TOOLS) to prevent
 *                            function calls; pass preserveTools: true to
 *                            keep the parent's tools prefix for Anthropic
 *                            prompt-cache hits. Structured-output requests without preserved
 *                            tools use a synthetic schema-response tool.
 *                            Use for: /btw, suggestions, pipelined suggestions.
 *
 *   WITHOUT cacheSafeParams → AgentHeadless multi-turn, full tool access,
 *                              isolated session (no shared history).
 *                              Use for: memory extract, dream consolidation.
 *
 * Tool-deny for forked queries is enforced at the per-request level (NO_TOOLS)
 * unless the caller opts out via preserveTools to share the cache prefix.
 *
 * Callers (extractScheduler, dreamScheduler) own concurrency control.
 * runSideQuery() remains a separate primitive for structured-JSON calls that
 * need no conversation history at all (recall, forget, governance).
 *
 * 日本語
 * 会話から分岐したエージェントを実行する共通処理です。
 * cacheSafeParams を渡した場合は LlmChat の単一ターンを使い、親のプロンプトキャッシュ（systemInstruction と履歴）を共有します。既定では NO_TOOLS によりツールを除いて関数呼び出しを防ぎます。preserveTools: true を渡すと、Anthropic のプロンプトキャッシュに当たるよう親のツール定義を先頭に保持します。ツールを保持せずに構造化出力を求める場合は、スキーマに従う応答用のツールを個別に用意します。/btw、入力候補、段階的な候補の生成に使います。
 * cacheSafeParams を渡さない場合は AgentHeadless で複数ターンを実行します。ツールを使える独立したセッションで動き、履歴は共有しません。記憶の抽出と dream の統合で使います。
 * キャッシュを共有するために呼び出し元が preserveTools を選んだ場合を除き、NO_TOOLS を設定して分岐した問い合わせごとにツールを除きます。
 * extractScheduler と dreamScheduler など、呼び出し元が同時実行を管理します。想起、忘却、管理など、会話履歴を必要としない構造化 JSON の問い合わせには、引き続き別の runSideQuery() を使います。
 */

import type {
  Content,
  GenerateContentConfig,
  GenerateContentResponseUsageMetadata,
  Part,
  Schema,
} from '@google/genai';
import {
  runWithRuntimeContentGenerator,
  type RuntimeContentGeneratorView,
} from './runtime/agent-context.js';
import { ApprovalMode, type Config } from '../config/config.js';
import { LlmChat, StreamEventType } from '../core/llm-chat.js';
import { FunctionCallingConfigMode } from '../core/genai-compat.js';
import { createRuntimeContentGeneratorView } from '../models/content-generator-config.js';
import { createApprovalModeOverride } from '../tools/agent/agent.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  AgentHeadless,
  AgentEventEmitter,
  AgentEventType,
  AgentTerminateMode,
  ContextState,
  type ModelConfig,
  type PromptConfig,
  type RunConfig,
  type ToolConfig,
} from './index.js';
import { toModelVisibleSubagentResult } from './subagent-result.js';
import {
  buildModelIdContext,
  resolveModelId,
  type ResolvedModelId,
} from '../utils/modelId.js';
import { AuthType } from '../utils/auth-type.js';
import { ToolNames } from '../tools/tool-names.js';
import { getFunctionResponseParts } from '../services/compactionInputSlimming.js';
import { runWithChatRecordingSuppressed } from '../utils/chat-recording-suppression-context.js';
import { createChildAbortController } from '../utils/abortController.js';
import type { RetryInfo } from '../utils/rateLimit.js';

const debugLogger = createDebugLogger('FORKED_AGENT');

// ---------------------------------------------------------------------------
// CacheSafeParams — shared prompt-cache slot
// ---------------------------------------------------------------------------
//
// 日本語
// CacheSafeParams はプロンプトキャッシュを共有するための保存領域です。

/**
 * Snapshot of the main conversation's cache-critical parameters.
 * Captured after each successful main turn so forked queries share the same
 * prompt prefix (systemInstruction + history) for cache hits.
 *
 * 日本語
 * メインの会話のキャッシュに関わるパラメーターのスナップショットです。メインターンが成功するたびに取得し、分岐した問い合わせが同じプロンプトの先頭（systemInstruction と履歴）を送ってキャッシュを使えるようにします。
 */
export interface CacheSafeParams {
  /** Full generation config including systemInstruction and tools （systemInstruction とツールを含む生成設定全体です。） */
  generationConfig: GenerateContentConfig;
  /**
   * Curated conversation history with copied Content, parts arrays, and Part
   * objects. Nested functionResponse parts are copied too; leaf payloads remain
   * shared and must not be mutated.
   *
   * 日本語
   * 選別済みの会話履歴です。Content、parts の配列、Part オブジェクトを複製し、入れ子の functionResponse の要素も複製します。末端のデータは共有するため、変更してはいけません。
   */
  history: Content[];
  /** Model identifier （モデル ID です。） */
  model: string;
  /** Version number — increments when systemInstruction or tools change （systemInstruction またはツールが変わると増えるバージョン番号です。） */
  version: number;
  /**
   * The session that saved these params. The slot is a process-global, so
   * in a multi-session daemon it can hold another session's params; readers
   * must match this against their own session id before trusting it, or a
   * forked query could be built from a different session's transcript
   * (cross-session content leak) (#9233).
   *
   * 日本語
   * このパラメーターを保存したセッションです。保存領域はプロセス全体で共有するため、複数セッションを扱うデーモンでは、別のセッションの値を保持している場合があります。読み取り側は自身のセッション ID との一致を確認し、分岐した問い合わせに別のセッションの会話記録が入らないようにします（#9233）。
   */
  sessionId?: string;
}

// Module-level slot written after each successful main turn.
//
// 日本語
// 各メインターンの成功後に書き込む、モジュール内の保存領域です。
let currentCacheSafeParams: CacheSafeParams | null = null;
let currentVersion = 0;

function clonePart(part: Part): Part {
  const nested = getFunctionResponseParts(part);
  if (!nested) return { ...part };
  return {
    ...part,
    functionResponse: {
      ...part.functionResponse,
      parts: nested.map((inner) => ({ ...inner })),
    },
  };
}

function copyHistoryContainers(history: Content[]): Content[] {
  return history.map((content) => ({
    ...content,
    ...(content.parts ? { parts: content.parts.map(clonePart) } : {}),
  }));
}

/**
 * Save cache-safe params after a successful main conversation turn.
 * Called from LlmClient.sendMessageStream() on successful completion.
 *
 * 日本語
 * メインの会話ターンが成功した後に、キャッシュ用のパラメーターを保存します。LlmClient.sendMessageStream() から正常終了時に呼び出します。
 */
export function saveCacheSafeParams(
  generationConfig: GenerateContentConfig,
  history: Content[],
  model: string,
  sessionId?: string,
): void {
  const prevConfig = currentCacheSafeParams?.generationConfig;
  const sysChanged =
    !prevConfig ||
    JSON.stringify(prevConfig.systemInstruction) !==
      JSON.stringify(generationConfig.systemInstruction);
  const toolsChanged =
    !prevConfig ||
    JSON.stringify(prevConfig.tools) !== JSON.stringify(generationConfig.tools);

  if (sysChanged || toolsChanged) {
    currentVersion++;
  }

  currentCacheSafeParams = {
    generationConfig: structuredClone(generationConfig),
    history: copyHistoryContainers(history),
    model,
    version: currentVersion,
    sessionId,
  };
}

/**
 * Get the current cache-safe params, or null if not yet captured or owned by
 * another session. Production readers must pass their session id; omitting it
 * is retained for tests and callers that inspect the raw process-global slot.
 *
 * 日本語
 * 現在のキャッシュ用パラメーターを返します。まだ保存していないか別のセッションの値なら null です。実運用の読み取り側はセッション ID を渡す必要があります。ID の省略はテストや、プロセス全体の保存領域を直接検査する呼び出し元向けに残しています。
 */
export function getCacheSafeParams(
  expectedSessionId?: string,
): CacheSafeParams | null {
  if (!currentCacheSafeParams) return null;
  if (
    expectedSessionId !== undefined &&
    currentCacheSafeParams.sessionId !== expectedSessionId
  ) {
    debugLogger.debug(
      `CacheSafeParams session_mismatch: requested=${expectedSessionId}, cached=${currentCacheSafeParams.sessionId ?? '(none)'}`,
    );
    return null;
  }
  return {
    generationConfig: structuredClone(currentCacheSafeParams.generationConfig),
    history: copyHistoryContainers(currentCacheSafeParams.history),
    model: currentCacheSafeParams.model,
    version: currentCacheSafeParams.version,
    sessionId: currentCacheSafeParams.sessionId,
  };
}

export function getCacheSafeParamsSessionId(): string | undefined {
  return currentCacheSafeParams?.sessionId;
}

/**
 * Clear cache-safe params (e.g., on session reset).
 *
 * 日本語
 * セッションのリセット時などに、キャッシュ用のパラメーターを消去します。
 */
export function clearCacheSafeParams(): void {
  currentCacheSafeParams = null;
}

// ---------------------------------------------------------------------------
// Forked chat — shared by runForkedAgent (cache path) and speculation
// ---------------------------------------------------------------------------
//
// 日本語
// キャッシュを使う runForkedAgent と先読みが共有する、分岐先のチャットです。

/**
 * Per-request config that strips tools so the model never produces function
 * calls. Applied by default in the cache path; skipped when preserveTools
 * is true (to share the Anthropic prompt-cache prefix).
 *
 * 日本語
 * モデルが関数呼び出しを出力できないよう、ツールを除くリクエスト単位の設定です。キャッシュを使う経路では既定で適用します。preserveTools が true の場合は、Anthropic のプロンプトキャッシュの先頭を共有するため省略します。
 */
const NO_TOOLS = Object.freeze({ tools: [] as const }) as Pick<
  GenerateContentConfig,
  'tools'
>;

/**
 * Create an isolated LlmChat that shares the main conversation's
 * generationConfig (including systemInstruction, tools, and history).
 *
 * Used by runForkedAgent (cache path) and directly by speculation.ts which
 * needs its own multi-turn tool-execution loop with OverlayFs interception.
 *
 * 日本語
 * メインの会話と generationConfig（systemInstruction、ツール、履歴を含む）を共有する独立した LlmChat を作ります。
 * キャッシュを使う runForkedAgent に加え、OverlayFs で操作を受け取る独自の複数ターンのツール実行ループを必要とする speculation.ts が直接利用します。
 */
export function createForkedChat(
  config: Config,
  params: CacheSafeParams,
  options: { fullHistory?: boolean } = {},
): LlmChat {
  const maxHistoryEntries = 40;
  const history =
    !options.fullHistory && params.history.length > maxHistoryEntries
      ? params.history.slice(-maxHistoryEntries)
      : params.history;

  const forkedChat = new LlmChat(
    config,
    {
      ...params.generationConfig,
      // Disable thinking for forked queries — no reasoning tokens needed,
      // and it doesn't affect the cache prefix.
      //
      // 日本語
      // 分岐した問い合わせでは推論トークンが不要なので、思考を無効にします。
      // キャッシュの対象になる先頭部分には影響しません。
      thinkingConfig: { includeThoughts: false },
    },
    [...history],
    undefined, // no chatRecordingService（chatRecordingService は設定しません。）
    undefined, // no telemetryService（telemetryService は設定しません。）
  );
  // The fork shares the parent's ToolRegistry; its history rewrites must
  // not touch the parent's loaded-skill tracking.
  //
  // 日本語
  // 分岐は親の ToolRegistry を共有します。分岐の履歴を書き換えても、
  // 親の読み込み済みスキルの追跡には影響させません。
  forkedChat.isForkedChat = true;
  return forkedChat;
}

interface ForkedModelRuntime {
  model: string;
  authType?: AuthType;
  runtimeView?: RuntimeContentGeneratorView;
}

async function buildForkedModelRuntime(
  base: Config,
  contentGeneratorOwner: Config,
  modelSelector: string,
): Promise<ForkedModelRuntime> {
  const endpointIndex = modelSelector.indexOf('\0');
  const registryBaseUrl =
    endpointIndex < 0
      ? undefined
      : modelSelector.slice(endpointIndex + 1) || null;
  const resolvedModel = resolveModelId(
    endpointIndex < 0 ? modelSelector : modelSelector.slice(0, endpointIndex),
    buildModelIdContext(base),
  );
  // When the selector cannot resolve (e.g. `fast` with no fast model
  // configured, or `inherit` on a config without a current model), fall back
  // to the parent session model instead of passing the raw selector string
  // to the provider. Matches the subagent path, where an unresolvable
  // selector means "inherit parent".
  //
  // 日本語
  // 高速モデルを設定していない場合の fast や、現在のモデルがない設定での inherit など、
  // セレクターを解決できないときは、
  // セレクターの文字列自体をプロバイダーへ送らず、
  // 親セッションのモデルに戻します。
  // 解決できないセレクターで親を継承するサブエージェントの動作と同じです。
  const model = resolvedModel?.modelId ?? base.getModel();
  const runtimeView = await buildForkedRuntimeContentGeneratorView(
    base,
    contentGeneratorOwner,
    resolvedModel,
    registryBaseUrl,
  );

  return {
    model,
    authType:
      resolvedModel?.authType ?? base.getContentGeneratorConfig?.()?.authType,
    runtimeView,
  };
}

async function buildForkedRuntimeContentGeneratorView(
  base: Config,
  contentGeneratorOwner: Config,
  resolvedModel: ResolvedModelId | undefined,
  registryBaseUrl?: string | null,
): Promise<RuntimeContentGeneratorView | undefined> {
  if (!resolvedModel?.authType) return undefined;

  const currentContentGeneratorConfig = base.getContentGeneratorConfig?.();
  const currentAuthType = currentContentGeneratorConfig?.authType;
  const currentModel =
    currentContentGeneratorConfig?.model ?? base.getModel?.();
  if (
    resolvedModel.authType === currentAuthType &&
    resolvedModel.modelId === currentModel &&
    registryBaseUrl === undefined
  ) {
    return undefined;
  }

  return createRuntimeContentGeneratorView(
    base,
    contentGeneratorOwner,
    resolvedModel.modelId,
    {
      authType: resolvedModel.authType,
      ...(registryBaseUrl !== undefined ? { registryBaseUrl } : {}),
    },
  );
}

function runWithForkedModelRuntime<T>(
  runtime: ForkedModelRuntime,
  fn: (model: string) => Promise<T>,
): Promise<T> {
  const run = () => fn(runtime.model);
  return runtime.runtimeView
    ? runWithRuntimeContentGenerator(runtime.runtimeView, run)
    : run();
}

/**
 * Run a direct forked-chat loop under the runtime view required by the
 * selected model. This is used by speculation, which owns its own multi-turn
 * loop instead of going through runForkedAgent().
 *
 * 日本語
 * 選択したモデルが必要とするランタイム設定で、分岐したチャットのループを直接実行します。先読みは runForkedAgent() を経由せず、自身の複数ターンのループでこれを使います。
 */
export async function runWithForkedChatModel<T>(
  config: Config,
  modelSelector: string,
  fn: (model: string) => Promise<T>,
): Promise<T> {
  const runtime = await buildForkedModelRuntime(config, config, modelSelector);
  return runWithForkedModelRuntime(runtime, fn);
}

// ---------------------------------------------------------------------------
// ForkedQueryResult — returned by cache-path runForkedAgent
// ---------------------------------------------------------------------------
//
// 日本語
// キャッシュを使う runForkedAgent が返す ForkedQueryResult です。

/**
 * Result from a cache-path runForkedAgent (with cacheSafeParams).
 * Single-turn. Tools are stripped by default, or replaced with a synthetic
 * schema-response tool when structured output is requested. preserveTools
 * retains the parent tool prefix and uses responseJsonSchema instead.
 *
 * 日本語
 * cacheSafeParams を使う単一ターンの runForkedAgent の結果です。既定でツールを除き、構造化出力が必要な場合はスキーマに従う応答用のツールに置き換えます。preserveTools を指定すれば親のツール定義を保持し、代わりに responseJsonSchema を使います。
 */
export interface ForkedQueryResult {
  /** Extracted text response, or null if no text （応答から取り出したテキストです。テキストがなければ null です。） */
  text: string | null;
  /** Parsed JSON result if jsonSchema was provided （jsonSchema を指定した場合の、解析済みの JSON の結果です。） */
  jsonResult?: Record<string, unknown>;
  /** Token usage metrics （トークンの使用量です。） */
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheHitTokens: number;
  };
  /** Resolved model id used for the query (after selector/alias resolution). （セレクターや別名を解決した後、問い合わせで実際に使ったモデル ID です。） */
  model: string;
  /** Name of the first non-schema function call the model emitted, if any. （モデルがスキーマ応答以外の関数呼び出しを出力した場合、その最初の呼び出しの名前です。） */
  toolCallName?: string;
}

function extractQueryUsage(
  metadata?: GenerateContentResponseUsageMetadata,
): ForkedQueryResult['usage'] {
  return {
    inputTokens: metadata?.promptTokenCount ?? 0,
    outputTokens: metadata?.candidatesTokenCount ?? 0,
    cacheHitTokens: metadata?.cachedContentTokenCount ?? 0,
  };
}

function asJsonObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// ---------------------------------------------------------------------------
// ForkedAgentParams / ForkedAgentResult — AgentHeadless path
// ---------------------------------------------------------------------------
//
// 日本語
// AgentHeadless の経路で使う ForkedAgentParams と ForkedAgentResult です。

/**
 * Overloaded params for runForkedAgent.
 *
 * Supply `cacheSafeParams` to run the cache path (single-turn, no tools,
 * shares parent prompt cache). Omit it to run the AgentHeadless path
 * (multi-turn, full tool access, isolated session).
 *
 * 日本語
 * runForkedAgent のオーバーロードの引数です。
 * cacheSafeParams を渡すと、ツールなしの単一ターンで親のプロンプトキャッシュを共有する経路になります。省略すれば、ツールを使える独立したセッションで複数ターンを実行する AgentHeadless の経路になります。
 */
export type ForkedAgentParams = CachePathParams | AgentPathParams;

/** Cache path: single-turn, shares parent prompt cache. （キャッシュを使う経路です。単一ターンで親のプロンプトキャッシュを共有します。） */
export interface CachePathParams {
  /** Runtime config. （ランタイム設定です。） */
  config: Config;
  /** The user message to send to the forked chat. （分岐先のチャットへ送るユーザーメッセージです。） */
  userMessage: string;
  /** CacheSafeParams snapshot from the main session (required). （メインセッションの CacheSafeParams のスナップショットです。必須です。） */
  cacheSafeParams: CacheSafeParams;
  /** Optional JSON schema for structured output. （構造化出力に使う任意の JSON スキーマです。） */
  jsonSchema?: Record<string, unknown>;
  /** Model override (defaults to cacheSafeParams.model). （モデルを上書きする値です。既定は cacheSafeParams.model です。） */
  model?: string;
  /** External cancellation signal. （外部からキャンセルするためのシグナルです。） */
  abortSignal?: AbortSignal;
  /** Do not route the query through configured model fallbacks. （設定済みのモデルへのフォールバックは、この問い合わせでは使いません。） */
  disableModelFallbacks?: boolean;
  /** Receives answer text as it arrives, excluding thoughts and tool calls. （思考とツール呼び出しを除き、届いた回答のテキストを受け取ります。） */
  onText?: (text: string) => void | Promise<void>;
  /**
   * Called when the stream retries. `restart` is true when the retry re-sends
   * the request from scratch, so text already passed to `onText` is void.
   *
   * 日本語
   * ストリームを再試行するときに呼びます。リクエストを先頭から送り直す場合は restart が true になり、それまでに onText へ渡したテキストは無効になります。
   */
  onRetry?: (event: {
    restart: boolean;
    retryInfo?: RetryInfo;
  }) => void | Promise<void>;
  /** Keep the whole parent history instead of the default 40-entry tail. （既定の末尾 40 件に絞らず、親の履歴全体を保持します。） */
  fullHistory?: boolean;
  /**
   * With preserveTools, keep the tool declarations but ask the provider not
   * to call them. Ignored when jsonSchema is set.
   *
   * 日本語
   * preserveTools と一緒に指定すると、ツールの宣言を残しつつ呼び出さないようプロバイダーへ求めます。jsonSchema を設定した場合は無視します。
   */
  disableFunctionCalls?: boolean;
  /**
   * When true, keep the parent's tools in the per-request config so the
   * Anthropic prompt-cache key (system + tools) matches the main agent's.
   * Default (false/omitted): strip tools via NO_TOOLS to prevent function
   * calls — appropriate for most forked queries. Structured output retains
   * the parent tools when this is true.
   *
   * 日本語
   * true の場合は、親のツールをリクエスト単位の設定に保持し、Anthropic のプロンプトキャッシュのキー（システムの指示とツール）がメインのエージェントと一致するようにします。既定の false または省略時は NO_TOOLS でツールを除き、関数呼び出しを防ぎます。多くの分岐の問い合わせではこれが適切です。true の場合は、構造化出力でも親のツールを保持します。
   */
  preserveTools?: boolean;
}

/** AgentHeadless path: multi-turn, full tool access, isolated session. （AgentHeadless の経路です。ツールを使える独立したセッションで複数ターンを実行します。） */
export interface AgentPathParams {
  /** Unique name for this agent run (for logging and telemetry). （このエージェントの実行に固有の名前です。ログとテレメトリに使います。） */
  name: string;
  /** Runtime config. ApprovalMode is forced to YOLO internally. （ランタイム設定です。内部で ApprovalMode を YOLO に設定します。） */
  config: Config;
  /** Task prompt sent as the initial user message. （最初のユーザーメッセージとして送るタスクのプロンプトです。） */
  taskPrompt: string;
  /** System prompt defining the agent's persona and constraints. （エージェントの役割と制約を定めるシステムプロンプトです。） */
  systemPrompt: string;
  /** Model override (defaults to fast model selector, then current model). （モデルを上書きする指定です。既定では高速モデルのセレクターを優先し、次に現在のモデルを使います。） */
  model?: string;
  /** Maximum number of agent turns (default: unlimited). （エージェントが実行できるターンの最大数です。既定は無制限です。） */
  maxTurns?: number;
  /** Maximum execution time in minutes (default: unlimited). （実行時間の上限です。単位は分で、既定は無制限です。） */
  maxTimeMinutes?: number;
  /**
   * Allowed tools. Pass a string array to restrict access.
   * Omit (undefined) to allow all available tools.
   * Pass an empty array to deny all tools (single-turn text output only).
   *
   * 日本語
   * 許可するツールです。文字列の配列で利用範囲を制限します。undefined または省略時は利用可能な全ツールを許可します。空の配列の場合は全ツールを拒否し、一ターンのテキスト出力だけを行います。
   */
  tools?: string[];
  /**
   * Optional parent conversation history to inject for richer context.
   * Ensures the agent sees the conversation without re-serializing it.
   * Must end with a `model` role entry; call buildAgentHistory() to enforce this.
   *
   * 日本語
   * 文脈を補うために挿入する任意の親の会話履歴です。シリアライズし直さなくてもエージェントが会話を読めます。末尾は model ロールの項目である必要があるので、buildAgentHistory() でそろえてください。
   */
  extraHistory?: Content[];
  /**
   * Preserve an explicit empty `extraHistory` as caller-owned history.
   * Most callers use [] to mean "no prior history"; keep that as undefined so
   * AgentCore still bootstraps workspace env context. Clean remember sets this
   * to intentionally suppress that bootstrap.
   *
   * 日本語
   * 明示的に空の extraHistory を渡したとき、呼び出し元が管理する履歴として保持します。多くの呼び出し元の [] は以前の履歴なしを意味するので、undefined にして AgentCore がワークスペースの初期コンテキストを加えられるようにします。クリーン状態の記憶処理では、この指定で初期コンテキストを意図的に省略します。
   */
  preserveEmptyExtraHistory?: boolean;
  /** External cancellation signal. （外部からキャンセルするためのシグナルです。） */
  abortSignal?: AbortSignal;
  /** Suppress chat-recording UI telemetry for hidden internal agents. （非表示の内部エージェントでは、会話記録用の UI テレメトリを抑制します。） */
  suppressChatRecording?: boolean;
  /**
   * Complete the run as soon as the first successful file write succeeds.
   * Pass a predicate to restrict early completion to matching paths — the
   * remember caller excludes MEMORY.md, whose write does not count as a
   * memory update on its own.
   *
   * 日本語
   * 最初のファイル書き込みに成功した時点で実行を完了します。判定関数を渡すと、条件に一致するパスだけで早期完了します。記憶処理は、単体の書き込みでは記憶の更新に数えない MEMORY.md を対象外にします。
   */
  completeAfterFirstSuccessfulWrite?: boolean | ((filePath: string) => boolean);
}

export interface ForkedAgentResult {
  status: 'completed' | 'failed' | 'cancelled';
  /** Final text output from the agent's last response. （エージェントの最後の応答から得た最終テキストです。） */
  finalText?: string;
  /** AgentTerminateMode string explaining why the agent stopped. （エージェントの終了理由を示す AgentTerminateMode の文字列です。） */
  terminateReason?: string;
  /** File paths observed in path-like tool call arguments during execution. （実行中のツール呼び出しで、パスを表す引数から観測したファイルパスです。） */
  filesTouched: string[];
  /** File paths from successful non-mutating tool results. （変更を行わないツールが成功した場合に得たファイルパスです。） */
  filesRead?: string[];
  /** File paths from successful mutating tool results. （変更を行うツールが成功した場合に得たファイルパスです。） */
  filesWritten?: string[];
  /** Aggregate model usage for this isolated agent run. （独立したこのエージェント実行におけるモデル使用量の合計です。） */
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
}

/**
 * Extracts file paths from a tool call's args object.
 * Matches any arg key that contains "path", "file", or "target".
 *
 * 日本語
 * ツール呼び出しの args オブジェクトからファイルパスを取り出します。キーに "path"、"file"、"target" のいずれかを含む引数が対象です。
 */
function extractFilePathsFromArgs(args: Record<string, unknown>): string[] {
  const matches = new Set<string>();

  const visit = (value: unknown, key?: string): void => {
    if (typeof value === 'string') {
      const normalizedKey = key?.toLowerCase() ?? '';
      if (
        normalizedKey.includes('path') ||
        normalizedKey.includes('file') ||
        normalizedKey.includes('target')
      ) {
        matches.add(value);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, key);
      return;
    }
    if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        visit(v, k);
      }
    }
  };

  visit(args);
  return [...matches];
}

function isMutatingFileTool(toolName: string): boolean {
  return toolName === ToolNames.WRITE_FILE || toolName === ToolNames.EDIT;
}

/**
 * Unified forked-agent execution primitive.
 *
 * Two overloads selected by the shape of `params`:
 *
 *   params.cacheSafeParams present  → cache path (ForkedQueryResult)
 *     Single-turn, tools stripped by default (preserveTools overrides),
 *     shares parent prompt cache.
 *     Use for: /btw, suggestions, pipelined suggestions.
 *
 *   params.taskPrompt present        → agent path (ForkedAgentResult)
 *     Multi-turn AgentHeadless, full tool access, isolated session.
 *     Use for: memory extract, dream consolidation.
 *
 * 日本語
 * 分岐したエージェントを実行する共通処理です。
 * params.cacheSafeParams がある場合はキャッシュを使う経路で、ForkedQueryResult を返します。一ターンで親のプロンプトキャッシュを共有し、既定ではツールを除きます。preserveTools で上書きできます。/btw、入力候補、段階的な候補の生成に使います。
 * params.taskPrompt がある場合はエージェントの経路で、ForkedAgentResult を返します。ツールを使える独立したセッションで AgentHeadless を複数ターン動かします。記憶の抽出と dream の統合に使います。
 */
export async function runForkedAgent(
  params: CachePathParams,
): Promise<ForkedQueryResult>;
export async function runForkedAgent(
  params: AgentPathParams,
): Promise<ForkedAgentResult>;
export async function runForkedAgent(
  params: ForkedAgentParams,
): Promise<ForkedQueryResult | ForkedAgentResult> {
  // ── Cache path ────────────────────────────────────────────────────────────
  //
  // 日本語
  // キャッシュを使う経路
  if ('cacheSafeParams' in params) {
    const {
      config,
      userMessage,
      cacheSafeParams,
      jsonSchema,
      abortSignal,
      preserveTools,
      disableModelFallbacks,
      fullHistory,
      disableFunctionCalls,
    } = params;
    const modelSelector = params.model ?? cacheSafeParams.model;
    const modelRuntime = await buildForkedModelRuntime(
      config,
      config,
      modelSelector,
    );

    return runWithForkedModelRuntime(modelRuntime, async (model) => {
      const chat = createForkedChat(config, cacheSafeParams, { fullHistory });

      // Anthropic has no `tool_choice: none`, so preserving its tools cannot
      // disable calls; strip them instead of leaving tool choice on `auto`.
      //
      // 日本語
      // Anthropic には tool_choice: none がなく、ツールを保持したままでは
      // 呼び出しを無効にできません。選択を auto のままにせずツールを除きます。
      const preserveParentTools =
        preserveTools &&
        !(
          disableFunctionCalls &&
          !jsonSchema &&
          modelRuntime.authType === AuthType.USE_ANTHROPIC
        );
      const requestConfig: GenerateContentConfig = preserveParentTools
        ? {}
        : { ...NO_TOOLS };
      if (abortSignal) requestConfig.abortSignal = abortSignal;
      if (jsonSchema && preserveTools) {
        requestConfig.responseMimeType = 'application/json';
        requestConfig.responseJsonSchema = jsonSchema;
      } else if (jsonSchema) {
        requestConfig.tools = [
          {
            functionDeclarations: [
              {
                name: 'respond_in_schema',
                description: 'Provide the response in the required schema',
                parameters: jsonSchema as Schema,
              },
            ],
          },
        ];
        requestConfig.toolConfig = {
          functionCallingConfig: {
            mode: FunctionCallingConfigMode.ANY,
            allowedFunctionNames: ['respond_in_schema'],
          },
        };
      } else if (preserveParentTools && disableFunctionCalls) {
        requestConfig.toolConfig = {
          functionCallingConfig: { mode: FunctionCallingConfigMode.NONE },
        };
      }

      const sendParams = {
        message: [{ text: userMessage }],
        config: requestConfig,
      };
      const stream = disableModelFallbacks
        ? await chat.sendMessageStream(
            model,
            sendParams,
            'forked_query',
            undefined,
            { disableModelFallbacks: true },
          )
        : await chat.sendMessageStream(model, sendParams, 'forked_query');

      let fullText = '';
      let usage: ForkedQueryResult['usage'] = {
        inputTokens: 0,
        outputTokens: 0,
        cacheHitTokens: 0,
      };
      let jsonResult: Record<string, unknown> | undefined;
      let toolCallName: string | undefined;

      for await (const event of stream) {
        if (event.type === StreamEventType.RETRY) {
          const restart = !event.isContinuation;
          if (restart) fullText = '';
          if (params.onRetry) {
            await params.onRetry({ restart, retryInfo: event.retryInfo });
          }
          continue;
        }
        if (event.type !== StreamEventType.CHUNK) continue;
        const response = event.value;
        const parts = response.candidates?.[0]?.content?.parts ?? [];

        const schemaCall = parts.find(
          (part) => part.functionCall?.name === 'respond_in_schema',
        )?.functionCall;
        if (schemaCall?.args) {
          jsonResult ??= asJsonObject(schemaCall.args);
        }

        // Defensive: when preserveTools is true the model could produce an
        // unexpected parent function call instead of text. Log and discard it.
        //
        // 日本語
        // preserveTools が true の場合に備え、モデルがテキストの代わりに
        // 親のツールを予期せず呼び出したら、ログを残して破棄します。
        const strayCall = parts.find(
          (part) =>
            part.functionCall && part.functionCall.name !== 'respond_in_schema',
        )?.functionCall;
        if (preserveTools && strayCall) {
          toolCallName ??= strayCall.name;
          debugLogger.warn(
            'Cache-path forked query received functionCall with preserveTools; discarding.',
          );
        }

        const text = parts
          .filter((p) => !(p as Record<string, unknown>)['thought'])
          .filter((p) => !(p as Record<string, unknown>)['functionCall'])
          .map((p) => p.text ?? '')
          .join('');
        if (text) {
          fullText += text;
          if (params.onText) await params.onText(text);
        }
        if (response.usageMetadata)
          usage = extractQueryUsage(response.usageMetadata);
      }

      const trimmed = fullText.trim() || null;
      if (jsonSchema && !jsonResult && trimmed) {
        try {
          jsonResult = asJsonObject(JSON.parse(trimmed) as unknown);
        } catch {
          // non-JSON response despite schema constraint — treat as text
          //
          // 日本語
          // スキーマの制約があっても JSON でない応答が届いた場合は、テキストとして扱います。
        }
      }

      return {
        text: trimmed,
        jsonResult,
        usage,
        model,
        ...(toolCallName ? { toolCallName } : {}),
      };
    });
  }

  // ── AgentHeadless path ────────────────────────────────────────────────────
  // `createApprovalModeOverride` rebuilds the tool registry on the YOLO
  // wrapper Config so core file tools (`EditTool` / `WriteFileTool` /
  // `ReadFileTool`) resolve `this.config` to the wrapper, not to the
  // parent. Without that rebuild the YOLO override is silently ignored
  // on the bound-tool path (parent's pre-bound tool instances keep
  // reading the parent's approval mode), and the wrapper's own
  // `FileReadCache` lazy-init is bypassed too.
  //
  // Consumers that pre-wrap with `createMemoryScopedAgentConfig`
  // (memory extraction / dream agent) compose correctly: the YOLO
  // wrapper's bound tools resolve `this.config.getPermissionManager()`
  // through the prototype chain to the scoped wrapper's own override,
  // while `this.config.getApprovalMode()` lands on YOLO.
  //
  // 日本語
  // AgentHeadless を使う経路
  // createApprovalModeOverride は YOLO のラッパーとなる Config にツールレジストリを再構築します。
  // コアのファイル操作ツールである EditTool、WriteFileTool、
  // ReadFileTool の this.config が親ではなくラッパーを指すようにします。
  // レジストリを作り直さないと、親に結び付いたツールは
  // 引き続き親の承認モードを読み、
  // 上書きした YOLO が効きません。
  // ラッパー自身の FileReadCache も遅延初期化されなくなります。
  //
  // 記憶抽出や dream の呼び出し元が先に createMemoryScopedAgentConfig で包んでも、
  // 二つの設定を組み合わせて使えます。YOLO のラッパーに結び付くツールは、
  // this.config.getPermissionManager() をプロトタイプチェーンから解決し、
  // 範囲を絞ったラッパーの上書きを使います。
  // this.config.getApprovalMode() は YOLO を返します。
  const { config: yoloConfig, cleanup: restoreParentPM } =
    await createApprovalModeOverride(params.config, ApprovalMode.YOLO);
  // YOLO never triggers strip → restoreParentPM is a no-op. Kept for
  // API symmetry with the other createApprovalModeOverride callers; if
  // this function ever switches away from YOLO the lifecycle stays
  // correct without further refactor.
  //
  // 日本語
  // YOLO は権限の一時的な除去を行わないので、restoreParentPM は何もしません。
  // createApprovalModeOverride のほかの呼び出し元と同じ後片付けを残します。
  // 将来この関数が YOLO 以外を使う場合も、
  // ライフサイクルに別の変更を加えずに済みます。
  const filesTouched = new Set<string>();
  const pendingFileCalls = new Map<
    string,
    { paths: string[]; mutating: boolean }
  >();
  const filesWritten = new Set<string>();
  const filesRead = new Set<string>();
  let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

  const initialMessages =
    params.extraHistory &&
    (params.extraHistory.length > 0 || params.preserveEmptyExtraHistory)
      ? params.extraHistory
      : undefined;
  const promptConfig: PromptConfig = {
    systemPrompt: params.systemPrompt,
    initialMessages,
  };
  const modelSelector =
    params.model ?? params.config.getFastModel?.() ?? params.config.getModel();
  const modelRuntime = await buildForkedModelRuntime(
    params.config,
    yoloConfig,
    modelSelector,
  );
  const modelConfig: ModelConfig = {
    model: modelRuntime.model,
  };
  const runConfig: RunConfig = {
    max_turns: params.maxTurns,
    max_time_minutes: params.maxTimeMinutes,
  };
  const toolConfig: ToolConfig | undefined =
    params.tools !== undefined ? { tools: params.tools } : undefined;
  const executionController = createChildAbortController(params.abortSignal);
  let completedAfterWrite = false;
  // Identity marker for the run's own early-completion abort, so the
  // execute catch below can tell it apart from an external cancel
  // that races it — an external cancel must still reject the run.
  //
  // 日本語
  // 実行自身による早期完了時の中止を区別するための印です。
  // 下の execute の catch で、同時に届く外部からのキャンセルと
  // 見分けます。外部のキャンセルの場合は引き続き実行を拒否します。
  const selfAbortReason = new DOMException(
    'Early completion after successful write',
    'AbortError',
  );

  const emitter = new AgentEventEmitter();
  emitter.on(AgentEventType.TOOL_CALL, (event) => {
    const filePaths = extractFilePathsFromArgs(event.args);
    for (const filePath of filePaths) {
      filesTouched.add(filePath);
    }
    pendingFileCalls.set(event.callId, {
      paths: filePaths,
      mutating: isMutatingFileTool(event.name),
    });
  });
  emitter.on(AgentEventType.TOOL_RESULT, (event) => {
    const pending = pendingFileCalls.get(event.callId);
    pendingFileCalls.delete(event.callId);
    if (!event.success) {
      return;
    }
    if (pending && !pending.mutating) {
      for (const filePath of pending.paths) filesRead.add(filePath);
    }
    const filePaths = pending?.mutating ? pending.paths : [];
    for (const filePath of filePaths) {
      filesWritten.add(filePath);
    }
    const completesEarly =
      params.completeAfterFirstSuccessfulWrite === true
        ? filePaths.length > 0
        : typeof params.completeAfterFirstSuccessfulWrite === 'function'
          ? filePaths.some(params.completeAfterFirstSuccessfulWrite)
          : false;
    if (completesEarly && !executionController.signal.aborted) {
      completedAfterWrite = true;
      // Defer the abort out of this emitter handler: agent-core emits a
      // parallel batch's TOOL_RESULT events one by one, and aborting
      // synchronously re-enters its onAbort mid-emission, which replaces
      // the still-unemitted real successes of the same batch with
      // synthetic cancellation failures — truncating filesWritten below
      // the writes that actually landed on disk.
      //
      // 日本語
      // イベントハンドラーを抜けてから中止を行います。
      // agent-core は並行処理の TOOL_RESULT を一件ずつ送るので、
      // 同期的に中止すると通知の途中で onAbort に再入します。
      // まだ通知していない同じ一括処理の成功が、
      // 中止による仮の失敗に置き換わります。結果、filesWritten が
      // 実際のディスクへの書き込みより少なくなります。
      setImmediate(() => executionController.abort(selfAbortReason));
    }
  });

  emitter.on(AgentEventType.FINISH, (event) => {
    usage = {
      inputTokens: event.inputTokens ?? 0,
      outputTokens: event.outputTokens ?? 0,
      totalTokens: event.totalTokens ?? 0,
    };
  });

  try {
    const headless = await AgentHeadless.create(
      params.name,
      yoloConfig,
      promptConfig,
      modelConfig,
      runConfig,
      toolConfig,
      emitter,
      undefined,
      modelRuntime.runtimeView,
    );

    const context = new ContextState();
    context.set('task_prompt', params.taskPrompt);
    context.set('hook_context', '');
    const execute = () =>
      runWithForkedModelRuntime(modelRuntime, async () => {
        await headless.execute(context, executionController.signal);
      });

    try {
      if (params.suppressChatRecording) {
        await runWithChatRecordingSuppressed(execute);
      } else {
        await execute();
      }
    } catch (err) {
      // The deferred self-abort lands after the reasoning loop's
      // post-batch abort check, inside the next model round, so the
      // run can reject with an AbortError even though the goal write
      // is already on disk. Fall through to the completedAfterWrite
      // return for that self-triggered abort; every other failure
      // (external cancels included) propagates.
      //
      // 日本語
      // 保留した自己中止は、推論ループが一括処理後の中止を確認した後、
      // 次のモデルラウンドの途中で届くことがあります。
      // 目的の書き込みがすでに完了していても、
      // 実行が AbortError で拒否される場合があります。
      // 実行自身による中止は completedAfterWrite を返す処理に進め、
      // 外部のキャンセルを含むほかの失敗はそのまま伝えます。
      if (
        !completedAfterWrite ||
        executionController.signal.reason !== selfAbortReason
      ) {
        throw err;
      }
    }

    const terminateReason = headless.getTerminateMode();
    const finalText = completedAfterWrite
      ? undefined
      : toModelVisibleSubagentResult(
          headless.getFinalText(),
          terminateReason,
        ) || undefined;
    const touched = [...filesTouched];
    const written = [...filesWritten];

    // The reject path above consults the abort identity; this one must too.
    // When the external cancel lands on a batch boundary agent-core RESOLVES
    // cancelled rather than throwing, so the catch never runs — and without
    // this gate the latched early completion converted that cancellation into
    // a successful GOAL result. The same user action then yielded opposite
    // outcomes depending only on which event-loop boundary the cancel hit.
    //
    // 日本語
    // 上の拒否経路と同じく、ここでも中止が誰によるものか確かめます。
    // 一括処理の境界で外部のキャンセルが届くと、
    // agent-core は例外を投げずにキャンセル状態で戻り、catch を通りません。
    // この判定がなければ、保持していた早期完了の状態がキャンセルを
    // GOAL の成功へ変えてしまいます。同じユーザーの操作でも、
    // イベントループのどの境界で中止したかだけで逆の結果になりました。
    if (
      completedAfterWrite &&
      (!executionController.signal.aborted ||
        executionController.signal.reason === selfAbortReason)
    ) {
      return {
        status: 'completed',
        terminateReason: AgentTerminateMode.GOAL,
        finalText,
        filesTouched: touched,
        filesWritten: written,
        filesRead: [...filesRead],
        usage,
      };
    }
    if (terminateReason === AgentTerminateMode.CANCELLED) {
      return {
        status: 'cancelled',
        terminateReason,
        finalText,
        filesTouched: touched,
        filesWritten: written,
        filesRead: [...filesRead],
        usage,
      };
    }
    if (terminateReason !== AgentTerminateMode.GOAL) {
      return {
        status: 'failed',
        terminateReason,
        finalText,
        filesTouched: touched,
        filesWritten: written,
        filesRead: [...filesRead],
        usage,
      };
    }
    return {
      status: 'completed',
      terminateReason,
      finalText,
      filesTouched: touched,
      filesWritten: written,
      filesRead: [...filesRead],
      usage,
    };
  } finally {
    executionController.abort();
    // Release the per-fork ToolRegistry so AgentTool / SkillTool
    // instances dispose their change-listeners on shared
    // SubagentManager / SkillManager. Same shape as the spawn-path
    // finallys in `agent.ts` and `background-agent-resume.ts`.
    //
    // 日本語
    // 分岐ごとの ToolRegistry を解放します。
    // AgentTool と SkillTool が、共有する SubagentManager と SkillManager に登録した
    // 変更リスナーを解除するためです。agent.ts と background-agent-resume.ts の
    // 起動経路の finally と同じ形です。
    void yoloConfig
      .getToolRegistry()
      .stop()
      .catch(() => {});
    restoreParentPM();
  }
}
