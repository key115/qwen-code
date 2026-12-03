/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { EventBus } from '@qwen-code/acp-bridge/eventBus';
import { ClientMcpWsConnection } from './client-mcp-ws.js';
import {
  ClientMcpSenderRegistry,
  createClientMcpServerProvider,
  type ClientMcpBridge,
} from './client-mcp-sender-registry.js';

// 【補足】このファイルの役割: client-mcp-sender-registry.ts の単体テスト。
// 「クライアント MCP」とは、ブラウザ拡張やデスクトップアプリなどクライアント側がホストする MCP サーバーを、
// WebSocket 経由でエージェントのツールとして使えるようにする逆方向のツールチャネルのこと。
// - ClientMcpSenderRegistry: サーバー名（＋セッション id）→ 送信関数の対応表。誰（どの接続）が所有者かも持つ。
// - createClientMcpServerProvider: WS 接続（ClientMcpWsConnection）に注入され、登録時に ACP 子プロセス側
//   （bridge）へ MCP サーバーを追加し、失敗時はロールバックする。
// 主な検証観点: 所有者（owner）単位の削除で古い接続が新しい登録を消さないこと、セッション限定サーバーが
// 他セッションに漏れないこと、追加失敗・競合・途中切断時に確実にロールバックすること。
// bridge は vi.fn() で作ったモック（実際の ACP 子プロセスは起動しない）。

// 【補足】テスト用の最小 JSON-RPC メッセージ（ping）を作るヘルパー。id で呼び出しを区別する。
const msg = (id: number): JSONRPCMessage => ({
  jsonrpc: '2.0',
  id,
  method: 'ping',
});

// 【補足】ClientMcpBridge のモックを作る。add 系は引数で渡した結果（toolCount / skipped / shadowedSettings）を返す。
// `satisfies` は「この値が型を満たすか」を検査しつつ、推論された具体的な型（vi.fn のモック型）を保つ TS 4.9 の構文
// （型注釈 `: ClientMcpBridge` と違い、mockImplementation などモック固有のメソッドが使えるままになる）。
// `Awaited<ReturnType<...>>` は「そのメソッドが返す Promise の中身の型」を取り出す型演算。
function setupBridge(
  addResult: Awaited<ReturnType<ClientMcpBridge['addRuntimeMcpServer']>>,
) {
  return {
    addRuntimeMcpServer: vi.fn(async () => addResult),
    removeRuntimeMcpServer: vi.fn(async () => ({})),
    addSessionRuntimeMcpServer: vi.fn(async () => addResult),
    removeSessionRuntimeMcpServer: vi.fn(async () => ({})),
  } satisfies ClientMcpBridge;
}

// 【補足】セッション限定のクライアント MCP サーバーの寿命管理を、実際の EventBus と ClientMcpWsConnection を使って検証する。
// 登録中は対象セッションのイベントを購読し続け（hold）、セッションが閉じたら自動で登録を解除し、
// クライアントへ 'session_closed' エラーフレームを送る（fail closed: 不明な状態では安全側に倒す）。
describe('session-scoped client MCP lifetime', () => {
  // 【補足】共通セットアップ。subscribeEvents は本物の EventBus の購読に委譲し、送信フレームは frames 配列に溜める。
  // connect(owner) で所有者名付きの WS 接続を、register() で session-1 への mcp_register フレーム処理を行う。
  function setup() {
    const bus = new EventBus();
    const registry = new ClientMcpSenderRegistry();
    const bridge = {
      ...setupBridge({ toolCount: 1 }),
      subscribeEvents: vi.fn(
        (_sessionId: string, options: { signal: AbortSignal }) =>
          bus.subscribe(options),
      ),
      detachClient: vi.fn(async () => {}),
    };
    const frames: unknown[] = [];
    const connect = (owner: string) =>
      new ClientMcpWsConnection(
        (frame) => frames.push(frame),
        createClientMcpServerProvider(registry, bridge, owner),
      );
    const register = (connection: ClientMcpWsConnection) =>
      connection.handleFrame({
        type: 'mcp_register',
        server: 'desktop-node-repl',
        sessionId: 'session-1',
      });
    return { bus, registry, bridge, frames, connect, register };
  }

  // 【補足】登録でセッションのイベントを購読する（subscriberCount=1）が、セッションの中身（session_update）は
  // クライアントへ転送しないこと（購読は寿命を知るためだけ）。バスが閉じる（セッション終了）と、登録解除・
  // 子プロセス側サーバー削除・detachClient・'session_closed' 通知が行われ、その後の dispose で二重削除しないこと。
  it('holds the live session without a client attachment, and fails closed on session end', async () => {
    const { bus, registry, bridge, frames, connect, register } = setup();
    const connection = connect('desktop');
    expect(await register(connection)).toMatchObject({ kind: 'registered' });
    expect(bus.subscriberCount).toBe(1);
    expect(bridge.subscribeEvents).toHaveBeenCalledWith('session-1', {
      signal: expect.any(AbortSignal),
    });
    bus.publish({
      type: 'session_update',
      data: { privateContent: 'must not be forwarded' },
    });
    expect(frames).toEqual([]);
    bus.close();
    await vi.waitFor(() => expect(connection.registeredServers()).toEqual([]));
    expect(registry.lookup('desktop-node-repl')).toBeUndefined();
    expect(frames).toEqual([
      expect.objectContaining({ type: 'mcp_error', code: 'session_closed' }),
    ]);
    expect(bridge.removeSessionRuntimeMcpServer).toHaveBeenCalledTimes(1);
    expect(bridge.detachClient).toHaveBeenCalledWith('session-1');
    await connection.dispose();
    expect(bridge.removeSessionRuntimeMcpServer).toHaveBeenCalledTimes(1);
  });

  // 【補足】購読者が追い出された（client_evicted: 遅い購読者の切り離しなど）だけではセッションは終わっていないので、
  // 再購読して登録を維持すること。本当に session_closed が来たときだけ解除される。
  // mockImplementationOnce に async function*（非同期ジェネレーター）を渡し、1 回目と 2 回目で異なるイベント列を流している。
  it('re-subscribes after subscriber eviction and waits for session close', async () => {
    const { registry, bridge, frames, connect, register } = setup();
    let closeSession: (() => void) | undefined;
    const closed = new Promise<void>((resolve) => {
      closeSession = resolve;
    });
    bridge.subscribeEvents
      .mockImplementationOnce(async function* () {
        yield { v: 1 as const, type: 'client_evicted', data: {} };
      })
      .mockImplementationOnce(async function* () {
        await closed;
        yield { v: 1 as const, type: 'session_closed', data: {} };
      });
    const connection = connect('desktop');

    expect(await register(connection)).toMatchObject({ kind: 'registered' });
    await vi.waitFor(() =>
      expect(bridge.subscribeEvents).toHaveBeenCalledTimes(2),
    );
    expect(registry.hasSession('desktop-node-repl', 'session-1')).toBe(true);
    expect(frames).toEqual([]);

    closeSession?.();
    await vi.waitFor(() =>
      expect(registry.hasSession('desktop-node-repl', 'session-1')).toBe(false),
    );
    expect(frames).toEqual([
      expect.objectContaining({ type: 'mcp_error', code: 'session_closed' }),
    ]);
  });

  // 【補足】クライアント自身が登録解除（mcp_unregister）または接続破棄（dispose）した場合は、購読（hold）を解放するが、
  // それは正常な終了なので、後でセッションが閉じてもエラーフレームを送らないこと。
  // 「non-voting hold」= セッションの生存を延ばす権利（投票権）を持たない、見守るだけの保持。
  it.each(['unregister', 'dispose'] as const)(
    'releases the non-voting hold on %s without reporting a session failure',
    async (action) => {
      const { bus, bridge, frames, connect, register } = setup();
      const connection = connect('desktop');
      await register(connection);
      if (action === 'dispose') await connection.dispose();
      else
        await connection.handleFrame({
          type: 'mcp_unregister',
          server: 'desktop-node-repl',
        });
      expect(bus.subscriberCount).toBe(0);
      expect(bridge.detachClient).toHaveBeenCalledWith('session-1');
      bus.close();
      await Promise.resolve();
      expect(frames).toEqual([]);
      expect(bridge.removeSessionRuntimeMcpServer).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】同じサーバー名を別の接続（new）が登録し直した場合、古い接続（old）の購読は新しい方に置き換わり、
  // 古い接続が後から切断しても新しい所有者の登録・購読が解放されないこと（所有者チェックの検証）。
  it('replaces the old hold without letting its later disconnect release the new owner', async () => {
    const { bus, frames, connect, register } = setup();
    const oldConnection = connect('old');
    const newConnection = connect('new');
    await register(oldConnection);
    await register(newConnection);
    expect(bus.subscriberCount).toBe(1);
    await oldConnection.dispose();
    expect(bus.subscriberCount).toBe(1);
    expect(newConnection.registeredServers()).toEqual(['desktop-node-repl']);
    expect(frames).toEqual([]);
    await newConnection.dispose();
    expect(bus.subscriberCount).toBe(0);
  });

  // 【補足】(1) セッション購読に失敗したら子プロセスへのサーバー追加（ツール公開）自体を行わない。
  // (2) 購読後にツール探索（addSessionRuntimeMcpServer）が失敗したら購読を解放し、登録を残さない。
  it('does not advertise tools when subscribing fails, and releases a hold if discovery fails', async () => {
    const { bus, registry, bridge, connect, register } = setup();
    const connection = connect('desktop');
    bridge.subscribeEvents.mockImplementationOnce(() => {
      throw new Error('session unavailable');
    });
    expect(await register(connection)).toMatchObject({
      kind: 'error',
      code: 'register_failed',
    });
    expect(bridge.addSessionRuntimeMcpServer).not.toHaveBeenCalled();
    bridge.addSessionRuntimeMcpServer.mockRejectedValueOnce(
      new Error('discovery failed'),
    );
    expect(await register(connection)).toMatchObject({
      kind: 'error',
      code: 'register_failed',
    });
    expect(bus.subscriberCount).toBe(0);
    expect(registry.lookup('desktop-node-repl')).toBeUndefined();
    expect(connection.registeredServers()).toEqual([]);
    await connection.dispose();
  });
});

// 【補足】対応表（レジストリ）単体の振る舞い。set/delete はワークスペース全体向け、setSession/deleteSession はセッション限定。
describe('ClientMcpSenderRegistry', () => {
  // 【補足】lookup() は登録済みの名前なら、サーバー名を束縛した送信関数を返し、未知の名前なら undefined。
  it('lookup routes to the registered sender; undefined for unknown server', async () => {
    const reg = new ClientMcpSenderRegistry();
    const sender = vi.fn(async () => msg(1));
    reg.set('srv', sender, 'connA');

    expect(reg.serverNames()).toEqual(['srv']);
    expect(reg.lookup('other')).toBeUndefined();

    const bound = reg.lookup('srv');
    expect(bound).toBeTypeOf('function');
    await bound!(msg(7));
    expect(sender).toHaveBeenCalledWith('srv', msg(7));
  });

  it('ownership-scoped delete: a stale owner cannot remove an entry a peer re-registered', () => {
    const reg = new ClientMcpSenderRegistry();
    const senderA = vi.fn(async () => msg(1));
    const senderB = vi.fn(async () => msg(2));

    // A registers, then B re-registers the same name (last-writer-wins + takes
    // ownership — the regression: A's later teardown must not delete B's entry).
    // A が登録し、続いて B が同じ名前で登録し直す（後勝ち + 所有権も B に移る。過去の不具合は、
    // A の後片付けが B のエントリを消してしまうことだった）。
    reg.set('srv', senderA, 'connA');
    reg.set('srv', senderB, 'connB');

    reg.delete('srv', 'connA'); // A disconnects — must be a no-op now （A が切断。ここでは何も起きてはならない）
    expect(reg.serverNames()).toEqual(['srv']);

    reg.lookup('srv')!(msg(9));
    expect(senderB).toHaveBeenCalledWith('srv', msg(9));
    expect(senderA).not.toHaveBeenCalled();

    reg.delete('srv', 'connB'); // the real owner removes it （本当の所有者が削除する）
    expect(reg.serverNames()).toEqual([]);
    expect(reg.lookup('srv')).toBeUndefined();
  });

  it('delete is idempotent and a no-op for an unknown name', () => {
    const reg = new ClientMcpSenderRegistry();
    reg.set(
      'srv',
      vi.fn(async () => msg(1)),
      'connA',
    );
    reg.delete('nope', 'connA'); // unknown name （未知の名前）
    reg.delete('srv', 'connA'); // owned -> removed （所有している → 削除される）
    reg.delete('srv', 'connA'); // already gone -> no throw （もう無い → 例外にならない）
    expect(reg.serverNames()).toEqual([]);
  });

  // 【補足】同じサーバー名でもセッションごとに別の送信関数を持て、呼び出し時の sessionId で正確に振り分けられること。
  it('routes session-scoped senders by exact session id', async () => {
    const reg = new ClientMcpSenderRegistry();
    const senderA = vi.fn(async () => msg(1));
    const senderB = vi.fn(async () => msg(2));
    reg.setSession('channel_loop', 'session-a', senderA, 'worker-a');
    reg.setSession('channel_loop', 'session-b', senderB, 'worker-a');

    await reg.lookup('channel_loop')!(msg(7), { sessionId: 'session-b' });

    expect(senderA).not.toHaveBeenCalled();
    expect(senderB).toHaveBeenCalledWith(msg(7));
  });

  // 【補足】セッション限定エントリでも、現在の所有者（worker-b）以外による削除は false を返して無視されること。
  it('keeps session deletion scoped to the current worker owner', async () => {
    const reg = new ClientMcpSenderRegistry();
    const senderA = vi.fn(async () => msg(1));
    const senderB = vi.fn(async () => msg(2));
    reg.setSession('channel_loop', 'session-a', senderA, 'worker-a');
    reg.setSession('channel_loop', 'session-a', senderB, 'worker-b');

    expect(reg.deleteSession('channel_loop', 'session-a', 'worker-a')).toBe(
      false,
    );
    await reg.lookup('channel_loop')!(msg(7), { sessionId: 'session-a' });
    expect(senderB).toHaveBeenCalled();
    expect(reg.deleteSession('channel_loop', 'session-a', 'worker-b')).toBe(
      true,
    );
  });

  // 【補足】セッション限定で予約された名前は、該当セッションの送信関数が無くても、同名のワークスペース全体向け送信関数へ
  // フォールバックしないこと。フォールバックすると別クライアントのマシンにリクエストが届いてしまうため（セキュリティ上の境界）。
  it('never falls back to a global sender for a reserved session server', async () => {
    const reg = new ClientMcpSenderRegistry();
    const globalSender = vi.fn(async () => msg(1));
    reg.set('channel_loop', globalSender, 'browser');
    reg.setSession(
      'channel_loop',
      'session-a',
      vi.fn(async () => msg(2)),
      'worker',
    );

    await expect(
      reg.lookup('channel_loop')!(msg(7), { sessionId: 'session-b' }),
    ).rejects.toThrow(/No session-scoped MCP sender/);
    await expect(reg.lookup('channel_loop')!(msg(8))).rejects.toThrow(
      /requires a session context/,
    );
    expect(globalSender).not.toHaveBeenCalled();
  });
});

// 【補足】ワークスペース全体向け登録（sessionId なし）でのプロバイダーの振る舞い。主に失敗時のロールバックを検証する。
describe('createClientMcpServerProvider', () => {
  // 【補足】子プロセス側が追加をスキップした（例: MCP が無効）場合、例外にしてレジストリの登録を取り消すこと。
  it('rolls back the sender when bridge add is skipped', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ skipped: true, reason: 'disabled' });
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    await expect(
      provider.registerClientMcpServer(
        'srv',
        vi.fn(async () => msg(1)),
      ),
    ).rejects.toThrow(/runtime MCP add skipped: disabled/);

    expect(registry.serverNames()).toEqual([]);
    expect(bridge.removeRuntimeMcpServer).not.toHaveBeenCalled();
  });

  // 【補足】設定ファイルに同名の MCP サーバーがある（shadowedSettings）場合は衝突として拒否し、
  // いったん追加された子プロセス側サーバーも削除し、レジストリも取り消すこと。
  it('removes the runtime server and rolls back the sender when settings are shadowed', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 1, shadowedSettings: true });
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    await expect(
      provider.registerClientMcpServer(
        'srv',
        vi.fn(async () => msg(1)),
      ),
    ).rejects.toThrow(/conflicts with a configured MCP server/);

    expect(bridge.removeRuntimeMcpServer).toHaveBeenCalledWith('srv', 'connA');
    expect(registry.serverNames()).toEqual([]);
  });

  // 【補足】子プロセス側の追加が例外を投げた場合も、レジストリの登録を取り消すこと（削除は不要なので呼ばない）。
  it('rolls back the sender when bridge add throws', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = {
      addRuntimeMcpServer: vi.fn(async () => {
        throw new Error('boom');
      }),
      removeRuntimeMcpServer: vi.fn(async () => ({})),
      addSessionRuntimeMcpServer: vi.fn(async () => {
        throw new Error('boom');
      }),
      removeSessionRuntimeMcpServer: vi.fn(async () => ({})),
    } satisfies ClientMcpBridge;
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    await expect(
      provider.registerClientMcpServer(
        'srv',
        vi.fn(async () => msg(1)),
      ),
    ).rejects.toThrow('boom');

    expect(registry.serverNames()).toEqual([]);
    expect(bridge.removeRuntimeMcpServer).not.toHaveBeenCalled();
  });

  // 【補足】他の接続（connB）が所有するサーバーを connA が登録解除しようとしても、何も消さないこと。
  it('does not unregister a server now owned by another connection', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 1 });
    registry.set(
      'srv',
      vi.fn(async () => msg(2)),
      'connB',
    );
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    await provider.unregisterClientMcpServer('srv');

    expect(registry.serverNames()).toEqual(['srv']);
    expect(bridge.removeRuntimeMcpServer).not.toHaveBeenCalled();
  });
});

// 【補足】セッション限定登録（opts.sessionId あり）でのプロバイダーの振る舞い。
// 他セッションへの漏洩防止、再登録との競合、ロールバック、名前予約の解放を検証する。
describe('createClientMcpServerProvider (session scope)', () => {
  const SESSION = 'session-1';

  // 【補足】セッション限定登録は、そのセッションの子プロセス側にだけ追加され、ワークスペース全体には追加されないこと。
  // また alwaysLoadTools: true でツールを最初から読み込ませること（下の英語コメント参照）。
  it('adds to the one session only, never to the workspace, and eager-loads tools', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 2 });
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    const result = await provider.registerClientMcpServer(
      'local-files',
      vi.fn(async () => msg(1)),
      { sessionId: SESSION },
    );

    expect(result).toEqual({ toolCount: 2 });
    expect(bridge.addRuntimeMcpServer).not.toHaveBeenCalled();
    expect(bridge.addSessionRuntimeMcpServer).toHaveBeenCalledWith(
      SESSION,
      'local-files',
      // alwaysLoadTools: without it the tools sit behind tool_search and the
      // agent has to guess their names before it can use the bridge at all.
      // alwaysLoadTools: これが無いとツールは tool_search（遅延読み込みされたツールの検索）の裏に隠れ、
      // エージェントはツール名を推測しないとブリッジを一切使えない。
      expect.objectContaining({ type: 'sdk', alwaysLoadTools: true }),
      'connA',
    );
    // The workspace-wide name list stays empty — nothing leaked to siblings.
    // ワークスペース全体の名前一覧は空のまま。兄弟セッションには何も漏れていない。
    expect(registry.serverNames()).toEqual([]);
  });

  // 【補足】登録したセッションからの呼び出しだけを送信し、他セッションやセッション文脈なしの呼び出しは例外で拒否すること。
  it('routes the bound session and hard-rejects every other caller', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 1 });
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');
    const sender = vi.fn(async () => msg(1));
    await provider.registerClientMcpServer('local-files', sender, {
      sessionId: SESSION,
    });

    const bound = registry.lookup('local-files');
    expect(bound).toBeTypeOf('function');

    await bound!(msg(7), { sessionId: SESSION });
    expect(sender).toHaveBeenCalledWith('local-files', msg(7));

    // A sibling session — including one created after the registration — must
    // not reach the client's machine through this server.
    // 兄弟セッション（登録後に作られたものも含む）は、このサーバーを通じてクライアントのマシンに到達してはならない。
    await expect(bound!(msg(8), { sessionId: 'session-2' })).rejects.toThrow(
      /No session-scoped MCP sender/,
    );
    // Nor may a caller with no session context at all.
    // セッション文脈をまったく持たない呼び出し元も同様に拒否する。
    await expect(bound!(msg(9))).rejects.toThrow(/requires a session context/);
    expect(sender).toHaveBeenCalledTimes(1);
  });

  // 【補足】競合状態（race condition）の検証。1 回目の登録の子プロセス側追加が遅く、その間に 2 回目の登録が完了した後で
  // 1 回目が失敗した場合、1 回目のロールバックが有効な 2 回目の登録を消してはならない。
  // releaseFirstAdd に resolve/reject を保持しておき、テストから任意のタイミングで 1 回目の追加を失敗させている。
  it('keeps a live re-registration when a stale earlier registration fails late', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 1 });
    let releaseFirstAdd: ((ok: boolean) => void) | undefined;
    let addCalls = 0;
    bridge.addSessionRuntimeMcpServer.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          addCalls += 1;
          if (addCalls === 1) {
            releaseFirstAdd = (ok) =>
              ok ? resolve({ toolCount: 1 }) : reject(new Error('deadline'));
          } else {
            resolve({ toolCount: 1 });
          }
        }),
    );
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    // Register #1 parks inside the (slow) child-side add; the user reconnects
    // and register #2 re-installs the route on the same connection.
    // 登録 #1 は（遅い）子プロセス側の追加の中で止まっている。その間にユーザーが再接続し、
    // 登録 #2 が同じ接続上でルートを張り直す。
    const first = provider.registerClientMcpServer(
      'local-files',
      vi.fn(async () => msg(1)),
      { sessionId: SESSION },
    );
    const secondSender = vi.fn(async () => msg(2));
    await provider.registerClientMcpServer('local-files', secondSender, {
      sessionId: SESSION,
    });

    // The stale add finally rejects; its rollback must not tear down the
    // live second registration.
    // 古い追加がようやく失敗する。そのロールバックが、生きている 2 回目の登録を壊してはならない。
    releaseFirstAdd!(false);
    await expect(first).rejects.toThrow(/deadline/);

    expect(registry.lookup('local-files')).toBeTypeOf('function');
    expect(bridge.removeSessionRuntimeMcpServer).not.toHaveBeenCalled();
  });

  // 【補足】セッション限定の登録解除では、そのセッションの子プロセス側サーバーだけを削除し、ワークスペース側は触らないこと。
  it('removes the session server on scoped unregister', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 1 });
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');
    await provider.registerClientMcpServer(
      'local-files',
      vi.fn(async () => msg(1)),
      {
        sessionId: SESSION,
      },
    );

    await provider.unregisterClientMcpServer('local-files', {
      sessionId: SESSION,
    });

    expect(bridge.removeSessionRuntimeMcpServer).toHaveBeenCalledWith(
      SESSION,
      'local-files',
      'connA',
    );
    expect(bridge.removeRuntimeMcpServer).not.toHaveBeenCalled();
    expect(registry.lookup('local-files')).toBeUndefined();
  });

  // 【補足】他の接続（connB）が登録したセッションルートを connA が解除しようとしても、何もしないこと。
  it('leaves a session route a peer re-registered untouched', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 1 });
    registry.setSession(
      'local-files',
      SESSION,
      vi.fn(async () => msg(2)),
      'connB',
    );
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    await provider.unregisterClientMcpServer('local-files', {
      sessionId: SESSION,
    });

    // connA never owned it: tearing the child server down by name would kill
    // connB's live tools.
    // connA は一度も所有していない。名前だけで子プロセス側サーバーを削除すると、connB の生きているツールを壊してしまう。
    expect(bridge.removeSessionRuntimeMcpServer).not.toHaveBeenCalled();
    expect(registry.lookup('local-files')).toBeTypeOf('function');
  });

  // 【補足】セッション限定でも、追加がスキップされたらレジストリを取り消し、子プロセス側の削除も呼んで後始末すること。
  it('rolls the session sender back when the add is skipped', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ skipped: true, reason: 'disabled' });
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    await expect(
      provider.registerClientMcpServer(
        'local-files',
        vi.fn(async () => msg(1)),
        {
          sessionId: SESSION,
        },
      ),
    ).rejects.toThrow(/runtime MCP add skipped: disabled/);

    expect(registry.lookup('local-files')).toBeUndefined();
    expect(bridge.removeSessionRuntimeMcpServer).toHaveBeenCalledWith(
      SESSION,
      'local-files',
      'connA',
    );
  });

  // 【補足】設定に同名サーバーがある場合も同様にロールバックすること。
  it('rolls the session sender back when settings already define the name', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 1, shadowedSettings: true });
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    await expect(
      provider.registerClientMcpServer(
        'local-files',
        vi.fn(async () => msg(1)),
        {
          sessionId: SESSION,
        },
      ),
    ).rejects.toThrow(/conflicts with a configured MCP server/);

    expect(registry.lookup('local-files')).toBeUndefined();
    expect(bridge.removeSessionRuntimeMcpServer).toHaveBeenCalledWith(
      SESSION,
      'local-files',
      'connA',
    );
  });

  // 【補足】セッション限定登録は名前を「セッション専用」として予約する。最後のセッションエントリが消えたら予約も解放され、
  // 同じ名前をワークスペース全体向けに登録し直せること。
  it('releases the name reservation when the last session entry goes', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 1 });
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    await provider.registerClientMcpServer(
      'local-files',
      vi.fn(async () => msg(1)),
      { sessionId: SESSION },
    );
    await provider.unregisterClientMcpServer('local-files', {
      sessionId: SESSION,
    });

    // The reservation must not outlive the last session entry, or every
    // later workspace-wide registration of the name is acked and then
    // rejected at lookup for the daemon's lifetime.
    // 予約が最後のセッションエントリより長生きしてはならない。さもないと、その名前の以後のワークスペース全体向け登録は
    // 受け付けられた（ack）のに、デーモンが動いている間ずっと lookup 時に拒否されてしまう。
    await expect(
      provider.registerClientMcpServer(
        'local-files',
        vi.fn(async () => msg(2)),
      ),
    ).resolves.toEqual({ toolCount: 1 });
    expect(bridge.addRuntimeMcpServer).toHaveBeenCalled();
    const bound = registry.lookup('local-files');
    expect(bound).toBeTypeOf('function');
    await expect(bound!(msg(3))).resolves.toBeDefined();
  });

  // 【補足】子プロセス側の追加が完了する前に、接続の破棄などでレジストリのエントリが消された場合、
  // 追加完了後に「置き換えられた（superseded）」として失敗させ、追加済みの子プロセス側サーバーを削除すること（残骸を残さない）。
  // `as unknown as T` は型を強制的に変換する二段キャスト（モックの型を元のメソッド型に合わせるため）。
  it('removes the child-side server when the route disappears mid-add', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 1 });
    let resolveAdd: ((value: { toolCount: number }) => void) | undefined;
    bridge.addSessionRuntimeMcpServer = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveAdd = resolve;
        }),
    ) as unknown as typeof bridge.addSessionRuntimeMcpServer;
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    const pending = provider.registerClientMcpServer(
      'local-files',
      vi.fn(async () => msg(1)),
      { sessionId: SESSION },
    );
    await Promise.resolve();
    // dispose() equivalent: the connection teardown deletes the entry while
    // the child-side add is still in flight.
    // dispose() 相当: 子プロセス側の追加がまだ処理中のうちに、接続の後片付けがエントリを削除する。
    registry.deleteSession('local-files', SESSION, 'connA');
    resolveAdd!({ toolCount: 1 });

    await expect(pending).rejects.toThrow(/superseded/);
    expect(bridge.removeSessionRuntimeMcpServer).toHaveBeenCalledWith(
      SESSION,
      'local-files',
      'connA',
    );
  });
});
