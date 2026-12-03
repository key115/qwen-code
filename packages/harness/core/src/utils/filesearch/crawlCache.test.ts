/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { getCacheKey, read, write, clear } from './crawlCache.js';

// 【補足】このファイルの役割: crawlCache.ts（ファイル一覧クロール結果のメモリキャッシュ）の単体テスト。
// crawlCache はモジュールスコープの Map に「キャッシュキー → ファイルパス配列」を保持し、
// TTL（有効期限）経過後に setTimeout で自動削除する。crawler.ts の crawl() から利用され、
// @ 補完などのファイル検索（fileSearch.ts）でディレクトリを毎回全走査しないための仕組み。
// ここでは (1) キー生成が入力に応じて決定的に変わること、(2) 読み書き・クリア・TTL 失効が
// 正しく動くことを確認する。TTL の検証は vi.useFakeTimers() で時間を擬似的に進めて行う。

describe('CrawlCache', () => {
  // 【補足】getCacheKey はディレクトリ・ignore ファイル内容・maxDepth から SHA-256 を作る。
  // どれか 1 つでも変われば別キーになること＝ignore ルール変更時に古いキャッシュを誤用しないことを検証する。
  describe('getCacheKey', () => {
    it('should generate a consistent hash', () => {
      const key1 = getCacheKey('/foo', 'bar');
      const key2 = getCacheKey('/foo', 'bar');
      expect(key1).toBe(key2);
    });

    it('should generate a different hash for different directories', () => {
      const key1 = getCacheKey('/foo', 'bar');
      const key2 = getCacheKey('/bar', 'bar');
      expect(key1).not.toBe(key2);
    });

    it('should generate a different hash for different ignore content', () => {
      const key1 = getCacheKey('/foo', 'bar');
      const key2 = getCacheKey('/foo', 'baz');
      expect(key1).not.toBe(key2);
    });

    // 【補足】maxDepth 省略（undefined）と明示的な undefined が同じキーになる点も確認している。
    // 実装は maxDepth !== undefined のときだけハッシュに混ぜるため。
    it('should generate a different hash for different maxDepth values', () => {
      const key1 = getCacheKey('/foo', 'bar', 1);
      const key2 = getCacheKey('/foo', 'bar', 2);
      const key3 = getCacheKey('/foo', 'bar', undefined);
      const key4 = getCacheKey('/foo', 'bar');
      expect(key1).not.toBe(key2);
      expect(key1).not.toBe(key3);
      expect(key2).not.toBe(key3);
      expect(key3).toBe(key4);
    });
  });

  // 【補足】キャッシュはモジュール内のグローバル Map なので、テスト間で状態が残らないよう
  // beforeEach で clear() する（Java の static フィールドを毎回リセットするイメージ）。
  describe('in-memory cache operations', () => {
    beforeEach(() => {
      // Ensure a clean slate before each test
      // 各テストの前にキャッシュを空の状態にする
      clear();
    });

    afterEach(() => {
      // Restore real timers after each test that uses fake ones
      // 偽タイマー（fake timers）を使ったテストの後に本物のタイマーへ戻す
      vi.useRealTimers();
    });

    it('should write and read data from the cache', () => {
      const key = 'test-key';
      const data = ['foo', 'bar'];
      write(key, data, 10000); // 10 second TTL （有効期限は 10 秒）
      const cachedData = read(key);
      expect(cachedData).toEqual(data);
    });

    it('should return undefined for a nonexistent key', () => {
      const cachedData = read('nonexistent-key');
      expect(cachedData).toBeUndefined();
    });

    it('should clear the cache', () => {
      const key = 'test-key';
      const data = ['foo', 'bar'];
      write(key, data, 10000);
      clear();
      const cachedData = read(key);
      expect(cachedData).toBeUndefined();
    });

    // 【補足】TTL ちょうどの境界（ttl-1 ms では残り、ttl ms で消える）を偽タイマーで検証する。
    // 古いクロール結果が永遠に残ると、新規作成ファイルが補完候補に出なくなるため重要。
    it('should automatically evict a cache entry after its TTL expires', async () => {
      vi.useFakeTimers();
      const key = 'ttl-key';
      const data = ['foo'];
      const ttl = 5000; // 5 seconds （5 秒の有効期限）

      write(key, data, ttl);

      // Should exist immediately after writing
      // 書き込み直後は存在するはず
      expect(read(key)).toEqual(data);

      // Advance time just before expiration
      // 期限切れの直前まで時間を進める
      await vi.advanceTimersByTimeAsync(ttl - 1);
      expect(read(key)).toEqual(data);

      // Advance time past expiration
      // 期限を過ぎるまで時間を進める
      await vi.advanceTimersByTimeAsync(1);
      expect(read(key)).toBeUndefined();
    });

    // 【補足】同じキーへ再書き込みしたとき、古い setTimeout が clearTimeout されて
    // 新しい TTL で数え直されることを検証する。古いタイマーが残ると、更新直後のデータが
    // 早期に削除されてしまう（write() 内の clearTimeout がその対策）。
    it('should reset the timer when an entry is updated', async () => {
      vi.useFakeTimers();
      const key = 'update-key';
      const initialData = ['initial'];
      const updatedData = ['updated'];
      const ttl = 5000; // 5 seconds （5 秒の有効期限）

      // Write initial data
      // 初期データを書き込む
      write(key, initialData, ttl);

      // Advance time, but not enough to expire
      // 時間を進めるが、期限切れになるほどではない
      await vi.advanceTimersByTimeAsync(3000);
      expect(read(key)).toEqual(initialData);

      // Update the data, which should reset the timer
      // データを更新する。これでタイマーがリセットされるはず
      write(key, updatedData, ttl);
      expect(read(key)).toEqual(updatedData);

      // Advance time again. If the timer wasn't reset, the total elapsed
      // time (3000 + 3000 = 6000) would cause an eviction.
      //
      // 日本語
      // もう一度時間を進める。タイマーがリセットされていなければ、
      // 合計経過時間（3000 + 3000 = 6000 ms）で削除されてしまうはず。
      await vi.advanceTimersByTimeAsync(3000);
      expect(read(key)).toEqual(updatedData);

      // Advance past the new expiration time
      // 新しい有効期限を過ぎるまで進める（更新時点から 3000 + 2001 = 5001 ms）
      await vi.advanceTimersByTimeAsync(2001);
      expect(read(key)).toBeUndefined();
    });
  });
});
