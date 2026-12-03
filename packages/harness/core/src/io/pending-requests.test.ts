/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { PendingRequestManager } from './pending-requests.js';

// 【補足】このファイルの役割: PendingRequestManager（io/pending-requests.ts）の単体テスト。
// PendingRequestManager は「CLI が SDK 親プロセスへ control_request を送り、同じ ID の
// control_response を待つ」ための応答待ち管理（Java でいう Map<String, CompletableFuture>）。
// ここでは呼び出し側が ID を指定する createRequestWithId() の挙動だけを確認する。
// ツール許可要求では tool_use_id をそのまま request_id として使うため、
// 「指定した ID で照合できること」「同じ ID の二重登録を拒否すること」が重要になる。

describe('PendingRequestManager', () => {
  // 【補足】指定した ID（ここでは 'tool-call-1'）がそのまま requestId になり、
  // その ID で resolve() すると待っていた Promise が値 'allowed' で完了することを確認する。
  // resolve() の戻り値 true は「該当する保留中リクエストが見つかった」ことを表す。
  it('uses a caller-provided correlation id', async () => {
    const manager = new PendingRequestManager();
    const pending = manager.createRequestWithId<string>('tool-call-1');

    expect(pending.requestId).toBe('tool-call-1');
    expect(manager.resolve('tool-call-1', 'allowed')).toBe(true);
    await expect(pending.promise).resolves.toBe('allowed');
  });

  // 【補足】1 件目が保留中のまま同じ ID で再登録すると例外になることを確認する。
  // 黙って上書きすると 1 件目の Promise が永遠に完了しなくなる（応答待ちのハング）ため、
  // 早期にエラーで検出する設計を守るテスト。
  it('rejects duplicate caller-provided ids while the first is pending', () => {
    const manager = new PendingRequestManager();
    manager.createRequestWithId('tool-call-1');

    expect(() => manager.createRequestWithId('tool-call-1')).toThrow(
      'Pending request id is invalid or duplicated: tool-call-1',
    );
  });
});
