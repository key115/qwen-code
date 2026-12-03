/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ModelMessage,
  ModelStreamEvent,
  ModelInputContentBlock,
  BlockedExternalImport,
  FileHistorySnapshot,
  FileHistoryRewindResult,
  Message,
  PastedContent,
  HookEventName,
  PendingHookOutput,
  PromptBuildResult,
  PermissionMode,
  CommandMode,
  QueuedCommand,
  UserShellCommandOutcome,
  ConversationRewindPlan,
} from '@qwen-code/core';
import type { PartListUnion } from '@google/genai';
import {
  type HistoryItemWithoutId,
  type ModelQueueProps,
  StreamingState,
} from '../types.js';
import type { ExternalImportApprovalResult } from '../components/ExternalImportApprovalDialog.js';
import type {
  TrackedToolCall,
  TrackedWaitingToolCall,
} from './useToolScheduler.js';

// 【補足】このファイルの役割: ローカル TUI セッション（ターミナル UI 上で動く 1 つの会話）に関する
// 共有の型・定数をまとめた「型定義専用」に近いファイル。循環参照を避けるため、実装を持つ
// useLocalTuiSessionOrchestrator.ts（セッション全体の司令塔フック）や useRuntimeProjection.ts
// （LLM の応答ストリームを UI 履歴へ反映するフック）から型だけを切り出している。
// - 主な利用元: AppContainer.tsx、session/localTuiSessionAdapter.ts、slashCommandProcessor.ts、
//   useSessionResume.ts など。
// - Java でいえば、複数クラスが共有する interface / DTO を集めたパッケージに相当する。

// 【補足】submitQuery()（LLM への問い合わせ送信）に渡すオプション。すべて省略可能（`?:`）で、
// 通常のユーザー入力・スラッシュコマンドが内部で送るプロンプト・バックグラウンドからの再開など、
// 送信元ごとの違いをこのフラグで表す。
export interface SubmitQueryOptions {
  /** Internal attribution for a new query woken by a background result. */
  // バックグラウンドの結果によって起動された新しいクエリの、内部用の発生元情報。
  backgroundWakeBusinessId?: string;
  hideFromDisplay?: boolean;
  emitInputEvent?: boolean;
  /**
   * Marks a real user-authored prompt that should advance the ai-title
   * generation cadence. Internal/system follow-up prompts must leave this off.
   */
  // AI によるタイトル生成の間隔を数える対象となる、ユーザー本人のプロンプトを示す。
  // 内部処理やシステムが送る追加のプロンプトには設定しない。
  countTowardsAiTitleCadence?: boolean;
  pastedContents?: Record<number, PastedContent>;
  userMessage?: {
    uuid?: string;
    timestamp?: string;
  };
  /** Marks a synthetic prompt injected by the system (e.g. a slash command), not real user input. */
  // スラッシュコマンドなど、ユーザー自身の入力ではなくシステムが挿入したプロンプトを示す。
  isMeta?: boolean;
  /** Rich content blocks (e.g. image blocks supplied by a session client). When present, used as the agent-loop prompt. */
  // セッションクライアントが渡す画像などのリッチコンテンツのブロック。
  // 存在する場合はエージェントループのプロンプトとして使う。
  contentBlocks?: readonly ModelInputContentBlock[];
  /** Route normal user input through the shared processUserInput/executeUserInput chain. */
  // 通常のユーザー入力を、共通の processUserInput から executeUserInput に続く経路に渡す。
  useInputProcessor?: boolean;
  /** Reuse a prompt id when processUserInput has already fired lifecycle hooks. */
  // processUserInput がすでにライフサイクルフックを実行した場合、そのプロンプト ID を再利用する。
  promptId?: string;
  /** Interpret this prompt as a specific queued command mode. */
  // このプロンプトを、指定したキュー内コマンドのモードとして解釈する。
  commandMode?: CommandMode;
  /** Full queued command batch to preserve queue metadata and per-command modes. */
  // キューのメタデータとコマンドごとのモードを保てるよう、キューに入れたコマンド一式を渡す。
  queuedCommands?: QueuedCommand[];
  /** Per-prompt opt-out from the local TUI UltraCode keyword trigger. */
  // このプロンプトについて、ローカル TUI の UltraCode キーワードによる起動を無効にする。
  suppressWorkflowKeyword?: boolean;
  /** When true, the query starts with stopHookActive=true (asyncRewake rewake turn). */
  // true の場合、asyncRewake による再開ターンとして、stopHookActive を true にして問い合わせを開始する。
  stopHookActive?: boolean;
}

// 【補足】submitUserInput()（入力欄からの生テキストを送る入口）用のオプション。
// `Pick<T, K>` は型 T からプロパティ K だけを抜き出すユーティリティ型で、SubmitQueryOptions の
// 一部を再利用している（Java にはない、型レベルの操作）。
export interface SubmitUserInputOptions
  extends Pick<
    SubmitQueryOptions,
    'hideFromDisplay' | 'userMessage' | 'contentBlocks'
  > {
  pastedContents?: Record<number, PastedContent>;
  commandMode?: CommandMode;
  /** Full queued command batch to preserve queue metadata. */
  // キューのメタデータを保てるよう、キューに入れたコマンド一式を渡す。
  queuedCommands?: QueuedCommand[];
  /** Per-prompt opt-out from the local TUI UltraCode keyword trigger. */
  // このプロンプトについて、ローカル TUI の UltraCode キーワードによる起動を無効にする。
  suppressWorkflowKeyword?: boolean;
}

// 【補足】/compress コマンドなどで手動で会話履歴を圧縮（要約してトークン数を減らす）した結果。
// newHistory が null なら圧縮されなかったことを表し、info に圧縮前後のトークン数や、
// 失敗・中止したときの理由（プロバイダーのエラー情報など）が入る。
export interface ManualCompressResult {
  newHistory: Message[] | null;
  info: {
    originalTokenCount: number | null;
    newTokenCount: number | null;
    compressionStatus: number | null;
    blockReason?: string;
    failureReason?: string;
    providerStatus?: number;
    providerCode?: string;
    providerSource?: string;
    displayErrorCode?: string | number;
    errorFallbackMessage?: string;
  };
}

export type RunManualCompress = (
  customInstructions?: string,
) => Promise<ManualCompressResult>;

// 【補足】外部ファイルの取り込み（ワークスペース外を参照する @import など）がブロックされたときに
// 表示する承認ダイアログの状態。EMPTY_EXTERNAL_IMPORT_STATE はダイアログを閉じた初期状態。
export interface ExternalImportApprovalState {
  isOpen: boolean;
  pendingImports: readonly BlockedExternalImport[];
}

export const EMPTY_EXTERNAL_IMPORT_STATE: ExternalImportApprovalState = {
  isOpen: false,
  pendingImports: [],
};

/**
 * How the last turn ended. `null` before any turn and for turns the model
 * never took part in (e.g. a local slash command).
 */
// 直前のターンの終了理由。
// 最初のターンの前や、ローカルのスラッシュコマンドなどモデルが参加しなかったターンでは null。
export type TurnEnd = 'completed' | 'cancelled' | { error: string } | null;

// 【補足】useRuntimeProjection.ts が返すコントローラーのインターフェース。エージェントループから届く
// イベント（ストリームの差分、確定したブロック、ツール結果など）を受け取り、UI に表示する
// 「保留中の履歴項目」「ストリーミング状態」「実行中のツール呼び出し」に変換（投影 = projection）する。
// 典型的な呼び出し順: startTurn → handleRequestStart → handleStreamEvent（複数回）→
// handleAssistantBlock / handleAssistantMessage → handleToolResultMessage → finishTurn（または cancelTurn）。
export interface RuntimeProjectionController {
  /** Read the original native projection, without rebuilding it in the container. */
  // コンテナー内で作り直さず、元のネイティブの投影結果を読み取る。
  getSnapshot(): RuntimeProjectionSnapshot;
  startTurn(options?: { modelTurnActive?: boolean }): void;
  handleInputResolved(shouldQuery: boolean): void;
  handleRequestStart(): void;
  handleStreamEvent(event: ModelStreamEvent): void;
  handleAssistantBlock(message: ModelMessage, index: number): void;
  handleAssistantMessage(
    message: Pick<
      Extract<Message, { type: 'assistant' }>['message'],
      'content'
    >,
  ): void;
  handleToolResultMessage(message: Extract<Message, { type: 'user' }>): void;
  markToolResultsSubmitted(toolUseIds: string[]): void;
  flushPendingToHistory(options?: { skipEmptyAssistant?: boolean }): void;
  /**
   * Records how the current turn ended, committed by finishTurn(). Only the
   * last call before finishTurn() counts; cancelTurn() always wins.
   */
  // 現在のターンの終了理由を記録し、finishTurn() で確定する。
  // finishTurn() より前の最後の指定だけが有効で、cancelTurn() があれば必ずそちらを優先する。
  recordTurnEnd(outcome: Exclude<TurnEnd, 'completed' | null>): void;
  finishTurn(): void;
  cancelTurn(): void;
  getStreamingState(): StreamingState;
  getToolCalls(): TrackedToolCall[];
  getAwaitingApprovalCalls(): TrackedWaitingToolCall[];
  cancelAllToolCalls(signal: AbortSignal): void;
}

/** No-op implementation for use as a ref initial value before the real controller is available. */
// 実際のコントローラーを取得できる前に、ref の初期値として使う何もしない実装。
export const NOOP_RUNTIME_PROJECTION: RuntimeProjectionController = {
  getSnapshot: () => ({
    streamingState: StreamingState.Idle,
    isModelTurnActive: false,
    thought: null,
    pendingHistoryItems: [],
    pendingToolCalls: [],
    lastTurnEnd: null,
  }),
  startTurn: () => {},
  handleInputResolved: () => {},
  handleRequestStart: () => {},
  handleStreamEvent: () => {},
  handleAssistantBlock: () => {},
  handleAssistantMessage: () => {},
  handleToolResultMessage: () => {},
  markToolResultsSubmitted: () => {},
  flushPendingToHistory: () => {},
  recordTurnEnd: () => {},
  finishTurn: () => {},
  cancelTurn: () => {},
  getStreamingState: () => StreamingState.Idle,
  getToolCalls: () => [],
  getAwaitingApprovalCalls: () => [],
  cancelAllToolCalls: () => {},
};

// 【補足】ある時点の投影結果のスナップショット。UI はこの値を読んで描画する。
// `import('@qwen-code/core').ThoughtSummary` は、ファイル先頭で import せずに型だけを参照する書き方。
export interface RuntimeProjectionSnapshot {
  streamingState: StreamingState;
  /** True once input is known to require the model and until its turn ends. */
  // 入力がモデルを必要とすると判明してから、そのターンが終わるまで true。
  isModelTurnActive: boolean;
  thought: import('@qwen-code/core').ThoughtSummary | null;
  pendingHistoryItems: HistoryItemWithoutId[];
  pendingToolCalls: TrackedToolCall[];
  lastTurnEnd: TurnEnd;
}

/** Terminal outcome of a user-initiated shell mode command. */
// ユーザーがシェルモードから起動したコマンドの最終結果。
export type BashCommandOutcome = UserShellCommandOutcome;

// 【補足】会話のメッセージ一式を差し替えるとき（セッション再開 /resume、フォーク、巻き戻しなど）のオプション。
// どのセッションとして書き込むか、ファイル履歴（ファイル編集のチェックポイント）をどう復元するか、
// ワークツリー（git worktree）セッションの情報などを指定する。
export interface ReplaceMessagesOptions {
  resume?: import('@qwen-code/core').AcquireSessionWriterOptions['resume'];
  coldResume?: import('@qwen-code/core').AcquireSessionWriterOptions['coldResume'];
  restoreExistingSession?: boolean;
  fileHistorySnapshots?: FileHistorySnapshot[];
  sourceSessionId?: string;
  /**
   * Override the resume-time file-history persistence decision. Fork handlers
   * pass false because the new transcript already carries every snapshot.
   */
  // 再開時のファイル履歴を永続化するかの判定を上書きする。
  // 分岐先の会話記録には全スナップショットがすでに含まれるため、フォークのハンドラーは false を渡す。
  persistFileHistoryToTranscript?: boolean;
  /** Fork creation already copied every checkpoint blob; resume only restores memory. */
  // 分岐を作成したときにすべてのチェックポイントのデータをコピー済みなので、再開時はメモリ上の状態だけを復元する。
  copyFileHistoryBackups?: boolean;
  sessionPath?: string;
  setConfigSessionId?: boolean;
  targetWorkspaceDirectories?: readonly string[];
  transcriptProjectRoot?: string;
  originalCwd?: string;
  worktreeSession?:
    | import('@qwen-code/core').TranscriptWorktreeSession
    | null;
}

export type ReplaceMessagesFn = (
  messages: Message[],
  sessionId?: string,
  options?: ReplaceMessagesOptions,
) => Promise<void>;

// 【補足】会話を過去のメッセージまで巻き戻す（rewind）ときに、呼び出し側の UI が渡すコールバック群。
// getExternalRevision: 途中で外部から状態が変わっていないか確認するための版番号を返す。
// assertReady: 巻き戻し可能な状態か確認する（不可なら例外）。commitView: 計画どおり表示を更新する。
// restoreView: 失敗時に表示を元へ戻す。
export interface LocalRewindOptions {
  getExternalRevision(): number;
  assertReady(): void;
  commitView(plan: ConversationRewindPlan): void;
  restoreView(): void;
}

export type RewindConversationFn = (
  targetUuid: string,
  options: LocalRewindOptions,
) => Promise<ConversationRewindPlan>;

// 【補足】useLocalTuiSessionOrchestrator() フックの戻り値。UI（AppContainer.tsx など）はこのオブジェクト経由で
// 入力送信、取り消し、権限モード変更、会話の差し替え・巻き戻し、手動圧縮などのセッション操作を行う。
export interface LocalTuiSessionOrchestratorResult {
  /** Lazily expose this existing executor; the native owner releases the handle. */
  // 既存の実行器を必要になってから公開する。
  // ハンドルの解放はネイティブ側の所有者が行う。
  getSession(): import('../../session/localSession.js').LocalSessionHandle;
  /** 项目重建前等待 Writer、用量和后台请求收尾，不删除会话或 Worktree。 */
  // プロジェクトを作り直す前に、Writer（会話記録の書き込み）、使用量の記録、バックグラウンドのリクエストの
  // 後始末が終わるのを待つ。セッションやワークツリー（Worktree）は削除しない。
  dispose: () => Promise<void>;
  rewindFiles: (messageId: string) => Promise<FileHistoryRewindResult>;
  submitUserInput: (
    input: string,
    options?: SubmitUserInputOptions,
  ) => Promise<void>;
  submitQuery: (
    query: PartListUnion,
    options?: SubmitQueryOptions,
  ) => Promise<void>;
  cancelOngoingRequest: () => void;
  handlePermissionModeChange: (newMode: PermissionMode) => Promise<void>;
  replaceMessages: ReplaceMessagesFn;
  rewindConversation: RewindConversationFn;
  queueHookContext: (
    context: string,
    hookEventName?: HookEventName,
    sourceType?: PendingHookOutput['sourceType'],
  ) => void;
  recordSupplementaryHistoryItem: (item: HistoryItemWithoutId) => Promise<void>;
  recordMessage: (message: Message) => Promise<void>;
  runManualCompress: RunManualCompress;
  ensurePromptBuildResult: () => Promise<PromptBuildResult | undefined>;
  refreshContextTokenCount: () => Promise<void>;
  toolRegistry: import('@qwen-code/core').ToolRegistry;
  clearAssemblerCache: () => void;
  getIsResponding: () => boolean;
  getConversationMessages: () => Message[];
  getMessages: () => Message[];
  setMessages: (updater: (prev: Message[]) => Message[]) => void;
  externalImportApprovalState: ExternalImportApprovalState;
  handleExternalImportApproval: (result: ExternalImportApprovalResult) => void;
  ensureAiTitle: () => void;
  activeModelQueue: ModelQueueProps | null;
}
