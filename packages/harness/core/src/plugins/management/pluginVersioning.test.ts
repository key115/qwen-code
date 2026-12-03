/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { calculatePluginVersion, getGitCommitSha } from './pluginVersioning.js';

// 【補足】このファイルの役割: pluginVersioning.ts の calculatePluginVersion()/getGitCommitSha() が
// plugin.json に version が無いプラグインのバージョンを git のコミット SHA から決める処理を検証する。
// 1. 通常の .git ディレクトリなら git コマンドを使わずファイル（.git/HEAD）を直接読む
// 2. reftable 形式など直接読めないリポジトリでは、時間制限付きで `git rev-parse` を実行する
// 3. どちらも失敗したら 'unknown' にフォールバックする

// 【補足】モックの意図: child_process.execFile を差し替え、git 実行を制御する。
// 本体は promisify(execFile) を使うため、Node.js が promisify 時に参照する特別なシンボル
// `nodejs.util.promisify.custom` に偽の非同期関数 exec を登録している。exec は既定で
// 「Git unavailable」で失敗し、git が無い環境を再現する。
// vi.hoisted() は vi.mock() のファクトリ（ファイル先頭へ巻き上げられる）から参照できるよう変数も先に作る仕組み。
const exec = vi.hoisted(() =>
  vi.fn(async (): Promise<{ stdout: string }> => {
    throw new Error('Git unavailable');
  }),
);
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: Object.assign(vi.fn(), {
    [Symbol.for('nodejs.util.promisify.custom')]: exec,
  }),
}));

let root: string;
afterEach(async () => {
  vi.restoreAllMocks();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

// 【補足】.git/HEAD に SHA が直接書かれた（detached HEAD 相当の）リポジトリを一時ディレクトリに作り、
// git コマンドを使わずに SHA を読み取れること、バージョンは先頭 12 文字になること、
// .git を消すと 'unknown' になることを確認する。最後に exec が一度も呼ばれていないことも検証する。
it('uses filesystem commit metadata when Git is unavailable and keeps the unknown fallback', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-version-'));
  const gitDir = path.join(root, '.git');
  await fs.mkdir(path.join(gitDir, 'objects'), { recursive: true });
  await fs.mkdir(path.join(gitDir, 'refs'), { recursive: true });
  const sha = 'abcdef0123456789abcdef0123456789abcdef01';
  await fs.writeFile(path.join(gitDir, 'HEAD'), sha + '\n');
  await expect(getGitCommitSha(root)).resolves.toBe(sha);
  await expect(
    calculatePluginVersion('test', 'local', undefined, root),
  ).resolves.toBe('abcdef012345');
  await fs.rm(gitDir, { recursive: true });
  await expect(
    calculatePluginVersion('test', 'local', undefined, root),
  ).resolves.toBe('unknown');
  expect(exec).not.toHaveBeenCalled();
});

// 【補足】reftable 形式（refs/heads がファイルで中身を直接読めない）のリポジトリでは
// git コマンドに頼る。その際 cwd・2 秒のタイムアウト・SIGKILL での強制終了が指定されること
// （ハングしても待ち続けない "bounded" 実行）を確認する。
// 2 回目は exec が既定の失敗に戻るため 'unknown'、SHA 形式でない出力（'../invalid-version'）は null 扱いになる。
it('uses bounded Git for reftable versions and falls back to unknown on failure', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-reftable-'));
  const gitDir = path.join(root, '.git');
  await fs.mkdir(path.join(gitDir, 'objects'), { recursive: true });
  await fs.mkdir(path.join(gitDir, 'refs'), { recursive: true });
  await fs.writeFile(path.join(gitDir, 'HEAD'), 'ref: refs/heads/.invalid\n');
  await fs.writeFile(
    path.join(gitDir, 'refs', 'heads'),
    'this repository uses the reftable format\n',
  );
  exec.mockResolvedValueOnce({ stdout: 'a'.repeat(40) });
  await expect(
    calculatePluginVersion('test', 'local', undefined, root),
  ).resolves.toBe('aaaaaaaaaaaa');
  expect(exec).toHaveBeenLastCalledWith(
    'git',
    expect.arrayContaining(['rev-parse', '--verify', 'HEAD']),
    expect.objectContaining({
      cwd: root,
      timeout: 2000,
      killSignal: 'SIGKILL',
    }),
  );
  await expect(
    calculatePluginVersion('test', 'local', undefined, root),
  ).resolves.toBe('unknown');
  exec.mockResolvedValueOnce({ stdout: '../invalid-version' });
  await expect(getGitCommitSha(root)).resolves.toBeNull();
});
