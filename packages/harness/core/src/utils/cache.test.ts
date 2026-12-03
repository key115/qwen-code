/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: cache.ts の汎用キャッシュ（CacheService / createCache）の単体テスト。
// CacheService は Map または WeakMap を内部ストレージとし、TTL（有効期限）、getOrCreate（無ければ作って保存）、
// Promise を値にしたときの「失敗した Promise を自動削除」機能を持つ。
// WeakMap はキーがオブジェクトに限られ、キーが GC されると値も消える（列挙・clear ができない）点が Map と異なる。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createCache } from './cache.js';

describe('CacheService', () => {
  // 【補足】偽タイマー（fake timers）を使い、vi.advanceTimersByTime で時間経過を即座にシミュレートする。
  // Date.now() も偽の時計に従うので、TTL の判定を実時間を待たずに検証できる。
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('Basic operations', () => {
    it('should store and retrieve values by default (Map)', () => {
      const cache = createCache<string, string>({ storage: 'map' });
      cache.set('key', 'value');
      expect(cache.get('key')).toBe('value');
    });

    it('should return undefined for missing keys', () => {
      const cache = createCache<string, string>({ storage: 'map' });
      expect(cache.get('missing')).toBeUndefined();
    });

    it('should delete entries', () => {
      const cache = createCache<string, string>({ storage: 'map' });
      cache.set('key', 'value');
      cache.delete('key');
      expect(cache.get('key')).toBeUndefined();
    });

    it('should clear all entries (Map)', () => {
      const cache = createCache<string, string>({ storage: 'map' });
      cache.set('k1', 'v1');
      cache.set('k2', 'v2');
      cache.clear();
      expect(cache.get('k1')).toBeUndefined();
      expect(cache.get('k2')).toBeUndefined();
    });

    // 【補足】WeakMap は全エントリーを列挙・消去できないため、clear() は明示的にエラーにすることを確認する。
    it('should throw on clear() for WeakMap', () => {
      const cache = createCache<object, string>({ storage: 'weakmap' });
      expect(() => cache.clear()).toThrow(
        'clear() is not supported on WeakMap storage',
      );
    });
  });

  // 【補足】TTL（time to live: 有効期間）の検証。既定 TTL・set 時の個別 TTL 上書き・TTL 未指定なら無期限、の 3 パターン。
  describe('TTL and Expiration', () => {
    it('should expire entries based on defaultTtl', () => {
      const cache = createCache<string, string>({
        storage: 'map',
        defaultTtl: 1000,
      });
      cache.set('key', 'value');

      vi.advanceTimersByTime(500);
      expect(cache.get('key')).toBe('value');

      vi.advanceTimersByTime(600); // Total 1100 （合計 1100ms 経過で期限切れ）
      expect(cache.get('key')).toBeUndefined();
    });

    it('should expire entries based on specific ttl override', () => {
      const cache = createCache<string, string>({
        storage: 'map',
        defaultTtl: 5000,
      });
      cache.set('key', 'value', 1000);

      vi.advanceTimersByTime(1100);
      expect(cache.get('key')).toBeUndefined();
    });

    it('should not expire if ttl is undefined', () => {
      const cache = createCache<string, string>({ storage: 'map' });
      cache.set('key', 'value');

      vi.advanceTimersByTime(100000);
      expect(cache.get('key')).toBe('value');
    });
  });

  // 【補足】getOrCreate: 有効な値があれば生成関数（creator）を呼ばずに返し、無い/期限切れなら作って保存する。
  // 重い処理の結果を一度だけ計算して使い回す用途で使われる。
  describe('getOrCreate', () => {
    it('should return existing value if not expired', () => {
      const cache = createCache<string, string>({ storage: 'map' });
      cache.set('key', 'old');
      const creator = vi.fn().mockReturnValue('new');

      const result = cache.getOrCreate('key', creator);
      expect(result).toBe('old');
      expect(creator).not.toHaveBeenCalled();
    });

    it('should create and store value if missing', () => {
      const cache = createCache<string, string>({ storage: 'map' });
      const creator = vi.fn().mockReturnValue('new');

      const result = cache.getOrCreate('key', creator);
      expect(result).toBe('new');
      expect(creator).toHaveBeenCalled();
      expect(cache.get('key')).toBe('new');
    });

    it('should recreate value if expired', () => {
      const cache = createCache<string, string>({
        storage: 'map',
        defaultTtl: 1000,
      });
      cache.set('key', 'old');
      vi.advanceTimersByTime(1100);

      const creator = vi.fn().mockReturnValue('new');
      const result = cache.getOrCreate('key', creator);
      expect(result).toBe('new');
      expect(creator).toHaveBeenCalled();
    });
  });

  describe('Promise Support', () => {
    // 【補足】Promise の失敗処理は実際のマイクロタスク/setImmediate の進行が必要なので、このブロックだけ本物のタイマーに戻す。
    beforeEach(() => {
      vi.useRealTimers();
    });

    // 【補足】reject された Promise がキャッシュに残ると、以後ずっと失敗を返し続けてしまう。
    // そのため既定では失敗した Promise をキャッシュから自動削除することを確認する。
    it('should remove failed promises from cache by default', async () => {
      const cache = createCache<string, Promise<string>>({ storage: 'map' });
      const promise = Promise.reject(new Error('fail'));

      // We need to catch it to avoid unhandled rejection in test
      // （日本語）テストで「未処理の reject（unhandled rejection）」エラーにならないよう、catch しておく必要がある
      promise.catch(() => {});

      cache.set('key', promise);
      expect(cache.get('key')).toBe(promise);

      // Wait for promise to settle
      // Promise が決着（settle）するのを待つ。setImmediate は現在のマイクロタスクがすべて処理された後に実行される
      await new Promise((resolve) => setImmediate(resolve));

      expect(cache.get('key')).toBeUndefined();
    });

    // 【補足】deleteOnPromiseFailure: false なら失敗した Promise もそのまま残ることを確認する。
    it('should NOT remove failed promises if deleteOnPromiseFailure is false', async () => {
      const cache = createCache<string, Promise<string>>({
        storage: 'map',
        deleteOnPromiseFailure: false,
      });
      const promise = Promise.reject(new Error('fail'));
      promise.catch(() => {});

      cache.set('key', promise);

      await new Promise((resolve) => setImmediate(resolve));

      expect(cache.get('key')).toBe(promise);
    });

    // 【補足】失敗した Promise の後に同じキーへ別の値を上書きした場合、遅れて失敗が確定しても
    // 新しい値まで消してはいけない（削除前に「同じエントリーか」を確認している）ことを検証する。
    it('should only delete the specific failed entry', async () => {
      const cache = createCache<string, Promise<string>>({ storage: 'map' });

      const failPromise = Promise.reject(new Error('fail'));
      failPromise.catch(() => {});

      cache.set('key', failPromise);

      // Overwrite with a new success promise before failure settles
      // 失敗が確定する前に、成功する新しい Promise で上書きする
      const successPromise = Promise.resolve('ok');
      cache.set('key', successPromise);

      await new Promise((resolve) => setImmediate(resolve));

      // Should still be successPromise
      // successPromise のままであるべき
      expect(cache.get('key')).toBe(successPromise);
    });
  });

  describe('WeakMap Storage', () => {
    // 【補足】weakmap 指定ならオブジェクトキーで動作し、指定なしならオブジェクトキーでも既定の Map が使われることを確認する。
    it('should work with object keys explicitly', () => {
      const cache = createCache<object, string>({ storage: 'weakmap' });
      const key = { id: 1 };
      cache.set(key, 'value');
      expect(cache.get(key)).toBe('value');
    });

    it('should default to Map for objects', () => {
      const cache = createCache<object, string>();
      const key = { id: 1 };
      cache.set(key, 'value');
      expect(cache.get(key)).toBe('value');
      // clear() should NOT throw because default is Map
      // 既定は Map なので clear() は例外を投げないはず
      expect(() => cache.clear()).not.toThrow();
    });
  });
});
