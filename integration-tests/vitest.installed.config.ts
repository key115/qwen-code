/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: npm からインストールした状態の CLI（OpenTUI 版）を検証する
// installed/npm-opentui.test.ts だけを実行する Vitest 設定。
// .github/workflows/tui-parity.yml から呼ばれる。構成は vitest.distribution.config.ts とほぼ同じで、
// 直列実行・再試行なし・最初の失敗で停止（bail: 1）。hookTimeout（26 分）はセットアップ用。
import { defineConfig } from 'vitest/config';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  root: dirname(fileURLToPath(import.meta.url)),
  test: {
    include: ['installed/npm-opentui.test.ts'],
    exclude: ['**/node_modules/**'],
    testTimeout: 120_000,
    hookTimeout: 1_560_000,
    retry: 0,
    bail: 1,
    pool: 'forks',
    maxWorkers: 1,
    minWorkers: 1,
    fileParallelism: false,
    dangerouslyIgnoreUnhandledErrors: false,
  },
});
