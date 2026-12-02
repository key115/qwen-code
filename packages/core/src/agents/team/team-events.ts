/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * チーム調整イベントの型付きエミッターです。
 * ArenaEventEmitter と同じ構成で、種類を識別できるイベントマップを持つ EventEmitter の型付きラッパーです。
 * @fileoverview Typed event emitter for team coordination events.
 *
 * Follows the ArenaEventEmitter pattern: typed wrapper around
 * EventEmitter with a discriminated event map.
 */

import { EventEmitter } from 'events';
import type { AgentApprovalRequestEvent } from '../runtime/agent-events.js';
import type { AgentStatus } from '../runtime/agent-types.js';
import type {
  ToolConfirmationOutcome,
  ToolConfirmationPayload,
} from '../../tools/tools.js';

// ─── Event Types ────────────────────────────────────────────
//
// 日本語
// イベントの種類

export enum TeamEventType {
  /** A teammate has been spawned and is ready. （チームメンバーを起動し、準備が完了しました。） */
  TEAMMATE_JOINED = 'teammate_joined',
  /** A teammate transitioned to IDLE. （チームメンバーが IDLE に移行しました。） */
  TEAMMATE_IDLE = 'teammate_idle',
  /** A teammate's status changed. （チームメンバーの状態が変わりました。） */
  TEAMMATE_STATUS_CHANGE = 'teammate_status_change',
  /** A teammate has exited (terminal status). （チームメンバーが終了状態に達しました。） */
  TEAMMATE_EXITED = 'teammate_exited',
  /** A message was sent to a teammate. （チームメンバーへメッセージを送信しました。） */
  MESSAGE_SENT = 'message_sent',
  /** A task was auto-claimed by an idle teammate. （アイドル中のチームメンバーがタスクを自動で引き受けました。） */
  TASK_AUTO_CLAIMED = 'task_auto_claimed',
  /** All teammates have reached terminal status. （全てのチームメンバーが終了状態に達しました。） */
  ALL_TEAMMATES_TERMINATED = 'all_teammates_terminated',
  /** A teammate tool approval could not be forwarded via the
   *  in-memory bridge (headless). The payload carries enough
   *  context for a CLI-level handler to resolve the approval
   *
   * 日本語
   * ヘッドレス実行で、チームメンバーのツール承認要求をメモリ内のブリッジで転送できませんでした。CLI 側のハンドラーがセッション自身の承認経路で処理するために必要な情報を、ペイロードに含めます。
   *  through the session's own permission channel. */
  TEAMMATE_APPROVAL_REQUEST = 'teammate_approval_request',
}

// ─── Event Payloads ─────────────────────────────────────────
//
// 日本語
// イベントのペイロード

export interface TeammateJoinedEvent {
  agentId: string;
  name: string;
  color?: string;
  /** Resolved model for the teammate, used for the UI tab label. （チームメンバーが使う解決済みのモデルです。UI のタブのラベルに使います。） */
  model?: string;
  timestamp: number;
}

export interface TeammateIdleEvent {
  agentId: string;
  name: string;
  timestamp: number;
}

export interface TeammateStatusChangeEvent {
  agentId: string;
  name: string;
  previousStatus: AgentStatus;
  newStatus: AgentStatus;
  timestamp: number;
}

export interface TeammateExitedEvent {
  agentId: string;
  name: string;
  status: AgentStatus;
  timestamp: number;
}

export interface MessageSentEvent {
  from: string;
  to: string;
  message: string;
  timestamp: number;
}

export interface TaskAutoClaimedEvent {
  agentId: string;
  name: string;
  taskId: string;
  taskSubject: string;
  timestamp: number;
}

export interface AllTeammatesTerminatedEvent {
  timestamp: number;
}

export interface TeammateApprovalRequestEvent {
  /** Name of the teammate requesting approval. （承認を要求するチームメンバーの名前です。） */
  teammateName: string;
  /** Tool that needs approval. （承認を必要とするツールです。） */
  toolName: string;
  /** Tool input parameters (for display). （表示用のツールの入力パラメーターです。） */
  toolInput: Record<string, unknown>;
  /** Renderable confirmation details without the runtime-owned callback. （表示可能な確認情報です。ランタイムが持つコールバックは含みません。） */
  confirmationDetails?: AgentApprovalRequestEvent['confirmationDetails'];
  /** Callback to resolve the approval. （承認要求に応答するコールバックです。） */
  respond: (
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void>;
  timestamp: number;
}

// ─── Event Map ──────────────────────────────────────────────
//
// 日本語
// イベントマップ

export interface TeamEventMap {
  [TeamEventType.TEAMMATE_JOINED]: TeammateJoinedEvent;
  [TeamEventType.TEAMMATE_IDLE]: TeammateIdleEvent;
  [TeamEventType.TEAMMATE_STATUS_CHANGE]: TeammateStatusChangeEvent;
  [TeamEventType.TEAMMATE_EXITED]: TeammateExitedEvent;
  [TeamEventType.MESSAGE_SENT]: MessageSentEvent;
  [TeamEventType.TASK_AUTO_CLAIMED]: TaskAutoClaimedEvent;
  [TeamEventType.ALL_TEAMMATES_TERMINATED]: AllTeammatesTerminatedEvent;
  [TeamEventType.TEAMMATE_APPROVAL_REQUEST]: TeammateApprovalRequestEvent;
}

// ─── Event Emitter ──────────────────────────────────────────
//
// 日本語
// イベントエミッター

export class TeamEventEmitter {
  private ee = new EventEmitter();

  on<E extends keyof TeamEventMap>(
    event: E,
    listener: (payload: TeamEventMap[E]) => void,
  ): void {
    this.ee.on(event, listener as (...args: unknown[]) => void);
  }

  off<E extends keyof TeamEventMap>(
    event: E,
    listener: (payload: TeamEventMap[E]) => void,
  ): void {
    this.ee.off(event, listener as (...args: unknown[]) => void);
  }

  emit<E extends keyof TeamEventMap>(event: E, payload: TeamEventMap[E]): void {
    this.ee.emit(event, payload);
  }

  once<E extends keyof TeamEventMap>(
    event: E,
    listener: (payload: TeamEventMap[E]) => void,
  ): void {
    this.ee.once(event, listener as (...args: unknown[]) => void);
  }

  removeAllListeners(): void {
    this.ee.removeAllListeners();
  }
}
