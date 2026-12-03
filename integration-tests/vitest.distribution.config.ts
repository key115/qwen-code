/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: npm 配布物（パッケージとして公開される形）の検証テスト
// installed/npm-distribution.test.ts だけを実行する Vitest 設定。
// .github/workflows/tui-parity.yml から `npx vitest run --config integration-tests/vitest.distribution.config.ts` で呼ばれる。
// hookTimeout が 45 分と長いのは、beforeAll でパッケージのビルド・インストールを行うため【推測】。
// 1 プロセス・直列実行（forks + maxWorkers 1 + fileParallelism false）、retry 0 / bail 1 で
// 最初の失敗で即停止し、不安定さを再試行で隠さない方針。
import { defineConfig } from 'vitest/config';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  root: dirname(fileURLToPath(import.meta.url)),
  test: {
    include: ['installed/npm-distribution.test.ts'],
    exclude: ['**/node_modules/**'],
    testTimeout: 120_000,
    hookTimeout: 2_700_000,
    retry: 0,
    bail: 1,
    pool: 'forks',
    maxWorkers: 1,
    minWorkers: 1,
    fileParallelism: false,
    dangerouslyIgnoreUnhandledErrors: false,
  },
});
