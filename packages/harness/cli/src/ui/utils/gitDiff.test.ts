/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: gitDiff.ts の isGitRepository() のテスト。カレントディレクトリが Git リポジトリかどうかを、
// git コマンドを起動せずに .git ディレクトリの中身（objects、refs、HEAD）だけを調べて判定することを確認する。
// git の起動は遅く、悪意あるリポジトリ設定でプログラムが実行される危険もあるため、判定だけなら起動しないのが望ましい。
import { afterEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as childProcess from 'node:child_process';
import { isGitRepository } from './gitDiff.js';

// 【補足】execFileSync を「呼ばれたら必ず失敗する」モックにする。最後に一度も呼ばれていないことを確認し、
// git を起動していないことの証拠にする。
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: vi.fn(() => {
    throw new Error('Git unavailable');
  }),
}));

let root: string;
afterEach(async () => {
  vi.restoreAllMocks();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

// 【補足】手順と期待値:
// 1) 空の .git ディレクトリだけ → リポジトリではない（false）。
// 2) objects、refs、正しい HEAD（ref: refs/heads/main）を作る → リポジトリ（true）。
// 3) HEAD が不正なブランチ名（"." で始まる .invalid）を指す → false。
// 4) さらに refs/heads を「this repository uses the reftable format」と書いたファイルにする → true。
//    reftable 形式（新しい参照の保存形式）の Git は、本当の HEAD を独自のテーブルに保存し、互換用の目印として
//    HEAD に "ref: refs/heads/.invalid"、refs/heads にこの文言を書く（core の utils/gitUtils.ts の判定を参照）。
//    3) の不正な HEAD は、この目印とそろったときだけ正しいリポジトリとして扱われる。
it('detects repositories without launching Git and rejects an invalid .git marker', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'page-git-'));
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  const exec = vi.mocked(childProcess.execFileSync);
  await fs.mkdir(path.join(root, '.git'));
  await expect(isGitRepository()).resolves.toBe(false);
  await fs.mkdir(path.join(root, '.git', 'objects'));
  await fs.mkdir(path.join(root, '.git', 'refs'));
  await fs.writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await expect(isGitRepository()).resolves.toBe(true);
  await fs.writeFile(
    path.join(root, '.git', 'HEAD'),
    'ref: refs/heads/.invalid\n',
  );
  await expect(isGitRepository()).resolves.toBe(false);
  await fs.writeFile(
    path.join(root, '.git', 'refs', 'heads'),
    'this repository uses the reftable format\n',
  );
  await expect(isGitRepository()).resolves.toBe(true);
  expect(exec).not.toHaveBeenCalled();
});
