/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Ready-prompt startup budget for the interactive E2E harnesses.
 *
 * The sandbox:docker e2e leg boots a fresh container per attempt, and shared
 * self-hosted ECS hosts have stalled that boot past both budgets this leg
 * has run with: #13552 died at 30s on all three retries before the CLI
 * printed its prompt, and #14191 died at 90s the same way — in run
 * 38524609091 job 115744720088 all three attempts burned the whole budget
 * waiting for the "Type your message" prompt with the sandbox image already
 * local. The self-hosted docker boot therefore gets 180s, other self-hosted
 * boots keep the 90s stall budget, and everywhere else the tight 30s keeps
 * a genuinely broken boot failing fast. The one hosted host that has since
 * outgrown that default is GitHub's intel macOS image: #15677 recorded the
 * tui-parity installed-distribution darwin-x64 leg (macos-15-intel) stalling
 * past 30s on 5 of its first 6 runs — banner rendered, prompt never
 * arriving — so hosted macOS x64 joins the 90s stall tier. Any budget here
 * must stay under the suite's testTimeout (TB_TIMEOUT_MINUTES, default 5min;
 * the distribution suite pins 240s per case).
 *
 * InteractiveSession.start and the skill-hooks invocation-parity suite's
 * TestRig readiness wait use this budget; other TestRig readiness waits keep
 * their own budgets and are tracked separately.
 *
 * Pure and read at call time so the decision is pinned state-by-state with a
 * plain object instead of real time (scripts/tests/ready-prompt-budget.test.ts).
 *
 * 日本語
 * 対話型 E2E テストハーネスにおける「入力プロンプトが表示されるまで」の起動待ち時間の上限（バジェット）。
 *
 * sandbox:docker の E2E ジョブは試行ごとに新しいコンテナを起動するが、共有の
 * セルフホスト ECS ホストでは、このジョブがこれまで使ってきたどちらの上限も超えて
 * 起動が停滞したことがある。#13552 では 30 秒で 3 回のリトライすべてが CLI の
 * プロンプト表示前にタイムアウトし、#14191 では 90 秒でも同様に失敗した
 * （run 38524609091 / job 115744720088 では、サンドボックスイメージがローカルに
 * あるにもかかわらず 3 回とも「Type your message」プロンプト待ちで上限を使い切った）。
 * そこでセルフホストの docker 起動は 180 秒、それ以外のセルフホスト起動は 90 秒、
 * それ以外の環境では本当に壊れた起動を素早く失敗させるため 30 秒のままとする。
 * GitHub ホストのランナーで唯一この既定値を超えるようになったのは Intel 版 macOS
 * イメージで、#15677 では tui-parity の installed-distribution darwin-x64 ジョブ
 * （macos-15-intel）が最初の 6 回中 5 回で 30 秒を超えて停滞した（バナーは表示されるが
 * プロンプトが来ない）。このため GitHub ホストの macOS x64 も 90 秒の層に加える。
 * ここで決める値はすべて、スイートの testTimeout（TB_TIMEOUT_MINUTES、既定 5 分。
 * distribution スイートはケースごとに 240 秒固定）より短くなければならない。
 *
 * この上限を使うのは InteractiveSession.start と、skill-hooks の invocation-parity
 * スイートにおける TestRig の準備完了待ち。他の TestRig の待機は独自の上限を持ち、別途管理されている。
 *
 * 純粋関数で、呼び出し時に env を読むので、実時間を使わずプレーンなオブジェクトを
 * 渡すだけで状態ごとの判定をテストできる（scripts/tests/ready-prompt-budget.test.ts）。
 * 【補足】このファイルの役割: CI 環境（GitHub Actions のランナー種別）に応じて、対話型 E2E テストが
 * CLI 起動を待つ時間を決める。主な利用元は integration-tests/interactive/interactive-session.ts と
 * integration-tests/test-helper.ts。短すぎると遅いランナーで偽の失敗、長すぎると壊れた起動の検出が遅れる。
 * env には通常 process.env を渡す。RUNNER_ENVIRONMENT / RUNNER_OS / RUNNER_ARCH は
 * GitHub Actions がランナー上で自動設定する環境変数。
 */

// 【補足】環境ごとの待ち時間（ミリ秒）。`as const` を付けると各値がリテラル型・読み取り専用になる
// （Java の static final 定数に近い）。数値中の `_` は桁区切りで値には影響しない。
const TIERS = {
  default: 30_000,
  githubHostedMacOsX64: 90_000,
  selfHosted: 90_000,
  selfHostedDocker: 180_000,
} as const;

/** The widest branch, so a suite ceiling can be derived instead of copied. （最も長い待ち時間。スイート側のタイムアウト上限を値のコピーではなくここから導出できるようにする） */
export const MAX_READY_PROMPT_BUDGET_MS = Math.max(...Object.values(TIERS));

export function readyPromptBudgetMs(env: NodeJS.ProcessEnv): number {
  if (env['RUNNER_ENVIRONMENT'] === 'self-hosted') {
    return env['QWEN_SANDBOX'] === 'docker'
      ? TIERS.selfHostedDocker
      : TIERS.selfHosted;
  }
  if (env['RUNNER_OS'] === 'macOS' && env['RUNNER_ARCH'] === 'X64') {
    return TIERS.githubHostedMacOsX64;
  }
  return TIERS.default;
}
