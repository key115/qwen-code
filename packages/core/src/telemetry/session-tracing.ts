/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  context as otelContext,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
} from '@opentelemetry/api';
import type { Config } from '../config/config.js';
import {
  SERVICE_NAME,
  SPAN_HOOK,
  SPAN_INTERACTION,
  SPAN_LLM_REQUEST,
  SPAN_SUBAGENT,
  SPAN_TOOL,
  SPAN_TOOL_BLOCKED_ON_USER,
  SPAN_TOOL_EXECUTION,
  TOOL_FAILURE_KIND_ATTRIBUTE,
  TOOL_FAILURE_KIND_CANCELLED,
} from './constants.js';
import { ApiRequestPhase, recordApiRequestBreakdown } from './metrics.js';
import { isTelemetrySdkInitialized } from './sdk.js';
import {
  getCurrentSessionId,
  getSessionIdFromContext,
  setSessionContext,
  setSessionIdOnContext,
} from './session-context.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getErrorType } from '../utils/errors.js';
import { stripAnsiAndControl } from '../utils/textUtils.js';
import { redactUrlCredentials } from '../extension/redaction.js';
import type { ToolExecutionStatus } from '../core/turn.js';
import { sessionIdContext } from '../utils/sessionIdContext.js';
import {
  cloneContextUsage,
  CONTEXT_USAGE_ATTRIBUTE,
  normalizeContextUsage,
  serializeContextUsage,
  serializeContextUsageForSpanStart,
  type ContextUsageV1,
} from './context-usage.js';

// 【補足】このファイルの役割: 1 つの会話セッション内の処理を OpenTelemetry のスパン（span）の木として
// 記録する「セッショントレーシング」の中核。スパンの種類と親子関係はおおむね次のとおり:
//   interaction（ユーザー 1 プロンプト分のやり取り）
//     ├─ llm_request（LLM API 呼び出し 1 回）
//     ├─ tool（ツール呼び出し 1 回）
//     │    ├─ tool.blocked_on_user（ユーザーの承認待ち時間）
//     │    └─ tool.execution（ツールの実処理）
//     ├─ hook（フック実行）
//     └─ subagent（サブエージェント実行。その中にさらに llm_request / tool / hook がぶら下がる）
// - 親スパンの受け渡しには AsyncLocalStorage（ALS。Java の ThreadLocal を async/await の
//   非同期チェーンに拡張したようなもの）を使う: interactionContext / toolContext / subagentContext。
// - 主な呼び出し元: packages/core/src/core/client.ts が startInteractionSpan()、
//   packages/cli/src/acp-integration/session/Session.ts が withInteractionSpan()、
//   packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts が
//   startLLMRequestSpanWithContext()/endLLMRequestSpan()、packages/core/src/core/coreToolScheduler.ts が
//   ツール系（startToolSpan / startToolBlockedOnUserSpan / startToolExecutionSpan）と startHookSpan()、
//   packages/core/src/tools/agent/agent.ts が startSubagentSpan() を呼ぶ。
// - すべての start〜 関数は、テレメトリ SDK が未初期化なら何もしない NOOP_SPAN を返す（ホットパスのコスト削減）。
// - 終了し忘れたスパンは TTL（既定 30 分、長時間サブエージェントは 4 時間）で定期的に掃除して強制終了する。

const debugLogger = createDebugLogger('SESSION_TRACING');

type InteractionStatus = 'ok' | 'error' | 'cancelled';

// 【補足】以下は各スパンの開始・終了関数に渡すオプション／メタデータの型定義。
export interface StartInteractionOptions {
  promptId: string;
  model: string;
  messageType: string;
}

export interface EndInteractionOptions {
  promptId?: string;
  errorMessage?: string;
  errorType?: string;
}

export type InteractionSpanResultStatus = 'ok' | 'error' | 'cancelled';

export interface StartLLMRequestSpanOptions {
  operationName?: 'chat' | 'generate_content';
  providerName?: string;
  outputType?: 'text' | 'json' | 'image' | 'speech';
  sessionId?: string;
  userId?: string;
  contextUsage?: ContextUsageV1;
}

export interface LLMRequestMetadata {
  inputTokens?: number;
  outputTokens?: number;
  /**
   * Tokens served from the provider's prompt cache (Anthropic
   * cache_read_input_tokens, OpenAI prompt_tokens_details.cached_tokens, etc).
   * Normalized to GenerateContentResponseUsageMetadata.cachedContentTokenCount
   * by each provider generator before reaching LoggingContentGenerator.
   *
   * 日本語
   * プロバイダーのプロンプトキャッシュから提供されたトークン数（Anthropic の
   * cache_read_input_tokens、OpenAI の prompt_tokens_details.cached_tokens など）。
   * LoggingContentGenerator に届く前に、各プロバイダーのジェネレーターが
   * GenerateContentResponseUsageMetadata.cachedContentTokenCount に正規化する。
   */
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  cachedInputTokensReported?: boolean;
  success: boolean;
  cancelled?: boolean;
  durationMs?: number;
  error?: string;
  /**
   * Internal time from the provider's first request dispatch (the streaming
   * wrapper's wall-clock start when the provider reports none) to the first
   * chunk containing user-visible content (text / functionCall /
   * inlineData / executableCode / thought). Undefined for non-streaming
   * requests, requests aborted before the first user-visible chunk, and any
   * path that does not pass through LoggingContentGenerator's stream wrapper.
   *
   * This is intentionally distinct from
   * `gen_ai.response.time_to_first_chunk`, which uses a monotonic request
   * issuance timer and records the first normalized chunk regardless of
   * content.
   * See docs/design/telemetry-llm-request-timing-design.md (D1).
   *
   * 日本語
   * プロバイダーへの最初のリクエスト送出時点（プロバイダーが報告しない場合はストリーミング
   * ラッパーの実時間での開始時点）から、ユーザーに見える内容（text / functionCall / inlineData /
   * executableCode / thought）を含む最初のチャンクまでの内部時間（TTFT: Time To First Token）。
   * 非ストリーミングリクエスト、最初の可視チャンク前に中断されたリクエスト、
   * LoggingContentGenerator のストリームラッパーを通らない経路では undefined。
   *
   * これは `gen_ai.response.time_to_first_chunk` とは意図的に別物。そちらは単調増加の
   * リクエスト発行タイマーを使い、内容に関係なく最初の正規化済みチャンクを記録する。
   * docs/design/telemetry-llm-request-timing-design.md（D1）を参照。
   */
  ttftMs?: number;
  /**
   * Time from the streaming wrapper's wall-clock start to the request
   * dispatch that `ttftMs` starts from. `durationMs` covers it, so sampling
   * time subtracts it.
   *
   * 日本語
   * ストリーミングラッパーの実時間での開始から、`ttftMs` の起点となるリクエスト送出までの時間。
   * `durationMs` はこれを含むので、サンプリング（生成）時間を求める際はこれを差し引く。
   */
  requestBuildMs?: number;
  /**
   * Time from `retryWithBackoff` entry to THIS attempt's start (ms). On a
   * successful-attempt span this doubles as the total retry overhead before
   * success. On a failed-attempt span this is the cumulative time elapsed in
   * the retry budget at the moment this attempt fired (= attempts 1..N-1's
   * durations + their backoff sleeps).
   *
   * Undefined when no retry context exists (direct calls bypassing
   * retryWithBackoff: warmup, side-queries, etc.). Populated by the retry
   * layer in Phase 4b via AsyncLocalStorage (`retryContext`).
   *
   * 日本語
   * `retryWithBackoff` に入った時点から「この」試行の開始までの時間（ミリ秒）。成功した試行の
   * スパンでは、成功までの再試行オーバーヘッドの合計も兼ねる。失敗した試行のスパンでは、
   * この試行が始まった時点で再試行予算から経過していた累積時間（= 試行 1..N-1 の所要時間 +
   * それらのバックオフ待機時間）。
   *
   * 再試行コンテキストが無い場合（retryWithBackoff を通らない直接呼び出し: ウォームアップ、
   * サイドクエリなど）は undefined。Phase 4b の再試行層が AsyncLocalStorage（`retryContext`）経由で設定する。
   */
  requestSetupMs?: number;
  /**
   * 1-based monotonic attempt counter, populated by LoggingContentGenerator
   * from `retryContext.getStore()`. Defaults to 1 when no retry context is
   * present so dashboards filtering `WHERE attempt=1` include direct/warmup
   * calls. Populated by Phase 4b retry layer for attempt >= 2.
   *
   * 日本語
   * 1 始まりで単調増加する試行回数。LoggingContentGenerator が `retryContext.getStore()` から設定する。
   * 再試行コンテキストが無い場合は 1 になるので、`WHERE attempt=1` で絞り込むダッシュボードにも
   * 直接呼び出し・ウォームアップ呼び出しが含まれる。2 回目以降は Phase 4b の再試行層が設定する。
   */
  attempt?: number;
  /**
   * Sum of all backoff delays BEFORE this attempt started (ms). 0 for attempt 1.
   * Undefined when no retry context exists. Populated by Phase 4b retry layer.
   * （この試行の開始「前」までのバックオフ待機時間の合計（ミリ秒）。1 回目は 0。
   * 再試行コンテキストが無ければ undefined。Phase 4b の再試行層が設定する）
   */
  retryTotalDelayMs?: number;
  /** Provider response ID (e.g. DashScope request_id / OpenAI completion id). （プロバイダーの応答 ID） */
  responseId?: string;
  /** Model identifier returned by the provider, without request-model fallback. （プロバイダーが返したモデル ID。リクエスト側のモデル名では補完しない） */
  responseModel?: string;
  /** Model finish/stop reason (e.g. "STOP", "MAX_TOKENS"). （モデルの終了理由） */
  finishReason?: string;
  /** Finish reasons for all candidates, ordered by candidate index. （全候補の終了理由。候補インデックス順） */
  finishReasons?: string[];
  /**
   * Reasoning/thinking token count. For OpenAI-compatible providers,
   * this value is already INCLUDED in outputTokens (candidatesTokenCount).
   * Do not sum with outputTokens to avoid double-counting.
   * （推論／思考（thinking）トークン数。OpenAI 互換プロバイダーでは、この値は既に outputTokens
   * （candidatesTokenCount）に「含まれている」。二重計上を避けるため outputTokens と足し合わせないこと）
   */
  thoughtsTokenCount?: number;
  /** Subagent name that originated this request, or undefined for main. （このリクエストを発行したサブエージェント名。メインなら undefined） */
  subagentName?: string;
  /** Structured error type (e.g. "RateLimitError", "APIConnectionError:ECONNREFUSED"). （構造化されたエラー種別） */
  errorType?: string;
  /** HTTP status code from the provider error response. （プロバイダーのエラー応答の HTTP ステータスコード） */
  errorStatusCode?: number;
  /** Config reference for Phase 4c metric recording (recordApiRequestBreakdown). （Phase 4c のメトリクス記録（recordApiRequestBreakdown）用の Config 参照） */
  config?: Config;
}

export interface ToolSpanMetadata {
  success?: boolean;
  error?: string;
  cancelled?: boolean;
}

// 【補足】このモジュール内部で各スパンを管理するためのラッパー（OTel の SpanContext 型とは別物）。
// - startTime / lastActivityTime: TTL 掃除の基準時刻。
// - interactionOwner: 子スパンが属する interaction（アクティビティ時刻の更新先）。
// - attributes: スパンに設定した属性の控え（OTel の Span からは読み戻せないため自前で保持）。
// - ended: 二重終了の防止フラグ。type: スパン種別（TTL の長さや終了時の処理を切り替える）。
interface SpanContext {
  span: Span;
  startTime: number;
  lastActivityTime?: number;
  interactionOwner?: SpanContext;
  contextUsage?: ContextUsageV1;
  attributes: Record<string, string | number | boolean>;
  ended?: boolean;
  type:
    | 'interaction'
    | 'llm_request'
    | 'tool'
    | 'tool.execution'
    | 'tool.blocked_on_user'
    | 'hook'
    // Phase 3: single subagent invocation. Hosts the LLM/tool/hook subtree
    // emitted by the subagent so concurrent subagents don't interleave
    // (#3731 Phase 3; see docs/design/telemetry-subagent-spans-design.md).
    // Phase 3: サブエージェント 1 回の呼び出し。サブエージェントが出す LLM/ツール/フックの
    // サブツリーをこの下にまとめ、並行するサブエージェント同士が入り混じらないようにする
    // （#3731 Phase 3。docs/design/telemetry-subagent-spans-design.md を参照）。
    | 'subagent';
}

/**
 * Resolve the parent OTel Context for a new span.
 *
 * Priority:
 *  1. Explicit parent (from `interactionContext` / `toolContext` ALS) — keeps
 *     the LLM/tool/exec span attached to its logical owner.
 *  2. Currently-active OTel context — preserves the trace tree when a span
 *     is nested inside another (e.g. subagent inside a tool). Spans created
 *     outside any interaction become trace roots with fresh traceIds;
 *     cross-prompt correlation uses the `session.id` attribute instead.
 *
 * SYNC: keep parent-resolution logic in step with getParentContext() in
 * telemetry/tracer.ts.
 *
 * 日本語
 * 新しいスパンの親となる OTel Context を決める。
 *
 * 優先順位:
 *  1. 明示的な親（`interactionContext` / `toolContext` の ALS から得たもの）— LLM/ツール/実行スパンを
 *     論理的な所有者にぶら下げ続ける。
 *  2. 現在アクティブな OTel コンテキスト — スパンが別のスパンの中にネストしている場合
 *     （例: ツールの中のサブエージェント）にトレースツリーを保つ。どの interaction の外で作られた
 *     スパンも新しい traceId を持つトレースのルートになる。プロンプトをまたぐ相関には
 *     代わりに `session.id` 属性を使う。
 *
 * 同期必須（SYNC）: 親の解決ロジックは telemetry/tracer.ts の getParentContext() と揃えておくこと。
 */
function resolveParentContext(parent: SpanContext | undefined): Context {
  if (parent) {
    return trace.setSpan(otelContext.active(), parent.span);
  }
  return otelContext.active();
}

// 【補足】SDK 未初期化時に返す「何もしないスパン」。全ゼロの traceId/spanId は OTel 仕様上の無効値で、
// setAttribute や end() を呼んでも何も起きない。呼び出し側は null チェック無しで同じコードを使える。
const NOOP_SPAN = trace.wrapSpanContext({
  traceId: '0'.repeat(32),
  spanId: '0'.repeat(16),
  traceFlags: 0,
});

// 【補足】非同期処理の流れに沿って「今どの interaction / tool の中にいるか」を伝える ALS。
// withInteractionSpan() や runInToolSpanContext() の run() 内、および startInteractionSpan() の
// enterWith() で設定される。
const interactionContext = new AsyncLocalStorage<SpanContext | undefined>();
const toolContext = new AsyncLocalStorage<SpanContext | undefined>();
/**
 * ALS for the active `qwen-code.subagent` span. Child LLM/tool/hook spans
 * created inside a subagent body read this BEFORE interactionContext so
 * they parent under the subagent (not the outer interaction). Without
 * this, foreground subagent spans are empty shells: `resolveParentContext`
 * picks `interactionContext.getStore()` whenever it is non-null — which is
 * always true during foreground execution — and re-parents every child
 * span back to the interaction, bypassing the subagent span entirely.
 * Review wenshao @ #4410.
 *
 * 日本語
 * アクティブな `qwen-code.subagent` スパン用の ALS。サブエージェント本体の中で作られる子の
 * LLM/ツール/フックスパンは interactionContext より「先に」これを読み、外側の interaction ではなく
 * サブエージェントの下にぶら下がる。これが無いとフォアグラウンドのサブエージェントスパンは
 * 中身の無い殻になる: `resolveParentContext` は `interactionContext.getStore()` が非 null なら
 * それを選ぶ — フォアグラウンド実行中は常に非 null — ので、すべての子スパンを interaction に
 * 付け替えてしまい、サブエージェントスパンを完全に素通りしてしまう。wenshao のレビュー @ #4410。
 */
const subagentContext = new AsyncLocalStorage<SpanContext | undefined>();
// 【補足】promptId → 実行中の interaction スパン。ALS の外（別の非同期経路）から promptId で
// interaction を探すために使う（getInteractionContext 参照）。
const activeInteractionsByPromptId = new Map<string, SpanContext>();
// Retain only identity attributes after an interaction ends so a late
// standalone span can still be attributed without parenting to an ended span.
// interaction の終了後は識別用の属性だけを残し、遅れて作られた単独スパンでも、終了済みスパンを
// 親にすることなく（session.id や user.id などの）帰属情報を付けられるようにする。
const interactionIdentityByPromptId = new Map<
  string,
  {
    lastActivityTime: number;
    attributes: Record<string, string | number | boolean>;
  }
>();

// 【補足】現在の非同期コンテキストが、終了していないサブエージェントスパンの中かどうか。
export function isInNativeSubagentSpan(): boolean {
  const ctx = subagentContext.getStore();
  return ctx !== undefined && !ctx.ended;
}

/**
 * Resolve the session.id for a child span (llm_request / tool / tool.execution)
 * from the logical parent, an explicit owner, or the active per-request
 * contexts. The process-global value is only the final compatibility fallback.
 *
 * A daemon hosts many sessions in one process, but getCurrentSessionId() is a
 * single module-global set at telemetry init — so reading it directly would
 * stamp a child span with whichever session last touched the global rather than
 * the session that owns the parenting interaction span. The interaction span
 * sets 'session.id' from the per-session config.getSessionId(), so deriving it
 * from the parent context keeps multi-session traces correctly attributed. The
 * global fallback preserves the single-session CLI path, where no interaction
 * span context exists around standalone spans.
 *
 * 日本語
 * 子スパン（llm_request / tool / tool.execution）の session.id を、論理的な親、明示的な所有者、
 * またはアクティブなリクエスト単位のコンテキストから解決する。プロセス全体のグローバル値は
 * 互換性のための最終フォールバックにすぎない。
 *
 * デーモンは 1 プロセスで多数のセッションを抱えるが、getCurrentSessionId() はテレメトリ初期化時に
 * 設定される単一のモジュールグローバル値 — そのため直接読むと、親の interaction スパンを所有する
 * セッションではなく、最後にグローバル値を触ったセッションで子スパンに印を付けてしまう。
 * interaction スパンはセッションごとの config.getSessionId() から 'session.id' を設定するので、
 * 親コンテキストから導出すればマルチセッションのトレースが正しく帰属される。グローバル値への
 * フォールバックは、単独スパンの周りに interaction スパンのコンテキストが存在しない、
 * 単一セッションの CLI 経路を維持するためのもの。
 */
function resolveSessionId(
  parentCtx: SpanContext | undefined,
  explicitSessionId?: string,
  activeContext: Context = otelContext.active(),
): string | undefined {
  const fromParent = parentCtx?.attributes?.['session.id'];
  if (typeof fromParent === 'string' && fromParent) return fromParent;
  if (explicitSessionId) return explicitSessionId;
  return (
    getSessionIdFromContext(activeContext) ??
    (sessionIdContext.getStore() || getCurrentSessionId())
  );
}

// 【補足】gen_ai.user.id 属性を親（または promptId で引ける終了済み interaction の識別情報）から継承する。
// 見つからなければ呼び出し側が明示した値を使う。Pick<T, K> は T から K のプロパティだけを取り出した型。
function resolveGenAiUserId(
  parentCtx: Pick<SpanContext, 'attributes'> | undefined,
  promptId?: string,
  explicitUserId?: string,
): string | undefined {
  const logicalParent =
    parentCtx ??
    (promptId ? interactionIdentityByPromptId.get(promptId) : undefined);
  const value = logicalParent?.attributes['gen_ai.user.id'];
  return typeof value === 'string' && value ? value : explicitUserId;
}

// 【補足】spanId → SpanContext の登録簿。TTL 掃除（sweepStaleSpans）の走査対象。
// activeSpans は WeakRef（弱参照: GC による回収を妨げない参照）、strongSpans は強参照で、
// 両方に登録することで終了まではスパンが GC されないようにしている【推測】。
const activeSpans = new Map<string, WeakRef<SpanContext>>();
const strongSpans = new Map<string, SpanContext>();

let interactionSequence = 0;
let cleanupIntervalStarted = false;
const SPAN_TTL_MS_DEFAULT = 30 * 60 * 1000; //   30 min — user walk-away （30 分 — ユーザーが離席した想定）
const SPAN_TTL_MS_LONG = 4 * 60 * 60 * 1000; //   4 h  — long fire-and-forget subagent （4 時間 — 投げっぱなしの長時間サブエージェント）

/**
 * Invocation kinds that legitimately run for hours and need the long TTL.
 * New kinds added to `SubagentInvocationKind` silently fall through to
 * the 30-min default (Set.has() returns false) — widen this Set only
 * after confirming the new kind legitimately needs 4h+ TTL.
 *
 * 日本語
 * 正当に何時間も走りうるため長い TTL が必要な呼び出し種別。`SubagentInvocationKind` に
 * 新しい種別を追加すると、黙って 30 分の既定値に落ちる（Set.has() が false を返す）— 新しい種別が
 * 本当に 4 時間以上の TTL を必要とすると確認してからこの Set を広げること。
 */
const LONG_TTL_SUBAGENT_KINDS = new Set<SubagentInvocationKind>([
  'fork',
  'background',
]);

/**
 * TTL per span type. Default is 30 min — picked for `tool.blocked_on_user`
 * (user think-time). Subagent fork/background invocations can legitimately
 * run hours (large analysis, slow builds, deep research), so they need a
 * wider safety-net window (#3731 Phase 3). Foreground subagents stay at
 * the default TTL — those are bound to the user-facing request and should
 * never legitimately exceed the default window.
 *
 * KNOWN LIMITATION (deferred): only the subagent span itself gets the long
 * TTL. Child LLM/tool/hook spans emitted inside a 2-hour background agent
 * still use the 30-min default, so the trace can show a gap (early child
 * spans swept at 30 min, later child spans present). Fixing this needs
 * either ALS propagation of the "long TTL bucket" into resolveParentContext
 * or a TTL-inheritance walk at sweep time — both warrant a follow-up PR.
 * See wenshao @ #4410 review.
 *
 * 日本語
 * スパン種別ごとの TTL。既定は 30 分 — `tool.blocked_on_user`（ユーザーの考慮時間）向けに選んだ値。
 * サブエージェントの fork/background 呼び出しは正当に何時間も走りうる（大規模な分析、遅いビルド、
 * 深い調査）ので、より広い安全網の時間枠が必要（#3731 Phase 3）。フォアグラウンドのサブエージェントは
 * 既定の TTL のまま — ユーザー向けのリクエストに結び付いており、既定の時間枠を正当に超えることはない。
 *
 * 既知の制約（対応保留）: 長い TTL を得るのはサブエージェントスパン自身だけ。2 時間走る
 * バックグラウンドエージェントの中で出された子の LLM/ツール/フックスパンは 30 分の既定値のままなので、
 * トレースに欠落が出うる（早い時期の子スパンは 30 分で掃除され、後の子スパンは残る）。直すには
 * 「長い TTL 区分」を ALS で resolveParentContext に伝搬させるか、掃除時に TTL 継承をたどる必要があり、
 * どちらも別 PR で対応すべき内容。wenshao のレビュー @ #4410 を参照。
 */
function ttlFor(ctx: SpanContext): number {
  if (ctx.type === 'subagent') {
    const kind = ctx.attributes['qwen-code.subagent.invocation_kind'];
    if (
      typeof kind === 'string' &&
      LONG_TTL_SUBAGENT_KINDS.has(kind as SubagentInvocationKind)
    ) {
      return SPAN_TTL_MS_LONG;
    }
  }
  return SPAN_TTL_MS_DEFAULT;
}

// 【補足】TTL を超えた「放置スパン」を掃除する。ensureCleanupInterval() が定期実行し、
// テストからは runTTLSweepForTesting() で直接呼ばれる。処理:
// 1. 終了済み interaction の識別情報（interactionIdentityByPromptId）を期限切れなら削除。
// 2. 登録済みスパンを走査し、GC 済みなら登録解除、TTL 超過なら ttl_expired 属性を付けて強制終了する。
//    interaction は最終アクティビティ時刻、それ以外は開始時刻を基準にする。
function sweepStaleSpans(now: number): void {
  for (const [promptId, ctx] of interactionIdentityByPromptId) {
    if (now - ctx.lastActivityTime >= SPAN_TTL_MS_DEFAULT) {
      interactionIdentityByPromptId.delete(promptId);
    }
  }

  for (const [spanId, weakRef] of activeSpans) {
    const ctx = weakRef.deref();
    if (ctx === undefined) {
      activeSpans.delete(spanId);
      strongSpans.delete(spanId);
      continue;
    }
    const ttlReferenceTime =
      ctx.type === 'interaction'
        ? (ctx.lastActivityTime ?? ctx.startTime)
        : ctx.startTime;
    if (now - ttlReferenceTime < ttlFor(ctx)) continue;

    if (!ctx.ended) {
      ctx.ended = true;
      if (ctx.type === 'interaction') {
        const promptId = ctx.attributes['qwen-code.prompt_id'];
        if (
          typeof promptId === 'string' &&
          activeInteractionsByPromptId.get(promptId) === ctx
        ) {
          activeInteractionsByPromptId.delete(promptId);
        }
      }
      // Mark the span so backends can distinguish "abandoned and
      // garbage-collected by the TTL safety net" from "deliberately
      // ended without setting status / attrs" (#4321 review).
      // バックエンドが「放置され TTL の安全網で回収された」スパンと、「ステータスや属性を設定せず
      // 意図的に終了された」スパンを区別できるよう、印を付ける（#4321 のレビュー）。
      const ageMs = now - ctx.startTime;
      const toolName =
        ctx.attributes['gen_ai.tool.name'] ?? ctx.attributes['tool.name'];
      const callId = ctx.attributes['tool.call_id'];
      // setAttributes and span.end() are wrapped separately so a
      // setAttributes throw can't prevent the span from being ended
      // (#4321 review-3 wenshao Suggestion). Type-specific stamps:
      //  - blocked_on_user: canonical decision/source so dashboards
      //    counting `decision: 'aborted'` cover walk-aways.
      //  - subagent: status='aborted' + terminate_reason='ttl_swept'
      //    so subagent dashboards see ttl-victims as distinct from
      //    user-cancelled / failed (#3731 Phase 3).
      //
      // 日本語
      // setAttributes と span.end() は別々に try で包み、setAttributes が例外を投げてもスパンの終了を
      // 妨げないようにする（#4321 review-3 wenshao の提案）。種別ごとの印:
      //  - blocked_on_user: 正規の decision/source を付け、`decision: 'aborted'` を数える
      //    ダッシュボードが離席ケースも拾えるようにする。
      //  - subagent: status='aborted' + terminate_reason='ttl_swept' を付け、サブエージェントの
      //    ダッシュボードで TTL による回収を、ユーザーのキャンセルや失敗と区別できるようにする（#3731 Phase 3）。
      try {
        ctx.span.setAttributes({
          'qwen-code.span.ttl_expired': true,
          'qwen-code.span.duration_ms': ageMs,
          ...(ctx.type === 'tool.blocked_on_user'
            ? {
                decision: 'aborted',
                source: 'system',
              }
            : {}),
          ...(ctx.type === 'subagent'
            ? {
                'qwen-code.subagent.status': 'aborted',
                'qwen-code.subagent.terminate_reason': 'ttl_swept',
                // Mirror the subagent-specific duration_ms key that
                // endSubagentSpan stamps so dashboards querying that
                // namespace see TTL-swept spans too (they currently
                // only get the generic qwen-code.span.duration_ms
                // above). wenshao @ #4410.
                // endSubagentSpan が付けるサブエージェント専用の duration_ms キーと同じものを付け、
                // その名前空間を問い合わせるダッシュボードにも TTL 回収スパンが見えるようにする
                // （現状は上の汎用 qwen-code.span.duration_ms しか付かないため）。wenshao @ #4410。
                'qwen-code.subagent.duration_ms': ageMs,
              }
            : {}),
        });
      } catch (error) {
        // OTel errors must not prevent span.end() from running, but
        // they're worth surfacing — dropping the sentinel attrs makes
        // a TTL-aborted span look identical to a deliberately-UNSET
        // one in dashboards (#4321 review-7 silent-failure-hunter).
        // OTel のエラーで span.end() の実行を妨げてはならないが、表に出す価値はある — 目印の属性が
        // 落ちると、TTL で中断されたスパンがダッシュボード上で意図的に UNSET のスパンと見分けられなくなる
        // （#4321 review-7 silent-failure-hunter）。
        debugLogger.warn(
          `Failed to stamp TTL attrs on stale span ${spanId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      // Include tool name + call_id so the log is actionable in
      // production without a trace-backend lookup (review-3).
      // 本番環境でトレースバックエンドを調べなくてもログから対処できるよう、ツール名と
      // call_id を含める（review-3）。
      const ctxLabel =
        toolName && callId
          ? `${ctx.type} (tool.name=${toolName}, tool.call_id=${callId})`
          : ctx.type;
      debugLogger.warn(
        `Stale ${ctxLabel} span ended by TTL safety net (age=${ageMs}ms, spanId=${spanId})`,
      );
      try {
        ctx.span.end();
      } catch (error) {
        debugLogger.warn(
          `Failed to end stale span ${spanId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    activeSpans.delete(spanId);
    strongSpans.delete(spanId);
  }
}

// 【補足】初回のスパン開始時に、60 秒ごとの TTL 掃除タイマーを 1 度だけ起動する。
// unref() によりこのタイマーだけではプロセス終了を妨げない。
function ensureCleanupInterval(): void {
  if (cleanupIntervalStarted) return;
  cleanupIntervalStarted = true;
  const interval = setInterval(() => sweepStaleSpans(Date.now()), 60_000);
  if (typeof interval.unref === 'function') {
    interval.unref();
  }
}

function getSpanId(span: Span): string {
  return span.spanContext().spanId || '';
}

const SPAN_TEXT_MAX_CHARS = 1024;
const TOOL_DESCRIPTION_MAX_CHARS = 4096;

/**
 * Bound the size of error strings written to span attributes / status
 * messages. Hook server responses, raw exception stacks, or malicious
 * inputs can be unbounded; some OTel backends drop the entire span when
 * any field exceeds their limit.
 *
 * Truncates by UTF-16 code units (`String.length`/`String.slice`), not
 * bytes — for ASCII-heavy text this approximates a 1KB byte limit, but
 * CJK/emoji-heavy errors can land in the ~2-3KB range after UTF-8
 * encoding. That's still well under all major OTel backends'
 * per-attribute limits (Jaeger ~64KB, Honeycomb ~64KB, OTLP default
 * ~32KB), so we keep the simpler char-count bound rather than paying
 * the encoder cost on every endXSpan.
 *
 * 日本語
 * スパン属性やステータスメッセージに書き込むエラー文字列のサイズに上限を設ける。フックサーバーの
 * 応答、生の例外スタック、悪意ある入力は際限なく大きくなりうる。OTel バックエンドの中には、
 * いずれかのフィールドが上限を超えるとスパン全体を捨てるものがある。
 *
 * 切り詰めはバイトではなく UTF-16 コードユニット（`String.length`/`String.slice`）単位 — ASCII 中心の
 * テキストなら約 1KB のバイト上限に近いが、CJK や絵文字が多いエラーは UTF-8 エンコード後に
 * 約 2〜3KB になりうる。それでも主要な OTel バックエンドの属性ごとの上限（Jaeger 約 64KB、
 * Honeycomb 約 64KB、OTLP 既定 約 32KB）を十分下回るので、endXSpan のたびにエンコーダーの
 * コストを払うより、単純な文字数上限を維持している。
 */
function truncateSpanText(s: string, maxChars = SPAN_TEXT_MAX_CHARS): string {
  if (s.length <= maxChars) return s;
  // Back up one code unit if the cut lands on a high surrogate so we
  // don't emit a lone surrogate followed by the sentinel — strict
  // OTLP/gRPC collectors reject span batches with invalid UTF-8
  // (a lone high surrogate encodes to an invalid byte sequence).
  //
  // 日本語
  // 切断位置が上位サロゲートに当たったら 1 コードユニット戻し、孤立したサロゲートの後に
  // 目印が続く形を出さないようにする — 厳格な OTLP/gRPC コレクターは不正な UTF-8 を含む
  // スパンのバッチを拒否する（孤立した上位サロゲートは不正なバイト列にエンコードされる）。
  // 【補足】サロゲートペア: 絵文字など U+10000 以上の文字は UTF-16 で 2 コードユニット
  // （上位 0xD800〜0xDBFF + 下位）で表される。
  let end = maxChars;
  const code = s.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return s.slice(0, end) + '…[truncated]';
}

// 【補足】エラー文字列をスパンに載せる前の安全化: ANSI エスケープ・制御文字を除去 →
// URL 中の認証情報（user:pass@）を伏せる → 長さを 1024 文字に切り詰める。
export function truncateSpanError(s: string): string {
  return truncateSpanText(redactUrlCredentials(stripAnsiAndControl(s)));
}

function getTracer() {
  return trace.getTracer(SERVICE_NAME, '1.0.0');
}

// --- Interaction Spans ---
// --- インタラクション（ユーザー 1 プロンプト分のやり取り）スパン ---

// 【補足】interaction スパンの属性を組み立てる。gen_ai.* は OTel の GenAI セマンティック規約に沿った名前。
// 構造化出力（JSON スキーマ）を使う起動で、ユーザー起点のメッセージの場合のみ gen_ai.output.type=json を付ける。
function buildInteractionAttributes(
  config: Config,
  options: StartInteractionOptions,
): Attributes {
  const sessionId = config.getSessionId();
  const userId = config.getTelemetryUserId();
  const ownsStructuredOutputContract =
    options.messageType === 'userQuery' ||
    options.messageType === 'retry' ||
    options.messageType === 'acp_prompt';
  return {
    'session.id': sessionId,
    ...(userId ? { 'gen_ai.user.id': userId } : {}),
    'gen_ai.operation.name': 'invoke_agent',
    'gen_ai.agent.name': 'qwen-code',
    'gen_ai.conversation.id': sessionId,
    ...(ownsStructuredOutputContract && config.getJsonSchema?.()
      ? { 'gen_ai.output.type': 'json' }
      : {}),
    'qwen-code.prompt_id': options.promptId,
    'qwen-code.message_type': options.messageType,
    'qwen-code.model': options.model,
    'qwen-code.approval_mode': config.getApprovalMode(),
    'interaction.sequence': interactionSequence,
  };
}

// 【補足】interaction スパンを終了させる共通処理（冪等）。登録簿から外し、所要時間・ステータスを
// 属性に書き、エラーなら ERROR ステータスを設定して end() する。属性設定と end() は別々の try で守る。
function finalizeInteractionContext(
  spanCtx: SpanContext,
  status: InteractionStatus,
  metadata?: EndInteractionOptions,
): void {
  if (spanCtx.ended) return;
  spanCtx.ended = true;

  const promptId = spanCtx.attributes['qwen-code.prompt_id'];
  if (
    typeof promptId === 'string' &&
    activeInteractionsByPromptId.get(promptId) === spanCtx
  ) {
    activeInteractionsByPromptId.delete(promptId);
    const identity = interactionIdentityByPromptId.get(promptId);
    if (identity) identity.lastActivityTime = Date.now();
  }

  try {
    const duration = Date.now() - spanCtx.startTime;
    const attributes: Attributes = {
      'interaction.duration_ms': duration,
      'qwen-code.turn_status': status,
    };
    if (status === 'error') {
      attributes['error.type'] = metadata?.errorType || 'interaction_error';
    }
    spanCtx.span.setAttributes(attributes);

    if (status === 'error') {
      spanCtx.span.setStatus({
        code: SpanStatusCode.ERROR,
        message: truncateSpanError(metadata?.errorMessage ?? 'unknown error'),
      });
    }
  } catch (error) {
    debugLogger.warn(
      `Failed to update interaction span attributes/status: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  try {
    spanCtx.span.end();
  } catch (error) {
    debugLogger.warn(
      `Failed to end interaction span: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const spanId = getSpanId(spanCtx.span);
  activeSpans.delete(spanId);
  strongSpans.delete(spanId);
}

// 【補足】新しい interaction を登録簿に登録する。同じ promptId の未終了 interaction が残っていれば
// 'cancelled' で終わらせてから置き換える。gen_ai.user.id があれば終了後用の識別情報にも控える。
function registerInteractionContext(
  promptId: string,
  spanContextObj: SpanContext,
): void {
  const existing = activeInteractionsByPromptId.get(promptId);
  if (existing && !existing.ended) {
    debugLogger.warn(
      `Replacing unfinished interaction for promptId=${promptId}; ending the previous span as cancelled`,
    );
    finalizeInteractionContext(existing, 'cancelled', { promptId });
  }

  const spanId = getSpanId(spanContextObj.span);
  activeSpans.set(spanId, new WeakRef(spanContextObj));
  strongSpans.set(spanId, spanContextObj);
  activeInteractionsByPromptId.set(promptId, spanContextObj);

  const userId = spanContextObj.attributes['gen_ai.user.id'];
  if (typeof userId === 'string' && userId) {
    interactionIdentityByPromptId.set(promptId, {
      lastActivityTime:
        spanContextObj.lastActivityTime ?? spanContextObj.startTime,
      attributes: { 'gen_ai.user.id': userId },
    });
  } else {
    interactionIdentityByPromptId.delete(promptId);
  }
}

// 【補足】promptId が指定されればそれで完全一致検索、なければ ALS 上の現在の interaction を返す。
// いずれも終了済みなら undefined。
function getInteractionContext(promptId?: string): SpanContext | undefined {
  if (promptId !== undefined) {
    const exact = activeInteractionsByPromptId.get(promptId);
    return exact && !exact.ended ? exact : undefined;
  }
  const current = interactionContext.getStore();
  return current && !current.ended ? current : undefined;
}

// 【補足】interaction の最終アクティビティ時刻を「今」に更新する（TTL 掃除で長い会話が切られないように）。
// 子スパンの開始・終了時や recordInteractionActivity() から呼ばれる。更新できたら true。
function touchInteractionContext(spanCtx: SpanContext | undefined): boolean {
  if (!spanCtx || spanCtx.type !== 'interaction' || spanCtx.ended) return false;
  const promptId = spanCtx.attributes['qwen-code.prompt_id'];
  if (
    typeof promptId !== 'string' ||
    activeInteractionsByPromptId.get(promptId) !== spanCtx
  ) {
    return false;
  }

  const now = Date.now();
  spanCtx.lastActivityTime = now;
  const identity = interactionIdentityByPromptId.get(promptId);
  if (identity) identity.lastActivityTime = now;
  return true;
}

// 【補足】LLM リクエスト用の親解決。親が見つからない（promptId が現在の interaction と一致しない等）のに
// interaction の ALS 内にいる場合は、無関係な interaction にぶら下げないよう ROOT_CONTEXT（新しいトレース）にする。
function resolveGenAiParentContext(parent: SpanContext | undefined): Context {
  if (!parent && interactionContext.getStore()) return ROOT_CONTEXT;
  return resolveParentContext(parent);
}

// 【補足】interaction スパンを開始し、ALS の enterWith() で「以降の同期・非同期処理の現在の interaction」に設定する。
// 終了は endInteractionSpan() を別途呼ぶ必要がある。コールバックで範囲を限定できる場合は
// withInteractionSpan() の方が安全（終了漏れが起きない）。
// 【補足】enterWith() は run() と違い範囲を限定せず、現在の非同期実行コンテキストの残り全体に影響する。
export function startInteractionSpan(
  config: Config,
  options: StartInteractionOptions,
): void {
  if (!isTelemetrySdkInitialized()) return;

  ensureCleanupInterval();
  interactionSequence++;
  const attributes = buildInteractionAttributes(config, options);

  // Each interaction is a trace root with its own traceId so that traces
  // stay bounded and renderable in trace viewers (ARMS / Jaeger).
  // Cross-prompt correlation uses the session.id span attribute instead.
  // 各 interaction は独自の traceId を持つトレースのルートにする。そうすることでトレースが
  // 際限なく大きくならず、トレースビューア（ARMS / Jaeger）で表示できる。プロンプトをまたぐ
  // 相関には代わりに session.id スパン属性を使う。
  const span = getTracer().startSpan(
    SPAN_INTERACTION,
    { kind: SpanKind.INTERNAL, attributes },
    ROOT_CONTEXT,
  );

  const spanContextObj: SpanContext = {
    span,
    startTime: Date.now(),
    lastActivityTime: Date.now(),
    attributes: attributes as Record<string, string | number | boolean>,
    type: 'interaction',
  };
  registerInteractionContext(options.promptId, spanContextObj);
  interactionContext.enterWith(spanContextObj);
}

// 【補足】startInteractionSpan() で始めた interaction を終了する。既に TTL 掃除で終了していれば何もしない。
export function endInteractionSpan(
  status: InteractionStatus,
  metadata?: EndInteractionOptions,
): void {
  const spanCtx = getInteractionContext(metadata?.promptId);
  if (!spanCtx) return;
  if (spanCtx.ended) {
    debugLogger.debug(
      `endInteractionSpan: span ${getSpanId(spanCtx.span)} already ended (possible TTL sweep race)`,
    );
    return;
  }

  const current = interactionContext.getStore();
  finalizeInteractionContext(spanCtx, status, metadata);
  if (current === spanCtx) interactionContext.enterWith(undefined);
}

// 【補足】実行中の全 interaction をまとめて終了する。sdk.ts の shutdownTelemetry() から 'cancelled' で呼ばれる。
// `[...map.values()]` で配列にコピーしてから回すのは、ループ中に Map から削除されるため。
export function endAllInteractionSpans(
  status: InteractionStatus = 'cancelled',
): void {
  for (const spanCtx of [...activeInteractionsByPromptId.values()]) {
    finalizeInteractionContext(spanCtx, status);
  }
  interactionContext.enterWith(undefined);
}

// 【補足】fn の実行全体を 1 つの interaction スパンで包む（推奨形）。
// - SDK 未初期化なら fn をそのまま実行するだけ。
// - parentContext を渡すと（例: ACP クライアントから受け取ったトレースコンテキスト）その子になる。
// - otelContext.with() と interactionContext.run() により、fn 内の非同期処理すべてで親が引き継がれる。
// - 正常終了時は getResultStatus(result) でステータスを決め（省略時 'ok'）、例外時は 'error' にして再送出する。
// - finally で必ずスパンを終了する（Java の try-with-resources に近い使い方）。
export async function withInteractionSpan<T>(
  config: Config,
  options: StartInteractionOptions & { parentContext?: Context },
  fn: () => Promise<T>,
  getResultStatus?: (result: T) => InteractionSpanResultStatus,
): Promise<T> {
  if (!isTelemetrySdkInitialized()) return await fn();

  ensureCleanupInterval();
  interactionSequence++;
  const sessionId = config.getSessionId();
  const attributes = buildInteractionAttributes(config, options);

  const parentContext = options.parentContext ?? ROOT_CONTEXT;
  const span = getTracer().startSpan(
    SPAN_INTERACTION,
    {
      kind: SpanKind.INTERNAL,
      attributes,
    },
    parentContext,
  );
  const spanContextObj: SpanContext = {
    span,
    startTime: Date.now(),
    lastActivityTime: Date.now(),
    attributes: attributes as Record<string, string | number | boolean>,
    type: 'interaction',
  };
  registerInteractionContext(options.promptId, spanContextObj);

  const activeContext = trace.setSpan(
    setSessionIdOnContext(parentContext, sessionId),
    span,
  );
  return await otelContext.with(activeContext, async () =>
    interactionContext.run(spanContextObj, async () => {
      let terminalStatus: InteractionStatus = 'ok';
      let errorMetadata: EndInteractionOptions | undefined;
      try {
        const result = await fn();
        terminalStatus = getResultStatus?.(result) ?? 'ok';
        return result;
      } catch (error) {
        terminalStatus = 'error';
        errorMetadata = {
          promptId: options.promptId,
          errorMessage: error instanceof Error ? error.message : String(error),
          errorType: getErrorType(error),
        };
        throw error;
      } finally {
        finalizeInteractionContext(spanContextObj, terminalStatus, {
          promptId: options.promptId,
          ...(terminalStatus === 'error' && !errorMetadata
            ? {
                errorMessage: 'interaction error',
                errorType: 'interaction_error',
              }
            : errorMetadata),
        });
      }
    }),
  );
}

// --- LLM Request Spans ---
// --- LLM リクエストスパン ---

// 【補足】スパンだけが必要な場合の簡易版。実体は startLLMRequestSpanWithContext()。
export function startLLMRequestSpan(
  model: string,
  promptId: string,
  options?: StartLLMRequestSpanOptions,
): Span {
  return startLLMRequestSpanWithContext(model, promptId, options).span;
}

// 【補足】LLM API 呼び出し 1 回分のスパンを開始し、スパンと「そのスパンをアクティブにした Context」を返す。
// 呼び出し側（loggingContentGenerator.ts）は返された context の中で HTTP 呼び出しを行うことで、
// undici 計装の HTTP スパンをこの LLM スパンの子にできる。親の優先順位は
// サブエージェント → ツール → interaction。llm_request.context 属性にどこから呼ばれたか
// （subagent / interaction / standalone）を記録する。
export function startLLMRequestSpanWithContext(
  model: string,
  promptId: string,
  options?: StartLLMRequestSpanOptions,
): { span: Span; context: Context } {
  if (!isTelemetrySdkInitialized()) {
    return {
      span: NOOP_SPAN,
      context: trace.setSpan(otelContext.active(), NOOP_SPAN),
    };
  }

  // Prefer subagentContext over interactionContext so LLM spans inside a
  // foreground subagent nest under the subagent span instead of escaping
  // back to the outer interaction. wenshao @ #4410.
  // interactionContext より subagentContext を優先し、フォアグラウンドのサブエージェント内の LLM スパンが
  // 外側の interaction に抜け出さず、サブエージェントスパンの下にネストするようにする。wenshao @ #4410。
  const interactionParentCtx = getInteractionContext(promptId);
  touchInteractionContext(interactionParentCtx);
  const parentCtx =
    subagentContext.getStore() ??
    toolContext.getStore() ??
    interactionParentCtx;
  // Active-OTel fallback preserves nested side queries only when no
  // interaction ALS owner exists. A mismatched prompt must stay standalone.
  // アクティブな OTel コンテキストへのフォールバックは、interaction の ALS 所有者が存在しない場合に限り
  // ネストしたサイドクエリを保つ。promptId が一致しないプロンプトは単独（standalone）のままにしなければならない。
  const ctx = resolveGenAiParentContext(parentCtx);

  const sessionId = resolveSessionId(parentCtx, options?.sessionId, ctx);
  const userId = resolveGenAiUserId(parentCtx, promptId, options?.userId);
  const contextUsage = cloneContextUsage(options?.contextUsage);
  const serializedContextUsage =
    serializeContextUsageForSpanStart(contextUsage);
  const attributes: Attributes = {
    ...(sessionId ? { 'session.id': sessionId } : {}),
    ...(sessionId ? { 'gen_ai.conversation.id': sessionId } : {}),
    ...(userId ? { 'gen_ai.user.id': userId } : {}),
    'qwen-code.prompt_id': promptId,
    'llm_request.context':
      parentCtx?.type === 'subagent'
        ? 'subagent'
        : interactionParentCtx
          ? 'interaction'
          : 'standalone',
    // Emit the version-pinned OTel GenAI semantic convention.
    // バージョン固定した OTel GenAI セマンティック規約の属性名で出力する。
    'gen_ai.request.model': model,
    ...(options?.operationName
      ? { 'gen_ai.operation.name': options.operationName }
      : {}),
    ...(options?.providerName
      ? { 'gen_ai.provider.name': options.providerName }
      : {}),
    ...(options?.outputType
      ? { 'gen_ai.output.type': options.outputType }
      : {}),
    ...(serializedContextUsage
      ? { [CONTEXT_USAGE_ATTRIBUTE]: serializedContextUsage }
      : {}),
  };

  const sessionContext = setSessionIdOnContext(ctx, sessionId);
  const span = getTracer().startSpan(
    SPAN_LLM_REQUEST,
    { kind: SpanKind.INTERNAL, attributes },
    sessionContext,
  );

  const spanId = getSpanId(span);
  const spanContextObj: SpanContext = {
    span,
    startTime: Date.now(),
    ...(interactionParentCtx ? { interactionOwner: interactionParentCtx } : {}),
    ...(serializedContextUsage && contextUsage ? { contextUsage } : {}),
    attributes: attributes as Record<string, string | number | boolean>,
    type: 'llm_request',
  };
  activeSpans.set(spanId, new WeakRef(spanContextObj));
  strongSpans.set(spanId, spanContextObj);

  return {
    span,
    context: trace.setSpan(sessionContext, span),
  };
}

// 【補足】LLM リクエストスパンを終了し、トークン使用量・タイミング・終了理由・エラー情報を属性として書き込む。
// 主な処理:
// 1. 登録簿から SpanContext を引き、未登録・終了済みなら何もしない（TTL 掃除との競合対策）。
// 2. トークン数は安全な非負整数のときだけ載せる（gen_ai.usage.* 規約名）。
//    入力トークン数が分かれば、開始時のコンテキスト使用量（contextUsage）をそれで正規化し直す。
// 3. ttft / sampling / 出力トークン毎秒などの派生値を計算する。
// 4. 成功時は Phase 4c の内訳ヒストグラム（metrics.ts の recordApiRequestBreakdown）も記録する。
// 5. 失敗（キャンセル以外）なら ERROR ステータス。最後に必ず end() し、親 interaction の活動時刻を更新。
export function endLLMRequestSpan(
  span: Span,
  metadata?: LLMRequestMetadata,
): void {
  const spanId = getSpanId(span);
  const spanCtx = activeSpans.get(spanId)?.deref();
  if (!spanCtx) return;
  if (spanCtx.ended) {
    debugLogger.debug(
      `endLLMRequestSpan: span ${spanId} already ended (possible TTL sweep race)`,
    );
    return;
  }

  spanCtx.ended = true;

  // Use spanCtx.span for mutations to stay consistent with endToolSpan/
  // endToolExecutionSpan. (It's the same object as the passed `span`
  // since we just looked it up by spanId — but matching the lookup
  // pattern across helpers prevents subtle drift if the lookup ever
  // gains caching/normalization.)
  //
  // 日本語
  // 変更には spanCtx.span を使い、endToolSpan/endToolExecutionSpan と一貫させる（spanId で引いた
  // ばかりなので渡された `span` と同じオブジェクトだが、各ヘルパーで同じ参照パターンに揃えておけば、
  // 将来この参照処理にキャッシュや正規化が加わったときの微妙なずれを防げる）。
  try {
    const duration = metadata?.durationMs ?? Date.now() - spanCtx.startTime;
    const endAttributes: Attributes = { duration_ms: duration };

    if (metadata) {
      const inputTokens = metadata.inputTokens;
      const hasValidInputTokens =
        inputTokens !== undefined &&
        Number.isSafeInteger(inputTokens) &&
        inputTokens >= 0;
      if (hasValidInputTokens) {
        endAttributes['gen_ai.usage.input_tokens'] = inputTokens;
        if (spanCtx.contextUsage) {
          const normalized = serializeContextUsage(
            normalizeContextUsage(spanCtx.contextUsage, inputTokens),
          );
          if (normalized) {
            endAttributes[CONTEXT_USAGE_ATTRIBUTE] = normalized;
          }
        }
      }
      if (
        metadata.outputTokens !== undefined &&
        Number.isSafeInteger(metadata.outputTokens) &&
        metadata.outputTokens >= 0
      ) {
        endAttributes['gen_ai.usage.output_tokens'] = metadata.outputTokens;
      }
      if (
        metadata.cachedInputTokensReported &&
        metadata.cachedInputTokens !== undefined &&
        Number.isSafeInteger(metadata.cachedInputTokens) &&
        metadata.cachedInputTokens >= 0
      ) {
        endAttributes['gen_ai.usage.cache_read.input_tokens'] =
          metadata.cachedInputTokens;
      }
      if (
        metadata.cacheCreationInputTokens !== undefined &&
        Number.isSafeInteger(metadata.cacheCreationInputTokens) &&
        metadata.cacheCreationInputTokens >= 0
      ) {
        endAttributes['gen_ai.usage.cache_creation.input_tokens'] =
          metadata.cacheCreationInputTokens;
      }
      if (metadata.ttftMs !== undefined) {
        endAttributes['ttft_ms'] = metadata.ttftMs;
      }
      if (metadata.requestSetupMs !== undefined) {
        endAttributes['request_setup_ms'] = metadata.requestSetupMs;
      }
      if (metadata.attempt !== undefined) {
        endAttributes['attempt'] = metadata.attempt;
      }
      if (metadata.retryTotalDelayMs !== undefined) {
        endAttributes['retry_total_delay_ms'] = metadata.retryTotalDelayMs;
      }
      // Derived: sampling_ms = time from first user-visible chunk to end
      // (== output generation time for THIS attempt).
      //
      // NOTE on Phase 4a bug fix: previous formula `duration - ttft - setup`
      // double-counted the setup time. `duration_ms` is computed as
      // `Date.now() - spanCtx.startTime`, and startTime is captured when
      // `startLLMRequestSpan` runs — which is AFTER `requestSetupMs` worth of
      // overhead has already passed. So the span's `duration_ms` only covers
      // `requestBuild + ttft + sampling`, never the preceding setup.
      // Subtracting `setup` again is wrong. In Phase 4a, `requestSetupMs` was always undefined so the
      // bug was masked (0 subtraction). Phase 4b populates `requestSetupMs`
      // with cumulative retry overhead, which would have clamped sampling_ms
      // to 0 for every retried request — wiping out output-throughput data
      // exactly when operators need it most. Fixed here.
      //
      // 日本語
      // 派生値: sampling_ms = ユーザーに見える最初のチャンクから終了までの時間
      // （== 「この」試行での出力生成時間）。
      //
      // Phase 4a のバグ修正についての注記: 以前の式 `duration - ttft - setup` はセットアップ時間を
      // 二重に差し引いていた。`duration_ms` は `Date.now() - spanCtx.startTime` で計算され、startTime は
      // `startLLMRequestSpan` 実行時に取られる — それは `requestSetupMs` 分のオーバーヘッドが既に
      // 経過した「後」。つまりスパンの `duration_ms` は `requestBuild + ttft + sampling` だけを含み、
      // その前のセットアップは決して含まない。`setup` をさらに引くのは誤り。Phase 4a では
      // `requestSetupMs` が常に undefined だったのでバグが隠れていた（0 を引くだけ）。Phase 4b は
      // `requestSetupMs` に累積の再試行オーバーヘッドを入れるので、再試行されたリクエストすべてで
      // sampling_ms が 0 に張り付き — 運用者が最も必要とするときに出力スループットのデータが消えて
      // しまうところだった。ここで修正済み。
      // 【補足】図示: [setup（スパン外）] → startTime → [requestBuild][ttft][sampling] → end
      if (metadata.ttftMs !== undefined) {
        const samplingMs = Math.max(
          0,
          duration - (metadata.requestBuildMs ?? 0) - metadata.ttftMs,
        );
        endAttributes['sampling_ms'] = samplingMs;
        // Derived: output tokens per second during sampling. Undefined when
        // sampling_ms is 0 (avoid divide-by-zero) or when outputTokens missing.
        // 派生値: 生成中の毎秒出力トークン数。sampling_ms が 0（ゼロ除算回避）または
        // outputTokens が無い場合は付けない。小数第 2 位に丸める。
        if (samplingMs > 0 && metadata.outputTokens !== undefined) {
          endAttributes['output_tokens_per_second'] =
            Math.round((metadata.outputTokens / (samplingMs / 1000)) * 100) /
            100;
        }
      }
      endAttributes['success'] = metadata.success;
      if (metadata.error !== undefined)
        endAttributes['error'] = truncateSpanError(metadata.error);
      if (metadata.responseId !== undefined) {
        endAttributes['gen_ai.response.id'] = metadata.responseId;
      }
      if (metadata.responseModel !== undefined) {
        endAttributes['gen_ai.response.model'] = metadata.responseModel;
      }
      const finishReasons = metadata.finishReasons?.length
        ? metadata.finishReasons
        : metadata.finishReason !== undefined
          ? [metadata.finishReason]
          : undefined;
      if (finishReasons) {
        endAttributes['finish_reason'] = finishReasons[0];
        endAttributes['gen_ai.response.finish_reasons'] = finishReasons;
      }
      if (metadata.thoughtsTokenCount !== undefined) {
        endAttributes['thoughts_token_count'] = metadata.thoughtsTokenCount;
      }
      if (metadata.subagentName !== undefined) {
        endAttributes['subagent_name'] = metadata.subagentName;
      }
      if (metadata.errorType && !metadata.cancelled) {
        endAttributes['error_type'] = metadata.errorType;
        endAttributes['error.type'] = metadata.errorType;
      }
      if (
        !metadata.success &&
        !metadata.cancelled &&
        endAttributes['error.type'] === undefined
      ) {
        endAttributes['error.type'] = 'llm_error';
      }
      if (metadata.errorStatusCode !== undefined) {
        endAttributes['error_status_code'] = metadata.errorStatusCode;
      }
    }

    spanCtx.span.setAttributes(endAttributes);

    // Phase 4c: record per-phase breakdown histogram.
    // Isolated in its own try/catch so metric failures cannot affect span status.
    // Phase 4c: フェーズ別の内訳ヒストグラムを記録する（準備 / ネットワーク待ち / 応答処理）。
    // メトリクスの失敗がスパンのステータスに影響しないよう、専用の try/catch で隔離する。
    try {
      if (metadata?.config && metadata.success) {
        const model = String(spanCtx.attributes['gen_ai.request.model'] ?? '');
        if (metadata.requestSetupMs !== undefined) {
          recordApiRequestBreakdown(metadata.config, metadata.requestSetupMs, {
            model,
            phase: ApiRequestPhase.REQUEST_PREPARATION,
          });
        }
        if (metadata.ttftMs !== undefined) {
          recordApiRequestBreakdown(metadata.config, metadata.ttftMs, {
            model,
            phase: ApiRequestPhase.NETWORK_LATENCY,
          });
        }
        const breakdownSamplingMs =
          metadata.ttftMs !== undefined
            ? Math.max(
                0,
                duration - (metadata.requestBuildMs ?? 0) - metadata.ttftMs,
              )
            : undefined;
        if (breakdownSamplingMs !== undefined && breakdownSamplingMs > 0) {
          recordApiRequestBreakdown(metadata.config, breakdownSamplingMs, {
            model,
            phase: ApiRequestPhase.RESPONSE_PROCESSING,
          });
        }
      }
    } catch (error) {
      debugLogger.warn(
        `Failed to record API request breakdown histogram: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (metadata !== undefined && !metadata.success && !metadata.cancelled) {
      spanCtx.span.setStatus({
        code: SpanStatusCode.ERROR,
        message: metadata.error
          ? truncateSpanError(metadata.error)
          : 'unknown error',
      });
    }
  } catch (error) {
    debugLogger.warn(
      `Failed to update LLM request span attributes/status: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // span.end() must run even if attribute/status updates threw,
  // otherwise the span leaks (never exported, never cleared from activeSpans).
  // 属性やステータスの更新が例外を投げても span.end() は必ず実行しなければならない。
  // さもないとスパンがリークする（送信されず、activeSpans からも消されない）。
  try {
    spanCtx.span.end();
  } catch (error) {
    debugLogger.warn(
      `Failed to end LLM request span: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  activeSpans.delete(spanId);
  strongSpans.delete(spanId);
  touchInteractionContext(spanCtx.interactionOwner);
}

// --- Tool Spans ---
// --- ツールスパン ---

// 【補足】ツール呼び出し 1 回分のスパンを開始する（承認待ちと実行の両方を含む外側のスパン）。
// attrs は呼び出し側が付けたい追加属性（tool.call_id など）。description はツールの説明文で 4096 文字に切り詰める。
// 例外時は NOOP_SPAN を返し、呼び出し側の処理は止めない。
export function startToolSpan(
  toolName: string,
  attrs?: Record<string, string | number | boolean>,
  description?: string,
  promptId?: string,
): Span {
  if (!isTelemetrySdkInitialized()) {
    return NOOP_SPAN;
  }

  let span: Span | undefined;
  try {
    // Prefer subagentContext over interactionContext (see startLLMRequestSpan
    // for rationale; wenshao @ #4410).
    // interactionContext より subagentContext を優先する（理由は startLLMRequestSpan を参照。wenshao @ #4410）。
    const interactionParentCtx = getInteractionContext(promptId);
    touchInteractionContext(interactionParentCtx);
    const parentCtx =
      subagentContext.getStore() ??
      toolContext.getStore() ??
      interactionParentCtx;
    // Same guarded active-OTel fallback as startLLMRequestSpan.
    // startLLMRequestSpan と同じ、ガード付きのアクティブ OTel コンテキストへのフォールバック。
    const ctx = resolveGenAiParentContext(parentCtx);

    const sessionId = resolveSessionId(parentCtx, undefined, ctx);
    const userId = resolveGenAiUserId(parentCtx, promptId);
    // 【補足】gen_ai.agent.name はサブエージェント（なければ interaction）から継承する。
    // 継承できる名前が無い場合は、attrs 経由で渡された gen_ai.agent.name も下の delete で取り除く
    // （呼び出し側の値ではなく、親スパン由来の値だけを信頼する意図【推測】）。
    const agentName = (subagentContext.getStore() ?? interactionParentCtx)
      ?.attributes['gen_ai.agent.name'];
    const attributes: Attributes = {
      ...(sessionId ? { 'session.id': sessionId } : {}),
      ...attrs,
      ...(userId ? { 'gen_ai.user.id': userId } : {}),
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': toolName,
      'gen_ai.tool.type': 'function',
      ...(typeof agentName === 'string'
        ? { 'gen_ai.agent.name': agentName }
        : {}),
      ...(description
        ? {
            'gen_ai.tool.description': truncateSpanText(
              description,
              TOOL_DESCRIPTION_MAX_CHARS,
            ),
          }
        : {}),
    };
    if (typeof agentName !== 'string') {
      delete attributes['gen_ai.agent.name'];
    }

    span = getTracer().startSpan(
      SPAN_TOOL,
      { kind: SpanKind.INTERNAL, attributes },
      ctx,
    );

    const spanId = getSpanId(span);
    const spanContextObj: SpanContext = {
      span,
      startTime: Date.now(),
      ...(interactionParentCtx
        ? { interactionOwner: interactionParentCtx }
        : {}),
      attributes: attributes as Record<string, string | number | boolean>,
      type: 'tool',
    };
    activeSpans.set(spanId, new WeakRef(spanContextObj));
    strongSpans.set(spanId, spanContextObj);

    return span;
  } catch (error) {
    try {
      span?.end();
    } catch {
      // Telemetry is best-effort.
      // テレメトリはベストエフォート（できる範囲で行い、失敗しても本処理に影響させない）。
    }
    debugLogger.warn(
      `Failed to start tool span: ${error instanceof Error ? error.message : String(error)}`,
    );
    return NOOP_SPAN;
  }
}

/**
 * Runs a callback within the tool span's AsyncLocalStorage context AND
 * OpenTelemetry context. Use this instead of enterWith() to scope the
 * context to a single async call tree — safe for concurrent tool calls.
 *
 * Setting the OTel context ensures any nested OTel spans/logs emitted
 * during the callback (HTTP instrumentation, hooks, log-bridge spans)
 * inherit the tool span as parent.
 *
 * 日本語
 * コールバックを、ツールスパンの AsyncLocalStorage コンテキスト「と」OpenTelemetry コンテキストの
 * 両方の中で実行する。enterWith() の代わりにこれを使い、コンテキストの範囲を 1 つの非同期呼び出し
 * ツリーに限定すること — 並行するツール呼び出しでも安全。
 *
 * OTel コンテキストを設定することで、コールバック中に出されるネストした OTel スパンやログ
 * （HTTP 計装、フック、ログブリッジのスパン）がツールスパンを親として引き継ぐ。
 * 【補足】スパンが未登録（NOOP_SPAN 等）なら fn をそのまま実行する。
 */
export function runInToolSpanContext<T>(span: Span, fn: () => T): T {
  const spanId = getSpanId(span);
  const spanCtx = activeSpans.get(spanId)?.deref();
  if (!spanCtx) return fn();
  const sessionId = resolveSessionId(spanCtx);
  const otelCtxWithSpan = trace.setSpan(
    setSessionIdOnContext(otelContext.active(), sessionId),
    span,
  );
  return toolContext.run(spanCtx, () => otelContext.with(otelCtxWithSpan, fn));
}

/**
 * When metadata is omitted, span status is NOT set — callers on failure paths
 * must pre-set status via setToolSpanFailure/setToolSpanCancelled before calling
 * this. Tool spans have multiple failure modes that set status before
 * endToolSpan runs.
 *
 * 日本語
 * metadata を省略した場合、スパンのステータスは設定「されない」— 失敗経路の呼び出し側は、これを
 * 呼ぶ前に setToolSpanFailure/setToolSpanCancelled でステータスを事前設定しておくこと。ツールスパンには
 * endToolSpan の実行前にステータスを設定する失敗パターンが複数ある。
 * 【補足】setToolSpanFailure / setToolSpanCancelled は packages/core/src/core/coreToolScheduler.ts にある。
 * キャンセルは失敗扱いにせず（ステータス UNSET）、tool failure kind 属性で区別する。
 */
export function endToolSpan(span: Span, metadata?: ToolSpanMetadata): void {
  const spanId = getSpanId(span);
  const spanCtx = activeSpans.get(spanId)?.deref();
  if (!spanCtx) return;
  if (spanCtx.ended) {
    debugLogger.debug(
      `endToolSpan: span ${spanId} already ended (possible TTL sweep race)`,
    );
    return;
  }

  spanCtx.ended = true;

  try {
    const duration = Date.now() - spanCtx.startTime;
    const endAttributes: Attributes = { duration_ms: duration };

    if (metadata) {
      if (metadata.success !== undefined || metadata.cancelled) {
        endAttributes['success'] = metadata.cancelled
          ? false
          : (metadata.success ?? false);
      }
      if (metadata.error !== undefined)
        endAttributes['error'] = truncateSpanError(metadata.error);
      if (metadata.success === false && !metadata.cancelled) {
        endAttributes['error.type'] = 'tool_error';
      }
      if (metadata.cancelled) {
        endAttributes[TOOL_FAILURE_KIND_ATTRIBUTE] =
          TOOL_FAILURE_KIND_CANCELLED;
      }
    }

    spanCtx.span.setAttributes(endAttributes);

    if (metadata) {
      if (!metadata.cancelled && metadata.success === false) {
        spanCtx.span.setStatus({
          code: SpanStatusCode.ERROR,
          message: metadata.error
            ? truncateSpanError(metadata.error)
            : 'tool error',
        });
      }
    }
  } catch (error) {
    debugLogger.warn(
      `Failed to update tool span attributes/status: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // span.end() must run even if attribute/status updates threw.
  // 属性やステータスの更新が例外を投げても span.end() は必ず実行しなければならない。
  try {
    spanCtx.span.end();
  } catch (error) {
    debugLogger.warn(
      `Failed to end tool span: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  activeSpans.delete(spanId);
  strongSpans.delete(spanId);
  touchInteractionContext(spanCtx.interactionOwner);
}

// --- Tool Execution Sub-Spans ---
// --- ツール実行のサブスパン（ツールスパンの子。承認待ちを除いた実処理部分） ---

export interface StartToolExecutionSpanOptions {
  toolName?: string;
  callId?: string;
}

export interface EndToolExecutionSpanMetadata {
  success?: boolean;
  error?: string;
  /**
   * Mark the execution as user-cancelled: success/error attributes are
   * still recorded but status stays UNSET, mirroring setToolSpanCancelled
   * on the parent tool span.
   * （実行をユーザーによるキャンセルとして扱う: success/error 属性は記録するが、ステータスは UNSET のまま。
   * 親のツールスパンに対する setToolSpanCancelled と同じ扱い）
   */
  cancelled?: boolean;
  executionStatus?: ToolExecutionStatus;
  errorType?: string;
  /** Extra span attributes recorded verbatim alongside the standard set. （標準の属性に加えてそのまま記録する追加属性） */
  attributes?: Attributes;
}

// 【補足】ツール本体の実行部分のスパンを開始する。runInToolSpanContext() の中で呼ばれる前提で、
// toolContext のツールスパンを親にする（外で呼ばれると警告を出し、アクティブな OTel スパンを親にする）。
export function startToolExecutionSpan(
  options?: StartToolExecutionSpanOptions,
): Span {
  if (!isTelemetrySdkInitialized()) {
    return NOOP_SPAN;
  }

  let span: Span | undefined;
  try {
    const parentCtx = toolContext.getStore();
    if (!parentCtx) {
      debugLogger.warn(
        'startToolExecutionSpan called outside runInToolSpanContext — span will not be parented to tool span',
      );
    }
    // Without an explicit toolContext parent we still try the active OTel span
    // (some tool execution paths run inside a withSpan() block from another
    // subsystem) before becoming a trace root.
    // 明示的な toolContext の親が無くても、トレースのルートになる前にアクティブな OTel スパンを試す
    // （一部のツール実行経路は、別のサブシステムの withSpan() ブロック内で動くため）。
    const ctx = resolveParentContext(parentCtx);

    const sessionId = resolveSessionId(
      parentCtx ?? interactionContext.getStore(),
    );
    const attributes: Attributes = {
      ...(sessionId ? { 'session.id': sessionId } : {}),
      ...(options?.toolName ? { 'gen_ai.tool.name': options.toolName } : {}),
      ...(options?.callId ? { 'tool.call_id': options.callId } : {}),
    };
    span = getTracer().startSpan(
      SPAN_TOOL_EXECUTION,
      {
        kind: SpanKind.INTERNAL,
        attributes,
      },
      ctx,
    );

    const spanId = getSpanId(span);
    const spanContextObj: SpanContext = {
      span,
      startTime: Date.now(),
      attributes: attributes as Record<string, string | number | boolean>,
      type: 'tool.execution',
    };
    activeSpans.set(spanId, new WeakRef(spanContextObj));
    strongSpans.set(spanId, spanContextObj);

    return span;
  } catch (error) {
    try {
      span?.end();
    } catch {
      // Telemetry is best-effort.
      // テレメトリはベストエフォート。
    }
    debugLogger.warn(
      `Failed to start tool execution span: ${error instanceof Error ? error.message : String(error)}`,
    );
    return NOOP_SPAN;
  }
}

// 【補足】ツール実行スパンを終了する。成否は executionStatus があればそれを優先し、
// 無ければ success フラグで判定する。キャンセルと 'not_started' は失敗扱いにしない（ステータス UNSET）。
export function endToolExecutionSpan(
  span: Span,
  metadata?: EndToolExecutionSpanMetadata,
): void {
  const spanId = getSpanId(span);
  const spanCtx = activeSpans.get(spanId)?.deref();
  if (!spanCtx) return;
  if (spanCtx.ended) {
    debugLogger.debug(
      `endToolExecutionSpan: span ${spanId} already ended (possible TTL sweep race)`,
    );
    return;
  }

  spanCtx.ended = true;

  try {
    const duration = Date.now() - spanCtx.startTime;
    const executionStatus = metadata?.executionStatus;
    const cancelled =
      metadata?.cancelled === true || executionStatus === 'cancelled';
    // Apply caller-supplied attributes FIRST so the canonical keys written
    // below (duration_ms, success, error) always win a key collision — a
    // passthrough attribute must never mask the span's own outcome fields.
    // 呼び出し側が渡した属性を「先に」適用し、下で書く正規のキー（duration_ms、success、error）が
    // キー衝突時に必ず勝つようにする — 素通しの属性がスパン自身の結果フィールドを隠してはならない。
    const endAttributes: Attributes = {};
    if (metadata?.attributes) {
      Object.assign(endAttributes, metadata.attributes);
    }
    endAttributes['duration_ms'] = duration;

    if (metadata) {
      if (metadata.success !== undefined)
        endAttributes['success'] = metadata.success;
      if (metadata.error !== undefined)
        endAttributes['error'] = truncateSpanError(metadata.error);
      if (metadata.executionStatus !== undefined) {
        endAttributes['execution_status'] = metadata.executionStatus;
      }
      if (metadata.errorType) {
        endAttributes['error_type'] = metadata.errorType;
        if (!cancelled) {
          endAttributes['error.type'] = metadata.errorType;
        }
      }
      const failed =
        !cancelled &&
        executionStatus !== 'not_started' &&
        (executionStatus === undefined
          ? metadata.success === false
          : executionStatus !== 'success');
      if (failed && endAttributes['error.type'] === undefined) {
        endAttributes['error.type'] = 'tool_execution_error';
      }
    }

    spanCtx.span.setAttributes(endAttributes);

    // No-metadata-no-status: matches endToolSpan. Callers that pre-set
    // status (e.g. via setToolSpanCancelled) and then call this without
    // metadata get their pre-set status preserved. Cancellation also
    // preserves UNSET so the child agrees with the cancelled parent.
    // The not_started guard is unreachable by construction (the span only
    // exists once execution is attempted); kept as defence-in-depth.
    //
    // 日本語
    // metadata が無ければステータスも設定しない: endToolSpan と同じ。ステータスを事前設定し
    // （例: setToolSpanCancelled 経由）、その後 metadata なしでこれを呼ぶ呼び出し側は、事前設定した
    // ステータスがそのまま保たれる。キャンセル時も UNSET を保ち、子がキャンセルされた親と矛盾しないようにする。
    // not_started のガードは構造上到達しない（スパンは実行が試みられて初めて存在する）が、多層防御として残す。
    if (metadata && !cancelled && executionStatus !== 'not_started') {
      const succeeded =
        executionStatus === undefined
          ? metadata.success !== false
          : executionStatus === 'success';
      if (!succeeded) {
        spanCtx.span.setStatus({
          code: SpanStatusCode.ERROR,
          message: metadata.error
            ? truncateSpanError(metadata.error)
            : 'tool execution error',
        });
      }
    }
  } catch (error) {
    debugLogger.warn(
      `Failed to update tool execution span attributes/status: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // span.end() must run even if attribute/status updates threw.
  // 属性やステータスの更新が例外を投げても span.end() は必ず実行しなければならない。
  try {
    spanCtx.span.end();
  } catch (error) {
    debugLogger.warn(
      `Failed to end tool execution span: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  activeSpans.delete(spanId);
  strongSpans.delete(spanId);
}

// --- Tool Blocked-on-User Spans ---
// --- ツールがユーザーの承認待ちで止まっている時間のスパン ---

// 【補足】承認待ちがどう終わったか（決定）と、誰が決めたか（ソース: CLI / IDE / フック / 自動 / システム）。
export type ToolBlockedDecision =
  | 'proceed_once'
  | 'proceed_always'
  | 'cancel'
  | 'aborted'
  | 'auto_approved'
  // System-error close — distinct from user 'cancel' so dashboards counting
  // user cancels don't double-count thrown exceptions in the approval path.
  // システムエラーによるクローズ — ユーザーの 'cancel' とは区別し、ユーザーのキャンセル数を数える
  // ダッシュボードが承認経路で投げられた例外まで重複して数えないようにする。
  | 'error';

export type ToolBlockedSource = 'cli' | 'ide' | 'hook' | 'auto' | 'system';

/**
 * Brackets the time a tool spends in `awaiting_approval` waiting on the user.
 *
 * The parent is passed explicitly because this span starts BEFORE the tool
 * body's `runInToolSpanContext` block — so `toolContext.getStore()` is empty.
 * Passing the span object also avoids the `findLast`-by-type concurrency bug
 * (claude-code's sessionTracing has it; we deliberately don't).
 *
 * 日本語
 * ツールが `awaiting_approval`（承認待ち）状態でユーザーを待っている時間を囲む。
 *
 * このスパンはツール本体の `runInToolSpanContext` ブロックより「前」に始まる — そのため
 * `toolContext.getStore()` は空 — ので、親は明示的に渡す。スパンオブジェクトを渡すことで、
 * 種別で `findLast` して親を探す方式の並行性バグも避けられる（claude-code の sessionTracing には
 * そのバグがあり、こちらは意図的に避けている）。
 * 【補足】呼び出し元: packages/core/src/core/coreToolScheduler.ts（承認ダイアログ表示時）。
 */
export function startToolBlockedOnUserSpan(
  toolSpan: Span,
  attrs?: { tool_name?: string; call_id?: string },
): Span {
  if (!isTelemetrySdkInitialized()) {
    return NOOP_SPAN;
  }
  // Idempotent — kick off the 30-min TTL cleanup in case this span is
  // started in a code path where no interaction span has been created
  // yet (sub-agent tool calls, side queries, future patterns).
  // 冪等 — interaction スパンがまだ作られていないコード経路（サブエージェントのツール呼び出し、
  // サイドクエリ、将来のパターン）でこのスパンが始まる場合に備え、30 分 TTL の掃除を起動しておく。
  ensureCleanupInterval();

  const parentSpanId = getSpanId(toolSpan);
  const parentSpanCtx = activeSpans.get(parentSpanId)?.deref();
  // If the tool span was already ended (defensive — shouldn't happen on the
  // happy path), fall back to the standard parent-resolution chain so we
  // still produce a span correlated with the session.
  // ツールスパンが既に終了していた場合（防御的 — 正常経路では起きないはず）は、標準の親解決チェーンに
  // フォールバックし、それでもセッションと関連付いたスパンを作る。
  if (!parentSpanCtx) {
    debugLogger.debug(
      'startToolBlockedOnUserSpan: tool span not in activeSpans (already ended?) — using resolveParentContext fallback',
    );
  }
  const ctx = parentSpanCtx
    ? trace.setSpan(otelContext.active(), parentSpanCtx.span)
    : resolveParentContext(undefined);
  const sessionParentCtx =
    parentSpanCtx ??
    subagentContext.getStore() ??
    interactionContext.getStore() ??
    undefined;
  const sessionId = resolveSessionId(sessionParentCtx);

  const attributes: Attributes = {
    ...(sessionId ? { 'session.id': sessionId } : {}),
  };
  if (attrs?.tool_name !== undefined) attributes['tool.name'] = attrs.tool_name;
  if (attrs?.call_id !== undefined) attributes['tool.call_id'] = attrs.call_id;

  const span = getTracer().startSpan(
    SPAN_TOOL_BLOCKED_ON_USER,
    { kind: SpanKind.INTERNAL, attributes },
    ctx,
  );

  const spanId = getSpanId(span);
  const spanContextObj: SpanContext = {
    span,
    startTime: Date.now(),
    attributes: attributes as Record<string, string | number | boolean>,
    type: 'tool.blocked_on_user',
  };
  activeSpans.set(spanId, new WeakRef(spanContextObj));
  strongSpans.set(spanId, spanContextObj);

  return span;
}

/**
 * Status stays UNSET — waiting on the user is neither OK nor ERROR.
 * The decision/source attributes are the canonical signal.
 * （ステータスは UNSET のまま — ユーザー待ちは OK でも ERROR でもない。
 * decision/source 属性が正規のシグナルとなる）
 */
export function endToolBlockedOnUserSpan(
  span: Span,
  metadata?: {
    decision?: ToolBlockedDecision;
    source?: ToolBlockedSource;
  },
): void {
  const spanId = getSpanId(span);
  const spanCtx = activeSpans.get(spanId)?.deref();
  if (!spanCtx) return;
  if (spanCtx.ended) {
    debugLogger.debug(
      `endToolBlockedOnUserSpan: span ${spanId} already ended (possible TTL sweep race)`,
    );
    return;
  }

  spanCtx.ended = true;

  try {
    const duration = Date.now() - spanCtx.startTime;
    const endAttributes: Attributes = { duration_ms: duration };
    if (metadata?.decision !== undefined)
      endAttributes['decision'] = metadata.decision;
    if (metadata?.source !== undefined)
      endAttributes['source'] = metadata.source;
    spanCtx.span.setAttributes(endAttributes);
  } catch (error) {
    debugLogger.warn(
      `Failed to update blocked_on_user span attributes: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    spanCtx.span.end();
  } catch (error) {
    debugLogger.warn(
      `Failed to end blocked_on_user span: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  activeSpans.delete(spanId);
  strongSpans.delete(spanId);
}

// --- Hook Spans ---
// --- フック（ツール実行前後にユーザー定義コマンドを走らせる仕組み）のスパン ---

export type HookEvent =
  | 'PreToolUse'
  | 'PostToolUse'
  | 'PostToolUseFailure'
  | 'PostToolBatch';

export interface StartHookSpanOptions {
  hookEvent: HookEvent;
  toolName: string;
  toolUseId?: string;
  /** PostToolUseFailure only: true when the failure is a user interrupt. （PostToolUseFailure のみ: 失敗がユーザーによる中断なら true） */
  isInterrupt?: boolean;
}

export interface HookSpanMetadata {
  /** Whether the hook fire site completed without throwing. （フックの発火箇所が例外なく完了したか） */
  success?: boolean;
  /** The turn stopped waiting before the hook outcome was available. （フックの結果が出る前にターンが待つのをやめた） */
  waitInterrupted?: boolean;
  /** PreToolUse: false means the hook blocked tool execution. （PreToolUse: false ならフックがツール実行をブロックした） */
  shouldProceed?: boolean;
  /** PostToolUse: true means the hook stopped further processing. （PostToolUse: true ならフックが以降の処理を停止した） */
  shouldStop?: boolean;
  /** Discriminator for blocking decision when applicable. （該当する場合の、ブロック判定の種別） */
  blockType?: 'denied' | 'ask' | 'stop';
  hasAdditionalContext?: boolean;
  /** PostToolBatch only: true when the batch hook stopped before the next turn. （PostToolBatch のみ: バッチフックが次のターンの前に停止させたら true） */
  postBatchStop?: boolean;
  /** PostToolBatch only: reason attached to a stop decision. （PostToolBatch のみ: 停止判定に付けられた理由） */
  postBatchStopReason?: string;
  /** Hook threw — span ends as ERROR with this message. （フックが例外を投げた — スパンはこのメッセージ付きの ERROR で終わる） */
  error?: string;
}

// 【補足】フック 1 回分のスパンを開始する。呼び出し元は coreToolScheduler.ts。
// 親の優先順位はツール → サブエージェント → interaction（LLM/ツールスパンとは順序が異なる点に注意）。
export function startHookSpan(opts: StartHookSpanOptions): Span {
  if (!isTelemetrySdkInitialized()) {
    return NOOP_SPAN;
  }
  // Same defensive cleanup-interval kick as startToolBlockedOnUserSpan
  // hook spans may run before any interaction span has been created.
  // startToolBlockedOnUserSpan と同じく、防御的に掃除タイマーを起動する —
  // フックスパンは interaction スパンが作られる前に走ることがある。
  ensureCleanupInterval();

  // Hooks fire from inside `runInToolSpanContext` so toolContext is the
  // natural parent. resolveParentContext also covers the rare case where a
  // hook span is started outside any tool (defensive — keeps the trace tree
  // correlated with the session). subagentContext sits between tool and
  // interaction so hooks fired inside a subagent but outside any tool
  // still nest under the subagent. wenshao @ #4410.
  //
  // 日本語
  // フックは `runInToolSpanContext` の中から発火するので、toolContext が自然な親になる。
  // resolveParentContext は、フックスパンがどのツールの外で始まるまれなケースもカバーする
  // （防御的 — トレースツリーをセッションと関連付けたままにする）。subagentContext はツールと
  // interaction の間に位置するので、サブエージェント内だがツールの外で発火したフックも
  // サブエージェントの下にネストする。wenshao @ #4410。
  const parentCtx =
    toolContext.getStore() ??
    subagentContext.getStore() ??
    interactionContext.getStore() ??
    undefined;
  touchInteractionContext(interactionContext.getStore());
  const ctx = resolveParentContext(parentCtx);
  const sessionId = resolveSessionId(parentCtx);

  const attributes: Attributes = {
    ...(sessionId ? { 'session.id': sessionId } : {}),
    hook_event: opts.hookEvent,
    'tool.name': opts.toolName,
  };
  if (opts.toolUseId !== undefined) attributes['tool.use_id'] = opts.toolUseId;
  if (opts.isInterrupt !== undefined)
    attributes['is_interrupt'] = opts.isInterrupt;

  const span = getTracer().startSpan(
    SPAN_HOOK,
    { kind: SpanKind.INTERNAL, attributes },
    ctx,
  );

  const spanId = getSpanId(span);
  const spanContextObj: SpanContext = {
    span,
    startTime: Date.now(),
    ...(interactionContext.getStore()
      ? { interactionOwner: interactionContext.getStore() }
      : {}),
    attributes: attributes as Record<string, string | number | boolean>,
    type: 'hook',
  };
  activeSpans.set(spanId, new WeakRef(spanContextObj));
  strongSpans.set(spanId, spanContextObj);

  return span;
}

/**
 * Status: UNSET on normal flow (including blocking decisions like
 * shouldProceed: false or shouldStop: true — those are intentional, not
 * errors). Only an actual hook-side throw (caught by the safelyFire wrapper
 * or rethrown) maps to ERROR via the `error` metadata field.
 *
 * 日本語
 * ステータス: 通常の流れでは UNSET（shouldProceed: false や shouldStop: true のようなブロック判定も
 * 含む — それらは意図的なもので、エラーではない）。実際にフック側で例外が発生した場合
 * （safelyFire ラッパーで捕捉されたか、再送出されたもの）だけが、metadata の `error` フィールドを
 * 通じて ERROR に対応付けられる。
 */
export function endHookSpan(span: Span, metadata?: HookSpanMetadata): void {
  const spanId = getSpanId(span);
  const spanCtx = activeSpans.get(spanId)?.deref();
  if (!spanCtx) return;
  if (spanCtx.ended) {
    debugLogger.debug(
      `endHookSpan: span ${spanId} already ended (possible TTL sweep race)`,
    );
    return;
  }

  spanCtx.ended = true;

  try {
    const duration = Date.now() - spanCtx.startTime;
    const endAttributes: Attributes = { duration_ms: duration };

    if (metadata) {
      if (metadata.success !== undefined)
        endAttributes['success'] = metadata.success;
      if (metadata.waitInterrupted !== undefined)
        endAttributes['wait_interrupted'] = metadata.waitInterrupted;
      if (metadata.shouldProceed !== undefined)
        endAttributes['should_proceed'] = metadata.shouldProceed;
      if (metadata.shouldStop !== undefined)
        endAttributes['should_stop'] = metadata.shouldStop;
      if (metadata.blockType !== undefined)
        endAttributes['block_type'] = metadata.blockType;
      if (metadata.hasAdditionalContext !== undefined)
        endAttributes['has_additional_context'] = metadata.hasAdditionalContext;
      if (metadata.postBatchStop !== undefined)
        endAttributes['post_batch_stop'] = metadata.postBatchStop;
      if (metadata.postBatchStopReason !== undefined)
        endAttributes['post_batch_stop_reason'] = truncateSpanError(
          metadata.postBatchStopReason,
        );
      if (metadata.error !== undefined)
        endAttributes['error'] = truncateSpanError(metadata.error);
      if (metadata.error !== undefined)
        endAttributes['error.type'] = 'hook_error';
    }

    spanCtx.span.setAttributes(endAttributes);

    if (metadata?.error !== undefined) {
      spanCtx.span.setStatus({
        code: SpanStatusCode.ERROR,
        message: truncateSpanError(metadata.error),
      });
    }
  } catch (error) {
    debugLogger.warn(
      `Failed to update hook span attributes/status: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    spanCtx.span.end();
  } catch (error) {
    debugLogger.warn(
      `Failed to end hook span: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  activeSpans.delete(spanId);
  strongSpans.delete(spanId);
  touchInteractionContext(spanCtx.interactionOwner);
}

// --- Subagent Spans (#3731 Phase 3) ---
// --- サブエージェントのスパン（#3731 Phase 3） ---

// 【補足】呼び出し種別: foreground（呼び出し元の AGENT ツール呼び出しの中で実行が完了する）、
// fork / background（呼び出し元のツールが返った後も走り続ける投げっぱなし実行）。
// fork/background は別トレースのルートになり、長い TTL の対象になる。
export type SubagentInvocationKind = 'foreground' | 'fork' | 'background';

export type SubagentStatus = 'completed' | 'failed' | 'cancelled' | 'aborted';

export interface StartSubagentSpanOptions {
  /** Unique identifier for this subagent invocation (e.g. `Explore-abc123`). （このサブエージェント呼び出しの一意な ID） */
  agentId: string;
  /** Human-readable subagent type (e.g. `Explore`, `code-reviewer`, `fork`). （人が読めるサブエージェントの種類） */
  subagentName: string;
  /** Human-readable description from the resolved subagent definition. （解決済みサブエージェント定義にある、人が読める説明文） */
  agentDescription?: string;
  invocationKind: SubagentInvocationKind;
  isBuiltIn: boolean;
  /** Parent agent's id, when this subagent is nested inside another. （別のサブエージェント内にネストしている場合の親エージェント ID） */
  parentAgentId?: string;
  /** 0 for top-level subagent, +1 per nesting. （最上位のサブエージェントは 0、ネストごとに +1） */
  depth: number;
  /** Parent's request id (for cross-trace correlation with parent prompt). （親のリクエスト ID。親プロンプトとのトレース横断の相関用） */
  invokingRequestId?: string;
  /** Session identity used by native and GenAI attributes. （独自属性と GenAI 属性の両方で使うセッション ID） */
  sessionId: string;
  /** Model override, if this subagent runs on a different model than parent. （親と別のモデルで動く場合の上書きモデル） */
  modelOverride?: string;
  /**
   * For `fork` / `background` invocations: span context of the invoking
   * span (the parent AGENT tool span). Used as the `Link` source so the
   * new-traceId root can be navigated back to the invoker. Ignored for
   * `foreground` (inherits via context.active()).
   * （`fork` / `background` 呼び出し用: 呼び出し元スパン（親の AGENT ツールスパン）のスパンコンテキスト。
   * `Link` の参照先として使い、新しい traceId のルートから呼び出し元へ辿れるようにする。
   * `foreground` では無視される（context.active() 経由で継承するため））
   * 【補足】`import('...').SpanContext` は型だけをその場で参照するインポート型の構文。
   */
  invokerSpanContext?: import('@opentelemetry/api').SpanContext;
}

export interface SubagentSpanMetadata {
  status: SubagentStatus;
  /** Free-form reason (e.g. `task_complete`, `max_iterations`, `user_abort`, `ttl_swept`). （自由形式の終了理由） */
  terminateReason?: string;
  /** Whether the subagent produced any result text. Bounded boolean (no payload). （結果テキストを生成したか。中身は載せず真偽値のみ） */
  resultSummaryPresent?: boolean;
  /** Truncated via {@link truncateSpanError} before write. （書き込み前に truncateSpanError で切り詰められる） */
  error?: string;
  /** Error class name (e.g. `Error`, `AbortError`). （エラーのクラス名） */
  errorType?: string;
}

/**
 * Open a subagent span.
 *
 * - `foreground` invocations become children of the currently-active span
 *   (typically the AGENT tool span), inheriting its traceId.
 * - `fork` / `background` invocations become linked-root spans — new traceId,
 *   with an OTel {@link Link} pointing at `invokerSpanContext`. The OTel
 *   spec explicitly recommends Link for "long running asynchronous data
 *   processing operation that was initiated by [a] fast incoming request"
 *   (`https://opentelemetry.io/docs/specs/otel/overview/#links-between-spans`).
 *   Fire-and-forget subagents run for minutes-to-hours and would otherwise
 *   inflate the parent trace's duration / span count beyond several
 *   backends' caps (e.g. LangSmith's 25k-run cap per trace).
 *
 * Emits OTel GenAI agent name, description, and conversation attributes
 * alongside vendor `qwen-code.subagent.*` keys.
 * The GenAI spec is in Development status; vendor lifecycle and invocation
 * identity attributes remain available for existing Qwen Code queries.
 *
 * 日本語
 * サブエージェントのスパンを開く。
 *
 * - `foreground` の呼び出しは、現在アクティブなスパン（通常は AGENT ツールスパン）の子になり、
 *   その traceId を引き継ぐ。
 * - `fork` / `background` の呼び出しは、リンク付きのルートスパンになる — 新しい traceId を持ち、
 *   `invokerSpanContext` を指す OTel の {@link Link} を付ける。OTel 仕様は「素早い受信リクエストに
 *   よって開始された長時間の非同期データ処理」に Link を使うよう明示的に推奨している（URL は上記英語参照）。
 *   投げっぱなしのサブエージェントは数分〜数時間走るため、そうしないと親トレースの所要時間や
 *   スパン数が、いくつかのバックエンドの上限（例: LangSmith のトレースあたり 25k run の上限）を超えて膨らむ。
 *
 * ベンダー独自の `qwen-code.subagent.*` キーと並べて、OTel GenAI のエージェント名・説明・会話の属性を出す。
 * GenAI 仕様は Development（策定中）ステータスなので、ベンダー独自のライフサイクル属性と呼び出し識別属性も、
 * 既存の Qwen Code 向けクエリのために引き続き提供する。
 * 【補足】呼び出し元: packages/core/src/tools/agent/agent.ts。開始後、本体は runInSubagentSpanContext() で包んで実行する。
 */
export function startSubagentSpan(opts: StartSubagentSpanOptions): Span {
  if (!isTelemetrySdkInitialized()) return NOOP_SPAN;

  ensureCleanupInterval();

  const parentCtx =
    subagentContext.getStore() ??
    toolContext.getStore() ??
    interactionContext.getStore();
  const sessionId =
    resolveSessionId(parentCtx, opts.sessionId) ?? opts.sessionId;
  const userId = resolveGenAiUserId(parentCtx);
  const attributes: Attributes = {
    // Spec-aligned (OTel GenAI Agent Spans, Development status).
    // 仕様準拠の属性（OTel GenAI Agent Spans。Development ステータス）。
    'gen_ai.operation.name': 'invoke_agent',
    'gen_ai.agent.name': opts.subagentName,
    'gen_ai.conversation.id': sessionId,
    'session.id': sessionId,
    ...(userId ? { 'gen_ai.user.id': userId } : {}),

    // Vendor identity and lifecycle. The per-invocation ID stays private;
    // gen_ai.agent.id is reserved for a stable agent definition identity.
    // ベンダー独自の識別とライフサイクル属性。呼び出しごとの ID は独自キーに留める。
    // gen_ai.agent.id は、エージェント定義の安定した識別子のために取っておく。
    'qwen-code.subagent.id': opts.agentId,
    'qwen-code.subagent.name': opts.subagentName,
    'qwen-code.subagent.invocation_kind': opts.invocationKind,
    'qwen-code.subagent.is_built_in': opts.isBuiltIn,
    'qwen-code.subagent.depth': opts.depth,
  };

  if (opts.agentDescription !== undefined) {
    attributes['gen_ai.agent.description'] = truncateSpanText(
      opts.agentDescription,
    );
  }

  if (opts.modelOverride !== undefined) {
    attributes['gen_ai.request.model'] = opts.modelOverride;
  }
  if (opts.parentAgentId !== undefined) {
    attributes['qwen-code.subagent.parent_agent_id'] = opts.parentAgentId;
  }
  if (opts.invokingRequestId !== undefined) {
    attributes['qwen-code.subagent.invoking_request_id'] =
      opts.invokingRequestId;
  }

  const tracer = getTracer();

  let span: Span;
  if (opts.invocationKind === 'foreground') {
    // Child of current active span — caller's tool span via context.active().
    // 現在アクティブなスパンの子 — context.active() 経由で呼び出し元のツールスパンが親になる。
    span = tracer.startSpan(SPAN_SUBAGENT, {
      kind: SpanKind.INTERNAL,
      attributes,
    });
  } else {
    // fork / background: linked root span. `root: true` forces a new traceId
    // ignoring any active context; Link points back to the invoker so
    // operators can navigate cross-trace.
    // fork / background: リンク付きのルートスパン。`root: true` はアクティブなコンテキストを無視して
    // 新しい traceId を強制する。Link が呼び出し元を指すので、運用者はトレースをまたいで辿れる。
    span = tracer.startSpan(SPAN_SUBAGENT, {
      kind: SpanKind.INTERNAL,
      attributes,
      root: true,
      links: opts.invokerSpanContext
        ? [
            {
              context: opts.invokerSpanContext,
              attributes: { 'qwen-code.link.kind': 'invoker' },
            },
          ]
        : undefined,
    });
  }

  const spanId = getSpanId(span);
  const spanContextObj: SpanContext = {
    span,
    startTime: Date.now(),
    attributes: attributes as Record<string, string | number | boolean>,
    type: 'subagent',
  };
  activeSpans.set(spanId, new WeakRef(spanContextObj));
  strongSpans.set(spanId, spanContextObj);
  return span;
}

/**
 * Run `fn` with `span` set as the active OTel span. Child LLM / tool /
 * hook spans created inside `fn` will see `span` as parent via
 * `context.active()` and inherit its traceId. Required for fork /
 * background paths so child spans don't escape into the ambient context
 * after the caller's AgentTool.execute has already returned.
 *
 * **Side effects (intentional, callers should be aware):**
 *
 *  - Enters `subagentContext` ALS for the body's duration so
 *    `startLLMRequestSpan` / `startToolSpan` / `startHookSpan` prefer
 *    this subagent over the outer interaction as the parent.
 *  - **Clears `toolContext`** for the body's duration. Any code that
 *    reads `toolContext` inside the subagent body BEFORE the first
 *    inner tool call will see `undefined`. The subagent's own inner
 *    tools re-set `toolContext` via `runInToolSpanContext`, so
 *    inner-tool parenting remains correct. This is required so hooks
 *    fired inside a subagent body (e.g. SubagentStart) don't
 *    incorrectly parent under the outer AGENT tool span (#4410).
 *
 * Mirrors opencode's `withRunSpan` pattern.
 *
 * 日本語
 * `span` をアクティブな OTel スパンに設定した状態で `fn` を実行する。`fn` の中で作られる子の
 * LLM / ツール / フックスパンは `context.active()` 経由で `span` を親として認識し、その traceId を
 * 引き継ぐ。fork / background の経路では、呼び出し元の AgentTool.execute が既に返った後に
 * 子スパンが周囲のコンテキストへ抜け出さないよう、これが必須。
 *
 * **副作用（意図的なもの。呼び出し側は把握しておくこと）:**
 *
 *  - 本体の実行中は `subagentContext` の ALS に入るので、`startLLMRequestSpan` / `startToolSpan` /
 *    `startHookSpan` は外側の interaction よりこのサブエージェントを親として優先する。
 *  - 本体の実行中は **`toolContext` をクリアする**。サブエージェント本体の中で、最初の内部ツール
 *    呼び出しより「前」に `toolContext` を読むコードは `undefined` を見る。サブエージェント自身の
 *    内部ツールは `runInToolSpanContext` で `toolContext` を設定し直すので、内部ツールの親子付けは
 *    正しいまま。これは、サブエージェント本体の中で発火するフック（例: SubagentStart）が外側の
 *    AGENT ツールスパンの下に誤ってぶら下がらないようにするために必要（#4410）。
 *
 * opencode の `withRunSpan` パターンにならっている。
 */
export function runInSubagentSpanContext<T>(
  span: Span,
  fn: () => Promise<T>,
): Promise<T> {
  // Skip the context wrapping when telemetry is off / span is untracked
  // (startSubagentSpan returns NOOP_SPAN, which is never added to
  // activeSpans). Mirrors runInToolSpanContext's pattern — avoids paying
  // an AsyncLocalStorage.run() per invocation just to wrap a noop span.
  // Review wenshao @ #4410.
  //
  // 日本語
  // テレメトリが無効、またはスパンが追跡対象外のときはコンテキストの包み込みを省く
  // （startSubagentSpan は NOOP_SPAN を返し、それは activeSpans に登録されない）。runInToolSpanContext と
  // 同じパターン — no-op スパンを包むためだけに呼び出しごとに AsyncLocalStorage.run() のコストを払わない。
  // wenshao のレビュー @ #4410。
  const spanId = getSpanId(span);
  const spanCtx = activeSpans.get(spanId)?.deref();
  if (!spanCtx) return fn();
  // Enter subagentContext so child startLLMRequestSpan/startToolSpan/
  // startHookSpan calls inside the body parent under this subagent
  // instead of escaping back to the outer interactionContext.
  // wenshao @ #4410.
  //
  // Also clear `toolContext` for the body's duration. `startHookSpan`'s
  // parent priority is `tool > subagent > interaction`, and the AGENT
  // tool's own toolContext is still in scope here — without clearing it,
  // hooks fired inside the subagent body (e.g. SubagentStart, before any
  // inner tool call) would parent to the outer AGENT tool span instead
  // of the subagent. The subagent's own inner tools will re-set
  // toolContext via runInToolSpanContext, so inner-tool parenting stays
  // correct. wenshao @ #4410.
  //
  // 日本語
  // subagentContext に入り、本体の中の子の startLLMRequestSpan/startToolSpan/startHookSpan 呼び出しが、
  // 外側の interactionContext へ抜け出さずにこのサブエージェントの下にぶら下がるようにする。wenshao @ #4410。
  //
  // また、本体の実行中は `toolContext` もクリアする。`startHookSpan` の親の優先順位は
  // `tool > subagent > interaction` で、ここでは AGENT ツール自身の toolContext がまだスコープ内にある —
  // クリアしないと、サブエージェント本体の中で発火するフック（例: 内部ツール呼び出し前の SubagentStart）が
  // サブエージェントではなく外側の AGENT ツールスパンの下にぶら下がってしまう。サブエージェント自身の
  // 内部ツールは runInToolSpanContext で toolContext を設定し直すので、内部ツールの親子付けは正しいまま。
  // wenshao @ #4410。
  // 【補足】ALS の run() を 3 重に入れ子にしている: subagentContext ← toolContext(undefined) ← OTel コンテキスト。
  const sessionId = resolveSessionId(spanCtx);
  const otelCtxWithSpan = trace.setSpan(
    setSessionIdOnContext(otelContext.active(), sessionId),
    span,
  );
  return subagentContext.run(spanCtx, () =>
    toolContext.run(undefined, () => otelContext.with(otelCtxWithSpan, fn)),
  );
}

/**
 * Finalize a subagent span. Status mapping:
 *  - `completed` → SpanStatus UNSET
 *  - `failed`    → SpanStatus ERROR, sets `exception.message` + `error.type`
 *  - `cancelled` / `aborted` → SpanStatus UNSET (matches Phase 2 cancellation)
 *
 * Idempotent: second call on the same span is a no-op.
 *
 * 日本語
 * サブエージェントのスパンを確定させる。ステータスの対応:
 *  - `completed` → SpanStatus UNSET
 *  - `failed`    → SpanStatus ERROR。`exception.message` と `error.type` を設定する
 *  - `cancelled` / `aborted` → SpanStatus UNSET（Phase 2 のキャンセルの扱いと同じ）
 *
 * 冪等: 同じスパンに対する 2 回目の呼び出しは何もしない。
 */
export function endSubagentSpan(
  span: Span,
  metadata: SubagentSpanMetadata,
): void {
  const spanId = getSpanId(span);
  const spanCtx = activeSpans.get(spanId)?.deref();
  // Surface the silent-skip case so a TTL-sweep race that loses the real
  // terminal state is observable in production. Without this, a fork that
  // legitimately finishes a few seconds past 4h has its `'completed'`
  // outcome silently overwritten by the sweep's `'aborted'/'ttl_swept'`
  // stamp with no log trail. Review wenshao @ #4410.
  // （日本語訳）黙ってスキップされるケースを表に出し、本当の終了状態を失う TTL 掃除との競合を
  // 本番で観測できるようにする。これが無いと、4 時間を数秒過ぎて正当に完了した fork の `'completed'`
  // という結果が、掃除による `'aborted'/'ttl_swept'` の印でログも残らず黙って上書きされる。
  //
  // Gate on `isTelemetrySdkInitialized()` so the warn doesn't fire on
  // every subagent invocation when telemetry is OFF: in that case
  // `startSubagentSpan` returns NOOP_SPAN which was never registered in
  // `activeSpans`, so `!spanCtx` is the normal teardown — not a race.
  // Review wenshao @ #4410 + own silent-failure
  // hunter follow-up.
  // （日本語訳）警告は `isTelemetrySdkInitialized()` で絞り、テレメトリ無効時にサブエージェント
  // 呼び出しのたびに出ないようにする: その場合 `startSubagentSpan` は `activeSpans` に登録されない
  // NOOP_SPAN を返すので、`!spanCtx` は通常の後片付けであり競合ではない。wenshao のレビュー @ #4410 と、
  // 自前の silent-failure hunter による追加対応。
  if (!spanCtx) {
    if (isTelemetrySdkInitialized()) {
      debugLogger.warn(
        `endSubagentSpan: span ${spanId} not found in activeSpans (already swept?) — intended status=${metadata.status}, reason=${metadata.terminateReason ?? 'none'}`,
      );
    }
    return;
  }
  if (spanCtx.ended) {
    debugLogger.warn(
      `endSubagentSpan: span ${spanId} already ended — intended status=${metadata.status}, reason=${metadata.terminateReason ?? 'none'} (possible TTL sweep race)`,
    );
    return;
  }

  spanCtx.ended = true;

  try {
    const duration = Date.now() - spanCtx.startTime;
    const endAttributes: Attributes = {
      duration_ms: duration,
      'qwen-code.subagent.duration_ms': duration,
      'qwen-code.subagent.status': metadata.status,
    };
    if (metadata.terminateReason !== undefined) {
      endAttributes['qwen-code.subagent.terminate_reason'] =
        metadata.terminateReason;
    }
    if (metadata.resultSummaryPresent !== undefined) {
      endAttributes['qwen-code.subagent.result_summary_present'] =
        metadata.resultSummaryPresent;
    }
    if (metadata.status === 'failed' && metadata.error !== undefined) {
      const truncated = truncateSpanError(metadata.error);
      endAttributes['exception.message'] = truncated;
    }
    if (metadata.status === 'failed') {
      endAttributes['error.type'] = metadata.errorType || 'subagent_error';
    }

    spanCtx.span.setAttributes(endAttributes);

    if (metadata.status === 'failed') {
      spanCtx.span.setStatus({
        code: SpanStatusCode.ERROR,
        message: metadata.error
          ? truncateSpanError(metadata.error)
          : 'subagent failed',
      });
    }
    // cancelled / aborted → leave SpanStatus UNSET (Phase 2 convention).
    // cancelled / aborted → SpanStatus は UNSET のまま（Phase 2 の慣例）。
  } catch (error) {
    debugLogger.warn(
      `Failed to update subagent span attributes/status: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  try {
    spanCtx.span.end();
  } catch (error) {
    debugLogger.warn(
      `Failed to end subagent span: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  activeSpans.delete(spanId);
  strongSpans.delete(spanId);
}

// --- Interaction Span Attribute Access ---
// --- インタラクションスパンの属性へのアクセス ---

// 【補足】実行中の interaction スパンを外部から取得する（呼び出し側が独自の属性を追加するため等）。
export function getActiveInteractionSpan(promptId?: string): Span | undefined {
  return getInteractionContext(promptId)?.span;
}

// 【補足】長時間のストリーミング等で子スパンが発生しない間も、interaction が TTL で掃除されないよう
// 活動時刻を更新する。promptId で引いた実行中の interaction が expectedOwner と一致する場合のみ
// 更新し、true を返す。
export function recordInteractionActivity(
  promptId: string,
  expectedOwner: Span,
): boolean {
  const spanCtx = getInteractionContext(promptId);
  if (!spanCtx || spanCtx.span !== expectedOwner) return false;
  return touchInteractionContext(spanCtx);
}

// --- Testing Utilities ---
// --- テスト用ユーティリティ ---

// 【補足】テスト間でモジュールレベルの状態（登録簿・ALS・連番・セッションコンテキスト）が漏れないよう全消去する。
export function clearSessionTracingForTesting(): void {
  activeSpans.clear();
  strongSpans.clear();
  activeInteractionsByPromptId.clear();
  interactionIdentityByPromptId.clear();
  interactionContext.enterWith(undefined);
  toolContext.enterWith(undefined);
  // subagentContext is checked BEFORE interactionContext in startXSpan, so
  // a leaked subagent ALS frame would silently re-parent every subsequent
  // test's spans. wenshao @ #4410.
  // startXSpan では subagentContext が interactionContext より「先に」参照されるので、サブエージェントの
  // ALS フレームが漏れると、以降のテストのスパンがすべて黙って付け替えられてしまう。wenshao @ #4410。
  subagentContext.enterWith(undefined);
  interactionSequence = 0;
  // Reach into session-context module to prevent cross-test leakage.
  // テスト間の漏れを防ぐため、session-context モジュールの状態もクリアする。
  setSessionContext(undefined);
}

/**
 * Test-only: invoke the TTL sweep with a synthetic `now`. Lets tests
 * exercise the stale-span path without waiting 30 minutes or stubbing
 * setInterval globally.
 * （テスト専用: 任意の `now` で TTL 掃除を実行する。30 分待ったり setInterval をグローバルに
 * スタブしたりせずに、放置スパンの経路をテストできる）
 */
export function runTTLSweepForTesting(now: number): void {
  sweepStaleSpans(now);
}
