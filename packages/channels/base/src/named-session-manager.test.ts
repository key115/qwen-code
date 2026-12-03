// 【補足】このファイルの役割: ./named-session-manager.ts の NamedSessionManager の単体テスト。
// NamedSessionManager はチャネルの「マルチセッション」機能で、1 人の所有者（チャネル × チャット × 送信者）ごとに
// 名前付きのタスク（＝エージェントセッション）を最大 8 個管理し、アクティブなタスクへ通常メッセージを振り向ける。
// ChannelBase.ts の `/session new|use|close|current` や `/sessions` コマンド、`/clear`（`/reset`）の reset()、
// 通常メッセージ配送時の resolve() から使われる。
// 状態は JSON ファイル（named-sessions.json）に永続化され、実際のセッション作成・読み込みは SessionRouter 経由で
// ChannelAgentBridge（デーモンとの通信）に委譲される。
// テストでは本物の SessionRouter と、メモリ上で動く偽のブリッジ（createBridge）を組み合わせ、次の点を検証する:
//   - 既存の単一セッション経路（legacy route）の default タスクとしての取り込みと、無効な経路の破棄
//   - 所有者ごとの分離、タスク名の大文字小文字無視、上限 8 個、ビジー時の操作制限
//   - 永続化の失敗時に中途半端な状態を公開しない（作成したセッションを切り離して巻き戻す）こと
//   - worktree（専用 Git 作業ツリー）タスクのリセットと、デーモンが「置き換え済み（superseded）」と返したときの自己修復（heal）
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelAgentBridge } from './ChannelAgentBridge.js';
import { NamedSessionManager } from './named-session-manager.js';
import { canonicalizeWorkspacePath } from './paths.js';
import { readDaemonHttpErrorCode, SessionRouter } from './SessionRouter.js';

// 【補足】デーモンとの通信を担う ChannelAgentBridge の偽実装（テストダブル）。
// - live: 現在読み込まれている（生きている）セッション、known: これまでに作られた全セッションの情報。
// - newSession: 'session-1', 'session-2', ... と連番の ID を払い出す。worktree 指定時は /worktrees/<ID> を作業ツリーとする。
// - loadSession: 既知の情報で live に戻す。resetWorktreeSession: 同じ作業ツリーを新しい ID のセッションに引き継ぐ。
// - discardSession: live から外す。listSessions: live の一覧を返す。
// 各メソッドは vi.fn で包まれているので、呼び出し回数の検証や mockRejectedValue による失敗注入ができる。
function createBridge(): ChannelAgentBridge {
  let nextId = 0;
  const live = new Map<
    string,
    {
      workspaceCwd: string;
      worktree?: { slug: string; path: string; branch: string };
      worktreeState?: 'persisted-v1';
    }
  >();
  const known = new Map(live);
  return {
    availableCommands: [],
    on: vi.fn(),
    off: vi.fn(),
    newSession: vi.fn(async (workspaceCwd: string, options) => {
      const sessionId = `session-${++nextId}`;
      const info = options?.worktree
        ? {
            workspaceCwd,
            worktree: {
              slug: sessionId,
              path: `/worktrees/${sessionId}`,
              branch: sessionId,
            },
            worktreeState: 'persisted-v1',
          }
        : { workspaceCwd };
      live.set(sessionId, info);
      known.set(sessionId, info);
      return sessionId;
    }),
    loadSession: vi.fn(async (sessionId: string, workspaceCwd: string) => {
      live.set(
        sessionId,
        live.get(sessionId) ?? known.get(sessionId) ?? { workspaceCwd },
      );
      return sessionId;
    }),
    resetWorktreeSession: vi.fn(
      async (sessionId: string, workspaceCwd: string) => {
        // The daemon transfers the checkout: the replacement session owns the
        // SAME worktree path, and the superseded session leaves the live set.
        // デーモンはチェックアウト（作業ツリー）を移譲する: 置き換え後のセッションが「同じ」worktree のパスを所有し、
        // 置き換えられた（superseded）セッションは live の集合から外れる。
        const previous = known.get(sessionId);
        const replacementId = `session-${++nextId}`;
        const info = previous?.worktree
          ? {
              workspaceCwd,
              worktree: { ...previous.worktree },
              worktreeState: 'persisted-v1' as const,
            }
          : { workspaceCwd };
        live.set(replacementId, info);
        known.set(replacementId, info);
        live.delete(sessionId);
        return replacementId;
      },
    ),
    prompt: vi.fn().mockResolvedValue(''),
    cancelSession: vi.fn().mockResolvedValue(undefined),
    discardSession: vi.fn(async (sessionId: string) => {
      live.delete(sessionId);
    }),
    listSessions: vi.fn(() =>
      [...live].map(([sessionId, info]) => ({
        sessionId,
        ...info,
        hasActivePrompt: false,
      })),
    ),
  };
}

/** A daemon conflict error by shape (channels/base keeps no SDK dependency). （形だけ合わせたデーモンの競合エラー。channels/base は SDK に依存しないため） */
// 【補足】name: 'DaemonHttpError'・status: 409・body.code を持つ Error を作る。SessionRouter.ts の
// readDaemonHttpErrorCode() はクラスではなくこの形（ダックタイピング）でエラーコードを読み取る。
function daemonError(
  code: string,
  extraBody: Record<string, unknown> = {},
): Error {
  const error = new Error(`daemon rejected with ${code}`);
  error.name = 'DaemonHttpError';
  Object.assign(error, { status: 409, body: { code, ...extraBody } });
  return error;
}

// 【補足】テストで主に使うタスク所有者（グループチャット group-1 のスレッド topic-1 にいる送信者 alice）。
const alice = {
  senderId: 'alice',
  chatId: 'group-1',
  threadId: 'topic-1',
  isGroup: true,
};

describe('NamedSessionManager', () => {
  let dir: string;
  let bridge: ChannelAgentBridge;
  let router: SessionRouter;

  // 【補足】テストごとに一時ディレクトリ・偽ブリッジ・SessionRouter（recoveryMode: 'lazy' ＝起動時に一括復元せず
  // 必要になった時点で読み込む）を作り直す。
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'qwen-named-sessions-'));
    bridge = createBridge();
    router = new SessionRouter(bridge, '/workspace', 'user', undefined, {
      recoveryMode: 'lazy',
    });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // 【補足】標準構成の NamedSessionManager を作るヘルパー。isBusy（セッションが実行中か）は差し替え可能で、
  // now は固定時刻を返す。同じファイルパスで再度呼べば「再起動後のマネージャー」として使える。
  function manager(isBusy = vi.fn().mockReturnValue(false)) {
    return new NamedSessionManager({
      channelName: 'channel-a',
      cwd: '/workspace',
      filePath: join(dir, 'named-sessions.json'),
      router,
      isBusy,
      now: () => 1_000,
    });
  }

  /**
   * Restart harness for superseded-redirect tests: a fresh bridge whose daemon
   * "moved" the checkout of `oldSessionId` to session-2 (loading the old id
   * fails with the typed conflict), plus a fresh router and manager on the
   * same registry file so nothing is live yet.
   *
   * 日本語
   * 置き換え済み（superseded）へのリダイレクトを試すテスト用の再起動ハーネス: 新しいブリッジでは、デーモンが
   * `oldSessionId` のチェックアウトを session-2 に「移した」ことになっている（古い ID の読み込みは型付きの競合エラーで
   * 失敗する）。加えて、同じレジストリファイルを使う新しいルーターとマネージャーを用意するので、まだ何も live ではない。
   */
  function supersededRestart(filePath: string, oldSessionId: string) {
    const restartedBridge = createBridge();
    vi.mocked(restartedBridge.loadSession).mockImplementation(
      async (sessionId: string) => {
        if (sessionId === oldSessionId) {
          throw daemonError('worktree_session_superseded', {
            replacementSessionId: 'session-2',
          });
        }
        return sessionId;
      },
    );
    vi.mocked(restartedBridge.listSessions).mockReturnValue([
      {
        sessionId: 'session-2',
        workspaceCwd: '/workspace',
        hasActivePrompt: false,
        worktree: {
          slug: 'feature',
          path: `/worktrees/${oldSessionId}`,
          branch: 'feature',
        },
        worktreeState: 'persisted-v1',
      },
    ]);
    const restartedRouter = new SessionRouter(
      restartedBridge,
      '/workspace',
      'user',
      undefined,
      { recoveryMode: 'lazy' },
    );
    const restartedManager = new NamedSessionManager({
      channelName: 'channel-a',
      cwd: '/workspace',
      filePath,
      router: restartedRouter,
      isBusy: () => false,
    });
    return {
      bridge: restartedBridge,
      router: restartedRouter,
      manager: restartedManager,
    };
  }

  // 【補足】マルチセッション導入前から存在する通常の経路（legacy route）を、セッションを作り直さずに
  // 'default' タスクとして取り込むことを検証（機能を有効化しても既存の会話が途切れないように）。
  it('adopts the existing route as default without changing its session', async () => {
    const legacyId = await router.resolve(
      'channel-a',
      alice.senderId,
      alice.chatId,
      alice.threadId,
      '/workspace',
      true,
    );
    const named = manager();

    await expect(named.list(alice, false)).resolves.toEqual([
      expect.objectContaining({
        name: 'default',
        active: true,
        status: 'open',
      }),
    ]);
    expect(router.getSession('channel-a', 'alice', 'group-1')).toBe(legacyId);
    expect(bridge.loadSession).not.toHaveBeenCalled();
  });

  // 【補足】presentation(sessionId) がセッション ID からタスク名・状態・宛先を逆引きでき（開いた/閉じたタスクの両方）、
  // 返す宛先はコピーなので呼び出し側が書き換えても内部状態に影響しないこと、再起動後も同じ索引が復元されることを検証。
  it('indexes open and closed tasks and returns copied targets', async () => {
    const named = manager();
    const review = await named.create(alice, 'review');
    const feature = await named.create(alice, 'feature');
    await named.close(alice, 'review');

    const closed = named.presentation(review.sessionId);
    expect(closed).toEqual({
      taskName: 'review',
      status: 'closed',
      target: expect.objectContaining(alice),
    });
    expect(named.presentation(feature.sessionId)).toEqual({
      taskName: 'feature',
      status: 'open',
      target: expect.objectContaining(alice),
    });

    closed!.target.chatId = 'mutated';
    expect(named.presentation(review.sessionId)?.target.chatId).toBe(
      alice.chatId,
    );

    const restarted = manager();
    expect(restarted.presentation(review.sessionId)?.status).toBe('closed');
    expect(restarted.presentation(feature.sessionId)?.status).toBe('open');
  });

  // 【補足】resolvePresentation() は、まだ取り込まれていない legacy route のセッション ID なら、その場で default タスクとして
  // 取り込んで情報を返す（新規作成や再読み込みはしない）ことを検証。
  it('bootstraps presentation only from the exact selected legacy route', async () => {
    const legacyId = await router.resolve(
      'channel-a',
      alice.senderId,
      alice.chatId,
      alice.threadId,
      '/workspace',
      true,
    );
    const named = manager();

    await expect(named.resolvePresentation(legacyId)).resolves.toEqual({
      taskName: 'default',
      status: 'open',
      target: expect.objectContaining(alice),
    });
    expect(named.presentation(legacyId)).toEqual(
      expect.objectContaining({ taskName: 'default' }),
    );
    expect(bridge.newSession).toHaveBeenCalledTimes(1);
    expect(bridge.loadSession).not.toHaveBeenCalled();
  });

  // 【補足】未知の ID、別ワークスペースの経路、既にタスク一覧（catalog）を持つ所有者の余分な経路は、
  // default タスクとして取り込まない（undefined）ことを検証。誤って他の経路をタスク扱いしないため。
  it('does not bootstrap unknown, stale-workspace, or cataloged-owner routes', async () => {
    const named = manager();
    await expect(named.resolvePresentation('missing')).resolves.toBeUndefined();

    const staleId = await router.createManagedSession(
      { channelName: 'channel-a', ...alice },
      '/other-workspace',
    );
    router.activateManagedSession(
      staleId,
      { channelName: 'channel-a', ...alice },
      '/other-workspace',
    );
    await expect(named.resolvePresentation(staleId)).resolves.toBeUndefined();

    const review = await named.create(alice, 'review');
    const extraId = await router.createManagedSession(
      { channelName: 'channel-a', ...alice },
      '/workspace',
    );
    router.activateManagedSession(
      extraId,
      { channelName: 'channel-a', ...alice },
      '/workspace',
    );
    await expect(named.resolvePresentation(extraId)).resolves.toBeUndefined();
    expect(named.presentation(review.sessionId)?.taskName).toBe('review');
    await expect(named.list(alice, true)).resolves.toHaveLength(1);
  });

  // 【補足】チャネルのワークスペース外（/other-workspace）を向いた legacy route は破棄（discardSession）して忘れ、
  // 次の resolve でチャネルのワークスペースに新しいセッションを作ることを検証。
  it('forgets a legacy route outside the channel workspace', async () => {
    const legacyId = await router.createManagedSession(
      {
        channelName: 'channel-a',
        senderId: alice.senderId,
        chatId: alice.chatId,
      },
      '/other-workspace',
    );
    router.activateManagedSession(
      legacyId,
      {
        channelName: 'channel-a',
        senderId: alice.senderId,
        chatId: alice.chatId,
      },
      '/other-workspace',
    );

    const named = manager();
    await expect(named.list(alice, false)).resolves.toEqual([]);
    expect(bridge.discardSession).toHaveBeenCalledWith(legacyId);
    expect(router.getSession('channel-a', 'alice', 'group-1')).toBeUndefined();

    const freshSessionId = await named.resolve(alice);
    expect(freshSessionId).not.toBe(legacyId);
    expect(router.getSessionCwd(freshSessionId!)).toBe('/workspace');
  });

  // 【補足】古い経路の破棄がデーモン側のエラーで失敗しても、処理を止めずに新しいセッションで続行することを検証。
  it('continues after stale-route discard fails', async () => {
    const legacyId = await router.createManagedSession(
      {
        channelName: 'channel-a',
        senderId: alice.senderId,
        chatId: alice.chatId,
      },
      '/other-workspace',
    );
    router.activateManagedSession(
      legacyId,
      {
        channelName: 'channel-a',
        senderId: alice.senderId,
        chatId: alice.chatId,
      },
      '/other-workspace',
    );
    vi.mocked(bridge.discardSession).mockRejectedValueOnce(
      new Error('daemon IPC error'),
    );

    const named = manager();
    const freshSessionId = await named.resolve(alice);
    expect(freshSessionId).not.toBe(legacyId);
    expect(router.getSessionCwd(freshSessionId!)).toBe('/workspace');
  });

  // 【補足】送信者 'alice:x' + チャット 'group' と、送信者 'alice' + チャット 'x:group' は、コロン区切りで連結すると
  // 同じ経路キーになりうる（キーの衝突）。衝突相手の legacy route を自分の default として取り込まず、所有者ごとに
  // 正しく分離されることを検証。以下 3 つのテストも同じ衝突ケースの扱いを確認している。
  it('does not adopt a legacy route owned by a colliding sender and chat', async () => {
    const first = { senderId: 'alice:x', chatId: 'group' };
    const colliding = { senderId: 'alice', chatId: 'x:group' };
    const firstSessionId = await router.resolve(
      'channel-a',
      first.senderId,
      first.chatId,
      undefined,
      '/workspace',
    );
    const named = manager();
    await expect(named.list(first, false)).resolves.toEqual([
      expect.objectContaining({ name: 'default' }),
    ]);

    const created = await named.create(colliding, 'review');

    expect(created.sessionId).not.toBe(firstSessionId);
    await expect(named.list(first, false)).resolves.toEqual([
      expect.objectContaining({ name: 'default' }),
    ]);
    await expect(named.list(colliding, false)).resolves.toEqual([
      expect.objectContaining({ name: 'review' }),
    ]);
  });

  // 【補足】衝突した経路が本来の所有者のタスク一覧と矛盾する場合は、衝突側からは忘れて新しい default を作り、
  // 本来の所有者のタスクには影響しないことを検証。
  it('forgets a colliding route that conflicts with its true owner catalog', async () => {
    const first = { senderId: 'alice:x', chatId: 'group' };
    const colliding = { senderId: 'alice', chatId: 'x:group' };
    const named = manager();
    const firstTask = await named.create(first, 'review');
    const staleSessionId = await router.createManagedSession(
      { channelName: 'channel-a', ...first },
      '/workspace',
    );

    const collidingSessionId = await named.resolve(colliding);

    expect(collidingSessionId).not.toBe(staleSessionId);
    await expect(named.list(colliding, false)).resolves.toEqual([
      expect.objectContaining({ name: 'default', active: true }),
    ]);
    await expect(named.resolve(first)).resolves.toBe(firstTask.sessionId);
  });

  // 【補足】別ワークスペースの衝突経路も取り込まず、新しい default を作ることを検証。
  it('forgets a colliding route from another workspace', async () => {
    const first = { senderId: 'alice:x', chatId: 'group' };
    const colliding = { senderId: 'alice', chatId: 'x:group' };
    const staleSessionId = await router.createManagedSession(
      { channelName: 'channel-a', ...first },
      '/other-workspace',
    );
    const named = manager();

    const collidingSessionId = await named.resolve(colliding);

    expect(collidingSessionId).not.toBe(staleSessionId);
    await expect(named.list(colliding, false)).resolves.toEqual([
      expect.objectContaining({ name: 'default', active: true }),
    ]);
  });

  // 【補足】衝突側の所有者がタスクを作っても、まだ一度も訪れていない（取り込まれていない）本来の所有者の legacy route は
  // 壊されず、後で本来の所有者が default として使えることを検証。
  it('preserves an unvisited foreign legacy route before a colliding owner creates a task', async () => {
    const first = { senderId: 'alice:x', chatId: 'group' };
    const colliding = { senderId: 'alice', chatId: 'x:group' };
    const firstSessionId = await router.resolve(
      'channel-a',
      first.senderId,
      first.chatId,
      undefined,
      '/workspace',
    );
    const named = manager();

    const created = await named.create(colliding, 'review');

    expect(created.sessionId).not.toBe(firstSessionId);
    await expect(named.current(first)).resolves.toEqual(
      expect.objectContaining({
        name: 'default',
        sessionId: firstSessionId,
      }),
    );
    await expect(named.resolve(first)).resolves.toBe(firstSessionId);
  });

  // 【補足】タスク名は大文字小文字を区別せず重複を拒否する（表示は作成時の表記のまま）こと、
  // 別の送信者（bob）は同じ名前のタスクを独立に持てることを検証。
  it('isolates catalogs by sender and treats names case-insensitively', async () => {
    const named = manager();
    await named.create(alice, 'Review');
    await expect(named.create(alice, 'review')).rejects.toThrow(
      'already exists',
    );

    const bob = { ...alice, senderId: 'bob' };
    await expect(named.create(bob, 'review')).resolves.toEqual(
      expect.objectContaining({ name: 'review', active: true }),
    );
    await expect(named.list(alice, false)).resolves.toEqual([
      expect.objectContaining({ name: 'Review' }),
    ]);
    await expect(named.list(bob, false)).resolves.toEqual([
      expect.objectContaining({ name: 'review' }),
    ]);
  });

  // 【補足】resumeReserved() は、キューに積まれたターンが予約していたタスク（ここでは feature）のセッションを返すが、
  // 現在のアクティブタスク（review）やルーターの選択は変えないことを検証。既に live なので再読み込みもしない。
  it('reloads a reserved task without changing the current selection', async () => {
    const named = manager();
    const review = await named.create(alice, 'review');
    const feature = await named.create(alice, 'feature');
    await named.use(alice, 'review');
    vi.mocked(bridge.loadSession).mockClear();

    await expect(named.resumeReserved(alice, feature.sessionId)).resolves.toBe(
      feature.sessionId,
    );

    await expect(named.current(alice)).resolves.toEqual(
      expect.objectContaining({
        name: 'review',
        sessionId: review.sessionId,
      }),
    );
    expect(router.getSession('channel-a', 'alice', 'group-1')).toBe(
      review.sessionId,
    );
    expect(bridge.loadSession).not.toHaveBeenCalled();
  });

  // 【補足】予約されたタスクが他人のもの、または既に閉じられている場合は、安全側に倒して（fail closed）undefined を返し、
  // セッションを読み込まないことを検証。
  it('fails closed when a reserved task is foreign or unavailable', async () => {
    const named = manager();
    const review = await named.create(alice, 'review');

    await expect(
      named.resumeReserved({ ...alice, senderId: 'bob' }, review.sessionId),
    ).resolves.toBeUndefined();
    await expect(named.close(alice, 'review')).resolves.toBeDefined();
    await expect(
      named.resumeReserved(alice, review.sessionId),
    ).resolves.toBeUndefined();
    expect(bridge.loadSession).not.toHaveBeenCalled();
  });

  // 【補足】所有者あたりオープンなタスクは最大 8 個で、9 個目の作成はエラーになることを検証。
  it('caps each owner at eight open tasks', async () => {
    const named = manager();
    for (let index = 0; index < 8; index++) {
      await named.create(alice, `task-${index}`);
    }

    await expect(named.create(alice, 'task-8')).rejects.toThrow(
      'eight open tasks',
    );
  });

  // 【補足】実行中（busy）のタスクがあっても、別タスクへの切り替えや新規作成はできることを検証
  // （長い処理の最中に別の作業を始められるのがマルチセッションの目的）。
  it('allows creating and switching while named tasks are busy', async () => {
    const busy = vi.fn().mockReturnValue(false);
    const named = manager(busy);
    const first = await named.create(alice, 'first');
    const second = await named.create(alice, 'second');
    await named.use(alice, 'first');
    busy.mockReturnValue(true);

    await expect(named.use(alice, 'second')).resolves.toEqual(
      expect.objectContaining({ name: 'second', sessionId: second.sessionId }),
    );
    await expect(named.create(alice, 'third')).resolves.toEqual(
      expect.objectContaining({ name: 'third', active: true }),
    );
    expect(first.sessionId).not.toBe(second.sessionId);
  });

  // 【補足】lookup() は自分のタスクを名前（大文字小文字無視）で探すだけで、読み込みも選択変更もしないこと、
  // 他人のタスクは見つからないことを検証。
  it('looks up owned tasks without loading or changing selection', async () => {
    const named = manager();
    const review = await named.create(alice, 'Review');
    await named.create(alice, 'feature');
    vi.mocked(bridge.loadSession).mockClear();

    await expect(named.lookup(alice, 'review')).resolves.toEqual(
      expect.objectContaining({
        name: 'Review',
        sessionId: review.sessionId,
        active: false,
      }),
    );
    await expect(named.current(alice)).resolves.toEqual(
      expect.objectContaining({ name: 'feature', active: true }),
    );
    await expect(
      named.lookup({ ...alice, senderId: 'bob' }, 'review'),
    ).resolves.toBeUndefined();
    expect(bridge.loadSession).not.toHaveBeenCalled();
  });

  // 【補足】既に live なタスク間を行き来する切り替えでは loadSession を呼ばない（デーモン側のクライアントを差し替えない）ことを検証。
  it('rebinds an already live task without loading and replacing its client', async () => {
    const named = manager();
    await named.create(alice, 'first');
    await named.create(alice, 'second');
    vi.mocked(bridge.loadSession).mockClear();

    await named.use(alice, 'first');
    await named.use(alice, 'second');
    await named.use(alice, 'first');

    expect(bridge.loadSession).not.toHaveBeenCalled();
  });

  // 【補足】再起動後、休止中（dormant）のタスクへの切り替えで読み込みが失敗した場合、エラーを返して元の選択（first）を
  // 維持し、代わりに新しいセッションを作ったりしないことを検証（会話履歴を黙って失わないため）。
  it('keeps the prior selection when an exact dormant load fails', async () => {
    const filePath = join(dir, 'named-sessions.json');
    const firstManager = manager();
    const first = await firstManager.create(alice, 'first');
    const second = await firstManager.create(alice, 'second');
    await firstManager.use(alice, 'first');

    const restartedBridge = createBridge();
    vi.mocked(restartedBridge.loadSession).mockRejectedValue(
      new Error('transcript unavailable'),
    );
    const restartedRouter = new SessionRouter(
      restartedBridge,
      '/workspace',
      'user',
      undefined,
      { recoveryMode: 'lazy' },
    );
    restartedRouter.activateManagedSession(
      first.sessionId,
      {
        channelName: 'channel-a',
        senderId: alice.senderId,
        chatId: alice.chatId,
        threadId: alice.threadId,
        isGroup: true,
      },
      '/workspace',
    );
    const restarted = new NamedSessionManager({
      channelName: 'channel-a',
      cwd: '/workspace',
      filePath,
      router: restartedRouter,
      isBusy: () => false,
    });

    await expect(restarted.use(alice, 'second')).rejects.toThrow(
      'The current task was not changed',
    );
    expect(restartedRouter.getSession('channel-a', 'alice', 'group-1')).toBe(
      first.sessionId,
    );
    await expect(restarted.current(alice)).resolves.toEqual(
      expect.objectContaining({ name: 'first' }),
    );
    expect(restartedBridge.newSession).not.toHaveBeenCalled();
    expect(second.sessionId).not.toBe(first.sessionId);
  });

  // 【補足】未対応のバージョン（2）のレジストリファイルは、空として上書きせず例外で拒否することを検証
  // （新しい版で書かれた所有情報を古い版が消してしまう事故を防ぐ）。
  it('rejects unsupported registry versions instead of resetting ownership', () => {
    writeFileSync(
      join(dir, 'named-sessions.json'),
      JSON.stringify({ version: 2, owners: [] }),
    );

    expect(() => manager()).toThrow('Invalid named-session registry');
  });

  // 【補足】チャネルのワークスペースが変わった場合、古いレジストリを `.stale-*` に退避して空から始め、
  // stderr に警告を出すことを検証。別ディレクトリ用のタスクを誤って使い回さないため。
  it('archives the registry after the channel workspace changes', async () => {
    const named = manager();
    await named.create(alice, 'review');
    const filePath = join(dir, 'named-sessions.json');

    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      const restarted = new NamedSessionManager({
        channelName: 'channel-a',
        cwd: '/other-workspace',
        filePath,
        router,
        isBusy: () => false,
      });
      await expect(restarted.list(alice, true)).resolves.toEqual([]);
      expect(readdirSync(dir)).toEqual([
        expect.stringMatching(/^named-sessions\.json\.stale-/u),
      ]);
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('working directory changed'),
      );
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】シンボリックリンク経由と実体のパスのように、表記は違うが同じディレクトリを指すワークスペースは
  // 「変更」とみなさず、タスクも legacy route もそのまま維持する（退避も破棄もしない）ことを検証。
  // Windows ではシンボリックリンクの代わりにジャンクション（junction）を使う。
  it('preserves tasks and legacy routes across equivalent workspace paths', async () => {
    const realWorkspace = join(dir, 'real-workspace');
    const linkedWorkspace = join(dir, 'linked-workspace');
    mkdirSync(realWorkspace);
    symlinkSync(
      realWorkspace,
      linkedWorkspace,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const filePath = join(dir, 'named-sessions.json');
    const firstManager = new NamedSessionManager({
      channelName: 'channel-a',
      cwd: linkedWorkspace,
      filePath,
      router,
      isBusy: () => false,
    });
    await firstManager.create(alice, 'review');
    const bob = { ...alice, senderId: 'bob' };
    const bobSessionId = await router.resolve(
      'channel-a',
      bob.senderId,
      bob.chatId,
      bob.threadId,
      linkedWorkspace,
      true,
    );
    vi.mocked(bridge.discardSession).mockClear();

    const restarted = new NamedSessionManager({
      channelName: 'channel-a',
      cwd: realWorkspace,
      filePath,
      router,
      isBusy: () => false,
    });

    await expect(restarted.list(alice, false)).resolves.toEqual([
      expect.objectContaining({ name: 'review', active: true }),
    ]);
    await expect(restarted.resolve(bob)).resolves.toBe(bobSessionId);
    expect(readdirSync(dir)).not.toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^named-sessions\.json\.stale-/u),
      ]),
    );
    expect(bridge.discardSession).not.toHaveBeenCalled();
  });

  // 【補足】同じ所有者への作成を Promise.all で同時に 3 つ走らせても、内部で直列化されて全件が順序どおり記録され、
  // 原子的書き込み用の一時ファイルが残らないことを検証（並行実行時の更新消失（lost update）防止）。
  it('serializes concurrent changes for one owner and leaves no temp files', async () => {
    const named = manager();

    await Promise.all([
      named.create(alice, 'review'),
      named.create(alice, 'feature-a'),
      named.create(alice, 'feature-b'),
    ]);

    await expect(named.list(alice, false)).resolves.toEqual([
      expect.objectContaining({ name: 'review' }),
      expect.objectContaining({ name: 'feature-a' }),
      expect.objectContaining({ name: 'feature-b', active: true }),
    ]);
    expect(readdirSync(dir)).toEqual(['named-sessions.json']);
  });

  // 【補足】レジストリの保存に失敗した場合（親パスがファイルで mkdir できない）、作ったばかりのセッションを
  // 切り離して経路も残さないことを検証（どのタスクにも属さない孤児セッションを作らない）。
  it('detaches a newly created session when ownership persistence fails', async () => {
    const blockingFile = join(dir, 'not-a-directory');
    writeFileSync(blockingFile, 'block');
    const named = new NamedSessionManager({
      channelName: 'channel-a',
      cwd: '/workspace',
      filePath: join(blockingFile, 'named-sessions.json'),
      router,
      isBusy: () => false,
    });

    await expect(named.create(alice, 'review')).rejects.toThrow();
    expect(bridge.discardSession).toHaveBeenCalledWith('session-1');
    expect(router.getSession('channel-a', 'alice', 'group-1')).toBeUndefined();
  });

  // 【補足】書き込み失敗時は、メモリ上のレジストリも逆引き索引も更新前の状態のまま（失敗した feature は見えない）であることを検証。
  it('publishes neither registry nor presentation index after a write failure', async () => {
    const registryDir = join(dir, 'registry');
    const named = new NamedSessionManager({
      channelName: 'channel-a',
      cwd: '/workspace',
      filePath: join(registryDir, 'named-sessions.json'),
      router,
      isBusy: () => false,
    });
    const review = await named.create(alice, 'review');
    rmSync(registryDir, { recursive: true, force: true });
    writeFileSync(registryDir, 'block');

    await expect(named.create(alice, 'feature')).rejects.toThrow(
      'Failed to persist',
    );
    expect(named.presentation(review.sessionId)?.taskName).toBe('review');
    await expect(named.list(alice, true)).resolves.toEqual([
      expect.objectContaining({ name: 'review' }),
    ]);
  });

  // 【補足】作成失敗時のエラーメッセージ（チャットに表示される）に、デーモン内部のセッション ID を含めないことを検証
  // （内部識別子の漏えい防止）。
  it('does not expose daemon session identifiers in creation errors', async () => {
    vi.mocked(bridge.newSession).mockRejectedValueOnce(
      new Error('session secret-session-id failed'),
    );

    const error = await manager()
      .create(alice, 'review')
      .catch((caught) =>
        caught instanceof Error ? caught : new Error(String(caught)),
      );

    expect(error.message).toBe('Could not create task "review".');
    expect(error.message).not.toContain('secret-session-id');
  });

  // 【補足】閉じたタスクは通常の一覧に出ず、`all` 指定の一覧にだけ（セッション ID を含まない形で）出ること、
  // 再度 use すると同じセッション ID を読み込んで再開すること、保存形式がバージョン 1 であることを検証。
  it('closes and reopens the exact session without exposing IDs in views', async () => {
    const named = manager();
    const review = await named.create(alice, 'review');
    await named.close(alice, 'review');

    await expect(named.list(alice, false)).resolves.toEqual([]);
    await expect(named.list(alice, true)).resolves.toEqual([
      {
        name: 'review',
        status: 'closed',
        isolation: 'shared',
        active: false,
      },
    ]);
    await named.use(alice, 'review');
    expect(bridge.loadSession).toHaveBeenCalledWith(
      review.sessionId,
      '/workspace',
      { sourceId: 'channel-a' },
      expect.anything(),
    );

    const persisted = JSON.parse(
      readFileSync(join(dir, 'named-sessions.json'), 'utf8'),
    ) as { version: number };
    expect(persisted.version).toBe(1);
  });

  // 【補足】worktree タスクは専用の作業ツリーを作業ディレクトリにし、閉じて再開しても同じセッションで戻ること、
  // レジストリにワークスペースのルートと各タスクの cwd・isolation が保存されることを検証。
  it('creates, persists, closes, and reopens an exact worktree task', async () => {
    const named = manager();
    const created = await named.create(alice, 'feature', 'worktree');

    expect(created).toMatchObject({
      name: 'feature',
      isolation: 'worktree',
      active: true,
    });
    const worktreeCwd = canonicalizeWorkspacePath(
      `/worktrees/${created.sessionId}`,
    );
    expect(router.getSessionCwd(created.sessionId)).toBe(worktreeCwd);
    await named.close(alice, 'feature');
    await expect(named.use(alice, 'feature')).resolves.toMatchObject({
      sessionId: created.sessionId,
      isolation: 'worktree',
    });
    expect(bridge.loadSession).toHaveBeenCalledWith(
      created.sessionId,
      '/workspace',
      { sourceId: 'channel-a' },
      expect.anything(),
    );

    const persisted = JSON.parse(
      readFileSync(join(dir, 'named-sessions.json'), 'utf8'),
    ) as {
      workspaceCwd: string;
      owners: Array<{ tasks: Array<{ cwd: string; isolation: string }> }>;
    };
    expect(persisted.workspaceCwd).toBe(
      canonicalizeWorkspacePath('/workspace'),
    );
    expect(persisted.owners[0]?.tasks[0]).toMatchObject({
      cwd: worktreeCwd,
      isolation: 'worktree',
    });
  });

  // 【補足】ルーター側の経路ファイル（routes.json）にも、worktree タスクの復元に必要な情報（cwd・isolation・workspaceCwd）が
  // 保存されることを検証。
  it('persists the selected worktree task route with restore metadata', async () => {
    const routesPath = join(dir, 'routes.json');
    router = new SessionRouter(bridge, '/workspace', 'user', routesPath, {
      recoveryMode: 'lazy',
    });
    const named = manager();
    const created = await named.create(alice, 'feature', 'worktree');

    const routes = Object.values(
      JSON.parse(readFileSync(routesPath, 'utf8')),
    ) as Array<{
      sessionId: string;
      cwd: string;
      isolation?: string;
      workspaceCwd?: string;
    }>;
    expect(routes).toHaveLength(1);
    expect(routes[0]).toMatchObject({
      sessionId: created.sessionId,
      cwd: canonicalizeWorkspacePath(`/worktrees/${created.sessionId}`),
      isolation: 'worktree',
      workspaceCwd: '/workspace',
    });
  });

  // 【補足】worktree タスクのリセット（会話をやり直す）は、デーモンの resetWorktreeSession で同じ作業ツリーを新しいセッション
  // （session-2）に引き継ぐ形で行い、経路・逆引き索引・レジストリが新しい ID に切り替わり、作成時刻は維持されることを検証。
  it('resets a worktree task onto a fresh session that keeps the worktree', async () => {
    const named = manager();
    const created = await named.create(alice, 'feature', 'worktree');
    const worktreeCwd = canonicalizeWorkspacePath(
      `/worktrees/${created.sessionId}`,
    );
    const before = JSON.parse(
      readFileSync(join(dir, 'named-sessions.json'), 'utf8'),
    ) as { owners: Array<{ tasks: Array<{ createdAt: number }> }> };
    const createdAt = before.owners[0]?.tasks[0]?.createdAt;
    vi.mocked(bridge.newSession).mockClear();

    const reset = await named.reset(alice);

    expect(reset).toEqual({
      name: 'feature',
      previousSessionId: created.sessionId,
      sessionId: 'session-2',
      worktreeKept: true,
    });
    expect(bridge.resetWorktreeSession).toHaveBeenCalledWith(
      created.sessionId,
      '/workspace',
      { sourceId: 'channel-a' },
      expect.anything(),
    );
    // The reset is an ownership transfer: no fresh conversation session is
    // created and nothing is discarded.
    // リセットは所有権の移譲である: 新しい会話セッションを別途作ることはなく、何も破棄しない。
    expect(bridge.newSession).not.toHaveBeenCalled();
    expect(bridge.discardSession).not.toHaveBeenCalled();
    // The replacement keeps the same worktree checkout and takes over routing.
    // 置き換え後のセッションは同じ worktree のチェックアウトを保ち、ルーティングを引き継ぐ。
    expect(router.getSessionCwd('session-2')).toBe(worktreeCwd);
    expect(router.getSession('channel-a', 'alice', 'group-1')).toBe(
      'session-2',
    );
    expect(named.presentation(created.sessionId)).toBeUndefined();
    expect(named.presentation('session-2')).toEqual(
      expect.objectContaining({ taskName: 'feature', status: 'open' }),
    );
    await expect(named.current(alice)).resolves.toEqual(
      expect.objectContaining({ name: 'feature', sessionId: 'session-2' }),
    );

    // The registry swap preserves the task's identity and creation timestamp.
    // レジストリ上の差し替えでは、タスクの同一性と作成時刻が保たれる。
    const persisted = JSON.parse(
      readFileSync(join(dir, 'named-sessions.json'), 'utf8'),
    ) as {
      owners: Array<{
        tasks: Array<{ sessionId: string; cwd: string; createdAt: number }>;
      }>;
    };
    expect(persisted.owners[0]?.tasks[0]).toMatchObject({
      sessionId: 'session-2',
      cwd: worktreeCwd,
      createdAt,
    });
  });

  // 【補足】実行中のタスクのリセットは、デーモンを一切呼ぶ前にエラーで拒否し、選択も変えないことを検証。
  it('rejects resetting a busy worktree task before any daemon call', async () => {
    const named = manager(vi.fn().mockReturnValue(true));
    const created = await named.create(alice, 'feature', 'worktree');
    vi.mocked(bridge.newSession).mockClear();

    await expect(named.reset(alice)).rejects.toThrow(
      'Task "feature" is busy. Wait for the running prompt to finish (or cancel it), then try again.',
    );

    expect(bridge.resetWorktreeSession).not.toHaveBeenCalled();
    expect(bridge.newSession).not.toHaveBeenCalled();
    await expect(named.current(alice)).resolves.toEqual(
      expect.objectContaining({
        name: 'feature',
        sessionId: created.sessionId,
      }),
    );
  });

  // 【補足】リセットがデーモンに拒否された場合、利用者向けの一般的なメッセージに置き換えつつ、デーモンのエラーコードは
  // readDaemonHttpErrorCode() で読み取れる形で保持し（呼び出し側が原因別の案内を出せる）、1 回しか試さないことを検証。
  it('attempts a worktree reset once and keeps the daemon cause', async () => {
    const named = manager();
    const created = await named.create(alice, 'feature', 'worktree');
    vi.mocked(bridge.resetWorktreeSession).mockRejectedValue(
      daemonError('worktree_reset_invalid_state'),
    );

    const error: unknown = await named
      .reset(alice)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('Could not reset task "feature".');
    expect(readDaemonHttpErrorCode(error)).toBe('worktree_reset_invalid_state');
    // The daemon resumes an interrupted transfer itself, so the manager never
    // retries a rejected reset.
    // 中断された移譲はデーモン自身が再開するので、マネージャーは拒否されたリセットを再試行しない。
    expect(bridge.resetWorktreeSession).toHaveBeenCalledTimes(1);
    await expect(named.current(alice)).resolves.toEqual(
      expect.objectContaining({ sessionId: created.sessionId }),
    );
  });

  // 【補足】セッションが死んだ後の再読み込みがデーモンの型付きエラーで失敗した場合も、エラーコードを保持したまま
  // 「現在のタスクは変更されていない」旨のメッセージを返し、選択を維持することを検証。
  it('keeps the typed daemon code on a load failure for the channel', async () => {
    const named = manager();
    const created = await named.create(alice, 'feature', 'worktree');
    router.handleSessionDied(created.sessionId);
    vi.mocked(bridge.loadSession).mockRejectedValue(
      daemonError('worktree_reset_interrupted'),
    );

    const error: unknown = await named
      .use(alice, 'feature')
      .catch((caught: unknown) => caught);

    expect((error as Error).message).toBe(
      'Could not load task "feature". The current task was not changed.',
    );
    expect(readDaemonHttpErrorCode(error)).toBe('worktree_reset_interrupted');
    await expect(named.current(alice)).resolves.toEqual(
      expect.objectContaining({ sessionId: created.sessionId }),
    );
  });

  // 【補足】worktree リセット後にレジストリの保存が失敗した場合、置き換えセッションを切り離し、経路も外すことを検証。
  it('detaches the replacement when the registry commit fails after a worktree reset', async () => {
    const registryDir = join(dir, 'registry');
    const named = new NamedSessionManager({
      channelName: 'channel-a',
      cwd: '/workspace',
      filePath: join(registryDir, 'named-sessions.json'),
      router,
      isBusy: () => false,
      now: () => 1_000,
    });
    const created = await named.create(alice, 'feature', 'worktree');
    rmSync(registryDir, { recursive: true, force: true });
    writeFileSync(registryDir, 'block');

    await expect(named.reset(alice)).rejects.toThrow('Failed to persist');

    // The freshly created replacement is released again; the registry keeps
    // pointing at the superseded id, which the next load heals via the
    // superseded redirect.
    // 作られたばかりの置き換えセッションは再び解放される。レジストリは置き換えられた（superseded）古い ID を
    // 指したままだが、次回の読み込みで superseded リダイレクトによって修復される。
    expect(bridge.discardSession).toHaveBeenCalledWith('session-2');
    expect(router.getTarget('session-2')).toBeUndefined();
    expect(router.getTarget(created.sessionId)).toBeUndefined();
    expect(router.getSession('channel-a', 'alice', 'group-1')).toBeUndefined();
    await expect(named.current(alice)).resolves.toEqual(
      expect.objectContaining({ sessionId: created.sessionId }),
    );
  });

  // 【補足】再起動後に古いセッション ID を読み込もうとして、デーモンが worktree_session_superseded（置き換え先 session-2）を
  // 返した場合、置き換え先へリダイレクトし、選択・逆引き索引・ルーター・レジストリファイルを新しい ID に修復（heal）することを検証。
  it('heals the registry when the daemon reports the task session superseded', async () => {
    const filePath = join(dir, 'named-sessions.json');
    const firstManager = manager();
    const created = await firstManager.create(alice, 'feature', 'worktree');
    const worktreeCwd = canonicalizeWorkspacePath(
      `/worktrees/${created.sessionId}`,
    );
    const restarted = supersededRestart(filePath, created.sessionId);

    const selected = await restarted.manager.use(alice, 'feature');

    // The selection, the registry, and the router all name the replacement.
    // 選択・レジストリ・ルーターのすべてが置き換え後のセッションを指す。
    expect(selected.sessionId).toBe('session-2');
    await expect(restarted.manager.current(alice)).resolves.toEqual(
      expect.objectContaining({ name: 'feature', sessionId: 'session-2' }),
    );
    expect(restarted.manager.presentation(created.sessionId)).toBeUndefined();
    expect(restarted.manager.presentation('session-2')).toEqual(
      expect.objectContaining({ taskName: 'feature', status: 'open' }),
    );
    expect(restarted.router.getSession('channel-a', 'alice', 'group-1')).toBe(
      'session-2',
    );
    expect(restarted.router.getSessionCwd('session-2')).toBe(worktreeCwd);
    const persisted = JSON.parse(readFileSync(filePath, 'utf8')) as {
      owners: Array<{ tasks: Array<{ sessionId: string }> }>;
    };
    expect(persisted.owners[0]?.tasks[0]?.sessionId).toBe('session-2');
  });

  // 【補足】resolve() の第 2 引数は「セッションを予約し、解放関数を返す」コールバック（実行中扱いにして並行操作を防ぐため）。
  // superseded リダイレクト時は、古い ID の予約を解放して置き換え先を予約し直すことを、記録した配列で検証。
  it('moves the resolve reservation to the replacement session', async () => {
    const filePath = join(dir, 'named-sessions.json');
    const firstManager = manager();
    const created = await firstManager.create(alice, 'feature', 'worktree');
    const restarted = supersededRestart(filePath, created.sessionId);
    const reserved: string[] = [];
    const released: string[] = [];

    const sessionId = await restarted.manager.resolve(alice, (id) => {
      reserved.push(id);
      return () => {
        released.push(id);
      };
    });

    expect(sessionId).toBe('session-2');
    expect(reserved).toEqual([created.sessionId, 'session-2']);
    expect(released).toEqual([created.sessionId]);
  });

  // 【補足】resumeReserved() に古い ID を渡しても、修復の前後どちらでも置き換え先の ID（session-2）を返すことを検証。
  it('reports the healed replacement session from a reserved reload', async () => {
    const filePath = join(dir, 'named-sessions.json');
    const firstManager = manager();
    const created = await firstManager.create(alice, 'feature', 'worktree');
    const restarted = supersededRestart(filePath, created.sessionId);

    // A queued turn is bound to the superseded id; the reload must hand back
    // the id the caller dispatches on, not just a success flag.
    // キューに積まれたターンは置き換えられた ID に紐付いている。再読み込みは成功フラグだけでなく、呼び出し側が
    // 実際に送信先として使う ID を返さなければならない。
    await expect(
      restarted.manager.resumeReserved(alice, created.sessionId),
    ).resolves.toBe('session-2');
    // The heal rewrote the registry, but the *other* queued turns of this chat
    // are still bound to the superseded id. They must follow the task onto the
    // replacement instead of resolving to nothing and being dropped in
    // silence.
    // 修復によってレジストリは書き換わったが、このチャットの「他の」キュー済みターンはまだ古い ID に紐付いている。
    // それらは何にも解決されずに黙って捨てられるのではなく、タスクを追って置き換え先へ向かわなければならない。
    await expect(
      restarted.manager.resumeReserved(alice, created.sessionId),
    ).resolves.toBe('session-2');
    await expect(restarted.manager.current(alice)).resolves.toEqual(
      expect.objectContaining({ name: 'feature', sessionId: 'session-2' }),
    );
  });

  // 【補足】通常メッセージの resolve() 中の修復は「ベストエフォート」: レジストリに書けなくても置き換え先のセッションを
  // 返して使い続け、書けるようになった次回の resolve でレジストリを修復することを検証。
  it('keeps a healed load when the registry cannot persist the heal', async () => {
    const registryDir = join(dir, 'registry');
    const filePath = join(registryDir, 'named-sessions.json');
    const firstManager = new NamedSessionManager({
      channelName: 'channel-a',
      cwd: '/workspace',
      filePath,
      router,
      isBusy: () => false,
      now: () => 1_000,
    });
    const created = await firstManager.create(alice, 'feature', 'worktree');
    const restarted = supersededRestart(filePath, created.sessionId);
    rmSync(registryDir, { recursive: true, force: true });
    writeFileSync(registryDir, 'block');
    const reserved: string[] = [];
    const released: string[] = [];

    // The redirect loaded, validated and routed the replacement, so an
    // unwritable registry must not be reported as a load that created none.
    // リダイレクトは置き換え先を読み込み・検証・ルーティングまで済ませているので、レジストリに書けないことを
    // 「何も作れなかった読み込み」として報告してはならない。
    await expect(
      restarted.manager.resolve(alice, (id) => {
        reserved.push(id);
        return () => {
          released.push(id);
        };
      }),
    ).resolves.toBe('session-2');
    expect(reserved).toEqual([created.sessionId, 'session-2']);
    expect(released).toEqual([created.sessionId]);
    // The replacement keeps its route: detaching it would drop a live session
    // the caller is about to dispatch on.
    // 置き換え先は経路を保持する: 切り離すと、呼び出し側がまさに送信しようとしている live なセッションを捨てることになる。
    expect(restarted.bridge.discardSession).not.toHaveBeenCalledWith(
      'session-2',
    );
    expect(restarted.router.getSession('channel-a', 'alice', 'group-1')).toBe(
      'session-2',
    );

    // The registry still names the superseded id — the state the router
    // tolerates — and the next load heals it once writing succeeds again.
    // レジストリはまだ置き換えられた古い ID を指している — これはルーターが許容する状態であり、書き込みが
    // 再び成功するようになれば次回の読み込みで修復される。
    rmSync(registryDir, { force: true });
    mkdirSync(registryDir, { recursive: true });
    await expect(restarted.manager.resolve(alice)).resolves.toBe('session-2');
    const persisted = JSON.parse(readFileSync(filePath, 'utf8')) as {
      owners: Array<{ tasks: Array<{ sessionId: string }> }>;
    };
    expect(persisted.owners[0]?.tasks[0]?.sessionId).toBe('session-2');
  });

  // 【補足】一方、`/session use` による選択変更中の修復で保存に失敗した場合は、エラーにして置き換え先を切り離し、
  // 選択を元のまま保つことを検証（上のテストとの違いに注意）。
  it('still detaches the replacement when a selection cannot persist a healed load', async () => {
    const registryDir = join(dir, 'registry');
    const filePath = join(registryDir, 'named-sessions.json');
    const firstManager = new NamedSessionManager({
      channelName: 'channel-a',
      cwd: '/workspace',
      filePath,
      router,
      isBusy: () => false,
      now: () => 1_000,
    });
    const created = await firstManager.create(alice, 'feature', 'worktree');
    const restarted = supersededRestart(filePath, created.sessionId);
    rmSync(registryDir, { recursive: true, force: true });
    writeFileSync(registryDir, 'block');

    // A selection change commits itself, so it still fails closed and releases
    // the replacement it loaded; the best-effort heal must not swallow that.
    // 選択の変更は自分自身で保存（コミット）するので、依然として安全側に失敗し、読み込んだ置き換え先を解放する。
    // ベストエフォートの修復が、その失敗を握りつぶしてはならない。
    await expect(restarted.manager.use(alice, 'feature')).rejects.toThrow(
      'Failed to persist',
    );
    expect(restarted.bridge.discardSession).toHaveBeenCalledWith('session-2');
    await expect(restarted.manager.current(alice)).resolves.toEqual(
      expect.objectContaining({ sessionId: created.sessionId }),
    );
  });

  // 【補足】workspaceCwd フィールドを持たない旧形式（shared タスクのみ）の v1 レジストリも読み込め、次の書き込みで
  // 正規化したワークスペースのルートが追記されることを検証（後方互換性）。
  it('loads a legacy shared-only v1 registry and writes its workspace root next', async () => {
    const first = manager();
    await first.create(alice, 'review');
    const filePath = join(dir, 'named-sessions.json');
    const legacy = JSON.parse(readFileSync(filePath, 'utf8')) as Record<
      string,
      unknown
    >;
    delete legacy['workspaceCwd'];
    writeFileSync(filePath, JSON.stringify(legacy));

    const restarted = manager();
    await expect(restarted.current(alice)).resolves.toMatchObject({
      name: 'review',
      isolation: 'shared',
    });
    await restarted.create(alice, 'feature');

    const normalized = JSON.parse(readFileSync(filePath, 'utf8')) as {
      workspaceCwd?: string;
    };
    expect(normalized.workspaceCwd).toBe(
      canonicalizeWorkspacePath('/workspace'),
    );
  });

  // 【補足】クローズ時のセッション切り離しが失敗して巻き戻った場合、逆引き索引の状態も open に戻ることを検証。
  it('restores the open presentation when close detachment rolls back', async () => {
    const named = manager();
    const review = await named.create(alice, 'review');
    vi.mocked(bridge.discardSession).mockRejectedValueOnce(
      new Error('detach failed'),
    );

    await expect(named.close(alice, 'review')).rejects.toThrow(
      'Failed to close',
    );
    expect(named.presentation(review.sessionId)).toEqual(
      expect.objectContaining({ taskName: 'review', status: 'open' }),
    );
  });

  // 【補足】タスクを閉じると、次にアクティブになる代替（fallback）タスクを読み込む。その読み込みで fallback が修復された後に
  // クローズ自体が失敗して巻き戻っても、確定済みの修復（healedId）は残り、閉じようとしたタスクは元の ID・open・アクティブの
  // 状態に戻ることを検証。巻き戻しで修復まで取り消すと、存在しない古い ID を指すレジストリに戻ってしまうため。
  it('keeps a fallback session healed mid-close when detachment rolls back', async () => {
    const filePath = join(dir, 'named-sessions.json');
    const named = manager();
    const fallback = await named.create(alice, 'fallback', 'worktree');
    const closing = await named.create(alice, 'feature', 'worktree');
    const healedId = 'session-1b';
    // The fallback's session was superseded out of band, so loading it during
    // the close heals the registry onto the replacement before the detach of
    // the closing task fails and the snapshot is restored.
    // fallback タスクのセッションは外部で置き換えられていたので、クローズ中にそれを読み込むとレジストリが置き換え先へ
    // 修復される。その後、閉じようとしたタスクの切り離しが失敗し、スナップショットが復元される。
    router.handleSessionDied(fallback.sessionId);
    vi.mocked(bridge.loadSession).mockImplementation(
      async (sessionId: string) => {
        if (sessionId === fallback.sessionId) {
          throw daemonError('worktree_session_superseded', {
            replacementSessionId: healedId,
          });
        }
        return sessionId;
      },
    );
    vi.mocked(bridge.listSessions).mockReturnValue([
      {
        sessionId: healedId,
        workspaceCwd: '/workspace',
        hasActivePrompt: false,
        worktree: {
          slug: 'fallback',
          path: `/worktrees/${fallback.sessionId}`,
          branch: 'fallback',
        },
        worktreeState: 'persisted-v1',
      },
      {
        sessionId: closing.sessionId,
        workspaceCwd: '/workspace',
        hasActivePrompt: false,
        worktree: {
          slug: 'feature',
          path: `/worktrees/${closing.sessionId}`,
          branch: 'feature',
        },
        worktreeState: 'persisted-v1',
      },
    ]);
    vi.mocked(bridge.discardSession).mockRejectedValueOnce(
      new Error('detach failed'),
    );

    await expect(named.close(alice, 'feature')).rejects.toThrow(
      'Failed to close',
    );

    const persisted = JSON.parse(readFileSync(filePath, 'utf8')) as {
      owners: Array<{
        activeTaskName: string | null;
        tasks: Array<{ name: string; sessionId: string; status: string }>;
      }>;
    };
    const tasks = persisted.owners[0]?.tasks ?? [];
    // The committed heal survives the rollback ...
    // 確定済みの修復は巻き戻し後も残り…
    expect(tasks.find((task) => task.name === 'fallback')?.sessionId).toBe(
      healedId,
    );
    // ... and the task that failed closed is restored under its original id.
    // …クローズに失敗したタスクは元の ID のまま復元される。
    expect(tasks.find((task) => task.name === 'feature')).toMatchObject({
      sessionId: closing.sessionId,
      status: 'open',
    });
    expect(persisted.owners[0]?.activeTaskName).toBe('feature');
    expect(named.presentation(closing.sessionId)).toEqual(
      expect.objectContaining({ taskName: 'feature', status: 'open' }),
    );
    expect(named.presentation(healedId)).toEqual(
      expect.objectContaining({ taskName: 'fallback', status: 'open' }),
    );
  });

  // 【補足】shared タスクのリセットでは新しいセッションに置き換わり（worktreeKept: false）、逆引き索引も新しい ID に移ることを検証。
  it('replaces the indexed session ID when resetting a task', async () => {
    const named = manager();
    const review = await named.create(alice, 'review');

    const reset = await named.reset(alice);

    expect(reset?.previousSessionId).toBe(review.sessionId);
    expect(reset?.worktreeKept).toBe(false);
    expect(named.presentation(review.sessionId)).toBeUndefined();
    expect(named.presentation(reset!.sessionId)).toEqual(
      expect.objectContaining({ taskName: 'review', status: 'open' }),
    );
  });

  // 【補足】now が固定（同じ時刻）でタイムスタンプが同点になっても、アクティブなタスクを閉じたときは「直前に選択されていた」
  // タスク（third）が次のアクティブになることを検証（内部で時刻を単調増加させて順序を保つ）。
  it('falls back to the most recently selected task when timestamps would tie', async () => {
    const named = manager();
    await named.create(alice, 'first');
    await named.create(alice, 'second');
    await named.create(alice, 'third');
    await named.use(alice, 'first');
    await named.use(alice, 'third');
    await named.use(alice, 'second');

    await expect(named.close(alice, 'second')).resolves.toEqual({
      closed: expect.objectContaining({ name: 'second' }),
      active: expect.objectContaining({ name: 'third', active: true }),
    });
    await expect(named.current(alice)).resolves.toEqual(
      expect.objectContaining({ name: 'third', active: true }),
    );
  });

  // 【補足】アイドルなタスクを閉じるとき、次にアクティブになる代替タスクが実行中であっても許可されることを検証。
  it('allows a busy task to become the fallback when closing an idle task', async () => {
    const busySessions = new Set<string>();
    const named = manager((sessionId) => busySessions.has(sessionId));
    const fallback = await named.create(alice, 'fallback');
    const selected = await named.create(alice, 'selected');
    busySessions.add(fallback.sessionId);

    await expect(named.close(alice, selected.name)).resolves.toEqual({
      closed: expect.objectContaining({ name: 'selected' }),
      active: expect.objectContaining({ name: 'fallback', active: true }),
    });
    await expect(named.current(alice)).resolves.toEqual(
      expect.objectContaining({
        name: 'fallback',
        sessionId: fallback.sessionId,
      }),
    );
  });

  // 【補足】ただし、実行中（または権限確認待ち）のタスク自体を閉じることは拒否されることを検証。
  it('still rejects closing the busy task itself', async () => {
    const busySessions = new Set<string>();
    const named = manager((sessionId) => busySessions.has(sessionId));
    const task = await named.create(alice, 'review');
    busySessions.add(task.sessionId);

    await expect(named.close(alice, task.name)).rejects.toThrow(
      'still running or waiting for permission',
    );
  });

  // 【補足】レジストリ内のタイムスタンプが Number.MAX_SAFE_INTEGER（JS の数値で正確に表せる最大整数）に達していて
  // これ以上増やせない場合、セッションの作成・読み込みの前にエラーで拒否することを検証
  // （副作用を起こしてから保存で失敗するのを避けるため）。
  it('rejects exhausted timestamps before creating or loading a session', async () => {
    const named = manager();
    await named.create(alice, 'review');
    await named.close(alice, 'review');
    const filePath = join(dir, 'named-sessions.json');
    const registry = JSON.parse(readFileSync(filePath, 'utf8')) as {
      owners: Array<{
        tasks: Array<{
          createdAt: number;
          updatedAt: number;
          lastSelectedAt: number;
        }>;
      }>;
    };
    const task = registry.owners[0]!.tasks[0]!;
    task.createdAt = Number.MAX_SAFE_INTEGER;
    task.updatedAt = Number.MAX_SAFE_INTEGER;
    task.lastSelectedAt = Number.MAX_SAFE_INTEGER;
    writeFileSync(filePath, JSON.stringify(registry));
    vi.mocked(bridge.newSession).mockClear();
    vi.mocked(bridge.loadSession).mockClear();
    const restarted = manager();

    await expect(restarted.create(alice, 'feature')).rejects.toThrow(
      'timestamp limit',
    );
    await expect(restarted.use(alice, 'review')).rejects.toThrow(
      'timestamp limit',
    );
    expect(bridge.newSession).not.toHaveBeenCalled();
    expect(bridge.loadSession).not.toHaveBeenCalled();
  });
});
