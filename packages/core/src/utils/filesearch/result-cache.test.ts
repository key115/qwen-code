/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, test, expect, vi } from 'vitest';
import { ResultCache } from './result-cache.js';

// 【補足】このファイルの役割: result-cache.ts の ResultCache（ファイル検索結果のインメモリキャッシュ）の単体テスト。
// ResultCache は fileSearch.ts の search() から使われ、「foo」→「foobar」のように入力が伸びる
// インクリメンタル検索で前回の絞り込み結果を検索母集団として再利用する。ここでは次を検証する:
// - 未キャッシュ時は全ファイルを「候補」（isExactMatch=false）として返すこと
// - set() 後の同じクエリは確定結果（isExactMatch=true）を返すこと
// - 接頭辞が一致するキャッシュ済みクエリを基点にすること
// - glob（* など）が絡むと「接頭辞一致 ⇒ 部分集合」が成り立たないので基点に使わないこと
// ここで誤った基点を使うと、本来ヒットすべきファイルが検索結果から漏れる（例: '*.js' の結果から '*.jsx' を探す）。

// 【補足】最後のテストだけ vi.doMock('picomatch') でモジュールを差し替えるので、テストごとに
// モックを解除し、モジュールキャッシュ（vi.resetModules）を消して他テストへの影響を防ぐ。
afterEach(() => {
  vi.doUnmock('picomatch');
  vi.resetModules();
});

// 【補足】キャッシュが空の状態で get() すると、絞り込み前の全ファイルがそのまま候補として返る
// （絞り込みは呼び出し側 fileSearch.ts の責務なので、'*.js' でも全件が返るのが正しい）。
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
  // 1 回目の呼び出し: キャッシュミス（全ファイルが候補として返る）
  const { files: result1Files, isExactMatch: isExactMatch1 } =
    await cache.get('*.js');
  expect(result1Files).toEqual(files);
  expect(isExactMatch1).toBe(false);

  // Simulate FileSearch applying the filter and setting the result
  // FileSearch がフィルタを適用し、その結果をキャッシュに保存する動作を模擬する
  cache.set('*.js', ['bar.js']);

  // Second call: hit
  // 2 回目の呼び出し: キャッシュヒット（保存済みの確定結果が isExactMatch=true で返る）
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
  // その広いクエリで始まる、より具体的なクエリを検索する
  // 【補足】'foobar' の結果は必ず 'foo' の結果の部分集合なので、全件ではなく 'foo' の結果が候補として返る。
  // 確定結果ではないので isExactMatch は false（呼び出し側がさらに絞り込む）。
  const { files: resultFiles, isExactMatch } = await cache.get('foobar');
  expect(resultFiles).toEqual(['foo.txt', 'foobar.js']);
  expect(isExactMatch).toBe(false);
});

// 【補足】'*.js' は文字列としては '*.jsx' の接頭辞だが、'*.js' の結果（app.js）に component.jsx は含まれない。
// これを基点にすると component.jsx が漏れるため、glob クエリでは基点を使わず全ファイルが返ることを確認する。
test('ResultCache does not use glob prefix matches as base queries', async () => {
  const files = ['app.js', 'component.jsx'];
  const cache = new ResultCache(files);

  cache.set('*.js', ['app.js']);

  const { files: resultFiles, isExactMatch } = await cache.get('*.jsx');
  expect(resultFiles).toEqual(files);
  expect(isExactMatch).toBe(false);
});

// 【補足】今度は逆に、現在のクエリ 'foo*' 側が glob になったケース。glob はマッチ規則が別物なので
// 'foo' の結果を流用せず、全ファイルを候補にすることを確認する（result-cache.ts の hasGlobSyntax(query) の分岐）。
test('ResultCache does not reuse plain prefix when query becomes glob', async () => {
  const files = ['foo.txt', 'foobar.js', 'baz.md'];
  const cache = new ResultCache(files);

  cache.set('foo', ['foo.txt', 'foobar.js']);

  const { files: resultFiles, isExactMatch } = await cache.get('foo*');
  expect(resultFiles).toEqual(files);
  expect(isExactMatch).toBe(false);
});

test('ResultCache does not reuse glob cached key as prefix for plain query', async () => {
  vi.resetModules();
  // Isolate the cached-key guard; real glob keys usually make prefix queries
  // glob queries too, which would be stopped by the query guard first.
  //
  // 日本語
  // 「キャッシュ側のキーが glob か」というガードだけを切り出して検証する。本物の glob キーだと、
  // それで始まるクエリも普通は glob になり、先に「クエリが glob か」のガードで止まってしまうため。
  // 【補足】そこで picomatch.scan をモックし、'foo' だけを glob 扱いにする。vi.doMock は vi.mock と違い
  // 巻き上げ（hoisting）されないので、その後の動的 import（await import(...)）で読み込んだ
  // ResultCache だけがモックされた picomatch を使う。
  vi.doMock('picomatch', () => ({
    default: {
      scan: (query: string) => ({ isGlob: query === 'foo' }),
    },
  }));

  const { ResultCache: ResultCacheWithMockedGlobScan } = await import(
    './result-cache.js'
  );
  const files = ['foo.txt', 'foobar.js', 'baz.md'];
  const cache = new ResultCacheWithMockedGlobScan(files);

  cache.set('foo', ['foo.txt']);

  const { files: resultFiles, isExactMatch } = await cache.get('foobar');
  expect(resultFiles).toEqual(files);
  expect(isExactMatch).toBe(false);
});
