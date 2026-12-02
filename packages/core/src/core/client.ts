/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getTurnSkillSnapshot } from '../skills/turn-skill-snapshot.js';
import type { LlmPreparedRequestCallback } from './llm-chat.js';
import {
  resolveWorkflowIntent,
  type HumanPromptInput,
  type WorkflowIntentTrigger,
} from './workflow-intent.js';
import { isTopLevelSession } from '../agents/runtime/agent-context.js';
import { logWorkflowKeyword } from '../telemetry/loggers.js';
import { LoopType, WorkflowKeywordEvent } from '../telemetry/types.js';

import {
  captureHookExecutionOwner,
  runWithHookExecutionOwner,
  type HookExecutionOwner,
} from '../hooks/hook-execution-context.js';

// External dependencies
//
// 日本語
// 外部依存関係です。
import type {
  Content,
  GenerateContentConfig,
  GenerateContentResponse,
  Part,
  PartListUnion,
  Tool,
} from '@google/genai';
import { buildAdvisorReminder } from './advisor-policy.js';
import { isDeferredToolBridgeAvailable } from '../tools/tool-search.js';
import { createUserContent } from './genai-compat.js';
import type { Span } from '@opentelemetry/api';
import process from 'node:process';

// Config
//
// 日本語
// 設定関連です。
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { cleanupOldToolResults } from '../utils/toolResultCleanup.js';
import { Storage } from '../config/storage.js';
import { recordStartupEvent } from '../utils/startupEventSink.js';
import {
  collectResidentMemoryBodies,
  microcompactHistory,
  type MicrocompactMeta,
  type MicrocompactOptions,
} from '../services/microcompaction/microcompact.js';
import { buildLegacyRelevantAutoMemoryPrompt } from '../memory/recall.js';
import {
  EXTRACT_TAIL_ENTRIES,
  getExtractNoopSkipTurns,
} from '../memory/extract-cadence.js';
import { isBelowCompactionWarn } from '../services/chatCompressionService.js';
import { slimCompactionInput } from '../services/compactionInputSlimming.js';
import { appendAutoMemoryContext } from '../memory/request-context.js';
import {
  GOAL_PAUSE_REASON_SESSION_TOKEN_LIMIT,
  GOAL_PAUSE_REASON_STOP_HOOK_CAP,
  GOAL_PAUSE_REASON_USER_INTERRUPT,
  goalPauseReasonForFailure,
  goalRequiresExactPermit,
  PAUSED_GOAL_SYSTEM_REMINDER,
  type GoalTurnPermit,
} from '../goals/goal-protocol.js';
import {
  GoalPersistenceUnavailableError,
  type GoalRuntime,
} from '../goals/goal-runtime.js';
import {
  applyPendingGoalProposal,
  formatProposeGoalRecoveryFailed,
} from '../goals/goal-tools.js';
import { formatStopHookBlockingCapWarning } from '../hooks/stopHookCap.js';
import { buildContextUsage } from '../hooks/context-usage.js';
import { DEFAULT_TOKEN_LIMIT, tokenLimit } from './tokenLimits.js';
import { createSessionStartProfiler } from './session-start-profiler.js';

const debugLogger = createDebugLogger('CLIENT');

// Core modules
//
// 日本語
// コアモジュールです。
import {
  LlmChat,
  type ChatCompressionObserver,
  type ChatCompressionObserverOptions,
  type RepairOrphanedToolUseOptions,
  userContentPushSnapshotKey,
} from './llm-chat.js';
import {
  findRestorableAskUserQuestion,
  restorableAskUserQuestionCallIds,
} from './ask-user-question-restore.js';
import { getRecentGitStatus } from '../utils/gitUtils.js';
import {
  assembleSystemPrompt,
  getArenaSystemReminder,
  getCoreSystemPrompt,
  getCustomSystemPrompt,
  getPlanModeSystemReminder,
  loadCoreSystemPromptSource,
  resolveInteractionMode,
  resolveMainSessionOutputStyle,
  type CoreSystemPromptSource,
} from './prompts.js';
import { getSystemPromptModel } from './request-model.js';
import { buildOmniMediaGuidanceSection } from '../omni/media-guidance.js';
import { getOutputStyleTurnReminder } from './output-styles.js';
import {
  CompressionStatus,
  isAttemptRestartEvent,
  LlmEventType,
  Turn,
  type ChatCompressionInfo,
  type ServerLlmStreamEvent,
} from './turn.js';

// Services
//
// 日本語
// サービスです。
import { TurnToolCallCap } from '../services/turn-tool-call-cap.js';
import { CommitAttributionService } from '../services/commitAttribution.js';
import type {
  NotificationRecordPayload,
  UserPromptRecordPayload,
} from '../services/chatRecordingService.js';

// Tools
//
// 日本語
// ツールです。
import type { RelevantAutoMemoryPromptResult } from '../memory/manager.js';
import { AUTO_SKILL_THRESHOLD } from '../memory/manager.js';
import {
  renderAutoMemoryFocusedSubtree,
  toAutoMemoryRef,
} from '../memory/tree.js';
import { isManagedMemoryPath } from '../memory/paths.js';
import { isProjectSkillPath } from '../skills/skill-paths.js';
import {
  ToolNames,
  canonicalToolName,
  resolveRegisteredToolName,
} from '../tools/tool-names.js';
import {
  DEFERRED_TOOL_CALL_CANCELLATION_PREFIX,
  DEFERRED_TOOL_CALL_REFUSAL_PREFIX,
} from '../tools/tool-call.js';
import { ToolMode } from '../tools/code-mode.js';

// Telemetry
//
// 日本語
// テレメトリーです。
import {
  NextSpeakerCheckEvent,
  logNextSpeakerCheck,
  logMemoryRecallDelivery,
  startInteractionSpan,
  endInteractionSpan,
  getActiveInteractionSpan,
  recordInteractionActivity,
  addAgentInputMessageAttributes,
  addUserPromptAttributes,
  AgentOutputMessageCapture,
  MemoryRecallDeliveryEvent,
  MemoryRecallModeTransitionEvent,
  logMemoryRecallModeTransition,
} from '../telemetry/index.js';
import type {
  MemoryRecallDeliveryPoint,
  MemoryRecallDiscardReason,
} from '../telemetry/types.js';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';
import {
  extractTurnBudgetDirectiveText,
  parseTurnBudgetDirective,
} from './turn-budget.js';
import type { UiTelemetryReplaySnapshot } from '../telemetry/uiTelemetry.js';

// Forked agent cache
//
// 日本語
// 分岐エージェントのキャッシュです。
import {
  saveCacheSafeParams,
  clearCacheSafeParams,
} from '../agents/forkedAgent.js';

// Utilities
//
// 日本語
// ユーティリティーです。
import {
  AUTO_MEMORY_SNAPSHOT_METADATA,
  buildDateReminder,
  DATE_REMINDER_METADATA,
  findLastAnnouncedDate,
  buildChangedAgentsReminder,
  buildChangedMcpToolsReminder,
  buildChangedSkillsReminder,
  buildMcpServerInstructionsReminderFromEntries,
  getDirectoryContextString,
  getInitialChatHistory,
  getStartupContextLength,
  wrapSystemReminder,
  type AgentAvailabilityEntry,
} from './environmentContext.js';
import {
  collectAvailableSkillEntries,
  type AvailableSkillEntry,
} from '../tools/skill-utils.js';
import type { DeferredToolSummary } from '../tools/tool-registry.js';
import { replayUiTelemetryFromConversation } from '../services/sessionService.js';
import { buildSessionHistoryFromConversation } from '../services/session-api-history.js';
import { markApiHistoryDirectoryContext } from '../utils/api-history-metadata.js';
import { reportError } from '../utils/errorReporting.js';
import {
  getErrorMessage,
  getErrorType,
  UnauthorizedError,
} from '../utils/errors.js';
import { checkNextSpeaker } from '../utils/nextSpeakerChecker.js';
import { prependToFirstTextPart } from '../utils/partUtils.js';
import { promptIdContext } from '../utils/promptIdContext.js';
import { retryWithBackoff, isUnattendedMode } from '../utils/retry.js';
import { subagentNameContext } from '../utils/subagentNameContext.js';
import { escapeSystemReminderTags } from '../utils/xml.js';
import { ApiRetryEvent } from '../telemetry/types.js';
import { logApiRetry } from '../telemetry/loggers.js';
import { shouldUsePlanOnlyReminderInSubagentContext } from '../agents/runtime/subagent-plan-tool-policy.js';
import {
  createUserPromptSubmitContextPart,
  deliveredUserPromptSubmitContexts,
  isUserPromptSubmitContextPartText,
} from '../hooks/user-prompt-submit-context.js';
import {
  appendAsyncHookContextPart,
  drainAsyncHookContextPart,
  isAsyncHookContextPartText,
  isStampedAsyncHookContextPart,
  mergeAsyncHookContextParts,
} from '../hooks/async-hook-context.js';
import {
  TrustedUserAnswers,
  type TrustedUserAnswerQuestion,
  type TrustedUserAnswerSnapshot,
} from '../permissions/trusted-user-answers.js';

// Hook types and utilities
//
// 日本語
// フックの型とユーティリティーです。
import {
  MessageBusType,
  type HookExecutionRequest,
  type HookExecutionResponse,
} from '../confirmation-bus/types.js';
import { partToString } from '../utils/partUtils.js';
import { createHookOutput, SessionStartSource } from '../hooks/types.js';
import {
  runUserPromptSubmit,
  type UserPromptSubmitDecision,
} from '../hooks/user-prompt-submit.js';
import fsPromises from 'node:fs/promises';
import { MessageDisplayDispatcher } from './message-display-dispatcher.js';

// IDE integration
//
// 日本語
// IDE 連携です。
import { ideContextStore } from '../ide/ideContext.js';
import { type File, type IdeContext } from '../ide/types.js';
import type { StopHookOutput, UserPromptSource } from '../hooks/types.js';
import { approvalModeToPermissionMode } from '../hooks/permission-mode.js';

const MAX_TURNS = 100;
const MAX_RECENT_TOOL_NAMES_FOR_MEMORY = 20;
const INITIAL_MEMORY_RECALL_WAIT_MS = 100;
const MEMORY_RECALL_ABORT_WAIT_MS = 100;

export enum SendMessageType {
  UserQuery = 'userQuery',
  ToolResult = 'toolResult',
  /** User input appended at a sampling boundary within the active turn. （実行中のターンで、モデルが次の生成へ進む境界で追加されたユーザー入力です。） */
  Steer = 'steer',
  Retry = 'retry',
  Hook = 'hook',
  /** Cron-fired prompt. Behaves like UserQuery but skips UserPromptSubmit hook. （cron が起動したプロンプトです。UserQuery と同様に処理しますが、UserPromptSubmit フックは呼びません。） */
  Cron = 'cron',
  /** Background agent notification. Display item is added by the drain loop. （バックグラウンドエージェントからの通知です。表示項目はキューの読み出しループが追加します。） */
  Notification = 'notification',
  /**
   * A message delivered to the leader from a teammate. Behaves like a
   * fresh top-level interaction (loop-detector reset + interaction span)
   * but is not a user prompt — it does not bump commit attribution or get
   * recorded as a user message.
   *
   * 日本語
   * チームメイトからリーダーへ配信されたメッセージです。
   * 新しい最上位の対話として、ループ検出器をリセットし、対話のスパンを作ります。ユーザーのプロンプトではないため、コミットの帰属には加算せず、ユーザーメッセージとして記録しません。
   */
  Teammate = 'teammate',
  /** Runtime-owned continuation for an active Goal. （アクティブなゴールを、ランタイムの管理下で継続する処理です。） */
  Goal = 'goal',
}

/** A host's reason to continue a turn whose response stopped. （応答が停止したターンを、ホストが継続する理由です。） */
export interface StopPolicy {
  /** The request to continue with, or undefined or empty to let the turn stop. （続行に使うリクエストです。undefined または空なら、このターンを停止させます。） */
  continueAt(stop: {
    promptId: string;
    signal: AbortSignal;
  }): Promise<Part[] | undefined>;
  /** The Stop hook's blocking cap ended the turn before the policy was asked. （Stop フックのブロック回数が上限に達し、ポリシーへ問い合わせる前にターンを終了しました。） */
  onStopHookCap?(): void;
}

/** The host-owned options a continuation the client sends on its own keeps. （クライアントが自ら送る継続要求でも保持する、ホストが管理するオプションです。） */
function hostContinuationOptions(
  options: SendMessageOptions | undefined,
): Partial<SendMessageOptions> {
  return {
    ...(options?.toolCallPreparations && { toolCallPreparations: true }),
    ...(options?.retractToolCallsOnRetry && { retractToolCallsOnRetry: true }),
    ...(options?.interactionSpan && {
      interactionSpan: options.interactionSpan,
    }),
    ...(options?.skipMemoryExtraction && { skipMemoryExtraction: true }),
    ...(options?.stopPolicies && { stopPolicies: options.stopPolicies }),
    // A side query's client-initiated continuation (Stop-hook / stop-policy)
    // must keep the flag: it is a Hook send, so without it the async-drain gate
    // would not recognise it as a side query and it would drain the owning
    // turn's pending block. The owning turn's own continuations carry no flag
    // and keep draining.
    //
    // 日本語
    // 補助クエリを Stop フックや停止ポリシーでクライアントから継続する場合は、フラグを保持します。
    // 送信種別が Hook なので、フラグがなければ非同期キューの読み出し処理は
    // 補助クエリと認識できず、所有するターンの
    // 保留中の出力まで読み出します。所有するターン自身の継続処理は
    // フラグを持たず、そのまま読み出しを続けます。
    ...(options?.isConcurrentSideQuery && { isConcurrentSideQuery: true }),
    // A Goal turn's continuation runs under the same permit.
    //
    // 日本語
    // ゴールのターンを継続するときは、同じ permit を使います。
    ...(options?.goalPermit && {
      goalPermit: options.goalPermit,
      goalTurnKey: options.goalTurnKey,
      goalSignal: options.goalSignal,
      goalOrigin: options.goalOrigin,
      getInterruptedGoalPauseReason: options.getInterruptedGoalPauseReason,
      getQueuedGoalTurnKey: options.getQueuedGoalTurnKey,
    }),
    // A client-initiated Stop-hook/stop-policy continuation keeps the turn's
    // ledger key: its prompt id carries a continuation suffix, so without the
    // base key beginTurn would read it as a new turn and reset the consumed
    // marks mid-turn (R16).
    //
    // 日本語
    // クライアントが Stop フックや停止ポリシーで継続する場合は、ターンの台帳キーを維持します。
    // プロンプト ID には継続の接尾辞が付くため、元のキーがなければ、
    // beginTurn が新しいターンと判断して、消費済みの印を
    // ターンの途中でリセットします（R16）。
    ...(options?.ledgerTurnKey && { ledgerTurnKey: options.ledgerTurnKey }),
  };
}

/** Upper bound on prompt ids tracked for an in-flight Stop-hook chain. （進行中の Stop フックのチェーンで追跡する、プロンプト ID の上限です。） */
export const MAX_STOP_HOOK_CHAIN_PROMPT_IDS = 32;

/** Upper bound on background-interaction prompt ids retained for ledger exclusion. （台帳の対象から除外するために保持する、バックグラウンド対話のプロンプト ID の上限です。） */
export const MAX_BACKGROUND_INTERACTION_PROMPT_IDS = 32;

export type UserTurnRecord =
  | {
      kind: 'user';
      message: PartListUnion;
      payload?: UserPromptRecordPayload;
      promptId?: string;
      daemonPromptId?: string;
      goalPermit?: GoalTurnPermit;
    }
  | {
      kind: 'goal';
      message: PartListUnion;
      goalPermit: GoalTurnPermit;
    }
  | {
      kind: 'cron';
      message: PartListUnion;
      displayText?: string;
    }
  | {
      kind: 'notification';
      message: PartListUnion;
      displayText?: string;
      backgroundTask?: NotificationRecordPayload['backgroundTask'];
    };

/**
 * What the host already recorded and set up for this turn: either it wrote the
 * record through {@link recordUserTurn} at its existing timing, or the message
 * is already in history. A matching `promptId` tells core to record nothing
 * itself.
 *
 * 日本語
 * このターンについてホストが記録・準備した内容です。ホストは従来の時点で recordUserTurn から記録を書いたか、メッセージがすでに履歴にあります。
 * promptId が一致すれば、コアは重複して記録しません。
 */
export interface UserTurnInput {
  promptId: string;
  todoWorkChain?: { promptId: string };
  /**
   * Present when the host ran the snapshot phase for this turn, in any of its
   * three outcomes: the snapshot was taken, it was deliberately skipped for a
   * restore, or it was attempted and failed. Core records no snapshot of its
   * own either way and does not retry a failed one.
   *
   * 日本語
   * ホストがこのターンのスナップショット処理を実行した場合に設定します。
   * 取得成功、復元のために意図的に省略、試行したが失敗、の3つの結果を含みます。コアはどの場合も自分では記録せず、失敗した取得を再試行しません。
   */
  fileHistory?: { promptId: string };
}

/** Writes the host's record at its existing timing. （ホストが従来行っていた時点で記録を書き込みます。） */
export function recordUserTurn(config: Config, record: UserTurnRecord): void {
  const recorder = config.getChatRecordingService();
  switch (record.kind) {
    case 'user':
      recorder?.recordUserMessage(
        record.message,
        record.goalPermit,
        record.payload,
        record.promptId,
        record.daemonPromptId,
      );
      break;
    case 'goal':
      recorder?.recordGoalRuntimeMessage(record.message, record.goalPermit);
      break;
    case 'cron':
      recorder?.recordCronPrompt(record.message, record.displayText);
      break;
    case 'notification':
      if (record.backgroundTask !== undefined) {
        recorder?.recordNotification(
          record.message,
          record.displayText,
          record.backgroundTask,
        );
      } else {
        recorder?.recordNotification(record.message, record.displayText);
      }
      break;
    default: {
      // A new kind without a case has to fail HERE, at compile time. This runs
      // outside the caller's `try` (Session.ts), so a runtime throw escapes the
      // turn handler instead of being turned into a turn error.
      //
      // 日本語
      // 新しい種別の分岐を追加し忘れた場合は、この場所でコンパイルエラーにする必要があります。
      // 呼び出し側の Session.ts の try の外で動くため、実行時に例外になると
      // ターンエラーとして処理できず、ターンのハンドラーから外に伝わります。
      const _exhaustive: never = record;
      void _exhaustive;
    }
  }
}

interface StopHookChain {
  count: number;
  reasons: string[];
}

export interface SendMessageOptions {
  onPreparedRequest?: LlmPreparedRequestCallback;
  type: SendMessageType;
  /** The caller already checked this UserQuery or dispatched it internally. （呼び出し側がこの UserQuery を検証済みか、内部からディスパッチしました。） */
  skipUserPromptSubmit?: true;
  /** User-submitted text captured before prompt expansion. （プロンプトを展開する前に取得した、ユーザーが送信したテキストです。） */
  submittedPrompt?: string;
  /**
   * What a UserQuery's memory recall searches for, in place of the request,
   * whose expansion can carry attached file contents and host notices.
   *
   * 日本語
   * UserQuery のメモリー検索に使う文字列です。
   * 展開後の要求には添付ファイルの内容やホストの通知が入る場合があるので、代わりにこの値を検索します。
   */
  memoryRecallQuery?: string;
  humanInput?: HumanPromptInput;
  workflowModeEligible?: boolean;
  onWorkflowIntentApplied?: (trigger: WorkflowIntentTrigger) => void;
  /**
   * Called once when UserPromptSubmit lets the prompt through, before any
   * model request; a blocked or failed admission never calls it.
   *
   * 日本語
   * UserPromptSubmit がプロンプトを許可し、モデルへ要求を送る前に1回呼び出します。
   * プロンプトを拒否した場合や、許可の処理に失敗した場合は呼び出しません。
   */
  onPromptAdmitted?: () => void;
  /**
   * {@link LlmClient.admitUserPrompt}'s verdict on this prompt, applied in
   * place of running UserPromptSubmit again. It is spent by the UserQuery
   * with the prompt id it was issued for; any other use throws.
   *
   * 日本語
   * LlmClient.admitUserPrompt がこのプロンプトに出した結果です。UserPromptSubmit を実行し直す代わりに適用します。
   * 発行先のプロンプト ID を持つ UserQuery だけが消費できます。他の用途で使うと例外になります。
   */
  promptAdmission?: UserPromptAdmission;
  /**
   * What the Mods' `prompt.submit` hooks attached for the model to read
   * beside this UserQuery's prompt. It joins UserPromptSubmit's context in
   * the hidden block the person never sees, ahead of it.
   *
   * 日本語
   * Mod の prompt.submit フックが、この UserQuery のプロンプトと一緒にモデルへ読ませるために添付した内容です。
   * ユーザーに表示しないブロックに入り、UserPromptSubmit のコンテキストの前に並びます。
   */
  promptContext?: readonly string[];
  /**
   * The Mod that submitted this UserQuery's prompt with `$.prompt.submit`.
   * The transcript records it as the Mod's prompt, not the person's.
   *
   * 日本語
   * $.prompt.submit でこの UserQuery のプロンプトを送信した Mod です。
   * トランスクリプトでは、ユーザー本人ではなく Mod のプロンプトとして記録します。
   */
  submittedByMod?: string;
  /** The Mod sent its prompt as the person's own words, unframed. （Mod が枠づけせず、本人の発言としてプロンプトを送信しました。） */
  submittedAsUser?: true;
  /** A UserQuery running beside an active turn, without replacing its state. （実行中のターンと並行して動き、その状態を置き換えない UserQuery です。） */
  isConcurrentSideQuery?: boolean;
  /**
   * The turn answers a message the host relays, as a channel's turn does, so
   * its stop schedules no memory extraction or Dream. The host sets it on each
   * round it sends; the client carries it to the continuations it starts.
   *
   * 日本語
   * チャネルのターンと同様、ホストが中継したメッセージに応答するターンです。停止時はメモリー抽出や Dream を予約しません。
   * ホストは送信する各ラウンドに設定し、クライアントが開始する継続処理にも引き継ぎます。
   */
  skipMemoryExtraction?: boolean;
  userTurn?: UserTurnInput;
  /**
   * The rewindable identity a Retry's request carries in history: that of the
   * attempt it replaces. Spent by the first request.
   *
   * 日本語
   * 再試行のリクエストが履歴上で引き継ぐ、巻き戻し可能な識別情報です。置き換えられる試行の値を使い、最初のリクエストが消費します。
   */
  historyPromptId?: string;
  /** Also yield `ToolCallPreparation` for calls the model starts streaming. （モデルから届き始めたツール呼び出しについて、ToolCallPreparation も返します。） */
  toolCallPreparations?: boolean;
  /**
   * The host's own reasons to continue at a stop point, asked in order once
   * the Stop hook let the response stop.
   *
   * 日本語
   * Stop フックが応答の停止を許可した後、その時点でホスト自身が続行する理由を順に確認します。
   */
  stopPolicies?: readonly StopPolicy[];
  /**
   * The host owns this span: it starts and ends it, and owns its attributes.
   * Passing it here does NOT hand the lifecycle to core — this client never
   * starts or ends the span, never writes the input-message or
   * resolved-request attributes, and only records activity on it. This is the
   * one field that turns core's own span bookkeeping off
   * (`startInteractionSpan`, `addAgentInputMessageAttributes`,
   * `addUserPromptAttributes`, and `endCurrentInteraction` all step aside), so
   * a caller that passes a span it does not own gets no lifecycle at all.
   *
   * 日本語
   * このスパンはホストが所有し、開始・終了と属性を管理します。ここで渡しても、コアにライフサイクルは移りません。このクライアントはスパンを開始・終了せず、入力メッセージや解決済み要求の属性を書き込まず、活動だけを記録します。
   * このフィールドを渡すと、コアの startInteractionSpan、addAgentInputMessageAttributes、addUserPromptAttributes、endCurrentInteraction による管理が無効になります。呼び出し側もスパンを所有しない場合、ライフサイクルを管理する処理がなくなります。
   */
  interactionSpan?: Span;
  /** Returns user input waiting to steer the active turn at a model boundary. （モデル生成の区切りで、実行中のターンへの追加指示として待機中のユーザー入力を返します。） */
  getSteerInput?: (signal: AbortSignal) => Promise<SteerInput | undefined>;
  /** Steer lease already appended to this request, settled after history push. （この要求にはすでに追加済みの入力の取り扱いです。履歴へ追加した後で確定します。） */
  steerInput?: SteerInput;
  /** Display text for notification messages (persisted for session resume). （通知メッセージの表示用テキストです。セッション再開用に保存します。） */
  notificationDisplayText?: string;
  /** Todo work chain that owns this automatic turn, when it is related. （この自動ターンに関連する場合、そのターンを所有する Todo の作業チェーンです。） */
  todoWorkChainId?: string;
  /** Model override from skill execution. When present, overrides the session model for this turn. （スキルの実行から渡されたモデルの上書きです。指定時は、このターンに限りセッションのモデルより優先します。） */
  modelOverride?: string;
  /** Exact runtime permit authorizing this Goal-bound turn. （ゴールに紐づくこのターンを承認する、ランタイムの permit です。） */
  goalPermit?: GoalTurnPermit;
  /** Stable key used by the runtime to bind recursive segments to one permit. （再帰的な処理の各部分を、同じ許可に紐づけるための安定したキーです。） */
  goalTurnKey?: string;
  /** Permit-owned cancellation signal, combined with the caller signal. （permit が持つキャンセルのシグナルです。呼び出し側のシグナルと組み合わせます。） */
  goalSignal?: AbortSignal;
  /** Whether this permit belongs to runtime work or a real-user turn. （この permit がランタイムの作業用か、実ユーザーのターン用かを示します。） */
  goalOrigin?: 'runtime' | 'user';
  /**
   * Host-specific reason when this send has to pause an interrupted Goal.
   * `interruption.failure` carries the error that ended the turn when there
   * was one, so a host can tell a run that died apart from one that stopped.
   * `interruption.cause` names a non-error stop with host-specific wording.
   *
   * 日本語
   * この送信が中断されたゴールを一時停止する場合に、ホスト固有の理由を設定します。
   * エラーでターンが終わった場合は interruption.failure に元のエラーが入り、ホストは失敗と通常の停止を区別できます。interruption.cause はエラーを伴わない停止を示し、文言はホストが決めます。
   */
  getInterruptedGoalPauseReason?: (interruption?: {
    failure?: string;
    cause?: 'stop-hook-cap';
  }) => string;
  /** Peeks a queued real-user key immediately before a Goal true Stop. （ゴールの実際の Stop の直前に、キュー内の実ユーザーの入力キーを確認します。） */
  getQueuedGoalTurnKey?: () => string | undefined;
  /**
   * The consumer retracts already-delivered output when a retry restarts
   * (the Hosted Harness, whose streamed text is published durably). Forwarded
   * to `LlmChat` so a post-delivery cut replays instead of continuing
   * (#13319).
   *
   * 日本語
   * 再試行が最初から始まる場合、利用側が配信済みの出力を取り下げます。たとえばホスト型 Harness はストリーミングされたテキストを永続的に公開します。
   * LlmChat に渡すことで、配信後に接続が切れたときに途中から継続せず、最初から再生します（#13319）。
   */
  retractDeliveredOutputOnRetry?: boolean;
  /**
   * The consumer buffers streamed `functionCall` parts until end-of-stream and
   * discards them on `LlmEventType.Retry`, so a transport cut that delivered
   * only thinking and unexecuted tool calls can replay cleanly.
   *
   * 日本語
   * 利用側はストリーミング中の functionCall の parts をストリームの終了まで保持し、LlmEventType.Retry で破棄します。
   * 思考と未実行のツール呼び出しだけを配信した時点で通信が途切れても、安全に再試行できます。
   */
  retractToolCallsOnRetry?: boolean;
  /**
   * Stable model-availability ledger turn key for this send, when it differs
   * from the send's `prompt_id`. A headless runtime Goal run keeps the
   * foreground turn's `prompt_id` for identity but opens its own ledger turn
   * so a fallback the foreground turn exhausted is re-probed for the Goal run.
   * Forwarded to `LlmChat`; defaults to `prompt_id` when unset.
   *
   * 日本語
   * 送信の prompt_id と異なる場合に使う、モデルの可用性台帳の安定したターンキーです。
   * ヘッドレスのゴール実行はフォアグラウンドの prompt_id を識別に使いますが、独自の台帳ターンを開きます。これにより、フォアグラウンドで使い切ったフォールバックもゴール実行で再確認します。LlmChat に渡し、未設定時は prompt_id を使います。
   */
  ledgerTurnKey?: string;
}

/** UserPromptSubmit's verdict on a prompt, taken before the prompt expands. （プロンプトの展開前に取得した、UserPromptSubmit の判定です。） */
export interface UserPromptAdmission {
  readonly blocked: boolean;
}

interface IssuedUserPromptAdmission extends UserPromptSubmitDecision {
  prompt: string;
  promptId: string;
  sessionId: string;
  owner: HookExecutionOwner | undefined;
}

export interface SteerInput {
  parts: Part[];
  /** Commits UI/recording side effects after the request accepts the input. （要求が入力を受け入れた後、UI と記録の副作用を確定します。） */
  accept: () => void;
  /** Restores the input when the next model request never accepts it. （次のモデル要求で入力を受け付けなかった場合に、元の入力を復元します。） */
  restore: () => void;
}

const EMPTY_RELEVANT_AUTO_MEMORY_RESULT: RelevantAutoMemoryPromptResult = {
  focusedPrompt: '',
  prompt: '',
  selectedDocs: [],
  strategy: 'none',
};

export type MemoryDeliveryResult = RelevantAutoMemoryPromptResult & {
  deliveredTreeRevision?: string;
  deliveryEvent?: MemoryRecallDeliveryEvent;
  commitDeliveryState?: () => void;
};

function wrapIdeContext(contextText: string): string {
  const safeContextText = escapeSystemReminderTags(contextText);
  return `<system-reminder>\n${safeContextText}\n</system-reminder>`;
}

function sameGoalPermit(
  left: GoalTurnPermit | undefined,
  right: GoalTurnPermit | undefined,
): boolean {
  if (!left || !right) return false;
  return (
    left.goalId === right.goalId &&
    left.revision === right.revision &&
    left.turnId === right.turnId
  );
}

type GoalStateStreamEvent = Extract<
  ServerLlmStreamEvent,
  { type: LlmEventType.GoalState }
>;

/**
 * Handle for a non-blocking auto-memory recall prefetch.
 *
 * Lifecycle:
 *  1. Created on UserQuery/Cron — the recall promise fires immediately,
 *     `pendingMemoryPrefetch` is set to this handle.
 *  2. Consumed at either of two points: a bounded wait just before the
 *     UserQuery main request, or — if recall remains pending — on the first
 *     ToolResult turn.
 *  3. Aborted-and-discarded by every cleanup path (resetChat,
 *     MaxSessionTurns, etc.) or replaced when a new UserQuery arrives.
 *
 * 日本語
 * 自動メモリーの検索を他の処理を待たせずに先行して行うためのハンドルです。
 * 1. UserQuery または Cron で作成します。検索の Promise はすぐに実行し、pendingMemoryPrefetch にこのハンドルを設定します。
 * 2. UserQuery のメイン要求直前に上限付きで待つとき、または検索中のままなら最初の ToolResult のターンで結果を使います。
 * 3. resetChat や MaxSessionTurns など、どの終了経路でも中断して破棄します。新しい UserQuery が来たときは置き換えます。
 */
/**
 * Publication slot for recall's deterministic result, plus a one-shot
 * listener for its arrival.
 *
 * 日本語
 * メモリー検索の決定的な結果を公開する場所と、到着を一度だけ通知するリスナーです。
 */
type MemoryFastResultBox = {
  current: RelevantAutoMemoryPromptResult | null;
  onArrive?: () => void;
};

type MemoryPrefetchHandle = {
  promise: Promise<RelevantAutoMemoryPromptResult>;
  /** Set by promise.finally(). null until the promise settles. （promise.finally() で設定します。Promise の結果が確定するまでは null です。） */
  settledAt: number | null;
  /** Set when the promise resolves, even if the consume point never runs. （検索結果を使う経路が実行されなくても、Promise が解決した時点で設定します。） */
  result: RelevantAutoMemoryPromptResult | null;
  /** True after memory has been injected — prevents double-inject. （メモリーを挿入した後に true にし、重複した挿入を防ぎます。） */
  consumed: boolean;
  /** True after delivery/discard telemetry has recorded the terminal outcome. （結果を配信または破棄したことをテレメトリーに記録した後で true になります。） */
  terminalLogged: boolean;
  firedAt: number;
  controller: AbortController;
  /**
   * Deterministic result published by recall before it blocks on the model
   * selector. A box rather than a plain field because recall can invoke the
   * callback before this handle object exists.
   *
   * `onArrive` lets the bounded initial wait stop as soon as there is
   * something to deliver, instead of always spending the whole budget.
   *
   * 日本語
   * メモリー検索が選択モデルの応答を待つ前に公開する、決定的な結果です。
   * ハンドルのオブジェクトができる前に検索側がコールバックを呼ぶ場合があるので、値を直接フィールドにせず別の入れ物で保持します。
   * onArrive により、最初の上限付きの待機は、配信できる結果が得られた時点で終了します。上限まで毎回待つ必要はありません。
   */
  fastResultRef: MemoryFastResultBox;
  /** True after the fast result was injected — prevents double-inject and double-log. （速報の結果を挿入した後に true にし、挿入とログ記録の重複を防ぎます。） */
  fastDelivered: boolean;
  /** Refs injected by the fast phase, excluded from the later refined delivery. （速報の段階ですでに挿入した参照です。後で精査した結果を配信するときには除外します。） */
  fastDeliveredRefs: Set<string>;
};

/** Tools that can write to the skills directory, used to detect skillsModifiedInSession. （スキルのディレクトリに書き込めるツールです。skillsModifiedInSession の判定に使います。） */
const SKILL_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  ToolNames.WRITE_FILE,
  ToolNames.EDIT,
]);

type MainSessionPromptConfig = Pick<
  Config,
  | 'getSystemPrompt'
  | 'getModel'
  | 'getOutputStyle'
  | 'getCodeModeOnly'
  | 'getExperimentalZedIntegration'
  | 'getInputFormat'
  | 'isInteractive'
  | 'isTodoWriteEnabled'
> &
  // A project style stops applying the moment the workspace loses trust, so
  // the resolver reads the live verdict on this path too. Optional, because
  // the sessionless callers that build this shape by hand have no trust to
  // report and only ever carry built-in styles.
  // Optional for the same reason: a hand-built prompt config has no session and
  // therefore no declared-tool snapshot, which the builder reads as "everything
  // is declared" (#12032).
  //
  // 日本語
  // ワークスペースが信頼を失った時点でプロジェクトのスタイルは適用されなくなるため、
  // この経路でもリゾルバーは現在の信頼判定を読みます。
  // セッションを持たず設定を手動で組み立てる呼び出し元には、報告できる信頼状態がなく、
  // 組み込みスタイルだけを扱うので、この項目は任意です。
  // 同じ理由で任意です。手作業で組み立てたプロンプトの設定にはセッションがないため、
  // 宣言済みツールのスナップショットもありません。ビルダーは
  // 「すべて宣言済み」として扱います（#12032）。
  Partial<
    Pick<
      Config,
      | 'isTrustedFolder'
      | 'getPromptToolSnapshot'
      | 'getPromptAgentReachable'
      | 'getShellExecutionSandbox'
    >
  >;

export function getMainSessionBaseSystemPrompt(
  config: MainSessionPromptConfig,
  model = config.getModel(),
  source?: CoreSystemPromptSource,
): string {
  const overrideSystemPrompt = config.getSystemPrompt();
  return overrideSystemPrompt
    ? getCustomSystemPrompt(overrideSystemPrompt)
    : getCoreSystemPrompt(
        undefined,
        model,
        undefined,
        resolveInteractionMode(config),
        // The prompt and the per-turn reminder must agree on which style is
        // in force, so both read it from the same resolver rather than from
        // `getOutputStyle()` directly — a prompt override carries no style
        // section, and a session must not be reminded of one it lacks.
        //
        // 日本語
        // プロンプトとターンごとの案内は、有効なスタイルについて同じ結果を使う必要があります。
        // getOutputStyle() を直接呼ばず、両方で同じリゾルバーを使います。
        // プロンプトを上書きした場合はスタイルの節がないので、
        // 実際には適用していないスタイルをセッションに通知しません。
        resolveMainSessionOutputStyle(config),
        config.isTodoWriteEnabled(),
        config.getCodeModeOnly(),
        {
          declaredTools: config.getPromptToolSnapshot?.(),
          agentReachable: config.getPromptAgentReachable?.(),
          executionSandboxFilesystem:
            config.getShellExecutionSandbox?.()?.filesystem,
          executionSandboxBackend:
            config.getShellExecutionSandbox?.()?.effectiveBackend,
          executionSandboxNetwork: config.getShellExecutionSandbox?.()?.network,
          ...(source && { source }),
        },
      );
}

export class LlmClient {
  private chat?: LlmChat;
  private coreSystemPromptSource?: CoreSystemPromptSource;
  private readonly trustedUserAnswers = new TrustedUserAnswers();
  private initializedSessionId: string | undefined;
  /**
   * Open session-swap telemetry transaction, if any. See
   * {@link beginTelemetrySwap} for the lifetime contract. Holds the undo for
   * the replay the current swap's `initialize()` performed, armed by
   * {@link armTelemetrySwapUndo} inside the replay branches.
   *
   * 日本語
   * セッション切り替えのテレメトリートランザクションが開いている場合に保持します。有効期間の契約は beginTelemetrySwap を参照してください。
   * 現在の切り替えの initialize() が行った再生を取り消すための情報を持ちます。再生の分岐内で armTelemetrySwapUndo が設定します。
   */
  private telemetrySwap?: {
    /**
     * The session the process was on when the transaction opened — the one
     * a failed swap rolls back to. Captured at open time because
     * `initializedSessionId` is unreliable by arm time: an earlier failed
     * swap's abort clears it, and the next swap would then snapshot no
     * outgoing bucket at all (#9844 review).
     *
     * 日本語
     * トランザクションを開いた時点でプロセスが使っていたセッションです。切り替えに失敗した場合のロールバック先になります。
     * 取り消しを準備する時点では initializedSessionId を信頼できないため、開始時に保存します。前回の切り替えが失敗すると中断処理で消えるため、次の切り替えで元セッションの集計を保存できなくなります（#9844 のレビュー）。
     */
    outgoingHint: string;
    undo?: { sessionId: string; snapshot: UiTelemetryReplaySnapshot };
  };
  private sessionTurnCount = 0;
  /**
   * In-flight Stop-hook chains keyed by prompt id. An entry means the last
   * Stop check blocked: `has()` supplies `stop_hook_active`, and the same
   * record owns its count and reasons without a concurrent side query
   * resetting or advancing another prompt's chain.
   *
   * Kept on the client, keyed by prompt id, because a hook-forced
   * continuation that calls a tool comes back through a fresh top-level
   * sendMessageStream call from the caller. That re-entry must reuse the
   * same `prompt_id` to be recognised. Any send that starts an interaction
   * (user query, retry, cron, notification, teammate, goal turn) clears its
   * own id: new input arrived, so the next Stop is not hook-forced. A caller
   * that re-mints the prompt id for the re-entry (the teammate turn in
   * headless mode) therefore starts fresh by design. Entries are also
   * cleared when the stop is allowed, the blocking cap is hit, steer input
   * replaces the turn, or the send exits abnormally.
   *
   * Bounded and LRU-ordered: a continuation whose tool result never returns
   * leaves its id behind until eviction.
   *
   * 日本語
   * プロンプト ID ごとに、実行中の Stop フックのチェーンを追跡します。項目がある場合は直近の Stop 判定がブロックされ、has() で stop_hook_active を設定できます。同じレコードが回数と理由を管理するので、並行する補助クエリによって他のチェーンがリセットされたり進んだりしません。
   * フックが要求した継続でツールを使うと、呼び出し元から新しい最上位の sendMessageStream で戻るため、クライアントがプロンプト ID をキーに保持します。同じ継続として扱うには prompt_id を再利用します。ユーザーの問い合わせ、再試行、cron、通知、チームメイト、ゴールのターンなど、新しい対話を始める送信は、その ID の項目を消します。新しい入力が届いたため、次の Stop はフックの継続ではありません。ヘッドレスのチームメイトなど、再入時にプロンプト ID を発行し直す呼び出し元は、仕様上新しいチェーンから始めます。停止を認めたとき、ブロック回数の上限に達したとき、追加指示でターンが置き換わったとき、送信が異常終了したときも項目を消します。
   * 件数に上限があり、最終利用順に並びます。継続中のツール結果が戻らなければ、ID は追い出されるまで残ります。
   */
  private readonly stopHookChains = new Map<string, StopHookChain>();
  private toolCallCount = 0;
  private skillsModifiedInSession = false;
  private cachedGitStatus: string | null | undefined;
  private readonly surfacedRelevantAutoMemoryPaths = new Set<string>();
  private shutdownRequested = false;
  private readonly settledSteerInputs = new WeakSet<SteerInput>();
  private readonly interactionStartTypes = new Map<string, SendMessageType>();
  private readonly userPromptAdmissions = new WeakMap<
    UserPromptAdmission,
    IssuedUserPromptAdmission
  >();

  private readonly toolCallCap: TurnToolCallCap;
  // Prompt ids claimed by background interactions: concurrent `/btw` side
  // queries, Notification and Teammate sends. The CLI advances the prompt
  // counter for each, so their ids are unique (R6-1/R7-1 root fix). Their
  // ToolResult/Hook/Steer continuations are resubmitted without the background
  // flag, so model-availability ledger membership must exclude the whole
  // interaction by prompt id, not just the first send's messageType. Within a
  // session the id is never reused by a foreground turn (the mint counter
  // advances); a rewind/resume can re-mint a transcript id, but startNewSession
  // clears this set at the session boundary, so a reused id never hits a stale
  // registration. The set is bounded FIFO like stopHookChains, evicting by
  // insertion order (R8-F11); this is safe because a background interaction's
  // continuations drain within its turn, long before 32 newer interactions
  // would evict its id — the bound is not a drain check.
  //
  // 日本語
  // 並行する /btw の補助クエリ、Notification、Teammate など、
  // バックグラウンドの対話に割り当てたプロンプト ID です。
  // CLI は対話ごとにプロンプトのカウンターを進めるため、ID が一意になります（R6-1/R7-1 の修正）。
  // ToolResult、Hook、Steer の継続はバックグラウンドのフラグを付けずに送信し直します。
  // モデル可用性の台帳からは、最初の送信の messageType だけでなく、
  // プロンプト ID で対話全体を除外します。
  // セッション内では発行カウンターが進むため、フォアグラウンドのターンに同じ ID を使いません。
  // 巻き戻しや再開時はトランスクリプトの ID を再発行する場合がありますが、
  // startNewSession がセッションの境界で集合を空にするため、
  // 古い登録には一致しません。集合は stopHookChains と同様に数を制限し、
  // 登録順に追い出します（R8-F11）。
  // バックグラウンドの対話の継続は、32件の新しい対話で ID が追い出される前に、
  // そのターン内で処理されます。この上限は読み出しの完了を検証するためのものではありません。
  private readonly backgroundInteractionPromptIds = new Set<string>();
  // Prompt ids introduced by a flagged concurrent side query. Their tool-result
  // continuations arrive unflagged, so the recorded id — not the flag — is what
  // keeps them from draining the owning turn's pending async hook block. Kept
  // for the client's lifetime: a side query still awaiting its continuation must
  // stay refused even after a new main turn starts, and prompt ids are per-turn
  // unique, so a recorded id is never legitimately reused.
  //
  // 日本語
  // 並行する補助クエリがフラグ付きで登録したプロンプト ID です。
  // ツール結果の継続にはフラグがないので、
  // 記録した ID によって、別のターンの保留中の非同期フックの出力を読み出さないようにします。
  // 補助クエリがまだ継続を待つ場合、新しいメインターンが始まっても拒否する必要があるため、
  // クライアントが生きている間は保持します。プロンプト ID はターンごとに一意で、
  // 記録した ID が通常どおり再利用されることはありません。
  private readonly concurrentSideQueryPromptIds = new Set<string>();
  // Async hook blocks drained by a send that consumed them but never pushed
  // them to history (a pre-send exit or a chat-side pre-push throw). Held here
  // so the next drain-eligible send re-attaches them instead of losing them;
  // settled by the history-push snapshot, never by prompt id (a TUI Retry mints
  // a new id). Re-attachment re-checks the ownership gate.
  //
  // 日本語
  // 送信が取り出したものの、履歴に追加しなかった非同期フックのブロックです。
  // 送信前に処理を終えた場合や、チャット側が履歴へ追加する前に例外を投げた場合に当たります。
  // 内容を失わず、次に読み出せる送信で再添付するためにここへ保持します。
  // 確定は履歴への追加時のスナップショットで判定します。TUI の再試行で新しい ID を発行するため、
  // プロンプト ID は使いません。再添付時は所有者を確認し直します。
  private readonly retainedAsyncHookParts: Array<{ text: string }> = [];
  private lastPromptId: string | undefined = undefined;
  private activeTodoWorkChainPromptId: string | undefined;
  private readonly activeAutomaticTodoWorkChainPromptIds = new Set<string>();
  private lastSentIdeContext: IdeContext | undefined;
  private forceFullIdeContext = true;
  private recentCompletedToolNames: string[] = [];
  private pendingMemoryPrefetch: MemoryPrefetchHandle | undefined;
  private lastDeliveredMemoryTreeRevision: string | undefined;
  private lastSessionStartContext: string | undefined;
  private lastSessionStartSource: SessionStartSource | undefined;
  private announcedDeferredToolNames = new Set<string>();
  // MCP-only subset the model has actually seen via startup or delta reminders.
  // `announcedDeferredToolNames` is broader and exists for deferred tool-search
  // dedup; MCP add/remove deltas need this narrower model-visible set.
  //
  // 日本語
  // 起動時または差分の案内で、実際にモデルに見せた MCP ツールの集合です。
  // announcedDeferredToolNames は遅延ツール検索の重複排除にも使う、より広い集合です。
  // MCP の追加・削除の差分では、モデルに見せた範囲だけが必要です。
  private announcedMcpToolNames = new Set<string>();
  // MCP tools eagerly revealed by the incomplete-bridge fallback below.
  // `rememberAnnouncedDeferredTools` re-seeds `announcedMcpToolNames` from the
  // reminder list — which is `undefined` in that state — so without this set a
  // later disconnect of an eagerly revealed tool would never be announced.
  //
  // 日本語
  // 以下の橋渡しが揃わない場合のフォールバックで、事前に公開した MCP ツールです。
  // rememberAnnouncedDeferredTools は案内の一覧から announcedMcpToolNames を設定し直します。
  // その状態では案内の一覧が undefined なので、この集合がなければ、
  // 事前に公開したツールが後から切断されても通知できません。
  private eagerlyRevealedMcpToolNames = new Set<string>();
  private pendingAddedMcpTools = new Map<string, DeferredToolSummary>();
  private pendingRemovedMcpToolNames = new Set<string>();
  private announcedMcpServerInstructions = new Map<string, string>();
  private pendingMcpServerInstructions = new Map<string, string>();
  private warnedAboutUnreachableEagerTools = false;
  // Dedup state for the per-turn skill/command "now available" delta reminders
  // (drainSkillAndCommandReminders). Keys are "skill:<name>" / "cmd:<name>". The
  // set is seeded on the first drain from the current skills (the startup
  // snapshot already listed them) and reset whenever the startup prelude is
  // rebuilt (startChat), so a resumed/compacted session re-seeds from its fresh
  // snapshot instead of re-announcing — mirrors Claude Code's
  // suppressNextSkillListing / "don't re-inject on compact".
  //
  // 日本語
  // ターンごとに追加されたスキルやコマンドを案内するときの、重複排除の状態です。
  // drainSkillAndCommandReminders から使い、キーは "skill:<name>" または "cmd:<name>" です。
  // 初回の読み出し時には現在のスキルを集合へ設定します。起動時の一覧ですでに案内した内容です。
  // 起動時の前置きが startChat で組み直されるたびにリセットします。
  // 再開・圧縮したセッションでは、新しいスナップショットをもとに初期化し、
  // 同じ項目を再び案内しません。Claude Code の suppressNextSkillListing と同じく、
  // 圧縮時に一覧を再挿入しない挙動です。
  private announcedSkillReminderKeys = new Set<string>();
  private skillRemindersInitialized = false;
  private announcedTurnSkillView?: string;
  private announcedAgentReminderNames = new Set<string>();
  private agentRemindersInitialized = false;

  private static skillEntryKey(e: AvailableSkillEntry): string {
    return e.level !== undefined ? `skill:${e.name}` : `cmd:${e.name}`;
  }

  /**
   * Seeds skill-reminder dedup from the entries actually rendered into the
   * startup snapshot. Mirrors `rememberAnnouncedDeferredTools`: the dedup is
   * seeded from what the model actually SAW, not from whatever happens to be
   * current at the first drain (which may include late-registered MCP
   * prompts/commands the snapshot never listed).
   *
   * 日本語
   * 起動時のスナップショットに実際に描画した項目で、スキル案内の重複排除を初期化します。
   * rememberAnnouncedDeferredTools と同様に、初回読み出し時に存在する項目ではなく、モデルが実際に見た項目を使います。後で登録した MCP のプロンプトやコマンドは、元のスナップショットにない場合があります。
   */
  private seedSkillReminderDedupFromSnapshot(
    snapshotEntries: AvailableSkillEntry[],
  ): void {
    this.announcedSkillReminderKeys = new Set(
      snapshotEntries.map(LlmClient.skillEntryKey),
    );
    this.skillRemindersInitialized = true;
  }

  private async seedAgentReminderDedupFromCurrent(): Promise<void> {
    if (this.config.getExecutionEnvironment?.()) {
      return;
    }
    try {
      const agents = await this.config.getSubagentManager().listSubagents();
      this.announcedAgentReminderNames = new Set(
        agents.map((agent) => agent.name),
      );
      this.agentRemindersInitialized = true;
    } catch (error) {
      debugLogger.warn('seedAgentReminderDedupFromCurrent failed', error);
      this.announcedAgentReminderNames.clear();
      this.agentRemindersInitialized = false;
    }
  }

  /**
   * Promises for pending background memory tasks (dream / extract / skill review).
   * Each promise resolves with a count of memory files touched (0 = nothing written).
   * The TUI consumes these promises; headless waiters snapshot them without
   * transferring ownership.
   *
   * 日本語
   * Dream、抽出、スキルレビューなど、保留中のバックグラウンドのメモリー処理の Promise です。
   * 各 Promise は変更したメモリーファイルの件数で解決し、書き込まなければ0です。TUI はこれらを消費し、ヘッドレスの待機処理は所有権を移さずにスナップショットを取得します。
   */
  private pendingMemoryTaskPromises: Array<Promise<number>> = [];

  /**
   * Timestamp (epoch ms) of the last completed API call.
   * Used to detect idle periods for thinking block cleanup.
   * Starts as null — on the first query there is no prior thinking to clean,
   * so the idle check is skipped until the first API call completes.
   *
   * 日本語
   * 最後に完了した API 呼び出しの時刻です。エポックからのミリ秒で表します。
   * 待機時間を検出し、思考ブロックを後片付けするために使います。初期値は null です。最初の問い合わせでは消去する思考がないため、最初の API 呼び出しが完了するまでは待機時間を確認しません。
   */
  private lastApiCompletionTimestamp: number | null = null;
  /** Cleanup checkpoint for long-running Hook continuations such as /goal. （/goal など長時間続く Hook の継続処理で、後片付けの基準となる時点です。） */
  private lastHookMicrocompactionTimestamp: number | null = null;

  constructor(private readonly config: Config) {
    this.toolCallCap = new TurnToolCallCap(config);
  }

  private compressionObserver?: ChatCompressionObserver;
  private compressionObserverOptions?: ChatCompressionObserverOptions;

  setCompressionObserver(
    observer?: ChatCompressionObserver,
    options?: ChatCompressionObserverOptions,
  ): void {
    this.compressionObserver = observer;
    this.compressionObserverOptions = options;
    this.chat?.setCompressionObserver(observer, options);
  }

  /**
   * Drop the background prompt-id registry on a session swap. The registered
   * Notification/Teammate/side-query ids belong to the outgoing conversation;
   * a resumed transcript can reuse an id, so a stale registration must not
   * exclude a new foreground turn from the ledger (P2).
   *
   * 日本語
   * セッションを切り替えるとき、バックグラウンドのプロンプト ID の台帳を破棄します。
   * 登録済みの Notification、Teammate、補助クエリの ID は切り替え元の会話に属します。再開したトランスクリプトが ID を再利用する場合に、古い登録で新しいフォアグラウンドのターンが台帳から外れないようにします（P2）。
   */
  clearBackgroundInteractionPromptIds(): void {
    this.backgroundInteractionPromptIds.clear();
  }

  async initialize(
    sessionStartSource?: SessionStartSource,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const sessionId = this.config.getSessionId();
    const previousSessionId = this.initializedSessionId;
    this.lastPromptId = sessionId;

    if (this.isInitialized() && this.initializedSessionId === sessionId) {
      return;
    }
    this.interactionStartTypes.clear();

    // Check if we're resuming from a previous session
    //
    // 日本語
    // 以前のセッションを再開しているか確認します。
    const resumedSessionData = this.config.getResumedSessionData();
    const restoreRuntime = this.config.getSessionRestoreRuntime?.();
    if (restoreRuntime) {
      this.armTelemetrySwapUndo(sessionId);
      uiTelemetryService.resetSession(sessionId);
      for (const event of restoreRuntime.uiTelemetryEvents) {
        uiTelemetryService.addReplayedEvent(event, sessionId);
      }
      this.seedRecentCompletedToolNamesFromHistory(restoreRuntime.apiHistory);
      await this.startChat(
        restoreRuntime.apiHistory,
        sessionStartSource ?? SessionStartSource.Resume,
        signal,
      );
      await this.restoreLoadedSkillsFromHistory(restoreRuntime.apiHistory);
      const chat = this.getChat();
      chat.setCompletedToolCallIds(restoreRuntime.completedToolCallIds);
      if (restoreRuntime.resumeTokenCounts) {
        const counts = restoreRuntime.resumeTokenCounts;
        uiTelemetryService.setLastPromptTokenCount(counts.promptTokenCount);
        chat.seedResumeTokenCounts(
          counts.promptTokenCount,
          counts.outputTokenCount,
          counts.isEstimated,
        );
      }
    } else if (resumedSessionData) {
      this.armTelemetrySwapUndo(sessionId);
      const resumeTokenCounts = replayUiTelemetryFromConversation(
        resumedSessionData.conversation,
        this.config.getSessionId(),
      );
      // Convert resumed session to API history format
      // Each ChatRecord's message field is already a Content object
      //
      // 日本語
      // 再開するセッションを API の履歴形式に変換します。
      // 各 ChatRecord の message フィールドはすでに Content オブジェクトです。
      const restored = buildSessionHistoryFromConversation(
        resumedSessionData.conversation,
      );
      const resumedHistory = restored.apiHistory;
      this.seedRecentCompletedToolNamesFromHistory(resumedHistory);
      await this.startChat(
        resumedHistory,
        sessionStartSource ?? SessionStartSource.Resume,
        signal,
      );
      await this.restoreLoadedSkillsFromHistory(resumedHistory);
      const chat = this.getChat();
      chat.setCompletedToolCallIds(restored.completedToolCallIds);
      if (resumeTokenCounts) {
        chat.seedResumeTokenCounts(
          resumeTokenCounts.promptTokenCount,
          resumeTokenCounts.outputTokenCount,
          resumeTokenCounts.isEstimated,
        );
      }

      // Restore attribution state from the last snapshot in the session
      //
      // 日本語
      // セッション最後のスナップショットから帰属情報の状態を復元します。
      this.restoreAttributionFromSession(resumedSessionData.conversation);
    } else {
      if (sessionStartSource !== undefined) {
        await this.startChat(undefined, sessionStartSource, signal);
      } else {
        await this.startChat(undefined, undefined, signal);
      }
    }

    signal?.throwIfAborted();
    // Bind Wall Time only after a successful initialization; replay failure
    // restores the captured clock rather than keeping the incoming session's.
    //
    // 日本語
    // 初期化に成功してから実時間を紐づけます。
    // 履歴の再生が失敗した場合は、切り替え先の時計を保持せず、保存していた時計を復元します。
    if (previousSessionId !== sessionId) {
      const recordedStart =
        restoreRuntime?.conversationStartTime ??
        resumedSessionData?.conversation.startTime;
      const parsedStart = recordedStart ? new Date(recordedStart) : new Date();
      uiTelemetryService.setSessionStartTime(
        Number.isNaN(parsedStart.getTime()) ? new Date() : parsedStart,
        sessionId,
      );
    }
    this.initializedSessionId = sessionId;

    // Clean up stale tool result files from previous sessions (fire-and-forget)
    //
    // 日本語
    // 以前のセッションから残った古いツール結果ファイルを、完了を待たずに後片付けします。
    void cleanupOldToolResults(Storage.getGlobalTempDir(), 24 * 60 * 60 * 1000);
  }

  /**
   * Restore attribution state from the last snapshot in a resumed session.
   *
   * 日本語
   * 再開するセッションの最後のスナップショットから帰属情報を復元します。
   */
  private restoreAttributionFromSession(conversation: {
    messages: Array<{ subtype?: string; systemPayload?: unknown }>;
  }): void {
    // Find the last attribution snapshot in the session
    //
    // 日本語
    // セッションで最後に保存した帰属情報のスナップショットを探します。
    let lastSnapshot: unknown = null;
    for (const msg of conversation.messages) {
      if (
        msg.subtype === 'attribution_snapshot' &&
        msg.systemPayload &&
        typeof msg.systemPayload === 'object' &&
        'snapshot' in msg.systemPayload
      ) {
        lastSnapshot = (msg.systemPayload as { snapshot: unknown }).snapshot;
      }
    }
    if (lastSnapshot && typeof lastSnapshot === 'object') {
      try {
        CommitAttributionService.getInstance().restoreFromSnapshot(
          lastSnapshot as import('../services/commitAttribution.js').AttributionSnapshot,
        );
        debugLogger.debug('Restored attribution state from session snapshot');
      } catch {
        debugLogger.warn('Failed to restore attribution snapshot');
      }
    }
  }

  private async restoreLoadedSkillsFromHistory(
    history: Content[],
  ): Promise<void> {
    const skillTool = this.config.getToolRegistry().getTool(ToolNames.SKILL) as
      | {
          restoreLoadedSkillsFromHistory?: (
            history: Content[],
          ) => void | Promise<void>;
        }
      | undefined;
    await skillTool?.restoreLoadedSkillsFromHistory?.(history);
  }

  async addHistory(content: Content) {
    this.getChat().addHistory(content);
  }

  /**
   * Marks replayed content as already injected. Only for parts another chat
   * already reported (speculation accept); see `LlmChat.markToolResultsInjected`.
   *
   * 日本語
   * 再生する内容を挿入済みとしてマークします。別のチャットがすでに通知した parts だけが対象です。先行実行の採用などが該当します。LlmChat.markToolResultsInjected を参照してください。
   */
  markToolResultsInjected(contents: readonly Content[]): void {
    this.getChat().markToolResultsInjected(contents);
  }

  getChat(): LlmChat {
    if (!this.chat) {
      throw new Error('Chat not initialized');
    }
    return this.chat;
  }

  isInitialized(): boolean {
    return this.chat !== undefined;
  }

  /**
   * Opens a session-swap telemetry transaction for the `/resume` / `/branch`
   * hooks (#9833).
   *
   * Lifetime contract: one call per swap attempt, closed by exactly one
   * {@link commitTelemetrySwap} (the UI swap committed — the replayed history
   * now belongs to the session the user is on) or
   * {@link abortTelemetrySwap} (the swap failed and core rolled back — put
   * the usage aggregate back). The undo is armed lazily by
   * {@link armTelemetrySwapUndo} inside `initialize()`'s replay branches, so
   * it is scoped to the ONE replay this swap performs:
   *
   * - A replay outside any transaction (process-startup `Config.initialize()`,
   *   ACP) arms nothing — there is no owning swap to settle it, and a
   *   process-lived undo would let a much later failed swap restore a
   *   process-start snapshot and wipe everything accrued since.
   * - `initialize()` only replays when its private `initializedSessionId`
   *   differs from the config session id. The hooks cannot see that fact, so
   *   the snapshot is taken here, inside the replay decision, never keyed on
   *   a caller's guess.
   *
   * Serialization: returns false WITHOUT opening when a transaction is
   * already open. Callers MUST abort the swap attempt on a false return
   * (the hooks surface "a session switch is already in progress"). Two
   * concurrent swaps cannot share this single slot: the second open would
   * no-op while both replays mutate the same aggregate, so the first swap's
   * stale settlement would either no-op or restore its snapshot over the
   * second swap's committed state — the double-count / split-brain this
   * transaction exists to close. Nothing else serializes the swaps: the
   * session picker fires them fire-and-forget and no input gate covers
   * them, so this slot is the latch.
   *
   * 日本語
   * /resume と /branch のフックで使う、セッション切り替えのテレメトリートランザクションを開きます（#9833）。
   * 切り替えの試行ごとに一度開き、commitTelemetrySwap または abortTelemetrySwap のどちらか一方で閉じます。UI の切り替えに成功したら、再生した履歴を現在のセッションのものとして確定します。失敗してコアがロールバックした場合は、使用量の集計を復元します。復元の準備は initialize() の再生の分岐内で armTelemetrySwapUndo が行い、今回の切り替えで行った1回の再生に対応します。
   * - プロセス起動時の Config.initialize() や ACP など、トランザクション外の再生は復元を準備しません。確定を行う切り替えの所有者がいないためです。プロセスの間ずっと復元情報を残すと、ずっと後の切り替えの失敗で起動時のスナップショットに戻り、それ以降の使用量が消えます。
   * - initialize() が再生するのは、内部の initializedSessionId が設定のセッション ID と異なる場合だけです。フックはこの条件を参照できないので、呼び出し側の推測には頼らず、再生の判定の中でスナップショットを取得します。
   * すでにトランザクションが開いている場合は、新たに開かず false を返します。呼び出し側は切り替えを中止し、フックはセッション切り替えが進行中であることを表示します。2件が同時に進むと、2件目はトランザクションを開かなくても、再生によって同じ集計を書き換えます。1件目が古い状態を確定すると、何もしない場合や、復元によって2件目の確定済みの状態を上書きする場合があり、二重計上や状態の食い違いが起こります。セッション選択 UI は切り替えの完了を待たず、入力側でも制限しないため、この保留場所によって直列化します。
   */
  beginTelemetrySwap(): boolean {
    if (this.telemetrySwap) {
      if (debugLogger.isEnabled()) {
        debugLogger.debug(
          '[TELEMETRY_SWAP_BEGIN] rejected: a swap is already in progress',
        );
      }
      return false;
    }
    // The hooks call this BEFORE config.startNewSession, so the config
    // session id still names the session the process is on — capture it as
    // the outgoing session now; initializedSessionId may already be stale
    // or cleared by the time the undo arms.
    //
    // 日本語
    // フックは config.startNewSession の前に呼び出します。
    // 設定のセッション ID は現在のセッションを指すため、切り替え元としてここで取得します。
    // 復元を準備する時点までに、initializedSessionId は古くなっているか、
    // 消去されている場合があります。
    this.telemetrySwap = { outgoingHint: this.config.getSessionId() };
    return true;
  }

  isTelemetrySwapInProgress(): boolean {
    return this.telemetrySwap !== undefined;
  }

  /**
   * The swap committed: drop the armed undo without restoring. The replayed
   * history legitimately belongs to the session the user is now on, and a
   * later failed swap must restore ITS OWN pre-swap snapshot, never this one.
   * Safe to call with no transaction open (no-op).
   *
   * 日本語
   * 切り替えが確定したので、復元はせず、準備した取り消し情報を破棄します。
   * 再生した履歴は、ユーザーが現在使っているセッションに属します。後続の切り替えの失敗では、その切り替え自身のスナップショットを復元する必要があります。トランザクションが開いていなくても安全に呼び出せます。その場合は何もしません。
   */
  commitTelemetrySwap(): void {
    const undo = this.telemetrySwap?.undo;
    this.telemetrySwap = undefined;
    if (debugLogger.isEnabled()) {
      debugLogger.debug(
        `[TELEMETRY_SWAP_COMMIT] undo=${undo ? 'dropped' : 'none'} ` +
          `incoming=${undo?.sessionId ?? 'n/a'}`,
      );
    }
  }

  /**
   * The swap failed and core rolled back: restore the usage aggregate (and
   * the two affected session buckets) to the state captured before this
   * swap's replay. Overwrites rather than subtracts, so it stays correct
   * when the rollback's own re-`initialize()` (the `/branch` and `/resume`
   * paths) has already replayed something else on top.
   *
   * Also forgets `initializedSessionId` when it still names the abandoned
   * INCOMING session: undoing the replay without forgetting it would make a
   * retry early-return and never replay, permanently under-counting the
   * session. The clear is an identity check, not the assumption that the
   * undo always names the incoming session — when the swap's forward
   * `initialize()` never ran (e.g. `/branch` fails between
   * `startNewSession(fork)` and `initialize()`), the rollback's own
   * re-initialize arms the undo with the PARENT's id and sets
   * `initializedSessionId` to it. That session is live and correctly
   * initialized; clearing it would make the next `initialize()` of the
   * session the user is already on skip the early return and re-replay its
   * stored telemetry on top of the live aggregate — a permanent
   * double-count. The undo belongs to the outgoing session's own
   * re-initialize exactly when `undo.sessionId` matches the begin-time
   * `outgoingHint` (#9844 review).
   *
   * Safe to call with no transaction open or nothing armed (no-op). Returns
   * whether an undo was applied.
   *
   * 日本語
   * 切り替えが失敗し、コアがロールバックしました。使用量の集計と影響を受けた2つのセッションの集計を、再生前に保存した状態に戻します。
   * 差分を引くのでなく状態を上書きするため、/branch や /resume のロールバック中の再 initialize() が別の記録をさらに再生しても、正しく復元できます。
   * initializedSessionId が切り替えを取りやめた先を指す場合は、その値も消去します。復元後に ID を保持すると、再試行で早期に戻って再生されず、集計が不足したままになります。消去の判定は ID を比較します。取り消し情報が常に切り替え先を指すわけではありません。/branch が startNewSession(fork) と initialize() の間で失敗するなど、最初の initialize() が実行されなかった場合は、ロールバックの再初期化が親の ID で復元を準備し、initializedSessionId を親に設定します。親は現在使用中で初期化も済んでいます。値を消すと、同じセッションを次に initialize() するときに早期リターンせず、保存済みのテレメトリーを現在の集計に重ねて再生し、二重計上になります。undo.sessionId と開始時の outgoingHint が一致すれば、取り消し情報は切り替え元の再初期化によるものです（#9844 のレビュー）。
   * トランザクションが開いていない場合や、取り消しの準備がない場合は何もしません。復元を行ったかどうかを返します。
   */
  abortTelemetrySwap(): boolean {
    const swap = this.telemetrySwap;
    this.telemetrySwap = undefined;
    if (debugLogger.isEnabled()) {
      debugLogger.debug(
        `[TELEMETRY_SWAP_ABORT] undo=${swap?.undo ? 'applied' : 'none'} ` +
          `incoming=${swap?.undo?.sessionId ?? 'n/a'} ` +
          `outgoing=${swap?.undo?.snapshot.outgoingSessionId ?? 'n/a'}`,
      );
    }
    if (!swap?.undo) return false;
    uiTelemetryService.restoreFromReplaySnapshot(swap.undo.snapshot);
    if (
      swap.undo.sessionId !== swap.outgoingHint &&
      this.initializedSessionId === swap.undo.sessionId
    ) {
      this.initializedSessionId = undefined;
    }
    return true;
  }

  /**
   * Arms the undo for the replay the current `initialize()` call is about to
   * perform. Called only by the replay branches; a fresh-start `initialize()`
   * replays nothing, and an undo armed there would outlive the transaction.
   *
   * `??=` on the undo: within one swap only the FIRST replay's pre-state is
   * the correct restore point — on the `/branch` rollback the re-initialize
   * of the parent runs while the failed swap's undo is still outstanding.
   * No-ops when no transaction is open (replay outside a swap).
   *
   * The snapshot also covers the session the process is currently on — the
   * one a failed swap rolls back to. That is the transaction's
   * `outgoingHint`, captured at open time, NOT `initializedSessionId`: an
   * earlier failed swap's abort clears `initializedSessionId`, so keying on
   * it would snapshot no outgoing bucket and the rollback's re-initialize
   * would wipe the live session's never-persisted state. The `/branch`
   * rollback re-initializes that session, and the re-initialize's
   * `resetSession` wipes its live bucket — only what the transcript persists
   * comes back (skill invocations never do), so the undo must put the
   * captured bucket back.
   *
   * 日本語
   * 現在の initialize() が実行する再生の取り消しを準備します。再生を行う分岐だけが呼びます。新規起動は再生しないため、そこで準備するとトランザクションの有効期間を超えて残ります。
   * 取り消し情報は ??= で設定します。1度の切り替えで正しい復元先になるのは、最初の再生より前の状態だけです。/branch のロールバックでは、取り消しがまだ保留の状態で親を再初期化します。トランザクションが開いていない再生では何もしません。
   * スナップショットには、切り替えに失敗した場合に戻る元のセッションも含めます。開始時の outgoingHint を使います。前の切り替えの中断で initializedSessionId が消えていると、その ID では切り替え元の集計を保存できません。/branch のロールバック時に元セッションを再初期化すると、resetSession が現在の集計を消去します。トランスクリプトに保存した内容しか復元されず、スキル呼び出しなどの未保存の状態が消えるため、取り消し処理は保存した集計全体を戻す必要があります。
   */
  private armTelemetrySwapUndo(sessionId: string): void {
    if (!this.telemetrySwap || this.telemetrySwap.undo) return;
    const outgoing =
      this.telemetrySwap.outgoingHint ?? this.initializedSessionId;
    this.telemetrySwap.undo = {
      sessionId,
      snapshot: uiTelemetryService.snapshotForReplay(sessionId, outgoing),
    };
    if (debugLogger.isEnabled()) {
      debugLogger.debug(
        `[TELEMETRY_SWAP_ARM] incoming=${sessionId} ` +
          `outgoing=${outgoing ?? 'n/a'}`,
      );
    }
  }

  getHistory(curated: boolean = false): Content[] {
    return this.getChat().getHistory(curated);
  }

  getHistoryShallow(curated: boolean = false): Content[] {
    const chat = this.getChat();
    return chat.getHistoryShallow?.(curated) ?? chat.getHistory(curated);
  }

  getHistoryForForkWindow(): Content[] {
    return this.getChat().getHistoryForForkWindow();
  }

  getHistoryTail(count: number, curated: boolean = false): Content[] {
    return this.getChat().getHistoryTail(count, curated);
  }

  recordTrustedUserAnswers(
    callId: string,
    questions: readonly TrustedUserAnswerQuestion[],
    answers: unknown,
  ): boolean {
    return this.trustedUserAnswers.record(callId, questions, answers);
  }

  getTrustedUserAnswers(): TrustedUserAnswerSnapshot {
    return this.trustedUserAnswers.snapshot();
  }

  private getHistoryTailShallow(
    count: number,
    curated: boolean = false,
  ): Content[] {
    const chat = this.getChat();
    return (
      chat.getHistoryTailShallow?.(count, curated) ??
      chat.getHistoryTail?.(count, curated) ??
      chat.getHistory(curated).slice(-count)
    );
  }

  private peekLastHistoryEntry(): Content | undefined {
    const chat = this.getChat();
    return chat.peekLastHistoryEntry?.() ?? chat.getHistory().at(-1);
  }

  private getHistoryLength(): number {
    const chat = this.getChat();
    return chat.getHistoryLength?.() ?? chat.getHistory().length;
  }

  /**
   * Applies a `propose_goal` approval at the true end of the turn that made it.
   *
   * Only when the model has stopped calling tools, and only in the turn
   * that parked it (matched by prompt id): a proposal made mid-turn stays
   * parked through the tool-result continuations, because creating the Goal
   * earlier would leave those continuations without a permit. Tail
   * continuations keep the proposal parked until their final boundary. An
   * aborted turn drops the approval instead of starting a loop the user just
   * cancelled; an abort during dispatch pauses the new Goal.
   * Host-supported sessions settle after classifying their own protective
   * exits, so core must leave their single-take proposal latch untouched.
   *
   * 日本語
   * propose_goal の承認を、提案を出したターンが実際に終了するときに適用します。
   * モデルがツールを呼ばなくなり、プロンプト ID が提案を保留したターンと一致することが条件です。途中で提案を出しても、ツール結果の継続中は保留します。先にゴールを作ると、継続処理に必要な permit がありません。末尾の継続も最終境界まで保留を維持します。ターン中断時は、ユーザーが取り消したループを始めないよう承認を破棄します。ディスパッチ中に中断した場合は、新しいゴールを一時停止します。
   * ホストが対応するセッションでは、独自の保護による終了を分類してから提案を確定するため、コアは一度だけ受け取れる提案に触れません。
   */
  /**
   * Drops the turn's parked Goal proposal when the send ends abnormally. A
   * host that settles proposals itself takes it when its turn ends, so it can
   * still report that the Goal did not start.
   *
   * 日本語
   * 送信が異常終了した場合、そのターンに保留されたゴール提案を破棄します。
   * ホストが提案を確定する場合はターン終了時に取得し、ゴールが始まらなかったことを報告できます。
   */
  private dropUnsettledGoalProposal(promptId: string): void {
    if (this.config.getGoalProposalHostSupported?.()) return;
    this.config.takePendingGoalProposal?.(promptId);
  }

  private async settlePendingGoalProposal(
    turnEnded: boolean,
    signal: AbortSignal,
    loadGoalRuntime: (required: boolean) => Promise<GoalRuntime | undefined>,
    turnKey: string,
    reportFailure: (message: string) => void,
  ): Promise<void> {
    if (this.config.getGoalProposalHostSupported?.()) return;
    const take = this.config.takePendingGoalProposal;
    if (typeof take !== 'function') return;
    if (!turnEnded && !signal.aborted) return;
    const proposal = take.call(this.config, turnKey);
    if (!proposal) return;
    if (signal.aborted) return;
    const runtime = await loadGoalRuntime(false);
    if (!runtime) {
      debugLogger.debug(
        'Dropping an approved Goal proposal: the Goal runtime is unavailable',
      );
      reportFailure(formatProposeGoalRecoveryFailed(proposal.objective));
      return;
    }
    if (signal.aborted) return;
    const result = await applyPendingGoalProposal(runtime, proposal);
    if (
      (signal.aborted || proposal.approvalSignal?.aborted) &&
      result.applied
    ) {
      try {
        await runtime.dispatch({
          action: 'pause',
          expectedGoalId: result.goal.goalId,
          expectedRevision: result.goal.revision,
          reason: GOAL_PAUSE_REASON_USER_INTERRUPT,
        });
      } catch (error) {
        debugLogger.warn(
          'Failed to pause a Goal applied during cancellation',
          error,
        );
      }
      return;
    }
    if (!result.applied) {
      debugLogger.debug(`Dropping an approved Goal proposal: ${result.reason}`);
      reportFailure(
        result.kind === 'changed'
          ? result.reason
          : formatProposeGoalRecoveryFailed(proposal.objective),
      );
    }
  }

  private getLastModelMessageText(): string | undefined {
    const chat = this.getChat();
    if (chat.getLastModelMessageText) {
      return chat.getLastModelMessageText();
    }
    const history = chat.getHistoryShallow?.() ?? chat.getHistory();
    for (let i = history.length - 1; i >= 0; i--) {
      const message = history[i];
      if (message?.role !== 'model') continue;
      const text =
        message.parts
          ?.filter(
            (part): part is { text: string } =>
              typeof part.text === 'string' && !part.thought,
          )
          .map((part) => part.text)
          .join('') ?? '';
      return text || undefined;
    }
    return undefined;
  }

  /**
   * Fire-and-forget StopFailure hook for loop-detection early returns.
   * Matches the detached pattern used by the CLI's API-error path
   * (use-llm-stream.ts) — output and errors are ignored.
   *
   * 日本語
   * ループ検出で早期に戻る場合は、完了を待たずに StopFailure フックを実行します。
   * CLI の API エラー経路（use-llm-stream.ts）と同じ独立した処理で、出力やエラーは無視します。
   */
  private fireLoopDetectedStopFailure(loopType: string | null): void {
    if (this.config.getDisableAllHooks()) return;
    const hookSystem = this.config.getHookSystem();
    if (!hookSystem || !this.config.hasHooksForEvent('StopFailure')) return;
    hookSystem
      .fireStopFailureEvent('loop_detected', loopType ?? undefined)
      .catch((err) => {
        debugLogger.warn(`StopFailure hook failed: ${err}`);
      });
  }

  /**
   * Walk-only accessor for the set of `functionResponse.id` strings in
   * raw history. Callers that only need the dedup id set (notably
   * `useLlmStream.handleCompletedTools`) MUST prefer this over
   * {@link getHistory}, which deep-clones the entire conversation via
   * `structuredClone` on every call. On long sessions with sizable
   * tool outputs the clone is a multi-millisecond hit on the React UI
   * thread; running it on every tool-completion batch caused visible
   * frame drops during streaming. See
   * `LlmChat.getHistoryFunctionResponseIds` for the implementation.
   *
   * 日本語
   * 元の履歴を走査し、functionResponse.id の文字列の集合を取得します。
   * useLlmStream.handleCompletedTools など重複排除用の ID 集合だけが必要な場合は、getHistory よりこちらを使います。getHistory は毎回 structuredClone で会話全体を深くコピーします。
   * 大きなツール出力を含む長いセッションでは React の UI スレッドが数ミリ秒止まり、ツール完了の各バッチで行うとストリーミング中に目に見えて描画が遅れました。実装は LlmChat.getHistoryFunctionResponseIds を参照してください。
   */
  getHistoryFunctionResponseIds(): Set<string> {
    return this.getChat().getHistoryFunctionResponseIds();
  }

  /**
   * Ids answered by a synthesized orphan-repair placeholder. See
   * `LlmChat.getSynthesizedRepairCallIds`; called per tool-completion
   * batch alongside {@link getHistoryFunctionResponseIds}.
   *
   * 日本語
   * 対応する結果がない呼び出しを補うため、仮の応答を返した ID です。
   * LlmChat.getSynthesizedRepairCallIds を参照してください。ツール完了の各バッチで getHistoryFunctionResponseIds と一緒に呼び出します。
   */
  getSynthesizedRepairCallIds(): Set<string> {
    return this.getChat().getSynthesizedRepairCallIds();
  }

  /**
   * Swap a synthesized orphan-repair placeholder for the tool's real
   * response parts. See `LlmChat.replaceSynthesizedToolResponse`.
   *
   * 日本語
   * 対応の欠落を補うために作った仮の応答を、ツールからの実際の応答 parts に置き換えます。
   * LlmChat.replaceSynthesizedToolResponse を参照してください。
   */
  replaceSynthesizedToolResponse(callId: string, realParts: Part[]): boolean {
    return this.getChat().replaceSynthesizedToolResponse(callId, realParts);
  }

  /**
   * Walk-only accessor for the handled tool-call id → (name, args)
   * fingerprint map used by duplicate provider-id replay detection. Same
   * no-clone rationale as {@link getHistoryFunctionResponseIds}. See
   * `LlmChat.getHistoryToolCallFingerprints` for the implementation.
   *
   * 日本語
   * 処理済みのツール呼び出し ID を名前と引数のフィンガープリントに対応づけるマップを、コピーせずに走査して取得します。
   * プロバイダー ID の重複した再送を検出するために使います。コピーを避ける理由は getHistoryFunctionResponseIds と同じです。実装は LlmChat.getHistoryToolCallFingerprints を参照してください。
   */
  getHistoryToolCallFingerprints(
    onlyCallIds?: ReadonlySet<string>,
  ): Map<string, string> {
    return this.getChat().getHistoryToolCallFingerprints(onlyCallIds);
  }

  /**
   * Pop orphaned trailing user entries from the in-memory chat history.
   * Used by:
   *   - The Retry submit path (sendMessageStream below), which drops a
   *     prior failed attempt before re-sending.
   *   - The auto-restore-on-cancel flow in AppContainer, which rewinds
   *     a user prompt out of the UI transcript and the disk-backed
   *     ↑-history; this is the third place the cancelled prompt lives.
   *     Without calling this from auto-restore, the next request's wire
   *     payload would carry two consecutive user turns — the cancelled
   *     one and the new one — and the model would see context the user
   *     thought had been undone.
   *
   * 日本語
   * メモリー内のチャット履歴から、対応する応答のない末尾のユーザー項目を取り除きます。
   * - 下の sendMessageStream の再試行送信では、再送前に前回の失敗した試行を取り除きます。
   * - AppContainer のキャンセル時の自動復元では、UI のトランスクリプトとディスク上の上矢印で参照する履歴からユーザープロンプトを巻き戻します。メモリー内の履歴はキャンセルしたプロンプトが残る3つ目の場所です。
   * ここも巻き戻さなければ、次回はキャンセルしたターンと新しいターンの2つが連続して送信され、ユーザーが取り消したはずの文脈をモデルが参照します。
   */
  stripOrphanedUserEntriesFromHistory(rearmWorkflowMode = false): Content[] {
    const chat = this.getChat();
    const before = chat.getHistoryLength();
    const strippedEntries = chat.stripOrphanedUserEntriesFromHistory();
    const after = chat.getHistoryLength();
    if (after >= before) {
      // Nothing to strip — leave caches and IDE context alone.
      //
      // 日本語
      // 取り除く項目がないので、キャッシュと IDE のコンテキストは変更しません。
      return strippedEntries;
    }
    this.trustedUserAnswers.clear();
    // Retry replays removed notices; cancellation discards them.
    //
    // 日本語
    // 再試行では取り除いた通知を再生し、キャンセルでは破棄します。
    if (
      rearmWorkflowMode &&
      strippedEntries.some((entry) =>
        entry.parts?.some((part) =>
          part.text?.startsWith('<system-reminder>\nWorkflow mode '),
        ),
      )
    ) {
      this.config.resetWorkflowModeContext();
    }
    // Stripped trailing user entries can include read_file
    // functionResponses from a failed-then-retried request. The
    // FileReadCache would still record those reads, so the retry's
    // re-issued Read could hit the file_unchanged placeholder while
    // the model has nothing to fall back on. Clear to be safe.
    //
    // 日本語
    // 除去した末尾のユーザー項目に、失敗して再試行したリクエストの
    // read_file の functionResponse が含まれる場合があります。
    // FileReadCache には読み取りが残るため、
    // 再試行で同じファイルを読み取ると file_unchanged が返り、
    // モデルは元の内容を参照できません。この状態を避けるためキャッシュを消去します。
    debugLogger.debug(
      `[FILE_READ_CACHE] clear after stripOrphanedUserEntriesFromHistory(prev=${before}, new=${after})`,
    );
    this.config.getFileReadCache().clear();
    this.config
      .getMemoryManager()
      .restoreMemoryBodiesPresentInHistory(
        collectResidentMemoryBodies(this.getHistoryShallow()),
      );
    // Same rewind hazard as setHistory: the stripped entries may have
    // carried the complete-tree router prompt.
    //
    // 日本語
    // setHistory と同様の巻き戻しの問題です。取り除いた項目には
    // ルーターのツリー全体を示すプロンプトが含まれていた可能性があります。
    this.lastDeliveredMemoryTreeRevision = undefined;
    // The stripped user turn may have carried the IDE context (open files,
    // workspace state) that `lastSentIdeContext` advanced past. Without
    // forcing a resend, the next request would either skip IDE context
    // entirely or send only a diff against a now-removed baseline. Match
    // the invalidation `setHistory()` / `truncateHistory()` already do.
    //
    // 日本語
    // 取り除いたユーザーターンは、開いているファイルやワークスペースの状態など、
    // lastSentIdeContext が送信済みとして扱う IDE コンテキストを持っていた場合があります。
    // 再送を強制しないと、次の要求で IDE コンテキストがまったく送られないか、
    // 削除した基準との差分だけが送られます。
    // setHistory() と truncateHistory() の既存の無効化処理と挙動を揃えます。
    this.forceFullIdeContext = true;
    return strippedEntries;
  }

  /**
   * Synthesize a `functionResponse` for every dangling `model[functionCall]`
   * in chat history whose corresponding tool_result never landed. Inverse of
   * {@link stripOrphanedUserEntriesFromHistory}, which only handles trailing
   * `user` entries.
   *
   * This `LlmClient` method is the resume-path entry point — called once
   * from {@link startChat} after the transcript loads, covering `--resume`
   * of a session that crashed between a partial-tool_use push and the
   * tool's eventual completion.
   *
   * The other two coverage points (Retry submit path after
   * `stripOrphanedUserEntriesFromHistory`, and the defensive pass at the
   * start of every UserQuery / Cron send) live one layer down inside
   * `LlmChat.sendMessageStream` and call the standalone
   * `repairOrphanedToolUseTurns(history)` function directly — they don't
   * route through this wrapper. Anyone tracing the repair-pass coupling
   * between the client and chat layers should follow that path
   * separately rather than expect everything to funnel through here.
   *
   * Synthesizes an `error` `functionResponse`. The React tool scheduler
   * (`useLlmStream.handleCompletedTools`) MUST dedupe by `callId` against
   * the live history before submitting its own `tool_result` — otherwise a
   * late real result lands as a second `user[tool_result]` block (orphan
   * because the synthetic already consumed the matching `tool_use`).
   * When the late result's placeholder is one of these synthesized
   * responses the scheduler instead replaces it in place
   * (`replaceSynthesizedToolResponse`) so the model sees the real output.
   *
   * 日本語
   * チャット履歴に model[functionCall] が残り、それに対応する tool_result が到着していない場合に、functionResponse を補います。末尾の user 項目を処理する stripOrphanedUserEntriesFromHistory と対になる処理です。
   * これは LlmClient のセッション再開時の入口です。トランスクリプトを読み込んだ後、startChat が一度呼びます。一部の tool_use を履歴へ追加してからツールが完了する前にクラッシュしたセッションの --resume に対応します。
   * 再試行送信時の stripOrphanedUserEntriesFromHistory の後と、毎回の UserQuery または Cron の開始時でも欠落を確認します。その2箇所は LlmChat.sendMessageStream から独立した repairOrphanedToolUseTurns(history) を直接呼びます。クライアントとチャットの補修経路を調べる場合は、それらも別に参照してください。
   * error を持つ仮の functionResponse を作ります。React のツールスケジューラーである useLlmStream.handleCompletedTools は、自身の tool_result を送信する前に呼び出し ID を現在の履歴と照合して重複を除きます。そうしないと仮の応答がすでに tool_use と対応済みなので、遅れて届く本物の結果が対応のない2番目の user[tool_result] になります。遅れて届いた結果に対応する仮の応答があれば、replaceSynthesizedToolResponse でその位置に置き換え、モデルに実際の出力を渡します。
   */
  repairOrphanedToolUseTurnsInHistory(
    reason?: string,
    options?: RepairOrphanedToolUseOptions,
  ): {
    injected: Array<{ callId: string; name: string }>;
    droppedDuplicates: Array<{ callId: string; name: string }>;
  } {
    const result = this.getChat().repairOrphanedToolUseTurns(reason, options);
    if (result.injected.length > 0) {
      debugLogger.warn(
        `[REPAIR] Synthesized ${result.injected.length} functionResponse(s) ` +
          `for dangling tool_use(s): ${result.injected
            .map((e) => `${e.name}(${e.callId})`)
            .join(', ')}`,
      );
    }
    if (result.droppedDuplicates.length > 0) {
      // Surface the duplicate-cleanup pass so investigators tracing
      // a dedup-drop log have a breadcrumb pointing back to the
      // repair function. Without this a duplicate-only repair (no
      // synthesis, no hoist) leaves zero diagnostic trail and a
      // future callId-collision bug would silently delete the
      // wrong fr.
      //
      // 日本語
      // 重複を除去したことをログに残します。
      // 重複を捨てた記録から、
      // 補修関数の実行をたどれるようにするためです。
      // 合成や移動を行わず重複だけを除いた場合も、診断の手がかりが必要です。
      // 将来 callId が衝突する不具合が起きたとき、
      // 誤った functionResponse を通知なしに削除したことを追跡できます。
      debugLogger.warn(
        `[REPAIR] Dropped ${result.droppedDuplicates.length} duplicate ` +
          `functionResponse(s) for callId(s): ${result.droppedDuplicates
            .map((e) => `${e.name}(${e.callId})`)
            .join(', ')}`,
      );
    }
    return result;
  }

  setHistory(history: Content[]) {
    this.trustedUserAnswers.clear();
    this.getChat().setHistory(history);
    this.config.resetWorkflowModeContext();
    // Replacing history wholesale drops any prior read_file tool
    // results the FileReadCache still believes the model has seen.
    // Without clearing, a follow-up Read of an unchanged file would
    // return the file_unchanged placeholder for bytes that no longer
    // exist in the new history.
    //
    // 日本語
    // 履歴全体を置き換えると、FileReadCache がモデルに配信済みとみなしている
    // 過去の read_file の結果がなくなります。
    // キャッシュを消去しなければ、変更のないファイルを次に読み取ると、
    // 新しい履歴に存在しない内容に対して
    // file_unchanged を返すことになります。
    debugLogger.debug('[FILE_READ_CACHE] clear after setHistory');
    this.config.getFileReadCache().clear();
    this.config
      .getMemoryManager()
      .restoreMemoryBodiesPresentInHistory(
        collectResidentMemoryBodies(history),
      );
    // The new history may no longer contain the turn that carried the
    // complete-tree router prompt; keeping the delivered revision would
    // suppress its re-delivery for the rest of the session. Re-delivery is
    // idempotent — the router header states it replaces any older tree.
    //
    // 日本語
    // 新しい履歴には、ルーターのツリー全体を示すプロンプトを送ったターンがない場合があります。
    // 配信したリビジョンを保持すると、
    // 残りのセッションで再配信されません。再配信は冪等です。
    // ルーターの先頭には、それ以前のツリーを置き換える旨を記載しています。
    this.lastDeliveredMemoryTreeRevision = undefined;
    // The active-todo reminder describes the discarded timeline: clear it and
    // its chain so the next turn cannot continue work the restore removed.
    //
    // 日本語
    // 進行中の Todo の案内は破棄した履歴を指します。
    // 作業チェーンとともに消去し、次のターンが復元で取り除いた作業を続けないようにします。
    this.activeTodoWorkChainPromptId = undefined;
    this.config.clearActiveTodoReminders();
    // A restore/rewind rewrites the timeline the parked cadence snapshot was
    // cut from; replaying it at close would fork turns this history no longer
    // holds.
    //
    // 日本語
    // 復元や巻き戻しは、一時保存した定期スナップショットの元になった履歴を変更します。
    // 終了時にそのスナップショットを再生すると、現在の履歴にないターンから分岐してしまいます。
    // ウィンドウの制約を守ります。
    this.config
      .getMemoryManager()
      .invalidatePendingExtract(this.config.getSessionId());
    this.forceFullIdeContext = true;
  }

  truncateHistory(keepCount: number) {
    // Use the O(1) length getter rather than getHistory() — the latter
    // structuredClone's the entire history just to read .length, which
    // gets expensive in long-running sessions.
    //
    // 日本語
    // 定数時間で長さを取れるゲッターを使います。
    // getHistory() は .length を読むだけでも structuredClone で履歴全体を複製するため、
    // 長く続くセッションでは負荷が大きくなります。
    const prevLen = this.getChat().getHistoryLength();
    this.getChat().truncateHistory(keepCount);
    // Decide whether to invalidate based on the *actual* post-truncate
    // length, not on the keepCount argument. Comparing keepCount alone
    // misses pathological inputs (e.g. NaN: slice(0, NaN) returns [],
    // emptying history, but `NaN < prevLen` is false and would skip
    // the clear, reintroducing the file_unchanged placeholder bug).
    //
    // 日本語
    // 無効化の要否は、切り詰めた後の実際の長さで決めます。
    // keepCount だけで比較すると特殊な入力を見落とします。
    // たとえば slice(0, NaN) は [] を返して履歴を空にしますが、
    // NaN < prevLen は false なので、キャッシュの消去が省かれます。
    // その結果、file_unchanged の問題が再発します。
    const newLen = this.getChat().getHistoryLength();
    if (newLen < prevLen) {
      this.config.resetWorkflowModeContext();
      this.trustedUserAnswers.clear();
      debugLogger.debug(
        `[FILE_READ_CACHE] clear after truncateHistory(keep=${keepCount}, prev=${prevLen}, new=${newLen})`,
      );
      this.config.getFileReadCache().clear();
      this.config
        .getMemoryManager()
        .restoreMemoryBodiesPresentInHistory(
          collectResidentMemoryBodies(this.getHistoryShallow()),
        );
      // Same rewind hazard as setHistory: the truncated entries may have
      // carried the complete-tree router prompt.
      //
      // 日本語
      // setHistory と同じ巻き戻しの問題です。切り詰めた項目には
      // ルーターのツリー全体を示すプロンプトが含まれていた可能性があります。
      this.lastDeliveredMemoryTreeRevision = undefined;
      // A rewind discards the timeline the active-todo reminder described:
      // clear it and its chain so the next turn starts fresh instead of
      // continuing work that was rewound away.
      //
      // 日本語
      // 巻き戻しで、進行中の Todo の案内が参照していた履歴がなくなります。
      // 案内と作業チェーンを消去し、
      // 次のターンで取り除いた作業を続けず、新しく始められるようにします。
      this.activeTodoWorkChainPromptId = undefined;
      this.config.clearActiveTodoReminders();
      // Same rewind hazard for the parked cadence snapshot: its history is the
      // one this truncation just discarded.
      //
      // 日本語
      // 一時保存した定期スナップショットも、同じ巻き戻しの影響を受けます。
      // スナップショットの履歴は、今回の切り詰めで破棄したものです。
      this.config
        .getMemoryManager()
        .invalidatePendingExtract(this.config.getSessionId());
    }
    this.forceFullIdeContext = true;
  }

  async setTools(options: { skipHistoryReveal?: boolean } = {}): Promise<void> {
    if (!this.isInitialized()) {
      return;
    }

    const toolRegistry = this.config.getToolRegistry();
    await toolRegistry.warmAll();
    const codeModeOnly = this.config.getToolMode?.() === ToolMode.CodeModeOnly;
    const deferredSummary = toolRegistry.getDeferredToolSummary();
    // Progressive MCP discovery registers tools after a resumed chat has
    // already been constructed. Re-scan the live history here so historical
    // MCP calls reveal their newly registered schemas before declarations are
    // refreshed. setTools() is shared by interactive and headless refreshes.
    //
    // 日本語
    // MCP の段階的な探索は、再開チャットの構築後にツールを登録する場合があります。
    // 現在の履歴をここでもう一度走査し、
    // 過去の MCP 呼び出しで使ったツールの新しいスキーマを、宣言の更新前に公開します。
    // setTools() は対話モードとヘッドレスの更新で共有します。
    if (!codeModeOnly && !options.skipHistoryReveal) {
      this.revealDeferredToolsReferencedInHistory(deferredSummary, () =>
        this.getHistoryShallow(),
      );
    }
    const deferredTools = this.resolveDeferredToolsForReminder(deferredSummary);
    const toolDeclarations = toolRegistry.getFunctionDeclarations();
    // Some providers reject an empty tool list; offer none instead.
    //
    // 日本語
    // 空のツールリストを拒否するプロバイダーがあるため、その場合はツール自体を渡しません。
    const tools: Tool[] = toolDeclarations.length
      ? [{ functionDeclarations: toolDeclarations }]
      : [];
    this.getChat().setTools(tools);
    this.config.refreshWorkflowMode();
    this.queueAddedMcpToolsReminder(deferredTools ?? []);
    this.queueMcpServerInstructionsReminder(
      toolRegistry.getMcpServerInstructions(),
    );
    recordStartupEvent('gemini_tools_updated', {
      toolCount: toolDeclarations.length,
      deferredCount: deferredTools?.length ?? 0,
    });
  }

  /**
   * Signal that shutdown is imminent. Subsequent calls to background memory
   * tasks (extract, dream, skill review) will be skipped so the process can
   * exit cleanly without spawning new work.
   *
   * 日本語
   * 間もなくシャットダウンすることを通知します。
   * 以降のバックグラウンドのメモリータスク（抽出、Dream、スキルレビュー）は開始せず、プロセスが新しい作業を残さず終了できるようにします。
   */
  requestShutdown(): void {
    this.shutdownRequested = true;
    this.cancelPendingMemoryPrefetch('shutdown');
    this.config.getMemoryManager().cancelMigrations?.();
  }

  /**
   * Abort and release the pending auto-memory prefetch in one step.
   * Safe to call when no prefetch is pending — does nothing. Centralises
   * the abort-then-clear idiom so every cleanup path (resetChat, early
   * returns, finally) cannot half-fix one without the other.
   *
   * If the handle has already settled (recall completed but consume point
   * hadn't run yet), the settled result is discarded — logged at debug so
   * operators can diagnose missing-memory scenarios.
   *
   * 日本語
   * 保留中の自動メモリーの先行検索を中断し、ハンドルを一度に解放します。保留中の検索がなければ何もしません。
   * 中断してから消去する処理をここにまとめ、resetChat、早期リターン、finally などのどの終了経路でも、片方だけを行うことがないようにします。
   * 検索は完了したものの結果を使う処理がまだ実行されていない場合は、確定した検索結果を破棄します。メモリーが届かない理由を運用者が確認できるよう、デバッグログに記録します。
   */
  private logMemoryPrefetchDelivery(
    handle: MemoryPrefetchHandle,
    deliveryPoint: MemoryRecallDeliveryPoint,
    result: RelevantAutoMemoryPromptResult,
    discardReason?: MemoryRecallDiscardReason,
    defer = false,
  ): MemoryRecallDeliveryEvent | undefined {
    if (handle.terminalLogged) return undefined;
    handle.terminalLogged = true;
    const event = new MemoryRecallDeliveryEvent({
      phase: result.selectorSkipped ? 'fast' : 'refined',
      delivery_point: deliveryPoint,
      discard_reason: discardReason,
      strategy: result.strategy,
      docs_selected: result.selectedDocs.length,
      latency_ms: Date.now() - handle.firedAt,
      router_delivered:
        'deliveredTreeRevision' in result &&
        result.deliveredTreeRevision !== undefined,
    });
    if (!defer) logMemoryRecallDelivery(this.config, event);
    return event;
  }

  private discardPreparedMemoryRecallDelivery(
    event: MemoryRecallDeliveryEvent,
  ): void {
    logMemoryRecallDelivery(
      this.config,
      new MemoryRecallDeliveryEvent({
        phase: event.phase,
        delivery_point: 'discarded',
        discard_reason: 'no_safe_delivery_point',
        strategy: event.strategy,
        docs_selected: event.docs_selected,
        latency_ms: event.latency_ms,
        // A discard means the prepared router block never committed and will
        // be re-sent next turn, so the clone has to carry what the prepared
        // event measured. Dropping it would let the constructor's `?? false`
        // record "not router-delivered" on exactly the path this attribute
        // exists to distinguish.
        //
        // 日本語
        // 破棄した場合、準備したルーターのブロックは確定せず、次のターンで再送します。
        // そのため、コピーには準備時のイベントで計測した値を持たせます。
        // 値を落とすとコンストラクターの ?? false が、
        // まさにこの属性で区別したい経路を
        // 「ルーターを配信していない」と記録してしまいます。
        router_delivered: event.router_delivered,
      }),
    );
  }

  private logMemoryPrefetchDiscard(
    handle: MemoryPrefetchHandle,
    discardReason: MemoryRecallDiscardReason,
  ): void {
    const result = handle.result ?? EMPTY_RELEVANT_AUTO_MEMORY_RESULT;
    // A settled result whose every document the fast phase already injected
    // was not lost, whatever ended the turn — most often a tool-free turn
    // reaching `no_safe_delivery_point`. Reporting those under the
    // cancellation reason would inflate the "memory never reached the model"
    // bucket with turns that did get it, so apply the same rule the
    // ToolResult consume point uses. A partial overlap still reports the
    // cancellation reason: the documents outside `fastDeliveredRefs`
    // genuinely had no delivery point.
    //
    // 日本語
    // 確定した結果の文書をすべて速報で挿入済みなら、ターンの終了理由にかかわらず、結果は失われていません。
    // 多くの場合はツールを呼ばないターンで
    // no_safe_delivery_point に達します。キャンセルとして集計すると、
    // 実際には届いたターンも「メモリーがモデルに届かなかった」側に数えます。
    // そのため ToolResult で結果を使う場合と同じ規則を適用します。
    // 一部の文書だけが重複した場合は、引き続きキャンセルの理由を報告します。
    // fastDeliveredRefs に含まれない文書には、
    // 実際に配信できる時点がなかったためです。
    const everyDocAlreadyDelivered =
      result.selectedDocs.length > 0 &&
      result.selectedDocs.every((doc) =>
        handle.fastDeliveredRefs.has(toAutoMemoryRef(doc)),
      );
    this.logMemoryPrefetchDelivery(
      handle,
      'discarded',
      result,
      everyDocAlreadyDelivered ? 'already_delivered' : discardReason,
    );
  }

  /** @internal */
  beginManagedAutoMemoryRecall(query: string, signal: AbortSignal): void {
    if (
      !this.config.isManagedMemoryAvailable() ||
      !this.config.getManagedAutoMemoryEnabled()
    ) {
      return;
    }

    // A previous recall may still be pending (slow side-query, new user turn
    // arrived before it settled). Abort it before installing the new handle so
    // the orphan doesn't keep running indefinitely.
    //
    // 日本語
    // 補助クエリが遅い場合や完了前に新しいユーザーターンが来た場合は、前の検索が残っていることがあります。
    // 新しいハンドルを設定する前に中断し、
    // 前の検索が無期限に動き続けないようにします。
    this.cancelPendingMemoryPrefetch('new_query');
    const controller = new AbortController();
    // Bridge the caller's signal into the prefetch controller so a user abort
    // on the parent turn also terminates the recall side-query.
    //
    // 日本語
    // 呼び出し側のシグナルを先行検索のコントローラーに伝え、
    // 親ターンをユーザーが中断したときは検索の補助クエリも終了させます。
    let prefetchAbortReason: MemoryRecallDiscardReason | null = null;
    const onParentAbort = () => {
      prefetchAbortReason = 'abort';
      controller.abort();
      this.cancelPendingMemoryPrefetch('abort');
    };
    if (signal.aborted) {
      prefetchAbortReason = 'abort';
      controller.abort();
    } else {
      signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const fastResultRef: MemoryFastResultBox = { current: null };
    const promise = this.config
      .getMemoryManager()
      .recall(this.config.getProjectRoot(), query, {
        config: this.config,
        ...(this.config.getMemoryRecallMode?.() === 'legacy'
          ? { excludedFilePaths: this.surfacedRelevantAutoMemoryPaths }
          : {}),
        recentTools: [...this.recentCompletedToolNames],
        abortSignal: controller.signal,
        onFastResult: (result) => {
          fastResultRef.current = result;
          fastResultRef.onArrive?.();
        },
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'AbortError') {
          debugLogger.debug('Managed auto-memory recall prefetch aborted.');
        } else {
          debugLogger.warn(
            'Managed auto-memory recall prefetch failed.',
            error,
          );
        }
        return EMPTY_RELEVANT_AUTO_MEMORY_RESULT;
      });
    const handle: MemoryPrefetchHandle = {
      promise,
      settledAt: null,
      result: null,
      consumed: false,
      terminalLogged: false,
      firedAt: Date.now(),
      controller,
      fastResultRef,
      fastDelivered: false,
      fastDeliveredRefs: new Set<string>(),
    };
    void promise.then((result) => {
      handle.result = result;
    });
    void promise.finally(() => {
      handle.settledAt = Date.now();
      signal.removeEventListener('abort', onParentAbort);
    });
    this.pendingMemoryPrefetch = handle;
    if (prefetchAbortReason) {
      this.cancelPendingMemoryPrefetch(prefetchAbortReason);
    }
  }

  /** @internal */
  captureCacheSafeParams(): void {
    try {
      const chat = this.getChat();
      const historyForCache = this.getHistoryTailShallow(
        EXTRACT_TAIL_ENTRIES,
        true,
      );
      const cachedHistory = slimCompactionInput(
        historyForCache,
        this.config.getEffectiveInputModalities(),
      ).slimmedHistory;
      saveCacheSafeParams(
        chat.getGenerationConfig(),
        cachedHistory,
        this.config.getModel(),
        this.config.getSessionId(),
      );
    } catch {
      // Best-effort — don't block the main flow
      //
      // 日本語
      // 可能な範囲で処理し、メインの流れは止めません。
    }
  }

  /** @internal */
  consumeManagedAutoMemoryRecall(
    deliveryPoint: 'initial' | 'tool_result',
  ): Promise<MemoryDeliveryResult | null> {
    return this.tryConsumeMemoryPrefetch(
      deliveryPoint,
      deliveryPoint === 'initial' ? INITIAL_MEMORY_RECALL_WAIT_MS : 0,
    );
  }

  /** @internal */
  commitManagedAutoMemoryRecallDelivery(
    delivery: MemoryDeliveryResult | null,
  ): void {
    delivery?.commitDeliveryState?.();
    if (delivery?.deliveredTreeRevision) {
      this.lastDeliveredMemoryTreeRevision = delivery.deliveredTreeRevision;
    }
    if (delivery?.deliveryEvent) {
      logMemoryRecallDelivery(this.config, delivery.deliveryEvent);
    }
  }

  /** @internal */
  discardManagedAutoMemoryRecallDelivery(
    delivery: MemoryDeliveryResult | null,
  ): void {
    if (delivery?.deliveryEvent) {
      this.discardPreparedMemoryRecallDelivery(delivery.deliveryEvent);
    }
  }

  private resetManagedAutoMemoryDeliveryState(): void {
    this.lastDeliveredMemoryTreeRevision = undefined;
    this.surfacedRelevantAutoMemoryPaths.clear();
    this.pendingMemoryPrefetch?.fastDeliveredRefs.clear();
  }

  /** @internal */
  resetManagedAutoMemoryAfterCompression(): void {
    this.resetManagedAutoMemoryDeliveryState();
    this.config.getMemoryManager().resetExhaustedBodyRefsForCurrentTurn();
    this.config.getMemoryManager().markAllMemoryBodiesEvictedFromHistory();
  }

  /** @internal */
  finishManagedAutoMemoryRecall(): void {
    this.cancelPendingMemoryPrefetch('no_safe_delivery_point');
  }

  private cancelPendingMemoryPrefetch(
    discardReason: MemoryRecallDiscardReason,
  ): void {
    const handle = this.pendingMemoryPrefetch;
    if (!handle) return;
    if (handle.settledAt !== null && !handle.consumed) {
      debugLogger.debug('Discarding settled but unconsumed memory prefetch.');
    }
    this.logMemoryPrefetchDiscard(handle, discardReason);
    handle.controller.abort();
    this.pendingMemoryPrefetch = undefined;
  }

  /**
   * Atomically consume the pending prefetch, optionally waiting for a bounded
   * initial-turn budget. Budget expiry leaves the recall running for the next
   * safe delivery point.
   *
   * Centralises the consume-and-mark dance so the UserQuery and ToolResult
   * inject sites can't drift on the guard logic.
   *
   * 日本語
   * 保留中の先行検索の結果を受け取り、使用済みとして一度に記録します。初回のターンでは、任意の上限時間まで待てます。
   * 時間切れになっても検索を続け、次の安全に配信できる時点で使えるようにします。
   * 結果を受け取る処理と使用済みの記録をここにまとめ、UserQuery と ToolResult の挿入箇所で判定が食い違わないようにします。
   */
  private async tryConsumeMemoryPrefetch(
    deliveryPoint: Exclude<MemoryRecallDeliveryPoint, 'discarded'>,
    waitMs = 0,
  ): Promise<MemoryDeliveryResult | null> {
    const handle = this.pendingMemoryPrefetch;
    if (!handle || handle.consumed) {
      return null;
    }

    // `waitMs` is a ceiling, not a fixed cost. The wait ends on whichever
    // comes first: recall settling, the deterministic result being published,
    // cancellation, or the budget expiring.
    //
    // Ending on the fast result matters more than it looks. That result is
    // published once recall has scanned the memory tree, which is milliseconds
    // for an ordinary tree — while the model selector is a network round trip
    // that this design already assumes will miss the budget. Spending the rest
    // of the budget after the fast result is in hand therefore buys an
    // outcome that almost never arrives, and charges every user turn for it.
    // See `recall-scan-latency.test.ts` for the scan measurements.
    //
    // Consequence worth stating plainly, because the branch below reads as
    // if it still arbitrated: on the initial turn, once the deterministic
    // scorer matches anything, the fast result wins — the selector's speed is
    // irrelevant. `onFastResult` is published before recall even issues the
    // selector request, so `settledAt` is necessarily null when the wait ends
    // on it — unless the #13003 skip-selector knob is on: a skipped selector
    // settles the recall promise within microtasks, so the wait can meet a
    // settled handle still carrying an undelivered fast result (the
    // `selectorSkippedFast` term below exists for exactly that state). With
    // the knob off, the settled-recall branch is reached at this point only
    // when no fast result exists at all: no `Config`, or nothing matched
    // lexically. That is deliberate, not incidental — a model side query does
    // not complete inside this ceiling, so arbitrating between them would
    // cost every turn the remainder of the budget to win a race that does not
    // happen. The selector's judgement reaches the model at the ToolResult
    // delivery point instead. Pinned by "delivers the fast result even when
    // the selector settles inside the budget".
    //
    // 日本語
    // waitMs は待ち時間の上限です。
    // 検索の完了、決定的な結果の公開、キャンセル、時間切れのうち、
    // 最初に起きた条件で待機を終えます。
    //
    // 速報の結果が届いた時点で待機を終えることには、待ち時間を減らす効果があります。
    // この結果はメモリーのツリーを走査すると公開されます。
    // 普通のツリーなら数ミリ秒ですが、モデルによる選別はネットワークを往復します。
    // この設計では、その往復はもともと待機の上限に間に合わないと想定しています。
    // 速報が揃っているのに残り時間を待っても、
    // ほとんど結果は届かず、毎回ユーザーのターンが遅くなります。
    // 走査時間の測定は recall-scan-latency.test.ts を参照してください。
    //
    // 下の分岐は両方の結果を比較するように見えますが、
    // 最初のターンで決定的なスコアが1件でも一致した場合は、
    // 選別の速度にかかわらず速報の結果を使います。
    // onFastResult は検索が選別の要求を出すより先に公開します。
    // この結果で待機を終えた時点では settledAt は null です。
    // ただし #13003 の選別を省く設定が有効なら、
    // 検索の Promise はマイクロタスク内で確定するため、
    // まだ配信されていない速報の結果を持つ、確定済みのハンドルに出会う場合があります。
    // 下の selectorSkippedFast はその状態を判定します。
    // 設定が無効な場合、この時点で検索が確定済みの分岐に入るのは、
    // Config がないか、テキストで一致する結果がないなど、速報がない場合だけです。
    // モデルの補助クエリはこの上限内に完了しないため、
    // 両結果の比較を待つ処理を意図的に省いています。
    // 競合しない結果を待つため、各ターンで残り時間を費やすことになるからです。
    // モデルの選別結果は、代わりに ToolResult の
    // 配信時点でモデルへ届けます。
    // 選別が待機の上限内で完了する場合でも速報を配信するテストで確認します。
    if (
      handle.settledAt === null &&
      handle.fastResultRef.current === null &&
      waitMs > 0
    ) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          handle.controller.signal.removeEventListener('abort', finish);
          if (handle.fastResultRef.onArrive === finish) {
            handle.fastResultRef.onArrive = undefined;
          }
          resolve();
        };

        const timer = setTimeout(finish, waitMs);
        if (handle.controller.signal.aborted) {
          finish();
        } else {
          handle.controller.signal.addEventListener('abort', finish, {
            once: true,
          });
          handle.fastResultRef.onArrive = finish;
          void handle.promise.then(finish, finish);
        }
      });
    }

    if (this.pendingMemoryPrefetch !== handle || handle.consumed) {
      return null;
    }

    // Budget expired with the selector still in flight. Inject the
    // deterministic result now rather than gambling on a later tool call:
    // a turn that makes none has no safe delivery point at all. The handle
    // stays pending so the model-selected result can still land later.
    // A recall that skipped the selector (#13003) settles almost at once, but
    // its result is the fast result, so the initial turn still delivers it as
    // the fast phase; later consume points dedup it as already delivered.
    //
    // 日本語
    // 選別処理が継続中に待機の上限に達しました。
    // 後でツールを呼ぶことに頼らず、決定的な結果をここで挿入します。
    // ツールを呼ばないターンには、安全に配信できる後続の時点がないためです。
    // モデルによる選別結果を後で配信できるよう、ハンドルは保留のままにします。
    // #13003 の設定で選別を省いた検索は、ほぼ即座に確定します。
    // その結果は速報なので、最初のターンでは速報の段階で配信します。
    // 後続で結果を使うときは、配信済みとして重複を取り除きます。
    const selectorSkippedFast =
      handle.result?.selectorSkipped === true &&
      deliveryPoint === 'initial' &&
      !handle.fastDelivered;
    if (handle.settledAt === null || selectorSkippedFast) {
      if (deliveryPoint !== 'initial' || handle.fastDelivered) {
        return null;
      }
      const fast = handle.fastResultRef.current;
      if (!fast) {
        return null;
      }
      const currentFast = fast.treeSnapshot
        ? {
            ...fast,
            focusedPrompt: renderAutoMemoryFocusedSubtree(fast.selectedDocs, {
              bodyPresentVersions: this.config
                .getMemoryManager()
                .getBodyPresentVersionsInHistory(),
            }).prompt,
          }
        : fast;
      const delivery = this.prepareMemoryDelivery(currentFast);
      if (!delivery.prompt) return null;
      return {
        ...delivery,
        commitDeliveryState: () => {
          handle.fastDelivered = true;
          for (const doc of fast.selectedDocs) {
            if (this.config.getMemoryRecallMode?.() === 'legacy') {
              this.surfacedRelevantAutoMemoryPaths.add(doc.filePath);
            }
            handle.fastDeliveredRefs.add(toAutoMemoryRef(doc));
          }
        },
        deliveryEvent: new MemoryRecallDeliveryEvent({
          phase: 'fast',
          delivery_point: 'initial',
          strategy: fast.strategy,
          docs_selected: fast.selectedDocs.length,
          latency_ms: Date.now() - handle.firedAt,
          router_delivered: delivery.deliveredTreeRevision !== undefined,
        }),
      };
    }

    handle.consumed = true;
    this.pendingMemoryPrefetch = undefined;
    const result = await handle.promise; // already settled, returns immediately（すでに確定したので、その場で返します。）
    // Drop anything the fast phase already put in front of the model. Both
    // results come from the same scan, so the selector never saw the fast
    // documents as excluded and can legitimately re-select them.
    //
    // 日本語
    // 速報の段階ですでにモデルへ渡した内容を除きます。
    // どちらの結果も同じ走査に基づくため、選別側は速報で出した文書の除外を認識していません。
    // 同じ文書を選び直す場合があります。
    const remainingDocs = result.selectedDocs.filter(
      (doc) => !handle.fastDeliveredRefs.has(toAutoMemoryRef(doc)),
    );
    const focusedPrompt = result.treeSnapshot
      ? renderAutoMemoryFocusedSubtree(remainingDocs, {
          bodyPresentVersions: this.config
            .getMemoryManager()
            .getBodyPresentVersionsInHistory(),
        }).prompt
      : remainingDocs.length === result.selectedDocs.length
        ? result.focusedPrompt || result.prompt
        : this.config.getMemoryRecallMode?.() === 'legacy'
          ? buildLegacyRelevantAutoMemoryPrompt(remainingDocs)
          : renderAutoMemoryFocusedSubtree(remainingDocs, {
              bodyPresentVersions: this.config
                .getMemoryManager()
                .getBodyPresentVersionsInHistory(),
            }).prompt;
    const deduped = this.prepareMemoryDelivery({
      ...result,
      selectedDocs: remainingDocs,
      focusedPrompt,
      prompt: focusedPrompt,
    });

    if (deduped.prompt) {
      return {
        ...deduped,
        commitDeliveryState: () => {
          if (this.config.getMemoryRecallMode?.() === 'legacy') {
            for (const doc of deduped.selectedDocs) {
              this.surfacedRelevantAutoMemoryPaths.add(doc.filePath);
            }
          }
        },
        deliveryEvent: this.logMemoryPrefetchDelivery(
          handle,
          deliveryPoint,
          deduped,
          undefined,
          true,
        ),
      };
    } else {
      this.logMemoryPrefetchDelivery(
        handle,
        'discarded',
        result,
        result.selectedDocs.length > 0
          ? 'already_delivered'
          : 'no_relevant_results',
      );
    }
    return deduped;
  }

  private prepareMemoryDelivery(
    result: RelevantAutoMemoryPromptResult,
  ): MemoryDeliveryResult {
    const treeSnapshot = result.treeSnapshot;
    const includeTree =
      treeSnapshot !== undefined &&
      treeSnapshot.revision !== this.lastDeliveredMemoryTreeRevision;
    return {
      ...result,
      prompt: [
        includeTree ? treeSnapshot?.routerPrompt : '',
        result.focusedPrompt || result.prompt,
      ]
        .filter(Boolean)
        .join('\n\n'),
      ...(includeTree && treeSnapshot
        ? { deliveredTreeRevision: treeSnapshot.revision }
        : {}),
    };
  }

  /** @internal */
  async activatePreparedMemoryRecallTransition(): Promise<void> {
    const startedAt = Date.now();
    const prepare = this.config.prepareMemoryRecallTransition;
    if (typeof prepare !== 'function') return;
    let transition: Awaited<ReturnType<typeof prepare>>;
    try {
      transition = await prepare.call(this.config);
    } catch (error) {
      debugLogger.warn(
        'Memory recall mode readiness check failed; preserving the active protocol.',
        error,
      );
      return;
    }
    if (!transition) return;
    logMemoryRecallModeTransition(
      this.config,
      new MemoryRecallModeTransitionEvent({
        from_mode: transition.from,
        to_mode: transition.to,
        status: 'ready',
        duration_ms: Date.now() - startedAt,
      }),
    );
    const pendingRecall = this.pendingMemoryPrefetch;
    this.cancelPendingMemoryPrefetch('new_query');
    if (pendingRecall) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const exited = await Promise.race([
        pendingRecall.promise.then(
          () => true,
          () => true,
        ),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), MEMORY_RECALL_ABORT_WAIT_MS);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!exited) {
        logMemoryRecallModeTransition(
          this.config,
          new MemoryRecallModeTransitionEvent({
            from_mode: transition.from,
            to_mode: transition.to,
            status: 'recall_exit_timeout',
            duration_ms: Date.now() - startedAt,
          }),
        );
        return;
      }
    }
    if (!(await this.config.confirmMemoryRecallTransition(transition))) {
      logMemoryRecallModeTransition(
        this.config,
        new MemoryRecallModeTransitionEvent({
          from_mode: transition.from,
          to_mode: transition.to,
          status: 'stale',
          duration_ms: Date.now() - startedAt,
        }),
      );
      return;
    }
    this.config.commitMemoryRecallTransition(transition);
    this.config.getMemoryManager().resetExhaustedBodyRefsForCurrentTurn();
    this.surfacedRelevantAutoMemoryPaths.clear();
    this.lastDeliveredMemoryTreeRevision = undefined;
    try {
      await this.refreshSystemInstruction();
      await this.setTools({ skipHistoryReveal: true });
      logMemoryRecallModeTransition(
        this.config,
        new MemoryRecallModeTransitionEvent({
          from_mode: transition.from,
          to_mode: transition.to,
          status: 'committed',
          duration_ms: Date.now() - startedAt,
        }),
      );
    } catch (error) {
      this.config.rollbackMemoryRecallTransition(transition);
      try {
        await this.refreshSystemInstruction();
        await this.setTools({ skipHistoryReveal: true });
      } catch (rollbackError) {
        logMemoryRecallModeTransition(
          this.config,
          new MemoryRecallModeTransitionEvent({
            from_mode: transition.from,
            to_mode: transition.to,
            status: 'rollback',
            duration_ms: Date.now() - startedAt,
          }),
        );
        throw new Error(
          'Memory recall mode transition failed and the previous protocol could not be restored.',
          { cause: rollbackError },
        );
      }
      logMemoryRecallModeTransition(
        this.config,
        new MemoryRecallModeTransitionEvent({
          from_mode: transition.from,
          to_mode: transition.to,
          status: 'rollback',
          duration_ms: Date.now() - startedAt,
        }),
      );
      debugLogger.warn(
        'Memory recall mode transition failed; rolled back.',
        error,
      );
    }
  }

  async resetChat(): Promise<void> {
    const hookSystem = this.config.getHookSystem();
    // /clear has switched Config sessions while its caller still owns the old turn.
    //
    // 日本語
    // /clear が Config のセッションを切り替えましたが、呼び出し元は以前のターンを所有したままです。
    const hookOwner = hookSystem
      ? Object.freeze({
          runtimeId: hookSystem.runtimeId,
          sessionId: this.config.getSessionId(),
          agentId: null,
        })
      : undefined;
    const memBefore = process.memoryUsage();
    const historyLength = this.chat?.getHistoryLength() ?? 0;
    if (debugLogger.isEnabled()) {
      debugLogger.debug(
        `[RESET_CHAT_START] Starting resetChat, ` +
          `historyLength=${historyLength}, ` +
          `heapUsed=${(memBefore.heapUsed / 1024 / 1024).toFixed(1)}MB, ` +
          `rss=${(memBefore.rss / 1024 / 1024).toFixed(1)}MB`,
      );
    }

    this.initializedSessionId = undefined;
    this.surfacedRelevantAutoMemoryPaths.clear();
    this.cachedGitStatus = undefined;
    this.lastApiCompletionTimestamp = null;
    this.lastHookMicrocompactionTimestamp = null;
    this.recentCompletedToolNames = [];
    this.interactionStartTypes.clear();
    // startChat() rewrites the chat to its initial state. Any prior
    // read_file tool results the FileReadCache still tracks are no
    // longer in history, so a follow-up Read would serve a placeholder
    // pointing at content the model can no longer retrieve.
    //
    // 日本語
    // startChat() はチャットを初期状態に戻します。
    // FileReadCache が保持する以前の read_file の結果は履歴から失われているため、
    // 次回の読み取りが仮の応答を返しても、
    // モデルは実際のファイル内容を参照できません。
    debugLogger.debug('[FILE_READ_CACHE] clear after resetChat');
    this.config.getFileReadCache().clear();
    // Clean up old tool result overflow files on /clear
    //
    // 日本語
    // /clear で過去のツール結果の一時ファイルを後片付けします。
    void cleanupOldToolResults(Storage.getGlobalTempDir(), 24 * 60 * 60 * 1000);
    this.config.getBaseLlmClient().clearPerModelGeneratorCache();
    this.config.getMemoryManager().resetMemoryBodyStateForSession();
    // Abort any in-flight auto-memory recall so the stale controller
    // does not leak into the next session.
    //
    // 日本語
    // 実行中の自動メモリー検索は中断し、
    // 古いコントローラーが次のセッションに残らないようにします。
    this.cancelPendingMemoryPrefetch('reset');
    // Drop any deferred tools revealed this session so /clear really gives
    // a clean slate. We don't clear inside startChat itself because that path
    // is also taken by compression (which preserves the session), and
    // compression should keep session-setup reveals so the declaration list
    // does not change mid-session.
    //
    // 日本語
    // /clear で初期状態に戻すため、このセッションで公開した遅延ツールを解除します。
    // startChat 自体では解除しません。セッションを維持する圧縮もこの経路を使うためです。
    // 圧縮はセッションの設定時に公開したツールを保持し、
    // 同じセッション内の途中で宣言リストが
    // 変わらないようにします。
    this.config.getToolRegistry().clearRevealedDeferredTools();
    // tool_search results leave with the history, so tool_call must not
    // run a hidden tool on a review the new session never saw (#12569).
    //
    // 日本語
    // tool_search の結果は履歴とともに失われます。
    // 新しいセッションが確認していない非公開ツールを、tool_call が実行しないようにします（#12569）。
    this.config.getToolRegistry().clearReviewedDeclarations?.();
    await runWithHookExecutionOwner(hookOwner, () =>
      this.startChat(undefined, SessionStartSource.Clear),
    );
    this.initializedSessionId = this.config.getSessionId();

    const memAfter = process.memoryUsage();
    const newHistoryLength = this.chat?.getHistoryLength() ?? 0;
    if (debugLogger.isEnabled()) {
      debugLogger.debug(
        `[RESET_CHAT_END] resetChat completed, ` +
          `oldHistoryLength=${historyLength}, ` +
          `newHistoryLength=${newHistoryLength}, ` +
          `heapUsed=${(memAfter.heapUsed / 1024 / 1024).toFixed(1)}MB, ` +
          `rss=${(memAfter.rss / 1024 / 1024).toFixed(1)}MB, ` +
          `heapDiff=${((memAfter.heapUsed - memBefore.heapUsed) / 1024 / 1024).toFixed(1)}MB`,
      );
    }
  }

  async addDirectoryContext(): Promise<void> {
    if (!this.chat) {
      return;
    }

    const chat = this.getChat();
    const context: Content = {
      role: 'user',
      parts: [{ text: await getDirectoryContextString(this.config) }],
    };
    chat.addHistory(markApiHistoryDirectoryContext(context));
  }

  async addWorkingDirectoryChangedContext(
    oldDir: string,
    newDir: string,
  ): Promise<void> {
    if (!this.chat) {
      return;
    }

    this.cancelPendingMemoryPrefetch('new_query');
    this.surfacedRelevantAutoMemoryPaths.clear();
    this.lastDeliveredMemoryTreeRevision = undefined;
    this.config.getMemoryManager().resetMemoryBodyStateForSession();
    this.cachedGitStatus = undefined;
    await this.refreshSystemInstruction();
    const gitStatus = this.getCachedGitStatus();
    const context: Content = {
      role: 'user',
      parts: [
        {
          text:
            `The session's working directory has changed from ${oldDir} to ${newDir} via /cd. ` +
            `The startup directory context above is stale. All tool calls and relative paths now resolve from ${newDir}.`,
        },
        ...(gitStatus ? [{ text: wrapSystemReminder(gitStatus) }] : []),
      ],
    };
    const chat = this.getChat();
    const pendingQuestion = chat.peekLastHistoryEntry();
    if (findRestorableAskUserQuestion(pendingQuestion)) {
      const directoryContext: Content = {
        role: 'user',
        parts: [{ text: await getDirectoryContextString(this.config) }],
      };
      if (chat.peekLastHistoryEntry() === pendingQuestion) {
        // Keep the pending call last and adjacent to its future answer.
        //
        // 日本語
        // 保留中の呼び出しは最後に置き、後で届く応答と隣り合うようにします。
        const history = chat.getHistoryShallow();
        history.splice(
          -1,
          0,
          markApiHistoryDirectoryContext(context),
          markApiHistoryDirectoryContext(directoryContext),
        );
        chat.setHistory(history, chat.getCompletedToolCallIds());
      } else {
        chat.addHistory(markApiHistoryDirectoryContext(context));
        chat.addHistory(markApiHistoryDirectoryContext(directoryContext));
      }
      return;
    }
    chat.addHistory(markApiHistoryDirectoryContext(context));
    await this.addDirectoryContext();
  }

  private getCachedGitStatus(): string | null {
    if (
      this.config.getExecutionEnvironment?.() ||
      this.config.getShellExecutionSandbox?.()
    ) {
      // Even git status can execute repository-configured filters on the host.
      //
      // 日本語
      // git status も、ワークスペースが信頼済みの場合に限って実行する必要があります。
      return null;
    }
    if (this.cachedGitStatus === undefined) {
      // Git status (branch + recent commits) for the main agent's startup
      // prelude, so it treats version history as authoritative context.
      // Only injected when cwd is a git repo.
      //
      // 日本語
      // メインエージェントの起動時の前置きに、Git の状態としてブランチと最近のコミットを含めます。
      // バージョン履歴を正式な文脈として扱うためです。
      // cwd が Git リポジトリの場合だけ挿入します。
      this.cachedGitStatus = getRecentGitStatus(this.config.getCwd());
    }
    return this.cachedGitStatus;
  }

  private getMainSessionSystemInstruction(
    model = getSystemPromptModel(
      this.config.getContentGeneratorConfig() ?? {},
      this.config.getModel(),
    ),
  ): string {
    const base = getMainSessionBaseSystemPrompt(
      this.config,
      model,
      this.coreSystemPromptSource,
    );
    if (!this.coreSystemPromptSource && !this.config.getSystemPrompt()) {
      this.coreSystemPromptSource = loadCoreSystemPromptSource();
    }
    const stableLayers = {
      base,
      // Progressive media understanding contract: WHY deliveries carry
      // 【媒体降质】/【媒体省略】/【媒体转写】 markers and how to fetch
      // fuller evidence. Stable — omni config/provider don't change
      // in-session — so it belongs inside the cached static prefix.
      //
      // 日本語
      // メディアを段階的に把握するための説明です。配信に含まれる
      // 【媒体降质】、【媒体省略】、【媒体转写】の印の意味と、詳細な内容を取り出す方法を伝えます。
      // セッション中に omni の設定やプロバイダーは変わらないため、
      // キャッシュできる固定の接頭辞に含めます。
      mediaGuidance: buildOmniMediaGuidanceSection(this.config),
      contextFiles: this.config.getUserMemory(),
      appendPrompt: this.config.getAppendSystemPrompt(),
    };
    // Record the stable → context layers (everything before the autoMemory
    // tail) as the cross-session-stable system prefix. The Anthropic
    // converter splits the outgoing system prompt at this boundary and puts
    // an early cache breakpoint on the stable part. Recorded on every
    // rebuild so it tracks memory/model/mode changes; consumers match via
    // `startsWith` and fail open when it goes stale.
    //
    // The git snapshot is deliberately not a layer here: it changes whenever
    // the repository does, and providers that only cache at the end of the
    // system message (DashScope) would lose the whole system prompt across
    // sessions. It is announced in the startup prelude instead.
    //
    // 日本語
    // autoMemory の末尾部分の前にある固定層からコンテキスト層までを、
    // セッション間で安定したシステムプロンプトの接頭辞として記録します。
    // Anthropic の変換処理は送信するシステムプロンプトをこの境界で分け、
    // 安定した部分に早めのキャッシュ境界を設けます。
    // 再構築するたびに記録するので、メモリー、モデル、モードの変更に追従します。
    // 利用側は startsWith で照合し、記録が古くて一致しない場合も送信を続けます。
    //
    // Git のスナップショットは、リポジトリが変わるたびに更新されるため、
    // 意図的にこの層へ入れていません。
    // DashScope のようにシステムメッセージの末尾でしかキャッシュしない場合に、セッション間で
    // システムプロンプト全体のキャッシュが失われるためです。起動時の前置きで別に通知します。
    if (
      model ===
      getSystemPromptModel(
        this.config.getContentGeneratorConfig() ?? {},
        this.config.getModel(),
      )
    ) {
      this.config.setStaticSystemPrefix(assembleSystemPrompt(stableLayers));
    }
    return assembleSystemPrompt({
      ...stableLayers,
      autoMemory: this.config.getAutoMemoryPrompt(),
    });
  }

  async refreshStartupContextReminder(): Promise<void> {
    if (!this.chat) {
      return;
    }

    // A deep clone drops Symbol-keyed prompt identities before reinstall.
    //
    // 日本語
    // 設定し直す前に深く複製すると、Symbol をキーにしたプロンプトの識別情報を除去できます。
    const currentHistory =
      this.getChat().getHistoryShallow?.() ?? this.getChat().getHistory();
    const startupLength = getStartupContextLength(currentHistory);
    if (startupLength === 0) {
      return;
    }

    // Slice by the detected prelude length, not a hardcoded 1: a restored
    // legacy session stores startup context as a [user(env), model("Got
    // it…")] pair (getStartupContextLength === 2), so slice(1) would leave
    // the orphaned model-ack entry behind when re-prepending the prelude.
    //
    // 日本語
    // 固定値1ではなく、検出した前置きの長さで切り出します。
    // 以前のセッションでは、起動コンテキストを user(env) とモデルの受領応答の組で保存します。
    // getStartupContextLength が2になるため、slice(1) だと、
    // 前置きを入れ直したときにモデルの応答だけが対応なしで残ります。
    const remaining = currentHistory.slice(startupLength);
    // The turns kept ran under the date the old startup context recorded.
    //
    // 日本語
    // 保持したターンは、古い起動コンテキストに記録した日付で実行されました。
    const [[startupContext], snapshotEntries] = await getInitialChatHistory(
      this.config,
      undefined,
      {
        gitStatus: this.getCachedGitStatus(),
        announcedDate:
          remaining.length > 0
            ? (findLastAnnouncedDate(currentHistory.slice(0, startupLength)) ??
              null)
            : undefined,
      },
    );
    this.seedSkillReminderDedupFromSnapshot(snapshotEntries);
    await this.seedAgentReminderDedupFromCurrent();
    this.getChat().setHistory(
      startupContext ? [startupContext, ...remaining] : remaining,
      this.getChat().getCompletedToolCallIds(),
    );
  }

  /**
   * Re-prepend a fresh startup-context prelude after auto-compaction.
   *
   * Auto-compaction runs in-place inside `LlmChat.sendMessageStream`
   * (`setHistory([summary, ack, ...kept])`) and does NOT route through
   * `tryCompressChat` → `startChat`, so — unlike manual `/compress` — the
   * startup prelude at history[0] is consumed into the summary and never
   * rebuilt. Without this, workspace/env context, deferred-tool metadata,
   * and MCP server instructions are lost for the rest of the session (before
   * this PR they lived in the system instruction and survived compaction).
   *
   * Unlike `refreshStartupContextReminder` (which replaces an existing
   * prelude and no-ops when absent), this prepends when absent. No-ops if a
   * prelude is already present so it can't double-prepend.
   *
   * 日本語
   * 自動圧縮の後、新しい起動コンテキストの前置きを先頭に戻します。
   * 自動圧縮は LlmChat.sendMessageStream で setHistory([summary, ack, ...kept]) によってその場で実行します。手動の /compress と違い、tryCompressChat から startChat を通る経路ではないので、history[0] の前置きは要約に取り込まれたまま復元されません。この処理がなければ、ワークスペースと環境の文脈、遅延ツールのメタデータ、MCP サーバーの指示が残りのセッションから失われます。この PR より前はシステム指示内にあり、圧縮後も保持されていました。
   * refreshStartupContextReminder は既存の前置きだけを置き換え、なければ何もしません。ここでは前置きがない場合に追加し、すでにある場合は重ねて追加しません。
   */
  async restoreStartupContextAfterCompaction(): Promise<void> {
    if (!this.chat) {
      return;
    }

    // Preserve the in-flight turn's Symbol-keyed prompt identity.
    //
    // 日本語
    // 実行中のターンの、Symbol をキーにしたプロンプトの識別情報を保持します。
    const currentHistory =
      this.getChat().getHistoryShallow?.() ?? this.getChat().getHistory();
    if (getStartupContextLength(currentHistory) !== 0) {
      return;
    }

    // The summary and the turns kept may come from another date.
    //
    // 日本語
    // 要約と保持したターンは、別の日付に作られた場合があります。
    const [[startupContext], snapshotEntries] = await getInitialChatHistory(
      this.config,
      undefined,
      { gitStatus: this.getCachedGitStatus(), announcedDate: null },
    );
    this.seedSkillReminderDedupFromSnapshot(snapshotEntries);
    await this.seedAgentReminderDedupFromCurrent();
    if (startupContext) {
      this.getChat().setHistory(
        [startupContext, ...currentHistory],
        this.getChat().getCompletedToolCallIds(),
      );
    }
  }

  /**
   * Rebuilds the main-session system instruction from the current
   * `userMemory` / model / prompt overrides and re-binds it to the live chat.
   *
   * Use this after mutating inputs that feed into the system instruction
   * (e.g. user memory refreshed from `output-language.md`) so the change
   * takes effect on the next turn without restarting the session. No-op if
   * no chat has been started yet.
   *
   * 日本語
   * 現在の userMemory、モデル、プロンプトの上書きからメインセッションのシステム指示を組み立て、実行中のチャットに設定し直します。
   * たとえば output-language.md からユーザーメモリーを読み直すなど、システム指示への入力を変更した後に使います。セッションを再起動せず、次のターンから反映されます。チャットをまだ開始していなければ何もしません。
   */
  async refreshSystemInstruction(): Promise<void> {
    if (!this.chat) {
      return;
    }
    await this.config.getToolRegistry().warmAll();
    this.coreSystemPromptSource = undefined;
    this.chat.setSystemInstruction(this.getMainSessionSystemInstruction());
    if (this.lastSessionStartContext && this.lastSessionStartSource) {
      this.chat.applySessionStartContext(
        this.lastSessionStartContext,
        this.lastSessionStartSource,
      );
    }
  }

  /**
   * Preloads (reveals) every deferred tool — bundled built-ins and MCP
   * alike — at session start when the combined estimated size of their
   * schemas fits within `tools.toolSearch.threshold` percent of the
   * context window. A small deferred set is cheaper to declare upfront
   * than to load on demand through the bridge.
   *
   * Deliberately NOT called from setTools(): revealing a tool the startup
   * reminder already announced would make queueAddedMcpToolsReminder flag
   * it as removed, and a mid-session declaration change busts the very
   * cache this preload exists to protect. Tools from servers that connect
   * later stay deferred until the next session start.
   *
   * 日本語
   * 組み込みと MCP のすべての遅延ツールについて、スキーマの推定サイズの合計がコンテキストウィンドウに対する tools.toolSearch.threshold の割合に収まるなら、セッション開始時に事前公開します。遅延ツールが少ない場合は、橋渡しを通して後で読み込むより、最初に宣言した方が負荷を抑えられます。
   * setTools() からは意図的に呼びません。起動時の案内ですでに告知したツールを公開すると、queueAddedMcpToolsReminder が削除と報告してしまいます。セッション途中で宣言を変更すると、事前公開が保とうとしているキャッシュも無効になります。後から接続したサーバーのツールは、次にセッションを開始するまで遅延ツールとして扱います。
   */
  private preloadDeferredToolsWithinBudget(): void {
    if (this.config.getToolMode?.() === ToolMode.CodeModeOnly) return;
    const toolRegistry = this.config.getToolRegistry();
    // Without either bridge, resolveDeferredToolsForReminder() eagerly
    // reveals everything — there is no budget decision to make.
    //
    // 日本語
    // 橋渡しに必要なツールがどちらか欠けている場合は、
    // resolveDeferredToolsForReminder() がすべてを事前に公開するため、予算判定は行いません。
    if (
      !toolRegistry.getTool(ToolNames.TOOL_SEARCH) ||
      !toolRegistry.getTool(ToolNames.TOOL_CALL)
    ) {
      return;
    }
    const thresholdPercent = this.config.getToolSearchThreshold();
    if (!Number.isFinite(thresholdPercent) || thresholdPercent <= 0) {
      return;
    }
    // Symmetric upper guard to the non-finite / `<= 0` lower one: the setting
    // is a percentage of the context window, so a value above 100 (a typo or
    // misreading of the "(%)" label) would make the budget exceed the whole
    // window and preload every deferred tool unconditionally. Cap it at 100%
    // — the schema also bounds it, but clamp here so a hand-edited settings
    // file can't slip past.
    //
    // 日本語
    // 有限でない値や <= 0 を除外する下限の判定に加え、上限も設定します。
    // 値はコンテキストウィンドウに対する割合です。誤入力や (%) の意味の取り違えで100を超えると、
    // 予算がウィンドウ全体を超え、
    // 遅延ツールを無条件にすべて事前公開します。
    // スキーマでも制限しますが、手作業で編集した設定にも適用されるよう
    // ここで100%を上限にします。
    const boundedPercent = Math.min(thresholdPercent, 100);
    const contextWindow =
      this.config.getContentGeneratorConfig()?.contextWindowSize ??
      tokenLimit(this.config.getModel(), 'input');
    if (!contextWindow || contextWindow <= 0) {
      return;
    }
    toolRegistry.preloadDeferredToolsWithinBudget(
      Math.floor((contextWindow * boundedPercent) / 100),
    );
  }

  /**
   * Reveals deferred tools referenced by function calls in existing history.
   *
   * On resume this runs once before startup reminders are built. It also runs
   * from setTools() because progressive MCP discovery can register deferred
   * tools only after the resumed chat and its initial declarations exist.
   *
   * 日本語
   * 既存の履歴の関数呼び出しが参照する、遅延ツールを公開します。
   * 再開時は起動の案内を作る前に1回実行します。段階的な MCP の探索で、再開チャットと初期宣言ができた後に遅延ツールを登録することもあるため、setTools() からも実行します。
   */
  private revealDeferredToolsReferencedInHistory(
    deferredSummary: readonly DeferredToolSummary[],
    getHistory: () => readonly Content[] | undefined,
  ): void {
    const toolRegistry = this.config.getToolRegistry();
    const deferredNames = new Set(
      deferredSummary
        .filter((tool) => !toolRegistry.isDeferredToolRevealed(tool.name))
        .map((tool) => tool.name),
    );
    if (deferredNames.size === 0) {
      return;
    }

    // Reading live history is O(history), so defer it until the registry proves
    // there is at least one hidden deferred tool that could be matched.
    //
    // 日本語
    // 現在の履歴の読み取りには履歴の長さに比例する処理が必要です。
    // レジストリに一致する可能性がある非公開の遅延ツールが1つ以上あると確認してから読み取ります。
    const history = getHistory();
    if (!history || history.length === 0) {
      return;
    }

    const revealedNames: string[] = [];
    for (const entry of history) {
      for (const part of entry.parts ?? []) {
        const callName = part.functionCall?.name;
        if (callName && deferredNames.delete(callName)) {
          toolRegistry.revealDeferredTool(callName);
          revealedNames.push(callName);
        }
      }
      if (deferredNames.size === 0) {
        break;
      }
    }
    if (revealedNames.length > 0) {
      debugLogger.debug(
        `[DEFERRED_TOOLS] revealed from history: ${revealedNames.join(', ')}`,
      );
    }
  }

  /**
   * Computes the deferred-tools list that should be announced through
   * user-role system reminders.
   *
   * Caller MUST `await toolRegistry.warmAll()` first — this method only
   * inspects the registry's eager state and would otherwise miss factory-
   * backed deferred tools.
   *
   * Side effect: when either ToolSearch or ToolCall is not registered (e.g.
   * `--exclude-tools tool_search` or a deny rule), deferred tools are eagerly
   * revealed here so they land in the declaration list. Tools explicitly
   * demoted by `tools.eager` stay hidden unless the history-reveal pass above
   * already re-exposed one for a resumed session — that schema stays in the
   * declarations, so it is not counted unreachable below. Skipping this for
   * ordinary deferred tools would leave them both off the declarations AND
   * off the deferred-summary list
   * (since `undefined` is returned in that branch) — a silent disappearance.
   *
   * Returns `undefined` when the bridge is incomplete (ToolSearch or
   * ToolCall unregistered): reminders must not advertise tools the model has
   * no way to invoke on demand. Tools held back by `tools.eager` in that
   * state are unreachable for the session, which is warned about once per
   * session.
   *
   * 日本語
   * ユーザーロールのシステム案内で告知する遅延ツールの一覧を計算します。
   * 呼び出し側は先に await toolRegistry.warmAll() を実行する必要があります。この処理はレジストリで準備済みの状態だけを調べるため、準備しなければファクトリーで作る遅延ツールを見落とします。
   * ToolSearch または ToolCall が未登録の場合は、副作用として通常の遅延ツールをこの処理で公開し、宣言に加えます。tools.eager で明示的に遅延扱いしたツールは非公開のままです。ただし、上の履歴に基づく処理で再開時に公開したものは宣言に残し、利用不能とは見なしません。通常の遅延ツールを公開しないと、この分岐は undefined を返すため、宣言にも遅延ツールの案内にも含まれず、通知なく利用できなくなります。
   * ToolSearch または ToolCall の登録がなく、橋渡しが揃っていなければ undefined を返します。要求時に呼び出せないツールをモデルへ案内しないためです。この状態で tools.eager によって非公開のままのツールは、セッション中に呼び出せないため、セッションごとに1回警告します。
   */
  private resolveDeferredToolsForReminder(
    deferredSummary: readonly DeferredToolSummary[],
  ): DeferredToolSummary[] | undefined {
    const toolRegistry = this.config.getToolRegistry();
    const bridgeAvailable = isDeferredToolBridgeAvailable(toolRegistry);
    if (!bridgeAvailable) {
      if (deferredSummary.length > 0) {
        const withheld: string[] = [];
        for (const t of deferredSummary) {
          if (toolRegistry.isPermissionDeferred(t.name)) {
            // The history-reveal pass runs first at both call sites and
            // re-exposes resume-referenced tools regardless of why they
            // are deferred. Such a tool's schema IS in the declarations,
            // so calling it unreachable would be false for this session.
            //
            // 日本語
            // どちらの呼び出し箇所でも、履歴に基づく公開処理が先に実行されます。
            // 再開時の履歴にあるツールなら、非公開だった理由にかかわらず再び公開します。
            // このツールのスキーマは宣言に含まれます。
            // そのため、このセッションで利用不能と報告するのは誤りです。
            if (!toolRegistry.isDeferredToolRevealed(t.name)) {
              withheld.push(t.name);
            }
            continue;
          }
          toolRegistry.revealDeferredTool(t.name);
          if (t.serverName) {
            // Keep the disconnect-announcement path seeded even though the
            // reminder list is undefined in this state (see the field).
            //
            // 日本語
            // この状態では案内リストが undefined ですが、
            // 切断通知に必要な初期値は保持します。該当フィールドを参照してください。
            this.eagerlyRevealedMcpToolNames.add(t.name);
            // Track the reveal as an announcement as well: the model now
            // sees the tool, so a later disconnect must announce its
            // removal. A mid-session setTools() reveal never passes through
            // rememberAnnouncedDeferredTools (startChat-only), which is the
            // sole path promoting the seed into announcedMcpToolNames —
            // without this, a server that registers after the initial
            // startChat disconnects silently and the model keeps calling a
            // dead server's tools (R1-28).
            //
            // 日本語
            // 公開を案内済みの項目としても記録します。
            // モデルは現在そのツールを認識しているため、後で切断されたら
            // 削除を通知する必要があります。セッション途中の setTools() による公開は、
            // startChat 専用の rememberAnnouncedDeferredTools を通りません。
            // 通常はその処理だけが初期値を announcedMcpToolNames に移します。
            // ここでも記録しなければ、最初の startChat の後で登録されたサーバーは
            // 通知なしに切断され、モデルは停止したサーバーのツールを
            // 呼び続けます（R1-28）。
            this.announcedMcpToolNames.add(t.name);
          }
        }
        if (withheld.length > 0 && !this.warnedAboutUnreachableEagerTools) {
          this.warnedAboutUnreachableEagerTools = true;
          const missingHalves: string[] = [];
          if (!toolRegistry.getTool(ToolNames.TOOL_SEARCH)) {
            missingHalves.push(ToolNames.TOOL_SEARCH);
          }
          if (!toolRegistry.getTool(ToolNames.TOOL_CALL)) {
            missingHalves.push(ToolNames.TOOL_CALL);
          }
          // eslint-disable-next-line no-console -- operator-facing breadcrumb; the debug log file is off in default runs, where this reshaping would otherwise be invisible
          console.warn(
            `tools.eager is holding back ${withheld.length} tool(s) in a session where the ` +
              `ToolSearch + ToolCall bridge is incomplete (${missingHalves.join(' and ')} not registered), ` +
              `so they are not offered to the model and cannot be loaded through the bridge until restart; ` +
              `they remain registered and direct calls by name still use normal approval: ${withheld.join(', ')}. ` +
              `Enable tools.toolSearch.enabled (which registers both bridge tools) and drop any ` +
              `tool_search/tool_call deny rule, --exclude-tools entry, or tools.disabled entry to keep them loadable, ` +
              `list them in tools.eager to send their schemas upfront, or use permissions.deny if removal was the intent.`,
          );
        }
      }
      return undefined;
    }
    return deferredSummary.filter(
      (t) => !toolRegistry.isDeferredToolRevealed(t.name),
    );
  }

  private rememberAnnouncedDeferredTools(
    deferredTools: readonly DeferredToolSummary[] | undefined,
  ): void {
    this.announcedDeferredToolNames = new Set(
      (deferredTools ?? []).map((tool) => tool.name),
    );
    this.announcedMcpToolNames = new Set(
      (deferredTools ?? [])
        .filter((tool) => tool.serverName)
        .map((tool) => tool.name),
    );
    // Re-seed eagerly revealed MCP tools so their later disconnect is still
    // announced. Runs after the reset above (callers run
    // resolveDeferredToolsForReminder first, which rebuilds the set); drop
    // names already gone from the registry so a removal announced before a
    // restart/compaction is not re-announced.
    //
    // 日本語
    // 事前公開した MCP ツールを初期値に加え直し、後で切断されても通知できるようにします。
    // 上のリセットの後で実行します。呼び出し元は先に
    // resolveDeferredToolsForReminder で集合を組み直します。
    // すでにレジストリから消えた名前を除き、
    // 再起動や圧縮の前に案内した削除を通知し直さないようにします。
    const toolRegistry = this.config.getToolRegistry();
    for (const name of this.eagerlyRevealedMcpToolNames) {
      if (toolRegistry.getTool(name)) {
        this.announcedMcpToolNames.add(name);
      } else {
        this.eagerlyRevealedMcpToolNames.delete(name);
      }
    }
    this.pendingAddedMcpTools.clear();
    this.pendingRemovedMcpToolNames.clear();
  }

  private rememberAnnouncedMcpServerInstructions(
    instructions: ReadonlyMap<string, string>,
  ): void {
    this.announcedMcpServerInstructions = new Map(instructions);
    this.pendingMcpServerInstructions.clear();
  }

  private queueMcpServerInstructionsReminder(
    instructions: ReadonlyMap<string, string>,
  ): void {
    this.pendingMcpServerInstructions.clear();
    for (const serverName of this.announcedMcpServerInstructions.keys()) {
      if (!instructions.has(serverName)) {
        this.announcedMcpServerInstructions.delete(serverName);
      }
    }
    for (const [serverName, text] of instructions) {
      if (
        text.trim().length > 0 &&
        this.announcedMcpServerInstructions.get(serverName) !== text
      ) {
        this.pendingMcpServerInstructions.set(serverName, text);
      }
    }
  }

  private drainPendingMcpServerInstructionsReminder(): void {
    if (this.pendingMcpServerInstructions.size === 0) {
      return;
    }
    const reminder = buildMcpServerInstructionsReminderFromEntries(
      this.pendingMcpServerInstructions,
    );
    if (!reminder) {
      return;
    }
    this.getChat().addHistory({
      role: 'user',
      parts: [{ text: reminder }],
    });
    for (const [serverName, text] of this.pendingMcpServerInstructions) {
      this.announcedMcpServerInstructions.set(serverName, text);
    }
    this.pendingMcpServerInstructions.clear();
  }

  private queueAddedMcpToolsReminder(
    deferredTools: readonly DeferredToolSummary[],
  ): void {
    const toolRegistry = this.config.getToolRegistry();
    const currentDeferredNames = new Set(
      deferredTools.map((tool) => tool.name),
    );
    const currentMcpToolNames = new Set(
      deferredTools.filter((tool) => tool.serverName).map((tool) => tool.name),
    );
    for (const name of this.pendingAddedMcpTools.keys()) {
      if (!currentDeferredNames.has(name)) {
        this.pendingAddedMcpTools.delete(name);
      }
    }
    for (const name of this.pendingRemovedMcpToolNames) {
      if (currentMcpToolNames.has(name) || toolRegistry.getTool(name)) {
        this.pendingRemovedMcpToolNames.delete(name);
      }
    }

    // Drop announced names that are no longer deferred (e.g. an MCP server
    // disconnected and removeMcpToolsByServer() pruned its tools). Without
    // this, a tool that reconnects later is still in announcedDeferredToolNames
    // and gets silently skipped below, so the user never sees the "new tools
    // available" reminder even though setTools() re-declared the tool.
    //
    // 日本語
    // すでに遅延ツールではなくなった名前を、案内済みの集合から除きます。
    // MCP サーバーの切断で removeMcpToolsByServer() がツールを除去した場合などです。
    // 除去しなければ、後で再接続したツールは announcedDeferredToolNames に残るため、
    // 下で通知なしにスキップされます。
    // setTools() で再宣言しても、新しいツールが利用可能になった案内がユーザーに届きません。
    for (const name of this.announcedDeferredToolNames) {
      if (!currentDeferredNames.has(name)) {
        this.announcedDeferredToolNames.delete(name);
      }
    }
    for (const name of this.announcedMcpToolNames) {
      if (currentMcpToolNames.has(name)) {
        continue;
      }
      // A revealed or newly-visible tool is absent from the deferred reminder
      // summary but still present in the registry. Keep tracking it as
      // model-visible so a later real disconnect can still be announced; only
      // a tool actually removed from the registry is unavailable now.
      //
      // 日本語
      // 公開済みか新たに見えるようになったツールは、遅延ツールの案内から消えても、
      // レジストリには残っています。モデルに見えるツールとして追跡を続け、
      // 実際に切断したときに通知できるようにします。
      // 今の時点で利用できないのは、レジストリから実際に取り除かれたツールだけです。
      if (!toolRegistry.getTool(name)) {
        this.pendingRemovedMcpToolNames.add(name);
        // The removal is about to be announced; forget the eager-reveal seed
        // so a later startChat does not re-announce the same removal.
        //
        // 日本語
        // この後に削除を通知するので、事前公開した初期値を消します。
        // 後続の startChat が同じ削除を通知し直さないためです。
        this.eagerlyRevealedMcpToolNames.delete(name);
      }
    }

    for (const tool of deferredTools) {
      if (tool.serverName) {
        if (!this.announcedMcpToolNames.has(tool.name)) {
          this.pendingAddedMcpTools.set(tool.name, tool);
        }
      }
      this.announcedDeferredToolNames.add(tool.name);
    }
  }

  private drainPendingAddedMcpToolsReminder(): void {
    if (
      this.pendingAddedMcpTools.size === 0 &&
      this.pendingRemovedMcpToolNames.size === 0
    ) {
      return;
    }

    const addedMcpTools = Array.from(this.pendingAddedMcpTools.values());
    const removedMcpToolNames = Array.from(this.pendingRemovedMcpToolNames);
    const reminder = buildChangedMcpToolsReminder(
      addedMcpTools,
      removedMcpToolNames,
    );

    if (!reminder) {
      return;
    }

    this.getChat().addHistory({
      role: 'user',
      parts: [{ text: reminder }],
    });

    for (const name of removedMcpToolNames) {
      this.announcedMcpToolNames.delete(name);
    }
    for (const tool of addedMcpTools) {
      this.announcedMcpToolNames.add(tool.name);
    }
    this.pendingAddedMcpTools.clear();
    this.pendingRemovedMcpToolNames.clear();
  }

  /**
   * Per-turn delta for skills/commands that became invocable after session start
   * — skills enabled mid-session (e.g. via `/skills`) and MCP prompts added after
   * startup. Emitted as a tail `<system-reminder>` only, so it never mutates the
   * cached tools/system/messages prefix. Deduped via `announcedSkillReminderKeys`.
   *
   * The first call after a (re)built startup prelude seeds the announced set from
   * the current skills and emits nothing — the startup snapshot already listed
   * them (mirrors Claude Code's `suppressNextSkillListing` and its decision not
   * to re-inject the listing after compaction). Conditional path-activations are
   * announced inline on the tool result by `coreToolScheduler`, so they are
   * recorded here as announced (not re-queued) to avoid a double announcement.
   *
   * 日本語
   * セッション開始後に呼び出せるようになったスキルやコマンドを、ターンごとの差分として案内します。対象には /skills などで途中から有効にしたスキルや、起動後に追加された MCP プロンプトが含まれます。
   * 末尾の <system-reminder> にだけ出力するため、キャッシュされるツール、システム指示、メッセージの接頭辞は変えません。announcedSkillReminderKeys で重複を取り除きます。
   * 起動時の前置きを作成・再構築した後の初回呼び出しでは、現在のスキルで案内済み集合を初期化し、案内は出しません。起動時のスナップショットですでに列挙しているためです。Claude Code の suppressNextSkillListing や、圧縮後に一覧を再挿入しない挙動と同じです。条件付きパスで有効にしたスキルは coreToolScheduler がツール結果の中で直接案内し、ここでは案内済みと記録して、重複してキューへ入れないようにします。
   */
  private async drainSkillAndCommandReminders(): Promise<void> {
    const toolRegistry = this.config.getToolRegistry();
    // Only relevant when the model can actually invoke skills (subagents often
    // run without the Skill tool).
    //
    // 日本語
    // モデルが実際にスキルを呼び出せる場合だけ関係します。
    // サブエージェントは Skill ツールなしで実行することがよくあります。
    if (!toolRegistry?.getTool(ToolNames.SKILL)) {
      return;
    }
    const skillManager = this.config.getSkillManager();
    if (!skillManager) {
      return;
    }

    let entries: AvailableSkillEntry[];
    try {
      ({ entries } = await collectAvailableSkillEntries(
        skillManager,
        this.config,
      ));
    } catch (error) {
      debugLogger.warn(
        'drainSkillAndCommandReminders: collectAvailableSkillEntries failed',
        error,
      );
      return;
    }

    const turnSkillView = getTurnSkillSnapshot();
    if (
      turnSkillView?.skills.length &&
      this.announcedTurnSkillView !== turnSkillView.id
    ) {
      this.announcedTurnSkillView = turnSkillView.id;
      this.getChat().addHistory({
        role: 'user',
        parts: [
          {
            text: '<system-reminder>Skill bodies and base directories from earlier turns apply to those turns. Invoke the Skill tool in this turn before using a managed skill or its companion files.</system-reminder>',
          },
        ],
      });
    }

    const currentKeys = new Set(entries.map(LlmClient.skillEntryKey));
    const wasInitialized = this.skillRemindersInitialized;
    const removedNames: string[] = [];

    // Prune announced keys no longer present so a later re-enable / reconnect
    // re-announces (mirrors the MCP added-tools prune above).
    //
    // 日本語
    // 現在は存在しない案内済みのキーを除去し、
    // 後で再有効化・再接続したときにもう一度案内します。上の MCP の追加ツールの処理と同じです。
    for (const key of this.announcedSkillReminderKeys) {
      if (!currentKeys.has(key)) {
        if (wasInitialized) {
          removedNames.push(key.slice(key.indexOf(':') + 1));
        }
        this.announcedSkillReminderKeys.delete(key);
      }
    }

    // Safety net: if seedSkillReminderDedupFromSnapshot was never called (e.g.
    // edge-case construction path), mark initialized but do NOT seed from
    // current entries — no startup snapshot was shown to the model, so all
    // entries are genuinely new and should be announced by the code below.
    // Seeding here used to silently swallow late registrations (cmd:* keys
    // and MCP prompts discovered after startChat) by marking them as
    // "already announced" when the model had never seen them.
    //
    // 日本語
    // 特殊な構築経路などで seedSkillReminderDedupFromSnapshot が呼ばれなかった場合の対応です。
    // 初期化済みとして記録しますが、現在の項目で初期化しません。
    // モデルは起動時の一覧を見ていないため、現在の項目はすべて新しく、
    // 下の処理で案内する必要があります。
    // ここで初期値を設定していたときは、cmd:* キーや startChat 後の MCP プロンプトなど、
    // 後から登録された項目も案内済みとマークしていました。
    // モデルが一度も見ていない項目なのに、通知なしに除外していました。
    if (!this.skillRemindersInitialized) {
      this.skillRemindersInitialized = true;
    }

    // Consume skill keys that coreToolScheduler announced inline on a tool
    // result this turn (e.g. path-activated conditional skills). Mark them as
    // announced so the drain below does not re-announce them. This fixes the
    // subagent shared-SkillManager case: the inline reminder lands in the
    // subagent's discarded transcript, but the parent's drain now skips those
    // keys because the scheduler recorded them on the shared Config.
    //
    // 日本語
    // coreToolScheduler がこのターンのツール結果に直接載せたスキルのキーを消費します。
    // パスで条件付きに有効になったスキルなどです。案内済みと記録し、
    // 下の処理が案内を繰り返さないようにします。
    // サブエージェントと SkillManager を共有する場合、直接の案内は
    // サブエージェントの破棄されるトランスクリプトに入ります。
    // スケジューラーが共有の Config に記録したこれらのキーは、親の読み出しでスキップします。
    const inlineKeys = this.config.consumeInlineAnnouncedSkillKeys();
    for (const key of inlineKeys) {
      this.announcedSkillReminderKeys.add(key);
    }

    // Announce every genuinely new skill/command that was not already
    // announced — either in the startup snapshot, a prior drain, or inline
    // by coreToolScheduler above.
    //
    // 日本語
    // 本当に新しく、まだ案内済みでないスキルやコマンドをすべて通知します。
    // 起動時の一覧、過去の読み出し、
    // または上の coreToolScheduler のツール結果で案内済みの項目は除きます。
    const newEntries: AvailableSkillEntry[] = [];
    for (const entry of entries) {
      const key = LlmClient.skillEntryKey(entry);
      if (this.announcedSkillReminderKeys.has(key)) {
        continue;
      }
      this.announcedSkillReminderKeys.add(key);
      newEntries.push(entry);
    }

    if (newEntries.length === 0 && removedNames.length === 0) {
      return;
    }
    const reminder = buildChangedSkillsReminder(newEntries, removedNames);
    if (!reminder) {
      return;
    }
    this.getChat().addHistory({
      role: 'user',
      parts: [{ text: reminder }],
    });
  }

  private async drainAgentReminders(): Promise<void> {
    const toolRegistry = this.config.getToolRegistry();
    if (!toolRegistry?.getTool(ToolNames.AGENT)) {
      return;
    }

    if (!this.agentRemindersInitialized) {
      await this.seedAgentReminderDedupFromCurrent();
      return;
    }

    let agents: AgentAvailabilityEntry[];
    try {
      agents = await this.config.getSubagentManager().listSubagents();
    } catch (error) {
      debugLogger.warn('drainAgentReminders: listSubagents failed', error);
      return;
    }

    const currentByName = new Map(agents.map((agent) => [agent.name, agent]));
    const addedAgents: AgentAvailabilityEntry[] = [];
    const removedAgentNames: string[] = [];

    for (const name of this.announcedAgentReminderNames) {
      if (!currentByName.has(name)) {
        removedAgentNames.push(name);
      }
    }

    for (const agent of currentByName.values()) {
      if (this.announcedAgentReminderNames.has(agent.name)) {
        continue;
      }
      addedAgents.push({
        name: agent.name,
        description: agent.description,
      });
    }

    const reminder = buildChangedAgentsReminder(addedAgents, removedAgentNames);
    if (!reminder) {
      return;
    }
    this.getChat().addHistory({
      role: 'user',
      parts: [{ text: reminder }],
    });

    for (const name of removedAgentNames) {
      this.announcedAgentReminderNames.delete(name);
    }
    for (const agent of addedAgents) {
      this.announcedAgentReminderNames.add(agent.name);
    }
  }

  private async fireSessionStartHook(
    source: SessionStartSource,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const hookSystem = this.config.getHookSystem();
    if (
      this.config.getDisableAllHooks() ||
      !hookSystem ||
      (!this.config.hasHooksForEvent('SessionStart') &&
        !this.config.hasHooksForEvent('FileChanged'))
    ) {
      return undefined;
    }

    try {
      const output = signal
        ? await hookSystem.fireSessionStartEvent(
            source,
            this.config.getModel() ?? '',
            approvalModeToPermissionMode(this.config.getApprovalMode()),
            undefined,
            signal,
          )
        : await hookSystem.fireSessionStartEvent(
            source,
            this.config.getModel() ?? '',
            approvalModeToPermissionMode(this.config.getApprovalMode()),
          );
      signal?.throwIfAborted();
      return output?.getAdditionalContext()?.trim() || undefined;
    } catch (err) {
      signal?.throwIfAborted();
      this.config.getDebugLogger().warn(`SessionStart hook failed: ${err}`);
      return undefined;
    }
  }

  async startChat(
    extraHistory?: Content[],
    sessionStartSource = extraHistory
      ? SessionStartSource.Resume
      : SessionStartSource.Startup,
    signal?: AbortSignal,
  ): Promise<LlmChat> {
    signal?.throwIfAborted();
    this.lastDeliveredMemoryTreeRevision = undefined;
    this.trustedUserAnswers.clear();
    this.forceFullIdeContext = true;
    // Clear stale cache params on session reset to prevent cross-session leakage
    //
    // 日本語
    // セッションリセット時に古いキャッシュ用のパラメーターを消去し、ほかのセッションに持ち越さないようにします。
    clearCacheSafeParams();

    const profiler = createSessionStartProfiler(sessionStartSource, {
      sessionId: this.config.getSessionId(),
    });
    let history: Content[] = [];
    let snapshotEntries: AvailableSkillEntry[] = [];
    let deferredReminderCount = 0;
    const finishProfile = (ok: boolean) => {
      profiler.finish({
        ok,
        extraHistoryLength: extraHistory?.length ?? 0,
        historyLength: history.length,
        snapshotEntryCount: snapshotEntries.length,
        deferredReminderCount,
      });
    };

    try {
      // Warm the tool registry before building startup reminders and tool
      // declarations. Revealed-deferred state is NOT cleared here because
      // startChat is also taken by the compression path (which preserves the
      // session); `/clear` clears the revealed set via resetChat() before
      // calling us.
      //
      // 日本語
      // 起動時の案内とツール宣言を作る前に、ツールレジストリを準備します。
      // 公開済みの遅延ツールの状態は、ここでは消去しません。
      // セッションを維持する圧縮でも startChat を使うためです。
      // /clear の場合は、この処理を呼ぶ前に
      // resetChat() で公開済みの集合を消去します。
      const toolRegistry = this.config.getToolRegistry();
      await profiler.time('tool_registry_warm', () => toolRegistry.warmAll());
      toolRegistry.syncReviewedDeclarations?.(extraHistory ?? []);
      const codeModeOnly =
        this.config.getToolMode?.() === ToolMode.CodeModeOnly;
      const deferredSummary = toolRegistry.getDeferredToolSummary();
      // Resume support: when a transcript contains prior calls to a deferred
      // tool, re-reveal that tool so `setTools()` below sends its schema in
      // the declaration list. Without this, the model sees history like
      // "I called foo_tool, got result" but the API rejects a follow-up
      // call to foo_tool because the schema is absent. This must happen
      // BEFORE `resolveDeferredToolsForReminder()` runs so the resumed tools
      // are correctly filtered out of the startup reminder built below.
      //
      // 日本語
      // 再開時の対応です。トランスクリプトに遅延ツールの過去の呼び出しがあるときは、
      // そのツールを再び公開し、下の setTools() が
      // 宣言にスキーマを入れて送信できるようにします。
      // そうしないとモデルは、たとえば foo_tool を呼んで結果を得た履歴を見ても、
      // スキーマがないため後続の呼び出しが API に拒否されます。
      // resolveDeferredToolsForReminder() より前に処理し、
      // 下で作る起動時の案内から、再開時に公開したツールを正しく除きます。
      if (!codeModeOnly) {
        profiler.timeSync('resume_deferred_tool_reveal', () => {
          this.revealDeferredToolsReferencedInHistory(
            deferredSummary,
            () => extraHistory,
          );
        });
      }
      // Budget-based deferred-tool preload runs BEFORE the deferred
      // reminder is resolved so preloaded tools are filtered out of the
      // startup reminder and never enter the announced set.
      //
      // 日本語
      // 予算に応じた遅延ツールの事前公開は、遅延ツールの案内を組み立てる前に行います。
      // 事前公開したツールを起動時の案内から除き、
      // 案内済みの集合にも入れないためです。
      profiler.timeSync('deferred_tool_preload', () => {
        this.preloadDeferredToolsWithinBudget();
      });
      const deferredTools = profiler.timeSync('deferred_reminder_setup', () => {
        const resolved = this.resolveDeferredToolsForReminder(deferredSummary);
        this.rememberAnnouncedDeferredTools(resolved);
        this.rememberAnnouncedMcpServerInstructions(
          toolRegistry.getMcpServerInstructions(),
        );
        return resolved;
      });
      deferredReminderCount = deferredTools?.length ?? 0;
      // Snapshot what this session declares once the registry is warm, the
      // preload has settled, and the deferred-reminder resolution has run —
      // its incomplete-bridge fallback eagerly reveals ordinary deferred
      // tools into the declaration list, and the snapshot must include them
      // so the prompt built below keeps the guidance for tools the model can
      // actually call. The prompt gates its tool-specific text on this set
      // and `/context` reports the same set (#12032). Mid-session reveals
      // deliberately do not update this: they change only the tools block,
      // keeping the cached system prefix stable.
      //
      // Not wrapped in a profiler stage: it is a map over declarations the
      // registry has already built, and the startup stage list is asserted in
      // client.test.ts — a stage here would be noise in that profile.
      //
      // Optional call: partial Config stubs (tests, derived agent shims) do not
      // carry the setter, and a missing snapshot simply leaves the prompt
      // ungated rather than failing session startup.
      //
      // 日本語
      // レジストリの準備、事前公開、遅延ツールの案内の解決が終わった時点で、
      // このセッションが宣言するツールのスナップショットを作ります。
      // 橋渡しが揃わない場合のフォールバックは通常の遅延ツールを先に公開して、
      // 宣言リストに入れます。それらもスナップショットに含め、
      // 下で作るプロンプトに、モデルが実際に使えるツールの案内を残します。
      // プロンプトはこの集合を見てツール固有の説明を含めるか決めます。
      // /context も同じ集合を表示します（#12032）。
      // セッション途中での公開はツールのブロックだけを変更し、この集合は更新しません。
      // キャッシュするシステム指示の接頭辞を維持するためです。
      //
      // レジストリが構築済みの宣言を集めるだけなので、プロファイラーの段階には含めません。
      // 起動時の段階一覧は client.test.ts で検証しており、
      // ここを追加してもプロファイルの情報量は増えません。
      //
      // この呼び出しは任意です。テストや派生エージェントの補助実装で使う
      // 部分的な Config のスタブにはセッターがない場合があります。
      // スナップショットがなくても起動は失敗せず、プロンプトの絞り込みを省くだけです。
      const declaredTools = new Set(
        toolRegistry
          .getFunctionDeclarations()
          .map((declaration) => declaration.name)
          .filter((name): name is string => Boolean(name)),
      );
      this.config.setPromptToolSnapshot?.(declaredTools);
      // The bridge test mirrors resolveDeferredToolsForReminder's
      // registration-based check: a permission-deferred Agent withheld from
      // the eager reveal in an incomplete-bridge session is neither declared
      // nor bridge-reachable, so it correctly reads unreachable here.
      //
      // 日本語
      // 橋渡しの判定は、resolveDeferredToolsForReminder と同じく登録の有無を調べます。
      // 許可を保留した Agent が、橋渡しの揃わないセッションで
      // 事前公開されなければ、宣言も橋渡しからの呼び出しもできません。
      // ここでは正しく利用不能として報告します。
      this.config.setPromptAgentReachable?.(
        declaredTools.has(ToolNames.AGENT) ||
          (isDeferredToolBridgeAvailable(toolRegistry) &&
            deferredSummary.some(({ name }) => name === ToolNames.AGENT)),
      );
      [history, snapshotEntries] = await profiler.time(
        'initial_chat_history',
        () =>
          getInitialChatHistory(this.config, extraHistory, {
            gitStatus: this.getCachedGitStatus(),
          }),
      );
      this.config
        .getMemoryManager()
        .restoreMemoryBodiesPresentInHistory(
          collectResidentMemoryBodies(history),
        );
      profiler.timeSync('skill_reminder_seed', () => {
        this.seedSkillReminderDedupFromSnapshot(snapshotEntries);
      });
      await profiler.time('agent_reminder_seed', () =>
        this.seedAgentReminderDedupFromCurrent(),
      );
      this.coreSystemPromptSource = undefined;
      const systemInstruction = profiler.timeSync('system_instruction', () =>
        this.getMainSessionSystemInstruction(),
      );

      const chat = profiler.timeSync(
        'gemini_chat_construct',
        () =>
          new LlmChat(
            this.config,
            {
              systemInstruction,
            },
            history,
            this.config.getChatRecordingService(),
            uiTelemetryService,
          ),
      );
      chat.setSystemInstructionResolver((model) =>
        this.getMainSessionSystemInstruction(model),
      );
      chat.enableManualPlanExitNotices();
      chat.enablePermissionContext();
      chat.setCompressionObserver(
        this.compressionObserver,
        this.compressionObserverOptions,
      );
      this.chat = chat;

      // Repair any dangling `model[functionCall]` whose `functionResponse`
      // never made it back into the transcript before we wrote the JSONL.
      // The common cause is a process crash / OOM / SIGKILL between the
      // partial-tool_use push (see `processStreamResponse`) and the React
      // scheduler's tool_result submission. Without this pass, the first
      // API call on a resumed session would 400 with the same
      // `tool_use_id ... corresponding tool_use` error this whole
      // subsystem is trying to escape. (Belt-and-suspenders: the same
      // helper runs again inside `chat.sendMessageStream` after the user
      // content is pushed, so a dangling left here by setHistory /
      // compaction reordering is also caught — but doing it here keeps
      // any pre-send code reading `chat.history` from seeing a malformed
      // shape.)
      //
      // 日本語
      // 対応する functionResponse がない model[functionCall] を補修します。
      // JSONL を書き出す前に、応答がトランスクリプトまで戻らなかったものが対象です。
      // 多くの場合、プロセスのクラッシュ、メモリー不足、SIGKILL が、
      // 一部の tool_use の追加（processStreamResponse を参照）と、
      // React のスケジューラーによる tool_result の送信の間に発生したことが原因です。
      // 補修しないとセッション再開後の最初の API 呼び出しが400になり、
      // tool_use_id に対応する tool_use がないという、
      // この機構で防いでいるエラーが返ります。
      // 同じヘルパーは chat.sendMessageStream でも、ユーザーの内容を追加した後に実行します。
      // setHistory や圧縮による並べ替えで残った未対応の呼び出しも、
      // そこで検出できます。さらにここで実行することで、
      // 送信前に chat.history を読む処理が
      // 不正な履歴を受け取らないようにします。
      profiler.timeSync('orphan_tool_use_repair', () => {
        const preserveCallIds =
          (this.config.getPreserveRestorableAskUserQuestion?.() ??
          this.config.getRestoreAskUserQuestion?.())
            ? restorableAskUserQuestionCallIds(chat.peekLastHistoryEntry())
            : undefined;
        this.repairOrphanedToolUseTurnsInHistory(
          undefined,
          preserveCallIds ? { preserveCallIds } : undefined,
        );
      });

      const sessionStartAdditionalContext = await profiler.time(
        'session_start_hook',
        () => this.fireSessionStartHook(sessionStartSource, signal),
      );
      this.lastSessionStartContext = sessionStartAdditionalContext;
      this.lastSessionStartSource = sessionStartAdditionalContext
        ? sessionStartSource
        : undefined;

      if (sessionStartAdditionalContext) {
        profiler.timeSync('session_start_context_apply', () => {
          chat.applySessionStartContext(
            sessionStartAdditionalContext,
            sessionStartSource,
          );
        });
      }

      // setTools() intentionally keeps its own warmAll() guard, so this stage
      // overlaps with tool_registry_warm while preserving the startup path.
      //
      // 日本語
      // setTools() は独自の warmAll() の確認を意図的に残しています。
      // 起動の経路を維持しつつ、この段階は tool_registry_warm と一部重なります。
      await profiler.time('set_tools', () =>
        this.setTools({ skipHistoryReveal: true }),
      );
      signal?.throwIfAborted();

      finishProfile(true);
      return this.chat;
    } catch (error) {
      finishProfile(false);
      signal?.throwIfAborted();
      await reportError(
        error,
        'Error initializing chat session.',
        history,
        'startChat',
      );
      throw new Error(`Failed to initialize chat: ${getErrorMessage(error)}`);
    }
  }

  private getIdeContextParts(forceFullContext: boolean): {
    contextParts: string[];
    newIdeContext: IdeContext | undefined;
  } {
    const currentIdeContext = ideContextStore.get();
    if (!currentIdeContext) {
      return { contextParts: [], newIdeContext: undefined };
    }

    if (forceFullContext || !this.lastSentIdeContext) {
      // Send full context as plain text
      //
      // 日本語
      // コンテキスト全体をプレーンテキストで送ります。
      const openFiles = currentIdeContext.workspaceState?.openFiles || [];
      const activeFile = openFiles.find((f) => f.isActive);
      const otherOpenFiles = openFiles
        .filter((f) => !f.isActive)
        .map((f) => f.path);

      const contextLines: string[] = [];

      if (activeFile) {
        contextLines.push('Active file:');
        contextLines.push(`  Path: ${activeFile.path}`);
        if (activeFile.cursor) {
          contextLines.push(
            `  Cursor: line ${activeFile.cursor.line}, character ${activeFile.cursor.character}`,
          );
        }
        if (activeFile.selectedText) {
          contextLines.push('  Selected text:');
          contextLines.push('```');
          contextLines.push(activeFile.selectedText);
          contextLines.push('```');
        }
      }

      if (otherOpenFiles.length > 0) {
        if (contextLines.length > 0) {
          contextLines.push('');
        }
        contextLines.push('Other open files:');
        for (const filePath of otherOpenFiles) {
          contextLines.push(`  - ${filePath}`);
        }
      }

      if (contextLines.length === 0) {
        return { contextParts: [], newIdeContext: currentIdeContext };
      }

      const contextParts = [
        "Here is the user's current editor context. Use it when relevant, including to answer questions about the active file, open files, cursor, or selected text.",
        contextLines.join('\n'),
      ];

      debugLogger.debug(contextParts.join('\n'));
      return {
        contextParts,
        newIdeContext: currentIdeContext,
      };
    } else {
      // Calculate and send delta as plain text
      //
      // 日本語
      // 差分を計算し、プレーンテキストで送ります。
      const changeLines: string[] = [];

      const lastFiles = new Map(
        (this.lastSentIdeContext.workspaceState?.openFiles || []).map(
          (f: File) => [f.path, f],
        ),
      );
      const currentFiles = new Map(
        (currentIdeContext.workspaceState?.openFiles || []).map((f: File) => [
          f.path,
          f,
        ]),
      );

      const openedFiles: string[] = [];
      for (const [path] of currentFiles.entries()) {
        if (!lastFiles.has(path)) {
          openedFiles.push(path);
        }
      }
      if (openedFiles.length > 0) {
        changeLines.push('Files opened:');
        for (const filePath of openedFiles) {
          changeLines.push(`  - ${filePath}`);
        }
      }

      const closedFiles: string[] = [];
      for (const [path] of lastFiles.entries()) {
        if (!currentFiles.has(path)) {
          closedFiles.push(path);
        }
      }
      if (closedFiles.length > 0) {
        if (changeLines.length > 0) {
          changeLines.push('');
        }
        changeLines.push('Files closed:');
        for (const filePath of closedFiles) {
          changeLines.push(`  - ${filePath}`);
        }
      }

      const lastActiveFile = (
        this.lastSentIdeContext.workspaceState?.openFiles || []
      ).find((f: File) => f.isActive);
      const currentActiveFile = (
        currentIdeContext.workspaceState?.openFiles || []
      ).find((f: File) => f.isActive);

      if (currentActiveFile) {
        if (!lastActiveFile || lastActiveFile.path !== currentActiveFile.path) {
          if (changeLines.length > 0) {
            changeLines.push('');
          }
          changeLines.push('Active file changed:');
          changeLines.push(`  Path: ${currentActiveFile.path}`);
          if (currentActiveFile.cursor) {
            changeLines.push(
              `  Cursor: line ${currentActiveFile.cursor.line}, character ${currentActiveFile.cursor.character}`,
            );
          }
          if (currentActiveFile.selectedText) {
            changeLines.push('  Selected text:');
            changeLines.push('```');
            changeLines.push(currentActiveFile.selectedText);
            changeLines.push('```');
          }
        } else {
          const lastCursor = lastActiveFile.cursor;
          const currentCursor = currentActiveFile.cursor;
          if (
            currentCursor &&
            (!lastCursor ||
              lastCursor.line !== currentCursor.line ||
              lastCursor.character !== currentCursor.character)
          ) {
            if (changeLines.length > 0) {
              changeLines.push('');
            }
            changeLines.push('Cursor moved:');
            changeLines.push(`  Path: ${currentActiveFile.path}`);
            changeLines.push(
              `  New position: line ${currentCursor.line}, character ${currentCursor.character}`,
            );
          }

          const lastSelectedText = lastActiveFile.selectedText || '';
          const currentSelectedText = currentActiveFile.selectedText || '';
          if (lastSelectedText !== currentSelectedText) {
            if (changeLines.length > 0) {
              changeLines.push('');
            }
            changeLines.push('Selection changed:');
            changeLines.push(`  Path: ${currentActiveFile.path}`);
            if (currentSelectedText) {
              changeLines.push('  Selected text:');
              changeLines.push('```');
              changeLines.push(currentSelectedText);
              changeLines.push('```');
            } else {
              changeLines.push('  Selected text: (none)');
            }
          }
        }
      } else if (lastActiveFile) {
        if (changeLines.length > 0) {
          changeLines.push('');
        }
        changeLines.push('Active file changed:');
        changeLines.push('  No active file');
        changeLines.push(`  Previous path: ${lastActiveFile.path}`);
      }

      if (changeLines.length === 0) {
        return { contextParts: [], newIdeContext: currentIdeContext };
      }

      const contextParts = [
        "Here is a summary of changes in the user's current editor context. Use it with the previous editor context when relevant, including to answer questions about the active file, open files, cursor, or selected text.",
        changeLines.join('\n'),
      ];

      debugLogger.debug(contextParts.join('\n'));
      return {
        contextParts,
        newIdeContext: currentIdeContext,
      };
    }
  }

  /**
   * Schedules the memory work due when a response ends without tool calls.
   * A host calls this at turn completion if the client did not schedule it.
   * `skipMemoryExtraction` is {@link SendMessageOptions.skipMemoryExtraction}.
   *
   * 日本語
   * ツール呼び出しなしで応答が終わったときに実行するメモリー処理を予約します。
   * クライアントが予約しなければ、ホストがターン完了時に呼び出します。skipMemoryExtraction は SendMessageOptions.skipMemoryExtraction を参照してください。
   */
  runManagedAutoMemoryBackgroundTasks(
    messageType: SendMessageType,
    { skipMemoryExtraction = false }: { skipMemoryExtraction?: boolean } = {},
  ): void {
    // During shutdown, skip all background memory tasks so the process
    // can exit cleanly without spawning new work.
    //
    // 日本語
    // シャットダウン中は、バックグラウンドのメモリータスクをすべて省き、
    // 新しい作業を起動せず、プロセスが正常に終了できるようにします。
    if (this.shutdownRequested) {
      debugLogger.debug(
        'Skipping background memory tasks: shutdown requested.',
      );
      return;
    }

    // autoSkill counts tool calls and can trigger on both UserQuery and
    // ToolResult turns so the threshold can fire mid-session.
    //
    // 日本語
    // autoSkill はツール呼び出しを数え、UserQuery と ToolResult の
    // どちらのターンでもしきい値に達したら動作できます。
    if (
      messageType === SendMessageType.UserQuery ||
      messageType === SendMessageType.ToolResult
    ) {
      const projectRoot = this.config.getProjectRoot();
      const sessionId = this.config.getSessionId();
      const history = this.getHistoryShallow();
      const mgr = this.config.getMemoryManager();
      const autoSkillEnabled = this.config.getAutoSkillEnabled();

      if (autoSkillEnabled) {
        const skillReviewResult = mgr.scheduleSkillReview({
          projectRoot,
          sessionId,
          history,
          config: this.config,
          toolCallCount: this.toolCallCount,
          skillsModified: this.skillsModifiedInSession,
          enabled: autoSkillEnabled,
          threshold: AUTO_SKILL_THRESHOLD,
          confirmBeforePersist: this.config.getAutoSkillConfirmEnabled(),
        });
        if (skillReviewResult.status === 'scheduled') {
          // Reset tool-call counter when a review is dispatched so the next
          // review only fires after a full new threshold worth of tool calls.
          //
          // 日本語
          // レビューをディスパッチしたらツール呼び出しのカウンターを戻し、
          // 次のレビューは新たにしきい値の件数が積み上がるまで待ちます。
          this.toolCallCount = 0;
          if (skillReviewResult.promise) {
            this.pendingMemoryTaskPromises.push(
              skillReviewResult.promise
                .then((record) => {
                  const touched = record.metadata?.['touchedSkillFiles'];
                  return Array.isArray(touched) ? touched.length : 0;
                })
                .catch((error: unknown) => {
                  debugLogger.warn(
                    'Failed to run managed skill review.',
                    error,
                  );
                  return 0;
                }),
            );
          }
        } else if (
          skillReviewResult.status === 'skipped' &&
          skillReviewResult.skippedReason === 'already_running' &&
          this.toolCallCount >= AUTO_SKILL_THRESHOLD
        ) {
          // A review is already in-flight; reset the counter so that when the
          // current review completes the next call doesn't immediately trigger
          // another review without accumulating a fresh threshold of tool calls.
          //
          // 日本語
          // すでにレビューが進行中です。カウンターをリセットし、
          // 現在のレビューの完了直後に、
          // 新たなしきい値の件数を待たず次が始まらないようにします。
          this.toolCallCount = 0;
        }
        // Always reset the skills-modified flag after the scheduleSkillReview
        // check, regardless of whether a review was dispatched. This prevents
        // a deadlock where skillsModifiedInSession stays true forever: when
        // the flag is set, scheduleSkillReview returns 'skipped' immediately
        // (never 'scheduled'), so without this reset the flag can never clear.
        //
        // 日本語
        // レビューをディスパッチしたかどうかにかかわらず、
        // scheduleSkillReview の確認後にスキル変更フラグをリセットします。
        // これにより skillsModifiedInSession が有効なまま動けなくなるのを防ぎます。
        // フラグが有効なとき scheduleSkillReview はすぐ 'skipped' を返し、
        // 'scheduled' は返さないため、ここでリセットしなければ解除できません。
        this.skillsModifiedInSession = false;
      }
    }

    if (
      messageType !== SendMessageType.UserQuery &&
      messageType !== SendMessageType.ToolResult
    ) {
      return;
    }

    const projectRoot = this.config.getProjectRoot();
    const mgr = this.config.getMemoryManager();

    if (!this.config.getManagedAutoMemoryEnabled()) {
      return;
    }

    for (const scope of ['project', 'user'] as const) {
      void mgr
        .scheduleMetadataMigration({
          projectRoot,
          scope,
          config: this.config,
        })
        .catch((error: unknown) => {
          debugLogger.warn(
            `Failed to schedule ${scope} memory metadata migration.`,
            error,
          );
        });
    }

    // Extract and Dream stay once per user query; migration also needs the
    // completed ToolResult path so tool-using turns can activate recall.
    //
    // 日本語
    // Extract と Dream はユーザーの問い合わせごとに1回です。
    // 移行した処理では完了した ToolResult も扱い、ツールを使うターンでも検索を有効にします。
    if (messageType !== SendMessageType.UserQuery) {
      return;
    }
    // A session agent's hidden session is agent-to-agent work, not the
    // person's conversation: extracting from it would add a model call to
    // every agent turn and feed agent chatter into the person's memory.
    //
    // 日本語
    // セッションエージェントの非表示のセッションは、エージェント同士の作業です。
    // そこから情報を抽出すると、各エージェントターンにモデル呼び出しが加わり、
    // エージェント同士のやり取りがユーザーのメモリーに入ります。
    if (this.config.isSessionAgentSession?.() === true) {
      return;
    }
    // A relayed message is often not the person's own: extracting at its stop
    // would add model calls to every relayed event, learning from turns the
    // person did not take.
    //
    // 日本語
    // 中継したメッセージには本人の発言でないものが多くあります。
    // 停止時に抽出すると、中継イベントごとにモデルを呼び、本人が実行していない
    // ターンからメモリーを学習します。
    if (skipMemoryExtraction) {
      return;
    }

    const sessionId = this.config.getSessionId();
    const history = this.getHistoryShallow();
    const extractPromise = mgr
      .scheduleExtract({
        projectRoot,
        sessionId,
        history,
        config: this.config,
        ...(getExtractNoopSkipTurns() > 0 && {
          // The next prompt's known base; see isBelowCompactionWarn.
          //
          // 日本語
          // 次のプロンプトで、すでに分かっている基準値です。isBelowCompactionWarn を参照してください。
          belowCompactionWarn: isBelowCompactionWarn(
            this.config,
            this.getChat().getLastPromptTokenCount() +
              this.getChat().getLastOutputTokenCount(),
          ),
        }),
      })
      .then((result) => result.touchedTopics.length)
      .catch((error: unknown) => {
        debugLogger.warn(
          'Failed to schedule managed auto-memory extraction.',
          error,
        );
        return 0;
      });
    this.pendingMemoryTaskPromises.push(extractPromise);

    const dreamPromise = mgr
      .scheduleDream({
        projectRoot,
        sessionId,
        config: this.config,
      })
      .then((schedResult) => {
        if (schedResult.status === 'scheduled' && schedResult.promise) {
          return schedResult.promise.then((state) => {
            const topics = state.metadata?.['touchedTopics'] as
              | string[]
              | undefined;
            return topics ? topics.length : 0;
          });
        }
        return 0;
      })
      .catch((error: unknown) => {
        debugLogger.warn(
          'Failed to schedule managed auto-memory dream.',
          error,
        );
        return 0;
      });
    this.pendingMemoryTaskPromises.push(dreamPromise);
  }

  /**
   * Returns and clears the list of pending background memory task promises.
   * Each promise resolves with the number of memory files touched (0 = nothing
   * was written, caller should ignore).
   *
   * 日本語
   * 保留中のバックグラウンドのメモリータスクの Promise を一覧で返し、一覧を空にします。
   * 各 Promise は変更したメモリーファイルの件数で解決します。0 は書き込まなかった場合で、呼び出し側は無視します。
   */
  consumePendingMemoryTaskPromises(): Array<Promise<number>> {
    const promises = this.pendingMemoryTaskPromises;
    this.pendingMemoryTaskPromises = [];
    return promises;
  }

  getPendingMemoryTaskPromises(): Array<Promise<number>> {
    return [...this.pendingMemoryTaskPromises];
  }

  removePendingMemoryTaskPromises(
    promises: ReadonlyArray<Promise<number>>,
  ): void {
    const completed = new Set(promises);
    this.pendingMemoryTaskPromises = this.pendingMemoryTaskPromises.filter(
      (promise) => !completed.has(promise),
    );
  }

  recordCompletedToolCall(
    toolName: string,
    args?: Record<string, unknown>,
  ): void {
    this.rememberCompletedToolName(toolName);

    if (args && SKILL_WRITE_TOOL_NAMES.has(toolName)) {
      const filePath = args['file_path'] ?? args['path'] ?? args['target_file'];
      if (
        typeof filePath === 'string' &&
        isProjectSkillPath(filePath, this.config.getProjectRoot())
      ) {
        this.skillsModifiedInSession = true;
      }
    }
    this.toolCallCount += 1;
  }

  private rememberCompletedToolName(toolName: string): void {
    const normalizedToolName = toolName.trim();
    if (!normalizedToolName) {
      return;
    }
    this.recentCompletedToolNames = [
      ...this.recentCompletedToolNames.filter(
        (name) => name !== normalizedToolName,
      ),
      normalizedToolName,
    ].slice(-MAX_RECENT_TOOL_NAMES_FOR_MEMORY);
  }

  private seedRecentCompletedToolNamesFromHistory(history: Content[]): void {
    const completedCallIds = new Set<string>();
    const refusedBridgeCallIds = new Set<string>();
    const cancelledBridgeCallIds = new Set<string>();
    for (const message of history) {
      for (const part of message.parts ?? []) {
        const response = part.functionResponse;
        const responseId = response?.id;
        if (responseId) {
          completedCallIds.add(responseId);
          const error = response.response?.['error'];
          if (
            typeof error === 'string' &&
            error.startsWith(DEFERRED_TOOL_CALL_REFUSAL_PREFIX)
          ) {
            refusedBridgeCallIds.add(responseId);
          } else if (
            typeof error === 'string' &&
            error.startsWith(DEFERRED_TOOL_CALL_CANCELLATION_PREFIX)
          ) {
            cancelledBridgeCallIds.add(responseId);
          }
        }
      }
    }

    this.recentCompletedToolNames = [];
    for (const message of history) {
      for (const part of message.parts ?? []) {
        const call = part.functionCall;
        if (!call?.name) {
          continue;
        }
        if (call.id && !completedCallIds.has(call.id)) {
          continue;
        }
        if (call.id && cancelledBridgeCallIds.has(call.id)) {
          continue;
        }
        // Bridged calls replay from history under the tool_call envelope;
        // seed the resolved target name so resume matches what the live
        // path records (recordCompletedToolCall sees the resolved name).
        //
        // 日本語
        // 橋渡しの呼び出しは、履歴から tool_call で包んだ形で再生されます。
        // 解決済みの対象ツール名で初期化し、実行時の経路と同じ名前で記録します。
        // recordCompletedToolCall は解決済みの名前を受け取るためです。
        const callArgs = call.args as Record<string, unknown> | undefined;
        const bridgedName = callArgs?.['name'];
        this.rememberCompletedToolName(
          call.name === ToolNames.TOOL_CALL &&
            typeof bridgedName === 'string' &&
            !(call.id && refusedBridgeCallIds.has(call.id))
            ? bridgedName
            : call.name,
        );
      }
    }
  }

  private async microcompactHistoryBeforeSend(
    lastCompletionTimestamp: number | null,
    opts?: MicrocompactOptions,
  ): Promise<boolean> {
    try {
      const projectRoot = this.config.getProjectRoot();
      const targetDir = this.config.getTargetDir?.() ?? projectRoot;
      const owner = this.config.getProjectMemoryOwner?.();
      const mcResult = microcompactHistory(
        this.getHistoryShallow(),
        lastCompletionTimestamp,
        this.config.getClearContextOnIdle(),
        {
          ...opts,
          preserveReadFileResult: (filePath) =>
            isManagedMemoryPath(filePath, projectRoot, targetDir, owner),
        },
      );
      if (!mcResult.meta) {
        return false;
      }

      const m = mcResult.meta;
      const changed = m.tokensSaved > 0;
      if (changed) {
        // setHistory conservatively clears loaded-skill tracking.
        //
        // 日本語
        // setHistory は、読み込んだスキルの追跡状態を安全のため消去します。
        this.getChat().setHistory(
          mcResult.history,
          this.getChat().getCompletedToolCallIds(),
        );
        await this.disarmFileReadCacheAfterEviction(m, 'microcompaction');
        const memoryManager = this.config.getMemoryManager();
        if (m.unresolvedEvictedMemoryBodies > 0) {
          memoryManager.markAllMemoryBodiesEvictedFromHistory();
        } else {
          memoryManager.markMemoryBodiesEvictedFromHistory(
            m.evictedMemoryBodies ?? [],
          );
        }
      }
      if (m.triggerReason === 'size') {
        const pendingNote =
          m.pendingToolResultChars && m.pendingToolResultChars > 0
            ? ` (+${m.pendingToolResultChars} pending)`
            : '';
        const virtualAfter =
          (m.toolResultCharsAfter ?? 0) + (m.pendingToolResultChars ?? 0);
        const targetNote =
          m.toolResultsLowWatermark !== undefined
            ? `, target ${m.toolResultsLowWatermark}` +
              (virtualAfter > m.toolResultsLowWatermark
                ? ' (soft-exceeded)'
                : '')
            : '';
        debugLogger.info(
          `[TOOL-RESULT MC] tool result chars ${m.toolResultCharsBefore} > ` +
            `${m.toolResultsTotalCharsThreshold}, cleared ${m.toolsCleared} ` +
            `tool result(s) (~${m.tokensSaved} tokens), history now ` +
            `${m.toolResultCharsAfter}${pendingNote}${targetNote}, kept ` +
            `${m.toolsKept} tool result(s)`,
        );
      } else {
        debugLogger.info(
          `[TIME-BASED MC] gap ${m.gapMinutes}min > ${m.thresholdMinutes}min, ` +
            `cleared ${m.toolsCleared} tool result(s) + ${m.mediaCleared} media (~${m.tokensSaved} tokens), ` +
            `kept ${m.toolsKept} tool / ${m.mediaKept} media`,
        );
      }
      return changed;
    } catch (err) {
      debugLogger.error(
        `[MICROCOMPACTION] microcompactHistory failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  private restoreMemoryBodyStateFromHistory(): void {
    // restore (not reconcile): the response carrying any window committed
    // during this send never reached history, so bodyCoverageInHistory must
    // be cleared too — reconcile would leave it claiming the model already
    // holds bytes it never received.
    //
    // 日本語
    // 今回の送信で確定した範囲を持つ応答は、履歴へ到達しませんでした。
    // 差分の調整だけで済ませず元に戻し、bodyCoverageInHistory も消去します。
    // 残したままでは、実際には届いていない内容を
    // モデルが保持していると判断します。
    this.config
      .getMemoryManager()
      .restoreMemoryBodiesPresentInHistory(
        collectResidentMemoryBodies(this.getHistoryShallow()),
      );
  }

  private nextStopHookBlock(promptId: string, reason: string) {
    const chain = this.stopHookChains.get(promptId);
    const iterationCount = (chain?.count ?? 0) + 1;
    const reasons = [...(chain?.reasons ?? []), reason];
    const cap = this.config.getStopHookBlockingCap();
    return { iterationCount, reasons, cap, capped: iterationCount >= cap };
  }

  private recordStopHookBlock(
    promptId: string,
    iterationCount: number,
    reasons: string[],
  ): void {
    this.stopHookChains.delete(promptId);
    this.stopHookChains.set(promptId, { count: iterationCount, reasons });
    while (this.stopHookChains.size > MAX_STOP_HOOK_CHAIN_PROMPT_IDS) {
      const oldest = this.stopHookChains.keys().next().value;
      if (oldest === undefined) break;
      this.stopHookChains.delete(oldest);
    }
  }

  private clearStopHookChain(promptId: string): void {
    this.stopHookChains.delete(promptId);
  }

  /**
   * Open the turn's token budget: the session's output-token total now, and
   * the `+500k`-style target the user typed, if any. Only a user query or its
   * retry can carry a directive; a cron, goal, notification or teammate turn
   * starts with none. A retry of the same prompt keeps the snapshot it
   * already has, so the failed attempt's tokens still count against it.
   *
   * 日本語
   * ターンのトークン予算を開始します。現在のセッションの出力トークン合計と、ユーザーが入力した +500k 形式の目標値があれば取得します。
   * 予算の指示を含められるのは、ユーザーの問い合わせとその再試行だけです。cron、ゴール、通知、チームメイトのターンには初期値を持たせません。同じプロンプトの再試行はスナップショットを保持し、失敗した試行が使ったトークンも含めます。
   */
  private beginTurnBudget(
    messageType: SendMessageType,
    request: PartListUnion,
    promptId: string,
  ): void {
    const turnBudget = this.config.getTurnBudget?.();
    if (!turnBudget) return;
    const sessionId = this.config.getSessionId();
    if (
      (messageType === SendMessageType.Retry ||
        messageType === SendMessageType.UserQuery) &&
      turnBudget.current(sessionId)?.promptId === promptId
    ) {
      return;
    }
    const directive =
      messageType === SendMessageType.UserQuery ||
      messageType === SendMessageType.Retry
        ? parseTurnBudgetDirective(extractTurnBudgetDirectiveText(request))
        : null;
    turnBudget.beginTurn({
      promptId,
      sessionId,
      budget: directive?.total ?? null,
      ...(directive ? { directiveText: directive.text } : {}),
      outputTokensAtTurnStart:
        uiTelemetryService.getTotalOutputTokens(sessionId),
    });
  }

  /**
   * Runs UserPromptSubmit on a prompt before the caller expands it, so a block
   * also stops the expansion. The prompt's first UserQuery send takes
   * the result as `promptAdmission` and applies it instead of running the hook on
   * the expanded text, so hooks registered during the expansion do not check
   * this prompt, even when none was configured here.
   *
   * 日本語
   * 呼び出し側がプロンプトを展開する前に UserPromptSubmit を実行します。拒否すれば展開も止まります。
   * プロンプトの最初の UserQuery は promptAdmission でこの結果を受け取り、展開後のテキストにフックを実行し直さず適用します。ここでフックが設定されていなかった場合も、展開中に登録されたフックはこのプロンプトを検査しません。
   */
  async admitUserPrompt(
    prompt: string,
    promptId: string,
    options: {
      /** The hook's `submitted_prompt`; `prompt` when it has text by default. （フックの submitted_prompt です。既定では prompt にテキストがあればそれを使います。） */
      submittedPrompt?: string;
      /** The hook's `source`: the session that sent this prompt. （フックに渡す source です。このプロンプトを送ったセッションを表します。） */
      source?: UserPromptSource;
      signal?: AbortSignal;
    } = {},
  ): Promise<UserPromptAdmission> {
    const owner = captureHookExecutionOwner(this.config);
    const decision = await runUserPromptSubmit(
      this.config,
      prompt,
      'submittedPrompt' in options
        ? options.submittedPrompt
        : prompt.trim().length > 0
          ? prompt
          : undefined,
      options.signal,
      owner,
      options.source,
    );
    const admission: UserPromptAdmission = Object.freeze({
      blocked: decision?.blockReason !== undefined,
    });
    this.userPromptAdmissions.set(admission, {
      ...decision,
      prompt,
      promptId,
      sessionId: this.config.getSessionId(),
      owner,
    });
    return admission;
  }

  private takeUserPromptAdmission(
    admission: UserPromptAdmission,
    messageType: SendMessageType,
    promptId: string,
  ): IssuedUserPromptAdmission {
    const issued = this.userPromptAdmissions.get(admission);
    this.userPromptAdmissions.delete(admission);
    const owner = captureHookExecutionOwner(this.config);
    if (
      !issued ||
      messageType !== SendMessageType.UserQuery ||
      issued.promptId !== promptId ||
      issued.sessionId !== this.config.getSessionId() ||
      issued.owner?.runtimeId !== owner?.runtimeId ||
      issued.owner?.sessionId !== owner?.sessionId ||
      issued.owner?.agentId !== owner?.agentId
    ) {
      throw new Error('UserPromptSubmit admission does not match this prompt');
    }
    return issued;
  }

  async *sendMessageStream(
    request: PartListUnion,
    callerSignal: AbortSignal,
    prompt_id: string,
    options?: SendMessageOptions,
    turns: number = MAX_TURNS,
    managedMemoryType: SendMessageType = options?.type ??
      SendMessageType.UserQuery,
  ): AsyncGenerator<ServerLlmStreamEvent, Turn> {
    const messageType = options?.type ?? SendMessageType.UserQuery;
    const humanInput =
      messageType === SendMessageType.UserQuery &&
      !options?.isConcurrentSideQuery &&
      isTopLevelSession() &&
      options?.humanInput
        ? { text: options.humanInput.text }
        : undefined;
    const onWorkflowIntentApplied = options?.onWorkflowIntentApplied;
    const workflowModeEligible =
      options?.workflowModeEligible === true &&
      messageType === SendMessageType.UserQuery &&
      !options.isConcurrentSideQuery &&
      isTopLevelSession();
    const onPromptAdmitted = options?.onPromptAdmitted;
    const historyPromptId = options?.historyPromptId;
    if (
      options &&
      (options.humanInput ||
        onWorkflowIntentApplied ||
        options.workflowModeEligible ||
        onPromptAdmitted ||
        historyPromptId !== undefined)
    ) {
      options = {
        ...options,
        humanInput: undefined,
        onWorkflowIntentApplied: undefined,
        workflowModeEligible: undefined,
        onPromptAdmitted: undefined,
        historyPromptId: undefined,
      };
    }
    const startsInteraction =
      messageType === SendMessageType.UserQuery ||
      messageType === SendMessageType.Retry ||
      messageType === SendMessageType.Cron ||
      messageType === SendMessageType.Notification ||
      messageType === SendMessageType.Teammate ||
      messageType === SendMessageType.Goal;
    const userTurn =
      options?.userTurn?.promptId === prompt_id ? options.userTurn : undefined;
    const hasUserTurnRecord = userTurn !== undefined;
    const hasTodoWorkChain = userTurn?.todoWorkChain?.promptId === prompt_id;
    const hasFileHistory = userTurn?.fileHistory?.promptId === prompt_id;
    const hostInteractionSpan = options?.interactionSpan;
    let interactionOwner =
      hostInteractionSpan ??
      (startsInteraction ? undefined : getActiveInteractionSpan(prompt_id));
    if (interactionOwner) {
      recordInteractionActivity(prompt_id, interactionOwner);
    }
    const agentOutput = new AgentOutputMessageCapture(this.config);
    const endCurrentInteraction = (
      status: 'ok' | 'error' | 'cancelled',
      errorMessage?: string,
      errorType?: string,
    ) => {
      if (hostInteractionSpan) {
        this.interactionStartTypes.delete(prompt_id);
        return;
      }
      if (
        interactionOwner &&
        getActiveInteractionSpan(prompt_id) !== interactionOwner
      ) {
        return;
      }
      const interactionStartType = this.interactionStartTypes.get(prompt_id);
      this.interactionStartTypes.delete(prompt_id);
      const ownsStructuredOutputContract =
        interactionStartType === SendMessageType.UserQuery ||
        interactionStartType === SendMessageType.Retry;
      if (!interactionOwner) return;
      if (
        status === 'ok' &&
        ownsStructuredOutputContract &&
        this.config.getJsonSchema?.()
      ) {
        endInteractionSpan('error', {
          promptId: prompt_id,
          errorMessage: 'model did not produce structured output',
          errorType: 'structured_output_missing',
        });
        return;
      }
      if (status === 'ok') {
        agentOutput.writeToSpan(interactionOwner);
      }
      endInteractionSpan(status, {
        promptId: prompt_id,
        ...(errorMessage ? { errorMessage } : {}),
        ...(errorType ? { errorType } : {}),
      });
    };
    if (
      messageType === SendMessageType.UserQuery ||
      messageType === SendMessageType.Cron ||
      messageType === SendMessageType.Notification ||
      messageType === SendMessageType.Teammate
    ) {
      await this.config.assertCanStartTurn();
    }
    if (
      messageType === SendMessageType.UserQuery &&
      !options?.isConcurrentSideQuery
    )
      this.config.applyReasoningOverrides?.();
    const signal = options?.goalSignal
      ? AbortSignal.any([callerSignal, options.goalSignal])
      : callerSignal;
    let goalPermit = options?.goalPermit
      ? { ...options.goalPermit }
      : undefined;
    let goalTurnKey = options?.goalTurnKey;
    let goalOrigin = options?.goalOrigin;
    let goalRuntime: GoalRuntime | undefined;
    let goalPermitReleased = false;
    let unsubscribeGoalState: (() => void) | undefined;
    const pendingGoalStateEvents: GoalStateStreamEvent[] = [];
    const pendingGoalSettlementMessages: ServerLlmStreamEvent[] = [];
    const reportGoalSettlementFailure = (message: string) => {
      pendingGoalSettlementMessages.push({
        type: LlmEventType.GoalSettlementFailed,
        value: message,
      });
    };
    const closeGoalStateEvents = () => {
      const unsubscribe = unsubscribeGoalState;
      unsubscribeGoalState = undefined;
      unsubscribe?.();
    };
    const bindGoalStateEvents = (runtime: GoalRuntime) => {
      if (unsubscribeGoalState) return;
      unsubscribeGoalState = runtime.subscribe((value, cause) => {
        pendingGoalStateEvents.push({
          type: LlmEventType.GoalState,
          value,
          ...(cause !== undefined ? { cause } : {}),
        });
      });
      pendingGoalStateEvents.push({
        type: LlmEventType.GoalState,
        value: runtime.getSnapshot(),
      });
    };
    const takePendingGoalEvents = (): ServerLlmStreamEvent[] => {
      const events = pendingGoalSettlementMessages.splice(
        0,
        pendingGoalSettlementMessages.length,
      );
      events.push(
        ...pendingGoalStateEvents.splice(0, pendingGoalStateEvents.length),
      );
      return events;
    };
    const loadGoalRuntime = async (
      required: boolean,
    ): Promise<GoalRuntime | undefined> => {
      if (goalRuntime) return goalRuntime;
      try {
        const getReady = this.config.getGoalRuntimeReady;
        if (typeof getReady === 'function') {
          goalRuntime = await getReady.call(this.config);
        } else {
          const getRuntime = this.config.getGoalRuntime;
          if (typeof getRuntime === 'function') {
            goalRuntime = getRuntime.call(this.config);
          }
        }
      } catch (error) {
        if (!(error instanceof GoalPersistenceUnavailableError) || required) {
          throw error;
        }
      }
      return goalRuntime;
    };
    const releaseGoalPermitOnInterruptedExit = async (
      pauseReason?: string,
      failure?: string,
      cause?: 'stop-hook-cap',
    ) => {
      if (
        goalPermitReleased ||
        !goalPermit ||
        !goalTurnKey ||
        options?.goalSignal?.aborted
      ) {
        return;
      }

      try {
        const runtime = goalRuntime ?? (await loadGoalRuntime(true));
        if (runtime) bindGoalStateEvents(runtime);
        if (
          !runtime ||
          !sameGoalPermit(runtime.permitForTurn(goalTurnKey), goalPermit)
        ) {
          return;
        }

        if (runtime.getSnapshot().goal?.status === 'active') {
          try {
            // This is the pause that wins the race on the interactive Esc
            // path: it runs before every host's own reasoned pause, and a
            // second pause on a non-active Goal throws, so the reason has to
            // ride here or it never reaches the record. The site also runs
            // for a turn that merely failed to complete (`!normalCompletion`),
            // which is not a user interrupt and must not read as one.
            //
            // 日本語
            // 対話モードで Esc を押す経路では、この一時停止処理が先に実行されます。
            // ホストが理由を指定して一時停止するより前に動き、
            // アクティブでなくなったゴールを再び一時停止すると例外になります。
            // 理由を記録するには、この処理で渡す必要があります。
            // !normalCompletion のように、ターンが完了できなかったときもここを通ります。
            // ユーザーの中断とは異なるため、そう見える理由を記録しないようにします。
            await runtime.dispatch({
              action: 'pause',
              expectedGoalId: goalPermit.goalId,
              expectedRevision: goalPermit.revision,
              reason:
                pauseReason ??
                options?.getInterruptedGoalPauseReason?.({
                  failure,
                  ...(cause ? { cause } : {}),
                }) ??
                (cause === 'stop-hook-cap'
                  ? GOAL_PAUSE_REASON_STOP_HOOK_CAP
                  : callerSignal.aborted
                    ? GOAL_PAUSE_REASON_USER_INTERRUPT
                    : goalPauseReasonForFailure('the turn was interrupted')),
            });
          } catch (error) {
            debugLogger.warn('Failed to pause interrupted Goal turn', error);
          }
        }

        try {
          await this.config.getChatRecordingService()?.flush();
        } catch (error) {
          debugLogger.warn('Failed to flush interrupted Goal turn', error);
        }

        if (sameGoalPermit(runtime.permitForTurn(goalTurnKey), goalPermit)) {
          await runtime.finishTurn(goalPermit);
        }
        goalPermitReleased = true;
      } catch (error) {
        debugLogger.warn('Failed to release interrupted Goal turn', error);
      }
    };
    const finalizeInterruptedGoalTurn = async (
      pauseReason?: string,
      failure?: string,
      cause?: 'stop-hook-cap',
    ) => {
      await releaseGoalPermitOnInterruptedExit(pauseReason, failure, cause);
      closeGoalStateEvents();
      return takePendingGoalEvents();
    };
    let strippedRetryEntries: Content[] = [];
    const currentPushCount = () =>
      this.getChat().getUserContentPushCount?.() ?? 0;

    // Settle a carrier exactly once. With `pushCountBefore`, acceptance
    // compares the user-content push counter against that snapshot — for
    // the attached carrier the snapshot published by `GeminiChat`
    // immediately before this send's own push, for the recursive
    // continuations below the snapshot taken immediately before their
    // send. Without it (`undefined`), the send provably never pushed its
    // user content — blocked by a UserPromptSubmit hook, or any exit
    // before the push site — so restore unconditionally instead of
    // comparing the push counter: the counter is global, and a concurrent
    // submission admitted in the meantime pushes its own content into the
    // same counter, which would read as "accepted" for content THIS send
    // never pushed.
    //
    // 日本語
    // 入力を運ぶオブジェクトの処理は1回だけ確定します。
    // pushCountBefore があれば、ユーザーの内容を履歴に追加した回数をその値と比較して受け入れを判断します。
    // 添付したオブジェクトでは GeminiChat が
    // 今回の送信の追加直前に公開したスナップショットを使い、
    // 下の再帰的な継続処理では、
    // それぞれの送信の直前に取得した値を使います。undefined なら、
    // UserPromptSubmit フックで拒否した場合など、今回の送信では
    // 履歴に一度も追加していないと分かるため、条件なしで入力を復元します。
    // 追加回数は全体で共有されるため、
    // その間に受け入れた別の要求が内容を追加すると、
    // 今回は追加していなくても、このカウンターの増加が
    // 「受け入れ済み」に見えてしまいます。
    const settleSteerInput = (
      steerInput: SteerInput | undefined,
      pushCountBefore?: number,
    ) => {
      if (!steerInput || this.settledSteerInputs.has(steerInput)) return;
      this.settledSteerInputs.add(steerInput);
      try {
        if (
          pushCountBefore !== undefined &&
          currentPushCount() > pushCountBefore
        ) {
          steerInput.accept();
        } else {
          steerInput.restore();
        }
      } catch (error) {
        debugLogger.warn(`Failed to settle steer input: ${error}`);
      }
    };

    const attachedSteerInput = options?.steerInput;
    // Acceptance snapshot for the attached carrier: `GeminiChat` publishes
    // the user-content push counter on the request array immediately
    // before this send's history push (see `userContentPushSnapshotKey`
    // in geminiChat.ts), so the comparison window around the push is
    // empty. A client-side snapshot — even one retaken immediately before
    // `turn.run` — would still cover the send-lock and `tryCompress`
    // awaits inside `chat.sendMessageStream`, where a concurrently
    // admitted send (e.g. /btw) can push and supply the observed counter
    // growth for a send that then exits before its own push.
    // `attachedSnapshotSource` is the array handed to `turn.run`; a send
    // that exits before the publish never pushed, so it settles by
    // unconditional restore. `pushInitiated` tracks whether the send ever
    // reached `turn.run`; exits before it settle the same way.
    //
    // 日本語
    // 添付した入力の受け入れ確認用のスナップショットです。
    // GeminiChat は、今回の送信で履歴に追加する直前に、
    // ユーザーの内容の追加回数を要求配列に公開します。
    // geminiChat.ts の userContentPushSnapshotKey を参照してください。この時点から追加までの間に別の待機はありません。
    // クライアント側のスナップショットは、turn.run の直前に取り直しても、
    // chat.sendMessageStream 内の送信ロックや tryCompress の待ちを含みます。
    // その間に /btw など並行で受け付けた送信が追加すると、
    // 今回の送信が自身の追加前に終了しても、
    // 観測したカウンターには別の送信による増加が含まれます。
    // attachedSnapshotSource は turn.run に渡した配列です。
    // スナップショットの公開前に終了した送信は何も追加していないため、
    // 条件なしで復元します。pushInitiated では送信が turn.run に達したかを追跡します。
    // 達する前に終了した場合も同じように処理します。
    let attachedSnapshotSource: readonly unknown[] | undefined;
    const attachedPushSnapshot = (): number | undefined => {
      const published = attachedSnapshotSource
        ? (attachedSnapshotSource as unknown as Record<PropertyKey, unknown>)[
            userContentPushSnapshotKey
          ]
        : undefined;
      return typeof published === 'number' ? published : undefined;
    };
    let pushInitiated = false;
    // Async hook blocks attached to this send's request; settled in the finally
    // by the push snapshot (retained for the next send if the push never landed).
    //
    // 日本語
    // この送信のリクエストに添付した非同期フックのブロックです。
    // finally で追加時のスナップショットを見て確定します。追加されなければ次の送信に残します。
    const attachedAsyncHookParts: Array<{ text: string }> = [];

    const restoreStrippedRetryEntries = () => {
      if (strippedRetryEntries.length === 0) {
        return;
      }
      // `chat.sendMessageStream` pushes the re-submitted user content back into
      // history before the API call. Restore the stripped entries only when
      // that push never landed (the send threw before pushing, or the push was
      // rolled back on a setup error) — otherwise re-adding would duplicate it.
      //
      // Gate on the push counter, not on history length: auto-compression
      // inside `sendMessageStream` runs BEFORE the push and shrinks history
      // independently of it, so a length comparison can read "history didn't
      // grow" even after a successful push and duplicate the prompt. The counter
      // only advances on a push that survived (it's decremented if the push is
      // rolled back), so it is invariant under compression.
      //
      // 日本語
      // chat.sendMessageStream は、再送したユーザーの内容を API 呼び出しの前に履歴へ戻します。
      // 取り除いた項目を復元するのは、その追加が確定しなかった場合だけです。
      // 送信が追加前に例外になった場合や、準備中のエラーで追加を取り消した場合が当てはまります。
      // 追加が確定した後に復元すると、内容が重複します。
      //
      // 履歴の長さではなく、追加回数で判断します。
      // sendMessageStream 内の自動圧縮は追加の前に動き、
      // 追加そのものとは別に履歴を短くします。
      // そのため、追加に成功しても履歴の件数が増えない場合があり、プロンプトの重複につながります。
      // カウンターは確定した追加だけを数え、ロールバックでは減算するので、
      // 圧縮の影響を受けません。
      const pushCountBefore = attachedPushSnapshot();
      const pushCountNow = currentPushCount();
      if (pushCountBefore === undefined || pushCountNow <= pushCountBefore) {
        // Diagnostic: restoring means the send never pushed the re-submitted
        // content. If the counter were ever wrong, this line is the anchor for
        // a silent duplicate/loss.
        //
        // 日本語
        // 診断用の記録です。復元した場合、その送信は再送された内容を履歴に追加していません。
        // カウンターが誤っていた場合は、
        // 通知のない重複や欠落をこの行から追跡できます。
        debugLogger.info('[Retry] restoring stripped orphan entries', {
          entries: strippedRetryEntries.length,
          pushCountBefore,
          pushCountNow,
        });
        for (const entry of strippedRetryEntries) {
          this.getChat().addHistory(entry);
        }
      }
      // Loaded-skill tracking was conservatively cleared by the strip
      // above; restored bodies simply re-inject on their next invoke.
      //
      // 日本語
      // 上の履歴の除去では、安全のため読み込み済みスキルの追跡を消去しました。
      // 復元したスキル本文は、次の呼び出しで改めて挿入します。
      strippedRetryEntries = [];
    };

    if (
      (messageType === SendMessageType.UserQuery &&
        !options?.isConcurrentSideQuery) ||
      messageType === SendMessageType.Retry
    ) {
      // A propose_goal approval is applied when its own turn ends. One still
      // parked when a new user/retry chain starts belongs to a turn that ended
      // without settling, so clear it before the replacement chain can exit.
      //
      // 日本語
      // propose_goal の承認は、提案したターンが終わるときに適用します。
      // 新しいユーザー入力や再試行のチェーンが始まっても保留のままなら、
      // 確定せずに終わったターンの提案なので、新しいチェーンが終了する前に消去します。
      this.config.takePendingGoalProposal?.();
    }

    if (messageType === SendMessageType.Retry) {
      strippedRetryEntries = this.stripOrphanedUserEntriesFromHistory() ?? [];
      // The stripped orphaned entry carries the async block the failed attempt
      // drained and pushed. Recover it into the retention so the drain point
      // re-attaches it (the registry is already cleared); removing it from the
      // stripped entry keeps the restore path from re-adding a second copy.
      //
      // 日本語
      // 取り除いた対応のない履歴項目には、失敗した試行が取り出して追加した非同期ブロックがあります。
      // レジストリはすでに空なので、次の読み出しで再添付できるよう、保持場所に回収します。
      // 取り除いた履歴項目からもブロックを外し、
      // 履歴を復元する経路で2件目が追加されないようにします。
      let recoveredAsyncParts = 0;
      for (const entry of strippedRetryEntries) {
        const parts = entry.parts;
        if (!parts) continue;
        // Recover only parts this client stamped when it appended them; a
        // shape-matched part the caller authored stays in the entry as text.
        //
        // 日本語
        // 回収するのは、このクライアントが追加時に印を付けた parts だけです。
        // 呼び出し元が書いた同じ形の part は、テキストとして元の項目に残します。
        const isAsyncPart = (p: (typeof parts)[number]) =>
          typeof p.text === 'string' && isStampedAsyncHookContextPart(p);
        const asyncTexts = parts
          .filter(isAsyncPart)
          .map((p) => ({ text: p.text as string }));
        if (asyncTexts.length > 0) {
          entry.parts = parts.filter((p) => !isAsyncPart(p));
          this.retainedAsyncHookParts.push(...asyncTexts);
          recoveredAsyncParts += asyncTexts.length;
        }
      }
      if (recoveredAsyncParts > 0) {
        debugLogger.info('[AsyncHook] recovered blocks from stripped entries', {
          entries: strippedRetryEntries.length,
          recovered: recoveredAsyncParts,
        });
      }
      // The matching dangling-`functionCall` repair runs inside
      // `chat.sendMessageStream` AFTER the user content is pushed, so any
      // tool_result the user is supplying (Retry of a ToolResult
      // submission, lastPrompt === fr parts) closes the pair via the real
      // `functionResponse` before we synthesize an error one. Doing the
      // repair here would happen pre-push and race against the user
      // content's own pairing.
      //
      // 日本語
      // 対応する応答のない functionCall は、
      // ユーザーの内容を追加した後、chat.sendMessageStream の中で補修します。
      // ToolResult の送信を再試行し、lastPrompt が functionResponse の parts を持つ場合など、
      // ユーザーが tool_result を渡していれば、仮のエラーを生成する前に
      // 実際の functionResponse で対応を完成させます。
      // ここで補修すると追加前に実行するため、
      // ユーザーの内容で対応づける処理と競合します。
    }

    // Fire UserPromptSubmit hook through MessageBus (only if hooks are enabled)
    //
    // 日本語
    // フックが有効な場合に、MessageBus 経由で UserPromptSubmit を実行します。
    const preHookUserPromptText =
      messageType === SendMessageType.UserQuery
        ? partToString(request)
        : undefined;
    if (startsInteraction) {
      this.toolCallCap.reset(prompt_id);
      this.lastPromptId = prompt_id;
      // A side question asked while a turn is running is not a new turn: it
      // must not move the running turn's starting point or drop its target —
      // nor take over (or clear) the running turn's exploration phase, which
      // the ownership check below every budget entrypoint enforces for the
      // side turn's tool results too.
      // Register background interactions so their unflagged ToolResult/Hook/
      // Steer continuations stay excluded from the ledger by prompt id (see
      // backgroundInteractionPromptIds), not just the first send's messageType.
      // Notification/Teammate/side-query ids are unique: the CLI advances the
      // prompt counter for each (R6-1/R7-1 root fix), so a registered id is
      // never reused by a foreground turn and cannot drop it from the ledger.
      //
      // 日本語
      // ターン進行中の補足質問は、現在のターンを新しく始め直しません。
      // 進行中のターンの開始点を移動せず、目標も落とさないようにします。
      // 進行中のターンの探索段階も取得・解除しません。
      // 予算処理の各入口の所有者判定は、
      // 補助ターンのツール結果にも、この制約を適用します。
      // バックグラウンドの対話を登録して、フラグがない ToolResult、Hook、Steer の継続も
      // プロンプト ID で台帳から除外します。
      // 最初の送信の messageType だけでは判定できません。backgroundInteractionPromptIds を参照してください。
      // Notification、Teammate、補助クエリのたびに CLI がプロンプトのカウンターを進めるため、
      // ID は一意です（R6-1/R7-1 の修正）。
      // 登録済みの ID はフォアグラウンドのターンに再利用されず、誤って台帳から除外されません。
      if (
        options?.isConcurrentSideQuery ||
        messageType === SendMessageType.Notification ||
        messageType === SendMessageType.Teammate
      ) {
        this.backgroundInteractionPromptIds.add(prompt_id);
        while (
          this.backgroundInteractionPromptIds.size >
          MAX_BACKGROUND_INTERACTION_PROMPT_IDS
        ) {
          const oldest = this.backgroundInteractionPromptIds
            .keys()
            .next().value;
          if (oldest === undefined) break;
          this.backgroundInteractionPromptIds.delete(oldest);
        }
      }
      if (!options?.isConcurrentSideQuery) {
        this.beginTurnBudget(messageType, request, prompt_id);
      } else {
        this.concurrentSideQueryPromptIds.add(prompt_id);
      }
      // New input starts this interaction, so its first Stop is not
      // hook-forced even when a retry or goal turn reuses the prompt id.
      //
      // 日本語
      // 新しい入力で対話を開始するため、
      // 再試行やゴールのターンでプロンプト ID を再利用しても、最初の Stop はフックによる継続ではありません。
      this.clearStopHookChain(prompt_id);
      if (!hostInteractionSpan) {
        startInteractionSpan(this.config, {
          promptId: prompt_id,
          model: options?.modelOverride ?? this.config.getModel(),
          messageType,
        });
        interactionOwner = getActiveInteractionSpan(prompt_id);
      }
      this.interactionStartTypes.clear();
      this.interactionStartTypes.set(prompt_id, messageType);
      if (
        interactionOwner &&
        !hostInteractionSpan &&
        messageType === SendMessageType.UserQuery &&
        typeof options?.submittedPrompt === 'string'
      ) {
        addAgentInputMessageAttributes(
          this.config,
          interactionOwner,
          options.submittedPrompt,
        );
      }
    }
    const interactionStartType = this.interactionStartTypes.get(prompt_id);
    if (interactionStartType !== undefined) {
      managedMemoryType = interactionStartType;
    }
    let userPromptRecordPayload: UserPromptRecordPayload | undefined;
    /** Hook context appended to this turn's request, if any. （このターンの要求に添付したフックのコンテキストです。存在する場合に設定します。） */
    let appendedHookContext: string | undefined;
    /** The separate contexts `appendedHookContext` joins. （appendedHookContext が結合する、個別のコンテキストです。） */
    let appendedHookContexts: readonly string[] | undefined;
    /** Hook context suppressed as already delivered; compression may need it back. （配信済みのため省いたフックのコンテキストです。圧縮時に戻す必要がある場合があります。） */
    let suppressedHookContext: string | undefined;
    let hooksEnabled: boolean;
    let messageBus: ReturnType<Config['getMessageBus']>;
    let userPromptSubmitFailureMessage = 'UserPromptSubmit hook failed';
    try {
      hooksEnabled = !this.config.getDisableAllHooks();
      messageBus = this.config.getMessageBus();
      const submittedPrompt =
        messageType === SendMessageType.UserQuery &&
        typeof options?.submittedPrompt === 'string' &&
        options.submittedPrompt.trim().length > 0
          ? options.submittedPrompt
          : undefined;
      let verdict: (UserPromptSubmitDecision & { prompt: string }) | undefined;
      const promptContext =
        messageType === SendMessageType.UserQuery
          ? options?.promptContext?.filter((text) => text.trim())
          : undefined;
      if (options?.promptContext) {
        // Spent here, as the admission below is.
        //
        // 日本語
        // 下の許可判定と同様、この場所で消費します。
        options = { ...options, promptContext: undefined };
      }
      if (options?.promptAdmission) {
        const { promptAdmission } = options;
        // Spent here: the continuation sends below re-spread `options`.
        //
        // 日本語
        // 下の継続送信が options を展開し直すため、この場所で消費します。
        options = { ...options, promptAdmission: undefined };
        verdict = this.takeUserPromptAdmission(
          promptAdmission,
          messageType,
          prompt_id,
        );
      } else if (
        messageType === SendMessageType.UserQuery &&
        !options?.skipUserPromptSubmit &&
        options?.submittedByMod === undefined
      ) {
        const promptText = preHookUserPromptText ?? partToString(request);
        const decision = await runUserPromptSubmit(
          this.config,
          promptText,
          submittedPrompt,
          signal,
        );
        if (decision) verdict = { ...decision, prompt: promptText };
      }

      if (verdict || promptContext?.length) {
        if (verdict?.blockReason !== undefined) {
          if (goalPermit) {
            userPromptSubmitFailureMessage = 'Goal turn finalization failed';
            const runtime = await loadGoalRuntime(true);
            if (!runtime || !goalTurnKey) {
              throw new Error('Goal turn admission is unavailable');
            }
            bindGoalStateEvents(runtime);
            const admitted = runtime.permitForTurn(goalTurnKey);
            if (!sameGoalPermit(admitted, goalPermit)) {
              throw new Error('Goal turn permit is no longer valid');
            }
            await this.config.getChatRecordingService()?.flush();
            await runtime.finishTurn(goalPermit);
            goalPermitReleased = true;
            closeGoalStateEvents();
            endCurrentInteraction('cancelled');
            for (const goalEvent of takePendingGoalEvents()) {
              yield goalEvent;
            }
          } else {
            endCurrentInteraction('cancelled');
          }
          await this.settlePendingGoalProposal(
            true,
            signal,
            async (required) => {
              const runtime = await loadGoalRuntime(required);
              if (runtime) bindGoalStateEvents(runtime);
              return runtime;
            },
            prompt_id,
            reportGoalSettlementFailure,
          );
          for (const goalEvent of takePendingGoalEvents()) {
            yield goalEvent;
          }
          yield {
            type: LlmEventType.UserPromptSubmitBlocked,
            value: {
              reason: verdict.blockReason,
              originalPrompt: verdict.prompt,
            },
          };
          // A blocked send never reaches the history push: settle the
          // attached carrier by unconditional restore, never by the push
          // counter (a concurrent push inside the hook window above would
          // otherwise masquerade as this send's acceptance).
          //
          // 日本語
          // 拒否した送信は履歴への追加に到達しません。
          // 添付された入力を条件なしに復元して確定します。追加回数は確認しません。
          // 上のフックの処理中に並行した送信が追加すると、
          // 今回の送信の受け入れと誤認するためです。
          settleSteerInput(attachedSteerInput);
          return new Turn(this.getChat(), prompt_id);
        }

        // Add additional context from hooks to the request. The context is
        // appended as its own part, wrapped in a reserved tag so it stays
        // distinguishable from user-authored text in model history, resume,
        // and offline transcript analysis. `getAdditionalContext()` escapes
        // `<`/`>`, so hook output cannot forge the closing tag.
        // A context already in history from an earlier turn is not sent
        // again, or it would repeat once per turn for the rest of the
        // session; the earlier copy still carries the same text. Each context
        // counts on its own, the Mods' contexts and UserPromptSubmit's, so a
        // Mod whose context changes every turn does not make an unchanged
        // UserPromptSubmit context repeat. History is scanned newest-first
        // over the raw entries, so the check stays off the deep-cloning
        // accessor on this per-turn path.
        // A request with no parts of its own keeps the block, which is then
        // all that keeps it non-empty (`toParts` rejects an empty array).
        // The Mods' context comes first, as their hooks run above the
        // settings hooks, and is escaped the same way.
        //
        // 日本語
        // フックが返した補足コンテキストを要求に追加します。
        // 独立した part として予約済みタグで囲むため、モデルの履歴、再開時、
        // オフラインのトランスクリプト分析でも
        // ユーザーが書いたテキストと区別できます。
        // getAdditionalContext() はタグの区切り文字をエスケープし、フックの出力をテキストとして保持します。
        // 以前のターンですでに履歴にあるコンテキストは、送信し直しません。
        // 同じ内容は以前の履歴に残るため、
        // 再送するとセッション終了までターンごとに重複します。
        // Mod からの各コンテキストと UserPromptSubmit のコンテキストは個別に判定します。
        // 毎ターン内容が変わる Mod があっても、
        // 変更されていない UserPromptSubmit のコンテキストは繰り返しません。
        // 生の履歴項目を新しい順に調べます。
        // 各ターンで履歴を深く複製するアクセサーは使いません。
        // 要求自身に parts がなければブロックを保持します。
        // ブロックだけが入力を空でない状態に保ちます。toParts は空の配列を拒否します。
        // Mod のフックは設定のフックより先に動くため、Mod のコンテキストを先頭に置きます。
        // エスケープは同じ方法で行います。
        const contexts = [
          ...new Set([
            ...(promptContext ?? []).map((text) =>
              text.replace(/</g, '&lt;').replace(/>/g, '&gt;'),
            ),
            ...(verdict?.additionalContext ? [verdict.additionalContext] : []),
          ]),
        ];
        if (contexts.length > 0) {
          const requestArray = Array.isArray(request) ? request : [request];
          const undelivered = new Set(contexts);
          if (requestArray.length > 0) {
            this.getChat().findLastHistoryEntry((entry) => {
              for (const context of deliveredUserPromptSubmitContexts(entry)) {
                undelivered.delete(context);
              }
              return undelivered.size === 0;
            });
          }
          const pending = contexts.filter((context) =>
            undelivered.has(context),
          );
          const delivered = contexts.filter(
            (context) => !undelivered.has(context),
          );
          const additionalContext = pending.join('\n\n');
          if (pending.length > 0) {
            request = [
              ...requestArray,
              createUserPromptSubmitContextPart(additionalContext, pending),
            ];
            appendedHookContext = additionalContext;
            appendedHookContexts = pending;
          }
          if (delivered.length > 0) {
            suppressedHookContext = delivered.join('\n\n');
          }
          if (messageType === SendMessageType.UserQuery) {
            // A suppressed turn appends nothing, so it records no
            // hookContext, but the user-authored projection still belongs in
            // the transcript.
            //
            // 日本語
            // コンテキストの再送を省いたターンには、追加した内容がないため
            // hookContext を記録しません。ユーザーが書いた内容は、
            // トランスクリプトに引き続き記録します。
            userPromptRecordPayload = {
              displayText:
                submittedPrompt ??
                verdict?.prompt ??
                preHookUserPromptText ??
                '',
              hookContext: additionalContext,
            };
          }
        }
      }
    } catch (error) {
      endCurrentInteraction(
        signal.aborted ? 'cancelled' : 'error',
        signal.aborted ? undefined : userPromptSubmitFailureMessage,
        signal.aborted ? undefined : getErrorType(error),
      );
      this.dropUnsettledGoalProposal(prompt_id);
      for (const goalEvent of await finalizeInterruptedGoalTurn(
        undefined,
        getErrorMessage(error),
      )) {
        yield goalEvent;
      }
      // A hook failure (including an abort during the hook await) exits
      // before the settlement try/finally below, and this send provably
      // never pushed: settle the attached carrier here by unconditional
      // restore instead of leaving it to caller-side failure handling.
      // Symmetric with the Goal-admission catch below: re-add any Retry
      // orphan entries popped above (a Retry reaches this try when the host
      // admitted its prompt).
      //
      // 日本語
      // フックが失敗すると、フックの待機中に中断された場合も含め、
      // 下の確定処理の try/finally に入る前に終了します。
      // この送信が履歴に追加されていないことは明らかなので、
      // 添付した入力は呼び出し側の失敗処理に任せず、ここで条件なしに復元します。
      // 下のゴールの受け入れ失敗と同様に、上で取り除いた再試行の未対応項目も戻します。
      // ホストがプロンプトを受け入れた場合、再試行は
      // この try に入ります。
      restoreStrippedRetryEntries();
      settleSteerInput(attachedSteerInput);
      throw error;
    }
    onPromptAdmitted?.();

    try {
      goalRuntime = await loadGoalRuntime(
        messageType === SendMessageType.Goal || Boolean(goalPermit),
      );

      if (messageType === SendMessageType.Goal) {
        if (!goalPermit) {
          throw new Error('An automatic Goal turn requires an exact permit');
        }
        goalTurnKey ??= `goal-runtime:${goalPermit.turnId}`;
        goalOrigin = 'runtime';
      } else if (messageType === SendMessageType.UserQuery) {
        goalOrigin = 'user';
      }

      const goalRequiresPermit = goalRuntime
        ? goalRequiresExactPermit(goalRuntime.getSnapshot())
        : false;
      if (goalPermit) {
        if (!goalRuntime || !goalTurnKey) {
          throw new Error('Goal turn admission is unavailable');
        }
        const admitted = goalRuntime.permitForTurn(goalTurnKey);
        if (!sameGoalPermit(admitted, goalPermit)) {
          throw new Error('Goal turn permit is no longer valid');
        }
      } else if (
        messageType === SendMessageType.UserQuery &&
        goalRuntime &&
        goalRequiresPermit
      ) {
        goalTurnKey ??= prompt_id;
        goalPermit =
          goalRuntime.permitForTurn(goalTurnKey) ??
          goalRuntime.beginTurn(goalTurnKey);
        if (!goalPermit) {
          throw new Error('Goal turn is already owned by another permit');
        }
      } else if (goalRequiresPermit) {
        throw new Error('An active Goal requires an exact turn permit');
      }

      if (goalPermit) {
        goalOrigin ??= 'runtime';
        options = {
          ...(options ?? { type: messageType }),
          type: messageType,
          goalPermit,
          goalTurnKey,
          goalOrigin,
        };
      }
      if (goalRuntime) bindGoalStateEvents(goalRuntime);
    } catch (error) {
      endCurrentInteraction(
        signal.aborted ? 'cancelled' : 'error',
        signal.aborted ? undefined : 'Goal turn admission failed',
        signal.aborted ? undefined : getErrorType(error),
      );
      this.dropUnsettledGoalProposal(prompt_id);
      for (const goalEvent of await finalizeInterruptedGoalTurn(
        undefined,
        getErrorMessage(error),
      )) {
        yield goalEvent;
      }
      // A Goal admission failure rethrows before the settlement
      // try/finally below, and this send provably never pushed: settle the
      // attached carrier here by unconditional restore, the same contract
      // as the hook-failure catch above. Idempotently safe via the
      // `settledSteerInputs` guard when the caller side settles too.
      // Re-add the Retry orphan entries popped above first: this catch
      // exits before the settlement try/finally holding the only other
      // `restoreStrippedRetryEntries` call site, so without this the
      // popped entries stay dropped from history while the restored
      // carrier re-records debt against entries that no longer exist.
      //
      // 日本語
      // ゴールの受け入れに失敗すると、下の確定処理の try/finally より先に例外が再送出されます。
      // この送信が履歴に追加されていないことは明らかなので、
      // 上のフック失敗の catch と同じ規則で、添付した入力を条件なしに復元します。
      // 呼び出し側も確定を行った場合は、
      // settledSteerInputs の判定により重複して実行しません。
      // 先に、上で取り除いた再試行の未対応項目を戻します。
      // この catch では、もう1つの restoreStrippedRetryEntries の呼び出しがある
      // 下の確定処理の try/finally に到達しません。
      // ここで戻さなければ、項目は履歴から除かれたままで、
      // 復元した入力が、もう存在しない項目を保留の対象として記録し直します。
      restoreStrippedRetryEntries();
      settleSteerInput(attachedSteerInput);
      throw error;
    }
    const isGoalRuntimeTurn = goalOrigin === 'runtime';

    if (
      messageType === SendMessageType.Notification ||
      messageType === SendMessageType.Teammate
    ) {
      // Teammate envelopes record like notifications: the UI rendered
      // them as a compact `●` line (the displayText) and the envelope
      // is the model-bound payload, so a resumed session restores the
      // same info item. Without this they were the one top-level
      // interaction missing from chat recording entirely.
      //
      // `deliveredTurn: true` because this record IS the turn's user entry,
      // written once the send path has admitted the turn: that is what
      // separates it from a cold notification record the daemon persisted
      // before any turn ran, which no other persisted field can tell apart
      // (`backgroundTurn` vanishes on the `channelTask` admission branch).
      // The stamp does not claim the model accepted a request — the pre-send
      // refusal gates below all return after this write — and it cannot move
      // under them without losing the resumed info item this record exists to
      // restore. See `ChatRecord.deliveredTurn` for that accepted imprecision
      // and the test pinning it.
      //
      // 日本語
      // チームメイトのメッセージは、通知と同様に記録します。
      // UI は displayText を ● の簡潔な行として表示し、
      // メッセージの包みはモデルへ渡すペイロードです。
      // セッション再開時に同じ情報項目を復元できます。
      // この処理がなければ、これだけがチャットの記録に残らない最上位の対話になります。
      //
      // この記録自体がターンのユーザー項目なので deliveredTurn: true にします。
      // 送信経路がターンを受け入れた後で、一度だけ書き込みます。
      // この印で、まだターンが動いていない時点でデーモンが保存した通知の記録と区別できます。
      // ほかの永続化フィールドでは区別できません。
      // backgroundTurn は channelTask の受け入れ経路で消えるためです。
      // この印は、モデルが要求を受け入れたことまでは示しません。
      // 下にある送信前の拒否処理は、すべてこの書き込みの後で戻ります。
      // 書き込みをその下へ移すと、
      // セッション再開時に復元するための情報項目が失われます。
      // この印の範囲と、それを検証するテストは ChatRecord.deliveredTurn を参照してください。
      if (!hasUserTurnRecord) {
        this.config
          .getChatRecordingService()
          ?.recordNotification(
            request,
            options?.notificationDisplayText,
            undefined,
            goalPermit,
            /* deliveredTurn */ true,
            /* teammateTurn */ messageType === SendMessageType.Teammate,
          );
      }
    }

    // Notifications start a fresh Turn with a new prompt_id, so the loop
    // detector must reset — otherwise a prior turn's count can trip
    // LoopDetected early on the notification turn.
    //
    // 日本語
    // 通知は新しい prompt_id で新しい Turn を始めるため、
    // ループ検出器をリセットします。リセットしなければ、前のターンの回数により
    // 通知のターンで早すぎる LoopDetected が起きます。
    if (messageType === SendMessageType.UserQuery) {
      this.activeAutomaticTodoWorkChainPromptIds.clear();
      if (!hasTodoWorkChain) {
        // A registered reminder means the previous chain's plan still has
        // unfinished items (todo_write deletes it on completion): continue
        // that chain instead of discarding its context with the very turn
        // that may be asking about it (#10953).
        //
        // 日本語
        // 案内が登録されているのは、前の作業チェーンの計画に未完了項目が残るためです。
        // 完了時には todo_write が案内を削除します。
        // この計画について尋ねているかもしれないターンで、
        // 計画のコンテキストを破棄せず、同じチェーンを続けます（#10953）。
        const continuedFrom =
          this.activeTodoWorkChainPromptId !== undefined &&
          this.config.getActiveTodoReminder(
            this.activeTodoWorkChainPromptId,
          ) !== undefined &&
          this.config.getActiveTodoWorkChainOwner(
            this.activeTodoWorkChainPromptId,
          ) === this.config.getActiveTodoPlanWriterOwner()
            ? this.activeTodoWorkChainPromptId
            : undefined;
        this.config.startActiveTodoWorkChain(prompt_id, continuedFrom);
      }
      this.activeTodoWorkChainPromptId = prompt_id;
    } else if (messageType === SendMessageType.Retry) {
      if (!hasTodoWorkChain) {
        this.config.startActiveTodoWorkChain(
          prompt_id,
          this.activeTodoWorkChainPromptId,
        );
      }
      this.activeTodoWorkChainPromptId = prompt_id;
    } else if (
      messageType === SendMessageType.Cron ||
      messageType === SendMessageType.Notification ||
      messageType === SendMessageType.Teammate
    ) {
      this.config.startAutomaticActiveTodoWorkChain(
        prompt_id,
        options?.todoWorkChainId ??
          (messageType === SendMessageType.Teammate
            ? this.activeTodoWorkChainPromptId
            : undefined),
      );
      this.activeAutomaticTodoWorkChainPromptIds.add(prompt_id);
    }
    if (messageType === SendMessageType.Goal) {
      this.toolCallCap.reset(prompt_id);
      this.lastPromptId = prompt_id;
    }
    if (startsInteraction && !hostInteractionSpan) {
      const interactionSpan = interactionOwner;
      if (
        interactionSpan &&
        this.config.getTelemetryIncludeSensitiveSpanAttributes?.()
      ) {
        // Guard partToString — addUserPromptAttributes would early-return
        // anyway, but the argument is evaluated unconditionally otherwise.
        //
        // 日本語
        // partToString の実行も条件付きにします。
        // addUserPromptAttributes は早期に戻りますが、その引数は条件がなければ先に評価されるためです。
        addUserPromptAttributes(
          this.config,
          interactionSpan,
          preHookUserPromptText ?? partToString(request),
        );
      }
    }
    // Tracks whether the generator reached its natural end (the bottom-of-try
    // `return turn`). Only on that path do we want to preserve the pending
    // memory prefetch so the next ToolResult turn can consume it. Any other
    // exit (LoopDetected, Error, signal abort, uncaught exception, abnormal
    // early-return) leaves this `false`, and the `finally` block aborts the
    // prefetch as a safety net.
    //
    // 日本語
    // ジェネレーターが try の末尾の return turn に達し、正常終了したか追跡します。
    // この経路でだけ保留中のメモリーの先行検索を保持し、
    // 次の ToolResult のターンが検索結果を使えるようにします。
    // LoopDetected、Error、シグナルの中断、未処理の例外、異常な早期リターンなど、
    // ほかの終了経路では false のままなので、
    // 最後に finally が先行検索を中断します。
    let normalCompletion = false;
    let sessionTokenLimitExceeded = false;
    let hasToolCalls = false;
    let memoryDeliveryToCommit: MemoryDeliveryResult | null = null;
    let memoryDeliveryStateInvalidated = false;
    let modelRequestAccepted = false;
    // The delivery was prepared before the request went out, so commit vs
    // discard rides on whether the model accepted the request (any streamed
    // event). A loop-detection halt after acceptance must commit: the memory
    // text is in history either way, and discarding would re-inject the same
    // router block and focused leaves on the next turn. Errors before any
    // acceptance still discard the prepared delivery.
    //
    // 日本語
    // 配信する内容は要求の送信前に準備しました。
    // モデルが要求を受け入れたか、つまりストリーミングのイベントを1つでも返したかで、配信の確定か破棄かを決めます。
    // 受け入れ後にループ検出で止まっても、メモリーのテキストは履歴に入るので確定します。
    // 破棄すると次のターンで同じルーターのブロックと
    // 対象の末端要素をもう一度挿入します。
    // 受け入れ前にエラーになった場合は、準備した配信内容を破棄します。
    const settleMemoryDelivery = () => {
      if (!memoryDeliveryToCommit) return;
      if (modelRequestAccepted) {
        this.commitManagedAutoMemoryRecallDelivery(memoryDeliveryToCommit);
        memoryDeliveryToCommit = null;
        if (memoryDeliveryStateInvalidated) {
          this.resetManagedAutoMemoryAfterCompression();
        }
      } else {
        this.discardManagedAutoMemoryRecallDelivery(memoryDeliveryToCommit);
        memoryDeliveryToCommit = null;
      }
    };
    // Declared outside the try so the finally block can close it out on
    // uncaught-exception exits too; created (when the hook is registered)
    // right before the turn's streaming loop below.
    //
    // 日本語
    // 未処理の例外で終了しても finally で閉じられるよう、try の外で宣言します。
    // フックが登録されている場合、下にあるターンの
    // ストリーミングループの直前で作ります。
    let messageDisplay: MessageDisplayDispatcher | null = null;
    try {
      if (messageType === SendMessageType.Goal) {
        if (!hasUserTurnRecord) {
          this.config
            .getChatRecordingService()
            ?.recordGoalRuntimeMessage(request, goalPermit!);
        }
      } else if (
        messageType === SendMessageType.UserQuery ||
        messageType === SendMessageType.Cron
      ) {
        if (messageType === SendMessageType.UserQuery) {
          await this.activatePreparedMemoryRecallTransition();
        }
        this.config.getMemoryManager().resetExhaustedBodyRefsForCurrentTurn();
        this.beginManagedAutoMemoryRecall(
          options?.memoryRecallQuery ??
            preHookUserPromptText ??
            partToString(request),
          signal,
        );

        // Track prompt count for commit attribution. Only the user typing a
        // fresh prompt should bump the counter — `ToolResult` (tool-call
        // continuation), `Retry`, `Hook`, `Cron`, and `Notification` are all
        // model-driven or background-driven re-entries of the same logical
        // turn. Counting them inflates the "N-shotted" label in the PR
        // attribution trailer (one user message becomes "10-shotted" when it
        // triggered ten tool calls).
        //
        // 日本語
        // コミットの帰属に使うプロンプト回数を追跡します。
        // ユーザーが新しい入力を行ったときだけカウンターを増やします。
        // ツール呼び出しの継続である ToolResult や、Retry、Hook、Cron、Notification は
        // モデルまたはバックグラウンド処理によって同じ論理ターンに入り直す経路です。
        // それらも数えると、PR の帰属情報にある "N-shotted" の表示が過大になります。
        // たとえば1件のユーザーメッセージでツールを10回呼ぶと、
        // "10-shotted" と表示されます。
        const attributionService = CommitAttributionService.getInstance();
        // A prompt a Mod submitted is not one the user typed either.
        //
        // 日本語
        // Mod が送信したプロンプトも、ユーザーが入力したものとしては数えません。
        if (
          messageType === SendMessageType.UserQuery &&
          options?.submittedByMod === undefined
        ) {
          attributionService.incrementPromptCount();
        }

        // record user/cron message for session management
        //
        // 日本語
        // セッションの管理用に、ユーザーや cron のメッセージを記録します。
        if (messageType === SendMessageType.Cron) {
          if (!hasUserTurnRecord) {
            this.config
              .getChatRecordingService()
              ?.recordCronPrompt(
                request,
                options?.notificationDisplayText,
                goalPermit,
              );
          }
        } else if (!hasUserTurnRecord) {
          const recorder = this.config.getChatRecordingService();
          recorder?.recordUserMessage(
            request,
            goalPermit,
            options?.submittedByMod === undefined
              ? userPromptRecordPayload
              : {
                  displayText: options.submittedPrompt ?? '',
                  hookContext: '',
                  ...userPromptRecordPayload,
                  mod: options.submittedByMod,
                  ...(options.submittedAsUser && { asUser: true }),
                },
            prompt_id,
          );
        }
      }

      if (
        messageType === SendMessageType.UserQuery ||
        messageType === SendMessageType.Cron
      ) {
        // Pre-send microcompaction: user and cron turns can trigger both
        // idle-based and cumulative-size cleanup. ToolResult and Retry are
        // excluded here; ToolResult runs a size-only checkpoint after its
        // pending content is assembled.
        //
        // 日本語
        // 送信前の小規模な圧縮です。ユーザーと cron のターンでは、
        // 待機時間と累積サイズの両方で後片付けを開始できます。
        // ToolResult と Retry はここでは除外します。ToolResult は
        // 保留中の入力を組み立てた後、サイズだけを確認します。
        const compacted = await this.microcompactHistoryBeforeSend(
          this.lastApiCompletionTimestamp,
        );
        if (messageType === SendMessageType.UserQuery || compacted) {
          this.lastHookMicrocompactionTimestamp = Date.now();
        }
      } else if (messageType === SendMessageType.Hook && !isGoalRuntimeTurn) {
        this.lastHookMicrocompactionTimestamp ??=
          this.lastApiCompletionTimestamp ?? Date.now();
        const checkpoint = this.lastHookMicrocompactionTimestamp;
        if (await this.microcompactHistoryBeforeSend(checkpoint)) {
          this.lastHookMicrocompactionTimestamp = Date.now();
        }
      }

      // A runtime-scheduled Goal turn is not a session turn. `maxSessionTurns`
      // counts every model call the user's own prompts drive, tool
      // continuations included; a Goal that reads a few files per
      // continuation would spend a user-set cap of N in N/4 continuations
      // and die mid-run with no resume path in headless. Autonomous Goal
      // spend is bounded by the Goal's own token budget instead (armed at
      // creation, re-armed only by an explicit resume or edit), and the
      // headless host excludes runtime Goal turns from the same cap for the
      // same reason, so counting them here would split the two ceilings.
      //
      // 日本語
      // ランタイムが予約したゴールのターンは、セッションのターンには数えません。
      // maxSessionTurns が数えるのは、ユーザー自身のプロンプトが発生させた
      // モデル呼び出しです。ツール結果による継続も含みます。
      // ゴールが継続のたびに数ファイルを読むと、ユーザーの上限 N を N/4 回ほどの継続で使い切り、
      // ヘッドレスでは再開経路がないまま途中で終わります。
      // 自動で進むゴールの使用量は、作成時に設定したゴール自身のトークン予算で制限します。
      // 明示的な再開や編集でだけ設定し直します。
      // 同じ理由でヘッドレスのホストもランタイムのゴールターンを上限の対象から外しているため、
      // ここで数えると、2つの上限の挙動が食い違います。
      if (messageType !== SendMessageType.Retry && !isGoalRuntimeTurn) {
        // Attribution snapshots are recorded on every non-retry turn. File
        // history snapshots are created only at UserQuery boundaries; later
        // tool edits update that latest snapshot through trackEdit().
        //
        // 日本語
        // 再試行以外のターンでは、帰属情報のスナップショットを毎回記録します。
        // ファイル履歴のスナップショットを作るのは UserQuery の境界だけです。
        // 後続のツール編集は trackEdit() で最新のスナップショットを更新します。
        this.config
          .getChatRecordingService()
          ?.recordAttributionSnapshot(
            CommitAttributionService.getInstance().toSnapshot(),
          );

        this.sessionTurnCount++;

        if (messageType === SendMessageType.UserQuery && !hasFileHistory) {
          try {
            await this.config.getFileHistoryService().makeSnapshot(prompt_id);
            try {
              const latestSnapshot = this.config
                .getFileHistoryService()
                .getSnapshots()
                .at(-1);
              if (latestSnapshot) {
                this.config
                  .getChatRecordingService()
                  ?.recordFileHistorySnapshot(latestSnapshot);
              }
            } catch (e) {
              debugLogger.error(`FileHistory: recordSnapshot failed: ${e}`);
            }
          } catch (e) {
            debugLogger.error(`FileHistory: makeSnapshot failed: ${e}`);
          }
        }

        if (
          this.config.getMaxSessionTurns() > 0 &&
          this.sessionTurnCount > this.config.getMaxSessionTurns()
        ) {
          this.cancelPendingMemoryPrefetch('no_safe_delivery_point');
          yield { type: LlmEventType.MaxSessionTurns };
          endCurrentInteraction(
            'error',
            'max session turns exceeded',
            'max_session_turns',
          );
          return new Turn(this.getChat(), prompt_id);
        }
      }

      // Ensure turns never exceeds MAX_TURNS to prevent infinite loops. A
      // runtime Goal turn honours the caller's budget like every other
      // message type: each continuation is a fresh top-level send that
      // starts from MAX_TURNS on its own, so nothing about a Goal needs to
      // outlive one turn's recursion allowance.
      //
      // 日本語
      // 無限ループを防ぐため、turns が MAX_TURNS を超えないようにします。
      // ランタイムのゴールターンも、他のメッセージ種別と同様に呼び出し元の予算を守ります。
      // 継続のたびに新しい最上位の送信となり、
      // 独自に MAX_TURNS から始まります。
      // ゴールが1ターンの再帰上限を超えて処理を続ける必要はありません。
      const boundedTurns = Math.min(turns, MAX_TURNS);
      if (!boundedTurns) {
        this.cancelPendingMemoryPrefetch('no_safe_delivery_point');
        endCurrentInteraction('error', 'max turns exhausted', 'max_turns');
        return new Turn(this.getChat(), prompt_id);
      }

      const takeSteerInput = async (
        nextTurnBudget: number,
      ): Promise<SteerInput | undefined> => {
        if (
          nextTurnBudget <= 0 ||
          !signal ||
          signal.aborted ||
          !options?.getSteerInput
        ) {
          return undefined;
        }
        // Same ceiling as the session-turn check above, same exclusion: a
        // runtime Goal turn does not count toward `maxSessionTurns`, so it
        // must not be refused steer input on that count either.
        //
        // 日本語
        // 上のセッションターンの判定と同じ上限および除外条件を使います。
        // ランタイムのゴールターンは maxSessionTurns に数えないので、
        // その回数を理由に追加の指示を拒否しません。
        const maxSessionTurns = this.config.getMaxSessionTurns();
        if (
          !isGoalRuntimeTurn &&
          maxSessionTurns > 0 &&
          this.sessionTurnCount >= maxSessionTurns
        ) {
          return undefined;
        }
        const steerInput = await options.getSteerInput(signal);
        if (!steerInput || steerInput.parts.length === 0) {
          return undefined;
        }
        if (signal.aborted) {
          steerInput.restore();
          return undefined;
        }
        return steerInput;
      };

      // Auto-compaction happens inside LlmChat.sendMessageStream and surfaces
      // via the `compressed → ChatCompressed` bridge in turn.ts. Manual /compress
      // still calls tryCompressChat directly for the full reset (env refresh +
      // forceFullIdeContext flip).
      //
      // 日本語
      // 自動圧縮は LlmChat.sendMessageStream の中で実行します。
      // turn.ts が compressed を ChatCompressed に変換して通知します。
      // 手動の /compress は引き続き tryCompressChat を直接呼び出して全体をリセットします。
      // 環境を更新し、forceFullIdeContext を切り替えます。
      const model = options?.modelOverride ?? this.config.getModel();
      const sessionTokenLimit = this.config.getSessionTokenLimit();
      if (sessionTokenLimit > 0) {
        // An exact `\0` full-turn route selector resolves to its route before
        // LlmChat.sendMessageStream stamps counts under it, so the gate
        // must key the resolved route too — the raw selector key can never
        // match a stamped count. Mirrors the resolution at the top of
        // LlmChat.sendMessageStream (#9454).
        //
        // 日本語
        // 厳密な \0 区切りを持つターン全体の経路指定は、
        // LlmChat.sendMessageStream がそのキーで件数を記録する前に、指定した経路へ解決されます。
        // 判定でも解決後の経路をキーにします。解決前の指定で照合しても、記録済みの件数には一致しません。
        // LlmChat.sendMessageStream の先頭で行う
        // 解決処理と挙動を揃えます（#9454）。
        const exactRoute = model.endsWith('\0')
          ? await this.config
              .getBaseLlmClient()
              .resolveForModel(model.slice(0, -1), { failClosed: true })
          : undefined;
        const requestRouteKey = this.config.getModelRouteIdentity(
          exactRoute ? exactRoute.model : model,
          exactRoute?.contentGeneratorConfig,
        );
        const lastPromptTokenCount =
          this.getChat().getLastPromptTokenCount(requestRouteKey);
        if (lastPromptTokenCount > sessionTokenLimit) {
          sessionTokenLimitExceeded = true;
          this.cancelPendingMemoryPrefetch('no_safe_delivery_point');
          yield {
            type: LlmEventType.SessionTokenLimitExceeded,
            value: {
              currentTokens: lastPromptTokenCount,
              limit: sessionTokenLimit,
              message:
                `Session token limit exceeded: ${lastPromptTokenCount} tokens > ${sessionTokenLimit} limit. ` +
                'Please start a new session or increase the sessionTokenLimit in your settings.json.',
            },
          };
          endCurrentInteraction(
            'error',
            'session token limit exceeded',
            'session_token_limit',
          );
          return new Turn(this.getChat(), prompt_id);
        }
      }

      // Prevent context updates from being sent while a tool call is
      // waiting for a response. The Qwen API requires that a functionResponse
      // part from the user immediately follows a functionCall part from the model
      // in the conversation history. The IDE context is not discarded; it will
      // be included in the next regular message sent to the model.
      //
      // 日本語
      // ツール呼び出しの応答待ちの間は、コンテキストの更新を送らないようにします。
      // Qwen の API では、会話履歴でモデルの functionCall の直後に
      // ユーザーの functionResponse の part が必要です。
      // IDE のコンテキストは破棄せず、
      // 次にモデルへ送る通常のメッセージに含めます。
      const historyLength = this.getHistoryLength();
      const lastMessage = this.peekLastHistoryEntry();
      const hasPendingToolCall =
        !!lastMessage &&
        lastMessage.role === 'model' &&
        (lastMessage.parts?.some((p) => 'functionCall' in p) || false);
      let ideContextText: string | undefined;
      let nextIdeContext: IdeContext | undefined;
      let shouldUpdateIdeContextState = false;

      if (this.config.getIdeMode() && !hasPendingToolCall) {
        const { contextParts, newIdeContext } = this.getIdeContextParts(
          this.forceFullIdeContext || historyLength === 0,
        );
        if (contextParts.length > 0) {
          ideContextText = wrapIdeContext(contextParts.join('\n'));
          nextIdeContext = newIdeContext;
          shouldUpdateIdeContextState = true;
        } else {
          debugLogger.debug(
            'IDE mode enabled but no context parts generated (forceFull=%s)',
            this.forceFullIdeContext,
          );
        }
      }

      // Check for arena control signal before starting a new turn
      //
      // 日本語
      // 新しいターンを始める前に、Arena の制御シグナルを確認します。
      const arenaAgentClient = this.config.getArenaAgentClient();
      if (arenaAgentClient) {
        const controlSignal = await arenaAgentClient.checkControlSignal();
        if (controlSignal) {
          debugLogger.info(
            `Arena control signal received: ${controlSignal.type} - ${controlSignal.reason}`,
          );
          await arenaAgentClient.reportCancelled();
          this.cancelPendingMemoryPrefetch('abort');
          endCurrentInteraction('cancelled');
          return new Turn(this.getChat(), prompt_id);
        }
      }

      if (
        !hasPendingToolCall &&
        (messageType === SendMessageType.UserQuery ||
          messageType === SendMessageType.Cron)
      ) {
        try {
          this.drainPendingMcpServerInstructionsReminder();
        } catch (error) {
          debugLogger.warn(
            'drainPendingMcpServerInstructionsReminder failed',
            error,
          );
        }
        try {
          this.drainPendingAddedMcpToolsReminder();
        } catch (error) {
          debugLogger.warn('drainPendingAddedMcpToolsReminder failed', error);
        }
        try {
          await this.drainSkillAndCommandReminders();
        } catch (error) {
          debugLogger.warn('drainSkillAndCommandReminders failed', error);
        }
        try {
          await this.drainAgentReminders();
        } catch (error) {
          debugLogger.warn('drainAgentReminders failed', error);
        }
      }

      let onModelRequestDispatched: (() => void) | undefined;
      const turn = new Turn(
        this.getChat(),
        prompt_id,
        goalPermit,
        // Only a first-party user prompt opens a rewindable identity, or a
        // retry the host gives the identity of the attempt it replaces.
        // Other re-entry stays unmarked, so a replaced identified turn fails
        // closed.
        //
        // 日本語
        // 巻き戻しに使う識別情報を発行するのは、ユーザー本人のプロンプトと、
        // ホストが置き換える試行の識別情報を渡した再試行だけです。
        // ほかの再入には印を付けず、
        // 置き換えたターンの識別情報と照合できなければ安全側に倒して拒否します。
        messageType === SendMessageType.UserQuery
          ? prompt_id
          : messageType === SendMessageType.Retry
            ? historyPromptId
            : undefined,
        options?.retractDeliveredOutputOnRetry,
        options?.onPreparedRequest,
        options?.toolCallPreparations,
        suppressedHookContext,
        workflowModeEligible ? () => onModelRequestDispatched?.() : undefined,
        messageType === SendMessageType.Retry,
        // Ledger membership is decided here, where the sender is known: the
        // live turn's own sends participate. Notification/Teammate first sends
        // are background, not this turn, and are excluded by messageType.
        // Notification, Teammate and concurrent side queries are additionally
        // registered by prompt id so their unflagged ToolResult/Hook/Steer
        // continuations stay excluded (the flag/messageType is only on the first
        // send). Their ids are unique (the CLI advances the prompt counter), so
        // a registered id never drops a foreground turn (R6-1/R7-1).
        //
        // 日本語
        // 送信元が分かるこの場所で、モデル可用性台帳の対象を決めます。
        // 進行中のターンの送信を含めます。Notification と Teammate の最初の送信は、
        // このターンではなくバックグラウンドのため、messageType で除外します。
        // Notification、Teammate、並行する補助クエリは、さらにプロンプト ID でも登録します。
        // フラグのない ToolResult、Hook、Steer の継続でも除外を維持します。
        // フラグや messageType を持つのは最初の送信だけです。
        // CLI がプロンプトのカウンターを進めるので ID は一意です。
        // 登録済みの ID によりフォアグラウンドのターンが台帳から外れることはありません（R6-1/R7-1）。
        messageType !== SendMessageType.Notification &&
          messageType !== SendMessageType.Teammate &&
          !this.backgroundInteractionPromptIds.has(prompt_id),
        options?.ledgerTurnKey,
        options?.retractToolCallsOnRetry,
      );

      // Assemble the outgoing request. IDE context is merged into the
      // user prompt's first text part, then on UserQuery / Cron turns
      // the system reminders block is prepended in front of everything
      // so the final shape is: [systemReminders..., ideContext + user prompt].
      // Replay Parts carry snapshot metadata needed by history deduplication.
      //
      // 日本語
      // 送信する要求を組み立てます。IDE のコンテキストを
      // ユーザープロンプトの最初のテキスト part に統合します。
      // UserQuery と Cron のターンでは、システム案内のブロックを全体の先頭に付けます。
      // 最終的な形は [systemReminders..., ideContext + user prompt] です。
      // 再生する parts には、履歴の重複排除で必要になるスナップショットのメタデータが含まれます。
      let requestToSend = Array.isArray(request) ? [...request] : [request];
      if (appendedHookContext) {
        // The UserPromptSubmit receipt has to survive on the live request, so
        // that history carries the same provenance resume restores from the
        // recorded payload.
        //
        // 日本語
        // 実行中の要求にも UserPromptSubmit の受理情報を残します。
        // 再開時に記録済みのペイロードから復元する情報と、
        // 履歴の来歴を揃えるためです。
        requestToSend[requestToSend.length - 1] =
          createUserPromptSubmitContextPart(
            appendedHookContext,
            appendedHookContexts,
          );
      }
      // The async hook drain runs immediately before turn.run (below), not at
      // assembly: a turn that exits between here and the send must not consume
      // the get-and-clear block (capability ledger L11, #17284 R1-2).
      //
      // 日本語
      // 非同期フックのキューを取り出すのは、組み立て時ではなく下の turn.run の直前です。
      // この時点から送信までの間にターンが終了しても、
      // 取得と消去を同時に行うブロックを消費しないようにします（機能台帳 L11、#17284 R1-2）。
      if (ideContextText) {
        const firstText = requestToSend.find(
          (part) => typeof part === 'string' || 'text' in part,
        );
        // A marked catalog snapshot must keep its exact text for deduplication.
        //
        // 日本語
        // 印を付けたカタログのスナップショットは、重複排除のためにテキストをそのまま保ちます。
        requestToSend =
          typeof firstText === 'object' &&
          firstText.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true
            ? [{ text: ideContextText }, ...requestToSend]
            : prependToFirstTextPart(requestToSend, ideContextText);
      }
      if (
        messageType === SendMessageType.UserQuery ||
        messageType === SendMessageType.Cron
      ) {
        const systemReminders = [];
        if (this.config.getAdvisorModel?.()) {
          const registry = this.config.getToolRegistry();
          const advisorReminder = buildAdvisorReminder(
            !!registry.getTool(ToolNames.ADVISOR),
            registry.getFunctionDeclarations().map((tool) => tool.name),
          );
          if (advisorReminder) systemReminders.push(advisorReminder);
        }

        if (
          messageType === SendMessageType.UserQuery &&
          !goalPermit &&
          goalRuntime?.getSnapshot().goal?.status === 'paused'
        ) {
          systemReminders.push(PAUSED_GOAL_SYSTEM_REMINDER);
        }

        // Tell the model today's date only when the last date the history
        // gives it is a different one, or there is none. The startup context
        // that starts a conversation carries the date, so the first turn adds
        // nothing; a reminder follows once the date changes, after a session
        // runs past midnight, a rewind drops the reminder, or a resume or
        // compaction rebuilds the startup context in front of earlier turns.
        // The reminder part carries its date as part metadata, which the next
        // turn reads back.
        //
        // 日本語
        // 履歴からモデルが得られる最後の日付が今日と異なる場合か、日付がない場合だけ、今日を知らせます。
        // 会話の最初の起動コンテキストには日付があるため、
        // 最初のターンでは何も加えません。
        // セッションが日付をまたいだ場合、巻き戻しで案内が落ちた場合、
        // または再開や圧縮で過去のターンの前に起動コンテキストを組み直した場合に、
        // 日付の違いがあれば案内を追加します。
        // 案内の part は日付をメタデータに保持し、
        // 次のターンで読み取ります。
        const dateReminder = buildDateReminder(this.getHistoryShallow());
        if (dateReminder) systemReminders.push(dateReminder);

        // add plan mode system reminder if approval mode is plan
        //
        // 日本語
        // 承認モードが plan の場合、プランモードのシステム案内を追加します。
        if (this.config.getApprovalMode() === ApprovalMode.PLAN) {
          systemReminders.push(
            // SDK clients do not receive the interactive exit-plan flow, so
            // they need plan-only guidance even outside subagent contexts.
            //
            // 日本語
            // SDK クライアントにはプランを終了する対話フローが届かないため、
            // サブエージェント以外のコンテキストでも、計画だけを行うための案内が必要です。
            getPlanModeSystemReminder(
              shouldUsePlanOnlyReminderInSubagentContext() ||
                this.config.getSdkMode(),
            ),
          );
        }

        // add arena system reminder if an arena session is active
        //
        // 日本語
        // Arena のセッションが有効な場合は、Arena のシステム案内を追加します。
        const arenaManager = this.config.getArenaManager();
        if (arenaManager) {
          try {
            const sessionDir = arenaManager.getArenaSessionDir();
            const configPath = `${sessionDir}/config.json`;
            systemReminders.push(getArenaSystemReminder(configPath));
          } catch {
            // Arena config not yet initialized — skip
            //
            // 日本語
            // Arena の設定が初期化されていなければ、この処理を省きます。
          }
        }

        // Remind the model of the style its system prompt carries: the
        // section sits in the cached prompt and fades over a long
        // conversation without a nudge next to the newest user text.
        //
        // 日本語
        // システムプロンプトに含まれるスタイルを、モデルに改めて案内します。
        // キャッシュされたプロンプト内にあるため、
        // 長い会話では、最新のユーザーテキストの近くに案内がなければ影響が弱まります。
        const outputStyle = resolveMainSessionOutputStyle(this.config);
        if (outputStyle) {
          systemReminders.push(
            wrapSystemReminder(getOutputStyleTurnReminder(outputStyle)),
          );
        }

        const userQueryMemory =
          messageType === SendMessageType.UserQuery
            ? await this.consumeManagedAutoMemoryRecall('initial')
            : await this.tryConsumeMemoryPrefetch('initial');
        if (userQueryMemory?.prompt) {
          // Unshift to the front of systemReminders: on a UserQuery turn
          // requestToSend leads with user text, so positioning memory at
          // the very start of the system-reminder block keeps it close to
          // the user prompt. Contrast the ToolResult path below, which
          // must append to avoid splitting functionCall / functionResponse.
          //
          // 日本語
          // systemReminders の先頭に挿入します。
          // UserQuery のターンでは requestToSend の先頭にユーザーテキストがあるため、
          // システム案内ブロックの最初にメモリーを置くと、
          // ユーザープロンプトと近い位置になります。
          // 下の ToolResult の経路では、functionCall と functionResponse を分断しないよう末尾に追加します。
          systemReminders.unshift(userQueryMemory.prompt);
          memoryDeliveryToCommit = userQueryMemory;
        }

        // Omni passive media-memory recall (memory design M §9.3, D10
        // sideQuery mode): a bounded selector reads what memory knows
        // about the media handles THIS request carries and the chosen
        // entries are injected here — strictly before the main request
        // is sent (never retrofitted into a later turn). Latency is
        // bounded by sideQuery.timeoutMs; the no-op cases (mode active,
        // memory off, no handles in the request) return null without
        // model traffic, and every failure degrades to no injection.
        // Optional call: stub configs in tests may omit the method.
        //
        // 日本語
        // Omni の受動的なメディアメモリーの検索です。メモリー設計 M の第9.3節、D10 の sideQuery モードを参照してください。
        // 制限付きの選別処理が、メモリーにある内容を参照します。
        // このリクエスト自身が持つメディアのハンドルについて検索し、
        // 選んだ項目をメインのリクエストを送る前にここへ挿入します。
        // 後のターンにさかのぼって追加することはありません。
        // 待ち時間は sideQuery.timeoutMs が上限です。すでにモードが有効、メモリーが無効、
        // 要求にハンドルがないなど何もしないケースでは、モデルに通信せず null を返します。
        // 失敗時は挿入せず、そのまま進めます。
        // この呼び出しは任意です。テストの設定スタブはメソッドを省く場合があります。
        if (this.config.isOmniEnabled?.()) {
          const { runOmniMemorySideQuery, formatOmniMemorySideQueryReminder } =
            await import('../omni/memory-side-query.js');
          const omniRecall = await runOmniMemorySideQuery({
            config: this.config,
            requestParts: requestToSend,
            promptId: prompt_id,
            ...(signal !== undefined ? { signal } : {}),
          });
          if (omniRecall?.result) {
            systemReminders.push(
              formatOmniMemorySideQueryReminder(omniRecall.result),
            );
            // The user record was persisted before this reminder existed —
            // record the payload so the transcript (and the trajectory
            // exporter) shows what memory the model was actually given.
            //
            // 日本語
            // ユーザーの記録は、この案内ができる前に保存済みでした。
            // トランスクリプトと実行履歴のエクスポーターで、
            // モデルに実際に渡ったメモリーを確認できるよう、ペイロードを記録します。
            this.config
              .getChatRecordingService()
              ?.recordOmniRecallReminder(omniRecall.result);
          } else if (omniRecall?.reason) {
            // A degraded passive recall is invisible by construction: the
            // turn proceeds normally, just without the memory it was
            // supposed to carry. With a pinned-but-unavailable selector
            // model that is a permanent outage of the feature with nothing
            // to see, so the reason is recorded (memory design M §9.3
            // obliges recording it) rather than dropped on the floor.
            //
            // 日本語
            // 受動的な検索が失敗しても、そのことはターンの挙動には現れません。
            // 予定していたメモリーを追加せず、通常どおりターンを続けます。
            // 固定した選別モデルが利用できなければ、
            // 利用不能の状態が続いても外から分かりません。
            // そのため、メモリー設計 M の第9.3節の要件に従い、
            // 理由を破棄せず記録します。
            debugLogger.debug(
              `omni passive media-memory recall degraded ` +
                `(${omniRecall.reason}) for ` +
                `${omniRecall.resourceIds.length} resource(s)`,
            );
          }
        }

        requestToSend = [...systemReminders, ...requestToSend];
      }

      // A retry pops the failed entry and resends the parts the caller gave,
      // without the date reminder the client added to that entry. Tell the
      // date again, as the history now lacks it.
      //
      // 日本語
      // 再試行では失敗した項目を取り除き、呼び出し元から受け取った parts を再送します。
      // その項目にクライアントが追加していた日付の案内は含まれません。
      // 履歴から日付の案内がなくなったため、再度送ります。
      if (messageType === SendMessageType.Retry) {
        const toldDate = (part: unknown) =>
          typeof part === 'object' &&
          part !== null &&
          typeof (part as Part).partMetadata?.[DATE_REMINDER_METADATA] ===
            'string';
        if (
          strippedRetryEntries.some((entry) => entry.parts?.some(toldDate)) &&
          !requestToSend.some(toldDate)
        ) {
          const dateReminder = buildDateReminder(this.getHistoryShallow());
          if (dateReminder) requestToSend = [dateReminder, ...requestToSend];
        }
      }

      if (!signal.aborted) {
        const workflowIntent = resolveWorkflowIntent(this.config, humanInput);
        const preparedWorkflow =
          workflowModeEligible && !goalPermit
            ? this.config.prepareWorkflowMode(workflowIntent)
            : undefined;
        onModelRequestDispatched = preparedWorkflow?.onModelRequestDispatched;
        const reminder = preparedWorkflow?.reminder ?? workflowIntent?.reminder;
        const reminders = new Set(reminder ? [reminder] : []);
        // Retry replaces the failed user entry after its dispatch token was
        // consumed. Preserve its mode envelope without preparing another turn.
        //
        // 日本語
        // ディスパッチのトークンが消費済みの、失敗したユーザー項目を再試行が置き換えます。
        // 別のターンを準備せず、項目が持つモードの情報を保持します。
        for (const entry of strippedRetryEntries) {
          for (const { text } of entry.parts ?? []) {
            if (
              text &&
              /^<system-reminder>\nWorkflow mode (?:is enabled for this session|remains enabled for this session|is off for this session|is temporarily unavailable)\. [\s\S]*\n<\/system-reminder>$/.test(
                text,
              ) &&
              text.indexOf('</system-reminder>') ===
                text.length - '</system-reminder>'.length &&
              text.indexOf('<system-reminder>', 1) === -1
            ) {
              // Keep the last occurrence so mode transitions stay ordered.
              //
              // 日本語
              // モードの切り替えが順序どおりになるよう、最後に現れたものを残します。
              reminders.delete(text);
              reminders.add(text);
            }
          }
        }
        const missingReminders = [...reminders].filter(
          (text) =>
            !requestToSend.some(
              (part) =>
                part === text ||
                (typeof part === 'object' && part?.text === text),
            ),
        );
        if (missingReminders.length > 0) {
          const insertAt = requestToSend.findIndex(
            (part) =>
              typeof part !== 'object' ||
              part === null ||
              !('functionResponse' in part),
          );
          requestToSend.splice(
            insertAt < 0 ? requestToSend.length : insertAt,
            0,
            ...missingReminders.map((text) => ({ text })),
          );
        }
        if (workflowIntent) {
          logWorkflowKeyword(this.config, new WorkflowKeywordEvent());
          onWorkflowIntentApplied?.(workflowIntent.trigger);
        }
      }

      if (
        messageType === SendMessageType.Retry ||
        messageType === SendMessageType.Cron ||
        messageType === SendMessageType.Notification ||
        messageType === SendMessageType.Teammate
      ) {
        const activeTodoReminder = this.config.takeActiveTodoReminder(
          prompt_id,
          true,
        );
        const alreadyHasActiveTodoReminder = requestToSend.some(
          (part) =>
            part === activeTodoReminder ||
            (typeof part === 'object' &&
              part !== null &&
              'text' in part &&
              part.text === activeTodoReminder),
        );
        if (activeTodoReminder && !alreadyHasActiveTodoReminder) {
          const insertAt = requestToSend.findIndex(
            (part) =>
              typeof part !== 'object' ||
              part === null ||
              !('functionResponse' in part),
          );
          requestToSend.splice(
            insertAt < 0 ? requestToSend.length : insertAt,
            0,
            activeTodoReminder,
          );
        }
      }

      if (messageType === SendMessageType.ToolResult) {
        let carriesAgentToolResult = false;
        // A top-level Agent tool result means a delegated execution just
        // returned (#10953): real work advanced while the parent earned a
        // single tool turn, so the turn budget cannot come due on its own.
        // Force the reminder exactly where the progress information arrives.
        // A bridged delegation returns under the tool_call envelope (the
        // scheduler keeps the model-facing request name on the response
        // part), so also correlate by call id with the functionCall recorded
        // in history and unwrap the resolved target — the same correlation
        // seedRecentCompletedToolNamesFromHistory uses. The force stays
        // specific to calls that actually resolved to Agent: the goal tools
        // are bridged too, and per-turn injection grows context linearly.
        //
        // 日本語
        // 最上位の Agent ツールの結果が返ったときは、委任先による処理が終わっています（#10953）。
        // 親のツールターンのカウントは1でも作業は進んでいるので、
        // ターン数の上限だけを待っても案内が必要な時点を捉えられません。
        // 進捗の情報が届いた時点で、案内を強制的に追加します。
        // 橋渡しを使った委任は、tool_call で包んだ形で返ります。
        // スケジューラーはモデルに見える要求名を応答の part に保持するため、
        // 履歴に記録した functionCall と呼び出し ID で照合し、
        // 実際の対象を取り出します。
        // seedRecentCompletedToolNamesFromHistory と同じ対応づけです。
        // 強制的に案内するのは、対象が実際に Agent に解決された呼び出しだけです。
        // ゴールのツールも橋渡しを使うため、毎ターン挿入するとコンテキストが線形に増えます。
        let bridgedResponseIds: Set<string> | undefined;
        for (const part of requestToSend) {
          if (typeof part !== 'object' || part === null) {
            continue;
          }
          const response = part.functionResponse;
          if (!response) {
            continue;
          }
          if (canonicalToolName(response.name ?? '') === ToolNames.AGENT) {
            carriesAgentToolResult = true;
            break;
          }
          if (response.name === ToolNames.TOOL_CALL && response.id) {
            // The bridge prefixes mark calls that never started. A bridged
            // Agent that ran before failing or being cancelled carries an
            // unprefixed error: real work advanced, so force the reminder
            // like the direct-Agent branch and the history seeding pass.
            //
            // 日本語
            // 橋渡しの接頭辞は、起動しなかった呼び出しを示します。
            // 起動後に失敗またはキャンセルされた Agent のエラーには、
            // この接頭辞がありません。作業は進んだため、Agent を直接呼んだ経路や
            // 履歴から初期化する処理と同じように案内を強制します。
            const errorText = (
              response.response as Record<string, unknown> | undefined
            )?.['error'];
            if (
              typeof errorText === 'string' &&
              (errorText.startsWith(DEFERRED_TOOL_CALL_REFUSAL_PREFIX) ||
                errorText.startsWith(DEFERRED_TOOL_CALL_CANCELLATION_PREFIX))
            ) {
              continue;
            }
            (bridgedResponseIds ??= new Set<string>()).add(response.id);
          }
        }
        if (!carriesAgentToolResult && bridgedResponseIds) {
          // Newest-first over raw history: the matching functionCall is the
          // model message that just ran, so the scan exits at the first
          // hit instead of cloning and walking the whole history per send.
          //
          // 日本語
          // 生の履歴を新しい順に走査します。一致する functionCall は、
          // 直前に実行したモデルメッセージなので、最初に見つかった時点で終了します。
          // 送信するたびに履歴全体を複製して走査する必要はありません。
          carriesAgentToolResult =
            this.getChat().findLastHistoryEntry((message) =>
              (message.parts ?? []).some((historyPart) => {
                const call = historyPart.functionCall;
                if (
                  call?.name !== ToolNames.TOOL_CALL ||
                  !call.id ||
                  !bridgedResponseIds.has(call.id)
                ) {
                  return false;
                }
                const bridgedName = (
                  call.args as Record<string, unknown> | undefined
                )?.['name'];
                if (typeof bridgedName !== 'string') {
                  return false;
                }
                const targetName = canonicalToolName(bridgedName);
                return (
                  (resolveRegisteredToolName(
                    targetName,
                    this.config.getToolRegistry().getAllToolNames(),
                  ) ?? targetName) === ToolNames.AGENT
                );
              }),
            ) !== undefined;
        }
        const activeTodoReminder = carriesAgentToolResult
          ? this.config.takeActiveTodoReminder(prompt_id, true)
          : this.config.takeActiveTodoReminder(prompt_id);
        if (activeTodoReminder) {
          const insertAt = requestToSend.findIndex(
            (part) =>
              typeof part !== 'object' ||
              part === null ||
              !('functionResponse' in part),
          );
          requestToSend.splice(
            insertAt < 0 ? requestToSend.length : insertAt,
            0,
            activeTodoReminder,
          );
        }
        await this.microcompactHistoryBeforeSend(null, {
          sizeOnly: true,
          pendingContent: createUserContent(requestToSend),
        });
        // Memory recall is consumed only after microcompaction has settled
        // history, so the committed delivery reflects the post-eviction
        // residency state.
        //
        // 日本語
        // 小規模な圧縮が履歴を確定してから、メモリー検索の結果を使います。
        // 配信の確定に、圧縮で項目を除去した後の
        // 履歴の状態を反映するためです。
        const toolResultMemory =
          await this.consumeManagedAutoMemoryRecall('tool_result');
        if (toolResultMemory?.prompt) {
          // Append (not prepend): on a ToolResult turn, requestToSend leads
          // with functionResponse parts that must immediately follow the
          // model's functionCall (Qwen API constraint — same reason the
          // IDE-context block above is skipped while a tool call is pending,
          // see the `hasPendingToolCall` guard). Putting the memory text
          // after the functionResponse parts keeps the call/response pairing
          // intact under native Gemini; the OpenAI converter then emits the
          // text as a separate user message after the tool messages.
          //
          // 日本語
          // 末尾に追加します。ToolResult のターンでは requestToSend の先頭に
          // functionResponse の parts があり、モデルの functionCall の直後に続く必要があります。
          // Qwen API の制約で、ツール呼び出しが保留中に
          // 上の IDE コンテキストを見送る理由も同じです。hasPendingToolCall の判定を参照してください。
          // メモリーのテキストを functionResponse の後ろに置き、
          // Gemini のネイティブ形式で呼び出しと応答の対応を維持します。
          // OpenAI 向けの変換処理は、ツールメッセージの後に
          // 独立したユーザーメッセージとしてテキストを出力します。
          requestToSend = [...requestToSend, toolResultMemory.prompt];
          memoryDeliveryToCommit = toolResultMemory;
        }
      }

      for (const goalEvent of takePendingGoalEvents()) {
        yield goalEvent;
      }

      // MessageDisplay hook: fires repeatedly as this turn's reply streams
      // (before Stop, which fires once at the end). One dispatcher — one
      // message_id and one debounce accumulator — per turn.run() call;
      // recursion into sendMessageStream (tool continuations, hook-forced
      // continuations) naturally gets its own since this local is re-created
      // on each invocation. `finish()` is awaited at every exit out of the
      // `for await` loop below (normal completion and each early `return
      // turn`) plus the outer finally, so a hook script's `is_final: true`
      // completion signal is neither skipped when the turn ends via loop
      // detection or a stream error, nor silently dropped by a process that
      // exits (headless `-p`) before a slow hook's queue drained. Not gated
      // on !turn.pendingToolCalls the way the Stop hook below is, since a
      // message boundary and a Stop-worthy end-of-turn are different things.
      // The dispatcher mirrors warnings to console.warn itself; this sink
      // only adds them to the debug-log file.
      //
      // 日本語
      // MessageDisplay フックはターンの応答を受信する間に繰り返し実行されます。
      // 終了時に1回だけ実行する Stop より前です。
      // turn.run() の1回ごとに、1つの message_id とデバウンス用の蓄積を持つディスパッチャーを作ります。
      // ツールやフックによる継続で sendMessageStream に再帰的に入る場合も、
      // 呼び出しごとにこのローカル変数を作り直すため、それぞれにディスパッチャーができます。
      // 下の for await を抜けるどの場合でも、finish() の完了を待ちます。
      // 正常完了とすべての早期 return turn に加え、
      // 外側の finally でも待ちます。フックスクリプトの is_final: true の通知は、
      // ループ検出やストリームエラーでターンが終わっても省略されません。
      // 遅いフックのキューを読み切る前に
      // ヘッドレスの -p のプロセスが終了しても、通知が黙って失われないようにします。
      // 下の Stop フックと違い、!turn.pendingToolCalls には依存しません。
      // メッセージの境界と、Stop フックを実行するターンの終了は別だからです。
      // ディスパッチャー自身が console.warn に警告を出すので、
      // この出力先はデバッグログのファイルに追記するだけです。
      messageDisplay =
        hooksEnabled &&
        messageBus &&
        this.config.hasHooksForEvent('MessageDisplay')
          ? new MessageDisplayDispatcher(
              messageBus,
              signal,
              (message) => this.config.getDebugLogger().warn(message),
              undefined,
              captureHookExecutionOwner(this.config),
            )
          : null;

      // Background (async) hooks may have produced output since the last turn.
      // Drain (get-and-clear) and deliver on this request immediately before the
      // send — not at assembly — so a turn that exited earlier (loop detection,
      // a pre-send throw, an abandoned stream) never consumed the block
      // (capability ledger L11, #17284 R1-2). Re-attach any block a prior send
      // consumed but never pushed. This stays upstream of the send's
      // auto-compaction, so the threshold sees the same tail the provider will.
      // Splice ahead of a trailing UserPromptSubmit receipt so that block stays
      // last for the resume/projection/title strips. The ownership gate refuses
      // a concurrent side query and its unflagged ToolResult continuations (the
      // recorded prompt id, not the flag); getHookSystem is read defensively.
      //
      // 日本語
      // 前のターンの後に、バックグラウンドの非同期フックが出力した可能性があります。
      // 要求を送信する直前にキューから取得して消去し、今回の要求で配信します。
      // 組み立て時に取り出すと、ループ検出、送信前の例外、
      // または途中で放棄したストリームなどで早く終了したターンも出力を消費してしまいます。
      // 機能台帳 L11、#17284 R1-2 を参照してください。前の送信が取り出したものの
      // 履歴に追加しなかった出力は再添付します。
      // 送信側の自動圧縮より先に行うので、しきい値の判定は、プロバイダーへ渡る内容と同じ末尾を見ます。
      // 末尾の UserPromptSubmit の受理情報より前に挿入し、
      // 再開、表示用の整形、タイトル作成で受理情報だけを末尾から除去できるようにします。
      // 所有者の判定は、並行する補助クエリと、フラグなしの ToolResult の継続を拒否します。
      // フラグではなく登録したプロンプト ID を使い、getHookSystem が存在するか確認してから参照します。
      const skipAsyncHookDrain =
        options?.isConcurrentSideQuery === true ||
        (messageType === SendMessageType.ToolResult &&
          this.concurrentSideQueryPromptIds.has(prompt_id));
      if (!skipAsyncHookDrain) {
        const retained = this.retainedAsyncHookParts.splice(0);
        const drained = drainAsyncHookContextPart(
          this.config.getHookSystem?.(),
        );
        const candidates = drained ? [...retained, drained] : retained;
        // A continue-interrupted Retry payload clones the pushed trailing entry
        // (envelope included), so drop a candidate the request already carries
        // and any byte-identical repeat; merge the rest into one bounded block so
        // repeated pre-push exits cannot stack N envelopes on a single request.
        //
        // 日本語
        // 中断後の継続を再試行するペイロードは、履歴に追加した末尾の項目を付随情報ごと複製します。
        // 要求がすでに持つ候補と、バイト単位で同じ重複を除き、
        // 残りを上限付きの1つのブロックにまとめます。
        // 追加の前に何度も終了しても、1つの要求にブロックが積み重なりません。
        const present = new Set(
          requestToSend
            .map((p) =>
              typeof p === 'object' &&
              p !== null &&
              'text' in p &&
              typeof p.text === 'string'
                ? p.text
                : undefined,
            )
            .filter(
              (t): t is string =>
                typeof t === 'string' && isAsyncHookContextPartText(t),
            )
            .map((t) => t.trim()),
        );
        const seen = new Set<string>();
        const deduped: Array<{ text: string }> = [];
        for (const part of candidates) {
          if (present.has(part.text.trim())) {
            // The request already carries it, so do not append a second copy —
            // but the retention entry was consumed above, and only this send's
            // push snapshot decides whether it survives. Register it for
            // settlement without re-appending, or a pre-push exit would lose it
            // (the restored Retry entry no longer carries it).
            //
            // 日本語
            // 要求がすでに持つため、同じ内容を二度追加しません。
            // ただし上で保持中の項目を消費済みなので、
            // 失わずに済むかは今回の送信の追加時のスナップショットで決まります。
            // 追加し直さず確定処理に登録します。そうしないと追加前の終了で失われます。
            // 復元した再試行の項目には、すでにこの内容がないためです。
            attachedAsyncHookParts.push({ text: part.text });
            continue;
          }
          if (seen.has(part.text.trim())) continue;
          seen.add(part.text.trim());
          deduped.push(part);
        }
        const merged = mergeAsyncHookContextParts(deduped);
        if (merged) {
          const lastPart = requestToSend[requestToSend.length - 1];
          const syncReceiptTrailing =
            typeof lastPart === 'object' &&
            lastPart !== null &&
            'text' in lastPart &&
            typeof lastPart.text === 'string' &&
            isUserPromptSubmitContextPartText(lastPart.text);
          requestToSend = appendAsyncHookContextPart(
            requestToSend,
            merged,
            syncReceiptTrailing,
          );
          attachedAsyncHookParts.push(merged);
        }
        debugLogger.info('[AsyncHook] drain before send', {
          retained: retained.length,
          drained: drained ? 1 : 0,
          droppedDuplicates: candidates.length - deduped.length,
          attached: merged ? 1 : 0,
        });
      }

      // The acceptance snapshot for the attached carrier is published by
      // `chat.sendMessageStream` on `requestToSend` immediately before the
      // actual history push (see `userContentPushSnapshotKey`); a
      // client-side snapshot taken here would still cover the send-lock
      // and compression awaits between `turn.run` and that push.
      //
      // 日本語
      // 添付した入力の受け入れを確認するためのスナップショットは、
      // chat.sendMessageStream が requestToSend に公開します。
      // 実際の履歴追加の直前です。userContentPushSnapshotKey を参照してください。
      // この場所でクライアント側が取得しても、turn.run と追加の間にある
      // 送信ロックと圧縮の待機を含むことになります。
      attachedSnapshotSource = requestToSend;
      pushInitiated = true;
      agentOutput.beginResponse();
      const resultStream = turn.run(model, requestToSend, signal);
      let didUpdateIdeContextState = false;
      let steerInputSettled = false;
      // Call ids already counted toward the tool-call cap this attempt: a
      // provider-duplicate emission runs once, so it counts once. Id-less
      // requests are never deduped. Cleared on retry/fallback.
      //
      // 日本語
      // この試行で、すでにツール呼び出し上限に数えた ID です。
      // プロバイダーが同じものを繰り返しても、実行も計上も1回です。
      // ID のない要求はまとめません。再試行またはフォールバック時に消去します。
      const capCountedCallIds = new Set<string>();
      try {
        for await (const event of resultStream) {
          const acceptsModelInput =
            event.type === LlmEventType.Content ||
            event.type === LlmEventType.Thought ||
            event.type === LlmEventType.ToolCallRequest ||
            event.type === LlmEventType.Finished ||
            event.type === LlmEventType.Citation;
          if (acceptsModelInput && !modelRequestAccepted) {
            modelRequestAccepted = true;
            if (messageType === SendMessageType.ToolResult) {
              this.config
                .getMemoryManager()
                .reconcileMemoryBodiesPresentInHistory(
                  collectResidentMemoryBodies(this.getHistoryShallow()),
                );
            }
          }
          if (!steerInputSettled) {
            // Settle the attached steer input as soon as the first stream
            // event arrives — the user-content push has landed by now.
            // Settling here (before model-response events are committed to
            // UI history) ensures the queued user message renders above the
            // model's reply.  The outer finally re-runs settleSteerInput
            // as a no-op thanks to the settledSteerInputs guard.
            //
            // 日本語
            // ストリームの最初のイベントを受け取ったら、添付した追加指示を確定します。
            // この時点でユーザーの内容はすでに履歴へ追加されています。
            // モデルの応答のイベントが UI の履歴に確定する前に処理して、
            // キューにあったユーザーメッセージを
            // モデルの応答より上に表示します。外側の finally も settleSteerInput を呼びますが、
            // settledSteerInputs の判定により何もしません。
            settleSteerInput(attachedSteerInput, attachedPushSnapshot());
            steerInputSettled = true;
          }
          if (event.type === LlmEventType.ToolCallRequest) {
            hasToolCalls = true;
          } else if (isAttemptRestartEvent(event)) {
            modelRequestAccepted = false;
            hasToolCalls = false;
            capCountedCallIds.clear();
            agentOutput.restartAttempt(
              event.type === LlmEventType.Retry &&
                event.isContinuation === true,
            );
          }
          if (event.type === LlmEventType.Content) {
            agentOutput.appendText(event.value);
          } else if (event.type === LlmEventType.Finished) {
            agentOutput.observeFinishReason(event.value?.reason);
          }
          if (messageDisplay && event.type === LlmEventType.Content) {
            messageDisplay.addChunk(event.value);
          }
          if (shouldUpdateIdeContextState && !didUpdateIdeContextState) {
            this.lastSentIdeContext = nextIdeContext;
            this.forceFullIdeContext = false;
            didUpdateIdeContextState = true;
          }

          let duplicateCapRequest = false;
          if (event.type === LlmEventType.ToolCallRequest) {
            const callId = event.value.callId;
            if (callId) {
              duplicateCapRequest = capCountedCallIds.has(callId);
              capCountedCallIds.add(callId);
            }
          }
          if (!duplicateCapRequest && this.toolCallCap.check(event)) {
            // Drop every tool call collected before the cap so the run halts
            // here. Stream consumers build their own list from the yielded
            // ToolCallRequest events and stop on LoopDetected.
            //
            // 日本語
            // 上限に達する前に集めたすべてのツール呼び出しを破棄し、この時点で実行を止めます。
            // ストリームの利用側は、出力された ToolCallRequest のイベントで独自の一覧を作り、
            // LoopDetected で停止します。
            turn.pendingToolCalls.length = 0;
            for (const goalEvent of await finalizeInterruptedGoalTurn(
              undefined,
              'loop detected',
            )) {
              yield goalEvent;
            }
            yield {
              type: LlmEventType.LoopDetected,
              value: {
                loopType: LoopType.TURN_TOOL_CALL_CAP,
                ...this.toolCallCap.getStop(),
              },
            };
            if (arenaAgentClient) {
              await arenaAgentClient.reportError('Loop detected');
            }
            this.lastApiCompletionTimestamp = Date.now();
            endCurrentInteraction('error', 'loop detected', 'loop_detected');
            this.cancelPendingMemoryPrefetch('no_safe_delivery_point');
            this.fireLoopDetectedStopFailure(LoopType.TURN_TOOL_CALL_CAP);
            settleMemoryDelivery();
            return turn;
          }
          // Update arena status on Finished events — stats are derived
          // automatically from uiTelemetryService by the reporter.
          //
          // 日本語
          // Finished イベントで Arena の状態を更新します。
          // 統計は報告側が uiTelemetryService から自動で求めます。
          if (arenaAgentClient && event.type === LlmEventType.Finished) {
            await arenaAgentClient.updateStatus();
          }

          // Re-send a full IDE context blob on the next regular message — auto
          // compaction inside chat.sendMessageStream may have summarized away
          // the previous merged IDE context.
          //
          // 日本語
          // 次の通常メッセージで IDE のコンテキスト全体を再送します。
          // chat.sendMessageStream の自動圧縮により、
          // 前に統合した IDE のコンテキストが要約で失われた可能性があるためです。
          if (event.type === LlmEventType.ChatCompressed) {
            this.forceFullIdeContext = true;
            if (
              event.value?.compressionStatus === CompressionStatus.COMPRESSED
            ) {
              this.config.resetWorkflowModeContext();
            }
            this.resetManagedAutoMemoryAfterCompression();
            memoryDeliveryStateInvalidated = true;
            // Auto-compaction summarized away the startup prelude. Rebuild it
            // before the next turn so env/tool/MCP context isn't lost for the
            // rest of the session (manual /compress gets this via startChat).
            //
            // 日本語
            // 自動圧縮で起動時の前置きが要約されました。
            // 残りのセッションで環境やツール、MCP のコンテキストを失わないよう、
            // 次のターンの前に組み直します。手動の /compress では startChat が行います。
            try {
              await this.restoreStartupContextAfterCompaction();
            } catch (error) {
              this.config
                .getDebugLogger()
                .warn(
                  `Failed to restore startup context after compaction: ${error}`,
                );
            }
            void this.fireSessionStartHook(SessionStartSource.Compact)
              .then((compactAdditionalContext) => {
                if (!compactAdditionalContext || !this.chat) {
                  return;
                }
                this.lastSessionStartContext = compactAdditionalContext;
                this.lastSessionStartSource = SessionStartSource.Compact;
                this.chat.applySessionStartContext(
                  compactAdditionalContext,
                  SessionStartSource.Compact,
                );
              })
              .catch((error) => {
                this.config
                  .getDebugLogger()
                  .warn(`SessionStart hook failed: ${error}`);
              });
          }

          for (const goalEvent of takePendingGoalEvents()) {
            yield goalEvent;
          }
          if (
            (event.type === LlmEventType.UserCancelled && signal.aborted) ||
            event.type === LlmEventType.Error
          ) {
            for (const goalEvent of await finalizeInterruptedGoalTurn(
              undefined,
              event.type === LlmEventType.Error
                ? event.value.error?.message
                : undefined,
            )) {
              yield goalEvent;
            }
          }
          yield event;
          if (event.type === LlmEventType.Error) {
            this.forceFullIdeContext = true;
            if (arenaAgentClient) {
              const status = event.value.error?.status;
              const arenaError =
                status === 401 || status === 403
                  ? 'Authentication failed'
                  : status === 429
                    ? 'Rate limit exceeded'
                    : status !== undefined && status >= 500
                      ? 'Provider service unavailable'
                      : status !== undefined
                        ? `API request failed (${status})`
                        : 'Provider request failed';
              try {
                await arenaAgentClient.reportError(arenaError);
              } catch {
                this.config
                  .getDebugLogger()
                  .warn('Failed to report Arena provider error');
              }
            }
            this.lastApiCompletionTimestamp = Date.now();
            // Sanitize: do not pass raw API error messages to span status.
            //
            // 日本語
            // 整形してから報告します。API の生のエラーメッセージはスパンのステータスに渡しません。
            endCurrentInteraction('error', 'unknown error', 'api_error');
            // finally cleanup catches this, but cancel explicitly to match
            // the cleanup pattern at other early-return sites.
            //
            // 日本語
            // finally でも後片付けしますが、他の早期リターンでの処理と揃えるため、
            // ここでも明示的に中断します。
            this.cancelPendingMemoryPrefetch('no_safe_delivery_point');
            settleMemoryDelivery();
            return turn;
          }
        }
        settleMemoryDelivery();
      } finally {
        // Fires on every exit from the loop above: normal completion, any of
        // the three early returns, or an uncaught exception -- instead of one
        // explicit call duplicated at each site. This is the pattern the four
        // raw-stream loops in Session.ts already use for the same dispatcher.
        // finish() is idempotent and dispatches is_final (bounded by the
        // shared drain budget) BEFORE the Stop hook below fires; the
        // belt-and-suspenders call in the outer finally further down is then
        // a no-op.
        //
        // 日本語
        // 上のループを抜けるすべての経路で実行します。正常完了、
        // 3つの早期リターン、未処理の例外が対象です。同じ呼び出しを各箇所へ重複して書く必要はありません。
        // 同じディスパッチャーを使う Session.ts の4つの
        // 生のストリームループでも、この処理の形を使っています。
        // finish() は冪等で、共有の読み出し時間内で is_final を発行します。
        // 下の Stop フックより先に実行し、さらに下の外側の finally でも
        // 念のため呼び出します。
        // 再度呼び出しても何もしません。
        await messageDisplay?.finish();
      }
      agentOutput.commitResponse(
        hasToolCalls || turn.pendingToolCalls.length > 0,
      );
      for (const goalEvent of signal.aborted
        ? await finalizeInterruptedGoalTurn()
        : takePendingGoalEvents()) {
        yield goalEvent;
      }

      // Track API completion time for thinking block idle cleanup
      //
      // 日本語
      // 待機後に思考ブロックを後片付けするため、API 呼び出しの完了時刻を記録します。
      this.lastApiCompletionTimestamp = Date.now();

      if (!turn.pendingToolCalls.length) {
        const steerTurnBudget = boundedTurns - 1;
        const steerInput = await takeSteerInput(steerTurnBudget);
        if (steerInput) {
          // A steered turn is user-driven, not forced by a Stop hook.
          //
          // 日本語
          // 追加指示のあるターンはユーザーが進めたもので、Stop フックによる継続ではありません。
          this.clearStopHookChain(prompt_id);
          const pushCountBefore = currentPushCount();
          let steeredTurn: Turn;
          try {
            steeredTurn = yield* this.sendMessageStream(
              steerInput.parts,
              signal,
              prompt_id,
              {
                ...options,
                type: SendMessageType.Steer,
                submittedPrompt: undefined,
                steerInput,
              },
              steerTurnBudget,
              managedMemoryType,
            );
          } finally {
            settleSteerInput(steerInput, pushCountBefore);
          }
          hasToolCalls = steeredTurn.pendingToolCalls.length > 0;
          if (!hasToolCalls) {
            endCurrentInteraction(signal.aborted ? 'cancelled' : 'ok');
          }
          normalCompletion = true;
          return steeredTurn;
        }
      }

      // Fire Stop hook through MessageBus (only if hooks are enabled and registered)
      // This must be done before any early returns to ensure hooks are always triggered
      //
      // 日本語
      // フックが有効で登録済みの場合、MessageBus を通じて Stop フックを実行します。
      // 早期リターンがあってもフックを実行できるよう、どの早期リターンより前にも実行します。
      if (
        hooksEnabled &&
        messageBus &&
        !turn.pendingToolCalls.length &&
        signal &&
        !signal.aborted &&
        this.config.hasHooksForEvent('Stop')
      ) {
        const responseText =
          this.getLastModelMessageText() || '[no response text]';

        const contextUsage = buildContextUsage(
          this.config.getContentGeneratorConfig()?.contextWindowSize ??
            DEFAULT_TOKEN_LIMIT,
          uiTelemetryService.getLastPromptTokenCount(),
        );

        const response = await messageBus.request<
          HookExecutionRequest,
          HookExecutionResponse
        >(
          {
            type: MessageBusType.HOOK_EXECUTION_REQUEST,
            owner: captureHookExecutionOwner(this.config),
            eventName: 'Stop',
            input: {
              // True while this prompt is continuing because a Stop hook
              // blocked, including after tool calls made along the way, so a
              // hook can tell its own continuation apart and stop re-blocking.
              //
              // 日本語
              // Stop フックがブロックしたため、このプロンプトを継続している間は true です。
              // 途中でツールを呼び出した後も含みます。
              // フックは自分自身が求めた継続を区別でき、ブロックを繰り返す必要がなくなります。
              stop_hook_active: this.stopHookChains.has(prompt_id),
              last_assistant_message: responseText,
              ...contextUsage,
            },
            signal,
          },
          MessageBusType.HOOK_EXECUTION_RESPONSE,
        );

        for (const goalEvent of takePendingGoalEvents()) {
          yield goalEvent;
        }
        // Check if aborted after hook execution
        //
        // 日本語
        // フックの実行後に中断されたかを確認します。
        if (signal.aborted) {
          for (const goalEvent of await finalizeInterruptedGoalTurn()) {
            yield goalEvent;
          }
          endCurrentInteraction('cancelled');
          return turn;
        }

        const hookOutput = response.output
          ? createHookOutput('Stop', response.output)
          : undefined;

        const stopOutput = hookOutput as StopHookOutput | undefined;
        const stopContinuation = stopOutput?.getContinuationReason();

        // This should happen regardless of the hook's decision
        //
        // 日本語
        // フックの判定結果にかかわらず実行します。
        if (stopOutput?.systemMessage) {
          yield {
            type: LlmEventType.HookSystemMessage,
            value: stopOutput.systemMessage,
          };
        }

        if (goalPermit && stopContinuation !== undefined) {
          const continueReason = stopContinuation;
          const { iterationCount, reasons, cap, capped } =
            this.nextStopHookBlock(prompt_id, continueReason);

          if (capped) {
            this.clearStopHookChain(prompt_id);
            for (const policy of options?.stopPolicies ?? []) {
              policy.onStopHookCap?.();
            }
            const warning = formatStopHookBlockingCapWarning('Stop', cap);
            yield {
              type: LlmEventType.HookSystemMessage,
              value: warning,
            };
            debugLogger.warn(warning);
            for (const goalEvent of await finalizeInterruptedGoalTurn(
              undefined,
              undefined,
              'stop-hook-cap',
            )) {
              yield goalEvent;
            }
            endCurrentInteraction('ok');
            return turn;
          } else {
            for (const goalEvent of takePendingGoalEvents()) {
              yield goalEvent;
            }
            yield {
              type: LlmEventType.StopHookLoop,
              value: {
                iterationCount,
                reasons,
                stopHookCount: response.stopHookCount ?? 1,
              },
            };

            this.toolCallCap.reset(prompt_id);
            const hookTurnBudget = boundedTurns - 1;
            const pendingSteer = await takeSteerInput(hookTurnBudget);
            for (const goalEvent of takePendingGoalEvents()) {
              yield goalEvent;
            }
            if (signal.aborted) {
              for (const goalEvent of await finalizeInterruptedGoalTurn()) {
                yield goalEvent;
              }
              endCurrentInteraction('cancelled');
              return turn;
            }
            const continueRequest: Part[] = [{ text: continueReason }];
            if (pendingSteer) {
              continueRequest.push({ text: '\n\n' }, ...pendingSteer.parts);
            }
            const pushCountBefore = currentPushCount();
            this.recordStopHookBlock(prompt_id, iterationCount, reasons);
            let hookTurn: Turn;
            try {
              hookTurn = yield* this.sendMessageStream(
                continueRequest,
                signal,
                prompt_id,
                {
                  ...options,
                  type: SendMessageType.Hook,
                  submittedPrompt: undefined,
                  steerInput: pendingSteer,
                },
                hookTurnBudget,
                managedMemoryType,
              );
            } finally {
              settleSteerInput(pendingSteer, pushCountBefore);
            }
            hasToolCalls = hookTurn.pendingToolCalls.length > 0;
            if (!hasToolCalls) {
              endCurrentInteraction(signal.aborted ? 'cancelled' : 'ok');
            }
            normalCompletion = true;
            return hookTurn;
          }
        }

        // A blocking Stop hook, or one that returns `additionalContext`,
        // forces continuation. `continue: false` without a block lets the
        // turn end.
        //
        // 日本語
        // Stop フックがブロックするか additionalContext を返した場合は、処理の継続を要求します。
        // ブロックがない状態で continue: false が返ったときは、
        // ターンを終了できます。
        if (!goalPermit && stopContinuation !== undefined) {
          // Check if aborted before continuing
          //
          // 日本語
          // 継続する前に中断済みか確認します。
          if (signal.aborted) {
            endCurrentInteraction('cancelled');
            return turn;
          }

          const continueReason = stopContinuation;

          // Track stop hook iterations
          //
          // 日本語
          // Stop フックの繰り返し回数を追跡します。
          const { iterationCount, reasons, cap, capped } =
            this.nextStopHookBlock(prompt_id, continueReason);

          // Emit StopHookLoop starting with the first blocking decision so
          // /goal and configured Stop hooks both surface their reason before
          // the follow-up turn is generated. The cap check stays before the
          // yield because a cap of 1 means no follow-up turn should run.
          //
          // 日本語
          // 最初のブロック判定から StopHookLoop を発行します。
          // /goal と設定済みの Stop フックの両方で、後続のターンを生成する前に
          // 理由が表示されます。上限が1なら後続のターンを実行しないため、
          // 上限の確認は yield の前に置きます。
          if (capped) {
            this.clearStopHookChain(prompt_id);
            for (const policy of options?.stopPolicies ?? []) {
              policy.onStopHookCap?.();
            }
            const warning = formatStopHookBlockingCapWarning('Stop', cap);
            yield {
              type: LlmEventType.HookSystemMessage,
              value: warning,
            };
            debugLogger.warn(warning);
            await this.settlePendingGoalProposal(
              true,
              signal,
              loadGoalRuntime,
              prompt_id,
              reportGoalSettlementFailure,
            );
            for (const goalEvent of takePendingGoalEvents()) {
              yield goalEvent;
            }
            endCurrentInteraction('ok');
            return turn;
          }

          yield {
            type: LlmEventType.StopHookLoop,
            value: {
              iterationCount,
              reasons,
              stopHookCount: response.stopHookCount ?? 1,
            },
          };

          // A blocking Stop hook feeds a fresh user-role prompt back to the
          // model, starting a new logical turn — reset per-turn loop
          // accounting so each continuation gets its own tool-call budget.
          // Without this, a hook chain accumulates every iteration's tool
          // calls into one "turn" and trips TURN_TOOL_CALL_CAP after a handful
          // of healthy iterations. The ACP daemon path already has these
          // semantics (fresh DaemonToolLoopState per continuation). Runaway
          // protection is preserved: the cap still bounds each iteration, and
          // the chain itself is bounded by stopHookBlockingCap.
          //
          // 日本語
          // ブロックした Stop フックは、新しいユーザーロールのプロンプトをモデルへ返し、
          // 新しい論理ターンを開始します。各継続で独自のツール呼び出し予算を使えるよう、
          // ターンごとのループのカウントをリセットします。
          // リセットしないと、フックのチェーンのすべての呼び出しを同じターンに足すため、
          // 正常な繰り返しを数回行うだけで TURN_TOOL_CALL_CAP に達します。
          // ACP デーモンの経路は、すでに継続ごとに
          // 新しい DaemonToolLoopState を使っています。
          // 各繰り返しの呼び出し回数と stopHookBlockingCap が制限するチェーン全体の回数で、
          // 処理が走り続けるのを防ぎます。
          this.toolCallCap.reset(prompt_id);

          const hookTurnBudget = boundedTurns - 1;
          const pendingSteer = await takeSteerInput(hookTurnBudget);
          const continueRequest: Part[] = [{ text: continueReason }];
          if (pendingSteer) {
            continueRequest.push({ text: '\n\n' }, ...pendingSteer.parts);
          }
          const pushCountBefore = currentPushCount();
          this.recordStopHookBlock(prompt_id, iterationCount, reasons);
          let hookTurn: Turn;
          try {
            hookTurn = yield* this.sendMessageStream(
              continueRequest,
              signal,
              prompt_id,
              {
                type: SendMessageType.Hook,
                modelOverride: options?.modelOverride,
                getSteerInput: options?.getSteerInput,
                steerInput: pendingSteer,
                ...hostContinuationOptions(options),
              },
              hookTurnBudget,
              managedMemoryType,
            );
          } finally {
            settleSteerInput(pendingSteer, pushCountBefore);
          }
          hasToolCalls = hookTurn.pendingToolCalls.length > 0;
          if (!hasToolCalls) {
            endCurrentInteraction(signal.aborted ? 'cancelled' : 'ok');
          }
          await this.settlePendingGoalProposal(
            !hasToolCalls,
            signal,
            loadGoalRuntime,
            prompt_id,
            reportGoalSettlementFailure,
          );
          for (const goalEvent of takePendingGoalEvents()) {
            yield goalEvent;
          }
          // Preserve the pending prefetch: the inner Hook turn we just
          // yielded may have produced tool calls, and the caller's next
          // ToolResult turn still needs to consume the recall result.
          //
          // 日本語
          // 保留中の先行検索を保持します。直前に返した内側の Hook のターンが
          // ツールを呼んでいる場合があります。
          // その場合、呼び出し側の次の ToolResult ターンで検索結果を使います。
          normalCompletion = true;
          return hookTurn;
        }

        if (stopOutput?.shouldStopExecution() && stopOutput.stopReason) {
          yield {
            type: LlmEventType.HookSystemMessage,
            value: stopOutput.stopReason,
            isStopReason: true,
          };
        }

        // The stop was allowed, so this prompt is no longer hook-forced.
        //
        // 日本語
        // 停止が許可されたため、このプロンプトはフックによる継続ではなくなりました。
        this.clearStopHookChain(prompt_id);
        for (const goalEvent of takePendingGoalEvents()) {
          yield goalEvent;
        }
      }

      if (
        !turn.pendingToolCalls.length &&
        !signal.aborted &&
        options?.stopPolicies?.length
      ) {
        for (const policy of options.stopPolicies) {
          const continueRequest = await policy.continueAt({
            promptId: prompt_id,
            signal,
          });
          if (signal.aborted) {
            for (const goalEvent of await finalizeInterruptedGoalTurn()) {
              yield goalEvent;
            }
            endCurrentInteraction('cancelled');
            return turn;
          }
          if (!continueRequest?.length) continue;
          // Like a Stop hook's continuation, each gets its own tool budget.
          //
          // 日本語
          // Stop フックによる継続と同様、各継続は独自のツール予算を持ちます。
          this.toolCallCap.reset(prompt_id);
          const policyTurn = yield* this.sendMessageStream(
            continueRequest,
            signal,
            prompt_id,
            {
              type: SendMessageType.Hook,
              modelOverride: options.modelOverride,
              getSteerInput: options.getSteerInput,
              ...hostContinuationOptions(options),
            },
            boundedTurns - 1,
            managedMemoryType,
          );
          hasToolCalls = policyTurn.pendingToolCalls.length > 0;
          if (!hasToolCalls) {
            endCurrentInteraction(signal.aborted ? 'cancelled' : 'ok');
          }
          await this.settlePendingGoalProposal(
            !hasToolCalls,
            signal,
            loadGoalRuntime,
            prompt_id,
            reportGoalSettlementFailure,
          );
          for (const goalEvent of takePendingGoalEvents()) {
            yield goalEvent;
          }
          normalCompletion = true;
          return policyTurn;
        }
      }

      if (
        goalPermit &&
        goalRuntime &&
        !turn.pendingToolCalls.length &&
        !signal.aborted
      ) {
        await this.config.getChatRecordingService()?.flush();
        const queuedGoalTurnKey = options?.getQueuedGoalTurnKey?.();
        if (queuedGoalTurnKey) {
          goalRuntime.beginTurn(queuedGoalTurnKey);
        }
        await goalRuntime.finishTurn(goalPermit);
        goalPermitReleased = true;
        for (const goalEvent of takePendingGoalEvents()) {
          yield goalEvent;
        }
        endCurrentInteraction('ok');
        normalCompletion = true;
        return turn;
      }

      if (!turn.pendingToolCalls.length && signal && !signal.aborted) {
        // Save cache-safe params here — before any early return — so that
        // background readers calling getCacheSafeParams(sessionId) can see the
        // current turn's history regardless of which path exits below.
        //
        // 日本語
        // どの早期リターンよりも前に、キャッシュ向けのパラメーターをここで保存します。
        // バックグラウンドの getCacheSafeParams(sessionId) の呼び出しが、
        // 下のどの終了経路でも現在のターンの履歴を参照できるようにします。
        this.captureCacheSafeParams();

        if (this.config.getSkipNextSpeakerCheck()) {
          if (!isGoalRuntimeTurn) {
            this.runManagedAutoMemoryBackgroundTasks(managedMemoryType, {
              skipMemoryExtraction: options?.skipMemoryExtraction === true,
            });
          }
          if (arenaAgentClient) {
            await arenaAgentClient.reportCompleted();
          }
          await this.settlePendingGoalProposal(
            true,
            signal,
            loadGoalRuntime,
            prompt_id,
            reportGoalSettlementFailure,
          );
          for (const goalEvent of takePendingGoalEvents()) {
            yield goalEvent;
          }
          endCurrentInteraction('ok');
          return turn;
        }

        const nextSpeakerCheck = await checkNextSpeaker(
          this.getChat(),
          this.config,
          signal,
          prompt_id,
        );
        logNextSpeakerCheck(
          this.config,
          new NextSpeakerCheckEvent(
            prompt_id,
            turn.finishReason?.toString() || '',
            nextSpeakerCheck?.next_speaker || '',
          ),
        );
        if (nextSpeakerCheck?.next_speaker === 'model') {
          const continueTurnBudget = boundedTurns - 1;
          const pendingSteer = await takeSteerInput(continueTurnBudget);
          const nextRequest: Part[] = pendingSteer
            ? pendingSteer.parts
            : [{ text: 'Please continue.' }];
          const pushCountBefore = currentPushCount();
          let continueTurn: Turn;
          try {
            continueTurn = yield* this.sendMessageStream(
              nextRequest,
              signal,
              prompt_id,
              {
                ...options,
                type: pendingSteer
                  ? SendMessageType.Steer
                  : SendMessageType.Hook,
                submittedPrompt: undefined,
                steerInput: pendingSteer,
              },
              continueTurnBudget,
              managedMemoryType,
            );
          } finally {
            settleSteerInput(pendingSteer, pushCountBefore);
          }
          hasToolCalls = continueTurn.pendingToolCalls.length > 0;
          if (!hasToolCalls) {
            endCurrentInteraction(signal.aborted ? 'cancelled' : 'ok');
          }
          await this.settlePendingGoalProposal(
            !hasToolCalls,
            signal,
            loadGoalRuntime,
            prompt_id,
            reportGoalSettlementFailure,
          );
          for (const goalEvent of takePendingGoalEvents()) {
            yield goalEvent;
          }
          // Preserve the pending prefetch: same reasoning as the
          // `return hookTurn` site above — the recursive Hook turn may
          // have produced tool calls whose ToolResult turn still needs
          // the recall result.
          //
          // 日本語
          // 保留中の先行検索を保持します。上の return hookTurn の箇所と同じ理由です。
          // 再帰的な Hook ターンがツールを呼んだ場合、
          // その ToolResult ターンが
          // 検索結果を使うためです。
          normalCompletion = true;
          return continueTurn;
        }

        if (!isGoalRuntimeTurn) {
          this.runManagedAutoMemoryBackgroundTasks(managedMemoryType, {
            skipMemoryExtraction: options?.skipMemoryExtraction === true,
          });
        }

        if (arenaAgentClient) {
          // No continuation needed — agent completed its task
          //
          // 日本語
          // エージェントはタスクを完了したため、継続は不要です。
          await arenaAgentClient.reportCompleted();
        }
      }

      // Report cancelled to arena when user cancelled mid-stream
      //
      // 日本語
      // ストリーミング中にユーザーがキャンセルした場合、Arena にキャンセルを報告します。
      if (signal?.aborted && arenaAgentClient) {
        await arenaAgentClient.reportCancelled();
      }

      if (!hasToolCalls) {
        endCurrentInteraction(signal?.aborted ? 'cancelled' : 'ok');
      }
      // Reached the bottom of the try — this turn ended cleanly. If the
      // model did not request tool calls, no future ToolResult will arrive
      // to consume the prefetch, so close it out now. When tool calls ARE
      // pending, preserve the handle so the next ToolResult turn can
      // consume it (the fire-and-forget design).
      //
      // 日本語
      // try の末尾まで達し、ターンは正常に終了しました。
      // モデルがツールを要求していない場合、先行検索の結果を使う ToolResult は
      // この後で届かないため、今の時点で後片付けします。
      // 保留中のツール呼び出しがある場合はハンドルを保持します。
      // 次の ToolResult ターンが、先に始めておいた検索の結果を使います。
      if (!hasToolCalls) {
        this.finishManagedAutoMemoryRecall();
      }
      await this.settlePendingGoalProposal(
        turn.pendingToolCalls.length === 0,
        signal,
        loadGoalRuntime,
        prompt_id,
        reportGoalSettlementFailure,
      );
      for (const goalEvent of takePendingGoalEvents()) {
        yield goalEvent;
      }
      normalCompletion = true;
      return turn;
    } catch (error) {
      settleMemoryDelivery();
      for (const goalEvent of await finalizeInterruptedGoalTurn(
        undefined,
        getErrorMessage(error),
      )) {
        yield goalEvent;
      }
      if (
        error instanceof UnauthorizedError &&
        messageType !== SendMessageType.Hook &&
        messageType !== SendMessageType.Steer
      ) {
        try {
          await this.config
            .getArenaAgentClient()
            ?.reportError('Authentication failed');
        } catch {
          this.config
            .getDebugLogger()
            .warn('Failed to report Arena authentication error');
        }
      }
      throw error;
    } finally {
      settleMemoryDelivery();
      if (messageType === SendMessageType.ToolResult && !modelRequestAccepted) {
        this.restoreMemoryBodyStateFromHistory();
      }
      if (
        this.activeAutomaticTodoWorkChainPromptIds.has(prompt_id) &&
        (!normalCompletion || !hasToolCalls)
      ) {
        this.activeAutomaticTodoWorkChainPromptIds.delete(prompt_id);
        this.config.endAutomaticActiveTodoWorkChain(prompt_id);
      }
      if (!goalPermitReleased && (callerSignal.aborted || !normalCompletion)) {
        await releaseGoalPermitOnInterruptedExit(
          sessionTokenLimitExceeded
            ? GOAL_PAUSE_REASON_SESSION_TOKEN_LIMIT
            : undefined,
        );
      }
      closeGoalStateEvents();
      if (pushInitiated) {
        // Snapshot published by the chat ⇒ compare against it; no snapshot
        // ⇒ the send exited before its push site (no await between the
        // publish and the push) and restores unconditionally.
        //
        // 日本語
        // チャットがスナップショットを公開していれば、その値と比較します。
        // 公開と追加の間には待機がないため、スナップショットがなければ
        // 履歴への追加前に終了したと分かり、無条件に入力を復元します。
        settleSteerInput(attachedSteerInput, attachedPushSnapshot());
      } else {
        // Exited before `turn.run` (cancelled during the hook await, setup
        // failure, ...): this send never pushed, so any counter comparison
        // could be fooled by concurrent pushes.
        //
        // 日本語
        // フックの待機中のキャンセルや準備の失敗などで、turn.run より前に終了しました。
        // この送信は履歴に追加していないので、
        // 並行して追加した別の入力があると、カウンターの比較は誤った結果を返します。
        settleSteerInput(attachedSteerInput);
      }
      restoreStrippedRetryEntries();
      // Settle the async hook blocks attached to this send by the same push
      // snapshot: if the push landed they are already in history (a post-push
      // failure rides the next request), so do not retain them; otherwise the
      // send consumed them without pushing — keep them for the next
      // drain-eligible send. Settling by acceptance instead would retain a
      // block already in history after a post-push failure and double-deliver.
      //
      // 日本語
      // 同じ追加時のスナップショットで、非同期フックのブロックを確定します。
      // 追加済みなら、追加後の失敗でもブロックは履歴を通じて次の要求に渡ります。
      // そのため保持し直しません。履歴に追加していなければ、
      // 送信がブロックを取り出しただけなので、次に読み出せる送信まで保持します。
      // モデルの受け入れで確定すると、追加後に失敗した場合に
      // すでに履歴にあるブロックを保持し、二重に配信してしまいます。
      if (attachedAsyncHookParts.length > 0) {
        const asyncPushSnapshot = attachedPushSnapshot();
        const asyncPushed =
          pushInitiated &&
          asyncPushSnapshot !== undefined &&
          currentPushCount() > asyncPushSnapshot;
        if (!asyncPushed) {
          this.retainedAsyncHookParts.push(...attachedAsyncHookParts);
        }
        debugLogger.info('[AsyncHook] settle attached blocks', {
          attached: attachedAsyncHookParts.length,
          pushInitiated,
          asyncPushSnapshot,
          pushCount: currentPushCount(),
          retained: !asyncPushed,
        });
      }
      // Belt-and-suspenders: close out the MessageDisplay dispatcher on any
      // exit the explicit finish() sites above didn't cover (an uncaught
      // exception thrown out of the streaming loop still ends the message,
      // and buffering hook consumers need the is_final signal). finish() is
      // idempotent, so on the normal paths this resolves immediately.
      //
      // 日本語
      // 念のため、上で明示的に finish() を呼べなかった終了経路でも、
      // MessageDisplay のディスパッチャーを閉じます。
      // ストリーミングループから未処理の例外が出てもメッセージは終了するため、
      // 蓄積する側のフックに is_final を伝える必要があります。
      // finish() は冪等なので、通常の経路で再度呼んだ場合はすぐに解決します。
      await messageDisplay?.finish();
      // Abort the prefetch on any exit other than the bottom-of-try
      // `return turn`. Catches uncaught exceptions and guards against
      // future early-return sites that forget to call cancel.
      //
      // 日本語
      // try の末尾の return turn 以外で終了した場合、先行検索を中断します。
      // 未処理の例外や、
      // 将来追加した早期リターンが中断を省いた場合にも対応します。
      if (!normalCompletion) {
        // Only a natural end can hand a hook-forced turn's tool calls back to
        // the caller for a ToolResult re-entry; any other exit ends it.
        //
        // 日本語
        // フックによるターンが呼び出し元にツール呼び出しを返し、ToolResult で入り直せるのは、
        // 正常終了した場合だけです。他の終了経路では継続を終了します。
        this.clearStopHookChain(prompt_id);
        this.dropUnsettledGoalProposal(prompt_id);
        this.cancelPendingMemoryPrefetch(
          signal?.aborted ? 'abort' : 'no_safe_delivery_point',
        );
      }
      if (!normalCompletion) {
        endCurrentInteraction(
          signal?.aborted ? 'cancelled' : 'error',
          signal?.aborted ? undefined : 'unexpected exit',
          signal?.aborted ? undefined : 'unexpected_exit',
        );
      }
    }
  }

  async generateContent(
    contents: Content[],
    generationConfig: GenerateContentConfig,
    abortSignal: AbortSignal,
    model: string,
    promptIdOverride?: string,
  ): Promise<GenerateContentResponse> {
    const promptId =
      promptIdOverride ?? promptIdContext.getStore() ?? this.lastPromptId!;

    let currentAttemptModel: string = model;

    try {
      // When the requested model differs from the main model (e.g. fast model
      // side queries for session recap / title / summary), resolve the target
      // model's own ContentGeneratorConfig so that per-model settings like
      // extra_body, samplingParams, and reasoning are not inherited from the
      // main model's config. The retry authType is resolved alongside so that
      // provider-specific checks (e.g. QWEN_OAUTH quota detection) reference
      // the target model's provider.
      //
      // 日本語
      // セッションの要約やタイトルなどの補助クエリが高速モデルを使う場合に、
      // 要求したモデルがメインモデルと異なれば、
      // 対象モデル自身の ContentGeneratorConfig を解決します。
      // extra_body、samplingParams、推論設定などがメインモデルの設定から引き継がれないようにします。
      // 再試行用の authType も同時に解決します。
      // QWEN_OAUTH のクォータ判定など、プロバイダー固有の確認が
      // 対象モデルのプロバイダーを参照できるようにするためです。
      const {
        contentGenerator,
        contentGeneratorConfig,
        retryAuthType,
        retryErrorCodes,
        model: requestModel,
      } = await this.config.getBaseLlmClient().resolveForModel(model);
      const finalSystemInstruction = generationConfig.systemInstruction
        ? assembleSystemPrompt({
            base: getCustomSystemPrompt(generationConfig.systemInstruction),
            contextFiles: this.config.getUserMemory(),
            autoMemory: this.config.getAutoMemoryPrompt(),
          })
        : this.getMainSessionSystemInstruction(
            getSystemPromptModel(contentGeneratorConfig ?? {}, requestModel),
          );

      const requestConfig: GenerateContentConfig = {
        abortSignal,
        ...generationConfig,
        systemInstruction: finalSystemInstruction,
      };

      const requestContents = appendAutoMemoryContext(
        slimCompactionInput(contents, contentGeneratorConfig?.modalities ?? {})
          .slimmedHistory,
        this.config.getAutoMemoryContext?.() ?? '',
      );

      const apiCall = () => {
        currentAttemptModel = requestModel;

        return contentGenerator.generateContent(
          {
            model: requestModel,
            config: requestConfig,
            contents: requestContents,
          },
          promptId,
        );
      };
      const result = await retryWithBackoff(apiCall, {
        authType: retryAuthType,
        extraRetryErrorCodes: retryErrorCodes,
        persistentMode: isUnattendedMode(),
        signal: abortSignal,
        heartbeatFn: (info) => {
          process.stderr.write(
            `[qwen-code] Waiting for API capacity... attempt ${info.attempt}, retry in ${Math.ceil(info.remainingMs / 1000)}s\n`,
          );
        },
        // Phase 4b — emit ApiRetryEvent telemetry for HTTP-status retries.
        // subagent_name read from subagentNameContext (active in catch block
        // since the entire generateContent invocation runs inside the parent
        // subagent's ALS frame when applicable).
        //
        // 日本語
        // フェーズ4b。HTTP ステータスによる再試行を ApiRetryEvent としてテレメトリーに記録します。
        // subagent_name は subagentNameContext から取得します。
        // 該当する場合は generateContent 全体が親のサブエージェントの ALS フレームで動くため、
        // catch の中でもフレームは有効です。
        onRetry: (info) => {
          logApiRetry(
            this.config,
            new ApiRetryEvent({
              model: currentAttemptModel,
              promptId,
              attemptNumber: info.attempt,
              error: info.error,
              statusCode: info.errorStatus,
              retryDelayMs: info.delayMs,
              subagentName: subagentNameContext.getStore(),
            }),
          );
        },
      });
      return result;
    } catch (error: unknown) {
      if (abortSignal.aborted) {
        throw error;
      }
      await reportError(
        error,
        `Error generating content via API with model ${currentAttemptModel}.`,
        {
          requestContents: contents,
          requestConfig: generationConfig,
        },
        'generateContent-api',
      );
      throw new Error(
        `Failed to generate content with model ${currentAttemptModel}: ${getErrorMessage(error)}`,
      );
    }
  }

  /**
   * Wrapper around {@link LlmChat.tryCompress} that restores main-session
   * startup context after successful compaction and flips the IDE full-context
   * flag for the next regular message.
   *
   * 日本語
   * LlmChat.tryCompress を包みます。圧縮が成功したら、メインセッションの起動コンテキストを復元します。
   * 次の通常メッセージで IDE コンテキスト全体を送るため、フラグを切り替えます。
   */
  async tryCompressChat(
    prompt_id: string,
    force: boolean = false,
    signal?: AbortSignal,
    customInstructions?: string,
  ): Promise<ChatCompressionInfo> {
    const previousSessionStartContext = this.lastSessionStartContext;
    const previousSessionStartSource = this.lastSessionStartSource;
    const previousChat = this.getChat();
    const info = await previousChat.tryCompress(
      prompt_id,
      force,
      signal,
      customInstructions ? { customInstructions } : undefined,
    );
    if (info.compressionStatus === CompressionStatus.COMPRESSED) {
      const compressedHistory =
        previousChat.getHistoryShallow?.() ?? previousChat.getHistory();
      await this.startChat(compressedHistory, SessionStartSource.Compact);
      this.config.resetWorkflowModeContext();
      this.getChat().setCompletedToolCallIds(
        previousChat.getCompletedToolCallIds(),
      );
      if (
        !this.lastSessionStartContext &&
        previousSessionStartContext &&
        previousSessionStartSource
      ) {
        this.lastSessionStartContext = previousSessionStartContext;
        this.lastSessionStartSource = previousSessionStartSource;
        this.getChat().applySessionStartContext(
          previousSessionStartContext,
          previousSessionStartSource,
        );
      }
      // startChat() creates a new LlmChat without touching FileReadCache,
      // so prior read_file results that were summarised away would still
      // resolve to the file_unchanged placeholder. Clear so post-compaction
      // Reads re-emit bytes the model can no longer see in history.
      //
      // 日本語
      // startChat() は FileReadCache に触れず、新しい LlmChat を作ります。
      // 要約で失われた read_file の結果についても、
      // ファイルを読み直すと file_unchanged が返ってしまいます。
      // キャッシュを消し、圧縮後の読み取りが、履歴で参照できなくなったファイルの内容をもう一度送るようにします。
      debugLogger.debug('[FILE_READ_CACHE] clear after tryCompressChat');
      this.config.getFileReadCache().clear();
      this.getChat().setLastPromptTokenCount(
        info.newTokenCount,
        info.newTokenCountIsEstimated ?? true,
      );
      this.resetManagedAutoMemoryAfterCompression();
      // Re-send a full IDE context blob on the next regular message
      // compression may have summarized away the merged IDE context
      // that lived inside the previous user prompt.
      //
      // 日本語
      // 次の通常メッセージで IDE コンテキスト全体を再送します。
      // 前のユーザープロンプトに統合されていた IDE のコンテキストが、
      // 圧縮で要約され、失われた可能性があるためです。
      this.forceFullIdeContext = true;
    }
    return info;
  }

  /**
   * Surgically disarm FileReadCache entries for files evicted by
   * microcompaction. Falls back to a blanket clear() when a blanked read has
   * no path or worker invalidation fails. Local path-resolution failures target
   * only that path so one ghost file does not wipe unrelated cache entries.
   *
   * Shared by pre-send microcompaction and /compress-fast.
   *
   * 日本語
   * 小規模な圧縮によって履歴から除外したファイルに対応する、FileReadCache の項目を個別に無効化します。内容を消した読み取りにパスがない場合や、ワーカーでの無効化に失敗した場合は全体を clear() します。
   * ローカルのパスの解決だけに失敗した場合は、そのパスだけを対象にし、ほかのキャッシュを消去しません。
   * 送信前の小規模な圧縮と /compress-fast で共有します。
   */
  private async disarmFileReadCacheAfterEviction(
    meta: MicrocompactMeta,
    logTag: string,
  ): Promise<void> {
    const fileReadCache = this.config.getFileReadCache();
    if (meta.unresolvedEvictedReads > 0) {
      debugLogger.debug(
        `[FILE_READ_CACHE] clear after ${logTag} ` +
          `(${meta.unresolvedEvictedReads} unresolved blanked read(s))`,
      );
      fileReadCache.clear();
      return;
    }
    if (meta.evictedReadPaths.length === 0) {
      return;
    }
    const executionEnvironment = this.config.getExecutionEnvironment();
    if (executionEnvironment) {
      try {
        await executionEnvironment.invalidateReadCache(meta.evictedReadPaths);
      } catch (error) {
        fileReadCache.clear();
        debugLogger.warn(
          'Execution cache invalidation after compression failed',
          error,
        );
      }
      return;
    }
    const statResults = await Promise.all(
      meta.evictedReadPaths.map((p) =>
        fsPromises.stat(p).catch(() => undefined),
      ),
    );
    let usedPathFallback = false;
    for (let i = 0; i < meta.evictedReadPaths.length; i++) {
      const stats = statResults[i];
      if (stats && fileReadCache.markReadEvictedFromHistory(stats)) {
        continue;
      }
      const evictedPath = meta.evictedReadPaths[i];
      if (evictedPath) {
        fileReadCache.invalidateByPath(evictedPath);
        usedPathFallback = true;
      }
    }
    if (usedPathFallback) {
      debugLogger.debug(
        `[FILE_READ_CACHE] disarmed fast-path by path for ` +
          `${meta.evictedReadPaths.length} file(s) after ${logTag}`,
      );
    } else {
      debugLogger.debug(
        `[FILE_READ_CACHE] disarmed fast-path for ` +
          `${meta.evictedReadPaths.length} file(s) after ${logTag}`,
      );
    }
  }

  /**
   * Fast, rule-based compression without any LLM side-query.
   * Delegates to {@link LlmChat.compressFast} and handles post-compression
   * FileReadCache disarming.
   *
   * 日本語
   * LLM への補助クエリなしで、ルールに基づいて高速に圧縮します。
   * LlmChat.compressFast に処理を委ね、圧縮後の FileReadCache の無効化を行います。
   */
  async tryCompressChatFast(): Promise<ChatCompressionInfo> {
    const { info, microcompactMeta } = this.getChat().compressFast();

    if (info.compressionStatus !== CompressionStatus.COMPRESSED) {
      return info;
    }

    if (microcompactMeta) {
      await this.disarmFileReadCacheAfterEviction(
        microcompactMeta,
        'compress-fast',
      );
      const memoryManager = this.config.getMemoryManager();
      if (microcompactMeta.unresolvedEvictedMemoryBodies > 0) {
        memoryManager.markAllMemoryBodiesEvictedFromHistory();
      } else {
        memoryManager.markMemoryBodiesEvictedFromHistory(
          microcompactMeta.evictedMemoryBodies ?? [],
        );
      }
    }
    this.config.getMemoryManager().resetExhaustedBodyRefsForCurrentTurn();
    // The fast path rewrites history too, so the delivery state derived from
    // the old history (legacy recall exclusions, prefetched-body refs) must
    // be dropped exactly as on the LLM compression path.
    //
    // 日本語
    // 高速の経路も履歴を書き換えるため、以前の履歴から求めた配信状態を破棄します。
    // 対象は従来のメモリー検索の除外情報や、先行検索で取得した本文への参照です。
    // LLM による圧縮の経路と同じように扱います。
    this.resetManagedAutoMemoryDeliveryState();
    this.config.resetWorkflowModeContext();
    // compressFast() rewrites history via LlmChat.setHistory, bypassing both
    // shrink hooks: the parked snapshot describes turns now gone.
    //
    // 日本語
    // compressFast() は LlmChat.setHistory で履歴を書き換え、履歴を縮める2つのフックを通りません。
    // 一時保存したスナップショットは、すでに失われたターンを参照しています。
    this.config
      .getMemoryManager()
      .invalidatePendingExtract(this.config.getSessionId());
    this.forceFullIdeContext = true;

    return info;
  }
}

/** @deprecated Use `LlmClient`; retained until a future major release. */
export { LlmClient as GeminiClient };
