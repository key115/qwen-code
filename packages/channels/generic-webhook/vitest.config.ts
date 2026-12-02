import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    globals: true,
    reporters: ['default', 'junit'],
    outputFile: { junit: 'junit.xml' },
    // RPC-timeout exemption; see scripts/tests/unit-vitest-configs.test.ts.
    //
    // 日本語
    // RPC のタイムアウトに関する例外。対象と条件は scripts/tests/unit-vitest-configs.test.ts を参照。
    dangerouslyIgnoreUnhandledErrors: process.platform !== 'linux',
    // Shared-pool ceiling; see scripts/tests/unit-vitest-configs.test.ts.
    //
    // 日本語
    // 共有プールの制限時間は scripts/tests/unit-vitest-configs.test.ts で検証する。
    testTimeout: process.env['RUNNER_NAME']?.startsWith('ecs-qwen-')
      ? 60_000
      : undefined,
  },
  resolve: {
    alias: {
      '@qwen-code/channel-base': path.resolve(
        __dirname,
        '../base/src/index.ts',
      ),
      '@qwen-code/network-policy': path.resolve(
        __dirname,
        '../../network-policy/src/index.ts',
      ),
    },
  },
});
