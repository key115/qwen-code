/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペースのファイル一覧クロール結果（相対パスの配列）を
// プロセス内メモリにキャッシュするモジュール。
// - packages/core/src/utils/filesearch/crawler.ts の crawl() が getCacheKey()/read()/write() を使う。
// - packages/core/src/index.ts で `crawlCache` 名前空間として再エクスポートされ、
//   packages/vscode-ide-companion/src/webview/handlers/FileMessageHandler.ts が clear() を呼んでいる。
// - エントリは TTL タイマーで自動削除され、件数上限・総パス数上限でヒープ枯渇を防ぐ。
// 【補足】Java の static フィールドに相当する「モジュールスコープ変数」で状態を保持しているため、
// 同一プロセス内の全呼び出し元でキャッシュが共有される（シングルトン的な振る舞い）。

import crypto from 'node:crypto';

// 【補足】キャッシュ本体（キー → クロール結果のパス配列）。JS の Map は挿入順を保持するため、
// 先頭キーが「最も古い」エントリとなり、FIFO/LRU 風の追い出しに利用している。
const crawlCache = new Map<string, string[]>();
// 【補足】各キーの TTL 削除タイマー。上書き・追い出し時に clearTimeout するためにハンドルを保持する。
const cacheTimers = new Map<string, NodeJS.Timeout>();

// Limits to prevent heap exhaustion when many projects are crawled concurrently
// 多数のプロジェクトを同時にクロールした際にヒープ（heap）が枯渇しないようにするための上限値
export const MAX_CACHE_ENTRIES = 256; // max distinct project roots cached （キャッシュする異なるプロジェクトルートの最大数）
export const MAX_TOTAL_PATHS = 50_000; // max total paths across all entries （全エントリ合計のパス数の上限）

/**
 * Generates a unique cache key based on the project directory and the content
 * of ignore files. This ensures that the cache is invalidated if the project
 * or ignore rules change.
 *
 * 日本語
 * プロジェクトディレクトリと ignore ファイルの内容に基づいて一意のキャッシュキーを生成する。
 * これにより、プロジェクトや ignore ルールが変わった場合はキャッシュが無効化される
 * （別キーになるので古い結果がヒットしない）。
 *
 * 【補足】SHA-256 ハッシュに directory / ignoreContent / gitignore 使用有無 / maxDepth / maxFiles
 * を順に投入している。クロール条件が 1 つでも違えば別キーになる。
 * maxDepth・maxFiles は undefined のときだけ投入をスキップする（オプショナル引数 `?`）。
 */
export const getCacheKey = (
  directory: string,
  ignoreContent: string,
  maxDepth?: number,
  maxFiles?: number,
  useGitignore: boolean = true,
): string => {
  const hash = crypto.createHash('sha256');
  hash.update(directory);
  hash.update(ignoreContent);
  hash.update(useGitignore ? 'gitignore' : 'no-gitignore');
  if (maxDepth !== undefined) {
    hash.update(String(maxDepth));
  }
  if (maxFiles !== undefined) {
    hash.update(`maxFiles:${maxFiles}`);
  }
  return hash.digest('hex');
};

/**
 * Reads cached data from the in-memory cache.
 * Bumps the entry to the end of the FIFO queue on hit so that
 * frequently-read crawl results survive eviction by auxiliary crawls.
 * Returns undefined if the key is not found.
 *
 * 日本語
 * メモリ内キャッシュからデータを読み出す。
 * ヒットした場合はエントリを FIFO キューの末尾へ移動させ、頻繁に読まれるクロール結果が
 * 補助的なクロール（auxiliary crawls）による追い出しを生き延びるようにする。
 * キーが見つからなければ undefined を返す。
 *
 * 【補足】delete → set で Map の挿入順を末尾に更新する、JS でよく使う LRU 実装の定石。
 * TTL タイマーはリセットされない点に注意（読み出しでは有効期限は延びない）。
 */
export const read = (key: string): string[] | undefined => {
  const result = crawlCache.get(key);
  if (result !== undefined) {
    crawlCache.delete(key);
    crawlCache.set(key, result);
  }
  return result;
};

/**
 * Writes data to the in-memory cache and sets a timer to evict it after the TTL.
 * Enforces MAX_CACHE_ENTRIES (LRU by insertion order) and MAX_TOTAL_PATHS to
 * prevent heap exhaustion when many large projects are crawled.
 *
 * 日本語
 * データをメモリ内キャッシュに書き込み、TTL 経過後に削除するタイマーを設定する。
 * 多数の大規模プロジェクトをクロールした際のヒープ枯渇を防ぐため、
 * MAX_CACHE_ENTRIES（挿入順による LRU）と MAX_TOTAL_PATHS を強制する。
 *
 * 【補足】処理手順:
 * 1. 同じキーの既存タイマーを解除する。
 * 2. エントリ数が上限以上なら、最も古いエントリから追い出す（新規キーの場合のみ）。
 * 3. 総パス数が上限を超えるなら、自分以外で最大のエントリから追い出す。
 * 4. 既存キーなら一度削除して末尾に入れ直し、結果を保存する。
 * 5. ttlMs 後に自動削除するタイマーを登録する。
 * 【補足】results 自体が MAX_TOTAL_PATHS を超えていても、他を全部追い出した後は break して保存する。
 */
export const write = (key: string, results: string[], ttlMs: number): void => {
  // Clear any existing timer for this key to prevent premature deletion
  // このキーの既存タイマーを解除し、新しいデータが早すぎるタイミングで削除されるのを防ぐ
  if (cacheTimers.has(key)) {
    clearTimeout(cacheTimers.get(key)!);
  }

  // Evict oldest entries when cache exceeds entry limit (FIFO / insertion-order).
  // Guard: updating an existing key doesn't increase entry count, so skip eviction.
  //
  // 日本語
  // エントリ数の上限を超える場合は、古いエントリから追い出す（FIFO / 挿入順）。
  // ガード: 既存キーの更新ではエントリ数が増えないので追い出しはスキップする。
  while (crawlCache.size >= MAX_CACHE_ENTRIES && !crawlCache.has(key)) {
    const oldestKey = crawlCache.keys().next().value;
    if (oldestKey) {
      crawlCache.delete(oldestKey);
      if (cacheTimers.has(oldestKey)) {
        clearTimeout(cacheTimers.get(oldestKey)!);
        cacheTimers.delete(oldestKey);
      }
    }
  }

  // Evict largest entries when total path count exceeds limit.
  // Calculate totalPaths excluding the key being updated to avoid counting old value.
  //
  // 日本語
  // 総パス数が上限を超える場合は、最も大きいエントリから追い出す。
  // 更新対象キーの古い値を数えないよう、そのキーを除いて totalPaths を計算する。
  let totalPaths = 0;
  for (const [k, entry] of crawlCache) {
    if (k !== key) {
      totalPaths += entry.length;
    }
  }
  while (totalPaths + results.length > MAX_TOTAL_PATHS && crawlCache.size > 0) {
    // Find and remove the entry with the most paths (never evict the current key)
    // パス数が最も多いエントリを探して削除する（現在書き込み中のキーは決して追い出さない）
    let largestKey: string | undefined;
    let largestSize = 0;
    for (const [k, v] of crawlCache) {
      if (k === key) continue;
      if (v.length > largestSize) {
        largestSize = v.length;
        largestKey = k;
      }
    }
    if (largestKey) {
      totalPaths -= crawlCache.get(largestKey)!.length;
      crawlCache.delete(largestKey);
      if (cacheTimers.has(largestKey)) {
        clearTimeout(cacheTimers.get(largestKey)!);
        cacheTimers.delete(largestKey);
      }
    } else {
      // 【補足】追い出せる他エントリが無い（自キーのみ）ので、上限超過のまま保存に進む
      break;
    }
  }

  // Bump existing key to end of FIFO queue (mirror fileReadCache.upsert behavior)
  // 既存キーを FIFO キューの末尾に移動する（fileReadCache.upsert の挙動に合わせる）
  if (crawlCache.has(key)) {
    crawlCache.delete(key);
  }

  // Store the new data
  // 新しいデータを保存する
  crawlCache.set(key, results);

  // Set a timer to automatically delete the cache entry after the TTL
  // TTL 経過後にキャッシュエントリを自動削除するタイマーを設定する
  const timerId = setTimeout(() => {
    crawlCache.delete(key);
    cacheTimers.delete(key);
  }, ttlMs);

  // Store the timer handle so we can clear it if the entry is updated
  // エントリ更新時に解除できるよう、タイマーハンドルを保存しておく
  cacheTimers.set(key, timerId);
};

/**
 * Clears the entire cache and all active timers.
 * Primarily used for testing.
 *
 * 日本語
 * キャッシュ全体とすべての有効なタイマーをクリアする。
 * 主にテスト用。
 * 【補足】テスト以外では VS Code 拡張の FileMessageHandler.clearFileSearchCache() が
 * ファイル検索キャッシュを破棄する際に呼ぶ。
 */
export const clear = (): void => {
  for (const timerId of cacheTimers.values()) {
    clearTimeout(timerId);
  }
  crawlCache.clear();
  cacheTimers.clear();
};
