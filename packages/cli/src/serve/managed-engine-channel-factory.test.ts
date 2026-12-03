/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-engine-channel-factory.ts の createManagedEngineChannelFactory() の単体テスト。
// Managed エンジン用の子プロセス起動ファクトリーが、Legacy 用のオプション（プロセスレジストリ等）を
// そのまま引き継ぎ、extraArgs の末尾に `--acp-execution-engine managed` を足すだけであることを確認する。
// 実際に子プロセスは起動せず、acp-bridge の createSpawnChannelFactory をモックして渡された引数だけを見る。
import { describe, expect, it, vi } from 'vitest';
import { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';

// 【補足】vi.mock() のファクトリーはファイル先頭に巻き上げ（hoist）られて import より先に実行されるため、
// そこから参照するモック関数も vi.hoisted() で先に作っておく必要がある（普通の const だと未初期化で参照エラー）。
const { createSpawnChannelFactory } = vi.hoisted(() => ({
  createSpawnChannelFactory: vi.fn(),
}));
vi.mock('@qwen-code/acp-bridge/spawnChannel', () => ({
  createSpawnChannelFactory,
}));

import { createManagedEngineChannelFactory } from './managed-engine-channel-factory.js';

describe('createManagedEngineChannelFactory', () => {
  // 【補足】Legacy のオプション（extraArgs・processRegistry）が保たれ、モード指定の引数が末尾に追加されることを検証。
  // processRegistry が同一インスタンスで渡ることは、Legacy と Managed の子プロセスがデーモンの
  // プロセス予算を共有するための前提なので重要。
  it("keeps the Legacy factory's options and appends the mode", () => {
    const processRegistry = new ProcessRegistry();
    createManagedEngineChannelFactory({
      extraArgs: ['--legacy-child-flag'],
      processRegistry,
    });
    expect(createSpawnChannelFactory).toHaveBeenCalledExactlyOnceWith({
      extraArgs: ['--legacy-child-flag', '--acp-execution-engine', 'managed'],
      processRegistry,
    });
  });
});
