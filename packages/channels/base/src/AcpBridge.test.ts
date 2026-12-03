// 【補足】このファイルの役割: AcpBridge（./AcpBridge.ts）の単体テスト。
// AcpBridge は単独モードのチャネル（`qwen channel start`、packages/cli/src/commands/channel/start.ts で生成）が
// `qwen --acp` 子プロセスと ACP（Agent Client Protocol）で話すためのブリッジ。ここでは実プロセスを起動せず、
// node:child_process / node:stream / @agentclientprotocol/sdk をモックして、主に次の振る舞いを検証する:
//   - 起動タイムアウトと、プライベート親ケイパビリティ（private-parent capability）のハンドシェイク
//   - channel_loop MCP サーバーのセッション単位バインド/解除（重複排除・タイムアウト・失敗時の扱い）
//   - ターン途中メッセージ（mid-turn message）キューの上限・drain・ターン境界での確定と回収
//   - prompt() の返信テキスト組み立て（ツール境界、スラッシュコマンド出力、ターン通知、per_task、画像）
//   - session/update の変換（ツール種別 kind の補完、ハートビートの無視、バックグラウンド応答）
//   - イベントループ停止時の子プロセス強制終了、権限要求の中継・タイムアウト・キャンセル
//   - チャネルツール診断ログ（QWEN_CHANNEL_TOOL_DIAG）と、チャネルごとのツールのスコープ分離
// 多くのテストは private メンバーへ直接アクセスするため、後述の TestableAcpBridge 型へキャストしている。
// デーモン版のブリッジのテストは ./DaemonChannelBridge.test.ts にある。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RequestError,
  type RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import {
  ACP_EVENT_LOOP_STALL_RESTART_MS,
  ACP_PERMISSION_RESPONSE_TIMEOUT_MS,
  ACP_START_TIMEOUT_MS,
  AcpBridge,
  CHANNEL_TOOL_BIND_TIMEOUT_MS,
} from './AcpBridge.js';
import {
  CHANNEL_LOOP_MCP_SERVER_NAME,
  CHANNEL_LOOP_MCP_TOOLS,
  SESSION_MCP_RUNTIME_ADD_METHOD,
  SESSION_MCP_RUNTIME_REMOVE_METHOD,
} from './ChannelLoopTools.js';
import {
  ACP_PRIVATE_PARENT_CAPABILITY_ENV,
  ACP_PRIVATE_PARENT_CAPABILITY_META_KEY,
  CHANNEL_BTW_METHOD,
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_OUTPUT_MODE_META_KEY,
  CHANNEL_TASK_RESULT_META_KEY,
  CHANNEL_TASK_RESULT_PARTIAL_META_KEY,
  CHANNEL_TASK_OUTPUT_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
  ChannelPromptCancelledError,
  MID_TURN_DRAIN_BATCH,
  MID_TURN_QUEUE_MAX_CHARS,
  MID_TURN_QUEUE_MAX_MESSAGES,
  type ChannelLoopToolHandler,
  type ChannelPromptImage,
  type ChannelToolDefinition,
} from './ChannelAgentBridge.js';

// 【補足】`vi.hoisted()` で作るモック用の共有状態。vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られて
// import より先に実行されるため、ファクトリから参照する値もここで同じく巻き上げて定義しておく必要がある。
// - MockEmitter: on / emit だけを持つ最小のイベントエミッター（Node の EventEmitter の代用）
// - MockChild: spawn() が返す子プロセスの代用。kill() は vi.fn で呼び出しを記録し、stderr.write() で
//   'data' イベントを発火できる（子の stderr 出力を再現する）
// - instances / clients / connections: 生成された子プロセス・ACP クライアント・接続を記録し、テストから取り出すための配列
// - initializeImplementation: ACP の initialize() の挙動をテストごとに差し替えるフック（既定は即 resolve）
const child = vi.hoisted(() => {
  class MockEmitter {
    private listeners = new Map<string, Array<(...args: unknown[]) => void>>();

    on(eventName: string, listener: (...args: unknown[]) => void): this {
      const listeners = this.listeners.get(eventName) ?? [];
      listeners.push(listener);
      this.listeners.set(eventName, listeners);
      return this;
    }

    emit(eventName: string, ...args: unknown[]): boolean {
      const listeners = this.listeners.get(eventName) ?? [];
      for (const listener of listeners) {
        listener(...args);
      }
      return listeners.length > 0;
    }
  }

  class MockStderr extends MockEmitter {
    write(data: string): void {
      this.emit('data', Buffer.from(data));
    }
  }

  class MockChild extends MockEmitter {
    stdout = {};
    stdin = {};
    stderr = new MockStderr();
    killed = false;
    exitCode: number | null = null;
    kill = vi.fn(() => {
      this.killed = true;
      this.exitCode = null;
      return true;
    });
  }

  let initializeImplementation: () => Promise<void> = () => Promise.resolve();
  return {
    instances: [] as MockChild[],
    clients: [] as Array<{
      requestPermission: (params: unknown) => Promise<unknown>;
    }>,
    connections: [] as Array<{
      initialize: ReturnType<typeof vi.fn>;
      cancel: ReturnType<typeof vi.fn>;
    }>,
    MockChild,
    initializeImplementation: () => initializeImplementation(),
    resetInitializeImplementation: () => {
      initializeImplementation = () => Promise.resolve();
    },
    setInitializeImplementation: (implementation: () => Promise<void>) => {
      initializeImplementation = implementation;
    },
    spawn: vi.fn(() => {
      const instance = new MockChild();
      child.instances.push(instance);
      return instance;
    }),
  };
});

// 【補足】子プロセスの起動とストリーム変換をモックし、実際の `qwen --acp` を起動しないようにする。
// Readable.toWeb / Writable.toWeb の結果は ndJsonStream（これもモック）に渡されるだけなので空オブジェクトで十分。
vi.mock('node:child_process', () => ({
  spawn: child.spawn,
}));

vi.mock('node:stream', () => ({
  Readable: { toWeb: vi.fn(() => ({})) },
  Writable: { toWeb: vi.fn(() => ({})) },
}));

// 【補足】ACP SDK のモック。RequestError だけは本物を使い（instanceof 判定のため）、ClientSideConnection は
// createClient()（ブリッジ側が実装する Client: requestPermission / sessionUpdate 等）を呼んで child.clients に記録する。
// これにより、テストは「子から親への呼び出し」を child.clients[0] 経由で直接再現できる。
vi.mock('@agentclientprotocol/sdk', async (importOriginal) => ({
  RequestError: (
    await importOriginal<typeof import('@agentclientprotocol/sdk')>()
  ).RequestError,
  PROTOCOL_VERSION: 1,
  ndJsonStream: vi.fn(() => ({})),
  ClientSideConnection: vi.fn().mockImplementation((createClient) => {
    const client = createClient();
    const connection = {
      initialize: vi.fn(() => child.initializeImplementation()),
      cancel: vi.fn().mockResolvedValue(undefined),
    };
    child.clients.push(client);
    child.connections.push(connection);
    return connection;
  }),
}));

// 【補足】AcpBridge の private メンバーへテストからアクセスするための型。TypeScript の private はコンパイル時だけの
// 制約で実行時には普通のプロパティなので、`as unknown as TestableAcpBridge` で型を付け替えれば読み書きできる
// （Java でリフレクションの setAccessible を使うのに近いが、より手軽）。connection には SDK の
// ClientSideConnection の代わりに、テストで必要なメソッドだけを vi.fn で差し込む。
type TestableAcpBridge = AcpBridge & {
  child: { killed: boolean; exitCode: number | null };
  connection: {
    extMethod: ReturnType<typeof vi.fn>;
    newSession?: ReturnType<typeof vi.fn>;
    loadSession?: ReturnType<typeof vi.fn>;
    unstable_resumeSession?: ReturnType<typeof vi.fn>;
    setSessionMode?: ReturnType<typeof vi.fn>;
    prompt?: ReturnType<typeof vi.fn>;
  };
  knownSessionIds: Set<string>;
  sessionBindingTokens: Map<string, object | undefined>;
  midTurnMessageQueues: Map<string, string[]>;
  undrainedMidTurnMessages: Map<string, string[]>;
  toolCallKindsBySession: Map<string, Map<string, string>>;
  channelLoopMcpServer: unknown;
  channelLoopToolHandlers: ChannelLoopToolHandler[];
  channelLoopMcpBoundSessions: Set<string>;
  channelLoopMcpBindings: Map<string, Promise<boolean>>;
  handleExtMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown>;
  handleSessionUpdate(params: Record<string, unknown>): void;
  requestPermission(params: Record<string, unknown>): Promise<unknown>;
  handleClientMcpMessage(params: Record<string, unknown>): Promise<unknown>;
  registerChannelLoopMcpServer(sessionId: string): Promise<boolean>;
  resolveChannelLoopToolHandler(sessionId: string): ChannelLoopToolHandler;
};

// 【補足】子（ACP エージェント）から親（ブリッジ）へ権限要求を送る操作を再現するヘルパー。選択肢は「Deny」1 つのみ。
function requestPermission(sessionId: string, toolCallId: string) {
  return child.clients[0]!.requestPermission({
    sessionId,
    toolCall: {
      toolCallId,
      kind: 'shell',
      title: 'Run command',
    },
    options: [{ optionId: 'cancel', name: 'Deny' }],
  });
}

// 【補足】AcpBridge 本体の振る舞いのテスト群。beforeEach でモックの記録をリセットし、テスト間の干渉を防ぐ。
describe('AcpBridge', () => {
  beforeEach(() => {
    child.instances.length = 0;
    child.clients.length = 0;
    child.connections.length = 0;
    child.spawn.mockClear();
    child.resetInitializeImplementation();
  });

  // 【補足】ACP の initialize() が永遠に返らない場合、start() が ACP_START_TIMEOUT_MS で reject し、子プロセスを kill する
  // ことを検証する。偽タイマー（vi.useFakeTimers）で時間を進め、実時間を待たずにテストする。start() は spawn 後に
  // 1 秒待ってから initialize() するため、1000 + ACP_START_TIMEOUT_MS だけ進めている。先に `expect(start).rejects` を
  // 作っておくのは、タイマーを進めた瞬間の reject が未処理の拒否（unhandled rejection）扱いにならないようにするため。
  it('times out bridge initialization and stops the child', async () => {
    vi.useFakeTimers();
    try {
      child.setInitializeImplementation(() => new Promise(() => {}));
      const bridge = new AcpBridge({
        cliEntryPath: '/tmp/qwen',
        cwd: '/tmp',
      });

      const start = bridge.start();
      const rejection = expect(start).rejects.toThrow(
        `ACP initialization timed out after ${ACP_START_TIMEOUT_MS}ms`,
      );
      await vi.advanceTimersByTimeAsync(1000 + ACP_START_TIMEOUT_MS);

      await rejection;
      expect(child.instances[0]!.kill).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】プライベート親ケイパビリティのハンドシェイク: 子を spawn するときに環境変数で渡したランダムな値と、
  // initialize() の `_meta` で渡す値が一致することを検証する。子はこの一致をもって「信頼できる親（このブリッジ）」と
  // 判断し、チャネル専用の `_meta`（CHANNEL_PROMPT_META_KEY 等）を受け入れる。
  // spawn.mock.calls[0]![2] は spawn(command, args, options) の options（3 番目の引数）。
  it('performs the private-parent capability handshake with the spawned child', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    });

    await bridge.start();

    const spawnOptions = child.spawn.mock.calls[0]![2] as {
      env?: Record<string, string | undefined>;
    };
    const capability = spawnOptions.env?.[ACP_PRIVATE_PARENT_CAPABILITY_ENV];
    expect(typeof capability).toBe('string');
    expect(capability!.length).toBeGreaterThan(0);
    const initializeParams = child.connections[0]!.initialize.mock
      .calls[0]![0] as { _meta?: Record<string, unknown> };
    expect(
      initializeParams._meta?.[ACP_PRIVATE_PARENT_CAPABILITY_META_KEY],
    ).toBe(capability);
  });

  // 【補足】同じセッションに対して registerChannelLoopMcpServer() を同時に 2 回呼んでも、子への runtime-add（extMethod）は
  // 1 回だけ送られ、両方の呼び出しが同じ結果（true）を受け取ることを検証する（進行中の Promise を共有する重複排除）。
  // extMethod は resolve 関数を pending に溜めるだけの Promise を返し、テスト側で好きなタイミングで完了させる。
  it('binds the channel loop MCP server to one session once across concurrent calls', async () => {
    const pending: Array<() => void> = [];
    const extMethod = vi.fn(
      () => new Promise<void>((resolve) => pending.push(resolve)),
    );
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.connection = { extMethod };
    bridge.channelLoopMcpServer = {};

    const first = bridge.registerChannelLoopMcpServer('s-1');
    const second = bridge.registerChannelLoopMcpServer('s-1');

    expect(extMethod).toHaveBeenCalledTimes(1);
    expect(extMethod).toHaveBeenCalledWith(
      SESSION_MCP_RUNTIME_ADD_METHOD,
      expect.objectContaining({
        sessionId: 's-1',
        name: CHANNEL_LOOP_MCP_SERVER_NAME,
        config: expect.objectContaining({ type: 'sdk' }),
      }),
    );
    pending.splice(0).forEach((resolve) => resolve());
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(bridge.channelLoopMcpBoundSessions.has('s-1')).toBe(true);
  });

  // 【補足】newSession() で作ったセッションごとに、セッション単位の runtime-add（SESSION_MCP_RUNTIME_ADD_METHOD）が
  // 1 回ずつ送られることを検証する。channel_loop MCP はプロセス全体ではなくセッション単位でバインドされる設計。
  it('binds each new session through the session-scoped runtime add', async () => {
    const extMethod = vi.fn().mockResolvedValue({});
    const newSession = vi
      .fn()
      .mockResolvedValueOnce({ sessionId: 's-1' })
      .mockResolvedValueOnce({ sessionId: 's-2' });
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod, newSession };
    bridge.channelLoopMcpServer = {};

    await expect(bridge.newSession('/tmp', { sourceId: 'qq' })).resolves.toBe(
      's-1',
    );
    await expect(bridge.newSession('/tmp', { sourceId: 'qq' })).resolves.toBe(
      's-2',
    );

    expect(extMethod.mock.calls).toEqual([
      [
        SESSION_MCP_RUNTIME_ADD_METHOD,
        expect.objectContaining({ sessionId: 's-1' }),
      ],
      [
        SESSION_MCP_RUNTIME_ADD_METHOD,
        expect.objectContaining({ sessionId: 's-2' }),
      ],
    ]);
  });

  // 【補足】newSession() はバインド（runtime-add）の完了を待ってから解決することを検証する。待たずに返すと、
  // 直後のプロンプトでチャネルツールがまだ見えない可能性がある。vi.waitFor は条件が満たされるまで再試行する
  // （非同期処理がそこまで進むのを待つ）ためのユーティリティ。
  it('waits for the pending bind before resolving session creation', async () => {
    const pending: Array<() => void> = [];
    const extMethod = vi.fn(
      () => new Promise<void>((resolve) => pending.push(resolve)),
    );
    const newSession = vi.fn().mockResolvedValue({ sessionId: 's-1' });
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod, newSession };
    bridge.channelLoopMcpServer = {};

    let settled = false;
    const session = bridge.newSession('/tmp').then((sessionId) => {
      settled = true;
      return sessionId;
    });
    await vi.waitFor(() => expect(extMethod).toHaveBeenCalledTimes(1));
    expect(settled).toBe(false);

    pending.splice(0).forEach((resolve) => resolve());
    await expect(session).resolves.toBe('s-1');
    expect(newSession).toHaveBeenCalledTimes(1);
  });

  // 【補足】runtime-add が失敗しても newSession() 自体は成功させ（チャネルツール無しでも会話は続けられる）、
  // セッションはバインド台帳に入らず、失敗理由が stderr に記録されることを検証する。
  // process.stderr.write を spyOn してログを捕捉し、finally で必ず元に戻す（他のテストへ影響させない）。
  it('leaves a session unbound when the runtime add rejects', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const extMethod = vi
      .fn()
      .mockRejectedValueOnce(new Error('runtime add failed'));
    const newSession = vi.fn().mockResolvedValue({ sessionId: 's-1' });
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod, newSession };
    bridge.channelLoopMcpServer = {};
    let output = '';
    try {
      await expect(bridge.newSession('/tmp')).resolves.toBe('s-1');
      output = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }

    expect(bridge.channelLoopMcpBoundSessions.has('s-1')).toBe(false);
    expect(output).toContain('runtime add failed');
  });

  // 【補足】競合状態（race condition）のテスト。手順:
  //   1. 1 回目の newSession の runtime-add を保留させたまま
  //   2. discardSession で破棄し、同じ ID で 2 回目の newSession → こちらのバインドは成功する
  //   3. その後で 1 回目の runtime-add を失敗させる
  // 古い試行の遅れた失敗が、新しい試行のバインド（占有 claim）を消さないこと（所有トークンによる判定）を検証する。
  it('does not let a stale failed bind erase a newer successful bind', async () => {
    const pending: Array<{
      resolve: (value: unknown) => void;
      reject: (error: unknown) => void;
    }> = [];
    let addCalls = 0;
    const extMethod = vi.fn((method: string) => {
      if (method !== SESSION_MCP_RUNTIME_ADD_METHOD) {
        return Promise.resolve({});
      }
      addCalls += 1;
      if (addCalls === 1) {
        return new Promise((resolve, reject) =>
          pending.push({ resolve, reject }),
        );
      }
      return Promise.resolve({});
    });
    const newSession = vi.fn().mockResolvedValue({ sessionId: 's-1' });
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod, newSession };
    bridge.channelLoopMcpServer = {};

    const firstSession = bridge.newSession('/tmp');
    await vi.waitFor(() => expect(addCalls).toBe(1));

    await bridge.discardSession('s-1');
    await expect(bridge.newSession('/tmp')).resolves.toBe('s-1');
    expect(bridge.channelLoopMcpBoundSessions.has('s-1')).toBe(true);

    pending[0]!.reject(new Error('connection closed'));
    await expect(firstSession).resolves.toBe('s-1');

    expect(bridge.channelLoopMcpBoundSessions.has('s-1')).toBe(true);
  });

  // 【補足】runtime-add が永遠に返らなくても、CHANNEL_TOOL_BIND_TIMEOUT_MS 経過後に newSession() が解決し、
  // セッションは未バインド扱いになることを検証する（子の不調でセッション作成が止まらないための上限）。
  it('bounds session creation when the runtime add never settles', async () => {
    vi.useFakeTimers();
    try {
      const extMethod = vi.fn((method: string) =>
        method === SESSION_MCP_RUNTIME_ADD_METHOD
          ? new Promise(() => {})
          : Promise.resolve({}),
      );
      const newSession = vi.fn().mockResolvedValue({ sessionId: 's-1' });
      const bridge = new AcpBridge({
        cliEntryPath: '/tmp/qwen',
        cwd: '/tmp',
      }) as unknown as TestableAcpBridge;
      bridge.child = { killed: false, exitCode: null };
      bridge.connection = { extMethod, newSession };
      bridge.channelLoopMcpServer = {};

      const session = bridge.newSession('/tmp');
      await vi.advanceTimersByTimeAsync(CHANNEL_TOOL_BIND_TIMEOUT_MS);

      await expect(session).resolves.toBe('s-1');
      expect(bridge.channelLoopMcpBoundSessions.has('s-1')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】discardSession() で runtime-remove が失敗しても例外を投げずにセッションを台帳から消し、子側のセッションを
  // 閉じる 'qwen/control/session/close' まで送ることを検証する（後片付けを途中で止めない）。
  it('keeps a discarded session closed when the runtime remove rejects', async () => {
    const extMethod = vi.fn((method: string) =>
      method === SESSION_MCP_RUNTIME_REMOVE_METHOD
        ? Promise.reject(new Error('remove failed'))
        : Promise.resolve({}),
    );
    const newSession = vi.fn().mockResolvedValue({ sessionId: 's-1' });
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod, newSession };
    bridge.channelLoopMcpServer = {};

    await bridge.newSession('/tmp');
    await expect(bridge.discardSession('s-1')).resolves.toBeUndefined();
    expect(bridge.knownSessionIds.has('s-1')).toBe(false);
    expect(extMethod).toHaveBeenCalledWith('qwen/control/session/close', {
      sessionId: 's-1',
    });
  });

  // 【補足】handleClientMcpMessage() の検証。フレームが名乗る sessionId がバインド台帳に無い場合、信頼できる sessionId は
  // undefined とし、名乗られた値は carriedSessionId（参考情報）として別枠で MCP サーバーへ渡すことを検証する。
  // フレームの自己申告だけでセッションを信頼しない、というセキュリティ上の設計。
  it('forwards the carried session id to the MCP server alongside the bound one', async () => {
    const handleMessage = vi.fn().mockResolvedValue(undefined);
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.channelLoopMcpServer = { handleMessage };

    await bridge.handleClientMcpMessage({
      server: CHANNEL_LOOP_MCP_SERVER_NAME,
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      sessionId: 's-carried',
    });

    expect(handleMessage).toHaveBeenCalledWith(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { sessionId: undefined, carriedSessionId: 's-carried' },
    );
  });

  // 【補足】子が runtime-add を `{ skipped: true, reason }` で返した（例: MCP の予算超過）場合、セッション自体は既知
  // （knownSessionIds）だが、バインド台帳には入らないことを検証する。
  it('leaves a session unbound when the runtime skips the binding', async () => {
    const extMethod = vi
      .fn()
      .mockResolvedValueOnce({ skipped: true, reason: 'budget_warning_only' });
    const newSession = vi.fn().mockResolvedValue({ sessionId: 's-1' });
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod, newSession };
    bridge.channelLoopMcpServer = {};

    await expect(bridge.newSession('/tmp')).resolves.toBe('s-1');

    expect(bridge.channelLoopMcpBoundSessions.has('s-1')).toBe(false);
    expect(bridge.knownSessionIds.has('s-1')).toBe(true);
  });

  // 【補足】作成時にスキップされたバインドを、次の prompt() で再試行することを検証する。
  // prompt() は再試行の完了を待たない（fire-and-forget）ため、vi.waitFor で 2 回目の extMethod 呼び出しを待つ。
  it('re-attempts a skipped channel loop binding on the next prompt', async () => {
    const extMethod = vi
      .fn()
      .mockResolvedValueOnce({ skipped: true, reason: 'budget_warning_only' })
      .mockResolvedValue({});
    const newSession = vi.fn().mockResolvedValue({ sessionId: 's-1' });
    const prompt = vi.fn().mockResolvedValue({ stopReason: 'end_turn' });
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod, newSession, prompt };
    bridge.channelLoopMcpServer = {};

    await expect(bridge.newSession('/tmp')).resolves.toBe('s-1');
    expect(bridge.channelLoopMcpBoundSessions.has('s-1')).toBe(false);

    await bridge.prompt('s-1', 'question');

    await vi.waitFor(() => expect(extMethod).toHaveBeenCalledTimes(2));
    expect(extMethod).toHaveBeenLastCalledWith(
      SESSION_MCP_RUNTIME_ADD_METHOD,
      expect.objectContaining({ sessionId: 's-1' }),
    );
    expect(bridge.channelLoopMcpBoundSessions.has('s-1')).toBe(true);
  });

  // 【補足】loadSession()（unstable_resumeSession による再開）でも、新規作成と同じくセッション単位でバインドされることを検証する。
  it('binds a resumed session through the session-scoped runtime add', async () => {
    const extMethod = vi.fn().mockResolvedValue({});
    const unstable_resumeSession = vi.fn().mockResolvedValue({});
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod, unstable_resumeSession };
    bridge.channelLoopMcpServer = {};

    await expect(
      bridge.loadSession('s-resume', '/tmp', { sourceId: 'qq' }),
    ).resolves.toBe('s-resume');

    expect(extMethod).toHaveBeenCalledWith(
      SESSION_MCP_RUNTIME_ADD_METHOD,
      expect.objectContaining({ sessionId: 's-resume' }),
    );
    expect(bridge.channelLoopMcpBoundSessions.has('s-resume')).toBe(true);
  });

  // 【補足】discardSession() がバインド済みセッションに runtime-remove を送り、続けて子側セッションを閉じ、
  // バインド台帳から外すことを検証する。
  it('unbinds a discarded session through the runtime remove', async () => {
    const extMethod = vi.fn().mockResolvedValue({});
    const newSession = vi.fn().mockResolvedValue({ sessionId: 's-1' });
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod, newSession };
    bridge.channelLoopMcpServer = {};

    await bridge.newSession('/tmp');
    await bridge.discardSession('s-1');

    expect(extMethod).toHaveBeenCalledWith(
      SESSION_MCP_RUNTIME_REMOVE_METHOD,
      expect.objectContaining({ sessionId: 's-1' }),
    );
    expect(extMethod).toHaveBeenCalledWith('qwen/control/session/close', {
      sessionId: 's-1',
    });
    expect(bridge.channelLoopMcpBoundSessions.has('s-1')).toBe(false);
  });

  // 【補足】子から返るスキップ理由（reason）は信頼できない文字列なので、ログ出力前にサニタイズされることを検証する。
  // 改行は `\n` という可視の 2 文字にエスケープされ、ANSI エスケープ（\u001b）は除去される（ログ偽装や端末制御の防止）。
  it('sanitizes skipped session binding reasons', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const extMethod = vi.fn().mockResolvedValue({
      skipped: true,
      reason: 'budget\n\u001b[31mforged',
    });
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.connection = { extMethod };
    bridge.channelLoopMcpServer = {};

    let output = '';
    try {
      await bridge.registerChannelLoopMcpServer('s-1');
      output = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }

    expect(output).toContain('budget\\n');
    expect(output).toContain('forged');
    expect(output).not.toContain('budget\n');
    expect(output).not.toContain('\u001b');
  });

  // 【補足】MCP の通知（id を持たない JSON-RPC メッセージ）には MCP サーバーが応答を返さない（undefined）が、
  // ACP の拡張メソッドとしては何か返す必要があるため、ブリッジが id: 0 の空 result を合成して返すことを検証する。
  it('returns a synthetic payload ack for MCP notifications', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.channelLoopMcpServer = {
      handleMessage: vi.fn().mockResolvedValue(undefined),
    };

    await expect(
      bridge.handleClientMcpMessage({
        server: CHANNEL_LOOP_MCP_SERVER_NAME,
        payload: { jsonrpc: '2.0', method: 'notifications/initialized' },
        sessionId: 's-1',
      }),
    ).resolves.toStrictEqual({
      payload: { jsonrpc: '2.0', id: 0, result: {} },
    });
  });

  // 【補足】handleExtMethod() が知らない拡張メソッドを受けたとき、JSON-RPC の「Method not found」（-32601）を
  // RequestError として返すことを検証する。`it.each` は配列の各要素で同じテストを繰り返し、`%s` にその値が入る。
  it.each(['_qwencode/start_turn', '_probe/unknown'])(
    'preserves method-not-found for %s',
    async (method) => {
      const bridge = new AcpBridge({
        cliEntryPath: '/tmp/qwen',
        cwd: '/tmp',
      }) as unknown as TestableAcpBridge;
      const error = await bridge
        .handleExtMethod(method, { sessionId: 's-1' })
        .catch((error: unknown) => error);
      expect(error).toBeInstanceOf(RequestError);
      expect(error).toMatchObject({ code: -32601 });
    },
  );

  // 【補足】子からの 'craft/drainMidTurnQueue' 要求に対し、キューが空なら空配列を返すことを検証する（エラーにはしない）。
  // hasQueuedPrompt は常に false（このブリッジは親側に次のプロンプトのキューを持たないため）。
  it('handles mid-turn queue drain requests from the ACP child', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;

    await expect(
      bridge.handleExtMethod('craft/drainMidTurnQueue', {
        sessionId: 's-1',
      }),
    ).resolves.toStrictEqual({ messages: [], hasQueuedPrompt: false });
  });

  // 【補足】キューに入れたメッセージは drain で 1 回だけ返り（2 回目は空）、セッションごとに独立していることを検証する。
  it('returns queued mid-turn messages once, per session', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.knownSessionIds.add('s-1');
    bridge.knownSessionIds.add('s-2');
    expect(bridge.queueMidTurnMessage('s-1', 'first')).toStrictEqual({
      accepted: true,
    });
    bridge.queueMidTurnMessage('s-1', 'second');
    bridge.queueMidTurnMessage('s-2', 'other');

    await expect(
      bridge.handleExtMethod('craft/drainMidTurnQueue', { sessionId: 's-1' }),
    ).resolves.toStrictEqual({
      messages: ['first', 'second'],
      hasQueuedPrompt: false,
    });
    await expect(
      bridge.handleExtMethod('craft/drainMidTurnQueue', { sessionId: 's-1' }),
    ).resolves.toStrictEqual({ messages: [], hasQueuedPrompt: false });
    await expect(
      bridge.handleExtMethod('craft/drainMidTurnQueue', { sessionId: 's-2' }),
    ).resolves.toStrictEqual({
      messages: ['other'],
      hasQueuedPrompt: false,
    });
  });

  // 【補足】ブリッジが知らないセッション宛てのメッセージは 'unknown-session' で拒否され、キューも作られないことを検証する。
  it('ignores mid-turn messages for unknown sessions', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;

    expect(bridge.queueMidTurnMessage('s-unknown', 'lost')).toStrictEqual({
      accepted: false,
      reason: 'unknown-session',
    });

    expect(bridge.midTurnMessageQueues.size).toBe(0);
    await expect(
      bridge.handleExtMethod('craft/drainMidTurnQueue', {
        sessionId: 's-unknown',
      }),
    ).resolves.toStrictEqual({ messages: [], hasQueuedPrompt: false });
  });

  // 【補足】空白のみのメッセージは 'blank' で拒否されることを検証する（子は空白のみのメッセージを含む drain 全体を
  // 不正として扱うため、キューに入れてはならない）。
  it('rejects blank mid-turn messages', () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.knownSessionIds.add('s-1');

    expect(bridge.queueMidTurnMessage('s-1', '  \n\t')).toStrictEqual({
      accepted: false,
      reason: 'blank',
    });
    expect(bridge.midTurnMessageQueues.size).toBe(0);
  });

  // 【補足】1 回の drain 応答で返すのは MID_TURN_DRAIN_BATCH 件までで、残りは次の drain で返ることを検証する。
  it('caps one drain response at the ACP consumer batch and keeps the remainder queued', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.knownSessionIds.add('s-1');
    const queued = Array.from(
      { length: MID_TURN_DRAIN_BATCH + 1 },
      (_value, index) => `m${index}`,
    );
    for (const message of queued) {
      expect(bridge.queueMidTurnMessage('s-1', message)).toStrictEqual({
        accepted: true,
      });
    }

    // The ACP child drops everything past its own batch cap, so the bridge may
    // only hand it that many at once and must keep the rest queued.
    //
    // 日本語
    // ACP 子プロセスは自分のバッチ上限を超えた分を捨ててしまうため、ブリッジは一度にその件数だけを渡し、
    // 残りはキューに保持し続けなければならない。
    await expect(
      bridge.handleExtMethod('craft/drainMidTurnQueue', { sessionId: 's-1' }),
    ).resolves.toStrictEqual({
      messages: queued.slice(0, MID_TURN_DRAIN_BATCH),
      hasQueuedPrompt: false,
    });
    await expect(
      bridge.handleExtMethod('craft/drainMidTurnQueue', { sessionId: 's-1' }),
    ).resolves.toStrictEqual({
      messages: queued.slice(MID_TURN_DRAIN_BATCH),
      hasQueuedPrompt: false,
    });
    await expect(
      bridge.handleExtMethod('craft/drainMidTurnQueue', { sessionId: 's-1' }),
    ).resolves.toStrictEqual({ messages: [], hasQueuedPrompt: false });
  });

  // 【補足】キューの件数上限（MID_TURN_QUEUE_MAX_MESSAGES）を超えたメッセージが 'capacity' で拒否され、上限内の
  // メッセージは失われずに drain で順に取り出せること、拒否時に「呼び出し側がフォールバックを担う」旨のログが
  // 出ることを検証する。
  it('bounds the mid-turn queue by message count', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.knownSessionIds.add('s-1');
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const total = MID_TURN_QUEUE_MAX_MESSAGES + 5;
      const receipts = Array.from({ length: total }, (_value, index) =>
        bridge.queueMidTurnMessage('s-1', `m${index}`),
      );
      expect(receipts.slice(0, MID_TURN_QUEUE_MAX_MESSAGES)).toStrictEqual(
        Array.from({ length: MID_TURN_QUEUE_MAX_MESSAGES }, () => ({
          accepted: true,
        })),
      );
      expect(receipts[MID_TURN_QUEUE_MAX_MESSAGES]).toStrictEqual({
        accepted: false,
        reason: 'capacity',
      });

      const allQueued = Array.from(
        { length: MID_TURN_QUEUE_MAX_MESSAGES },
        (_value, index) => `m${index}`,
      );
      for (
        let offset = 0;
        offset < allQueued.length;
        offset += MID_TURN_DRAIN_BATCH
      ) {
        await expect(
          bridge.handleExtMethod('craft/drainMidTurnQueue', {
            sessionId: 's-1',
          }),
        ).resolves.toStrictEqual({
          messages: allQueued.slice(offset, offset + MID_TURN_DRAIN_BATCH),
          hasQueuedPrompt: false,
        });
      }
      expect(
        stderr.mock.calls.some(
          ([line]) =>
            String(line).includes('Mid-turn queue at capacity') &&
            String(line).includes('reason=capacity') &&
            String(line).includes('caller owns fallback'),
        ),
      ).toBe(true);
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】キューの合計文字数上限（MID_TURN_QUEUE_MAX_CHARS）のテスト。上限ちょうどは受け付け、1 文字でも超えると拒否する。
  it('bounds the mid-turn queue by characters', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.knownSessionIds.add('s-1');
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      // The character bound also rejects a single oversize message on an EMPTY
      // queue, where no previously queued text contributes to the total.
      //
      // 日本語
      // 文字数の上限は、キューが「空」のとき（それまでのキュー済みテキストが合計に寄与しない状態）でも、
      // 単独で上限を超える 1 件のメッセージを拒否する。
      expect(
        bridge.queueMidTurnMessage(
          's-1',
          'x'.repeat(MID_TURN_QUEUE_MAX_CHARS + 1),
        ),
      ).toStrictEqual({ accepted: false, reason: 'capacity' });
      expect(
        bridge.queueMidTurnMessage('s-1', 'x'.repeat(MID_TURN_QUEUE_MAX_CHARS)),
      ).toStrictEqual({ accepted: true });
      expect(bridge.queueMidTurnMessage('s-1', 'y')).toStrictEqual({
        accepted: false,
        reason: 'capacity',
      });

      await expect(
        bridge.handleExtMethod('craft/drainMidTurnQueue', { sessionId: 's-1' }),
      ).resolves.toStrictEqual({
        messages: ['x'.repeat(MID_TURN_QUEUE_MAX_CHARS)],
        hasQueuedPrompt: false,
      });
      expect(
        stderr.mock.calls.some(
          ([line]) =>
            String(line).includes('Mid-turn queue at capacity') &&
            String(line).includes('reason=capacity'),
        ),
      ).toBe(true);
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】容量超過で拒否したメッセージ本文がログに出ないことを検証する（プライバシー保護）。
  // 目印となる文字列（canary）を送り、それが stderr 出力に含まれないことで確認する。
  it('does not log the rejected message text when the queue is at capacity', () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.knownSessionIds.add('s-1');
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      for (let index = 0; index < MID_TURN_QUEUE_MAX_MESSAGES; index += 1) {
        expect(bridge.queueMidTurnMessage('s-1', `m${index}`)).toStrictEqual({
          accepted: true,
        });
      }
      const canary = 'SECRET_CANARY_12345';
      expect(bridge.queueMidTurnMessage('s-1', canary)).toStrictEqual({
        accepted: false,
        reason: 'capacity',
      });

      const logged = stderr.mock.calls.map(([line]) => String(line)).join('');
      // The refusal is still diagnosable from metadata...
      // 拒否の事実はメタデータ（理由・件数など）から引き続き診断できる……
      expect(logged).toContain('Mid-turn queue at capacity');
      expect(logged).toContain('reason=capacity');
      expect(logged).toContain('caller owns fallback');
      // ...but the private message bytes never reach the process log.
      // ……が、非公開のメッセージ本文がプロセスログに届くことは決してない。
      expect(logged).not.toContain(canary);
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】ターン中に子が一度も drain しなかったメッセージは、ターン終了（prompt() の finally）で「回収待ち」スロット
  // （undrainedMidTurnMessages）へ確定され、次のターンの drain には渡らず、チャネルが takeUndrainedMidTurnMessages() で
  // 1 回だけ回収できることを検証する。
  it('settles undrained mid-turn messages at the turn boundary instead of leaking them', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
    };
    bridge.knownSessionIds.add('s-1');
    expect(bridge.queueMidTurnMessage('s-1', 'leftover')).toStrictEqual({
      accepted: true,
    });

    // The turn settles without the child ever draining the queue.
    // 子が一度もキューを drain しないまま、ターンが確定（終了）する。
    await bridge.prompt('s-1', 'start');

    // The next drain must not hand the previous turn's text to the next turn.
    // 次の drain で、前のターンのテキストを次のターンに渡してはならない。
    await expect(
      bridge.handleExtMethod('craft/drainMidTurnQueue', { sessionId: 's-1' }),
    ).resolves.toStrictEqual({ messages: [], hasQueuedPrompt: false });
    // It was surfaced to the channel (which replays it as its own turn).
    // そのテキストはチャネルへ引き渡された（チャネルはそれを独立したターンとして再実行する）。
    expect(bridge.takeUndrainedMidTurnMessages('s-1')).toStrictEqual([
      'leftover',
    ]);
    expect(bridge.takeUndrainedMidTurnMessages('s-1')).toStrictEqual([]);
  });

  // 【補足】ターンが例外で失敗した場合でも、prompt() の finally でキューが確定されることを検証する。
  it('settles the mid-turn queue when the turn fails', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn().mockRejectedValue(new Error('agent failed')),
    };
    bridge.knownSessionIds.add('s-1');
    expect(
      bridge.queueMidTurnMessage('s-1', 'queued through the failure'),
    ).toStrictEqual({ accepted: true });

    await expect(bridge.prompt('s-1', 'start')).rejects.toThrow('agent failed');

    // The rejected turn's finally must settle the queue: the next child drain
    // gets nothing, and the channel can replay what it takes back. (The drain
    // is asserted first because a take-back also clears the LIVE queue, which
    // would hide a queue that was never settled.)
    //
    // 日本語
    // reject されたターンの finally がキューを確定させなければならない: 次の子からの drain は何も受け取らず、
    // チャネルは回収した分を再実行できる。（drain を先に検証しているのは、回収（take-back）が「生きている」キューも
    // クリアしてしまい、確定されなかったキューの存在を隠してしまうため。）
    await expect(
      bridge.handleExtMethod('craft/drainMidTurnQueue', { sessionId: 's-1' }),
    ).resolves.toStrictEqual({ messages: [], hasQueuedPrompt: false });
    expect(bridge.takeUndrainedMidTurnMessages('s-1')).toStrictEqual([
      'queued through the failure',
    ]);
    expect(bridge.takeUndrainedMidTurnMessages('s-1')).toStrictEqual([]);
  });

  // 【補足】ターン終了で回収待ちに確定したメッセージを、チャネルが回収しないまま次の prompt() が始まった場合、
  // 放棄されたものとして破棄され（件数だけログ出力）、新しいターンの入力として扱われないことを検証する。
  it('drops a stale undrained mid-turn message when the next prompt starts', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
    };
    bridge.knownSessionIds.add('s-1');
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      expect(bridge.queueMidTurnMessage('s-1', 'stale leftover')).toStrictEqual(
        { accepted: true },
      );
      // The first turn settles it into the undrained slot; the channel never
      // takes it back before the next turn starts.
      // 最初のターンがそれを回収待ちスロットへ確定させる。チャネルは次のターン開始前にそれを回収しない。
      await bridge.prompt('s-1', 'first');
      expect(bridge.undrainedMidTurnMessages.get('s-1')).toStrictEqual([
        'stale leftover',
      ]);

      // A new turn must not inherit the abandoned text as its own input.
      // 新しいターンが、放棄されたテキストを自分の入力として引き継いではならない。
      await bridge.prompt('s-1', 'second');
      expect(bridge.undrainedMidTurnMessages.has('s-1')).toBe(false);
      expect(bridge.takeUndrainedMidTurnMessages('s-1')).toStrictEqual([]);
      expect(
        stderr.mock.calls.some(([line]) =>
          String(line).includes('Dropped 1 undrained mid-turn message(s)'),
        ),
      ).toBe(true);
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】回収時は「回収待ち（ターン終了時に確定した分）」→「その後キューに入った分」の到着順で返すことを検証する。
  it('takes settled and still-queued mid-turn messages in arrival order', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
    };
    bridge.knownSessionIds.add('s-1');
    expect(bridge.queueMidTurnMessage('s-1', 'before')).toStrictEqual({
      accepted: true,
    });

    // The turn settles 'before' into the undrained slot.
    // ターンが 'before' を回収待ちスロットへ確定させる。
    await bridge.prompt('s-1', 'start');
    expect(bridge.undrainedMidTurnMessages.get('s-1')).toStrictEqual([
      'before',
    ]);
    // 'after' is accepted in the window between settling and take-back, so it
    // is still in the live queue.
    // 'after' は確定から回収までの隙間に受け付けられるので、まだ生きているキューの側にある。
    expect(bridge.queueMidTurnMessage('s-1', 'after')).toStrictEqual({
      accepted: true,
    });

    expect(bridge.takeUndrainedMidTurnMessages('s-1')).toStrictEqual([
      'before',
      'after',
    ]);
    expect(bridge.takeUndrainedMidTurnMessages('s-1')).toStrictEqual([]);
  });

  // 【補足】ターンがキャンセルされたとき（dropMidTurnMessages）、キュー中のメッセージは再実行されずに捨てられることを検証する。
  it('drops queued mid-turn messages when the owning turn is cancelled', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.knownSessionIds.add('s-1');
    bridge.queueMidTurnMessage('s-1', 'cancelled with the turn');

    bridge.dropMidTurnMessages('s-1');

    await expect(
      bridge.handleExtMethod('craft/drainMidTurnQueue', { sessionId: 's-1' }),
    ).resolves.toStrictEqual({ messages: [], hasQueuedPrompt: false });
    expect(bridge.takeUndrainedMidTurnMessages('s-1')).toStrictEqual([]);
  });

  // 【補足】回収待ちスロットに確定済みのメッセージも、dropMidTurnMessages() で一緒に捨てられることを検証する。
  it('drops a settled undrained mid-turn message with the owning turn', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
    };
    bridge.knownSessionIds.add('s-1');
    expect(
      bridge.queueMidTurnMessage('s-1', 'settled before the cancel'),
    ).toStrictEqual({ accepted: true });

    // The turn ends before draining, leaving the text in the settled slot; a
    // cancel then drops it through the turn-owning drop method.
    // ターンが drain 前に終わり、テキストが回収待ちスロットに残る。その後のキャンセルで、
    // ターン所有者用の破棄メソッド（dropMidTurnMessages）を通じて捨てられる。
    await bridge.prompt('s-1', 'start');
    expect(bridge.undrainedMidTurnMessages.get('s-1')).toStrictEqual([
      'settled before the cancel',
    ]);

    bridge.dropMidTurnMessages('s-1');

    expect(bridge.takeUndrainedMidTurnMessages('s-1')).toStrictEqual([]);
  });

  // 【補足】discardSession() で破棄したセッションのキューだけが消え、他セッションのキューは残ることを検証する。
  it('clears queued mid-turn messages when a session is discarded', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.knownSessionIds.add('s-1');
    bridge.knownSessionIds.add('s-2');
    bridge.queueMidTurnMessage('s-1', 'dropped with the session');
    bridge.queueMidTurnMessage('s-2', 'kept');

    await bridge.discardSession('s-1');

    expect(bridge.midTurnMessageQueues.has('s-1')).toBe(false);
    await expect(
      bridge.handleExtMethod('craft/drainMidTurnQueue', { sessionId: 's-2' }),
    ).resolves.toStrictEqual({
      messages: ['kept'],
      hasQueuedPrompt: false,
    });
  });

  // 【補足】discardSession() が回収待ちスロットも消すことを検証する（破棄後に古いメッセージが再実行されないように）。
  it('clears the settled undrained slot when the owning session is discarded', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
    };
    bridge.knownSessionIds.add('s-1');
    expect(
      bridge.queueMidTurnMessage('s-1', 'dropped with the session'),
    ).toStrictEqual({ accepted: true });

    // The turn ends before draining, leaving the text in the settled slot.
    // ターンが drain 前に終わり、テキストが回収待ちスロットに残る。
    await bridge.prompt('s-1', 'start');
    expect(bridge.undrainedMidTurnMessages.get('s-1')).toStrictEqual([
      'dropped with the session',
    ]);

    await bridge.discardSession('s-1');

    expect(bridge.undrainedMidTurnMessages.has('s-1')).toBe(false);
    expect(bridge.takeUndrainedMidTurnMessages('s-1')).toStrictEqual([]);
  });

  // 【補足】stop() で全セッションのキューがクリアされることを検証する。
  it('clears every mid-turn queue on stop', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.knownSessionIds.add('s-1');
    bridge.queueMidTurnMessage('s-1', 'queued');

    bridge.stop();

    expect(bridge.midTurnMessageQueues.size).toBe(0);
  });

  // 【補足】stop() で回収待ちスロットもクリアされることを検証する。stop() は child.kill() を呼ぶため kill のモックを用意している。
  it('clears the settled undrained slot on stop', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = {
      killed: false,
      exitCode: null,
      kill: vi.fn(),
    } as unknown as TestableAcpBridge['child'];
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
    };
    bridge.knownSessionIds.add('s-1');
    expect(bridge.queueMidTurnMessage('s-1', 'settled')).toStrictEqual({
      accepted: true,
    });

    // The turn ends before draining, leaving the text in the settled slot.
    // ターンが drain 前に終わり、テキストが回収待ちスロットに残る。
    await bridge.prompt('s-1', 'start');
    expect(bridge.undrainedMidTurnMessages.get('s-1')).toStrictEqual([
      'settled',
    ]);

    bridge.stop();

    expect(bridge.takeUndrainedMidTurnMessages('s-1')).toStrictEqual([]);
  });

  // 【補足】子の TODO 停止ガードが送る 'craft/claimTodoStopGuardContinuation' に対し、このブリッジが作成したセッションなら
  // claimed: true、知らないセッションなら claimed: false を返すことを検証する。hasQueuedPrompt は常に false。
  it('claims Guard continuations only for a session owned by this bridge', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      newSession: vi.fn().mockResolvedValue({ sessionId: 's-1' }),
    };

    await expect(bridge.newSession('/tmp')).resolves.toBe('s-1');
    await expect(
      bridge.handleExtMethod('craft/claimTodoStopGuardContinuation', {
        sessionId: 's-1',
        promptId: 'bridge-owner',
      }),
    ).resolves.toStrictEqual({
      claimed: true,
      hasQueuedPrompt: false,
    });
    await expect(
      bridge.handleExtMethod('craft/claimTodoStopGuardContinuation', {
        sessionId: 'other-session',
      }),
    ).resolves.toStrictEqual({
      claimed: false,
      hasQueuedPrompt: false,
    });
  });

  // 【補足】BTW（by the way: 実行中のターンを止めずに投げる横道の質問）が、既知セッションなら CHANNEL_BTW_METHOD
  // 拡張メソッドとして子へ転送され、応答がそのまま返ることを検証する。
  it('forwards BTW through the ACP extension method for an owned session', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const extMethod = vi.fn().mockResolvedValue({
      sessionId: 's-1',
      answer: 'side answer',
    });
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod };
    bridge.knownSessionIds.add('s-1');

    await expect(bridge.btw('s-1', 'what changed?')).resolves.toEqual({
      sessionId: 's-1',
      answer: 'side answer',
    });
    expect(extMethod).toHaveBeenCalledWith(CHANNEL_BTW_METHOD, {
      sessionId: 's-1',
      question: 'what changed?',
    });
  });

  // 【補足】未知セッションへの BTW は送信前に 'Unknown ACP session' で拒否され、応答の sessionId が要求と一致しない場合は
  // 'Invalid BTW response' になることを検証する（別セッションの回答を誤って返さないための検証）。
  it('rejects BTW for unowned sessions and mismatched responses', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const extMethod = vi.fn().mockResolvedValue({
      sessionId: 'other',
      answer: null,
    });
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod };

    await expect(bridge.btw('s-1', 'question')).rejects.toThrow(
      'Unknown ACP session',
    );
    bridge.knownSessionIds.add('s-1');
    await expect(bridge.btw('s-1', 'question')).rejects.toThrow(
      'Invalid BTW response',
    );
  });

  // 【補足】answer が null（回答なし）は正当な応答として受け付け、数値など文字列/null 以外は不正応答として拒否することを検証する。
  it('accepts null BTW answers and rejects invalid answer types', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const extMethod = vi
      .fn()
      .mockResolvedValueOnce({ sessionId: 's-1', answer: null })
      .mockResolvedValueOnce({ sessionId: 's-1', answer: 42 });
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod };
    bridge.knownSessionIds.add('s-1');

    await expect(bridge.btw('s-1', 'question')).resolves.toEqual({
      sessionId: 's-1',
      answer: null,
    });
    await expect(bridge.btw('s-1', 'question')).rejects.toThrow(
      'Invalid BTW response',
    );
  });

  // 【補足】子が応答しない BTW でも、AbortController で中断すれば AbortError で reject されることを検証する
  // （呼び出し側が永遠に待ち続けないようにする）。
  it('stops waiting for an ACP BTW response when aborted', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const extMethod = vi.fn(() => new Promise(() => {}));
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod };
    bridge.knownSessionIds.add('s-1');
    const controller = new AbortController();

    const result = bridge.btw('s-1', 'question', controller.signal);
    controller.abort();

    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  });

  // 【補足】cancelSession()（ターンのキャンセル）の後もセッションは既知のまま残り Guard の継続を claim できるが、
  // discardSession() の後は claim できなくなり、子側セッションの close が送られることを検証する（キャンセルと破棄の違い）。
  it('keeps a cancelled session claimable but rejects it after discard', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const cancel = vi.fn().mockResolvedValue(undefined);
    const extMethod = vi.fn().mockResolvedValue({});
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      cancel,
      extMethod,
      newSession: vi.fn().mockResolvedValue({ sessionId: 's-1' }),
    } as TestableAcpBridge['connection'];

    await bridge.newSession('/tmp');
    await bridge.cancelSession('s-1');
    await expect(
      bridge.handleExtMethod('craft/claimTodoStopGuardContinuation', {
        sessionId: 's-1',
      }),
    ).resolves.toStrictEqual({
      claimed: true,
      hasQueuedPrompt: false,
    });

    await bridge.discardSession('s-1');
    await expect(
      bridge.handleExtMethod('craft/claimTodoStopGuardContinuation', {
        sessionId: 's-1',
      }),
    ).resolves.toStrictEqual({
      claimed: false,
      hasQueuedPrompt: false,
    });
    expect(extMethod).toHaveBeenCalledWith('qwen/control/session/close', {
      sessionId: 's-1',
    });
  });

  // 【補足】バインディングトークンのテスト。同じセッション ID が新しいトークン（新しいルーティング操作）で再度紐付けられた後は、
  // 古いトークンでの discardSession() は何もしない（子への close も送らない）ことを検証する。最新のトークンでのみ破棄できる。
  // トークンは空オブジェクトで、参照の同一性（===）で比較される。
  it('does not discard a session rebound to a newer route operation', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const extMethod = vi.fn().mockResolvedValue({});
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod,
      newSession: vi.fn().mockResolvedValue({ sessionId: 'shared-session' }),
    } as TestableAcpBridge['connection'];
    const firstToken = {};
    const secondToken = {};

    await bridge.newSession('/tmp', undefined, firstToken);
    await bridge.newSession('/tmp', undefined, secondToken);
    await bridge.discardSession('shared-session', firstToken);
    expect(bridge.knownSessionIds.has('shared-session')).toBe(true);
    expect(extMethod).not.toHaveBeenCalled();

    await bridge.discardSession('shared-session', secondToken);
    expect(bridge.knownSessionIds.has('shared-session')).toBe(false);
    expect(bridge.sessionBindingTokens.has('shared-session')).toBe(false);
    expect(extMethod).toHaveBeenCalledOnce();
  });

  // 【補足】approvalMode を指定して newSession() すると、セッション作成の「後」に setSessionMode で承認モード（例: yolo）が
  // 適用されることを検証する。mock.invocationCallOrder は全モック共通の呼び出し通し番号で、呼び出し順の比較に使える。
  it('applies approval mode when creating a session', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const newSession = vi.fn().mockResolvedValue({ sessionId: 's-1' });
    const setSessionMode = vi.fn().mockResolvedValue({});
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      newSession,
      setSessionMode,
    } as TestableAcpBridge['connection'];

    await expect(
      bridge.newSession('/tmp', { approvalMode: 'yolo' }),
    ).resolves.toBe('s-1');

    expect(setSessionMode).toHaveBeenCalledWith({
      sessionId: 's-1',
      modeId: 'yolo',
    });
    expect(newSession.mock.invocationCallOrder[0]).toBeLessThan(
      setSessionMode.mock.invocationCallOrder[0]!,
    );
  });

  // 【補足】承認モードの適用に失敗した場合、作ったばかりのセッションを子側で閉じ、台帳から消して、元のエラーで reject する
  // ことを検証する。close 自体も失敗するケースで、その失敗はログに残るだけで元のエラーを上書きしないことも確認している。
  it('closes a new session when applying its approval mode fails', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const modeError = new Error('mode rejected');
    const extMethod = vi.fn().mockRejectedValue(new Error('close failed'));
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod,
      newSession: vi.fn().mockResolvedValue({ sessionId: 's-1' }),
      setSessionMode: vi.fn().mockRejectedValue(modeError),
    } as TestableAcpBridge['connection'];

    let output = '';
    try {
      await expect(
        bridge.newSession('/tmp', { approvalMode: 'yolo' }),
      ).rejects.toBe(modeError);
      output = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }

    expect(extMethod).toHaveBeenCalledWith('qwen/control/session/close', {
      sessionId: 's-1',
    });
    expect(output).toContain(
      '[AcpBridge] Failed to close session s-1 after approval mode error: close failed',
    );
    expect(bridge.knownSessionIds.size).toBe(0);
    expect(bridge.sessionBindingTokens.size).toBe(0);
  });

  // 【補足】loadSession() がチャネルのセッションを unstable_resumeSession で復元する（履歴を再生（replay）する ACP の
  // loadSession ではなく）ことと、承認モードの適用・台帳登録・バインディングトークンの保存を検証する。
  // 【推測】履歴を再生すると過去のメッセージが session/update として流れ、チャネルへ再送されてしまうため resume を使う。
  it('restores channel sessions through resume without replaying history', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const resumeSession = vi.fn().mockResolvedValue({});
    const setSessionMode = vi.fn().mockResolvedValue({});
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      unstable_resumeSession: resumeSession,
      setSessionMode,
    } as TestableAcpBridge['connection'];
    const bindingToken = {};

    await expect(
      bridge.loadSession(
        'restored-session',
        '/tmp',
        { approvalMode: 'yolo' },
        bindingToken,
      ),
    ).resolves.toBe('restored-session');

    expect(resumeSession).toHaveBeenCalledWith({
      sessionId: 'restored-session',
      cwd: '/tmp',
      mcpServers: [],
    });
    expect(setSessionMode).toHaveBeenCalledWith({
      sessionId: 'restored-session',
      modeId: 'yolo',
    });
    expect(bridge.knownSessionIds.has('restored-session')).toBe(true);
    expect(bridge.sessionBindingTokens.get('restored-session')).toBe(
      bindingToken,
    );
  });

  // 【補足】復元したセッションでも、承認モードの適用に失敗したら子側で閉じて台帳から消すことを検証する。
  it('closes a restored session when applying its approval mode fails', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const modeError = new Error('mode rejected');
    const extMethod = vi.fn().mockResolvedValue({});
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod,
      unstable_resumeSession: vi.fn().mockResolvedValue({}),
      setSessionMode: vi.fn().mockRejectedValue(modeError),
    } as TestableAcpBridge['connection'];

    await expect(
      bridge.loadSession('restored-session', '/tmp', {
        approvalMode: 'yolo',
      }),
    ).rejects.toBe(modeError);

    expect(extMethod).toHaveBeenCalledWith('qwen/control/session/close', {
      sessionId: 'restored-session',
    });
    expect(bridge.knownSessionIds.size).toBe(0);
    expect(bridge.sessionBindingTokens.size).toBe(0);
  });

  // 【補足】チャネル側で approvalMode を指定しなければ setSessionMode を呼ばず、エージェント側の既定の承認モードを
  // 引き継ぐことを検証する。
  it('inherits the agent approval mode when no channel override is set', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const setSessionMode = vi.fn().mockResolvedValue({});
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      newSession: vi.fn().mockResolvedValue({ sessionId: 'new-session' }),
      unstable_resumeSession: vi.fn().mockResolvedValue({}),
      setSessionMode,
    } as TestableAcpBridge['connection'];

    await bridge.newSession('/tmp');
    await bridge.loadSession('restored-session', '/tmp');

    expect(setSessionMode).not.toHaveBeenCalled();
  });

  // 【補足】prompt() の戻り値（チャネルへ返す返信）は「最後のツール呼び出し以降のテキスト」だけになることを検証する。
  // pending / in_progress の tool_call はレスポンス境界（responseBoundary）を発生させ、それまでのテキスト断片をクリアする。
  // 途中の「検索します」のような前置きを返信に含めないための仕組み。あわせて、子へ送るプロンプトの形
  // （テキストブロック + チャネル経由の印となる _meta）も検証する。prompt のモック実装の中で bridge.emit /
  // handleSessionUpdate を呼び、ターン実行中に子から通知が届く状況を再現している。
  it('returns only the final turn text after tool calls', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn(async () => {
        bridge.emit('textChunk', 's-1', 'Let me search. ');
        bridge.handleSessionUpdate({
          sessionId: 's-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            kind: 'search',
            title: 'Search',
            status: 'pending',
          },
        });
        bridge.emit('textChunk', 's-1', 'Now I will read. ');
        bridge.handleSessionUpdate({
          sessionId: 's-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-2',
            kind: 'read',
            title: 'Read',
            status: 'pending',
          },
        });
        bridge.emit('textChunk', 's-1', 'Final answer.');
      }),
    };

    await expect(bridge.prompt('s-1', 'question')).resolves.toBe(
      'Final answer.',
    );
    expect(bridge.connection.prompt).toHaveBeenCalledWith({
      sessionId: 's-1',
      prompt: [{ type: 'text', text: 'question' }],
      _meta: { [CHANNEL_PROMPT_META_KEY]: true },
    });
  });

  // 【補足】per_task 出力モードのテスト（outputMode が undefined と 'per_task' の 2 通りで実行）。確認している点:
  //   - per_task のときは prompt 結果の `_meta` にあるタスク結果（CHANNEL_TASK_RESULT_META_KEY）を返信に使い、
  //     未指定ならストリームされた本文を使う
  //   - CHANNEL_TASK_OUTPUT_META_KEY が true の背景応答（このタスクの出力として回収済み）は backgroundResponse として
  //     emit されず、無関係な背景応答（false）だけが workflowOrigin 付きで emit される
  //   - 子へ送る `_meta` に workflowOrigin と、per_task のときだけ outputMode が載る
  // `as const` は配列要素をリテラル型（undefined | 'per_task'）のまま保つための指定。
  it.each([undefined, 'per_task'] as const)(
    'consumes a task result only for %s',
    async (outputMode) => {
      const workflowOrigin = {
        channelName: 'telegram',
        chatId: 'launch-chat',
        senderId: 'launch-user',
        threadId: 'launch-thread',
        userInitiated: true as const,
      };
      const bridge = new AcpBridge({
        cliEntryPath: '/tmp/qwen',
        cwd: '/tmp',
      }) as unknown as TestableAcpBridge;
      const backgroundResponse = vi.fn();
      bridge.on('backgroundResponse', backgroundResponse);
      bridge.child = { killed: false, exitCode: null };
      const prompt = vi.fn(async () => {
        bridge.emit('textChunk', 's-1', 'Main result');
        for (const claimed of [true, false]) {
          bridge.handleSessionUpdate({
            sessionId: 's-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: claimed ? 'Task result' : 'Unrelated result',
              },
              _meta: {
                qwenDiscreteMessage: true,
                source: 'background_notification_response',
                [CHANNEL_TASK_OUTPUT_META_KEY]: claimed,
                backgroundTask: {
                  taskId: 'task-1',
                  kind: 'workflow',
                  status: 'completed',
                  turnComplete: true,
                  [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: workflowOrigin,
                },
              },
            },
          });
        }
        return { _meta: { [CHANNEL_TASK_RESULT_META_KEY]: 'Task result' } };
      });
      bridge.connection = { extMethod: vi.fn(), prompt };
      await expect(
        bridge.prompt('s-1', 'question', { outputMode, workflowOrigin }),
      ).resolves.toBe(outputMode ? 'Task result' : 'Main result');
      expect(prompt).toHaveBeenCalledWith(
        expect.objectContaining({
          _meta: {
            [CHANNEL_PROMPT_META_KEY]: true,
            [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: workflowOrigin,
            ...(outputMode
              ? { [CHANNEL_OUTPUT_MODE_META_KEY]: outputMode }
              : {}),
          },
        }),
      );
      expect(backgroundResponse).toHaveBeenCalledOnce();
      expect(backgroundResponse).toHaveBeenCalledWith(
        's-1',
        'Unrelated result',
        expect.objectContaining({ channelWorkflowOrigin: workflowOrigin }),
      );
    },
  );

  // 【補足】per_task モードでは onTaskResult コールバックに「タスク結果が部分的（partial）か」が渡り、
  // per_task でない prompt() では呼ばれないことを検証する（partial が false / true の 2 通りで実行）。
  it.each([false, true])(
    'reports task result partiality %s',
    async (partial) => {
      const bridge = new AcpBridge({
        cliEntryPath: '/tmp/qwen',
        cwd: '/tmp',
      }) as unknown as TestableAcpBridge;
      bridge.child = { killed: false, exitCode: null };
      bridge.connection = {
        extMethod: vi.fn(),
        prompt: vi.fn().mockResolvedValue({
          stopReason: 'end_turn',
          _meta: {
            [CHANNEL_TASK_RESULT_META_KEY]: 'Retained result',
            [CHANNEL_TASK_RESULT_PARTIAL_META_KEY]: partial,
          },
        }),
      };
      const onTaskResult = vi.fn();
      await expect(
        bridge.prompt('s-1', 'question', {
          outputMode: 'per_task',
          onTaskResult,
        }),
      ).resolves.toBe('Retained result');
      expect(onTaskResult).toHaveBeenCalledExactlyOnceWith({ partial });
      onTaskResult.mockClear();
      await bridge.prompt('s-1', 'question', { onTaskResult });
      expect(onTaskResult).not.toHaveBeenCalled();
    },
  );

  // 【補足】per_task モードでターンが子側でキャンセル（stopReason: 'cancelled'）された場合、途中まで溜まった本文を返さず
  // ChannelPromptCancelledError で reject することを検証する（古い本文を結果として誤って届けない）。
  it('does not return retained main text when a task is cancelled remotely', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn(async () => {
        bridge.emit('textChunk', 's-1', 'Stale main result');
        return { stopReason: 'cancelled' };
      }),
    };
    await expect(
      bridge.prompt('s-1', 'question', { outputMode: 'per_task' }),
    ).rejects.toBeInstanceOf(ChannelPromptCancelledError);
  });

  // 【補足】一方、既定モードではキャンセルされても、それまでにストリームされた本文をそのまま返すことを検証する（前のテストとの対比）。
  it('preserves streamed text on remote cancellation in the default mode', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn(async () => {
        bridge.emit('textChunk', 's-1', 'Partial main result');
        return { stopReason: 'cancelled' };
      }),
    };
    await expect(bridge.prompt('s-1', 'question')).resolves.toBe(
      'Partial main result',
    );
  });

  // 【補足】displayText（ユーザーに見せる版のプロンプト）を指定すると、子へ送る本文は隠しコンテキスト込みの全文のまま、
  // `_meta` の 'qwen.daemon.promptDisplayText' に表示用テキストが載ることを検証する（履歴表示などで隠しコンテキストを見せないため）。
  it('forwards the user-facing prompt projection to the daemon', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const prompt = vi.fn().mockResolvedValue({});
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod: vi.fn(), prompt };

    await bridge.prompt('s-1', 'hidden context\n\nhello', {
      displayText: 'hello',
    });

    expect(prompt).toHaveBeenCalledWith({
      sessionId: 's-1',
      prompt: [{ type: 'text', text: 'hidden context\n\nhello' }],
      _meta: {
        [CHANNEL_PROMPT_META_KEY]: true,
        'qwen.daemon.promptDisplayText': 'hello',
      },
    });
  });

  // 【補足】複数画像を指定すると、ACP のプロンプト配列で画像ブロックが順に並び、最後にテキストブロックが来ることを検証する。
  it('sends multiple images before the text prompt', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const prompt = vi.fn().mockResolvedValue({});
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod: vi.fn(), prompt };

    await bridge.prompt('s-1', 'describe both', {
      images: [
        { data: 'first', mimeType: 'image/png' },
        { data: 'second', mimeType: 'image/jpeg' },
      ],
    });

    expect(prompt).toHaveBeenCalledWith({
      sessionId: 's-1',
      prompt: [
        { type: 'image', data: 'first', mimeType: 'image/png' },
        { type: 'image', data: 'second', mimeType: 'image/jpeg' },
        { type: 'text', text: 'describe both' },
      ],
      _meta: { [CHANNEL_PROMPT_META_KEY]: true },
    });
  });

  // 【補足】旧形式の単一画像指定（imageBase64 + imageMimeType）も、1 つのインライン画像ブロックに変換されることを検証する（後方互換）。
  it('sends a legacy-only image pair as one inline image block', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const prompt = vi.fn().mockResolvedValue({});
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod: vi.fn(), prompt };

    await bridge.prompt('s-1', 'describe', {
      imageBase64: 'base64-image',
      imageMimeType: 'image/png',
    });

    expect(prompt).toHaveBeenCalledWith({
      sessionId: 's-1',
      prompt: [
        { type: 'image', data: 'base64-image', mimeType: 'image/png' },
        { type: 'text', text: 'describe' },
      ],
      _meta: { [CHANNEL_PROMPT_META_KEY]: true },
    });
  });

  // 【補足】data や mimeType が空、または null の画像エントリーは捨てられ、正しい画像だけが送られることを検証する。
  // `null as unknown as ChannelPromptImage` は型チェックを回避して不正な値を混入させるためのキャスト。
  it('drops malformed prompt image entries before the text prompt', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const prompt = vi.fn().mockResolvedValue({});
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = { extMethod: vi.fn(), prompt };

    await bridge.prompt('s-1', 'describe', {
      images: [
        { data: 'AQID', mimeType: 'image/png' },
        { data: '', mimeType: 'image/webp' },
        { data: 'BAUG', mimeType: '' },
        null as unknown as ChannelPromptImage,
      ],
    });

    expect(prompt).toHaveBeenCalledWith({
      sessionId: 's-1',
      prompt: [
        { type: 'image', data: 'AQID', mimeType: 'image/png' },
        { type: 'text', text: 'describe' },
      ],
      _meta: { [CHANNEL_PROMPT_META_KEY]: true },
    });
  });

  // 【補足】_meta.parentToolCallId を持つ agent_message_chunk（サブエージェント内部の出力）は、最終返信に含めないことを検証する。
  it('excludes nested subagent text from the final response', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn(async () => {
        bridge.handleSessionUpdate({
          sessionId: 's-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Nested research report.' },
            _meta: {
              parentToolCallId: 'agent-call-1',
              subagentType: 'Explore',
            },
          },
        });
        bridge.handleSessionUpdate({
          sessionId: 's-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Final answer.' },
          },
        });
      }),
    };

    await expect(bridge.prompt('s-1', 'question')).resolves.toBe(
      'Final answer.',
    );
  });

  // 【補足】qwenDiscreteMessage（ターン本文とは独立した単発メッセージ）として届くバックグラウンド通知は、
  // 最終返信に含めないことを検証する。
  it('excludes discrete background notifications from the final response', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn(async () => {
        bridge.handleSessionUpdate({
          sessionId: 's-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Final answer.' },
          },
        });
        bridge.handleSessionUpdate({
          sessionId: 's-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Background agent "Explore" completed.',
            },
            _meta: {
              source: 'background_notification',
              qwenDiscreteMessage: true,
            },
          },
        });
      }),
    };

    await expect(bridge.prompt('s-1', 'question')).resolves.toBe(
      'Final answer.',
    );
  });

  // 【補足】単発メッセージのうち source が 'vision_bridge_notice'（画像認識ブリッジからの通知）のものは、
  // 例外的に textChunk として流すことを検証する。
  it('emits discrete vision bridge notices as text chunks', () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const textChunks: Array<[string, string]> = [];
    bridge.on('textChunk', (sessionId, text) => {
      textChunks.push([sessionId, text]);
    });

    bridge.handleSessionUpdate({
      sessionId: 's-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Vision bridge cancelled.' },
        _meta: {
          source: 'vision_bridge_notice',
          qwenDiscreteMessage: true,
        },
      },
    });

    expect(textChunks).toEqual([['s-1', 'Vision bridge cancelled.']]);
  });

  // 【補足】source が 'background_notification_response'（バックグラウンドタスク完了後にエージェントが返す応答）の
  // 単発メッセージは、現在のターン本文（textChunk）ではなく 'backgroundResponse' イベントとして別に emit されることを
  // 検証する。確認している点:
  //   1. backgroundTask メタデータが解析され、コンテキストとして渡る
  //   2. 本文が空でも turnComplete: true（+ partial）なら、ターン完了の合図として emit される
  //   3. backgroundTask が無い／taskId が空の旧形式（legacy）は、コンテキスト undefined で emit される
  it('emits a completed background response separately from the active turn', () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const backgroundResponses: unknown[][] = [];
    bridge.on('backgroundResponse', (sessionId, text, context) => {
      backgroundResponses.push([sessionId, text, context]);
    });
    const textChunks: Array<[string, string]> = [];
    bridge.on('textChunk', (sessionId, text) => {
      textChunks.push([sessionId, text]);
    });

    bridge.handleSessionUpdate({
      sessionId: 's-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Background final answer.' },
        _meta: {
          source: 'background_notification_response',
          qwenDiscreteMessage: true,
          backgroundTask: {
            taskId: 'agent-1',
            status: 'completed',
            kind: 'agent',
            label: 'dependency check',
            turnId: 'notification-turn-1',
            turnComplete: false,
          },
        },
      },
    });
    bridge.handleSessionUpdate({
      sessionId: 's-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          source: 'background_notification_response',
          qwenDiscreteMessage: true,
          backgroundTask: {
            taskId: 'agent-1',
            status: 'completed',
            kind: 'agent',
            label: 'dependency check',
            turnComplete: true,
            partial: true,
          },
        },
      },
    });
    for (const backgroundTask of [
      undefined,
      { taskId: '', status: 'completed', kind: 'agent' },
    ]) {
      bridge.handleSessionUpdate({
        sessionId: 's-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Legacy background answer.' },
          _meta: {
            source: 'background_notification_response',
            qwenDiscreteMessage: true,
            ...(backgroundTask ? { backgroundTask } : {}),
          },
        },
      });
    }

    expect(backgroundResponses).toEqual([
      [
        's-1',
        'Background final answer.',
        {
          taskId: 'agent-1',
          status: 'completed',
          kind: 'agent',
          label: 'dependency check',
          turnId: 'notification-turn-1',
          turnComplete: false,
        },
      ],
      [
        's-1',
        '',
        {
          taskId: 'agent-1',
          status: 'completed',
          kind: 'agent',
          label: 'dependency check',
          turnComplete: true,
          partial: true,
        },
      ],
      ['s-1', 'Legacy background answer.', undefined],
      ['s-1', 'Legacy background answer.', undefined],
    ]);
    expect(textChunks).toEqual([]);
  });

  // 【補足】rewritten: true（書き換え済みで別経路から配送される）の背景応答は emit しないことを検証する（二重配送の防止）。
  it('ignores a rewritten background response to avoid duplicate delivery', () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const backgroundResponses: Array<[string, string]> = [];
    bridge.on('backgroundResponse', (sessionId, text) => {
      backgroundResponses.push([sessionId, text]);
    });

    bridge.handleSessionUpdate({
      sessionId: 's-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Background final answer.' },
        _meta: {
          source: 'background_notification_response',
          qwenDiscreteMessage: true,
          rewritten: true,
        },
      },
    });

    expect(backgroundResponses).toEqual([]);
  });

  // 【補足】source が 'slash_command' の出力（例: コンテキスト圧縮の進捗と結果）は、最後の 1 件だけが返信になることを
  // 検証する（連結しない）。
  it('returns only the final slash-command output', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn(async () => {
        bridge.handleSessionUpdate({
          sessionId: 's-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Compressing context...' },
            _meta: { source: 'slash_command' },
          },
        });
        bridge.handleSessionUpdate({
          sessionId: 's-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Context compressed.' },
            _meta: { source: 'slash_command' },
          },
        });
      }),
    };

    await expect(bridge.prompt('s-1', 'question')).resolves.toBe(
      'Context compressed.',
    );
  });

  // 【補足】同じターンでモデルの本文とスラッシュコマンド出力の両方がある場合は、モデルの本文を優先することを検証する。
  it('prefers model text over slash-command output', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn(async () => {
        bridge.handleSessionUpdate({
          sessionId: 's-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Slash output' },
            _meta: { source: 'slash_command' },
          },
        });
        bridge.emit('textChunk', 's-1', 'Model text');
      }),
    };

    await expect(bridge.prompt('s-1', 'question')).resolves.toBe('Model text');
  });

  // 【補足】turnNotice: true のメッセージ（ターン通知。例: スキルは最初の 5 件だけ読み込まれた）は、モデル本文を
  // 置き換えず、本文の前に空行を挟んで付加されることを検証する。
  it('carries a turn notice ahead of the model text instead of shadowing it', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn(async () => {
        bridge.handleSessionUpdate({
          sessionId: 's-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Only the first 5 skills were loaded.',
            },
            _meta: { source: 'slash_command', turnNotice: true },
          },
        });
        bridge.emit('textChunk', 's-1', 'Model text');
      }),
    };

    await expect(bridge.prompt('s-1', 'question')).resolves.toBe(
      'Only the first 5 skills were loaded.\n\nModel text',
    );
  });

  // 【補足】ツール呼び出しによるレスポンス境界で本文バッファがクリアされても、ターン通知は専用バッファにあるので残ることを検証する。
  it('keeps the turn notice when a tool call clears the response chunks', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn(async () => {
        bridge.handleSessionUpdate({
          sessionId: 's-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Only the first 5 skills were loaded.',
            },
            _meta: { source: 'slash_command', turnNotice: true },
          },
        });
        bridge.handleSessionUpdate({
          sessionId: 's-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            kind: 'read',
            title: 'Read',
            status: 'in_progress',
          },
        });
        bridge.emit('textChunk', 's-1', 'Model text');
      }),
    };

    await expect(bridge.prompt('s-1', 'question')).resolves.toBe(
      'Only the first 5 skills were loaded.\n\nModel text',
    );
  });

  // 【補足】per_task モードのタスク結果にも、ターン通知が前置されることを検証する。
  it('keeps the turn notice on the per_task reply', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn(async () => {
        bridge.handleSessionUpdate({
          sessionId: 's-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Only the first 5 skills were loaded.',
            },
            _meta: { source: 'slash_command', turnNotice: true },
          },
        });
        return {
          stopReason: 'end_turn',
          _meta: { 'qwen.channel.taskResult': 'Task done' },
        };
      }),
    };

    await expect(
      bridge.prompt('s-1', 'question', { outputMode: 'per_task' }),
    ).resolves.toBe('Only the first 5 skills were loaded.\n\nTask done');
  });

  // 【補足】本文が無く通知だけのターンでは、末尾に余計な空行（"\n\n"）を付けずに通知だけを返すことを検証する。
  it('does not add a blank paragraph after a notice-only turn', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn(async () => {
        bridge.handleSessionUpdate({
          sessionId: 's-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Only the first 5 skills were loaded.',
            },
            _meta: { source: 'slash_command', turnNotice: true },
          },
        });
        return { stopReason: 'end_turn' };
      }),
    };

    await expect(bridge.prompt('s-1', 'question')).resolves.toBe(
      'Only the first 5 skills were loaded.',
    );
  });

  // 【補足】別セッション（s-2）宛てのターン通知は、このセッション（s-1）の返信に混ざらないことを検証する。
  it('ignores a turn notice for another prompt session', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn(async () => {
        bridge.handleSessionUpdate({
          sessionId: 's-2',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Only the first 5 skills were loaded.',
            },
            _meta: { source: 'slash_command', turnNotice: true },
          },
        });
        bridge.emit('textChunk', 's-1', 'Model text');
      }),
    };

    await expect(bridge.prompt('s-1', 'question')).resolves.toBe('Model text');
  });

  // 【補足】レスポンス境界でスラッシュコマンド出力もクリアされ、境界以降に何も無ければ空文字列が返ることを検証する。
  it('clears slash-command output at response boundaries', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn(async () => {
        bridge.handleSessionUpdate({
          sessionId: 's-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Stale slash output' },
            _meta: { source: 'slash_command' },
          },
        });
        bridge.emit('responseBoundary', 's-1');
      }),
    };

    await expect(bridge.prompt('s-1', 'question')).resolves.toBe('');
  });

  // 【補足】権限確認なしで実行された（auto-approved。status: 'in_progress' で届く）ツール呼び出しでも、
  // レスポンス境界が発生することを検証する。
  it('returns only the final turn text after auto-approved tool calls', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn(async () => {
        bridge.emit('textChunk', 's-1', 'Let me inspect. ');
        bridge.handleSessionUpdate({
          sessionId: 's-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            kind: 'read',
            title: 'Read',
            status: 'in_progress',
          },
        });
        bridge.emit('textChunk', 's-1', 'Final answer.');
      }),
    };

    await expect(bridge.prompt('s-1', 'question')).resolves.toBe(
      'Final answer.',
    );
  });

  // 【補足】ACP 標準のツール種別（kind）は変換せずにそのまま 'toolCall' イベントに載ることを検証する。
  // チャネル側はこの kind を見てリアクションやカード表示を決める。
  it('forwards standard initial ACP tool kinds unchanged', () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const toolCall = vi.fn();
    bridge.on('toolCall', toolCall);

    const kinds = [
      'read',
      'edit',
      'delete',
      'move',
      'search',
      'execute',
      'think',
      'fetch',
      'switch_mode',
      'other',
    ];
    for (const kind of kinds) {
      bridge.handleSessionUpdate({
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: `tool-${kind}`,
          kind,
          title: kind,
          status: 'in_progress',
        },
      });
    }

    expect(toolCall.mock.calls.map(([event]) => event.kind)).toEqual(kinds);
  });

  // 【補足】最初の tool_call では kind が 'other' だったものが、後続の tool_call_update で 'fetch' に精緻化（refine）された
  // 場合、その kind が転送され、さらに kind を省略した後続フレームにも引き継がれること、レスポンス境界は最初の tool_call
  // による 1 回だけであることを検証する。
  it('forwards a refined tool update without creating another response boundary', () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const toolCall = vi.fn();
    const responseBoundary = vi.fn();
    bridge.on('toolCall', toolCall);
    bridge.on('responseBoundary', responseBoundary);

    bridge.handleSessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-web-fetch',
        kind: 'other',
        title: 'web_fetch',
        status: 'pending',
      },
    });
    bridge.handleSessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-web-fetch',
        kind: 'fetch',
        title: 'WebFetch: weather',
        status: 'in_progress',
      },
    });

    bridge.handleSessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-web-fetch',
        title: 'WebFetch: weather',
        status: 'in_progress',
      },
    });

    // The refined kind is retained for later kindless frames, not just the
    // refining one.
    // 精緻化された kind は、精緻化したフレームだけでなく、その後の kind 無しフレームにも引き継がれる。
    expect(toolCall.mock.calls.map(([event]) => event.kind)).toEqual([
      'other',
      'fetch',
      'fetch',
    ]);
    expect(responseBoundary).toHaveBeenCalledOnce();
  });

  // 【補足】ライフサイクル情報（_meta.toolLifecycle）だけで status も content も無い更新は無視され、既知ツールの kind 記録を
  // 消さず、未知の toolCallId（orphan）について新しいカード（toolCall イベント）を作らないことを検証する。
  it('does not reset known tools or create orphan lifecycle cards', () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const toolCall = vi.fn();
    bridge.on('toolCall', toolCall);
    bridge.handleSessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'known',
        kind: 'execute',
        status: 'in_progress',
      },
    });
    toolCall.mockClear();
    for (const toolCallId of ['known', 'orphan'])
      bridge.handleSessionUpdate({
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          _meta: { toolLifecycle: { v: 1, phase: 'ended' } },
        },
      });
    expect(toolCall).not.toHaveBeenCalled();
    expect(bridge.toolCallKindsBySession.get('session-1')?.get('known')).toBe(
      'execute',
    );
  });

  // 【補足】kind を省略した完了（completed）の tool_call_update に、最初の tool_call で記録した kind（execute）が補完される
  // ことを検証する。あわせて、イベントの title / rawInput は完了更新自身の値（無ければ空 / undefined）で、最初のフレームから
  // 引き継がれないこと、完了で kind 記録が消えること（メモリリーク防止）、完了更新ではレスポンス境界が起きないことも確認する。
  // 【推測】$SECRET を含むコマンドや出力をテストデータに使っているのは、それらがイベントに漏れないことを示すため。
  it('restores the initial kind on a kindless terminal tool update', () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const toolCall = vi.fn();
    const responseBoundary = vi.fn();
    bridge.on('toolCall', toolCall);
    bridge.on('responseBoundary', responseBoundary);

    bridge.handleSessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-shell',
        kind: 'execute',
        title: 'Run shell: echo $SECRET',
        status: 'in_progress',
        rawInput: { command: 'echo $SECRET' },
      },
    });
    toolCall.mockClear();
    responseBoundary.mockClear();

    bridge.handleSessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-shell',
        status: 'completed',
        content: [
          { type: 'content', content: { type: 'text', text: 'secret' } },
        ],
        rawOutput: 'secret',
      },
    });

    expect(toolCall).toHaveBeenCalledOnce();
    expect(toolCall).toHaveBeenCalledWith({
      sessionId: 'session-1',
      toolCallId: 'tool-shell',
      kind: 'execute',
      title: '',
      status: 'completed',
      rawInput: undefined,
    });
    expect(responseBoundary).not.toHaveBeenCalled();
    expect(bridge.toolCallKindsBySession.has('session-1')).toBe(false);
  });

  // 【補足】最初から completed で届いた tool_call の kind は記録しないことを検証する（後続の更新が来ないので、記録すると残り続ける）。
  it('does not retain kinds from terminal initial tool calls', () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;

    bridge.handleSessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-search',
        kind: 'search',
        title: 'Search',
        status: 'completed',
      },
    });

    expect(bridge.toolCallKindsBySession.has('session-1')).toBe(false);
  });

  // 【補足】kind 無しの in_progress 更新でシェル進捗（shellProgress）だけを運ぶもの（ハートビート）は無視され、
  // 追加の toolCall イベントもレスポンス境界も発生しないことを検証する（DaemonChannelBridge と同じガード）。
  it('ignores meta-only shell progress heartbeats', () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const toolCall = vi.fn();
    const responseBoundary = vi.fn();
    bridge.on('toolCall', toolCall);
    bridge.on('responseBoundary', responseBoundary);

    bridge.handleSessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-shell',
        kind: 'execute',
        title: 'Run shell',
        status: 'in_progress',
      },
    });
    bridge.handleSessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-shell',
        status: 'in_progress',
        _meta: {
          toolName: 'run_shell_command',
          shellProgress: { type: 'shell_progress', elapsedMs: 1_000 },
        },
      },
    });

    expect(toolCall).toHaveBeenCalledOnce();
    expect(toolCall).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'execute', title: 'Run shell' }),
    );
    expect(responseBoundary).toHaveBeenCalledOnce();
  });

  // 【補足】サブエージェント進捗（subagentProgress: true）のハートビートも同様に無視されることを検証する。
  it('ignores meta-only subagent progress heartbeats', () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const toolCall = vi.fn();
    const responseBoundary = vi.fn();
    bridge.on('toolCall', toolCall);
    bridge.on('responseBoundary', responseBoundary);

    bridge.handleSessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-agent',
        kind: 'other',
        title: 'Agent: explore',
        status: 'in_progress',
      },
    });
    bridge.handleSessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-agent',
        status: 'in_progress',
        _meta: {
          subagentType: 'Explore',
          provenance: 'subagent',
          subagentProgress: true,
        },
      },
    });

    expect(toolCall).toHaveBeenCalledOnce();
    expect(toolCall).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'other', title: 'Agent: explore' }),
    );
    expect(responseBoundary).toHaveBeenCalledOnce();
  });

  // 【補足】進捗メタデータを持っていても、kind が明示された完了更新はハートビートではないので転送されることを検証する。
  it('forwards kindful terminal updates that carry shell progress metadata', () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const toolCall = vi.fn();
    bridge.on('toolCall', toolCall);

    bridge.handleSessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-shell',
        kind: 'execute',
        status: 'completed',
        _meta: {
          shellProgress: { type: 'shell_progress', elapsedMs: 1_000 },
        },
      },
    });

    expect(toolCall).toHaveBeenCalledOnce();
    expect(toolCall).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'execute', status: 'completed' }),
    );
  });

  // 【補足】status が completed（pending / in_progress ではない）の tool_call はレスポンス境界を起こさず、
  // 前後のテキストが連結されて残ることを検証する。
  it('preserves text when tool calls are not pending', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn(async () => {
        bridge.emit('textChunk', 's-1', 'Before. ');
        bridge.handleSessionUpdate({
          sessionId: 's-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            kind: 'search',
            title: 'Search',
            status: 'completed',
          },
        });
        bridge.emit('textChunk', 's-1', 'After.');
      }),
    };

    await expect(bridge.prompt('s-1', 'question')).resolves.toBe(
      'Before. After.',
    );
  });

  // 【補足】plan 更新（TODO リストの更新）もレスポンス境界として扱い、それ以前のテキストを返信から除くことを検証する。
  // 【推測】TodoWrite だけのラウンドでは pending の tool_call 境界が届かないことがあり、前置きの文が返信に残ってしまうため。
  it('treats plan updates as turn boundaries for TodoWrite-only rounds', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn(async () => {
        bridge.emit('textChunk', 's-1', 'Updating todos. ');
        bridge.handleSessionUpdate({
          sessionId: 's-1',
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'Task', status: 'pending' }],
          },
        });
        bridge.emit('textChunk', 's-1', 'Done.');
      }),
    };

    await expect(bridge.prompt('s-1', 'question')).resolves.toBe('Done.');
  });

  // 【補足】権限要求（requestPermission）もレスポンス境界として扱うことを検証する。'permissionRequest' リスナーで
  // 即座に許可を返し、ターンを先へ進めている。
  it('treats permission requests as turn boundaries', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.child = { killed: false, exitCode: null };
    bridge.on('permissionRequest', (event) => {
      void bridge.respondToPermission(event.requestId, {
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      });
    });
    bridge.connection = {
      extMethod: vi.fn(),
      prompt: vi.fn(async () => {
        bridge.emit('textChunk', 's-1', 'I need permission. ');
        await bridge.requestPermission({
          sessionId: 's-1',
          toolCall: {
            toolCallId: 'tool-1',
            kind: 'shell',
            title: 'Run command',
          },
          options: [{ optionId: 'proceed_once', name: 'Allow' }],
        });
        bridge.emit('textChunk', 's-1', 'Final answer.');
      }),
    };

    await expect(bridge.prompt('s-1', 'question')).resolves.toBe(
      'Final answer.',
    );
  });

  // 【補足】channel_loop ツールのハンドラー解決: canHandle が false を返すハンドラーしか無ければ、そのセッションでは
  // 例外になることを検証する。
  it('rejects channel loop tool calls when no handler matches the session', () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.channelLoopToolHandlers = [
      {
        canHandle: () => false,
        create: vi.fn(),
        list: vi.fn(),
        cancel: vi.fn(),
      },
    ];

    expect(() => bridge.resolveChannelLoopToolHandler('s-2')).toThrow(
      'No channel loop handler matched session s-2.',
    );
  });

  // 【補足】canHandle を省略したハンドラーが 1 つだけ登録されている場合は、それを使うことを検証する。
  it('uses the only channel loop tool handler when canHandle is omitted', () => {
    const handler: ChannelLoopToolHandler = {
      create: vi.fn(),
      list: vi.fn(),
      cancel: vi.fn(),
    };
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    bridge.channelLoopToolHandlers = [handler];

    expect(bridge.resolveChannelLoopToolHandler('s-1')).toBe(handler);
  });

  // 【補足】子の stderr に `[perf] acp agent event loop stall: max=...ms` が出て、停止時間が ACP_EVENT_LOOP_STALL_RESTART_MS
  // を超えたら、子を SIGKILL し、接続断（isConnected が false）と 'disconnected' イベントになることを検証する。
  // kill のモックで 'exit' を発火させ、実プロセスが終了したときの流れを再現している。
  it('kills the ACP child when it reports a large event loop stall', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    });
    const disconnected = vi.fn();
    bridge.on('disconnected', disconnected);

    await bridge.start();
    const proc = child.instances[0]!;
    proc.kill.mockImplementation(() => {
      proc.killed = true;
      proc.emit('exit', null, 'SIGKILL');
      return true;
    });

    proc.stderr.write(
      `[perf] acp agent event loop stall: max=${ACP_EVENT_LOOP_STALL_RESTART_MS + 1000}ms\n`,
    );

    expect(proc.kill).toHaveBeenCalledTimes(1);
    expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
    expect(bridge.isConnected).toBe(false);
    expect(disconnected).toHaveBeenCalledWith(null, 'SIGKILL');
  });

  // 【補足】stderr の 1 回の data に複数行がまとめて届き、停止ログが先頭行でない場合でも検出することを検証する。
  it('kills the ACP child when a stall line is coalesced with prior stderr', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    });

    await bridge.start();
    const proc = child.instances[0]!;

    proc.stderr.write(
      `debug line\n[perf] acp agent event loop stall: max=${ACP_EVENT_LOOP_STALL_RESTART_MS + 1000}ms\n`,
    );

    expect(proc.kill).toHaveBeenCalledTimes(1);
    expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
  });

  // 【補足】閾値未満の停止警告では子を kill しないことを検証する。
  it('does not kill the ACP child for a small event loop stall warning', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    });

    await bridge.start();
    const proc = child.instances[0]!;

    proc.stderr.write(
      `[perf] acp agent event loop stall: max=${ACP_EVENT_LOOP_STALL_RESTART_MS - 1000}ms\n`,
    );

    expect(proc.kill).not.toHaveBeenCalled();
  });

  // 【補足】`[perf]` で始まらない行は、同じ文言を含んでいても停止ログとみなさないことを検証する（誤検出による不要な再起動の防止）。
  it('ignores non-perf stderr that mentions an event loop stall', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    });

    await bridge.start();
    const proc = child.instances[0]!;

    proc.stderr.write(
      `debug: acp agent event loop stall: max=${ACP_EVENT_LOOP_STALL_RESTART_MS + 1000}ms\n`,
    );

    expect(proc.kill).not.toHaveBeenCalled();
  });

  // 【補足】既に kill 済みの子に対しては、再度 kill しないことを検証する。
  it('does not kill the ACP child again after it is already killed', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    });

    await bridge.start();
    const proc = child.instances[0]!;
    proc.killed = true;

    proc.stderr.write(
      `[perf] acp agent event loop stall: max=${ACP_EVENT_LOOP_STALL_RESTART_MS + 1000}ms\n`,
    );

    expect(proc.kill).not.toHaveBeenCalled();
  });

  // 【補足】子からの権限要求を自動承認せず、'permissionRequest' イベントでチャネルへ中継することを検証する。
  // チャネルが respondToPermission() で回答すると子への応答が解決して 'permissionResolved' が出ること、
  // 同じ requestId への 2 回目の回答は false（解決済み）になることも確認する。
  // `await Promise.resolve()` はマイクロタスクを 1 回進め、非同期処理がイベント発火まで進むのを待つための書き方。
  it('relays ACP permission requests instead of auto-approving them', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    });
    const permissionRequest = vi.fn();
    const permissionResolved = vi.fn();
    bridge.on('permissionRequest', permissionRequest);
    bridge.on('permissionResolved', permissionResolved);

    await bridge.start();
    const request = {
      sessionId: 'session-1',
      toolCall: {
        toolCallId: 'tool-1',
        kind: 'shell',
        title: 'Run command',
      },
      options: [
        { optionId: 'proceed_once', name: 'Allow' },
        { optionId: 'cancel', name: 'Deny' },
      ],
    };

    const pending = child.clients[0]!.requestPermission(request);
    await Promise.resolve();

    expect(permissionRequest).toHaveBeenCalledTimes(1);
    const event = permissionRequest.mock.calls[0]![0];
    expect(event).toMatchObject({
      sessionId: 'session-1',
      request,
    });
    expect(event.requestId).toMatch(/^acp-permission-/);

    const response = { outcome: { outcome: 'selected', optionId: 'cancel' } };
    await expect(
      (
        bridge as unknown as TestableAcpBridge & {
          respondToPermission(
            requestId: string,
            response: typeof response,
          ): Promise<boolean>;
        }
      ).respondToPermission(event.requestId, response),
    ).resolves.toBe(true);
    await expect(pending).resolves.toEqual(response);
    expect(permissionResolved).toHaveBeenCalledWith({
      requestId: event.requestId,
      outcome: response.outcome,
    });
    await expect(
      (
        bridge as unknown as TestableAcpBridge & {
          respondToPermission(
            requestId: string,
            response: typeof response,
          ): Promise<boolean>;
        }
      ).respondToPermission(event.requestId, response),
    ).resolves.toBe(false);
  });

  // 【補足】'permissionRequest' のリスナー内で同期的に respondToPermission() を呼んでも動くことを検証する。
  // pendingPermissions への登録が emit より先に行われていることが前提（逆だと要求が見つからず取りこぼす）。
  it('allows permission request listeners to respond synchronously', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    });
    const response: RequestPermissionResponse = {
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    };
    bridge.on('permissionRequest', (event) => {
      void bridge.respondToPermission(event.requestId, response);
    });

    await bridge.start();
    const pending = child.clients[0]!.requestPermission({
      sessionId: 'session-1',
      toolCall: {
        toolCallId: 'tool-1',
        kind: 'shell',
        title: 'Run command',
      },
      options: [{ optionId: 'proceed_once', name: 'Allow' }],
    });

    await expect(pending).resolves.toEqual(response);
  });

  // 【補足】sessionId が無い権限要求では、toolCallId をセッションキーの代わりに使うことを検証する。
  it('falls back to the tool call id for permission requests without a session id', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    });
    const permissionRequest = vi.fn();
    bridge.on('permissionRequest', permissionRequest);

    await bridge.start();
    const pending = child.clients[0]!.requestPermission({
      toolCall: {
        toolCallId: 'tool-1',
        kind: 'shell',
        title: 'Run command',
      },
      options: [{ optionId: 'cancel', name: 'Deny' }],
    });
    await Promise.resolve();

    const event = permissionRequest.mock.calls[0]![0];
    expect(event.sessionId).toBe('tool-1');
    await bridge.respondToPermission(event.requestId, {
      outcome: { outcome: 'cancelled' },
    });
    await expect(pending).resolves.toEqual({
      outcome: { outcome: 'cancelled' },
    });
  });

  // 【補足】cancelSession() で子にキャンセルを送り、そのセッションの待機中権限要求だけを cancelled で解決し、
  // 他セッション（session-2）の要求はそのまま回答可能であることを検証する。
  it('resolves matching pending permissions as cancelled when a session is cancelled', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    });
    const permissionRequest = vi.fn();
    const permissionResolved = vi.fn();
    bridge.on('permissionRequest', permissionRequest);
    bridge.on('permissionResolved', permissionResolved);

    await bridge.start();
    const first = requestPermission('session-1', 'tool-1');
    const second = requestPermission('session-2', 'tool-2');
    await Promise.resolve();

    const firstEvent = permissionRequest.mock.calls[0]![0];
    const secondEvent = permissionRequest.mock.calls[1]![0];
    await bridge.cancelSession('session-1');

    expect(child.connections[0]!.cancel).toHaveBeenCalledWith({
      sessionId: 'session-1',
    });
    await expect(first).resolves.toEqual({
      outcome: { outcome: 'cancelled' },
    });
    expect(permissionResolved).toHaveBeenCalledWith({
      requestId: firstEvent.requestId,
      outcome: { outcome: 'cancelled' },
    });
    expect(permissionResolved).not.toHaveBeenCalledWith({
      requestId: secondEvent.requestId,
      outcome: { outcome: 'cancelled' },
    });

    const response: RequestPermissionResponse = {
      outcome: { outcome: 'selected', optionId: 'cancel' },
    };
    await expect(
      bridge.respondToPermission(secondEvent.requestId, response),
    ).resolves.toBe(true);
    await expect(second).resolves.toEqual(response);
  });

  // 【補足】バックグラウンドワークフローの承認要求（_meta.backgroundWorkflowApproval）は、フォアグラウンドのターンとは
  // 独立しているため:
  //   - レスポンス境界を起こさない（境界はフォアグラウンドの要求による 1 回だけ）
  //   - cancelSession() では解決されない（解決されるのはフォアグラウンドの要求だけ）
  //   - 対応するツールの tool_call_update が failed / completed になった時点で cancelled として解決される
  // ことを検証する。child.clients[0]!.sessionUpdate(...) は、子から session/update 通知が届いた状況を再現している。
  it('keeps a detached workflow approval through prompt cancellation until its tool update', async () => {
    const bridge = new AcpBridge({ cliEntryPath: '/tmp/qwen', cwd: '/tmp' });
    const permissionResolved = vi.fn();
    const responseBoundary = vi.fn();
    bridge.on('permissionResolved', permissionResolved);
    bridge.on('responseBoundary', responseBoundary);

    await bridge.start();
    const foreground = requestPermission('session-1', 'tool-1');
    const workflow = child.clients[0]!.requestPermission({
      sessionId: 'session-1',
      toolCall: {
        toolCallId: 'workflow-tool',
        kind: 'shell',
        title: 'Workflow tool',
        _meta: { workflowApproval: true, backgroundWorkflowApproval: true },
      },
      options: [{ optionId: 'cancel', name: 'Deny' }],
    });
    expect(responseBoundary).toHaveBeenCalledTimes(1);

    await bridge.cancelSession('session-1');
    await expect(foreground).resolves.toEqual({
      outcome: { outcome: 'cancelled' },
    });
    expect(permissionResolved).toHaveBeenCalledTimes(1);

    child.clients[0]!.sessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'workflow-tool',
        status: 'failed',
        _meta: { workflowApproval: true, backgroundWorkflowApproval: true },
      },
    });
    await expect(workflow).resolves.toEqual({
      outcome: { outcome: 'cancelled' },
    });
    expect(permissionResolved).toHaveBeenCalledTimes(2);
  });

  // 【補足】チャネルが ACP_PERMISSION_RESPONSE_TIMEOUT_MS 以内に回答しなければ、権限要求は cancelled で解決され、
  // タイムアウトのログが出ることを検証する。start() は実タイマーで済ませてから偽タイマーに切り替えている
  // （start() 内の 1 秒待ちを実時間で通すため）。
  it('resolves pending permissions as cancelled after the response timeout', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    });
    const permissionRequest = vi.fn();
    const permissionResolved = vi.fn();
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    bridge.on('permissionRequest', permissionRequest);
    bridge.on('permissionResolved', permissionResolved);

    await bridge.start();

    vi.useFakeTimers();
    try {
      const pending = child.clients[0]!.requestPermission({
        sessionId: 'session-1',
        toolCall: {
          toolCallId: 'tool-1',
          kind: 'shell',
          title: 'Run command',
        },
        options: [{ optionId: 'cancel', name: 'Deny' }],
      });
      await Promise.resolve();
      const event = permissionRequest.mock.calls[0]![0];

      await vi.advanceTimersByTimeAsync(ACP_PERMISSION_RESPONSE_TIMEOUT_MS);

      await expect(pending).resolves.toEqual({
        outcome: { outcome: 'cancelled' },
      });
      expect(permissionResolved).toHaveBeenCalledWith({
        requestId: event.requestId,
        outcome: { outcome: 'cancelled' },
      });
      expect(stderr.mock.calls.join('')).toContain(
        `[AcpBridge] permission request ${event.requestId} timed out after ${ACP_PERMISSION_RESPONSE_TIMEOUT_MS}ms (session=session-1)`,
      );
    } finally {
      stderr.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】子プロセスが終了（'exit'）したら、待機中の権限要求はすべて cancelled で解決されることを検証する
  // （回答を届ける相手がいなくなるので、宙づりのまま残さない）。
  it('resolves pending permissions as cancelled when the ACP child exits', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    });
    const permissionRequest = vi.fn();
    const permissionResolved = vi.fn();
    bridge.on('permissionRequest', permissionRequest);
    bridge.on('permissionResolved', permissionResolved);

    await bridge.start();
    const pending = child.clients[0]!.requestPermission({
      sessionId: 'session-1',
      toolCall: {
        toolCallId: 'tool-1',
        kind: 'shell',
        title: 'Run command',
      },
      options: [{ optionId: 'cancel', name: 'Deny' }],
    });
    await Promise.resolve();
    const event = permissionRequest.mock.calls[0]![0];

    child.instances[0]!.emit('exit', 1, null);

    await expect(pending).resolves.toEqual({
      outcome: { outcome: 'cancelled' },
    });
    expect(permissionResolved).toHaveBeenCalledWith({
      requestId: event.requestId,
      outcome: { outcome: 'cancelled' },
    });
  });

  // 【補足】stop() で待機中の権限要求が cancelled で解決され、セッション台帳とバインディングトークンもクリアされることを検証する。
  it('resolves pending permissions as cancelled on stop', async () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;

    await bridge.start();
    bridge.knownSessionIds.add('session-1');
    bridge.sessionBindingTokens.set('session-1', {});
    const pending = child.clients[0]!.requestPermission({
      sessionId: 'session-1',
      toolCall: {
        toolCallId: 'tool-1',
        kind: 'shell',
        title: 'Run command',
      },
      options: [{ optionId: 'cancel', name: 'Deny' }],
    });
    await Promise.resolve();

    bridge.stop();

    await expect(pending).resolves.toEqual({
      outcome: { outcome: 'cancelled' },
    });
    expect(bridge.knownSessionIds.size).toBe(0);
    expect(bridge.sessionBindingTokens.size).toBe(0);
  });
});

// 【補足】環境変数 QWEN_CHANNEL_TOOL_DIAG=1 のときだけ出る、channel_loop MCP フレーム（tools/list・tools/call）の
// 診断ログのテスト群。ログにはメソッド名・ツール名・件数・バインド状態・所有チャネル・エラー概要だけが出る
// （実装は AcpBridge.ts の logChannelToolDiagnostic()）。
describe('AcpBridge channel tool diagnostics', () => {
  const DIAG_ENV = 'QWEN_CHANNEL_TOOL_DIAG';

  // 【補足】診断テストで触る private メンバーの型。sessionOwners はセッション ID → 所有チャネル ID の対応表。
  type DiagnosticsBridge = {
    channelLoopMcpBoundSessions: Set<string>;
    knownSessionIds: Set<string>;
    sessionOwners: Map<string, string>;
    channelLoopMcpServer: unknown;
    handleClientMcpMessage(
      params: Record<string, unknown>,
    ): Promise<Record<string, unknown>>;
  };

  // 【補足】's-known' を既知セッション（所有者 qqbot-main）として登録したブリッジを作る。バインド台帳には入れないので、
  // 各テストで必要に応じて追加する。
  function diagBridge(handleMessage: ReturnType<typeof vi.fn>) {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as DiagnosticsBridge;
    bridge.channelLoopMcpServer = { handleMessage };
    bridge.knownSessionIds.add('s-known');
    bridge.sessionOwners.set('s-known', 'qqbot-main');
    return bridge;
  }

  // 【補足】子から届く client_mcp/message フレームを再現する。sessionId が undefined なら条件付きスプレッドでキーごと省く。
  function frame(
    bridge: DiagnosticsBridge,
    payload: Record<string, unknown>,
    sessionId?: string,
  ) {
    return bridge.handleClientMcpMessage({
      server: CHANNEL_LOOP_MCP_SERVER_NAME,
      payload,
      ...(sessionId === undefined ? {} : { sessionId }),
    });
  }

  // 【補足】診断スイッチを ON にした状態で run を実行し、その間の stderr 出力を文字列で返す。
  // 環境変数と spy は finally で必ず元に戻す。
  async function capture(run: () => Promise<void>): Promise<string> {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const previous = process.env[DIAG_ENV];
    process.env[DIAG_ENV] = '1';
    try {
      await run();
      return stderr.mock.calls.map((call) => String(call[0])).join('');
    } finally {
      stderr.mockRestore();
      if (previous === undefined) delete process.env[DIAG_ENV];
      else process.env[DIAG_ENV] = previous;
    }
  }

  // 【補足】スイッチ OFF（環境変数なし）のときは何も出力しないことを検証する（フレームごとのホットパスなので既定は無効）。
  it('writes nothing while the switch is off', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const previous = process.env[DIAG_ENV];
    delete process.env[DIAG_ENV];
    try {
      const bridge = diagBridge(
        vi.fn().mockResolvedValue({
          jsonrpc: '2.0',
          id: 1,
          result: { tools: [] },
        }),
      );
      await frame(
        bridge,
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        's-known',
      );
      expect(stderr.mock.calls.join('')).not.toContain('channel-tool-diag');
    } finally {
      stderr.mockRestore();
      if (previous !== undefined) process.env[DIAG_ENV] = previous;
    }
  });

  // 【補足】説明対象外のメソッド（notifications/initialized 等）ではログを出さないことを検証する。
  it('skips methods it does not explain', async () => {
    const bridge = diagBridge(vi.fn().mockResolvedValue(undefined));
    const output = await capture(async () => {
      await frame(
        bridge,
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        's-known',
      );
    });
    expect(output).not.toContain('channel-tool-diag');
  });

  // 【補足】tools/list の診断に、ツール件数・バインド済みか・既知か・所有チャネルが出ることを検証する。
  it('prints the listed tool count for a bound session and its owner', async () => {
    const bridge = diagBridge(
      vi.fn().mockResolvedValue({
        jsonrpc: '2.0',
        id: 1,
        result: { tools: [{ name: 'a' }, { name: 'b' }] },
      }),
    );
    bridge.channelLoopMcpBoundSessions.add('s-known');
    const output = await capture(async () => {
      await frame(
        bridge,
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        's-known',
      );
    });
    expect(output).toContain('method=tools/list');
    expect(output).toContain('tools=2');
    expect(output).toContain('bound=true');
    expect(output).toContain('known=true');
    expect(output).toContain('owner=qqbot-main');
  });

  // 【補足】tools/call の診断に、ツール名と result.isError（ツール側のエラー）が出て、JSON-RPC エラーは none になることを検証する。
  it('prints the tool name and result error state for a tools/call', async () => {
    const bridge = diagBridge(
      vi.fn().mockResolvedValue({
        jsonrpc: '2.0',
        id: 1,
        result: { isError: true, content: [{ type: 'text', text: 'bad' }] },
      }),
    );
    bridge.channelLoopMcpBoundSessions.add('s-known');
    const output = await capture(async () => {
      await frame(
        bridge,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'qq_recall_message', arguments: {} },
        },
        's-known',
      );
    });
    expect(output).toContain('tool=qq_recall_message');
    expect(output).toContain('isError=true');
    expect(output).toContain('rpcError=none');
  });

  // 【補足】JSON-RPC の error 応答（ツール呼び出しそのものの失敗）の場合も isError=true になり、エラーメッセージが出ることを検証する。
  it('prints the JSON-RPC error arm of a failed tools/call', async () => {
    const bridge = diagBridge(
      vi.fn().mockResolvedValue({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32603, message: 'cron must be a non-empty string.' },
      }),
    );
    bridge.channelLoopMcpBoundSessions.add('s-known');
    const output = await capture(async () => {
      await frame(
        bridge,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'channel_loop_create', arguments: {} },
        },
        's-known',
      );
    });
    expect(output).toContain('tool=channel_loop_create');
    expect(output).toContain('isError=true');
    expect(output).toContain('rpcError=');
    expect(output).toContain('cron must be a non-empty string.');
  });

  // 【補足】バインド前だが既知のセッションでは、フレームが運んだ ID（carried id）から所有チャネルを診断用に解決することを
  // 検証する（bound=false でも owner は表示される）。
  it('resolves an owner for a known-but-unbound session from the carried id', async () => {
    const bridge = diagBridge(
      vi.fn().mockResolvedValue({
        jsonrpc: '2.0',
        id: 1,
        result: { tools: [] },
      }),
    );
    const output = await capture(async () => {
      await frame(
        bridge,
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        's-known',
      );
    });
    expect(output).toContain('bound=false');
    expect(output).toContain('known=true');
    expect(output).toContain('owner=qqbot-main');
  });

  // 【補足】既知台帳にもバインド台帳にも無い ID には、sessionOwners に値があっても所有者を表示しないことを検証する
  // （フレームの自己申告 ID を信用しない）。
  it('does not grant an owner to an id in neither ledger', async () => {
    const bridge = diagBridge(
      vi.fn().mockResolvedValue({
        jsonrpc: '2.0',
        id: 1,
        result: { tools: [] },
      }),
    );
    bridge.sessionOwners.set('s-unknown', 'qqbot-main');
    const output = await capture(async () => {
      await frame(
        bridge,
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        's-unknown',
      );
    });
    expect(output).toContain('known=false');
    expect(output).toContain('owner=<none>');
  });

  // 【補足】ツール名はモデルや子プロセスの影響を受けうる値なので、ANSI エスケープを除去し、長さを切り詰めてから
  // ログに出すことを検証する（ログ偽装・肥大化の防止）。
  it('sanitizes and caps an attacker-influenced tool name', async () => {
    const bridge = diagBridge(
      vi.fn().mockResolvedValue({
        jsonrpc: '2.0',
        id: 1,
        result: { isError: false },
      }),
    );
    bridge.channelLoopMcpBoundSessions.add('s-known');
    const output = await capture(async () => {
      await frame(
        bridge,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: `\u001b[31m${'x'.repeat(200)}`,
            arguments: {},
          },
        },
        's-known',
      );
    });
    expect(output).not.toContain('\u001b');
    expect(output.length).toBeLessThan(600);
  });
});

// One bridge can serve several channels, and each channel registers the same
// tool names, so registration must scope tools by owner instead of dropping
// the second channel's copy. A session sees channel tools only after this
// bridge bound the channel_loop server to it.
//
// 日本語
// 1 つのブリッジが複数のチャネルを担当でき、各チャネルは同じツール名を登録するので、登録時に 2 つ目のチャネルの
// コピーを捨てるのではなく、所有者（owner）ごとにツールを区別して保持しなければならない。セッションがチャネル
// ツールを見られるのは、このブリッジがそのセッションに channel_loop サーバーをバインドした後だけである。
// 【補足】ここでは sourceId（チャネルインスタンス ID）付きで newSession() したセッションが、その owner のツールだけを
// tools/list で見て tools/call で実行できることを、実際のバインド処理（runtime-add はモックで成功させる）を通して検証する。
describe('AcpBridge adapter channel tools', () => {
  // 【補足】このテスト群で使う private メンバーの型。
  type Internals = {
    registerChannelTool(tool: ChannelToolDefinition): void;
    sessionOwners: Map<string, string>;
    channelLoopMcpBoundSessions: Set<string>;
    knownSessionIds: Set<string>;
    child: { killed: boolean; exitCode: number | null } | null;
    connection: {
      extMethod: ReturnType<typeof vi.fn>;
      newSession: ReturnType<typeof vi.fn>;
    } | null;
    newSession(cwd: string, options?: { sourceId?: string }): Promise<string>;
    registerChannelLoopToolHandler(handler: ChannelLoopToolHandler): void;
    handleClientMcpMessage(
      params: Record<string, unknown>,
    ): Promise<Record<string, unknown>>;
  };

  function internals(bridge: AcpBridge): Internals {
    return bridge as unknown as Internals;
  }

  // 【補足】どのツールのハンドラーが実行されたかを marker で記録する配列（各テストの冒頭でリセットする）。
  let calls: string[] = [];

  // 【補足】テスト用のツール定義を作る。description と実行結果に marker を使い、どのコピーが選ばれたかを判別できる
  // ようにする。owner を省略すると全チャネル共通（ownerless）のツールになる。
  function tool(name: string, owner: string | undefined, marker: string) {
    return {
      name,
      description: marker,
      inputSchema: { type: 'object', properties: {} },
      ...(owner === undefined ? {} : { owner }),
      handler: async () => {
        calls.push(marker);
        return marker;
      },
    };
  }

  /** Register tools, then bind sessions through the real session-scoped add. （ツールを登録してから、本物のセッション単位 runtime-add でセッションをバインドする） */
  async function bridged(
    tools: ChannelToolDefinition[],
    sessions: Array<{ sessionId: string; sourceId?: string }>,
  ): Promise<Internals> {
    const bridge = internals(
      new AcpBridge({ cliEntryPath: '/tmp/qwen', cwd: '/tmp' }),
    );
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn().mockResolvedValue({}),
      newSession: vi.fn(),
    };
    for (const entry of tools) bridge.registerChannelTool(entry);
    for (const session of sessions) {
      bridge.connection.newSession.mockResolvedValueOnce({
        sessionId: session.sessionId,
      });
      await bridge.newSession(
        '/tmp',
        session.sourceId === undefined
          ? undefined
          : { sourceId: session.sourceId },
      );
    }
    return bridge;
  }

  // 【補足】client_mcp/message フレームを送るヘルパー群。listTools は tools/list の結果から description（= marker）の
  // 一覧を、callTool は tools/call の応答 payload を返す。
  const frame = (
    bridge: Internals,
    payload: Record<string, unknown>,
    sessionId?: string,
  ) =>
    bridge.handleClientMcpMessage({
      server: CHANNEL_LOOP_MCP_SERVER_NAME,
      payload,
      ...(sessionId === undefined ? {} : { sessionId }),
    });

  const listTools = async (bridge: Internals, sessionId?: string) => {
    const response = (await frame(
      bridge,
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      sessionId,
    )) as { payload: { result: { tools: Array<{ description: string }> } } };
    return response.payload.result.tools.map((entry) => entry.description);
  };

  const callTool = async (
    bridge: Internals,
    name: string,
    sessionId?: string,
  ) => {
    const response = (await frame(
      bridge,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name, arguments: {} },
      },
      sessionId,
    )) as {
      payload: {
        result?: { content?: Array<{ text: string }>; isError?: boolean };
        error?: { message: string };
      };
    };
    return response.payload;
  };

  // 【補足】同名ツール（shared_tool）を bot-a・bot-b・owner 無しの 3 つ登録したとき、各セッションには自分のチャネルの
  // コピーだけが見え、実行もそのコピーのハンドラーに振り分けられることを検証する。
  it('resolves a bound session to its own channel tool and handler', async () => {
    calls = [];
    const bridge = await bridged(
      [
        tool('shared_tool', 'bot-a', 'owned-a'),
        tool('shared_tool', 'bot-b', 'owned-b'),
        tool('shared_tool', undefined, 'global'),
      ],
      [
        { sessionId: 's-a', sourceId: 'bot-a' },
        { sessionId: 's-b', sourceId: 'bot-b' },
      ],
    );

    // Each channel's session sees its own copy; the ownerless twin is shadowed.
    // 各チャネルのセッションには自分のコピーが見え、owner 無しの同名ツールは隠される（shadowed）。
    expect(await listTools(bridge, 's-a')).toEqual(['owned-a']);
    expect(await listTools(bridge, 's-b')).toEqual(['owned-b']);

    expect(await callTool(bridge, 'shared_tool', 's-a')).toMatchObject({
      result: { content: [{ type: 'text', text: 'owned-a' }] },
    });
    expect(await callTool(bridge, 'shared_tool', 's-b')).toMatchObject({
      result: { content: [{ type: 'text', text: 'owned-b' }] },
    });
    expect(calls).toEqual(['owned-a', 'owned-b']);
  });

  // 【補足】自分のチャネルが同名ツールを登録していなければ、owner 無しのツールが提供されることを検証する。
  it('offers an ownerless tool to a bound session whose channel registered none', async () => {
    calls = [];
    const bridge = await bridged(
      [tool('shared_tool', undefined, 'global')],
      [{ sessionId: 's-plain', sourceId: 'bot-plain' }],
    );

    expect(await listTools(bridge, 's-plain')).toEqual(['global']);
    expect(await callTool(bridge, 'shared_tool', 's-plain')).toMatchObject({
      result: { content: [{ type: 'text', text: 'global' }] },
    });
    expect(calls).toEqual(['global']);
  });

  // 【補足】バインドされていないセッション（ID 無し、または偽造・失効した ID）にはツールを一切見せず、
  // 呼び出しもエラーにすることを検証する。
  it('exposes nothing and fails the call for an unbound session', async () => {
    calls = [];
    const bridge = await bridged(
      [tool('qq_recall_message', 'qqbot-main', 'qq-moderation')],
      [{ sessionId: 's-qq', sourceId: 'qqbot-main' }],
    );

    // The bound session resolves...
    // バインド済みのセッションは解決される……
    expect(await listTools(bridge, 's-qq')).toEqual(['qq-moderation']);

    // ...but a frame with no session, or a forged/stale one, resolves to
    // nothing — no channel tools, and no process-wide single-owner fallback.
    // ……が、セッション無しのフレームや、偽造・失効したセッション ID のフレームは何にも解決されない。
    // チャネルツールは見えず、プロセス全体で所有者が 1 つしか無い場合のフォールバックも無い。
    expect(await listTools(bridge)).toEqual([]);
    expect(await listTools(bridge, 's-forged')).toEqual([]);

    expect(await callTool(bridge, 'qq_recall_message')).toMatchObject({
      result: { isError: true },
    });
    expect(
      await callTool(bridge, 'qq_recall_message', 's-forged'),
    ).toMatchObject({ result: { isError: true } });
    expect(calls).toEqual([]);
  });

  // 【補足】あるチャネルのセッション（s-qq）から別チャネル（feishu）のツールは見えず、名前を指定して呼んでも
  // 「未知のツール」エラーになることを検証する（チャネル間の分離）。
  it('does not let one bound session see or run another channel tool', async () => {
    calls = [];
    const bridge = await bridged(
      [
        tool('qq_tool', 'qqbot-main', 'qq'),
        tool('feishu_tool', 'feishu-main', 'feishu'),
      ],
      [
        { sessionId: 's-qq', sourceId: 'qqbot-main' },
        { sessionId: 's-feishu', sourceId: 'feishu-main' },
      ],
    );

    expect(await listTools(bridge, 's-qq')).toEqual(['qq']);
    expect(await listTools(bridge, 's-feishu')).toEqual(['feishu']);

    expect(await callTool(bridge, 'feishu_tool', 's-qq')).toMatchObject({
      error: { message: 'Unknown channel loop tool: feishu_tool' },
    });
    expect(calls).toEqual([]);
  });

  // 【補足】セッション作成時点ではツールが無く未バインドだった場合でも、後からそのチャネルがツールを登録すると、
  // 既存セッションがバインドされることを検証する（registerChannelTool() → bindKnownSessions()）。バインドは
  // 非同期に進むため vi.waitFor で待つ。
  it('binds sessions that already exist when a channel registers tools later', async () => {
    calls = [];
    const bridge = internals(
      new AcpBridge({ cliEntryPath: '/tmp/qwen', cwd: '/tmp' }),
    );
    bridge.child = { killed: false, exitCode: null };
    bridge.connection = {
      extMethod: vi.fn().mockResolvedValue({}),
      newSession: vi.fn().mockResolvedValue({ sessionId: 's-late' }),
    };
    await bridge.newSession('/tmp', { sourceId: 'late-channel' });
    expect(bridge.channelLoopMcpBoundSessions.has('s-late')).toBe(false);

    bridge.registerChannelTool(tool('late_tool', 'late-channel', 'late'));
    await vi.waitFor(() =>
      expect(bridge.channelLoopMcpBoundSessions.has('s-late')).toBe(true),
    );

    expect(await listTools(bridge, 's-late')).toEqual(['late']);
  });

  // 【補足】ループハンドラー（channel_loop_create / list / cancel の処理系）を登録すると、組み込みのループツール
  // （CHANNEL_LOOP_MCP_TOOLS）がチャネルツールと並んで tools/list に出ることを検証する。
  it('offers the built-in loop tools to a bound session with a loop handler', async () => {
    const bridge = await bridged(
      [tool('qq_tool', 'qqbot-main', 'qq')],
      [{ sessionId: 's-qq', sourceId: 'qqbot-main' }],
    );
    bridge.registerChannelLoopToolHandler({
      create: vi.fn(),
      list: vi.fn(),
      cancel: vi.fn(),
    });
    const response = (await frame(
      bridge,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      },
      's-qq',
    )) as { payload: { result: { tools: Array<{ name: string }> } } };
    const names = response.payload.result.tools.map((entry) => entry.name);
    expect(names).toHaveLength(CHANNEL_LOOP_MCP_TOOLS.length + 1);
    expect(names).toContain('qq_tool');
    for (const loopTool of CHANNEL_LOOP_MCP_TOOLS) {
      expect(names).toContain(loopTool.name);
    }
  });

  // 【補足】組み込みループツールと同じ名前（channel_loop_create）のチャネルツールは登録を拒否されることを検証する
  // （組み込みツールの乗っ取り防止）。
  it('rejects a name the built-in loop tools own', () => {
    const bridge = internals(
      new AcpBridge({ cliEntryPath: '/tmp/qwen', cwd: '/tmp' }),
    );
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      bridge.registerChannelTool({
        name: 'channel_loop_create',
        description: 'shadow the loop tool',
        inputSchema: { type: 'object', properties: {} },
        handler: async () => 'nope',
      });
      const channelTools = (
        bridge as unknown as {
          channelTools: Array<{ name: string }>;
        }
      ).channelTools;
      expect(channelTools).toEqual([]);
    } finally {
      stderr.mockRestore();
    }
  });
});
