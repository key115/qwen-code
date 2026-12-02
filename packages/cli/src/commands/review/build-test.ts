/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review build-test`: run the project's own build and tests over the code
// the PR actually changed, and report what happened as data.
//
// Agent 7's brief was a paragraph. It named `npm run build`, then `npm test`, and
// set a 120-second timeout on each. Measured against the harness's own subagent
// transcripts — the record the agent does not write — that paragraph produced
// **139 command timeouts across 89 review sessions, 71 of them `npm run build`**.
// On this repo a cold full build takes 125 seconds. The deadline the skill set was
// five seconds short of the command the skill mandated, so *every* high-effort
// review spent two minutes proving nothing, and then spent several more model
// turns discovering the timeout, ruling it "environmental", and improvising a
// narrower command — which is the command it should have been handed.
//
// Three things are therefore decided here rather than in prose:
//
//   - **The scope.** A two-file PR in one package does not need the other fifteen
//     built. The plan report names every changed file; the root package.json names
//     the workspaces; the build set follows. For PR #6866 that is 6 packages, not
//     19 — 65 seconds, not 125.
//
//   - **The widening.** A workspace's declared dependencies UNDER-approximate what
//     its compile needs: `vscode-ide-companion` maps a tsconfig path straight into
//     `../cli/src`, so its typecheck compiles CLI sources and needs a package it
//     never declares. Modelling that statically over-approximates instead (all of
//     the CLI's dependencies get dragged in). So the set is not predicted — it is
//     *corrected*: build it, and when the compiler says `TS2307: Cannot find module
//     '@scope/pkg'` about a workspace package, add that package and try again.
//     It converges on the minimal correct set and needs to model nothing.
//
//   - **The deadline.** A command that runs out of time is an infrastructure
//     result, not a defect in the diff, and it is reported as one. A review must
//     never file "the build timed out" as a Critical against a PR.
//
// 日本語
// `qwen review build-test`: PR が実際に変更したコードを対象に、プロジェクト自身のビルドと
// テストを実行し、何が起きたかを「データ」として報告する。
//
// Agent 7 への指示（brief）は 1 段落だった。`npm run build`、次に `npm test` を指定し、
// それぞれに 120 秒のタイムアウトを設けていた。ハーネス自身のサブエージェント記録
// （エージェントが書くものではない記録）で測定すると、その段落は
// **89 回のレビューセッションで 139 回のコマンドタイムアウトを生み、うち 71 回が `npm run build`**
// だった。このリポジトリではコールドなフルビルドに 125 秒かかる。スキルが設定した期限は、
// スキルが義務づけたコマンドより 5 秒短かったので、高 effort のレビューは*毎回* 2 分を
// 何も証明せずに費やし、さらに数ターンをかけてタイムアウトを発見し、「環境要因」と判断し、
// より狭いコマンドを即興で組み立てていた — 本来最初から渡されるべきだったコマンドを。
//
// そこで 3 つのことを、文章ではなくここ（コード）で決める:
//
//   - **スコープ（範囲）。** 1 パッケージ内の 2 ファイルの PR に、他の 15 パッケージの
//     ビルドは不要。プランレポートが変更ファイルをすべて列挙し、ルートの package.json が
//     ワークスペース（workspaces）を列挙するので、ビルド集合はそこから導ける。PR #6866 では
//     19 ではなく 6 パッケージ — 125 秒ではなく 65 秒。
//
//   - **拡張（widening）。** ワークスペースが宣言する依存関係は、そのコンパイルに実際に
//     必要なものを過小評価する: `vscode-ide-companion` は tsconfig の paths で直接
//     `../cli/src` をマップしているので、その型チェックは CLI のソースをコンパイルし、
//     宣言していないパッケージを必要とする。これを静的にモデル化すると逆に過大評価になる
//     （CLI の依存がすべて引きずり込まれる）。だから集合は予測しない — *補正* する:
//     ビルドしてみて、コンパイラがワークスペースパッケージについて
//     `TS2307: Cannot find module '@scope/pkg'` と言ったら、そのパッケージを足して再試行する。
//     これは最小の正しい集合に収束し、何もモデル化する必要がない。
//
//   - **期限（deadline）。** 時間切れになったコマンドはインフラ上の結果であって diff の欠陥
//     ではなく、そのように報告する。レビューは「ビルドがタイムアウトした」を PR に対する
//     Critical として登録してはならない。
//
// 【補足】このファイルの役割: `qwen review build-test` サブコマンドの実装と、その中核関数
// runBuildTest() の提供。packages/cli/src/commands/review.ts で `.command(buildTestCommand)`
// として登録される。runBuildTest() は base-tree.ts（マージベース側ツリーのビルド）からも
// 再利用される。test-delta.ts（PR 側とベース側のテスト差分）はこのファイルの run()
// （単一コマンドの実行）と BuildTestReport 型を、test-plan.ts は BuildTestReport 型を使う。コマンドの実行は lib/sandboxed-exec.ts を介し、ポリシーに応じて
// ホスト・コンテナ・VM ゲストのいずれかで行われる。ツールチェーン固有の処理（npm の
// インストール／スクリプト解決など）は lib/npm-toolchain.ts の adapter に委譲する。

import type { CommandModule } from 'yargs';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { devNull } from 'node:os';
import { join, resolve } from 'node:path';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  boxedRunLeftContainer,
  closeGuestSessionSync,
  containerCommand,
  containerCommandEnv,
  containerName,
  containerPathFor,
  describeExecutionBoundary,
  executeViaGuestBridgeSync,
  guestCommandEnv,
  handOffRefused,
  mountRootFor,
  reapContainer,
  reapVmWorker,
  refuseUnsandboxedPhase,
  reviewSandboxImage,
  runtimeIsRootless,
  runtimeClientEnv,
  sandboxPolicy,
  sandboxVerdict,
  trustInputFromPlan,
  type CommandKind,
  type ContainerRuntime,
  type ReviewExecutionBoundary,
  type ReviewTeardownStatus,
  type ReviewTrustInput,
  type SandboxPolicy,
} from './lib/sandboxed-exec.js';
import {
  DEFAULT_COMMAND_TIMEOUT_S,
  DEFAULT_WHOLE_CALL_BUDGET_S,
} from './lib/build-budget.js';
import { failingFilesOf } from './lib/failing-files.js';
import {
  lockfileInstaller,
  npmToolchainAdapter,
  TEST_COMMAND_RE,
} from './lib/npm-toolchain.js';
import {
  selectToolchainAdapter,
  type ReviewToolchainAdapter,
} from './lib/toolchain.js';
import { type TestScope } from './lib/workspace-scope.js';
import { declaredBuildHeapMb } from './lib/workspaces.js';
import { heapBannerIn, raiseHeap, raiseNpmHeap } from './lib/heap.js';

/**
 * The root toolchains build-test can select. One today; the registry exists so
 * the next one is a registration rather than another branch in this file.
 *
 * 日本語
 * build-test が選択できるルートのツールチェーン（toolchain）。現時点では 1 つだけだが、
 * レジストリとして持っておくことで、次のツールチェーンはこのファイルへの分岐追加ではなく
 * 登録だけで済む。
 */
export const toolchainAdapters: readonly ReviewToolchainAdapter[] = [
  npmToolchainAdapter,
];

/** A command this run actually executed, and what it did. （この実行で実際に走らせたコマンドと、その結果。） */
export interface CommandResult {
  command: string;
  /** `null` when the command was killed by the deadline. （期限で kill された場合は `null`。） */
  exitCode: number | null;
  seconds: number;
  timedOut: boolean;
  /** Trimmed output: enough to correlate a failure with the diff. （切り詰めた出力: 失敗と diff を対応付けるのに十分な分量。） */
  output: string;
  /**
   * Test files the runner named as failing, measured off the UNTRIMMED output
   * at capture time. Absent when the command named none.
   *
   * `output` is bounded, and a failing suite's FAIL lines do not fit inside the
   * bound: measured on a live review of PR #9113, a `packages/core` run whose
   * rescued summary line read `Test Files  11 failed` reached `test-delta` with
   * exactly ONE FAIL line still in the report. Everything downstream that
   * attributes a failure — `test-delta`'s netNew/shared sets above all — was
   * re-parsing that bounded text, so ten failing files were invisible to the
   * measurement: absent from `shared` (understating what is pre-existing) and
   * absent from `netNew` (the direction that loses a failure the PR caused).
   * The raw text exists here and nowhere else; record the set while it does.
   *
   * 日本語
   * ランナーが失敗として名指ししたテストファイル。キャプチャ時に「切り詰める前の」出力から
   * 測定する。コマンドが何も名指ししなかった場合は存在しない（undefined）。
   *
   * `output` には上限があり、失敗したスイートの FAIL 行は上限内に収まらない: PR #9113 の
   * 実際のレビューで測定したところ、救出されたサマリー行が `Test Files  11 failed` と
   * 読める `packages/core` の実行が、`test-delta` に届いた時点でレポートに FAIL 行が
   * ちょうど 1 行しか残っていなかった。失敗の帰属を判定する下流すべて — とりわけ
   * `test-delta` の netNew/shared 集合 — はその切り詰め済みテキストを再パースしていたので、
   * 10 個の失敗ファイルが測定から見えなくなっていた: `shared` から欠け（既存の失敗を
   * 過小評価）、`netNew` からも欠ける（PR が起こした失敗を失う方向）。生のテキストはここにしか
   * 存在しないので、存在するうちに集合を記録しておく。
   */
  failingFiles?: string[];
  /**
   * True when the command failed and its UNTRIMMED output carries V8's
   * heap-exhaustion banner. Measured here for the reason `failingFiles` is:
   * `output` keeps a bounded head and tail, and a banner with more than the
   * tail after it — siblings of a parallel build still printing — is cut.
   * Absent otherwise.
   *
   * 日本語
   * コマンドが失敗し、かつ切り詰める前の出力に V8 のヒープ枯渇（heap-exhaustion）バナーが
   * 含まれる場合に true。`failingFiles` と同じ理由でここで測定する: `output` は先頭と末尾を
   * 上限付きで保持するだけなので、バナーの後ろに末尾保持分より多くの出力がある場合
   * （並列ビルドの兄弟プロセスがまだ出力している場合）バナーは切り捨てられる。
   * それ以外の場合は存在しない。
   */
  heapExhausted?: boolean;
  /**
   * The signal that killed the command, when it left no exit status. Absent
   * otherwise.
   *
   * 日本語
   * 終了ステータスを残さずに終わった場合、コマンドを kill したシグナル。それ以外は存在しない。
   */
  signal?: string;
  /**
   * The error code that kept the command from running or finishing (ENOENT,
   * EACCES, ENOBUFS), other than its deadline's — that is `timedOut`. With
   * `signal`, what tells an outside kill from the rest of the null-status
   * deaths (see `killedFromOutside`).
   *
   * 日本語
   * コマンドの起動や完了を妨げたエラーコード（ENOENT, EACCES, ENOBUFS）。期限切れによる
   * もの以外 — 期限切れは `timedOut` で表す。`signal` と合わせて、外部からの kill と
   * それ以外の「ステータスが null の死」を区別するのに使う（`killedFromOutside` 参照）。
   */
  spawnError?: string;
  /**
   * The deadline the command was actually given (ms) — the whole-call budget
   * shortens it below the per-command default, and the timeout note must
   * quote the number that fired, not the flag default.
   *
   * 日本語
   * コマンドに実際に与えられた期限（ミリ秒）。呼び出し全体の予算（whole-call budget）が
   * コマンドごとのデフォルトより短くすることがあり、タイムアウトの注記はフラグの
   * デフォルト値ではなく実際に発動した値を示さなければならない。
   */
  deadlineMs?: number;
  /**
   * True when the deadline this command got was shortened by the whole-call
   * budget rather than being its own — i.e. it was started with less time than
   * `--timeout` allows.
   *
   * A clamped timeout is a PROVISIONAL result: the command was not too slow,
   * the call was too late. Measured on PR #9113, `npm test
   * --workspace="packages/cli"` was admitted with 286s of a 300s deadline and
   * killed — half the whole call spent to learn nothing, and the suite was
   * recorded as timed-out rather than as still-to-run, so nothing downstream
   * could retry it. `--resume` reads this flag and re-runs those commands with
   * a full deadline in the next call.
   *
   * 日本語
   * このコマンドに与えられた期限が、自身の値ではなく呼び出し全体の予算によって短縮されて
   * いた場合に true — つまり `--timeout` が許すより短い時間で開始された。
   *
   * クランプ（clamp）されたタイムアウトは「暫定的な」結果である: コマンドが遅すぎたのでは
   * なく、呼び出しが遅すぎた。PR #9113 で測定したところ、`npm test
   * --workspace="packages/cli"` が 300 秒の期限のうち 286 秒の時点で受け入れられて kill
   * された — 呼び出し全体の半分を何も学ばずに費やし、しかもスイートは「まだ未実行」では
   * なく「タイムアウト」として記録されたので、下流の誰も再試行できなかった。`--resume` は
   * このフラグを読み、次の呼び出しでそれらのコマンドを完全な期限で再実行する。
   */
  clamped?: boolean;
  /** Verified container teardown status when a boxed run was interrupted or timed out. （コンテナ内実行が中断またはタイムアウトした場合の、検証済みのコンテナ後片付け（teardown）状態。） */
  teardownStatus?: ReviewTeardownStatus;
}

// 【補足】build-test の最終成果物。JSON として --out に書き出され、レビューエージェント
// （Agent 7）や base-tree.ts、test-delta.ts、test-plan.ts が読む。`--resume` 時には前回の
// レポートを読み戻して続きから実行する。
export interface BuildTestReport {
  /** The scoped toolchain that ran, or `unsupported` when selection was unsafe. （実行したスコープ付きツールチェーン。選択が安全でない場合は `unsupported`。） */
  /**
   * `refused` is not a kind of repository — it is the absence of a run.
   * `unsupported` means "this command could not scope your repo, go run the
   * build yourself", which is a real instruction the brief acts on; routing a
   * sandbox refusal into it would send the agent to run the reviewed code by
   * hand with its own shell, which is the exact thing the policy forbade.
   *
   * 日本語
   * `refused` はリポジトリの種類ではなく、「実行が無い」ことを表す。`unsupported` は
   * 「このコマンドはあなたのリポジトリをスコープできなかったので、自分でビルドを実行せよ」
   * という意味で、指示書（brief）が実際に従う指示である。サンドボックスの拒否をそこへ
   * 流すと、エージェントは自分のシェルでレビュー対象のコードを手動実行しに行くことになり、
   * それはまさにポリシーが禁じたことである。
   * 【補足】`'npm' | 'unsupported' | 'refused'` は文字列リテラルのユニオン型
   * （Java の enum に近いが、値はただの文字列）。
   */
  toolchain: 'npm' | 'unsupported' | 'refused';
  /** Workspace dirs the diff changed. （diff が変更したワークスペースのディレクトリ。） */
  affected: string[];
  /** What was built, dependencies first — after any widening. （ビルドしたもの。依存先が先頭 — 拡張（widening）適用後。） */
  buildSet: string[];
  /**
   * Packages the whole-call budget stopped BEFORE their build ran, when that
   * happened. Structural for the same reason `notRun` is: a tree missing
   * these was never fully compiled, and consumers of this report
   * (`base-tree`'s availability gate) must be able to see that without
   * parsing prose.
   *
   * 日本語
   * 呼び出し全体の予算が、ビルド実行「前」に止めたパッケージ（そうなった場合のみ）。
   * `notRun` と同じ理由で構造化データにしている: これらが欠けたツリーは完全にコンパイル
   * されておらず、このレポートの利用者（`base-tree` の可用性ゲート）は文章をパースせずに
   * それを知れなければならない。
   */
  notBuilt?: string[];
  /**
   * What a skipped root `build` runs, when the root build did not run and
   * that left work undone: the local script it hands off to (see
   * `rootBuildFanOutScript`), or the root build's whole text when it chains
   * more than one command. Structural so a `--resume` merge, which rewrites
   * the note, can say it again.
   *
   * 日本語
   * ルートの `build` が実行されず、それによって未実施の作業が残った場合に、スキップされた
   * ルート build が実行するはずだったもの: 委譲先のローカルスクリプト（`rootBuildFanOutScript`
   * 参照）、または複数のコマンドを連結している場合はルート build の全文。構造化しておくのは、
   * note を書き直す `--resume` のマージ時にも再度言及できるようにするため。
   */
  skippedRootBuild?: string;
  /** Packages the compiler asked for that the dependency graph had not predicted. （依存グラフでは予測できず、コンパイラが要求したパッケージ。） */
  widenedWith: string[];
  install: CommandResult | null;
  build: CommandResult[];
  test: CommandResult[];
  /**
   * True when the run was a deliberate `--build-only` probe. Structural,
   * because `--resume`'s nothing-to-resume answer keys on it: a probe's
   * report has no tests and no scope BY CHOICE, and without the stamp that
   * shape is indistinguishable from a completed zero-suite run.
   *
   * 日本語
   * 意図的な `--build-only` の試行（probe）だった場合に true。`--resume` の「再開するものは
   * 無い」という判定がこれを基準にするので構造化データにしている: probe のレポートは
   * 「意図して」テストもスコープも持たず、この印が無いとその形は「スイート 0 個で完了した
   * 実行」と区別できない。
   */
  buildOnly?: boolean;
  /**
   * True when the test phase was ENTERED and ran nothing — the whole-call
   * budget fell below the attempt floor (or the unbuilt closure covered
   * every suite) before the first test command started. Structural for the
   * same reason `buildOnly` is: a single-root run in this state carries no
   * `testScope` and keeps `ok: true` (the build passed), so without the
   * stamp `--resume` read it as a COMPLETED zero-suite run — certifying an
   * existing, unrun suite as finished and dropping the re-run advice that
   * is the only path to ever running it.
   *
   * 日本語
   * テストフェーズに「入ったが」何も実行しなかった場合に true — 最初のテストコマンドが
   * 始まる前に、呼び出し全体の予算が試行の下限を下回った（または未ビルドの閉包がすべての
   * スイートを覆った）。`buildOnly` と同じ理由で構造化している: この状態の単一ルートの実行は
   * `testScope` を持たず `ok: true`（ビルドは成功）のままなので、印が無いと `--resume` は
   * これを「スイート 0 個で完了した実行」と読み、存在するのに未実行のスイートを完了済みと
   * 認定し、それを実行する唯一の道である再実行の助言を捨ててしまっていた。
   */
  endedBeforeTests?: boolean;
  /**
   * What the test phase covered, so the review can state exactly what was and
   * was not run: `workspaces` lists exactly the suites the run executes, and
   * `caveat` — when present — says why that set may be incomplete. Only set
   * for workspace monorepos on a test-running call: a single-package repo's
   * one suite IS its full suite, and a build-only probe runs no tests, so
   * neither may claim a scoping decision it never made.
   *
   * 日本語
   * テストフェーズが何をカバーしたか。レビューが何を実行し何を実行しなかったかを正確に
   * 述べられるようにするためのもの: `workspaces` は実行するスイートを正確に列挙し、
   * `caveat` があればその集合が不完全かもしれない理由を述べる。テストを実行する呼び出しで、
   * ワークスペース型モノレポの場合にのみ設定する: 単一パッケージのリポジトリでは唯一の
   * スイートがそのまま全スイートであり、build-only の probe はテストを実行しないので、
   * どちらも行っていないスコープ判断を主張してはならない。
   */
  testScope?: TestScope;
  /**
   * The dirs whose suite ran only the tests related to the diff (`vitest
   * related`), not the whole suite — read off the test commands, sorted.
   * Absent when every suite ran whole: a script that is not a plain `vitest
   * run`, or a diff the import graph cannot see through (`relatedTests`).
   *
   * 日本語
   * スイート全体ではなく、diff に関連するテストだけ（`vitest related`）を実行した
   * ディレクトリ — テストコマンドから読み取り、ソート済み。すべてのスイートを丸ごと
   * 実行した場合は存在しない: 素の `vitest run` ではないスクリプトや、import グラフで
   * 見通せない diff（`relatedTests` 参照）の場合。
   */
  relatedTests?: string[];
  /**
   * Why every suite ran whole where a related run could have stood in — the
   * diff changes what no import graph sees through (`wholeSuiteReason`).
   * Absent when a suite ran related, or when none could have.
   *
   * 日本語
   * related 実行で代替できたはずのところを、すべてのスイートを丸ごと実行した理由 —
   * diff がどの import グラフからも見通せないものを変更している（`wholeSuiteReason`）。
   * いずれかのスイートが related で実行された場合や、どれもできなかった場合は存在しない。
   */
  wholeSuiteReason?: string;
  /**
   * True when every build and test command exited 0. An install that exits non-zero
   * but leaves a usable tree (a failed `prepare` hook) does NOT set this false — the
   * build below is the authoritative signal, and the `note` explains the install.
   *
   * 日本語
   * すべてのビルドとテストのコマンドが終了コード 0 だった場合に true。非 0 で終了したが
   * 使えるツリーを残したインストール（`prepare` フックの失敗など）はこれを false に
   * しない — 後続のビルドこそが権威ある信号であり、インストールについては `note` が説明する。
   */
  ok: boolean;
  /**
   * Commands killed by the deadline. These are NOT findings: a review must not
   * file "the build timed out" as a defect in someone's pull request.
   *
   * 日本語
   * 期限で kill されたコマンド。これらは指摘（findings）では「ない」: レビューは
   * 「ビルドがタイムアウトした」を誰かのプルリクエストの欠陥として登録してはならない。
   */
  timedOut: string[];
  /** Why the run did what it did, in one line — rendered into the agent's report. （実行がなぜそうなったかを 1 行で — エージェントのレポートに描画される。） */
  note: string;
  /**
   * The run this report belongs to: the tree it ran in, and the commit the
   * plan fetched (absent for a local review, whose plan carries no sha).
   *
   * This is what `--resume` verifies, because the report's PATH is not an
   * identity: `--out` is stable per PR across review rounds, `fetch-pr`'s
   * stale-sweep removes only the worktree and branch ref, and the review's
   * own cleanup runs post-review — so a round that dies between the report
   * write and cleanup (the interrupted state `--resume` exists for) leaves a
   * well-shaped report behind for the NEXT round to find. Resuming it would
   * keep the old commit's passing entries on the new round's tree —
   * certifying old-commit passes for the new commit — and skip the install
   * the fresh worktree never had.
   *
   * `plan` is the per-round discriminator every mode has. A LOCAL review
   * recreates nothing the other two clauses can see — its plan carries no
   * sha, and its worktree is the project root, never destroyed — so a stale
   * report from an interrupted local round matched all three and certified
   * pre-edit results for the edited tree. Every round writes its plan afresh
   * (capture-local locally, fetch-pr for a PR), so the plan file's mtime
   * separates rounds in both modes; within one round nothing rewrites it
   * between the fresh call and a resume.
   *
   * `tree` is the part path and sha cannot supply: `fetch-pr` DESTROYS and
   * recreates the worktree every round, at the same path, for the same sha —
   * so a stale report from an interrupted round matches both and is admitted
   * onto a bare tree with no node_modules and no dist, whose every suite then
   * fails with resolution errors framed as candidate PR Criticals. The inode
   * and birth time of the worktree root name the INSTANCE: a recreated
   * directory keeps the path and changes both. No legitimate continuation
   * crosses a recreation — the valid resumes all happen inside one round,
   * on the tree the first call ran in.
   *
   * 日本語
   * このレポートが属する実行: 実行したツリーと、プランが取得したコミット（ローカル
   * レビューではプランに sha が無いので存在しない）。
   *
   * これこそ `--resume` が検証するものである。レポートの「パス」は同一性を表さないからだ:
   * `--out` はレビューラウンドをまたいで PR ごとに固定で、`fetch-pr` の古いものの掃除は
   * worktree とブランチ参照しか消さず、レビュー自身の後片付けはレビュー後に走る — なので
   * レポート書き込みと後片付けの間で死んだラウンド（`--resume` が想定する中断状態）は、
   * 次のラウンドが見つける整った形のレポートを残す。それを再開すると、古いコミットの成功
   * エントリを新しいラウンドのツリーに持ち込み — 古いコミットの成功を新しいコミットに対して
   * 認定し — 新しい worktree が一度も実行していないインストールをスキップしてしまう。
   *
   * `plan` はどのモードにもあるラウンドごとの識別子である。ローカルレビューは、他の 2 つの
   * 条件から見えるものを何も作り直さない — プランに sha が無く、worktree はプロジェクト
   * ルートで決して破棄されない — ので、中断したローカルラウンドの古いレポートは 3 条件
   * すべてに一致し、編集前の結果を編集後のツリーに対して認定していた。すべてのラウンドは
   * プランを新しく書く（ローカルでは capture-local、PR では fetch-pr）ので、プランファイルの
   * mtime がどちらのモードでもラウンドを区別する。1 ラウンド内では、初回呼び出しと再開の
   * 間に何もそれを書き直さない。
   *
   * `tree` はパスと sha では提供できない部分: `fetch-pr` は毎ラウンド、同じパス・同じ sha で
   * worktree を「破棄して」作り直す — なので中断したラウンドの古いレポートは両方に一致し、
   * node_modules も dist も無い裸のツリーに受け入れられ、そこではすべてのスイートが
   * 解決エラーで失敗し、PR の Critical 候補として扱われてしまう。worktree ルートの inode と
   * 作成時刻（birth time）が「インスタンス」を識別する: 作り直されたディレクトリはパスを
   * 保ったまま両方が変わる。正当な継続が作り直しをまたぐことはない — 正当な再開はすべて
   * 1 ラウンドの中、最初の呼び出しが走ったツリー上で起きる。
   */
  run?: {
    sha?: string;
    root: string;
    tree?: { ino: number; birth: number };
    /** The plan file's mtimeMs, rounded — the per-round discriminator. （プランファイルの mtimeMs を丸めた値 — ラウンドごとの識別子。） */
    plan?: number;
  };
  /** Structured execution boundary metadata (trust class, backend, escalations, teardown). （構造化された実行境界のメタデータ（信頼クラス、バックエンド、権限昇格、後片付け）。） */
  executionBoundary?: ReviewExecutionBoundary;
}

/** Output kept per command: the head and tail, which is where a failure names itself. （コマンドごとに保持する出力: 先頭と末尾。失敗が自らを名乗るのはそこだから。） */
const KEEP_HEAD = 2_000;
const KEEP_TAIL = 6_000;

/**
 * Did this spawn die on its deadline?
 *
 * Exported so `test-delta`'s rerun asks the SAME question rather than
 * re-deriving it — a copy there used `error.message.includes('ETIMEDOUT')`,
 * which misses an external SIGTERM and fed a silent "base is green".
 *
 * 日本語
 * この spawn は期限で死んだか？
 *
 * `test-delta` の再実行が独自に導出し直すのではなく「同じ」問いを使えるよう export して
 * いる — 以前そこにあったコピーは `error.message.includes('ETIMEDOUT')` を使っており、
 * 外部からの SIGTERM を見逃して、黙って「ベースはグリーン」と判断させていた。
 * 【補足】spawnSync() は timeout 超過時に SIGTERM で子プロセスを止め、error.code に
 * 'ETIMEDOUT' を設定する。シグナルが SIGTERM かつ status が null の場合も期限切れとみなす。
 */
export function spawnTimedOut(r: {
  error?: Error;
  signal?: NodeJS.Signals | null;
  status?: number | null;
}): boolean {
  return (
    (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' ||
    (r.signal === 'SIGTERM' && r.status === null)
  );
}

/** The module-resolution errors the widening loop reads to grow the build set. （拡張ループがビルド集合を広げるために読む、モジュール解決エラー。） */
const MODULE_ERROR_RE = /Cannot find module '[^']+'|Could not resolve "[^"]+"/;

/**
 * Runner summary lines, rescued from a trimmed middle like module errors are.
 *
 * On a FAILING suite the failure details land in the tail and push the
 * `Tests  3 failed | 1132 passed` summary into the omitted middle — measured on
 * a live review of PR #8176, where `test-plan`'s count check found no summary
 * anywhere in an 8 000-char report of a 3-failure run. The summary is the one
 * line that says what the whole run amounted to; keep it.
 *
 * 日本語
 * テストランナーのサマリー行。モジュールエラーと同様に、切り詰められた中間部から救出する。
 *
 * 失敗するスイートでは失敗の詳細が末尾に来て、`Tests  3 failed | 1132 passed` という
 * サマリーを省略される中間部へ押し出す — PR #8176 の実際のレビューで測定したところ、
 * 3 件失敗した実行の 8,000 文字のレポートのどこにも、`test-plan` の件数チェックが
 * サマリーを見つけられなかった。サマリーは実行全体の結果を述べる唯一の行なので保持する。
 */
const RUNNER_SUMMARY_RE = /^\s*(?:Tests?|Test Files):?\s+\d/;

/** SGR color sequences — stripped per line before the summary test, because a
 *  real runner interleaves them BETWEEN tokens (`Tests\x1b[2m  \x1b[22m3 failed`),
 *  where no anchored pattern can step over them. The rescued line itself keeps
 *  its original bytes.
 *
 *  日本語
 *  SGR カラーシーケンス（ANSI のエスケープ色指定）— サマリー判定の前に行ごとに取り除く。
 *  実際のランナーはトークンの「間」にこれを挟み込む（`Tests\x1b[2m  \x1b[22m3 failed`）
 *  ため、行頭固定のパターンでは越えられないからである。救出された行自体は元のバイト列を
 *  保持する。 */
// eslint-disable-next-line no-control-regex -- ESC is the character under test
const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;

// 【補足】出力を「先頭 KEEP_HEAD 文字＋末尾 KEEP_TAIL 文字」に切り詰める。省略した中間部
// からは、モジュール解決エラー行とランナーのサマリー行だけを最大 RESCUE_MAX 行まで救出し、
// 省略マーカーと一緒に挟み込む。CommandResult.output を作るときに使われる。
export function trimOutput(s: string): string {
  if (s.length <= KEEP_HEAD + KEEP_TAIL) return s;
  const middle = s.slice(KEEP_HEAD, s.length - KEEP_TAIL);
  // Rescue module-resolution errors from the omitted middle. The widening loop
  // reads this trimmed output to decide what to add to the build set — a `Cannot
  // find module` line lost to trimming (a long TypeScript log can push one past the
  // head and before the tail) would end the widening early and surface a real
  // graph gap as a false build error. Report stays bounded; the signal survives.
  // CAPPED: the rescue exists to save a handful of summary/module-error lines,
  // and an uncapped predicate made the whole trim a no-op on 40k lines of
  // `Test <n>: …` prose (measured in review — 1.6 MB in, 1.6 MB out). Past the
  // cap the trim's bounded-output contract wins and the rest stays omitted.
  //
  // 日本語
  // 省略される中間部からモジュール解決エラーを救出する。拡張ループはこの切り詰め済み出力を
  // 読んでビルド集合に何を足すかを決める — 切り詰めで失われた `Cannot find module` 行
  // （長い TypeScript のログは、それを先頭保持分の後・末尾保持分の前へ押し出しうる）は
  // 拡張を早期終了させ、本物のグラフの欠落を偽のビルドエラーとして見せてしまう。レポートは
  // 上限内に収まり、信号は生き残る。
  // 上限あり: 救出は少数のサマリー行／モジュールエラー行を救うためのもので、上限の無い
  // 判定条件では `Test <n>: …` という文章 4 万行に対して切り詰め全体が無意味になっていた
  // （レビューで測定 — 1.6 MB 入って 1.6 MB 出た）。上限を超えたら切り詰めの「出力上限」
  // 契約が優先され、残りは省略されたままになる。
  const RESCUE_MAX = 40;
  const rescued = middle
    .split('\n')
    .filter(
      (l) =>
        MODULE_ERROR_RE.test(l) ||
        RUNNER_SUMMARY_RE.test(l.replace(ANSI_SGR_RE, '')),
    )
    .slice(0, RESCUE_MAX);
  const omitted = s.length - KEEP_HEAD - KEEP_TAIL;
  const marker = rescued.length
    ? `\n\n... [${omitted} characters omitted; module-resolution errors and runner summaries kept] ...\n${rescued.join('\n')}\n\n`
    : `\n\n... [${omitted} characters omitted] ...\n\n`;
  return s.slice(0, KEEP_HEAD) + marker + s.slice(-KEEP_TAIL);
}

/**
 * The environment every build/test/install command runs under.
 *
 * `QWEN_SKIP_PREPARE` is the load-bearing entry, and it is exported and tested so
 * a future edit to this env cannot silently drop it. Without it, `npm ci` builds
 * the whole project through this repo's `prepare` hook — `npm run build` + `npm
 * run bundle` over every workspace, ~190s — which is entirely wasted, because this
 * command does its own *scoped* build right after. `prepare.js` reads this exact
 * flag, and its own comment names this exact case: "Release workflow jobs set this
 * when they run explicit build/bundle steps after npm ci." In a TUI A/B on PR
 * #6866 the install-time full build was the single largest thing left in Agent 7.
 * Harmless on any repo that does not read it.
 *
 * `heapMb` is the heap a build or install command gets — see
 * `declaredBuildHeapMb` — at least: a channel that already sets more keeps
 * it, as the root build would never have run below the declared one. A Web
 * Shell review cannot set it from outside: `qwen serve` drops an inherited
 * `NODE_OPTIONS`.
 *
 * Two channels reach a lifecycle script, and each is raised on its own,
 * keeping everything else it says. `NODE_OPTIONS`, unless npm has
 * `node-options` of its own (`npmNodeOptions`, as npm computes them in this
 * environment) — then npm REPLACES the script's `NODE_OPTIONS` with those, so
 * they are raised too and handed back through `npm_config_node_options`,
 * which outranks every `.npmrc`.
 *
 * 日本語
 * すべての build/test/install コマンドが実行される環境変数。
 *
 * `QWEN_SKIP_PREPARE` が要となる項目で、将来この env を編集しても黙って消えないように
 * export してテストしている。これが無いと `npm ci` はこのリポジトリの `prepare` フックを
 * 通じてプロジェクト全体をビルドする — 全ワークスペースに対する `npm run build` +
 * `npm run bundle` で約 190 秒 — が、このコマンドは直後に自分で*スコープ付き*ビルドを
 * するので完全に無駄である。`prepare.js` はまさにこのフラグを読み、そのコメント自体が
 * この場合を名指ししている: "Release workflow jobs set this when they run explicit
 * build/bundle steps after npm ci." PR #6866 での TUI の A/B 比較では、インストール時の
 * フルビルドが Agent 7 に残っていた最大の要素だった。これを読まないリポジトリでは無害。
 *
 * `heapMb` はビルドやインストールのコマンドが得るヒープ（`declaredBuildHeapMb` 参照）の
 * 下限: すでにそれより大きく設定しているチャネルはその値を保つ。ルートのビルドが宣言値
 * より小さいヒープで実行されたことは無いはずだからである。Web Shell のレビューは外部から
 * これを設定できない: `qwen serve` は継承した `NODE_OPTIONS` を捨てる。
 *
 * ライフサイクルスクリプトに届くチャネルは 2 つあり、それぞれ他の指定を保ったまま個別に
 * 引き上げる。1 つは `NODE_OPTIONS`。ただし npm 自身が `node-options` を持つ場合
 * （この環境で npm が計算する `npmNodeOptions`）、npm はスクリプトの `NODE_OPTIONS` を
 * それで「置き換える」ので、そちらも引き上げて `npm_config_node_options` 経由で渡し直す。
 * これはどの `.npmrc` よりも優先される。
 * 【補足】`...base` はスプレッド構文で、base の全プロパティをコピーした新しいオブジェクトを
 * 作る（元の process.env は変更しない）。
 */
export function buildRunEnv(
  base: NodeJS.ProcessEnv = process.env,
  heapMb?: number,
  npmNodeOptions?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    CI: '1',
    npm_config_yes: 'true',
    QWEN_SKIP_PREPARE: '1',
  };
  if (heapMb === undefined) return env;
  // Replaced, not appended: with two heap flags the child gets whichever V8
  // reads last.
  // 追記ではなく置換する: ヒープのフラグが 2 つあると、子プロセスには V8 が最後に読んだ
  // ほうが適用されてしまう。
  const nodeOptions = raiseHeap(base['NODE_OPTIONS'] ?? '', heapMb);
  if (nodeOptions !== undefined) env['NODE_OPTIONS'] = nodeOptions;
  const npmOptions =
    npmNodeOptions === undefined
      ? undefined
      : raiseNpmHeap(npmNodeOptions, heapMb);
  if (npmOptions !== undefined) {
    // One spelling: npm reads the variable case-insensitively, and two of
    // them leave the winner to the environment's order.
    // 綴りは 1 つに揃える: npm はこの変数を大文字小文字を区別せずに読むので、2 つあると
    // どちらが勝つかは環境変数の並び順任せになってしまう。
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'npm_config_node_options') delete env[key];
    }
    env['npm_config_node_options'] = npmOptions;
  }
  return env;
}

// 【補足】npmNodeOptions() の問い合わせ結果のキャッシュ。キーは (cwd, isolated,
// NODE_OPTIONS, 問い合わせ用 env) を JSON 化した文字列。npm の起動は数百ミリ秒かかるので、
// 同じツリー・同じ環境での繰り返し問い合わせを避ける（プロセス存続中のみ有効）。
const npmNodeOptionsCache = new Map<string, string | undefined>();

/** What npm needs to start: the host variables a container's query keeps. （npm の起動に必要なもの: コンテナ向け問い合わせで残すホスト側の変数。） */
const NPM_STARTUP_ENV = new Set(['path', 'pathext', 'systemroot', 'comspec']);

/**
 * Stands in for `NODE_OPTIONS` while npm is asked: an option that does
 * nothing, so a preload there neither runs in the query nor prints into its
 * answer.
 *
 * 日本語
 * npm に問い合わせる間、`NODE_OPTIONS` の代わりに置く値: 何もしないオプションなので、
 * そこにある preload（--require など）が問い合わせ中に実行されたり、回答に出力を
 * 混ぜたりしない。
 */
const NODE_OPTIONS_STAND_IN = '--title=qwen-review-node-options';

/** `env` with `name` set to `value`, in one spelling (Windows has `Path`). （`name` を `value` に設定した `env`。綴りは 1 つに揃える（Windows には `Path` がある）。） */
function withEnvVar(
  env: NodeJS.ProcessEnv,
  name: string,
  value: string,
): NodeJS.ProcessEnv {
  const out = Object.fromEntries(
    Object.entries(env).filter(([k]) => k.toUpperCase() !== name),
  );
  out[name] = value;
  return out;
}

/**
 * The `PWD` a command's POSIX shell reports: the directory it starts in, as
 * `getcwd` spells it. (A shell keeps an inherited `PWD` that already names
 * that directory: another spelling of the same place.) `cmd.exe` sets none,
 * so on Windows the inherited one stands: undefined.
 *
 * 日本語
 * コマンドの POSIX シェルが報告する `PWD`: 開始ディレクトリを `getcwd` の綴りで表したもの。
 * （シェルは、継承した `PWD` がすでにそのディレクトリを指していればそれを保つ: 同じ場所の
 * 別の綴りである。）`cmd.exe` は何も設定しないので、Windows では継承値がそのまま使われる:
 * undefined を返す。
 */
function shellPwd(cwd: string): string | undefined {
  if (process.platform === 'win32') return undefined;
  try {
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
}

/**
 * The `node-options` npm hands a lifecycle script in place of its
 * `NODE_OPTIONS`, or undefined when npm has none. Any layer can set it — the
 * tree's `.npmrc`, the user's or the global one, `npm_config_node_options` —
 * so it is asked of npm itself, in the tree the command runs in.
 *
 * npm expands a `${VAR}` in it from its own environment, so it is asked in
 * the command's: `env`, with `PWD` set to `pwd`, the directory the command's
 * shell reports — this process's `PWD` names another. `NODE_OPTIONS` alone is
 * not passed as is: a preload there would run in this npm and print into its
 * answer, so a stand-in goes in its place and the answer gets the real value
 * back. `isolated` asks for a container: the tree's own `.npmrc` only, as its
 * HOME is empty and `containerEnv` passes no npm configuration — and `env` is
 * then the container's, so a `${VAR}` naming a host variable expands as it
 * does there.
 *
 * A query that fails, or answers more than one line, reads as none. Once per
 * tree and environment.
 *
 * 日本語
 * npm がライフサイクルスクリプトに `NODE_OPTIONS` の代わりに渡す `node-options`。npm に
 * 設定が無ければ undefined。どの層でも設定できる — ツリーの `.npmrc`、ユーザーやグローバルの
 * もの、`npm_config_node_options` — ので、コマンドが実行されるツリーで npm 自身に尋ねる。
 *
 * npm はその中の `${VAR}` を自身の環境変数から展開するので、コマンドの環境で尋ねる:
 * `env` に、コマンドのシェルが報告するディレクトリ `pwd` を `PWD` として設定したもの —
 * このプロセスの `PWD` は別の場所を指している。`NODE_OPTIONS` だけはそのまま渡さない:
 * そこにある preload がこの npm 内で実行されて回答に出力を混ぜうるので、代役を置き、回答に
 * 実際の値を戻す。`isolated` はコンテナ向けの問い合わせ: HOME が空で `containerEnv` は npm
 * 設定を渡さないので、ツリー自身の `.npmrc` だけを見る — そして `env` はコンテナのもの
 * なので、ホスト変数を指す `${VAR}` はコンテナ内と同じように展開される。
 *
 * 失敗した問い合わせや、2 行以上を返した問い合わせは「無し」とみなす。ツリーと環境の
 * 組ごとに 1 回だけ問い合わせる。
 * 【補足】引数の `{ env = ..., pwd = ..., isolated = false }: {...} = {}` は、分割代入と
 * デフォルト値を組み合わせた TypeScript の「名前付き引数」風の書き方（Java には無い）。
 */
export function npmNodeOptions(
  cwd: string,
  {
    env = buildRunEnv(process.env),
    pwd = shellPwd(cwd),
    isolated = false,
  }: { env?: NodeJS.ProcessEnv; pwd?: string; isolated?: boolean } = {},
): string | undefined {
  const nodeOptions = Object.entries(env).find(
    ([k]) => k.toUpperCase() === 'NODE_OPTIONS',
  )?.[1];
  let query = pwd === undefined ? env : withEnvVar(env, 'PWD', pwd);
  if (nodeOptions !== undefined) {
    query = withEnvVar(query, 'NODE_OPTIONS', NODE_OPTIONS_STAND_IN);
  }
  const key = JSON.stringify([cwd, isolated, nodeOptions, query]);
  if (npmNodeOptionsCache.has(key)) return npmNodeOptionsCache.get(key);
  const r = spawnSync(
    'npm',
    [
      'config',
      'get',
      'node-options',
      // Two different paths: npm refuses to load one file as both. The
      // global one names a child of the null device, which cannot exist.
      // 2 つは別のパスにする: npm は 1 つのファイルを両方として読み込むことを拒否する。
      // グローバル側は null デバイスの子（存在しえないパス）を指定している。
      ...(isolated
        ? ['--userconfig', devNull, '--globalconfig', join(devNull, 'npmrc')]
        : []),
    ],
    {
      cwd,
      env: query,
      encoding: 'utf8',
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: process.platform === 'win32',
    },
  );
  const value = r.status === 0 ? (r.stdout ?? '').trim() : '';
  const options =
    value === '' ||
    value === 'null' ||
    value === 'undefined' ||
    /[\r\n]/.test(value)
      ? undefined
      : value.split(NODE_OPTIONS_STAND_IN).join(nodeOptions ?? '');
  npmNodeOptionsCache.set(key, options);
  return options;
}

/**
 * The environment a command runs with outside a container: `buildRunEnv`,
 * with npm's own `node-options` read in that same environment.
 *
 * 日本語
 * コンテナ外でコマンドを実行するときの環境: `buildRunEnv` に、同じ環境で読み取った npm
 * 自身の `node-options` を反映したもの。
 */
function directRunEnv(
  cwd: string,
  heapMb: number | undefined,
): NodeJS.ProcessEnv {
  const env = buildRunEnv(process.env, heapMb);
  if (heapMb === undefined) return env;
  return buildRunEnv(process.env, heapMb, npmNodeOptions(cwd, { env }));
}

/**
 * The shell a POSIX command runs under: it runs the command, and when the
 * deadline's SIGTERM (or an interrupt) arrives it kills the command's whole
 * process tree before dying of that same signal. (On an interrupt, bash
 * before 5.0, which is macOS's `/bin/sh`, exits 130 instead.) Exported for
 * its tests; `$1` is the command.
 *
 * `spawnSync` signals only its own child. A test runner's workers are that
 * child's grandchildren, so a suite the deadline killed left them reparented
 * to init and still running, outside every process tree this pipeline
 * measures or cleans up. Measured on an 8-CPU machine: a killed `packages/cli`
 * suite left 7 vitest workers that grew to 28 GB in four minutes, until the
 * kernel's OOM killer started taking processes.
 *
 * The tree is read while it is still a tree: the walk runs before anything in
 * it dies, so nothing has been reparented yet. The `stat` files go through
 * `cat`, which skips one whose process exited after the glob. Handed the files
 * itself, awk stops at the first it cannot open (mawk, gawk and busybox awk
 * all do) and never reads the rest, so on a busy machine, where something
 * exits during almost every walk, the command's tree went unkilled. Same
 * process group as before, so a signal to the caller's group still reaches
 * every process directly.
 * The command runs as a background job, which a POSIX shell starts with
 * SIGINT ignored — hence the INT trap, without which a Ctrl+C would leave the
 * suite running. Its exit status is the command's, as under `sh -c`.
 *
 * The traps go in before the job starts, so a signal can no longer land
 * between the job's start and the traps and kill only the shell. What is left
 * is the step between the fork and `c=$!`; a signal there finds `c` empty and
 * reaps nothing. Reading `$!` in the trap instead would close that too, but
 * zsh expands `$!` to 0 before any job, and the walk from pid 0 is every
 * process on the machine. macOS's `/bin/sh` runs zsh when
 * `/private/var/select/sh` points at it (see sh(1)); it points at bash by
 * default.
 *
 * 日本語
 * POSIX のコマンドを実行するシェルスクリプト: コマンドを実行し、期限の SIGTERM（または
 * 割り込み）が届いたら、同じシグナルで自分が死ぬ前にコマンドのプロセスツリー全体を kill
 * する。（割り込み時、macOS の `/bin/sh` である 5.0 より前の bash は代わりに 130 で終了する。）
 * テストのために export している。`$1` がコマンド。
 *
 * `spawnSync` がシグナルを送るのは自分の子プロセスだけである。テストランナーのワーカーは
 * その子の孫なので、期限で kill されたスイートはワーカーを init に付け替えられたまま
 * 走らせ続け、このパイプラインが測定・後片付けするどのプロセスツリーからも外れていた。
 * 8 CPU のマシンで測定したところ、kill された `packages/cli` のスイートが vitest ワーカーを
 * 7 個残し、4 分で 28 GB まで膨らみ、カーネルの OOM キラーがプロセスを殺し始めた。
 *
 * ツリーはまだツリーであるうちに読む: 走査はその中の何かが死ぬ前に行うので、まだ何も
 * 付け替えられていない。`stat` ファイルは `cat` を通す。cat はグロブ展開後に終了した
 * プロセスのファイルを読み飛ばす。awk にファイルを直接渡すと、最初に開けないファイルで
 * 止まって（mawk、gawk、busybox awk いずれも）残りを読まないので、ほぼ毎回の走査中に何かが
 * 終了する忙しいマシンでは、コマンドのツリーが kill されずに残っていた。プロセスグループは
 * 以前と同じなので、呼び出し元のグループへのシグナルは引き続き全プロセスに直接届く。
 * コマンドはバックグラウンドジョブとして実行される。POSIX シェルはバックグラウンドジョブを
 * SIGINT 無視で起動する — だから INT の trap が必要で、それが無いと Ctrl+C でスイートが
 * 走り続ける。終了ステータスは `sh -c` と同様にコマンドのものになる。
 *
 * trap はジョブ開始前に設定するので、ジョブ開始と trap 設定の間にシグナルが届いてシェル
 * だけが死ぬことはもう無い。残るのは fork から `c=$!` までの間で、そこでシグナルが届くと
 * `c` は空で何も回収しない。trap 内で `$!` を読めばそれも塞げるが、zsh はジョブ開始前の
 * `$!` を 0 に展開し、pid 0 からの走査はマシン上の全プロセスになってしまう。macOS の
 * `/bin/sh` は `/private/var/select/sh` が zsh を指していれば zsh を実行する（sh(1) 参照）。
 * デフォルトでは bash を指している。
 * 【補足】スクリプトの手順:
 *   1. reap(): /proc/<pid>/stat（無ければ ps）から pid→ppid の対応を読み、awk で root から
 *      幅優先探索して子孫すべてを列挙し、kill -KILL する。
 *   2. TERM / INT の trap で reap を呼んだ後、trap を解除して自分に同じシグナルを送り直す
 *      （呼び出し元からは「そのシグナルで死んだ」と見える）。
 *   3. `( eval "$cmd" ) &` でコマンドをバックグラウンド起動し、`wait` でその終了を待つ。
 */
export const REAPING_SHELL = `cmd=$1
shift
reap() {
  [ -n "$1" ] || return 0
  { if [ -r /proc/self/stat ]; then
      cat /proc/[0-9]*/stat 2>/dev/null |
        awk '{ s = $0; sub(/^.*\\) /, "", s); split(s, f, " "); print $1, f[2] }'
    else
      ps -A -o pid= -o ppid=
    fi; } |
    awk -v root="$1" '
      { kids[$2] = kids[$2] " " $1 }
      END {
        n = 1; q[1] = root
        for (i = 1; i <= n; i++) { m = split(kids[q[i]], k, " "); for (j = 1; j <= m; j++) q[++n] = k[j] }
        for (i = 1; i <= n; i++) print q[i]
      }' |
    xargs kill -KILL 2>/dev/null
}
c=
trap 'reap "$c"; trap - TERM; kill -TERM $$' TERM
trap 'reap "$c"; trap - INT; kill -INT $$' INT
( eval "$cmd" ) &
c=$!
wait "$c"`;

/**
 * Exported for the one thing an injected `exec` cannot cover: that the failing
 * set is measured HERE, off the raw text, and survives a trim that drops the
 * FAIL lines it was parsed from.
 *
 * 日本語
 * 注入された `exec` ではカバーできない唯一の点のために export している: 失敗集合が
 * 「ここ」で生テキストから測定され、それをパースした元の FAIL 行を落とす切り詰めの後も
 * 生き残ること。
 * 【注意: 実装との差異】この JSDoc は直後の containerised()（非 export）の説明ではなく、
 * 位置がずれている。内容からは export されている run() について述べたものと思われる【推測】。
 */
/**
 * The container argv for one reviewed-repository command, or null to run it
 * directly.
 *
 * Null covers three cases and they are not the same thing: the policy is off
 * (today's behaviour), no runtime answered under `auto`, or this command's cwd
 * is not inside a review temp dir — which is the case for a `/review` of a
 * local checkout, where the tree under test IS the user's own working copy and
 * there is no `.qwen/tmp` sibling layout to mount. The `required` policy is
 * NOT handled here: refusing is the caller's decision, because only the caller
 * knows what evidence it is about to mark unavailable.
 *
 * 日本語
 * レビュー対象リポジトリの 1 コマンドを実行するためのコンテナ用 argv。直接実行する場合は null。
 *
 * null は 3 つの場合をカバーし、それらは同じことではない: ポリシーがオフ（現在の既定の
 * 挙動）、`auto` でどのランタイムも応答しなかった、またはこのコマンドの cwd がレビュー用の
 * 一時ディレクトリの中にない — ローカルチェックアウトに対する `/review` がこれに当たり、
 * テスト対象のツリーはユーザー自身の作業コピーそのもので、マウントすべき `.qwen/tmp` の
 * 兄弟配置が無い。`required` ポリシーはここでは扱わない: 拒否するかどうかは呼び出し元の
 * 判断である。どの証拠を「利用不可」とするところなのかを知っているのは呼び出し元だけだからだ。
 */
function containerised(
  command: string,
  cwd: string,
  kind: CommandKind,
  heapMb: number | undefined,
  trustContext?: ReviewTrustInput,
): {
  file: string;
  args: string[];
  name: string;
  runtime: ContainerRuntime;
} | null {
  const verdict = sandboxVerdict(undefined, undefined, undefined, trustContext);
  if (verdict.kind !== 'container') return null;
  const tmpDir = mountRootFor(cwd);
  if (tmpDir === null) return null;
  // The CANONICAL spelling, matching the mount: the bind mount is created from
  // the root's realpath, so a lexical `--workdir` names a directory the
  // container does not have and every command fails before it starts.
  // マウントと一致する「正規化された」綴りを使う: バインドマウントはルートの realpath から
  // 作られるので、字面どおりの `--workdir` はコンテナ内に存在しないディレクトリを指し、
  // すべてのコマンドが開始前に失敗してしまう。
  const workdir = containerPathFor(cwd);
  if (workdir === null) return null;
  const name = containerName();
  // npm is asked in the container's environment: its own entries, and of the
  // host's only what npm needs to start.
  // npm への問い合わせはコンテナの環境で行う: コンテナ自身のエントリと、ホスト側からは
  // npm の起動に必要なものだけ。
  const containerQueryEnv = (): NodeJS.ProcessEnv => ({
    ...Object.fromEntries(
      Object.entries(process.env).filter(([k]) =>
        NPM_STARTUP_ENV.has(k.toLowerCase()),
      ),
    ),
    ...Object.fromEntries(
      containerCommandEnv({ tmpDir, kind, heapMb }).map((entry) => {
        const eq = entry.indexOf('=');
        return [entry.slice(0, eq), entry.slice(eq + 1)];
      }),
    ),
  });
  return {
    ...containerCommand(command, {
      cwd: workdir,
      tmpDir,
      kind,
      ...(heapMb === undefined
        ? {}
        : {
            heapMb,
            npmNodeOptions: npmNodeOptions(cwd, {
              env: containerQueryEnv(),
              pwd: workdir,
              isolated: true,
            }),
          }),
      name,
      runtime: verdict.runtime,
      rootless: runtimeIsRootless(verdict.runtime),
      image: reviewSandboxImage(),
    }),
    name,
    runtime: verdict.runtime,
  };
}

// 【補足】microVM（軽量仮想マシン）バックエンドで、1 回の build-test 呼び出し中の複数
// コマンドが同じゲストセッションを再利用するための状態。initialized は最初のコマンドで
// セッションが確立済みか、installed はインストール済みか、を表す。
export interface MicrovmBuildSession {
  sessionId: string;
  socketPath: string;
  initialized: boolean;
  installed: boolean;
  /** Whether the session-bound close frame was acknowledged intact. （セッションに紐づく close フレームが完全な形で確認応答されたか。） */
  closeStatus?: 'clean' | 'partial' | 'failed';
  /** Why cleanup could not be verified (e.g. guest peer protocol skew). （後片付けを検証できなかった理由（例: ゲスト側とのプロトコルのずれ）。） */
  closeReason?: string;
}

// 【補足】1 つのコマンドを実行して CommandResult を返す中核関数。サンドボックス判定
// （sandboxVerdict）に応じて (1) microVM ゲスト、(2) コンテナ、(3) ホストでの直接実行
// （REAPING_SHELL 経由）のいずれかで実行する。kind は 'install' | 'build' | 'test' のいずれかで、
// ヒープ設定や環境変数の選択に影響する。同期（spawnSync）なので呼び出し中はイベントループを
// ブロックする点に注意。
export function run(
  command: string,
  cwd: string,
  timeoutMs: number,
  kind: CommandKind = 'test',
  trustContext?: ReviewTrustInput,
  vmSession?: MicrovmBuildSession,
): CommandResult {
  const started = Date.now();
  // spawnSync validates `timeout` as an unsigned integer: the adapters'
  // budget arithmetic can hand it a fractional value (a decimal --timeout
  // or --budget), which throws ERR_OUT_OF_RANGE and kills the whole call
  // with no report, or zero, which arms no kill timer at all. Coerce once
  // at the one boundary every command crosses.
  // spawnSync は `timeout` を符号なし整数として検証する: adapter の予算計算は小数
  // （小数の --timeout や --budget）を渡しうる。それは ERR_OUT_OF_RANGE を投げて呼び出し
  // 全体をレポート無しで落とす。0 なら kill タイマーがまったく設定されない。すべての
  // コマンドが通る唯一の境界で、一度だけ正規化する。
  const deadlineMs = Math.max(1, Math.round(timeoutMs));
  // This is the reviewed repository's own command — `npm ci` with whatever
  // install scripts the PR committed, its build, its suite — so it is the
  // thing #9556 is about. `containerised` returns null when the run is not
  // sandboxed, and the direct spawn below is unchanged for that case.
  // A build or an install gets the heap the root build declares; an install
  // because `npm ci` runs `prepare`, which is the whole-project build on many
  // repos.
  // これはレビュー対象リポジトリ自身のコマンド — PR がコミットした任意のインストール
  // スクリプト付きの `npm ci`、そのビルド、そのスイート — なので、まさに #9556 が扱う
  // ものである。`containerised` はサンドボックス化されない場合に null を返し、その場合の
  // 下の直接 spawn は変わらない。
  // ビルドとインストールには、ルートのビルドが宣言するヒープを与える。インストールにも
  // 与えるのは、`npm ci` が `prepare` を実行し、多くのリポジトリでそれがプロジェクト全体の
  // ビルドだからである。
  const heapMb = kind === 'test' ? undefined : declaredBuildHeapMb(cwd);
  const verdict = sandboxVerdict(undefined, undefined, undefined, trustContext);
  // 【補足】microVM バックエンド: ゲスト VM 内でコマンドを実行する。vmSession があれば
  // 2 回目以降は既存のワークスペースを 'reuse'、初回は cwd を渡して 'replace'（作り直し）する。
  // タイムアウト・プロトコルエラー時は VM ワーカーを回収（reap）して teardownStatus を記録する。
  if (verdict.kind === 'microvm') {
    const guestEnv = guestCommandEnv(kind, heapMb);
    const useReuse = Boolean(vmSession?.initialized);
    const bridgeResult = executeViaGuestBridgeSync(verdict.socketPath, {
      command,
      kind,
      timeoutMs: deadlineMs,
      env: guestEnv,
      ...(useReuse ? {} : { workspaceDir: cwd }),
      ...(vmSession
        ? {
            workspaceSessionId: vmSession.sessionId,
            workspaceMode: useReuse ? 'reuse' : 'replace',
          }
        : {}),
    });
    let markerFault = false;
    if (vmSession && !bridgeResult.timedOut && !bridgeResult.protocolError) {
      vmSession.initialized = true;
      if (kind === 'install') {
        // Verify the installer's real completeness marker inside the guest
        // session (never on the host worktree, which is not mounted RW).
        // インストーラーの本物の完了マーカーをゲストセッション内で検証する（ホスト側の
        // worktree では決して検証しない。そこは読み書き可能でマウントされていないため）。
        // 【補足】pnpm なら node_modules/.modules.yaml、npm なら node_modules/.package-lock.json。
        const marker =
          lockfileInstaller(cwd) === 'pnpm'
            ? '.modules.yaml'
            : '.package-lock.json';
        const markerCheck = executeViaGuestBridgeSync(verdict.socketPath, {
          command: `test -f node_modules/${marker}`,
          kind: 'test',
          timeoutMs: Math.min(5_000, deadlineMs),
          env: guestCommandEnv('test'),
          workspaceSessionId: vmSession.sessionId,
          workspaceMode: 'reuse',
        });
        markerFault =
          markerCheck.timedOut || Boolean(markerCheck.protocolError);
        vmSession.installed =
          markerCheck.ok &&
          !markerCheck.timedOut &&
          !markerCheck.protocolError &&
          markerCheck.exitCode === 0;
      }
    }
    let teardownStatus: ReviewTeardownStatus | undefined;
    if (bridgeResult.timedOut || bridgeResult.protocolError || markerFault) {
      teardownStatus = verdict.workerPidFile
        ? reapVmWorker({
            pidFile: verdict.workerPidFile,
            expectedExeTokens: [verdict.backend],
          }).status
        : 'partial';
    }
    const raw =
      `${bridgeResult.stdout}${bridgeResult.stderr}` +
      (bridgeResult.protocolError
        ? `${bridgeResult.stdout || bridgeResult.stderr ? '\n' : ''}[microvm-bridge ${verdict.backend}] ${bridgeResult.protocolError}\n`
        : '');
    const failingFiles = failingFilesOf(raw, cwd);
    const heapExhausted = bridgeResult.exitCode !== 0 && heapBannerIn(raw);
    const spawnError = bridgeResult.timedOut
      ? undefined
      : bridgeResult.protocolError
        ? 'EPROTO'
        : undefined;
    return {
      command,
      exitCode: bridgeResult.protocolError ? null : bridgeResult.exitCode,
      seconds: Math.round((Date.now() - started) / 1000),
      timedOut: bridgeResult.timedOut,
      output: trimOutput(raw),
      deadlineMs,
      ...(failingFiles.length > 0 ? { failingFiles } : {}),
      ...(heapExhausted ? { heapExhausted } : {}),
      ...(bridgeResult.signal ? { signal: bridgeResult.signal } : {}),
      ...(spawnError ? { spawnError } : {}),
      ...(teardownStatus !== undefined ? { teardownStatus } : {}),
    };
  }
  const boxed = containerised(command, cwd, kind, heapMb, trustContext);
  const r = boxed
    ? spawnSync(boxed.file, boxed.args, {
        cwd,
        encoding: 'utf8',
        timeout: deadlineMs,
        maxBuffer: 64 * 1024 * 1024,
        // SIGKILL, not the default SIGTERM, and only on the boxed branch.
        // `spawnSync` sends its `killSignal` at the deadline and then WAITS for
        // the child to exit — so an attached runtime client that forwards the
        // signal and keeps waiting on a workload whose own trap ignores it
        // never returns, and the `killContainer` below is never reached. That
        // is what made the round-4 machinery unreachable rather than wrong.
        // SIGKILL cannot be ignored, so the client dies, the call returns, and
        // the container is then reaped BY NAME at the daemon — which is where
        // the deadline had to be enforced all along.
        // デフォルトの SIGTERM ではなく SIGKILL、しかもコンテナ分岐でだけ。`spawnSync` は
        // 期限に `killSignal` を送り、その後子プロセスの終了を「待つ」— なので、シグナルを
        // 転送してワークロードを待ち続けるアタッチ型のランタイムクライアントは、ワークロード
        // 自身の trap がシグナルを無視すると決して戻らず、下の `killContainer` に到達しない。
        // これが round-4 の仕組みを「間違っていた」のではなく「到達不能」にしていた原因
        // である。SIGKILL は無視できないのでクライアントは死に、呼び出しは戻り、その後
        // コンテナはデーモン側で「名前で」回収される — 期限はもともとそこで強制すべき
        // だった。
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'pipe', 'pipe'],
        // NOT `buildRunEnv()`: the container gets an allowlist instead (see
        // `containerEnv`; a build's declared heap rides in the argv, see
        // `containerCommand`), and this env is the RUNTIME CLIENT's — the caller's
        // PATH and nothing from the review, minus the daemon-selecting
        // variables a repository could have shipped in its own `.env`.
        // `buildRunEnv()` では「ない」: コンテナには代わりに許可リストを渡す
        // （`containerEnv` 参照。ビルドの宣言ヒープは argv に載る。`containerCommand`
        // 参照）。この env はランタイムクライアント（docker/podman 等の CLI）用のもの —
        // 呼び出し元の PATH で、レビュー由来のものは含めず、リポジトリが自身の `.env` に
        // 仕込めたかもしれないデーモン選択用の変数も除く。
        env: runtimeClientEnv(),
      })
    : spawnSync(
        // `shell: true` on Windows, where there is no process tree to walk
        // from a shell; everywhere else, the shell that cleans up after a
        // killed command — see `REAPING_SHELL`.
        // Windows では `shell: true`（シェルから辿れるプロセスツリーが無いため）。それ以外
        // では kill されたコマンドの後片付けをするシェルを使う — `REAPING_SHELL` 参照。
        process.platform === 'win32' ? command : '/bin/sh',
        process.platform === 'win32'
          ? []
          : ['-c', REAPING_SHELL, 'sh', command],
        {
          cwd,
          shell: process.platform === 'win32',
          encoding: 'utf8',
          timeout: deadlineMs,
          maxBuffer: 64 * 1024 * 1024,
          // A build that asks a question is a build that hangs until the deadline.
          // 質問してくる（入力待ちになる）ビルドは、期限までハングするビルドである。
          // 【補足】そのため stdin は 'ignore' にして入力待ちを起こさせない。
          stdio: ['ignore', 'pipe', 'pipe'],
          env: directRunEnv(cwd, heapMb),
        },
      );
  let teardownStatus: ReviewTeardownStatus | undefined;
  if (boxed && boxedRunLeftContainer(r.status)) {
    // The deadline killed the CLIENT; the container outlives it — see the
    // `--name` comment in `containerCommand`. Reach the daemon and verify the
    // container stopped, then record the teardown result.
    // 期限が kill したのはクライアントで、コンテナはそれより長生きする —
    // `containerCommand` の `--name` に関するコメント参照。デーモンに接続してコンテナが
    // 停止したことを確認し、後片付けの結果を記録する。
    teardownStatus = reapContainer(boxed.runtime, boxed.name).status;
  }
  // `spawnSync` sets `error.code === 'ETIMEDOUT'` when the deadline fired — that is
  // the authoritative signal. The `SIGTERM`/null-status pair is only a fallback: it
  // also matches an external SIGTERM (a container stop), and it misses a non-default
  // `killSignal`. Check the authoritative one first.
  // 期限が発動すると `spawnSync` は `error.code === 'ETIMEDOUT'` を設定する — これが
  // 権威ある信号である。`SIGTERM` と null ステータスの組はフォールバックにすぎない:
  // 外部からの SIGTERM（コンテナ停止）にも一致し、デフォルト以外の `killSignal` は
  // 見逃す。権威ある方を先に調べる。
  const timedOut = spawnTimedOut(r);
  const raw = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  // Parsed from `raw`, not from the trimmed field below — that is the whole
  // point (see CommandResult.failingFiles). Omitted when empty so an install or
  // a build, which name no test file, does not carry an empty list; a consumer
  // reads absent as "this seam supplied no measurement" and falls back to
  // re-parsing `output`, exactly as it did before this field existed.
  // 下の切り詰め済みフィールドではなく `raw` からパースする — それがこの項目の要点で
  // ある（CommandResult.failingFiles 参照）。空なら省略するので、テストファイルを名指し
  // しないインストールやビルドは空リストを持たない。利用側は「無い」を「この経路は測定値を
  // 提供しなかった」と読み、この項目ができる前と同じく `output` の再パースにフォール
  // バックする。
  const failingFiles = failingFilesOf(raw, cwd);
  const heapExhausted = r.status !== 0 && heapBannerIn(raw);
  const signal = r.status === null ? r.signal : null;
  const spawnError = timedOut
    ? undefined
    : (r.error as NodeJS.ErrnoException | undefined)?.code;
  return {
    command,
    exitCode: r.status,
    seconds: Math.round((Date.now() - started) / 1000),
    timedOut,
    output: trimOutput(raw),
    deadlineMs,
    ...(failingFiles.length > 0 ? { failingFiles } : {}),
    ...(heapExhausted ? { heapExhausted } : {}),
    ...(signal ? { signal } : {}),
    ...(spawnError ? { spawnError } : {}),
    ...(teardownStatus !== undefined ? { teardownStatus } : {}),
  };
}

// 【補足】再エクスポート（re-export）。既存の import 元（テスト等）が './build-test.js' から
// 引き続き使えるよう、npm-toolchain.ts へ移した関数をここからも公開している【推測】。
export { unresolvedWorkspaceDeps } from './lib/npm-toolchain.js';

// 【補足】build-test コマンドの引数（yargs 解析結果）。runBuildTest() にもそのまま渡される。
interface BuildTestArgs {
  plan: string;
  worktree: string;
  out?: string;
  timeout: number;
  install: boolean;
  /**
   * Build, then stop — do not run the changed workspaces' tests.
   *
   * For the merge-base tree an A/B probe compares against. Base's tests were
   * green before this PR existed and running them measures nothing about it;
   * what the probe needs from that tree is a compiled `dist/` to run against,
   * and paying for the suite twice is the difference between an A/B a reviewer
   * will use and one they will skip. Defaults false, so the PR-side call is
   * unchanged.
   *
   * 日本語
   * ビルドして止まる — 変更されたワークスペースのテストは実行しない。
   *
   * A/B 試行（probe）の比較対象となるマージベース側ツリー向け。ベースのテストはこの PR が
   * 存在する前からグリーンで、それを実行しても PR について何も測れない。probe がその
   * ツリーに求めるのは、実行対象となるコンパイル済みの `dist/` であり、スイートに 2 回
   * 支払うかどうかが、レビュアーが使う A/B と飛ばす A/B の差になる。デフォルトは false
   * なので、PR 側の呼び出しは変わらない。
   */
  buildOnly?: boolean;
  /**
   * Whole-call wall-clock budget in seconds. Defaults to what the shell tool's
   * hard 600s ceiling leaves usable (`DEFAULT_WHOLE_CALL_BUDGET_S`), floored at
   * one per-command deadline. Measured from the top of the call — install and
   * build time count against it. The closure's per-command deadlines SUM, and a
   * large one sums past the tool timeout the brief welds onto the call — whose
   * outer kill discards the report. Suites the budget cannot reach are named in
   * `notRun`, and `--resume` continues them in the next call.
   *
   * 日本語
   * 呼び出し全体の実時間予算（秒）。デフォルトはシェルツールの 600 秒という厳格な上限の
   * うち実際に使える分（`DEFAULT_WHOLE_CALL_BUDGET_S`）で、下限はコマンド 1 つ分の期限。
   * 呼び出しの冒頭から測る — インストールとビルドの時間も含まれる。閉包（closure）の
   * コマンドごとの期限は「合算」され、大きな閉包では指示書が呼び出しに結び付けたツールの
   * タイムアウトを超えてしまう — その外側の kill はレポートを捨てる。予算内に届かない
   * スイートは `notRun` に列挙され、`--resume` が次の呼び出しで続きを実行する。
   */
  budget?: number;
  /**
   * Continue the run recorded in `--out` instead of starting a new one.
   *
   * The ceiling is per CALL, not per run: one shell invocation cannot exceed
   * 600s, and this repo needs more than that to finish its suites (install 24s
   * + the builds + `packages/core` 106s + `packages/cli` 401s, before four more
   * suites). A resumed call skips install and build — the tree is already
   * installed and compiled by the call being continued — and runs the suites
   * that call could not reach (`testScope.notRun`) plus any it started with a
   * budget-clamped deadline and killed (`clamped`). Results merge into the same
   * report, so every consumer keeps reading one artifact.
   *
   * 日本語
   * 新しい実行を始めるのではなく、`--out` に記録された実行を続ける。
   *
   * 上限は実行ごとではなく「呼び出し」ごと: 1 回のシェル起動は 600 秒を超えられず、この
   * リポジトリはスイートを終えるのにそれ以上必要とする（インストール 24 秒 + 各ビルド +
   * `packages/core` 106 秒 + `packages/cli` 401 秒、さらに 4 スイートが続く）。再開された
   * 呼び出しはインストールとビルドをスキップし — ツリーは継続元の呼び出しですでに
   * インストール・コンパイル済み — その呼び出しが届かなかったスイート（`testScope.notRun`）
   * と、予算でクランプされた期限で開始して kill されたもの（`clamped`）を実行する。結果は
   * 同じレポートにマージされるので、利用者は引き続き 1 つの成果物を読めばよい。
   */
  resume?: boolean;
  /**
   * How to run a command. Injectable so the tests can build the states that are
   * hard to force out of real npm — chiefly the one that cost a live review: an
   * install that exits non-zero and leaves a working `node_modules` behind.
   *
   * 日本語
   * コマンドの実行方法。注入可能（injectable）にしているのは、本物の npm からは起こし
   * にくい状態をテストで作れるようにするため — 主に、実際のレビューで損害を出した状態:
   * 非 0 で終了しつつ動作する `node_modules` を残すインストール。
   * 【補足】Java の依存性注入（DI）と同じ発想で、テストではスタブ関数を渡す。省略時は run()。
   */
  exec?: (
    command: string,
    cwd: string,
    timeoutMs: number,
    kind?: CommandKind,
  ) => CommandResult;
}

/** The plan's fetched commit, when it has one — a local plan does not. （プランが取得したコミット（ある場合）— ローカルのプランには無い。） */
function planShaFrom(planPath: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(planPath, 'utf8')) as {
      fetchedSha?: unknown;
    };
    return typeof parsed?.fetchedSha === 'string' && parsed.fetchedSha
      ? parsed.fetchedSha
      : undefined;
  } catch {
    // changedFilesFrom throws the descriptive error for an unreadable plan;
    // this reader must not race it to a worse one.
    // 読めないプランに対しては changedFilesFrom が説明的なエラーを投げる。この読み取り
    // 関数が先回りして、より質の悪いエラーを出してはならない。
    return undefined;
  }
}

/** The old paths of the plan's renames (`DiffFile.renameFrom`). （プラン中のリネームの旧パス（`DiffFile.renameFrom`）。） */
function renamedFromIn(planPath: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(planPath, 'utf8')) as {
      files?: Array<{ renameFrom?: unknown }>;
    };
    const files = Array.isArray(parsed?.files) ? parsed.files : [];
    return files
      .map((f) => f?.renameFrom)
      .filter((p): p is string => typeof p === 'string' && p.length > 0);
  } catch {
    // As `planShaFrom`: changedFilesFrom owns the error for a bad plan.
    // `planShaFrom` と同様: 不正なプランに対するエラーは changedFilesFrom の担当。
    return [];
  }
}

/** The changed files, from whichever plan report produced them. （変更ファイル一覧。どのプランレポートが作ったものからでも読む。） */
function changedFilesFrom(planPath: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(planPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `build-test: cannot read the plan ${planPath}: ${(err as Error).message}`,
    );
  }
  // A plan that parses to `null`, a number, or an array would otherwise reach
  // `report.files` and throw a raw `TypeError` past the descriptive-error path the
  // neighbouring cases get. Name the real problem instead.
  // `null`、数値、配列にパースされるプランは、そのままだと `report.files` に到達して
  // 生の `TypeError` を投げ、隣接するケースが通る説明的エラーの経路を素通りしてしまう。
  // 代わりに本当の問題を名指しする。
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `build-test: the plan ${planPath} is not a JSON object (got ` +
        `${parsed === null ? 'null' : Array.isArray(parsed) ? 'an array' : typeof parsed}).`,
    );
  }
  const report = parsed as { files?: Array<{ path?: unknown }> };
  const files = Array.isArray(report.files) ? report.files : [];
  return files
    .map((f) => f?.path)
    .filter((p): p is string => typeof p === 'string' && p.length > 0);
}

/**
 * The report a `--resume` call continues, read from where it will be rewritten.
 *
 * Refusing is the whole value: a resume with no report to continue would run
 * install and build inside a budget the caller sized for suites, and produce a
 * report that looks like a complete run of a tree it never finished compiling.
 *
 * 日本語
 * `--resume` 呼び出しが継続するレポート。これから書き直される場所から読む。
 *
 * 拒否することこそが価値のすべてである: 継続すべきレポートが無いまま再開すると、呼び出し
 * 元がスイート用に見積もった予算の中でインストールとビルドを実行し、コンパイルを終えて
 * いないツリーの完全な実行に見えるレポートを作ってしまう。
 */
function previousReport(out: string | undefined): BuildTestReport {
  if (!out) {
    throw new Error(
      'build-test: --resume needs --out — it continues the run recorded there.',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(out, 'utf8'));
  } catch (err) {
    throw new Error(
      `build-test: --resume cannot read the report it would continue ` +
        `(${out}): ${(err as Error).message}. Run build-test without ` +
        `--resume first.`,
    );
  }
  // The base gate FIRST, and nothing may read a field before it: `JSON.parse`
  // returns `null` for the literal `null`, and reading `.testScope` off that
  // throws a raw TypeError from inside the function whose entire purpose is to
  // refuse with a named fix.
  // 基本ゲートを「最初に」置き、それより前にどのフィールドも読んではならない:
  // `JSON.parse` はリテラル `null` に対して `null` を返し、そこから `.testScope` を読むと、
  // 名前付きの対処法で拒否することだけが目的の関数の内部から生の TypeError が投げられる。
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `build-test: --resume expected a build-test report at ${out}, and that ` +
        `file is not one. Run build-test without --resume first.`,
    );
  }
  const shape = parsed as {
    test?: unknown;
    build?: unknown;
    timedOut?: unknown;
    testScope?: { workspaces?: unknown; notRun?: unknown };
  };
  // Every array the continuation walks, and every ELEMENT of the two it walks
  // per-item. `test: [null]` cleared a gate that checked only `Array.isArray`
  // and then died on `reading 'clamped'` — the same stack trace the gate
  // exists to replace, one layer deeper.
  // 継続処理が走査するすべての配列と、要素ごとに走査する 2 つの配列の各「要素」を検査
  // する。`test: [null]` は `Array.isArray` だけを調べるゲートを通過し、その後
  // `reading 'clamped'` で死んだ — ゲートが置き換えるために存在するのと同じスタック
  // トレースが、1 層深いところで出ていた。
  const commandsOk = (v: unknown): boolean =>
    Array.isArray(v) &&
    v.every(
      (e) =>
        !!e &&
        typeof e === 'object' &&
        !Array.isArray(e) &&
        typeof (e as { command?: unknown }).command === 'string' &&
        (e as { command: string }).command.length > 0,
    );
  // `testScope` is optional — a build-only or single-root report carries none —
  // but a PRESENT one is walked for both of its lists, so a truthy non-object
  // (or a scope whose lists are not lists) has to be refused here rather than
  // becoming a `.filter of undefined` inside the merge.
  // The identity the resume gate walks — validated HERE, like every other
  // field the continuation reads: `tree: null` slipped past a gate that
  // checked only presence shapes and crashed on `null.ino` inside the very
  // check that exists to refuse with a named fix.
  //
  // 日本語
  // `testScope` は省略可能 — build-only や単一ルートのレポートは持たない — だが、存在する
  // 場合はその 2 つのリストの両方を走査するので、truthy な非オブジェクト（あるいはリストが
  // リストでないスコープ）は、マージ中の `.filter of undefined` になる前にここで拒否
  // しなければならない。
  // 再開ゲートが走査する同一性情報（run）— 継続処理が読む他のすべての項目と同じく「ここで」
  // 検証する: `tree: null` は存在の形だけを調べるゲートをすり抜け、名前付きの対処法で拒否
  // するために存在するまさにそのチェックの中で `null.ino` によりクラッシュしていた。
  // 【補足】`((): boolean => {...})()` は即時実行関数（IIFE）。式の中で複数文のロジックを
  // 書くための JavaScript の慣用句。
  const runShape = (parsed as { run?: unknown }).run;
  const runOk =
    runShape === undefined ||
    (typeof runShape === 'object' &&
      runShape !== null &&
      !Array.isArray(runShape) &&
      typeof (runShape as { root?: unknown }).root === 'string' &&
      (runShape as { root: string }).root.length > 0 &&
      ((runShape as { sha?: unknown }).sha === undefined ||
        typeof (runShape as { sha?: unknown }).sha === 'string') &&
      ((runShape as { plan?: unknown }).plan === undefined ||
        typeof (runShape as { plan?: unknown }).plan === 'number') &&
      ((): boolean => {
        const tree = (runShape as { tree?: unknown }).tree;
        return (
          tree === undefined ||
          (typeof tree === 'object' &&
            tree !== null &&
            !Array.isArray(tree) &&
            typeof (tree as { ino?: unknown }).ino === 'number' &&
            typeof (tree as { birth?: unknown }).birth === 'number')
        );
      })());
  // The other fields the continuation walks: `affected` seeds the
  // affected-first ordering (`new Set(...)` throws on a non-iterable),
  // `notBuilt` gates the unbuilt-tree refusal (`.length` on `true` skips the
  // refusal SILENTLY and runs suites against packages that were never
  // compiled — the worst direction), and the two caveat strings are coerced
  // into prose the agent's brief quotes.
  // Element shapes too, not only the lists: `notRun` entries become shell
  // commands (`npm test --workspace=<dir>`), so a `[null]` that cleared an
  // arrays-only check crashed in the escaper instead of refusing here.
  // Non-empty, not merely string-typed: a '' workspace becomes the command
  // `npm test --workspace=""`, which npm resolves to the root suite — a
  // different measurement wearing the requested one's name.
  //
  // 日本語
  // 継続処理が走査するその他の項目: `affected` は「影響を受けたものを先に」という順序の
  // 種になり（`new Set(...)` は反復不能な値で例外を投げる）、`notBuilt` は未ビルドツリーの
  // 拒否をゲートする（`true` に対する `.length` は拒否を「黙って」飛ばし、一度もコンパイル
  // されていないパッケージに対してスイートを実行する — 最悪の方向）。2 つの caveat 文字列は
  // エージェントの指示書が引用する文章に変換される。
  // リストだけでなく要素の形も検査する: `notRun` の要素はシェルコマンド
  // （`npm test --workspace=<dir>`）になるので、配列であることだけを見るチェックを通過した
  // `[null]` は、ここで拒否される代わりにエスケープ処理の中でクラッシュしていた。
  // 単に文字列型であるだけでなく空でないこと: '' のワークスペースは
  // `npm test --workspace=""` というコマンドになり、npm はそれをルートのスイートに解決する —
  // 要求されたものの名前をまとった別の測定になってしまう。
  const strings = (v: unknown): boolean =>
    Array.isArray(v) && v.every((e) => typeof e === 'string' && e.length > 0);
  const affectedOk = strings((parsed as { affected?: unknown }).affected);
  // Read by the nothing-to-resume split (deliberate probe vs completed
  // zero-suite run) — validated like every other field the continuation
  // reads, so a corrupted stamp refuses here instead of steering the
  // message off a non-boolean truthiness.
  // 「再開するものが無い」場合の分岐（意図的な probe か、スイート 0 個で完了した実行か）
  // が読む項目 — 継続処理が読む他の項目と同様に検証するので、壊れた印は、boolean でない
  // 値の truthy 判定でメッセージを誤誘導する代わりに、ここで拒否される。
  const buildOnlyShape = (parsed as { buildOnly?: unknown }).buildOnly;
  const buildOnlyOk =
    buildOnlyShape === undefined || typeof buildOnlyShape === 'boolean';
  const endedBeforeShape = (parsed as { endedBeforeTests?: unknown })
    .endedBeforeTests;
  const endedBeforeOk =
    endedBeforeShape === undefined || typeof endedBeforeShape === 'boolean';
  // Same rule for `ok`, which the split reads beside it: required on the
  // report, so undefined is refused too.
  // 同じルールを、その分岐が隣で読む `ok` にも適用する: レポートの必須項目なので
  // undefined も拒否する。
  const okOk = typeof (parsed as { ok?: unknown }).ok === 'boolean';
  const notBuiltShape = (parsed as { notBuilt?: unknown }).notBuilt;
  const notBuiltOk = notBuiltShape === undefined || strings(notBuiltShape);
  // Quoted into the continuation's note, and read for truthiness there, so
  // '' is refused with the rest: it would mean "absent" and "present" at once.
  // 継続処理の note に引用され、そこで truthy 判定に使われるので、'' も他と同様に拒否
  // する: それは「無い」と「有る」を同時に意味してしまう。
  const skippedRootShape = (parsed as { skippedRootBuild?: unknown })
    .skippedRootBuild;
  const skippedRootOk =
    skippedRootShape === undefined || strings([skippedRootShape]);
  const scope = shape.testScope;
  const scopeOk =
    scope === undefined ||
    (typeof scope === 'object' &&
      scope !== null &&
      !Array.isArray(scope) &&
      strings(scope.workspaces) &&
      (scope.notRun === undefined || strings(scope.notRun)) &&
      ((scope as { caveat?: unknown }).caveat === undefined ||
        typeof (scope as { caveat?: unknown }).caveat === 'string') &&
      ((scope as { liveCaveat?: unknown }).liveCaveat === undefined ||
        typeof (scope as { liveCaveat?: unknown }).liveCaveat === 'string'));
  if (
    !commandsOk(shape.test) ||
    !commandsOk(shape.build) ||
    !strings(shape.timedOut) ||
    !affectedOk ||
    !buildOnlyOk ||
    !endedBeforeOk ||
    !okOk ||
    !notBuiltOk ||
    !skippedRootOk ||
    !scopeOk ||
    !runOk
  ) {
    throw new Error(
      `build-test: --resume expected a build-test report at ${out}, and that ` +
        `file is not one. Run build-test without --resume first.`,
    );
  }
  // Shape is not authorship. The identity check pins a report to this run's
  // tree/sha/plan — an edited-in-place report keeps all three — and the
  // continuation re-executes clamped `test[].command` strings VERBATIM under
  // `shell: true`. So the commands themselves are held to the grammar the
  // emitter can produce, the same policy test-delta applies before re-running
  // report-derived commands. Checked over every entry, not only the clamped
  // ones: `clamped` is a field of the same untrusted file, and a report
  // carrying any command this emitter cannot write is not this emitter's.
  //
  // 日本語
  // 形が正しいことは、誰が書いたかの証明ではない。同一性チェックはレポートをこの実行の
  // tree/sha/plan に固定する — その場で編集されたレポートは 3 つとも保つ — そして継続処理は
  // クランプされた `test[].command` 文字列を `shell: true` で「そのまま」再実行する。
  // だからコマンド自体を、出力側（emitter）が生成しうる文法に縛る。これは test-delta が
  // レポート由来のコマンドを再実行する前に適用するのと同じ方針である。クランプされたもの
  // だけでなく全エントリを検査する: `clamped` も同じ信頼できないファイルの項目であり、
  // この emitter が書けないコマンドを 1 つでも含むレポートは、この emitter のものではない。
  // 【補足】これはコマンドインジェクション対策（改ざんされたレポート経由で任意のシェル
  // コマンドを実行させない）。TEST_COMMAND_RE は lib/npm-toolchain.ts で定義される。
  const alien = (shape.test as Array<{ command: string }>).find(
    (t) => !TEST_COMMAND_RE.test(t.command),
  );
  if (alien) {
    throw new Error(
      `build-test: --resume refuses the report at ${out}: test command ` +
        `${JSON.stringify(alien.command)} is not one build-test itself runs ` +
        `(npm test [--workspace="<dir>"], or its vitest related run), so the ` +
        `report is not a build-test run this command can continue. Run ` +
        `build-test without --resume first.`,
    );
  }
  return parsed as BuildTestReport;
}

/**
 * A report that says the phase ran nothing, and why.
 *
 * Module scope because two callers need it: the phase gate inside the run, and
 * the hand-off conversion at the exit.
 *
 * 日本語
 * フェーズが何も実行しなかったことと、その理由を述べるレポート。
 *
 * モジュールスコープに置いているのは呼び出し元が 2 つあるため: 実行中のフェーズゲートと、
 * 出口での引き渡し（hand-off）変換。
 */
function refusedReport(why: string): BuildTestReport {
  return {
    toolchain: 'refused',
    affected: [],
    buildSet: [],
    widenedWith: [],
    install: null,
    build: [],
    test: [],
    timedOut: [],
    // NOT `ok: true`. `unsupportedReport`'s hand-off is `ok` because nothing
    // was found wrong; here something WAS — the phase could not be run under
    // the policy in force — and a reader that treats this as a clean hand-off
    // would go do by hand exactly what the policy just refused.
    // `ok: true` では「ない」。`unsupportedReport` の引き渡しが `ok` なのは何も問題が
    // 見つからなかったからだが、ここでは問題が「あった」— 有効なポリシーの下でフェーズを
    // 実行できなかった — ので、これをきれいな引き渡しとして扱う読み手は、ポリシーが今
    // 拒否したことをまさに手作業でやりに行ってしまう。
    ok: false,
    note:
      `no build or test evidence: ${why}. This phase would have had to run ` +
      `the reviewed repository's own commands, which is what the policy ` +
      `forbids — so it ran nothing rather than running them unsandboxed. Do ` +
      `not read this as a passing build, and do not run the commands by hand ` +
      `to fill the gap.`,
  };
}

/**
 * The hand-off is an EXECUTION too, and it is the one that leaves this
 * process: `unsupportedReport` tells the agent to install and build with its
 * own shell — see the `toolchain: "unsupported"` rule in the brief — and that
 * shell is contained by nothing here. The phase gate cannot catch it, because
 * the gate passes exactly when a runtime answered and the tree is mountable,
 * which is when a repo the adapters cannot scope still reaches the hand-off.
 *
 * At the ONE exit every report crosses, and that placement is the point. The
 * first attempt tested a precondition (`!applicable` — the filtered adapter
 * ARRAY, never falsy) and was dead code. The second wrapped the two
 * `adapter.run` returns and missed the `!adapter` branch's own `unsupported`
 * report. Both were the same mistake at different addresses: guarding routes
 * one at a time in a function with several. There is exactly one place a
 * report can reach a caller, so the conversion belongs there.
 *
 * 日本語
 * 引き渡し（hand-off）もまた「実行」であり、しかもこのプロセスの外へ出る実行である:
 * `unsupportedReport` はエージェントに自分のシェルでインストールとビルドをするよう指示し
 * （指示書の `toolchain: "unsupported"` ルール参照）、そのシェルはここでは何にも隔離され
 * ない。フェーズゲートはこれを捕まえられない。ゲートが通過するのはまさにランタイムが応答し
 * ツリーがマウント可能なときで、adapter がスコープできないリポジトリが引き渡しに到達するのも
 * そのときだからである。
 *
 * すべてのレポートが通る「唯一の」出口に置くこと、その配置こそが要点である。最初の試みは
 * 前提条件（`!applicable` — フィルタ済みの adapter「配列」で、決して falsy にならない）を
 * 検査しており、デッドコードだった。2 回目は 2 つの `adapter.run` の戻り値を包んだが、
 * `!adapter` 分岐自身の `unsupported` レポートを見逃した。どちらも場所が違うだけで同じ
 * 間違いだった: 複数の経路を持つ関数で、経路を 1 つずつ守ろうとした。レポートが呼び出し元に
 * 届く場所はちょうど 1 つなので、変換はそこに置くべきである。
 * 【補足】この「Unguarded」版は本体ロジックで、外側の runBuildTest()（後述）が出口で
 * unsupported → refused 変換などのガードを掛ける構造になっている。
 */
function runBuildTestUnguarded(
  args: BuildTestArgs,
  trustContext: ReviewTrustInput | undefined = trustInputFromPlan(args.plan),
  vmSession?: MicrovmBuildSession,
): BuildTestReport {
  // yargs `type: 'number'` coerces `--timeout abc` to NaN rather than
  // rejecting it; NaN defeats every budget-floor comparison and reaches
  // spawnSync as an invalid deadline — ERR_OUT_OF_RANGE with no report.
  // Reject both flags at the one boundary every call crosses.
  // yargs の `type: 'number'` は `--timeout abc` を拒否せず NaN に変換する。NaN は予算の
  // 下限比較をすべて無効にし、不正な期限として spawnSync に届く — レポート無しの
  // ERR_OUT_OF_RANGE になる。すべての呼び出しが通る唯一の境界で、両フラグを拒否する。
  if (!Number.isFinite(args.timeout)) {
    throw new Error(
      `build-test: --timeout must be a finite number of seconds (got ${String(args.timeout)}).`,
    );
  }
  if (args.budget !== undefined && !Number.isFinite(args.budget)) {
    throw new Error(
      `build-test: --budget must be a finite number of seconds (got ${String(args.budget)}).`,
    );
  }
  const root = resolve(args.worktree);
  const changedFiles = changedFilesFrom(args.plan);
  // `trustContext` is passed in from `runBuildTest`, which read it BEFORE this
  // function executes anything. The plan lives under the container-visible
  // temp mount, so re-reading it after the build would let a reviewed command
  // rewrite its own trust report.
  // `trustContext` は `runBuildTest` から渡される。runBuildTest はこの関数が何かを実行する
  // 「前に」それを読んでいる。プランはコンテナから見える一時マウントの下にあるので、ビルド
  // 後に読み直すと、レビュー対象のコマンドが自分自身の信頼レポートを書き換えられてしまう。
  // 【補足】runIdentity は BuildTestReport.run に記録される「この実行の同一性」。
  // sha（プランの fetchedSha）、root（worktree の絶対パス）、plan（プランの mtime）、
  // tree（worktree ルートの inode と作成時刻）からなる。--resume 時の照合に使う。
  const runIdentity: {
    sha?: string;
    root: string;
    tree?: { ino: number; birth: number };
    plan?: number;
  } = {
    ...((sha) => (sha ? { sha } : {}))(planShaFrom(args.plan)),
    root,
    ...(() => {
      try {
        return { plan: Math.round(statSync(args.plan).mtimeMs) };
      } catch {
        // changedFilesFrom already threw the descriptive error for an
        // unreadable plan; an unstatable one cannot reach here.
        // 読めないプランには changedFilesFrom がすでに説明的なエラーを投げている。stat
        // できないプランはここに到達しえない。
        return {};
      }
    })(),
    ...(() => {
      try {
        const st = statSync(root);
        // birthtimeMs is 0 on filesystems that do not record it, and an
        // immediate delete-and-recreate at the same path CAN reuse the inode
        // (measured on ext4) — so on such filesystems this fingerprint may
        // collide across instances. The plan mtime below is the discriminator
        // that still separates ROUNDS there; the fingerprint adds instance
        // separation where the filesystem supports it. Rounded: a serialized
        // float that re-parses a hair off must not fail an honest same-tree
        // resume.
        // birthtimeMs は作成時刻を記録しないファイルシステムでは 0 になり、同じパスでの
        // 即座の削除→再作成は inode を再利用しうる（ext4 で測定）— なのでそうした
        // ファイルシステムではこの指紋がインスタンス間で衝突しうる。そこでも「ラウンド」を
        // 区別するのは下のプランの mtime であり、指紋はファイルシステムが対応している
        // 場合にインスタンスの区別を追加する。丸めるのは、シリアライズした浮動小数点が
        // わずかにずれて再パースされても、正直な同一ツリーでの再開を失敗させないため。
        return { tree: { ino: st.ino, birth: Math.round(st.birthtimeMs) } };
      } catch {
        // No tree to fingerprint is no tree to build in; the adapter's own
        // errors say that better than a stat failure here could.
        // 指紋を取るツリーが無いなら、ビルドするツリーも無い。それは stat の失敗よりも
        // adapter 自身のエラーのほうがうまく説明する。
        return {};
      }
    })(),
  };
  // A resumed call continues a report; without one there is nothing to
  // continue, and silently starting a fresh run would re-install and re-build
  // inside a budget the caller sized for suites alone. Fail loudly instead.
  // 再開された呼び出しはレポートを継続する。レポートが無ければ継続するものは無く、黙って
  // 新しい実行を始めると、呼び出し元がスイートだけ用に見積もった予算の中で再インストール・
  // 再ビルドしてしまう。代わりに大きな音を立てて失敗する。
  if (args.resume && args.buildOnly) {
    // The continuation dispatch would win and silently ignore the flag: a
    // resume runs suites and skips builds, a build-only probe runs builds and
    // skips suites — together they name no work at all.
    // 継続処理への振り分けが優先され、フラグは黙って無視されてしまう: 再開はスイートを
    // 実行してビルドを飛ばし、build-only の probe はビルドを実行してスイートを飛ばす —
    // 両方合わせると何の作業も指していない。
    throw new Error(
      'build-test: --resume and --build-only contradict each other — a ' +
        'continuation reuses the build and runs the remaining suites. Drop ' +
        'one of the two.',
    );
  }
  const previous = args.resume ? previousReport(args.out) : undefined;
  if (previous) {
    // The report must be THIS run's, not merely well-shaped: the out path is
    // stable across rounds and nothing sweeps it on an interrupted round, so a
    // stale report is exactly what an interrupted round leaves behind. A
    // report with no identity at all cannot prove it belongs here — it
    // predates the stamp, or something else wrote it — and the safe reading
    // is the same as a mismatch.
    // レポートは形が整っているだけでなく「この実行の」ものでなければならない: 出力パスは
    // ラウンドをまたいで固定で、中断したラウンドでは誰もそれを掃除しないので、古い
    // レポートはまさに中断したラウンドが残すものである。同一性をまったく持たないレポートは
    // ここに属することを証明できない — 印の導入以前のものか、他の何かが書いたもの — ので、
    // 安全な読み方は不一致と同じになる。
    const prev = previous.run;
    // The tree fingerprint mismatches when EITHER side has one and the other
    // does not, or both do and they differ. Both-absent passes: a filesystem
    // that yields no stat cannot be held to a fingerprint it never produced.
    // ツリーの指紋は、片方だけが持っている場合、または両方が持っていて異なる場合に
    // 不一致となる。両方とも無い場合は通す: stat を返さないファイルシステムに、一度も
    // 作れなかった指紋を要求することはできない。
    const treeMismatch =
      (prev?.tree === undefined) !== (runIdentity.tree === undefined) ||
      (prev?.tree !== undefined &&
        runIdentity.tree !== undefined &&
        (prev.tree.ino !== runIdentity.tree.ino ||
          prev.tree.birth !== runIdentity.tree.birth));
    const planMismatch = (prev?.plan ?? null) !== (runIdentity.plan ?? null);
    if (
      !prev ||
      prev.root !== runIdentity.root ||
      (prev.sha ?? null) !== (runIdentity.sha ?? null) ||
      treeMismatch ||
      planMismatch
    ) {
      throw new Error(
        `build-test: --resume found a report at ${args.out} from a different ` +
          `run (${
            prev
              ? treeMismatch && prev.root === runIdentity.root
                ? `it ran in a PREVIOUS instance of ${prev.root} — the ` +
                  `worktree has been recreated since (fetch-pr rebuilds it ` +
                  `every round), so its installed and compiled state is gone`
                : planMismatch &&
                    prev.root === runIdentity.root &&
                    !treeMismatch
                  ? `it ran against a previous round's plan — each round ` +
                    `captures its own, so its results describe the tree ` +
                    `before this round's changes`
                  : `it ran in ${prev.root}${prev.sha ? ` at ${prev.sha}` : ''}`
              : 'it records no run identity'
          }; this run is in ${runIdentity.root}${
            runIdentity.sha ? ` at ${runIdentity.sha}` : ''
          }). Continuing it would certify another round's results for this ` +
          `one. Run build-test without --resume first.`,
      );
    }
  }
  const initialVerdict = sandboxVerdict(
    undefined,
    undefined,
    undefined,
    trustContext,
  );
  const runArgs = {
    root,
    changedFiles,
    renamedFrom: renamedFromIn(args.plan),
    timeout: args.timeout,
    install: args.install,
    buildOnly: args.buildOnly,
    budget: args.budget,
    previous,
    ...(vmSession ? { installComplete: () => vmSession.installed } : {}),
    exec:
      args.exec ??
      ((cmd: string, cwd: string, timeoutMs: number, kind?: CommandKind) =>
        run(cmd, cwd, timeoutMs, kind, trustContext, vmSession)),
  };
  // BEFORE anything is executed or handed off. Under `review.sandbox: required`
  // or `tiered` with no eligible runtime answering, this phase must produce no
  // build/test evidence rather than produce it by running the reviewed
  // repository's code unsandboxed. It sits here and not at the spawn because
  // one route never reaches a spawn at all: a repo this adapter cannot scope is
  // handed to the AGENT's own shell (`unsupportedReport`), which would
  // otherwise run the install and the suite with nothing consulted.
  // 何かを実行したり引き渡したりする「前に」行う。`review.sandbox: required`、あるいは
  // 適格なランタイムが応答しない `tiered` の下では、このフェーズはレビュー対象リポジトリの
  // コードをサンドボックス外で実行してビルド／テストの証拠を作るのではなく、証拠を何も
  // 作ってはならない。spawn 箇所ではなくここに置くのは、spawn にまったく到達しない経路が
  // 1 つあるからである: adapter がスコープできないリポジトリはエージェント自身のシェル
  // （`unsupportedReport`）に引き渡され、そうでなければ何にも諮らずにインストールと
  // スイートを実行してしまう。
  const refusal = refuseUnsandboxedPhase(
    root,
    initialVerdict,
    undefined,
    undefined,
    trustContext,
  );
  if (refusal && args.resume) {
    // THROW on a continuation, never return. The handler writes whatever this
    // returns to `--out`, which on a resume is the very report the call was
    // asked to continue — so returning the refusal below would overwrite a
    // partial run's install, builds and finished suites, and the refusal
    // report carries no run identity, so every later `--resume` would fail the
    // identity check ("records no run identity") even after a runtime came
    // back. One transient probe failure would cost the round its whole
    // build-test chain. This is the invariant the `!adapter` branch below
    // states in its own words; a policy refusal is subject to it too.
    // 継続時は return せず「throw する」。ハンドラーはこの関数の戻り値を `--out` に書き、
    // 再開時のそれはまさに継続を依頼されたレポートである — なので下で拒否を return すると、
    // 途中まで進んだ実行のインストール・ビルド・完了済みスイートが上書きされ、しかも拒否
    // レポートは実行の同一性を持たないので、ランタイムが復帰した後でもその後のすべての
    // `--resume` が同一性チェック（"records no run identity"）で失敗する。一時的な probe の
    // 失敗 1 回で、そのラウンドの build-test の連鎖全体が失われることになる。これは下の
    // `!adapter` 分岐が自身の言葉で述べている不変条件であり、ポリシーによる拒否にも適用される。
    throw new Error(
      `refusing to continue this run: ${refusal}. The report at ${args.out} ` +
        `is left as it was — re-run without --resume once the policy can be ` +
        `satisfied, or lower review.sandbox.`,
    );
  }
  if (refusal) {
    return refusedReport(refusal);
  }
  const { adapter, applicable } = selectToolchainAdapter(
    root,
    toolchainAdapters,
  );
  if (!adapter) {
    // A continuation must never answer with a FRESH report. The handler writes
    // whatever this returns to `--out`, which for a resume is the very file
    // the run was asked to continue — so a wrong or pruned `--worktree` would
    // replace an in-flight report (its install record, its passed suites, its
    // clamped entries) with `{"toolchain":"unsupported"}`, and the chain is
    // dead even after the path is fixed. Throwing reaches the handler's catch,
    // which writes nothing. The adapter's own refusals already preserve the
    // input by spreading it; these returns predate `--resume` and do not.
    // 継続は決して「新しい」レポートで応答してはならない。ハンドラーはこの戻り値を
    // `--out` に書き、再開時のそれは継続を依頼されたファイルそのものである — なので
    // 誤った、あるいは削除済みの `--worktree` が渡されると、進行中のレポート（インストール
    // 記録、成功したスイート、クランプされたエントリ）が `{"toolchain":"unsupported"}` で
    // 置き換えられ、パスを直した後も連鎖は死んだままになる。throw すればハンドラーの catch に
    // 届き、そこは何も書かない。adapter 自身の拒否は入力を展開して保持しているが、これらの
    // return は `--resume` 以前からあるもので、そうしていない。
    if (previous) {
      throw new Error(
        `build-test: --resume cannot continue the run recorded at ` +
          `${args.out}: no supported toolchain applies at ${root}. The report ` +
          `is left untouched — check --worktree, then resume again.`,
      );
    }
    if (applicable.length > 1) {
      // Unreachable with one registered adapter, and deliberately kept: the
      // selection contract is "exactly one, or nothing", and the second
      // adapter must land in a file that already refuses to guess between
      // them rather than one that has to grow the branch.
      // adapter が 1 つしか登録されていない現状では到達不能だが、意図的に残している:
      // 選択の契約は「ちょうど 1 つか、無しか」であり、2 つ目の adapter は、分岐を
      // 増やさねばならないファイルではなく、すでに両者の間で推測することを拒否している
      // ファイルに追加されるべきだからである。
      return {
        toolchain: 'unsupported',
        affected: [],
        buildSet: [],
        widenedWith: [],
        install: null,
        build: [],
        test: [],
        ok: true,
        timedOut: [],
        note:
          'More than one toolchain applies at the repository root. build-test will ' +
          'not guess which one owns this diff, so it ran nothing — report the ' +
          'ambiguity as a handoff instead of substituting ad hoc build or test ' +
          'commands.',
      };
    }
    // A root package.json marks an npm-shaped repo that npm's own gate refused
    // (an unmodeled workspace glob, workspaces that resolve to no package, or
    // no root build/test script). Delegate the handoff to the npm adapter so
    // the report carries its precise reason instead of the generic one — an
    // agent told "no npm project here" about a repo that IS one gets a worse
    // steer than the shape it cannot scope named. run() returns its
    // unsupported report before executing any command on every root where
    // applies() is false.
    // ルートの package.json は、npm 自身のゲートが拒否した npm 型のリポジトリを示す
    // （モデル化していないワークスペースのグロブ、どのパッケージにも解決されない
    // ワークスペース、ルートに build/test スクリプトが無い、など）。引き渡しは npm adapter に
    // 委ね、レポートに汎用の理由ではなく正確な理由を載せる — npm プロジェクトである
    // リポジトリについて「ここには npm プロジェクトが無い」と言われたエージェントは、
    // スコープできない形を名指しされた場合より悪い誘導を受ける。run() は、applies() が
    // false のどのルートでも、コマンドを実行する前に unsupported レポートを返す。
    if (existsSync(join(root, 'package.json'))) {
      return { ...npmToolchainAdapter.run(runArgs), run: runIdentity };
    }
    return {
      toolchain: 'unsupported',
      affected: [],
      buildSet: [],
      widenedWith: [],
      install: null,
      build: [],
      test: [],
      ok: true,
      timedOut: [],
      note:
        'No supported npm project here to scope. Fall back to the ' +
        'build/test precedence in your brief — installing dependencies first — ' +
        'and give each command a deadline it can actually meet.',
    };
  }
  // 【補足】adapter（現状は npm）に実際のインストール→ビルド（拡張ループ付き）→テストを
  // 任せ、結果に runIdentity を付けて返す。finally で、microVM セッションを使った場合は
  // 成功・失敗にかかわらずゲストセッションを閉じ、その結果を vmSession に記録する
  // （後で runBuildTest() が後片付け状態の集計に使う）。
  try {
    return { ...adapter.run(runArgs), run: runIdentity };
  } finally {
    if (vmSession?.initialized) {
      const closed = closeGuestSessionSync(
        vmSession.socketPath,
        vmSession.sessionId,
      );
      vmSession.closeStatus = closed.ok ? 'clean' : 'partial';
      vmSession.closeReason = closed.reason;
    }
  }
}

// 【補足】yargs のコマンド定義。handler は runBuildTest() の結果を --out（指定時）と
// stdout の両方に JSON で書き出す。例外は stderr にメッセージだけを出し、終了コードを 1 に
// する（process.exit() ではなく exitCode を設定するので、後続の非同期処理は打ち切られない）。
export const buildTestCommand: CommandModule = {
  command: 'build-test',
  describe:
    'Build the workspaces the diff changes (and what they compile against), ' +
    'test those plus their dependents, with a deadline the commands can ' +
    'actually meet',
  builder: (yargs) =>
    yargs
      .option('plan', {
        type: 'string',
        demandOption: true,
        describe:
          'Path to the plan report from fetch-pr / plan-diff / capture-local',
      })
      .option('worktree', {
        type: 'string',
        demandOption: true,
        describe:
          'The tree to build in — the PR worktree for a PR review, or the project ' +
          'root for a local review. Never a PR-mode build of the main checkout.',
      })
      .option('out', {
        type: 'string',
        describe: 'Write the JSON report here',
      })
      .option('timeout', {
        type: 'number',
        default: DEFAULT_COMMAND_TIMEOUT_S,
        describe:
          'Per-command deadline in seconds. Kept strictly below the 600s (600000ms) ' +
          "tool timeout the agent's brief welds onto the whole call, so a single hung " +
          "command's own deadline fires — and build-test reports it as data — before " +
          'the outer shell kill would discard the report. The default is sized to ' +
          "this repo's slowest single command (`npm test --workspace=packages/cli`, " +
          'measured at 401s): a deadline below the slowest suite is not a margin, it ' +
          'is a guaranteed timeout. Commands that would SUM past the whole call are ' +
          'stopped and disclosed instead — see --budget and --resume.',
      })
      .option('budget', {
        type: 'number',
        describe:
          'Whole-call wall-clock budget in seconds, measured from the top of ' +
          'the call — install and build time count against it (default: ' +
          `${DEFAULT_WHOLE_CALL_BUDGET_S}s, what the shell tool's hard 600s ` +
          'ceiling leaves after headroom for process startup and the report ' +
          'write). A suite still gets whatever remains — a partial attempt is ' +
          'signal where a never-attempted suite is none — but a kill at that ' +
          'boundary is recorded as clamped: provisional, not "too slow", and ' +
          '--resume gives it a full deadline in the next call. Only suites the ' +
          'budget cannot attempt at all are named notRun. A partial report ' +
          'survives where the outer shell kill would discard the whole one.',
      })
      .option('install', {
        type: 'boolean',
        default: true,
        describe:
          'Fetch dependencies first: `npm ci`, or `corepack pnpm install` for a ' +
          'pnpm lockfile, when node_modules is absent',
      })
      .option('build-only', {
        type: 'boolean',
        default: false,
        describe:
          "Build, then stop — skip the changed workspaces' tests. For the " +
          'merge-base tree an A/B probe compares against, whose suite says ' +
          'nothing about this PR.',
      })
      .option('resume', {
        type: 'boolean',
        default: false,
        describe:
          'Continue the run recorded in --out instead of starting a new one: ' +
          'skip install and build (the tree is already installed and compiled) ' +
          'and run the suites the previous call left in notRun, plus any it ' +
          'started with a budget-shortened deadline and killed. Results merge ' +
          'into the same report. The 600s ceiling is per CALL, so this is how a ' +
          'repo whose suites do not fit one call still finishes them.',
      }),
  handler: (argv) => {
    const args = argv as unknown as BuildTestArgs;
    try {
      const report = runBuildTest(args);
      if (args.out) {
        writeFileSync(args.out, JSON.stringify(report, null, 2));
      }
      writeStdoutLine(JSON.stringify(report, null, 2));
    } catch (err) {
      // `changedFilesFrom` throws a descriptive message on a missing/unreadable/
      // invalid plan. Surface that message and exit cleanly, rather than letting a
      // raw stack trace reach the agent as the whole of Agent 7's result.
      // `changedFilesFrom` は、プランが無い／読めない／不正な場合に説明的なメッセージを
      // 投げる。生のスタックトレースが Agent 7 の結果のすべてとしてエージェントに届くの
      // ではなく、そのメッセージを表示してきれいに終了する。
      writeStderrLine((err as Error).message);
      process.exitCode = 1;
    }
  },
};

/**
 * Turn a hand-off into a refusal when the policy forbids one.
 *
 * Exported and separate from `runBuildTest` so the conversion — the half that
 * has been wrong twice, first as a dead precondition and then as a wrapper on
 * two of the three routes — is reachable by a test without a live container
 * runtime. What stays unpinned is only that `runBuildTest` calls it, which is
 * one visible line rather than a branch hiding in a long function.
 *
 * 日本語
 * ポリシーが引き渡しを禁じる場合、引き渡しを拒否に変える。
 *
 * `runBuildTest` とは別に export しているのは、この変換 — 2 回間違えた部分で、最初は
 * 無意味な前提条件、次は 3 経路のうち 2 経路だけを包むラッパーだった — を、稼働中の
 * コンテナランタイム無しでテストから到達可能にするため。テストで固定されないのは
 * `runBuildTest` がそれを呼ぶことだけで、それは長い関数の中に隠れた分岐ではなく、目に
 * 見える 1 行である。
 * 【注意: 実装との差異】この JSDoc は内容から applyHandOffPolicy() の説明だが、位置が
 * ずれて resumeWouldDestroyReport() の JSDoc の直前に置かれている。
 */
/**
 * Whether converting this report would destroy the run it was asked to
 * continue.
 *
 * A predicate for the same reason `applyHandOffPolicy` is one: the conversion
 * it guards returns a report, the handler writes whatever is returned, and a
 * fresh refusal carries no run identity — so on a `--resume` it replaces the
 * in-flight report and every later resume fails the identity check. The other
 * two continuation exits enforce that invariant with a throw; this one was
 * added after both and did not.
 *
 * 日本語
 * このレポートを変換すると、継続を依頼された実行を破壊してしまうかどうか。
 *
 * `applyHandOffPolicy` と同じ理由で述語（predicate）として切り出している: これが守る
 * 変換はレポートを返し、ハンドラーは返されたものを何でも書き、新しい拒否レポートは実行の
 * 同一性を持たない — なので `--resume` 時には進行中のレポートを置き換え、その後のすべての
 * 再開が同一性チェックで失敗する。他の 2 つの継続の出口はこの不変条件を throw で強制して
 * いるが、この出口は両者の後に追加され、そうしていなかった。
 */
export function resumeWouldDestroyReport(
  report: BuildTestReport,
  resume: boolean,
  policy: SandboxPolicy = sandboxPolicy(),
): boolean {
  return resume && handOffRefused(report.toolchain, policy);
}

// 【補足】全コマンドの teardownStatus と microVM セッションの close 結果を 1 つに集約する。
// 最も悪い状態を採用する（failed > partial > clean > not-applicable）。
function aggregateTeardownStatus(
  report: BuildTestReport,
  closeStatus?: 'clean' | 'partial' | 'failed',
): ReviewTeardownStatus {
  const cmds = [
    ...(report.install ? [report.install] : []),
    ...report.build,
    ...report.test,
  ];
  const statuses = [
    ...cmds
      .map((c) => c.teardownStatus)
      .filter((s): s is ReviewTeardownStatus => s !== undefined),
    ...(closeStatus !== undefined ? [closeStatus] : []),
  ];
  if (statuses.includes('failed')) return 'failed';
  if (statuses.includes('partial')) return 'partial';
  if (statuses.includes('clean')) return 'clean';
  return 'not-applicable';
}

export function applyHandOffPolicy(
  report: BuildTestReport,
  policy: SandboxPolicy = sandboxPolicy(),
): BuildTestReport {
  const trigger =
    policy === 'required' || policy === 'tiered'
      ? `review.sandbox is "${policy}"`
      : 'QWEN_REVIEW_FORCE_HARDWARE=1';
  return handOffRefused(report.toolchain, policy)
    ? refusedReport(
        `${trigger} and no toolchain adapter could scope ` +
          `this repository, so the only remaining route was to hand its ` +
          `install, build and test commands to an agent shell this policy ` +
          `cannot contain`,
      )
    : report;
}

// 【補足】build-test の公開エントリポイント。buildTestCommand.handler のほか、base-tree.ts
// の runBaseTree()（マージベース側ツリーの --build-only ビルド）などから呼ばれる。手順:
//   1. プランから信頼情報（trustContext）を読み、サンドボックス判定を行う
//   2. microVM なら 1 呼び出し分のゲストセッション（vmSession）を用意する
//   3. runBuildTestUnguarded() で本体を実行
//   4. --resume 中にポリシー変更で拒否へ変換されるなら throw（レポート破壊を防ぐ）
//   5. applyHandOffPolicy() で引き渡し→拒否の変換を適用
//   6. 後片付け状態と実効バックエンドから executionBoundary を組み立てて付与する
export function runBuildTest(args: BuildTestArgs): BuildTestReport {
  const trustContext = trustInputFromPlan(args.plan);
  const verdict = sandboxVerdict(undefined, undefined, undefined, trustContext);
  const vmSession: MicrovmBuildSession | undefined =
    !args.exec && verdict.kind === 'microvm'
      ? {
          sessionId: `bt-${randomBytes(6).toString('hex')}`,
          socketPath: verdict.socketPath,
          initialized: false,
          installed: false,
        }
      : undefined;
  const report = runBuildTestUnguarded(args, trustContext, vmSession);
  // The THIRD continuation exit, and the one the invariant had not reached.
  // "A continuation must never answer with a FRESH report" is enforced by a
  // throw at the refusal gate and at `!adapter`; this conversion was added
  // after both and returns a report of its own, which the handler writes
  // unconditionally — so a policy that tightened between the first call and
  // the resume would replace the in-flight report with an identity-less
  // refusal, and every later `--resume` would fail the identity check. That
  // costs the round its whole build-test chain over a setting change.
  //
  // The trigger is ordinary: the policy is read per call, so an operator
  // raising it — or a workflow's `env:` — between call one and the resume is
  // enough, on the unscopeable repo shapes (yarn/pnpm/bun) that reach a
  // hand-off in the first place.
  //
  // 日本語
  // 3 つ目の継続の出口で、不変条件がまだ届いていなかったもの。「継続は決して新しい
  // レポートで応答してはならない」は、拒否ゲートと `!adapter` では throw によって強制されて
  // いる。この変換はその両方の後に追加され、独自のレポートを返し、ハンドラーはそれを無条件に
  // 書く — なので初回の呼び出しと再開の間にポリシーが厳しくなると、進行中のレポートが
  // 同一性の無い拒否で置き換えられ、その後のすべての `--resume` が同一性チェックで失敗する。
  // 設定変更 1 つでそのラウンドの build-test の連鎖全体を失うことになる。
  //
  // きっかけはありふれている: ポリシーは呼び出しごとに読まれるので、初回の呼び出しと再開の
  // 間にオペレーターが引き上げる — あるいはワークフローの `env:` が変わる — だけで十分で
  // ある。そもそも引き渡しに到達するのは、スコープできない形のリポジトリ（yarn/pnpm/bun）だ。
  if (resumeWouldDestroyReport(report, args.resume === true)) {
    throw new Error(
      `refusing to continue this run: this repository's toolchain cannot be ` +
        `scoped, and review.sandbox is now "${sandboxPolicy()}", so continuing would ` +
        `replace the report at ${args.out} with a refusal that records no run ` +
        `identity — killing the resume chain. Re-run without --resume under ` +
        `the new policy.`,
    );
  }
  const finalReport = applyHandOffPolicy(report);
  const teardownStatus = aggregateTeardownStatus(
    finalReport,
    vmSession?.closeStatus,
  );
  const mountable = mountRootFor(resolve(args.worktree)) !== null;
  const effectiveBackend =
    finalReport.toolchain === 'refused'
      ? 'refused'
      : verdict.kind === 'microvm'
        ? verdict.backend
        : verdict.kind === 'container' && mountable
          ? 'container'
          : 'direct';
  const boundaryNote =
    teardownStatus === 'failed'
      ? verdict.kind === 'microvm'
        ? `microVM (${verdict.backend}) teardown verification failed — worker may still be running`
        : 'container teardown verification failed — a timed-out container may still be running'
      : teardownStatus === 'partial' && verdict.kind === 'microvm'
        ? `microVM (${verdict.backend}) teardown or guest session cleanup could not be fully verified${vmSession?.closeReason ? `: ${vmSession.closeReason}` : ''}`
        : verdict.kind === 'container' && !mountable
          ? 'tree is not under a review temp dir, so commands ran directly rather than in a container'
          : undefined;
  const executionBoundary = describeExecutionBoundary({
    backend: effectiveBackend,
    trustContext,
    teardownStatus,
    ...(boundaryNote !== undefined ? { note: boundaryNote } : {}),
  });
  return { ...finalReport, executionBoundary };
}
