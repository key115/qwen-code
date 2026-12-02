/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { start_sandbox } from './sandbox.js';

// 【補足】このファイルの役割: 廃止された「CLI 全体を bwrap で実行する」ランチャーについて、
// start_sandbox()（packages/cli/src/serve/sandbox.ts）が子プロセスを spawn する前に
// 移行案内（tools.executionSandbox を使うよう促すエラー）で拒否することを検証する。
// 関連: sandbox-boundaries-regression.test.ts（ホスト側ファイルを変更しないことの検証）。

// 【補足】vi.hoisted() はモックを vi.mock() のファクトリより先に初期化するための仕組み。
// vi.mock() はファイル先頭に巻き上げ（hoist）られるので、通常の const はまだ未初期化になる。
// node:child_process の spawn を差し替え、呼ばれていないことを検証に使う。
// default エクスポートと名前付きエクスポートの両方を差し替えるのは、`import cp from` と
// `import { spawn } from` のどちらの書き方で読み込まれても捕捉するため。
const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    default: { ...actual, spawn: spawnMock },
    spawn: spawnMock,
  };
});

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('retired whole-CLI bwrap launcher', () => {
  // 【補足】it.each で、親から継承した環境変数 SANDBOX が未設定 / 'bwrap' / 'docker' のいずれでも
  // 同じく spawn 前に拒否されることを確認する（%s にケースの値が入る）。
  // SANDBOX はすでにサンドボックス内にいることを示す変数のため、その値で分岐がすり抜けないことを保証する。
  it.each([undefined, 'bwrap', 'docker'])(
    'rejects before spawn with inherited SANDBOX=%s',
    async (inherited) => {
      vi.stubEnv('SANDBOX', inherited);
      await expect(
        start_sandbox({ command: 'bwrap' }, [], undefined, [
          process.execPath,
          '/installed/cli.js',
          '--prompt',
          'write a file',
        ]),
      ).rejects.toThrow(
        /Whole-CLI bwrap has been removed.*tools.executionSandbox/,
      );
      expect(spawnMock).not.toHaveBeenCalled();
    },
  );
});
