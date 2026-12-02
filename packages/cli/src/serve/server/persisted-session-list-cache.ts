/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { SessionArchiveState } from '@qwen-code/qwen-code-core';
import type { BridgeSessionSummary } from '../acp-session-bridge.js';

// 【補足】このファイルの役割: ディスク上に永続化されたセッション一覧のスキャン結果を、
// 短い TTL（session-list.ts では 2 秒）でメモリにキャッシュする仕組み。
// 特徴:
//   - スコープ（ランタイムのベースディレクトリ × ワークスペース × アーカイブ状態）ごとに 1 スロット
//   - シングルフライト（single flight）: 同じスコープのスキャンが実行中なら新たに走らせず相乗りする
//   - 世代番号（generation）による無効化: 実行中スキャンの結果が古い世代なら保存しない
//   - 待機者が全員いなくなったスキャンは AbortController で中断する
//   - 保持するセッション要約の総数に上限を設け、古いものから追い出す（メモリ保護）
// 呼び出し元: packages/cli/src/serve/server/session-list.ts（lookup() で一覧取得、
// invalidateWorkspaceSessionListCache() から invalidate()、waitForSessionListLoad() を
// サイドカー読み込みにも再利用）。

// 【補足】キャッシュのキーとなるスコープ。この 3 つの組が同じなら同じスキャン結果を共有できる。
export interface PersistedSessionListScope {
  runtimeBaseDir: string;
  workspaceCwd: string;
  archiveState: SessionArchiveState;
}

// 【補足】1 回のスキャン結果。sessions は ReadonlyArray / Readonly で包み、キャッシュから
// 返した値を呼び出し側が書き換えないよう型で縛っている（Java の Collections.unmodifiableList に近い
// が、TypeScript では型チェックのみで実行時の保護は無い）。
// truncated は件数上限で打ち切られたか、scanPages/scanDurationMs は計測用の統計値。
export interface PersistedSessionListSnapshot {
  sessions: ReadonlyArray<Readonly<BridgeSessionSummary>>;
  truncated: boolean;
  scanPages: number;
  scanDurationMs: number;
  catalogReadFallbacks?: number;
}

// 【補足】文字列リテラルのユニオン型（Java の enum に相当する使い方）。lookup() の結果が
// 新規スキャン（scan）／キャッシュ命中（cache_hit）／実行中スキャンへの相乗り（single_flight）の
// どれだったかを表し、ログや計測に使われる【推測】。
export type PersistedSessionListCacheStatus =
  | 'scan'
  | 'cache_hit'
  | 'single_flight';

export interface PersistedSessionListLookup {
  status: PersistedSessionListCacheStatus;
  promise: Promise<PersistedSessionListSnapshot>;
  cacheAgeMs?: number;
}

// 【補足】キャッシュ済みの値。completedAt は完了時刻（TTL 判定用）、expiryTimer は TTL 経過時に
// 自動削除するためのタイマー（削除時に clearTimeout するため保持する）。
interface CachedSnapshot {
  snapshot: PersistedSessionListSnapshot;
  completedAt: number;
  expiryTimer: ReturnType<typeof setTimeout>;
}

// 【補足】実行中の読み込み 1 件を表す汎用型（ジェネリクス <T>）。
//   controller: 読み込みを中断するための AbortController
//   promise: 読み込み結果
//   waiterCount: この読み込みを待っている呼び出し元の数（参照カウント）
//   settled: 完了（成功/失敗）済みか
export interface SessionListLoad<T> {
  controller: AbortController;
  promise: Promise<T>;
  waiterCount: number;
  settled: boolean;
}

interface InFlightLoad extends SessionListLoad<PersistedSessionListSnapshot> {
  generation: number;
}

// 【補足】共有の読み込み（load）に「待機者」として参加し、結果を受け取る Promise を返す。
// 手順:
//   1. waiterCount を +1
//   2. 読み込みが完了したら結果（または失敗）をそのまま返す
//   3. 呼び出し元の signal が中断されたら、この待機者だけ AbortError 等で reject して離脱する
//   4. 離脱・完了のどちらでも settle() で waiterCount を -1。未完了のまま待機者が 0 になったら、
//      誰も結果を必要としないので load.controller.abort() で読み込み自体を中止し、onAbandoned を呼ぶ
// settled フラグで resolve/reject の二重実行を防ぐ。
// 例: HTTP クライアント 2 つが同じ一覧を待ち、両方が切断されたらディスクスキャンも止まる。
export function waitForSessionListLoad<T>(
  load: SessionListLoad<T>,
  signal?: AbortSignal,
  onAbandoned?: () => void,
): Promise<T> {
  load.waiterCount += 1;
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      load.waiterCount -= 1;
      if (load.waiterCount === 0 && !load.settled) {
        load.controller.abort(
          new DOMException('No active session list waiters', 'AbortError'),
        );
        onAbandoned?.();
      }
      finish();
    };
    const onAbort = () => {
      if (load.settled) return;
      settle(() => reject(signal?.reason));
    };

    // 【補足】既に中断済みの signal では 'abort' イベントが二度と発火しないため、
    // リスナー登録直後に aborted を確認して即座に処理する。
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    void load.promise.then(
      (result) => settle(() => resolve(result)),
      (error: unknown) => settle(() => reject(error)),
    );
  });
}

// 【補足】スコープ 1 つ分の状態。generation は invalidate() のたびに増える世代番号。
// value（キャッシュ済み結果）と inFlight（実行中の読み込み）は独立して存在しうる。
interface CacheSlot {
  generation: number;
  value?: CachedSnapshot;
  inFlight?: InFlightLoad;
}

export class PersistedSessionListCache {
  private readonly slots = new Map<string, CacheSlot>();
  // 【補足】全スロットで保持中のセッション要約の合計件数。maxRetainedSummaries を超えないよう管理する。
  private retainedSummaries = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly maxRetainedSummaries: number,
  ) {}

  // 【補足】一覧を取得する入口。判定順:
  //   1. 有効期限内のキャッシュがあれば cache_hit（中断済み signal なら reject）
  //   2. 期限切れのキャッシュは捨てる
  //   3. 同じ世代の実行中スキャンがあり、まだ中断されていなければ single_flight で相乗り
  //   4. どれでもなければ loader() で新規スキャン（scan）を開始し、自分を待機者として登録
  // 戻り値の promise は呼び出し元ごとの待機 Promise。loader 自体の Promise は共有される。
  lookup(
    scope: PersistedSessionListScope,
    loader: (signal: AbortSignal) => Promise<PersistedSessionListSnapshot>,
    options: { signal?: AbortSignal } = {},
  ): PersistedSessionListLookup {
    options.signal?.throwIfAborted();
    const key = this.key(scope);
    let slot = this.slots.get(key);
    if (!slot) {
      slot = { generation: 0 };
      this.slots.set(key, slot);
    }

    const now = Date.now();
    if (slot.value) {
      const cacheAgeMs = Math.max(0, now - slot.value.completedAt);
      if (cacheAgeMs < this.ttlMs) {
        const snapshot = slot.value.snapshot;
        // 【補足】Promise.resolve().then(...) で非同期に返すのは、他の経路（scan/single_flight）と
        // 同じく常に非同期で値が届くようにし、呼び出し側の挙動を揃えるため【推測】。
        return {
          status: 'cache_hit',
          promise: Promise.resolve().then(() => {
            options.signal?.throwIfAborted();
            return snapshot;
          }),
          cacheAgeMs,
        };
      }
      this.removeValue(slot);
    }

    if (
      slot.inFlight !== undefined &&
      slot.inFlight.generation === slot.generation &&
      !slot.inFlight.controller.signal.aborted
    ) {
      return {
        status: 'single_flight',
        promise: this.attachWaiter(key, slot, slot.inFlight, options.signal),
      };
    }

    // 【補足】ここから新規スキャン。開始時点の世代番号を控えておき、完了時に比較する。
    // load.promise は直後に代入するまでのプレースホルダー（`as unknown as` は型を強制的に
    // 合わせる二段キャスト。オブジェクト作成と Promise 生成の循環参照を解くための技巧）。
    const generation = slot.generation;
    const controller = new AbortController();
    const load: InFlightLoad = {
      generation,
      controller,
      promise: undefined as unknown as Promise<PersistedSessionListSnapshot>,
      waiterCount: 0,
      settled: false,
    };
    const managed = Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        return loader(controller.signal);
      })
      // 【補足】成功時: このスロットの実行中読み込みが自分のままなら inFlight を外し、
      // 世代が変わっておらず（途中で invalidate されていない）、中断もされておらず、
      // 件数が上限以内のときだけキャッシュに保存する。保存しない場合で値も無ければスロットごと削除。
      // 失敗時: 同様に inFlight を外し、エラーは呼び出し側へ再送出する（失敗はキャッシュしない）。
      .then(
        (snapshot) => {
          load.settled = true;
          const current = this.slots.get(key);
          if (current === slot && current.inFlight === load) {
            current.inFlight = undefined;
            if (
              current.generation === generation &&
              !controller.signal.aborted &&
              snapshot.sessions.length <= this.maxRetainedSummaries
            ) {
              this.installValue(key, current, snapshot);
            } else if (current.value === undefined) {
              this.slots.delete(key);
            }
          }
          return snapshot;
        },
        (error: unknown) => {
          load.settled = true;
          const current = this.slots.get(key);
          if (current === slot && current.inFlight === load) {
            current.inFlight = undefined;
            if (current.value === undefined) this.slots.delete(key);
          }
          throw error;
        },
      );
    load.promise = managed;
    slot.inFlight = load;

    return {
      status: 'scan',
      promise: this.attachWaiter(key, slot, load, options.signal),
    };
  }

  // 【補足】スコープのキャッシュを無効化する（セッションの作成・削除・アーカイブ等の後に
  // session-list.ts の invalidateWorkspaceSessionListCache() から呼ばれる）。
  // 世代番号を進めるので、実行中のスキャンは完了しても結果が保存されない（古いデータの混入防止）。
  // 実行中スキャン自体は中断せず、既存の待機者にはその結果を返す。
  invalidate(scope: PersistedSessionListScope): void {
    const key = this.key(scope);
    const slot = this.slots.get(key);
    if (!slot) return;
    slot.generation += 1;
    this.removeValue(slot);
    if (slot.inFlight === undefined) this.slots.delete(key);
  }

  // 【補足】全キャッシュを破棄する（タイマーも解除）。実行中の読み込みは中断しない。
  clear(): void {
    for (const slot of this.slots.values()) {
      if (slot.value) clearTimeout(slot.value.expiryTimer);
    }
    this.slots.clear();
    this.retainedSummaries = 0;
  }

  // 【補足】スキャン結果をキャッシュに保存する。先に evictFor() で容量を空け、
  // TTL 経過後に自分自身を削除するタイマーを仕掛ける。タイマー発火時、スロットが置き換わって
  // いたり別の値になっていたりすれば何もしない（古いタイマーによる誤削除を防ぐ）。
  // unref() でタイマーがプロセス終了を妨げないようにする。
  private installValue(
    key: string,
    slot: CacheSlot,
    snapshot: PersistedSessionListSnapshot,
  ): void {
    const completedAt = Date.now();
    this.evictFor(snapshot.sessions.length);
    const remainingTtlMs = Math.max(0, this.ttlMs - (Date.now() - completedAt));
    const expiryTimer = setTimeout(() => {
      const current = this.slots.get(key);
      if (current !== slot || current.value?.expiryTimer !== expiryTimer) {
        return;
      }
      this.removeValue(current);
      if (current.inFlight === undefined) this.slots.delete(key);
    }, remainingTtlMs);
    if (typeof expiryTimer.unref === 'function') expiryTimer.unref();
    const value = { snapshot, completedAt, expiryTimer };
    slot.value = value;
    this.retainedSummaries += snapshot.sessions.length;
  }

  // 【補足】これから incomingSummaries 件を追加しても上限を超えないよう、完了時刻が最も古い
  // キャッシュ値から順に追い出す（LRU ではなく「最古の完了」順）。追い出せる値が無くなれば終了。
  private evictFor(incomingSummaries: number): void {
    while (
      this.retainedSummaries + incomingSummaries >
      this.maxRetainedSummaries
    ) {
      let oldest:
        | { key: string; slot: CacheSlot; completedAt: number }
        | undefined;
      for (const [key, slot] of this.slots) {
        if (
          slot.value &&
          (oldest === undefined || slot.value.completedAt < oldest.completedAt)
        ) {
          oldest = { key, slot, completedAt: slot.value.completedAt };
        }
      }
      if (!oldest) return;
      this.removeValue(oldest.slot);
      if (oldest.slot.inFlight === undefined) this.slots.delete(oldest.key);
    }
  }

  private removeValue(slot: CacheSlot): void {
    const value = slot.value;
    if (!value) return;
    clearTimeout(value.expiryTimer);
    this.retainedSummaries -= value.snapshot.sessions.length;
    slot.value = undefined;
  }

  // 【補足】実行中の読み込みに待機者を追加する。全待機者が離脱して読み込みが中断された
  // ときは、onAbandoned コールバックでスロットの inFlight を外し、値も無ければスロットを削除する
  // （中断済みの読み込みに後続リクエストが相乗りしないようにするため）。
  private attachWaiter(
    key: string,
    slot: CacheSlot,
    load: InFlightLoad,
    signal?: AbortSignal,
  ): Promise<PersistedSessionListSnapshot> {
    return waitForSessionListLoad(load, signal, () => {
      const current = this.slots.get(key);
      if (current === slot && current.inFlight === load) {
        current.inFlight = undefined;
        if (current.value === undefined) this.slots.delete(key);
      }
    });
  }

  // 【補足】スコープを文字列キーに変換する。配列を JSON 化することで区切り文字の衝突を避ける。
  // runtimeBaseDir は path.resolve() で正規化し、相対パス表記の違いで別キーにならないようにする。
  private key(scope: PersistedSessionListScope): string {
    return JSON.stringify([
      path.resolve(scope.runtimeBaseDir),
      scope.workspaceCwd,
      scope.archiveState,
    ]);
  }
}
