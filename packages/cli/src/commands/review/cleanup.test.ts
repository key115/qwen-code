// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

// 【補足】このファイルの役割: cleanup.ts（`qwen review cleanup <target>` サブコマンド、/review のステップ 9 の後片付け）の単体テスト。
// 主な検証対象は 2 つ:
//   1) runCleanup(): 一時ワークツリー・ブランチ参照・.qwen/tmp の付随ファイルの削除、他セッションのリース（lease）の尊重、
//      作業ディレクトリやシンボリックリンクが細工された場合の拒否、異常終了した capture-tui 用 tmux サーバーの回収、
//      診断用ファイルの保持（retention）規則、失敗時にリースを解放しないこと、など。
//   2) findUnsanctioned*(): `qwen review submit` を経由せずに PR へ書き込まれたコメント／レビューを検出する書き込み監査。
// node:fs・node:child_process・git・gh・a1 などの外部 I/O はすべて vi.mock() で差し替え、実ファイルや実リポジトリには触れない
// （例外として、削除済み cwd のテストだけは importActual で本物の fs を使う）。
// フィクスチャは POSIX 形式のパス（/repo/.qwen/tmp/…）を前提とするため、node:path も posix に固定している。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/** `gitProbe`'s answer: the split cleanup's two refusal tests steer. */
// （`gitProbe` の応答の形。分割された cleanup の 2 つの拒否テストがこの値を操作する）
type ProbeAnswer = {
  out: string | null;
  status: number | null;
  refusal: string | null;
};

/** Everything cleanup reads from an lstat result, across both of its readers:
 * the capture sweep's entry guard and post-kill identity re-check, and the
 * worktree-family symlink guard with the ancestor walk beside it.
 * `isDirectory` is optional because no cleanup path reads it — the family
 * fixtures set it to say what the entry beside the link is.
 *
 * The MOCK below returns `Partial<>` of this, and that is load-bearing. A
 * `beforeEach` that only has to say "nothing here is a symlink" is boilerplate
 * every `runCleanup` describe carries and main keeps adding more of; requiring
 * the sweep's four fields there breaks each new one at `tsc` with nothing
 * about the sweep at fault. Measured: CI went red on this branch the round a
 * fourth such describe landed (#9633), on a line no capture code touches. A
 * fixture that DOES speak for the sweep annotates the full type and keeps the
 * strict check. */
// （cleanup が lstat の結果から読むもの一式。読み手は 2 系統ある: capture スイープの入口ガードと kill 後の同一性再確認、
// そしてワークツリー群のシンボリックリンクガードとその横で行う祖先ディレクトリの走査。
// `isDirectory` は cleanup のどの経路も読まないので省略可能。ワークツリー群のフィクスチャが、リンクの横にある
// エントリが何かを示すために設定する。
// 下のモックはこの型の `Partial<>` を返し、それが重要な意味を持つ。「ここにはシンボリックリンクはない」と言うだけの
// `beforeEach` は、`runCleanup` を扱うどの describe にもある定型文で、main 側でもどんどん増える。そこにスイープ用の
// 4 フィールドを必須にすると、スイープと無関係な新しい describe が追加されるたびに `tsc` で壊れる。実測でも、
// そうした 4 つ目の describe が入った回（#9633）に、capture のコードとは関係ない行でこのブランチの CI が赤になった。
// スイープの挙動を表すフィクスチャは完全な型を注釈して、厳密な型検査を保つ。）
// 【補足】`Partial<T>` は T の全プロパティを省略可能にするユーティリティ型。Java には直接の対応がない。
type SweepEntryStat = {
  isSymbolicLink: () => boolean;
  isSocket: () => boolean;
  isDirectory?: () => boolean;
  nlink: number;
  ino: number;
  mode: number;
};

// 【補足】vi.mock() のファクトリから参照するモック関数一式。vi.mock() はファイル先頭へ巻き上げ（hoist）られるため、
// vi.hoisted() で先に作っておく必要がある。各モックの既定値は「何も存在しない（ENOENT）」で、必要なテストだけが上書きする。
const mocks = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  // The sweep resolves `tmux` on PATH before it will spawn it, and that walk
  // reads node:fs — so it has to come through this file's mock like every
  // other read, or the tests would depend on where the host installed tmux.
  // The default refuses every candidate: a describe that needs a resolvable
  // binary says so.
  // スイープ（sweep）は tmux を起動する前に PATH 上で tmux を探し、その探索は node:fs を読む。そのためほかの読み取りと同じく
  // このファイルのモックを通す必要があり、そうしないとテストがホストの tmux のインストール場所に依存してしまう。
  // 既定ではすべての候補を拒否する。解決可能な実行ファイルが必要な describe はそれを明示する。
  accessSync: vi.fn((_path: string): void => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }),
  existsSync: vi.fn((_path: string): boolean => false),
  // The path is taken because several tests dispatch on it. The default
  // answer serves BOTH lstat consumers at once: the redirect guard reads
  // isSymbolicLink/isDirectory, and the capture-server reap's entry guard
  // and post-kill identity re-check read the SweepEntryStat fields
  // (isSocket/nlink/ino/mode) — "a plain entry that is a socket" lets the
  // name-matched fixtures reach the pid probe and kill while no ancestor
  // パスを引数として受け取るのは、いくつかのテストがパスで応答を振り分けるため。既定の応答は 2 つの lstat 利用側を同時に満たす:
  // リダイレクトガードは isSymbolicLink / isDirectory を読み、capture サーバー回収の入口ガードと kill 後の同一性再確認は
  // SweepEntryStat のフィールド（isSocket / nlink / ino / mode）を読む。「ソケットである普通のエントリ」とすることで、
  // 名前が一致したフィクスチャが pid の調査と kill まで到達でき、しかもどの祖先もリダイレクトされているように見えない。
  // 【補足】mode 0o140700 は「ソケット（0o140000）＋ 所有者のみ rwx（0o700）」を表す。
  // looks redirected.
  lstatSync: vi.fn(
    (_path: string): Partial<SweepEntryStat> => ({
      isSymbolicLink: () => false,
      isDirectory: () => true,
      isSocket: () => true,
      nlink: 1,
      ino: 1,
      mode: 0o140700,
    }),
  ),
  // The return type is declared so `mockReturnValue` can take string arrays —
  // 戻り値の型を宣言しておくことで `mockReturnValue` に文字列配列を渡せる。保持（retention）のテストが一時ディレクトリの一覧を渡す。
  // the sweep-retention tests hand it the tmp-dir listing.
  readdirSync: vi.fn((_path: string): string[] => []),
  readFileSync: vi.fn((_path: string): string => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }),
  // statSync drives retention's mtime signal (runEpochMs + the per-entry
  // comparison); unmocked it hit the REAL filesystem and the signal could
  // statSync は保持判定の mtime 信号（runEpochMs と各エントリの比較）を左右する。モックしないと本物のファイルシステムを読み、
  // ここではこの信号が常に fail-open（安全でない側へ倒れる）でしか失敗しえなかった（#9259）。既定値は readFileSync と同じ fail-open の例外。
  // only ever fail open here (#9259). The default is the same fail-open
  // throw readFileSync carries.
  statSync: vi.fn((_path: string): { mtimeMs: number } => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }),
  // realpathSync is redirectedAncestor's canonicalisation probe. Unmocked it
  // hit the REAL filesystem, and on Windows each call on the '/repo/…'
  // fixture spellings — drive-relative there — re-read the spied
  // realpathSync は redirectedAncestor が正規化のために使う調査関数。モックしないと本物のファイルシステムを読み、Windows では
  // '/repo/…' のフィクスチャ表記（Windows ではドライブ相対）への各呼び出しが、win32 のドライブ解決を通じてスパイした
  // process.cwd() を読み直していた。そのため「cwd は 1 回だけ読む」ことの検証で、期待値 1 回に対して 9 回と数えられた（#11890）。
  // 既定値は statSync と同じ fail-open の例外で、すべてのフィクスチャのパスは存在しないものとして扱う。
  // process.cwd() through win32 drive resolution, so the cwd-once witness
  // counted 9 such reads against the expected 1 (#11890). The default is the
  // same fail-open throw statSync carries: every fixture path is nonexistent.
  realpathSync: vi.fn((_path: string): string => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }),
  rmSync: vi.fn(),
  writeStdoutLine: vi.fn(),
  writeStderrLine: vi.fn(),
  clearReviewWorktreeLease: vi.fn(),
  readReviewWorktreeLease: vi.fn(
    (_repositoryRoot: string, _target: string): unknown => null,
  ),
  reviewLeaseHeldByAnotherSession: vi.fn((_lease: unknown): boolean => false),
  // cleanup's two remaining git spawns go through `lib/git`'s gated wrappers:
  // cleanup に残る 2 つの git 起動は `lib/git` のゲート付きラッパーを通る。どちらも `process.cwd()` からリポジトリを解決し、
  // レビュー用一時ディレクトリの中にある起動ディレクトリは、レビュー対象のコードが別の場所を指すよう細工しうるためである。
  // both resolve their repository from `process.cwd()`, and a launch directory
  // inside a review temp dir is one the reviewed code can point elsewhere.
  git: vi.fn((..._args: string[]): string => ''),
  // The probe, not `gitOpt`/`refExists`: a launch-dir refusal has to stay
  // `gitOpt` / `refExists` ではなく probe を使う。起動ディレクトリでの拒否は、git 自身の「そのブランチはない」「削除するものはない」と
  // 区別できなければならず、下の 2 つの拒否テストが操作するのはまさにその点。`status: 0` はこれが置き換えた `refExists` の既定値で、
  // ブランチの処理は削除まで進む。
  // distinguishable from git's own "no such branch" and "nothing to prune",
  // which is what the two refusal tests below steer. `status: 0` is the
  // `refExists` default this replaces — the branch leg deletes.
  gitProbe: vi.fn(
    (..._args: string[]): ProbeAnswer => ({
      out: '',
      status: 0,
      refusal: null,
    }),
  ),
  // The parameter is declared so `mock.calls` is typed `[string][]` rather than
  // 引数を宣言しておくことで `mock.calls` の型が `[][]` ではなく `[string][]` になる。解放を求められたパスが、スイープのテストでの検証対象になる。
  // `[][]` — the paths it was asked to free are the assertion in the sweep test.
  releaseWorktree: vi.fn((_path: string) => ({
    existed: false,
    freed: false,
    reason: undefined,
  })),
  ghApiAll: vi.fn((_path: string): unknown[] => []),
  currentUser: vi.fn(() => 'reviewer'),
  setGhHost: vi.fn(),
  getGhHost: vi.fn((): string | undefined => undefined),
  // Default 'github' keeps every pre-Aone test on the gh audit path — the
  // 既定値 'github' により、Aone 対応以前のテストはすべて gh の監査経路に乗る。分岐が見えるのは、それを操作するテストだけ。
  // dispatch is only visible to tests that steer it.
  detectPlatformKind: vi.fn((): 'github' | 'aone' => 'github'),
  a1Json: vi.fn((..._args: string[]): unknown => []),
  aoneWhoamiAccount: vi.fn(() => 'reviewer'),
}));

// The fixtures below key on POSIX path literals (`/repo/.qwen/tmp/…`), but
// 下のフィクスチャは POSIX のパスリテラル（`/repo/.qwen/tmp/…`）をキーにしているが、cleanup.ts とそれが呼ぶヘルパー
// （redirectedAncestor、promptRecordDir、期限の読み取り関数）はそれらの文字列を node:path に通す。Windows では
// ドライブ文字とバックスラッシュの表記になってしまい、リテラルをキーにしたモックや検証が一致しなくなる。
// このモジュール群では POSIX の意味に固定する。POSIX のホストではこれは恒等変換になる。
// cleanup.ts and the helpers it calls (redirectedAncestor, promptRecordDir,
// the deadline readers) run those strings through node:path. On Windows that
// would spell them with a drive letter and backslashes, so no literal-keyed
// mock or assertion could ever match. Pin POSIX semantics for this module
// graph; on POSIX hosts this is the identity.
// 【補足】child_process は execFileSync だけを差し替える。名前付き import と default import の両方から同じモックが見えるよう、
// default にも同じ関数を入れている（node:fs のモックも同様）。
vi.mock('node:path', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:path')>();
  return { ...actual, ...actual.posix, default: actual.posix };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    default: { ...actual, execFileSync: mocks.execFileSync },
    execFileSync: mocks.execFileSync,
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const realpathSync = Object.assign(mocks.realpathSync, {
    native: mocks.realpathSync,
  });
  return {
    ...actual,
    default: {
      ...actual,
      accessSync: mocks.accessSync,
      existsSync: mocks.existsSync,
      lstatSync: mocks.lstatSync,
      readdirSync: mocks.readdirSync,
      readFileSync: mocks.readFileSync,
      statSync: mocks.statSync,
      realpathSync,
      rmSync: mocks.rmSync,
    },
    accessSync: mocks.accessSync,
    existsSync: mocks.existsSync,
    lstatSync: mocks.lstatSync,
    readdirSync: mocks.readdirSync,
    readFileSync: mocks.readFileSync,
    statSync: mocks.statSync,
    realpathSync,
    rmSync: mocks.rmSync,
  };
});
// 【補足】ワークツリーのリース（他の /review セッションが同じワークツリーを使用中であることを示す記録）を扱うサービスのモック。
// 既定では「リースなし」「他セッションの保持なし」を返し、削除がブロックされない状態にする。

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.writeStdoutLine,
  writeStderrLine: mocks.writeStderrLine,
}));

vi.mock('../../services/review-worktree-lease.js', () => ({
  clearReviewWorktreeLease: mocks.clearReviewWorktreeLease,
  readReviewWorktreeLease: mocks.readReviewWorktreeLease,
  // The found-at variant the holder-skip message uses: delegate to the same
  // リース所在付きの版（保持者による skip のメッセージが使う）。同じモックに委譲し、`mockReturnValueOnce` による操作や
  // 呼び出しの検証が両方に届くようにする。
  // mock so `mockReturnValueOnce` steering and call assertions reach both.
  readReviewWorktreeLeaseAt: (repositoryRoot: string, target: string) => {
    const lease = mocks.readReviewWorktreeLease(repositoryRoot, target);
    return lease
      ? {
          lease,
          path: `/qwen-home/review-state/repository-hash/qwen-review-lease-${target}.json`,
        }
      : null;
  },
  reviewLeaseHeldByAnotherSession: mocks.reviewLeaseHeldByAnotherSession,
  reviewLeasePath: (_repositoryRoot: string, target: string) =>
    `/qwen-home/review-state/repository-hash/qwen-review-lease-${target}.json`,
  isReviewLeaseFile: (fileName: string) =>
    /^qwen-review-lease-pr-\d+\.json$/.test(fileName),
}));

vi.mock('./lib/git.js', () => ({
  releaseWorktree: mocks.releaseWorktree,
  git: mocks.git,
  gitProbe: mocks.gitProbe,
}));

vi.mock('./lib/gh.js', () => ({
  ghApiAll: mocks.ghApiAll,
  currentUser: mocks.currentUser,
  setGhHost: mocks.setGhHost,
  getGhHost: mocks.getGhHost,
}));

// The audit's platform dispatch — steered per test; the registry's real
// 監査のプラットフォーム判定。テストごとに操作する。レジストリの本物の判定は git の remote を調べるが、vitest 環境にはそれが存在しない。
// detection probes git remotes, which do not exist under vitest.
vi.mock('./lib/platform/registry.js', () => ({
  detectPlatformKind: mocks.detectPlatformKind,
}));

// The a1 seams — mocked so no test reaches a real `a1` (a platform query is
// a1 の接点。テストが本物の `a1` に到達しないようにモックする（プラットフォームへの問い合わせはテストのフィクスチャにならない）。
// never a test fixture).
vi.mock('./lib/platform/aone-client.js', () => ({
  a1Json: mocks.a1Json,
  aoneWhoamiAccount: mocks.aoneWhoamiAccount,
}));
// 【補足】パス計算は本物を使いつつ、ワークツリー・ブランチ名・一時ディレクトリの場所を固定値（/repo/.qwen/tmp 配下）に差し替える。
// これにより各テストの期待値をリテラルで書ける。

vi.mock('./lib/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/paths.js')>();
  return {
    ...actual,
    worktreePath: (prNumber: string) => `/repo/.qwen/tmp/review-pr-${prNumber}`,
    probeWorktreePath: (path: string) => `${path}-probe`,
    baseWorktreePath: (path: string) => `${path}-base`,
    scratchWorktreePrefix: (path: string) => `${path}-scratch-`,
    reviewBranch: (prNumber: string) => `qwen-review/pr-${prNumber}`,
    LEASE_PREFIX: 'qwen-review-lease-',
    REVIEW_TMP_DIR: '/repo/.qwen/tmp',
    tmpFile: (target: string, suffix: string) =>
      `/repo/.qwen/tmp/qwen-review-${target}-${suffix}`,
    tmpPrefix: (target: string) => `qwen-review-${target}-`,
  };
});

import {
  findUnsanctionedAoneComments,
  findUnsanctionedIssueComments,
  findUnsanctionedReviews,
  runCleanup,
  type RawAoneComment,
  type RawIssueComment,
  type RawReview,
} from './cleanup.js';
import { captureServerName } from './lib/tui-capture.js';

// The deleted-cwd witness creates and removes a REAL directory, but node:fs
// is mocked module-wide above — reach the real module through importActual.
// 削除済み cwd を検証するテストは本物のディレクトリを作って消すが、node:fs は上でモジュール全体をモックしている。
// そのため importActual で本物のモジュールを取得する。
const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');

// 【補足】runCleanup() 本体の振る舞いを検証する最大の describe。beforeEach ではモックの実装を毎回既定値に戻す
// （vi.clearAllMocks() は呼び出し履歴しか消さないため、前のテストが設定した実装が次のテストに漏れるのを防ぐ）。
describe('runCleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // `clearAllMocks` clears calls, not implementations: a `mockReturnValue`
    // set in one test would otherwise decide what the next one's directory
    // sweep sees.
    // `clearAllMocks` が消すのは呼び出し記録で、実装は消さない。そうしないと、あるテストで設定した `mockReturnValue` が
    // 次のテストのディレクトリスイープの結果を決めてしまう。
    mocks.readdirSync.mockReturnValue([]);
    mocks.existsSync.mockReturnValue(false);
    // Implementations survive clearAllMocks — restore the fail-open throw
    // so one retention test's mtimes cannot leak into the next test. The
    // readFileSync default is the same story (#9272): a leaked
    // marker-returning implementation short-circuits the retention `||`
    // on the marker signal, and the mtime/plan-missing branches under
    // test never even evaluate.
    // 実装は clearAllMocks の後も残る。fail-open の例外に戻して、ある保持テストの mtime が次のテストに漏れないようにする。
    // readFileSync の既定値も同じ事情（#9272）: 目印を返す実装が漏れると、目印の信号で保持判定の `||` が短絡評価され、
    // テスト対象の mtime や plan-missing の分岐がそもそも評価されない。
    mocks.statSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    mocks.accessSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    mocks.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    mocks.realpathSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    // Same leak class for the listing (#9272): the retention tests install
    // path-dependent implementations, and a later test reading the declared
    // `[]` default would otherwise inherit them.
    // 一覧についても同じ種類の漏れがある（#9272）。保持テストはパスに依存する実装を設定するので、後のテストが宣言上の既定値 `[]` を
    // 読むつもりでもそれを引き継いでしまう。
    mocks.readdirSync.mockImplementation((_path: string): string[] => []);
    mocks.lstatSync.mockImplementation(
      (_path: string): SweepEntryStat => ({
        isSymbolicLink: () => false,
        isSocket: () => true,
        nlink: 1,
        ino: 1,
        mode: 0o140700,
      }),
    );
    // Implementations survive clearAllMocks, and both refusal tests below
    // install one: restore the branch-exists / no-prune-failure default.
    // 実装は clearAllMocks の後も残り、下の 2 つの拒否テストはどちらも実装を設定する。「ブランチが存在し、prune も失敗しない」既定値に戻す。
    mocks.gitProbe.mockReturnValue({ out: '', status: 0, refusal: null });
    mocks.releaseWorktree.mockReturnValue({
      existed: false,
      freed: false,
      reason: undefined,
    });
    // clearAllMocks keeps implementations a prior test set — drop them so a
    // throwing rmSync cannot leak into tests that expect deletion to work.
    // clearAllMocks は前のテストが設定した実装を残すので、ここで捨てる。例外を投げる rmSync が、削除の成功を前提とするテストに漏れないようにする。
    mocks.rmSync.mockReset();
  });

  it('spares THIS run\u2019s stop sidecar, sweeps a foreign one', () => {
    // The PR stop path writes the sidecar and runs cleanup in the same
    // breath, and the parent's first poll is up to 250 ms away — swept
    // here, no reader could ever observe the decision and a decided round
    // exited 1 (human review on #9659). Kept only under a matching runId;
    // foreign or unstamped residue sweeps as before.
    // PR の停止経路はサイドカー（stop.json）を書いた直後に cleanup を実行し、親プロセスが最初にポーリングするのは最大 250 ms 後になる。
    // ここで削除されると、その判断を読める者がおらず、決定済みのラウンドが終了コード 1 で終わっていた（#9659 での人によるレビュー）。
    // runId が一致する場合だけ残し、他の実行や刻印のない残骸はこれまでどおり削除する。
    // 【補足】検証手順: run-A として cleanup すると run-A の stop.json は残り、run-B として cleanup すると同じファイルが削除される。
    // 環境変数は finally で元に戻し、他のテストに影響させない。
    const prev = process.env['QWEN_REVIEW_RUN_ID'];
    process.env['QWEN_REVIEW_RUN_ID'] = 'run-A';
    try {
      mocks.existsSync.mockReturnValue(true);
      mocks.readdirSync.mockImplementation((p: string): string[] =>
        String(p).endsWith('tmp') ? ['qwen-review-pr-9-stop.json'] : [],
      );
      mocks.readFileSync.mockImplementation((p: string) => {
        if (String(p).endsWith('qwen-review-pr-9-stop.json')) {
          return JSON.stringify({ reason: 'up-to-date', runId: 'run-A' });
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      runCleanup('pr-9');
      expect(mocks.rmSync).not.toHaveBeenCalledWith(
        expect.stringContaining('qwen-review-pr-9-stop.json'),
        expect.anything(),
      );

      mocks.rmSync.mockClear();
      process.env['QWEN_REVIEW_RUN_ID'] = 'run-B';
      runCleanup('pr-9');
      expect(mocks.rmSync).toHaveBeenCalledWith(
        expect.stringContaining('qwen-review-pr-9-stop.json'),
        expect.anything(),
      );
    } finally {
      if (prev === undefined) delete process.env['QWEN_REVIEW_RUN_ID'];
      else process.env['QWEN_REVIEW_RUN_ID'] = prev;
    }
  });

  it('refuses the bare `pr` target — its prefix engulfs every PR family', () => {
    // R20-4 follow-up: `tmpPrefix('pr')` is `qwen-review-pr-`, a strict
    // prefix of EVERY PR round's family, and the lease guard lives inside
    // the `pr-<n>` branch a bare `pr` never enters — one `cleanup pr` swept
    // every PR's artifacts at once, unguarded. A repo-root file literally
    // named `pr` derives exactly this token.
    // R20-4 の追加対応: `tmpPrefix('pr')` は `qwen-review-pr-` で、すべての PR ラウンドのファイル群の厳密な接頭辞になる。
    // しかもリースのガードは `pr-<n>` の分岐の中にあり、素の `pr` はそこに入らない。そのため `cleanup pr` 1 回で、
    // すべての PR の成果物がガードなしに一度に削除されていた。リポジトリのルートに `pr` という名前のファイルがあると、まさにこのトークンが導かれる。
    runCleanup('pr');
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    expect(mocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('Refusing to clean target "pr"'),
    );
    expect(mocks.rmSync).not.toHaveBeenCalled();
    // The numbered form is untouched.
    // 番号付きの形式には影響しない。
    expect(() => runCleanup('pr-123')).not.toThrow();
  });

  it.skipIf(process.platform === 'win32')(
    'degrades instead of throwing when the process cwd is deleted out from under it',
    () => {
      // Gated off Windows (R28-9): the fixture deletes the process's own
      // cwd, which Windows forbids — the rmSync throws ERROR_ACCESS_DENIED
      // before any assertion, and the uv_cwd shape under test cannot be
      // produced there at all.
      // R19-4 (cleanup half): `redirectedAncestor`'s default stop reads
      // process.cwd() in the CALLER's frame, outside the walk's own try, and
      // REVIEW_TMP_DIR is a relative spelling — a launch directory deleted out
      // from under the process (an operator `rm -rf` mid-review, the nested
      // geometry) threw uv_cwd out of runCleanup before any degradation could
      // run. With no live cwd the relative root cannot be resolved at all, so
      // the sweep refuses with an explanation instead.
      // Windows では実行しない（R28-9）: このフィクスチャはプロセス自身の cwd を削除するが、Windows はそれを禁止している。
      // rmSync が検証前に ERROR_ACCESS_DENIED を投げ、検証したい uv_cwd の状態をそもそも作れない。
      // R19-4（cleanup 側）: `redirectedAncestor` の既定の停止位置は、走査自身の try の外側、呼び出し元のフレームで process.cwd() を読む。
      // また REVIEW_TMP_DIR は相対パスの表記である。そのため、起動ディレクトリがプロセスの足元から消されると（レビュー中に運用者が
      // `rm -rf` した、入れ子構成など）、縮退処理が動く前に uv_cwd の例外が runCleanup の外へ出ていた。
      // 有効な cwd がなければ相対のルートはそもそも解決できないので、スイープは説明付きで拒否する。
      // 【補足】`it.skipIf(条件)` は条件が真のときにテストをスキップする vitest の API。
      const anchor = process.cwd();
      const gone = realFs.mkdtempSync(join(tmpdir(), 'cleanup-deleted-cwd-'));
      process.chdir(gone);
      try {
        realFs.rmSync(gone, { recursive: true, force: true });
        // The precondition, asserted rather than assumed: this is the throw the
        // default stopAt used to let escape (the same shape the gitProbe
        // witness pins in lib/git.integration.test.ts).
        // 前提条件を仮定せず検証する: これは既定の stopAt がかつて外へ漏らしていた例外である
        // （lib/git.integration.test.ts で gitProbe の検証が固定しているのと同じ形）。
        expect(process.cwd).toThrow(/uv_cwd/);

        expect(() => runCleanup('pr-123')).not.toThrow();
        expect(mocks.writeStderrLine).toHaveBeenCalledWith(
          expect.stringContaining('working directory no longer exists'),
        );
        expect(process.exitCode).toBe(1);
        // Nothing was swept from inside a root that cannot be resolved.
        // 解決できないルートの中からは何も削除していない。
        expect(mocks.rmSync).not.toHaveBeenCalled();
        expect(mocks.releaseWorktree).not.toHaveBeenCalled();
      } finally {
        process.chdir(anchor);
        process.exitCode = 0;
      }
    },
  );

  it('reads process.cwd() ONCE per run — the entry capture — and never downstream (R30-6)', () => {
    // The mid-run half of the deleted-cwd class: the entry guard covers a cwd
    // already gone, but `scratchWorktreesOf` used to read the cwd again later
    // (`resolve(worktree)` against it, `redirectedAncestor`'s default stop),
    // so a deletion AFTER the capture still threw uv_cwd out of the sweep.
    // Both now anchor at the captured root. The call-count is the pin: any
    // downstream cwd read returns this to red.
    //
    // The cwd is pinned to the fixture root instead of skipping this on
    // Windows. This file mocks `node:path` to posix, and a real Windows cwd
    // (`C:\…`) is not posix-absolute, so every downstream `resolve()` re-read
    // `process.cwd()` and the count came back 16 against an expected 1. That
    // is an artifact of the module-level posix mock, not of production, which
    // uses win32 semantics on Windows and has exactly one live `process.cwd()`
    // (`cleanup.ts:754`) with no platform branch. A posix-absolute cwd makes
    // the count platform-independent, so the witness runs on every lane.
    //
    // The second leg of the same artifact (#11890): `redirectedAncestor`'s
    // canonicalisation probes go through the real `realpathSync`, and on
    // Windows each one re-resolves the drive-relative '/repo/…' spellings
    // through win32 path resolution, which reads `process.cwd()` for the
    // drive — 9 reads across the run's three ancestor walks, counted against
    // the expected 1. `realpathSync` is mocked above with the same
    // fail-open ENOENT those probes always met here, so no fs internal
    // reaches the spy.
    // cwd 削除の問題のうち実行途中で起きる側。入口のガードはすでに消えている cwd を扱うが、`scratchWorktreesOf` は以前、
    // 後で再び cwd を読んでいた（それを基準にした `resolve(worktree)`、`redirectedAncestor` の既定の停止位置）。
    // そのため取得後に削除されると、やはり uv_cwd の例外がスイープの外へ出た。現在はどちらも取得済みのルートを基準にする。
    // 呼び出し回数がこの検証の要で、下流で cwd を読むコードが入ればテストが赤に戻る。
    // Windows でこのテストをスキップする代わりに、cwd をフィクスチャのルートに固定している。このファイルは `node:path` を posix に
    // モックしており、実際の Windows の cwd（`C:\…`）は posix の絶対パスではないので、下流の `resolve()` のたびに
    // `process.cwd()` が読み直され、期待値 1 に対して 16 回となった。これはモジュール単位の posix モックによる副作用であり、
    // 本番コードの問題ではない。本番は Windows では win32 の意味論を使い、有効な `process.cwd()` 呼び出しは
    // ちょうど 1 か所（`cleanup.ts:754`）でプラットフォーム分岐もない。posix の絶対パスの cwd にすれば回数が
    // プラットフォームに依存しなくなり、この検証をすべての環境で実行できる。
    // 同じ副作用のもう一方（#11890）: `redirectedAncestor` の正規化の調査は本物の `realpathSync` を通り、Windows では
    // ドライブ相対の '/repo/…' 表記を win32 のパス解決で解決し直すたびに、ドライブを知るため `process.cwd()` を読む。
    // 1 回の実行での 3 回の祖先走査で計 9 回となり、期待値 1 に対して数えられていた。上で `realpathSync` を、
    // ここでこれらの調査が常に受けていたのと同じ fail-open の ENOENT でモックしたので、fs の内部からスパイへ到達することはない。
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue('/repo');
    try {
      runCleanup('pr-123');
      expect(cwdSpy).toHaveBeenCalledTimes(1);
    } finally {
      cwdSpy.mockRestore();
    }
  });

  // 【補足】ここから数件は「ブランチ削除が失敗・拒否・判定不能なら、ワークツリーのリースを解放しない」ことの検証。
  // 後片付けが不完全なままリースを解放すると、次のレビューが残骸の上で始まってしまうため。
  it('keeps the lease when branch deletion fails', () => {
    // Once, because this suite's mocks keep their implementations across tests
    // and each one sets what it needs: a standing throw here would fail every
    // later branch delete and hold the lease for the wrong reason.
    // 1 回だけ（Once）にするのは、このスイートのモックはテスト間で実装を保持し、各テストが必要なものを設定するため。
    // 常に例外を投げる設定にすると、後のすべてのブランチ削除が失敗し、誤った理由でリースが保持されてしまう。
    mocks.git.mockImplementationOnce(() => {
      throw new Error('branch is locked');
    });

    runCleanup('pr-123');

    // The throwing wrapper, which carries the sanitized env and the launch-dir
    // gate the direct spawn had neither of.
    // 例外を投げるラッパー。直接の起動にはなかった、無害化した環境変数と起動ディレクトリのゲートを備えている。
    expect(mocks.git).toHaveBeenCalledWith(
      'branch',
      '-D',
      'qwen-review/pr-123',
    );
    expect(mocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('Failed to delete branch qwen-review/pr-123'),
    );
    expect(mocks.clearReviewWorktreeLease).not.toHaveBeenCalled();
  });

  it('keeps the lease when the branch leg is REFUSED, not merely absent', () => {
    // `refExists` answered a launch-dir refusal as "no such branch", so this
    // leg was skipped before `git` was ever reached: nothing on stderr, no
    // `failedDestruction`, the lease released and "Nothing to clean" printed
    // over a branch and a registration that both survived — the next
    // `worktree add` at the fixed path then fails "missing but already
    // registered" with nobody told why. The probe keeps the two apart.
    // `refExists` は起動ディレクトリでの拒否を「そのブランチはない」と答えていたため、この処理は `git` に到達する前に省略されていた。
    // stderr には何も出ず、`failedDestruction` も立たず、リースは解放され、ブランチと登録がどちらも残っているのに
    // 「Nothing to clean」と表示された。その結果、次の固定パスでの `worktree add` が「missing but already registered」で
    // 失敗し、誰にも理由が伝わらなかった。probe はこの 2 つを区別する。
    mocks.gitProbe.mockImplementation(
      (...args: string[]): ProbeAnswer =>
        args[0] === 'rev-parse'
          ? { out: null, status: null, refusal: 'POISONED LAUNCH DIR' }
          : { out: '', status: 0, refusal: null },
    );

    runCleanup('pr-123');

    expect(mocks.git).not.toHaveBeenCalledWith(
      'branch',
      '-D',
      'qwen-review/pr-123',
    );
    expect(mocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to delete branch qwen-review/pr-123: git could not run from this directory',
      ),
    );
    expect(mocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('POISONED LAUNCH DIR'),
    );
    expect(mocks.clearReviewWorktreeLease).not.toHaveBeenCalled();
  });

  it('keeps the lease when the branch probe answers a fatal, not absence (exit 128)', () => {
    // R19-1: with `--verify --quiet`, exit 1 is the ONLY genuine "no such
    // branch". A 128 fatal (a corrupt .git) is a non-answer, and the leg used
    // to read every non-refusal failure as absence: the delete was silently
    // skipped, `failedDestruction` never set, the lease released, and
    // "Nothing to clean" printed over a surviving branch.
    // R19-1: `--verify --quiet` では、終了コード 1 だけが本当の「そのブランチはない」である。128 の致命的エラー（壊れた .git）は
    // 答えになっておらず、以前はこの処理が拒否以外のすべての失敗を「存在しない」と読んでいた。その結果、削除は黙って省略され、
    // `failedDestruction` は立たず、リースは解放され、ブランチが残っているのに「Nothing to clean」と表示された。
    mocks.gitProbe.mockImplementation(
      (...args: string[]): ProbeAnswer =>
        args[0] === 'rev-parse'
          ? { out: null, status: 128, refusal: null }
          : { out: '', status: 0, refusal: null },
    );

    runCleanup('pr-123');

    expect(mocks.git).not.toHaveBeenCalledWith(
      'branch',
      '-D',
      'qwen-review/pr-123',
    );
    expect(mocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to delete branch qwen-review/pr-123: git could not answer whether it exists (exit 128)',
      ),
    );
    expect(mocks.clearReviewWorktreeLease).not.toHaveBeenCalled();
    // The success report over a destruction that never ran.
    // 実行されていない破棄に対する成功報告（が出ないこと）。
    expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
      expect.stringContaining('Nothing to clean'),
    );
  });

  it('keeps the lease when the branch probe could not run at all (status null)', () => {
    // R19-1's third shape: spawn ENOENT or the 120s timeout kill answers
    // `{out: null, status: null, refusal: null}` — "the command could not be
    // run at all" — which the leg read as absence exactly like the 128.
    // R19-1 の 3 つ目の形: 起動時の ENOENT や 120 秒のタイムアウトによる kill は `{out: null, status: null, refusal: null}`
    // （「コマンドをまったく実行できなかった」）を返し、この処理はそれを 128 と同じく「存在しない」と読んでいた。
    mocks.gitProbe.mockImplementation(
      (...args: string[]): ProbeAnswer =>
        args[0] === 'rev-parse'
          ? { out: null, status: null, refusal: null }
          : { out: '', status: 0, refusal: null },
    );

    runCleanup('pr-123');

    expect(mocks.git).not.toHaveBeenCalledWith(
      'branch',
      '-D',
      'qwen-review/pr-123',
    );
    expect(mocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to delete branch qwen-review/pr-123: git could not answer whether it exists (exit null)',
      ),
    );
    expect(mocks.clearReviewWorktreeLease).not.toHaveBeenCalled();
    expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
      expect.stringContaining('Nothing to clean'),
    );
  });

  it('treats exit 1 from the branch probe as genuine absence — silently', () => {
    // The idempotency contract at the top of cleanup.ts: missing branches are
    // silent OK. Only OTHER non-zero/null statuses are non-answers.
    // cleanup.ts 冒頭の冪等性（idempotency）の約束: ブランチがないことは黙って成功とする。
    // 「答えになっていない」のは、それ以外の非 0 / null の状態だけ。
    // 【補足】ここでは exit 1 を本当の「なし」とみなし、エラー出力なし・リース解放・「Nothing to clean」表示になることを確認する。
    mocks.gitProbe.mockImplementation(
      (...args: string[]): ProbeAnswer =>
        args[0] === 'rev-parse'
          ? { out: null, status: 1, refusal: null }
          : { out: '', status: 0, refusal: null },
    );

    runCleanup('pr-123');

    expect(mocks.git).not.toHaveBeenCalledWith(
      'branch',
      '-D',
      'qwen-review/pr-123',
    );
    expect(mocks.writeStderrLine).not.toHaveBeenCalledWith(
      expect.stringContaining('branch'),
    );
    expect(mocks.clearReviewWorktreeLease).toHaveBeenCalledWith(
      process.cwd(),
      'pr-123',
    );
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      'Nothing to clean for target "pr-123".',
    );
  });

  it('keeps the lease when the symlink arm cannot prune', () => {
    // The same collapse one call earlier: `pruneWorktrees()` answered null for
    // "refused" and for "nothing to prune" alike, so the arm announced
    // `Removed … link` and released the lease while the registration the prune
    // was there to clear survived. A genuine prune failure stays swallowed —
    // it must not mask the error that got us here — but a refusal is the one
    // cause a user can act on, so it is reported and holds the lease.
    // 1 つ前の呼び出しでも同じ取り違えがあった: `pruneWorktrees()` は「拒否された」と「prune するものがない」の両方に null を返したため、
    // この分岐は `Removed … link` と告げてリースを解放し、prune で消すはずだった登録が残った。本当の prune の失敗は引き続き握りつぶす
    // （ここに至った元のエラーを覆い隠してはならないため）。ただし拒否は利用者が対処できる唯一の原因なので、報告してリースを保持する。
    // 【補足】フィクスチャ: ワークツリーのパス（review-pr-123）がシンボリックリンクに見えるよう lstat を設定し、
    // `git worktree prune` の probe だけが起動ディレクトリの拒否を返すようにしている。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    mocks.lstatSync.mockImplementation(((p: string) => ({
      isSymbolicLink: () => String(p).includes('review-pr-123'),
      isDirectory: () => !String(p).includes('review-pr-123'),
    })) as unknown as () => {
      isSymbolicLink: () => boolean;
      isDirectory: () => boolean;
    });
    mocks.gitProbe.mockImplementation(
      (...args: string[]): ProbeAnswer =>
        args[0] === 'worktree'
          ? { out: null, status: null, refusal: 'POISONED LAUNCH DIR' }
          : { out: '', status: 0, refusal: null },
    );

    runCleanup('pr-123');

    // The link IS gone, so the announcement stays true — the stderr line is
    // about the registration behind it, not about the unlink.
    // リンク自体は消えているので、その告知は正しいまま。stderr の行はリンクの削除ではなく、その裏の登録についてのもの。
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining('Removed worktree link'),
    );
    expect(mocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('Failed to prune after removing worktree link'),
    );
    expect(mocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('POISONED LAUNCH DIR'),
    );
    expect(mocks.clearReviewWorktreeLease).not.toHaveBeenCalled();
  });

  it('keeps the lease when the symlink arm cannot even ASK git to prune (R23-8)', () => {
    // The probe's third shape — `{out: null, status: null, refusal: null}`,
    // "the command could not be run at all" — used to read as a successful
    // prune: the arm announced `Removed … link`, wrote no stderr line, and
    // released the lease over a registration git never swept, so the next
    // `worktree add` met "missing but already registered" with nobody told
    // why. Only a genuine non-zero exit stays swallowed. Removing the
    // `status === null` arm in pruneWorktrees turns this red.
    // probe の 3 つ目の形 `{out: null, status: null, refusal: null}`（「コマンドをまったく実行できなかった」）は、以前は
    // prune の成功と読まれていた。この分岐は `Removed … link` と告げ、stderr に何も書かず、git が一度も掃除していない登録を残したまま
    // リースを解放した。そのため次の `worktree add` が「missing but already registered」に当たり、誰にも理由が伝わらなかった。
    // 握りつぶすのは本当の非 0 終了だけ。pruneWorktrees の `status === null` の分岐を消すとこのテストは赤になる。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    mocks.lstatSync.mockImplementation(((p: string) => ({
      isSymbolicLink: () => String(p).includes('review-pr-123'),
      isDirectory: () => !String(p).includes('review-pr-123'),
    })) as unknown as () => {
      isSymbolicLink: () => boolean;
      isDirectory: () => boolean;
    });
    mocks.gitProbe.mockImplementation(
      (...args: string[]): ProbeAnswer =>
        args[0] === 'worktree'
          ? { out: null, status: null, refusal: null }
          : { out: '', status: 0, refusal: null },
    );

    runCleanup('pr-123');

    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining('Removed worktree link'),
    );
    expect(mocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('Failed to prune after removing worktree link'),
    );
    expect(mocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('could not be run at all'),
    );
    expect(mocks.clearReviewWorktreeLease).not.toHaveBeenCalled();
  });

  // 【補足】正常系: 後片付けがすべて成功したら、リポジトリのルート（cwd）と対象を指定してリースを解放する。
  it('clears the lease when cleanup succeeds', () => {
    mocks.execFileSync.mockReturnValue(Buffer.from(''));

    runCleanup('pr-123');

    expect(mocks.clearReviewWorktreeLease).toHaveBeenCalledWith(
      process.cwd(),
      'pr-123',
    );
  });

  it('clears the lease when only a side file fails to delete', () => {
    // The lease guards the worktree and branch, not side files: once those
    // are freed, a residue a later sweep retries must not keep the lock held
    // — a leftover lease refuses every later fetch-pr of this PR and skips
    // every later cleanup, and nothing sweeps it automatically.
    // リースが守るのはワークツリーとブランチで、付随ファイルではない。それらが解放された後は、後のスイープで再試行される残骸のために
    // ロックを保持し続けてはならない。残ったリースはこの PR に対する以後のすべての fetch-pr を拒否し、以後のすべての cleanup を
    // スキップさせ、しかも自動で掃除するものは何もない。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    mocks.existsSync.mockReturnValue(true);
    mocks.readdirSync.mockReturnValue(['qwen-review-pr-123-diff.txt']);
    mocks.rmSync.mockImplementation(() => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    });

    runCleanup('pr-123');

    expect(mocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('Failed to remove'),
    );
    expect(mocks.clearReviewWorktreeLease).toHaveBeenCalledWith(
      process.cwd(),
      'pr-123',
    );
  });

  it('skips the whole target when another session holds the lease (#9205)', () => {
    // The incident shape: session B cleans up while session A is mid-review.
    // Nothing of A's may be touched — worktree, siblings, branch, side files,
    // audit window, or the lease itself.
    // 事故の形: セッション A がレビュー中に、セッション B が後片付けを行う。A のものは何ひとつ触れてはならない
    // （ワークツリー、兄弟ワークツリー、ブランチ、付随ファイル、監査の時間窓、リースそのもの）。
    const lease = {
      sessionId: 'session-a',
      promptId: 'prompt-a',
      target: 'pr-123',
      repositoryRoot: '/repo',
      worktreePath: '/repo/.qwen/tmp/review-pr-123',
      branch: 'qwen-review/pr-123',
    };
    mocks.readReviewWorktreeLease.mockReturnValueOnce(lease);
    mocks.reviewLeaseHeldByAnotherSession.mockImplementationOnce(
      (l: unknown) => l === lease,
    );
    // Populate the tmp dir so the per-target side-file sweep actually runs
    // once past the skip gate: a refactor that moves the sweep above the
    // gate would reach for the holder's side files and trip the
    // rmSync-not-called assertion below.
    // 一時ディレクトリにファイルを置き、対象ごとの付随ファイルのスイープが skip のゲートを越えたら実際に動くようにする。
    // スイープをゲートより上に移すリファクタリングをすると、保持者の付随ファイルに手を出し、下の rmSync 未呼び出しの検証に引っかかる。
    mocks.existsSync.mockReturnValue(true);
    mocks.readdirSync.mockReturnValue(['qwen-review-pr-123-diff.txt']);

    runCleanup('pr-123');

    // The skip must key on THIS target's lease: mockReturnValueOnce is
    // argument-blind, so an unwired read consults another PR's lease.
    // skip の判定はこの対象のリースをキーにしなければならない。mockReturnValueOnce は引数を見ないので、配線を誤った読み取りは
    // 別の PR のリースを参照してしまう。
    expect(mocks.readReviewWorktreeLease).toHaveBeenCalledWith(
      process.cwd(),
      'pr-123',
    );
    expect(mocks.releaseWorktree).not.toHaveBeenCalled();
    expect(mocks.execFileSync).not.toHaveBeenCalled();
    expect(mocks.rmSync).not.toHaveBeenCalled();
    expect(mocks.ghApiAll).not.toHaveBeenCalled();
    expect(mocks.clearReviewWorktreeLease).not.toHaveBeenCalled();
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining('skipped cleanup for "pr-123"'),
    );
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining('session-a'),
    );
    // The note must name the lease file itself — the operator cannot act on
    // "delete the lease file" without knowing which file that is.
    // メッセージはリースファイルそのものを名指ししなければならない。どのファイルか分からなければ、運用者は「リースファイルを削除せよ」に対処できない。
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining('qwen-review-lease-pr-123.json'),
    );
  });

  // 【補足】自セッションのリースなら後片付けを続行する。releaseWorktree が 3 回（本体・probe・base の各ワークツリー）呼ばれ、
  // 最後にリースが解放されることを確認する。
  it('proceeds when the lease belongs to this session', () => {
    const lease = {
      sessionId: 'session-b',
      promptId: 'prompt-b',
      target: 'pr-123',
      repositoryRoot: '/repo',
      worktreePath: '/repo/.qwen/tmp/review-pr-123',
      branch: 'qwen-review/pr-123',
    };
    mocks.readReviewWorktreeLease.mockReturnValueOnce(lease);
    mocks.reviewLeaseHeldByAnotherSession.mockReturnValueOnce(false);
    mocks.execFileSync.mockReturnValue(Buffer.from(''));

    runCleanup('pr-123');

    expect(mocks.releaseWorktree).toHaveBeenCalledTimes(3);
    expect(mocks.clearReviewWorktreeLease).toHaveBeenCalledWith(
      process.cwd(),
      'pr-123',
    );
  });

  it('re-checks the lease after the network-bound audit and skips if a session moved in during it (#9205)', () => {
    // The gate above reads the lease BEFORE the audit, but the audit spawns
    // network-bound gh processes (seconds-scale). A review of the same PR that
    // starts inside that window — reading no lease, then writing its own —
    // must not be destroyed by this cleanup: re-read the lease after the audit,
    // before any destructive step, and take the same skip path.
    // 上のゲートは監査より前にリースを読むが、監査はネットワークを使う gh プロセスを起動する（数秒規模）。その時間窓の中で始まった
    // 同じ PR のレビュー（リースを読まずに自分のリースを書く）を、この cleanup が破壊してはならない。監査の後、破壊的な処理の前に
    // リースを読み直し、同じ skip の経路をとる。
    // 【補足】TOCTOU（確認時と使用時のずれ）対策の検証。確認と破壊の間に時間がかかる処理を挟むなら、破壊の直前に再確認が必要になる。
    const lease = {
      sessionId: 'session-b',
      promptId: 'prompt-b',
      target: 'pr-123',
      repositoryRoot: '/repo',
      worktreePath: '/repo/.qwen/tmp/review-pr-123',
      branch: 'qwen-review/pr-123',
    };
    // First read (the gate): no lease yet — the gate short-circuits on the
    // absent holder without asking the held question about nothing. Second
    // read (post-audit): session B has acquired one.
    // 1 回目の読み取り（ゲート）: まだリースはない。保持者が不在ならゲートは短絡し、存在しないものについて「保持されているか」を問わない。
    // 2 回目の読み取り（監査後）: セッション B がリースを取得している。
    mocks.readReviewWorktreeLease
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(lease);
    mocks.reviewLeaseHeldByAnotherSession.mockReturnValueOnce(true);

    runCleanup('pr-123');

    expect(mocks.readReviewWorktreeLease).toHaveBeenCalledTimes(2);
    // Pin the ARGUMENTS of both reads: mockReturnValueOnce is argument-blind,
    // so a re-check that reads a malformed target stays green here while
    // failing open in production (validTarget rejects it -> null -> not held).
    // 両方の読み取りの引数を固定する。mockReturnValueOnce は引数を見ないので、不正な対象を読む再確認でもここでは緑のままになり、
    // 本番では fail-open になる（validTarget が拒否 → null → 保持されていない扱い）。
    expect(mocks.readReviewWorktreeLease).toHaveBeenNthCalledWith(
      1,
      process.cwd(),
      'pr-123',
    );
    expect(mocks.readReviewWorktreeLease).toHaveBeenNthCalledWith(
      2,
      process.cwd(),
      'pr-123',
    );
    // And the second read must come AFTER the audit, not merely exist:
    // hoisting it above auditPrWrites keeps every other assertion green while
    // the seconds-long audit again runs after the last lease check (#9205).
    // Here the audit no-ops on the missing fetch report and names that skip
    // on stderr — the note's position pins the audit inside the window.
    // さらに 2 回目の読み取りは、単に存在するだけでなく監査の後に来なければならない。auditPrWrites より上に持ち上げても
    // 他の検証はすべて緑のままだが、数秒かかる監査が再び最後のリース確認の後に走ることになる（#9205）。
    // ここでは fetch レポートがないため監査は何もせず、その skip を stderr に記録する。そのメッセージの位置によって、監査が時間窓の内側にあることを固定する。
    const auditNoteIndex = mocks.writeStderrLine.mock.calls.findIndex((c) =>
      String(c[0]).includes('bypass audit skipped'),
    );
    expect(auditNoteIndex).toBeGreaterThanOrEqual(0);
    expect(
      mocks.readReviewWorktreeLease.mock.invocationCallOrder[1]!,
    ).toBeGreaterThan(
      mocks.writeStderrLine.mock.invocationCallOrder[auditNoteIndex]!,
    );
    // Nothing of B's may be touched.
    // B のものは何ひとつ触れてはならない。
    expect(mocks.releaseWorktree).not.toHaveBeenCalled();
    expect(mocks.execFileSync).not.toHaveBeenCalled();
    expect(mocks.rmSync).not.toHaveBeenCalled();
    expect(mocks.clearReviewWorktreeLease).not.toHaveBeenCalled();
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining('acquired the lease'),
    );
  });

  it('releases the review worktree AND both disposable siblings', () => {
    // `base-tree` deliberately leaves its tree standing for the whole review
    // (a later verifier may need it, and a base that failed to build is kept as
    // evidence), so this is its ONLY removal — not a crash sweep like the
    // probe's. A missing entry here leaks a full built checkout per review and
    // blocks the next run's `git worktree add`.
    // `base-tree` はレビュー全体を通じて意図的にツリーを残す（後の検証で必要になりうるし、ビルドに失敗したベースは証拠として残す）。
    // そのため probe のような異常終了時の掃除ではなく、これが唯一の削除になる。ここでエントリが欠けると、レビューごとに
    // ビルド済みのチェックアウトが丸ごと漏れ、次回の `git worktree add` を妨げる。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));

    runCleanup('pr-123');

    expect(mocks.releaseWorktree.mock.calls.map((c) => c[0])).toEqual([
      '/repo/.qwen/tmp/review-pr-123',
      '/repo/.qwen/tmp/review-pr-123-probe',
      '/repo/.qwen/tmp/review-pr-123-base',
    ]);
  });

  // 【補足】異常終了した capture-tui（TUI の画面取得用に起動した専用 tmux サーバー）の回収（reap）を検証する describe。
  // ソケット名に埋め込まれた起動元 pid が既に死んでいれば、そのサーバーを kill してソケットを片付ける。
  describe.skipIf(process.platform === 'win32')(
    'orphaned capture-tui servers',
    () => {
      // win32: the implementation early-returns when process.getuid is
      // undefined, so both halves under test are unreachable there and the
      // fixtures (POSIX socket-dir layout) would fail for the wrong reason.
      // A SIGKILL'd harness leaves the private tmux server alive; cleanup is
      // the sweep that reclaims it, keyed on the launcher pid in the socket
      // name. The pid liveness probe and the tmux kill are the two halves.
      // win32: process.getuid が undefined なら実装は早期 return するので、検証対象の 2 つの部分はどちらも到達不能で、
      // フィクスチャ（POSIX のソケットディレクトリ構成）が誤った理由で失敗してしまう。
      // SIGKILL されたハーネスは専用の tmux サーバーを生かしたまま残す。cleanup はそれを回収するスイープで、ソケット名に含まれる
      // 起動元の pid をキーにする。pid の生存確認と tmux の kill がその 2 つの部分である。
      const uid = process.getuid?.();
      const dir = `/fake-tmp/tmux-${String(uid)}`;
      // The sweep resolves `tmux` on PATH before it will spawn anything, and
      // that walk goes through this file's own node:fs mock — so the walk is
      // given a deterministic answer rather than the host's real tmux, which
      // would make these assertions depend on where the machine installed it.
      // スイープは何かを起動する前に PATH 上で `tmux` を解決し、その探索はこのファイル自身の node:fs モックを通る。そのため探索には
      // ホストの本物の tmux ではなく決定的な答えを与える。そうしないと検証がマシンの tmux のインストール場所に依存してしまう。
      const SWEEP_PATH_DIR = '/fake-bin';
      const SWEEP_TMUX = `${SWEEP_PATH_DIR}/tmux`;
      let realPath: string | undefined;
      // A pid that WAS alive and is not: spawn a process and let it exit.
      // かつて生きていて今は生きていない pid: プロセスを起動して終了させる。
      const deadPid = String(spawnSync(process.execPath, ['-e', '']).pid ?? 0);
      const deadPid2 = String(spawnSync(process.execPath, ['-e', '']).pid ?? 0);
      // Built with the PRODUCER, not hand-spelled: the sweep's matcher
      // (`^${CAPTURE_SERVER_PREFIX}(\\d+)-`) only works while the pid sits
      // immediately after the prefix, and a captureServerName edit that
      // inserted a segment before it would leave every hand-written fixture
      // matching while the real sweep stopped recognising real sockets.
      // 手書きせず生成側（producer）の関数で組み立てる。スイープの照合パターン（`^${CAPTURE_SERVER_PREFIX}(\\d+)-`）は pid が
      // 接頭辞の直後にある間しか機能しない。captureServerName を変更して前に区切りを挟むと、手書きのフィクスチャはすべて一致し続ける一方で、
      // 本物のスイープは本物のソケットを認識しなくなる。
      const orphan = captureServerName(Number(deadPid), 'aaaa');
      // Listed AFTER the wedged orphan: an unreapable entry must not stop the
      // sweep (a continue→break mutant leaves this one alive for the
      // holder's full bounded window — up to three hours — with no stderr trail).
      // 回収できない orphan の後に並べる: 回収できないエントリでスイープが止まってはならない（continue → break の変異体だと、
      // これは保持者の上限付きの時間窓いっぱい、最大 3 時間生き続け、stderr にも痕跡が残らない）。
      const orphan2 = captureServerName(Number(deadPid2), 'cccc');
      const live = captureServerName(process.pid, 'bbbb');

      beforeEach(() => {
        process.env['TMUX_TMPDIR'] = '/fake-tmp';
        realPath = process.env['PATH'];
        // One absolute element, holding one binary: the resolution the sweep
        // performs is then a fact of the fixture rather than of the host.
        // 絶対パス 1 要素だけで、そこには実行ファイルが 1 つだけ。これでスイープの解決結果はホストではなくフィクスチャによって決まる。
        process.env['PATH'] = SWEEP_PATH_DIR;
        mocks.accessSync.mockImplementation((p: string) => {
          if (p !== SWEEP_TMUX) {
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          }
        });
        mocks.statSync.mockImplementation((p: string) => {
          if (p === SWEEP_TMUX) return { isFile: () => true } as never;
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        });
        mocks.existsSync.mockImplementation((p: string) => p === dir);
        mocks.readdirSync.mockImplementation((p: string) =>
          // The foreign socket comes FIRST: a continue→break mutant stops the
          // sweep at the first non-matching name (typically the user's own
          // socket), leaving every orphan after it alive.
          // Live socket BEFORE the orphans: an `if (alive) continue` →
          // `break` mutant would stop at the first live socket and leave
          // every orphan after it holding its bounded pane hold.
          // 他人のソケットを最初に置く: continue → break の変異体は、最初に一致しない名前（通常は利用者自身のソケット）で
          // スイープを止め、その後の orphan をすべて生かしたままにする。
          // 生きているソケットを orphan より前に置く: `if (alive) continue` → `break` の変異体は最初の生きているソケットで止まり、
          // その後の orphan はすべて上限付きのペイン保持を続けることになる。
          // 【補足】「変異体（mutant）」はミューテーションテストの用語で、コードを 1 か所わざと壊した版のこと。並び順を工夫して、
          // そうした壊れ方をテストが確実に検出できるようにしている。
          p === dir ? ['some-other-socket', live, orphan, orphan2] : [],
        );
        mocks.execFileSync.mockReturnValue(Buffer.from(''));
      });

      afterEach(() => {
        delete process.env['TMUX_TMPDIR'];
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
      });

      // 【補足】基本ケース: 起動元 pid が死んだ orphan のサーバーだけを kill-server してソケットを削除し、生きているもの・
      // 命名規則に合わない他人のソケットには触れないことを検証する。
      it('reaps sockets whose launcher pid is dead and leaves live ones alone', () => {
        runCleanup('local');

        expect(mocks.execFileSync).toHaveBeenCalledWith(
          SWEEP_TMUX,
          ['-L', orphan, 'kill-server'],
          expect.objectContaining({
            stdio: 'pipe',
            timeout: 15_000,
            killSignal: 'SIGKILL',
            // The kill runs in the base the socket was found under; the
            // dedicated env tests pin the value.
            // kill は、そのソケットが見つかったベースディレクトリで実行する。値は専用の環境変数テストで固定する。
            env: expect.objectContaining({ TMUX_TMPDIR: expect.any(String) }),
          }),
        );
        expect(mocks.execFileSync).not.toHaveBeenCalledWith(
          SWEEP_TMUX,
          ['-L', live, 'kill-server'],
          expect.objectContaining({
            stdio: 'pipe',
            timeout: 15_000,
            killSignal: 'SIGKILL',
            // The kill runs in the base the socket was found under; the
            // dedicated env tests pin the value.
            // kill は、そのソケットが見つかったベースディレクトリで実行する。値は専用の環境変数テストで固定する。
            env: expect.objectContaining({ TMUX_TMPDIR: expect.any(String) }),
          }),
        );
        expect(mocks.rmSync).toHaveBeenCalledWith(`${dir}/${orphan}`, {
          force: true,
        });
        // And the LIVE socket is never announced as reaped: every stdout
        // negative in this suite named the orphan, so a mutant printing the
        // success line for a skipped live server escaped all of them.
        // さらに、生きているソケットを回収済みと告げないこと。このスイートの stdout の否定検証はすべて orphan を名指ししていたので、
        // スキップした生きているサーバーについて成功行を出す変異体はそのすべてをすり抜けていた。
        expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${live}`,
        );
        expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${orphan}`,
        );
        // BOTH orphans: a break-after-first-reap mutant left every later
        // orphan alive on multi-review hosts and shipped green.
        // 両方の orphan: 最初の回収の後で break する変異体は、複数のレビューが動くホストで後の orphan をすべて生かしたままにし、
        // しかもテストは緑のまま出荷されていた。
        expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${orphan2}`,
        );
        // The foreign socket stands in for the USER's own tmux server: the
        // regex gate keeps the sweep off it entirely — a deleted `continue`
        // on non-match kill-server'd the user's default server in probe (the
        // blast radius private -L isolation exists to prevent).
        // 他人のソケットは利用者自身の tmux サーバーの代役。正規表現のゲートによりスイープはそれに一切触れない。
        // 一致しない場合の `continue` を消すと、probe 環境で利用者の既定サーバーが kill-server された（専用の -L による隔離が防ぐべき被害範囲）。
        expect(mocks.execFileSync).not.toHaveBeenCalledWith(
          SWEEP_TMUX,
          ['-L', 'some-other-socket', 'kill-server'],
          expect.anything(),
        );
        expect(mocks.rmSync).not.toHaveBeenCalledWith(
          `${dir}/some-other-socket`,
          expect.anything(),
        );
        // The orphans were host-wide reaps, not target-scoped removals:
        // the target-scoped answer stands on target-scoped facts, and
        // nothing of THIS target's was there to clean.
        // orphan はホスト全体での回収であって、対象単位の削除ではない。対象単位の答えは対象単位の事実に基づき、
        // この対象のものは何も片付ける必要がなかった。
        expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
          'Nothing to clean for target "local".',
        );
      });

      it('sweeps orphans even when another session holds the lease', () => {
        // The harness crash that leaves an orphan leaves the lease too,
        // held by the dead session — and the lease check is session-id
        // only. A sweep gated behind the lease skipped on exactly the
        // cleanup calls meant to reclaim the orphan (probe-reproduced);
        // the sweep touches only servers whose launcher pid is dead,
        // never the leased worktree, so the skip and the sweep coexist.
        // orphan を残すハーネスのクラッシュは、死んだセッションが保持するリースも残す。そしてリースの確認はセッション ID しか見ない。
        // リースの後ろでゲートされたスイープは、まさに orphan を回収するための cleanup 呼び出しでスキップされていた（probe で再現）。
        // スイープは起動元 pid が死んでいるサーバーだけを扱い、リースされたワークツリーには触れないので、skip とスイープは両立する。
        const lease = {
          sessionId: 'session-a',
          promptId: 'prompt-a',
          target: 'pr-123',
          repositoryRoot: '/repo',
          worktreePath: '/repo/.qwen/tmp/review-pr-123',
          branch: 'qwen-review/pr-123',
        };
        mocks.readReviewWorktreeLease.mockReturnValueOnce(lease);
        mocks.reviewLeaseHeldByAnotherSession.mockImplementationOnce(
          (l: unknown) => l === lease,
        );
        runCleanup('pr-123');
        expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
          expect.stringContaining('skipped cleanup for "pr-123"'),
        );
        expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${orphan}`,
        );
        expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${orphan2}`,
        );
        // The skip still protects the holder's worktree.
        // skip は引き続き保持者のワークツリーを守る。
        expect(mocks.releaseWorktree).not.toHaveBeenCalled();
      });

      it('notes a server it cannot kill and does not unlink a live server socket', () => {
        // Throw for the FIRST orphan only (both retry attempts), so the sweep
        // must note it and CONTINUE to the second one.
        // 最初の orphan に対してだけ（2 回の再試行の両方で）例外を投げる。スイープはそれを記録し、2 つ目へ続行しなければならない。
        mocks.execFileSync.mockImplementation((bin: string, argv: string[]) => {
          if (bin === SWEEP_TMUX && argv?.[1] === orphan) {
            throw Object.assign(new Error('wedged'), {
              stderr: 'tmux: server is wedged',
            });
          }
          return Buffer.from('');
        });

        runCleanup('local');

        expect(mocks.writeStderrLine).toHaveBeenCalledWith(
          expect.stringContaining(
            `could not reap orphaned capture server ${orphan}`,
          ),
        );
        // And the hand-reap command it suggests carries the base override
        // the sweep itself needed: without it `-L` resolves elsewhere and
        // answers 'no server running', reading as "already gone".
        // さらに、提案する手動回収コマンドには、スイープ自身が必要としたベースの上書きを含める。それがないと `-L` は別の場所に解決され、
        // 「no server running」と答えて「既に消えている」と読めてしまう。
        expect(mocks.writeStderrLine).toHaveBeenCalledWith(
          expect.stringContaining(`TMUX_TMPDIR='/fake-tmp'`),
        );
        expect(mocks.rmSync).not.toHaveBeenCalledWith(
          `${dir}/${orphan}`,
          expect.anything(),
        );
        // ...and stdout must not claim it WAS reaped. Hoisting the success
        // line above the failure branch escaped every other assertion here.
        // …そして stdout で回収したと主張してはならない。成功行を失敗の分岐より上に持ち上げる変更は、ここの他のすべての検証をすり抜けた。
        expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${orphan}`,
        );
        // The sweep REACHED the orphan listed after the wedged one — a
        // continue→break mutant left it alive for the holder's bounded window, unnoted.
        // スイープは固まった orphan の後に並ぶ orphan に到達した。continue → break の変異体はそれを保持者の時間窓の間、記録もなく生かしたままにした。
        expect(mocks.execFileSync).toHaveBeenCalledWith(
          SWEEP_TMUX,
          ['-L', orphan2, 'kill-server'],
          expect.objectContaining({
            stdio: 'pipe',
            timeout: 15_000,
            killSignal: 'SIGKILL',
            // The kill runs in the base the socket was found under; the
            // dedicated env tests pin the value.
            // kill は、そのソケットが見つかったベースディレクトリで実行する。値は専用の環境変数テストで固定する。
            env: expect.objectContaining({ TMUX_TMPDIR: expect.any(String) }),
          }),
        );
        expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${orphan2}`,
        );
        // The title's second clause, pinned directly: the LIVE server's
        // socket is never unlinked (unlinking it would make the live server
        // unreachable forever).
        // テスト名の後半を直接固定する: 生きているサーバーのソケットは決して削除しない（削除するとその生きたサーバーに永遠に到達できなくなる）。
        expect(mocks.rmSync).not.toHaveBeenCalledWith(
          `${dir}/${live}`,
          expect.anything(),
        );
        // An unreapable orphan is a FAILURE, not a nothing: stdout must not
        // contradict the stderr note with a "Nothing to clean" claim.
        // 回収できない orphan は「何もない」ではなく失敗である。stdout が「Nothing to clean」と主張して stderr の記録と矛盾してはならない。
        expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
          expect.stringContaining('Nothing to clean'),
        );
      });

      it('shell-quotes the manual-reap base — $ and backticks survive the paste', () => {
        // JSON.stringify does not escape $ or backticks: a base carrying
        // one expanded when the operator pasted the suggested command,
        // resolving the wrong base and answering 'already gone' while the
        // orphan ran out its window (probe-verified for a $-carrying
        // base).
        // JSON.stringify は $ やバッククォートをエスケープしない。それを含むベースは、運用者が提案コマンドを貼り付けたときに展開され、
        // 誤ったベースに解決して「already gone」と答え、その間 orphan は時間窓を使い切っていた（$ を含むベースについて probe で検証済み）。
        // 【補足】シェルのシングルクォートで囲めば $ や ` は展開されない。期待値の `TMUX_TMPDIR='/fake-$tmp'` はその形を確認している。
        const base = '/fake-$tmp';
        const dollarDir = `${base}/tmux-${String(uid)}`;
        process.env['TMUX_TMPDIR'] = base;
        mocks.existsSync.mockImplementation((p: string) => p === dollarDir);
        mocks.readdirSync.mockImplementation((p: string) =>
          p === dollarDir ? [orphan] : [],
        );
        mocks.execFileSync.mockImplementation(() => {
          throw Object.assign(new Error('wedged'), { stderr: 'wedged' });
        });
        runCleanup('local');
        expect(mocks.writeStderrLine).toHaveBeenCalledWith(
          expect.stringContaining(`TMUX_TMPDIR='/fake-$tmp'`),
        );
      });

      it('treats "no server running" as reaped — socket unlinked, success printed', () => {
        // The kill throwing because the server is ALREADY dead is the goal
        // state, not a failure: the socket is litter and must still go. A
        // `serverDead = false` mutant ships this branch green otherwise.
        // サーバーが既に死んでいるために kill が例外を投げるのは、目標の状態であって失敗ではない。ソケットはごみなので、やはり削除する。
        // そうしないと `serverDead = false` の変異体がこの分岐を緑のまま通してしまう。
        mocks.execFileSync.mockImplementation((bin: string) => {
          if (bin === SWEEP_TMUX) {
            throw Object.assign(new Error('exited 1'), {
              stderr: Buffer.from(`no server running on ${dir}/${orphan}`),
            });
          }
          return Buffer.from('');
        });

        runCleanup('local');

        expect(mocks.rmSync).toHaveBeenCalledWith(`${dir}/${orphan}`, {
          force: true,
        });
        expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${orphan}`,
        );
        expect(mocks.writeStderrLine).not.toHaveBeenCalledWith(
          expect.stringContaining('could not reap'),
        );
      });

      it('never spawns a bare tmux name — the cwd is the reviewed tree', () => {
        // execvp honours the empty-PATH-element → cwd rule, and `cleanup`
        // runs with the reviewed worktree as its cwd: on a host whose PATH
        // carries an empty element, a `tmux` committed to the PR under
        // review is what the pinned kill-server executes, with the
        // reviewer's environment. The sweep resolves on absolute elements
        // only, so an unresolvable tmux is a disclosed skip rather than a
        // spawn of whatever the tree supplied.
        // execvp は「PATH の空要素 → cwd」の規則に従い、`cleanup` はレビュー対象のワークツリーを cwd として動く。PATH に空要素を含むホストでは、
        // レビュー中の PR にコミットされた `tmux` が、レビュアーの環境で、固定された kill-server として実行されてしまう。
        // スイープは絶対パスの要素だけで解決するので、解決できない tmux は、ツリーが用意したものを起動するのではなく、明示的な skip になる。
        // 【補足】PATH ハイジャック対策の検証。tmux が見つからなければ起動せず、stderr にその旨を出すことを確認する。
        mocks.accessSync.mockImplementation(() => {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        });

        runCleanup('local');

        expect(mocks.execFileSync).not.toHaveBeenCalledWith(
          'tmux',
          expect.anything(),
          expect.anything(),
        );
        expect(mocks.execFileSync).not.toHaveBeenCalledWith(
          SWEEP_TMUX,
          expect.anything(),
          expect.anything(),
        );
        expect(mocks.writeStderrLine).toHaveBeenCalledWith(
          expect.stringContaining('not reachable at any absolute PATH element'),
        );
        // A skip is a failure to reap, so it must not read as a clean run.
        // skip は回収の失敗なので、正常な実行のように見えてはならない。
        expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
          expect.stringContaining('Nothing to clean'),
        );
      });

      it('ignores a capture-PREFIXED name that the producer cannot mint', () => {
        // The matcher is anchored to the producer's whole shape, not its
        // prefix. With an open suffix a same-uid planter chose the rest of
        // the name — and the sweep put that name into a command built to be
        // PASTED, plus its stdout and stderr lines, so `$(…)` in a socket
        // name reached an operator's shell. Nothing here is escaped after
        // the fact; the name simply never becomes this sweep's business.
        // 照合パターンは接頭辞ではなく、生成側が作る名前の形全体に固定されている。接尾辞を自由にしていた頃は、同じ uid の仕掛け人が
        // 名前の残りを選べた。しかもスイープはその名前を、貼り付けて使うためのコマンドや stdout / stderr の行に入れていたので、
        // ソケット名の `$(…)` が運用者のシェルに届いた。ここでは後からエスケープするのではなく、そもそもその名前をこのスイープの対象にしない。
        const forged = `${captureServerName(Number(deadPid), 'aaaa')}$(touch pwned)`;
        mocks.readdirSync.mockImplementation((p: string) =>
          p === dir ? [forged] : [],
        );

        runCleanup('local');

        // Never inspected, never killed, never named on either stream.
        // 調査も kill もせず、どちらの出力にも名前を出さない。
        expect(mocks.lstatSync).not.toHaveBeenCalledWith(`${dir}/${forged}`);
        expect(mocks.execFileSync).not.toHaveBeenCalledWith(
          SWEEP_TMUX,
          ['-L', forged, 'kill-server'],
          expect.anything(),
        );
        for (const spy of [mocks.writeStdoutLine, mocks.writeStderrLine]) {
          for (const call of spy.mock.calls) {
            expect(String(call[0])).not.toContain('touch pwned');
          }
        }
      });

      it('never follows a symlink planted under a capture-shaped name', () => {
        // The sweep matches by NAME and used to inspect nothing else: a
        // symlink planted under a capture-shaped name redirected the
        // pinned kill-server to whatever socket it points at — the user's
        // own server among them — and the exit-0 branch printed "Reaped"
        // while the victim died and the link was unlinked behind it
        // (probe-verified end to end; no race needed). The guard inspects
        // the entry TYPE before the pid probe.
        // スイープは名前で照合し、以前はそれ以外何も調べなかった。capture 形式の名前で仕掛けたシンボリックリンクは、固定の kill-server を
        // リンク先の任意のソケット（利用者自身のサーバーを含む）に向け直し、終了コード 0 の分岐は「Reaped」と表示した。その間に被害者は死に、
        // リンクは背後で削除された（probe でエンドツーエンドに検証済み、競合も不要）。ガードは pid の調査の前にエントリの種類を調べる。
        const planted = captureServerName(Number(deadPid), 'eeee');
        mocks.readdirSync.mockImplementation((p: string) =>
          p === dir ? [planted] : [],
        );
        mocks.lstatSync.mockImplementation(
          (p: string): SweepEntryStat => ({
            isSymbolicLink: () => p === `${dir}/${planted}`,
            isSocket: () => p !== `${dir}/${planted}`,
            nlink: 1,
            ino: 1,
            mode: 0o140700,
          }),
        );

        runCleanup('local');

        expect(mocks.execFileSync).not.toHaveBeenCalledWith(
          SWEEP_TMUX,
          ['-L', planted, 'kill-server'],
          expect.anything(),
        );
        expect(mocks.rmSync).not.toHaveBeenCalledWith(
          `${dir}/${planted}`,
          expect.anything(),
        );
        expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${planted}`,
        );
        expect(mocks.writeStderrLine).toHaveBeenCalledWith(
          expect.stringContaining(`not reaping ${planted}`),
        );
      });

      it('never reaps through a HARD LINK to a foreign socket', () => {
        // link() succeeds on a unix socket (measured on Linux: same inode,
        // nlink 2), and connect(2) is inode-addressed — so a hard link to
        // the user's own server sails through a symlink-only guard, the
        // dead-pid probe and the pinned kill-server, and destroys the
        // victim race-free with exit 0 while the sweep prints "Reaped"
        // (probe-verified end to end). A tmux-created socket has exactly
        // one link, so nlink > 1 is never an orphan.
        // link() は unix ソケットに対しても成功し（Linux で計測: 同じ inode、nlink 2）、connect(2) は inode で宛先を決める。そのため
        // 利用者自身のサーバーへのハードリンクは、シンボリックリンクだけを見るガード、死んだ pid の調査、固定の kill-server をすべて通り抜け、
        // スイープが「Reaped」と表示する間に競合なしで終了コード 0 のまま被害者を破壊する（probe でエンドツーエンドに検証済み）。
        // tmux が作るソケットのリンク数はちょうど 1 なので、nlink > 1 は決して orphan ではない。
        const planted = captureServerName(Number(deadPid), 'ffff');
        mocks.readdirSync.mockImplementation((p: string) =>
          p === dir ? [planted] : [],
        );
        mocks.lstatSync.mockImplementation(
          (_p: string): SweepEntryStat => ({
            isSymbolicLink: () => false,
            isSocket: () => true,
            nlink: 2,
            ino: 1,
            mode: 0o140700,
          }),
        );

        runCleanup('local');

        expect(mocks.execFileSync).not.toHaveBeenCalledWith(
          SWEEP_TMUX,
          ['-L', planted, 'kill-server'],
          expect.anything(),
        );
        expect(mocks.rmSync).not.toHaveBeenCalledWith(
          `${dir}/${planted}`,
          expect.anything(),
        );
        expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${planted}`,
        );
        expect(mocks.writeStderrLine).toHaveBeenCalledWith(
          expect.stringContaining(`not reaping ${planted}`),
        );
      });

      it('never reaps a non-socket entry under a capture-shaped name', () => {
        // isSocket() completes the guard: a planted regular file or FIFO
        // is not a server, and a kill-server pointed at it probes at best
        // an error and at worst something unrelated.
        // isSocket() でガードが完成する: 仕掛けられた通常ファイルや FIFO はサーバーではなく、それに向けた kill-server は
        // 良くてもエラー、悪ければ無関係な何かを調べることになる。
        const planted = captureServerName(Number(deadPid), '0d0d');
        mocks.readdirSync.mockImplementation((p: string) =>
          p === dir ? [planted] : [],
        );
        mocks.lstatSync.mockImplementation(
          (_p: string): SweepEntryStat => ({
            isSymbolicLink: () => false,
            isSocket: () => false,
            nlink: 1,
            ino: 1,
            mode: 0o100644,
          }),
        );

        runCleanup('local');

        expect(mocks.execFileSync).not.toHaveBeenCalledWith(
          SWEEP_TMUX,
          ['-L', planted, 'kill-server'],
          expect.anything(),
        );
        expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${planted}`,
        );
        expect(mocks.writeStderrLine).toHaveBeenCalledWith(
          expect.stringContaining(`not reaping ${planted}`),
        );
      });

      it('warns instead of claiming "Reaped" when the entry changed under the kill', () => {
        // tmux re-resolves the entry at connect(), after the fork+exec, so
        // a racer can swap it between the guard's lstat and the kill and
        // land the pinned kill-server on an unrelated server (probe-
        // verified: the race won on the first attempt). No portable close
        // exists on the connect itself — but the success line must not
        // assert a certainty the sweep does not have, so the post-kill
        // identity re-check names the swap instead.
        // tmux は fork + exec の後の connect() の時点でエントリを解決し直すので、競合する者がガードの lstat と kill の間でエントリを
        // すり替え、固定の kill-server を無関係なサーバーに当てることができる（probe で検証済み: 最初の試行で競合に勝った）。
        // connect 自体に移植可能な対策は存在しない。ただし成功行は、スイープが持っていない確実性を主張してはならないので、
        // kill 後の同一性の再確認がすり替えを名指しで報告する。
        // 【補足】フィクスチャ: lstat の 1 回目（ガード）と 2 回目（kill 後の再確認）で inode 番号を変え、すり替えを再現している。
        const planted = captureServerName(Number(deadPid), '1e1e');
        mocks.readdirSync.mockImplementation((p: string) =>
          p === dir ? [planted] : [],
        );
        let lstatCalls = 0;
        mocks.lstatSync.mockImplementation(
          (_p: string): SweepEntryStat => ({
            isSymbolicLink: () => false,
            isSocket: () => true,
            nlink: 1,
            // The guard's lstat and the post-kill re-check disagree on the
            // entry's identity: the racer won the window.
            // ガードの lstat と kill 後の再確認とで、エントリの同一性（inode）が一致しない。競合する者がその時間窓に勝った。
            ino: lstatCalls++ === 0 ? 111 : 222,
            mode: 0o140700,
          }),
        );

        runCleanup('local');

        // The entry is NOT unlinked: a racer renamed something onto the name
        // in the connect→re-check window, and it may be a live server whose
        // socket, once unlinked, is unreachable forever — the harm the
        // function's own "unlink ONLY when known dead" rule forbids. Leaving
        // it is self-healing; the next sweep re-examines it.
        // エントリは削除しない: connect から再確認までの時間窓に、競合する者が何かをその名前へ rename しており、それが生きているサーバーで
        // ある可能性がある。そのソケットを削除すれば二度と到達できなくなり、それは関数自身の「死んだと分かっている場合にのみ削除する」
        // 規則が禁じる害である。残しておけば自然に回復し、次のスイープが再び調べる。
        expect(mocks.rmSync).not.toHaveBeenCalledWith(`${dir}/${planted}`, {
          force: true,
        });
        expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${planted}`,
        );
        expect(mocks.writeStderrLine).toHaveBeenCalledWith(
          expect.stringContaining(
            `${planted} changed between the type guard and the kill`,
          ),
        );
        // A possibly-wrong kill is not a clean nothing.
        // 誤った kill の可能性があるなら、きれいな「何もない」ではない。
        expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
          expect.stringContaining('Nothing to clean'),
        );
      });

      it('treats an already-GONE entry after the kill as the goal state, not a swap', () => {
        // The mirror of the change-under-kill warning above: tmux itself
        // unlinks the socket with the server it just killed (version-
        // dependent), and a host-wide sibling sweep can land its rmSync
        // between this kill and this re-check. Folding that ENOENT into
        // `entryChanged` printed a WARNING whose own words — "its socket
        // was left in place" — were false, withheld the Reaped line on a
        // successful kill, and let failedAny suppress the run's
        // Nothing-to-clean claim for a host that was clean (witnessed
        // on a real sweep both directions).
        // 上の「kill 中に変化した」警告の鏡像: tmux 自身が kill したサーバーとともにソケットを削除することがあり（バージョン依存）、
        // ホスト全体の兄弟スイープがこの kill と再確認の間に rmSync を行うこともある。その ENOENT を `entryChanged` に含めると、
        // 「its socket was left in place」という文言自体が誤りである警告を表示し、成功した kill に対して Reaped 行を出さず、
        // failedAny によってきれいなホストでの「Nothing to clean」の主張を抑止していた（実際のスイープで両方向とも確認済み）。
        const planted = captureServerName(Number(deadPid), '2f2f');
        mocks.readdirSync.mockImplementation((p: string) =>
          p === dir ? [planted] : [],
        );
        let lstatCalls = 0;
        mocks.lstatSync.mockImplementation((_p: string): SweepEntryStat => {
          if (lstatCalls++ === 0) {
            // The guard's look: the plain socket the scan found.
            // ガードの見たもの: スキャンで見つかった普通のソケット。
            return {
              isSymbolicLink: () => false,
              isSocket: () => true,
              nlink: 1,
              ino: 111,
              mode: 0o140700,
            };
          }
          // The post-kill re-check: already gone — the kill's own tmux
          // unlinked it, or a sibling sweep did.
          // kill 後の再確認: 既に消えている。kill した tmux 自身が削除したか、兄弟スイープが削除した。
          throw Object.assign(new Error('gone'), { code: 'ENOENT' });
        });

        runCleanup('local');

        expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${planted}`,
        );
        expect(mocks.writeStderrLine).not.toHaveBeenCalledWith(
          expect.stringContaining('changed between the type guard'),
        );
        expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
          expect.stringContaining('Nothing to clean'),
        );
      });

      it('does not credit an ENOENT answer as death — the file can vanish under a live server', () => {
        // The sweep found the entry by readdir, so an ENOENT answer from
        // the kill means the file vanished between the scan and the kill —
        // possibly off a LIVE server (probed: rm the socket under a
        // running server and kill answers exactly this). Not death, not an
        // unlink, and loud like the other never-death wordings.
        // スイープは readdir でエントリを見つけたので、kill からの ENOENT の応答は、スキャンから kill までの間にファイルが消えたことを意味する。
        // それは生きているサーバーから消えた可能性もある（probe 済み: 動作中のサーバーのソケットを rm すると、kill はまさにこれを答える）。
        // 死でも削除でもなく、他の「死ではない」文言と同様に大きく報告する。
        mocks.execFileSync.mockImplementation((bin: string, argv: string[]) => {
          if (bin === SWEEP_TMUX && argv?.[1] === orphan) {
            throw Object.assign(new Error('exited 1'), {
              stderr: Buffer.from(
                `error connecting to ${dir}/${orphan} ` +
                  '(No such file or directory)',
              ),
            });
          }
          return Buffer.from('');
        });

        runCleanup('local');

        expect(mocks.rmSync).not.toHaveBeenCalledWith(
          `${dir}/${orphan}`,
          expect.anything(),
        );
        expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${orphan}`,
        );
        expect(mocks.writeStderrLine).toHaveBeenCalledWith(
          expect.stringContaining(
            `could not reap orphaned capture server ${orphan}`,
          ),
        );
      });

      it('accumulates orphans across BOTH bases, not just the last one', () => {
        // No fixture returned entries from both socket bases at once, so
        // the cross-base `entries.concat(...)` was unpinned and an
        // overwrite mutant shipped green — losing every orphan under the
        // env base whenever /tmp also had one (and vice versa).
        // 両方のソケットベースから同時にエントリを返すフィクスチャがなかったため、ベースをまたぐ `entries.concat(...)` が固定されておらず、
        // 上書きする変異体が緑のまま出荷されていた。/tmp にも orphan があると、環境変数のベースの orphan をすべて失っていた（逆も同様）。
        // 【補足】ソケットの探索先は TMUX_TMPDIR（ここでは /fake-tmp）と /tmp の 2 か所で、両方の結果を合算することを確認する。
        const tmpDir = `/tmp/tmux-${String(uid)}`;
        mocks.existsSync.mockImplementation(
          (p: string) => p === dir || p === tmpDir,
        );
        mocks.readdirSync.mockImplementation((p: string) => {
          if (p === dir) return [orphan];
          if (p === tmpDir) return [orphan2];
          return [];
        });
        runCleanup('local');
        expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${orphan}`,
        );
        expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${orphan2}`,
        );
      });

      /** The pid probe, stubbed: the literal pids below are assumed dead,
       * and on a busy host one of them can be alive — the sweep would then
       * skip the socket and the test would fail for a reason that has
       * nothing to do with what it pins. ESRCH is "dead", which is the
       * precondition these tests want. */
      // （pid の調査をスタブにする: 下のリテラルの pid は死んでいる前提だが、混雑したホストではそのどれかが生きていることがある。
      // その場合スイープはソケットをスキップし、テストは固定したい内容と無関係な理由で失敗する。ESRCH は「死んでいる」を表し、
      // これらのテストが望む前提条件である。）
      // 【補足】process.kill を一時的に差し替え、finally で必ず元に戻す。Node.js の process.kill(pid, 0) は生存確認に使われ、
      // 対象が存在しなければ ESRCH を投げる。
      function withDeadPids(fn: () => void): void {
        const realKill = process.kill;
        process.kill = ((): never => {
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
        }) as typeof process.kill;
        try {
          fn();
        } finally {
          process.kill = realKill;
        }
      }

      it('unlinks EVERY reaped socket, not just the first', () => {
        // Positive rmSync assertions covered only the first matching
        // socket; the second orphan was pinned by its kill argv and its
        // "Reaped" line, so a mutant unlinking one socket per sweep left
        // dead sockets littering the base and shipped this suite green.
        // 削除の肯定検証は最初に一致したソケットしかカバーしておらず、2 つ目の orphan は kill の引数と「Reaped」行でしか固定されていなかった。
        // そのため、スイープごとにソケットを 1 つだけ削除する変異体が、死んだソケットをベースに散らかしたままこのスイートを緑で通していた。
        const o1 = captureServerName(717171, 'aaa');
        const o2 = captureServerName(727272, 'bbb');
        mocks.existsSync.mockImplementation((p: string) => p === dir);
        mocks.readdirSync.mockImplementation((p: string) =>
          p === dir ? [o1, o2] : [],
        );
        withDeadPids(() => runCleanup('local'));
        for (const name of [o1, o2]) {
          expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
            `Reaped orphaned capture server: ${name}`,
          );
          expect(mocks.rmSync).toHaveBeenCalledWith(`${dir}/${name}`, {
            force: true,
          });
        }
      });

      it('never unlinks on a CLIENT-side refusal — and says which it was', () => {
        // `directory … has unsafe permissions` and `… is not a directory`
        // are refusals tmux makes before looking at the server, so a live
        // orphan can be sitting behind that socket. Neither wording
        // appeared in any fixture, so the whole isSocketDirUnusable wiring
        // — the note's parenthetical included — was unexercised.
        // `directory … has unsafe permissions` と `… is not a directory` は、tmux がサーバーを見る前に行う拒否なので、そのソケットの背後で
        // 生きている orphan が動いている可能性がある。どちらの文言もフィクスチャに現れなかったため、isSocketDirUnusable の配線全体
        // （メッセージの括弧書きを含む）が実行されていなかった。
        for (const wording of [
          'directory /tmp/tmux-501 has unsafe permissions',
          '/tmp/tmux-501 is not a directory',
        ]) {
          vi.clearAllMocks();
          const orphan = captureServerName(838383, 'ccc');
          mocks.existsSync.mockImplementation((p: string) => p === dir);
          mocks.readdirSync.mockImplementation((p: string) =>
            p === dir ? [orphan] : [],
          );
          mocks.execFileSync.mockImplementation(() => {
            throw Object.assign(new Error('kill failed'), { stderr: wording });
          });
          withDeadPids(() => runCleanup('local'));
          expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
            expect.stringContaining('Reaped orphaned capture server'),
          );
          expect(mocks.rmSync).not.toHaveBeenCalledWith(
            `${dir}/${orphan}`,
            expect.anything(),
          );
          expect(mocks.writeStderrLine).toHaveBeenCalledWith(
            expect.stringContaining('before reaching the socket directory'),
          );
        }
        mocks.execFileSync.mockReset();
      });

      it('treats a NON-EPERM probe error as alive too — only ESRCH reaps', () => {
        // The invariant is "reap only a pid positively known dead". Pinning
        // EPERM alone left `alive = code === 'EPERM'` shipping green, and a
        // host answering EINVAL would then have its live server reaped.
        // 不変条件は「死んでいると確定した pid だけを回収する」。EPERM だけを固定していたため `alive = code === 'EPERM'` が緑のまま出荷され、
        // EINVAL を返すホストでは生きているサーバーが回収されてしまう状態だった。
        const orphan = captureServerName(515151, 'def');
        mocks.existsSync.mockImplementation((p: string) => p === dir);
        mocks.readdirSync.mockImplementation((p: string) =>
          p === dir ? [orphan] : [],
        );
        const realKill = process.kill;
        process.kill = ((): never => {
          throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
        }) as typeof process.kill;
        try {
          runCleanup('local');
        } finally {
          process.kill = realKill;
        }
        expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
          expect.stringContaining('Reaped orphaned capture server'),
        );
      });

      it('keeps the run alive when the post-kill UNLINK fails', () => {
        // The unlink guard's `catch {}` has no test: mocks.rmSync is a bare
        // vi.fn() that never throws, so removing the catch — turning
        // cosmetic litter into a crash that aborts the sweep mid-way —
        // ships green.
        // 削除ガードの `catch {}` にはテストがない: mocks.rmSync は例外を投げない素の vi.fn() なので、catch を消して見た目だけのごみを
        // スイープ途中で中断するクラッシュに変えても、緑のまま出荷されてしまう。
        const orphan = captureServerName(626262, 'aaa');
        mocks.existsSync.mockImplementation((p: string) => p === dir);
        mocks.readdirSync.mockImplementation((p: string) =>
          p === dir ? [orphan] : [],
        );
        mocks.rmSync.mockImplementation(() => {
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        });
        // Liveness is PINNED here, not assumed: this case was the only
        // orphan fixture that trusted its hardcoded pid to be absent from
        // the host's process table, so a runner that happened to have
        // 626262 resident made the sweep skip the orphan as alive and fail
        // as if the unlink guard — the thing under test — were broken.
        // ここでは生死を仮定せず固定する: このケースは、ハードコードした pid がホストのプロセス表に存在しないと信じていた唯一の
        // orphan フィクスチャだった。そのため、たまたま 626262 が常駐しているランナーでは、スイープが orphan を生きているとしてスキップし、
        // 検証対象である削除ガードが壊れているかのように失敗した。
        try {
          expect(() => withDeadPids(() => runCleanup('local'))).not.toThrow();
          expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
            `Reaped orphaned capture server: ${orphan}`,
          );
        } finally {
          // RESET, not clear: the suite's beforeEach uses
          // vi.clearAllMocks(), which drops call history and keeps
          // implementations — so without this the throwing rmSync leaks
          // into every later test in this file, and the six orphan-reap
          // tests after it would silently exercise this catch instead of
          // the success path they present themselves as pinning.
          // clear ではなく RESET: このスイートの beforeEach は vi.clearAllMocks() を使い、呼び出し履歴は消すが実装は残す。
          // そのため、これがないと例外を投げる rmSync がこのファイルの後のすべてのテストに漏れ、この後の 6 つの orphan 回収テストは
          // 固定しているはずの成功経路ではなく、黙ってこの catch を実行することになる。
          mocks.rmSync.mockReset();
        }
      });

      it('reports nothing swept where there are no uids — the win32 arm', () => {
        // process.getuid is undefined on win32, which is the only platform
        // that reaches this arm — and the describe holding these tests is
        // skipIf(win32), so its contract ({reaped:false, failed:false},
        // and no scan) was asserted on no lane at all.
        // win32 では process.getuid が undefined で、この分岐に到達するのは win32 だけである。しかしこれらのテストを含む describe は
        // skipIf(win32) なので、その約束（{reaped:false, failed:false}、スキャンなし）はどの環境でも検証されていなかった。
        const realGetuid = process.getuid;
        // Modelling the win32 shape on a POSIX lane. `delete` on an
        // optional property needs no suppression — an @ts-expect-error
        // here is itself an error under `tsc --build`, which is what CI
        // runs (and what `npm run typecheck` did not catch).
        // POSIX の環境で win32 の形を模擬する。省略可能なプロパティへの `delete` には抑止は不要で、ここで型エラー抑止の指示コメント（ts-expect-error）を使うと、
        // CI が実行する `tsc --build` ではそれ自体がエラーになる（`npm run typecheck` では検出されなかった）。
        delete (process as { getuid?: unknown }).getuid;
        try {
          runCleanup('local');
        } finally {
          process.getuid = realGetuid;
        }
        expect(mocks.readdirSync).not.toHaveBeenCalled();
        expect(mocks.writeStderrLine).not.toHaveBeenCalledWith(
          expect.stringContaining('could not scan'),
        );
        expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
          expect.stringContaining('Reaped orphaned capture server'),
        );
      });

      it('leaves a socket alone when the pid probe answers EPERM', () => {
        // EPERM means the pid is alive under another user, so the socket
        // named for it in THIS uid's 0700 directory is pid reuse, not our
        // launcher — reaping on that assumption would kill a server this
        // sweep cannot prove is ours. The simplifying mutant (`alive =
        // false` on any throw) shipped green through the whole suite
        // because process.kill was never stubbed here.
        // EPERM は、その pid が別ユーザーのもとで生きていることを意味する。したがって、この uid の 0700 ディレクトリにあるその pid 名の
        // ソケットは pid の再利用であって、我々の起動元ではない。その前提で回収すると、このスイープが自分のものだと証明できないサーバーを
        // kill することになる。単純化した変異体（例外なら何でも `alive = false`）は、ここで process.kill がスタブされていなかったため、
        // スイート全体を緑のまま通っていた。
        const orphan = captureServerName(424242, 'abc');
        mocks.existsSync.mockImplementation((p: string) => p === dir);
        mocks.readdirSync.mockImplementation((p: string) =>
          p === dir ? [orphan] : [],
        );
        const realKill = process.kill;
        process.kill = ((): never => {
          throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        }) as typeof process.kill;
        try {
          runCleanup('local');
        } finally {
          process.kill = realKill;
        }
        expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
          expect.stringContaining('Reaped orphaned capture server'),
        );
        expect(mocks.rmSync).not.toHaveBeenCalledWith(
          expect.stringContaining(orphan),
          expect.anything(),
        );
      });

      it('surfaces an UNTRAVERSABLE ancestor instead of skipping the base', () => {
        // existsSync swallows EACCES and answers false, so an ancestor
        // without +x made the whole base look absent: skipped in silence,
        // past the catch that exists to be loud, with any orphan under it
        // invisible. The scan asks readdir directly now — ENOENT is the
        // only answer quiet enough to ignore.
        // existsSync は EACCES を握りつぶして false を返すので、+x のない祖先ディレクトリがあるとベース全体が存在しないように見えた。
        // 大きく報告するために存在する catch をすり抜けて黙ってスキップされ、その下の orphan は見えなくなっていた。
        // 現在のスキャンは readdir に直接尋ねる。無視してよいほど静かな応答は ENOENT だけである。
        mocks.existsSync.mockReturnValue(false);
        mocks.readdirSync.mockImplementation(() => {
          throw Object.assign(new Error('EACCES: permission denied'), {
            code: 'EACCES',
          });
        });
        runCleanup('local');
        expect(mocks.writeStderrLine).toHaveBeenCalledWith(
          expect.stringContaining('could not scan'),
        );
      });

      it('scans the OTHER base after one of them cannot be read', () => {
        // The unreadable-dir fixture makes both bases throw, so a
        // catch-then-break mutant shipped green: an env-base tmux-<uid>
        // that exists but is mode-000 would then hide every orphan under
        // /tmp behind one stderr note.
        // 読めないディレクトリのフィクスチャは両方のベースで例外を投げるため、catch した後に break する変異体が緑のまま出荷されていた。
        // 環境変数のベースの tmux-<uid> が存在するのに mode 000 だと、/tmp の下の orphan がすべて 1 行の stderr 記録の陰に隠れてしまう。
        const tmpDir = `/tmp/tmux-${String(uid)}`;
        mocks.existsSync.mockImplementation(
          (p: string) => p === dir || p === tmpDir,
        );
        mocks.readdirSync.mockImplementation((p: string) => {
          if (p === dir) {
            throw Object.assign(new Error('EACCES: permission denied'), {
              code: 'EACCES',
            });
          }
          if (p === tmpDir) return [orphan];
          return [];
        });
        runCleanup('local');
        expect(mocks.writeStderrLine).toHaveBeenCalledWith(
          expect.stringContaining('could not scan'),
        );
        expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${orphan}`,
        );
      });

      it('sweeps under a pr-<n> target too — the sweep is host-wide', () => {
        // Every other fixture drives 'local'. The sweep is deliberately not
        // target-scoped (an orphan belongs to the host, not to one review),
        // so an edit that moves it into a local-only path would leave nine
        // orphan tests green while PR runs — where captures actually
        // happen — stopped reaping.
        // 他のフィクスチャはすべて 'local' を使う。スイープは意図的に対象単位ではない（orphan はホストのものであり、1 つのレビューのものではない）。
        // そのため、スイープを local 専用の経路に移す変更をすると、9 つの orphan テストは緑のまま、実際に画面取得が行われる PR の実行で
        // 回収が止まってしまう。
        runCleanup('pr-8388');
        expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${orphan}`,
        );
      });

      it('falls back to /tmp when TMUX_TMPDIR is unset — the common host', () => {
        // All other fixtures set TMUX_TMPDIR; the fallback branch governs
        // standard CI lanes and dev machines, and a wrong-literal mutant
        // scanned the wrong directory and returned clean forever.
        // 他のフィクスチャはすべて TMUX_TMPDIR を設定している。この代替の分岐は標準的な CI 環境や開発マシンで使われるもので、
        // リテラルを誤った変異体は誤ったディレクトリをスキャンし、ずっと「きれい」と返していた。
        delete process.env['TMUX_TMPDIR'];
        const tmpDir = `/tmp/tmux-${String(uid)}`;
        mocks.existsSync.mockImplementation((p: string) => p === tmpDir);
        mocks.readdirSync.mockImplementation((p: string) =>
          p === tmpDir ? [orphan] : [],
        );
        runCleanup('local');
        expect(mocks.readdirSync).toHaveBeenCalledWith(tmpDir);
        expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${orphan}`,
        );
      });

      it('scans /tmp even when TMUX_TMPDIR points elsewhere — tmux fell back', () => {
        // tmux takes the first USABLE base: a stale profile-exported
        // TMUX_TMPDIR pointing at an unusable path puts the socket under
        // /tmp while a single-base sweep `[envBase || '/tmp']` scans only
        // the env base and reports clean with the orphan still live
        // (measured end-to-end: 'Nothing to clean' beside a live orphan).
        // tmux は最初の「使用可能な」ベースを使う。プロファイルで export された古い TMUX_TMPDIR が使用不能なパスを指していると、
        // ソケットは /tmp の下に作られる。一方、単一ベースのスイープ `[envBase || '/tmp']` は環境変数のベースだけをスキャンし、
        // orphan が生きているのに「きれい」と報告する（エンドツーエンドで計測: 生きた orphan の横で「Nothing to clean」）。
        const tmpDir = `/tmp/tmux-${String(uid)}`;
        mocks.existsSync.mockImplementation((p: string) => p === tmpDir);
        mocks.readdirSync.mockImplementation((p: string) =>
          p === tmpDir ? [orphan] : [],
        );
        runCleanup('local');
        expect(mocks.readdirSync).toHaveBeenCalledWith(tmpDir);
        // And the KILL goes to the base the socket was FOUND under, not to
        // this process's env: `-L` re-resolves the socket dir from the
        // environment and tmux does NOT fall back when the env base exists
        // (it creates it) — measured on 3.3a, the kill answered
        // `error connecting to <env>/tmux-<uid>/<name>` and the orphan
        // survived, while the same call under the found base reaped it.
        // The mocked execFileSync cannot show that; the env it is called
        // with can.
        // さらに kill は、このプロセスの環境変数ではなく、ソケットが「見つかった」ベースに向けて行う。`-L` は環境変数からソケットの
        // ディレクトリを解決し直し、tmux は環境変数のベースが存在すれば代替しない（作成してしまう）。3.3a で計測したところ、kill は
        // `error connecting to <env>/tmux-<uid>/<name>` と答えて orphan は生き残り、見つかったベースで同じ呼び出しをすると回収できた。
        // モックした execFileSync ではそれを示せないが、呼び出し時の環境変数なら示せる。
        expect(mocks.execFileSync).toHaveBeenCalledWith(
          SWEEP_TMUX,
          ['-L', orphan, 'kill-server'],
          expect.objectContaining({
            env: expect.objectContaining({
              TMUX_TMPDIR: '/tmp',
              // The parent environment rides along: `env: { TMUX_TMPDIR }`
              // alone leaves tmux without a PATH, and every kill then fails
              // for a reason that has nothing to do with the socket.
              // 親の環境変数も引き継ぐ: `env: { TMUX_TMPDIR }` だけだと tmux に PATH がなくなり、すべての kill がソケットと無関係な理由で失敗する。
              PATH: process.env['PATH'],
            }),
          }),
        );
        expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${orphan}`,
        );
      });

      it('reads TMUX_TMPDIR UNTRIMMED — tmux uses a padded value verbatim', () => {
        // Measured against real tmux 3.4: with a trailing space in
        // TMUX_TMPDIR the socket landed under the PADDED path, while a
        // trimming sweep scanned a directory tmux never used and reported
        // clean — re-adding .trim() must turn this red.
        // 実際の tmux 3.4 で計測: TMUX_TMPDIR の末尾に空白があると、ソケットは空白を含むパスの下に作られた。一方、trim するスイープは
        // tmux が使っていないディレクトリをスキャンして「きれい」と報告した。.trim() を戻すとこのテストは赤になるはずである。
        process.env['TMUX_TMPDIR'] = '/fake-tmp ';
        const paddedDir = `/fake-tmp /tmux-${String(uid)}`;
        mocks.existsSync.mockImplementation((p: string) => p === paddedDir);
        mocks.readdirSync.mockImplementation((p: string) =>
          p === paddedDir ? [orphan] : [],
        );
        runCleanup('local');
        expect(mocks.readdirSync).toHaveBeenCalledWith(paddedDir);
        // The kill carries the padded base too — trimming EITHER side
        // sends tmux to a directory it never used.
        // kill にも空白を含むベースを渡す。どちらか一方でも trim すると、tmux を使われていないディレクトリへ向かわせてしまう。
        expect(mocks.execFileSync).toHaveBeenCalledWith(
          SWEEP_TMUX,
          ['-L', orphan, 'kill-server'],
          expect.objectContaining({
            env: expect.objectContaining({ TMUX_TMPDIR: '/fake-tmp ' }),
          }),
        );
        expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${orphan}`,
        );
      });

      it('surfaces an unreadable socket dir — a scan failure is not a silent nothing', () => {
        // A mode-000 tmux-<uid> or a filesystem hiccup makes readdirSync
        // throw; the sweep must note the unreadable dir on stderr, must
        // not claim 'Nothing to clean' while an orphan may be hiding, and
        // must still clear the target-scoped lease. The swallowing mutant
        // `catch {}` hid orphans for the holder's whole bounded window and
        // shipped green.
        // mode 000 の tmux-<uid> やファイルシステムの一時的な不調で readdirSync が例外を投げる。スイープは読めないディレクトリを stderr に記録し、
        // orphan が隠れているかもしれないのに「Nothing to clean」と主張してはならず、それでも対象単位のリースは解放しなければならない。
        // 握りつぶす変異体 `catch {}` は、保持者の上限付きの時間窓の間ずっと orphan を隠し、緑のまま出荷されていた。
        mocks.existsSync.mockImplementation((p: string) =>
          p.endsWith(`/tmux-${String(uid)}`),
        );
        mocks.readdirSync.mockImplementation((p: string) => {
          if (p.endsWith(`/tmux-${String(uid)}`)) {
            throw Object.assign(new Error('EACCES: permission denied'), {
              code: 'EACCES',
            });
          }
          return [];
        });
        runCleanup('local');
        expect(mocks.writeStderrLine).toHaveBeenCalledWith(
          expect.stringContaining('could not scan'),
        );
        expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
          expect.stringContaining('Nothing to clean'),
        );
        expect(mocks.clearReviewWorktreeLease).toHaveBeenCalledWith(
          process.cwd(),
          'local',
        );
      });

      // 【補足】1 回目の kill が一時的に失敗しても、2 回目の試行で回収できることを確認する（再試行が実際に機能していること）。
      it('reaps on the SECOND kill attempt — the sweep retry is real', () => {
        let calls = 0;
        mocks.execFileSync.mockImplementation((bin: string) => {
          if (bin === SWEEP_TMUX) {
            calls++;
            if (calls === 1) {
              throw Object.assign(new Error('transient'), {
                stderr: 'transient client failure',
              });
            }
          }
          return Buffer.from('');
        });
        runCleanup('local');
        expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
          `Reaped orphaned capture server: ${orphan}`,
        );
        expect(mocks.writeStderrLine).not.toHaveBeenCalledWith(
          expect.stringContaining('could not reap'),
        );
        // The cap is ONE retry, pinned from ABOVE as well: every earlier
        // assertion here holds for any cap >= 2, so a "robustness" edit
        // could widen it silently — and against a genuinely wedged server
        // each attempt pays the full 15s belt before the cleanup moves on.
        // 上限は再試行 1 回で、上側からも固定する。ここまでの検証はどれも上限が 2 以上なら成り立つので、「堅牢化」の変更で黙って
        // 上限を広げられてしまう。本当に固まったサーバーに対しては、各試行が 15 秒のタイムアウトを丸ごと払ってから cleanup が先に進む。
        const killCalls = mocks.execFileSync.mock.calls.filter(
          (c: unknown[]) =>
            c[0] === SWEEP_TMUX &&
            Array.isArray(c[1]) &&
            (c[1] as string[]).includes('kill-server') &&
            (c[1] as string[]).includes(orphan),
        );
        expect(killCalls).toHaveLength(2);
      });

      it('gives up after ONE retry — the cap, pinned from above', () => {
        // The fixture above stops throwing after the first call, so the
        // loop exits via serverDead on attempt 2 for ANY cap >= 2. Here
        // every attempt throws, so the count IS the cap: a widened cap pays
        // the full 15s belt per attempt against a genuinely wedged server
        // while the cleanup waits.
        // 上のフィクスチャは最初の呼び出しの後は例外を投げないので、上限が 2 以上ならどんな値でも 2 回目の試行で serverDead によりループを抜ける。
        // ここではすべての試行が例外を投げるので、回数がそのまま上限になる。上限を広げると、本当に固まったサーバーに対して
        // cleanup が待つ間、試行ごとに 15 秒を丸ごと払うことになる。
        mocks.execFileSync.mockImplementation((bin: string) => {
          if (bin === SWEEP_TMUX) {
            throw Object.assign(new Error('wedged'), {
              stderr: 'tmux: server is wedged',
            });
          }
          return Buffer.from('');
        });
        // The pause between the two attempts is REAL, mirroring
        // capture-tui's own reap: back-to-back, both attempts failed
        // under fd exhaustion in the same microsecond — the precise host
        // shape the pause exists for — and the retry bought nothing. A
        // floor at 0.8x the 100ms budget tolerates timer coarseness
        // without tolerating its removal.
        // 2 回の試行の間の待機は本物で、capture-tui 自身の回収処理と同じ。待機なしで連続させると、ファイル記述子が枯渇した状態で
        // 両方の試行が同じマイクロ秒内に失敗し（まさにこの待機が想定するホストの状態）、再試行の意味がなかった。
        // 100ms の予算の 0.8 倍を下限とすることで、タイマーの粗さは許容しつつ待機の削除は許容しない。
        // 【補足】performance.now() は高分解能の経過時間（ミリ秒）を返す API。
        const started = performance.now();
        runCleanup('local');
        expect(performance.now() - started).toBeGreaterThanOrEqual(80);
        const killCalls = mocks.execFileSync.mock.calls.filter(
          (c: unknown[]) =>
            c[0] === SWEEP_TMUX &&
            Array.isArray(c[1]) &&
            (c[1] as string[]).includes('kill-server') &&
            (c[1] as string[]).includes(orphan),
        );
        expect(killCalls).toHaveLength(2);
      });

      it('reports an ONLY-unreapable-orphan sweep without "Nothing to clean" — and without holding the lease', () => {
        // With a second reapable orphan in the fixture, removedAny masks
        // the sweep.failed propagation — deleting it shipped green. Here
        // the sole capture socket is unreapable: stdout must not claim
        // nothing needed cleaning while stderr says the reap failed.
        // フィクスチャに回収可能な 2 つ目の orphan があると、removedAny が sweep.failed の伝播を覆い隠し、それを削除しても緑のまま出荷されていた。
        // ここでは唯一の capture ソケットが回収不能である。stderr が回収失敗を告げているのに、stdout が片付けるものはなかったと主張してはならない。
        mocks.readdirSync.mockImplementation((p: string) =>
          p === dir ? [orphan] : [],
        );
        mocks.execFileSync.mockImplementation((bin: string) => {
          if (bin === SWEEP_TMUX) {
            throw Object.assign(new Error('wedged'), {
              stderr: 'tmux: server is wedged',
            });
          }
          return Buffer.from('');
        });

        runCleanup('local');

        expect(mocks.writeStderrLine).toHaveBeenCalledWith(
          expect.stringContaining('could not reap'),
        );
        expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
          expect.stringContaining('Nothing to clean'),
        );
        // The sweep is host-wide, the lease is target-scoped: an
        // unreapable orphan from ANY capture must not wedge THIS target's
        // worktree lease (measured complaint: an unrelated review's orphan
        // blocked the lease release with nothing connecting the two).
        // スイープはホスト全体、リースは対象単位: どの capture から生じた回収不能な orphan であっても、この対象のワークツリーのリースを
        // 固まらせてはならない（実際の苦情: 無関係なレビューの orphan が、両者に何の関係もないのにリースの解放を妨げた）。
        expect(mocks.clearReviewWorktreeLease).toHaveBeenCalledWith(
          process.cwd(),
          'local',
        );
      });
    },
  );
  it('sweeps every verifier scratch tree, which it can only find by prefix', () => {
    // One per verifier shard, named for the shard's record key — so unlike the
    // probe and base siblings, the sweeper cannot reconstruct the names and
    // reads the directory instead. Missing them leaks a checkout per shard and
    // wedges the next review's `git worktree add` on the leftovers.
    // 検証用シャード（shard）ごとに 1 つ、シャードの記録キーで命名される。したがって probe や base の兄弟と違い、スイープ側は名前を
    // 再構成できず、代わりにディレクトリを読む。取りこぼすとシャードごとにチェックアウトが漏れ、次のレビューの `git worktree add` が残骸で固まる。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    mocks.readdirSync.mockReturnValue([
      'review-pr-123',
      'review-pr-123-scratch-verify--round-1--aaa',
      'review-pr-123-scratch-verify--round-2--bbb',
      // Neither of these belongs to this review: one is another PR's scratch
      // tree, the other an ordinary side file.
      // どちらもこのレビューのものではない: 一方は別の PR の scratch ツリー、もう一方は普通の付随ファイル。
      'review-pr-999-scratch-verify--round-1--ccc',
      'qwen-review-pr-123-diff.txt',
    ] as unknown as []);

    runCleanup('pr-123');

    expect(mocks.releaseWorktree.mock.calls.map((c) => c[0])).toEqual([
      '/repo/.qwen/tmp/review-pr-123',
      '/repo/.qwen/tmp/review-pr-123-probe',
      '/repo/.qwen/tmp/review-pr-123-base',
      '/repo/.qwen/tmp/review-pr-123-scratch-verify--round-1--aaa',
      '/repo/.qwen/tmp/review-pr-123-scratch-verify--round-2--bbb',
    ]);
  });

  it('unlinks a dangling symlink at a family path, which releaseWorktree cannot see', () => {
    // `releaseWorktree`'s `existsSync` follows the link, reports "never
    // existed", and never runs its `rmSync` — while the link still wedges the
    // next review's `git worktree add` with `already exists`.
    // `releaseWorktree` の `existsSync` はリンクをたどり、「最初から存在しなかった」と報告して `rmSync` を実行しない。
    // 一方でリンクは残り続け、次のレビューの `git worktree add` を `already exists` で固まらせる。
    // 【補足】リンク先が存在しない（dangling）シンボリックリンクは existsSync では false になるが、lstatSync ではリンク自体が見える。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    mocks.readdirSync.mockReturnValue([
      'review-pr-123-scratch-verify--round-1--aaa',
    ] as unknown as []);
    mocks.existsSync.mockReturnValue(false);
    mocks.lstatSync.mockImplementation((p: string) => ({
      // Only the family entry is a link; its parent directory is a directory.
      // ワークツリー群のエントリだけがリンクで、その親ディレクトリはディレクトリ。
      isSymbolicLink: () => String(p).includes('-scratch-'),
      isDirectory: () => !String(p).includes('-scratch-'),
    }));

    runCleanup('pr-123');

    expect(mocks.rmSync).toHaveBeenCalledWith(
      '/repo/.qwen/tmp/review-pr-123-scratch-verify--round-1--aaa',
      { force: true },
    );
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining('Removed scratch worktree link'),
    );
  });

  it('unlinks a symlink at the three NAMED family paths instead of releasing what it points at', () => {
    // A LIVE link at any of them used to reach `releaseWorktree`: its
    // `existsSync` followed the link and `git worktree remove --force`
    // resolved it — together they deleted whichever registered worktree the
    // link named, measured against the real function, while reporting the
    // family path as swept. A DANGLING one was invisible to it and survived
    // to wedge the next review's `worktree add`. Both shapes are unlinked
    // the way the scratch family's always were.
    // これらのどれかにある「生きている」リンクは、以前は `releaseWorktree` に到達していた。その `existsSync` はリンクをたどり、
    // `git worktree remove --force` もそれを解決するので、両者が組み合わさって、リンクが指す登録済みワークツリーが何であれ削除してしまい、
    // しかもワークツリー群のパスは掃除済みと報告していた（本物の関数で計測）。リンク先のない（dangling）リンクは見えず、残って
    // 次のレビューの `worktree add` を固まらせた。どちらの形も、scratch のワークツリー群でずっとそうしてきたようにリンク自体を削除する。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    // The family paths are links; their ANCESTORS are ordinary directories —
    // a symlink above the temp dir refuses the whole clean, which is a
    // different test.
    // ワークツリー群のパスはリンクで、その祖先は普通のディレクトリ。一時ディレクトリより上にシンボリックリンクがあれば
    // 後片付け全体を拒否するが、それは別のテストで扱う。
    mocks.lstatSync.mockImplementation((p: string) => ({
      isSymbolicLink: () => String(p).includes('review-pr-'),
      isDirectory: () => !String(p).includes('review-pr-'),
    }));

    runCleanup('pr-123');

    expect(mocks.releaseWorktree).not.toHaveBeenCalled();
    expect(mocks.rmSync).toHaveBeenCalledWith('/repo/.qwen/tmp/review-pr-123', {
      force: true,
    });
    expect(mocks.rmSync).toHaveBeenCalledWith(
      '/repo/.qwen/tmp/review-pr-123-probe',
      { force: true },
    );
    expect(mocks.rmSync).toHaveBeenCalledWith(
      '/repo/.qwen/tmp/review-pr-123-base',
      { force: true },
    );
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining('Removed worktree link'),
    );
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining('Removed probe worktree link'),
    );
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining('Removed base worktree link'),
    );
    // The registration outlives the link. This branch returns before ever
    // reaching `releaseWorktree`, which is where the pipeline's only other
    // prune lives — so without one here the family paths were reported swept
    // while their admin entries stayed behind and wedged the next
    // `worktree add` with `already exists`.
    // 登録はリンクより長く生き残る。この分岐は `releaseWorktree` に到達する前に return し、パイプラインにある他の唯一の prune は
    // そこにある。そのため、ここで prune しないと、ワークツリー群のパスは掃除済みと報告される一方で管理エントリが残り、
    // 次の `worktree add` を `already exists` で固まらせていた。
    expect(mocks.gitProbe).toHaveBeenCalledWith('worktree', 'prune');
  });

  it('does not announce a clean sweep when it could not list the family', () => {
    // A silent skip leaks a full checkout per shard while stdout says
    // "Nothing to clean" and the lease is cleared.
    // 黙ってスキップすると、stdout が「Nothing to clean」と言いリースも解放される一方で、シャードごとにチェックアウトが丸ごと漏れる。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    mocks.readdirSync.mockImplementation(() => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    });

    runCleanup('pr-123');

    expect(mocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('for scratch worktrees'),
    );
    expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
      expect.stringContaining('Nothing to clean'),
    );
    expect(mocks.clearReviewWorktreeLease).not.toHaveBeenCalled();
  });

  it('refuses to clean anything when the temp dir hangs off a symlink', () => {
    // The scratch sweep alone used to answer this: it announced the hazard and
    // the same function kept deleting under it — the base-tree lock and every
    // side file, all resolved through the same redirected ancestor.
    // 以前はこれに scratch のスイープだけが対応していた。危険を告げたのに、同じ関数がその下で削除を続けていた
    // （base-tree のロックとすべての付随ファイルが、同じリダイレクトされた祖先を通じて解決されていた）。
    // 【補足】/repo/.qwen がシンボリックリンクなら、.qwen/tmp 配下の削除はリンク先（攻撃者が選んだ任意の場所）に及びうる。
    // そのため 1 つも削除せず、リースも解放せずに拒否することを確認する。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    mocks.lstatSync.mockImplementation((p: string) => ({
      isSymbolicLink: () => String(p) === '/repo/.qwen',
      isDirectory: () => String(p) !== '/repo/.qwen',
    }));

    runCleanup('pr-123');

    expect(mocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('Refusing to clean'),
    );
    expect(mocks.rmSync).not.toHaveBeenCalled();
    expect(mocks.releaseWorktree).not.toHaveBeenCalled();
    expect(mocks.clearReviewWorktreeLease).not.toHaveBeenCalled();
  });

  it('sweeps a stale base-tree build lock left by a killed builder', () => {
    // The lock is a plain directory (`mkdirSync` test-and-set), not a worktree,
    // so `releaseWorktree` never touches it; a builder killed mid-build leaves it
    // behind and every later base-tree probe reports "another probe is building"
    // until a manual rm. Cleanup sweeps it at the end of the review.
    // ロックは普通のディレクトリ（`mkdirSync` による test-and-set）でワークツリーではないので、`releaseWorktree` は触れない。
    // ビルド途中で kill されたビルダーはそれを残し、以後のすべての base-tree の調査は、手動で rm するまで
    // 「another probe is building」と報告する。cleanup はレビューの最後にそれを掃除する。
    // 【補足】mkdirSync はディレクトリが既にあれば EEXIST で失敗するので、「作成できた者がロックを得る」排他制御として使える。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));

    runCleanup('pr-123');

    expect(mocks.rmSync).toHaveBeenCalledWith(
      '/repo/.qwen/tmp/review-pr-123-base.lock',
      { recursive: true, force: true },
    );
    // ...AND the host-side one, once the tree it guards is gone (the default
    // `existsSync` answer above): the lease-release reclaim skips locks, so
    // without this sweep a killed builder's lock outlived its tree and wedged
    // the next review of this PR for the whole staleness window — every ask
    // took EEXIST from `mkdirSync` and reported "another probe is building —
    // the fast path will then reuse it" over a tree this command had already
    // removed, a recovery that cannot happen.
    // …さらにホスト側のロックも、それが守るツリーが消えた後なら掃除する（上の既定の `existsSync` の応答）。リース解放時の回収は
    // ロックをスキップするので、この掃除がないと kill されたビルダーのロックがツリーより長く生き残り、古さの判定期間いっぱい
    // この PR の次のレビューを固まらせていた。すべての要求が `mkdirSync` から EEXIST を受け取り、このコマンドが既に削除した
    // ツリーについて「another probe is building — the fast path will then reuse it」と報告した。起こりえない回復である。
    expect(mocks.rmSync).toHaveBeenCalledWith(
      expect.stringMatching(
        /\/review-state\/[0-9a-f]{64}\/base-tree\/pr-123\/review-pr-123-base\.lock$/,
      ),
      { recursive: true, force: true },
    );
  });

  it('keeps the host-side base-tree build lock while its tree still stands', () => {
    // The release is keyed on the tree being GONE: a base tree that would not
    // delete may still have a killed builder's container writing into it, and
    // removing its lock lets the next review build over that tree at once,
    // where a lock that ages out at least holds the next build off for the
    // staleness window.
    // 解放はツリーが「消えている」ことをキーにする。削除できなかったベースツリーには、kill されたビルダーのコンテナがまだ書き込んでいる
    // 可能性があり、そのロックを外すと次のレビューがすぐにそのツリーの上でビルドしてしまう。期限切れで外れるロックなら、少なくとも
    // 古さの判定期間は次のビルドを待たせられる。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    mocks.existsSync.mockImplementation(
      (path: string) => path === '/repo/.qwen/tmp/review-pr-123-base',
    );

    runCleanup('pr-123');

    const hostSide = mocks.rmSync.mock.calls
      .map(([path]) => String(path))
      .filter((path) => path.includes('/review-state/'));
    expect(hostSide).toEqual([]);
  });

  it('never sweeps lease files, even for a target whose name collides with the lease prefix (#9205)', () => {
    // `safeTarget` flattens `lease` (and `./lease`) to `lease`, so a
    // file-review target with that name sweeps with a prefix that IS the
    // lease prefix: unguarded, the rmSync below deletes every live PR lease
    // — including another session's — and defeats the lock this PR adds.
    // Lease removal belongs to `clearReviewWorktreeLease` alone.
    // `safeTarget` は `lease`（と `./lease`）を `lease` に平坦化するので、その名前のファイルレビューの対象は、リースの接頭辞そのものを
    // 接頭辞としてスイープする。ガードがなければ、下の rmSync が生きているすべての PR のリース（他のセッションのものを含む）を削除し、
    // この PR が追加するロックを無効にしてしまう。リースの削除は `clearReviewWorktreeLease` だけが行う。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    mocks.existsSync.mockReturnValue(true);
    mocks.readdirSync.mockReturnValue(['qwen-review-lease-pr-123.json']);

    runCleanup('lease');

    expect(mocks.rmSync).not.toHaveBeenCalledWith(
      join('/repo/.qwen/tmp', 'qwen-review-lease-pr-123.json'),
      expect.anything(),
    );
    expect(
      mocks.writeStdoutLine.mock.calls.map((c) => String(c[0])).join('\n'),
    ).not.toContain('qwen-review-lease-pr-123.json');
  });

  it('sweeps the side files of a lease-named target that share the lease prefix', () => {
    // The guard keys on the real lease shape, not the bare prefix: a
    // file-review target named `lease` flattens to exactly the lease prefix,
    // so keying on the prefix alone skips its OWN side files and nothing else
    // ever removes them (`clearReviewWorktreeLease` no-ops off `pr-\d+`) —
    // permanent residue. Only files shaped `…-pr-<n>.json` are real leases.
    // ガードは素の接頭辞ではなく、本物のリースの形をキーにする。`lease` という名前のファイルレビューの対象はちょうどリースの接頭辞に
    // 平坦化されるので、接頭辞だけをキーにすると自分自身の付随ファイルをスキップしてしまい、それを削除するものは他にない
    // （`clearReviewWorktreeLease` は `pr-\d+` 以外では何もしない）。永久に残る残骸になる。本物のリースは `…-pr-<n>.json` の形のファイルだけ。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    mocks.existsSync.mockReturnValue(true);
    mocks.readdirSync.mockReturnValue([
      'qwen-review-lease-diff.txt',
      'qwen-review-lease-pr-999.json',
    ]);

    runCleanup('lease');

    const sideFile = join('/repo/.qwen/tmp', 'qwen-review-lease-diff.txt');
    expect(mocks.rmSync).toHaveBeenCalledWith(sideFile, {
      recursive: true,
      force: true,
    });
    // A live foreign lease survives the very same sweep.
    // 生きている他者のリースは、まさに同じスイープの中でも生き残る。
    expect(mocks.rmSync).not.toHaveBeenCalledWith(
      join('/repo/.qwen/tmp', 'qwen-review-lease-pr-999.json'),
      expect.anything(),
    );
  });

  it('still sweeps side files that match the target prefix', () => {
    // The positive control for the lease guard: the skip keys on the lease
    // prefix, not on the sweep itself.
    // リースのガードに対する肯定の対照: skip はスイープ自体ではなく、リースの接頭辞をキーにしている。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    mocks.existsSync.mockReturnValue(true);
    mocks.readdirSync.mockReturnValue(['qwen-review-local-diff.txt']);

    runCleanup('local');

    const sideFile = join('/repo/.qwen/tmp', 'qwen-review-local-diff.txt');
    expect(mocks.rmSync).toHaveBeenCalledWith(sideFile, {
      recursive: true,
      force: true,
    });
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      `Removed temp file: ${sideFile}`,
    );
  });

  it('keeps the record directory of a NON-CONVERGED reverse audit (#9206)', () => {
    // The loop writes its stop marker inside the record directory when it
    // runs to the round cap (or the budget) without converging, and clears
    // it on a clean convergence — so a marker on disk is exactly the run
    // whose certification history must survive the sweep for diagnosis.
    // ループは、収束せずにラウンド上限（または予算）まで走ると記録ディレクトリの中に停止マーカーを書き、きれいに収束したらそれを消す。
    // したがってディスク上にマーカーがある実行こそ、診断のために認証（certification）の履歴をスイープから守らなければならない実行である。
    // 【補足】reverse audit（逆監査）は /review の検証ループの一つ【推測】。ここでの保持（retention）判定には 3 つの信号があり、
    // このテストは信号 1（budget-stop.json の停止マーカー）を検証する。下の 2 つのテストが信号 2・3 を扱う。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    mocks.existsSync.mockReturnValue(true);
    mocks.readdirSync.mockReturnValue([
      'qwen-review-pr-123-fetch.json',
      'qwen-review-pr-123-fetch-prompts',
      'qwen-review-pr-123-diff.txt',
    ]);
    mocks.readFileSync.mockImplementation((path: string): string => {
      if (path.endsWith('budget-stop.json')) {
        return JSON.stringify({
          cause: 'round-cap',
          cap: 5,
          entry: 'reverse audit — did not converge within the 5-round cap of 5',
          entryZh: '反向审计——在 5 轮的反审轮数上限内未收敛',
          round: 6,
          remainingSeconds: 0,
          reserveSeconds: 0,
          atMs: Date.now(),
        });
      }
      // The fetch report without `fetchedAt`: the bypass audit skips itself.
      // `fetchedAt` を持たない fetch レポート: 書き込み監査（bypass audit）は自らスキップする。
      return JSON.stringify({});
    });

    runCleanup('pr-123');

    const removed = mocks.rmSync.mock.calls.map((c) => c[0]);
    expect(removed).toContain('/repo/.qwen/tmp/qwen-review-pr-123-fetch.json');
    expect(removed).toContain('/repo/.qwen/tmp/qwen-review-pr-123-diff.txt');
    expect(removed).not.toContain(
      '/repo/.qwen/tmp/qwen-review-pr-123-fetch-prompts',
    );
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'Kept /repo/.qwen/tmp/qwen-review-pr-123-fetch-prompts',
      ),
    );
  });

  it('keeps the record directory whose records predate the plan — a killed loop leaves no marker (#9206)', () => {
    // Signal 2: a loop KILLED mid-round stops without converging and
    // writes no marker; its records predate the retry's fresh plan
    // capture. The mtime comparison is what keeps that history — pinned
    // here against an inverted `<` or a slack/sign slip (#9259).
    // 信号 2: ラウンドの途中で kill されたループは、収束せずに止まりマーカーも書かない。その記録は再試行時の新しい plan の取得より古い。
    // その履歴を守るのが mtime の比較であり、ここでは `<` の反転や余裕幅・符号の取り違えに対して固定する（#9259）。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    mocks.existsSync.mockReturnValue(true);
    mocks.readdirSync.mockImplementation((p: string): string[] =>
      p === '/repo/.qwen/tmp'
        ? ['qwen-review-pr-123-fetch.json', 'qwen-review-pr-123-fetch-prompts']
        : ['reverse-audit--chunk-13--round-1--abc.txt'],
    );
    // No marker — the readFileSync default throws for budget-stop.json.
    // マーカーはない: readFileSync の既定値は budget-stop.json に対して例外を投げる。
    const planNow = Date.now();
    mocks.statSync.mockImplementation((p: string) => ({
      mtimeMs: p.endsWith('.json') ? planNow : Date.parse('2020-01-01'),
    }));

    runCleanup('pr-123');

    expect(mocks.rmSync).not.toHaveBeenCalledWith(
      '/repo/.qwen/tmp/qwen-review-pr-123-fetch-prompts',
      expect.anything(),
    );
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'Kept /repo/.qwen/tmp/qwen-review-pr-123-fetch-prompts',
      ),
    );
  });

  it('keeps the record directory whose plan is already gone — a second cleanup keeps what the first kept (#9213)', () => {
    // Signal 3: the first cleanup preserved the directory and swept the
    // plan beside it, so no marker read and no mtime comparison can run.
    // The directory that survived on that evidence must survive again —
    // and "Nothing to clean" must NOT print while something was kept.
    // 信号 3: 最初の cleanup がディレクトリを保持し、横にある plan を掃除したので、マーカーの読み取りも mtime の比較も実行できない。
    // その証拠に基づいて生き残ったディレクトリは再び生き残らなければならない。また、何かを保持したのに「Nothing to clean」と表示してはならない。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    mocks.existsSync.mockImplementation((p: string) => p === '/repo/.qwen/tmp');
    mocks.readdirSync.mockReturnValue(['qwen-review-pr-123-fetch-prompts']);

    runCleanup('pr-123');

    expect(mocks.rmSync).not.toHaveBeenCalledWith(
      '/repo/.qwen/tmp/qwen-review-pr-123-fetch-prompts',
      expect.anything(),
    );
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'Kept /repo/.qwen/tmp/qwen-review-pr-123-fetch-prompts',
      ),
    );
    expect(mocks.writeStdoutLine).not.toHaveBeenCalledWith(
      expect.stringContaining('Nothing to clean'),
    );
  });

  it('keeps the record directory on a PREVIOUS run’s marker — retention reads unfenced (#9213)', () => {
    // The fence drops a marker older than the plan capture — exactly the
    // marker a killed run left behind. Retention reading through the
    // fenced `readBudgetStop` would sweep the evidence #9206 reports;
    // this pins the unfenced read against that swap.
    // 期限のフェンス（fence）は plan の取得より古いマーカーを捨てる。それはまさに kill された実行が残したマーカーである。
    // 保持判定がフェンス付きの `readBudgetStop` 経由で読むと、#9206 が報告する証拠を掃除してしまう。
    // このテストは、フェンスなしの読み取りがそれに差し替えられないよう固定する。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    mocks.existsSync.mockReturnValue(true);
    mocks.readdirSync.mockImplementation((p: string): string[] =>
      p === '/repo/.qwen/tmp'
        ? ['qwen-review-pr-123-fetch.json', 'qwen-review-pr-123-fetch-prompts']
        : [],
    );
    const planNow = Date.now();
    mocks.statSync.mockImplementation((p: string) => {
      if (p.endsWith('.json')) return { mtimeMs: planNow };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    mocks.readFileSync.mockImplementation((path: string): string => {
      if (path.endsWith('budget-stop.json')) {
        // A stop from HOURS before the plan capture — the fenced reader
        // (deadline.ts's own tests pin this) returns null for it.
        // plan 取得の何時間も前の停止。フェンス付きの読み取り（deadline.ts 自身のテストが固定している）はこれに null を返す。
        return JSON.stringify({
          cause: 'round-cap',
          cap: 5,
          entry: 'reverse audit — did not converge within the 5-round cap',
          entryZh: '反向审计——在 5 轮的反审轮数上限内未收敛',
          round: 6,
          remainingSeconds: 0,
          reserveSeconds: 0,
          atMs: Date.parse('2020-01-01'),
        });
      }
      return JSON.stringify({});
    });

    runCleanup('pr-123');

    expect(mocks.rmSync).not.toHaveBeenCalledWith(
      '/repo/.qwen/tmp/qwen-review-pr-123-fetch-prompts',
      expect.anything(),
    );
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'Kept /repo/.qwen/tmp/qwen-review-pr-123-fetch-prompts',
      ),
    );
  });

  it('still sweeps the record directory once the loop converged (#9206)', () => {
    // A converged run cleared its marker (`refuseConverged` removes it): the
    // certification history earned nothing, and the sweep takes it like any
    // other side file. Same entries as the retention test, no marker.
    // 収束した実行はマーカーを消している（`refuseConverged` が削除する）。認証の履歴には残す価値がなく、スイープは他の付随ファイルと
    // 同じように削除する。保持テストと同じエントリで、マーカーなし。
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    mocks.existsSync.mockReturnValue(true);
    mocks.readdirSync.mockReturnValue([
      'qwen-review-pr-123-fetch.json',
      'qwen-review-pr-123-fetch-prompts',
    ]);
    mocks.readFileSync.mockReturnValue(JSON.stringify({}));

    runCleanup('pr-123');

    expect(mocks.rmSync).toHaveBeenCalledWith(
      '/repo/.qwen/tmp/qwen-review-pr-123-fetch-prompts',
      { recursive: true, force: true },
    );
  });
});

// 【補足】書き込み監査の純粋関数 findUnsanctionedIssueComments() の検証。PR の Issue コメント（会話欄のコメント）のうち、
// レビュー実行アカウントが監査の時間窓（since 以降）に投稿・編集したものを「submit を経由しない書き込み」の候補として返す。
// 戻り値は posted（窓内で新規投稿）と edited（窓より前の投稿を窓内で編集）の 2 種類。
describe('findUnsanctionedIssueComments', () => {
  const since = '2026-07-24T08:00:00Z';
  const comment = (over: Partial<RawIssueComment> & { id: number }) =>
    ({
      user: { login: 'reviewer' },
      created_at: '2026-07-24T09:00:00Z',
      ...over,
    }) as RawIssueComment;

  // 【補足】レビュー実行アカウントのものだけを、ログイン名の大文字小文字を区別せずに数え、窓より 1 秒でも前のものは除外する。
  it('keeps only the reviewing account inside the window, case-insensitively', () => {
    const got = findUnsanctionedIssueComments(
      [
        comment({ id: 1 }),
        comment({ id: 2, user: { login: 'Reviewer' } }),
        comment({ id: 3, user: { login: 'someone-else' } }),
        comment({ id: 4, created_at: '2026-07-24T07:59:59Z' }),
      ],
      'reviewer',
      since,
    );
    expect(got.posted.map((c) => c.id)).toEqual([1, 2]);
    expect(got.edited).toEqual([]);
  });

  // 【補足】窓より前に作られ窓内で更新されたコメントは edited、更新も窓より前なら対象外。
  it('classifies a pre-window comment edited inside the window as an edit', () => {
    const got = findUnsanctionedIssueComments(
      [
        comment({
          id: 5,
          created_at: '2026-07-24T07:00:00Z',
          updated_at: '2026-07-24T09:00:00Z',
        }),
        comment({
          id: 6,
          created_at: '2026-07-24T07:00:00Z',
          updated_at: '2026-07-24T07:00:00Z',
        }),
      ],
      'reviewer',
      since,
    );
    expect(got.edited.map((c) => c.id)).toEqual([5]);
    expect(got.posted).toEqual([]);
  });

  it('still flags a comment that merely QUOTES an automation marker mid-body', () => {
    // The filter is anchored to the body start: a hand-posted summary quoting
    // a marked bot comment (or hiding the marker mid-body) stays visible.
    // フィルタは本文の先頭に固定されている。印付きのボットコメントを引用した手書きの要約（あるいは本文の途中に印を隠したもの）は見えたままになる。
    const got = findUnsanctionedIssueComments(
      [
        comment({
          id: 9,
          body: 'summary quoting:\n<!-- qwen-triage stage=1 -->',
        }),
      ],
      'reviewer',
      since,
    );
    expect(got.posted.map((c) => c.id)).toEqual([9]);
  });

  // 【補足】CI ではレビューと自動化ワークフローが同じボットアカウントで投稿するため、本文の先頭に `<!-- qwen-` の印を持つ
  // 自動化コメントは監査対象から外す。
  it('drops comments carrying the repo automation marker — CI shares the bot account', () => {
    const got = findUnsanctionedIssueComments(
      [
        comment({
          id: 7,
          body: '<!-- qwen-pr-precheck:manual-required -->\nchecks…',
        }),
        comment({ id: 8, body: 'a human sentence' }),
      ],
      'reviewer',
      since,
    );
    expect(got.posted.map((c) => c.id)).toEqual([8]);
  });

  // 【補足】著者や作成日時のないコメントは推測せずに除外する（誤検出を避けるため）。
  it('drops comments with no author or no timestamp instead of guessing', () => {
    const got = findUnsanctionedIssueComments(
      [
        comment({ id: 1, user: null }),
        comment({ id: 2, created_at: undefined }),
      ],
      'reviewer',
      since,
    );
    expect(got.posted).toEqual([]);
    expect(got.edited).toEqual([]);
  });
});

// 【補足】PR レビュー（Approve / Comment / Request changes の単位）の監査。`qwen review submit` が成功時に残すレシート（receipt）に
// 記録されたレビュー ID は正規の投稿なので除外し、それ以外の窓内の自アカウントのレビューを検出する。
describe('findUnsanctionedReviews', () => {
  const since = '2026-07-24T08:00:00Z';
  const review = (over: Partial<RawReview> & { id: number }) =>
    ({
      user: { login: 'reviewer' },
      state: 'COMMENTED',
      submitted_at: '2026-07-24T09:00:00Z',
      ...over,
    }) as RawReview;

  it('flags in-window reviews by the account that the receipt does not vouch for', () => {
    const got = findUnsanctionedReviews(
      [
        review({ id: 1 }),
        review({ id: 2, user: { login: 'someone-else' } }),
        review({ id: 3, submitted_at: '2026-07-24T07:00:00Z' }),
      ],
      'reviewer',
      since,
      new Set(),
    );
    expect(got.map((r) => r.id)).toEqual([1]);
  });

  it('excludes every receipt-vouched review id, not just the last', () => {
    // Two sanctioned submits in one window (drift restart) — both ids are on
    // the receipt, and NEITHER may be flagged.
    // 1 つの時間窓に正規の submit が 2 回ある場合（drift による再起動）、両方の ID がレシートに載っており、どちらも検出してはならない。
    const got = findUnsanctionedReviews(
      [review({ id: 1 }), review({ id: 2 }), review({ id: 3 })],
      'reviewer',
      since,
      new Set([2, 3]),
    );
    expect(got.map((r) => r.id)).toEqual([1]);
  });
});

// 【補足】runCleanup() 経由での書き込み監査の統合的な検証。fetch-pr が書いたレポート（qwen-review-pr-<n>-fetch.json）から
// PR 番号・リポジトリ・取得時刻（fetchedAt = 監査の窓の開始）・ホストを読み、gh で窓内のコメントを取得して警告を出す。
describe('runCleanup — bypass-write audit', () => {
  const fetchReport = JSON.stringify({
    prNumber: '123',
    ownerRepo: 'acme/widgets',
    fetchedAt: '2026-07-24T08:00:00Z',
    host: 'ghe.example.com',
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // Implementations survive `clearAllMocks`, so a `mockReturnValue` set in
    // the other describe would otherwise decide what this one's directory
    // sweep sees — the same drift the sibling beforeEach pins against.
    // 実装は `clearAllMocks` の後も残るので、別の describe で設定した `mockReturnValue` が、この describe のディレクトリスイープの結果を
    // 決めてしまう。兄弟の beforeEach が防いでいるのと同じずれ。
    mocks.readdirSync.mockReturnValue([]);
    mocks.lstatSync.mockReturnValue({
      isSymbolicLink: () => false,
      isDirectory: () => true,
    });
    mocks.existsSync.mockReturnValue(false);
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    mocks.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    mocks.currentUser.mockReturnValue('reviewer');
    mocks.ghApiAll.mockReturnValue([]);
    // Same leak class: the Aone audit describe steers the dispatch, and a
    // leaked 'aone' would reroute every gh-path test here through a1.
    // 同じ種類の漏れ: Aone の監査の describe は分岐を操作するので、'aone' が漏れると、ここの gh 経路のテストがすべて a1 経由に変わってしまう。
    mocks.detectPlatformKind.mockReturnValue('github');
  });

  // 【補足】窓内にレビュー実行アカウントが投稿したコメントだけが警告され、Enterprise ホストが設定され、警告文に正規の手段
  // （qwen review submit）が案内されることを確認する。
  it('flags reviewer issue comments posted inside the window', () => {
    mocks.readFileSync.mockReturnValue(fetchReport);
    mocks.ghApiAll.mockReturnValue([
      {
        id: 42,
        user: { login: 'reviewer' },
        created_at: '2026-07-24T09:02:32Z',
        html_url: 'https://ghe.example.com/acme/widgets/pull/123#c42',
      },
      {
        id: 43,
        user: { login: 'pr-author' },
        created_at: '2026-07-24T09:03:00Z',
      },
    ]);

    runCleanup('pr-123');

    expect(mocks.readFileSync).toHaveBeenCalledWith(
      '/repo/.qwen/tmp/qwen-review-pr-123-fetch.json',
      'utf8',
    );
    expect(mocks.setGhHost).toHaveBeenCalledWith('ghe.example.com');
    expect(mocks.ghApiAll).toHaveBeenCalledWith(
      expect.stringContaining('repos/acme/widgets/issues/123/comments'),
    );
    const warnings = mocks.writeStdoutLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('warning:'));
    expect(warnings.join('\n')).toContain('posted comment 42');
    expect(warnings.join('\n')).not.toContain('comment 43');
    expect(warnings.join('\n')).toContain('qwen review submit');
  });

  it('stays silent when the window is clean', () => {
    mocks.readFileSync.mockReturnValue(fetchReport);
    mocks.ghApiAll.mockReturnValue([
      {
        id: 7,
        user: { login: 'pr-author' },
        created_at: '2026-07-24T09:00:00Z',
      },
    ]);

    runCleanup('pr-123');

    const warnings = mocks.writeStdoutLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('warning:'));
    expect(warnings).toEqual([]);
  });

  // 【補足】監査の前提となるレポートがない、または古い形式なら、gh を呼ばずに監査をスキップし、その理由を stderr に記録する。
  it('skips the audit without gh calls when the fetch report is absent or pre-fetchedAt, and names the skip', () => {
    runCleanup('pr-123'); // report missing (readFileSync throws) （レポートがない: readFileSync が例外を投げる）
    mocks.readFileSync.mockReturnValue(
      JSON.stringify({ prNumber: '123', ownerRepo: 'acme/widgets' }),
    );
    runCleanup('pr-123'); // old report without fetchedAt （fetchedAt を持たない古いレポート）

    expect(mocks.ghApiAll).not.toHaveBeenCalled();
    expect(mocks.setGhHost).not.toHaveBeenCalled();
    const notes = mocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('note: bypass audit skipped'));
    expect(notes.some((l) => l.includes('no fetch report'))).toBe(true);
    expect(notes.some((l) => l.includes('no fetchedAt'))).toBe(true);
  });

  // 【補足】レポートが別の PR のものなら、誤った PR を監査しないようスキップする。
  it('skips when the fetch report names a different PR than the cleanup target', () => {
    mocks.readFileSync.mockReturnValue(
      JSON.stringify({
        prNumber: '999',
        ownerRepo: 'acme/widgets',
        fetchedAt: '2026-07-24T08:00:00Z',
      }),
    );

    runCleanup('pr-123');

    expect(mocks.ghApiAll).not.toHaveBeenCalled();
    const notes = mocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('note: bypass audit skipped'));
    expect(notes.some((l) => l.includes('for PR 999'))).toBe(true);
  });

  it('clears any prior Enterprise host for a github.com report (host: null)', () => {
    // setGhHost(undefined) is what un-routes gh after an Enterprise review in
    // the same process; only the Enterprise fixture was asserted before.
    // setGhHost(undefined) は、同じプロセス内で Enterprise のレビューの後に gh の向き先を元に戻すもの。以前は Enterprise のフィクスチャしか検証していなかった。
    mocks.readFileSync.mockReturnValue(
      JSON.stringify({
        prNumber: '123',
        ownerRepo: 'acme/widgets',
        fetchedAt: '2026-07-24T08:00:00Z',
        host: null,
      }),
    );
    mocks.ghApiAll.mockReturnValue([
      {
        id: 9,
        user: { login: 'reviewer' },
        created_at: '2026-07-24T09:00:00Z',
      },
    ]);

    runCleanup('pr-123');

    expect(mocks.setGhHost).toHaveBeenCalledWith(undefined);
    const warnings = mocks.writeStdoutLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('warning:'));
    expect(warnings.join('\n')).toContain('posted comment 9');
  });

  it('restores the prior gh host after the audit instead of leaking the override', () => {
    // A host set before cleanup ran must be back in place afterwards — the
    // audit's Enterprise override is scoped to the audit block.
    // cleanup の実行前に設定されていたホストは、実行後に元に戻っていなければならない。監査での Enterprise の上書きは監査ブロックの中だけに限る。
    mocks.getGhHost.mockReturnValue('prior.example.com');
    mocks.readFileSync.mockReturnValue(
      JSON.stringify({
        prNumber: '123',
        ownerRepo: 'acme/widgets',
        fetchedAt: '2026-07-24T08:00:00Z',
        host: 'ghe.example.com',
      }),
    );
    mocks.ghApiAll.mockReturnValue([]);

    runCleanup('pr-123');

    // Override applied, then the prior host restored (the last call).
    // 上書きを適用し、その後で以前のホストに戻す（最後の呼び出し）。
    expect(mocks.setGhHost).toHaveBeenCalledWith('ghe.example.com');
    expect(mocks.setGhHost).toHaveBeenLastCalledWith('prior.example.com');
  });

  // 【補足】窓内にコメントが 1 件もなければ、gh への追加呼び出し（currentUser）を省く。
  it('does not resolve the current user when the window has no comments at all', () => {
    mocks.readFileSync.mockReturnValue(fetchReport);
    mocks.ghApiAll.mockReturnValue([]);

    runCleanup('pr-123');

    expect(mocks.currentUser).not.toHaveBeenCalled();
  });

  it('reaches back past the recorded opening by the clock-skew allowance', () => {
    // fetchedAt 08:00:00 → boundary 07:58:00; a comment at 07:58:30 predates
    // the recorded opening but only by less than the allowance, so a fast
    // local clock cannot hide it.
    // fetchedAt 08:00:00 → 境界は 07:58:00。07:58:30 のコメントは記録された開始時刻より前だが、その差は許容幅より小さいので、
    // ローカル時計が進んでいてもそれを隠せない。
    // 【補足】クロックスキュー（clock skew: マシン間の時計のずれ）に備え、窓の開始を 2 分前倒ししていることを、API に渡す since パラメータでも確認している。
    mocks.readFileSync.mockReturnValue(fetchReport);
    mocks.ghApiAll.mockImplementation((path: string) =>
      path.includes('/issues/')
        ? [
            {
              id: 11,
              user: { login: 'reviewer' },
              created_at: '2026-07-24T07:58:30Z',
            },
          ]
        : [],
    );

    runCleanup('pr-123');

    const warnings = mocks.writeStdoutLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('warning:'));
    expect(warnings.join('\n')).toContain('posted comment 11');
    expect(
      String(
        mocks.ghApiAll.mock.calls.find(([p]) =>
          String(p).includes('/issues/'),
        )![0],
      ),
    ).toContain(encodeURIComponent('2026-07-24T07:58:00.000Z'));
  });

  // 【補足】drift（PR 先端の移動）による再起動で fetchedAt が後ろにずれても、auditSince（最初の窓の開始）から監査することを確認する。
  it('audits from auditSince when drift restarts pushed fetchedAt forward', () => {
    mocks.readFileSync.mockReturnValue(
      JSON.stringify({
        prNumber: '123',
        ownerRepo: 'acme/widgets',
        fetchedAt: '2026-07-24T10:00:00Z',
        auditSince: '2026-07-24T08:00:00Z',
        host: null,
      }),
    );
    mocks.ghApiAll.mockImplementation((path: string) =>
      path.includes('/issues/')
        ? [
            {
              id: 12,
              user: { login: 'reviewer' },
              created_at: '2026-07-24T08:30:00Z',
            },
          ]
        : [],
    );

    runCleanup('pr-123');

    const warnings = mocks.writeStdoutLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('warning:'));
    expect(warnings.join('\n')).toContain('posted comment 12');
  });

  // 【補足】窓より前に作られ窓内で編集されたコメントについて、ID・編集時刻・URL を含む警告文が runCleanup 経由で出力されることを確認する。
  it('renders the edited-comment warning with id, timestamp and URL through runCleanup', () => {
    mocks.readFileSync.mockReturnValue(fetchReport);
    mocks.ghApiAll.mockImplementation((path: string) =>
      path.includes('/issues/')
        ? [
            {
              id: 21,
              user: { login: 'reviewer' },
              created_at: '2026-07-24T06:00:00Z',
              updated_at: '2026-07-24T09:10:00Z',
              html_url: 'https://ghe.example.com/acme/widgets/pull/123#c21',
            },
          ]
        : [],
    );

    runCleanup('pr-123');

    const warnings = mocks.writeStdoutLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('warning:'));
    expect(warnings.join('\n')).toContain(
      'edited comment 21 at 2026-07-24T09:10:00Z — https://ghe.example.com/acme/widgets/pull/123#c21',
    );
  });

  // 【補足】submit のレシート（submit-receipt.json の reviewId）にあるレビューは正規の投稿として警告せず、レシートのない窓内のレビューだけを
  // 警告することと、警告の末尾の案内文（footer）の文言を検証する。
  it('flags an in-window review with no receipt, and spares the receipt-vouched one', () => {
    mocks.readFileSync.mockImplementation((path: string) => {
      if (String(path).endsWith('submit-receipt.json')) {
        return JSON.stringify({ reviewId: 500 });
      }
      return fetchReport;
    });
    mocks.ghApiAll.mockImplementation((path: string) =>
      path.includes('/reviews')
        ? [
            {
              id: 500,
              user: { login: 'reviewer' },
              state: 'COMMENT',
              submitted_at: '2026-07-24T09:00:00Z',
            },
            {
              id: 501,
              user: { login: 'reviewer' },
              state: 'APPROVED',
              submitted_at: '2026-07-24T09:05:00Z',
              html_url: 'https://ghe.example.com/acme/widgets/pull/123#r501',
            },
          ]
        : [],
    );

    runCleanup('pr-123');

    const warnings = mocks.writeStdoutLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('warning:'));
    expect(warnings.join('\n')).toContain('review 501 (APPROVED)');
    expect(warnings.join('\n')).toContain('no submit receipt vouches for it');
    expect(warnings.join('\n')).not.toContain('review 500');
    // The footer leads with the benign explanation — a same-account write is
    // usually external (you, a bot, or a concurrent workflow under the same
    // login) — names the account, and qualifies the bypass claim instead of
    // asserting a gate bypass outright. A concurrent same-account write on an
    // observe-only run must not read as "you bypassed the submit gate".
    // footer は穏当な説明から始める（同じアカウントによる書き込みは、多くの場合外部のもの: あなた自身、ボット、同じログインで並行して動く
    // ワークフロー）。アカウント名を示し、ゲートの迂回を断定せず条件付きで述べる。観察専用の実行で同じアカウントが並行して書き込んだ場合に、
    // 「あなたが submit のゲートを迂回した」と読めてはならない。
    expect(warnings.join('\n')).toContain('likely cause is benign');
    // Pin the interpolation SHAPE `(${me})`, not the bare word — the header
    // also says "reviewing account", so `toContain('reviewer')` would stay
    // green even if the account name were dropped from the footer.
    // 素の単語ではなく、埋め込みの形 `(${me})` を固定する。ヘッダーにも「reviewing account」とあるので、`toContain('reviewer')` では
    // footer からアカウント名が抜けても緑のままになってしまう。
    expect(warnings.join('\n')).toContain('(reviewer)');
    expect(warnings.join('\n')).toMatch(/real bypass of that gate only if/);
    // The relay instruction is the sentence that actually moves the warning to
    // a human — the rest of the audit is inert without it, so pin it here.
    // 中継の指示（Relay this warning verbatim）こそが警告を人間に届ける文であり、それがなければ監査の残りは効果を持たない。だからここで固定する。
    // 【補足】この警告はモデル（/review を実行中の AI）が読むので、「そのまま人間に伝えよ」という指示文がないと握りつぶされうる。
    expect(warnings.join('\n')).toContain('Relay this warning verbatim');
    // The footer's platform noun is contract text relayed verbatim.
    // footer のプラットフォームを表す名詞（PR）は、そのまま中継される契約上の文言である。
    expect(warnings.join('\n')).toContain('writes to the PR');
  });

  // 【補足】レシートが複数の ID（reviewIds）を持つ場合、そのすべてを正規の投稿として扱う。
  it('spares every review in a multi-id receipt (two sanctioned submits in one window)', () => {
    mocks.readFileSync.mockImplementation((path: string) => {
      if (String(path).endsWith('submit-receipt.json')) {
        return JSON.stringify({ reviewIds: [500, 502] });
      }
      return fetchReport;
    });
    mocks.ghApiAll.mockImplementation((path: string) =>
      path.includes('/reviews')
        ? [
            {
              id: 500,
              user: { login: 'reviewer' },
              state: 'COMMENT',
              submitted_at: '2026-07-24T09:00:00Z',
            },
            {
              id: 502,
              user: { login: 'reviewer' },
              state: 'COMMENT',
              submitted_at: '2026-07-24T09:05:00Z',
            },
          ]
        : [],
    );

    runCleanup('pr-123');

    const warnings = mocks.writeStdoutLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('warning:'));
    // Both are receipt-vouched → no bypass warning at all.
    // 両方ともレシートで保証されている → 迂回の警告は一切出ない。
    expect(warnings.join('\n')).not.toContain('review 500');
    expect(warnings.join('\n')).not.toContain('review 502');
  });

  // 【補足】fetch レポートが不正な形（JSON でない、必須項目がない、owner/repo の形でない）なら、GitHub に一切アクセスせず、
  // 理由を明示して監査をスキップする。ownerRepo の形の検査は、パストラバーサル（`../`）を含む値で API の経路を
  // 組み立てないための安全策でもある【推測】。
  it('names each malformed-report shape and never reaches GitHub', () => {
    const cases: Array<[string, string]> = [
      ['not json at all {', 'not valid JSON'],
      [
        JSON.stringify({ fetchedAt: '2026-07-24T08:00:00Z' }),
        'missing prNumber/ownerRepo',
      ],
      [
        JSON.stringify({
          prNumber: '123',
          ownerRepo: 'evil repo/../../x',
          fetchedAt: '2026-07-24T08:00:00Z',
        }),
        'not owner/repo-shaped',
      ],
    ];
    for (const [raw, expected] of cases) {
      vi.clearAllMocks();
      mocks.readFileSync.mockReturnValue(raw);
      runCleanup('pr-123');
      expect(mocks.ghApiAll).not.toHaveBeenCalled();
      const notes = mocks.writeStderrLine.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.startsWith('note: bypass audit skipped'));
      expect(notes.join('\n')).toContain(expected);
    }
  });

  // 【補足】ファイルが「ない」（ENOENT）と「読めない」（EACCES）を区別して報告する。
  it('distinguishes an unreadable report from an absent one', () => {
    mocks.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error('EACCES: permission denied'), {
        code: 'EACCES',
      });
    });

    runCleanup('pr-123');

    const notes = mocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('note: bypass audit skipped'));
    expect(notes.join('\n')).toContain('cannot read fetch report (EACCES)');
    expect(notes.join('\n')).not.toContain('no fetch report');
  });

  // 【補足】gh が失敗したとき、汎用的なラッパーのメッセージ（Command failed…）ではなく、stderr の最初の空でない行（実際の原因）を表示する。
  it('surfaces the first non-empty stderr line when gh fails, not the generic wrapper', () => {
    mocks.readFileSync.mockReturnValue(fetchReport);
    mocks.ghApiAll.mockImplementation(() => {
      throw Object.assign(new Error('Command failed: gh api …'), {
        stderr: '\ngh: Not authenticated. Run gh auth login.\n',
      });
    });

    runCleanup('pr-123');

    const notes = mocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('note: bypass audit skipped'));
    expect(notes.join('\n')).toContain('gh: Not authenticated');
  });

  // 【補足】監査は補助的な仕掛け線なので、監査自体が失敗しても後片付けは失敗させず、リースも解放する。
  it('never fails the cleanup when the audit itself fails', () => {
    mocks.readFileSync.mockReturnValue(fetchReport);
    mocks.ghApiAll.mockImplementation(() => {
      throw new Error('gh: not authenticated');
    });

    expect(() => runCleanup('pr-123')).not.toThrow();
    expect(mocks.clearReviewWorktreeLease).toHaveBeenCalled();
  });
});

// 【補足】Aone 版の書き込み監査の純粋関数 findUnsanctionedAoneComments() の検証。GitHub 版と異なり、時刻はエポックミリ秒で比較し、
// レシートで保証されたコメント ID の集合を引数で受け取る。
describe('findUnsanctionedAoneComments', () => {
  // Window boundary as epoch milliseconds; Aone stamps a NUMERIC utc offset
  // (+08:00), so the fixtures carry it — the lexicographic comparison the
  // gh twin uses would misorder every one of them.
  // 窓の境界はエポックミリ秒。Aone は数値の UTC オフセット（+08:00）を付けるので、フィクスチャもそれを持つ。gh 版が使う辞書順の比較では、
  // それらすべての順序を誤ってしまう。
  const sinceMs = Date.parse('2026-07-24T00:30:00.000Z');
  const comment = (over: Partial<RawAoneComment> & { id: number }) =>
    ({
      author: { username: 'reviewer' },
      // 2026-07-24T09:00:00+08:00 = 01:00Z — inside the window.
      // 2026-07-24T09:00:00+08:00 = 01:00Z。窓の内側。
      createdAt: '2026-07-24T09:00:00+08:00',
      ...over,
    }) as RawAoneComment;

  it('keeps only the authenticated account inside the window, case-insensitively', () => {
    const got = findUnsanctionedAoneComments(
      [
        comment({ id: 1 }),
        comment({ id: 2, author: { username: 'Reviewer' } }),
        comment({ id: 3, author: { username: 'someone-else' } }),
        // 2026-07-24T08:15:00+08:00 = 00:15Z — BEFORE the 00:30Z boundary.
        // 2026-07-24T08:15:00+08:00 = 00:15Z。00:30Z の境界より前。
        comment({ id: 4, createdAt: '2026-07-24T08:15:00+08:00' }),
      ],
      'reviewer',
      sinceMs,
      new Set(),
    );
    expect(got.posted.map((c) => c.id)).toEqual([1, 2]);
    expect(got.edited).toEqual([]);
  });

  // 【補足】文字列の辞書順ではなく、Date.parse() で時刻（instant）に変換して比較していることを、両方向の反例で確認する。
  it('compares instants, not wall-clock strings, in both directions', () => {
    const got = findUnsanctionedAoneComments(
      [
        // 00:15Z — OUTSIDE the window, yet its wall-clock string
        // ('…T08:15…') sorts AFTER the boundary's ('…T00:30…'): a
        // lexicographic comparison would flag it.
        // 00:15Z で窓の外側だが、その壁時計の文字列（'…T08:15…'）は境界の文字列（'…T00:30…'）より後に並ぶ。辞書順の比較だとこれを検出してしまう。
        comment({ id: 1, createdAt: '2026-07-24T08:15:00+08:00' }),
        // The previous day's 16:45-08:00 = 00:45Z — INSIDE the window,
        // yet its string sorts BEFORE the boundary's date: a lexicographic
        // comparison would drop it.
        // 前日の 16:45-08:00 = 00:45Z で窓の内側だが、その文字列は境界の日付より前に並ぶ。辞書順の比較だとこれを落としてしまう。
        comment({ id: 2, createdAt: '2026-07-23T16:45:00-08:00' }),
      ],
      'reviewer',
      sinceMs,
      new Set(),
    );
    expect(got.posted.map((c) => c.id)).toEqual([2]);
  });

  it('excludes every receipt-vouched comment id, not just the last', () => {
    // Two sanctioned submits in one window (drift restart) — both ids are on
    // the receipt, and NEITHER may be flagged.
    // 1 つの時間窓に正規の submit が 2 回ある場合（drift による再起動）、両方の ID がレシートに載っており、どちらも検出してはならない。
    const got = findUnsanctionedAoneComments(
      [comment({ id: 1 }), comment({ id: 2 }), comment({ id: 3 })],
      'reviewer',
      sinceMs,
      new Set([2, 3]),
    );
    expect(got.posted.map((c) => c.id)).toEqual([1]);
  });

  it('excludes a vouched comment from the EDITED arm too, not only the posted one', () => {
    // The vouch sits in the shared `relevant` filter: a submit-posted
    // comment whose updatedAt bumps inside the window (a hand-edit of
    // submit's own summary, or a backend state flip) must not be flagged
    // as an edited bypass.
    // 保証の判定は共通の `relevant` フィルタにある。submit が投稿したコメントの updatedAt が窓内で更新された場合
    // （submit 自身の要約を手で編集した、またはバックエンドの状態が反転した）、編集による迂回として検出してはならない。
    const got = findUnsanctionedAoneComments(
      [
        comment({
          id: 9,
          // 2026-07-23T23:00Z — before the window …
          // 2026-07-23T23:00Z。窓より前…
          createdAt: '2026-07-24T07:00:00+08:00',
          // … bumped at 2026-07-24T01:10Z — inside it.
          // …2026-07-24T01:10Z に更新。窓の内側。
          updatedAt: '2026-07-24T09:10:00+08:00',
        }),
      ],
      'reviewer',
      sinceMs,
      new Set([9]),
    );
    expect(got.posted).toEqual([]);
    expect(got.edited).toEqual([]);
  });

  it('classifies a pre-window comment edited inside the window as an edit', () => {
    const got = findUnsanctionedAoneComments(
      [
        comment({
          id: 5,
          // 2026-07-23T23:00Z — before the window …
          // 2026-07-23T23:00Z。窓より前…
          createdAt: '2026-07-24T07:00:00+08:00',
          // … edited at 2026-07-24T01:10Z — inside it.
          // …2026-07-24T01:10Z に編集。窓の内側。
          updatedAt: '2026-07-24T09:10:00+08:00',
        }),
        comment({
          id: 6,
          createdAt: '2026-07-24T07:00:00+08:00',
          updatedAt: '2026-07-24T07:00:00+08:00',
        }),
      ],
      'reviewer',
      sinceMs,
      new Set(),
    );
    expect(got.edited.map((c) => c.id)).toEqual([5]);
    expect(got.posted).toEqual([]);
  });

  // 【補足】本文（Aone では note）の先頭に自動化の印があるコメントは除外し、本文の途中で引用しているだけのものは除外しない。
  it('drops comments carrying the repo automation marker, but not ones merely quoting it', () => {
    const got = findUnsanctionedAoneComments(
      [
        comment({
          id: 7,
          note: '<!-- qwen-pr-precheck:manual-required -->\nchecks…',
        }),
        comment({
          id: 8,
          note: 'summary quoting:\n<!-- qwen-triage stage=1 -->',
        }),
      ],
      'reviewer',
      sinceMs,
      new Set(),
    );
    expect(got.posted.map((c) => c.id)).toEqual([8]);
  });

  // 【補足】著者・時刻がない、または時刻を解析できない（Date.parse が NaN）コメントは、推測せず除外する。
  it('drops comments with no author, no timestamp, or an unparseable one instead of guessing', () => {
    const got = findUnsanctionedAoneComments(
      [
        comment({ id: 1, author: null }),
        comment({ id: 2, createdAt: undefined }),
        comment({ id: 3, createdAt: 'not a timestamp' }),
      ],
      'reviewer',
      sinceMs,
      new Set(),
    );
    expect(got.posted).toEqual([]);
    expect(got.edited).toEqual([]);
  });
});

// 【補足】runCleanup() 経由の Aone 版の書き込み監査。プラットフォーム判定を 'aone' に固定し、a1 CLI（a1Json）の応答をモックする。
describe('runCleanup — Aone bypass-write audit', () => {
  const aoneFetchReport = JSON.stringify({
    prNumber: '123',
    ownerRepo: 'maxcompute/odps_src',
    fetchedAt: '2026-07-24T08:00:00Z',
    host: 'gitlab.alibaba-inc.com',
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readdirSync.mockReturnValue([]);
    mocks.lstatSync.mockReturnValue({
      isSymbolicLink: () => false,
      isDirectory: () => true,
    });
    mocks.existsSync.mockReturnValue(false);
    mocks.execFileSync.mockReturnValue(Buffer.from(''));
    mocks.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    mocks.detectPlatformKind.mockReturnValue('aone');
    mocks.aoneWhoamiAccount.mockReturnValue('reviewer');
    mocks.a1Json.mockReturnValue([]);
  });

  const warnings = () =>
    mocks.writeStdoutLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('warning:'));

  it('routes the audit through a1, never gh, and flags an in-window same-account comment', () => {
    mocks.readFileSync.mockReturnValue(aoneFetchReport);
    mocks.a1Json.mockReturnValue([
      {
        id: 777,
        note: 'hand-posted summary',
        author: { username: 'reviewer' },
        createdAt: '2026-07-24T17:02:32+08:00', // 09:02Z — inside the window （09:02Z。窓の内側）
        path: 'src/foo.ts',
        line: 12,
      },
      {
        id: 778,
        note: 'author reply',
        author: { username: 'pr-author' },
        createdAt: '2026-07-24T17:03:00+08:00',
      },
    ]);

    runCleanup('pr-123');

    // The dispatch saw the recorded host; BOTH comment-list queries rode a1
    // with the report's coordinates (the default list plus the --resolved
    // union half) — and nothing touched the gh seam.
    // 分岐は記録されたホストを見た。2 つのコメント一覧の問い合わせ（既定の一覧と、--resolved で取得する和集合のもう半分）は
    // どちらもレポートの座標で a1 を通り、gh の接点には何も触れていない。
    expect(mocks.detectPlatformKind).toHaveBeenCalledWith({
      host: 'gitlab.alibaba-inc.com',
    });
    expect(mocks.a1Json).toHaveBeenCalledWith(
      'repo',
      'mr',
      'comment',
      'list',
      '--mr',
      '123',
      '--repo',
      'maxcompute/odps_src',
    );
    expect(mocks.a1Json).toHaveBeenCalledWith(
      'repo',
      'mr',
      'comment',
      'list',
      '--mr',
      '123',
      '--repo',
      'maxcompute/odps_src',
      '--resolved',
    );
    expect(mocks.ghApiAll).not.toHaveBeenCalled();
    expect(mocks.setGhHost).not.toHaveBeenCalled();
    expect(warnings().join('\n')).toContain(
      'posted comment 777 at 2026-07-24T17:02:32+08:00 on src/foo.ts:12',
    );
    expect(warnings().join('\n')).not.toContain('778');
    expect(warnings().join('\n')).toContain('qwen review submit');
    // The union dedupes by id: BOTH queries returned comment 777, and the
    // relayed lines flag it once, under a header counting it once.
    // 和集合は ID で重複を除く: 両方の問い合わせがコメント 777 を返しても、中継される行はそれを 1 回だけ示し、見出しの件数も 1 と数える。
    expect(
      warnings().filter((l) => l.includes('posted comment 777')),
    ).toHaveLength(1);
    expect(warnings().join('\n')).toContain(
      'warning: 1 comment(s) by the reviewing account on maxcompute/odps_src MR 123',
    );
    // The footer names the account and the relay instruction, as on GitHub.
    // footer は GitHub と同様に、アカウント名と中継の指示を示す。
    expect(warnings().join('\n')).toContain('(reviewer)');
    expect(warnings().join('\n')).toContain('Relay this warning verbatim');
    // The footer's platform noun is contract text relayed verbatim.
    // footer のプラットフォームを表す名詞（MR）は、そのまま中継される契約上の文言である。
    expect(warnings().join('\n')).toContain('writes to the MR');
  });

  it('flags a posted-then-RESOLVED bypass through the --resolved union half', () => {
    // The default list hides resolved comments (measured a1 behaviour); the
    // union half must bring a bypass that was resolved inside the window
    // back into the posted arm.
    // 既定の一覧は解決済み（resolved）のコメントを隠す（a1 の挙動を計測済み）。窓内で解決済みにされた迂回のコメントを、
    // 和集合のもう半分（--resolved）が「投稿」の側へ取り戻さなければならない。
    // 【補足】「投稿してすぐ resolve して隠す」という迂回の手口も検出できることを確認している。
    mocks.readFileSync.mockReturnValue(aoneFetchReport);
    mocks.a1Json.mockImplementation((...args: string[]) =>
      args.includes('--resolved')
        ? [
            {
              id: 88,
              note: 'hand-posted, then resolved to hide',
              author: { username: 'reviewer' },
              createdAt: '2026-07-24T17:05:00+08:00',
              closed: 1,
              path: 'src/bar.ts',
              line: 4,
            },
          ]
        : [],
    );

    runCleanup('pr-123');

    expect(warnings().join('\n')).toContain(
      'posted comment 88 at 2026-07-24T17:05:00+08:00 on src/bar.ts:4',
    );
  });

  it('does not read a resolution bump on a resolved comment as an edit', () => {
    // Resolving a comment bumps updatedAt exactly like an edit; the edited
    // arm skips closed comments so an author resolving an old discussion
    // inside the window draws no flag.
    // コメントを解決済みにすると、編集と同じように updatedAt が更新される。編集の側は閉じた（closed）コメントをスキップするので、
    // 著者が窓内で古い議論を解決済みにしても警告は出ない。
    mocks.readFileSync.mockReturnValue(aoneFetchReport);
    mocks.a1Json.mockImplementation((...args: string[]) =>
      args.includes('--resolved')
        ? [
            {
              id: 89,
              note: 'pre-window comment, resolved inside the window',
              author: { username: 'reviewer' },
              createdAt: '2026-07-24T07:00:00+08:00', // 23:00Z — pre-window （23:00Z。窓より前）
              updatedAt: '2026-07-24T17:10:00+08:00', // resolution bump （解決による更新）
              closed: 1,
            },
          ]
        : [],
    );

    runCleanup('pr-123');

    expect(warnings()).toEqual([]);
  });

  // 【補足】Aone ではレシートの commentIds（コメント ID の軸）だけで保証を判定し、reviewIds は使わないことを確認する。
  it('spares receipt-vouched comment ids, and reads ONLY the comment-id axis', () => {
    mocks.readFileSync.mockImplementation((path: string) => {
      if (String(path).endsWith('submit-receipt.json')) {
        // reviewIds on the same receipt must not vouch for a comment.
        // 同じレシートにある reviewIds がコメントを保証してはならない。
        return JSON.stringify({ commentIds: [777, 779], reviewIds: [778] });
      }
      return aoneFetchReport;
    });
    mocks.a1Json.mockReturnValue([
      {
        id: 777,
        note: 'sanctioned inline',
        author: { username: 'reviewer' },
        createdAt: '2026-07-24T17:02:32+08:00',
      },
      {
        id: 778,
        note: 'hand-posted',
        author: { username: 'reviewer' },
        createdAt: '2026-07-24T17:03:00+08:00',
      },
      {
        id: 779,
        note: 'sanctioned summary, bumped inside the window',
        author: { username: 'reviewer' },
        createdAt: '2026-07-24T07:00:00+08:00', // pre-window （窓より前）
        updatedAt: '2026-07-24T17:10:00+08:00', // in-window bump （窓内での更新）
      },
    ]);

    runCleanup('pr-123');

    expect(warnings().join('\n')).not.toContain('777');
    expect(warnings().join('\n')).toContain('posted comment 778');
    // The vouch also covers the EDITED arm: a vouched comment whose
    // updatedAt moves inside the window is no edited bypass.
    // 保証は編集の側にも及ぶ: 保証されたコメントの updatedAt が窓内で動いても、編集による迂回ではない。
    expect(warnings().join('\n')).not.toContain('779');
  });

  // 【補足】窓内に自アカウントのコメントがなければ警告は出ない（ここでは別アカウントのボットのコメントだけ）。
  it('stays silent when the window is clean', () => {
    mocks.readFileSync.mockReturnValue(aoneFetchReport);
    mocks.a1Json.mockReturnValue([
      {
        id: 7,
        note: 'bot pipeline note',
        author: { username: 'odps-cm' },
        createdAt: '2026-07-24T17:00:00+08:00',
      },
    ]);

    runCleanup('pr-123');

    expect(warnings()).toEqual([]);
  });

  // 【補足】MR にコメントが 1 件もなければ、whoami（アカウントの照会）を呼ばずに済ませる。
  it('does not resolve the account when the MR has no comments at all', () => {
    mocks.readFileSync.mockReturnValue(aoneFetchReport);
    mocks.a1Json.mockReturnValue([]);

    runCleanup('pr-123');

    expect(mocks.aoneWhoamiAccount).not.toHaveBeenCalled();
    expect(warnings()).toEqual([]);
  });

  // 【補足】MR の作成者が自由に決められるファイル名に ANSI エスケープシーケンス（\u001b[31m など）を仕込まれても、
  // 端末に制御文字として届かないよう inertPath() で無害化することを確認する（端末インジェクション対策）。
  it('flattens control sequences out of an MR-author-controlled path before the terminal', () => {
    mocks.readFileSync.mockReturnValue(aoneFetchReport);
    mocks.a1Json.mockReturnValue([
      {
        id: 31,
        note: 'inline on a hostile filename',
        author: { username: 'reviewer' },
        createdAt: '2026-07-24T17:02:32+08:00',
        path: 'src/evil\u001b[31m.ts',
        line: 3,
      },
    ]);

    runCleanup('pr-123');

    const joined = warnings().join('\n');
    expect(joined).toContain('posted comment 31');
    // inertPath swaps the control run for a space — the escape never
    // reaches the terminal as an escape.
    // inertPath は制御文字の並びを空白に置き換える。エスケープがエスケープとして端末に届くことはない。
    expect(joined).toContain('on src/evil [31m.ts:3');
    expect(joined).not.toContain('\u001b');
  });

  it('renders an edited-comment warning with id and updatedAt', () => {
    mocks.readFileSync.mockReturnValue(aoneFetchReport);
    mocks.a1Json.mockReturnValue([
      {
        id: 21,
        note: 'pre-window comment, edited inside the window',
        author: { username: 'reviewer' },
        createdAt: '2026-07-24T07:00:00+08:00', // 23:00Z the day before （前日の 23:00Z）
        updatedAt: '2026-07-24T17:10:00+08:00', // 09:10Z — inside （09:10Z。窓の内側）
      },
    ]);

    runCleanup('pr-123');

    const joined = warnings().join('\n');
    expect(joined).toContain('edited comment 21 at 2026-07-24T17:10:00+08:00');
    // Comment 21 carries no path — the absent-path branch of the location
    // suffix must render nothing, not `undefined` (the lines are relayed
    // verbatim into the user-facing summary).
    // コメント 21 にはパスがない。位置を示す接尾辞の「パスなし」の分岐は何も出力してはならず、`undefined` と出してはならない
    // （これらの行は利用者向けの要約にそのまま中継される）。
    const editedLine = warnings().find((l) => l.includes('edited comment 21'));
    expect(editedLine).not.toContain('undefined');
    expect(editedLine).toBe(
      'warning:   edited comment 21 at 2026-07-24T17:10:00+08:00',
    );
  });

  it('reaches back past the recorded opening by the clock-skew allowance', () => {
    // auditSince 08:00:00Z → boundary 07:58:00Z; a comment at 15:58:30+08:00
    // (07:58:30Z) predates the recorded opening by less than the allowance,
    // so a fast local clock cannot hide it.
    // auditSince 08:00:00Z → 境界は 07:58:00Z。15:58:30+08:00（07:58:30Z）のコメントは記録された開始時刻より前だが、その差は許容幅より小さいので、
    // ローカル時計が進んでいてもそれを隠せない。
    mocks.readFileSync.mockReturnValue(aoneFetchReport);
    mocks.a1Json.mockReturnValue([
      {
        id: 11,
        note: 'just inside the skew allowance',
        author: { username: 'reviewer' },
        createdAt: '2026-07-24T15:58:30+08:00',
      },
    ]);

    runCleanup('pr-123');

    expect(warnings().join('\n')).toContain('posted comment 11');
  });

  it('audits from auditSince when drift restarts pushed fetchedAt forward', () => {
    // The Aone twin of the gh drift test: fetchedAt 10:00Z but auditSince
    // 08:00Z → boundary 07:58Z; a comment at 08:30Z sits inside the
    // auditSince window yet outside any fetchedAt-based one.
    // gh 版の drift テストの Aone 版: fetchedAt は 10:00Z だが auditSince は 08:00Z → 境界は 07:58Z。08:30Z のコメントは auditSince の窓の内側にあり、
    // fetchedAt に基づくどの窓の外側にもある。
    mocks.readFileSync.mockReturnValue(
      JSON.stringify({
        prNumber: '123',
        ownerRepo: 'maxcompute/odps_src',
        fetchedAt: '2026-07-24T10:00:00Z',
        auditSince: '2026-07-24T08:00:00Z',
        host: 'gitlab.alibaba-inc.com',
      }),
    );
    mocks.a1Json.mockReturnValue([
      {
        id: 12,
        note: 'posted during the abandoned attempt',
        author: { username: 'reviewer' },
        createdAt: '2026-07-24T16:30:00+08:00', // 08:30Z
      },
    ]);

    runCleanup('pr-123');

    expect(warnings().join('\n')).toContain('posted comment 12');
  });

  it('passes host undefined to the dispatch for a hostless report (the cwd-origin fall-through)', () => {
    // A bare-number Aone run that omitted --host records no host; the
    // dispatch then falls back to the cwd clone's origin (the registry's
    // own fall-through, steered to 'aone' here). The pin is the call shape:
    // host null must arrive as undefined, not as a string gh could route.
    // --host を省略して番号だけで実行した Aone の実行はホストを記録しない。その場合の分岐は cwd のクローンの origin に頼る
    // （レジストリ自身の代替経路で、ここでは 'aone' に固定している）。固定するのは呼び出しの形: host の null は、gh が経路に使えてしまう
    // 文字列ではなく、undefined として届かなければならない。
    mocks.readFileSync.mockReturnValue(
      JSON.stringify({
        prNumber: '123',
        ownerRepo: 'maxcompute/odps_src',
        fetchedAt: '2026-07-24T08:00:00Z',
        host: null,
      }),
    );
    mocks.a1Json.mockReturnValue([]);

    runCleanup('pr-123');

    expect(mocks.detectPlatformKind).toHaveBeenCalledWith({ host: undefined });
    expect(mocks.a1Json).toHaveBeenCalled();
    expect(mocks.ghApiAll).not.toHaveBeenCalled();
  });

  it('treats a non-array comment list as a failure, not a clean window', () => {
    // a1 can answer a well-formed error OBJECT with exit 0; reading it as
    // "no comments" would make the tripwire's off state indistinguishable
    // from its all-clear state.
    // a1 は整形式のエラーオブジェクトを終了コード 0 で返すことがある。それを「コメントなし」と読むと、仕掛け線が働いていない状態と
    // 「異常なし」の状態を区別できなくなる。
    mocks.readFileSync.mockReturnValue(aoneFetchReport);
    mocks.a1Json.mockReturnValue({
      schemaVersion: 'a1.error/v1',
      code: 'COMMAND_FAILED',
    });

    runCleanup('pr-123');

    const notes = mocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('note: bypass audit skipped'));
    expect(notes.join('\n')).toContain('unexpected shape');
    expect(warnings()).toEqual([]);
  });

  it('surfaces the message of an exit-0 error OBJECT, not just the shape complaint', () => {
    // Measured a1 behaviour: a backend auth failure or a client timeout
    // answers the error object with exit 0. The operator paging at 3 AM
    // needs the cause (auth outage vs schema drift), not only "unexpected
    // shape".
    // a1 の挙動を計測済み: バックエンドの認証失敗やクライアントのタイムアウトは、エラーオブジェクトを終了コード 0 で返す。
    // 午前 3 時に呼び出された運用者には、「unexpected shape」だけでなく原因（認証障害なのかスキーマの変化なのか）が必要である。
    mocks.readFileSync.mockReturnValue(aoneFetchReport);
    mocks.a1Json.mockReturnValue({
      schemaVersion: 'a1.error/v1',
      code: 'COMMAND_FAILED',
      message:
        'listing MR comments: failed to initialize NCS CLI executor: ncs below minimum version',
      retryable: false,
      exitCode: 1,
    });

    runCleanup('pr-123');

    const notes = mocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('note: bypass audit skipped'));
    expect(notes.join('\n')).toContain('unexpected shape');
    expect(notes.join('\n')).toContain('failed to initialize NCS CLI executor');
    expect(warnings()).toEqual([]);
  });

  it('names the skip when whoami fails, and still finishes cleanup', () => {
    // The author arm cannot run without the account; matching nothing would
    // read like a clean window, so the failure must surface as a skip.
    // アカウントがなければ著者で絞り込む処理は実行できない。何にも一致しない結果は異常なしの窓のように読めてしまうので、
    // 失敗は skip として表に出さなければならない。
    mocks.readFileSync.mockReturnValue(aoneFetchReport);
    mocks.a1Json.mockReturnValue([
      {
        id: 41,
        note: 'some comment',
        author: { username: 'reviewer' },
        createdAt: '2026-07-24T17:02:32+08:00',
      },
    ]);
    mocks.aoneWhoamiAccount.mockImplementation(() => {
      throw new Error('a1 auth whoami returned no account');
    });

    expect(() => runCleanup('pr-123')).not.toThrow();
    const notes = mocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('note: bypass audit skipped'));
    expect(notes.join('\n')).toContain('whoami returned no account');
    expect(warnings()).toEqual([]);
    expect(mocks.clearReviewWorktreeLease).toHaveBeenCalled();
  });

  // 【補足】a1 自体が失敗したら、汎用メッセージではなく stderr の最初の空でない行を報告し、後片付けは最後まで行う。
  it('surfaces the first non-empty stderr line when a1 fails, and still finishes cleanup', () => {
    mocks.readFileSync.mockReturnValue(aoneFetchReport);
    mocks.a1Json.mockImplementation(() => {
      throw Object.assign(
        new Error('Command failed: a1 repo mr comment list …'),
        {
          stderr: '\nno repo context: run this command in a git repository\n',
        },
      );
    });

    expect(() => runCleanup('pr-123')).not.toThrow();
    const notes = mocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('note: bypass audit skipped'));
    expect(notes.join('\n')).toContain('no repo context');
    expect(mocks.clearReviewWorktreeLease).toHaveBeenCalled();
  });

  it("reads the message field of a1's JSON error object, not its opening brace", () => {
    // a1 fails with a PRETTY-PRINTED JSON error object on stderr; the first
    // non-empty line is `{`, which says nothing. The cause rides `message`.
    // a1 は失敗時に stderr へ整形（pretty-print）された JSON のエラーオブジェクトを出す。最初の空でない行は `{` で何の情報もない。
    // 原因は `message` に入っている。
    mocks.readFileSync.mockReturnValue(aoneFetchReport);
    mocks.a1Json.mockImplementation(() => {
      throw Object.assign(
        new Error('Command failed: a1 repo mr comment list …'),
        {
          stderr: JSON.stringify(
            {
              schemaVersion: 'a1.error/v1',
              code: 'COMMAND_FAILED',
              message: 'merge request not found: 999999999',
              retryable: false,
              exitCode: 1,
            },
            null,
            2,
          ),
        },
      );
    });

    runCleanup('pr-123');

    const notes = mocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('note: bypass audit skipped'));
    expect(notes.join('\n')).toContain('merge request not found: 999999999');
    expect(notes.join('\n')).not.toContain('skipped ({)');
  });

  it('flattens a message-less JSON error object instead of paging its opening brace', () => {
    // The `message` field is the cause when present; an error object
    // without one must still reach the operator as more than the
    // pretty-print's opening brace.
    // `message` フィールドがあればそれが原因である。それがないエラーオブジェクトでも、整形出力の開き括弧以上の情報として運用者に届けなければならない。
    // 【補足】期待値の `"code":"COMMAND_FAILED"` は、整形済み JSON を 1 行に平坦化した形で報告されることを示している。
    mocks.readFileSync.mockReturnValue(aoneFetchReport);
    mocks.a1Json.mockImplementation(() => {
      throw Object.assign(
        new Error('Command failed: a1 repo mr comment list …'),
        {
          stderr: JSON.stringify(
            {
              schemaVersion: 'a1.error/v1',
              code: 'COMMAND_FAILED',
              retryable: false,
              exitCode: 1,
            },
            null,
            2,
          ),
        },
      );
    });

    runCleanup('pr-123');

    const notes = mocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('note: bypass audit skipped'));
    expect(notes.join('\n')).toContain('"code":"COMMAND_FAILED"');
    expect(notes.join('\n')).not.toContain('skipped ({)');
  });
});
