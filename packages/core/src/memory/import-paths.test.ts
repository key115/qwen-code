/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: 取り込み（import）プロジェクトメモリの保存先を決める ./import-paths.ts の
// getImportedProjectMemoryRoot() と、それを読み取り対象に加える ./paths.ts の getProjectAutoMemoryRoots() を検証する。
// 保存先は「Git リポジトリの実体パスの SHA-256」で決まるため、テストでは実際に git コマンドで
// リポジトリと linked worktree（git worktree add で作る追加作業ツリー）を作成し、
// - 同じリポジトリの worktree 間では取り込みメモリを共有し、独立したクローンとは共有しないこと
// - .git ファイルの偽造・worktree の移動・シンボリックリンクを検出すること
// - 解決結果のキャッシュが正しく無効化され、不要な Git 探索・ファイル読み込みをしないこと
// を確認する。検索（./search-memory.ts）と削除（./forget.ts）との結合も一部確認する。
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { Storage } from '../config/storage.js';
import { getImportedProjectMemoryRoot } from './import-paths.js';
import {
  getAutoMemoryRoot,
  getProjectAutoMemoryRoots,
  clearAutoMemoryRootCache,
} from './paths.js';
import { executeSearchMemory } from './search-memory.js';
import { forgetManagedAutoMemoryEntries } from './forget.js';
// 【補足】各テストは一時ディレクトリ root 配下に main / linked / clone などを作る。
// afterEach ではスパイを元に戻し（vi.restoreAllMocks）、clearAutoMemoryRootCache() で
// リポジトリ ID のキャッシュと「警告済み」フラグをリセットして、テスト間でモジュール内状態が漏れないようにする。
let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-repository-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  clearAutoMemoryRootCache();
  await fs.rm(root, { recursive: true, force: true });
});
// 【補足】中心となる結合テスト。手順:
// 1. main リポジトリを作り空コミットし、linked worktree を追加。別に独立した clone リポジトリも作る
// 2. linked は main と同じ取り込みルート、clone は別のルートになることを確認
// 3. linked の .git ファイル（gitdir ポインタ）を別ディレクトリにコピーして偽装すると、
//    gitdir のバックリンクが一致しないため 'Invalid linked worktree' で拒否されることを確認
// 4. 通常の自動メモリ（getAutoMemoryRoot）は worktree ごとに別々であることを確認
// 5. 取り込みルートにトピックファイルを置き、linked から検索・取得でき、clone からは見えないことを確認
// 6. forget で削除するとファイルが消え、インデックス MEMORY.md からも消えることを確認
// Storage.runWithResolvedRuntimeBaseDir はランタイムディレクトリ（既定 ~/.qwen）を一時的に差し替える。
it('shares imported knowledge across linked worktrees while ordinary memory and independent clones stay isolated', async () => {
  const main = path.join(root, 'main');
  const linked = path.join(root, 'linked');
  const clone = path.join(root, 'clone');
  const runtime = path.join(root, 'runtime');
  const home = path.join(root, 'home');
  await Promise.all([main, clone, home].map((dir) => fs.mkdir(dir)));
  // 【補足】git コマンドを実行する小さなヘルパー。HOME を一時ディレクトリにし GIT_CONFIG_NOSYSTEM=1 にして、
  // 開発者のグローバル/システム Git 設定の影響を受けないようにしている。`...args` は可変長引数（Java の String... と同様）。
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      env: { PATH: process.env['PATH'], HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
      stdio: 'pipe',
    });
  git(main, 'init');
  git(
    main,
    '-c',
    'user.name=Synthetic',
    '-c',
    'user.email=synthetic@example.invalid',
    'commit',
    '--allow-empty',
    '-m',
    'fixture',
  );
  git(main, 'worktree', 'add', '-b', 'linked', linked);
  git(clone, 'init');
  await Storage.runWithResolvedRuntimeBaseDir(runtime, async () => {
    const imported = getImportedProjectMemoryRoot(main);
    expect(getImportedProjectMemoryRoot(linked)).toBe(imported);
    expect(getImportedProjectMemoryRoot(clone)).not.toBe(imported);
    const forged = path.join(root, 'forged');
    await fs.mkdir(forged);
    await fs.copyFile(path.join(linked, '.git'), path.join(forged, '.git'));
    expect(() => getImportedProjectMemoryRoot(forged)).toThrow(
      'Invalid linked worktree',
    );
    expect(getAutoMemoryRoot(linked)).not.toBe(getAutoMemoryRoot(main));
    await fs.mkdir(path.join(imported, 'imported', 'synthetic'), {
      recursive: true,
    });
    const file = path.join(imported, 'imported', 'synthetic', '0.md');
    await fs.writeFile(
      file,
      '---\nname: Bronze queue\ndescription: Aurora processing queue\ntype: project\ncategory: project_introduction\nkeywords: [aurora bronze, synthetic queue]\nusage_scenarios: [Configure Aurora processing]\n---\nAurora processing uses a bronze queue.\n',
    );
    const result = await executeSearchMemory(
      { mode: 'search', keywords: ['aurora bronze'], scopes: ['project'] },
      { projectRoot: linked, trustedProject: true },
    );
    expect(result.mode).toBe('search');
    if (result.mode !== 'search') throw new Error('Expected search results');
    expect(result.results).toHaveLength(1);
    const fetched = await executeSearchMemory(
      { mode: 'fetch', refs: [result.results[0].ref] },
      { projectRoot: linked, trustedProject: true },
    );
    expect(JSON.stringify(fetched)).toContain('bronze queue');
    expect(
      JSON.stringify(
        await executeSearchMemory(
          { mode: 'search', keywords: ['aurora bronze'], scopes: ['project'] },
          { projectRoot: clone, trustedProject: true },
        ),
      ),
    ).not.toContain('Bronze queue');
    await forgetManagedAutoMemoryEntries(linked, 'bronze queue', {
      scope: 'project',
    });
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      await fs.readFile(path.join(imported, 'MEMORY.md'), 'utf8'),
    ).not.toContain('Bronze queue');
  });
});

// 【補足】linked worktree をディレクトリごと移動した場合、Git 側の登録情報（gitdir バックリンク）が古いままになる。
// このとき低レベルな ENOENT ではなく、原因が分かる 'Invalid linked worktree registration' エラーになることを検証する。
it('reports a moved linked worktree with its own diagnostic instead of a raw ENOENT', async () => {
  const main = path.join(root, 'main');
  const linked = path.join(root, 'linked');
  const moved = path.join(root, 'moved');
  const home = path.join(root, 'home');
  await Promise.all([main, home].map((dir) => fs.mkdir(dir)));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      env: { PATH: process.env['PATH'], HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
      stdio: 'pipe',
    });
  git(main, 'init');
  git(
    main,
    '-c',
    'user.name=Synthetic',
    '-c',
    'user.email=synthetic@example.invalid',
    'commit',
    '--allow-empty',
    '-m',
    'fixture',
  );
  git(main, 'worktree', 'add', '-b', 'linked', linked);
  // Git still considers the worktree valid after the move; the recorded
  // gitdir backlink is stale, so resolution must reach the registration
  // diagnostic rather than leaking a raw ENOENT.
  //
  // 日本語
  // 移動後も Git はこの worktree を有効とみなすが、記録された gitdir バックリンクは古くなっている。
  // そのため解決処理は生の ENOENT を漏らすのではなく、登録情報に関する診断エラーに到達しなければならない。
  await fs.rename(linked, moved);
  expect(() => getImportedProjectMemoryRoot(moved)).toThrow(
    'Invalid linked worktree registration',
  );
});

// 【補足】取り込みメモリが存在する（runtime/imported-project-memory がある）のに、worktree 移動で ID 解決に失敗する場合、
// getProjectAutoMemoryRoots() は取り込みルートを結果に含めず（別リポジトリへ誘導しない）、
// 'git worktree repair' を案内する console.warn を 1 回だけ出すことを検証する（2 回目の呼び出しでは警告しない）。
// console.warn は vi.spyOn でスパイし、mockImplementation で実際の出力を抑止している。
it('warns once when imported project memory becomes unavailable to recall', async () => {
  const main = path.join(root, 'main');
  const linked = path.join(root, 'linked');
  const moved = path.join(root, 'moved');
  const home = path.join(root, 'home');
  const runtime = path.join(root, 'runtime');
  await Promise.all([main, home].map((dir) => fs.mkdir(dir)));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      env: { PATH: process.env['PATH'], HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
      stdio: 'pipe',
    });
  git(main, 'init');
  git(
    main,
    '-c',
    'user.name=Synthetic',
    '-c',
    'user.email=synthetic@example.invalid',
    'commit',
    '--allow-empty',
    '-m',
    'fixture',
  );
  git(main, 'worktree', 'add', '-b', 'linked', linked);
  await fs.rename(linked, moved);
  await fs.mkdir(path.join(runtime, 'imported-project-memory'), {
    recursive: true,
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await Storage.runWithResolvedRuntimeBaseDir(runtime, async () => {
    const roots = getProjectAutoMemoryRoots(moved, true);
    expect(
      roots.some((entry) => entry.includes('imported-project-memory')),
    ).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('git worktree repair');
    getProjectAutoMemoryRoots(moved, true);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

// 【補足】性能とキャッシュの検証。fs.existsSync をスパイし、'.git' の存在確認回数を「Git 探索の回数」として数える。
// - 取り込みメモリのディレクトリが無ければ、getProjectAutoMemoryRoots は Git 探索を一切しない
// - getImportedProjectMemoryRoot は初回だけ探索し、以降 5 回はキャッシュから同じ値を返す
// - ランタイムディレクトリを変えると結果のパスは変わるが、リポジトリ ID のキャッシュは再利用される（探索回数が増えない）
// - プロジェクトに .git ディレクトリを作る／消すとキャッシュが無効化され、結果が変わる／戻る
// - .git がシンボリックリンクなら毎回 'Symlinked' エラー（エラー結果はキャッシュされない）
it('avoids Git walks without imports and memoizes identities independently of runtime', async () => {
  const project = path.join(root, 'project');
  const runtime = path.join(root, 'runtime');
  await fs.mkdir(project);
  getAutoMemoryRoot(project);
  const probe = vi.spyOn(syncFs, 'existsSync');
  const gitCalls = () =>
    probe.mock.calls.filter(([file]) =>
      String(file).endsWith(`${path.sep}.git`),
    ).length;
  await Storage.runWithResolvedRuntimeBaseDir(runtime, async () => {
    getAutoMemoryRoot(project);
    probe.mockClear();
    for (let i = 0; i < 5; i++) getProjectAutoMemoryRoots(project, true);
    expect(gitCalls()).toBe(0);
    const initial = getImportedProjectMemoryRoot(project);
    const first = gitCalls();
    expect(first).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++)
      expect(getImportedProjectMemoryRoot(project)).toBe(initial);
    expect(gitCalls()).toBe(first);
    await Storage.runWithResolvedRuntimeBaseDir(
      path.join(root, 'other-runtime'),
      async () => {
        expect(getImportedProjectMemoryRoot(project)).not.toBe(initial);
        expect(gitCalls()).toBe(first);
      },
    );
    await fs.mkdir(path.join(project, '.git'));
    expect(getImportedProjectMemoryRoot(project)).not.toBe(initial);
    await fs.rm(path.join(project, '.git'), { recursive: true });
    expect(getImportedProjectMemoryRoot(project)).toBe(initial);
    await fs.symlink(root, path.join(project, '.git'));
    expect(() => getImportedProjectMemoryRoot(project)).toThrow('Symlinked');
    expect(() => getImportedProjectMemoryRoot(project)).toThrow('Symlinked');
  });
});

// 【補足】キャッシュ無効化の検証。シンボリックリンク alias 経由で解決した ID が、
// - 親ディレクトリに後から .git が作られた（祖先がリポジトリになった）とき、親リポジトリの ID に切り替わる
// - alias のリンク先を別ディレクトリに張り替えたとき、新しいリンク先の ID に切り替わる
// ことを確認する。実装は親ディレクトリや .git の lstat スタンプを依存として記録して変化を検出している。
it('invalidates a cached identity when an ancestor becomes a repository or the project symlink moves', async () => {
  const parent = path.join(root, 'parent');
  const project = path.join(parent, 'project');
  const other = path.join(root, 'other');
  const alias = path.join(root, 'alias');
  await fs.mkdir(project, { recursive: true });
  await fs.mkdir(other);
  await fs.symlink(project, alias, 'dir');
  const initial = getImportedProjectMemoryRoot(alias);
  await fs.mkdir(path.join(parent, '.git'));
  const repository = getImportedProjectMemoryRoot(parent);
  expect(getImportedProjectMemoryRoot(alias)).toBe(repository);
  expect(repository).not.toBe(initial);
  await fs.unlink(alias);
  await fs.symlink(other, alias, 'dir');
  expect(getImportedProjectMemoryRoot(alias)).toBe(
    getImportedProjectMemoryRoot(other),
  );
  expect(getImportedProjectMemoryRoot(alias)).not.toBe(repository);
});

// 【補足】git コマンドを使わず、linked worktree の構造（.git ポインタ → worktrees/linked/{commondir,gitdir}）を
// 手で作って検証する。
// - 変化が無ければ 5 回呼んでも readFileSync / realpathSync を一度も呼ばない（stat のスタンプ照合だけで済む）
// - .git ポインタを別の登録先に書き換えると結果が変わる
// - gitdir バックリンクが自分を指さなくなると 'Invalid linked worktree' エラー、直すと元に戻る
// - 登録ディレクトリを削除するとエラーになる
it('revalidates cached linked worktree metadata without rereading unchanged registrations', async () => {
  const project = path.join(root, 'project');
  const common = path.join(root, 'common');
  const replacement = path.join(root, 'replacement');
  const registration = path.join(common, 'worktrees', 'linked');
  const nextRegistration = path.join(replacement, 'worktrees', 'linked');
  await Promise.all(
    [project, registration, nextRegistration].map((dir) =>
      fs.mkdir(dir, { recursive: true }),
    ),
  );
  for (const dir of [registration, nextRegistration]) {
    await fs.writeFile(path.join(dir, 'commondir'), '../..');
    await fs.writeFile(path.join(dir, 'gitdir'), path.join(project, '.git'));
  }
  const pointer = path.join(project, '.git');
  await fs.writeFile(pointer, `gitdir: ${registration}`);
  const initial = getImportedProjectMemoryRoot(project);
  const read = vi.spyOn(syncFs, 'readFileSync');
  const realpath = vi.spyOn(syncFs, 'realpathSync');
  for (let i = 0; i < 5; i++) {
    expect(getImportedProjectMemoryRoot(project)).toBe(initial);
  }
  expect(read).not.toHaveBeenCalled();
  expect(realpath).not.toHaveBeenCalled();
  await fs.writeFile(pointer, `gitdir: ${nextRegistration}`);
  const changed = getImportedProjectMemoryRoot(project);
  expect(changed).not.toBe(initial);
  await fs.writeFile(
    path.join(nextRegistration, 'gitdir'),
    path.join(root, 'missing'),
  );
  expect(() => getImportedProjectMemoryRoot(project)).toThrow(
    'Invalid linked worktree',
  );
  await fs.writeFile(path.join(nextRegistration, 'gitdir'), pointer);
  expect(getImportedProjectMemoryRoot(project)).toBe(changed);
  await fs.rm(nextRegistration, { recursive: true });
  expect(() => getImportedProjectMemoryRoot(project)).toThrow();
});
