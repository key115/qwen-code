/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Terminal-Bench（端末操作タスクのベンチマーク）用 Vitest 設定。
// ルート package.json の `test:terminal-bench*` スクリプトから使われる。
// タイムアウトは環境変数 TB_TIMEOUT_MINUTES（既定 30 分）で調整でき、
// ベンチマークは LLM の揺らぎで失敗しうるため retry: 2（最大 2 回再試行）にしている。
import { defineConfig } from 'vitest/config';

const timeoutMinutes = Number(process.env.TB_TIMEOUT_MINUTES || '30');
const testTimeoutMs = timeoutMinutes * 60 * 1000;

export default defineConfig({
  test: {
    testTimeout: testTimeoutMs,
    globalSetup: './globalSetup.ts',
    reporters: ['default'],
    include: ['**/terminal-bench/*.test.ts'],
    retry: 2,
    fileParallelism: false,
  },
});
