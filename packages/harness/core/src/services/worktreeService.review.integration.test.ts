/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Review-ref (GitHub PR / GitLab MR) coverage for worktree creation.
 *
 * Git 操作均真实执行；竞态用例仅在命令边界插入另一轮真实 fetch。
 *
 * A local bare repository stands in for the forge. Provider detection reads the
 * origin URL, so the fixture directory is named to contain "github"/"gitlab".
 *
 * 日本語
 * worktree 作成時のレビュー参照（GitHub の PR / GitLab の MR）に関するテスト。
 *
 * （中国語の行の訳）Git 操作はすべて実際に実行する。競合状態（race）のテストケースでは、
 * コマンドの境界にもう 1 回本物の fetch を差し込むだけにしている。
 *
 * ローカルの bare リポジトリをフォージ（forge = GitHub/GitLab のようなホスティングサービス）の
 * 代わりに使う。プロバイダー判定は origin の URL を見て行うため、フィクスチャのディレクトリ名に
 * "github" / "gitlab" を含めている。
 *
 * 【補足】このファイルの役割: getOrCreateWorktree(repoRoot, slug, { prNumber }) が
 *   GitHub なら refs/pull/<N>/head、GitLab なら refs/merge-requests/<N>/head を fetch し、
 *   そのコミットで worktree を作ることを本物の git で確認する。fetch 結果は一時的な ref
 *   （refs/<slug>/worktree-fetch/...）に置かれ、作成後に削除される（残骸が残らないことも検証）。
 *   主な呼び出し元は CLI の `--worktree` / PR レビュー用 worktree 作成【推測】。
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import childProcess, {
  execFileSync,
  type ExecFileException,
  type ExecFileOptionsWithStringEncoding,
} from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { getOrCreateWorktree } from './worktreeService.js';

const tempPathSlug = process.env['BRAND_TEMP_PATH_SLUG'] || 'qwen-code';
const reviewFetchRefRoot = `refs/${tempPathSlug}/worktree-fetch`;

// 【補足】テスト用の git 実行ヘルパー。HOME と GIT_CONFIG_GLOBAL を差し替えて、
// 開発者マシンのグローバル git 設定（署名やフック等）の影響を受けないようにしている。
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    env: { ...process.env, HOME: cwd, GIT_CONFIG_GLOBAL: '/dev/null' },
  });
}

interface Fixture {
  root: string;
  repoRoot: string;
  /** Commit that only exists under the review ref. （レビュー ref の下にだけ存在するコミット） */
  reviewSha: string;
}

/**
 * Build a clone whose origin exposes `refName` pointing at a commit that is not
 * reachable from any branch, so a successful checkout proves the fetch happened.
 *
 * 日本語
 * origin が `refName` を公開しているクローンを作る。その ref はどのブランチからも到達できない
 * コミットを指すので、チェックアウトに成功すれば fetch が実際に行われた証拠になる。
 *
 * 【補足】手順:
 *   1. origin 用の bare リポジトリ（<forgeName>-origin.git）を作る
 *   2. seed リポジトリで base コミットを作り main に push
 *   3. 追加コミットを refName（例: refs/pull/11/head）にだけ push し、seed 側は reset で捨てる
 *   4. origin を clone したもの（clone/）をテスト対象の repoRoot とする
 */
async function createReviewFixture(
  forgeName: string,
  refName: string,
): Promise<Fixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-review-'));
  const originPath = path.join(root, `${forgeName}-origin.git`);
  const seedPath = path.join(root, 'seed');
  const repoRoot = path.join(root, 'clone');

  git(root, 'init', '-q', '--bare', '-b', 'main', originPath);

  await fs.mkdir(seedPath, { recursive: true });
  git(seedPath, 'init', '-q', '-b', 'main');
  git(seedPath, 'config', 'user.email', 'review@test.invalid');
  git(seedPath, 'config', 'user.name', 'Review Test');
  git(seedPath, 'config', 'core.hooksPath', '/dev/null');
  await fs.writeFile(path.join(seedPath, 'base.txt'), 'base\n');
  git(seedPath, 'add', '-A');
  git(seedPath, 'commit', '-qm', 'base');
  git(seedPath, 'remote', 'add', 'origin', originPath);
  git(seedPath, 'push', '-q', 'origin', 'main');

  // The review commit lives only under refName, never on a branch.
  // レビュー用コミットは refName の下にだけ置き、どのブランチにも載せない。
  await fs.writeFile(path.join(seedPath, 'review-only.txt'), 'from review\n');
  git(seedPath, 'add', '-A');
  git(seedPath, 'commit', '-qm', 'review change');
  const reviewSha = git(seedPath, 'rev-parse', 'HEAD').trim();
  git(seedPath, 'push', '-q', 'origin', `HEAD:${refName}`);
  git(seedPath, 'reset', '-q', '--hard', 'HEAD~1');

  git(root, 'clone', '-q', originPath, repoRoot);
  git(repoRoot, 'config', 'user.email', 'review@test.invalid');
  git(repoRoot, 'config', 'user.name', 'Review Test');
  git(repoRoot, 'config', 'core.hooksPath', '/dev/null');

  return { root, repoRoot, reviewSha };
}

describe(
  'getOrCreateWorktree review refs (real git)',
  // Each case builds a bare origin, a seed clone, and fetches a review ref.
  // The repository-root vitest config does not raise the default 5s timeout.
  // 各ケースで bare origin と seed クローンを作り、レビュー ref を fetch する（重い）。
  // リポジトリルートの vitest 設定はデフォルトの 5 秒タイムアウトを延ばさないので、ここで 60 秒に設定する。
  { timeout: 60_000 },
  () => {
  const fixtures: string[] = [];

  // 【補足】spyOn で差し替えた childProcess.execFile を戻した後、syncBuiltinESMExports() で
  // ESM の名前付きエクスポート側にも反映させる（下の競合テストの説明を参照）。
  afterEach(async () => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    while (fixtures.length > 0) {
      const dir = fixtures.pop();
      if (dir) await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('fetches a GitHub pull request head', async () => {
    const fixture = await createReviewFixture('github', 'refs/pull/11/head');
    fixtures.push(fixture.root);

    const result = await getOrCreateWorktree(fixture.repoRoot, 'pr-11', {
      prNumber: 11,
    });

    expect(result.headCommit).toBe(fixture.reviewSha);
    await expect(
      fs.readFile(path.join(result.worktreePath, 'review-only.txt'), 'utf-8'),
    ).resolves.toBe('from review\n');
  });

  it('fetches a GitLab merge request head', async () => {
    const fixture = await createReviewFixture(
      'gitlab',
      'refs/merge-requests/22/head',
    );
    fixtures.push(fixture.root);

    const result = await getOrCreateWorktree(fixture.repoRoot, 'pr-22', {
      prNumber: 22,
    });

    expect(result.headCommit).toBe(fixture.reviewSha);
    await expect(
      fs.readFile(path.join(result.worktreePath, 'review-only.txt'), 'utf-8'),
    ).resolves.toBe('from review\n');
  });

  // 【補足】競合状態（race condition）のテスト。PR の ref を fetch した直後（after-fetch）または
  // `git worktree add` の直前（before-checkout）に、別の `git fetch origin main` を割り込ませる。
  // 仮にリポジトリ全体で共有される FETCH_HEAD を使ってチェックアウトすると、割り込んだ fetch に FETCH_HEAD が
  // 上書きされて main のコミットで worktree が作られてしまう。実装は専用の一時 ref
  // （pull/11/head:<reviewFetchRefRoot>/...）に fetch するので、要求したレビューコミットが保たれる。
  // 最後に一時 ref が全て掃除されている（for-each-ref が空）ことも確認する。
  //
  // 仕組み: vi.spyOn(childProcess, 'execFile') でデフォルトエクスポートの関数を包み、
  // node:module の syncBuiltinESMExports() でその変更を `import { execFile }` 側にも同期させる。
  // こうすると worktreeService.ts が使う execFile 呼び出しを横取りできる（本物の git は引き続き実行される）。
  it.each(['after-fetch', 'before-checkout'] as const)(
    'keeps the requested review commit when another fetch runs %s',
    async (boundary) => {
      const fixture = await createReviewFixture('github', 'refs/pull/11/head');
      fixtures.push(fixture.root);
      const execFile = childProcess.execFile;
      let interfered = false;
      let fetchedRefspec: string | undefined;
      const interfere = () => {
        if (interfered) return;
        interfered = true;
        git(fixture.repoRoot, 'fetch', 'origin', 'main');
      };
      vi.spyOn(childProcess, 'execFile').mockImplementation(((
        command: string,
        args: readonly string[],
        options: ExecFileOptionsWithStringEncoding,
        callback: (
          error: ExecFileException | null,
          stdout: string,
          stderr: string,
        ) => void,
      ) => {
        fetchedRefspec ??= args.find((arg) => arg.startsWith('pull/11/head:'));
        if (boundary === 'before-checkout' && args.includes('add')) interfere();
        return execFile(command, args, options, (error, stdout, stderr) => {
          if (
            boundary === 'after-fetch' &&
            !error &&
            args.some((arg) => arg.startsWith('pull/11/head'))
          )
            interfere();
          callback(error, stdout, stderr);
        });
      }) as typeof execFile);
      syncBuiltinESMExports();

      const result = await getOrCreateWorktree(fixture.repoRoot, 'pr-11', {
        prNumber: 11,
      });

      expect(interfered).toBe(true);
      expect(fetchedRefspec).toEqual(
        expect.stringContaining(`pull/11/head:${reviewFetchRefRoot}/`),
      );
      expect(result.headCommit).toBe(fixture.reviewSha);
      expect(git(result.worktreePath, 'rev-parse', 'HEAD').trim()).toBe(
        fixture.reviewSha,
      );
      await expect(
        fs.readFile(path.join(result.worktreePath, 'review-only.txt'), 'utf-8'),
      ).resolves.toBe('from review\n');
      expect(
        git(
          fixture.repoRoot,
          'for-each-ref',
          '--format=%(refname)',
          reviewFetchRefRoot,
        ).trim(),
      ).toBe('');
    },
  );

  // 【補足】存在しない PR 番号では分かりやすいエラー（Failed to fetch PR/MR #999）を投げ、
  // 失敗時にも一時 ref を残さないことを確認する。
  it('reports a helpful error when the review ref does not exist', async () => {
    const fixture = await createReviewFixture('github', 'refs/pull/11/head');
    fixtures.push(fixture.root);

    await expect(
      getOrCreateWorktree(fixture.repoRoot, 'pr-999', { prNumber: 999 }),
    ).rejects.toThrow(/Failed to fetch PR\/MR #999/);
    expect(
      git(
        fixture.repoRoot,
        'for-each-ref',
        '--format=%(refname)',
        reviewFetchRefRoot,
      ).trim(),
    ).toBe('');
  });

    it('ignores baseRef when a review number is requested', async () => {
      // `head` must not win over an explicit PR/MR: the user asked for the
      // review branch, not the local checkout.
      // 明示的な PR/MR 指定に対して baseRef: 'head' が優先されてはならない。ユーザーが求めているのは
      // レビューブランチであり、ローカルのチェックアウト状態ではないため。
      const fixture = await createReviewFixture('github', 'refs/pull/33/head');
      fixtures.push(fixture.root);

      const result = await getOrCreateWorktree(fixture.repoRoot, 'pr-33', {
        prNumber: 33,
        baseRef: 'head',
      });

      expect(result.headCommit).toBe(fixture.reviewSha);
    });
  },
);
