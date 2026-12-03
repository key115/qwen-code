/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BUNDLE_CHUNK_DIR, resolveBundleDir } from './bundlePaths.js';

// 【補足】このファイルの役割: bundlePaths.ts の resolveBundleDir() と定数 BUNDLE_CHUNK_DIR の単体テスト。
// esbuild でバンドルすると、コード分割（splitting）によりモジュールが dist/chunks/ に移されることがある。
// その場合 import.meta.url から求めたディレクトリが本来の dist/ ではなく dist/chunks/ になってしまい、
// 同梱リソース（スキル・ripgrep バイナリ・翻訳ファイル等）の相対パス解決が壊れる。
// resolveBundleDir() はその差を吸収する関数で、ここではその挙動を固定（pin）している。

/**
 * `resolveBundleDir` is the single chokepoint that hides whether a module
 * was hoisted into `dist/chunks/` by esbuild's `splitting: true`. The check
 * is intentionally narrow (only strips a trailing segment whose basename
 * equals `BUNDLE_CHUNK_DIR`) — these tests pin that behaviour so a future
 * tweak to the splitter or `chunkNames` doesn't silently break the four
 * downstream callers (skill-manager, ripgrepUtils, i18n, extensions/new).
 *
 * 日本語
 * `resolveBundleDir` は、モジュールが esbuild の `splitting: true` によって `dist/chunks/` に
 * 移された（hoist された）かどうかを隠蔽する唯一の関所（chokepoint）である。判定は意図的に狭くしてあり
 * （basename が `BUNDLE_CHUNK_DIR` と等しい末尾セグメントだけを取り除く）、これらのテストはその挙動を固定する。
 * これにより、将来 splitter や `chunkNames` を調整しても、下流の 4 つの呼び出し元
 * （skill-manager, ripgrepUtils, i18n, extensions/new）が気づかないうちに壊れることを防ぐ。
 */
describe('resolveBundleDir', () => {
  it('keeps the constant in sync with esbuild.config.js', () => {
    // Cross-checked by hand against `esbuild.config.js`'s
    // `BUNDLE_CHUNK_DIR = 'chunks'`. If you change one, change both.
    // 日本語: `esbuild.config.js` の `BUNDLE_CHUNK_DIR = 'chunks'` と手作業で照合している。
    // 片方を変えたら、もう片方も変えること。
    expect(BUNDLE_CHUNK_DIR).toBe('chunks');
  });

  it('strips the trailing chunks segment when the module lives under dist/chunks/', () => {
    // Use `path.resolve` so the expected value matches whatever the current
    // platform considers absolute. On Windows, `pathToFileURL` of a
    // drive-less path resolves against the current drive (e.g. `\tmp\dist`
    // becomes `D:\tmp\dist`), so both the URL we synthesise and the
    // expected return value must be built via `path.resolve` to stay aligned.
    // 日本語: 期待値が現在のプラットフォームでの「絶対パス」と一致するよう `path.resolve` を使う。
    // Windows では、ドライブ名のないパスを `pathToFileURL` に渡すと現在のドライブ基準で解決される
    // （例: `\tmp\dist` が `D:\tmp\dist` になる）。そのため、合成する URL と期待する戻り値の両方を
    // `path.resolve` で組み立てて揃える必要がある。
    const distDir = path.resolve(path.sep, 'tmp', 'dist');
    const fakeChunk = pathToFileURL(
      path.join(distDir, BUNDLE_CHUNK_DIR, 'chunk-AAAA.js'),
    ).toString();
    expect(resolveBundleDir(fakeChunk)).toBe(distDir);
  });

  it('returns the module directory unchanged when not under chunks/', () => {
    // Source / transpiled / non-split builds: the trailing segment is the
    // module's own directory name, never the chunk constant.
    // 日本語: ソースのまま実行・トランスパイル済み・分割なしのビルドでは、末尾セグメントは
    // モジュール自身のディレクトリ名であり、chunks 定数になることはない。
    const i18nDir = path.resolve(
      path.sep,
      'repo',
      'packages',
      'cli',
      'src',
      'i18n',
    );
    const sourceFile = pathToFileURL(path.join(i18nDir, 'index.ts')).toString();
    expect(resolveBundleDir(sourceFile)).toBe(i18nDir);
  });

  it('only strips when the basename matches exactly', () => {
    // A directory whose name merely contains "chunks" must not be stripped.
    // 日本語: 名前に "chunks" を含むだけのディレクトリ（例: my-chunks）は取り除いてはならない。
    const myChunksDir = path.resolve(path.sep, 'tmp', 'dist', 'my-chunks');
    const looksLikeChunks = pathToFileURL(
      path.join(myChunksDir, 'mod.js'),
    ).toString();
    expect(resolveBundleDir(looksLikeChunks)).toBe(myChunksDir);
  });
});
