/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Message,
  AiTitleOrigin,
  AskPrompt,
  PermissionMode,
  PermissionModeChangeContext,
  ReasoningEffortLevel,
  SerializableConfirmationDetails,
  ThoughtSummary,
  ToolConfirmationOutcome,
  ToolConfirmationPayload,
} from '@qwen-code/core';
import type {
  SessionPort,
  SessionMessageSource,
  SessionRestoreState,
} from './sessionPort.js';
import type { SessionModelInfo } from './sessionModels.js';

export interface SessionAccessState {
  readonly status:
    | 'disconnected'
    | 'connecting'
    | 'connected'
    | 'reconnecting'
    | 'failed';
  readonly sessionId: string | null;
  readonly error: string | null;
}
/** Imported session history records. Rendering remains the UI's responsibility. */
// 取り込んだセッション履歴。描画は UI が担当する。
export type SessionHistoryRecord = Readonly<Record<string, unknown>>;
export interface SessionApproval {
  readonly id: string;
  readonly callId: string;
  readonly name: string;
  readonly input?: Record<string, unknown>;
  readonly description: string;
  readonly title?: string;
  readonly details?: SerializableConfirmationDetails;
  /** Original permission facts; settlement remains owned by the local session. */
  // 元の権限要求の状態。要求に決着を付けるのはローカルセッション。
  readonly permissionPrompt?: AskPrompt;
  readonly prompt?: { readonly reason: string; readonly skippable: boolean };
}
export interface SessionSettings {
  readonly model: string;
  readonly reasoningEffort?: ReasoningEffortLevel;
  readonly contextWindow?: number;
  readonly permissionMode: PermissionMode;
}
/** Plan selection is separate from the current permission mode. */
// 計画の選択は現在の権限モードとは別に管理する。
export type SessionModeChoice = PermissionMode | 'plan';
/** Original execution facts needed by UI consumers; no execution is owned here. */
// UI が必要とする元の実行状態。ここでは実行を管理しない。
export interface SessionActivityState {
  readonly status: 'idle' | 'responding' | 'waiting_for_confirmation';
  readonly isModelTurnActive: boolean;
  /** Live guard; it may change before the next committed display snapshot. */
  // その場で参照する判定値。次の表示用スナップショットの確定までに変わることがある。
  readonly isResponding: boolean;
  readonly thought: ThoughtSummary | null;
}
export interface SessionState extends SessionSettings {
  /** Native execution supplies exact facts; transports can use message projections. */
  // ネイティブ実行は状態を直接提供する。通信経由の場合はメッセージから導いた値を使える。
  readonly activity?: SessionActivityState;
  readonly planMode?: boolean;
  readonly access: SessionAccessState;
  readonly title: string | null;
  readonly models: readonly SessionModelInfo[];
  readonly modeChoices: readonly SessionModeChoice[];
  readonly approvals: readonly SessionApproval[];
  /** Only the initial/restore values. SessionPort.observe owns current message facts. */
  // 初期値と復元値だけを含む。現在のメッセージ状態は SessionPort.observe が管理する。
  readonly initialMessages: SessionRestoreState;
  /** Full UI pending display, including shell/command items outside execution. */
  // UI に表示する保留項目の全体。実行機構の外で扱うシェルやコマンドの項目も含む。
  readonly displayPendingHistory?: readonly SessionHistoryRecord[];
  readonly pendingHistory: readonly SessionHistoryRecord[] | null;
  readonly historyAvailable: boolean;
  /** Imported initial records; only the UI interprets their display format. */
  // 取り込んだ初期レコード。表示形式を解釈するのは UI だけ。
  readonly initialHistory?: readonly SessionHistoryRecord[];
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: string;
  readonly warnings?: readonly string[];
}
export type SessionSettingsChange = Partial<
  Omit<SessionSettings, 'reasoningEffort' | 'contextWindow'>
> & {
  reasoningEffort?: ReasoningEffortLevel | null;
  contextWindow?: number | null;
};
export type SessionUpdate =
  | { type: 'snapshot'; state: SessionState; reason: 'observe' | 'restore' }
  | { type: 'access'; state: SessionAccessState }
  | { type: 'settings'; settings: SessionSettingsChange }
  | { type: 'title'; title: string; origin?: AiTitleOrigin }
  | { type: 'models'; models: readonly SessionModelInfo[] }
  | { type: 'mode_choices'; choices: readonly SessionModeChoice[] }
  | { type: 'approval'; approval: SessionApproval; replace: boolean }
  | { type: 'approval_removed'; id: string }
  | { type: 'approvals_cleared' }
  | {
      type: 'history';
      kind: 'snapshot' | 'pending' | 'display_pending';
      records: readonly SessionHistoryRecord[];
    }
  | { type: 'history'; kind: 'append'; record: SessionHistoryRecord }
  | { type: 'delivery'; source: SessionMessageSource };

/** Operations and observations for a conversation; this interface creates no executor. */
// 会話を操作・監視するためのインターフェース。実行機構を新たに作成しない。
export interface SessionHandle extends SessionPort {
  getState(): SessionState;
  observeUpdates(listener: (update: SessionUpdate) => void): () => void;
  /** Restore input remains opaque to the UI and is interpreted by its provider. */
  // 復元用の入力は提供元が解釈し、UI は中身を扱わない。
  restore(input: unknown): Promise<void>;
  start(): Promise<void>;
  release(): Promise<void>;
  resume(): Promise<SessionAccessState>;
  end(reason?: string): Promise<void>;
  getMessages(): Message[];
  getConversationMessages(): Message[];
  setMessages(update: (messages: Message[]) => Message[]): void;
  replaceMessages(messages: readonly Message[]): void;
  setModel(
    model: string,
    effort?: ReasoningEffortLevel,
    contextWindow?: number,
    /** Native callers preserve Config's selection scope and save result. */
    // ネイティブの呼び出し側では Config の選択範囲と保存結果を維持する。
    options?: { sessionOnly?: boolean },
  ): Promise<boolean | void>;
  setContextWindow(contextWindow?: number): Promise<void>;
  applySettings(
    settings: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  /** Native validation can throw synchronously so shortcuts can choose a fallback. */
  // ネイティブの検証では同期的に例外を投げられるため、ショートカット側で代替処理を選べる。
  setPermissionMode(
    mode: PermissionMode,
    context?: PermissionModeChangeContext,
  ): Promise<void>;
  setTitle(title: string): Promise<void>;
  refreshModels(): Promise<SessionModelInfo[]>;
  respondToApproval(
    id: string,
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
    /** Withdrawal settles nobody answering, instead of a user refusal. */
    // 取り下げは応答者なしとして扱い、ユーザーによる拒否とは区別する。
    options?: { abort?: boolean },
  ): Promise<void>;
  describeOperationError(
    operation: 'submit' | 'interrupt',
    message: string,
  ): string;
}
