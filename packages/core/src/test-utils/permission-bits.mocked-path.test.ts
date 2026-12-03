/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テストファイルが node:path を自動モック（vi.mock('node:path')。全関数が undefined を返す）
// していても、arePermissionBitsEnforced() が判定不能にならず、カーネルどおりの答えを返し、警告も出さないことを検証する。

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
// node:path を自動モックするテストファイル（例: sessionService.test.ts）が、プローブを
// 判定不能の TypeError に陥らせて false を返させてはならない。プローブは vitest のモジュールグラフの外で
// node:path を解決するので、そうしたファイルでも chmod 依存のテストは黙ってスキップされず実行される。
vi.mock('node:path');

// 【補足】テスト側でも本物の fs/os/path を require 経由で取得し、カーネルの正解を自前で計算する。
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
    // 【補足】まず自動モックが効いている（join が undefined を返す）ことを確認する。効いていなければ検証にならない。
    // 次に本物の fs で chmod 000 を試して正解 enforced を求め、プローブの答えが一致し、警告が出ないことを確認する。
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
