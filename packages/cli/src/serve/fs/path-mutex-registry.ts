/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: キー（通常はファイルパス）ごとの非同期ミューテックス（排他ロック）。
// 同じキーに対する処理を到着順に 1 つずつ直列実行させ、同一ファイルへの並行書き込みによる
// 競合（読み取り→変更→書き込みの割り込み）を防ぐ。
// - 主な利用元: serve/server/fs-factory.ts（pathLocks）、serve/server/pr-watch-deps.ts・
//   pr-watch-drain.ts・session-pr-refresh.ts（PR 監視ファイルの読み書き）。
// - Java の synchronized や ReentrantLock と違い、スレッドではなく Promise の連鎖でロックを表現する。
//   ロックは再入不可（同じキーで入れ子に runExclusive するとデッドロックする）。
export class PathMutexRegistry {
  // 【補足】キーごとの「待ち行列の末尾（tail）」となる Promise。これが解決すれば、そのキーの
  // 先行処理がすべて終わったことを意味する。
  private readonly tails = new Map<string, Promise<void>>();

  // 【補足】key のロックを取得して fn を実行し、終了後（成功・失敗・中断いずれでも）に解放する。
  // 手順:
  // 1. 既に abort 済みなら即例外
  // 2. 直前の tail（previous）を取得し、自分の解放を表す current を作る
  // 3. 新しい tail =「previous の完了後、さらに current の完了を待つ」Promise を登録
  //    （previous の失敗は catch で無視し、ロックの連鎖を途切れさせない）
  // 4. previous の完了を待つ（signal があれば abort で待機を打ち切って reject）
  // 5. fn を実行し、finally で release() して後続に順番を渡す
  // 中断された待機者も tail の連鎖には残るため、後続は中断者の先行者の完了まで正しく待たされる。
  async runExclusive<T>(
    key: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const previous = this.tails.get(key) ?? Promise.resolve();
    // 【補足】`let release!:` の `!` は確定代入アサーション（definite assignment assertion）。
    // Promise のコンストラクタ内で同期的に代入されることをコンパイラに伝えている。
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => current);
    this.tails.set(key, tail);
    // A cancelled waiter still follows its predecessor; deleting its tail
    // early would let the next caller bypass the current lock owner.
    // 中断された待機者もその先行者の後ろに並び続ける。その tail を早く削除してしまうと、
    // 次の呼び出し側が現在のロック所有者を飛び越えてしまう。
    // 【補足】自分の tail が最後尾のまま完了したら Map から削除し、メモリリークを防ぐ。
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    try {
      if (signal) {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            signal.removeEventListener('abort', onAbort);
            reject(signal.reason);
          };
          signal.addEventListener('abort', onAbort, { once: true });
          void previous
            .catch(() => undefined)
            .then(() => {
              signal.removeEventListener('abort', onAbort);
              resolve();
            });
          if (signal.aborted) onAbort();
        });
      } else {
        await previous.catch(() => undefined);
      }
      signal?.throwIfAborted();
      return await fn();
    } finally {
      release();
    }
  }
}
