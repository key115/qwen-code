/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { MCPServerConfig } from '../mcpServerConfig.js';
import { protocolNegotiationOptions } from './connectMcpServer.js';

// 【補足】このファイルの役割: ./connectMcpServer.ts の protocolNegotiationOptions() が、
// MCP サーバーのトランスポート種別ごとに正しい「プロトコルバージョン交渉方針」を返すかを検証する。
// - mode: 'auto'   … SDK が新しいプロトコルを試す probe を行い、だめなら旧方式へ戻る
// - mode: 'legacy' … 旧来の `initialize` ハンドシェイクだけを使う
// - undefined      … 交渉しない（SDK ホスト型など）
// 結果は connectMcpServer.ts で SDK の Client.connect() に渡され、接続方式に影響する。

// 【補足】テスト用に任意のフィールドだけを持つ設定オブジェクトを作るヘルパー（型を強制キャスト）。
function config(overrides: Record<string, unknown>): MCPServerConfig {
  return overrides as MCPServerConfig;
}

describe('protocolNegotiationOptions', () => {
  // 【補足】type: 'sdk' は SDK ホスト型（同一プロセス内のブリッジ）。command を持っていても
  // stdio とみなして probe してはいけない（probe タイムアウトが致命的エラーになるため）。
  it('skips negotiation for SDK-hosted servers that still carry a command', () => {
    expect(
      protocolNegotiationOptions(
        config({ type: 'sdk', command: 'npx', args: ['-y', 'pkg'] }),
      ),
    ).toBeUndefined();
  });

  // 【補足】stdio では probe 専用のタイムアウトを付けず、SDK が接続タイムアウトから時間配分する。
  // npx のコールドスタートなど起動が遅いケースで早すぎるタイムアウトを避けるため。
  it('lets the SDK budget stdio probes from the connect timeout', () => {
    expect(protocolNegotiationOptions(config({ command: 'npx' }))).toEqual({
      mode: 'auto',
    });
  });

  // 【補足】SSE / WebSocket は新プロトコルの probe に対応しないため、既定は legacy。
  it('keeps SSE and WebSocket servers on the legacy handshake by default', () => {
    expect(
      protocolNegotiationOptions(config({ type: 'sse', url: 'https://x/sse' })),
    ).toEqual({ mode: 'legacy' });
    expect(
      protocolNegotiationOptions(config({ type: 'ws', url: 'wss://x/ws' })),
    ).toEqual({ mode: 'legacy' });
  });

  // 【補足】httpUrl（Streamable HTTP）は probe 付きの auto 交渉。probe の個別予算は指定しない。
  it('probes streamable HTTP with the default budget', () => {
    expect(
      protocolNegotiationOptions(config({ httpUrl: 'https://x/mcp' })),
    ).toEqual({ mode: 'auto' });
  });
});
