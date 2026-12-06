/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: TTL（有効期限）付きの汎用インメモリキャッシュ CacheService と、その生成関数 createCache()。
// - 主な利用箇所: packages/harness/cli/src/config/mcp/projectMcpJson.ts（プロジェクトの MCP 設定ファイル読み込み結果のキャッシュ）。
// - 値に Promise を入れておけば「同じ非同期処理の重複実行を防ぐ」用途にも使え、失敗した Promise は自動で捨てられる
//   （deleteOnPromiseFailure）。これが無いと一度失敗した結果が残り続け、再試行できなくなる。
// - 保存先は Map（文字列キー可・clear 可）か WeakMap（オブジェクトキーのみ。キーが GC されるとエントリも消える）を選べる。

// 【補足】キャッシュ 1 件分。timestamp は保存時刻（ミリ秒）、ttl は個別の有効期限（未指定なら defaultTtl を使う）。
export interface CacheEntry<V> {
  value: V;
  timestamp: number;
  ttl?: number;
}

export interface CacheOptions {
  /**
   * Default Time To Live in milliseconds.
   *
   * 日本語
   * 既定の有効期限（TTL: Time To Live、ミリ秒）。未指定なら期限切れにならない。
   */
  defaultTtl?: number;

  /**
   * If true, and V is a Promise, the entry will be removed from the cache
   * if the promise rejects.
   *
   * 日本語
   * true の場合、V が Promise で、その Promise が reject されたらエントリをキャッシュから削除する（既定 true）。
   */
  deleteOnPromiseFailure?: boolean;

  /**
   * The underlying storage mechanism.
   * Use 'weakmap' (default) for object keys to allow garbage collection.
   * Use 'map' if you need to use strings as keys or need the clear() method.
   *
   * 日本語
   * 内部の保存方式。
   * オブジェクトをキーにしてガベージコレクション（GC）を妨げたくない場合は 'weakmap'（既定）を使う。
   * 文字列キーを使いたい場合や clear() が必要な場合は 'map' を使う。
   *
   * 【注意: 実装との差異】「'weakmap'（既定）」とあるが、コンストラクタは storage が 'weakmap' と
   * 明示された場合だけ WeakMap を使い、未指定時は Map になる（安全側の既定）。
   */
  storage?: 'map' | 'weakmap';
}

/**
 * A generic caching service with TTL support.
 *
 * 日本語
 * TTL（有効期限）に対応した汎用キャッシュサービス。
 *
 * 【補足】`K extends object | string | undefined` はジェネリクスの型制約（Java の `<K extends ...>` と同様）。
 * WeakMap のキーにはオブジェクトしか使えないため、内部では `as any` キャストで Map/WeakMap を同じように呼び出している。
 * 期限切れは get() の時点で判定・削除する「遅延削除」方式で、バックグラウンドの掃除タイマーは無い。
 */
export class CacheService<K extends object | string | undefined, V> {
  private readonly storage:
    | Map<K, CacheEntry<V>>
    | WeakMap<WeakKey, CacheEntry<V>>;
  private readonly defaultTtl?: number;
  private readonly deleteOnPromiseFailure: boolean;

  constructor(options: CacheOptions = {}) {
    // Default to map for safety unless weakmap is explicitly requested.
    // weakmap が明示的に指定されない限り、安全のため Map を既定とする。
    this.storage =
      options.storage === 'weakmap'
        ? new WeakMap<WeakKey, CacheEntry<V>>()
        : new Map<K, CacheEntry<V>>();
    this.defaultTtl = options.defaultTtl;
    this.deleteOnPromiseFailure = options.deleteOnPromiseFailure ?? true;
  }

  /**
   * Retrieves a value from the cache. Returns undefined if missing or expired.
   *
   * 日本語
   * キャッシュから値を取得する。存在しない、または期限切れなら undefined を返す（期限切れのエントリはその場で削除）。
   */
  get(key: K): V | undefined {
    // We have to cast to Map or WeakMap specifically to call get()
    // but since they have the same signature for object keys, we can
    // safely cast to 'any' internally for the dispatch.
    // get() を呼ぶには Map か WeakMap のどちらかに具体的にキャストする必要があるが、
    // オブジェクトキーに対しては両者のシグネチャが同じなので、内部の呼び分けでは安全に 'any' へキャストできる。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entry = (this.storage as any).get(key) as CacheEntry<V> | undefined;
    if (!entry) {
      return undefined;
    }

    const ttl = entry.ttl ?? this.defaultTtl;
    if (ttl !== undefined && Date.now() - entry.timestamp > ttl) {
      this.delete(key);
      return undefined;
    }

    return entry.value;
  }

  /**
   * Stores a value in the cache.
   *
   * 日本語
   * 値をキャッシュに保存する。ttl を渡すとこのエントリだけ有効期限を上書きできる。
   * 【補足】値が Promise の場合、reject 時に catch ハンドラーでエントリを削除する（deleteOnPromiseFailure が true のとき）。
   */
  set(key: K, value: V, ttl?: number): void {
    const entry: CacheEntry<V> = {
      value,
      timestamp: Date.now(),
      ttl,
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (this.storage as any).set(key, entry);

    if (this.deleteOnPromiseFailure && value instanceof Promise) {
      value.catch(() => {
        // Only delete if this exact entry is still in the cache
        // このエントリそのものがまだキャッシュにある場合だけ削除する
        // （その間に同じキーへ新しい値が set されていたら、新しい方を消さないため）
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if ((this.storage as any).get(key) === entry) {
          this.delete(key);
        }
      });
    }
  }

  /**
   * Helper to retrieve a value or create it if missing/expired.
   *
   * 日本語
   * 値を取得し、無い/期限切れなら creator() で生成して保存するヘルパー（Java の Map.computeIfAbsent に近い）。
   */
  getOrCreate(key: K, creator: () => V, ttl?: number): V {
    let value = this.get(key);
    if (value === undefined) {
      value = creator();
      this.set(key, value, ttl);
    }
    return value;
  }

  /**
   * Removes an entry from the cache.
   *
   * 日本語
   * キャッシュからエントリを削除する。
   */
  delete(key: K): void {
    if (this.storage instanceof Map) {
      this.storage.delete(key);
    } else {
      // WeakMap.delete returns a boolean, we can ignore it.
      // Cast to any to bypass the WeakKey constraint since we've already
      // confirmed the storage type.
      // WeakMap.delete は boolean を返すが無視してよい。
      // 保存方式は既に確認済みなので、WeakKey 制約を回避するため any にキャストする。
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (this.storage as any).delete(key);
    }
  }

  /**
   * Clears all entries. Only supported if using Map storage.
   *
   * 日本語
   * 全エントリを消去する。Map 保存方式の場合のみ対応（WeakMap は列挙できないため例外を投げる）。
   */
  clear(): void {
    if (this.storage instanceof Map) {
      this.storage.clear();
    } else {
      throw new Error('clear() is not supported on WeakMap storage');
    }
  }
}

/**
 * Factory function to create a new cache.
 *
 * 日本語
 * 新しいキャッシュを生成するファクトリー関数。
 *
 * 【補足】関数オーバーロード（Java のメソッドオーバーロードに近いが、実装本体は最後の 1 つだけ）で
 * 型を絞っている:
 * - `storage: 'map'` を指定した場合 → 文字列（または undefined）キーを許可
 * - それ以外 → オブジェクトキーのみ許可（WeakMap でも使える型にする）
 */
export function createCache<K extends string | undefined, V>(
  options: CacheOptions & { storage: 'map' },
): CacheService<K, V>;
export function createCache<K extends object, V>(
  options?: CacheOptions,
): CacheService<K, V>;
export function createCache<K extends object | string | undefined, V>(
  options: CacheOptions = {},
): CacheService<K, V> {
  return new CacheService<K, V>(options);
}
