/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { retryContext } from '../utils/retryContext.js';
import {
  buildSessionAwareFetch,
  buildSessionIdHeaders,
  SESSION_ID_HEADER,
  wrapFetchWithSessionId,
} from './outbound-session-id.js';

// 【補足】このファイルの役割: ./outbound-session-id.ts のユニットテスト。
// LLM プロバイダー向け fetch ラッパーが、許可リストにある Routify ゲートウェイ（HTTPS のみ）宛ての
// リクエストにだけ `session_id` ヘッダーを付与し、それ以外のホストへはセッション ID を漏らさないこと、
// Request オブジェクト/init のヘッダーを正しくマージすること、retryContext の singleAttempt 時に
// リダイレクトを拒否することを検証する。実際のネットワーク通信は行わず、baseFetch を vi.fn() で差し替える。

// 【補足】getSessionId() だけを持つ Config の最小モック（`as unknown as Config` で型を強制）。
function config(sessionId = 'session-1'): Config {
  return {
    getSessionId: vi.fn().mockReturnValue(sessionId),
  } as unknown as Config;
}

describe('outbound session ID', () => {
  // 【補足】最後のテストで vi.stubGlobal('fetch', ...) によりグローバル fetch を差し替えるため、
  // 各テスト後に必ず元へ戻して他テストへの汚染を防ぐ。
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 【補足】文書化された 3 つの Routify ホストすべてで session_id ヘッダーが生成されることを確認する。

  it.each([
    'routify.alibaba-inc.com',
    'routify-online.alibaba-inc.com',
    'routify-pub.alibaba-inc.com',
  ])('matches the documented Routify host %s', (host) => {
    expect(
      buildSessionIdHeaders(config(), `https://${host}/protocol/openai/v1`),
    ).toEqual({ [SESSION_ID_HEADER]: 'session-1' });
  });

  // 【補足】(1) 既存の Authorization ヘッダーを保持すること、(2) ユーザーが付けた session_id
  // （'custom-value'）より自前の相関 ID が優先されること、(3) セッション ID はラップ時ではなく
  // リクエストごとに読まれる（途中で session-2 に変わると次のリクエストに反映される）ことを検証する。
  it('uses the current session ID for Routify requests', async () => {
    const cliConfig = config();
    const baseFetch = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(),
    );
    const wrappedFetch = wrapFetchWithSessionId(baseFetch, cliConfig);

    await wrappedFetch(
      'https://routify-pub.alibaba-inc.com/protocol/openai/v1',
      {
        headers: {
          Authorization: 'Bearer token',
          session_id: 'custom-value',
        },
      },
    );
    vi.mocked(cliConfig.getSessionId).mockReturnValue('session-2');
    await wrappedFetch(
      'https://routify-pub.alibaba-inc.com/protocol/anthropic/v1',
    );

    const firstHeaders = new Headers(baseFetch.mock.calls[0][1]?.headers);
    const secondHeaders = new Headers(baseFetch.mock.calls[1][1]?.headers);
    expect(firstHeaders.get('authorization')).toBe('Bearer token');
    expect(firstHeaders.get(SESSION_ID_HEADER)).toBe('session-1');
    expect(secondHeaders.get(SESSION_ID_HEADER)).toBe('session-2');
  });

  // 【補足】サブドメイン・許可リスト外の類似ホスト・他社 API・HTTP（非 TLS）・不正な URL の
  // いずれにもヘッダーを注入せず、init がそのまま渡されることを確認する（セッション ID 漏洩防止）。
  it.each([
    'https://sub.routify-pub.alibaba-inc.com/protocol/openai/v1',
    'https://routify-preview.alibaba-inc.com/protocol/openai/v1',
    'https://api.openai.com/v1',
    'http://routify.alibaba-inc.com/protocol/openai/v1',
    'not a URL',
  ])('does not inject the header into %s', async (url) => {
    const baseFetch = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(),
    );
    const wrappedFetch = wrapFetchWithSessionId(baseFetch, config());

    await wrappedFetch(url, {
      headers: { 'X-Existing': 'value' },
    });

    expect(baseFetch).toHaveBeenCalledWith(
      url,
      expect.objectContaining({ headers: { 'X-Existing': 'value' } }),
    );
  });

  it('does not send an empty session ID', () => {
    expect(
      buildSessionIdHeaders(
        config(''),
        'https://routify.alibaba-inc.com/protocol/openai/v1',
      ),
    ).toEqual({});
  });

  // 【補足】fetch の第 1 引数に Request オブジェクトが渡された場合、そのヘッダーを失わずに
  // init.headers へ写し、session_id を追加することを確認する。
  it('preserves headers carried by a Request object', async () => {
    const baseFetch = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(),
    );
    const wrappedFetch = wrapFetchWithSessionId(baseFetch, config());

    await wrappedFetch(
      new Request('https://routify-pub.alibaba-inc.com/protocol/openai/v1', {
        headers: { Authorization: 'Bearer token' },
      }),
    );

    const headers = new Headers(baseFetch.mock.calls[0][1]?.headers);
    expect(headers.get('authorization')).toBe('Bearer token');
    expect(headers.get(SESSION_ID_HEADER)).toBe('session-1');
  });

  // 【補足】Request と init の両方に同名ヘッダー（X-Shared）がある場合は init 側が勝つ
  // （fetch 標準と同じ優先順位）ことを確認する。
  it('merges Request and init headers before adding the session ID', async () => {
    const baseFetch = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(),
    );
    const wrappedFetch = wrapFetchWithSessionId(baseFetch, config());

    await wrappedFetch(
      new Request('https://routify-pub.alibaba-inc.com/protocol/openai/v1', {
        headers: {
          Authorization: 'Bearer token',
          'X-Shared': 'request',
        },
      }),
      { headers: { 'X-Extra': 'value', 'X-Shared': 'init' } },
    );

    const headers = new Headers(baseFetch.mock.calls[0][1]?.headers);
    expect(headers.get('authorization')).toBe('Bearer token');
    expect(headers.get('x-extra')).toBe('value');
    expect(headers.get('x-shared')).toBe('init');
    expect(headers.get(SESSION_ID_HEADER)).toBe('session-1');
  });

  it('wraps a supplied runtime fetch with session ID injection', async () => {
    const runtimeFetch = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(),
    );
    const sessionAwareFetch = buildSessionAwareFetch(runtimeFetch, config());

    await sessionAwareFetch(
      'https://routify-pub.alibaba-inc.com/protocol/openai/v1',
    );

    const headers = new Headers(runtimeFetch.mock.calls[0][1]?.headers);
    expect(headers.get(SESSION_ID_HEADER)).toBe('session-1');
  });

  // 【補足】retryContext（AsyncLocalStorage）の run() 内で singleAttempt: true のときだけ
  // redirect: 'error' に上書きされ、コンテキスト外の 2 回目の呼び出しでは元の 'follow' が保たれることを検証する。
  // 単発試行（リトライしない呼び出し）でリダイレクト先へ POST を再送してしまうのを防ぐ意図【推測】。
  // Routify 以外のホストでも適用されることを it.each で確認している。
  it.each([
    'https://api.openai.com/v1/chat/completions',
    'https://routify-pub.alibaba-inc.com/protocol/openai/v1/chat/completions',
  ])('rejects redirects only on single-attempt requests to %s', async (url) => {
    const fetchStub = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(),
    );
    const fetch = buildSessionAwareFetch(fetchStub, config());
    const init: RequestInit = { method: 'POST', redirect: 'follow' };

    await retryContext.run(
      {
        attempt: 1,
        retryTotalDelayMs: 0,
        requestSetupMs: 0,
        singleAttempt: true,
      },
      () => fetch(url, init),
    );
    await fetch(url, init);

    expect(fetchStub).toHaveBeenNthCalledWith(
      1,
      url,
      expect.objectContaining({ method: 'POST', redirect: 'error' }),
    );
    expect(fetchStub).toHaveBeenNthCalledWith(
      2,
      url,
      expect.objectContaining({ method: 'POST', redirect: 'follow' }),
    );
  });

  // 【補足】runtimeFetch が undefined なら globalThis.fetch をベースにラップすることを、
  // vi.stubGlobal でグローバル fetch をスタブに差し替えて確認する。
  it('falls back to globalThis.fetch when no runtime fetch exists', async () => {
    const fetchStub = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(),
    );
    vi.stubGlobal('fetch', fetchStub);
    const sessionAwareFetch = buildSessionAwareFetch(undefined, config());

    await sessionAwareFetch(
      'https://routify-pub.alibaba-inc.com/protocol/openai/v1',
    );

    const headers = new Headers(fetchStub.mock.calls[0][1]?.headers);
    expect(headers.get(SESSION_ID_HEADER)).toBe('session-1');
  });
});
