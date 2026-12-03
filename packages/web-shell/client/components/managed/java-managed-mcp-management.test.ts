import { expect, it, vi } from 'vitest';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import type { ManagedMcpManagementSnapshot } from './managed-mcp-management-types';

// 【補足】このファイルの役割: createJavaManagedAgentProvider()（java-managed-agent-provider.ts）が返す
// プロバイダーの mcpManagement（セッション単位の MCP サーバー管理: 照会・コマンド送信・非同期操作の照会）が、
// Java 製マネージドエージェントサーバーの WebShell 用 POST ルートへ正しく接続されることを検証する。
// UI 側の利用元は use-managed-mcp-management.ts。fetch を vi.fn で差し替え、送信 URL・ヘッダー・本文と、
// 応答の同一性チェック（別セッション/別操作の応答を拒否）を確認する。

// 【補足】サーバー応答として返す管理スナップショットの雛形。operation は直近の restart 操作が完了（settled）した状態。
const snapshot: ManagedMcpManagementSnapshot = {
  sessionId: 'session-a',
  revision: 1,
  supported: true,
  availableServers: [],
  servers: [],
  operation: {
    operationId: 'operation-a',
    action: 'restart',
    serverId: 'docs',
    revision: 1,
    state: 'settled',
  },
};
// 【補足】任意の値を JSON 応答（content-type: application/json）の Response にする小さなヘルパー。
const response = (body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
  });

// 【補足】query / submit / operation の 3 操作が、それぞれ決まった URL へ POST され、
// 呼び出し元の中断シグナル（AbortSignal）・Cookie 送信（credentials: 'include'）・getHeaders の認証ヘッダーが
// すべて付くことを検証する。本文には sessionId と requestId が入り、submit では呼び出し側が渡した
// requestId / idempotencyKey（冪等キー）をそのまま使う（リロード後の再送で同じキーを使うため）。
// `provider.mcpManagement!` の `!` は非 null アサーション（任意機能だがこのプロバイダーでは必ずある前提）。
it('connects all management actions to authenticated, cancellable WebShell POST routes', async () => {
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => response(snapshot));
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://product.example',
    getHeaders: () => ({ authorization: 'Bearer scoped' }),
    fetch: fetchImpl,
  });
  const abort = new AbortController();
  const request = { clientId: 'client', signal: abort.signal };
  await provider.mcpManagement!.query('session-a', request);
  await provider.mcpManagement!.submit(
    'session-a',
    { action: 'restart', serverId: 'docs', expectedRevision: 0 },
    {
      ...request,
      requestId: 'original-request',
      idempotencyKey: 'original-command',
    },
  );
  await provider.mcpManagement!.operation('session-a', 'operation-a', request);
  const calls = fetchImpl.mock.calls;
  expect(calls.map(([url]) => url)).toEqual([
    'https://product.example/api/agent/web-shell/v1/session-mcp/management/query',
    'https://product.example/api/agent/web-shell/v1/session-mcp/management/submit',
    'https://product.example/api/agent/web-shell/v1/session-mcp/management/operations/query',
  ]);
  for (const [, init] of calls) {
    expect(init?.method).toBe('POST');
    expect(init?.signal).toBe(abort.signal);
    expect(init?.credentials).toBe('include');
    expect(new Headers(init?.headers).get('authorization')).toBe(
      'Bearer scoped',
    );
  }
  expect(JSON.parse(String(calls[0][1]?.body))).toEqual({
    sessionId: 'session-a',
    requestId: expect.any(String),
  });
  expect(JSON.parse(String(calls[1][1]?.body))).toEqual({
    sessionId: 'session-a',
    action: 'restart',
    serverId: 'docs',
    expectedRevision: 0,
    requestId: 'original-request',
    idempotencyKey: 'original-command',
  });
  expect(JSON.parse(String(calls[2][1]?.body))).toEqual({
    sessionId: 'session-a',
    operationId: 'operation-a',
    requestId: expect.any(String),
  });
});

// 【補足】edit コマンドでは公開済みサーバー定義の pin（serverId・serverRevision・定義ダイジェスト）を
// そのまま送ること、そして応答の sessionId / operationId / serverId が要求と食い違う場合は
// 例外にすることを検証する。`let body` を書き換えて、同じ fetch モックが返す応答を切り替えている。
// 他セッションの結果を自分のものとして表示する事故（プロキシの取り違え等）を防ぐための同一性チェック。
it('sends exact published pins and rejects a different Session or operation identity', async () => {
  let body: unknown = {
    ...snapshot,
    operation: { ...snapshot.operation!, action: 'edit' },
  };
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => response(body));
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://product.example',
    fetch: fetchImpl,
  });
  const pin = {
    serverId: 'docs',
    serverRevision: 7,
    definitionDigest: 'd'.repeat(64),
  };
  await provider.mcpManagement!.submit(
    'session-a',
    {
      action: 'edit',
      serverId: pin.serverId,
      expectedRevision: 0,
      server: pin,
    },
    { clientId: 'client', requestId: 'request', idempotencyKey: 'key' },
  );
  expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body)).server).toEqual(
    pin,
  );
  body = { ...snapshot, sessionId: 'session-b' };
  await expect(
    provider.mcpManagement!.query('session-a', { clientId: 'client' }),
  ).rejects.toThrow('Session identity mismatch');
  body = {
    ...snapshot,
    operation: { ...snapshot.operation!, operationId: 'another-operation' },
  };
  await expect(
    provider.mcpManagement!.operation('session-a', 'operation-a', {
      clientId: 'client',
    }),
  ).rejects.toThrow('operation identity mismatch');
  body = {
    ...snapshot,
    operation: { ...snapshot.operation!, serverId: 'another-server' },
  };
  await expect(
    provider.mcpManagement!.submit(
      'session-a',
      { action: 'restart', serverId: 'docs', expectedRevision: 0 },
      { clientId: 'client', requestId: 'request', idempotencyKey: 'key' },
    ),
  ).rejects.toThrow('operation identity mismatch');
});

// 【補足】サーバーが supported: false（このセッションでは MCP 管理非対応）を返したとき、
// 例外にせずそのスナップショットを返すことを検証する。UI は非対応表示に使う。
it('preserves unsupported management snapshots as an explicit capability result', async () => {
  const unsupported = { ...snapshot, supported: false, operation: undefined };
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://product.example',
    fetch: vi.fn<typeof fetch>().mockResolvedValue(response(unsupported)),
  });
  expect(
    await provider.mcpManagement!.query('session-a', { clientId: 'client' }),
  ).toEqual(unsupported);
});

// 【補足】productScope（テナント・操作者の名前空間）が明示された場合だけ storageScope が設定され、
// 送信中コマンドを sessionStorage に保存できる（managed-mcp-command-storage.ts）ことを検証する。
// 操作者が違えば storageScope も違う＝別ユーザーの保存データを復元しない。
it('enables tab command persistence only for an explicit tenant and actor product scope', () => {
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://product.example',
    productScope: 'tenant:actor-a',
  });
  const other = createJavaManagedAgentProvider({
    baseUrl: 'https://product.example',
    productScope: 'tenant:actor-b',
  });
  expect(provider.mcpManagement?.storageScope).toBe(provider.storageKey);
  expect(other.mcpManagement?.storageScope).not.toBe(
    provider.mcpManagement?.storageScope,
  );
});

// 【補足】productScope が未指定または空白だけなら storageScope は undefined となり、保存しない。
// 誰のデータか区別できない既定スコープで共有されるのを避けるため。
it('does not persist pending commands under a default scope', () => {
  for (const productScope of [undefined, '  ']) {
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope,
    });
    expect(provider.mcpManagement?.storageScope).toBeUndefined();
  }
});
