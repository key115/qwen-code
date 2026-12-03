/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { QueryEvent } from '../core/query-event.js';
import { createBusEvent, type QueryEventBus } from './bus.js';
import type { QueryBusEventMap, QueryBusEventType } from './events.js';
import type { QueryState } from './state.js';

// 【補足】このファイルの役割:
// 各ハンドラー（conversation / llm / tool）が共通で使う小さなユーティリティ集。
// - publishFor(): QueryState から sessionId/queryId などを埋めてイベントを発行する
// - emitOutput(): 利用者（SDK/CLI）へ届ける query.output を発行する
// - yieldToEventLoop() / createEventLoopYieldBudget(): 長いストリーム処理中にイベントループへ
//   制御を返し、他の処理（出力の配送、キャンセル検知、UI 描画）が止まらないようにする
// 呼び出し元: llm/inference-round.ts、llm/request-preparation.ts、tool/tool-handler.ts など。

// 【補足】イベント発行の共通ヘルパー。bus.ts の createBusEvent() が state.input から
// sessionId / queryId / parentQueryId を取り出してエンベロープを組み立てる。
// ジェネリクス T により、type に合わない data を渡すとコンパイルエラーになる。

export function publishFor<T extends QueryBusEventType>(
  bus: QueryEventBus,
  state: QueryState,
  type: T,
  data: QueryBusEventMap[T],
  roundId?: string,
): void {
  bus.publish(createBusEvent(type, state.input, data, roundId));
}

/**
 * Delivery to the consumer; never awaited and never drives control flow.
 *
 * 日本語
 * 利用者（consumer）への配送。await されず、制御フローを左右することもない。
 *
 * 【補足】query.output は query/query-stream.ts が購読し、AsyncGenerator で利用者に yield する。
 * 出力は「通知」に過ぎず、会話ループの進行は他のイベント（llm.settled 等）で決まる。
 */
export function emitOutput(
  bus: QueryEventBus,
  state: QueryState,
  event: QueryEvent,
): void {
  publishFor(bus, state, 'query.output', { event });
}

// Captured at load so fake timers installed later cannot stall delivery.
// モジュール読み込み時点の setImmediate を捕まえておく。後からテストで偽タイマー（fake timers）が
// 導入されても、配送が止まらないようにするため。
// 【補足】vitest の vi.useFakeTimers() は setImmediate も差し替えるので、そのままだと
// テスト側がタイマーを進めない限り yieldToEventLoop() が永遠に解決しなくなる。
const scheduleImmediate = globalThis.setImmediate.bind(globalThis);

/**
 * Lets microtask-driven consumers read what was just published before the
 * producer continues.
 *
 * 日本語
 * マイクロタスクで動く利用側が、生産側（producer）の処理が先に進む前に、直前に publish された内容を読めるようにする。
 *
 * 【補足】Node.js では Promise のコールバック（マイクロタスク）は同期処理の切れ目ごとに全部消化されるが、
 * I/O やタイマーなどのマクロタスクは後回しになる。setImmediate は「現在のマイクロタスクを全部処理し、
 * I/O フェーズを経た後」に実行されるため、ここで待つとバスの配送や利用者側の読み取りが確実に追いつく。
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => scheduleImmediate(resolve));
}

/**
 * Bound uninterrupted stream processing without yielding for every delta.
 *
 * 日本語
 * ストリームの差分（delta）ごとに毎回 yield せずに、連続処理の時間に上限を設ける。
 *
 * 【補足】戻り値は「呼ぶたびに経過時間を確認する関数」。前回再開から 8ms 未満なら undefined を返し
 * （待たずに続行）、8ms 以上なら yieldToEventLoop() の Promise を返す（呼び出し側が await する）。
 * 毎回 yield すると遅く、全く yield しないと Node.js のイベントループが詰まるため、その中間を取る仕組み。
 * 使用例: llm/inference-round.ts のストリーム受信ループ、tool/tool-handler.ts。
 */
export function createEventLoopYieldBudget(): () => Promise<void> | undefined {
  const budgetMs = 8;
  let resumedAt = performance.now();
  return () => {
    if (performance.now() - resumedAt < budgetMs) return undefined;
    return yieldToEventLoop().then(() => {
      resumedAt = performance.now();
    });
  };
}
