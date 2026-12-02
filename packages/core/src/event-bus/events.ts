/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentLoopResult, AgentLoopRound } from '../core/agent-loop.js';
import type { ToolCallRequestInfo } from '../core/turn.js';

/** The handlers that publish and consume loop events. （ループのイベントを発行・処理するハンドラーです。） */
export type HandlerName = 'conversation' | 'llm' | 'tool' | 'loop';

export interface LlmSettledData {
  round: number;
}

export interface ToolSettledData {
  round: number;
}

/**
 * The loop event vocabulary, expressed over main's agent-loop types. Ported
 * from the v1.0.0-preview event map (587e3429cabf); `query.*` becomes `loop.*`
 * and the UUID round id becomes main's numeric round.
 *
 * 日本語
 * main の agent-loop 型で表現したループイベントの定義です。v1.0.0-preview のイベントマップ（587e3429cabf）から移植しました。
 * query.* を loop.* に変え、UUID のラウンド ID は main が使用する数値のラウンド番号に置き換えています。
 */
export interface LoopBusEventMap {
  'loop.started': { promptId: string };
  /** The caller aborted the run's signal. （呼び出し元が実行のシグナルを中断しました。） */
  'loop.cancelled': { reason: 'abort' };
  'loop.finished': { result: AgentLoopResult };
  'llm.request': { round: number; send: AgentLoopRound };
  'llm.tool_call': { call: ToolCallRequestInfo };
  'llm.settled': LlmSettledData;
  'tool.request': { round: number; calls: ToolCallRequestInfo[] };
  'tool.cancel': { reason: string };
  'tool.settled': ToolSettledData;
  /** Dedicated failure channel for a listener's thrown value; serialize it before crossing processes. （リスナーが投げた値を通知する専用の失敗チャネルです。プロセス外へ渡す前にシリアライズします。） */
  'handler.failed': {
    source: HandlerName;
    eventType: LoopBusEventType;
    round?: number;
    error: unknown;
  };
}

export type LoopBusEventType = keyof LoopBusEventMap;

export interface BusEvent<T extends LoopBusEventType = LoopBusEventType> {
  /** Identifier consumers can dedup on; the bus does not deduplicate. （利用側が重複判定に使える識別子です。バス自体では重複を取り除きません。） */
  eventId: string;
  type: T;
  /** Routing key: one run of the agent loop. （エージェントループ1回分の実行を表す、配信先の判定キーです。） */
  runId: string;
  /** Attribution only; never a routing key. （発行元の識別だけに使い、配信先の判定キーには使いません。） */
  promptId?: string;
  /** The round an event belongs to, when round-scoped. （ラウンド単位のイベントが属するラウンドです。） */
  round?: number;
  data: LoopBusEventMap[T];
}

export type AnyBusEvent = {
  [T in LoopBusEventType]: BusEvent<T>;
}[LoopBusEventType];
