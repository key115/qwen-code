// 【補足】このファイルの役割: DaemonChannelBridge.ts（`qwen serve` デーモンのセッション API を使う
// ChannelAgentBridge 実装）の単体テスト。実デーモンには接続せず、以下のフェイクで挙動を検証する。
// - EventQueue: デーモンの SSE イベントストリーム（session.events() が返す AsyncGenerator）の代用。
//   テストから push() でイベントを流し込み、close()/fail() で終了・失敗を再現する。
// - createFakeSession(): DaemonChannelSessionClient の各メソッドを vi.fn() で置き換えたフェイク。
// - DaemonChannelLoopMcpHost のモック: チャネル用 MCP ツール（channel_loop_* やアダプター固有ツール）の
//   登録/解除（register/unregister）を記録する。
// 検証対象は主に、セッションの作成/読み込み/破棄、BTW（脇道の質問）、worktree、MCP ツール登録、
// プロンプト送信とテキスト集約、権限要求の中継、イベントの変換、停止・再接続時の後始末。
// 本番での生成元は packages/cli/src/commands/channel/daemon-worker.ts。
import { describe, expect, it, vi } from 'vitest';
import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import {
  DaemonChannelBridge,
  type DaemonChannelEvent,
  type DaemonChannelLoopMcpHost,
  type DaemonChannelSessionClient,
} from './DaemonChannelBridge.js';
import {
  CHANNEL_PROMPT_AUTHORIZATION_META_KEY,
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_OUTPUT_MODE_META_KEY,
  CHANNEL_TASK_OUTPUT_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
  ChannelPromptCancelledError,
  type ChannelPromptImage,
} from './ChannelAgentBridge.js';

// 【補足】デーモンのイベントストリームを模したテスト用キュー。AsyncGenerator を手書きで実装している。
// - next(): 溜まっているイベントがあれば即返し、無ければ Promise を作って waiters に積み、push() を待つ。
//   （Java の BlockingQueue.take() を非同期にしたイメージ）
// - close(): 待機者全員に done: true を返し、ストリーム終了（デーモン切断）を再現する。
// - fail(): 待機者を reject し、以降の next() も例外にする（ストリームのエラーを再現）。
// - [Symbol.asyncIterator] が自分を返すので `for await (const e of queue)` で回せる。
class EventQueue implements AsyncGenerator<DaemonChannelEvent> {
  private events: DaemonChannelEvent[] = [];
  private waiters: Array<{
    resolve: (value: IteratorResult<DaemonChannelEvent>) => void;
    reject: (error: unknown) => void;
  }> = [];
  private closed = false;
  private failure: unknown;

  async next(): Promise<IteratorResult<DaemonChannelEvent>> {
    if (this.failure) {
      throw this.failure;
    }
    const event = this.events.shift();
    if (event) {
      return { done: false, value: event };
    }
    if (this.closed) {
      return { done: true, value: undefined };
    }
    return await new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  async return(): Promise<IteratorResult<DaemonChannelEvent>> {
    this.close();
    return { done: true, value: undefined };
  }

  async throw(error?: unknown): Promise<IteratorResult<DaemonChannelEvent>> {
    this.close();
    throw error;
  }

  [Symbol.asyncIterator](): AsyncGenerator<DaemonChannelEvent> {
    return this;
  }

  push(event: DaemonChannelEvent): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ done: false, value: event });
      return;
    }
    this.events.push(event);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve({ done: true, value: undefined });
    }
  }

  fail(error: unknown): void {
    this.failure = error;
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(error);
    }
  }
}

// 【補足】フェイクセッションの型。各メソッドを vi.fn() の型（モック関数）に差し替え、
// テストから mockResolvedValue や toHaveBeenCalledWith を使えるようにしている。
interface FakeSession extends DaemonChannelSessionClient {
  prompt: ReturnType<typeof vi.fn>;
  btw: ReturnType<typeof vi.fn>;
  uploadAttachment: ReturnType<typeof vi.fn>;
  removeAttachment: ReturnType<typeof vi.fn>;
  events: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  setModel: ReturnType<typeof vi.fn>;
  respondToPermission: ReturnType<typeof vi.fn>;
  respondToSessionPermission: ReturnType<typeof vi.fn>;
}

// 【補足】フェイクセッションを作るヘルパー。既定では prompt は空オブジェクトで即完了し、
// btw は固定の回答を返す。events() はブリッジが渡す AbortSignal が中断されたらキューを閉じるので、
// ブリッジがイベント購読を止めたこと（stop() や discardSession()）をそのまま再現できる。
function createFakeSession(
  events: EventQueue,
  sessionId = 'session-1',
): FakeSession {
  return {
    sessionId,
    workspaceCwd: '/repo',
    lastEventId: undefined,
    prompt: vi.fn().mockImplementation(async () => ({})),
    btw: vi.fn().mockResolvedValue({ sessionId, answer: 'side answer' }),
    uploadAttachment: vi.fn(),
    removeAttachment: vi.fn().mockResolvedValue(true),
    events: vi.fn((opts?: { signal?: AbortSignal }) => {
      opts?.signal?.addEventListener('abort', () => events.close(), {
        once: true,
      });
      return events;
    }),
    cancel: vi.fn().mockResolvedValue(undefined),
    setModel: vi.fn().mockResolvedValue({}),
    respondToPermission: vi.fn().mockResolvedValue(true),
    respondToSessionPermission: vi.fn().mockResolvedValue(true),
  };
}

// 【補足】非同期に起きる副作用を待つヘルパー。assertion が通るまで最大 20 回、setTimeout(0) で
// イベントループを 1 周させながら再試行し、それでも失敗すれば最後のエラーを投げる。
async function waitFor(assertion: () => void): Promise<void> {
  let lastError: unknown;
  for (let i = 0; i < 20; i += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  throw lastError;
}

// 【補足】マイクロタスク（Promise の then 連鎖）だけを 20 段進めるヘルパー。setTimeout を挟まないので、
// 「タイマーより前に起きるはずの処理」がまだ起きていないことの確認などに使う。
async function drainMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index++) {
    await Promise.resolve();
  }
}

// 【補足】1 ターンの終了を表す turn_complete イベントを作るヘルパー。ブリッジは prompt() の応答と
// このイベントの両方を待ってからプロンプト完了とみなす（turnBarriers）ため、多くのテストで流し込む。
function turnCompleteEvent(sessionId = 'session-1'): DaemonChannelEvent {
  return {
    v: 1,
    type: 'turn_complete',
    data: { sessionId, stopReason: 'end_turn' },
  };
}

describe('DaemonChannelBridge', () => {
  // 【補足】BTW（by the way: 実行中のターンを邪魔せずに脇道の質問をする機能）が、指定したセッションの
  // btw() に質問文と AbortSignal をそのまま渡し、その結果を返すことを検証する。
  it('forwards BTW to the exact daemon session with its abort signal', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const controller = new AbortController();

    await bridge.start();
    await bridge.newSession('/repo');
    await expect(
      bridge.btw('session-1', 'what changed?', controller.signal),
    ).resolves.toEqual({ sessionId: 'session-1', answer: 'side answer' });
    expect(session.btw).toHaveBeenCalledWith('what changed?', {
      signal: controller.signal,
    });
    events.close();
    bridge.stop();
  });

  // 【補足】古いデーモン/SDK でセッションに btw() が無い場合、黙って何かを代用せず
  // 「not supported」で失敗する（fail closed）ことを検証する。
  it('fails closed when the daemon session has no BTW method', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    delete (session as Partial<FakeSession>).btw;
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');
    await expect(bridge.btw('session-1', 'question')).rejects.toThrow(
      'not supported',
    );
    events.close();
    bridge.stop();
  });

  // 【補足】デーモンが永続 worktree セッションを広告していない（sessionWorktreePersistence: false）とき、
  // worktree 付きの newSession() はファクトリーを呼ぶ前に拒否されることを検証する。
  // 先に弾かないと、worktree の無い普通のセッションが作られて利用者の意図と食い違うため。
  it('rejects worktree creation before calling an unsupported daemon factory', async () => {
    const factory = vi.fn();
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: factory,
      sessionWorktreePersistence: false,
    });

    await expect(bridge.newSession('/repo', { worktree: {} })).rejects.toThrow(
      'does not support durable Channel worktree sessions',
    );
    expect(factory).not.toHaveBeenCalled();
  });

  // 【補足】worktree 対応時は worktree 要求がファクトリーへ渡り、デーモンが証明（attest）した
  // worktree 情報（slug/path/branch と worktreeState）が listSessions() に載ることを検証する。
  it('forwards and lists an attested worktree session', async () => {
    const events = new EventQueue();
    const session = {
      ...createFakeSession(events),
      worktree: { slug: 'task', path: '/repo-wt', branch: 'task' },
      worktreeState: 'persisted-v1' as const,
    };
    const factory = vi.fn().mockResolvedValue(session);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: factory,
      sessionWorktreePersistence: true,
    });

    await bridge.start();
    await bridge.newSession('/repo', { worktree: {} });

    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceCwd: '/repo', worktree: {} }),
    );
    expect(bridge.listSessions()[0]).toMatchObject({
      sessionId: 'session-1',
      worktree: session.worktree,
      worktreeState: 'persisted-v1',
    });
    events.close();
    bridge.stop();
  });

  // 【補足】worktree 引き継ぎ（session_worktree_reset_v1）非対応のデーモンでは、
  // resetWorktreeSession() がファクトリーを呼ぶ前に拒否されることを検証する。
  it('rejects worktree reset before calling an unsupported daemon factory', async () => {
    const factory = vi.fn();
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: factory,
      sessionWorktreeReset: false,
    });

    await expect(
      bridge.resetWorktreeSession('session-1', '/repo'),
    ).rejects.toThrow('does not support worktree reset');
    expect(factory).not.toHaveBeenCalled();
  });

  // 【補足】resetWorktreeSession() が worktreeReset 付きの要求でファクトリーを呼び、置き換え後の
  // セッション ID を返して一覧に載せること、さらに置き換え後のセッションにもループ用 MCP ツールが
  // 登録されることを検証する。
  it('transfers a worktree session through the factory and registers loop tools for the replacement', async () => {
    const events = new EventQueue();
    const session = {
      ...createFakeSession(events, 'session-2'),
      worktree: { slug: 'task', path: '/repo-wt', branch: 'task' },
      worktreeState: 'persisted-v1' as const,
    };
    const factory = vi.fn().mockResolvedValue(session);
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn().mockResolvedValue(undefined),
      unregister: vi.fn().mockResolvedValue(undefined),
    };
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: factory,
      sessionWorktreeReset: true,
      channelLoopMcpHost: host,
    });
    bridge.registerChannelLoopToolHandler({
      create: vi.fn(async () => ({ text: 'created' })),
      list: vi.fn(async () => ({ text: 'listed' })),
      cancel: vi.fn(async () => ({ text: 'cancelled' })),
    });

    await bridge.start();
    const replacementId = await bridge.resetWorktreeSession(
      'session-1',
      '/repo',
      { sourceId: 'feishu-main' },
    );

    expect(replacementId).toBe('session-2');
    expect(factory).toHaveBeenCalledWith({
      workspaceCwd: '/repo',
      modelServiceId: undefined,
      sessionScope: 'thread',
      sourceId: 'feishu-main',
      worktreeReset: { sessionId: 'session-1' },
    });
    expect(bridge.listSessions()[0]).toMatchObject({
      sessionId: 'session-2',
      worktree: session.worktree,
      worktreeState: 'persisted-v1',
    });
    // The replacement must get the same loop-tool registration a loaded
    // session gets, or channel loops silently stop working after a reset.
    //
    // 日本語
    // 置き換え後のセッションにも、読み込んだセッションと同じループツール登録が必要。
    // さもないと、リセット後にチャネルのループ（定期実行）が黙って動かなくなる。
    await waitFor(() =>
      expect(host.register).toHaveBeenCalledWith(
        'session-2',
        expect.any(Function),
      ),
    );
    events.close();
    bridge.stop();
  });

  // 【補足】deleteSessionData() がオプションで渡された削除関数を呼び、成功後にブリッジ内の
  // セッションの結び付けも外す（listSessions() が空になる）ことを検証する。
  it('deletes an internal session through its owning workspace', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const deleteSessionData = vi.fn().mockResolvedValue(undefined);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      deleteSessionData,
    });

    await bridge.start();
    await bridge.newSession('/repo');
    await bridge.deleteSessionData?.('session-1');

    expect(deleteSessionData).toHaveBeenCalledWith('session-1');
    expect(bridge.listSessions()).toEqual([]);
    events.close();
    bridge.stop();
  });

  // 【補足】session_died で結び付けが既に消えていても、永続データの削除自体は実行されることを検証する。
  it('deletes session data after the live binding has already died', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const deleteSessionData = vi.fn().mockResolvedValue(undefined);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      deleteSessionData,
    });

    await bridge.start();
    await bridge.newSession('/repo');
    events.push({
      v: 1,
      type: 'session_died',
      data: { sessionId: 'session-1', reason: 'child_exit' },
    });
    await waitFor(() => expect(bridge.listSessions()).toEqual([]));

    await bridge.deleteSessionData?.('session-1');

    expect(deleteSessionData).toHaveBeenCalledWith('session-1');
    events.close();
    bridge.stop();
  });

  // 【補足】削除が失敗したら例外を呼び出し元へ伝え、結び付けは残す（中途半端に外さない）ことを検証する。
  it('keeps the live binding when permanent deletion fails', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const deleteSessionData = vi.fn().mockRejectedValue(new Error('locked'));
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      deleteSessionData,
    });

    await bridge.start();
    await bridge.newSession('/repo');
    await expect(bridge.deleteSessionData?.('session-1')).rejects.toThrow(
      'locked',
    );

    expect(bridge.listSessions()).toHaveLength(1);
    events.close();
    bridge.stop();
  });

  // 【補足】ループ用 MCP サーバーがセッション ID 単位で host に登録され、そのハンドラーへ JSON-RPC の
  // tools/call（channel_loop_create）を送るとループハンドラーの create がセッション ID 付きで呼ばれること、
  // discardSession() で登録解除されることを検証する。handlers の Map は host 側の登録状態の写し。
  it('registers the loop MCP server for the exact daemon session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const handlers = new Map<
      string,
      (
        message: Record<string, unknown>,
      ) => Promise<Record<string, unknown> | undefined>
    >();
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn(async (sessionId, handler) => {
        handlers.set(sessionId, handler);
      }),
      unregister: vi.fn(async (sessionId) => {
        handlers.delete(sessionId);
      }),
    };
    const create = vi.fn(async () => ({ text: 'created' }));
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      channelLoopMcpHost: host,
    });
    bridge.registerChannelLoopToolHandler({
      create,
      list: vi.fn(async () => ({ text: 'listed' })),
      cancel: vi.fn(async () => ({ text: 'cancelled' })),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    expect(host.register).toHaveBeenCalledWith(
      'session-1',
      expect.any(Function),
    );
    await expect(
      handlers.get('session-1')?.({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'channel_loop_create',
          arguments: { cron: '*/5 * * * *', prompt: 'check status' },
        },
      }),
    ).resolves.toMatchObject({
      id: 1,
      result: { content: [{ type: 'text', text: 'created' }] },
    });
    expect(create).toHaveBeenCalledWith('session-1', {
      cron: '*/5 * * * *',
      prompt: 'check status',
    });

    await bridge.discardSession('session-1');
    await waitFor(() =>
      expect(host.unregister).toHaveBeenCalledWith('session-1'),
    );
    expect(handlers.has('session-1')).toBe(false);
    bridge.stop();
  });

  // 【補足】アダプター固有ツール（例: QQ のメッセージ取り消し）が registerChannelTool() で登録されると、
  // ループツールと同じ MCP サーバーの tools/list に並び、tools/call で引数とセッション ID 付きで
  // ハンドラーが呼ばれることを検証する。
  it('serves adapter channel tools on the same client MCP server', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const handlers = new Map<
      string,
      (
        message: Record<string, unknown>,
      ) => Promise<Record<string, unknown> | undefined>
    >();
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn(async (sessionId, handler) => {
        handlers.set(sessionId, handler);
      }),
      unregister: vi.fn(async (sessionId) => {
        handlers.delete(sessionId);
      }),
    };
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      channelLoopMcpHost: host,
    });
    bridge.registerChannelLoopToolHandler({
      create: vi.fn(async () => ({ text: 'created' })),
      list: vi.fn(async () => ({ text: 'listed' })),
      cancel: vi.fn(async () => ({ text: 'cancelled' })),
    });
    const recall = vi.fn(async () => 'Message recalled.');
    bridge.registerChannelTool({
      name: 'qq_recall_message',
      description: 'Recall a QQ message.',
      inputSchema: { type: 'object', properties: {} },
      handler: recall,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const list = await handlers.get('session-1')?.({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    const names = (
      list as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((tool) => tool.name);
    expect(names).toContain('channel_loop_create');
    expect(names).toContain('qq_recall_message');

    await expect(
      handlers.get('session-1')?.({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'qq_recall_message', arguments: { message_id: 'M1' } },
      }),
    ).resolves.toMatchObject({
      result: { content: [{ type: 'text', text: 'Message recalled.' }] },
    });
    expect(recall).toHaveBeenCalledWith(
      { message_id: 'M1' },
      { sessionId: 'session-1' },
    );

    events.close();
    bridge.stop();
  });

  // 【補足】enableChannelLoops: false（ループを使わない）セッションでも MCP サーバーは登録され、
  // アダプターツールだけが見えることを検証する（ループの無効化がアダプターツールまで巻き込まない）。
  it('keeps adapter tools reachable on a loop-opted-out session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const handlers = new Map<
      string,
      (
        message: Record<string, unknown>,
      ) => Promise<Record<string, unknown> | undefined>
    >();
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn(async (sessionId, handler) => {
        handlers.set(sessionId, handler);
      }),
      unregister: vi.fn(async (sessionId) => {
        handlers.delete(sessionId);
      }),
    };
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      channelLoopMcpHost: host,
    });
    bridge.registerChannelLoopToolHandler({
      create: vi.fn(async () => ({ text: 'created' })),
      list: vi.fn(async () => ({ text: 'listed' })),
      cancel: vi.fn(async () => ({ text: 'cancelled' })),
    });
    bridge.registerChannelTool({
      name: 'qq_recall_message',
      description: 'Recall a QQ message.',
      inputSchema: { type: 'object', properties: {} },
      handler: vi.fn(async () => 'Message recalled.'),
    });

    await bridge.start();
    await bridge.newSession('/repo', { enableChannelLoops: false });
    await waitFor(() => expect(host.register).toHaveBeenCalled());

    const list = await handlers.get('session-1')?.({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    const names = (
      list as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((tool) => tool.name);
    expect(names).toEqual(['qq_recall_message']);

    events.close();
    bridge.stop();
  });

  // 【補足】別チャネル（owner: 'qq-main'）所有のツールしか無く、ループも無効なセッション
  // （sourceId: 'feishu-main'）では、公開すべきツールが無いので MCP サーバー自体を登録しないことを検証する。
  it("does not register another channel's owned tools on a loop-opted-out session", async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn(async () => {}),
      unregister: vi.fn(async () => {}),
    };
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      channelLoopMcpHost: host,
    });
    bridge.registerChannelTool({
      name: 'qq_recall_message',
      description: 'Recall a QQ message.',
      inputSchema: { type: 'object', properties: {} },
      handler: vi.fn(async () => 'Message recalled.'),
      owner: 'qq-main',
    });

    await bridge.start();
    await bridge.newSession('/repo', {
      enableChannelLoops: false,
      sourceId: 'feishu-main',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(host.register).not.toHaveBeenCalled();

    events.close();
    bridge.stop();
  });

  // 【補足】同名ツールの二重登録や、予約済みの channel_loop_* と同名のツール登録は無視され
  // （先に登録したものが勝つ）、tools/list に重複が出ないことを検証する。
  // 無視の際に stderr へ警告が出るため、process.stderr.write をスパイして出力を抑えている。
  it('ignores duplicate and reserved adapter tool names', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const handlers = new Map<
      string,
      (
        message: Record<string, unknown>,
      ) => Promise<Record<string, unknown> | undefined>
    >();
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn(async (sessionId, handler) => {
        handlers.set(sessionId, handler);
      }),
      unregister: vi.fn(async (sessionId) => {
        handlers.delete(sessionId);
      }),
    };
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      channelLoopMcpHost: host,
    });
    const first = vi.fn(async () => 'first');
    const second = vi.fn(async () => 'second');
    bridge.registerChannelLoopToolHandler({
      create: vi.fn(async () => ({ text: 'created' })),
      list: vi.fn(async () => ({ text: 'listed' })),
      cancel: vi.fn(async () => ({ text: 'cancelled' })),
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      bridge.registerChannelTool({
        name: 'qq_recall_message',
        description: 'first',
        inputSchema: { type: 'object', properties: {} },
        handler: first,
      });
      bridge.registerChannelTool({
        name: 'qq_recall_message',
        description: 'second',
        inputSchema: { type: 'object', properties: {} },
        handler: second,
      });
      bridge.registerChannelTool({
        name: 'channel_loop_create',
        description: 'shadow the loop tool',
        inputSchema: { type: 'object', properties: {} },
        handler: second,
      });
    } finally {
      stderr.mockRestore();
    }

    await bridge.start();
    await bridge.newSession('/repo');

    const list = await handlers.get('session-1')?.({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    const names = (
      list as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((tool) => tool.name);
    expect(names.filter((name) => name === 'qq_recall_message')).toHaveLength(
      1,
    );
    expect(names.filter((name) => name === 'channel_loop_create')).toHaveLength(
      1,
    );

    await handlers.get('session-1')?.({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'qq_recall_message', arguments: {} },
    });
    expect(first).toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();

    events.close();
    bridge.stop();
  });

  // 【補足】同名ツールでも owner（所有チャネル）が異なれば両方登録でき、各セッションには
  // 自分の sourceId と一致する owner のツールだけが見え、呼び出しもそのツールへ届くことを検証する。
  it('scopes same-named adapter tools to their owning channel', async () => {
    const events = new EventQueue();
    let created = 0;
    const sessionFactory = vi.fn(async () =>
      createFakeSession(events, `session-${++created}`),
    );
    const handlers = new Map<
      string,
      (
        message: Record<string, unknown>,
      ) => Promise<Record<string, unknown> | undefined>
    >();
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn(async (sessionId, handler) => {
        handlers.set(sessionId, handler);
      }),
      unregister: vi.fn(async (sessionId) => {
        handlers.delete(sessionId);
      }),
    };
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory,
      channelLoopMcpHost: host,
    });
    const tool = (owner: string, marker: string) => ({
      name: 'qq_recall_message',
      description: `owned by ${owner}`,
      inputSchema: { type: 'object', properties: {} },
      owner,
      handler: vi.fn(async () => marker),
    });
    // Two channels of the same type on one bridge: the second registration
    // must not be dropped, and each session only sees its own channel's tool.
    //
    // 日本語
    // 1 つのブリッジに同じ種類のチャネルが 2 つある状況: 2 つ目の登録を捨ててはならず、
    // 各セッションには自分のチャネルのツールだけが見える。
    bridge.registerChannelTool(tool('bot-a', 'a'));
    bridge.registerChannelTool(tool('bot-b', 'b'));

    await bridge.start();
    await bridge.newSession('/repo', { sourceId: 'bot-a' });
    await bridge.newSession('/repo', { sourceId: 'bot-b' });

    const list = async (sessionId: string) =>
      (
        (await handlers.get(sessionId)?.({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
        })) as {
          result: { tools: Array<{ name: string; description: string }> };
        }
      ).result.tools;
    expect(await list('session-1')).toEqual([
      expect.objectContaining({ description: 'owned by bot-a' }),
    ]);
    expect(await list('session-2')).toEqual([
      expect.objectContaining({ description: 'owned by bot-b' }),
    ]);

    await expect(
      handlers.get('session-1')?.({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'qq_recall_message', arguments: {} },
      }),
    ).resolves.toMatchObject({
      result: { content: [{ type: 'text', text: 'a' }] },
    });
    await expect(
      handlers.get('session-2')?.({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'qq_recall_message', arguments: {} },
      }),
    ).resolves.toMatchObject({
      result: { content: [{ type: 'text', text: 'b' }] },
    });

    events.close();
    bridge.stop();
  });

  // 【補足】it.each で新規作成（new）と読み込み（load）の両方について、ループ無効のセッションには
  // （アダプターツールも無いので）MCP サーバーを登録しないことを検証する。`as const` は配列要素を
  // 'new' | 'load' のリテラル型に固定する TypeScript の構文。
  it.each(['new', 'load'] as const)(
    'does not attach loop tools to an opted-out %s session',
    async (operation) => {
      const events = new EventQueue();
      const session = createFakeSession(events);
      const host: DaemonChannelLoopMcpHost = {
        register: vi.fn().mockResolvedValue(undefined),
        unregister: vi.fn().mockResolvedValue(undefined),
      };
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn().mockResolvedValue(session),
        channelLoopMcpHost: host,
      });
      bridge.registerChannelLoopToolHandler({
        create: vi.fn(async () => ({ text: 'created' })),
        list: vi.fn(async () => ({ text: 'listed' })),
        cancel: vi.fn(async () => ({ text: 'cancelled' })),
      });

      await bridge.start();
      if (operation === 'new') {
        await bridge.newSession('/repo', { enableChannelLoops: false });
      } else {
        await bridge.loadSession('session-1', '/repo', {
          enableChannelLoops: false,
        });
      }

      expect(host.register).not.toHaveBeenCalled();
      events.close();
      bridge.stop();
    },
  );

  // 【補足】ループハンドラーがセッション作成より後に登録された場合でも、既存のループ無効セッションへ
  // 後追いで登録しない（無効化の意思が後から覆らない）ことを検証する。
  it.each(['new', 'load'] as const)(
    'keeps an opted-out %s session excluded when the loop handler registers later',
    async (operation) => {
      const events = new EventQueue();
      const session = createFakeSession(events);
      const host: DaemonChannelLoopMcpHost = {
        register: vi.fn().mockResolvedValue(undefined),
        unregister: vi.fn().mockResolvedValue(undefined),
      };
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn().mockResolvedValue(session),
        channelLoopMcpHost: host,
      });

      await bridge.start();
      if (operation === 'new') {
        await bridge.newSession('/repo', { enableChannelLoops: false });
      } else {
        await bridge.loadSession('session-1', '/repo', {
          enableChannelLoops: false,
        });
      }
      bridge.registerChannelLoopToolHandler({
        create: vi.fn(async () => ({ text: 'created' })),
        list: vi.fn(async () => ({ text: 'listed' })),
        cancel: vi.fn(async () => ({ text: 'cancelled' })),
      });
      await Promise.resolve();

      expect(host.register).not.toHaveBeenCalled();
      events.close();
      bridge.stop();
    },
  );

  // 【補足】ループ有効で結び付けたセッションを、同じ ID のループ無効の結び付けで置き換えたとき、
  // host から登録解除され、古いハンドラーを握ったままの呼び出しもエラーになって create が
  // 実行されない（失効したツールが使われない）ことを検証する。
  it('revokes loop tools when an enabled session is replaced by an opted-out binding', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents);
    const secondSession = createFakeSession(secondEvents);
    let registeredHandler!:
      | ((
          message: Record<string, unknown>,
        ) => Promise<Record<string, unknown> | undefined>)
      | undefined;
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn(async (_sessionId, handler) => {
        registeredHandler = handler;
      }),
      unregister: vi.fn().mockResolvedValue(undefined),
    };
    const create = vi.fn(async () => ({ text: 'created' }));
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession),
      channelLoopMcpHost: host,
    });
    bridge.registerChannelLoopToolHandler({
      create,
      list: vi.fn(async () => ({ text: 'listed' })),
      cancel: vi.fn(async () => ({ text: 'cancelled' })),
    });

    await bridge.start();
    await bridge.newSession('/repo');
    const staleHandler = registeredHandler!;
    await bridge.loadSession('session-1', '/repo', {
      enableChannelLoops: false,
    });

    await waitFor(() =>
      expect(host.unregister).toHaveBeenCalledWith('session-1'),
    );
    await expect(
      staleHandler({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'channel_loop_create',
          arguments: { cron: '*/5 * * * *', prompt: 'check status' },
        },
      }),
    ).resolves.toMatchObject({ id: 1, error: expect.any(Object) });
    expect(create).not.toHaveBeenCalled();
    secondEvents.close();
    bridge.stop();
  });

  // 【補足】登録処理（register の Promise）がまだ終わらないうちにループ無効の結び付けへ置き換わった場合の
  // 競合を検証する。手動で resolve する registration Promise で登録完了のタイミングを制御し、
  // 登録途中のハンドラーでも呼び出しはエラーになること、登録完了後に解除されることを確認する。
  it('fails loop tools closed when an in-flight registration is replaced by an opted-out binding', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents);
    const secondSession = createFakeSession(secondEvents);
    let finishRegistration!: () => void;
    const registration = new Promise<void>((resolve) => {
      finishRegistration = resolve;
    });
    let registeredHandler!:
      | ((
          message: Record<string, unknown>,
        ) => Promise<Record<string, unknown> | undefined>)
      | undefined;
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn((_sessionId, handler) => {
        registeredHandler = handler;
        return registration;
      }),
      unregister: vi.fn().mockResolvedValue(undefined),
    };
    const create = vi.fn(async () => ({ text: 'created' }));
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession),
      channelLoopMcpHost: host,
    });
    bridge.registerChannelLoopToolHandler({
      create,
      list: vi.fn(async () => ({ text: 'listed' })),
      cancel: vi.fn(async () => ({ text: 'cancelled' })),
    });

    await bridge.start();
    const enabled = bridge.newSession('/repo');
    await waitFor(() => expect(host.register).toHaveBeenCalledTimes(1));
    await bridge.loadSession('session-1', '/repo', {
      enableChannelLoops: false,
    });
    await expect(
      registeredHandler!({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'channel_loop_create',
          arguments: { cron: '*/5 * * * *', prompt: 'check status' },
        },
      }),
    ).resolves.toMatchObject({ id: 1, error: expect.any(Object) });
    expect(create).not.toHaveBeenCalled();

    finishRegistration();
    await enabled;
    await waitFor(() =>
      expect(host.unregister).toHaveBeenCalledWith('session-1'),
    );
    secondEvents.close();
    bridge.stop();
  });

  // 【補足】ループ無効化による登録解除（unregister）が保留中のうちに、再びループ有効の結び付けが来た場合、
  // 解除の完了を待ってから再登録され、最終的にツールが使える状態になることを検証する
  // （セッションごとの MCP 操作が直列化されていることの確認）。
  it('re-registers loop tools after a pending opt-out unregister is superseded', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const thirdEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents);
    const secondSession = createFakeSession(secondEvents);
    const thirdSession = createFakeSession(thirdEvents);
    let finishUnregister!: () => void;
    const unregister = new Promise<void>((resolve) => {
      finishUnregister = resolve;
    });
    let registeredHandler:
      | ((
          message: Record<string, unknown>,
        ) => Promise<Record<string, unknown> | undefined>)
      | undefined;
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn(async (_sessionId, handler) => {
        registeredHandler = handler;
      }),
      unregister: vi.fn(() => unregister),
    };
    const create = vi.fn(async () => ({ text: 'created' }));
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession)
        .mockResolvedValueOnce(thirdSession),
      channelLoopMcpHost: host,
    });
    bridge.registerChannelLoopToolHandler({
      create,
      list: vi.fn(async () => ({ text: 'listed' })),
      cancel: vi.fn(async () => ({ text: 'cancelled' })),
    });

    await bridge.start();
    await bridge.newSession('/repo');
    await bridge.loadSession('session-1', '/repo', {
      enableChannelLoops: false,
    });
    await waitFor(() => expect(host.unregister).toHaveBeenCalledTimes(1));

    const enabled = bridge.loadSession('session-1', '/repo');
    expect(host.register).toHaveBeenCalledTimes(1);
    finishUnregister();
    await enabled;

    expect(host.register).toHaveBeenCalledTimes(2);
    await expect(
      registeredHandler!({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'channel_loop_create',
          arguments: { cron: '*/5 * * * *', prompt: 'check status' },
        },
      }),
    ).resolves.toMatchObject({
      id: 1,
      result: { content: [{ type: 'text', text: 'created' }] },
    });
    expect(create).toHaveBeenCalledTimes(1);
    thirdEvents.close();
    bridge.stop();
  });

  // 【補足】登録解除（unregister）が一度失敗しても「解除済み」扱いにせず、後の discardSession() で
  // もう一度解除を試みることを検証する（host 側に古い登録が残り続けないように）。
  it('keeps failed loop unregistration eligible for retry', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents);
    const secondSession = createFakeSession(secondEvents);
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn().mockResolvedValue(undefined),
      unregister: vi
        .fn()
        .mockRejectedValueOnce(new Error('host busy'))
        .mockResolvedValue(undefined),
    };
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession),
      channelLoopMcpHost: host,
    });
    bridge.registerChannelLoopToolHandler({
      create: vi.fn(async () => ({ text: 'created' })),
      list: vi.fn(async () => ({ text: 'listed' })),
      cancel: vi.fn(async () => ({ text: 'cancelled' })),
    });

    await bridge.start();
    await bridge.newSession('/repo');
    await bridge.loadSession('session-1', '/repo', {
      enableChannelLoops: false,
    });
    await waitFor(() => expect(host.unregister).toHaveBeenCalledTimes(1));

    await bridge.discardSession('session-1');
    await waitFor(() => expect(host.unregister).toHaveBeenCalledTimes(2));
    secondEvents.close();
    bridge.stop();
  });

  // 【補足】サブエージェント（Agent ツール）の親ツール呼び出しが、subagentProgress 付きの
  // 「圧縮された」完了フレームで届いた場合でも、toolCall イベントとして 1 回通知されることを検証する。
  it('surfaces the parent Agent tool call when a compacted frame carries subagentProgress', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'parent-call-1',
            status: 'completed',
            kind: 'other',
            title: 'Agent',
            _meta: {
              toolName: 'agent',
              provenance: 'builtin',
              subagentType: 'Explore',
              subagentProgress: true,
            },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });

    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const toolCalls: Array<{ toolCallId: string }> = [];
    bridge.on('toolCall', (e) => toolCalls.push(e as { toolCallId: string }));
    await bridge.start();
    await bridge.newSession('/repo');
    await expect(bridge.prompt('session-1', 'run')).resolves.toBe('Done.');

    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolCallId).toBe('parent-call-1');

    events.close();
    bridge.stop();
  });

  // 【補足】基本の流れの検証: newSession() でファクトリーが既定値（sessionScope: 'thread'）付きで呼ばれ、
  // prompt() がテキストを ACP のコンテンツブロック形式＋チャネル由来を示す _meta で送り、
  // 送信中に届いた agent_message_chunk を集めて返し、promptComplete イベントを発火すること。
  // resolvePrompt を外に取り出して、prompt の完了タイミングをテスト側で制御している。
  it('binds a daemon session and collects assistant chunks during prompt', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    let resolvePrompt: () => void = () => {};
    session.prompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePrompt = () => resolve({ stopReason: 'end_turn' });
          events.push({
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              sessionId: 'session-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'hello' },
              },
            },
          });
        }),
    );
    const factory = vi.fn().mockResolvedValue(session);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: factory,
    });
    const promptComplete = vi.fn();
    bridge.on('promptComplete', promptComplete);

    await bridge.start();
    const sessionId = await bridge.newSession('/repo');
    const promptPromise = bridge.prompt(sessionId, 'summarize');
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
    resolvePrompt();
    events.push(turnCompleteEvent());

    await expect(promptPromise).resolves.toBe('hello');
    expect(promptComplete).toHaveBeenCalledWith({
      sessionId: 'session-1',
      text: 'hello',
      stopReason: 'end_turn',
    });
    expect(factory).toHaveBeenCalledWith({
      workspaceCwd: '/repo',
      modelServiceId: undefined,
      sessionScope: 'thread',
    });
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [{ type: 'text', text: 'summarize' }],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  // 【補足】承認モード（approvalMode。例: 'yolo' はツール実行を自動承認）が新規作成・読み込みの両方で
  // ファクトリーへ渡ることを検証する。
  it('passes approval mode to the session factory', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const factory = vi.fn().mockResolvedValue(session);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: factory,
    });

    await bridge.start();
    await bridge.newSession('/repo', { approvalMode: 'yolo' });
    await bridge.loadSession('session-1', '/repo', { approvalMode: 'yolo' });

    expect(factory).toHaveBeenNthCalledWith(1, {
      workspaceCwd: '/repo',
      modelServiceId: undefined,
      sessionScope: 'thread',
      approvalMode: 'yolo',
    });
    expect(factory).toHaveBeenNthCalledWith(2, {
      workspaceCwd: '/repo',
      modelServiceId: undefined,
      sessionId: 'session-1',
      sessionScope: 'thread',
      approvalMode: 'yolo',
    });

    events.close();
    bridge.stop();
  });

  // 【補足】sourceId（どのチャネルインスタンスのセッションかを示す ID。デーモン側に記録される）が
  // 新規作成・読み込みの両方でファクトリーへ渡ることを検証する。
  it('forwards source IDs to the session factory for new and loaded sessions', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const factory = vi.fn().mockResolvedValue(session);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: factory,
    });

    await bridge.start();
    await bridge.newSession('/repo', {
      sourceId: 'feishu-main',
    });
    await bridge.loadSession('session-1', '/repo', {
      sourceId: 'feishu-main',
    });

    expect(factory).toHaveBeenNthCalledWith(1, {
      workspaceCwd: '/repo',
      modelServiceId: undefined,
      sessionScope: 'thread',
      sourceId: 'feishu-main',
    });
    expect(factory).toHaveBeenNthCalledWith(2, {
      workspaceCwd: '/repo',
      modelServiceId: undefined,
      sessionId: 'session-1',
      sessionScope: 'thread',
      sourceId: 'feishu-main',
    });

    events.close();
    bridge.stop();
  });

  // 【補足】新規・読み込み・worktree 引き継ぎのいずれでも、セッションの所有チャネル（sourceId）が
  // 内部の sessionOwners に記録されることを検証する（アダプターツールの公開範囲に使われる）。
  // private フィールドを読むため `as unknown as {...}` で型を付け替えている（Java のリフレクションに近い用途）。
  it('records the owning channel for new, loaded and worktree-reset sessions', async () => {
    const events = new EventQueue();
    const factory = vi
      .fn()
      .mockResolvedValueOnce(createFakeSession(events, 's-new'))
      .mockResolvedValueOnce(createFakeSession(events, 's-load'))
      .mockResolvedValueOnce({
        ...createFakeSession(events, 's-reset'),
        worktree: { slug: 'task', path: '/repo-wt', branch: 'task' },
        worktreeState: 'persisted-v1' as const,
      });
    const host: DaemonChannelLoopMcpHost = {
      register: vi.fn().mockResolvedValue(undefined),
      unregister: vi.fn().mockResolvedValue(undefined),
    };
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: factory,
      sessionWorktreeReset: true,
      channelLoopMcpHost: host,
    });
    const owners = (bridge as unknown as { sessionOwners: Map<string, string> })
      .sessionOwners;

    await bridge.start();
    await bridge.newSession('/repo', { sourceId: 'bot-a' });
    await bridge.loadSession('s-load', '/repo', { sourceId: 'bot-b' });
    await bridge.resetWorktreeSession('s-new', '/repo', { sourceId: 'bot-c' });

    expect(owners.get('s-new')).toBe('bot-a');
    expect(owners.get('s-load')).toBe('bot-b');
    expect(owners.get('s-reset')).toBe('bot-c');
    events.close();
    bridge.stop();
  });

  // 【補足】prompt() の応答が先に返り、テキスト断片と turn_complete が後から（setTimeout(0) 後に）届く場合でも、
  // ブリッジが turn_complete まで待って遅れて届いた断片を取りこぼさないことを検証する。
  it('drains daemon chunks queued with prompt completion', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      setTimeout(() => {
        events.push({
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            sessionId: 'session-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'late chunk' },
            },
          },
        });
        events.push(turnCompleteEvent());
      }, 0);
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'late chunk',
    );

    events.close();
    bridge.stop();
  });

  // 【補足】ツール呼び出しを挟んだターンでは、ツール呼び出し前の前置き（'Let me search. '）を捨て、
  // 最後のツール呼び出し以降のテキストだけを prompt() の戻り値にすることを検証する。
  it('returns only the final turn text after daemon tool calls', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Let me search. ' },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            kind: 'search',
            title: 'Search',
            status: 'pending',
          },
        },
      });
      events.push({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Final answer.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Final answer.',
    );

    events.close();
    bridge.stop();
  });

  // 【補足】_meta.toolLifecycle だけを持つ tool_call_update（メタデータのみの通知。未知のバージョン 99 も含む）は、
  // エラーにもツールカード（toolCall イベント）にもせず静かに無視することを検証する。
  it.each(['started', 'ended', 'unknown'])(
    'ignores metadata-only tool lifecycle %s without output cards',
    async (phase) => {
      const events = new EventQueue();
      const session = createFakeSession(events);
      session.prompt.mockImplementation(async () => {
        events.push({
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            sessionId: 'session-1',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'call',
              _meta: {
                toolLifecycle: {
                  v: phase === 'unknown' ? 99 : 1,
                  phase,
                  kind: 'tool',
                },
              },
            },
          },
        });
        events.push({
          id: 2,
          v: 1,
          type: 'session_update',
          data: {
            sessionId: 'session-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Done.' },
            },
          },
        });
        events.push(turnCompleteEvent());
        return { stopReason: 'end_turn' };
      });
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn().mockResolvedValue(session),
      });
      const errors: Error[] = [];
      const tools: unknown[] = [];
      const texts: string[] = [];
      bridge.on('error', (error) => errors.push(error));
      bridge.on('toolCall', (event) => tools.push(event));
      bridge.on('textChunk', (_sessionId, text) => texts.push(text));
      await bridge.start();
      await bridge.newSession('/repo');
      await expect(bridge.prompt('session-1', 'run it')).resolves.toBe('Done.');
      expect(errors).toEqual([]);
      expect(tools).toEqual([]);
      expect(texts).toEqual(['Done.']);
      events.close();
      bridge.stop();
    },
  );

  // 【補足】シェル実行中の進捗ハートビート（kind 無しの in_progress 更新）は、形式不正として error を出したり
  // ツールカードにしたりせず捨てることを検証する。
  it('drops kind-less in_progress heartbeats without flagging the session as malformed', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-1',
            status: 'in_progress',
            _meta: {
              toolName: 'run_shell_command',
              shellProgress: { type: 'shell_progress', elapsedMs: 10_000 },
            },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const errors: Error[] = [];
    const toolCalls: unknown[] = [];
    bridge.on('error', (err) => errors.push(err));
    bridge.on('toolCall', (event) => toolCalls.push(event));

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'run it')).resolves.toBe('Done.');
    expect(errors).toHaveLength(0);
    expect(toolCalls).toHaveLength(0);

    events.close();
    bridge.stop();
  });

  // A background workflow's approval belongs to no turn: it must not cut
  // the turn's collected reply, and its terminal update is no tool card.
  //
  // 日本語
  // バックグラウンドワークフローの承認はどのターンにも属さない。ターンで集めた応答を区切ってはならず、
  // その終端の更新もツールカードにしない。
  // 【補足】backgroundWorkflowApproval 付きの要求は permissionRequest は通知するが responseBoundary
  // （応答の区切り）を出さず、完了更新も toolCall にしない。比較用に通常の承認（req-fg）も流し、
  // そちらは両方とも発生することを確認する。
  it('keeps background workflow approvals out of the turn and its tool cards', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const permissionRequest = vi.fn();
    const responseBoundary = vi.fn();
    const toolCalls: unknown[] = [];
    bridge.on('permissionRequest', permissionRequest);
    bridge.on('responseBoundary', responseBoundary);
    bridge.on('toolCall', (event) => toolCalls.push(event));

    await bridge.start();
    await bridge.newSession('/repo');

    const approval = (requestId: string, background: boolean) =>
      ({
        requestId,
        sessionId: 'session-1',
        toolCall: {
          toolCallId: `${requestId}-tool`,
          kind: 'execute',
          title: 'Run command',
          rawInput: {},
          _meta: {
            workflowApproval: true,
            ...(background ? { backgroundWorkflowApproval: true } : {}),
          },
        },
        options: [
          { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        ],
      }) as RequestPermissionRequest & { requestId: string };
    const finished = (toolCallId: string, background: boolean) => ({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        kind: 'execute',
        status: 'completed',
        _meta: {
          workflowApproval: true,
          ...(background ? { backgroundWorkflowApproval: true } : {}),
        },
      },
    });

    events.push({
      id: 1,
      v: 1,
      type: 'permission_request',
      data: approval('req-bg', true),
    });
    events.push({
      id: 2,
      v: 1,
      type: 'session_update',
      data: finished('req-bg-tool', true),
    });
    await waitFor(() => expect(permissionRequest).toHaveBeenCalledTimes(1));
    // The control pair: an attached approval does both.
    // 対照用の組: ターンに結び付いた承認は両方（区切りとツールカード）を発生させる。
    events.push({
      id: 3,
      v: 1,
      type: 'permission_request',
      data: approval('req-fg', false),
    });
    events.push({
      id: 4,
      v: 1,
      type: 'session_update',
      data: finished('req-fg-tool', false),
    });
    await waitFor(() => expect(toolCalls).toHaveLength(1));

    expect(permissionRequest).toHaveBeenCalledTimes(2);
    expect(responseBoundary).toHaveBeenCalledOnce();
    expect(toolCalls).toEqual([
      expect.objectContaining({ toolCallId: 'req-fg-tool' }),
    ]);

    events.close();
    bridge.stop();
  });

  // 【補足】サブエージェントの進捗通知（kind 無しの in_progress、subagentProgress 付き）も、
  // 形式不正扱いせず捨てることを検証する。
  it('drops kind-less in_progress subagent progress without flagging the session as malformed', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'parent-call-1',
            status: 'in_progress',
            _meta: {
              subagentType: 'Explore',
              provenance: 'subagent',
              subagentProgress: true,
            },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const errors: Error[] = [];
    const toolCalls: unknown[] = [];
    bridge.on('error', (err) => errors.push(err));
    bridge.on('toolCall', (event) => toolCalls.push(event));

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'run it')).resolves.toBe('Done.');
    expect(errors).toHaveLength(0);
    expect(toolCalls).toHaveLength(0);

    events.close();
    bridge.stop();
  });

  // 【補足】上のハートビート破棄が広すぎないことの確認。shellProgress を持たない kind 無しの
  // in_progress フレームは本当に不正なので、error イベントとして報告されることを検証する。
  it('flags a kind-less in_progress frame WITHOUT shellProgress as malformed', async () => {
    // The heartbeat drop is scoped to frames carrying _meta.shellProgress, so
    // a genuinely malformed kind-less tool_call still reaches emitProtocolError
    // instead of being silently swallowed.
    //
    // 日本語
    // ハートビートの破棄は _meta.shellProgress を持つフレームに限定しているので、
    // 本当に不正な kind 無しの tool_call は黙って捨てられず、emitProtocolError まで届く。
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            status: 'in_progress',
            _meta: { toolName: 'run_shell_command' },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const errors: Error[] = [];
    bridge.on('error', (err) => errors.push(err));

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'run it')).resolves.toBe('Done.');
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].message).toContain('Malformed');

    events.close();
    bridge.stop();
  });

  // 【補足】最初の tool_call で受け取った kind（'execute'）をブリッジが覚えておき、kind を省略した
  // 完了更新（tool_call_update）にも補って toolCall イベントを出すこと、完了後はその記憶を消すことを検証する。
  it('restores the initial kind on a kindless terminal tool update', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            kind: 'execute',
            title: 'Run shell',
            status: 'in_progress',
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-1',
            status: 'completed',
          },
        },
      });
      events.push({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const errors: Error[] = [];
    const toolCalls: Array<{ kind: string; status: string }> = [];
    bridge.on('error', (err) => errors.push(err));
    bridge.on('toolCall', (event) => toolCalls.push(event));

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'run it')).resolves.toBe('Done.');
    expect(errors).toHaveLength(0);
    expect(toolCalls.map(({ kind, status }) => [kind, status])).toEqual([
      ['execute', 'in_progress'],
      ['execute', 'completed'],
    ]);
    // The terminal frame also retires the remembered kind.
    // 終端フレームは記憶していた kind も破棄する（Map が無限に育たないように）。
    expect(
      (
        bridge as unknown as {
          toolCallKindsBySession: Map<string, Map<string, string>>;
        }
      ).toolCallKindsBySession.has('session-1'),
    ).toBe(false);

    events.close();
    bridge.stop();
  });

  // 【補足】完了せずに終わったツール呼び出しの kind の記憶も、ブリッジ停止でセッションが外れた時点で
  // 破棄されることを検証する（メモリリーク防止）。
  it('drops remembered tool kinds when the session drops', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            kind: 'execute',
            title: 'Run shell',
            status: 'in_progress',
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const kinds = () =>
      (
        bridge as unknown as {
          toolCallKindsBySession: Map<string, Map<string, string>>;
        }
      ).toolCallKindsBySession;

    await bridge.start();
    await bridge.newSession('/repo');
    await expect(bridge.prompt('session-1', 'run it')).resolves.toBe('Done.');
    expect(kinds().get('session-1')?.get('call-1')).toBe('execute');

    events.close();
    bridge.stop();
    expect(kinds().has('session-1')).toBe(false);
  });

  // 【補足】サブエージェント内部の出力（_meta.parentToolCallId 付きの断片）は、チャネルへ返す
  // 最終応答に混ぜないことを検証する。
  it('excludes nested subagent text from the daemon response', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Nested research report.' },
            _meta: {
              parentToolCallId: 'agent-call-1',
              subagentType: 'Explore',
            },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Final answer.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Final answer.',
    );

    events.close();
    bridge.stop();
  });

  // 【補足】バックグラウンドタスク完了の通知（qwenDiscreteMessage 付きの独立メッセージ）は、
  // ターンの応答テキストに連結しないことを検証する。
  it('excludes discrete background notifications from the daemon response', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Final answer.' },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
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
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Final answer.',
    );

    events.close();
    bridge.stop();
  });

  // 【補足】ターン終了後に届くバックグラウンドタスクの応答（source: background_notification_response）が、
  // ターンの戻り値には混ざらず backgroundResponse イベントとして（タスク情報 context 付きで）通知されることを検証する。
  // backgroundTask が無い/taskId が空の旧形式メッセージは context を undefined として通知する。
  it('emits the completed background response without appending it to the active turn', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Initial answer.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const backgroundResponses: unknown[][] = [];
    bridge.on('backgroundResponse', (sessionId, text, context) => {
      backgroundResponses.push([sessionId, text, context]);
    });

    await bridge.start();
    await bridge.newSession('/repo');
    await expect(bridge.prompt('session-1', 'investigate')).resolves.toBe(
      'Initial answer.',
    );

    events.push({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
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
              turnComplete: false,
            },
          },
        },
      },
    });
    events.push({
      id: 3,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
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
            },
          },
        },
      },
    });
    for (const [id, backgroundTask] of [
      [4, undefined],
      [5, { taskId: '', status: 'completed', kind: 'agent' }],
    ] as const) {
      events.push({
        id,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Legacy background answer.' },
            _meta: {
              source: 'background_notification_response',
              qwenDiscreteMessage: true,
              ...(backgroundTask ? { backgroundTask } : {}),
            },
          },
        },
      });
    }

    await vi.waitFor(() => {
      expect(backgroundResponses).toEqual([
        [
          'session-1',
          'Background final answer.',
          {
            taskId: 'agent-1',
            status: 'completed',
            kind: 'agent',
            label: 'dependency check',
            turnComplete: false,
          },
        ],
        [
          'session-1',
          '',
          {
            taskId: 'agent-1',
            status: 'completed',
            kind: 'agent',
            label: 'dependency check',
            turnComplete: true,
          },
        ],
        ['session-1', 'Legacy background answer.', undefined],
        ['session-1', 'Legacy background answer.', undefined],
      ]);
    });

    events.close();
    bridge.stop();
  });

  // 【補足】ビジョンブリッジ（画像理解の中継）からの独立した通知は、ターン外でも textChunk イベントとして
  // チャネルへ流すことを検証する。
  it('emits discrete vision bridge notices as text chunks', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const textChunks: Array<[string, string]> = [];
    bridge.on('textChunk', (sessionId, text) => {
      textChunks.push([sessionId, text]);
    });

    await bridge.start();
    await bridge.newSession('/repo');
    events.push({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Vision bridge cancelled.' },
          _meta: {
            source: 'vision_bridge_notice',
            qwenDiscreteMessage: true,
          },
        },
      },
    });

    await vi.waitFor(() => {
      expect(textChunks).toEqual([['session-1', 'Vision bridge cancelled.']]);
    });

    events.close();
    bridge.stop();
  });

  // 【補足】スラッシュコマンド（例: /compress）の出力が複数届いた場合、途中経過ではなく最後の出力だけを
  // prompt() の戻り値にすることを検証する。
  it('returns only the final slash-command output from the daemon', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Compressing context...' },
            _meta: { source: 'slash_command' },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Context compressed.' },
            _meta: { source: 'slash_command' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Context compressed.',
    );

    events.close();
    bridge.stop();
  });

  // 【補足】同じターンにモデルの応答テキストがあれば、スラッシュコマンド出力よりそちらを優先して返すことを検証する。
  it('prefers daemon model text over slash-command output', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Slash output' },
            _meta: { source: 'slash_command' },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Model text' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Model text',
    );

    events.close();
    bridge.stop();
  });

  // 【補足】別セッション（session-2）宛てのスラッシュコマンド出力は、session-1 のプロンプト結果に混ぜないことを検証する。
  it('drops slash-command updates from another daemon session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-2',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Other session output' },
            _meta: { source: 'slash_command' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe('');

    events.close();
    bridge.stop();
  });

  // 【補足】ターン通知（turnNotice: 例「スキルは先頭 5 件だけ読み込まれた」）は、スラッシュコマンド出力のように
  // モデル応答に負けて消えるのではなく、空行を挟んでモデル応答の前に付けて返すことを検証する。
  it('carries a turn notice ahead of the model text instead of shadowing it', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Only the first 5 skills were loaded.',
            },
            _meta: { source: 'slash_command', turnNotice: true },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Model text' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Only the first 5 skills were loaded.\n\nModel text',
    );

    events.close();
    bridge.stop();
  });

  // 【補足】ツール呼び出しによる応答の区切り（それ以前のテキストは捨てられる）を挟んでも、
  // ターン通知だけは捨てずに最終応答の先頭に残ることを検証する。
  it('keeps the turn notice across a response boundary', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Only the first 5 skills were loaded.',
            },
            _meta: { source: 'slash_command', turnNotice: true },
          },
        },
      });
      // Drive the boundary from inside the turn: an out-of-band emit runs
      // before the queued notice is consumed, so it would clear nothing.
      //
      // 日本語
      // 区切りはターンの内側（イベントストリーム経由）から発生させる。外部から直接 emit すると、
      // キューに積んだ通知が消費される前に実行されてしまい、何も消さない（検証にならない）ため。
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            kind: 'read',
            title: 'Read',
            status: 'in_progress',
          },
        },
      });
      events.push({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Model text' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Only the first 5 skills were loaded.\n\nModel text',
    );

    events.close();
    bridge.stop();
  });

  // 【補足】通知だけでモデル応答が無いターンでは、末尾に余分な空行（'\n\n'）を付けないことを検証する。
  it('does not add a blank paragraph after a notice-only turn', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Only the first 5 skills were loaded.',
            },
            _meta: { source: 'slash_command', turnNotice: true },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Only the first 5 skills were loaded.',
    );

    events.close();
    bridge.stop();
  });

  // 【補足】ブリッジ内部の slashCommandOutput イベントを直接 emit した場合も、プロンプト側の購読処理が
  // セッション ID で絞り込み、別セッションの出力を拾わないことを検証する。
  it('ignores emitted slash-command output for another prompt session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      bridge.emit('slashCommandOutput', 'session-2', 'Other session output');
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe('');

    events.close();
    bridge.stop();
  });

  // 【補足】別セッション宛てのターン通知（session_update 経由）は、session-1 の応答に付けないことを検証する。
  it('ignores a turn notice for another prompt session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-2',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Only the first 5 skills were loaded.',
            },
            _meta: { source: 'slash_command', turnNotice: true },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Model text' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Model text',
    );

    events.close();
    bridge.stop();
  });

  // 【補足】turnNotice イベントを直接 emit した場合でも、別セッション宛てなら応答に付けないことを検証する。
  it('ignores an emitted turn notice aimed at another prompt session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      // Reach onTurnNotice directly: a session_update for session-2 never gets
      // this far, so only the session filter keeps the notice out.
      //
      // 日本語
      // onTurnNotice（プロンプト中の turnNotice リスナー）を直接叩く。session-2 宛ての session_update は
      // ここまで届かない（手前で弾かれる）ので、この経路ではセッションの絞り込みだけが通知を締め出す。
      bridge.emit(
        'turnNotice',
        'session-2',
        'Only the first 5 skills were loaded.',
      );
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Model text' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Model text',
    );

    events.close();
    bridge.stop();
  });

  // 【補足】権限確認なしで自動承認されたツール呼び出し（in_progress で届く）でも応答の区切りになり、
  // その後のテキストだけを返すことを検証する。
  it('returns only the final turn text after daemon auto-approved tool calls', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Let me inspect. ' },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            kind: 'read',
            title: 'Read',
            status: 'in_progress',
          },
        },
      });
      events.push({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Final answer.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Final answer.',
    );

    events.close();
    bridge.stop();
  });

  // 【補足】権限要求（permission_request）も応答の区切りとして扱い、要求前の「許可が必要です」系の前置きを捨てて
  // 承認後のテキストだけを返すことを検証する。permissionRequest リスナー内で即座に許可を返している。
  // `void` は Promise を意図的に待たないことを示す（未処理 Promise の lint 警告を避ける慣用句）。
  it('treats daemon permission requests as turn boundaries', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const permissionRequest: RequestPermissionRequest & { requestId: string } =
      {
        requestId: 'req-1',
        sessionId: 'session-1',
        toolCall: {
          toolCallId: 'tool-1',
          kind: 'shell',
          title: 'Run command',
        },
        options: [
          { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        ],
      } as RequestPermissionRequest & { requestId: string };
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'I need permission. ' },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'permission_request',
        data: permissionRequest,
      });
      events.push({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Final answer.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    bridge.on('permissionRequest', (event) => {
      void bridge.respondToPermission(event.requestId, {
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      });
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Final answer.',
    );

    events.close();
    bridge.stop();
  });

  // 【補足】計画（plan、TODO リスト）の更新も応答の区切りとして扱うことを検証する。
  it('treats daemon plan updates as turn boundaries', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Updating todos. ' },
          },
        },
      });
      events.push({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'Task', status: 'pending' }],
          },
        },
      });
      events.push({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done.' },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'end_turn' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).resolves.toBe(
      'Done.',
    );

    events.close();
    bridge.stop();
  });

  // 【補足】turn_error（例: モデル過負荷）が届いたら、prompt() を reject し、
  // 'turn error' を含む error イベントも発火することを検証する。
  it('rejects prompt and emits protocol error on turn_error', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => {
            events.push({
              v: 1,
              type: 'turn_error',
              data: {
                sessionId: 'session-1',
                message: 'model_overloaded',
                code: 'overloaded',
              },
            });
            reject(new Error('model_overloaded'));
          }, 0);
        }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const errors = vi.fn();
    bridge.on('error', errors);

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.prompt('session-1', 'summarize')).rejects.toThrow(
      'model_overloaded',
    );
    expect(errors).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('turn error'),
      }),
    );

    events.close();
    bridge.stop();
  });

  // 【補足】バックグラウンドターン（backgroundTurn 付き）の turn_complete では、実行中のメインのプロンプトの
  // 完了待ち（turn barrier）を解除しないことを検証する。prompt の応答が返っても finished が false のままで、
  // 本来の turn_complete が届いて初めて完了することを確認している。
  it('does not release the main turn barrier for a background terminal', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    let resolvePrompt!: () => void;
    session.prompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePrompt = () => resolve({ stopReason: 'end_turn' });
        }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    await bridge.start();
    await bridge.newSession('/repo');
    let finished = false;
    const prompt = bridge.prompt('session-1', 'work').then((result) => {
      finished = true;
      return result;
    });
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
    events.push({
      v: 1,
      type: 'turn_complete',
      data: {
        promptId: 'background-1',
        backgroundTurn: { turnId: 'background-1' },
      },
    });
    await drainMicrotasks();
    resolvePrompt();
    await drainMicrotasks();
    expect(finished).toBe(false);
    events.push({
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'answer' },
        },
      },
    });
    events.push(turnCompleteEvent());
    await expect(prompt).resolves.toBe('answer');
    events.close();
    bridge.stop();
  });

  // 【補足】prompt の応答後、turn_complete を待っている間（drain 中）に cancelSession() されたら、
  // 待ちを解除して空文字で完了させる（永久に待ち続けない）ことを検証する。
  it('resolves the turn barrier when a session is cancelled during prompt drain', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    let resolvePrompt: () => void = () => {};
    session.prompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePrompt = () => resolve({ stopReason: 'end_turn' });
        }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const promptPromise = bridge.prompt('session-1', 'hello');
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
    resolvePrompt();
    await bridge.cancelSession('session-1');
    await expect(promptPromise).resolves.toBe('');

    events.close();
    bridge.stop();
  });

  // 【補足】デーモンの各種イベントが ChannelBase 向けのイベントへ変換されることをまとめて検証する:
  // 思考（agent_thought_chunk → thoughtChunk）、ツール（→ toolCall）、利用可能コマンド（不正な要素は除外）、
  // モデル切り替え成功/失敗、セッション死亡（→ sessionDied。死亡後はコマンド一覧も消える）。
  it('emits tool, thought, model, commands, and session lifecycle events', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const thoughtChunk = vi.fn();
    const toolCall = vi.fn();
    const modelSwitched = vi.fn();
    const modelSwitchFailed = vi.fn();
    const sessionDied = vi.fn();

    bridge.on('thoughtChunk', thoughtChunk);
    bridge.on('toolCall', toolCall);
    bridge.on('modelSwitched', modelSwitched);
    bridge.on('modelSwitchFailed', modelSwitchFailed);
    bridge.on('sessionDied', sessionDied);

    await bridge.start();
    await bridge.newSession('/repo');

    events.push({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'thinking' },
        },
      },
    });
    events.push({
      id: 3,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tool-1',
          kind: 'read_file',
          title: 'Read file',
          status: 'completed',
          rawInput: { path: 'README.md' },
        },
      },
    });
    events.push({
      id: 4,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: '/help', description: 'Show help', input: null },
            null,
            { description: 'Missing name', input: null },
          ],
        },
      },
    });
    await waitFor(() =>
      expect(bridge.getAvailableCommands('session-1')).toEqual([
        { name: '/help', description: 'Show help', input: null },
      ]),
    );
    expect(bridge.availableCommands).toEqual([
      { name: '/help', description: 'Show help', input: null },
    ]);

    events.push({
      id: 5,
      v: 1,
      type: 'model_switched',
      data: { sessionId: 'session-1', modelId: 'qwen3-coder-plus' },
    });
    events.push({
      id: 6,
      v: 1,
      type: 'model_switch_failed',
      data: {
        sessionId: 'session-1',
        requestedModelId: 'missing-model',
        error: 'not configured',
      },
    });
    events.push({
      id: 7,
      v: 1,
      type: 'session_died',
      data: { sessionId: 'session-1', reason: 'agent exited' },
    });

    await waitFor(() =>
      expect(thoughtChunk).toHaveBeenCalledWith('session-1', 'thinking'),
    );
    expect(toolCall).toHaveBeenCalledWith({
      sessionId: 'session-1',
      toolCallId: 'tool-1',
      kind: 'read_file',
      title: 'Read file',
      status: 'completed',
      rawInput: { path: 'README.md' },
    });
    await waitFor(() =>
      expect(modelSwitched).toHaveBeenCalledWith({
        sessionId: 'session-1',
        modelId: 'qwen3-coder-plus',
      }),
    );
    await waitFor(() =>
      expect(modelSwitchFailed).toHaveBeenCalledWith({
        sessionId: 'session-1',
        requestedModelId: 'missing-model',
        error: 'not configured',
      }),
    );
    await waitFor(() =>
      expect(sessionDied).toHaveBeenCalledWith({
        sessionId: 'session-1',
        reason: 'agent exited',
      }),
    );
    expect(bridge.getAvailableCommands('session-1')).toEqual([]);

    events.close();
  });

  // 【補足】利用可能コマンドがセッションごとに保持され、旧 API の availableCommands は直近に更新された
  // セッションの一覧を返し、そのセッションが死んだら残っている別セッションの一覧へ戻ることを検証する。
  it('keeps available commands scoped per daemon session', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents, 'session-1');
    const secondSession = createFakeSession(secondEvents, 'session-2');
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession),
    });

    await bridge.start();
    await bridge.newSession('/repo');
    await bridge.newSession('/repo');

    firstEvents.push({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: '/one', description: 'First', input: null },
          ],
        },
      },
    });
    secondEvents.push({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-2',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: '/two', description: 'Second', input: null },
          ],
        },
      },
    });

    await waitFor(() =>
      expect(bridge.getAvailableCommands('session-2')).toEqual([
        { name: '/two', description: 'Second', input: null },
      ]),
    );
    expect(bridge.getAvailableCommands('session-1')).toEqual([
      { name: '/one', description: 'First', input: null },
    ]);
    expect(bridge.availableCommands).toEqual([
      { name: '/two', description: 'Second', input: null },
    ]);

    secondEvents.push({
      id: 3,
      v: 1,
      type: 'session_died',
      data: { reason: 'gone' },
    });
    await waitFor(() =>
      expect(bridge.getAvailableCommands('session-2')).toEqual([]),
    );
    expect(bridge.availableCommands).toEqual([
      { name: '/one', description: 'First', input: null },
    ]);

    firstEvents.close();
    secondEvents.close();
    bridge.stop();
  });

  // 【補足】コマンドの別名（altNames）が _meta 内・トップレベルのどちらで届いても保存済みコマンドに
  // 取り込まれ、別名の無いコマンドには altNames フィールド自体が付かないことを検証する。
  it('surfaces command aliases (altNames) carried in the wire snapshot', async () => {
    // The producer carries aliases in _meta.altNames (ACP's extension point); a
    // top-level altNames is also accepted for forward-compat. Both must be lifted
    // onto the stored command so attribution can recognize an aliased command.
    //
    // 日本語
    // 送信側は別名を _meta.altNames（ACP の拡張ポイント）に入れて送る。将来の互換性のため
    // トップレベルの altNames も受け付ける。どちらも保存するコマンドへ引き上げ、
    // 別名で入力されたコマンドを識別（attribution）できるようにする必要がある。
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    events.push({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            {
              name: '/compress',
              description: 'Compress context',
              input: null,
              _meta: { altNames: ['summarize'] },
            },
            {
              name: '/auth',
              description: 'Authenticate',
              input: null,
              altNames: ['login', 'connect'],
            },
            { name: '/help', description: 'Show help', input: null },
          ],
        },
      },
    });

    await waitFor(() => {
      const commands = bridge.getAvailableCommands('session-1');
      expect(commands).toHaveLength(3);
      expect(commands[0]).toMatchObject({
        name: '/compress',
        altNames: ['summarize'],
      });
      expect(commands[1]).toMatchObject({
        name: '/auth',
        altNames: ['login', 'connect'],
      });
      // A command with no aliases stays alias-free (the field is omitted).
      // 別名の無いコマンドは別名なしのまま（フィールド自体を省略する）。
      expect(commands[2].altNames).toBeUndefined();
    });

    events.close();
    bridge.stop();
  });

  // 【補足】altNames が配列でない不正なコマンドだけを捨て、同じ一覧の正しいコマンドは残すことを検証する。
  it('drops a command whose altNames is a malformed (non-array) wire value', async () => {
    // isAvailableCommand validates altNames' SHAPE (not just `name`): a malformed
    // payload — e.g. `altNames: 5` — would otherwise survive onto the command and
    // throw at the downstream `altNames.some(...)` recognition site. The malformed
    // entry is rejected; valid commands in the same snapshot are unaffected.
    //
    // 日本語
    // isAvailableCommand は `name` だけでなく altNames の「形」も検証する。不正なペイロード
    // （例: `altNames: 5`）を通すと、そのままコマンドに残り、後段で別名を判定する
    // `altNames.some(...)` の箇所で例外になってしまう。不正な要素は弾き、同じスナップショット内の
    // 正しいコマンドには影響を与えない。
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    events.push({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: '/bad', description: 'malformed', altNames: 5 },
            { name: '/help', description: 'Show help', input: null },
          ],
        },
      },
    });

    await waitFor(() => {
      const commands = bridge.getAvailableCommands('session-1');
      // Only the well-formed command survives; the malformed one is filtered out.
      // 正しい形のコマンドだけが残り、不正なものは除外される。
      expect(commands).toHaveLength(1);
      expect(commands[0]!.name).toBe('/help');
    });

    events.close();
    bridge.stop();
  });

  // 【補足】権限要求への応答経路の選択を 3 パターンで検証する（`$name` はケースの name をテスト名に埋め込む）:
  //   1. デーモンがセッション単位の投票（sessionPermissionVote）に対応し、クライアントにもメソッドがある
  //      → respondToSessionPermission を使う
  //   2. デーモンが非対応 → 旧来の respondToPermission
  //   3. クライアント（SDK）が古くメソッドが無い → 旧来の respondToPermission
  // あわせて、同じ要求への 2 回目の応答・permission_resolved 後の応答・セッション死亡後の応答が
  // いずれも false（受け付けない）になることも確認する。
  it.each([
    {
      name: 'uses session-scoped permission voting when supported',
      sessionPermissionVote: true,
      sessionMethod: true,
    },
    {
      name: 'uses legacy permission voting for older daemons',
      sessionPermissionVote: false,
      sessionMethod: true,
    },
    {
      name: 'uses legacy permission voting for older clients',
      sessionPermissionVote: true,
      sessionMethod: false,
    },
  ])('$name', async ({ sessionPermissionVote, sessionMethod }) => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const scopedVote = session.respondToSessionPermission;
    if (!sessionMethod) {
      delete (session as { respondToSessionPermission?: unknown })
        .respondToSessionPermission;
    }
    if (sessionPermissionVote && sessionMethod) {
      session.respondToPermission.mockResolvedValue(false);
    }
    const expectedVote =
      sessionPermissionVote && sessionMethod
        ? scopedVote
        : session.respondToPermission;
    const unexpectedVote =
      expectedVote === scopedVote ? session.respondToPermission : scopedVote;
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionPermissionVote,
    });
    const permissionRequest = vi.fn();
    bridge.on('permissionRequest', permissionRequest);

    await bridge.start();
    await bridge.newSession('/repo');

    const request: RequestPermissionRequest & { requestId: string } = {
      requestId: 'req-1',
      sessionId: 'session-1',
      toolCall: {
        toolCallId: 'tool-1',
        kind: 'edit',
        title: 'Edit file',
        rawInput: {},
      },
      options: [
        { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
      ],
    } as RequestPermissionRequest & { requestId: string };
    events.push({
      id: 6,
      v: 1,
      type: 'permission_request',
      data: request,
    });

    await waitFor(() =>
      expect(permissionRequest).toHaveBeenCalledWith({
        requestId: 'req-1',
        sessionId: 'session-1',
        request,
      }),
    );

    const response: RequestPermissionResponse = {
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    };
    await expect(bridge.respondToPermission('req-1', response)).resolves.toBe(
      true,
    );
    expect(expectedVote).toHaveBeenCalledWith('req-1', response);
    expect(unexpectedVote).not.toHaveBeenCalled();
    await expect(bridge.respondToPermission('req-1', response)).resolves.toBe(
      false,
    );

    const resolved = vi.fn();
    bridge.on('permissionResolved', resolved);
    events.push({
      id: 7,
      v: 1,
      type: 'permission_resolved',
      data: { requestId: 'req-1', outcome: response.outcome },
    });
    await waitFor(() =>
      expect(resolved).toHaveBeenCalledWith({
        requestId: 'req-1',
        outcome: response.outcome,
      }),
    );
    await expect(bridge.respondToPermission('req-1', response)).resolves.toBe(
      false,
    );

    events.push({
      id: 8,
      v: 1,
      type: 'permission_request',
      data: request,
    });
    await waitFor(() => expect(permissionRequest).toHaveBeenCalledTimes(2));
    let staleResponse: Promise<boolean> | undefined;
    bridge.once('sessionDied', () => {
      staleResponse = bridge.respondToPermission('req-1', response);
    });
    events.push({
      id: 9,
      v: 1,
      type: 'session_died',
      data: { reason: 'gone' },
    });
    await waitFor(() => expect(staleResponse).toBeDefined());
    await expect(staleResponse).resolves.toBe(false);

    events.close();
    bridge.stop();
  });

  // 【補足】optionId の無い 'selected' など形式不正な permission_resolved は、permissionResolved を発火せず
  // error イベントで報告することを検証する。
  it('rejects malformed permission resolution outcomes', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const permissionRequest = vi.fn();
    const permissionResolved = vi.fn();
    const errors = vi.fn();
    bridge.on('permissionRequest', permissionRequest);
    bridge.on('permissionResolved', permissionResolved);
    bridge.on('error', errors);

    await bridge.start();
    await bridge.newSession('/repo');

    events.push({
      id: 10,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'req-bad-outcome',
        toolCall: {
          toolCallId: 'tool-1',
          kind: 'edit',
          title: 'Edit file',
          rawInput: {},
        },
        options: [
          { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        ],
      },
    });
    await waitFor(() => expect(permissionRequest).toHaveBeenCalledOnce());

    events.push({
      id: 11,
      v: 1,
      type: 'permission_resolved',
      data: {
        requestId: 'req-bad-outcome',
        outcome: { outcome: 'selected' },
      },
    });

    await waitFor(() =>
      expect(errors).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Malformed daemon permission_resolved outcome',
        }),
      ),
    );
    expect(permissionResolved).not.toHaveBeenCalled();

    events.close();
    bridge.stop();
  });

  // 【補足】session-1 の権限要求について、別セッション（session-2）のストリームから permission_resolved が届いても
  // 無視して error を出すことを検証する（他セッションが勝手に解決済みにできないようにするため）。
  it('ignores permission resolution events from non-owning sessions', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents, 'session-1');
    const secondSession = createFakeSession(secondEvents, 'session-2');
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession),
    });
    const permissionResolved = vi.fn();
    const permissionRequest = vi.fn();
    const errors = vi.fn();
    bridge.on('permissionRequest', permissionRequest);
    bridge.on('permissionResolved', permissionResolved);
    bridge.on('error', errors);

    await bridge.start();
    await bridge.newSession('/repo');
    await bridge.newSession('/repo');

    firstEvents.push({
      id: 1,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'req-1',
        toolCall: {
          toolCallId: 'tool-1',
          kind: 'edit',
          title: 'Edit file',
          rawInput: {},
        },
        options: [
          { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        ],
      },
    });
    await waitFor(() => expect(permissionRequest).toHaveBeenCalledOnce());
    await expect(
      bridge.respondToPermission('req-1', {
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      }),
    ).resolves.toBe(true);

    secondEvents.push({
      id: 2,
      v: 1,
      type: 'permission_resolved',
      data: { requestId: 'req-1', outcome: { outcome: 'selected' } },
    });

    await waitFor(() =>
      expect(errors).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('non-owning session session-2'),
        }),
      ),
    );
    expect(permissionResolved).not.toHaveBeenCalled();
    expect(firstSession.respondToPermission).toHaveBeenCalledWith('req-1', {
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    expect(secondSession.respondToPermission).not.toHaveBeenCalled();
    await expect(
      bridge.respondToPermission('req-1', {
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      }),
    ).resolves.toBe(false);

    firstEvents.close();
    secondEvents.close();
    bridge.stop();
  });

  // 【補足】同じセッション ID の新しいクライアントで置き換えたとき:
  //   - 古い結び付けには sessionDied（reason: 'session_replaced'）を通知し、古いクライアントを cancel する
  //   - 古いセッションの権限要求の対応関係は破棄され、応答は false になる
  //   - 古いイベントストリームから遅れて届いた session_died は無視し、新しいセッションは生きたまま使える
  // ことを検証する。
  it('replaces duplicate daemon sessions and clears stale ownership state', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents, 'session-1');
    firstSession.events.mockImplementation(() => firstEvents);
    const secondSession = createFakeSession(secondEvents, 'session-1');
    secondSession.prompt.mockResolvedValue({ stopReason: 'end_turn' });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession),
    });
    const sessionDied = vi.fn();
    const permissionRequest = vi.fn();
    bridge.on('sessionDied', sessionDied);
    bridge.on('permissionRequest', permissionRequest);

    await bridge.start();
    await bridge.newSession('/repo');

    firstEvents.push({
      id: 1,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'req-1',
        toolCall: {
          toolCallId: 'tool-1',
          kind: 'edit',
          title: 'Edit file',
          rawInput: {},
        },
        options: [
          { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        ],
      },
    });
    await waitFor(() => expect(permissionRequest).toHaveBeenCalledOnce());
    await expect(
      bridge.respondToPermission('req-1', {
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      }),
    ).resolves.toBe(true);

    await expect(bridge.newSession('/repo')).resolves.toBe('session-1');

    await waitFor(() =>
      expect(sessionDied).toHaveBeenCalledWith({
        sessionId: 'session-1',
        reason: 'session_replaced',
      }),
    );
    await waitFor(() => expect(firstSession.cancel).toHaveBeenCalledOnce());
    await expect(
      bridge.respondToPermission('req-1', {
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      }),
    ).resolves.toBe(false);

    firstEvents.push({
      id: 2,
      v: 1,
      type: 'session_died',
      data: { reason: 'old pump finished late' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sessionDied).toHaveBeenCalledTimes(1);
    const promptPromise = bridge.prompt('session-1', 'still alive');
    secondEvents.push(turnCompleteEvent());
    await expect(promptPromise).resolves.toBe('');
    expect(secondSession.prompt).toHaveBeenCalledOnce();

    firstEvents.close();
    secondEvents.close();
    bridge.stop();
  });

  // 【補足】未結び付けのセッション ID への cancel/prompt/setSessionModel はエラーになり、同じセッションへの
  // プロンプトの二重送信（前のプロンプトが実行中）も拒否されることを検証する。
  it('rejects unknown sessions and concurrent prompts for one session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    let resolvePrompt: () => void = () => {};
    session.prompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePrompt = () => resolve({ stopReason: 'end_turn' });
        }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const promptComplete = vi.fn();
    bridge.on('promptComplete', promptComplete);

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(bridge.cancelSession('missing')).rejects.toThrow(
      'No daemon session bound for missing',
    );
    await expect(bridge.prompt('missing', 'hello')).rejects.toThrow(
      'No daemon session bound for missing',
    );
    await expect(
      bridge.setSessionModel('missing', 'qwen3-coder-plus'),
    ).rejects.toThrow('No daemon session bound for missing');

    const firstPrompt = bridge.prompt('session-1', 'first');
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
    await expect(bridge.prompt('session-1', 'second')).rejects.toThrow(
      'Prompt already in flight for daemon session session-1',
    );
    resolvePrompt();
    events.push(turnCompleteEvent());
    await expect(firstPrompt).resolves.toBe('');
    expect(promptComplete).toHaveBeenCalledWith({
      sessionId: 'session-1',
      text: '',
      stopReason: 'end_turn',
    });

    events.close();
    bridge.stop();
  });

  // 【補足】ここから画像添付のテスト群。デーモンが session_attachments に対応（sessionAttachments: true）していれば、
  // チャネルから来た base64 画像をデコードして uploadAttachment() でデーモンの添付ストアに保存し、
  // プロンプトには画像本体ではなく attachmentId 参照を入れる（Web Shell が後で同じ画像を再表示できるように）。
  // このテストは、各画像が Blob に正しくデコードされ連番のファイル名で送られること、プロンプトが
  // [画像参照..., テキスト] の順で組まれることを検証する。最後に session_died で実行中プロンプトが中断される。
  it('stores channel images so the daemon can replay them to Web Shell', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image.png',
        mimeType: 'image/png',
        size: 12,
      })
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image-2.jpeg',
        mimeType: 'image/jpeg',
        size: 13,
      });
    session.prompt.mockImplementation(
      (_req: unknown, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new DOMException('aborted', 'AbortError')),
            { once: true },
          );
        }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const promptPromise = bridge.prompt('session-1', 'describe', {
      images: [
        { data: 'AQID', mimeType: 'image/png' },
        { data: 'BAUG', mimeType: 'image/jpeg' },
      ],
    });
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
    expect(session.uploadAttachment).toHaveBeenNthCalledWith(
      1,
      expect.any(Blob),
      'image.png',
      'image/png',
      expect.any(AbortSignal),
    );
    expect(session.uploadAttachment).toHaveBeenNthCalledWith(
      2,
      expect.any(Blob),
      'image-2.jpeg',
      'image/jpeg',
      expect.any(AbortSignal),
    );
    const firstBlob = session.uploadAttachment.mock.calls[0]![0] as Blob;
    const secondBlob = session.uploadAttachment.mock.calls[1]![0] as Blob;
    expect(Buffer.from(await firstBlob.arrayBuffer())).toEqual(
      Buffer.from([1, 2, 3]),
    );
    expect(Buffer.from(await secondBlob.arrayBuffer())).toEqual(
      Buffer.from([4, 5, 6]),
    );
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [
          {
            type: 'image',
            attachmentId: 'image.png',
            mimeType: 'image/png',
            size: 12,
          },
          {
            type: 'image',
            attachmentId: 'image-2.jpeg',
            mimeType: 'image/jpeg',
            size: 13,
          },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.push({
      id: 10,
      v: 1,
      type: 'session_died',
      data: { reason: 'agent exited' },
    });
    await expect(promptPromise).rejects.toThrow('aborted');

    events.close();
    bridge.stop();
  });

  // 【補足】画像のアップロードが失敗したら prompt() はエラーになるが、「実行中」状態（hasActivePrompt）は
  // 解放され、次のプロンプトを普通に送れることを検証する。
  it('releases prompt state when a channel image upload fails', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment
      .mockRejectedValueOnce(new Error('upload failed'))
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image.png',
        mimeType: 'image/png',
        size: 12,
      });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(
      bridge.prompt('session-1', 'first', {
        images: [{ data: 'first-image', mimeType: 'image/png' }],
      }),
    ).rejects.toThrow('upload failed');
    expect(bridge.listSessions()).toEqual([
      {
        sessionId: 'session-1',
        workspaceCwd: '/repo',
        hasActivePrompt: false,
      },
    ]);
    await expect(
      bridge.prompt('session-1', 'second', {
        images: [{ data: 'second-image', mimeType: 'image/png' }],
      }),
    ).resolves.toBe('');

    events.close();
    bridge.stop();
  });

  // 【補足】複数画像のうち後の 1 枚が失敗したら、既にアップロード済みの画像を removeAttachment() で
  // 削除（ロールバック）することを検証する（デーモン側にゴミの添付を残さない）。
  it('removes uploaded channel images when a later upload fails', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image.png',
        mimeType: 'image/png',
        size: 12,
      })
      .mockRejectedValueOnce(new Error('second upload failed'));
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(
      bridge.prompt('session-1', 'describe', {
        images: [
          { data: 'first-image', mimeType: 'image/png' },
          { data: 'second-image', mimeType: 'image/jpeg' },
        ],
      }),
    ).rejects.toThrow('second upload failed');
    expect(session.removeAttachment).toHaveBeenCalledWith('image.png');

    events.close();
    bridge.stop();
  });

  // 【補足】ロールバックの削除処理が終わる前に、実行中状態が先に解放されることを検証する
  // （削除が遅くても次のプロンプトを待たせない）。removeAttachment の完了は resolveRemoval で手動制御している。
  it('releases prompt state before a failed upload rollback settles', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image.png',
        mimeType: 'image/png',
        size: 12,
      })
      .mockRejectedValueOnce(new Error('second upload failed'));
    let resolveRemoval: (removed: boolean) => void = () => {};
    session.removeAttachment.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        resolveRemoval = resolve;
      }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const promptPromise = bridge.prompt('session-1', 'describe', {
      images: [
        { data: 'first-image', mimeType: 'image/png' },
        { data: 'second-image', mimeType: 'image/jpeg' },
      ],
    });
    await waitFor(() =>
      expect(session.removeAttachment).toHaveBeenCalledOnce(),
    );
    expect(bridge.listSessions()[0]?.hasActivePrompt).toBe(false);
    resolveRemoval(true);
    await expect(promptPromise).rejects.toThrow('second upload failed');

    events.close();
    bridge.stop();
  });

  // 【補足】'IMAGE/PNG; charset=binary' のような表記ゆれのある MIME タイプを、小文字化・パラメータ除去して
  // 'image/png' に正規化してからアップロードすることを検証する。
  it('normalizes channel image MIME types before uploading', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await bridge.prompt('session-1', 'describe', {
      images: [{ data: 'base64-image', mimeType: 'IMAGE/PNG; charset=binary' }],
    });
    expect(session.uploadAttachment).toHaveBeenCalledWith(
      expect.any(Blob),
      'image.png',
      'image/png',
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  // 【補足】非標準の別名 'image/jpg' を正式な 'image/jpeg'（拡張子 .jpeg）に正規化することを検証する。
  it('normalizes the image/jpg alias before uploading', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image.png',
        mimeType: 'image/png',
        size: 12,
      })
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image-2.jpeg',
        mimeType: 'image/jpeg',
        size: 13,
      });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await bridge.prompt('session-1', 'describe', {
      images: [
        { data: 'AQID', mimeType: 'image/png' },
        { data: 'BAUG', mimeType: 'Image/JPG' },
      ],
    });
    expect(session.uploadAttachment).toHaveBeenNthCalledWith(
      2,
      expect.any(Blob),
      'image-2.jpeg',
      'image/jpeg',
      expect.any(AbortSignal),
    );
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [
          {
            type: 'image',
            attachmentId: 'image.png',
            mimeType: 'image/png',
            size: 12,
          },
          {
            type: 'image',
            attachmentId: 'image-2.jpeg',
            mimeType: 'image/jpeg',
            size: 13,
          },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  // 【補足】未対応の画像形式（image/tiff）はターン全体を失敗させずにその画像だけ飛ばし、stderr に
  // MIME タイプとセッション ID を含む警告を出すことを検証する。stderr はスパイで捕まえて内容を確認している。
  it('skips channel images with unrecognized MIME subtypes instead of failing the turn', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    let skippedWarning = '';
    try {
      await bridge.prompt('session-1', 'describe', {
        images: [
          { data: 'AQID', mimeType: 'image/png' },
          { data: 'BAUG', mimeType: 'image/tiff' },
        ],
      });
      skippedWarning = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }
    expect(session.uploadAttachment).toHaveBeenCalledOnce();
    expect(skippedWarning).toContain('image/tiff');
    expect(skippedWarning).toContain('for session session-1');
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [
          {
            type: 'image',
            attachmentId: 'image.png',
            mimeType: 'image/png',
            size: 12,
          },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  // 【補足】デーモンの添付サイズ上限（8 MiB）を 1 バイトでも超える画像は飛ばし、残りの画像とテキストで
  // ターンを続けることを検証する。
  it('skips channel images above the daemon attachment size limit instead of failing the turn', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    let skippedWarning = '';
    try {
      await bridge.prompt('session-1', 'describe', {
        images: [
          { data: 'AQID', mimeType: 'image/png' },
          {
            data: Buffer.alloc(8 * 1024 * 1024 + 1, 1).toString('base64'),
            mimeType: 'image/jpeg',
          },
        ],
      });
      skippedWarning = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }
    expect(session.uploadAttachment).toHaveBeenCalledOnce();
    expect(skippedWarning).toContain('image/jpeg');
    expect(skippedWarning).toContain('for session session-1');
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [
          {
            type: 'image',
            attachmentId: 'image.png',
            mimeType: 'image/png',
            size: 12,
          },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  // 【補足】デコード結果が 0 バイトになる画像（不正な base64）は飛ばしてターンを続けることを検証する。
  it('skips channel images that decode to zero bytes instead of failing the turn', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    let skippedWarning = '';
    try {
      await bridge.prompt('session-1', 'describe', {
        images: [
          { data: 'AQID', mimeType: 'image/png' },
          // Invalid base64 decodes to zero bytes; the daemon attachment
          // store rejects empty images with 400, which would fail the
          // whole turn.
          //
          // 日本語
          // 不正な base64 はデコードすると 0 バイトになる。デーモンの添付ストアは空画像を 400 で拒否するので、
          // そのまま送るとターン全体が失敗してしまう。
          { data: 'A', mimeType: 'image/jpeg' },
        ],
      });
      skippedWarning = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }
    expect(session.uploadAttachment).toHaveBeenCalledOnce();
    expect(skippedWarning).toContain('image/jpeg');
    expect(skippedWarning).toContain('for session session-1');
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [
          {
            type: 'image',
            attachmentId: 'image.png',
            mimeType: 'image/png',
            size: 12,
          },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  // 【補足】境界値テスト: ちょうど 8 MiB の画像は上限内としてアップロードされることを検証する（off-by-one 防止）。
  it('uploads a channel image at exactly the daemon attachment size limit', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 8 * 1024 * 1024,
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await bridge.prompt('session-1', 'describe', {
      images: [
        {
          data: Buffer.alloc(8 * 1024 * 1024, 1).toString('base64'),
          mimeType: 'image/png',
        },
      ],
    });
    expect(session.uploadAttachment).toHaveBeenCalledOnce();

    events.close();
    bridge.stop();
  });

  // 【補足】上限超過は base64 文字列の長さから見積もって判定し、巨大な文字列を実際にデコードしない
  // （無駄なメモリ確保をしない）ことを検証する。Buffer.from をスパイし、超過データで呼ばれていないことを確認する。
  it('rejects oversized channel images from the base64 length without decoding them', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bufferFrom = vi.spyOn(Buffer, 'from');
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const oversized = Buffer.alloc(8 * 1024 * 1024 + 1, 1).toString('base64');
    bufferFrom.mockClear();
    let decodedOversized = false;
    try {
      await bridge.prompt('session-1', 'describe', {
        images: [{ data: oversized, mimeType: 'image/jpeg' }],
      });
      decodedOversized = bufferFrom.mock.calls.some(
        (call) => call[0] === oversized,
      );
    } finally {
      stderr.mockRestore();
      bufferFrom.mockRestore();
    }
    expect(session.uploadAttachment).not.toHaveBeenCalled();
    expect(decodedOversized).toBe(false);

    events.close();
    bridge.stop();
  });

  // 【補足】パディング（'='）が不正な base64 は、長さからの見積もりでは上限ちょうどに見えても実際には上限を
  // 1 バイト超えてデコードされる。そうした画像も（デーモンに 413 で拒否される前に）飛ばすことを検証する。
  it('skips malformed-padded channel images that decode past the size limit', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockRejectedValue(
      new Error('daemon 413: Request body too large (max 8 MiB)'),
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    // Node's lenient base64 decoder ignores trailing padding that does not
    // complete a quantum, so both inputs decode to the 8 MiB limit plus one
    // byte even though a padding-counting length estimate stays at the limit.
    //
    // 日本語
    // Node の base64 デコーダーは寛容で、4 文字単位（quantum）を満たさない末尾のパディングを無視する。
    // そのため、パディングを数える長さ見積もりでは上限ちょうどに収まっていても、
    // 両方の入力とも実際には 8 MiB の上限＋1 バイトにデコードされる。
    const malformedOnePad = 'A'.repeat(11184812) + '=';
    const malformedTwoPad = 'A'.repeat(11184812) + '==';
    let skippedWarning = '';
    try {
      await bridge.prompt('session-1', 'describe', {
        images: [
          { data: malformedOnePad, mimeType: 'image/png' },
          { data: malformedTwoPad, mimeType: 'image/jpeg' },
        ],
      });
      skippedWarning = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }
    expect(session.uploadAttachment).not.toHaveBeenCalled();
    expect(skippedWarning).toContain('above the daemon attachment size limit');
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [{ type: 'text', text: 'describe' }],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  // 【補足】デーモンが session_attachments 非対応（sessionAttachments 未指定）なら、アップロードせずに
  // base64 のまま画像ブロックとしてプロンプトに直接埋め込む（インライン）ことを検証する。
  it('keeps prompt images inline when the daemon lacks session attachments', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await bridge.prompt('session-1', 'describe', {
      images: [
        { data: 'AQID', mimeType: 'image/png' },
        { data: 'BAUG', mimeType: 'image/jpeg' },
      ],
    });
    expect(session.uploadAttachment).not.toHaveBeenCalled();
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [
          { type: 'image', data: 'AQID', mimeType: 'image/png' },
          { type: 'image', data: 'BAUG', mimeType: 'image/jpeg' },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  // 【補足】デーモンが添付に対応していても、セッションクライアント（古い SDK）に uploadAttachment が無ければ
  // インライン方式にフォールバックすることを検証する。legacySession は省略可能メソッドを持たない最小構成。
  it('keeps legacy session clients compatible when attachment methods are absent', async () => {
    const events = new EventQueue();
    const prompt = vi.fn().mockResolvedValue({});
    const legacySession = {
      sessionId: 'session-1',
      workspaceCwd: '/repo',
      lastEventId: undefined,
      prompt,
      events: vi.fn(() => events),
      cancel: vi.fn().mockResolvedValue(undefined),
      setModel: vi.fn().mockResolvedValue({}),
      respondToPermission: vi.fn().mockResolvedValue(true),
    };
    const sessionFactory = async (): Promise<DaemonChannelSessionClient> =>
      legacySession;
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory,
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await bridge.prompt('session-1', 'describe', {
      images: [{ data: 'AQID', mimeType: 'image/png' }],
    });
    expect(prompt).toHaveBeenCalledWith(
      {
        prompt: [
          { type: 'image', data: 'AQID', mimeType: 'image/png' },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  // 【補足】インライン方式では、デーモンのリクエストボディ上限を超えないよう画像の合計サイズに予算（budget）を設け、
  // 予算に収まる先頭の画像だけを入れて残りは警告付きで飛ばすことを検証する。
  it('bounds the inline image payload for daemons without session attachments', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    // Three of these inflate to ~14 MiB of base64, past the daemon's
    // 10mb prompt-body limit, so only the first fits the inline budget.
    //
    // 日本語
    // これを 3 つ並べると base64 で約 14 MiB に膨らみ、デーモンのプロンプト本文の上限 10mb を超えるので、
    // インライン予算に収まるのは最初の 1 枚だけになる。
    const large = Buffer.alloc(3.5 * 1024 * 1024, 1).toString('base64');
    let skippedWarning = '';
    try {
      await bridge.prompt('session-1', 'describe', {
        images: [
          { data: large, mimeType: 'image/png' },
          { data: large, mimeType: 'image/jpeg' },
          { data: large, mimeType: 'image/webp' },
        ],
      });
      skippedWarning = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }
    expect(session.uploadAttachment).not.toHaveBeenCalled();
    expect(skippedWarning).toContain('image/jpeg');
    expect(skippedWarning).toContain('for session session-1');
    const promptCall = session.prompt.mock.calls[0]?.[0] as {
      prompt: Array<Record<string, unknown>>;
    };
    expect(
      promptCall.prompt.filter((block) => block['type'] === 'image'),
    ).toEqual([{ type: 'image', data: large, mimeType: 'image/png' }]);
    expect(promptCall.prompt).toContainEqual({
      type: 'text',
      text: 'describe',
    });

    events.close();
    bridge.stop();
  });

  // 【補足】インライン方式で画像を飛ばしたときの警告文が、添付ストアの上限ではなく「インライン予算」を
  // 理由として示すことを検証する（運用者が原因を誤解しないように）。
  it('names the inline budget when skipping oversized inline channel images', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    // A daemon without session_attachments has no attachment store, so the
    // skip line must name the inline budget, not the store's size limit.
    //
    // 日本語
    // session_attachments 非対応のデーモンには添付ストアが無いので、スキップ時のログには
    // ストアのサイズ上限ではなくインライン予算を理由として書かなければならない。
    const oversized = Buffer.alloc(8 * 1024 * 1024 + 1, 1).toString('base64');
    let skippedWarning = '';
    try {
      await bridge.prompt('session-1', 'describe', {
        images: [{ data: oversized, mimeType: 'image/jpeg' }],
      });
      skippedWarning = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }
    expect(skippedWarning).toContain('above the inline image budget');
    expect(skippedWarning).not.toContain(
      'above the daemon attachment size limit',
    );
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [{ type: 'text', text: 'describe' }],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  // 【補足】インライン方式でも、デコードすると空になる画像は飛ばすことを検証する。
  it('skips inline channel images that decode to nothing', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');

    let skippedWarning = '';
    try {
      await bridge.prompt('session-1', 'describe', {
        images: [{ data: 'A', mimeType: 'image/png' }],
      });
      skippedWarning = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }
    expect(skippedWarning).toContain('image/png');
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [{ type: 'text', text: 'describe' }],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  // 【補足】旧形式の 1 枚画像指定（imageBase64 + imageMimeType のペア）だけが渡された場合も
  // アップロード対象になることを検証する（古いアダプターとの互換）。
  it('uploads a legacy-only prompt image pair', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await bridge.prompt('session-1', 'describe', {
      imageBase64: 'AQID',
      imageMimeType: 'image/png',
    });
    expect(session.uploadAttachment).toHaveBeenCalledWith(
      expect.any(Blob),
      'image.png',
      'image/png',
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  // 【補足】images が空配列のときは旧形式ペアの方を使うことを検証する（空配列を「画像なし」と誤判定しない）。
  it('uploads the legacy pair when images is empty', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await bridge.prompt('session-1', 'describe', {
      images: [],
      imageBase64: 'AQID',
      imageMimeType: 'image/png',
    });
    expect(session.uploadAttachment).toHaveBeenCalledWith(
      expect.any(Blob),
      'image.png',
      'image/png',
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  // 【補足】data や mimeType が欠けた/空の要素、null 要素などの不正な画像エントリは、ターンを失敗させずに
  // 捨て、正しい画像だけを送ることを検証する。`as ChannelPromptImage` は型チェックをすり抜けて
  // 不正データを作るためのキャスト。
  it('drops malformed prompt image entries instead of failing the turn', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await bridge.prompt('session-1', 'describe', {
      images: [
        { data: 'AQID', mimeType: 'image/png' },
        // Extension adapters are out-of-contract input: entries can lack
        // fields the type declares required, be empty, or be null.
        //
        // 日本語
        // 拡張アダプターからの入力は型の約束が守られる保証がない: 型上は必須のフィールドが欠けていたり、
        // 空だったり、null だったりし得る。
        { data: 'BAUG' } as ChannelPromptImage,
        { mimeType: 'image/jpeg' } as ChannelPromptImage,
        { data: '', mimeType: 'image/webp' },
        { data: 'BAUG', mimeType: '' },
        null as unknown as ChannelPromptImage,
      ],
    });
    expect(session.uploadAttachment).toHaveBeenCalledOnce();
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [
          {
            type: 'image',
            attachmentId: 'image.png',
            mimeType: 'image/png',
            size: 12,
          },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  // 【補足】サブタイプが画像風でも主タイプが image でない（'audio/png'）ものは飛ばすことを検証する。
  it('skips channel images whose MIME type is not an image type', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    let skippedWarning = '';
    try {
      await bridge.prompt('session-1', 'describe', {
        images: [
          { data: 'AQID', mimeType: 'image/png' },
          { data: 'BAUG', mimeType: 'audio/png' },
        ],
      });
      skippedWarning = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }
    expect(session.uploadAttachment).toHaveBeenCalledOnce();
    expect(skippedWarning).toContain('audio/png');
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [
          {
            type: 'image',
            attachmentId: 'image.png',
            mimeType: 'image/png',
            size: 12,
          },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  // 【補足】複数画像のアップロードを並行（Promise.all 的）に行いつつ、プロンプト内の画像順は元の順序を保つことを
  // 検証する。1 枚目の完了を releaseFirst で止めたまま 2 枚目の開始を確認し、その後 1 枚目を完了させる。
  it('uploads channel images concurrently and keeps prompt order', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    let releaseFirst: ((value: Record<string, unknown>) => void) | undefined;
    session.uploadAttachment
      .mockImplementationOnce(
        () =>
          new Promise<Record<string, unknown>>((resolve) => {
            releaseFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image-2.jpeg',
        mimeType: 'image/jpeg',
        size: 13,
      });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const promptPromise = bridge.prompt('session-1', 'describe', {
      images: [
        { data: 'AQID', mimeType: 'image/png' },
        { data: 'BAUG', mimeType: 'image/jpeg' },
      ],
    });
    // Sequential uploads would not start the second one while the first is
    // still pending.
    // 順次アップロードなら、1 枚目が保留中の間は 2 枚目が始まらないはず（並行であることの確認）。
    await waitFor(() =>
      expect(session.uploadAttachment).toHaveBeenCalledTimes(2),
    );
    releaseFirst?.({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    await promptPromise;
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [
          {
            type: 'image',
            attachmentId: 'image.png',
            mimeType: 'image/png',
            size: 12,
          },
          {
            type: 'image',
            attachmentId: 'image-2.jpeg',
            mimeType: 'image/jpeg',
            size: 13,
          },
          { type: 'text', text: 'describe' },
        ],
        _meta: { [CHANNEL_PROMPT_META_KEY]: true },
      },
      expect.any(AbortSignal),
    );

    events.close();
    bridge.stop();
  });

  // 【補足】アップロード完了後、デーモンへのプロンプト受付（admission）前に cancelSession() されたら、
  // prompt は送らずに中断し、アップロード済みの画像を削除することを検証する。
  it('removes uploaded channel images when cancelled before prompt admission', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    let finishUpload!: (value: Record<string, unknown>) => void;
    session.uploadAttachment.mockImplementationOnce(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          finishUpload = resolve;
        }),
    );
    session.prompt.mockImplementationOnce(async (_request, signal) => {
      signal?.throwIfAborted();
      return {};
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const promptPromise = bridge.prompt('session-1', 'describe', {
      images: [{ data: 'AQID', mimeType: 'image/png' }],
    });
    await waitFor(() =>
      expect(session.uploadAttachment).toHaveBeenCalledOnce(),
    );
    finishUpload({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 3,
    });
    await bridge.cancelSession('session-1');

    await expect(promptPromise).rejects.toThrow('aborted');
    expect(session.prompt).not.toHaveBeenCalled();
    expect(session.removeAttachment).toHaveBeenCalledOnce();
    expect(session.removeAttachment).toHaveBeenCalledWith('image.png');

    events.close();
    bridge.stop();
  });

  // 【補足】デーモンがプロンプトの受付自体を拒否した（HTTP 400 などの DaemonHttpError）場合は、ターンが
  // 始まっていないので、アップロード済みの全画像を削除することを検証する。
  it('removes uploaded channel images when the daemon rejects prompt admission', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image.png',
        mimeType: 'image/png',
        size: 12,
      })
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image-2.jpeg',
        mimeType: 'image/jpeg',
        size: 13,
      });
    session.prompt.mockRejectedValueOnce(
      Object.assign(new Error('daemon 400: prompt admission denied'), {
        name: 'DaemonHttpError',
        status: 400,
      }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(
      bridge.prompt('session-1', 'describe', {
        images: [
          { data: 'AQID', mimeType: 'image/png' },
          { data: 'BAUG', mimeType: 'image/jpeg' },
        ],
      }),
    ).rejects.toThrow('prompt admission denied');
    expect(session.removeAttachment).toHaveBeenCalledTimes(2);
    expect(session.removeAttachment).toHaveBeenCalledWith('image.png');
    expect(session.removeAttachment).toHaveBeenCalledWith('image-2.jpeg');

    events.close();
    bridge.stop();
  });

  // 【補足】SDK 側の保留プロンプト上限（DaemonPendingPromptLimitError）で送れなかった場合も、
  // 受付前の失敗として画像を削除することを検証する。
  it('removes uploaded channel images when the local prompt queue is full', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    session.prompt.mockRejectedValueOnce(
      Object.assign(new Error('Pending prompts full: "session-1" (1/1)'), {
        name: 'DaemonPendingPromptLimitError',
      }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(
      bridge.prompt('session-1', 'describe', {
        images: [{ data: 'AQID', mimeType: 'image/png' }],
      }),
    ).rejects.toThrow('Pending prompts full');
    expect(session.removeAttachment).toHaveBeenCalledWith('image.png');

    events.close();
    bridge.stop();
  });

  // 【補足】受付後にターンがエラーになった（_daemonTurnError 付き）場合は、画像が既にセッション履歴の一部に
  // なっているので削除しないことを検証する。
  it('keeps uploaded channel images when an admitted turn errors', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    session.prompt.mockRejectedValueOnce(
      Object.assign(new Error('model_overloaded'), {
        name: 'DaemonHttpError',
        status: 500,
        _daemonTurnError: true,
      }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(
      bridge.prompt('session-1', 'describe', {
        images: [{ data: 'AQID', mimeType: 'image/png' }],
      }),
    ).rejects.toThrow('model_overloaded');
    expect(session.removeAttachment).not.toHaveBeenCalled();

    events.close();
    bridge.stop();
  });

  // 【補足】受付前か後か判別できない未知のエラー（接続リセット等）では、受付済みの可能性があるため
  // 安全側に倒して画像を削除しないことを検証する。
  it('keeps uploaded channel images when the prompt fails with an unrecognized error', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment.mockResolvedValueOnce({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });
    session.prompt.mockRejectedValueOnce(new Error('connection reset'));
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    await expect(
      bridge.prompt('session-1', 'describe', {
        images: [{ data: 'AQID', mimeType: 'image/png' }],
      }),
    ).rejects.toThrow('connection reset');
    expect(session.removeAttachment).not.toHaveBeenCalled();

    events.close();
    bridge.stop();
  });

  // 【補足】ロールバック中の削除自体が失敗した場合は、元のアップロードエラーを優先して投げつつ、
  // 削除失敗の理由・添付 ID・セッション ID を stderr にログ出力することを検証する。
  it('logs failed attachment removals while rolling back uploads', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.uploadAttachment
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'image.png',
        mimeType: 'image/png',
        size: 12,
      })
      .mockRejectedValueOnce(new Error('second upload failed'));
    session.removeAttachment.mockRejectedValueOnce(new Error('daemon gone'));
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    let rollbackLog = '';
    try {
      await expect(
        bridge.prompt('session-1', 'describe', {
          images: [
            { data: 'AQID', mimeType: 'image/png' },
            { data: 'BAUG', mimeType: 'image/jpeg' },
          ],
        }),
      ).rejects.toThrow('second upload failed');
      rollbackLog = stderr.mock.calls.join('');
    } finally {
      stderr.mockRestore();
    }
    expect(session.removeAttachment).toHaveBeenCalledWith('image.png');
    expect(rollbackLog).toContain('daemon gone');
    expect(rollbackLog).toContain('image.png');
    expect(rollbackLog).toContain('session-1');

    events.close();
    bridge.stop();
  });

  // 【補足】上の同名テストの別タイミング版。アップロード完了直後（ブリッジが session.prompt に進む前の
  // マイクロタスクの隙間）にキャンセルした場合も、受付を一度も行わず（promptAdmissions が 0）、
  // AbortError で終わり、画像を削除することを検証する。
  it('removes uploaded channel images when cancelled before prompt admission', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    let resolveUpload: (attachment: Record<string, unknown>) => void = () => {};
    const upload = new Promise<Record<string, unknown>>((resolve) => {
      resolveUpload = resolve;
    });
    session.uploadAttachment.mockReturnValueOnce(upload);
    let promptAdmissions = 0;
    session.prompt.mockImplementation(
      async (_req: unknown, signal?: AbortSignal) => {
        // Mirrors DaemonSessionClient.prompt: an already-aborted signal is
        // rejected before any admission request reaches the daemon.
        //
        // 日本語
        // DaemonSessionClient.prompt の挙動を再現: 既に中断済みのシグナルは、受付要求がデーモンに
        // 届く前に拒否される。
        signal?.throwIfAborted();
        promptAdmissions += 1;
        return {};
      },
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionAttachments: true,
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const promptPromise = bridge.prompt('session-1', 'describe', {
      images: [{ data: 'AQID', mimeType: 'image/png' }],
    });
    await waitFor(() =>
      expect(session.uploadAttachment).toHaveBeenCalledOnce(),
    );
    // Attached after the bridge's own reaction on the upload promise, so
    // the cancellation runs once the upload fulfills but before the bridge
    // resumes into session.prompt.
    //
    // 日本語
    // アップロード Promise に対するブリッジ自身の後続処理より後に登録しているので、
    // キャンセルはアップロード完了後、かつブリッジが session.prompt へ進む前に実行される。
    // 【補足】同じ Promise の then コールバックは登録順に実行される、という性質を利用している。
    void upload.then(() => bridge.cancelSession('session-1'));
    resolveUpload({
      type: 'image',
      attachmentId: 'image.png',
      mimeType: 'image/png',
      size: 12,
    });

    await expect(promptPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(promptAdmissions).toBe(0);
    expect(session.removeAttachment).toHaveBeenCalledOnce();
    expect(session.removeAttachment).toHaveBeenCalledWith('image.png');

    events.close();
    bridge.stop();
  });

  // 【補足】出力モード（outputMode）ごとのバックグラウンドタスク結果の扱いを検証する。
  // - per_task: 「このプロンプトのタスク結果」と印の付いた（CHANNEL_TASK_OUTPUT_META_KEY: true）応答を
  //   prompt() の戻り値として採用する（メインのテキストより優先）。
  // - 未指定: メインの応答テキストを返し、印付きの応答は採用もバックグラウンド通知もしない。
  // どちらのモードでも、印の無い無関係な応答は backgroundResponse として（ワークフロー起点情報付きで）通知され、
  // rewritten（書き換え済み）の応答は無視される。outputMode と workflowOrigin が _meta でデーモンへ渡ることも確認する。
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
      const events = new EventQueue();
      const session = createFakeSession(events);
      session.prompt.mockImplementation(async () => {
        events.push({
          v: 1,
          type: 'session_update',
          data: {
            sessionId: 'session-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Main result' },
            },
          },
        });
        for (const [claimed, text, rewritten] of [
          [true, 'Task result', false],
          [false, 'Unrelated result', false],
          [true, 'Rewritten task result', true],
          [false, 'Rewritten unrelated result', true],
        ] as const) {
          events.push({
            v: 1,
            type: 'session_update',
            data: {
              sessionId: 'session-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text },
                _meta: {
                  qwenDiscreteMessage: true,
                  source: 'background_notification_response',
                  rewritten,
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
            },
          });
        }
        events.push(turnCompleteEvent());
        return { stopReason: 'end_turn' };
      });
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn().mockResolvedValue(session),
      });
      const backgroundResponse = vi.fn();
      bridge.on('backgroundResponse', backgroundResponse);
      await bridge.start();
      await bridge.newSession('/repo');
      await expect(
        bridge.prompt('session-1', 'question', { outputMode, workflowOrigin }),
      ).resolves.toBe(outputMode ? 'Task result' : 'Main result');
      expect(
        session.prompt.mock.calls[0]?.[0]?._meta?.[
          CHANNEL_OUTPUT_MODE_META_KEY
        ],
      ).toBe(outputMode);
      expect(
        session.prompt.mock.calls[0]?.[0]?._meta?.[
          CHANNEL_WORKFLOW_ORIGIN_META_KEY
        ],
      ).toEqual(workflowOrigin);
      expect(backgroundResponse).toHaveBeenCalledOnce();
      expect(backgroundResponse).toHaveBeenCalledWith(
        'session-1',
        'Unrelated result',
        expect.objectContaining({ channelWorkflowOrigin: workflowOrigin }),
      );
      events.close();
      bridge.stop();
    },
  );

  // 【補足】per_task で採用したタスク結果の「部分的（partial）」フラグが、正しい応答に結び付くことを検証する。
  //   - same: 同じ turnId の空の終端メッセージが partial: true → onTaskResult に partial: true
  //   - unrelated: 別 turnId の終端メッセージ → 採用済み結果の partial は変えない（false）
  //   - replaced: 後から完全な結果が届いて置き換わる → その結果（partial: false）を採用
  it.each(['same', 'unrelated', 'replaced'] as const)(
    'keeps partiality attached to the selected background reply (%s)',
    async (terminal) => {
      const events = new EventQueue();
      const session = createFakeSession(events);
      session.prompt.mockImplementation(async () => {
        const emit = (
          text: string,
          turnId: string,
          turnComplete: boolean,
          partial = false,
        ) =>
          events.push({
            v: 1,
            type: 'session_update',
            data: {
              sessionId: 'session-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text },
                _meta: {
                  qwenDiscreteMessage: true,
                  source: 'background_notification_response',
                  [CHANNEL_TASK_OUTPUT_META_KEY]: true,
                  backgroundTask: {
                    taskId: 'task-1',
                    kind: 'agent',
                    status: 'completed',
                    turnId,
                    turnComplete,
                    partial,
                  },
                },
              },
            },
          });
        emit('Retained result', 'turn-1', false);
        emit('', terminal === 'unrelated' ? 'turn-2' : 'turn-1', true, true);
        if (terminal === 'replaced') emit('Complete result', 'turn-3', true);
        events.push(turnCompleteEvent());
        return { stopReason: 'end_turn' };
      });
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn().mockResolvedValue(session),
      });
      const onTaskResult = vi.fn();
      await bridge.start();
      await bridge.newSession('/repo');
      try {
        await expect(
          bridge.prompt('session-1', 'question', {
            outputMode: 'per_task',
            onTaskResult,
          }),
        ).resolves.toBe(
          terminal === 'replaced' ? 'Complete result' : 'Retained result',
        );
        expect(onTaskResult).toHaveBeenCalledExactlyOnceWith({
          partial: terminal === 'same',
        });
      } finally {
        events.close();
        bridge.stop();
      }
    },
  );

  // 【補足】per_task でデーモン側からキャンセル（stopReason: 'cancelled'）された場合は、捕捉済みのタスク結果を
  // 返さず ChannelPromptCancelledError にし、その古い結果が次のプロンプトに持ち越されないことを検証する。
  it('does not deliver captured task output after remote cancellation', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(async () => {
      events.push({
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Stale task result' },
            _meta: {
              qwenDiscreteMessage: true,
              source: 'background_notification_response',
              [CHANNEL_TASK_OUTPUT_META_KEY]: true,
            },
          },
        },
      });
      events.push(turnCompleteEvent());
      return { stopReason: 'cancelled' };
    });
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    await bridge.start();
    await bridge.newSession('/repo');
    await expect(
      bridge.prompt('session-1', 'question', { outputMode: 'per_task' }),
    ).rejects.toBeInstanceOf(ChannelPromptCancelledError);
    session.prompt.mockResolvedValue({ stopReason: 'end_turn' });
    await expect(
      bridge.prompt('session-1', 'fresh', { outputMode: 'per_task' }),
    ).resolves.toBe('');
    events.close();
    bridge.stop();
  });

  // 【補足】競合状態の検証: キャンセルされた 1 つ目のプロンプトの後始末（finally）が、既に始まっている
  // 2 つ目のプロンプトのタスク結果の受け皿（taskOutputs のエントリ）を消してしまわないこと。
  // 2 つのプロンプトの完了を finishFirst/finishSecond で手動制御し、順序を固定している。
  it('keeps a newer task claim while a cancelled prompt finishes unwinding', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    let finishFirst!: (result: { stopReason: string }) => void;
    let finishSecond!: (result: { stopReason: string }) => void;
    session.prompt
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSecond = resolve;
          }),
      );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    await bridge.start();
    await bridge.newSession('/repo');
    const claims = (bridge as unknown as { taskOutputs: Map<string, unknown> })
      .taskOutputs;
    const first = bridge.prompt('session-1', 'first', {
      outputMode: 'per_task',
    });
    const firstCancelled = expect(first).rejects.toBeInstanceOf(
      ChannelPromptCancelledError,
    );
    let second: Promise<string> | undefined;
    try {
      await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(1));
      await bridge.cancelSession('session-1');
      second = bridge.prompt('session-1', 'second', { outputMode: 'per_task' });
      await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(2));
      finishFirst({ stopReason: 'cancelled' });
      await firstCancelled;
      // Arrive after the old finally: an unconditional delete loses this reply.
      // 古いプロンプトの finally の後に届かせる。無条件に削除する実装だとこの応答が失われる。
      events.push({
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Second task result' },
            _meta: {
              qwenDiscreteMessage: true,
              source: 'background_notification_response',
              [CHANNEL_TASK_OUTPUT_META_KEY]: true,
              backgroundTask: {
                taskId: 'second-task',
                turnId: 'second-turn',
                turnComplete: true,
              },
            },
          },
        },
      });
      events.push(turnCompleteEvent());
      finishSecond({ stopReason: 'end_turn' });
      await expect(second).resolves.toBe('Second task result');
      expect(claims.has('session-1')).toBe(false);
    } finally {
      finishFirst?.({ stopReason: 'cancelled' });
      finishSecond?.({ stopReason: 'end_turn' });
      await firstCancelled;
      await second?.catch(() => undefined);
      events.close();
      bridge.stop();
    }
  });

  // 【補足】モデルに送る本文（内部コンテキスト付き）とは別に、利用者に見せる表示用テキスト（displayText）を
  // _meta で渡すこと、promptAuthorization（ワーカーのトークン）もチャネルプロンプトの証明として _meta に付くことを検証する。
  it('forwards a distinct user-facing prompt text in daemon metadata', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      promptAuthorization: 'worker-token',
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const promptPromise = bridge.prompt(
      'session-1',
      'internal context\n\nhello',
      {
        displayText: 'hello',
      },
    );
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [{ type: 'text', text: 'internal context\n\nhello' }],
        _meta: {
          [CHANNEL_PROMPT_META_KEY]: true,
          [CHANNEL_PROMPT_AUTHORIZATION_META_KEY]: 'worker-token',
          'qwen.daemon.promptDisplayText': 'hello',
        },
      },
      expect.any(AbortSignal),
    );

    events.push(turnCompleteEvent());
    await promptPromise;
    events.close();
    bridge.stop();
  });

  // 【補足】displayText が無いプロンプトでも、認可トークンは必ず _meta に付けることを検証する。
  it('presents the prompt authorization even without a display text', async () => {
    // The daemon validates the token for the channel-turn classification
    // too; a channel prompt without display text still needs it to keep
    // its classification (and the loop-rejection opt-out that rides it).
    //
    // 日本語
    // デーモンは「チャネルからのターン」という分類のためにもこのトークンを検証する。表示用テキストの無い
    // チャネルプロンプトでも、分類（およびそれに付随するループ拒否のオプトアウト）を保つためにトークンが必要。
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      promptAuthorization: 'worker-token',
    });

    await bridge.start();
    await bridge.newSession('/repo');

    const promptPromise = bridge.prompt('session-1', 'hello');
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [{ type: 'text', text: 'hello' }],
        _meta: {
          [CHANNEL_PROMPT_META_KEY]: true,
          [CHANNEL_PROMPT_AUTHORIZATION_META_KEY]: 'worker-token',
        },
      },
      expect.any(AbortSignal),
    );

    events.push(turnCompleteEvent());
    await promptPromise;
    events.close();
    bridge.stop();
  });

  // 【補足】stop() で実行中のプロンプトを AbortSignal 経由で中断し、デーモン側のセッションも cancel し、
  // sessionDied（reason: 'bridge_stopped'）を通知することを検証する。フェイクの prompt は
  // abort イベントを受けたら AbortError で reject するよう実装している。
  it('aborts in-flight prompts when the bridge stops', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockImplementation(
      (_req: unknown, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new DOMException('aborted', 'AbortError')),
            { once: true },
          );
        }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const sessionDied = vi.fn();
    bridge.on('sessionDied', sessionDied);

    await bridge.start();
    await bridge.newSession('/repo');
    const promptPromise = bridge.prompt('session-1', 'hello');
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());

    bridge.stop();
    await expect(promptPromise).rejects.toThrow('aborted');
    expect(session.cancel).toHaveBeenCalledOnce();
    expect(sessionDied).toHaveBeenCalledWith({
      sessionId: 'session-1',
      reason: 'bridge_stopped',
    });
  });

  // 【補足】cancelSession() で、まずローカルの実行中プロンプトを中断（abort）し、その後でデーモンの
  // cancel を呼ぶ、という順序を検証する（order 配列で呼び出し順を記録）。
  it('aborts in-flight prompts when cancelling a session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const order: string[] = [];
    session.cancel.mockImplementation(async () => {
      order.push('cancel');
    });
    session.prompt.mockImplementation(
      (_req: unknown, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              order.push('abort');
              reject(new DOMException('aborted', 'AbortError'));
            },
            { once: true },
          );
        }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await bridge.newSession('/repo');
    const promptPromise = bridge.prompt('session-1', 'hello');
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());

    await bridge.cancelSession('session-1');

    await expect(promptPromise).rejects.toThrow('aborted');
    expect(session.cancel).toHaveBeenCalledOnce();
    expect(order).toEqual(['abort', 'cancel']);

    events.close();
    bridge.stop();
  });

  // 【補足】権限応答の送信が失敗したら例外を伝え、その要求 ID の対応関係は破棄して、再送は false
  // （受け付けない）になることを検証する。
  it('clears permission ownership when daemon permission responses fail', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const permissionRequest = vi.fn();
    bridge.on('permissionRequest', permissionRequest);

    await bridge.start();
    await bridge.newSession('/repo');

    events.push({
      id: 1,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'req-fail',
        toolCall: {
          toolCallId: 'tool-1',
          kind: 'edit',
          title: 'Edit file',
          rawInput: {},
        },
        options: [
          { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        ],
      },
    });
    await waitFor(() => expect(permissionRequest).toHaveBeenCalledOnce());

    session.respondToPermission.mockRejectedValueOnce(
      new Error('permission failed'),
    );
    const response: RequestPermissionResponse = {
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    };
    await expect(
      bridge.respondToPermission('req-fail', response),
    ).rejects.toThrow('permission failed');
    await expect(
      bridge.respondToPermission('req-fail', response),
    ).resolves.toBe(false);

    events.close();
    bridge.stop();
  });

  // 【補足】セッション単位の投票で、デーモンが投票を拒否（false）した場合はそのまま false を返し、
  // 失敗（例外）した場合は例外を伝えて以後の応答を受け付けないことを検証する。
  it('passes refused and failed session-scoped permission votes through', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
      sessionPermissionVote: true,
    });
    const permissionRequest = vi.fn();
    bridge.on('permissionRequest', permissionRequest);

    await bridge.start();
    await bridge.newSession('/repo');

    events.push({
      id: 1,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'req-refused',
        toolCall: {
          toolCallId: 'tool-1',
          kind: 'edit',
          title: 'Edit file',
          rawInput: {},
        },
        options: [
          { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        ],
      },
    });
    await waitFor(() => expect(permissionRequest).toHaveBeenCalledOnce());

    const response: RequestPermissionResponse = {
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    };
    session.respondToSessionPermission.mockResolvedValueOnce(false);
    await expect(
      bridge.respondToPermission('req-refused', response),
    ).resolves.toBe(false);
    expect(session.respondToSessionPermission).toHaveBeenCalledWith(
      'req-refused',
      response,
    );

    events.push({
      id: 2,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'req-failed',
        toolCall: {
          toolCallId: 'tool-1',
          kind: 'edit',
          title: 'Edit file',
          rawInput: {},
        },
        options: [
          { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        ],
      },
    });
    await waitFor(() => expect(permissionRequest).toHaveBeenCalledTimes(2));

    session.respondToSessionPermission.mockRejectedValueOnce(
      new Error('permission failed'),
    );
    await expect(
      bridge.respondToPermission('req-failed', response),
    ).rejects.toThrow('permission failed');
    await expect(
      bridge.respondToPermission('req-failed', response),
    ).resolves.toBe(false);

    events.close();
    bridge.stop();
  });

  // 【補足】イベントストリームが終わる 4 つのケースがすべてセッション死亡（sessionDied）として扱われ、
  // 以後そのセッションへのプロンプトが拒否されることを、ケースごとに別のブリッジで検証する:
  //   1. ストリームが例外で失敗（ネットワーク断）→ reason はエラーメッセージ、lastDaemonError にも記録
  //   2. ストリームが正常終了 → reason: 'stream_ended'
  //   3. stream_error フレーム（購読者数上限など）→ reason はそのエラー
  //   4. client_evicted フレーム（キューあふれで追い出し）→ reason はその理由
  it('treats terminal stream frames and completion as session death', async () => {
    const failedEvents = new EventQueue();
    failedEvents.fail(new Error('network down'));
    const failedSession = createFakeSession(failedEvents);
    const failedBridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(failedSession),
    });
    const failedDied = vi.fn();
    failedBridge.on('sessionDied', failedDied);

    await failedBridge.start();
    await failedBridge.newSession('/repo');
    await waitFor(() =>
      expect(failedDied).toHaveBeenCalledWith({
        sessionId: 'session-1',
        reason: 'network down',
      }),
    );
    expect(failedBridge.lastDaemonError).toMatchObject({
      message: 'network down',
    });
    await expect(failedBridge.prompt('session-1', 'hello')).rejects.toThrow(
      'No daemon session bound for session-1',
    );

    const endedEvents = new EventQueue();
    const endedSession = createFakeSession(endedEvents);
    const endedBridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(endedSession),
    });
    const endedDied = vi.fn();
    endedBridge.on('sessionDied', endedDied);

    await endedBridge.start();
    await endedBridge.newSession('/repo');
    endedEvents.close();
    await waitFor(() =>
      expect(endedDied).toHaveBeenCalledWith({
        sessionId: 'session-1',
        reason: 'stream_ended',
      }),
    );

    const terminalEvents = new EventQueue();
    const terminalSession = createFakeSession(terminalEvents);
    const terminalBridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(terminalSession),
    });
    const terminalDied = vi.fn();
    terminalBridge.on('sessionDied', terminalDied);

    await terminalBridge.start();
    await terminalBridge.newSession('/repo');
    terminalEvents.push({
      id: 20,
      v: 1,
      type: 'stream_error',
      data: { error: 'subscriber limit reached' },
    });
    await waitFor(() =>
      expect(terminalDied).toHaveBeenCalledWith({
        sessionId: 'session-1',
        reason: 'subscriber limit reached',
      }),
    );
    await expect(terminalBridge.prompt('session-1', 'hello')).rejects.toThrow(
      'No daemon session bound for session-1',
    );

    const evictedEvents = new EventQueue();
    const evictedSession = createFakeSession(evictedEvents);
    const evictedBridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(evictedSession),
    });
    const evictedDied = vi.fn();
    evictedBridge.on('sessionDied', evictedDied);

    await evictedBridge.start();
    await evictedBridge.newSession('/repo');
    evictedEvents.push({
      id: 21,
      v: 1,
      type: 'client_evicted',
      data: { reason: 'queue_overflow' },
    });
    await waitFor(() =>
      expect(evictedDied).toHaveBeenCalledWith({
        sessionId: 'session-1',
        reason: 'queue_overflow',
      }),
    );
  });

  // 【補足】既存セッションの読み込みで、コンストラクターの modelServiceId / sessionScope と sessionId が
  // ファクトリーへ渡り、cancelSession() と setSessionModel() がセッションの cancel / setModel に中継されることを検証する。
  it('loads an existing daemon session and forwards cancel/model changes', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events, 'existing-session');
    const factory = vi.fn().mockResolvedValue(session);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      modelServiceId: 'default',
      sessionScope: 'user',
      sessionFactory: factory,
    });

    await bridge.start();
    await expect(bridge.loadSession('existing-session', '/repo')).resolves.toBe(
      'existing-session',
    );
    await bridge.cancelSession('existing-session');
    await bridge.setSessionModel('existing-session', 'qwen3-coder-plus');

    expect(factory).toHaveBeenCalledWith({
      workspaceCwd: '/repo',
      modelServiceId: 'default',
      sessionId: 'existing-session',
      sessionScope: 'user',
    });
    expect(session.cancel).toHaveBeenCalledOnce();
    expect(session.setModel).toHaveBeenCalledWith('qwen3-coder-plus');

    events.close();
    bridge.stop();
  });

  // 【補足】ここから「停止とセッション作成の競合」のテスト群。ファクトリーの完了を finishFactory で手動制御し、
  // 作成中に stop() を挟む。stop 後に届いた作成結果は結び付けずに 'stopped' で reject し、
  // デーモン上のセッションは cancel（終了）ではなく detach（切り離しのみ）で手放すことを検証する。
  // 【推測】detach を優先するのは、他のクライアントも使い得るデーモン側のセッションを止めないため。
  it('rejects and detaches a new session factory result that arrives after stop', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.detach = vi.fn().mockResolvedValue(undefined);
    let finishFactory!: (session: FakeSession) => void;
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn(
        () =>
          new Promise<DaemonChannelSessionClient>((resolve) => {
            finishFactory = resolve;
          }),
      ),
    });

    await bridge.start();
    const creating = bridge.newSession('/repo');
    await Promise.resolve();
    bridge.stop();
    finishFactory(session);

    await expect(creating).rejects.toThrow('stopped');
    expect(session.detach).toHaveBeenCalledOnce();
    expect(session.cancel).not.toHaveBeenCalled();
    expect(bridge.listSessions()).toEqual([]);
  });

  // 【補足】上と同じことを loadSession()（既存セッションの読み込み）で検証する。
  it('rejects and detaches a load factory result that arrives after stop', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events, 'existing-session');
    session.detach = vi.fn().mockResolvedValue(undefined);
    let finishFactory!: (session: FakeSession) => void;
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn(
        () =>
          new Promise<DaemonChannelSessionClient>((resolve) => {
            finishFactory = resolve;
          }),
      ),
    });

    await bridge.start();
    const loading = bridge.loadSession('existing-session', '/repo');
    await Promise.resolve();
    bridge.stop();
    finishFactory(session);

    await expect(loading).rejects.toThrow('stopped');
    expect(session.detach).toHaveBeenCalledOnce();
    expect(session.cancel).not.toHaveBeenCalled();
    expect(bridge.listSessions()).toEqual([]);
  });

  // 【補足】停止後に届いた古い作成結果を手放す際、detach メソッドが無い（unavailable）か失敗した（rejected）なら
  // cancel にフォールバックして確実に解放することを検証する。
  it.each(['unavailable', 'rejected'] as const)(
    'falls back to cancel when detach is %s for a stale factory result',
    async (detachState) => {
      const events = new EventQueue();
      const session = createFakeSession(events, 'stale-session');
      if (detachState === 'rejected') {
        session.detach = vi.fn().mockRejectedValue(new Error('detach failed'));
      }
      let finishFactory!: (session: FakeSession) => void;
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn(
          () =>
            new Promise<DaemonChannelSessionClient>((resolve) => {
              finishFactory = resolve;
            }),
        ),
      });

      await bridge.start();
      const creating = bridge.newSession('/repo');
      await Promise.resolve();
      bridge.stop();
      finishFactory(session);

      await expect(creating).rejects.toThrow('stopped');
      if (session.detach) {
        expect(session.detach).toHaveBeenCalledOnce();
      }
      expect(session.cancel).toHaveBeenCalledOnce();
      expect(bridge.listSessions()).toEqual([]);
    },
  );

  // 【補足】後始末（detach / cancel）が永久に終わらない（neverSettles）場合でも、それを待たずに
  // 作成呼び出しを 'stopped' のエラーで即座に reject し、sessionDied も出さないことを検証する
  // （デーモンが応答しなくてもチャネル側が固まらないように）。drainMicrotasks で待つのはマイクロタスクだけ。
  it.each([
    ['new', 'detach'],
    ['load', 'cancel'],
  ] as const)(
    'rejects stale %s without waiting for hanging %s',
    async (operation, cleanup) => {
      const events = new EventQueue();
      const sessionId =
        operation === 'new' ? 'new-session' : 'existing-session';
      const session = createFakeSession(events, sessionId);
      const neverSettles = vi.fn(() => new Promise<void>(() => undefined));
      if (cleanup === 'detach') {
        session.detach = neverSettles;
      } else {
        session.cancel = neverSettles;
      }
      let finishFactory!: (session: FakeSession) => void;
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn(
          () =>
            new Promise<DaemonChannelSessionClient>((resolve) => {
              finishFactory = resolve;
            }),
        ),
      });
      const sessionDied = vi.fn();
      bridge.on('sessionDied', sessionDied);

      await bridge.start();
      const pending =
        operation === 'new'
          ? bridge.newSession('/repo')
          : bridge.loadSession(sessionId, '/repo');
      let rejection: unknown;
      void pending.catch((error: unknown) => {
        rejection = error;
      });
      await Promise.resolve();
      bridge.stop();
      finishFactory(session);
      await drainMicrotasks();

      expect(rejection).toEqual(
        expect.objectContaining({
          message: 'Daemon channel bridge stopped during session creation',
        }),
      );
      expect(neverSettles).toHaveBeenCalledOnce();
      expect(bridge.listSessions()).toEqual([]);
      expect(sessionDied).not.toHaveBeenCalled();
    },
  );

  // 【補足】ファクトリーの完了直後に stop() がマイクロタスクとして積まれた場合の検証。作成呼び出し自体は
  // セッション ID で成功して返るが、続いて走る stop() がそのセッションを cancel して外すので、
  // 最終的に結び付いたセッションは残らない。
  it.each(['new', 'load'] as const)(
    'does not attach a %s factory result after a queued stop',
    async (operation) => {
      const events = new EventQueue();
      const sessionId =
        operation === 'new' ? 'new-session' : 'existing-session';
      const session = createFakeSession(events, sessionId);
      let finishFactory!: (session: FakeSession) => void;
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn(
          () =>
            new Promise<DaemonChannelSessionClient>((resolve) => {
              finishFactory = resolve;
            }),
        ),
      });

      await bridge.start();
      const creating =
        operation === 'new'
          ? bridge.newSession('/repo')
          : bridge.loadSession(sessionId, '/repo');
      await Promise.resolve();
      finishFactory(session);
      queueMicrotask(() => bridge.stop());

      await expect(creating).resolves.toBe(sessionId);
      expect(session.cancel).toHaveBeenCalledOnce();
      expect(bridge.listSessions()).toEqual([]);
    },
  );

  // 【補足】stop() → start() と再起動した後に、停止前に始まった作成の結果が届いても「古い世代」として
  // 扱い、結び付けないことを検証する（lifecycleGeneration による世代管理。再起動後の新しい作成は正常に結び付く）。
  it('keeps a pre-stop factory result stale after restart', async () => {
    const staleEvents = new EventQueue();
    const staleSession = createFakeSession(staleEvents, 'stale-session');
    staleSession.detach = vi.fn().mockResolvedValue(undefined);
    const currentEvents = new EventQueue();
    const currentSession = createFakeSession(currentEvents, 'current-session');
    let finishStaleFactory!: (session: FakeSession) => void;
    const factory = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<DaemonChannelSessionClient>((resolve) => {
            finishStaleFactory = resolve;
          }),
      )
      .mockResolvedValueOnce(currentSession);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: factory,
    });

    await bridge.start();
    const staleCreation = bridge.newSession('/repo');
    await Promise.resolve();
    bridge.stop();
    await bridge.start();
    finishStaleFactory(staleSession);

    await expect(staleCreation).rejects.toThrow('stopped');
    await expect(bridge.newSession('/repo')).resolves.toBe('current-session');
    expect(staleSession.detach).toHaveBeenCalledOnce();
    expect(staleSession.cancel).not.toHaveBeenCalled();
    expect(bridge.listSessions()).toEqual([
      {
        sessionId: 'current-session',
        workspaceCwd: '/repo',
        hasActivePrompt: false,
      },
    ]);

    currentEvents.close();
    bridge.stop();
  });

  // 【補足】discardSession() の条件付き破棄を検証する。同じセッション ID を別のトークン（呼び出し元の識別用
  // オブジェクト）で結び付け直した後、古いトークンで破棄しても現在の結び付けは外れず、現在のトークンで
  // 破棄したときだけ外れる。トークンはオブジェクトの同一性（===）で比較される。
  // 公開型に無い第 3 引数を渡すため、bindingBridge として型を付け替えている。
  it('conditionally discards only the binding owned by the expected token', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents, 'shared-session');
    const secondSession = createFakeSession(secondEvents, 'shared-session');
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession),
    });
    const bindingBridge = bridge as unknown as {
      newSession(
        cwd: string,
        options: undefined,
        bindingToken: object,
      ): Promise<string>;
      discardSession(sessionId: string, expectedToken: object): Promise<void>;
    };
    const firstToken = {};
    const secondToken = {};

    await bridge.start();
    await bindingBridge.newSession('/repo', undefined, firstToken);
    await bindingBridge.newSession('/repo', undefined, secondToken);
    await bindingBridge.discardSession('shared-session', firstToken);

    expect(bridge.listSessions()).toEqual([
      {
        sessionId: 'shared-session',
        workspaceCwd: '/repo',
        hasActivePrompt: false,
      },
    ]);
    expect(secondSession.cancel).not.toHaveBeenCalled();

    await bindingBridge.discardSession('shared-session', secondToken);
    expect(bridge.listSessions()).toEqual([]);
    expect(secondSession.cancel).toHaveBeenCalledOnce();
    expect(
      (
        bridge as unknown as {
          sessionBindingTokens: Map<string, object | undefined>;
        }
      ).sessionBindingTokens.size,
    ).toBe(0);
  });

  // 【補足】読み込みを要求した ID と異なるセッションをデーモンが返したら、エラーにして結び付けず、
  // 返ってきたセッションは detach で手放すことを検証する。
  it('rejects mismatched daemon session ids while loading', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events, 'different-session');
    session.detach = vi.fn().mockResolvedValue(undefined);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await bridge.start();
    await expect(
      bridge.loadSession('existing-session', '/repo'),
    ).rejects.toThrow(
      'Daemon returned session different-session while loading existing-session',
    );
    await expect(bridge.prompt('different-session', 'hello')).rejects.toThrow(
      'No daemon session bound for different-session',
    );
    expect(session.detach).toHaveBeenCalledOnce();

    events.close();
    bridge.stop();
  });

  // 【補足】形式不正なデーモンイベント（必須フィールド欠落の permission_request、配列でないコマンド一覧、
  // 空の model_switched、kind/toolCallId の無い tool_call_update）を例外で落とさず、
  // それぞれ専用メッセージの error イベントとして順に報告し、最後のものが lastDaemonError に残ることを検証する。
  it('surfaces malformed daemon events through the error channel', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    const errors = vi.fn();
    bridge.on('error', errors);

    await bridge.start();
    await bridge.newSession('/repo');

    events.push({
      id: 1,
      v: 1,
      type: 'permission_request',
      data: { requestId: 'req-1' },
    });
    events.push({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: 'not-an-array',
        },
      },
    });
    events.push({
      id: 3,
      v: 1,
      type: 'model_switched',
      data: {},
    });
    events.push({
      id: 4,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          status: 'running',
        },
      },
    });

    await waitFor(() => expect(errors).toHaveBeenCalledTimes(4));
    expect(errors).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        message: 'Malformed daemon permission_request event',
      }),
    );
    expect(errors).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        message: 'Malformed daemon available_commands_update event',
      }),
    );
    expect(errors).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        message: 'Malformed daemon model_switched event',
      }),
    );
    expect(errors).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        message: 'Malformed daemon tool_call_update event',
      }),
    );
    expect(bridge.lastDaemonError).toMatchObject({
      message: 'Malformed daemon tool_call_update event',
    });

    events.close();
    bridge.stop();
  });

  // 【補足】ここから listSessions()（結び付いているセッションの一覧。/sessions 系コマンドなどで使う）のテスト群。
  // セッションが無ければ空配列を返すことを検証する。
  it('listSessions returns empty array when no sessions are attached', async () => {
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn(),
    });
    await bridge.start();

    expect(bridge.listSessions()).toEqual([]);

    bridge.stop();
  });

  // 【補足】各セッションの hasActivePrompt が、プロンプト実行中だけ true になり、完了後に false へ戻ることを検証する。
  it('listSessions returns attached sessions with hasActivePrompt status', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents, 'session-1');
    const secondSession = createFakeSession(secondEvents, 'session-2');
    let resolvePrompt: () => void = () => {};
    firstSession.prompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePrompt = () => resolve({ stopReason: 'end_turn' });
        }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession),
    });
    await bridge.start();

    await bridge.newSession('/repo');
    await bridge.newSession('/repo');

    const sessions = bridge.listSessions();
    expect(sessions).toHaveLength(2);
    expect(sessions).toEqual(
      expect.arrayContaining([
        {
          sessionId: 'session-1',
          workspaceCwd: '/repo',
          hasActivePrompt: false,
        },
        {
          sessionId: 'session-2',
          workspaceCwd: '/repo',
          hasActivePrompt: false,
        },
      ]),
    );

    const promptPromise = bridge.prompt('session-1', 'hello');
    await waitFor(() => expect(firstSession.prompt).toHaveBeenCalledOnce());

    const during = bridge.listSessions();
    expect(
      during.find((s) => s.sessionId === 'session-1')?.hasActivePrompt,
    ).toBe(true);
    expect(
      during.find((s) => s.sessionId === 'session-2')?.hasActivePrompt,
    ).toBe(false);

    resolvePrompt();
    await promptPromise;

    expect(
      bridge.listSessions().find((s) => s.sessionId === 'session-1')
        ?.hasActivePrompt,
    ).toBe(false);

    firstEvents.close();
    secondEvents.close();
    bridge.stop();
  });

  // 【補足】session_died で外れたセッションは一覧から消えることを検証する。
  it('listSessions excludes dropped sessions', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    await bridge.start();

    await bridge.newSession('/repo');
    expect(bridge.listSessions()).toHaveLength(1);

    events.push({
      id: 1,
      v: 1,
      type: 'session_died',
      data: { reason: 'gone' },
    });
    await waitFor(() => expect(bridge.listSessions()).toEqual([]));

    events.close();
    bridge.stop();
  });

  // 【補足】デーモンがセッション死亡を通知したら、クライアント側のリソースも detach で解放することを検証する。
  it('releases a session client when the daemon reports it dead', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const detach = vi.fn().mockResolvedValue(undefined);
    session.detach = detach;
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    await bridge.start();

    await bridge.newSession('/repo');
    events.push({
      id: 1,
      v: 1,
      type: 'session_died',
      data: { reason: 'gone' },
    });

    await waitFor(() => expect(detach).toHaveBeenCalledOnce());

    events.close();
    bridge.stop();
  });

  // 【補足】cancelSession() でキャンセルされたプロンプトが終わった後、hasActivePrompt が false に戻ることを検証する。
  it('listSessions shows hasActivePrompt false after cancelSession', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    let resolvePrompt: () => void = () => {};
    session.prompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePrompt = () => resolve({ stopReason: 'cancelled' });
        }),
    );
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    await bridge.start();
    await bridge.newSession('/repo');

    const promptPromise = bridge.prompt('session-1', 'hello');
    await waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
    expect(
      bridge.listSessions().find((s) => s.sessionId === 'session-1')
        ?.hasActivePrompt,
    ).toBe(true);

    await bridge.cancelSession('session-1');
    resolvePrompt();
    await promptPromise;

    expect(
      bridge.listSessions().find((s) => s.sessionId === 'session-1')
        ?.hasActivePrompt,
    ).toBe(false);

    events.close();
    bridge.stop();
  });

  // 【補足】取り消しの「出どころ（provenance）」に応じてデーモンへの指示を使い分けることを検証する:
  //   - stop（ブリッジ停止）と detach-fallback（discardSession で detach に失敗した後のフォールバック）
  //     → interrupt()（ブリッジ側の都合による中断）
  //   - explicit-cancel（利用者による cancelSession）→ cancel()
  // 【推測】デーモン側で「利用者の明示的なキャンセル」とそれ以外を区別して記録・表示するため。
  it.each(['stop', 'detach-fallback', 'explicit-cancel'] as const)(
    'keeps %s cancellation provenance distinct',
    async (operation) => {
      const events = new EventQueue();
      const session = createFakeSession(events);
      const interrupt = vi.fn().mockResolvedValue(undefined);
      session.interrupt = interrupt;
      session.detach = vi.fn().mockRejectedValue(new Error('detach failed'));
      const bridge = new DaemonChannelBridge({
        cwd: '/repo',
        sessionFactory: vi.fn().mockResolvedValue(session),
      });
      await bridge.start();
      await bridge.newSession('/repo');
      if (operation === 'stop') bridge.stop();
      else if (operation === 'detach-fallback') {
        await bridge.discardSession(session.sessionId);
        expect(session.detach).toHaveBeenCalledOnce();
      } else await bridge.cancelSession(session.sessionId);
      expect(interrupt).toHaveBeenCalledTimes(
        operation === 'explicit-cancel' ? 0 : 1,
      );
      expect(session.cancel).toHaveBeenCalledTimes(
        operation === 'explicit-cancel' ? 1 : 0,
      );
      events.close();
    },
  );

  // 【補足】stop() 後は全セッションの結び付けが外れ、一覧が空になることを検証する。
  it('listSessions returns empty after bridge stop', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });
    await bridge.start();
    await bridge.newSession('/repo');
    expect(bridge.listSessions()).toHaveLength(1);

    bridge.stop();

    expect(bridge.listSessions()).toEqual([]);
    events.close();
  });

  // 【補足】同じ ID のセッションが置き換わった場合、一覧には重複せず新しい方（workspaceCwd: '/other'）だけが載ることを検証する。
  it('listSessions reflects session replacement with same ID', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents, 'session-1');
    const secondSession = createFakeSession(secondEvents, 'session-1');
    (secondSession as { workspaceCwd: string }).workspaceCwd = '/other';
    const bridge = new DaemonChannelBridge({
      cwd: '/repo',
      sessionFactory: vi
        .fn()
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession),
    });
    await bridge.start();
    await bridge.newSession('/repo');
    expect(bridge.listSessions()).toEqual([
      { sessionId: 'session-1', workspaceCwd: '/repo', hasActivePrompt: false },
    ]);

    await bridge.newSession('/other');
    const sessions = bridge.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toEqual({
      sessionId: 'session-1',
      workspaceCwd: '/other',
      hasActivePrompt: false,
    });

    firstEvents.close();
    secondEvents.close();
    bridge.stop();
  });
});
