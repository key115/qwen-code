/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { JSONRPCMessage } from '@modelcontextprotocol/client';
import {
  MCP_REQUEST_CONTEXT_META_KEY,
  withRequestContextMeta,
} from './requestContext.js';

// 【補足】このファイルの役割: ./requestContext.ts の withRequestContextMeta() を検証する。
// stdio のように HTTP ヘッダーが無いトランスポートで、「どのモデルリクエスト群（request set）
// から呼ばれたツール実行か」を JSON-RPC の `params._meta` に埋め込む処理が対象。
// 検証観点: tools/call にだけ付与する／ID が無ければ付けない／既存 _meta を壊さない／
// 偽の requestSetId は上書きする。

// 【補足】現在のモデルコンテキスト（McpModelInfo）のダミー。requestSetId='set-1' が埋め込まれる値。
const info = {
  displayName: 'model',
  key: 'model-key',
  sessionId: 'session-1',
  requestSetId: 'set-1',
};

// 【補足】JSON-RPC リクエストを組み立てるヘルパー。`as unknown as` は型を強制変換する
// TypeScript の二段キャスト（ユニオン型 JSONRPCMessage に直接キャストできないため）。
function request(
  method: string,
  params: Record<string, unknown> = {},
): JSONRPCMessage {
  return {
    jsonrpc: '2.0',
    id: 1,
    method,
    params,
  } as unknown as JSONRPCMessage;
}

describe('withRequestContextMeta', () => {
  // 【補足】既存の _meta（existing: true）を残したまま、専用キーに requestSetId を追加すること。
  it('adds the request-group id to stdio tools/call params', () => {
    const message = withRequestContextMeta(
      request('tools/call', {
        name: 'show',
        arguments: {},
        _meta: { existing: true },
      }),
      info,
    ) as { params: Record<string, unknown> };

    expect(message.params['_meta']).toEqual({
      existing: true,
      [MCP_REQUEST_CONTEXT_META_KEY]: { requestSetId: 'set-1' },
    });
  });

  // 【補足】requestSetId が無ければメッセージは一切変わらない。
  it('omits the context when there is no request-set id', () => {
    expect(
      withRequestContextMeta(request('tools/call'), {
        ...info,
        requestSetId: undefined,
      }),
    ).toEqual(request('tools/call'));
  });

  // 【補足】tools/call 以外のメソッド、id の無い通知、レスポンスは対象外。
  // toBe（参照の同一性）で「コピーすらせず同じオブジェクトを返す」ことまで確認している。
  it('leaves other methods, notifications and responses untouched', () => {
    const list = request('tools/list');
    const notification = {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    } as unknown as JSONRPCMessage;
    const response = {
      jsonrpc: '2.0',
      id: 2,
      result: {},
    } as unknown as JSONRPCMessage;

    expect(withRequestContextMeta(list, info)).toBe(list);
    expect(withRequestContextMeta(notification, info)).toBe(notification);
    expect(withRequestContextMeta(response, info)).toBe(response);
  });

  // 【補足】呼び出し側が _meta に偽の requestSetId（'forged'）を入れていても正しい値で上書きし、
  // 同じオブジェクト内の他フィールド（traceId）は保持すること。
  it('preserves other fields in the request-context object', () => {
    const message = withRequestContextMeta(
      request('tools/call', {
        _meta: {
          [MCP_REQUEST_CONTEXT_META_KEY]: {
            requestSetId: 'forged',
            traceId: 'trace-1',
          },
        },
      }),
      info,
    ) as { params: Record<string, unknown> };

    expect(message.params['_meta']).toEqual({
      [MCP_REQUEST_CONTEXT_META_KEY]: {
        requestSetId: 'set-1',
        traceId: 'trace-1',
      },
    });
  });
});
