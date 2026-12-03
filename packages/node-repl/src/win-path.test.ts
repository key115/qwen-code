/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: win-path.ts（Windows で PATH/Path/path などの大文字小文字違いの
// 環境変数キーを 1 つの PATH に統合する処理）の単体テスト。kernel-manager.ts が子プロセス（カーネル）
// 用の環境変数を作るときにこの処理を使うので、統合順序・重複除去・キャッシュの正しさを検証する。
// テストは Linux/macOS でも動くよう、process.platform を一時的に書き換えて win32 を装う。
import { afterEach, describe, expect, it } from 'vitest';
import {
  mergeWindowsPathValues,
  normalizePathEnvForWindows,
} from './win-path.js';

const realPlatform = process.platform;

// 【補足】process.platform は通常読み取り専用だが、Object.defineProperty で上書きして
// 任意の OS を装う（Java でいう System プロパティをテスト中だけ差し替えるイメージ）。
// configurable: true にしておかないと afterEach で元に戻せない。
function setPlatform(value: string): void {
  Object.defineProperty(process, 'platform', {
    value,
    configurable: true,
  });
}

afterEach(() => {
  setPlatform(realPlatform);
});

// `normalizePathEnvForWindows` is a no-op off win32, so the platform-independent
// contract is exercised through `mergeWindowsPathValues`, which holds the actual
// merge/dedup/order logic.
//
// 日本語
// `normalizePathEnvForWindows` は win32 以外では何もしないため、プラットフォームに依存しない
// 仕様（統合・重複除去・順序のロジック本体）は `mergeWindowsPathValues` を直接呼んで検証する。
describe('mergeWindowsPathValues', () => {
  it('returns undefined when no key is present', () => {
    expect(mergeWindowsPathValues({}, ['PATH', 'Path'])).toBeUndefined();
  });

  it('merges case-variant keys in the given key order', () => {
    expect(
      mergeWindowsPathValues({ PATH: 'a;b', Path: 'c' }, ['PATH', 'Path']),
    ).toBe('a;b;c');
  });

  it('deduplicates entries while preserving first-seen order', () => {
    expect(
      mergeWindowsPathValues({ PATH: 'a;b', Path: 'b;c;a', path: 'd' }, [
        'PATH',
        'Path',
        'path',
      ]),
    ).toBe('a;b;c;d');
  });

  it('skips undefined values but keeps the rest', () => {
    expect(mergeWindowsPathValues({ Path: 'x' }, ['PATH', 'Path'])).toBe('x');
  });

  it('preserves empty-string entries as distinct once', () => {
    // 'a;;b' contains an empty entry between the two delimiters.
    // （'a;;b' は 2 つの区切り文字の間に空のエントリを含む。空文字列も 1 つのエントリとして扱い、
    //   2 回目以降の空エントリは重複として除かれる）
    expect(mergeWindowsPathValues({ PATH: 'a;;b;;c' }, ['PATH'])).toBe(
      'a;;b;c',
    );
  });
});

describe('normalizePathEnvForWindows', () => {
  it('is a no-op off win32', () => {
    setPlatform('linux');
    const env = { PATH: 'a', Path: 'b' };
    expect(normalizePathEnvForWindows(env)).toBe(env);
  });

  it('collapses case-variant PATH keys into a single canonical PATH', () => {
    setPlatform('win32');
    // Unique values so the memo cannot mask a broken merge.
    // （値を他のテストと被らないものにして、キャッシュ（memo）の結果が使われて
    //   統合処理の不具合が隠れてしまうことを防ぐ）
    const result = normalizePathEnvForWindows({
      Path: 'p1;shared',
      PATH: 'p2',
      path: 'p3;shared',
      OTHER: 'keep',
    });
    // PATH is ordered first, then the remaining variants; duplicates dropped.
    // （大文字の PATH が先頭、残りの表記揺れはその後に続き、重複は除かれる）
    expect(result['PATH']).toBe('p2;p1;shared;p3');
    expect(result['Path']).toBeUndefined();
    expect(result['path']).toBeUndefined();
    expect(result['OTHER']).toBe('keep');
  });

  // 【補足】呼び出し元は process.env のコピーを渡すが、入力オブジェクトを書き換えない（純粋関数的）ことを保証する。
  it('returns a copy and leaves the input env untouched', () => {
    setPlatform('win32');
    const env = { Path: 'x', KEEP: '1' };
    const result = normalizePathEnvForWindows(env);
    expect(result).not.toBe(env);
    expect(env['Path']).toBe('x');
    expect(result['PATH']).toBe('x');
  });

  it('handles an env with no PATH-like key', () => {
    setPlatform('win32');
    const result = normalizePathEnvForWindows({ HOME: '/h' });
    expect(result['PATH']).toBeUndefined();
    expect(result['HOME']).toBe('/h');
  });

  // 【補足】win-path.ts は前回の入力の指紋（fingerprint）が同じなら結果を再利用する。
  // 値が変わったときに古い結果を返してしまわないか（キャッシュキーが正しいか）を確認する。
  it('recomputes when the PATH values change (memo is keyed correctly)', () => {
    setPlatform('win32');
    expect(normalizePathEnvForWindows({ PATH: 'first' })['PATH']).toBe('first');
    expect(normalizePathEnvForWindows({ PATH: 'second' })['PATH']).toBe(
      'second',
    );
    expect(normalizePathEnvForWindows({ PATH: 'first' })['PATH']).toBe('first');
  });
});
