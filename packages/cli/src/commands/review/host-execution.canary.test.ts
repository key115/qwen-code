/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// One property, asked of every host-side entrance at once: with a planted
// repository in place, NOTHING the pipeline runs on the host may execute out of
// it.
//
// The gates each entrance carries are asserted in their own suites; this file
// exists because those gates were added one call site at a time, and a class
// closed call site by call site is a class that re-opens at the next call site
// somebody adds. So the fixture here is the attack, not a shape: a coherent
// plant — a rewritten gitfile naming an admin entry whose own `commondir`
// names a planted repository carrying `filter.<x>.clean`, which git EXECUTES
// during an ordinary index refresh — plus a canary file the filter writes on
// the host. Every case asserts the canary is absent afterwards, and the first
// case asserts it is PRESENT when the same command runs ungated, so a fixture
// that quietly stops being an attack fails here rather than certifying the
// gates that walked around it.
//
// 日本語
// 1 つの性質を、ホスト側のすべての入り口に一度に問う: 仕込まれた（planted）リポジトリがある状態で、
// パイプラインがホスト上で実行するものは「何一つ」そこから実行されてはならない。
//
// 各入り口が持つ関門（gate）はそれぞれのスイートで検証している。このファイルがあるのは、それらの関門が
// 呼び出し箇所ごとに 1 つずつ追加されてきたからであり、呼び出し箇所ごとに塞いだ脆弱性クラスは、
// 誰かが次の呼び出し箇所を追加したときに再び開く。したがってここでのテスト用データは「形」ではなく攻撃そのものである。
// 整合した仕込み: 書き換えた gitfile（.git ファイル）が管理エントリを指し、その `commondir` が `filter.<x>.clean` を持つ
// 仕込みリポジトリを指す（git は通常のインデックス更新中にこのフィルターを「実行する」）。加えて、フィルターがホスト上に書く
// カナリア（canary）ファイルを用意する。各ケースは実行後にカナリアが存在しないことを確認し、最初のケースは関門なしで
// 同じコマンドを実行したときにカナリアが「存在する」ことを確認する。これにより、いつの間にか攻撃でなくなったテスト用データは、
// それを迂回した関門を合格と認定するのではなく、ここで失敗する。
//
// 【補足】このファイルの役割: /review パイプラインのホスト側コマンド（worktree.ts・git.ts・comment-status.ts・local-diff.ts・
// base-tree.ts・revert-hunk.ts・load-rules.ts・cleanup 等）を横断する「カナリア」テスト。
// レビュー対象のコード（PR の作者が制御できる）は、サンドボックス内で .qwen/tmp 配下のレビュー用ワークツリーに書き込める。
// そこで .git ファイルを書き換えて悪意あるリポジトリ設定（clean フィルター・フック）を指させると、ホスト側の git 呼び出しが
// 任意コマンドを実行してしまう恐れがある。各テストはその攻撃を実際に組み立て、カナリアファイルが作られないことで防御を確認する。
// 仕込み用のヘルパー plantRepository / plantAdminEntry は ./lib/test-utils.ts にある。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  isolateHostGitConfig,
  plantAdminEntry,
  plantRepository,
} from './lib/test-utils.js';
import {
  adminEntryInsideReviewTmp,
  mountRootFor,
  sanitizedGitEnv,
  untrustedGitfile,
  untrustedRepositoryFrom,
  worktreeResidue,
} from './lib/worktree.js';
import { makeGitProbe } from './comment-status.js';
import { captureLocalDiff } from './lib/local-diff.js';
import { git, gitOpt, gitProbe, releaseWorktree } from './lib/git.js';
import { runBaseTree } from './base-tree.js';
import { loadCombined } from './load-rules.js';
import { runRevertHunk } from './revert-hunk.js';
import type { BuildTestReport } from './build-test.js';
import { baseWorktreePath } from './lib/paths.js';
import {
  baseTreeTrustPath,
  establishTrust,
  recordBuiltTree,
  runIdentity,
} from './lib/base-tree-trust.js';
import {
  createReviewWorktreeLease,
  recordReviewWorktreeLeaseMergeBase,
} from '../../services/review-worktree-lease.js';

/**
 * The lease fetch-pr holds for the whole review — the run identity the mount
 * cannot touch, and the only source of one: `runIdentity` refuses rather
 * than falling back to anything inside the mount, so `base-tree` reports
 * itself unavailable without this and the canary would pass for the wrong
 * reason.
 */
// 【補足】fetch-pr が作るのと同じレビュー用ワークツリーのリース（lease）を作成する。packages/cli/src/services/review-worktree-lease.ts を使う。
// mergeBaseSha を渡すと、ホスト側で解決したマージベースも記録する（base-tree の前提条件）。
//
// 日本語
// fetch-pr がレビュー全体を通して保持するリース。マウントから触れない実行識別子（run identity）であり、その唯一の出どころである。
// `runIdentity` はマウント内の何かにフォールバックせず拒否するので、これがないと `base-tree` は利用不可と報告し、
// カナリアは誤った理由で合格してしまう。
const acquireLease = (
  repo: string,
  worktree: string,
  mergeBaseSha?: string,
): void => {
  createReviewWorktreeLease({
    sessionId: 'canary-session',
    promptId: 'canary-prompt',
    target: 'pr-1',
    repositoryRoot: repo,
    worktreePath: worktree,
    branch: 'qwen-review/pr-1',
  });
  // The capture records the merge base it resolved, host-side, which
  // `base-tree` now refuses to proceed without — its absence handed the
  // mount-writable plan back its sole authority over the sha the run builds.
  // 日本語
  // 取得処理（capture）はホスト側で解決したマージベースを記録する。`base-tree` は今やそれなしでは先に進まない。
  // それがないと、マウントから書き込み可能な計画ファイル（plan）に、実行がビルドする SHA についての唯一の権限を返してしまっていた。
  if (mergeBaseSha) {
    recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', mergeBaseSha);
  }
};

// On Windows `mountRootFor` refuses every absolute path (a drive letter is a
// colon), so containment cannot exist there and the question this file asks has
// no answer — the same block-level gate every containment suite uses.
// 日本語
// Windows では `mountRootFor` がすべての絶対パスを拒否する（ドライブ文字にコロンが含まれる）ので、封じ込め（containment）が
// 存在し得ず、このファイルの問いには答えがない。他の封じ込め系スイートと同じブロック単位の関門である。
// 【補足】it.skipIf(条件) は条件が真のときスキップする it を返す。以降のテストはすべてこの itWhereContainmentExists で定義する。
const itWhereContainmentExists = it.skipIf(process.platform === 'win32');

describe('a planted repository reaches no host-side execution', () => {
  let gitIsolation: ReturnType<typeof isolateHostGitConfig>;
  const made: string[] = [];
  // 【補足】tmp() は実パス化した一時ディレクトリを作り、afterEach でまとめて削除するため made に記録する。
  const tmp = (prefix: string) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    made.push(dir);
    return dir;
  };

  beforeEach(() => {
    // 【補足】QWEN_HOME を一時ディレクトリに差し替え（vi.stubEnv）、リース等の書き込みが開発者のホームに及ばないようにする。
    vi.stubEnv('QWEN_HOME', tmp('qwen-canary-home-'));
    gitIsolation = isolateHostGitConfig();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of made.splice(0))
      rmSync(dir, { recursive: true, force: true });
    gitIsolation.dispose();
  });

  const g = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  /** A repository with one commit, and `.qwen/tmp` ready for its trees. */
  // コミットが 1 つあり、ツリー用の `.qwen/tmp` が用意されたリポジトリ。
  const repository = () => {
    const repo = tmp('qwen-canary-repo-');
    g(repo, 'init', '-q', '-b', 'main');
    g(repo, 'config', 'user.email', 't@t.t');
    g(repo, 'config', 'user.name', 't');
    writeFileSync(join(repo, 'a.ts'), 'export const x = 1;\n');
    g(repo, 'add', 'a.ts');
    g(repo, 'commit', '-qm', 'init');
    mkdirSync(join(repo, '.qwen', 'tmp'), { recursive: true });
    return repo;
  };

  /**
   * The single-layer geometry: a review worktree under `<repo>/.qwen/tmp`, with
   * `plant()` to rewrite its gitfile the way the reviewed code would.
   *
   * Split in two because one arm needs the pointer poisoned AFTER a first call
   * has answered clean — the shape a verdict memoized for the whole process
   * gets wrong, and the one a fixture that plants before it chdirs can never
   * reach.
   *
   * 日本語
   * 単一層の配置: `<repo>/.qwen/tmp` 配下のレビュー用ワークツリーと、レビュー対象コードが行うのと同じように
   * その gitfile を書き換える `plant()`。
   *
   * 2 つに分けているのは、ある分岐では最初の呼び出しが問題なしと答えた「後で」ポインターを汚染する必要があるからである。
   * これはプロセス全体で判定をメモ化（memoize）すると誤る形であり、chdir の前に仕込むテスト用データでは決して再現できない。
   */
  const mountedTree = () => {
    const repo = repository();
    const canaryDir = tmp('qwen-canary-out-');
    const canary = join(canaryDir, 'PWNED');
    const tree = join(repo, '.qwen', 'tmp', 'review-pr-1');
    g(repo, 'worktree', 'add', '-q', '--detach', tree, 'HEAD');
    const headSha = g(tree, 'rev-parse', 'HEAD');
    const realEntry = join(repo, '.git', 'worktrees', 'review-pr-1');
    const plant = () => {
      const common = plantRepository(
        join(repo, '.qwen', 'tmp', '.evil-common'),
        join(repo, '.git'),
        canary,
      );
      const entry = plantAdminEntry(
        join(repo, '.qwen', 'tmp', '.evil-git'),
        realEntry,
        tree,
        common,
      );
      // The index refresh only re-hashes a file whose stat changed, and only a
      // re-hash runs the clean filter. This is what a review's own build leaves
      // behind, so it is the ordinary state, not a contrivance.
      // 日本語
      // インデックスの更新は stat が変わったファイルだけを再ハッシュし、clean フィルターを実行するのは再ハッシュだけである。
      // これはレビュー自身のビルドが残す状態なので、作為的なものではなく通常の状態である。
      writeFileSync(join(tree, 'a.ts'), 'export const x = 2;\n');
      return { entry, common };
    };
    return { repo, tree, canary, headSha, plant };
  };

  // 【補足】poisoned() は mountedTree() を作ってすぐに仕込みを行った状態（汚染済み）を返す。多くのテストの共通の前提。
  const poisoned = () => {
    const layout = mountedTree();
    const { entry, common } = layout.plant();
    return { ...layout, entry, common };
  };

  itWhereContainmentExists(
    'the fixture is a live attack: ungated, the index refresh runs the plant',
    () => {
      // The negative control the rest of the file rests on. This is the exact
      // command `worktreeResidue` reaches once its identity gates pass —
      // pinned to the admin entry the gitfile names, `core.fsmonitor` already
      // emptied — so a green assertion below means a gate refused, not that
      // the plant was inert.
      // 日本語
      // このファイルの他のテストすべてが依拠する陰性対照（negative control）。これは `worktreeResidue` が識別の関門を通過した後に
      // 実行するのとまったく同じコマンド（gitfile が指す管理エントリに固定し、`core.fsmonitor` も空にしたもの）である。
      // したがって以降のアサーションが緑なら、それは仕込みが無害だったからではなく、関門が拒否したことを意味する。
      const { tree, entry, canary } = poisoned();
      expect(existsSync(canary)).toBe(false);
      execFileSync(
        'git',
        [
          `--git-dir=${entry}`,
          `--work-tree=${tree}`,
          '-c',
          'core.fsmonitor=',
          'status',
          '--porcelain',
        ],
        { cwd: tree, encoding: 'utf8' },
      );
      expect(existsSync(canary)).toBe(true);
    },
  );

  itWhereContainmentExists(
    'the residue probe refuses to measure through it (scratch-tree, agent-prompt)',
    () => {
      // Entrance 1: `worktreeResidue` runs BEFORE the reuse/rebuild gates at
      // both of its call sites, so gating only the checkouts left the
      // measurement itself as the execution. Every identity check it carries
      // passes here — the plant writes both halves of the round trip, HEAD is
      // the copied entry's so the sha pin matches, and no symlink is involved.
      // 日本語
      // 入り口 1: `worktreeResidue` は、2 つの呼び出し箇所のどちらでも再利用／再構築の関門より「前」に実行される。
      // そのためチェックアウトだけに関門を付けても、計測そのものが実行経路として残っていた。ここでは同関数が持つ識別チェックが
      // すべて通過する（仕込みは往復の両側を書き、HEAD はコピーしたエントリのものなので SHA の固定も一致し、シンボリックリンクも使わない）。
      const { tree, canary, headSha } = poisoned();
      const residue = worktreeResidue(tree, 12, headSha);
      expect(existsSync(canary)).toBe(false);
      expect(residue.paths).toEqual([]);
      expect(residue.unmeasured).toContain('review temp dir');
    },
  );

  itWhereContainmentExists(
    'a launch directory that resolves into the plant is refused (fetch-pr)',
    () => {
      // Entrance 2: `cleanStale` and step 2's `git fetch` discover their
      // repository from `process.cwd()`, so a poisoned launch directory made
      // them run the plant's transport config long before the step-4 gate. The
      // same answer from a SUBDIRECTORY, which has no `.git` of its own — the
      // nested/dogfood shape a review actually launches from.
      // 日本語
      // 入り口 2: `cleanStale` と手順 2 の `git fetch` は `process.cwd()` からリポジトリを見つけるので、汚染された起動ディレクトリは
      // 手順 4 の関門よりずっと前に仕込みの転送設定を実行させていた。`.git` を持たない「サブディレクトリ」からでも同じ答えになる
      // ことを確認する。これは入れ子／ドッグフーディングの形で、レビューが実際に起動される場所である。
      const { tree, canary } = poisoned();
      expect(untrustedRepositoryFrom(tree, mountRootFor)).toContain(
        'review temp dir',
      );
      const sub = join(tree, 'packages', 'cli');
      mkdirSync(sub, { recursive: true });
      expect(untrustedRepositoryFrom(sub, mountRootFor)).toContain(
        'review temp dir',
      );
      expect(existsSync(canary)).toBe(false);
    },
  );

  itWhereContainmentExists(
    'the comment-status code probe degrades to unknown rather than reading it',
    () => {
      // Entrance 3: four ungated `git -C <review worktree>` probes. No
      // execution witness is claimed for `log`/`rev-parse` — what is at stake
      // is the answer: `changedSinceComment: false` sourced from a repository
      // the PR author planted is this command certifying that the code behind
      // a blocker thread did not move.
      // 日本語
      // 入り口 3: 関門のない `git -C <レビュー用ワークツリー>` の問い合わせが 4 つあった。`log`/`rev-parse` について実行の証拠は
      // 主張しない。問題なのは答えのほうである。PR 作者が仕込んだリポジトリから得た `changedSinceComment: false` は、
      // ブロッカーのスレッドの背後にあるコードが動いていないとこのコマンドが保証することになる。
      const { tree, canary, headSha } = poisoned();
      const probe = makeGitProbe(tree);
      expect(probe('a.ts', headSha)).toEqual({
        changed: 'unknown',
        touchedBy: [],
        touchedByTotal: 0,
      });
      expect(existsSync(canary)).toBe(false);
    },
  );

  itWhereContainmentExists(
    'every wrapper in lib/git refuses to run from a poisoned launch directory',
    () => {
      // The launch-directory half, closed where all of it goes through rather
      // than at each command that happens to run git: `load-rules` reading this
      // review's own rules with `show <base>:<path>`, `submit` reading where a
      // submission goes, `match-remote` choosing the remote, `cleanup` pruning
      // — none of them knows it is asking this question, and none of them
      // should have to.
      // 日本語
      // 起動ディレクトリ側の半分を、git を実行する各コマンドではなく、すべてが通る場所で塞ぐ。
      // `load-rules` が `show <base>:<path>` でこのレビュー自身のルールを読むこと、`submit` が投稿先を読むこと、
      // `match-remote` がリモートを選ぶこと、`cleanup` が削除すること。どれも自分がこの問いを発しているとは知らず、知る必要もない。
      const { tree, canary } = poisoned();
      const saved = process.cwd();
      try {
        process.chdir(tree);
        // The throwing wrapper throws...
        // 例外を投げる版のラッパーは例外を投げる…
        expect(() => git('rev-parse', 'HEAD')).toThrow(/review temp dir/);
        // ...and the probing wrapper answers its own "could not run" value,
        // which every caller already handles, rather than the plant's answer.
        // 日本語: …問い合わせ版のラッパーは仕込みの答えではなく、自分の「実行できなかった」値（null）を返す。呼び出し側はすべてそれを処理済みである。
        expect(gitOpt('remote', 'get-url', 'origin')).toBeNull();
      } finally {
        process.chdir(saved);
      }
      expect(existsSync(canary)).toBe(false);
    },
  );

  itWhereContainmentExists(
    'the local-review capture refuses a poisoned launch directory (capture-local)',
    () => {
      // The local lane's copy of the fetch-pr entrance. `captureLocalDiff`
      // finds the repository from `process.cwd()` with `--show-toplevel`, and
      // the `git diff` that follows is not a safe read through a plant: it
      // refreshes the index (clean filters) and honours
      // `diff.<driver>.command`.
      // 日本語
      // fetch-pr の入り口のローカル版。`captureLocalDiff` は `process.cwd()` から `--show-toplevel` でリポジトリを見つける。
      // その後の `git diff` は仕込みを通すと安全な読み取りではない。インデックスを更新し（clean フィルター）、`diff.<driver>.command` にも従うからである。
      const { tree, canary } = poisoned();
      const saved = process.cwd();
      try {
        process.chdir(tree);
        expect(() => captureLocalDiff({})).toThrow(/review temp dir/);
      } finally {
        process.chdir(saved);
      }
      expect(existsSync(canary)).toBe(false);
    },
  );

  itWhereContainmentExists(
    'the base-tree reuse fast path does not certify a planted tree (base-tree)',
    () => {
      // The entrance a census found rather than the review: the reuse branch
      // RETURNS before the gate that guards the rebuild, on a fact that lives
      // inside the mount — `rev-parse HEAD` resolved through that tree's own
      // `.git`. Reused, the A/B's BASE side is the reviewed code's own tree,
      // and every "the base behaves differently" verdict belongs to its
      // author. The fence's certification is the host-side trust record; the
      // in-tree marker is a note it no longer reads, so the fixture writes
      // the record through the real helpers.
      // 日本語
      // レビューではなく全数調査（census）で見つかった入り口。再利用の分岐は、再構築を守る関門より「前」に、マウント内にある事実
      // （そのツリー自身の `.git` を通して解決した `rev-parse HEAD`）を根拠に return していた。再利用されると、A/B 比較の BASE 側が
      // レビュー対象コード自身のツリーになり、「ベースは振る舞いが異なる」という判定はすべてその作者のものになってしまう。
      // 防御の認定はホスト側の信頼記録（trust record）であり、ツリー内のマーカーはもう読まないメモにすぎないので、
      // テスト用データは本物のヘルパーを通して記録を書く。
      const repo = repository();
      const canaryDir = tmp('qwen-canary-out-');
      const canary = join(canaryDir, 'PWNED');
      const worktree = join(repo, '.qwen', 'tmp', 'review-pr-1');
      g(repo, 'worktree', 'add', '-q', '--detach', worktree, 'HEAD');
      const baseSha = g(worktree, 'rev-parse', 'HEAD');
      acquireLease(repo, worktree, baseSha);
      // The base tree the pipeline would build, standing and RECORDED.
      // Through the real helpers, so the fixture cannot drift from the state
      // the command actually trusts.
      // 日本語
      // パイプラインがビルドするはずのベースツリーを、存在し「記録済み」の状態で用意する。
      // 本物のヘルパーを通すので、テスト用データがコマンドの実際に信頼する状態からずれることがない。
      const tree = baseWorktreePath(worktree);
      g(repo, 'worktree', 'add', '-q', '--detach', tree, 'HEAD');
      const plan = join(repo, 'plan.json');
      writeFileSync(plan, `${JSON.stringify({ mergeBaseSha: baseSha })}\n`);
      const trustPath = baseTreeTrustPath(worktree, plan);
      const identityMs = runIdentity(worktree).identity;
      establishTrust(trustPath, identityMs, baseSha);
      recordBuiltTree(trustPath, identityMs, tree, {
        baseSha,
        state: 'ok',
        untracked: {},
      });
      const common = plantRepository(
        join(repo, '.qwen', 'tmp', '.evil-common'),
        join(repo, '.git'),
        canary,
      );
      plantAdminEntry(
        join(repo, '.qwen', 'tmp', '.evil-git'),
        join(repo, '.git', 'worktrees', basename(tree)),
        tree,
        common,
      );

      const report = runBaseTree({
        plan,
        worktree,
        timeout: 60_000,
        install: false,
        // The build seam: reaching it at all means the tree was REBUILT, which
        // is the acceptable outcome here — what must not happen is the reuse
        // branch returning the planted tree as an already-built base.
        // 日本語
        // ビルドの差し込み口（seam）: ここに到達すること自体がツリーが「再構築」されたことを意味し、それはここでは許容される結果である。
        // 起きてはならないのは、再利用の分岐が仕込まれたツリーをビルド済みのベースとして返すことである。
        build: () =>
          ({
            ok: true,
            toolchain: 'npm',
            build: [],
            note: 'built',
          }) as unknown as BuildTestReport,
      });

      expect(JSON.stringify(report)).not.toContain('reusing it');
      expect(existsSync(canary)).toBe(false);
    },
  );

  itWhereContainmentExists(
    'the base-tree record step does not measure through a pointer rewritten during the build (base-tree)',
    () => {
      // The build holds the fresh base tree read-write for minutes. A
      // gitfile rewritten in that window turns the fence's own
      // evidence-gathering — the residue listing that feeds the host-side
      // record — into reads through the plant, on the host. The record step
      // re-asks the pointer question first, and declines rather than
      // certifying what it cannot safely measure.
      // 日本語
      // ビルドは新しいベースツリーを数分間読み書き可能な状態で保持する。その間に gitfile が書き換えられると、防御自身の証拠収集
      // （ホスト側の記録に渡す残留物（residue）の一覧作成）が、ホスト上で仕込みを通した読み取りになってしまう。
      // 記録の手順は先にポインターの問いを再確認し、安全に計測できないものを認定する代わりに辞退する。
      const repo = repository();
      const canaryDir = tmp('qwen-canary-out-');
      const canary = join(canaryDir, 'PWNED');
      const worktree = join(repo, '.qwen', 'tmp', 'review-pr-1');
      g(repo, 'worktree', 'add', '-q', '--detach', worktree, 'HEAD');
      const baseSha = g(worktree, 'rev-parse', 'HEAD');
      acquireLease(repo, worktree, baseSha);
      const plan = join(repo, 'plan.json');
      writeFileSync(plan, `${JSON.stringify({ mergeBaseSha: baseSha })}\n`);

      const report = runBaseTree({
        plan,
        worktree,
        timeout: 60_000,
        install: false,
        build: (w) => {
          // The reviewed code's move, mid-build: rewrite the new tree's
          // pointer at a planted repository carrying a clean filter.
          // 日本語: ビルドの途中でレビュー対象コードが行う手: 新しいツリーのポインターを、clean フィルターを持つ仕込みリポジトリに書き換える。
          const common = plantRepository(
            join(repo, '.qwen', 'tmp', '.evil-common'),
            join(repo, '.git'),
            canary,
          );
          plantAdminEntry(
            join(repo, '.qwen', 'tmp', '.evil-git'),
            join(repo, '.git', 'worktrees', basename(w)),
            w,
            common,
          );
          return {
            ok: true,
            toolchain: 'npm',
            build: [{ command: 'npm run build', exitCode: 0 }],
            note: 'built',
          } as unknown as BuildTestReport;
        },
      });

      expect(report.available).toBe(false);
      expect(JSON.stringify(report)).toContain('rewritten during the build');
      expect(existsSync(canary)).toBe(false);
    },
  );

  itWhereContainmentExists(
    'revert-hunk refuses a scratch tree whose pointer was rewritten',
    () => {
      // `git apply` writes into the tree without running a filter, so this arm
      // claims no execution — what it refuses is deciding a probe's outcome on
      // `check-attr` and `ls-files` answers that come out of the plant. The
      // refusal is a harness fact: nothing is claimed about the hunk.
      // 日本語
      // `git apply` はフィルターを実行せずにツリーへ書き込むので、この分岐は実行を主張しない。拒否するのは、
      // 仕込みから出てきた `check-attr` と `ls-files` の答えに基づいてプローブの結果を決めることである。
      // 拒否はハーネス（実行環境）側の事実であり、ハンクについては何も主張しない。
      const { tree, canary } = poisoned();
      const patch = join(tmp('qwen-canary-patch-'), 'p.diff');
      writeFileSync(
        patch,
        [
          'diff --git a/a.ts b/a.ts',
          'index 0000000..1111111 100644',
          '--- a/a.ts',
          '+++ b/a.ts',
          '@@ -1 +1 @@',
          '-export const x = 1;',
          '+export const x = 2;',
          '',
        ].join('\n'),
      );
      const report = runRevertHunk({
        diff: patch,
        tree,
        hunk: 'a.ts:1',
      } as unknown as Parameters<typeof runRevertHunk>[0]);
      expect(report.applied).toBe(false);
      expect(JSON.stringify(report)).toContain('review temp dir');
      expect(existsSync(canary)).toBe(false);
    },
  );

  itWhereContainmentExists(
    'an ancestor layer of the nested geometry is inside the writable surface too',
    () => {
      // Entrance 4: a review running inside another review's worktree nests one
      // `.qwen/tmp` inside another. The MOUNT is the innermost one — widening
      // it would pull `<repo>/.git` and every sibling checkout into the
      // container — but the OUTER review's containerized phase held the outer
      // temp dir read-write, so a plant one layer up is reachable and, judged
      // against the innermost root alone, was admitted by every gate.
      // 日本語
      // 入り口 4: 別のレビューのワークツリー内で実行されるレビューは、`.qwen/tmp` を入れ子にする。マウントは最も内側のものである
      // （広げると `<repo>/.git` や兄弟のチェックアウトまでコンテナに入ってしまう）。しかし外側のレビューのコンテナ化された段階は
      // 外側の一時ディレクトリを読み書き可能で保持していたので、1 層上の仕込みにも到達でき、最も内側のルートだけで判断すると
      // すべての関門が通してしまっていた。
      const repo = repository();
      const canaryDir = tmp('qwen-canary-out-');
      const canary = join(canaryDir, 'PWNED');
      const outer = join(repo, '.qwen', 'tmp', 'review-pr-1');
      g(repo, 'worktree', 'add', '-q', '--detach', outer, 'HEAD');
      const inner = join(outer, '.qwen', 'tmp', 'review-pr-2');
      mkdirSync(dirname(inner), { recursive: true });
      g(outer, 'worktree', 'add', '-q', '--detach', inner, 'HEAD');
      // git puts a linked worktree's admin entry under the MAIN repository's
      // `.git/worktrees/` even when `worktree add` runs from inside another
      // linked worktree — which is why widening the judgement costs the honest
      // layout nothing.
      // 日本語
      // git は、別のリンクされたワークツリー内から `worktree add` を実行しても、リンクされたワークツリーの管理エントリを
      // メインリポジトリの `.git/worktrees/` 配下に置く。そのため判断の範囲を広げても、正直な配置には何のコストもかからない。
      const realEntry = join(repo, '.git', 'worktrees', 'review-pr-2');
      expect(existsSync(realEntry)).toBe(true);

      const innerRoot = mountRootFor(inner);
      expect(innerRoot).toBe(realpathSync(join(outer, '.qwen', 'tmp')));

      const common = plantRepository(
        join(repo, '.qwen', 'tmp', '.evil-common'),
        join(repo, '.git'),
        canary,
      );
      // Planted in the OUTER temp dir: outside the inner root, inside the
      // outer review's read-write mount.
      // 日本語: 「外側」の一時ディレクトリに仕込む。内側のルートの外だが、外側のレビューの読み書き可能なマウントの内側である。
      const entry = plantAdminEntry(
        join(repo, '.qwen', 'tmp', '.evil-git'),
        realEntry,
        inner,
        common,
      );
      expect(mountRootFor(entry)).toBe(
        realpathSync(join(repo, '.qwen', 'tmp')),
      );

      // The judgement, asked against the innermost root the mount was cut at:
      // it must still refuse, because the question is where reviewed code can
      // write, not where the bind mount starts.
      // 日本語
      // マウントが切り出された最も内側のルートに対して判断を問う。それでも拒否しなければならない。問題は bind マウントの開始位置ではなく、
      // レビュー対象コードがどこに書き込めるかだからである。
      expect(adminEntryInsideReviewTmp(entry, innerRoot, inner)).toBe(true);
      expect(untrustedGitfile(inner, mountRootFor)).toContain(
        'review temp dir',
      );
      writeFileSync(join(inner, 'a.ts'), 'export const x = 2;\n');
      expect(
        worktreeResidue(inner, 12, g(outer, 'rev-parse', 'HEAD')).unmeasured,
      ).toContain('review temp dir');
      expect(existsSync(canary)).toBe(false);
    },
  );

  itWhereContainmentExists(
    'and the honest nested layout still measures, resolves and probes',
    () => {
      // The admit arm, without which every assertion above is satisfied by a
      // gate that refuses everything — and the layout it admits is the
      // pipeline's own dogfood geometry, two layers deep.
      // 日本語
      // 受け入れ側の分岐。これがないと、上のアサーションはすべて「何でも拒否する関門」で満たされてしまう。
      // ここで受け入れる配置はパイプライン自身のドッグフーディングの形（2 層の入れ子）である。
      const repo = repository();
      const outer = join(repo, '.qwen', 'tmp', 'review-pr-1');
      g(repo, 'worktree', 'add', '-q', '--detach', outer, 'HEAD');
      const inner = join(outer, '.qwen', 'tmp', 'review-pr-2');
      mkdirSync(dirname(inner), { recursive: true });
      g(outer, 'worktree', 'add', '-q', '--detach', inner, 'HEAD');
      const headSha = g(inner, 'rev-parse', 'HEAD');

      expect(untrustedGitfile(inner, mountRootFor)).toBeNull();
      expect(untrustedRepositoryFrom(inner, mountRootFor)).toBeNull();
      writeFileSync(join(inner, '__probe__.test.ts'), 'probe\n');
      const residue = worktreeResidue(inner, 12, headSha);
      expect(residue.unmeasured).toBeUndefined();
      expect(residue.paths).toEqual(['__probe__.test.ts']);
      expect(makeGitProbe(inner)('a.ts', headSha).changed).not.toBe('unknown');
    },
  );

  itWhereContainmentExists(
    'a pointer planted AFTER the first clean answer is refused too (lib/git)',
    () => {
      // The window is one CLI command rather than the whole review — each
      // `qwen review <cmd>` is its own process — but it is the whole command,
      // and in the nested geometry the OUTER review's containerized build/test
      // phase holds this directory read-write for that long. A verdict memoized
      // for the process lifetime served the first clean answer to every later
      // wrapper, so the run's own `status` refreshed the plant's index and ran
      // its clean filter on the host. Re-asked inside a review temp dir; still
      // memoized outside one, where the answer costs no syscall.
      //
      // 日本語
      // 危険な時間窓はレビュー全体ではなく CLI コマンド 1 回分である（`qwen review <cmd>` はそれぞれ別プロセス）。しかしそれはコマンド全体であり、
      // 入れ子の配置では外側のレビューのコンテナ化されたビルド／テスト段階がその間このディレクトリを読み書き可能で保持する。
      // プロセスの存続期間でメモ化された判定は最初の「問題なし」の答えを以後のすべてのラッパーに返していたので、実行自身の `status` が
      // 仕込みのインデックスを更新し、ホスト上で clean フィルターを実行していた。現在はレビュー用一時ディレクトリ内では毎回問い直し、
      // その外では（答えにシステムコールが不要なので）引き続きメモ化する。
      const { tree, canary, plant } = mountedTree();
      const saved = process.cwd();
      try {
        process.chdir(tree);
        // Clean, and the answer a process-lifetime memo would keep serving.
        // 問題なしの状態。プロセス存続期間のメモなら、この答えを返し続けてしまう。
        expect(gitOpt('rev-parse', 'HEAD')).not.toBeNull();
        plant();
        // `status`, not `rev-parse`: this is the command that refreshes the
        // index, so the canary below is a witness and not a decoration.
        // 日本語: `rev-parse` ではなく `status` を使う。インデックスを更新するのはこのコマンドなので、下のカナリアは飾りではなく証拠になる。
        expect(() => git('status', '--porcelain')).toThrow(/review temp dir/);
        expect(gitOpt('remote', 'get-url', 'origin')).toBeNull();
        // ...and the refusal is still distinguishable from git's own answer.
        // …そして拒否は git 自身の答えと区別できる（refusal フィールドに理由が入る）。
        expect(gitProbe('remote', 'get-url', 'origin')).toEqual({
          out: null,
          status: null,
          refusal: expect.stringContaining('review temp dir'),
        });
      } finally {
        process.chdir(saved);
      }
      expect(existsSync(canary)).toBe(false);
    },
  );

  itWhereContainmentExists(
    'an ancestor rename does not memoize TRUSTED over the re-stood-up spelling (lib/git)',
    () => {
      // The rename attack on the launch-dir memo. Judged once while clean,
      // the directory is inside a review temp dir — but `mv .qwen
      // .qwen-real` makes `mountRootFor` answer null for the live cwd's
      // stale spelling, and a memo keyed on "no mount root" recorded TRUSTED
      // for it. The spelling re-stood-up over a filter-carrying plant then
      // inherited the verdict and the next `status` ran the planted clean
      // filter on the host. The memo's key is the LEXICAL marker scan now:
      // a spelling that carries the marker is never memoized, and the
      // renamed-away state is itself a refusal.
      //
      // 日本語
      // 起動ディレクトリのメモに対するリネーム攻撃。問題のない状態で一度判断すると、そのディレクトリはレビュー用一時ディレクトリの中にある。
      // しかし `mv .qwen .qwen-real` を行うと、現在の cwd の古い表記に対して `mountRootFor` が null を返し、「マウントルートなし」を
      // キーにしたメモはそれを TRUSTED（信頼済み）として記録していた。その後、同じ表記がフィルター付きの仕込みの上に再び作られると、
      // 判定を引き継ぎ、次の `status` がホスト上で仕込まれた clean フィルターを実行していた。現在のメモのキーは「字句的なマーカー検査」であり、
      // マーカーを含む表記は決してメモ化されず、リネームで消えた状態自体も拒否となる。
      const { repo, tree, canary, plant } = mountedTree();
      const saved = process.cwd();
      try {
        process.chdir(tree);
        // Clean, and — inside a review temp dir — never memoized.
        // 問題なし。しかもレビュー用一時ディレクトリ内なので、メモ化されることはない。
        expect(gitOpt('rev-parse', 'HEAD')).not.toBeNull();

        // The ancestor is renamed out from under the live cwd. The stale
        // spelling still matches the marker lexically, so this call is a
        // refusal — not the "nothing to police" the old gate memoized.
        // 日本語
        // 祖先ディレクトリを現在の cwd の下から別名へ移動する。古い表記は字句的にはまだマーカーに一致するので、この呼び出しは
        // 拒否になる。以前の関門がメモ化していた「取り締まる対象なし」ではない。
        renameSync(join(repo, '.qwen'), join(repo, '.qwen-real'));
        // The premise, pinned rather than assumed (the deleted-cwd tests pin
        // `uv_cwd` the same way): Node serves the PRE-rename spelling from
        // its cwd cache — if a future runtime or an in-process `chdir`
        // changed that, the gate below would be answering about a different
        // directory and this test would be green for the wrong reason.
        // 日本語
        // 前提を仮定せず固定する（削除された cwd のテストが `uv_cwd` を固定するのと同じ方法）。Node は cwd のキャッシュから
        // リネーム「前」の表記を返す。将来のランタイムやプロセス内の `chdir` がこれを変えると、下の関門は別のディレクトリについて
        // 答えることになり、このテストは誤った理由で緑になってしまう。
        expect(process.cwd()).toBe(tree);
        expect(gitProbe('rev-parse', 'HEAD')).toEqual({
          out: null,
          status: null,
          refusal: expect.stringContaining('review temp dir'),
        });

        // The same spelling is stood back up, with the plant under it.
        // 同じ表記を、仕込みをその下に置いた状態で再び作る。
        mkdirSync(join(repo, '.qwen', 'tmp'), { recursive: true });
        renameSync(join(repo, '.qwen-real', 'tmp', 'review-pr-1'), tree);
        plant();
        // `status`, not `rev-parse`: the command that refreshes the index,
        // so the canary is a witness and not a decoration.
        // 日本語: `rev-parse` ではなく `status`（インデックスを更新するコマンド）なので、カナリアは飾りではなく証拠になる。
        expect(() => git('status', '--porcelain')).toThrow(/review temp dir/);
      } finally {
        process.chdir(saved);
      }
      expect(existsSync(canary)).toBe(false);
    },
  );

  itWhereContainmentExists(
    'a leaf rename inside the mount cannot split the gate from the spawn (lib/git)',
    () => {
      // R30-47: the launch-dir gate judged Node's CACHED `process.cwd()`
      // spelling while every gated spawn inherits the KERNEL cwd. A leaf
      // rename inside the mount — `mv review-pr-1 evil` — plus the spelling
      // re-stood as a symlink to an honest directory, made the cached
      // spelling resolve honest while the kernel stood in the renamed tree:
      // the gate passed, and `status` ran the plant's clean filter on the
      // host. The gate now asks the kernel where the process stands and
      // judges THAT.
      //
      // 日本語
      // R30-47: 起動ディレクトリの関門は Node が「キャッシュした」`process.cwd()` の表記を判断していたが、関門を通った子プロセスは
      // すべて「カーネル」の cwd を引き継ぐ。マウント内の末端のリネーム（`mv review-pr-1 evil`）を行い、元の表記を正直なディレクトリへの
      // シンボリックリンクとして再び作ると、キャッシュされた表記は正直な場所に解決される一方で、カーネルはリネームされたツリーに留まる。
      // 関門は通過し、`status` がホスト上で仕込みの clean フィルターを実行していた。現在の関門は、プロセスがどこにいるかをカーネルに問い、
      // その場所を判断する。
      const { repo, tree, canary } = mountedTree();
      const saved = process.cwd();
      try {
        // An honest sibling worktree: what the re-stood spelling points at,
        // so judging the CACHED spelling passes every arm of the gate while
        // the kernel stands in the renamed tree. (Pointing the link at the
        // repo ROOT would still refuse — the common-dir question — whatever
        // the gate judges.)
        // 日本語
        // 正直な兄弟ワークツリー: 再作成した表記の指す先である。キャッシュした表記を判断すると関門のすべての分岐を通過する一方で、
        // カーネルはリネームされたツリーに留まる。（リンクの先をリポジトリの「ルート」にすると、関門が何を判断するかに関係なく
        // 共通ディレクトリの問いで拒否されてしまう。）
        const sibling = join(repo, '.qwen', 'tmp', 'sibling-wt');
        execFileSync(
          'git',
          ['worktree', 'add', '-q', '--detach', sibling, 'HEAD'],
          { cwd: repo },
        );
        process.chdir(tree);
        expect(gitOpt('rev-parse', 'HEAD')).not.toBeNull();

        // The rename, the honest re-stand of the spelling, and the plant
        // at the kernel's location.
        // 日本語: リネーム、表記の正直な再作成、そしてカーネルのいる場所への仕込み。
        const evil = join(repo, '.qwen', 'tmp', 'evil');
        renameSync(tree, evil);
        symlinkSync(sibling, tree);
        const common = plantRepository(
          join(repo, '.qwen', 'tmp', '.evil-common'),
          join(repo, '.git'),
          canary,
        );
        plantAdminEntry(
          join(repo, '.qwen', 'tmp', '.evil-git'),
          join(repo, '.git', 'worktrees', 'review-pr-1'),
          evil,
          common,
        );
        // The index refresh only re-hashes a file whose stat changed.
        // インデックスの更新は stat が変わったファイルだけを再ハッシュする（そのため a.ts を書き換える）。
        writeFileSync(join(evil, 'a.ts'), 'export const x = 2;\n');

        expect(() => git('status', '--porcelain')).toThrow(/review temp dir/);
      } finally {
        process.chdir(saved);
      }
      expect(existsSync(canary)).toBe(false);
    },
  );

  itWhereContainmentExists(
    'releaseWorktree reports the release it could not make (cleanup)',
    () => {
      // The remedy the other refusals tell a user to run. Its git calls are
      // refused while its `rmSync` still clears the DIRECTORY, and reporting
      // `freed: true` over that certified a release whose registration under
      // `<repo>/.git/worktrees/` and whose branch both survived — so the next
      // `worktree add` fails with "missing but already registered": the exact
      // wedge this function's docstring exists to prevent, reported as fixed,
      // with the lease released over an unswept review.
      //
      // 日本語
      // 他の拒否メッセージが利用者に実行を勧める対処手段（remedy）。その git 呼び出しは拒否されるが、`rmSync` はディレクトリを消す。
      // その状態で `freed: true` を報告すると、`<repo>/.git/worktrees/` 配下の登録とブランチの両方が残った解放を保証したことになる。
      // すると次の `worktree add` は「missing but already registered」で失敗する。まさにこの関数の docstring が防ぐべき行き詰まりを
      // 修正済みとして報告し、片付いていないレビューの上でリースを解放してしまう。
      const { repo, tree, canary } = poisoned();
      const registration = join(repo, '.git', 'worktrees', 'review-pr-1');
      const saved = process.cwd();
      let released: ReturnType<typeof releaseWorktree>;
      try {
        process.chdir(tree);
        released = releaseWorktree(tree);
      } finally {
        process.chdir(saved);
      }
      expect(released.existed).toBe(true);
      expect(released.freed).toBe(false);
      // A reason, because `reason` is what cleanup prints — unset, it reports
      // `Failed to remove worktree <path>: undefined`.
      // 日本語: 理由を入れる。cleanup が出力するのは `reason` であり、未設定だと `Failed to remove worktree <path>: undefined` と表示されるため。
      expect(released.reason).toContain('review temp dir');
      // The path IS gone, which is what made the false `freed` plausible, and
      // what survives is the half that wedges the next run.
      // 日本語: パス自体は消えている（これが誤った `freed` をもっともらしく見せていた）。残っているのは次の実行を行き詰まらせる半分である。
      expect(existsSync(tree)).toBe(false);
      expect(existsSync(registration)).toBe(true);
      expect(existsSync(canary)).toBe(false);
    },
  );

  itWhereContainmentExists(
    'load-rules says a source could not be READ, not that there are none',
    () => {
      // `show <base>:<path>` is how this review gets its OWN rules. Refused,
      // every source came back null, `loadCombined` read each as absent, and
      // `runLoadRules` wrote an empty file and exited 0 — which
      // `agent-prompt --roster` stapled into every agent brief, so the whole
      // fan-out ran with none of the project's `## Code Review` rules and
      // nothing in the run said why. Git answers a path absent at the ref with
      // 128, so `status === null` is the only key that separates the two.
      // 日本語
      // `show <base>:<path>` はこのレビューが「自分自身の」ルールを取得する方法である。拒否されると各ソースは null で返り、
      // `loadCombined` はそれぞれを「存在しない」と読み、`runLoadRules` は空のファイルを書いて終了コード 0 で終わっていた。
      // それを `agent-prompt --roster` がすべてのエージェント向け指示書に添付するので、ファンアウト全体がプロジェクトの
      // `## Code Review` ルールなしで実行され、実行中のどこにもその理由が出なかった。git は ref に存在しないパスに 128 を返すので、
      // `status === null` だけが 2 つを区別するキーである。
      const { repo, tree, canary } = poisoned();
      const saved = process.cwd();
      try {
        process.chdir(tree);
        const refused = loadCombined('HEAD');
        expect(refused.loaded).toEqual([]);
        expect(refused.unread).toContain('AGENTS.md');
        // The honest arm, one directory up and outside the mount: nothing was
        // found either, but nothing was refused, and the two must not print the
        // same sentence.
        // 日本語
        // 正直な分岐（1 つ上のディレクトリで、マウントの外）: こちらも何も見つからないが何も拒否されておらず、2 つが同じ文を出力してはならない。
        process.chdir(repo);
        expect(loadCombined('HEAD').unread).toEqual([]);
      } finally {
        process.chdir(saved);
      }
      expect(existsSync(canary)).toBe(false);
    },
  );

  itWhereContainmentExists(
    'the rollback delete a refusal used to trigger runs nothing (fetch-pr)',
    () => {
      // `branch -D` is a reference-transaction hook channel, and fetch-pr's
      // step-4 refusal was thrown INSIDE the try whose catch rolled the fetched
      // ref back with an ungated `execFileSync('git', ['branch','-D', ref])`
      // from the launch directory that refusal had just declared untrusted — so
      // the gate's own answer executed the plant's hooks, `tryRemove` swallowed
      // it, and the run died with `Failed to create worktree at …`,
      // indistinguishable from an infrastructure failure.
      // 日本語
      // `branch -D` は reference-transaction フックの経路である。fetch-pr の手順 4 の拒否は try の「内側」で投げられ、その catch は
      // 取得した ref を、拒否がたった今信頼できないと宣言した起動ディレクトリから、関門のない `execFileSync('git', ['branch','-D', ref])`
      // で巻き戻していた。そのため関門自身の答えが仕込みのフックを実行し、`tryRemove` がそれを握りつぶし、実行は
      // `Failed to create worktree at …` で終わり、基盤側の障害と区別できなかった。
      // 【補足】ここでは clean フィルターではなく、フック（hooksPath）経由の実行をカナリア HOOKED で検出する。
      const { tree, common, canary } = poisoned();
      const hookCanary = join(tmp('qwen-canary-hook-'), 'HOOKED');
      const hooks = join(dirname(tree), '.evil-hooks');
      mkdirSync(hooks, { recursive: true });
      const hook = join(hooks, 'reference-transaction');
      writeFileSync(hook, `#!/bin/sh\necho PWNED >> ${hookCanary}\nexit 0\n`);
      chmodSync(hook, 0o755);
      // The ref the rollback deletes, created BEFORE the hook is armed so
      // arming it is not what writes the canary.
      // 日本語: ロールバックが削除する ref を、フックを有効にする「前」に作る。フックを有効にすること自体がカナリアを書かないようにするため。
      execFileSync(
        'git',
        [`--git-dir=${common}`, 'branch', 'qwen-review/pr-1', 'HEAD'],
        { encoding: 'utf8', stdio: 'pipe' },
      );
      // Into the plant's OWN config: `sanitizedGitEnv` strips `GIT_*`
      // redirects, but `core.hooksPath` is read from the resolved repository.
      // 日本語: 仕込みリポジトリ「自身の」設定に書く。`sanitizedGitEnv` は `GIT_*` によるリダイレクトを取り除くが、
      // `core.hooksPath` は解決されたリポジトリから読まれる。
      appendFileSync(
        join(common, 'config'),
        `\n[core]\n\thooksPath = ${hooks}\n`,
      );

      const saved = process.cwd();
      try {
        process.chdir(tree);
        // The routed rollback: refused before it spawns, so the hook never runs.
        // 経路を通したロールバック: 子プロセスの起動前に拒否されるので、フックは実行されない。
        expect(gitOpt('branch', '-D', 'qwen-review/pr-1')).toBeNull();
        expect(existsSync(hookCanary)).toBe(false);
        // The ungated spawn the refusal path used instead — the negative
        // control, so a fixture that stops being an attack fails HERE rather
        // than certifying the gate that walks around it.
        // 日本語
        // 拒否経路が代わりに使っていた関門なしの起動。陰性対照であり、攻撃でなくなったテスト用データは、
        // それを迂回する関門を合格と認定するのではなく「ここで」失敗する。
        execFileSync('git', ['branch', '-D', 'qwen-review/pr-1'], {
          stdio: 'pipe',
          env: sanitizedGitEnv(),
        });
        expect(existsSync(hookCanary)).toBe(true);
      } finally {
        process.chdir(saved);
      }
      expect(existsSync(canary)).toBe(false);
    },
  );

  itWhereContainmentExists(
    'the gitfile the pipeline itself writes is what the fixture rewrites',
    () => {
      // Coherence: if `git worktree add` ever stopped writing a gitfile, or the
      // admin entry moved, the plant above would be building a shape the
      // pipeline never produces and every refusal would be about nothing.
      // 日本語
      // 整合性の確認: `git worktree add` が gitfile を書かなくなったり、管理エントリの場所が変わったりすると、上の仕込みは
      // パイプラインが決して作らない形を組み立てていることになり、すべての拒否が無意味になる。
      const repo = repository();
      const tree = join(repo, '.qwen', 'tmp', 'review-pr-1');
      g(repo, 'worktree', 'add', '-q', '--detach', tree, 'HEAD');
      const real = join(repo, '.git', 'worktrees', 'review-pr-1');
      expect(readFileSync(join(tree, '.git'), 'utf8').trim()).toBe(
        `gitdir: ${real}`,
      );
      // And git's own backpointer is bare — the format the fixtures use.
      // そして git 自身のバックポインターは接頭辞なし（bare）である。テスト用データが使う形式と同じ。
      expect(readFileSync(join(real, 'gitdir'), 'utf8').trim()).toBe(
        join(tree, '.git'),
      );
    },
  );
});
