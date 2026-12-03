// 【補足】このファイルの役割: 「外から値を押し込み（push）、`for await` で取り出す（pull）」ための
// 小さな非同期キュー Stream<T> を提供する。
// - query/Query.ts で `new Stream<SDKMessage>()` として使われ、CLI プロセスから受信したメッセージを
//   enqueue() で溜め、SDK 利用者が `for await (const msg of query)` で順に読む橋渡しをする。
// - Java でいえば BlockingQueue + Iterator を非同期（Promise ベース）にしたものに近い。
// 動作の流れ:
//   1. 読み手が next() を呼んだときキューに値があれば即座に返す。
//   2. キューが空なら Promise を返し、その resolve/reject 関数を readResolve/readReject に保存して待つ。
//   3. 書き手が enqueue()/done()/error() を呼ぶと、待っている読み手がいればその Promise を解決する。

// 【補足】AsyncIterable<T> を実装すると `for await (const x of stream)` で使える
// （Java の Iterable を実装すると拡張 for 文が使えるのと同じ発想）。
export class Stream<T> implements AsyncIterable<T> {
  // 【補足】読み手が途中で反復をやめた（break など）ときに呼ぶコールバック。後片付けに使う。
  private returned: (() => void) | undefined;
  // 【補足】まだ読まれていない値のバッファ。
  private queue: T[] = [];
  // 【補足】next() で待機中の Promise の resolve/reject。待機者がいないときは undefined。
  private readResolve: ((result: IteratorResult<T>) => void) | undefined;
  private readReject: ((error: Error) => void) | undefined;
  private isDone = false;
  // 【補足】error() で設定されたエラー。以降の next() はこのエラーで reject される。
  hasError: Error | undefined;
  private started = false;

  constructor(returned?: () => void) {
    this.returned = returned;
  }

  // 【補足】`for await` が最初に呼ぶメソッド。自分自身をイテレーターとして返す。
  // メッセージを取りこぼさないよう、反復は 1 回限りに制限している（2 回目は例外）。
  [Symbol.asyncIterator](): AsyncIterator<T> {
    if (this.started) {
      throw new Error('Stream can only be iterated once');
    }
    this.started = true;
    return this;
  }

  // 【補足】次の値を取り出す。優先順位は「バッファ済みの値 → エラー → 終了 → 新しい値を待つ」。
  // エラーや終了より先にキューの値を返すので、終了前に届いた値は必ず読み手に渡る。
  async next(): Promise<IteratorResult<T>> {
    if (this.queue.length > 0) {
      return Promise.resolve({
        done: false,
        value: this.queue.shift()!,
      });
    }
    if (this.hasError) {
      return Promise.reject(this.hasError);
    }
    if (this.isDone) {
      return Promise.resolve({ done: true, value: undefined });
    }
    return new Promise<IteratorResult<T>>((resolve, reject) => {
      this.readResolve = resolve;
      this.readReject = reject;
    });
  }

  // 【補足】書き手側の API。待っている読み手がいれば直接渡し、いなければキューに積む。
  enqueue(value: T): void {
    if (this.readResolve) {
      const resolve = this.readResolve;
      this.readResolve = undefined;
      this.readReject = undefined;
      resolve({ done: false, value });
    } else {
      this.queue.push(value);
    }
  }

  // 【補足】これ以上値が来ないことを通知する。待機中の読み手には done: true を返して for await を終わらせる。
  done(): void {
    this.isDone = true;
    if (this.readResolve) {
      const resolve = this.readResolve;
      this.readResolve = undefined;
      this.readReject = undefined;
      resolve({ done: true, value: undefined });
    }
  }

  // 【補足】ストリームを異常終了させる。待機中の読み手の Promise を reject し、for await 側で例外になる。
  error(error: Error): void {
    this.hasError = error;
    if (this.readReject) {
      const reject = this.readReject;
      this.readResolve = undefined;
      this.readReject = undefined;
      reject(error);
    }
  }

  // 【補足】読み手が for await を break/return/例外で抜けたとき、JavaScript ランタイムが自動で呼ぶ。
  // ストリームを終了扱いにし、コンストラクタで渡された returned コールバックで後片付けを促す。
  return(): Promise<IteratorResult<T>> {
    this.isDone = true;
    // Settle any pending next() promise so awaiters don't hang forever.
    // 保留中の next() の Promise を解決しておき、await している側が永遠に待ち続けないようにする。
    if (this.readResolve) {
      const resolve = this.readResolve;
      this.readResolve = undefined;
      this.readReject = undefined;
      resolve({ done: true, value: undefined });
    }
    if (this.returned) {
      this.returned();
    }
    return Promise.resolve({ done: true, value: undefined });
  }
}
