/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import mockedFsDefault, * as mockedFs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';

import { arePermissionBitsEnforced } from './permission-bits.js';

// A test file that replaces node:fs, as some callers of the probe do, must
// not change its answer: the probe asks the kernel, not the mock. The test
// makes the mock answer the opposite of the kernel, so a probe that read the
// mock fails here whoever runs it.
//
// 日本語
// プローブの呼び出し元の一部のように node:fs を差し替えたテストファイルでも、プローブの答えが変わってはならない:
// プローブが尋ねるのはカーネルであってモックではない。このテストではモックがカーネルと逆の答えを返すように
// するので、プローブがモックを読んでしまっていれば、誰が実行してもここで失敗する。
// 【補足】vi.hoisted() は vi.mock() より先に（import より前に）実行される。モック工場の中から
// 参照する変数はこうして巻き上げておく必要がある。
const mocked = vi.hoisted(() => ({
  mkdtempSync: vi.fn(),
  readdirSync: vi.fn(),
  writeFileSync: vi.fn(),
}));
// Both the named exports and the default one: a probe reading either would
// answer for the mock.
// 名前付きエクスポートとデフォルトエクスポートの両方をモックする: プローブがどちらを読んでも
// モックの答えになってしまうように（＝読んでいれば検出できるように）するため。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, ...mocked, default: { ...actual, ...mocked } };
});

const realFs = createRequire(import.meta.url)(
  'node:fs',
) as typeof import('node:fs');

// 【補足】テスト側で独立にカーネルの答え（期待値）を求めるための判定関数。
function refusedWithEacces(attempt: () => unknown): boolean {
  try {
    attempt();
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EACCES';
  }
}

it.skipIf(process.platform === 'win32')(
  'answers for the kernel while the test file mocks node:fs',
  () => {
    // The mock is in place, both ways, or this test would pass without
    // pinning anything. Asked of the graph's node:fs, never of realFs,
    // which the mock never reaches.
    // モックが（名前付き・デフォルトの）両方で効いていることを先に確認する。そうでなければこのテストは
    // 何も固定せずに通ってしまう。確認はモジュールグラフ側の node:fs に対して行い、
    // モックが届かない realFs に対しては行わない。
    // 【補足】続く処理: 本物の fs でカーネルの答え（enforced）を求め、モックをその逆の答えを返すよう設定し、
    // プローブの結果がカーネル側と一致することを検証する。
    expect(mockedFs.mkdtempSync).toBe(mocked.mkdtempSync);
    expect(mockedFsDefault.mkdtempSync).toBe(mocked.mkdtempSync);
    const dir = realFs.mkdtempSync(path.join(os.tmpdir(), 'locked-'));
    realFs.chmodSync(dir, 0o000);
    let enforced: boolean;
    try {
      enforced =
        refusedWithEacces(() => realFs.readdirSync(dir)) &&
        refusedWithEacces(() =>
          realFs.writeFileSync(path.join(dir, 'probe'), ''),
        );
    } finally {
      realFs.chmodSync(dir, 0o700);
      realFs.rmSync(dir, { recursive: true, force: true });
    }
    mocked.mkdtempSync.mockImplementation((prefix: string) =>
      realFs.mkdtempSync(prefix),
    );
    if (enforced) {
      // The mock lists and writes freely: it would answer false.
      // モックは一覧取得も書き込みも自由にできる: モックを読めば false と答えてしまう。
      mocked.readdirSync.mockReturnValue([]);
    } else {
      // The mock refuses both: it would answer true.
      // モックは両方を拒否する: モックを読めば true と答えてしまう。
      const eacces = () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      };
      mocked.readdirSync.mockImplementation(eacces);
      mocked.writeFileSync.mockImplementation(eacces);
    }
    expect(arePermissionBitsEnforced()).toBe(enforced);
  },
);
