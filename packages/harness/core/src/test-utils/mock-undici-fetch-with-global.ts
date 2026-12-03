/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルは副作用（vi.mock の登録）だけを目的としたモジュールで、export は持たない。
// 使う側は `import '<相対パス>/test-utils/mock-undici-fetch-with-global.js';` のように値を受け取らずに import する。

import { vi } from 'vitest';

// Business-level tests mock global fetch. Keep those tests transport-agnostic
// while Node dispatcher ownership is covered directly in fetch.test.ts.
//
// 日本語
// 業務ロジック寄りのテストはグローバルな fetch をモックする。そうしたテストを通信方式（transport）に
// 依存させないための仕組みで、Node の dispatcher（undici の接続管理）の扱いは fetch.test.ts で直接検証する。
//
// 【補足】このファイルの役割: テストファイルの先頭で `import '.../mock-undici-fetch-with-global.js'` すると、
// プロダクションコードが使う undici の fetch を「globalThis.fetch に丸投げする版」に差し替える。
// これにより、テスト側は `vi.stubGlobal('fetch', ...)` などでグローバル fetch をモックするだけで
// undici 経由の通信も捕まえられる。
// 手順:
//   1. importOriginal() で本物の undici モジュールを読み込み、fetch 以外はそのまま返す。
//   2. fetch の init から dispatcher（undici 固有のプロキシ/接続設定）を取り除く。
//      グローバル fetch はこれを解釈できないため。
//   3. URL オブジェクトは文字列（href）に直してから globalThis.fetch を呼ぶ。
// 【補足】vi.mock はファイル内のどこに書いても import より先に実行される（巻き上げ / hoisting）。
// 主な利用元: src/tools/web-fetch.test.ts、src/provider/custom/request.test.ts など。
vi.mock('undici/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici/index.js')>();
  return {
    ...actual,
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const nativeInit = { ...(init ?? {}) } as RequestInit & {
        dispatcher?: unknown;
      };
      delete nativeInit.dispatcher;
      return globalThis.fetch(
        input instanceof URL ? input.href : input,
        nativeInit,
      );
    },
  };
});
