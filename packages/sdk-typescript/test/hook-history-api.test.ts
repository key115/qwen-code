/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: DaemonClient（src/daemon/DaemonClient.ts）の「ターンごとのフック実行履歴」取得 API
// getSessionTurnHooksPage() が、正しい REST URL を組み立てて送るかを検証するテスト。
// フック（hooks）はツール実行前後などに走る利用者定義の処理で、その実行記録をページ単位で取得する。
import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../src/daemon/DaemonClient.js';
import type { DaemonTransport } from '../src/daemon/DaemonTransport.js';

describe('hook history REST API', () => {
  // 【補足】検証ポイント:
  //  1. トランスポートが WebSocket（acp-ws）でも、この API は WebSocket 経由ではなく REST 用の restFetch を使う（fetch は呼ばれない）
  //  2. セッション ID / ターン ID に含まれる '/' や '#' が %2F / %23 にパーセントエンコードされる
  //     （エンコードしないと '/' でパスが分かれたり、'#' 以降が URL フラグメントとして切り捨てられたりする）
  //  3. snapshot / start / limit がクエリ文字列になる
  //  4. workspaceById() 経由ではパスの先頭に /workspaces/<id> が付く（ワークスペース単位にスコープされる）
  // vi.fn() は Vitest のモック関数（Mockito の mock に相当）。mock.calls[n][0] で n 回目の呼び出しの第 1 引数（URL）を取り出せる。
  // `as unknown as DaemonTransport` は必要なメンバーだけ持つ簡略オブジェクトを型として通すための二段階キャスト。
  it('uses native REST for encoded session/turn and workspace-qualified pages', async () => {
    const restFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(
      async () =>
        new Response(JSON.stringify({ coverage: 'unrecorded' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    const fetch = vi.fn();
    const transport = {
      type: 'acp-ws',
      restFetch,
      fetch,
    } as unknown as DaemonTransport;
    const client = new DaemonClient({
      baseUrl: 'https://daemon.example',
      transport,
    });
    await client.getSessionTurnHooksPage('session/1', 'session########1', {
      snapshot: 'signed',
      start: 50,
      limit: 50,
    });
    await client
      .workspaceById('workspace/id')
      .getSessionTurnHooksPage('session/1', 'session########1');
    expect(fetch).not.toHaveBeenCalled();
    expect(restFetch.mock.calls[0]?.[0]).toBe(
      'https://daemon.example/session/session%2F1/turns/session%23%23%23%23%23%23%23%231/hooks?snapshot=signed&start=50&limit=50',
    );
    expect(restFetch.mock.calls[1]?.[0]).toBe(
      'https://daemon.example/workspaces/workspace%2Fid/session/session%2F1/turns/session%23%23%23%23%23%23%23%231/hooks',
    );
  });
});
