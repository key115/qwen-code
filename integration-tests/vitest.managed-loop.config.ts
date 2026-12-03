/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-loop/ 配下（マネージドエージェントのループ動作）の統合テスト用 Vitest 設定。
// .github/workflows/managed-agent-loop.yml から `--config vitest.managed-loop.config.ts` で呼ばれる。
// 通常の統合テスト設定（vitest.config.ts）は managed-loop/ を除外しているので、この設定が専用レーンになる。
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Recursive on purpose: the ordinary integration config excludes
    // `**\/managed-loop/**`, so a test in a subdirectory would otherwise be
    // collected by neither lane. `*` alone does not cross `/`.
    //
    // 日本語
    // あえて再帰パターン（**）にしている: 通常の統合テスト設定は `**/managed-loop/**` を除外しているので、
    // ここで拾わないとサブディレクトリ内のテストはどちらのレーンでも実行されなくなる。
    // `*` だけでは `/` をまたいでマッチしない。
    include: ['managed-loop/**/*.test.ts'],
    // Must stay above the sum of the ceilings each scenario declares for
    // itself, or this cap always fires first and reports a bare
    // "Test timed out" instead of the wait that was actually close.
    // `daemon.test.ts` declares 60s boot + 60s prompt abort + a 30s
    // `waitUntil` (150s); `hosted.test.ts` declares two 30s startup waits
    // plus two 30s `waitUntil` polls (120s). Worst case is 150s, so this
    // leaves ~90s of margin for a contended runner without letting the
    // 45-minute job budget (`managed-agent-loop.yml`) be spent on a hang.
    //
    // 日本語
    // 各シナリオが自分で宣言している待ち時間上限の合計より大きく保つこと。そうしないと、
    // 実際に限界に近かった待機ではなく、この上限が先に発火して素っ気ない "Test timed out" だけが報告される。
    // `daemon.test.ts` は起動 60 秒 + プロンプト中断 60 秒 + `waitUntil` 30 秒（計 150 秒）、
    // `hosted.test.ts` は起動待ち 30 秒 ×2 + `waitUntil` ポーリング 30 秒 ×2（計 120 秒）を宣言している。
    // 最悪 150 秒なので、240 秒なら混雑したランナーでも約 90 秒の余裕があり、かつハングで
    // ジョブ全体の 45 分予算（`managed-agent-loop.yml`）を食いつぶすこともない。
    testTimeout: 240_000,
    hookTimeout: 30_000,
    retry: 0,
    fileParallelism: false,
    pool: 'forks',
    poolOptions: { forks: { minForks: 1, maxForks: 1 } },
  },
});
