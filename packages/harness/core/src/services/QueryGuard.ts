/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「LLM への問い合わせ（クエリ）が同時に 2 本走らない」ことを保証する同期的な状態機械。
// - 主な利用者: harness/cli/src/ui/AppContainer.tsx（ユーザーのプロンプト送信）、
//   harness/cli/src/ui/hooks/useQueueProcessor.ts と core/src/services/queueProcessor.ts（入力キューの順次処理）。
// - React の state（useState）は更新が非同期にまとめられる（batching）ため、「今実行中か」の判定に使うと
//   一瞬の隙に二重送信が起きる。そこで React 外部のオブジェクトに状態を持ち、同期的に判定する。
// - 「世代（generation）」番号で、キャンセル済みの古いクエリの後片付け（finally）が新しいクエリの状態を
//   誤って idle に戻すのを防ぐ。

/**
 * Synchronous state machine for the query lifecycle, compatible with
 * React's `useSyncExternalStore`.
 *
 * Three states:
 *   idle        - no query, safe to dequeue and process
 *   dispatching - an item was dequeued, async chain hasn't reached onQuery yet
 *   running     - onQuery called tryStart(), query is executing
 *
 * Transitions:
 *   idle -> dispatching  (reserve)
 *   dispatching -> running  (tryStart)
 *   idle -> running  (tryStart, for direct user submissions)
 *   running -> idle  (end / forceEnd)
 *   dispatching -> idle  (cancelReservation, when processQueueIfReady fails)
 *
 * `isActive` returns true for both dispatching and running, preventing
 * re-entry from the queue processor during the async gap.
 *
 * Usage with React:
 *   const queryGuard = useRef(new QueryGuard()).current
 *   const isQueryActive = useSyncExternalStore(
 *     queryGuard.subscribe,
 *     queryGuard.getSnapshot,
 *   )
 *
 * 日本語
 * クエリのライフサイクルを表す同期的な状態機械。React の `useSyncExternalStore` と互換。
 *
 * 3 つの状態:
 *   idle        - クエリなし。キューから取り出して処理してよい
 *   dispatching - 項目をキューから取り出したが、非同期処理の連鎖がまだ onQuery に到達していない
 *   running     - onQuery が tryStart() を呼び、クエリ実行中
 *
 * 遷移:
 *   idle -> dispatching  (reserve)
 *   dispatching -> running  (tryStart)
 *   idle -> running  (tryStart。ユーザーが直接送信した場合)
 *   running -> idle  (end / forceEnd)
 *   dispatching -> idle  (cancelReservation。processQueueIfReady が失敗したとき)
 *
 * `isActive` は dispatching と running の両方で true を返し、非同期の隙間で
 * キュー処理が再入（re-entry）するのを防ぐ。
 *
 * React での使い方: 上のコード例のとおり（useRef で 1 つのインスタンスを保持し、
 * useSyncExternalStore で購読する）。
 */
export class QueryGuard {
  private _status: 'idle' | 'dispatching' | 'running' = 'idle';
  private _generation = 0;
  private _listeners = new Set<() => void>();

  /**
   * Reserve the guard for queue processing. Transitions idle -> dispatching.
   * Returns false if not idle (another query or dispatch in progress).
   *
   * 日本語
   * キュー処理のためにガードを予約する。idle -> dispatching に遷移する。
   * idle でなければ（別のクエリやディスパッチが進行中なら）false を返す。
   */
  reserve(): boolean {
    if (this._status !== 'idle') return false;
    this._status = 'dispatching';
    this._notify();
    return true;
  }

  /**
   * Cancel a reservation when processQueueIfReady had nothing to process.
   * Transitions dispatching -> idle.
   *
   * 日本語
   * processQueueIfReady に処理するものがなかったとき、予約を取り消す。dispatching -> idle に遷移する。
   */
  cancelReservation(): void {
    if (this._status !== 'dispatching') return;
    this._status = 'idle';
    this._notify();
  }

  /**
   * Start a query. Returns the generation number on success,
   * or null if a query is already running (concurrent guard).
   * Accepts transitions from both idle (direct user submit)
   * and dispatching (queue processor path).
   *
   * 日本語
   * クエリを開始する。成功すれば世代番号を返し、既にクエリが実行中なら null を返す（同時実行ガード）。
   * idle（ユーザーの直接送信）と dispatching（キュー処理経由）の両方からの遷移を受け付ける。
   * 【補足】返された世代番号は呼び出し側が保持し、終了時に end(generation) へ渡す。
   */
  tryStart(): number | null {
    if (this._status === 'running') return null;
    this._status = 'running';
    ++this._generation;
    this._notify();
    return this._generation;
  }

  /**
   * End a query. Returns true if this generation is still current
   * (meaning the caller should perform cleanup). Returns false if a
   * newer query has started (stale finally block from a cancelled query).
   *
   * 日本語
   * クエリを終了する。この世代がまだ最新なら true を返す（呼び出し側は後片付けを行うべき）。
   * より新しいクエリが始まっていれば false を返す（キャンセル済みクエリの古い finally ブロックからの呼び出し）。
   * 【補足】例: クエリ 1（世代 1）をキャンセル → forceEnd で世代 2 に → クエリ 3（世代 3）開始。
   * その後クエリ 1 の finally が end(1) を呼んでも世代不一致で無視され、クエリ 3 は running のまま保たれる。
   */
  end(generation: number): boolean {
    if (this._generation !== generation) return false;
    if (this._status !== 'running') return false;
    this._status = 'idle';
    this._notify();
    return true;
  }

  /**
   * Force-end the current query regardless of generation.
   * Used by onCancel where any running query should be terminated.
   * Increments generation so stale finally blocks from the cancelled
   * query's promise rejection will see a mismatch and skip cleanup.
   *
   * 日本語
   * 世代に関係なく現在のクエリを強制終了する。実行中のクエリを必ず止めたい onCancel で使う。
   * 世代番号を進めるので、キャンセルされたクエリの Promise が reject した後に走る古い finally ブロックは
   * 不一致を検出して後片付けをスキップする。
   */
  forceEnd(): void {
    if (this._status === 'idle') return;
    this._status = 'idle';
    ++this._generation;
    this._notify();
  }

  /**
   * Is the guard active (dispatching or running)?
   * Always synchronous -- not subject to React state batching delays.
   *
   * 日本語
   * ガードが有効（dispatching または running）か。
   * 常に同期的に評価され、React の state 更新のまとめ処理（batching）による遅延の影響を受けない。
   */
  get isActive(): boolean {
    return this._status !== 'idle';
  }

  get generation(): number {
    return this._generation;
  }

  // --
  // useSyncExternalStore interface
  // （useSyncExternalStore 用のインターフェース）
  // 【補足】subscribe / getSnapshot はメソッドではなくアロー関数のプロパティとして定義している。
  // こうすると this がインスタンスに固定され、`queryGuard.subscribe` のようにメソッドだけを
  // 取り出して React に渡しても正しく動き、参照も常に同じ（安定）になる。

  /** Subscribe to state changes. Stable reference -- safe as useEffect dep. （状態変化を購読する。参照が安定しているので useEffect の依存配列に入れても安全。戻り値は購読解除関数） */
  subscribe = (listener: () => void): (() => void) => {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  };

  /** Snapshot for useSyncExternalStore. Returns `isActive`. （useSyncExternalStore 用のスナップショット。`isActive` と同じ値を返す） */
  getSnapshot = (): boolean => this._status !== 'idle';

  // 【補足】状態が変わるたびに全購読者へ通知し、React に再描画を促す。
  private _notify(): void {
    for (const listener of this._listeners) {
      listener();
    }
  }
}
