/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runModelRound, type AgentLoopRound } from '../core/agent-loop.js';
import type { LoopEventBus } from './bus.js';
import type { AnyBusEvent } from './events.js';
import { publishFor } from './handler-support.js';
import {
  currentRound,
  type LoopRunState,
  type RunStateStore,
} from './state.js';

/**
 * Runs one model round per `llm.request`, wrapping the unchanged
 * `runModelRound`. The host's `onModelEvent` fires inside that call, in stream
 * order, exactly as in the procedural loop. Writes only the round's model
 * slot, then reports `llm.settled`.
 *
 * 日本語
 * llm.request ごとに、既存の runModelRound を呼び出してモデルのラウンドを1回実行します。
 * ホストの onModelEvent は手続き型ループと同様に、この呼び出し内でストリームの順序どおりに発火します。
 * ラウンドのモデル用の状態だけを書き込み、llm.settled を通知します。
 */
export class LlmHandler {
  constructor(
    private readonly bus: LoopEventBus,
    private readonly store: RunStateStore<LoopRunState>,
  ) {}

  register(): () => void {
    return this.bus.subscribe('llm', ['llm.request'], (event) =>
      this.handle(event),
    );
  }

  private handle(event: AnyBusEvent): void {
    const state = this.store.get(event.runId);
    if (!state || event.type !== 'llm.request') return;
    const round = currentRound(state, event.round);
    if (round === undefined) return;
    void this.run(state, event.data.send, round).catch((error: unknown) => {
      this.bus.reportFailure('llm', event, error);
    });
  }

  private async run(
    state: LoopRunState,
    send: AgentLoopRound,
    round: number,
  ): Promise<void> {
    const { client, signal, host = {} } = state.input;
    const isFinished = () =>
      state.finished !== undefined || this.store.get(state.runId) !== state;
    const { turn, calls, stop } = await runModelRound(
      client,
      send,
      signal,
      host,
      isFinished,
    );
    // A late round (the run already moved on or finished) writes nothing.
    //
    // 日本語
    // すでに次へ進んだか終了した実行には、遅れて完了したラウンドの状態を書き込みません。
    if (isFinished() || state.round !== round) return;
    state.model = { turn, calls, stop };
    publishFor(this.bus, state, 'llm.settled', { round }, round);
  }
}
