/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonHttpError } from '../../src/daemon/DaemonHttpError.js';
import type { DaemonTransport } from '../../src/daemon/DaemonTransport.js';

// 【補足】このファイルの役割: DaemonClient の Generated UI（生成 UI カード）の
// 表示状態（view state）を読み書きする API、getGeneratedUiState() / setGeneratedUiState()
// （packages/sdk-typescript/src/daemon/DaemonClient.ts）の単体テスト。
// Generated UI とは、エージェントが会話中に生成するインタラクティブな UI カードで、
// その入力値などの状態をデーモン側にリビジョン番号付きで保存する（楽観的排他制御: optimistic concurrency）。
// ここではトランスポート（DaemonTransport）をモックに差し替え、
// 送られた URL・ヘッダー・メソッド・ボディと、HTTP ステータスごとの戻り値/例外を確認する。

// 【補足】テスト用のカード ID（gc_ + 22 文字の形式を模したダミー値）。
const CARD = 'gc_aaaaaaaaaaaaaaaaaaaaaa';

// 【補足】指定したステータスと JSON ボディを常に返すモックトランスポートを持つ DaemonClient を作るヘルパー。
// 戻り値の calls には restFetch に渡された URL と RequestInit（fetch のオプション）が記録され、
// テスト側で「どんなリクエストが送られたか」を検査できる。
// restFetch は「セッション所有者へルーティングされる REST 呼び出し」に使われる経路で、
// fetch / subscribeEvents など他のメンバーはこのテストでは使わないので空のモックにしている。

function client(status: number, body: unknown) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const restFetch = vi.fn(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    },
  );
  const transport: DaemonTransport = {
    type: 'acp-http',
    supportsReplay: false,
    connected: true,
    restFetch,
    fetch: vi.fn(),
    subscribeEvents: vi.fn(),
    dispose: vi.fn(),
  };
  return {
    calls,
    client: new DaemonClient({ baseUrl: 'http://daemon', transport }),
  };
}

describe('Generated UI view state', () => {
  // 【補足】状態の読み取り: セッション ID がパスとして URL エンコードされること（'/' → %2F）、
  // および呼び出し元クライアント ID が x-qwen-client-id ヘッダーで送られることを検証する。
  // エンコードされないとパスが壊れて別ルートに解釈されてしまう。
  it('reads state through owner-routed REST with the bound client', async () => {
    const state = { cardId: CARD, revision: 0, value: null };
    const { client: daemon, calls } = client(200, state);
    await expect(
      daemon.getGeneratedUiState('session/1', CARD, 'client-1'),
    ).resolves.toEqual(state);
    expect(calls[0]?.url).toBe(
      `http://daemon/session/session%2F1/generated-ui/state/${CARD}`,
    );
    expect(new Headers(calls[0]?.init?.headers).get('x-qwen-client-id')).toBe(
      'client-1',
    );
  });

  // 【補足】it.each: 表の各行を引数にして同じテストを繰り返す（JUnit の @ParameterizedTest 相当）。
  // 書き込みは 200（保存成功）だけでなく、409（stale: 他者が先に更新しリビジョンが古い）や
  // 413（too_large: サイズ超過）でも outcome 付きのボディなら例外にせず結果として resolve する仕様。
  // 呼び出し側（UI）はこの outcome を見て「再読込」「サイズ超過表示」などを分岐できる。
  // あわせて PUT メソッドと、ボディ {baseRevision, value} がそのまま JSON 化されることも確認する。
  it.each([
    [200, { outcome: 'saved', cardId: CARD, revision: 2 }],
    [409, { outcome: 'stale', cardId: CARD, revision: 3, value: 'theirs' }],
    [413, { outcome: 'too_large', cardId: CARD, limitBytes: 16384 }],
  ])('resolves a %i write with its outcome', async (status, body) => {
    const { client: daemon, calls } = client(status, body);
    await expect(
      daemon.setGeneratedUiState(
        'session-1',
        CARD,
        { baseRevision: 1, value: 'mine' },
        'client-1',
      ),
    ).resolves.toEqual(body);
    expect(calls[0]?.init?.method).toBe('PUT');
    expect(calls[0]?.init?.body).toBe(
      JSON.stringify({ baseRevision: 1, value: 'mine' }),
    );
  });

  // 【補足】outcome を含まないエラーボディは例外（DaemonHttpError）になることを検証する。
  // 409 は「カード数の上限」にも使われるため、ステータスだけでは stale と区別できず、
  // ボディに outcome があるかどうかで判断している（DaemonClient.setGeneratedUiState の実装参照）。
  // 例外には status と元の body が保持され、呼び出し側が code で原因を判別できる。
  it.each([
    [409, { error: 'card limit', code: 'state_card_limit' }],
    [503, { error: 'unavailable', code: 'state_unavailable' }],
  ])('throws for a %i write without an outcome', async (status, body) => {
    const { client: daemon } = client(status, body);
    const write = daemon.setGeneratedUiState(
      'session-1',
      CARD,
      { baseRevision: 0, value: 1 },
      'client-1',
    );
    await expect(write).rejects.toBeInstanceOf(DaemonHttpError);
    await expect(write).rejects.toMatchObject({ status, body });
  });
});
