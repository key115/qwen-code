/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Subagent-specific execution wrapper around query().
 *
 * Unlike runForkedAgent() (which inherits parent context for prompt-cache
 * hits in compact/session-memory forks), runSubagent() assembles an
 * independent execution context: fresh tool registry from the global pool,
 * its own CompressionPipeline, definition-first reasoning with parent-session
 * fallback, and optionally an independent permission mode.
 *
 * Architecture: invoked by `runAgent()` in `./run-agent.ts`, which owns the
 * surrounding lifecycle (worktree, transcript, hooks, timeout, cleanup) and
 * picks between this function and `runForkedAgent()`.
 *
 * 日本語
 * query() をサブエージェント専用に包む実行ラッパー。
 *
 * runForkedAgent()（compact やセッションメモリ用の fork で、プロンプトキャッシュを当てるために
 * 親のコンテキストを引き継ぐ）とは異なり、runSubagent() は独立した実行コンテキストを組み立てる:
 * グローバルなツールプールから作った新しいツールレジストリ、専用の CompressionPipeline、
 * 定義（definition）優先で親セッションにフォールバックする推論（reasoning）設定、
 * そして必要に応じて独立したパーミッションモード。
 *
 * アーキテクチャ: `./run-agent.ts` の `runAgent()` から呼ばれる。runAgent() が周辺の
 * ライフサイクル（worktree、トランスクリプト、フック、タイムアウト、後始末）を担い、
 * この関数と `runForkedAgent()` のどちらを使うかを選ぶ。
 */

// 【補足】このファイルの役割: 通常の（fork でない）ローカルサブエージェントの「1 回の実行本体」。
// 実行の流れ: subagent-tool.ts（Agent ツール）→ local-agent-runner.ts → run-agent.ts の runAgent()
//   → agent-setup.ts の buildSubagentRegistries()（ツールレジストリ等を準備）→ 本ファイルの runSubagent()
//   → core/agent-loop.ts の query()（LLM 呼び出しとツール実行を繰り返すエージェントループ）。
// 他の呼び出し元: services/auto-memory-generation/independent-model-incremental-agent.ts。
// 本ファイルが担うこと: モデル選択の組み立て、パーミッションモードの解決、plan モード状態の隔離、
// 会話圧縮パイプラインの用意、query() の結果収集とサイドチェーン（sidechain）トランスクリプトへの記録。

import type { SystemPrompt } from '../prompts/types.js';
import { restoreToolFileReadState } from '../attachments/transcript-state.js';
import { runLogger } from '../utils/runLogger.js';
import { query } from '../core/agent-loop.js';
import { collectQueryResults } from '../core/query-result-collector.js';
import { CompressionPipeline } from '../compression-v2/pipeline.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import {
  RESOLVED_AGENT_REASONING,
  type LocalAgentDefinition,
} from './types.js';
import type { Message } from '../protocol/transcript/message.js';
import type { ModelStreamUserContent } from '../provider/modelStreamRequest.js';
import type { NonNullableUsage } from '../protocol/schemas/common.js';
import type {
  ModelRequestCompletedSnapshot,
  ModelRequestFinishedSnapshot,
} from '../model-request/types.js';
import type { QueryEvent, Terminal } from '../core/query-event.js';
import type { ToolExecutor } from '../tool-executor/index.js';
import type { ToolRegistry } from '../tools/tool-registry.js';

import type { PermissionMode } from '../permissions/manager/decision/index.js';
import type { PermissionContext } from '../permissions/manager/types.js';
import type { SidechainTranscriptRecorder } from '../services/transcript/writer-handle.js';
import type {
  AttachmentExternalContext,
  AttachmentToolUseContext,
} from '../attachments/types.js';
import { createAttachmentMessage } from '../attachments/factory.js';
import { createAttachmentContext } from '../attachments/get-attachments.js';
import { getCwd, runWithShellSession } from '../utils/Shell.js';
import { getAgentListingDeltaAttachments } from '../attachments/generators/agent-generators.js';
import type { HookCoordinatorAdapter } from '../core/hook-coordinator-types.js';
import {
  attachSubagentMessageContext,
  attachSubagentQueryEventContext,
} from './subagent-message-context.js';
import {
  requestSetIdContext,
  businessInfoContext,
  customContextContext,
  getCustomContextFromContext,
  snapshotCustomContext,
} from '../utils/sessionIdContext.js';
import type { BusinessInfo } from '../qoder/business-info.js';

import type { ModelSelection } from '../provider/model/modelSelection.js';
import type { RequestModelOverride } from '../provider/model/modelSelectContext.js';
import { mergeModelConfig } from '../provider/model/modelConfig.js';


import { getForkCompletionBilling } from '../model-request/credit-usage.js';
import { modelConfigFromGeneration } from '../config/generation-config.js';
import {
  generationOverridesFromDefinition,
  readAgentSelectionDefaults,
} from './agentModelConfig.js';
import type { SubagentForkContext } from './subagent-fork-context.js';

// ---------------------------------------------------------------------------
// Types
// 型定義
// ---------------------------------------------------------------------------

// 【補足】runSubagent() の引数オブジェクト。必須は definition / agentId / prompt / systemPrompt /
// model / promptId / context / toolRegistry / sessionId / forkContext。
// 大半は run-agent.ts の runAgent() が組み立てて渡す。

export interface RunSubagentParams {
  /** Agent definition (for permission mode, name). （エージェント定義。パーミッションモードや名前の取得に使う。） */
  definition: LocalAgentDefinition;
  /** Unique per-invocation identifier (from createAgentId). Used as the key for per-subagent permission modes. （呼び出しごとに一意な識別子（createAgentId で生成）。サブエージェント単位のパーミッションモードのキーに使う。） */
  agentId: string;
  /** Unmodified task supplied by the launching agent. （起動元エージェントから渡された、加工していないタスク本文。） */
  prompt: ModelStreamUserContent;
  /** Synthetic memory, workspace, and preloaded-skill messages before the task. （タスク本文の前に置く、合成されたメモリ・ワークスペース・事前ロードスキルのメッセージ。） */
  contextMessages?: Message[];
  /** Agent-specific system prompt (built by buildSubagentSystemPrompt). （エージェント固有のシステムプロンプト（buildSubagentSystemPrompt で構築）。） */
  systemPrompt: SystemPrompt;
  /** Model identifier. （モデル識別子。） */
  model: string;
  /** 本次配置要求；运行模型仍由入口按原优先级解析。 （今回の設定要求。実際に使うモデルは引き続き入口側が元の優先順位で解決する。） */
  querySelection?: Pick<RequestModelOverride, 'config'>;
  /** Complete parent selection when the child keeps the same model. （子が親と同じモデルを使う場合の、親の完全なモデル選択情報。） */
  parentSelection?: ModelSelection;
  /** Tracing / prompt ID. （トレース用 / プロンプト ID。） */
  promptId: string;
  /** Parent AgentLoopContext — provides config, global tool registry. （親の AgentLoopContext。設定（config）とグローバルなツールレジストリを提供する。） */
  context: AgentLoopContext;
  /** Schema surface for this subagent (from buildSubagentRegistries). （このサブエージェントがモデルに見せるツールスキーマ群（buildSubagentRegistries で作成）。） */
  toolRegistry: ToolRegistry;
  /** Session-level tool executor; owned by the caller. （セッション単位のツール実行器。所有者は呼び出し元。） */
  toolExecutor?: ToolExecutor;
  /** Max API round-trips. undefined = no limit. （API 往復の最大回数。undefined は無制限。） */
  maxTurns?: number;
  /** Abort signal for cancellation. （キャンセル用の中断シグナル（AbortSignal）。） */
  signal?: AbortSignal;
  /** Optional callback for streaming QueryEvents. （QueryEvent をストリーミングで受け取る任意のコールバック。） */
  onEvent?: (event: QueryEvent) => void;
  /** Root session ID for request/session continuity. （リクエスト・セッションの連続性のためのルートセッション ID。） */
  sessionId: string;
  /** Parent Agent tool_use_id for parent-child message attribution. （親子関係をメッセージに刻印するための、親 Agent ツールの tool_use_id。） */
  parentToolUseId?: string;
  /** Sidechain transcript writer for this subagent invocation. （このサブエージェント呼び出し用のサイドチェーン・トランスクリプト書き込み器。） */
  transcriptWriter?: SidechainTranscriptRecorder;
  /** Existing sidechain leaf that the first newly recorded message continues. （新たに記録する最初のメッセージが続きとなる、既存サイドチェーンの末端（leaf）。再開時に使う。） */
  resumeLeafUuid?: string;
  /**
   * Parent agent's requestSetId, passed explicitly from ToolUseContext.
   * Used for subagent request grouping without AsyncLocalStorage.
   *
   * 日本語
   * 親エージェントの requestSetId。ToolUseContext から明示的に渡される。
   * AsyncLocalStorage に頼らずにサブエージェントのリクエストをグループ化するために使う。
   * 【補足】AsyncLocalStorage は Node.js の非同期コンテキスト伝播機構（Java の ThreadLocal に近いが、
   * await をまたいで値が引き継がれる）。暗黙伝播は追跡が難しいため、ここでは明示的な引数で渡す。
   */
  parentRequestSetId?: string;
  /** Opaque SDK context inherited from the explicit parent Agent query. （明示的な親 Agent クエリから引き継ぐ、中身を解釈しない SDK コンテキスト。） */
  customContext?: Readonly<Record<string, string>>;
  /**
   * Parent agent's BusinessInfo (read-only), passed explicitly from ToolUseContext.
   * Used for subagent lifecycle inheritance without AsyncLocalStorage.
   *
   * 日本語
   * 親エージェントの BusinessInfo（読み取り専用）。ToolUseContext から明示的に渡される。
   * AsyncLocalStorage を使わずにサブエージェントのライフサイクル情報を引き継ぐために使う。
   */
  parentBusinessInfo?: Readonly<BusinessInfo>;
  /**
   * The subagent's own AgentLoopContext (from buildSubagentRegistries).
   * Used to synchronize toolPermissionContext.mode when the subagent
   * declares a custom permissionMode.
   *
   * 日本語
   * サブエージェント自身の AgentLoopContext（buildSubagentRegistries で作成）。
   * サブエージェントが独自の permissionMode を宣言している場合に、
   * toolPermissionContext.mode を同期させるために使う。
   */
  schedulerContext?: AgentLoopContext;
  /**
   * Live conversation / prompt-cache holder created by buildSubagentRegistries
   * and already wired behind `schedulerContext`'s fork accessors. Seeded here
   * with this invocation's context messages and rendered system prompt.
   *
   * 日本語
   * buildSubagentRegistries が作成し、既に `schedulerContext` の fork 用アクセサの裏側に
   * 結び付けられている、生きた会話 / プロンプトキャッシュの保持オブジェクト。
   * ここで、この呼び出しのコンテキストメッセージと描画済みシステムプロンプトで初期化（seed）される。
   */
  forkContext: SubagentForkContext;
  /** Independent attachment context; created here when a direct caller omits it. （独立した添付（attachment）コンテキスト。直接の呼び出し元が省略した場合はここで作成する。） */
  attachmentCtx?: AttachmentToolUseContext;
  /** Hook coordinator for SubagentStop blocking (allows hooks to prevent exit). （SubagentStop フックでの終了ブロック用フックコーディネーター（フックが終了を阻止できる）。） */
  hookCoordinator?: HookCoordinatorAdapter;
  /** Disable the fresh-agent compression pipeline for short internal runs. （短い内部実行向けに、新規エージェント用の圧縮パイプラインを無効化する。） */
  disableCompression?: boolean;
  /** Whether an agent without explicit reasoning inherits the parent effort. （推論設定を明示していないエージェントが、親の effort（推論強度）を継承するかどうか。） */
  inheritParentReasoning?: boolean;
  /** Product query source attached to model requests from this invocation. （この呼び出しからのモデルリクエストに付与する、プロダクト上のクエリ発生源。） */
  querySource?: string;
}

// 【補足】runSubagent() の戻り値。run-agent.ts 側でこれを使って結果テキスト・使用量・課金情報を集計する。
export interface RunSubagentResult {
  /** All runtime messages yielded during the subagent's query loop. （サブエージェントのクエリループ中に生成された全ランタイムメッセージ。） */
  messages: Message[];
  /** Actual model request IDs emitted by the subagent query loop. （クエリループが実際に発行したモデルリクエスト ID。） */
  modelRequestIds?: string[];
  /** Successful model request snapshots emitted by the query loop. （クエリループが出力した、成功したモデルリクエストのスナップショット。） */
  modelRequests?: ModelRequestCompletedSnapshot[];
  /** Terminal outcome for every logical model request in the query loop. （クエリループ内の各論理モデルリクエストの最終結果。） */
  modelRequestResults?: ModelRequestFinishedSnapshot[];
  /** Server-reported credits consumed by the subagent query loop. （サブエージェントのクエリループが消費した、サーバー報告のクレジット。） */
  credits?: number;
  /** Accumulated token usage across all API calls. （全 API 呼び出しを通じた累積トークン使用量。） */
  totalUsage: NonNullableUsage;
  /** Concatenated text content from all assistant responses. （全アシスタント応答のテキストを連結したもの。） */
  textContent: string;
  /** Terminal status returned by the subagent query loop. （サブエージェントのクエリループが返した終了ステータス。） */
  terminal?: Terminal;
}

// ---------------------------------------------------------------------------
// Permission mode helpers
// パーミッションモード関連のヘルパー
// ---------------------------------------------------------------------------

/**
 * Resolves the effective permission mode for a subagent.
 *
 * Rules:
 * - If the subagent declares no permissionMode, inherit the parent's mode.
 * - The subagent can be MORE permissive than the parent (e.g., parent default,
 *   subagent acceptEdits).
 * - The subagent CANNOT override parent modes that are already zero-popup or
 *   more permissive than default (dontAsk, bypassPermissions, acceptEdits,
 *   auto).
 *
 * 日本語
 * サブエージェントの実効パーミッションモードを決定する。
 *
 * ルール:
 * - サブエージェントが permissionMode を宣言していなければ、親のモードを継承する。
 * - サブエージェントは親より「緩い」モードにできる（例: 親が default、子が acceptEdits）。
 * - 親が既にポップアップなし、または default より緩いモード（dontAsk, bypassPermissions,
 *   acceptEdits, auto）の場合、サブエージェントはそれを上書きできない。
 * 【補足】コード上 bypassPermissions は内部値 'yolo' で表現される
 * （下の NORMALIZED_PERMISSION_MODE_MAP 参照）。
 * 呼び出し元: 同ファイルの runSubagent() 内の permissionContext ゲッター（権限チェックのたびに評価）。
 */
export function resolveEffectiveMode(
  parentMode: PermissionMode,
  subagentMode: PermissionMode | undefined,
): PermissionMode {
  if (subagentMode === undefined) {
    return parentMode;
  }
  // Parent dontAsk / bypassPermissions / acceptEdits / auto cannot be
  // overridden by subagent declarations. dontAsk is a zero-popup contract;
  // bypassPermissions, acceptEdits, and auto are parent-level mode decisions
  // that child declarations must not demote.
  // 親の dontAsk / bypassPermissions / acceptEdits / auto はサブエージェントの宣言で上書きできない。
  // dontAsk は「ポップアップを一切出さない」という契約であり、bypassPermissions・acceptEdits・auto は
  // 親レベルで決めたモードなので、子の宣言で格下げしてはならない。
  if (
    parentMode === 'dontAsk' ||
    parentMode === 'yolo' ||
    parentMode === 'acceptEdits' ||
    parentMode === 'auto'
  ) {
    return parentMode;
  }
  return subagentMode;
}

// ---------------------------------------------------------------------------
// runSubagent
// runSubagent の本体
// ---------------------------------------------------------------------------

/**
 * Runs a subagent with its own execution context.
 *
 * Differences from runForkedAgent():
 * - CompressionPipeline with `target: 'subagent'` (fork has none)
 * - reasoning from definition's effort config, falling back to the parent
 *   session's live effort (fork inherits its parent context separately)
 * - Independent permission mode via ToolPermissionContext (fork inherits parent's)
 * - Tools already assembled from global registry (via buildSubagentRegistries)
 *
 * 日本語
 * 独自の実行コンテキストでサブエージェントを実行する。
 *
 * runForkedAgent() との違い:
 * - `target: 'subagent'` の CompressionPipeline を持つ（fork には無い）
 * - 推論設定は定義の effort 設定から取り、無ければ親セッションの現在の effort にフォールバック
 *   （fork は親コンテキストを別経路で継承する）
 * - ToolPermissionContext による独立したパーミッションモード（fork は親のものを継承）
 * - ツールはグローバルレジストリから組み立て済み（buildSubagentRegistries 経由）
 *
 * 【補足】処理の大まかな流れ:
 * 1. 添付コンテキスト・モデル選択（querySelection）を準備する
 * 2. forkContext を初期化（seed）する
 * 3. パーミッションモードを解決し、schedulerContext.permissionContext を差し替える
 * 4. plan モード要求なら隔離された plan 状態を立てる
 * 5. 圧縮パイプラインを作り、query() を回して結果を collectQueryResults() で集める
 * 6. AsyncLocalStorage のコンテキストで包んで実行し、finally で自動分類器カウンタ等を解放する
 */
export async function runSubagent(
  params: RunSubagentParams,
): Promise<RunSubagentResult> {
  const {
    definition,
    agentId,
    prompt,
    contextMessages,
    systemPrompt,
    model,
    promptId,
    context,
    toolRegistry,
    toolExecutor,
    maxTurns,
    signal,
    onEvent,
    sessionId,
    parentToolUseId,
    transcriptWriter,
    resumeLeafUuid,
    parentRequestSetId,
    customContext,
    parentBusinessInfo,
    attachmentCtx: suppliedAttachmentCtx,
    hookCoordinator,
    forkContext,
    disableCompression = false,
    inheritParentReasoning = true,
    querySource,
  } = params;
  // 【補足】上は分割代入（destructuring）。`attachmentCtx: suppliedAttachmentCtx` は別名で受け取る構文、
  // `disableCompression = false` は値が undefined のときの既定値。

  // Direct Skill/internal-agent callers do not pass through runAgent(). They
  // still need an independent announcement history from their first request.
  // Skill や内部エージェントから直接呼ばれる場合は runAgent() を経由しない。
  // それでも最初のリクエストから独立した告知（announcement）履歴が必要なので、ここで作る。
  const attachmentCtx =
    suppliedAttachmentCtx ??
    createAttachmentContext(
      runWithShellSession(context.config, getCwd),
      agentId,
      { isMainAgent: false, config: context.config },
    );

  // 【補足】モデル選択の組み立て:
  // - parentSelection: 明示指定が無ければ、親の直近リクエストのキャッシュ安全スナップショットから取る。
  // - defaults: 親の推論設定を継承する場合、設定からエージェント用の選択既定値を読む。
  //   既定値があり、キー指定がある（または親と同じモデル）なら互換用の上書きは不要（undefined）、
  //   そうでなければ { key: model } でモデルだけ指定する。
  //   既定値が無い（継承しない、または未登録のエージェント）なら getCompatibilitySelection() で旧来の規則を使う。
  // - querySelection: 呼び出し元から config 指定があれば、互換用設定とマージする。
  const effectiveCustomContext = customContext ?? getCustomContextFromContext();
  const parentSelection =
    params.parentSelection ??
    context.getCacheSafeQuerySnapshot?.()?.modelResolution;
  const defaults = inheritParentReasoning
    ? readAgentSelectionDefaults(context.config, {
        agentId,
        agentType: definition.name,
      })
    : undefined;
  const compatibilitySelection: RequestModelOverride | undefined = defaults
    ? defaults.key !== undefined || parentSelection?.model.key === model
      ? undefined
      : { key: model }
    : getCompatibilitySelection(params, parentSelection);
  const querySelection = params.querySelection
    ? {
        ...compatibilitySelection,
        config: mergeModelConfig(
          compatibilitySelection?.config,
          params.querySelection.config,
        ),
      }
    : compatibilitySelection;

  const messageContext = {
    sessionId,
    parentToolUseId,
  };
  // Seed the fresh agent's own live state. Nested forks read it through the
  // scheduler context's fork accessors, so they inherit their direct caller
  // instead of the root session.
  // 新しいエージェント自身の生きた状態を初期化する。入れ子の fork はスケジューラー
  // コンテキストの fork 用アクセサ経由でこれを読むため、ルートセッションではなく
  // 直接の呼び出し元の状態を引き継ぐ。
  forkContext.seed({
    messages: contextMessages,
    systemPrompt,
  });

  // ── Permission mode ──
  // Store the subagent's frontmatter declaration verbatim. When undeclared,
  // declaredMode stays undefined and resolveEffectiveMode will inherit the
  // live parent mode at execute time (CC-aligned: no default 'acceptEdits'
  // upgrade).
  // ── パーミッションモード ──
  // サブエージェントの frontmatter の宣言をそのまま保持する。未宣言なら declaredMode は
  // undefined のままで、実行時に resolveEffectiveMode が親の現在のモードを継承する
  // （CC（Claude Code）に合わせた挙動: 既定で 'acceptEdits' へ格上げしない）。
  const requestedPlan = isPlanModeRequest(definition.permissionMode);
  const declaredMode = requestedPlan
    ? undefined // plan agents inherit parent mode; plan state handled separately （plan エージェントは親のモードを継承し、plan 状態は別途扱う）
    : parsePermissionMode(definition.permissionMode);

  // Security gate: if the declared mode is bypass but policy disables it,
  // demote the declaration itself to acceptEdits.
  // セキュリティ上の関門: 宣言が bypass（yolo）でも、ポリシーで無効化されているなら
  // 宣言そのものを acceptEdits に格下げする。
  const safeDeclaredMode =
    declaredMode === 'yolo' && context.config.isYoloModeDisabled()
      ? ('acceptEdits' as PermissionMode)
      : declaredMode;

  if (safeDeclaredMode !== declaredMode) {
    runLogger.warn(
      `[runSubagent] '${definition.name}' (${agentId}) requested bypass mode but it is disabled by policy. Declaring acceptEdits instead.`,
    );
  }

  // The subagent shares the parent permission object and states its own
  // divergence as an override supplier. It has to be a supplier rather than a
  // value: a declared mode only takes effect while the parent sits in a mode
  // the declaration may override, so the resolution has to happen against the
  // parent mode as it is at the moment of the call, not as it was when the
  // subagent started.
  // サブエージェントは親のパーミッションオブジェクトを共有し、自分の差分を「上書きを供給する関数」
  // として表明する。値ではなく関数でなければならない: 宣言したモードは、親がその宣言で
  // 上書き可能なモードにいる間だけ有効なので、解決はサブエージェント開始時点ではなく
  // 呼び出しの瞬間の親モードに対して行う必要がある。
  const schedulerContext = params.schedulerContext;
  if (schedulerContext?.permission) {
    const parentPermission = schedulerContext.permission;
    // Merged onto whatever context the caller already carries. A fork pins its
    // own mode and rules, and assigning over it would hand the nested agent the
    // session's wider rules and the ability to prompt.
    // 呼び出し元が既に持っているコンテキストにマージする。fork は自分専用のモードとルールを
    // 固定しているため、上書き代入するとネストしたエージェントにセッションのより広いルールと
    // ユーザーへの確認（プロンプト）能力を渡してしまう。
    // 【補足】schedulerContext は型上 readonly なので、型アサーション `as {...}` で一時的に
    // 書き込み可能な型として扱って permissionContext を差し替えている。
    const previousContext = schedulerContext.permissionContext;
    (
      schedulerContext as {
        permissionContext?: () => PermissionContext | undefined;
      }
    ).permissionContext = () => {
      const inherited = previousContext?.() ?? {};
      // An inherited context that already pins a mode is a confined fork: keep
      // it whole.
      // 継承したコンテキストが既にモードを固定しているなら、それは制限付きの fork なので、そのまま保つ。
      if (inherited.mode !== undefined) {
        return {
          ...inherited,
          messages: forkContext.getConversationMessages(),
        };
      }
      // No declaration: leave the mode out entirely, so the check resolves
      // against the live session mode and a later mode switch reaches a pending
      // prompt instead of stranding it.
      // 宣言なし: モードを丸ごと省く。こうすると権限チェックはセッションの現在のモードで解決され、
      // 後からモードを切り替えたときも保留中の確認プロンプトに反映され、宙に浮かない。
      if (safeDeclaredMode === undefined) {
        return {
          ...inherited,
          messages: forkContext.getConversationMessages(),
        };
      }
      // Declared mode: the effective mode still depends on the parent's *live*
      // mode (a parent in dontAsk/yolo/acceptEdits/auto always wins), so expose
      // a getter. The session's mode field is re-read on every recheck, so a
      // parent switch reaches a pending prompt instead of stranding it.
      // 宣言あり: 実効モードは依然として親の「現在の」モードに依存する（親が dontAsk/yolo/
      // acceptEdits/auto なら常に親が優先）ので、ゲッターとして公開する。セッションのモードは
      // 再チェックのたびに読み直されるため、親の切り替えが保留中のプロンプトにも届く。
      // 【補足】`get mode()` はアクセサプロパティ（getter）。参照されるたびに関数が実行される。
      return {
        ...inherited,
        messages: forkContext.getConversationMessages(),
        get mode(): PermissionMode {
          return resolveEffectiveMode(
            parentPermission.getPermissionMode(),
            safeDeclaredMode,
          );
        },
      };
    };
  }

  // Plan state isolation: plan-mode subagents hold planModeActive on their
  // own AgentLoopContext (not the global PlanStateManager) to avoid polluting
  // the parent's plan state. The subagent's bound ExitPlanMode tool gates on
  // this flag and clears it to leave plan mode (see agent-setup.ts).
  // plan 状態の隔離: plan モードのサブエージェントは planModeActive を（グローバルな
  // PlanStateManager ではなく）自分の AgentLoopContext に持ち、親の plan 状態を汚さない。
  // サブエージェントに結び付けられた ExitPlanMode ツールがこのフラグで動作を制御し、
  // plan モードを抜けるときにクリアする（agent-setup.ts 参照）。
  if (requestedPlan) {
    runLogger.log(
      `[runSubagent] '${definition.name}' (${agentId}) declares 'permissionMode: plan'. Running with isolated plan state.`,
    );
    if (params.schedulerContext) {
      params.schedulerContext.planModeActive = true;
    }
  }

  // ── Compression ──
  // ── 会話圧縮 ──
  // 【補足】コンテキストウィンドウ溢れを防ぐため、長くなった会話を要約・圧縮するパイプライン。
  const compressionPipeline = disableCompression
    ? undefined
    : new CompressionPipeline({
        target: 'subagent',
        sessionScopeId: promptId,
        agentId,
        modelProviderManager: context.config.getModelProviderManager(),
      });
  // The writer keys parentCursorByScope on (isSidechain, agentId) but only
  // hydrates the main scope from disk, so a resumed agent must be told which
  // leaf to extend or it silently re-roots its transcript. If sidechain cursors
  // ever hydrate lazily, this hint and resumeLeafUuid can both go away.
  // 書き込み器は parentCursorByScope を (isSidechain, agentId) をキーに管理するが、ディスクから
  // 復元（hydrate）するのはメインスコープだけなので、再開したエージェントにはどの末端（leaf）を
  // 伸ばすかを教える必要がある。さもないとトランスクリプトの根が黙って付け替わってしまう。
  // もしサイドチェーンのカーソルが遅延復元されるようになれば、このヒントも resumeLeafUuid も不要になる。
  // 【補足】lastRecordedUuid は記録のたびに更新され、メッセージを親子リンク（UUID チェーン）で繋ぐ。
  let lastRecordedUuid: string | null = resumeLeafUuid ?? null;

  // ── 上下文继承 ──
  // parentRequestSetId / parentBusinessInfo 由上层（runAgent）通过显式参数传入，
  // 避免在此处依赖 AsyncLocalStorage 读取。
  // ── コンテキストの継承 ──
  // parentRequestSetId / parentBusinessInfo は上位層（runAgent）から明示的な引数として渡され、
  // ここで AsyncLocalStorage から読み取ることへの依存を避けている。

  const runCore = async (): Promise<RunSubagentResult> => {
    // No try/finally needed — each subagent has its own schedulerContext
    // (created by buildSubagentRegistries). No shared state to restore.
    // try/finally は不要: 各サブエージェントは専用の schedulerContext（buildSubagentRegistries で作成）
    // を持つので、復元すべき共有状態が無い。
    // 【補足】runCore は実際に query() を実行する内側の関数。下で AsyncLocalStorage の run() で包んでから呼ぶ。
    const modelRequestIds = new Set<string>();
    const modelRequests: ModelRequestCompletedSnapshot[] = [];
    const modelRequestResults: ModelRequestFinishedSnapshot[] = [];
    const subagentToolRegistry = params.schedulerContext?.toolRegistry;
    const agentRegistry = subagentToolRegistry
      ? context.config.getAgentRegistry?.()
      : undefined;
    const agentAttachmentExternalContext:
      | AttachmentExternalContext
      | undefined =
      subagentToolRegistry && agentRegistry
        ? {
            effectiveModel: model,
            toolRegistry: subagentToolRegistry,
            agentRegistry,
          }
        : undefined;
    // 【補足】利用可能なサブエージェント一覧の差分（agent listing delta）を最初の入力に添付する。
    // 子自身がさらに Agent ツールを使える場合に、どのエージェント種別を呼べるかをモデルに知らせるため【推測】。
    const initialInputAttachments = agentAttachmentExternalContext
      ? getAgentListingDeltaAttachments(
          attachmentCtx,
          agentAttachmentExternalContext,
        ).map((attachment) => createAttachmentMessage(attachment))
      : undefined;
    // 【補足】コンテキストメッセージ中の過去のファイル読み込み結果から、ファイル読み込み状態を復元する
    // （Edit 前に Read 済みかの判定や重複読み込み回避に使われる【推測】）。
    const { fileReadState } = attachmentCtx;
    restoreToolFileReadState(
      fileReadState,
      contextMessages ?? [],
      attachmentCtx.cwd,
    );
    // 【補足】query() は非同期ジェネレーター（AsyncGenerator）を返す。LLM 呼び出し→ツール実行→
    // 再度 LLM 呼び出し…というエージェントループを、イベントを yield しながら進める。
    // isSubagent: true / userMessage.isDelegatedTask でサブエージェントとしての振る舞いを指定する。
    const generator = query({
      querySelection,
      parentSelection,
      turnHookFactories: context.config.turnHookFactories,
      fileReadState,
      prompt,
      userMessage: { isDelegatedTask: true },
      messages: contextMessages,
      sessionId,
      isSubagent: true,
      agentId,
      agentType: definition.name,
      omitGitStatus: definition.omitGitStatus,
      parentRequestSetId,
      parentBusinessInfo,
      customContext: effectiveCustomContext,
      promptId,
      systemPrompt,
      maxTurns,
      signal,
      toolRegistry,
      toolExecutor,
      agentContext: params.schedulerContext ?? context,
      initialInputAttachments,
      attachmentToolRegistry: subagentToolRegistry,
      compressionPipeline,
      config: context.config,
      eventBus: context.config.queryEventRuntime,
      attachmentCtx,
      hookCoordinator,
      onModelRequestCompleted: (completion) => {
        modelRequests.push(completion);
      },
      onModelRequestFinished: (result) => {
        modelRequestIds.add(result.requestId);
        modelRequestResults.push(result);
      },
      onCacheSafeSnapshot: forkContext.setCacheSafeSnapshot,
      isWorkflowAgent: isWorkflowAgentFromSchedulerContext(
        params.schedulerContext,
      ),
      querySource,
    });

    // 【補足】collectQueryResults() がジェネレーターを最後まで回し、引数は順に:
    //   onEvent: 各イベントをセッション情報付きで呼び出し元へ転送（UI/SDK 用）
    //   onMessage: 永続メッセージごとに forkContext へ追加し、サイドチェーン・トランスクリプトへ記録
    //   mapMessage: 収集するメッセージに親子関係（sessionId / parent_tool_use_id）を刻印
    const { messages, totalUsage, textContent, terminal } =
      await collectQueryResults(
        generator,
        onEvent
          ? (event) =>
              onEvent(attachSubagentQueryEventContext(event, messageContext))
          : undefined,
        async (message) => {
          forkContext.appendMessage(message);
          if (!transcriptWriter) {
            return;
          }
          lastRecordedUuid = await transcriptWriter.recordSidechainMessages(
            [message],
            agentId,
            lastRecordedUuid,
          );
        },
        (message) => attachSubagentMessageContext(message, messageContext),
      );

    // 【補足】モデルリクエストのスナップショットと累積使用量からクレジット（課金量）を算出する。
    const credits = getForkCompletionBilling({
      modelRequests,
      totalUsage,
    }).credits;

    return {
      messages,
      modelRequestIds: Array.from(modelRequestIds),
      modelRequests,
      modelRequestResults,
      credits,
      totalUsage,
      textContent,
      terminal,
    };
  }; // end runCore （runCore の終わり）

  // AsyncLocalStorage 包裹作为额外保障：即使上述显式传参已解决核心问题，
  // 仍用 run() 包裹以确保 queryBody 内部下游代码的 context 一致性。
  // AsyncLocalStorage での包み込みは追加の保険: 上の明示的な引数渡しで核心の問題は解決済みだが、
  // それでも run() で包み、queryBody 内部の下流コードでコンテキストの一貫性を保証する。
  // 【補足】関数を順に包むデコレーターパターン。最終的に
  // customContextContext.run(businessInfoContext.run(requestSetIdContext.run(runCore))) の入れ子になる。
  let wrappedRunCore = runCore;
  if (parentRequestSetId) {
    const prev = wrappedRunCore;
    wrappedRunCore = () => requestSetIdContext.run(parentRequestSetId, prev);
  }
  if (parentBusinessInfo) {
    const prev = wrappedRunCore;
    wrappedRunCore = () => businessInfoContext.run(parentBusinessInfo, prev);
  }
  if (effectiveCustomContext) {
    const snapshot = snapshotCustomContext(effectiveCustomContext);
    const prev = wrappedRunCore;
    wrappedRunCore = () => customContextContext.run(snapshot, prev);
  }

  // Auto-mode denial counters are per execution: drop any stale bucket for
  // this agent id so a reused id starts fresh, then drop the bucket again
  // when the execution ends (success, failure or abort alike) so finished
  // subagents neither leak counters nor influence later executions. The
  // buckets live on the session's own AutoClassifier, so a subagent of one
  // session can never spend another session's breaker budget.
  // auto モードの拒否カウンタは実行単位: 再利用された agent id がまっさらな状態から始まるよう、
  // このエージェント id の古いバケットを先に破棄し、実行終了時（成功・失敗・中断いずれでも）にも
  // もう一度破棄して、終わったサブエージェントがカウンタを漏らしたり後の実行に影響したりしないようにする。
  // バケットはセッション自身の AutoClassifier 上にあるため、あるセッションのサブエージェントが
  // 別セッションのブレーカー予算を消費することはない。
  // 【補足】`!`（non-null assertion）は「null/undefined ではない」とコンパイラに断言する演算子。
  // finally では呼び出したスキルの記録もエージェント単位でクリアする。
  const permission = context.config.permission!;
  permission.releaseAutoClassifier(agentId);
  try {
    return await wrappedRunCore();
  } finally {
    permission.releaseAutoClassifier(agentId);
    context.config
      .getSkillManager?.()
      ?.clearInvokedSkillsForAgent?.(agentId);
  }
}

// 【補足】ワークフロー実行用エージェント（internalExecutionOwner.kind === 'workflow-agent'）かを判定する。
function isWorkflowAgentFromSchedulerContext(
  context: AgentLoopContext | undefined,
): boolean {
  return context?.internalExecutionOwner?.kind === 'workflow-agent';
}

// ---------------------------------------------------------------------------
// Helpers
// ヘルパー関数
// ---------------------------------------------------------------------------

/**
 * Lookup from a normalized permissionMode key → canonical PermissionMode.
 *
 * Keys are the lowercase, separator-stripped form (see
 * normalizePermissionModeKey) so that camelCase and snake_case spellings of the
 * same mode are equivalent — mirroring the `--permission-mode` CLI flag (e.g.
 * `bypass_permissions` ≡ `bypassPermissions`, and `yolo` is the canonical value).
 * `plan` is absent because it is not applied as a per-tool permission mode — it
 * is handled separately as isolated plan state (see isPlanModeRequest /
 * runSubagent).
 *
 * 日本語
 * 正規化した permissionMode キー → 正式な PermissionMode への対応表。
 *
 * キーは小文字化して区切り文字を除いた形（normalizePermissionModeKey 参照）なので、同じモードの
 * camelCase 表記と snake_case 表記が等価になる。これは `--permission-mode` CLI フラグと同じ扱い
 * （例: `bypass_permissions` ≡ `bypassPermissions`、正式値は `yolo`）。
 * `plan` が無いのは、ツールごとのパーミッションモードとしては適用せず、隔離された plan 状態として
 * 別に扱うため（isPlanModeRequest / runSubagent 参照）。
 * 【補足】Record<string, PermissionMode> は「文字列キー → 値」のマップ型（Java の Map<String, PermissionMode> 相当の
 * プレーンオブジェクト）。
 */
const NORMALIZED_PERMISSION_MODE_MAP: Record<string, PermissionMode> = {
  default: 'default',
  acceptedits: 'acceptEdits',
  bypasspermissions: 'yolo',
  yolo: 'yolo',
  dontask: 'dontAsk',
  auto: 'auto',
};

/**
 * Normalizes a raw permissionMode string to its lookup key: lowercase with all
 * non-alphanumeric characters stripped. This makes camelCase, snake_case,
 * kebab-case, and case variants of the same mode equivalent.
 *
 * 日本語
 * 生の permissionMode 文字列を検索キーに正規化する: 小文字化し、英数字以外を全て除去する。
 * これにより同じモードの camelCase・snake_case・kebab-case・大文字小文字違いが等価になる。
 * 例: 'Accept-Edits' → 'acceptedits'
 */
function normalizePermissionModeKey(mode: string): string {
  return mode.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Returns true if the raw frontmatter permissionMode string requests plan
 * mode. Plan is not a per-tool PermissionMode value — it is an isolated work
 * state for the subagent, held as planModeActive on its AgentLoopContext and
 * gated/cleared by the subagent's bound ExitPlanMode tool (see runSubagent /
 * agent-setup.ts).
 *
 * 日本語
 * frontmatter の生の permissionMode 文字列が plan モードを要求していれば true を返す。
 * plan はツールごとの PermissionMode 値ではなく、サブエージェント用の隔離された作業状態であり、
 * AgentLoopContext の planModeActive として保持され、サブエージェントに結び付けた
 * ExitPlanMode ツールで制御・解除される（runSubagent / agent-setup.ts 参照）。
 */
function isPlanModeRequest(mode: string | undefined): boolean {
  if (!mode) return false;
  return normalizePermissionModeKey(mode) === 'plan';
}

/**
 * Parses a string permission mode into PermissionMode.
 * Accepts camelCase / snake_case / case variants of the canonical modes.
 * Returns undefined if the string is not a valid mode.
 *
 * 日本語
 * 文字列のパーミッションモードを PermissionMode に変換する。
 * 正式なモードの camelCase / snake_case / 大文字小文字違いを受け付ける。
 * 有効なモードでなければ undefined を返す。
 */
function parsePermissionMode(
  mode: string | undefined,
): PermissionMode | undefined {
  if (!mode) return undefined;
  return (
    NORMALIZED_PERMISSION_MODE_MAP[normalizePermissionModeKey(mode)] ??
    undefined
  );
}

/** 未登记、临时定义及特殊继承入口保留原选模参数，本轮不改变其规则。 （未登録・一時的な定義、および特殊な継承経路の入口では、元のモデル選択パラメータを維持し、今回はその規則を変えない。） */
// 【補足】旧来互換のモデル選択を組み立てる。戻り値は RequestModelOverride 相当（key=モデル、config=生成設定）。
// - inheritsSelection: 親と同じモデルで、推論継承が有効で、思考予算（thinkingBudget）だけの宣言でない場合 true。
//   このときモデルキーは指定せず、上書きすべき設定があれば config だけを返す（無ければ undefined）。
// - それ以外: { key: model, config } でモデルを明示し、effort は定義→親の選択→親モデルの既定設定の順に探す。
function getCompatibilitySelection(
  {
    definition,
    model,
    context,
    inheritParentReasoning = true,
  }: RunSubagentParams,
  parentSelection: ModelSelection | undefined,
) {
  const resolvedReasoning = definition[RESOLVED_AGENT_REASONING];
  const preferenceModel = parentSelection?.model;
  const generation = generationOverridesFromDefinition(definition);
  // 关闭继承或仅声明预算的入口保留旧覆盖形式，避免 SDK 换模型时额外带上父 effort。
  // 継承を無効にした入口や、予算（budget）だけを宣言した入口では旧来の上書き形式を維持し、
  // SDK がモデルを切り替えたときに親の effort が余計に付いてこないようにする。
  const inheritsSelection =
    parentSelection !== undefined &&
    model === parentSelection.model.key &&
    inheritParentReasoning &&
    (resolvedReasoning?.thinkingBudget === undefined ||
      resolvedReasoning.reasoningEffort !== undefined);
  const selectionConfig = modelConfigFromGeneration(
    generation,
    resolvedReasoning?.reasoningEffort ??
      (!inheritsSelection &&
      inheritParentReasoning &&
      resolvedReasoning?.thinkingBudget === undefined
        ? (parentSelection?.config.reasoning?.effort ??
          (preferenceModel
            ? context.config
                .getModelProviderManager()
                .getModelConfig(preferenceModel)?.reasoning?.effort
            : undefined))
        : undefined),
  );
  return inheritsSelection
    ? generation || resolvedReasoning?.reasoningEffort !== undefined
      ? { config: selectionConfig }
      : undefined
    : { key: model, config: selectionConfig };
}
