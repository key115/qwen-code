/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: load-xterm-headless.ts（画面を持たない端末エミュレータ @xterm/headless を
// 必要時に一度だけ動的 import するローダー）のテスト。呼び出し元は services/shellExecutionService.ts
// （シェル出力を仮想端末に流して画面内容を復元する）など。
// 検証内容:
//   1. 名前付き export の形を受け付け、並行呼び出しでも同じ Promise を返す（single-flight）こと
//   2. CommonJS 由来で `default` にだけ中身がある形もほどいて（unwrap）返すこと
//   3. Terminal クラスが見つからない想定外の形なら分かりやすいエラーで reject すること
// 【補足】ローダーは結果をモジュールスコープにキャッシュするので、各テストで vi.doMock により
// モジュールの形を差し替えてから動的 import し直し、afterEach でモックとモジュールキャッシュを破棄する。
// `class Terminal {}` は本物の代わりのダミークラス（「関数であるか」だけが検査される）。
describe('loadXtermHeadless', () => {
  afterEach(() => {
    vi.doUnmock('@xterm/headless');
    vi.resetModules();
  });

  it('uses named exports and single-flights concurrent loads', async () => {
    class Terminal {}
    vi.doMock('@xterm/headless', () => ({ Terminal }));
    const { loadXtermHeadless } = await import('./load-xterm-headless.js');

    const first = loadXtermHeadless();
    const second = loadXtermHeadless();

    expect(second).toBe(first);
    await expect(first).resolves.toEqual({ Terminal });
  });

  it('unwraps a default-only CommonJS chunk', async () => {
    class Terminal {}
    vi.doMock('@xterm/headless', () => ({ default: { Terminal } }));
    const { loadXtermHeadless } = await import('./load-xterm-headless.js');

    await expect(loadXtermHeadless()).resolves.toEqual({ Terminal });
  });

  it('rejects an unexpected module shape', async () => {
    vi.doMock('@xterm/headless', () => ({ default: {} }));
    const { loadXtermHeadless } = await import('./load-xterm-headless.js');

    await expect(loadXtermHeadless()).rejects.toThrow(
      '@xterm/headless module does not match the expected API',
    );
  });
});
