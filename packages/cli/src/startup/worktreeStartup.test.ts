/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

// 【補足】このファイルの役割: startup/worktreeStartup.ts の単体テスト（本物の git コマンドを使う統合寄りのテスト）。
// worktreeStartup.ts は `qwen --worktree [slug|#PR番号|PR URL]` で起動したとき、src/llm.tsx から
// Config 作成前に呼ばれ、Git ワークツリー（同じリポジトリの別ブランチを別ディレクトリに展開する Git の機能）を
// 作成または再接続して process.cwd() をそこへ移す。テスト対象は 3 つ:
//   1. setupStartupWorktree        — ワークツリーの作成・再接続・入れ子禁止・不正入力の拒否・PR 参照の取得
//   2. persistStartupWorktreeSidecar — セッション ID とワークツリーの紐付け（サイドカー JSON）の保存と、
//      ワークツリー内の所有者マーカー `.qwen-session` による「別セッションとの奪い合い」の制御
//   3. buildStartupWorktreeNotice   — 起動時にモデル/利用者へ伝える 1 行の通知文
// 各テストは一時ディレクトリに本物の git リポジトリを作り（makeTempRepo）、cwd を移して実行し、
// afterEach で cwd を戻してから削除する。
//
// 【補足】markerCloseFault は、マーカーの一時ファイル（.qwen-session.*.tmp）の close() だけを
// 「コミット（rename）後に 1 回失敗する」ように細工するためのスイッチ。vi.hoisted() で作るのは、
// 下の vi.mock ファクトリが import より前に実行されても参照できるようにするため。
const markerCloseFault = vi.hoisted(() => ({ enabled: false, failed: false }));
// 【補足】node:fs/promises は基本的に本物を使い（スプレッドで全関数をコピー）、open() だけを包む。
// markerCloseFault.enabled のときにマーカー一時ファイルを開いた場合のみ、返すファイルハンドルの close() を
// 「本物の close 後に 1 度だけ例外を投げる」ものに差し替える。これで「書き込みは完了したのに後片付けで失敗した」
// 状況を再現する（'persists a re-attached sidecar when marker close fails after commit' のテストで使用）。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (
        markerCloseFault.enabled &&
        String(args[0]).includes('.qwen-session.') &&
        String(args[0]).endsWith('.tmp')
      ) {
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          if (!markerCloseFault.failed) {
            markerCloseFault.failed = true;
            throw new Error('post-commit close failed');
          }
        };
      }
      return handle;
    },
  };
});

import {
  setupStartupWorktree,
  buildStartupWorktreeNotice,
  persistStartupWorktreeSidecar,
  WorktreeOwnershipConflictError,
} from './worktreeStartup.js';
import {
  readWorktreeSessionMarker,
  readWorktreeSession,
  SessionService,
  Storage,
  writeRuntimeStatus,
  writeWorktreeSession,
  writeWorktreeSessionMarker,
} from '@qwen-code/qwen-code-core';
import type { Config } from '@qwen-code/qwen-code-core';

// 【補足】promisify はコールバック形式の関数を Promise を返す関数に変換する Node の標準ユーティリティ。
// これで `await exec('git', [...])` と書ける。
const exec = promisify(execFile);

// 【補足】テスト用の git リポジトリを一時ディレクトリに作るヘルパー。手順:
//   1. 一時ディレクトリを作り、realpath でシンボリックリンクを解決した実パスにする
//   2. git init（既定ブランチ main）、コミット用のユーザー名/メール、署名無効、改行コード変換無効を設定
//   3. README.md を 1 つコミットする（ワークツリー作成には最低 1 コミット必要なため）
// 戻り値はリポジトリの実パス。
async function makeTempRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-startup-test-'));
  // macOS resolves /var → /private/var; pwd -P is the cheapest way to
  // normalise. Use realpath so subsequent string comparisons against
  // process.cwd() match exactly.
  //
  // 日本語
  // macOS は /var を /private/var に解決する。pwd -P なら少ない手間で正規化できる。
  // 実際のパスを使うことで、後から process.cwd() と文字列で比較した際に
  // 完全に一致するようにする。
  const resolved = await fs.realpath(dir);
  await exec('git', ['init', '-q', '-b', 'main'], { cwd: resolved });
  await exec('git', ['config', 'user.email', 't@e.com'], { cwd: resolved });
  await exec('git', ['config', 'user.name', 't'], { cwd: resolved });
  await exec('git', ['config', 'commit.gpgsign', 'false'], { cwd: resolved });
  // Disable autocrlf so file contents committed and read back via the
  // test compare byte-for-byte on Windows runners (where the default
  // `core.autocrlf=true` checks files out with `\r\n`, breaking
  // assertions like `expect(content).toBe('foo\n')`).
  //
  // 日本語
  // autocrlf を無効にし、コミットしたファイルとテストで読み戻した内容が
  // Windows のランナーでもバイト単位で一致するようにする。
  // 既定で `core.autocrlf=true` の場合は `\r\n` で書き出されるため、
  // `expect(content).toBe('foo\n')` のような検証が失敗する。
  await exec('git', ['config', 'core.autocrlf', 'false'], { cwd: resolved });
  await exec('git', ['config', 'core.eol', 'lf'], { cwd: resolved });
  await fs.writeFile(path.join(resolved, 'README.md'), 'hello\n');
  await exec('git', ['add', 'README.md'], { cwd: resolved });
  await exec('git', ['commit', '-q', '-m', 'initial', '--no-verify'], {
    cwd: resolved,
  });
  return resolved;
}

// 【補足】setupStartupWorktree(worktreeArg, options) の検証。戻り値は null（--worktree 未指定）か、
// { ok: true, context } / { ok: false, error } の判別可能なユニオン型（discriminated union）。
// `if (res!.ok)` で分岐すると、TypeScript はその中で res を ok: true 側の型に絞り込むので context に安全に触れる。
describe('setupStartupWorktree', () => {
  // Real git operations + fetch through a local bare remote can take
  // 10–15s on slower runners; bump the per-test ceiling so the PR-ref
  // happy-path test doesn't flake.
  //
  // 日本語
  // 実際の Git 操作とローカルのベアリモートからの取得には、
  // 遅いランナーだと 10～15 秒かかることがある。テスト単位の制限時間を延ばし、
  // PR 参照が正常に処理されるテストが時間切れで失敗しないようにする。
  const timeoutMs = process.env['RUNNER_NAME']?.startsWith('ecs-qwen-')
    ? 60_000
    : 30_000;
  vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });

  let prevCwd: string;
  let tempRepo: string | null = null;

  beforeEach(() => {
    prevCwd = process.cwd();
  });

  afterEach(async () => {
    // Restore cwd before cleanup so the test process can rm -rf the temp dir.
    //
    // 日本語
    // テストプロセスが一時ディレクトリを rm -rf で削除できるよう、先に cwd を戻す。
    process.chdir(prevCwd);
    if (tempRepo) {
      await fs.rm(tempRepo, { recursive: true, force: true });
      tempRepo = null;
    }
  });

  // 【補足】--worktree が指定されていなければ何もしない（null）。通常起動に影響しないことの確認。
  it('returns null when --worktree was not passed', async () => {
    const res = await setupStartupWorktree(undefined);
    expect(res).toBeNull();
  });

  // 【補足】git リポジトリ外で --worktree を使うとエラーになる。
  it('rejects when the launch cwd is not a git repo', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-nongit-'));
    tempRepo = dir;
    process.chdir(await fs.realpath(dir));

    const res = await setupStartupWorktree('foo');
    expect(res).not.toBeNull();
    expect(res!.ok).toBe(false);
    if (!res!.ok) {
      expect(res!.error).toMatch(/not a git repository/i);
    }
  });

  // 【補足】引数なしの --worktree では識別名（slug）を自動生成し、ブランチ worktree-<slug> を
  // .qwen/worktrees/<slug> に作成して cwd をそこへ移す。context に記録される元ブランチ・元 HEAD も確認する。
  it('creates a worktree with an auto-generated slug for bare --worktree', async () => {
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);

    const res = await setupStartupWorktree('');
    expect(res).not.toBeNull();
    expect(res!.ok).toBe(true);
    if (res!.ok) {
      // adj-noun-XXXXXX pattern from GitWorktreeService.generateAutoSlug
      // (3 random bytes → 6 hex chars).
      //
      // 日本語
      // GitWorktreeService.generateAutoSlug が使う adj-noun-XXXXXX の形式。
      // 乱数 3 バイトを 16 進数 6 桁で表す。
      expect(res!.context.slug).toMatch(/^[a-z]+-[a-z]+-[0-9a-f]{6}$/);
      expect(res!.context.branch).toBe(`worktree-${res!.context.slug}`);
      expect(res!.context.worktreePath).toContain(
        path.join('.qwen', 'worktrees', res!.context.slug),
      );
      expect(res!.context.repoRoot).toBe(tempRepo);
      expect(res!.context.originalBranch).toBe('main');
      // 40-char SHA
      //
      // 日本語
      // 40 桁の SHA。
      expect(res!.context.originalHeadCommit).toMatch(/^[0-9a-f]{40}$/);
      expect(res!.context.isPullRequest).toBe(false);

      // process.cwd() was switched into the worktree.
      //
      // 日本語
      // process.cwd() がワークツリーに切り替わった。
      expect(process.cwd()).toBe(res!.context.worktreePath);

      // The worktree directory exists on disk and is a real dir.
      //
      // 日本語
      // ワークツリーのディレクトリがディスク上にあり、実体のあるディレクトリである。
      const stat = await fs.stat(res!.context.worktreePath);
      expect(stat.isDirectory()).toBe(true);
    }
  });

  // 【補足】識別名を指定した場合はそのまま slug・ブランチ名・パスに使われる。
  it('creates a worktree with an explicit slug', async () => {
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);

    const res = await setupStartupWorktree('my-feature');
    expect(res).not.toBeNull();
    expect(res!.ok).toBe(true);
    if (res!.ok) {
      expect(res!.context.slug).toBe('my-feature');
      expect(res!.context.branch).toBe('worktree-my-feature');
      expect(res!.context.worktreePath).toBe(
        path.join(tempRepo, '.qwen', 'worktrees', 'my-feature'),
      );
    }
  });

  // 【補足】設定 worktree.root で既定の .qwen/worktrees 以外の場所（ここでは .worktrees）を使う場合も、
  // 作成・入れ子の拒否・再接続がすべて同じように動くことを 1 つのテストで通しで確認する。
  it('creates, re-attaches, and blocks nesting under a custom worktreeRoot', async () => {
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);

    const created = await setupStartupWorktree('custom-slug', {
      worktreeRoot: '.worktrees',
    });
    expect(created).not.toBeNull();
    expect(created!.ok).toBe(true);
    if (created!.ok) {
      expect(created!.context.worktreePath).toBe(
        path.join(tempRepo, '.worktrees', 'custom-slug'),
      );
      expect(process.cwd()).toBe(created!.context.worktreePath);
    }

    // Launching nested --worktree from inside the custom-root worktree is rejected.
    //
    // 日本語
    // カスタムのルートにあるワークツリー内で、さらに --worktree を付けた起動は拒否される。
    const nested = await setupStartupWorktree('nested-slug', {
      worktreeRoot: '.worktrees',
    });
    expect(nested).not.toBeNull();
    expect(nested!.ok).toBe(false);
    if (!nested!.ok) {
      expect(nested!.error).toContain('inside another worktree');
    }

    // Launching from a plain unregistered directory under `<repo>/.worktrees/scratch`
    // (not a linked git worktree, so `isLinkedWorktree()` is false) must still
    // be refused by the anchored `isPathInsideWorktreeRoot` guard (R2-23).
    //
    // 日本語
    // `<repo>/.worktrees/scratch` 配下に作った、ワークツリーとして登録されていない場所からの起動。
    // リンクされた Git ワークツリーではなく `isLinkedWorktree()` は false になるが、
    // 基準パスを使う `isPathInsideWorktreeRoot` の判定により、ここからの作成も拒否する（R2-23）。
    const plainScratch = path.join(tempRepo, '.worktrees', 'scratch');
    await fs.mkdir(plainScratch, { recursive: true });
    process.chdir(plainScratch);
    const fromPlainSubdir = await setupStartupWorktree('from-scratch', {
      worktreeRoot: '.worktrees',
    });
    expect(fromPlainSubdir).not.toBeNull();
    expect(fromPlainSubdir!.ok).toBe(false);
    if (!fromPlainSubdir!.ok) {
      expect(fromPlainSubdir!.error).toContain('inside another worktree');
    }

    // Re-attach from the main checkout finds the custom-root worktree.
    //
    // 日本語
    // メインのチェックアウトから再接続しても、カスタムルート上のワークツリーが見つかる。
    process.chdir(tempRepo);
    const reattached = await setupStartupWorktree('custom-slug', {
      worktreeRoot: '.worktrees',
    });
    expect(reattached).not.toBeNull();
    expect(reattached!.ok).toBe(true);
    if (reattached!.ok) {
      expect(reattached!.context.wasReattached).toBe(true);
      expect(reattached!.context.worktreePath).toBe(
        path.join(tempRepo, '.worktrees', 'custom-slug'),
      );
    }
  });

  // 【補足】'../escape' のようにリポジトリ外を指す worktreeRoot は拒否し、cwd も変えない
  // （fail closed = 判断できないときは安全側＝実行しない側に倒す）。
  it('fails closed when worktreeRoot option is invalid', async () => {
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);

    const res = await setupStartupWorktree('bad-root', {
      worktreeRoot: '../escape',
    });
    expect(res).not.toBeNull();
    expect(res!.ok).toBe(false);
    if (!res!.ok) {
      expect(res!.error).toContain('invalid worktree.root');
    }
    expect(process.cwd()).toBe(tempRepo);
  });

  // 【補足】パストラバーサル（'../' で親ディレクトリへ抜ける）を含む slug は、git 操作の前に弾かれる。
  it('rejects invalid slug characters before any git operation', async () => {
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);

    const res = await setupStartupWorktree('../escape');
    expect(res).not.toBeNull();
    expect(res!.ok).toBe(false);
    if (!res!.ok) {
      expect(res!.error.toLowerCase()).toMatch(
        /letters|hyphens|invalid|may only/,
      );
    }

    // No worktree directory was created.
    //
    // 日本語
    // ワークツリーのディレクトリは作られていない。
    const exists = await fs
      .stat(path.join(tempRepo, '.qwen', 'worktrees'))
      .then(() => true)
      .catch(() => false);
    expect(exists).toBe(false);

    // cwd was not changed.
    //
    // 日本語
    // cwd は切り替わっていない。
    expect(process.cwd()).toBe(tempRepo);
  });

  it('rejects #N PR references when origin remote is missing', async () => {
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);

    // Temp repo has no `origin` remote — fetch should fail-close with a
    // clear hint about adding origin.
    //
    // 日本語
    // 一時リポジトリには `origin` がない。fetch の失敗時は処理を続けず、
    // origin の追加が必要だと分かる案内を出す。
    const res = await setupStartupWorktree('#123');
    expect(res).not.toBeNull();
    expect(res!.ok).toBe(false);
    if (!res!.ok) {
      expect(res!.error).toContain('#123');
      expect(res!.error.toLowerCase()).toContain('origin');
    }

    // No worktree directory was created — fail-close means no side effect.
    //
    // 日本語
    // ワークツリーのディレクトリは作られていない。失敗しても副作用を残さない。
    const exists = await fs
      .stat(path.join(tempRepo, '.qwen', 'worktrees'))
      .then(() => true)
      .catch(() => false);
    expect(exists).toBe(false);
  });

  // 【補足】PR の URL 形式でも番号（#4174）が抽出され、origin がなければ同様に拒否される。
  it('rejects full GitHub PR URLs when origin remote is missing', async () => {
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);

    const res = await setupStartupWorktree(
      'https://github.com/QwenLM/qwen-code/pull/4174',
    );
    expect(res).not.toBeNull();
    expect(res!.ok).toBe(false);
    if (!res!.ok) {
      expect(res!.error).toContain('#4174');
      expect(res!.error.toLowerCase()).toContain('origin');
    }
  });

  // 【補足】PR 参照（#42）の正常系。ローカルのベアリポジトリを origin に見立てて refs/pull/42/head を用意し、
  // pr-42 ワークツリーが PR のコミットを基点に作られること、originalHeadCommit が PR の先端 SHA であることを確認する。
  it('creates a pr-<N> worktree from FETCH_HEAD when fetch succeeds (local fake remote)', async () => {
    // Set up a fake "origin" repo that exposes refs/pull/<N>/head — git
    // fetch only cares that the refspec exists on the remote, not that
    // the remote is github.com. update-ref lets us materialise the ref
    // locally without an actual GitHub round-trip.
    //
    // 日本語
    // refs/pull/<N>/head を持つよう、テスト用の origin リポジトリを用意する。
    // Git の fetch では、リモートに refspec があればよく、
    // リモートが github.com である必要はない。update-ref を使って
    // 外部の GitHub へ通信せずにローカルへ参照を作る。
    const upstream = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-wt-pr-upstream-'),
    );
    const upstreamResolved = await fs.realpath(upstream);
    await exec('git', ['init', '-q', '--bare', '-b', 'main'], {
      cwd: upstreamResolved,
    });

    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);
    await exec('git', ['remote', 'add', 'origin', upstreamResolved], {
      cwd: tempRepo,
    });
    await exec('git', ['push', '-q', 'origin', 'main'], { cwd: tempRepo });

    // Author a "PR commit" on a feature branch in the local repo, push
    // it to the upstream as refs/pull/42/head.
    //
    // 日本語
    // ローカルの機能ブランチに「PR のコミット」を作り、
    // refs/pull/42/head として上流へ push する。
    await exec('git', ['checkout', '-q', '-b', 'pr-source'], { cwd: tempRepo });
    await fs.writeFile(path.join(tempRepo, 'pr-file.txt'), 'from PR 42\n');
    await exec('git', ['add', 'pr-file.txt'], { cwd: tempRepo });
    await exec('git', ['commit', '-q', '-m', 'PR 42 commit', '--no-verify'], {
      cwd: tempRepo,
    });
    await exec('git', ['push', '-q', 'origin', 'HEAD:refs/pull/42/head'], {
      cwd: tempRepo,
    });
    await exec('git', ['checkout', '-q', 'main'], { cwd: tempRepo });
    // Drop the local pr-source branch so the worktree branch isn't
    // confused with it.
    //
    // 日本語
    // ワークツリー用のブランチと区別できるよう、
    // ローカルの pr-source ブランチは削除する。
    await exec('git', ['branch', '-q', '-D', 'pr-source'], { cwd: tempRepo });

    try {
      const res = await setupStartupWorktree('#42');
      expect(res).not.toBeNull();
      expect(res!.ok).toBe(true);
      if (res!.ok) {
        expect(res!.context.slug).toBe('pr-42');
        expect(res!.context.branch).toBe('worktree-pr-42');
        expect(res!.context.isPullRequest).toBe(true);
        expect(res!.context.worktreePath).toBe(
          path.join(tempRepo, '.qwen', 'worktrees', 'pr-42'),
        );

        // The PR file lives inside the worktree (proving FETCH_HEAD was
        // the base, not main).
        //
        // 日本語
        // ワークツリーに PR のファイルがある。
        // これにより、main ではなく FETCH_HEAD を基点にしたことが分かる。
        const prFile = await fs.readFile(
          path.join(res!.context.worktreePath, 'pr-file.txt'),
          'utf8',
        );
        expect(prFile).toBe('from PR 42\n');

        // Phase D-3 round 4: `originalHeadCommit` for PR worktrees must
        // be the resolved FETCH_HEAD SHA (the PR tip), NOT the parent
        // repo's HEAD. `WorktreeExitDialog`'s `rev-list <head>..HEAD`
        // later relies on this to count only the user's own commits in
        // the worktree, not the entire PR's history.
        //
        // 日本語
        // フェーズ D-3 の第 4 ラウンド。PR 用ワークツリーの `originalHeadCommit` には、
        // 親リポジトリの HEAD ではなく、解決済みの FETCH_HEAD の SHA（PR の先端）を保存する。
        // `WorktreeExitDialog` は後から `rev-list <head>..HEAD` を使い、
        // この基点より後のコミットのうち、ワークツリーで利用者が作った
        // コミットだけを数える。PR が元から持つ履歴は数えない。
        expect(res!.context.originalHeadCommit).toMatch(/^[0-9a-f]{40}$/);
        // Resolve the PR ref directly and compare: must match.
        //
        // 日本語
        // PR の参照を直接解決し、値が一致することを確かめる。
        const expectedSha = (
          await exec('git', ['rev-parse', 'refs/pull/42/head'], {
            cwd: upstreamResolved,
          })
        ).stdout.trim();
        expect(res!.context.originalHeadCommit).toBe(expectedSha);
        // Sanity: must NOT equal the parent repo's main HEAD.
        //
        // 日本語
        // 念のため、親リポジトリの main の HEAD とは異なることも確かめる。
        const parentHead = (
          await exec('git', ['rev-parse', 'HEAD'], { cwd: tempRepo })
        ).stdout.trim();
        expect(res!.context.originalHeadCommit).not.toBe(parentHead);
      }
    } finally {
      // Restore cwd before rm so the upstream cleanup doesn't hit EBUSY.
      //
      // 日本語
      // 上流の一時リポジトリを rm で削除する際に EBUSY にならないよう、先に cwd を戻す。
      process.chdir(prevCwd);
      await fs.rm(upstreamResolved, { recursive: true, force: true });
    }
  });

  it('re-attaches an existing PR-backed worktree by its literal pr-<N> slug', async () => {
    // `qwen --worktree=#42` created `.qwen/worktrees/pr-42`; a later
    // `qwen --resume <sid> --worktree pr-42` names that same worktree by
    // its slug. The reserved shape must not lock the user out of it:
    // re-attach creates no slug and binds nothing.
    //
    // 日本語
    // `qwen --worktree=#42` で `.qwen/worktrees/pr-42` が作られる。後から
    // `qwen --resume <sid> --worktree pr-42` で、同じワークツリーを識別名で指定できる。
    // 予約済みの形式でも、この再接続は許可する。
    // 再接続では識別名を新たに作らず、PR も紐付けない。
    const upstream = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-wt-pr-reattach-upstream-'),
    );
    const upstreamResolved = await fs.realpath(upstream);
    await exec('git', ['init', '-q', '--bare', '-b', 'main'], {
      cwd: upstreamResolved,
    });
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);
    await exec('git', ['remote', 'add', 'origin', upstreamResolved], {
      cwd: tempRepo,
    });
    await exec('git', ['push', '-q', 'origin', 'main'], { cwd: tempRepo });
    await exec('git', ['push', '-q', 'origin', 'HEAD:refs/pull/42/head'], {
      cwd: tempRepo,
    });
    try {
      const created = await setupStartupWorktree('#42');
      expect(created!.ok).toBe(true);
      if (!created!.ok) return;
      expect(created!.context.slug).toBe('pr-42');

      process.chdir(tempRepo);
      const reattached = await setupStartupWorktree('pr-42');
      expect(reattached!.ok).toBe(true);
      if (!reattached!.ok) return;
      expect(reattached!.context.wasReattached).toBe(true);
      expect(reattached!.context.slug).toBe('pr-42');
      expect(reattached!.context.branch).toBe('worktree-pr-42');
      expect(reattached!.context.worktreePath).toBe(
        created!.context.worktreePath,
      );
    } finally {
      process.chdir(tempRepo);
      await fs.rm(upstream, { recursive: true, force: true });
    }
  });

  it('rejects a literal pr-<N> slug when no such worktree exists', async () => {
    // Creating a worktree in the reserved shape would bind the session to
    // PR N it never touched — only the `#N` form may create one.
    //
    // 日本語
    // 予約済みの形式で新規作成を認めると、扱っていない PR N にセッションが紐付く。
    // 作成時は `#N` の形式だけを使える。
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);

    const res = await setupStartupWorktree('pr-42');
    expect(res).not.toBeNull();
    expect(res!.ok).toBe(false);
    if (res!.ok) return;
    expect(res!.error).toContain('reserved for PR-backed worktrees');
    expect(res!.error).toContain('--worktree=#42');
    await expect(
      fs.stat(path.join(tempRepo, '.qwen', 'worktrees', 'pr-42')),
    ).rejects.toThrow();
  });

  it('re-attaches to an existing worktree instead of erroring (Phase 6 G1 fix)', async () => {
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);

    // First call creates the worktree.
    //
    // 日本語
    // 最初の呼び出しではワークツリーを新規作成する。
    const first = await setupStartupWorktree('reattach-test');
    expect(first).not.toBeNull();
    expect(first!.ok).toBe(true);
    if (!first!.ok) return;
    expect(first!.context.wasReattached).toBe(false);

    // Restore cwd so the second call starts from launch cwd, mirroring
    // the real `qwen --resume <sid> --worktree foo` invocation flow.
    //
    // 日本語
    // 2 回目も起動時の cwd から始めるよう、いったん元に戻す。
    // 実際の `qwen --resume <sid> --worktree foo` と同じ流れにするためである。
    process.chdir(tempRepo);

    // Second call with the same slug now re-attaches, doesn't create.
    //
    // 日本語
    // 2 回目は同じ識別名を指定し、新規作成せずに再接続する。
    const second = await setupStartupWorktree('reattach-test');
    expect(second).not.toBeNull();
    expect(second!.ok).toBe(true);
    if (!second!.ok) return;
    expect(second!.context.wasReattached).toBe(true);
    expect(second!.context.slug).toBe('reattach-test');
    expect(second!.context.branch).toBe('worktree-reattach-test');
    expect(second!.context.worktreePath).toBe(first!.context.worktreePath);
    expect(process.cwd()).toBe(first!.context.worktreePath);
  });

  it('refuses to re-attach when an existing dir occupies the slot on a different branch', async () => {
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);

    // Manually create a directory at the would-be worktree path that
    // is NOT a git worktree (just a plain dir with a file in it).
    //
    // 日本語
    // ワークツリーの予定パスに、手作業でディレクトリを作る。
    // 中にファイルはあるが、Git ワークツリーではない。
    const slotPath = path.join(
      tempRepo,
      '.qwen',
      'worktrees',
      'plain-dir-conflict',
    );
    await fs.mkdir(slotPath, { recursive: true });
    await fs.writeFile(path.join(slotPath, 'unexpected-content.txt'), 'oops');

    // setupStartupWorktree should NOT silently re-attach (the dir is
    // not a registered worktree). It also should NOT error — instead,
    // it falls through to createUserWorktree which fails with the
    // "already exists" branch.
    //
    // 日本語
    // 登録済みのワークツリーではないため、setupStartupWorktree は暗黙に再接続しない。
    // その場でエラーを返すのでもなく、
    // createUserWorktree に進む。その関数が
    // 既存ディレクトリを検出する分岐で失敗する。
    const res = await setupStartupWorktree('plain-dir-conflict');
    expect(res).not.toBeNull();
    expect(res!.ok).toBe(false);
    if (!res!.ok) {
      // Either the re-attach branch error or createUserWorktree's
      // "already exists" message is acceptable — both prevent clobbering.
      //
      // 日本語
      // 再接続の分岐でエラーになるか、createUserWorktree が既存ディレクトリを
      // 報告すればよい。どちらも既存のディレクトリを上書きしない。
      expect(res!.error.toLowerCase()).toMatch(
        /already exists|registered git worktree|expected/,
      );
    }

    // Unexpected file survived.
    //
    // 日本語
    // 既存のファイルがそのまま残った。
    const survived = await fs.readFile(
      path.join(slotPath, 'unexpected-content.txt'),
      'utf8',
    );
    expect(survived).toBe('oops');
  });

  it('refuses nested worktree creation from inside .qwen/worktrees/', async () => {
    tempRepo = await makeTempRepo();
    // Pre-create a fake worktree path and chdir into it. We don't need a
    // real git worktree — the guard fires on path shape, not git state.
    //
    // 日本語
    // ワークツリーに見えるパスを作り、そこへ cwd を移す。
    // ガードは Git の状態ではなくパスの形で判定するため、実物のワークツリーは不要である。
    const nestedPath = path.join(tempRepo, '.qwen', 'worktrees', 'outer');
    await fs.mkdir(nestedPath, { recursive: true });
    process.chdir(nestedPath);

    const res = await setupStartupWorktree('inner');
    expect(res).not.toBeNull();
    expect(res!.ok).toBe(false);
    if (!res!.ok) {
      expect(res!.error.toLowerCase()).toMatch(
        /nested|inside another worktree/,
      );
    }
  });
});

// 【補足】persistStartupWorktreeSidecar(config, context) の検証。用語:
//   - サイドカー（sidecar）: セッションごとの JSON ファイル。「このセッションはどのワークツリーで動いていたか」を
//     記録し、後の `--resume` で同じワークツリーを復元するのに使われる。
//   - マーカー `.qwen-session`: ワークツリー直下のファイルで、中身は所有者のセッション ID。別セッションが
//     使用中のワークツリーを誤って削除・奪取しないための目印。
//   - ランタイムステータス: 実行中セッションの pid・ホスト名などのファイル。所有者がまだ生きているか
//     （active / inactive / 判定不能）の判断に使われる。
// 再接続時（wasReattached: true）は、所有者が生きていれば WorktreeOwnershipConflictError、
// 停止済みなら新セッションが所有権を引き継ぎ（adopt）、判定できなければ所有権を変えずに残す。
describe('persistStartupWorktreeSidecar', () => {
  const timeoutMs = process.env['RUNNER_NAME']?.startsWith('ecs-qwen-')
    ? 60_000
    : 30_000;
  vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });

  let prevCwd: string;
  let tempRepo: string | null = null;
  let runtimeDir: string | null = null;

  beforeEach(async () => {
    prevCwd = process.cwd();
    runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-runtime-'));
    Storage.setRuntimeBaseDir(runtimeDir);
    // 【補足】ランタイムステータスの保存先を一時ディレクトリに向け、実際の ~/.qwen を汚さないようにする。
  });

  afterEach(async () => {
    process.chdir(prevCwd);
    Storage.setRuntimeBaseDir(null);
    if (tempRepo) {
      await fs.rm(tempRepo, { recursive: true, force: true });
      tempRepo = null;
    }
    if (runtimeDir) {
      await fs.rm(runtimeDir, { recursive: true, force: true });
      runtimeDir = null;
    }
  });

  // 【補足】persistStartupWorktreeSidecar が使う getSessionId / getSessionService だけを持つ Config の偽物。
  // SessionService は本物で、サイドカーのパス計算に使われる。
  function makeConfig(targetDir: string, sessionId: string): Config {
    const sessionService = new SessionService(targetDir);
    return {
      getSessionId: () => sessionId,
      getSessionService: () => sessionService,
    } as unknown as Config;
  }

  // 【補足】旧所有者のランタイムステータスが「存在しない（missing）」場合と「別ホストのもの（foreign-host）」の場合は、
  // 生きているか確認できない。その場合は所有権を奪わず（マーカーは old-session のまま）、サイドカーも書かない。
  // `as const` は配列要素を string ではなく 'missing' | 'foreign-host' のリテラル型として扱わせる指定。
  it.each(['missing', 'foreign-host'] as const)(
    'keeps an unverifiable %s owner when re-attaching',
    async (statusKind) => {
      tempRepo = await makeTempRepo();
      process.chdir(tempRepo);

      const setup = await setupStartupWorktree(`adopt-${statusKind}`);
      expect(setup?.ok).toBe(true);
      if (!setup?.ok) return;
      await writeWorktreeSessionMarker(
        setup.context.worktreePath,
        'old-session',
      );
      if (statusKind === 'foreign-host') {
        const statusPath = new Storage(
          setup.context.worktreePath,
        ).getRuntimeStatusPath('old-session');
        await fs.mkdir(path.dirname(statusPath), { recursive: true });
        await fs.writeFile(
          statusPath,
          JSON.stringify({
            schema_version: 1,
            pid: 2147483647,
            session_id: 'old-session',
            work_dir: setup.context.worktreePath,
            hostname: 'another-host',
            started_at: Date.now() / 1000,
            qwen_version: null,
          }),
          'utf8',
        );
      }

      const config = makeConfig(setup.context.worktreePath, 'new-session');
      const result = await persistStartupWorktreeSidecar(config, {
        ...setup.context,
        wasReattached: true,
      });

      expect(result.overrodeResumedWorktree).toBe(false);
      expect(await readWorktreeSessionMarker(setup.context.worktreePath)).toBe(
        'old-session',
      );
      await expect(readWorktreeSession(result.sidecarPath)).resolves.toBeNull();
    },
  );

  // 【補足】所有権を確認できず新しい紐付けを書かない場合でも、「別のワークツリーを指す古いサイドカー」は削除する。
  it('clears a stale sidecar naming another worktree when ownership is unverifiable', async () => {
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);

    const setup = await setupStartupWorktree('stale-sidecar');
    expect(setup?.ok).toBe(true);
    if (!setup?.ok) return;
    await writeWorktreeSessionMarker(setup.context.worktreePath, 'old-session');

    const config = makeConfig(setup.context.worktreePath, 'new-session');
    // The resumed session was previously bound to a DIFFERENT worktree;
    // that binding is stale the moment the process runs in this one.
    //
    // 日本語
    // 再開したセッションは以前、別のワークツリーに紐付いていた。
    // 今のワークツリーで実行を始めた時点で、その紐付けは古い。
    await writeWorktreeSession(
      config.getSessionService().getWorktreeSessionPath('new-session'),
      {
        slug: 'other-slug',
        worktreePath: path.join(tempRepo, '.qwen', 'worktrees', 'other-slug'),
        worktreeBranch: 'worktree-other-slug',
        originalCwd: tempRepo,
        originalBranch: 'main',
        originalHeadCommit: '0'.repeat(40),
      },
    );

    const result = await persistStartupWorktreeSidecar(config, {
      ...setup.context,
      wasReattached: true,
    });

    expect(result.overrodeResumedWorktree).toBe(false);
    // Ownership of the worktree stays with the unverifiable owner...
    //
    // 日本語
    // 状態を確認できない元の所有者に、ワークツリーの所有を残す。
    expect(await readWorktreeSessionMarker(setup.context.worktreePath)).toBe(
      'old-session',
    );
    // ...but the stale binding to the other worktree must not survive — a
    // later --resume would otherwise restore a worktree this session is
    // not running in.
    //
    // 日本語
    // ただし、別のワークツリーへの古い紐付けは取り除く。
    // 残っていると、後の --resume でこのセッションが実行されていない
    // ワークツリーを復元してしまう。
    await expect(readWorktreeSession(result.sidecarPath)).resolves.toBeNull();
  });

  // 【補足】マーカーの内容が不正（'old-session ' のように末尾に空白がある）で所有権移転に失敗した場合は、
  // 例外を投げ、マーカーも変更せず、サイドカーも書かない（中途半端な状態を残さない）。
  // pid 2147483647 は存在しないプロセス ID として使われ、旧所有者は「停止済み」と判定される。
  it('does not write a sidecar when re-attachment marker transfer fails', async () => {
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);

    const setup = await setupStartupWorktree('failed-transfer');
    expect(setup?.ok).toBe(true);
    if (!setup?.ok) return;
    const markerPath = path.join(setup.context.worktreePath, '.qwen-session');
    await fs.writeFile(markerPath, 'old-session ', 'utf8');
    await writeRuntimeStatus(
      new Storage(setup.context.worktreePath).getRuntimeStatusPath(
        'old-session',
      ),
      {
        sessionId: 'old-session',
        workDir: setup.context.worktreePath,
        pid: 2147483647,
      },
    );
    const config = makeConfig(setup.context.worktreePath, 'new-session');

    await expect(
      persistStartupWorktreeSidecar(config, {
        ...setup.context,
        wasReattached: true,
      }),
    ).rejects.toThrow('Worktree marker is invalid');

    await expect(fs.readFile(markerPath, 'utf8')).resolves.toBe('old-session ');
    await expect(
      readWorktreeSession(
        config.getSessionService().getWorktreeSessionPath('new-session'),
      ),
    ).resolves.toBeNull();
  });

  // 【補足】マーカーの書き込み自体は完了（コミット）したが close() で失敗した場合、実際のマーカーが自分の
  // セッション ID になっていれば成功とみなしてサイドカーを保存する（ファイル冒頭の fs モックで失敗を注入）。
  // `Awaited<ReturnType<typeof f>>` は「関数 f が返す Promise の中身の型」を取り出す型の書き方。
  it('persists a re-attached sidecar when marker close fails after commit', async () => {
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);
    const setup = await setupStartupWorktree('committed-marker');
    expect(setup?.ok).toBe(true);
    if (!setup?.ok) return;
    markerCloseFault.enabled = true;
    markerCloseFault.failed = false;

    let result: Awaited<ReturnType<typeof persistStartupWorktreeSidecar>>;
    try {
      result = await persistStartupWorktreeSidecar(
        makeConfig(setup.context.worktreePath, 'new-session'),
        { ...setup.context, wasReattached: true },
      );
    } finally {
      markerCloseFault.enabled = false;
    }
    expect(markerCloseFault.failed).toBe(true);
    expect(await readWorktreeSessionMarker(setup.context.worktreePath)).toBe(
      'new-session',
    );
    await expect(
      readWorktreeSession(result.sidecarPath),
    ).resolves.toMatchObject({
      slug: setup.context.slug,
      worktreePath: setup.context.worktreePath,
    });
  });

  // 【補足】旧所有者が停止済み（存在しない pid）なら、新しいセッションがマーカーの所有権を引き継ぐ。
  it('adopts a stale marker when re-attaching to an inactive owner', async () => {
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);

    const setup = await setupStartupWorktree('adopt-stale');
    expect(setup?.ok).toBe(true);
    if (!setup?.ok) return;
    await writeWorktreeSessionMarker(setup.context.worktreePath, 'old-session');
    await writeRuntimeStatus(
      new Storage(setup.context.worktreePath).getRuntimeStatusPath(
        'old-session',
      ),
      {
        sessionId: 'old-session',
        workDir: setup.context.worktreePath,
        pid: 2147483647,
      },
    );

    await persistStartupWorktreeSidecar(
      makeConfig(setup.context.worktreePath, 'new-session'),
      { ...setup.context, wasReattached: true },
    );

    expect(await readWorktreeSessionMarker(setup.context.worktreePath)).toBe(
      'new-session',
    );
  });

  // 【補足】同じセッションで再接続した場合はマーカーを書き換えない（読み取り専用 0o400 にしても失敗しない）が、
  // .git/info/exclude に '/.qwen-session' を追記して、マーカーが git status に出ないよう修復する。
  it('repairs the common-dir exclude when re-attaching the same owner', async () => {
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);

    const setup = await setupStartupWorktree('same-owner');
    expect(setup?.ok).toBe(true);
    if (!setup?.ok) return;
    const markerPath = path.join(setup.context.worktreePath, '.qwen-session');
    await fs.writeFile(markerPath, 'same-session', 'utf8');
    await fs.chmod(markerPath, 0o400);

    await persistStartupWorktreeSidecar(
      makeConfig(setup.context.worktreePath, 'same-session'),
      { ...setup.context, wasReattached: true },
    );

    expect(
      await fs.readFile(path.join(tempRepo, '.git', 'info', 'exclude'), 'utf8'),
    ).toContain('/.qwen-session');
    expect(await readWorktreeSessionMarker(setup.context.worktreePath)).toBe(
      'same-session',
    );
  });

  // 【補足】新規作成時（再接続でない）に、所有権の競合以外の理由（ここでは同名ディレクトリがあり書けない）で
  // マーカー書き込みに失敗しても、サイドカーは保存する。マーカーは補助的な安全策なので起動自体は止めない。
  it('persists the sidecar when a non-ownership marker write fails', async () => {
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);

    const setup = await setupStartupWorktree('marker-write-failure');
    expect(setup?.ok).toBe(true);
    if (!setup?.ok) return;
    await fs.mkdir(path.join(setup.context.worktreePath, '.qwen-session'), {
      recursive: true,
    });
    const config = makeConfig(setup.context.worktreePath, 'new-session');

    const result = await persistStartupWorktreeSidecar(config, setup.context);

    await expect(
      readWorktreeSession(result.sidecarPath),
    ).resolves.toMatchObject({
      slug: setup.context.slug,
      worktreePath: setup.context.worktreePath,
    });
  });

  // 【補足】旧所有者が生きている（pid がテストプロセス自身＝確実に存在する）場合は所有権を奪わず、
  // WorktreeOwnershipConflictError を投げる。同じワークツリーを 2 つのセッションが同時に使う事故を防ぐ。
  it('rejects adoption when the owner runtime is still active', async () => {
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);

    const setup = await setupStartupWorktree('owner-active');
    expect(setup?.ok).toBe(true);
    if (!setup?.ok) return;
    await writeWorktreeSessionMarker(setup.context.worktreePath, 'old-session');
    await writeRuntimeStatus(
      new Storage(setup.context.worktreePath).getRuntimeStatusPath(
        'old-session',
      ),
      {
        sessionId: 'old-session',
        workDir: setup.context.worktreePath,
        pid: process.pid,
      },
    );

    await expect(
      persistStartupWorktreeSidecar(
        makeConfig(setup.context.worktreePath, 'new-session'),
        { ...setup.context, wasReattached: true },
      ),
    ).rejects.toMatchObject({
      name: WorktreeOwnershipConflictError.name,
      ownerSessionId: 'old-session',
      message: 'Worktree is owned by active session old-session',
    });

    expect(await readWorktreeSessionMarker(setup.context.worktreePath)).toBe(
      'old-session',
    );
  });

  it('sanitizes terminal escapes from the conflicting owner in the error message', async () => {
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);

    const setup = await setupStartupWorktree('hostile-owner');
    expect(setup?.ok).toBe(true);
    if (!setup?.ok) return;
    // The owner id is raw `.qwen-session` marker content — the lenient
    // reader only trims — so a tracked or attacker-written marker can
    // carry terminal escapes, and this error reaches stderr unsanitized
    // via handleCriticalError's fall-through.
    //
    // 日本語
    // 所有者 ID は `.qwen-session` マーカーの未加工の内容である。
    // 読み取り時には空白を除くだけなので、追跡対象や第三者が書いたマーカーには
    // 端末の制御シーケンスが含まれ得る。このエラーは handleCriticalError の既定経路から
    // 無害化を経ずに stderr へ届く。
    const hostileOwner = '\x1b]0;pwned\x07';
    await writeWorktreeSessionMarker(setup.context.worktreePath, hostileOwner);
    await writeRuntimeStatus(
      new Storage(setup.context.worktreePath).getRuntimeStatusPath(
        hostileOwner,
      ),
      {
        sessionId: hostileOwner,
        workDir: setup.context.worktreePath,
        pid: process.pid,
      },
    );

    const error = await persistStartupWorktreeSidecar(
      makeConfig(setup.context.worktreePath, 'new-session'),
      { ...setup.context, wasReattached: true },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WorktreeOwnershipConflictError);
    // The raw value stays on the field for the ownership compare-and-swap…
    //
    // 日本語
    // 所有権を比較して入れ替える処理のため、フィールドには未加工の値を保持する。
    expect((error as WorktreeOwnershipConflictError).ownerSessionId).toBe(
      hostileOwner,
    );
    // …but the message that reaches the terminal is sanitized.
    //
    // 日本語
    // 端末に届くメッセージには無害化した値を使う。
    const message = (error as Error).message;
    expect(message).not.toContain('\x1b');
    expect(message).not.toContain('\x07');
    // The OSC sequence is stripped wholesale, payload included — what
    // remains is the plain sentence frame.
    //
    // 日本語
    // OSC シーケンスはペイロードごと取り除く。
    // 残るのはメッセージの通常の文面だけである。
    expect(message).toMatch(/^Worktree is owned by active session\s*$/);
    // Sanitization is message-only: the marker keeps the raw owner.
    //
    // 日本語
    // 無害化するのは表示用の値だけ。マーカーに記録した所有者は未加工のまま扱う。
    expect(await readWorktreeSessionMarker(setup.context.worktreePath)).toBe(
      hostileOwner,
    );
  });

  // 【補足】ランタイムの保存先が相対パス（'.qwen'）で、旧所有者がリポジトリのサブディレクトリ（packages/app）を
  // 基準に動いていた場合でも、そのステータスを見つけて「生存中」と判定できることを確認する。
  it('rejects an active owner under a repo-subdir relative runtime dir', async () => {
    tempRepo = await makeTempRepo();
    process.chdir(tempRepo);
    const packageDir = path.join(tempRepo, 'packages', 'app');
    await fs.mkdir(packageDir, { recursive: true });
    Storage.setRuntimeBaseDir('.qwen', packageDir);

    const setup = await setupStartupWorktree('owner-subdir-runtime');
    expect(setup?.ok).toBe(true);
    if (!setup?.ok) return;
    await writeWorktreeSessionMarker(setup.context.worktreePath, 'old-session');
    await writeRuntimeStatus(
      new Storage(packageDir).getRuntimeStatusPath('old-session'),
      {
        sessionId: 'old-session',
        workDir: packageDir,
        pid: process.pid,
      },
    );

    Storage.setRuntimeBaseDir('.qwen', setup.context.worktreePath);
    await expect(
      persistStartupWorktreeSidecar(
        makeConfig(setup.context.worktreePath, 'new-session'),
        { ...setup.context, wasReattached: true },
      ),
    ).rejects.toBeInstanceOf(WorktreeOwnershipConflictError);

    expect(await readWorktreeSessionMarker(setup.context.worktreePath)).toBe(
      'old-session',
    );
  });
});

describe('buildStartupWorktreeNotice', () => {
  // Only the four fields the function actually consumes — the `Pick<>`
  // signature lets us keep the fixture minimal so adding new
  // StartupWorktreeContext fields doesn't churn this file.
  //
  // 日本語
  // 検証データには関数が実際に読む 4 フィールドだけを用意する。
  // `Pick<>` を使うことで、StartupWorktreeContext にフィールドを追加しても、
  // このファイルの検証データを更新する必要はない。
  const baseContext = {
    worktreePath: '/repo/.qwen/worktrees/foo',
    slug: 'foo',
    branch: 'worktree-foo',
    wasReattached: false,
  };

  // 【補足】新規作成時の通知は '[Startup] Active worktree ...' で、slug・パス・ブランチを含む。
  it('produces a single line for the no-override created case', () => {
    const notice = buildStartupWorktreeNotice(baseContext);
    expect(notice).toContain('[Startup]');
    expect(notice).toContain('Active worktree');
    expect(notice).toContain('"foo"');
    expect(notice).toContain('/repo/.qwen/worktrees/foo');
    expect(notice).toContain('worktree-foo');
    expect(notice).not.toContain('Re-attached');
    expect(notice).not.toContain('overrode');
  });

  it('uses "Re-attached" verb when wasReattached is true', () => {
    const notice = buildStartupWorktreeNotice({
      ...baseContext,
      wasReattached: true,
    });
    expect(notice).toContain('[Startup]');
    expect(notice).toContain('Re-attached to worktree');
    expect(notice).not.toContain('Active worktree');
  });

  // 【補足】再開したセッションの以前のワークツリーを上書きした場合は、元に戻すためのコマンド
  // （qwen --worktree old-slug）を案内文として付け加える。
  it('appends an override hint when a previous worktree was overridden', () => {
    const notice = buildStartupWorktreeNotice(baseContext, {
      overrodeResumedWorktree: true,
      overriddenSlug: 'old-slug',
      sidecarPath: '/anywhere/sidecar.json',
    });
    expect(notice).toContain('[Startup]');
    expect(notice).toContain('overrode');
    expect(notice).toContain('"old-slug"');
    expect(notice).toContain('qwen --worktree old-slug');
  });

  it('does NOT append the override hint when overrodeResumedWorktree is false', () => {
    const notice = buildStartupWorktreeNotice(baseContext, {
      overrodeResumedWorktree: false,
      sidecarPath: '/anywhere/sidecar.json',
    });
    expect(notice).not.toContain('overrode');
  });
});
