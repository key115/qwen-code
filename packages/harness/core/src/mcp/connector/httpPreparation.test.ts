/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: httpPreparation.ts の prepareHttpConnection() のテスト。
// prepareHttpConnection() は HTTP 系 MCP サーバーへ接続する前に、ヘッダーや認証プロバイダー
// （authProvider）などのトランスポート設定を準備する。ここでは次の 2 点を検証する:
//   1. OAuth 有効時、古い形式で保存されたトークン（legacy credentials）をサーバー単位の保存先へ
//      移す adoptLegacy() が、トークンプロバイダー生成より先に呼ばれること
//   2. 静的な Authorization ヘッダーがあるときは OAuth の準備を一切しないこと
import { describe, expect, it, vi } from 'vitest';

// 【補足】以下は vi.mock() のファクトリ内から参照するため vi.hoisted() で定義している。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られて import より先に実行されるので、
// 通常の const では未初期化のまま参照してしまう。
// - order: adoptLegacy と トークンプロバイダー生成 の呼び出し順を記録する配列
// - storage: MCPOAuthTokenStorage.forServer() が返す偽のトークン保存先
// - providers: McpOAuthTokenProvider に渡された保存先を記録する配列
const order = vi.hoisted(() => [] as string[]);
const storage = vi.hoisted(() => ({
  adoptLegacy: vi.fn(async () => {
    order.push('adopt');
  }),
}));
const forServer = vi.hoisted(() => vi.fn(() => storage));
const providers = vi.hoisted(() => [] as unknown[]);

// 【補足】トークン保存先・トークンプロバイダー・ヘッダーヘルパー・fetch 生成を差し替え、
// ファイル I/O やネットワークなしで準備処理の流れだけを観測できるようにする。
// support.js は importOriginal で本物を読み込み、一部の関数だけ上書きしている。
vi.mock('../oauth-token-storage.js', () => ({
  MCPOAuthTokenStorage: { forServer },
}));
vi.mock('./oauth/token-provider.js', () => ({
  McpOAuthTokenProvider: class {
    constructor(_name: string, _oauth: unknown, tokenStorage: unknown) {
      order.push('provider');
      providers.push(tokenStorage);
    }
    async tokens() {
      return undefined;
    }
  },
}));
vi.mock('./transport/headers-helper.js', () => ({
  getMcpHeadersFromHelper: async () => ({}),
}));
vi.mock('./transport/support.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createTransportRequestInit: () => ({}),
  createMcpTransportFetch: () => undefined,
}));

import { prepareHttpConnection } from './httpPreparation.js';

describe('prepareHttpConnection', () => {
  it('moves legacy credentials to the server identity before any token is read', async () => {
    const config = { url: 'https://mcp.example.com/mcp', oauth: { enabled: true } };

    await prepareHttpConnection(
      { serverName: 'github', config },
      {
        cliConfig: { emitMcpDiagnostic: vi.fn(), sanitizationConfig: {} },
      } as never,
    );

    expect(forServer).toHaveBeenCalledWith('github', config);
    expect(order).toEqual(['adopt', 'provider']);
    // The token provider reads and refreshes through the same storage.
    // トークンプロバイダーは同じ保存先を通してトークンの読み込みと更新（refresh）を行う。
    expect(providers).toEqual([storage]);
  });

  // 【補足】HTTP ヘッダー名は大文字小文字を区別しないため、両方の表記で検証する（it.each）。
  // 静的ヘッダーがあればそれだけでサインイン済みとみなし、authProvider を付けず、
  // トークン保存先にも触れない（forServer も adoptLegacy も呼ばれない）ことを確認する。
  it.each(['Authorization', 'authorization'])(
    'treats a static %s header as the whole sign-in',
    async (header) => {
      forServer.mockClear();
      order.length = 0;
      const config = {
        url: 'https://mcp.example.com/mcp',
        headers: { [header]: 'Bearer static' },
        oauth: { enabled: true },
      };

      const prepared = await prepareHttpConnection(
        { serverName: 'github', config },
        {
          cliConfig: { emitMcpDiagnostic: vi.fn(), sanitizationConfig: {} },
        } as never,
      );

      expect(prepared.transportOptions.authProvider).toBeUndefined();
      expect(forServer).not.toHaveBeenCalled();
      expect(order).toEqual([]);
    },
  );
});
