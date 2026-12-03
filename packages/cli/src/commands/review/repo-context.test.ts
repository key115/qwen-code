/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen review repo-context` サブコマンド（repo-context.ts の
// runRepoContext / commitPlanPreservingEpoch）のテスト。主に次を検証する:
//  1. provider（リポジトリコンテキスト提供者）の呼び出しと、plan レポートへの書き込み・削除
//  2. 信頼境界（trust boundary）: PR レビューではマニフェスト等の識別ファイル（identity file）を
//     PR head ではなく信頼できるマージベース（mergeBaseSha）から読むこと
//  3. ワークツリー欠落・シンボリックリンク脱出・gitfile 改ざんなどでの fail-closed（安全側で失敗）
//  4. plan の mtime（実行の起点 run epoch）を書き換え後も保つこと
// 実際の git を一時ディレクトリで動かすため、テストは比較的重い。node:fs の statSync は下で
// モックし、巨大な inode 番号を持つボリューム（NTFS）を模擬できるようにしている。
import {
  chmodSync,
  linkSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  renameSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOCS_NAV_PROFILE } from './lib/docs-nav-profile.js';
import {
  MAX_IDENTITY_BYTES,
  type RepositoryContextProvider,
} from './lib/repository-context.js';
import {
  commitPlanPreservingEpoch,
  repoContextCommand,
  runRepoContext,
} from './repo-context.js';
import { stringifyPlanReport } from './lib/report.js';
import { isolateHostGitConfig, plantAdminEntry } from './lib/test-utils.js';
import {
  appendRunSession,
  priorSessionIds,
  recordResume,
} from './lib/run-ledger.js';
import { arePermissionBitsEnforced } from '../../test-utils/permission-bits.js';

// Lets a test pose as a volume whose 64-bit file ids exceed the JS
// safe-integer range (NTFS — #12574). While armed, each DISTINCT file (by
// real dev/ino) is assigned a sequential id on top of 2^60. Double spacing
// at 2^60 is 256 with round-half-even, so the ids share ONE double-rounding
// bucket only while the offset stays <= 128: 2^60+128 still rounds to 2^60,
// 2^60+129 does not. The helper throws past that bound instead of handing
// out ids that quietly stop colliding, and every armed test asserts the
// collision it depends on. Ids stay exact as bigints; the pose is reported
// as a bigint when the caller asks for `{ bigint: true }`, and as the
// rounded double a number-backed `Stats` would carry — so a comparator that
// stats without the flag sees two distinct files as one (fail-open), and the
// guard under test only fires if it asked for the exact id.
//
// 日本語
// テストが「64 ビットのファイル ID が JS の安全な整数範囲（Number.MAX_SAFE_INTEGER）を超える
// ボリューム」（NTFS — #12574）のふりをするための仕掛け。有効化（armed）中は、実際の dev/ino で
// 区別した「異なるファイル」ごとに 2^60 を基点とする連番 ID を割り当てる。2^60 付近の double の
// 間隔は 256 で、偶数丸め（round-half-even）なので、オフセットが 128 以下の間だけ全 ID が
// 「同じ丸め先」に落ちる: 2^60+128 はまだ 2^60 に丸まるが、2^60+129 は丸まらない。ヘルパーは
// その境界を越えたら、黙って衝突しなくなる ID を配る代わりに例外を投げ、有効化した各テストは
// 前提とする衝突を明示的に検証する。ID は bigint としては正確に保持され、呼び出し側が
// `{ bigint: true }` を指定したときは bigint を、指定しないときは number ベースの `Stats` が持つ
// 丸められた double を返す。したがって、フラグなしで stat する比較処理は 2 つの別ファイルを
// 同一と誤認し（安全側でない fail-open）、テスト対象のガードは正確な ID を要求したときだけ働く。
// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作る仕組み。vi.mock は
// ファイル先頭へ巻き上げ（hoist）られるため、普通の const ではファクトリから参照できない。
// 123n のような n 接尾辞は bigint リテラル（Java の BigInteger に近い任意精度整数）。
const bigInodeVolume = vi.hoisted(() => ({
  armed: false,
  ids: new Map<string, bigint>(),
  next: 1n,
  maxOffset: 128n,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  // Forward EVERY stat option through — the in-tree precedent for the shape
  // is commands/review/lib/stale-bundle.test.ts:54-64, `(p, ...rest) =>
  // real.statSync(p, ...rest)`; commands/review/lib/same-file.test.ts:44-51
  // takes no options argument and forwards none. `bigint` is resolved from
  // the caller's own bag and re-applied LAST so the pose below knows which
  // flavour to hand back, and no other option may be dropped. Dropping the
  // bag entirely does not let the bigint cases pass unexercised — it fails
  // 34 of the file's 54 tests loudly, and leaves `mtimeNs` `undefined`, so
  // `Number(undefined - undefined) > 1e6` is false and the mtime disjunct of
  // both guards goes dead. Keeping only `bigint` (the shape this replaces)
  // is green today and silently discards everything else, e.g.
  // `throwIfNoEntry: false` — an established pattern in this package
  // (config/settings-cache.ts:81), where an absent file must read as
  // `undefined` rather than throw ENOENT, so the failure would present as a
  // production bug rather than a mock artifact. The `it` below pins the
  // forwarding; no production caller passes a second option yet, so nothing
  // else does.
  //
  // 日本語
  // stat のオプションは「すべて」そのまま転送する。この形の前例は
  // commands/review/lib/stale-bundle.test.ts:54-64 の `(p, ...rest) => real.statSync(p, ...rest)`。
  // commands/review/lib/same-file.test.ts:44-51 はオプション引数を取らず何も転送しない。
  // `bigint` は呼び出し側のオプションから判定し、下の偽装処理がどちらの型を返すか分かるよう
  // 「最後に」再適用する。他のオプションを落としてはならない。オプションを丸ごと落としても
  // bigint のケースが検証されずに通るわけではなく、54 件中 34 件のテストが大きく失敗し、さらに
  // `mtimeNs` が `undefined` になって `Number(undefined - undefined) > 1e6` が false となり、
  // 両ガードの mtime 判定が死ぬ。`bigint` だけ残す形（これが置き換えた旧実装）は今は緑だが、
  // 他を黙って捨てる。例えば `throwIfNoEntry: false` はこのパッケージで定着した書き方
  // （config/settings-cache.ts:81）で、無いファイルは ENOENT を投げずに `undefined` と
  // 読まれなければならない。落とすと、モックの不備ではなく本番のバグのように見える失敗になる。
  // 下の `it` がこの転送を固定する。現状、本番コードで 2 つ目のオプションを渡す箇所はないので、
  // それを検証するのはこの `it` だけ。
  const statSync = ((filePath: string, options?: { bigint?: boolean }) => {
    const bigint = options?.bigint === true;
    const stats = actual.statSync(String(filePath), { ...options, bigint });
    if (bigInodeVolume.armed) {
      const real = actual.statSync(String(filePath), { bigint: true });
      const key = `${real.dev}:${real.ino}`;
      let pose = bigInodeVolume.ids.get(key);
      if (pose === undefined) {
        if (bigInodeVolume.next > bigInodeVolume.maxOffset) {
          throw new Error(
            'bigInodeVolume: poses left the 2^60 double-rounding bucket',
          );
        }
        pose = 2n ** 60n + bigInodeVolume.next++;
        bigInodeVolume.ids.set(key, pose);
      }
      (stats as unknown as { ino: number | bigint }).ino = bigint
        ? pose
        : Number(pose);
    }
    return stats;
  }) as typeof actual.statSync;
  // 【補足】default にも同じものを入れるのは、`import fs from 'node:fs'`（デフォルト import）
  // 経由の呼び出しにもモックを効かせるため。
  return { ...actual, statSync, default: { ...actual, statSync } };
});

// 【補足】巨大 inode 偽装を有効化／無効化するヘルパー。割り当て済み ID と連番もリセットする。
function armBigInodeVolume(): void {
  bigInodeVolume.armed = true;
  bigInodeVolume.ids.clear();
  bigInodeVolume.next = 1n;
}

function disarmBigInodeVolume(): void {
  bigInodeVolume.armed = false;
  bigInodeVolume.ids.clear();
  bigInodeVolume.next = 1n;
}

it('the statSync mock forwards every option, not just `bigint`', () => {
  // Pins the forwarding the mock's own comment claims. `throwIfNoEntry:
  // false` is an established pattern in this package; a mock that rebuilt the
  // options bag from `bigint` alone dropped it, so an absent file threw
  // ENOENT instead of reading as `undefined` — a failure that presents as a
  // production bug rather than a mock artifact. The same rebuild also left
  // `mtimeNs` undefined, killing the mtime disjunct of both plan guards.
  //
  // 日本語
  // モック自身のコメントが主張する転送を固定するテスト。`throwIfNoEntry: false` はこの
  // パッケージで定着した書き方で、`bigint` だけからオプションを組み直したモックはこれを落とし、
  // 無いファイルで `undefined` ではなく ENOENT を投げていた（本番のバグのように見える失敗）。
  // 同じ組み直しで `mtimeNs` も undefined になり、plan の 2 つのガードの mtime 判定が無効化されていた。
  const root = mkdtempSync(join(tmpdir(), 'repo-context-mock-'));
  try {
    expect(
      statSync(join(root, 'no-such-file.json'), { throwIfNoEntry: false }),
    ).toBeUndefined();
    const present = join(root, 'present.json');
    writeFileSync(present, '{}');
    expect(typeof statSync(present, { bigint: true }).ino).toBe('bigint');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// 【補足】ここから下はテスト用の小さなヘルパー群。
// temp(): 一時ディレクトリを作り、afterEach でまとめて消すため tempRoots に記録する。
// write(): 親ディレクトリを作ってから書く。readJson(): JSON ファイルを読んでパースする。
const tempRoots: string[] = [];

function temp(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-context-')));
  tempRoots.push(root);
  return root;
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

// Isolate the fixture from the developer's git environment, exactly like
// the sibling review-pipeline git fixtures: a global `commit.gpgsign=true`
// fails the suite for want of a key, and a global `core.hooksPath` runs the
// developer's hooks inside the test commits (`git worktree add` fires
// post-checkout too). The wrappers under test read `process.env` per call.
//
// 日本語
// フィクスチャを開発者の git 環境から隔離する（隣の review パイプライン系 git テストと同じ）。
// グローバルの `commit.gpgsign=true` は鍵が無くてテストを失敗させ、グローバルの `core.hooksPath` は
// テスト中のコミットで開発者のフックを走らせてしまう（`git worktree add` も post-checkout を
// 発火する）。テスト対象のラッパーは呼び出しのたびに `process.env` を読むので、ここで env を
// 差し替えれば効く。
let gitIsolation: ReturnType<typeof isolateHostGitConfig>;

beforeEach(() => {
  gitIsolation = isolateHostGitConfig();
});

afterEach(() => {
  gitIsolation.dispose();
  // Every test builds fixture worktrees (several with initialized git
  // repos) in the OS tmpdir; leaking them accumulates toward ENOSPC on
  // long-lived machines.
  // 日本語: 各テストは OS の一時ディレクトリにフィクスチャのワークツリー（git 初期化済みのものも
  // 複数）を作る。消し忘れると長く動くマシンではディスク枯渇（ENOSPC）に向かって溜まっていく。
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  tempRoots.length = 0;
});

// 【補足】initGit: テンプレート無しで git init し、ユーザー名・署名無効・存在しないフック
// ディレクトリをリポジトリ単位で設定する（環境に依存しない決定的なコミットのため）。
// commitAll: 全ファイルをコミットしてその SHA（HEAD）を返す。mergeBaseSha として使う。
function initGit(root: string): void {
  execFileSync('git', ['init', '-q', '--template=', root]);
  execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', root, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', root, 'config', 'commit.gpgsign', 'false']);
  execFileSync('git', [
    '-C',
    root,
    'config',
    'core.hooksPath',
    join(root, '.no-such-hooks'),
  ]);
}

function commitAll(root: string): string {
  execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, 'commit', '-qm', 'snapshot']);
  return execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
}

// 【補足】context(): テスト用 provider が返す「完全な」リポジトリコンテキストの見本。
// `1 as const` は型をリテラル型 1 に固定する（version は 1 しか許されない型に合わせる）。
function context(provider = 'fake-provider') {
  return {
    version: 1 as const,
    provider,
    label: 'Fake project',
    domains: ['runtime'],
    relatedPaths: ['src/related.ts'],
    recommendedTests: ['test:runtime'],
    requiredConfigurations: ['debug'],
    requiredAgents: ['test-matrix' as const],
    unverifiedDimensions: ['Alternate runtime was not exercised'],
    verificationNotes: ['Use the repository native test runner'],
  };
}

// 【補足】planAt: plan レポート JSON を root/plan.json に書いてパスを返す。
// writeManifest: 実 provider（マニフェスト方式）が読む .qwen/review-context.json を書く。
// paths で「どの変更パスに適用されるか」を指定し、変更ファイルと一致しなければコンテキストは null。
// manifestContext(): そのマニフェストから実 provider が生成するはずの期待値。
function planAt(root: string, plan: object): string {
  const path = join(root, 'plan.json');
  write(path, `${JSON.stringify(plan)}\n`);
  return path;
}

function writeManifest(worktree: string, paths = ['src/**']): void {
  write(
    join(worktree, '.qwen', 'review-context.json'),
    JSON.stringify({
      version: 1,
      label: 'Manifest project',
      rules: [{ paths, domains: ['runtime'] }],
    }),
  );
}

function manifestContext() {
  return {
    version: 1,
    provider: 'manifest',
    label: 'Manifest project',
    domains: ['runtime'],
    relatedPaths: [],
    recommendedTests: [],
    requiredConfigurations: [],
    requiredAgents: [],
    unverifiedDimensions: [],
    verificationNotes: [],
  };
}

// 【補足】run: plan を書いて runRepoContext を実行し、plan と出力（context.json）のパスを返す。
// providers を省略すると本番と同じ既定の provider（マニフェスト方式）が使われる。
// 渡した場合はテスト用の偽 provider で置き換えられる（依存性注入 dependency injection）。
function run(
  root: string,
  worktree: string,
  plan: object,
  providers?: readonly RepositoryContextProvider[],
): { planPath: string; outPath: string } {
  const planPath = planAt(root, plan);
  const outPath = join(root, 'context.json');
  if (providers === undefined) {
    runRepoContext({ plan: planPath, worktree, out: outPath });
  } else {
    runRepoContext({ plan: planPath, worktree, out: outPath }, providers);
  }
  return { planPath, outPath };
}

describe('repo-context providers and trust boundary', () => {
  // 【補足】DOCS_NAV_PROFILE（ドキュメントのナビゲーション変更向けの軽量レビュー・プロファイル）を
  // コンテキストが要求する担当者に応じて取り消す（revoke）かどうかの組み合わせ表。
  // 例: 6c 担当が必要で effort=high なら、軽量プロファイルでは足りないので取り消す。
  // effort=medium ではその担当が走らないので取り消さない。%j は値を JSON 表記でテスト名に入れる。
  it.each([
    { requiredAgents: [], effort: 'high', revoke: false },
    { requiredAgents: ['6c'] as const, effort: 'high', revoke: true },
    { requiredAgents: ['test-matrix'] as const, effort: 'high', revoke: false },
    { requiredAgents: ['6c'] as const, effort: 'medium', revoke: false },
  ])(
    'applies roster policy before revoking the profile: %j',
    ({ requiredAgents, effort, revoke }) => {
      const root = temp();
      const worktree = join(root, 'worktree');
      mkdirSync(worktree);
      const { planPath } = run(
        root,
        worktree,
        {
          files: [{ path: 'docs/_meta.ts' }],
          reviewProfile: DOCS_NAV_PROFILE,
          prNumber: '11426',
          ownerRepo: 'QwenLM/qwen-code',
          worktreePath: worktree,
          effort,
          srcDiffLines: 0,
          diffLines: 13,
        },
        [
          {
            provide: () => ({
              ...context(),
              requiredAgents: [...requiredAgents],
            }),
          },
        ],
      );
      expect(readJson(planPath)).toMatchObject({
        repositoryContext: { provider: 'fake-provider' },
      });
      if (revoke)
        expect(readJson(planPath)).not.toHaveProperty('reviewProfile');
      else
        expect(readJson(planPath)).toHaveProperty(
          'reviewProfile',
          DOCS_NAV_PROFILE,
        );
    },
  );

  it('writes null and clears stale context when no provider matches', () => {
    // 【補足】どの provider も一致しないときは出力に null を書き、plan に残っていた古い
    // repositoryContext を削除する（前回実行の値を引きずらない）。
    const root = temp();
    const worktree = join(root, 'worktree');
    mkdirSync(worktree);
    const { planPath, outPath } = run(
      root,
      worktree,
      {
        files: [{ path: 'src/change.ts' }],
        repositoryContext: context(),
      },
      [],
    );
    expect(readJson(outPath)).toBeNull();
    expect(readJson(planPath)).not.toHaveProperty('repositoryContext');
  });

  it('fails actionably when the worktree vanished mid-review (#9205)', () => {
    // A concurrent same-PR cleanup (or any delete) removes the worktree a
    // review is running on; the bare `ENOENT … lstat` realpathSync produced
    // named neither the cause nor the remedy.
    // 日本語: 同じ PR の並行クリーンアップ（や何らかの削除）で、実行中レビューのワークツリーが
    // 消えることがある。realpathSync が出す素の `ENOENT … lstat` では原因も対処法も分からなかった。
    // そこで「何が無いか」と「fetch-pr を再実行せよ」という対処を含むメッセージを出す。
    const root = temp();
    const planPath = planAt(root, { files: [] });
    expect(() =>
      runRepoContext(
        {
          plan: planPath,
          worktree: join(root, 'missing-worktree'),
          out: join(root, 'context.json'),
        },
        [],
      ),
    ).toThrow(
      'is missing — recreate the review worktree ' +
        '(for PR targets: re-run `qwen review fetch-pr`)',
    );
  });

  it('keeps the precise error for a worktree path that is not a directory', () => {
    // A regular file at --worktree is NOT a missing worktree: converting it
    // to the "missing" remedy would point at a fix that cannot help.
    // 日本語: --worktree に通常ファイルがあるのは「ワークツリーの欠落」ではない。
    // 「missing」の対処法に変換すると、役に立たない修正を案内してしまう。
    const root = temp();
    const planPath = planAt(root, { files: [] });
    const notADirectory = join(root, 'worktree-file');
    write(notADirectory, 'not a directory\n');
    expect(() =>
      runRepoContext(
        {
          plan: planPath,
          worktree: notADirectory,
          out: join(root, 'context.json'),
        },
        [],
      ),
    ).toThrow('worktree is not a directory');
  });

  // Windows/libuv maps a regular file as an intermediate path component
  // to ENOENT, never ENOTDIR — see the measured record in
  // serve/fs/paths.ts — so the kernel shape this pins is POSIX-only.
  // 日本語: Windows/libuv は、途中のパス要素が通常ファイルである場合を ENOTDIR ではなく
  // ENOENT にする（serve/fs/paths.ts の実測記録を参照）。よってここで固定するカーネルの挙動は POSIX 専用。
  it.skipIf(process.platform === 'win32')(
    'rethrows ENOTDIR when a regular file is an intermediate path component',
    () => {
      // `--worktree <file>/subdir` is a malformed argument, not a missing
      // worktree: the "re-run fetch-pr" remedy cannot fix it, and absorbing
      // ENOTDIR into the missing-worktree message would lose the diagnosis
      // that names the real cause.
      // 日本語: `--worktree <file>/subdir` は引数の誤りで、ワークツリーの欠落ではない。
      // 「fetch-pr を再実行」では直らず、ENOTDIR を missing-worktree のメッセージに吸収すると
      // 本当の原因を示す診断が失われる。
      const root = temp();
      const planPath = planAt(root, { files: [] });
      const blocker = join(root, 'blocker');
      write(blocker, 'not a directory\n');
      expect(() =>
        runRepoContext(
          {
            plan: planPath,
            worktree: join(blocker, 'wt'),
            out: join(root, 'context.json'),
          },
          [],
        ),
      ).toThrow('ENOTDIR');
    },
  );

  it('passes sorted unique changed paths and local identity to a provider', () => {
    // 【補足】provider に渡る入力を検証する: 実パス化したワークツリー、重複除去＋ソート済みの
    // 変更パス、ローカル（mergeBaseSha 無し）の場合はワークツリー上のファイルを読む
    // readIdentityFile（末尾改行は除去、無いファイルは null）。
    // vi.fn<型>(実装) は呼び出し回数などを記録できるモック関数を作る。
    const root = temp();
    const worktree = join(root, 'worktree');
    write(join(worktree, '.review', 'identity'), 'local\n');
    const provide = vi.fn<RepositoryContextProvider['provide']>((input) => {
      expect(input.worktree).toBe(realpathSync(worktree));
      expect(input.changedPaths).toEqual(['src/a.ts', 'src/b.ts']);
      expect(input.readIdentityFile('.review/identity')).toBe('local');
      expect(input.readIdentityFile('.review/missing')).toBeNull();
      return context();
    });
    const { planPath, outPath } = run(
      root,
      worktree,
      {
        files: [
          { path: 'src/b.ts' },
          { path: 'src/a.ts' },
          { path: 'src/a.ts' },
        ],
      },
      [{ provide }],
    );
    expect(provide).toHaveBeenCalledOnce();
    expect(readJson(outPath)).toEqual(context());
    expect(readJson(planPath)).toHaveProperty('repositoryContext', context());
  });

  it('uses the trusted base manifest for pull-request opt in and opt out', () => {
    // 【補足】PR レビューでの opt-in（適用）/ opt-out（不適用）が、HEAD 側ではなく
    // マージベースのマニフェストで決まることを、2 つのリポジトリで両方向から検証する。
    const root = temp();
    const worktree = join(root, 'repository');
    initGit(worktree);
    writeManifest(worktree);
    write(join(worktree, 'src', 'change.ts'), 'base\n');
    const base = commitAll(worktree);
    // A second commit makes HEAD != mergeBaseSha: a reader that took the
    // manifest from HEAD (instead of the recorded base) would see the
    // forged non-matching scope and drop the context.
    // 日本語: 2 つ目のコミットで HEAD != mergeBaseSha にする。マニフェストを（記録された
    // ベースではなく）HEAD から読む実装だと、偽装された一致しないスコープを見てコンテキストを落とす。
    writeManifest(worktree, ['docs/**']);
    commitAll(worktree);
    expect(
      readJson(
        run(join(root, 'base-enabled'), worktree, {
          files: [{ path: 'src/change.ts' }],
          mergeBaseSha: base,
        }).outPath,
      ),
    ).toEqual(manifestContext());

    const second = join(root, 'second');
    initGit(second);
    writeManifest(second, ['docs/**']);
    write(join(second, 'src', 'change.ts'), 'base\n');
    const disabledBase = commitAll(second);
    // Head-side commit carries a matching manifest that must never opt IN.
    // 日本語: head 側のコミットには一致するマニフェストがあるが、それで opt IN してはならない。
    writeManifest(second);
    commitAll(second);
    expect(
      readJson(
        run(join(root, 'base-disabled'), second, {
          files: [{ path: 'src/change.ts' }],
          mergeBaseSha: disabledBase,
        }).outPath,
      ),
    ).toBeNull();
  });

  it('reads pull-request identity only from the trusted base commit', () => {
    const root = temp();
    const worktree = join(root, 'repository');
    initGit(worktree);
    write(join(worktree, '.review', 'identity'), 'base\n');
    write(join(worktree, 'src', 'change.ts'), 'base\n');
    const base = commitAll(worktree);
    // Commit the forged head-side identity so HEAD != mergeBaseSha: a reader
    // keyed on HEAD would return 'head' and fail the assertion.
    // 日本語: 偽装した head 側の identity をコミットして HEAD != mergeBaseSha にする。
    // HEAD 基準で読む実装なら 'head' を返してこの検証が失敗する。
    write(join(worktree, '.review', 'identity'), 'head\n');
    commitAll(worktree);
    const provide = vi.fn<RepositoryContextProvider['provide']>((input) => {
      expect(input.readIdentityFile('.review/identity')).toBe('base');
      return context();
    });
    const { outPath } = run(
      root,
      worktree,
      {
        files: [{ path: 'src/change.ts' }],
        mergeBaseSha: base,
      },
      [{ provide }],
    );
    // The provider MUST have run: an early return or a swallowed provider
    // error would otherwise keep every inner expect unexecuted and green.
    // 日本語: provider が必ず実行されていること。早期 return や provider エラーの握りつぶしが
    // あると、内側の expect が一度も実行されないまま緑になってしまうため。
    expect(provide).toHaveBeenCalledOnce();
    expect(readJson(outPath)).toEqual(context());
  });

  it('does not let the current tree opt in or opt out of base identity', () => {
    // 【補足】作業ツリー（HEAD 側）の内容で、ベースの判定を覆せない（有効化も無効化もできない）ことの検証。
    const root = temp();
    const worktree = join(root, 'repository');
    initGit(worktree);
    write(join(worktree, '.review', 'identity'), 'enabled\n');
    write(join(worktree, 'src', 'change.ts'), 'base\n');
    const base = commitAll(worktree);
    write(join(worktree, '.review', 'identity'), 'disabled\n');
    commitAll(worktree);
    const enabled: RepositoryContextProvider = {
      provide(input) {
        return input.readIdentityFile('.review/identity') === 'enabled'
          ? context()
          : null;
      },
    };
    expect(
      readJson(
        run(
          join(root, 'base-enabled'),
          worktree,
          { files: [{ path: 'src/change.ts' }], mergeBaseSha: base },
          [enabled],
        ).outPath,
      ),
    ).toEqual(context());

    const second = join(root, 'second');
    initGit(second);
    write(join(second, '.review', 'identity'), 'disabled\n');
    write(join(second, 'src', 'change.ts'), 'base\n');
    const disabledBase = commitAll(second);
    write(join(second, '.review', 'identity'), 'enabled\n');
    commitAll(second);
    expect(
      readJson(
        run(
          join(root, 'base-disabled'),
          second,
          {
            files: [{ path: 'src/change.ts' }],
            mergeBaseSha: disabledBase,
          },
          [enabled],
        ).outPath,
      ),
    ).toBeNull();
  });

  it('writes null when the identity is absent at the base commit', () => {
    // "Absent at the base" is a definite state (`ls-tree` exits 0 with no
    // output), distinct from "git failed" — and a head-side manifest never
    // substitutes for it: deleting the existence probe would make `git show`
    // throw and this test fail instead of returning null.
    // 日本語: 「ベースに存在しない」は確定した状態（`ls-tree` が終了コード 0 で出力なし）で、
    // 「git が失敗した」とは区別される。また head 側のマニフェストが代わりに使われることもない。
    // 存在確認を削除すると `git show` が例外を投げ、null を返す代わりにこのテストが失敗する。
    const root = temp();
    const worktree = join(root, 'repository');
    initGit(worktree);
    write(join(worktree, 'src', 'change.ts'), 'base\n');
    const base = commitAll(worktree);
    // Commit the head-side manifest: HEAD != mergeBaseSha, so a probe keyed
    // on HEAD would find the manifest and fail closed on the base read.
    // 日本語: head 側のマニフェストをコミットして HEAD != mergeBaseSha にする。HEAD 基準の確認なら
    // マニフェストを見つけてしまい、ベースの読み取りで安全側に失敗（fail closed）する。
    writeManifest(worktree);
    commitAll(worktree);
    const { planPath, outPath } = run(root, worktree, {
      files: [{ path: 'src/change.ts' }],
      mergeBaseSha: base,
    });
    expect(readJson(outPath)).toBeNull();
    expect(readJson(planPath)).not.toHaveProperty('repositoryContext');
  });

  // Committed symlink objects are not portable to Windows runners.
  // 日本語: コミットされたシンボリックリンクのオブジェクトは Windows の CI ランナーへ移植できない。
  // 【補足】ベース側の読み取り（git のツリーオブジェクトからの読み取り）でも、作業ツリーの読み取りと
  // 同じくツリー内のシンボリックリンクを辿ること。PR モードとローカルモードの両方で同じ結果になるか確認する。
  it.skipIf(process.platform === 'win32')(
    'follows a committed symlink identity like the worktree reader',
    () => {
      const root = temp();
      const worktree = join(root, 'repository');
      initGit(worktree);
      write(
        join(worktree, '.qwen', 'manifest.json'),
        JSON.stringify({
          version: 1,
          label: 'Manifest project',
          rules: [{ paths: ['src/**'], domains: ['runtime'] }],
        }),
      );
      symlinkSync(
        'manifest.json',
        join(worktree, '.qwen', 'review-context.json'),
      );
      write(join(worktree, 'src', 'change.ts'), 'base\n');
      const base = commitAll(worktree);

      expect(
        readJson(
          run(join(root, 'pr'), worktree, {
            files: [{ path: 'src/change.ts' }],
            mergeBaseSha: base,
          }).outPath,
        ),
      ).toEqual(manifestContext());
      expect(
        readJson(
          run(join(root, 'local'), worktree, {
            files: [{ path: 'src/change.ts' }],
          }).outPath,
        ),
      ).toEqual(manifestContext());
    },
  );

  it.skipIf(process.platform === 'win32')(
    'fails closed when a committed identity symlink escapes the tree',
    () => {
      // 【補足】ツリー外を指すシンボリックリンク（../../outside.json）は、追従せず例外で止める。
      const root = temp();
      const worktree = join(root, 'repository');
      initGit(worktree);
      write(join(worktree, 'outside.json'), '{}');
      mkdirSync(join(worktree, '.qwen'), { recursive: true });
      symlinkSync(
        '../../outside.json',
        join(worktree, '.qwen', 'review-context.json'),
      );
      write(join(worktree, 'src', 'change.ts'), 'base\n');
      const base = commitAll(worktree);
      expect(() =>
        run(join(root, 'escape'), worktree, {
          files: [{ path: 'src/change.ts' }],
          mergeBaseSha: base,
        }),
      ).toThrow('escapes the worktree');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'fails closed when the base identity symlink chain exceeds the hop ceiling',
    () => {
      // A committed symlink cycle is the only shape the hop counter guards
      // against; without the counter and the final throw it loops forever.
      // 日本語: コミットされたシンボリックリンクの循環は、ホップ数カウンターが防ぐ唯一の形。
      // カウンターと最後の throw が無ければ無限ループする。
      const root = temp();
      const worktree = join(root, 'repository');
      initGit(worktree);
      mkdirSync(join(worktree, '.qwen'), { recursive: true });
      symlinkSync(
        'loop-b.json',
        join(worktree, '.qwen', 'review-context.json'),
      );
      symlinkSync(
        'review-context.json',
        join(worktree, '.qwen', 'loop-b.json'),
      );
      write(join(worktree, 'src', 'change.ts'), 'base\n');
      const base = commitAll(worktree);
      expect(() =>
        run(join(root, 'cycle'), worktree, {
          files: [{ path: 'src/change.ts' }],
          mergeBaseSha: base,
        }),
      ).toThrow('identity symlink chain is too deep');
    },
  );

  it('degrades to a null artifact when the base fetch failed', () => {
    // merge-base documents the state as not fatal, fetch-pr warns and
    // continues, base-tree refuses the possibly stale sha — repo-context
    // degrades like the unresolved base instead of halting the review.
    // 日本語: merge-base はこの状態を致命的でないと文書化し、fetch-pr は警告して続行し、
    // base-tree は（古いかもしれない）SHA を拒否する。repo-context も、レビューを止めるのではなく
    // ベースが解決できない場合と同様に縮退（degrade）する。
    // 【補足】縮退 = provider を呼ばず、出力は null、plan からも repositoryContext を消す。
    const root = temp();
    const worktree = join(root, 'repository');
    initGit(worktree);
    writeManifest(worktree);
    write(join(worktree, 'src', 'change.ts'), 'base\n');
    const base = commitAll(worktree);
    const provide = vi.fn<RepositoryContextProvider['provide']>(() =>
      context(),
    );
    const { planPath, outPath } = run(
      root,
      worktree,
      {
        files: [{ path: 'src/change.ts' }],
        mergeBaseSha: base,
        baseFetchFailed: true,
      },
      [{ provide }],
    );
    expect(provide).not.toHaveBeenCalled();
    expect(readJson(outPath)).toBeNull();
    expect(readJson(planPath)).not.toHaveProperty('repositoryContext');
  });

  it('fails closed for an invalid or unresolvable base', () => {
    // 【補足】SHA の形式として不正な値（'nope'）や、形式は正しいが存在しないコミット（0 が 40 個）
    // では、縮退ではなく例外で止める（記録が壊れている可能性があるため）。
    const root = temp();
    const worktree = join(root, 'repository');
    initGit(worktree);
    write(join(worktree, 'src', 'change.ts'), 'base\n');
    commitAll(worktree);
    const provider: RepositoryContextProvider = { provide: () => context() };
    expect(() =>
      run(
        join(root, 'invalid'),
        worktree,
        { files: [{ path: 'src/change.ts' }], mergeBaseSha: 'nope' },
        [provider],
      ),
    ).toThrow('mergeBaseSha is invalid');
    expect(() =>
      run(
        join(root, 'stale'),
        worktree,
        {
          files: [{ path: 'src/change.ts' }],
          mergeBaseSha: '0'.repeat(40),
        },
        [provider],
      ),
    ).toThrow('cannot be resolved');
  });

  it('writes null without consulting the worktree when the base never resolved', () => {
    // fetch-pr records `mergeBaseSha: null` and degrades rather than failing
    // the review; repo-context must degrade the same way — and MUST NOT fall
    // back to the worktree reader, which would take the manifest from the PR
    // head, the exact read the trust boundary forbids.
    // 日本語: fetch-pr はベースが解決できないと `mergeBaseSha: null` を記録し、レビューを失敗させずに
    // 縮退する。repo-context も同じく縮退しなければならず、しかもワークツリーの読み取りに
    // フォールバックしてはならない。それは PR head からマニフェストを読むことになり、まさに
    // 信頼境界が禁じている読み取りだからである。
    const root = temp();
    const worktree = join(root, 'repository');
    initGit(worktree);
    writeManifest(worktree); // a head-side manifest that must never be read （決して読まれてはならない head 側のマニフェスト）
    write(join(worktree, 'src', 'change.ts'), 'base\n');
    commitAll(worktree);
    const provide = vi.fn<RepositoryContextProvider['provide']>(() =>
      context(),
    );

    const first = run(
      join(root, 'null-base'),
      worktree,
      { files: [{ path: 'src/change.ts' }], mergeBaseSha: null },
      [{ provide }],
    );
    expect(provide).not.toHaveBeenCalled();
    expect(readJson(first.outPath)).toBeNull();
    expect(readJson(first.planPath)).not.toHaveProperty('repositoryContext');

    // A failed base fetch with no resolved sha degrades the same way: there
    // is nothing stale, and nothing to trust.
    // 日本語: SHA が解決されず、さらにベースの fetch も失敗した場合も同様に縮退する:
    // 古いものも、信頼できるものも何も無い。
    const second = run(
      join(root, 'null-base-fetch-failed'),
      worktree,
      {
        files: [{ path: 'src/change.ts' }],
        mergeBaseSha: null,
        baseFetchFailed: true,
      },
      [{ provide }],
    );
    expect(provide).not.toHaveBeenCalled();
    expect(readJson(second.outPath)).toBeNull();
  });

  it('normalizes identity content identically in local and pull-request modes', () => {
    // A provider that exact-compares a marker file must get the same value in
    // both modes: CRLF normalised to LF, surrounding whitespace trimmed. The
    // interior CRLF is the pin — a single trailing one is stripped by trim
    // alone.
    // 日本語: マーカーファイルを完全一致で比較する provider は、両モードで同じ値を受け取らねば
    // ならない: CRLF は LF に正規化し、前後の空白は除去する。内部の CRLF が肝心の検証点で、
    // 末尾 1 つの CRLF だけなら trim だけで消えてしまうため。
    // 【補足】ローカルモード（ワークツリー読み取り）と PR モード（git オブジェクト読み取り、
    // core.autocrlf=false で CRLF をそのまま保存）を順に走らせて比べている。
    const root = temp();
    const worktree = join(root, 'worktree');
    write(join(worktree, '.review', 'identity'), 'token\r\ntail\r\n');
    const localProvide = vi.fn<RepositoryContextProvider['provide']>(
      (input) => {
        expect(input.readIdentityFile('.review/identity')).toBe('token\ntail');
        return context();
      },
    );
    run(root, worktree, { files: [{ path: 'src/change.ts' }] }, [
      { provide: localProvide },
    ]);
    expect(localProvide).toHaveBeenCalledOnce();

    const repository = join(root, 'repository');
    initGit(repository);
    execFileSync('git', ['-C', repository, 'config', 'core.autocrlf', 'false']);
    write(join(repository, '.review', 'identity'), 'token\r\ntail\r\n');
    write(join(repository, 'src', 'change.ts'), 'base\n');
    const base = commitAll(repository);
    const prProvide = vi.fn<RepositoryContextProvider['provide']>((input) => {
      expect(input.readIdentityFile('.review/identity')).toBe('token\ntail');
      return context();
    });
    run(
      root,
      repository,
      { files: [{ path: 'src/change.ts' }], mergeBaseSha: base },
      [{ provide: prProvide }],
    );
    expect(prProvide).toHaveBeenCalledOnce();
  });

  it('treats an identity path resolving to the worktree root as absent', () => {
    // 【補足】ワークツリーのルート自身を指すシンボリックリンク（root-link）は、ファイルとして
    // 読めないので「存在しない」（null）として扱うこと。
    const root = temp();
    const worktree = join(root, 'worktree');
    mkdirSync(worktree);
    symlinkSync(worktree, join(worktree, 'root-link'));
    const provide = vi.fn<RepositoryContextProvider['provide']>((input) => {
      expect(input.readIdentityFile('root-link')).toBeNull();
      return context();
    });
    run(root, worktree, { files: [{ path: 'src/change.ts' }] }, [{ provide }]);
    expect(provide).toHaveBeenCalledOnce();
  });

  // Permission-based failure injection is meaningless where permission bits
  // do not bind: root with its DAC capabilities ignores them, and chmod(0)
  // does not block reads on Windows.
  // 日本語: パーミッションによる失敗の注入は、パーミッションビットが効かない環境では無意味。
  // root は DAC 権限（capabilities）で無視でき、Windows では chmod(0) で読み取りを防げない。
  const permissionBitsIgnored = !arePermissionBitsEnforced();

  it.skipIf(permissionBitsIgnored)(
    'fails closed when a present local identity file cannot be read',
    // 【補足】ローカルの identity ファイルが存在するのに読めない（chmod 0）ときは、
    // 「無い」扱いにせず例外で止める（fail closed）。finally で権限を戻して後片付けできるようにする。
    () => {
      const root = temp();
      const worktree = join(root, 'worktree');
      const identity = join(worktree, '.review', 'identity');
      write(identity, 'token\n');
      chmodSync(identity, 0);
      try {
        expect(() =>
          run(root, worktree, { files: [{ path: 'src/change.ts' }] }, [
            {
              provide(input) {
                input.readIdentityFile('.review/identity');
                return context();
              },
            },
          ]),
        ).toThrow();
      } finally {
        chmodSync(identity, 0o644);
      }
    },
  );

  it.skipIf(permissionBitsIgnored)(
    'keeps the artifact when the plan write fails',
    () => {
      // Write ordering is artifact-then-plan on purpose: when the plan write is
      // the one that fails, the artifact has landed but the plan is untouched,
      // so the two never disagree about a run — the next invocation rewrites
      // both.
      // 日本語: 書き込み順は意図的に「成果物 → plan」。plan の書き込みが失敗した場合、成果物は
      // 書かれているが plan は無変更なので、両者がある実行について食い違うことはない
      // （次回の実行で両方とも書き直される）。
      // 【補足】plan のディレクトリを読み取り専用（0o555）にして plan 書き込みだけを失敗させている。
      const root = temp();
      const worktree = join(root, 'worktree');
      mkdirSync(worktree);
      const planDir = join(root, 'plan-dir');
      mkdirSync(planDir);
      const planPath = join(planDir, 'plan.json');
      write(
        planPath,
        `${JSON.stringify({ files: [{ path: 'src/change.ts' }] })}\n`,
      );
      const outPath = join(root, 'context.json');
      const before = readFileSync(planPath, 'utf8');
      chmodSync(planDir, 0o555);
      try {
        expect(() =>
          runRepoContext({ plan: planPath, worktree, out: outPath }, [
            { provide: () => context() },
          ]),
        ).toThrow();
        expect(readJson(outPath)).toEqual(context());
        expect(readFileSync(planPath, 'utf8')).toBe(before);
      } finally {
        chmodSync(planDir, 0o755);
      }
    },
  );

  it('supports recorded linked-worktree paths', () => {
    // 【補足】`git worktree add` で作ったリンクドワークツリー（linked worktree）を、plan に相対パス
    // （worktreePath: '../linked'）で記録した場合もサポートすること。
    const root = temp();
    const repository = join(root, 'repository');
    initGit(repository);
    write(join(repository, 'src', 'change.ts'), 'base\n');
    commitAll(repository);
    const linked = join(root, 'linked');
    execFileSync('git', ['-C', repository, 'worktree', 'add', '-q', linked]);
    const provide = vi.fn<RepositoryContextProvider['provide']>((input) => {
      // The provider must receive the LINKED worktree, not the main
      // repository root the plan's --git-common-dir resolves to.
      // 日本語: provider が受け取るのはリンクドワークツリーであって、plan の
      // --git-common-dir が解決するメインリポジトリのルートではない。
      expect(input.worktree).toBe(realpathSync(linked));
      return context();
    });
    const { planPath, outPath } = run(
      root,
      linked,
      {
        files: [{ path: 'src/change.ts' }],
        worktreePath: '../linked',
      },
      [{ provide }],
    );
    expect(provide).toHaveBeenCalledOnce();
    expect(readJson(outPath)).toEqual(context());
    expect(readJson(planPath)).toHaveProperty('repositoryContext', context());
  });

  // On Windows `mountRootFor` refuses every absolute path (a drive letter is a
  // colon), so containment cannot exist there and this pair of cases has no
  // answer to assert.
  // 日本語: Windows では `mountRootFor` がすべての絶対パスを拒否する（ドライブ文字にコロンが
  // 含まれるため）ので、包含関係（containment）が成立せず、この 2 ケースには検証すべき答えがない。
  const itWhereContainmentExists = it.skipIf(process.platform === 'win32');

  itWhereContainmentExists(
    'refuses to read identity files through a rewritten review-worktree gitfile',
    () => {
      // This command's whole point is that the identity files come from the
      // MERGE BASE rather than from the PR head — and every read it makes
      // (`--git-common-dir`, `cat-file -e`, `ls-tree`, `show <base>:<path>`)
      // resolves the repository through the review worktree's own `.git`,
      // which sits inside the directory the sandbox hands the reviewed code
      // read-write. Read through a rewritten pointer, the "merge base"
      // identity is whatever the PR author committed into a repository they
      // planted, and the boundary is decoration.
      //
      // 日本語
      // このコマンドの存在意義は、identity ファイルを PR head ではなく「マージベース」から読む点に
      // ある。ところが読み取り（`--git-common-dir`、`cat-file -e`、`ls-tree`、`show <base>:<path>`）は
      // すべて、レビュー用ワークツリー自身の `.git`（gitfile）を通じてリポジトリを解決する。その
      // `.git` は、サンドボックスがレビュー対象コードに読み書き可能で渡すディレクトリの中にある。
      // 書き換えられたポインター経由で読むと、「マージベース」の identity は PR 作者が仕込んだ
      // リポジトリにコミットした任意の内容になり、信頼境界は飾りになってしまう。
      // 【補足】gitfile とはリンクドワークツリーにある `.git` ファイル（中身は `gitdir: <管理ディレクトリ>`）。
      const root = temp();
      const repository = join(root, 'repository');
      initGit(repository);
      write(join(repository, 'src', 'change.ts'), 'base\n');
      const base = commitAll(repository);
      const worktree = join(repository, '.qwen', 'tmp', 'review-pr-1');
      mkdirSync(dirname(worktree), { recursive: true });
      execFileSync('git', [
        '-C',
        repository,
        'worktree',
        'add',
        '-q',
        '--detach',
        worktree,
        'HEAD',
      ]);
      // The plant: an admin entry copied beside the tree, inside the same
      // temp dir, with git's own BARE backpointer so the round-trip gates
      // this command inherits all agree with it.
      // 日本語: 仕込み（plant）。管理エントリ（admin entry）をツリーの隣、同じ一時ディレクトリ内に
      // コピーし、git 自身の BARE な逆ポインターを付ける。これで、このコマンドが継承する往復確認の
      // ゲートもすべてこの偽物と整合してしまう（それでも拒否できるかを検証する）。
      plantAdminEntry(
        join(repository, '.qwen', 'tmp', '.evil-git'),
        join(repository, '.git', 'worktrees', 'review-pr-1'),
        worktree,
        join(repository, '.git'),
      );

      expect(() =>
        run(root, worktree, {
          files: [{ path: 'src/change.ts' }],
          mergeBaseSha: base,
        }),
      ).toThrow(/refusing to read the repository context/);
    },
  );

  itWhereContainmentExists(
    'still reads a review worktree whose pointer is the one the pipeline wrote',
    () => {
      // The admit arm: the geometry the gate above refuses is the SAME
      // geometry every PR review runs in, so a gate that refused on location
      // alone would refuse every review.
      // 日本語: 受け入れ側のケース。上のゲートが拒否する配置は、すべての PR レビューが実行される
      // 配置と「同じ」なので、場所だけで拒否するゲートはすべてのレビューを拒否してしまう。
      const root = temp();
      const repository = join(root, 'repository');
      initGit(repository);
      // Committed, because the identity read this command makes is
      // `git show <mergeBase>:<path>` — a manifest that exists only in the
      // working tree is the HEAD-side one the trust boundary refuses.
      // 日本語: コミットしておく。このコマンドの identity 読み取りは `git show <mergeBase>:<path>`
      // であり、作業ツリーにしか無いマニフェストは信頼境界が拒否する HEAD 側のものだから。
      writeManifest(repository);
      write(join(repository, 'src', 'change.ts'), 'base\n');
      const base = commitAll(repository);
      const worktree = join(repository, '.qwen', 'tmp', 'review-pr-1');
      mkdirSync(dirname(worktree), { recursive: true });
      execFileSync('git', [
        '-C',
        repository,
        'worktree',
        'add',
        '-q',
        '--detach',
        worktree,
        'HEAD',
      ]);

      const { outPath } = run(root, worktree, {
        files: [{ path: 'src/change.ts' }],
        mergeBaseSha: base,
      });
      expect(readJson(outPath)).toEqual(manifestContext());
    },
  );

  it('rejects a recorded worktree path that matches no checkout', () => {
    // The guard's rejection branch: a plan recorded for one checkout must
    // not be served identity reads from a different worktree.
    // 日本語: ガードの拒否側の分岐。あるチェックアウト用に記録された plan に対して、別の
    // ワークツリーから identity を読ませてはならない。
    const root = temp();
    const worktree = join(root, 'worktree');
    mkdirSync(worktree);
    expect(() =>
      run(root, worktree, {
        files: [{ path: 'src/change.ts' }],
        worktreePath: '../somewhere-else',
      }),
    ).toThrow('does not match plan.worktreePath');
  });

  it('degrades to a null artifact when the base identity path is a directory', () => {
    // `git show <base>:<dir>` exits 0 with the tree listing; the guard must
    // map a directory at the identity path to null — worktree mode's
    // `isFile() === false` — instead of feeding the listing to the parser,
    // whose throw would fail the whole review closed over a clean degrade.
    // 日本語: `git show <base>:<dir>` はツリーの一覧を出して終了コード 0 になる。ガードは identity
    // パスにあるディレクトリを null に写像しなければならない（ワークツリーモードの
    // `isFile() === false` に相当）。一覧をパーサーに渡すと、その例外で、本来はきれいに縮退できる
    // 場面なのにレビュー全体が fail closed してしまう。
    const root = temp();
    const worktree = join(root, 'repository');
    initGit(worktree);
    write(join(worktree, '.qwen', 'review-context.json', 'inner.txt'), '{}\n');
    write(join(worktree, 'src', 'change.ts'), 'base\n');
    const base = commitAll(worktree);
    const { outPath } = run(root, worktree, {
      files: [{ path: 'src/change.ts' }],
      mergeBaseSha: base,
    });
    expect(readJson(outPath)).toBeNull();
  });

  it.skipIf(process.platform === 'win32')(
    'reads a broken trailing-slash identity symlink as absent in both modes',
    () => {
      // A target ending in `/` that resolves to a regular file fails
      // ENOTDIR on disk (local mode); base mode must degrade the same way
      // instead of dropping the empty segment and returning content.
      // 日本語: `/` で終わり、通常ファイルを指すリンク先は、ディスク上では（ローカルモード）ENOTDIR で
      // 失敗する。ベースモードも同様に縮退しなければならず、空のセグメントを落として内容を返しては
      // ならない。
      const root = temp();
      const worktree = join(root, 'repository');
      initGit(worktree);
      write(
        join(worktree, '.qwen', 'manifest.json'),
        JSON.stringify({
          version: 1,
          label: 'Manifest project',
          rules: [{ paths: ['src/**'], domains: ['runtime'] }],
        }),
      );
      symlinkSync(
        'manifest.json/',
        join(worktree, '.qwen', 'review-context.json'),
      );
      write(join(worktree, 'src', 'change.ts'), 'base\n');
      const base = commitAll(worktree);

      const pr = run(join(root, 'pr'), worktree, {
        files: [{ path: 'src/change.ts' }],
        mergeBaseSha: base,
      });
      expect(readJson(pr.outPath)).toBeNull();
      const local = run(join(root, 'local'), worktree, {
        files: [{ path: 'src/change.ts' }],
      });
      expect(readJson(local.outPath)).toBeNull();
    },
  );

  it('rejects identity traversal and symlink escapes', () => {
    // 【補足】provider が `../outside`（親への遡り）、`/outside`（絶対パス）、ワークツリー外を指す
    // シンボリックリンク `identity` を読もうとしたら、いずれも例外で拒否すること。
    const root = temp();
    const worktree = join(root, 'worktree');
    mkdirSync(worktree);
    write(join(root, 'outside'), 'secret\n');
    symlinkSync(join(root, 'outside'), join(worktree, 'identity'));
    for (const identityPath of ['../outside', '/outside', 'identity']) {
      expect(() =>
        run(
          join(root, identityPath.replaceAll('/', '_')),
          worktree,
          { files: [{ path: 'src/change.ts' }] },
          [
            {
              provide(input) {
                input.readIdentityFile(identityPath);
                return context();
              },
            },
          ],
        ),
      ).toThrow();
    }
  });

  it('skips unsafe changed paths instead of aborting the step', () => {
    // Changed paths are only matched against manifest globs, never opened, so
    // an unsafe-but-real path (a backslash is a legal POSIX filename byte)
    // must not kill a step that runs on every review — it just cannot match.
    // 日本語: 変更パスはマニフェストの glob と照合されるだけで開かれることはない。よって安全でないが
    // 実在しうるパス（POSIX ではバックスラッシュも正当なファイル名のバイト）で、全レビューで走る
    // このステップを止めてはならない。単に一致しないだけにする。
    // 【補足】ここでは '../secret' が除外され、'src/ok.ts' だけが provider に渡ることを確認する。
    const root = temp();
    const worktree = join(root, 'worktree');
    mkdirSync(worktree);
    const provide = vi.fn<RepositoryContextProvider['provide']>((input) => {
      expect(input.changedPaths).toEqual(['src/ok.ts']);
      return context();
    });
    run(
      root,
      worktree,
      { files: [{ path: '../secret' }, { path: 'src/ok.ts' }] },
      [{ provide }],
    );
    expect(provide).toHaveBeenCalledOnce();
  });

  it('still rejects a corrupted plan whose file paths are not strings', () => {
    // 【補足】一方、path が文字列ですらない（42）場合は plan 自体の破損なので例外で止める。
    const root = temp();
    const worktree = join(root, 'worktree');
    mkdirSync(worktree);
    expect(() => run(root, worktree, { files: [{ path: 42 }] })).toThrow(
      'plan.files[0].path is invalid',
    );
  });

  it('rejects plan/out aliases and preserves the plan on artifact failure', (ctx) => {
    // 【補足】--out が --plan と同じファイル（同一パス・ハードリンク）なら拒否し、成果物の書き込みが
    // 失敗しても plan は変更されないことを検証する。ctx は vitest のテストコンテキストで、
    // ctx.skip() により実行時に条件付きでスキップできる。
    const root = temp();
    const worktree = join(root, 'worktree');
    mkdirSync(worktree);
    const planPath = planAt(root, { files: [{ path: 'src/change.ts' }] });
    expect(() =>
      runRepoContext({ plan: planPath, worktree, out: planPath }, [
        { provide: () => context() },
      ]),
    ).toThrow('--out must differ');

    const alias = join(root, 'alias.json');
    linkSync(planPath, alias);
    // The guard needs the volume to expose a file id at all. `isSameFile`
    // stats with `{ bigint: true }` (the #11848 conversion), so a 64-bit
    // NTFS id above 2^53 arrives exact and the alias is refused there too;
    // only an ino-0 volume (FAT/exFAT/SMB) still degrades to canonical
    // spellings, which cannot see a hard link — that skip is by design.
    // 日本語: このガードは、ボリュームがファイル ID を公開していることが前提。`isSameFile` は
    // `{ bigint: true }` で stat する（#11848 の変換）ので、2^53 を超える 64 ビットの NTFS ID も
    // 正確に届き、そこでも別名は拒否される。ino が 0 のボリューム（FAT/exFAT/SMB）だけは正規化した
    // パス表記の比較に縮退し、ハードリンクを見抜けない。そこでのスキップは設計どおり。
    const inode = statSync(planPath).ino;
    if (inode <= 0) {
      ctx.skip();
      return;
    }
    expect(() =>
      runRepoContext({ plan: planPath, worktree, out: alias }, [
        { provide: () => context() },
      ]),
    ).toThrow('--out must differ');

    const before = readFileSync(planPath, 'utf8');
    const outDirectory = join(root, 'out-directory');
    mkdirSync(outDirectory);
    expect(() =>
      runRepoContext({ plan: planPath, worktree, out: outDirectory }, [
        { provide: () => context() },
      ]),
    ).toThrow();
    expect(readFileSync(planPath, 'utf8')).toBe(before);
  });

  it('rejects an --out whose canonical identity equals an absent --plan', () => {
    // The hardened absent-side semantics, untested by the alias cases above
    // (which all compare two EXISTING paths): neither file is on disk yet,
    // but --out is spelled through a symlinked directory component, so its
    // canonical identity is the plan's. A revert to the old local sameFile —
    // false whenever a side is absent — passes green and re-opens the
    // overwrite this guard closes.
    // 日本語: 強化された「存在しない側」の意味論。上の別名ケースはどれも「既存の 2 パス」を比べて
    // いるので検証されていない。どちらのファイルもまだディスクに無いが、--out はシンボリックリンク
    // のディレクトリ要素を経由して綴られているので、正規化した実体は plan と同じになる。旧来の
    // ローカル sameFile（どちらかが無ければ false）に戻しても緑のまま通り、このガードが塞いだ
    // 上書きが再び可能になってしまう。
    const root = temp();
    const worktree = join(root, 'worktree');
    mkdirSync(worktree);
    mkdirSync(join(root, 'real'));
    symlinkSync(join(root, 'real'), join(root, 'link'));
    expect(() =>
      runRepoContext(
        {
          plan: join(root, 'real/plan.json'),
          worktree,
          out: join(root, 'link/plan.json'),
        },
        [{ provide: () => context() }],
      ),
    ).toThrow('--out must differ');
  });

  it('rejects invalid provider output', () => {
    // 【補足】provider の出力も検証される（validateRepositoryContext）。未知の担当者ロールは拒否。
    // `as never` は型検査をすり抜けて不正な値を渡すためのテスト用キャスト。
    const root = temp();
    const worktree = join(root, 'worktree');
    mkdirSync(worktree);
    expect(() =>
      run(root, worktree, { files: [{ path: 'src/change.ts' }] }, [
        {
          provide: () =>
            ({
              ...context(),
              requiredAgents: ['unknown-role'],
            }) as never,
        },
      ]),
    ).toThrow('unsupported role');
  });

  it('declares all required command options and uses the default manifest provider', () => {
    // 【補足】yargs の builder に偽の yargs オブジェクト（option() が自分自身を返すモック）を渡し、
    // 宣言されたオプションを記録する。後半では provider を渡さない handler 経由で、既定の
    // マニフェスト provider が使われることを確認する。
    const option = vi.fn().mockReturnThis();
    const built = (repoContextCommand.builder as (yargs: unknown) => unknown)({
      option,
    });
    expect(built).toBeDefined();
    // Names AND the `demandOption` flags — the flags are what makes the
    // options required; without them the handler dies on a raw TypeError
    // instead of yargs' clean missing-argument usage error.
    // 日本語: 名前「と」`demandOption` フラグを検証する。オプションを必須にするのはこのフラグで、
    // 無いとハンドラーは yargs のきれいな「引数不足」使用法エラーではなく、生の TypeError で落ちる。
    expect(
      option.mock.calls.map(([name, config]) => [
        name,
        (config as { demandOption?: boolean }).demandOption,
      ]),
    ).toEqual([
      ['plan', true],
      ['worktree', true],
      ['out', true],
    ]);

    const root = temp();
    const worktree = join(root, 'worktree');
    writeManifest(worktree);
    const plan = planAt(root, { files: [{ path: 'src/change.ts' }] });
    const out = join(root, 'context.json');
    (repoContextCommand.handler as (args: unknown) => void)({
      plan,
      worktree,
      out,
    });
    expect(readJson(out)).toEqual(manifestContext());
  });

  it('preserves plan fields the command does not know across the rewrite', () => {
    // The rewrite must carry every field downstream steps read — `files[]`,
    // `effort`, and anything else the plan holds — not just
    // `repositoryContext`.
    // 日本語: 書き換えでは、後続ステップが読むすべてのフィールド（`files[]`、`effort`、その他
    // plan が持つもの）を引き継がなければならない。`repositoryContext` だけではない。
    const root = temp();
    const worktree = join(root, 'worktree');
    mkdirSync(worktree);
    const { planPath } = run(
      root,
      worktree,
      {
        files: [{ path: 'src/change.ts' }],
        effort: 'high',
        customField: 'kept',
      },
      [{ provide: () => context() }],
    );
    expect(readJson(planPath)).toMatchObject({
      files: [{ path: 'src/change.ts' }],
      effort: 'high',
      customField: 'kept',
      repositoryContext: context(),
    });
  });

  it('rejects a corrupted plan whose files field is not an array', () => {
    // The sibling gate for item-level shape: a corrupted plan must exit
    // fail-closed, not produce empty changedPaths and a null artifact.
    // 日本語: 項目単位の形式チェックと対になるゲート。壊れた plan は fail closed で終了すべきで、
    // 空の changedPaths と null の成果物を作ってはならない。
    const root = temp();
    const worktree = join(root, 'worktree');
    mkdirSync(worktree);
    expect(() => run(root, worktree, { files: 'oops' })).toThrow(
      'plan.files must be an array',
    );
  });

  it('creates a missing --out parent directory', () => {
    // 【補足】--out の親ディレクトリが無ければ作成してから書くこと。
    const root = temp();
    const worktree = join(root, 'worktree');
    mkdirSync(worktree);
    const planPath = planAt(root, { files: [{ path: 'src/change.ts' }] });
    const outPath = join(root, 'fresh-subdir', 'context.json');
    runRepoContext({ plan: planPath, worktree, out: outPath }, [
      { provide: () => context() },
    ]);
    expect(readJson(outPath)).toEqual(context());
  });

  it('fails closed when the local identity exceeds the size limit', () => {
    // The identity read is size-capped BEFORE its content is parsed; an
    // oversized manifest must throw rather than masquerade as readable.
    // 日本語: identity の読み取りは内容をパースする「前」にサイズ上限で打ち切る。大きすぎる
    // マニフェストは、読めるふりをせず例外を投げなければならない。
    const root = temp();
    const worktree = join(root, 'worktree');
    write(
      join(worktree, '.qwen', 'review-context.json'),
      `"${'x'.repeat(MAX_IDENTITY_BYTES)}"`,
    );
    expect(() =>
      run(root, worktree, { files: [{ path: 'src/change.ts' }] }),
    ).toThrow('exceeds the size limit');
  });

  // Windows symlink creation needs elevated privileges.
  // 日本語: Windows でのシンボリックリンク作成には昇格した権限が必要。
  it.skipIf(process.platform === 'win32')(
    'canonicalizes a symlinked --worktree argument',
    () => {
      // Local-mode containment compares fully realpathed identity reads
      // against the canonicalised argument; with an un-canonicalised
      // argument whose ancestor is a symlink (macOS /tmp, linked mounts or
      // home dirs) every identity read computes an escaping path and the
      // whole review fails closed.
      // 日本語: ローカルモードの包含チェックは、完全に realpath 化した identity 読み取り先と、
      // 正規化した引数を比べる。祖先がシンボリックリンク（macOS の /tmp、リンクしたマウントや
      // ホームディレクトリ）である未正規化の引数だと、すべての identity 読み取りが外部への脱出と
      // 計算され、レビュー全体が fail closed してしまう。
      const root = temp();
      const worktree = join(root, 'worktree');
      write(join(worktree, '.review', 'identity'), 'local\n');
      const link = join(root, 'worktree-link');
      symlinkSync(worktree, link);
      const provide = vi.fn<RepositoryContextProvider['provide']>((input) => {
        expect(input.worktree).toBe(realpathSync(worktree));
        expect(input.readIdentityFile('.review/identity')).toBe('local');
        return context();
      });
      run(root, link, { files: [{ path: 'src/change.ts' }] }, [{ provide }]);
      expect(provide).toHaveBeenCalledOnce();
    },
  );

  it('attaches context from a SHA-256 repository', () => {
    // The mergeBaseSha validator's 64-hex alternative exists for SHA-256
    // repositories; without this pin a future simplification to 40-hex
    // ships green and hard-fails every PR review in such a repository on a
    // correctly recorded value.
    // 日本語: mergeBaseSha の検証にある 64 桁 16 進の選択肢は SHA-256 リポジトリのためのもの。
    // この固定が無いと、将来 40 桁だけに「簡略化」しても緑のまま出荷され、そうしたリポジトリでは
    // 正しく記録された値なのにすべての PR レビューが失敗してしまう。
    const root = temp();
    const worktree = join(root, 'repository');
    try {
      execFileSync('git', [
        'init',
        '-q',
        '--template=',
        '--object-format=sha256',
        worktree,
      ]);
    } catch {
      return; // git < 2.29 has no object format （git 2.29 未満は object format 非対応なので検証を省略）
    }
    execFileSync('git', [
      '-C',
      worktree,
      'config',
      'user.email',
      'test@example.com',
    ]);
    execFileSync('git', ['-C', worktree, 'config', 'user.name', 'Test']);
    execFileSync('git', ['-C', worktree, 'config', 'commit.gpgsign', 'false']);
    writeManifest(worktree);
    write(join(worktree, 'src', 'change.ts'), 'base\n');
    const base = commitAll(worktree);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(
      readJson(
        run(join(root, 'sha256'), worktree, {
          files: [{ path: 'src/change.ts' }],
          mergeBaseSha: base,
        }).outPath,
      ),
    ).toEqual(manifestContext());
  });

  it.skipIf(process.platform === 'win32')(
    'reads a `.`-targeted identity symlink as absent in both modes',
    () => {
      // A target like `a/.` walks THROUGH `a`, so the kernel fails ENOTDIR
      // when `a` is a file; base mode must degrade to null exactly like the
      // worktree reader instead of dropping the `.` and reading the blob —
      // the "base mode reads strictly less, never more" invariant.
      // 日本語: `a/.` のようなリンク先は `a` を「通り抜ける」ので、`a` がファイルならカーネルは
      // ENOTDIR で失敗する。ベースモードもワークツリー読み取りと全く同様に null へ縮退せねばならず、
      // `.` を落として blob を読んではならない。これは「ベースモードが読むものは常に厳密に少なく、
      // 決して多くない」という不変条件である。
      const root = temp();
      const worktree = join(root, 'repository');
      initGit(worktree);
      write(join(worktree, '.qwen', 'a'), '{}');
      symlinkSync('a/.', join(worktree, '.qwen', 'review-context.json'));
      write(join(worktree, 'src', 'change.ts'), 'base\n');
      const base = commitAll(worktree);
      const pr = run(join(root, 'pr'), worktree, {
        files: [{ path: 'src/change.ts' }],
        mergeBaseSha: base,
      });
      expect(readJson(pr.outPath)).toBeNull();
      const local = run(join(root, 'local'), worktree, {
        files: [{ path: 'src/change.ts' }],
      });
      expect(readJson(local.outPath)).toBeNull();
    },
  );
});

describe('the plan mtime is the run epoch — enrichment must not advance it', () => {
  // The run-session ledger, deadline stamps, prompt records and transcripts
  // are all fenced on the plan's mtime, and fetch-pr's session entry lands an
  // orchestrator turn BEFORE this command runs. A rewrite that advanced the
  // mtime re-keyed the epoch mid-run and orphaned everything recorded before
  // it — a resumed run then saw no prior evidence at all.
  //
  // 日本語
  // run-session 台帳（ledger）、期限スタンプ、プロンプト記録、トランスクリプトはすべて plan の
  // mtime を柵（fence）にしており、fetch-pr のセッションエントリはこのコマンドより「前」に
  // オーケストレーターのターンを記録する。mtime を進めてしまう書き換えは実行途中で epoch の
  // キーを変え、それ以前の記録をすべて孤立させる。再開（resume）した実行は過去の証跡を
  // 一切見られなくなっていた。
  // 【補足】つまり plan.json の更新時刻は「この実行の ID」のように使われているので、
  // 内容を書き換えても更新時刻は元の値に戻す必要がある。
  it('preserves the plan mtime across the enrichment rewrite', () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-context-epoch-'));
    try {
      const worktree = join(root, 'wt');
      mkdirSync(worktree, { recursive: true });
      const planPath = planAt(root, { files: [{ path: 'src/a.ts' }] });
      const before = new Date(Date.now() - 3600_000);
      utimesSync(planPath, before, before);
      const mtimeBefore = statSync(planPath).mtimeMs;

      runRepoContext({ plan: planPath, worktree, out: join(root, 'ctx.json') });

      // Within a millisecond, not exactly: `mtimeMs` is a double over a
      // nanosecond clock and `utimesSync` takes seconds as a double, so a
      // restore costs a unit in the last place on ext4 (…911.999 goes back as
      // …911.998). That is the same tolerance the ledger's own plan fence
      // uses, and the assertion that matters — the entries stay visible — is
      // the one below.
      //
      // 日本語
      // 完全一致ではなく 1 ミリ秒以内で比べる: `mtimeMs` はナノ秒クロック上の double で、
      // `utimesSync` は秒を double で受け取るため、ext4 では復元時に最下位桁が 1 単位ずれる
      // （…911.999 が …911.998 で戻る）。これは台帳自身の plan 柵と同じ許容幅であり、本当に重要な
      // 検証（エントリが見え続けること）は下のほうにある。
      expect(Math.abs(statSync(planPath).mtimeMs - mtimeBefore)).toBeLessThan(
        1,
      );
      // The rewrite itself still happened — asserted on CONTENT, not just
      // parseability: a regression that skips the write when content changed
      // passes both mtime assertions.
      // 日本語: 書き換え自体は行われたこと。パースできるかだけでなく「内容」で検証する:
      // 内容が変わったのに書き込みを飛ばす退行は、mtime の両検証を通ってしまうため。
      expect(
        (JSON.parse(readFileSync(planPath, 'utf8')) as Record<string, unknown>)[
          'repositoryContext'
        ],
      ).toBeUndefined();
      expect(readFileSync(planPath, 'utf8')).toContain('files');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('skips the write entirely when the enrichment changes nothing', () => {
    // The resumed-run common case the code comments on, unreachable from
    // `planAt` fixtures: those write compact JSON while production plans are
    // written by `stringifyPlanReport`, so `planUnchanged` was always false
    // in this suite and the skip branch ran nowhere. Write the plan the way
    // production does, with its context already attached, and assert no
    // write happened at all — the strongest form of "the epoch cannot move"
    // is that the commit-then-restore window never opens.
    //
    // 日本語
    // コードのコメントが言及する「再開した実行」でよくあるケース（`planAt` のフィクスチャでは
    // 到達できない）。フィクスチャはコンパクトな JSON を書くが、本番の plan は
    // `stringifyPlanReport` で書かれるので、このスイートでは `planUnchanged` が常に false で、
    // スキップ分岐はどこでも実行されていなかった。本番と同じ方法でコンテキスト付きの plan を書き、
    // 書き込みが一切起きないことを検証する。「epoch が動かない」ことの最も強い形は、
    // commit-then-restore の隙間がそもそも開かないことである。
    const root = mkdtempSync(join(tmpdir(), 'repo-context-skip-'));
    try {
      const worktree = join(root, 'wt');
      mkdirSync(worktree, { recursive: true });
      const planPath = join(root, 'plan.json');
      const context0 = context();
      const planObj = {
        files: [{ path: 'src/a.ts' }],
        repositoryContext: context0,
      };
      writeFileSync(planPath, stringifyPlanReport(planObj as never));
      const before = new Date(Date.now() - 3600_000);
      utimesSync(planPath, before, before);
      const inoBefore = statSync(planPath).ino;
      const mtimeBefore = statSync(planPath).mtimeMs;

      const same: RepositoryContextProvider = {
        provide: () => context0,
      };
      runRepoContext(
        { plan: planPath, worktree, out: join(root, 'ctx.json') },
        [same],
      );

      // Same inode, same mtime: not restored — never rewritten.
      // 日本語: inode も mtime も同じ = 復元されたのではなく、そもそも書き換えられていない。
      expect(statSync(planPath).ino).toBe(inoBefore);
      expect(statSync(planPath).mtimeMs).toBe(mtimeBefore);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('aborts on a rename-replacement even with the mtime restored', () => {
    // The inode disjunct: an in-place rewrite fires the mtime clause, so a
    // swap that RESTORES the mtime — the checkpoint-faking shape — is the
    // only thing this half catches, and no test exercised it.
    // 日本語: inode 側の判定。その場での書き換えは mtime 側で検出されるので、mtime を「元に戻す」
    // 差し替え（チェックポイントを偽装する形）を捕まえられるのはこちらだけで、それを検証する
    // テストが無かった。
    // 【補足】racer（競合者）provider は計算中に plan を別ファイルへ差し替える並行実行を模擬する。
    const root = mkdtempSync(join(tmpdir(), 'repo-context-ino-'));
    try {
      const worktree = join(root, 'wt');
      mkdirSync(worktree, { recursive: true });
      const planPath = planAt(root, { files: [{ path: 'src/a.ts' }] });
      const before = statSync(planPath);
      const racer: RepositoryContextProvider = {
        provide() {
          // Replace the FILE (new inode), then put the old mtime back.
          // 日本語: ファイルを置き換え（新しい inode）、古い mtime を戻す。
          const tmp = join(root, 'swap.json');
          writeFileSync(tmp, readFileSync(planPath, 'utf8'));
          rmSync(planPath);
          renameSync(tmp, planPath);
          utimesSync(planPath, before.atime, before.mtime);
          return null;
        },
      };
      expect(() =>
        runRepoContext(
          { plan: planPath, worktree, out: join(root, 'ctx.json') },
          [racer],
        ),
      ).toThrow(/changed while repository context was being computed/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('aborts on a rename-replacement whose inode shares a double-rounding bucket (#12574)', () => {
    // On a volume whose file ids exceed 2^53 (NTFS), a number-backed
    // `Stats.ino` rounds at the JS boundary: 2^60+1 and 2^60+2 are the SAME
    // double. The compare-and-refuse guard then sees a replacement as the
    // same file, and this run writes contents derived from the OLD plan
    // under the NEW run's epoch — the fail-open the guard exists to
    // prevent. The pose assigns each distinct file a sequential id above
    // 2^60; only a `{ bigint: true }` comparison keeps them apart.
    //
    // 日本語
    // ファイル ID が 2^53 を超えるボリューム（NTFS）では、number ベースの `Stats.ino` は JS との
    // 境界で丸められる: 2^60+1 と 2^60+2 は「同じ」double になる。すると比較して拒否するガードは
    // 差し替えを同一ファイルと誤認し、この実行は「古い」plan から導いた内容を「新しい」実行の
    // epoch の下に書いてしまう。これはガードが防ぐべき fail-open そのもの。偽装処理は異なるファイル
    // ごとに 2^60 超の連番 ID を割り当てるので、`{ bigint: true }` で比較したときだけ区別できる。
    armBigInodeVolume();
    try {
      const root = mkdtempSync(join(tmpdir(), 'repo-context-bucket-'));
      try {
        const worktree = join(root, 'wt');
        mkdirSync(worktree, { recursive: true });
        const planPath = planAt(root, { files: [{ path: 'src/a.ts' }] });
        const before = statSync(planPath);
        // Pin the pose itself, on two DISTINCT files (the helper dedupes by
        // real dev/ino, so stat'ing one path twice yields one id). Without
        // this both #12574 witnesses can pass while exercising nothing: with
        // the mock inert, or a pose base below 2^53, the racer's rename still
        // produces genuinely distinct ids, the guard fires for the wrong
        // reason, and reverting `{ bigint: true }` in production ships green.
        //
        // 日本語
        // 偽装そのものを「異なる 2 ファイル」で固定しておく（ヘルパーは実際の dev/ino で重複除去
        // するので、同じパスを 2 回 stat しても ID は 1 つ）。これが無いと、#12574 の 2 つの証拠
        // テストは何も検証せずに通りうる: モックが効いていない、あるいは偽装の基点が 2^53 未満だと、
        // racer の rename が本当に異なる ID を生み、ガードが誤った理由で発火し、本番から
        // `{ bigint: true }` を外しても緑のまま出荷されてしまう。
        // 【補足】bigint では異なり（not.toBe）、Number にすると同じ（toBe）ことが「衝突の前提」。
        const posedScratch = join(root, 'pose-probe.json');
        writeFileSync(posedScratch, '{}');
        const posedPlan = statSync(planPath, { bigint: true });
        const posedOther = statSync(posedScratch, { bigint: true });
        expect(posedPlan.ino).not.toBe(posedOther.ino);
        expect(Number(posedPlan.ino)).toBe(Number(posedOther.ino));
        rmSync(posedScratch);
        const racer: RepositoryContextProvider = {
          provide() {
            // Replace the FILE (new inode in the same double bucket), then
            // put the old mtime back — the mtime disjunct stays silent.
            // 日本語: ファイルを置き換え（同じ double の丸め先に入る新しい inode）、古い mtime を
            // 戻す。これで mtime 側の判定は沈黙する。
            const tmp = join(root, 'swap.json');
            writeFileSync(tmp, readFileSync(planPath, 'utf8'));
            rmSync(planPath);
            renameSync(tmp, planPath);
            utimesSync(planPath, before.atime, before.mtime);
            return null;
          },
        };
        expect(() =>
          runRepoContext(
            { plan: planPath, worktree, out: join(root, 'ctx.json') },
            [racer],
          ),
        ).toThrow(/changed while repository context was being computed/);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    } finally {
      disarmBigInodeVolume();
    }
  });

  it('aborts when the plan changed while providers were running', () => {
    // The plan path is shared per PR and providers take real time: a
    // concurrent capture can replace the file mid-computation, and this run
    // would then write contents derived from the OLD plan and restore the
    // NEW run's epoch over them — the other run's ledger and transcripts
    // pass an exact mtime fence against a plan they never described.
    // 日本語: plan のパスは PR ごとに共有され、provider の処理には実時間がかかる。並行する
    // capture が計算途中でファイルを置き換えることがあり、そうなるとこの実行は「古い」plan から
    // 導いた内容を書き、その上に「新しい」実行の epoch を復元してしまう。他方の実行の台帳と
    // トランスクリプトは、自分を記述していない plan に対して mtime の完全一致柵を通過してしまう。
    const root = mkdtempSync(join(tmpdir(), 'repo-context-cas-'));
    try {
      const worktree = join(root, 'wt');
      mkdirSync(worktree, { recursive: true });
      const planPath = planAt(root, { files: [{ path: 'src/a.ts' }] });
      const racer: RepositoryContextProvider = {
        provide() {
          // The concurrent run captures the plan mid-computation.
          // 日本語: 並行する実行が、計算途中で plan を capture する（書き換え＋mtime を 1 分先へ）。
          writeFileSync(planPath, JSON.stringify({ files: [] }));
          const later = new Date(Date.now() + 60_000);
          utimesSync(planPath, later, later);
          return null;
        },
      };
      expect(() =>
        runRepoContext(
          { plan: planPath, worktree, out: join(root, 'ctx.json') },
          [racer],
        ),
      ).toThrow(/changed while repository context was being computed/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves a SUB-MILLISECOND plan mtime, and stays silent about it', () => {
    // The case a `Date`-backdated fixture cannot reach. `Date` carries whole
    // milliseconds; APFS and ext4 keep nanoseconds. Restoring from
    // `planStat.mtime` truncates the remainder, so the plan comes back with a
    // mtime that is CLOSE to the original and not equal to it — and the run
    // ledger's exact `planMtimeMs === planMtime` fence reads that as a
    // different plan and drops every session entry, silently emptying the
    // resume ledger. The test that shipped alongside the restore used an
    // integer-millisecond fixture, which round-trips exactly and sees none of
    // this.
    //
    // 日本語
    // `Date` で過去日時にずらしたフィクスチャでは到達できないケース。`Date` はミリ秒単位までしか
    // 持たないが、APFS や ext4 はナノ秒を保持する。`planStat.mtime` から復元すると端数が切り捨て
    // られ、plan の mtime は元の値に「近いが等しくない」値に戻る。すると run 台帳の厳密な
    // `planMtimeMs === planMtime` 柵はそれを別の plan と読み、すべてのセッションエントリを捨てて
    // 再開用の台帳を黙って空にする。復元処理と一緒に出荷されたテストは整数ミリ秒のフィクスチャを
    // 使っていたため、正確に往復してしまい、この問題をまったく検出できなかった。
    const root = mkdtempSync(join(tmpdir(), 'repo-context-epoch-sub-ms-'));
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    // 【補足】stderr への出力をモックして捕捉し、最後に警告が出ていないことを確認する。
    try {
      const worktree = join(root, 'wt');
      mkdirSync(worktree, { recursive: true });
      const planPath = planAt(root, { files: [{ path: 'src/a.ts' }] });
      // Seconds as a float: 0.1234567 s past the epoch second, which no
      // `Date` can hold.
      // 日本語: 秒を浮動小数で指定。エポック秒から 0.1234567 秒後で、どの `Date` も保持できない値。
      const seconds = Math.floor(Date.now() / 1000) - 3600 + 0.1234567;
      utimesSync(planPath, seconds, seconds);
      const mtimeBefore = statSync(planPath).mtimeMs;
      // The ledger `fetch-pr` writes an orchestrator turn before this command
      // runs: S0 is the interrupted attempt, S1 the continuation reading it.
      // 日本語: `fetch-pr` はこのコマンドの前にオーケストレーターのターンを台帳に書く:
      // S0 は中断された試行、S1 はそれを読む継続実行。
      appendRunSession(planPath, { QWEN_CODE_SESSION_ID: 'S0' });
      recordResume(planPath, { QWEN_CODE_SESSION_ID: 'S1' });
      // The fixture is only meaningful if this filesystem actually keeps the
      // fraction; on one that does not, the integer case above already covers
      // it.
      // 日本語: このフィクスチャは、ファイルシステムが実際に端数を保持する場合にしか意味がない。
      // 保持しないファイルシステムでは、上の整数のケースがすでにカバーしている。
      const hasSubMs = mtimeBefore !== Math.floor(mtimeBefore);

      runRepoContext({ plan: planPath, worktree, out: join(root, 'ctx.json') });

      if (hasSubMs) {
        // 10us, not the ledger's 1ms rail. Measured over 400 samples of this
        // fixture: the nanosecond restore round-trips it with drift exactly
        // 0, while a millisecond-truncating one — `Number(anchor.mtimeMs) /
        // 1000`, the one-token "simplification" that reads as equivalent now
        // that `anchor` is a `BigIntStats` whose `mtimeMs` truncates toward
        // zero — drifts 0.4568ms, the fixture's whole sub-ms fraction. At the
        // 1ms rail both pass, the run epoch moves on every content-changing
        // enrichment, and that eats 46% of the tolerance the resume ledger
        // fences on. 10us separates them ~46x and stays inside the 1ms check
        // production itself applies (repo-context.ts:534).
        //
        // 日本語
        // 台帳の 1ms の許容幅ではなく 10µs で比べる。このフィクスチャで 400 サンプル計測したところ、
        // ナノ秒精度の復元は誤差ちょうど 0 で往復する一方、ミリ秒で切り捨てる復元
        // （`Number(anchor.mtimeMs) / 1000`。`anchor` が `mtimeMs` を 0 方向に切り捨てる
        // `BigIntStats` になった今では等価に見える 1 トークンの「簡略化」）は 0.4568ms、つまり
        // フィクスチャのミリ秒未満の端数がまるごとずれる。1ms の幅だと両方とも通り、内容が変わる
        // 拡充のたびに run epoch が動き、再開台帳の柵の許容幅の 46% を食いつぶす。10µs なら両者を
        // 約 46 倍の差で分離でき、本番自身が適用する 1ms チェック（repo-context.ts:534）の内側に収まる。
        expect(Math.abs(statSync(planPath).mtimeMs - mtimeBefore)).toBeLessThan(
          0.01,
        );
      }
      // The consequence that actually matters, asserted end to end rather
      // than inferred from a timestamp: the session entry `fetch-pr` wrote
      // before this command ran is still THIS run's. Honest scope note: with
      // the ledger fence tolerating 1ms, a `Date`-based restore (which loses
      // strictly less than 1ms) would ALSO pass this assertion — the fence's
      // tolerance is what makes that regression benign, so what pins the
      // end-to-end visibility is this assertion, and what pins the float
      // restore itself is the tightened `hasSubMs` bound above.
      //
      // 日本語
      // 本当に重要な帰結を、タイムスタンプから推測するのではなくエンドツーエンドで検証する:
      // このコマンドの実行前に `fetch-pr` が書いたセッションエントリが、まだ「この」実行のものと
      // して見えること。正直な範囲の注記: 台帳の柵は 1ms を許容するので、`Date` ベースの復元
      // （失う誤差は厳密に 1ms 未満）でもこの検証は通る。その退行を無害にしているのは柵の許容幅で
      // あり、エンドツーエンドの可視性を固定するのはこの検証、浮動小数での復元そのものを固定する
      // のは上の厳しくした `hasSubMs` の範囲チェックである。
      expect(priorSessionIds(planPath, { QWEN_CODE_SESSION_ID: 'S1' })).toEqual(
        ['S0'],
      );
      // And no WARNING: the verification compares floats that survived a
      // filesystem round trip, so an exact-equality check reports failure on
      // every enrichment that changed anything.
      // 日本語: そして警告も出ないこと。検証はファイルシステムを往復した浮動小数同士を比べるので、
      // 完全一致で比べると何かを変更した拡充のたびに失敗を報告してしまう。
      const printed = err.mock.calls.map((c) => String(c[0])).join('');
      expect(printed).not.toContain("could not restore the plan's timestamp");
    } finally {
      err.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('commitPlanPreservingEpoch — the epoch never advances, even torn', () => {
  // 【補足】commitPlanPreservingEpoch(plan, 新内容, anchor) は、一時ファイルに新内容を書いて
  // anchor（書き換え前に bigint で取った stat）の時刻を刻み、直前に同一性を再確認してから
  // rename で置き換える。以下はその原子性と、並行 capture を上書きしない安全性を検証する。
  // beforeEach で 5 分前の mtime を持つ plan.json を毎回用意する。
  let root: string;
  let plan: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'commit-epoch-')));
    plan = join(root, 'plan.json');
    writeFileSync(plan, '{"old":true}');
    const past = new Date(Date.now() - 300_000);
    utimesSync(plan, past, past);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('the committed file carries the anchor epoch, atomically', () => {
    // The temp file is stamped BEFORE the rename: there is no instant at
    // which the plan path exists with an advanced mtime, so a kill at any
    // point leaves either the old plan under the old epoch or the new plan
    // under the old epoch — never the new plan under a new one. The
    // separate write-then-restore pair had exactly that instant, and the
    // skip-when-identical retry guard made it permanent.
    //
    // 日本語
    // 一時ファイルには rename の「前」に時刻を刻む: plan のパスが進んだ mtime を持って存在する瞬間が
    // 無いので、どの時点で kill されても「古い epoch の古い plan」か「古い epoch の新しい plan」の
    // どちらかが残り、「新しい epoch の新しい plan」には決してならない。以前の「書いてから復元」の
    // 2 段階にはまさにその瞬間があり、内容が同一ならスキップする再試行ガードがそれを恒久化していた。
    const anchor = statSync(plan, { bigint: true });
    commitPlanPreservingEpoch(plan, '{"new":true}', anchor);
    expect(readFileSync(plan, 'utf8')).toBe('{"new":true}');
    // Reference the nanosecond field the way production verifies this same
    // restore (repo-context.ts:534), not `anchor.mtimeMs`: that bigint
    // millisecond field TRUNCATES toward zero, and `utimesSync`'s double-
    // seconds conversion lands this `Date` fixture up to a millisecond BELOW
    // its own whole-ms value — measured over 400 distinct `Date` anchors, 194
    // kept an ns remainder above 0.9ms. Against the truncating reference a
    // PERFECT restore therefore read as much as 1.000244ms of apparent error,
    // i.e. the old `<= 1` bound was not merely tight, it was crossable by a
    // correct implementation. Against `mtimeNs` the same restore reads at most
    // 0.000244ms, while a millisecond-truncating restore reads 1.000000ms, so
    // this 10us bound separates them instead of passing both.
    //
    // 日本語
    // 本番がこの復元を検証するのと同じ方法でナノ秒フィールドを参照する（repo-context.ts:534）。
    // `anchor.mtimeMs` は使わない: bigint のミリ秒フィールドは 0 方向に「切り捨て」られ、
    // `utimesSync` の double 秒変換によって、この `Date` フィクスチャは自身の整数ミリ秒値より
    // 最大 1ms「下」に着地する。異なる 400 個の `Date` アンカーで計測したところ、194 個で
    // 0.9ms を超えるナノ秒の端数が残った。したがって切り捨て側の基準に対しては、「完璧な」復元でも
    // 見かけの誤差が最大 1.000244ms になり、旧来の `<= 1` の範囲は単に厳しいだけでなく、正しい実装で
    // 越えうるものだった。`mtimeNs` に対しては同じ復元の誤差は最大 0.000244ms、ミリ秒切り捨ての
    // 復元は 1.000000ms なので、この 10µs の範囲で両者を区別できる（両方を通さない）。
    // 【補足】最後の検証は、一時ファイル（enrich-tmp を含む名前）が残っていないこと。
    expect(
      Math.abs(statSync(plan).mtimeMs - Number(anchor.mtimeNs) / 1e6),
    ).toBeLessThan(0.01);
    expect(readdirSync(root).filter((n) => n.includes('enrich-tmp'))).toEqual(
      [],
    );
  });

  it('refuses to overwrite a capture that landed after the anchor', () => {
    // The compare-and-refuse upstream leaves a read+compare+write window; a
    // concurrent capture landing inside it was silently overwritten with
    // stale derived contents under the OTHER run's epoch. Identity is
    // re-checked against the anchor immediately before the rename.
    // 日本語: 上流の「比較して拒否」には読み取り＋比較＋書き込みの隙間が残る。その隙間に並行する
    // capture が着地すると、「別の」実行の epoch の下で古い派生内容に黙って上書きされていた。
    // そこで rename の直前に、anchor に対して同一性を再確認する。
    const anchor = statSync(plan, { bigint: true });
    writeFileSync(plan, '{"captured":"by-another-run"}');
    expect(() =>
      commitPlanPreservingEpoch(plan, '{"stale":true}', anchor),
    ).toThrow(/changed while repository context was being committed/);
    expect(readFileSync(plan, 'utf8')).toBe('{"captured":"by-another-run"}');
    expect(readdirSync(root).filter((n) => n.includes('enrich-tmp'))).toEqual(
      [],
    );
  });

  it('refuses when the inode moved even if the mtime was forged back', () => {
    // 【補足】inode が変わっていれば、mtime を偽装して戻されていても拒否すること。
    const anchor = statSync(plan, { bigint: true });
    // The imposter is created WHILE the original still exists, then renamed
    // over it — so its inode is guaranteed distinct. A delete-then-create
    // fixture is not: ext4 recycles a just-freed inode number immediately,
    // and the imposter came back as the same (ino, mtime) identity, which
    // no check can (or should) tell apart.
    // 日本語: 偽物は元のファイルがまだ存在する「間」に作り、その上へ rename する。だから inode が
    // 異なることが保証される。「削除してから作成」のフィクスチャでは保証されない: ext4 は解放直後の
    // inode 番号をすぐ再利用し、偽物が同じ (ino, mtime) の同一性で戻ってくる。それはどんなチェックでも
    // 見分けられない（見分けるべきでもない）。
    const imposter = join(root, 'imposter.json');
    writeFileSync(imposter, '{"captured":"by-another-run"}');
    renameSync(imposter, plan);
    // Forge the anchor's mtime onto the imposter: the inode still differs.
    // 日本語: anchor の mtime を偽物に偽装する。それでも inode は異なる。
    utimesSync(
      plan,
      Number(anchor.atimeMs) / 1000,
      Number(anchor.mtimeMs) / 1000,
    );
    expect(() =>
      commitPlanPreservingEpoch(plan, '{"stale":true}', anchor),
    ).toThrow(/changed while repository context was being committed/);
  });

  it('refuses when the replacement inode shares a double-rounding bucket (#12574)', () => {
    // Same fail-open, second guard: `now.ino !== anchor.ino` compared two
    // doubles, so a capture whose file id rounds into the anchor's bucket
    // passed the fence and `renameSync` overwrote another run's capture
    // with stale contents.
    // 日本語: 同じ fail-open の 2 つ目のガード。`now.ino !== anchor.ino` は 2 つの double を比べて
    // いたので、ファイル ID が anchor と同じ丸め先に入る capture は柵を通過し、`renameSync` が別の
    // 実行の capture を古い内容で上書きしていた。
    armBigInodeVolume();
    try {
      const anchor = statSync(plan, { bigint: true });
      const imposter = join(root, 'imposter.json');
      writeFileSync(imposter, '{"captured":"by-another-run"}');
      // Pin the pose on the exact pair this fence compares (see the
      // runRepoContext witness for why an unpinned pose is not a witness).
      // 日本語: この柵が比較するまさにその組で偽装を固定する（固定しない偽装が証拠にならない理由は
      // runRepoContext 側の証拠テストを参照）。
      const posedImposter = statSync(imposter, { bigint: true });
      expect(anchor.ino).not.toBe(posedImposter.ino);
      expect(Number(anchor.ino)).toBe(Number(posedImposter.ino));
      renameSync(imposter, plan);
      // Forge the anchor's mtime onto the imposter: only the inode
      // disjunct can catch the swap, and both ids are in one bucket.
      // 日本語: anchor の mtime を偽物に偽装する。差し替えを捕まえられるのは inode 側の判定だけで、
      // 両 ID は同じ丸め先にある。
      utimesSync(
        plan,
        Number(anchor.atimeMs) / 1000,
        Number(anchor.mtimeMs) / 1000,
      );
      expect(() =>
        commitPlanPreservingEpoch(plan, '{"stale":true}', anchor),
      ).toThrow(/changed while repository context was being committed/);
      expect(readFileSync(plan, 'utf8')).toBe('{"captured":"by-another-run"}');
    } finally {
      disarmBigInodeVolume();
    }
  });
});
