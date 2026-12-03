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
// プローブの呼び出し元の一部がそうしているように、テストファイルが node:fs を差し替えても
// プローブの答えは変わってはならない。プローブが尋ねるのはカーネルであってモックではない。
// このテストではモックにカーネルと逆の答えを返させるので、誰が（root でも一般ユーザーでも）
// 実行しても、モックを読んでしまうプローブならここで失敗する。
// 【補足】このファイルの役割: permission-bits.ts の「vi.mock('node:fs') の影響を受けない」
// 性質を検証する回帰テスト。vi.hoisted() はモック用オブジェクトを vi.mock() の
// ファクトリ（ファイル先頭へ巻き上げられて import 前に実行される）から参照できるようにする。
const mocked = vi.hoisted(() => ({
  mkdtempSync: vi.fn(),
  readdirSync: vi.fn(),
  writeFileSync: vi.fn(),
}));
// Both the named exports and the default one: a probe reading either would
// answer for the mock.
// 名前付きエクスポートとデフォルトエクスポートの両方を差し替える。プローブがどちらを
// 読んでもモックの答えになってしまう状況を作るため。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, ...mocked, default: { ...actual, ...mocked } };
});

const realFs = createRequire(import.meta.url)(
  'node:fs',
) as typeof import('node:fs');

// 【補足】期待値（カーネルの本当の答え）を求めるための、プローブと独立した簡易判定。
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
    // モックが（名前付き・デフォルトの両方で）効いていることをまず確認する。そうでないと
    // このテストは何も固定しないまま通ってしまう。確認はモジュールグラフ側の node:fs に
    // 対して行い、モックが届かない realFs に対しては行わない。
    // 【補足】その後、realFs で mode 000 ディレクトリを作って「本当の答え」enforced を測り、
    // モックをその逆を返すよう設定してからプローブを呼び、本当の答えと一致するかを見る。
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
      // モックは一覧も書き込みも自由に許す: モックを読むプローブなら false と答える。
      mocked.readdirSync.mockReturnValue([]);
    } else {
      // The mock refuses both: it would answer true.
      // モックは両方を拒否する: モックを読むプローブなら true と答える。
      const eacces = () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      };
      mocked.readdirSync.mockImplementation(eacces);
      mocked.writeFileSync.mockImplementation(eacces);
    }
    expect(arePermissionBitsEnforced()).toBe(enforced);
  },
);
