/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ホスト型ハーネス（hosted harness）をプロセスとして起動する
// cli/hosted-harness-process.test.ts だけを実行する Vitest 設定。
// ルート package.json の `test:integration:hosted:sandbox:none` スクリプトから使われる。
// 子プロセスを扱うため pool: 'forks'（ワーカースレッドではなく別プロセス）で、1 プロセスずつ直列に実行する。
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['cli/hosted-harness-process.test.ts'],
    testTimeout: 90_000,
    hookTimeout: 15_000,
    retry: 0,
    fileParallelism: false,
    pool: 'forks',
    poolOptions: { forks: { minForks: 1, maxForks: 1 } },
  },
});
