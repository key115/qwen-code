/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createRequire } from 'node:module';
import mockedPathDefault, * as mockedPath from 'node:path';
import { expect, it, vi } from 'vitest';

import { arePermissionBitsEnforced } from './permission-bits.js';

// A test file that automocks node:path (for example sessionService.test.ts)
// must not break the probe into returning false via an inconclusive TypeError.
// The probe resolves node:path outside vitest's module graph so chmod-gated
// tests still run there instead of silently skipping.
//
// 日本語
// node:path を自動モック（automock）するテストファイル（例: sessionService.test.ts）でも、
// プローブが「判定不能」の TypeError を起こして false を返すようになってはならない。
// プローブは node:path を vitest のモジュールグラフの外で解決するため、chmod 依存の
// テストはそこでも黙って skip されずに実行される。
// 【補足】このファイルの役割: permission-bits.ts の「vi.mock('node:path') の影響を受けない」
// 性質の回帰テスト。引数なしの vi.mock() は全関数を undefined を返すモックに置き換える
// （automock）ので、モック版の path.join を使うとパスが undefined になり失敗する。
vi.mock('node:path');

const nodeRequire = createRequire(import.meta.url);
const realFs = nodeRequire('node:fs') as typeof import('node:fs');
const realOs = nodeRequire('node:os') as typeof import('node:os');
const realPath = nodeRequire('node:path') as typeof import('node:path');

function refusedWithEacces(attempt: () => unknown): boolean {
  try {
    attempt();
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EACCES';
  }
}

it.skipIf(process.platform === 'win32')(
  'answers for the kernel without going inconclusive while the test file mocks node:path',
  () => {
    // 【補足】まず automock が効いている（join が undefined を返す）ことを確認し、本物の
    // fs/path で期待値を測ってから、プローブが同じ答えを返し、かつ「[permission-bits]」の
    // 診断（判定不能の報告）を stderr に一切出さないことを検証する。
    expect(mockedPath.join('a', 'b')).toBeUndefined();
    expect(mockedPathDefault.join('a', 'b')).toBeUndefined();

    const dir = realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'locked-'));
    realFs.chmodSync(dir, 0o000);
    let enforced: boolean;
    try {
      enforced =
        refusedWithEacces(() => realFs.readdirSync(dir)) &&
        refusedWithEacces(() =>
          realFs.writeFileSync(realPath.join(dir, 'probe'), ''),
        );
    } finally {
      realFs.chmodSync(dir, 0o700);
      realFs.rmSync(dir, { recursive: true, force: true });
    }

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      expect(arePermissionBitsEnforced()).toBe(enforced);
      const diagnostics = stderrSpy.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('[permission-bits]'));
      expect(diagnostics).toEqual([]);
    } finally {
      stderrSpy.mockRestore();
    }
  },
);
