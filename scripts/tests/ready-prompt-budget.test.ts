/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  MAX_READY_PROMPT_BUDGET_MS,
  readyPromptBudgetMs,
} from '../../integration-tests/ready-prompt-budget.js';

// 【補足】このファイルの役割: 統合テスト（integration-tests）が「CLI 起動後に入力プロンプトが
// 表示される（ready prompt）までの待ち時間の上限」を、CI ランナーの種類ごとに決める関数
// readyPromptBudgetMs()（integration-tests/ready-prompt-budget.ts）の分岐を固定するユニットテスト。
// 引数は環境変数に相当するオブジェクト（RUNNER_ENVIRONMENT / RUNNER_OS / RUNNER_ARCH /
// QWEN_SANDBOX）で、戻り値はミリ秒。遅いランナーでは長め、それ以外は 30 秒で早めに失敗させる。
// 予算が短すぎると遅いランナーで誤って失敗し（flaky）、長すぎると本当のハングの検出が遅れる。
// import 先は `.js` だが、TypeScript の ESM ではビルド後の拡張子で書く慣習のため（実体は .ts）。

// The interactive real-spawn cases sit in a file no PR-triggered job
// collects: ci.yml's PR-gated integration_no_ak leg runs an explicit
// allow-list under --root ./integration-tests that does not name it, and the
// whole-root legs run post-merge and at release. The #13552 budget decision
// is therefore pinned here, where test:scripts collects it on every PR — the
// same shape as integration-vitest-config.test.ts's RUNNER_ENVIRONMENT pin.
//
// 日本語
// 実際に CLI を起動する対話型（interactive）テストケースは、PR をトリガーとするどのジョブにも
// 収集されないファイルにある: ci.yml の PR 用 integration_no_ak レーンは --root ./integration-tests
// の下で明示的な許可リストを実行しており、そのファイルは含まれていない。ルート全体を回すレーンは
// マージ後とリリース時にしか走らない。そこで #13552 の予算に関する決定は、test:scripts が毎 PR で
// 収集するこの場所で固定する — integration-vitest-config.test.ts の RUNNER_ENVIRONMENT 固定と同じ形。
describe('readyPromptBudgetMs', () => {
  // 【補足】エクスポートされる最大値 MAX_READY_PROMPT_BUDGET_MS が、全分岐の最大値と一致し、
  // かつ統合テストの testTimeout（300 秒）未満であることを確認する。
  it('exports the widest budget so suite ceilings derive from it', () => {
    const branches = [
      readyPromptBudgetMs({}),
      readyPromptBudgetMs({ RUNNER_ENVIRONMENT: 'github-hosted' }),
      readyPromptBudgetMs({
        RUNNER_ENVIRONMENT: 'github-hosted',
        RUNNER_OS: 'macOS',
        RUNNER_ARCH: 'X64',
      }),
      readyPromptBudgetMs({ RUNNER_ENVIRONMENT: 'self-hosted' }),
      readyPromptBudgetMs({
        RUNNER_ENVIRONMENT: 'self-hosted',
        QWEN_SANDBOX: 'docker',
      }),
    ];
    // MAX derives from every TIER, so this cross-check reddens when a new
    // tier is added without being sampled here. The parity suite sizes its
    // per-case timeouts from MAX, so a raise moves those ceilings too.
    //
    // 日本語
    // MAX はすべての段階（TIER）から導出されるので、新しい段階をここでサンプルせずに追加すると
    // この相互チェックが失敗する。parity スイートはケースごとのタイムアウトを MAX から決めているため、
    // 値を引き上げるとそれらの上限も連動して動く。
    expect(Math.max(...branches)).toBe(MAX_READY_PROMPT_BUDGET_MS);
    // "Any budget here must stay under the suite's testTimeout"
    // (ready-prompt-budget.ts): interactive-session.test.ts sets no per-case
    // timeout and inherits integration-tests/vitest.config.ts's 300s default.
    //
    // 日本語
    // 「ここでの予算はすべてスイートの testTimeout 未満でなければならない」
    // （ready-prompt-budget.ts の記述）: interactive-session.test.ts はケースごとのタイムアウトを
    // 設定しておらず、integration-tests/vitest.config.ts の既定値 300 秒を継承する。
    expect(MAX_READY_PROMPT_BUDGET_MS).toBeLessThan(300_000);
  });

  // 【補足】共有のセルフホストランナーは負荷が高く遅いので 90 秒に広げる（issue #13552）。
  it('widens the ready-prompt budget on shared self-hosted runners (#13552)', () => {
    expect(readyPromptBudgetMs({ RUNNER_ENVIRONMENT: 'self-hosted' })).toBe(
      90_000,
    );
  });

  // 【補足】セルフホスト + Docker サンドボックスではコンテナ起動の停滞（#14191）があるため 180 秒。
  it('widens the self-hosted docker boot budget past the #14191 stall', () => {
    expect(
      readyPromptBudgetMs({
        RUNNER_ENVIRONMENT: 'self-hosted',
        QWEN_SANDBOX: 'docker',
      }),
    ).toBe(180_000);
    // The self-hosted no-sandbox legs (e2e.yml's sandbox:none matrix and the
    // release sandbox:none legs) export QWEN_SANDBOX=false, not an unset
    // variable: a truthiness check instead of === 'docker' would widen them.
    //
    // 日本語
    // セルフホストのサンドボックス無しレーン（e2e.yml の sandbox:none マトリクスと、リリースの
    // sandbox:none レーン）は、変数を未設定にするのではなく QWEN_SANDBOX=false をエクスポートする。
    // === 'docker' ではなく真偽値判定（truthiness check）にすると、文字列 'false' も真と評価され、
    // これらのレーンまで予算が広がってしまう。
    expect(
      readyPromptBudgetMs({
        RUNNER_ENVIRONMENT: 'self-hosted',
        QWEN_SANDBOX: 'false',
      }),
    ).toBe(90_000);
  });

  it('widens the ready-prompt budget on GitHub-hosted macOS x64 (#15677)', () => {
    // macos-15-intel is the slowest host in the tui-parity matrix: the
    // installed-distribution darwin-x64 leg stalled past the 30s default on
    // 5 of its first 6 runs with the banner already rendered, so it joins
    // the 90s stall tier the self-hosted hosts already carry.
    //
    // 日本語
    // macos-15-intel は tui-parity マトリクスで最も遅いホスト: インストール済み配布物の darwin-x64
    // レーンは、最初の 6 回中 5 回で、バナーは既に描画されているのに既定の 30 秒を超えて停滞した。
    // そのため、セルフホストのホストが既に属している 90 秒の停滞対策段階に加える。
    expect(
      readyPromptBudgetMs({
        RUNNER_ENVIRONMENT: 'github-hosted',
        RUNNER_OS: 'macOS',
        RUNNER_ARCH: 'X64',
      }),
    ).toBe(90_000);
    // The stall has only been observed on the intel image; the arm64
    // macos-15 legs keep the tight fail-fast budget.
    // 停滞は intel イメージでしか観測されていないので、arm64 の macos-15 レーンは早期失敗用の短い予算のまま。
    expect(
      readyPromptBudgetMs({
        RUNNER_ENVIRONMENT: 'github-hosted',
        RUNNER_OS: 'macOS',
        RUNNER_ARCH: 'ARM64',
      }),
    ).toBe(30_000);
  });

  // 【補足】上記以外（未設定・未知の値・GitHub ホストの Linux・GitHub ホスト + docker）はすべて 30 秒。
  // 予算を広げる条件が意図せず広がっていないことを確認する否定側のテスト。
  it('keeps the tight 30s budget in every other runner state', () => {
    expect(readyPromptBudgetMs({ RUNNER_ENVIRONMENT: 'github-hosted' })).toBe(
      30_000,
    );
    expect(readyPromptBudgetMs({})).toBe(30_000);
    expect(readyPromptBudgetMs({ RUNNER_ENVIRONMENT: 'unmapped-value' })).toBe(
      30_000,
    );
    // The ubuntu legs of every workflow keep the tight fail-fast budget.
    // すべてのワークフローの ubuntu レーンは早期失敗用の短い予算のまま。
    expect(
      readyPromptBudgetMs({
        RUNNER_ENVIRONMENT: 'github-hosted',
        RUNNER_OS: 'Linux',
        RUNNER_ARCH: 'X64',
      }),
    ).toBe(30_000);
    // The docker-boot stall class has only been observed on the shared
    // self-hosted ECS pool; hosted VMs keep the tight fail-fast budget.
    //
    // 日本語
    // Docker 起動時の停滞は、共有のセルフホスト ECS プールでしか観測されていない。GitHub ホストの
    // VM は早期失敗用の短い予算のまま。
    expect(
      readyPromptBudgetMs({
        RUNNER_ENVIRONMENT: 'github-hosted',
        QWEN_SANDBOX: 'docker',
      }),
    ).toBe(30_000);
  });
});
