/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 要素数に上限がある LRU（Least Recently Used: 最も長く使われていないものから捨てる）キャッシュ。
// - 主な利用箇所: packages/harness/core/src/codemode/host.ts（検索インデックスのキャッシュ）、
//   packages/harness/core/src/tools/discovery-stats.ts（セッションごとの記録）。
// - 仕組み: JavaScript の Map は「挿入順」を保持するので、アクセスのたびに delete → set で末尾へ移動させれば、
//   先頭（keys().next()）が常に最も古いエントリになる。Java の LinkedHashMap(accessOrder=true) +
//   removeEldestEntry() と同じ発想。
// - これが無いと長時間のセッションでキャッシュが無制限に増え、メモリを圧迫する。
export class BoundedLruMap<K, V> {
  private readonly values = new Map<K, V>();

  // 【補足】`private readonly capacity` はコンストラクタ引数を同名のフィールドとして宣言・代入する
  // TypeScript の省略記法（パラメータプロパティ）。容量は 1 以上の整数でなければ例外を投げる。

  constructor(private readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error('LRU capacity must be a positive integer');
    }
  }

  get size(): number {
    return this.values.size;
  }

  // 【補足】取得したエントリを「最近使った」扱いにするため、一度削除して末尾に入れ直す。
  // 注意: 値そのものが undefined のエントリは「存在しない」と同じ扱いになる。
  get(key: K): V | undefined {
    const value = this.values.get(key);
    if (value === undefined) return undefined;
    this.values.delete(key);
    this.values.set(key, value);
    return value;
  }

  // 【補足】追加（または更新）したエントリを末尾に置き、容量を超えた分を先頭（最も古いもの）から削除する。
  set(key: K, value: V): void {
    this.values.delete(key);
    this.values.set(key, value);
    while (this.values.size > this.capacity) {
      const oldest = this.values.keys().next().value as K | undefined;
      if (oldest === undefined) break;
      this.values.delete(oldest);
    }
  }

  delete(key: K): boolean {
    return this.values.delete(key);
  }

  clear(): void {
    this.values.clear();
  }
}
