/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../test-utils/mock-undici-fetch-with-global.js';
import {
  createMcpTransportFetch,
  createTransportRequestInit,
  registerMcpTransportFetchDecorator,
  registerReservedMcpHeader,
} from '../mcp/connector/transport/support.js';
import type { MCPServerConfig } from '../mcp/mcpServerConfig.js';

// 【補足】このファイルの役割: MCP サーバーとの HTTP 通信（transport）に使う fetch の拡張ポイントを検証する。
// 対象は mcp/connector/transport/support.ts の以下の関数。
// - registerMcpTransportFetchDecorator(): 製品側（ホスト）が MCP 通信の fetch を包む「デコレーター」を登録する。
// - createMcpTransportFetch(): タイムアウト付き fetch に登録済みデコレーターを順に被せて返す。
// - registerReservedMcpHeader(): 製品が予約したヘッダー名を登録し、ユーザー設定（MCP サーバー設定の
//   headers）から同名ヘッダーを取り除かせる（偽装防止）。
// 2 行目の mock-undici-fetch-with-global.js は undici の fetch を globalThis.fetch に流す副作用 import で、
// これにより globalThis.fetch の spy だけで実際の送信内容（ヘッダー）を捕まえられる。
// 登録関数はプロセス全体の状態を変えるため、各テストは try/finally で dispose()（登録解除）している。

describe('MCP transport fetch decorators', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let fetchSpy: any;

  beforeEach(() => {
    fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('ok', { status: 200 }));
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  // 【補足】fetch がちょうど 1 回呼ばれたことを確認し、その呼び出しの第 2 引数（RequestInit）の
  // ヘッダーを Headers オブジェクトとして取り出すヘルパー。`!` は「undefined ではない」と
  // コンパイラに伝える非 null アサーション（実行時のチェックはしない）。
  function captureHeaders(): Headers {
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const init = fetchSpy.mock.calls[0]![1] as RequestInit | undefined;
    return new Headers(init?.headers);
  }

  // 【補足】デコレーターは「元の fetch（inner）を受け取り、新しい fetch を返す関数」。
  // ここではヘッダー X-Decorated を足すデコレーターを登録し、実際の送信に反映されることを確かめる。
  it('applies registered decorators to every transport fetch', async () => {
    const dispose = registerMcpTransportFetchDecorator(
      (inner) => (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set('X-Decorated', 'yes');
        return inner(url, { ...init, headers });
      },
    );
    try {
      const transportFetch = createMcpTransportFetch({
        command: 'server',
      } as MCPServerConfig);
      await transportFetch('https://example.test/mcp');
      expect(captureHeaders().get('X-Decorated')).toBe('yes');
    } finally {
      dispose();
    }
  });

  // 【補足】デコレーターの適用時に例外が出ても、MCP 接続自体を壊さずそのデコレーターだけ飛ばす
  // ことを検証する（拡張機能の不具合で MCP ツールが全部使えなくなるのを防ぐため）。
  it('skips a decorator that throws instead of failing transport creation', async () => {
    const dispose = registerMcpTransportFetchDecorator(() => {
      throw new Error('boom');
    });
    try {
      const transportFetch = createMcpTransportFetch({
        command: 'server',
      } as MCPServerConfig);
      await transportFetch('https://example.test/mcp');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  // 【補足】予約ヘッダーは大文字小文字を区別せず除去され（HTTP ヘッダー名は case-insensitive）、
  // それ以外のユーザー設定ヘッダー（X-Other）は残ることを確認する。ユーザーが製品用の
  // 安全タグなどを偽造（forged）して送れないようにするための仕組み。
  it('strips product-declared reserved headers from connection-level config', () => {
    const dispose = registerReservedMcpHeader('X-Qwen-Model-Safety-Tag');
    try {
      const init = createTransportRequestInit(
        {
          command: 'server',
          headers: {
            'x-qwen-model-safety-tag': 'forged',
            'X-Other': 'keep',
          },
        } as MCPServerConfig,
        {},
        {
          allowedEnvironmentVariables: [],
          blockedEnvironmentVariables: [],
          enableEnvironmentVariableRedaction: false,
        },
      );
      const headers = new Headers(init.headers);
      expect(headers.get('X-Qwen-Model-Safety-Tag')).toBeNull();
      expect(headers.get('X-Other')).toBe('keep');
    } finally {
      dispose();
    }
  });
});
