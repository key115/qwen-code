/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Agent View のスーパーバイザー（複数のバックグラウンド
// エージェントセッションを管理する常駐プロセス）が公開するローカル IPC サーバー
// （supervisor-server.ts の createAgentViewSupervisorServer()）を、実際の Unix ドメイン
// ソケット（Windows では名前付きパイプ）越しにクライアント（supervisor-client.ts）から
// 叩いて検証する結合寄りの単体テスト。
// プロトコルは「1 行 = 1 JSON（改行区切り JSON、NDJSON）」で、検証観点は次のとおり:
//   1. 通常の要求/応答（status/list/peek/send など）がハンドラーへ届くこと
//   2. 認証トークン・サイドバンド（ワーカー → スーパーバイザーの内部通信）の認可
//   3. シャットダウン時の処理中操作の待ち合わせ（drain）
//   4. subscribe/attachStream といった長寿命ストリームの扱い（バイト列の保全など）
//   5. ソケットファイルの権限・サイズ上限・タイムアウトなどの防御的動作
// 本番では packages/cli/src/agent-view/supervisor-runner.ts がこのサーバーを起動する。
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachAgentViewSupervisorTerminal,
  callAgentViewSupervisor,
  requestAgentViewSupervisor,
  subscribeAgentViewSupervisor,
} from './supervisor-client.js';
import { createAgentViewSupervisorHandler } from './supervisor-process.js';
import { createAgentViewSupervisorServer } from './supervisor-server.js';

// 【補足】各テストで作った一時ディレクトリ（ソケット置き場）を記録し、afterEach でまとめて削除する。
// splice(0) は配列を空にしつつ中身を取り出す書き方で、次のテストに古いパスが残らない。
const cleanupPaths: string[] = [];

afterEach(async () => {
  await Promise.all(
    cleanupPaths
      .splice(0)
      .map((entry) => fs.rm(entry, { recursive: true, force: true })),
  );
});

describe('Agent View supervisor server', () => {
  // 【補足】最小構成のハンドラー（status/list/shutdown）で、要求が JSON IPC 経由で正しく
  // ハンドラーに届き、結果が返ることを検証する。requestAgentViewSupervisor() は応答
  // エンベロープ（{ ok, result }）全体を、callAgentViewSupervisor() は result だけを返す点に注目。
  // params を省略した場合はハンドラーに undefined が渡ることも確認している。
  it('serves status/list/shutdown requests through the JSON IPC client', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const handler = {
      status: vi.fn(() => ({ state: 'ok' })),
      list: vi.fn(() => [{ sessionId: 'session-1' }]),
      shutdown: vi.fn(() => ({ shuttingDown: true })),
    };
    const server = createAgentViewSupervisorServer(handler, { socketPath });

    await server.listen();
    try {
      await expect(
        requestAgentViewSupervisor(socketPath, {
          id: 'status-request',
          op: 'status',
          params: { verbose: true },
        }),
      ).resolves.toMatchObject({
        ok: true,
        result: { state: 'ok' },
      });
      expect(handler.status).toHaveBeenCalledWith({ verbose: true });

      await expect(
        callAgentViewSupervisor(socketPath, 'list'),
      ).resolves.toEqual([{ sessionId: 'session-1' }]);
      expect(handler.list).toHaveBeenCalledWith(undefined);

      await expect(
        callAgentViewSupervisor(socketPath, 'shutdown'),
      ).resolves.toEqual({ shuttingDown: true });
      expect(handler.shutdown).toHaveBeenCalledWith(undefined);
    } finally {
      await server.close();
    }
  });

  // 【補足】シャットダウン時の drain（処理中操作の完了待ち）を検証する。手順:
  //   1. dispatch を「解放されるまで終わらない」状態で走らせる
  //   2. shutdown を 2 回送る（2 回目は同じ Promise を共有し、handler.shutdown は 1 回だけ呼ばれるべき）
  //   3. drain 中の新しい変更系操作（send）は 'is shutting down' で拒否される
  //   4. workerControl は drain 中でも許可される（supervisor-server.ts の isDrainSafeOperation()）
  //   5. dispatch を解放すると、dispatch → shutdown の順に完了する
  // これが無いと、エージェント起動途中でスーパーバイザーが落ちて中途半端な状態が残る。
  it('drains active operations before shutdown and rejects new mutations', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    // 【補足】外部から resolve を呼べる Promise（いわゆる deferred）を作り、dispatch をブロックする。
    let releaseDispatch = () => {};
    const dispatchBlocked = new Promise<void>((resolve) => {
      releaseDispatch = resolve;
    });
    const handler = {
      status: vi.fn(() => ({ state: 'ok' })),
      list: vi.fn(() => []),
      dispatch: vi.fn(async () => {
        await dispatchBlocked;
        return { sessionId: 'session-1' };
      }),
      send: vi.fn(() => ({ sent: true })),
      workerControl: vi.fn(() => ({ events: [] })),
      shutdown: vi.fn(() => ({ shuttingDown: true })),
    };
    const server = createAgentViewSupervisorServer(handler, {
      socketPath,
      authorizeSideband: () => true,
    });

    await server.listen();
    try {
      const dispatch = callAgentViewSupervisor(socketPath, 'dispatch', {
        prompt: 'task',
        cwd: dir,
      });
      await waitFor(() => handler.dispatch.mock.calls.length === 1);
      const shutdown = callAgentViewSupervisor(socketPath, 'shutdown');
      // 【補足】マイクロタスクを 1 回進めて、1 回目の shutdown 送信を先に処理させる。
      await Promise.resolve();
      const repeatedShutdown = callAgentViewSupervisor(socketPath, 'shutdown');

      await expect(
        callAgentViewSupervisor(socketPath, 'send', {
          sessionId: 'session-1',
          text: 'next',
        }),
      ).rejects.toThrow('is shutting down');
      await expect(
        callAgentViewSupervisor(socketPath, 'workerControl', {
          sessionId: 'session-1',
          token: 'token-1',
        }),
      ).resolves.toEqual({ events: [] });
      expect(handler.shutdown).not.toHaveBeenCalled();

      releaseDispatch();
      await expect(dispatch).resolves.toEqual({ sessionId: 'session-1' });
      await expect(shutdown).resolves.toEqual({ shuttingDown: true });
      await expect(repeatedShutdown).resolves.toEqual({ shuttingDown: true });
      expect(handler.shutdown).toHaveBeenCalledOnce();
    } finally {
      await server.close();
    }
  });

  // 【補足】authToken を設定したサーバーは、トークン無し・不一致の要求を 'unauthorized' で拒否し、
  // 一致する場合のみ処理することを検証する（同一マシンの他プロセスからの操作を防ぐため）。
  it('requires the supervisor auth token when configured', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const handler = {
      status: vi.fn(() => ({ state: 'ok' })),
      list: vi.fn(() => []),
      shutdown: vi.fn(() => ({})),
    };
    const server = createAgentViewSupervisorServer(handler, {
      socketPath,
      authToken: 'secret-token',
    });

    await server.listen();
    try {
      await expect(
        callAgentViewSupervisor(socketPath, 'status'),
      ).rejects.toMatchObject({
        code: 'unauthorized',
      });
      await expect(
        callAgentViewSupervisor(socketPath, 'status', undefined, {
          authToken: 'wrong-token',
        }),
      ).rejects.toMatchObject({
        code: 'unauthorized',
      });
      await expect(
        callAgentViewSupervisor(socketPath, 'status', undefined, {
          authToken: 'secret-token',
        }),
      ).resolves.toEqual({ state: 'ok' });
    } finally {
      await server.close();
    }
  });

  // 【補足】サイドバンド操作（workerEvent/workerControl: ワーカープロセスからスーパーバイザーへの
  // 内部通知）は、authorizeSideband が未登録なら共通 authToken の有無に関係なく拒否される
  // （フェイルクローズ）ことを検証する。
  it('rejects worker sideband operations when no authorizer is registered', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const handler = {
      status: vi.fn(() => ({})),
      list: vi.fn(() => []),
      shutdown: vi.fn(() => ({})),
      workerEvent: vi.fn(() => ({ received: true })),
    };
    const server = createAgentViewSupervisorServer(handler, {
      socketPath,
      authToken: 'secret-token',
    });

    await server.listen();
    try {
      // Sideband ops carry prompt text and approval outcomes, so they fail
      // closed until a per-session token validator is registered.
      //
      // 日本語
      // サイドバンド操作ではプロンプト本文と承認結果を扱うため、
      // セッションごとのトークン検証処理が登録されるまでは、安全のため拒否する。
      await expect(
        callAgentViewSupervisor(socketPath, 'workerEvent', {
          type: 'heartbeat',
          sessionId: 'session-1',
        }),
      ).rejects.toMatchObject({ code: 'unauthorized' });
      expect(handler.workerEvent).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  // 【補足】サイドバンド操作の認可は、共通 authToken ではなく登録された検証関数
  // （セッションごとのトークン照合）に委ねられることを検証する。不正トークンでは
  // ハンドラーが呼ばれず、正しいトークンなら params がそのままハンドラーへ渡る。
  it('delegates worker sideband authorization to the registered validator', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const handler = {
      status: vi.fn(() => ({})),
      list: vi.fn(() => []),
      shutdown: vi.fn(() => ({})),
      workerEvent: vi.fn(() => ({ received: true })),
    };
    const server = createAgentViewSupervisorServer(handler, {
      socketPath,
      authToken: 'secret-token',
      authorizeSideband: (_op, params) => params?.['token'] === 'session-token',
    });

    await server.listen();
    try {
      await expect(
        callAgentViewSupervisor(socketPath, 'workerEvent', {
          type: 'heartbeat',
          sessionId: 'session-1',
          token: 'wrong-token',
        }),
      ).rejects.toMatchObject({ code: 'unauthorized' });
      expect(handler.workerEvent).not.toHaveBeenCalled();

      await expect(
        callAgentViewSupervisor(socketPath, 'workerEvent', {
          type: 'heartbeat',
          sessionId: 'session-1',
          token: 'session-token',
        }),
      ).resolves.toEqual({ received: true });
      expect(handler.workerEvent).toHaveBeenCalledWith({
        type: 'heartbeat',
        sessionId: 'session-1',
        token: 'session-token',
      });
    } finally {
      await server.close();
    }
  });

  // 【補足】以下 3 つはエラー応答の分類を検証する:
  //   - ハンドラーにメソッドが無い操作 → 'not_implemented'
  //   - ハンドラーが例外を投げた → 'internal_error'
  //   - 結果が JSON 化できない（循環参照）→ 'internal_error'（ソケットを壊さずエラー応答を返す）
  it('returns not_implemented for dispatch without a handler', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const server = createAgentViewSupervisorServer(
      {
        status: () => ({}),
        list: () => [],
        shutdown: () => ({}),
      },
      { socketPath },
    );

    await server.listen();
    try {
      await expect(
        requestAgentViewSupervisor(socketPath, {
          id: 'dispatch-request',
          op: 'dispatch',
        }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: 'not_implemented' },
      });
    } finally {
      await server.close();
    }
  });

  it('returns internal_error when a request handler throws', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const server = createAgentViewSupervisorServer(
      {
        status: () => {
          throw new Error('status failed');
        },
        list: () => [],
        shutdown: () => ({}),
      },
      { socketPath },
    );

    await server.listen();
    try {
      await expect(
        requestAgentViewSupervisor(socketPath, {
          id: 'status-request',
          op: 'status',
        }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: 'internal_error' },
      });
    } finally {
      await server.close();
    }
  });

  it('returns internal_error when a handler result is not serializable', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const server = createAgentViewSupervisorServer(
      {
        status: () => circular,
        list: () => [],
        shutdown: () => ({}),
      },
      { socketPath },
    );

    await server.listen();
    try {
      await expect(
        requestAgentViewSupervisor(socketPath, {
          id: 'status-request',
          op: 'status',
        }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: 'internal_error' },
      });
    } finally {
      await server.close();
    }
  });

  // 【補足】ストリーミング系（attachStream）のハンドラーが例外を投げた場合も、生ソケットに
  // internal_error の 1 行 JSON が返ることを検証する。ストリーミング操作はクライアント
  // ヘルパーを使わずに net.createConnection() で直接書き込んでいる。
  it('returns internal_error when a streaming handler throws', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const server = createAgentViewSupervisorServer(
      {
        status: () => ({}),
        list: () => [],
        shutdown: () => ({}),
        attachStream: () => {
          throw new Error('attach failed');
        },
      },
      { socketPath },
    );

    await server.listen();
    try {
      const socket = net.createConnection(socketPath);
      socket.setEncoding('utf8');
      await new Promise<void>((resolve) => socket.once('connect', resolve));
      socket.write(
        `${JSON.stringify({
          id: 'attach-request',
          op: 'attachStream',
          params: { sessionId: 'session-1' },
        })}\n`,
      );

      const line = await readLine(socket);
      expect(JSON.parse(line)).toMatchObject({
        ok: false,
        error: { code: 'internal_error' },
      });
      socket.destroy();
    } finally {
      await server.close();
    }
  });

  // 【補足】protocolVersion が AGENT_VIEW_PROTOCOL_VERSION（protocol.ts）と異なる要求は
  // 'incompatible_protocol' で拒否され、ハンドラーが呼ばれないことを検証する。
  // CLI の更新後に古いスーパーバイザーが残っている場合などの不整合を検出するため。
  // protocolVersion 省略時は互換とみなされる（他のテストが省略しているのはそのため）。
  it('rejects incompatible protocol versions', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const handler = {
      status: vi.fn(() => ({ state: 'ok' })),
      list: vi.fn(() => []),
      shutdown: vi.fn(() => ({})),
    };
    const server = createAgentViewSupervisorServer(handler, { socketPath });

    await server.listen();
    try {
      await expect(
        requestAgentViewSupervisor(socketPath, {
          id: 'bad-protocol',
          protocolVersion: 999,
          op: 'status',
        }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: 'incompatible_protocol' },
      });
      expect(handler.status).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  // 【補足】ストリーミング操作（subscribe）でも同じバージョン検査が行われることを検証する。
  it('rejects incompatible protocol versions on streaming ops', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const handler = {
      status: vi.fn(() => ({})),
      list: vi.fn(() => []),
      shutdown: vi.fn(() => ({})),
      subscribe: vi.fn(),
    };
    const server = createAgentViewSupervisorServer(handler, { socketPath });

    await server.listen();
    try {
      const socket = net.createConnection(socketPath);
      socket.setEncoding('utf8');
      await new Promise<void>((resolve) => socket.once('connect', resolve));
      socket.write(
        `${JSON.stringify({
          id: 'bad-protocol-stream',
          protocolVersion: 999,
          op: 'subscribe',
        })}\n`,
      );

      const line = await readLine(socket);
      expect(JSON.parse(line)).toMatchObject({
        ok: false,
        error: { code: 'incompatible_protocol' },
      });
      expect(handler.subscribe).not.toHaveBeenCalled();
      socket.destroy();
    } finally {
      await server.close();
    }
  });

  // 【補足】以下 3 つは、peek / pin / rename / send / answer といった個別操作が
  // params ごとハンドラーへ転送され、戻り値がそのまま返ることを確認する単純な配線テスト。
  it('serves peek requests through the JSON IPC client', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const handler = {
      status: vi.fn(() => ({})),
      list: vi.fn(() => []),
      shutdown: vi.fn(() => ({})),
      peek: vi.fn(() => ({ sessionId: 'session-1', live: true })),
    };
    const server = createAgentViewSupervisorServer(handler, { socketPath });

    await server.listen();
    try {
      await expect(
        callAgentViewSupervisor(socketPath, 'peek', {
          sessionId: 'session-1',
        }),
      ).resolves.toEqual({ sessionId: 'session-1', live: true });
      expect(handler.peek).toHaveBeenCalledWith({ sessionId: 'session-1' });
    } finally {
      await server.close();
    }
  });

  it('serves internal pin and rename requests through the JSON IPC client', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const handler = {
      status: vi.fn(() => ({})),
      list: vi.fn(() => []),
      shutdown: vi.fn(() => ({})),
      pin: vi.fn(() => ({ sessionId: 'session-1', pinned: true })),
      rename: vi.fn(() => ({
        sessionId: 'session-1',
        displayName: 'Build Fix',
      })),
    };
    const server = createAgentViewSupervisorServer(handler, { socketPath });

    await server.listen();
    try {
      await expect(
        callAgentViewSupervisor(socketPath, 'pin', {
          sessionId: 'session-1',
          pinned: true,
        }),
      ).resolves.toEqual({ sessionId: 'session-1', pinned: true });
      expect(handler.pin).toHaveBeenCalledWith({
        sessionId: 'session-1',
        pinned: true,
      });

      await expect(
        callAgentViewSupervisor(socketPath, 'rename', {
          sessionId: 'session-1',
          displayName: 'Build Fix',
        }),
      ).resolves.toEqual({
        sessionId: 'session-1',
        displayName: 'Build Fix',
      });
      expect(handler.rename).toHaveBeenCalledWith({
        sessionId: 'session-1',
        displayName: 'Build Fix',
      });
    } finally {
      await server.close();
    }
  });

  it('serves send and answer requests through the JSON IPC client', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const handler = {
      status: vi.fn(() => ({})),
      list: vi.fn(() => []),
      shutdown: vi.fn(() => ({})),
      send: vi.fn(() => ({ sent: true })),
      answer: vi.fn(() => ({ answered: true })),
    };
    const server = createAgentViewSupervisorServer(handler, { socketPath });

    await server.listen();
    try {
      await expect(
        callAgentViewSupervisor(socketPath, 'send', {
          sessionId: 'session-1',
          text: 'next',
        }),
      ).resolves.toEqual({ sent: true });
      expect(handler.send).toHaveBeenCalledWith({
        sessionId: 'session-1',
        text: 'next',
      });

      await expect(
        callAgentViewSupervisor(socketPath, 'answer', {
          sessionId: 'session-1',
          text: 'yes',
        }),
      ).resolves.toEqual({ answered: true });
      expect(handler.answer).toHaveBeenCalledWith({
        sessionId: 'session-1',
        text: 'yes',
      });
    } finally {
      await server.close();
    }
  });

  // 【補足】subscribe はハンドシェイク応答後もソケットを開いたままにし、以後サーバーが
  // 書き込む変更イベントをクライアントへ流し続ける（長寿命ストリーム）。
  // 不正な行（'not-json'）は無視され、正しい JSON イベントだけがコールバックに届くことを検証する。
  it('keeps subscribe sockets open and forwards changed events', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    // 【補足】import('node:net').Socket は「型だけをインライン import する」TypeScript の構文。
    const subscribers = new Set<import('node:net').Socket>();
    const handler = {
      status: vi.fn(() => ({})),
      list: vi.fn(() => []),
      shutdown: vi.fn(() => ({})),
      subscribe: vi.fn((_params, socket: import('node:net').Socket) => {
        socket.write(
          `${JSON.stringify({
            id: 'subscribe-request',
            ok: true,
            result: { subscribed: true },
          })}\n`,
        );
        subscribers.add(socket);
      }),
    };
    const server = createAgentViewSupervisorServer(handler, { socketPath });
    await server.listen();
    try {
      const events: unknown[] = [];
      const subscription = subscribeAgentViewSupervisor(socketPath, (event) => {
        events.push(event);
      });
      await waitFor(() => subscribers.size === 1);
      for (const socket of subscribers) {
        socket.write('not-json\n');
        socket.write(`${JSON.stringify({ type: 'changed', at: 'now' })}\n`);
      }
      await waitFor(() => events.length === 1);
      expect(events).toEqual([{ type: 'changed', at: 'now' }]);
      subscription.dispose();
    } finally {
      await server.close();
    }
  });

  // 【補足】subscribe のハンドシェイクが認証で拒否された場合、エラーが onError に通知され
  // （例外で落ちず）、ハンドラーの subscribe は呼ばれないことを検証する。
  it('reports rejected subscribe handshakes to the caller', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const handler = {
      status: vi.fn(() => ({})),
      list: vi.fn(() => []),
      shutdown: vi.fn(() => ({})),
      subscribe: vi.fn(),
    };
    const server = createAgentViewSupervisorServer(handler, {
      socketPath,
      authToken: 'secret-token',
    });
    await server.listen();
    try {
      const errors: unknown[] = [];
      const subscription = subscribeAgentViewSupervisor(socketPath, () => {}, {
        onError: (error) => errors.push(error),
      });

      await waitFor(() => errors.length === 1);
      expect(errors[0]).toMatchObject({ code: 'unauthorized' });
      expect(handler.subscribe).not.toHaveBeenCalled();
      subscription.dispose();
    } finally {
      await server.close();
    }
  });

  // 【補足】購読者コールバックが例外を投げても、クライアントは読み取りを継続し、
  // 後続イベントも配信されることを検証する（1 件の失敗で購読全体が止まらないように）。
  it('keeps reading subscription events when a callback throws', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const subscribers = new Set<import('node:net').Socket>();
    const handler = {
      status: vi.fn(() => ({})),
      list: vi.fn(() => []),
      shutdown: vi.fn(() => ({})),
      subscribe: vi.fn((_params, socket: import('node:net').Socket) => {
        socket.write(
          `${JSON.stringify({
            id: 'subscribe-request',
            ok: true,
            result: { subscribed: true },
          })}\n`,
        );
        subscribers.add(socket);
      }),
    };
    const server = createAgentViewSupervisorServer(handler, { socketPath });
    await server.listen();
    try {
      const onEvent = vi.fn(() => {
        throw new Error('subscriber failed');
      });
      const subscription = subscribeAgentViewSupervisor(socketPath, onEvent);
      await waitFor(() => subscribers.size === 1);

      for (const socket of subscribers) {
        socket.write(`${JSON.stringify({ type: 'changed', at: 'one' })}\n`);
        socket.write(`${JSON.stringify({ type: 'changed', at: 'two' })}\n`);
      }

      await waitFor(() => onEvent.mock.calls.length === 2);
      subscription.dispose();
    } finally {
      await server.close();
    }
  });

  // 【補足】attachStream の要求行の直後に端末入力のバイト（'hello'）が同じ書き込みで届いた場合
  // （TCP/ソケットでは複数の書き込みが 1 チャンクにまとまる＝coalesce することがある）、
  // サーバーが要求行の後ろの残りバイトを捨てずにハンドラーのソケットへ渡すことを検証する。
  it('forwards attach bytes that arrive with the attachStream request', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    let attachedBytes = '';
    const handler = {
      status: vi.fn(() => ({})),
      list: vi.fn(() => []),
      shutdown: vi.fn(() => ({})),
      attachStream: vi.fn(
        (_params, socket: import('node:net').Socket, requestId: string) => {
          socket.write(
            `${JSON.stringify({
              id: requestId,
              ok: true,
              result: { attached: true },
            })}\n`,
          );
          socket.on('data', (chunk) => {
            attachedBytes += String(chunk);
          });
          socket.resume();
        },
      ),
    };
    const server = createAgentViewSupervisorServer(handler, { socketPath });
    await server.listen();
    try {
      const socket = net.createConnection(socketPath);
      socket.setEncoding('utf8');
      await new Promise<void>((resolve) => socket.once('connect', resolve));
      socket.write(
        `${JSON.stringify({
          id: 'attach-request',
          op: 'attachStream',
          params: { sessionId: 'session-1' },
        })}\nhello`,
      );
      await waitFor(() => attachedBytes === 'hello');
      socket.destroy();
    } finally {
      await server.close();
    }
  });

  // 【補足】上と同じだが、ハンドラーが非同期で 20ms 待ってから 'data' を購読するケース。
  // その間ソケットが一時停止（pause）されていないと、残りバイトが誰にも受け取られず失われる。
  it('preserves coalesced attach bytes for an async streaming handler', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    let attachedBytes = '';
    const handler = {
      status: vi.fn(() => ({})),
      list: vi.fn(() => []),
      shutdown: vi.fn(() => ({})),
      attachStream: vi.fn(
        async (
          _params,
          socket: import('node:net').Socket,
          requestId: string,
        ) => {
          socket.write(
            `${JSON.stringify({
              id: requestId,
              ok: true,
              result: { attached: true },
            })}\n`,
          );
          // A real attach handler awaits (read launch.json, reattach the PTY)
          // before it can listen; the socket must stay paused until then.
          //
          // 日本語
          // 実際の接続ハンドラーは、launch.json を読み、PTY に再接続してから読み取りを開始する。
          // それまでは、ソケットを一時停止したままにする必要がある。
          await new Promise((resolve) => setTimeout(resolve, 20));
          socket.on('data', (chunk) => {
            attachedBytes += String(chunk);
          });
          socket.resume();
        },
      ),
    };
    const server = createAgentViewSupervisorServer(handler, { socketPath });
    await server.listen();
    try {
      const socket = net.createConnection(socketPath);
      socket.setEncoding('utf8');
      await new Promise<void>((resolve) => socket.once('connect', resolve));
      socket.write(
        `${JSON.stringify({
          id: 'attach-request',
          op: 'attachStream',
          params: { sessionId: 'session-1' },
        })}\nhello`,
      );
      await waitFor(() => attachedBytes === 'hello');
      socket.destroy();
    } finally {
      await server.close();
    }
  });

  // 【補足】本番のハンドラー（supervisor-process.ts の createAgentViewSupervisorHandler() が返す
  // クラスインスタンス）を使い、サーバーがメソッドを this 付きで呼ぶことを検証する。
  // JavaScript では `const f = obj.method; f()` のようにメソッドを取り出して呼ぶと this が
  // 失われる（Java と異なる点）ため、その回帰を防ぐテスト。
  it('binds class-based streaming handlers so subscribe succeeds', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const handler = createAgentViewSupervisorHandler({ globalDir: dir });
    const server = createAgentViewSupervisorServer(handler, { socketPath });
    await server.listen();
    try {
      const socket = net.createConnection(socketPath);
      socket.setEncoding('utf8');
      await new Promise<void>((resolve) => socket.once('connect', resolve));
      socket.write(
        `${JSON.stringify({ id: 'subscribe-request', op: 'subscribe' })}\n`,
      );
      const line = await new Promise<string>((resolve) => {
        let buffered = '';
        socket.on('data', (chunk) => {
          buffered += String(chunk);
          const newline = buffered.indexOf('\n');
          if (newline !== -1) resolve(buffered.slice(0, newline));
        });
      });
      // The shipped handler is a class whose subscribe() touches `this`; an
      // unbound invocation throws and answers internal_error instead.
      //
      // 日本語
      // 同梱のハンドラーはクラスで、その subscribe() は `this` を使う。
      // バインドせずに呼び出すと例外が発生し、応答は internal_error になる。
      expect(JSON.parse(line)).toMatchObject({
        ok: true,
        result: { subscribed: true },
      });
      socket.destroy();
    } finally {
      await server.close();
    }
  });

  // 【補足】attachStream の端末バイト列が UTF-8 文字列として解釈されず、生のバイトのまま
  // ハンドラーへ渡ることを検証する。端末入力にはマルチバイト文字の途中や制御バイトが
  // 含まれうるため、文字列変換すると壊れる（U+FFFD に置換される）。
  it('delivers attach stream bytes without utf8 transcoding', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const received: Buffer[] = [];
    const handler = {
      status: vi.fn(() => ({})),
      list: vi.fn(() => []),
      shutdown: vi.fn(() => ({})),
      attachStream: vi.fn(
        (_params, socket: import('node:net').Socket, requestId: string) => {
          socket.write(
            `${JSON.stringify({
              id: requestId,
              ok: true,
              result: { attached: true },
            })}\n`,
          );
          socket.on('data', (chunk) => {
            received.push(
              Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)),
            );
          });
          socket.resume();
        },
      ),
    };
    const server = createAgentViewSupervisorServer(handler, { socketPath });
    await server.listen();
    try {
      const socket = net.createConnection(socketPath);
      await new Promise<void>((resolve) => socket.once('connect', resolve));
      // 0x80 and 0xff are invalid UTF-8 lead bytes; a utf8-decoded stream
      // would replace each with U+FFFD (ef bf bd).
      //
      // 日本語
      // 0x80 と 0xff は UTF-8 の先頭バイトとして不正。
      // UTF-8 としてデコードするストリームでは、どちらも U+FFFD（ef bf bd）に置き換わる。
      const payload = Buffer.from([
        0x41, 0x42, 0xe4, 0xbd, 0xa0, 0x80, 0xff, 0x43,
      ]);
      const requestLine = Buffer.from(
        `${JSON.stringify({
          id: 'attach-request',
          op: 'attachStream',
          params: { sessionId: 'session-1' },
        })}\n`,
        'utf8',
      );
      socket.write(Buffer.concat([requestLine, payload]));
      await waitFor(
        () => Buffer.concat(received).byteLength >= payload.byteLength,
      );
      expect(Buffer.concat(received).subarray(0, payload.byteLength)).toEqual(
        payload,
      );
      socket.destroy();
    } finally {
      await server.close();
    }
  });

  // 【補足】購読中のソケットが残っていても server.close() が完了する（ハングしない）ことを検証する。
  // Node.js の server.close() は既存接続が全部閉じるまで完了しないため、サーバー側で明示的に
  // 破棄する必要がある。
  it('closes active subscription sockets when the server closes', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const subscribers = new Set<import('node:net').Socket>();
    const handler = {
      status: vi.fn(() => ({})),
      list: vi.fn(() => []),
      shutdown: vi.fn(() => ({})),
      subscribe: vi.fn((_params, socket: import('node:net').Socket) => {
        subscribers.add(socket);
        socket.write(
          `${JSON.stringify({
            id: 'subscribe-request',
            ok: true,
            result: { subscribed: true },
          })}\n`,
        );
      }),
    };
    const server = createAgentViewSupervisorServer(handler, { socketPath });
    await server.listen();
    try {
      const subscription = subscribeAgentViewSupervisor(socketPath, () => {});
      await waitFor(() => subscribers.size === 1);

      await expect(server.close()).resolves.toBeUndefined();
      subscription.dispose();
    } finally {
      await server.close();
    }
  });

  // 【補足】セキュリティ検証: ソケットの親ディレクトリは 0o700、ソケットファイルは 0o600
  // （所有者のみ読み書き可）で作られることを確認する。他ユーザーがスーパーバイザーを
  // 操作できないようにするため。Windows（名前付きパイプ）ではファイル権限が無いのでスキップ。
  it('creates local sockets with owner-only permissions', async () => {
    if (process.platform === 'win32') return;
    const { dir } = await makeSocketPath();
    cleanupPaths.push(dir);
    const nestedSocketPath = path.join(dir, 'nested', 'supervisor.sock');
    const server = createAgentViewSupervisorServer(
      {
        status: () => ({}),
        list: () => [],
        shutdown: () => ({}),
      },
      { socketPath: nestedSocketPath },
    );

    await server.listen();
    try {
      const [dirStat, socketStat] = await Promise.all([
        fs.stat(path.dirname(nestedSocketPath)),
        fs.stat(nestedSocketPath),
      ]);
      expect(dirStat.mode & 0o777).toBe(0o700);
      expect(socketStat.mode & 0o777).toBe(0o600);
    } finally {
      await server.close();
    }
  });

  // 【補足】改行の無い 1MiB 超のデータを送ると、サーバーがソケットを切断することを検証する
  // （MAX_SUPERVISOR_REQUEST_LINE_BYTES = 1MiB）。行が終わらないまま無制限にバッファすると
  // メモリを食い潰されるため。
  it('destroys sockets that exceed the request line size limit', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const server = createAgentViewSupervisorServer(
      {
        status: () => ({}),
        list: () => [],
        shutdown: () => ({}),
      },
      { socketPath },
    );

    await server.listen();
    try {
      const socket = net.createConnection(socketPath);
      await new Promise<void>((resolve) => socket.once('connect', resolve));
      const closed = new Promise<void>((resolve) =>
        socket.once('close', resolve),
      );
      const oversized = Buffer.alloc(1024 * 1024 + 1, 0x41);
      socket.write(oversized);
      await closed;
    } finally {
      await server.close();
    }
  });

  // 【補足】close() 後にソケットファイルが削除されることを検証する。残っていると次回起動時に
  // EADDRINUSE になったり、生存中のスーパーバイザーがいると誤認されたりする。
  it('cleans up the local socket path when closed', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const server = createAgentViewSupervisorServer(
      {
        status: () => ({}),
        list: () => [],
        shutdown: () => ({}),
      },
      { socketPath },
    );

    await server.listen();
    await server.close();

    if (process.platform !== 'win32') {
      await expect(fs.access(socketPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }
  });

  // 【補足】以下 2 つはクライアント側のタイムアウトを検証する。接続は受け付けるが何も返さない
  // 「無言サーバー」を net.createServer() で用意し、要求・購読ハンドシェイクのどちらも
  // code: 'timeout' のエラーで終わる（永久に待たない）ことを確認する。
  it('rejects with a timeout error when the server accepts but never responds', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const sockets: net.Socket[] = [];
    const silentServer = net.createServer((socket) => {
      sockets.push(socket);
    });
    await new Promise<void>((resolve) =>
      silentServer.listen(socketPath, resolve),
    );
    try {
      await expect(
        requestAgentViewSupervisor(
          socketPath,
          { id: 'timeout-test', op: 'status' },
          { timeoutMs: 50 },
        ),
      ).rejects.toMatchObject({ code: 'timeout' });
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => silentServer.close(() => resolve()));
    }
  });

  it('times out a subscription handshake that never acks', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const sockets: net.Socket[] = [];
    const silentServer = net.createServer((socket) => {
      sockets.push(socket);
    });
    await new Promise<void>((resolve) =>
      silentServer.listen(socketPath, resolve),
    );
    try {
      const errors: Error[] = [];
      const subscription = subscribeAgentViewSupervisor(socketPath, () => {}, {
        timeoutMs: 50,
        onError: (error) => errors.push(error),
      });
      await waitFor(() => errors.length === 1);
      expect(errors[0]).toMatchObject({ code: 'timeout' });
      subscription.dispose();
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => silentServer.close(() => resolve()));
    }
  });

  // 【補足】クライアント側（attachAgentViewSupervisorTerminal()）の検証。ハンドシェイク応答と
  // 端末出力が 1 パケットで届いても、JSON 行の後ろの端末バイトを stdout に書き出すこと。
  // stdin は即終了する空の入力にして、ブリッジがすぐ戻るようにしている。
  it('flushes coalesced attach bytes to stdout before bridging', async () => {
    const { dir, socketPath } = await makeSocketPath();
    cleanupPaths.push(dir);
    const handler = {
      status: vi.fn(() => ({})),
      list: vi.fn(() => []),
      shutdown: vi.fn(() => ({})),
      attachStream: vi.fn(
        (_params, socket: import('node:net').Socket, requestId: string) => {
          // Handshake response and terminal bytes in a single packet: the
          // client must split the JSON line from the leftover terminal bytes
          // and flush them to stdout without dropping them.
          //
          // 日本語
          // ハンドシェイクの応答と端末のバイト列が同じパケットに入っている。
          // クライアントは JSON の行と残りの端末バイト列を分け、
          // バイトを落とさずに標準出力へ書き出す必要がある。
          socket.write(
            `${JSON.stringify({
              id: requestId,
              ok: true,
              result: { attached: true },
            })}\nhello`,
          );
        },
      ),
    };
    const server = createAgentViewSupervisorServer(handler, { socketPath });
    await server.listen();
    try {
      const stdout = new MemoryWritable();
      await attachAgentViewSupervisorTerminal(socketPath, 'session-1', {
        stdin: emptyInput(),
        stdout,
        rawMode: false,
      });
      expect(stdout.text()).toContain('hello');
    } finally {
      await server.close();
    }
  });
});

// 【補足】テスト用のソケットパスを作る。Unix では一時ディレクトリ内のソケットファイル、
// Windows では名前付きパイプ（\\.\pipe\...）を使う。pid と時刻で衝突を避けている。
async function makeSocketPath(): Promise<{ dir: string; socketPath: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-agent-view-'));
  const socketPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\qwen-agent-view-test-${process.pid}-${Date.now()}`
      : path.join(dir, 'supervisor.sock');
  return { dir, socketPath };
}

// 【補足】条件が真になるまで 10ms 間隔で最大 20 回（約 200ms）ポーリングする簡易待機ヘルパー。
async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for supervisor test condition.');
}

// 【補足】ソケットから最初の 1 行（改行まで）を読んで返す。200ms のタイムアウト、エラー、
// 切断のいずれでも reject し、どの経路でも cleanup() でリスナーとタイマーを外す。
async function readLine(socket: net.Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffered = '';
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for supervisor response line.'));
    }, 200);
    const cleanup = () => {
      clearTimeout(timeout);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const onData = (chunk: Buffer | string) => {
      buffered += String(chunk);
      const newline = buffered.indexOf('\n');
      if (newline === -1) return;
      cleanup();
      resolve(buffered.slice(0, newline));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Socket closed before a supervisor response line.'));
    };
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

// 【補足】書き込まれたバイトをメモリに貯める Writable ストリーム（stdout の代用）。
// text() で UTF-8 文字列として取り出して内容を検証する。
class MemoryWritable extends Writable {
  private readonly chunks: Buffer[] = [];

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.chunks.push(Buffer.from(chunk));
    callback();
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

// 【補足】何も yield しない非同期ジェネレーター（async function*）。stdin の代わりに渡す。
async function* emptyInput(): AsyncGenerator<Buffer> {
  // Ends immediately so the bridge returns once the leftover bytes flush.
  //
  // 日本語
  // すぐに終了するので、残りのバイトを書き出し終えるとブリッジは戻る。
}
