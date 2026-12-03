/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { glob } from './glob.js';
// 【補足】このファイルの役割: utils/glob.ts の glob() のテスト。
// glob() は ripgrep（rg）でファイル一覧を取得し、拒否フィルタ（denyFilter）・offset/limit による
// ページングを適用して返す。tools/glob.ts（Glob ツール）から呼ばれ、LLM に返すファイル一覧になる。
// ここでは ripgrep をモックし、フィルタとページングの適用順・truncated フラグの正しさを検証する。

// 【補足】vi.hoisted は vi.mock のファクトリ（モジュール読み込み時に先に実行される）から
// 参照できるよう、変数定義をファイル先頭へ巻き上げるための仕組み。
const mockRipGrep = vi.hoisted(() => vi.fn());

// 【補足】本物の ripGrep は「NUL 文字区切りの出力チャンク配列」を返すので、モックでも
// テストで渡したパス配列を '\0' 区切りの 1 チャンクに変換して同じ形式を再現している。
vi.mock('./ripgrep.js', () => ({
  ripGrep: async (...args: unknown[]) => {
    const paths = await mockRipGrep(...args);
    return paths.length ? [paths.join('\0') + '\0'] : [];
  },
}));

describe('glob result filtering', () => {
  const abortSignal = new AbortController().signal;

  beforeEach(() => {
    mockRipGrep.mockReset();
  });

  // 【補足】ripgrep プロセスが途中で終わった（onPartialResults が呼ばれた）場合、件数が
  // limit 未満でも結果は不完全なので countIsComplete: false / truncated: true にする。
  // これがないと LLM が「これで全部」と誤解してしまう。
  it('marks a partial process result as incomplete even below the page limit', async () => {
    mockRipGrep.mockImplementation(async (_args, _target, _signal, options) => {
      options.onPartialResults();
      return ['/root/a.txt'];
    });
    const result = await glob(
      '*.txt',
      '/root',
      { limit: 100, offset: 0 },
      abortSignal,
    );
    expect(result).toMatchObject({
      files: ['/root/a.txt'],
      totalMatches: 1,
      countIsComplete: false,
      truncated: true,
    });
  });

  // WHY before the slice: a filtered-out file must not consume the
  // offset/limit quota, otherwise excluded entries (e.g. Read-denied files)
  // would shrink the visible page below the requested limit.
  //
  // 日本語
  // スライス前に適用する理由: 除外されたファイルが offset/limit の枠を消費してはならない。
  // そうしないと、除外対象（例: Read 権限で拒否されたファイル）のせいで、表示される
  // ページが要求した limit より少なくなってしまう。
  // 【補足】denyFilter は true を返したパスを除外する関数。limit: 2 で 3 件中 1 件が拒否され、
  // 残り 2 件がちょうど返り truncated: false になることを確認する。
  it('applies the result filter before offset/limit slicing', async () => {
    mockRipGrep.mockResolvedValue([
      '/root/denied.txt',
      '/root/a.txt',
      '/root/b.txt',
    ]);
    const denyFilter = (p: string) => p === '/root/denied.txt';

    const result = await glob(
      '*.txt',
      '/root',
      { limit: 2, offset: 0 },
      abortSignal,
      [],
      denyFilter,
    );

    expect(result.files).toEqual(['/root/a.txt', '/root/b.txt']);
    expect(result.truncated).toBe(false);
  });

  // 【補足】比較用の基準ケース: フィルタなしなら同じ入力は limit: 2 で切り詰められ
  // truncated: true になる。上のテストとの差がフィルタの効果であることを示す。
  it('without a filter, the same input is truncated by the quota (baseline)', async () => {
    mockRipGrep.mockResolvedValue([
      '/root/denied.txt',
      '/root/a.txt',
      '/root/b.txt',
    ]);

    const result = await glob(
      '*.txt',
      '/root',
      { limit: 2, offset: 0 },
      abortSignal,
    );

    expect(result.files).toEqual(['/root/denied.txt', '/root/a.txt']);
    expect(result.truncated).toBe(true);
  });

  // 【補足】どのパスにも一致しないフィルタなら結果がそのまま返ることを確認する。
  it('leaves results untouched when the filter denies nothing', async () => {
    mockRipGrep.mockResolvedValue(['/root/a.txt', '/root/b.txt']);
    const denyFilter = (p: string) => p === '/root/other.txt';

    const result = await glob(
      '*.txt',
      '/root',
      { limit: 100, offset: 0 },
      abortSignal,
      [],
      denyFilter,
    );

    expect(result.files).toEqual(['/root/a.txt', '/root/b.txt']);
    expect(result.truncated).toBe(false);
  });
});
