/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    reporters: ['default', 'junit'],
    outputFile: {
      junit: 'junit.xml',
    },
    // Kernel integration tests spawn real Node child processes.
    //
    // 日本語
    // カーネルの統合テストは実際に Node.js の子プロセスを起動する。
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // RPC-timeout exemption; see scripts/tests/unit-vitest-configs.test.ts.
    //
    // 日本語
    // RPC のタイムアウトに関する例外。対象と条件は scripts/tests/unit-vitest-configs.test.ts を参照。
    dangerouslyIgnoreUnhandledErrors: process.platform !== 'linux',
  },
});
