/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { exitCli } from './exitCli.js';
import { gracefulExit } from './cleanup.js';

// 【補足】このファイルの役割: exitCli.ts の exitCli() が終了コードに応じて
// cleanup.ts の gracefulExit() へ正しい終了理由（exitReason）を渡すかを検証する。
// exitCli は CLI のコマンド処理から「プロセスを後片付けして終了する」ために呼ばれる入口。
//
// 【補足】vi.mock で gracefulExit を差し替えるのは、本物を呼ぶとクリーンアップ処理の後に
// 実際に process.exit され、テストランナーごと終了してしまうため。

vi.mock('./cleanup.js', () => ({
  gracefulExit: vi.fn().mockResolvedValue(undefined),
}));

describe('exitCli', () => {
  it('should gracefully exit with default exit code 0', async () => {
    // 【補足】引数省略時は終了コード 0、終了理由 'natural_end'（正常終了）になることを確認。
    await exitCli();
    expect(gracefulExit).toHaveBeenCalledWith(0, {
      exitReason: 'natural_end',
    });
  });

  it('should gracefully exit with the specified exit code', async () => {
    // 【補足】0 以外の終了コードでは終了理由が 'error' になることを確認。
    await exitCli(1);
    expect(gracefulExit).toHaveBeenCalledWith(1, {
      exitReason: 'error',
    });
  });
});
