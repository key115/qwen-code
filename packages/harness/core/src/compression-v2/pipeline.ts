/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話履歴の圧縮（コンテキスト圧縮 / compaction）パイプラインの入口クラス CompressionPipeline。
// メインエージェントとサブエージェントで共通に使われる（compression-v2/AGENTS.md の Runtime flow 参照）。
// 主な生成元: packages/harness/cli/src/thread-manager/thread-session/threadSession.ts、
// packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts、packages/harness/core/src/agents/run-subagent.ts。
// compress() の呼び出し元: event-bus/llm/request-preparation.ts（自動）、reactive-compact.ts（リアクティブ）、/compact コマンド（手動）など。
// 処理の流れ: 境界検出（boundary.ts）→ ツール結果の文字数予算（tool-result-budget.ts）→ トークン数の再計算 →
// 要約ステージ（auto-compact.ts → fork-compact.ts）→ クリーンアップ（cleanup.ts）→ 状態保存（state-store.ts）→
// PostCompact / SessionStart(compact) フック。圧縮後の履歴の永続化や添付の復元はホスト側（apply-post-compact.ts 等）が行う。
import type { ModelPolicyLabels } from '../core/model-policy.js';
import type { ModelProviderManager } from '../provider/impl/modelProviderManager.js';
import type { ModelSelection } from '../provider/model/modelSelection.js';
import type { ModelStreamTool } from '../provider/modelStreamRequest.js';

import { createAttachmentMessage } from '../attachments/factory.js';
import {
  HookOutputAttachment,
  HookSuccessAttachment,
} from '../attachments/types.js';
import type { Config } from '../config/config.js';
import { CompressionStatus } from '../core/turn-events.js';
import {
  HookEventName,
  PreCompactTrigger,
  SessionStartSource,
} from '../hooks/types.js';
import type { SystemPrompt } from '../prompts/types.js';
import type { NormalizeMessagesForAPIOptions } from '../protocol/provider/request-converter.js';
import { addAnthropicUsage } from '../protocol/provider/usage-converter.js';
import type { SessionStateStore } from '../services/session-state-store.js';
import { loadLatestSessionUsage } from '../services/session-state-usage.js';
import { getSubagentTranscriptPath } from '../services/subagent-transcript.js';
import { isCancellationError } from '../utils/errors.js';
import {
  CoreEvent,
  coreEvents,
  type CompressionTrigger,
  type CompressionUsagePayload,
} from '../utils/events.js';
import {
  countRequestTokens,
  type RequestTokenCount,
} from '../utils/request-token-count.js';
import { runLogger } from '../utils/runLogger.js';
import { createNoopResult, runAutoCompactStage } from './auto-compact.js';
import { findCompressionBoundary } from './boundary.js';
import { runCompressionCleanup } from './cleanup.js';
import { ensureCompactModelSelected } from './compact-model.js';
import { runPartialForkCompact } from './fork-compact.js';
import type { Message } from './message-types.js';
import { getRole } from './message-types.js';
import {
  compressionV2StateStore,
  type CompressionStateStore,
} from './state-store.js';
import { applyToolResultBudget } from './tool-result-budget.js';
import {
  createAutoCompactTrackingState,
  toPreCompactTrigger,
  type AutoCompactTrackingState,
  type CompressionPipelineInput,
  type CompressionPipelineResult,
  type CompressionPipelineTarget,
  type CompressionStageContext,
  type PartialCompactOptions,
} from './types.js';

// ---------------------------------------------------------------------------
// Helper: inject SessionStart hook outputs into post-compact history
// ヘルパー: SessionStart フックの出力を圧縮後の履歴に注入する
// 【補足】additionalContext は hook_output 添付、モデル向け stdout は hook_success 添付として history の末尾に追加する（破壊的変更）。
// これによりユーザー定義のコンテキストが圧縮で失われず、次のリクエストでモデルに届く。
// ---------------------------------------------------------------------------
function injectSessionStartHookOutputs(
  sessionStartResult:
    | {
        getAdditionalContext(): string | undefined;
        getStdoutForModel(e: HookEventName): string | undefined;
      }
    | undefined,
  history: Message[],
): void {
  const ctx = sessionStartResult?.getAdditionalContext();
  if (ctx) {
    const hookAtt: HookOutputAttachment = new HookOutputAttachment({
      type: 'hook_output',
      hookEventName: HookEventName.SessionStart,
      output: ctx,
    });
    history.push(createAttachmentMessage(hookAtt));
  }
  const stdout = sessionStartResult?.getStdoutForModel(
    HookEventName.SessionStart,
  );
  if (stdout) {
    const stdoutAtt: HookSuccessAttachment = new HookSuccessAttachment({
      type: 'hook_success',
      content: stdout,
      hookName: '',
      toolUseID: '',
      hookEvent: HookEventName.SessionStart,
    });
    history.push(createAttachmentMessage(stdoutAtt));
  }
}

// 【補足】パイプライン生成時に固定される設定。target は 'main'（メインエージェント）かサブエージェントか、
// sessionScopeId は状態ファイルやログのスコープ（サブエージェントでは実セッション ID と異なりうる）。
interface CompressionPipelineOptions {
  modelProviderManager: ModelProviderManager;
  target: CompressionPipelineTarget;
  sessionScopeId?: string;
  agentId?: string;
}

/** Human-readable reason a compaction did not complete, for progress events. （進捗イベント用の、圧縮が完了しなかった人間可読な理由。） */
function getCompressionFailureReason(
  info: CompressionPipelineResult['info'],
): string {
  if (info.failureReason) {
    return info.failureReason;
  }

  switch (info.compressionStatus) {
    case CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT:
      return 'inflated_token_count';
    case CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR:
      return 'token_count_error';
    case CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY:
      return 'empty_summary';
    case CompressionStatus.COMPRESSION_FAILED_PRECOMPACT_BLOCKED:
      return 'precompact_blocked';
    case CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST:
      return 'model_request_failed';
    default:
      return 'unknown_compression_failure';
  }
}

// 【補足】圧縮にかかった時間を境界マーカーの compactMetadata.durationMs に記録する（境界があれば）。
function stampBoundaryDuration(
  result: CompressionPipelineResult,
  durationMs: number,
): void {
  const boundary = result.newHistory?.[0];
  if (
    boundary?.type === 'system' &&
    boundary.subtype === 'compact_boundary' &&
    boundary.compactMetadata
  ) {
    boundary.compactMetadata.durationMs = durationMs;
  }
}

/**
 * Options for CompressionPipeline.compress().
 * （CompressionPipeline.compress() のオプション。）
 */
export interface CompressOptions {
  modelResolution: ModelSelection;
  policyLabels?: ModelPolicyLabels;
  resolveCompactSelection?: CompressionPipelineInput['resolveCompactSelection'];
  promptId: string;
  force: boolean;
  /**
   * Root conversation session ID used by forked model requests. This is
   * intentionally separate from `sessionScopeId`, which may identify a
   * subagent compression scope rather than a real session.
   *
   * 日本語
   * フォークしたモデルリクエストが使う、ルート会話のセッション ID。これは意図的に `sessionScopeId` と分けている。
   * `sessionScopeId` は実際のセッションではなく、サブエージェントの圧縮スコープを指すことがあるため。
   */
  rootSessionId?: string;
  config: Config;
  systemPrompt?: SystemPrompt;
  tools?: readonly ModelStreamTool[];
  abortSignal?: AbortSignal;
  /** See {@link CompressionPipelineInput.customInstructions}. （詳細は CompressionPipelineInput.customInstructions を参照。/compact <text> の追加指示。） */
  customInstructions?: string;
  /** Opaque SDK context inherited by compact model requests for this query. （このクエリの圧縮用モデルリクエストに引き継がれる、中身を解釈しない SDK コンテキスト。） */
  customContext?: Readonly<Record<string, string>>;
  /** See {@link CompressionPipelineInput.parentRequestSetId}. （CompressionPipelineInput.parentRequestSetId を参照。） */
  parentRequestSetId?: string;
  /** See {@link CompressionPipelineInput.parentBusinessInfo}. （CompressionPipelineInput.parentBusinessInfo を参照。） */
  // 【補足】`import('...').BusinessInfo` はインライン import 型（型位置でだけ使えるモジュール参照。実行時の import は発生しない）。
  parentBusinessInfo?: Readonly<
    import('../qoder/business-info.js').BusinessInfo
  >;
  /** Projection used by the parent request whose size drives compaction. （圧縮判断の基になるサイズを持つ親リクエストで使われた、API 送信形式への変換（projection）オプション。） */
  projectionOptions?: NormalizeMessagesForAPIOptions;
  /** Count of the exact parent request, before any history replacement. （履歴の置換が行われる前の、親リクエストそのもののトークン数。） */
  requestTokenCount?: RequestTokenCount;
  /** Private response usage for resumed/redacted transcripts. （resume した／秘匿化されたトランスクリプト用の、非公開の応答 usage を保持するストア。） */
  sessionStateStore?: SessionStateStore;
  /**
   * How the compaction was initiated.  Defaults to 'auto' when omitted.
   * Pass 'manual' for user-triggered `/compact` calls and 'reactive' for
   * compactions triggered by an API prompt-too-long error.
   *
   * 日本語
   * 圧縮がどのように開始されたか。省略時は 'auto'。ユーザーが起動した `/compact` では 'manual' を、
   * API の prompt-too-long エラーで起動された圧縮では 'reactive' を渡す。
   * 【注意: 実装との差異】実装は `trigger ?? (force ? 'manual' : 'auto')` なので、省略時でも force: true なら 'manual' になる。
   */
  trigger?: CompressionTrigger;
  /** Query-scoped breaker state. Omitted by manual/out-of-loop callers. （クエリ単位のサーキットブレーカー状態。手動やループ外の呼び出し側は省略する（その場合は新規状態を作る）。） */
  autoCompactTracking?: AutoCompactTrackingState;
  /**
   * When set, runs a partial compaction instead of a full one.
   * Only the slice specified by `partialOptions` is summarized; the rest of
   * the working history is kept verbatim.  Forces `force: true` semantics
   * (threshold is ignored). Uses the fork-compact path.
   *
   * 日本語
   * 指定すると、完全な圧縮の代わりに部分圧縮を行う。`partialOptions` で指定したスライスだけを要約し、
   * 作業履歴の残りは原文のまま保持する。`force: true` の意味を強制する（しきい値は無視）。fork-compact の経路を使う。
   */
  partialOptions?: PartialCompactOptions;
  /**
   * Pending user turn that the agent loop is about to send but has NOT
   * appended to the compressible history. The ordered bundle includes the
   * user message and its input attachments. It is included ONLY in the
   * threshold token-count estimate — it is NOT added to `compressible` and
   * never reaches the fork-compact summarizer or post-compact history.
   *
   * 日本語
   * エージェントループがこれから送ろうとしているが、まだ圧縮対象の履歴には追加していない保留中のユーザーターン。
   * 順序付きのまとまりで、ユーザーメッセージとその入力添付を含む。これはしきい値用のトークン数推定にのみ含まれ、
   * `compressible` には追加されず、fork-compact の要約処理や圧縮後の履歴に届くことはない。
   */
  pendingTurnForThreshold?: readonly Message[];
  /**
   * Exact ephemeral runtime messages prepended to the parent provider request,
   * such as frozen startup memory. The same prefix is used for threshold
   * accounting and cache-aligned fork projection, while remaining outside the
   * history that is summarized or persisted.
   *
   * 日本語
   * 親プロバイダーリクエストの先頭に付けられる、一時的な実行時メッセージそのもの（起動時に固定されたメモリなど）。
   * 同じプレフィックスをしきい値の計算とキャッシュ整合のためのフォーク用変換に使うが、
   * 要約・永続化される履歴の外側に置かれたままとなる。
   */
  requestPrefixMessages?: readonly Message[];
}

// 【補足】2 つの履歴が要素の参照レベルで同一か（===）を判定する。tool-result-budget が何も置換しなければ
// 同じオブジェクトが返るので、これで「予算処理で履歴が変わったか」を安価に判定できる。
function historiesMatch(
  left: readonly Message[],
  right: readonly Message[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }

  return left.every((message, index) => message === right[index]);
}

// 【補足】stateStore はコンストラクタ引数の既定値でシングルトンを使い、テストでは差し替えられる（簡易な依存性注入）。
// `private readonly options` のようにコンストラクタ引数にアクセス修飾子を付けると、自動でフィールドが宣言・代入される
// （TypeScript のパラメータプロパティ。Java では明示的なフィールド宣言と代入が必要）。
export class CompressionPipeline {
  private readonly stateStore: CompressionStateStore;
  constructor(
    private readonly options: CompressionPipelineOptions,
    stateStore: CompressionStateStore = compressionV2StateStore,
  ) {
    this.stateStore = stateStore;
  }

  /**
   * Run the multi-stage compression pipeline on the given message history.
   *
   * Accepts the full runtime `Message[]` (the discriminated union from
   * `protocol/transcript/message.ts`).  Only `user` and `assistant` messages
   * participate in compression; other variants are filtered out at entry.
   *
   * Stages (in order):
   *   1. Boundary detection — locate compact_boundary marker
   *   2. Tool-result budget — enforce per-message character budget on tool responses
   *   3. Auto-compact — threshold checks and fork summarization
   *   4. Cleanup — failure tracking and state persistence
   *   5. Successful compaction — PostCompact and SessionStart hooks
   *
   * 日本語
   * 与えられたメッセージ履歴に、多段階の圧縮パイプラインを実行する。
   *
   * 実行時の `Message[]` 全体（`protocol/transcript/message.ts` の判別共用体）を受け取る。
   * 圧縮に参加するのは `user` と `assistant` メッセージだけで、その他の種別は入口で除外される。
   *
   * ステージ（順に）:
   *   1. 境界検出 — compact_boundary マーカーを探す
   *   2. ツール結果の予算 — ツール応答にメッセージ単位の文字数予算を適用する
   *   3. 自動圧縮 — しきい値チェックとフォーク要約
   *   4. クリーンアップ — 失敗の追跡と状態の永続化
   *   5. 圧縮成功時 — PostCompact と SessionStart フック
   * 【注意: 実装との差異】boundary.ts の filterCompressible は attachment メッセージも残すので、
   * 実際には user / assistant / attachment が圧縮対象になる。
   * 【補足】compress() は usage（課金・トークン使用量）の集計と、所要時間の記録・キャンセル時の進捗イベント送信を担う外殻で、
   * 本体は compressImpl()。圧縮成功時は usage を境界マーカーに埋め込み、それ以外は CompressionUsage イベントとして送る。
   */
  async compress(
    history: readonly Message[],
    inputOptions: CompressOptions,
  ): Promise<CompressionPipelineResult> {
    const compressionTrigger: CompressionTrigger =
      inputOptions.trigger ?? (inputOptions.force ? 'manual' : 'auto');
    const compressionStartedAt = Date.now();
    const options = { ...inputOptions };

    return (async () => {
      let result: CompressionPipelineResult;
      let compactUsage: CompressionUsagePayload | undefined;
      // 【補足】要約リクエスト（PTL 再試行などで複数回になりうる）の usage を合算するコールバック。
      // modelRequestIds は Set で重複排除し、credits はどちらかに値があれば合計する。
      const recordUsage = (next: CompressionUsagePayload) => {
        if (!compactUsage) {
          compactUsage = next;
          return;
        }
        const credits = compactUsage.usage.credits;
        const nextCredits = next.usage.credits;
        compactUsage = {
          ...compactUsage,
          modelRequestIds: [
            ...new Set([
              ...compactUsage.modelRequestIds,
              ...next.modelRequestIds,
            ]),
          ],
          usage: {
            ...addAnthropicUsage(compactUsage.usage, next.usage),
            ...(credits !== undefined || nextCredits !== undefined
              ? { credits: (credits ?? 0) + (nextCredits ?? 0) }
              : {}),
          },
        };
      };
      try {
        result = await this.compressImpl(history, options, recordUsage);
      } catch (error) {
        if (compactUsage) {
          coreEvents.emit(CoreEvent.CompressionUsage, compactUsage);
        }
        if (isCancellationError(error, options.abortSignal)) {
          coreEvents.emitCompressionProgress({
            stage: 'failed',
            trigger: compressionTrigger,
            sessionId: options.rootSessionId ?? options.config.getSessionId(),
            sessionScopeId:
              this.options.sessionScopeId ??
              options.rootSessionId ??
              options.config.getSessionId(),
            target: this.options.target,
            agentId: this.options.agentId,
            failureReason: 'cancelled',
          });
        }
        throw error;
      }
      stampBoundaryDuration(result, Date.now() - compressionStartedAt);
      if (compactUsage) {
        const boundary = result.newHistory?.[0];
        if (
          result.info.compressionStatus === CompressionStatus.COMPRESSED &&
          boundary?.type === 'system' &&
          boundary.subtype === 'compact_boundary'
        ) {
          boundary.compactUsage = compactUsage.usage;
          boundary.modelRequestIds = compactUsage.modelRequestIds;
          boundary.agentId = compactUsage.agentId;
        } else {
          coreEvents.emit(CoreEvent.CompressionUsage, compactUsage);
        }
      }

      return result;
    })();
  }

  private async compressImpl(
    history: readonly Message[],
    options: CompressOptions,
    onCompactUsage: NonNullable<CompressionPipelineInput['onCompactUsage']>,
  ): Promise<CompressionPipelineResult> {
    const { promptId, force, config, systemPrompt, tools, abortSignal } =
      options;

    const compressionTrigger: CompressionTrigger =
      options.trigger ?? (force ? 'manual' : 'auto');
    const autoCompactTracking =
      options.autoCompactTracking ?? createAutoCompactTrackingState();

    // Locate the boundary on the FULL unfiltered history first — the
    // `system/compact_boundary` marker emitted by a prior compaction lives
    // on as a system message that the user/assistant filter would drop.
    // After the boundary is anchored, `boundary.contents` is already
    // restricted to compressible (user/assistant) messages.
    //
    // 日本語
    // まず、フィルタしていない「全体」の履歴で境界を探す — 以前の圧縮が出力した `system/compact_boundary` マーカーは
    // system メッセージとして残っており、user/assistant のフィルタをかけると落ちてしまうため。
    // 境界が定まった後の `boundary.contents` は、すでに圧縮可能な（user/assistant の）メッセージに絞られている。
    const boundary = findCompressionBoundary(history);

    const compressible = boundary.contents;

    const hasModelTurn = compressible.some(
      (msg) => getRole(msg) === 'assistant',
    );
    // 【補足】モデルの応答が 1 つも無ければ要約する意味がないので、何もせず NOOP。
    if (!hasModelTurn) {
      return createNoopResult(CompressionStatus.NOOP, 0);
    }

    // The pending turn is NOT part of `compressible` — the agent loop excludes
    // it via getRequestBaseHistory so the fork-compact summarizer doesn't fold
    // an unsent prompt or its input attachments into the summary. The complete
    // turn is about to be sent in the next API request, so every message in it
    // must count toward the auto-compact threshold.
    //
    // 日本語
    // 保留中のターンは `compressible` に含まれない — エージェントループが getRequestBaseHistory で除外しており、
    // fork-compact の要約処理が未送信のプロンプトやその入力添付を要約に取り込まないようにしている。
    // 一方、そのターン全体は次の API リクエストで送られるので、含まれるメッセージはすべて自動圧縮のしきい値計算に数えなければならない。
    // 【補足】トークン数は、呼び出し側から正確な値（requestTokenCount）が渡されればそれを使い、無ければ
    // 直近のセッション usage（実測値）を基準に countRequestTokens で推定する。source === 'usage' なら実測値に基づく。
    const historyForThreshold: readonly Message[] = [
      ...(options.requestPrefixMessages ?? []),
      ...boundary.prefixContents,
      ...compressible,
      ...(options.pendingTurnForThreshold ?? []),
    ];
    const requestTokenInput = {
      model: options.modelResolution.model.key,
      systemPrompt,
      tools,
      projectionOptions: options.projectionOptions,
      latestUsage: options.requestTokenCount
        ? undefined
        : await loadLatestSessionUsage(options.sessionStateStore).catch(
            () => null,
          ),
    };
    const initialTokenCount =
      options.requestTokenCount ??
      countRequestTokens({
        ...requestTokenInput,
        messages: historyForThreshold,
      });
    const promptTokenCount = initialTokenCount.tokens;
    const promptTokenAnchored = initialTokenCount.source === 'usage';

    const rootSessionId = options.rootSessionId ?? config.getSessionId();
    const sessionScopeId = this.options.sessionScopeId ?? rootSessionId;
    // 历史会话可能保留在旧 bucket；压缩回查必须与实际 Writer 一致。
    // 過去のセッションは古い bucket（保存場所）に残っている可能性がある。圧縮時に参照するトランスクリプトのパスは、
    // 実際の書き込み側（Writer）と一致させなければならない。
    // 【補足】main はセッションのトランスクリプト、サブエージェントは agentId ごとのトランスクリプトのパスを使う。
    // このパスは要約メッセージ内で「詳細は元のトランスクリプトを参照」とモデルに伝えるために使われる。
    const sessionTranscriptPath = config.getActiveSessionTranscriptPath();
    const transcriptPath =
      this.options.target === 'main'
        ? sessionTranscriptPath
        : this.options.agentId
          ? getSubagentTranscriptPath(
              { sessionTranscriptPath },
              rootSessionId,
              this.options.agentId,
            )
          : undefined;


    /** 组装阶段的统一入参 （各ステージに渡す統一的な入力を組み立てる） */
    const input: CompressionPipelineInput = {
      modelResolution: options.modelResolution,
      policyLabels: options.policyLabels,
      resolveCompactSelection: options.resolveCompactSelection,
      modelProviderManager: this.options.modelProviderManager,
      history: compressible,
      requestPrefixMessages: options.requestPrefixMessages ?? [],
      promptTokenCount,
      promptTokenSource: promptTokenAnchored ? 'usage' : 'estimate',
      systemPrompt,
      tools,
      ...(options.customContext !== undefined
        ? { customContext: options.customContext }
        : {}),
      promptId,
      force,
      trigger: compressionTrigger,
      autoCompactTracking,
      onCompactUsage,
      config,
      abortSignal,
      target: this.options.target,
      rootSessionId,
      sessionScopeId,
      agentId: this.options.agentId,
      customInstructions: options.customInstructions,
      transcriptPath,
      parentRequestSetId: options.parentRequestSetId,
      parentBusinessInfo: options.parentBusinessInfo,
    };

    const state = this.stateStore.getState(config, input.sessionScopeId);

    // ---------------------------------------------------------------------------
    // Partial compact short-circuit
    // 部分圧縮の短絡経路
    // ---------------------------------------------------------------------------
    // When `partialOptions` is supplied, bypass the normal threshold/session-
    // memory path and delegate directly to runPartialForkCompact.  Partial
    // compact is always a manual operation so we don't emit 'starting' for
    // the threshold-check path.
    //
    // 日本語
    // `partialOptions` が指定された場合は、通常のしきい値／セッションメモリの経路を迂回し、直接 runPartialForkCompact に委譲する。
    // 部分圧縮は常に手動操作なので、しきい値チェック経路用の 'starting' は送らない。
    // 【注意: 実装との差異】実際にはこの分岐の中で trigger: 'manual' の 'starting' 進捗イベントを送っている。
    // また Session Memory 圧縮は削除済み（AGENTS.md）で、「session-memory path」は過去の名残。
    /** 局部压缩，没有传递开启的位置 （部分圧縮。現状これを有効にして渡している呼び出し箇所は無い） */
    if (options.partialOptions) {
      const partialContext = {
        input: { ...input, force: true, trigger: 'manual' as const },
        state,
        boundary,
        fullHistory: compressible,
        workingHistory: compressible,
      };
      coreEvents.emitCompressionProgress({
        stage: 'starting',
        trigger: 'manual',
        sessionId: rootSessionId,
        sessionScopeId,
        target: this.options.target,
        agentId: this.options.agentId,
        tokensBeforeCompact: promptTokenCount,
      });

      // 【補足】ここから auto-compact.ts の手順 5〜8 とほぼ同じ流れ（モデル選択 → PreCompact フック → 追加コンテキスト取り込み → 部分要約）。
      await ensureCompactModelSelected(partialContext.input);
      const preCompactResult = await config
        .getHookSystem?.()
        ?.firePreCompactEvent(
          PreCompactTrigger.Manual,
          partialContext.input.customInstructions ?? '',
          undefined,
          partialContext.input.modelResolution.model.key,
        );
      if (
        preCompactResult?.finalOutput?.shouldStopExecution?.() ||
        preCompactResult?.finalOutput?.isBlockingDecision?.()
      ) {
        const blockReason =
          preCompactResult.finalOutput.getEffectiveReason() ||
          'Blocked by PreCompact hook';
        coreEvents.emitCompressionProgress({
          stage: 'failed',
          trigger: 'manual',
          sessionId: rootSessionId,
          sessionScopeId,
          target: this.options.target,
          agentId: this.options.agentId,
          tokensBeforeCompact: promptTokenCount,
          failureReason: blockReason,
        });
        return createNoopResult(
          CompressionStatus.COMPRESSION_FAILED_PRECOMPACT_BLOCKED,
          promptTokenCount,
          blockReason,
        );
      }
      const preCompactAdditionalContext =
        preCompactResult?.finalOutput?.getAdditionalContext?.() ??
        preCompactResult?.finalOutput?.getStdoutContent?.();
      if (preCompactAdditionalContext) {
        partialContext.input.customInstructions = partialContext.input
          .customInstructions
          ? `${
              partialContext.input.customInstructions
            }\n${preCompactAdditionalContext}`
          : preCompactAdditionalContext;
      }

      const partialResult = await runPartialForkCompact(
        partialContext,
        options.partialOptions,
      );
      partialResult.hookModel = partialContext.input.modelResolution.model.key;

      await runCompressionCleanup(partialResult, partialContext);
      this.stateStore.saveState(config, sessionScopeId);

      if (
        partialResult.info.compressionStatus === CompressionStatus.COMPRESSED
      ) {
        coreEvents.emitCompressionProgress({
          stage: 'done',
          trigger: 'manual',
          sessionId: rootSessionId,
          sessionScopeId,
          target: this.options.target,
          agentId: this.options.agentId,
          tokensBeforeCompact: promptTokenCount,
          tokensAfterCompact: partialResult.info.newTokenCount,
        });
        const hookSystem = config.getHookSystem?.();
        if (hookSystem) {
          await hookSystem.firePostCompactEvent(
            PreCompactTrigger.Manual,
            partialResult.compactSummary ?? '',
            undefined,
            partialResult.hookModel,
          );
          const sessionStartResult = await hookSystem.fireSessionStartEvent(
            SessionStartSource.Compact,
            options.modelResolution.model.key,
          );
          if (sessionStartResult?.shouldStopExecution()) {
            runLogger.warn(
              'SessionStart(Compact) hook requested stop, but compaction already completed',
            );
          }
          if (partialResult.newHistory) {
            injectSessionStartHookOutputs(
              sessionStartResult,
              partialResult.newHistory,
            );
          }
        }
      } else {
        coreEvents.emitCompressionProgress({
          stage: 'failed',
          trigger: 'manual',
          sessionId: rootSessionId,
          sessionScopeId,
          target: this.options.target,
          agentId: this.options.agentId,
          tokensBeforeCompact: promptTokenCount,
          failureReason: getCompressionFailureReason(partialResult.info),
          providerStatus: partialResult.info.providerStatus,
          providerSource: partialResult.info.providerSource,
          ...(partialResult.info.displayErrorCode !== undefined && {
            displayErrorCode: partialResult.info.displayErrorCode,
          }),
          ...(partialResult.info.errorFallbackMessage !== undefined && {
            errorFallbackMessage: partialResult.info.errorFallbackMessage,
          }),
        });
      }

      return partialResult;
    }

    /** 正常压缩流水线开始 （通常の圧縮パイプラインの開始） */
    const initialContext = {
      input,
      state,
      boundary,
      fullHistory: compressible,
      workingHistory: compressible,
    };
    /**
     * type='user' 消息中的 tool_result，超过 200K 字符，替换成路径预览，
     *
     * 日本語
     * type='user' のメッセージ内の tool_result が 20 万文字を超える場合、（ディスクに保存した）パス付きのプレビューに置き換える。
     * 【補足】この置換は要約しなかった場合でも履歴に反映される（下の baseResult 参照）ので、
     * 自動圧縮がしきい値未満で NOOP でも、巨大なツール結果だけは縮められる。
     */
    const budgetedHistory = await applyToolResultBudget(
      initialContext.workingHistory,
      initialContext,
    );

    const persistentStagedHistory = [
      ...boundary.prefixContents,
      ...budgetedHistory,
    ];
    const persistentStagedHistoryChanged = !historiesMatch(
      budgetedHistory,
      compressible,
    );

    // Budget replacements invalidate the old usage anchor. Count the complete
    // next request, including attachments, pending input and fixed overhead.
    // 予算による置換で古い usage の基準値は無効になる。添付・保留中の入力・固定オーバーヘッドを含め、
    // 次のリクエスト全体を数え直す。
    const stagedTokenCount = persistentStagedHistoryChanged
      ? countRequestTokens({
          ...requestTokenInput,
          messages: [
            ...(options.requestPrefixMessages ?? []),
            ...persistentStagedHistory,
            ...(options.pendingTurnForThreshold ?? []),
          ],
        })
      : initialTokenCount;
    const requestPromptTokenCount = stagedTokenCount.tokens;
    const autoCompactContext: CompressionStageContext = {
      ...initialContext,
      input: {
        ...input,
        history: persistentStagedHistory,
        promptTokenCount: requestPromptTokenCount,
        promptTokenSource:
          stagedTokenCount.source === 'usage'
            ? 'usage'
            : persistentStagedHistoryChanged
              ? 'staged-estimate'
              : 'estimate',
      },
      workingHistory: budgetedHistory,
    };
    const compactedResult = await runAutoCompactStage(autoCompactContext);
    // 【補足】要約しなかった（newHistory === null）が予算置換で履歴が変わった場合は、置換後の履歴を newHistory として返す。
    const baseResult: CompressionPipelineResult =
      persistentStagedHistoryChanged && compactedResult.newHistory === null
        ? { newHistory: persistentStagedHistory, info: compactedResult.info }
        : compactedResult;

    // Post-compact restore is a no-op pass-through; real restore work is
    // done by finalizePostCompact() in post-compact-finalize.ts via the
    // onCompressionCompleted hook.
    // 圧縮後の復元はここでは何もしない素通しで、実際の復元作業は onCompressionCompleted フック経由で
    // post-compact-finalize.ts の finalizePostCompact() が行う。
    const restoredResult = baseResult;

    await runCompressionCleanup(restoredResult, {
      ...initialContext,
      workingHistory: budgetedHistory,
    });

    // Emit compression progress: done or failed.
    // 圧縮の進捗を送る: done または failed（NOOP の場合は何も送らない）。
    if (
      restoredResult.info.compressionStatus === CompressionStatus.COMPRESSED
    ) {
      coreEvents.emitCompressionProgress({
        stage: 'done',
        trigger: compressionTrigger,
        sessionId: rootSessionId,
        sessionScopeId,
        target: this.options.target,
        agentId: this.options.agentId,
        tokensBeforeCompact: requestPromptTokenCount,
        tokensAfterCompact: restoredResult.info.newTokenCount,
      });
    } else if (
      restoredResult.info.compressionStatus !== CompressionStatus.NOOP
    ) {
      coreEvents.emitCompressionProgress({
        stage: 'failed',
        trigger: compressionTrigger,
        sessionId: rootSessionId,
        sessionScopeId,
        target: this.options.target,
        agentId: this.options.agentId,
        tokensBeforeCompact: requestPromptTokenCount,
        failureReason: getCompressionFailureReason(restoredResult.info),
        providerStatus: restoredResult.info.providerStatus,
        providerSource: restoredResult.info.providerSource,
        ...(restoredResult.info.displayErrorCode !== undefined && {
          displayErrorCode: restoredResult.info.displayErrorCode,
        }),
        ...(restoredResult.info.errorFallbackMessage !== undefined && {
          errorFallbackMessage: restoredResult.info.errorFallbackMessage,
        }),
      });
    }

    // Boundary anchoring is now driven by the `system/compact_boundary`
    // marker that `buildPostCompactHistory` prepends to `newHistory` and
    // that downstream callers persist into the JSONL transcript. There is
    // no sidecar fingerprint to write here.
    //
    // 日本語
    // 境界の位置決めは現在、`buildPostCompactHistory` が `newHistory` の先頭に置き、下流の呼び出し側が
    // JSONL トランスクリプトに永続化する `system/compact_boundary` マーカーによって行われる。
    // ここで書き込む別ファイル（sidecar）のフィンガープリントは無い。
    this.stateStore.saveState(config, input.sessionScopeId);

    /** 压缩成功后清理
     * 1. cleanup
     * 2. 成功埋点和done 事件
     * 3/ 流水线状态
     * 4. postCompact hook 执行
     * 5. sessionStart hook 执行：注入用户定义的上下文，避免被压缩丢失
     * 6. Hook 输出注入 newHistory
     *
     * 日本語
     * 圧縮成功後の後処理:
     * 1. cleanup
     * 2. 成功の計測（埋点）と done イベント
     * 3. パイプライン状態
     * 4. PostCompact フックの実行
     * 5. SessionStart フックの実行: ユーザー定義のコンテキストを注入し、圧縮で失われないようにする
     * 6. フックの出力を newHistory に注入する
     * 【補足】1〜3 は上で実施済みで、このブロックで実際に行うのは 4〜6。
     * SessionStart フックが stop を要求しても、圧縮は既に完了しているので警告ログのみ。
     */
    if (
      restoredResult.info.compressionStatus === CompressionStatus.COMPRESSED
    ) {
      const trigger = toPreCompactTrigger(compressionTrigger);
      const hookSystem = config.getHookSystem?.();

      if (hookSystem) {
        await hookSystem.firePostCompactEvent(
          trigger,
          restoredResult.compactSummary ?? '',
          undefined,
          restoredResult.hookModel,
        );
        const sessionStartResult = await hookSystem.fireSessionStartEvent(
          SessionStartSource.Compact,
          options.modelResolution.model.key,
        );
        if (sessionStartResult?.shouldStopExecution()) {
          runLogger.warn(
            'SessionStart(Compact) hook requested stop, but compaction already completed',
          );
        }
        if (restoredResult.newHistory) {
          injectSessionStartHookOutputs(
            sessionStartResult,
            restoredResult.newHistory,
          );
        }
      }
    }

    /** 返回结果 （結果を返す） */
    return restoredResult;
  }
}
