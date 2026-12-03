/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

// 【補足】このファイルの役割: SDK の DaemonClient.addScratchWorkspace()
// （packages/sdk-typescript/src/daemon/DaemonClient.ts）の単体テスト。
// 「scratch ワークスペース」とは、デーモン（qwen serve）が管理する空ディレクトリに
// 一時的に作られる、永続化されない（persisted: false）作業場所のこと。
// 実ネットワークは使わず、fetch を vi.fn() のモックに差し替えて、
// 送信される HTTP リクエストの形とレスポンスのパース結果だけを確認する。

describe('DaemonClient workspace management', () => {
  // 【補足】POST /workspaces に body {"kind":"scratch"} を送ること、
  // そして 201 応答の JSON をそのままワークスペース情報として返すことを検証する。
  // リクエスト形式がずれるとデーモン側が通常ワークスペース追加と誤解するため、body を厳密一致で確認している。
  it('sends the exact scratch request and parses the workspace response', async () => {
    // 【補足】mockResolvedValue: 呼ばれたら常にこの Response を resolve する非同期モック。
    // Response は Node.js 18+ に組み込みの Fetch API クラス（Java の HttpResponse 相当）。
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'scratch-id',
          cwd: '/managed/scratch-Ab3',
          primary: false,
          trusted: true,
          persisted: false,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const result = await client.addScratchWorkspace();

    expect(result.cwd).toBe('/managed/scratch-Ab3');
    // 【補足】expect.objectContaining: 指定したキーだけを部分一致で比較する（headers などは無視）。
    expect(fetch).toHaveBeenCalledWith(
      'http://daemon/workspaces',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ kind: 'scratch' }),
      }),
    );
  });
});
