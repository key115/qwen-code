/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: transport.ts の createSSETransportWithAuth() のテスト。
// createSSETransportWithAuth() は SSE（Server-Sent Events）方式の MCP サーバー向けに、
// 設定ヘッダーと OAuth アクセストークンを組み合わせてトランスポート（SSEClientTransport）を作る。
// ここでは SDK の SSEClientTransport をモックし、コンストラクタに渡された requestInit.headers
// （= 実際にサーバーへ送られるヘッダー）を取り出して、次を検証する:
//   - 静的 Authorization ヘッダーが OAuth トークンで上書き・併記されないこと
//   - ホスト予約ヘッダー（偽装されると困るもの）が設定から取り除かれること
//   - ヘッダー値中の ${ENV} が環境変数で展開されること
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MCPServerConfig } from '../../mcpServerConfig.js';
import { registerReservedMcpHeader } from '../transport/support.js';
import { createSSETransportWithAuth } from './transport.js';

// 【補足】vi.mock() のファクトリから参照するため vi.hoisted() で定義（mock は import より先に評価される）。
// options には最後に生成された SSEClientTransport のコンストラクタ引数が入る。
const mocks = vi.hoisted(() => ({
  options: undefined as undefined | { requestInit?: RequestInit },
}));

// 【補足】MCP SDK のうち SSEClientTransport だけを、引数を記録するだけの偽クラスに差し替える。
// 実際の SSE 接続（ネットワーク通信）を行わずに、渡されたヘッダーを検査できる。
vi.mock('@modelcontextprotocol/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@modelcontextprotocol/client')>()),
  SSEClientTransport: class {
    constructor(
      readonly url: URL,
      options: { requestInit?: RequestInit },
    ) {
      mocks.options = options;
    }
  },
}));

// 【補足】テスト用に、指定ヘッダーを持つ最小限の SSE サーバー設定を作るヘルパー。
function sseConfig(headers: Record<string, string>): MCPServerConfig {
  return {
    type: 'sse',
    url: 'https://example.test/sse',
    headers,
  } as MCPServerConfig;
}

// 【補足】モックが記録した requestInit.headers を Headers オブジェクトにして返す。
// Headers.get() はヘッダー名の大文字小文字を区別しないので、表記揺れを気にせず検証できる。
function sentHeaders(): Headers {
  return new Headers(mocks.options?.requestInit?.headers);
}

// 【補足】テスト間で記録内容と環境変数のスタブ（vi.stubEnv）が漏れないよう毎回リセットする。
beforeEach(() => {
  mocks.options = undefined;
  vi.unstubAllEnvs();
});

describe('static Authorization', () => {
  // 【補足】設定に静的 Authorization（小文字表記）があり、OAuth トークン 'old-token' も渡された場合でも、
  // 送信される Authorization は設定値のみ（'Bearer static'）であることを確認する。
  // 2 つが混在すると、どちらの資格情報でアクセスしているのか曖昧になり、意図しない認証になりうる。
  it('is kept alone, never joined by an OAuth token', async () => {
    await createSSETransportWithAuth(
      'srv',
      sseConfig({ authorization: 'Bearer static' }),
      'old-token',
    );

    expect(sentHeaders().get('authorization')).toBe('Bearer static');
  });
});

describe('createSSETransportWithAuth', () => {
  // 【補足】registerReservedMcpHeader() で予約登録したヘッダーや、ホストが使う X-Qoder-Model は、
  // ユーザー設定から送れてはいけない（ホストが付与する値を偽装できてしまうため）。
  // 予約ヘッダーが除去され、通常ヘッダー（X-Keep）と OAuth の Bearer トークンは残ることを確認する。
  // dispose() は予約登録の解除。finally で必ず呼び、他のテストへの影響を防ぐ。
  it('strips host-reserved headers from connection-level config', async () => {
    const dispose = registerReservedMcpHeader('X-Test-Reserved');
    try {
      await createSSETransportWithAuth(
        'sse-server',
        sseConfig({
          'X-Test-Reserved': 'forged',
          'X-Qoder-Model': 'forged-model',
          'X-Keep': 'keep',
        }),
        'token',
      );

      const headers = sentHeaders();
      expect(headers.get('X-Test-Reserved')).toBeNull();
      expect(headers.get('X-Qoder-Model')).toBeNull();
      expect(headers.get('X-Keep')).toBe('keep');
      expect(headers.get('Authorization')).toBe('Bearer token');
    } finally {
      dispose();
    }
  });

  // 【補足】HTTP など他のトランスポートと同様に、ヘッダー値の `${VAR}` が環境変数で展開されることを確認する。
  // （'${SSE_HEADER_VALUE}' は通常の文字列リテラルなので、TypeScript 側では展開されない点に注意）
  it('expands env vars in configured headers like the other transports', async () => {
    vi.stubEnv('SSE_HEADER_VALUE', 'expanded');

    await createSSETransportWithAuth(
      'sse-server',
      sseConfig({ 'X-From-Env': '${SSE_HEADER_VALUE}' }),
    );

    expect(sentHeaders().get('X-From-Env')).toBe('expanded');
  });
});
