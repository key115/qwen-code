/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「生成ストリーム（generation stream）」用の小さな非同期キュー。
// メインの会話ターンとは別に、HTTP リクエスト単位で行う補助的な生成（例: `/btw` のような
// 横道の質問やワークスペース単位の生成）のイベントを、ACP 子プロセスから HTTP 応答側へ受け渡す。
// - 生成: session-control-plane.ts の startSessionGeneration() などで
//   `new GenerationStreamQueue(GENERATION_STREAM_QUEUE_CAPACITY /* 128 */)` として作られる。
// - 書き込み: 同ファイルの子プロセス通知ハンドラーが push() し、満杯なら fail() で
//   「Generation stream consumer too slow」として打ち切る。
// - 読み出し: HTTP ルート側が `for await (const ev of queue)` で消費する。

/**
 * Single-consumer bounded queue for request-scoped generation events.
 * Unlike EventBus, it has no replay or fan-out because generated side content
 * belongs only to the HTTP request that initiated it.
 *
 * 日本語
 * リクエスト単位の生成イベント用の、単一コンシューマー・容量制限付き（bounded）キュー。
 * EventBus と違って再送（replay）やファンアウト（複数購読者への配信）を持たない。生成された
 * 付随コンテンツは、それを開始した HTTP リクエストだけに属するからである。
 * 【補足】`implements AsyncIterable<T>` により `for await ... of` で読める（Java の Iterable の
 * 非同期版）。押し込み（push）側と読み出し（next）側の受け渡しは次のとおり:
 * 1. 読み手が待機中（waiter あり）なら、値をバッファに積まず直接その Promise を解決する。
 * 2. 待機中でなければ配列 `values` に積む。容量超過なら false を返し、呼び出し側が失敗扱いにする。
 * 3. close()/fail() 後は push を受け付けず、待機中の読み手を終了（done）または例外で起こす。
 */
export class GenerationStreamQueue<T> implements AsyncIterable<T> {
  // 【補足】まだ読まれていない値のバッファ（FIFO）。
  private readonly values: T[] = [];
  // 【補足】next() で待っている唯一の読み手の Promise の resolve/reject。単一コンシューマー
  // 前提なので配列ではなく 1 つだけ保持する。`| undefined` は「待機者なし」を表すユニオン型。
  private waiter:
    | {
        resolve: (result: IteratorResult<T>) => void;
        reject: (error: unknown) => void;
      }
    | undefined;
  private closed = false;
  // 【補足】fail() で渡されたエラー。undefined なら正常終了（または未終了）。
  private failure: unknown;

  // 【補足】コンストラクター引数の `private readonly` は TypeScript の「パラメータプロパティ」
  // 構文で、同名のフィールド宣言と代入を一度に行う（Java では明示的なフィールド + this.x = x が必要）。
  constructor(private readonly capacity: number) {}

  // 【補足】値を追加する。受理したら true、終了済みまたは容量超過なら false。
  push(value: T): boolean {
    if (this.closed) return false;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter.resolve({ value, done: false });
      return true;
    }
    if (this.values.length >= this.capacity) return false;
    this.values.push(value);
    return true;
  }

  // 【補足】正常終了。以降の読み出しはバッファを読み切った後 done: true になる。
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.settleWaiter();
  }

  // 【補足】異常終了。待機中の読み手、またはバッファを読み切った後の読み手に error を投げる。
  fail(error: unknown): void {
    if (this.closed) return;
    this.failure = error;
    this.closed = true;
    this.settleWaiter();
  }

  private settleWaiter(): void {
    if (!this.waiter) return;
    const waiter = this.waiter;
    this.waiter = undefined;
    if (this.failure !== undefined) waiter.reject(this.failure);
    else waiter.resolve({ value: undefined, done: true });
  }

  // 【補足】イテレーターの next()。優先順位は (1) バッファの値 → (2) 失敗 → (3) 正常終了
  // → (4) 新しい値を待つ Promise。同時に 2 つ目の読み手が待とうとするとエラーにする。
  private next(): Promise<IteratorResult<T>> {
    if (this.values.length > 0) {
      return Promise.resolve({ value: this.values.shift() as T, done: false });
    }
    if (this.failure !== undefined) return Promise.reject(this.failure);
    if (this.closed) {
      return Promise.resolve({ value: undefined, done: true });
    }
    if (this.waiter) {
      return Promise.reject(
        new Error('GenerationStreamQueue supports only one pending reader'),
      );
    }
    return new Promise<IteratorResult<T>>((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }

  // 【補足】`for await` が最初に呼ぶメソッド。`return` は消費側がループを途中で抜けた
  // （break や例外、クライアント切断など）ときに呼ばれ、ここではキューを閉じて以降の push を拒否する。
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => this.next(),
      return: async () => {
        this.close();
        return { value: undefined, done: true };
      },
    };
  }
}
