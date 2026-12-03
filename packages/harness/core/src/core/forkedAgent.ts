/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フォークエージェント（forked agent）を起動する共通入口 runForkedAgent()。
// フォークとは、親の会話の文脈（システムプロンプト・履歴の先頭部分）を引き継いで、別の小さな
// クエリを走らせる仕組み。会話圧縮（compact）、プロンプト提案、自動メモリ抽出、サブエージェントなどで使う。
// 主な呼び出し元: services/promptSuggestionFork.ts、services/autoMemoryExtractionService.ts、
// agents/run-subagent.ts、agents/fork-subagent.ts など。
// 2 つのモード:
//   - 'agent'（既定）: query()（./agent-loop.ts）でエージェントループを回す。ツールも使える。
//   - 'singleRequest': ./single-request-fork.ts でモデルに 1 回だけリクエストする軽量版。
// どちらも ./fork-accounting.ts の withForkAccounting() で使用量・所要時間を記録する。
import type { Config } from '../config/config.js';
import type { ModelSelection } from '../provider/model/modelSelection.js';
import type { ModelPolicyLabels } from './model-policy.js';
import { modelConfigFromGeneration } from '../config/generation-config.js';
import { mergeModelConfig } from '../provider/model/modelConfig.js';
import { readAgentSelectionDefaults } from '../agents/agentModelConfig.js';

import { createToolFileStateCache } from '../utils/fileStateCache.js';
import type { FileStateCache } from '../utils/fileStateCache.js';
import { query, type QueryParams } from './agent-loop.js';
import {
  withForkAccounting,
  type ForkExecution,
  type ForkedAgentCompletion,
  type ForkedAgentResult,
} from './fork-accounting.js';
import { collectQueryResults } from './query-result-collector.js';
import {
  getCustomContextFromContext,
  sessionIdContext,
  snapshotCustomContext,
} from '../utils/sessionIdContext.js';
import {
  runSingleRequestFork,
  type SingleRequestForkParams,
} from './single-request-fork.js';
import type {
  ModelStreamMessage,
  ModelToolChoice,
} from '../provider/modelStreamRequest.js';
import type { Message } from '../protocol/transcript/message.js';
import type { ModelRequestObserver } from '../model-request/types.js';
import type { QueryEvent } from './query-event.js';
import type { ToolExecutor } from '../tool-executor/index.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';

import type { HookCoordinatorAdapter } from './hook-coordinator-types.js';
import type { ReasoningEffortLevel } from '../config/model-values.js';
import type { SidechainTranscriptRecorder } from '../services/transcript/writer-handle.js';
import {
  attachSubagentMessageContext,
  attachSubagentQueryEventContext,
} from '../agents/subagent-message-context.js';
import type { BusinessInfo } from '../qoder/business-info.js';
import type { LlmGenerationConfig } from '../config/generation-config.js';
import type { AttachmentToolUseContext } from '../attachments/types.js';
import type { SystemPrompt } from '../prompts/types.js';

export type {
  ForkedAgentCompletion,
  ForkedAgentResult,
} from './fork-accounting.js';

// ---------------------------------------------------------------------------
// Types
// 型定義
// ---------------------------------------------------------------------------

export type { SingleRequestForkParams } from './single-request-fork.js';

// 【補足】'agent' モードのフォークに渡すパラメーター。必須は config / prompt / sessionId / promptId / forkLabel。
// それ以外は省略可能で、省略時は親・Config の既定値が使われる。
export interface ForkedAgentParams {
  mode?: 'agent';
  config: Config;
  /** 父请求的完整选择，沿用到 fork，不重复选模。 （親リクエストの完全なモデル選択。フォークにそのまま引き継ぎ、モデル選択をやり直さない） */
  parentSelection?: ModelSelection;
  /** 仅 compact / partial-compact 摘要使用；复用提前确定的压缩选择。 （compact / partial-compact の要約専用。事前に決めた圧縮用モデル選択を再利用する） */
  compactSelection?: ModelSelection;
  policyLabels?: ModelPolicyLabels;
  /** The prompt text for the fork (becomes query()'s `prompt` → user message). （フォークに渡すプロンプト文。query() の `prompt` となり、ユーザーメッセージになる） */
  prompt: string;
  /** Root session ID. Fork owners must preserve it across async boundaries. （ルートセッションの ID。フォークの所有者は非同期の境界をまたいでもこれを保持しなければならない） */
  sessionId: string;
  /** 显式模型要求；省略时由 select 使用会话模型，父快照路径仍原样复用。 （明示的なモデル指定。省略時は select がセッションのモデルを使い、親スナップショット経由の場合はそれをそのまま再利用する） */
  model?: string;
  /** Tracing / prompt ID. （トレース用のプロンプト ID） */
  promptId: string;
  /** System prompt passed to the forked agent. Parent forks provide exact blocks. （フォークに渡すシステムプロンプト。親から作るフォークは親とまったく同じブロックを渡す） */
  systemPrompt?: SystemPrompt;
  /**
   * 父请求的标准模型消息前缀，直接复用于 fork 请求。
   * Passed as `preProjectedMessages` to query(), bypassing normalizeMessagesForAPI().
   *
   * 日本語
   * 親リクエストの標準モデルメッセージの先頭部分。フォークのリクエストでそのまま再利用する。
   * query() には `preProjectedMessages` として渡され、normalizeMessagesForAPI() を経由しない。
   * 【補足】再変換しないことで、親とバイト単位で同じ先頭になり、プロンプトキャッシュが効く。
   */
  forkContextMessages?: readonly ModelStreamMessage[];
  /** Context baselines in that exact prefix, used for deduplication without replay. （その先頭部分に含まれる文脈の基準情報。再送せずに重複排除するために使う） */
  contextAttachmentMessages?: readonly Message[];
  /** Label for logging / analytics (e.g. 'compact', 'partial-compact'). （ログ・分析用のラベル（例: 'compact'、'partial-compact'）） */
  forkLabel: string;
  /** 带工具 fork 的稳定子 Agent 类型，同时作为 `business.sub_task`。 （ツール付きフォークの固定のサブエージェント種別。`business.sub_task` としても使われる） */
  agentType?: string;
  /** Source identifier for request routing and diagnostics. （リクエストのルーティングと診断に使う発生元の識別子） */
  querySource?: string;
  /** Maximum agent loop turns. Defaults to one. （エージェントループの最大ターン数。既定は 1） */
  maxTurns?: number;
  /** Abort signal for cancellation. （中断用の AbortSignal） */
  signal?: AbortSignal;
  /** Optional callback invoked for each QueryEvent as it arrives. （QueryEvent が届くたびに呼ばれる任意のコールバック） */
  onEvent?: (event: QueryEvent) => void;

  // -- Tool execution (optional — omit for text-only forks like compact) --
  // -- ツール実行（任意。compact のようなテキストのみのフォークでは省略する） --

  /** Agent-level schema surface; when provided, the fork can use tools. （エージェント単位のツール定義の集合。指定するとフォークがツールを使える） */
  toolRegistry?: ToolRegistry;
  /** Session executor override; defaults to the Config-owned one. （セッションのツール実行器の差し替え。既定は Config が持つもの） */
  toolExecutor?: ToolExecutor;
  /** Schema-only fork: advertise tools but reject execution. （スキーマのみのフォーク: ツール定義はモデルに見せるが実行は拒否する。キャッシュ一致のためにツール一覧だけ揃えたい場合に使う） */
  executionDisabled?: boolean;
  /** Agent whose registry, snapshots and callbacks tool execution uses. （ツール実行時に、そのレジストリ・スナップショット・コールバックが使われるエージェント） */
  agentContext?: AgentLoopContext;
  /** Provider-level tool choice constraint; schemas may still be advertised. （プロバイダー側のツール選択の制約（tool_choice）。ツール定義自体は引き続き見せてよい） */
  toolChoice?: ModelToolChoice;

  // -- Optional collaborators --
  // -- 任意の協調オブジェクト --

  /** Hook coordinator for before/after agent lifecycle hooks. （エージェント実行前後のライフサイクルフックを扱うコーディネーター） */
  hookCoordinator?: HookCoordinatorAdapter;
  /**
   * Attachment state for tool-enabled forks. Text-only forks omit this to keep
   * their query loop lightweight.
   *
   * 日本語
   * ツール付きフォーク用の添付（attachment）状態。テキストのみのフォークは、クエリループを軽く保つために省略する。
   */
  attachmentCtx?: AttachmentToolUseContext;
  fileReadState?: FileStateCache;
  /** Max output tokens override. （最大出力トークン数の上書き） */
  maxOutputTokens?: number;
  /** Thinking budget for reasoning models. （推論モデルの思考（thinking）に使うトークン予算） */
  thinkingBudget?: number;
  /** Explicit reasoning effort level for reasoning models. （推論モデルの推論努力レベルの明示指定） */
  reasoningEffort?: ReasoningEffortLevel;
  /** Unified generation config for the fork model. （フォーク用モデルの統一された生成設定） */
  generation?: LlmGenerationConfig;
  /** Explicit context window for the forked request. （フォークのリクエストで使うコンテキストウィンドウの明示指定） */
  contextWindow?: number;
  /**
   * Reuse the parent's cached prefix without writing this fork's one-off
   * prompt as the next cache breakpoint.
   *
   * 日本語
   * 親のキャッシュ済み先頭部分は再利用するが、このフォーク限りのプロンプトを次のキャッシュ区切り
   * （cache breakpoint）として書き込まない。
   * 【補足】使い捨ての内容をキャッシュに書くと、キャッシュ書き込みのコストだけかかって再利用されないため。
   */
  skipCacheWrite?: boolean;
  /** Sidechain transcript writer for this fork invocation. （このフォーク実行用のサイドチェーン・トランスクリプト書き込み器） */
  transcriptWriter?: SidechainTranscriptRecorder;
  /** Optional initial runtime messages to seed the sidechain transcript. （サイドチェーン・トランスクリプトの最初に書き込んでおく任意のメッセージ） */
  initialTranscriptMessages?: readonly Message[];
  /** Runtime agent identity used on sidechain transcript entries. （サイドチェーン・トランスクリプトの各エントリに付けるエージェント ID） */
  transcriptAgentId?: string;
  /** Parent Agent tool_use_id for parent-child message attribution. （親子メッセージの関連付けに使う、親側の Agent ツール呼び出しの tool_use_id） */
  parentToolUseId?: string;
  /**
   * Parent agent's requestSetId for request grouping.
   * Explicit params take priority over AsyncLocalStorage fallback.
   *
   * 日本語
   * リクエストをグループ化するための、親エージェントの requestSetId。
   * 明示的に渡した値が、AsyncLocalStorage からのフォールバック値より優先される。
   */
  parentRequestSetId?: string;
  /** Opaque SDK context inherited only when explicitly supplied by an Agent. （中身を解釈しない SDK 用の文脈情報。Agent が明示的に渡したときだけ引き継ぐ） */
  customContext?: Readonly<Record<string, string>>;
  /**
   * Parent agent's BusinessInfo for lifecycle inheritance (read-only).
   * Explicit params take priority over AsyncLocalStorage fallback.
   *
   * 日本語
   * ライフサイクルを引き継ぐための親エージェントの BusinessInfo（読み取り専用）。
   * 明示的に渡した値が、AsyncLocalStorage からのフォールバック値より優先される。
   */
  parentBusinessInfo?: Readonly<BusinessInfo>;

  /**
   * Workspace directories for Codebase C4 header injection.
   * Propagated to query() → streamProviderRequest → sendRemoteChatAsk
   * so that `Cosy-Codebase-*` headers are injected for forked agent calls.
   *
   * 日本語
   * Codebase C4 ヘッダー注入用のワークスペースディレクトリ。
   * query() → streamProviderRequest → sendRemoteChatAsk へと伝搬され、
   * フォークエージェントの呼び出しにも `Cosy-Codebase-*` ヘッダーが付くようにする。
   */
  workdirs?: readonly string[];

  /**
   * Parent session ID for diagnostic event routing. When set, fork lifecycle
   * events (`fork.agent.started` / `fork.agent.completed`) are written to the
   * parent session's log segment so they're visible alongside the main
   * conversation — not buried in the fork's own random session segment.
   *
   * 日本語
   * 診断イベントの振り分け先となる親セッションの ID。設定されていると、フォークのライフサイクルイベント
   * （`fork.agent.started` / `fork.agent.completed`）が親セッションのログ区間に書き込まれ、メインの会話と
   * 並べて見られる。フォーク自身のランダムなセッション区間に埋もれずに済む。
   */
  sessionScopeId?: string;
  /** Best-effort completion observer used by the owning domain event. （所有側のドメインイベントが使う、ベストエフォートの完了オブザーバー） */
  onCompleted?: (completion: ForkedAgentCompletion) => void;
  /** Passive request-attempt observer inherited from the owning operation. （所有側の処理から引き継ぐ、リクエスト試行を受動的に観測するオブザーバー） */
  onObservation?: ModelRequestObserver;
}

// 【補足】フォーク用のモデル選択（querySelection）を組み立てる。
// 親の選択（parentSelection）か圧縮用選択（compactSelection）がある、または上書き指定が 1 つもないなら
// undefined を返して既存の選択をそのまま使わせる。そうでなければ、指定された生成設定・推論設定・
// 出力上限・思考予算をマージしたモデル設定を作る（thinkingBudget が 0 以下なら thinking を無効化）。
// 引数の `{ parentSelection, ... }: ForkedAgentParams` はオブジェクトの分割代入（destructuring）。
function forkQuerySelection({
  parentSelection,
  compactSelection,
  model,
  generation,
  reasoningEffort,
  contextWindow,
  maxOutputTokens,
  thinkingBudget,
}: ForkedAgentParams): QueryParams['querySelection'] {
  if (
    parentSelection ||
    compactSelection ||
    (model === undefined &&
      generation === undefined &&
      reasoningEffort === undefined &&
      contextWindow === undefined &&
      maxOutputTokens === undefined &&
      thinkingBudget === undefined)
  )
    return undefined;
  return {
    key: model,
    config: mergeModelConfig(
      modelConfigFromGeneration(generation, reasoningEffort, contextWindow),
      {
        context: { maxOutputTokens },
        ...(thinkingBudget !== undefined
          ? {
              reasoning: {
                thinking:
                  thinkingBudget > 0
                    ? { type: 'enabled', budgetTokens: thinkingBudget }
                    : { type: 'disabled' },
              },
            }
          : {}),
      },
    ),
  };
}

/**
 * Runs a fork with shared request accounting. Existing callers use the agent loop.
 *
 * 日本語
 * 共通のリクエスト計測付きでフォークを実行する。既存の呼び出し側はエージェントループ（'agent' モード）を使う。
 * 下の例は、会話を <analysis> と <summary> に要約させる compact 用フォークの使い方。
 *
 * 【補足】関数の宣言が 3 つ並んでいるのは TypeScript のオーバーロード（overload）。
 * 上 2 つはシグネチャだけで、最後の 1 つが実装本体（Java と違い実装は 1 つだけ書く）。
 * singleRequest モードでは sessionIdContext.run() で親セッション ID を AsyncLocalStorage に設定してから実行する。
 *
 * @example
 * ```typescript
 * const result = await runForkedAgent({
 *   prompt: 'Summarize the conversation into <analysis> and <summary> blocks.',
 *   sessionId: 'root-session-id',
 *   model: 'qwen-max',
 *   promptId: 'compress-123',
 *   systemPrompt: parentSystemPrompt,
 *   forkContextMessages: parentHistoryAsMessageParams,
 *   forkLabel: 'compact',
 *   maxTurns: 1,
 * });
 * console.log(result.textContent); // "<analysis>...</analysis>\n<summary>...</summary>"
 * ```
 */
export function runForkedAgent(
  params: ForkedAgentParams | SingleRequestForkParams,
): Promise<ForkedAgentResult>;
export function runForkedAgent(
  params: ForkedAgentParams,
): Promise<ForkedAgentResult>;
export async function runForkedAgent(
  params: ForkedAgentParams | SingleRequestForkParams,
): Promise<ForkedAgentResult> {
  const singleRequest = params.mode === 'singleRequest';
  const fork: ForkExecution = singleRequest
    ? {
        model: params.selection.model.key,
        promptId: params.parent.completedTurn.promptId,
        forkLabel: params.querySource,
        sessionScopeId: params.parent.completedTurn.sessionId,
        customContext: params.parent.completedTurn.customContext ?? {},
        onCompleted: params.onCompleted,
        execute: (request) => runSingleRequestFork(params, request),
      }
    : await prepareAgentLoopFork(params);

  const run = () => withForkAccounting(fork);
  return singleRequest
    ? sessionIdContext.run(params.parent.completedTurn.sessionId, run)
    : run();
}

// 【補足】'agent' モードの ForkExecution を準備する。手順:
// 1. 使うモデル名を優先順位で決める（明示指定 → 圧縮用選択 → 親の選択 → ツール付きならエージェント既定 → Config）。
// 2. initialTranscriptMessages があれば、先にサイドチェーン・トランスクリプトへ書き込む。
// 3. メッセージ／イベントにサブエージェント情報（sessionId・親の tool_use_id）を付ける関数を用意する。
// 4. execute() の中で query() を呼び、collectQueryResults() で結果を集めつつ、メッセージを 1 件ずつ
//    トランスクリプトに追記する（lastRecordedUuid で親子の連結を保つ）。
async function prepareAgentLoopFork(
  params: ForkedAgentParams,
): Promise<ForkExecution> {
  const {
    prompt,
    model: requestedModel,
    promptId,
    systemPrompt,
    forkContextMessages,
    forkLabel,
    agentType,
    signal,
    onEvent,
    toolRegistry,
    toolExecutor,
    hookCoordinator,
    attachmentCtx,
    sessionId,
    transcriptWriter,
    initialTranscriptMessages,
    transcriptAgentId,
    parentToolUseId,
    workdirs,
  } = params;

  const model =
    requestedModel ??
    params.compactSelection?.model.key ??
    params.parentSelection?.model.key ??
    (toolRegistry
      ? readAgentSelectionDefaults(
          params.config,
          {
            agentId: attachmentCtx?.agentId,
            agentType: agentType ?? forkLabel,
          },
          'fork',
        )?.key
      : undefined) ??
    params.config.getModel();

  const effectiveCustomContext =
    params.customContext ?? getCustomContextFromContext();
  const startTime = Date.now();
  let lastRecordedUuid: string | null = null;

  if (
    transcriptWriter &&
    transcriptAgentId &&
    initialTranscriptMessages &&
    initialTranscriptMessages.length > 0
  ) {
    lastRecordedUuid = await transcriptWriter.recordSidechainMessages(
      initialTranscriptMessages,
      transcriptAgentId,
    );
  }

  const decorateMessage =
    sessionId || parentToolUseId
      ? (message: Message) =>
          attachSubagentMessageContext(message, {
            sessionId: sessionId ?? message.sessionId ?? '',
            parentToolUseId,
          })
      : undefined;
  const decorateEvent =
    sessionId || parentToolUseId
      ? (event: QueryEvent) =>
          attachSubagentQueryEventContext(event, {
            sessionId: sessionId ?? '',
            parentToolUseId,
          })
      : undefined;

  return {
    model,
    promptId,
    forkLabel,
    sessionScopeId: params.sessionScopeId,
    onCompleted: params.onCompleted,
    customContext: snapshotCustomContext(effectiveCustomContext),
    startedAt: startTime,
    execute(request) {
      const generator = query({
        ...request,
        config: params.config,
        eventBus: params.config.queryEventRuntime,
        policyLabels: params.policyLabels,
        prompt,
        sessionId,
        systemPrompt,
        signal,
        workdirs,
        onModelRequestObservation: params.onObservation,
        agentContext: params.agentContext,
        querySelection: forkQuerySelection(params),
        turnHookFactories: params.config.turnHookFactories,
        modelPurpose:
          params.compactSelection &&
          (forkLabel === 'compact' || forkLabel === 'partial-compact')
            ? 'compact'
            : 'fork',
        parentSelection: params.parentSelection,
        compactSelection: params.compactSelection,
        querySource: params.querySource,
        preProjectedMessages: forkContextMessages,
        messages:
          forkContextMessages && params.contextAttachmentMessages
            ? [...params.contextAttachmentMessages]
            : undefined,
        maxTurns: params.maxTurns ?? 1,
        skipCacheWrite: params.skipCacheWrite,
        toolRegistry,
        toolExecutor,
        executionDisabled: params.executionDisabled,
        toolChoice: params.toolChoice,
        hookCoordinator,
        ...(attachmentCtx ? { attachmentCtx } : {}),
        fileReadState:
          attachmentCtx?.fileReadState ??
          params.fileReadState ??
          createToolFileStateCache(),
        ...(toolRegistry
          ? {
              isSubagent: true,
              agentId: attachmentCtx?.agentId,
              agentType: agentType ?? forkLabel,
              parentRequestSetId: params.parentRequestSetId,
              parentBusinessInfo: params.parentBusinessInfo,
            }
          : {}),
      });
      return collectQueryResults(
        generator,
        onEvent
          ? (event) => onEvent(decorateEvent ? decorateEvent(event) : event)
          : undefined,
        async (message) => {
          if (!transcriptWriter || !transcriptAgentId) {
            return;
          }
          lastRecordedUuid = await transcriptWriter.recordSidechainMessages(
            [message],
            transcriptAgentId,
            lastRecordedUuid,
          );
        },
        decorateMessage,
      );
    },
  };
}
