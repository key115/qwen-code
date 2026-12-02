/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Prebuild: install and compile the review worktree BEFORE any agent runs.
 *
 * The worktree `fetch-pr` builds is a bare checkout. Every agent that decides
 * the right evidence is "run the test" — a chunk agent's probe, a verifier's
 * scratch tree — finds no `node_modules` and no built sibling `dist`, and a
 * full install plus the prerequisite builds does not fit inside an agent's
 * tool budget. So each of them burned its budget on a doomed install and the
 * round downgraded to a read-only audit with a "tool budget reached"
 * disclosure (issue #10108: PR #9729 rounds 13 and 15, PR #9940's own review,
 * which could not run the very tests that PR added).
 *
 * This module is NOT a second install path. It calls Agent 7's own
 * `build-test` — `runBuildTest` with `--install --build-only` — so the tree is
 * installed and its scoped closure compiled by exactly the command, sandbox
 * policy, environment and toolchain adapter Agent 7 would run minutes later,
 * with one difference: it runs here, on the orchestrator's clock, with a
 * budget sized to a workflow step instead of a shell tool call. Agent 7 then
 * finds npm's completeness marker, so its own install phase is a no-op, and
 * a probe started before Agent 7 finishes has an installed tree to run in —
 * with one window to respect: its build phase recompiles the closure
 * regardless, and the per-package build script pre-cleans `dist` before each
 * recompile, so between the pre-clean and `tsc` finishing, a probe that
 * imports a rebuilding sibling resolves against a missing or partial `dist`.
 * A probe overlapping Agent 7's build must target workspaces outside that
 * build closure; the win is the install and the probes, not a skipped build.
 * Nothing about what runs, or as whom, or with which environment, is decided
 * here — only WHEN.
 *
 * Opt-in by environment ({@link PREBUILD_ENV}), because a local review must
 * not pay a multi-minute blocking prefix nobody asked for — the SKILL's "do
 * not install here" rule stands for the interactive case, and CI's review
 * workflow sets the variable on its `Run review` step. The variable alone is
 * not sufficient: the prebuild runs inside `fetch-pr` — one shell-tool call —
 * and a call whose session default cannot carry the budget dies mid-install,
 * killing the whole review. CI welds a covering session default into the
 * agent home's settings where it welds the variable; a local run has
 * neither, so a local opt-in warns and skips ({@link prebuildCovered})
 * instead of dying. As with `QWEN_REVIEW_SANDBOX`, a value sourced from a
 * `.env` file is ignored: the reviewed repository's own `.qwen/.env` reaches
 * `process.env`, and what a PR can toggle about its own review is the
 * operator's decision, not the PR's.
 *
 * Fail-open by contract. Whatever the prebuild could not do, Agent 7's
 * `build-test` does on its own path exactly as before this module existed:
 * the install gate it reads is npm's own marker, written only by a complete
 * `npm ci`, so a prebuild that timed out, failed, or never ran leaves Agent 7
 * the bare tree it always had. The outcome is recorded as data in the fetch
 * report (`dependencies`) — never a finding, never a throw.
 */
// 各担当者が作業を始める前に、レビュー用ワークツリーのインストールとコンパイルを済ませる。
// fetch-pr が作るチェックアウトには node_modules や兄弟パッケージの dist がなく、担当者がテストで確認しようとしても、インストールと前提ビルドがツールの時間枠に収まらなかった。
// 各担当者は失敗するインストールに時間を使い切り、読み取りだけの監査としてツール上限を報告していた（#10108。
// PR #9729 の第 13・15 ラウンド、追加したテスト自体を実行できなかった PR #9940 など）。
// 事前ビルドは担当者 7 と同じ build-test、すなわち runBuildTest の --install --build-only を呼び、コマンド、隔離方針、環境、ツールチェーンは同じまま、実行時点と時間枠だけをワークフローステップに合わせる。
// 後の担当者 7 は npm の完了マーカーを見てインストールを省ける。
// ほかの検査も準備済みのツリーを使えるが、担当者 7 のビルドは対象を再コンパイルする。
// 各パッケージはその前に dist を消すので、削除から tsc 完了までの間に同じ対象を読むと dist がないか不完全になる。
// 並行する検査はそのビルド範囲外を対象にする。
// 短縮できるのはインストールと検査の準備であり、再ビルドは省かれない。
// 対話的なローカルレビューに数分の待ちを強いないため、環境変数 PREBUILD_ENV で明示的に有効化し、CI は Run review ステップに設定する。
// fetch-pr は 1 回のシェルツール呼び出しなので、セッションの既定の期限が短いとインストール中にレビュー全体が停止する。
// CI はエージェントホームに必要な期限も設定する。
// ローカルで変数だけ指定した場合は prebuildCovered が警告して省く。
// QWEN_REVIEW_SANDBOX と同様、レビュー対象の .qwen/.env などのファイル由来の値は無視し、対象 PR の判断で有効化させない。
// 事前ビルドが時間切れ、失敗、未実行でもレビューは続く。
// 完全な npm ci でだけ書かれるマーカーで担当者 7 が従来どおりインストールを判断し、結果は取得レポートの dependencies にデータとして記録する。
// レビューの指摘や例外にはしない。
//
// 【補足】このファイルの役割: CI でのレビュー時に、レビュー対象のワークツリーへ依存関係のインストールとビルドを
// 先に済ませておく「事前ビルド」機能。
// - 呼び出し元: commands/review/fetch-pr.ts（prebuildRequested() && prebuildCovered() のときだけ prebuildWorktree() を実行）。
// - 実処理は ../build-test.ts の runBuildTest に委譲する（この部分は「いつ実行するか」だけを決める）。
// - 「担当者 7（Agent 7）」は /review スキルでビルドとテストを担当するサブエージェント。
// 定数群（PREBUILD_*）は CI ワークフロー側の期限設定と対応しており、値を変えるとワークフローのテストにも影響する。

import { writeFileSync } from 'node:fs';
import { isFileSourcedEnvKey } from '../../../config/environment.js';
import { loadSettings } from '../../../config/settings.js';
import { runBuildTest, type BuildTestReport } from '../build-test.js';
import { npmInstallComplete } from './npm-toolchain.js';

/**
 * Set to `1` to run the prebuild — the ONLY accepted value: the workflow's
 * cover gate compares the same literal, and a second grammar (`true`) would
 * run the prebuild without the session-shell cover welded for `1`. CI's
 * review workflow sets it on the `Run review` step;
 * `scripts/tests/qwen-pr-review-workflow.test.js` pins the workflow literal
 * against this constant.
 */
// 事前ビルドを実行する値は 1 のみ。
// ワークフローがシェルの期限を確保するときも同じ値と比較するので、true なども許可すると期限の設定なしでビルドが始まる。
// CI では Run review ステップに設定し、scripts/tests/qwen-pr-review-workflow.test.js がワークフローのリテラルとこの定数の一致を確かめる。
export const PREBUILD_ENV = 'QWEN_REVIEW_PREBUILD';

/**
 * Whole-call budget for the prebuild, in seconds.
 *
 * Sized to a workflow step, not a tool call: `build-test`'s default budget is
 * what a 600s shell tool leaves usable, which is the ceiling this module
 * exists to escape. Thirty minutes is one sixth of the default review timeout
 * (180 minutes in `qwen-code-pr-review.yml`) and several times the measured
 * cost — the persistent pool installs and builds this repository in about
 * four minutes, a hosted runner in about five. The budget only ever matters
 * when something hangs, and then it bounds the loss instead of the review's
 * own deadline doing so.
 */
// 事前ビルド全体の時間枠（秒）。
// シェルツールの 600 秒以内で使える時間を基にした build-test の既定値を超え、ワークフローのステップに合わせる。
// 30 分は qwen-code-pr-review.yml の既定のレビュー期限 180 分の 6 分の 1 で、常設ランナーの実測約 4 分、ホスト型ランナーの約 5 分より十分に長い。
// 処理が停止した場合に、レビュー全体の期限より早く損失を抑えるための上限である。
export const PREBUILD_BUDGET_S = 1800;

/**
 * Headroom the session-shell cover must carry ON TOP of the budget, in
 * seconds. The cover clock starts when the `fetch-pr` call spawns; the
 * budget clock starts only when the prebuild enters `runBuildTest`. Between
 * them sits the fetch prefix — PR-ref fetch, `gh` metadata, merge-base/base
 * fetch, diff capture, plan write — and after it the report rewrite and the
 * session-ledger append. A cover exactly equal to the budget therefore
 * expires first in the very hang case the budget exists for: `fetch-pr`
 * dies before it can record the outcome, and the fail-open contract breaks.
 * The same timer-vs-budget skew `BUILD_TEST_BUDGET_HEADROOM_S` exists for,
 * sized to the fetch prefix. Stays below the attempt's GNU timeout: budgets
 * floor at 90 minutes (`halve_budget_floor` in the review workflow) and the
 * budget gate refuses the opt-in under anything that cannot carry both.
 */
// セッションシェルの期限に、事前ビルドの時間枠に加えて持たせる余裕（秒）。
// シェルの時計は fetch-pr の起動時、ビルドの時計は runBuildTest の開始時に動く。
// その前には PR の ref の取得、gh でのメタデータ取得、共通祖先とベースの取得、差分の保存、計画の書き込みがあり、後にはレポート更新とセッション台帳への追記もある。
// 両者の期限が同じなら、まさに処理が停止した際に fetch-pr が結果を記録する前に終了し、失敗時もレビューを続ける契約を守れない。
// BUILD_TEST_BUDGET_HEADROOM_S と同じ考えで取得の準備時間を見込む。
// レビューの halve_budget_floor により試行予算の下限は 90 分で、両方を収められない場合は有効化を認めないため、試行の GNU timeout より内側に収まる。
export const PREBUILD_COVER_HEADROOM_S = 600;

/**
 * The session-shell default a run must have before the prebuild may start:
 * the budget plus the cover headroom, in milliseconds. CI's review workflow
 * welds exactly this into the agent home's settings; nothing does locally.
 */
// 事前ビルドを開始するのに必要なセッションシェルの既定期限。
// ビルドの時間枠と前後の余裕の合計をミリ秒で表す。
// CI のレビューワークフローはその値をエージェントホームに書くが、ローカルでは自動設定しない。
export const PREBUILD_COVER_MS =
  (PREBUILD_BUDGET_S + PREBUILD_COVER_HEADROOM_S) * 1000;

/**
 * Minimum remainder the attempt budget keeps for the fetch prefix and the
 * review itself when the prebuild is on, in seconds. The workflow's budget
 * gate refuses the opt-in when the effective attempt budget minus the
 * deadline reserve cannot carry `PREBUILD_BUDGET_S` plus this: worst case
 * the prebuild consumes its whole budget (the hang it exists to bound), and
 * an attempt that cannot then still run a review dies mid-`npm ci` — GNU
 * timeout, `OUTCOME='timeout'`, no retry — instead of degrading to the
 * pre-prebuild flow. Sized to the smallest measured end-to-end review (~30
 * minutes on a micro diff), which is also what the 90-minute halving floor
 * leaves exactly enough of.
 */
// 事前ビルドを有効にしたとき、取得の前処理とレビュー本体に残す試行時間の下限（秒）。
// 締め処理用の予約分を引いた試行予算が PREBUILD_BUDGET_S とこの下限を収められなければ、ワークフローは事前ビルドを許可しない。
// 最悪の場合ビルドが時間枠を使い切る。
// それでもレビューの時間を残せないと、従来の経路に戻る前に npm ci の途中で GNU timeout により終了し、OUTCOME='timeout' で再試行もない。
// 小さな差分で測った最短の一連のレビュー約 30 分を基準にしており、半減時の下限 90 分でもちょうど確保できる。
export const PREBUILD_ATTEMPT_MARGIN_S = 1800;

/**
 * Per-command deadline for the prebuild, in seconds. Twenty minutes: the
 * install is the longest single command, and it must not be cut short by a
 * deadline sized to a tool call — a timed-out `npm ci` leaves a partial tree
 * that `build-test` removes, which is the bare tree Agent 7 always had.
 */
// 事前ビルドの個別コマンドの期限（秒）。
// 20 分とする。
// 最も時間のかかるインストールをツール呼び出し用の短い期限で途中停止すると、npm ci の未完了のツリーを build-test が削除し、担当者 7 には以前と同じ未準備のツリーしか残らない。
export const PREBUILD_COMMAND_TIMEOUT_S = 1200;

/** What the prebuild did to the worktree — the fetch report's `dependencies`. */
// 事前ビルドがワークツリーに対して行った処理。
// 取得レポートの dependencies に記録する。
export interface WorktreeDependencies {
  /**
   * npm's completeness marker is present: the worktree holds a complete
   * `node_modules`, and Agent 7's install phase is a no-op.
   */
  // npm の完了マーカーが存在し、ワークツリーに完全な node_modules がある。
  // 担当者 7 によるインストールは不要。
  installed: boolean;
  /**
   * `build-test` reported the install and the scoped build closure green,
   * with nothing cut short by the budget: the sibling `dist` outputs a probe
   * resolves against are compiled from THIS tree.
   */
  // build-test によるインストールと対象範囲のビルドが成功し、時間枠による打ち切りもない。
  // 検査が読み込む兄弟パッケージの dist はこのツリーからコンパイルされたもの。
  built: boolean;
  /**
   * Why the run did what it did, in one line — `build-test`'s own note, or
   * the error when the call could not complete. Empty on a clean run.
   */
  // 実行の経緯を示す 1 行。
  // build-test 自身の注記、または呼び出しを完了できなかったときのエラー。
  // 問題がない場合は空。
  note: string;
  /**
   * `build-test`'s full report for this run — the same shape Agent 7 writes,
   * so a reader diagnosing a failed prebuild reads one format. Null when the
   * report could not be written (the outcome above still stands).
   */
  // 今回の build-test の全レポート。
  // 担当者 7 が書くものと同じ形式なので、調査する側は 1 つの形式を読めばよい。
  // 書き込めなければ null だが、上で記録する結果は有効。
  report: string | null;
  durationMs: number;
}

/**
 * Whether this run asked for the prebuild.
 *
 * Only a real process variable counts — a switch a repository can flip
 * about its own review belongs to the operator — and the property holds in
 * two tiers. The closing tier is the loader's: `QWEN_REVIEW_PREBUILD` sits
 * in `PROJECT_ENV_HARDCODED_EXCLUSIONS`, so a project `.env` (the reviewed
 * checkout's `.qwen/.env` included) never writes the key into the
 * environment at all — necessary, because the registry consulted below is
 * per-process, and a CHILD process inherits a value with no provenance
 * attached. The check here stays as defence in depth for values this
 * process's own loader sourced from a user-scope file. Injected so a test
 * can pin the refusal without a `.env` on disk deciding the outcome.
 */
// 今回の実行で事前ビルドが要求されたか。
// リポジトリ自身のレビュー方針は利用者が決めるため、実際のプロセス環境からの指定だけを認め、2 段階で守る。
// まずローダーの PROJECT_ENV_HARDCODED_EXCLUSIONS に QWEN_REVIEW_PREBUILD を含め、レビュー対象の .qwen/.env を含むプロジェクトの .env が環境変数に書き込まないようにする。
// 下の登録情報はプロセスごとで、子に継承した値には出所が付かないためである。
// さらにこのプロセス自身がユーザー向け設定ファイルから読んだ値はここでも除外する。
// ディスクの .env の有無に依存せず検証できるよう、判定関数を外部から渡せる。
// 【補足】`env: NodeJS.ProcessEnv = process.env` はデフォルト引数。テストでは偽の env と判定関数を渡して挙動を固定できる
// （依存性注入。Java ならコンストラクタ注入やモックで行うところ）。`?.trim()` で未設定なら undefined となり比較は false。
export function prebuildRequested(
  env: NodeJS.ProcessEnv = process.env,
  fileSourced: (key: string) => boolean = isFileSourcedEnvKey,
): boolean {
  return env[PREBUILD_ENV]?.trim() === '1' && !fileSourced(PREBUILD_ENV);
}

/**
 * Whether the session shell default in force can carry the prebuild.
 *
 * The prebuild runs inside `fetch-pr` — one shell-tool call in the caller's
 * session — and that call's timer is the session default: per-call timeout
 * (the skill welds none on `fetch-pr`), then `tools.shell.defaultTimeoutMs`,
 * then the 120000ms built-in (`shell.ts`). CI's review workflow welds the
 * cover where it welds the opt-in; a local run has only the built-in, far
 * below the budget, and a prebuild started under it dies mid-install with
 * the whole `fetch-pr` call — the fail-open path never gets to record
 * anything.
 *
 * The gate reads BOTH settings merges, because the timer arms one and the
 * cover is welded where the other reads. Operator-controlled scopes only
 * (`skipWorkspaceSettings`): a repository must not GRANT its own review's
 * cover through `.qwen/settings.json`. And the full merge the shell tool
 * actually applies, where Workspace overrides User: a checkout carrying a
 * below-cover workspace value would otherwise REVOKE the welded cover under
 * the timer while this gate still certifies it. Both reads apply the
 * runtime gate `Config` applies to the value: only in-range integers reach
 * the shell tool, anything else falls back to the built-in.
 */
// 実際に適用されるセッションシェルの既定期限が、事前ビルドを収められるかを判定する。
// 事前ビルドは fetch-pr を起動する 1 回のシェルツール内で実行される。
// shell.ts の優先順は個別指定、tools.shell.defaultTimeoutMs、組み込みの 120000 ms で、スキルは fetch-pr に個別指定を付けない。
// CI は有効化と同時に適切な期限も設定するが、ローカルの既定値のままではインストール中に呼び出し全体が停止し、継続のための結果を記録できない。
// 管理者設定のみの統合結果（skipWorkspaceSettings）と、シェルが実際に使う、Workspace が User に優先する全体の統合結果を両方調べる。
// これにより .qwen/settings.json でリポジトリ自身が許可を出すことも、設定済みの時間を短縮して判定と実際のタイマーが食い違うことも防ぐ。
// 両方に Config と同じ実行時の条件を適用し、範囲内の整数以外は組み込みの既定値を使う。
// 【補足】判定手順:
//   1. 管理者スコープのみ（ワークスペース設定を除外）と、全スコープ統合の 2 通りで tools.shell.defaultTimeoutMs を読む。
//   2. それぞれが「0（無期限）または PREBUILD_COVER_MS 以上の 32bit 範囲の整数」かを確認する。
//   3. 両方満たすときだけ true。設定の読み込み自体が失敗したら false（事前ビルドを省くだけで、レビューは続行）。
export function prebuildCovered(): boolean {
  let opOnly: unknown;
  let full: unknown;
  try {
    opOnly = loadSettings(undefined, { skipWorkspaceSettings: true }).merged
      .tools?.shell?.defaultTimeoutMs;
    full = loadSettings(undefined).merged.tools?.shell?.defaultTimeoutMs;
  } catch {
    // An unreadable settings file ends the review nowhere else this early;
    // it must not end it here either. No readable cover, no prebuild.
    // 読み取れない設定ファイルがあっても、通常この段階でレビューは終了しない。
    // ここでも終了させず、有効な期限を確認できない場合は事前ビルドを省く。
    return false;
  }
  // 【補足】covers は設定値が「事前ビルドを収められる期限」かを判定するアロー関数。
  // 2_147_483_647 は 32bit 符号付き整数の最大値。packages/core/src/config/config.ts が shellDefaultTimeoutMs に
  // 適用する範囲検査と同じ条件で、範囲外の値はシェルツールに届かず組み込みの既定値になるため、ここでも同じ規則で判定する。
  const covers = (raw: unknown): boolean =>
    typeof raw === 'number' &&
    Number.isInteger(raw) &&
    raw >= 0 &&
    raw <= 2_147_483_647 &&
    // 0 is the settings-level disable-the-timer sentinel (shell.ts): a
    // call with no deadline at all carries any budget.
    // 設定の 0 はタイマー無効を示す値（shell.ts）。
    // 期限のない呼び出しにはどの時間枠も収まる。
    (raw === 0 || raw >= PREBUILD_COVER_MS);
  return covers(opOnly) && covers(full);
}

export interface PrebuildArgs {
  /** The fetch report just written — `build-test` reads its file list. */
  // 直前に書かれた取得レポート。
  // build-test はここからファイル一覧を読む。
  plan: string;
  /** The review worktree to install and build in. */
  // インストールとビルドを行うレビュー用ワークツリー。
  worktree: string;
  /** Where to write `build-test`'s report for this run. */
  // 今回の build-test のレポートを書き出す場所。
  report: string;
  /** Test seam: the build step. Production runs the real `runBuildTest`. */
  // テストで差し替えるビルド工程。
  // 本番では実際の runBuildTest を使う。
  run?: (args: Parameters<typeof runBuildTest>[0]) => BuildTestReport;
  /** Test seam: the clock. */
  // テストで差し替える時計。
  now?: () => number;
}

/**
 * Install and build the worktree through Agent 7's `build-test`, and say
 * what happened. Never throws: a prebuild that could not complete is the
 * pre-prebuild status quo with a reason attached, and a fetch that built a
 * perfectly good worktree must not die on it.
 */
// 担当者 7 の build-test を通してワークツリーをインストール・ビルドし、結果を伝える。
// 事前ビルドを完了できなくても、理由付きで以前と同じ準備状態に戻るだけなので例外を送出しない。
// 正常にワークツリーを作れた取得処理まで失敗させない。
// 【補足】処理の流れ:
//   1. run（既定は runBuildTest）を install + buildOnly で同期実行する。
//   2. 返ったレポートを JSON ファイルに書く（失敗しても無視）。run が例外を投げたら note に理由を残す。
//   3. installed はレポートではなく、ワークツリー上の npm 完了マーカーの有無（npmInstallComplete）で判定する。
//   4. built は「成功・npm ツールチェーン・ビルドを 1 件以上実行・未ビルドなし」をすべて満たすときだけ true。
// 戻り値は fetch-pr.ts の取得レポートの dependencies フィールドにそのまま入る。
export function prebuildWorktree(args: PrebuildArgs): WorktreeDependencies {
  const now = args.now ?? Date.now;
  const run = args.run ?? runBuildTest;
  const start = now();
  let report: BuildTestReport | null = null;
  let reportPath: string | null = null;
  let note: string;
  try {
    report = run({
      plan: args.plan,
      worktree: args.worktree,
      out: args.report,
      timeout: PREBUILD_COMMAND_TIMEOUT_S,
      budget: PREBUILD_BUDGET_S,
      install: true,
      // The tests are Agent 7's to run, against its own deadline and with
      // its own resume chain; what every other agent needs from this call is
      // an installed tree and a compiled closure.
      // テストは担当者 7 が独自の期限と再開処理で実行する。
      // 他の担当者がこの呼び出しに必要としているのはインストール済みのツリーと、対象とその依存関係のコンパイル済み出力である。
      buildOnly: true,
    });
    note = report.note;
    try {
      writeFileSync(args.report, JSON.stringify(report, null, 2));
      reportPath = args.report;
    } catch {
      // The report file is a convenience for whoever reads the fetch report
      // next; the outcome below is measured off the tree and the returned
      // report, not off this write.
      // レポートファイルは、次に取得レポートを読む人の便宜のために書く。
      // 下で記録する結果は、この書き込みの成否ではなくツリーと戻り値のレポートから判断する。
    }
  } catch (err) {
    // `runBuildTest` throws on an unreadable or malformed plan — the file
    // this command wrote a moment ago — and on a refused continuation. Both
    // are infrastructure results: record them, and let Agent 7 take its own
    // path as before.
    // runBuildTest は、直前にこのコマンドが作った計画が読めない、形式が壊れている、または継続が拒否された場合に例外を送出する。
    // いずれも環境または実行基盤の結果として記録し、担当者 7 は従来どおり独自の経路で処理する。
    note = `prebuild did not run: ${(err as Error).message}`;
  }
  // 【補足】ここまでで run の成否にかかわらず note が確定している（TypeScript の確定代入解析により、
  // try と catch の両方で代入されていることがコンパイル時に検証される）。
  const installed = npmInstallComplete(args.worktree);
  // The same rule `base-tree` applies to the merge-base tree: `ok: true` is
  // not a compiled closure — an `unsupported` hand-off and an npm scope with
  // nothing to build both return it with zero build commands run, and
  // `notBuilt` names what a truncated budget never compiled. A probe against
  // packages that were never built manufactures resolution failures that
  // read as defects in the diff.
  // base-tree が共通祖先のツリーに適用するのと同じ規則。
  // ok: true だけでは対象範囲のコンパイルが済んだとはいえない。
  // unsupported での引き継ぎやビルド対象のない npm のスコープでも、コマンドを実行せず true が返る。
  // 予算で打ち切られた未ビルドの対象は notBuilt に出る。
  // 未ビルドのパッケージを検査すれば、差分の不具合に見える解決エラーを作り出してしまう。
  const built =
    report !== null &&
    report.ok &&
    report.toolchain === 'npm' &&
    report.build.length > 0 &&
    (report.notBuilt?.length ?? 0) === 0;
  return {
    installed,
    built,
    note,
    report: reportPath,
    durationMs: Math.max(0, now() - start),
  };
}
