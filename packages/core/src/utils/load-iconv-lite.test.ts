/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: load-iconv-lite.ts（文字コード変換ライブラリ iconv-lite を初回利用時に
// 動的 import で遅延読み込みするローダー）のテスト。呼び出し元は services/fileSystemService.ts や
// utils/fileUtils.ts（Shift_JIS など UTF-8 以外のファイルの読み書き）。
// 検証内容:
//   1. CommonJS モジュールを ESM から import したとき実体が `default` に入る形を取り出せること、
//      並行して呼んでも同じ Promise を共有し import が 1 回で済むこと（single-flight）
//   2. 名前付き export（default なし）の形でも使えること
//   3. 期待と違う形なら分かりやすいエラーで reject すること
// 【補足】モックの仕組み: ローダーは読み込み結果をモジュールスコープ変数にキャッシュするため、
// テストごとに vi.doMock（巻き上げされない動的モック）で iconv-lite の形を変え、
// その後で `await import(...)` してローダーを読み込み直す。afterEach の vi.resetModules() で
// モジュールキャッシュを捨て、次のテストでキャッシュ変数が初期状態から始まるようにしている。
describe('loadIconvLite', () => {
  afterEach(() => {
    vi.doUnmock('iconv-lite');
    vi.resetModules();
  });

  it('unwraps the CommonJS default and single-flights concurrent loads', async () => {
    const iconvLite = {
      decode: vi.fn(),
      encode: vi.fn(),
      encodingExists: vi.fn(),
    };
    vi.doMock('iconv-lite', () => ({ default: iconvLite }));
    const { loadIconvLite } = await import('./load-iconv-lite.js');

    const first = loadIconvLite();
    const second = loadIconvLite();

    expect(second).toBe(first);
    await expect(first).resolves.toBe(iconvLite);
  });

  it('uses named exports', async () => {
    const iconvLite = {
      decode: vi.fn(),
      encode: vi.fn(),
      encodingExists: vi.fn(),
    };
    vi.doMock('iconv-lite', () => iconvLite);
    const { loadIconvLite } = await import('./load-iconv-lite.js');

    await expect(loadIconvLite()).resolves.toEqual(iconvLite);
  });

  it('rejects an unexpected module shape', async () => {
    vi.doMock('iconv-lite', () => ({ default: undefined }));
    const { loadIconvLite } = await import('./load-iconv-lite.js');

    await expect(loadIconvLite()).rejects.toThrow(
      'iconv-lite module does not match the expected API',
    );
  });
});
