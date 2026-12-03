/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Integration tests for `createUserWorktree({ carryDirtyState })` — the
 * Codex-parity overlay that applies the source checkout's uncommitted
 * changes (tracked staged + unstaged, and untracked files) to a new
 * session worktree. Real git invocations against a temp repo, mirroring
 * gitWorktreeService.symlinks.integ.test.ts.
 *
 * 日本語
 * `createUserWorktree({ carryDirtyState })` の結合テスト。これは Codex と同等の機能で、元チェックアウトの
 * 未コミットの変更（追跡ファイルのステージ済み + 未ステージ、および未追跡ファイル）を新しいセッション worktree に
 * 重ねて適用する（オーバーレイ, overlay）。gitWorktreeService.symlinks.integ.test.ts にならい、一時リポジトリに対して
 * 実際の git を呼び出す。
 *
 * 【補足】このファイルの役割と全体像:
 * - 「持ち越し（dirty carry）」: ユーザーが作業途中のファイルをコミットせずにエージェント用 worktree を作っても、
 *   その途中の状態から作業を始められるようにする仕組み。内部では `git stash create`（作業ツリーを変更せずに
 *   stash コミットだけ作る）と `stash apply` を使い、未追跡ファイルは別途コピーする。
 * - 持ち越したパス（carriedPaths）と内容の同一性（computeCarriedIdentities）を記録しておき、後で
 *   「worktree に持ち越し分以外の作業があるか」（worktreeHasWork）を判定して、アーカイブなしで安全に
 *   掃除できるかを決める。判定を誤るとユーザーやエージェントの作業が失われるため、git の途中操作
 *   （rebase/merge/revert/bisect）、隠しインデックスビット、サブモジュール、パス名の特殊文字など境界ケースを多数検証する。
 * - 主な対象関数（すべて gitWorktreeService.ts）: createUserWorktree, worktreeHasPendingGitOperation,
 *   worktreeHasWork, computeCarriedIdentities, carriedOverlayStillHeldBySource, hasHiddenIndexBit,
 *   worktreeHasPopulatedGitlink。worktree-snapshot-service.ts の buildWorktreeSnapshotMeta も一部で使う。
 * - テスト名の (R8-4) などはレビュー指摘番号で、回帰防止の対象を示す。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  CARRIED_PATHS_MAX_BYTES,
  GitWorktreeService,
  WorktreeDirtyCarryConflictError,
  carriedOverlayStillHeldBySource,
  computeCarriedIdentities,
  hasHiddenIndexBit,
  worktreeHasPendingGitOperation,
  worktreeHasPopulatedGitlink,
  worktreeHasWork,
} from './gitWorktreeService.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';
import { buildWorktreeSnapshotMeta } from './worktree-snapshot-service.js';

// Whether the host filesystem folds final sigma (ς, U+03C2) to sigma (σ,
// U+03C3) as one path — true on macOS's default case-insensitive volumes, false
// on Linux. Gates the Sigma-alias regression so it runs only where the alias is
// real; the hard-link identity test below witnesses the same guard on every host.
// 日本語
// ホストのファイルシステムが、語末シグマ（ς, U+03C2）とシグマ（σ, U+03C3）を同じパスとして扱う（折りたたむ）か。
// macOS 既定の大文字小文字を区別しないボリュームでは true、Linux では false。シグマの別名（alias）に関する
// 回帰テストを、別名が実際に起きる環境でだけ実行するための条件に使う。下のハードリンクによる同一性テストは、
// 同じガードをどのホストでも確かめる。
// 【補足】即時実行関数（IIFE）で、モジュール読み込み時に 1 回だけ実際にファイルを作って調べる。
// ς.env を作って σ.env を stat し、同じ dev/ino（同一ファイル）なら折りたたみありと判定する。
const fsFoldsFinalSigma = (() => {
  let dir: string | undefined;
  try {
    dir = mkdtempSync(path.join(os.tmpdir(), 'qwen-sigma-probe-'));
    writeFileSync(path.join(dir, '\u03c2.env'), '');
    const a = statSync(path.join(dir, '\u03c2.env'));
    const b = statSync(path.join(dir, '\u03c3.env'));
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  } finally {
    if (dir !== undefined) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best effort: a leftover probe must not fail the test file.
        // 日本語: ベストエフォート。調査用の残りファイルがあってもテストファイル全体を失敗させてはならない。
      }
    }
  }
})();

// 【補足】git を同期実行して標準出力を返す（失敗時は例外）。
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

// 【補足】git の成否だけを返す（失敗が想定される操作の確認用）。
function gitOk(cwd: string, ...args: string[]): boolean {
  try {
    execFileSync('git', args, { cwd, encoding: 'utf8' });
    return true;
  } catch {
    return false;
  }
}

// 【補足】main ブランチに README.md と tracked.txt の 2 ファイルを 1 コミットしたリポジトリを作る。
async function initRepo(dir: string): Promise<void> {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@e.com');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  await fs.writeFile(path.join(dir, 'README.md'), 'readme-base\n');
  await fs.writeFile(path.join(dir, 'tracked.txt'), 'clean\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init', '--no-verify');
}

/** Makes the source checkout dirty in all three shapes. （元チェックアウトを 3 種類すべての形でダーティにする: 未ステージ変更・ステージ済み変更・未追跡ファイル。） */
async function makeDirty(root: string): Promise<void> {
  await fs.writeFile(path.join(root, 'README.md'), 'dirty-unstaged\n');
  await fs.writeFile(path.join(root, 'tracked.txt'), 'dirty-staged\n');
  git(root, 'add', 'tracked.txt');
  await fs.writeFile(path.join(root, 'untracked.txt'), 'dirty-untracked\n');
}

const read = (p: string) => fs.readFile(p, 'utf8');

// 【補足】createUserWorktree の carryDirtyState オプションと、それに関連する「作業があるか」判定群を検証する。
describe('GitWorktreeService.createUserWorktree() — carryDirtyState', () => {
  vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

  let repoParent: string;
  let repoRoot: string;

  beforeEach(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-dirty-'));
    repoParent = await fs.realpath(dir);
    repoRoot = path.join(repoParent, 'repo');
    await fs.mkdir(repoRoot);
    await initRepo(repoRoot);
  });

  afterEach(async () => {
    await fs.rm(repoParent, { recursive: true, force: true });
  });

  // 【補足】main を基点に worktree を作り（carryDirtyState は任意）、成功を確認して worktree 情報を返すヘルパー。
  async function create(slug: string, carryDirtyState?: boolean) {
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree(slug, 'main', {
      carryDirtyState,
    });
    expect(result.success).toBe(true);
    return result.worktree!;
  }

  // 【補足】ここから数件は worktreeHasPendingGitOperation()（git の途中操作が残っているか）の検証。
  // 途中操作中の worktree は見かけ上きれいでも作業途中なので、「作業あり」として削除・掃除から守る必要がある。
  // このテスト: revert で衝突 → 手で解決して add したが、まだ `revert --continue` していない状態を「途中」と判定する。
  it('treats a resolved but unfinished revert as pending (R8-4)', async () => {
    await fs.writeFile(path.join(repoRoot, 'README.md'), 'revert-one\n');
    git(repoRoot, 'add', 'README.md');
    git(repoRoot, 'commit', '-qm', 'revert one', '--no-verify');
    await fs.writeFile(path.join(repoRoot, 'README.md'), 'revert-two\n');
    git(repoRoot, 'add', 'README.md');
    git(repoRoot, 'commit', '-qm', 'revert two', '--no-verify');
    const worktree = await create('revert-pending');
    expect(gitOk(worktree.path, 'revert', 'HEAD~1')).toBe(false);
    await fs.writeFile(path.join(worktree.path, 'README.md'), 'resolved\n');
    git(worktree.path, 'add', 'README.md');
    expect(git(worktree.path, 'status', '--porcelain')).toContain(
      'M  README.md',
    );
    await expect(worktreeHasPendingGitOperation(worktree.path)).resolves.toBe(
      true,
    );
    await expect(worktreeHasWork(worktree.path)).resolves.toBe(true);
  });

  // 【補足】`rebase -i --autostash` で break（一時停止）を挿入すると、作業ツリーの変更は rebase の内部ディレクトリ
  // （rebase-merge/autostash）に退避され、status も stash list も空になる。この「見えない退避」も作業として扱い、
  // スナップショット作成（buildWorktreeSnapshotMeta）は途中操作ありとして拒否することを確認する。
  // GIT_SEQUENCE_EDITOR に Node スクリプトを指定し、対話エディタの代わりに TODO リストを 'break' に書き換えている。
  // 最後に rebase --abort すると退避していた変更が戻ることも確認する。
  it('treats a rebase break with only private autostash state as work (R8-6)', async () => {
    await fs.writeFile(path.join(repoRoot, 'README.md'), 'rebase-second\n');
    git(repoRoot, 'add', 'README.md');
    git(repoRoot, 'commit', '-qm', 'rebase second', '--no-verify');
    const worktree = await create('rebase-break');
    const baseCommit = git(worktree.path, 'rev-parse', 'HEAD');
    await fs.writeFile(
      path.join(worktree.path, 'README.md'),
      'autostashed-private\n',
    );
    const editor = path.join(repoParent, 'insert-break.cjs');
    await fs.writeFile(
      editor,
      "require('node:fs').writeFileSync(process.argv[2], 'break\\n');\n",
    );
    execFileSync('git', ['rebase', '-i', '--autostash', 'HEAD~1'], {
      cwd: worktree.path,
      env: {
        ...process.env,
        GIT_SEQUENCE_EDITOR: `"${process.execPath}" "${editor}"`,
      },
      stdio: 'pipe',
    });
    expect(git(worktree.path, 'status', '--porcelain')).toBe('');
    expect(git(worktree.path, 'stash', 'list')).toBe('');
    const gitDir = git(worktree.path, 'rev-parse', '--git-dir');
    expect(
      existsSync(
        path.resolve(worktree.path, gitDir, 'rebase-merge', 'autostash'),
      ),
    ).toBe(true);
    await expect(worktreeHasPendingGitOperation(worktree.path)).resolves.toBe(
      true,
    );
    await expect(worktreeHasWork(worktree.path)).resolves.toBe(true);
    await expect(
      buildWorktreeSnapshotMeta(worktree.path, {
        sessionId: 'session-rebase-break',
        slug: 'rebase-break',
        baseCommit,
      }),
    ).rejects.toThrow(/in-progress git operation/);
    git(worktree.path, 'rebase', '--abort');
    expect(await read(path.join(worktree.path, 'README.md'))).toBe(
      'autostashed-private\n',
    );
  });

  // 【補足】`git bisect start` 中は途中操作あり、`bisect reset` 後はなしと判定されることを確認する。
  it('treats a paused bisect as pending until it is reset (R8-6)', async () => {
    const worktree = await create('bisect-pending');
    git(worktree.path, 'bisect', 'start');
    await expect(worktreeHasPendingGitOperation(worktree.path)).resolves.toBe(
      true,
    );
    await expect(worktreeHasWork(worktree.path)).resolves.toBe(true);
    git(worktree.path, 'bisect', 'reset');
    await expect(worktreeHasPendingGitOperation(worktree.path)).resolves.toBe(
      false,
    );
  });

  // 【補足】gitdir 内の MERGE_AUTOSTASH / CHERRY_PICK_HEAD ファイルの有無だけで途中操作を検出することを確認する。
  it.each(['MERGE_AUTOSTASH', 'CHERRY_PICK_HEAD'])(
    'detects the %s pending-operation marker',
    async (marker) => {
      const worktree = await create(`pending-${marker.toLowerCase()}`);
      const gitDir = git(worktree.path, 'rev-parse', '--git-dir');
      const state = path.resolve(worktree.path, gitDir, marker);
      await fs.writeFile(state, 'pending-state\n');
      await expect(worktreeHasPendingGitOperation(worktree.path)).resolves.toBe(
        true,
      );
      await fs.rm(state);
      await expect(worktreeHasPendingGitOperation(worktree.path)).resolves.toBe(
        false,
      );
    },
  );

  // 【補足】REBASE_HEAD ファイルだけでは途中とみなさず、rebase-merge ディレクトリ（一時停止中の状態）と
  // 組み合わさったときだけ途中と判定する。REBASE_HEAD は `rebase --quit` 後にも残ることがあるため（次のテスト参照）。
  it('requires a pause directory with a REBASE_HEAD marker', async () => {
    const worktree = await create('pending-rebase-marker');
    const gitDir = git(worktree.path, 'rev-parse', '--git-dir');
    const marker = path.resolve(worktree.path, gitDir, 'REBASE_HEAD');
    const pause = path.resolve(worktree.path, gitDir, 'rebase-merge');
    await fs.writeFile(marker, 'pending-state\n');
    await expect(worktreeHasPendingGitOperation(worktree.path)).resolves.toBe(
      false,
    );
    await fs.mkdir(pause);
    await expect(worktreeHasPendingGitOperation(worktree.path)).resolves.toBe(
      true,
    );
    await fs.rm(pause, { recursive: true });
    await expect(worktreeHasPendingGitOperation(worktree.path)).resolves.toBe(
      false,
    );
  });

  // 【補足】rebase の衝突後に `rebase --quit`（状態を捨てて抜ける）して作業ツリーを戻すと、REBASE_HEAD は残るが
  // 一時停止用ディレクトリは無い。この状態は途中操作なし・作業なし・ダーティ 0 件と判定されることを確認する
  // （REBASE_HEAD の残骸だけで「作業あり」と誤判定すると、きれいな worktree をいつまでも掃除できない）。
  it('accepts a clean checkout after git rebase --quit', async () => {
    await fs.writeFile(path.join(repoRoot, 'README.md'), 'parent\n');
    git(repoRoot, 'add', 'README.md');
    git(repoRoot, 'commit', '-qm', 'parent', '--no-verify');
    const worktree = await create('rebase-quit');
    await fs.writeFile(path.join(worktree.path, 'README.md'), 'feature\n');
    git(worktree.path, 'add', 'README.md');
    git(worktree.path, 'commit', '-qm', 'feature', '--no-verify');
    await fs.writeFile(path.join(repoRoot, 'README.md'), 'upstream\n');
    git(repoRoot, 'add', 'README.md');
    git(repoRoot, 'commit', '-qm', 'upstream', '--no-verify');

    expect(gitOk(worktree.path, 'rebase', 'main')).toBe(false);
    expect(git(worktree.path, 'rebase', '--quit')).toBe('');
    git(
      worktree.path,
      'restore',
      '--source=HEAD',
      '--staged',
      '--worktree',
      '.',
    );
    git(worktree.path, 'clean', '-fd');
    expect(git(worktree.path, 'status', '--porcelain')).toBe('');
    const gitDir = git(worktree.path, 'rev-parse', '--git-dir');
    expect(existsSync(path.resolve(worktree.path, gitDir, 'REBASE_HEAD'))).toBe(
      true,
    );
    for (const pause of ['rebase-merge', 'rebase-apply', 'sequencer']) {
      expect(existsSync(path.resolve(worktree.path, gitDir, pause))).toBe(
        false,
      );
    }
    await expect(worktreeHasPendingGitOperation(worktree.path)).resolves.toBe(
      false,
    );
    await expect(worktreeHasWork(worktree.path)).resolves.toBe(false);
    await expect(
      buildWorktreeSnapshotMeta(worktree.path, {
        sessionId: 'rebase-quit',
        slug: 'rebase-quit',
        baseCommit: git(worktree.path, 'rev-parse', 'HEAD'),
      }),
    ).resolves.toMatchObject({
      dirty: { tracked: 0, untracked: 0, deleted: [] },
    });
  });

  // 【補足】rebase-apply（am/旧 rebase）と sequencer（cherry-pick/revert の連続実行）ディレクトリも途中操作として検出する。
  it.each(['rebase-apply', 'sequencer'])(
    'detects the %s paused-operation directory',
    async (pauseDir) => {
      const worktree = await create(`pending-${pauseDir}`);
      const gitDir = git(worktree.path, 'rev-parse', '--git-dir');
      const state = path.resolve(worktree.path, gitDir, pauseDir);
      await expect(worktreeHasPendingGitOperation(worktree.path)).resolves.toBe(
        false,
      );
      await fs.mkdir(state);
      await expect(worktreeHasPendingGitOperation(worktree.path)).resolves.toBe(
        true,
      );
      await fs.rm(state, { recursive: true });
      await expect(worktreeHasPendingGitOperation(worktree.path)).resolves.toBe(
        false,
      );
    },
  );

  // 【補足】computeCarriedIdentities() が 200 件を超えるパス（内部で 200 件ずつのバッチに分割）と、
  // 引用符・改行・前後空白・`--stdin` のようにコマンド引数と紛らわしい名前を正しく扱うことを確認する。
  // Windows ではそれらの特殊文字をファイル名に使えないので省く。
  it('hashes more than 200 paths including special-character names', async () => {
    const worktree = await create('identity-batches');
    const names =
      process.platform === 'win32'
        ? []
        : ['quote"name.txt', 'nl\nname.txt', ' pad.txt '];
    names.push('--stdin');
    for (let i = names.length; i < 205; i++) {
      names.push(`bulk-${String(i).padStart(3, '0')}.txt`);
    }
    for (const name of names) {
      await fs.writeFile(path.join(worktree.path, name), `content:${name}\n`);
    }
    const entries = await computeCarriedIdentities(worktree.path, names);
    expect(entries).toHaveLength(names.length);
    expect(new Set(entries.map((entry) => entry.path))).toEqual(new Set(names));
    for (const entry of entries) {
      // Compare the mapping, not just the hash shape: swapping two paths'
      // identities must fail. Compute expectations with real git hashing.
      // 日本語
      // ハッシュの形式だけでなく対応関係を比較する: 2 つのパスの同一性が入れ替わっていたら失敗しなければならない。
      // 期待値は実際の git のハッシュ計算（hash-object --stdin）で求める。
      const expected = execFileSync(
        'git',
        ['hash-object', '--no-filters', '--stdin'],
        {
          cwd: worktree.path,
          encoding: 'utf8',
          input: `content:${entry.path}\n`,
        },
      ).trim();
      expect(entry.hash).toBe(expected);
      expect(entry.executable).toBe(false);
    }
  });

  // 【補足】基本動作: 未ステージ・ステージ済み・未追跡の 3 種類の変更がすべて worktree に反映される。
  it('carries unstaged, staged, and untracked changes into the worktree', async () => {
    await makeDirty(repoRoot);
    const worktree = await create('carried', true);

    expect(await read(path.join(worktree.path, 'README.md'))).toBe(
      'dirty-unstaged\n',
    );
    expect(await read(path.join(worktree.path, 'tracked.txt'))).toBe(
      'dirty-staged\n',
    );
    expect(await read(path.join(worktree.path, 'untracked.txt'))).toBe(
      'dirty-untracked\n',
    );
  });

  // 【補足】持ち越しは「読み取りのみ」で、元チェックアウトの status・stash 一覧・ファイル内容を一切変えないことを確認する。
  // `stash push` を使うと元の作業ツリーが一時的に巻き戻るが、`stash create` ならその心配がない。
  it('leaves the source checkout and index untouched', async () => {
    await makeDirty(repoRoot);
    // Provisioning ignores the worktrees directory through info/exclude,
    // so it must add no status entry of its own — not even a daemon
    // bookkeeping file. Compare the raw status, unfiltered.
    // 日本語
    // 準備処理は worktrees ディレクトリを info/exclude で無視させるので、自分の status エントリを一切追加してはならない —
    // デーモンの管理用ファイルさえも。フィルタなしの生の status で比較する。
    const statusOf = () => git(repoRoot, 'status', '--porcelain');
    const statusBefore = statusOf();
    const stashBefore = git(repoRoot, 'stash', 'list');

    const worktree = await create('source-intact', true);

    expect(statusOf()).toBe(statusBefore);
    expect(git(repoRoot, 'stash', 'list')).toBe(stashBefore);
    expect(await read(path.join(repoRoot, 'README.md'))).toBe(
      'dirty-unstaged\n',
    );
    await expect(
      fs.lstat(path.join(repoRoot, '.qwen', '.gitignore')),
    ).rejects.toThrow();
    expect(git(repoRoot, 'check-ignore', '-q', worktree.path)).toBe('');
  });

  // 【補足】非 ASCII 名（中文.txt）の未追跡ファイルも持ち越せる（git の出力で引用符付きエスケープされても扱える）。
  it('carries untracked files with non-ASCII names', async () => {
    const names = ['中文.txt'];
    for (const name of names) {
      await fs.writeFile(path.join(repoRoot, name), `content:${name}\n`);
    }
    const worktree = await create('special-names', true);
    for (const name of names) {
      expect(await read(path.join(worktree.path, name))).toBe(
        `content:${name}\n`,
      );
    }
  });

  // Quotes, newlines, and trailing spaces are not representable in a Win32
  // path component; fs.writeFile would throw before the carry is exercised.
  // 日本語
  // 引用符・改行・末尾空白は Win32 のパス要素では表現できず、持ち越しを試す前に fs.writeFile が例外を投げてしまう。
  it.skipIf(process.platform === 'win32')(
    'carries untracked files with quoted, newline, and padded names',
    async () => {
      const names = ['quote"name.txt', 'nl\nname.txt', ' pad.txt '];
      for (const name of names) {
        await fs.writeFile(path.join(repoRoot, name), `content:${name}\n`);
      }
      const worktree = await create('special-names-win', true);
      for (const name of names) {
        expect(await read(path.join(worktree.path, name))).toBe(
          `content:${name}\n`,
        );
      }
    },
  );

  // 【補足】持ち越しのためにベースライン用のコミットを作らず、worktree の HEAD は元の HEAD と同じまま。
  it('keeps the worktree HEAD at the base commit (no baseline commit)', async () => {
    await makeDirty(repoRoot);
    const sourceHead = git(repoRoot, 'rev-parse', 'HEAD');
    const worktree = await create('no-baseline', true);
    expect(git(worktree.path, 'rev-parse', 'HEAD')).toBe(sourceHead);
  });

  // 【補足】dirtyStateSource オプションで、worktree の配置元（repoRoot）とは別のチェックアウトからダーティ状態を取れる。
  // 例: 管理下の worktree からさらに子 worktree を作るとき、親 worktree の状態を引き継ぐ。
  it('captures dirty state from dirtyStateSource, not the placement root', async () => {
    const service = new GitWorktreeService(repoRoot);
    // A source checkout (managed worktree) with its own commit and
    // untracked file; the main checkout has a different untracked file.
    // 日本語
    // 自前のコミットと未追跡ファイルを持つ元チェックアウト（管理下 worktree）。メインのチェックアウトには別の未追跡ファイルがある。
    const source = await service.createUserWorktree('source', 'main', {
      detached: true,
    });
    expect(source.success).toBe(true);
    const sourcePath = source.worktree!.path;
    await fs.writeFile(path.join(sourcePath, 'src.txt'), 'source-work\n');
    git(sourcePath, 'add', 'src.txt');
    git(sourcePath, 'commit', '-qm', 'source work', '--no-verify');
    const sourceHead = git(sourcePath, 'rev-parse', 'HEAD');
    await fs.writeFile(path.join(sourcePath, 'src-untracked.txt'), 'src\n');
    await fs.writeFile(path.join(repoRoot, 'main-untracked.txt'), 'main\n');

    const child = await service.createUserWorktree('child', sourceHead, {
      detached: true,
      carryDirtyState: true,
      dirtyStateSource: sourcePath,
    });
    expect(child.success).toBe(true);
    const childPath = child.worktree!.path;
    expect(git(childPath, 'rev-parse', 'HEAD')).toBe(sourceHead);
    expect(await read(path.join(childPath, 'src-untracked.txt'))).toBe('src\n');
    await expect(
      read(path.join(childPath, 'main-untracked.txt')),
    ).rejects.toThrow();
  });

  // 【補足】info/exclude に書くルールで、gitignore のメタ文字（[ ] * ? など）をエスケープすることを確認する。
  it('escapes gitignore metacharacters in the exclude rule', async () => {
    // A route-style directory with a glob metacharacter: the raw path
    // would become a character class matching nothing.
    // 日本語
    // glob のメタ文字を含むルーティング風ディレクトリ（Next.js の app/[id] など）: 生のパスのままだと
    // 何にも一致しない文字クラスになってしまう。
    const sub = path.join(repoRoot, 'app', '[id]');
    await fs.mkdir(sub, { recursive: true });
    await fs.writeFile(path.join(sub, 'README.md'), 'sub\n');
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-qm', 'route dir', '--no-verify');
    const service = new GitWorktreeService(sub);
    const created = await service.createUserWorktree('meta', 'main', {
      detached: true,
    });
    expect(created.success).toBe(true);
    // The worktrees directory must actually be ignored from the sub root.
    // 日本語: worktrees ディレクトリは、サブディレクトリのルートから見て実際に無視されていなければならない。
    const probe = path.join(sub, '.qwen', 'worktrees', 'probe');
    const rc = gitOk(sub, 'check-ignore', '-q', '--', probe);
    expect(rc).toBe(true);
  });

  // 【補足】旧方式の .qwen/.gitignore がリポジトリで追跡されている場合は、新方式へ移行（削除）せずに残す。
  it('keeps a tracked legacy .qwen/.gitignore instead of migrating it', async () => {
    // A committed bookkeeping file is the user's content: unlinking it
    // would turn a clean checkout dirty.
    // 日本語
    // コミット済みの管理用ファイルはユーザーのコンテンツ: unlink すると、きれいなチェックアウトがダーティになってしまう。
    await fs.mkdir(path.join(repoRoot, '.qwen'), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, '.qwen', '.gitignore'),
      '# Auto-generated by qwen-code.\nworktrees/\n',
    );
    git(repoRoot, 'add', '.qwen/.gitignore');
    git(repoRoot, 'commit', '-qm', 'tracked bookkeeping', '--no-verify');
    const worktree = await create('tracked-legacy', true);
    expect(worktree.path).toBeTruthy();
    expect(await read(path.join(repoRoot, '.qwen', '.gitignore'))).toBe(
      '# Auto-generated by qwen-code.\nworktrees/\n',
    );
    expect(git(repoRoot, 'status', '--porcelain')).toBe('');
  });

  // 【補足】ここからは「準備済み worktree のロールバック」（removePreparedUserWorktree）と持ち越しの組み合わせ。
  // 第 6 引数 carriedPaths（持ち越したパス一覧）だけは「変更あり」判定から免除される。元チェックアウトが
  // 同じ内容を保持しているので、消しても失われないため。
  it('removePreparedUserWorktree removes a carried-overlay worktree at base', async () => {
    await makeDirty(repoRoot);
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree('prepared', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(created.success).toBe(true);
    // The carried overlay keeps the tree dirty; the rollback must still
    // succeed because HEAD is at base and the source holds the originals.
    // 日本語
    // 持ち越したオーバーレイで作業ツリーはダーティのままだが、HEAD は基点にあり元チェックアウトがオリジナルを
    // 保持しているので、ロールバックは成功しなければならない。
    const removed = await service.removePreparedUserWorktree(
      'prepared',
      null,
      base,
      undefined,
      true,
      created.carriedPaths,
    );
    expect(removed.success).toBe(true);
    await expect(fs.lstat(created.worktree!.path)).rejects.toThrow();
  });

  it('prepared rollback removes a sparse-repo worktree (R4-3)', async () => {
    // A sparse repo stamps skip-worktree on out-of-cone paths; the prepared
    // gate's sparse carve-out must allow them so the rollback is not stranded.
    // 日本語
    // sparse（部分チェックアウト）のリポジトリは、cone 外のパスに skip-worktree ビットを立てる。準備済みゲートの
    // sparse 用の例外がそれらを許可しないと、ロールバックが立ち往生する。
    await fs.mkdir(path.join(repoRoot, 'cone'));
    await fs.mkdir(path.join(repoRoot, 'other'));
    await fs.writeFile(path.join(repoRoot, 'cone', 'a.txt'), 'a\n');
    await fs.writeFile(path.join(repoRoot, 'other', 'b.txt'), 'b\n');
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-qm', 'sparse', '--no-verify');
    git(repoRoot, 'sparse-checkout', 'init', '--cone');
    git(repoRoot, 'sparse-checkout', 'set', 'cone');
    await makeDirty(repoRoot);
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree(
      'prepared-sparse',
      'main',
      {
        detached: true,
        carryDirtyState: true,
      },
    );
    expect(created.success).toBe(true);
    const wt = created.worktree!.path;
    expect(git(wt, 'ls-files', '-v')).toContain('S other/b.txt');
    const removed = await service.removePreparedUserWorktree(
      'prepared-sparse',
      null,
      base,
      undefined,
      true,
      created.carriedPaths,
    );
    expect(removed.success).toBe(true);
    await expect(fs.lstat(wt)).rejects.toThrow();
  });

  // 【補足】逆に、sparse の cone 外パスでも実体化（materialize）されて内容が編集されたファイルは、
  // skip-worktree のせいで status に出ないが、ユーザーデータなので削除を拒否して保持する。
  it('prepared rollback preserves an edited materialized sparse path (R11-2)', async () => {
    await fs.mkdir(path.join(repoRoot, 'cone'));
    await fs.mkdir(path.join(repoRoot, 'other'));
    await fs.writeFile(path.join(repoRoot, 'cone', 'a.txt'), 'a\n');
    await fs.writeFile(path.join(repoRoot, 'other', 'b.txt'), 'b\n');
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-qm', 'materialized prepared sparse path');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree(
      'prepared-materialized-sparse',
      'main',
      { detached: true, carryDirtyState: true },
    );
    expect(created.success).toBe(true);
    const wt = created.worktree!.path;
    git(wt, 'sparse-checkout', 'init', '--cone');
    git(wt, 'sparse-checkout', 'set', 'cone');
    git(wt, 'config', 'sparse.expectFilesOutsideOfPatterns', 'true');
    const victim = path.join(wt, 'other', 'b.txt');
    await fs.mkdir(path.dirname(victim), { recursive: true });
    await fs.writeFile(victim, 'unattached-session-only\n');
    expect(git(wt, 'ls-files', '-v', '--', 'other/b.txt')).toMatch(/^S /);
    expect(git(wt, 'status', '--porcelain', '--', 'other/b.txt')).toBe('');
    const removed = await service.removePreparedUserWorktree(
      'prepared-materialized-sparse',
      null,
      base,
      undefined,
      true,
      created.carriedPaths,
    );
    expect(removed.success).toBe(false);
    expect(removed.error).toBe('Worktree contains changes');
    expect(await read(victim)).toBe('unattached-session-only\n');
  });

  // 【補足】持ち越し分と一緒に、持ち越していないファイル（intruder.txt）があれば拒否する。
  it('prepared rollback still refuses a non-carried file alongside the overlay', async () => {
    await makeDirty(repoRoot);
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree('prepared-extra', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(created.success).toBe(true);
    // A file that is NOT part of the carried overlay must still refuse.
    // 日本語: 持ち越したオーバーレイに含まれないファイルがあれば、依然として拒否しなければならない。
    await fs.writeFile(
      path.join(created.worktree!.path, 'intruder.txt'),
      'not carried\n',
    );
    const removed = await service.removePreparedUserWorktree(
      'prepared-extra',
      null,
      base,
      undefined,
      true,
      created.carriedPaths,
    );
    expect(removed.success).toBe(false);
    expect(removed.error).toBe('Worktree contains changes');
  });

  // core.quotepath C-quotes these names in line-based status output; the
  // exemption compares raw carried paths, so a quoted form would strand
  // the worktree and its journal forever.
  // 日本語
  // core.quotepath は、行ベースの status 出力でこうした名前を C 言語風に引用（エスケープ）する。免除判定は生の
  // 持ち越しパスと比較するので、引用された形のままだと worktree とそのジャーナルが永遠に取り残される。
  // 【補足】rollbackWithNames は、指定名の未追跡ファイル + ステージ済みリネームを含むダーティ状態から準備済み worktree を
  // 作り、ロールバックが成功することを確認する共通ヘルパー。
  const rollbackWithNames = async (slug: string, names: string[]) => {
    await makeDirty(repoRoot);
    for (const name of names) {
      await fs.writeFile(path.join(repoRoot, name), `content:${name}\n`);
    }
    // A source-side staged rename lands as delete + untracked after the
    // stash apply (no --index); both names must be exempt.
    // 日本語
    // 元側でステージ済みのリネームは、stash apply（--index なし）の後には「削除 + 未追跡」として現れる。両方の名前を免除しなければならない。
    git(repoRoot, 'mv', 'tracked.txt', 'renamed.txt');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree(slug, 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(created.success).toBe(true);
    const removed = await service.removePreparedUserWorktree(
      slug,
      null,
      base,
      undefined,
      true,
      created.carriedPaths,
    );
    expect(removed.success).toBe(true);
    await expect(fs.lstat(created.worktree!.path)).rejects.toThrow();
  };

  it('prepared rollback removes a carried overlay with special-character names', async () => {
    await rollbackWithNames('prepared-special', ['中文.txt']);
  });

  // Quotes, newlines, and trailing spaces are not representable in a Win32
  // path component; fs.writeFile would throw before the carry is exercised.
  // 日本語
  // 引用符・改行・末尾空白は Win32 のパス要素では表現できず、持ち越しを試す前に fs.writeFile が例外を投げてしまう。
  it.skipIf(process.platform === 'win32')(
    'prepared rollback removes a carried overlay with quoted/newline/padded names',
    async () => {
      await rollbackWithNames('prepared-special-win', [
        'quote"name.txt',
        'nl\nname.txt',
        ' pad.txt ',
      ]);
    },
  );

  it('prepared rollback removes a carried overlay with an untracked directory', async () => {
    // The carry records file-level paths; a directory-collapsing listing
    // ("Would remove dir/") would never match the exemption set.
    // 日本語
    // 持ち越しはファイル単位のパスを記録する。ディレクトリにまとめる一覧（"Would remove dir/"）だと免除集合と一致することはない。
    await makeDirty(repoRoot);
    await fs.mkdir(path.join(repoRoot, 'dir', 'sub'), { recursive: true });
    await fs.writeFile(path.join(repoRoot, 'dir', 'a.txt'), 'a\n');
    await fs.writeFile(path.join(repoRoot, 'dir', 'sub', 'b.txt'), 'b\n');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree('prepared-dir', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(created.success).toBe(true);
    const removed = await service.removePreparedUserWorktree(
      'prepared-dir',
      null,
      base,
      undefined,
      true,
      created.carriedPaths,
    );
    expect(removed.success).toBe(true);
    await expect(fs.lstat(created.worktree!.path)).rejects.toThrow();
  });

  // 【補足】準備済み（未アタッチ）worktree 内でインデックスが操作された（git mv）ら、誰かが触った証拠なので拒否する。
  it('prepared rollback refuses index surgery inside the worktree', async () => {
    await makeDirty(repoRoot);
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree('prepared-mv', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(created.success).toBe(true);
    // The carry never stages anything; a rename record means the index
    // was touched inside this never-attached worktree.
    // 日本語
    // 持ち越しは何もステージしない。リネームの記録があるということは、一度もアタッチされていないこの worktree 内で
    // インデックスが触られたということ。
    git(created.worktree!.path, 'mv', 'README.md', 'moved.md');
    const removed = await service.removePreparedUserWorktree(
      'prepared-mv',
      null,
      base,
      undefined,
      true,
      created.carriedPaths,
    );
    expect(removed.success).toBe(false);
    expect(removed.error).toBe('Worktree contains changes');
  });

  // 【補足】carryDirtyState を指定しなければ、worktree はコミット済みの内容だけを持つ（既定は持ち越しなし）。
  it('without the option the worktree holds only committed state', async () => {
    await makeDirty(repoRoot);
    const worktree = await create('opt-out');

    expect(await read(path.join(worktree.path, 'README.md'))).toBe(
      'readme-base\n',
    );
    expect(await read(path.join(worktree.path, 'tracked.txt'))).toBe('clean\n');
    await expect(
      read(path.join(worktree.path, 'untracked.txt')),
    ).rejects.toThrow();
  });

  // 【補足】サブディレクトリを起点にサービスを作っても、未追跡ファイルはリポジトリ相対の位置（sub/u.txt）に置かれる。
  it('places untracked files at the repository offset when rooted at a subdirectory', async () => {
    const sub = path.join(repoRoot, 'sub');
    await fs.mkdir(sub);
    await fs.writeFile(path.join(sub, 't.txt'), 'clean\n');
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-q', '-m', 'sub', '--no-verify');
    await fs.writeFile(path.join(sub, 't.txt'), 'dirty-staged\n');
    git(repoRoot, 'add', 'sub/t.txt');
    await fs.writeFile(path.join(sub, 'u.txt'), 'dirty-untracked\n');

    const service = new GitWorktreeService(sub);
    const result = await service.createUserWorktree('subdir', 'main', {
      carryDirtyState: true,
    });
    expect(result.success).toBe(true);
    const wtPath = result.worktree!.path;
    expect(await read(path.join(wtPath, 'sub', 't.txt'))).toBe(
      'dirty-staged\n',
    );
    expect(await read(path.join(wtPath, 'sub', 'u.txt'))).toBe(
      'dirty-untracked\n',
    );
  });

  // 【補足】コピーできない未追跡エントリ（リンク切れのシンボリックリンク）があっても作成全体は失敗させず（fail-open）、
  // 残りの持ち越しは適用することを確認する。
  it('fails open when an untracked file cannot be copied', async () => {
    await makeDirty(repoRoot);
    // A dangling symlink is listed by ls-files --others; creation must
    // still succeed with the remaining overlay applied.
    // 日本語
    // リンク切れのシンボリックリンクは ls-files --others に列挙される。それでも作成は成功し、残りのオーバーレイは適用されなければならない。
    await fs.symlink(
      path.join(repoRoot, 'missing-target'),
      path.join(repoRoot, 'broken-link'),
    );

    const worktree = await create('fail-open', true);

    expect(await read(path.join(worktree.path, 'README.md'))).toBe(
      'dirty-unstaged\n',
    );
    expect(await read(path.join(worktree.path, 'untracked.txt'))).toBe(
      'dirty-untracked\n',
    );
  });

  it('prepared rollback removes a carried overlay with a content-preserving rename', async () => {
    // No prior edit: git detects the rename, and the capture must still
    // name BOTH sides (--no-renames) — the applied overlay presents
    // `A moved.md` plus ` D README.md`, and a destination-only list would
    // leave the deletion side unexempt and refuse the rollback forever.
    // 日本語
    // 事前の編集なし: git はリネームを検出するが、取得処理は両側の名前を記録しなければならない（--no-renames）—
    // 適用後のオーバーレイは `A moved.md` と ` D README.md` として現れ、移動先だけの一覧だと削除側が
    // 免除されず、ロールバックを永遠に拒否してしまう。
    git(repoRoot, 'mv', 'README.md', 'moved.md');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree(
      'prepared-rename',
      'main',
      {
        detached: true,
        carryDirtyState: true,
      },
    );
    expect(created.success).toBe(true);
    expect(created.carriedPaths).toContain('README.md');
    expect(created.carriedPaths).toContain('moved.md');
    const removed = await service.removePreparedUserWorktree(
      'prepared-rename',
      null,
      base,
      undefined,
      true,
      created.carriedPaths,
    );
    expect(removed.success).toBe(true);
    await expect(fs.lstat(created.worktree!.path)).rejects.toThrow();
  });

  // 【補足】未追跡のシンボリックリンクは、リンク先の内容をコピーした通常ファイルにせず、リンクのまま持ち越す。
  it('carries untracked symlinks as links, not materialized files', async () => {
    await fs.writeFile(path.join(repoRoot, 'real.txt'), 'target-content\n');
    await fs.symlink('real.txt', path.join(repoRoot, 'link.txt'));
    await fs.mkdir(path.join(repoRoot, 'some-dir'));
    await fs.writeFile(path.join(repoRoot, 'some-dir', 'inner.txt'), 'inner\n');
    await fs.symlink('some-dir', path.join(repoRoot, 'dir-link'));
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree('symlinks', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(created.success).toBe(true);
    const wt = created.worktree!.path;
    // copyFile would dereference link.txt into a regular file holding the
    // target's bytes (committable out-of-repo content) and drop dir-link
    // with EISDIR.
    // 日本語
    // copyFile を使うと link.txt を辿ってリンク先のバイト列を持つ通常ファイルにしてしまい（リポジトリ外の内容を
    // コミットできてしまう）、dir-link は EISDIR で落ちる。
    expect((await fs.lstat(path.join(wt, 'link.txt'))).isSymbolicLink()).toBe(
      true,
    );
    expect(await fs.readlink(path.join(wt, 'link.txt'))).toBe('real.txt');
    expect((await fs.lstat(path.join(wt, 'dir-link'))).isSymbolicLink()).toBe(
      true,
    );
    const removed = await service.removePreparedUserWorktree(
      'symlinks',
      null,
      base,
      undefined,
      true,
      created.carriedPaths,
    );
    expect(removed.success).toBe(true);
  });

  it('skips an overlay too large to record in the preparation journal', async () => {
    // The journal reader refuses records above 64 KiB; an unbounded
    // carriedPaths list would make every later phase transition throw and
    // strand the worktree. Above the bound the carry is skipped entirely
    // (fail-open to committed state), keeping the worktree rollbackable.
    // 日本語
    // ジャーナルの読み取り側は 64 KiB を超えるレコードを拒否する。carriedPaths の一覧が無制限だと、以降のすべての
    // フェーズ遷移が例外を投げて worktree が取り残される。上限を超えたら持ち越しを丸ごとスキップし
    // （fail-open でコミット済み状態にする）、worktree をロールバック可能に保つ。
    // 【補足】約 80 文字 × 500 件 ≒ 40KB の未追跡ファイル名を作り、CARRIED_PATHS_MAX_BYTES（32KiB）を超えさせている。
    const prefix = 'long-';
    const filler = 'x'.repeat(60);
    for (let i = 0; i < 500; i++) {
      const name = `${prefix}${String(i).padStart(4, '0')}-${filler}.txt`;
      await fs.writeFile(path.join(repoRoot, name), 'bulk\n');
    }
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree('bulk', 'main', {
      detached: true,
      carryDirtyState: true,
      maxCarriedPathsBytes: CARRIED_PATHS_MAX_BYTES,
    });
    expect(created.success).toBe(true);
    expect(created.carriedPaths).toBeUndefined();
    await expect(
      fs.lstat(
        path.join(created.worktree!.path, `${prefix}0000-${filler}.txt`),
      ),
    ).rejects.toThrow();
    const removed = await service.removePreparedUserWorktree(
      'bulk',
      null,
      base,
      undefined,
      true,
      created.carriedPaths,
    );
    expect(removed.success).toBe(true);
  });

  it('measures the carry bound in UTF-8 bytes, not characters', async () => {
    // 3000 names of 2 CJK chars + 4 digits: ~27K characters (under the
    // 32KiB bound) but ~39K UTF-8 bytes (over it). A character-count
    // bound would carry an overlay the journal reader must refuse.
    // 日本語
    // 漢字 2 文字 + 数字 4 桁の名前を 3000 個: 文字数では約 27K（32KiB の上限未満）だが、UTF-8 のバイト数では約 39K（上限超え）。
    // 文字数で上限を測ると、ジャーナルの読み取り側が拒否せざるを得ないオーバーレイを持ち越してしまう。
    for (let i = 0; i < 3000; i++) {
      await fs.writeFile(
        path.join(repoRoot, `中中${String(i).padStart(4, '0')}`),
        'x\n',
      );
    }
    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree('bulk-cjk', 'main', {
      detached: true,
      carryDirtyState: true,
      maxCarriedPathsBytes: CARRIED_PATHS_MAX_BYTES,
    });
    expect(created.success).toBe(true);
    expect(created.carriedPaths).toBeUndefined();
  });

  // 【補足】migrateLegacyWorktreeGitignore(): 旧方式（.qwen/.gitignore で worktrees/ を無視）から新方式
  // （.git/info/exclude）へ移行する。順序が重要で、新しいルールを先に書いてから旧ファイルを消す。
  // 逆順だと、間の瞬間に worktrees ディレクトリが git status に現れてしまう。
  it('migration establishes the exclude rule before removing the legacy file', async () => {
    const worktree = await create('legacy-upgrade', true);
    // Simulate a pre-PR checkout: the exclude rule is gone and the legacy
    // daemon file is the only mechanism hiding the managed directory.
    // 日本語
    // この PR 以前のチェックアウトを模擬する: exclude ルールは無く、旧来のデーモン用ファイルだけが管理ディレクトリを隠している。
    const excludeRel = git(repoRoot, 'rev-parse', '--git-path', 'info/exclude');
    await fs.writeFile(path.resolve(repoRoot, excludeRel), '', 'utf8');
    await fs.mkdir(path.join(repoRoot, '.qwen'), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, '.qwen', '.gitignore'),
      '# Auto-generated by qwen-code.\nworktrees/\n',
    );
    expect(git(repoRoot, 'status', '--porcelain')).toContain('.qwen/');

    const service = new GitWorktreeService(repoRoot);
    await service.migrateLegacyWorktreeGitignore();

    await expect(
      fs.lstat(path.join(repoRoot, '.qwen', '.gitignore')),
    ).rejects.toThrow();
    // The replacement exists before the old mechanism was removed: the
    // checkout reads clean and the managed directory stays ignored.
    // 日本語
    // 古い仕組みを消す前に置き換えが存在する: チェックアウトはきれいに見え、管理ディレクトリは無視されたまま。
    expect(git(repoRoot, 'status', '--porcelain')).toBe('');
    expect(gitOk(repoRoot, 'check-ignore', '-q', worktree.path)).toBe(true);
  });

  it('fails closed when the carried snapshot conflicts with the base', async () => {
    // A sibling checkout dirty on the same lines the workspace HEAD
    // touched: the 3-way stash apply conflicts. The worktree must not
    // survive with conflict markers / unmerged index entries.
    // 日本語
    // ワークスペースの HEAD が変更したのと同じ行を、兄弟のチェックアウトがダーティに変更している: 3-way の stash apply が衝突する。
    // worktree をコンフリクトマーカーや未マージのインデックスエントリが残った状態で残してはならない。
    await fs.writeFile(path.join(repoRoot, 'f.txt'), 'line1\nBASE\nline3\n');
    git(repoRoot, 'add', 'f.txt');
    git(repoRoot, 'commit', '-qm', 'f base', '--no-verify');
    const service = new GitWorktreeService(repoRoot);
    const sibling = await service.createUserWorktree('sibling', 'main', {
      detached: true,
    });
    expect(sibling.success).toBe(true);
    const siblingPath = sibling.worktree!.path;
    await fs.writeFile(
      path.join(siblingPath, 'f.txt'),
      'line1\nDIRTY\nline3\n',
    );
    // Advance the workspace HEAD on the same lines.
    // 日本語: ワークスペースの HEAD を、同じ行を変更する形で進める。
    await fs.writeFile(path.join(repoRoot, 'f.txt'), 'line1\nOTHER\nline3\n');
    git(repoRoot, 'add', 'f.txt');
    git(repoRoot, 'commit', '-qm', 'f other', '--no-verify');

    const created = await service.createUserWorktree('conflict', 'main', {
      detached: true,
      carryDirtyState: true,
      dirtyStateSource: siblingPath,
    });
    expect(created.success).toBe(false);
    expect(created.error).toContain('conflicted');
    // No poisoned checkout left behind.
    // 日本語: 汚染されたチェックアウトを残さない。
    await expect(
      fs.lstat(service.getUserWorktreePath('conflict')),
    ).rejects.toThrow();
  });

  it('carries repo-root untracked files when rooted at a subdirectory', async () => {
    const sub = path.join(repoRoot, 'sub');
    await fs.mkdir(sub);
    await fs.writeFile(path.join(sub, 't.txt'), 'clean\n');
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-qm', 'sub', '--no-verify');
    // Untracked at the repo root AND in the subtree: both halves of the
    // overlay must cover the same repository-wide set.
    // 日本語
    // リポジトリのルートとサブツリーの両方に未追跡ファイルを置く: オーバーレイの両半分（追跡分と未追跡分）は
    // リポジトリ全体の同じ集合を対象にしなければならない。
    await fs.writeFile(path.join(repoRoot, 'root-untracked.txt'), 'root\n');
    await fs.writeFile(path.join(sub, 'sub-untracked.txt'), 'sub\n');

    const service = new GitWorktreeService(sub);
    const created = await service.createUserWorktree('subroot', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(created.success).toBe(true);
    const wt = created.worktree!.path;
    expect(await read(path.join(wt, 'root-untracked.txt'))).toBe('root\n');
    expect(await read(path.join(wt, 'sub', 'sub-untracked.txt'))).toBe('sub\n');
    expect(created.carriedPaths).toContain('root-untracked.txt');
  });

  it('carries a tracked file deleted into a directory of the same name (R8-5)', async () => {
    // Source: tracked FILE x deleted and replaced by directory x/y.txt (the
    // user moved a file into a folder). `git stash create` cannot represent
    // this file→directory shape — the stash omits the deletion and
    // `stash show --name-only` names nothing — so the carry must remove the
    // target's tracked file explicitly and land the untracked directory
    // content rather than resurrect the file and report a complete carry.
    // 日本語
    // 元側: 追跡されているファイル x を削除し、ディレクトリ x/y.txt に置き換えた（ユーザーがファイルをフォルダに移した）。
    // `git stash create` はこの「ファイル→ディレクトリ」の形を表現できない — stash は削除を省き、
    // `stash show --name-only` も何も示さない — ので、持ち越し処理は対象側の追跡ファイルを明示的に削除し、
    // 未追跡ディレクトリの内容を置かなければならない。ファイルを復活させて「完全に持ち越した」と報告してはならない。
    await fs.writeFile(path.join(repoRoot, 'x'), 'tracked-file\n');
    git(repoRoot, 'add', 'x');
    git(repoRoot, 'commit', '-qm', 'x file', '--no-verify');
    const service = new GitWorktreeService(repoRoot);
    const sibling = await service.createUserWorktree('sibling2', 'main', {
      detached: true,
    });
    expect(sibling.success).toBe(true);
    const siblingPath = sibling.worktree!.path;
    await fs.rm(path.join(siblingPath, 'x'));
    await fs.mkdir(path.join(siblingPath, 'x'));
    await fs.writeFile(path.join(siblingPath, 'x', 'y.txt'), 'nested\n');
    await fs.writeFile(path.join(siblingPath, 'ok.txt'), 'ok\n');

    const created = await service.createUserWorktree('filetodir', 'main', {
      detached: true,
      carryDirtyState: true,
      dirtyStateSource: siblingPath,
    });
    expect(created.success).toBe(true);
    const wt = created.worktree!.path;
    expect(await read(path.join(wt, 'ok.txt'))).toBe('ok\n');
    // The deletion is carried: x is the directory, not the resurrected file.
    // 日本語: 削除が持ち越されている: x は復活したファイルではなくディレクトリ。
    expect((await fs.lstat(path.join(wt, 'x'))).isDirectory()).toBe(true);
    expect(await read(path.join(wt, 'x', 'y.txt'))).toBe('nested\n');
    expect(created.carriedPaths).toContain('x');
    expect(created.carriedPaths).toContain('x/y.txt');
  });

  it('does not delete an unrelated file when a rename origin record looks like a deletion (R8-5)', async () => {
    // A tracked file literally named `aD sub` is renamed; `git status -z`
    // emits the paired origin record `aD sub`, whose characters a
    // shape-guessing parser misreads as a deleted path `sub`. With `sub/` a
    // directory in the source and the target base tracking `sub` as a file,
    // the misparse would delete the target's unrelated `sub`. The paired
    // origin record must be skipped structurally.
    // 日本語
    // `aD sub` という名前そのものの追跡ファイルをリネームする。`git status -z` は対になる移動元レコード `aD sub` を出力し、
    // 形から推測するパーサーはその文字列を「削除されたパス `sub`」と誤読する（"D" が削除ステータスに見える）。
    // 元側で `sub/` がディレクトリで、対象側の基点が `sub` をファイルとして追跡していると、この誤読で対象側の無関係な
    // `sub` を削除してしまう。対になる移動元レコードは構造的に（位置で）読み飛ばさなければならない。
    await fs.writeFile(path.join(repoRoot, 'aD sub'), 'rename-me\n');
    git(repoRoot, 'add', 'aD sub');
    git(repoRoot, 'commit', '-qm', 'c0', '--no-verify');
    const service = new GitWorktreeService(repoRoot);
    const sibling = await service.createUserWorktree('rename-src', 'main', {
      detached: true,
    });
    expect(sibling.success).toBe(true);
    const siblingPath = sibling.worktree!.path;
    // `sub` is an untracked DIRECTORY in the source (not a tracked deletion).
    // 日本語: 元側では `sub` は未追跡のディレクトリ（追跡ファイルの削除ではない）。
    await fs.mkdir(path.join(siblingPath, 'sub'));
    await fs.writeFile(path.join(siblingPath, 'sub', 'inner.txt'), 'u\n');
    git(siblingPath, 'mv', 'aD sub', 'renamed.txt');
    // The target base tracks `sub` as a FILE.
    // 日本語: 対象側の基点は `sub` をファイルとして追跡する。
    await fs.writeFile(path.join(repoRoot, 'sub'), 'keep-me\n');
    git(repoRoot, 'add', 'sub');
    git(repoRoot, 'commit', '-qm', 'c1', '--no-verify');

    const created = await service.createUserWorktree('rename-target', 'main', {
      detached: true,
      carryDirtyState: true,
      dirtyStateSource: siblingPath,
    });
    expect(created.success).toBe(true);
    const wt = created.worktree!.path;
    // The unrelated tracked `sub` file must survive the carry.
    // 日本語: 無関係な追跡ファイル `sub` は持ち越し後も残っていなければならない。
    expect(await read(path.join(wt, 'sub'))).toBe('keep-me\n');
    expect(created.carriedPaths ?? []).not.toContain('sub');
  });

  it('skips an uncopyable untracked entry without aborting the rest of the carry', async () => {
    // The target base tracks out -> outside; the capture predates the link
    // and holds untracked out/escape.txt (uncopyable: the ancestor symlink
    // would escape the checkout) plus a carryable ok.txt. The skip must not
    // abort the remainder, and the skipped entry is not recorded.
    // 日本語
    // 対象側の基点は out -> outside（リポジトリ外へのシンボリックリンク）を追跡している。取得はそのリンクより前の状態で、
    // 未追跡の out/escape.txt（祖先のシンボリックリンクがチェックアウト外へ抜けるのでコピー不可）と、持ち越し可能な ok.txt を持つ。
    // スキップしても残りを中断してはならず、スキップしたエントリは記録しない。
    // 【補足】コピーしてしまうと、リンクを辿ってリポジトリ外（outside/）にファイルを書くことになる。セキュリティ上の確認。
    const service = new GitWorktreeService(repoRoot);
    const capture = await service.createUserWorktree('capture-skip', 'main', {
      detached: true,
    });
    expect(capture.success).toBe(true);
    const capturePath = capture.worktree!.path;
    const outside = path.join(repoParent, 'outside-skip');
    await fs.mkdir(outside);
    await fs.symlink(outside, path.join(repoRoot, 'out'));
    git(repoRoot, 'add', 'out');
    git(repoRoot, 'commit', '-qm', 'out link', '--no-verify');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    await fs.mkdir(path.join(capturePath, 'out'), { recursive: true });
    await fs.writeFile(path.join(capturePath, 'out', 'escape.txt'), 'escape\n');
    await fs.writeFile(path.join(capturePath, 'ok.txt'), 'ok\n');

    const created = await service.createUserWorktree('target-skip', base, {
      detached: true,
      carryDirtyState: true,
      dirtyStateSource: capturePath,
    });
    expect(created.success).toBe(true);
    const wt = created.worktree!.path;
    expect(await read(path.join(wt, 'ok.txt'))).toBe('ok\n');
    await expect(fs.lstat(path.join(outside, 'escape.txt'))).rejects.toThrow();
    expect(created.carriedPaths ?? []).not.toContain('out/escape.txt');
  });

  // 【補足】arePermissionBitsEnforced() は、パーミッションが実際に効く環境か（root 実行や Windows では効かない）を判定する。
  it.skipIf(!arePermissionBitsEnforced())(
    'createUserWorktree carry refuses when stash create fails on an unwritable object store (R8-6)',
    async () => {
      // A tracked edit exists, but `git stash create` cannot write the stash
      // commit. A held index.lock is NOT a portable injection: stash create
      // does not lock the index (only apply/reset do), so it sailed through on
      // the CI fleet's git. An unwritable object store blocks the create on
      // every git build/user, while worktree add (which only reads objects)
      // still succeeds first. An empty carry here is NOT a clean source: the
      // carry-requested creation must refuse rather than relocate the session
      // without the user's edits and report success with an empty overlay.
      // 日本語
      // 追跡ファイルの編集はあるが、`git stash create` が stash コミットを書けない状況。index.lock を保持する方法は
      // 移植性のある注入手段ではない: stash create はインデックスをロックしない（apply/reset だけがする）ので、
      // CI 環境の git では素通りしてしまった。書き込めないオブジェクトストアなら、どの git ビルド・ユーザーでも
      // create を阻止でき、しかも（オブジェクトを読むだけの）worktree add は先に成功する。ここでの空の持ち越しは
      // 「きれいな元」ではない: 持ち越しを要求した作成は、ユーザーの編集なしでセッションを移し、空のオーバーレイで
      // 成功を報告するのではなく、拒否しなければならない。
      await fs.writeFile(path.join(repoRoot, 'README.md'), 'edited\n');
      const gitDir = git(repoRoot, 'rev-parse', '--absolute-git-dir');
      const objectsDir = path.join(gitDir, 'objects');
      // Block every object-write path: the objects dir itself (new fanout
      // mkdir) and any existing fanout/pack subdirs (new loose object / pack).
      // 日本語
      // オブジェクトを書くすべての経路を塞ぐ: objects ディレクトリ自体（新しい fanout サブディレクトリの mkdir）と、
      // 既存の fanout/pack サブディレクトリ（新しい loose オブジェクト / pack）。
      const setObjectsMode = async (mode: number) => {
        await fs.chmod(objectsDir, mode).catch(() => undefined);
        for (const entry of await fs.readdir(objectsDir).catch(() => [])) {
          const p = path.join(objectsDir, entry);
          if ((await fs.lstat(p).catch(() => null))?.isDirectory()) {
            await fs.chmod(p, mode).catch(() => undefined);
          }
        }
      };
      await setObjectsMode(0o555);
      const service = new GitWorktreeService(repoRoot);
      let created: Awaited<ReturnType<typeof service.createUserWorktree>>;
      try {
        created = await service.createUserWorktree('objfail', 'main', {
          detached: true,
          carryDirtyState: true,
        });
      } finally {
        await setObjectsMode(0o755);
      }
      expect(created.success).toBe(false);
      expect(created.error).toContain('dirty state');
      // A genuine environment fault keeps the hard refusal: it is NOT the
      // user-clearable merge state, so it carries no typed 409 code (R12-1).
      // 日本語
      // 本物の環境障害は従来どおり強い拒否のまま: ユーザーが解消できるマージ状態ではないので、型付きの 409 コードは付かない（R12-1）。
      expect(created.code).toBeUndefined();
      // No checkout left behind for a refused carry.
      // 日本語: 拒否された持ち越しのチェックアウトは残さない。
      await expect(
        fs.lstat(service.getUserWorktreePath('objfail')),
      ).rejects.toThrow();
      // The source edit is untouched.
      // 日本語: 元側の編集は手付かず。
      expect(await read(path.join(repoRoot, 'README.md'))).toBe('edited\n');
    },
  );

  // 【補足】ここから数件は「git のシム（shim: 本物の git の前に PATH で差し込む偽 git スクリプト）」で、
  // 特定のサブコマンドだけを「何も出力せず終了コード 1」にして、静かな失敗の検出を検証する。
  // simple-git は既定では stderr の内容で失敗を判定するため、出力の無い失敗を見逃しうる。
  it('createUserWorktree carry refuses a silent stash create failure (R8-6)', async () => {
    // The silent failure class: some git builds exit `stash create` non-zero
    // writing NOTHING to either stream (git 2.39.5 with a held index.lock).
    // A git shim forces that mode portably — `stash create` exits 1 with empty
    // stdout/stderr, every other command delegates to real git. simple-git's
    // default detection resolves that as an empty "nothing to carry"; the
    // exit-code detection must surface it so the carry is refused rather than
    // silently dropping the tracked overlay.
    // 日本語
    // 静かな失敗の類型: 一部の git ビルドは `stash create` を非 0 で終了しつつ、どちらのストリームにも何も書かない
    // （index.lock を保持した状態の git 2.39.5）。git シムでこの挙動を移植性のある形で強制する —
    // `stash create` は stdout/stderr 空で終了コード 1、それ以外のコマンドはすべて本物の git に委譲する。
    // simple-git の既定の検出では、これは空の「持ち越すものなし」と解釈される。終了コードによる検出でこれを表面化し、
    // 追跡分のオーバーレイを黙って落とすのではなく、持ち越しを拒否しなければならない。
    await fs.writeFile(path.join(repoRoot, 'tracked.txt'), 'dirty\n');
    const realGit = execFileSync('bash', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim();
    const shimDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-git-shim-'));
    const shim = path.join(shimDir, 'git');
    // Scan for consecutive `stash create` args rather than $1/$2: the loader
    // prepends `-c` config flags before the subcommand, so the subcommand is
    // not at a fixed position.
    // 日本語
    // $1/$2 を見るのではなく、連続する `stash create` 引数を走査する: ローダーはサブコマンドの前に `-c` の設定フラグを
    // 付け足すので、サブコマンドの位置は固定ではない。
    await fs.writeFile(
      shim,
      `#!/bin/bash\nprev=""\nfor a in "$@"; do\n  if [ "$prev" = "stash" ] && [ "$a" = "create" ]; then exit 1; fi\n  prev="$a"\ndone\nexec ${realGit} "$@"\n`,
    );
    await fs.chmod(shim, 0o755);
    const originalPath = process.env['PATH'];
    process.env['PATH'] = `${shimDir}:${originalPath}`;
    const service = new GitWorktreeService(repoRoot);
    let created: Awaited<ReturnType<typeof service.createUserWorktree>>;
    try {
      created = await service.createUserWorktree('silentfail', 'main', {
        detached: true,
        carryDirtyState: true,
      });
    } finally {
      process.env['PATH'] = originalPath;
      await fs.rm(shimDir, { recursive: true, force: true });
    }
    expect(created.success).toBe(false);
    expect(created.error).toContain('dirty state');
    // The silent failure is an environment fault, not the user-clearable merge
    // state, so it carries no typed 409 code.
    // 日本語
    // 静かな失敗は環境障害であり、ユーザーが解消できるマージ状態ではないので、型付きの 409 コードは付かない。
    expect(created.code).toBeUndefined();
    await expect(
      fs.lstat(service.getUserWorktreePath('silentfail')),
    ).rejects.toThrow();
    expect(await read(path.join(repoRoot, 'tracked.txt'))).toBe('dirty\n');
  });

  it('createStashSnapshot rejects a silent stash create failure (R13-1)', async () => {
    // The handoff-direction snapshot capture must judge by exit status too:
    // a silent non-zero `stash create` resolves as '' under default detection,
    // which the handoff would read as a clean tree and relocate the session
    // without the worktree's tracked edits. Same portable shim as R8-6.
    // 日本語
    // 引き渡し（handoff: worktree の作業をメインのチェックアウトへ戻す）方向のスナップショット取得も終了ステータスで
    // 判定しなければならない: 静かな非 0 の `stash create` は既定の検出では '' と解釈され、引き渡し処理はそれを
    // きれいなツリーと読んで、worktree の追跡分の編集なしでセッションを移してしまう。R8-6 と同じ移植性のあるシムを使う。
    // 【補足】createStashSnapshot / applyStashSnapshot は cli/src/serve/routes/session.ts の引き渡し処理から呼ばれる。
    await fs.writeFile(path.join(repoRoot, 'tracked.txt'), 'dirty\n');
    const realGit = execFileSync('bash', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim();
    const shimDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-git-shim-'));
    const shim = path.join(shimDir, 'git');
    await fs.writeFile(
      shim,
      `#!/bin/bash\nprev=""\nfor a in "$@"; do\n  if [ "$prev" = "stash" ] && [ "$a" = "create" ]; then exit 1; fi\n  prev="$a"\ndone\nexec ${realGit} "$@"\n`,
    );
    await fs.chmod(shim, 0o755);
    const originalPath = process.env['PATH'];
    process.env['PATH'] = `${shimDir}:${originalPath}`;
    const service = new GitWorktreeService(repoRoot);
    try {
      await expect(service.createStashSnapshot(repoRoot)).rejects.toThrow(
        'exited with code 1',
      );
    } finally {
      process.env['PATH'] = originalPath;
      await fs.rm(shimDir, { recursive: true, force: true });
    }
    // A genuinely clean tree still yields '' (exit 0, no output): the detector
    // adds exit-status detection only, it does not treat empty output as failure.
    // 日本語
    // 本当にきれいなツリーは引き続き '' を返す（終了コード 0、出力なし）: 検出器は終了ステータスの検出を足すだけで、
    // 空出力を失敗とは扱わない。
    await execFileSync('git', ['checkout', '--', 'tracked.txt'], {
      cwd: repoRoot,
    });
    expect(await service.createStashSnapshot(repoRoot)).toBe('');
  });

  it('forceCheckoutBranch rejects a silent checkout failure (round-10 S19)', async () => {
    // The handoff rollback judges its restore by forceCheckoutBranch's result.
    // A silent non-zero `checkout -f` (exit 1, empty stderr) resolves under
    // default detection, so the rollback would report a successful restore that
    // never happened and the refusal would overclaim. Same portable shim class
    // as R13-1: scan consecutive `checkout -f` args (the loader prepends -c).
    // 日本語
    // 引き渡しのロールバックは、forceCheckoutBranch の結果で復元の成否を判断する。静かな非 0 の `checkout -f`
    // （終了コード 1、stderr 空）は既定の検出では成功扱いになり、ロールバックは起きてもいない復元の成功を報告し、
    // 拒否の説明が事実以上のことを主張してしまう。R13-1 と同じシムの類型: 連続する `checkout -f` 引数を走査する（ローダーは -c を前置する）。
    const realGit = execFileSync('bash', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim();
    const shimDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-git-shim-'));
    const shim = path.join(shimDir, 'git');
    await fs.writeFile(
      shim,
      `#!/bin/bash\nprev=""\nfor a in "$@"; do\n  if [ "$prev" = "checkout" ] && [ "$a" = "-f" ]; then exit 1; fi\n  prev="$a"\ndone\nexec ${realGit} "$@"\n`,
    );
    await fs.chmod(shim, 0o755);
    const originalPath = process.env['PATH'];
    process.env['PATH'] = `${shimDir}:${originalPath}`;
    const service = new GitWorktreeService(repoRoot);
    try {
      await expect(
        service.forceCheckoutBranch(repoRoot, 'main'),
      ).rejects.toThrow('exited with code 1');
    } finally {
      process.env['PATH'] = originalPath;
      await fs.rm(shimDir, { recursive: true, force: true });
    }
    // A healthy force-checkout still succeeds (exit 0): the detector adds
    // exit-status detection only, it does not treat a clean checkout as failure.
    // 日本語
    // 正常な強制チェックアウトは引き続き成功する（終了コード 0）: 検出器は終了ステータスの検出を足すだけで、
    // きれいなチェックアウトを失敗とは扱わない。
    await service.forceCheckoutBranch(repoRoot, 'main');
  });

  it('refuses a carry on an unmerged index with a typed merge-in-progress code (R12-1)', async () => {
    // A real conflicted merge: `git stash create` cannot run on an unmerged
    // index. That is a state the user can clear (resolve/abort), not a daemon
    // fault, so the carry-requested creation must surface a typed code the
    // route maps to a readable 409 rather than a 500.
    // 日本語
    // 本物の衝突したマージ: 未マージのインデックスでは `git stash create` を実行できない。これはデーモンの障害ではなく
    // ユーザーが解消できる（解決/中止）状態なので、持ち越しを要求した作成は、ルートが 500 ではなく読みやすい 409 に
    // 対応付けられる型付きコードを返さなければならない。
    git(repoRoot, 'checkout', '-q', '-b', 'side');
    await fs.writeFile(path.join(repoRoot, 'tracked.txt'), 'side\n');
    git(repoRoot, 'add', 'tracked.txt');
    git(repoRoot, 'commit', '-qm', 'side', '--no-verify');
    git(repoRoot, 'checkout', '-q', 'main');
    await fs.writeFile(path.join(repoRoot, 'tracked.txt'), 'main\n');
    git(repoRoot, 'add', 'tracked.txt');
    git(repoRoot, 'commit', '-qm', 'main edit', '--no-verify');
    expect(gitOk(repoRoot, 'merge', 'side')).toBe(false);
    expect(git(repoRoot, 'ls-files', '-u')).not.toBe('');

    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree('merge-state', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(created.success).toBe(false);
    expect(created.code).toBe('worktree_merge_in_progress');
    // The fresh worktree was removed; no checkout is left behind.
    // 日本語: 新しい worktree は削除され、チェックアウトは残っていない。
    await expect(
      fs.lstat(service.getUserWorktreePath('merge-state')),
    ).rejects.toThrow();
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'removeDeletedToDirectoryFiles fails closed when the target file cannot be hashed (R11-4)',
    async () => {
      // The source deletes tracked README.md into a directory; the target's
      // README.md is the committed base version but mode 000, so hash-object
      // cannot answer. The guard must refuse rather than delete a file it
      // could not verify (the old `dstBlob !== null && …` skip deleted it).
      // 日本語
      // 元側は追跡ファイル README.md を削除してディレクトリにした。対象側の README.md はコミット済みの基点版だが
      // モード 000（読めない）なので、hash-object が答えられない。ガードは検証できなかったファイルを削除するのではなく
      // 拒否しなければならない（以前の `dstBlob !== null && …` の読み飛ばしでは削除していた）。
      // 【補足】removeDeletedToDirectoryFiles(target) は、「ファイル→ディレクトリ」変更を対象チェックアウトへ反映する際、
      // 対象側の同名ファイルが基点と同じ内容のときだけ削除する（ユーザーの独自変更を消さないため）。
      const service = new GitWorktreeService(repoRoot);
      const wt = await service.createUserWorktree('r114-hash', 'main', {
        detached: true,
      });
      expect(wt.success).toBe(true);
      const wtPath = wt.worktree!.path;
      await fs.rm(path.join(wtPath, 'README.md'));
      await fs.mkdir(path.join(wtPath, 'README.md'));
      await fs.writeFile(
        path.join(wtPath, 'README.md', 'agent.txt'),
        'agent\n',
      );
      const targetReadme = path.join(repoRoot, 'README.md');
      await fs.chmod(targetReadme, 0o000);
      const wtService = new GitWorktreeService(wtPath);
      try {
        await expect(
          wtService.removeDeletedToDirectoryFiles(repoRoot),
        ).rejects.toMatchObject({ conflict: true });
        expect(existsSync(targetReadme)).toBe(true);
      } finally {
        await fs.chmod(targetReadme, 0o644);
      }
    },
  );

  it('removeDeletedToDirectoryFiles fails closed when HEAD cannot resolve the path (R11-4)', async () => {
    // An AD record (staged add, then deleted into a directory) names a path
    // absent from HEAD, so srcBlob is null. The target holds a regular file
    // at that path; the guard must refuse rather than delete it unchecked
    // (the old `if (srcBlob === null) continue` skip deleted it).
    // 日本語
    // AD レコード（ステージで追加した後、ディレクトリ化で削除）は HEAD に存在しないパスを示すので srcBlob は null になる。
    // 対象側はそのパスに通常ファイルを持つ。ガードは確認なしに削除するのではなく拒否しなければならない
    // （以前の `if (srcBlob === null) continue` の読み飛ばしでは削除していた）。
    const service = new GitWorktreeService(repoRoot);
    const wt = await service.createUserWorktree('r114-ad', 'main', {
      detached: true,
    });
    expect(wt.success).toBe(true);
    const wtPath = wt.worktree!.path;
    await fs.writeFile(path.join(wtPath, 'extra.txt'), 'staged\n');
    git(wtPath, 'add', 'extra.txt');
    await fs.rm(path.join(wtPath, 'extra.txt'));
    await fs.mkdir(path.join(wtPath, 'extra.txt'));
    await fs.writeFile(path.join(wtPath, 'extra.txt', 'inner.txt'), 'inner\n');
    // The target has its own regular file at that path (not in the base HEAD).
    // 日本語: 対象側はそのパスに自前の通常ファイルを持つ（基点 HEAD には無い）。
    const targetExtra = path.join(repoRoot, 'extra.txt');
    await fs.writeFile(targetExtra, 'local\n');
    const wtService = new GitWorktreeService(wtPath);
    await expect(
      wtService.removeDeletedToDirectoryFiles(repoRoot),
    ).rejects.toMatchObject({ conflict: true });
    expect(existsSync(targetExtra)).toBe(true);
    expect(await read(targetExtra)).toBe('local\n');
  });

  // 【補足】applyStashSnapshot() は、エージェント側のスナップショットを適用する際、対象側にある「無視されているローカル
  // ファイル」（.env など、git が管理しないがユーザーにとって唯一の内容）を上書きしてはならない。
  // ここから数件（R12-2〜R17-1）は、その衝突検出がさまざまなパスの別名（大文字小文字、Unicode 正規化、祖先、
  // ハードリンク）をすり抜けないことを確認する。期待値はいずれも conflict: true での拒否と、ローカルの内容の保持。
  it('applyStashSnapshot refuses to overwrite an ignored local file (R12-2)', async () => {
    await fs.writeFile(path.join(repoRoot, '.gitignore'), 'secret.env\n');
    git(repoRoot, 'add', '.gitignore');
    git(repoRoot, 'commit', '-qm', 'ignore', '--no-verify');
    await fs.writeFile(path.join(repoRoot, 'secret.env'), 'LOCAL_UNIQUE\n');
    const service = new GitWorktreeService(repoRoot);
    const src = await service.createUserWorktree('r122-src', 'main', {
      detached: true,
    });
    expect(src.success).toBe(true);
    const srcPath = src.worktree!.path;
    await fs.writeFile(path.join(srcPath, 'secret.env'), 'AGENT_TEMPLATE\n');
    git(srcPath, 'add', '-f', 'secret.env');
    const snapshot = await service.createStashSnapshot(srcPath);
    expect(snapshot).not.toBe('');
    await expect(
      service.applyStashSnapshot(repoRoot, snapshot),
    ).rejects.toMatchObject({ conflict: true, restoreFailed: false });
    expect(await read(path.join(repoRoot, 'secret.env'))).toBe(
      'LOCAL_UNIQUE\n',
    );
  });

  it('applyStashSnapshot guards ignored files from a subdirectory checkout (R15-1)', async () => {
    // The target checkout is repoRoot/app, but the snapshot's paths and the
    // apply are repository-wide. The colliding ignored file sits at the repo
    // ROOT, OUTSIDE the app/ subtree: an ls-files run from the subdir lists
    // only that subtree (even with --full-name) and would miss it entirely.
    // The guard must enumerate from the repo root to cover the whole repo.
    // 日本語
    // 対象のチェックアウトは repoRoot/app だが、スナップショットのパスと適用はリポジトリ全体が対象。衝突する無視ファイルは
    // リポジトリの「ルート」、つまり app/ サブツリーの外にある: サブディレクトリから ls-files を実行するとそのサブツリーだけが
    // 列挙され（--full-name でも）、完全に見逃してしまう。ガードはリポジトリ全体を覆うよう、ルートから列挙しなければならない。
    await fs.mkdir(path.join(repoRoot, 'app'));
    await fs.writeFile(path.join(repoRoot, 'app', 'keep.txt'), 'keep\n');
    await fs.writeFile(path.join(repoRoot, '.gitignore'), 'secret.env\n');
    git(repoRoot, 'add', 'app/keep.txt', '.gitignore');
    git(repoRoot, 'commit', '-qm', 'app', '--no-verify');
    await fs.writeFile(path.join(repoRoot, 'secret.env'), 'LOCAL_UNIQUE\n');
    const service = new GitWorktreeService(repoRoot);
    const src = await service.createUserWorktree('r151-src', 'main', {
      detached: true,
    });
    expect(src.success).toBe(true);
    const srcPath = src.worktree!.path;
    await fs.writeFile(path.join(srcPath, 'secret.env'), 'AGENT_TEMPLATE\n');
    git(srcPath, 'add', '-f', 'secret.env');
    const snapshot = await service.createStashSnapshot(srcPath);
    expect(snapshot).not.toBe('');
    await expect(
      service.applyStashSnapshot(path.join(repoRoot, 'app'), snapshot),
    ).rejects.toMatchObject({ conflict: true });
    expect(await read(path.join(repoRoot, 'secret.env'))).toBe(
      'LOCAL_UNIQUE\n',
    );
  });

  it('applyStashSnapshot refuses a file that would replace an ignored directory (R15-2)', async () => {
    // The snapshot carries a regular file `secret`; the target holds ignored
    // content at secret/unique.txt. Exact-path equality misses the ancestor
    // collision; applying would replace the directory and destroy unique.txt.
    // 日本語
    // スナップショットは通常ファイル `secret` を持ち、対象側は secret/unique.txt に無視された内容を持つ。パスの完全一致では
    // 祖先との衝突を見逃す。適用するとディレクトリが置き換わり unique.txt が失われる。
    await fs.writeFile(path.join(repoRoot, '.gitignore'), 'secret\n');
    git(repoRoot, 'add', '.gitignore');
    git(repoRoot, 'commit', '-qm', 'ignore secret', '--no-verify');
    await fs.mkdir(path.join(repoRoot, 'secret'));
    await fs.writeFile(
      path.join(repoRoot, 'secret', 'unique.txt'),
      'LOCAL_UNIQUE\n',
    );
    const service = new GitWorktreeService(repoRoot);
    const src = await service.createUserWorktree('r152-src', 'main', {
      detached: true,
    });
    expect(src.success).toBe(true);
    const srcPath = src.worktree!.path;
    await fs.writeFile(path.join(srcPath, 'secret'), 'AGENT_FILE\n');
    git(srcPath, 'add', '-f', 'secret');
    const snapshot = await service.createStashSnapshot(srcPath);
    expect(snapshot).not.toBe('');
    await expect(
      service.applyStashSnapshot(repoRoot, snapshot),
    ).rejects.toMatchObject({ conflict: true });
    expect(await read(path.join(repoRoot, 'secret', 'unique.txt'))).toBe(
      'LOCAL_UNIQUE\n',
    );
  });

  it('applyStashSnapshot folds case on a case-insensitive target (R15-3)', async () => {
    // Force core.ignorecase to exercise the case-folding path on a
    // case-sensitive host: the snapshot carries SECRET.env while the target
    // holds ignored secret.env — the same file on a case-insensitive FS.
    // 日本語
    // 大文字小文字を区別するホストでも折りたたみの経路を通すため core.ignorecase を強制する: スナップショットは SECRET.env を持ち、
    // 対象側は無視された secret.env を持つ — 大文字小文字を区別しない FS では同じファイル。
    await fs.writeFile(path.join(repoRoot, '.gitignore'), 'secret.env\n');
    git(repoRoot, 'add', '.gitignore');
    git(repoRoot, 'commit', '-qm', 'ignore', '--no-verify');
    git(repoRoot, 'config', 'core.ignorecase', 'true');
    await fs.writeFile(path.join(repoRoot, 'secret.env'), 'LOCAL_UNIQUE\n');
    const service = new GitWorktreeService(repoRoot);
    const src = await service.createUserWorktree('r153-src', 'main', {
      detached: true,
    });
    expect(src.success).toBe(true);
    const srcPath = src.worktree!.path;
    await fs.writeFile(path.join(srcPath, 'SECRET.env'), 'AGENT_TEMPLATE\n');
    git(srcPath, 'add', '-f', 'SECRET.env');
    const snapshot = await service.createStashSnapshot(srcPath);
    expect(snapshot).not.toBe('');
    await expect(
      service.applyStashSnapshot(repoRoot, snapshot),
    ).rejects.toMatchObject({ conflict: true });
    expect(await read(path.join(repoRoot, 'secret.env'))).toBe(
      'LOCAL_UNIQUE\n',
    );
  });

  it('applyStashSnapshot refuses a snapshot directory replacing an ignored file (R16-1)', async () => {
    // Reverse ancestor: the local ignored content is a regular FILE `secret`,
    // and the snapshot carries `secret/agent.txt`. Applying would replace the
    // file with a directory; exact and forward-ancestor checks both miss it.
    // 日本語
    // 逆向きの祖先: ローカルの無視された内容は通常「ファイル」`secret` で、スナップショットは `secret/agent.txt` を持つ。
    // 適用するとファイルがディレクトリに置き換わる。完全一致と順方向の祖先チェックはどちらもこれを見逃す。
    await fs.writeFile(path.join(repoRoot, '.gitignore'), 'secret\n');
    git(repoRoot, 'add', '.gitignore');
    git(repoRoot, 'commit', '-qm', 'ignore secret', '--no-verify');
    await fs.writeFile(path.join(repoRoot, 'secret'), 'LOCAL_UNIQUE\n');
    const service = new GitWorktreeService(repoRoot);
    const src = await service.createUserWorktree('r161-src', 'main', {
      detached: true,
    });
    expect(src.success).toBe(true);
    const srcPath = src.worktree!.path;
    await fs.mkdir(path.join(srcPath, 'secret'));
    await fs.writeFile(path.join(srcPath, 'secret', 'agent.txt'), 'agent\n');
    git(srcPath, 'add', '-f', 'secret/agent.txt');
    const snapshot = await service.createStashSnapshot(srcPath);
    expect(snapshot).not.toBe('');
    await expect(
      service.applyStashSnapshot(repoRoot, snapshot),
    ).rejects.toMatchObject({ conflict: true });
    // secret must still be a regular file with its original content.
    // 日本語: secret は元の内容を持つ通常ファイルのままでなければならない。
    expect(await read(path.join(repoRoot, 'secret'))).toBe('LOCAL_UNIQUE\n');
    expect((await fs.stat(path.join(repoRoot, 'secret'))).isFile()).toBe(true);
  });

  it('applyStashSnapshot refuses a Unicode-equivalent snapshot path (R16-2)', async () => {
    // NFC `café.env` (U+00E9) locally ignored vs NFD `cafe`+U+0301 in the
    // snapshot: a normalization-insensitive filesystem names one file. NFC
    // folding must make the comparison hit even though the bytes differ.
    // 日本語
    // ローカルで無視されている NFC の `café.env`（U+00E9）と、スナップショット内の NFD の `cafe`+U+0301:
    // 正規化を区別しないファイルシステム（macOS など）では同じ 1 つのファイルを指す。バイト列は違っても、
    // NFC への折りたたみで比較が一致しなければならない。
    const nfc = 'caf\u00e9.env';
    const nfd = 'cafe\u0301.env';
    await fs.writeFile(path.join(repoRoot, '.gitignore'), nfc + '\n');
    git(repoRoot, 'add', '.gitignore');
    git(repoRoot, 'commit', '-qm', 'ignore', '--no-verify');
    await fs.writeFile(path.join(repoRoot, nfc), 'LOCAL_UNIQUE\n');
    const service = new GitWorktreeService(repoRoot);
    const src = await service.createUserWorktree('r162-src', 'main', {
      detached: true,
    });
    expect(src.success).toBe(true);
    const srcPath = src.worktree!.path;
    await fs.writeFile(path.join(srcPath, nfd), 'AGENT_TEMPLATE\n');
    git(srcPath, 'add', '-f', nfd);
    const snapshot = await service.createStashSnapshot(srcPath);
    expect(snapshot).not.toBe('');
    await expect(
      service.applyStashSnapshot(repoRoot, snapshot),
    ).rejects.toMatchObject({ conflict: true });
    expect(await read(path.join(repoRoot, nfc))).toBe('LOCAL_UNIQUE\n');
  });

  it('applyStashSnapshot refuses a snapshot path sharing an ignored file inode (R17-1)', async () => {
    // Filesystem-identity witness runnable on any host: b.env is a hard link to
    // the ignored a.env (same device+inode) but is NOT itself ignored, so the
    // string and ancestor checks miss it; only the inode comparison catches it.
    // 日本語
    // どのホストでも実行できる、ファイルシステム上の同一性の証人: b.env は無視された a.env へのハードリンク（同じ device+inode）だが、
    // b.env 自体は無視されていないので、文字列や祖先のチェックでは見逃す。捕まえられるのは inode の比較だけ。
    await fs.writeFile(path.join(repoRoot, '.gitignore'), 'a.env\n');
    git(repoRoot, 'add', '.gitignore');
    git(repoRoot, 'commit', '-qm', 'ignore', '--no-verify');
    await fs.writeFile(path.join(repoRoot, 'a.env'), 'LOCAL_UNIQUE\n');
    await fs.link(path.join(repoRoot, 'a.env'), path.join(repoRoot, 'b.env'));
    const service = new GitWorktreeService(repoRoot);
    const src = await service.createUserWorktree('r171-src', 'main', {
      detached: true,
    });
    expect(src.success).toBe(true);
    const srcPath = src.worktree!.path;
    await fs.writeFile(path.join(srcPath, 'b.env'), 'AGENT_TEMPLATE\n');
    git(srcPath, 'add', '-f', 'b.env');
    const snapshot = await service.createStashSnapshot(srcPath);
    expect(snapshot).not.toBe('');
    await expect(
      service.applyStashSnapshot(repoRoot, snapshot),
    ).rejects.toMatchObject({ conflict: true });
    expect(await read(path.join(repoRoot, 'a.env'))).toBe('LOCAL_UNIQUE\n');
  });

  it.skipIf(!fsFoldsFinalSigma)(
    'applyStashSnapshot refuses a final-sigma case alias (R17-1 macOS)',
    async () => {
      // On a case-insensitive filesystem ς.env (U+03C2) and σ.env (U+03C3) name
      // one file; toLowerCase leaves them distinct, so the inode check must
      // catch the alias the string comparison misses.
      // 日本語
      // 大文字小文字を区別しないファイルシステムでは ς.env（U+03C2）と σ.env（U+03C3）は 1 つのファイルを指す。
      // toLowerCase ではこの 2 つは別物のままなので、文字列比較が見逃す別名を inode のチェックで捕まえなければならない。
      const finalSigma = '\u03c2.env';
      const sigma = '\u03c3.env';
      await fs.writeFile(path.join(repoRoot, '.gitignore'), '*.env\n');
      git(repoRoot, 'add', '.gitignore');
      git(repoRoot, 'commit', '-qm', 'ignore', '--no-verify');
      await fs.writeFile(path.join(repoRoot, finalSigma), 'LOCAL_UNIQUE\n');
      const service = new GitWorktreeService(repoRoot);
      const src = await service.createUserWorktree('r171s-src', 'main', {
        detached: true,
      });
      expect(src.success).toBe(true);
      const srcPath = src.worktree!.path;
      await fs.writeFile(path.join(srcPath, sigma), 'AGENT_TEMPLATE\n');
      git(srcPath, 'add', '-f', sigma);
      const snapshot = await service.createStashSnapshot(srcPath);
      expect(snapshot).not.toBe('');
      await expect(
        service.applyStashSnapshot(repoRoot, snapshot),
      ).rejects.toMatchObject({ conflict: true });
      expect(await read(path.join(repoRoot, finalSigma))).toBe(
        'LOCAL_UNIQUE\n',
      );
    },
  );

  it('applyStashSnapshot refuses a snapshot directory whose ancestor aliases an ignored file (R18-1)', async () => {
    // Reverse ancestor + identity, runnable on any host: b.secret is a hard
    // link to the ignored file a.secret (same inode) but is not itself ignored.
    // The snapshot adds b.secret/agent.txt; the full path cannot stat through
    // the file, so the ancestor's inode must be compared against ignored files.
    // 日本語
    // 逆向きの祖先 + 同一性（どのホストでも実行可）: b.secret は無視ファイル a.secret へのハードリンク（同じ inode）だが、
    // b.secret 自体は無視されていない。スナップショットは b.secret/agent.txt を追加する。完全パスはファイルを通り抜けて
    // stat できないので、祖先の inode を無視ファイルと比較しなければならない。
    await fs.writeFile(path.join(repoRoot, '.gitignore'), 'a.secret\n');
    git(repoRoot, 'add', '.gitignore');
    git(repoRoot, 'commit', '-qm', 'ignore', '--no-verify');
    await fs.writeFile(path.join(repoRoot, 'a.secret'), 'LOCAL_UNIQUE\n');
    await fs.link(
      path.join(repoRoot, 'a.secret'),
      path.join(repoRoot, 'b.secret'),
    );
    const service = new GitWorktreeService(repoRoot);
    const src = await service.createUserWorktree('r181-src', 'main', {
      detached: true,
    });
    expect(src.success).toBe(true);
    const srcPath = src.worktree!.path;
    await fs.mkdir(path.join(srcPath, 'b.secret'));
    await fs.writeFile(path.join(srcPath, 'b.secret', 'agent.txt'), 'agent\n');
    git(srcPath, 'add', '-f', 'b.secret/agent.txt');
    const snapshot = await service.createStashSnapshot(srcPath);
    expect(snapshot).not.toBe('');
    await expect(
      service.applyStashSnapshot(repoRoot, snapshot),
    ).rejects.toMatchObject({ conflict: true });
    expect(await read(path.join(repoRoot, 'a.secret'))).toBe('LOCAL_UNIQUE\n');
    expect((await fs.stat(path.join(repoRoot, 'a.secret'))).isFile()).toBe(
      true,
    );
  });

  it.skipIf(!fsFoldsFinalSigma)(
    'applyStashSnapshot refuses a snapshot file aliasing an ignored directory (R18-1 macOS)',
    async () => {
      // Forward ancestor + identity: the ignored content lives in the directory
      // ς.secret; the snapshot adds a regular file σ.secret, which on a
      // case-insensitive filesystem resolves to that same directory inode.
      // 日本語
      // 順方向の祖先 + 同一性: 無視された内容はディレクトリ ς.secret の中にあり、スナップショットは通常ファイル σ.secret を追加する。
      // 大文字小文字を区別しないファイルシステムでは、これは同じディレクトリの inode に解決される。
      const finalSigmaDir = '\u03c2.secret';
      const sigmaFile = '\u03c3.secret';
      await fs.writeFile(path.join(repoRoot, '.gitignore'), '*.secret\n');
      git(repoRoot, 'add', '.gitignore');
      git(repoRoot, 'commit', '-qm', 'ignore', '--no-verify');
      await fs.mkdir(path.join(repoRoot, finalSigmaDir));
      await fs.writeFile(
        path.join(repoRoot, finalSigmaDir, 'unique.txt'),
        'LOCAL_UNIQUE\n',
      );
      const service = new GitWorktreeService(repoRoot);
      const src = await service.createUserWorktree('r181f-src', 'main', {
        detached: true,
      });
      expect(src.success).toBe(true);
      const srcPath = src.worktree!.path;
      await fs.writeFile(path.join(srcPath, sigmaFile), 'AGENT_FILE\n');
      git(srcPath, 'add', '-f', sigmaFile);
      const snapshot = await service.createStashSnapshot(srcPath);
      expect(snapshot).not.toBe('');
      await expect(
        service.applyStashSnapshot(repoRoot, snapshot),
      ).rejects.toMatchObject({ conflict: true });
      expect(await read(path.join(repoRoot, finalSigmaDir, 'unique.txt'))).toBe(
        'LOCAL_UNIQUE\n',
      );
    },
  );

  // 【補足】対照実験（control）: 衝突しない無視ファイルがあるだけなら、スナップショットは正常に適用され、無関係な無視ファイルも残る。
  // ガードが過剰に拒否していないことの確認。
  it('applyStashSnapshot applies when no ignored path collides (R12-2 control)', async () => {
    await fs.writeFile(path.join(repoRoot, '.gitignore'), 'unrelated.env\n');
    git(repoRoot, 'add', '.gitignore');
    git(repoRoot, 'commit', '-qm', 'ignore', '--no-verify');
    await fs.writeFile(path.join(repoRoot, 'unrelated.env'), 'LOCAL\n');
    const service = new GitWorktreeService(repoRoot);
    const src = await service.createUserWorktree('r122-ok', 'main', {
      detached: true,
    });
    expect(src.success).toBe(true);
    const srcPath = src.worktree!.path;
    await fs.writeFile(path.join(srcPath, 'tracked.txt'), 'dirty\n');
    const snapshot = await service.createStashSnapshot(srcPath);
    expect(snapshot).not.toBe('');
    await expect(
      service.applyStashSnapshot(repoRoot, snapshot),
    ).resolves.toBeUndefined();
    expect(await read(path.join(repoRoot, 'tracked.txt'))).toBe('dirty\n');
    expect(await read(path.join(repoRoot, 'unrelated.env'))).toBe('LOCAL\n');
  });

  it('writes the exclude rule for an in-root directory named ..cache', async () => {
    // A '..' PREFIX is not a parent segment: a service rooted under an
    // in-root '..cache' directory yields rel '..cache/sub/.qwen/worktrees',
    // which must still get a working rule (the old prefix test skipped it).
    // 日本語
    // '..' で「始まる」名前は親ディレクトリのセグメントではない: リポジトリ内の '..cache' ディレクトリの下を起点にした
    // サービスは相対パス '..cache/sub/.qwen/worktrees' を生むが、これにも有効なルールが必要（以前の接頭辞チェックは読み飛ばしていた）。
    const cacheSub = path.join(repoRoot, '..cache', 'sub');
    await fs.mkdir(cacheSub, { recursive: true });
    const service = new GitWorktreeService(cacheSub);
    const created = await service.createUserWorktree('dotdot', 'main', {
      detached: true,
    });
    expect(created.success).toBe(true);
    expect(gitOk(repoRoot, 'check-ignore', '-q', created.worktree!.path)).toBe(
      true,
    );
  });

  // A newline in a DIRECTORY component is rejected by the Win32 path layer
  // (ERROR_INVALID_NAME) before any git call, same as the newline-file
  // fixtures above; gate it so the Windows lane does not red at setup.
  // 日本語
  // ディレクトリ要素内の改行は、上の改行入りファイルのフィクスチャと同様、git を呼ぶ前に Win32 のパス層で拒否される
  // （ERROR_INVALID_NAME）。Windows のレーンが準備段階で失敗しないようスキップ条件を付ける。
  it.skipIf(process.platform === 'win32')(
    'keeps the legacy file when the exclude rule cannot be established',
    async () => {
      // A newline-bearing component cannot be represented in info/exclude;
      // the migration must keep the legacy file (the only hiding mechanism)
      // rather than unlink it and leave .qwen/ permanently untracked.
      // 日本語
      // 改行を含む要素は info/exclude で表現できない。移行処理は旧ファイル（唯一の隠す仕組み）を unlink して
      // .qwen/ を恒久的に未追跡として表示させるのではなく、旧ファイルを残さなければならない。
      const nlSub = path.join(repoRoot, 'nl\nsub');
      await fs.mkdir(nlSub);
      const service = new GitWorktreeService(nlSub);
      const legacy = path.join(nlSub, '.qwen', '.gitignore');
      await fs.mkdir(path.join(nlSub, '.qwen'), { recursive: true });
      await fs.writeFile(
        legacy,
        '# Auto-generated by qwen-code.\nworktrees/\n',
      );
      await service.migrateLegacyWorktreeGitignore();
      // The rule was not representable: the legacy file survives.
      // 日本語: ルールを表現できなかった: 旧ファイルは残る。
      expect(await read(legacy)).toBe(
        '# Auto-generated by qwen-code.\nworktrees/\n',
      );
    },
  );

  it('carries a large overlay when no journal bound is set', async () => {
    // The handoff and POST /session write no journal: a >32KiB overlay
    // must still be carried, not silently dropped.
    // 日本語
    // 引き渡し（handoff）と POST /session はジャーナルを書かない: 32KiB を超えるオーバーレイでも黙って落とさず持ち越さなければならない。
    // 【補足】maxCarriedPathsBytes を渡さない呼び出しでは上限が適用されないことの確認（上の 'skips an overlay too large…' と対）。
    const prefix = 'long-';
    const filler = 'x'.repeat(60);
    for (let i = 0; i < 500; i++) {
      await fs.writeFile(
        path.join(
          repoRoot,
          `${prefix}${String(i).padStart(4, '0')}-${filler}.txt`,
        ),
        'bulk\n',
      );
    }
    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree('bigcarry', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(created.success).toBe(true);
    expect(created.carriedPaths).toBeDefined();
    expect(created.carriedPaths!.length).toBeGreaterThanOrEqual(500);
    expect(
      await read(
        path.join(created.worktree!.path, `${prefix}0000-${filler}.txt`),
      ),
    ).toBe('bulk\n');
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'applyStashSnapshot fails closed when the target index is unwritable (R6-2)',
    async () => {
      // A non-conflict apply failure (unwritable index) must not resolve:
      // the handoff would otherwise report a dirty carry that never landed.
      // 日本語
      // 衝突ではない適用失敗（書き込めないインデックス）で成功扱いにしてはならない: さもないと引き渡し処理は、
      // 実際には反映されていないダーティ状態の持ち越しを報告してしまう。
      await fs.writeFile(path.join(repoRoot, 'f.txt'), 'one\n');
      git(repoRoot, 'add', 'f.txt');
      git(repoRoot, 'commit', '-qm', 'f', '--no-verify');
      const service = new GitWorktreeService(repoRoot);
      const target = await service.createUserWorktree('snap-lock', 'main', {
        detached: true,
      });
      expect(target.success).toBe(true);
      const targetPath = target.worktree!.path;
      await fs.writeFile(path.join(targetPath, 'f.txt'), 'two\n');
      const snapshot = await service.createStashSnapshot(targetPath);
      expect(snapshot).not.toBe('');
      git(targetPath, 'checkout', '--', 'f.txt');
      // Deny index writes by permission rather than a held index.lock: the
      // lock proved non-portable across the CI fleet's git builds, while a
      // read-only git directory blocks every index-write path and bites for
      // both non-root developers and the root-run CI lane (which drops
      // DAC_OVERRIDE precisely so permission fixtures work).
      // 日本語
      // index.lock の保持ではなくパーミッションでインデックスへの書き込みを拒否する: ロックは CI 環境の各 git ビルド間で
      // 移植性がないと分かった。一方、読み取り専用の git ディレクトリはインデックスへのあらゆる書き込み経路を塞ぎ、
      // root 以外の開発者にも、root で動く CI レーン（パーミッションのフィクスチャが効くよう DAC_OVERRIDE をあえて外している）にも効く。
      const gitDir = git(targetPath, 'rev-parse', '--absolute-git-dir');
      await fs.chmod(gitDir, 0o555);
      try {
        await expect(
          service.applyStashSnapshot(targetPath, snapshot),
        ).rejects.toThrow('failed to apply');
        // The dirty change never landed.
        // 日本語: ダーティな変更は反映されていない。
        expect(await read(path.join(targetPath, 'f.txt'))).toBe('one\n');
      } finally {
        await fs.chmod(gitDir, 0o755);
      }
    },
  );

  // 【補足】適用が内容の衝突で失敗したら WorktreeDirtyCarryConflictError を投げ、対象をコミット済み状態に戻す
  // （コンフリクトマーカーを残さない）ことを確認する。
  it('applyStashSnapshot refuses a conflicting apply and restores committed state (R6-2)', async () => {
    await fs.writeFile(path.join(repoRoot, 'f.txt'), 'line1\nBASE\nline3\n');
    git(repoRoot, 'add', 'f.txt');
    git(repoRoot, 'commit', '-qm', 'f base', '--no-verify');
    const service = new GitWorktreeService(repoRoot);
    const sibling = await service.createUserWorktree('snap-src', 'main', {
      detached: true,
    });
    expect(sibling.success).toBe(true);
    const siblingPath = sibling.worktree!.path;
    await fs.writeFile(
      path.join(siblingPath, 'f.txt'),
      'line1\nDIRTY\nline3\n',
    );
    const snapshot = await service.createStashSnapshot(siblingPath);
    expect(snapshot).not.toBe('');
    // Advance the target on the same lines: the 3-way apply conflicts.
    // 日本語: 対象側を同じ行で先に進める: 3-way の適用が衝突する。
    await fs.writeFile(path.join(repoRoot, 'f.txt'), 'line1\nOTHER\nline3\n');
    git(repoRoot, 'add', 'f.txt');
    git(repoRoot, 'commit', '-qm', 'f other', '--no-verify');

    await expect(
      service.applyStashSnapshot(repoRoot, snapshot),
    ).rejects.toBeInstanceOf(WorktreeDirtyCarryConflictError);
    // No conflict markers survive; the checkout is at committed state.
    // 日本語: コンフリクトマーカーは残らず、チェックアウトはコミット済み状態。
    expect(await read(path.join(repoRoot, 'f.txt'))).toBe(
      'line1\nOTHER\nline3\n',
    );
    expect(git(repoRoot, 'status', '--porcelain')).toBe('');
  });

  // 【補足】carryUntrackedFilesTo(target) は、このサービスのチェックアウトの未追跡ファイルを target へコピーし、
  // 新たに作ったパスの一覧を返す。祖先にリポジトリ外へのシンボリックリンクがあるパスは、リンク越しに
  // 外へ書き込まないようスキップすることを確認する。
  it('carryUntrackedFilesTo refuses an ancestor symlink escaping the target (R7)', async () => {
    const service = new GitWorktreeService(repoRoot);
    const target = await service.createUserWorktree('carry-escape', 'main', {
      detached: true,
    });
    expect(target.success).toBe(true);
    const targetPath = target.worktree!.path;
    const outside = path.join(repoParent, 'outside');
    await fs.mkdir(outside);
    // The target commits out -> outside (a clean descendant-HEAD shape).
    // The worktree's base tree has no such link, so the source's untracked
    // out/carried.txt is listed and would be copied THROUGH the link to the
    // outside directory without the ancestor guard.
    // 日本語
    // 対象側は out -> outside をコミットする（きれいな「子孫 HEAD」の形）。worktree の基点ツリーにはそのリンクが無いので、
    // 元側の未追跡 out/carried.txt が列挙され、祖先ガードが無ければリンクを通り抜けて外側のディレクトリへコピーされてしまう。
    await fs.symlink(outside, path.join(targetPath, 'out'));
    git(targetPath, 'add', 'out');
    git(targetPath, 'commit', '-qm', 'out link', '--no-verify');
    // The source holds untracked out/carried.txt and a safe nested file.
    // 日本語: 元側は未追跡の out/carried.txt と、安全な入れ子のファイルを持つ。
    await fs.mkdir(path.join(repoRoot, 'out'), { recursive: true });
    await fs.writeFile(path.join(repoRoot, 'out', 'carried.txt'), 'escape\n');
    await fs.mkdir(path.join(repoRoot, 'safe'), { recursive: true });
    await fs.writeFile(path.join(repoRoot, 'safe', 'nested.txt'), 'ok\n');

    const created = await service.carryUntrackedFilesTo(targetPath);

    expect(created).toContain('safe/nested.txt');
    expect(created).not.toContain('out/carried.txt');
    // Nothing was written outside the target checkout.
    // 日本語: 対象チェックアウトの外には何も書かれていない。
    await expect(fs.lstat(path.join(outside, 'carried.txt'))).rejects.toThrow();
    expect(await read(path.join(targetPath, 'safe', 'nested.txt'))).toBe(
      'ok\n',
    );
  });

  // 【補足】コピー先に既に同名ファイルがある場合は上書きもせず、戻り値（作成したパス）にも含めないことを確認する。
  it('carryUntrackedFilesTo skips pre-existing destinations and records only created paths (R6-1)', async () => {
    const service = new GitWorktreeService(repoRoot);
    const target = await service.createUserWorktree('carry-skip', 'main', {
      detached: true,
    });
    expect(target.success).toBe(true);
    const targetPath = target.worktree!.path;
    // secret.env exists in BOTH checkouts; fresh.txt only in the source.
    // The caller's rollback removes the returned paths, so a pre-existing
    // destination must neither be overwritten nor recorded.
    // 日本語
    // secret.env は「両方の」チェックアウトにあり、fresh.txt は元側にだけある。呼び出し側のロールバックは返されたパスを
    // 削除するので、既存のコピー先は上書きも記録もしてはならない（記録すると、ロールバックがユーザーの本物の secret.env を消してしまう）。
    await fs.writeFile(path.join(repoRoot, 'secret.env'), 'REAL-LOCAL\n');
    await fs.writeFile(path.join(targetPath, 'secret.env'), 'FROM-WORKTREE\n');
    await fs.writeFile(path.join(targetPath, 'fresh.txt'), 'new\n');

    const created = await new GitWorktreeService(
      targetPath,
    ).carryUntrackedFilesTo(repoRoot);

    expect(created).toContain('fresh.txt');
    expect(created).not.toContain('secret.env');
    expect(await read(path.join(repoRoot, 'secret.env'))).toBe('REAL-LOCAL\n');
    expect(await read(path.join(repoRoot, 'fresh.txt'))).toBe('new\n');
  });

  // The post-checkout hook is a POSIX shell script; Windows has no sh.
  // 日本語: post-checkout フックは POSIX シェルスクリプトで、Windows には sh が無い。
  it.skipIf(process.platform === 'win32')(
    'createUserWorktree surfaces a non-conflict carry failure (R5-5)',
    async () => {
      // Make the NEW worktree's git directory read-only from a
      // post-checkout hook (it runs during `git worktree add`, after the
      // index exists): the tracked stash apply then fails for an
      // environment reason, with no unmerged entries. Creation must
      // refuse rather than record a carry that never landed. Permission
      // denial is used instead of a held index.lock because the lock
      // proved non-portable across the CI fleet's git builds; a read-only
      // git directory blocks every index-write path and bites for both
      // non-root developers and the root-run CI lane (DAC_OVERRIDE dropped).
      // 日本語
      // 新しい worktree の git ディレクトリを post-checkout フックから読み取り専用にする（フックは `git worktree add` の途中、
      // インデックスができた後に動く）: すると追跡分の stash apply は、未マージのエントリなしに環境要因で失敗する。
      // 作成処理は、反映されなかった持ち越しを記録するのではなく拒否しなければならない。index.lock の保持ではなく
      // パーミッション拒否を使うのは、ロックが CI 環境の各 git ビルド間で移植性がないと分かったため。読み取り専用の
      // git ディレクトリはインデックスへのあらゆる書き込み経路を塞ぎ、root 以外の開発者にも root で動く CI レーン
      // （DAC_OVERRIDE を外している）にも効く。
      const hooksDir = path.join(repoParent, 'hooks');
      await fs.mkdir(hooksDir);
      await fs.writeFile(
        path.join(hooksDir, 'post-checkout'),
        '#!/bin/sh\ngd=$(git rev-parse --absolute-git-dir)\nchmod 555 "$gd"\n',
        { mode: 0o755 },
      );
      git(repoRoot, 'config', 'core.hooksPath', hooksDir);
      await makeDirty(repoRoot);

      const service = new GitWorktreeService(repoRoot);
      const created = await service.createUserWorktree('locked', 'main', {
        detached: true,
        carryDirtyState: true,
      });

      expect(created.success).toBe(false);
      expect(created.error).toContain('failed to apply');
      // Restore the directory mode so the fixture cleanup can reap it.
      // The failed removal deletes the working tree but cannot delete the
      // read-only git directory's contents, so address the git directory
      // directly rather than through the (possibly gone) worktree path.
      // 日本語
      // フィクスチャの後片付けで削除できるよう、ディレクトリのモードを戻す。失敗した削除処理は作業ツリーを消すが、
      // 読み取り専用の git ディレクトリの中身は消せないので、（消えているかもしれない）worktree のパス経由ではなく
      // git ディレクトリを直接指定する。
      const gitDir = path.join(repoRoot, '.git', 'worktrees', 'locked');
      if (existsSync(gitDir)) {
        await fs.chmod(gitDir, 0o755);
      }
    },
  );

  it('createUserWorktree carry refuses an ancestor symlink escaping the worktree (R7-2)', async () => {
    // The target's base commit tracks out -> outside; the capture checkout
    // predates that link (its tree has no `out`) and holds a real untracked
    // out/carried.txt. The untracked copy must not write through the link to
    // the outside directory (the sibling carryUntrackedFilesTo guard applies
    // to this path too), and carriedPaths must not name the skipped entry.
    // 日本語
    // 対象の基点コミットは out -> outside を追跡している。取得用チェックアウトはそのリンクより前の状態（ツリーに `out` が無い）で、
    // 本物の未追跡 out/carried.txt を持つ。未追跡ファイルのコピーはリンク越しに外側のディレクトリへ書いてはならない
    // （兄弟の carryUntrackedFilesTo のガードがこの経路にも適用される）。また carriedPaths はスキップしたエントリを含んではならない。
    const service = new GitWorktreeService(repoRoot);
    // Capture checkout at the current HEAD (no `out` yet).
    // 日本語: 現在の HEAD での取得用チェックアウト（まだ `out` は無い）。
    const capture = await service.createUserWorktree('capture-r72', 'main', {
      detached: true,
    });
    expect(capture.success).toBe(true);
    const capturePath = capture.worktree!.path;
    // Now commit out -> outside in the source, advancing the target base.
    // 日本語: ここで元側に out -> outside をコミットし、対象の基点を進める。
    const outside = path.join(repoParent, 'outside-r72');
    await fs.mkdir(outside);
    await fs.symlink(outside, path.join(repoRoot, 'out'));
    git(repoRoot, 'add', 'out');
    git(repoRoot, 'commit', '-qm', 'out link', '--no-verify');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    // The capture holds a real untracked out/carried.txt (its tree has no out).
    // 日本語: 取得側は本物の未追跡 out/carried.txt を持つ（そのツリーに out は無い）。
    await fs.mkdir(path.join(capturePath, 'out'), { recursive: true });
    await fs.writeFile(
      path.join(capturePath, 'out', 'carried.txt'),
      'escape\n',
    );

    const created = await service.createUserWorktree('target-r72', base, {
      detached: true,
      carryDirtyState: true,
      dirtyStateSource: capturePath,
    });

    expect(created.success).toBe(true);
    await expect(fs.lstat(path.join(outside, 'carried.txt'))).rejects.toThrow();
    expect(created.carriedPaths ?? []).not.toContain('out/carried.txt');
  });

  it('migrateLegacyWorktreeGitignore keeps the legacy file when a higher-priority rule answers (R7-4)', async () => {
    // A root .gitignore re-includes the worktrees path, so the info/exclude
    // rule is powerless while the legacy .qwen/.gitignore still hides it.
    // The verification must attribute the match to the written rule, not to
    // whatever source ignores the path, or it unlinks the only mechanism.
    // 日本語
    // ルートの .gitignore が worktrees のパスを再度含めている（否定パターン !）ので、info/exclude のルールは無力で、
    // 旧来の .qwen/.gitignore だけがそれを隠している。検証処理は、一致を「どこかのソースが無視している」ことではなく
    // 「書き込んだルール」によるものと特定しなければならない。さもないと唯一の仕組みを unlink してしまう。
    // 【補足】.gitignore の優先順位: ディレクトリ内の .gitignore は info/exclude より優先される。
    await fs.writeFile(
      path.join(repoRoot, '.gitignore'),
      '.qwen/*\n!.qwen/worktrees/\n',
    );
    git(repoRoot, 'add', '.gitignore');
    git(repoRoot, 'commit', '-qm', 'reinclude', '--no-verify');
    await fs.mkdir(path.join(repoRoot, '.qwen'), { recursive: true });
    const legacy = path.join(repoRoot, '.qwen', '.gitignore');
    await fs.writeFile(legacy, '# Auto-generated by qwen-code.\nworktrees/\n');

    const service = new GitWorktreeService(repoRoot);
    await service.migrateLegacyWorktreeGitignore();

    // The legacy file survives (the info/exclude rule is not the one in
    // force) and the checkout still reads clean.
    // 日本語
    // 旧ファイルは残る（効いているのは info/exclude のルールではない）し、チェックアウトはきれいなまま。
    expect(await read(legacy)).toBe(
      '# Auto-generated by qwen-code.\nworktrees/\n',
    );
    expect(git(repoRoot, 'status', '--porcelain')).toBe('');
  });

  it('migrateLegacyWorktreeGitignore completes when a broader exclude rule already matches (R9)', async () => {
    // info/exclude already holds a broader rule (.qwen/) that matches the
    // probe first. git reports that earlier pattern, so a pattern-equality
    // check would strand the legacy file even though the exclude file
    // ignores the path. Attribution by source lets the migration complete.
    // 日本語
    // info/exclude には既により広いルール（.qwen/）があり、調査対象に先に一致する。git はその先のパターンを報告するので、
    // パターンの一致比較で判定すると、exclude ファイルがパスを無視しているにもかかわらず旧ファイルが取り残される。
    // 「どのソース（ファイル）による一致か」で特定すれば移行は完了できる。
    const excludeRel = git(repoRoot, 'rev-parse', '--git-path', 'info/exclude');
    await fs.writeFile(path.resolve(repoRoot, excludeRel), '.qwen/\n', 'utf8');
    await fs.mkdir(path.join(repoRoot, '.qwen'), { recursive: true });
    const legacy = path.join(repoRoot, '.qwen', '.gitignore');
    await fs.writeFile(legacy, '# Auto-generated by qwen-code.\nworktrees/\n');

    const service = new GitWorktreeService(repoRoot);
    await service.migrateLegacyWorktreeGitignore();

    await expect(fs.lstat(legacy)).rejects.toThrow();
    expect(git(repoRoot, 'status', '--porcelain')).toBe('');
  });

  // The post-checkout hook is a POSIX shell script; Windows has no sh.
  // 日本語: post-checkout フックは POSIX シェルスクリプトで、Windows には sh が無い。
  // 【補足】setupWorktrees() は Arena 機能（agents/arena/ArenaManager.ts。複数モデルを並べて比較する）向けに、1 セッションで
  // 複数の worktree をまとめて作る別系統の入口。こちらは持ち越し失敗時も fail-open（作成は続行）する。
  it.skipIf(process.platform === 'win32')(
    'setupWorktrees baselines committed state and carries untracked after a partial tracked apply failure (R7-41)',
    async () => {
      // Source: tracked a.txt + sub/b.txt modified, untracked u.txt. A
      // post-checkout hook makes sub/ unwritable in the new worktree so the
      // stash apply fails (partially) with no unmerged entries. The fail-open
      // caller must baseline COMMITTED tracked state (not the partial apply)
      // and still carry the untracked work.
      // 日本語
      // 元側: 追跡ファイル a.txt と sub/b.txt を変更、未追跡の u.txt。post-checkout フックが新しい worktree の sub/ を
      // 書き込み不可にするので、stash apply は未マージのエントリなしに（部分的に）失敗する。fail-open の呼び出し側は、
      // 部分的に適用された状態ではなくコミット済みの追跡状態をベースラインにし、未追跡の作業はそれでも持ち越さなければならない。
      await fs.mkdir(path.join(repoRoot, 'sub'));
      await fs.writeFile(path.join(repoRoot, 'a.txt'), 'a-base\n');
      await fs.writeFile(path.join(repoRoot, 'sub', 'b.txt'), 'b-base\n');
      git(repoRoot, 'add', 'a.txt', 'sub/b.txt');
      git(repoRoot, 'commit', '-qm', 'tracked', '--no-verify');
      await fs.writeFile(path.join(repoRoot, 'a.txt'), 'a-dirty\n');
      await fs.writeFile(path.join(repoRoot, 'sub', 'b.txt'), 'b-dirty\n');
      await fs.writeFile(path.join(repoRoot, 'u.txt'), 'untracked-work\n');
      const hooksDir = path.join(repoParent, 'hooks-r741');
      await fs.mkdir(hooksDir);
      await fs.writeFile(
        path.join(hooksDir, 'post-checkout'),
        '#!/bin/sh\nchmod 555 sub 2>/dev/null || true\n',
        { mode: 0o755 },
      );
      git(repoRoot, 'config', 'core.hooksPath', hooksDir);

      const service = new GitWorktreeService(
        repoRoot,
        path.join(repoParent, 'sessions-r741'),
      );
      const result = await service.setupWorktrees({
        sessionId: 'r741-session',
        sourceRepoPath: repoRoot,
        worktreeNames: ['arena'],
        baseBranch: 'main',
      });

      expect(result.success).toBe(true);
      const wt = result.worktrees[0].path;
      try {
        // Tracked restored to committed (no partial a-dirty / b-dirty).
        // 日本語: 追跡ファイルはコミット済み状態に戻っている（部分的な a-dirty / b-dirty は無い）。
        expect(await read(path.join(wt, 'a.txt'))).toBe('a-base\n');
        expect(await read(path.join(wt, 'sub', 'b.txt'))).toBe('b-base\n');
        // Untracked work still carried.
        // 日本語: 未追跡の作業は引き続き持ち越されている。
        expect(await read(path.join(wt, 'u.txt'))).toBe('untracked-work\n');
      } finally {
        await fs.chmod(path.join(wt, 'sub'), 0o755).catch(() => undefined);
        await service.cleanupSession('r741-session').catch(() => undefined);
        git(repoRoot, 'config', '--unset', 'core.hooksPath');
      }
    },
  );

  // The post-checkout hook is a POSIX shell script; Windows has no sh.
  // 日本語: post-checkout フックは POSIX シェルスクリプトで、Windows には sh が無い。
  it.skipIf(process.platform === 'win32')(
    'setupWorktrees refuses to baseline when the carry restore itself fails (R8-3)',
    async () => {
      // Source tracked edit; a post-checkout hook holds the new worktree's
      // index.lock so BOTH the stash apply and the reset --hard restore fail.
      // The thrown error must report the restore failure (not claim the tree
      // was restored to committed state), and setupWorktrees must refuse to
      // baseline the half-applied overlay as pre-existing user state.
      // 日本語
      // 元側には追跡ファイルの編集がある。post-checkout フックが新しい worktree の index.lock を作って保持するので、
      // stash apply と、復元のための reset --hard の「両方」が失敗する。投げられるエラーは復元の失敗を報告しなければならず
      // （ツリーがコミット済み状態に戻ったと主張してはならない）、setupWorktrees は中途半端に適用されたオーバーレイを
      // 既存のユーザー状態としてベースライン化することを拒否しなければならない。
      await fs.writeFile(path.join(repoRoot, 'README.md'), 'dirty\n');
      const hooksDir = path.join(repoParent, 'hooks-r83');
      await fs.mkdir(hooksDir);
      await fs.writeFile(
        path.join(hooksDir, 'post-checkout'),
        '#!/bin/sh\ntouch "$(git rev-parse --absolute-git-dir)/index.lock"\n',
        { mode: 0o755 },
      );
      git(repoRoot, 'config', 'core.hooksPath', hooksDir);
      const service = new GitWorktreeService(
        repoRoot,
        path.join(repoParent, 'sessions-r83'),
      );
      try {
        await expect(
          service.setupWorktrees({
            sessionId: 'r83-session',
            sourceRepoPath: repoRoot,
            worktreeNames: ['arena'],
            baseBranch: 'main',
          }),
        ).rejects.toThrow(/restore to committed state also failed/);
      } finally {
        git(repoRoot, 'config', '--unset', 'core.hooksPath');
      }
    },
  );
});

// 【補足】worktreeHasWork(path, carriedEntries) の「持ち越しオーバーレイの免除」を検証する describe。
// 持ち越した内容が作成時のまま（同一性が一致）なら作業なしとみなし、アーカイブなしで掃除できるようにする（R9-6）。
// 免除が無いと、持ち越しただけで何もしていない worktree が「作業あり」として永遠に残ってしまう。
// 一方、セッションが持ち越したファイルを少しでも変えたら（編集・削除・ステージ・モード変更・隠しビット）作業ありとする。
describe('worktreeHasWork — carried overlay exemption (R9-6)', () => {
  vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

  let repoParent: string;
  let repoRoot: string;

  beforeEach(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-r96-'));
    repoParent = await fs.realpath(dir);
    repoRoot = path.join(repoParent, 'repo');
    await fs.mkdir(repoRoot);
    await initRepo(repoRoot);
  });

  afterEach(async () => {
    await fs.rm(repoParent, { recursive: true, force: true });
  });

  // 【補足】持ち越し付きで worktree を作り、worktree 情報と持ち越し時の同一性一覧（carriedEntries）を返すヘルパー。
  async function createCarried(slug: string) {
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree(slug, 'main', {
      carryDirtyState: true,
    });
    expect(result.success).toBe(true);
    return {
      worktree: result.worktree!,
      carriedEntries: result.carriedEntries!,
    };
  }

  it('a pristine carried-only checkout reads clean with the exemption, dirty without', async () => {
    await makeDirty(repoRoot);
    const { worktree, carriedEntries } = await createCarried('r96-clean');
    expect(carriedEntries.length).toBeGreaterThan(0);
    // Without the recorded overlay the carried copy counts as work (the
    // pre-fix reaper behavior that stranded the checkout).
    // 日本語
    // 記録されたオーバーレイが無いと、持ち越したコピーは作業として数えられる（修正前の掃除処理（reaper）の挙動で、
    // チェックアウトを取り残していた）。
    await expect(worktreeHasWork(worktree.path)).resolves.toBe(true);
    // With it, every entry still matches its carry-time identity.
    // 日本語: オーバーレイがあれば、どのエントリも持ち越し時の同一性と一致したまま（＝作業なし）。
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      false,
    );
  });

  // 【補足】オーバーレイ外に後から作られた未追跡ファイルは作業として保持する。
  it('a late untracked file outside the overlay still preserves', async () => {
    await makeDirty(repoRoot);
    const { worktree, carriedEntries } = await createCarried('r96-late');
    await fs.writeFile(path.join(worktree.path, 'late-work.txt'), 'mine\n');
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      true,
    );
  });

  it('a late-arriving ignored file still preserves', async () => {
    // Commit the ignore rule in the source so .gitignore is not itself work;
    // the only new content is the ignored file, isolating the ignored-entry
    // detection (the collapsed --ignored=matching probe must list it).
    // 日本語
    // 無視ルールを元側でコミットしておき、.gitignore 自体が作業にならないようにする。新しい内容は無視ファイルだけなので、
    // 無視エントリの検出だけを切り出して検証できる（まとめた --ignored=matching の調査がそれを列挙しなければならない）。
    await fs.writeFile(path.join(repoRoot, '.gitignore'), '*.secret\n');
    git(repoRoot, 'add', '.gitignore');
    git(repoRoot, 'commit', '-qm', 'ignore', '--no-verify');
    await makeDirty(repoRoot);
    const { worktree, carriedEntries } = await createCarried('r96-ignored');
    await fs.writeFile(path.join(worktree.path, 'late.secret'), 'hidden\n');
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      true,
    );
  });

  // 【補足】carriedEntries を渡さない（または空配列）場合は従来どおり、オーバーレイも作業として数える（後方互換）。
  it('absent carriedEntries keeps the legacy behavior (overlay counts as work)', async () => {
    await makeDirty(repoRoot);
    const { worktree } = await createCarried('r96-legacy');
    // A legacy sidecar records no overlay: passing nothing (or an empty list)
    // must behave exactly like the pre-fix predicate.
    // 日本語
    // 旧形式のサイドカーはオーバーレイを記録していない: 何も渡さない（または空の一覧）場合は、修正前の判定とまったく同じに振る舞わなければならない。
    await expect(worktreeHasWork(worktree.path)).resolves.toBe(true);
    await expect(worktreeHasWork(worktree.path, [])).resolves.toBe(true);
  });

  it('exempts exact carried paths, not a directory prefix', async () => {
    // Carry a file inside a subdirectory, then add a sibling the session
    // created: the sibling is not in the overlay and must preserve.
    // 日本語
    // サブディレクトリ内のファイルを持ち越し、その後セッションが作った兄弟ファイルを追加する: 兄弟はオーバーレイに含まれないので保持しなければならない。
    await fs.mkdir(path.join(repoRoot, 'sub'));
    await fs.writeFile(path.join(repoRoot, 'sub', 'a.txt'), 'carried\n');
    const { worktree, carriedEntries } = await createCarried('r96-prefix');
    expect(carriedEntries.map((e) => e.path)).toContain('sub/a.txt');
    // The carried file alone is waived: this pins the file-level untracked
    // listing — a collapsed '?? sub/' would not match the exact carried path
    // and would read as work (R5-9).
    // 日本語
    // 持ち越したファイルだけなら免除される: これはファイル単位の未追跡一覧であることを固定する —
    // まとめた '?? sub/' だと持ち越した完全なパスと一致せず、作業と読まれてしまう（R5-9）。
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      false,
    );
    await fs.writeFile(path.join(worktree.path, 'sub', 'b.txt'), 'sibling\n');
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      true,
    );
  });

  // F1: a session change to a carried path is new work the source checkout
  // does not hold, so the gate must read it as work (the reaper snapshots it)
  // rather than waive it by path equality alone.
  // 日本語
  // F1: 持ち越したパスへのセッションによる変更は、元チェックアウトが保持していない新しい作業なので、
  // 判定はパスの一致だけで免除するのではなく作業として読まなければならない（掃除処理はそれをスナップショットする）。
  it('staging a carried tracked edit reads as work', async () => {
    await makeDirty(repoRoot);
    const { worktree, carriedEntries } = await createCarried('r96-stage');
    git(worktree.path, 'add', 'README.md');
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      true,
    );
  });

  it('deleting a carried tracked file reads as work', async () => {
    await makeDirty(repoRoot);
    const { worktree, carriedEntries } = await createCarried('r96-delete');
    await fs.rm(path.join(worktree.path, 'README.md'));
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      true,
    );
  });

  it('a further unstaged edit of a carried tracked file reads as work', async () => {
    await makeDirty(repoRoot);
    const { worktree, carriedEntries } = await createCarried('r96-reedit');
    await fs.writeFile(path.join(worktree.path, 'README.md'), 'later-edit\n');
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      true,
    );
  });

  it('a further edit of a carried untracked file reads as work', async () => {
    await makeDirty(repoRoot);
    const { worktree, carriedEntries } = await createCarried('r96-untracked');
    await fs.writeFile(
      path.join(worktree.path, 'untracked.txt'),
      'later-untracked\n',
    );
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      true,
    );
  });

  // 【補足】内容は同じでも実行ビット（モード）だけ変えた場合も作業とする。パーミッションが効かない環境ではスキップ。
  it.skipIf(!arePermissionBitsEnforced())(
    'a mode-only change of a carried file reads as work',
    async () => {
      await makeDirty(repoRoot);
      const { worktree, carriedEntries } = await createCarried('r96-mode');
      await fs.chmod(path.join(worktree.path, 'README.md'), 0o755);
      await expect(
        worktreeHasWork(worktree.path, carriedEntries),
      ).resolves.toBe(true);
    },
  );

  it('a session edit hidden under assume-unchanged reads as work (F6)', async () => {
    await makeDirty(repoRoot);
    const { worktree, carriedEntries } = await createCarried('r96-assume');
    git(worktree.path, 'update-index', '--assume-unchanged', 'README.md');
    await fs.writeFile(path.join(worktree.path, 'README.md'), 'hidden-edit\n');
    // git status omits the edit under the hidden bit; the gate must still
    // refuse rather than read clean and delete the work bare.
    // 日本語
    // 隠しビットがあると git status は編集を表示しない。それでも判定は、きれいと読んで作業を丸ごと削除するのではなく拒否しなければならない。
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      true,
    );
  });

  it('a session edit hidden under skip-worktree reads as work (F6)', async () => {
    await makeDirty(repoRoot);
    const { worktree, carriedEntries } = await createCarried('r96-skip');
    git(worktree.path, 'update-index', '--skip-worktree', 'README.md');
    await fs.writeFile(path.join(worktree.path, 'README.md'), 'hidden-edit\n');
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      true,
    );
  });

  it('a paused merge with a clean status still reads as work (P1)', async () => {
    // An empty merge commit pauses with MERGE_HEAD and NO working-tree
    // changes: status alone reads clean, so only the pending-operation gate
    // can preserve the checkout. (An autostash-backed draft would read as
    // work through status anyway and could not witness the gate.)
    // 日本語
    // 空のマージコミットは MERGE_HEAD を残して一時停止し、作業ツリーの変更は「無い」: status だけならきれいに見えるので、
    // チェックアウトを保護できるのは途中操作のゲートだけ。（autostash を伴う下書きなら status 経由でどのみち作業と読まれるので、
    // ゲートの証人にはならない。）
    git(repoRoot, 'checkout', '-q', '-b', 'topic');
    git(repoRoot, 'commit', '-qm', 'empty', '--allow-empty', '--no-verify');
    git(repoRoot, 'checkout', '-q', 'main');
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree('r96-merge', 'main');
    expect(result.success).toBe(true);
    const wt = result.worktree!.path;
    git(wt, 'merge', '--no-commit', '--no-ff', 'topic');
    expect(git(wt, 'status', '--porcelain')).toBe('');
    await expect(worktreeHasWork(wt)).resolves.toBe(true);
    expect(git(wt, 'rev-parse', 'MERGE_HEAD')).not.toBe('');
  });

  it('a staged marker temp sibling is waived by the base gate too (round-7)', async () => {
    // The carried ladder waives the atomic-write temp siblings; the base
    // ladder must agree, or a no-carry checkout with a leftover temp reads
    // as work while the carried one reads clean (divergent waiver policy).
    // 日本語
    // 持ち越し側の判定手順は、アトミック書き込みの一時兄弟ファイル（.qwen-session.<hex>.tmp）を免除する。基本側の判定手順も
    // 同じでなければならない。さもないと、一時ファイルが残った持ち越しなしのチェックアウトは作業ありと読まれ、持ち越しありの方は
    // きれいと読まれる（免除方針の食い違い）。拡張子が .tmp でなければ免除されないことも確認する。
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree('r96-tmppattern', 'main');
    expect(result.success).toBe(true);
    const wt = result.worktree!.path;
    await fs.writeFile(path.join(wt, '.qwen-session.abc123.tmp'), 'partial\n');
    await expect(worktreeHasWork(wt)).resolves.toBe(false);
    await fs.writeFile(path.join(wt, '.qwen-session.abc123.txt'), 'late\n');
    await expect(worktreeHasWork(wt)).resolves.toBe(true);
  });

  it('a hidden index bit on a CLEAN file still refuses (F6 bit arms)', async () => {
    // No edit: status alone reads clean, so only the bit refusal itself can
    // preserve. The edit-based F6 cells above can be satisfied by the status
    // probe if a refresh clears the hand-set bit; this one witnesses the arms
    // directly (round-6).
    // 日本語
    // 編集なし: status だけならきれいに見えるので、保護できるのはビットによる拒否そのものだけ。上の編集ベースの F6 のケースは、
    // リフレッシュで手動設定したビットが消えると status の調査で満たされてしまうことがある。こちらは各分岐を直接確認する（round-6）。
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree('r96-bits', 'main');
    expect(result.success).toBe(true);
    const wt = result.worktree!.path;
    git(wt, 'update-index', '--assume-unchanged', 'README.md');
    await expect(worktreeHasWork(wt)).resolves.toBe(true);
    git(wt, 'update-index', '--no-assume-unchanged', 'README.md');
    git(wt, 'update-index', '--skip-worktree', 'README.md');
    await expect(worktreeHasWork(wt)).resolves.toBe(true);
  });

  it('a pristine carried deletion reads clean; restoring or staging it is work', async () => {
    // Source deletes a tracked file (unstaged); the carry reproduces the
    // deletion and records a null-hash identity.
    // 日本語
    // 元側は追跡ファイルを（未ステージで）削除する。持ち越しはその削除を再現し、ハッシュが null の同一性を記録する。
    await fs.rm(path.join(repoRoot, 'tracked.txt'));
    const { worktree, carriedEntries } = await createCarried('r96-carrydel');
    expect(carriedEntries).toContainEqual({
      path: 'tracked.txt',
      hash: null,
      executable: false,
    });
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      false,
    );
    // Restoring the deleted file is new work.
    // 日本語: 削除したファイルを復元するのは新しい作業。
    await fs.writeFile(path.join(worktree.path, 'tracked.txt'), 'back\n');
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      true,
    );
  });

  // 【補足】持ち越した削除をステージ（git add で削除を記録）するのも作業とみなす。
  it('staging a carried deletion reads as work', async () => {
    await fs.rm(path.join(repoRoot, 'tracked.txt'));
    const { worktree, carriedEntries } = await createCarried('r96-stagedel');
    git(worktree.path, 'add', 'tracked.txt');
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      true,
    );
  });

  it('nested ignored disposable output is waived, not read as work (R2-1)', async () => {
    // Monorepo-style nested build output: a file-level ignored listing would
    // read packages/app/node_modules/x/y.js as work (and could overflow the
    // capture buffer); the collapsed ignored geometry waives the directory.
    // 日本語
    // モノレポ風の入れ子のビルド出力: ファイル単位の無視一覧だと packages/app/node_modules/x/y.js を作業と読んでしまい
    // （出力取得用のバッファがあふれることもある）、ディレクトリにまとめた無視一覧ならそのディレクトリを免除できる。
    await fs.writeFile(path.join(repoRoot, '.gitignore'), 'node_modules/\n');
    git(repoRoot, 'add', '.gitignore');
    git(repoRoot, 'commit', '-qm', 'ignore', '--no-verify');
    await makeDirty(repoRoot);
    const { worktree, carriedEntries } = await createCarried('r96-nested');
    await fs.mkdir(
      path.join(worktree.path, 'packages', 'app', 'node_modules', 'x'),
      { recursive: true },
    );
    await fs.writeFile(
      path.join(worktree.path, 'packages', 'app', 'node_modules', 'x', 'y.js'),
      '//\n',
    );
    // Pristine carried overlay + nested ignored disposable output → clean.
    // 日本語: 手付かずの持ち越しオーバーレイ + 入れ子の無視された使い捨て出力 → きれい（作業なし）。
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      false,
    );
  });

  // 【補足】sparse の判定には `git sparse-checkout check-rules`（新しめの git にしかない）を使う。
  // このテストは、偽 git（Node スクリプト）を PATH の先頭に置き、check-rules だけを失敗させて次の 2 つを区別できるか確認する:
  // 1) 「未対応のサブコマンド」というエラー → 古い git とみなして sparse の判定を省略し、作業なし（false）。
  // 2) それ以外の一般的な失敗 → 判定不能なので fail-closed で作業あり（true）。
  // 続けて、sparse 判定が使えない状態で skip-worktree を立てて削除したファイル（victim.txt）を、
  // status には出なくても作業ありと判定し、しかも判定処理がインデックスを書き換えないことを確認する。
  it.skipIf(process.platform === 'win32')(
    'keeps probe failures distinct from an unsupported check-rules command',
    async () => {
      await fs.mkdir(path.join(repoRoot, 'cone'));
      await fs.mkdir(path.join(repoRoot, 'other'));
      await fs.writeFile(path.join(repoRoot, 'cone', 'a.txt'), 'a\n');
      await fs.writeFile(path.join(repoRoot, 'other', 'b.txt'), 'b\n');
      await fs.writeFile(path.join(repoRoot, 'victim.txt'), 'delete-intent\n');
      git(repoRoot, 'add', '.');
      git(repoRoot, 'commit', '-qm', 'sparse capability', '--no-verify');
      const result = await new GitWorktreeService(repoRoot).createUserWorktree(
        'sparse-unsupported-git',
        'main',
      );
      expect(result.success).toBe(true);
      const worktree = result.worktree!;
      git(worktree.path, 'sparse-checkout', 'init', '--cone');
      git(worktree.path, 'sparse-checkout', 'set', 'cone');
      expect(existsSync(path.join(worktree.path, 'other', 'b.txt'))).toBe(
        false,
      );
      expect(git(worktree.path, 'ls-files', '-v', '--', 'other/b.txt')).toMatch(
        /^S /,
      );
      expect(
        git(
          worktree.path,
          'config',
          '--type=bool',
          '--get',
          'core.sparseCheckout',
        ),
      ).toBe('true');
      await expect(worktreeHasWork(worktree.path)).resolves.toBe(false);

      const bin = path.join(repoParent, 'legacy-git-bin');
      await fs.mkdir(bin);
      await fs.writeFile(
        path.join(bin, 'git'),
        `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nif (process.argv.includes('check-rules')) {\n  process.stderr.write(process.env.QWEN_R15_GENERIC_ERROR === '1' ? 'fatal: arbitrary check-rules probe failure\\n' : "error: unknown subcommand: \`check-rules'\\n");\n  process.exit(1);\n}\nconst child = spawnSync('git', process.argv.slice(2), {\n  env: { ...process.env, PATH: process.env.QWEN_R15_REAL_PATH },\n  stdio: 'inherit',\n});\nif (child.error) {\n  process.stderr.write(String(child.error));\n  process.exit(127);\n}\nprocess.exit(child.status ?? 1);\n`,
      );
      await fs.chmod(path.join(bin, 'git'), 0o755);
      const originalPath = process.env['PATH'];
      try {
        process.env['QWEN_R15_REAL_PATH'] = originalPath;
        process.env['PATH'] = `${bin}${path.delimiter}${originalPath ?? ''}`;
        process.env['QWEN_R15_GENERIC_ERROR'] = '1';
        await expect(worktreeHasWork(worktree.path)).resolves.toBe(true);
        delete process.env['QWEN_R15_GENERIC_ERROR'];
        await expect(worktreeHasWork(worktree.path)).resolves.toBe(false);

        git(
          worktree.path,
          'update-index',
          '--skip-worktree',
          '--',
          'victim.txt',
        );
        await fs.rm(path.join(worktree.path, 'victim.txt'));
        const indexPath = path.resolve(
          worktree.path,
          git(worktree.path, 'rev-parse', '--git-path', 'index'),
        );
        const before = await fs.readFile(indexPath);
        expect(existsSync(path.join(worktree.path, 'other', 'b.txt'))).toBe(
          false,
        );
        await expect(worktreeHasWork(worktree.path)).resolves.toBe(true);
        expect(git(worktree.path, 'status', '--porcelain')).toBe('');
        expect(
          git(worktree.path, 'ls-files', '-v', '--', 'victim.txt'),
        ).toMatch(/^S /);
        expect(await fs.readFile(indexPath)).toEqual(before);
        expect(existsSync(path.join(worktree.path, 'victim.txt'))).toBe(false);
      } finally {
        delete process.env['QWEN_R15_GENERIC_ERROR'];
        delete process.env['QWEN_R15_REAL_PATH'];
        if (originalPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = originalPath;
      }
    },
  );

  // 【補足】check-rules に大量（64KiB 超）のパスを stdin で渡す途中で子プロセスが stdin を閉じると、書き込み側で EPIPE が起き、
  // 出力は空のまま終了コード 0 になりうる。この「空の応答」を「cone 外のパスは無い」と信じず、
  // hasHiddenIndexBit() が隠しビットあり（true＝安全側）と判定することを確認する。
  // 前半の execFile 部分は、この偽 git で実際に EPIPE が起きることの前提確認。
  it.skipIf(process.platform === 'win32')(
    'rejects an empty check-rules response after a stdin failure',
    async () => {
      const paths = Array.from(
        { length: 4096 },
        (_, index) => `not-sparse/${'x'.repeat(120)}${index}`,
      );
      const input = `${paths.join('\0')}\0`;
      expect(input.length).toBeGreaterThan(64 * 1024);
      const listing = Buffer.from(
        `${paths.map((item) => `S ${item}`).join('\0')}\0`,
      ).toString('base64');
      const bin = path.join(repoParent, 'stdin-error-git');
      await fs.mkdir(bin);
      await fs.writeFile(
        path.join(bin, 'git'),
        `#!${process.execPath}\nif (process.argv.includes('check-rules')) {\n  process.stdin.destroy();\n  setTimeout(() => process.exit(0), 50);\n} else if (process.argv.includes('ls-files')) {\n  process.stdout.write('${listing}', 'base64');\n} else if (process.argv.includes('config')) {\n  process.stdout.write('true\\n');\n} else {\n  process.exit(86);\n}\n`,
        { mode: 0o755 },
      );
      const originalPath = process.env['PATH'];
      process.env['PATH'] = `${bin}${path.delimiter}${originalPath ?? ''}`;
      try {
        let stdinError: NodeJS.ErrnoException | undefined;
        await new Promise<void>((resolve, reject) => {
          const child = execFile(
            'git',
            ['sparse-checkout', 'check-rules', '-z'],
            { cwd: repoRoot, encoding: 'utf8' },
            (error) => {
              try {
                expect(error).toBeNull();
                expect(stdinError?.code).toBe('EPIPE');
                resolve();
              } catch (assertion) {
                reject(assertion);
              }
            },
          );
          child.stdin?.on('error', (error) => {
            stdinError = error;
          });
          child.stdin?.end(input);
        });
        await expect(hasHiddenIndexBit(repoRoot)).resolves.toBe(true);
      } finally {
        // The oversized test record lives in the fake script, not the environment.
        // 日本語: 大きすぎるテスト用レコードは環境変数ではなく偽スクリプトの中にある（PATH だけ戻せばよい）。
        if (originalPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = originalPath;
      }
    },
  );

  // 【補足】ここから数件は sparse-checkout（部分チェックアウト）との共存。sparse は cone 外のパスに skip-worktree
  // （S フラグ）を立てるが、これは正当な状態なので「隠された作業」と誤判定してはならない（R1-5, R11 系）。
  it('a clean sparse-checkout worktree is not stranded by skip-worktree (R1-5)', async () => {
    await fs.mkdir(path.join(repoRoot, 'cone'));
    await fs.mkdir(path.join(repoRoot, 'other'));
    await fs.writeFile(path.join(repoRoot, 'cone', 'a.txt'), 'a\n');
    // A non-cone SUBdirectory file gets the skip-worktree bit; cone mode always
    // includes root-level files, so the out-of-cone file must be nested.
    // 日本語
    // cone 外のサブディレクトリにあるファイルに skip-worktree ビットが付く。cone モードはルート直下のファイルを常に含めるので、
    // cone 外のファイルは入れ子にしなければならない。
    await fs.writeFile(path.join(repoRoot, 'other', 'b.txt'), 'b\n');
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-qm', 'sparse', '--no-verify');
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree('r96-sparse', 'main');
    expect(result.success).toBe(true);
    const wt = result.worktree!.path;
    git(wt, 'sparse-checkout', 'init', '--cone');
    git(wt, 'sparse-checkout', 'set', 'cone');
    expect(git(wt, 'ls-files', '-v')).toContain('S other/b.txt');
    // skip-worktree stamps every out-of-cone path; sparse-checkout makes them
    // legitimate, so a clean sparse worktree must read clean, not "has work".
    // 日本語
    // skip-worktree は cone 外のすべてのパスに付き、sparse-checkout がそれらを正当なものにする。よってきれいな sparse worktree は
    // 「作業あり」ではなくきれいと読まれなければならない。
    await expect(worktreeHasWork(wt)).resolves.toBe(false);
    // assume-unchanged is never set by sparse-checkout: hiding an edit under
    // it still reads as work even in a sparse worktree.
    // 日本語
    // assume-unchanged は sparse-checkout が設定することは決してない: その下に編集を隠すと、sparse worktree でも作業と読まれる。
    git(wt, 'update-index', '--assume-unchanged', 'cone/a.txt');
    await fs.writeFile(path.join(wt, 'cone', 'a.txt'), 'hidden\n');
    await expect(worktreeHasWork(wt)).resolves.toBe(true);
  });

  // 【補足】非 cone モード（パターン指定）の sparse でも、きれいな省略は作業と誤判定しない。
  it('a clean non-cone sparse omission does not look like hidden work', async () => {
    await fs.mkdir(path.join(repoRoot, 'cone'));
    await fs.writeFile(path.join(repoRoot, 'cone', 'a.txt'), 'a\n');
    await fs.mkdir(path.join(repoRoot, 'other'));
    await fs.writeFile(path.join(repoRoot, 'other', 'b.txt'), 'b\n');
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-qm', 'non-cone sparse', '--no-verify');
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree(
      'r96-sparse-noncone',
      'main',
    );
    expect(result.success).toBe(true);
    const wt = result.worktree!.path;
    git(wt, 'sparse-checkout', 'init', '--no-cone');
    git(wt, 'sparse-checkout', 'set', '--no-cone', '/cone/');
    expect(git(wt, 'ls-files', '-v')).toContain('S other/b.txt');
    await expect(worktreeHasWork(wt)).resolves.toBe(false);
  });

  // 【補足】sparse-index（インデックス自体を縮約する高速化機能）では、git がインデックス展開時に助言（advice）を stderr に出す。
  // その stderr を失敗と誤解して worktree を取り残さないことを確認する（R11-1）。
  it('does not strand a clean sparse-index worktree because of expansion advice (R11-1)', async () => {
    await fs.mkdir(path.join(repoRoot, 'cone'));
    await fs.writeFile(path.join(repoRoot, 'cone', 'a.txt'), 'a\n');
    await fs.mkdir(path.join(repoRoot, 'other'));
    await fs.writeFile(path.join(repoRoot, 'other', 'b.txt'), 'b\n');
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-qm', 'sparse index', '--no-verify');
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree('r11-sparse-index', 'main');
    const wt = result.worktree!.path;
    git(wt, 'sparse-checkout', 'init', '--cone');
    git(wt, 'sparse-checkout', 'set', '--sparse-index', 'cone');
    expect(git(wt, 'config', '--bool', 'index.sparse')).toBe('true');
    const { stderr, status } = spawnSync(
      'git',
      ['-c', 'advice.sparseIndexExpanded=true', 'ls-files', '-v', '-z'],
      { cwd: wt, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    expect(status).toBe(0);
    // Git 2.53 emits this advice here (the R11 witness), while older Git
    // may be silent. If present, the text must only be the known advice.
    // 日本語
    // Git 2.53 はここでこの助言を出す（R11 の証人）が、古い Git は何も出さないこともある。出す場合、その文は既知の助言だけでなければならない。
    if (stderr.length > 0) {
      expect(stderr).toContain('expanding to a full index');
    }
    await expect(worktreeHasPopulatedGitlink(wt)).resolves.toBe(false);
    await expect(worktreeHasWork(wt)).resolves.toBe(false);
    await fs.writeFile(path.join(wt, 'session-draft.txt'), 'draft\n');
    const meta = await buildWorktreeSnapshotMeta(wt, {
      sessionId: 'r11-sparse-index',
      slug: 'r11-sparse-index',
      baseCommit: git(wt, 'rev-parse', 'HEAD'),
    });
    expect(meta.dirty).toEqual({ tracked: 0, untracked: 1, deleted: [] });
  });

  // 【補足】extensions.worktreeConfig 無しの旧来の共有 sparse 設定（core.sparseCheckout がリポジトリ全体に効く形）も許容する。
  // check-rules が未対応の git では ctx.skip() でテストを実行時にスキップする。
  it('allows a legacy shared sparse configuration without worktreeConfig', async (ctx) => {
    await fs.mkdir(path.join(repoRoot, 'cone'));
    await fs.writeFile(path.join(repoRoot, 'cone', 'a.txt'), 'a\n');
    await fs.mkdir(path.join(repoRoot, 'other'));
    await fs.writeFile(path.join(repoRoot, 'other', 'b.txt'), 'b\n');
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-qm', 'shared sparse config', '--no-verify');
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree(
      'r11-shared-sparse',
      'main',
    );
    expect(result.success).toBe(true);
    const wt = result.worktree!.path;
    git(wt, 'sparse-checkout', 'init', '--cone');
    git(wt, 'sparse-checkout', 'set', 'cone');
    git(wt, 'config', 'extensions.worktreeConfig', 'false');
    git(wt, 'config', 'core.sparseCheckout', 'true');
    expect(git(wt, 'ls-files', '-v', '--', 'other/b.txt')).toMatch(/^S /);
    expect(existsSync(path.join(wt, 'other', 'b.txt'))).toBe(false);
    expect(
      git(wt, 'config', '--type=bool', '--get', 'core.sparseCheckout'),
    ).toBe('true');
    const scoped = spawnSync(
      'git',
      ['config', '--worktree', '--type=bool', '--get', 'core.sparseCheckout'],
      { cwd: wt, encoding: 'utf8' },
    );
    expect(scoped.status).not.toBe(0);
    expect(scoped.stderr).toContain('worktreeConfig');
    let rules: Buffer;
    try {
      rules = execFileSync('git', ['sparse-checkout', 'check-rules', '-z'], {
        cwd: wt,
        input: 'other/b.txt\0',
      });
    } catch (error) {
      if (
        String((error as { stderr?: unknown }).stderr).includes(
          "unknown subcommand: `check-rules'",
        )
      ) {
        ctx.skip();
      }
      throw error;
    }
    expect(rules).toHaveLength(0);
    await expect(worktreeHasWork(wt)).resolves.toBe(false);
  });

  // 【補足】cone 外（S フラグ付き）のパスに実体ファイルがあり内容が編集されている場合、status には出ないが作業ありとして拒否する。
  it('refuses a present out-of-cone S path that may hide an edited file (R11-2)', async (ctx) => {
    await fs.mkdir(path.join(repoRoot, 'cone'));
    await fs.writeFile(path.join(repoRoot, 'cone', 'a.txt'), 'a\n');
    await fs.mkdir(path.join(repoRoot, 'other'));
    await fs.writeFile(path.join(repoRoot, 'other', 'b.txt'), 'b\n');
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-qm', 'materialized sparse path', '--no-verify');
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree(
      'r11-present-sparse',
      'main',
    );
    const wt = result.worktree!.path;
    git(wt, 'sparse-checkout', 'init', '--cone');
    git(wt, 'sparse-checkout', 'set', 'cone');
    git(wt, 'config', 'sparse.expectFilesOutsideOfPatterns', 'true');
    await fs.mkdir(path.join(wt, 'other'));
    await fs.writeFile(path.join(wt, 'other', 'b.txt'), 'session-edit\n');
    const tag = git(wt, 'ls-files', '-v', '--', 'other/b.txt');
    const status = git(
      wt,
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--ignored=matching',
    );
    if (!tag.startsWith('S ') || status !== '') {
      // Some older Git versions clear S when an out-of-cone path materializes.
      // That is a different, visible edit, not this review's failing shape.
      // 日本語
      // 古い Git の一部は、cone 外のパスが実体化すると S を外す。それは別の（目に見える）編集であり、このレビューで指摘された
      // 失敗の形ではないのでスキップする。
      ctx.skip();
    }
    await expect(worktreeHasWork(wt)).resolves.toBe(true);
  });

  it('a carried edit the clean filter would normalize away still reads as work (R4-1)', async () => {
    // With a text/eol filter, hash-object (filtered) would hide a CRLF-only
    // rewrite of an already-dirty carried file; the raw-byte identity must
    // still detect it so the reaper snapshots instead of deleting bare.
    // 日本語
    // text/eol フィルタがあると、hash-object（フィルタ適用）は、既にダーティな持ち越しファイルを CRLF だけ書き換えた変更を
    // 隠してしまう。生バイトによる同一性ならそれを検出でき、掃除処理は丸ごと削除せずスナップショットを取れる。
    await fs.writeFile(
      path.join(repoRoot, '.gitattributes'),
      '*.txt text eol=lf\n',
    );
    git(repoRoot, 'add', '.gitattributes');
    git(repoRoot, 'commit', '-qm', 'attrs', '--no-verify');
    await makeDirty(repoRoot);
    const { worktree, carriedEntries } = await createCarried('r96-filter');
    // tracked.txt matches the *.txt eol=lf filter and is carried as
    // 'dirty-staged\n' (status ' M'). Rewrite with CRLF-only endings: raw bytes
    // change, but the clean-filtered hash would not — the raw-byte identity
    // must still detect it.
    // 日本語
    // tracked.txt は *.txt eol=lf フィルタに一致し、'dirty-staged\n' として持ち越されている（status ' M'）。
    // 改行だけを CRLF にして書き換える: 生バイトは変わるが、クリーンフィルタ適用後のハッシュは変わらない —
    // 生バイトの同一性はそれでも検出しなければならない。
    await fs.writeFile(
      path.join(worktree.path, 'tracked.txt'),
      'dirty-staged\r\n',
    );
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      true,
    );
  });

  it('a populated gitlink (initialized submodule) reads as work (P1)', async () => {
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree('r96-gitlink', 'main');
    expect(result.success).toBe(true);
    const wt = result.worktree!.path;
    // A gitlink (mode 160000) with a populated directory models an initialized
    // submodule whose object database can hold unpushed commits.
    // 日本語
    // ディレクトリに中身がある gitlink（モード 160000）は、初期化済みのサブモジュールを模している。
    // そのオブジェクトデータベースには、まだ push していないコミットがありうる。
    const subSha = git(repoRoot, 'rev-parse', 'HEAD');
    git(wt, 'update-index', '--add', '--cacheinfo', `160000,${subSha},lib`);
    await fs.mkdir(path.join(wt, 'lib'));
    await fs.writeFile(path.join(wt, 'lib', 'file.txt'), 'submodule work\n');
    await expect(worktreeHasWork(wt)).resolves.toBe(true);
  });

  it('deleting a carried untracked file reads as work with no status record (R5-8)', async () => {
    await makeDirty(repoRoot);
    const { worktree, carriedEntries } =
      await createCarried('r96-deluntracked');
    // An untracked deletion leaves no `git status` record, so the status loop
    // alone would read the checkout clean and collect it without a snapshot.
    // 日本語
    // 未追跡ファイルの削除は `git status` に記録を残さないので、status のループだけだとチェックアウトをきれいと読み、
    // スナップショットなしで回収してしまう。
    await fs.rm(path.join(worktree.path, 'untracked.txt'));
    expect(git(worktree.path, 'status', '--porcelain')).not.toContain(
      'untracked.txt',
    );
    // The content-only verification must still catch the drift.
    // 日本語: 内容のみの検証で、それでもずれを捕まえなければならない。
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      true,
    );
  });

  it('a deinited submodule still reads as work via its persisting object store (R5-3)', async () => {
    // A real submodule initialized then deinited inside the worktree: the
    // working directory is empty, but git keeps the object database under the
    // per-worktree <git-dir>/modules — possibly the only copy of unpushed
    // commits. The gate must read it as work so the reaper preserves it.
    // 日本語
    // worktree 内で本物のサブモジュールを初期化してから deinit する: 作業ディレクトリは空になるが、git は worktree ごとの
    // <git-dir>/modules にオブジェクトデータベースを残す — push していないコミットの唯一のコピーかもしれない。
    // 判定はこれを作業として読み、掃除処理が保持するようにしなければならない。
    const subRoot = path.join(repoParent, 'subrepo');
    await fs.mkdir(subRoot);
    await initRepo(subRoot);
    // 【補足】`-c protocol.file.allow=always` は、ローカルパス（file プロトコル）からのサブモジュール取得を許可する設定。
    // 近年の git はセキュリティ上の理由で既定では拒否する。
    execFileSync(
      'git',
      [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '-q',
        subRoot,
        'lib',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    git(repoRoot, 'commit', '-qm', 'add submodule', '--no-verify');
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree('r96-deinit', 'main');
    expect(result.success).toBe(true);
    const wt = result.worktree!.path;
    execFileSync(
      'git',
      [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'update',
        '--init',
        '-q',
        'lib',
      ],
      { cwd: wt, encoding: 'utf8' },
    );
    git(wt, 'submodule', 'deinit', '-q', '-f', 'lib');
    // The working directory is emptied, but the object store persists.
    // 日本語: 作業ディレクトリは空になるが、オブジェクトストアは残る。
    expect(await fs.readdir(path.join(wt, 'lib'))).toHaveLength(0);
    await expect(worktreeHasWork(wt)).resolves.toBe(true);
  });

  it('a submodule whose gitlink left the index still reads as work via its object store (R5-3 round-6)', async () => {
    // A stray commit in the submodule makes its object store the only copy
    // of that work. deinit empties the working directory; removing the
    // gitlink from the index (staged, then committed) must NOT bypass the
    // modules scan — `git worktree remove` deletes the store with the admin
    // dir and the archive cannot cover it.
    // 日本語
    // サブモジュール内の迷子のコミット（stray）により、そのオブジェクトストアがその作業の唯一のコピーになる。deinit で作業ディレクトリは
    // 空になる。gitlink をインデックスから削除しても（ステージ時もコミット後も）modules の走査を回避してはならない —
    // `git worktree remove` は管理用ディレクトリと一緒にストアを削除し、アーカイブではそれを保存できない。
    const subRoot = path.join(repoParent, 'subrepo');
    await fs.mkdir(subRoot);
    await initRepo(subRoot);
    execFileSync(
      'git',
      [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '-q',
        subRoot,
        'lib',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    git(repoRoot, 'commit', '-qm', 'add submodule', '--no-verify');
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree('r96-rm', 'main');
    expect(result.success).toBe(true);
    const wt = result.worktree!.path;
    execFileSync(
      'git',
      [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'update',
        '--init',
        '-q',
        'lib',
      ],
      { cwd: wt, encoding: 'utf8' },
    );
    git(path.join(wt, 'lib'), 'config', 'user.email', 't@e.com');
    git(path.join(wt, 'lib'), 'config', 'user.name', 't');
    git(
      path.join(wt, 'lib'),
      'commit',
      '-qm',
      'stray',
      '--allow-empty',
      '--no-verify',
    );
    git(wt, 'submodule', 'deinit', '-q', '-f', 'lib');
    // Staged removal: the gitlink leaves the index, the store persists.
    // 日本語: ステージした削除: gitlink はインデックスから消えるが、ストアは残る。
    git(wt, 'update-index', '--force-remove', 'lib');
    expect(git(wt, 'ls-files', '--stage')).not.toContain('160000');
    await expect(worktreeHasWork(wt)).resolves.toBe(true);
    // Committed removal: same store, still no gitlink anywhere.
    // 日本語: コミットした削除: ストアは同じで、gitlink はどこにも無い。
    git(wt, 'commit', '-qm', 'drop submodule', '--no-verify');
    await expect(worktreeHasWork(wt)).resolves.toBe(true);
  });

  it('a clean populated gitlink without a modules store reads as work (P1 arm)', async () => {
    // An embedded-.git submodule (cloned, not absorbed) at the recorded SHA:
    // status alone reads CLEAN and there is NO modules entry, so only the
    // populated-directory arm of the gitlink probe can preserve. (An
    // absorbed submodule would be rescued by the unconditional modules
    // scan, leaving this arm unwitnessed.)
    // 日本語
    // 埋め込み .git 型のサブモジュール（clone しただけで absorb していない）が記録済み SHA にある状態: status だけなら「きれい」で
    // modules のエントリも「無い」ので、保護できるのは gitlink 調査の「中身のあるディレクトリ」分岐だけ。（absorb 済みの
    // サブモジュールなら無条件の modules 走査で救われてしまい、この分岐の証人にならない。）
    const subRoot = path.join(repoParent, 'subrepo');
    await fs.mkdir(subRoot);
    await initRepo(subRoot);
    const subSha = git(subRoot, 'rev-parse', 'HEAD');
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree('r96-populated', 'main');
    expect(result.success).toBe(true);
    const wt = result.worktree!.path;
    execFileSync('git', ['clone', '-q', subRoot, 'lib'], {
      cwd: wt,
      encoding: 'utf8',
    });
    git(wt, 'update-index', '--add', '--cacheinfo', `160000,${subSha},lib`);
    // Commit the gitlink so status reads CLEAN (a staged add would be work
    // by itself and mask the arm under test).
    // 日本語
    // gitlink をコミットして status をきれいにする（ステージした追加はそれ自体が作業となり、検証したい分岐を覆い隠してしまう）。
    git(wt, 'commit', '-qm', 'gitlink', '--no-verify');
    expect(git(wt, 'status', '--porcelain')).toBe('');
    await expect(worktreeHasWork(wt)).resolves.toBe(true);
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'an unreadable submodule object store still reads as work (R7-1)',
    async () => {
      // EACCES on <git-dir>/modules (a store created by another user) must
      // fail closed, not answer "no store": the blanket catch let the reaper
      // delete the only copy of the submodule's unpushed commits.
      // 日本語
      // <git-dir>/modules での EACCES（別ユーザーが作ったストア）は「ストアなし」と答えるのではなく fail-closed にしなければならない:
      // 何でも握りつぶす catch のせいで、掃除処理がサブモジュールの未 push コミットの唯一のコピーを削除していた。
      const subRoot = path.join(repoParent, 'subrepo');
      await fs.mkdir(subRoot);
      await initRepo(subRoot);
      execFileSync(
        'git',
        [
          '-c',
          'protocol.file.allow=always',
          'submodule',
          'add',
          '-q',
          subRoot,
          'lib',
        ],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      git(repoRoot, 'commit', '-qm', 'add submodule', '--no-verify');
      const service = new GitWorktreeService(repoRoot);
      const result = await service.createUserWorktree('r96-eacces', 'main');
      expect(result.success).toBe(true);
      const wt = result.worktree!.path;
      execFileSync(
        'git',
        [
          '-c',
          'protocol.file.allow=always',
          'submodule',
          'update',
          '--init',
          '-q',
          'lib',
        ],
        { cwd: wt, encoding: 'utf8' },
      );
      git(wt, 'submodule', 'deinit', '-q', '-f', 'lib');
      git(wt, 'update-index', '--force-remove', 'lib');
      // Commit the removal so status reads CLEAN: a staged deletion would
      // read as work by itself and mask the EACCES arm under test.
      // 日本語
      // 削除をコミットして status をきれいにする: ステージした削除はそれ自体が作業と読まれ、検証したい EACCES の分岐を覆い隠してしまう。
      git(wt, 'commit', '-qm', 'drop lib', '--no-verify');
      expect(git(wt, 'status', '--porcelain')).toBe('');
      const modulesDir = path.resolve(
        wt,
        git(wt, 'rev-parse', '--git-dir'),
        'modules',
      );
      await fs.chmod(modulesDir, 0o000);
      try {
        await expect(worktreeHasWork(wt)).resolves.toBe(true);
      } finally {
        await fs.chmod(modulesDir, 0o755);
      }
    },
  );

  // 【補足】carriedOverlayStillHeldBySource(source, entries, worktreePath) は、元チェックアウトがまだ持ち越し内容を保持しているか
  // （＝ worktree をアーカイブなしで消してよいか）を判定する。ここでは、無関係な外側のリポジトリをおとりにしても
  // 「同じリポジトリか」の確認で拒否されることを確認する。
  it('the source check refuses an unrelated enclosing repository (round-7)', async () => {
    await makeDirty(repoRoot);
    const { worktree, carriedEntries } = await createCarried('r96-unrelated');
    // A corrupted source checkout whose .git is gone discovers the ENCLOSING
    // repo via upward discovery; if that repo happens to hold the overlay
    // content (the R5-14 decoy), the waiver must still be refused — the
    // carry comes from a checkout of the managed worktree's own repository.
    // 日本語
    // .git を失った壊れた元チェックアウトは、上位探索で「外側の」リポジトリを見つける。そのリポジトリがたまたまオーバーレイの内容を
    // 保持していても（R5-14 のおとり）、免除は拒否されなければならない — 持ち越しは管理下 worktree 自身のリポジトリの
    // チェックアウトから来るものだから。
    const outer = path.join(repoParent, 'outer');
    await fs.mkdir(outer);
    await initRepo(outer);
    // The enclosing repo's TOP holds the overlay content byte-for-byte, so
    // without the same-repository check the identities would match and the
    // waiver would be wrongly granted.
    // 日本語
    // 外側リポジトリのトップはオーバーレイの内容をバイト単位で同じに保持しているので、同一リポジトリの確認が無ければ
    // 同一性が一致して、免除が誤って許可されてしまう。
    await fs.writeFile(path.join(outer, 'README.md'), 'dirty-unstaged\n');
    await fs.writeFile(path.join(outer, 'tracked.txt'), 'dirty-staged\n');
    await fs.writeFile(path.join(outer, 'untracked.txt'), 'dirty-untracked\n');
    const decoy = path.join(outer, 'sub');
    await fs.mkdir(decoy);
    await expect(
      carriedOverlayStillHeldBySource(decoy, carriedEntries, worktree.path),
    ).resolves.toBe(false);
    // The real source, resolved from a subdirectory, is still authorized.
    // 日本語: 本物の元チェックアウトは、サブディレクトリから解決した場合でも引き続き許可される。
    // 【注意: 実装との差異】コメントは「サブディレクトリから解決」とあるが、下のコードは repoRoot（トップ）をそのまま渡している。
    // サブディレクトリからの解決は後の 'resolves a subdirectory carry source…' テストで検証している。
    await expect(
      carriedOverlayStillHeldBySource(repoRoot, carriedEntries, worktree.path),
    ).resolves.toBe(true);
  });

  // 【補足】git が追跡するモード変更（所有者の実行ビット）は作業、git から見えないモード変更（group/other のビット）は作業なし。
  it.skipIf(!arePermissionBitsEnforced())(
    'a mode change git tracks reads as work; a git-invisible one stays clean (R6-2)',
    async () => {
      await fs.writeFile(
        path.join(repoRoot, 'run.sh'),
        '#!/bin/sh\necho base\n',
      );
      git(repoRoot, 'add', 'run.sh');
      git(repoRoot, 'commit', '-qm', 'run', '--no-verify');
      await fs.chmod(path.join(repoRoot, 'run.sh'), 0o755);
      await fs.writeFile(
        path.join(repoRoot, 'run.sh'),
        '#!/bin/sh\necho dirty\n',
      );
      await makeDirty(repoRoot);
      const { worktree, carriedEntries } = await createCarried('r96-exec');
      expect(carriedEntries.find((e) => e.path === 'run.sh')?.executable).toBe(
        true,
      );
      // 0755→0710 keeps the owner exec bit: git sees no mode change, so the
      // pristine overlay still reads clean (no false positive).
      // 日本語
      // 0755→0710 は所有者の実行ビットを保つ: git にはモード変更が見えないので、手付かずのオーバーレイは
      // 引き続ききれいと読まれる（誤検知なし）。
      await fs.chmod(path.join(worktree.path, 'run.sh'), 0o710);
      await expect(
        worktreeHasWork(worktree.path, carriedEntries),
      ).resolves.toBe(false);
      // 0755→0655 removes the owner exec bit (git: 100755→100644) while
      // group/other exec remain: a wider mask would waive this tracked mode
      // change and lose it with the checkout.
      // 日本語
      // 0755→0655 は所有者の実行ビットを外す（git: 100755→100644）が、group/other の実行ビットは残る:
      // より広いマスクで判定すると、この追跡されるモード変更を免除してしまい、チェックアウトと一緒に失われる。
      await fs.chmod(path.join(worktree.path, 'run.sh'), 0o655);
      await expect(
        worktreeHasWork(worktree.path, carriedEntries),
      ).resolves.toBe(true);
    },
  );

  // 【補足】セッションがサブディレクトリへ移動（/cd）していて carriedFrom がサブディレクトリを指していても、
  // オーバーレイのパスはリポジトリ相対なので、チェックアウトのトップに解決して比較することを確認する。
  it('the source check resolves a subdirectory carry source to the checkout top (round-6)', async () => {
    await makeDirty(repoRoot);
    const { worktree, carriedEntries } = await createCarried('r96-subdir');
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      false,
    );
    // A session /cd'd below the top: carriedFrom names the subdirectory,
    // but the overlay paths are repo-relative.
    // 日本語
    // トップより下へ /cd したセッション: carriedFrom はサブディレクトリを指すが、オーバーレイのパスはリポジトリ相対。
    await fs.mkdir(path.join(repoRoot, 'sub'));
    await expect(
      carriedOverlayStillHeldBySource(
        path.join(repoRoot, 'sub'),
        carriedEntries,
      ),
    ).resolves.toBe(true);
  });

  // 【補足】削除だけのオーバーレイ（全エントリの hash が null）で元チェックアウトが消えている場合は拒否する。
  it('an all-deletions overlay with a gone source is refused (round-6)', async () => {
    await fs.rm(path.join(repoRoot, 'tracked.txt'));
    const { carriedEntries } = await createCarried('r96-alldel');
    expect(carriedEntries.length).toBeGreaterThan(0);
    expect(carriedEntries.every((e) => e.hash === null)).toBe(true);
    // Absent paths lstat as ENOENT; without a source-readability check they
    // would masquerade as "still absent" in a source that no longer exists.
    // 日本語
    // 存在しないパスは lstat で ENOENT になる。元を読めるかの確認が無いと、もう存在しない元の中で
    // 「まだ存在しない（＝削除が保持されている）」と偽装されてしまう。
    await expect(
      carriedOverlayStillHeldBySource(
        path.join(repoParent, 'gone'),
        carriedEntries,
      ),
    ).resolves.toBe(false);
  });

  // 【補足】持ち越した削除（ファイルが無い状態）について、元側の同じパスがディレクトリになっていたら「保持していない」と判定する。
  it('refuses a carried deletion when the source now holds a directory', async () => {
    await fs.rm(path.join(repoRoot, 'tracked.txt'));
    const { worktree, carriedEntries } = await createCarried(
      'r96-source-directory',
    );
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      false,
    );
    await expect(
      carriedOverlayStillHeldBySource(repoRoot, carriedEntries, worktree.path),
    ).resolves.toBe(true);
    await fs.mkdir(path.join(repoRoot, 'tracked.txt'));
    await expect(
      carriedOverlayStillHeldBySource(repoRoot, carriedEntries, worktree.path),
    ).resolves.toBe(false);
  });

  // 【補足】元が持ち越し内容を保持している間だけ、アーカイブなし削除を許可する（R5-2）。元が再編集したり読めなくなったりしたら拒否。
  it('the source-side check authorizes the no-archive delete only while the source holds the overlay (R5-2)', async () => {
    await makeDirty(repoRoot);
    const { worktree, carriedEntries } = await createCarried('r96-source');
    await expect(worktreeHasWork(worktree.path, carriedEntries)).resolves.toBe(
      false,
    );
    // The source still holds every carried identity: collecting the pristine
    // worktree without an archive loses nothing.
    // 日本語
    // 元は持ち越したすべての同一性をまだ保持している: 手付かずの worktree をアーカイブなしで回収しても何も失わない。
    await expect(
      carriedOverlayStillHeldBySource(repoRoot, carriedEntries),
    ).resolves.toBe(true);
    // The source re-edits a carried file: the worktree now holds the only
    // copy of the carry-time content, so the no-archive delete is refused.
    // 日本語
    // 元が持ち越したファイルを再編集した: 持ち越し時点の内容の唯一のコピーは worktree 側にあるので、アーカイブなし削除は拒否される。
    await fs.writeFile(
      path.join(repoRoot, 'untracked.txt'),
      'source-moved-on\n',
    );
    await expect(
      carriedOverlayStillHeldBySource(repoRoot, carriedEntries),
    ).resolves.toBe(false);
    // An unreadable source is fail-closed too.
    // 日本語: 読めない元も fail-closed（拒否）。
    await expect(
      carriedOverlayStillHeldBySource(
        path.join(repoParent, 'gone'),
        carriedEntries,
      ),
    ).resolves.toBe(false);
  });
});
