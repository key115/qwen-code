/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review base-tree`: stand up a BUILT tree at the merge base, so a claim
// about changed behaviour can be measured instead of read.
//
// Every other step in this pipeline looks at one tree. The agents read the PR's
// code, the verifier traces a failure scenario through the PR's code, and even
// the probe capability — which does run something — runs it against the PR's
// code alone. The merge base is known (`fetch-pr` resolves `mergeBaseSha`) and
// is used for exactly one thing: choosing the diff range. Nothing has ever built
// it.
//
// That leaves a whole class of claim decided by reading. "This preserves the
// existing output." "This only adds a field." "Cancelled calls looked the same
// as failures before." Each is a statement about the DIFFERENCE between two
// programs, and the review has only ever had one of them in front of it. Reading
// a diff and concluding what the old behaviour was is exactly the step that goes
// wrong quietly: the new lines are always right there and always look correct,
// and whether they change what a user observes routinely turns on code the diff
// never touches.
//
// With a built base tree the same input can be fed to both and the two outputs
// compared. That is a different kind of evidence from anything else here — not a
// stronger argument, but an observation — and it is the only kind that settles a
// disagreement about what a program used to do.
//
// **What this command deliberately does NOT do: run anything.** It creates the
// tree and builds it, which is the expensive, fiddly, failure-prone half (a
// detached worktree at the right SHA, a stale sibling from a crashed run, the
// minimal build set, the widening loop, deadlines that a real build can meet).
// WHAT to run is the reviewer's question, not this command's — it depends
// entirely on the claim under test, and a fixed scenario would fit almost none
// of them. So the report hands back a path and gets out of the way.
//
// Cost is why this is on demand rather than part of every review: the base
// worktree is a cold checkout, so this is an install AND a build. It is worth it for one claim that turns on it and wasted on
// a review with none, which is why the verifier's brief offers it per finding
// instead of the pipeline spending it up front.
//
// 日本語
// `qwen review base-tree`: マージベース（merge base）にビルド済みのツリーを用意し、変更後の
// 挙動に関する主張を「読む」のではなく「測れる」ようにする。
//
// このパイプラインの他のすべてのステップは 1 つのツリーしか見ない。エージェントは PR の
// コードを読み、検証役（verifier）は PR のコードで失敗シナリオを追い、何かを実際に実行する
// probe 機能でさえ PR のコードだけに対して実行する。マージベースは分かっている
// （`fetch-pr` が `mergeBaseSha` を解決する）が、使われるのは diff の範囲を選ぶ 1 点だけで、
// 誰もそれをビルドしたことがなかった。
//
// そのため、ある種の主張はすべて読むことで判断されていた。「これは既存の出力を保つ」
// 「これはフィールドを 1 つ追加するだけ」「キャンセルされた呼び出しは以前も失敗と同じに
// 見えていた」。どれも 2 つのプログラムの「差」についての主張なのに、レビューは常に片方しか
// 手元に持っていなかった。diff を読んで古い挙動を推定する作業こそ、静かに間違えるステップで
// ある: 新しい行は常に目の前にあって常に正しく見え、ユーザーから見える挙動が変わるか
// どうかは、diff が一度も触れないコードで決まることが多い。
//
// ビルド済みのベースツリーがあれば、同じ入力を両方に与えて 2 つの出力を比較できる。それは
// ここにある他のどれとも異なる種類の証拠であり — より強い議論ではなく「観測」である —
// プログラムが以前何をしていたかについての意見の相違に決着をつけられる唯一の種類である。
//
// **このコマンドが意図的に「しない」こと: 何かを実行すること。** ツリーを作ってビルドする
// だけで、それは高価で厄介で失敗しやすい半分である（正しい SHA の detached worktree、
// クラッシュした実行が残した古い兄弟ツリー、最小のビルド集合、拡張ループ、実際のビルドが
// 間に合う期限）。「何を」実行するかはレビュアーの問いであって、このコマンドの問いではない —
// それは検証対象の主張に完全に依存し、固定のシナリオではほとんど合わない。だからレポートは
// パスを返して身を引く。
//
// これが毎回のレビューの一部ではなくオンデマンドなのはコストのため: ベースの worktree は
// コールドなチェックアウトなので、インストール「と」ビルドが必要になる。それに依存する主張が
// 1 つあれば価値があり、無いレビューでは無駄になる。だから検証役の指示書はパイプラインが
// 前もって費やすのではなく、指摘（finding）ごとにこれを提供する。
//
// 【補足】このファイルの役割: `qwen review base-tree` サブコマンドの実装（runBaseTree()）。
// packages/cli/src/commands/review.ts で `.command(baseTreeCommand)` として登録される。
// 主な処理は (1) マージベース SHA で detached worktree を作成（lib/worktree.ts）、
// (2) build-test.ts の runBuildTest() を buildOnly で実行、(3) ビルド済みツリーの記録と
// 信頼性管理（lib/base-tree-trust.ts）、(4) 既存ツリーの再利用判定。再利用判定では、
// コンテナ内ビルドが書き換えうるツリーに対して git を安全に実行するため、設定の無効化
// （GIT_NEUTRALIZE）、コンテンツフィルタの無効化、.git ポインタの再確認など多重の防御を行う。
// 複数のレビュー shard が同じベースツリーを共有しうるので、ロックと「破棄しない」方針が重要。

import type { CommandModule } from 'yargs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  type Dirent,
  type Stats,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import { baseWorktreePath, REVIEW_TMP_DIR } from './lib/paths.js';
import {
  filterBlankEnv,
  filterScreenForTree,
  resolvedContentTransformForTree,
  untrustedGitfile,
  discardWorktree,
  sanitizedGitEnv,
  worktreeCreateFailureDetail,
  type SweepResult,
} from './lib/worktree.js';
import { runBuildTest, type BuildTestReport } from './build-test.js';
import { DEFAULT_WHOLE_CALL_BUDGET_S } from './lib/build-budget.js';
import {
  baseTreeLockPath,
  baseTreeTrustPath,
  builtTreeRecord,
  dropBuiltTree,
  establishTrust,
  recordBuiltTree,
  runIdentity,
  type BuiltTreeStat,
  type TrustState,
} from './lib/base-tree-trust.js';

// 【補足】base-tree コマンドの出力（--out と stdout に JSON で書かれる）。検証役エージェントは
// available と path を見て A/B 比較を行うかを決める。
export interface BaseTreeReport {
  /**
   * True when a tree stands at `path` and its build succeeded — the only state
   * in which an A/B comparison means anything. A tree that would not compile
   * cannot be run, and a difference measured against one that half-built is not
   * a difference between the two programs.
   *
   * 日本語
   * `path` にツリーが存在し、そのビルドが成功した場合に true — A/B 比較が意味を持つ唯一の
   * 状態。コンパイルできないツリーは実行できず、半分だけビルドされたツリーに対して測った
   * 差は 2 つのプログラムの差ではない。
   */
  available: boolean;
  /** Absolute path to the base worktree, when one was created. （ベースの worktree の絶対パス（作成された場合）。） */
  path?: string;
  /** The commit it holds — the merge base of the PR and its target branch. （保持しているコミット — PR とそのターゲットブランチのマージベース。） */
  baseSha?: string;
  /** The build that ran there; null when the tree could not be created or a fast-path reuse found it already built. （そこで実行したビルド。ツリーを作成できなかった場合や、高速経路の再利用でビルド済みと判明した場合は null。） */
  build: BuildTestReport | null;
  /** What happened, in one line. Rendered to the reviewer verbatim. （何が起きたかを 1 行で。レビュアーにそのまま表示される。） */
  note: string;
}

// 【補足】base-tree の引数。on*Window 系はテスト専用のフック（seam）で、競合状態の
// 「窓」（チェックと実行の間の時間差、TOCTOU）をテストから再現するために使う。
export interface BaseTreeArgs {
  plan: string;
  worktree: string;
  out?: string;
  timeout: number;
  install: boolean;
  /** Test seam: the build step. Production runs the real `runBuildTest`. （テスト用の差し替え口: ビルド手順。本番では実際の `runBuildTest` を実行する。） */
  build?: (worktree: string) => BuildTestReport;
  /**
   * Test seam: runs inside the reuse arm, between the inventory walk and the
   * index-refreshing `git status`.
   *
   * That gap is a real window — the walk is ~1 s on a built tree — and what
   * lands in it is a rewritten `<base>/.git`, after which the `status` runs
   * the planted repository's `filter.<driver>.clean` on the host. The gate
   * re-asks the pointer question there, and a guard with no way to stage the
   * window is a guard no test can hold to account: the entry check fires
   * first for anything planted before the call, so without this seam the
   * re-ask is unreachable from a test and a mutation that deletes it
   * survives. Undefined in production.
   *
   * 日本語
   * テスト用の差し替え口: 再利用分岐の中、インベントリ走査とインデックスを更新する
   * `git status` の間で実行される。
   *
   * この隙間は実在する窓である — ビルド済みツリーの走査は約 1 秒かかる — そこに入り込む
   * のは書き換えられた `<base>/.git` で、その後の `status` は仕込まれたリポジトリの
   * `filter.<driver>.clean` をホスト上で実行してしまう。ゲートはそこでポインタの問いを
   * 再確認する。そして窓を再現する手段の無いガードは、どのテストでも検証できない:
   * 呼び出し前に仕込まれたものには入口のチェックが先に発火するので、この差し替え口が
   * 無いと再確認はテストから到達不能になり、それを削除する変更（mutation）が生き残って
   * しまう。本番では undefined。
   */
  onReuseWindow?: () => void;
  /**
   * Test seam: runs in the post-build stage, between the HEAD read and the
   * pointer re-ask before its index-refreshing `status` — the same window
   * `onReuseWindow` stages for the reuse arm. Undefined in production.
   *
   * 日本語
   * テスト用の差し替え口: ビルド後の段階で、HEAD の読み取りと、インデックスを更新する
   * `status` の前のポインタ再確認との間で実行される — `onReuseWindow` が再利用分岐で
   * 再現するのと同じ窓。本番では undefined。
   */
  onCertifyWindow?: () => void;
  /**
   * Test seam: runs inside `settleCheckoutIndex`, after its second-boundary
   * wait and before the screen and the pointer are asked again — the window
   * its un-blanked refresh must not be steered through. Undefined in
   * production.
   *
   * 日本語
   * テスト用の差し替え口: `settleCheckoutIndex` の中で、秒境界をまたぐ待機の後、
   * スクリーンとポインタが再確認される前に実行される — フィルタを無効化しない更新が
   * 誘導されてはならない窓。本番では undefined。
   */
  onSettleWindow?: () => void;
  /**
   * Test seam: runs in the post-build stage after the index refresh and before
   * the pointer is asked again ahead of the inventory's own spawns. Undefined
   * in production.
   *
   * 日本語
   * テスト用の差し替え口: ビルド後の段階で、インデックス更新の後、インベントリ自身の
   * spawn の前にポインタが再確認されるまでの間で実行される。本番では undefined。
   */
  onInventoryWindow?: () => void;
}

// Sanitized env on both helpers: an exported GIT_DIR redirects repository
// discovery for every call at once — the base tree would be added into the
// redirected repository and its reuse check would read HEAD from it, an A/B
// against the wrong program while every check against the given tree passes.
//
// Every invocation also carries the config neutralization `revParse` carries
// in lib/worktree.ts: these reads run against trees the containerized build
// just held read-write, and a planted `core.fsmonitor` fires on an ordinary
// index read while a planted `core.hooksPath` rides any command that takes
// hooks — both are inert arguments under the `-c` pins, wherever the
// resolved repository's own config points. `maxBuffer` because the ignored
// listing of a real built tree (~100k paths under node_modules/ and dist/,
// measured at 6+ MB) blows straight through spawnSync's 1 MiB default, and
// the fence's record silently never lands when it does — the cap is a
// ceiling, not an allocation.
//
// 日本語
// 両方のヘルパーでサニタイズ済みの env を使う: export された GIT_DIR はすべての呼び出しの
// リポジトリ探索を一斉にリダイレクトする — ベースツリーはリダイレクト先のリポジトリに追加
// され、その再利用チェックは HEAD をそこから読む。与えられたツリーに対するチェックは
// すべて通るのに、違うプログラムとの A/B になってしまう。
//
// どの呼び出しも、lib/worktree.ts の `revParse` が持つのと同じ設定無効化を伴う: これらの
// 読み取りは、コンテナ化されたビルドが直前まで読み書き可能で保持していたツリーに対して
// 走る。仕込まれた `core.fsmonitor` は普通のインデックス読み取りで発火し、仕込まれた
// `core.hooksPath` はフックを取るあらゆるコマンドに便乗する — `-c` で固定すれば、解決された
// リポジトリ自身の設定がどこを指していても、どちらも無害な引数になる。`maxBuffer` を
// 指定するのは、実際のビルド済みツリーの ignored 一覧（node_modules/ と dist/ 配下の約 10 万
// パス、6 MB 超と測定）が spawnSync のデフォルト 1 MiB をあっさり超え、そうなると
// フェンスの記録が黙って書かれなくなるため — この上限は割り当てではなく天井である。
// 【補足】`-c core.fsmonitor=` は fsmonitor フック（任意コマンド実行になりうる）を無効化し、
// `-c core.hooksPath=/dev/null/no-hooks` は存在しえないパスを指定して git フックを無効化する。
const GIT_NEUTRALIZE = [
  '-c',
  'core.fsmonitor=',
  '-c',
  'core.hooksPath=/dev/null/no-hooks',
];
/**
 * Cut the user-owned config scopes at the source on a measurement spawn:
 * the reviewer's global and system config are outside the mount and trusted
 * as the user's own contract, but the tree's attacker-writable
 * `.gitattributes` is what SELECTS a driver from them, so a blanked
 * measurement must not resolve them at all. `GIT_CONFIG_GLOBAL` replaces the
 * whole global file list (`~/.gitconfig` AND the XDG file) with the null
 * device; `GIT_CONFIG_NOSYSTEM` skips the system file (`GIT_CONFIG_SYSTEM`
 * beside it for completeness, against a build that reads it anyway). What
 * git never reads, no attribute can select.
 *
 * 日本語
 * 測定用の spawn では、ユーザーが所有する設定スコープを根元で断つ: レビュアーのグローバル
 * 設定とシステム設定はマウントの外にあり、ユーザー自身の契約として信頼されるが、そこから
 * ドライバーを「選ぶ」のはツリーの攻撃者が書き込める `.gitattributes` なので、無効化済みの
 * 測定ではそもそもそれらを解決してはならない。`GIT_CONFIG_GLOBAL` はグローバルファイルの
 * 一覧全体（`~/.gitconfig` と XDG のファイル）を null デバイスで置き換え、
 * `GIT_CONFIG_NOSYSTEM` はシステムファイルをスキップする（念のため `GIT_CONFIG_SYSTEM` も
 * 並べて、それでも読むビルドに備える）。git が決して読まないものは、どの属性も選べない。
 */
const NO_USER_CONFIG_ENV: NodeJS.ProcessEnv = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_CONFIG_SYSTEM: process.platform === 'win32' ? 'NUL' : '/dev/null',
};
const GIT_MAX_BUFFER = 512 * 1024 * 1024;
/**
 * A deadline on every spawn here, the way `revParse` carries one in
 * lib/worktree.ts.
 *
 * These run against a tree the containerized build just held read-write, and
 * a `git` that never returns is not a theoretical shape: a planted
 * repository on an unreachable mount, or a `filter.<driver>.clean` that
 * blocks, hangs the shard with no output and no report — the A/B lane
 * suppressed for the round and read as infrastructure trouble. Generous
 * compared to `revParse`'s 30 s because these ARE the big reads (a real
 * tree's listing measured 131 ms and its `status` more), and a ceiling is
 * not a budget: it only has to be shorter than the caller's own.
 *
 * 日本語
 * lib/worktree.ts の `revParse` と同様に、ここでのすべての spawn に期限を付ける。
 *
 * これらはコンテナ化されたビルドが直前まで読み書き可能で保持していたツリーに対して走り、
 * 戻らない `git` は理論上の話ではない: 到達不能なマウント上に仕込まれたリポジトリや、
 * ブロックする `filter.<driver>.clean` は、出力もレポートも無いまま shard をハングさせる —
 * そのラウンドの A/B レーンは抑止され、インフラの問題として読まれる。`revParse` の 30 秒
 * より長めなのは、これらが大きな読み取りだから（実ツリーの一覧が 131 ms、`status` は
 * それ以上と測定）。天井は予算ではない: 呼び出し元自身の期限より短くさえあればよい。
 */
const GIT_TIMEOUT_MS = 120_000;

// 【補足】追加の環境変数なしで git を実行し、stdout を trim して返す。失敗時は例外を投げる。
function gitOut(cwd: string, ...args: string[]): string {
  return gitOutWith(cwd, {}, ...args);
}

/**
 * HEAD as read through the tree's pointer, or null when git could not answer.
 * A read that could not be made is not a moved HEAD — see `unreadableNote`.
 *
 * 日本語
 * ツリーのポインタ（.git）経由で読んだ HEAD。git が答えられなかった場合は null。
 * 読めなかったことは HEAD が動いたことを意味しない — `unreadableNote` 参照。
 */
function readHead(tree: string): string | null {
  try {
    return gitOut(tree, 'rev-parse', 'HEAD');
  } catch {
    return null;
  }
}

/**
 * The decline for a tree this run built whose state could not be READ.
 *
 * `gitOutZ`'s own contract is that a caller treats a failed read "the way it
 * treats any other 'could not enumerate' — decline, never destroy". The reuse
 * arms let the throw reach their arm-wide catch instead, whose fall-through is
 * the rebuild — `dropBuiltTree`, then `discardWorktree` — so a measurement that
 * could not be made deleted the tree a sibling shard was mid-A/B in.
 *
 * 日本語
 * この実行がビルドしたツリーについて、その状態を「読めなかった」場合の辞退（decline）
 * メッセージ。
 *
 * `gitOutZ` 自身の契約は、呼び出し元が読み取り失敗を「他の『列挙できなかった』と同じように
 * 扱う — 辞退し、決して破棄しない」ことである。かつての再利用分岐は例外を分岐全体の catch に
 * 届かせており、そのフォールスルー先は再ビルド — `dropBuiltTree`、次に `discardWorktree` —
 * だったので、行えなかった測定が、兄弟 shard が A/B の最中だったツリーを削除していた。
 */
function unreadableNote(
  baseSha: string,
  tree: string,
  what: string,
  err?: unknown,
): string {
  const why =
    err === undefined
      ? ''
      : ` (${String((err as Error).message ?? err)
          .split('\n')[0]
          .trim()})`;
  return (
    `the base tree at ${baseSha.slice(0, 9)} stands, but ` +
    `${what} could not be read${why} — a read that could not be made says ` +
    'nothing about the tree, and discarding on it would sweep a live tree ' +
    'another probe may be mid-A/B in; declining to reuse or discard it — ' +
    `settle the claim by reading, or remove ${tree} to force a rebuild`
  );
}

/**
 * `gitOut` with extra environment layered OVER the sanitized one — which is
 * how a filter screen's blanks (`filterBlankEnv`) reach the one command that
 * would otherwise run a content filter: `sanitizedGitEnv` strips every
 * inherited `GIT_CONFIG_KEY_n`, and these are added back after it.
 *
 * 日本語
 * サニタイズ済みの環境の「上に」追加の環境変数を重ねる `gitOut`。フィルタスクリーンの
 * 無効化設定（`filterBlankEnv`）は、こうしてコンテンツフィルタを実行しうる唯一のコマンドに
 * 届けられる: `sanitizedGitEnv` は継承した `GIT_CONFIG_KEY_n` をすべて取り除き、これらは
 * その後に追加し直される。
 */
function gitOutWith(
  cwd: string,
  extraEnv: NodeJS.ProcessEnv,
  ...args: string[]
): string {
  const r = spawnSync('git', [...GIT_NEUTRALIZE, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...sanitizedGitEnv(), ...extraEnv },
    maxBuffer: GIT_MAX_BUFFER,
    timeout: GIT_TIMEOUT_MS,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr ?? ''}`);
  }
  return (r.stdout ?? '').trim();
}

/**
 * Blanks for every content filter the tree's resolved config defines, or the
 * reason the config could not be read to the bottom.
 *
 * The shape `worktreeResidue` uses for the identical `status` refresh, and
 * for its stated reason: a repository whose own config defines a filter
 * (git-lfs `--local`, git-crypt) keeps its measurement, where refusing would
 * leave it unmeasured for good — and refusing here while the build arm
 * certified meant only the ask that BUILT ever got a base tree, with a
 * "remove the tree" recovery that loops forever. What cannot be blanked is a
 * filter the screen could not see, so that half still refuses — `unread`
 * only. A dangling include is dropped, exactly as `checkoutFilterCommands`
 * drops it for the same question ("will this spawn run a command"): git skips
 * it, so the refresh reads and runs nothing from it, and refusing on it
 * darkened every CI checkout `actions/checkout` had left an `includeIf` in
 * (see `FilterScreen.dangling` for the measurement).
 *
 * The screen is repo-local by design, but the spawn resolves the whole
 * stack, so the env also cuts the global and system scopes at the source
 * (`NO_USER_CONFIG_ENV`) — see `statusFilterBlanks` below.
 *
 * 日本語
 * ツリーの解決済み設定が定義するすべてのコンテンツフィルタの無効化設定、または設定を
 * 最後まで読めなかった理由。
 *
 * `worktreeResidue` が同じ `status` 更新に使う形であり、理由も同じ: 自身の設定でフィルタを
 * 定義するリポジトリ（git-lfs `--local`、git-crypt）は測定を保てる。拒否すると永久に測定
 * できなくなる — しかもビルド分岐が認定している間にここで拒否すると、ベースツリーを得られる
 * のは「ビルドした」問い合わせだけになり、「ツリーを削除せよ」という回復手段が無限ループする。
 * 無効化できないのはスクリーンが見えなかったフィルタなので、その半分は引き続き拒否する —
 * `unread` だけ。宙に浮いた include は捨てる。`checkoutFilterCommands` が同じ問い
 * （「この spawn はコマンドを実行するか」）に対して捨てるのとまったく同じで、git はそれを
 * スキップするので、更新はそこから何も読まず何も実行しない。それで拒否すると、
 * `actions/checkout` が `includeIf` を残したすべての CI チェックアウトが暗転していた
 * （測定は `FilterScreen.dangling` 参照）。
 *
 * スクリーンは設計上リポジトリローカルだが、spawn は設定スタック全体を解決するので、env は
 * グローバルとシステムのスコープも根元で断つ（`NO_USER_CONFIG_ENV`）— 下の
 * `statusFilterBlanks` 参照。
 * 【注意: 実装との差異】この JSDoc は内容から statusFilterBlanks() の説明だが、直後にある
 * のは unseenConfigNote()（再測定できない場合の辞退メッセージを作る関数）である。
 */
function unseenConfigNote(baseSha: string, reason: string): string {
  return (
    `the base tree at ${baseSha.slice(0, 9)} cannot be re-measured ` +
    `safely: ${reason}. Declining to reuse or discard it; settle the claim ` +
    'by reading'
  );
}

// 【補足】戻り値はユニオン型 `NodeJS.ProcessEnv | string`。オブジェクトなら git に渡す
// フィルタ無効化用の env、文字列なら「安全に測れない理由」（呼び出し側は typeof で判別する）。
function statusFilterBlanks(tree: string): NodeJS.ProcessEnv | string {
  const screen = filterScreenForTree(tree);
  if (screen === null) {
    return 'the repository the base tree resolves to could not be screened for content filters';
  }
  const unseen = screen.unread;
  if (unseen.length > 0) {
    return (
      `its repo-local git config could not be read to the bottom ` +
      `(${unseen.slice(0, 3).join(', ')}${unseen.length > 3 ? ', …' : ''}), ` +
      'and a content filter reached that way would run on the index refresh ' +
      'with nothing to blank it'
    );
  }
  // The screen sees REPO-LOCAL config only, but the spawn below resolves the
  // whole stack: a `filter.<driver>.clean` in the reviewer's GLOBAL or system
  // config is just as executable, and the tree's own attacker-writable
  // `.gitattributes` is what selects the driver. Those names cannot be
  // enumerated to this screen's read-to-the-bottom standard — and must not
  // feed the checkout gate's refuse-on-any-hit list — so instead of blanking
  // them by name the measurement reads no user config AT ALL: what git never
  // reads, no attribute can select, and no normalizing global driver can
  // quietly map a rewrite back onto the indexed blob. The honest half of the
  // trade is `settleCheckoutIndex`'s: its trigger covers the full stack, so a
  // filter that lives only in `~/.gitconfig` (git-lfs installed the default
  // way) still gets its stat-fresh index first.
  //
  // 日本語
  // スクリーンが見るのはリポジトリローカルの設定だけだが、下の spawn は設定スタック全体を
  // 解決する: レビュアーのグローバル設定やシステム設定にある `filter.<driver>.clean` も
  // 同じく実行可能で、ドライバーを選ぶのはツリー自身の攻撃者が書き込める `.gitattributes`
  // である。それらの名前はこのスクリーンの「最後まで読む」基準では列挙できず — しかも
  // チェックアウトゲートの「1 件でも当たれば拒否」リストに流してはならない — ので、名前で
  // 無効化する代わりに、測定ではユーザー設定を「一切」読まない: git が読まないものはどの
  // 属性も選べず、正規化するグローバルドライバーが書き換えをこっそりインデックス済み blob に
  // 戻すこともできない。このトレードオフの誠実な半分は `settleCheckoutIndex` 側にある:
  // そのトリガーはスタック全体をカバーするので、`~/.gitconfig` にしか無いフィルタ
  // （標準的な方法でインストールした git-lfs）でも、まず stat が新しいインデックスを得られる。
  return { ...NO_USER_CONFIG_ENV, ...filterBlankEnv(screen.filters) };
}

/**
 * Settle a fresh checkout's index once, WITH the repository's own filters, so
 * the blanked refreshes after it compare what they should.
 *
 * `worktree add` smudges every file a content filter selects (git-lfs
 * `--local`, git-crypt), so those working bytes are not the cleaned blob. And
 * git can judge "racily clean" in whole seconds — the git this was measured
 * on does, while a build that compares nanoseconds does not: a file whose
 * timestamp falls in the second the index was written must then have its
 * CONTENT compared on every later refresh. A BLANKED refresh compares it without the clean filter, finds
 * bytes that differ from the blob, and reports it modified — measured on git
 * 2.47.3 — so the post-build check refused every such tree and the reuse arm
 * declined it: the lane dead for any repository with a filtered tracked file.
 *
 * One refresh after the second has turned compares those files through their
 * filters and writes an index newer than they are, after which a blanked
 * refresh compares only what CHANGED — and compares raw bytes for it, which is
 * stricter.
 *
 * This runs filters, deliberately and only here: the ones the repository's own
 * config defines, on the tree `worktree add` has just checked out through those
 * very filters, before the build opens the window — the exposure the
 * checkout's own smudge already has. What the wait itself opens is closed the
 * way the reuse arm closes its window: the screen and the pointer are asked
 * AGAIN after it, immediately before the spawn, and a config that changed in
 * between settles nothing — a filter key that appeared, an include target that
 * appeared or vanished (which is how a known key gets a new command from a file
 * that was dangling), config that became unreadable. What it cannot see is a
 * command rewritten in place under a known key, in a config file that was
 * already readable: whoever can write such a file already chooses what
 * `worktree add`'s own smudge runs, so the window adds nothing to that. Nor
 * does it see a per-worktree `config.worktree` created mid-wait under the
 * common dir's `worktrees/` — the screen does not list that file while it is
 * absent — which lives host-side, outside the mount, where nothing the
 * reviewed code runs can write. A repository whose resolved config transforms
 * nothing pays one extra `git config` read and no wait. Best effort: a
 * refresh that does not land leaves the blanked check to refuse, which is the
 * fail-closed answer.
 *
 * 日本語
 * 新しいチェックアウトのインデックスを、リポジトリ自身のフィルタを「有効にして」一度だけ
 * 落ち着かせる（settle）。こうすると、その後のフィルタ無効化済みの更新が本来比較すべき
 * ものを比較できる。
 *
 * `worktree add` はコンテンツフィルタが選ぶすべてのファイル（git-lfs `--local`、
 * git-crypt）に smudge を適用するので、作業ツリー上のバイト列はクリーン化された blob では
 * ない。そして git は「際どくクリーン（racily clean）」を秒単位で判定しうる — 測定した git
 * はそうで、ナノ秒で比較するビルドはそうではない: インデックスが書かれたのと同じ秒に
 * タイムスタンプが入るファイルは、以後の更新のたびに「内容」を比較しなければならない。
 * フィルタ無効化済みの更新はクリーンフィルタ無しでそれを比較し、blob と異なるバイト列を
 * 見つけて「変更あり」と報告する — git 2.47.3 で測定 — ので、ビルド後のチェックはそうした
 * ツリーをすべて拒否し、再利用分岐も辞退していた: フィルタ対象の追跡ファイルを持つ
 * リポジトリでは A/B レーンが死んでいた。
 *
 * 秒が切り替わった後に 1 回更新すれば、それらのファイルをフィルタ経由で比較し、ファイル
 * より新しいインデックスを書く。以後のフィルタ無効化済みの更新は「変わった」ものだけを
 * 比較し — しかも生のバイト列で比較するので、より厳格になる。
 *
 * これはフィルタを実行する。意図的に、そしてここでだけ: リポジトリ自身の設定が定義する
 * フィルタを、`worktree add` がまさにそのフィルタ経由でチェックアウトしたばかりのツリーに
 * 対して、ビルドが窓を開ける前に実行する — チェックアウト自身の smudge がすでに持つのと
 * 同じ露出である。待機自体が開ける窓は、再利用分岐が窓を閉じるのと同じ方法で閉じる:
 * 待機後、spawn の直前にスクリーンとポインタを「再度」確認し、その間に設定が変わって
 * いれば何も settle しない — 現れたフィルタキー、現れたり消えたりした include 先（宙に
 * 浮いていたファイルから既知のキーが新しいコマンドを得る経路）、読めなくなった設定。
 * 見えないのは、すでに読めていた設定ファイル内で既知のキーの下のコマンドがその場で書き
 * 換えられた場合である: そうしたファイルを書ける者は `worktree add` 自身の smudge が何を
 * 実行するかをすでに選べるので、窓はそこに何も加えない。また、待機中に共通ディレクトリの
 * `worktrees/` 配下に作られたワークツリー単位の `config.worktree` も見えない — スクリーンは
 * そのファイルが無い間はそれを列挙しない — が、それはホスト側、マウントの外にあり、レビュー
 * 対象コードが実行するものは何も書けない。解決済み設定が何も変換しないリポジトリは
 * `git config` の読み取りを 1 回余分に払うだけで、待機は無い。ベストエフォート: 更新が
 * 成功しなければフィルタ無効化済みのチェックが拒否することになり、それがフェイルクローズの
 * 答えである。
 */
function settleCheckoutIndex(tree: string, onWindow?: () => void): void {
  const before = filterScreenForTree(tree);
  if (before === null) return;
  // The repo-local screen alone cannot answer "did the checkout transform
  // bytes": a filter defined only in the reviewer's GLOBAL or system config
  // (git-lfs installed the default way) smudges exactly the same, and the
  // blanked measurements no longer read those scopes at all — so an
  // unsettled global-only-filter tree compared smudged bytes against the
  // cleaned blob and was refused: the A/B lane dead for every repository
  // whose filter lives in `~/.gitconfig`. The trigger therefore asks git's
  // own resolved config. The repo-local screen stays as the WINDOW guard
  // below, because that scope is the one the mount can rewrite during the
  // wait; global and system config are the user's own, which nothing the
  // reviewed code runs can write.
  //
  // 日本語
  // リポジトリローカルのスクリーンだけでは「チェックアウトはバイト列を変換したか」に
  // 答えられない: レビュアーのグローバル設定やシステム設定にだけ定義されたフィルタ
  // （標準的な方法でインストールした git-lfs）も同じく smudge し、フィルタ無効化済みの
  // 測定はもうそれらのスコープを一切読まない — なので settle していないグローバル限定
  // フィルタのツリーは smudge 済みバイト列をクリーン化された blob と比較して拒否されていた:
  // `~/.gitconfig` にフィルタがあるすべてのリポジトリで A/B レーンが死んでいた。そこで
  // トリガーは git 自身の解決済み設定に尋ねる。リポジトリローカルのスクリーンは下の
  // 「窓」のガードとして残す。待機中にマウントが書き換えられるのはそのスコープだからで、
  // グローバルとシステムの設定はユーザー自身のもので、レビュー対象コードが実行するものは
  // 何も書けない。
  if (before.filters.length === 0 && !resolvedContentTransformForTree(tree)) {
    return;
  }
  // 【補足】次の秒境界 + 20ms まで同期的に待つ。Atomics.wait() は SharedArrayBuffer 上で
  // スレッドをブロックする「同期 sleep」の慣用句（Node.js には Thread.sleep() 相当が無いため）。
  const wait = 1000 - (Date.now() % 1000) + 20;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
  onWindow?.();
  const after = filterScreenForTree(tree);
  if (after === null || after.unread.length > 0) return;
  if (
    JSON.stringify([after.filters, after.dangling]) !==
    JSON.stringify([before.filters, before.dangling])
  ) {
    return;
  }
  if (untrustedGitfile(tree) !== null) return;
  spawnSync('git', [...GIT_NEUTRALIZE, 'update-index', '-q', '--refresh'], {
    cwd: tree,
    env: sanitizedGitEnv(),
    stdio: 'ignore',
    timeout: GIT_TIMEOUT_MS,
  });
}

/**
 * A path npm's PATH or Node's resolution walk reaches under a `node_modules`:
 * the `.bin` directory itself or anything in it, or a PACKAGE — any entry
 * right after `node_modules/` that is not a dot-directory. The dot-directories
 * other than `.bin` (`.vite`, `.cache`) are where the A/B's own caches land,
 * and no bare specifier can name one.
 *
 * 日本語
 * `node_modules` 配下で、npm の PATH や Node のモジュール解決の走査が到達するパス:
 * `.bin` ディレクトリ自体とその中身、またはパッケージ — `node_modules/` の直後にある
 * ドットディレクトリ以外のエントリ。`.bin` 以外のドットディレクトリ（`.vite`、`.cache`）は
 * A/B 自身のキャッシュが置かれる場所で、どの素の指定子（bare specifier）もそれを指せない。
 */
const RESOLVED_UNDER_NODE_MODULES =
  /(?:^|\/)node_modules\/(?:\.bin(?:\/|$)|[^./])/;

/**
 * Files a package manager reads BY NAME from the tree it runs in, and which
 * choose what runs: `.npmrc` (`script-shell`, `node-options`), a nested
 * `package.json` (a new prefix, with its own `scripts`), and the yarn and
 * pnpm equivalents — Yarn PnP's resolution map among them.
 *
 * 日本語
 * パッケージマネージャーが実行するツリーから「名前で」読み、何が実行されるかを選ぶ
 * ファイル: `.npmrc`（`script-shell`、`node-options`）、入れ子の `package.json`（独自の
 * `scripts` を持つ新しい prefix）、および yarn と pnpm の同等物 — Yarn PnP の解決マップも含む。
 */
const PACKAGE_MANAGER_CONFIG = new Set([
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.pnpmfile.cjs',
  '.pnp.cjs',
  '.pnp.loader.mjs',
  'package.json',
]);

/**
 * The first path the tree holds now, and the record does not, whose SHAPE
 * confers execution — or null.
 *
 * `inventoryMatches` tolerates additions, because the A/B's own cache and
 * coverage output lands in this tree. But not every addition is output. A
 * NEW `<tree>/node_modules/.bin/node` is a command: npm run-script prepends
 * that directory to PATH, so it wins over `/usr/bin/node` for everything the
 * base side runs. The reason once given for tolerating it — that an ancestor
 * `.bin` outranked it anyway — stopped holding when `unfencedResolutionAncestor`
 * started refusing on exactly that ancestor.
 *
 * So the shapes that confer execution are taken back, and each is one no
 * honest A/B writes: a symlink (it can stand in for any file or directory), an
 * execute bit, a path under `.bin` or a package directory, a package
 * manager's config. `npm ci` writes all of these, and those are recorded.
 * What remains tolerated is a plain data file at a new path — see
 * `inventoryMatches` for what that still leaves open.
 *
 * 日本語
 * ツリーに現在存在し記録には無いパスのうち、その「形」が実行権を与える最初のもの —
 * 無ければ null。
 *
 * `inventoryMatches` は追加を許容する。A/B 自身のキャッシュやカバレッジ出力がこのツリーに
 * 置かれるからである。しかしすべての追加が出力ではない。新しい
 * `<tree>/node_modules/.bin/node` はコマンドである: npm run-script はそのディレクトリを
 * PATH の先頭に追加するので、ベース側が実行するすべてで `/usr/bin/node` より優先される。
 * かつてこれを許容した理由 — どうせ祖先の `.bin` のほうが優先される — は、
 * `unfencedResolutionAncestor` がまさにその祖先を拒否し始めた時点で成り立たなくなった。
 *
 * そこで実行権を与える形は取り戻す（許容しない）。どれも誠実な A/B が書くことのないもの:
 * シンボリックリンク（任意のファイルやディレクトリの代役になれる）、実行ビット、`.bin` や
 * パッケージディレクトリ配下のパス、パッケージマネージャーの設定。`npm ci` はこれらすべてを
 * 書くが、それらは記録済みである。許容し続けるのは新しいパスにある素のデータファイルだけ —
 * それでも何が開いたままかは `inventoryMatches` 参照。
 */
function executableAddition(
  tree: string,
  current: Record<string, BuiltTreeStat>,
  recorded: Record<string, BuiltTreeStat>,
): string | null {
  for (const p of Object.keys(current)) {
    if (Object.prototype.hasOwnProperty.call(recorded, p)) continue;
    if (RESOLVED_UNDER_NODE_MODULES.test(p)) return p;
    if (PACKAGE_MANAGER_CONFIG.has(p.slice(p.lastIndexOf('/') + 1))) return p;
    // Asked of the path as it stands NOW, through `lstat`: a link — which
    // can stand in for any file or directory — or a regular file carrying an
    // execute bit. The file test is kept to regular files because a link's
    // own mode carries every bit, which would otherwise answer the link
    // question by accident.
    // `lstat` を通じて、パスの「今の」状態に尋ねる: リンク — 任意のファイルや
    // ディレクトリの代役になれる — か、実行ビットを持つ通常ファイルか。ファイルの判定を
    // 通常ファイルに限るのは、リンク自身のモードはすべてのビットを持つので、そうしないと
    // リンクの問いに偶然答えてしまうから。
    let st: Stats;
    try {
      st = lstatSync(joinBytes(tree, Buffer.from(p, 'latin1')));
    } catch (err) {
      // Gone since the walk: nothing stands there to run. Anything else is
      // a path this cannot describe, which refuses like every other arm.
      // 走査後に消えた: そこには実行されるものが何も無い。それ以外は記述できないパスで、
      // 他のすべての分岐と同様に拒否する。
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return p;
    }
    if (st.isSymbolicLink()) return p;
    if (st.isFile() && (st.mode & 0o111) !== 0) return p;
  }
  return null;
}

/**
 * The NUL-delimited form, in RAW BYTES.
 *
 * No `encoding`, so `stdout` arrives as a Buffer: a filename is a byte
 * string, not text, and decoding it as utf8 replaces every undecodable byte
 * with U+FFFD — which is exactly the thing the `-z` form exists to preserve.
 * One `touch $'plant-\xff-name.js'` inside the mount was enough to make the
 * decoded path fail `lstat` with ENOENT, throw out of the whole enumeration,
 * and leave the build with no record at all — suppressing the A/B lane for
 * the round through a note that reads as infrastructure. Bytes in, bytes
 * compared, bytes recorded (see `inventoryKey`).
 *
 * `.trim()` is not applied either — `gitOut`'s would eat a leading-space
 * filename, and the record separator here is NUL, not whitespace.
 *
 * A non-empty stderr on an otherwise-successful listing is an INCOMPLETE
 * answer, not a warning to ignore: `ls-files` reports a directory it could
 * not read as `warning: unable to readdir …`, skips that subtree, and still
 * exits 0. Returning the short listing would write a baseline that silently
 * omits every path under it, so anything dropped there afterwards is
 * invisible to the fence. The caller treats the throw the way it treats any
 * other "could not enumerate" — decline, never destroy.
 *
 * 日本語
 * NUL 区切り形式（`-z`）の出力を「生のバイト列」で返す。
 *
 * `encoding` を指定しないので `stdout` は Buffer で届く: ファイル名はテキストではなく
 * バイト列であり、utf8 としてデコードするとデコードできないバイトがすべて U+FFFD に置き
 * 換えられる — それこそ `-z` 形式が保とうとしているものである。マウント内での
 * `touch $'plant-\xff-name.js'` 1 回だけで、デコード後のパスが ENOENT で `lstat` に失敗し、
 * 列挙全体から例外が飛び出し、ビルドは記録をまったく持たずに終わった — インフラ問題に
 * 見える note によって、そのラウンドの A/B レーンが抑止された。バイト列で受け取り、
 * バイト列で比較し、バイト列で記録する（`inventoryKey` 参照）。
 *
 * `.trim()` も適用しない — `gitOut` の trim は先頭が空白のファイル名を食べてしまい、ここ
 * でのレコード区切りは空白ではなく NUL である。
 *
 * 成功した一覧で stderr が空でないのは「不完全な」回答であって、無視してよい警告ではない:
 * `ls-files` は読めなかったディレクトリを `warning: unable to readdir …` と報告し、その
 * サブツリーを飛ばし、それでも終了コード 0 を返す。短い一覧を返すと、その配下のすべての
 * パスを黙って省いたベースラインを書くことになり、その後そこに置かれたものはフェンス
 * （fence）から見えなくなる。呼び出し元はこの例外を他の「列挙できなかった」と同じに扱う —
 * 辞退し、決して破棄しない。
 * 【補足】戻り値は末尾の NUL を 1 つ取り除いた Buffer（subarray はコピーせずビューを返す）。
 */
function gitOutZ(cwd: string, ...args: string[]): Buffer {
  const r = spawnSync('git', [...GIT_NEUTRALIZE, ...args], {
    cwd,
    env: sanitizedGitEnv(),
    maxBuffer: GIT_MAX_BUFFER,
    timeout: GIT_TIMEOUT_MS,
  });
  if (r.error) throw r.error;
  const stderr = (r.stderr ?? Buffer.alloc(0)).toString('utf8').trim();
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${stderr}`);
  }
  if (stderr !== '') {
    throw new Error(
      `git ${args.join(' ')} answered with warnings, so the listing is ` +
        `incomplete and cannot be a baseline: ${stderr}`,
    );
  }
  const out = r.stdout ?? Buffer.alloc(0);
  return out.length > 0 && out[out.length - 1] === 0
    ? out.subarray(0, out.length - 1)
    : out;
}

// 【補足】出力を使わない git 実行（worktree add などの副作用目的）。失敗時は例外を投げる。
function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', [...GIT_NEUTRALIZE, ...args], {
    cwd,
    encoding: 'utf8',
    env: sanitizedGitEnv(),
    maxBuffer: GIT_MAX_BUFFER,
    timeout: GIT_TIMEOUT_MS,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr ?? ''}`);
  }
}

/**
 * The tree's untracked AND ignored entries, as raw byte paths relative to
 * the tree.
 *
 * ONE `ls-files` call, not `git status` and not two: status collapses a
 * directory to one `dir/` entry, and a plant dropped INSIDE a directory the
 * build left — `dist/cli.js`, `node_modules/.bin/<x>`, exactly what a
 * host-side A/B executes — then changes no set membership. And `--others`
 * WITHOUT `--exclude-standard` already returns the union of the untracked
 * and the ignored, so the two filtered walks this used to pay for were one
 * walk's worth of answer bought twice.
 *
 * `ls-files --others` collapses at an UNREGISTERED nested repository: it
 * stops descending and emits the single entry `dir/`. A dependency fetched
 * from a git URL, or a `git init` run inside the mount, produces one.
 * `expandCollapsed` walks those itself rather than refusing them — refusing
 * would kill the A/B lane for the round on a legitimate tree, which is the
 * failure this fence keeps being asked not to cause.
 *
 * A REGISTERED submodule is a different shape and the earlier note here got
 * it wrong: a gitlink in the index makes `--others` emit nothing at all for
 * that path — no files and no collapsed entry — so it is enumerated
 * separately (`gitlinkPaths`).
 *
 * 日本語
 * ツリーの未追跡（untracked）「かつ」無視（ignored）エントリを、ツリーからの相対の生バイト
 * パスで返す。
 *
 * `git status` でも 2 回の呼び出しでもなく、1 回の `ls-files` 呼び出し: status は
 * ディレクトリを 1 つの `dir/` エントリにまとめてしまい、ビルドが残したディレクトリの
 * 「中に」置かれた仕込み — `dist/cli.js`、`node_modules/.bin/<x>`、まさにホスト側の A/B が
 * 実行するもの — は集合の所属を何も変えない。そして `--exclude-standard` 無しの `--others`
 * はすでに未追跡と無視の和集合を返すので、以前払っていた 2 回のフィルタ付き走査は、1 回分の
 * 答えを 2 回買っていたにすぎない。
 *
 * `ls-files --others` は「未登録の」入れ子リポジトリのところでまとめてしまう: そこで降下を
 * 止め、`dir/` という 1 エントリだけを出力する。git URL から取得した依存や、マウント内で
 * 実行された `git init` はこれを生む。`expandCollapsed` はそれらを拒否せず自分で走査する —
 * 拒否すると正当なツリーでそのラウンドの A/B レーンを殺してしまい、それはこのフェンスが
 * 起こさないよう繰り返し求められている失敗である。
 *
 * 「登録済みの」サブモジュールは別の形で、以前ここにあった注記は間違っていた: インデックス
 * 内の gitlink があると `--others` はそのパスについて何も出力しない — ファイルも、まとめた
 * エントリも — ので、別途列挙する（`gitlinkPaths`）。
 */
function untrackedPaths(tree: string): Buffer[] {
  const split = (out: Buffer): Buffer[] => {
    const parts: Buffer[] = [];
    let at = 0;
    for (;;) {
      const nul = out.indexOf(0, at);
      const end = nul === -1 ? out.length : nul;
      if (end > at) parts.push(out.subarray(at, end));
      if (nul === -1) break;
      at = nul + 1;
    }
    return parts;
  };
  // ONE walk, not two. `--exclude-standard` is what makes `--others` skip
  // ignored paths, so WITHOUT it a single `--others` returns the union the
  // two filtered walks were being paid for separately — measured on a
  // fixture holding an ignored directory, a nested repository and plain
  // untracked files, the unfiltered walk returns exactly the concatenation.
  // At real scale that is ~100k paths listed once instead of twice.
  //
  // No sort either: the inventory is a map, so the order it is built in
  // moves no comparison, and git's own output order is already
  // deterministic for the record's readability.
  //
  // 日本語
  // 走査は 2 回ではなく 1 回。`--others` に無視パスを飛ばさせるのは `--exclude-standard`
  // なので、それ無しの 1 回の `--others` が、2 回のフィルタ付き走査で別々に払っていた
  // 和集合を返す — 無視ディレクトリ、入れ子リポジトリ、素の未追跡ファイルを持つ fixture で
  // 測定したところ、フィルタ無しの走査はちょうどその連結を返した。実際の規模では約 10 万
  // パスを 2 回ではなく 1 回列挙することになる。
  //
  // ソートもしない: インベントリはマップなので、構築順はどの比較にも影響せず、git 自身の
  // 出力順は記録の読みやすさのためにすでに決定的である。
  const out: Buffer[] = [];
  for (const entry of split(gitOutZ(tree, 'ls-files', '-z', '--others'))) {
    if (entry[entry.length - 1] === SEP_BYTE) {
      expandCollapsed(tree, entry.subarray(0, entry.length - 1), out);
    } else {
      out.push(entry);
    }
  }
  // ...and every REGISTERED submodule, which neither arm of the fence can
  // otherwise see. A gitlink (mode 160000 in the index) makes `ls-files
  // --others` emit nothing at all for that path — not the files inside it and
  // not even a collapsed `dir/` entry, which is what an UNREGISTERED nested
  // repository gets — and `status --porcelain --untracked-files=no` reports a
  // moved pointer but never the content. So the whole subtree was absent from
  // the inventory while the tree was certified around it. Verified against
  // git 2.43: a superproject with a committed gitlink lists neither
  // `deps/lib` nor anything under it.
  // …そして登録済みのサブモジュールすべて。これはフェンスのどちらの分岐からも本来見え
  // ない。gitlink（インデックス上のモード 160000）があると `ls-files --others` はその
  // パスについて何も出力しない — 中のファイルも、「未登録の」入れ子リポジトリが得る
  // まとめた `dir/` エントリさえも — し、`status --porcelain --untracked-files=no` は
  // 動いたポインタは報告しても中身は決して報告しない。そのため、サブツリー全体が
  // インベントリから欠けたまま、その周りのツリーが認定されていた。git 2.43 で確認:
  // gitlink をコミットしたスーパープロジェクトは `deps/lib` もその配下も列挙しない。
  for (const rel of gitlinkPaths(tree)) {
    expandCollapsed(tree, rel, out);
  }
  return out;
}

/**
 * The registered submodule paths, as raw byte paths relative to the tree.
 *
 * `ls-files --stage` is the authority: a gitlink is mode `160000`, and the
 * `-z` form keeps the name byte-exact the way the rest of this module does.
 * It is a second spawn, which R1-11 had just removed one of — measured on
 * this repository it costs 8 ms against the untracked walk's 175 ms, because
 * it reads the index rather than the working tree.
 * A path that is registered but not materialised on disk is skipped — there
 * is nothing to walk, and the gitlink's own pointer is tracked state the
 * `status` arm already rules on.
 *
 * 日本語
 * 登録済みサブモジュールのパスを、ツリーからの相対の生バイトパスで返す。
 *
 * `ls-files --stage` が権威である: gitlink はモード `160000` で、`-z` 形式はこの
 * モジュールの他の部分と同様に名前をバイト単位で正確に保つ。spawn が 1 回増えるが（R1-11 で
 * 1 回減らしたばかりだった）、このリポジトリで測定すると未追跡の走査の 175 ms に対して
 * 8 ms で済む。作業ツリーではなくインデックスを読むからである。
 * 登録されているがディスク上に実体化していないパスはスキップする — 走査するものが無く、
 * gitlink 自身のポインタは `status` 分岐がすでに判定する追跡済みの状態である。
 */
function gitlinkPaths(tree: string): Buffer[] {
  const out: Buffer[] = [];
  const staged = gitOutZ(tree, 'ls-files', '-z', '--stage');
  let at = 0;
  for (;;) {
    const nul = staged.indexOf(0, at);
    const end = nul === -1 ? staged.length : nul;
    if (end > at) {
      const record = staged.subarray(at, end);
      // `<mode> <object> <stage>\t<path>` — the tab is the only separator a
      // path cannot contain.
      // `<mode> <object> <stage>\t<path>` — タブはパスに含まれえない唯一の区切り文字。
      // 【補足】正確には -z 形式ではパス中のタブもそのまま出るが、最初のタブより前に
      // パスは来ないので、最初のタブで分割すれば安全という意味【推測】。
      const tab = record.indexOf(0x09);
      if (tab > 0 && record.subarray(0, 6).toString('latin1') === '160000') {
        const rel = record.subarray(tab + 1);
        // EVERY present gitlink goes to the walk, a directory or not. The
        // walk describes a non-directory as the entry it is — a link as a
        // link, an escaping one as undescribable — where dropping it here let
        // a submodule swapped for a link out of the tree (invisible to
        // `--others` and, with `ignore = all`, to `status`) be certified
        // with the link standing in it. Containment is the walk's to rule
        // on too — its entrance resolves the path — so a forged `../` name
        // is refused there rather than walked.
        // 存在する gitlink は、ディレクトリかどうかにかかわらず「すべて」走査に回す。
        // 走査は非ディレクトリをそのままのエントリとして記述する — リンクはリンクとして、
        // ツリー外へ逃げるものは記述不能として — が、ここで捨てると、ツリー外へのリンクに
        // すり替えられたサブモジュール（`--others` からも、`ignore = all` なら `status`
        // からも見えない）が、リンクが立ったまま認定されてしまっていた。包含関係の判定も
        // 走査の担当である — 入口でパスを解決する — ので、偽造された `../` 名は走査されず
        // そこで拒否される。
        try {
          lstatSync(joinBytes(tree, rel));
          out.push(rel);
        } catch (err) {
          // Registered but never materialised: nothing to walk. Anything
          // else is a path that could not be described, and the walk's own
          // stat refuses it — never a silent omission from the baseline.
          // 登録済みだが実体化されていない: 走査するものは無い。それ以外は記述できな
          // かったパスで、走査自身の stat がそれを拒否する — ベースラインから黙って
          // 省かれることは決してない。
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') out.push(rel);
        }
      }
    }
    if (nul === -1) break;
    at = nul + 1;
  }
  return out;
}

/** `/` as a byte — what git terminates a collapsed directory entry with. （バイトとしての `/` — git がまとめたディレクトリエントリの末尾に付けるもの。） */
const SEP_BYTE = 0x2f;

/**
 * Whether a byte path, RESOLVED, lies inside the tree.
 *
 * Asked on the resolved path, not the name. A listing from a forged index or a
 * planted repository can carry a `..` name git's own write path refuses, and a
 * clean name can be reached through a parent swapped for a link out of the tree
 * between git's listing and the walk — `lstat` follows every component but the
 * last, and `readdirSync` follows all of them. Resolution answers both at once,
 * where a lexical `..` test answers only the first. `realpath` runs in `latin1`
 * byte space, like every path this module judges; a path that no longer
 * resolves is not an escape — the stat that follows finds nothing there, as for
 * any other churn.
 *
 * 日本語
 * バイトパスを「解決した結果」がツリーの内側にあるか。
 *
 * 名前ではなく解決後のパスで判定する。偽造されたインデックスや仕込まれたリポジトリからの
 * 一覧は、git 自身の書き込み経路が拒否する `..` 名を含みうるし、きれいな名前でも、git の
 * 一覧取得から走査までの間にツリー外へのリンクにすり替えられた親を経由して到達されうる —
 * `lstat` は最後以外のすべての要素を辿り、`readdirSync` はすべてを辿る。解決すれば両方に
 * 同時に答えられるが、字面上の `..` テストは前者にしか答えられない。`realpath` は、この
 * モジュールが判定するすべてのパスと同じく `latin1` のバイト空間で動く。もう解決できない
 * パスは脱出ではない — 続く stat がそこに何も見つけないだけで、他の変動と同じである。
 * 【補足】関数を返す関数（高階関数）。ツリーのルートの realpath を一度だけ計算し、
 * 各パスの判定ではそれを使い回す。
 */
function resolvesInsideTree(tree: string): (abs: Buffer) => boolean {
  const resolveBytes = (p: Buffer): string | null => {
    try {
      return realpathSync(p, { encoding: 'buffer' }).toString('latin1');
    } catch {
      return null;
    }
  };
  const lexicalRoot = Buffer.from(resolve(tree));
  const root = resolveBytes(lexicalRoot) ?? lexicalRoot.toString('latin1');
  return (abs) => {
    const real = resolveBytes(abs);
    if (real === null) return true;
    const up = relative(root, real);
    return (
      up === '' ||
      (up !== '..' && !up.startsWith(`..${sep}`) && !isAbsolute(up))
    );
  };
}

/**
 * Whether a listed path's PARENT, resolved, lies inside the tree — cached per
 * parent directory, because a real inventory lists ~100k paths under a few
 * thousand directories. The last component is the stat's to describe: a link
 * there is recorded as the link it is.
 *
 * The cache lends a parent's first answer to every later entry under it, so a
 * parent swapped for a link AFTER that answer let `lstat` follow the link for
 * the rest of the walk. `escapedSince` asks every cached "inside" again once
 * the walk is done, and names the first parent that no longer resolves inside
 * — the tree itself first, because a top-level entry is judged against the
 * tree and never cached, so a tree swapped for a link mid-walk is seen only
 * there. A swap and a swap back inside the walk is the residual.
 *
 * 日本語
 * 一覧に載ったパスの「親」を解決した結果がツリーの内側にあるか — 親ディレクトリごとに
 * キャッシュする。実際のインベントリは数千のディレクトリの下に約 10 万のパスを列挙する
 * からである。最後の要素は stat が記述する担当: そこにあるリンクはリンクとして記録される。
 *
 * キャッシュは親の最初の答えを、その配下の後続エントリすべてに使い回すので、その答えの
 * 「後で」リンクにすり替えられた親は、走査の残りの間 `lstat` にリンクを辿らせてしまって
 * いた。`escapedSince` は走査完了後にキャッシュ済みの「内側」をすべて再確認し、もう内側に
 * 解決されない最初の親を返す — 最初にツリー自体を確認する。トップレベルのエントリは
 * ツリーに対して判定されキャッシュされないので、走査中にリンクにすり替えられたツリーは
 * そこでしか見えないからである。走査中にすり替えて元に戻すケースは残存リスクである。
 */
function parentInsideTree(tree: string): {
  inside: (rel: Buffer) => boolean;
  escapedSince: () => string | null;
} {
  const insideAt = resolvesInsideTree(tree);
  const seen = new Map<string, boolean>();
  return {
    inside: (rel) => {
      const cut = rel.lastIndexOf(SEP_BYTE);
      if (cut < 0) return true;
      const key = rel.subarray(0, cut).toString('latin1');
      const known = seen.get(key);
      if (known !== undefined) return known;
      const answer = insideAt(joinBytes(tree, rel.subarray(0, cut)));
      seen.set(key, answer);
      return answer;
    },
    escapedSince: () => {
      if (!insideAt(Buffer.from(resolve(tree)))) return '.';
      for (const [key, was] of seen) {
        if (was && !insideAt(joinBytes(tree, Buffer.from(key, 'latin1')))) {
          return key;
        }
      }
      return null;
    },
  };
}

/**
 * How many entries a nested repository may contribute before the listing
 * counts as unmeasurable. A real built tree lists ~100k paths in total, so a
 * single nested repository past this is not a dependency — and an inventory
 * this walk could not finish must decline rather than be recorded short.
 *
 * 日本語
 * 入れ子リポジトリ 1 つが寄与してよいエントリ数の上限。これを超えると一覧は測定不能と
 * みなす。実際のビルド済みツリーは全体で約 10 万パスなので、単独でこれを超える入れ子
 * リポジトリは依存物ではない — そしてこの走査が終えられなかったインベントリは、短いまま
 * 記録されるのではなく辞退しなければならない。
 */
const MAX_COLLAPSED_ENTRIES = 200_000;

/**
 * Enumerate a directory git collapsed, depth-first, appending byte paths
 * relative to the tree.
 *
 * `withFileTypes` so the walk never follows a link: a symlink inside a
 * nested repository is recorded as a link (see `untrackedInventory`), never
 * descended into.
 *
 * 日本語
 * git がまとめてしまったディレクトリを深さ優先で列挙し、ツリーからの相対バイトパスを
 * `out` に追加する。
 *
 * `withFileTypes` を使うので走査はリンクを決して辿らない: 入れ子リポジトリ内の
 * シンボリックリンクはリンクとして記録され（`untrackedInventory` 参照）、その中へ降りる
 * ことはない。
 * 【補足】再帰ではなく明示的なスタック（配列）で深さ優先探索している。
 */
function expandCollapsed(tree: string, rel: Buffer, out: Buffer[]): void {
  const insideTree = resolvesInsideTree(tree);
  const stack: Buffer[] = [rel];
  let seen = 0;
  while (stack.length > 0) {
    const dir = stack.pop()!;
    const abs = joinBytes(tree, dir);
    // `readdirSync` FOLLOWS a symlink at the path it is handed, so the
    // `withFileTypes` guarantee above covers the children only — never the
    // directory being opened. That directory was a real one when git listed
    // it (a collapsed `dir/`) or when its parent was read, but the walk runs
    // seconds later on a tree a sibling may be writing, and a swap to a link
    // in that window made this record the HOST files the link led to as
    // though they were the tree's — certifying where the same link, planted
    // before the listing, is refused.
    //
    // So the path is `lstat`ed first, and anything that is no longer a real
    // directory is handed to the per-entry stat as an entry in its own
    // right. That stat describes a link as a link — and an escaping
    // directory target as undescribable, which is the truthful refusal — and
    // skips a path that vanished, like any other churn. Never skipped HERE:
    // an inventory that silently omits a subtree is not a baseline.
    //
    // 日本語
    // `readdirSync` は渡されたパスのシンボリックリンクを「辿る」ので、上の
    // `withFileTypes` の保証が及ぶのは子要素だけで、開こうとしているディレクトリ自体には
    // 及ばない。そのディレクトリは git が一覧にしたとき（まとめた `dir/`）や親を読んだ
    // ときには本物だったが、走査は数秒後に、兄弟が書き込んでいるかもしれないツリー上で
    // 走る。その窓でリンクにすり替えられると、リンク先の「ホストの」ファイルをツリーの
    // ものとして記録してしまっていた — 一覧取得前に仕込まれた同じリンクなら拒否されるのに、
    // 認定してしまう。
    //
    // そこでまずパスを `lstat` し、もう本物のディレクトリではないものは、それ自体を
    // 1 エントリとしてエントリごとの stat に渡す。その stat はリンクをリンクとして記述し —
    // ツリー外へ逃げるディレクトリターゲットは記述不能として記述し、それが誠実な拒否である —
    // 消えたパスは他の変動と同様にスキップする。「ここで」スキップすることは決してない:
    // サブツリーを黙って省いたインベントリはベースラインではない。
    let before: Stats | undefined;
    try {
      before = lstatSync(abs);
    } catch {
      before = undefined;
    }
    if (before === undefined || !before.isDirectory()) {
      out.push(dir);
      continue;
    }
    // The walk's entrance, asked on the RESOLVED path, before anything is
    // read: a forged `..` name, or a clean one reached through a parent
    // swapped for a link, would have `readdirSync` read the host directory
    // behind it. Only the root is asked: children come from `readdirSync`
    // names under it and are re-`lstat`ed above, and a swap that lands under
    // the root after it was read is caught before anything is RECORDED, by
    // `untrackedInventory`'s parent checks — though not before it is read.
    // 走査の入口で、何かを読む前に「解決後の」パスに尋ねる: 偽造された `..` 名や、リンクに
    // すり替えられた親を経由して到達したきれいな名前は、`readdirSync` にその背後のホスト
    // ディレクトリを読ませてしまう。尋ねるのはルートだけ: 子は `readdirSync` が返すその
    // 配下の名前から来て上で再度 `lstat` され、読んだ後にルート配下ですり替えが起きた
    // 場合は、何かが「記録」される前に `untrackedInventory` の親チェックが捕まえる —
    // ただし読まれる前ではない。
    if (dir === rel && !insideTree(abs)) {
      throw new Error(
        `the listing reaches a directory (${rel.toString('utf8')}) that resolves outside the tree`,
      );
    }
    let entries: Array<Dirent<Buffer>>;
    try {
      entries = readdirSync(abs, { withFileTypes: true, encoding: 'buffer' });
      // ...and asked again after the read, for a swap DURING it: the same
      // real directory both times, or the listing is refused (R4-1). A double
      // swap back to the very same inode is the residual.
      // …そして読んだ後にもう一度尋ねる。読み取り「中」のすり替えに備えて: 前後で同じ
      // 本物のディレクトリでなければ一覧を拒否する（R4-1）。まったく同じ inode に戻す
      // 二重のすり替えは残存リスクである。
      const after = lstatSync(abs);
      if (
        !after.isDirectory() ||
        after.ino !== before.ino ||
        after.dev !== before.dev
      ) {
        throw new Error('it was replaced while it was being read');
      }
    } catch (err) {
      // Unreadable is the same class as `ls-files`' own readdir warning: an
      // inventory that omits a subtree is not a baseline.
      // 読めないことは `ls-files` 自身の readdir 警告と同じ種類である: サブツリーを省いた
      // インベントリはベースラインではない。
      throw new Error(
        `could not enumerate the nested repository at ${dir.toString('utf8')}: ` +
          `${(err as Error).message}`,
      );
    }
    for (const entry of entries) {
      const name = entry.name as unknown as Buffer;
      // Never descend into the nested repository's own `.git`. It is git's
      // bookkeeping, not build output: every loose object and pack in it
      // would be recorded and re-stat'ed on every ask, and any ordinary git
      // command inside that repository — which nothing here runs, but a
      // developer might — rewrites it. Recording it would make an honest
      // repository's own housekeeping read as tampering.
      // 入れ子リポジトリ自身の `.git` には決して降りない。それはビルド出力ではなく git の
      // 管理情報である: その中のすべての loose object と pack が記録され、問い合わせの
      // たびに再 stat され、そのリポジトリ内での普通の git コマンド — ここでは何も実行
      // しないが、開発者は実行しうる — がそれを書き換える。記録すると、誠実なリポジトリ
      // 自身のハウスキーピングが改ざんとして読まれてしまう。
      if (entry.isDirectory() && name.equals(Buffer.from('.git'))) continue;
      const child = Buffer.concat([dir, Buffer.from([SEP_BYTE]), name]);
      if (++seen > MAX_COLLAPSED_ENTRIES) {
        throw new Error(
          `the nested repository at ${rel.toString('utf8')} holds more than ` +
            `${MAX_COLLAPSED_ENTRIES} entries, so its inventory cannot be measured`,
        );
      }
      if (entry.isDirectory()) stack.push(child);
      else out.push(child);
    }
  }
}

/** `<tree>/<rel>` with the relative part kept byte-exact. （`<tree>/<rel>`。相対部分はバイト単位で正確に保つ。） */
function joinBytes(tree: string, rel: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${tree}${sep}`), rel]);
}

/**
 * A byte path as an object key, losslessly.
 *
 * `latin1` maps each byte to exactly one code point in U+0000-U+00FF, so a
 * filename holding any byte sequence round-trips through the JSON record
 * unchanged — which `utf8` does not (see `gitOutZ`). ASCII paths, which is
 * all of them in practice, are unchanged by it and stay readable in the
 * file.
 *
 * 日本語
 * バイトパスを、情報を失わずにオブジェクトのキーにする。
 *
 * `latin1` は各バイトを U+0000〜U+00FF のちょうど 1 コードポイントに対応させるので、
 * どんなバイト列を含むファイル名も JSON の記録を往復して変わらない — `utf8` ではそうは
 * ならない（`gitOutZ` 参照）。実際にはほぼすべてである ASCII のパスはこれで変わらず、
 * ファイル上でも読みやすいまま。
 */
function inventoryKey(rel: Buffer): string {
  return rel.toString('latin1');
}

/**
 * The untracked inventory a build leaves, per file with the stat pair the
 * reuse fence compares — membership alone is blind to an in-place rewrite
 * of a recorded path (`dist/cli.js` keeps its name while its bytes become
 * the reviewed code's), and `BuiltTreeStat` says why the pair is size and
 * ctime.
 *
 * Nothing is excluded. The in-tree marker files this command used to write
 * are gone — see the module's own reasoning at the trust store: every write
 * into the mounted tree is a write through whatever the reviewed code left
 * at that path (a symlink at the marker name turned the "note for a human"
 * into an arbitrary host-file truncate; a FIFO turned it into a hang no
 * `catch` can reach), and a note nothing reads is not worth either. So a
 * file that happens to carry a marker's NAME is inventory like any other:
 * recorded when the build leaves it, and an unrecorded extra when the
 * reviewed code plants it.
 *
 * 日本語
 * ビルドが残す未追跡インベントリ。ファイルごとに、再利用フェンスが比較する stat の組を
 * 持つ — 所属（集合に含まれるか）だけでは、記録済みパスのその場での書き換えが見えない
 * （`dist/cli.js` は名前を保ったまま中身がレビュー対象のコードに変わりうる）。組がサイズと
 * ctime である理由は `BuiltTreeStat` 参照。
 *
 * 何も除外しない。このコマンドがかつて書いていたツリー内のマーカーファイルは廃止された —
 * 信頼ストアにあるモジュール自身の理由づけ参照: マウントされたツリーへの書き込みはすべて、
 * レビュー対象コードがそのパスに残したもの経由の書き込みになる（マーカー名の
 * シンボリックリンクは「人間向けのメモ」を任意のホストファイルの切り詰めに変え、FIFO は
 * どの `catch` も届かないハングに変えた）。そして誰も読まないメモにはどちらの価値も無い。
 * だからたまたまマーカーの「名前」を持つファイルも他と同じインベントリである: ビルドが
 * 残せば記録され、レビュー対象コードが仕込めば未記録の余分となる。
 * 【補足】戻り値は「ツリー相対パス（latin1 文字列）→ BuiltTreeStat」のマップで、
 * lib/base-tree-trust.ts の recordBuiltTree() でビルド完了時に記録され、再利用時に
 * inventoryMatches() で現在のツリーと比較される。
 */
function untrackedInventory(tree: string): Record<string, BuiltTreeStat> {
  // No prototype: a path literally named `__proto__` is a legal filename,
  // and the plain-object setter would swallow it — recorded nowhere, so a
  // plant at that path would be invisible to the fence.
  // プロトタイプ無し: 文字どおり `__proto__` という名前のパスは正当なファイル名で、通常の
  // オブジェクトのセッターはそれを飲み込んでしまう — どこにも記録されず、そのパスへの
  // 仕込みはフェンスから見えなくなる。
  // 【補足】Object.create(null) はプロトタイプチェーンを持たない「素の辞書」を作る
  // （Java の HashMap に近い用途。{} だと Object.prototype のキーと衝突しうる）。
  const inventory: Record<string, BuiltTreeStat> = Object.create(null);
  // BOTH spellings of the tree root. A link that resolves back INSIDE the
  // tree is enumerated on its own account by the walk, so it needs no target
  // stat; judging that against the canonical root alone misread every such
  // link on a host where an ancestor is itself a link (`/tmp` on macOS is
  // the everyday case), and recorded a second, redundant stat pair whose
  // churn then declined honest rebuilds twice over.
  // ONE basis: the canonical tree root, because the thing compared against it
  // is canonical too (`escapesTree` realpaths the target). Comparing a
  // realpath against a lexical root is what misreads every in-tree link on a
  // host where an ancestor is itself a link — `/tmp` on macOS is the everyday
  // case. The lexical spelling is the fallback for a tree that cannot be
  // resolved at all, where the caller's own gates rule anyway.
  // In `latin1` byte space, like every path this function judges. The
  // entries are built from raw bytes (`joinBytes`) and carried as `latin1`
  // strings; comparing them against a root spelled in UTF-8 put every link
  // on a non-ASCII path on the wrong side of the containment test.
  //
  // 日本語
  // ツリールートの「両方の」綴り。ツリーの内側へ解決されるリンクは走査によってそれ自体
  // 列挙されるので、ターゲットの stat は不要である。それを正規化したルートだけで判定すると、
  // 祖先自体がリンクであるホスト（macOS の `/tmp` が日常的な例）ではそうしたリンクを
  // すべて誤読し、冗長な 2 つ目の stat の組を記録し、その変動が誠実な再ビルドを二重に
  // 辞退させていた。
  // 基準は 1 つ: 正規化したツリールート。比較対象も正規化されているからである
  // （`escapesTree` はターゲットを realpath する）。realpath を字面上のルートと比較する
  // ことこそ、祖先自体がリンクであるホストですべてのツリー内リンクを誤読する原因である —
  // macOS の `/tmp` が日常的な例。字面上の綴りは、ツリーをまったく解決できない場合の
  // フォールバックで、その場合はいずれにせよ呼び出し元自身のゲートが判定する。
  // この関数が判定するすべてのパスと同じく `latin1` のバイト空間で扱う。エントリは生の
  // バイト列（`joinBytes`）から作られて `latin1` 文字列として運ばれる。それを UTF-8 で
  // 綴ったルートと比較すると、非 ASCII パス上のすべてのリンクが包含判定の誤った側に
  // 置かれていた。
  // 【注意: 実装との差異】最初の段落は「両方の綴り」と述べるが、続く段落と実装は
  // 正規化したルート 1 つ（treeRoot）だけを基準にしている。最初の段落は旧実装の説明が
  // 残ったものと思われる【推測】。
  let treeRoot: string;
  try {
    treeRoot = realpathSync(Buffer.from(resolve(tree)), {
      encoding: 'buffer',
    }).toString('latin1');
  } catch {
    treeRoot = Buffer.from(resolve(tree)).toString('latin1');
  }
  const insideAnyRoot = (target: string): boolean => {
    const rel = relative(treeRoot, target);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  };
  /**
   * Does this link's target lie outside the tree?
   *
   * RESOLVED, not lexical. A lexical test reads
   * `node_modules/.bin/tool -> ../pkg/payload.js` as in-tree and records no
   * target pair for it — while `node_modules/pkg` is itself a link out, so
   * the file that actually runs is outside the tree and unwatched. The
   * realpath answers where the bytes are; the lexical spelling only answers
   * where the name points.
   *
   * A target that cannot be resolved counts as escaping: it is the one
   * answer that cannot be checked cheaply, and recording the sentinel for it
   * is what makes a later ask that CAN resolve it a change rather than a
   * silent match.
   *
   * 日本語
   * このリンクのターゲットはツリーの外にあるか？
   *
   * 字面ではなく「解決後」で判定する。字面のテストは
   * `node_modules/.bin/tool -> ../pkg/payload.js` をツリー内と読み、そのターゲットの
   * 組を記録しない — しかし `node_modules/pkg` 自体が外へのリンクなら、実際に実行される
   * ファイルはツリーの外にあって監視されない。realpath はバイト列がどこにあるかに答え、
   * 字面の綴りは名前がどこを指すかにしか答えない。
   *
   * 解決できないターゲットは逃げているとみなす: それは安価に確認できない唯一の答えで、
   * そのために番兵値を記録しておけば、後でそれを解決「できた」問い合わせが黙って一致する
   * のではなく変化として扱われる。
   */
  const escapesTree = (target: string): boolean => {
    try {
      // The RESOLVED path decides, with no lexical short-circuit ahead of
      // it: answering "inside" as soon as the spelling looks inside is the
      // whole bug — `../pkg-real` is lexically in-tree while `pkg-real` is
      // itself a link out, so the file that actually runs is outside and
      // went unwatched.
      // A BUFFER path, as the `statSync` below already does: the string
      // overload re-encodes a `latin1` path as UTF-8, so one byte >= 0x80
      // anywhere on it (a non-ASCII home directory is enough) resolved to
      // nothing, the catch answered "escaping" for EVERY link in the tree,
      // and an in-tree workspace link to an in-tree directory was then
      // refused as undescribable — the lane dead for that whole repository.
      // 解決後のパスが決め、その前に字面での短絡判定は置かない: 綴りが内側に見えた時点で
      // 「内側」と答えることこそがバグの全体である — `../pkg-real` は字面上ツリー内だが、
      // `pkg-real` 自体が外へのリンクなら、実際に実行されるファイルは外にあり監視されて
      // いなかった。
      // 下の `statSync` と同様に Buffer のパスを使う: 文字列版のオーバーロードは `latin1`
      // のパスを UTF-8 として再エンコードするので、パス上のどこかに 0x80 以上のバイトが
      // 1 つでもあると（非 ASCII のホームディレクトリで十分）何にも解決されず、catch が
      // ツリー内の「すべての」リンクについて「逃げている」と答え、ツリー内ディレクトリへの
      // ワークスペースリンクが記述不能として拒否されていた — そのリポジトリ全体でレーンが
      // 死んでいた。
      return !insideAnyRoot(
        realpathSync(Buffer.from(target, 'latin1'), {
          encoding: 'buffer',
        }).toString('latin1'),
      );
    } catch {
      // Unresolvable counts as escaping: it is the one answer that cannot be
      // checked cheaply, and recording the sentinel for it is what makes a
      // later ask that CAN resolve it a change rather than a silent match.
      // 解決不能は逃げているとみなす: 安価に確認できない唯一の答えであり、そのために
      // 番兵値を記録しておけば、後で解決できた問い合わせが黙って一致せず変化として扱われる。
      return true;
    }
  };
  const parents = parentInsideTree(tree);
  for (const rel of untrackedPaths(tree)) {
    if (!parents.inside(rel)) {
      throw new Error(
        `the listing reaches a path (${rel.toString('utf8')}) through a parent that resolves outside the tree`,
      );
    }
    const abs = joinBytes(tree, rel);
    let st;
    try {
      st = lstatSync(abs);
    } catch (err) {
      // Gone between the listing and the stat. That is ordinary churn on a
      // tree a sibling shard may be running an A/B in, and it must NOT be
      // fatal: a throw here lands no record at all at build time, and every
      // later shard then declines for the rest of the round — the A/B lane
      // killed by one file that moved. Skipping is fail-closed on its own
      // terms: the path is simply not in this inventory, so a later ask that
      // finds it there sees an unrecorded extra and declines.
      //
      // Only ENOENT. Any other errno is a tree this walk cannot describe,
      // and an inventory that silently omits a subtree is not a baseline.
      //
      // 日本語
      // 一覧取得と stat の間に消えた。これは兄弟 shard が A/B を実行しているかもしれない
      // ツリーでのありふれた変動で、致命的にしては「ならない」: ここで throw するとビルド
      // 時に記録がまったく書かれず、以後の shard はそのラウンドの残り全体で辞退する —
      // 動いたファイル 1 つで A/B レーンが殺される。スキップはそれ自体でフェイルクローズで
      // ある: そのパスはこのインベントリに載らないだけなので、後の問い合わせでそこに
      // 見つかれば未記録の余分として辞退する。
      //
      // ENOENT のみ。それ以外の errno はこの走査が記述できないツリーであり、サブツリーを
      // 黙って省いたインベントリはベースラインではない。
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    const entry: BuiltTreeStat = { size: st.size, ctimeMs: st.ctimeMs };
    if (st.isSymbolicLink()) {
      // `lstat` describes the LINK, which is the right choice for spotting a
      // planted link but the wrong one for describing what the A/B's base
      // side actually executes: rewriting the TARGET moves neither the
      // link's size nor its ctime. So the target is recorded too.
      //
      // The target's own name is recorded for every link (a relinked
      // `node_modules/.bin/x` is a rewrite the stat pair cannot see), and
      // the target's stat only when the target ESCAPES the tree — a target
      // inside the tree is enumerated on its own account by the walk above,
      // so stat-ing it here would record the same file twice and make an
      // honest rebuild's ctime churn read as two mismatches instead of one.
      //
      // 日本語
      // `lstat` は「リンク」を記述する。仕込まれたリンクを見つけるには正しい選択だが、
      // A/B のベース側が実際に実行するものを記述するには誤った選択である: ターゲットを
      // 書き換えても、リンクのサイズも ctime も動かない。だからターゲットも記録する。
      //
      // ターゲットの名前はすべてのリンクについて記録し（張り替えられた
      // `node_modules/.bin/x` は stat の組では見えない書き換えである）、ターゲットの stat
      // はターゲットがツリーの外へ「逃げる」場合だけ記録する — ツリー内のターゲットは上の
      // 走査でそれ自体列挙されるので、ここで stat すると同じファイルを 2 回記録し、誠実な
      // 再ビルドの ctime 変動が 1 つではなく 2 つの不一致として読まれてしまう。
      entry.link = readlinkSync(abs, 'buffer').toString('latin1');
      const resolved = resolve(dirname(abs.toString('latin1')), entry.link);
      if (escapesTree(resolved)) {
        try {
          // A BUFFER path, latin1-encoded back to the bytes it came from.
          // Handing `statSync` the string re-encodes it as UTF-8, so any
          // byte >= 0x80 anywhere on the path — a non-ASCII home directory
          // is enough — addressed a path that does not exist, the catch
          // recorded the dangling sentinel for a LIVE target, and a later
          // rewrite recomputed the same sentinel and matched.
          // Buffer のパスを使い、元のバイト列へ latin1 でエンコードし直す。`statSync` に
          // 文字列を渡すと UTF-8 として再エンコードされるので、パス上のどこかに 0x80 以上の
          // バイトがあると — 非 ASCII のホームディレクトリで十分 — 存在しないパスを指し、
          // catch が「生きている」ターゲットに宙吊り（dangling）の番兵値を記録し、後の
          // 書き換えも同じ番兵値を再計算して一致してしまっていた。
          const target = statSync(Buffer.from(resolved, 'latin1'));
          entry.targetSize = target.size;
          entry.targetCtimeMs = target.ctimeMs;
          if (target.isDirectory()) {
            // A directory's own size and ctime do not move when a child is
            // rewritten in place, so the pair says nothing about what runs.
            // Rather than pretend, record that the target is a directory —
            // an escaping link to one is not something this pipeline's build
            // produces, and a tree that holds one is not a tree this fence
            // can describe. `-2` is distinct from the dangling `-1`, so the
            // two never silently compare equal.
            // ディレクトリ自身のサイズと ctime は、子がその場で書き換えられても動かない
            // ので、その組は何が実行されるかについて何も語らない。取り繕う代わりに、
            // ターゲットがディレクトリであることを記録する — ツリー外のディレクトリへの
            // リンクはこのパイプラインのビルドが生むものではなく、それを含むツリーは
            // このフェンスが記述できるツリーではない。`-2` は宙吊りの `-1` と区別され、
            // 両者が黙って等しいと比較されることはない。
            entry.targetSize = -2;
            entry.targetCtimeMs = -2;
            entry.targetUndescribable = true;
          }
        } catch {
          // A dangling escape: recorded as such, so a later ask that finds
          // it resolvable is a change rather than a silent match.
          // 宙吊りの逃げるリンク: そのように記録するので、後でそれが解決可能になった
          // 問い合わせは黙って一致するのではなく変化として扱われる。
          entry.targetSize = -1;
          entry.targetCtimeMs = -1;
        }
      }
    }
    inventory[inventoryKey(rel)] = entry;
  }
  const escaped = parents.escapedSince();
  if (escaped !== null) {
    throw new Error(
      `a directory the listing was read through (${Buffer.from(escaped, 'latin1').toString('utf8')}) was swapped for a link out of the tree while it was being read`,
    );
  }
  return inventory;
}

/**
 * Whether everything this run RECORDED is still there, unchanged.
 *
 * The comparison iterates `recorded`, and both directions it does not take
 * are deliberate.
 *
 * It used to iterate `current` instead, which caught a rewrite and an
 * addition and missed a DELETION — so removing `dist/cli.js`, the file this
 * module's own docs name as "exactly what a host-side A/B executes", passed
 * the fence and left the base side running against a tree missing its built
 * executable, reading as "fails on base too". That half is closed: every
 * recorded path must still be present with the same stat pair.
 *
 * Then it iterated BOTH, and the addition arm turned out to fire on the
 * pipeline's own sanctioned use. `test-delta` runs the base side with its cwd
 * INSIDE this tree, so the A/B's own cache and coverage output lands here as
 * untracked files; the listing is deliberately unfiltered, so it sees them,
 * and every later shard of the round then declined — measured, three
 * consecutive asks after a single honest A/B, where the pre-fence merge base
 * reused. An `available: false` base tree makes the agent fall back to the
 * path rule, so that decline waves through a real regression in an untouched
 * file. No adversary is involved: it is what an honest round does to itself.
 *
 * So an ADDITION is tolerated HERE, and `executableAddition` takes back the
 * shapes of addition that confer execution — a link, an execute bit, a
 * command on npm's PATH or a package on Node's resolution walk, a package
 * manager's config. What stays tolerated is a plain data file at a new path,
 * and that is a real loss, named rather than papered over: a file some tool
 * LOADS as code, by path or by name, is seen by neither compare — a chunk
 * under `node_modules/.vite/deps`, a `foo.js` beside the `foo/index.js` a
 * CommonJS build left, a test runner's config that outranks the one the
 * build left (`vitest.config.mjs` beside `vite.config.ts`, a
 * `jest.config.js`).
 *
 * It is the lesser loss, for two reasons. The lane dying on every honest
 * round is a total loss of the feature, and an `available: false` base tree
 * makes the agent fall back to the path rule, which waves through exactly
 * the regressions the A/B exists to catch. There is no discriminator: the
 * A/B's base side runs the reviewed repository's own test code IN this tree,
 * so "the run wrote it" and "the reviewed code wrote it" are the same event
 * — re-recording the extras would promote a plant into "what this run
 * built", which is a false statement written into the record itself, and
 * gating on the build lock only discriminates during the build, which is not
 * when the A/B writes. (A third reason used to stand here — that a
 * `node_modules/.bin` one level up outranked anything inside the tree anyway
 * — and it stopped being true when `unfencedResolutionAncestor` began
 * refusing on exactly that ancestor.)
 *
 * So the claim this function makes is stated exactly, and it is the claim
 * the fence can actually keep: what this run BUILT is still here and still
 * what it was. It does not claim the tree holds nothing else. The durable
 * fix for that half is not here — it is for the A/B's base side to run in a
 * throwaway copy of the certified tree rather than in the tree itself, which
 * is `test-delta`'s to make and is filed as follow-up.
 *
 * 日本語
 * この実行が「記録した」ものがすべて、変わらずに残っているか。
 *
 * 比較は `recorded` を反復し、反復しない 2 方向はどちらも意図的である。
 *
 * かつては代わりに `current` を反復しており、書き換えと追加は捕まえたが「削除」を見逃した —
 * そのため `dist/cli.js`（このモジュール自身のドキュメントが「まさにホスト側の A/B が
 * 実行するもの」と呼ぶファイル）を削除してもフェンスを通過し、ベース側はビルド済み実行
 * ファイルの欠けたツリーに対して実行され、「ベースでも失敗する」と読まれていた。その半分は
 * 塞がれた: 記録済みのすべてのパスが同じ stat の組で存在し続けなければならない。
 *
 * 次に「両方」を反復したところ、追加の分岐がパイプライン自身の正規の使い方で発火すると
 * 分かった。`test-delta` はベース側を cwd をこのツリーの「中」にして実行するので、A/B
 * 自身のキャッシュとカバレッジ出力が未追跡ファイルとしてここに置かれる。一覧は意図的に
 * フィルタしていないのでそれらが見え、そのラウンドの以後の shard はすべて辞退した — 1 回の
 * 誠実な A/B の後に 3 回連続の問い合わせで測定。フェンス導入前のマージベースなら再利用して
 * いた場面である。`available: false` のベースツリーはエージェントをパスルールへ
 * フォールバックさせるので、その辞退は触れられていないファイルの本物の回帰を見逃して
 * しまう。攻撃者は関与していない: 誠実なラウンドが自分自身にしていることである。
 *
 * そこで「追加」は「ここでは」許容し、`executableAddition` が実行権を与える形の追加 —
 * リンク、実行ビット、npm の PATH 上のコマンドや Node の解決走査上のパッケージ、
 * パッケージマネージャーの設定 — を取り戻す。許容し続けるのは新しいパスにある素の
 * データファイルで、それは本当の損失であり、取り繕わずに名指ししておく: 何らかのツールが
 * パスや名前でコードとして「読み込む」ファイルは、どちらの比較にも見えない —
 * `node_modules/.vite/deps` 配下のチャンク、CommonJS ビルドが残した `foo/index.js` の隣の
 * `foo.js`、ビルドが残したものより優先されるテストランナーの設定（`vite.config.ts` の隣の
 * `vitest.config.mjs`、`jest.config.js`）。
 *
 * それでもこちらがより小さな損失である理由は 2 つ。誠実なラウンドのたびにレーンが死ぬのは
 * 機能の全損であり、`available: false` のベースツリーはエージェントをパスルールへ
 * フォールバックさせ、A/B が捕まえるために存在する回帰をまさに見逃す。そして識別手段が
 * 無い: A/B のベース側はこのツリーの「中で」レビュー対象リポジトリ自身のテストコードを
 * 実行するので、「実行が書いた」と「レビュー対象コードが書いた」は同じ出来事である —
 * 余分を再記録すると仕込みを「この実行がビルドしたもの」に格上げすることになり、記録
 * そのものに虚偽を書き込むことになる。ビルドロックでゲートしても識別できるのはビルド中
 * だけで、A/B が書くのはそのときではない。（かつてはここに 3 つ目の理由 — 1 つ上の階層の
 * `node_modules/.bin` がどのみちツリー内のものより優先される — があったが、
 * `unfencedResolutionAncestor` がまさにその祖先を拒否し始めた時点で成り立たなくなった。）
 *
 * だからこの関数が行う主張は正確に述べておく。それはフェンスが実際に守れる主張である:
 * この実行が「ビルドした」ものは今もここにあり、今も当時のままである。ツリーが他に何も
 * 持っていないとは主張しない。その半分の恒久的な修正はここには無い — A/B のベース側を
 * ツリーそのものではなく認定済みツリーの使い捨てコピーで実行することで、それは
 * `test-delta` が行うべきもので、フォローアップとして登録されている。
 */
function inventoryMatches(
  current: Record<string, BuiltTreeStat>,
  recorded: Record<string, BuiltTreeStat>,
): boolean {
  const same = (a: BuiltTreeStat, b: BuiltTreeStat): boolean =>
    a.size === b.size &&
    a.ctimeMs === b.ctimeMs &&
    a.link === b.link &&
    a.targetSize === b.targetSize &&
    a.targetCtimeMs === b.targetCtimeMs &&
    a.targetUndescribable === b.targetUndescribable;
  for (const p of Object.keys(recorded)) {
    // `Object.prototype.hasOwnProperty.call`, not `current[p]`: a path named
    // `constructor` would otherwise resolve to an inherited value. (`current`
    // is null-prototype, `recorded` is parsed from JSON and is not.)
    // `current[p]` ではなく `Object.prototype.hasOwnProperty.call` を使う: そうしないと
    // `constructor` という名前のパスが継承された値に解決されてしまう。（`current` は
    // プロトタイプ無しだが、`recorded` は JSON からパースしたものでそうではない。）
    if (!Object.prototype.hasOwnProperty.call(current, p)) return false;
    if (!same(current[p], recorded[p])) return false;
  }
  return true;
}

/**
 * A path whose recorded entry says the fence cannot describe what it points
 * at — an escaping symlink to a DIRECTORY — or null.
 *
 * The flag is set at record time; this is where it bites. A tree holding one
 * cannot be certified, because a rewrite of any file under that directory is
 * invisible to the stat pair while being exactly what the A/B's base side
 * would execute through the link. Refusing rather than declining silently:
 * the note names the path, so an operator can see what to remove.
 *
 * 日本語
 * 記録済みエントリが「フェンスは指す先を記述できない」と言っているパス — ツリー外の
 * 「ディレクトリ」へのシンボリックリンク — 無ければ null。
 *
 * フラグは記録時に設定され、効いてくるのはここである。そうしたものを含むツリーは認定でき
 * ない。そのディレクトリ配下のどのファイルの書き換えも stat の組からは見えないのに、まさに
 * A/B のベース側がリンク経由で実行するものだからである。黙って辞退するのではなく拒否する:
 * note がパスを名指しするので、オペレーターは何を削除すればよいか分かる。
 */
function undescribableEntry(
  inventory: Record<string, BuiltTreeStat>,
): string | null {
  for (const [p, st] of Object.entries(inventory)) {
    if (st.targetUndescribable) return p;
  }
  return null;
}

/**
 * A directory ABOVE the base tree, inside the mounted review temp dir, that
 * holds module-resolution state — or null.
 *
 * The fence bounds itself to the tree, and the tree's own parent is the
 * directory the sandbox hands the reviewed code read-write. Both of the
 * things the A/B's base side runs walk UP through it: npm prepends every
 * ancestor `node_modules/.bin` ahead of the inherited PATH, and Node resolves
 * a bare specifier by walking ancestors' `node_modules`. So
 * `<repo>/.qwen/tmp/node_modules/.bin/node` — written during the
 * containerized phase, never touching the base tree at all — wins over
 * `/usr/bin/node` for every command the shard runs in the certified tree, on
 * the HOST, outside the container. Measured on npm 10 / node 22: an ancestor
 * `node_modules/.bin` entry ran, and a bare `require` resolved from an
 * ancestor `node_modules`.
 *
 * The walk stops at the review temp root: above it is the user's own layout,
 * where a `node_modules` is ordinary and not something the reviewed code put
 * there.
 *
 * Refusing rather than declining, and refusing rather than sweeping: the
 * directory is not this command's to delete, and certifying a tree whose
 * execution environment is the reviewed code's is the one thing this fence
 * exists to prevent.
 *
 * 日本語
 * ベースツリーより「上」、マウントされたレビュー用一時ディレクトリの中にあって、
 * モジュール解決の状態を持つディレクトリ — 無ければ null。
 *
 * フェンスの範囲はツリーに限られ、ツリー自身の親は、サンドボックスがレビュー対象コードに
 * 読み書き可能で渡すディレクトリである。A/B のベース側が実行するものは両方とも、そこを
 * 「上へ」辿る: npm は祖先のすべての `node_modules/.bin` を継承した PATH の前に追加し、
 * Node は祖先の `node_modules` を辿って素の指定子を解決する。だから
 * `<repo>/.qwen/tmp/node_modules/.bin/node` — コンテナ化されたフェーズ中に書かれ、
 * ベースツリーには一切触れない — は、shard が認定済みツリー内で実行するすべてのコマンドで、
 * コンテナの外、「ホスト上で」`/usr/bin/node` より優先される。npm 10 / node 22 で測定:
 * 祖先の `node_modules/.bin` のエントリが実行され、素の `require` が祖先の `node_modules`
 * から解決された。
 *
 * 走査はレビュー用一時ディレクトリのルートで止まる: その上はユーザー自身の配置であり、
 * `node_modules` があるのは普通のことで、レビュー対象コードが置いたものではない。
 *
 * 辞退ではなく拒否し、掃除ではなく拒否する: そのディレクトリはこのコマンドが削除すべき
 * ものではなく、実行環境がレビュー対象コードのものであるツリーを認定することこそ、この
 * フェンスが防ぐために存在する唯一のことである。
 * 【注意: 実装との差異】この JSDoc は内容から unfencedResolutionAncestor() の説明だが、
 * 直後にあるのは undescribableNote()（記述不能なリンクがある場合の辞退メッセージを作る
 * 関数）である。
 */
function undescribableNote(where: string): string {
  return (
    `the base tree holds a symlink whose target is a DIRECTORY outside the ` +
    `tree (${where}), and a directory's own size and ctime do not move when ` +
    'a file under it is rewritten — so what the base side would execute ' +
    'through that link cannot be watched. Declining to certify this tree; ' +
    'remove the link and re-run. An A/B is not available for this review ' +
    '(this is an infrastructure result, never a finding against the PR)'
  );
}

function unfencedNote(where: string): string {
  return (
    `an ancestor of the base tree inside the review temp dir holds module ` +
    `resolution state (${where}), and both npm's PATH and Node's resolver ` +
    'walk up through it — so a command run in the base tree would resolve ' +
    'from a directory the reviewed code holds read-write, on the host. ' +
    'Declining to certify this tree; remove that directory and re-run. An ' +
    'A/B is not available for this review (this is an infrastructure ' +
    'result, never a finding against the PR)'
  );
}

function unfencedResolutionAncestor(tree: string): string | null {
  // The mount root is derived from the TREE, lexically — not from
  // `process.cwd()`. `REVIEW_TMP_DIR` is a relative constant, so resolving it
  // against the process directory answers for whatever directory the command
  // happens to be run from, which is not the tree's repository in the nested
  // geometry and is not the fixture's in a test. The base tree always sits
  // at `<root>/.qwen/tmp/<name>-base`, so the marker on its own path is the
  // answer.
  //
  // The FIRST occurrence — the OUTERMOST review temp dir on this path, the
  // same re-root `trustRootFor` and `leaseDirectory` both apply. Bounding at
  // the innermost one was wrong for the very reason this function exists:
  // resolution walks EVERY ancestor, not the nearest one. In the nested
  // geometry a `node_modules` planted in the OUTER review's read-write temp
  // dir — which the outer reviewed code holds, as `trustRootFor`'s own
  // comment says — still wins for every command the inner shard runs, and
  // the walk stopped one directory short of ever looking at it.
  //
  // 日本語
  // マウントのルートは `process.cwd()` からではなく、ツリーから字面で導く。
  // `REVIEW_TMP_DIR` は相対パスの定数なので、プロセスのディレクトリに対して解決すると、
  // たまたまコマンドが実行されたディレクトリについての答えになり、入れ子の配置では
  // ツリーのリポジトリではなく、テストでは fixture のものでもない。ベースツリーは常に
  // `<root>/.qwen/tmp/<name>-base` にあるので、そのパス上のマーカーが答えになる。
  //
  // 「最初の」出現 — このパス上で「最も外側の」レビュー用一時ディレクトリ — を使う。
  // `trustRootFor` と `leaseDirectory` の両方が適用するのと同じ再ルート化である。最も内側で
  // 区切るのは、この関数が存在する理由そのもののせいで誤りだった: 解決は最も近い祖先では
  // なく「すべての」祖先を辿る。入れ子の配置では、外側のレビューの読み書き可能な一時
  // ディレクトリ — `trustRootFor` 自身のコメントが言うとおり外側のレビュー対象コードが
  // 保持する — に仕込まれた `node_modules` は、内側の shard が実行するすべてのコマンドで
  // 依然として優先されるのに、走査はそれを見る 1 ディレクトリ手前で止まっていた。
  const resolved = resolve(tree);
  const marker = `${sep}${REVIEW_TMP_DIR}${sep}`;
  const at = resolved.indexOf(marker);
  if (at < 0) return null;
  const mountRoot = resolved.slice(0, at + marker.length - 1);
  let dir = dirname(resolved);
  for (;;) {
    const rel = relative(mountRoot, dir);
    if (rel !== '' && (rel.startsWith('..') || isAbsolute(rel))) return null;
    // An ENCLOSING review worktree — any `review-pr-<n>` directory above the
    // tree inside the outermost mount — is skipped. The nearest one is the
    // checkout the inner review was launched from, and its `node_modules` is
    // there whenever that checkout was installed: refusing on it refused every
    // nested review of an installed Node checkout.
    //
    // That is a stated trade-off, not an oversight. The outer reviewed code
    // holds that directory read-write, so a plant there is possible — and the
    // temp dirs around it, which are still checked, are no harder for it to
    // write. What separates this directory is that it has an honest occupant.
    // A plant there reaches what the launch already exposed: the inner review
    // runs with that checkout as its repository and working directory. The
    // name is the grammar `reviewTargetOf` keys on.
    //
    // 日本語
    // ツリーを「囲む」レビュー worktree — 最も外側のマウント内でツリーより上にある任意の
    // `review-pr-<n>` ディレクトリ — はスキップする。最も近いものは内側のレビューが起動
    // されたチェックアウトであり、そのチェックアウトがインストール済みなら必ず
    // `node_modules` がある: それで拒否すると、インストール済みの Node チェックアウトの
    // 入れ子レビューをすべて拒否していた。
    //
    // これは見落としではなく、明示したトレードオフである。外側のレビュー対象コードは
    // そのディレクトリを読み書き可能で保持しているので、そこへの仕込みは可能だ — そして
    // 周囲の一時ディレクトリ（こちらは引き続き検査される）も、書き込みの難しさは変わらない。
    // このディレクトリが他と違うのは、誠実な住人がいることである。そこへの仕込みが届くのは
    // 起動時にすでに露出していたもの: 内側のレビューはそのチェックアウトをリポジトリかつ
    // 作業ディレクトリとして実行される。名前は `reviewTargetOf` が基準にする文法である。
    if (
      !/^review-pr-\d+$/.test(basename(dir)) &&
      existsSync(join(dir, 'node_modules'))
    ) {
      return join(dir, 'node_modules');
    }
    if (rel === '') return null;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/**
 * The file a build lock's holder writes its own staleness bound into.
 *
 * The bound is sized from a call's budget, and the ASKER's budget is not the
 * holder's: a shard started with a larger `--timeout` can still be building
 * past the bound a default-budget sibling computes, and that sibling swept its
 * live lock. So the holder records the bound it is entitled to — host-side,
 * where nothing else writes — and every reader honours the larger of the two.
 *
 * 日本語
 * ビルドロックの保持者が、自分自身の「古さ（staleness）の上限」を書き込むファイル。
 *
 * 上限は呼び出しの予算から決まり、「尋ねる側」の予算は保持者の予算ではない: より大きな
 * `--timeout` で開始した shard は、デフォルト予算の兄弟が計算する上限を過ぎてもまだ
 * ビルドしていることがあり、その兄弟は生きているロックを掃除してしまっていた。そこで
 * 保持者は自分に権利のある上限を記録し — ホスト側、他に誰も書かない場所に — すべての
 * 読み手は両者のうち大きい方を尊重する。
 * 【補足】ロックはディレクトリ（mkdir の原子性を利用）で、その中にこのファイルと
 * LOCK_HOLDER_FILE を置く。
 */
const LOCK_BOUND_FILE = 'stale-after-ms';

/** The file a build lock's holder writes its own random token into. （ビルドロックの保持者が自分のランダムなトークンを書き込むファイル。） */
const LOCK_HOLDER_FILE = 'holder';

/**
 * Release a build lock this call took — and only if it is still this call's.
 *
 * A lock can be removed from under a live holder (a sweep of a holder that
 * outran every bound) and then
 * re-taken by a sibling; the unconditional remove by path that ended every
 * build deleted THAT holder's live lock, and let a third builder in over a
 * tree two were already using. `holder` null means this call could not write
 * its token, and the removal is unconditional, as before tokens existed.
 *
 * 日本語
 * この呼び出しが取ったビルドロックを解放する — ただし、それがまだこの呼び出しのもので
 * ある場合に限る。
 *
 * ロックは生きている保持者の下から取り除かれうる（どの上限よりも長く走った保持者の
 * 掃除）し、その後兄弟に取り直されうる。すべてのビルドの最後に行っていたパス指定の無条件
 * 削除は、その「別の」保持者の生きたロックを消し、すでに 2 者が使っているツリーに 3 人目の
 * ビルダーを入れてしまっていた。`holder` が null なのは、この呼び出しがトークンを書け
 * なかったことを意味し、その場合はトークン導入以前と同様に無条件で削除する。
 */
function releaseBuildLock(lock: string, holder: string | null): void {
  if (holder !== null) {
    let standing: string;
    try {
      standing = readFileSync(join(lock, LOCK_HOLDER_FILE), 'utf8');
    } catch {
      return; // gone, or not a lock this call can prove it holds （消えているか、この呼び出しが保持を証明できないロック）
    }
    if (standing !== holder) return;
  }
  try {
    rmSync(lock, { recursive: true, force: true });
  } catch {
    // A corpse the next sweep collects.
    // 残骸は次の掃除が回収する。
  }
}

// 【補足】ロックを「古い（stale）」とみなす経過時間の上限を返す。尋ねる側の上限 own と、
// 保持者がロック内に書いた上限のうち大きい方を採用する。
function lockStaleBound(lock: string, own: number): number {
  // An asker's bound that is not a finite number vouches for no age at all —
  // under NaN every lock read as a corpse, a live builder's included — so it
  // licenses no sweep: never stale.
  // 有限の数値でない尋ねる側の上限は、どんな経過時間も保証しない — NaN の下では生きた
  // ビルダーのものを含むすべてのロックが残骸と読まれていた — ので、掃除を一切許可しない:
  // 決して古くならない（Infinity）。
  if (!Number.isFinite(own)) return Infinity;
  try {
    const held = Number(readFileSync(join(lock, LOCK_BOUND_FILE), 'utf8'));
    return Number.isFinite(held) && held > own ? held : own;
  } catch {
    // No holder's word — a lock from before the file existed, or one caught
    // between its `mkdir` and the write: the asker's own bound applies.
    // 保持者の申告が無い — このファイルの導入以前のロックか、`mkdir` と書き込みの間に
    // 捕まったロック: 尋ねる側自身の上限を適用する。
    return own;
  }
}

/**
 * Remove a build lock ONLY when one stands and is a corpse.
 *
 * Exported for its test, which is the only way to observe the distinction
 * that matters: the answers differ in whether a removal happened, and the
 * removal itself is a no-op on an absent path, so nothing downstream can tell
 * a speculative sweep from a skipped one.
 *
 * The `statSync` throw is the whole guard. Deciding on a "is a builder
 * holding it" predicate instead makes this a check-then-destroy on the hot
 * path, because that predicate answers `false` for "no lock" and for "a
 * corpse" alike: a sibling that takes the lock in the window between the
 * check and the remove has its LIVE lock deleted, after which both shards
 * enter the build and the opening sweep destroys the tree the other is
 * mid-`npm ci` in — verbatim the incident this lock exists for.
 *
 * 日本語
 * ビルドロックを、存在し「かつ」残骸である場合に限って削除する。
 *
 * テストのために export している。それが重要な区別を観測する唯一の方法だからである:
 * 答えの違いは削除が起きたかどうかにあり、削除自体は存在しないパスでは何もしないので、
 * 下流の何も、推測による掃除とスキップされた掃除を区別できない。
 *
 * `statSync` の例外がガードのすべてである。代わりに「ビルダーが保持しているか」という
 * 述語で判断すると、ホットパス上の「確認してから破棄（check-then-destroy）」になる。その
 * 述語は「ロックが無い」と「残骸」の両方に `false` を返すからだ: 確認と削除の間の窓で
 * ロックを取った兄弟は「生きた」ロックを消され、その後両 shard がビルドに入り、冒頭の
 * 掃除がもう一方が `npm ci` の最中のツリーを破壊する — このロックが存在する理由となった
 * 事故そのものである。
 * 【補足】戻り値: 'removed'（古いので削除した）/ 'fresh'（まだ新しいので残した）/
 * 'absent'（存在しない）/ 'unremovable'（削除に失敗した）。
 */
export function sweepStaleLock(
  lock: string,
  staleMs: number,
): 'removed' | 'fresh' | 'absent' | 'unremovable' {
  let age: number;
  try {
    age = Date.now() - statSync(lock).mtimeMs;
  } catch {
    return 'absent';
  }
  // By age, and only by age. A holder whose process is gone does NOT mean its
  // build stopped: the build's commands run in containers a dead client cannot
  // stop, which go on writing into the tree past its budget.
  // 経過時間で、経過時間だけで判断する。保持者のプロセスが消えていても、そのビルドが
  // 止まったことは意味しない: ビルドのコマンドは死んだクライアントでは止められない
  // コンテナ内で走っており、予算を過ぎてもツリーに書き込み続ける。
  if (age <= lockStaleBound(lock, staleMs)) return 'fresh';
  try {
    rmSync(lock, { recursive: true, force: true });
  } catch {
    // Reported, not swallowed. Answering `removed` sent the caller on to a
    // `mkdirSync` that meets the corpse and answers BUSY — telling the
    // operator a live builder holds a lock nothing holds, for the rest of the
    // review. That answer was never "honest": no builder exists.
    // 握りつぶさずに報告する。`removed` と答えると、呼び出し元は残骸にぶつかる
    // `mkdirSync` に進んで BUSY と答え — 誰も保持していないロックを生きたビルダーが
    // 保持していると、レビューの残りの間ずっとオペレーターに告げてしまっていた。その
    // 答えは決して「誠実」ではなかった: ビルダーは存在しないのだから。
    return 'unremovable';
  }
  return 'removed';
}

// 【補足】base-tree コマンドの本体。baseTreeCommand.handler のほか、
// host-execution.canary.test.ts などのテストから直接呼ばれる。大まかな手順:
//   1. 引数・プランの検証（mergeBaseSha の形式、baseFetchFailed）
//   2. ホスト側のリース／信頼記録（lib/base-tree-trust.ts）とプランの mergeBaseSha の照合
//   3. 既存ツリーの再利用判定（記録・HEAD・インベントリ・設定フィルタ等の多重チェック）
//   4. 再利用できなければロックを取り、worktree を作り直して runBuildTest(buildOnly) を実行
//   5. ビルド後のツリーを検査して記録（recordBuiltTree）し、BaseTreeReport を返す
// どの失敗でも「ツリーを壊さず辞退する（available: false）」方向に倒すのが設計方針。
export function runBaseTree(args: BaseTreeArgs): BaseTreeReport {
  const unavailable = (note: string): BaseTreeReport => ({
    available: false,
    build: null,
    note,
  });

  // yargs `type: 'number'` coerces `--timeout 30m` to NaN rather than
  // rejecting it, and this command derives the build lock's staleness bound
  // from it: under NaN every lock read as a corpse — a live builder's was
  // swept and a second builder entered — and under Infinity no corpse ever
  // was. Refused at the one boundary every call crosses, before anything
  // destructive, the way `build-test` refuses it.
  // yargs の `type: 'number'` は `--timeout 30m` を拒否せず NaN に変換し、このコマンドは
  // そこからビルドロックの古さの上限を導く: NaN の下ではすべてのロックが残骸と読まれ —
  // 生きたビルダーのロックが掃除されて 2 人目のビルダーが入り — Infinity の下ではどの残骸も
  // 残骸と読まれなかった。`build-test` と同様に、すべての呼び出しが通る唯一の境界で、
  // 破壊的なことを何かする前に拒否する。
  if (!Number.isFinite(args.timeout)) {
    return unavailable(
      `base-tree: --timeout must be a finite number of seconds (got ${String(args.timeout)}); nothing was built or swept`,
    );
  }

  let plan: { mergeBaseSha?: unknown; baseFetchFailed?: unknown };
  try {
    plan = JSON.parse(readFileSync(args.plan, 'utf8'));
  } catch (err) {
    return unavailable(
      `cannot read the plan ${args.plan}: ${(err as Error).message}`,
    );
  }

  const baseSha = plan.mergeBaseSha;
  if (
    typeof baseSha === 'string' &&
    baseSha &&
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseSha)
  ) {
    // Shape-checked before any git call and independently of the host-side
    // anchor below: the plan is inside the mount, and everything downstream
    // — `worktree add`, the `rev-parse HEAD` compare, the note text — takes
    // this string on trust. A full lowercase object name is the only thing
    // the capture ever writes here.
    //
    // BOTH lengths, which is the house pattern (`repo-context.ts`,
    // `scratch-tree.ts` and `pr-context.ts` all accept 40 or 64). A
    // repository created with `--object-format=sha256` resolves a 64-hex
    // merge base and `fetch-pr` writes it, so a 40-only gate here would make
    // this the one command that refuses an honest capture — accusing it of
    // tampering and killing the A/B lane for every round of every SHA-256
    // review.
    //
    // 日本語
    // どの git 呼び出しよりも前に、下のホスト側アンカーとは独立して形を検査する: プランは
    // マウントの中にあり、下流のすべて — `worktree add`、`rev-parse HEAD` との比較、note の
    // 文言 — はこの文字列を信用して受け取る。キャプチャがここに書くのは完全な小文字の
    // オブジェクト名だけである。
    //
    // 「両方の」長さを受け付けるのがこのコードベースの流儀（`repo-context.ts`、
    // `scratch-tree.ts`、`pr-context.ts` はいずれも 40 か 64 を受け付ける）。
    // `--object-format=sha256` で作られたリポジトリは 64 桁の 16 進のマージベースに解決され、
    // `fetch-pr` はそれを書くので、ここで 40 桁限定のゲートにすると、このコマンドだけが
    // 誠実なキャプチャを拒否し — 改ざんを疑い — すべての SHA-256 レビューのすべての
    // ラウンドで A/B レーンを殺すことになる。
    return unavailable(
      "the plan's mergeBaseSha is not a full object name (40 or 64 " +
        'lowercase hex), and ' +
        'the plan lives inside the review temp dir — declining to act on it; ' +
        'an A/B is not available for this review',
    );
  }
  if (typeof baseSha !== 'string' || !baseSha) {
    // A local review, a bare `plan-diff`, or a PR whose merge base could not be
    // resolved. There is no "before" to build, and saying so plainly beats
    // guessing at one — an A/B against the wrong base is worse than no A/B.
    // ローカルレビュー、素の `plan-diff`、またはマージベースを解決できなかった PR。
    // ビルドすべき「変更前」が無く、推測するより率直にそう言うほうがよい — 誤った
    // ベースとの A/B は A/B が無いより悪い。
    return unavailable(
      'the plan carries no mergeBaseSha, so there is no base commit to build ' +
        '(a local review, or a merge base that could not be resolved)',
    );
  }
  // `fetch-pr` sets this when it could not fetch the base branch, which leaves
  // `mergeBaseSha` possibly stale — pointing at whatever the local ref happened
  // to be. A comparison against a stale base attributes the base branch's own
  // movement to this PR, which is the same class of error two-dot diffs made.
  // `fetch-pr` はベースブランチを取得できなかったときにこれを設定する。その場合
  // `mergeBaseSha` は古い可能性がある — たまたまローカルの ref が指していたものを指す。
  // 古いベースとの比較は、ベースブランチ自身の動きをこの PR のせいにしてしまい、それは
  // two-dot diff が犯していたのと同じ種類の誤りである。
  if (plan.baseFetchFailed === true) {
    return unavailable(
      'the base branch could not be fetched, so mergeBaseSha may be stale; an ' +
        "A/B against it would attribute the base branch's own commits to this PR",
    );
  }

  const worktree = resolve(args.worktree);
  if (!existsSync(worktree)) {
    return unavailable(`the review worktree ${worktree} does not exist`);
  }

  const tree = baseWorktreePath(worktree);
  // Assigned beside the trust file once its path is known — see below.
  // 信頼ファイルのパスが分かった時点で、その隣に割り当てる — 下を参照。
  let lock = '';
  /**
   * How long a build lock may stand before it is a corpse rather than a
   * builder: 30 minutes, and never less than twice this call's whole-call
   * budget. Every install and build step is bounded by what remains of that
   * budget (`npm-toolchain` gives each one `min(per-command, remaining)`), so
   * a lock older than twice it has no live holder — while a fixed 30 minutes
   * let a larger `--timeout` age a slow honest build into a "corpse" a
   * sibling swept, putting two builders in the critical section. The holder
   * also writes its bound into the lock (`LOCK_BOUND_FILE`), because the
   * asker's budget is not the holder's.
   *
   * 日本語
   * ビルドロックが、ビルダーではなく残骸とみなされるまで存在してよい時間: 30 分で、かつ
   * この呼び出しの呼び出し全体予算の 2 倍を下回らない。インストールとビルドの各ステップは
   * その予算の残りで制限される（`npm-toolchain` は各ステップに
   * `min(コマンドごと, 残り)` を与える）ので、その 2 倍より古いロックには生きた保持者が
   * いない — 一方、固定の 30 分では、より大きな `--timeout` が遅い誠実なビルドを兄弟が
   * 掃除する「残骸」に老化させ、2 人のビルダーをクリティカルセクションに入れてしまって
   * いた。尋ねる側の予算は保持者の予算ではないので、保持者は自分の上限もロックに書く
   * （`LOCK_BOUND_FILE`）。
   */
  const LOCK_STALE_MS = Math.max(
    30 * 60 * 1000,
    2 * Math.max(args.timeout, DEFAULT_WHOLE_CALL_BUDGET_S) * 1000,
  );
  /**
   * Is a sibling building RIGHT NOW?
   *
   * `mkdirSync` without `recursive` is the atomic test-and-set below, and the
   * lock directory's mtime is set when it is created (and again milliseconds
   * later, when the holder writes its bound into it; nothing touches it after),
   * so this answers the question the reuse arm needs: "the tree exists with
   * no record — is that a torn write, or the ordinary state of a build in
   * flight?". `worktree add` creates the tree as its first act and the record
   * lands only after the whole install+build, so the in-flight window is
   * several minutes wide and is not an anomaly.
   *
   * 日本語
   * 兄弟が「今まさに」ビルドしているか？
   *
   * `recursive` 無しの `mkdirSync` が下でのアトミックな test-and-set であり、ロック
   * ディレクトリの mtime は作成時に設定される（そして数ミリ秒後、保持者が上限を書き込む
   * ときにもう一度。その後は何も触らない）。だからこれは再利用分岐が必要とする問いに
   * 答える: 「ツリーが記録無しで存在する — それは書き込み途中の破損か、それとも進行中の
   * ビルドの普通の状態か？」。`worktree add` は最初の動作としてツリーを作り、記録は
   * インストール＋ビルド全体の後にしか書かれないので、進行中の窓は数分の幅があり、
   * 異常ではない。
   */
  const buildLockHeld = (): boolean => {
    try {
      return (
        Date.now() - statSync(lock).mtimeMs <=
        lockStaleBound(lock, LOCK_STALE_MS)
      );
    } catch {
      return false;
    }
  };
  const BUSY_NOTE =
    'another probe is building the base tree right now — retry when it ' +
    'finishes (the fast path will then reuse it), or settle the claim by ' +
    'reading; do not sweep the tree out from under the builder (a builder ' +
    'killed mid-build leaves its lock until it ages out — its build may still ' +
    'be running in its container, which nothing that kills the client stops)';
  // Idempotent fast path — and the CONCURRENCY guard. Step 4 launches its
  // verifier shards together, the brief offers every one of them this command,
  // and they all resolve the same path; without this, shard B's opening sweep
  // destroys the tree shard A is mid-A/B in, and A's base side silently reads
  // as empty output — a fabricated difference with a deterministic source tag.
  // A tree that exists, holds the right commit, and carries a host-side
  // record this run wrote is returned as-is: same answer, no clobber, and the
  // duplicate install+build cost gone with it. (Not a lock: two shards racing
  // the FIRST build can still collide — the window is narrow and the failure
  // is a build error, not a wrong verdict. A record for the wrong SHA — a
  // rebase between runs — falls through to the rebuild below.)
  // The fence reads this run's trust record, kept OUTSIDE the mount beside
  // the worktree leases (see lib/base-tree-trust.ts). It used to read a
  // marker file inside the tree stamped with a per-run secret — but the
  // marker lived inside the directory the sandbox mounts read-write, and a
  // secret readable from the mount authenticates nothing: the reviewed code
  // could copy it into a forged failed-marker and settle the A/B lane into
  // "infrastructure" for the whole round, or stamp an ok marker over a tree
  // it shaped. So the record — which the mount cannot supply — is the whole
  // of the fence, and the in-tree markers are gone entirely rather than
  // demoted: keeping them meant this command still WROTE into the tree
  // (through whatever the reviewed code left at that path) and still READ
  // one (with a bare `readFileSync` a planted FIFO turned into a hang).
  // Without the record no tree is reused and no failure is settled, so its
  // absence fails the command, not the fence.
  //
  // 日本語
  // 冪等な高速経路 — かつ「並行性」のガード。Step 4 は検証役の shard をまとめて起動し、
  // 指示書はそのすべてにこのコマンドを提供し、すべてが同じパスに解決される。これが無いと、
  // shard B の冒頭の掃除が shard A が A/B の最中のツリーを破壊し、A のベース側は黙って
  // 空の出力として読まれる — 決定的な出典タグ付きの捏造された差になる。存在し、正しい
  // コミットを保持し、この実行が書いたホスト側の記録を持つツリーはそのまま返す: 同じ答え、
  // 上書き無し、重複したインストール＋ビルドのコストも無し。（ロックではない: 「最初の」
  // ビルドを競う 2 つの shard はまだ衝突しうる — 窓は狭く、失敗はビルドエラーであって誤った
  // 判定ではない。誤った SHA の記録 — 実行間のリベース — は下の再ビルドへフォールスルー
  // する。）
  // フェンスはこの実行の信頼記録を読む。それはマウントの「外」、worktree のリースの隣に
  // 保持される（lib/base-tree-trust.ts 参照）。以前は実行ごとの秘密値を刻んだツリー内の
  // マーカーファイルを読んでいた — しかしマーカーはサンドボックスが読み書き可能でマウント
  // するディレクトリの中にあり、マウントから読める秘密値は何も認証しない: レビュー対象
  // コードはそれを偽造した失敗マーカーにコピーして、ラウンド全体の A/B レーンを
  // 「インフラ問題」として決着させたり、自分が形作ったツリーに ok マーカーを刻んだりできた。
  // だから記録 — マウントが提供できないもの — がフェンスのすべてであり、ツリー内の
  // マーカーは格下げではなく完全に廃止された: 残すと、このコマンドがまだツリーに「書き」
  // （レビュー対象コードがそのパスに残したもの経由で）、まだ「読む」（仕込まれた FIFO が
  // ハングに変えた素の `readFileSync` で）ことになっていた。記録が無ければどのツリーも
  // 再利用されず、どの失敗も決着しないので、記録の欠如はフェンスではなくコマンドを
  // 失敗させる。
  let trustPath: string;
  let trust: TrustState;
  let identityMs: number;
  let anchoredBaseSha: string | undefined;
  let anchoredStale = false;
  try {
    // `runIdentity` first: it is the one that refuses a worktree with no
    // host-side lease naming it, and `baseTreeTrustPath` keys under the same
    // target — so a refusal here must happen before any path is derived.
    // `runIdentity` を先に: ホスト側のリースがそれを名指ししていない worktree を拒否する
    // のはこれで、`baseTreeTrustPath` も同じ対象をキーにする — なのでここでの拒否は、
    // どのパスを導くよりも前に起きなければならない。
    const identity = runIdentity(worktree);
    trustPath = baseTreeTrustPath(worktree, args.plan);
    // The build lock lives HOST-SIDE, beside the trust file. Beside the tree
    // it was a direct child of the directory the sandbox mounts read-write,
    // so its mtime — the whole of the staleness test — was the reviewed
    // code's to backdate, and the lock itself was its to delete; either way
    // two builders entered the critical section together. Nothing mounts
    // this directory. Releasing the lease keeps it — a finalizer can run
    // while a builder it started is still mid-install — and `cleanup`
    // releases it only once the tree it guards is gone; otherwise the lock
    // only ages out, because a builder killed with its client can still be
    // writing into the tree from its container.
    // ビルドロックはホスト側、信頼ファイルの隣に置く。ツリーの隣に置いていた頃は、
    // サンドボックスが読み書き可能でマウントするディレクトリの直接の子だったので、その
    // mtime — 古さ判定のすべて — はレビュー対象コードが過去に戻せ、ロック自体も削除
    // できた。どちらでも 2 人のビルダーが同時にクリティカルセクションに入った。この
    // ディレクトリは何もマウントしない。リースを解放してもロックは残す — finalizer は、
    // 自分が開始したビルダーがまだインストール中に走りうる — そして `cleanup` がそれを
    // 解放するのは、守っているツリーが消えた後だけ。そうでなければロックは老化で失効する
    // だけである。クライアントごと kill されたビルダーも、コンテナからツリーに書き込み
    // 続けている可能性があるからだ。
    lock = baseTreeLockPath(worktree);
    identityMs = identity.identity;
    anchoredBaseSha = identity.mergeBaseSha;
    anchoredStale = identity.mergeBaseStale;
  } catch (err) {
    return unavailable(
      `could not establish the run's trust artifact: ${(err as Error).message}`,
    );
  }
  // The plan is inside the mount; the lease is not. The merge base the
  // CAPTURE resolved is what this run is entitled to build against, and the
  // plan agreeing with it is a precondition — not a source.
  //
  // The pin alone could not carry this. It authenticates the plan against
  // the FIRST ask's reading of the plan, and the containerized build/test
  // phase runs before any `base-tree` ask exists — so the reviewed code
  // holds the plan read-write before that first reading. Rewriting
  // `mergeBaseSha` to the PR head (a real commit, so `worktree add`
  // succeeds) made the run build, certify and pin a "base" the PR chose,
  // after which both A/B arms emit identical output.
  //
  // This rules BEFORE `establishTrust`, and the order is load-bearing: pinned
  // first, a tampered first ask made the tampered sha the run's authoritative
  // pin, and every later HONEST capture in the session was then declined as
  // "the plan moved" — the attack's cost landing on the operator after the
  // attack ended, with no recovery short of a real rebase.
  //
  // And a MISSING anchor refuses rather than passing. Skipping the check when
  // the lease carries no merge base left the mount-writable plan as the sole
  // authority again on exactly the rounds where the capture could not record
  // one — the whole of the original hole, on a branch that merely looked like
  // an edge case.
  //
  // 日本語
  // プランはマウントの中にあり、リースは外にある。この実行がビルドの基準にしてよいのは
  // キャプチャが解決したマージベースであり、プランがそれと一致することは前提条件であって
  // 情報源ではない。
  //
  // ピン留め（pin）だけではこれを担えなかった。ピンはプランを「最初の」問い合わせが読んだ
  // プランに対して認証するが、コンテナ化された build/test フェーズはどの `base-tree`
  // 問い合わせよりも前に走る — なのでレビュー対象コードは最初の読み取りより前にプランを
  // 読み書き可能で保持している。`mergeBaseSha` を PR の head（実在するコミットなので
  // `worktree add` は成功する）に書き換えると、実行は PR が選んだ「ベース」をビルドし、
  // 認定し、ピン留めし、その後 A/B の両側が同一の出力を出していた。
  //
  // これは `establishTrust` より「前に」判定し、その順序が要である: 先にピン留めすると、
  // 改ざんされた最初の問い合わせが改ざんされた sha をこの実行の権威あるピンにし、その後
  // セッション内のすべての「誠実な」キャプチャが「プランが動いた」として辞退されていた —
  // 攻撃の代償が攻撃終了後にオペレーターに降りかかり、本当のリベース以外に回復手段が無い。
  //
  // そしてアンカーが「無い」場合は通すのではなく拒否する。リースがマージベースを持たない
  // ときにチェックを飛ばすと、キャプチャがそれを記録できなかったまさにそのラウンドで、
  // マウントから書き込めるプランが再び唯一の権威になっていた — 元の穴そのものが、単なる
  // 端のケースに見える分岐にあった。
  if (anchoredBaseSha === undefined) {
    return unavailable(
      "this review's capture recorded no merge base host-side, so the only " +
        'source for one is the plan inside the review temp dir — declining ' +
        'to build or reuse at a sha nothing outside the mount vouches for; ' +
        'an A/B is not available for this review (re-run `fetch-pr` to ' +
        'record it)',
    );
  }
  if (anchoredBaseSha !== baseSha) {
    return unavailable(
      `the plan names merge base ${baseSha.slice(0, 9)} but this review's ` +
        `capture recorded ${anchoredBaseSha.slice(0, 9)} host-side, and the ` +
        'plan lives inside the review temp dir — declining to build or ' +
        'reuse at a sha the capture never resolved; an A/B is not available ' +
        'for this review',
    );
  }
  if (anchoredStale) {
    // The capture's OWN ruling, host-side: the base branch could not be
    // fetched, so this sha was resolved from a local ref that may be stale.
    // The plan carries the same flag, but the plan is inside the mount and
    // the reviewed code can flip it to "fresh" before the first ask; this
    // copy it cannot reach.
    // キャプチャ「自身の」ホスト側の判定: ベースブランチを取得できなかったので、この sha は
    // 古いかもしれないローカルの ref から解決された。プランも同じフラグを持つが、プランは
    // マウントの中にあり、レビュー対象コードは最初の問い合わせ前にそれを「新しい」に
    // 反転できる。こちらのコピーには届かない。
    return unavailable(
      'the base branch could not be fetched when this review was captured, ' +
        'so mergeBaseSha may be stale (recorded host-side); an A/B against ' +
        "it would attribute the base branch's own commits to this PR",
    );
  }
  try {
    trust = establishTrust(trustPath, identityMs, baseSha);
  } catch (err) {
    return unavailable(
      `could not establish the run's trust artifact: ${(err as Error).message}`,
    );
  }
  if (trust.conflict) {
    // The plan now names a different merge base than the one this run pinned
    // at establishment. The plan lives inside the mount, so a mid-run
    // rewrite of `mergeBaseSha` is how the reviewed code would choose the
    // base every later A/B certifies; re-pinning would make the rewritten
    // value authoritative, so the answer is to decline. A genuine rebase
    // arrives through a fresh capture — a new identity (minted host-side
    // when the capture records a moved merge base), a rotation, a clean pin.
    // プランが、この実行が確立時にピン留めしたものと異なるマージベースを指している。
    // プランはマウントの中にあるので、実行途中での `mergeBaseSha` の書き換えは、レビュー
    // 対象コードが以後のすべての A/B が認定するベースを選ぶ手段になる。ピンを付け直すと
    // 書き換えられた値が権威になってしまうので、答えは辞退である。本当のリベースは新しい
    // キャプチャを通じて届く — 新しい同一性（キャプチャが動いたマージベースを記録した
    // ときにホスト側で発行される）、ローテーション、きれいなピン。
    return unavailable(
      'the plan now names a different merge base than the one this run ' +
        'pinned when it started, and the plan lives inside the review temp ' +
        'dir — declining to build or reuse at a sha named after the fact; ' +
        'an A/B is not available for this review',
    );
  }
  try {
    const recorded = builtTreeRecord(trustPath, tree);
    // `state: 'truncated'` is deliberately NOT in this condition: the budget
    // cut an earlier ask's build short, which says nothing about this sha, so
    // this ask repays the build rather than reusing a tree that was never
    // finished or re-serving the truncation as an answer. It falls through to
    // `buildBaseTree`, whose opening `dropBuiltTree` clears the entry before
    // the sweep.
    // `state: 'truncated'` を意図的にこの条件に「含めない」: 予算が以前の問い合わせの
    // ビルドを途中で切ったことは、この sha について何も語らないので、この問い合わせは
    // 完成していないツリーを再利用したり切り詰めを答えとして再提供したりせず、ビルドを
    // やり直す。`buildBaseTree` へフォールスルーし、その冒頭の `dropBuiltTree` が掃除の前に
    // エントリを消す。
    // 【補足】ここからが再利用（高速経路）分岐。recorded.state は 'ok' | 'failed' | 'truncated'
    // のいずれかで、失敗も「決着済みの答え」として再利用する。
    if (
      existsSync(tree) &&
      recorded !== null &&
      recorded.baseSha === baseSha &&
      recorded.state !== 'truncated'
    ) {
      if (recorded.state === 'failed') {
        // A base that FAILED to build is a settled answer too — and the
        // record, not any in-tree marker, is what settles it: this branch
        // answers with NO build at all, so a planted note must not reach it.
        // Without the record every shard that asks re-sweeps and re-pays the
        // install+build to relearn the same "unavailable" — and the sweep
        // destroys the evidence tree the failure deliberately leaves
        // standing.
        // ビルドに「失敗した」ベースも決着済みの答えである — それを決着させるのは
        // ツリー内のマーカーではなく記録である: この分岐はビルドをまったく伴わずに答える
        // ので、仕込まれたメモがそこに届いてはならない。記録が無いと、問い合わせるすべての
        // shard が掃除してインストール＋ビルドを払い直して同じ「利用不可」を学び直し —
        // その掃除が、失敗時に意図的に残しておく証拠ツリーを破壊してしまう。
        return {
          available: false,
          path: tree,
          baseSha,
          build: null,
          note:
            `the base tree at ${baseSha.slice(0, 9)} already failed to build (an earlier probe measured it); ` +
            'an A/B is not available for this review (infrastructure, never a finding against the PR)',
        };
      }
      // ...and THIS run built it — genuinely: the record lives outside the
      // mount, so a mount-local writer cannot have written or refreshed it.
      // `cleanStale` never releases `-base`, so an earlier round's
      // tree stands into this one with a whole containerized build/test
      // phase in between — long enough for the reviewed code to drop
      // untracked executables in here, and `dist/cli.js` is what a host-side
      // A/B runs.
      // The reuse path RETURNS, so the gate below the rebuild never runs
      // for it — and both facts these arms establish come from inside the
      // mount: `rev-parse HEAD` resolves through that tree's own `.git`,
      // and its working files are a direct child of the directory the
      // sandbox mounts read-write. A planted repository answers the right
      // sha for a working tree holding anything at all; a plain copy
      // overwrites the tracked sources while HEAD never moves — and the
      // A/B's BASE side is then the reviewed code's own, so a test the PR
      // breaks fails identically on both sides and reads as pre-existing.
      //
      // 日本語
      // …そして「この」実行が本当にそれをビルドした: 記録はマウントの外にあるので、
      // マウント内の書き手がそれを書いたり更新したりはできない。`cleanStale` は `-base` を
      // 決して解放しないので、以前のラウンドのツリーが、コンテナ化された build/test
      // フェーズ全体を挟んでこのラウンドまで残る — レビュー対象コードがここに未追跡の
      // 実行ファイルを置くのに十分な時間であり、ホスト側の A/B が実行するのは
      // `dist/cli.js` である。
      // 再利用経路は「return する」ので、再ビルドの下にあるゲートはこの経路では決して
      // 走らない — そしてこれらの分岐が確かめる 2 つの事実はどちらもマウントの中から来る:
      // `rev-parse HEAD` はそのツリー自身の `.git` 経由で解決され、作業ファイルは
      // サンドボックスが読み書き可能でマウントするディレクトリの直接の子である。仕込まれた
      // リポジトリは、何を含む作業ツリーに対しても正しい sha を答える。素のコピーは HEAD を
      // 動かさずに追跡ソースを上書きする — すると A/B の「ベース」側はレビュー対象コード
      // 自身のものになり、PR が壊すテストは両側で同じように失敗し、既存の失敗として読まれる。
      const pointerWhy = untrustedGitfile(tree);
      const head = pointerWhy === null ? readHead(tree) : null;
      if (pointerWhy === null && head === null) {
        return unavailable(unreadableNote(baseSha, tree, 'its HEAD'));
      }
      if (pointerWhy !== null || head !== baseSha) {
        // A rewritten pointer or a moved HEAD has NO benign cause: this
        // run's build does not touch either, and a concurrent A/B does not
        // move HEAD. Not the busy arm — the discard-and-rebuild below is
        // exactly what sweeps the plant, and declining here would leave it
        // standing for the rest of the run.
        // 書き換えられたポインタや動いた HEAD には無害な原因が「無い」: この実行の
        // ビルドはどちらにも触れず、並行する A/B も HEAD を動かさない。busy 分岐では
        // ない — 下の「破棄して再ビルド」こそが仕込みを掃除するもので、ここで辞退すると
        // 実行の残りの間それを残してしまう。
        // 【補足】この分岐は空で、try ブロックの後ろの再ビルド処理へフォールスルーする。
      } else {
        // Tracked dirt OR an untracked change. Both have benign causes
        // on a tree this run built: a concurrent shard's snapshot
        // `--update` mid-A/B, the A/B's own cache output. (A build that
        // rewrites tracked files is no longer one of them — the post-build
        // stage does not certify its tree.) Both are also what a plant
        // looks like — and that ambiguity is exactly why the answer is to
        // DECLINE rather than to discard: discarding on this signal
        // sweeps a live tree another shard may be mid-A/B in (the
        // concurrent-shard clobber this fast path exists to prevent),
        // while a genuine plant wedged here is never executed, and the
        // next run's rotation discards it.
        //
        // `--untracked-files=no` for the tracked arm: the pipeline's own
        // build leaves `node_modules/` and `dist/` here, so an
        // untracked-inclusive check would call every correctly-built
        // tree dirty and disable reuse outright — the untracked surface
        // is the inventory arm's, recorded host-side at build time. An
        // inventory that cannot be re-measured declines like a failed one:
        // "could not enumerate" is not evidence worth destroying a live
        // tree over.
        //
        // 日本語
        // 追跡ファイルの汚れ、または未追跡の変化。どちらもこの実行がビルドしたツリーでは
        // 無害な原因がありうる: 並行する shard が A/B の最中に行うスナップショット
        // `--update`、A/B 自身のキャッシュ出力。（追跡ファイルを書き換えるビルドはもう
        // その原因の 1 つではない — ビルド後の段階がそのツリーを認定しないから。）どちらも
        // 仕込みの見た目でもある — その曖昧さこそ、答えが破棄ではなく「辞退」である理由で
        // ある: この信号で破棄すると、別の shard が A/B の最中かもしれない生きたツリーを
        // 掃除してしまう（この高速経路が防ぐために存在する並行 shard による上書き）。一方、
        // ここに挟まった本物の仕込みは決して実行されず、次の実行のローテーションが破棄する。
        //
        // 追跡分岐では `--untracked-files=no`: パイプライン自身のビルドがここに
        // `node_modules/` と `dist/` を残すので、未追跡を含むチェックでは正しくビルドされた
        // すべてのツリーが汚れていることになり、再利用が完全に無効になる — 未追跡の面は
        // インベントリ分岐の担当で、ビルド時にホスト側で記録される。再測定できない
        // インベントリは失敗したものと同様に辞退する: 「列挙できなかった」は、生きた
        // ツリーを破壊するに値する証拠ではない。
        let inventory: Record<string, BuiltTreeStat> | null;
        try {
          inventory = untrackedInventory(tree);
        } catch {
          inventory = null;
        }
        // The pointer question, asked AGAIN — immediately before the one
        // command in this arm that is not a safe read.
        //
        // The entry check above answered about the pointer as it stood then;
        // the inventory walk between the two is ~1 s on a real tree (~100k
        // lstats), and a sibling tree under the same read-write mount is
        // enough for the reviewed code to rewrite `<base>/.git` inside that
        // window. `git status` REFRESHES THE INDEX: it re-hashes every
        // stat-dirty tracked file, which runs the resolved repository's
        // `filter.<driver>.clean` — on the host, as the review user. A
        // rewritten pointer aimed at a planted commondir carrying such a
        // filter therefore turns this check into execution. Asking here
        // shortens the window from "one inventory walk" to the two
        // statements between this call and the spawn.
        //
        // `gitOut`'s `-c` pins blank the two FIXED-KEY execution channels,
        // `core.fsmonitor` and `core.hooksPath`. The third is
        // `filter.<driver>.clean|process`, whose key is not fixed — the
        // repo-local names are enumerated by the screen and blanked on this
        // spawn by name, while the global and system scopes are not read by
        // the spawn AT ALL (`NO_USER_CONFIG_ENV`): a driver defined there is
        // just as executable, the tree's own `.gitattributes` selects it,
        // and its names cannot be screened to the read-to-the-bottom
        // standard. The refusal is still only for repo-local config the
        // screen could not read to the bottom. The repo-local half is what
        // the sibling `worktreeResidue` does on the identical `status`
        // refresh. (For one round this arm REFUSED on any filter instead,
        // and a repository with git-lfs installed `--local` then got a base
        // tree only on the ask that built it.)
        //
        // Blanking is also what makes the verdict mean anything. A
        // normalizing `clean` filter (LFS, a formatter, RCS keyword
        // expansion) would have `status` judge the FILTERED bytes, so a
        // rewrite whose filtered form maps back to the indexed blob printed
        // nothing; blanked, it judges the bytes on disk. And a filter that is
        // missing or exits non-zero — a global `filter.lfs.required=true`
        // with no git-lfs on PATH — no longer reaches the check at all.
        //
        // 日本語
        // ポインタの問いを「もう一度」尋ねる — この分岐で安全な読み取りではない唯一の
        // コマンドの直前に。
        //
        // 上の入口のチェックは、その時点のポインタについて答えた。その間のインベントリ
        // 走査は実ツリーで約 1 秒（約 10 万回の lstat）かかり、同じ読み書き可能なマウント下の
        // 兄弟ツリーがあれば、レビュー対象コードはその窓で `<base>/.git` を書き換えられる。
        // `git status` は「インデックスを更新する」: stat が汚れた追跡ファイルをすべて再
        // ハッシュし、それは解決されたリポジトリの `filter.<driver>.clean` を実行する —
        // ホスト上で、レビューユーザーとして。そうしたフィルタを持つ仕込まれた commondir を
        // 指すよう書き換えられたポインタは、このチェックを実行に変えてしまう。ここで尋ねると、
        // 窓は「インベントリ走査 1 回分」から、この呼び出しと spawn の間の 2 文に縮まる。
        //
        // `gitOut` の `-c` 固定は、キーが「固定された」2 つの実行経路 `core.fsmonitor` と
        // `core.hooksPath` を無効化する。3 つ目は `filter.<driver>.clean|process` で、その
        // キーは固定されていない — リポジトリローカルの名前はスクリーンが列挙してこの spawn
        // で名前ごとに無効化し、グローバルとシステムのスコープは spawn が「一切」読まない
        // （`NO_USER_CONFIG_ENV`）: そこで定義されたドライバーも同じく実行可能で、ツリー自身の
        // `.gitattributes` がそれを選び、その名前は「最後まで読む」基準ではスクリーンでき
        // ない。拒否するのは、スクリーンが最後まで読めなかったリポジトリローカルの設定の
        // 場合だけである。リポジトリローカルの半分は、兄弟の `worktreeResidue` が同じ
        // `status` 更新で行っていることと同じ。（1 ラウンドの間、この分岐は代わりに
        // フィルタが 1 つでもあれば拒否しており、git-lfs を `--local` でインストールした
        // リポジトリはビルドした問い合わせでしかベースツリーを得られなかった。）
        //
        // 無効化は判定に意味を持たせるためでもある。正規化する `clean` フィルタ（LFS、
        // フォーマッター、RCS キーワード展開）があると `status` は「フィルタ後の」バイト列で
        // 判定するので、フィルタ後の形がインデックス済み blob に戻る書き換えは何も出力
        // しなかった。無効化すれば、ディスク上のバイト列で判定する。そして欠けている、
        // あるいは非 0 で終了するフィルタ — PATH に git-lfs が無いのにグローバルで
        // `filter.lfs.required=true` — は、もうチェックにまったく届かない。
        args.onReuseWindow?.();
        const unfenced = unfencedResolutionAncestor(tree);
        if (unfenced !== null) {
          return unavailable(unfencedNote(unfenced));
        }
        const opaque =
          inventory === null ? null : undescribableEntry(inventory);
        if (opaque !== null) {
          return unavailable(undescribableNote(opaque));
        }
        const blanks = statusFilterBlanks(tree);
        if (typeof blanks === 'string') {
          // No "remove the tree" here: the config named is the repository's,
          // not the tree's, and a rebuild would meet it again.
          // ここでは「ツリーを削除せよ」とは言わない: 名指しされた設定はツリーではなく
          // リポジトリのもので、再ビルドしても再びそれに出会う。
          return unavailable(unseenConfigNote(baseSha, blanks));
        }
        const stillTrusted = untrustedGitfile(tree);
        if (stillTrusted !== null) {
          return unavailable(
            `the base tree at ${baseSha.slice(0, 9)} had its .git pointer ` +
              `rewritten while this ask was measuring it (${stillTrusted}), ` +
              'so the reuse check cannot be completed safely; declining to ' +
              `reuse or discard it — remove ${tree} to force a rebuild`,
          );
        }
        let trackedDirty: boolean;
        try {
          trackedDirty =
            gitOutWith(
              tree,
              blanks,
              'status',
              '--porcelain',
              '--untracked-files=no',
            ) !== '';
        } catch (err) {
          return unavailable(
            unreadableNote(baseSha, tree, 'its tracked state', err),
          );
        }
        if (
          trackedDirty ||
          inventory === null ||
          !inventoryMatches(inventory, recorded.untracked)
        ) {
          // Terminal within the run, and deliberately so. The two-way
          // inventory compare means an absence declines too, and a decline
          // that could re-record itself would let anything that changed the
          // tree re-baseline the fence against its own change — which is the
          // whole property this arm exists for. So the recovery named here
          // is the one that actually works and cannot be driven from inside
          // the mount: remove the tree, which makes the next ask rebuild it.
          // The earlier text prescribed "retry when the probe finishes",
          // which for the residue shape is advice that can never succeed —
          // the residue is still there at the retry.
          //
          // 日本語
          // 実行内では終端であり、それは意図的である。双方向のインベントリ比較では欠落も
          // 辞退になり、自分自身を再記録できる辞退は、ツリーを変えたものなら何でもフェンスを
          // 自分の変更に合わせて再ベースライン化できてしまう — それはこの分岐が存在する
          // 性質そのものである。だからここで示す回復手段は、実際に機能し、マウントの中から
          // 操作できないもの: ツリーを削除すること。そうすれば次の問い合わせがそれを再
          // ビルドする。以前の文言は「probe が終わったら再試行せよ」と指示していたが、残留物の
          // 形ではそれは決して成功しない助言だった — 再試行時にも残留物はそこにある。
          // 【注意: 実装との差異】「双方向（two-way）のインベントリ比較」とあるが、現在の
          // inventoryMatches() は recorded 側だけを反復する一方向の比較で、追加は
          // executableAddition() が別途判定する（inventoryMatches の JSDoc 参照）。
          return unavailable(
            `the base tree at ${baseSha.slice(0, 9)} was built by this run ` +
              'but no longer holds exactly what this run recorded (a ' +
              'concurrent probe may be writing it mid-A/B, or something ' +
              'changed it); declining to reuse or discard it — settle the ' +
              `claim by reading, or remove ${tree} to force a rebuild`,
          );
        }
        const executable = executableAddition(
          tree,
          inventory,
          recorded.untracked,
        );
        if (executable !== null) {
          // Declined like the compare above, for the same reason: discarding
          // sweeps a tree a sibling may be mid-A/B in, and a plant wedged
          // here is never run.
          // 上の比較と同じ理由で辞退する: 破棄すると兄弟が A/B の最中かもしれないツリーを
          // 掃除してしまい、ここに挟まった仕込みは決して実行されない。
          return unavailable(
            `the base tree at ${baseSha.slice(0, 9)} was built by this run, ` +
              `but ${executable} has appeared in it since — a path that ` +
              'runs or resolves as code (a link, an executable, a command ' +
              "on npm's PATH, a package, or a package manager's config), " +
              'which no A/B writes. Declining to reuse or discard it; settle ' +
              `the claim by reading, or remove ${tree} to force a rebuild`,
          );
        }
        return {
          available: true,
          path: tree,
          baseSha,
          build: null,
          note: `base tree already built at ${baseSha.slice(0, 9)} in ${tree} (reusing it — a concurrent or earlier probe built it)`,
        };
      }
    } else if (existsSync(tree) && recorded === null) {
      // A standing tree with NO record in this run's trust file. Two shapes:
      // a leftover this run has no history of (an earlier run's tree, a
      // plant, a crashed pre-record build — the rebuild sweeps it), and a
      // tree THIS run built whose record never landed or tore (the build
      // lock serializes builders, so the tree may be mid-A/B in a sibling
      // shard — discarding on a bookkeeping gap is the clobber this fence
      // exists to prevent).
      //
      // What tells them apart is `established`, and ONLY that: `adopted`
      // means an earlier shard of THIS run minted the trust file, `healed`
      // means this run's file tore. Both are host-side evidence that this
      // run has been here. The earlier cut read an in-tree marker for the
      // same question — a file inside the surface the reviewed code holds
      // read-write, which could be planted to force this decline (and whose
      // bare `readFileSync` hung the shard outright on a FIFO). The trust
      // file answers it strictly better, so the marker is gone.
      //
      // 日本語
      // この実行の信頼ファイルに記録の「無い」ツリーが存在する。形は 2 つ: この実行が履歴を
      // 持たない残骸（以前の実行のツリー、仕込み、記録前にクラッシュしたビルド — 再ビルドが
      // 掃除する）と、「この」実行がビルドしたが記録が書かれなかったか破損したツリー
      // （ビルドロックがビルダーを直列化するので、そのツリーは兄弟 shard で A/B の最中かも
      // しれない — 帳簿の欠落を理由に破棄するのは、このフェンスが防ぐために存在する上書き
      // である）。
      //
      // 両者を区別するのは `established` であり、それ「だけ」である: `adopted` はこの実行の
      // 以前の shard が信頼ファイルを発行したこと、`healed` はこの実行のファイルが破損した
      // ことを意味する。どちらもこの実行がここに来たことのホスト側の証拠である。以前の版は
      // 同じ問いにツリー内のマーカーを読んでいた — レビュー対象コードが読み書き可能で保持
      // する面の中のファイルで、この辞退を強制するために仕込めた（そして素の
      // `readFileSync` は FIFO で shard を完全にハングさせた）。信頼ファイルのほうが厳密に
      // よく答えるので、マーカーは廃止された。
      const pointerWhy = untrustedGitfile(tree);
      const head = pointerWhy === null ? readHead(tree) : null;
      // A HEAD that could not be READ is not a moved one: it rebuilds only a
      // leftover no run of ours vouches for, and declines below for a tree
      // this run built.
      // 「読めなかった」HEAD は動いた HEAD ではない: 我々のどの実行も保証しない残骸だけを
      // 再ビルドし、この実行がビルドしたツリーについては下で辞退する。
      if (pointerWhy !== null || (head !== null && head !== baseSha)) {
        // The same no-benign-cause arm as above: a rewritten pointer is the
        // plant the rebuild sweeps, whatever the bookkeeping says.
        // 上と同じ「無害な原因が無い」分岐: 帳簿が何と言おうと、書き換えられたポインタは
        // 再ビルドが掃除すべき仕込みである。
      } else if (buildLockHeld()) {
        // A sibling is building RIGHT NOW. `worktree add` creates the tree
        // as its first act and the record lands only after the whole
        // install+build, so "the tree exists with no record" is the ORDINARY
        // state for the several minutes of the first build — not a torn
        // write. Answering the torn-write decline here was a false claim
        // with a recovery ("remove the tree") that is the concurrent-shard
        // clobber this fast path exists to prevent, and which the agent
        // briefs forbid verbatim. The busy answer is retryable and true.
        // 兄弟が「今まさに」ビルドしている。`worktree add` は最初の動作としてツリーを作り、
        // 記録はインストール＋ビルド全体の後にしか書かれないので、「記録無しでツリーが
        // 存在する」は最初のビルドの数分間の「普通の」状態であって、書き込み途中の破損では
        // ない。ここで破損時の辞退を答えるのは誤った主張であり、その回復手段（「ツリーを
        // 削除せよ」）はこの高速経路が防ぐために存在する並行 shard による上書きで、
        // エージェントの指示書が文字どおり禁じているものだった。busy の答えは再試行可能で、
        // しかも真実である。
        return unavailable(BUSY_NOTE);
      } else if (
        trust.established === 'adopted' ||
        trust.established === 'healed'
      ) {
        // Both, and `healed` needs its own justification because it is the
        // weaker claim: it means an unreadable file stood there, which is
        // provenance only if an unreadable file can ONLY be this run's torn
        // write.
        //
        // It can now. The reachable counter-example was an earlier run's
        // trust file left 0 bytes by a host reset — the `wx` create
        // published without a flush, so the bytes sat in the page cache
        // through the multi-minute build — and the next review of the same
        // PR healed it and spent it as "this run built the standing tree",
        // which was false and whose prescribed recovery is the
        // concurrent-shard clobber. `establishTrust`'s create is fsynced
        // now, so a crash leaves a file with CONTENT; the next review reads
        // a different identity and gets `rotated`, which falls through to
        // the rebuild a leftover deserves.
        //
        // Narrowing this to `adopted` alone was the wrong repair: within a
        // run, a torn write really is this run's bookkeeping, and declining
        // on it is what keeps a sibling's live tree from being swept.
        //
        // 日本語
        // 両方を対象にするが、`healed` はより弱い主張なので独自の正当化が要る: それは読め
        // ないファイルがそこにあったことを意味し、読めないファイルが「この実行の破損した
        // 書き込みでしかありえない」場合に限って出自の証拠になる。
        //
        // 今はそう言える。到達可能な反例は、ホストのリセットで 0 バイトのまま残された以前の
        // 実行の信頼ファイルだった — `wx` での作成が flush 無しで公開され、数分間のビルドの
        // 間バイト列がページキャッシュに留まっていた — そして同じ PR の次のレビューがそれを
        // 修復して「この実行が既存のツリーをビルドした」として使ってしまい、それは偽りで、
        // 指示された回復手段は並行 shard による上書きだった。今は `establishTrust` の作成が
        // fsync されるので、クラッシュしても「内容のある」ファイルが残る。次のレビューは
        // 異なる同一性を読んで `rotated` を得て、残骸にふさわしい再ビルドへフォールスルー
        // する。
        //
        // これを `adopted` だけに絞るのは誤った修正だった: 実行内では、破損した書き込みは
        // 本当にこの実行の帳簿であり、それを理由に辞退することが、兄弟の生きたツリーが
        // 掃除されるのを防ぐ。
        if (head === null) {
          return unavailable(unreadableNote(baseSha, tree, 'its HEAD'));
        }
        // A tree the post-build stage refused because the repository's config
        // could not be read to the bottom lands here too, and removing it is
        // no recovery for that: the rebuild meets the same config. Say so.
        // リポジトリの設定を最後まで読めなかったためにビルド後の段階が拒否したツリーも
        // ここに来るが、それを削除してもその回復にはならない: 再ビルドは同じ設定に出会う。
        // それをはっきり言う。
        const unseen = statusFilterBlanks(tree);
        if (typeof unseen === 'string') {
          return unavailable(unseenConfigNote(baseSha, unseen));
        }
        return unavailable(
          `the base tree at ${baseSha.slice(0, 9)} stands, but its ` +
            'host-side build record is missing or unreadable — the record ' +
            'tore, the build that made the tree declined to certify it, or ' +
            'a builder from an earlier run finished after this one began. ' +
            'None of those says the tree is safe to discard, and discarding ' +
            'would sweep a live tree another probe may be mid-A/B in; ' +
            'declining to reuse or discard it — settle the claim by ' +
            `reading, or remove ${tree} to force a rebuild`,
        );
      }
    }
    // No tree, no record, a record naming a different base (the pin makes
    // that unreachable from a same-run plan rewrite, so what remains is
    // contradiction — the one disagreeing state that IS evidence of a
    // plant), or a foreign marker: not a refusal, an unusable leftover is
    // what the rebuild exists for. Falling through discards the tree
    // (removing a plant with it) and creates a fresh one through the review
    // worktree's pointer, which the gate before `worktree add` checks. Same
    // shape as `scratch-tree`'s reuse path, for the same reason.
    // ツリーが無い、記録が無い、異なるベースを指す記録（ピンにより同一実行内のプラン
    // 書き換えからは到達不能なので、残るのは矛盾 — 仕込みの証拠と「なる」唯一の不一致
    // 状態）、または外来のマーカー: 拒否ではない。使えない残骸こそ再ビルドが存在する
    // 理由である。フォールスルーするとツリーを破棄し（仕込みもろとも）、レビュー worktree の
    // ポインタ経由で新しいツリーを作る。そのポインタは `worktree add` 前のゲートが検査する。
    // `scratch-tree` の再利用経路と同じ形で、理由も同じ。
  } catch {
    // No marker, an unanswerable tree: rebuild.
    // マーカーが無い、答えられないツリー: 再ビルドする。
    // 【補足】再利用判定中の想定外の例外はすべて握りつぶし、下の再ビルド処理に進む。
  }
  // A real mutual-exclusion lock around sweep+add+build, not just the marker.
  // The reuse fast path covers the AFTER-build window; this covers the build
  // itself: measured in review, shard B's opening sweep deleted the tree shard
  // A was mid-`npm ci` in, both installed into the same directory, and
  // whichever finished stamped the marker for a tree the other was still
  // mutating. `mkdirSync` without `recursive` is the atomic test-and-set; the
  // loser returns busy rather than waiting out a multi-minute build.
  // Staleness: a builder killed without its finally leaves the lock forever,
  // and within the same review every later probe reports busy until cleanup.
  // A lock older than any plausible install+build is a corpse — sweep it and
  // take the build. `buildLockHeld` above reads the same bound, so the reuse
  // arm's busy answer and this sweep can never disagree about which it is.
  //
  // 日本語
  // マーカーだけでなく、掃除＋追加＋ビルドを囲む本物の相互排他ロック。再利用の高速経路は
  // ビルド「後」の窓をカバーし、これはビルドそのものをカバーする: レビューで測定した
  // ところ、shard B の冒頭の掃除が shard A が `npm ci` 中のツリーを削除し、両者が同じ
  // ディレクトリにインストールし、先に終わった方が、もう一方がまだ変更中のツリーに
  // マーカーを刻んでいた。`recursive` 無しの `mkdirSync` がアトミックな test-and-set で
  // あり、負けた側は数分かかるビルドを待たずに busy を返す。
  // 古さ: finally を実行せずに kill されたビルダーはロックを永遠に残し、同じレビュー内では
  // 以後のすべての probe が cleanup まで busy を報告する。妥当なインストール＋ビルドの
  // どれよりも古いロックは残骸である — 掃除してビルドを引き受ける。上の `buildLockHeld` も
  // 同じ上限を読むので、再利用分岐の busy の答えとこの掃除が、どちらなのかについて
  // 食い違うことはない。
  if (sweepStaleLock(lock, LOCK_STALE_MS) === 'unremovable') {
    return unavailable(
      `the base-tree build lock ${lock} is stale — no build has held it for ` +
        'longer than one can run — but it could not be removed, so no build ' +
        'can take it; remove it by hand. An A/B is not available until then ' +
        '(this is an ' +
        'infrastructure result, never a finding against the PR)',
    );
  }
  try {
    mkdirSync(lock);
  } catch (err) {
    // Only EEXIST means "another builder holds it". EPERM/EROFS/ENOSPC is a
    // real failure this run owns — reporting it as busy sends the caller into
    // a retry loop against a lock that will never appear.
    // EEXIST だけが「別のビルダーが保持している」を意味する。EPERM/EROFS/ENOSPC はこの
    // 実行が責任を持つ本物の失敗である — busy と報告すると、呼び出し元は決して現れない
    // ロックに対する再試行ループに送られてしまう。
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      return unavailable(
        `could not take the base-tree build lock: ${(err as Error).message}`,
      );
    }
    return unavailable(BUSY_NOTE);
  }
  const holder = randomBytes(8).toString('hex');
  let holderWritten = false;
  try {
    writeFileSync(join(lock, LOCK_BOUND_FILE), String(LOCK_STALE_MS));
    writeFileSync(join(lock, LOCK_HOLDER_FILE), holder);
    holderWritten = true;
  } catch {
    // Unwritten: a sibling falls back to its own bound, which is the answer
    // before a holder could state one, and the release is unconditional.
    // 書けなかった: 兄弟は自分自身の上限にフォールバックする（保持者が上限を述べられる
    // ようになる前の答え）、そして解放は無条件になる。
  }
  // 【補足】ロックを取った後にビルド本体を実行し、成功・失敗・例外のいずれでも finally で
  // 自分のロックだけを解放する（Java の try-finally と同じ）。
  try {
    return buildBaseTree(baseSha);
  } finally {
    releaseBuildLock(lock, holderWritten ? holder : null);
  }

  // The parameter re-narrows: TS narrowing does not cross function scopes.
  // 引数で改めて型を絞り込む: TypeScript の型の絞り込み（narrowing）は関数スコープを
  // またがない。
  // 【補足】関数宣言は巻き上げ（hoisting）されるので、return の後ろに書いても上の try から
  // 呼べる。外側の baseSha は `string` と判定済みだが、内側の関数からは `unknown` 由来の
  // 型に見えるため、引数として渡し直している。
  function buildBaseTree(baseSha: string): BaseTreeReport {
    let sweep: SweepResult | undefined;
    try {
      // The record goes FIRST, before the tree it describes stops existing:
      // `trees` is keyed by path, the base tree's path is fixed for the
      // review, and a rebuild the whole-call budget cuts short writes no new
      // record — so a surviving entry would certify a tree that was never
      // built. Dropping before the sweep means a crash in between leaves the
      // recoverable state, not the certifying one.
      // 記録を「先に」消す。それが記述するツリーが存在しなくなる前に: `trees` はパスを
      // キーにしており、ベースツリーのパスはレビュー中固定で、呼び出し全体の予算が途中で
      // 切った再ビルドは新しい記録を書かない — なので残ったエントリは一度もビルドされて
      // いないツリーを認定してしまう。掃除の前に消しておけば、その間にクラッシュしても
      // 残るのは回復可能な状態であって、認定する状態ではない。
      dropBuiltTree(trustPath, identityMs, tree);
      // Clear a stale base tree left by a crashed run — it would fail `add`. Its
      // stderr is kept, because it is usually what explains that failure.
      // クラッシュした実行が残した古いベースツリーを片付ける — 残っていると `add` が失敗
      // する。その stderr は保持する。たいていそれがその失敗の説明になるから。
      sweep = discardWorktree(worktree, tree);
      // The same question the probe phase asks before its own `worktree add`:
      // this resolves the repository through the REVIEW worktree's gitfile,
      // which lives inside the directory the sandbox mounts read-write and
      // which the build/test phase already gave the reviewed code a chance to
      // rewrite. `worktree add` checks files out, so it runs whatever that
      // pointer leads to, on the host. See `untrustedGitfile`.
      // probe フェーズが自身の `worktree add` の前に尋ねるのと同じ問い: これは「レビュー」
      // worktree の gitfile 経由でリポジトリを解決し、その gitfile はサンドボックスが読み
      // 書き可能でマウントするディレクトリの中にあり、build/test フェーズがすでにレビュー
      // 対象コードに書き換える機会を与えている。`worktree add` はファイルをチェックアウト
      // するので、そのポインタが導く先にあるものを何でもホスト上で実行してしまう。
      // `untrustedGitfile` 参照。
      const untrusted = untrustedGitfile(worktree);
      if (untrusted !== null) {
        throw new Error(`refusing to create a base tree: ${untrusted}`);
      }
      git(worktree, 'worktree', 'add', '--detach', tree, baseSha);
    } catch (e) {
      return unavailable(
        worktreeCreateFailureDetail('base', e, String(sweep?.stderr ?? '')),
      );
    }
    // Before the build opens the window, never after — see the function.
    // ビルドが窓を開ける前に行い、決して後には行わない — 関数の説明参照。
    try {
      settleCheckoutIndex(tree, args.onSettleWindow);
    } catch {
      // Best effort: an unsettled index only makes the blanked checks refuse.
      // ベストエフォート: 落ち着いていないインデックスは、フィルタ無効化済みのチェックを
      // 拒否させるだけである。
    }

    const build = args.build
      ? args.build(tree)
      : runBuildTest({
          plan: args.plan,
          worktree: tree,
          timeout: args.timeout,
          install: args.install,
          // The base tree's own suite says nothing about this PR — it was green
          // before the PR existed. What the A/B needs from here is a compiled
          // tree to run against.
          // ベースツリー自身のスイートはこの PR について何も語らない — PR が存在する前から
          // グリーンだった。A/B がここに求めるのは、実行対象となるコンパイル済みのツリーで
          // ある。
          buildOnly: true,
        });

    // A build the whole-call budget truncated is NOT available: rerunning the
    // PR's failing files against packages that were never compiled
    // manufactures failures that read as "fails on base too" — pre-existing
    // by measurement — and waves a real regression through. But it is not a
    // settled answer about this SHA either (with more budget it may build
    // fully), so NO marker is written — a later shard may repay and succeed.
    // 呼び出し全体の予算に切り詰められたビルドは利用可能では「ない」: 一度もコンパイル
    // されていないパッケージに対して PR の失敗ファイルを再実行すると、「ベースでも失敗する」
    // — 測定上は既存の失敗 — と読める失敗をでっち上げ、本物の回帰を見逃してしまう。しかし
    // それはこの SHA についての決着済みの答えでもない（予算が増えれば完全にビルドできる
    // かもしれない）ので、マーカーは書かない — 後の shard が払い直して成功するかもしれない。
    // 【注意: 実装との差異】「マーカーは書かない」とあるが、直後の処理は state: 'truncated'
    // の記録をホスト側に書く（ツリー内マーカーを書かないという意味と思われる【推測】）。
    if ((build.notBuilt?.length ?? 0) > 0) {
      // Recorded as `truncated`, not left as an absence. A standing tree
      // with NO record is ambiguous — either this, or a record that never
      // landed or tore — and the arm that reads the absence has to pick one
      // answer for both. Saying which one this is, host-side, lets the next
      // shard repay the build (the note's own promise) while a torn record
      // still declines.
      // 不在のままにせず `truncated` として記録する。記録の「無い」既存ツリーは曖昧で —
      // これか、書かれなかった／破損した記録のどちらか — 不在を読む分岐は両方に 1 つの
      // 答えを選ばねばならない。これがどちらなのかをホスト側で述べておけば、次の shard は
      // ビルドを払い直せ（note 自身の約束）、破損した記録の場合は引き続き辞退する。
      try {
        recordBuiltTree(trustPath, identityMs, tree, {
          baseSha,
          state: 'truncated',
          untracked: {},
        });
      } catch {
        // Unwritable: the next shard meets the ambiguous absence, which
        // declines. Fail-closed, and never a certification.
        // 書けない: 次の shard は曖昧な不在に出会い、辞退する。フェイルクローズであり、
        // 決して認定にはならない。
      }
      return {
        available: false,
        path: tree,
        baseSha,
        build,
        note:
          `the base tree build at ${baseSha.slice(0, 9)} was cut short by the ` +
          `whole-call budget (${build.notBuilt!.join(', ')} not built), so a ` +
          'rerun against it would manufacture pre-existing failures; an A/B ' +
          'is not available for this review (this is an infrastructure ' +
          'result, never a finding against the PR)',
      };
    }

    // `ok: true` is not enough: `runBuildTest` returns `ok: true` for a handoff
    // that built nothing — an `unsupported` toolchain (a changed dir the merge
    // base maps to no package, e.g. a package this PR adds), or an npm scope with
    // nothing to compile. Such a tree was never built, so it cannot be run against;
    // stamping it `available` would let an A/B read the absence of a build as a
    // behavioural difference.
    // `ok: true` だけでは不十分: `runBuildTest` は何もビルドしなかった引き渡しにも
    // `ok: true` を返す — `unsupported` ツールチェーン（マージベースではどのパッケージにも
    // 対応しない変更ディレクトリ。例: この PR が追加するパッケージ）や、コンパイルするものが
    // 何も無い npm のスコープ。そうしたツリーは一度もビルドされておらず実行対象にできない。
    // `available` と刻むと、A/B がビルドの不在を挙動の差として読んでしまう。
    if (!build.ok || build.toolchain !== 'npm' || build.build.length === 0) {
      // Two outcomes wear one shape here, and only ONE of them is settled.
      //
      // `!build.ok` is a base that genuinely failed to compile: a fact about
      // this sha, worth re-serving to every later shard without re-paying the
      // build, and worth leaving the tree standing for (`cleanup` sweeps it
      // at the end of the review either way).
      //
      // "Built NOTHING" is not that. `runBuildTest` answers `ok: true` with
      // an empty build list when the scope it derived is empty — and that
      // scope comes from the plan's `files`, which lives inside the directory
      // the sandbox mounts read-write, before any `base-tree` ask exists.
      // Rewriting `files` to `[]` therefore let the reviewed code STEER the
      // build into producing nothing, and recording that as `failed` settled
      // the A/B lane as "infrastructure" for the whole run — host-side, in
      // the record this module presents as the thing a mount cannot supply.
      // It could not forge the record, so it chose its content instead.
      //
      // So an empty build is `truncated`: unavailable, never settled, and the
      // next shard repays it. That costs a repeated build on an honest
      // no-op scope and buys back the only host-side suppression left.
      // `!build.ok` alone is too wide. `runBuildTest` answers `ok: false` for
      // two shapes that are explicitly NOT facts about this sha, and the
      // settled `failed` state is re-served to every later shard with no
      // rebuild:
      //   - a per-command TIMEOUT. `npm-toolchain` says so in the note it
      //     writes ("ran out of time … an infrastructure result, not a defect
      //     in the diff"), and this command's own `--timeout` default (300 s)
      //     is below the 540 s the budget module documents for the slowest
      //     single command a review of this repository runs — so an ordinary
      //     large workspace settles as a permanent failure.
      //   - a sandbox REFUSAL (`toolchain: 'refused'`), which ran no command
      //     at all: one transient container-runtime probe failure would
      //     settle the lane for the whole run.
      // Both are `truncated`: unavailable, and repaid by the next shard.
      //
      // And the round after that found the exclusion list was still an
      // enumeration: `npm-toolchain` also answers `ok: false` with an EMPTY
      // build list for an install that failed on a registry blip, a disk
      // preflight that tripped, and a budget spent before the install could
      // start — each with a note saying "environment failure, not a defect
      // in the diff". So the rule is stated positively instead: a failure is
      // settled only when a BUILD STEP ACTUALLY RAN and exited non-zero on
      // its own, without being killed by its deadline. That is the one shape
      // that is a fact about this sha.
      //
      // And even a step that ran and failed is a fact about THIS ASK, not the
      // sha, in two shapes it can see: the ask skipped the install
      // (`--no-install` on a fresh checkout fails any build on a missing
      // dependency), or an ancestor `node_modules` inside the mount was on the
      // build's resolution path — the very condition the success path below
      // refuses to certify under. Settling either made one plant, or one flag,
      // the run's permanent answer; both are `truncated`, and repaid.
      //
      // 日本語
      // ここでは 2 つの結果が同じ形をしており、決着済みなのは「片方」だけである。
      //
      // `!build.ok` は本当にコンパイルに失敗したベース: この sha についての事実であり、
      // ビルドを払い直さずに以後のすべての shard へ再提供する価値があり、ツリーを残して
      // おく価値もある（いずれにせよ `cleanup` がレビューの最後に掃除する）。
      //
      // 「何もビルドしなかった」はそれではない。`runBuildTest` は導いたスコープが空のとき、
      // 空のビルド一覧で `ok: true` と答える — そしてそのスコープはプランの `files` から
      // 来て、それはどの `base-tree` 問い合わせよりも前から、サンドボックスが読み書き可能で
      // マウントするディレクトリの中にある。だから `files` を `[]` に書き換えると、レビュー
      // 対象コードはビルドが何も生まないよう「誘導」でき、それを `failed` と記録すると
      // 実行全体で A/B レーンが「インフラ問題」として決着していた — ホスト側で、このモジュールが
      // 「マウントには提供できないもの」と称する記録の中で。記録を偽造できないので、代わりに
      // その内容を選んだわけだ。
      //
      // だから空のビルドは `truncated`: 利用不可で、決して決着せず、次の shard が払い直す。
      // 誠実な何もしないスコープではビルドの繰り返しというコストがかかるが、残された唯一の
      // ホスト側の抑止手段を取り戻せる。
      // `!build.ok` だけでは広すぎる。`runBuildTest` は、明らかにこの sha についての事実では
      // ない 2 つの形にも `ok: false` を返し、決着済みの `failed` 状態は再ビルド無しで以後の
      // すべての shard に再提供される:
      //   - コマンドごとのタイムアウト。`npm-toolchain` は自分が書く note でそう述べており
      //     （"ran out of time … an infrastructure result, not a defect in the diff"）、この
      //     コマンド自身の `--timeout` のデフォルト（300 秒）は、予算モジュールがこの
      //     リポジトリのレビューで最も遅い単一コマンドとして記録する 540 秒を下回る — なので
      //     普通の大きなワークスペースが恒久的な失敗として決着してしまう。
      //   - サンドボックスの拒否（`toolchain: 'refused'`）。これはコマンドを 1 つも実行して
      //     いない: コンテナランタイムの probe の一時的な失敗 1 回で、実行全体のレーンが
      //     決着してしまう。
      // どちらも `truncated`: 利用不可で、次の shard が払い直す。
      //
      // そしてその次のラウンドで、除外リストがまだ列挙にすぎないことが分かった:
      // `npm-toolchain` は、レジストリの一時的な不調で失敗したインストール、作動した
      // ディスクの事前チェック、インストール開始前に使い切った予算にも、「環境の失敗で
      // あって diff の欠陥ではない」という note 付きで、空のビルド一覧と `ok: false` を
      // 返す。そこでルールを肯定形で述べ直す: 失敗が決着するのは、ビルドステップが
      // 「実際に実行され」、期限で kill されることなく自ら非 0 で終了した場合だけである。
      // それがこの sha についての事実である唯一の形だ。
      //
      // そして実行されて失敗したステップでさえ、見える 2 つの形では sha ではなく「この
      // 問い合わせ」についての事実である: 問い合わせがインストールを飛ばした（新しい
      // チェックアウトでの `--no-install` は依存の欠落でどのビルドも失敗させる）、または
      // マウント内の祖先の `node_modules` がビルドの解決経路上にあった — 下の成功経路が
      // その下での認定を拒否する、まさにその条件である。どちらかを決着させると、仕込み
      // 1 つ、あるいはフラグ 1 つがその実行の恒久的な答えになってしまう。どちらも
      // `truncated` で、払い直される。
      // 【補足】まとめると settled（= 'failed' として記録）になるのは
      //   ranAndFailed（タイムアウト以外の非 0 終了のビルドステップがある）かつ
      //   environmental === null（--no-install でも祖先 node_modules 汚染でもない）
      // の場合だけ。それ以外はすべて 'truncated'。
      const ranAndFailed =
        !build.ok &&
        build.build.some(
          (c) => !c.timedOut && c.exitCode !== null && c.exitCode !== 0,
        );
      const unfencedAtFailure = ranAndFailed
        ? unfencedResolutionAncestor(tree)
        : null;
      const environmental = !ranAndFailed
        ? null
        : !args.install
          ? 'this ask skipped the install (`--no-install`), and a fresh checkout without its dependencies fails any build'
          : unfencedAtFailure !== null
            ? `an ancestor of the base tree inside the review temp dir holds module resolution state that npm and Node resolve through (${unfencedAtFailure})`
            : null;
      const settled = ranAndFailed && environmental === null;
      try {
        recordBuiltTree(trustPath, identityMs, tree, {
          baseSha,
          state: settled ? 'failed' : 'truncated',
          untracked: {},
        });
      } catch {
        // The record could not be written. The next shard meets a standing
        // tree with no record, which is the ambiguous absence: it answers
        // BUSY while a builder holds the lock, and otherwise declines on the
        // torn-record arm. It does NOT repay this build — that would need a
        // record saying `truncated`, which is exactly what failed to land —
        // so the honest statement is that this answer was not settled and
        // the next shard's is a decline, not a retry.
        // 記録を書けなかった。次の shard は記録の無い既存ツリー、つまり曖昧な不在に出会う:
        // ビルダーがロックを保持している間は BUSY と答え、そうでなければ破損記録の分岐で
        // 辞退する。このビルドを払い直すことは「ない」— それには `truncated` と述べる記録が
        // 必要で、まさにそれが書けなかったのだから — なので誠実な言い方は、この答えは決着
        // しておらず、次の shard の答えは再試行ではなく辞退になる、である。
      }
      return {
        available: false,
        path: tree,
        baseSha,
        build,
        note: settled
          ? `the base tree at ${baseSha.slice(0, 9)} did not build, so nothing can be run ` +
            'against it; an A/B is not available for this review (this is an ' +
            'infrastructure result, never a finding against the PR)'
          : environmental !== null
            ? `the base tree at ${baseSha.slice(0, 9)} did not build, but ` +
              `${environmental} — a condition of this ask, not a fact about ` +
              'the sha, so it is not settled and the next ask repays it; an ' +
              'A/B is not available for this review (this is an ' +
              'infrastructure result, never a finding against the PR)'
            : `the base tree at ${baseSha.slice(0, 9)} built nothing — the ` +
              'toolchain or the scope the plan named produced no build step, ' +
              'and the plan lives inside the review temp dir, so this is not ' +
              'settled as a fact about the sha; an A/B is not available for ' +
              'this review (this is an infrastructure result, never a finding ' +
              'against the PR)',
      };
    }

    // The containerized build just held this tree read-write for minutes —
    // long enough for the reviewed code to rewrite its `.git`. Re-ask the
    // pointer question before the record's evidence-gathering:
    // `untrackedInventory` resolves the repository through that pointer, and
    // through a plant its reads would answer for — and run config out of —
    // whatever the plant names, on the host, outside the container.
    // 【補足】ここからはビルド成功後の「認定（certify）」段階。ポインタ再確認 → 追跡
    // ファイルの検査 → 祖先 node_modules の検査 → インベントリ取得 → 記録、の順に進む。
    // コンテナ化されたビルドは数分間このツリーを読み書き可能で保持していた — レビュー
    // 対象コードがその `.git` を書き換えるのに十分な時間である。記録のための証拠集めの前に
    // ポインタの問いを再度尋ねる: `untrackedInventory` はそのポインタ経由でリポジトリを
    // 解決し、仕込みを経由すると、その読み取りは仕込みが指すものについて答え — そこから
    // 設定を実行し — ホスト上で、コンテナの外で行われてしまう。
    const pointerWhy = untrustedGitfile(tree);
    if (pointerWhy !== null) {
      return unavailable(
        `the base tree's .git pointer was rewritten during the build ` +
          `(${pointerWhy}), so its residue cannot be measured safely and ` +
          'nothing was recorded about it; the next ask rebuilds it, which ' +
          'sweeps the plant — copy the tree aside first if you want to ' +
          'inspect it. An A/B is not available for this review (this is an ' +
          'infrastructure result, never a finding against the PR)',
      );
    }
    // And the two questions the reuse arm always asks beside the pointer.
    // The containerized build held these working files read-write for
    // minutes, and the reviewed code's own tests run under the same mount in
    // that window: a plain copy of the PR's sources over the tracked files
    // leaves the pointer untouched and HEAD where it was, and the record
    // below carries no tracked baseline — so without this the copy is
    // certified `ok`, and the ask that built it is served the reviewed
    // code's program as the merge base's before the reuse arm's `status`
    // ever looks. Whatever changed them (that copy, or a build that rewrites
    // tracked sources), a tree whose tracked files are not the merge base's
    // is not the merge base's program.
    //
    // Nothing is recorded, and the tree is left standing. A later ask meets a
    // tree with no record and declines without discarding — the answer the
    // reuse arm gives tracked dirt — except when HEAD moved, which that ask's
    // pointer-and-HEAD arm rebuilds, as it would for any tree.
    //
    // 日本語
    // そして再利用分岐がポインタと並んで常に尋ねる 2 つの問い。コンテナ化されたビルドは
    // これらの作業ファイルを数分間読み書き可能で保持し、レビュー対象コード自身のテストも
    // その窓で同じマウント下で実行される: PR のソースを追跡ファイルの上に素でコピーしても、
    // ポインタは変わらず HEAD もそのままで、下の記録は追跡ファイルのベースラインを持たない —
    // なのでこれが無いとそのコピーが `ok` と認定され、それをビルドした問い合わせは、再利用
    // 分岐の `status` が見る前に、レビュー対象コードのプログラムをマージベースのものとして
    // 提供されてしまう。何がそれらを変えたにせよ（そのコピーにせよ、追跡ソースを書き換える
    // ビルドにせよ）、追跡ファイルがマージベースのものでないツリーはマージベースの
    // プログラムではない。
    //
    // 何も記録せず、ツリーは残しておく。後の問い合わせは記録の無いツリーに出会い、破棄
    // せずに辞退する — 再利用分岐が追跡ファイルの汚れに返すのと同じ答え — ただし HEAD が
    // 動いた場合は、その問い合わせのポインタと HEAD の分岐が、どのツリーでもそうするように
    // 再ビルドする。
    const blanksAfterBuild = statusFilterBlanks(tree);
    if (typeof blanksAfterBuild === 'string') {
      return unavailable(
        `the base tree at ${baseSha.slice(0, 9)} was built, but it cannot be ` +
          `checked for tracked changes: ${blanksAfterBuild}. Nothing was ` +
          'recorded; an A/B is not available for this review (this is an ' +
          'infrastructure result, never a finding against the PR)',
      );
    }
    let trackedWhy: string | null = null;
    try {
      if (gitOut(tree, 'rev-parse', 'HEAD') !== baseSha) {
        trackedWhy = 'its HEAD moved off the merge base';
      } else {
        // The pointer question asked AGAIN, immediately before the one spawn
        // in this stage that refreshes the index — the reuse arm's R1-60
        // re-ask, for the same window: the screen and the HEAD read above
        // take spawns of their own, and a sibling under the same read-write
        // mount can rewrite `<base>/.git` inside them.
        // ポインタの問いを「もう一度」、この段階でインデックスを更新する唯一の spawn の
        // 直前に尋ねる — 再利用分岐の R1-60 の再確認と同じ窓のため: 上のスクリーンと HEAD の
        // 読み取りはそれ自体 spawn を伴い、同じ読み書き可能なマウント下の兄弟はその間に
        // `<base>/.git` を書き換えられる。
        args.onCertifyWindow?.();
        const rewritten = untrustedGitfile(tree);
        if (rewritten !== null) {
          return unavailable(
            `the base tree's .git pointer was rewritten while it was being ` +
              `certified (${rewritten}), so its tracked files cannot be ` +
              'checked safely and nothing was recorded about it; the next ask ' +
              'rebuilds it, which sweeps the plant. An A/B is not available ' +
              'for this review (this is an infrastructure result, never a ' +
              'finding against the PR)',
          );
        }
        if (
          gitOutWith(
            tree,
            blanksAfterBuild,
            'status',
            '--porcelain',
            '--untracked-files=no',
          ) !== ''
        ) {
          trackedWhy = 'its tracked files no longer match the merge base';
        }
      }
    } catch (err) {
      trackedWhy = `its tracked state could not be read (${(err as Error).message})`;
    }
    if (trackedWhy !== null) {
      return unavailable(
        `the base tree at ${baseSha.slice(0, 9)} was built, but ${trackedWhy} ` +
          "by the time the build finished, so it is not the merge base's " +
          'program and nothing was recorded about it — no later ask will ' +
          'reuse it. An A/B is not available for this review (this is an ' +
          'infrastructure result, never a finding against the PR)',
      );
    }
    // The pointer question once more, between the index refresh above and the
    // inventory's own spawns below. `status` runs for up to `GIT_TIMEOUT_MS`,
    // and `untrackedInventory`'s `ls-files --others` and `--stage` resolve the
    // repository THROUGH this pointer — so a rewrite landing in that window
    // was certified `ok`. The reuse arm asks in the other order for the same
    // reason.
    // ポインタの問いをさらにもう一度、上のインデックス更新と下のインベントリ自身の spawn の
    // 間で尋ねる。`status` は最大 `GIT_TIMEOUT_MS` 走り、`untrackedInventory` の
    // `ls-files --others` と `--stage` はこのポインタ「経由で」リポジトリを解決する — なので
    // その窓に入った書き換えが `ok` と認定されていた。再利用分岐は同じ理由で逆の順序で
    // 尋ねる。
    args.onInventoryWindow?.();
    const rewrittenBeforeInventory = untrustedGitfile(tree);
    if (rewrittenBeforeInventory !== null) {
      return unavailable(
        `the base tree's .git pointer was rewritten while it was being ` +
          `certified (${rewrittenBeforeInventory}), so its residue cannot be ` +
          'measured safely and nothing was recorded about it; the next ask ' +
          'rebuilds it, which sweeps the plant. An A/B is not available for ' +
          'this review (this is an infrastructure result, never a finding ' +
          'against the PR)',
      );
    }
    // The execution environment the certified tree would be USED in, asked
    // before the record is written: an ancestor `node_modules` inside the
    // mount outranks the tree's own on npm's PATH and on Node's resolution
    // walk, so certifying here would certify a tree whose commands are the
    // reviewed code's to choose.
    // 認定されたツリーが「使われる」実行環境を、記録を書く前に尋ねる: マウント内の祖先の
    // `node_modules` は npm の PATH と Node の解決走査でツリー自身のものより優先されるので、
    // ここで認定すると、コマンドをレビュー対象コードが選べるツリーを認定することになる。
    const unfencedAfterBuild = unfencedResolutionAncestor(tree);
    if (unfencedAfterBuild !== null) {
      return unavailable(unfencedNote(unfencedAfterBuild));
    }
    // The inventory is taken ONCE, and what it says about itself is ruled on
    // before it becomes a certification: an entry the fence cannot describe
    // — an escaping link to a directory — must not be written into the
    // record as though the pair beside it meant something.
    // インベントリは「1 回だけ」取り、それが自分自身について言うことを、認定になる前に
    // 判定する: フェンスが記述できないエントリ — ツリー外のディレクトリへのリンク — を、
    // 隣の stat の組に意味があるかのように記録へ書いてはならない。
    let built: Record<string, BuiltTreeStat> | null;
    try {
      built = untrackedInventory(tree);
    } catch {
      built = null;
    }
    if (built === null) {
      // The residue walk threw. Every other arm in this module treats "could
      // not enumerate" as a refusal, and this one used to skip the
      // undescribable check AND still return `available: true` — the fence
      // failing open in the one direction it fails closed everywhere else.
      // The throw is reachable from inside the mount: an unreadable
      // subdirectory of a nested repository, or one past the walk's cap, is
      // enough — and the tree it certified could hold exactly the entry the
      // skipped check exists to refuse.
      // 残留物の走査が例外を投げた。このモジュールの他のすべての分岐は「列挙できなかった」を
      // 拒否として扱うのに、ここだけはかつて記述不能チェックを飛ばしたうえで
      // `available: true` を返していた — 他のどこでもフェイルクローズする方向で、フェンスが
      // フェイルオープンしていた。この例外はマウントの中から到達可能である: 入れ子
      // リポジトリの読めないサブディレクトリや、走査の上限を超えるもので十分 — そして
      // 認定されたツリーは、飛ばされたチェックが拒否するために存在するまさにそのエントリを
      // 含みえた。
      return unavailable(
        `the base tree at ${baseSha.slice(0, 9)} was built, but its residue ` +
          'could not be enumerated, so there is nothing to certify it ' +
          'against, and nothing was recorded — no later ask will reuse it. ' +
          'An A/B is not available for ' +
          'this review (this is an infrastructure result, never a finding ' +
          'against the PR)',
      );
    }
    const opaque = undescribableEntry(built);
    if (opaque !== null) {
      return unavailable(undescribableNote(opaque));
    }
    // The host-side record is the whole of the fence. Nothing is written
    // into the tree beside it: an in-tree note would be a host-side write
    // through whatever the reviewed code left at that path for the minutes
    // the containerized build held it — a symlink there makes the write an
    // arbitrary host-file truncate, and a FIFO makes it a hang inside
    // `open(2)` that no surrounding `catch` can reach.
    // ホスト側の記録がフェンスのすべてである。その隣でツリーの中には何も書かない: ツリー内の
    // メモは、コンテナ化されたビルドがそこを保持していた数分間にレビュー対象コードがその
    // パスに残したもの経由の、ホスト側の書き込みになる — そこにシンボリックリンクがあれば
    // 書き込みは任意のホストファイルの切り詰めになり、FIFO があれば周囲のどの `catch` も
    // 届かない `open(2)` 内のハングになる。
    try {
      recordBuiltTree(trustPath, identityMs, tree, {
        baseSha,
        state: 'ok',
        untracked: built,
      });
    } catch {
      // The record could not be written (a full disk, a torn rename). THIS
      // call's answer stands — the build just succeeded in front of us —
      // and later shards decline on the missing record rather than reusing
      // what they cannot verify or discarding what a sibling may be using.
      // 記録を書けなかった（ディスクフル、rename の破損）。「この」呼び出しの答えは
      // 有効である — ビルドは目の前で成功したばかり — そして後の shard は、検証できない
      // ものを再利用したり兄弟が使っているかもしれないものを破棄したりせず、記録の欠如を
      // 理由に辞退する。
    }
    return {
      available: true,
      path: tree,
      baseSha,
      build,
      note:
        `base tree built at ${baseSha.slice(0, 9)} in ${tree}. Run the same input here and in the ` +
        'PR worktree and compare the observed output; a difference is evidence, a ' +
        'reading is not.',
    };
  }
}

// 【補足】yargs のコマンド定義。handler は runBaseTree() の結果を --out（親ディレクトリを
// 作成してから）と stdout に JSON で書き、note を stderr にも出す。例外時は stderr に
// メッセージを出して終了コード 1 にする。
export const baseTreeCommand: CommandModule = {
  command: 'base-tree',
  describe:
    "Build the PR's merge base in a sibling worktree, so a claim about changed " +
    'behaviour can be measured against the code as it stood before',
  builder: (yargs) =>
    yargs
      .option('plan', {
        type: 'string',
        demandOption: true,
        describe: 'The plan report from fetch-pr (it carries `mergeBaseSha`)',
      })
      .option('worktree', {
        type: 'string',
        demandOption: true,
        describe: "The PR's worktree — the base tree is created beside it",
      })
      .option('out', { type: 'string', describe: 'Write the JSON report here' })
      .option('timeout', {
        type: 'number',
        default: 300,
        describe: "Per-command deadline in seconds, as `build-test`'s",
      })
      .option('install', {
        type: 'boolean',
        default: true,
        describe:
          'Run `npm ci` (or `corepack pnpm install` for a pnpm lockfile) ' +
          'first when node_modules is absent',
      }),
  handler: (argv) => {
    const args = argv as unknown as BaseTreeArgs;
    try {
      const report = runBaseTree(args);
      if (args.out) {
        mkdirSync(dirname(resolve(args.out)), { recursive: true });
        writeFileSync(resolve(args.out), JSON.stringify(report, null, 2));
      }
      writeStdoutLine(JSON.stringify(report, null, 2));
      writeStderrLine(`base-tree: ${report.note}`);
    } catch (err) {
      writeStderrLine((err as Error).message);
      process.exitCode = 1;
    }
  },
};
