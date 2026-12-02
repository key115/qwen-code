/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review test-delta`: rerun the PR side's FAILED test commands on the
// base tree, and report the failing-file sets' difference — so "pre-existing"
// becomes a measurement instead of a judgment.
//
// Agent 7's brief has always said: correlate each failure with the diff — a
// failure in a file the PR changed is a Critical, one in a file it did not
// touch is pre-existing. That is a judgment by PATH, and it is the weakest kind
// of evidence this pipeline still leans on. It misclassifies in both
// directions: an environment-sensitive test fails in a file the PR happens to
// touch (filed as a Critical it did not cause), and a PR breaks a test in a
// file it never touched (waved through as pre-existing — the exact failure
// shape `base-tree` exists to catch).
//
// With a built base tree the question is decidable: run the SAME command there.
// A failure that reproduces on base predates the PR, whatever file it lives in.
// A failure only the PR side shows is the PR's — same caveat.
//
// Two disciplines, both measured on live maintainer verification runs:
//
//   - **Compare failing FILE SETS, not counts.** A flaky suite fails different
//     TESTS on two runs of the same tree (observed live: the same branch's
//     AuthDialog failures changed names between runs), so absolute counts are
//     noise. The failing-file set is stable enough to diff, and an EMPTY
//     net-new set is the strongest "pre-existing" statement available.
//   - **Only failed commands are rerun.** A green PR-side suite has nothing to
//     attribute, and base's suite was green before the PR existed — running it
//     would measure nothing about the diff. The base run costs exactly one run
//     per PR-side failure.
//
// The PR side's failing files are parsed from the build-test report's already
// captured output, not from a rerun — the report is the record of what
// actually failed, and `trimOutput` keeps the failure section (the tail) plus
// rescued summary lines. A file this cannot parse is disclosed, never guessed.
//
// 日本語
// `qwen review test-delta`: PR 側で「失敗した」テストコマンドだけをベースツリーで再実行し、失敗ファイル集合の差を報告する。
// これで「以前からの失敗（pre-existing）」かどうかが、判断ではなく実測になる。
//
// エージェント 7（Agent 7）の指示書は一貫して「各失敗を差分と対応させよ — PR が変更したファイルでの失敗は Critical、
// 触れていないファイルでの失敗は既存」と述べてきた。これは「パス」による判断であり、このパイプラインがいまだに頼っている
// 最も弱い種類の根拠である。誤分類は両方向に起きる: 環境に敏感なテストがたまたま PR の変更ファイルで失敗する
// （PR が原因でない Critical にされる）一方、PR が触れていないファイルのテストを壊す（既存として素通りする — まさに
// `base-tree` が捕まえるために存在する失敗の形）。
//
// ビルド済みのベースツリーがあればこの問いは決着できる: そこで「同じ」コマンドを走らせればよい。ベースでも再現する失敗は、
// どのファイルにあっても PR より前からある。PR 側でだけ出る失敗は PR のもの — 同じ但し書き付きで。
//
// 実際のメンテナーの検証実行で測定した 2 つの規律:
//   - **件数ではなく失敗「ファイル集合」を比べる。** 不安定（flaky）なスイートは同じツリーの 2 回の実行で異なる「テスト」が
//     失敗する（実観測: 同じブランチの AuthDialog の失敗は実行間で名前が変わった）ので、絶対的な件数は雑音である。
//     失敗ファイル集合は差分を取れるほど安定しており、「新規（net-new）」集合が空であることは「既存」を示す最も強い根拠になる。
//   - **再実行するのは失敗したコマンドだけ。** PR 側で成功したスイートには帰属させるものが無く、ベースのスイートは PR が
//     存在する前から成功していた — 走らせても差分について何も測れない。ベース側の費用は PR 側の失敗 1 件につきちょうど 1 回。
//
// PR 側の失敗ファイルは再実行ではなく、build-test レポートが既に保存した出力から解析する — レポートは実際に何が失敗したかの
// 記録であり、`trimOutput` は失敗の節（末尾）と救い出した要約行を残す。解析できないファイルは推測せず、明示する。

// 【補足】このファイルの役割: `qwen review test-delta` サブコマンドの実装。
// packages/cli/src/commands/review.ts で testDeltaCommand として yargs に登録され、
// review スキル（packages/core/src/skills/bundled/review/SKILL.md）の手順から呼ばれる。
// 入力は build-test（./build-test.ts）が書いた JSON レポートと、base-tree（./base-tree.ts）が
// 用意したビルド済みベースツリー。PR 側で失敗したテストコマンドだけをベースで再実行し、
// 失敗ファイル集合の差（netNew = PR 起因 / shared = 既存）を JSON で出力する。
// コマンド実行そのものは build-test の run()（runCommand）に委ね、サンドボックス
// （コンテナ / microVM）の判定は ./lib/sandboxed-exec.ts に集約されている。

import type { CommandModule } from 'yargs';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  run as runCommand,
  type BuildTestReport,
  type CommandResult,
  type MicrovmBuildSession,
} from './build-test.js';
import {
  closeGuestSessionSync,
  describeExecutionBoundary,
  mountRootFor,
  refuseUnsandboxedPhase,
  sandboxPolicy,
  sandboxVerdict,
  trustInputFromPlan,
  type ReviewExecutionBoundary,
} from './lib/sandboxed-exec.js';
import { failingFilesOf } from './lib/failing-files.js';
import {
  foundNoTests,
  lockfileInstaller,
  TEST_COMMAND_RE,
} from './lib/npm-toolchain.js';

/**
 * The exact shapes `build-test` emits for a test command — and the only ones
 * this command will hand to a shell.
 *
 * The report is a FILE this reads and then executes from, with `shell: true`,
 * in the base worktree. Nothing else re-executes a string it read back off
 * disk except `build-test --resume`, and both gates are the SAME imported
 * predicate, defined beside the emitter (`testCommand` in npm-toolchain):
 * two byte-identical copies once guarded the two re-execution sites, and a
 * grammar change applied to one would have silently diverged them — this
 * file skipping a valid stored command (the under-measurement direction this
 * command exists to avoid) while the other kept accepting it. The workspace
 * token is a directory, and a directory is a name a pull request can choose:
 * `packages/x";curl …|sh;"` is a legal path in git and on Linux, and it
 * round-trips through the report into a shell.
 *
 * Restricting to the emitter's own grammar costs nothing real — `build-test`
 * produces `npm test`, `npm test --workspace="<dir>"` and the related run
 * (`npm exec … -- vitest related --run "<path>"…`), all matched — and
 * anything outside it is skipped and disclosed rather than run, which is
 * the same treatment every other thing this command cannot do gets.
 *
 * 日本語
 * build-test がテストコマンドとして出力する正確な形であり、このコマンドがシェルに渡す唯一の形。
 *
 * レポートはこのコマンドが読み込んでから、ベース作業ツリーで `shell: true` で実行する「ファイル」である。
 * ディスクから読み戻した文字列を再実行するのは他には `build-test --resume` だけで、両者のゲートは
 * 出力元の隣（npm-toolchain の `testCommand`）に定義された同一の述語を import している。
 * かつては 2 か所の再実行箇所をバイト単位で同一の 2 つのコピーが守っており、片方だけ文法を変えると
 * 黙ってずれてしまう恐れがあった（このファイルが正当な保存済みコマンドをスキップする＝本コマンドが
 * 避けたい「測定不足」の方向へ、もう片方は受け入れ続ける）。ワークスペースのトークンはディレクトリ名であり、
 * ディレクトリ名は PR が自由に選べる: `packages/x";curl …|sh;"` は git でも Linux でも合法なパスで、
 * レポートを経由してシェルにそのまま届く（コマンドインジェクション）。
 *
 * 出力元自身の文法に限定しても実害はない。build-test が生成するのは `npm test`、
 * `npm test --workspace="<dir>"`、related 実行（`npm exec … -- vitest related --run "<path>"…`）で、
 * いずれも一致する。それ以外は実行せずスキップして明示する。これはこのコマンドが実行できない
 * 他のあらゆるものと同じ扱いである。
 *
 * 【補足】セキュリティ上の要点: レポート JSON は信頼できない PR 由来の文字列を含み得るため、
 * 「許可された文法に一致するものだけをシェルへ渡す」許可リスト方式（allowlist）にしている。
 */
const RERUNNABLE_COMMAND_RE = TEST_COMMAND_RE;

/** `trimOutput`'s own marker — the one signal that a stored output is partial. */
// 保存済み出力が一部だけだと分かる唯一の印である trimOutput 自身のマーカー。
const TRIM_MARKER_RE = /\.\.\. \[\d+ characters omitted/;

// The failing-file parser lives in lib/ because build-test needs it too: the
// PR side has to be measured off its UNTRIMMED output, at capture time.
// Re-exported here for the callers (and tests) that have always found it here.
// PR側の失敗は取得時に省略前の出力から測る必要があり build-test も使うので、失敗ファイルのパーサーを lib/ に置く。
// 以前からこの場所を利用している呼び出し側とテストのために再エクスポートする。
export { failingFilesOf, relativeToRoot } from './lib/failing-files.js';

/** One rerun: the same command, in the base tree. */
// 同じコマンドをベースツリーで1回再実行した結果。
export interface DeltaEntry {
  command: string;
  /** Failing test files parsed from the PR-side report's captured output. */
  // PR側のレポートが保存した出力から読み取った失敗テストファイル。
  prFailingFiles: string[];
  /** Failing test files from the base-side rerun. */
  // ベース側の再実行で失敗したテストファイル。
  baseFailingFiles: string[];
  /** Failing on the PR side only — the PR's own, by measurement. */
  // 実測上PR側だけで失敗したファイル。
  // PRによる失敗。
  netNew: string[];
  /** Failing on BOTH sides — pre-existing, whatever file the diff touches. */
  // 両側で失敗したファイル。
  // 差分がどのファイルを変更したかにかかわらず既存の失敗。
  shared: string[];
  base: CommandResult;
  /**
   * True when the PR side named no parseable failing file although the
   * command failed — the delta for this command proves nothing, and the
   * path-based judgment stays in force. Disclosed, never silently dropped.
   */
  // コマンドは失敗したがPR側で解析可能な失敗ファイルが一つも示されなかったとき真。
  // このコマンドの差だけでは何も証明できず、パスに基づく判断が残る。
  // 黙って省かずに明示する。
  unparsed: boolean;
  /**
   * True when the PR side had to be re-parsed out of the TRIMMED stored
   * output — the report carried no capture-time `failingFiles` (or a
   * malformed one) AND the trim marker is present. A report whose set was
   * measured before the trim never sets this. When it is set, the loss cuts
   * BOTH ways: a missing file understates `shared` when base fails it too,
   * and understates `netNew` — the direction that loses a failure the PR
   * caused — when only the PR side does.
   */
  // PR側を省略済みの保存出力から解析し直した場合に真。
  // 取得時の failingFiles がないか不正で、省略マーカーがあるときに該当する。
  // 省略前に集合を測定してあれば設定しない。
  // 失われる影響は両方向にあり、ベースでも失敗したファイルなら shared が減り、PR側だけの失敗なら netNew が減って今回の変更が起こした失敗を落とし得る。
  prTruncated: boolean;
}

export interface TestDeltaReport {
  entries: DeltaEntry[];
  /** Union across entries, deduplicated. */
  // 各項目をまとめ、重複を除いた集合。
  netNew: string[];
  shared: string[];
  /**
   * Commands the whole-command budget could not fit — their failures stay
   * unattributed. A STRUCTURED field, not prose only: `mutants.skippedForBudget`
   * and `hunks.skippedForBudget` are what Agent 7's brief teaches a reader to
   * check, and an equivalent discoverable only by substring-matching `note` is
   * the silent cap the same brief rules out.
   */
  // 全体の時間予算に収まらず実行できなかったコマンド。
  // その失敗の原因は未特定のまま。
  // 文章だけでなく「構造化した」項目にする: エージェント 7 の指示書は読み手に mutants.skippedForBudget や
  // hunks.skippedForBudget を確認するよう教えており、note の部分文字列一致でしか見つからない同等の情報は、
  // 同じ指示書が禁じている「黙った上限（silent cap）」になってしまう。
  skippedForBudget: string[];
  note: string;
  /** Structured execution boundary metadata for the base-side rerun phase. */
  // ベース側の再実行に使った実行境界を示す構造化メタデータ。
  executionBoundary?: ReviewExecutionBoundary;
}

export interface TestDeltaArgs {
  report: string;
  baseline: string;
  /** Optional fetch-pr / capture-local plan file for tiered trust classification. */
  // 信頼レベルの分類に使う任意の fetch-pr または capture-local の計画ファイル。
  plan?: string;
  out?: string;
  /**
   * The PR worktree the report's failures were produced in — its root is
   * stripped so both sides compare as repo-relative paths. Named for yargs'
   * camel-cased `--pr-worktree`; a field named for the flag itself would read
   * `undefined` on every real invocation.
   */
  // レポートの失敗を取得したPR作業ツリー。
  // 両側のパスをリポジトリ相対にして比べるためルート部分を取り除く。
  // yargs が --pr-worktree をキャメルケースに変えた名前に合わせる。
  // フラグ名のままの項目では実際のすべての呼び出しで undefined になる。
  prWorktree?: string;
  timeout: number;
  /** Test seam — production spawns the real command. */
  // テストから実行処理を差し替えるための箇所。
  // 本番は実際のコマンドを起動する。
  exec?: (command: string, cwd: string, timeoutMs: number) => BaseRunResult;
  /**
   * Containment gate, injectable for the same reason `exec` is: it resolves
   * the operator's OWN policy from settings and environment, so without a seam
   * every test in this file changes its answer on a machine where the operator
   * opted into `required` — 21 of 31 of them, measured. Tests that are about
   * delta arithmetic pass a gate that never refuses; the one test that is
   * about the gate drives the real chain.
   */
  // exec と同じ理由で実行環境を制限する判定も差し替え可能にする。
  // この判定は利用者自身の設定と環境から方針を解決するので、分離を required にしたマシンでは、このファイルのテスト31件中21件で実際に結果が変わった。
  // 差分計算のテストには拒否しない判定を渡し、判定自身のテストでは本物の処理を通す。
  refuse?: (root: string) => string | null;
  /** Injectable clock, for tests only — the budget math cannot be driven to
   *  its cutoff in real time. Matches `test-efficacy`'s seam; without it a
   *  test has to reassign the global `Date.now`. */
  // テスト専用に時計を渡せるようにする。
  // 実時間を待って予算計算の上限に達するのは現実的でなく、test-efficacy と同じ方法を使う。
  // これがなければグローバルの Date.now を差し替える必要がある。
  now?: () => number;
}

/**
 * A base-side rerun, plus what it measured BEFORE its output was bounded.
 *
 * `output` is trimmed for the report, and `trimOutput` rescues only module
 * errors and runner summaries out of the omitted middle — not the per-file
 * `FAIL` lines this command parses. A base suite with a failure section over
 * the tail budget would therefore lose failing files into the gap, and a
 * SHORTER base set is the dangerous direction: `netNew` is the PR side minus
 * the base side, so every file trimming hid becomes a fabricated Critical
 * attributed to this PR by "measurement". Parse the raw text, report the
 * bounded one.
 */
// ベース側の再実行結果と、出力の長さを制限する前に測った値。
// レポート用の output は省略される。
// trimOutput は省いた中央部分からモジュールエラーと実行器の要約を拾うが、このコマンドが読むファイル別の FAIL 行は拾わない。
// 失敗の節が末尾に残す長さを超えると、ベース側の失敗が抜ける。
// netNew はPR側からベース側を引くので、抜けたファイルごとに、このPRが原因という架空の Critical を「測定」したことになる。
// 生テキストを解析し、レポートには長さを抑えた方を使う。
/**
 * Nothing of its own any more: `failingFiles` moved onto `CommandResult` when
 * build-test grew the untrimmed capture, and this re-declared it. Kept as the
 * name the injectable `exec` seam has always been spelled with rather than
 * churning every caller for an alias.
 */
// 現在この型独自の項目はない。
// build-test が省略前の出力を取得するようになり、ここで再宣言していた failingFiles は CommandResult に移った。
// 別名のためだけに全呼び出し側を書き換えず、差し替え用 exec が従来使ってきた名前を残す。
export type BaseRunResult = CommandResult;

/**
 * Whole-command budget, mirroring test-efficacy's. `--timeout` is PER COMMAND,
 * so three failed commands at the 300s default is 900s against the 600s tool
 * ceiling — killed with NO report written, discarding the base-tree install and
 * build just paid for. Commands the budget cannot fit are disclosed, never
 * silently dropped.
 */
// test-efficacy と同様にコマンド全体で使える時間の上限。
// --timeout は個別コマンド用なので、既定300秒で3件失敗すれば計900秒となり、ツール上限600秒で強制終了し、用意したベースツリーのインストールとビルドを費やしてもレポートは残らない。
// 予算に入らないコマンドは明示する。
const TOTAL_BUDGET_MS = 540_000;

/** The CLI default, reused when a programmatic caller omits `--timeout`. */
// プログラムからの呼び出しで --timeout を省いた場合も使う CLI の既定値。
const DEFAULT_TIMEOUT_S = 300;

// 【補足】runTestDelta: test-delta の本体（同期関数）。処理の流れ:
//   1. サンドボックス方針（policy）と信頼情報（--plan）から実行境界を決め、microVM なら
//      セッション情報（vmSession）を用意する。
//   2. build-test レポートを読み、ベースツリーの存在と「分離なし実行の拒否」を確認する。
//   3. PR 側で失敗した（時間切れ以外の）テストコマンドを抽出する。
//   4. microVM の場合は先にベース側の依存関係をインストールする。
//   5. 各コマンドを許可文法・時間予算で絞り込み、ベースで再実行して失敗ファイル集合を比較する。
//   6. 集計結果と人間向けの note、executionBoundary（どこで実行したか）を返す。
// 呼び出し元は下部の testDeltaCommand.handler（CLI）と test-delta.test.ts。
export function runTestDelta(args: TestDeltaArgs): TestDeltaReport {
  // The base-side rerun crosses the SAME containment boundary as the PR side.
  //
  // It used to have its own `run()`, a careful copy of build-test's — and the
  // copy was correct right up until build-test's grew a container. Then the two
  // sides stopped being comparable: the PR side ran in the image with an env
  // allowlist and no network, the base side on the host with the full
  // environment and the full network. A test that reads an env var or opens a
  // socket then fails on one side and passes on the other for a reason that has
  // nothing to do with the diff, and this file's whole job is to say which side
  // a failure belongs to. It would have said "the PR's" — a manufactured
  // Critical — or, on the other flip, waved a real regression through as
  // pre-existing.
  //
  // So the duplicate is gone rather than re-synchronised: one `run`, one place
  // where the boundary is decided, and no way for the two sides to drift again.
  // `kind` defaults to 'test', which is the restrictive shape (no network).
  // ベース側の再実行にも PR 側と同じ分離境界を適用する。
  // 以前は build-test の run() を正確に複製していたが、本体にコンテナ実行が加わると片方だけが変わった。
  // PR側は選択した環境変数だけでネットワークなしのイメージ、ベース側は全環境変数とネットワークを持つホストで実行することになり、環境変数やソケットを使うテストは差分と無関係な理由で片方だけ失敗し得る。
  // その結果、偽の Critical を生んだり真の退行を既存と見逃したりする。
  // 複製を同期し直す代わりに run と境界決定箇所を一つにまとめ、両側がずれないようにする。
  // kind の既定は制限の厳しい test（ネットワークなし）。
  const policy = sandboxPolicy();
  const trustContext = args.plan ? trustInputFromPlan(args.plan) : undefined;
  const initialVerdict = sandboxVerdict(
    policy,
    undefined,
    undefined,
    trustContext,
  );
  const vmSession: MicrovmBuildSession | undefined =
    !args.exec && initialVerdict.kind === 'microvm'
      ? {
          sessionId: `td-${randomBytes(6).toString('hex')}`,
          socketPath: initialVerdict.socketPath,
          initialized: false,
          installed: false,
        }
      : undefined;
  let closeStatus: 'clean' | 'partial' | undefined;
  let closeReason: string | undefined;
  const exec =
    args.exec ??
    ((cmd: string, cwd: string, timeoutMs: number) =>
      runCommand(cmd, cwd, timeoutMs, 'test', trustContext, vmSession));
  // Boundary values are evaluated before the outer finally runs. Close here,
  // before constructing any returned executionBoundary, while the finally
  // remains the exception-path fallback.
  // 実行境界の値は外側の finally が動く前に評価される。
  // 返す executionBoundary を作る前にここで閉じ、finally は例外が生じた場合の後始末として残す。
  const closeSession = (): void => {
    if (vmSession?.initialized && closeStatus === undefined) {
      const closed = closeGuestSessionSync(
        vmSession.socketPath,
        vmSession.sessionId,
      );
      closeStatus = closed.ok ? 'clean' : 'partial';
      closeReason = closed.reason;
    }
  };
  const baseline = resolve(args.baseline);
  const empty = (note: string): TestDeltaReport => ({
    entries: [],
    netNew: [],
    shared: [],
    skippedForBudget: [],
    note,
  });

  let report: BuildTestReport;
  try {
    report = JSON.parse(readFileSync(args.report, 'utf8')) as BuildTestReport;
  } catch (err) {
    return empty(
      `cannot read the build-test report ${args.report}: ${(err as Error).message}`,
    );
  }
  if (!existsSync(baseline)) {
    return empty(
      `the base tree ${baseline} does not exist — run \`qwen review base-tree\` first`,
    );
  }
  // `required` means no reviewed-repository command runs outside a container,
  // and that has to include this one. The base tree holds base-commit content,
  // so this is not the PR reaching the host — it is the operator's setting
  // meaning what it says at every phase rather than at most of them. Refusing
  // is also the honest answer for the measurement itself: with containment
  // unavailable the PR side either refused too or ran somewhere else, and a
  // delta between two differently-shaped runs is worse than no delta.
  // required は、レビュー対象リポジトリのコマンドをどの段階でもコンテナ外で走らせないという利用者の指定で、この再実行にも適用する。
  // ベースツリーの内容はベースコミット由来なので、PRのコードがホストに届くこととは別に、設定が全工程で約束どおり効く必要がある。
  // 測定自体にも拒否が適切である。
  // 分離が使えないとき PR 側も拒否されたか別環境で走ったかのいずれかで、その差を測ると未測定より誤解を生む。
  const refusal = args.refuse
    ? args.refuse(baseline)
    : refuseUnsandboxedPhase(
        baseline,
        undefined,
        undefined,
        policy,
        trustContext,
      );
  if (refusal) {
    const actionable =
      policy === 'tiered' && !args.plan
        ? `${refusal}; pass --plan <the Step 1 fetch plan> so a trusted PR can be classified for this rerun`
        : refusal;

    return {
      ...empty(
        `the base-side rerun did not happen, so NOTHING was attributed — ${actionable}`,
      ),
      executionBoundary: describeExecutionBoundary({
        policy,
        backend: 'refused',
        trustContext,
      }),
    };
  }

  // Failed for real: a timeout is an infrastructure result and reruns as one.
  // 実際に失敗したものを対象とする。
  // 時間切れはインフラの結果として、再実行でもその扱いにする。
  const failed = (report.test ?? []).filter(
    (t) => !t.timedOut && t.exitCode !== 0,
  );
  if (failed.length === 0) {
    return empty(
      'no PR-side test command failed — there is nothing to attribute, and the base run would measure nothing',
    );
  }

  // A programmatic caller may omit `timeout`; `NaN * 1000` reaches spawnSync as
  // an invalid deadline. Fall back to the CLI's own default.
  // プログラムからの呼び出しでは timeout を省略できる。
  // NaN に1000を掛けると spawnSync に無効な期限が届くため、CLI と同じ既定値を使う。
  const perCommandMs =
    (Number.isFinite(args.timeout) ? args.timeout : DEFAULT_TIMEOUT_S) * 1000;
  const now = args.now ?? Date.now;
  const startedAt = now();
  const skippedForBudget: string[] = [];
  /** Reruns killed by a deadline the BUDGET shortened, not by their own. */
  // 個々のコマンドに元からある期限でなく、全体の予算で短くした期限によって打ち切った再実行。
  const budgetClamped: string[] = [];
  const entries: DeltaEntry[] = [];
  /** Commands that did not match the emitter's grammar, so were never run. */
  // 出力元が生成するコマンドの文法に一致せず、実行しなかったコマンド。
  const skippedUnrecognised: string[] = [];
  try {
    if (vmSession) {
      const installer = lockfileInstaller(baseline);
      if (installer) {
        const installCommand =
          installer === 'pnpm'
            ? 'corepack pnpm install --frozen-lockfile --reporter=append-only'
            : 'npm ci --no-audit --no-fund';
        const installation = runCommand(
          installCommand,
          baseline,
          perCommandMs,
          'install',
          trustContext,
          vmSession,
        );
        if (installation.exitCode !== 0 || !vmSession.installed) {
          closeSession();
          const emptyInstallation = empty(
            `the base-side dependency install could not complete inside the microVM (exit ${String(installation.exitCode)}; usable guest node_modules = ${String(vmSession.installed)}) — nothing was attributed: no test result can be measured without a usable baseline dependency tree`,
          );
          return {
            ...emptyInstallation,
            executionBoundary: describeExecutionBoundary({
              policy,
              backend:
                initialVerdict.kind === 'microvm'
                  ? initialVerdict.backend
                  : 'refused',
              trustContext,
              ...(closeStatus !== undefined
                ? { teardownStatus: closeStatus }
                : installation.teardownStatus !== undefined
                  ? { teardownStatus: installation.teardownStatus }
                  : {}),
            }),
          };
        }
      }
    }
    for (const t of failed) {
      if (!RERUNNABLE_COMMAND_RE.test(t.command)) {
        skippedUnrecognised.push(t.command);
        continue;
      }
      const remaining = TOTAL_BUDGET_MS - (now() - startedAt);
      // PRICE the slot against how long the command actually took on the PR
      // side, the way test-efficacy prices a mutant run against the measured
      // baseline. A flat 5s floor admits a command with six seconds left, whose
      // guaranteed timeout `budgetClamped` below then has to explain after the
      // fact — cheaper, and honester, not to start a rerun the window cannot
      // hold. `seconds` is the PR side's own duration; the base tree is built
      // and warm, so it is the closest estimate available. Floored so a
      // sub-second command still gets a usable window, and capped by the
      // per-command deadline so a slow command is not skipped for wanting more
      // than it would ever be given.
      // test-efficacy が変異版の実行に基準測定値を使うように、各回に必要な枠はPR側での実行時間から見積もる。
      // 一律5秒なら、残り6秒でも開始し、確実な時間切れを後で budgetClamped が説明することになる。
      // 入らない再実行は始めない方が安く正確である。
      // seconds はPR側での実測、ベースもビルド済みで準備されているため最も近い推定値になる。
      // 1秒未満のコマンドにも実用的な時間を与える下限を設け、長いコマンドに与えることのない時間を予約して見送らないよう個別の期限を上限にする。
      const estimateMs = Math.max((t.seconds ?? 0) * 1000, 30_000);
      if (remaining < Math.min(estimateMs, perCommandMs)) {
        skippedForBudget.push(t.command);
        continue;
      }
      // Prefer the set build-test measured off its untrimmed output; fall back to
      // re-parsing the bounded report only for a report written before that field
      // existed. Same precedence the base side uses below, and for the same
      // reason: the trim is lossy and the capture site is not.
      //
      // Shape-checked here because this is the one consumer and the report is a
      // file anything may have edited: a `failingFiles` that is not a string
      // array reached `.filter` as-is and threw where the honest reading is
      // "this seam supplied no measurement" — the same fallback an absent field
      // has always taken.
      // Non-empty too: the producer OMITS the field when nothing failed to
      // parse, so an empty array can only be hand-made — and taking it as
      // authoritative would skip the reparse and understate both sets.
      // build-test が省略前の出力で測った失敗集合を優先し、その項目の導入以前のレポートでは長さを抑えた出力から解析し直す。
      // ベース側と同じく、省略後の出力は情報を失うが取得時の出力は完全だからである。
      // ここが唯一の読み手であり、レポートは他の処理も編集し得るので、形を検証する。
      // failingFiles が文字列配列でなければ、そのまま .filter に渡して例外を出さず、測定値なしとして欠落時と同じ代替を使う。
      // 空配列も許さない。
      // 生成側は何も読めなければ項目自体を省くので、手製の空配列を正本にして再解析を飛ばすと両集合を少なく数えてしまう。
      const measured =
        Array.isArray(t.failingFiles) &&
        t.failingFiles.length > 0 &&
        t.failingFiles.every((f) => typeof f === 'string')
          ? t.failingFiles
          : undefined;
      const prFailingFiles =
        measured ?? failingFilesOf(t.output ?? '', args.prWorktree ?? '');
      // A clamped deadline is not the same fact as a slow command: if the
      // budget cut this rerun short, "timed out — infrastructure" would send the
      // reader hunting a hang that is really an exhausted budget. Record which.
      // 全体予算が短くした期限はコマンド自体が遅いという意味ではない。
      // 「インフラの時間切れ」とだけ伝えると、実際には予算切れなのに読み手が停止した処理を探すため、どちらの理由かを記録する。
      const clamped = remaining < perCommandMs;
      const base = exec(t.command, baseline, Math.min(perCommandMs, remaining));
      if (base.timedOut && clamped) budgetClamped.push(t.command);
      // Prefer what the run itself measured off the untrimmed text; fall back to
      // re-parsing the bounded output only for a seam that supplies neither.
      // 実行自身が省略前のテキストから測った値を優先する。
      // テストなどの差し替えでその情報がない場合だけ、長さを抑えた出力を解析し直す。
      const baseFailingFiles = base.timedOut
        ? []
        : (base.failingFiles ?? failingFilesOf(base.output, baseline));
      // The PR side is what netNew/shared are derived from, so a PR side that
      // parsed NOTHING attributes nothing — regardless of what the base rerun
      // managed to parse. Requiring both sides to be empty silently dropped a
      // failed command whose FAIL lines the trim had scattered.
      // netNew と shared はPR側を元に導くので、ベース側で何件読めても、PR側で何も解析できなければ帰属はできない。
      // 両側が空の場合だけとしていたときは、省略で FAIL 行が欠けた失敗コマンドを黙って除いていた。
      const unparsed = prFailingFiles.length === 0;
      // Only when the PR side had to be re-parsed out of build-test's STORED
      // output, which that command trimmed. A report that carries `failingFiles`
      // was measured before the trim, so its set is complete and the disclosure
      // would be a false alarm.
      //
      // When the fallback IS in use the loss cuts both ways, and the earlier
      // wording ("`shared`, not `netNew`") understated it: a file the trim
      // dropped is missing from `shared` when base fails it too, and missing from
      // `netNew` when only the PR side does — the direction that loses a failure
      // the PR caused. Hence the capture-time field; this is the legacy seam.
      // PR側を build-test が省略した保存出力から再解析したときにだけ注意を出す。
      // failingFiles を持つレポートは省略前に測定しており、同じ注意は誤報になる。
      // 代替経路では、欠けたファイルが両側の失敗なら shared が減り、PR側だけなら netNew も減って新たな失敗を見逃す。
      // 以前の「shared だけ」という表現では影響を過小に示していた。
      // このため取得時の項目を導入し、こちらを旧レポート用に残している。
      const prTruncated =
        measured === undefined && TRIM_MARKER_RE.test(t.output ?? '');
      // A base run that never finished attributes NOTHING: with its failing set
      // unknowable, promoting the PR side's failures to net-new would
      // manufacture the strongest evidence this command produces out of an
      // infrastructure timeout. The files stay unattributed (neither list), and
      // the note says why.
      // ...and so does a base rerun that FAILED without naming a single failing
      // file. An unbuilt base tree, a missing node_modules, a workspace the PR
      // ADDED (so `npm test --workspace=…` cannot resolve on base), an ENOBUFS
      // truncation: each exits non-zero with zero FAIL lines, indistinguishable
      // here from a green base. Reading it as green promotes every PR-side
      // failure to netNew — the strongest evidence this command emits,
      // manufactured from a base that never ran a test.
      // ...and so does a related run (`vitest related`) that found no test to
      // run on base: it exits 0 ("No test files found", `passWithNoTests`), and
      // read as green it would promote a failure the base selection merely
      // left out to netNew. A green base that RAN tests keeps its zero — that
      // is the measurement this command exists for.
      // ベース実行が完了しなければ失敗集合は不明であり、何も帰属できない。
      // そこでPR側の失敗を新規とすると、インフラの時間切れから最も強い根拠を捏造してしまう。
      // 該当ファイルはどちらの一覧にも含めず理由を添える。
      // ベース側の再実行が失敗し、失敗ファイル名が一つもない場合も同じ。
      // 未ビルド、node_modules の欠落、PRで追加したワークスペースをベースで解決できない場合、ENOBUFS による切り詰めなどは、非ゼロで終了しても FAIL 行がなく、ここからは成功時の空集合と区別できない。
      // テストを一つも実行していない結果でPR側の全失敗を netNew としてはいけない。
      // vitest related がベースで対象なしとなり、No test files found と passWithNoTests により0終了した場合も同様で、選択されなかったテストの失敗を新規と誤認しない。
      // 実際にテストを走らせて成功した場合のゼロこそ、このコマンドが比較したい測定値である。
      const baseRanNothing =
        base.exitCode === 0 &&
        baseFailingFiles.length === 0 &&
        foundNoTests(base.output);
      // 【補足】baseUnusable が真なら netNew / shared の両方を空にし、そのコマンドの失敗は
      // 「帰属不明」とする（後段の unusable 集計で note に理由が出る）。
      const baseUnusable =
        base.timedOut ||
        baseRanNothing ||
        (base.exitCode !== 0 && baseFailingFiles.length === 0);
      entries.push({
        command: t.command,
        prFailingFiles,
        baseFailingFiles,
        netNew: baseUnusable
          ? []
          : prFailingFiles.filter((f) => !baseFailingFiles.includes(f)),
        shared: baseUnusable
          ? []
          : prFailingFiles.filter((f) => baseFailingFiles.includes(f)),
        base,
        unparsed,
        prTruncated,
      });
    }
  } finally {
    closeSession();
  }

  const netNew = [...new Set(entries.flatMap((e) => e.netNew))].sort();
  const shared = [...new Set(entries.flatMap((e) => e.shared))].sort();
  const unparsed = entries.filter((e) => e.unparsed).length;
  const timedOut = entries.filter((e) => e.base.timedOut).length;
  const truncated = entries.filter((e) => e.prTruncated).length;

  const parts: string[] = [];
  if (netNew.length) {
    parts.push(
      `${netNew.length} failing file(s) do NOT fail on base — the PR's own by measurement: ${netNew.join(', ')}`,
    );
  }
  if (shared.length) {
    parts.push(
      `${shared.length} failing file(s) also fail on base — pre-existing, whatever files the diff touches: ${shared.join(', ')}`,
    );
  }
  if (unparsed) {
    parts.push(
      `${unparsed} command(s) failed but named no parseable failing file — no delta for those; judge them by the diff as before`,
    );
  }
  if (skippedUnrecognised.length) {
    parts.push(
      `${skippedUnrecognised.length} failed command(s) were not rerun because they are not the shape \`build-test\` emits (${skippedUnrecognised.join(', ')}) — this command executes what the report names, so it executes only that grammar; their failures stay unattributed, judge them by the diff`,
    );
  }
  if (truncated) {
    parts.push(
      `${truncated} command(s) reached this from a report that trimmed their PR-side output and recorded no failing-file set, so their failing-file list may be partial — a file the trim dropped is missing from BOTH lists: unattributed, never invented`,
    );
  }
  const unusable = entries.filter(
    (e) =>
      !e.unparsed &&
      e.prFailingFiles.length > 0 &&
      e.netNew.length === 0 &&
      e.shared.length === 0 &&
      !e.base.timedOut,
  );
  if (unusable.length) {
    parts.push(
      `${unusable.length} command(s) could not be attributed — the base rerun ${unusable
        .map((e) =>
          e.base.exitCode === 0
            ? `\`${e.command}\` found no test to run on base, so it measured nothing there`
            : `\`${e.command}\` failed (exit ${e.base.exitCode}) without naming a failing file, so it did not measure the base (an unbuilt tree, a missing install, a workspace absent at base)`,
        )
        .join('; ')}; judge those failures by the diff as before`,
    );
  }
  if (timedOut) {
    parts.push(
      `${timedOut} base-side rerun(s) timed out — infrastructure, not evidence` +
        (budgetClamped.length
          ? ` (${budgetClamped.length} of them on a deadline the whole-command budget shortened, not their own: ${budgetClamped.join(', ')} — a rerun with budget to spare may still measure them)`
          : ''),
    );
  }
  if (skippedForBudget.length) {
    parts.push(
      `${skippedForBudget.length} failed command(s) not rerun — the whole-command budget was exhausted (${skippedForBudget.join(', ')}); their failures stay unattributed, judge them by the diff`,
    );
  }
  // 【補足】ここからは executionBoundary（実際にどの分離方式で実行し、後始末が確認できたか）の組み立て。
  // teardownStatus は各再実行と microVM セッション終了の結果のうち最も悪いもの
  // （failed > partial > clean > not-applicable）を採用する。
  closeSession();
  const verdict = initialVerdict;
  const mountable = mountRootFor(baseline) !== null;
  const effectiveBackend =
    verdict.kind === 'microvm'
      ? verdict.backend
      : verdict.kind === 'container' && mountable
        ? 'container'
        : 'direct';
  const teardownStatuses = [
    ...entries
      .map((e) => e.base.teardownStatus)
      .filter((s): s is NonNullable<typeof s> => s !== undefined),
    ...(closeStatus !== undefined ? [closeStatus] : []),
  ];
  const teardownStatus = teardownStatuses.includes('failed')
    ? ('failed' as const)
    : teardownStatuses.includes('partial')
      ? ('partial' as const)
      : teardownStatuses.includes('clean')
        ? ('clean' as const)
        : ('not-applicable' as const);
  const boundaryNote =
    closeStatus === 'partial' && verdict.kind === 'microvm'
      ? `microVM (${verdict.backend}) guest session close acknowledgment was missing or invalid — cleanup could not be verified${closeReason ? `: ${closeReason}` : ''}`
      : teardownStatus === 'failed'
        ? verdict.kind === 'microvm'
          ? `microVM (${verdict.backend}) teardown verification failed — worker may still be running`
          : 'container teardown verification failed — a timed-out container may still be running'
        : teardownStatus === 'partial' && verdict.kind === 'microvm'
          ? `microVM (${verdict.backend}) teardown or guest session cleanup could not be fully verified`
          : verdict.kind === 'container' && !mountable
            ? 'baseline tree is not under a review temp dir, so reruns executed directly rather than in a container'
            : undefined;
  return {
    entries,
    netNew,
    shared,
    skippedForBudget,
    note: parts.join('. ') || 'nothing to report',
    executionBoundary: describeExecutionBoundary({
      policy,
      backend: effectiveBackend,
      trustContext,
      teardownStatus,
      ...(boundaryNote !== undefined ? { note: boundaryNote } : {}),
    }),
  };
}

export const testDeltaCommand: CommandModule = {
  command: 'test-delta',
  describe:
    "Rerun the PR side's failed test commands on the base tree and report which failing files are the PR's own (net-new) vs pre-existing (shared)",
  builder: (yargs) =>
    yargs
      .option('report', {
        type: 'string',
        demandOption: true,
        describe:
          "Agent 7's build-test report (its failed commands and outputs)",
      })
      .option('baseline', {
        type: 'string',
        demandOption: true,
        describe: 'The BUILT base tree from `qwen review base-tree`',
      })
      .option('plan', {
        type: 'string',
        describe:
          'Optional review plan JSON for tiered sandbox trust classification',
      })
      .option('pr-worktree', {
        type: 'string',
        describe:
          "The PR worktree the report's failures were produced in — its root " +
          'is stripped so both sides compare as repo-relative paths',
      })
      .option('out', { type: 'string', describe: 'Write the JSON report here' })
      .option('timeout', {
        type: 'number',
        default: 300,
        describe: 'Per-command deadline in seconds, as build-test',
      }),
  // 【補足】handler: yargs が解析した argv を TestDeltaArgs として runTestDelta に渡し、
  // JSON レポートを --out（指定時）と標準出力へ、要約 note を標準エラーへ書く。
  // `as unknown as` は Java のキャストに近いが、TypeScript では実行時チェックが無い点に注意。
  handler: (argv) => {
    const args = argv as unknown as TestDeltaArgs;
    const report = runTestDelta(args);
    if (args.out) {
      mkdirSync(dirname(resolve(args.out)), { recursive: true });
      writeFileSync(resolve(args.out), JSON.stringify(report, null, 2));
    }
    writeStdoutLine(JSON.stringify(report, null, 2));
    writeStderrLine(`test-delta: ${report.note}`);
  },
};
