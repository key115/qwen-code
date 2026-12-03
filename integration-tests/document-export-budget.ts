/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Wall-clock budget for the maximum transcript-document browser gate.
 *
 * The 7M-character document renders well inside a minute on a dev machine, but
 * shared self-hosted pools have measured it past that ceiling under
 * contention: 73s on the x64 pool (ci.yml's web_shell_e2e_smoke history,
 * marked x64-specific there), 68.4s (#17158), 60.9s (#17203) and 64.5s
 * (#17884). Those hosts get the same 3x
 * multiplier the interactive harness uses in `interactive/wait.ts`; GitHub-
 * hosted CI and local runs keep the tight 60s ceiling so a real regression
 * still fails fast. RUNNER_ENVIRONMENT is a runner default, so both gate steps
 * read it without an `env:` mapping; ci.yml's web_shell_e2e_smoke shard 1 gets
 * the tier only on the ARM64 pool, and e2e.yml's nightly browser-regression
 * step is ubuntu-latest. The gate sets its per-case ceiling 30s above this
 * budget, under the integration suite's 5-minute testTimeout, so the budget
 * assertion is always observed before a case timeout.
 *
 * Pure and read at call time so the decision is pinned state-by-state with a
 * plain object instead of real time
 * (scripts/tests/document-export-budget.test.ts).
 *
 * 日本語
 * 最大サイズのトランスクリプト文書を扱うブラウザゲートの、実時間（wall-clock）の制限時間。
 *
 * 700 万文字の文書は開発マシンなら 1 分を大きく下回って描画できるが、共有のセルフホスト
 * ランナープールでは混雑時にその上限を超えた計測例がある: x64 プールで 73 秒（ci.yml の
 * web_shell_e2e_smoke の履歴。そこでは x64 固有と記されている）、68.4 秒（#17158）、60.9 秒（#17203）、
 * 64.5 秒（#17884）。そうしたホストには、対話テストハーネスが `interactive/wait.ts` で使うのと同じ
 * 3 倍の係数を適用する。GitHub ホストの CI とローカル実行は厳しい 60 秒の上限のままにして、
 * 本物の性能劣化（regression）はすぐに失敗させる。RUNNER_ENVIRONMENT はランナーが既定で設定する
 * 変数なので、どちらのゲートのステップも `env:` の割り当て無しで読める。ci.yml の
 * web_shell_e2e_smoke シャード 1 がこの段階（3 倍）になるのは ARM64 プール上だけで、e2e.yml の
 * 夜間ブラウザ回帰テストのステップは ubuntu-latest で動く。ゲートはケースごとの上限を
 * この予算より 30 秒長く設定し、それは統合テストスイートの 5 分の testTimeout より短いので、
 * ケースのタイムアウトより先に必ず予算のアサーションが観測される。
 *
 * 純粋関数で、呼び出し時に環境を読むので、実時間ではなく素のオブジェクトを渡して状態ごとの判定を
 * 固定できる（scripts/tests/document-export-budget.test.ts）。
 *
 * 【補足】このファイルの役割: integration-tests/chat-transcript-document.test.ts が、巨大な会話記録の
 * 文書エクスポートを描画する際の制限時間（ミリ秒）を求めるために使う。
 * RUNNER_ENVIRONMENT が 'self-hosted' なら 180 秒、それ以外（GitHub ホスト・ローカル）は 60 秒。
 */

const LOCAL_BUDGET_MS = 60_000;
const SELF_HOSTED_MULTIPLIER = 3;

// 【補足】env を引数で受け取る（process.env を直接読まない）ことでテストから任意の環境を注入できる。
// NodeJS.ProcessEnv は「任意の文字列キー → string | undefined」のインデックスシグネチャ型で、
// Java の Map<String, String> に近い。
export function documentExportBudgetMs(env: NodeJS.ProcessEnv): number {
  return env['RUNNER_ENVIRONMENT'] === 'self-hosted'
    ? LOCAL_BUDGET_MS * SELF_HOSTED_MULTIPLIER
    : LOCAL_BUDGET_MS;
}
