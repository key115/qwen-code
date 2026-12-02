/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Hook that subscribes to an AgentInteractive's events and
 * derives streaming state, elapsed time, input-active flag, and status.
 *
 * Extracts the common reactivity + derived-state pattern shared by
 * AgentComposer and AgentChatView so each component only deals with
 * layout and interaction.
 *
 * 日本語
 * AgentInteractive（対話型エージェント）のイベントを購読し、ストリーミング状態・経過時間・
 * 入力受付可否・ステータスを導出するフック。
 *
 * AgentComposer と AgentChatView が共有していた「イベント購読による再描画＋導出状態」の
 * 共通パターンを切り出し、各コンポーネントがレイアウトと操作だけを扱えるようにする。
 *
 * 【補足】このファイルの役割: エージェントビュー（Arena やチームのサブエージェントをタブで切り替えて
 * 表示する画面）で、個々のエージェントの実行状態を UI 用の StreamingState に変換する。
 * 主な呼び出し元: packages/cli/src/ui/components/agent-view/AgentComposer.tsx、
 * packages/cli/src/ui/contexts/AgentViewContext.tsx。
 * エージェント本体・イベントの定義は packages/core/src/agents/runtime/ 配下
 * （agent-interactive.ts、agent-events.ts、agent-types.ts）。
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { AgentEventType } from '@qwen-code/qwen-code-core/agents/runtime/agent-events.js';
import type { AgentEventEmitter } from '@qwen-code/qwen-code-core/agents/runtime/agent-events.js';
import type { AgentInteractive } from '@qwen-code/qwen-code-core/agents/runtime/agent-interactive.js';
import {
  AgentStatus,
  isTerminalStatus,
} from '@qwen-code/qwen-code-core/agents/runtime/agent-types.js';
import { StreamingState } from '../types.js';
import { useTimer } from './useTimer.js';

// ─── Types ──────────────────────────────────────────────────
// （型定義）

export interface AgentStreamingInfo {
  /** The agent's current lifecycle status. （エージェントの現在のライフサイクル状態） */
  status: AgentStatus | undefined;
  /** Derived streaming state for StreamingContext / LoadingIndicator. （StreamingContext / LoadingIndicator 用に導出したストリーミング状態） */
  streamingState: StreamingState;
  /** Whether the agent can accept user input right now. （エージェントが今ユーザー入力を受け付けられるか） */
  isInputActive: boolean;
  /** Seconds elapsed while in Responding state (resets each cycle). （Responding 状態での経過秒数。応答サイクルごとにリセット） */
  elapsedTime: number;
  /** Prompt token count from the most recent round (for context usage). （直近ラウンドのプロンプトトークン数。コンテキスト使用率の表示用） */
  lastPromptTokenCount: number;
}

// ─── Hook ───────────────────────────────────────────────────
// （フック本体）

/**
 * Subscribe to an AgentInteractive's events and derive UI streaming state.
 *
 * @param interactiveAgent - The agent instance, or undefined if not yet registered.
 * @param events - Which event types trigger a re-render. Defaults to
 *   STATUS_CHANGE, TOOL_WAITING_APPROVAL, and TOOL_RESULT — sufficient for
 *   composer / footer use. Callers like AgentChatView can pass a broader set
 *   (e.g. include TOOL_CALL, ROUND_END, TOOL_OUTPUT_UPDATE) for richer updates.
 *
 * 日本語
 * AgentInteractive のイベントを購読し、UI 用のストリーミング状態を導出する。
 * interactiveAgent: エージェントのインスタンス。まだ登録されていなければ undefined。
 * events: 再描画のきっかけにするイベント種別。既定は STATUS_CHANGE、TOOL_WAITING_APPROVAL、
 *   TOOL_RESULT で、コンポーザーやフッターにはこれで十分。AgentChatView のような呼び出し側は、
 *   より細かく更新するために広い集合（TOOL_CALL、ROUND_END、TOOL_OUTPUT_UPDATE を含めるなど）を渡せる。
 *
 * 【補足】events の型 `(typeof AgentEventType)[keyof typeof AgentEventType]` は、
 * 定数オブジェクト AgentEventType の「値」のユニオン型（Java の enum 値の集合に相当）を取り出す書き方。
 */
export function useAgentStreamingState(
  interactiveAgent: AgentInteractive | undefined,
  events?: ReadonlyArray<(typeof AgentEventType)[keyof typeof AgentEventType]>,
): AgentStreamingInfo {
  // ── Force-render on agent events ──
  // （エージェントのイベントで強制的に再描画する）
  // 【補足】状態はエージェント側（React の外）にあるため、イベントを受けたら tick を進めて再レンダーさせ、
  // レンダー中に getStatus() などで最新値を読み直す方式。

  const [, setTick] = useState(0);
  const tickRef = useRef(0);
  const forceRender = useCallback(() => {
    tickRef.current += 1;
    setTick(tickRef.current);
  }, []);

  // ── Track last prompt token count from USAGE_METADATA events ──
  // （USAGE_METADATA イベントから直近のプロンプトトークン数を追跡する）

  const [lastPromptTokenCount, setLastPromptTokenCount] = useState(
    () => interactiveAgent?.getLastPromptTokenCount() ?? 0,
  );

  const subscribedEvents = events ?? DEFAULT_EVENTS;

  useEffect(() => {
    if (!interactiveAgent) return;
    const emitter: AgentEventEmitter | undefined =
      interactiveAgent.getEventEmitter();
    if (!emitter) return;

    const handler = () => forceRender();
    for (const evt of subscribedEvents) {
      emitter.on(evt, handler);
    }

    // Dedicated listener for usage metadata — updates React state directly
    // so the token count is available immediately (even if no other event
    // triggers a re-render). Context usage tracks prompt size; output
    // isn't in history yet.
    //
    // 日本語
    // 使用量メタデータ専用のリスナー — React の state を直接更新するので、他のイベントが再描画を
    // 起こさなくてもトークン数がすぐ反映される。コンテキスト使用率はプロンプトのサイズを追跡する
    // （出力はまだ履歴に入っていないため）。
    const usageHandler = (event: {
      usage?: { totalTokenCount?: number; promptTokenCount?: number };
    }) => {
      const count =
        event?.usage?.promptTokenCount ?? event?.usage?.totalTokenCount;
      if (typeof count === 'number' && count > 0) {
        setLastPromptTokenCount(count);
      }
    };
    emitter.on(AgentEventType.USAGE_METADATA, usageHandler);

    return () => {
      for (const evt of subscribedEvents) {
        emitter.off(evt, handler);
      }
      emitter.off(AgentEventType.USAGE_METADATA, usageHandler);
    };
  }, [interactiveAgent, forceRender, subscribedEvents]);

  // ── Derived state ──
  // （導出状態）
  // 【補足】承認待ちのツールがあれば WaitingForConfirmation を最優先し、実行中・初期化中なら Responding、
  // それ以外は Idle。入力は Idle か Responding のときで、かつ status が取得でき（エージェントが存在し）、
  // 終了状態（isTerminalStatus が真となる状態）でなければ受け付ける。

  const status = interactiveAgent?.getStatus();
  const pendingApprovals = interactiveAgent?.getPendingApprovals();
  const hasPendingApprovals =
    pendingApprovals !== undefined && pendingApprovals.size > 0;

  const streamingState = useMemo(() => {
    if (hasPendingApprovals) {
      return StreamingState.WaitingForConfirmation;
    }
    if (status === AgentStatus.RUNNING || status === AgentStatus.INITIALIZING) {
      return StreamingState.Responding;
    }
    return StreamingState.Idle;
  }, [status, hasPendingApprovals]);

  const isInputActive =
    (streamingState === StreamingState.Idle ||
      streamingState === StreamingState.Responding) &&
    status !== undefined &&
    !isTerminalStatus(status);

  // ── Timer (resets each time we enter Responding) ──
  // （タイマー。Responding に入るたびにリセットする）
  // 【補足】前回の streamingState を ref に覚えておき、Responding への遷移を検出したら timerResetKey を
  // 増やす。useTimer（./useTimer.ts）はこのキーが変わると経過時間を 0 からカウントし直す。

  const [timerResetKey, setTimerResetKey] = useState(0);
  const prevStreamingRef = useRef(streamingState);
  useEffect(() => {
    if (
      streamingState === StreamingState.Responding &&
      prevStreamingRef.current !== StreamingState.Responding
    ) {
      setTimerResetKey((k) => k + 1);
    }
    prevStreamingRef.current = streamingState;
  }, [streamingState]);

  const elapsedTime = useTimer(
    streamingState === StreamingState.Responding,
    timerResetKey,
  );

  return {
    status,
    streamingState,
    isInputActive,
    elapsedTime,
    lastPromptTokenCount,
  };
}

// ─── Defaults ───────────────────────────────────────────────
// （既定値）
// 【補足】`as const` で readonly なタプル型として固定する。モジュールの定数なので参照が不変であり、
// useEffect の依存配列に入れても毎回再購読されない。

const DEFAULT_EVENTS = [
  AgentEventType.STATUS_CHANGE,
  AgentEventType.TOOL_WAITING_APPROVAL,
  AgentEventType.TOOL_RESULT,
] as const;
