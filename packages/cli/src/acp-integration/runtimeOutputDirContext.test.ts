// 【補足】このファイルの役割: runtimeOutputDirContext.ts の runWithAcpRuntimeOutputDir() の単体テスト。
// この関数は設定（settings.merged.advanced.runtimeOutputDir）で指定されたランタイム出力ディレクトリを、
// cwd 基準で解決したうえで、渡された関数 fn の非同期文脈（AsyncLocalStorage）の中だけで有効にする
// （core の Storage.runWithRuntimeBaseDir() に委譲）。プロセス全体のグローバル状態を書き換えないので、
// 1 つのデーモン子プロセス内で複数ワークスペースのセッションが並行しても出力先が混ざらない。
// 呼び出し元: packages/cli/src/acp-integration/acpAgent.ts（セッション作成・読み込み時）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../config/settings.js';
import { runWithAcpRuntimeOutputDir } from './runtimeOutputDirContext.js';

describe('runWithAcpRuntimeOutputDir', () => {
  // 【補足】前後でグローバルなランタイム基準ディレクトリと環境変数 QWEN_RUNTIME_DIR をリセットし、
  // 他のテストや実行環境の設定に影響されないようにする。
  beforeEach(() => {
    Storage.setRuntimeBaseDir(null);
    delete process.env['QWEN_RUNTIME_DIR'];
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    delete process.env['QWEN_RUNTIME_DIR'];
  });

  it('uses the merged runtimeOutputDir relative to cwd within the async context', async () => {
    // 【補足】コールバック内では cwd + '.qwen-runtime' が基準ディレクトリになり、
    // コールバックを抜けると既定（グローバルな ~/.qwen 相当）に戻ることを確認する。
    const cwd = path.resolve('workspace', 'project-a');
    const settings = {
      merged: {
        advanced: {
          runtimeOutputDir: '.qwen-runtime',
        },
      },
    } as LoadedSettings;

    await runWithAcpRuntimeOutputDir(settings, cwd, async () => {
      expect(Storage.getRuntimeBaseDir()).toBe(path.join(cwd, '.qwen-runtime'));
    });

    expect(Storage.getRuntimeBaseDir()).toBe(Storage.getGlobalQwenDir());
  });
});
