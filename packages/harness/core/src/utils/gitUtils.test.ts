/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fsPromises from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import {
  mkdtemp,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import {
  createGitCommandEnv,
  findGitRootAsync,
  GitMetadataProbeTimeoutError,
  isGitWorktree,
  isGitWorktreeAsync,
  readGitHead,
  resolveGitRepositoryLayout,
} from './gitUtils.js';

// 【補足】このファイルの役割: gitUtils.ts の Git メタデータ読み取り処理のテスト。
// gitUtils.ts は `git` コマンドを起動せずに .git ディレクトリ/ファイル・HEAD・commondir・
// packed-refs を直接読み、リポジトリのルートやリンクされたワークツリー（git worktree）を判定する。
// 呼び出し元は config/storage.ts、services/worktreeService.ts、context/system-context.ts など。
// テストは一時ディレクトリに「偽の .git 構造」を作って、正常系・異常系（シンボリックリンク、
// 権限エラー、タイムアウト、不正な HEAD）を検証する。
// throwOnError: true の「厳格モード（strict mode）」では I/O エラーを呼び出し元へ投げ、
// 既定では null（Git ではない）として扱う、という 2 つのモードの違いが主な検証ポイント。

// 【補足】各テストで作った一時ディレクトリを記録し、afterEach でまとめて削除するための配列。
const tempRoots: string[] = [];

// 【補足】OS の一時ディレクトリ配下に一意なディレクトリを作る。
// mkdtemp は Java の Files.createTempDirectory に相当する。
async function createTempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'test-git-layout-'));
  tempRoots.push(root);
  return root;
}

// 【補足】本物の Git ディレクトリとして認められる最低限の構造（objects/ と refs/heads/）を作る。
// gitUtils.ts は HEAD だけの .git を「Git ではない」と判定するため（下の
// 'rejects a Git directory that only contains HEAD' を参照）、多くのテストでこれを使う。
async function createGitStorage(gitDir: string): Promise<void> {
  await Promise.all([
    mkdir(path.join(gitDir, 'objects'), { recursive: true }),
    mkdir(path.join(gitDir, 'refs', 'heads'), { recursive: true }),
  ]);
}

// A mutable mock namespace permits targeted failures without spying on native
// ESM exports, whose properties are non-configurable.
//
// 日本語
// 変更可能なモック名前空間にしておくことで、ネイティブ ESM のエクスポート
// （プロパティが変更不可＝non-configurable）を直接 spy せずに、狙った箇所だけ失敗させられる。
// 【補足】ESM モジュールのエクスポートはそのままでは vi.spyOn で差し替えられない。
// 中身を元のまま展開したオブジェクトでモジュールを置き換えることで、
// テスト中に vi.spyOn(fsPromises, 'realpath') などが使えるようになる。
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
}));

// 【補足】各テスト後に spy・偽タイマーを元に戻し、作った一時ディレクトリを全削除する。
// splice(0) で配列を空にしつつ中身を取り出している。
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all(
    tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

// 【補足】findGitRootAsync: .git マーカー（ディレクトリまたはファイル）を親方向へ探して
// チェックアウトのルートを返す。HEAD などが読めなくてもルートだけは見つけられることが要件。
describe('findGitRootAsync', () => {
  // 【補足】.git がディレクトリ（通常のリポジトリ）でもファイル（ワークツリーやサブモジュール）でも
  // ルートと認識し、その際にファイルを open しない（＝中身を読まない軽量な判定）ことを確認する。
  it.each(['directory', 'file'])(
    'recognizes a .git %s without reading HEAD or worktree metadata',
    async (kind) => {
      const root = await realpath(await createTempRoot());
      const child = path.join(root, 'src');
      await mkdir(child);
      if (kind === 'directory') await mkdir(path.join(root, '.git'));
      else await writeFile(path.join(root, '.git'), 'gitdir: unavailable\n');
      const read = vi.spyOn(fsPromises, 'open');
      await expect(findGitRootAsync(child)).resolves.toBe(root);
      expect(read).not.toHaveBeenCalled();
    },
  );

  // 【補足】作業ディレクトリがシンボリックリンク（Windows ではジャンクション）の場合、
  // リンク元の論理パスではなく実体パスの親をたどって .git を探すことを確認する。
  // alias の論理上の親（root）には .git がないので、実体側を見ないと見つからない。
  it('discovers the physical ancestors of a symlink cwd', async () => {
    const root = await realpath(await createTempRoot());
    const repo = path.join(root, 'repo');
    const nested = path.join(repo, 'src');
    await mkdir(nested, { recursive: true });
    await mkdir(path.join(repo, '.git'));
    const alias = path.join(root, 'alias');
    await symlink(
      nested,
      alias,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await expect(findGitRootAsync(alias, { throwOnError: true })).resolves.toBe(
      repo,
    );
    await expect(findGitRootAsync(root)).resolves.toBeNull();
  });

  // 【補足】前半: realpath が EACCES で失敗したとき、厳格モードでは null（非 Git）にせず
  // そのエラーを投げる。後半: realpath が永遠に解決しない Promise を返す（遅いネットワーク
  // マウントを模擬）場合、timeoutMs 経過で GitMetadataProbeTimeoutError になることを、
  // 偽タイマー（vi.useFakeTimers）で時間を進めて確認する。
  it('distinguishes I/O failure from non-Git for strict callers and bounds slow discovery', async () => {
    const root = await createTempRoot();
    const error = Object.assign(new Error('denied'), { code: 'EACCES' });
    vi.spyOn(fsPromises, 'realpath').mockRejectedValue(error);
    await expect(findGitRootAsync(root, { throwOnError: true })).rejects.toBe(
      error,
    );
    vi.mocked(fsPromises.realpath).mockImplementation(
      () => new Promise(() => {}),
    );
    vi.useFakeTimers();
    const result = findGitRootAsync(root, {
      timeoutMs: 10,
      throwOnError: true,
    }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10);
    expect(await result).toBeInstanceOf(GitMetadataProbeTimeoutError);
  });
});

// 【補足】resolveGitRepositoryLayout: git を起動せずに、ワークツリーのルート・gitDir・
// commonDir・リンクされたワークツリーかどうか（isWorktree）を返す。
// 不正・危険なメタデータは null として拒否する（セキュリティ上の防御）。
describe('resolveGitRepositoryLayout', () => {
  // 【補足】探索は親方向のみで、子ディレクトリ内の .git（child/.git）は見ない。
  // realpath の呼び出しが 2 回（各呼び出しで 1 回ずつ）であることで、余計な探索がないことも確認。
  it('returns null for a non-Git directory without descending into child repos', async () => {
    const root = await createTempRoot();
    const resolvePath = vi.spyOn(fsPromises, 'realpath');
    await expect(
      resolveGitRepositoryLayout(root, { throwOnError: true }),
    ).resolves.toBeNull();

    const childGitDir = path.join(root, 'child', '.git');
    await createGitStorage(childGitDir);
    await writeFile(path.join(childGitDir, 'HEAD'), 'ref: refs/heads/main\n');
    await expect(
      resolveGitRepositoryLayout(root, { throwOnError: true }),
    ).resolves.toBeNull();
    expect(resolvePath).toHaveBeenCalledTimes(2);
  });

  // 【補足】本物の `git init` で作ったリポジトリに対し、シンボリックリンク経由でも
  // 実際の git コマンド（rev-parse）と同じ判定結果になることを確認する互換性テスト。
  // 通常モード・厳格モードの両方で worktreeRoot が実体パスになることを見る。
  it('matches Git for a workspace symlink pointing into a real repository', async () => {
    const root = await createTempRoot();
    const repo = path.join(root, 'repo');
    const nested = path.join(repo, 'src');
    const alias = path.join(root, 'workspace');
    await mkdir(nested, { recursive: true });
    const env = createGitCommandEnv();
    execFileSync('git', ['init', '--quiet', repo], { env });
    await symlink(nested, alias, process.platform === 'win32' ? 'junction' : 'dir');
    expect(
      execFileSync('git', ['-C', alias, 'rev-parse', '--is-inside-work-tree'], {
        env,
        encoding: 'utf8',
      }).trim(),
    ).toBe('true');
    for (const throwOnError of [false, true]) {
      const layout = await resolveGitRepositoryLayout(alias, { throwOnError });
      expect(layout?.worktreeRoot).toBe(await realpath(repo));
      expect(layout?.isWorktree).toBe(false);
    }
  });

  // 【補足】ディレクトリではなく通常ファイルを渡した場合、既定は null、
  // 厳格モードでは ENOTDIR エラーをそのまま投げる。
  it('preserves ENOTDIR from marker discovery only in strict mode', async () => {
    const root = await createTempRoot();
    const file = path.join(root, 'not-a-directory');
    await writeFile(file, 'not a directory');

    await expect(resolveGitRepositoryLayout(file)).resolves.toBeNull();
    await expect(
      resolveGitRepositoryLayout(file, { throwOnError: true }),
    ).rejects.toMatchObject({ code: 'ENOTDIR' });
  });

  // 【補足】lstat の 1 回目（.git マーカーの確認）は成功させ、2 回目（.git 内の検証）を
  // EACCES で失敗させる。mockResolvedValueOnce/mockRejectedValueOnce で呼び出し順ごとに
  // 結果を変えている。厳格モードのときだけエラーが伝播することを確認する。
  it('preserves directory validation errors only in strict mode', async () => {
    const root = await createTempRoot();
    const gitDir = path.join(root, '.git');
    await createGitStorage(gitDir);
    await writeFile(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
    const markerStat = await fsPromises.lstat(gitDir);
    const error = Object.assign(new Error('permission denied'), {
      code: 'EACCES',
    });
    const stat = vi.spyOn(fsPromises, 'lstat');

    for (const throwOnError of [false, true]) {
      stat.mockResolvedValueOnce(markerStat).mockRejectedValueOnce(error);
      const probe = resolveGitRepositoryLayout(root, { throwOnError });
      if (throwOnError) {
        await expect(probe).rejects.toBe(error);
      } else {
        await expect(probe).resolves.toBeNull();
      }
    }
  });

  // 【補足】realpath（パスの正規化 canonicalization）が失敗した場合、既定モードでは
  // 元のパスにフォールバックしてレイアウトを返す（null ではない）が、厳格モードでは
  // フォールバックせずエラーを投げることを確認する。
  it('preserves canonicalization errors instead of falling back in strict mode', async () => {
    const root = await createTempRoot();
    await createGitStorage(path.join(root, '.git'));
    await writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const error = Object.assign(new Error('permission denied'), {
      code: 'EACCES',
    });
    const resolvePath = vi.spyOn(fsPromises, 'realpath');

    resolvePath.mockRejectedValueOnce(error);
    await expect(resolveGitRepositoryLayout(root)).resolves.not.toBeNull();
    resolvePath.mockRejectedValueOnce(error);
    await expect(
      resolveGitRepositoryLayout(root, { throwOnError: true }),
    ).rejects.toBe(error);
  });

  // 【補足】最初のワークスペースパスの realpath がハングしても、探索全体と同じ締め切り
  // （timeoutMs）で打ち切られることを確認する。打ち切り後は lstat まで進まないこと、
  // 残留タイマーがない（getTimerCount() が 0＝タイマーリークなし）ことも検証している。
  // assertion を先に作ってから時間を進めるのは、拒否された Promise が未処理扱いになるのを防ぐため。
  it.each([false, true])(
    'bounds initial workspace realpath with the same deadline (throwOnError=%s)',
    async (throwOnError) => {
      const root = await createTempRoot();
      await createGitStorage(path.join(root, '.git'));
      await writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      const markerStat = await fsPromises.lstat(path.join(root, '.git'));
      vi.useFakeTimers();
      vi.spyOn(fsPromises, 'realpath').mockImplementationOnce(
        () => new Promise<string>(() => {}),
      );
      const stat = vi.spyOn(fsPromises, 'lstat').mockResolvedValue(markerStat);
      const probe = resolveGitRepositoryLayout(root, {
        timeoutMs: 10,
        throwOnError,
      });
      const assertion = (async () => {
        if (throwOnError) {
          await expect(probe).rejects.toBeInstanceOf(GitMetadataProbeTimeoutError);
        } else {
          await expect(probe).resolves.toBeNull();
        }
      })();

      await vi.advanceTimersByTimeAsync(10);
      await assertion;
      expect(stat).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  // 【補足】通常のチェックアウトでは gitDir と commonDir が同じ .git になり、isWorktree は false。
  it('finds a primary checkout from a nested directory', async () => {
    const root = await createTempRoot();
    const nested = path.join(root, 'src', 'nested');
    await createGitStorage(path.join(root, '.git'));
    await writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await mkdir(nested, { recursive: true });

    const layout = await resolveGitRepositoryLayout(nested);
    const canonicalRoot = await realpath(root);

    expect(layout).toEqual({
      worktreeRoot: canonicalRoot,
      gitDir: path.join(canonicalRoot, '.git'),
      commonDir: path.join(canonicalRoot, '.git'),
      isWorktree: false,
    });
  });

  // 【補足】`git worktree add` で作られる構造を手作りして検証する:
  //   1. ワークツリー側の .git は「gitdir: <本体の .git/worktrees/feature>」と書かれたファイル
  //   2. その private gitdir には commondir（本体 .git への相対パス '../..'）と HEAD がある
  //   3. private gitdir の gitdir ファイルはワークツリーの .git を逆参照する（相互参照の一致を検証）
  // 結果として gitDir は private 側、commonDir は本体 .git、isWorktree は true になる。
  it('resolves a linked worktree from .git and commondir files', async () => {
    const repositoryRoot = await createTempRoot();
    const worktreeRoot = path.join(
      repositoryRoot,
      '.qwen',
      'worktrees',
      'feature',
    );
    const privateGitDir = path.join(
      repositoryRoot,
      '.git',
      'worktrees',
      'feature',
    );
    await mkdir(privateGitDir, { recursive: true });
    await createGitStorage(path.join(repositoryRoot, '.git'));
    await mkdir(worktreeRoot, { recursive: true });
    await writeFile(
      path.join(worktreeRoot, '.git'),
      `gitdir: ${privateGitDir}\n`,
    );
    await writeFile(path.join(privateGitDir, 'commondir'), '../..\n');
    await writeFile(path.join(privateGitDir, 'HEAD'), 'ref: refs/heads/feature\n');
    await writeFile(path.join(privateGitDir, 'gitdir'), `${path.join(worktreeRoot, '.git')}\n`);

    const layout = await resolveGitRepositoryLayout(worktreeRoot);
    const canonicalRepositoryRoot = await realpath(repositoryRoot);
    const canonicalWorktreeRoot = await realpath(worktreeRoot);

    expect(layout).toEqual({
      worktreeRoot: canonicalWorktreeRoot,
      gitDir: path.join(
        canonicalRepositoryRoot,
        '.git',
        'worktrees',
        'feature',
      ),
      commonDir: path.join(canonicalRepositoryRoot, '.git'),
      isWorktree: true,
    });
    await expect(isGitWorktreeAsync(worktreeRoot)).resolves.toBe(true);
  });

  // 【補足】.git がファイルなのに「gitdir: ...」行がない場合は Git とみなさない。
  it('rejects a .git file without a gitdir pointer', async () => {
    const root = await createTempRoot();
    await writeFile(path.join(root, '.git'), 'not a git pointer\n');

    await expect(resolveGitRepositoryLayout(root)).resolves.toBeNull();
  });

  // 【補足】private gitdir の逆参照（gitdir ファイル）が別の場所を指している場合は、
  // 偽装・壊れたワークツリーとみなして拒否（null）する。
  it('rejects a linked worktree whose private gitdir points elsewhere', async () => {
    const repositoryRoot = await createTempRoot();
    const worktreeRoot = path.join(repositoryRoot, 'worktree');
    const privateGitDir = path.join(
      repositoryRoot,
      '.git',
      'worktrees',
      'worktree',
    );
    await mkdir(privateGitDir, { recursive: true });
    await createGitStorage(path.join(repositoryRoot, '.git'));
    await mkdir(worktreeRoot, { recursive: true });
    await writeFile(
      path.join(worktreeRoot, '.git'),
      `gitdir: ${privateGitDir}\n`,
    );
    await writeFile(path.join(privateGitDir, 'commondir'), '../..\n');
    await writeFile(path.join(privateGitDir, 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(path.join(privateGitDir, 'gitdir'), '/tmp/not-this-worktree/.git\n');

    await expect(resolveGitRepositoryLayout(worktreeRoot)).resolves.toBeNull();
  });

  // 【補足】objects/ や refs/ が無く HEAD だけの .git は、偽物・不完全なものとして拒否する。
  it('rejects a Git directory that only contains HEAD', async () => {
    const root = await createTempRoot();
    await mkdir(path.join(root, '.git'), { recursive: true });
    await writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');

    await expect(resolveGitRepositoryLayout(root)).resolves.toBeNull();
  });

  // 【補足】.git 自体や .git/HEAD がシンボリックリンクの場合は、リポジトリ外のファイルを
  // 読まされる危険があるため拒否する。厳格モードでもエラーではなく null（非 Git）扱い。
  it('rejects symlinked .git markers and HEAD files', async () => {
    const root = await createTempRoot();
    const externalGitDir = path.join(root, 'external-git');
    await createGitStorage(externalGitDir);
    await writeFile(
      path.join(externalGitDir, 'HEAD-target'),
      'ref: refs/heads/main\n',
    );
    await symlink(externalGitDir, path.join(root, '.git'));
    await expect(resolveGitRepositoryLayout(root)).resolves.toBeNull();
    await expect(
      resolveGitRepositoryLayout(root, { throwOnError: true }),
    ).resolves.toBeNull();

    await rm(path.join(root, '.git'));
    await mkdir(path.join(root, '.git'), { recursive: true });
    await createGitStorage(path.join(root, '.git'));
    await symlink(
      path.join(externalGitDir, 'HEAD-target'),
      path.join(root, '.git', 'HEAD'),
    );
    await expect(resolveGitRepositoryLayout(root)).resolves.toBeNull();
  });

  // 【補足】HEAD が大きすぎる（4096 バイト超）場合と、ref 名にパストラバーサル
  // （'..\\..\\outside'）を含む場合を拒否する。巨大ファイルの読み込みやリポジトリ外への
  // 参照を防ぐ防御。
  it('rejects oversized or unsafe HEAD metadata', async () => {
    const root = await createTempRoot();
    await createGitStorage(path.join(root, '.git'));
    await writeFile(path.join(root, '.git', 'HEAD'), 'x'.repeat(4097));
    await expect(resolveGitRepositoryLayout(root)).resolves.toBeNull();

    await writeFile(
      path.join(root, '.git', 'HEAD'),
      'ref: refs/heads/..\\..\\outside\n',
    );
    await expect(resolveGitRepositoryLayout(root)).resolves.toBeNull();
  });

  // 【補足】timeoutMs: 0 で即時タイムアウトさせ、throwOnTimeout: true なら
  // GitMetadataProbeTimeoutError として呼び出し元に伝わることを確認する。
  it('bounds the full metadata probe and can preserve timeout errors', async () => {
    const root = await createTempRoot();
    await createGitStorage(path.join(root, '.git'));
    await writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');

    await expect(
      resolveGitRepositoryLayout(root, {
        timeoutMs: 0,
        throwOnTimeout: true,
      }),
    ).rejects.toBeInstanceOf(GitMetadataProbeTimeoutError);
  });
});

// 【補足】readGitHead: git を起動せずに現在のブランチ名とコミットハッシュを読む。
// ref は「ルーズ ref（refs/heads/<name> ファイル）」→「packed-refs」の順で解決される。
describe('readGitHead', () => {
  // 【補足】ワークツリーの HEAD は private gitdir にあるが、ref ファイルは共有の
  // commonDir（本体 .git/refs/heads/feature）から読むことを確認する。
  it('reads a linked worktree branch and loose commit ref', async () => {
    const repositoryRoot = await createTempRoot();
    const worktreeRoot = path.join(
      repositoryRoot,
      '.qwen',
      'worktrees',
      'feature',
    );
    const privateGitDir = path.join(
      repositoryRoot,
      '.git',
      'worktrees',
      'feature',
    );
    const commit = 'a'.repeat(40);
    await createGitStorage(path.join(repositoryRoot, '.git'));
    await mkdir(privateGitDir, { recursive: true });
    await mkdir(worktreeRoot, { recursive: true });
    await writeFile(
      path.join(worktreeRoot, '.git'),
      `gitdir: ${privateGitDir}\n`,
    );
    await writeFile(path.join(privateGitDir, 'commondir'), '../..\n');
    await writeFile(path.join(privateGitDir, 'HEAD'), 'ref: refs/heads/feature\n');
    await writeFile(path.join(privateGitDir, 'gitdir'), `${path.join(worktreeRoot, '.git')}\n`);
    await writeFile(
      path.join(repositoryRoot, '.git', 'refs', 'heads', 'feature'),
      `${commit}\n`,
    );

    const layout = await resolveGitRepositoryLayout(worktreeRoot);
    expect(layout).not.toBeNull();
    await expect(readGitHead(layout!)).resolves.toEqual({
      ref: 'refs/heads/feature',
      branch: 'feature',
      commit,
    });
  });

  // 【補足】ルーズ ref がない場合に packed-refs（`git gc` などで ref をまとめたファイル）から
  // コミットを読む。先頭の '#' 行はヘッダーとして無視される。
  it('reads a commit from packed-refs', async () => {
    const root = await createTempRoot();
    const commit = 'b'.repeat(40);
    await createGitStorage(path.join(root, '.git'));
    await writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(
      path.join(root, '.git', 'packed-refs'),
      `# pack-refs with: peeled fully-peeled\n${commit} refs/heads/main\n`,
    );

    const layout = await resolveGitRepositoryLayout(root);
    expect(layout).not.toBeNull();
    await expect(readGitHead(layout!)).resolves.toEqual({
      ref: 'refs/heads/main',
      branch: 'main',
      commit,
    });
  });

  // 【補足】detached HEAD（HEAD にコミットハッシュが直接書かれている状態）では
  // ref/branch は無く commit だけが返る。
  it('reads a detached HEAD without resolving refs', async () => {
    const root = await createTempRoot();
    const commit = 'c'.repeat(40);
    await createGitStorage(path.join(root, '.git'));
    await writeFile(path.join(root, '.git', 'HEAD'), `${commit}\n`);

    const layout = await resolveGitRepositoryLayout(root);
    expect(layout).not.toBeNull();
    await expect(readGitHead(layout!)).resolves.toEqual({ commit });
  });
});

// 【補足】外部公開している補助関数の互換性テスト。
describe('public Git helpers', () => {
  // 【補足】isGitWorktree は公開 API として同期関数（Promise ではなく boolean を返す）のまま
  // であることを、`const result: boolean` という型注釈で型チェック時にも保証している。
  it('keeps isGitWorktree synchronous', async () => {
    const root = await createTempRoot();

    const result: boolean = isGitWorktree(root);

    expect(result).toBe(false);
  });

  // 【補足】createGitCommandEnv は内部で git を実行するときの環境変数を作る。
  // GIT_DIR / GIT_WORK_TREE / GIT_COMMON_DIR は `git -C` より優先されてしまい別リポジトリを
  // 操作する原因になるため除去し、PATH やプロキシ設定は残す。GIT_OPTIONAL_LOCKS=0 を付けて
  // 読み取り専用操作で index.lock を取らないようにしている。
  it('removes repository selector variables from internal Git environments', () => {
    const env = createGitCommandEnv({
      PATH: '/usr/bin',
      GIT_DIR: '/other/.git',
      GIT_WORK_TREE: '/other',
      GIT_COMMON_DIR: '/other/.git',
      HTTPS_PROXY: 'http://proxy.example',
    });

    expect(env).toEqual({
      GIT_OPTIONAL_LOCKS: '0',
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://proxy.example',
    });
  });
});
