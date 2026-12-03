/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  getCacheKey,
  read,
  write,
  clear,
  MAX_CACHE_ENTRIES,
} from './crawlCache.js';

// 【補足】このファイルの役割: crawlCache.ts（ワークスペースのクロール結果＝ファイルパス一覧を
// プロセス内メモリに保持するキャッシュ）の単体テスト。crawler.ts の crawl() がこのキャッシュを使い、
// 同じ条件のクロールを繰り返さないようにしている。検証内容:
// - getCacheKey: クロール条件（ディレクトリ・除外ルール・maxDepth・gitignore 使用有無）が違えば別キーになること
// - read/write/clear: 基本操作、TTL（有効期限）経過での自動削除、更新時のタイマーリセット
// - 上限（MAX_CACHE_ENTRIES 件数、MAX_TOTAL_PATHS 総パス数）超過時の追い出し（eviction）
// キャッシュはモジュールスコープ変数（Java の static フィールド相当）なので、テスト間で状態が残らないよう
// beforeEach で clear() している。

describe('CrawlCache', () => {
  // 【補足】キーが条件ごとに区別されないと、例えば .gitignore を変えたのに古いクロール結果が返る、
  // maxDepth=1 の浅いクロール結果が全階層クロールの代わりに使われる、といった不具合になる。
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

    it('should generate a different hash for different maxDepth values', () => {
      const key1 = getCacheKey('/foo', 'bar', 1);
      const key2 = getCacheKey('/foo', 'bar', 2);
      // 【補足】undefined を明示しても省略しても同じキーになる（undefined のときはハッシュに投入しない実装のため）。
      const key3 = getCacheKey('/foo', 'bar', undefined);
      const key4 = getCacheKey('/foo', 'bar');
      expect(key1).not.toBe(key2);
      expect(key1).not.toBe(key3);
      expect(key2).not.toBe(key3);
      expect(key3).toBe(key4);
    });

    it('should generate a different hash for different gitignore modes', () => {
      const key1 = getCacheKey('/foo', 'bar', undefined, undefined, true);
      const key2 = getCacheKey('/foo', 'bar', undefined, undefined, false);
      expect(key1).not.toBe(key2);
    });
  });

  describe('in-memory cache operations', () => {
    beforeEach(() => {
      // Ensure a clean slate before each test
      // 各テストの前にキャッシュを空にして、まっさらな状態から始める
      clear();
    });

    afterEach(() => {
      // Restore real timers after each test that uses fake ones
      // フェイクタイマー（fake timers）を使ったテストの後に本物のタイマーへ戻す
      vi.useRealTimers();
    });

    it('should write and read data from the cache', () => {
      const key = 'test-key';
      const data = ['foo', 'bar'];
      write(key, data, 10000); // 10 second TTL （TTL は 10 秒）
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

    // 【補足】write() は setTimeout で TTL 後に削除するタイマーを仕掛ける。vi.useFakeTimers() で
    // 時間を仮想化し、advanceTimersByTimeAsync で時計を進めて「期限の 1ms 前は残る／期限で消える」を確認する。
    it('should automatically evict a cache entry after its TTL expires', async () => {
      vi.useFakeTimers();
      const key = 'ttl-key';
      const data = ['foo'];
      const ttl = 5000; // 5 seconds （TTL は 5 秒）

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

    it('should reset the timer when an entry is updated', async () => {
      vi.useFakeTimers();
      const key = 'update-key';
      const initialData = ['initial'];
      const updatedData = ['updated'];
      const ttl = 5000; // 5 seconds （TTL は 5 秒）

      // Write initial data
      // 最初のデータを書き込む
      write(key, initialData, ttl);

      // Advance time, but not enough to expire
      // 時間を進めるが、期限切れにはならない程度にとどめる
      await vi.advanceTimersByTimeAsync(3000);
      expect(read(key)).toEqual(initialData);

      // Update the data, which should reset the timer
      // データを更新する。これでタイマーがリセットされるはず
      // 【補足】crawlCache.ts の write() は既存キーの古いタイマーを clearTimeout してから新しく仕掛ける。
      // これが無いと古いタイマーが発火し、更新したばかりの新しいデータまで消えてしまう。
      write(key, updatedData, ttl);
      expect(read(key)).toEqual(updatedData);

      // Advance time again. If the timer wasn't reset, the total elapsed
      // time (3000 + 3000 = 6000) would cause an eviction.
      //
      // 日本語
      // もう一度時間を進める。タイマーがリセットされていなければ、経過時間の合計
      // （3000 + 3000 = 6000ms）が TTL を超えて追い出されてしまう。
      await vi.advanceTimersByTimeAsync(3000);
      expect(read(key)).toEqual(updatedData);

      // Advance past the new expiration time
      // 新しい期限（更新時点から 5000ms）を過ぎるまで進める
      await vi.advanceTimersByTimeAsync(2001);
      expect(read(key)).toBeUndefined();
    });

    it('should enforce MAX_TOTAL_PATHS when updating an existing key with a large array', () => {
      // 【補足】総パス数上限（MAX_TOTAL_PATHS = 50,000）のガードに対する回帰テスト（regression test）。
      // 以前は「新規キーのときだけ追い出し判定する」実装だったため、既存キーを巨大な配列で
      // 更新するとチェックが素通りし、メモリが上限を超えて膨らみ続けるバグがあった。
      // Helper to create an array of given length
      // 指定した長さのパス配列を作るヘルパー
      const makePaths = (n: number) =>
        Array.from({ length: n }, (_, i) => `path/${i}`);

      // Write key_A with a moderate number of paths
      // key_A には中程度のパス数を書き込む（B・C は 20000 ずつ。合計 41000 で上限内）
      const keyA = 'project-a';
      const keyB = 'project-b';
      const keyC = 'project-c';

      write(keyA, makePaths(1000), 60000);
      write(keyB, makePaths(20000), 60000);
      write(keyC, makePaths(20000), 60000);

      // Now update key_A with 60000 paths — this alone exceeds MAX_TOTAL_PATHS (50000)
      // Before the fix, !crawlCache.has(keyA) was false, so eviction was skipped.
      // After the fix, keyB and keyC should be evicted to make room.
      //
      // 日本語
      // ここで key_A を 60000 パスで更新する。これ単体で MAX_TOTAL_PATHS（50000）を超える。
      // 修正前は !crawlCache.has(keyA) が false になるため、追い出しがスキップされていた。
      // 修正後は、場所を空けるために keyB と keyC が追い出されるはず。
      write(keyA, makePaths(60000), 60000);

      // Verify keyA's data is stored
      // keyA のデータが保存されていることを確認する
      // 【補足】書き込み中のキー自身は決して追い出されないので、上限超過でも keyA は保存される。
      expect(read(keyA)).toBeDefined();
      expect(read(keyA)!.length).toBe(60000);

      // After eviction, keyB and keyC must be gone because keyA with 60000 paths
      // exceeds the MAX_TOTAL_PATHS limit (50000), triggering eviction of others.
      //
      // 日本語
      // 60000 パスの keyA が MAX_TOTAL_PATHS の上限（50000）を超え、他エントリの追い出しが起きるので、
      // 追い出し後は keyB と keyC が消えていなければならない。
      expect(read(keyB)).toBeUndefined();
      expect(read(keyC)).toBeUndefined();
    });

    it('should bump existing key to end of FIFO queue on update', () => {
      // When MAX_CACHE_ENTRIES is reached, the oldest (first inserted) entry is evicted.
      // Updating an existing key should move it to the end, preventing its eviction.
      //
      // 日本語
      // MAX_CACHE_ENTRIES に達すると、最も古い（最初に挿入された）エントリが追い出される。
      // 既存キーを更新するとそのキーは末尾に移動し、追い出し対象から外れるはず。
      // 【補足】JS の Map は挿入順を保持するので、crawlCache.ts は「先頭キー＝最も古い」として扱う。
      // 更新時は delete → set で末尾に付け直している（使われているエントリを残す LRU 風の挙動）。

      // Fill cache to capacity with distinct keys
      // 異なるキーで上限いっぱいまでキャッシュを埋める
      for (let i = 0; i < MAX_CACHE_ENTRIES; i++) {
        write(`key-${i}`, [`path`], 60000);
      }
      // key-0 is the oldest entry
      // key-0 が最も古いエントリ
      expect(read('key-0')).toBeDefined();

      // Update key-0 — it should bump to the end of the queue
      // key-0 を更新する — キューの末尾に移動するはず
      write('key-0', [`updated-path`], 60000);

      // Now insert one more key, which should trigger eviction of the OLDEST entry.
      // After bump, key-1 is the oldest, not key-0.
      //
      // 日本語
      // ここでもう 1 つキーを挿入すると、最も古いエントリの追い出しが起きるはず。
      // 末尾への移動後は、最も古いのは key-0 ではなく key-1 である。
      write(`key-new`, [`new-path`], 60000);

      // key-0 should survive because it was bumped to the end
      // key-0 は末尾に移動したので生き残るはず
      expect(read('key-0')).toBeDefined();
      expect(read('key-0')![0]).toBe('updated-path');

      // key-1 should be evicted (it became the oldest after key-0 was bumped)
      // key-1 は追い出されるはず（key-0 の移動後に最も古いエントリになったため）
      expect(read('key-1')).toBeUndefined();
    });

    it('should evict other entries when a new key exceeds MAX_TOTAL_PATHS', () => {
      // Exact scenario from reviewer comment #2: a new key whose array
      // alone exceeds MAX_TOTAL_PATHS should trigger eviction of others.
      //
      // 日本語
      // レビューコメント #2 で指摘されたシナリオそのもの: 配列単体で MAX_TOTAL_PATHS を
      // 超える新しいキーを書き込んだら、他のエントリの追い出しが起きるべき。
      // 【補足】前のテストは「既存キーの更新」、こちらは「新規キーの追加」の経路を検証している。
      const makePaths = (n: number) =>
        Array.from({ length: n }, (_, i) => `path/${i}`);

      const keyA = 'project-a';
      const keyB = 'project-b';
      const keyC = 'project-c';

      // Pre-populate with moderate entries
      // 事前に中程度のサイズのエントリを入れておく（合計 30000 で上限内）
      write(keyA, makePaths(10000), 60000);
      write(keyB, makePaths(10000), 60000);
      write(keyC, makePaths(10000), 60000);

      // New key with 60000 paths — exceeds MAX_TOTAL_PATHS (50000) alone
      // 60000 パスの新しいキー — これ単体で MAX_TOTAL_PATHS（50000）を超える
      write('project-new', makePaths(60000), 60000);

      // New key should be stored, others evicted to make room
      // 新しいキーは保存され、他は場所を空けるために追い出されるはず
      expect(read('project-new')).toBeDefined();
      expect(read('project-new')!.length).toBe(60000);
      expect(read(keyA)).toBeUndefined();
      expect(read(keyB)).toBeUndefined();
      expect(read(keyC)).toBeUndefined();
    });
  });
});
