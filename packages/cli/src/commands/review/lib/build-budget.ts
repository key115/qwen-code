/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The clock `build-test` runs against, and why it is shaped this way.
//
// One shell call cannot be given more than ten minutes: `run_shell_command`
// validates `timeout > 600000` and refuses the call (`shell.ts`, "Timeout
// cannot exceed 600000ms"). That is a hard ceiling on a SINGLE invocation, so
// the whole-call budget below is not a policy choice — it is that ceiling minus
// the headroom the outer clock needs (the shell's timer starts before node
// does, and the report still has to be written after the last command).
//
// The per-command deadline is a measurement, not a round number. On this repo,
// on an idle machine, `npm test --workspace="packages/cli"` takes **401
// seconds** of wall clock. The old 300-second default could therefore never
// pass that suite: three live reviews (PRs #9113, #9109, #9106) each started it
// and each killed it — at 286s, 300s and 300s — spending up to half the whole
// call to learn nothing. A deadline below the slowest suite is not a safety
// margin; it is a guaranteed timeout with a budget attached.
//
// The two numbers no longer derive from each other. The old default budget was
// `2 × timeout − 30`, which happened to equal the ceiling only while the
// timeout was 300; raising the timeout to fit a real suite would have pushed
// the derived budget past the ceiling and handed the outer kill a call it was
// guaranteed to discard. The budget belongs to the ceiling; the deadline
// belongs to the slowest command.
//
// Which leaves the arithmetic that no single call can win: install (24s) +
// the builds the suites need + `packages/core` (106s) + `packages/cli` (401s)
// is already past 570s before four more suites are reached. That is what
// `--resume` is for — the same run continued in a second call, with a second
// ceiling. See `runBuildTest`.
// `build-test` の時間配分とその根拠。
// `run_shell_command` は `timeout > 600000` を「Timeout cannot exceed 600000ms」として拒否する（shell.ts）。
// 一呼び出しの上限は10分であり、全体予算は方針で選んだ値ではなく、この上限から余裕
// （シェルが Node より早く計時を始める分と最後のレポート書き込み時間）を引いて決まる。
// 各コマンドの期限には切りの良い数字ではなく実測値を使う。
// 無負荷の環境でこのリポジトリの `npm test --workspace="packages/cli"` に401秒かかった。
// 従来の300秒では完走せず、実際の PR #9113、#9109、#9106 のレビューでは286秒、300秒、300秒で終了し、一回の呼び出しの最大半分を費やしたのに何も確認できなかった。
// 最も遅いスイートより短い期限は安全マージンではなく、予算付きの確実なタイムアウトにすぎない。
// 以前は全体予算を「コマンド期限の2倍から30秒を引く」で求めていたが、上限と一致したのは期限が300秒のときだけ。
// 実測に合わせて期限を延ばすと全体予算がシェル上限を越し、外側の強制終了で必ず捨てられる呼び出しになってしまうため、現在は両者を独立に決める。
// 全体はシェル上限から、各コマンドは最も遅い実行から求める。
// インストール24秒、必要なビルド、packages/core の106秒、packages/cli の401秒だけでも、残り四つのスイートに入る前に570秒を超える。
// この場合は `--resume` で同じ実行を次の呼び出しに引き継ぎ、新しい時間枠を使う。
// `runBuildTest` 参照。

// 【補足】このファイルの役割: `/review` の Build & Test 観点（build-test コマンド）の時間予算定数を 1 か所に集める。
// - build-test.ts が DEFAULT_COMMAND_TIMEOUT_S / DEFAULT_WHOLE_CALL_BUDGET_S を CLI オプションの既定値に使う。
// - lib/agent-briefs.ts と agent-prompt.ts がエージェント指示書に SHELL_TOOL_MAX_TIMEOUT_MS と MAX_RESUME_CALLS を埋め込む。
// - base-tree.ts と lib/npm-toolchain.ts も DEFAULT_WHOLE_CALL_BUDGET_S を参照する。
// 数値の関係: 600 秒（シェル上限）- 30 秒（余裕）= 570 秒（1 回の呼び出し全体の既定予算）、
// 各コマンドの期限 540 秒は 570 秒の内側に収まる。収まらない分は `--resume` で最大 3 回継続する。

/**
 * The shell tool's own hard maximum, which the agent's brief welds onto every
 * long review command (`build-test`, `test-efficacy`). Exported so the briefs
 * and the budget below quote ONE number: they were separately-maintained
 * copies, and the budget's "30s of headroom under the 600-second tool timeout"
 * comment was the only thing tying them together.
 */
// シェルツール自身の絶対上限。
// エージェントの指示では長いレビューコマンド（`build-test`、`test-efficacy`）のすべてにこれを指定する。
// 以前は指示と予算に別々の定数があり、「600秒のツール上限から30秒の余裕を残す」というコメントだけで結び付けていた。
// 共通の数値として公開する。
export const SHELL_TOOL_MAX_TIMEOUT_MS = 600_000;

/**
 * Headroom between the whole-call budget and the tool timeout: process start,
 * the report write, and the drift between the shell's clock and node's.
 */
// 全体予算とツールのタイムアウトの間に設ける余裕。
// プロセスの起動、レポートの書き込み、シェルと Node の計時開始のずれを見込む。
export const BUILD_TEST_BUDGET_HEADROOM_S = 30;

/** The default whole-call budget: everything the ceiling leaves usable. */
// 一回の呼び出し全体の既定予算。
// 上限から必要な余裕を引いた残りすべて。
export const DEFAULT_WHOLE_CALL_BUDGET_S =
  SHELL_TOOL_MAX_TIMEOUT_MS / 1000 - BUILD_TEST_BUDGET_HEADROOM_S;

/**
 * The default per-command deadline — large enough for the slowest single
 * command a review of this repo runs (401s, measured above), and still inside
 * the whole-call budget with headroom to spare.
 */
// コマンドごとの既定期限。
// このリポジトリのレビューで最も遅い単一コマンド（上記の実測で401秒）を実行でき、全体予算内にも余裕を残す長さ。
export const DEFAULT_COMMAND_TIMEOUT_S = 540;

/**
 * How many `--resume` continuations a review may spend before it reports what
 * it has. Four calls of ten minutes is the point where the build-and-test
 * dimension stops being cheaper than the reviewer's attention; past it, the
 * honest answer is the disclosure `notRun` already carries.
 */
// 得られた結果を報告するまでに使える `--resume` の継続回数。
// 10分の呼び出し四回を超えると、ビルドとテストの追加調査はレビュー担当者の注意を向けるより負担が大きくなる。
// それ以降は `notRun` が示す未実行の内容をそのまま報告する。
export const MAX_RESUME_CALLS = 3;
