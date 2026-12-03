/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモンのユーザー入力キュー（pending prompt queue）の変化を知らせる
// サイドチャネル。daemon/session/DaemonSessionProvider.tsx が SSE フレームを publishPendingPromptEvent()
// に流し込み、hooks/useQueuedPrompts.ts がバージョン/イベントを購読してキューのスナップショットを
// 再取得する。daemon/index.ts と daemon-react-sdk.ts から再エクスポートされる。
import {
  PENDING_PROMPT_ADDED_EVENT,
  PENDING_PROMPT_STARTED_EVENT,
  PENDING_PROMPT_COMPLETED_EVENT,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonPendingPromptAddedEvent,
  DaemonPendingPromptStartedEvent,
  DaemonPendingPromptCompletedEvent,
  DaemonTurnCompleteEvent,
  DaemonTurnErrorEvent,
} from '@qwen-code/sdk/daemon';

/**
 * Simple version counter for pending-prompt queue changes.
 *
 * The daemon publishes `pending_prompt_added`, `pending_prompt_started`,
 * and `pending_prompt_completed` SSE events whenever a daemon-owned user queue
 * changes. This sidechannel increments a version counter on each event, and
 * consumers re-fetch their authoritative pending and mid-turn snapshots.
 *
 * This is intentionally simpler than `midTurnInjectedSidechannel`: the web UI
 * owns one active daemon event stream per browser runtime, so a monotonic
 * counter plus a small bounded event buffer is enough for completion callbacks.
 * Events still carry `sessionId` so consumers can ignore stale frames during
 * session switches.
 *
 * 日本語
 * 保留プロンプトキューの変化を表すシンプルなバージョンカウンター。
 *
 * デーモンは、デーモン所有のユーザーキューが変化するたびに `pending_prompt_added`、
 * `pending_prompt_started`、`pending_prompt_completed` の SSE イベントを発行する。この
 * サイドチャネルはイベントごとにバージョンカウンターを増やし、購読側は権威ある保留キューと
 * ターン途中（mid-turn）のスナップショットを再取得する。
 *
 * これは意図的に `midTurnInjectedSidechannel` より単純にしてある。Web UI はブラウザランタイム
 * ごとにアクティブなデーモンイベントストリームを 1 本だけ持つので、単調増加カウンターと小さな
 * 上限付きイベントバッファで完了コールバックには十分だからである。イベントには引き続き
 * `sessionId` が含まれるので、購読側はセッション切り替え中の古いフレームを無視できる。
 *
 * 【補足】状態は 2 種類: version（キュー変化の回数、変化検知用）と events（turn_complete /
 * turn_error も含むイベントのバッファ、最大 MAX_PENDING_PROMPT_EVENTS 件）。購読側は
 * events を処理したら consumePendingPromptEvents() で処理済み分を取り除く。
 */

const versionListeners = new Set<() => void>();
const eventListeners = new Set<() => void>();
const MAX_PENDING_PROMPT_EVENTS = 200;
let version = 0;
let events: PendingPromptSidechannelEvent[] = [];

// 【補足】ユニオン型（union type）: 5 種類のイベント型のいずれか。`type` フィールドで判別できる
// 判別共用体（discriminated union）として扱われる。
export type PendingPromptSidechannelEvent =
  | DaemonPendingPromptAddedEvent
  | DaemonPendingPromptStartedEvent
  | DaemonPendingPromptCompletedEvent
  | DaemonTurnCompleteEvent
  | DaemonTurnErrorEvent;

export function getPendingPromptVersion(): number {
  return version;
}

export function getPendingPromptEvents(): readonly PendingPromptSidechannelEvent[] {
  return events;
}

export function subscribePendingPromptVersion(
  listener: () => void,
): () => void {
  versionListeners.add(listener);
  return () => {
    versionListeners.delete(listener);
  };
}

export function subscribePendingPromptEvents(listener: () => void): () => void {
  eventListeners.add(listener);
  return () => {
    eventListeners.delete(listener);
  };
}

// 【補足】バージョンを 1 増やして購読者へ通知する。1 つのリスナーが例外を投げても他のリスナーへの
// 通知が止まらないよう、try/catch で個別に握りつぶしてログだけ出す。
export function bumpPendingPromptVersion(): void {
  version++;
  for (const listener of versionListeners) {
    try {
      listener();
    } catch (error) {
      console.error('[pendingPromptVersion] listener error', error);
    }
  }
}

function notifyPendingPromptEvents(): void {
  for (const listener of eventListeners) {
    try {
      listener();
    } catch (error) {
      console.error('[pendingPromptEvents] listener error', error);
    }
  }
}

// 【補足】処理済みイベントをオブジェクトの同一性（参照）で取り除く。何も取り除かれなければ
// 通知しない（無駄な再レンダーを避ける）。
export function consumePendingPromptEvents(
  handled: readonly PendingPromptSidechannelEvent[],
): void {
  if (handled.length === 0) return;
  const handledSet = new Set(handled);
  const next = events.filter((event) => !handledSet.has(event));
  if (next.length === events.length) return;
  events = next;
  notifyPendingPromptEvents();
}

// 【補足】生の SSE フレームを受け取り、対象イベントならバッファへ追加（古いものは slice で切り捨て）
// して通知する。キュー変化イベント（added/started/completed）の場合のみバージョンも上げる。
// 戻り値は「このサイドチャネルが扱うイベントだったか」。
export function publishPendingPromptEvent(event: unknown): boolean {
  const parsed = parsePendingPromptEvent(event);
  if (!parsed) return false;
  events = [...events, parsed].slice(-MAX_PENDING_PROMPT_EVENTS);
  notifyPendingPromptEvents();
  if (
    parsed.type === PENDING_PROMPT_ADDED_EVENT ||
    parsed.type === PENDING_PROMPT_STARTED_EVENT ||
    parsed.type === PENDING_PROMPT_COMPLETED_EVENT
  ) {
    bumpPendingPromptVersion();
  }
  return true;
}

/**
 * Parse a raw daemon SSE frame and return true if it's a pending-prompt
 * event that should bump the version counter.
 *
 * 日本語
 * 生のデーモン SSE フレームを解析し、バージョンカウンターを上げるべき保留プロンプトイベントなら
 * true を返す。
 * 【注意: 実装との差異】実際には parsePendingPromptEvent() を使うため、バージョンを上げない
 * turn_complete / turn_error（promptId 付き）でも true になる。
 */
export function isPendingPromptEvent(event: unknown): boolean {
  return parsePendingPromptEvent(event) !== undefined;
}

// 【補足】sessionId（文字列）を持つことを前提に、
//   - pending_prompt_added / started / completed で promptId を持つもの
//   - turn_complete / turn_error で promptId を持つもの
// だけを PendingPromptSidechannelEvent として受け入れる。それ以外は undefined。
function parsePendingPromptEvent(
  event: unknown,
): PendingPromptSidechannelEvent | undefined {
  if (!event || typeof event !== 'object') return undefined;
  const record = event as Record<string, unknown>;
  const type = record['type'];
  const data = record['data'];
  if (!data || typeof data !== 'object') return undefined;
  const dataRecord = data as Record<string, unknown>;
  if (typeof dataRecord['sessionId'] !== 'string') return undefined;
  if (
    (type === PENDING_PROMPT_ADDED_EVENT ||
      type === PENDING_PROMPT_STARTED_EVENT ||
      type === PENDING_PROMPT_COMPLETED_EVENT) &&
    typeof dataRecord['promptId'] === 'string'
  ) {
    return event as PendingPromptSidechannelEvent;
  }
  if (
    (type === 'turn_complete' || type === 'turn_error') &&
    typeof dataRecord['promptId'] === 'string'
  ) {
    return event as PendingPromptSidechannelEvent;
  }
  return undefined;
}
