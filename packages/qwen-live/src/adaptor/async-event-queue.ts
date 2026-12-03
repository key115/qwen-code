/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Bounded single-consumer push queue backing an adaptor's event stream.
 *
 * The orchestrator's pump is the sole consumer and may drop and
 * resubscribe (backoff); a new subscribe takes the queue over and ends
 * the previous iterator — events buffered between subscriptions are
 * retained, so a resubscribing pump can never lose a turn_complete.
 *
 * Overflow policy: drop the oldest `progress` events first (they are
 * advisory), else the oldest event, and count the drops so tests can
 * pin the behavior.
 *
 * 日本語
 * アダプターのイベントストリームを支える、容量制限付き・単一消費者のプッシュ型キュー。
 *
 * オーケストレーターのポンプ（イベントを汲み出すループ）が唯一の消費者であり、切断して
 * 再購読（バックオフ付き）することがある。新しい subscribe はキューを引き継ぎ、前のイテレータを終了させる。
 * 購読と購読の間にバッファされたイベントは保持されるので、再購読したポンプが turn_complete を失うことはない。
 *
 * あふれ時の方針: 最も古い `progress` イベントから先に捨て（参考情報に過ぎないため）、
 * 無ければ最も古いイベントを捨てる。テストで挙動を固定できるよう、捨てた数を数える（onDrop）。
 * 【補足】このファイルの役割: 上記のとおり。acp-adaptor.ts がセッションごとに 1 つ生成し、
 * ACP 通知から変換した BackendEvent を push()、events() で subscribe() を返す。
 * 【注意: 実装との差異】evictOne() は 'progress' だけでなく 'activity' イベントも優先的に捨てる対象にしている。
 */

export interface AsyncEventQueueOptions {
  capacity?: number;
  onDrop?: (dropped: number) => void;
}

// 【補足】next() で待機中の消費者。resolve で値を渡し、detach で AbortSignal のリスナーを外す。
interface Waiter<T> {
  resolve: (result: IteratorResult<T>) => void;
  detach?: () => void;
}

export class AsyncEventQueue<T> {
  private readonly capacity: number;
  private readonly onDrop?: (dropped: number) => void;
  private buffered: T[] = [];
  private waiters: Array<Waiter<T>> = [];
  private ended = false;

  constructor(options: AsyncEventQueueOptions = {}) {
    this.capacity = options.capacity ?? 500;
    this.onDrop = options.onDrop;
  }

  // 【補足】イベントを追加する。待機中の消費者がいればバッファを経由せず直接渡し、
  // いなければバッファに積む。容量を超えたら evictOne() で 1 件捨てる。end() 後は無視。
  push(item: T): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      if (waiter.detach) waiter.detach();
      waiter.resolve({ value: item, done: false });
      return;
    }
    this.buffered.push(item);
    if (this.buffered.length > this.capacity) {
      this.evictOne();
    }
  }

  // 【補足】キューを終了する。待機中の消費者すべてに done: true を返す（for await ループが終わる）。
  // `undefined as never` は、done: true のときは値を使わないので型チェックを通すための書き方。
  end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) {
      if (waiter.detach) waiter.detach();
      waiter.resolve({ value: undefined as never, done: true });
    }
  }

  subscribe(options: { signal?: AbortSignal } = {}): AsyncIterable<T> {
    // A new subscription takes over: the previous iterator must end or
    // the pump's resubscribe would double-consume.
    // 新しい購読が引き継ぐ。前のイテレータを終了させないと、ポンプの再購読で二重に消費されてしまう。
    for (const stale of this.waiters.splice(0)) {
      if (stale.detach) stale.detach();
      stale.resolve({ value: undefined as never, done: true });
    }
    const signal = options.signal;
    if (signal?.aborted) {
      return this.abortedIterable();
    }
    // The iterator closures below need the queue instance; an arrow-bound
    // alternative would re-alias `this` anyway.
    // 下のイテレータのクロージャはキューのインスタンスを必要とする。アロー関数で束縛する方法でも
    // 結局 `this` を別名で参照することになる。
    // 【補足】next() は this を持たないオブジェクトリテラル内の関数なので、外側の this を queue に退避している。
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const queue = this;
    // 【補足】非同期イテラブル（for await で回せるオブジェクト）を返す。next() は
    // 1. バッファにあれば即座に返す、2. 終了済みなら done、3. それ以外は waiter を登録して push() を待つ。
    // signal が abort されたら待機を解除して done を返す。
    return {
      [Symbol.asyncIterator](): AsyncIterator<T> {
        return {
          next: async (): Promise<IteratorResult<T>> => {
            if (queue.buffered.length > 0) {
              const value = queue.buffered.shift() as T;
              return { value, done: false };
            }
            if (queue.ended) {
              return { value: undefined as never, done: true };
            }
            return await new Promise<IteratorResult<T>>((resolve) => {
              const waiter: Waiter<T> & { detach?: () => void } = { resolve };
              queue.waiters.push(waiter);
              const onAbort = () => {
                const index = queue.waiters.indexOf(waiter);
                if (index !== -1) queue.waiters.splice(index, 1);
                resolve({ value: undefined as never, done: true });
              };
              waiter.detach = () =>
                signal?.removeEventListener('abort', onAbort);
              signal?.addEventListener('abort', onAbort, { once: true });
            });
          },
        };
      },
    };
  }

  get size(): number {
    return this.buffered.length;
  }

  private evictOne(): void {
    // Progress-shaped events drop first; identify by the `type` field the
    // BackendEvent union carries. Anything without it falls back to
    // oldest-first.
    // 進捗系のイベントを先に捨てる。BackendEvent ユニオンが持つ `type` フィールドで識別する。
    // それを持たないものは、最も古いものから捨てる方式に戻る。
    let index = this.buffered.findIndex((item) =>
      ['progress', 'activity'].includes((item as { type?: string }).type ?? ''),
    );
    if (index === -1) index = 0;
    this.buffered.splice(index, 1);
    this.onDrop?.(1);
  }

  // 【補足】購読時点で既に abort 済みの場合に返す、すぐに終了する空のイテラブル。
  private abortedIterable(): AsyncIterable<T> {
    let done = false;
    return {
      [Symbol.asyncIterator]: (): AsyncIterator<T> => ({
        next: (): Promise<IteratorResult<T>> => {
          if (done)
            return Promise.resolve({ value: undefined as never, done: true });
          done = true;
          return Promise.resolve({ value: undefined as never, done: true });
        },
      }),
    };
  }
}
