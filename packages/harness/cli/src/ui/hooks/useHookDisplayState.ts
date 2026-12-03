/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザー定義の hooks（ツール実行前後などに走る外部コマンド）の実行状況を
// 画面の状態行に「フック実行中 (1/3) …」のように表示するためのデータを作るフック。
// core が発行する CoreEvent.HookStart / HookEnd を購読し、同じ batchId のイベントを 1 つの「バッチ」にまとめる。
// 主な呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx の useHookDisplayState()（戻り値 activeHooks を表示側へ渡す）。
// 表示のちらつきを防ぐため 3 つの時間定数で表示タイミングを制御している:
//   DEBOUNCE_MS（すぐ終わるものは出さない）/ MIN_DISPLAY_MS（出したら最低限見せる）/ LINGER_MS（消す前に少し残す）。
// 例: 50ms で終わるフックは一度も表示されない。300ms で終わるフックは 200ms 時点で表示され、表示から 1.5 秒は残る。

import { useState, useEffect } from 'react';
import {
  coreEvents,
  CoreEvent,
  type HookStartPayload,
  type HookEndPayload,
} from '@qwen-code/core';
import { type ActiveHook } from '../types.js';

/** Batches finishing faster than this are never shown in the UI */
// この時間より早く完了したバッチは UI に表示しない。
const DEBOUNCE_MS = 200;

/** Once visible, a batch stays displayed for at least this long */
// 一度表示したバッチは少なくともこの時間だけ表示する。
const MIN_DISPLAY_MS = 1500;

/**
 * After the last visible batch is removed, wait this long before clearing the
 * state. Prevents flicker if another batch starts shortly after.
 */
// 最後の表示中バッチが消えてから状態を消去するまでの待ち時間。
// 次のバッチがすぐに始まってもちらつかないようにする。
const LINGER_MS = 600;

// 【補足】1 回のフック実行（同じイベントで連続実行される複数フックのまとまり）の状態。
// total は予定数、settled は終了済みの hookIndex の集合。settled.size === total で全終了。
// debounceTimer / removalTimer は表示開始・表示終了を遅らせるためのタイマー。
interface Batch {
  id: string;
  total: number;
  startedAt: number;
  endedAt?: number;
  cancelled?: boolean;
  /** hookIndex → entry, for hooks that have started. */
  // 開始済みフックの hookIndex と項目の対応。
  hooks: Map<number, ActiveHook>;
  settled: Set<number>;
  /** Set once the debounce elapses and the batch becomes visible. */
  // 待ち時間を過ぎてバッチが表示されたときに設定する。
  shownAt?: number;
  debounceTimer?: NodeJS.Timeout;
  removalTimer?: NodeJS.Timeout;
}

// 【補足】表示対象か: キャンセルされておらず、デバウンス時間を過ぎて表示開始済み（shownAt あり）のもの。
const isVisible = (batch: Batch): boolean =>
  !batch.cancelled && batch.shownAt !== undefined;

/**
 * The batch the status row shows: the most recent visible batch that still has
 * running hooks, else the most recent visible batch that finished and is
 * inside its minimum display window. A finished batch never hides a running
 * one.
 */
// 状態行には、実行中のフックが残る表示済みバッチの中で最新のものを出す。
// なければ、終了したが最短表示時間内にある表示済みバッチのうち最新のものを出す。
// 終了済みが実行中のバッチを覆うことはない。
function selectDisplayedBatch(batches: readonly Batch[]): Batch | undefined {
  const visible = batches.filter(isVisible);
  return visible.findLast((b) => b.settled.size < b.total) ?? visible.at(-1);
}

// 【補足】表示用バッチを、UI に渡す ActiveHook 配列（hookIndex 順）に変換する。
// 各要素に終了済みか（settled）とバッチの開始/終了時刻を付け、経過時間表示に使えるようにする。
function toActiveHooks(batch: Batch | undefined): ActiveHook[] {
  if (!batch) return [];
  return [...batch.hooks.values()]
    .sort((a, b) => a.index - b.index)
    .map((hook) => ({
      ...hook,
      settled: batch.settled.has(hook.index),
      batchStartedAt: batch.startedAt,
      batchEndedAt: batch.endedAt,
    }));
}

/**
 * Groups hook lifecycle events into execution batches and returns the hooks of
 * the batch to display. Core only emits these events for user-visible hooks;
 * batches that run inside a subagent are ignored here.
 */
// フックのライフサイクルイベントを実行バッチにまとめ、表示するバッチに属するフックを返す。
// コアが発行するのはユーザーに見えるフックのイベントだけで、サブエージェント内のバッチはここで無視する。
export const useHookDisplayState = () => {
  const [activeHooks, setActiveHooks] = useState<ActiveHook[]>([]);

  // 【補足】batches は React の state ではなくエフェクト内のローカル変数（クロージャで保持）。
  // タイマーやイベントから頻繁に書き換えるため、表示に必要なときだけ sync() で state（activeHooks）に反映する。
  // 依存配列 [] なのでマウント時に 1 回だけ購読し、アンマウント時に全タイマーを片付ける。
  useEffect(() => {
    const batches: Batch[] = [];
    let lingerTimer: NodeJS.Timeout | undefined;

    const sync = () => {
      setActiveHooks(toActiveHooks(selectDisplayedBatch(batches)));
    };

    // 【補足】バッチを一覧から外す。他に表示中バッチがあればそちらに表示を切り替え、
    // 何も無くなったら LINGER_MS 後に表示を空にする（直後に次のバッチが来たときのちらつき防止）。
    const removeBatch = (batch: Batch) => {
      const idx = batches.indexOf(batch);
      if (idx !== -1) batches.splice(idx, 1);
      clearTimeout(batch.debounceTimer);
      clearTimeout(batch.removalTimer);

      if (batches.some(isVisible)) {
        sync();
        return;
      }
      // Keep the last frame while a pending batch may still become visible,
      // or while a clear is already scheduled.
      // 保留中のバッチが今後表示される可能性がある間や、すでに消去を予約している間は最後のフレームを保つ。
      if (batches.length > 0 || lingerTimer) return;
      lingerTimer = setTimeout(() => {
        lingerTimer = undefined;
        if (!batches.some(isVisible)) setActiveHooks([]);
      }, LINGER_MS);
    };

    // 【補足】フック開始イベント。agentId 付き（サブエージェント内の実行）は表示対象外。
    // 新しい batchId なら Batch を作り、DEBOUNCE_MS 後に表示開始するタイマーを仕掛ける。
    const handleHookStart = (payload: HookStartPayload) => {
      if (payload.agentId) return;

      if (lingerTimer) {
        clearTimeout(lingerTimer);
        lingerTimer = undefined;
      }

      let batch = batches.find((b) => b.id === payload.batchId);
      if (!batch) {
        const created: Batch = {
          id: payload.batchId,
          total: payload.totalHooks,
          startedAt: Date.now(),
          hooks: new Map(),
          settled: new Set(),
        };
        created.debounceTimer = setTimeout(() => {
          created.debounceTimer = undefined;
          created.shownAt = Date.now();
          sync();
        }, DEBOUNCE_MS);
        batches.push(created);
        batch = created;
      }

      batch.hooks.set(payload.hookIndex, {
        eventName: payload.eventName,
        index: payload.hookIndex,
        total: batch.total,
        statusMessage: payload.statusMessage,
        settled: false,
      });
      if (isVisible(batch)) sync();
    };

    // 【補足】フック終了イベント。処理の分岐:
    // 1. 未知のバッチ、または同じ hookIndex の重複終了なら無視。
    // 2. キャンセルされたらバッチ全体をキャンセル扱いにして非表示にする（全部終わったら削除）。
    // 3. まだ未終了のフックがあれば表示を更新して待つ。
    // 4. 全終了: 一度も表示していなければ即削除。表示済みなら MIN_DISPLAY_MS に達するまで残してから削除。
    const handleHookEnd = (payload: HookEndPayload) => {
      const batch = batches.find((b) => b.id === payload.batchId);
      if (!batch || batch.settled.has(payload.hookIndex)) return;
      batch.settled.add(payload.hookIndex);

      if (payload.cancelled || batch.cancelled) {
        batch.cancelled = true;
        clearTimeout(batch.debounceTimer);
        clearTimeout(batch.removalTimer);
        // Do not publish cancelled hooks as completed progress or retain a
        // misleading final frame. Keep the batch until its remaining ends arrive.
        // キャンセルしたフックを完了済みの進捗として出したり、誤解を招く最終フレームを残したりしない。
        // 残りの終了イベントが届くまでバッチは保持する。
        sync();
        if (batch.settled.size === batch.total) removeBatch(batch);
        return;
      }

      if (batch.settled.size < batch.total) {
        if (isVisible(batch)) sync();
        return;
      }

      batch.endedAt = Date.now();

      // Finished within the debounce window: never shown, nothing to hold.
      // 表示前の待ち時間内に終了したため、一度も表示されておらず、保持するものもない。
      if (batch.shownAt === undefined) {
        removeBatch(batch);
        return;
      }

      // Publish the final execution time even when only the linger frame remains.
      // 表示をしばらく残す最終フレームだけになっても、最終的な実行時間を通知する。
      sync();
      const remaining = MIN_DISPLAY_MS - (Date.now() - batch.shownAt);
      if (remaining <= 0) {
        removeBatch(batch);
        return;
      }
      batch.removalTimer = setTimeout(() => removeBatch(batch), remaining);
    };

    coreEvents.on(CoreEvent.HookStart, handleHookStart);
    coreEvents.on(CoreEvent.HookEnd, handleHookEnd);

    return () => {
      coreEvents.off(CoreEvent.HookStart, handleHookStart);
      coreEvents.off(CoreEvent.HookEnd, handleHookEnd);
      for (const batch of batches) {
        clearTimeout(batch.debounceTimer);
        clearTimeout(batch.removalTimer);
      }
      batches.length = 0;
      clearTimeout(lingerTimer);
      lingerTimer = undefined;
    };
  }, []);

  return activeHooks;
};
