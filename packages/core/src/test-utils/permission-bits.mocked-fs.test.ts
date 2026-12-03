/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: permission-bits.ts の arePermissionBitsEnforced() が、
// テストファイル側で node:fs を vi.mock() していても、モックではなく本物のカーネルの挙動で判定することを検証する。
// vi.mock はファイル単位で効くため、この検証専用にファイルを分けている。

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
// node:fs を差し替えるテストファイル（プローブの呼び出し元にはそういうものもある）があっても、
// プローブの答えが変わってはならない。プローブが問い合わせるのはカーネルであり、モックではない。
// このテストではモックにカーネルと逆の答えをさせるので、もしプローブがモックを読んでいたら、
// 誰がどの環境で実行してもここで失敗する。
// 【補足】vi.hoisted() は vi.mock のファクトリ（ファイル先頭へ巻き上げられて実行される）からも参照できる値を作るための仕組み。
const mocked = vi.hoisted(() => ({
  mkdtempSync: vi.fn(),
  readdirSync: vi.fn(),
  writeFileSync: vi.fn(),
}));
// Both the named exports and the default one: a probe reading either would
// answer for the mock.
// 名前付き export と default export の両方をモックする。プローブがどちらを読んでも、モックの答えになってしまうように。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, ...mocked, default: { ...actual, ...mocked } };
});

// 【補足】テスト側でも本物の fs を require 経由で取得し、「カーネルの正解」を自前で計算するために使う。
const realFs = createRequire(import.meta.url)(
  'node:fs',
) as typeof import('node:fs');

function refusedWithEacces(attempt: () => unknown): boolean {
  try {
    attempt();
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EACCES';
  }
}

// 【補足】Windows ではパーミッションビットの意味が異なるためスキップ。
it.skipIf(process.platform === 'win32')(
  'answers for the kernel while the test file mocks node:fs',
  () => {
    // The mock is in place, both ways, or this test would pass without
    // pinning anything. Asked of the graph's node:fs, never of realFs,
    // which the mock never reaches.
    // モックが（名前付き・default の両方で）適用されていることを確認する。そうでなければこのテストは
    // 何も固定せずに通ってしまう。確認はモジュールグラフ上の node:fs に対して行い、
    // モックが届かない realFs に対しては行わない。
    // 【補足】このあと本物の fs で chmod 000 のディレクトリを作り、カーネルの正解 enforced を求める。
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
      // モックは自由に一覧・書き込みできる: モックを読めば false と答えるはず。
      mocked.readdirSync.mockReturnValue([]);
    } else {
      // The mock refuses both: it would answer true.
      // モックは両方を拒否する: モックを読めば true と答えるはず。
      const eacces = () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      };
      mocked.readdirSync.mockImplementation(eacces);
      mocked.writeFileSync.mockImplementation(eacces);
    }
    expect(arePermissionBitsEnforced()).toBe(enforced);
  },
);
