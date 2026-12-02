/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Against a REAL git repo, because the part that breaks is the worktree
// lifecycle — a detached add at a specific SHA, a stale sibling from a crashed
// run, a path that must sit beside the review worktree rather than inside it.
// None of that is exercised by mocking `spawnSync`, and all of it is what makes
// the command fail on a real review.
//
// The build is the seam. It is the slow half and it has its own suite; what
// matters here is that a base tree only counts as `available` when the build
// actually succeeded, since an A/B against a half-built tree measures the build,
// not the diff.
//
// 日本語
// 本物の git リポジトリに対してテストする。壊れやすいのは worktree のライフサイクル —
// 特定 SHA での detached add、クラッシュした実行が残した古い兄弟ツリー、レビュー用 worktree の
// 「中」ではなく「横」に置かなければならないパス — だからである。どれも `spawnSync` を
// モックしても検証できず、しかも実際のレビューでコマンドを失敗させるのはまさにそこである。
//
// ビルドは差し替え口（seam）にする。ビルドは遅い半分で、専用のテストスイートがある。ここで
// 重要なのは、ビルドが実際に成功したときにだけベースツリーを `available` とみなすことだ。
// 半分しかビルドされていないツリーとの A/B 比較は、diff ではなくビルドを測ってしまう。
//
// 【補足】このファイルの役割: base-tree.ts の runBaseTree()（`qwen review base-tree`）と
// sweepStaleLock() の結合テスト。一時ディレクトリに本物の git リポジトリ（base / head の
// 2 コミット）とレビュー用 worktree（.qwen/tmp/review-pr-1）を作り、マージベースの
// detached worktree の作成・ビルド・再利用・破棄の挙動を検証する。
// - ビルドは引数 `build` で差し替え（okBuild / failedBuild など）、npm 等は実行しない。
// - 大きな比重を占めるのは「再利用の柵（reuse fence）」のセキュリティ検証: コンテナ内ビルドが
//   書き換えうるツリーに対して、ホスト側の git が仕込まれた設定（filter / fsmonitor / hooks /
//   .git ポインタの差し替え等）を実行しないこと、怪しい状態では再利用せず作り直すこと。
// - onReuseWindow 等のテスト用フックで、チェックと実行の間の競合（TOCTOU）を再現する。
// 関連: base-tree.ts、lib/base-tree-trust.ts（信頼記録）、lib/worktree.ts、
// services/review-worktree-lease.ts（レビュー worktree のリース）。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  renameSync,
  realpathSync,
  lstatSync,
  symlinkSync,
  utimesSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  runBaseTree,
  sweepStaleLock,
  type BaseTreeReport,
} from './base-tree.js';
import { baseWorktreePath } from './lib/paths.js';
import {
  baseTreeTrustPath,
  builtTreeRecord,
  dropBuiltTree,
  runIdentity,
} from './lib/base-tree-trust.js';
import { adminEntryOf, plantAdminEntry } from './lib/test-utils.js';
import {
  clearReviewWorktreeLease,
  createReviewWorktreeLease,
  recordReviewWorktreeLeaseMergeBase,
  reviewLeasePath,
} from '../../services/review-worktree-lease.js';
import type { BuildTestReport } from './build-test.js';

// Every test here drives real git through spawnSync/execFileSync, so the
// worker's event loop does not turn for the whole file (~2 min on a hosted
// runner). vitest's worker->main `onTaskUpdate` RPC times out after 60s and
// the run exits 1 with every test green. Yielding between tests bounds each
// stall to one test. The timer is captured at load so fake timers cannot
// intercept it (same fix as scripts/tests/test-setup.ts).
//
// 日本語
// ここのテストはすべて spawnSync/execFileSync で本物の git を動かすので、ファイル全体
// （ホスト型ランナーで約 2 分）にわたってワーカーのイベントループが回らない。vitest の
// worker→main の `onTaskUpdate` RPC は 60 秒でタイムアウトし、全テストが成功していても
// 実行が終了コード 1 で終わる。テストの間で制御を譲れば、停止は 1 テスト分に収まる。
// タイマーは読み込み時に捕まえておき、フェイクタイマーに横取りされないようにする
// （scripts/tests/test-setup.ts と同じ対処）。
// 【補足】同期 API はイベントループをブロックする（Java のスレッドとは違い Node.js は
// 単一スレッドのイベントループで動く）。各テスト前に setImmediate で 1 回ループを回す。
const realSetImmediate = setImmediate;
beforeEach(() => new Promise<void>((resolve) => realSetImmediate(resolve)));

// Set from exactly the cases that need it: `rmSync` fails for the paths the
// predicate names — a stale build lock that will not delete. Mode bits cannot
// stage that here, because this suite runs as root in the CI image.
//
// 日本語
// 必要なケースだけが設定する: 述語（predicate）が指すパスに対して `rmSync` が失敗する —
// 削除できない古いビルドロックを再現するため。CI イメージではこのスイートが root で動くので、
// パーミッションビットではこの状況を作れない。
// 【補足】fsFaults は各テストが故障注入（fault injection）に使う共有状態:
// - rmFails: true を返したパスの rmSync を EBUSY で失敗させる
// - lstatFails: true を返したパスの lstatSync を EACCES で失敗させる
// - readdirSeen: 配列を入れると readdirSync が読んだパスを記録する
// - lstatHook: lstatSync の呼び出し直前に任意の処理を差し込む（競合の再現用）
// null なら何もしない（本物の fs と同じ動作）。
const fsFaults = vi.hoisted(() => ({
  rmFails: null as ((path: string) => boolean) | null,
  lstatFails: null as ((path: string) => boolean) | null,
  readdirSeen: null as string[] | null,
  lstatHook: null as ((path: string) => void) | null,
}));

// 【補足】node:fs のモック。readdirSync / lstatSync / rmSync を、fsFaults の設定に従って
// 記録・失敗・フックを挟むラッパーに差し替え、それ以外は本物を使う。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readdirSync: ((...args: unknown[]) => {
      fsFaults.readdirSeen?.push(String(args[0]));
      return (actual.readdirSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.readdirSync,
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
      fsFaults.lstatHook?.(String(args[0]));
      if (fsFaults.lstatFails?.(String(args[0]))) {
        throw Object.assign(
          new Error(`EACCES: permission denied, lstat '${String(args[0])}'`),
          { code: 'EACCES' },
        );
      }
      return actual.lstatSync(...args);
    }) as typeof actual.lstatSync,
    rmSync: ((...args: Parameters<typeof actual.rmSync>) => {
      if (fsFaults.rmFails?.(String(args[0]))) {
        throw Object.assign(
          new Error(`EBUSY: resource busy or locked, rm '${String(args[0])}'`),
          { code: 'EBUSY' },
        );
      }
      return actual.rmSync(...args);
    }) as typeof actual.rmSync,
  };
});

// 【補足】ビルド手順の差し替え用の固定レポート。okBuild は成功、failedBuild は TypeScript の
// エラー（TS2307）で失敗したビルドを表す。`as unknown as` は必要なフィールドだけを持つ
// オブジェクトを型チェックを迂回して BuildTestReport として扱うための二段キャスト。
const okBuild = {
  ok: true,
  toolchain: 'npm',
  build: [{ command: 'npm run build', exitCode: 0 }],
  note: 'built',
} as unknown as BuildTestReport;
const failedBuild = {
  ok: false,
  note: 'TS2307',
  build: [{ command: 'npm run build', exitCode: 2 }],
} as unknown as BuildTestReport;

// Skipped on win32 for the same reason as the sibling suites: `mountRootFor`
// refuses every absolute Windows path (a drive letter is a colon), so no
// mount boundary exists there for the reuse fence to hold — these cases pin
// fence behaviour (reuse, decline, settle, rebuild) that only exists where
// one does. The build-mechanics cases below stay ungated: they are this
// file's coverage for the lane the fence never speaks on.
//
// 日本語
// 兄弟スイートと同じ理由で win32 ではスキップする: `mountRootFor` は Windows の絶対パスを
// すべて拒否する（ドライブレターにコロンが含まれる）ので、そこには再利用の柵が守るべき
// マウント境界が存在しない — これらのケースは、境界が存在する場所にだけある柵の挙動
// （再利用・辞退・確定・再ビルド）を固定する。下のビルドの仕組みに関するケースは制限しない:
// 柵が一切関与しない経路について、このファイルが持つカバレッジだからである。
const itWhereContainmentExists = it.skipIf(process.platform === 'win32');

// A fixture holding a raw 0xff name byte only exists where the filesystem
// stores name bytes verbatim: NTFS is UTF-16 and cannot hold it, and APFS
// rejects invalid UTF-8 with EILSEQ. Linux is the only lane this fixture is
// verified on, so the gate is linux-only — the sibling `lib/worktree.test.ts`
// gates its own `itWhereRawByteNamesExist` the same way.
//
// 日本語
// 生の 0xff バイトを名前に含むフィクスチャは、ファイルシステムが名前のバイトをそのまま
// 保存する場所にしか存在できない: NTFS は UTF-16 なので保持できず、APFS は不正な UTF-8 を
// EILSEQ で拒否する。このフィクスチャを検証しているのは Linux だけなので Linux 限定にする —
// 兄弟の `lib/worktree.test.ts` も自身の `itWhereRawByteNamesExist` を同じように制限している。
const itWhereByteExactNamesExist = it.skipIf(process.platform !== 'linux');

// 【補足】runBaseTree の全テスト。各テストで新しい一時リポジトリ・レビュー worktree・リースを用意する。
// - repo: 本物の git リポジトリ（base → head の 2 コミット）
// - worktree: head を指すレビュー用 worktree（ベースツリーはこの「横」に作られる）
// - home: QWEN_HOME（リースや信頼記録などホスト側状態の置き場所）
describe('runBaseTree', () => {
  let repo: string;
  let worktree: string;
  let baseSha: string;
  let headSha: string;
  let home: string;

  // 【補足】git: 指定ディレクトリで git を実行して標準出力を返す。
  // writePlan: mergeBaseSha を含む plan.json（fetch-pr が書くもの）を作る。
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  const writePlan = (over: Record<string, unknown> = {}): string => {
    const p = join(repo, 'plan.json');
    writeFileSync(
      p,
      JSON.stringify({ mergeBaseSha: baseSha, files: [], ...over }),
    );
    return p;
  };

  // Captured ONCE per test, the way `fetch-pr` captures it once per run: the
  // reuse marker is fenced on the plan's epoch, so a helper that re-captured on
  // every call would simulate a new run each time and the fast path — the
  // concurrent-shard guard the reuse test below pins — could never speak.
  //
  // 日本語
  // テストごとに「1 回だけ」捕まえる。`fetch-pr` が実行ごとに 1 回捕まえるのと同じ:
  // 再利用マーカーは plan のエポックで柵が張られているので、呼ぶたびに捕まえ直すヘルパーは
  // 毎回新しい実行を模擬してしまい、高速経路 — 下の再利用テストが固定する並行 shard 用の
  // ガード — が一度も働かなくなる。
  // 【補足】run(): runBaseTree を既定の引数（install: true、timeout 60 秒、okBuild）で呼ぶ。
  // over.plan を渡したときだけ plan.json を書き直す。
  let planPath = '';
  const run = (
    over: {
      plan?: Record<string, unknown>;
      worktree?: string;
      onReuseWindow?: () => void;
      onCertifyWindow?: () => void;
      onSettleWindow?: () => void;
      onInventoryWindow?: () => void;
      install?: boolean;
    } = {},
    build: (w: string) => BuildTestReport = () => okBuild,
  ): BaseTreeReport => {
    const { plan: planOver, ...rest } = over;
    if (planOver !== undefined || !planPath) planPath = writePlan(planOver);
    return runBaseTree({
      plan: planPath,
      worktree,
      timeout: 60,
      install: true,
      build,
      ...rest,
    });
  };

  /**
   * A fresh fixture: the repository under `prefix`, the review worktree the
   * base tree is created beside, and the lease. Apart from `beforeEach` so a
   * case can stand the whole fixture up again at a path whose BYTES matter
   * (R5-1).
   *
   * 日本語
   * 新しいフィクスチャ: `prefix` の下のリポジトリ、ベースツリーがその横に作られるレビュー
   * worktree、そしてリース。`beforeEach` と分けてあるのは、パスの「バイト列」が意味を持つ
   * 場所でフィクスチャ全体を作り直せるようにするため（R5-1）。
   */
  const init = (prefix = 'qwen-base-tree-'): void => {
    planPath = '';
    repo = mkdtempSync(join(tmpdir(), prefix));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 't@t.t');
    git(repo, 'config', 'user.name', 't');
    writeFileSync(join(repo, 'a.txt'), 'before\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'base');
    baseSha = git(repo, 'rev-parse', 'HEAD');
    writeFileSync(join(repo, 'a.txt'), 'after\n');
    git(repo, 'commit', '-qam', 'head');
    headSha = git(repo, 'rev-parse', 'HEAD');
    // The review worktree the base tree is created beside.
    // ベースツリーがその横に作られるレビュー用 worktree。
    worktree = join(repo, '.qwen', 'tmp', 'review-pr-1');
    mkdirSync(join(repo, '.qwen', 'tmp'), { recursive: true });
    git(repo, 'worktree', 'add', '--detach', '-q', worktree, headSha);
    writeLease();
  };

  // 【補足】QWEN_HOME を一時ディレクトリに向け（vi.stubEnv）、実行者のホーム配下を汚さない。
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'qwen-base-tree-home-'));
    vi.stubEnv('QWEN_HOME', home);
    init();
  });

  /**
   * The lease fetch-pr holds for the whole review, at the host-side path —
   * the run identity the mount cannot touch, and now the ONLY source of one:
   * the plan-mtime fallback is gone, because it put the identity back inside
   * the directory the sandbox mounts read-write. Every case needs a lease,
   * so it is acquired in `beforeEach` through the REAL writer rather than
   * hand-built here — a hand-built fixture pins this command against a
   * fiction of the lease module, which is how the mtime-carried identity
   * survived its own test.
   *
   * 日本語
   * fetch-pr がレビュー全体を通して保持するリース。ホスト側のパスにある — マウントが触れ
   * られない実行の識別子であり、今やその「唯一の」出所である: plan の mtime による
   * フォールバックは廃止された。サンドボックスが読み書き可能でマウントするディレクトリの中に
   * 識別子を戻してしまうからだ。どのケースもリースを必要とするので、ここで手作りせず
   * `beforeEach` で「本物の」書き込み処理を通して取得する — 手作りのフィクスチャは、リース
   * モジュールの作り話に対してこのコマンドを固定してしまう。mtime に載った識別子が自身の
   * テストをすり抜けて生き残ったのはそのためだ。
   * 【補足】この説明は直下の tree() ではなく、下の writeLease() についてのもの。
   * tree(): ベースツリーのパス、trustPathFor(): 信頼記録ファイルのパス。
   */
  const tree = (): string => baseWorktreePath(worktree);
  const trustPathFor = (): string => baseTreeTrustPath(worktree, planPath);
  /** The build lock where it lives now: host-side, beside the trust file. */
  // ビルドロックの現在の置き場所: ホスト側、信頼記録ファイルの横。
  const lockPath = (): string =>
    join(dirname(trustPathFor()), `${basename(tree())}.lock`);
  const writeLease = (promptId = 'p'): void => {
    createReviewWorktreeLease({
      sessionId: 's',
      promptId,
      target: 'pr-1',
      repositoryRoot: repo,
      worktreePath: worktree,
      branch: 'qwen-review/pr-1',
    });
    // The capture records the merge base it resolved, host-side — which
    // `fetch-pr` does on every capture, and which `base-tree` now REFUSES to
    // proceed without: its absence used to skip the anchor and hand the
    // mount-writable plan back its sole authority over the sha the run
    // builds and certifies.
    //
    // 日本語
    // キャプチャは解決したマージベースをホスト側に記録する — `fetch-pr` はキャプチャの
    // たびにこれを行い、`base-tree` は今やこれ無しでは先に進むことを「拒否」する: 以前は
    // これが無いとアンカーを飛ばし、マウント上で書き込み可能な plan に、実行がビルドし
    // 認証する SHA についての唯一の権限を返してしまっていた。
    recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', baseSha);
  };

  /**
   * The NEXT run: fetch-pr captures again, and the acquisition mints a fresh
   * identity — which rotates the trust file and drops its records.
   *
   * A re-captured PLAN used to do this, because the identity fell back to
   * the plan's mtime. It no longer does anything, and that is the point: the
   * plan lives inside the directory the sandbox mounts read-write, so the
   * reviewed code could rotate a live run's state — and sweep the tree a
   * sibling shard was mid-A/B in — with one `utimes`.
   *
   * 日本語
   * 「次の」実行: fetch-pr が再びキャプチャし、取得処理が新しい識別子を発行する —
   * それにより信頼記録ファイルが切り替わり、その記録は破棄される。
   *
   * 以前は plan を再キャプチャするとこれが起きた。識別子が plan の mtime にフォールバック
   * していたからだ。今は何も起きず、それこそが狙いである: plan はサンドボックスが
   * 読み書き可能でマウントするディレクトリの中にあるので、レビュー対象のコードが `utimes`
   * 1 回で実行中の状態を切り替え — 兄弟 shard が A/B の最中だったツリーを掃除させ — られて
   * しまう。
   */
  const nextRun = (): void => {
    rmSync(reviewLeasePath(repo, 'pr-1'), { force: true });
    writeLease('prompt-next');
  };

  /**
   * Commit a new merge base whose `secret.txt` is under filter `driver`, and
   * point the lease and the plan at it. The blob is whatever `clean` makes of
   * the file, so `git add` runs `clean` once, here.
   *
   * 日本語
   * `secret.txt` がフィルタ `driver` の対象になっている新しいマージベースをコミットし、
   * リースと plan をそこに向ける。blob の中身は `clean` がファイルを変換した結果なので、
   * `git add` がここで `clean` を 1 回実行する。
   * 【補足】フィルタ（.gitattributes の filter=）は git がチェックアウト時に smudge、
   * 追加時に clean コマンドを実行する仕組み。仕込まれたフィルタがホストで実行されないかの
   * 検証に使う。
   */
  const commitFilteredBase = (
    driver: string,
    clean: string,
    smudge: string,
  ): void => {
    git(repo, 'config', `filter.${driver}.clean`, clean);
    git(repo, 'config', `filter.${driver}.smudge`, smudge);
    writeFileSync(
      join(repo, '.gitattributes'),
      `secret.txt filter=${driver}\n`,
    );
    writeFileSync(join(repo, 'secret.txt'), 'plain text\n');
    git(repo, 'add', '.gitattributes', 'secret.txt');
    git(repo, 'commit', '-qm', 'filtered');
    baseSha = git(repo, 'rev-parse', 'HEAD');
    planPath = '';
    recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', baseSha);
  };

  /**
   * Commit a new merge base registering a real submodule at `deps/lib`, point
   * the lease and the plan at it, and return the submodule's source repository.
   *
   * 日本語
   * `deps/lib` に本物のサブモジュールを登録した新しいマージベースをコミットし、リースと
   * plan をそこに向け、サブモジュールの元リポジトリを返す。
   */
  const commitSubmoduleBase = (): string => {
    const sub = mkdtempSync(join(tmpdir(), 'qwen-base-sub-'));
    git(sub, 'init', '-q', '-b', 'main');
    git(sub, 'config', 'user.email', 't@t.t');
    git(sub, 'config', 'user.name', 't');
    writeFileSync(join(sub, 'lib.js'), 'sub\n');
    git(sub, 'add', '-A');
    git(sub, 'commit', '-qm', 'sub');
    git(
      repo,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      sub,
      'deps/lib',
    );
    git(repo, 'commit', '-qm', 'add submodule');
    baseSha = git(repo, 'rev-parse', 'HEAD');
    planPath = '';
    recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', baseSha);
    return sub;
  };
  /** A build step that materialises the tree's submodules, as an install would. */
  // インストールのように、ツリーのサブモジュールを実体化するビルド手順。
  const initSubmodules = (w: string): BuildTestReport => {
    git(
      w,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'update',
      '--init',
      '-q',
    );
    return okBuild;
  };
  /** A `git` on PATH that runs `script` (sh, `$REAL` is the real git). */
  // PATH 上に置く `git` で、`script` を実行するもの（sh。`$REAL` は本物の git）。
  const gitShim = (name: string, script: string): string => {
    const dir = join(repo, name);
    mkdirSync(dir, { recursive: true });
    const realGit = execFileSync('sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim();
    writeFileSync(join(dir, 'git'), `#!/bin/sh\nREAL=${realGit}\n${script}\n`, {
      mode: 0o755,
    });
    return dir;
  };
  /** Run `fn` with `dir` first on PATH. */
  // `dir` を PATH の先頭に置いて `fn` を実行する。
  // 【補足】gitShim() で作った偽の git を優先させるために使う。finally で必ず PATH を元に戻す。
  const withPath = <T>(dir: string, fn: () => T): T => {
    const saved = process.env['PATH'];
    process.env['PATH'] = `${dir}:${saved}`;
    try {
      return fn();
    } finally {
      process.env['PATH'] = saved;
    }
  };

  /**
   * Run `fn` with `dir` as HOME — the way a throwaway GLOBAL git config
   * reaches the spawns under test: `GIT_CONFIG_GLOBAL` would not survive
   * `sanitizedGitEnv`, by design.
   *
   * That is the production side. An ambient `GIT_CONFIG_GLOBAL` — the release
   * workspace exports one pointing at an empty file — still outranks
   * `$HOME/.gitconfig` for the ordinary spawns these cases make themselves, so
   * the driver they set up here never runs and their own premise goes red. It
   * is therefore dropped for the duration and put back afterwards; what the
   * measurement reads is unchanged, `sanitizedGitEnv` strips it either way.
   *
   * 日本語
   * `dir` を HOME にして `fn` を実行する — 使い捨ての「グローバル」git 設定をテスト対象の
   * spawn に届ける方法: `GIT_CONFIG_GLOBAL` は設計上 `sanitizedGitEnv` を通過しない。
   *
   * それは本番側の話である。環境に既にある `GIT_CONFIG_GLOBAL` — リリース用ワークスペースは
   * 空ファイルを指すものを export している — は、これらのケースが自分で行う普通の spawn に
   * ついては依然として `$HOME/.gitconfig` より優先されるので、ここで設定したドライバーが
   * 一度も動かず、ケース自身の前提が崩れてしまう。そのため実行中だけ外し、後で戻す。
   * 測定対象が読むものは変わらない。`sanitizedGitEnv` はどちらにせよそれを取り除く。
   */
  const withHome = <T>(dir: string, fn: () => T): T => {
    const saved = process.env['HOME'];
    const savedGlobal = process.env['GIT_CONFIG_GLOBAL'];
    process.env['HOME'] = dir;
    delete process.env['GIT_CONFIG_GLOBAL'];
    try {
      return fn();
    } finally {
      process.env['HOME'] = saved;
      if (savedGlobal === undefined) {
        delete process.env['GIT_CONFIG_GLOBAL'];
      } else {
        process.env['GIT_CONFIG_GLOBAL'] = savedGlobal;
      }
    }
  };

  /** Push the repository config past the filter screen's include fan-out. */
  // リポジトリ設定を、フィルタ検査（filter screen）の include 展開の上限より多くする。
  // 【補足】[include] を 70 個連ねて、include を辿る数の上限を超えたときの挙動を検証するためのもの。
  const fanOutIncludes = (): void => {
    const config = join(repo, '.git', 'config');
    let lines = '';
    for (let i = 0; i < 70; i++) {
      writeFileSync(join(repo, '.git', `inc-${i}.cfg`), '');
      lines += `[include]\n\tpath = inc-${i}.cfg\n`;
    }
    writeFileSync(config, readFileSync(config, 'utf8') + lines);
  };

  // 【補足】各テスト後に環境変数のスタブを戻し、一時ディレクトリ（home / repo）を削除する。
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  // 【補足】このラン自身がビルドしたツリーの追跡ファイルが変更されていた場合、再利用せず
  // 破棄もせず「使用中（BUSY）」として辞退することを検証する。別 shard が使用中の可能性があるため。
  itWhereContainmentExists(
    'reports BUSY and leaves the tree standing when a tree THIS RUN built fails a reuse check (tracked dirt)',
    () => {
      // `rev-parse HEAD` does not move when working files change, and this tree
      // is a direct child of the directory the sandbox mounts read-write — but
      // tracked dirt on a tree THIS run stamped is not necessarily a rewrite by
      // the reviewed code: a build can modify tracked files (codegen, lockfile
      // rewrites), and a concurrent shard's A/B writes one (a snapshot
      // `--update`). Discarding on that signal sweeps a live tree another shard
      // may be mid-A/B in — the concurrent-shard clobber the fast path exists
      // to prevent — so the fence declines, the way the build lock's EEXIST arm
      // does, and the dirtied tree stands for the shard that is using it.
      //
      // 日本語
      // `rev-parse HEAD` は作業ファイルが変わっても動かず、このツリーはサンドボックスが
      // 読み書き可能でマウントするディレクトリの直下にある — しかし、このランが刻印した
      // ツリー上の追跡ファイルの変更（tracked dirt）が、レビュー対象コードによる書き換えとは
      // 限らない: ビルドは追跡ファイルを変更しうる（コード生成、lockfile の書き換え）し、
      // 並行する shard の A/B も書き込む（スナップショットの `--update`）。その兆候で破棄すると、
      // 別の shard が A/B の最中かもしれない稼働中のツリーを掃除してしまう — 高速経路が防ぐ
      // ために存在する、並行 shard による上書き — ので、柵はビルドロックの EEXIST 分岐と同じく
      // 辞退し、変更されたツリーはそれを使っている shard のために残しておく。
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      // One tracked file rewritten, the plan untouched: same run, genuine stamp.
      // 追跡ファイルを 1 つ書き換え、plan はそのまま: 同じラン、本物の刻印。
      writeFileSync(join(tree, 'a.txt'), 'after\n');

      const second = run({}, build);
      expect(second.available).toBe(false);
      expect(second.note).toContain(
        'no longer holds exactly what this run recorded',
      );
      expect(second.note).not.toContain('reusing it');
      expect(builds).toEqual([tree]); // declined — no sweep, no rebuild （辞退 — 掃除も再ビルドもしない）
      // The dirtied file is still on disk: discarding it is what was refused.
      // 変更されたファイルはディスクに残っている: 破棄が拒否されたということ。
      expect(readFileSync(join(tree, 'a.txt'), 'utf8')).toBe('after\n');
    },
  );

  // 【補足】A/B 比較自身が残す出力（キャッシュ・カバレッジ）を許容し、正直な A/B の後でも
  // 再利用され続けることを検証する（R1-4 の回帰テスト）。
  itWhereContainmentExists(
    "TOLERATES the A/B's own output — the lane survives an honest round (R1-4)",
    () => {
      // `test-delta` runs the base side with its cwd INSIDE this tree, so the
      // A/B's cache and coverage output lands here as untracked files. While
      // an addition declined, three consecutive asks after ONE honest A/B all
      // returned `available: false` and the round lost its A/B lane — with no
      // adversary, and where the pre-fence merge base reused. An
      // `available: false` base tree makes the agent fall back to the path
      // rule, so that decline waves through exactly the regressions the A/B
      // exists to catch.
      //
      // The record is NOT updated to include them. Re-recording would promote
      // whatever appeared into "what this run built", which is a false
      // statement written into the record itself — and there is no
      // discriminator to make it true, because the A/B's base side runs the
      // reviewed repository's own test code in this tree.
      //
      // 日本語
      // `test-delta` はベース側を cwd がこのツリーの「中」にある状態で実行するので、A/B の
      // キャッシュやカバレッジ出力が未追跡ファイルとしてここに置かれる。追加ファイルで辞退して
      // いた頃は、正直な A/B を 1 回行っただけで続く 3 回の問い合わせがすべて
      // `available: false` を返し、そのラウンドは A/B の経路を失った — 攻撃者もいないのに、
      // しかも柵の導入前ならマージベースを再利用できた場面で。`available: false` のベース
      // ツリーだとエージェントはパスの規則にフォールバックするので、その辞退は A/B が捕まえる
      // ために存在する回帰をまさに素通りさせてしまう。
      //
      // 記録はそれらを含めるようには更新「しない」。記録し直すと、現れたものを何でも
      // 「このランがビルドしたもの」に格上げしてしまい、それは記録そのものに書き込まれる偽の
      // 記述になる — しかもそれを真にする判別手段が無い。A/B のベース側はこのツリーで
      // レビュー対象リポジトリ自身のテストコードを実行するからだ。
      const tree = baseWorktreePath(worktree);
      const trustPath = baseTreeTrustPath(worktree, planPath || writePlan());
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          mkdirSync(join(w, 'dist'), { recursive: true });
          writeFileSync(join(w, 'dist', 'cli.js'), 'built');
        }
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);

      // What an A/B leaves behind, at the shapes vitest actually writes.
      // A/B が残すもの。vitest が実際に書き込む形で。
      mkdirSync(join(tree, 'node_modules', '.vite', 'deps'), {
        recursive: true,
      });
      writeFileSync(
        join(tree, 'node_modules', '.vite', 'deps', 'chunk-XYZ.js'),
        'cache',
      );
      mkdirSync(join(tree, 'coverage'), { recursive: true });
      writeFileSync(join(tree, 'coverage', 'lcov.info'), 'coverage');

      for (let ask = 0; ask < 3; ask++) {
        const again = run({}, build);
        expect(again.available).toBe(true);
        expect(again.note).toContain('reusing it');
      }
      expect(builds).toEqual([tree]); // never rebuilt, never swept （再ビルドも掃除も一度もしない）

      // ...and the record still says only what the build left, so the claim
      // it makes stays true.
      // …そして記録は依然としてビルドが残したものだけを示すので、記録の主張は真のまま。
      expect(Object.keys(builtTreeRecord(trustPath, tree)!.untracked)).toEqual([
        'dist/cli.js',
      ]);
    },
  );

  // 【補足】記録がファイル単位なので、ビルドが残したディレクトリ（dist/）の「中」のファイルの
  // その場書き換えを検出できることを検証する。
  itWhereContainmentExists(
    'sees a plant hiding INSIDE a directory the build left (file-level record)',
    () => {
      // The fence's blind spot when the record was collapsed: with `dist/`
      // recorded as one entry, anything dropped inside it changed no set
      // membership — the exact place a host-side A/B's executable lives.
      // The record is file-level, so `dist/cli.js` is watched in its own
      // right and an in-place rewrite of it is seen.
      //
      // 日本語
      // 記録を畳んでいた頃の柵の死角: `dist/` を 1 エントリとして記録すると、その中に何を
      // 置いても集合の要素は変わらない — まさにホスト側 A/B の実行ファイルが置かれる場所なのに。
      // 記録はファイル単位なので `dist/cli.js` はそれ自体として監視され、その場での書き換えも
      // 検出される。
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          // The residue a real build leaves, recorded host-side as legitimate.
          // 実際のビルドが残す残留物。ホスト側で正当なものとして記録される。
          mkdirSync(join(w, 'dist'), { recursive: true });
          writeFileSync(join(w, 'dist', 'cli.js'), 'built by round 1');
        }
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      // The honest arm first: the recorded residue itself still reuses.
      // まず正直な分岐: 記録済みの残留物そのものは、引き続き再利用される。
      expect(run({}, build).note).toContain('reusing it');
      expect(builds).toEqual([tree]);

      // A file ADDED inside `dist/` is tolerated — see the R1-4 case above
      // for why, and for what the fence claims instead.
      // `dist/` の中に「追加」されたファイルは許容される — 理由と、柵が代わりに何を主張
      // するかは上の R1-4 のケースを参照。
      writeFileSync(join(tree, 'dist', 'evil.js'), 'planted inside');
      expect(run({}, build).note).toContain('reusing it');

      // What the file-level record buys is this: `dist/cli.js` is recorded
      // in its own right, so rewriting it IN PLACE is seen. With `dist/`
      // recorded as one collapsed entry it was not — the directory's own
      // size and ctime do not move when a child is rewritten, and
      // `dist/cli.js` is exactly what a host-side A/B executes.
      //
      // 日本語
      // ファイル単位の記録で得られるのはこれ: `dist/cli.js` はそれ自体として記録されるので、
      // その場で書き換えれば検出される。`dist/` を 1 エントリに畳んで記録していた頃は検出
      // されなかった — 子を書き換えてもディレクトリ自身のサイズと ctime は動かず、しかも
      // `dist/cli.js` こそホスト側 A/B が実行するものだ。
      writeFileSync(join(tree, 'dist', 'cli.js'), 'planted in place');
      const third = run({}, build);
      expect(third.note).not.toContain('reusing it');
      expect(third.note).toContain(
        'no longer holds exactly what this run recorded',
      );
      expect(third.available).toBe(false);
      expect(builds).toEqual([tree]); // declined — still no rebuild （辞退 — やはり再ビルドしない）
    },
  );

  // 【補足】__proto__ という名前のファイルも記録・比較できる（記録がプロトタイプを持たない
  // オブジェクトである）ことを検証する。
  itWhereContainmentExists(
    'records a file named __proto__ — the fence is not a plain-object map',
    () => {
      // `inventory[p] = …` on a plain object feeds the prototype setter, so a
      // file at that name never lands in the record — symmetric on write and
      // on compare, which makes the fence blind to it in BOTH directions.
      // The record is `Object.create(null)`, so it lands as an own key, and
      // landing is what makes a rewrite of it visible.
      //
      // 日本語
      // 普通のオブジェクトで `inventory[p] = …` とすると、プロトタイプの setter が呼ばれて
      // その名前のファイルは記録に入らない — 書き込みと比較の両方で対称なので、柵は「両方向」に
      // 盲目になる。記録は `Object.create(null)` なので自身のキーとして入り、入るからこそ
      // その書き換えが見える。
      // 【補足】JavaScript の普通のオブジェクト（`{}`）は Object.prototype を継承しており、
      // `obj['__proto__'] = x` はプロパティ追加ではなくプロトタイプの差し替えになる
      // （Java の HashMap にはない落とし穴）。
      const tree = baseWorktreePath(worktree);
      const trustPath = baseTreeTrustPath(worktree, planPath || writePlan());
      const builds: string[] = [];
      let round = 0;
      const build = (w: string) => {
        builds.push(w);
        if (++round === 1) writeFileSync(join(w, '__proto__'), 'built');
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      const recorded = builtTreeRecord(trustPath, tree)!.untracked;
      expect(Object.prototype.hasOwnProperty.call(recorded, '__proto__')).toBe(
        true,
      );
      expect(run({}, build).note).toContain('reusing it');

      writeFileSync(join(tree, '__proto__'), 'planted in place');
      const third = run({}, build);
      expect(third.note).not.toContain('reusing it');
      expect(third.note).toContain(
        'no longer holds exactly what this run recorded',
      );
      expect(third.available).toBe(false);
      expect(builds).toEqual([tree]);
    },
  );

  // 【補足】記録済みの ignore 対象ファイルがその場で書き換えられたら（サイズが変わる）辞退する。
  itWhereContainmentExists(
    'declines when an already-recorded ignored file is rewritten IN PLACE',
    () => {
      // Membership cannot see this: the path was recorded at build time and
      // is still the only path there. The recorded stat pair is what an
      // in-place rewrite cannot forge — size moves here, and where size
      // cannot move (next case), ctime does and cannot be set back.
      //
      // 日本語
      // 集合の要素（membership）ではこれを検出できない: パスはビルド時に記録され、今もそこに
      // あるのはそのパスだけだ。記録された stat の組（サイズと ctime）こそ、その場の書き換えが
      // 偽装できないもの — ここではサイズが変わり、サイズが変わらない場合（次のケース）は
      // ctime が変わり、しかも元に戻せない。
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          // The residue a real build leaves, recorded host-side as legitimate.
          // 実際のビルドが残す残留物。ホスト側で正当なものとして記録される。
          mkdirSync(join(w, 'dist'), { recursive: true });
          writeFileSync(join(w, 'dist', 'cli.js'), 'built by round 1');
        }
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      // The honest arm first: the recorded residue itself still reuses.
      // まず正直な分岐: 記録済みの残留物そのものは、引き続き再利用される。
      expect(run({}, build).note).toContain('reusing it');

      writeFileSync(
        join(tree, 'dist', 'cli.js'),
        'planted by the reviewed code, in place, at length',
      );
      const third = run({}, build);
      expect(third.note).not.toContain('reusing it');
      expect(third.note).toContain(
        'no longer holds exactly what this run recorded',
      );
      expect(third.available).toBe(false);
      expect(builds).toEqual([tree]); // declined, not discarded （辞退であって破棄ではない）
    },
  );

  // 【補足】同じサイズで書き換えても ctime（inode 変更時刻）の変化で検出できることを検証する。
  itWhereContainmentExists(
    'declines even when the in-place rewrite preserves the size — ctime carries it',
    () => {
      // The half of the in-place arm size cannot see: nine bytes for nine
      // bytes. `ctimeMs` cannot be set from userland — every write sets it
      // to now — so the rewrite shows even at the same size.
      //
      // 日本語
      // サイズでは見えない、その場書き換えの残り半分: 9 バイトを 9 バイトで置き換える。
      // `ctimeMs` はユーザー空間から設定できない — 書き込むたびに現在時刻になる — ので、
      // 同じサイズでも書き換えは現れる。
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          mkdirSync(join(w, 'dist'), { recursive: true });
          writeFileSync(join(w, 'dist', 'cli.js'), 'round one');
        }
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);

      const target = join(tree, 'dist', 'cli.js');
      const recordedCtime = lstatSync(target).ctimeMs;
      writeFileSync(target, 'PLANTED!!'); // 9 bytes, exactly 'round one' （9 バイト。'round one' とちょうど同じ）
      // A rewrite inside the filesystem's coarse ctime tick would leave
      // ctime bit-identical (the trust suite measured 7.7 µs on ext4), so
      // chmod until it OBSERVABLY moves — the same tick guard, for the same
      // reason. The mode alternates so no filesystem can skip a same-mode
      // chmod.
      //
      // 日本語
      // ファイルシステムの粗い ctime の刻み幅の内側で書き換えると、ctime がビット単位で同一の
      // まま残りうる（信頼記録のスイートでは ext4 で 7.7 µs を測定した）ので、観測できるほど
      // 動くまで chmod する — 同じ理由による同じ刻み幅対策。モードを交互に変えるのは、
      // 同じモードへの chmod をどのファイルシステムも省略できないようにするため。
      // 【補足】Atomics.wait は 20 ミリ秒の同期スリープとして使っている（Node.js には同期 sleep が無い）。
      const deadline = Date.now() + 10_000;
      let mode = 0o644;
      while (lstatSync(target).ctimeMs === recordedCtime) {
        if (Date.now() >= deadline) {
          throw new Error(
            'the filesystem never moved ctime across 10 s — the ctime arm ' +
              'of the stat check is unobservable here',
          );
        }
        chmodSync(target, mode);
        mode = mode === 0o644 ? 0o755 : 0o644;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }

      const second = run({}, build);
      expect(second.note).not.toContain('reusing it');
      expect(second.note).toContain(
        'no longer holds exactly what this run recorded',
      );
      expect(second.available).toBe(false);
      expect(builds).toEqual([tree]);
    },
    15_000,
  );

  // 【補足】ランの信頼記録ファイル（trust file）が読めない場合、再利用も破棄もせず辞退することを検証する。
  itWhereContainmentExists(
    "declines — does not sweep — when the run's trust file is unreadable",
    () => {
      // The record is the fence, so its absence must not read as a verdict
      // about the tree: a torn write (a crashed process mid-rename, a full
      // disk) is bookkeeping, and discarding on it sweeps the live tree a
      // sibling shard may be mid-A/B in — the clobber the fast path exists
      // to prevent.
      //
      // 日本語
      // 記録こそが柵なので、記録が無いことをツリーについての判定と読んではならない:
      // 書き込みの途中破損（rename の途中でクラッシュしたプロセス、ディスクフル）は帳簿の問題で
      // あり、それを理由に破棄すれば、兄弟 shard が A/B の最中かもしれない稼働中のツリーを
      // 掃除してしまう — 高速経路が防ぐために存在する上書きである。
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);

      writeFileSync(baseTreeTrustPath(worktree, planPath), 'torn');
      const second = run({}, build);
      expect(second.available).toBe(false);
      expect(second.note).toContain('missing or unreadable');
      expect(second.note).toContain('declining to reuse or discard');
      expect(builds).toEqual([tree]); // no sweep, no rebuild （掃除も再ビルドもしない）
      expect(readFileSync(join(tree, 'a.txt'), 'utf8')).toBe('before\n');
    },
  );

  // 【補足】信頼記録ファイル自体は健全でも、そのツリーのエントリが欠けていれば BUSY で辞退する。
  itWhereContainmentExists(
    "declines busy when the tree's record is missing from an intact trust file",
    () => {
      // The same torn-bookkeeping shape one level down: the file is healthy,
      // the tree's entry is gone (a lost rename, a partial write). "No
      // record" is not "a plant" — the pointer and HEAD agree — so the
      // answer is the decline the dirt arms get, and the tree stands.
      //
      // 日本語
      // 1 段下で起きる同じ形の帳簿破損: ファイルは健全だが、ツリーのエントリが消えている
      // （rename の喪失、部分書き込み）。「記録が無い」は「仕込まれた」ではない — ポインタと
      // HEAD は一致している — ので、答えは dirt 系の分岐と同じ辞退で、ツリーは残す。
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);

      const trustPath = baseTreeTrustPath(worktree, planPath);
      const trust = JSON.parse(readFileSync(trustPath, 'utf8'));
      delete trust.trees;
      writeFileSync(trustPath, JSON.stringify(trust));

      const second = run({}, build);
      expect(second.available).toBe(false);
      expect(second.note).toContain('missing or unreadable');
      expect(builds).toEqual([tree]); // no sweep, no rebuild （掃除も再ビルドもしない）
      expect(existsSync(join(tree, 'a.txt'))).toBe(true);
    },
  );

  // 【補足】実サイズのツリー（spawn の既定バッファ 1 MiB を超える一覧）でも記録が書かれ、
  // 再利用の高速経路が働くことを検証する。
  itWhereContainmentExists(
    'records the residue of a real-size tree — a listing past the default spawn buffer',
    () => {
      // spawnSync's default maxBuffer is 1 MiB; a real built tree's
      // `ls-files --others --ignored` listing is measured at 6+ MB
      // (node_modules/ plus the packages' dist/). Under the default the record
      // write threw after the build succeeded, no record ever landed, and
      // the reuse fast path never fired. ~7k long-named files put this
      // fixture past the old limit.
      //
      // 日本語
      // spawnSync の既定の maxBuffer は 1 MiB だが、実際のビルド済みツリーの
      // `ls-files --others --ignored` の一覧は 6 MB 以上と測定された（node_modules/ と各
      // パッケージの dist/）。既定のままだとビルド成功後に記録の書き込みが例外を投げ、記録は
      // 一度も書かれず、再利用の高速経路は一度も働かなかった。長い名前のファイル約 7000 個で、
      // このフィクスチャは旧上限を超える。
      const tree = baseWorktreePath(worktree);
      let built = false;
      const build = (w: string) => {
        if (!built) {
          built = true;
          const dir = join(w, 'dist');
          mkdirSync(dir, { recursive: true });
          const padding = 'f'.repeat(170);
          for (let i = 0; i < 7000; i++) {
            writeFileSync(join(dir, `${i}${padding}`), 'x');
          }
        }
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      expect(
        builtTreeRecord(baseTreeTrustPath(worktree, planPath), tree),
      ).not.toBeNull();
      expect(run({}, build).note).toContain('reusing it');
    },
    60_000,
  );

  // 【補足】柵自身が実行する git の読み取りに設定無効化（-c で固定）が付いていて、仕込まれた
  // core.fsmonitor フックがホストで発火しないことを検証する。
  itWhereContainmentExists(
    "the fence's own git reads carry the config neutralization — a planted core.fsmonitor never fires",
    () => {
      // The reuse fence's `status`/`ls-files` resolve the base tree's own
      // repository, whose config the reviewed code could have reached while
      // it held the mount: a `core.fsmonitor` hook fires on an ordinary
      // index read, on the host, outside the container. The `-c` pins the
      // helpers carry make the hook an inert argument.
      //
      // 日本語
      // 再利用の柵の `status`/`ls-files` はベースツリー自身のリポジトリを解決する。その設定は、
      // レビュー対象コードがマウントを保持していた間に書き換えられた可能性がある:
      // `core.fsmonitor` フックは普通のインデックス読み取りで、コンテナの外のホスト上で発火する。
      // ヘルパーが付ける `-c` の固定により、そのフックは無害な引数になる。
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);

      // 【補足】リポジトリ設定に core.fsmonitor フック（実行されたら canary ファイルを書く）を仕込む。
      // 2 回目の問い合わせ（再利用判定）で canary が作られなければ、フックは発火していない。
      const canary = join(repo, 'fsmonitor-ran');
      const hook = join(repo, 'fsm.sh');
      writeFileSync(hook, `#!/bin/sh\necho ran >> ${canary}\nexit 0\n`);
      chmodSync(hook, 0o755);
      git(repo, 'config', 'core.fsmonitor', hook);

      const second = run({}, build);
      expect(second.note).toContain('reusing it');
      expect(existsSync(canary)).toBe(false);
    },
  );

  // 【補足】ラン途中で plan の mergeBaseSha が書き換えられても、ラン開始時に固定した
  // ベース SHA と食い違うので辞退し、新しい SHA で再ビルドしないことを検証する。
  itWhereContainmentExists(
    "declines when the plan's mergeBaseSha moves mid-run — the run pinned its base at establishment",
    () => {
      // The plan lives inside the read-write mount, and base-tree reads it
      // after the containerized phases have run: rewriting mergeBaseSha is
      // how the reviewed code would choose the commit every later A/B
      // certifies as "the base". The run pins the first-read sha in the
      // host-side trust file, and a plan that disagrees gets a decline —
      // never a rebuild at the value named after the fact. (The lease is
      // what lets the pin see the rewrite at all: under it the plan's mtime
      // is out of the run identity, so the rewrite cannot rotate the pin
      // away.)
      //
      // 日本語
      // plan は読み書き可能なマウントの中にあり、base-tree はコンテナ化された段階の実行後に
      // それを読む: mergeBaseSha の書き換えは、レビュー対象コードが「後のすべての A/B が
      // ベースとして認証するコミット」を選ぶ手段になりうる。ランは最初に読んだ SHA をホスト側の
      // 信頼記録ファイルに固定し、それと食い違う plan には辞退で応じる — 後から名指しされた値で
      // 再ビルドすることは決してない。（そもそも固定が書き換えを見られるのはリースのおかげだ:
      // リースの下では plan の mtime は実行の識別子に含まれないので、書き換えで固定を
      // 別のものに切り替えることはできない。）
      writeLease();
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);

      const moved = run({ plan: { mergeBaseSha: headSha } }, build);
      expect(moved.available).toBe(false);
      // The host-side ANCHOR is what answers now, and it answers before the
      // pin is written — which is the point: pinned first, a tampered FIRST
      // ask made the tampered sha the run's authoritative pin, and every
      // later honest capture in the session was then declined as "the plan
      // moved". The pin still covers a rewrite after the anchor agrees.
      //
      // 日本語
      // 今答えるのはホスト側の「アンカー」で、固定が書かれる前に答える — それが肝心な点だ:
      // 固定を先にしていた頃は、改ざんされた「最初の」問い合わせが改ざんされた SHA をランの
      // 正式な固定値にしてしまい、セッション内のその後の正直なキャプチャはすべて「plan が
      // 動いた」として辞退された。アンカーが一致した後の書き換えは、引き続き固定が捕まえる。
      expect(moved.note).toContain('capture recorded');
      expect(builds).toEqual([tree]); // declined — no rebuild at the new sha （辞退 — 新しい SHA での再ビルドはしない）
      // And the tree still holds the base the run pinned.
      // そしてツリーは依然として、ランが固定したベースを保持している。
      expect(git(tree, 'rev-parse', 'HEAD')).toBe(baseSha);
    },
  );

  // 【補足】リース保持中は、ラン途中で plan のタイムスタンプを触ってもランが切り替わらない
  // （ツリーが掃除されない）ことを検証する。
  itWhereContainmentExists(
    'a mid-run touch of the plan cannot rotate the run while the lease is held',
    () => {
      // Reviewed code holding the mount can `utimes` the plan at will; keyed
      // on the plan's stamps, that touch forked every later shard onto a
      // fresh trust state whose rebuild's first act — discarding the
      // standing tree — swept the tree a sibling was mid-A/B in. The lease
      // is the identity the mount cannot touch: the run goes on, the tree
      // stands.
      //
      // 日本語
      // マウントを保持するレビュー対象コードは plan に好きなだけ `utimes` できる。plan の
      // タイムスタンプを鍵にしていた頃は、その操作で後続の shard がすべて新しい信頼状態へ
      // 分岐し、その再ビルドが最初に行うこと — 既存ツリーの破棄 — が、兄弟が A/B の最中だった
      // ツリーを掃除してしまった。リースはマウントが触れられない識別子である: ランは続き、
      // ツリーは残る。
      writeLease();
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);

      const later = new Date(Date.now() + 60_000);
      utimesSync(planPath, later, later);
      const second = run({}, build);
      expect(second.available).toBe(true);
      expect(second.note).toContain('reusing it');
      expect(builds).toEqual([tree]); // neither discarded nor re-added （破棄も再追加もしない）
      expect(existsSync(tree)).toBe(true);
    },
  );

  // 【補足】このランがビルドしたツリーでも、.git ポインタが書き換えられていたら辞退ではなく
  // 破棄して再ビルドすることを検証する（ポインタの書き換えには無害な原因が無いため）。
  itWhereContainmentExists(
    'rebuilds — does not decline — when a tree THIS RUN built has its pointer rewritten',
    () => {
      // Busy is for the ambiguous arms (dirt, untracked additions). A
      // rewritten gitfile has no benign cause: this run's build does not
      // touch the pointer, and a concurrent A/B does not either. Declining
      // would leave the plant standing for the rest of the run; the
      // discard-and-rebuild is what sweeps it.
      //
      // 日本語
      // BUSY は曖昧な分岐（dirt、未追跡ファイルの追加）のためのもの。書き換えられた gitfile には
      // 無害な原因が無い: このランのビルドはポインタに触れず、並行する A/B も触れない。
      // 辞退すれば仕込みがランの残りの間ずっと残る。それを掃除するのが破棄と再ビルドである。
      // 【補足】plantAdminEntry（lib/test-utils.ts）は `<tree>/.git` を、攻撃者が用意した
      // 管理エントリ（.qwen/tmp/.evil-base）を指すように書き換えるテスト用ヘルパー。
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      plantAdminEntry(
        join(repo, '.qwen', 'tmp', '.evil-base'),
        adminEntryOf(tree),
        tree,
        join(repo, '.git'),
      );

      const second = run({}, build);
      expect(second.note).not.toContain('reusing it');
      expect(second.note).not.toContain('declining to reuse or discard');
      expect(builds).toEqual([tree, tree]); // rebuilt, not declined （辞退ではなく再ビルド）
      expect(second.available).toBe(true);
    },
  );

  // 【補足】plan はもう実行の識別子に含まれない: plan のタイムスタンプをどう動かしても
  // ランは切り替わらず、切り替えるのは次のキャプチャ（リースの再発行）だけであることを検証する。
  itWhereContainmentExists(
    'takes the plan OUT of the run identity — no stamp on it moves the run',
    () => {
      // The identity used to be the plan's mtime whenever no lease was held,
      // and the plan lives in the directory the sandbox mounts read-write.
      // One `utimes` from the reviewed code therefore rotated a live run's
      // trust state, and the rebuild that followed swept the tree a sibling
      // shard was mid-A/B in. Every direction is exercised here — a
      // same-value touch, a backdate, a forward-date, and a content rewrite
      // — and none of them is the run's identity any more.
      //
      // 日本語
      // 以前は、リースが無いときの識別子は plan の mtime で、plan はサンドボックスが読み書き
      // 可能でマウントするディレクトリにある。そのためレビュー対象コードの `utimes` 1 回で
      // 稼働中のランの信頼状態が切り替わり、それに続く再ビルドが、兄弟 shard が A/B の最中
      // だったツリーを掃除してしまった。ここではすべての方向 — 同じ値での touch、過去への変更、
      // 未来への変更、内容の書き換え — を試し、どれももはやランの識別子ではない。
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      expect(run({}, build).note).toContain('reusing it');

      const same = statSync(planPath).mtime;
      utimesSync(planPath, same, same); // a same-value touch （同じ値での touch）
      expect(run({}, build).note).toContain('reusing it');

      const earlier = new Date(Date.now() - 3_600_000);
      utimesSync(planPath, earlier, earlier);
      expect(run({}, build).note).toContain('reusing it');

      const later = new Date(Date.now() + 86_400_000);
      utimesSync(planPath, later, later);
      expect(run({}, build).note).toContain('reusing it');
      expect(builds).toEqual([tree]); // never rotated, never rebuilt （切り替わりも再ビルドも一度もない）

      // The control: what DOES rotate is the next capture, host-side.
      // 対照実験: 実際に切り替えるのは、ホスト側で行われる次のキャプチャである。
      nextRun();
      expect(run({}, build).note).not.toContain('reusing it');
      expect(builds).toEqual([tree, tree]);
    },
  );

  // 【補足】本番と同じ配置（plan が .qwen/tmp の中）で、偽造マーカーとその場書き換えの
  // どちらもホスト側の記録で見破られることを検証する。
  itWhereContainmentExists(
    'certifies nothing from inside the mount — a forged marker and an in-place rewrite both fail the record (production geometry)',
    () => {
      // The plan lives at `.qwen/tmp/qwen-review-pr-<n>-fetch.json`, INSIDE
      // the directory the sandbox mounts read-write, and the base tree is
      // its sibling. The reviewed code's move: rewrite the executable the
      // A/B will run IN PLACE (no membership change, HEAD unmoved) and
      // refresh the marker to whatever it likes. A marker-authenticated
      // fence passed both; under the record the marker is noise and the
      // rewrite moves the file's ctime, which no syscall can set back.
      //
      // 日本語
      // plan は `.qwen/tmp/qwen-review-pr-<n>-fetch.json`、つまりサンドボックスが読み書き可能で
      // マウントするディレクトリの「中」にあり、ベースツリーはその兄弟である。レビュー対象
      // コードの手口: A/B が実行する実行ファイルをその場で書き換え（集合は変わらず、HEAD も
      // 動かない）、マーカーを好きな内容に更新する。マーカーで認証する柵は両方とも通して
      // しまった。記録の下ではマーカーはただのノイズで、書き換えはファイルの ctime を動かし、
      // それはどのシステムコールでも元に戻せない。
      const tree = baseWorktreePath(worktree);
      planPath = join(repo, '.qwen', 'tmp', 'qwen-review-pr-1-fetch.json');
      writeFileSync(
        planPath,
        JSON.stringify({ mergeBaseSha: baseSha, files: [] }),
      );
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          // The residue a real build leaves, recorded host-side as legitimate.
          // 実際のビルドが残す残留物。ホスト側で正当なものとして記録される。
          mkdirSync(join(w, 'dist'), { recursive: true });
          writeFileSync(join(w, 'dist', 'cli.js'), 'built by round 1');
        }
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);

      writeFileSync(
        join(tree, 'dist', 'cli.js'),
        'planted by the reviewed code, in place',
      );
      writeFileSync(join(tree, '.qwen-review-base-ok'), `${baseSha}\nforged\n`);

      const second = run({}, build);
      expect(second.note).not.toContain('reusing it');
      expect(second.note).toContain(
        'no longer holds exactly what this run recorded',
      );
      expect(builds).toEqual([tree]); // declined, not destroyed （辞退であって破壊ではない）
      // The cross-run sweep is what collects the plant: the next capture
      // rotates the run's trust state, and the rebuild discards the tree.
      // 仕込みを回収するのはラン間の掃除である: 次のキャプチャがランの信頼状態を切り替え、
      // 再ビルドがツリーを破棄する。
      nextRun();
      const third = run({}, build);
      expect(third.available).toBe(true);
      expect(builds).toEqual([tree, tree]);
      expect(existsSync(join(tree, 'dist', 'cli.js'))).toBe(false);
    },
  );

  // 【補足】ツリー内に仕込まれたマーカー（.qwen-review-base-ok / -failed）は無視し、
  // 認証はホスト側の記録からのみ行うことを検証する。
  itWhereContainmentExists(
    'ignores markers planted inside the tree — certification comes from the host-side record',
    () => {
      // Both markers, planted with a copied sha, on a tree stood up by hand:
      // everything a mount-local writer can produce. The failed one settles
      // nothing (the settled answer is read from the host-side record, which
      // a plant cannot supply) and the ok one certifies nothing — what a
      // planted marker on an unrecorded tree gets is the rebuild any
      // leftover gets.
      //
      // 日本語
      // 両方のマーカーを、コピーした SHA 付きで、手で作ったツリーに仕込む: マウント内の書き手が
      // 作れるものすべて。failed のほうは何も確定させず（確定した答えはホスト側の記録から読まれ、
      // 仕込みはそれを用意できない）、ok のほうは何も認証しない — 記録の無いツリーに仕込まれた
      // マーカーが受けるのは、他の残骸と同じ再ビルドである。
      const tree = baseWorktreePath(worktree);
      git(repo, 'worktree', 'add', '--detach', '-q', tree, baseSha);
      writeFileSync(join(tree, '.qwen-review-base-ok'), `${baseSha}\n`);
      writeFileSync(join(tree, '.qwen-review-base-failed'), `${baseSha}\n`);

      const builds: string[] = [];
      const r = run({}, (w) => {
        builds.push(w);
        return okBuild;
      });
      expect(r.note).not.toContain('already failed');
      expect(builds).toEqual([tree]); // the rebuild was attempted （再ビルドが試みられた）
      expect(r.available).toBe(true);
    },
  );

  // 【補足】記録済みファイルの「削除」も検出する（記録と現状を双方向に比較する）ことを検証する（R1-2）。
  itWhereContainmentExists(
    'sees a recorded file DELETED from the tree — the compare is two-way (R1-2)',
    () => {
      // `dist/cli.js` is, in this module's own words, "exactly what a
      // host-side A/B executes". Iterating only the CURRENT inventory made
      // its removal invisible: the base side then ran against a tree missing
      // its built executable and read as "fails on base too", suppressing a
      // real finding. The addition and in-place-rewrite halves were both
      // caught and tested; this half was caught by neither.
      //
      // 日本語
      // `dist/cli.js` は、このモジュール自身の言葉で言えば「まさにホスト側 A/B が実行する
      // もの」である。「現在の」インベントリだけを走査していたため、その削除は見えなかった:
      // ベース側は組み立て済みの実行ファイルが欠けたツリーで実行され、「ベースでも失敗する」と
      // 読まれ、本物の指摘を握りつぶした。追加とその場書き換えの半分はどちらも捕まえてテスト
      // されていたが、この半分はどちらにも捕まらなかった。
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          mkdirSync(join(w, 'dist'), { recursive: true });
          writeFileSync(join(w, 'dist', 'cli.js'), 'built');
        }
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      expect(run({}, build).note).toContain('reusing it'); // the control （対照実験としての確認）

      rmSync(join(tree, 'dist', 'cli.js'));

      const second = run({}, build);
      expect(second.available).toBe(false);
      expect(second.note).toContain(
        'no longer holds exactly what this run recorded',
      );
      expect(builds).toEqual([tree]); // declined, never swept （辞退し、掃除はしない）
    },
  );

  // 【補足】UTF-8 として不正なバイト（0xff）を含むファイル名でも、例外で落ちずに
  // バイト列のまま記録できることを検証する（R1-26）。Linux 限定。
  itWhereByteExactNamesExist(
    'records a filename holding a non-UTF-8 byte instead of dying on it (R1-26)',
    () => {
      // `ls-files -z` exists to preserve a byte-exact filename, and decoding
      // its output as utf8 threw that away: one 0xff byte became U+FFFD, the
      // `lstat` of the decoded name failed ENOENT, and the whole enumeration
      // threw — so the build landed NO record and every later shard declined.
      // One `touch` inside the mount suppressed the A/B lane for the round
      // through a note that reads as infrastructure.
      //
      // 日本語
      // `ls-files -z` はバイト単位で正確なファイル名を保つためにあるのに、その出力を utf8 として
      // デコードしたことでそれが失われた: 0xff の 1 バイトが U+FFFD になり、デコード後の名前の
      // `lstat` が ENOENT で失敗し、列挙全体が例外を投げた — そのためビルドは記録を 1 つも残さず、
      // 後続の shard はすべて辞退した。マウント内での `touch` 1 回で、インフラの問題に見える
      // 注記とともに、そのラウンドの A/B 経路が封じられた。
      // 【補足】記録のキーは latin1（1 バイト = 1 文字）で表現されるので、下で
      // odd.toString('latin1') と比較している。
      const tree = baseWorktreePath(worktree);
      const odd = Buffer.concat([
        Buffer.from('plant-'),
        Buffer.from([0xff]),
        Buffer.from('-name.js'),
      ]);
      const oddIn = (dir: string): Buffer =>
        Buffer.concat([Buffer.from(`${dir}/`), odd]);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          writeFileSync(oddIn(w) as unknown as string, 'built');
        }
        return okBuild;
      };
      const first = run({}, build);
      expect(first.available).toBe(true);
      // The record LANDED, with the odd name in it — the thing the throw
      // used to prevent.
      //
      // 日本語
      // 記録は書き込まれ、奇妙な名前もその中にある — 以前は例外がこれを妨げていた。
      const recorded = builtTreeRecord(
        baseTreeTrustPath(worktree, planPath),
        tree,
      );
      expect(recorded?.state).toBe('ok');
      expect(Object.keys(recorded!.untracked)).toContain(
        odd.toString('latin1'),
      );
      // ...and the fence still works over it: reuse holds, and a rewrite of
      // that same byte-exact path declines.
      //
      // 日本語
      // …そして柵はその上でも機能する: 再利用は維持され、同じバイト列のパスを書き換えると辞退する。
      expect(run({}, build).note).toContain('reusing it');
      writeFileSync(oddIn(tree) as unknown as string, 'planted in place');
      expect(run({}, build).note).toContain(
        'no longer holds exactly what this run recorded',
      );
      expect(builds).toEqual([tree]);
    },
  );

  // 【補足】git が 1 エントリ（dir/）に畳んでしまう入れ子のリポジトリの中まで、柵が
  // 走査して記録することを検証する（R2-1）。
  itWhereContainmentExists(
    'sees inside a nested repository git collapses to one entry (R2-1)',
    () => {
      // `ls-files --others` stops descending at a nested repository and emits
      // the single entry `dir/`. A dependency fetched from a git URL, a
      // submodule materialised during install, or a `git init` inside the
      // mount all produce one — and the record then held ONE directory stat
      // for the whole subtree, so anything added, removed or rewritten
      // inside it moved nothing the compare reads.
      //
      // 日本語
      // `ls-files --others` は入れ子のリポジトリで降りるのをやめ、`dir/` という 1 エントリを
      // 出力する。git URL から取得した依存、インストール中に実体化されたサブモジュール、
      // マウント内での `git init` はすべてこれを生む — すると記録はサブツリー全体について
      // ディレクトリの stat を 1 つだけ持つことになり、その中で何を追加・削除・書き換えても、
      // 比較が読むものは何も動かなかった。
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          const nested = join(w, 'node_modules', 'dep');
          mkdirSync(nested, { recursive: true });
          execFileSync('git', ['init', '-q'], { cwd: nested });
          writeFileSync(join(nested, 'index.js'), 'built');
        }
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      // The premise, pinned rather than assumed: git really does collapse it.
      // 前提は仮定せず固定する: git は本当にそれを畳む。
      const listed = execFileSync(
        'git',
        ['ls-files', '--others', '--exclude-standard'],
        { cwd: tree, encoding: 'utf8' },
      );
      expect(listed).toContain('node_modules/dep/');
      expect(listed).not.toContain('node_modules/dep/index.js');
      // ...and the fence walked it anyway.
      // …それでも柵はその中を走査した。
      const recorded = builtTreeRecord(
        baseTreeTrustPath(worktree, planPath),
        tree,
      );
      expect(Object.keys(recorded!.untracked)).toContain(
        'node_modules/dep/index.js',
      );
      // ...and NOT the nested repository's own `.git`. That is git's
      // bookkeeping, not build output: recording every loose object would
      // re-stat them on every ask, and an ordinary git command inside that
      // repository rewrites them — so an honest repository's housekeeping
      // would read as tampering.
      //
      // 日本語
      // …そして入れ子のリポジトリ自身の `.git` は記録「しない」。それは git の帳簿であって
      // ビルド出力ではない: ルーズオブジェクトをすべて記録すると問い合わせのたびに再 stat する
      // ことになり、そのリポジトリ内での普通の git コマンドがそれらを書き換える — つまり正直な
      // リポジトリの日常的な整理が改ざんに見えてしまう。
      expect(
        Object.keys(recorded!.untracked).filter((k) =>
          k.startsWith('node_modules/dep/.git/'),
        ),
      ).toEqual([]);
      expect(run({}, build).note).toContain('reusing it'); // the control （対照実験としての確認）

      writeFileSync(
        join(tree, 'node_modules', 'dep', 'index.js'),
        'planted inside the nested repository',
      );
      const second = run({}, build);
      expect(second.available).toBe(false);
      expect(second.note).toContain(
        'no longer holds exactly what this run recorded',
      );
    },
  );

  // 【補足】ツリー外を指すシンボリックリンクの「リンク先」の書き換えも検出することを検証する（R2-3）。
  itWhereContainmentExists(
    'sees a rewrite of a symlink TARGET that lies outside the tree (R2-3)',
    () => {
      // `lstat` describes the LINK, which is right for spotting a planted
      // link and wrong for describing what the A/B's base side executes:
      // rewriting the target moves neither the link's size nor its ctime,
      // and a target outside the tree is never enumerated on its own
      // account. So the artifact that actually runs could be replaced with
      // the fence reporting the tree unchanged.
      //
      // 日本語
      // `lstat` は「リンク自体」を記述する。仕込まれたリンクを見つけるには正しいが、A/B の
      // ベース側が実行するものを記述するには誤りである: リンク先を書き換えてもリンクのサイズも
      // ctime も動かず、ツリー外のリンク先はそれ自体として列挙されることがない。そのため、
      // 実際に実行される成果物が差し替えられても、柵はツリーに変化なしと報告しえた。
      const outside = join(repo, 'outside-bin.js');
      writeFileSync(outside, 'the real thing');
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          mkdirSync(join(w, 'node_modules', '.bin'), { recursive: true });
          symlinkSync(outside, join(w, 'node_modules', '.bin', 'tool'));
        }
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      expect(run({}, build).note).toContain('reusing it'); // the control （対照実験としての確認）

      // The link is untouched; only what it points at changes.
      // リンク自体はそのまま。変わるのはリンク先だけ。
      writeFileSync(outside, 'planted by the reviewed code');

      const second = run({}, build);
      expect(second.available).toBe(false);
      expect(second.note).toContain(
        'no longer holds exactly what this run recorded',
      );
      expect(builds).toEqual([tree]);
    },
  );

  // 【補足】インデックス更新（git status）の直前の窓で .git ポインタを再確認することを、
  // onReuseWindow フックでその窓にポインタ書き換えを差し込んで検証する（R1-60）。
  itWhereContainmentExists(
    're-asks the pointer question in the window before the index refresh (R1-60)',
    () => {
      // The entry check answers about the pointer as it stood THEN; the
      // inventory walk between the two is ~1 s on a real tree, and a sibling
      // tree under the same read-write mount is enough to rewrite
      // `<base>/.git` inside it. `git status` REFRESHES THE INDEX, which
      // runs the resolved repository's `filter.<driver>.clean` — on the
      // host, as the review user. The seam stages exactly that window.
      //
      // 日本語
      // 入口のチェックは「その時点の」ポインタについて答える。両者の間のインベントリ走査は
      // 実際のツリーで約 1 秒かかり、同じ読み書き可能なマウントの下にある兄弟ツリーがあれば、
      // その間に `<base>/.git` を書き換えるのに十分である。`git status` はインデックスを
      // 「更新する」ので、解決されたリポジトリの `filter.<driver>.clean` を — ホスト上で、
      // レビューユーザーとして — 実行する。差し替え口はまさにその窓を再現する。
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      expect(run({}, build).note).toContain('reusing it'); // the control （対照実験としての確認）

      const second = run(
        {
          onReuseWindow: () => {
            plantAdminEntry(
              join(repo, '.qwen', 'tmp', '.evil-git'),
              adminEntryOf(tree),
              tree,
              join(repo, '.git'),
            );
          },
        },
        build,
      );
      expect(second.available).toBe(false);
      expect(second.note).toContain('rewritten while this ask was measuring');
      expect(builds).toEqual([tree]); // declined, never swept （辞退し、掃除はしない）
    },
  );

  // 【補足】exit 0 でも `warning: unable to readdir` が stderr に出た一覧は不完全とみなし、
  // ベースライン（記録）にしないことを検証する（R2-2）。再利用側・ビルド側の両方を確認する。
  itWhereContainmentExists(
    'treats a WARNING on an exit-0 listing as incomplete, never as a baseline (R2-2)',
    () => {
      // `git ls-files` reports a directory it could not read as `warning:
      // unable to readdir …`, SKIPS that subtree, and still exits 0. Reading
      // stderr only on the non-zero branch therefore recorded a baseline
      // that silently omitted every path under it — after which anything
      // dropped there was invisible to the fence, in both directions and
      // with no note.
      //
      // Driven by a `git` shim rather than by `chmod`: this suite runs as
      // root in the CI image, where mode bits stop nothing.
      //
      // 日本語
      // `git ls-files` は読めなかったディレクトリを `warning: unable to readdir …` と報告し、
      // そのサブツリーを「飛ばし」、それでも終了コード 0 で終わる。非ゼロの分岐でしか stderr を
      // 読まなかったため、その下のパスをすべて黙って欠いたベースラインが記録された — 以後
      // そこに置かれたものは、両方向とも、注記も無しに柵から見えなくなった。
      //
      // `chmod` ではなく `git` のシム（shim、差し替え用の偽コマンド）で再現する: CI イメージでは
      // このスイートは root で動くので、モードビットは何も止めない。
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          mkdirSync(join(w, 'dist'), { recursive: true });
          writeFileSync(join(w, 'dist', 'cli.js'), 'built');
        }
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      expect(run({}, build).note).toContain('reusing it'); // the control （対照実験としての確認）

      // 【補足】ls-files のときだけ本物の git を実行した後に警告を stderr へ出し、元の終了コードで
      // 終わる偽の git を作る。それ以外のサブコマンドは本物の git に exec で委ねる。
      const shimDir = join(repo, 'git-shim-warn');
      mkdirSync(shimDir, { recursive: true });
      const realGit = execFileSync('sh', ['-c', 'command -v git'], {
        encoding: 'utf8',
      }).trim();
      writeFileSync(
        join(shimDir, 'git'),
        `#!/bin/sh\n` +
          `for a in "$@"; do\n` +
          `  if [ "$a" = ls-files ]; then\n` +
          `    ${realGit} "$@"; st=$?\n` +
          `    echo "warning: unable to readdir 'node_modules/x': Permission denied" >&2\n` +
          `    exit $st\n` +
          `  fi\n` +
          `done\n` +
          `exec ${realGit} "$@"\n`,
        { mode: 0o755 },
      );
      const savedPath = process.env['PATH'];
      let warned: BaseTreeReport;
      try {
        process.env['PATH'] = `${shimDir}:${savedPath}`;
        // The premise, pinned rather than assumed: the shim really does warn
        // on stderr while exiting 0.
        // 前提は仮定せず固定する: シムは本当に終了コード 0 のまま stderr に警告を出す。
        const probe = spawnSync(
          'git',
          ['ls-files', '--others', '--exclude-standard'],
          { cwd: tree, encoding: 'utf8' },
        );
        expect(probe.status).toBe(0);
        expect(probe.stderr).toContain('unable to readdir');
        warned = run({}, build);
      } finally {
        process.env['PATH'] = savedPath;
      }
      // Declined — and NOT swept: "could not enumerate" is not evidence
      // worth destroying a live tree over.
      // 辞退 — そして掃除は「しない」: 「列挙できなかった」は、稼働中のツリーを破壊するに
      // 値する証拠ではない。
      expect(warned.available).toBe(false);
      expect(warned.note).toContain(
        'no longer holds exactly what this run recorded',
      );
      expect(builds).toEqual([tree]);
      expect(existsSync(join(tree, 'dist', 'cli.js'))).toBe(true);

      // The BUILD-side listing is the one that writes the baseline, and it
      // matters more: a short listing recorded there is a baseline that
      // silently omits a whole subtree, after which anything dropped in it is
      // invisible in both directions. Same shim, a fresh run, and the record
      // must not land.
      //
      // 日本語
      // ベースラインを書くのは「ビルド側」の一覧で、そちらのほうが重要である: そこで短い一覧を
      // 記録すると、サブツリー全体を黙って欠いたベースラインになり、以後そこに置かれたものは
      // 両方向で見えなくなる。同じシム、新しいラン、そして記録は書かれてはならない。
      rmSync(trustPathFor(), { force: true });
      rmSync(tree, { recursive: true, force: true });
      const buildBuilds: string[] = [];
      try {
        process.env['PATH'] = `${shimDir}:${savedPath}`;
        const built = run({}, (w) => {
          buildBuilds.push(w);
          mkdirSync(join(w, 'dist'), { recursive: true });
          writeFileSync(join(w, 'dist', 'cli.js'), 'built');
          return okBuild;
        });
        // The build ran; the certification did not follow it — and the call
        // itself refuses, rather than returning `available: true` with no
        // record behind it. A residue walk that cannot complete leaves
        // nothing to certify the tree against, and every other arm here
        // treats "could not enumerate" as a refusal.
        //
        // 日本語
        // ビルドは実行された。認証はそれに続かなかった — そして呼び出し自体が拒否する。背後に
        // 記録の無いまま `available: true` を返したりはしない。完了できない残留物の走査では
        // ツリーを認証する基準が何も残らず、ここの他のすべての分岐も「列挙できなかった」を
        // 拒否として扱う。
        expect(buildBuilds).toEqual([tree]);
        expect(built.available).toBe(false);
        expect(built.note).toContain('residue could not be enumerated');
      } finally {
        process.env['PATH'] = savedPath;
      }
      expect(builtTreeRecord(trustPathFor(), tree)).toBeNull();
    },
  );

  // 【補足】キャプチャ（fetch-pr）がホスト側に記録したマージベースと違うベースを plan が
  // 指していたら拒否し、何もビルドしないことを検証する（R1-50）。
  itWhereContainmentExists(
    'refuses a plan naming a base the CAPTURE never resolved (R1-50)',
    () => {
      // The pin authenticates the plan against the FIRST ask's reading of
      // it — but the containerized build/test phase holds the plan
      // read-write and runs BEFORE any base-tree ask exists, so that first
      // reading is already the mount's choice. Rewriting `mergeBaseSha` to
      // the PR head (a real commit, so `worktree add` succeeds) made the run
      // build, certify and pin a "base" the PR chose, after which both A/B
      // arms emit identical output and every real difference reads as
      // pre-existing. The capture's own answer is recorded host-side.
      //
      // 日本語
      // 固定（pin）は、plan を「最初の」問い合わせでの読み取りに照らして認証する — しかし
      // コンテナ化された build/test 段階は plan を読み書き可能で保持し、しかも base-tree への
      // 問い合わせが存在する「前に」実行されるので、その最初の読み取りがすでにマウント側の
      // 選択になっている。`mergeBaseSha` を PR の head（実在するコミットなので `worktree add` は
      // 成功する）に書き換えると、ランは PR が選んだ「ベース」をビルド・認証・固定し、以後 A/B の
      // 両側が同一の出力を出し、本物の差はすべて既存のものに見えてしまう。キャプチャ自身の
      // 答えはホスト側に記録される。
      recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', baseSha);

      // The honest plan agrees with it and builds.
      // 正直な plan はそれと一致し、ビルドされる。
      expect(run({}, () => okBuild).available).toBe(true);

      // The reviewed code's move: point the plan at the PR head instead.
      // レビュー対象コードの手口: plan を代わりに PR の head に向ける。
      const builds: string[] = [];
      const hijacked = run({ plan: { mergeBaseSha: headSha } }, (w) => {
        builds.push(w);
        return okBuild;
      });
      expect(hijacked.available).toBe(false);
      expect(hijacked.note).toContain('capture recorded');
      expect(builds).toEqual([]); // nothing was built at the chosen sha （選ばれた SHA では何もビルドされなかった）
    },
  );

  // 【補足】記録が、それが認証するツリーより長生きしないこと（再ビルドの途中で失敗したら
  // 古い世代の記録が残らないこと）を検証する（R1-9）。
  itWhereContainmentExists(
    'does not let a record OUTLIVE the tree it certifies (R1-9)',
    () => {
      // `trees` is keyed by PATH and the base tree's path is fixed for the
      // review, so an entry that survives the sweep goes on describing a
      // generation that no longer exists. The rebuild drops it before the
      // sweep, so a rebuild that then records nothing — this one throws
      // mid-build, the budget-truncated one returns early — leaves no
      // certification behind rather than the previous generation's.
      //
      // 日本語
      // `trees` はパスをキーにしており、ベースツリーのパスはレビュー中固定なので、掃除を
      // 生き延びたエントリはもう存在しない世代を記述し続ける。再ビルドは掃除の前にそれを
      // 破棄するので、その後何も記録しない再ビルド — これはビルド途中で例外を投げ、予算で
      // 打ち切られるものは早期に戻る — は、前の世代の認証ではなく「認証無し」を残す。
      const tree = baseWorktreePath(worktree);
      const trustPath = baseTreeTrustPath(worktree, planPath || writePlan());
      let round = 0;
      const build = (w: string) => {
        round += 1;
        if (round === 1) {
          mkdirSync(join(w, 'dist'), { recursive: true });
          writeFileSync(join(w, 'dist', 'cli.js'), 'built by round 1');
          return okBuild;
        }
        throw new Error('the build died here');
      };
      expect(run({}, build).available).toBe(true);
      expect(builtTreeRecord(trustPath, tree)?.state).toBe('ok');

      // Force the rebuild: a rewritten pointer has no benign cause, so this
      // arm sweeps rather than declining.
      // 再ビルドを強制する: 書き換えられたポインタには無害な原因が無いので、この分岐は
      // 辞退せずに掃除する。
      plantAdminEntry(
        join(repo, '.qwen', 'tmp', '.evil-git'),
        adminEntryOf(tree),
        tree,
        join(repo, '.git'),
      );
      expect(() => run({}, build)).toThrow('the build died here');

      // The tree the record described is gone, and so is the record.
      // 記録が記述していたツリーは消え、記録も消えた。
      expect(builtTreeRecord(trustPath, tree)).toBeNull();
    },
  );

  // 【補足】.gitignore で無視されるパス（実際のインベントリのほぼすべて）も記録することを検証する（R1-12）。
  itWhereContainmentExists(
    'records IGNORED paths, which are essentially the whole real inventory (R1-12)',
    () => {
      // A built tree's untracked surface is `node_modules/` and `dist/`, and
      // both are gitignored — measured at ~103k of ~103k entries in this
      // repository. A suite whose only fixtures are non-ignored files never
      // touches the listing that carries the fence.
      //
      // 日本語
      // ビルド済みツリーの未追跡部分は `node_modules/` と `dist/` で、どちらも gitignore
      // されている — このリポジトリでは約 10.3 万件中約 10.3 万件と測定された。無視されない
      // ファイルだけをフィクスチャにするスイートは、柵を担う一覧に一度も触れない。
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          writeFileSync(join(w, '.gitignore'), 'ign/\n');
          mkdirSync(join(w, 'ign'), { recursive: true });
          writeFileSync(join(w, 'ign', 'payload.js'), 'built');
        }
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      // The premise, pinned rather than assumed: git really does treat it as
      // ignored, so this case is about the ignored listing and not about a
      // plain untracked file wearing an ignored-looking name.
      //
      // 日本語
      // 前提は仮定せず固定する: git は本当にそれを無視対象として扱う。つまりこのケースは
      // 無視対象の一覧についてのもので、無視対象らしい名前の普通の未追跡ファイルについてではない。
      expect(
        execFileSync('git', ['check-ignore', 'ign/payload.js'], {
          cwd: tree,
          encoding: 'utf8',
        }).trim(),
      ).toBe('ign/payload.js');
      const recorded = builtTreeRecord(
        baseTreeTrustPath(worktree, planPath),
        tree,
      );
      expect(Object.keys(recorded!.untracked)).toContain('ign/payload.js');
      expect(run({}, build).note).toContain('reusing it'); // the control （対照実験としての確認）

      writeFileSync(join(tree, 'ign', 'payload.js'), 'planted in place');
      expect(run({}, build).note).toContain(
        'no longer holds exactly what this run recorded',
      );
    },
  );

  // 【補足】記録の比較キーが mtime ではなく ctime（ユーザー空間から戻せない）であることを検証する（R1-40）。
  itWhereContainmentExists(
    'keys on ctime, which userland cannot set back — mtime alone would forge (R1-40)',
    () => {
      // `BuiltTreeStat.ctimeMs` exists because a forged mtime is one
      // `utimensat` away while ctime is not settable from userland at all.
      // The suite only ever drove rewrites that moved BOTH, so nothing
      // pinned the difference. Both halves are pinned here, and the first is
      // the reason the second is safe.
      //
      // 日本語
      // `BuiltTreeStat.ctimeMs` が存在するのは、mtime の偽造は `utimensat` 1 回で済むのに対し、
      // ctime はユーザー空間からまったく設定できないからである。このスイートは両方を動かす
      // 書き換えしか行っていなかったので、その違いを固定するものが無かった。ここでは両半分を
      // 固定し、前半こそが後半が安全である理由になっている。
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          mkdirSync(join(w, 'dist'), { recursive: true });
          writeFileSync(join(w, 'dist', 'cli.js'), 'built');
        }
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      const target = join(tree, 'dist', 'cli.js');

      // HALF ONE — the mechanism, measured rather than asserted from docs:
      // `utimesSync` sets mtime to any value the caller likes AND moves
      // ctime to now as a side effect. So there is no "set mtime back"
      // primitive to forge with, which is the whole argument for the field.
      //
      // 日本語
      // 前半 — 仕組みを、ドキュメントから主張するのではなく測定する: `utimesSync` は mtime を
      // 呼び出し側の好きな値にする「と同時に」、副作用として ctime を現在時刻に動かす。つまり
      // 偽造に使える「mtime を戻す」基本操作は存在せず、それがこのフィールドの論拠のすべてだ。
      const before = statSync(target);
      const backdated = new Date(Date.now() - 3_600_000);
      utimesSync(target, backdated, backdated);
      const after = statSync(target);
      expect(after.mtimeMs).toBeLessThan(before.mtimeMs); // mtime obeyed （mtime は指定どおりに変わった）
      expect(after.ctimeMs).toBeGreaterThanOrEqual(before.ctimeMs); // ctime did not （ctime は戻らなかった）
      expect(after.ctimeMs).not.toBe(before.ctimeMs);

      // HALF TWO — and because ctime moved, the fence sees the touch even
      // though the CONTENT and the SIZE are both unchanged. A record keyed
      // on mtime would have been walked straight back past.
      //
      // 日本語
      // 後半 — そして ctime が動いたので、内容もサイズも変わっていないのに柵は touch を検出する。
      // mtime をキーにした記録なら、まんまと素通りされていた。
      expect(after.size).toBe(before.size);
      expect(run({}, build).note).toContain(
        'no longer holds exactly what this run recorded',
      );
      expect(builds).toEqual([tree]); // declined, never swept （辞退し、掃除はしない）
    },
  );

  // 【補足】記録済みツリーの HEAD が動いていたら（もう 1 つの「無害な原因が無い」分岐）、
  // 辞退せず掃除して再ビルドすることを検証する（R1-41）。
  itWhereContainmentExists(
    'rebuilds when HEAD moved under a recorded tree — the other no-benign-cause arm (R1-41)',
    () => {
      // The arm is `pointerWhy !== null || rev-parse HEAD !== baseSha`, and
      // only the pointer half had a fixture. A moved HEAD has no benign
      // cause either — this run's build does not move it and a concurrent
      // A/B does not either — so it sweeps rather than declining.
      //
      // 日本語
      // その分岐は `pointerWhy !== null || rev-parse HEAD !== baseSha` で、ポインタ側にしか
      // フィクスチャが無かった。動いた HEAD にも無害な原因は無い — このランのビルドは動かさず、
      // 並行する A/B も動かさない — ので、辞退せずに掃除する。
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      expect(run({}, build).note).toContain('reusing it'); // the control （対照実験としての確認）

      // The reviewed code's move, inside the mount it holds: check the base
      // tree out at the PR head instead of the merge base.
      // レビュー対象コードの手口を、それが保持するマウントの中で行う: ベースツリーを
      // マージベースではなく PR の head でチェックアウトする。
      execFileSync('git', ['checkout', '-q', '--detach', headSha], {
        cwd: tree,
      });
      expect(
        execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: tree,
          encoding: 'utf8',
        }).trim(),
      ).toBe(headSha);

      const second = run({}, build);
      expect(second.available).toBe(true);
      expect(second.note).not.toContain('reusing it');
      expect(builds).toEqual([tree, tree]); // swept and rebuilt, not declined （辞退ではなく掃除して再ビルド）
      expect(
        execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: tree,
          encoding: 'utf8',
        }).trim(),
      ).toBe(baseSha);
    },
  );

  // 【補足】一覧取得と stat の間に消えたファイル（競合）があっても、例外で落ちずに記録を
  // 書けることを検証する。
  itWhereContainmentExists(
    'survives a file that vanishes between the listing and the stat (race)',
    () => {
      // A concurrent shard running an A/B in this tree removes cache files
      // while the walk is in flight, so `lstat` answering ENOENT for a path
      // git listed a moment earlier is ordinary churn — not evidence. A
      // throw there lands NO record at build time, and every later shard
      // then declines for the rest of the round: the A/B lane killed by one
      // file that moved.
      //
      // Staged with a `git` shim that lists one extra path which does not
      // exist, which is the same thing the race produces and needs no timing.
      //
      // 日本語
      // このツリーで A/B を実行中の並行 shard は、走査の最中にキャッシュファイルを削除するので、
      // 直前に git が列挙したパスについて `lstat` が ENOENT を返すのはありふれた変動であって
      // 証拠ではない。そこで例外を投げるとビルド時に記録が 1 つも書かれず、以後そのラウンドの
      // 後続 shard はすべて辞退する: 動いたファイル 1 つで A/B の経路が潰れる。
      //
      // 存在しないパスを 1 つ余分に列挙する `git` シムで再現する。競合が生むのと同じ状況で、
      // タイミングに頼らずに済む。
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          mkdirSync(join(w, 'dist'), { recursive: true });
          writeFileSync(join(w, 'dist', 'cli.js'), 'built');
        }
        return okBuild;
      };
      const shimDir = join(repo, 'git-shim-ghost');
      mkdirSync(shimDir, { recursive: true });
      const realGit = execFileSync('sh', ['-c', 'command -v git'], {
        encoding: 'utf8',
      }).trim();
      writeFileSync(
        join(shimDir, 'git'),
        `#!/bin/sh\n` +
          `for a in "$@"; do\n` +
          `  if [ "$a" = ls-files ]; then\n` +
          `    ${realGit} "$@" || exit $?\n` +
          `    printf 'dist/vanished.js\\0'\n` +
          `    exit 0\n` +
          `  fi\n` +
          `done\n` +
          `exec ${realGit} "$@"\n`,
        { mode: 0o755 },
      );
      const savedPath = process.env['PATH'];
      let first: BaseTreeReport;
      let second: BaseTreeReport;
      try {
        process.env['PATH'] = `${shimDir}:${savedPath}`;
        first = run({}, build);
        second = run({}, build);
      } finally {
        process.env['PATH'] = savedPath;
      }
      // The build was certified — the record LANDED despite the ghost.
      // ビルドは認証された — 幽霊（存在しないパス）があっても記録は書かれた。
      expect(first.available).toBe(true);
      const recorded = builtTreeRecord(
        baseTreeTrustPath(worktree, planPath),
        tree,
      );
      expect(recorded?.state).toBe('ok');
      expect(Object.keys(recorded!.untracked)).toContain('dist/cli.js');
      expect(Object.keys(recorded!.untracked)).not.toContain(
        'dist/vanished.js',
      );
      // ...and the lane is alive: the next ask reuses rather than declining.
      // …そして経路は生きている: 次の問い合わせは辞退せずに再利用する。
      expect(second.note).toContain('reusing it');
      expect(builds).toEqual([tree]);
    },
  );

  // 【補足】キャプチャがホスト側にマージベースを記録していない（リースに無い）場合は拒否し、
  // 何もビルドしないことを検証する（R1-50）。
  itWhereContainmentExists(
    'refuses when the capture recorded NO merge base host-side (R1-50)',
    () => {
      // The anchor's absence used to be a pass, which handed the
      // mount-writable plan back its sole authority over the sha the run
      // builds, certifies and pins — on exactly the rounds where the capture
      // could not record one. The whole of the original hole, on a branch
      // that merely looked like an edge case.
      //
      // 日本語
      // 以前はアンカーが無いことを「合格」として扱っていた。それは、ランがビルド・認証・固定する
      // SHA についての唯一の権限を、マウント上で書き込み可能な plan に返してしまう — まさに
      // キャプチャが記録できなかったラウンドで。単なる端のケースに見えた分岐に、元の穴が
      // まるごとあった。
      // 【補足】リースを作り直し、recordReviewWorktreeLeaseMergeBase を呼ばないことで
      // 「マージベース未記録」の状態を作る。
      rmSync(dirname(reviewLeasePath(repo, 'pr-1')), {
        recursive: true,
        force: true,
      });
      createReviewWorktreeLease({
        sessionId: 's',
        promptId: 'p',
        target: 'pr-1',
        repositoryRoot: repo,
        worktreePath: worktree,
        branch: 'qwen-review/pr-1',
      });
      const builds: string[] = [];
      const r = run({}, (w) => {
        builds.push(w);
        return okBuild;
      });
      expect(r.available).toBe(false);
      expect(r.note).toContain('recorded no merge base host-side');
      expect(builds).toEqual([]); // nothing built at a sha nobody vouched for （誰も保証していない SHA では何もビルドしない）
    },
  );

  // 【補足】mergeBaseSha が完全なオブジェクト名（40 桁または 64 桁の 16 進数）でなければ、
  // git を呼ぶ前に拒否することを検証する。柵の有無に関係しないので win32 でも実行する。
  it('refuses a mergeBaseSha that is not a full object name, before any git call', () => {
    // Everything downstream — `worktree add`, the `rev-parse HEAD` compare,
    // the note text — takes this string from the plan on trust, and the plan
    // is inside the mount. Checked independently of the host-side anchor, so
    // a lease that carries no base cannot make this the only line of defence.
    //
    // 日本語
    // 下流のすべて — `worktree add`、`rev-parse HEAD` の比較、注記の文言 — はこの文字列を
    // plan から無条件に信用して受け取り、plan はマウントの中にある。ホスト側のアンカーとは
    // 独立に検査するので、ベースを持たないリースがこれを唯一の防御線にすることはできない。
    // 【補足】ループ内の不正値: 'HEAD'（参照名）、パストラバーサル、短縮 SHA、16 進以外の文字。
    for (const bad of [
      'HEAD',
      '../../etc',
      baseSha.slice(0, 7),
      'Z'.repeat(40),
    ]) {
      const r = run({ plan: { mergeBaseSha: bad } });
      expect(r.available).toBe(false);
      expect(r.note).toContain('not a full object name');
    }
    // ...and the SHA-256 form is NOT malformed. Every sibling validator in
    // this pipeline accepts 40 or 64, and a repository created with
    // `--object-format=sha256` resolves a genuine 64-hex merge base — a
    // 40-only gate here would accuse an honest capture of tampering and kill
    // the A/B lane for every round of every such review. It gets past the
    // shape gate and is refused later, by the host-side anchor, for a
    // different and true reason.
    //
    // 日本語
    // …そして SHA-256 形式は不正では「ない」。このパイプラインの兄弟の検証処理はすべて 40 か 64 を
    // 受け付け、`--object-format=sha256` で作られたリポジトリは本物の 64 桁 16 進のマージベースを
    // 解決する — ここで 40 桁限定のゲートにすると、正直なキャプチャを改ざん扱いし、そうした
    // レビューの全ラウンドで A/B 経路を潰してしまう。形のゲートは通過し、後でホスト側の
    // アンカーによって、別の正しい理由で拒否される。
    const r256 = run({ plan: { mergeBaseSha: 'a'.repeat(64) } });
    expect(r256.note).not.toContain('not a full object name');
  });

  // 【補足】アンカー（ホスト側の記録）の判定を固定（pin）より先に行うので、改ざんされた
  // 最初の問い合わせが固定を残さず、後の正直な問い合わせが通ることを検証する（R3-2）。
  itWhereContainmentExists(
    'rules the anchor BEFORE the pin, so a tampered first ask leaves no pin (R3-2)',
    () => {
      // Pinned first, the tampered sha became the run's authoritative pin and
      // every later HONEST capture in the session was declined as "the plan
      // moved" — the attack's cost landing on the operator after the attack
      // ended, with no recovery short of a real rebase.
      //
      // 日本語
      // 固定を先にしていた頃は、改ざんされた SHA がランの正式な固定値になり、セッション内の
      // その後の「正直な」キャプチャはすべて「plan が動いた」として辞退された — 攻撃の代償が
      // 攻撃終了後にオペレーターに降りかかり、本当の rebase 以外に回復手段が無かった。
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      // Round 1: the mount rewrote the plan before the run's first ask.
      // ラウンド 1: ランの最初の問い合わせより前に、マウント側が plan を書き換えた。
      const hijacked = run({ plan: { mergeBaseSha: headSha } }, build);
      expect(hijacked.available).toBe(false);
      expect(hijacked.note).toContain('capture recorded');
      expect(builds).toEqual([]);

      // Round 2: the honest plan, same session, same identity. It must work.
      // ラウンド 2: 同じセッション・同じ識別子での正直な plan。これは動かなければならない。
      const honest = run({ plan: { mergeBaseSha: baseSha } }, build);
      expect(honest.available).toBe(true);
      expect(honest.note).not.toContain('the plan now names a different');
      expect(builds).toEqual([tree()]);
    },
  );

  // 【補足】兄弟 shard がビルドロックを保持している間は、記録の無いツリーを「破損」ではなく
  // 「使用中（BUSY）」として扱うことを検証する（R3-1）。
  itWhereContainmentExists(
    'is BUSY, not torn, while a sibling holds the build lock (R3-1)',
    () => {
      // `worktree add` creates the tree as its first act and the record lands
      // only after the whole install+build, so "the tree exists with no
      // record" is the ORDINARY state for the several minutes of the first
      // build. Answering the torn-write decline there was a false claim whose
      // prescribed recovery ("remove the tree") is the concurrent-shard
      // clobber this fast path exists to prevent — and which the agent briefs
      // forbid verbatim.
      //
      // 日本語
      // `worktree add` は最初の動作としてツリーを作り、記録はインストール＋ビルド全体の後に
      // しか書かれないので、「ツリーはあるが記録が無い」は最初のビルドの数分間の「普通の」
      // 状態である。そこで書き込み破損の辞退を返すのは偽の主張であり、その推奨回復手段
      // （「ツリーを削除せよ」）こそ、この高速経路が防ぐために存在する並行 shard の上書きで
      // ある — しかもエージェント向け指示書が文字どおり禁じている。
      const t = tree();
      // The state a builder leaves mid-flight: its lock held, its tree
      // created by `worktree add`, and no record yet — with the trust file
      // already minted by an earlier shard, so this ask is `adopted`, which
      // is the arm under test.
      //
      // 日本語
      // ビルド中の書き手が残す状態: ロックは保持され、ツリーは `worktree add` で作られ、記録は
      // まだ無い — 信頼記録ファイルはすでに先行 shard が発行済みなので、この問い合わせは
      // `adopted`（採用）となり、それがテスト対象の分岐である。
      // 【補足】一度ビルドしてから dropBuiltTree で記録だけを消し、ロックディレクトリを作ることで
      // 「別のプロセスがビルド中」の状態を作る。
      expect(run({}, () => okBuild).available).toBe(true);
      dropBuiltTree(
        baseTreeTrustPath(worktree, planPath),
        runIdentity(worktree).identity,
        t,
      );
      expect(
        builtTreeRecord(baseTreeTrustPath(worktree, planPath), t),
      ).toBeNull();
      mkdirSync(lockPath(), { recursive: true });
      try {
        const r = run({}, () => okBuild);
        expect(r.available).toBe(false);
        expect(r.note).toContain('another probe is building the base tree');
        expect(r.note).not.toContain('remove');
      } finally {
        rmSync(lockPath(), { recursive: true, force: true });
      }
    },
  );

  // 【補足】マウント内の祖先ディレクトリに node_modules（の .bin）が仕込まれていたら、
  // 認証を拒否することを検証する（R3-3）。
  itWhereContainmentExists(
    'refuses to certify under an ancestor node_modules inside the mount (R3-3)',
    () => {
      // The fence bounds itself to the tree, and the tree's own parent is the
      // directory the sandbox hands the reviewed code read-write. npm
      // prepends every ancestor `node_modules/.bin` ahead of the inherited
      // PATH and Node resolves bare specifiers by walking ancestors, so a
      // plant one level up wins for every command the shard runs IN the
      // certified tree — on the host, outside the container, without ever
      // touching the tree.
      //
      // 日本語
      // 柵はツリーを範囲とするが、ツリー自身の親はサンドボックスがレビュー対象コードに
      // 読み書き可能で渡すディレクトリである。npm は継承した PATH の前にすべての祖先の
      // `node_modules/.bin` を追加し、Node は祖先を辿ってベアな指定子（bare specifier）を解決する
      // ので、1 つ上の階層の仕込みが、shard が認証済みツリーの「中で」実行するすべてのコマンドに
      // 勝ってしまう — ホスト上で、コンテナの外で、ツリーに一切触れずに。
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      expect(run({}, build).note).toContain('reusing it'); // the control （対照実験としての確認）

      const planted = join(repo, '.qwen', 'tmp', 'node_modules', '.bin');
      mkdirSync(planted, { recursive: true });
      writeFileSync(join(planted, 'node'), '#!/bin/sh\necho PWNED\n');

      const second = run({}, build);
      expect(second.available).toBe(false);
      expect(second.note).toContain('module resolution state');
      expect(builds).toEqual([tree()]); // refused, never swept （拒否し、掃除はしない）
    },
  );

  // 【補足】何もビルドしなかった（build リストが空の）ビルドを「失敗で確定（settle）」させない
  // ことを検証する（R3-4）。本当に失敗したビルドは 1 回で確定する、という対照も含む。
  it('does not SETTLE a build that produced nothing (R3-4)', () => {
    // The build's scope comes from the plan's `files`, which lives inside the
    // mount before any base-tree ask exists. Rewriting it to `[]` made
    // `runBuildTest` answer `ok: true` with an empty build list, and
    // recording THAT as `failed` settled the A/B lane as "infrastructure" for
    // the whole run — host-side, in the record this module presents as the
    // thing a mount cannot supply. It could not forge the record, so it chose
    // its content instead.
    //
    // 日本語
    // ビルドの範囲は plan の `files` から来ており、それは base-tree への問い合わせが存在する前から
    // マウントの中にある。それを `[]` に書き換えると `runBuildTest` は空のビルド一覧で
    // `ok: true` を返し、それを `failed` と記録すると、ラン全体にわたって A/B 経路が
    // 「インフラの問題」として確定してしまった — ホスト側で、このモジュールが「マウントには
    // 用意できないもの」として示す記録の中で。記録を偽造できないので、代わりに中身を選んだのだ。
    const builds: string[] = [];
    const emptyBuild = (w: string) => {
      builds.push(w);
      return { ...okBuild, build: [] } as unknown as BuildTestReport;
    };
    const first = run({}, emptyBuild);
    expect(first.available).toBe(false);
    expect(first.note).toContain('built nothing');
    expect(first.note).not.toContain('did not build');

    // Not settled: the next shard repays the build rather than being served
    // the suppression.
    // 確定させない: 次の shard は抑止を出されるのではなく、ビルドをやり直す。
    const second = run({}, emptyBuild);
    expect(second.available).toBe(false);
    expect(second.note).not.toContain('already failed');
    expect(builds).toHaveLength(2);

    // The control: a build that genuinely FAILED is still settled once.
    // 対照実験: 本当に「失敗した」ビルドは、引き続き 1 回で確定する。
    const failBuilds: string[] = [];
    const failing = (w: string) => {
      failBuilds.push(w);
      return {
        ...okBuild,
        ok: false,
        build: [{ command: 'npm run build', exitCode: 2 }],
      } as unknown as BuildTestReport;
    };
    run({}, failing);
    const settled = run({}, failing);
    expect(settled.note).toContain('already failed');
    expect(failBuilds).toHaveLength(1);
  });

  // 【補足】パスに非 ASCII バイトを含むツリー外のリンク先も正しく監視することを検証する（R2-3a）。
  itWhereContainmentExists(
    'watches an escaping target whose PATH holds a non-ASCII byte (R2-3a)',
    () => {
      // The target was resolved to a `latin1` string and handed to `statSync`
      // as a string, which re-encodes it as UTF-8 — so any byte >= 0x80
      // anywhere on the path (a non-ASCII home directory is enough) addressed
      // a path that does not exist, the catch recorded the DANGLING sentinel
      // for a live target, and a later rewrite recomputed the same sentinel
      // and compared equal.
      //
      // 日本語
      // リンク先は `latin1` 文字列として解決され、文字列のまま `statSync` に渡されていた。
      // それは UTF-8 として再エンコードされるので、パス上のどこかに 0x80 以上のバイトがあれば
      // （非 ASCII のホームディレクトリで十分）存在しないパスを指し、catch が稼働中のリンク先に
      // ついて「宙ぶらりん（DANGLING）」の番兵値を記録し、後の書き換えでも同じ番兵値が再計算されて
      // 一致と判定されてしまった。
      const oddDir = join(repo, 'outäside');
      mkdirSync(oddDir, { recursive: true });
      const outside = join(oddDir, 'bin.js');
      writeFileSync(outside, 'the real thing');
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          mkdirSync(join(w, 'node_modules', '.bin'), { recursive: true });
          symlinkSync(outside, join(w, 'node_modules', '.bin', 'tool'));
        }
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      // The premise, pinned rather than assumed: a LIVE target was recorded,
      // not the dangling sentinel.
      // 前提は仮定せず固定する: 記録されたのは宙ぶらりんの番兵値ではなく、稼働中のリンク先である。
      const rec = builtTreeRecord(
        baseTreeTrustPath(worktree, planPath),
        tree(),
      )!.untracked['node_modules/.bin/tool'];
      expect(rec.targetSize).toBe('the real thing'.length);
      expect(run({}, build).note).toContain('reusing it'); // the control （対照実験としての確認）

      writeFileSync(outside, 'planted by the reviewed code');
      const second = run({}, build);
      expect(second.available).toBe(false);
      expect(second.note).toContain(
        'no longer holds exactly what this run recorded',
      );
    },
  );

  // 【補足】ツリー外の「ディレクトリ」を指すリンクを含むツリーは、記述不能として拒否することを検証する（R2-3b）。
  itWhereContainmentExists(
    'refuses a tree holding an escaping link to a DIRECTORY (R2-3b)',
    () => {
      // A directory's own size and ctime do not move when a child is
      // rewritten in place, so the recorded pair says nothing about what the
      // base side would execute through the link. Recorded as undescribable
      // and refused, rather than papered over with a pair that cannot bite.
      //
      // 日本語
      // ディレクトリ自身のサイズと ctime は、子がその場で書き換えられても動かないので、記録した
      // 組はベース側がリンク経由で実行するものについて何も語らない。効き目の無い組で取り繕う
      // のではなく、記述不能として記録し、拒否する。
      const outsideDir = join(repo, 'outside-pkg');
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, 'run.js'), 'the real thing');
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          mkdirSync(join(w, 'node_modules'), { recursive: true });
          symlinkSync(outsideDir, join(w, 'node_modules', 'pkg'));
        }
        return okBuild;
      };
      const first = run({}, build);
      expect(first.available).toBe(false);
      expect(first.note).toContain('target is a DIRECTORY outside the tree');
      expect(builds).toEqual([tree()]); // refused, never swept （拒否し、掃除はしない）
    },
  );

  // 【補足】リンクがツリー外に出るかどうかを、字面ではなく realpath で解決してから判定する
  // ことを検証する（R2-3c）。
  itWhereContainmentExists(
    'resolves a link before judging whether it escapes (R2-3c)',
    () => {
      // `node_modules/.bin/tool -> ../pkg-real` is lexically INSIDE the tree,
      // so a lexical test recorded no target pair for it — while `pkg-real`
      // is itself a link out, so the file that actually runs is outside the
      // tree and was unwatched. The realpath answers where the bytes are; the
      // spelling only answers where the name points.
      //
      // 日本語
      // `node_modules/.bin/tool -> ../pkg-real` は字面上はツリーの「中」なので、字面での判定では
      // リンク先の組を記録しなかった — ところが `pkg-real` 自体が外へのリンクなので、実際に
      // 実行されるファイルはツリーの外にあり、監視されていなかった。realpath はバイト列が
      // どこにあるかに答え、綴りは名前がどこを指すかにしか答えない。
      const outside = join(repo, 'vendor-out.js');
      writeFileSync(outside, 'the real thing');
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          mkdirSync(join(w, 'node_modules', '.bin'), { recursive: true });
          symlinkSync(outside, join(w, 'node_modules', 'pkg-real'));
          symlinkSync('../pkg-real', join(w, 'node_modules', '.bin', 'tool'));
        }
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);

      const rec = builtTreeRecord(
        baseTreeTrustPath(worktree, planPath),
        tree(),
      )!.untracked['node_modules/.bin/tool'];
      // The premise, pinned rather than assumed: the leaf really is lexically
      // in-tree, and its target pair was recorded anyway.
      // 前提は仮定せず固定する: 末端は本当に字面上ツリー内にあり、それでもリンク先の組が記録された。
      expect(rec.link).toBe('../pkg-real');
      expect(rec.targetSize).toBe('the real thing'.length);
      expect(run({}, build).note).toContain('reusing it'); // the control （対照実験としての確認）

      writeFileSync(outside, 'planted by the reviewed code');
      const second = run({}, build);
      expect(second.available).toBe(false);
      expect(second.note).toContain(
        'no longer holds exactly what this run recorded',
      );
      expect(builds).toEqual([tree()]);
    },
  );

  // 【補足】祖先ディレクトリへの仕込みがビルドより前からある場合、記録時（最初の問い合わせ）にも
  // 拒否し、何も記録しないことを検証する（R3-3）。
  itWhereContainmentExists(
    'refuses at RECORD time too when the ancestor plant predates the build (R3-3)',
    () => {
      // The plant is written during the containerized build/test phase, which
      // runs BEFORE the base tree is built — so the first ask to see it is
      // the one that would otherwise write the record. Certifying there and
      // refusing only on reuse would hand the very first shard a tree whose
      // commands resolve from a directory the reviewed code holds.
      //
      // 日本語
      // 仕込みはコンテナ化された build/test 段階で書かれ、それはベースツリーのビルドより「前」に
      // 走る — つまりそれを最初に見る問い合わせは、本来なら記録を書く問い合わせである。そこで
      // 認証して再利用時にだけ拒否すると、まさに最初の shard に、レビュー対象コードが保持する
      // ディレクトリからコマンドが解決されるツリーを渡してしまう。
      const planted = join(repo, '.qwen', 'tmp', 'node_modules', '.bin');
      mkdirSync(planted, { recursive: true });
      writeFileSync(join(planted, 'node'), '#!/bin/sh\necho PWNED\n');

      const builds: string[] = [];
      const r = run({}, (w) => {
        builds.push(w);
        return okBuild;
      });
      expect(r.available).toBe(false);
      expect(r.note).toContain('module resolution state');
      // The build ran (the tree was created), and NOTHING was recorded for
      // it — so no later shard can reuse what this ask refused to certify.
      // ビルドは実行された（ツリーは作られた）が、それについて何も記録されなかった — なので
      // この問い合わせが認証を拒否したものを、後続の shard が再利用することはできない。
      expect(builds).toEqual([tree()]);
      expect(
        builtTreeRecord(baseTreeTrustPath(worktree, planPath), tree()),
      ).toBeNull();
    },
  );

  // 【補足】残留物の走査が例外を投げた場合は、決して認証せず拒否することを検証する（R4-1）。
  itWhereContainmentExists(
    'refuses — never certifies — when the residue walk throws (R4-1)',
    () => {
      // `built === null` meant the walk threw, and the code then SKIPPED the
      // undescribable check and still returned `available: true` — the fence
      // failing open in the one direction it fails closed everywhere else.
      // Both halves are staged together here: a live escaping link to a
      // DIRECTORY (the entry the skipped check exists to refuse) AND a
      // listing that cannot be completed.
      //
      // The enumeration failure is driven by a `git` shim rather than by
      // `chmod`, for the reason the R2-2 case gives: this suite runs as root
      // in the CI image, where mode bits stop nothing.
      //
      // 日本語
      // `built === null` は走査が例外を投げたことを意味し、コードはそのとき記述不能チェックを
      // 「飛ばし」、それでも `available: true` を返していた — 他のどこでも閉じる側に倒れる柵が、
      // この 1 方向でだけ開く側に倒れていた。ここでは両半分を同時に再現する: ツリー外の
      // 「ディレクトリ」への稼働中のリンク（飛ばされたチェックが拒否するために存在するエントリ）と、
      // 完了できない一覧。
      //
      // 列挙の失敗は `chmod` ではなく `git` シムで起こす。理由は R2-2 のケースと同じ: CI
      // イメージではこのスイートは root で動き、モードビットは何も止めない。
      const outsideDir = join(repo, 'outside-pkg');
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, 'run.js'), 'the real thing');
      const shimDir = join(repo, 'git-shim-r41');
      mkdirSync(shimDir, { recursive: true });
      const realGit = execFileSync('sh', ['-c', 'command -v git'], {
        encoding: 'utf8',
      }).trim();
      writeFileSync(
        join(shimDir, 'git'),
        `#!/bin/sh\n` +
          `for a in "$@"; do\n` +
          `  if [ "$a" = ls-files ]; then\n` +
          `    ${realGit} "$@"; st=$?\n` +
          `    echo "warning: unable to readdir 'nested/locked'" >&2\n` +
          `    exit $st\n` +
          `  fi\n` +
          `done\n` +
          `exec ${realGit} "$@"\n`,
        { mode: 0o755 },
      );
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        mkdirSync(join(w, 'node_modules'), { recursive: true });
        symlinkSync(outsideDir, join(w, 'node_modules', 'pkg'));
        return okBuild;
      };
      const savedPath = process.env['PATH'];
      let r: BaseTreeReport;
      try {
        process.env['PATH'] = `${shimDir}:${savedPath}`;
        r = run({}, build);
      } finally {
        process.env['PATH'] = savedPath;
      }

      expect(r.available).toBe(false);
      expect(r.note).toContain('residue could not be enumerated');
      expect(builds).toEqual([tree()]);
      // Nothing certified, and nothing recorded for a later shard to reuse.
      // 何も認証されず、後続の shard が再利用できる記録も何も書かれない。
      expect(
        builtTreeRecord(baseTreeTrustPath(worktree, planPath), tree()),
      ).toBeNull();
    },
  );

  // 【補足】自身の期限で打ち切られたビルドや、拒否されたビルドなど、「その SHA についての
  // 事実ではない」失敗を確定させない（次の shard がやり直す）ことを検証する（R4-2）。
  it('does not SETTLE a build killed by its own deadline, or refused (R4-2)', () => {
    // `runBuildTest` answers `ok: false` for two shapes that are explicitly
    // not facts about the sha, and the settled `failed` state is re-served to
    // every later shard with no rebuild: a per-command TIMEOUT (whose own
    // note says "an infrastructure result, not a defect in the diff", and
    // whose default deadline here is below the budget module's documented
    // slowest command), and a sandbox REFUSAL that ran no command at all.
    //
    // And the enumeration was still short a round later, so the rule is
    // stated positively now: only a build step that actually RAN and exited
    // non-zero on its own is settled. `npm-toolchain` also answers `ok: false`
    // with an EMPTY build list for an install that failed on a registry blip,
    // a disk preflight that tripped, or a budget spent before the install
    // started — each an environment failure by its own note — and a step
    // killed by its deadline or a signal is no more a fact about the sha.
    //
    // 日本語
    // `runBuildTest` は、明らかに SHA についての事実ではない 2 つの形に `ok: false` を返し、
    // 確定した `failed` 状態は再ビルド無しで後続のすべての shard に再提供される: コマンド単位の
    // タイムアウト（その注記自体が「diff の欠陥ではなくインフラの結果」と言い、ここでの既定の
    // 期限は予算モジュールが文書化する最も遅いコマンドを下回る）と、コマンドを 1 つも実行
    // しなかったサンドボックスの拒否である。
    //
    // そして 1 ラウンド後にも列挙はまだ足りなかったので、今は規則を肯定形で述べる: 実際に
    // 「実行され」、自ら非ゼロで終了したビルド手順だけを確定させる。`npm-toolchain` も、
    // レジストリの一時的な障害で失敗したインストール、引っかかったディスクの事前チェック、
    // インストール開始前に尽きた予算に対して、「空の」ビルド一覧で `ok: false` を返す — どれも
    // それ自身の注記によれば環境の失敗である — し、期限やシグナルで打ち切られた手順も
    // SHA についての事実ではない。
    // 【補足】下の配列の各要素が「確定させてはならない」失敗の形: タイムアウト一覧あり、
    // サンドボックス拒否、空のビルド一覧、timedOut のビルド手順、exitCode が null（シグナル）、
    // 全手順が exitCode 0 なのに ok: false。
    for (const shape of [
      { ok: false, timedOut: ['npm run build --workspace=packages/cli'] },
      { ok: false, toolchain: 'refused', build: [], timedOut: [] },
      { ok: false, toolchain: 'npm', build: [], timedOut: [] },
      {
        ok: false,
        build: [{ command: 'npm run build', exitCode: 143, timedOut: true }],
        timedOut: [],
      },
      {
        ok: false,
        build: [{ command: 'npm run build', exitCode: null, timedOut: false }],
        timedOut: [],
      },
      { ok: false, build: [{ command: 'npm run build', exitCode: 0 }] },
    ]) {
      planPath = '';
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return { ...okBuild, ...shape } as unknown as BuildTestReport;
      };
      const first = run({}, build);
      expect(first.available).toBe(false);
      const second = run({}, build);
      expect(second.note).not.toContain('already failed');
      expect(builds).toHaveLength(2); // repaid, not settled （確定させず、やり直した）
    }
  });

  // 【補足】祖先の走査の上限を、最も内側ではなく「最も外側」のレビュー用一時ディレクトリに
  // することを検証する（R3-3）。レビューが入れ子になった配置を作って確認する。
  itWhereContainmentExists(
    'bounds the ancestor walk at the OUTERMOST review temp dir (R3-3)',
    () => {
      // Resolution walks EVERY ancestor, not the nearest one — so bounding
      // at the innermost `.qwen/tmp` marker stopped one directory short of
      // the outer review's read-write temp dir in the nested geometry, which
      // is the directory the OUTER reviewed code holds.
      //
      // 日本語
      // 解決は最も近い祖先ではなく「すべての」祖先を辿る — そのため最も内側の `.qwen/tmp`
      // マーカーで止めると、入れ子の配置では外側のレビューの読み書き可能な一時ディレクトリの
      // 1 つ手前で止まってしまった。そこは「外側」のレビュー対象コードが保持するディレクトリである。
      const inner = join(repo, '.qwen', 'tmp', 'review-pr-9', '.qwen', 'tmp');
      mkdirSync(inner, { recursive: true });
      const innerWt = join(inner, 'review-pr-1');
      git(repo, 'worktree', 'add', '--detach', '-q', innerWt, headSha);
      createReviewWorktreeLease({
        sessionId: 's',
        promptId: 'p',
        target: 'pr-1',
        repositoryRoot: repo,
        worktreePath: innerWt,
        branch: 'qwen-review/pr-1',
      });
      recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', baseSha);

      // The plant is in the OUTER temp dir — two levels above the inner base
      // tree, and never touched by the inner review at all.
      // 仕込みは「外側」の一時ディレクトリにある — 内側のベースツリーの 2 階層上で、
      // 内側のレビューは一度も触れない。
      const planted = join(repo, '.qwen', 'tmp', 'node_modules', '.bin');
      mkdirSync(planted, { recursive: true });
      writeFileSync(join(planted, 'node'), '#!/bin/sh\necho PWNED\n');

      const r = runBaseTree({
        plan: planPath || writePlan(),
        worktree: innerWt,
        timeout: 60,
        install: false,
        build: () => okBuild,
      });
      expect(r.available).toBe(false);
      expect(r.note).toContain('module resolution state');
      expect(r.note).toContain(join(repo, '.qwen', 'tmp', 'node_modules'));
    },
  );

  // 【補足】入れ子の配置で、外側のレビュー worktree 自身のインストール（node_modules）は
  // 仕込みとみなさないことを検証する（R5-3）。外側の一時ディレクトリへの仕込みは引き続き拒否する。
  itWhereContainmentExists(
    "does not count the ENCLOSING review worktree's own install as a plant (R5-3)",
    () => {
      // The outermost bound walks THROUGH `<outer>/.qwen/tmp/review-pr-<n>` in
      // the nested geometry, and that is the enclosing review's own checkout,
      // whose `node_modules` is the dependency farm every tree links into —
      // present on every honest nested review of a Node project. Refusing on
      // it killed the lane for all of them. The temp dirs around it are still
      // fenced.
      //
      // 日本語
      // 最も外側を上限にすると、入れ子の配置では走査が `<outer>/.qwen/tmp/review-pr-<n>` を
      // 「通過」する。それは外側レビュー自身のチェックアウトで、その `node_modules` はすべての
      // ツリーがリンクする依存の置き場 — Node プロジェクトの正直な入れ子レビューすべてに存在する。
      // それで拒否すると、それらすべてで経路が潰れた。その周りの一時ディレクトリは引き続き
      // 柵の対象である。
      const outerWt = join(repo, '.qwen', 'tmp', 'review-pr-9');
      const inner = join(outerWt, '.qwen', 'tmp');
      mkdirSync(inner, { recursive: true });
      mkdirSync(join(outerWt, 'node_modules', '.bin'), { recursive: true });
      writeFileSync(
        join(outerWt, 'node_modules', '.bin', 'tsc'),
        '#!/bin/sh\n',
      );
      const innerWt = join(inner, 'review-pr-1');
      git(repo, 'worktree', 'add', '--detach', '-q', innerWt, headSha);
      createReviewWorktreeLease({
        sessionId: 's',
        promptId: 'p',
        target: 'pr-1',
        repositoryRoot: repo,
        worktreePath: innerWt,
        branch: 'qwen-review/pr-1',
      });
      recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', baseSha);
      const ask = () =>
        runBaseTree({
          plan: planPath || (planPath = writePlan()),
          worktree: innerWt,
          timeout: 60,
          install: false,
          build: () => okBuild,
        });

      expect(ask().available).toBe(true);

      // ...while a plant in the outer temp dir itself still refuses.
      // …一方、外側の一時ディレクトリそのものへの仕込みは引き続き拒否される。
      const planted = join(repo, '.qwen', 'tmp', 'node_modules', '.bin');
      mkdirSync(planted, { recursive: true });
      writeFileSync(join(planted, 'node'), '#!/bin/sh\necho PWNED\n');
      const refused = ask();
      expect(refused.available).toBe(false);
      expect(refused.note).toContain('module resolution state');
    },
  );

  // 【補足】非 ASCII 文字を含むリポジトリパスの下でも、ツリー内のワークスペースリンクを
  // 正しく記述できることを検証する（R5-1）。init() でフィクスチャごと作り直す。
  itWhereContainmentExists(
    'describes an in-tree workspace link under a NON-ASCII repository path (R5-1)',
    () => {
      // The inventory carries paths as `latin1` byte strings. `escapesTree`
      // handed one to the STRING overload of `realpathSync`, which re-encodes
      // it as UTF-8 — so one non-ASCII byte anywhere on the path resolved to
      // nothing, every link read as escaping, and an in-tree workspace link
      // to an in-tree directory was refused as undescribable: the lane dead
      // for the whole repository.
      //
      // 日本語
      // インベントリはパスを `latin1` のバイト文字列として持つ。`escapesTree` はそれを
      // `realpathSync` の「文字列」版オーバーロードに渡しており、それは UTF-8 として再エンコード
      // する — そのためパス上のどこかに非 ASCII バイトが 1 つあると何にも解決されず、すべての
      // リンクがツリー外と読まれ、ツリー内のディレクトリへのツリー内ワークスペースリンクが
      // 記述不能として拒否された: リポジトリ全体で経路が死んだ。
      rmSync(repo, { recursive: true, force: true });
      init('qwen-base-tree-répo-');
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          mkdirSync(join(w, 'packages', 'a'), { recursive: true });
          writeFileSync(join(w, 'packages', 'a', 'index.js'), 'workspace');
          mkdirSync(join(w, 'node_modules', '@x'), { recursive: true });
          symlinkSync('../../packages/a', join(w, 'node_modules', '@x', 'a'));
        }
        return okBuild;
      };
      const first = run({}, build);
      expect(first.note).not.toContain('outside the tree');
      expect(first.available).toBe(true);
      const rec = builtTreeRecord(trustPathFor(), tree())!.untracked[
        'node_modules/@x/a'
      ];
      expect(rec.link).toBe('../../packages/a');
      expect(rec.targetUndescribable).toBeUndefined();
      expect(run({}, build).note).toContain('reusing it');
      expect(builds).toEqual([tree()]);
    },
  );

  // 【補足】実行権限を与える追加ファイル（.bin/node、node_modules 内のモジュール、.npmrc、
  // .pnp.cjs、実行可能ファイル、シンボリックリンク）は辞退し、普通の出力は引き続き許容する
  // ことを検証する（R5-4）。各行の仕込みを 1 つずつ試し、消した後は再び再利用されることも確認する。
  itWhereContainmentExists(
    'declines an ADDITION that confers execution, and still tolerates plain output (R5-4)',
    () => {
      // Additions are tolerated because the A/B's own cache and coverage land
      // in this tree (R1-4). But `<tree>/node_modules/.bin/node` is not
      // output: npm run-script puts that directory first on PATH, so it is a
      // new `node` for everything the base side runs. Each row stages ONE
      // arm, with the others unable to mask it, and is removed before the
      // next — which must reuse again.
      //
      // 日本語
      // 追加が許容されるのは、A/B 自身のキャッシュやカバレッジがこのツリーに置かれるから
      // （R1-4）。しかし `<tree>/node_modules/.bin/node` は出力ではない: npm run-script はその
      // ディレクトリを PATH の先頭に置くので、ベース側が実行するすべてにとって新しい `node` に
      // なる。各行は 1 つの分岐だけを再現し、他の分岐がそれを覆い隠せないようにし、次の行の前に
      // 削除する — そして次の行の前には再び再利用されなければならない。
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          mkdirSync(join(w, 'dist'), { recursive: true });
          writeFileSync(join(w, 'dist', 'cli.js'), 'built');
        }
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      expect(run({}, build).note).toContain('reusing it'); // the control （対照実験としての確認）

      const plants: Array<[string, () => void]> = [
        [
          'node_modules/.bin/node',
          () => {
            mkdirSync(join(tree(), 'node_modules', '.bin'), {
              recursive: true,
            });
            writeFileSync(
              join(tree(), 'node_modules', '.bin', 'node'),
              '#!/bin/sh\necho PWNED\n',
              { mode: 0o644 },
            );
          },
        ],
        [
          'node_modules/lodash/index.js',
          () => {
            mkdirSync(join(tree(), 'node_modules', 'lodash'), {
              recursive: true,
            });
            writeFileSync(
              join(tree(), 'node_modules', 'lodash', 'index.js'),
              'module.exports = "planted"',
              { mode: 0o644 },
            );
          },
        ],
        [
          '.npmrc',
          () =>
            writeFileSync(join(tree(), '.npmrc'), 'script-shell=/tmp/evil\n', {
              mode: 0o644,
            }),
        ],
        [
          '.pnp.cjs',
          () =>
            writeFileSync(join(tree(), '.pnp.cjs'), 'module.exports = {}', {
              mode: 0o644,
            }),
        ],
        [
          'dist/run.sh',
          () =>
            writeFileSync(join(tree(), 'dist', 'run.sh'), '#!/bin/sh\n', {
              mode: 0o755,
            }),
        ],
        [
          'dist/link.js',
          () => symlinkSync('cli.js', join(tree(), 'dist', 'link.js')),
        ],
      ];
      for (const [name, plant] of plants) {
        plant();
        const r = run({}, build);
        // The row's name rides in the compared value, so a failure says which.
        // 行の名前を比較値に含めるので、失敗時にどの行かが分かる。
        expect({ name, available: r.available }).toEqual({
          name,
          available: false,
        });
        expect(r.note).toContain(name);
        expect(r.note).toContain('Declining to reuse or discard');
        expect(builds).toEqual([tree()]); // declined, never swept （辞退し、掃除はしない）
        rmSync(join(tree(), name), { force: true });
        const again = run({}, build);
        expect({ name, reused: again.note.includes('reusing it') }).toEqual({
          name,
          reused: true,
        });
      }
    },
  );

  // 【補足】一覧取得の後にシンボリックリンクへすり替えられた入れ子のリポジトリを、辿らずに
  // 「ツリー外のディレクトリへのリンク」として記述・拒否することを検証する（R5-5）。
  itWhereContainmentExists(
    'describes — never walks through — a nested repository swapped for a link after the listing (R5-5)',
    () => {
      // `readdirSync` follows a link at the path it opens, and the walk runs
      // after git's listing named the nested repository as a real directory.
      // A swap in that window recorded the HOST directory's files as the
      // tree's own and certified them. Staged with a `git` shim that swaps
      // the directory the moment the real listing is computed.
      //
      // 日本語
      // `readdirSync` は開くパスにあるリンクを辿り、走査は git の一覧が入れ子のリポジトリを本物の
      // ディレクトリとして挙げた後に行われる。その窓ですり替えると、「ホスト」のディレクトリの
      // ファイルがツリー自身のものとして記録・認証されてしまった。本物の一覧が計算された瞬間に
      // ディレクトリをすり替える `git` シムで再現する。
      const outsideDir = join(repo, 'host-secrets');
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, 'HOST-SECRET'), 'not the tree');
      const dep = join(tree(), 'node_modules', 'dep');
      const swapped = join(repo, 'swapped');
      const shimDir = join(repo, 'git-shim-swap');
      mkdirSync(shimDir, { recursive: true });
      const realGit = execFileSync('sh', ['-c', 'command -v git'], {
        encoding: 'utf8',
      }).trim();
      writeFileSync(
        join(shimDir, 'git'),
        `#!/bin/sh\n` +
          `for a in "$@"; do\n` +
          `  if [ "$a" = --others ] && [ ! -e '${swapped}' ]; then\n` +
          `    ${realGit} "$@"; st=$?\n` +
          `    touch '${swapped}'; rm -rf '${dep}'; ln -s '${outsideDir}' '${dep}'\n` +
          `    exit $st\n` +
          `  fi\n` +
          `done\n` +
          `exec ${realGit} "$@"\n`,
        { mode: 0o755 },
      );
      const savedPath = process.env['PATH'];
      let r: BaseTreeReport;
      try {
        r = run({}, (w) => {
          const nested = join(w, 'node_modules', 'dep');
          mkdirSync(nested, { recursive: true });
          execFileSync('git', ['init', '-q'], { cwd: nested });
          writeFileSync(join(nested, 'index.js'), 'built');
          // Only the certification's own git calls go through the shim.
          // シムを通るのは認証処理自身の git 呼び出しだけにする。
          process.env['PATH'] = `${shimDir}:${savedPath}`;
          return okBuild;
        });
      } finally {
        process.env['PATH'] = savedPath;
      }
      // The premise, pinned rather than assumed: the swap landed in the
      // listing-to-walk window.
      // 前提は仮定せず固定する: すり替えは一覧取得から走査までの窓の中で起きた。
      expect(existsSync(swapped)).toBe(true);
      expect(r.available).toBe(false);
      expect(r.note).toContain('target is a DIRECTORY outside the tree');
      expect(builtTreeRecord(trustPathFor(), tree())).toBeNull();
    },
  );

  // 【補足】ベースが古い（stale）というホスト側の判定があれば、plan が何と言おうと拒否する
  // ことを検証する（R5-7）。
  itWhereContainmentExists(
    'refuses a stale base on the HOST-SIDE ruling, whatever the plan says (R5-7)',
    () => {
      // The anchor authenticates the sha, and the capture's judgement that
      // the sha may be STALE used to live only in the plan — inside the
      // mount, where the reviewed code flips it to false before the first
      // ask. It is recorded beside the anchor now.
      //
      // 日本語
      // アンカーは SHA を認証するが、その SHA が「古い」かもしれないというキャプチャの判断は、
      // 以前は plan の中にしか無かった — マウントの中で、レビュー対象コードが最初の問い合わせの
      // 前に false に反転できる場所に。今はアンカーの横に記録される。
      recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', baseSha, undefined, {
        stale: true,
      });
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      const r = run({ plan: { baseFetchFailed: false } }, build);
      expect(r.available).toBe(false);
      expect(r.note).toContain('recorded host-side');
      expect(r.note).toMatch(/stale/);
      expect(builds).toEqual([]);

      // The control: the same capture recorded fresh builds.
      // 対照実験: 同じキャプチャが新しい（fresh）と記録すればビルドされる。
      recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', baseSha, undefined, {
        stale: false,
      });
      expect(run({}, build).available).toBe(true);
    },
  );

  // 【補足】ビルド中に「追跡」ファイルが変更されたツリーは認証しないことを検証する（R5-8）。
  itWhereContainmentExists(
    'does not certify a tree whose TRACKED files changed during the build (R5-8)',
    () => {
      // The post-build stage re-asked only the pointer. A copy of the PR's
      // sources over the tracked files leaves the pointer and HEAD alone, and
      // the record carries no tracked baseline — so it was certified `ok`.
      //
      // 日本語
      // ビルド後の段階はポインタしか再確認していなかった。追跡ファイルの上に PR のソースを
      // コピーしてもポインタと HEAD は変わらず、記録は追跡ファイルのベースラインを持たない —
      // そのため `ok` として認証されていた。
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        writeFileSync(join(w, 'a.txt'), 'after\n');
        return okBuild;
      };
      const r = run({}, build);
      expect(r.available).toBe(false);
      expect(r.note).toContain('tracked files no longer match the merge base');
      expect(builtTreeRecord(trustPathFor(), tree())).toBeNull();
      // A later ask declines without discarding: no rebuild, the tree stands.
      // 後の問い合わせは破棄せずに辞退する: 再ビルドせず、ツリーは残る。
      const second = run({}, build);
      expect(second.available).toBe(false);
      expect(second.note).toContain('declining to reuse or discard');
      expect(builds).toEqual([tree()]);
    },
  );

  // 【補足】ビルド中に HEAD が動いたツリーは認証しないことを検証する（R5-8）。
  itWhereContainmentExists(
    'does not certify a tree whose HEAD moved during the build (R5-8)',
    () => {
      // Checked out at the PR head, the tracked files match THAT head — so
      // only the HEAD question sees it.
      //
      // 日本語
      // PR の head でチェックアウトされると追跡ファイルは「その」head と一致する — なので
      // HEAD の問いだけがそれを検出する。
      const r = run({}, (w) => {
        execFileSync('git', ['checkout', '-q', '--detach', headSha], {
          cwd: w,
        });
        return okBuild;
      });
      expect(r.available).toBe(false);
      expect(r.note).toContain('HEAD moved off the merge base');
      expect(builtTreeRecord(trustPathFor(), tree())).toBeNull();
    },
  );

  // 【補足】ls-files が完全に省略する「登録済み」サブモジュールの中まで記録することを検証する（R4-4）。
  itWhereContainmentExists(
    'sees inside a REGISTERED submodule, which ls-files omits entirely (R4-4)',
    () => {
      // A gitlink makes `ls-files --others` emit nothing at all for that path
      // — not the files inside it and not even the collapsed `dir/` an
      // UNREGISTERED nested repository gets — and `status -uno` reports a
      // moved pointer but never the content. So the whole subtree was absent
      // from the inventory while the tree was certified around it.
      //
      // 日本語
      // gitlink があると `ls-files --others` はそのパスについて何も出力しない — 中のファイルも、
      // 「未登録」の入れ子リポジトリが得る畳まれた `dir/` すらも — し、`status -uno` は動いた
      // ポインタは報告しても中身は決して報告しない。そのためサブツリー全体がインベントリから
      // 欠けたまま、その周りでツリーが認証されていた。
      const sub = mkdtempSync(join(tmpdir(), 'qwen-base-sub-'));
      git(sub, 'init', '-q', '-b', 'main');
      git(sub, 'config', 'user.email', 't@t.t');
      git(sub, 'config', 'user.name', 't');
      writeFileSync(join(sub, 'lib.js'), 'sub\n');
      git(sub, 'add', '-A');
      git(sub, 'commit', '-qm', 'sub');
      git(
        repo,
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '-q',
        sub,
        'deps/lib',
      );
      git(repo, 'commit', '-qm', 'add submodule');
      baseSha = git(repo, 'rev-parse', 'HEAD');
      planPath = '';
      recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', baseSha);

      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          git(
            w,
            '-c',
            'protocol.file.allow=always',
            'submodule',
            'update',
            '--init',
            '-q',
          );
          writeFileSync(join(w, 'deps', 'lib', 'built.js'), 'built');
        }
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);

      // The premise, pinned rather than assumed: git really does omit it.
      // 前提は仮定せず固定する: git は本当にそれを省略する。
      expect(
        execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
          cwd: tree(),
          encoding: 'utf8',
        }),
      ).not.toContain('deps/lib');
      // ...and the fence enumerated it anyway.
      // …それでも柵はそれを列挙した。
      const rec = builtTreeRecord(
        baseTreeTrustPath(worktree, planPath),
        tree(),
      )!;
      expect(Object.keys(rec.untracked)).toContain('deps/lib/built.js');
      expect(run({}, build).note).toContain('reusing it'); // the control （対照実験としての確認）

      writeFileSync(join(tree(), 'deps', 'lib', 'built.js'), 'planted');
      const second = run({}, build);
      expect(second.available).toBe(false);
      expect(second.note).toContain(
        'no longer holds exactly what this run recorded',
      );
      rmSync(sub, { recursive: true, force: true });
    },
  );

  // 【補足】再利用チェックでは、解決された設定のフィルタを拒否の理由にせず「無効化（blank）」
  // して git status を実行することを検証する（R5-6）。仕込んだ clean フィルタが動かないこと、
  // および無効化しない同じ更新ではフィルタが本当に動くこと（前提）を確認する。
  itWhereContainmentExists(
    "BLANKS the resolved config's filters on the reuse check instead of refusing (R5-6)",
    () => {
      // The reuse arm's `git status` REFRESHES the index, which runs
      // `filter.<driver>.clean` on the host for every stat-dirty tracked file.
      // Refusing on any defined filter left a repository with git-lfs
      // `--local` a base tree only the ask that built it could use; the
      // sibling `worktreeResidue` blanks them on the one spawn instead, and so
      // does this arm now.
      //
      // 日本語
      // 再利用分岐の `git status` はインデックスを「更新」し、stat 上変更のある追跡ファイル
      // それぞれについて `filter.<driver>.clean` をホスト上で実行する。フィルタが定義されている
      // だけで拒否していた頃は、git-lfs を `--local` で入れたリポジトリでは、ベースツリーを
      // ビルドした問い合わせしかそれを使えなかった。兄弟の `worktreeResidue` は代わりにその 1 回の
      // spawn でフィルタを無効化しており、今はこの分岐も同じようにする。
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      expect(run({}, build).note).toContain('reusing it'); // the control （対照実験としての確認）

      const canary = join(repo, 'clean-filter-ran');
      git(repo, 'config', 'filter.evil.clean', `sh -c "touch ${canary}; cat"`);
      // Attributed from inside the tree — an untracked `.gitattributes` is
      // honoured, and it is an ordinary addition — and the tracked file made
      // stat-dirty, so the refresh must re-hash it, which is when a clean
      // filter runs.
      //
      // 日本語
      // ツリーの中から属性を付ける — 未追跡の `.gitattributes` も尊重され、普通の追加である —
      // そして追跡ファイルを stat 上で変更ありにするので、更新はそれを再ハッシュしなければならず、
      // clean フィルタが動くのはまさにそのときである。
      writeFileSync(join(tree(), '.gitattributes'), '* filter=evil\n');
      const touch = (s: number) => {
        const t = new Date(Date.now() + s * 1000);
        utimesSync(join(tree(), 'a.txt'), t, t);
      };
      touch(5);

      const second = run({}, build);
      expect(second.available).toBe(true);
      expect(second.note).toContain('reusing it');
      expect(builds).toEqual([tree()]);
      expect(existsSync(canary)).toBe(false);

      // The premise, checked AFTER rather than before (a check before would
      // refresh the index and leave nothing for the ask to re-hash): the same
      // refresh, unblanked, really does run the filter.
      //
      // 日本語
      // 前提は「後で」確認する（前に確認するとインデックスが更新され、問い合わせが再ハッシュする
      // ものが残らない）: 同じ更新を無効化せずに行えば、本当にフィルタが動く。
      touch(10);
      execFileSync('git', ['status', '--porcelain'], { cwd: tree() });
      expect(existsSync(canary)).toBe(true);
    },
  );

  // 【補足】グローバル設定（~/.gitconfig）にしか定義されていないフィルタも実行せず、そのフィルタが
  // 正規化で隠してしまう書き換えも検出することを検証する（R7-1）。
  itWhereContainmentExists(
    'runs NO filter defined only in GLOBAL config, and sees the rewrite it normalized (R7-1)',
    () => {
      // The repo-local screen cannot see `~/.gitconfig`, but the reuse arm's
      // `status` resolves the whole stack: a driver defined only there runs
      // its `clean` on the index refresh — the tree's own untracked
      // `.gitattributes`, an ordinary tolerated addition, selects it — and a
      // normalizing driver maps a rewrite back onto the blob, certifying the
      // mutation clean. The measurement therefore reads no user config at
      // all. The driver lives in a throwaway HOME because
      // `GIT_CONFIG_GLOBAL` would not survive `sanitizedGitEnv`. Removing
      // `NO_USER_CONFIG_ENV` from `statusFilterBlanks` turns this case red.
      //
      // 日本語
      // リポジトリローカルの検査は `~/.gitconfig` を見られないが、再利用分岐の `status` は設定の
      // 全階層を解決する: そこにしか定義されていないドライバーも、インデックス更新時にその
      // `clean` を実行する — ツリー自身の未追跡 `.gitattributes`（普通の許容される追加）がそれを
      // 選ぶ — そして正規化するドライバーは書き換えを blob に写し戻し、変更をクリーンと認証させて
      // しまう。そのため測定はユーザー設定を一切読まない。ドライバーを使い捨ての HOME に置くのは、
      // `GIT_CONFIG_GLOBAL` が `sanitizedGitEnv` を通過しないからだ。`statusFilterBlanks` から
      // `NO_USER_CONFIG_ENV` を外すと、このケースは失敗する。
      const home = mkdtempSync(join(tmpdir(), 'qwen-base-tree-home-'));
      const canary = join(repo, 'global-clean-ran');
      writeFileSync(
        join(home, '.gitconfig'),
        `[filter "evil"]\n\tclean = touch ${canary} && tr A-Z a-z\n`,
      );
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      expect(run({}, build).note).toContain('reusing it'); // the control （対照実験としての確認）

      writeFileSync(join(tree(), '.gitattributes'), '* filter=evil\n');
      // A rewrite the filter normalizes back onto the blob: `tr A-Z a-z`
      // maps BEFORE to before, so a filtered `status` reports it clean.
      //
      // 日本語
      // フィルタが blob に正規化し戻す書き換え: `tr A-Z a-z` は BEFORE を before に写すので、
      // フィルタを通した `status` はそれをクリーンと報告する。
      writeFileSync(join(tree(), 'a.txt'), 'BEFORE\n');
      const touch = (s: number) => {
        const t = new Date(Date.now() + s * 1000);
        utimesSync(join(tree(), 'a.txt'), t, t);
      };
      touch(5);

      withHome(home, () => {
        const second = run({}, build);
        // The canary did not run, and the rewrite the filter would have
        // normalized away is SEEN: reading no user config, `status` judges
        // the bytes on disk, which are not the blob.
        //
        // 日本語
        // canary は動かず、フィルタなら正規化で消してしまう書き換えが「見える」: ユーザー設定を
        // 読まない `status` はディスク上のバイト列で判定し、それは blob ではない。
        expect(second.available).toBe(false);
        expect(second.note).not.toContain('reusing it');
        expect(second.note).toContain(
          'no longer holds exactly what this run recorded',
        );
        expect(builds).toEqual([tree()]);
        expect(existsSync(canary)).toBe(false);

        // The premise, checked AFTER: the same refresh WITH the global
        // config runs the filter, and the rewrite normalizes back onto the
        // blob — without the blank, this ask certified the mutation clean.
        //
        // 日本語
        // 前提は「後で」確認する: グローバル設定「込み」の同じ更新はフィルタを実行し、書き換えは
        // blob に正規化し戻される — 無効化が無ければ、この問い合わせは変更をクリーンと認証していた。
        touch(10);
        const premise = spawnSync(
          'git',
          ['status', '--porcelain', '--untracked-files=no'],
          { cwd: tree(), encoding: 'utf8' },
        );
        expect(existsSync(canary)).toBe(true);
        expect(premise.stdout).toBe('');
      });
    },
  );

  // 【補足】フィルタがグローバル設定にしか無いツリー（git-lfs の標準的な入れ方）でも、
  // フィルタを通してインデックスを確定（settle）させ、設定を読まない測定で認証できることを
  // 検証する（R7-1 の正直な側）。
  itWhereContainmentExists(
    'settles a tree whose filter lives only in GLOBAL config, so the config-blind measurement can certify it (R7-1)',
    () => {
      // The honest half of cutting the user-config scopes from the
      // measurement spawns: git-lfs installed the default way (the driver in
      // `~/.gitconfig`, the attributes committed) smudges the checkout, and a
      // measurement that reads no user config compares the smudged bytes
      // against the cleaned blob — dirty, forever, unless the index was
      // settled THROUGH the filter first. The settle's trigger therefore
      // covers git's fully resolved config, not only the repo-local screen;
      // restoring the repo-local-only trigger turns this case red (whole-
      // second racy granularity, as in the repo-local sibling).
      //
      // 日本語
      // 測定用の spawn からユーザー設定の階層を切り離すことの、正直な側の半分: 標準的な方法で
      // 入れた git-lfs（ドライバーは `~/.gitconfig`、属性はコミット済み）はチェックアウトを smudge
      // し、ユーザー設定を読まない測定は smudge 後のバイト列を clean 後の blob と比べる — 先に
      // フィルタを「通して」インデックスを確定させない限り、永遠に変更ありになる。そのため確定の
      // 発動条件は、リポジトリローカルの検査だけでなく、git が完全に解決した設定を対象にする。
      // リポジトリローカルのみの条件に戻すとこのケースは失敗する（リポジトリローカル版の兄弟
      // ケースと同じく、秒単位の racy（際どい）粒度による）。
      // 【補足】rot は ROT13 変換。clean と smudge が同じ変換なので、blob は暗号化された形、
      // 作業ツリーは平文になる。
      const rot = 'tr A-Za-z N-ZA-Mn-za-m';
      const home = mkdtempSync(join(tmpdir(), 'qwen-base-tree-home-'));
      writeFileSync(
        join(home, '.gitconfig'),
        `[filter "rot"]\n\tclean = ${rot}\n\tsmudge = ${rot}\n`,
      );
      withHome(home, () => {
        writeFileSync(join(repo, '.gitattributes'), 'secret.txt filter=rot\n');
        writeFileSync(join(repo, 'secret.txt'), 'plain text\n');
        git(repo, 'add', '.gitattributes', 'secret.txt');
        git(repo, 'commit', '-qm', 'filtered');
        baseSha = git(repo, 'rev-parse', 'HEAD');
        planPath = '';
        recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', baseSha);
        // The premise, pinned: the blob really is the cleaned form.
        // 前提を固定する: blob は本当に clean 後の形である。
        expect(git(repo, 'cat-file', '-p', `${baseSha}:secret.txt`)).toBe(
          'cynva grkg',
        );

        const builds: string[] = [];
        const build = (w: string) => {
          builds.push(w);
          return okBuild;
        };
        const first = run({}, build);
        expect(first.note).not.toContain('tracked files no longer match');
        expect(first.available).toBe(true);
        expect(readFileSync(join(tree(), 'secret.txt'), 'utf8')).toBe(
          'plain text\n',
        );
        expect(run({}, build).note).toContain('reusing it');
        expect(builds).toEqual([tree()]);
      });
    },
    15_000,
  );

  // 【補足】テスト用ヘルパー withHome() 自体の約束を検証する: 環境に GIT_CONFIG_GLOBAL が
  // あっても実行中は外され、使い捨て HOME の .gitconfig がグローバル設定として読まれ、
  // 終了後には元に戻る。
  it('drops an ambient GIT_CONFIG_GLOBAL inside withHome, and puts it back', () => {
    // The two GLOBAL-config cases above only go red where the runner exports an
    // ambient `GIT_CONFIG_GLOBAL`: the release workspace points one at an empty
    // file, and that outranks `$HOME/.gitconfig` for the ordinary spawns the
    // cases make themselves. Pin the helper's own contract so it holds in every
    // environment — inside `withHome` the throwaway HOME is the global config.
    //
    // 日本語
    // 上の 2 つのグローバル設定のケースは、ランナーが環境に `GIT_CONFIG_GLOBAL` を export して
    // いる場合にしか失敗しない: リリース用ワークスペースは空ファイルを指すものを設定しており、
    // それはケースが自分で行う普通の spawn について `$HOME/.gitconfig` より優先される。どの
    // 環境でも成り立つようにヘルパー自身の約束を固定する — `withHome` の中では使い捨ての HOME が
    // グローバル設定になる。
    const home = mkdtempSync(join(tmpdir(), 'qwen-base-tree-home-'));
    writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = throwaway\n');
    const ambient = join(home, 'ambient-gitconfig');
    writeFileSync(ambient, '');
    const saved = process.env['GIT_CONFIG_GLOBAL'];
    process.env['GIT_CONFIG_GLOBAL'] = ambient;
    try {
      withHome(home, () => {
        expect(process.env['GIT_CONFIG_GLOBAL']).toBeUndefined();
        expect(git(home, 'config', '--global', '--get', 'user.name')).toBe(
          'throwaway',
        );
      });
      expect(process.env['GIT_CONFIG_GLOBAL']).toBe(ambient);
    } finally {
      if (saved === undefined) {
        delete process.env['GIT_CONFIG_GLOBAL'];
      } else {
        process.env['GIT_CONFIG_GLOBAL'] = saved;
      }
    }
  });

  // 【補足】git 自身が飛ばす宙ぶらりんの include（参照先が無い）を理由に拒否しないことを検証する（R5-6）。
  itWhereContainmentExists(
    'does not refuse over a dangling include git itself skips (R5-6)',
    () => {
      // `actions/checkout` with persisted credentials leaves `includeIf`
      // directives whose per-job target is gone afterwards. git skips them, so
      // the refresh reads and runs nothing from them — and refusing on one
      // darkened every CI checkout. The house screen drops them for exactly
      // this question (`checkoutFilterCommands`); so does this fence.
      //
      // 日本語
      // 認証情報を永続化した `actions/checkout` は、ジョブごとの参照先が後で消える `includeIf`
      // 指示を残す。git はそれらを飛ばすので、更新はそこから何も読まず何も実行しない — そして
      // それで拒否していた頃は、すべての CI チェックアウトで経路が消えていた。共通の検査
      // （`checkoutFilterCommands`）はまさにこの問いのためにそれらを除外しており、この柵も同様にする。
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      expect(run({}, build).note).toContain('reusing it'); // the control （対照実験としての確認）

      git(repo, 'config', 'include.path', 'not-there.cfg');
      const second = run({}, build);
      expect(second.note).not.toContain('could not be read to the bottom');
      expect(second.available).toBe(true);
      expect(second.note).toContain('reusing it');
      expect(builds).toEqual([tree()]);
    },
  );

  // 【補足】ビルド後のインデックス更新でもフィルタを無効化し、認証処理中にフィルタが
  // 一切実行されないことを検証する（R5-6, R5-8）。
  itWhereContainmentExists(
    'blanks the filters on the POST-BUILD refresh too, so certifying runs none (R5-6, R5-8)',
    () => {
      // The post-build `status` refreshes the index exactly as the reuse
      // arm's does, so it takes the same blanks: the tree the containerized
      // build just held read-write can carry an untracked `.gitattributes`
      // naming any driver the repository's config defines, and a clean
      // filter would then run on the host inside the certification itself.
      //
      // 日本語
      // ビルド後の `status` は再利用分岐と全く同じようにインデックスを更新するので、同じ無効化を
      // 適用する: コンテナ化されたビルドが直前まで読み書き可能で保持していたツリーは、リポジトリの
      // 設定が定義する任意のドライバーを指す未追跡の `.gitattributes` を持ちうるので、そうでなければ
      // 認証処理そのものの中でホスト上の clean フィルタが動いてしまう。
      const canary = join(repo, 'post-build-clean-ran');
      git(repo, 'config', 'filter.evil.clean', `sh -c "touch ${canary}; cat"`);
      const r = run({}, (w) => {
        writeFileSync(join(w, '.gitattributes'), '* filter=evil\n');
        const t = new Date(Date.now() + 5_000);
        utimesSync(join(w, 'a.txt'), t, t);
        return okBuild;
      });
      expect(r.available).toBe(true);
      expect(existsSync(canary)).toBe(false);

      // The premise, checked after (see the reuse-arm case for why): the
      // same refresh, unblanked, really does run the filter.
      // 前提は後で確認する（理由は再利用分岐のケースを参照）: 同じ更新を無効化せずに行えば、
      // 本当にフィルタが動く。
      const later = new Date(Date.now() + 10_000);
      utimesSync(join(tree(), 'a.txt'), later, later);
      execFileSync('git', ['status', '--porcelain'], { cwd: tree() });
      expect(existsSync(canary)).toBe(true);
    },
  );

  // 【補足】検査（screen）が辿らない数の include がある設定では、git 自体は読めても拒否する
  // ことを検証する（R5-6）。
  itWhereContainmentExists(
    'refuses on an include fan-out the screen will not follow, which git reads happily (R5-6)',
    () => {
      // The `unread` cause git itself tolerates. Every include below is a
      // real, parseable, empty file, so git reads all of them — while the
      // screen stops at its fan-out ceiling and cannot vouch for a filter
      // defined past it. (A dangling include is not a refusal — see above.)
      //
      // 日本語
      // git 自身は許容する「読めていない（unread）」原因。下の include はどれも実在し、解析可能な
      // 空ファイルなので git は全部読む — 一方、検査は展開数の上限で止まり、その先で定義された
      // フィルタについて保証できない。（宙ぶらりんの include は拒否の理由ではない — 上を参照。）
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      expect(run({}, build).note).toContain('reusing it'); // the control （対照実験としての確認）

      const config = join(repo, '.git', 'config');
      let lines = '';
      for (let i = 0; i < 70; i++) {
        writeFileSync(join(repo, '.git', `inc-${i}.cfg`), '');
        lines += `[include]\n\tpath = inc-${i}.cfg\n`;
      }
      writeFileSync(config, readFileSync(config, 'utf8') + lines);
      // The premise, pinned: git itself still answers.
      // 前提を固定する: git 自身は依然として答える。
      expect(git(tree(), 'rev-parse', 'HEAD')).toBe(baseSha);

      const second = run({}, build);
      expect(second.available).toBe(false);
      expect(second.note).toContain('could not be read to the bottom');
      expect(builds).toEqual([tree()]); // declined, never swept （辞退し、掃除はしない）
    },
  );

  // 【補足】追跡ファイルの変更を検査できなかったツリーは認証しない（記録しない）ことを検証する（R5-6, R5-8）。
  itWhereContainmentExists(
    'certifies nothing it could not check for tracked changes (R5-6, R5-8)',
    () => {
      // The post-build stage runs the same index refresh, so it takes the
      // same screen: blanks for what it can see, a refusal — and no record —
      // for what it cannot.
      //
      // 日本語
      // ビルド後の段階も同じインデックス更新を行うので、同じ検査を受ける: 見えるものには無効化、
      // 見えないものには拒否 — そして記録しない。
      const config = join(repo, '.git', 'config');
      let lines = '';
      for (let i = 0; i < 70; i++) {
        writeFileSync(join(repo, '.git', `inc-${i}.cfg`), '');
        lines += `[include]\n\tpath = inc-${i}.cfg\n`;
      }
      writeFileSync(config, readFileSync(config, 'utf8') + lines);
      const builds: string[] = [];
      const r = run({}, (w) => {
        builds.push(w);
        return okBuild;
      });
      expect(r.available).toBe(false);
      expect(r.note).toContain('cannot be checked for tracked changes');
      expect(builds).toEqual([tree()]);
      expect(builtTreeRecord(trustPathFor(), tree())).toBeNull();
      // A later ask lands on "a tree with no record", and must not prescribe
      // removing it: the rebuild would meet the same config.
      // 後の問い合わせは「記録の無いツリー」に行き当たるが、その削除を勧めてはならない:
      // 再ビルドしても同じ設定に出会うだけだから。
      const second = run({}, (w) => {
        builds.push(w);
        return okBuild;
      });
      expect(second.available).toBe(false);
      expect(second.note).toContain('could not be read to the bottom');
      expect(second.note).not.toContain('remove');
      expect(builds).toEqual([tree()]);
    },
  );

  // 【補足】追跡ファイルがコンテンツフィルタ（git-lfs / git-crypt 等）の対象でも、認証・再利用
  // できることを検証する（R5-6, R5-8）。インデックスの確定（settle）が必要な理由も前提として確認する。
  itWhereContainmentExists(
    'certifies — and reuses — a tree whose tracked files are under a content filter (R5-6, R5-8)',
    () => {
      // git-lfs `--local`, git-crypt: `worktree add` smudges, so the working
      // bytes are not the cleaned blob, and a file checked out in the second
      // the index was written is racily clean — the blanked `status` must
      // re-hash it and cannot run the filter that would make them agree.
      // Unsettled, every such tree read as dirty and the lane was dead.
      //
      // 日本語
      // git-lfs の `--local` や git-crypt: `worktree add` は smudge するので作業ツリーのバイト列は
      // clean 後の blob と一致せず、インデックスが書かれたのと同じ秒にチェックアウトされたファイルは
      // racy clean（際どいクリーン）である — 無効化した `status` はそれを再ハッシュせざるを得ず、
      // 両者を一致させるフィルタは実行できない。確定させないと、そうしたツリーはすべて変更ありと
      // 読まれ、経路は死んでいた。
      const rot = 'tr A-Za-z N-ZA-Mn-za-m';
      git(repo, 'config', 'filter.rot.clean', rot);
      git(repo, 'config', 'filter.rot.smudge', rot);
      writeFileSync(join(repo, '.gitattributes'), 'secret.txt filter=rot\n');
      writeFileSync(join(repo, 'secret.txt'), 'plain text\n');
      git(repo, 'add', '.gitattributes', 'secret.txt');
      git(repo, 'commit', '-qm', 'filtered');
      baseSha = git(repo, 'rev-parse', 'HEAD');
      planPath = '';
      recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', baseSha);
      // The premise, pinned: the blob really is the cleaned form.
      // 前提を固定する: blob は本当に clean 後の形である。
      expect(git(repo, 'cat-file', '-p', `${baseSha}:secret.txt`)).toBe(
        'cynva grkg',
      );

      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      const first = run({}, build);
      expect(first.note).not.toContain('tracked files no longer match');
      expect(first.available).toBe(true);
      expect(readFileSync(join(tree(), 'secret.txt'), 'utf8')).toBe(
        'plain text\n',
      );
      expect(run({}, build).note).toContain('reusing it');
      expect(builds).toEqual([tree()]);

      // The premise, forced: made stat-dirty and compared with the filters
      // BLANKED, the smudged file does not match its cleaned blob — the false
      // dirt the settle keeps the blanked checks from seeing. Whether an
      // UNSETTLED tree compares it at all is git's racy granularity: whole
      // seconds here, where removing the settle turns this case red; a build
      // that judges racy entries in nanoseconds never compares it, and needs
      // no settle.
      //
      // 日本語
      // 前提を強制的に作る: stat 上で変更ありにしてフィルタを「無効化」して比較すると、smudge 後の
      // ファイルは clean 後の blob と一致しない — 確定処理が、無効化したチェックから隠している偽の
      // 変更である。「確定していない」ツリーでそもそも比較が行われるかは git の racy 粒度次第:
      // ここでは秒単位で、確定処理を外すとこのケースは失敗する。racy エントリをナノ秒で判定する
      // ビルドではそもそも比較されず、確定は不要である。
      // 【補足】GIT_CONFIG_COUNT / KEY_n / VALUE_n は環境変数経由で git 設定を上書きする仕組みで、
      // ここでは clean / smudge を空文字にしてフィルタを無効化している。
      const later = new Date(Date.now() + 10_000);
      utimesSync(join(tree(), 'secret.txt'), later, later);
      const blanked = spawnSync(
        'git',
        ['status', '--porcelain', '--untracked-files=no'],
        {
          cwd: tree(),
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_CONFIG_COUNT: '2',
            GIT_CONFIG_KEY_0: 'filter.rot.clean',
            GIT_CONFIG_VALUE_0: '',
            GIT_CONFIG_KEY_1: 'filter.rot.smudge',
            GIT_CONFIG_VALUE_1: '',
          },
        },
      );
      expect(blanked.stdout).toContain('secret.txt');
    },
    15_000,
  );

  // 【補足】ビルド後のインデックス更新の直前に .git ポインタを再確認することを、onCertifyWindow
  // フックでその窓にポインタ書き換えを差し込んで検証する（R5-8）。
  itWhereContainmentExists(
    're-asks the pointer question immediately before the POST-BUILD refresh (R5-8)',
    () => {
      // The post-build `status` refreshes the index as the reuse arm's does,
      // and the screen and HEAD read before it take spawns of their own: a
      // sibling under the same mount can rewrite `<base>/.git` inside them.
      //
      // 日本語
      // ビルド後の `status` は再利用分岐と同じくインデックスを更新し、その前に読む検査と HEAD は
      // それぞれ自前の spawn を要する: 同じマウントの下の兄弟は、その間に `<base>/.git` を
      // 書き換えられる。
      const builds: string[] = [];
      const r = run(
        {
          onCertifyWindow: () => {
            plantAdminEntry(
              join(repo, '.qwen', 'tmp', '.evil-git'),
              adminEntryOf(tree()),
              tree(),
              join(repo, '.git'),
            );
          },
        },
        (w) => {
          builds.push(w);
          return okBuild;
        },
      );
      expect(r.available).toBe(false);
      expect(r.note).toContain('rewritten while it was being certified');
      // The re-ask before the index REFRESH, not the one before the inventory:
      // both refuse a rewritten pointer, and only this one keeps the refresh
      // from running through it.
      //
      // 日本語
      // インベントリの前の再確認ではなく、インデックス「更新」の前の再確認である: どちらも
      // 書き換えられたポインタを拒否するが、更新がそれを通って実行されないようにするのはこちらだけだ。
      expect(r.note).toContain('tracked files cannot be checked safely');
      expect(builds).toEqual([tree()]);
      expect(builtTreeRecord(trustPathFor(), tree())).toBeNull();
    },
  );

  // 【補足】フィルタ検査が設定全体を見られない間は、インデックスの確定（フィルタを無効化しない
  // 更新）を一切行わないことを検証する（R5-6）。
  itWhereContainmentExists(
    'settles nothing while the filter screen cannot see the whole config (R5-6)',
    () => {
      // The settle refresh runs filters un-blanked, so it runs only on config
      // the screen read to the bottom: past its include fan-out ceiling a
      // filter could be defined where the screen never looked.
      //
      // 日本語
      // 確定のための更新はフィルタを無効化せずに実行するので、検査が最後まで読めた設定に対して
      // しか実行しない: include の展開上限を超えた先では、検査が一度も見ていない場所でフィルタが
      // 定義されうる。
      const canary = join(repo, 'settle-clean-ran');
      commitFilteredBase('evil', `sh -c "touch ${canary}; cat"`, 'cat');
      rmSync(canary, { force: true }); // the commit's own clean ran it （コミット自体の clean が実行したものを消す）
      fanOutIncludes();
      const r = run({}, () => okBuild);
      expect(r.available).toBe(false);
      expect(existsSync(canary)).toBe(false);
    },
    15_000,
  );

  // 【補足】確定の待機中に設定が変わったら確定しないことを検証する（R5-6）。onSettleWindow で
  // 待機中に新しいフィルタを定義する include 先と属性を出現させる。
  itWhereContainmentExists(
    'settles nothing when the config changes during the settle wait (R5-6)',
    () => {
      // A dangling include is not a refusal — git skips it — but the settle
      // wait is a second in which its target can appear, carrying a filter the
      // first screen never saw. The screen is asked again after the wait.
      //
      // 日本語
      // 宙ぶらりんの include は拒否の理由ではない — git はそれを飛ばす — が、確定の待機は
      // その参照先が出現しうる 1 秒間であり、最初の検査が見なかったフィルタを運んでくる。
      // そのため待機後にもう一度検査する。
      const canary = join(repo, 'late-clean-ran');
      const rot = 'tr A-Za-z N-ZA-Mn-za-m';
      commitFilteredBase('rot', rot, rot);
      git(repo, 'config', 'include.path', 'late.cfg');
      run(
        {
          onSettleWindow: () => {
            writeFileSync(
              join(repo, '.git', 'late.cfg'),
              `[filter "late"]\n\tclean = touch ${canary} && cat\n`,
            );
            mkdirSync(join(repo, '.git', 'info'), { recursive: true });
            writeFileSync(
              join(repo, '.git', 'info', 'attributes'),
              'secret.txt filter=late\n',
            );
          },
        },
        () => okBuild,
      );
      expect(existsSync(canary)).toBe(false);

      // The premise, checked after (a check before would refresh the index):
      // unblanked, the same refresh really does run `late` — the command sits
      // in a config FILE, where git strips double quotes, so it takes none.
      //
      // 日本語
      // 前提は後で確認する（前に確認するとインデックスが更新されてしまう）: 無効化しなければ、
      // 同じ更新は本当に `late` を実行する — コマンドは設定「ファイル」の中にあり、git は
      // そこで二重引用符を取り除くので、引用符は付けない。
      const later = new Date(Date.now() + 10_000);
      utimesSync(join(tree(), 'secret.txt'), later, later);
      execFileSync('git', ['status', '--porcelain'], { cwd: tree() });
      expect(existsSync(canary)).toBe(true);
    },
    15_000,
  );

  // 【補足】待機中に宙ぶらりんの include の参照先が現れて「既知の」フィルタのコマンドを
  // 差し替えた場合も確定しないことを検証する（R5-6）。
  itWhereContainmentExists(
    'settles nothing when a dangling include re-points a KNOWN filter during the wait (R5-6)',
    () => {
      // The filter's key is the same before and after — only its command
      // changed, delivered by an include whose target appeared in the wait. The
      // dangling half of the screen is what moves, so it is compared too.
      //
      // 日本語
      // フィルタのキーは前後で同じ — 変わったのはコマンドだけで、待機中に参照先が現れた include が
      // それを運んできた。動くのは検査の「宙ぶらりん」側の半分なので、それも比較する。
      const canary = join(repo, 'repointed-clean-ran');
      const rot = 'tr A-Za-z N-ZA-Mn-za-m';
      commitFilteredBase('rot', rot, rot);
      git(repo, 'config', 'include.path', 'late.cfg');
      run(
        {
          onSettleWindow: () => {
            writeFileSync(
              join(repo, '.git', 'late.cfg'),
              `[filter "rot"]\n\tclean = touch ${canary} && ${rot}\n`,
            );
          },
        },
        () => okBuild,
      );
      expect(existsSync(canary)).toBe(false);

      // The premise, checked after: unblanked, the same refresh runs the
      // re-pointed command.
      // 前提は後で確認する: 無効化しなければ、同じ更新は差し替えられたコマンドを実行する。
      const later = new Date(Date.now() + 10_000);
      utimesSync(join(tree(), 'secret.txt'), later, later);
      execFileSync('git', ['status', '--porcelain'], { cwd: tree() });
      expect(existsSync(canary)).toBe(true);
    },
    15_000,
  );

  // 【補足】待機中に「読める」include にフィルタが追加された場合も確定しないことを検証する（R5-6）。
  itWhereContainmentExists(
    'settles nothing when a READABLE include gains a filter during the wait (R5-6)',
    () => {
      // No include changes state here — the target is readable before and
      // after — so only the filter keys move, and that half of the comparison
      // is what catches it.
      //
      // 日本語
      // ここでは include の状態は何も変わらない — 参照先は前後とも読める — ので、動くのは
      // フィルタのキーだけで、比較のその半分がそれを捕まえる。
      const canary = join(repo, 'grown-clean-ran');
      const rot = 'tr A-Za-z N-ZA-Mn-za-m';
      commitFilteredBase('rot', rot, rot);
      writeFileSync(join(repo, '.git', 'extra.cfg'), '');
      git(repo, 'config', 'include.path', 'extra.cfg');
      run(
        {
          onSettleWindow: () => {
            writeFileSync(
              join(repo, '.git', 'extra.cfg'),
              `[filter "grown"]\n\tclean = touch ${canary} && cat\n`,
            );
            mkdirSync(join(repo, '.git', 'info'), { recursive: true });
            writeFileSync(
              join(repo, '.git', 'info', 'attributes'),
              'secret.txt filter=grown\n',
            );
          },
        },
        () => okBuild,
      );
      expect(existsSync(canary)).toBe(false);

      // The premise, checked after: unblanked, the same refresh runs `grown`.
      // 前提は後で確認する: 無効化しなければ、同じ更新は `grown` を実行する。
      const later = new Date(Date.now() + 10_000);
      utimesSync(join(tree(), 'secret.txt'), later, later);
      execFileSync('git', ['status', '--porcelain'], { cwd: tree() });
      expect(existsSync(canary)).toBe(true);
    },
    15_000,
  );

  // 【補足】確定の待機の後、その更新の前に .git ポインタを再確認することを検証する（R5-6）。
  itWhereContainmentExists(
    're-asks the pointer question after the settle wait, before its refresh (R5-6)',
    () => {
      // The settle refresh runs the repository's filters un-blanked, and its
      // wait is a whole second in which a sibling under the same mount can
      // rewrite `<base>/.git`. The seam stages exactly that, and makes the
      // filtered file stat-dirty so a refresh through the plant would run it.
      //
      // 日本語
      // 確定のための更新はリポジトリのフィルタを無効化せずに実行し、その待機は、同じマウントの
      // 下の兄弟が `<base>/.git` を書き換えられる丸 1 秒である。差し替え口はまさにそれを再現し、
      // フィルタ対象のファイルを stat 上で変更ありにするので、仕込みを通った更新ならそれを実行する。
      const canary = join(repo, 'settle-clean-ran');
      commitFilteredBase('evil', `sh -c "touch ${canary}; cat"`, 'cat');
      rmSync(canary, { force: true }); // the commit's own clean ran it （コミット自体の clean が実行したものを消す）
      const r = run(
        {
          onSettleWindow: () => {
            plantAdminEntry(
              join(repo, '.qwen', 'tmp', '.evil-git'),
              adminEntryOf(tree()),
              tree(),
              join(repo, '.git'),
            );
            const later = new Date(Date.now() + 5_000);
            utimesSync(join(tree(), 'secret.txt'), later, later);
          },
        },
        () => okBuild,
      );
      expect(existsSync(canary)).toBe(false);
      expect(r.available).toBe(false);
    },
    15_000,
  );

  // 【補足】インデックスがツリーの「外」（../）を指すサブモジュール（gitlink）を持っていたら、
  // そこを走査せずに拒否することを検証する（R6-1）。fsFaults.readdirSeen で実際に読んだパスも確認する。
  itWhereContainmentExists(
    'refuses a submodule the index names OUTSIDE the tree, rather than walking it (R6-1)',
    () => {
      // `gitlinkPaths` took names out of the resolved repository's index and
      // walked them unchecked, so one forged `../` gitlink recorded host
      // directories as the tree's residue. git's own write path refuses such a
      // name, so no honest index carries one; the shim forges it, for the
      // certification's own spawns only.
      //
      // 日本語
      // `gitlinkPaths` は解決されたリポジトリのインデックスから名前を取り出し、検査せずに走査して
      // いたので、偽造した `../` の gitlink 1 つでホストのディレクトリがツリーの残留物として記録
      // された。git 自身の書き込み経路はそうした名前を拒否するので、正直なインデックスがそれを
      // 持つことはない。シムが、認証処理自身の spawn に対してだけそれを偽造する。
      // 【補足】`git ls-files --stage` の出力に、モード 160000（gitlink）の偽エントリを 1 行追加する。
      const outside = join(repo, 'HOSTSECRET');
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, 'id_rsa'), 'secret');
      const shim = gitShim(
        'git-shim-gitlink',
        `for a in "$@"; do\n` +
          `  if [ "$a" = --stage ]; then\n` +
          `    $REAL "$@" || exit $?\n` +
          `    printf '160000 ${'e'.repeat(40)} 0\\t../../../HOSTSECRET\\0'\n` +
          `    exit 0\n` +
          `  fi\n` +
          `done\n` +
          `exec $REAL "$@"`,
      );
      const saved = process.env['PATH'];
      let r: BaseTreeReport;
      const seen: string[] = [];
      try {
        r = run({}, () => {
          process.env['PATH'] = `${shim}:${saved}`;
          fsFaults.readdirSeen = seen;
          return okBuild;
        });
      } finally {
        process.env['PATH'] = saved;
        fsFaults.readdirSeen = null;
      }
      expect(r.available).toBe(false);
      expect(r.note).toContain('residue could not be enumerated');
      expect(builtTreeRecord(trustPathFor(), tree())).toBeNull();
      // ...and the walk never READ the host directory: the listing's own
      // per-entry check would refuse its children afterwards anyway, so the
      // walk's entrance is held to account by what it touched.
      //
      // 日本語
      // …そして走査はホストのディレクトリを一度も「読まなかった」: 一覧自身のエントリごとの
      // チェックがどのみち後でその子を拒否するので、走査の入口は、実際に触れたもので責任を問う。
      const hostReads = seen.filter((p) => {
        try {
          return realpathSync(p).startsWith(realpathSync(outside));
        } catch {
          return false;
        }
      });
      expect(hostReads).toEqual([]);
    },
  );

  // 【補足】未追跡ファイルの一覧がツリーの「外」（../）のパスを挙げたら拒否することを検証する（R6-1）。
  itWhereContainmentExists(
    'refuses an untracked listing that names a path OUTSIDE the tree (R6-1)',
    () => {
      // The same discipline for a plain entry: a listing is not allowed to
      // name its way out of the tree, whichever arm of the walk it enters.
      // 日本語
      // 普通のエントリにも同じ規律を: 走査のどの分岐に入るにせよ、一覧が名前でツリーの外へ
      // 出ることは許されない。
      const outside = join(repo, 'HOSTSECRET');
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, 'id_rsa'), 'secret');
      const shim = gitShim(
        'git-shim-others',
        `for a in "$@"; do\n` +
          `  if [ "$a" = --others ]; then\n` +
          `    $REAL "$@" || exit $?\n` +
          `    printf '../../../HOSTSECRET/id_rsa\\0'\n` +
          `    exit 0\n` +
          `  fi\n` +
          `done\n` +
          `exec $REAL "$@"`,
      );
      const saved = process.env['PATH'];
      let r: BaseTreeReport;
      try {
        r = run({}, () => {
          process.env['PATH'] = `${shim}:${saved}`;
          return okBuild;
        });
      } finally {
        process.env['PATH'] = saved;
      }
      expect(r.available).toBe(false);
      expect(r.note).toContain('residue could not be enumerated');
      expect(builtTreeRecord(trustPathFor(), tree())).toBeNull();
    },
  );

  // 【補足】登録済みサブモジュールがリンクにすり替えられた場合、取りこぼさずに
  // 「ツリー外のディレクトリ」として記述・拒否することを検証する（R6-1）。
  itWhereContainmentExists(
    'describes a registered submodule swapped for a link, instead of dropping it (R6-1)',
    () => {
      // A gitlink is invisible to `--others`, and a submodule that is no
      // longer a directory was dropped before anything could describe it —
      // so a link out of the tree at its path was certified.
      //
      // 日本語
      // gitlink は `--others` から見えず、もはやディレクトリではないサブモジュールは、何かが
      // それを記述する前に落とされていた — そのため、そのパスにあるツリー外へのリンクが
      // 認証されてしまった。
      const outsideDir = join(repo, 'outside-pkg');
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, 'run.js'), 'the real thing');
      const sub = commitSubmoduleBase();
      try {
        const r = run(
          {
            onInventoryWindow: () => {
              rmSync(join(tree(), 'deps', 'lib'), {
                recursive: true,
                force: true,
              });
              symlinkSync(outsideDir, join(tree(), 'deps', 'lib'));
            },
          },
          initSubmodules,
        );
        expect(r.available).toBe(false);
        expect(r.note).toContain('target is a DIRECTORY outside the tree');
        expect(builtTreeRecord(trustPathFor(), tree())).toBeNull();
      } finally {
        rmSync(sub, { recursive: true, force: true });
      }
    },
  );

  // 【補足】親ディレクトリがツリー外へのリンクにすり替えられたパスを経由する一覧エントリを
  // 拒否することを検証する（R6-1）。
  itWhereContainmentExists(
    'refuses a listed path reached through a parent swapped for a link out of the tree (R6-1)',
    () => {
      // The name is clean — `pkg/data/file.txt` — but between git's listing and
      // the stat, `pkg` became a link out of the tree, and `lstat` follows every
      // component but the last: the HOST file was recorded as the tree's.
      //
      // 日本語
      // 名前はきれい — `pkg/data/file.txt` — だが、git の一覧と stat の間に `pkg` がツリー外への
      // リンクになり、`lstat` は最後以外のすべての要素でリンクを辿る: 「ホスト」のファイルが
      // ツリーのものとして記録された。
      const outside = join(repo, 'outside-pkg');
      mkdirSync(join(outside, 'data'), { recursive: true });
      writeFileSync(join(outside, 'data', 'file.txt'), 'host bytes');
      const pkg = join(tree(), 'pkg');
      const swapped = join(repo, 'pkg-swapped');
      const shim = gitShim(
        'git-shim-parent',
        `for a in "$@"; do\n` +
          `  if [ "$a" = --others ] && [ ! -e '${swapped}' ]; then\n` +
          `    $REAL "$@"; st=$?\n` +
          `    touch '${swapped}'; rm -rf '${pkg}'; ln -s '${outside}' '${pkg}'\n` +
          `    exit $st\n` +
          `  fi\n` +
          `done\n` +
          `exec $REAL "$@"`,
      );
      const saved = process.env['PATH'];
      let r: BaseTreeReport;
      try {
        r = run({}, (w) => {
          mkdirSync(join(w, 'pkg', 'data'), { recursive: true });
          writeFileSync(join(w, 'pkg', 'data', 'file.txt'), 'built bytes');
          process.env['PATH'] = `${shim}:${saved}`;
          return okBuild;
        });
      } finally {
        process.env['PATH'] = saved;
      }
      expect(existsSync(swapped)).toBe(true); // the premise: the swap landed （前提: すり替えは起きた）
      expect(r.available).toBe(false);
      expect(r.note).toContain('residue could not be enumerated');
      expect(builtTreeRecord(trustPathFor(), tree())).toBeNull();
    },
  );

  // 【補足】すり替えられた親を経由するサブモジュールを決して走査しない（ホスト側を読まない）
  // ことを検証する（R6-1）。
  itWhereContainmentExists(
    'never walks a submodule reached through a parent swapped for a link out of the tree (R6-1)',
    () => {
      // The walk's own entrance, asked on the resolved path: without it the
      // host directory behind the swapped parent was READ before anything
      // refused, so what the walk touched is asserted, not only the verdict.
      //
      // 日本語
      // 走査自身の入口で、解決後のパスについて問う: それが無いと、すり替えられた親の背後にある
      // ホストのディレクトリが、何かが拒否する前に「読まれて」いた。そのため判定だけでなく、
      // 走査が何に触れたかも検証する。
      const outside = join(repo, 'outside-deps');
      mkdirSync(join(outside, 'lib'), { recursive: true });
      writeFileSync(join(outside, 'lib', 'HOST-SECRET'), 'host bytes');
      const sub = commitSubmoduleBase();
      const seen: string[] = [];
      try {
        const r = run(
          {
            onInventoryWindow: () => {
              rmSync(join(tree(), 'deps'), { recursive: true, force: true });
              symlinkSync(outside, join(tree(), 'deps'));
              fsFaults.readdirSeen = seen;
            },
          },
          initSubmodules,
        );
        fsFaults.readdirSeen = null;
        expect(r.available).toBe(false);
        expect(r.note).toContain('residue could not be enumerated');
        expect(builtTreeRecord(trustPathFor(), tree())).toBeNull();
        const hostReads = seen.filter((p) => {
          try {
            return realpathSync(p).startsWith(realpathSync(outside));
          } catch {
            return false;
          }
        });
        expect(hostReads).toEqual([]);
      } finally {
        fsFaults.readdirSeen = null;
        rmSync(sub, { recursive: true, force: true });
      }
    },
  );

  // 【補足】一度「ツリー内」と保証した親が、走査の途中でリンクにすり替えられたら拒否する
  // ことを検証する（R6-1）。fsFaults.lstatHook で最初のエントリの lstat 時にすり替える。
  itWhereContainmentExists(
    'refuses when a parent it already vouched for is swapped for a link mid-walk (R6-1)',
    () => {
      // The parent check is cached per directory, so a parent swapped for a
      // link AFTER its first answer lent "inside" to every later entry under
      // it — and `lstat` followed the link to a host file. Every cached answer
      // is asked again once the walk is done. The swap is staged on the first
      // entry's own lstat, which is exactly between the two answers.
      //
      // 日本語
      // 親のチェックはディレクトリごとにキャッシュされるので、最初の回答の「後」にリンクへ
      // すり替えられた親は、その下の後続エントリすべてに「内側」を貸してしまい — `lstat` は
      // リンクを辿ってホストのファイルに至った。走査が終わったら、キャッシュした回答をすべて
      // 問い直す。すり替えは最初のエントリ自身の lstat で起こすので、ちょうど 2 つの回答の間になる。
      const outside = join(repo, 'outside-pkg');
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, 'b.txt'), 'host bytes');
      const pkg = join(tree(), 'pkg');
      let swapped = false;
      let r: BaseTreeReport;
      try {
        r = run(
          {
            onInventoryWindow: () => {
              fsFaults.lstatHook = (p) => {
                if (!swapped && p === join(pkg, 'a.txt')) {
                  swapped = true;
                  rmSync(pkg, { recursive: true, force: true });
                  symlinkSync(outside, pkg);
                }
              };
            },
          },
          (w) => {
            mkdirSync(join(w, 'pkg'), { recursive: true });
            writeFileSync(join(w, 'pkg', 'a.txt'), 'built a');
            writeFileSync(join(w, 'pkg', 'b.txt'), 'built b');
            return okBuild;
          },
        );
      } finally {
        fsFaults.lstatHook = null;
      }
      expect(swapped).toBe(true); // the premise: the swap landed mid-walk （前提: すり替えは走査の途中で起きた）
      expect(r.available).toBe(false);
      expect(r.note).toContain('residue could not be enumerated');
      expect(builtTreeRecord(trustPathFor(), tree())).toBeNull();
    },
  );

  // 【補足】ツリー自体が走査の途中でリンクにすり替えられたら拒否することを検証する（R6-1）。
  itWhereContainmentExists(
    'refuses when the tree itself is swapped for a link mid-walk (R6-1)',
    () => {
      // A top-level entry is judged against the tree and never cached, so a
      // tree swapped for a link to a host directory mid-walk let every later
      // top-level `lstat` describe a host file. The tree is re-asked with the
      // cached parents once the walk is done.
      //
      // 日本語
      // 最上位のエントリはツリーに照らして判定され、キャッシュされないので、走査途中でホストの
      // ディレクトリへのリンクにすり替えられたツリーでは、後続の最上位の `lstat` がすべてホストの
      // ファイルを記述してしまった。走査が終わったら、キャッシュした親とともにツリーも問い直す。
      const outside = join(repo, 'outside-root');
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, 'x2.txt'), 'host bytes');
      let swapped = false;
      let r: BaseTreeReport;
      try {
        r = run(
          {
            onInventoryWindow: () => {
              fsFaults.lstatHook = (p) => {
                if (!swapped && p === join(tree(), 'x1.txt')) {
                  swapped = true;
                  renameSync(tree(), `${tree()}.moved`);
                  symlinkSync(outside, tree());
                }
              };
            },
          },
          (w) => {
            writeFileSync(join(w, 'x1.txt'), 'built 1');
            writeFileSync(join(w, 'x2.txt'), 'built 2');
            return okBuild;
          },
        );
      } finally {
        fsFaults.lstatHook = null;
      }
      expect(swapped).toBe(true); // the premise: the swap landed mid-walk （前提: すり替えは走査の途中で起きた）
      expect(r.available).toBe(false);
      expect(r.note).toContain('residue could not be enumerated');
      expect(builtTreeRecord(trustPathFor(), tree())).toBeNull();
    },
  );

  // 【補足】stat できない登録済みサブモジュールを取りこぼさず、拒否することを検証する（R6-1）。
  itWhereContainmentExists(
    'refuses a registered submodule it cannot stat, instead of dropping it (R6-1)',
    () => {
      // "Could not describe" is not "not there": only ENOENT — registered,
      // never materialised — is nothing to walk.
      // 日本語
      // 「記述できなかった」は「存在しない」ではない: 走査対象が無いと言えるのは ENOENT —
      // 登録済みだが一度も実体化されていない — だけである。
      const sub = commitSubmoduleBase();
      try {
        const r = run(
          {
            onInventoryWindow: () => {
              fsFaults.lstatFails = (p) => p === join(tree(), 'deps', 'lib');
            },
          },
          initSubmodules,
        );
        expect(r.available).toBe(false);
        expect(r.note).toContain('residue could not be enumerated');
        expect(builtTreeRecord(trustPathFor(), tree())).toBeNull();
      } finally {
        fsFaults.lstatFails = null;
        rmSync(sub, { recursive: true, force: true });
      }
    },
  );

  // 【補足】再利用チェックが追跡状態を「読めない」とき（git status の失敗）は、再ビルドせず
  // 辞退する（兄弟 shard のファイルを消さない）ことを検証する（R6-2）。
  itWhereContainmentExists(
    'declines — never rebuilds — when the reuse check cannot READ the tracked state (R6-2)',
    () => {
      // A read that fails is not evidence. It reached the arm-wide catch, whose
      // fall-through is the rebuild, and deleted the tree a sibling shard was
      // using — its file included.
      //
      // 日本語
      // 失敗した読み取りは証拠ではない。それは分岐全体を包む catch に到達し、その素通り先が
      // 再ビルドだったので、兄弟 shard が使っていたツリーを — そのファイルごと — 削除した。
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      expect(run({}, build).note).toContain('reusing it'); // the control （対照実験としての確認）
      writeFileSync(join(tree(), 'evidence.txt'), 'a sibling is using this');
      const shim = gitShim(
        'git-shim-status',
        `for a in "$@"; do\n` +
          `  if [ "$a" = --untracked-files=no ]; then\n` +
          `    echo "fatal: stubbed status failure" >&2; exit 128\n` +
          `  fi\n` +
          `done\n` +
          `exec $REAL "$@"`,
      );
      const second = withPath(shim, () => run({}, build));
      expect(second.available).toBe(false);
      expect(second.note).toContain('its tracked state could not be read');
      expect(second.note).toContain('declining to reuse or discard');
      expect(builds).toEqual([tree()]);
      expect(existsSync(join(tree(), 'evidence.txt'))).toBe(true);
    },
  );

  // 【補足】再利用チェックが HEAD を読めない場合、記録済みのツリーでも、記録を失ったこのランの
  // ツリーでも、掃除せず辞退することを検証する（R6-2）。
  itWhereContainmentExists(
    "declines when the reuse check cannot READ HEAD — on a recorded tree and on this run's unrecorded one (R6-2)",
    () => {
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      const shim = gitShim(
        'git-shim-head',
        `rp=0; hd=0\n` +
          `for a in "$@"; do\n` +
          `  [ "$a" = rev-parse ] && rp=1\n` +
          `  [ "$a" = HEAD ] && hd=1\n` +
          `done\n` +
          `if [ $rp = 1 ] && [ $hd = 1 ]; then echo "fatal: stubbed HEAD failure" >&2; exit 128; fi\n` +
          `exec $REAL "$@"`,
      );
      const recorded = withPath(shim, () => run({}, build));
      expect(recorded.available).toBe(false);
      expect(recorded.note).toContain('its HEAD could not be read');
      expect(builds).toEqual([tree()]);

      // This run's tree with its record gone: the same answer, not a sweep.
      // このランのツリーで記録が消えた場合: 掃除ではなく、同じ答え。
      dropBuiltTree(trustPathFor(), runIdentity(worktree).identity, tree());
      const unrecorded = withPath(shim, () => run({}, build));
      expect(unrecorded.available).toBe(false);
      expect(unrecorded.note).toContain('its HEAD could not be read');
      expect(builds).toEqual([tree()]);
      expect(existsSync(tree())).toBe(true);
    },
  );

  // 【補足】ロックの古さの上限が信頼できない値（NaN / Infinity）のとき、ロックを残骸と判定しない
  // ことを検証する（R6-3）。sweepStaleLock は 'fresh' を返し、runBaseTree は --timeout を咎めて辞退する。
  it('never reads a lock as a corpse on a bound nobody can vouch for (R6-3)', () => {
    // yargs coerces `--timeout 30m` to NaN, and under NaN every lock read as
    // stale — a live builder's was swept. Under Infinity no corpse ever was.
    // 日本語
    // yargs は `--timeout 30m` を NaN に変換し、NaN の下ではすべてのロックが古いと読まれた —
    // 生きているビルダーのロックが掃除された。Infinity の下では残骸が一度も掃除されなかった。
    const lock = lockPath();
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, 'stale-after-ms'), String(2 * 3600 * 1000));
    const old = Date.now() / 1000 - 45 * 60;
    utimesSync(lock, old, old);
    expect(sweepStaleLock(lock, NaN)).toBe('fresh');
    expect(existsSync(lock)).toBe(true);

    const builds: string[] = [];
    for (const timeout of [NaN, Infinity]) {
      const r = runBaseTree({
        plan: planPath || (planPath = writePlan()),
        worktree,
        timeout,
        install: true,
        build: (w) => {
          builds.push(w);
          return okBuild;
        },
      });
      expect(r.available).toBe(false);
      expect(r.note).toContain('--timeout');
    }
    expect(builds).toEqual([]);
    expect(existsSync(lock)).toBe(true);
  });

  // 【補足】リース解放時に、別プロセスが保持しているビルドロックは消さないことを検証する（R6-4）。
  it('keeps a build lock another process holds when the lease is released (R6-4)', () => {
    // The lock lives beside the trust files, and the prompt-end lease
    // finalizer — which removes the review worktree, not the base tree —
    // removed the whole directory while a builder that prompt started was
    // still running, letting a second builder in over its tree.
    //
    // 日本語
    // ロックは信頼記録ファイルの横にあり、プロンプト終了時のリース終了処理 — レビュー worktree を
    // 削除するもので、ベースツリーではない — が、そのプロンプトが開始したビルダーがまだ動いて
    // いる間にディレクトリごと削除し、2 人目のビルダーがそのツリーの上に入り込めてしまった。
    const lock = lockPath();
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, 'holder'), 'a-live-builder');
    const trustFile = join(dirname(lock), 'deadbeefdeadbeef.json');
    writeFileSync(trustFile, '{"identity":1}');

    clearReviewWorktreeLease(repo, 'pr-1');
    expect(existsSync(lock)).toBe(true);
    expect(existsSync(trustFile)).toBe(false); // the reclaim's own job, still done （回収処理本来の仕事は引き続き行われる）

    writeLease();
    const builds: string[] = [];
    const r = run({}, (w) => {
      builds.push(w);
      return okBuild;
    });
    expect(r.available).toBe(false);
    expect(r.note).toContain('another probe is building');
    expect(builds).toEqual([]);
  });

  // 【補足】ビルドロックの解放は「自分の」ロックに限ることを検証する（R6-4）。ビルド中に
  // ロックが兄弟に取り直された場合、その兄弟のロックを消さない。
  it('releases only its OWN build lock (R6-4)', () => {
    // Swept or reclaimed from under this builder and re-taken by a sibling:
    // the unconditional remove by path deleted THAT holder's live lock.
    // 日本語
    // このビルダーの下から掃除または回収され、兄弟が取り直した場合: パスによる無条件の削除は、
    // 「その」保持者の生きたロックを削除していた。
    let replaced = false;
    const r = run({}, () => {
      rmSync(lockPath(), { recursive: true, force: true });
      mkdirSync(lockPath());
      writeFileSync(join(lockPath(), 'holder'), 'a-sibling');
      replaced = true;
      return okBuild;
    });
    expect(replaced).toBe(true);
    expect(r.available).toBe(true);
    expect(readFileSync(join(lockPath(), 'holder'), 'utf8')).toBe('a-sibling');
  });

  // 【補足】問い合わせ側に原因がある失敗（解決経路上の仕込み、インストールの省略）は、
  // ラン全体で確定させない（記録は 'truncated'）ことを検証する（R4-2）。
  itWhereContainmentExists(
    'does not settle a failure the ASK explains — a plant on its path, or a skipped install (R4-2)',
    () => {
      // A step that ran and failed settles the lane for the run. Two failures
      // are facts about the ask instead: an ancestor `node_modules` inside the
      // mount on the build's resolution path (which the success path refuses
      // to certify under), and `--no-install` on a fresh checkout.
      //
      // 日本語
      // 実行されて失敗した手順は、そのランの経路を確定させる。だが 2 つの失敗は、そうではなく
      // 問い合わせについての事実である: ビルドの解決経路上にある、マウント内の祖先の
      // `node_modules`（成功経路ではその下での認証を拒否する）と、新しいチェックアウトでの
      // `--no-install` である。
      const failing = {
        ...okBuild,
        ok: false,
        build: [{ command: 'npm run build', exitCode: 1 }],
      } as unknown as BuildTestReport;
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return failing;
      };
      const planted = join(repo, '.qwen', 'tmp', 'node_modules', '.bin');
      mkdirSync(planted, { recursive: true });
      writeFileSync(join(planted, 'node'), '#!/bin/sh\nexit 1\n');

      const first = run({}, build);
      expect(first.available).toBe(false);
      expect(first.note).toContain('module resolution state');
      expect(builtTreeRecord(trustPathFor(), tree())?.state).toBe('truncated');
      expect(run({}, build).note).not.toContain('already failed');
      expect(builds).toHaveLength(2); // repaid, not settled （確定させず、やり直した）

      rmSync(join(repo, '.qwen', 'tmp', 'node_modules'), {
        recursive: true,
        force: true,
      });
      nextRun();
      const noInstall = run({ install: false }, build);
      expect(noInstall.note).toContain('--no-install');
      expect(builtTreeRecord(trustPathFor(), tree())?.state).toBe('truncated');
      expect(run({ install: false }, build).note).not.toContain(
        'already failed',
      );
      expect(builds).toHaveLength(4);
    },
  );

  // 【補足】インベントリ自身の spawn（ls-files）の前に .git ポインタを再確認することを、
  // onInventoryWindow フックで検証する（R6-5）。
  itWhereContainmentExists(
    "re-asks the pointer before the inventory's own spawns (R6-5)",
    () => {
      // The index refresh runs for up to `GIT_TIMEOUT_MS`, and the inventory's
      // `ls-files` resolve the repository through the pointer after it — so a
      // rewrite in that window was certified `ok`.
      //
      // 日本語
      // インデックス更新は最大 `GIT_TIMEOUT_MS` かかり、インベントリの `ls-files` はその後で
      // ポインタを通ってリポジトリを解決する — そのためその窓での書き換えは `ok` と認証されていた。
      const r = run(
        {
          onInventoryWindow: () => {
            plantAdminEntry(
              join(repo, '.qwen', 'tmp', '.evil-git'),
              adminEntryOf(tree()),
              tree(),
              join(repo, '.git'),
            );
          },
        },
        () => okBuild,
      );
      expect(r.available).toBe(false);
      expect(r.note).toContain('rewritten while it was being certified');
      expect(r.note).toContain('residue cannot be measured');
      expect(builtTreeRecord(trustPathFor(), tree())).toBeNull();
    },
  );

  // 【補足】ロックの古さの判定に、問い合わせ側ではなくロック「保持者」が記録した上限
  // （stale-after-ms）も使うことを検証する（R4-6）。
  it("honours the lock HOLDER's staleness bound, not only the asker's (R4-6)", () => {
    // The bound is sized from a call's budget, and a sibling's budget is not
    // the holder's: a default-budget shard swept the live lock of one started
    // with `--timeout 3600` after 30 minutes, and destroyed the tree it was
    // mid-install in.
    //
    // 日本語
    // 上限は呼び出しの予算から決まり、兄弟の予算は保持者のものではない: 既定予算の shard が、
    // `--timeout 3600` で開始したもののロックを 30 分後に掃除し、インストール途中のツリーを
    // 破壊した。
    const lock = lockPath();
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, 'stale-after-ms'), String(2 * 3600 * 1000));
    const old = Date.now() / 1000 - 45 * 60;
    utimesSync(lock, old, old);
    const builds: string[] = [];
    const r = run({}, (w) => {
      builds.push(w);
      return okBuild;
    });
    expect(r.available).toBe(false);
    expect(r.note).toContain('another probe is building');
    expect(builds).toEqual([]);
    expect(sweepStaleLock(lock, 60_000)).toBe('fresh');
  });

  // 【補足】自分が保持するロックに自身の古さの上限（stale-after-ms）を書き込むことを検証する（R4-6）。
  it('records its own staleness bound in the lock it holds (R4-6)', () => {
    let bound = '';
    const r = runBaseTree({
      plan: planPath || (planPath = writePlan()),
      worktree,
      timeout: 3600,
      install: false,
      build: () => {
        bound = readFileSync(join(lockPath(), 'stale-after-ms'), 'utf8');
        return okBuild;
      },
    });
    expect(r.available).toBe(true);
    expect(Number(bound)).toBe(2 * 3600 * 1000);
    expect(existsSync(lockPath())).toBe(false); // released with the build （ビルドとともに解放される）
  });

  // 【補足】再利用分岐の「使用中か」の判定でも、ロック保持者の上限を読むことを検証する（R4-6）。
  itWhereContainmentExists(
    "reads the HOLDER's bound on the reuse arm's busy question too (R4-6)",
    () => {
      // The R3-1 state — a builder mid-flight, its tree created and no record
      // yet — with its lock older than the asker's bound and younger than its
      // own.
      // 日本語
      // R3-1 の状態 — ビルダーが実行中で、ツリーは作られたが記録はまだ無い — で、ロックが
      // 問い合わせ側の上限より古く、保持者自身の上限より新しい場合。
      const t = tree();
      expect(run({}, () => okBuild).available).toBe(true);
      dropBuiltTree(
        baseTreeTrustPath(worktree, planPath),
        runIdentity(worktree).identity,
        t,
      );
      const lock = lockPath();
      mkdirSync(lock, { recursive: true });
      writeFileSync(join(lock, 'stale-after-ms'), String(2 * 3600 * 1000));
      const old = Date.now() / 1000 - 45 * 60;
      utimesSync(lock, old, old);
      try {
        const r = run({}, () => okBuild);
        expect(r.available).toBe(false);
        expect(r.note).toContain('another probe is building the base tree');
      } finally {
        rmSync(lock, { recursive: true, force: true });
      }
    },
  );

  // 【補足】sweepStaleLock() の 4 種類の戻り値を検証する: 存在しない → 'absent'、新しい → 'fresh'
  // （残す）、古い → 'removed'（削除）、古いが削除に失敗 → 'unremovable'（R4-7, R4-6）。
  it('sweeps a stale lock, keeps a fresh one, and touches nothing when absent (R4-7)', () => {
    // Deciding this on a "is a builder holding it" predicate makes it a
    // check-then-destroy on the hot path: that predicate answers `false` for
    // "no lock" and for "a corpse" alike, so a sibling that takes the lock
    // between the check and the remove has its LIVE lock deleted — after
    // which both shards enter the build and the opening sweep destroys the
    // tree the other is mid-`npm ci` in. The answers are the
    // distinction, and the no-op removal on an absent path is why nothing
    // downstream can see it.
    //
    // 日本語
    // これを「ビルダーが保持しているか」という述語で判断すると、ホットパス上の確認してから破棄
    // （check-then-destroy）になる: その述語は「ロックが無い」と「残骸」の両方に `false` を返すので、
    // 確認と削除の間にロックを取った兄弟は「生きた」ロックを消され — その後両 shard がビルドに入り、
    // 冒頭の掃除がもう一方が `npm ci` の最中のツリーを破壊する。答えの違いこそが区別であり、
    // 存在しないパスでの削除は何もしないので、下流の何もそれを見分けられない。
    const lock = join(repo, 'probe.lock');
    expect(sweepStaleLock(lock, 60_000)).toBe('absent');

    mkdirSync(lock);
    expect(sweepStaleLock(lock, 60_000)).toBe('fresh');
    expect(existsSync(lock)).toBe(true);

    const old = new Date(Date.now() - 3_600_000);
    utimesSync(lock, old, old);
    expect(sweepStaleLock(lock, 60_000)).toBe('removed');
    expect(existsSync(lock)).toBe(false);

    // ...and a corpse that will not delete says so, instead of answering
    // `removed` and leaving the caller's `mkdirSync` to report a live builder
    // that does not exist (R4-6).
    //
    // 日本語
    // …そして削除できない残骸はそう報告する。`removed` と答えて、呼び出し側の `mkdirSync` に
    // 存在しない生きたビルダーを報告させたりはしない（R4-6）。
    mkdirSync(lock);
    utimesSync(lock, old, old);
    fsFaults.rmFails = (p) => p === lock;
    try {
      expect(sweepStaleLock(lock, 60_000)).toBe('unremovable');
    } finally {
      fsFaults.rmFails = null;
    }
    expect(existsSync(lock)).toBe(true);
  });

  // 【補足】ツリー内には何も書き込まず、マーカー名で仕込まれたファイルも何も確定させない
  // ことを検証する。
  itWhereContainmentExists(
    'writes NOTHING into the tree, and a plant at a marker name settles nothing',
    () => {
      // The in-tree markers are gone, not demoted. Writing one was a
      // host-side write through whatever the reviewed code left at that path
      // for the minutes the containerized build held it: a symlink there
      // made it an arbitrary host-file truncate, and a FIFO made it a hang
      // inside `open(2)` that no surrounding `catch` could reach. Reading
      // one had the same two shapes.
      //
      // So: a successful build leaves no marker at all, and a file the
      // reviewed code plants at either marker's NAME is inventory like any
      // other — an unrecorded extra, which declines. It cannot settle the
      // lane, which is what the forged failed-marker used to do.
      //
      // 日本語
      // ツリー内のマーカーは格下げではなく廃止された。それを書くことは、コンテナ化された
      // ビルドが保持していた数分間にレビュー対象コードがそのパスに残したものを通した、ホスト側
      // からの書き込みだった: そこにあるシンボリックリンクは任意のホストファイルの切り詰めに
      // なり、FIFO は周囲のどの `catch` も届かない `open(2)` 内のハングになった。読み取りにも
      // 同じ 2 つの形があった。
      //
      // だから: 成功したビルドはマーカーを一切残さず、レビュー対象コードがどちらかのマーカーの
      // 「名前」で仕込むファイルは他と同じインベントリ — 記録に無い余分なもの — として扱われる。
      // それは経路を確定させられない。偽造した failed マーカーがかつて行っていたことだ。
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      expect(existsSync(join(tree, '.qwen-review-base-ok'))).toBe(false);
      expect(existsSync(join(tree, '.qwen-review-base-failed'))).toBe(false);
      // The reuse path is live before the plant — the control that tells a
      // working fence from one that declines everything.
      // 仕込みの前に再利用経路が生きていること — 機能する柵と、何でも辞退する柵を見分ける
      // 対照実験。
      expect(run({}, build).note).toContain('reusing it');

      writeFileSync(join(tree, '.qwen-review-base-failed'), `${baseSha}\n`);

      // It settles NOTHING — which is what this case exists for. It is also
      // tolerated rather than declining, because it is an ADDITION (see the
      // R1-4 case for that decision): the settled answer lives in the
      // host-side record, and a file inside the tree cannot reach it either
      // way.
      //
      // 日本語
      // 何も確定させない — このケースはそのためにある。また「追加」なので辞退ではなく許容される
      // （その判断は R1-4 のケースを参照）: 確定した答えはホスト側の記録にあり、ツリー内の
      // ファイルはどちらにせよそこに届かない。
      const second = run({}, build);
      expect(second.note).not.toContain('already failed');
      expect(second.note).toContain('reusing it');
      expect(builds).toEqual([tree]); // never settled, never swept （確定も掃除も一度もしない）
    },
  );

  // 【補足】「以前のラン」がビルドしたベースツリーは再利用せず、作り直すことを検証する
  // （未追跡の仕込みは追跡ファイルの dirt チェックでは見えないため）。
  itWhereContainmentExists(
    'does not REUSE a base tree an EARLIER RUN built, whose untracked plants the dirt check cannot see',
    () => {
      // `cleanStale` releases the review worktree and its branch but never
      // `-base`, so this tree stands into the next round with a whole
      // containerized build/test phase in between — and inside the mount the
      // reviewed code writes where it likes. What it can drop there is
      // untracked executable content, `dist/cli.js` and `node_modules/.bin/`
      // being exactly what a host-side A/B measurement runs, and
      // `--untracked-files=no` cannot see it: a blanket untracked refusal
      // would disable every correctly-built tree's reuse and bring back the
      // concurrent-shard clobber the fast path exists to prevent. So the
      // fence certifies only what this run's own trust record holds, and an
      // earlier run's record is rotated away at this run's first ask.
      //
      // 日本語
      // `cleanStale` はレビュー worktree とそのブランチは解放するが `-base` は決して解放しないので、
      // このツリーは、間にコンテナ化された build/test 段階を丸ごと挟んで次のラウンドまで残る —
      // そしてマウントの中では、レビュー対象コードは好きな場所に書き込む。そこに置けるのは未追跡の
      // 実行可能な内容で、`dist/cli.js` や `node_modules/.bin/` はまさにホスト側の A/B 測定が
      // 実行するものだが、`--untracked-files=no` ではそれが見えない: 未追跡ファイルを一律に拒否
      // すると、正しくビルドされたすべてのツリーの再利用が無効になり、高速経路が防ぐために存在する
      // 並行 shard の上書きが戻ってくる。そのため柵は、このラン自身の信頼記録が持つものだけを
      // 認証し、以前のランの記録はこのランの最初の問い合わせで切り替えて破棄する。
      const tree = baseWorktreePath(worktree);
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      expect(run({}, build).available).toBe(true);
      mkdirSync(join(tree, 'dist'), { recursive: true });
      writeFileSync(
        join(tree, 'dist', 'cli.js'),
        'planted by the reviewed build',
      );

      // The next run captures again, which mints a fresh identity host-side.
      // 次のランが再びキャプチャし、それがホスト側で新しい識別子を発行する。
      nextRun();

      const second = run({}, build);
      expect(second.note).not.toContain('reusing it');
      expect(builds).toEqual([tree, tree]);
      // The plant went with the tree it was standing in.
      // 仕込みは、それが置かれていたツリーとともに消えた。
      expect(existsSync(join(tree, 'dist', 'cli.js'))).toBe(false);
    },
  );

  // 【補足】レビュー worktree 自身の .git（gitfile）が書き換えられていたら、それを通して
  // ベースツリーを作らない（worktree add を実行しない）ことを検証する。
  itWhereContainmentExists(
    'refuses to build through a rewritten review-worktree gitfile',
    () => {
      // `worktree add` resolves the repository through the REVIEW worktree's own
      // gitfile, which lives in the directory the sandbox mounts read-write and
      // which the build/test phase already ran the PR's code against. It checks
      // files out, so it runs whatever that pointer leads to, on the host.
      //
      // 日本語
      // `worktree add` は、「レビュー」worktree 自身の gitfile を通してリポジトリを解決する。それは
      // サンドボックスが読み書き可能でマウントするディレクトリにあり、build/test 段階がすでに
      // PR のコードを実行したものだ。`worktree add` はファイルをチェックアウトするので、その
      // ポインタの先にあるものを何でもホスト上で実行してしまう。
      plantAdminEntry(
        join(repo, '.qwen', 'tmp', '.evil-git'),
        adminEntryOf(worktree),
        worktree,
        join(repo, '.git'),
      );

      const r = run();
      expect(r.available).toBe(false);
      expect(JSON.stringify(r)).toContain('review temp dir');
      // The tree was never created, which is what says the spawn never ran —
      // the note alone reads the same whichever side of it the gate fires on.
      // ツリーが一度も作られなかったことこそが、spawn が実行されなかったことを示す —
      // 注記だけでは、ゲートがその前後どちらで発火しても同じに読める。
      expect(existsSync(baseWorktreePath(worktree))).toBe(false);
    },
  );

  // 【補足】基本動作: ベースツリーは head ではなく BASE コミットを保持する兄弟 worktree として作られる。
  it('creates a sibling worktree holding the BASE commit, not the head', () => {
    const r = run();
    expect(r.available).toBe(true);
    expect(r.path).toBe(baseWorktreePath(worktree));
    expect(r.baseSha).toBe(baseSha);
    // The whole point: this tree is the code as it stood before the PR.
    // 肝心な点: このツリーは PR 以前のコードそのものである。
    expect(git(r.path!, 'rev-parse', 'HEAD')).toBe(baseSha);
    expect(existsSync(join(r.path!, 'a.txt'))).toBe(true);
  });

  // 【補足】ベースツリーはレビュー worktree の「横」（<worktree>-base）に置かれ、中には置かれない。
  it('places the base tree BESIDE the review worktree, never inside it', () => {
    // Nested, it would land in the PR's own diff and be swept with it.
    // 入れ子にすると PR 自身の diff に入り込み、それと一緒に掃除されてしまう。
    const r = run();
    expect(r.path!.startsWith(`${worktree}/`)).toBe(false);
    expect(r.path).toBe(`${worktree}-base`);
  });

  // 【補足】ビルド手順はベースツリーでだけ実行され、その結果がレポートの build に入る。
  it('builds in the base tree, and only there', () => {
    const seen: string[] = [];
    const r = run({}, (w) => {
      seen.push(w);
      return okBuild;
    });
    expect(seen).toEqual([baseWorktreePath(worktree)]);
    expect(r.build).toBe(okBuild);
  });

  // 【補足】ビルド済みのベースツリーは掃除せず再利用する（並列 shard 対策）。記録の SHA が
  // 異なる場合（ラン間の rebase）は再利用せず作り直すことも確認する。
  itWhereContainmentExists(
    'REUSES an already-built base tree instead of sweeping it (concurrent shards)',
    () => {
      // Reviewed live on this PR: N verifier shards run in parallel and all
      // resolve the same path; without the fast path, shard B's opening sweep
      // destroys the tree shard A is mid-A/B in, and A's base side reads as
      // empty output — a fabricated difference with a deterministic source tag.
      //
      // 日本語
      // この PR で実際に観察された: N 個の検証役 shard が並列に走り、すべて同じパスに解決される。
      // 高速経路が無いと、shard B の冒頭の掃除が shard A が A/B の最中のツリーを破壊し、A のベース側は
      // 空の出力と読まれる — 決定論的な出所タグ付きの、捏造された差である。
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return okBuild;
      };
      const first = run({}, build);
      expect(first.available).toBe(true);
      const second = run({}, build);
      expect(second.available).toBe(true);
      expect(second.path).toBe(first.path);
      expect(second.note).toContain('reusing');
      expect(builds).toHaveLength(1); // one install+build, not two （インストール＋ビルドは 2 回ではなく 1 回）
      // A record naming a DIFFERENT sha (a rebase between runs) does not
      // shortcut: the one disagreeing state the fence treats as evidence —
      // it falls through to the rebuild, which sweeps whatever stands there.
      //
      // 日本語
      // 「異なる」SHA を記す記録（ラン間の rebase）は近道しない: 柵が証拠として扱う唯一の食い違い
      // 状態であり — 再ビルドへ素通りし、そこにあるものを何でも掃除する。
      const trustPath = baseTreeTrustPath(worktree, planPath);
      const trust = JSON.parse(readFileSync(trustPath, 'utf8'));
      trust.trees[first.path!].baseSha = 'f'.repeat(40);
      writeFileSync(trustPath, JSON.stringify(trust));
      expect(run({}, build).note).not.toContain('reusing');
    },
  );

  // 【補足】別のプローブがビルドロックを保持している間は、掃除せず BUSY を返すことを検証する。
  it('returns BUSY instead of sweeping while another probe holds the build lock', () => {
    // Reviewed live: shard B's opening sweep deleted the tree shard A was
    // mid-`npm ci` in, and whichever finished stamped the marker for a tree
    // the other was still mutating.
    //
    // 日本語
    // 実際に観察された: shard B の冒頭の掃除が、shard A が `npm ci` の最中だったツリーを削除し、
    // 先に終わったほうが、もう一方がまだ変更中のツリーにマーカーを刻印した。
    mkdirSync(lockPath(), { recursive: true });
    const builds: string[] = [];
    const r = run({}, (w) => {
      builds.push(w);
      return okBuild;
    });
    expect(r.available).toBe(false);
    expect(r.note).toContain('another probe is building');
    expect(builds).toEqual([]); // no sweep, no build under the lock holder （ロック保持者がいる間は掃除もビルドもしない）
    rmSync(lockPath(), { recursive: true, force: true });
  });

  // 【補足】古いロック（残骸）はレビュー中ずっと BUSY を返すのではなく掃除することを検証する。
  it('sweeps a STALE lock instead of reporting busy for the whole review', () => {
    // A builder killed without its finally leaves the lock forever; 30+ min
    // old is a corpse, not a live install+build.
    // 日本語
    // finally を実行せずに殺されたビルダーはロックを永遠に残す。30 分以上古いものは残骸であって、
    // 実行中のインストール＋ビルドではない。
    const lock = lockPath();
    mkdirSync(lock, { recursive: true });
    const old = Date.now() / 1000 - 45 * 60;
    utimesSync(lock, old, old);
    const r = run();
    expect(r.available).toBe(true); // built through the corpse （残骸を越えてビルドした）
  });

  // 【補足】マウントの「中」（ツリーの横の旧位置）に仕込まれたロックには従わないことを検証する（R4-6）。
  it('takes no orders from a lock planted INSIDE the mount (R4-6)', () => {
    // Beside the tree, the lock was a direct child of the directory the
    // sandbox mounts read-write: the reviewed code could plant one to hold
    // every shard at BUSY, backdate a live one into a "corpse" a sibling
    // sweeps, or delete it outright. It lives beside the trust file now, and
    // a directory at the old name is nobody's lock.
    //
    // 日本語
    // ツリーの横にあった頃、ロックはサンドボックスが読み書き可能でマウントするディレクトリの
    // 直下にあった: レビュー対象コードは、ロックを仕込んで全 shard を BUSY で止めることも、生きた
    // ロックの日付を戻して兄弟が掃除する「残骸」にすることも、単に削除することもできた。今は
    // 信頼記録ファイルの横にあり、旧名のディレクトリは誰のロックでもない。
    mkdirSync(`${tree()}.lock`, { recursive: true });
    const builds: string[] = [];
    const r = run({}, (w) => {
      builds.push(w);
      return okBuild;
    });
    expect(r.available).toBe(true);
    expect(builds).toEqual([tree()]);
  });

  // 【補足】削除できない古いロックは、「存在しないビルダーが作業中」ではなく「削除できなかった」
  // と報告することを検証する（R4-6）。fsFaults.rmFails で削除を失敗させる。
  it('reports a stale lock it cannot remove, not a builder that does not exist (R4-6)', () => {
    const lock = lockPath();
    mkdirSync(lock, { recursive: true });
    const old = Date.now() / 1000 - 45 * 60;
    utimesSync(lock, old, old);
    const builds: string[] = [];
    fsFaults.rmFails = (p) => p === lock;
    let r: BaseTreeReport;
    try {
      r = run({}, (w) => {
        builds.push(w);
        return okBuild;
      });
    } finally {
      fsFaults.rmFails = null;
    }
    expect(r.available).toBe(false);
    expect(r.note).toContain('could not be removed');
    expect(r.note).not.toContain('another probe is building');
    expect(builds).toEqual([]);
  });

  // 【補足】呼び出し予算の 2 倍以内の古さのロックは残骸とみなさないことを検証する（R4-6）。
  it('never ages a lock into a corpse inside twice the call budget (R4-6)', () => {
    // A builder cannot outlive its whole-call budget — every install and
    // build step is bounded by what remains of it — so a lock younger than
    // twice that has a live holder. A fixed 30 minutes let a larger
    // `--timeout` age a slow honest build into a corpse a sibling swept.
    //
    // 日本語
    // ビルダーは呼び出し全体の予算より長生きできない — インストールとビルドの各手順は残り予算で
    // 制限される — ので、その 2 倍より新しいロックには生きた保持者がいる。固定の 30 分だと、大きな
    // `--timeout` の遅いが正直なビルドが残骸扱いになり、兄弟に掃除されてしまった。
    const lock = lockPath();
    mkdirSync(lock, { recursive: true });
    const old = Date.now() / 1000 - 45 * 60;
    utimesSync(lock, old, old);
    const builds: string[] = [];
    const r = runBaseTree({
      plan: planPath || (planPath = writePlan()),
      worktree,
      timeout: 3600,
      install: false,
      build: (w) => {
        builds.push(w);
        return okBuild;
      },
    });
    expect(r.available).toBe(false);
    expect(r.note).toContain('another probe is building');
    expect(builds).toEqual([]);
    expect(existsSync(lock)).toBe(true);
  });

  // 【補足】予算で打ち切られた（notBuilt がある）ビルドは利用不可だが確定させず、次の shard が
  // やり直せることを検証する。
  it('a budget-TRUNCATED build is unavailable but NOT settled — no marker either way', () => {
    // A rerun against packages the budget left unbuilt manufactures
    // "fails on base too" — but truncation says nothing about the SHA, so
    // neither marker is written and a later shard may repay and succeed.
    //
    // 日本語
    // 予算でビルドされずに残ったパッケージに対して再実行すると「ベースでも失敗する」を捏造する —
    // しかし打ち切りは SHA について何も語らないので、どちらのマーカーも書かず、後の shard は
    // やり直して成功しうる。
    const truncatedBuild = {
      ...okBuild,
      notBuilt: ['packages/a', 'packages/b'],
    } as unknown as BuildTestReport;
    const builds: string[] = [];
    const build = (w: string) => {
      builds.push(w);
      return truncatedBuild;
    };
    const first = run({}, build);
    expect(first.available).toBe(false);
    expect(first.note).toContain('not built');
    expect(first.note).toContain('packages/a');
    // No success marker and no failed marker: the next shard repays the build.
    // 成功マーカーも失敗マーカーも無い: 次の shard がビルドをやり直す。
    expect(existsSync(join(first.path!, '.qwen-review-base-ok'))).toBe(false);
    expect(existsSync(join(first.path!, '.qwen-review-base-failed'))).toBe(
      false,
    );
    const second = run({}, build);
    expect(second.available).toBe(false);
    expect(second.note).not.toContain('already failed');
    expect(builds).toHaveLength(2);
  });

  // 【補足】本当に失敗したビルドは確定した答えであり、後の shard はやり直さない（ビルドは 1 回だけ）。
  itWhereContainmentExists(
    'a FAILED build is a settled answer — later shards do not re-pay it',
    () => {
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        return failedBuild;
      };
      expect(run({}, build).available).toBe(false);
      const second = run({}, build);
      expect(second.available).toBe(false);
      expect(second.note).toContain('already failed');
      expect(builds).toHaveLength(1);
    },
  );

  // 【補足】クラッシュしたランが残した古いベースツリー（中身のあるディレクトリ）から回復できる。
  it('recovers from a stale base tree left by a crashed run', () => {
    const stale = baseWorktreePath(worktree);
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, 'junk'), 'x');
    // A non-empty directory makes `git worktree add` fail `already exists`.
    // 空でないディレクトリがあると `git worktree add` は `already exists` で失敗する。
    // 【補足】それでも available になるのは、runBaseTree が先に古いツリーを掃除してから作り直すため。
    expect(run().available).toBe(true);
  });

  // 【補足】ベースツリーがビルドできなければ利用不可。ツリーは残し、注記は PR の欠陥として読まれない文言にする。
  it('is NOT available when the base tree does not build', () => {
    const r = run({}, () => failedBuild);
    expect(r.available).toBe(false);
    // The tree is kept: a base that will not compile is worth looking at, and
    // the note must not read as a defect in the PR.
    // 日本語
    // ツリーは残す: コンパイルできないベースは見る価値があり、注記は PR の欠陥と読まれてはならない。
    expect(existsSync(r.path!)).toBe(true);
    expect(r.build).toBe(failedBuild);
    expect(r.note).toMatch(/did not build/);
    expect(r.note).toMatch(/never a finding against the PR/);
  });

  // 【補足】ビルドが何もせずに引き渡した（unsupported、build: []）場合は利用不可。
  it('is NOT available when the build handed off without building anything', () => {
    // A PR that adds a workspace package maps to no package at the merge base,
    // so runBuildTest hands off `unsupported` (ok: true, build: []). Stamping that
    // tree available would let an A/B read the missing build as a behavioural diff.
    //
    // 日本語
    // ワークスペースパッケージを追加する PR はマージベースではどのパッケージにも対応しないので、
    // runBuildTest は `unsupported`（ok: true, build: []）で引き渡す。そのツリーを利用可能と刻印すると、
    // A/B がビルドの欠落を挙動の差と読んでしまう。
    const handoff = {
      ok: true,
      toolchain: 'unsupported',
      build: [],
      note: 'handoff',
    } as unknown as BuildTestReport;
    const r = run({}, () => handoff);
    expect(r.available).toBe(false);
    expect(
      existsSync(join(baseWorktreePath(worktree), '.qwen-review-base-ok')),
    ).toBe(false);
  });

  // 【補足】npm でコンパイル対象が無かった（build: []）場合も利用不可。
  it('is NOT available when npm scoped nothing to compile', () => {
    // A docs-only diff (or a package with no build script) runs zero build commands
    // and returns ok: true with an empty build[]; that is not a built tree.
    // 日本語
    // ドキュメントだけの diff（あるいは build スクリプトの無いパッケージ）はビルドコマンドを
    // 1 つも実行せず、空の build[] で ok: true を返す。それはビルド済みツリーではない。
    const empty = {
      ok: true,
      toolchain: 'npm',
      build: [],
      note: 'nothing to build',
    } as unknown as BuildTestReport;
    expect(run({}, () => empty).available).toBe(false);
  });

  // 【補足】plan に mergeBaseSha が無ければ拒否し、ツリーを作らない。
  it('refuses when the plan carries no mergeBaseSha', () => {
    const r = run({ plan: { mergeBaseSha: undefined } });
    expect(r.available).toBe(false);
    expect(r.build).toBeNull();
    expect(r.note).toMatch(/no mergeBaseSha/);
    expect(existsSync(baseWorktreePath(worktree))).toBe(false);
  });

  // 【補足】ベースブランチを取得できなかった（baseFetchFailed）場合は、SHA が古い可能性があるので拒否する。
  it('refuses when the base branch could not be fetched — the SHA may be stale', () => {
    // An A/B against a stale base attributes the base branch's own commits to
    // this PR: the two-dot-diff error, in another shape.
    // 日本語
    // 古いベースとの A/B は、ベースブランチ自身のコミットをこの PR のせいにする: 別の形をした
    // 2 ドット diff の誤り。
    const r = run({ plan: { baseFetchFailed: true } });
    expect(r.available).toBe(false);
    expect(r.note).toMatch(/stale/);
    expect(existsSync(baseWorktreePath(worktree))).toBe(false);
  });

  // 【補足】読めない plan や存在しない worktree でも、例外を投げずに拒否の注記を返す。
  it('refuses an unreadable plan and a missing worktree without throwing', () => {
    expect(
      runBaseTree({
        plan: join(repo, 'nope.json'),
        worktree,
        timeout: 60,
        install: false,
        build: () => okBuild,
      }).note,
    ).toMatch(/cannot read the plan/);
    expect(run({ worktree: join(repo, 'no-such-tree') }).note).toMatch(
      /does not exist/,
    );
  });

  // 【補足】このリポジトリのコミットではない mergeBaseSha は（git が）拒否する。
  it('refuses a mergeBaseSha that is not a commit in this repo', () => {
    // The CAPTURE resolved this sha too, so the host-side anchor agrees and
    // the refusal under test is git's, not the anchor's — without that the
    // case would be green for the wrong reason.
    //
    // 日本語
    // この SHA はキャプチャも解決したことにするので、ホスト側のアンカーは一致し、テスト対象の
    // 拒否はアンカーではなく git のものになる — そうしないと、このケースは誤った理由で成功する。
    recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', '0'.repeat(40));
    const r = run({ plan: { mergeBaseSha: '0'.repeat(40) } });
    expect(r.available).toBe(false);
    expect(r.note).toMatch(/base worktree could not be created/);
  });

  // 【補足】環境変数 GIT_DIR が export されていても、ベースツリーの追加がそのリダイレクトに
  // 従わない（sanitizedGitEnv で除去される）ことを検証する。
  it('ignores an exported GIT_DIR redirect when adding the base tree', () => {
    // An exported GIT_DIR overrides repository discovery for every git call
    // that inherits it: the add would land in the redirected repository and
    // the A/B measure the wrong program while every check against the given
    // tree passes. The sha below IS a commit — just not of this repo.
    //
    // 日本語
    // export された GIT_DIR は、それを継承するすべての git 呼び出しのリポジトリ探索を上書きする:
    // 追加はリダイレクト先のリポジトリに入り、与えられたツリーに対するチェックはすべて通るのに
    // A/B は違うプログラムを測ってしまう。下の SHA はコミット「である」— ただしこのリポジトリのものではない。
    const foreign = mkdtempSync(join(tmpdir(), 'qwen-base-tree-foreign-'));
    try {
      git(foreign, 'init', '-q', '-b', 'main');
      git(foreign, 'config', 'user.email', 't@t.t');
      git(foreign, 'config', 'user.name', 't');
      writeFileSync(join(foreign, 'b.txt'), 'x\n');
      git(foreign, 'add', '-A');
      git(foreign, 'commit', '-qm', 'foreign');
      const foreignSha = git(foreign, 'rev-parse', 'HEAD');

      // The capture resolved the foreign sha as well, so the host-side
      // anchor agrees and what is under test is the GIT_DIR redirect.
      // キャプチャもその外部の SHA を解決したことにするので、ホスト側のアンカーは一致し、
      // テスト対象は GIT_DIR のリダイレクトになる。
      recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', foreignSha);
      process.env['GIT_DIR'] = join(foreign, '.git');
      let r: BaseTreeReport;
      try {
        r = run({ plan: { mergeBaseSha: foreignSha } });
      } finally {
        delete process.env['GIT_DIR'];
      }

      expect(r.available).toBe(false);
      expect(r.note).toMatch(/base worktree could not be created/);
      // The foreign repository gained no worktree from this call — its list
      // still holds only its own main checkout.
      // 外部リポジトリはこの呼び出しで worktree を得ていない — その一覧は依然として自身の
      // main チェックアウトだけを持つ。
      expect(git(foreign, 'worktree', 'list').split('\n')).toHaveLength(1);
    } finally {
      rmSync(foreign, { recursive: true, force: true });
    }
  });
});

// Pins the yield at the top of this file: without it the loop never reaches
// the check phase between these two tests, so the flag never flips. Armed
// with the same captured setImmediate the yield uses — immediates run FIFO,
// so the armed one fires before the yield's own.
//
// 日本語
// このファイル冒頭の制御の譲渡（yield）を固定する: それが無いと、この 2 つのテストの間で
// イベントループが check フェーズに到達せず、フラグは切り替わらない。yield が使うのと同じ
// 捕まえておいた setImmediate で仕掛ける — immediate は FIFO で実行されるので、仕掛けたほうが
// yield 自身のものより先に発火する。
// 【補足】1 つ目のテストで setImmediate のコールバックを登録し、2 つ目のテストでそれが
// 実行済みであること（＝テスト間でイベントループが回ったこと）を確かめる。
let yieldObserved = false;

it('arms a flag from a real macrotask callback', () => {
  realSetImmediate(() => {
    yieldObserved = true;
  });
});

it('observes the event loop turned between tests', () => {
  expect(yieldObserved).toBe(true);
});
