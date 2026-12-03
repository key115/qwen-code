/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { MCPServerStatus, type Config } from '@qwen-code/core';
import { createMcpResourceAttachmentSource } from './mcpResourceAttachments.js';

// 【補足】このファイルの役割: mcpResourceAttachments.ts の createMcpResourceAttachmentSource() のテスト。
// この関数は、ユーザーがプロンプト中に書いた「@server:uri」形式のメンションを、MCP（Model Context
// Protocol）サーバーのリソース（ドキュメント等）として読み込むためのアダプタを作る。
// 呼び出し元: ui/hooks/useLocalTuiSessionOrchestrator.ts（対話 TUI）と
// thread-manager/thread-session/threadSession.ts（スレッドセッション）。
// Config は巨大なクラスなので、必要なメソッド（getMcpClientManager）だけを持つオブジェクトを
// `as unknown as Config` で型を偽装して渡している（Java の部分モックに近い手法）。

describe('createMcpResourceAttachmentSource', () => {
  it('uses the live session manager, server policy, and client with cancellation', async () => {
    // 【補足】3 つの操作がそれぞれ Config 経由の MCP クライアントマネージャーへ正しく委譲されるかを確認:
    //   1. findResource → findResourceByUri（URI からリソースを検索）
    //   2. canUseServer → canUseMcpServer（サーバー利用可否のポリシー判定。ここでは false を返させる）
    //   3. readResource → 接続済みクライアントの readResource。中断シグナル（AbortSignal）が
    //      そのまま渡ることで、ユーザーがキャンセルしたときに読み込みも止まる。
    const readResource = vi.fn(async () => ({ contents: [] }));
    const getClient = vi.fn(() => ({
      readResource,
      getStatus: () => MCPServerStatus.CONNECTED,
    }));
    const findResourceByUri = vi.fn();
    const canUseMcpServer = vi.fn(() => false);
    const config = {
      getMcpClientManager: () => ({
        findResourceByUri,
        getClient,
        canUseMcpServer,
      }),
    } as unknown as Config;
    const source = createMcpResourceAttachmentSource(config);
    source.findResource('docs:doc://schema?rev=1');
    expect(findResourceByUri).toHaveBeenCalledWith('docs:doc://schema?rev=1');
    expect(source.canUseServer('docs')).toBe(false);
    expect(canUseMcpServer).toHaveBeenCalledWith('docs');
    const signal = new AbortController().signal;
    await source.readResource('docs', 'doc://schema?rev=1', signal);
    expect(getClient).toHaveBeenCalledWith('docs');
    expect(readResource).toHaveBeenCalledWith('doc://schema?rev=1', { signal });
  });

  // 【補足】サーバーが接続中（CONNECTING）や切断（DISCONNECTED）の状態では、読み込みを
  // 発行せず undefined を返す（＝添付をスキップする）ことを確認。未接続のクライアントに
  // 読み込み要求を投げると、エラーや長時間の待ちになり得るため。
  it.each([
    MCPServerStatus.CONNECTING,
    MCPServerStatus.DISCONNECTED,
  ])(
    'skips resources on a %s client without issuing a read',
    async (status) => {
      const readResource = vi.fn();
      const source = createMcpResourceAttachmentSource({
        getMcpClientManager: () => ({
          getClient: () => ({ getStatus: () => status, readResource }),
        }),
      } as unknown as Config);
      expect(
        await source.readResource(
          'docs',
          'doc://schema',
          new AbortController().signal,
        ),
      ).toBeUndefined();
      expect(readResource).not.toHaveBeenCalled();
    },
  );

  it('skips resources when their client is unavailable', async () => {
    // 【補足】サーバー名に対応するクライアント自体が存在しない場合も、例外ではなく undefined を返す。
    const source = createMcpResourceAttachmentSource({
      getMcpClientManager: () => ({ getClient: () => undefined }),
    } as unknown as Config);
    expect(
      await source.readResource(
        'docs',
        'doc://schema',
        new AbortController().signal,
      ),
    ).toBeUndefined();
  });
});
