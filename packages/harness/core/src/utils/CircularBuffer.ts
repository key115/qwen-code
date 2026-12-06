/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 固定長のリングバッファ（circular buffer）。容量を超えたら最も古い要素を上書きする。
// 主な利用箇所: utils/task/TaskOutput.ts（バックグラウンドタスク/シェルの直近出力行を保持し、進捗表示に使う）。
// 出力が何万行あってもメモリ使用量が容量分で頭打ちになるのが利点。

/**
 * A fixed-size circular buffer that automatically evicts the oldest items
 * when the buffer is full. Useful for maintaining a rolling window of
 * recent output lines for progress display.
 *
 * 日本語
 * 満杯になると最も古い要素を自動的に追い出す、固定サイズの循環バッファ。
 * 進捗表示用に「直近の出力行」のローリングウィンドウを保持するのに便利。
 * 【補足】`#buffer` のような `#` 付きフィールドは JavaScript ネイティブの private フィールド
 * （TypeScript の `private` と違い実行時にも外部から参照できない）。
 * - #head: 次に書き込む位置（= 満杯時には最も古い要素の位置）
 * - #size: 現在格納されている要素数（capacity が上限）
 */
export class CircularBuffer<T> {
  #buffer: T[];
  #head = 0;
  #size = 0;
  #capacity: number;

  constructor(capacity: number) {
    this.#capacity = capacity;
    this.#buffer = new Array(capacity);
  }

  /**
   * Add an item to the buffer. If the buffer is full,
   * the oldest item will be evicted.
   *
   * 日本語
   * 要素をバッファに追加する。満杯なら最も古い要素が追い出される（上書きされる）。
   */
  add(item: T): void {
    this.#buffer[this.#head] = item;
    this.#head = (this.#head + 1) % this.#capacity;
    if (this.#size < this.#capacity) {
      this.#size++;
    }
  }

  /**
   * Get the most recent N items from the buffer.
   * Returns fewer items if the buffer contains less than N items.
   *
   * 日本語
   * バッファから直近 N 件を（古い順に）取得する。
   * バッファ内の要素数が N 未満なら、ある分だけ返す。
   */
  getRecent(count: number): T[] {
    const result: T[] = [];
    // 【補足】start は「最も古い要素」の位置。満杯前は 0 から順に詰まっているので 0、
    // 満杯後は次の書き込み位置 #head が最も古い要素を指す。
    // 例: capacity=3 で a,b,c,d を追加 → buffer=[d,b,c], head=1, size=3。
    //     getRecent(2) は start=1 から (1+3-2+0)%3=2 → c、(1+3-2+1)%3=0 → d を返す（[c, d]）。
    const start = this.#size < this.#capacity ? 0 : this.#head;
    const available = Math.min(count, this.#size);

    for (let i = 0; i < available; i++) {
      const index = (start + this.#size - available + i) % this.#capacity;
      result.push(this.#buffer[index]);
    }

    return result;
  }

  /**
   * Clear all items from the buffer.
   *
   * 日本語
   * バッファ内の要素をすべて消去する。
   * 【補足】fill(undefined) で古い参照を外し、GC（ガベージコレクション）で回収できるようにしている。
   */
  clear(): void {
    this.#buffer.fill(undefined as unknown as T);
    this.#head = 0;
    this.#size = 0;
  }

  /**
   * Get the current number of items in the buffer.
   *
   * 日本語
   * バッファに現在入っている要素数を返す。
   */
  length(): number {
    return this.#size;
  }
}
