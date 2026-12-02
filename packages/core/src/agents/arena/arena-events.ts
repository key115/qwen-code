/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'events';
import type {
  ArenaModelConfig,
  ArenaAgentResult,
  ArenaSessionResult,
} from './types.js';
import type { AgentStatus } from '../runtime/agent-types.js';

/**
 * Arena event types.
 *
 * 日本語
 * Arena のイベント種別です。
 */
export enum ArenaEventType {
  /** Arena session started （Arena セッションを開始しました。） */
  SESSION_START = 'session_start',
  /** Informational or warning update during session lifecycle （セッションの進行中に通知する情報または警告です。） */
  SESSION_UPDATE = 'session_update',
  /** Arena session completed （Arena セッションが完了しました。） */
  SESSION_COMPLETE = 'session_complete',
  /** Arena session failed （Arena セッションが失敗しました。） */
  SESSION_ERROR = 'session_error',
  /** Agent started （エージェントが起動しました。） */
  AGENT_START = 'agent_start',
  /** Agent status changed （エージェントの状態が変わりました。） */
  AGENT_STATUS_CHANGE = 'agent_status_change',
  /** Agent completed （エージェントが完了しました。） */
  AGENT_COMPLETE = 'agent_complete',
  /** Agent error （エージェントでエラーが発生しました。） */
  AGENT_ERROR = 'agent_error',
}

export type ArenaEvent =
  | 'session_start'
  | 'session_update'
  | 'session_complete'
  | 'session_error'
  | 'agent_start'
  | 'agent_status_change'
  | 'agent_complete'
  | 'agent_error';

/**
 * Event payload for session start.
 *
 * 日本語
 * セッション開始イベントのデータです。
 */
export interface ArenaSessionStartEvent {
  sessionId: string;
  task: string;
  models: ArenaModelConfig[];
  timestamp: number;
}

/**
 * Event payload for session complete.
 *
 * 日本語
 * セッション完了イベントのデータです。
 */
export interface ArenaSessionCompleteEvent {
  sessionId: string;
  result: ArenaSessionResult;
  timestamp: number;
}

/**
 * Event payload for session error.
 *
 * 日本語
 * セッションのエラーイベントのデータです。
 */
export interface ArenaSessionErrorEvent {
  sessionId: string;
  error: string;
  timestamp: number;
}

/**
 * Event payload for agent start.
 *
 * 日本語
 * エージェントの開始イベントのデータです。
 */
export interface ArenaAgentStartEvent {
  sessionId: string;
  agentId: string;
  model: ArenaModelConfig;
  worktreePath: string;
  timestamp: number;
}

/**
 * Event payload for agent error.
 *
 * 日本語
 * エージェントのエラーイベントのデータです。
 */
export interface ArenaAgentErrorEvent {
  sessionId: string;
  agentId: string;
  error: string;
  timestamp: number;
}

/**
 * Event payload for agent complete.
 *
 * 日本語
 * エージェントの完了イベントのデータです。
 */
export interface ArenaAgentCompleteEvent {
  sessionId: string;
  agentId: string;
  result: ArenaAgentResult;
  timestamp: number;
}

/**
 * Event payload for agent status change.
 *
 * 日本語
 * エージェントの状態変更イベントのデータです。
 */
export interface ArenaAgentStatusChangeEvent {
  sessionId: string;
  agentId: string;
  previousStatus: AgentStatus;
  newStatus: AgentStatus;
  timestamp: number;
}

/**
 * Event payload for session update (informational or warning).
 *
 * 日本語
 * セッションの更新イベントのデータです。情報または警告を含みます。
 */
export type ArenaSessionUpdateType = 'info' | 'warning' | 'success';

export interface ArenaSessionUpdateEvent {
  sessionId: string;
  type: ArenaSessionUpdateType;
  message: string;
  timestamp: number;
}

/**
 * Type map for arena events.
 *
 * 日本語
 * Arena イベントの型の対応表です。
 */
export interface ArenaEventMap {
  [ArenaEventType.SESSION_START]: ArenaSessionStartEvent;
  [ArenaEventType.SESSION_UPDATE]: ArenaSessionUpdateEvent;
  [ArenaEventType.SESSION_COMPLETE]: ArenaSessionCompleteEvent;
  [ArenaEventType.SESSION_ERROR]: ArenaSessionErrorEvent;
  [ArenaEventType.AGENT_START]: ArenaAgentStartEvent;
  [ArenaEventType.AGENT_STATUS_CHANGE]: ArenaAgentStatusChangeEvent;
  [ArenaEventType.AGENT_COMPLETE]: ArenaAgentCompleteEvent;
  [ArenaEventType.AGENT_ERROR]: ArenaAgentErrorEvent;
}

/**
 * Event emitter for Arena events.
 *
 * 日本語
 * Arena イベントの送信元です。
 */
export class ArenaEventEmitter {
  private ee = new EventEmitter();

  on<E extends keyof ArenaEventMap>(
    event: E,
    listener: (payload: ArenaEventMap[E]) => void,
  ): void {
    this.ee.on(event, listener as (...args: unknown[]) => void);
  }

  off<E extends keyof ArenaEventMap>(
    event: E,
    listener: (payload: ArenaEventMap[E]) => void,
  ): void {
    this.ee.off(event, listener as (...args: unknown[]) => void);
  }

  emit<E extends keyof ArenaEventMap>(
    event: E,
    payload: ArenaEventMap[E],
  ): void {
    this.ee.emit(event, payload);
  }

  once<E extends keyof ArenaEventMap>(
    event: E,
    listener: (payload: ArenaEventMap[E]) => void,
  ): void {
    this.ee.once(event, listener as (...args: unknown[]) => void);
  }

  removeAllListeners(event?: ArenaEvent): void {
    if (event) {
      this.ee.removeAllListeners(event);
    } else {
      this.ee.removeAllListeners();
    }
  }
}
