/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  AcpRelay,
  buildAcpUrl,
  type AcpRelayOptions,
  type RelaySocketHandlers,
} from './acp-relay.js';
import { DESKTOP_RELAY_SERVER_NAME } from './constants.js';

// 【補足】このファイルの役割: acp-relay.ts の AcpRelay（デスクトップ上の node_repl を、`qwen serve` デーモンへ
// 逆方向の MCP サーバーとして公開する WebSocket クライアント）と buildAcpUrl() の単体テスト。
// 本物の WebSocket は使わず、openSocket オプションに偽のソケットを注入して、送信フレーム・接続 URL・ヘッダーを記録する。
// 検証するのは接続手順（initialize → mcp_register → mcp_registered）、MCP メッセージの中継、
// キャンセル時の応答、登録の再試行上限、切断時に再接続しないこと、stop 時の登録解除。
//
// 【補足】Harness: テスト用の操作ハンドル。sent=リレーが送ったフレーム（JSON を解析済み）、handlers()=リレーが登録した
// ソケットイベントハンドラ（open / message / close をテストから発火させる）、deliver()=デーモンからのフレーム受信を模擬して
// 非同期処理が進むまで待つ。
interface Harness {
  relay: AcpRelay;
  sent: Array<Record<string, unknown>>;
  handlers: () => RelaySocketHandlers;
  url: () => string;
  headers: () => Record<string, string>;
  closed: () => boolean;
  deliver: (frame: unknown) => Promise<void>;
}

// 【補足】setTimeout(0) で 1 ティック待ち、受信処理内の await（rpc.handle など）を進ませるヘルパー。
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// 【補足】既定値で AcpRelay を組み立て、overrides で一部のオプションだけ差し替えられるようにする（Partial<T> は全プロパティを省略可能にした型）。
function harness(overrides: Partial<AcpRelayOptions> = {}): Harness {
  const sent: Array<Record<string, unknown>> = [];
  let handlers: RelaySocketHandlers | undefined;
  let url = '';
  let headers: Record<string, string> = {};
  let closed = false;
  const relay = new AcpRelay({
    daemonUrl: 'https://devbox.example:4170/',
    sessionId: 'session-1',
    token: 'secret',
    clientVersion: '0.0.0-test',
    rpc: { handle: async () => undefined },
    openSocket: (nextUrl, nextHeaders, nextHandlers) => {
      url = nextUrl;
      headers = nextHeaders;
      handlers = nextHandlers;
      return {
        send: (data) => sent.push(JSON.parse(data) as Record<string, unknown>),
        close: () => {
          closed = true;
        },
      };
    },
    registerTimeoutMs: 60_000,
    ...overrides,
  });
  const requireHandlers = () => {
    if (!handlers) throw new Error('socket not opened');
    return handlers;
  };
  return {
    relay,
    sent,
    handlers: requireHandlers,
    url: () => url,
    headers: () => headers,
    closed: () => closed,
    deliver: async (frame) => {
      requireHandlers().message(JSON.stringify(frame));
      await flush();
    },
  };
}

// 【補足】接続完了までの定型手順を進めるヘルパー: ソケット open → initialize の成功応答 → mcp_registered 受信。
async function connect(h: Harness): Promise<void> {
  h.handlers().open();
  await h.deliver({
    jsonrpc: '2.0',
    id: 'desktop-relay-acp-initialize',
    result: {},
  });
  await h.deliver({
    type: 'mcp_registered',
    server: DESKTOP_RELAY_SERVER_NAME,
    toolCount: 5,
  });
}

describe('buildAcpUrl', () => {
  // 【補足】http(s) → ws(s) への変換、ベースパスの保持、cwd 指定時はディレクトリを URL エンコードして /workspaces/<cwd>/acp ルートを選ぶこと。
  it('keeps the base path and picks the route for the workspace', () => {
    expect(buildAcpUrl('https://host:4170/base')).toBe(
      'wss://host:4170/base/acp',
    );
    expect(buildAcpUrl('http://127.0.0.1:4170')).toBe(
      'ws://127.0.0.1:4170/acp',
    );
    expect(
      buildAcpUrl('http://127.0.0.1:4170', { kind: 'cwd', value: '/w/a b' }),
    ).toBe('ws://127.0.0.1:4170/workspaces/%2Fw%2Fa%20b/acp');
  });
});

describe('AcpRelay', () => {
  // 【補足】正常な接続手順の確認:
  // 1. run() で wss://.../acp に Bearer トークン付きで接続
  // 2. open 後に ACP の initialize リクエストを送る
  // 3. initialize 成功後、mcp_register（サーバー名 desktop-node-repl とセッション ID）を送る
  // 4. mcp_registered を受けたら接続完了
  // onPhase には connecting → registering → connected の順で状態が通知される。
  // void h.relay.run() は Promise を待たずに走らせる（終了するのはリレーが止まったとき）。
  it('initializes, registers for the session, and reports connected', async () => {
    const phases: string[] = [];
    const h = harness({ onPhase: (phase) => phases.push(phase) });
    void h.relay.run();
    expect(h.url()).toBe('wss://devbox.example:4170/acp');
    expect(h.headers()).toEqual({ authorization: 'Bearer secret' });

    h.handlers().open();
    expect(h.sent[0]).toMatchObject({
      id: 'desktop-relay-acp-initialize',
      method: 'initialize',
    });
    await h.deliver({
      jsonrpc: '2.0',
      id: 'desktop-relay-acp-initialize',
      result: {},
    });
    expect(h.sent[1]).toEqual({
      type: 'mcp_register',
      server: 'desktop-node-repl',
      sessionId: 'session-1',
    });
    await h.deliver({
      type: 'mcp_registered',
      server: DESKTOP_RELAY_SERVER_NAME,
    });
    expect(phases).toEqual(['connecting', 'registering', 'connected']);
  });

  // 【補足】デーモンからの mcp_message の payload（JSON-RPC リクエスト）を rpc.handle に渡し、その応答を同じ外側 id（corr-1）の mcp_message として返すこと。
  it('answers mcp_message frames through the rpc handler', async () => {
    const handle = vi.fn(async (message: unknown) => ({
      jsonrpc: '2.0',
      id: (message as { id: number }).id,
      result: { ok: true },
    }));
    const h = harness({ rpc: { handle } });
    void h.relay.run();
    await connect(h);
    await h.deliver({
      type: 'mcp_message',
      id: 'corr-1',
      server: DESKTOP_RELAY_SERVER_NAME,
      payload: { jsonrpc: '2.0', id: 4, method: 'tools/list' },
    });
    expect(handle).toHaveBeenCalledWith({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/list',
    });
    expect(h.sent.at(-1)).toEqual({
      type: 'mcp_message',
      id: 'corr-1',
      server: DESKTOP_RELAY_SERVER_NAME,
      payload: { jsonrpc: '2.0', id: 4, result: { ok: true } },
    });
  });

  // 【補足】既定の rpc.handle は undefined を返す（＝子プロセスの応答が無い、キャンセルされた呼び出しを模擬）。
  // id 付きのリクエストなら、デーモン側のタイムアウトで MCP サーバーごと切断されないよう -32800（Request cancelled）で外側フレームを決着させる。
  // 一方、id の無い通知（notifications/cancelled）には何も返さない（送信数が増えない）ことを確認する。
  it('settles the outer frame for a cancelled request but not a notification', async () => {
    const h = harness();
    void h.relay.run();
    await connect(h);
    await h.deliver({
      type: 'mcp_message',
      id: 'cancelled-call',
      server: DESKTOP_RELAY_SERVER_NAME,
      payload: { jsonrpc: '2.0', id: 4, method: 'tools/call' },
    });
    expect(h.sent.at(-1)).toMatchObject({
      type: 'mcp_message',
      id: 'cancelled-call',
      payload: { id: 4, error: { code: -32800 } },
    });
    const replies = h.sent.length;
    await h.deliver({
      type: 'mcp_message',
      id: 'cancellation-notification',
      server: DESKTOP_RELAY_SERVER_NAME,
      payload: {
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 4 },
      },
    });
    expect(h.sent).toHaveLength(replies);
    h.relay.stop();
  });

  // 【補足】登録失敗（mcp_error register_failed）を受けると mcp_register を再送し、maxRegisterAttempts 回失敗したら試行回数付きのメッセージで失敗終了し、ソケットを閉じること。
  it('retries a failed registration, then gives up', async () => {
    const h = harness({ maxRegisterAttempts: 2 });
    const ended = h.relay.run();
    h.handlers().open();
    await h.deliver({
      jsonrpc: '2.0',
      id: 'desktop-relay-acp-initialize',
      result: {},
    });

    await h.deliver({
      type: 'mcp_error',
      code: 'register_failed',
      message: 'No live ACP channel',
    });
    expect(h.sent.filter((f) => f['type'] === 'mcp_register')).toHaveLength(2);

    await h.deliver({
      type: 'mcp_error',
      code: 'register_failed',
      message: 'No live ACP channel',
    });
    await expect(ended).resolves.toEqual({
      reason: 'failed',
      code: 'register_failed',
      message: 'No live ACP channel after 2 attempt(s)',
    });
    expect(h.closed()).toBe(true);
  });

  // 【補足】偽タイマー（vi.useFakeTimers）で時間を手動で進めて検証する:
  // 1. initialize 後に登録応答が来ないまま 100ms 経過 → タイムアウトで 2 回目の mcp_register を送る
  // 2. already_registered（前の登録がまだ処理中）を受けたら即失敗せず、もう一度タイムアウトまで待つ
  // 3. 99ms ではまだ終わらず、100ms ちょうどで試行回数上限により失敗終了する
  // 「処理中」の応答が続いても再試行が無限に延びない（上限内に収まる）ことを確認している。
  it('bounds retries while an earlier registration is still in flight', async () => {
    vi.useFakeTimers();
    const h = harness({ maxRegisterAttempts: 2, registerTimeoutMs: 100 });
    const ended = vi.fn();
    void h.relay.run().then(ended);
    try {
      h.handlers().open();
      h.handlers().message(
        JSON.stringify({
          id: 'desktop-relay-acp-initialize',
          result: {},
        }),
      );
      await vi.advanceTimersByTimeAsync(100);
      h.handlers().message(
        JSON.stringify({
          type: 'mcp_error',
          code: 'already_registered',
          message: 'still adding',
        }),
      );
      await vi.advanceTimersByTimeAsync(99);
      expect(ended).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(ended).toHaveBeenCalledWith({
        reason: 'failed',
        code: 'register_failed',
        message: 'still adding after 2 attempt(s)',
      });
      expect(h.sent.filter((f) => f['type'] === 'mcp_register')).toHaveLength(
        2,
      );
      expect(h.closed()).toBe(true);
    } finally {
      h.relay.stop();
      vi.useRealTimers();
    }
  });

  // 【補足】ACP initialize がエラー応答なら acp_initialize_failed で終了すること。
  it('fails when the daemon rejects ACP initialize', async () => {
    const h = harness();
    const ended = h.relay.run();
    h.handlers().open();
    await h.deliver({
      jsonrpc: '2.0',
      id: 'desktop-relay-acp-initialize',
      error: { code: -32000, message: 'nope' },
    });
    await expect(ended).resolves.toEqual({
      reason: 'failed',
      code: 'acp_initialize_failed',
      message: 'nope',
    });
  });

  // 【補足】接続後にソケットが閉じたら再接続せずに終了すること（再接続しない設計: このコンピューターの操作権が、
  // 手元での再承認なしに復活しないようにするため）。1000（正常）/1001（離脱）は closed、1006（異常切断）は failed として報告する。
  it.each([1000, 1001, 1006])(
    'ends on close %s without reconnecting',
    async (code) => {
      const h = harness();
      const ended = h.relay.run();
      await connect(h);
      h.handlers().close(code, '');
      await expect(ended).resolves.toEqual(
        code === 1006
          ? {
              reason: 'failed',
              code: 'connection_failed',
              message: 'code 1006',
            }
          : { reason: 'closed', detail: `code ${code}` },
      );
    },
  );

  // 【補足】stop() でデーモンに mcp_unregister を送ってからソケットを閉じ、run() の Promise が stopped で解決すること。
  it('unregisters and closes on stop', async () => {
    const h = harness();
    const ended = h.relay.run();
    await connect(h);
    h.relay.stop();
    expect(h.sent.at(-1)).toEqual({
      type: 'mcp_unregister',
      server: DESKTOP_RELAY_SERVER_NAME,
    });
    await expect(ended).resolves.toEqual({ reason: 'stopped' });
    expect(h.closed()).toBe(true);
  });
});
