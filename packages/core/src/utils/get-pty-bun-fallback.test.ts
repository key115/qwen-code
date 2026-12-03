/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: getPty.ts の Bun 実行時の経路で、ネイティブアドオン（PTY のプリビルド）が
// 「インストールされていない（MODULE_NOT_FOUND）」または「dlopen に失敗する（ERR_DLOPEN_FAILED）」とき、
// loadPty()/getPty() が例外を投げずに null と失敗理由を返し、PTY プロセスを起動しようとしないことを検証する。
// これが崩れると、シェルツール（shellExecutionService.ts）が child_process への代替実行に縮退できず失敗する。
// モックの意図:
// - runtime-info.js を差し替えて isBunRuntime() を常に true にし、Node 上のテストでも Bun 経路を通す。
// - bun-pty.js を backend オブジェクトに差し替え、loadAddon() の失敗と spawn() が呼ばれないことを観測する。
// vi.hoisted() は vi.mock() のファクトリ（ファイル先頭に巻き上げられて import より先に実行される）から
// 参照できるよう、変数の初期化も同じく先頭に巻き上げるための仕組み。

const backend = vi.hoisted(() => ({ loadAddon: vi.fn(), spawn: vi.fn() }));
vi.mock('./runtime-info.js', () => ({ isBunRuntime: () => true }));
vi.mock('./bun-pty.js', () => backend);

afterEach(() => vi.restoreAllMocks());

it.each([
  ['MODULE_NOT_FOUND', "Cannot find module '@lydell/node-pty-linux-x64'"],
  ['ERR_DLOPEN_FAILED', 'native module failed to dlopen: pty.node'],
])(
  'declines an unusable Bun backend (%s) before spawning',
  async (code, message) => {
    // 【補足】Bun 経路は Windows だと即 null を返すため、process.platform を一時的に 'linux' に
    // 書き換えて loadAddon() まで到達させる。元のプロパティ記述子は finally で必ず戻す。
    // 末尾の `!` は TypeScript の非 null アサーション（undefined ではないとコンパイラに伝えるだけ）。
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    backend.loadAddon.mockReset().mockImplementation(() => {
      throw Object.assign(new Error(message), { code });
    });
    backend.spawn.mockClear();
    try {
      const { loadPty, getPty } = await import('./getPty.js');
      const result = await loadPty();
      expect(result.impl === null).toBe(true);
      expect(result.loadError).toBe(message);
      expect((await getPty()) === null).toBe(true);
      // 【補足】loadPty() と getPty()（内部で再度 loadPty() を呼ぶ）でそれぞれ 1 回ずつ試すので 2 回。
      // 失敗結果をキャッシュせず毎回読み込みを試みることの確認にもなっている。
      expect(backend.loadAddon).toHaveBeenCalledTimes(2);
      expect(backend.spawn).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  },
);
