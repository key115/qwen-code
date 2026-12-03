/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: qwen デーモン（常駐サーバー）の負荷試験
// qwen-daemon-loadtest.test.ts だけを実行する Vitest 設定。
// globalSetup.ts（統合テスト共通の事前準備）を使い、@qwen-code/sdk を
// ビルド済みの packages/sdk-typescript/dist/index.mjs に向ける alias（import 先の置き換え）を設定する。
// → SDK をソースではなく実際の配布物で検証するため（先に npm run build が必要）。
import { defineConfig } from 'vitest/config';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    testTimeout: 10 * 60 * 1000,
    root: __dirname,
    globalSetup: './globalSetup.ts',
    reporters: ['default'],
    include: ['**/qwen-daemon-loadtest.test.ts'],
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
