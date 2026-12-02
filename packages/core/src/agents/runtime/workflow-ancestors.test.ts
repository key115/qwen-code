/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: src/agents/runtime/workflow-ancestors.ts の getTrustedWorkflowAncestors() の単体テスト。
// 対象ディレクトリから Git リポジトリのルート（`.git` があるディレクトリ）まで親をたどり、
// 信頼判定関数（provider、テストでは trust）が許可した祖先ディレクトリだけを返す処理を検証する。
// 祖先にある保存済みワークフロー（.qwen/workflows/*.js）を読み込めるかどうかに関わるため、
// 不明な状態はすべて「祖先なし」に倒す（fail closed）ことが重要。本体の利用元: src/agents/runtime/workflow-saved.ts。
// テスト名の C03〜C05 は【推測】設計文書・受け入れ基準のケース番号。
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTrustedWorkflowAncestors } from './workflow-ancestors.js';

// 【補足】promisify はコールバック形式の execFile を Promise を返す関数に変換する（await で使えるようにする）。
const exec = promisify(execFile);

describe('workflow ancestor Git boundary', () => {
  let base: string;
  const trust = vi.fn(async (dirs: readonly string[]) => dirs.map(() => true));

  // 【補足】一時ディレクトリを作り、realpath で実パス化する（macOS の /tmp → /private/tmp のようなリンクで比較がずれないように）。
  // GIT_CONFIG_NOSYSTEM / GIT_CONFIG_GLOBAL を差し替え、開発者のマシンの Git 設定がテストに影響しないようにしている。
  // vi.stubEnv で設定した環境変数は afterEach の vi.unstubAllEnvs() で元に戻る。
  beforeEach(async () => {
    base = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'wf-git-')),
    );
    trust.mockClear();
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv(
      'GIT_CONFIG_GLOBAL',
      process.platform === 'win32' ? 'NUL' : '/dev/null',
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(base, { recursive: true, force: true });
  });

  // 【補足】本物の git コマンドでリポジトリと linked worktree（`git worktree add` で作る作業ツリー。
  // `.git` がディレクトリではなく本体を指すファイルになる）を作り、worktree の `.git` ファイルを境界として
  // そこまでの祖先（packages と worktree ルート）が近い順に返ることを確認する。
  // 信頼判定は全祖先をまとめて 1 回だけ問い合わせる。
  it('C03: includes the repository root and stops at a real linked worktree Git file', async () => {
    const repo = path.join(base, 'repo');
    const worktree = path.join(base, 'worktree');
    await exec('git', ['init', repo]);
    await exec('git', [
      '-C',
      repo,
      '-c',
      'user.name=DW01',
      '-c',
      'user.email=dw01@example.invalid',
      '-c',
      'commit.gpgsign=false',
      '-c',
      `core.hooksPath=${path.join(base, 'no-hooks')}`,
      'commit',
      '--allow-empty',
      '-m',
      'fixture',
    ]);
    await exec('git', [
      '-C',
      repo,
      'worktree',
      'add',
      '--detach',
      worktree,
      'HEAD',
    ]);
    const target = path.join(worktree, 'packages', 'a');
    await fs.mkdir(target, { recursive: true });
    expect((await fs.lstat(path.join(worktree, '.git'))).isFile()).toBe(true);
    expect(await getTrustedWorkflowAncestors(target, trust)).toEqual([
      path.join(worktree, 'packages'),
      worktree,
    ]);
    expect(trust).toHaveBeenCalledExactlyOnceWith(
      [path.join(worktree, 'packages'), worktree],
      target,
    );
  });

  // 【補足】サブモジュールのように途中に `.git` ファイルがある場合は、外側のリポジトリではなく最も近い境界で止まる。
  it('C03: a submodule-shaped Git file is the nearest boundary', async () => {
    const nested = path.join(base, 'repo', 'module');
    const target = path.join(nested, 'src');
    await fs.mkdir(target, { recursive: true });
    await fs.mkdir(path.join(base, 'repo', '.git'));
    await fs.writeFile(
      path.join(nested, '.git'),
      'gitdir: ../.git/modules/module',
    );
    expect(await getTrustedWorkflowAncestors(target, trust)).toEqual([nested]);
  });

  // 【補足】対象自身が Git ルートなら祖先は無く、信頼判定も呼ばない。
  it('C03: a target at its own Git root does not ask for parent trust', async () => {
    await fs.mkdir(path.join(base, '.git'));
    expect(await getTrustedWorkflowAncestors(base, trust)).toEqual([]);
    expect(trust).not.toHaveBeenCalled();
  });

  // 【補足】`.git` がファイルでもディレクトリでもない（デバイスファイルなど）場合は、安全のため空を返す。
  // fs.lstat を vi.spyOn で差し替えて、その状況を人工的に作っている。
  it('C04: an unknown .git entry type fails closed', async () => {
    const target = path.join(base, 'a', 'b');
    await fs.mkdir(target, { recursive: true });
    const original = fs.lstat.bind(fs);
    vi.spyOn(fs, 'lstat').mockImplementation(((file, ...args) => {
      if (String(file) === path.join(path.dirname(target), '.git')) {
        return Promise.resolve({
          isFile: () => false,
          isDirectory: () => false,
          isSymbolicLink: () => false,
        });
      }
      return original(file, ...args);
    }) as typeof fs.lstat);
    expect(await getTrustedWorkflowAncestors(target, trust)).toEqual([]);
    expect(trust).not.toHaveBeenCalled();
  });

  // 【補足】`Array<boolean>(2)` は要素が未設定（empty）の疎配列（sparse array）。長さは合っていても boolean でない要素を
  // 含む応答は不正とみなし、すべて拒否することを確認する。
  it('C05: a sparse provider answer cannot grant unknown ancestors', async () => {
    const target = path.join(base, 'a', 'b');
    await fs.mkdir(target, { recursive: true });
    await fs.mkdir(path.join(base, '.git'));
    expect(
      await getTrustedWorkflowAncestors(target, async () => Array<boolean>(2)),
    ).toEqual([]);
  });
});
