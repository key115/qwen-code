/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ターミナル UI（TUI）で動くローカル会話セッションの「司令塔（orchestrator）」。
// ユーザーの入力を受け取り、スラッシュコマンド / シェルコマンド / 通常プロンプトに振り分け、
// 通常プロンプトなら core の query()（LLM 呼び出しとツール実行を繰り返すエージェントループ）を実行して、
// ストリーミングされるイベントを画面の履歴（addItem）に反映する。あわせて、
// 会話記録（トランスクリプト）の保存、セッション再開・巻き戻し・圧縮、AI タイトル生成、プロンプト候補生成、
// フック（Stop / SessionStart など）の結果表示、外部インポートの承認ダイアログなども担う。
// 主な呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx（useLocalTuiSessionOrchestrator({...})）。
// 関連ファイル: ./localSession.shared.ts（戻り値などの型）、../session/localTuiSessionAdapter.ts（外部公開用アダプター）、
// ./useRuntimeProjection.ts（実行状態の表示）、core の query() / TranscriptStore / CompressionPipeline。
import {
  consumeCommandContinuations,
  discardCommandContinuations
} from '@qwen-code/core';

import { createMcpResourceAttachmentSource } from '../../utils/mcpResourceAttachments.js';
import {
  RequestPreparationTiming,
  PermissionModeUnavailableError,
  countRequestTokens,
  buildModelProjectionOptions,
} from '@qwen-code/core';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import * as nodePath from 'node:path';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { registerCleanup } from '../../utils/cleanup.js';
import {
  createQueryBusinessInfo,
  businessInfoContext,
  type BusinessInfo,
  CompressionPipeline,
  CompressionStatus,
  CoreEvent,
  DEFAULT_MAX_TURNS,
  DefaultHookCoordinator,
  FileHistoryManager,
  HookEventName,
  NoopHookCoordinator,
  SessionStateStore,
  setCwd,
  setOriginalCwd,
  SystemPromptAssembler,
  type TranscriptWriterHandle,
  applyPostCompact,
  buildStartupMemoryPrefix,
  clearSessionPromptCaches,
  createStartupMemoryContext,
  createTurnPromptResolver,
  type AiTitleOrigin,
  type TurnPromptResolver,
  type ApplyPostCompactCallbacks,
  type AttachmentExternalContext,
  restoreAttachment,
  type AttachmentToolUseContext,
  type CacheSafeQuerySnapshot,
  type HookAttachment,
  type Config,
  type ModelInputContentBlock,
  type ModelImageBlock,
  type ModelStreamUserContent,
  type EditorType,
  type Message,
  type PastedContent,
  type PendingHookOutput,
  type QueryEvent,
  type PromptBuildResult,
  type Terminal,
  createAttachmentContext,
  createCompactRequestResolver,
  createSystemMessage,
  createUserMessage,
  modelInputToTranscriptBlock,
  createSyntheticUserCaveatMessage,
  countAiTitleCadenceHumanPromptMessages,
  runLogger,
  TASK_UPDATE_TOOL_NAME,
  WRITE_TODOS_TOOL_NAME,
  filterOrphanedImages,
  generateSessionTitleForCurrentSession,
  getAttachmentMessages,
  getSkillListingConfig,
  getModelVisibleSkillsForTools,
  getOriginalCwd,
  getSessionTranscriptPath,
  migrateLegacyWorktreeTranscript,
  recordInitialWorktreeTranscriptState,
  isChainParticipant,
  isContextAttachmentMessage,
  isCommandStyleUserPromptText,
  isAbortError,
  isTitleEligibleAssistantMessage,
  parseImagePlaceholderIds,
  resolveErrorPresentation,
  QODER_PROVIDER_ID,
  formatApiErrorDisplayMessage,
  findModelInferenceError,
  getResultErrorCode,
  parseAndFormatApiErrorMessage,
  parseReasoningEffortLevel,
  pickQueryOverrides,
  materializePastedContents,
  processPastedImages,
  query,
  capturePromptSuggestionForkSource,
  canGeneratePromptSuggestionFork,
  tryGeneratePromptSuggestion,
  partToString,
  coreEvents,
  isSameOrChildPath,
  normalizePathForCompare,
  normalizeMessagesForAPI,
  restoreAttachmentTranscriptState,
  restoreInvokedSkillsFromTranscript,
  snapshotAttachmentDeltaState,
  enqueueHookOutput,
  recordSessionUsageInMemory,
  loadLatestSessionUsage,
  flushSessionUsage,
  sessionIdContext,
  seedStartupStaticMemoryFileReadState,
  sessionStatsService,
  stripThoughtSignaturesFromMessages,
  ensureConfigReadyForRequest,
  getPromptSuggestionFeatureConfig,
  isPromptSuggestionPolicyCurrent,
  subscribePromptSuggestionFeatureGate,
  executeUserInput,
  type ProcessInputResult,
  type PlanStateChangedPayload,
  type QueuedCommand,
  runWithWorkspaceTransition,
  isVisionSupportedModel,
  IMAGE_EXTENSIONS,
  parseAtMentionedPaths,
  type PermissionMode,
  executeConversationRewind,
  isHumanTaskInputMessage,
  isTaskTriggeringPrompt,
  planHistoricalConversationRewind,
  TranscriptRepository,
  type ConversationRewindPlan,
  PROMPT_SECTION_ID,
} from '@qwen-code/core';
import { applyResumeWorktreeState } from '../../utils/applyResumeWorktreeState.js';
import type { PartListUnion } from '@google/genai';
import {
  appEvents,
  AppEvent,
  TransientMessageType,
} from '../../utils/events.js';
import type { LoadedSettings } from '../../config/settings.js';
import {
  bindSessionUsagePersistence,
  INTERACTIVE_USAGE_REQUEST_SETTLE_TIMEOUT_MS,
  type SessionUsagePersistenceDisposer,
} from './sessionUsagePersistence.js';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import { MessageType, StreamingState } from '../types.js';
import type {
  HistoryItemCompression,
  HistoryItemWithoutId,
  ModelQueueProps,
  SlashCommandProcessorResult,
} from '../types.js';
import {
  buildStopHookSummaryHistoryItem,
  type StopHookSummaryProps,
} from '../components/messages/StopHookSummaryMessage.js';
import { buildTaskNotificationHistoryItem } from '../components/messages/TaskNotificationMessage.js';
import { buildTeammateMessageHistoryItem } from '../components/messages/TeammateMessage.js';
import {
  buildPeerMessageHistoryItem,
  type PeerOriginLike,
} from '../components/messages/PeerMessage.js';
import {
  buildHookAttachmentHistoryItem,
  isStopHookEvent,
} from '../components/messages/HookAttachmentMessage.js';
import {
  ExternalImportApprovalChoice,
  type ExternalImportApprovalResult,
} from '../components/ExternalImportApprovalDialog.js';
import { approveExternalImportsForProject } from '../../config/externalImportApproval.js';
import {
  EMPTY_EXTERNAL_IMPORT_STATE,
  type BashCommandOutcome,
  type ExternalImportApprovalState,
  type LocalTuiSessionOrchestratorResult,
  type ManualCompressResult,
  type ReplaceMessagesOptions,
  type LocalRewindOptions,
  type RuntimeProjectionController,
  type SubmitQueryOptions,
  type SubmitUserInputOptions,
} from './localSession.shared.js';

// 【補足】TUI セッションの「実行時の場所」に関する状態一式。セッション再開（resume）や
// worktree 切り替えで、対象ディレクトリ・作業ディレクトリ・ワークスペース一覧などを
// まとめて切り替える／失敗時に元へ戻す（ロールバック）ために使う。
// onWarning を渡すと、ワークスペース設定や chdir の失敗を例外にせず警告として報告する。
interface TuiSessionRuntimeState {
  targetDir: string;
  workingDir: string;
  shellOriginalCwd: string;
  workspaceDirectories: readonly string[];
  worktreeSettings: import('@qwen-code/core').WorktreeSettings | undefined;
  processCwd?: string;
  clearPromptAssemblerCache?: boolean;
  onWarning?: (stage: 'chdir' | 'workspace', error: unknown) => void;
}

// 【補足】TuiSessionRuntimeState を Config とプロセス全体に反映する関数。
// 手順: 1) worktree 設定 → 2) targetDir/workingDir → 3) core のグローバル cwd →
// 4) ワークスペースのディレクトリ一覧 → 5) 必要なら process.chdir() →
// 6) ワークスペース依存サービス（ファイル検索等）の再構築 → 7) フックのファイル監視先の更新。
// rebuildTranscriptWriter() 内の再開処理と、その失敗時のロールバックの両方から呼ばれる。
function applyTuiSessionRuntimeState(
  config: Config,
  state: TuiSessionRuntimeState,
): void {
  config.setWorktreeSettings(state.worktreeSettings);
  config.setTargetDir(state.targetDir);
  config.setWorkingDir(state.workingDir);
  setCwd(state.workingDir);
  setOriginalCwd(state.shellOriginalCwd);
  try {
    config.getWorkspaceContext().setDirectories(state.workspaceDirectories);
  } catch (error) {
    if (state.onWarning) state.onWarning('workspace', error);
    else throw error;
  }
  if (state.processCwd && process.cwd() !== state.processCwd) {
    try {
      process.chdir(state.processCwd);
    } catch (error) {
      if (state.onWarning) state.onWarning('chdir', error);
      else throw error;
    }
  }
  config.refreshRuntimeWorkspaceServices();
  // 静默投影与失败回滚都要重绑监听；CwdChanged 只在恢复成功后发送。
  // 【翻訳（原文は中国語）】サイレントな状態反映（projection）でも、失敗時のロールバックでも監視対象を
  // 張り直す必要がある。CwdChanged イベントは再開に成功した後でだけ送る。
  config.getHookSystem()?.updateFileWatcherCwd(state.workingDir);
  if (state.clearPromptAssemblerCache) clearSessionPromptCaches(config);
}
import { formatSupplementarySystemContent } from './useRuntimeProjection.js';
import {
  LocalTuiSessionAdapter,
  type LocalTuiSessionSource,
} from '../session/localTuiSessionAdapter.js';
import { useModel } from '../contexts/ConfigContext.js';
import { useCliApplication } from '../contexts/CliApplicationContext.js';
import type { PermissionQueueStore } from '../permissions/permissionQueueStore.js';
import type { SessionResumeData } from '@qwen-code/core';
import {
  formatBashInput,
  formatBashOutput,
  formatCommandOutput,
  formatRawCommandInput,
} from '../utils/commandFormat.js';
import { modelQueueFromStatusEvent } from '../utils/modelQueueProgress.js';
import type { AppFocusStateMachine } from '../state/AppFocusStateMachine.js';
import { extractText } from '../../session/messageInput.js';
import {
  commitAiTitleCadenceForTurn,
  planAiTitleCadenceForTurn,
  type AiTitleCheckOptions,
} from './aiTitleTrigger.js';
import {
  recordTranscriptRuntimeConfig,
  registerTranscriptRuntimeConfigRecorder,
} from '../../utils/runtimeConfigTranscript.js';
import { buildTuiPromptSuggestionSystemPrompt } from '../utils/tuiPromptSuggestion.js';
import { getAppPlugins } from '../../app-plugins/registry.js';
import { getTranscriptGitBranch } from '../../utils/transcriptMetadata.js';
import { RootToolRegistry } from '../../session/rootToolRegistry.js';
import { PRESENT_FILES_TOOL_NAME } from '../../session/artifacts/artifactProtocol.js';

// 【補足】トランスクリプト（会話記録ファイル、JSONL）にまだ書き込めていないメッセージ。
// Writer が未作成・別セッションの Writer しかない・書き込み失敗、のいずれかで保留され、
// 後で flushPendingTranscriptRecordsWithWriter() により正しいセッションの Writer へ書き出される。
interface PendingTranscriptRecord {
  sessionId: string;
  message: Message;
  reason: 'no_writer' | 'session_mismatch' | 'write_failed';
}

type ScheduleAiTitleCheckOptions = AiTitleCheckOptions & {
  businessInfo?: Readonly<BusinessInfo>;
  /** Generate a useful title while the first model turn is still running. */
  // 最初のモデルのターンが続いているうちに、内容の分かるタイトルを生成する。
  description?: string;
  /**
   * Let an early title request finish before checking the completed turn.
   * The completed-turn check is skipped when the early request wrote a title.
   */
  // ターン完了時の確認は、先に始めたタイトル生成が終わるまで待つ。
  // すでにタイトルを書き込んでいれば確認を省く。
  waitForInFlight?: boolean;
};

// 【補足】バックグラウンドで実行中の「AI によるセッションタイトル生成」1 件分の状態。
// controller で中断でき、didWriteTitle で実際にタイトルを書いたかを後から確認する。
interface AiTitleGeneration {
  controller: AbortController;
  didWriteTitle: boolean;
  promise: Promise<void>;
  sessionId: string;
}

// 【補足】ターン完了後に「次に入力しそうなプロンプト候補」を生成する処理 1 件分の状態。
interface PromptSuggestionGeneration {
  controller: AbortController;
  promise: Promise<void>;
  sessionId: string;
}

// 【補足】セッションのトークン使用量を保存済みファイルから読み戻す（hydration）処理の完了を待つための「関門」。
// Java の CountDownLatch(1) に近い。resolve() で開き、以後 promise を待つ側は即座に進める。
// タイトル生成やプロンプト候補生成は、使用量の復元が終わる前に記録を始めないようこれを待つ。
interface SessionUsageHydrationGate {
  promise: Promise<void>;
  resolve: () => void;
  sessionId: string;
  settled: boolean;
}

// 【補足】セッション切り替え時に、裏で動いているモデルリクエスト（タイトル生成など）の完了を待つ上限（30 秒）。
const BACKGROUND_MODEL_REQUEST_SETTLE_TIMEOUT_MS = 30_000;

// 【補足】外から resolve できる Promise を作る定番パターン（deferred）。resolve を複数回呼んでも安全。
function createSessionUsageHydrationGate(
  sessionId: string,
): SessionUsageHydrationGate {
  let resolvePromise: (() => void) | undefined;
  const gate: SessionUsageHydrationGate = {
    promise: new Promise<void>((resolve) => {
      resolvePromise = resolve;
    }),
    resolve: () => {
      gate.settled = true;
      resolvePromise?.();
      resolvePromise = undefined;
    },
    sessionId,
    settled: false,
  };
  return gate;
}

// 【補足】渡された Promise 群がすべて決着（成功・失敗問わず）するまで待つ。ただし上限時間を過ぎたら
// 打ち切って false を返す。true=全件完了、false=タイムアウト。
// 1 回だけ resolve するよう settled フラグで二重呼び出しを防いでいる。
function waitForBackgroundModelRequests(
  requests: ReadonlyArray<Promise<void>>,
): Promise<boolean> {
  if (requests.length === 0) {
    return Promise.resolve(true);
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (completed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(completed);
    };

    void Promise.allSettled(requests).then(() => finish(true));
    const timer = setTimeout(
      () => finish(false),
      BACKGROUND_MODEL_REQUEST_SETTLE_TIMEOUT_MS,
    );
  });
}

// 【補足】スラッシュコマンド処理の結果型。`|` はユニオン型（いずれかの型）で、false は「コマンドとして扱わなかった」を表す。
type LocalSlashCommandResult =
  | SlashCommandProcessorResult
  | ProcessInputResult
  | false;

// 【補足】awaitSessionStartHooks が渡されなかったときの既定値（何もせず即完了）。
const NOOP_AWAIT_SESSION_START_HOOKS = (_signal?: AbortSignal): Promise<void> =>
  Promise.resolve();

// 【補足】モデルの待ち行列（レート制限等によるキュー待ち）表示が「準備完了」になってから消すまでの猶予（ミリ秒）。
// MAX_TUI_PROMPT_SUGGESTIONS は TUI に出すプロンプト候補の最大件数。
const READY_MODEL_QUEUE_CLEAR_DELAY_MS = 1200;
const MAX_TUI_PROMPT_SUGGESTIONS = 1;

// 【補足】モデルが返したプロンプト候補テキストを行ごとに分割し、空行と重複を除いて最大件数に切り詰める。
function splitPromptSuggestionLines(suggestion: string): string[] {
  const seen = new Set<string>();
  return suggestion
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => {
      if (!line || seen.has(line)) {
        return false;
      }
      seen.add(line);
      return true;
    })
    .slice(0, MAX_TUI_PROMPT_SUGGESTIONS);
}

// 【補足】useLocalTuiSessionOrchestrator() の引数。呼び出し元 AppContainer.tsx が、
// 履歴表示への追加関数（addItem）、各種コールバック（on〜）、スラッシュコマンド/シェルコマンドの実行関数、
// システムプロンプトの上書き、再開時の初期会話履歴などを渡す。`?` 付きのプロパティは省略可能。
interface UseLocalTuiSessionOrchestratorOptions {
  changeModel?: LocalTuiSessionSource['changeModel'];
  config: Config;
  settings: LoadedSettings;
  addItem: UseHistoryManagerReturn['addItem'];
  getDisplayPendingHistory?: () => readonly HistoryItemWithoutId[];
  setSystemPrompt?: (prompt: string) => void;
  setAppendSystemPrompt?: (prompt: string) => void;
  displayHistory?: UseHistoryManagerReturn['history'];
  permissionQueue?: PermissionQueueStore | null;
  isReadyForSessionInput?: () => boolean;
  restoreSession?: (data: SessionResumeData) => Promise<boolean>;
  getPreferredEditor: () => EditorType | undefined;
  onCancelSubmit: (shouldRestorePrompt?: boolean) => void;
  focusMachine: AppFocusStateMachine | null;
  onCoreEvent?: (event: QueryEvent) => void;
  onTurnComplete?: () => void;
  onPromptSuggestions?: (
    suggestions: readonly string[],
    promptId: string,
  ) => void;
  onLocalUserMessage?: (message: {
    text: string;
    contentBlocks?: readonly ModelInputContentBlock[];
    uuid: string;
  }) => void;
  onProvisionalSessionTitle?: (submittedPrompt: string) => void;
  onLocalSessionTitle?: (title: string) => void;
  onLocalAiTitle?: (title: string, origin: AiTitleOrigin) => void;
  /** Shows startup-readiness progress outside the resumable conversation feed. */
  // 起動準備の進捗は、再開できる会話の履歴とは別に表示する。
  /**
   * Set to true once the first-turn readiness wait outlasts a short grace
   * period, and back to false when the wait ends.
   */
  // 最初のターンの準備待ちが短い猶予時間を超えたら true にし、待機が終わったら false に戻す。
  onStartupWaitingChange?: (waiting: boolean) => void;
  onSlashCommand?: (
    input: string,
    pastedContents?: Record<number, PastedContent>,
  ) => Promise<LocalSlashCommandResult>;
  isSlashCommandInput?: (input: string) => boolean;
  onBridgeSlashCommand?: (
    input: string,
  ) =>
    | Promise<{ allow: true } | { allow: false; message: string } | null>
    | { allow: true }
    | { allow: false; message: string }
    | null;
  onBashCommand?: (
    input: string,
    signal: AbortSignal,
  ) => Promise<BashCommandOutcome | false>;
  systemPromptOverride?: string | null;
  appendSystemPrompt?: string | null;
  initialConversationHistory?: Message[];
  initialSessionTitle?: string;
  // 【翻訳（原文は中国語）】起動時の再開（Resume）では、再開入口が選択された正確なパスで Writer を作る。
  // それより先に既定の保存場所（bucket）へ書き込んではならない。
  /** 初始 Resume 由恢复入口按选中的精确路径创建 Writer，禁止先写默认 bucket。 */
  deferInitialTranscriptWriter?: boolean;
  version: string;
  gitBranch?: string;
  runtimeProjectionRef: MutableRefObject<RuntimeProjectionController>;
  /** Awaited inside submitQuery to gate the first model request on startup readiness. */
  // submitQuery の中で待ち、起動準備ができてから最初のモデルリクエストを送る。
  awaitSessionStartHooks?: (signal?: AbortSignal) => Promise<void>;
}

// 【補足】クエリイベントがサブエージェント（子）由来かを判定する。parent_tool_use_id が
// 空でない文字列なら、Agent ツールなどの内側で発生したイベント。メイン会話の扱いと区別するために使う。
export function isChildScopedQueryEvent(event: QueryEvent): boolean {
  return (
    'parent_tool_use_id' in event &&
    typeof event.parent_tool_use_id === 'string' &&
    event.parent_tool_use_id.length > 0
  );
}

/**
 * Creates a runtime-message duplicate detector backed by an incrementally
 * maintained UUID set. Appends are indexed once; replacing the message array
 * after resume, rewind, or compaction rebuilds the set from the new history.
 */
// メッセージの UUID を逐次記録する集合を使い、ランタイムでの重複を判定する。
// 追加した項目は1回だけ登録する。
// 再開、巻き戻し、圧縮でメッセージ配列を置き換えたときは、新しい履歴から集合を作り直す。
export function createRuntimeMessageUuidDeduplicator(
  getMessages: () => readonly Message[],
): (message: { readonly uuid?: string }) => boolean {
  let indexedMessages: readonly Message[] | null = null;
  let indexedLength = 0;
  let messageUuids = new Set<string>();

  return (message): boolean => {
    const messages = getMessages();
    if (messages !== indexedMessages || messages.length < indexedLength) {
      indexedMessages = messages;
      indexedLength = 0;
      messageUuids = new Set<string>();
    }
    for (let index = indexedLength; index < messages.length; index++) {
      const uuid = messages[index]?.uuid;
      if (uuid !== undefined) messageUuids.add(uuid);
    }
    indexedLength = messages.length;

    const uuid = message.uuid;
    if (uuid === undefined || !messageUuids.has(uuid)) {
      if (uuid !== undefined) messageUuids.add(uuid);
      return false;
    }
    return true;
  };
}

function isModelQueueStatusEvent(event: QueryEvent): event is Extract<
  QueryEvent,
  { type: 'system' }
> & {
  subtype: 'model_queue_status';
} {
  return event.type === 'system' && event.subtype === 'model_queue_status';
}

/**
 * Extract display text from a queued_command attachment prompt.
 * Handles both plain string and ContentBlockParam[] (rich text with images).
 */
// queued_command の添付情報のプロンプトから表示用の文を取り出す。
// 文字列と、画像を含められる ContentBlockParam の配列の両方を扱う。
function extractQueuedCommandText(prompt: unknown): string {
  if (typeof prompt === 'string') return prompt.trim();
  if (Array.isArray(prompt)) {
    return prompt
      .filter(
        (b): b is { type: 'text'; text: string } =>
          b != null &&
          typeof b === 'object' &&
          'type' in b &&
          b.type === 'text' &&
          'text' in b &&
          typeof b.text === 'string',
      )
      .map((b) => b.text)
      .join('')
      .trim();
  }
  return '';
}

interface QueuedCommandDisplayMetadata {
  commandMode?: string;
  origin?: string | ({ kind: string; transport?: string } & PeerOriginLike);
  isMeta?: boolean;
  displaySummary?: string;
  displayColor?: string;
}

function peerOriginOf(
  attachment: unknown,
): ({ kind: string; transport?: string } & PeerOriginLike) | undefined {
  if (typeof attachment !== 'object' || attachment === null) return undefined;
  const origin = (attachment as QueuedCommandDisplayMetadata).origin;
  return typeof origin === 'object' && origin !== null && origin.kind === 'peer'
    ? origin
    : undefined;
}

function isPeerQueuedCommand(attachment: unknown): boolean {
  return peerOriginOf(attachment) !== undefined;
}

/**
 * Whether a peer command came over the cross-session transport.
 *
 * `origin.kind === 'peer'` is not the discriminator: in-process teammate
 * mailbox messages carry it too (`agent-team-main-delivery.ts`), and they render
 * through their own component. Only the UDS transport sets `transport`.
 */
// ピアのコマンドが別セッションから通信経由で届いたかを判別する。
// origin.kind が peer かどうかだけでは、同じプロセスのチームメンバーのメールボックスも該当してしまう。
// 後者には専用の表示があり、transport を設定するのは Unix ドメインソケット経由の場合だけ。
function isCrossSessionQueuedCommand(attachment: unknown): boolean {
  return peerOriginOf(attachment)?.transport === 'uds';
}

function buildQueuedCommandHistoryItem(
  attachment: unknown,
  text: string,
): HistoryItemWithoutId | null {
  const metadata =
    typeof attachment === 'object' && attachment !== null
      ? (attachment as QueuedCommandDisplayMetadata)
      : {};
  if (metadata.commandMode === 'task-notification') {
    return buildTaskNotificationHistoryItem(text);
  }
  if (isCrossSessionQueuedCommand(attachment)) {
    return buildPeerMessageHistoryItem({
      text,
      ...(peerOriginOf(attachment) && { origin: peerOriginOf(attachment) }),
      ...(metadata.displaySummary !== undefined && {
        displaySummary: metadata.displaySummary,
      }),
    });
  }
  if (isPeerQueuedCommand(attachment)) {
    return buildTeammateMessageHistoryItem(
      text,
      metadata.displaySummary,
      metadata.displayColor,
    );
  }
  if (metadata.isMeta) return null;
  return { type: MessageType.USER, text };
}

function isSameModelQueueState(
  previous: ModelQueueProps | undefined,
  next: ModelQueueProps,
): boolean {
  if (previous === undefined) return false;
  // 【補足】ModelQueueProps の全プロパティが同じかを浅く比較する。同じなら state 更新（再描画）を省く。
  const keys = Object.keys(next) as Array<keyof ModelQueueProps>;
  return keys.every((k) => previous[k] === next[k]);
}

// 【補足】model_queue_status イベントを受け、キュー表示用の状態を更新する。
// ref（描画を伴わない最新値）は常に更新し、内容が変わったときだけ React state を更新して再描画させる。
function updateActiveModelQueue(
  event: Extract<QueryEvent, { type: 'system' }> & {
    subtype: 'model_queue_status';
  },
  currentQueueRef: MutableRefObject<ModelQueueProps | undefined>,
  setActiveModelQueue: (modelQueue: ModelQueueProps | null) => void,
): { modelQueue: ModelQueueProps; didUpdate: boolean } {
  const previousQueue = currentQueueRef.current;
  const modelQueue = modelQueueFromStatusEvent(event, previousQueue);
  currentQueueRef.current = modelQueue;

  if (isSameModelQueueState(previousQueue, modelQueue)) {
    return { modelQueue, didUpdate: false };
  }

  setActiveModelQueue(modelQueue);

  return { modelQueue, didUpdate: true };
}

/**
 * Build only when the request is ready to consume the resolver. In particular,
 * base config readiness does not imply authenticated remote policy readiness.
 * Local slash commands may never consume it at all. The registry guard is
 * still needed for inputs that bypass the normal first-turn readiness path.
 */
// リクエストで解決処理を使う準備ができてから構築する。
// 基本設定の初期化後でも、認証を伴うリモートポリシーはまだ読み込み中のことがあり、ローカルのスラッシュコマンドでは最後まで不要なこともある。
// 通常の初回ターンの準備経路を通らない入力もあるため、レジストリの確認は残す。
export function createTurnPromptResolverAfterRegistryReady(
  config: Config,
  createResolver: () => Promise<TurnPromptResolver>,
): (signal?: AbortSignal) => Promise<TurnPromptResolver> {
  let resolverPromise: Promise<TurnPromptResolver> | undefined;
  return async (signal?: AbortSignal): Promise<TurnPromptResolver> => {
    if (!resolverPromise) {
      if (!config.isInitialized()) {
        await config.waitForStartupGate('base', { signal });
      }
      resolverPromise = createResolver();
    }
    return resolverPromise;
  };
}

/**
 * Convert a hook attachment to a history item and append it via the provided
 * addItem callback. No-op when the attachment maps to nothing renderable
 * (e.g. silenced Stop continuation).
 */
// フックの添付情報を履歴項目に変換し、受け取った addItem で追加する。
// 表示を抑えた Stop の継続など描画する項目がない場合は何もしない。
function renderHookAttachmentToHistory(
  attachment: HookAttachment,
  addItem: (item: HistoryItemWithoutId) => void,
): void {
  const historyItem = buildHookAttachmentHistoryItem(attachment);
  if (historyItem) {
    historyItem.toolCallId = attachment.toolUseID;
    historyItem.isAncillary = true;
    addItem(historyItem);
  }
}

/**
 * Restore raw attachment data and select the precise hook attachment union.
 */
// 元の添付データを復元し、共用体のうち該当するフック添付情報の型に絞る。
function getHookAttachment(value: unknown): HookAttachment | undefined {
  const attachment = restoreAttachment(value);
  switch (attachment?.type) {
    case 'hook_blocking_error':
    case 'hook_non_blocking_error':
    case 'hook_error_during_execution':
    case 'hook_success':
    case 'hook_cancelled':
    case 'hook_stopped_continuation':
    case 'hook_system_message':
    case 'hook_permission_decision':
      return attachment;
    default:
      return undefined;
  }
}

// 【補足】トランスクリプトの書き込み失敗を表す専用エラー。ユーザー向けに、保存先パスと
// エラーコード（EACCES・ENOSPC など）、対処方法（権限・空き容量の確認）を含むメッセージを作る。
// formatTuiApiError() では、このエラーは API エラーとして整形せずメッセージをそのまま表示する。
class TranscriptWriteError extends Error {
  constructor(
    readonly transcriptPath: string,
    cause: unknown,
  ) {
    super(describeTranscriptWriteError(transcriptPath, cause), { cause });
    this.name = 'TranscriptWriteError';
  }
}

function describeTranscriptWriteError(
  transcriptPath: string,
  error: unknown,
): string {
  const code =
    typeof (error as { code?: unknown } | null)?.code === 'string'
      ? (error as { code: string }).code
      : undefined;
  return (
    `Failed to save the session transcript at ${transcriptPath}` +
    (code ? ` (${code})` : '') +
    '. Check the file and directory permissions or available disk space, then retry.'
  );
}

// 【補足】セッションのトランスクリプトファイルのパスを求める。現在の Writer が同じセッションならそのパス、
// そうでなければプロジェクトルートとセッション ID から既定パスを計算する。
function transcriptPathForSession(
  writer: TranscriptWriterHandle | null,
  config: Config,
  sessionId: string,
): string {
  return writer?.getSessionId() === sessionId
    ? writer.getSessionFilePath()
    : getSessionTranscriptPath(
        config.getSessionArtifactProjectRoot(),
        sessionId,
      );
}

// 【補足】モデル API 等のエラーを TUI 表示用の文字列に変換する。
// 1. トランスクリプト書き込みエラー → そのまま
// 2. 推論エラーでもエラーコード付きでもない → 汎用の API エラー整形
// 3. それ以外 → プロバイダー別の表示方法（presentation）でエラーコードと説明を組み立てる
//    （推論エラーは Qoder プロバイダー以外ではエラーコードを出さない）
function formatTuiApiError(error: unknown, providerSource?: string): string {
  if (error instanceof TranscriptWriteError) {
    return error.message;
  }
  const inferenceError = findModelInferenceError(error);
  if (!inferenceError && getResultErrorCode(error) === undefined)
    return parseAndFormatApiErrorMessage(error);
  const presentation = resolveErrorPresentation(error, providerSource);
  return formatApiErrorDisplayMessage(
    inferenceError && providerSource !== QODER_PROVIDER_ID
      ? undefined
      : presentation.displayErrorCode,
    presentation.fallbackMessage,
  );
}

// 【補足】`!` で始まるシェルコマンド（Bash モード）の実行結果を、会話に入れるメッセージ群に変換する。
// 入力と出力をメタメッセージ（isMeta: UI には通常表示しない内部メッセージ）として作る。
// respondToBashCommands 設定が有効かつ正常終了なら shouldQuery=true でモデルに応答させる。
// そうでなければ「これはユーザーが手動で実行した結果で、応答不要」という注意書き（caveat）を先頭に付け、
// モデルへの問い合わせは行わない。
export function buildBashCommandProcessResult(
  outcome: BashCommandOutcome,
  respondToBashCommands = false,
): ProcessInputResult {
  const messages = [
    createUserMessage(formatBashInput(outcome.command), {
      isMeta: true,
    }),
    createUserMessage(
      formatBashOutput(outcome.modelOutput.stdout, outcome.modelOutput.stderr),
      {
        isMeta: true,
      },
    ),
  ];

  if (respondToBashCommands && outcome.kind === 'completed') {
    return { messages, shouldQuery: true };
  }

  return {
    messages: [createSyntheticUserCaveatMessage(), ...messages],
    shouldQuery: false,
  };
}

// 【補足】ローカル TUI セッションの「司令塔」となるカスタムフック（このファイルの本体）。
// 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx。
// 主な責務:
//   - 会話メッセージ（messagesRef）の保持と、トランスクリプト（JSONL）への永続化
//   - ユーザー入力の受け付け（submitUserInput）→ スラッシュ/シェルコマンド判定 → core の query() で
//     LLM 呼び出し・ツール実行のループを回し、ストリーミングイベントを UI に中継する
//   - 中断（Esc / AbortController）、自動圧縮（compaction）、巻き戻し（rewind）、セッション再開（resume）
//   - AI タイトル生成・プロンプト候補生成などのバックグラウンド処理
// 戻り値は LocalTuiSessionOrchestratorResult（localSession.shared.ts で定義）。
// 【補足】React の ref（useRef）は「再描画を起こさない可変の箱」。非同期処理から常に最新値を読むため多用している。
export function useLocalTuiSessionOrchestrator(
  options: UseLocalTuiSessionOrchestratorOptions,
): LocalTuiSessionOrchestratorResult {
  const {
    config,
    settings,
    addItem,
    getPreferredEditor,
    onCancelSubmit,
    focusMachine,
    onCoreEvent: forwardCoreEvent,
    onTurnComplete: forwardTurnComplete,
    onPromptSuggestions,
    onLocalUserMessage: forwardLocalUserMessage,
    onProvisionalSessionTitle,
    onLocalSessionTitle: forwardLocalSessionTitle,
    onLocalAiTitle: forwardLocalAiTitle,
    onStartupWaitingChange,
    onSlashCommand,
    isSlashCommandInput: classifySlashCommandInput,
    onBridgeSlashCommand,
    onBashCommand,
    systemPromptOverride,
    appendSystemPrompt,
    initialConversationHistory,
    initialSessionTitle,
    version,
    runtimeProjectionRef,
    awaitSessionStartHooks = NOOP_AWAIT_SESSION_START_HOOKS,
  } = options;
  const model = useModel(config);
  const application = useCliApplication();
  const sessionSourceRef = useRef<LocalTuiSessionSource | null>(null);
  // 【補足】config ごとに 1 つの「セッション所有者」オブジェクトを作り、LocalTuiSessionAdapter を遅延生成して保持する。
  // アダプターは外部（ACP / IDE 連携等）にこのローカルセッションを公開する窓口。`??=` は「未設定なら代入」。
  const sessionOwner = useMemo<{
    config: Config;
    adapter?: LocalTuiSessionAdapter;
  }>(() => ({ config }), [config]);
  const getSession = useCallback(
    () =>
      (sessionOwner.adapter ??= new LocalTuiSessionAdapter(
        sessionOwner.config,
        () => sessionSourceRef.current,
      )),
    [sessionOwner],
  );
  // 【補足】以下の on〜 ラッパー群は、まずアダプター（外部公開用）へ通知し、その後で AppContainer から
  // 渡されたコールバックへ転送する。両者に同じイベントを届けるための中継。
  const onCoreEvent = useCallback(
    (event: QueryEvent) => {
      sessionOwner.adapter?.handleQueryEvent(event);
      forwardCoreEvent?.(event);
    },
    [sessionOwner, forwardCoreEvent],
  );
  const onTurnComplete = useCallback(() => {
    sessionOwner.adapter?.handleTurnComplete();
    forwardTurnComplete?.();
  }, [sessionOwner, forwardTurnComplete]);
  const onLocalUserMessage = useCallback(
    (message: Parameters<NonNullable<typeof forwardLocalUserMessage>>[0]) => {
      sessionOwner.adapter?.handleLocalUserMessage(message);
      forwardLocalUserMessage?.(message);
    },
    [sessionOwner, forwardLocalUserMessage],
  );
  const onLocalSessionTitle = useCallback(
    (title: string) => {
      sessionOwner.adapter?.sync({ title });
      forwardLocalSessionTitle?.(title);
    },
    [sessionOwner, forwardLocalSessionTitle],
  );
  const onLocalAiTitle = useCallback(
    (title: string, origin: AiTitleOrigin) => {
      sessionOwner.adapter?.sync({ title, origin });
      forwardLocalAiTitle?.(title, origin);
    },
    [sessionOwner, forwardLocalAiTitle],
  );
  // 【補足】入力がスラッシュコマンドかの判定。AppContainer から判定関数が渡されていればそれを優先し、
  // 無ければ「/ で始まり、コマンド風の文字列か」で判定する。
  const isSlashCommandInput = useCallback(
    (input: string): boolean =>
      classifySlashCommandInput?.(input) ??
      (input.trim().startsWith('/') && isCommandStyleUserPromptText(input)),
    [classifySlashCommandInput],
  );
  const isCommandStyleInput = useCallback(
    (input: string): boolean =>
      classifySlashCommandInput
        ? input.trim().startsWith('?') || isSlashCommandInput(input)
        : isCommandStyleUserPromptText(input),
    [classifySlashCommandInput, isSlashCommandInput],
  );
  const respondToBashCommands =
    options.settings.merged.respondToBashCommands ?? false;
  // 【補足】1 回の送信で許すエージェントループの最大ターン数。'unlimited' なら上限なし（undefined）。
  const configuredMaxTurns = settings.merged.ui?.maxTurns;
  const maxTurns =
    configuredMaxTurns === 'unlimited'
      ? undefined
      : (configuredMaxTurns ?? DEFAULT_MAX_TURNS);

  // 【補足】ここから下は、このセッションの可変状態を保持する ref 群。
  // messagesRef: モデルに送る会話履歴の正本（UI の表示履歴とは別）。
  // transcriptWriterRef: 会話記録ファイルへの書き込み担当。sessionStateStoreRef: セッション状態（使用量など）の保存先。
  // pendingTranscriptRecordsRef: まだ書けていない記録のバッファ。
  const messagesRef = useRef<Message[]>(
    initialConversationHistory ? [...initialConversationHistory] : [],
  );
  const runtimeMessageUuidDeduplicatorRef = useRef<ReturnType<
    typeof createRuntimeMessageUuidDeduplicator
  > | null>(null);
  const isDuplicateRuntimeMessage =
    (runtimeMessageUuidDeduplicatorRef.current ??=
      createRuntimeMessageUuidDeduplicator(() => messagesRef.current));
  const hasRunAgentQueryRef = useRef(
    (initialConversationHistory ?? []).some(
      (message) => message.type === 'assistant',
    ),
  );
  const lastPromptBuildResultRef = useRef<PromptBuildResult | undefined>(
    undefined,
  );
  const lastCacheSafeQuerySnapshotRef = useRef<CacheSafeQuerySnapshot | null>(
    null,
  );
  const runtimeSourceSessionIdRef = useRef<string | undefined>(undefined);
  const transcriptWriterRef = useRef<TranscriptWriterHandle | null>(null);
  const sessionStateStoreRef = useRef<SessionStateStore | null>(null);
  const sessionUsagePersistenceDisposerRef = useRef<
    SessionUsagePersistenceDisposer | undefined
  >(undefined);
  const sessionUsageHydrationRef = useRef<SessionUsageHydrationGate | null>(
    null,
  );
  const fileHistoryManagerRef = useRef<FileHistoryManager | null>(null);
  const lastTranscriptParentUuidRef = useRef<string | null>(null);
  const aiTitlePromptCountRef = useRef(0);
  const writerSwitchInFlightRef = useRef<string | null>(null);
  const transcriptRecoveryPromiseRef = useRef<Promise<void> | null>(null);
  const pendingTranscriptRecordsRef = useRef<PendingTranscriptRecord[]>([]);
  const transcriptRecordTailRef = useRef<Promise<void>>(Promise.resolve());
  const attachmentCtxRef = useRef<AttachmentToolUseContext | null>(null);
  const startupStaticMemoryReadStateSeededRef = useRef(false);
  // 【補足】attachmentCtx は「ターン間にモデルへ自動添付するリマインダー等」の状態（既読ファイル、送信済みスキル名、
  // 計画モードの出入りなど）。初回描画時に一度だけ作り、既存の会話履歴から状態を復元する。
  if (attachmentCtxRef.current === null) {
    const attachmentCtx = createAttachmentContext(
      config.getWorkingDir() ?? process.cwd(),
      config.getSessionId(),
      { config },
    );
    restoreAttachmentTranscriptState(attachmentCtx, messagesRef.current);
    attachmentCtxRef.current = attachmentCtx;
  }
  const stopHookAccRef = useRef<StopHookSummaryProps | null>(null);
  const pendingInitialSessionTitleRef = useRef(initialSessionTitle || null);
  const repeatedToolCallAllowedKeysRef = useRef(new Set<string>());
  // One event bus and query state store for every query of this session.
  // このセッションの全クエリが同じイベントバスとクエリ状態ストアを使う。
  const [queryEventRuntime] = useState(
    () => application?.getQueryEventRuntime?.(),
  );
  // 【補足】実行中ターンの AbortController。Esc での中断時に abort() し、LLM 呼び出しやツール実行を止める。
  const abortControllerRef = useRef<AbortController | null>(null);
  // The permission hook bridge was created before this tree rendered, so it
  // cannot see the per-turn controller; publish the current turn's abort into
  // this session's Config slot, which the bridge reads on a deny-with-interrupt.
  // Per-session, so a project rebuild swapping Config never lets the outgoing
  // tree's cleanup disarm the incoming tree's bridge.
  // 権限フックとの橋渡しはこの画面の描画前に作られ、個々のターンのコントローラーは参照できない。
  // 拒否と同時に実行を中止する際に使えるよう、現在のターンの中止処理をセッション固有の Config に設定する。
  // プロジェクトの再構築で Config が切り替わっても、古い画面の後始末で新しい画面の中止処理まで解除されない。
  useEffect(() => {
    config.setTurnInterrupt(() => abortControllerRef.current?.abort());
    return () => config.setTurnInterrupt(undefined);
  }, [config]);
  const isUnmountedRef = useRef(false);
  const waitingForInitialResumeRef = useRef(
    options.deferInitialTranscriptWriter === true,
  );
  const writerRebuildsRef = useRef(new Set<Promise<void>>());
  const disposePromiseRef = useRef<Promise<void> | undefined>(undefined);
  const turnCancelledRef = useRef(false);
  // The submission that currently owns the runtime projection's turn. Esc makes
  // the projection idle right away so a queued message can start the next turn
  // while the interrupted one is still unwinding; only the owner may finish the
  // projection, or that late teardown would mark the next turn idle and admit
  // further submissions as parallel main-thread turns.
  // ランタイム状態の表示上、現在のターンを開始した送信を記録する。
  // Esc で表示をすぐ待機中に戻すと、中止したターンの後始末が終わる前に、キューの次のターンが始まれる。
  // 表示上のターンを完了できるのはその所有者だけにし、古いターンの後始末が新しいターンを待機中に戻してメインの処理を誤って並行実行するのを防ぐ。
  const projectionTurnOwnerRef = useRef<AbortController | null>(null);
  // 【補足】activeQueryIdRef: 送信ごとに増える連番。古いクエリの非同期処理が後から結果を反映しないよう、
  // 自分の ID が最新かどうかを比べるために使う。
  const activeQueryIdRef = useRef(0);
  const aiTitleGenerationRef = useRef<AiTitleGeneration | null>(null);
  const promptSuggestionGenerationRef =
    useRef<PromptSuggestionGeneration | null>(null);
  // 【補足】設定でプロンプト候補が無効化されたら、実行中の候補生成（fork 方式）を中断する。
  const suggestionsEnabled = settings.merged.promptSuggestionEnabled !== false;
  useEffect(() => {
    if (!suggestionsEnabled && getPromptSuggestionFeatureConfig().forkEnabled) {
      promptSuggestionGenerationRef.current?.controller.abort();
    }
  }, [suggestionsEnabled]);
  const backgroundModelRequestsRef = useRef(new Set<Promise<void>>());
  const [activeModelQueue, setActiveModelQueue] =
    useState<ModelQueueProps | null>(null);
  const [externalImportApprovalState, setExternalImportApprovalState] =
    useState<ExternalImportApprovalState>(EMPTY_EXTERNAL_IMPORT_STATE);
  const dismissedExternalImportFingerprintRef = useRef<string | null>(null);

  const getPreferredEditorRef = useRef(getPreferredEditor);
  useEffect(() => {
    getPreferredEditorRef.current = getPreferredEditor;
  }, [getPreferredEditor]);

  // 【補足】このセッション用のツールレジストリ（LLM に公開するツール一覧の管理）。
  const rootToolRegistry = useMemo(
    () => new RootToolRegistry(config, () => config.getToolRegistry(), []),
    [config],
  );

  // Reset attachment delta tracking when skills are hot-reloaded,
  // so the next turn re-sends the updated skill listing.
  // スキルの再読み込み時に添付情報の差分記録を戻し、次のターンで更新済みのスキル一覧を送り直す。
  useEffect(
    () =>
      config.onSkillChange(
        () => {
          attachmentCtxRef.current?.sentSkillNames.clear();
        },
        { replay: false },
      ),
    [config],
  );

  // 【補足】compressionPipeline: コンテキストウィンドウがあふれそうなとき会話を要約・圧縮する処理。
  // promptAssembler: システムプロンプトを組み立ててキャッシュする部品。Config に登録して他所からも使えるようにする。
  // hookCoordinator: ユーザー定義フック（PreToolUse / Stop 等）を実行する調整役。フック未設定なら何もしない Noop 版。
  const compressionPipeline = useMemo(
    () =>
      new CompressionPipeline({
        target: 'main',
        modelProviderManager: config.getModelProviderManager(),
      }),
    [config],
  );
  const promptAssembler = useMemo(
    () =>
      new SystemPromptAssembler({
        sessionId: config.getSessionId(),
      }),
    [config],
  );
  useEffect(() => {
    config.setPromptAssembler(promptAssembler);
  }, [config, promptAssembler]);
  const hookCoordinator = useMemo(
    () =>
      config.getHookSystem()
        ? new DefaultHookCoordinator(config.getHookSystem()!)
        : new NoopHookCoordinator(),
    [config],
  );
  useEffect(() => () => hookCoordinator.dispose(), [hookCoordinator]);

  // 【補足】非同期処理から常に最新のインスタンスを参照できるよう ref にも保持する。
  const compressionPipelineRef = useRef(compressionPipeline);
  const hookCoordinatorRef = useRef(hookCoordinator);
  useEffect(() => {
    compressionPipelineRef.current = compressionPipeline;
    hookCoordinatorRef.current = hookCoordinator;
  }, [compressionPipeline, hookCoordinator]);

  // Register fork context accessors so that fork subagents (auto-memory,
  // compression, Agent tool) can align their API request prefix with the
  // current parent turn for prompt-cache hits. Closures read from refs that
  // are updated each turn in submitUserInput — registration itself is a
  // one-shot. QueryEngine performs the same wiring for non-TUI entrypoints.
  // 自動メモリ、圧縮、Agent ツールなど、分岐したサブエージェントが API リクエスト先頭部を親の現在のターンとそろえ、プロンプトキャッシュを使えるようにする。
  // コンテキストの取得関数は1回だけ登録し、submitUserInput がターンごとに更新する ref から値を読む。
  // TUI 以外の入口でも QueryEngine が同じ設定を行う。
  useEffect(() => {
    config.registerForkContextAccessors({
      getConversationMessages: () => messagesRef.current,
      getPromptBuildResult: () => lastPromptBuildResultRef.current,
      getCacheSafeQuerySnapshot: () => lastCacheSafeQuerySnapshotRef.current,
    });
    // 【補足】Config に「このセッションの実行時機能」を登録する。core 側のツールやコマンド（/rename、worktree 操作など）が
    // UI 層に直接依存せずに、プロンプトキャッシュ破棄・トランスクリプトパス取得・タイトル保存などを呼べるようにするため。
    // アンマウント時は undefined を登録して解除する。
    config.registerSessionRuntimeBinding({
      refreshRuntimeContext: ({ refreshTools, refreshSystemPrompt }) => {
        if (refreshTools || refreshSystemPrompt) {
          promptAssembler.clearCache();
        }
      },
      getTranscriptPath: () =>
        transcriptWriterRef.current?.getSessionFilePath(),
      synchronizeWorktreeRuntimeState: (state) =>
        transcriptWriterRef.current?.synchronizeWorktreeRuntimeState(state),
      recordWorktreeState: async (...args) => {
        if (!transcriptWriterRef.current) {
          throw new Error(
            'Worktree state requires an active transcript writer.',
          );
        }
        await transcriptWriterRef.current.recordWorktreeState(...args);
      },
      stripThoughtsFromConversationHistory: () => {
        messagesRef.current = stripThoughtSignaturesFromMessages(
          messagesRef.current,
        );
      },
      persistSessionTitle: async (title: string) => {
        config.topicState.setTopic(title, undefined);
        const writer = transcriptWriterRef.current;
        if (writer) {
          await writer.recordCustomTitle(title);
        }
        try {
          onLocalSessionTitleRef.current?.(title);
        } catch {
          // Input event subscribers must not break local execution
          // 入力イベントの購読者でエラーが起きても、ローカル実行を止めない。
        }
      },
    });
    return () => {
      config.registerForkContextAccessors(undefined);
      config.registerSessionRuntimeBinding(undefined);
    };
  }, [config, promptAssembler]);

  // 【補足】props で渡されたコールバックを ref に写す。useCallback の依存配列に入れずに最新版を呼べるため、
  // 長寿命の非同期処理（ターン実行中のストリーミング等）が古いクロージャを使い続ける問題を防げる。
  const addItemRef = useRef(addItem);
  const currentModelQueueRef = useRef<ModelQueueProps | undefined>(undefined);
  const readyModelQueueClearTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const onCoreEventRef = useRef(onCoreEvent);
  const onTurnCompleteRef = useRef(onTurnComplete);
  const onPromptSuggestionsRef = useRef(onPromptSuggestions);
  const onLocalUserMessageRef = useRef(onLocalUserMessage);
  const onProvisionalSessionTitleRef = useRef(onProvisionalSessionTitle);
  const onLocalSessionTitleRef = useRef(onLocalSessionTitle);
  const onLocalAiTitleRef = useRef(onLocalAiTitle);
  useEffect(() => {
    addItemRef.current = addItem;
    onCoreEventRef.current = onCoreEvent;
    onTurnCompleteRef.current = onTurnComplete;
    onPromptSuggestionsRef.current = onPromptSuggestions;
    onLocalUserMessageRef.current = onLocalUserMessage;
    onProvisionalSessionTitleRef.current = onProvisionalSessionTitle;
    onLocalSessionTitleRef.current = onLocalSessionTitle;
    onLocalAiTitleRef.current = onLocalAiTitle;
  }, [
    addItem,
    onCoreEvent,
    onTurnComplete,
    onPromptSuggestions,
    onLocalUserMessage,
    onProvisionalSessionTitle,
    onLocalSessionTitle,
    onLocalAiTitle,
  ]);

  // 【補足】新しいセッションの使用量復元を開始する。前の関門は解放（resolve）してから新しい関門に差し替える。
  const beginSessionUsageHydration = useCallback((sessionId: string) => {
    const currentGate = sessionUsageHydrationRef.current;
    currentGate?.resolve();
    const nextGate = createSessionUsageHydrationGate(sessionId);
    sessionUsageHydrationRef.current = nextGate;
    return nextGate;
  }, []);

  // 【補足】指定セッションの使用量復元がまだ終わっていなければ、その完了を待つ Promise を返す（終わっていれば undefined）。
  const getPendingSessionUsageHydration = useCallback((sessionId: string) => {
    const gate = sessionUsageHydrationRef.current;
    if (!gate || gate.sessionId !== sessionId || gate.settled) {
      return undefined;
    }
    return gate.promise;
  }, []);

  // 【補足】ターン完了後に「次のプロンプト候補」をバックグラウンドで生成する。
  // 手順:
  //   1. 設定で無効なら何もしない。会話履歴のスナップショットを取る
  //   2. 使用量復元を待ち、その間に中断・アンマウント・別クエリ開始・セッション切り替えがあれば中止
  //   3. 実行中の古い候補生成を中断し、ターンの signal と連動する新しい AbortController を作る
  //   4. tryGeneratePromptSuggestion() でモデルに候補を作らせる（legacy モードではアプリプラグインの指示を含むシステムプロンプトを使う）
  //   5. 生成中に会話が進んだ・設定が変わった等で結果が古くなっていたら捨て、そうでなければ UI に通知
  //   6. 最後に使用量を保存し、バックグラウンド要求の集合から外す
  // `void (async () => {...})()` は「即時実行する非同期関数を待たずに投げる」書き方。
  const generatePromptSuggestionsForTurn = useCallback(
    (
      queryId: number,
      promptId: string,
      requestSetId: string,
      signal: AbortSignal,
      businessInfo: Readonly<BusinessInfo>,
      terminal: Terminal,
    ) => {
      if (settings.merged.promptSuggestionEnabled === false) {
        return;
      }
      const history = messagesRef.current;
      const messages = [...history];
      const sessionId = config.getSessionId();
      void (async () => {
        const forkSource =
          getPromptSuggestionFeatureConfig().forkEnabled &&
          canGeneratePromptSuggestionFork(terminal)
            ? capturePromptSuggestionForkSource(config, promptId, requestSetId)
            : undefined;
        const pendingHydration = getPendingSessionUsageHydration(sessionId);
        if (pendingHydration) {
          await pendingHydration;
        }
        if (
          signal.aborted ||
          isUnmountedRef.current ||
          activeQueryIdRef.current !== queryId ||
          config.getSessionId() !== sessionId
        ) {
          return;
        }

        promptSuggestionGenerationRef.current?.controller.abort();
        const controller = new AbortController();
        const abortFromTurn = () => controller.abort(signal.reason);
        signal.addEventListener('abort', abortFromTurn, { once: true });
        const store = sessionStateStoreRef.current;
        const generation: PromptSuggestionGeneration = {
          controller,
          promise: Promise.resolve(),
          sessionId,
        };
        generation.promise = (async () => {
          const feature = getPromptSuggestionFeatureConfig();
          if (!feature.enabled) return;
          const unsubscribe = subscribePromptSuggestionFeatureGate((config) => {
            if (!isPromptSuggestionPolicyCurrent(feature, config))
              controller.abort();
          });
          try {
            const suggestion = await tryGeneratePromptSuggestion({
              businessInfo,
              forkSource,
              config,
              messages,
              sessionId,
              promptId,
              signal: controller.signal,
              systemPromptOverride:
                feature.mode === 'legacy'
                  ? buildTuiPromptSuggestionSystemPrompt(
                      getAppPlugins(
                        config.getBuiltinPluginContributions(),
                      )?.getAppPluginPromptSuggestionContributions() ?? [],
                    )
                  : undefined,
            });
            const currentConfig = getPromptSuggestionFeatureConfig();
            if (
              !suggestion ||
              controller.signal.aborted ||
              !isPromptSuggestionPolicyCurrent(feature, currentConfig) ||
              (feature.forkEnabled && !forkSource) ||
              isUnmountedRef.current ||
              activeQueryIdRef.current !== queryId ||
              config.getSessionId() !== sessionId ||
              history !== messagesRef.current ||
              history.length !== messages.length ||
              history.at(-1) !== messages.at(-1) ||
              settings.merged.promptSuggestionEnabled === false
            ) {
              return;
            }

            const lines = splitPromptSuggestionLines(suggestion.suggestion);
            if (lines.length > 0) {
              onPromptSuggestionsRef.current?.(lines, promptId);
            }
          } finally {
            unsubscribe?.();
          }
        })()
          .catch((error) => {
            runLogger.warn(
              '[TUI PromptSuggestion] Failed to generate suggestion',
              { error },
            );
          })
          .finally(async () => {
            signal.removeEventListener('abort', abortFromTurn);
            if (store) {
              await flushSessionUsage(store).catch((error) => {
                runLogger.warn(
                  '[TUI PromptSuggestion] Failed to flush session usage',
                  { error },
                );
              });
            }
            backgroundModelRequestsRef.current.delete(generation.promise);
            if (promptSuggestionGenerationRef.current === generation) {
              promptSuggestionGenerationRef.current = null;
            }
          });
        promptSuggestionGenerationRef.current = generation;
        backgroundModelRequestsRef.current.add(generation.promise);
      })().catch((error) => {
        runLogger.warn('[TUI PromptSuggestion] Failed to schedule suggestion', {
          error,
        });
      });
    },
    [config, getPendingSessionUsageHydration, settings],
  );

  // 【補足】以下 3 つはモデル待ち行列表示の後片付け。準備完了後、少し（1.2 秒）表示を残してから消す。
  const clearReadyModelQueueTimer = useCallback(() => {
    if (readyModelQueueClearTimerRef.current !== null) {
      clearTimeout(readyModelQueueClearTimerRef.current);
      readyModelQueueClearTimerRef.current = null;
    }
  }, []);

  const clearActiveModelQueue = useCallback(() => {
    clearReadyModelQueueTimer();
    currentModelQueueRef.current = undefined;
    setActiveModelQueue(null);
  }, [clearReadyModelQueueTimer]);

  const scheduleReadyModelQueueClear = useCallback(() => {
    clearReadyModelQueueTimer();
    readyModelQueueClearTimerRef.current = setTimeout(() => {
      clearActiveModelQueue();
    }, READY_MODEL_QUEUE_CLEAR_DELAY_MS);
  }, [clearReadyModelQueueTimer, clearActiveModelQueue]);

  // 【補足】AI によるセッションタイトル生成をバックグラウンドで予約する。
  // - waitForInFlight 指定時は、先行して走っている生成（最初のターン中に description から作る早期生成）の完了を待ち、
  //   すでにタイトルを書いていれば何もしない
  // - 自動タイトルが無効、Writer が無い、別セッションの Writer、生成材料（最後の記録 UUID / 説明）が無い場合は中止
  // - 実行中の古い生成を中断してから新しい生成を開始し、書き込めたら UI（onLocalAiTitle）に通知
  // - 生成に失敗したら（書き込まなかったら）タイトル生成用のプロンプト回数カウンタを 0 に戻し、次の機会に再試行させる
  const scheduleAiTitleCheck = useCallback(
    (options: ScheduleAiTitleCheckOptions = {}) => {
      const scheduledSessionId = config.getSessionId();
      void (async () => {
        const pendingHydration =
          getPendingSessionUsageHydration(scheduledSessionId);
        if (pendingHydration) {
          await pendingHydration;
        }
        if (
          isUnmountedRef.current ||
          config.getSessionId() !== scheduledSessionId
        ) {
          return;
        }

        const inFlight = aiTitleGenerationRef.current;
        if (
          options.waitForInFlight &&
          inFlight?.sessionId === scheduledSessionId
        ) {
          await inFlight.promise;
          if (
            inFlight.controller.signal.aborted ||
            inFlight.didWriteTitle ||
            config.getSessionId() !== scheduledSessionId
          ) {
            return;
          }
          // A newer request already owns title generation; do not supersede it
          // with this completed-turn fallback.
          // より新しい要求がすでにタイトルを生成しているため、完了したターンの代替処理で上書きしない。
          if (aiTitleGenerationRef.current) return;
        }

        if (sessionOwner.adapter?.automaticTitleEnabled === false) return;
        const writer = transcriptWriterRef.current;
        if (!writer) return;
        if (writer.getSessionId() !== config.getSessionId()) return;
        const leafUuid = lastTranscriptParentUuidRef.current;
        const description = options.description?.trim();
        if (!leafUuid && !description) return;

        aiTitleGenerationRef.current?.controller.abort();
        const controller = new AbortController();
        const store = sessionStateStoreRef.current;
        const generation: AiTitleGeneration = {
          controller,
          didWriteTitle: false,
          promise: Promise.resolve(),
          sessionId: writer.getSessionId(),
        };
        generation.promise = generateSessionTitleForCurrentSession({
          businessInfo: options.businessInfo,
          config,
          writer,
          ...(description ? { description } : { leafUuidAtSubmit: leafUuid! }),
          signal: controller.signal,
          allowOverwriteAiTitle: options.allowOverwriteAiTitle,
          onTitleWritten: (title: string, origin: AiTitleOrigin) => {
            generation.didWriteTitle = true;
            aiTitlePromptCountRef.current = Math.max(
              1,
              aiTitlePromptCountRef.current,
            );
            try {
              onLocalAiTitleRef.current?.(title, origin);
            } catch {
              // Input event subscribers must not break local execution
              // 入力イベントの購読者でエラーが起きても、ローカル実行を止めない。
            }
          },
        })
          .catch((err: unknown) => {
            runLogger.warn('[AiTitle] background generation failed:', err);
          })
          .finally(() => {
            if (aiTitleGenerationRef.current === generation) {
              if (
                !generation.didWriteTitle &&
                config.getSessionId() === generation.sessionId
              ) {
                aiTitlePromptCountRef.current = 0;
              }
              aiTitleGenerationRef.current = null;
            }
          });
        aiTitleGenerationRef.current = generation;
        const backgroundRequest = generation.promise.finally(async () => {
          if (store) {
            await flushSessionUsage(store).catch((error) => {
              runLogger.warn(
                '[AiTitle] failed to flush background session usage',
                error,
              );
            });
          }
        });
        backgroundModelRequestsRef.current.add(backgroundRequest);
        void backgroundRequest.then(() => {
          backgroundModelRequestsRef.current.delete(backgroundRequest);
        });
      })().catch((err: unknown) => {
        runLogger.warn('[AiTitle] background scheduling failed:', err);
      });
    },
    [config, getPendingSessionUsageHydration, sessionOwner],
  );

  // 【補足】メモリファイル（QWEN.md 等）がプロジェクト外のファイルを @import している場合、ユーザーの承認が必要になる。
  // 未承認の外部インポートがあれば承認ダイアログを開く状態にする。ユーザーが一度閉じた同じ組み合わせ（fingerprint）は再表示しない。
  const refreshExternalImportApproval = useCallback(() => {
    const memoryManager = config.getMemoryContextManager();
    if (!memoryManager) {
      dismissedExternalImportFingerprintRef.current = null;
      setExternalImportApprovalState(EMPTY_EXTERNAL_IMPORT_STATE);
      return;
    }
    const pending = memoryManager.getPendingExternalImports();
    if (pending.length > 0) {
      const fingerprint = getExternalImportFingerprint(pending);
      if (dismissedExternalImportFingerprintRef.current === fingerprint) {
        setExternalImportApprovalState(EMPTY_EXTERNAL_IMPORT_STATE);
        return;
      }
      setExternalImportApprovalState({
        isOpen: true,
        pendingImports: pending,
      });
      return;
    }
    dismissedExternalImportFingerprintRef.current = null;
    setExternalImportApprovalState(EMPTY_EXTERNAL_IMPORT_STATE);
  }, [config]);

  useEffect(() => {
    refreshExternalImportApproval();
  }, [refreshExternalImportApproval]);

  useEffect(() => {
    const handleMemoryChanged = () => {
      // 【翻訳（原文は中国語）】MemoryChanged は memory.auto セクションにしか影響しない。
      // ファイルシステムを読むセクションまで一緒にキャッシュ破棄しないこと。
      // MemoryChanged 只影响 memory.auto，别把读文件系统的 section 一起清掉。
      promptAssembler.clearCache(PROMPT_SECTION_ID.memoryAuto);
      refreshExternalImportApproval();
    };
    coreEvents.on(CoreEvent.MemoryChanged, handleMemoryChanged);
    return () => {
      coreEvents.off(CoreEvent.MemoryChanged, handleMemoryChanged);
    };
  }, [promptAssembler, refreshExternalImportApproval]);

  useEffect(
    () =>
      // 【補足】モデルや権限モードなど実行時設定の変更をトランスクリプトに記録するレコーダーを登録する（戻り値が解除関数）。
      registerTranscriptRuntimeConfigRecorder(
        config,
        () => transcriptWriterRef.current,
      ),
    [config],
  );

  // Keep attachmentCtx in sync with plan enter/exit that happens mid-turn.
  // Plan is reported via PlanStateChanged (driven by PlanStateManager), not
  // PermissionModeChanged, since plan is not a permission mode value.
  // ターンの途中で計画モードに出入りした場合も attachmentCtx に反映する。
  // 計画は権限モードではないため、通知は PermissionModeChanged ではなく PlanStateManager による PlanStateChanged で受ける。
  useEffect(() => {
    const handlePlanStateChanged = ({ active }: PlanStateChangedPayload) => {
      const ctx = attachmentCtxRef.current;
      if (!ctx) return;
      if (active) {
        ctx.planModeJustEntered = true;
        const plansDir = config.storage.getPlansDir();
        const sessionId = config.getSessionId();
        if (plansDir && sessionId) {
          ctx.currentPlanFilePath = config.planStateManager.getPlanFilePath(
            plansDir,
            sessionId,
          );
        }
      } else {
        // Exiting plan mode mid-turn (via exit_plan_mode tool): set the one-shot
        // flag so the next inter-turn injection emits a plan_mode_exit reminder,
        // letting the model know immediately that it can start coding.
        // ターンの途中で exit_plan_mode により計画モードを抜けたら、1回限りのフラグを立てる。
        // 次のターン間の挿入処理で plan_mode_exit の通知を送り、すぐに実装に進めることをモデルに伝える。
        ctx.planModeJustExited = true;
      }
    };
    coreEvents.on(CoreEvent.PlanStateChanged, handlePlanStateChanged);
    return () => {
      coreEvents.off(CoreEvent.PlanStateChanged, handlePlanStateChanged);
    };
  }, [config]);

  // 【補足】起動時に読み込んだ静的メモリファイル（QWEN.md など）を「既読」として attachmentCtx の
  // ファイル読み取り状態に登録する。これにより、同じファイルを再度リマインダーとして添付しない。
  // 1 回登録できたらフラグを立てて以後は何もしない（completeWhenEmpty: 0 件でも完了扱いにする）。
  const seedStartupStaticMemoryReadState = useCallback(
    ({ completeWhenEmpty = false }: { completeWhenEmpty?: boolean } = {}) => {
      if (startupStaticMemoryReadStateSeededRef.current) return;
      const ctx = attachmentCtxRef.current;
      if (!ctx) return;
      const seeded = seedStartupStaticMemoryFileReadState(
        ctx,
        config.getMemoryContextManager(),
      );
      if (seeded > 0 || completeWhenEmpty) {
        startupStaticMemoryReadStateSeededRef.current = true;
      }
    },
    [config],
  );

  // 【補足】ファイル履歴（FileHistoryManager のスナップショット）を指定メッセージ時点まで巻き戻す。
  // 変更・失敗したファイルは「既読キャッシュ」から消し、モデルが古い内容を前提にしないようにする。
  // 例外時はキャッシュを全消去して安全側に倒す。
  const rewindFiles = useCallback(
    async (messageId: string) => {
      const manager = config.getFileHistoryManager();
      const cache = attachmentCtxRef.current?.fileReadState;
      if (!manager) return { filesChanged: [], failedFiles: [] };
      try {
        const result = await manager.rewindDetailed(messageId);
        for (const file of [
          ...result.filesChanged,
          ...result.failedFiles.map((f) => f.path),
        ])
          cache?.delete(nodePath.resolve(config.getTargetDir(), file));
        return result;
      } catch (error) {
        cache?.clear();
        throw error;
      }
    },
    [config],
  );

  // 【補足】セッション ID や作業ディレクトリが変わったとき attachmentCtx を作り直す。
  // 同じセッションの未送信フック出力は新しいコンテキストへ引き継ぐ。
  const rebuildAttachmentContext = useCallback(
    (sessionId: string, cwd: string): AttachmentToolUseContext => {
      const current = attachmentCtxRef.current;
      const next = createAttachmentContext(cwd, sessionId, { config });
      restoreAttachmentTranscriptState(next, messagesRef.current);
      // Hook feedback belongs to the session, even when resume later rebinds
      // its working directory. Re-enqueue outputs after restoring transcript
      // state so SessionStart feedback already present in history is filtered.
      // 再開時に作業ディレクトリが変わっても、フックからの出力はセッションに属する。
      // 会話履歴を復元してから再びキューに入れ、すでに記録済みの SessionStart の出力を除けるようにする。
      if (current?.agentId === sessionId) {
        for (const output of current.pendingHookOutputs.splice(0)) {
          enqueueHookOutput(next, output);
        }
        next.pendingHookAttachments.push(
          ...current.pendingHookAttachments.splice(0),
        );
      }
      attachmentCtxRef.current = next;
      startupStaticMemoryReadStateSeededRef.current = false;
      seedStartupStaticMemoryReadState();
      return next;
    },
    [config, seedStartupStaticMemoryReadState],
  );

  // 【補足】現在の attachmentCtx が同じセッション・同じ cwd なら再利用し、違えば作り直す。
  const ensureAttachmentContext = useCallback(
    (sessionId: string, cwd: string): AttachmentToolUseContext => {
      const current = attachmentCtxRef.current;
      if (current?.agentId === sessionId && current.cwd === cwd) {
        seedStartupStaticMemoryReadState();
        return current;
      }
      return rebuildAttachmentContext(sessionId, cwd);
    },
    [rebuildAttachmentContext, seedStartupStaticMemoryReadState],
  );

  useEffect(() => {
    seedStartupStaticMemoryReadState();
  }, [seedStartupStaticMemoryReadState]);

  useEffect(() => {
    // 【補足】起動処理の 'memory' 段階が完了したら（メモリファイル読み込み後）既読状態を登録する。
    const startupRuntime = config.getStartupRuntime?.();
    return startupRuntime?.onReady('memory', () => {
      seedStartupStaticMemoryReadState({ completeWhenEmpty: true });
    });
  }, [config, seedStartupStaticMemoryReadState]);

  // 【補足】保留中のトランスクリプト記録のうち、指定セッションの分をまとめて Writer に書き出す。
  // 書き出せたら最後のメッセージ UUID（会話ツリーの葉）を記録し、次の記録の親 UUID として使う。
  // 失敗したら取り出した記録を先頭に戻して再試行可能にし、例外を投げ直す。
  const flushPendingTranscriptRecordsWithWriter = useCallback(
    async (sessionId: string, writer: TranscriptWriterHandle) => {
      const recordsForSession = pendingTranscriptRecordsRef.current.filter(
        (record) => record.sessionId === sessionId,
      );
      if (recordsForSession.length === 0) {
        return;
      }

      pendingTranscriptRecordsRef.current =
        pendingTranscriptRecordsRef.current.filter(
          (record) => record.sessionId !== sessionId,
        );

      try {
        const leafUuid = await writer.recordMessages(
          recordsForSession.map((record) => record.message),
        );
        if (
          transcriptWriterRef.current === writer &&
          config.getSessionId() === sessionId
        ) {
          lastTranscriptParentUuidRef.current = leafUuid;
        }
        runLogger.log(
          'transcript.record.recovered_pending',
          `session=${sessionId}`,
          `count=${recordsForSession.length}`,
        );
      } catch (error) {
        pendingTranscriptRecordsRef.current = [
          ...recordsForSession,
          ...pendingTranscriptRecordsRef.current,
        ];
        throw error;
      }
    },
    [config],
  );

  // 【補足】トランスクリプト Writer（会話記録ファイルの書き込み担当）を別セッション用に作り直す、このファイルで最も重要な処理の一つ。
  // 新規セッション開始（/clear 等）、セッション再開（/resume）、巻き戻しなどから呼ばれる。
  // 大まかな流れ:
  //   1. 実行中のタイトル生成・候補生成を中断し、裏のモデルリクエストの完了を待つ（最大 30 秒）
  //   2. 失敗時に戻せるよう、旧 Writer・状態ストア・作業ディレクトリ等をすべて退避する
  //   3. 新しい SessionStateStore を作る。再開時は保存されていた worktree / プロジェクトルートへ実行環境を切り替える
  //   4. 新しい Writer を取得し、既存メッセージの記録・使用量の復元・ファイル履歴の復元などを行う
  //   5. 失敗したら退避しておいた状態へロールバックする
  // runWithWorkspaceTransition() で包むことで、切り替え中に他の処理がワークスペースを触らないようにしている。
  const rebuildTranscriptWriter = useCallback(
    (
      nextSessionId: string,
      existingMessages: readonly Message[] = [],
      options: ReplaceMessagesOptions = {
        restoreExistingSession: existingMessages.length > 0,
      },
    ) => {
      if (isUnmountedRef.current) {
        return Promise.reject(new Error('TUI session is closing.'));
      }
      const rebuild = runWithWorkspaceTransition(config, async () => {
        const usageHydrationGate = beginSessionUsageHydration(nextSessionId);
        waitingForInitialResumeRef.current = false;
        writerSwitchInFlightRef.current = nextSessionId;
        aiTitleGenerationRef.current?.controller.abort();
        promptSuggestionGenerationRef.current?.controller.abort();
        const previousBackgroundModelRequests = [
          ...backgroundModelRequestsRef.current,
        ];
        const previousWriter = transcriptWriterRef.current;
        transcriptWriterRef.current = null;
        let preparedWriter: TranscriptWriterHandle | null = null;
        let preparedTranscriptParentUuid: string | null = null;
        let previousWriterClosed = false;
        const previousSessionStateStore = sessionStateStoreRef.current;
        const previousUsagePersistenceDisposer =
          sessionUsagePersistenceDisposerRef.current;
        const previousFileHistoryManager = fileHistoryManagerRef.current;
        const previousConfigFileHistoryManager = config.getFileHistoryManager();
        const previousTranscriptParentUuid =
          lastTranscriptParentUuidRef.current;
        const previousAiTitlePromptCount = aiTitlePromptCountRef.current;
        const previousHasRunAgentQuery = hasRunAgentQueryRef.current;
        const previousCwd = process.cwd();
        const previousTargetDir = config.getTargetDir();
        const previousWorkingDir = config.getWorkingDir();
        const previousShellOriginalCwd = getOriginalCwd();
        const previousWorktreeSettings = config.getWorktreeSettings();
        const workspaceContext = config.getWorkspaceContext();
        const previousWorkspaceDirectories = [
          ...(workspaceContext?.getDirectories?.() ?? []),
        ];
        const effectiveProjectRoot =
          options.transcriptProjectRoot ??
          config.getSessionArtifactProjectRoot();
        const transcriptPath =
          options.sessionPath ??
          getSessionTranscriptPath(effectiveProjectRoot, nextSessionId);
        runLogger.log(
          '[transcript.debug] rebuild.start',
          `session=${nextSessionId}`,
          `existing_messages=${existingMessages.length}`,
          `restore_existing=${options.restoreExistingSession === true}`,
          `previous_session=${previousWriter?.getSessionId() ?? 'none'}`,
          `previous_state_store=${previousSessionStateStore ? 'present' : 'none'}`,
          `previous_cwd=${previousCwd}`,
          `previous_target_dir=${previousTargetDir}`,
          `previous_workspace_directories=${previousWorkspaceDirectories.join(',') || 'none'}`,
          `effective_project_root=${effectiveProjectRoot}`,
          `path=${transcriptPath}`,
        );
        const disableOwnedSessionStateStore = (
          store: SessionStateStore,
          stage: string,
          error: unknown,
        ) => {
          if (sessionStateStoreRef.current === store) {
            sessionStateStoreRef.current = null;
          }
          runLogger.warn(
            '[session.state] persistence unavailable',
            error,
            `stage=${stage}`,
            `session=${nextSessionId}`,
            `path=${store.getSessionStatePath()}`,
          );
        };
        try {
          const backgroundRequestsSettled =
            await waitForBackgroundModelRequests(
              previousBackgroundModelRequests,
            );
          if (!backgroundRequestsSettled) {
            runLogger.warn(
              '[session.usage] timed out waiting for background model requests',
              `session=${previousWriter?.getSessionId() ?? 'none'}`,
            );
          }

          sessionStateStoreRef.current = new SessionStateStore({
            projectRoot: effectiveProjectRoot,
            sessionId: nextSessionId,
          });
          runLogger.log(
            '[transcript.debug] state_store.created',
            `session=${nextSessionId}`,
            `project_root=${effectiveProjectRoot}`,
          );

          // 【補足】再開するセッションのプロジェクトルートへ、ワークスペースと作業ディレクトリを移す。
          // 以前の worktree 配下のディレクトリはワークスペースから外す（明示的に指定されたものは残す）。
          const restoreToExplicitTranscriptProjectRoot = (
            transcriptProjectRoot: string,
          ) => {
            // 【翻訳（原文は中国語）】ディレクトリの復元も Writer 切り替えという一連の処理（トランザクション）の一部であり、
            // 失敗したときは処理開始前のワークスペースにロールバックする。
            // 目录恢复也属于 Writer 事务，失败时使用进入事务前的 workspace 回滚。
            workspaceContext.addDirectories([
              ...(options.targetWorkspaceDirectories ?? []),
            ]);
            const staleWorktreeRoot = previousWorktreeSettings?.path
              ? normalizePathForCompare(previousWorktreeSettings.path)
              : undefined;
            const targetWorkspaceDirectoryRoots = new Set(
              (options.targetWorkspaceDirectories ?? []).map((dir) =>
                normalizePathForCompare(dir),
              ),
            );
            const normalizedTranscriptRoot = normalizePathForCompare(
              transcriptProjectRoot,
            );
            const workspaceDirectories = [
              transcriptProjectRoot,
              ...workspaceContext.getDirectories().filter((dir) => {
                if (normalizePathForCompare(dir) === normalizedTranscriptRoot) {
                  return false;
                }
                const resolvedDir = normalizePathForCompare(dir);
                if (targetWorkspaceDirectoryRoots.has(resolvedDir)) {
                  return true;
                }
                if (!staleWorktreeRoot) {
                  return true;
                }
                return !isSameOrChildPath(dir, staleWorktreeRoot);
              }),
            ];

            applyTuiSessionRuntimeState(config, {
              targetDir: transcriptProjectRoot,
              workingDir: transcriptProjectRoot,
              shellOriginalCwd: transcriptProjectRoot,
              workspaceDirectories,
              worktreeSettings: undefined,
              processCwd: transcriptProjectRoot,
              clearPromptAssemblerCache: true,
            });
            fileHistoryManagerRef.current = null;
            // 【翻訳（原文は中国語）】core 側の復元は新しいセッションにだけ影響させる。古い Manager は外側の失敗時ロールバック用に残しておく。
            // Core 恢复只应影响新会话；旧 Manager 保留给外层失败回滚。
            config.setFileHistoryManager(undefined);
          };

          let resumedWorktreeState:
            | import('@qwen-code/core').TranscriptWorktreeSession
            | null
            | undefined;
          let resumeProjectRoot: string | undefined;
          if (options.restoreExistingSession) {
            // 【補足】再開時のプロジェクトルートの決定順: 保存された worktree の元 cwd → 明示された originalCwd →
            // （存在すれば）明示されたトランスクリプトのプロジェクトルート → 現在の worktree の元 cwd → 現在のプロジェクトルート。
            const explicitTranscriptProjectRoot = options.transcriptProjectRoot;
            const explicitTranscriptProjectRootExists =
              !!explicitTranscriptProjectRoot &&
              existsSync(explicitTranscriptProjectRoot);
            resumedWorktreeState = options.worktreeSession ?? null;
            resumeProjectRoot =
              resumedWorktreeState?.originalCwd ??
              options.originalCwd ??
              (explicitTranscriptProjectRootExists
                ? explicitTranscriptProjectRoot
                : (previousWorktreeSettings?.originalCwd ??
                  config.getProjectRoot()));
            if (resumeProjectRoot && existsSync(resumeProjectRoot)) {
              restoreToExplicitTranscriptProjectRoot(resumeProjectRoot);
            }
            runLogger.log(
              '[worktree.resume] prepared transcript runtime',
              `project_root=${resumeProjectRoot ?? 'unchanged'}`,
              `has_worktree_state=${resumedWorktreeState ? 'true' : 'false'}`,
            );
          }

          const transcriptHomeCwd =
            resumedWorktreeState?.originalCwd ??
            config.getWorktreeSettings()?.originalCwd ??
            resumeProjectRoot ??
            effectiveProjectRoot;
          const currentGitBranch =
            await getTranscriptGitBranch(transcriptHomeCwd);
          const writer = await config
            .getTranscriptStore()
            .acquireSessionWriter({
              filePath: transcriptPath,
              sessionId: nextSessionId,
              cwd: transcriptHomeCwd,
              entrypoint: 'cli',
              version,
              gitBranch: currentGitBranch,
              initialWorkspaceDirectories:
                config.getWorkspaceContext()?.getDirectories?.() ?? [],
              resume: options.resume,
              coldResume: options.coldResume,
            });
          runLogger.log(
            '[transcript.debug] writer.created',
            `session=${nextSessionId}`,
            `cwd=${transcriptHomeCwd}`,
            `path=${transcriptPath}`,
          );
          preparedWriter = writer;
          // 【補足】再開時は保存されていた worktree 状態を復元する（applyResumeWorktreeState）。
          // 旧形式の保存場所にあるトランスクリプトは、元のプロジェクト側の正しいパスへ移す（migrateLegacyWorktreeTranscript）。
          // 新規セッションなら現在の worktree 状態をトランスクリプトの最初に記録する。
          let acceptLegacyFileHistorySnapshots = !config.getWorktreeSettings();
          if (options.restoreExistingSession) {
            resumedWorktreeState = options.worktreeSession ?? null;
            const outcome = await applyResumeWorktreeState(
              config,
              resumedWorktreeState,
              (...args) => writer.recordWorktreeState(...args),
            );
            acceptLegacyFileHistorySnapshots =
              outcome.acceptLegacyFileHistorySnapshots;
            if (
              resumedWorktreeState &&
              !(outcome.status === 'fallback' && outcome.pendingCleanup)
            ) {
              await migrateLegacyWorktreeTranscript({
                sessionId: nextSessionId,
                selectedPath: options.sessionPath ?? transcriptPath,
                originalCwd: resumedWorktreeState.originalCwd,
                relocate: async (originalCwd) => {
                  await writer.relocate({
                    filePath: getSessionTranscriptPath(
                      originalCwd,
                      nextSessionId,
                    ),
                    cwd:
                      outcome.worktreeSession?.worktreeCwd ??
                      outcome.worktreeSession?.worktreePath ??
                      originalCwd,
                    gitBranch:
                      outcome.worktreeSession?.worktreeBranch ??
                      currentGitBranch,
                    worktreeSession: outcome.worktreeSession,
                  });
                },
              });
            }
            fileHistoryManagerRef.current = null;
            runLogger.log(
              '[worktree.resume] restored TUI session state',
              `status=${outcome.status}`,
              `cwd=${config.getWorkingDir()}`,
            );
          } else {
            await recordInitialWorktreeTranscriptState(config, writer);
          }

          // 【補足】ファイル履歴マネージャー: ツールがファイルを編集する前のスナップショットを取り、/rewind でファイルを戻せるようにする仕組み。
          // スナップショットの記録先を新しい Writer に向け、Config にも登録してツール側から使えるようにする。
          const fileHistoryManager =
            fileHistoryManagerRef.current ??
            new FileHistoryManager({
              cwd: config.getTargetDir(),
              sessionId: nextSessionId,
              enabled: config.getFileCheckpointingEnabled(),
              acceptLegacySnapshots: acceptLegacyFileHistorySnapshots,
            });
          fileHistoryManager.setSessionId(nextSessionId);
          fileHistoryManager.setRecorder((entry) =>
            writer.recordFileHistorySnapshot(entry),
          );
          fileHistoryManagerRef.current = fileHistoryManager;
          config.setFileHistoryManager(fileHistoryManager);

          if (options.restoreExistingSession) {
            // Re-hydrate JIT-discovered nested memory paths so the Memory UI
            // and relevant_memories delta tracking reflect the resumed state.
            // 必要になった時点で検出していた入れ子のメモリパスを復元し、メモリ画面と relevant_memories の差分の追跡を再開後の状態に合わせる。
            config
              .getMemoryContextManager()
              ?.restoreJitPathsFromMessages(existingMessages);
          }

          const directories =
            config.getWorkspaceContext()?.getDirectories?.() ?? [];
          runLogger.log(
            '[transcript.debug] state_store.workspace_directories.set.start',
            `session=${nextSessionId}`,
            `state_store_ref=${sessionStateStoreRef.current ? 'present' : 'none'}`,
            `directories=${directories.join(',') || 'none'}`,
          );
          const stateStore = sessionStateStoreRef.current;
          if (stateStore) {
            void stateStore
              .setWorkspaceDirectories(directories)
              .then(() => {
                runLogger.log(
                  '[transcript.debug] state_store.workspace_directories.set.done',
                  `session=${nextSessionId}`,
                );
              })
              .catch((error) => {
                disableOwnedSessionStateStore(
                  stateStore,
                  'workspace_directories',
                  error,
                );
              });
          }

          await recordTranscriptRuntimeConfig(
            config,
            writer,
            'writer_rebuilt',
          ).catch((error) => {
            runLogger.warn(
              '[session.runtime_config] transcript.record_failed',
              error,
              `session=${nextSessionId}`,
              'reason=writer_rebuilt',
            );
          });
          // 【補足】既存メッセージを後ろから探し、会話チェーンに参加する最後のメッセージの UUID を「親 UUID」として採用する。
          // トランスクリプトはメッセージを parentUuid でつないだツリー構造で、次に記録するメッセージはこれを親にする。
          preparedTranscriptParentUuid = null;
          for (let index = existingMessages.length - 1; index >= 0; index--) {
            const message = existingMessages[index];
            if (isChainParticipant(message)) {
              preparedTranscriptParentUuid = message.uuid;
              break;
            }
          }
          writer.adoptMainParentUuid(preparedTranscriptParentUuid);
          hasRunAgentQueryRef.current = existingMessages.some(
            (message) => message.type === 'assistant',
          );
          aiTitlePromptCountRef.current =
            countAiTitleCadenceHumanPromptMessages(existingMessages);

          if (options.fileHistorySnapshots) {
            runLogger.log(
              '[transcript.debug] file_history.rehydrate.start',
              `session=${nextSessionId}`,
              `snapshots=${options.fileHistorySnapshots.length}`,
              `source_session=${options.sourceSessionId ?? nextSessionId}`,
            );
            await fileHistoryManager.rehydrateFromResume({
              sourceSessionId: options.sourceSessionId ?? nextSessionId,
              snapshots: options.fileHistorySnapshots,
              persistToTranscript:
                options.persistFileHistoryToTranscript ??
                (options.sourceSessionId ?? nextSessionId) !== nextSessionId,
              copyBackupFiles: options.copyFileHistoryBackups ?? true,
            });
            runLogger.log(
              '[transcript.debug] file_history.rehydrate.done',
              `session=${nextSessionId}`,
            );
          } else if (existingMessages.length === 0) {
            fileHistoryManager.reset();
          }

          // 【補足】トークン使用量の永続化を新しいセッションの状態ストアに結び付け（復元を含む）、
          // 前のセッションの永続化処理は短めの待ち時間で後片付けする。終わったら使用量復元の関門を開く。
          const currentStateStore = sessionStateStoreRef.current;
          // Rebuilds run on interactive paths (rewind, `/resume`, history
          // reloads), so the previous session's usage get a short settle
          // budget. The full 30s budget stays on the shutdown path, where losing
          // in-flight metering actually costs something.
          // 巻き戻し、/resume、履歴の再読み込みは対話操作なので、前のセッションの使用量記録を待つ時間は短くする。
          // 未完了の計測を失う影響が大きい終了処理だけは、従来の30秒を確保する。
          const interactiveDisposeOptions = {
            settleTimeoutMs: INTERACTIVE_USAGE_REQUEST_SETTLE_TIMEOUT_MS,
          };
          if (currentStateStore) {
            try {
              const disposeUsagePersistence = await bindSessionUsagePersistence(
                nextSessionId,
                currentStateStore,
              );
              await previousUsagePersistenceDisposer?.(
                interactiveDisposeOptions,
              );
              sessionUsagePersistenceDisposerRef.current =
                disposeUsagePersistence;
            } catch (error) {
              await previousUsagePersistenceDisposer?.(
                interactiveDisposeOptions,
              );
              sessionUsagePersistenceDisposerRef.current = undefined;
              runLogger.warn(
                '[session.usage] failed to restore persistence binding',
                error,
                `session=${nextSessionId}`,
              );
            }
          } else {
            await previousUsagePersistenceDisposer?.(interactiveDisposeOptions);
            sessionUsagePersistenceDisposerRef.current = undefined;
          }
          usageHydrationGate.resolve();

          // Publish the target writer and its matching parent cursor together.
          // Until this point recordMessage queues target-session writes instead
          // of observing a half-initialized writer with the previous session's
          // parent. The writer owns append ordering after publication.
          // 新たな書き込み先と対応する親の履歴位置を一緒に公開する。
          // それまでは recordMessage が対象セッションの書き込みをキューに置き、初期化途中の書き込み先に古いセッションの親を組み合わせないようにする。
          // 公開後の追記順は書き込み側が管理する。
          lastTranscriptParentUuidRef.current = preparedTranscriptParentUuid;
          transcriptWriterRef.current = writer;
          await flushPendingTranscriptRecordsWithWriter(nextSessionId, writer);

          // The runtime binding persists titles through the published writer.
          // Keep the initial title pending until that writer can accept it.
          // ランタイムとの連携では、公開済みの書き込み先を通じてタイトルを保存する。
          // 最初のタイトルは、その書き込み先が使えるまで保留する。
          const pendingInitialTitle = pendingInitialSessionTitleRef.current;
          if (pendingInitialTitle) {
            await config.persistSessionTitle(pendingInitialTitle);
            pendingInitialSessionTitleRef.current = null;
          }

          // Resumed sessions with existing user/assistant history may be
          // untitled (or titled locally but not yet on the remote side).
          // Only start the background request after persisted usage has been
          // restored so later metering cannot be overwritten by hydration.
          // ユーザーとアシスタントの履歴を持つ再開済みセッションにも、タイトルがまだない場合や、ローカルにだけ保存されている場合がある。
          // 後から復元した値で新たな計測を上書きしないよう、保存済みの使用量を復元してからバックグラウンドの要求を始める。
          if (
            existingMessages.some(
              (m) => m.type === 'user' || m.type === 'assistant',
            )
          ) {
            scheduleAiTitleCheck();
          }
          if (options.restoreExistingSession) {
            restoreInvokedSkillsFromTranscript(
              config.getSkillManager(),
              existingMessages,
            );
          }
          // 【補足】前のセッションの Writer は、保留記録を書き出してから閉じる。閉じたことを記録し、失敗時のロールバックで使う。
          if (previousWriter) {
            try {
              // Pending records retain the session that owned them. Give the old
              // writer one final ordered drain before releasing its handle so a
              // transient append failure does not become data loss merely
              // because the user navigated away from that session.
              // 保留中の記録は元のセッションに属する。
              // ユーザーが別のセッションに移動しただけで一時的な追記失敗がデータ喪失にならないよう、古い書き込み先を手放す前に最後の1回、順番に書き出す。
              await flushPendingTranscriptRecordsWithWriter(
                previousWriter.getSessionId(),
                previousWriter,
              );
            } catch (error) {
              runLogger.warn(
                'transcript.record.previous_session_drain_failed',
                error,
                `previous_session=${previousWriter.getSessionId()}`,
                `next_session=${nextSessionId}`,
              );
            }
            try {
              await previousWriter.close();
            } catch (error) {
              runLogger.warn(
                '[transcript.debug] previous_writer.close_failed_after_switch',
                error,
                `previous_session=${previousWriter.getSessionId()}`,
                `next_session=${nextSessionId}`,
              );
            }
            previousWriterClosed = true;
          }
          runLogger.log(
            '[transcript.debug] rebuild.done',
            `session=${nextSessionId}`,
            `current_writer=${transcriptWriterRef.current?.getSessionId() ?? 'none'}`,
            `last_parent_uuid=${lastTranscriptParentUuidRef.current ?? 'none'}`,
            `ai_title_prompt_count=${aiTitlePromptCountRef.current}`,
          );
        } catch (error) {
          runLogger.warn(
            '[transcript.debug] rebuild.failed',
            error,
            `session=${nextSessionId}`,
            `current_writer=${transcriptWriterRef.current?.getSessionId() ?? 'none'}`,
            `state_store_ref=${sessionStateStoreRef.current ? 'present' : 'none'}`,
            `previous_writer_closed=${previousWriterClosed}`,
          );
          // 【補足】ここからロールバック処理: 新しく作った Writer を閉じ、退避しておいた作業ディレクトリ・ワークスペース・
          // 状態ストア・ファイル履歴・各カウンタを元に戻してから、エラーを呼び出し元へ再送出する。
          // 前の Writer をすでに閉じてしまっていた場合は戻せないので null にする。
          const failedWriter = preparedWriter ?? transcriptWriterRef.current;
          if (failedWriter && failedWriter !== previousWriter) {
            try {
              await failedWriter.close();
            } catch (closeError) {
              runLogger.warn(
                '[worktree.resume] failed to close failed transcript writer',
                closeError,
              );
            }
          }

          applyTuiSessionRuntimeState(config, {
            targetDir: previousTargetDir,
            workingDir: previousWorkingDir,
            shellOriginalCwd: previousShellOriginalCwd,
            workspaceDirectories: previousWorkspaceDirectories,
            worktreeSettings: previousWorktreeSettings,
            processCwd: previousCwd,
            onWarning: (stage, error) => {
              const label =
                stage === 'chdir'
                  ? 'failed to restore previous cwd'
                  : 'failed to restore workspace directories';
              runLogger.warn(`[worktree.resume] ${label}`, error);
            },
          });
          sessionStateStoreRef.current = previousSessionStateStore;
          transcriptWriterRef.current = previousWriterClosed
            ? null
            : previousWriter;
          fileHistoryManagerRef.current = previousFileHistoryManager;
          config.setFileHistoryManager(previousConfigFileHistoryManager);
          lastTranscriptParentUuidRef.current = previousTranscriptParentUuid;
          hasRunAgentQueryRef.current = previousHasRunAgentQuery;
          aiTitlePromptCountRef.current = previousAiTitlePromptCount;
          throw error;
        } finally {
          usageHydrationGate.resolve();
          if (!isUnmountedRef.current) {
            ensureAttachmentContext(
              config.getSessionId(),
              config.getWorkingDir() ?? process.cwd(),
            );
          }
          if (writerSwitchInFlightRef.current === nextSessionId) {
            writerSwitchInFlightRef.current = null;
          }
        }
      });
      // 【補足】実行中の再構築を集合に登録しておき、終了処理（dispose）で完了を待てるようにする。
      const pending = rebuild.finally(() => {
        writerRebuildsRef.current.delete(pending);
      });
      writerRebuildsRef.current.add(pending);
      return pending;
    },
    [
      beginSessionUsageHydration,
      config,
      ensureAttachmentContext,
      flushPendingTranscriptRecordsWithWriter,
      scheduleAiTitleCheck,
      version,
    ],
  );

  // 【補足】会話履歴（messagesRef）を丸ごと差し替える。セッション再開・巻き戻し・圧縮・新規セッションで使われる。
  // setConfigSessionId 指定時は Config のセッション ID も切り替え、失敗したら元の ID に戻す。
  // 履歴が変わったので attachmentCtx を作り直し、「同じツール呼び出しの繰り返しを許可したキー」もリセットする。
  const replaceMessages = useCallback(
    async (
      messages: Message[],
      nextSessionId = config.getSessionId(),
      options?: ReplaceMessagesOptions,
    ) => {
      if (isUnmountedRef.current) {
        throw new Error('TUI session is closing.');
      }
      const shouldSetConfigSessionId = !!options?.setConfigSessionId;
      const previousSessionId = config.getSessionId();
      try {
        if (shouldSetConfigSessionId) {
          writerSwitchInFlightRef.current = nextSessionId;
          config.setSessionId(nextSessionId);
          runLogger.log(
            '[session.resume] session_id.set',
            `target_session=${nextSessionId}`,
            `config_session=${config.getSessionId()}`,
          );
        }
        await rebuildTranscriptWriter(nextSessionId, messages, options);
        messagesRef.current = [...messages];
        // Unconditional rebuild: the session id may be unchanged (rewind,
        // compaction) but the history it must diff against just changed.
        // 巻き戻しや圧縮はセッション ID を変えなくても比較元の履歴が変わるため、無条件で作り直す。
        rebuildAttachmentContext(
          nextSessionId,
          config.getWorkingDir() ?? process.cwd(),
        );
        repeatedToolCallAllowedKeysRef.current.clear();
        // Only forks carry a source session; switching sessions without one
        // clears it. A same-session replace (rewind, compaction) keeps it.
        // 分岐時だけ分岐元のセッション情報を持つ。
        // 元情報なしで別セッションに切り替えた場合は消し、同じセッションの巻き戻しや圧縮なら保持する。
        if (
          options?.sourceSessionId !== undefined ||
          previousSessionId !== nextSessionId
        ) {
          runtimeSourceSessionIdRef.current = options?.sourceSessionId;
        }
      } catch (error) {
        if (shouldSetConfigSessionId) {
          config.setSessionId(previousSessionId);
        }
        throw error;
      } finally {
        if (
          shouldSetConfigSessionId &&
          writerSwitchInFlightRef.current === nextSessionId
        ) {
          writerSwitchInFlightRef.current = null;
        }
      }
    },
    [config, rebuildAttachmentContext, rebuildTranscriptWriter],
  );

  // 【補足】現在の Writer が指定セッションのものであれば、保留中の記録を書き出す。
  const flushPendingTranscriptRecords = useCallback(
    async (sessionId: string) => {
      const writer = transcriptWriterRef.current;
      if (!writer || writer.getSessionId() !== sessionId) {
        return;
      }
      await flushPendingTranscriptRecordsWithWriter(sessionId, writer);
    },
    [flushPendingTranscriptRecordsWithWriter],
  );

  // 【補足】会話を指定メッセージ（targetUuid）の時点まで巻き戻す（/rewind や Esc 2 回押しから使われる）。
  // core の executeConversationRewind() に処理を任せ、このフック側は adapter で状態の読み取り（readState）、
  // 確定（commit: 残すメッセージに差し替え）、失敗時の復元（restore: 事前に退避した値へ戻す）を提供する。
  // Writer がトランスクリプトのスナップショットを読めるなら、ファイル上の履歴から巻き戻し計画を立てる（resolvePlan）。
  const rewindConversation = useCallback(
    async (
      targetUuid: string,
      options: LocalRewindOptions,
    ): Promise<ConversationRewindPlan> => {
      const sessionId = config.getSessionId();
      await flushPendingTranscriptRecords(sessionId);

      const writer = transcriptWriterRef.current;
      const activeWriter =
        writer?.getSessionId() === sessionId ? writer : undefined;

      const beforeMessages = [...messagesRef.current];
      const beforeLeaf = lastTranscriptParentUuidRef.current;
      const beforeHasRunAgentQuery = hasRunAgentQueryRef.current;
      const beforeAiTitlePromptCount = aiTitlePromptCountRef.current;
      const beforeRepeatedToolCallAllowedKeys = new Set(
        repeatedToolCallAllowedKeysRef.current,
      );
      const readTranscriptSnapshot = (
        activeWriter as
          | { readTranscriptSnapshot?: () => Promise<Buffer> }
          | undefined
      )?.readTranscriptSnapshot;

      return executeConversationRewind({
        targetUuid,
        writer: activeWriter,
        ...(activeWriter && typeof readTranscriptSnapshot === 'function'
          ? {
              resolvePlan: async () => {
                const transcriptBytes =
                  await readTranscriptSnapshot.call(activeWriter);
                const historical = new TranscriptRepository().resolveBuffer(
                  activeWriter.getSessionFilePath(),
                  transcriptBytes,
                  {
                    sessionId,
                    view: 'historical',
                  },
                );
                return planHistoricalConversationRewind(
                  historical.chain,
                  targetUuid,
                );
              },
            }
          : {}),
        adapter: {
          readState: () => ({
            sessionId,
            messages: [...messagesRef.current],
            leafUuid: lastTranscriptParentUuidRef.current,
            guardRevision: options.getExternalRevision(),
          }),
          assertReady: () => options.assertReady(),
          commit: (plan) => {
            messagesRef.current = [...plan.retainedMessages];
            lastTranscriptParentUuidRef.current = plan.retainedLeafUuid;
            hasRunAgentQueryRef.current = plan.retainedMessages.some(
              (message) => message.type === 'assistant',
            );
            aiTitlePromptCountRef.current =
              countAiTitleCadenceHumanPromptMessages(plan.retainedMessages);
            repeatedToolCallAllowedKeysRef.current.clear();
            options.commitView(plan);
          },
          restore: () => {
            messagesRef.current = [...beforeMessages];
            lastTranscriptParentUuidRef.current = beforeLeaf;
            hasRunAgentQueryRef.current = beforeHasRunAgentQuery;
            aiTitlePromptCountRef.current = beforeAiTitlePromptCount;
            repeatedToolCallAllowedKeysRef.current = new Set(
              beforeRepeatedToolCallAllowedKeys,
            );
            options.restoreView();
          },
        },
      });
    },
    [config, flushPendingTranscriptRecords],
  );

  // 【補足】保留中の記録を書き出せるよう Writer を確保する。
  // 1. Writer の切り替え中なら、最大 50 回 × 10ms 待って新しい Writer の公開を待つ
  // 2. 正しいセッションの Writer があれば保留分を書き出して終了
  // 3. それでも無ければ、保留中でないメッセージを既存履歴として Writer を作り直し（rebuildTranscriptWriter）、保留分を書き出す
  // 同時に複数回呼ばれても復旧処理は 1 本だけ走るよう、transcriptRecoveryPromiseRef で共有する。
  const recoverTranscriptWriterForPendingRecords = useCallback(
    async (sessionId: string): Promise<void> => {
      if (
        isUnmountedRef.current ||
        waitingForInitialResumeRef.current ||
        config.getSessionId() !== sessionId
      ) {
        return;
      }

      if (transcriptRecoveryPromiseRef.current) {
        await transcriptRecoveryPromiseRef.current;
        return;
      }

      const recoveryPromise = (async () => {
        if (writerSwitchInFlightRef.current) {
          for (let attempt = 0; attempt < 50; attempt++) {
            if (config.getSessionId() !== sessionId) {
              return;
            }
            const writer = transcriptWriterRef.current;
            if (writer?.getSessionId() === sessionId) {
              await flushPendingTranscriptRecords(sessionId);
              return;
            }
            if (!writerSwitchInFlightRef.current) {
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }

        const writer = transcriptWriterRef.current;
        if (writer?.getSessionId() === sessionId) {
          await flushPendingTranscriptRecords(sessionId);
          return;
        }
        if (config.getSessionId() !== sessionId) {
          return;
        }

        const pendingUuids = new Set(
          pendingTranscriptRecordsRef.current
            .filter((record) => record.sessionId === sessionId)
            .map((record) => record.message.uuid),
        );
        const adoptableMessages = messagesRef.current.filter(
          (message) => !pendingUuids.has(message.uuid),
        );

        runLogger.warn(
          'transcript.writer.recovering_no_writer',
          `session=${sessionId}`,
          `pending=${pendingUuids.size}`,
          `adoptable_messages=${adoptableMessages.length}`,
        );

        await rebuildTranscriptWriter(sessionId, adoptableMessages, {
          restoreExistingSession: adoptableMessages.length > 0,
        });
        await flushPendingTranscriptRecords(sessionId);
      })();

      transcriptRecoveryPromiseRef.current = recoveryPromise;
      try {
        await recoveryPromise;
      } finally {
        if (transcriptRecoveryPromiseRef.current === recoveryPromise) {
          transcriptRecoveryPromiseRef.current = null;
        }
      }
    },
    [config, flushPendingTranscriptRecords, rebuildTranscriptWriter],
  );

  // 【補足】メッセージをトランスクリプトに記録する入口。いったん保留リストに積んでから、Writer を確保して書き出す。
  // transcriptRecordTailRef に Promise を連結していくことで、Java の単一スレッド Executor のように記録処理を直列化している。
  // propagateError=true なら失敗を例外として呼び出し元に返し（ユーザー入力やツール結果など重要な記録向け）、
  // false なら画面にエラーを表示するだけにする。
  const recordMessages = useCallback(
    async (messages: readonly Message[], propagateError = false) => {
      if (messages.length === 0) return;
      const sessionId = config.getSessionId();
      const transcriptPath = transcriptPathForSession(
        transcriptWriterRef.current,
        config,
        sessionId,
      );
      // Serialize queue draining as well as physical writes. In particular, a
      // new message must not overtake a failed user/tool-result record.
      // ファイルへの書き込みだけでなく、キューから取り出す処理にも順序を付ける。
      // 新しいメッセージが、保存に失敗して保留中のユーザーメッセージやツール結果を追い越さないため。
      const operation = transcriptRecordTailRef.current.then(async () => {
        pendingTranscriptRecordsRef.current.push(
          ...messages.map((message) => ({
            sessionId,
            message,
            reason: 'write_failed' as const,
          })),
        );
        await recoverTranscriptWriterForPendingRecords(sessionId);
      });
      transcriptRecordTailRef.current = operation.catch(() => undefined);
      try {
        await operation;
      } catch (error) {
        runLogger.warn('transcript.record.recovery_failed', error);
        const transcriptError =
          error instanceof TranscriptWriteError
            ? error
            : new TranscriptWriteError(transcriptPath, error);
        if (propagateError) throw transcriptError;
        // Supplementary UI events are fire-and-forget. Display this failure
        // without persisting another error message into the failing writer.
        // 補助的な画面イベントは送信完了を待たない。
        // 失敗した場合は画面に表示し、同じ問題のある書き込み先にエラーメッセージをさらに保存しようとしない。
        addItemRef.current(
          { type: MessageType.ERROR, text: transcriptError.message },
          Date.now(),
          true,
        );
      }
    },
    [config, recoverTranscriptWriterForPendingRecords],
  );

  const recordMessage = useCallback(
    async (message: Message, propagateError = false) =>
      recordMessages([message], propagateError),
    [recordMessages],
  );

  /**
   * Build the ApplyPostCompactCallbacks bag for this TUI session.
   * Called once per compression event (auto-compact and manual /compress).
   */
  // この TUI セッションの ApplyPostCompactCallbacks を組み立てる。
  // 自動圧縮および手動の /compress の各圧縮につき1回呼ぶ。
  const buildPostCompactCallbacks =
    useCallback((): ApplyPostCompactCallbacks => {
      const mcpManager = config.getMcpClientManager();
      const agentRegistry = config.getAgentRegistry?.();
      const memoryContextManager = config.getMemoryContextManager();
      const externalContext: AttachmentExternalContext | undefined =
        mcpManager || agentRegistry || memoryContextManager
          ? ({
              ...(mcpManager && {
                mcpClientManager: {
                  getConnectedServerInstructions: () =>
                    mcpManager.getConnectedServerInstructions(),
                  getLazyMcpServerSnapshot: () =>
                    mcpManager.getLazyMcpServerSnapshot(),
                  getDeclaredMcpToolNames: () =>
                    mcpManager.getDeclaredMcpToolNames(),
                },
              }),
              ...(memoryContextManager && { memoryContextManager }),
              toolRegistry: config.getToolRegistry(),
              ...(agentRegistry && { agentRegistry }),
            } as AttachmentExternalContext)
          : undefined;
      // 【補足】圧縮で会話が置き換わったら、フォーク（/btw やサブエージェントがプロンプトキャッシュを共有するための
      // 親リクエストのスナップショット）の会話部分も新しい履歴に差し替える。
      const refreshForkHistory = () => {
        const snapshot = lastCacheSafeQuerySnapshotRef.current;
        if (!snapshot) return;
        // Replace the snapshot rather than mutating one already used by /btw.
        // Keep its cache-aligned prompt/settings, but never replay pre-compact history.
        // /btw がすでに使っているスナップショット自体は変更せず、新しいものに差し替える。
        // キャッシュの前提にそろえたプロンプトと設定は保ち、圧縮前の履歴は再送しない。
        lastCacheSafeQuerySnapshotRef.current = {
          ...snapshot,
          contextAttachmentMessages: messagesRef.current.filter(
            isContextAttachmentMessage,
          ),
          forkContextMessages: normalizeMessagesForAPI(
            [...(snapshot.requestPrefixMessages ?? []), ...messagesRef.current],
            buildModelProjectionOptions(
              config,
              snapshot.model,
              snapshot.modelResolution,
            ),
          ),
          lastAssistantUsage: undefined,
        };
      };
      return {
        // 【補足】ここから返すオブジェクトが core の applyPostCompact() に渡すコールバック群。
        // 圧縮後の会話への差し替え、添付（リマインダー）の追加、トランスクリプトの親 UUID の読み書き、
        // 圧縮完了行の表示などを、このフックの状態に対して行う。
        replaceMessages: (msgs: Message[]) => {
          messagesRef.current = msgs;
          refreshForkHistory();
        },
        pushAttachments: (msgs: Message[]) => {
          for (const m of msgs) messagesRef.current.push(m);
          refreshForkHistory();
        },
        transcriptParentUuid: () => lastTranscriptParentUuidRef.current,
        setTranscriptParentUuid: (uuid: string | null) => {
          lastTranscriptParentUuidRef.current = uuid;
        },
        transcriptWriter: transcriptWriterRef.current,
        attachmentCtx: ensureAttachmentContext(
          config.getSessionId(),
          config.getWorkingDir() ?? process.cwd(),
        ),
        externalContext,
        config,
        // Render a persistent "Conversation compacted" row in scrollback
        // only after the compact_boundary marker has been persisted to the
        // JSONL transcript. Covers both automatic and manual compaction. The
        // transient progress panel listens to core lifecycle events; the final
        // row is deferred to this callback so it is atomic with the write.
        // 自動・手動のどちらの圧縮でも、compact_boundary が JSONL 履歴に保存されてから「Conversation compacted」をスクロールバックに残す。
        // 途中経過のパネルはコアのライフサイクルイベントを受けるが、最後の行は書き込みと一致するよう、このコールバックまで表示を待つ。
        onCompactionPersisted: (boundary) => {
          const item: HistoryItemCompression = {
            type: 'compression',
            compression: {
              isPending: false,
              originalTokenCount: boundary.compactMetadata?.preTokens ?? null,
              newTokenCount: boundary.compactMetadata?.postTokens ?? null,
              compressionStatus: null,
              trigger: boundary.compactMetadata?.trigger,
            },
          };
          addItemRef.current(item, Date.now());
        },
      };
    }, [config, ensureAttachmentContext]);

  // Manual /compress entry point — runs the pipeline with force=true, then
  // delegates post-compact persistence to the shared helper so manual and
  // auto paths produce identical transcript + runtime state.
  // 手動の /compress の入口。
  // force を true にして圧縮を実行した後、共通処理で保存することで、自動圧縮と同じ会話履歴およびランタイム状態を得る。
  const runManualCompress = useCallback(
    async (customInstructions?: string): Promise<ManualCompressResult> => {
      const priorHistory: Message[] = [...messagesRef.current];
      const pipeline = compressionPipelineRef.current;
      const promptId = `compress-${randomUUID()}`;
      const compactModel = config.getModel();
      const compactIdentity = config.getModelRequestIdentity();
      const compactSessionId = config.getSessionId();
      const compactSignal =
        abortControllerRef.current?.signal ?? new AbortController().signal;
      // 【補足】圧縮の途中で中断・モデル変更・セッション切り替えが起きていないか確認し、起きていたら例外で中止する。
      // 古い前提で作った圧縮結果を新しい状態に書き込まないためのガード（例外メッセージは中国語で「会話の対象が変わったため圧縮を取り消した」）。
      const assertCompactCurrent = () => {
        if (
          compactSignal.aborted ||
          compactModel !== config.getModel() ||
          compactIdentity !== config.getModelRequestIdentity() ||
          compactSessionId !== config.getSessionId()
        )
          throw new Error('会话目标已变化，压缩已取消。');
      };
      assertCompactCurrent();
      // This path re-resolves the whole request from Config (system prompt,
      // tools), so the memory prefix comes from the same read to stay consistent
      // with them rather than mixing in a previous request's snapshot.
      // この経路ではシステムプロンプトやツールを含むリクエスト全体を Config から解決し直す。
      // 前のリクエストのスナップショットを混ぜないよう、先頭に付けるメモリ情報も同じ読み取り結果を使う。
      const requestPrefixMessages = buildStartupMemoryPrefix(
        createStartupMemoryContext(config),
      );
      // 【補足】通常のターンと同じ条件でシステムプロンプトとツール定義を組み立てる。
      // 圧縮リクエストをメイン会話と同じ先頭部分にそろえることで、プロンプトキャッシュが効きやすくなる。
      const resolveCompactSystemPrompt = await createTurnPromptResolver({
        agentLoopContext: config,
        sessionId: config.getSessionId(),
        cwd: config.getWorkingDir() ?? process.cwd(),
        promptSurface: 'local_tui',
        assembler: promptAssembler,
        overrideSystemPrompt: systemPromptOverride ?? undefined,
        customSystemPrompt: config.getCustomSystemPrompt() ?? undefined,
        appendSystemPrompt: appendSystemPrompt ?? undefined,
        cliAppendSystemPrompt: config.getAppendSystemPrompt() ?? undefined,
        mainThreadAgentDefinition: config.getSessionAgentDefinitionLike(),
      });
      const compactPromptResult =
        await resolveCompactSystemPrompt(compactModel);
      const systemPrompt = compactPromptResult.blocks;
      const compactSchemaRegistry = config.getToolRegistry();
      const compactTools = compactSchemaRegistry
        .getSchema(compactModel)
        .filter((declaration) => declaration.name !== PRESENT_FILES_TOOL_NAME);
      assertCompactCurrent();
      const resolveCompactRequest = createCompactRequestResolver({
        config,
        signal: compactSignal,
        sessionId: config.getSessionId(),
        turnIndex: 0,
        logLabel: '[TUI] manual compact resolve',
      });
      const preparedRequest = await resolveCompactRequest.prepareParent();
      assertCompactCurrent();
      // Run inside sessionIdContext so forked subagents (compact agent, etc.)
      // inherit the current session UUID rather than generating a fresh one.
      // 分岐した圧縮用エージェントなどが新しい UUID を生成せず、現在のセッションの UUID を引き継ぐよう、sessionIdContext の中で実行する。
      const result = await sessionIdContext.run(config.getSessionId(), () =>
        pipeline.compress(priorHistory, {
          promptId,
          force: true,
          rootSessionId: config.getSessionId(),
          trigger: 'manual',
          modelResolution: preparedRequest.modelResolution,
          resolveCompactSelection: async () => {
            const request = await resolveCompactRequest();
            return {
              selection: request.modelResolution,
              policyLabels: request.policyLabels,
              source: request.source,
            };
          },
          config,
          requestPrefixMessages,
          customInstructions,
          sessionStateStore: sessionStateStoreRef.current ?? undefined,
          projectionOptions: buildModelProjectionOptions(
            config,
            compactModel,
            preparedRequest.modelResolution,
          ),
          systemPrompt,
          tools: compactTools,
          abortSignal: compactSignal,
        }),
      );

      // 【補足】newHistory が無い＝圧縮しなかった（不要・ブロック・失敗）。履歴は変えず、理由などの情報だけ返す。
      if (!result.newHistory) {
        return {
          newHistory: null,
          info: {
            originalTokenCount: result.info?.originalTokenCount ?? null,
            newTokenCount: result.info?.newTokenCount ?? null,
            compressionStatus: result.info?.compressionStatus ?? null,
            blockReason: result.info?.blockReason,
            failureReason: result.info?.failureReason,
            providerStatus: result.info?.providerStatus,
            providerCode: result.info?.providerCode,
            providerSource: result.info?.providerSource,
            displayErrorCode: result.info?.displayErrorCode,
            errorFallbackMessage: result.info?.errorFallbackMessage,
          },
        };
      }

      assertCompactCurrent();
      const extended = await applyPostCompact(
        priorHistory,
        result.newHistory,
        buildPostCompactCallbacks(),
      );
      // Sync the ref to the final extended state (applyPostCompact already
      // called replaceMessages + pushAttachments, but extended is the return
      // value that includes both — assign directly to be safe).
      // 最終状態の extended を ref に反映する。
      // applyPostCompact はすでに replaceMessages と pushAttachments を呼んでいるが、両方の結果を含む戻り値を直接代入し、参照先もそろえる。
      const finalMessages: Message[] = [...extended];
      messagesRef.current = finalMessages;

      // ── Immediately update status bar with post-compression estimate ──
      // Mirrors the same logic in agent-loop.ts. /compact bypasses agent-loop
      // so we must update here to avoid the bar staying at the old value.
      // 圧縮後の推定値をステータス行にすぐ反映する。
      // agent-loop.ts と同じ処理だが、/compact はそのループを通らないため、ここで更新して古い表示が残るのを防ぐ。
      {
        const estimated = countRequestTokens({
          model: compactModel,
          messages: [...requestPrefixMessages, ...finalMessages],
          systemPrompt,
          tools: compactTools,
          projectionOptions: buildModelProjectionOptions(
            config,
            compactModel,
            preparedRequest.modelResolution,
          ),
        }).tokens;
        if (estimated > 0) {
          sessionStatsService.setLastPromptTokenCount(estimated);
        }
      }

      return {
        newHistory: finalMessages,
        info: {
          originalTokenCount: result.info?.originalTokenCount ?? null,
          newTokenCount: result.info?.newTokenCount ?? null,
          compressionStatus: result.info?.compressionStatus ?? null,
          blockReason: result.info?.blockReason,
          failureReason: result.info?.failureReason,
          providerStatus: result.info?.providerStatus,
          providerCode: result.info?.providerCode,
          providerSource: result.info?.providerSource,
          displayErrorCode: result.info?.displayErrorCode,
          errorFallbackMessage: result.info?.errorFallbackMessage,
        },
      };
    },
    [
      appendSystemPrompt,
      buildPostCompactCallbacks,
      config,
      promptAssembler,
      systemPromptOverride,
    ],
  );

  // 【補足】補足的なメッセージ（コマンド出力・警告など）を会話履歴に追加し、トランスクリプトにも記録する。
  const appendSupplementaryMessages = useCallback(
    async (messages: readonly Message[]) => {
      messagesRef.current.push(...messages);
      await recordMessages(messages);
    },
    [recordMessages],
  );

  // 【補足】フックが返した追加コンテキスト（additionalContext）を attachmentCtx のキューに積む。
  // 次にモデルへリクエストするとき、リマインダー（添付メッセージ）として会話に差し込まれる。
  const queueHookContext = useCallback(
    (
      context: string,
      hookEventName?: HookEventName,
      sourceType?: PendingHookOutput['sourceType'],
    ) => {
      if (!context) {
        return;
      }

      const payload: PendingHookOutput = {
        hookEventName: hookEventName ?? HookEventName.UserPromptSubmit,
        output: context,
        ...(sourceType ? { sourceType } : {}),
      };

      enqueueHookOutput(
        ensureAttachmentContext(
          config.getSessionId(),
          config.getWorkingDir() ?? process.cwd(),
        ),
        payload,
      );
    },
    [config, ensureAttachmentContext],
  );

  // 【補足】UI の履歴項目（スラッシュコマンドの入力・出力、警告、エラー、圧縮結果など）を、
  // トランスクリプトに保存できるメッセージ形式へ変換して記録する。再開時にこれらも復元されるようにするため。
  // omitFromTranscript が立っている項目は保存しない。
  const recordSupplementaryHistoryItem = useCallback(
    async (item: HistoryItemWithoutId) => {
      if (item.omitFromTranscript) {
        return;
      }
      let message: Message | null = null;

      switch (item.type) {
        case 'user': {
          const trimmed = item.text.trim();
          if (isCommandStyleInput(trimmed)) {
            // Command-style text without a command name (e.g. a bare "/"
            // after the completion popup is dismissed) has no command
            // metadata: the input processor records it as a plain prompt.
            // Skip the caveat/wrapper batch instead of persisting a user
            // message whose content is null.
            // 補完一覧を閉じた後のスラッシュ単体など、コマンド風でも名前がなければコマンドの付加情報はなく、入力処理は通常のプロンプトとして記録する。
            // 本文が null のユーザーメッセージを保存しないよう、注意文とコマンドのラッパーをまとめて書く処理を省く。
            const commandInput = formatRawCommandInput(trimmed);
            if (commandInput) {
              const commandMessages: Message[] = [
                createSyntheticUserCaveatMessage(),
                createUserMessage(commandInput),
              ];
              // One writer call keeps the caveat and command wrapper on the
              // same immutable session lineage.
              // 注意文とコマンドのラッパーは1回の書き込みにまとめ、セッション履歴の同じ系統に記録する。
              await appendSupplementaryMessages(commandMessages);
            }
          }
          break;
        }
        case 'info': {
          // Skip formatSupplementarySystemContent for command output — it prepends
          // hook= and event= fields that don't apply here.
          // formatSupplementarySystemContent は hook= や event= を先頭に付ける。
          // コマンドの出力には該当しないため、ここでは使わない。
          if (item.transcriptSubtype === 'local_command_output') {
            message = createUserMessage(formatCommandOutput(item.text), {
              isMeta: true,
            });
          } else {
            const transcriptContent = item.transcriptSubtype
              ? formatSupplementarySystemContent(item)
              : item.text;
            message = createSystemMessage(
              item.transcriptSubtype ?? 'informational',
              transcriptContent,
            );
          }
          break;
        }
        case 'warning':
          message = createSystemMessage(
            item.transcriptSubtype ?? 'informational',
            item.text,
          );
          break;
        case 'error':
          message =
            item.transcriptSubtype === 'local_command_output'
              ? createUserMessage(formatCommandOutput(item.text), {
                  isMeta: true,
                })
              : createSystemMessage('error', item.text, 'error');
          break;
        case 'compression': {
          // Boundary persistence is owned by the compression-v2 pipeline
          // (which prepends a `system/compact_boundary` marker to
          // `newHistory`) and `runManualCompress` / `applyPostCompact`
          // (which write that marker to the JSONL transcript). The UI
          // history item that lands here is display-only — only emit a
          // best-effort informational record for non-success statuses so
          // the transcript still notes the failure.
          // 圧縮の境界は compression-v2 が newHistory の先頭に system/compact_boundary を加え、runManualCompress または applyPostCompact が JSONL に保存する。
          // ここに来る画面の履歴項目は表示専用。
          // 成功以外のときだけ、可能なら補足記録を残して履歴からも失敗が分かるようにする。
          const { compressionStatus } = item.compression;
          const isSuccessful =
            !item.compression.isPending &&
            compressionStatus === CompressionStatus.COMPRESSED;
          if (!isSuccessful && compressionStatus != null) {
            message = createSystemMessage(
              'informational',
              `Context compression: ${compressionStatus}`,
            );
          }
          break;
        }
        default:
          break;
      }

      if (message) {
        await appendSupplementaryMessages([message]);
      }
    },
    [appendSupplementaryMessages, isCommandStyleInput],
  );

  // 【補足】セッション ID が変わった（または初回描画）のに Writer がまだ無い場合、初期 Writer を作る。
  // 起動時の再開待ち中や、すでに切り替え中・作成済みなら何もしない。
  const currentSessionId = config.getSessionId();
  useEffect(() => {
    if (isUnmountedRef.current || waitingForInitialResumeRef.current) return;
    if (writerSwitchInFlightRef.current === currentSessionId) {
      return;
    }
    if (transcriptWriterRef.current?.getSessionId() === currentSessionId) {
      return;
    }
    lastCacheSafeQuerySnapshotRef.current = null;
    const initialWriter = rebuildTranscriptWriter(
      currentSessionId,
      messagesRef.current,
    );
    void initialWriter.catch(() => {
      // rebuildTranscriptWriter logs the failure before rethrowing. This
      // effect owns the initial background invocation and consumes rejection.
      // rebuildTranscriptWriter は失敗を記録してから例外を投げ直す。
      // 初回のバックグラウンド起動を担うこの effect で、Promise の失敗を受け止める。
    });
  }, [currentSessionId, rebuildTranscriptWriter]);

  // 【補足】セッション終了時の後片付け。何度呼ばれても同じ Promise を返す（冪等）。
  // 1. アンマウント済みにし、外部アダプターの解放、各種バックグラウンド処理と実行中ターンの中断を行う
  // 2. 進行中の Writer 再構築の完了を待つ
  // 3. 裏のモデルリクエストを最大 30 秒待ち、使用量を保存してから Writer を閉じる
  // registerCleanup() で CLI 終了時のクリーンアップにも登録され、React のアンマウント時にも呼ばれる。
  const dispose = useCallback((): Promise<void> => {
    if (disposePromiseRef.current) return disposePromiseRef.current;
    isUnmountedRef.current = true;
    void sessionOwner.adapter?.release().catch((error) => {
      runLogger.warn('[local-session] Native handle cleanup failed', error);
    });
    clearActiveModelQueue();
    aiTitleGenerationRef.current?.controller.abort();
    aiTitleGenerationRef.current = null;
    promptSuggestionGenerationRef.current?.controller.abort();
    promptSuggestionGenerationRef.current = null;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    const backgroundModelRequests = [...backgroundModelRequestsRef.current];
    disposePromiseRef.current = (async () => {
      // 【翻訳（原文は中国語）】初期化・再開（Resume）・Writer の復旧はいずれも、確定かロールバックを先に済ませてから、
      // 最終的に保持しているリソースを閉じなければならない。
      // 初始化、Resume 和恢复 Writer 都必须先提交或回滚，再关闭最终持有的资源。
      await Promise.allSettled([...writerRebuildsRef.current]);
      sessionUsageHydrationRef.current?.resolve();
      const writer = transcriptWriterRef.current;
      const store = sessionStateStoreRef.current;
      const disposeUsagePersistence =
        sessionUsagePersistenceDisposerRef.current;
      transcriptWriterRef.current = null;
      sessionStateStoreRef.current = null;
      sessionUsagePersistenceDisposerRef.current = undefined;
      const backgroundRequestsSettled = await waitForBackgroundModelRequests(
        backgroundModelRequests,
      );
      if (!backgroundRequestsSettled) {
        runLogger.warn(
          '[session.usage] timed out waiting for background model requests on shutdown',
          `session=${config.getSessionId()}`,
        );
      }
      if (store) {
        await flushSessionUsage(store).catch((error) => {
          runLogger.warn(
            '[session.usage] failed to flush session usage on shutdown',
            error,
          );
        });
      }
      try {
        await disposeUsagePersistence?.();
      } finally {
        await writer?.close();
      }
    })();
    return disposePromiseRef.current;
  }, [clearActiveModelQueue, config, sessionOwner]);
  useEffect(() => {
    const unregister = registerCleanup(dispose);
    return () => {
      unregister();
      void dispose().catch((error) => {
        runLogger.warn('[session.usage] failed to finalize TUI session', error);
      });
    };
  }, [dispose]);

  // 【補足】ターンごとのシステムプロンプトを解決する関数を作る。カスタム/追加システムプロンプト、メインエージェント定義などを反映し、
  // 組み立て結果は lastPromptBuildResultRef に保存してフォーク（サブエージェント）から参照できるようにする。
  const createLocalTurnPromptResolver = useCallback(
    () =>
      createTurnPromptResolver({
        agentLoopContext: config,
        sessionId: config.getSessionId(),
        cwd: config.getWorkingDir() ?? process.cwd(),
        promptSurface: 'local_tui',
        assembler: promptAssembler,
        overrideSystemPrompt: systemPromptOverride ?? undefined,
        customSystemPrompt: config.getCustomSystemPrompt() ?? undefined,
        appendSystemPrompt: appendSystemPrompt ?? undefined,
        cliAppendSystemPrompt: config.getAppendSystemPrompt() ?? undefined,
        mainThreadAgentDefinition: config.getSessionAgentDefinitionLike(),
        onResult: (result: PromptBuildResult) => {
          lastPromptBuildResultRef.current = result;
        },
      }),
    [appendSystemPrompt, config, promptAssembler, systemPromptOverride],
  );

  // 【補足】直近のシステムプロンプト組み立て結果を返す。まだ無ければその場で組み立てる（失敗時は undefined）。
  const ensurePromptBuildResult = useCallback(async () => {
    const cached = lastPromptBuildResultRef.current;
    if (cached) {
      return cached;
    }

    const model = config.getModel();
    if (!model) {
      return undefined;
    }

    try {
      const resolveSystemPrompt = await createLocalTurnPromptResolver();
      return await resolveSystemPrompt(model);
    } catch (error) {
      runLogger.warn('[context] failed to build current system prompt', error);
      return undefined;
    }
  }, [config, createLocalTurnPromptResolver]);

  // 【補足】現在の会話・システムプロンプト・ツール定義からリクエストのトークン数を見積もり、
  // ステータスバーのコンテキスト使用量表示を更新する（セッション再開後などに呼ばれる）。
  const refreshContextTokenCount = useCallback(async () => {
    // A resume installs another history and may restore another model. Never
    // reuse the outgoing session's request snapshot or boundary fragment count.
    // 再開では履歴が置き換わり、別のモデルが復元される場合もある。
    // 切り替え前のセッションのリクエストのスナップショットや、境界部分の件数を再利用しない。
    lastCacheSafeQuerySnapshotRef.current = null;
    const model = config.getModel();
    const resolveSystemPrompt = await createLocalTurnPromptResolver();
    const prompt = await resolveSystemPrompt(model);
    const schemaRegistry = config.getToolRegistry();
    const tools = schemaRegistry
      .getSchema(model)
      .filter((tool) => tool.name !== PRESENT_FILES_TOOL_NAME);
    const latestUsage = await loadLatestSessionUsage(
      sessionStateStoreRef.current,
    ).catch(() => null);
    const count = countRequestTokens({
      model,
      messages: [
        ...buildStartupMemoryPrefix(createStartupMemoryContext(config)),
        ...messagesRef.current,
      ],
      systemPrompt: prompt.blocks,
      tools,
      latestUsage,
      projectionOptions: buildModelProjectionOptions(config, model),
    });
    sessionStatsService.setLastPromptTokenCount(count.tokens);
  }, [config, createLocalTurnPromptResolver]);

  // 【補足】1 回のユーザー送信を処理する中核関数（submitQuery から呼ばれる）。
  // おおまかな流れ:
  //   1. 入力を画面に即時表示（early echo）し、AbortController・プロンプト ID などを準備する
  //   2. SessionStart フックや起動準備の完了を待つ
  //   3. スラッシュコマンド / シェルコマンド / 通常プロンプトを判定して入力を処理する
  //   4. 通常プロンプトなら core の query() を実行し、ストリーミングされるイベントを UI・トランスクリプトに反映する
  //   5. 完了後にタイトル生成・プロンプト候補生成などを予約し、後片付けをする
  const executeSubmitQuery = useCallback(
    async (
      userQuery: PartListUnion,
      options: SubmitQueryOptions | undefined,
      submission: {
        submittedAtMs: number;
        abortController: AbortController;
        requestSetId: string;
      },
    ) => {
      const {
        submittedAtMs: userMessageSubmittedAtMs,
        abortController: turnAbortController,
      } = submission;
      if (
        runtimeProjectionRef.current.getStreamingState() !== StreamingState.Idle
      ) {
        return;
      }

      // Early echo: show user input in feed immediately, before any async
      // work (session-start hooks, processUserInput). Must run before
      // awaitSessionStartHooks() so the first message also benefits.
      // Note: this only does the feed echo; input events are emitted by
      // echoUserInput() later (which skips the addItem if already done via
      // the earlyEchoed guard below).
      // SessionStart フックや processUserInput などの非同期処理を待たずに、ユーザーの入力をすぐ画面へ表示する。
      // 最初のメッセージにも効くよう awaitSessionStartHooks() より前に行う。
      // ここで行うのは表示だけで、入力イベントは後で echoUserInput() が通知する。
      // earlyEchoed により、表示済みなら再追加を省く。
      const promptText = partToString(userQuery);
      const effectiveCommandMode = options?.commandMode ?? 'prompt';
      const useRawInputPath = options?.useInputProcessor !== true;
      let earlyEchoed = false;
      if (
        promptText.trim() &&
        !options?.hideFromDisplay &&
        !options?.isMeta &&
        effectiveCommandMode === 'prompt' &&
        !isSlashCommandInput(promptText)
      ) {
        addItemRef.current({ type: MessageType.USER, text: promptText });
        earlyEchoed = true;
      }

      abortControllerRef.current = turnAbortController;
      const signal = turnAbortController.signal;
      turnCancelledRef.current = false;
      const userMessageUuid = options?.userMessage?.uuid ?? randomUUID();
      const promptId = options?.promptId ?? randomUUID();
      const requestSetId = submission.requestSetId;
      const requestPreparationTiming = new RequestPreparationTiming(userMessageSubmittedAtMs);
      const userMessageMetadata = {
        ...options?.userMessage,
        uuid: userMessageUuid,
        requestSetId,
      };

      const isSlashPrompt =
        effectiveCommandMode === 'prompt' && isSlashCommandInput(promptText);
      const hasImmediateModelIntent =
        useRawInputPath ||
        (effectiveCommandMode === 'prompt' && !isCommandStyleInput(promptText));
      // 【補足】画面上の実行状態（スピナー等）をターン開始に切り替え、このターンを表示上の所有者として記録する。
      // Stop フックの結果集計用オブジェクトも初期化する。
      runtimeProjectionRef.current.startTurn({
        modelTurnActive: hasImmediateModelIntent,
      });
      projectionTurnOwnerRef.current = turnAbortController;
      clearActiveModelQueue();
      stopHookAccRef.current = { hookErrors: [], preventedContinuation: false };
      // 【補足】このターンの業務情報（セッション ID、プロンプト、モデル等）を作る。リクエストのタグ付け・計測に使われる。
      const turnBusinessInfo = await createQueryBusinessInfo(
        config.getSessionId(),
        promptText,
        options?.backgroundWakeBusinessId ?? requestSetId,
        'tui',
        config.getModel(),
      );

      let startupReadinessSatisfied = false;
      let requestConfigReady = false;
      const waitForRequestConfig = async () => {
        if (requestConfigReady) return;
        await ensureConfigReadyForRequest({ signal });
        requestConfigReady = true;
      };
      let shouldRestorePromptAfterReadinessFailure = false;
      // 【補足】最初のモデルリクエストを送ってよい状態になるまで待つ。
      // - SessionStart フックと、リクエスト用設定（認証・モデル一覧など）の準備を並行して待つ（Promise.all）
      // - 300ms を超えたら「起動待ち中」を UI に通知する
      // - 待っている間にモデルやセッションが変わったら false（このターンは中止）
      // - 画像を参照する @ メンションがあるのに現在のモデルが画像非対応なら、警告を出して false
      // - 失敗時はエラーを表示し、入力欄にプロンプトを戻すフラグを立てる
      const waitForStartupReadiness = async (): Promise<boolean> => {
        const readinessNoticeTimer = setTimeout(() => {
          onStartupWaitingChange?.(true);
        }, 300);
        try {
          await Promise.all([
            awaitSessionStartHooks(signal),
            hasImmediateModelIntent || isSlashPrompt
              ? waitForRequestConfig()
              : undefined,
          ]);
          signal.throwIfAborted();
          // The catalog and session model must be ready before checking vision.
          // 画像対応を判定する前に、カタログとセッションのモデルが準備できている必要がある。
          const currentModel = config.getModel();
          const identity = config.getModelRequestIdentity();
          const sessionId = config.getSessionId();
          const listed = currentModel
            ? await config.getModelProviderManager().getModel(currentModel)
            : undefined;
          if (
            currentModel !== config.getModel() ||
            identity !== config.getModelRequestIdentity() ||
            sessionId !== config.getSessionId()
          )
            return false;
          if (
            options?.useInputProcessor &&
            hasImmediateModelIntent &&
            !isSlashPrompt &&
            currentModel &&
            !isVisionSupportedModel(listed) &&
            parseAtMentionedPaths(
              promptText,
              config.getWorkingDir() ?? process.cwd(),
            ).some((path) =>
              IMAGE_EXTENSIONS.has(
                nodePath.extname(path).toLowerCase().slice(1),
              ),
            )
          ) {
            appEvents.emit(AppEvent.TransientMessage, {
              type: TransientMessageType.Warning,
              message:
                'Current model does not support images. Remove image references or switch to a vision-capable model.',
            });
            shouldRestorePromptAfterReadinessFailure = true;
            return false;
          }
          startupReadinessSatisfied = true;
          return true;
        } catch (err: unknown) {
          if (signal.aborted || isAbortError(err)) {
            return false;
          }
          shouldRestorePromptAfterReadinessFailure = true;
          const message =
            err instanceof Error
              ? err.message
              : `Startup readiness failed: ${err}`;
          runLogger.warn(
            '[useLocalTuiSessionOrchestrator] startup readiness failed:',
            err,
          );
          addItemRef.current({
            type: MessageType.ERROR,
            text: message,
          });
          runtimeProjectionRef.current.recordTurnEnd({ error: message });
          return false;
        } finally {
          clearTimeout(readinessNoticeTimer);
          onStartupWaitingChange?.(false);
        }
      };

      // 【補足】準備に失敗/中断したら、このターンが所有している表示状態だけを後片付けして終了する。
      if (!isSlashPrompt && !(await waitForStartupReadiness())) {
        if (projectionTurnOwnerRef.current === turnAbortController) {
          projectionTurnOwnerRef.current = null;
          runtimeProjectionRef.current.finishTurn();
          clearActiveModelQueue();
          stopHookAccRef.current = null;
        }
        if (abortControllerRef.current === turnAbortController) {
          abortControllerRef.current = null;
        }
        if (shouldRestorePromptAfterReadinessFailure) {
          onCancelSubmit(true);
        }
        return;
      }

      if (!isSlashPrompt) {
        // 【補足】前のターンの記録が書けずに保留されていたら、新しいターンを始める前に Writer を復旧して書き出す。
        // 復旧できなければトランスクリプト書き込みエラーとしてターンを失敗させる（記録が欠けたまま進めないため）。
        await transcriptRecordTailRef.current;
        if (
          pendingTranscriptRecordsRef.current.some(
            (record) => record.sessionId === config.getSessionId(),
          )
        ) {
          try {
            await recoverTranscriptWriterForPendingRecords(
              config.getSessionId(),
            );
          } catch (error) {
            throw error instanceof TranscriptWriteError
              ? error
              : new TranscriptWriteError(
                  transcriptPathForSession(
                    transcriptWriterRef.current,
                    config,
                    config.getSessionId(),
                  ),
                  error,
                );
          }
        }
      }

      // 【補足】モデルに問い合わせる直前の最終確認: 組織の管理ポリシー（managed policy）の読み込み完了を待ち、
      // 現在の権限モード（例: YOLO/auto-edit）がポリシーで禁止されていれば PermissionModeUnavailableError で拒否する。
      const prepareFirstModelRequest = async () => {
        if (signal.aborted) return;
        await config.getProcessPermissionManager()?.getManagedPolicy().whenReady?.();
        const restriction = config.getPermissionModeRestriction(
          config.getPermissionMode(),
        );
        if (restriction) throw new PermissionModeUnavailableError(restriction);
      };

      if (!isSlashPrompt && hasImmediateModelIntent && !signal.aborted) {
        await prepareFirstModelRequest();
      }

      // 【補足】このクエリの連番。非同期処理の最後に自分がまだ最新かを確かめるのに使う。
      const queryId = ++activeQueryIdRef.current;

      const isInitialAgentTurn = !hasRunAgentQueryRef.current;
      const shouldEmitInputEvent = options?.emitInputEvent !== false;
      let submissionPastedContents = options?.pastedContents;
      if (submissionPastedContents && shouldEmitInputEvent && !signal.aborted) {
        try {
          submissionPastedContents = await materializePastedContents(
            submissionPastedContents,
            signal,
          );
        } catch (error) {
          // The main input pipeline owns the user-facing image error. Keep the
          // deferred entry so it can retry there, but never announce empty data.
          // 画像エラーのユーザーへの通知はメインの入力処理が受け持つ。
          // そこで再試行できるよう保留項目を残し、中身のないデータは通知しない。
          runLogger.debug(
            '[useLocalTuiSessionOrchestrator] deferred image materialization failed before input event',
            error,
          );
        }
      }
      // 【補足】AI タイトル生成の実行タイミング（cadence）を計画する。人間のプロンプトが一定回数に達したときに生成し、
      // 1 回目の実プロンプトでは送信直後に description（プロンプト本文）から早期生成して仮タイトルを置き換える。
      const shouldCountTowardsAiTitleCadence =
        options?.countTowardsAiTitleCadence === true;
      const isCommandStylePrompt =
        effectiveCommandMode === 'prompt' && isCommandStyleInput(promptText);
      const {
        pendingPromptCount: pendingAiTitlePromptCount,
        aiTitleOptionsForTurn,
      } = planAiTitleCadenceForTurn(
        aiTitlePromptCountRef.current,
        shouldCountTowardsAiTitleCadence,
      );
      const startInitialAiTitleGeneration = () => {
        if (
          pendingAiTitlePromptCount !== 1 ||
          !aiTitleOptionsForTurn ||
          !promptText.trim()
        ) {
          return;
        }
        onProvisionalSessionTitleRef.current?.(promptText);
        // Start title generation as soon as the first real task is submitted,
        // so the provisional title can be replaced while the turn is running.
        // 最初の実際の依頼が送られた時点でタイトル生成を始め、ターンの実行中にも仮タイトルを差し替えられるようにする。
        scheduleAiTitleCheck({
          ...aiTitleOptionsForTurn,
          description: promptText,
          businessInfo: turnBusinessInfo,
        });
      };
      if (!isCommandStylePrompt) {
        startInitialAiTitleGeneration();
      }
      const inputContentBlocks = shouldEmitInputEvent
        ? extractInputContentBlocks(userQuery, submissionPastedContents)
        : undefined;

      let didEchoUserInput = earlyEchoed;
      // 【補足】ユーザー入力を画面に表示し、購読者（外部アダプター等）に入力イベントを通知する。1 回しか実行しない。
      const echoUserInput = () => {
        if (didEchoUserInput || (!promptText.trim() && !inputContentBlocks)) {
          return;
        }
        didEchoUserInput = true;
        if (!options?.hideFromDisplay && promptText.trim()) {
          addItemRef.current({ type: MessageType.USER, text: promptText });
        }
        if (shouldEmitInputEvent) {
          try {
            onLocalUserMessageRef.current?.({
              text: promptText,
              ...(inputContentBlocks
                ? { contentBlocks: inputContentBlocks }
                : {}),
              uuid: userMessageMetadata.uuid ?? userMessageUuid,
            });
          } catch {
            // Input event subscribers must not break local execution
            // 入力イベントの購読者でエラーが起きても、ローカル実行を止めない。
          }
        }
      };

      if (useRawInputPath) {
        echoUserInput();
      }

      const cwd = config.getWorkingDir() ?? process.cwd();
      // Defer capture until the model request has passed auth/config readiness.
      // Pure local commands never need to build a system prompt.
      // モデルへのリクエストについて認証と設定の準備が整ってから記録する。
      // ローカルコマンドだけならシステムプロンプトを組み立てる必要がないため。
      const resolveTurnSystemPrompt =
        createTurnPromptResolverAfterRegistryReady(
          config,
          createLocalTurnPromptResolver,
        );
      const toolRegistry = config.getToolRegistry();

      // 【補足】リマインダー添付の生成に必要な外部情報（MCP サーバーの指示文・遅延ロード状態、メモリ、権限モード、
      // 計画ファイルの場所、ツール/エージェント一覧）をまとめたオブジェクトを作る。
      const buildAttachmentExternalContext = (): AttachmentExternalContext => {
        const mcpManager = config.getMcpClientManager();
        const agentRegistry = config.getAgentRegistry?.();
        const memoryContextManager = config.getMemoryContextManager();
        return {
          mcpResources: createMcpResourceAttachmentSource(config),
          ...(mcpManager && {
            mcpClientManager: {
              getConnectedServerInstructions: () =>
                mcpManager.getConnectedServerInstructions(),
              getLazyMcpServerSnapshot: () =>
                mcpManager.getLazyMcpServerSnapshot(),
              getDeclaredMcpToolNames: () =>
                mcpManager.getDeclaredMcpToolNames(),
              peekLazyMode: () => mcpManager.peekLazyMode(),
            },
          }),
          ...(memoryContextManager && { memoryContextManager }),
          permissionMode: config.getPermissionMode(),
          plansDir: config.storage.getPlansDir(),
          sessionId: config.getSessionId(),
          toolRegistry: config.getToolRegistry(),
          ...(agentRegistry && { agentRegistry }),
        } as AttachmentExternalContext;
      };

      let didProcessInput = false;
      let shouldRunAgentQuery = useRawInputPath;
      let processedOverrides: {
        allowedTools?: string[];
        model?: string;
        effort?: string;
      } = {};
      let commandInvocationId: string | undefined;
      const attachmentCtxForProcessor = ensureAttachmentContext(
        config.getSessionId(),
        cwd,
      );
      // 【補足】入力処理パイプライン（core の executeUserInput）を通す経路。
      // 入力をコマンドキューに変換し、@ メンションの展開、UserPromptSubmit フック、スラッシュコマンド（onSlashCommand）、
      // シェルコマンド（onBashCommand）、リマインダー添付の生成などを行い、
      // 会話に追加するメッセージ群と「モデルに問い合わせるか（shouldQuery）」を返してもらう。
      // useInputProcessor が false の場合（rawInput 経路）はこの処理をせず、入力をそのままモデルに送る。
      if (options?.useInputProcessor === true && !signal.aborted) {
        try {
          const processorPrompt =
            options.contentBlocks && options.contentBlocks.length > 0
              ? options.contentBlocks
              : promptText;
          const commands: QueuedCommand[] =
            options.queuedCommands && options.queuedCommands.length > 0
              ? options.queuedCommands.map((cmd, index) => ({
                  ...cmd,
                  uuid: cmd.uuid ?? (index === 0 ? userMessageUuid : undefined),
                  pastedContents:
                    index === 0
                      ? (cmd.pastedContents ?? submissionPastedContents)
                      : cmd.pastedContents,
                  preExpansionPrompt:
                    cmd.preExpansionPrompt ??
                    (typeof cmd.prompt === 'string' ? cmd.prompt : promptText),
                }))
              : [
                  {
                    prompt: processorPrompt,
                    preExpansionPrompt: promptText,
                    commandMode: options.commandMode ?? 'prompt',
                    pastedContents: submissionPastedContents,
                    uuid: userMessageUuid,
                    isMeta: options.isMeta,
                    suppressWorkflowKeyword: options.suppressWorkflowKeyword,
                  },
                ];
          const processed = await businessInfoContext.run(
            turnBusinessInfo,
            () =>
              executeUserInput(commands, {
                attachmentCtx: attachmentCtxForProcessor,
                config,
                hookCoordinator: hookCoordinatorRef.current,
                requestPreparationTiming,
                businessId: turnBusinessInfo.id,
                sessionId: config.getSessionId(),
                cwd,
                isInitialTurn: isInitialAgentTurn,
                messages: messagesRef.current,
                externalContext: buildAttachmentExternalContext(),
                signal,
                promptId,
                taskId: requestSetId,
                querySource: 'tui',
                onQuery: async () => {},
                // 【補足】スラッシュコマンドの結果を入力処理パイプライン用の形に変換する。
                // - false: コマンドとして認識されなかった → 通常プロンプトとして扱う
                // - null 等: ローカルで完結したコマンド → モデル問い合わせなし
                // - submit_prompt: コマンドがプロンプトを生成した（カスタムコマンド等）→ それをユーザーメッセージとしてモデルへ
                // - schedule_tool + postSubmitPrompt: ツール実行後に送るプロンプトがある → 同様にモデルへ
                onSlashCommand: async (input) => {
                  const result = await onSlashCommand?.(
                    input,
                    submissionPastedContents,
                  );
                  if (!result) {
                    if (result === false) {
                      await prepareFirstModelRequest();
                      // The slash processor did not recognize this command-style
                      // input (e.g. a pasted absolute path like "/Users/... fix
                      // this"), so processUserInput falls back to a plain text
                      // prompt. Nothing else renders that prompt: the early echo
                      // skips "/"-prefixed input and the echo loop below skips
                      // processor-built user messages (origin: human). Echo the
                      // original input here so the user's message stays visible.
                      // This also applies to queued slash-style input: those
                      // commands are dispatched individually at idle time and do
                      // not have a queued_command attachment render path.
                      // 貼り付けた絶対パスで始まる依頼など、スラッシュ処理がコマンドと認識しなかった入力は processUserInput が通常のテキストとして扱う。
                      // 先行表示はスラッシュで始まる入力を省き、後の表示処理も入力処理が作った人間由来のメッセージを省くため、ここで元の入力を表示する。
                      // 待機時に個別実行するキューの同種の入力にも、queued_command 添付による表示経路がないので同じ扱いをする。
                      echoUserInput();
                      return false;
                    }
                    return { messages: [], shouldQuery: false };
                  }
                  if ('messages' in result) {
                    if (result.shouldQuery) {
                      await prepareFirstModelRequest();
                    }
                    return result;
                  }
                  if (result.type === 'submit_prompt') {
                    await prepareFirstModelRequest();
                    const expandedPrompt = partToString(result.content);
                    return {
                      messages: [
                        {
                          ...createUserMessage(expandedPrompt, {
                            uuid: userMessageUuid,
                            isMeta: result.isMeta,
                            origin: { kind: 'human' },
                            permissionMode: config.getPermissionMode(),
                          }),
                          ...(result.isUserDecision
                            ? { isUserDecision: true as const }
                            : {}),
                        },
                      ],
                      shouldQuery: true,
                      commandInvocationId: result.commandInvocationId,
                      attachmentInput: expandedPrompt,
                      ...pickQueryOverrides(result),
                    };
                  }
                  if (
                    result.type === 'schedule_tool' &&
                    result.postSubmitPrompt !== undefined
                  ) {
                    await prepareFirstModelRequest();
                    const expandedPrompt = partToString(
                      result.postSubmitPrompt,
                    );
                    return {
                      messages: [
                        createUserMessage(expandedPrompt, {
                          uuid: userMessageUuid,
                          origin: { kind: 'human' },
                          permissionMode: config.getPermissionMode(),
                        }),
                      ],
                      shouldQuery: true,
                      attachmentInput: expandedPrompt,
                    };
                  }
                  return { messages: [], shouldQuery: false };
                },
                onBridgeSlashCommand,
                onBashCommand: async (input) => {
                  const outcome = await onBashCommand?.(input, signal);
                  const result = outcome
                    ? buildBashCommandProcessResult(
                        outcome,
                        respondToBashCommands && !signal.aborted,
                      )
                    : { messages: [], shouldQuery: false };
                  if (result.shouldQuery) {
                    await prepareFirstModelRequest();
                  }
                  return result;
                },
              }),
          );

          // Input hooks can finish after cancellation without throwing.
          // Discard their result before announcing input or reviving the turn.
          // 入力フックは中止後も例外なしに終了する場合がある。
          // 入力を通知したりターンを再開したりする前に、遅れて届いた結果を破棄する。
          if (signal.aborted) return;

          didProcessInput = true;
          shouldRunAgentQuery = processed.shouldQuery;
          if (processed.shouldQuery && !signal.aborted) {
            // Final safety boundary for every processor route. Known routes
            // prepare earlier when attachment generation needs the locked MCP
            // mode, while this prevents a future shouldQuery path from
            // reaching the model without a process-level decision.
            // どの入力経路もモデルに届く前に、プロセス全体での最終判断を通す。
            // 既知の経路では添付の生成に確定済みの MCP モードが必要な場合に先に準備し、将来追加される shouldQuery の経路にもこの確認が働く。
            await prepareFirstModelRequest();
          }
          if (signal.aborted) return;
          runtimeProjectionRef.current.handleInputResolved(
            processed.shouldQuery,
          );
          // Input-processing errors (including an unreadable pasted image)
          // reject the turn before it reaches the model. Restore the submitted
          // prompt so stable image placeholders remain editable instead of
          // disappearing after Enter.
          // 貼り付けた画像が読めないなど入力処理に失敗した場合は、モデルに渡す前にターンを拒否する。
          // Enter 後に画像の仮表示が消えないように、送信したプロンプトを入力欄に戻し、編集できる状態を保つ。
          if (processed.resultIsError === true) {
            onCancelSubmit(true);
          }
          processedOverrides = pickQueryOverrides(processed);
          commandInvocationId = processed.commandInvocationId;
          if (isCommandStylePrompt && processed.shouldQuery) {
            // A slash-style prompt may be either a local UI command or a
            // model-backed command. Wait for the processor to distinguish the
            // two so local commands cannot claim the session title.
            // スラッシュで始まる入力は UI 内のローカルコマンドにも、モデルで処理するコマンドにもなり得る。
            // ローカルコマンドでセッションタイトルを決めないよう、入力処理が区別するまで待つ。
            startInitialAiTitleGeneration();
          }

          // Echo each user message and announce it to session subscribers.
          // Share filtering and text extraction between both operations.
          // 各ユーザーメッセージを画面に表示し、セッションを購読している側にも通知する。
          // 対象の絞り込みとテキスト抽出は共通の処理を使う。
          {
            let announcedFirst = false;
            for (const msg of processed.messages) {
              if (msg.type !== 'user' || msg.isMeta) continue;
              // Messages with origin are rendered by the queued_command
              // attachment loop below — skip here to avoid double-rendering.
              // origin があるメッセージは下の queued_command の添付処理が描画するため、二重に表示しないようここでは省く。
              if (msg.origin) continue;
              const text = extractText(msg.message.content);
              if (!text.trim()) continue;

              if (!options?.hideFromDisplay) {
                addItemRef.current({ type: MessageType.USER, text });
              }
              if (shouldEmitInputEvent) {
                try {
                  onLocalUserMessageRef.current?.({
                    text,
                    ...(!announcedFirst && inputContentBlocks
                      ? { contentBlocks: inputContentBlocks }
                      : {}),
                    uuid: msg.uuid ?? userMessageUuid,
                  });
                } catch {
                  // Input event subscribers must not break local execution.
                  // 入力イベントの購読側で問題が起きても、ローカルの実行を中断しない。
                }
                announcedFirst = true;
              }
              didEchoUserInput = true;
            }
          }

          // 【補足】入力処理が作ったメッセージを会話履歴に追加し、トランスクリプトに記録し、イベントを中継する。
          // 記録に失敗したら、残りのメッセージも履歴と保留リストに入れてから例外を投げる（後で復旧時に書き出せるように）。
          // フック結果やターン中に割り込んだユーザー入力（queued_command）は、この位置で画面にも表示する。
          for (const [index, msg] of processed.messages.entries()) {
            if (
              msg.type === 'user' &&
              !msg.isMeta &&
              (msg.requestSetId === requestSetId ||
                msg.uuid === userMessageUuid)
            ) {
              msg.businessModelKey = turnBusinessInfo.model_key;
            }
            messagesRef.current.push(msg);
            if (isChainParticipant(msg)) {
              try {
                await recordMessage(msg, true);
              } catch (error) {
                const remaining = processed.messages.slice(index + 1);
                messagesRef.current.push(...remaining);
                pendingTranscriptRecordsRef.current.push(
                  ...remaining.filter(isChainParticipant).map((message) => ({
                    sessionId: config.getSessionId(),
                    message,
                    reason: 'write_failed' as const,
                  })),
                );
                throw error;
              }
            }
            try {
              onCoreEventRef.current?.(msg as QueryEvent);
            } catch {
              // Input event subscribers must not break local execution
              // 入力イベントの購読者でエラーが起きても、ローカル実行を止めない。
            }
            if (msg.type === 'attachment') {
              const hookAttachment = getHookAttachment(msg.attachment);
              if (hookAttachment) {
                renderHookAttachmentToHistory(
                  hookAttachment,
                  addItemRef.current,
                );
              }
            }
            // Render mid-turn user interjections at the correct position
            // ターンの途中に加わったユーザーの入力を、履歴の正しい位置に表示する。
            if (
              msg.type === 'attachment' &&
              msg.attachment?.type === 'queued_command' &&
              (!msg.attachment['isMeta'] || isPeerQueuedCommand(msg.attachment))
            ) {
              const text = extractQueuedCommandText(msg.attachment['prompt']);
              if (text) {
                const item = buildQueuedCommandHistoryItem(
                  msg.attachment,
                  text,
                );
                if (item) addItemRef.current(item);
              }
            }
            if (!processed.shouldQuery && msg.type === 'system') {
              addItemRef.current({
                type:
                  msg.level === 'error' ? MessageType.ERROR : MessageType.INFO,
                text: msg.content,
              });
            }
          }
        } catch (err) {
          shouldRunAgentQuery = false;
          runtimeProjectionRef.current.handleInputResolved(false);
          if (!signal.aborted && !isAbortError(err)) {
            runLogger.warn(
              '[useLocalTuiSessionOrchestrator] input processor pipeline error:',
              err,
            );
            const text = formatTuiApiError(err);
            addItemRef.current({ type: MessageType.ERROR, text });
            runtimeProjectionRef.current.recordTurnEnd({ error: text });
          }
        }
      }

      // Pasted images must be inlined into the pending user message's content,
      // not appended as a standalone isMeta UserMessage in priorHistory.
      // Otherwise auto-compaction (which compresses everything in priorHistory)
      // summarizes the image away — pending preservation in agent-loop.ts only
      // protects the last user message, and post-compact restore has no logic
      // for inline images. Mirrors processor.ts:processTextPrompt.
      // 貼り付けた画像は保留中のユーザーメッセージの本文に直接含める。
      // priorHistory に独立した isMeta の項目として置くと、自動圧縮が過去履歴と一緒に要約し、画像が失われる。
      // agent-loop.ts が保護するのは最後のユーザーメッセージだけで、圧縮後の復元にもインライン画像を戻す処理はない。
      // processor.ts の processTextPrompt と同じ方式。
      // 【補足】rawInput 経路で貼り付け画像がある場合、孤立した（本文から参照されていない）画像を除き、
      // セッション専用の一時ディレクトリに保存して、モデル入力用の画像ブロックとメタ情報テキストに変換する。
      let pastedImageContentBlocks: readonly ModelInputContentBlock[] = [];
      let pastedImageMetadataTexts: string[] = [];
      const pastedContents = submissionPastedContents;
      if (useRawInputPath && pastedContents && !signal.aborted) {
        try {
          const projectTempDir = config.storage.getProjectTempDir();
          const sessionImagesDir = nodePath.join(
            projectTempDir,
            'images',
            config.getSessionId(),
          );
          const filteredContents = filterOrphanedImages(
            pastedContents,
            promptText,
          );
          const imagePipeline = await processPastedImages(
            filteredContents,
            sessionImagesDir,
          );
          pastedImageContentBlocks = imagePipeline.imageContentBlocks;
          pastedImageMetadataTexts = imagePipeline.imageMetadataTexts;
        } catch (err) {
          runLogger.log(
            '[useLocalTuiSessionOrchestrator] image paste pipeline error:',
            err,
          );
        }
      }

      // 【補足】モデルに渡すプロンプト本体を決める。入力処理済みならメッセージは履歴に入っているので文字列のみ、
      // そうでなければ渡された contentBlocks、または「テキスト + 貼り付け画像」の配列、最後に単なる文字列。
      let queryPrompt: ModelStreamUserContent;
      if (didProcessInput) {
        queryPrompt = promptText;
      } else if (options?.contentBlocks?.length) {
        queryPrompt = options.contentBlocks;
      } else if (pastedImageContentBlocks.length > 0) {
        queryPrompt = promptText
          ? [{ type: 'text', text: promptText }, ...pastedImageContentBlocks]
          : [...pastedImageContentBlocks];
      } else {
        queryPrompt = promptText;
      }

      const pendingDurableInputAttachments: Array<
        Extract<Message, { type: 'attachment' }>
      > = [];
      // 【補足】このユーザーメッセージの時点のファイル状態をスナップショットとして保存する（後で /rewind で戻せるように）。
      if (fileHistoryManagerRef.current) {
        await fileHistoryManagerRef.current.makeSnapshot(userMessageUuid);
      }

      const attachmentCtx = attachmentCtxRef.current;
      // The agent loop can end before yielding these attachments (hook block or
      // stop, early return, error); generators must not treat them as announced.
      // フックによる停止、早期終了、エラーなどで添付を返す前にエージェントループが終わり得るため、生成側はその添付を通知済みとして扱わない。
      let restoreRawInputDeltaState:
        | ReturnType<typeof snapshotAttachmentDeltaState>
        | undefined;
      const deliveredRawInputAttachments = new Set<
        (typeof pendingDurableInputAttachments)[number]
      >();
      const markRawInputAttachmentDelivered = (event: QueryEvent) => {
        if (
          event.type !== 'attachment' ||
          !pendingDurableInputAttachments.includes(event)
        )
          return;
        deliveredRawInputAttachments.add(event);
        if (
          deliveredRawInputAttachments.size ===
          pendingDurableInputAttachments.length
        ) {
          restoreRawInputDeltaState = undefined;
        }
      };
      // 【補足】rawInput 経路では入力処理パイプラインを通らないため、ここでリマインダー添付（スキル一覧、計画モード、
      // TODO、メモリなど）を自分で生成する。添付の差分状態は事前にスナップショットしておき、
      // 添付がモデルに届く前にターンが終わった場合は後で元に戻せるようにする（restoreRawInputDeltaState）。
      if (useRawInputPath && attachmentCtx && !signal.aborted) {
        restoreRawInputDeltaState = snapshotAttachmentDeltaState(attachmentCtx);
        try {
          const listingModel = processedOverrides.model ?? config.getModel();
          const listingIdentity = config.getModelRequestIdentity();
          const listingSessionId = config.getSessionId();
          const currentModel = config.getModel();
          const listingEntry = await config
            .getModelProviderManager()
            .getModel(listingModel);
          const skillListingConfig = await getSkillListingConfig(config, {
            model: listingModel,
            modelEntry: listingEntry,
          });
          if (
            signal.aborted ||
            currentModel !== config.getModel() ||
            listingIdentity !== config.getModelRequestIdentity() ||
            listingSessionId !== config.getSessionId()
          )
            return;
          const attachmentMsgs = await getAttachmentMessages(
            promptText,
            attachmentCtx,
            [],
            getModelVisibleSkillsForTools(
              config,
              toolRegistry.getSchema(listingModel).map((tool) => tool.name),
            ),
            {
              signal,
              isInitialTurn: isInitialAgentTurn,
              // The raw-input path bypasses the input processor, so it has to
              // declare the surface itself — and it must apply the same test.
              // Plenty of callers reach `submitQuery` without
              // `useInputProcessor`: slash `submit_prompt` results, steering
              // hints, `/goal` and `/review`. Those carry `isMeta` and are not
              // text a human typed into the composer, so they get no peer
              // mentions either.
              // 生の入力は入力処理を通らないため、入力元をこの経路でも宣言し、同じ条件で判定する。
              // スラッシュコマンドの submit_prompt の結果、途中の追加指示、/goal、/review などは useInputProcessor を経ずに submitQuery に届くが、isMeta があり、入力欄でユーザーが直接書いた文ではないため、ピアへのメンションも付けない。
              isTuiPrompt:
                !options?.isMeta && effectiveCommandMode === 'prompt',
              suppressWorkflowKeyword:
                options?.suppressWorkflowKeyword ?? false,
              workflowKeywordTriggerEnabled:
                config.getWorkflowKeywordTriggerEnabled(),
              ultracodeActive: config.isUltracodeActive(listingEntry),
              ultracodeRegularUserPrompt:
                effectiveCommandMode === 'prompt' && !options?.isMeta,
              isTodoToolEnabled: config
                .getToolRegistry()
                .hasToolEnabled(WRITE_TODOS_TOOL_NAME),
              isTaskUpdateToolEnabled: config
                .getToolRegistry()
                .hasToolEnabled(TASK_UPDATE_TOOL_NAME),
              taskStore: config.isTasksEnabled()
                ? config.getTaskStore()
                : undefined,
              skillListingConfig,
            },
            buildAttachmentExternalContext(),
            config.planStateManager,
            messagesRef.current,
          );
          for (const msg of attachmentMsgs) {
            const message = msg as unknown as Message;
            if (isChainParticipant(message)) {
              pendingDurableInputAttachments.push(
                message as Extract<Message, { type: 'attachment' }>,
              );
            } else {
              messagesRef.current.push(message);
            }
          }
          if (pendingDurableInputAttachments.length === 0) {
            restoreRawInputDeltaState = undefined;
          }

          // Presentation-only attachments stay in runtime history. Attachments
          // with replay or ordering semantics are appended after the human
          // message is yielded so runtime and transcript order stay identical.
          // 表示専用の添付はランタイム履歴に残す。
          // 再生や順序に影響する添付は人間のメッセージを返した後で追加し、ランタイム履歴と保存履歴の並び順を一致させる。
        } catch (err) {
          runLogger.log(
            '[useLocalTuiSessionOrchestrator] attachment pipeline error:',
            err,
          );
        }
      }
      // Image metadata text (path/source hints) is pushed as a separate isMeta
      // UserMessage so it shows up in scrollback / transcript. It's plain text;
      // if a future turn compresses it, no harm. The image content blocks
      // themselves are already inlined into queryPrompt above.
      // 画像のパスや出所を示すテキストは、スクロールバックと履歴に見えるよう独立した isMeta のユーザーメッセージとして加える。
      // これは平文なので後のターンで圧縮しても構わない。
      // 画像データ自体は上で queryPrompt に直接含めてある。
      if (useRawInputPath && pastedImageMetadataTexts.length > 0) {
        messagesRef.current.push(
          createUserMessage(
            pastedImageMetadataTexts.map((text) => ({
              type: 'text' as const,
              text,
            })),
            {
              isMeta: true,
            },
          ),
        );
      }

      // 【補足】ここからがエージェントループ本体の実行。terminal は query() の最終結果（終了理由・エラーなど）。
      let terminal: Terminal | undefined;
      let errorProviderSource: string | undefined;
      let hasTopLevelAssistantResponseForTurn = false;
      let turnStore = sessionStateStoreRef.current;
      try {
        if (shouldRunAgentQuery) {
          if (isSlashPrompt && !startupReadinessSatisfied) {
            const ready = await waitForStartupReadiness();
            if (!ready) {
              return;
            }
          }
          const querySessionId = config.getSessionId();
          const pendingHydration =
            getPendingSessionUsageHydration(querySessionId);
          if (pendingHydration) {
            await pendingHydration;
          }
          if (signal.aborted || config.getSessionId() !== querySessionId) {
            return;
          }
          await waitForRequestConfig();
          await config.getProcessPermissionManager()?.getManagedPolicy().whenReady?.();
          const restriction = config.getPermissionModeRestriction(
            config.getPermissionMode(),
          );
          if (restriction) throw new PermissionModeUnavailableError(restriction);
          turnStore = sessionStateStoreRef.current;
          // Per-query slash-command frontmatter overrides (e.g. a skill that
          // pins `model:`/`effort:`) flow through as the request's
          // requestedModel / reasoningEffort and are applied by select.
          // モデルや推論強度を固定するスキルなど、スラッシュコマンドの frontmatter から来る呼び出しごとの上書きを requestedModel と reasoningEffort として渡し、select が適用する。
          const effectiveEffort = parseReasoningEffortLevel(
            processedOverrides.effort,
          );
          // Raw TUI input has not entered the transcript yet, so represent that
          // pending message exactly as the agent loop will and apply the shared
          // rule to it directly — the same origin/meta/input-mode/tool-result
          // checks every other host goes through. Once input processing has
          // appended the message, look it up in the transcript instead.
          // 生の TUI 入力はまだ履歴にないため、エージェントループと同じ形式の保留メッセージを作り、他のホストと同じく出所、メタ情報、入力モード、ツール結果を直接確認する。
          // 入力処理がメッセージを履歴に追加した後は、履歴から取得する。
          const isTaskTriggeringInput = didProcessInput
            ? isTaskTriggeringPrompt(messagesRef.current, userMessageUuid)
            : isHumanTaskInputMessage(
                createUserMessage(
                  typeof queryPrompt === 'string'
                    ? queryPrompt
                    : queryPrompt.map(modelInputToTranscriptBlock),
                  {
                    origin: { kind: 'human' },
                    isMeta: options?.isMeta,
                    humanInput:
                      effectiveCommandMode === 'prompt' ||
                      effectiveCommandMode === 'bash'
                        ? {
                            text: promptText,
                            mode: effectiveCommandMode,
                          }
                        : undefined,
                  },
                ),
              );
          const taskTrigger = isTaskTriggeringInput
            ? 'user_prompt'
            : 'continuation';
          // Forward request overrides; select reads the session model defaults.
          // リクエスト固有の上書きを渡す。
          // セッションの既定モデルは select が参照する。
          if (!signal.aborted)
            consumeCommandContinuations(options?.queuedCommands ?? []);
          // 【補足】core の query()（エージェントループ）に渡すオプション一式。主なもの:
          // - prompt / messages: 今回の入力と会話履歴（messagesRef.current を直接渡し、ループ内で追記される）
          // - resolveSystemPrompt / toolRegistry / toolExecutor: システムプロンプトとツール
          // - compressionPipeline / onCompressionCompleted: 自動圧縮とその後処理
          // - hookCoordinator / attachmentCtx: フックとリマインダー添付
          // - signal: Esc で中断するための AbortSignal
          // 末尾の `satisfies Parameters<typeof query>[0]` は「query の第 1 引数の型に合うか」をコンパイル時に検査する構文
          // （型を広げずに検査だけする。Java には直接の対応がない）。
          const loopOptions = {
            turnHookFactories: config.turnHookFactories,
            businessInfo: turnBusinessInfo,
            prompt: queryPrompt,
            sessionId: config.getSessionId(),
            sourceSessionId: runtimeSourceSessionIdRef.current,
            signal,
            // Awaited here (inside the turn-tracking try) so an unready
            // registry waits for base readiness instead of crashing the
            // submission before the turn lifecycle is armed.
            // ターンの進行を管理する try の内側で待つ。
            // レジストリがまだ準備できていなくても、ターンの管理が始まる前に送信が例外終了せず、基本の準備完了を待てる。
            resolveSystemPrompt: await resolveTurnSystemPrompt(signal),
            promptId,
            preallocatedRequestSetId: requestSetId,
            requestPreparationTiming,
            userMessageSubmittedAtMs:
              taskTrigger === 'user_prompt'
                ? userMessageSubmittedAtMs
                : undefined,
            toolRegistry,
            toolExecutor: config.getToolExecutor(),
            maxTurns,
            messages: messagesRef.current,
            initialInputAttachments: pendingDurableInputAttachments,
            isAttachmentCommitted: (message) =>
              messagesRef.current.some(
                (candidate) => candidate.uuid === message.uuid,
              ),
            permissionMode: config.getPermissionMode(),
            repeatedToolCallAllowedKeys: repeatedToolCallAllowedKeysRef.current,
            querySource: 'tui',
            allowedTools: processedOverrides.allowedTools,
            commandInvocationId,
            userMessage: userMessageMetadata,
            isMeta: options?.isMeta,
            hookCoordinator: hookCoordinatorRef.current,
            sessionStateStore: turnStore ?? undefined,
            compressionPipeline: compressionPipelineRef.current,
            onCompressionCompleted: (prior, next) =>
              applyPostCompact(prior, next, buildPostCompactCallbacks()),
            onCacheSafeSnapshot: (snapshot) => {
              lastCacheSafeQuerySnapshotRef.current = snapshot;
            },
            config,
            attachmentCtx: attachmentCtxRef.current ?? undefined,
            startupMemoryContext: createStartupMemoryContext(config),
            skipInitialUserMessage: didProcessInput,
            skipBeforeHook: didProcessInput,
            stopHookActive: options?.stopHookActive,
            taskTrigger,
            eventBus: queryEventRuntime,
          } satisfies Parameters<typeof query>[0];
          hasRunAgentQueryRef.current = true;
          // 【補足】query() は非同期ジェネレーター（AsyncGenerator）で、Java の Iterator を非同期にしたもの。
          // generator.next() を await するたびにイベント（ストリームの差分、アシスタントメッセージ、ツール結果、添付など）が 1 つ届き、
          // done=true になると戻り値（Terminal）が得られる。ここではイベントの種類ごとに:
          //   - request_start / stream_event / assistant_block → 実行中表示（runtimeProjection）を更新
          //   - assistant / user(tool_result) / attachment → 表示更新、Stop フック結果の集計、割り込み入力の表示
          //   - それ以外の永続的なメッセージ → 会話履歴に追加し、使用量を記録し、トランスクリプトに書き込む
          // トランスクリプト書き込みに失敗したらターンを中断するが、ループの中止処理は最後まで流して実行済みのツール結果を残す。
          // sessionIdContext.run() は AsyncLocalStorage（Java の ThreadLocal に近い）で現在のセッション ID を伝搬させる。
          terminal = await sessionIdContext.run(
            config.getSessionId(),
            async () => {
              const generator = query({
                ...loopOptions,
                querySelection:
                  processedOverrides.model !== undefined ||
                  effectiveEffort !== undefined
                    ? {
                        key: processedOverrides.model,
                        config: { reasoning: { effort: effectiveEffort } },
                      }
                    : undefined,
              });
              let persistenceFailed = false;
              let result: IteratorResult<QueryEvent, Terminal> | undefined;
              let consumerFailure: { error: unknown } | undefined;
              try {
                result = await generator.next();

                while (!result.done) {
                  const event: QueryEvent = result.value;
                  const isChildScoped = isChildScopedQueryEvent(event);
                  if (
                    !isChildScoped &&
                    event.type === 'assistant' &&
                    event.isApiErrorMessage
                  ) {
                    errorProviderSource = event.modelError?.providerSource;
                  }
                  switch (event.type) {
                    // 【補足】子（サブエージェント）由来のイベントは isChildScoped で区別し、メイン会話の表示や履歴には反映しない。
                    case 'request_start':
                      clearActiveModelQueue();
                      runtimeProjectionRef.current.handleRequestStart();
                      break;
                    case 'stream_event':
                      if (!isChildScoped) {
                        runtimeProjectionRef.current.handleStreamEvent(
                          event.event,
                        );
                      }
                      break;
                    case 'assistant_block':
                      runtimeProjectionRef.current.handleAssistantBlock(
                        event.message,
                        event.index,
                      );
                      break;
                    case 'result_text_reset':
                      // Internal aggregation marker; it is not a durable message.
                      // 内部の集計用マーカーであり、メッセージとしては永続化しない。
                      break;
                    case 'error_notification':
                      break;
                    default: {
                      if (
                        event.type === 'assistant' &&
                        !isChildScoped &&
                        !event.isApiErrorMessage
                      ) {
                        if (event.isContentFilteredMessage) {
                          const text = extractText(
                            event.message.content,
                          ).trim();
                          if (text) {
                            addItemRef.current(
                              { type: MessageType.ERROR, text },
                              Date.now(),
                              // The marked assistant is the durable transcript
                              // representation for this error.
                              // このエラーは、マーカー付きのアシスタントメッセージが保存履歴上の記録になる。
                              true,
                            );
                          }
                        } else {
                          if (
                            isTitleEligibleAssistantMessage(event as Message)
                          ) {
                            hasTopLevelAssistantResponseForTurn = true;
                          }
                          runtimeProjectionRef.current.handleAssistantMessage(
                            event.message,
                          );
                        }
                      } else if (
                        event.type === 'user' &&
                        !isChildScoped &&
                        Array.isArray(event.message.content)
                      ) {
                        const toolUseIds = (
                          event.message.content as Array<{
                            type: string;
                            tool_use_id?: string;
                          }>
                        )
                          .filter(
                            (block) =>
                              block.type === 'tool_result' &&
                              !!block.tool_use_id,
                          )
                          .map((block) => block.tool_use_id!);
                        runtimeProjectionRef.current.handleToolResultMessage(
                          event,
                        );
                        runtimeProjectionRef.current.markToolResultsSubmitted(
                          toolUseIds,
                        );
                      } else if (
                        event.type === 'attachment' &&
                        !isChildScoped
                      ) {
                        const att = getHookAttachment(event.attachment);
                        if (att) {
                          const acc = stopHookAccRef.current;
                          if (isStopHookEvent(att.hookEvent) && acc) {
                            if (att.type === 'hook_non_blocking_error') {
                              acc.hookErrors.push(
                                att.stderr || `Exit code ${att.exitCode}`,
                              );
                            } else if (
                              att.type === 'hook_error_during_execution'
                            ) {
                              acc.hookErrors.push(att.content);
                            } else if (att.type === 'hook_blocking_error') {
                              acc.hookErrors.push(
                                att.blockingError.blockingError,
                              );
                            } else if (
                              att.type === 'hook_stopped_continuation'
                            ) {
                              acc.preventedContinuation = true;
                              acc.stopReason = att.message;
                            }
                          }
                          renderHookAttachmentToHistory(
                            att,
                            addItemRef.current,
                          );
                        }
                      }
                      // Render mid-turn user interjections during streaming
                      // ストリーミング中に追加されたユーザー入力をその場に表示する。
                      if (
                        event.type === 'attachment' &&
                        !isChildScoped &&
                        event.attachment?.type === 'queued_command' &&
                        (!event.attachment['isMeta'] ||
                          isPeerQueuedCommand(event.attachment))
                      ) {
                        const text = extractQueuedCommandText(
                          event.attachment['prompt'],
                        );
                        if (text) {
                          const item = buildQueuedCommandHistoryItem(
                            event.attachment,
                            text,
                          );
                          if (item) addItemRef.current(item);
                        }
                      }
                      const isQueueStatusEvent = isModelQueueStatusEvent(event);
                      if (isQueueStatusEvent && !isChildScoped) {
                        const { modelQueue, didUpdate } =
                          updateActiveModelQueue(
                            event,
                            currentModelQueueRef,
                            setActiveModelQueue,
                          );
                        if (didUpdate) {
                          if (modelQueue.status === 'ready') {
                            scheduleReadyModelQueueClear();
                          } else {
                            clearReadyModelQueueTimer();
                          }
                        }
                      }
                      if (
                        !isChildScoped &&
                        !isQueueStatusEvent &&
                        event.type !== 'command_lifecycle'
                      ) {
                        if (event.type === 'assistant') {
                          clearActiveModelQueue();
                        }
                        // 【補足】同じ UUID のメッセージがすでに履歴にあれば（入力処理で追加済みの添付など）二重に追加・記録しない。
                        const isAlreadyInRuntimeHistory =
                          isDuplicateRuntimeMessage(event);
                        if (isAlreadyInRuntimeHistory) {
                          markRawInputAttachmentDelivered(event);
                        }
                        if (!isAlreadyInRuntimeHistory) {
                          messagesRef.current.push(event);
                          markRawInputAttachmentDelivered(event);
                          if (
                            event.type === 'assistant' &&
                            event.message.usage &&
                            turnStore
                          ) {
                            recordSessionUsageInMemory(
                              turnStore,
                              event.message.usage,
                            );
                          }
                          if (persistenceFailed) {
                            pendingTranscriptRecordsRef.current.push({
                              sessionId: config.getSessionId(),
                              message: event,
                              reason: 'write_failed',
                            });
                          } else {
                            try {
                              await recordMessage(event, true);
                            } catch (error) {
                              // Stop further inference/tools, but drain the query's
                              // cancellation path so already executed tool results
                              // are retained rather than silently lost on return().
                              // 以降の推論とツール実行は止めつつ、クエリの中止処理は最後まで進める。
                              // return() で打ち切って実行済みのツール結果を失うのを防ぐ。
                              persistenceFailed = true;
                              turnAbortController.abort();
                              addItemRef.current(
                                {
                                  type: MessageType.ERROR,
                                  text: formatTuiApiError(error),
                                },
                                Date.now(),
                                true,
                              );
                            }
                          }
                        }
                      }
                      break;
                    }
                  }

                  try {
                    onCoreEventRef.current?.(event);
                  } catch {
                    // Input event subscribers must not break local execution
                    // 入力イベントの購読者でエラーが起きても、ローカル実行を止めない。
                  }
                  result = await generator.next();
                }

                if (result.done) {
                  return result.value;
                }

                return undefined;
              } catch (error) {
                consumerFailure = { error };
                throw error;
              } finally {
                // 【補足】ループが最後まで進まずに抜けた（例外・早期 return）場合は、ジェネレーターを明示的に閉じて
                // query() 側の finally（後片付け）を実行させる。消費側の例外なら generator.throw() でループ側にも伝える。
                if (!result?.done) {
                  try {
                    if (consumerFailure)
                      await generator.throw(consumerFailure.error);
                    else await generator.return(undefined as never);
                  } catch (error) {
                    if (!consumerFailure)
                      runLogger.debug(
                        '[TUI] Failed to close Agent Loop:',
                        error,
                      );
                  }
                }
              }
            },
          );

          runtimeProjectionRef.current.flushPendingToHistory({
            skipEmptyAssistant: true,
          });

          // 【補足】ループ終了後、ストリーミング中に表示していた途中経過を確定した履歴項目として書き出し、
          // Stop フックのエラー・継続阻止などの集計結果があれば要約行を表示する。
          const stopAcc = stopHookAccRef.current;
          if (stopAcc) {
            const summaryItem = buildStopHookSummaryHistoryItem(stopAcc);
            if (summaryItem) addItemRef.current(summaryItem);
            stopHookAccRef.current = null;
          }

          if (terminal?.reason === 'error' && terminal.error) {
            // Suppress error display for user-initiated cancellations
            // ユーザーが取り消した場合は、エラーとして表示しない。
            const errMsg =
              terminal.error instanceof Error
                ? terminal.error.message
                : String(terminal.error);
            const isAbort =
              (terminal.error instanceof Error &&
                terminal.error.name === 'AbortError') ||
              errMsg.includes('operation was aborted') ||
              errMsg.includes('operation was canceled') ||
              errMsg.includes('Request cancelled');
            if (isAbort) {
              runtimeProjectionRef.current.recordTurnEnd('cancelled');
            } else {
              const text = formatTuiApiError(
                terminal.error,
                errorProviderSource,
              );
              runtimeProjectionRef.current.recordTurnEnd({ error: text });
              addItemRef.current(
                {
                  type: MessageType.ERROR,
                  text,
                  ...(terminal.modelStopReason === 'refusal'
                    ? { excludedFromContext: true }
                    : {}),
                },
                Date.now(),
                // The query stream already persisted a structured synthetic
                // API error. Avoid writing a second system/error transcript
                // record for the same failure.
                // クエリのストリーム側で合成した構造化 API エラーを保存済みなので、同じ失敗を再びシステムエラーとして履歴に書かない。
                true,
              );
            }
          }

          if (terminal?.reason === 'abort') {
            runtimeProjectionRef.current.recordTurnEnd('cancelled');
          }

          // 【補足】最大ターン数に達して止まった場合は、履歴は保持されていることと続け方を警告として表示する。
          if (terminal?.reason === 'max_turns' && maxTurns !== undefined) {
            addItemRef.current(
              {
                type: MessageType.WARNING,
                text: `Reached the ${maxTurns}-turn limit for this run. Conversation history and tool results are preserved; type "continue" or enter another instruction to keep working.`,
              },
              Date.now(),
            );
          }

          if (terminal) {
            // 【補足】正常にターンが終わったときだけ、次のプロンプト候補を生成する。
            if (terminal.reason === 'end_turn' && shouldRunAgentQuery) {
              generatePromptSuggestionsForTurn(
                queryId,
                promptId,
                requestSetId,
                signal,
                turnBusinessInfo,
                terminal,
              );
            }
          }
        } else {
          runtimeProjectionRef.current.flushPendingToHistory({
            skipEmptyAssistant: true,
          });
        }
      } catch (err) {
        runtimeProjectionRef.current.flushPendingToHistory();

        // Suppress error display for user-initiated cancellations
        // ユーザーが取り消した場合は、エラーとして表示しない。
        const isAbort =
          (err instanceof Error && err.name === 'AbortError') ||
          (err instanceof Error &&
            (err.message.includes('operation was aborted') ||
              err.message.includes('operation was canceled') ||
              err.message.includes('Request cancelled')));
        if (isAbort) {
          runtimeProjectionRef.current.recordTurnEnd('cancelled');
        } else {
          const errorMessage = err instanceof Error ? err.message : String(err);
          const text = formatTuiApiError(err);
          runtimeProjectionRef.current.recordTurnEnd({ error: text });
          addItemRef.current({ type: MessageType.ERROR, text });
          if (err instanceof PermissionModeUnavailableError) {
            try {
              onCoreEventRef.current?.({
                type: 'error_notification',
                error_type: 'submission_failed',
                message: text,
                timestamp: new Date().toISOString(),
              });
            } catch {
              // Never break the local loop for remote sync failures
              // リモート同期の失敗でローカルの実行ループを止めない。
            }
          }
          runLogger.warn(
            'Tool call error in useLocalTuiSessionOrchestrator:',
            err instanceof Error ? (err.stack ?? err.message) : errorMessage,
          );
        }
      } finally {
        // 【補足】ターン終了時の後片付け（成功・失敗・中断のいずれでも実行）:
        // 未使用のコマンド継続情報の破棄、モデルに届かなかった添付の差分状態の巻き戻し、使用量の保存、
        // このターンが所有する AbortController と表示状態の解放、ターン完了通知、AI タイトル生成の判定と予約。
        discardCommandContinuations(options?.queuedCommands ?? []);
        restoreRawInputDeltaState?.([...deliveredRawInputAttachments]);
        if (turnStore) {
          await flushSessionUsage(turnStore).catch((err) =>
            runLogger.warn(
              '[useLocalTuiSessionOrchestrator] Failed to flush session usage',
              { error: err },
            ),
          );
        }
        if (abortControllerRef.current === turnAbortController) {
          abortControllerRef.current = null;
        }
        if (projectionTurnOwnerRef.current === turnAbortController) {
          projectionTurnOwnerRef.current = null;
          runtimeProjectionRef.current.finishTurn();
          clearActiveModelQueue();
        }
        try {
          onTurnCompleteRef.current?.();
        } catch {
          // Input event subscribers must not break local execution
          // 入力イベントの購読者でエラーが起きても、ローカル実行を止めない。
        }

        // 【補足】「中断されず、正常終了し、トップレベルのアシスタント応答があった」ターンだけをタイトル生成のカウントに含める。
        const isSuccessfulTurn =
          terminal?.reason === 'end_turn' &&
          !turnCancelledRef.current &&
          !signal.aborted &&
          hasTopLevelAssistantResponseForTurn;
        const committedAiTitlePromptCount = commitAiTitleCadenceForTurn(
          pendingAiTitlePromptCount,
          isSuccessfulTurn,
        );
        if (committedAiTitlePromptCount !== null) {
          aiTitlePromptCountRef.current = committedAiTitlePromptCount;
        }
        if (committedAiTitlePromptCount !== null && aiTitleOptionsForTurn) {
          scheduleAiTitleCheck({
            ...aiTitleOptionsForTurn,
            waitForInFlight: committedAiTitlePromptCount === 1,
            businessInfo: turnBusinessInfo,
          });
        }
      }
    },
    [
      awaitSessionStartHooks,
      buildPostCompactCallbacks,
      clearActiveModelQueue,
      clearReadyModelQueueTimer,
      config,
      createLocalTurnPromptResolver,
      ensureAttachmentContext,
      generatePromptSuggestionsForTurn,
      getPendingSessionUsageHydration,
      maxTurns,
      isDuplicateRuntimeMessage,
      isCommandStyleInput,
      isSlashCommandInput,
      onBashCommand,
      onBridgeSlashCommand,
      onCancelSubmit,
      onSlashCommand,
      onStartupWaitingChange,
      queryEventRuntime,
      recordMessage,
      recoverTranscriptWriterForPendingRecords,
      respondToBashCommands,
      runtimeProjectionRef,
      scheduleAiTitleCheck,
      scheduleReadyModelQueueClear,
    ],
  );

  // Keep submission-wide settlement outside the input pipeline so early exits
  // are covered without nesting every existing preparation and execution path.
  // 入力処理の外側で送信全体の終了を扱う。
  // 早期終了も含めながら、準備や実行の既存経路をすべて入れ子にするのを避ける。
  // 【補足】submitQuery: 送信 1 回分の AbortController と requestSetId を作り、executeSubmitQuery を実行する外側のラッパー。
  // executeSubmitQuery 内のどこで例外が出ても、ここでエラー表示と表示状態の後片付けをまとめて行う。
  // 権限モードがポリシーで禁止されていた場合（PermissionModeUnavailableError）は外部にも送信失敗を通知する。
  const submitQuery = useCallback(
    async (userQuery: PartListUnion, options?: SubmitQueryOptions) => {
      const submittedAtMs = performance.now();
      const abortController = new AbortController();
      const requestSetId = randomUUID();
      let policyRejected = false;
      try {
        await executeSubmitQuery(userQuery, options, {
          submittedAtMs,
          abortController,
          requestSetId,
        });
      } catch (error) {
        runLogger.warn('tui.submit.failed', error);
        if (!abortController.signal.aborted && !isAbortError(error)) {
          const message = formatTuiApiError(error);
          runtimeProjectionRef.current.recordTurnEnd({ error: message });
          if (error instanceof PermissionModeUnavailableError) {
            policyRejected = true;
            addItemRef.current({ type: MessageType.ERROR, text: message });
            try {
              onCoreEventRef.current?.({
                type: 'error_notification',
                error_type: 'submission_failed',
                message,
                timestamp: new Date().toISOString(),
              });
            } catch {
              // Never break the local loop for remote sync failures
              // リモート同期の失敗でローカルの実行ループを止めない。
            }
          } else {
            addItemRef.current(
              { type: MessageType.ERROR, text: message },
              Date.now(),
              true,
            );
          }
        }
      } finally {
        discardCommandContinuations(options?.queuedCommands ?? []);
        if (abortControllerRef.current === abortController) {
          abortControllerRef.current = null;
          if (projectionTurnOwnerRef.current === abortController) {
            projectionTurnOwnerRef.current = null;
          }
          runtimeProjectionRef.current.finishTurn();
          clearActiveModelQueue();
          stopHookAccRef.current = null;
        }
        if (policyRejected) {
          try {
            onTurnCompleteRef.current?.();
          } catch {
            // Never break the local loop for remote sync failures
            // リモート同期の失敗でローカルの実行ループを止めない。
          }
        }
      }
    },
    [
      clearActiveModelQueue,
      executeSubmitQuery,
      runtimeProjectionRef,
    ],
  );

  // 【補足】ユーザーが入力欄から送信したときの入口。入力処理パイプラインを使い（useInputProcessor: true）、
  // AI タイトル生成のカウント対象にする。プログラムから送るプロンプト（/goal など）は submitQuery を直接使う。
  const submitUserInput = useCallback(
    async (input: string, options?: SubmitUserInputOptions) => {
      await submitQuery(input, {
        hideFromDisplay: options?.hideFromDisplay,
        userMessage: options?.userMessage,
        contentBlocks: options?.contentBlocks,
        pastedContents: options?.pastedContents,
        commandMode: options?.commandMode,
        queuedCommands: options?.queuedCommands,
        suppressWorkflowKeyword: options?.suppressWorkflowKeyword,
        countTowardsAiTitleCadence: true,
        useInputProcessor: true,
      });
    },
    [submitQuery],
  );

  // 【補足】Esc などでの中断処理。実行中（応答中・確認待ち）または中断可能な処理がある場合に、
  // AbortController を abort し、実行中のツール呼び出しとターン表示をキャンセルし、入力欄へフォーカスを戻す。
  // 二重に中断しないよう turnCancelledRef で 1 回に限定する。
  const cancelOngoingRequest = useCallback(() => {
    const streamingState = runtimeProjectionRef.current.getStreamingState();
    const hasAbortableOperation =
      abortControllerRef.current !== null &&
      !abortControllerRef.current.signal.aborted;
    const shouldCancelProjection =
      streamingState === StreamingState.Responding ||
      streamingState === StreamingState.WaitingForConfirmation;
    if (!shouldCancelProjection && !hasAbortableOperation) {
      return;
    }
    if (turnCancelledRef.current) return;
    turnCancelledRef.current = true;

    if (!abortControllerRef.current) {
      abortControllerRef.current = new AbortController();
    }
    abortControllerRef.current.abort();
    if (shouldCancelProjection) {
      runtimeProjectionRef.current.cancelAllToolCalls(
        abortControllerRef.current.signal,
      );
      runtimeProjectionRef.current.cancelTurn();
    }
    onCancelSubmit(false);
    focusMachine?.focusChat();

    // A user interrupt has to stop the goal loop too, not just the in-flight
    // request. Leaving the goal Active means the Stop hook keeps denying
    // stops, so the very next message silently restarts the loop and burns
    // the turns the user thought they had just stopped.
    // ユーザーが割り込んだら、実行中のリクエストと目標ループの両方を止める。
    // 目標を Active のままにすると Stop フックが停止を拒み続け、次のメッセージでユーザーが止めたつもりのループが再開してターンを消費してしまう。
    const goalManager = config.getGoalManager();
    if (goalManager.isGoalActive) {
      void goalManager
        .pauseForInterrupt({
          triggerSource: 'user_interrupt',
          reason: 'user_interrupt',
        })
        .then(({ value: paused }) => {
          if (!paused) return;
          // Same teardown as `/goal pause`: refresh the tool schema cache
          // after the state change.
          // /goal pause と同様に、状態変更の後でツールスキーマのキャッシュを更新する。
          config.getToolRegistry().invalidateSchemaCache();
          addItem(
            {
              type: MessageType.INFO,
              text: `Goal paused: ${
                goalManager.getGoal()?.objective ?? 'unknown'
              }. Use /goal resume to continue.`,
            },
            Date.now(),
          );
        });
    }
  }, [onCancelSubmit, runtimeProjectionRef, focusMachine, config, addItem]);

  const handlePermissionModeChange = useCallback(
    async (_newPermissionMode: PermissionMode) => {
      // Nothing to do. The module re-runs every pending check when the mode
      // changes and pushes the new verdict to the prompt that raised it, so an
      // allow or a deny clears itself and an ask stays. This used to approve the
      // queue by hand under Yolo, which meant keeping the list of prompts that
      // survive Yolo in a second place.
      //
      // Kept rather than removed: AppContainer takes this and the remote
      // controller's handler through one slot, and the remote one applies the
      // mode itself.
      // ここでの追加処理は不要。
      // モードが変わると権限モジュールが保留中の判定をすべて再実行し、元の確認画面へ結果を渡す。
      // 許可・拒否になったものは消え、確認が必要なものだけが残る。
      // 以前は Yolo のキューをここで手動承認しており、引き続き確認が必要な項目を二重管理していた。
      // AppContainer がローカルとリモートで同じハンドラーの入口を使い、リモート側はモードの適用も行うため、入口自体は残す。
    },
    [],
  );

  // 【補足】外部インポート承認ダイアログでの選択を処理する。
  // - 常に承認: プロジェクト設定に承認を保存（失敗したら何もしない）
  // - 今回だけ承認: そのまま進む
  // - 拒否: 同じ組み合わせを再表示しないよう fingerprint を覚えてダイアログを閉じる
  // 承認した場合はメモリマネージャーに外部インポートを解決（読み込み）させる。
  const handleExternalImportApproval = useCallback(
    (result: ExternalImportApprovalResult) => {
      const currentFingerprint = getExternalImportFingerprint(
        externalImportApprovalState.pendingImports,
      );
      switch (result.choice) {
        case ExternalImportApprovalChoice.ALWAYS_APPROVE:
          dismissedExternalImportFingerprintRef.current = null;
          {
            const projectRoot = config.getSessionArtifactProjectRoot();
            const sessionSettings = config.getLoadedSettings();
            if (
              !approveExternalImportsForProject(projectRoot, sessionSettings)
            ) {
              return;
            }
          }
          break;
        case ExternalImportApprovalChoice.APPROVE:
          dismissedExternalImportFingerprintRef.current = null;
          break;
        case ExternalImportApprovalChoice.REJECT:
          dismissedExternalImportFingerprintRef.current = currentFingerprint;
          setExternalImportApprovalState(EMPTY_EXTERNAL_IMPORT_STATE);
          return;
        default:
          break;
      }

      setExternalImportApprovalState(EMPTY_EXTERNAL_IMPORT_STATE);
      const memoryManager = config.getMemoryContextManager();
      if (memoryManager) {
        memoryManager.resolveExternalImports().catch((err: unknown) => {
          runLogger.log(
            'warn',
            `Failed to resolve external imports: ${String(err)}`,
          );
        });
      }
    },
    [config, externalImportApprovalState.pendingImports],
  );

  // 【補足】会話履歴を直接読み書きするための関数（スラッシュコマンド等から使われる）。
  const getMessages = useCallback(() => messagesRef.current, []);
  const setMessages = useCallback((updater: (prev: Message[]) => Message[]) => {
    messagesRef.current = updater(messagesRef.current);
  }, []);

  // 【補足】このフックが外部（AppContainer やスラッシュコマンド）に公開する操作と状態の一覧。
  // 型は localSession.shared.ts の LocalTuiSessionOrchestratorResult。
  const runtime = {
    dispose,
    submitUserInput,
    submitQuery,
    cancelOngoingRequest,
    handlePermissionModeChange,
    replaceMessages,
    rewindConversation,
    queueHookContext,
    recordSupplementaryHistoryItem,
    recordMessage,
    runManualCompress,
    ensurePromptBuildResult,
    refreshContextTokenCount,
    toolRegistry: rootToolRegistry,
    clearAssemblerCache: () => clearSessionPromptCaches(config),
    rewindFiles,
    getIsResponding: () =>
      runtimeProjectionRef.current.getStreamingState() !== StreamingState.Idle,
    getConversationMessages: () => [...messagesRef.current],
    getMessages,
    setMessages,
    externalImportApprovalState,
    handleExternalImportApproval,
    ensureAiTitle: scheduleAiTitleCheck,
    activeModelQueue,
  };
  // The existing native owner commits its sources. The UI never builds SessionState.
  // 既存のネイティブの管理側が情報源を確定し、画面側では SessionState を組み立てない。
  // 【補足】毎回の描画後（DOM 反映直後、useEffect より先）に、外部公開用アダプターが参照する情報源を最新に更新し、
  // アダプターに同期させる。依存配列が無いので描画のたびに実行される。
  // `get projection()` はゲッターで、参照されるたびに最新の runtimeProjection を返す。
  useLayoutEffect(() => {
    sessionSourceRef.current = {
      config,
      changeModel: options.changeModel,
      runtime,
      model,
      get projection() {
        return runtimeProjectionRef.current;
      },
      settings: options.settings,
      history: options.displayHistory,
      get displayPendingHistory() {
        return options.getDisplayPendingHistory?.();
      },
      setSystemPrompt: options.setSystemPrompt,
      setAppendSystemPrompt: options.setAppendSystemPrompt,
      permissionQueue: options.permissionQueue,
      isReadyForInput: options.isReadyForSessionInput ?? (() => false),
      isClosed: () => isUnmountedRef.current,
      restoreSession: options.restoreSession,
      systemPromptOverride,
      appendSystemPrompt,
    };
    sessionOwner.adapter?.sync();
  });
  return { ...runtime, getSession };
}

// 【補足】以下はファイル内部のヘルパー関数群。
// extractInputContentBlocks: ユーザー入力（PartListUnion: Gemini SDK 形式のパーツ）と貼り付け画像から、
// 外部へ通知する入力イベント用のコンテンツブロックを作る。画像が 1 つも無ければ undefined（テキストだけなら不要）。
function extractInputContentBlocks(
  content: PartListUnion,
  pastedContents?: Record<number, PastedContent>,
): ModelInputContentBlock[] | undefined {
  const blocks = partListUnionToMirrorContentBlocks(content);
  const pastedImageBlocks = pastedContents
    ? pastedContentsToMirrorImageBlocks(pastedContents, partToString(content))
    : [];
  const contentBlocks = [...blocks, ...pastedImageBlocks];
  return contentBlocks.some((block) => block.type === 'image')
    ? contentBlocks
    : undefined;
}

// 【補足】文字列・単一パーツ・パーツ配列のいずれでも受け取り、ModelInputContentBlock の配列に正規化する。
function partListUnionToMirrorContentBlocks(
  content: PartListUnion,
): ModelInputContentBlock[] {
  if (content == null) {
    return [];
  }
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : [];
  }
  const parts = Array.isArray(content) ? content : [content];
  return parts
    .map(partToMirrorContentBlock)
    .filter((block): block is ModelInputContentBlock => block !== null);
}

// 【補足】1 つのパーツを変換する。text ブロック、image ブロック、Gemini 形式の inlineData（base64 画像）に対応し、
// それ以外は null（捨てる）。mimeType が無ければ image/png とみなす。
function partToMirrorContentBlock(
  part: unknown,
): ModelInputContentBlock | null {
  if (typeof part === 'string') {
    return { type: 'text', text: part };
  }
  if (part == null || typeof part !== 'object') {
    return null;
  }
  const record = part as Record<string, unknown>;
  const text = record['text'];
  if (record['type'] === 'text' && typeof text === 'string') {
    return { type: 'text', text };
  }
  if (record['type'] === 'image' && isImageSource(record['source'])) {
    return { type: 'image', source: record['source'] };
  }
  const inline = record['inlineData'];
  if (inline == null || typeof inline !== 'object') {
    return null;
  }
  const inlineRecord = inline as Record<string, unknown>;
  const inlineData = inlineRecord['data'];
  if (typeof inlineData !== 'string') {
    return null;
  }
  const inlineMimeType = inlineRecord['mimeType'];
  return {
    type: 'image',
    source: {
      type: 'base64',
      mediaType:
        typeof inlineMimeType === 'string' ? inlineMimeType : 'image/png',
      data: inlineData,
    },
  };
}

// 【補足】貼り付け内容から画像ブロックを作る。並び順は「本文中のプレースホルダーに現れた順」→
// 「本文に出てこない残りの画像を ID 昇順」。中身が空の画像は除く。
function pastedContentsToMirrorImageBlocks(
  pastedContents: Record<number, PastedContent>,
  promptText: string,
): ModelInputContentBlock[] {
  const filtered = filterOrphanedImages(pastedContents, promptText);
  const placeholderIds = parseImagePlaceholderIds(promptText);
  const ids = [
    ...placeholderIds.filter(
      (id) => filtered[id]?.type === 'image' && filtered[id].content.length > 0,
    ),
    ...Object.keys(filtered)
      .map((id) => Number(id))
      .filter(
        (id) =>
          filtered[id]?.type === 'image' &&
          filtered[id].content.length > 0 &&
          !placeholderIds.includes(id),
      )
      .sort((a, b) => a - b),
  ];
  return ids.map((id) => {
    const image = filtered[id];
    return {
      type: 'image',
      source: {
        type: 'base64',
        mediaType: image.mediaType ?? 'image/png',
        data: image.content,
      },
    };
  });
}

// 【補足】型ガード関数（戻り値型 `source is ...`）。true を返すと、呼び出し側で source がその型として扱われる。
// base64（mediaType と data が文字列）か url（url が文字列）の形式なら画像ソースとみなす。
function isImageSource(source: unknown): source is ModelImageBlock['source'] {
  if (source == null || typeof source !== 'object') {
    return false;
  }
  const record = source as Record<string, unknown>;
  const mediaType = record['mediaType'];
  const data = record['data'];
  const url = record['url'];
  if (
    record['type'] === 'base64' &&
    typeof mediaType === 'string' &&
    typeof data === 'string'
  ) {
    return true;
  }
  return record['type'] === 'url' && typeof url === 'string';
}

// 【補足】未承認の外部インポート一覧から、順序に依存しない識別文字列（fingerprint）を作る。
// ユーザーが拒否した組み合わせと同じかを判定し、同じダイアログを繰り返し表示しないために使う。
function getExternalImportFingerprint(
  pendingImports: ReadonlyArray<
    ExternalImportApprovalState['pendingImports'][number]
  >,
): string {
  return pendingImports
    .map(
      (item) => `${item.sourceFile}\n${item.importPath}\n${item.resolvedPath}`,
    )
    .sort()
    .join('\n---\n');
}
