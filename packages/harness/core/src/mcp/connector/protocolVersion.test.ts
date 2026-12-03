/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { runLogger } from '../../utils/runLogger.js';
import type { MCPServerConfig } from '../mcpServerConfig.js';
import {
  hasRequestedProtocolVersion,
  pinnedLegacyProtocolVersion,
  pinsModernProtocolVersion,
  resolveProtocolNegotiation,
} from './protocolVersion.js';

// 【補足】このファイルの役割: ./protocolVersion.ts の関数群を検証する。MCP サーバー設定の
// `protocolVersion`（例: '2025-06-18' はレガシー系、'2026-07-28' はモダン系）を解釈して、
// 接続時の交渉方針（auto / legacy / pin 固定）をどう決めるかが対象。
// 主な観点: 指定なし・既知モダン・既知レガシー・交渉不可トランスポート・未知の値・空白文字列。
// runLogger.warn は spyOn で差し替え、警告が出た回数も確認する（未知値を黙って無視しないため）。

// 【補足】トランスポート既定の「自動交渉」方針。`as const` で値をリテラル型に固定している
// （Java の定数に近いが、型レベルで 'auto' という文字列そのものになる）。
const AUTOMATIC = { mode: 'auto' } as const;

// 【補足】必要なフィールドだけを持つ MCPServerConfig を作るテスト用ヘルパー。
function server(fields: Partial<MCPServerConfig>): MCPServerConfig {
  return fields as MCPServerConfig;
}

describe('resolveProtocolNegotiation', () => {
  // 【補足】各テストで runLogger.warn に付けたスパイを元に戻す。
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】protocolVersion 未指定なら、第 3 引数（トランスポート既定）をそのまま返す。
  // SSE のように既定が undefined（交渉なし）でもそのまま undefined が返る。
  it('passes the transport default through when no revision is configured', () => {
    expect(
      resolveProtocolNegotiation('stdio', server({ command: 'node' }), AUTOMATIC),
    ).toEqual(AUTOMATIC);
    expect(
      resolveProtocolNegotiation(
        'sse',
        server({ type: 'sse', url: 'https://example.test/sse' }),
        undefined,
      ),
    ).toBeUndefined();
  });

  // 【補足】既知のモダン系は `{ mode: { pin } }` で固定し、自動フォールバックしない。
  it('pins a known modern revision without falling back', () => {
    expect(
      resolveProtocolNegotiation(
        'http',
        server({
          url: 'https://example.test/mcp',
          protocolVersion: '2026-07-28',
        }),
        AUTOMATIC,
      ),
    ).toEqual({ mode: { pin: '2026-07-28' } });
  });

  // 【補足】既知のレガシー系は `initialize` ハンドシェイク（mode: 'legacy'）を使う。
  it('runs the legacy handshake for a known legacy revision', () => {
    expect(
      resolveProtocolNegotiation(
        'http',
        server({
          url: 'https://example.test/mcp',
          protocolVersion: '2025-11-25',
        }),
        AUTOMATIC,
      ),
    ).toEqual({ mode: 'legacy' });
  });

  // 【補足】SSE/WebSocket の既定は legacy だが、明示指定があればモダン系の pin も適用される。
  it('applies an explicit revision on SSE and WebSocket transports', () => {
    expect(
      resolveProtocolNegotiation(
        'sse',
        server({
          type: 'sse',
          url: 'https://example.test/sse',
          protocolVersion: '2026-07-28',
        }),
        { mode: 'legacy' },
      ),
    ).toEqual({ mode: { pin: '2026-07-28' } });
    expect(
      resolveProtocolNegotiation(
        'sse',
        server({
          type: 'sse',
          url: 'https://example.test/sse',
          protocolVersion: '2025-06-18',
        }),
        { mode: 'legacy' },
      ),
    ).toEqual({ mode: 'legacy' });
  });

  // 【補足】SDK ホスト型は交渉できない（fallback=undefined）ので指定は無視され、警告が 1 回出る。
  it('ignores the revision on transports that cannot negotiate', () => {
    const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    expect(
      resolveProtocolNegotiation(
        'sdk',
        server({ type: 'sdk', protocolVersion: '2026-07-28' }),
        undefined,
      ),
    ).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  // 【補足】未知の値（新しすぎる日付・'latest' などの誤記）はエラーにせず既定方針に戻し、
  // 値ごとに警告を出す（2 値 → 2 回）。
  it('keeps the default for unknown revisions', () => {
    const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    for (const protocolVersion of ['2027-03-01', 'latest']) {
      expect(
        resolveProtocolNegotiation(
          'http',
          server({ url: 'https://example.test/mcp', protocolVersion }),
          AUTOMATIC,
        ),
      ).toEqual(AUTOMATIC);
    }
    expect(warn).toHaveBeenCalledTimes(2);
  });

  // 【補足】hasRequestedProtocolVersion() は「既知のリビジョンが明示されたか」。false なら
  // connectMcpServer.ts 側のレガシーハンドシェイクへの再試行が有効のまま残る。
  it('keeps the legacy retry for unrecognized revisions', () => {
    vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    expect(
      hasRequestedProtocolVersion(server({ protocolVersion: '2.0' })),
    ).toBe(false);
    expect(
      hasRequestedProtocolVersion(server({ protocolVersion: '2026-07-28' })),
    ).toBe(true);
  });

  // 【補足】空白だけの値は trim 後に空になり、未指定と同じ扱いになる。
  it('treats a blank revision as unconfigured', () => {
    expect(
      hasRequestedProtocolVersion(
        server({ command: 'node', protocolVersion: '  ' }),
      ),
    ).toBe(false);
    expect(
      resolveProtocolNegotiation(
        'stdio',
        server({ command: 'node', protocolVersion: '  ' }),
        AUTOMATIC,
      ),
    ).toEqual(AUTOMATIC);
  });
});

describe('pinnedLegacyProtocolVersion', () => {
  // 【補足】initialize で提示するバージョンとして、レガシー系が指定されたときだけ値を返す。
  it('returns only a configured legacy revision', () => {
    expect(
      pinnedLegacyProtocolVersion(server({ protocolVersion: '2025-06-18' })),
    ).toBe('2025-06-18');
    expect(
      pinnedLegacyProtocolVersion(server({ protocolVersion: '2026-07-28' })),
    ).toBeUndefined();
    expect(pinnedLegacyProtocolVersion(server({}))).toBeUndefined();
  });
});

describe('pinsModernProtocolVersion', () => {
  // 【補足】モダン系が指定されているか。true なら旧式 SSE へのフォールバックを行わない判断に使われる。
  it('is true only for a configured modern revision', () => {
    expect(
      pinsModernProtocolVersion(server({ protocolVersion: '2026-07-28' })),
    ).toBe(true);
    expect(
      pinsModernProtocolVersion(server({ protocolVersion: '2025-11-25' })),
    ).toBe(false);
    expect(pinsModernProtocolVersion(server({}))).toBe(false);
  });
});
