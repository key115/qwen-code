/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * FakeAgent は AgentInteractive のテスト用の代替実装です。
 * TeamManager が使う AgentInteractive の公開 API の一部を実装し、LLM の推論ループの代わりに、決まった手順で動くスクリプトで制御します。状態が変わると実際の AgentEventEmitter を通して実際の STATUS_CHANGE イベントを通知します。
 * @fileoverview FakeAgent — test double for AgentInteractive.
 *
 * Implements the subset of AgentInteractive's public surface that
 * TeamManager uses, backed by a deterministic script instead of an
 * LLM reasoning loop. Status transitions emit real STATUS_CHANGE
 * events through a real AgentEventEmitter.
 */

import {
  AgentEventEmitter,
  AgentEventType,
} from '../../runtime/agent-events.js';
import type { AgentRoundTextEvent } from '../../runtime/agent-events.js';
import { AgentStatus, isTerminalStatus } from '../../runtime/agent-types.js';
import type { AgentMessage } from '../../runtime/agent-types.js';
import type { AgentStatsSummary } from '../../runtime/agent-statistics.js';

/**
 * Script that controls how a FakeAgent responds to lifecycle events.
 *
 * 日本語
 * FakeAgent のライフサイクルイベントへの応答を決めるスクリプトです。
 */
export interface FakeAgentScript {
  /**
   * Called when the agent receives a message (via enqueueMessage).
   * Return value controls what happens next:
   * - undefined: agent goes IDLE immediately (default)
   * - 'stay_running': agent stays RUNNING (test must manually idle)
   * - Promise: agent stays RUNNING until promise resolves, then IDLE
   *
   * 日本語
   * エージェントが enqueueMessage でメッセージを受け取ったときに呼びます。戻り値が undefined なら、既定どおり直ちに IDLE になります。'stay_running' なら RUNNING のままなので、テストで手動で IDLE にします。Promise なら解決までは RUNNING で、解決後に IDLE になります。
   */
  onMessage?: (
    message: string,
    agent: FakeAgent,
  ) => void | 'stay_running' | Promise<void>;

  /**
   * Called when the agent starts (via start()).
   *
   * 日本語
   * エージェントが start() で起動したときに呼びます。
   */
  onStart?: (agent: FakeAgent) => void | Promise<void>;
}

/**
 * FakeAgent — deterministic test double for AgentInteractive.
 *
 * Matches the public surface that TeamManager uses: getStatus(),
 * getEventEmitter(), getError(), getLastRoundError(), getStats(),
 * enqueueMessage(), waitForCompletion(), abort(), shutdown(),
 * cancelCurrentRound().
 *
 * 日本語
 * FakeAgent は AgentInteractive と同じ動作を再現できるテスト用の代替実装です。
 * TeamManager が使う公開 API に合わせ、getStatus()、getEventEmitter()、getError()、getLastRoundError()、getStats()、enqueueMessage()、waitForCompletion()、abort()、shutdown()、cancelCurrentRound() を実装します。
 */
export class FakeAgent {
  readonly agentId: string;
  readonly agentName: string;

  private status: AgentStatus = AgentStatus.INITIALIZING;
  private readonly emitter = new AgentEventEmitter();
  private readonly receivedMessages: string[] = [];
  private readonly pendingQueue: string[] = [];
  private processing = false;
  private drained = false;
  private script: FakeAgentScript;
  private error: string | undefined;
  private lastRoundError: string | undefined;
  private readonly messages: AgentMessage[] = [];

  /** Resolvers waiting for a specific message count. （指定件数のメッセージが届くまで待つ Promise の解決関数です。） */
  private messageWaiters: Array<{
    count: number;
    resolve: () => void;
  }> = [];

  /** Resolvers waiting for a specific status. （指定状態になるまで待つ Promise の解決関数です。） */
  private statusWaiters: Array<{
    target: AgentStatus;
    resolve: () => void;
  }> = [];

  /** Resolves when status reaches a terminal state. （状態が終了状態に達すると解決します。） */
  private completionResolve: (() => void) | undefined;
  private completionPromise: Promise<void>;

  constructor(
    agentId: string,
    agentName: string,
    script: FakeAgentScript = {},
  ) {
    this.agentId = agentId;
    this.agentName = agentName;
    this.script = script;

    this.completionPromise = new Promise<void>((resolve) => {
      this.completionResolve = resolve;
    });

    // Mirror AgentCore.setupStateListeners: every ROUND_TEXT event
    // appends its visible text to the message history. TeamManager
    // reads getMessages() to recover round text emitted before its
    // event bridge attached, so the fake must keep the same record
    // the real runtime does.
    //
    // 日本語
    // AgentCore.setupStateListeners に合わせ、ROUND_TEXT が発生するたびに
    // 表示用のテキストをメッセージ履歴に加えます。TeamManager は
    // イベントブリッジを接続する前に通知されたラウンドのテキストを復元するため、getMessages() を読みます。
    // そのため、この代替実装も
    // 実際のランタイムと同じ記録を保持する必要があります。
    this.emitter.on(AgentEventType.ROUND_TEXT, (event: AgentRoundTextEvent) => {
      if (event.thoughtText) {
        this.messages.push({
          role: 'assistant',
          content: event.thoughtText,
          timestamp: Date.now(),
          thought: true,
        });
      }
      if (event.text) {
        this.messages.push({
          role: 'assistant',
          content: event.text,
          timestamp: Date.now(),
        });
      }
    });
  }

  // ─── Lifecycle ──────────────────────────────────────────────
  //
  // 日本語
  // ライフサイクル

  /**
   * Start the agent. Transitions INITIALIZING → IDLE (or runs
   * onStart script first).
   *
   * 日本語
   * エージェントを起動します。INITIALIZING から IDLE に遷移するか、先に onStart のスクリプトを実行します。
   */
  async start(): Promise<void> {
    if (this.script.onStart) {
      const result = this.script.onStart(this);
      if (result instanceof Promise) {
        await result;
      }
    }
    if (this.status === AgentStatus.INITIALIZING) {
      this.setStatus(AgentStatus.IDLE);
    }
  }

  // ─── AgentInteractive-compatible surface ────────────────────
  //
  // 日本語
  // AgentInteractive 互換の API

  getStatus(): AgentStatus {
    return this.status;
  }

  getEventEmitter(): AgentEventEmitter {
    return this.emitter;
  }

  getError(): string | undefined {
    return this.error;
  }

  /** Conversation message history (mirrors AgentInteractive). （会話のメッセージ履歴です。AgentInteractive と同じ形です。） */
  getMessages(): readonly AgentMessage[] {
    return this.messages;
  }

  getLastRoundError(): string | undefined {
    return this.lastRoundError;
  }

  getStats(): AgentStatsSummary {
    return {
      rounds: 0,
      totalDurationMs: 0,
      totalToolCalls: 0,
      successfulToolCalls: 0,
      failedToolCalls: 0,
      successRate: 0,
      inputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      toolUsage: [],
    };
  }

  /**
   * Mirrors AgentInteractive's queue semantics: a message that arrives
   * while a round is in flight is queued and processed when the round
   * settles — it must NOT spin up a concurrent inline round. Messages
   * after abort()/shutdown() are silently dropped (drained queue), and
   * a terminal agent is never resurrected via setStatus(RUNNING).
   *
   * 日本語
   * AgentInteractive と同じキューの動作を再現します。ラウンドの実行中に届いたメッセージはキューに入れ、ラウンドが終わってから処理します。その場で新しいラウンドを並行起動してはいけません。abort() や shutdown() の後に届くメッセージは通知せず破棄し、残ったキューも処理しません。終了済みのエージェントを setStatus(RUNNING) で再開することもありません。
   */
  enqueueMessage(message: string): void {
    if (this.drained || isTerminalStatus(this.status)) return;
    this.pendingQueue.push(message);
    if (!this.processing) {
      this.processNext();
    }
  }

  private processNext(): void {
    const message = this.pendingQueue.shift();
    if (message === undefined) return;
    this.processing = true;
    this.receivedMessages.push(message);
    this.flushMessageWaiters();

    this.setStatus(AgentStatus.RUNNING);

    if (this.script.onMessage) {
      const result = this.script.onMessage(message, this);
      if (result === 'stay_running') {
        // Test controls when to go idle via goIdle(); `processing`
        // stays armed so queued messages wait for it, like the real
        // run loop mid-round.
        //
        // 日本語
        // テストは goIdle() でアイドルになる時点を制御します。
        // 実際のループがラウンドを処理しているときと同じように processing は有効なままで、
        // キュー内のメッセージはその解除を待ちます。
        return;
      }
      if (result instanceof Promise) {
        void result.then(() => this.settleAfterRound());
        return;
      }
    }

    this.settleAfterRound();
  }

  /**
   * Mirrors the real run loop's drain-then-settle order: queued
   * messages are processed before the agent settles to IDLE. A
   * terminal status (abort, or a script that moved to COMPLETED)
   * stops the drain — the real loop never resurrects.
   *
   * 日本語
   * 実際のループと同じ順に処理します。キュー内のメッセージを先に処理してから IDLE に移ります。中断やスクリプトによる COMPLETED などで終了状態になると、キューの処理を止めます。実際のループと同じく、終了済みのエージェントを再開しません。
   */
  private settleAfterRound(): void {
    this.processing = false;
    if (this.drained || isTerminalStatus(this.status)) return;
    if (this.pendingQueue.length > 0) {
      this.processNext();
      return;
    }
    if (this.status === AgentStatus.RUNNING) {
      this.setStatus(AgentStatus.IDLE);
    }
  }

  async waitForCompletion(): Promise<void> {
    if (isTerminalStatus(this.status)) return;
    return this.completionPromise;
  }

  abort(): void {
    this.drained = true;
    this.pendingQueue.length = 0;
    if (!isTerminalStatus(this.status)) {
      this.setStatus(AgentStatus.CANCELLED);
    }
  }

  async shutdown(): Promise<void> {
    this.drained = true;
    if (!isTerminalStatus(this.status)) {
      this.setStatus(AgentStatus.COMPLETED);
    }
  }

  cancelCurrentRound(): void {
    if (this.status === AgentStatus.RUNNING) {
      this.setStatus(AgentStatus.IDLE);
    }
  }

  // ─── Test control ───────────────────────────────────────────
  //
  // 日本語
  // テストからの制御

  /** Manually transition to a status (emits STATUS_CHANGE). （手動で状態を遷移させ、STATUS_CHANGE を通知します。） */
  setStatus(newStatus: AgentStatus): void {
    const previousStatus = this.status;
    if (previousStatus === newStatus) return;

    this.status = newStatus;

    this.emitter.emit(AgentEventType.STATUS_CHANGE, {
      agentId: this.agentId,
      previousStatus,
      newStatus,
      timestamp: Date.now(),
    });

    this.flushStatusWaiters();

    if (isTerminalStatus(newStatus)) {
      this.completionResolve?.();
    }
  }

  /**
   * Manually end the current round (RUNNING → IDLE). Messages queued
   * while the round was held open are processed first, mirroring the
   * real run loop.
   *
   * 日本語
   * 実行中のラウンドを手動で終え、RUNNING から IDLE に移します。実際のループと同様、ラウンドを保留している間にキューへ入ったメッセージを先に処理します。
   */
  goIdle(): void {
    if (this.status === AgentStatus.RUNNING) {
      this.settleAfterRound();
    }
  }

  /** All messages received via enqueueMessage(). （enqueueMessage() で受け取った全メッセージです。） */
  getReceivedMessages(): readonly string[] {
    return this.receivedMessages;
  }

  /** Wait until the agent has received N messages total. （エージェントが合計 N 件のメッセージを受け取るまで待ちます。） */
  waitForMessageCount(n: number): Promise<void> {
    if (this.receivedMessages.length >= n) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.messageWaiters.push({ count: n, resolve });
    });
  }

  /** Wait until status reaches the given value. （指定の状態になるまで待ちます。） */
  waitForStatus(target: AgentStatus): Promise<void> {
    if (this.status === target) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.statusWaiters.push({ target, resolve });
    });
  }

  /** Set the error string (test control). （テストからエラーの文字列を設定します。） */
  setError(error: string | undefined): void {
    this.error = error;
  }

  /** Set the lastRoundError string (test control). （テストから lastRoundError の文字列を設定します。） */
  setLastRoundError(error: string | undefined): void {
    this.lastRoundError = error;
  }

  // ─── Private ────────────────────────────────────────────────
  //
  // 日本語
  // 非公開の処理

  private flushMessageWaiters(): void {
    const pending = this.messageWaiters;
    this.messageWaiters = [];
    for (const w of pending) {
      if (this.receivedMessages.length >= w.count) {
        w.resolve();
      } else {
        this.messageWaiters.push(w);
      }
    }
  }

  private flushStatusWaiters(): void {
    const pending = this.statusWaiters;
    this.statusWaiters = [];
    for (const w of pending) {
      if (this.status === w.target) {
        w.resolve();
      } else {
        this.statusWaiters.push(w);
      }
    }
  }
}
