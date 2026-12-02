/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentLoopDuplicateState,
  AgentLoopOptions,
  AgentLoopResult,
  AgentLoopRound,
  AgentLoopStopReason,
  AgentLoopToolExecutor,
  ToolBatchResult,
} from '../core/agent-loop.js';
import type { ToolCallRequestInfo, Turn } from '../core/turn.js';

/**
 * Per-run state for the event-driven agent loop.
 *
 * Writer ownership (enforced by convention): Conversation owns the current
 * round and the continuation decision; Llm owns the round's collected calls
 * and outcome; Tool owns the batch's settled results. The store itself only
 * owns identity and lifetime.
 *
 * Ported from the v1.0.0-preview `QueryStateStore` (587e3429cabf).
 *
 * 日本語
 * イベント駆動のエージェントループが実行ごとに持つ状態です。
 * 書き込み担当の取り決めです。Conversation は現在のラウンドと継続の判断を、Llm はラウンド内で収集した呼び出しと結果を、Tool は完了済みのバッチ結果を管理します。
 * ストア自体が管理するのは実行の識別と有効期間だけです。
 * v1.0.0-preview の QueryStateStore（587e3429cabf）から移植しました。
 */
export interface RunState {
  readonly runId: string;
  readonly promptId: string;
  /** The round currently in flight, assigned by Conversation. （現在実行中のラウンドです。Conversation が割り当てます。） */
  round?: number;
}

/** The agent loop's run state: identity plus the three ownership slots. （エージェントループの実行状態です。実行の識別情報と、3つの担当別の領域を持ちます。） */
export interface LoopRunState extends RunState {
  readonly input: AgentLoopOptions;
  readonly duplicates: AgentLoopDuplicateState;
  readonly executor: AgentLoopToolExecutor;
  /** Conversation-owned: the round to send next, and the final result. （Conversation が管理する、次に送信するラウンドと最終結果です。） */
  current: AgentLoopRound;
  finished?: AgentLoopResult;
  /**
   * Conversation-owned: ends a cancelled run that has not settled. The
   * adapter clears it when the run settles, however it settles.
   *
   * 日本語
   * Conversation が管理するタイマーです。キャンセル後も結果が確定しない実行を終了させます。
   * 実行の結果がどう確定した場合でも、アダプターがタイマーを解除します。
   */
  settleTimer?: ReturnType<typeof setTimeout>;
  /** Llm-owned: the settled model round. （Llm が管理する、結果の確定したモデルラウンドです。） */
  model?: {
    turn?: Turn;
    calls: ToolCallRequestInfo[];
    stop?: AgentLoopStopReason;
  };
  /** Tool-owned: the settled tool batch. （Tool が管理する、結果の確定したツールバッチです。） */
  batch?: ToolBatchResult;
}

export interface RunStateStore<T extends RunState = RunState> {
  create(state: T): T;
  get(runId: string): T | undefined;
  delete(runId: string): void;
}

export function createRunStateStore<
  T extends RunState = RunState,
>(): RunStateStore<T> {
  const states = new Map<string, T>();
  return {
    create(state) {
      if (states.has(state.runId)) {
        throw new Error(`Run ${state.runId} already exists.`);
      }
      states.set(state.runId, state);
      return state;
    },
    get: (runId) => states.get(runId),
    delete: (runId) => {
      states.delete(runId);
    },
  };
}

/**
 * The round an event belongs to, or undefined for a late event from an
 * abandoned round. Handlers use this to drop work that no longer applies.
 *
 * Round 0 is a legitimate round (the first one), so the result is falsy only
 * when it is undefined. Consumers must test `=== undefined`, not `!round`,
 * or they will drop the first round.
 *
 * 日本語
 * イベントが属するラウンドを返します。打ち切ったラウンドから遅れて届いたイベントの場合は undefined を返します。
 * ハンドラーはこの値を使って、不要になった処理を破棄します。
 * 0 は有効な最初のラウンドです。利用側で !round と判定すると最初のラウンドも除外するので、=== undefined で確認します。
 */
export function currentRound(
  state: RunState | undefined,
  round: number | undefined,
): number | undefined {
  if (!state || round === undefined || state.round !== round) {
    return undefined;
  }
  return round;
}
