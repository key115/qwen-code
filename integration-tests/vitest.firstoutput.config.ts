/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: qwen デーモンの「最初の出力が出るまでの時間」を測るベンチマーク
// qwen-daemon-first-output-benchmark.test.ts だけを実行する Vitest 設定。
// 構成は vitest.loadtest.config.ts と同じ（globalSetup 利用・SDK をビルド済み dist に alias・直列実行）。
import { defineConfig } from 'vitest/config';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    // The benchmark supplies its own per-test timeout, which overrides this.
    // ベンチマーク側がテストごとのタイムアウトを自前で指定し、そちらがこの値より優先される。
    testTimeout: 10 * 60 * 1000,
    root: __dirname,
    globalSetup: './globalSetup.ts',
    reporters: ['default'],
    include: ['**/qwen-daemon-first-output-benchmark.test.ts'],
    retry: 0,
    fileParallelism: false,
  },
  resolve: {
    alias: {
      '@qwen-code/sdk': resolve(
        __dirname,
        '../packages/sdk-typescript/dist/index.mjs',
      ),
    },
  },
});
