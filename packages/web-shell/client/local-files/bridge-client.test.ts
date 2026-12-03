// 【補足】このファイルの役割: bridge-client.ts の LocalFilesBridge（デーモンモード用の
// ローカルフォルダ連携クライアント）とヘルパー関数 buildAcpWsUrl / bearerSubprotocols のテスト。
// ブリッジは 1 本の /acp WebSocket 上で次の手順を踏む状態機械（state machine）:
//   1. ACP の initialize を送り、応答を待つ（phase: connecting）
//   2. mcp_register { server, sessionId } を送り、mcp_registered を待つ（phase: registering）
//   3. 以後、デーモンからの mcp_message をブラウザ側 MCP サーバー（mcp-server.ts）で処理して返す（phase: connected）
// 切断時は指数バックオフで再接続して 1 から登録し直し、register_failed なら ACP 子プロセスを
// 温め直して（rewarm）再試行する。さらに Web Locks API でタブ間の排他（1 つのタブだけがブリッジを持つ）を行う。
// テストでは WebSocket（FakeSocket）、ロック（FakeLocks/DeferringLocks）、待ち時間（delay）、
// rewarm をすべて注入して差し替え、フレームの送受信を手で進めることで状態遷移を決定的に検証する。
// 呼び出し元: useLocalFilesBridge.ts（React フック）がこのブリッジを start()/stop() する。
import { afterEach, describe, expect, it, vi } from 'vitest';

// 【補足】../daemon/availability.js（デーモンが到達可能かを全体で共有する監視機構）のモック。
// vi.mock のファクトリはファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、
// そこから参照する変数は vi.hoisted() で作る必要がある（CLAUDE.md の注意点）。
// enabled=false の既定では findDaemonAvailability が undefined を返し「監視なし」として動く。
// waitUntilAvailable は利用不可の間 Promise を保留し、テストが resume() で再開させる。
const availabilityMock = vi.hoisted(() => ({
  enabled: false,
  available: true,
  resume: undefined as (() => void) | undefined,
  listeners: new Set<() => void>(),
  controller: {
    getSnapshot: () =>
      availabilityMock.available ? 'available' : 'unavailable',
    subscribe: (listener: () => void) => {
      availabilityMock.listeners.add(listener);
      return () => availabilityMock.listeners.delete(listener);
    },
    check: vi.fn(async () => {
      availabilityMock.available = false;
    }),
    waitUntilAvailable: vi.fn((signal: AbortSignal) =>
      availabilityMock.available
        ? Promise.resolve()
        : new Promise<void>((resolve, reject) => {
            availabilityMock.resume = resolve;
            signal.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            });
          }),
    ),
  },
}));
vi.mock('../daemon/availability.js', () => ({
  findDaemonAvailability: () =>
    availabilityMock.enabled ? availabilityMock.controller : undefined,
}));
// 【補足】テスト間でモックの状態が漏れないよう毎回初期化する。
afterEach(() => {
  availabilityMock.enabled = false;
  availabilityMock.available = true;
  availabilityMock.resume = undefined;
  availabilityMock.listeners.clear();
});

import {
  LOCAL_FILES_CLIENT_NAME,
  LOCAL_FILES_LOCK_NAME,
  LocalFilesBridge,
  bearerSubprotocols,
  buildAcpWsUrl,
  type LocalFilesBridgeOptions,
  type LocalFilesBridgeState,
  type LocalFilesRpcServer,
  type LockManagerLike,
  type WebSocketHandlers,
  type WebSocketLike,
} from './bridge-client.js';
import type { JsonRpcRequest, JsonRpcResponse } from './mcp-server.js';
import { LocalFilesMcpServer } from './mcp-server.js';

/** A socket that only does what the test tells it to. （テストが指示したことだけを行うソケット） */
// 【補足】送信フレームを sent に記録し、emitOpen/emit/emitClose で受信イベントをテストから発火できる。
class FakeSocket implements WebSocketLike {
  readonly sent: Array<Record<string, unknown>> = [];
  closeCount = 0;
  private handlers: WebSocketHandlers | undefined;

  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.closeCount += 1;
    // A real socket answers close() with a close event; the bridge must not
    // treat its own teardown as a dropped connection.
    // 本物のソケットは close() に対して close イベントを返す。ブリッジは自分で行った後始末を
    // 「接続が切れた」と扱ってはならない。
    this.handlers?.close(1006, 'closed');
  }

  setHandlers(handlers: WebSocketHandlers): void {
    this.handlers = handlers;
  }

  framesOfType(type: string): Array<Record<string, unknown>> {
    return this.sent.filter((frame) => frame['type'] === type);
  }

  emitOpen(): void {
    this.handlers?.open();
  }

  emit(frame: unknown): void {
    this.handlers?.message(JSON.stringify(frame));
  }

  emitRaw(data: string): void {
    this.handlers?.message(data);
  }

  emitClose(code = 1006, reason = ''): void {
    this.handlers?.close(code, reason);
  }
}

// 【補足】Web Locks API（navigator.locks）の偽物。ifAvailable 相当で、別タブが保持中（contended）
// または既に保持中なら callback を呼ばずに即 undefined を返す（=ロック取得失敗）。
// callback の実行中だけ held=true になり、ロックの保持期間を観察できる。
class FakeLocks implements LockManagerLike {
  held = false;
  requests = 0;
  constructor(private readonly contended = false) {}
  async request(
    name: string,
    _options: { ifAvailable: boolean },
    callback: (lock: unknown) => Promise<void>,
  ): Promise<unknown> {
    this.requests += 1;
    expect(name).toBe(LOCAL_FILES_LOCK_NAME);
    if (this.contended || this.held) return undefined;
    this.held = true;
    try {
      await callback({});
    } finally {
      this.held = false;
    }
    return undefined;
  }
}

/** Models a grant that arrives late: the callback runs only when told to. （ロック付与が遅れて届く状況を再現する。callback はテストが grant() を呼んだときだけ走る） */
class DeferringLocks implements LockManagerLike {
  requested = 0;
  released = false;
  grant: (() => Promise<void>) | undefined;
  async request(
    _name: string,
    _options: { ifAvailable: boolean },
    callback: (lock: unknown) => Promise<void>,
  ): Promise<unknown> {
    this.requested += 1;
    await new Promise<void>((resolve) => {
      this.grant = async () => {
        await callback({});
        this.released = true;
        resolve();
      };
    });
    return undefined;
  }
}

// 【補足】MCP サーバーの代役。受け取ったメッセージを calls に記録し、固定の reply を返す。
function recordingRpc(reply?: JsonRpcResponse): {
  server: LocalFilesRpcServer;
  calls: JsonRpcRequest[];
} {
  const calls: JsonRpcRequest[] = [];
  return {
    calls,
    server: {
      handle: async (message) => {
        calls.push(message);
        return reply;
      },
    },
  };
}

// 【補足】setTimeout(0) を待って、溜まっている Promise の後続処理（マイクロタスク）やタイマーを
// 一通り進めるためのヘルパー。非同期の状態機械を 1 ステップずつ進めるのに多用する。
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

// 【補足】テスト用の組み立て一式。生成されたソケット・状態遷移の履歴・待ち時間の記録などを保持する。
interface Harness {
  bridge: LocalFilesBridge;
  sockets: FakeSocket[];
  states: LocalFilesBridgeState[];
  rewarmCalls: number;
  delays: number[];
  rpc: ReturnType<typeof recordingRpc>;
  locks: FakeLocks;
  running: Promise<void>;
}

// 【補足】依存をすべて偽物にしたブリッジを生成し、即座に start() する。
// delay は実際には待たずに ms を記録するだけなので、バックオフ時間を検証できる。
// rewarmCalls は getter にして、テストが参照した時点の最新値を返すようにしている。
function harness(overrides: Partial<LocalFilesBridgeOptions> = {}): Harness {
  const sockets: FakeSocket[] = [];
  const states: LocalFilesBridgeState[] = [];
  const delays: number[] = [];
  let rewarmCalls = 0;
  const rpc = recordingRpc();
  const locks = new FakeLocks();
  const bridge = new LocalFilesBridge({
    baseUrl: 'https://daemon.example/',
    sessionId: 'session-1',
    server: rpc.server,
    openSocket: (url, protocols) => {
      const socket = new FakeSocket(url, protocols);
      sockets.push(socket);
      return socket;
    },
    rewarm: async () => {
      rewarmCalls += 1;
    },
    delay: async (ms) => {
      delays.push(ms);
    },
    locks,
    onState: (state) => states.push(state),
    ...overrides,
  });
  const running = bridge.start();
  return {
    bridge,
    sockets,
    states,
    get rewarmCalls() {
      return rewarmCalls;
    },
    delays,
    rpc,
    locks,
    running,
  } as Harness;
}

/** Drive the handshake through to a connected bridge. （ハンドシェイクを connected まで進める） */
// 【補足】open → initialize の応答 → mcp_registered の順にイベントを発火する。
async function connect(h: Harness, toolCount = 4): Promise<FakeSocket> {
  await flush();
  const socket = h.sockets[h.sockets.length - 1]!;
  socket.emitOpen();
  await flush();
  socket.emit({ jsonrpc: '2.0', id: 'local-files-acp-initialize', result: {} });
  await flush();
  socket.emit({ type: 'mcp_registered', server: 'local-files', toolCount });
  await flush();
  return socket;
}

function lastPhase(h: Harness): LocalFilesBridgeState['phase'] {
  return h.states[h.states.length - 1]!.phase;
}

// 【補足】http(s) のベース URL を ws(s)://…/acp に変換する関数。ベースパス配下の配備にも対応する。
describe('buildAcpWsUrl', () => {
  it('swaps the scheme and keeps a base path', () => {
    expect(buildAcpWsUrl('https://daemon.example/')).toBe(
      'wss://daemon.example/acp',
    );
    expect(buildAcpWsUrl('http://127.0.0.1:4170')).toBe(
      'ws://127.0.0.1:4170/acp',
    );
    expect(buildAcpWsUrl('https://daemon.example/qwen/')).toBe(
      'wss://daemon.example/qwen/acp',
    );
  });

  // 【補足】プライマリ以外のワークスペースは /workspaces/<id または URL エンコードした cwd>/acp に接続する。
  it('qualifies the route for a non-primary workspace', () => {
    expect(
      buildAcpWsUrl('https://daemon.example/', { kind: 'id', value: 'ws-1' }),
    ).toBe('wss://daemon.example/workspaces/ws-1/acp');
    expect(
      buildAcpWsUrl('http://127.0.0.1:4170', {
        kind: 'cwd',
        value: '/repo/second space',
      }),
    ).toBe('ws://127.0.0.1:4170/workspaces/%2Frepo%2Fsecond%20space/acp');
  });
});

// 【補足】ブラウザの WebSocket はヘッダーを付けられないため、認証トークンをサブプロトコル
// （Sec-WebSocket-Protocol）に載せる。値に使えない + / = を避けて base64url でエンコードする。
describe('bearerSubprotocols', () => {
  it('offers nothing when the daemon has no token', () => {
    expect(bearerSubprotocols(undefined)).toEqual([]);
  });

  it('offers the marker plus a base64url bearer the daemon can decode', () => {
    const protocols = bearerSubprotocols('sek+ret/token=');
    expect(protocols[0]).toBe('qwen-ws');
    const encoded = protocols[1]!.slice('qwen-bearer.'.length);
    expect(encoded).not.toMatch(/[+/=]/);
    const padded = encoded.replace(/-/g, '+').replace(/_/g, '/');
    expect(atob(padded)).toBe('sek+ret/token=');
  });
});

describe('LocalFilesBridge handshake', () => {
  it('connects, initializes as a non-extension client and registers against the session', async () => {
    const h = harness({ token: 'abc123' });
    const socket = await connect(h);

    expect(socket.url).toBe('wss://daemon.example/acp');
    expect(socket.protocols[0]).toBe('qwen-ws');
    expect(socket.protocols).toHaveLength(2);

    const initialize = socket.sent[0]!;
    expect(initialize['method']).toBe('initialize');
    expect(initialize['params']).toEqual({
      clientInfo: { name: LOCAL_FILES_CLIENT_NAME, version: '1.0.0' },
    });

    // The sessionId is what keeps these tools out of sibling sessions.
    // sessionId があるからこそ、これらのツールが同じデーモンの他セッションに見えない。
    expect(socket.framesOfType('mcp_register')).toEqual([
      { type: 'mcp_register', server: 'local-files', sessionId: 'session-1' },
    ]);
    expect(lastPhase(h)).toBe('connected');
    expect(h.states.at(-1)).toEqual({ phase: 'connected', toolCount: 4 });

    h.bridge.stop();
    await h.running;
  });

  it('targets the workspace-qualified mount when a selector is given', async () => {
    const h = harness({
      workspaceSelector: { kind: 'id', value: 'ws-2' },
    });
    await flush();
    expect(h.sockets[0]!.url).toBe('wss://daemon.example/workspaces/ws-2/acp');
    h.bridge.stop();
    await h.running;
  });

  // 【補足】同じソケット上で他のサーバー（例: Chrome 拡張のツール）の登録完了通知が来ても無視する。
  it('ignores a registration ack for some other server', async () => {
    const h = harness();
    await flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await flush();
    socket.emit({
      type: 'mcp_registered',
      server: 'chrome-tools',
      toolCount: 9,
    });
    await flush();
    expect(lastPhase(h)).toBe('registering');
    h.bridge.stop();
    await h.running;
  });

  it('fails with a reason when the ACP initialize is refused', async () => {
    const h = harness();
    await flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      error: { message: 'unsupported protocol' },
    });
    await flush();
    expect(h.states.at(-1)).toEqual({
      phase: 'failed',
      code: 'acp_initialize_failed',
      message: 'unsupported protocol',
    });
    expect(socket.closeCount).toBe(1);
    await h.running;
  });

  // 【補足】initializeTimeoutMs: 0 で即タイムアウトさせ、再接続（2 本目のソケット）と待ち時間を確認する。
  it('reconnects when the initialize never answers', async () => {
    const h = harness({ initializeTimeoutMs: 0, reconnectBaseDelayMs: 10 });
    await flush();
    h.sockets[0]!.emitOpen();
    await flush();
    await flush();
    expect(h.sockets).toHaveLength(2);
    expect(h.delays[0]).toBe(10);
    h.bridge.stop();
    await h.running;
  });

  it('closes the socket it gives up on instead of leaking it under the replacement', async () => {
    const h = harness({ initializeTimeoutMs: 0, reconnectBaseDelayMs: 10 });
    await flush();
    const first = h.sockets[0]!;
    first.emitOpen();
    await flush();
    await flush();

    expect(h.sockets).toHaveLength(2);
    // The regression this pins: the timed-out socket stayed open while the
    // bridge moved on to a replacement.
    // このテストが固定する回帰: タイムアウトしたソケットが開いたまま、ブリッジが代わりのソケットへ移っていた。
    expect(first.closeCount).toBe(1);
    // Its close event must not also be handled as a second drop.
    // その close イベントを 2 回目の切断として処理してもいけない（待ちが 1 回だけであること）。
    expect(h.delays).toEqual([10]);
    h.bridge.stop();
    await h.running;
  });

  it('fails without opening a socket when the socket factory throws', async () => {
    const h = harness({
      openSocket: () => {
        throw new Error('blocked by policy');
      },
    });
    await flush();
    expect(h.sockets).toHaveLength(0);
    expect(h.states.at(-1)).toEqual({
      phase: 'failed',
      code: 'socket_open_failed',
      message: 'blocked by policy',
    });
    await h.running;
  });
});

describe('LocalFilesBridge registration retries', () => {
  // 【補足】register_failed は「生きた ACP チャネルが無い」ことを意味する。rewarm してから再登録する。
  it('re-warms the ACP child and retries a register_failed', async () => {
    const h = harness();
    await flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await flush();
    expect(socket.framesOfType('mcp_register')).toHaveLength(1);

    // The daemon answers this when the ACP child is cold or was reaped.
    // ACP 子プロセスが未起動（cold）か回収（reap）された後だと、デーモンはこれを返す。
    socket.emit({
      type: 'mcp_error',
      code: 'register_failed',
      message: 'No live ACP channel for runtime MCP add: local-files',
    });
    await flush();

    expect(h.rewarmCalls).toBe(1);
    expect(socket.framesOfType('mcp_register')).toHaveLength(2);

    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await flush();
    expect(lastPhase(h)).toBe('connected');
    h.bridge.stop();
    await h.running;
  });

  // 【補足】登録タイムアウト → rewarm 待ちの間に、遅れて登録完了通知が届くレース条件の検証。
  it('does not re-register when the ack lands while rewarm is in flight', async () => {
    let rewarmStarted = 0;
    let resolveRewarm: (() => void) | undefined;
    const h = harness({
      registerTimeoutMs: 0,
      rewarm: () => {
        rewarmStarted += 1;
        return new Promise<void>((resolve) => {
          resolveRewarm = resolve;
        });
      },
    });
    await flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    await flush();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await flush();
    expect(socket.framesOfType('mcp_register')).toHaveLength(1);

    // The register timeout fires and parks inside the rewarm await.
    // 登録タイムアウトが発火し、rewarm の await の中で止まる。
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(rewarmStarted).toBe(1);

    // The late ack arrives while rewarm is still pending.
    // rewarm がまだ保留中のうちに、遅れた ack（登録完了通知）が届く。
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await flush();
    resolveRewarm!();
    await flush();

    // A duplicate register would be answered already_registered and fail the
    // bridge terminally.
    // 重複した register は already_registered と返され、ブリッジが恒久的に失敗してしまう。
    expect(socket.framesOfType('mcp_register')).toHaveLength(1);
    expect(lastPhase(h)).toBe('connected');
    h.bridge.stop();
    await h.running;
  });

  it('gives up after the attempt budget and keeps the failure as the final state', async () => {
    const h = harness({ maxRegisterAttempts: 2 });
    await flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await flush();
    for (let i = 0; i < 2; i++) {
      socket.emit({
        type: 'mcp_error',
        code: 'register_failed',
        message: 'No live ACP channel',
      });
      await flush();
    }

    // The regression this pins: teardown must not overwrite the reason with
    // 'stopped', or the UI shows "disconnected" instead of why.
    // このテストが固定する回帰: 後始末で理由を 'stopped' に上書きしてはならない。
    // さもないと UI は理由ではなく「切断」と表示してしまう。
    expect(h.states.at(-1)).toEqual({
      phase: 'failed',
      code: 'register_failed',
      message: 'No live ACP channel after 2 attempt(s)',
    });
    expect(h.bridge.getState().phase).toBe('failed');
    expect(socket.closeCount).toBe(1);
    expect(h.sockets).toHaveLength(1);
    await h.running;
  });

  // 【補足】invalid_session_id のように再試行しても直らないエラーは rewarm せずに即 failed。
  it('fails immediately on a non-retryable mcp_error', async () => {
    const h = harness();
    await flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await flush();
    socket.emit({
      type: 'mcp_error',
      code: 'invalid_session_id',
      message: '`sessionId` must be a non-empty string when provided',
    });
    await flush();
    expect(h.states.at(-1)).toMatchObject({
      phase: 'failed',
      code: 'invalid_session_id',
    });
    expect(h.rewarmCalls).toBe(0);
    await h.running;
  });
});

describe('LocalFilesBridge RPC routing', () => {
  // 【補足】本物の LocalFilesMcpServer を使った結合的なテスト。応答フレームの id はリクエストフレームの
  // id（'cmcp-5'）を、payload 内の id は JSON-RPC の id（5）をそれぞれ引き継ぐことを確認する。
  it('answers a daemon tools/list through the MCP server and correlates the frame id', async () => {
    const directory = {
      name: 'ai_coding',
      list: async () => ({ entries: [], truncated: false, limit: 500 }),
      read: async (path: string) => ({
        path,
        content: '',
        totalLines: 0,
        returnedLines: 0,
        truncated: false,
      }),
      write: async (path: string, content: string) => ({
        path,
        bytes: content.length,
        created: true,
      }),
      search: async (pattern: string) => ({
        pattern,
        hits: [],
        filesScanned: 0,
        bytesScanned: 0,
        filesSkipped: 0,
        dirsScanned: 0,
        truncated: false,
        truncatedBy: null,
      }),
    };
    const h = harness({ server: new LocalFilesMcpServer(directory) });
    const socket = await connect(h);

    socket.emit({
      type: 'mcp_message',
      id: 'cmcp-5',
      server: 'local-files',
      payload: { jsonrpc: '2.0', id: 5, method: 'tools/list' },
    });
    await flush();

    const replies = socket.framesOfType('mcp_message');
    expect(replies).toHaveLength(1);
    expect(replies[0]!['id']).toBe('cmcp-5');
    expect(replies[0]!['server']).toBe('local-files');
    const payload = replies[0]!['payload'] as JsonRpcResponse;
    expect(payload.id).toBe(5);
    const tools = (payload.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((tool) => tool.name)).toEqual([
      'list_directory',
      'read_file',
      'write_file',
      'search_files',
    ]);

    h.bridge.stop();
    await h.running;
  });

  it('never replies to a notification', async () => {
    const h = harness();
    const socket = await connect(h);
    socket.emit({
      type: 'mcp_message',
      id: 'cmcp-2',
      server: 'local-files',
      payload: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    await flush();
    expect(socket.framesOfType('mcp_message')).toHaveLength(0);
    h.bridge.stop();
    await h.running;
  });

  // 【補足】宛先 server が自分（local-files）でないフレームは処理も返信もしない。
  it('ignores an RPC frame addressed to a server it does not host', async () => {
    const h = harness();
    const socket = await connect(h);
    socket.emit({
      type: 'mcp_message',
      id: 'cmcp-3',
      server: 'some-other-client-server',
      payload: { jsonrpc: '2.0', id: 3, method: 'tools/list' },
    });
    await flush();
    expect(socket.framesOfType('mcp_message')).toHaveLength(0);
    expect(h.rpc.calls).toHaveLength(0);
    h.bridge.stop();
    await h.running;
  });

  // 【補足】MCP サーバーが例外を投げても無応答にせず -32603（内部エラー）を返す。無応答だとデーモン側が待ち続ける。
  it('turns a throwing RPC server into a JSON-RPC error instead of dropping the frame', async () => {
    const h = harness({
      server: {
        handle: async () => {
          throw new Error('server exploded');
        },
      },
    });
    const socket = await connect(h);
    socket.emit({
      type: 'mcp_message',
      id: 'cmcp-9',
      server: 'local-files',
      payload: { jsonrpc: '2.0', id: 9, method: 'tools/list' },
    });
    await flush();
    const replies = socket.framesOfType('mcp_message');
    expect(replies).toHaveLength(1);
    expect((replies[0]!['payload'] as JsonRpcResponse).error?.code).toBe(
      -32603,
    );
    h.bridge.stop();
    await h.running;
  });

  it('ignores malformed frames and unrelated ACP traffic', async () => {
    const h = harness();
    const socket = await connect(h);
    socket.emitRaw('not json at all');
    socket.emit({ jsonrpc: '2.0', method: 'session/update', params: {} });
    socket.emit({ type: 'mcp_message', server: 'local-files' }); // no id （id なし）
    await flush();
    expect(lastPhase(h)).toBe('connected');
    expect(socket.framesOfType('mcp_message')).toHaveLength(0);
    h.bridge.stop();
    await h.running;
  });
});

describe('LocalFilesBridge reconnection', () => {
  // 【補足】ここからは availability 監視を有効にしたケース。デーモン全体が停止中と分かっている間は
  // 再接続の試行回数（budget）を消費せずに待機（park）し、復帰したら 1 回だけ再接続する。
  it('parks on shared outage without spending its reconnect budget and resumes once', async () => {
    availabilityMock.enabled = true;
    const h = harness({ maxReconnectAttempts: 0 });
    const first = await connect(h);
    first.emitClose(1006, 'daemon stopped');
    await flush();
    expect(h.sockets).toHaveLength(1);
    expect(h.delays).toEqual([]);
    expect(lastPhase(h)).toBe('reconnecting');
    availabilityMock.available = true;
    availabilityMock.resume?.();
    await flush();
    expect(h.sockets).toHaveLength(2);
    h.bridge.stop();
    await h.running;
  });

  // 【補足】監視が「利用不可」を通知したら、接続中のソケットを自分から閉じて待機に入る。
  it('closes the live socket when the daemon becomes unavailable', async () => {
    availabilityMock.enabled = true;
    const h = harness();
    const first = await connect(h);
    availabilityMock.available = false;
    for (const listener of availabilityMock.listeners) listener();
    await flush();
    expect(first.closeCount).toBe(1);
    expect(lastPhase(h)).toBe('reconnecting');
    expect(h.delays).toEqual([]);
    h.bridge.stop();
    await h.running;
  });

  // 【補足】待機が解除された後も、ソケットを開く直前に利用可否を再確認する。
  it('rechecks availability after a resolved wait before opening a socket', async () => {
    availabilityMock.enabled = true;
    const h = harness();
    availabilityMock.available = false;
    await flush();
    expect(h.sockets).toHaveLength(0);
    availabilityMock.available = true;
    availabilityMock.resume?.();
    await flush();
    expect(h.sockets).toHaveLength(1);
    h.bridge.stop();
    await h.running;
  });

  it('cancels a parked reconnect when stopped', async () => {
    availabilityMock.enabled = true;
    availabilityMock.available = false;
    const h = harness();
    await flush();
    expect(lastPhase(h)).toBe('connecting');
    expect(h.sockets).toHaveLength(0);
    h.bridge.stop();
    await h.running;
    availabilityMock.available = true;
    availabilityMock.resume?.();
    await flush();
    expect(h.sockets).toHaveLength(0);
  });
  // 【補足】指数バックオフ: 1 回目 500ms → 2 回目 1000ms と倍になることも確認する。
  it('reconnects with backoff and registers again on the new socket', async () => {
    const h = harness({ reconnectBaseDelayMs: 500 });
    const first = await connect(h);

    first.emitClose(1006, 'daemon restarted');
    await flush();

    expect(h.delays[0]).toBe(500);
    expect(h.sockets).toHaveLength(2);
    const second = h.sockets[1]!;
    expect(second.framesOfType('mcp_register')).toHaveLength(0);

    second.emitOpen();
    await flush();
    // The daemon dropped the server when the old socket closed, so the new one
    // must run the whole handshake again — including the session binding.
    // 古いソケットが閉じた時点でデーモンはサーバー登録を削除しているので、新しいソケットでは
    // セッションへの紐付けも含めてハンドシェイク全体をやり直さなければならない。
    expect(second.sent[0]!['method']).toBe('initialize');
    second.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await flush();
    expect(second.framesOfType('mcp_register')).toEqual([
      { type: 'mcp_register', server: 'local-files', sessionId: 'session-1' },
    ]);

    second.emitClose(1006, '');
    await flush();
    expect(h.delays[1]).toBe(1000);

    h.bridge.stop();
    await h.running;
  });

  it('stops retrying once the reconnect budget is spent', async () => {
    const h = harness({ maxReconnectAttempts: 1, reconnectBaseDelayMs: 1 });
    await flush();
    h.sockets[0]!.emitOpen();
    h.sockets[0]!.emitClose(1006, 'gone');
    await flush();
    expect(h.sockets).toHaveLength(2);
    h.sockets[1]!.emitClose(1006, 'gone again');
    await flush();

    expect(h.states.at(-1)).toMatchObject({
      phase: 'failed',
      code: 'disconnected',
    });
    expect(String(h.states.at(-1)!.phase)).toBe('failed');
    expect(h.sockets).toHaveLength(2);
    await h.running;
  });

  it('escalates and gives up on a daemon that accepts sockets but never registers', async () => {
    // The flapping case: `open` alone must NOT reset the streak, or this loop
    // would retry at the base delay forever and never reach the budget.
    // 接続しては切れる（flapping）ケース: open だけで連続失敗回数をリセットしてはならない。
    // リセットすると基本待ち時間で永遠に再試行し、上限に到達しない。
    // 【補足】リセットは登録完了（connected）まで到達したときだけ行う想定。
    const h = harness({ maxReconnectAttempts: 2, reconnectBaseDelayMs: 100 });
    for (let i = 0; i < 3; i++) {
      await flush();
      const socket = h.sockets[i]!;
      socket.emitOpen();
      socket.emitClose(1006, 'flapping');
      await flush();
    }
    expect(h.delays).toEqual([100, 200]);
    expect(h.states.at(-1)).toMatchObject({
      phase: 'failed',
      code: 'disconnected',
    });
    expect(h.sockets).toHaveLength(3);
    await h.running;
  });

  it('survives a rate_limited shed frame while connected', async () => {
    const h = harness();
    const socket = await connect(h);
    // The daemon sheds one frame to keep service up; the connection and the
    // registration stay live, so the bridge must not terminate.
    // デーモンはサービス維持のためフレームを 1 つ捨てた（shed）だけ。接続も登録も生きているので、
    // ブリッジは終了してはならない。
    socket.emit({
      type: 'mcp_error',
      code: 'rate_limited',
      message: 'Rate limit exceeded',
    });
    await flush();
    expect(lastPhase(h)).toBe('connected');
    expect(socket.closeCount).toBe(0);
    h.bridge.stop();
    await h.running;
  });

  // 【補足】登録中に rate_limited が来た場合は register_failed と同様に再試行の対象にする。
  it('joins the retry budget when rate_limited arrives while registering', async () => {
    const h = harness();
    await flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    await flush();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await flush();
    expect(socket.framesOfType('mcp_register')).toHaveLength(1);
    socket.emit({
      type: 'mcp_error',
      code: 'rate_limited',
      message: 'Rate limit exceeded',
    });
    await flush();
    expect(h.rewarmCalls).toBe(1);
    expect(socket.framesOfType('mcp_register')).toHaveLength(2);
    expect(lastPhase(h)).toBe('registering');
    h.bridge.stop();
    await h.running;
  });

  it('keeps a single retry continuation in flight per logical failure', async () => {
    let resolveRewarm: (() => void) | undefined;
    let rewarmCalls = 0;
    const h = harness({
      registerTimeoutMs: 0,
      rewarm: () => {
        rewarmCalls += 1;
        return new Promise<void>((resolve) => {
          resolveRewarm = resolve;
        });
      },
    });
    await flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    await flush();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await flush();
    expect(socket.framesOfType('mcp_register')).toHaveLength(1);
    // The timeout fires and parks the first continuation in rewarm; a late
    // register_failed for attempt 1 must not spawn a second concurrent one.
    // タイムアウトが発火して最初の継続処理が rewarm 中で止まる。1 回目の試行に対する遅れた
    // register_failed が、並行する 2 つ目の継続処理を生んではならない。
    await new Promise((resolve) => setTimeout(resolve, 5));
    socket.emit({
      type: 'mcp_error',
      code: 'register_failed',
      message: 'late failure',
    });
    await flush();
    expect(rewarmCalls).toBe(1);
    resolveRewarm!();
    await flush();
    expect(socket.framesOfType('mcp_register')).toHaveLength(2);
    h.bridge.stop();
    await h.running;
  });

  it('treats already_registered as benign and waits out the in-flight add', async () => {
    const h = harness();
    await flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    await flush();
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await flush();
    expect(socket.framesOfType('mcp_register')).toHaveLength(1);
    // The daemon's add for our own earlier frame can outlive our register
    // timeout by an order of magnitude; its duplicate rejection must not be
    // terminal.
    // 自分が以前に送ったフレームに対するデーモンの追加処理は、登録タイムアウトより 1 桁長く
    // かかることがある。その重複拒否（already_registered）を致命的扱いしてはならない。
    socket.emit({
      type: 'mcp_error',
      code: 'already_registered',
      message: 'duplicate',
    });
    await flush();
    expect(lastPhase(h)).toBe('registering');
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await flush();
    expect(lastPhase(h)).toBe('connected');
    h.bridge.stop();
    await h.running;
  });

  it('abandons a retry whose socket dropped during rewarm', async () => {
    let resolveRewarm: (() => void) | undefined;
    const h = harness({
      registerTimeoutMs: 0,
      rewarm: () =>
        new Promise<void>((resolve) => {
          resolveRewarm = resolve;
        }),
    });
    await flush();
    const first = h.sockets[0]!;
    first.emitOpen();
    await flush();
    first.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await flush();
    expect(first.framesOfType('mcp_register')).toHaveLength(1);
    // The register timeout fires and the continuation parks in rewarm.
    // 登録タイムアウトが発火し、継続処理が rewarm で止まる。
    await new Promise((resolve) => setTimeout(resolve, 5));
    // The socket drops while rewarm is pending; the replacement connects.
    // rewarm 保留中にソケットが切れ、代わりのソケットが接続する。
    first.emitClose(1006, 'dropped');
    await flush();
    const second = h.sockets[1]!;
    second.emitOpen();
    await flush();
    resolveRewarm!();
    await flush();
    // The abandoned continuation must not register on the replacement before
    // its initialize reply.
    // 見捨てられた継続処理が、代わりのソケットで initialize の応答前に登録してはならない。
    expect(second.framesOfType('mcp_register')).toHaveLength(0);
    h.bridge.stop();
    await h.running;
  });
});

describe('LocalFilesBridge stop', () => {
  it('closes the socket and does not treat its own teardown as a drop', async () => {
    const h = harness();
    await connect(h);
    h.bridge.stop();
    await h.running;

    expect(h.sockets[0]!.closeCount).toBe(1);
    expect(h.sockets).toHaveLength(1);
    expect(h.states.at(-1)).toEqual({ phase: 'stopped' });
  });

  it('ignores a recycled socket close that lands after the replacement connects', async () => {
    const h = harness({ initializeTimeoutMs: 0 });
    await flush();
    const first = h.sockets[0]!;
    first.emitOpen();
    await flush();
    // The initialize timeout recycles socket 0 and reconnects.
    // initialize のタイムアウトがソケット 0 を破棄し、再接続する。
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(h.sockets).toHaveLength(2);
    const second = h.sockets[1]!;
    second.emitOpen();
    // Delivered synchronously: with a zero initialize timeout any flush in
    // between would recycle this socket too.
    // 同期的に届ける: initialize タイムアウトが 0 なので、間に flush を挟むとこのソケットも破棄されてしまう。
    second.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    second.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await flush();
    expect(lastPhase(h)).toBe('connected');

    // The daemon's uninitialized-socket timer closes the recycled socket late;
    // it must not detach the healthy replacement.
    // 未初期化ソケット用のデーモン側タイマーが、破棄済みソケットを遅れて閉じる。
    // それが健全な代わりのソケットを切り離してはならない。
    first.emitClose(1006, 'uninitialized');
    await flush();
    expect(h.sockets).toHaveLength(2);
    expect(lastPhase(h)).toBe('connected');
    expect(second.closeCount).toBe(0);
    h.bridge.stop();
    await h.running;
  });

  // 【補足】ツール実行中に stop() された場合、後から完了した応答は送らずに捨てる。
  it('drops a tool reply whose disconnect landed while the tool ran', async () => {
    let resolveHandle: ((reply: JsonRpcResponse) => void) | undefined;
    const deferred: LocalFilesRpcServer = {
      handle: () =>
        new Promise<JsonRpcResponse>((resolve) => {
          resolveHandle = resolve;
        }),
    };
    const h = harness({ server: deferred });
    const socket = await connect(h);
    socket.emit({
      type: 'mcp_message',
      id: 'frame-1',
      server: 'local-files',
      payload: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: {} },
    });
    await flush();
    h.bridge.stop();
    await flush();
    resolveHandle!({ jsonrpc: '2.0', id: 7, result: { content: [] } });
    await flush();
    expect(socket.framesOfType('mcp_message')).toHaveLength(0);
    await h.running;
  });

  it('drops a tool reply whose socket was replaced while the tool ran', async () => {
    let resolveHandle: ((reply: JsonRpcResponse) => void) | undefined;
    const deferred: LocalFilesRpcServer = {
      handle: () =>
        new Promise<JsonRpcResponse>((resolve) => {
          resolveHandle = resolve;
        }),
    };
    const h = harness({ server: deferred });
    const first = await connect(h);
    first.emit({
      type: 'mcp_message',
      id: 'frame-1',
      server: 'local-files',
      payload: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: {} },
    });
    await flush();
    // The connection drops and a replacement connects while the tool runs.
    // ツール実行中に接続が切れ、代わりの接続ができる。
    first.emitClose(1006, 'dropped');
    await flush();
    const second = h.sockets[1]!;
    second.emitOpen();
    await flush();
    resolveHandle!({ jsonrpc: '2.0', id: 7, result: { content: [] } });
    await flush();
    // The reply belongs to the dead connection: answering on the replacement
    // would mix two connections' traffic.
    // この応答は死んだ接続のもの。代わりの接続で返すと 2 つの接続の通信が混ざってしまう。
    expect(second.framesOfType('mcp_message')).toHaveLength(0);
    expect(first.framesOfType('mcp_message')).toHaveLength(0);
    h.bridge.stop();
    await h.running;
  });

  it('is idempotent', async () => {
    const h = harness();
    await connect(h);
    h.bridge.stop();
    h.bridge.stop();
    await h.running;
    expect(h.sockets[0]!.closeCount).toBe(1);
  });

  it('ignores a second start() instead of running two loops', async () => {
    const h = harness();
    // What a re-run React effect would do: a second loop would overwrite
    // releaseRun and orphan the first promise.
    // React の effect が再実行されるとこうなる: 2 つ目のループが走ると releaseRun を上書きし、
    // 最初の Promise が宙に浮いてしまう。
    const second = h.bridge.start();
    await connect(h);
    expect(h.sockets).toHaveLength(1);

    h.bridge.stop();
    await Promise.all([h.running, second]);
    expect(h.sockets).toHaveLength(1);
    expect(h.states.at(-1)).toEqual({ phase: 'stopped' });
  });

  // 【補足】stop() でタブ間ロックを解放し、別タブがブリッジを引き継げるようにする。
  it('releases the cross-tab lock so another tab can take over', async () => {
    const h = harness();
    await connect(h);
    expect(h.locks.held).toBe(true);
    h.bridge.stop();
    await h.running;
    expect(h.locks.held).toBe(false);
  });

  it('drops frames delivered after stop() instead of reviving state', async () => {
    const h = harness();
    const socket = await connect(h);
    expect(lastPhase(h)).toBe('connected');

    h.bridge.stop();
    expect(lastPhase(h)).toBe('stopped');

    // A ghost ack from the close handshake must not overwrite the state a
    // replacement bridge (or the disconnect itself) just set.
    // close ハンドシェイク中に届いた亡霊の ack が、代わりのブリッジ（または切断処理自体）が
    // 設定したばかりの状態を上書きしてはならない。
    socket.emit({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    await flush();
    expect(lastPhase(h)).toBe('stopped');
    await h.running;
  });
});

// 【補足】同じフォルダ連携を複数タブで同時に提供すると、デーモン側の登録が奪い合いになる。
// そのため Web Locks で 1 タブだけがブリッジを持ち、他タブは held-elsewhere になる。
describe('LocalFilesBridge cross-tab ownership', () => {
  it('does not open a socket when another tab holds the bridge', async () => {
    const locks = new FakeLocks(true);
    const states: LocalFilesBridgeState[] = [];
    const rpc = recordingRpc();
    const sockets: FakeSocket[] = [];
    const bridge = new LocalFilesBridge({
      baseUrl: 'https://daemon.example/',
      sessionId: 'session-1',
      server: rpc.server,
      locks,
      delay: async () => {},
      openSocket: (url, protocols) => {
        const socket = new FakeSocket(url, protocols);
        sockets.push(socket);
        return socket;
      },
      onState: (state) => states.push(state),
    });

    await bridge.start();

    expect(sockets).toHaveLength(0);
    expect(states.at(-1)).toEqual({ phase: 'held-elsewhere' });
    // Retried a few times: a same-tab replacement's release can still be
    // settling when the first attempt lands.
    // 数回再試行する: 同じタブ内での置き換え時は、前のブリッジのロック解放がまだ完了していない
    // うちに最初の試行が来ることがあるため。
    expect(locks.requests).toBe(3);
  });

  it('reports start_failed with the rejection message when the lock request rejects', async () => {
    const locks: LockManagerLike = {
      request: async () => {
        throw new DOMException('blocked by policy', 'SecurityError');
      },
    };
    const h = harness({ locks });
    await flush();
    // The reason must survive to the UI: a sandboxed iframe user otherwise
    // sees a bare "Failed" with no hint that the frame policy blocked it.
    // 理由は UI まで届かなければならない。さもないとサンドボックス化された iframe のユーザーは、
    // フレームのポリシーでブロックされたことが分からず、ただの「失敗」を見ることになる。
    expect(h.states.at(-1)).toEqual({
      phase: 'failed',
      code: 'start_failed',
      message: 'blocked by policy',
    });
    await h.running;
  });

  it('keeps stopped as the final state when stop lands before the rejection', async () => {
    let rejectRequest: ((reason: unknown) => void) | undefined;
    const locks: LockManagerLike = {
      request: async () => {
        await new Promise<void>((_resolve, reject) => {
          rejectRequest = reject;
        });
      },
    };
    const h = harness({ locks });
    await flush();
    h.bridge.stop();
    await flush();
    rejectRequest!(new DOMException('blocked by policy', 'SecurityError'));
    await flush();
    await h.running;
    // A disconnect must not be overwritten by a rejection that was still
    // in flight when the user left.
    // ユーザーが離れたときにまだ処理中だった拒否で、切断（stopped）を上書きしてはならない。
    expect(h.states.at(-1)).toEqual({ phase: 'stopped' });
  });

  // 【補足】1 回目のロック取得失敗だけで「他タブが所有」と決めつけず、再試行で取得できれば接続する。
  it('retries a declined lock before concluding another tab owns it', async () => {
    let declineLeft = 1;
    const locks: LockManagerLike = {
      request: async (_name, _options, callback) => {
        if (declineLeft > 0) {
          declineLeft -= 1;
          return undefined;
        }
        await callback({});
        return undefined;
      },
    };
    const h = harness({ locks });
    await flush();
    expect(h.sockets).toHaveLength(1);
    expect(lastPhase(h)).not.toBe('held-elsewhere');
    h.bridge.stop();
    await h.running;
  });

  it('releases the lock when stop() lands before the grant arrives', async () => {
    const locks = new DeferringLocks();
    const h = harness({ locks });
    await flush();
    expect(locks.requested).toBe(1);
    expect(locks.grant).not.toBeUndefined();

    h.bridge.stop();
    await flush();
    await locks.grant!();
    await h.running;

    // The callback returned without starting a run, so the lock settled and
    // no socket was ever opened.
    // callback は実行を始めずに戻ったので、ロックは確定（解放）され、ソケットは一度も開かれていない。
    expect(locks.released).toBe(true);
    expect(h.sockets).toHaveLength(0);
    expect(lastPhase(h)).toBe('stopped');
  });

  // 【補足】Web Locks API が無い環境（locks: null）でも排他なしで動作する。
  it('runs without a lock manager at all', async () => {
    const h = harness({ locks: null });
    const socket = await connect(h);
    expect(lastPhase(h)).toBe('connected');
    expect(socket.framesOfType('mcp_register')).toHaveLength(1);
    h.bridge.stop();
    await h.running;
  });
});

describe('LocalFilesBridge registration payload', () => {
  it('honours a custom server name and client identity', async () => {
    const h = harness({
      serverName: 'my-files',
      clientInfo: { name: 'custom-client', version: '9.9' },
    });
    await flush();
    const socket = h.sockets[0]!;
    socket.emitOpen();
    await flush();
    expect(socket.sent[0]!['params']).toEqual({
      clientInfo: { name: 'custom-client', version: '9.9' },
    });
    socket.emit({
      jsonrpc: '2.0',
      id: 'local-files-acp-initialize',
      result: {},
    });
    await flush();
    expect(socket.framesOfType('mcp_register')).toEqual([
      { type: 'mcp_register', server: 'my-files', sessionId: 'session-1' },
    ]);
    socket.emit({ type: 'mcp_registered', server: 'my-files', toolCount: 4 });
    await flush();
    expect(lastPhase(h)).toBe('connected');
    h.bridge.stop();
    await h.running;
  });

  // 【補足】UI が進捗を表示できるよう、途中の phase も省略せず通知すること。
  it('reports every phase it passes through', async () => {
    const h = harness();
    await connect(h);
    const phases = h.states.map((state) => state.phase);
    expect(phases).toEqual(['connecting', 'registering', 'connected']);
    h.bridge.stop();
    await h.running;
  });
});
