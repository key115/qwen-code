/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { test, expect } from 'vitest';
import { ResultCache } from './result-cache.js';

// 【補足】このファイルの役割: result-cache.ts の ResultCache（検索クエリ → 絞り込み結果のメモリキャッシュ）の単体テスト。
// ResultCache は fileSearch.ts の FileSearch.search() から使われ、ユーザーが @ 補完で
// "f" → "fo" → "foo" と 1 文字ずつ入力するたびに全ファイルを再検索しないよう、
// 「以前のクエリが今のクエリの接頭辞（prefix）なら、その結果から絞り込みを開始する」最適化を行う。
// get() は { files: 検索対象, isExactMatch: 完全一致キャッシュか } を返す。
// isExactMatch=false の場合、呼び出し側（FileSearch）が files にフィルタを適用し、set() で結果を保存する。

// 【補足】キャッシュが空のときは全ファイルがそのまま返り、isExactMatch=false（未絞り込み）になること。
test('ResultCache basic usage', async () => {
  const files = [
    'foo.txt',
    'bar.js',
    'baz.md',
    'subdir/file.txt',
    'subdir/other.js',
    'subdir/nested/file.md',
  ];
  const cache = new ResultCache(files);
  const { files: resultFiles, isExactMatch } = await cache.get('*.js');
  expect(resultFiles).toEqual(files);
  expect(isExactMatch).toBe(false);
});

test('ResultCache cache hit/miss', async () => {
  const files = ['foo.txt', 'bar.js', 'baz.md'];
  const cache = new ResultCache(files);
  // First call: miss
  // 1 回目の呼び出し: キャッシュミス
  const { files: result1Files, isExactMatch: isExactMatch1 } =
    await cache.get('*.js');
  expect(result1Files).toEqual(files);
  expect(isExactMatch1).toBe(false);

  // Simulate FileSearch applying the filter and setting the result
  // FileSearch がフィルタを適用して結果を保存する動作を模擬する
  cache.set('*.js', ['bar.js']);

  // Second call: hit
  // 2 回目の呼び出し: キャッシュヒット（保存済みの結果がそのまま返り、isExactMatch=true）
  const { files: result2Files, isExactMatch: isExactMatch2 } =
    await cache.get('*.js');
  expect(result2Files).toEqual(['bar.js']);
  expect(isExactMatch2).toBe(true);
});

test('ResultCache best base query', async () => {
  const files = ['foo.txt', 'foobar.js', 'baz.md'];
  const cache = new ResultCache(files);

  // Cache a broader query
  // より広い（短い）クエリの結果をキャッシュしておく
  cache.set('foo', ['foo.txt', 'foobar.js']);

  // Search for a more specific query that starts with the broader one
  // 広いクエリで始まる、より具体的なクエリで検索する。
  // 【補足】"foobar" は "foo" で始まるので、全ファイルではなく "foo" の結果が検索の起点として返る。
  // まだ "foobar" での絞り込みはしていないため isExactMatch=false。
  const { files: resultFiles, isExactMatch } = await cache.get('foobar');
  expect(resultFiles).toEqual(['foo.txt', 'foobar.js']);
  expect(isExactMatch).toBe(false);
});
