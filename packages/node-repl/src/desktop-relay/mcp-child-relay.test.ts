/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { MAX_RELAYED_TIMEOUT_MS } from './constants.js';
import {
  McpChildRelay,
  type ChildChannel,
  type JsonRpcMessage,
} from './mcp-child-relay.js';

// 【補足】このファイルの役割: mcp-child-relay.ts の McpChildRelay（デーモンから届いた MCP の JSON-RPC メッセージを、
// ローカルの node_repl 子プロセスへ中継し、応答を返すクラス）の単体テスト。
// 複数のクライアントが同じリクエスト ID を使っても混線しないよう、中継時に子プロセス向けの独自 ID（relay id）へ振り替える点、
// キャンセル・タイムアウト・応答サイズ上限・子プロセス終了時の扱いを検証する。
//
// 【補足】FakeChild: 子プロセスとの通信路（ChildChannel）の偽実装。sent=子へ送ったメッセージ、
// reply()=子からの応答を模擬、exit()=子プロセス終了を模擬、last()=最後に送ったメッセージ。
class FakeChild implements ChildChannel {
  readonly sent: JsonRpcMessage[] = [];
  closed = false;
  private messageListener: ((message: unknown) => void) | undefined;
  private readonly exitListeners: Array<(reason: string) => void> = [];

  send(message: JsonRpcMessage): void {
    this.sent.push(message);
  }
  onMessage(listener: (message: unknown) => void): void {
    this.messageListener = listener;
  }
  onExit(listener: (reason: string) => void): void {
    this.exitListeners.push(listener);
  }
  close(): void {
    this.closed = true;
  }
  reply(message: unknown): void {
    this.messageListener?.(message);
  }
  exit(reason: string): void {
    for (const listener of this.exitListeners) listener(reason);
  }
  last(): JsonRpcMessage {
    const message = this.sent.at(-1);
    if (message === undefined) throw new Error('nothing sent');
    return message;
  }
}

describe('McpChildRelay', () => {
  // 【補足】最初の initialize だけ子へ転送し、その結果を覚えておいて、2 回目以降（別クライアントの再接続など）は子に送らず同じ結果を元の id で返すこと（子は 1 回しか初期化できないため）。
  it('forwards the first initialize and answers later ones from its result', async () => {
    const child = new FakeChild();
    const relay = new McpChildRelay(child);

    const first = relay.handle({ jsonrpc: '2.0', id: 0, method: 'initialize' });
    const forwarded = child.last();
    child.reply({
      jsonrpc: '2.0',
      id: forwarded.id,
      result: { serverInfo: { name: 'node-repl' } },
    });
    await expect(first).resolves.toEqual({
      jsonrpc: '2.0',
      id: 0,
      result: { serverInfo: { name: 'node-repl' } },
    });

    await expect(
      relay.handle({ jsonrpc: '2.0', id: 7, method: 'initialize' }),
    ).resolves.toEqual({
      jsonrpc: '2.0',
      id: 7,
      result: { serverInfo: { name: 'node-repl' } },
    });
    expect(child.sent.filter((m) => m.method === 'initialize')).toHaveLength(1);
  });

  // 【補足】2 つの要求が同じ id=1 でも、子へは別々の relay id で送り、応答が逆順に返っても正しい呼び出し元へ元の id 付きで返ること。
  it('keeps colliding request ids from different clients apart', async () => {
    const child = new FakeChild();
    const relay = new McpChildRelay(child);

    const a = relay.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const b = relay.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call' });
    const [toA, toB] = child.sent;
    expect(toA?.id).not.toBe(toB?.id);

    child.reply({ jsonrpc: '2.0', id: toB?.id, result: 'from call' });
    child.reply({ jsonrpc: '2.0', id: toA?.id, result: 'from list' });
    await expect(a).resolves.toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: 'from list',
    });
    await expect(b).resolves.toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: 'from call',
    });
  });

  // 【補足】通知 notifications/initialized（id なし＝応答不要）は 1 回だけ子へ転送し、2 回目は捨てること。
  it('forwards notifications/initialized once', async () => {
    const child = new FakeChild();
    const relay = new McpChildRelay(child);
    const note = { jsonrpc: '2.0', method: 'notifications/initialized' };
    await expect(relay.handle(note)).resolves.toBeUndefined();
    await relay.handle(note);
    expect(child.sent).toEqual([note]);
  });

  // 【補足】キャンセル通知の requestId（クライアント側の元 id 'abc'）を、子へ送ったときの relay id に書き換えて転送すること。
  it('forwards a cancellation that names one pending request', async () => {
    const child = new FakeChild();
    const relay = new McpChildRelay(child);
    void relay.handle({ jsonrpc: '2.0', id: 'abc', method: 'tools/call' });
    const relayId = child.last().id;
    await relay.handle({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 'abc', reason: 'user' },
    });
    expect(child.last()).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: relayId, reason: 'user' },
    });
  });

  // 【補足】対応する保留中の要求が無いキャンセル（まだ要求が無い時点の 0、型が違う '0'）は子へ転送しないこと。
  it('drops a cancellation that matches no request', async () => {
    const child = new FakeChild();
    const relay = new McpChildRelay(child);
    const cancel = (requestId: unknown) =>
      relay.handle({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId },
      });
    await cancel(0);
    void relay.handle({ jsonrpc: '2.0', id: 0, method: 'tools/call' });
    void relay.handle({ jsonrpc: '2.0', id: 0, method: 'tools/call' });
    await cancel('0');
    expect(child.sent.map((message) => message.method)).toEqual([
      'tools/call',
      'tools/call',
    ]);
  });

  // 【補足】同じ元 id の保留中要求が複数あれば、そのすべてに対してキャンセルを転送し、各 handle() は応答なし（undefined）で決着すること。
  it('cancels every pending request that shares the cancelled id', async () => {
    const child = new FakeChild();
    const relay = new McpChildRelay(child);
    const first = relay.handle({ jsonrpc: '2.0', id: 0, method: 'tools/call' });
    const second = relay.handle({
      jsonrpc: '2.0',
      id: 0,
      method: 'tools/call',
    });
    const [firstRelayId, secondRelayId] = child.sent.map((m) => m.id);
    await relay.handle({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 0 },
    });
    // Two clients really can hold the same original id; cancelling both beats
    // leaving a desktop-driving cell the user already stopped unstoppable.
    // 日本語
    // 2 つのクライアントが同じ元の id を持つことは実際にありうる。両方をキャンセルする方が、
    // ユーザーが既に止めた「デスクトップを操作するセル」を止められないまま残すよりもよい。
    expect(child.sent.slice(2)).toEqual([
      {
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: firstRelayId },
      },
      {
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: secondRelayId },
      },
    ]);
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();
  });

  // 【補足】リレーを close すると子プロセスも閉じること。
  it('closes the child when the relay closes', () => {
    const child = new FakeChild();
    new McpChildRelay(child).close();
    expect(child.closed).toBe(true);
  });

  // 【補足】js ツールの timeout_ms が大きすぎる場合、MAX_RELAYED_TIMEOUT_MS に切り詰めて子へ送ること。
  // デーモンとの逆方向チャネルには 1 フレームあたりのタイムアウトがあり、その中に「実行 + キャンセル猶予」を収めないと
  // デーモン側が先にタイムアウトして接続を切ってしまうため。
  it('bounds execution and cancellation within the channel timeout', async () => {
    const child = new FakeChild();
    const relay = new McpChildRelay(child);
    const pending = relay.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'js',
        arguments: { code: 'longRunning()', timeout_ms: 60_000 },
      },
    });
    // Execution plus cancellation grace must fit within one reverse-channel frame.
    // 実行時間とキャンセルの猶予時間の合計が、逆方向チャネルの 1 フレームのタイムアウト内に収まらなければならない。
    expect(child.last()).toMatchObject({
      method: 'tools/call',
      params: {
        name: 'js',
        arguments: {
          code: 'longRunning()',
          timeout_ms: MAX_RELAYED_TIMEOUT_MS,
        },
      },
    });
    child.reply({ jsonrpc: '2.0', id: child.last().id, result: {} });
    await expect(pending).resolves.toMatchObject({ id: 1, result: {} });
  });

  // 【補足】上限より短いタイムアウトはそのまま子へ渡すこと。
  it('leaves shorter execution timeouts untouched', async () => {
    const child = new FakeChild();
    const relay = new McpChildRelay(child);
    const pending = relay.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'js',
        arguments: { code: 'fast()', timeout_ms: 5_000 },
      },
    });
    expect(child.last()).toMatchObject({
      params: { arguments: { code: 'fast()', timeout_ms: 5_000 } },
    });
    child.reply({ jsonrpc: '2.0', id: child.last().id, result: {} });
    await expect(pending).resolves.toMatchObject({ id: 1, result: {} });
  });

  // 【補足】子プロセスへの send が例外を投げても（子が既に死んでいる等）、handle() の Promise は reject しないこと。
  // send を差し替え、failSends フラグで途中から失敗させる。
  it('never rejects handle() when the child send throws', async () => {
    const child = new FakeChild();
    const relay = new McpChildRelay(child);
    const failing = child as FakeChild & { failSends: boolean };
    failing.failSends = false;
    child.send = (message: JsonRpcMessage) => {
      if (failing.failSends) throw new Error('child is gone');
      FakeChild.prototype.send.call(child, message);
    };
    void relay.handle({ jsonrpc: '2.0', id: 4, method: 'tools/call' });
    failing.failSends = true;

    // Notifications resolve without a reply and without throwing.
    // 通知は応答なし・例外なしで解決する。
    await expect(
      relay.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    ).resolves.toBeUndefined();
    await expect(
      relay.handle({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 4 },
      }),
    ).resolves.toBeUndefined();

    // A request whose send throws settles as a clean error reply instead.
    // send が例外を投げた要求は、代わりに整ったエラー応答で決着する。
    await expect(
      relay.handle({ jsonrpc: '2.0', id: 5, method: 'tools/call' }),
    ).resolves.toMatchObject({
      id: 5,
      error: {
        code: -32000,
        message: expect.stringContaining('child is gone'),
      },
    });
  });

  // 【補足】キャンセルされた要求は子の応答を待たずに保留表から外す（handle() は undefined で解決）こと。
  // その後に子から遅れて応答が来ても無視され、同じ元 id 7 を再利用した次の要求も問題なく処理できることを 2 回繰り返して確認する。
  it('retires cancelled requests without a child reply so ids can be reused', async () => {
    const child = new FakeChild();
    const relay = new McpChildRelay(child);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const pending = relay.handle({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
      });
      const relayId = child.last().id;
      await relay.handle({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 7 },
      });
      expect(child.last()).toMatchObject({
        method: 'notifications/cancelled',
        params: { requestId: relayId },
      });
      await expect(pending).resolves.toBeUndefined();
      child.reply({ jsonrpc: '2.0', id: relayId, result: 'late reply' });
    }
  });

  // 【補足】子の応答がフレームサイズ上限（ここでは 64 バイトに設定）を超えたら、元の id のエラー応答（-32000、より小さいスクリーンショットを使うよう促す文言）に置き換えること。
  it('replaces a reply above the frame budget with an error', async () => {
    const child = new FakeChild();
    const relay = new McpChildRelay(child, 64);
    const pending = relay.handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
    });
    child.reply({
      jsonrpc: '2.0',
      id: child.last().id,
      result: 'x'.repeat(200),
    });
    const reply = await pending;
    expect(reply?.id).toBe(3);
    expect(reply?.error).toMatchObject({ code: -32000 });
    expect(JSON.stringify(reply)).toContain('smaller screenshot');
  });

  // 【補足】子プロセスが終了したら、保留中の要求も以降の新しい要求も、終了理由付きのエラー応答で即座に決着すること（永久に待たせない）。
  it('fails pending and later requests once the child exits', async () => {
    const child = new FakeChild();
    const relay = new McpChildRelay(child);
    const pending = relay.handle({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
    });
    child.exit('exit code 1');
    await expect(pending).resolves.toMatchObject({
      id: 5,
      error: { message: 'node_repl exited (exit code 1)' },
    });
    await expect(
      relay.handle({ jsonrpc: '2.0', id: 6, method: 'tools/list' }),
    ).resolves.toMatchObject({ id: 6, error: { code: -32000 } });
  });

  // 【補足】子プロセス側から始めたリクエスト（roots/list 等）はデスクトップリレー経由では提供しないので -32601（Method not found）で拒否し、子からの通知は無視すること。
  it('refuses requests the child starts and ignores its notifications', async () => {
    const child = new FakeChild();
    new McpChildRelay(child);
    child.reply({ jsonrpc: '2.0', id: 9, method: 'roots/list' });
    child.reply({ jsonrpc: '2.0', method: 'notifications/message' });
    expect(child.sent).toEqual([
      {
        jsonrpc: '2.0',
        id: 9,
        error: {
          code: -32601,
          message: 'roots/list is not available over the desktop relay',
        },
      },
    ]);
  });
});
