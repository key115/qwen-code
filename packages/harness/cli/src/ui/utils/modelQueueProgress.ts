/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModelQueueProps } from '../types.js';
import type { SystemMessage } from '@qwen-code/core';
import { clamp } from '../../ink/layout/geometry.js';

// 【補足】このファイルの役割: サーバーから届く「モデルのキュー待ち状態」イベント（SystemMessage）を、
// TUI の進捗バー表示用データ（ModelQueueProps）に変換する。
// 呼び出し元: ui/hooks/useLocalTuiSessionOrchestrator.ts（イベント受信のたびに前回値と合わせて呼ぶ）。
// 混雑時に API が順番待ちになったとき、ユーザーに「待っている」ことと大まかな進み具合を見せるためのもの。

// 【補足】値が空でない文字列ならそのまま、それ以外（空文字列・数値・null など）は undefined にする。
// typeof ではなく constructor === String で判定している（new String() の文字列オブジェクトも通す）。
function asNonEmptyString(value: unknown): string | undefined {
  return value != null &&
    (value as { constructor?: unknown }).constructor === String
    ? (value as string) || undefined
    : undefined;
}

// 【補足】Pick<T, K> は型 T から指定したプロパティだけを抜き出した型を作るユーティリティ型。
// SystemMessage 全体ではなく、キュー表示に必要なフィールドだけを要求することで、テストなどで
// 最小限のオブジェクトを渡せる。
export type ModelQueueStatusLike = Pick<
  SystemMessage,
  | 'status'
  | 'request_id'
  | 'request_set_id'
  | 'model_key'
  | 'queue_type'
  | 'queue_count'
  | 'wait_time_ms'
  | 'queue_wait_elapsed_ms'
  | 'queue_max_wait_ms'
  | 'service_available'
>;

// 【補足】待機中の進捗は最大 95% で止め、100% は 'ready'（実行開始）になったときだけ表示する。
// 最初から 3% は表示して「動いている」ことを示し、手がかりが無いときは前回値に 4% ずつ足す。
const MAX_QUEUED_PROGRESS = 95;
const DEFAULT_INITIAL_PROGRESS = 3;
const FALLBACK_PROGRESS_STEP = 4;

// 【補足】待機中の進捗（%）を、使える情報の優先順位で計算する:
// 1. キュー内の順番（queueCount）と最初の順番（initialQueueCount）がわかれば、何人分進んだかの割合。
//    例: 最初 10 番目 → 今 4 番目 なら 6/10 = 60% × 0.95 ≒ 57%。
// 2. 経過時間と最大待ち時間がわかれば、その割合。
// 3. どちらも無ければ前回値 + 4%。
function calculateQueueProgress(
  previous: ModelQueueProps | undefined,
  queueCount: number | undefined,
  initialQueueCount: number | undefined,
  waitElapsedMs: number | undefined,
  maxWaitMs: number | undefined,
): number {
  if (
    queueCount !== undefined &&
    initialQueueCount !== undefined &&
    initialQueueCount > 0
  ) {
    const remaining = clamp(queueCount, 0, initialQueueCount);
    const completedRatio = (initialQueueCount - remaining) / initialQueueCount;
    return clamp(
      Math.round(completedRatio * MAX_QUEUED_PROGRESS),
      DEFAULT_INITIAL_PROGRESS,
      MAX_QUEUED_PROGRESS,
    );
  }

  if (
    waitElapsedMs !== undefined &&
    maxWaitMs !== undefined &&
    maxWaitMs > 0
  ) {
    const elapsedRatio = clamp(waitElapsedMs / maxWaitMs, 0, 1);
    return clamp(
      Math.round(elapsedRatio * MAX_QUEUED_PROGRESS),
      DEFAULT_INITIAL_PROGRESS,
      MAX_QUEUED_PROGRESS,
    );
  }

  return clamp(
    (previous?.progress ?? 0) + FALLBACK_PROGRESS_STEP,
    DEFAULT_INITIAL_PROGRESS,
    MAX_QUEUED_PROGRESS,
  );
}

// 【補足】前回の進捗が同じリクエストのものか判定する。request_set_id（複数リクエストのまとまり）が
// どちらかにあればそれで比較し、無ければ request_id で比較する。別リクエストの進捗を引き継がないため。
function isSameQueue(
  previous: ModelQueueProps | undefined,
  requestSetId: string | undefined,
  requestId: string | undefined,
): boolean {
  if (previous === undefined) {
    return false;
  }
  if (previous.requestSetId !== undefined || requestSetId !== undefined) {
    return previous.requestSetId === requestSetId;
  }
  return previous.requestId === requestId;
}

export function modelQueueFromStatusEvent(
  event: ModelQueueStatusLike,
  previous?: ModelQueueProps,
): ModelQueueProps {
  const status = event.status === 'ready' ? 'ready' : 'queued';
  const queueCount = event.queue_count;
  const waitTimeMs = event.wait_time_ms;
  const waitElapsedMs = event.queue_wait_elapsed_ms;
  const maxWaitMs = event.queue_max_wait_ms;
  const requestId = asNonEmptyString(event.request_id);
  const requestSetId = asNonEmptyString(event.request_set_id);
  // 【補足】前回値を引き継ぐ条件: 同じキューであり、かつ「前回 ready だったのに今回 queued に戻った」
  // （新しい待ちが始まった）ケースではないこと。引き継いだ場合は Math.max で進捗が後退しないようにし、
  // 順番が一時的に増えてもバーが戻ってユーザーを混乱させないようにしている。
  const previousForQueue =
    isSameQueue(previous, requestSetId, requestId) &&
    !(previous?.status === 'ready' && status !== 'ready')
      ? previous
      : undefined;
  const initialQueueCount =
    previousForQueue?.initialQueueCount ??
    (queueCount !== undefined && queueCount > 0 ? queueCount : undefined);
  const progress =
    status === 'ready'
      ? 100
      : Math.max(
          previousForQueue?.progress ?? 0,
          calculateQueueProgress(
            previousForQueue,
            queueCount,
            initialQueueCount,
            waitElapsedMs,
            maxWaitMs,
          ),
        );

  return {
    status,
    requestId,
    requestSetId,
    modelKey: asNonEmptyString(event.model_key),
    queueType: asNonEmptyString(event.queue_type),
    queueCount,
    initialQueueCount,
    waitTimeMs,
    waitElapsedMs,
    maxWaitMs,
    serviceAvailable: event.service_available,
    progress,
  };
}
