/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: httpAuthentication.ts の authenticateHttpConnection() のテスト。
// authenticateHttpConnection() は HTTP 系 MCP サーバーへの接続が 401 等で失敗したときに呼ばれ、
// 汎用 OAuth フロー（ブラウザでのサインイン）を始めるかどうかを判断する。
// ここでは「汎用 OAuth に進んではいけない」2 つのケースを検証する:
//   1. ホスト管理の認可アクション（McpAuthorizationRequiredError）がエラーの原因に含まれる場合
//   2. ユーザーが静的な Authorization ヘッダーを設定している場合
// どちらも connectTransport（再接続処理）が呼ばれないことを確認する。
import { describe, expect, it, vi } from 'vitest';
import { authenticateHttpConnection } from './httpAuthentication.js';
import { McpAuthorizationRequiredError } from '../authorization.js';
import { UnauthorizedError } from '../../utils/errors.js';

describe('authenticateHttpConnection', () => {
  // 【補足】UnauthorizedError の cause（原因）に McpAuthorizationRequiredError が入っている場合、
  // そのエラー自身（同一インスタンス、toBe で比較）がそのまま投げ直されることを確認する。
  // ホストはこのエラーに含まれる URL をユーザーに開かせるので、汎用 OAuth の失敗に置き換わると
  // ユーザーはサインイン手段を失ってしまう。
  // `as never` はテスト用に必要最小限のプロパティだけ渡すための型チェック回避。
  it('rethrows a managed authorization action instead of starting generic OAuth', async () => {
    const connectTransport = vi.fn(async () => {});
    const authorizationError = new McpAuthorizationRequiredError({
      type: 'open_url',
      serverId: 'user:apphub',
      connectionId: 'conn-1',
      authorizationRequestId: 'auth-1',
      url: new URL('https://auth.example.test/start'),
      expiresAtMs: Date.now() + 60_000,
    });
    const wrapped = new UnauthorizedError('MCP server requires authentication');
    (wrapped as Error & { cause?: unknown }).cause = authorizationError;

    await expect(
      authenticateHttpConnection(
        'srv',
        { url: 'https://mcp.example.com/mcp' },
        { emitMcpDiagnostic: vi.fn(), sanitizationConfig: {} } as never,
        { error: wrapped, httpReturned404: false },
        connectTransport,
      ),
    ).rejects.toBe(authorizationError);
    expect(connectTransport).not.toHaveBeenCalled();
  });

  // 【補足】設定ファイルで Authorization ヘッダーを固定指定しているのに 401 になった場合は、
  // 設定ミスとして「static Authorization」を含むエラーにし、OAuth には切り替えないことを確認する。
  it('does not turn a rejected static Authorization into an OAuth flow', async () => {
    const connectTransport = vi.fn(async () => {});

    await expect(
      authenticateHttpConnection(
        'srv',
        {
          url: 'https://mcp.example.com/mcp',
          headers: { Authorization: 'Bearer static' },
        },
        { emitMcpDiagnostic: vi.fn(), sanitizationConfig: {} } as never,
        { error: new Error('401'), httpReturned404: false },
        connectTransport,
      ),
    ).rejects.toThrow(/static Authorization/);
    expect(connectTransport).not.toHaveBeenCalled();
  });
});
