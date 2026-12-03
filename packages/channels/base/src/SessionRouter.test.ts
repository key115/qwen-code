// 【補足】このファイルの役割: SessionRouter（チャネルの受信メッセージを、どのエージェントセッションに流すかを決める
// ルーター）の単体テスト。SessionRouter は「ルーティングキー（チャネル名＋送信者/チャット/スレッド等）→ セッション ID」
// の対応表を持ち、必要に応じて ChannelAgentBridge 経由でセッションを新規作成・ロードし、対応表を JSON ファイルへ永続化する。
// 本番では packages/channels/base/src/ChannelBase.ts のコンストラクタ（`new SessionRouter(bridge, config.cwd, config.sessionScope)`）や
// packages/channels/qqbot/src/QQChannel.ts で生成される。主な検証対象:
//   1. スコープ（user / thread / chat_thread / single）ごとのルーティングキーと、メッセージルート（/review 等）の分離
//   2. 同一ルートへの同時要求の重複排除、作成中にセッションが死んだ場合の再試行、無効化（invalidation）による競合対策
//   3. 管理セッション（managed session: 名前付きタスク・git worktree 分離）の作成・ロード・置換・superseded リダイレクト
//   4. 永続化ファイルからの復元（eager / lazy の 2 方式）と、破損・不正エントリへの耐性
//   5. デーモンの HTTP エラー（409）の解析ヘルパーと、ターン数/経過時間によるセッションのローテーション
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  readDaemonHttpErrorCode,
  readSupersededReplacementId,
  SessionRouter,
} from './SessionRouter.js';
import {
  DaemonChannelBridge,
  type DaemonChannelSessionFactoryRequest,
  type DaemonChannelSessionClient,
} from './DaemonChannelBridge.js';
import type {
  ChannelAgentBridge,
  SessionDiedEvent,
} from './ChannelAgentBridge.js';
import { canonicalizeWorkspacePath } from './paths.js';

// 【補足】fs.renameSync の呼び出しを記録するモック。vi.hoisted() で作ることで、ファイル先頭へ巻き上げられる vi.mock の
// ファクトリ内からも参照できる（通常の const は vi.mock より後に初期化されるため参照できない）。
// 永続化が一時ファイル＋rename で行われたかを後続のテストで確認するのに使う。
const mockRenameSync = vi.hoisted(() => vi.fn());

// 【補足】node:fs のうち renameSync だけを「記録してから本物を呼ぶ」ラッパーに差し替える。他の関数は本物のまま。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: (from: string, to: string) => {
      mockRenameSync(from, to);
      return actual.renameSync(from, to);
    },
  };
});

// 【補足】モックブリッジが払い出すセッション ID の連番。beforeEach で 0 に戻し、各テストで session-1, session-2... と予測可能にする。
let sessionCounter = 0;

// 【補足】worktree 分離タスクのパスを正規化したもの。macOS の /tmp → /private/tmp のようなシンボリックリンク差を吸収するため、
// 実装と同じ canonicalizeWorkspacePath（./paths.ts）を通しておく。
const worktreeTaskPath = canonicalizeWorkspacePath('/tmp/worktree-task');

// 【補足】ChannelAgentBridge（チャネルとエージェント実行基盤の橋渡しインターフェース）の最小モック。
// newSession は呼ばれるたびに新しい ID を同期的に返し、loadSession は渡された ID をそのまま返す（ロード成功を模擬）。
function mockBridge(): ChannelAgentBridge {
  return {
    newSession: vi.fn().mockImplementation(() => `session-${++sessionCounter}`),
    loadSession: vi.fn().mockImplementation((id: string) => id),
    on: vi.fn(),
    off: vi.fn(),
    availableCommands: [],
    prompt: vi.fn().mockResolvedValue(''),
    cancelSession: vi.fn().mockResolvedValue(undefined),
  };
}

// 【補足】永続化ファイルに「key → old-session」の 1 エントリを書き込むヘルパー。復元（restoreSessions / restoreRoutes）系のテストの前準備。
function writePersistedSession(persistPath: string, key = 'key1'): void {
  writeFileSync(
    persistPath,
    JSON.stringify({
      [key]: {
        sessionId: 'old-session',
        target: {
          channelName: 'ch',
          senderId: 'alice',
          chatId: 'chat1',
        },
        cwd: '/tmp',
      },
    }),
  );
}

// 【補足】status 409 と body.code を持つ DaemonHttpError 相当のエラーを作る。実装は SDK の型ではなく name/status/body の形で判定する（ダックタイピング）。
/** A `DaemonHttpError` by shape — channels/base keeps no SDK dependency. （形だけを真似た `DaemonHttpError`。channels/base は SDK に依存しないため） */
function daemonHttpError(
  code: string,
  extraBody: Record<string, unknown> = {},
): Error {
  const error = new Error(`daemon rejected with ${code}`);
  error.name = 'DaemonHttpError';
  Object.assign(error, { status: 409, body: { code, ...extraBody } });
  return error;
}

// 【補足】ルーター内部の無効化用メタデータ（routeTokens、旧名 routeGenerations）の件数を private フィールドから覗き見るヘルパー。
// 操作完了後にトークンが解放されずメモリリークしていないかを確認するために使う。`as unknown as {...}` で private を型的に回避している。
function invalidationMetadataSize(router: SessionRouter): number {
  const state = router as unknown as {
    routeGenerations?: Map<string, unknown>;
    routeTokens?: Map<string, unknown>;
  };
  return (state.routeTokens ?? state.routeGenerations)?.size ?? 0;
}

// 【補足】DaemonChannelBridge が使うデーモン側セッションクライアントのモック。events() は中断シグナル（AbortSignal）が
// 発火するまで待ってから何も yield せず終わる非同期ジェネレーター（`async function*`）で、イベントストリームの購読を模擬する。
function daemonSession(
  sessionId: string,
  detach?: () => Promise<void>,
): DaemonChannelSessionClient & { detach?: () => Promise<void> } {
  return {
    sessionId,
    workspaceCwd: '/tmp',
    prompt: vi.fn().mockResolvedValue({}),
    uploadAttachment: vi.fn(),
    removeAttachment: vi.fn().mockResolvedValue(true),
    events: vi.fn(async function* (options?: { signal?: AbortSignal }) {
      await new Promise<void>((resolve) => {
        if (options?.signal?.aborted) {
          resolve();
        } else {
          options?.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        }
      });
      yield* [];
    }),
    cancel: vi.fn().mockResolvedValue(undefined),
    setModel: vi.fn().mockResolvedValue({}),
    respondToPermission: vi.fn().mockResolvedValue(true),
    ...(detach ? { detach } : {}),
  };
}

// 【補足】`await Promise.resolve()` を 20 回繰り返し、待機中のマイクロタスク（Promise の then 連鎖）を消化させるヘルパー。
// タイマーを使わずに非同期処理を「進めるだけ進める」ために使う。
async function drainMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index++) {
    await Promise.resolve();
  }
}

// 【補足】SessionRouter 本体のテスト群。beforeEach でセッション連番・rename モック・ブリッジを初期化し、
// afterEach で各テストが作った一時ディレクトリ（tempDirs）を削除する。
describe('SessionRouter', () => {
  let bridge: ChannelAgentBridge;
  let tempDirs: string[] = [];

  beforeEach(() => {
    sessionCounter = 0;
    mockRenameSync.mockClear();
    bridge = mockBridge();
    tempDirs = [];
  });

  afterEach(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】スコープごとのルーティングキー生成を検証する。実装（SessionRouter.routingKey）のキー形式:
  //   user: `ch:送信者:チャット` / thread: `ch:スレッド（無ければチャット）` / chat_thread: `ch:チャット:スレッド` / single: `ch:__single__`
  // routeKey 指定時は `[基底キー, routeKey]` の JSON 配列で包み、チャット単位のルートと衝突しないようにする。
  describe('routing key scopes', () => {
    // 【補足】どのスコープでも、同じチャット・スレッドでも routeKey（/review と /QA）が違えば別セッションになり、
    // getSession / hasSession / removeSession も routeKey 単位で独立に動くことを検証。it.each は引数ごとに同じテストを繰り返す（%s に値が入る）。
    it.each(['user', 'thread', 'chat_thread', 'single'] as const)(
      'isolates message routes under %s scope',
      async (scope) => {
        const router = new SessionRouter(bridge, '/tmp', scope);
        const review = await router.resolve(
          'ch',
          'alice',
          'chat1',
          'thread1',
          undefined,
          true,
          { routeKey: '/review' },
        );
        const qa = await router.resolve(
          'ch',
          'alice',
          'chat1',
          'thread1',
          undefined,
          true,
          { routeKey: '/QA' },
        );
        expect(review).not.toBe(qa);
        expect(router.getTarget(review)).toMatchObject({
          chatId: 'chat1',
          threadId: 'thread1',
          messageRoute: '/review',
        });
        expect(
          router.getSession('ch', 'alice', 'chat1', 'thread1', '/review'),
        ).toBe(review);
        expect(
          router.hasSession('ch', 'alice', 'chat1', 'thread1', '/QA'),
        ).toBe(true);
        expect(
          router.removeSession('ch', 'alice', 'chat1', 'thread1', '/review'),
        ).toEqual([review]);
        expect(
          router.getSession('ch', 'alice', 'chat1', 'thread1', '/QA'),
        ).toBe(qa);
      },
    );
    // 【補足】user スコープ（既定）では送信者かチャットが違えば別セッションになることを検証。
    it('user scope: routes by channel + sender + chat', async () => {
      const router = new SessionRouter(bridge, '/tmp');
      const s1 = await router.resolve('ch', 'alice', 'chat1');
      const s2 = await router.resolve('ch', 'alice', 'chat2');
      const s3 = await router.resolve('ch', 'bob', 'chat1');
      expect(new Set([s1, s2, s3]).size).toBe(3);
    });

    // 【補足】チャネルごとの承認モード（ツール実行の承認方針。'yolo' は自動承認）が newSession のオプションに渡ることを検証。
    it('passes channel approval mode when creating sessions', async () => {
      const router = new SessionRouter(bridge, '/tmp');
      router.setChannelApprovalMode('ch', 'yolo');

      await router.resolve('ch', 'alice', 'chat1');

      expect(bridge.newSession).toHaveBeenCalledWith(
        '/tmp',
        { approvalMode: 'yolo', sourceId: 'ch' },
        expect.any(Object),
      );
    });

    // 【補足】作成するセッションに、発生元としてチャネル名（sourceId）が必ず付くことを検証。
    it('stamps channel name as sourceId when creating sessions', async () => {
      const router = new SessionRouter(bridge, '/tmp');

      await router.resolve('dingtalk-main', 'alice', 'chat1');

      expect(bridge.newSession).toHaveBeenCalledWith(
        '/tmp',
        { sourceId: 'dingtalk-main' },
        expect.any(Object),
      );
    });

    // 【補足】同じ送信者・同じチャットでは既存セッションを再利用し、newSession が 1 回しか呼ばれないことを検証。
    it('user scope: same sender+chat reuses session', async () => {
      const router = new SessionRouter(bridge, '/tmp');
      const s1 = await router.resolve('ch', 'alice', 'chat1');
      const s2 = await router.resolve('ch', 'alice', 'chat1');
      expect(s1).toBe(s2);
      expect(bridge.newSession).toHaveBeenCalledTimes(1);
    });

    // 【補足】thread スコープでは送信者が違っても同じスレッドなら同じセッションを共有することを検証。
    it('thread scope: routes by channel + threadId', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'thread');
      const s1 = await router.resolve('ch', 'alice', 'chat1', 'thread1');
      const s2 = await router.resolve('ch', 'bob', 'chat1', 'thread1');
      expect(s1).toBe(s2); // same thread = same session （同じスレッドなら同じセッション）
    });

    // 【補足】共有セッションを別の送信者が使っても、ターゲット（返信先情報）の所有者は最初の送信者のまま変わらないことを検証。
    it('thread scope: keeps original target owner when reusing a session', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'thread');
      const sessionId = await router.resolve('ch', 'alice', 'chat1', 'thread1');

      await router.resolve('ch', 'bob', 'chat1', 'thread1');

      expect(router.getTarget(sessionId)).toMatchObject({
        channelName: 'ch',
        senderId: 'alice',
        chatId: 'chat1',
        threadId: 'thread1',
      });
    });

    // 【補足】一度グループ（isGroup: true）として記録したターゲットは、後続の isGroup 未指定の呼び出しで非グループに格下げされないことを検証。
    it('thread scope: never downgrades group target metadata', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'thread');
      const sessionId = await router.resolve(
        'ch',
        'alice',
        'chat1',
        'thread1',
        undefined,
        true,
      );

      await router.resolve('ch', 'bob', 'chat1', 'thread1');

      expect(router.getTarget(sessionId)).toMatchObject({
        senderId: 'alice',
        chatId: 'chat1',
        threadId: 'thread1',
        isGroup: true,
      });
    });

    // 【補足】逆に、非グループで作られたターゲットは後からグループとして使われると isGroup: true に格上げされることを検証（promoteTargetToGroup）。
    it('thread scope: upgrades group target metadata', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'thread');
      const sessionId = await router.resolve('ch', 'alice', 'chat1', 'thread1');

      await router.resolve('ch', 'alice', 'chat1', 'thread1', undefined, true);

      expect(router.getTarget(sessionId)).toMatchObject({
        senderId: 'alice',
        chatId: 'chat1',
        threadId: 'thread1',
        isGroup: true,
      });
    });

    // 【補足】thread スコープでスレッド ID が無い場合はチャット ID をキーに使うことを検証。
    it('thread scope: falls back to chatId when no threadId', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'thread');
      const s1 = await router.resolve('ch', 'alice', 'chat1');
      const s2 = await router.resolve('ch', 'bob', 'chat1');
      expect(s1).toBe(s2);
    });

    // 【補足】single スコープではチャネル内の全メッセージが 1 つのセッションを共有することを検証。
    it('single scope: all messages share one session per channel', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'single');
      const s1 = await router.resolve('ch', 'alice', 'chat1');
      const s2 = await router.resolve('ch', 'bob', 'chat2');
      expect(s1).toBe(s2);
    });

    // 【補足】single スコープでもチャネルが違えば別セッションであることを検証。
    it('single scope: different channels get different sessions', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'single');
      const s1 = await router.resolve('ch1', 'alice', 'chat1');
      const s2 = await router.resolve('ch2', 'alice', 'chat1');
      expect(s1).not.toBe(s2);
    });

    // 【補足】setChannelScope() によるチャネル単位のスコープ指定が、コンストラクタの既定スコープより優先されることを検証。
    it('per-channel scope overrides default scope', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'user');
      router.setChannelScope('telegram', 'single');

      // 'telegram' uses single scope: same session for different users
      // 'telegram' は single スコープ: 別ユーザーでも同じセッション
      const t1 = await router.resolve('telegram', 'alice', 'chat1');
      const t2 = await router.resolve('telegram', 'bob', 'chat2');
      expect(t1).toBe(t2);

      // other channel still uses default 'user' scope
      // 他のチャネルは引き続き既定の 'user' スコープを使う
      const d1 = await router.resolve('dingtalk', 'alice', 'chat1');
      const d2 = await router.resolve('dingtalk', 'bob', 'chat1');
      expect(d1).not.toBe(d2);
    });

    // 【補足】chat_thread スコープではチャット＋スレッドの組でセッションが決まり、チャットが違えば同じスレッド ID でも別セッションになることを検証。
    it('chat_thread scope: routes by channel + chatId + threadId', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'chat_thread');
      const s1 = await router.resolve('ch', 'alice', 'repo-a', 'issue:1');
      const s2 = await router.resolve('ch', 'bob', 'repo-a', 'issue:1');
      expect(s1).toBe(s2); // same chat+thread = same session （同じチャット＋スレッドなら同じセッション）

      const s3 = await router.resolve('ch', 'alice', 'repo-b', 'issue:1');
      expect(s1).not.toBe(s3); // different chatId = different session （チャット ID が違えば別セッション）
    });

    // 【補足】chat_thread スコープでスレッド ID が無ければチャット単位でまとめることを検証。
    it('chat_thread scope: falls back to chatId when no threadId', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'chat_thread');
      const s1 = await router.resolve('ch', 'alice', 'repo-a');
      const s2 = await router.resolve('ch', 'bob', 'repo-a');
      expect(s1).toBe(s2);
    });

    // 【補足】複数チャネルにそれぞれ異なるスコープを設定しても互いに干渉しないことを検証。
    it('mixed per-channel scopes work independently', async () => {
      const router = new SessionRouter(bridge, '/tmp');
      router.setChannelScope('ch-thread', 'thread');
      router.setChannelScope('ch-single', 'single');
      router.setChannelScope('ch-user', 'user');

      // thread scope: same thread = same session
      // thread スコープ: 同じスレッドなら同じセッション
      const t1 = await router.resolve('ch-thread', 'alice', 'c1', 'thread1');
      const t2 = await router.resolve('ch-thread', 'bob', 'c1', 'thread1');
      expect(t1).toBe(t2);

      // single scope: one session for all
      // single スコープ: 全員で 1 つのセッション
      const s1 = await router.resolve('ch-single', 'alice', 'c1');
      const s2 = await router.resolve('ch-single', 'bob', 'c2');
      expect(s1).toBe(s2);

      // user scope: per-sender-per-chat
      // user スコープ: 送信者×チャットごと
      const u1 = await router.resolve('ch-user', 'alice', 'c1');
      const u2 = await router.resolve('ch-user', 'alice', 'c2');
      expect(u1).not.toBe(u2);
    });
  });

  // 【補足】resolve()（ルーティングキーからセッション ID を得る。無ければ作成する中核メソッド）の検証。
  // cwd の決定、同時呼び出しの重複排除、作成直後にセッションが死んだ場合の再試行、不正な ID の拒否を扱う。
  describe('resolve', () => {
    // 【補足】resolve に渡した cwd（作業ディレクトリ）がセッション作成に使われることを検証。
    it('passes cwd to bridge.newSession', async () => {
      const router = new SessionRouter(bridge, '/default');
      await router.resolve('ch', 'alice', 'chat1', undefined, '/custom');
      expect(bridge.newSession).toHaveBeenCalledWith(
        '/custom',
        { sourceId: 'ch' },
        expect.any(Object),
      );
    });

    // 【補足】cwd 省略時はコンストラクタの defaultCwd を使うことを検証。
    it('uses defaultCwd when no cwd provided', async () => {
      const router = new SessionRouter(bridge, '/default');
      await router.resolve('ch', 'alice', 'chat1');
      expect(bridge.newSession).toHaveBeenCalledWith(
        '/default',
        { sourceId: 'ch' },
        expect.any(Object),
      );
    });

    // 【補足】空文字の cwd も未指定と同じく defaultCwd にフォールバックすることを検証（実装は `cwd || this.defaultCwd`）。
    it('uses defaultCwd when cwd is empty', async () => {
      const router = new SessionRouter(bridge, '/default');
      await router.resolve('ch', 'alice', 'chat1', undefined, '');
      expect(bridge.newSession).toHaveBeenCalledWith(
        '/default',
        { sourceId: 'ch' },
        expect.any(Object),
      );
    });

    // 【補足】同じルートへの resolve が同時に 2 回来ても、作成中の操作（creatingSessions）を共有して newSession は 1 回だけ、
    // 両方に同じ ID が返ることを検証。newSession の Promise を外から解決できるようにして「作成中」状態を作っている。
    it('deduplicates concurrent session creation for the same route', async () => {
      let resolveNewSession!: (sessionId: string) => void;
      const newSession = vi.fn(
        () =>
          new Promise<string>((resolve) => {
            resolveNewSession = resolve;
          }),
      );
      bridge = {
        ...mockBridge(),
        newSession,
      };
      const router = new SessionRouter(bridge, '/default');

      const first = router.resolve('ch', 'alice', 'chat1');
      const second = router.resolve('ch', 'alice', 'chat1');
      await Promise.resolve();
      resolveNewSession('session-1');

      await expect(Promise.all([first, second])).resolves.toEqual([
        'session-1',
        'session-1',
      ]);
      expect(newSession).toHaveBeenCalledTimes(1);
    });

    // 【補足】newSession の中から同期的に同じルートの resolve が再入しても、ルートは先に予約済みなので二重作成されないことを検証。
    it('reserves a route before synchronously entering the bridge', async () => {
      let calls = 0;
      let reentered = false;
      let nested!: Promise<string>;
      const router = new SessionRouter(mockBridge(), '/default');
      const newSession = vi.fn(() => {
        const sessionId = `session-${++calls}`;
        if (!reentered) {
          reentered = true;
          nested = router.resolve('ch', 'alice', 'chat1');
        }
        return sessionId;
      });
      router.setBridge({ ...mockBridge(), newSession });

      const first = router.resolve('ch', 'alice', 'chat1');
      await Promise.resolve();

      await expect(Promise.all([first, nested])).resolves.toEqual([
        'session-1',
        'session-1',
      ]);
      expect(newSession).toHaveBeenCalledTimes(1);
    });

    // 【補足】作成直後・ルート登録前にセッションが死んだ（removeSessionId で死亡通知）場合、ロードウィンドウで検知して
    // もう一度作成し、生きているセッションだけが登録されることを検証。
    it('retries if a new session dies before the route is stored', async () => {
      let calls = 0;
      const router = new SessionRouter(mockBridge(), '/default');
      const newSession = vi.fn(async () => {
        calls++;
        const sessionId = calls === 1 ? 'dead-session' : 'live-session';
        if (sessionId === 'dead-session') {
          router.removeSessionId(sessionId);
        }
        return sessionId;
      });
      router.setBridge({
        ...mockBridge(),
        newSession,
      });

      await expect(router.resolve('ch', 'alice', 'chat1')).resolves.toBe(
        'live-session',
      );

      expect(newSession).toHaveBeenCalledTimes(2);
      expect(router.getSession('ch', 'alice', 'chat1')).toBe('live-session');
      expect(router.getTarget('dead-session')).toBeUndefined();
      expect(router.getTarget('live-session')).toEqual({
        channelName: 'ch',
        senderId: 'alice',
        chatId: 'chat1',
        threadId: undefined,
      });
    });

    // 【補足】最大 2 回試しても毎回死ぬ場合は、エラーで失敗し、ルートを一切登録しないことを検証。
    it('does not store a route if session creation keeps dying', async () => {
      const router = new SessionRouter(mockBridge(), '/default');
      const newSession = vi.fn(async () => {
        router.removeSessionId('dead-session');
        return 'dead-session';
      });
      router.setBridge({
        ...mockBridge(),
        newSession,
      });

      await expect(router.resolve('ch', 'alice', 'chat1')).rejects.toThrow(
        'Session dead-session died before routing completed (2/2 attempts, key ch:alice:chat1)',
      );

      expect(newSession).toHaveBeenCalledTimes(2);
      expect(router.getSession('ch', 'alice', 'chat1')).toBeUndefined();
      expect(router.getTarget('dead-session')).toBeUndefined();
      expect(router.getAll()).toEqual([]);
    });

    // 【補足】newSession が空文字や文字列以外を返した場合は「Invalid session ID from bridge」で拒否し、ルートを登録しないことを検証。
    it.each([
      ['empty string', ''],
      ['non-string value', 42],
    ])('rejects a %s returned by newSession', async (_label, sessionId) => {
      const router = new SessionRouter(mockBridge(), '/default');
      const newSession = vi.fn(
        async (): Promise<string> => sessionId as string,
      );
      router.setBridge({
        ...mockBridge(),
        newSession,
      });

      await expect(router.resolve('ch', 'alice', 'chat1')).rejects.toThrow(
        'Invalid session ID from bridge',
      );

      expect(router.getSession('ch', 'alice', 'chat1')).toBeUndefined();
      expect(router.getAll()).toEqual([]);
    });
  });

  // 【補足】getTarget()（セッション ID → 返信先情報）の検証。
  describe('getTarget', () => {
    it('returns target for existing session', async () => {
      const router = new SessionRouter(bridge, '/tmp');
      const sid = await router.resolve('ch', 'alice', 'chat1', 'thread1');
      const target = router.getTarget(sid);
      expect(target).toEqual({
        channelName: 'ch',
        senderId: 'alice',
        chatId: 'chat1',
        threadId: 'thread1',
      });
    });

    // 【補足】未知のセッション ID には undefined を返すことを検証。
    it('returns undefined for unknown session', () => {
      const router = new SessionRouter(bridge, '/tmp');
      expect(router.getTarget('nonexistent')).toBeUndefined();
    });
  });

  // 【補足】getSession() は作成せずに現在のスコープで対応するセッションを探すだけであることを検証。
  describe('getSession', () => {
    it('returns the session for the configured scope without creating one', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'thread');
      const sid = await router.resolve('ch', 'alice', 'chat1', 'thread1');

      expect(router.getSession('ch', 'bob', 'chat1', 'thread1')).toBe(sid);
      expect(
        router.getSession('ch', 'bob', 'chat1', 'thread2'),
      ).toBeUndefined();
      expect(bridge.newSession).toHaveBeenCalledTimes(1);
    });

    // 【補足】チャネル単位の single スコープ指定が getSession にも反映されることを検証。
    it('respects per-channel single scope overrides', async () => {
      const router = new SessionRouter(bridge, '/tmp');
      router.setChannelScope('telegram', 'single');
      const sid = await router.resolve('telegram', 'alice', 'chat1');

      expect(router.getSession('telegram', 'bob', 'chat2')).toBe(sid);
      expect(router.getSession('other', 'bob', 'chat2')).toBeUndefined();
    });
  });

  // 【補足】hasSession() の検証。chatId を渡すとスコープに沿った完全一致検索、省略すると「その送信者のセッションが
  // このチャネルに 1 つでもあるか」の走査になる。single スコープの共有セッションは特定送信者の所有とは見なさない。
  describe('hasSession', () => {
    it('returns true for existing session with chatId', async () => {
      const router = new SessionRouter(bridge, '/tmp');
      await router.resolve('ch', 'alice', 'chat1');
      expect(router.hasSession('ch', 'alice', 'chat1')).toBe(true);
    });

    // 【補足】thread スコープではスレッド ID まで指定しないと完全一致しないことを検証。
    it('uses threadId for exact lookups in thread scope', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'thread');
      await router.resolve('ch', 'alice', 'chat1', 'thread1');
      expect(router.hasSession('ch', 'alice', 'chat1')).toBe(false);
      expect(router.hasSession('ch', 'alice', 'chat1', 'thread1')).toBe(true);
    });

    // 【補足】セッションが無ければ false を返すことを検証。
    it('returns false for non-existing session', () => {
      const router = new SessionRouter(bridge, '/tmp');
      expect(router.hasSession('ch', 'alice', 'chat1')).toBe(false);
    });

    // 【補足】single スコープでは chatId 付きの問い合わせなら、どの送信者・チャットからでも共有セッションが見えることを検証。
    it('single scope: any sender/chat sees the one shared session', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'single');
      await router.resolve('ch', 'alice', 'chat1');
      // Different sender and chat still resolve to the same single session.
      // 送信者もチャットも違っても、同じ single セッションに解決される。
      expect(router.hasSession('ch', 'bob', 'other-chat')).toBe(true);
    });

    // 【補足】single スコープで chatId を省略した問い合わせは false を返し、共有セッションを特定の送信者のものとして扱わないことを検証。
    it('single scope: no-chat lookup does not assign the shared session to one sender', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'single');
      await router.resolve('ch', 'alice', 'chat1');

      expect(router.hasSession('ch', 'alice')).toBe(false);
    });

    // 【補足】chatId 省略時は送信者単位の走査になることを検証。
    it('prefix-scans when chatId omitted', async () => {
      const router = new SessionRouter(bridge, '/tmp');
      await router.resolve('ch', 'alice', 'chat1');
      expect(router.hasSession('ch', 'alice')).toBe(true);
      expect(router.hasSession('ch', 'bob')).toBe(false);
    });

    // 【補足】走査はキー文字列の前方一致ではなくターゲットの senderId の完全一致で行うため、ID の接頭辞が同じ別人に誤マッチしないことを検証。
    it('does not match a different sender that shares an id prefix', async () => {
      const router = new SessionRouter(bridge, '/tmp');
      await router.resolve('ch', 'bobby', 'chat1');
      // 'bob' is a prefix of 'bobby' but is a distinct sender with no session.
      // 'bob' は 'bobby' の接頭辞だが、セッションを持たない別の送信者である。
      expect(router.hasSession('ch', 'bob')).toBe(false);
      expect(router.hasSession('ch', 'bobby')).toBe(true);
    });

    // 【補足】キーに送信者を含まない thread スコープでも、ターゲット情報から送信者のセッションを見つけられることを検証。
    it('finds sender sessions outside user-scope routing keys', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'thread');
      await router.resolve('ch', 'alice', 'chat1', 'thread1');

      expect(router.hasSession('ch', 'alice')).toBe(true);
      expect(router.hasSession('ch', 'bob')).toBe(false);
    });
  });

  // 【補足】管理セッション（managed session）の検証。名前付きタスク（packages/channels/base/src/named-session-manager.ts が管理）用に
  // ルーター外部から明示的に作成・ロード・切り替え（activate）・切り離し（detach）するセッションで、isolation が 'worktree' の場合は
  // デーモンが git worktree（作業ツリーの複製）を作り、listSessions() の情報で「期待どおりの worktree か」を検証（attestation＝証明）する。
  // 多くのテストは recoveryMode: 'lazy'（必要になった時点でロードする方式）でルーターを作る。
  describe('managed sessions', () => {
    // 【補足】worktree タスク作成時、デーモンが証明した worktree パス（末尾区切りの有無に関わらず正規化済み）がセッションの cwd として記録されることを検証。
    // newSession に worktree: {} オプションが渡ることも確認する。`satisfies ChannelAgentBridge` は型を広げずに型適合だけを検査する構文。
    it.each([
      ['canonical', worktreeTaskPath],
      ['trailing separator', '/tmp/worktree-task/'],
    ] as const)(
      'records the daemon-attested cwd for a worktree task (%s)',
      async (_label, attestedPath) => {
        const managedBridge = {
          ...mockBridge(),
          listSessions: vi.fn().mockReturnValue([
            {
              sessionId: 'worktree-session',
              workspaceCwd: '/tmp',
              hasActivePrompt: false,
              worktree: {
                slug: 'task',
                path: attestedPath,
                branch: 'task',
              },
              worktreeState: 'persisted-v1' as const,
            },
          ]),
          newSession: vi.fn().mockResolvedValue('worktree-session'),
        } satisfies ChannelAgentBridge;
        const router = new SessionRouter(
          managedBridge,
          '/tmp',
          'user',
          undefined,
          {
            recoveryMode: 'lazy',
          },
        );
        const target = {
          channelName: 'ch',
          senderId: 'alice',
          chatId: 'chat1',
        };

        await expect(
          router.createManagedSession(target, '/tmp', 'worktree'),
        ).resolves.toBe('worktree-session');

        expect(managedBridge.newSession).toHaveBeenCalledWith(
          '/tmp',
          { sourceId: 'ch', worktree: {} },
          expect.anything(),
        );
        expect(router.getSessionCwd('worktree-session')).toBe(worktreeTaskPath);
      },
    );

    // 【補足】worktreeState: 'persisted-v1' を欠く不正な証明の場合、ルートを公開する前にセッションを破棄（discardSession）し、
    // ターゲットや cwd を一切記録しないことを検証。
    it('detaches a worktree task before publishing an invalid attestation', async () => {
      const discardSession = vi.fn().mockResolvedValue(undefined);
      const managedBridge = {
        ...mockBridge(),
        listSessions: vi.fn().mockReturnValue([
          {
            sessionId: 'worktree-session',
            workspaceCwd: '/tmp',
            hasActivePrompt: false,
            worktree: {
              slug: 'task',
              path: worktreeTaskPath,
              branch: 'task',
            },
          },
        ]),
        newSession: vi.fn().mockResolvedValue('worktree-session'),
        discardSession,
      } satisfies ChannelAgentBridge;
      const router = new SessionRouter(
        managedBridge,
        '/tmp',
        'user',
        undefined,
        {
          recoveryMode: 'lazy',
        },
      );

      await expect(
        router.createManagedSession(
          { channelName: 'ch', senderId: 'alice', chatId: 'chat1' },
          '/tmp',
          'worktree',
        ),
      ).rejects.toThrow('did not attest');

      expect(discardSession).toHaveBeenCalledWith(
        'worktree-session',
        expect.anything(),
      );
      expect(router.getTarget('worktree-session')).toBeUndefined();
      expect(router.getSessionCwd('worktree-session')).toBeUndefined();
    });

    // 【補足】証明が不正となる各パターン（情報なし・別ワークスペース・worktree 情報なし・ワークスペースのルート自体・末尾区切り付きのルート・相対パス）で
    // 作成が 'did not attest' で拒否され、作ったセッションが破棄されることを検証（validateManagedSessionIdentity の条件網羅）。
    it.each([
      ['missing session info', undefined],
      [
        'foreign workspace',
        {
          sessionId: 'worktree-session',
          workspaceCwd: '/other',
          hasActivePrompt: false,
          worktree: { slug: 'task', path: '/tmp/task', branch: 'task' },
          worktreeState: 'persisted-v1' as const,
        },
      ],
      [
        'persisted without worktree metadata',
        {
          sessionId: 'worktree-session',
          workspaceCwd: '/tmp',
          hasActivePrompt: false,
          worktreeState: 'persisted-v1' as const,
        },
      ],
      [
        'workspace root as worktree',
        {
          sessionId: 'worktree-session',
          workspaceCwd: '/tmp',
          hasActivePrompt: false,
          worktree: { slug: 'task', path: '/tmp', branch: 'task' },
          worktreeState: 'persisted-v1' as const,
        },
      ],
      [
        'workspace root spelled with a trailing separator',
        {
          sessionId: 'worktree-session',
          workspaceCwd: '/tmp',
          hasActivePrompt: false,
          worktree: { slug: 'task', path: '/tmp/', branch: 'task' },
          worktreeState: 'persisted-v1' as const,
        },
      ],
      [
        'relative worktree path',
        {
          sessionId: 'worktree-session',
          workspaceCwd: '/tmp',
          hasActivePrompt: false,
          worktree: { slug: 'task', path: 'task', branch: 'task' },
          worktreeState: 'persisted-v1' as const,
        },
      ],
    ] as const)(
      'rejects worktree creation with %s attestation',
      async (_label, sessionInfo) => {
        const discardSession = vi.fn().mockResolvedValue(undefined);
        const managedBridge = {
          ...mockBridge(),
          listSessions: vi
            .fn()
            .mockReturnValue(sessionInfo ? [sessionInfo] : []),
          newSession: vi.fn().mockResolvedValue('worktree-session'),
          discardSession,
        } satisfies ChannelAgentBridge;
        const router = new SessionRouter(
          managedBridge,
          '/tmp',
          'user',
          undefined,
          { recoveryMode: 'lazy' },
        );

        await expect(
          router.createManagedSession(
            { channelName: 'ch', senderId: 'alice', chatId: 'chat1' },
            '/tmp',
            'worktree',
          ),
        ).rejects.toThrow('did not attest');
        expect(discardSession).toHaveBeenCalledWith(
          'worktree-session',
          expect.anything(),
        );
      },
    );

    // 【補足】worktree タスクのロードはワークスペースのルート（/tmp）経由で行い、デーモンが返す worktree パスが保存済みの期待パスと
    // 完全一致しなければ拒否・破棄することを検証。
    it('loads a worktree through its root and requires the exact stored path', async () => {
      const discardSession = vi.fn().mockResolvedValue(undefined);
      const managedBridge = {
        ...mockBridge(),
        listSessions: vi.fn().mockReturnValue([
          {
            sessionId: 'worktree-session',
            workspaceCwd: '/tmp',
            hasActivePrompt: false,
            worktree: {
              slug: 'task',
              path: '/tmp/other-worktree',
              branch: 'task',
            },
            worktreeState: 'persisted-v1' as const,
          },
        ]),
        loadSession: vi.fn().mockResolvedValue('worktree-session'),
        discardSession,
      } satisfies ChannelAgentBridge;
      const router = new SessionRouter(
        managedBridge,
        '/tmp',
        'user',
        undefined,
        {
          recoveryMode: 'lazy',
        },
      );

      await expect(
        router.loadManagedSession(
          'worktree-session',
          { channelName: 'ch', senderId: 'alice', chatId: 'chat1' },
          '/tmp',
          '/tmp/expected-worktree',
          'worktree',
        ),
      ).rejects.toThrow('did not attest');

      expect(managedBridge.loadSession).toHaveBeenCalledWith(
        'worktree-session',
        '/tmp',
        { sourceId: 'ch' },
        expect.anything(),
      );
      expect(discardSession).toHaveBeenCalledWith(
        'worktree-session',
        expect.anything(),
      );
    });

    // 【補足】管理セッションの作成/ロード中にブリッジが差し替えられた（setBridge＝クラッシュ復旧など）場合、完了した結果は無効として拒否し、
    // 古いブリッジ側でセッションを破棄し、新しいブリッジには触れず、ルートも登録しないことを検証。
    it.each(['create', 'load'] as const)(
      'rejects a managed %s that completes on a replaced bridge',
      async (operation) => {
        let finish!: (sessionId: string) => void;
        const oldDiscardSession = vi.fn(
          () => new Promise<void>(() => undefined),
        );
        const oldBridge = {
          ...mockBridge(),
          discardSession: oldDiscardSession,
          newSession: vi.fn(
            () =>
              new Promise<string>((resolve) => {
                finish = resolve;
              }),
          ),
          loadSession: vi.fn(
            () =>
              new Promise<string>((resolve) => {
                finish = resolve;
              }),
          ),
        } satisfies ChannelAgentBridge;
        const router = new SessionRouter(oldBridge, '/tmp', 'user', undefined, {
          recoveryMode: 'lazy',
        });
        const target = {
          channelName: 'ch',
          senderId: 'alice',
          chatId: 'chat1',
        };
        const pending =
          operation === 'create'
            ? router.createManagedSession(target, '/tmp')
            : router.loadManagedSession('old-session', target, '/tmp');
        await Promise.resolve();
        const replacementDiscardSession = vi.fn().mockResolvedValue(undefined);
        const replacementBridge = {
          ...mockBridge(),
          discardSession: replacementDiscardSession,
        } satisfies ChannelAgentBridge;

        router.setBridge(replacementBridge);
        finish(operation === 'create' ? 'new-session' : 'old-session');

        await expect(pending).rejects.toThrow('invalidated');
        expect(oldDiscardSession).toHaveBeenCalledWith(
          operation === 'create' ? 'new-session' : 'old-session',
          expect.anything(),
        );
        expect(replacementDiscardSession).not.toHaveBeenCalled();
        expect(router.getAll()).toEqual([]);
      },
    );

    // 【補足】setChannelLoopsEnabled(false) の設定が管理セッションの作成・ロード時にも enableChannelLoops: false として渡ることを検証。
    it('disables loop tools for managed sessions when configured', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'user', undefined, {
        recoveryMode: 'lazy',
      });
      const target = {
        channelName: 'ch',
        senderId: 'alice',
        chatId: 'chat1',
      };
      router.setChannelLoopsEnabled('ch', false);

      await router.createManagedSession(target, '/tmp');
      await router.loadManagedSession('dormant-session', target, '/tmp');

      expect(bridge.newSession).toHaveBeenCalledWith(
        '/tmp',
        { enableChannelLoops: false, sourceId: 'ch' },
        expect.anything(),
      );
      expect(bridge.loadSession).toHaveBeenCalledWith(
        'dormant-session',
        '/tmp',
        { enableChannelLoops: false, sourceId: 'ch' },
        expect.anything(),
      );
    });

    // 【補足】休止中タスクのロードに失敗しても、通常ルートのような「代替セッションの新規作成」はせずエラーを返し、
    // 現在アクティブなルートも変えないことを検証（タスクは ID 指定なので別セッションで置き換えてはいけない）。
    it('loads an exact dormant task without creating a replacement on failure', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'user', undefined, {
        recoveryMode: 'lazy',
      });
      const activeId = await router.createManagedSession(
        { channelName: 'ch', senderId: 'alice', chatId: 'chat1' },
        '/tmp',
      );
      router.activateManagedSession(
        activeId,
        { channelName: 'ch', senderId: 'alice', chatId: 'chat1' },
        '/tmp',
      );
      vi.mocked(bridge.loadSession).mockRejectedValueOnce(new Error('gone'));

      await expect(
        router.loadManagedSession(
          'dormant-session',
          { channelName: 'ch', senderId: 'alice', chatId: 'chat1' },
          '/tmp',
        ),
      ).rejects.toThrow('gone');
      expect(router.getSession('ch', 'alice', 'chat1')).toBe(activeId);
      expect(bridge.newSession).toHaveBeenCalledTimes(1);
    });

    // 【補足】既に生きているタスク間の切り替えは loadSession を呼ばずに済み（loaded: false）、非アクティブなタスクのターゲット情報も保持されることを検証。
    it('rebinds live tasks without loading or dropping inactive delivery metadata', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'user', undefined, {
        recoveryMode: 'lazy',
      });
      const firstTarget = {
        channelName: 'ch',
        senderId: 'alice',
        chatId: 'chat1',
      };
      const secondTarget = { ...firstTarget, threadId: 'feature' };
      const first = await router.createManagedSession(firstTarget, '/tmp');
      const second = await router.createManagedSession(secondTarget, '/tmp');

      router.activateManagedSession(first, firstTarget, '/tmp');
      await expect(
        router.loadManagedSession(second, secondTarget, '/tmp'),
      ).resolves.toEqual({ loaded: false, sessionId: second });
      router.activateManagedSession(second, secondTarget, '/tmp');
      await expect(
        router.loadManagedSession(first, firstTarget, '/tmp'),
      ).resolves.toEqual({ loaded: false, sessionId: first });
      router.activateManagedSession(first, firstTarget, '/tmp');

      expect(bridge.loadSession).not.toHaveBeenCalled();
      expect(router.getTarget(second)).toEqual(secondTarget);
      expect(router.getSession('ch', 'alice', 'chat1')).toBe(first);
    });

    // 【補足】生きている worktree タスクへの再バインドでも証明を再検証し、期待パスの末尾区切りの違いは正規化で吸収されることを検証。
    it.each([
      ['canonical', worktreeTaskPath],
      ['trailing separator', worktreeTaskPath + '/'],
    ] as const)(
      'revalidates worktree attestation when rebinding a live task (%s)',
      async (_label, expectedCwd) => {
        const managedBridge = {
          ...mockBridge(),
          listSessions: vi.fn().mockReturnValue([
            {
              sessionId: 'worktree-session',
              workspaceCwd: '/tmp',
              hasActivePrompt: false,
              worktree: {
                slug: 'task',
                path: worktreeTaskPath,
                branch: 'task',
              },
              worktreeState: 'persisted-v1' as const,
            },
          ]),
          newSession: vi.fn().mockResolvedValue('worktree-session'),
        } satisfies ChannelAgentBridge;
        const router = new SessionRouter(
          managedBridge,
          '/tmp',
          'user',
          undefined,
          { recoveryMode: 'lazy' },
        );
        const target = {
          channelName: 'ch',
          senderId: 'alice',
          chatId: 'chat1',
        };

        await router.createManagedSession(target, '/tmp', 'worktree');
        await expect(
          router.loadManagedSession(
            'worktree-session',
            target,
            '/tmp',
            expectedCwd,
            'worktree',
          ),
        ).resolves.toEqual({ loaded: false, sessionId: 'worktree-session' });

        expect(managedBridge.loadSession).not.toHaveBeenCalled();
        expect(router.getSessionCwd('worktree-session')).toBe(worktreeTaskPath);
      },
    );

    // 【補足】再バインド時にデーモンの証明する worktree パスが変わっていたら拒否することを検証。生きているセッションなので破棄はせず、記録済み cwd も変えない。
    it('rejects divergent worktree attestation when rebinding a live task', async () => {
      const discardSession = vi.fn().mockResolvedValue(undefined);
      const listSessions = vi.fn().mockReturnValue([
        {
          sessionId: 'worktree-session',
          workspaceCwd: '/tmp',
          hasActivePrompt: false,
          worktree: {
            slug: 'task',
            path: worktreeTaskPath,
            branch: 'task',
          },
          worktreeState: 'persisted-v1' as const,
        },
      ]);
      const managedBridge = {
        ...mockBridge(),
        discardSession,
        listSessions,
        newSession: vi.fn().mockResolvedValue('worktree-session'),
      } satisfies ChannelAgentBridge;
      const router = new SessionRouter(
        managedBridge,
        '/tmp',
        'user',
        undefined,
        { recoveryMode: 'lazy' },
      );
      const target = {
        channelName: 'ch',
        senderId: 'alice',
        chatId: 'chat1',
      };

      await router.createManagedSession(target, '/tmp', 'worktree');
      listSessions.mockReturnValue([
        {
          sessionId: 'worktree-session',
          workspaceCwd: '/tmp',
          hasActivePrompt: false,
          worktree: {
            slug: 'task',
            path: '/tmp/elsewhere',
            branch: 'task',
          },
          worktreeState: 'persisted-v1' as const,
        },
      ]);

      await expect(
        router.loadManagedSession(
          'worktree-session',
          target,
          '/tmp',
          worktreeTaskPath,
          'worktree',
        ),
      ).rejects.toThrow('did not attest');
      expect(managedBridge.loadSession).not.toHaveBeenCalled();
      expect(discardSession).not.toHaveBeenCalled();
      expect(router.getSessionCwd('worktree-session')).toBe(worktreeTaskPath);
    });

    // 【補足】ブリッジ差し替え後は生存フラグがリセットされるため、非アクティブなタスクは新しいブリッジで loadSession し直す（loaded: true）ことを検証。
    it('reloads inactive managed tasks after the bridge is replaced', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'user', undefined, {
        recoveryMode: 'lazy',
      });
      const target = {
        channelName: 'ch',
        senderId: 'alice',
        chatId: 'chat1',
      };
      const first = await router.createManagedSession(target, '/tmp');
      const second = await router.createManagedSession(target, '/tmp');
      router.activateManagedSession(first, target, '/tmp');
      const replacementBridge = mockBridge();

      router.setBridge(replacementBridge);
      await expect(
        router.loadManagedSession(second, target, '/tmp'),
      ).resolves.toEqual({ loaded: true, sessionId: second });

      expect(replacementBridge.loadSession).toHaveBeenCalledWith(
        second,
        '/tmp',
        { sourceId: 'ch' },
        expect.anything(),
      );
    });

    // 【補足】ブリッジ復旧後に restoreSessions() で選択中タスクを復元すると生存扱いになり、その後の loadManagedSession は再ロードしない（loaded: false）ことを検証。
    it('keeps a restored selected task live after bridge recovery', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath, {
        recoveryMode: 'lazy',
      });
      const target = {
        channelName: 'ch',
        senderId: 'alice',
        chatId: 'chat1',
      };
      const sessionId = await router.createManagedSession(target, '/tmp');
      router.activateManagedSession(sessionId, target, '/tmp');
      const replacementBridge = mockBridge();

      router.setBridge(replacementBridge);
      await expect(router.restoreSessions()).resolves.toEqual({
        restored: 1,
        failed: 0,
      });
      await expect(
        router.loadManagedSession(sessionId, target, '/tmp'),
      ).resolves.toEqual({ loaded: false, sessionId });

      expect(replacementBridge.loadSession).toHaveBeenCalledTimes(1);
    });

    // 【補足】タスクを閉じる（detach）ときはランタイム上のバインドだけを解放し、デーモン側のセッションデータ（履歴）は削除しないことを検証。
    it('detaches closed tasks without deleting daemon session data', async () => {
      const discardSession = vi.fn().mockResolvedValue(undefined);
      const deleteSessionData = vi.fn().mockResolvedValue(undefined);
      const managedBridge = {
        ...mockBridge(),
        discardSession,
        deleteSessionData,
      } satisfies ChannelAgentBridge;
      const router = new SessionRouter(
        managedBridge,
        '/tmp',
        'user',
        undefined,
        { recoveryMode: 'lazy' },
      );
      const sessionId = await router.createManagedSession(
        { channelName: 'ch', senderId: 'alice', chatId: 'chat1' },
        '/tmp',
      );

      await router.detachManagedSession(sessionId);

      expect(discardSession).toHaveBeenCalledWith(sessionId);
      expect(deleteSessionData).not.toHaveBeenCalled();
      expect(router.getTarget(sessionId)).toBeUndefined();
    });

    // 【補足】discardSession が失敗しても finally でルーティング情報は必ず忘れ、エラーは呼び出し元へ伝えることを検証。
    it('forgets managed routing even when runtime detachment fails', async () => {
      const managedBridge = {
        ...mockBridge(),
        discardSession: vi.fn().mockRejectedValue(new Error('detach failed')),
      } satisfies ChannelAgentBridge;
      const router = new SessionRouter(
        managedBridge,
        '/tmp',
        'user',
        undefined,
        { recoveryMode: 'lazy' },
      );
      const target = {
        channelName: 'ch',
        senderId: 'alice',
        chatId: 'chat1',
      };
      const sessionId = await router.createManagedSession(target, '/tmp');
      router.activateManagedSession(sessionId, target, '/tmp');

      await expect(router.detachManagedSession(sessionId)).rejects.toThrow(
        'detach failed',
      );
      expect(router.getSession('ch', 'alice', 'chat1')).toBeUndefined();
      expect(router.getTarget(sessionId)).toBeUndefined();
    });
  });

  // 【補足】replaceManagedWorktreeSession()（worktree のリセット: タスクの作業ツリーの所有権を新しい置換セッションへ移す）の検証。
  // デーモンが内部の「所有者マーカー」を切り替えた（flip）後で失敗した場合はロールバックせず、旧 ID を「非生存」にして
  // 次回ロード時に superseded リダイレクトで修復させる、という設計の各経路を確認する。
  describe('replaceManagedWorktreeSession', () => {
    const target = {
      channelName: 'ch',
      senderId: 'alice',
      chatId: 'chat1',
    };

    // 【補足】リセット対応のモックブリッジを作る。resetWorktreeSession は 'replacement-session' を返し、listSessions はその置換セッションが
    // worktreeTaskPath（または overrides で指定したパス）を所有していると証明する。overrides で任意のメソッドを上書きできる。
    function worktreeResetBridge(
      overrides: Partial<ChannelAgentBridge> & {
        replacementWorktreePath?: string;
      } = {},
    ): ChannelAgentBridge {
      const { replacementWorktreePath, ...rest } = overrides;
      return {
        ...mockBridge(),
        listSessions: vi.fn().mockReturnValue([
          {
            sessionId: 'replacement-session',
            workspaceCwd: '/tmp',
            hasActivePrompt: false,
            worktree: {
              slug: 'task',
              path: replacementWorktreePath ?? worktreeTaskPath,
              branch: 'task',
            },
            worktreeState: 'persisted-v1' as const,
          },
        ]),
        resetWorktreeSession: vi.fn().mockResolvedValue('replacement-session'),
        ...rest,
      };
    }

    // 【補足】listSessions が返す 1 要素の形で、証明情報を作るヘルパー。
    /** An attestation for a session owning the task's worktree checkout. （タスクの worktree チェックアウトを所有するセッションの証明情報） */
    function worktreeSessionInfo(sessionId: string) {
      return {
        sessionId,
        workspaceCwd: '/tmp',
        hasActivePrompt: false,
        worktree: { slug: 'task', path: worktreeTaskPath, branch: 'task' },
        worktreeState: 'persisted-v1' as const,
      };
    }

    // 【補足】ブリッジがリセット未対応（resetWorktreeSession が無い）なら、何も変更せずにエラーで拒否する（fail-closed）ことを検証。
    it('fails closed when the bridge does not support worktree reset', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'user', undefined, {
        recoveryMode: 'lazy',
      });

      await expect(
        router.replaceManagedWorktreeSession(
          'old-session',
          target,
          '/tmp',
          worktreeTaskPath,
        ),
      ).rejects.toThrow('Worktree reset is not supported by this bridge');
      expect(router.getTarget('old-session')).toBeUndefined();
    });

    // 【補足】正常系: 置換セッションの証明を検証して生存登録し、旧セッションのルートと管理情報を忘れることを検証。
    // 置換セッションへのルートの付け直し（activate）は呼び出し元の named-session-manager が行うので、ここではルートは未設定のまま。
    it('routes the validated replacement and forgets the superseded session', async () => {
      const managedBridge = worktreeResetBridge();
      const router = new SessionRouter(
        managedBridge,
        '/tmp',
        'user',
        undefined,
        { recoveryMode: 'lazy' },
      );
      router.activateManagedSession('old-session', target, worktreeTaskPath);

      await expect(
        router.replaceManagedWorktreeSession(
          'old-session',
          target,
          '/tmp',
          worktreeTaskPath,
        ),
      ).resolves.toBe('replacement-session');

      expect(managedBridge.resetWorktreeSession).toHaveBeenCalledWith(
        'old-session',
        '/tmp',
        { sourceId: 'ch' },
        expect.anything(),
      );
      expect(router.getTarget('replacement-session')).toEqual(target);
      expect(router.getSessionCwd('replacement-session')).toBe(
        worktreeTaskPath,
      );
      expect(router.isSessionLive('replacement-session')).toBe(true);
      // The superseded session's route and bookkeeping are gone; the manager
      // re-activates a route for the replacement itself.
      // 旧（superseded）セッションのルートと管理情報は消える。置換セッションへのルートはマネージャーが自分で再アクティブ化する。
      expect(router.getSession('ch', 'alice', 'chat1')).toBeUndefined();
      expect(router.getTarget('old-session')).toBeUndefined();
    });

    // 【補足】置換セッションの証明が不正なら置換側を破棄し、旧セッションのルートとターゲットはそのまま残すことを検証。
    it('discards the replacement and keeps the old session when attestation fails', async () => {
      const discardSession = vi.fn().mockResolvedValue(undefined);
      const managedBridge = worktreeResetBridge({
        replacementWorktreePath: '/tmp/other-worktree',
        discardSession,
      });
      const router = new SessionRouter(
        managedBridge,
        '/tmp',
        'user',
        undefined,
        { recoveryMode: 'lazy' },
      );
      router.activateManagedSession('old-session', target, worktreeTaskPath);

      await expect(
        router.replaceManagedWorktreeSession(
          'old-session',
          target,
          '/tmp',
          worktreeTaskPath,
        ),
      ).rejects.toThrow('did not attest');

      expect(discardSession).toHaveBeenCalledWith(
        'replacement-session',
        expect.anything(),
      );
      expect(router.getTarget('replacement-session')).toBeUndefined();
      expect(router.getTarget('old-session')).toEqual(target);
      expect(router.getSession('ch', 'alice', 'chat1')).toBe('old-session');
    });

    // 【補足】デーモンのリセット自体が失敗した場合、破棄対象は無く、旧セッションのルートは残ることを検証。
    it('keeps the old session when the daemon reset fails', async () => {
      const discardSession = vi.fn().mockResolvedValue(undefined);
      const managedBridge = worktreeResetBridge({
        resetWorktreeSession: vi
          .fn()
          .mockRejectedValue(new Error('daemon unavailable')),
        discardSession,
      });
      const router = new SessionRouter(
        managedBridge,
        '/tmp',
        'user',
        undefined,
        { recoveryMode: 'lazy' },
      );
      router.activateManagedSession('old-session', target, worktreeTaskPath);

      await expect(
        router.replaceManagedWorktreeSession(
          'old-session',
          target,
          '/tmp',
          worktreeTaskPath,
        ),
      ).rejects.toThrow('daemon unavailable');

      expect(discardSession).not.toHaveBeenCalled();
      expect(router.getTarget('old-session')).toEqual(target);
      expect(router.getSession('ch', 'alice', 'chat1')).toBe('old-session');
    });

    // 【補足】リセット失敗で旧セッションの生存フラグが外れた後でも、detach すればブリッジが保持しているクライアントを解放（discardSession）することを検証。
    it('still releases the old session on detach after a failed reset', async () => {
      const discardSession = vi.fn().mockResolvedValue(undefined);
      const managedBridge = worktreeResetBridge({
        listSessions: vi
          .fn()
          .mockReturnValue([
            worktreeSessionInfo('old-session'),
            worktreeSessionInfo('replacement-session'),
          ]),
        resetWorktreeSession: vi
          .fn()
          .mockRejectedValue(new Error('daemon unavailable')),
        discardSession,
      });
      const router = new SessionRouter(
        managedBridge,
        '/tmp',
        'user',
        undefined,
        { recoveryMode: 'lazy' },
      );
      await expect(
        router.loadManagedSession(
          'old-session',
          target,
          '/tmp',
          worktreeTaskPath,
          'worktree',
        ),
      ).resolves.toEqual({ loaded: true, sessionId: 'old-session' });

      await expect(
        router.replaceManagedWorktreeSession(
          'old-session',
          target,
          '/tmp',
          worktreeTaskPath,
        ),
      ).rejects.toThrow('daemon unavailable');
      expect(discardSession).not.toHaveBeenCalled();

      // The failed reset dropped the live flag so the next load consults the
      // daemon again, but the bridge still holds the client and its event
      // pump: closing the task must release it rather than leak it until the
      // daemon's idle reaper runs.
      // リセット失敗で生存フラグは外れ、次回ロードはデーモンに再問い合わせする。しかしブリッジはまだクライアントと
      // イベントポンプを保持しているので、タスクを閉じるときはそれを解放しなければならない（デーモンのアイドル回収が走るまでリークさせない）。
      await router.detachManagedSession('old-session');

      expect(discardSession).toHaveBeenCalledWith('old-session');
      expect(router.getTarget('old-session')).toBeUndefined();
    });

    // 【補足】リセット完了前に置換セッションが死んだ（死亡通知がロードウィンドウに入った）場合、置換側を破棄して 'died before reset completed' で失敗することを検証。
    it('discards a replacement that dies before the reset completes', async () => {
      const state: { router?: SessionRouter } = {};
      const discardSession = vi.fn().mockResolvedValue(undefined);
      const managedBridge = worktreeResetBridge({
        resetWorktreeSession: vi.fn(async () => {
          state.router?.removeSessionId('replacement-session');
          return 'replacement-session';
        }),
        discardSession,
      });
      const router = new SessionRouter(
        managedBridge,
        '/tmp',
        'user',
        undefined,
        { recoveryMode: 'lazy' },
      );
      state.router = router;

      await expect(
        router.replaceManagedWorktreeSession(
          'old-session',
          target,
          '/tmp',
          worktreeTaskPath,
        ),
      ).rejects.toThrow('died before reset completed');

      expect(discardSession).toHaveBeenCalledWith(
        'replacement-session',
        expect.anything(),
      );
      expect(router.getTarget('replacement-session')).toBeUndefined();
    });

    // 【補足】デーモン側ではマーカー切り替えが確定したのにクライアント側がタイムアウトしたケース。旧 ID は非生存になりルートは残り、
    // 次のロードでデーモンが返す superseded（409）を受けて置換セッションへリダイレクトし、ルートも置換側へ修復されることを検証。
    it('consults the daemon for the old session after a failed reset', async () => {
      // The daemon commits the flip and the client side fails afterwards, so
      // only the next load of the old id reports the superseded redirect.
      // デーモンは切り替えを確定させ、その後クライアント側が失敗する。そのため旧 ID を次にロードしたときに初めて superseded リダイレクトが報告される。
      let flipCommitted = false;
      const loadSession = vi.fn(async (sessionId: string) => {
        if (flipCommitted && sessionId === 'old-session') {
          throw daemonHttpError('worktree_session_superseded', {
            replacementSessionId: 'replacement-session',
          });
        }
        return sessionId;
      });
      const managedBridge = worktreeResetBridge({
        loadSession,
        listSessions: vi
          .fn()
          .mockReturnValue([
            worktreeSessionInfo('old-session'),
            worktreeSessionInfo('replacement-session'),
          ]),
        resetWorktreeSession: vi.fn(async () => {
          flipCommitted = true;
          throw new Error('timed out');
        }),
      });
      const router = new SessionRouter(
        managedBridge,
        '/tmp',
        'user',
        undefined,
        { recoveryMode: 'lazy' },
      );
      router.activateManagedSession('old-session', target, worktreeTaskPath);
      await router.loadManagedSession(
        'old-session',
        target,
        '/tmp',
        worktreeTaskPath,
        'worktree',
      );
      expect(router.isSessionLive('old-session')).toBe(true);
      vi.mocked(loadSession).mockClear();

      await expect(
        router.replaceManagedWorktreeSession(
          'old-session',
          target,
          '/tmp',
          worktreeTaskPath,
        ),
      ).rejects.toThrow('timed out');

      // The failed reset drops only the live flag: the route survives and the
      // old id is no longer served from memory.
      // リセット失敗で外れるのは生存フラグだけ: ルートは残り、旧 ID はもうメモリ上の情報だけで返されない（デーモンに確認しに行く）。
      expect(router.isSessionLive('old-session')).toBe(false);
      expect(router.getSession('ch', 'alice', 'chat1')).toBe('old-session');

      await expect(
        router.loadManagedSession(
          'old-session',
          target,
          '/tmp',
          worktreeTaskPath,
          'worktree',
        ),
      ).resolves.toEqual({
        loaded: true,
        sessionId: 'replacement-session',
        redirectedFrom: 'old-session',
      });
      expect(loadSession.mock.calls.map((call) => call[0])).toEqual([
        'old-session',
        'replacement-session',
      ]);
      expect(router.getSession('ch', 'alice', 'chat1')).toBe(
        'replacement-session',
      );
    });

    // 【補足】切り替え確定前にリセットが失敗したケースを、実際の DaemonChannelBridge（sessionFactory はモック）で検証。
    // 次のロードは同じ旧セッションを再ロードし、その際ブリッジに残っていた古いバインドを先に解放する（staleBridgeBindings）ため、
    // 「置き換えられた」扱いの sessionDied 通知が発生せず、ロードが自分自身を中断しないことを確認する。
    it('re-loads the same session when a failed reset never committed', async () => {
      const detaches: Array<ReturnType<typeof vi.fn>> = [];
      const sessionFactory = vi.fn(
        async (
          request: DaemonChannelSessionFactoryRequest,
        ): Promise<DaemonChannelSessionClient> => {
          if (request.worktreeReset) {
            throw new Error('daemon unavailable');
          }
          const detach = vi.fn().mockResolvedValue(undefined);
          detaches.push(detach);
          return {
            ...daemonSession(request.sessionId ?? '', detach),
            worktree: {
              slug: 'task',
              path: worktreeTaskPath,
              branch: 'task',
            },
            worktreeState: 'persisted-v1',
          };
        },
      );
      const daemonBridge = new DaemonChannelBridge({
        cwd: '/tmp',
        sessionFactory,
        sessionWorktreeReset: true,
      });
      await daemonBridge.start();
      const router = new SessionRouter(
        daemonBridge,
        '/tmp',
        'user',
        undefined,
        { recoveryMode: 'lazy' },
      );
      const sessionDied = vi.fn();
      daemonBridge.on('sessionDied', (event: SessionDiedEvent) => {
        sessionDied(event);
        router.handleSessionDied(event.sessionId);
      });
      router.activateManagedSession('old-session', target, worktreeTaskPath);
      await router.loadManagedSession(
        'old-session',
        target,
        '/tmp',
        worktreeTaskPath,
        'worktree',
      );
      expect(daemonBridge.listSessions()).toHaveLength(1);

      await expect(
        router.replaceManagedWorktreeSession(
          'old-session',
          target,
          '/tmp',
          worktreeTaskPath,
        ),
      ).rejects.toThrow('daemon unavailable');

      // A pre-flip failure keeps the same session as the worktree owner: only
      // the live flag goes, and the bridge keeps holding its client.
      // 切り替え前の失敗では同じセッションが worktree の所有者のまま: 外れるのは生存フラグだけで、ブリッジはクライアントを保持し続ける。
      expect(router.isSessionLive('old-session')).toBe(false);
      expect(daemonBridge.listSessions()).toHaveLength(1);

      await expect(
        router.loadManagedSession(
          'old-session',
          target,
          '/tmp',
          worktreeTaskPath,
          'worktree',
        ),
      ).resolves.toEqual({ loaded: true, sessionId: 'old-session' });

      expect(sessionFactory).toHaveBeenLastCalledWith(
        expect.objectContaining({ sessionId: 'old-session', sourceId: 'ch' }),
      );
      // Attaching over the surviving binding reports the session as replaced,
      // and that notification would abort the very load recovering it.
      // 残っているバインドの上にアタッチすると「セッションが置き換えられた」と報告され、その通知が復旧中のロード自体を中断してしまう。
      expect(sessionDied).not.toHaveBeenCalled();
      expect(detaches).toHaveLength(2);
      expect(detaches[0]).toHaveBeenCalledOnce();
      expect(detaches[1]).not.toHaveBeenCalled();
      expect(daemonBridge.listSessions()).toEqual([
        {
          sessionId: 'old-session',
          workspaceCwd: '/tmp',
          hasActivePrompt: false,
          worktree: {
            slug: 'task',
            path: worktreeTaskPath,
            branch: 'task',
          },
          worktreeState: 'persisted-v1',
        },
      ]);
      expect(router.getSessionCwd('old-session')).toBe(worktreeTaskPath);
      expect(router.isSessionLive('old-session')).toBe(true);
    });
  });

  // 【補足】superseded リダイレクトの検証。worktree リセットで所有権が置換セッションへ移った旧セッションをロードすると、
  // デーモンは 409 worktree_session_superseded（replacementSessionId 付き）を返す。ルーターは 1 回だけ置換先へロードし直し、
  // 旧 ID を指していたルートを置換先へ付け替える（healSupersededRoute）。連鎖や自己参照は追わず失敗させる（fail-closed）。
  describe('superseded redirects', () => {
    const target = {
      channelName: 'ch',
      senderId: 'alice',
      chatId: 'chat1',
    };

    // 【補足】置換先 ID 付きの 409 worktree_session_superseded エラーを作るヘルパー。
    function supersededError(replacementSessionId: string): Error {
      return daemonHttpError('worktree_session_superseded', {
        replacementSessionId,
      });
    }

    // 【補足】旧 ID のロードが superseded で失敗したら置換先をロードし、redirectedFrom 付きで返し、ルートとターゲットを置換先へ移すことを検証。
    it('redirects a superseded load to the replacement and heals the route', async () => {
      const loadSession = vi.fn(async (sessionId: string) => {
        if (sessionId === 'old-session') {
          throw supersededError('replacement-session');
        }
        return sessionId;
      });
      const managedBridge = {
        ...mockBridge(),
        loadSession,
      } satisfies ChannelAgentBridge;
      const router = new SessionRouter(
        managedBridge,
        '/tmp',
        'user',
        undefined,
        { recoveryMode: 'lazy' },
      );
      router.activateManagedSession('old-session', target, '/tmp');

      await expect(
        router.loadManagedSession('old-session', target, '/tmp'),
      ).resolves.toEqual({
        loaded: true,
        sessionId: 'replacement-session',
        redirectedFrom: 'old-session',
      });

      expect(loadSession.mock.calls.map((call) => call[0])).toEqual([
        'old-session',
        'replacement-session',
      ]);
      expect(router.getSession('ch', 'alice', 'chat1')).toBe(
        'replacement-session',
      );
      expect(router.getTarget('old-session')).toBeUndefined();
      expect(router.getTarget('replacement-session')).toEqual(target);
      expect(router.isSessionLive('replacement-session')).toBe(true);
    });

    // 【補足】worktree のリダイレクトでは置換先セッションの証明（期待 worktree パス）も再検証することを検証。
    it('revalidates the replacement attestation for a worktree redirect', async () => {
      const managedBridge = {
        ...mockBridge(),
        listSessions: vi.fn().mockReturnValue([
          {
            sessionId: 'replacement-session',
            workspaceCwd: '/tmp',
            hasActivePrompt: false,
            worktree: {
              slug: 'task',
              path: worktreeTaskPath,
              branch: 'task',
            },
            worktreeState: 'persisted-v1' as const,
          },
        ]),
        loadSession: vi.fn(async (sessionId: string) => {
          if (sessionId === 'old-session') {
            throw supersededError('replacement-session');
          }
          return sessionId;
        }),
      } satisfies ChannelAgentBridge;
      const router = new SessionRouter(
        managedBridge,
        '/tmp',
        'user',
        undefined,
        { recoveryMode: 'lazy' },
      );
      router.activateManagedSession('old-session', target, worktreeTaskPath);

      await expect(
        router.loadManagedSession(
          'old-session',
          target,
          '/tmp',
          worktreeTaskPath,
          'worktree',
        ),
      ).resolves.toEqual({
        loaded: true,
        sessionId: 'replacement-session',
        redirectedFrom: 'old-session',
      });

      expect(router.getSessionCwd('replacement-session')).toBe(
        worktreeTaskPath,
      );
      expect(router.getSession('ch', 'alice', 'chat1')).toBe(
        'replacement-session',
      );
      expect(router.getTarget('old-session')).toBeUndefined();
    });

    // 【補足】置換先の証明が不一致なら置換先を破棄し、旧ルートはそのまま残す（修復しない）ことを検証。
    it('discards a redirected replacement whose attestation does not match', async () => {
      const discardSession = vi.fn().mockResolvedValue(undefined);
      const managedBridge = {
        ...mockBridge(),
        listSessions: vi.fn().mockReturnValue([
          {
            sessionId: 'replacement-session',
            workspaceCwd: '/tmp',
            hasActivePrompt: false,
            worktree: {
              slug: 'task',
              path: '/tmp/other-worktree',
              branch: 'task',
            },
            worktreeState: 'persisted-v1' as const,
          },
        ]),
        loadSession: vi.fn(async (sessionId: string) => {
          if (sessionId === 'old-session') {
            throw supersededError('replacement-session');
          }
          return sessionId;
        }),
        discardSession,
      } satisfies ChannelAgentBridge;
      const router = new SessionRouter(
        managedBridge,
        '/tmp',
        'user',
        undefined,
        { recoveryMode: 'lazy' },
      );
      router.activateManagedSession('old-session', target, worktreeTaskPath);

      await expect(
        router.loadManagedSession(
          'old-session',
          target,
          '/tmp',
          worktreeTaskPath,
          'worktree',
        ),
      ).rejects.toThrow('did not attest');

      expect(discardSession).toHaveBeenCalledWith(
        'replacement-session',
        expect.anything(),
      );
      // The stale route is kept: no heal happened for a failed redirect.
      // 古いルートは残る: 失敗したリダイレクトでは修復は行われない。
      expect(router.getSession('ch', 'alice', 'chat1')).toBe('old-session');
      expect(router.getTarget('replacement-session')).toBeUndefined();
    });

    // 【補足】置換先 ID が自分自身を指す（自己リダイレクト）場合は追わず、元のエラーをそのまま投げることを検証（無限ループ防止）。
    it('fails closed when the redirect points at the session itself', async () => {
      const selfRedirect = supersededError('old-session');
      const loadSession = vi.fn(async (sessionId: string) => {
        if (sessionId === 'old-session') {
          throw selfRedirect;
        }
        return sessionId;
      });
      const managedBridge = {
        ...mockBridge(),
        loadSession,
      } satisfies ChannelAgentBridge;
      const router = new SessionRouter(
        managedBridge,
        '/tmp',
        'user',
        undefined,
        { recoveryMode: 'lazy' },
      );
      router.activateManagedSession('old-session', target, '/tmp');

      await expect(
        router.loadManagedSession('old-session', target, '/tmp'),
      ).rejects.toBe(selfRedirect);
      expect(loadSession).toHaveBeenCalledTimes(1);
      expect(router.getSession('ch', 'alice', 'chat1')).toBe('old-session');
    });

    // 【補足】置換先もさらに superseded だった場合、2 段目は追わずに失敗することを検証（allowSupersededRedirect=false で再帰する実装）。
    it('fails closed when the replacement is itself superseded', async () => {
      const firstRedirect = supersededError('replacement-1');
      const secondRedirect = supersededError('replacement-2');
      const loadSession = vi.fn(async (sessionId: string) => {
        if (sessionId === 'old-session') {
          throw firstRedirect;
        }
        if (sessionId === 'replacement-1') {
          throw secondRedirect;
        }
        return sessionId;
      });
      const managedBridge = {
        ...mockBridge(),
        loadSession,
      } satisfies ChannelAgentBridge;
      const router = new SessionRouter(
        managedBridge,
        '/tmp',
        'user',
        undefined,
        { recoveryMode: 'lazy' },
      );
      router.activateManagedSession('old-session', target, '/tmp');

      await expect(
        router.loadManagedSession('old-session', target, '/tmp'),
      ).rejects.toBe(secondRedirect);

      // A redirect chain is never followed past the first hop.
      // リダイレクトの連鎖は最初の 1 段より先は決して辿らない。
      expect(loadSession.mock.calls.map((call) => call[0])).toEqual([
        'old-session',
        'replacement-1',
      ]);
      expect(router.getSession('ch', 'alice', 'chat1')).toBe('old-session');
    });

    // 【補足】エラーが別の Error の cause に包まれていても、cause チェーンを辿って superseded を検出できることを検証。
    it('reads the superseded signal through a wrapped cause', async () => {
      const wrapped = new Error('load failed', {
        cause: supersededError('replacement-session'),
      });
      const loadSession = vi.fn(async (sessionId: string) => {
        if (sessionId === 'old-session') {
          throw wrapped;
        }
        return sessionId;
      });
      const managedBridge = {
        ...mockBridge(),
        loadSession,
      } satisfies ChannelAgentBridge;
      const router = new SessionRouter(
        managedBridge,
        '/tmp',
        'user',
        undefined,
        { recoveryMode: 'lazy' },
      );
      router.activateManagedSession('old-session', target, '/tmp');

      await expect(
        router.loadManagedSession('old-session', target, '/tmp'),
      ).resolves.toEqual({
        loaded: true,
        sessionId: 'replacement-session',
        redirectedFrom: 'old-session',
      });
      expect(router.getSession('ch', 'alice', 'chat1')).toBe(
        'replacement-session',
      );
    });

    // 【補足】superseded 以外の 409（例: worktree_marker_missing）ではリダイレクトせず、そのエラーを返すことを検証。
    it('does not redirect other daemon conflicts', async () => {
      const conflict = daemonHttpError('worktree_marker_missing');
      const loadSession = vi.fn(async (sessionId: string) => {
        if (sessionId === 'old-session') {
          throw conflict;
        }
        return sessionId;
      });
      const managedBridge = {
        ...mockBridge(),
        loadSession,
      } satisfies ChannelAgentBridge;
      const router = new SessionRouter(
        managedBridge,
        '/tmp',
        'user',
        undefined,
        { recoveryMode: 'lazy' },
      );
      router.activateManagedSession('old-session', target, '/tmp');

      await expect(
        router.loadManagedSession('old-session', target, '/tmp'),
      ).rejects.toBe(conflict);
      expect(loadSession).toHaveBeenCalledTimes(1);
      expect(router.getSession('ch', 'alice', 'chat1')).toBe('old-session');
    });
  });

  // 【補足】removeSession()（ルートの削除。packages/channels/base/src/ChannelBase.ts から呼ばれる）の検証。chatId 指定時はスコープに沿った 1 件削除、
  // 省略時はその送信者のセッションをすべて削除する。single スコープの共有セッションは特定送信者の所有と見なさない。
  describe('removeSession', () => {
    // 【補足】キー指定で削除し、削除したセッション ID の配列を返すことを検証。
    it('removes session by key and returns session IDs', async () => {
      const router = new SessionRouter(bridge, '/tmp');
      const sid = await router.resolve('ch', 'alice', 'chat1');
      const removed = router.removeSession('ch', 'alice', 'chat1');
      expect(removed).toEqual([sid]);
      expect(router.hasSession('ch', 'alice', 'chat1')).toBe(false);
    });

    // 【補足】thread スコープではスレッド ID を指定しないと一致せず削除されないことを検証。
    it('removes thread-scoped sessions by threadId', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'thread');
      const sid = await router.resolve('ch', 'alice', 'chat1', 'thread1');
      expect(router.removeSession('ch', 'alice', 'chat1')).toEqual([]);
      expect(router.removeSession('ch', 'alice', 'chat1', 'thread1')).toEqual([
        sid,
      ]);
      expect(router.hasSession('ch', 'alice', 'chat1', 'thread1')).toBe(false);
    });

    // 【補足】削除対象が無ければ空配列を返すことを検証。
    it('returns empty array when nothing to remove', () => {
      const router = new SessionRouter(bridge, '/tmp');
      expect(router.removeSession('ch', 'alice', 'chat1')).toEqual([]);
    });

    // 【補足】single スコープでは誰がどのチャットから削除しても共有セッションが消えることを検証。
    it('single scope: removeSession clears the shared session for everyone', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'single');
      const sid = await router.resolve('ch', 'alice', 'chat1');
      // Any sender/chat removes the one shared session.
      // どの送信者・チャットからでも、1 つの共有セッションを削除する。
      expect(router.removeSession('ch', 'bob', 'other-chat')).toEqual([sid]);
      expect(router.hasSession('ch', 'alice', 'chat1')).toBe(false);
    });

    // 【補足】single スコープで chatId 省略の削除は何も消さないことを検証（共有セッションを特定送信者のものとして消さない）。
    it('single scope: no-chat removal does not assign the shared session to one sender', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'single');
      const sid = await router.resolve('ch', 'alice', 'chat1');

      expect(router.removeSession('ch', 'alice')).toEqual([]);
      expect(router.getTarget(sid)).toBeDefined();
    });

    // 【補足】chatId 省略時はその送信者の全チャットのセッションを削除することを検証。
    it('removes all sender sessions when chatId omitted', async () => {
      const router = new SessionRouter(bridge, '/tmp');
      await router.resolve('ch', 'alice', 'chat1');
      await router.resolve('ch', 'alice', 'chat2');
      const removed = router.removeSession('ch', 'alice');
      expect(removed).toHaveLength(2);
      expect(router.hasSession('ch', 'alice')).toBe(false);
    });

    // 【補足】送信者 ID の接頭辞が同じ別人のセッションを誤って消さないことを検証。
    it('does not remove a different sender that shares an id prefix', async () => {
      const router = new SessionRouter(bridge, '/tmp');
      const bobby = await router.resolve('ch', 'bobby', 'chat1');
      // Removing 'bob' (a prefix of 'bobby') must not tear down 'bobby'.
      // 'bob'（'bobby' の接頭辞）を削除しても 'bobby' を壊してはならない。
      expect(router.removeSession('ch', 'bob')).toEqual([]);
      expect(router.hasSession('ch', 'bobby')).toBe(true);
      expect(router.getTarget(bobby)).toBeDefined();
    });

    // 【補足】キーに送信者を含まない thread スコープでも、ターゲット情報からその送信者のセッションを削除できることを検証。
    it('removes sender sessions outside user-scope routing keys', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'thread');
      const sid = await router.resolve('ch', 'alice', 'chat1', 'thread1');

      expect(router.removeSession('ch', 'alice')).toEqual([sid]);
      expect(router.hasSession('ch', 'alice')).toBe(false);
      expect(router.getTarget(sid)).toBeUndefined();
    });

    // 【補足】削除後はセッション ID → ターゲットの対応も消えることを検証。
    it('cleans up target mapping after removal', async () => {
      const router = new SessionRouter(bridge, '/tmp');
      const sid = await router.resolve('ch', 'alice', 'chat1');
      router.removeSession('ch', 'alice', 'chat1');
      expect(router.getTarget(sid)).toBeUndefined();
    });

    // 【補足】thread スコープでスレッド ID を指定すれば削除でき、ターゲットも消えることを検証。
    it('removes a thread-scoped session using threadId', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'thread');
      const sid = await router.resolve('ch', 'alice', 'chat1', 'thread1');

      expect(router.removeSession('ch', 'alice', 'chat1', 'thread1')).toEqual([
        sid,
      ]);
      expect(router.getTarget(sid)).toBeUndefined();
    });

    // 【補足】thread スコープの hasSession はスレッド単位で判定し、送信者が違っても同じスレッドなら true になることを検証。
    it('reports thread-scoped sessions using threadId', async () => {
      const router = new SessionRouter(bridge, '/tmp', 'thread');
      await router.resolve('ch', 'alice', 'chat1', 'thread1');

      expect(router.hasSession('ch', 'bob', 'chat1', 'thread1')).toBe(true);
      expect(router.hasSession('ch', 'bob', 'chat1', 'thread2')).toBe(false);
    });

    // 【補足】存在しないルートの削除・作成後の削除・作成失敗をそれぞれ 20 回繰り返しても、無効化用トークン（routeTokens）が
    // 残らないことを検証（長時間稼働でのメモリリーク防止）。
    it('releases invalidation metadata for cleared and failed routes', async () => {
      const router = new SessionRouter(bridge, '/tmp');

      for (let index = 0; index < 20; index++) {
        router.removeSession('ch', `missing-${index}`, `chat-${index}`);
      }

      for (let index = 0; index < 20; index++) {
        await router.resolve('ch', `complete-${index}`, `chat-${index}`);
        router.removeSession('ch', `complete-${index}`, `chat-${index}`);
      }

      router.setBridge({
        ...mockBridge(),
        newSession: vi.fn().mockRejectedValue(new Error('unavailable')),
      });
      for (let index = 0; index < 20; index++) {
        await expect(
          router.resolve('ch', `failed-${index}`, `chat-${index}`),
        ).rejects.toThrow('unavailable');
      }

      expect(router.getAll()).toEqual([]);
      expect(invalidationMetadataSize(router)).toBe(0);
    });
  });

  // 【補足】removeSessionId()（デーモン/ACP のセッション ID 指定でルートを削除。セッション終了通知などから呼ばれる）の検証。
  describe('removeSessionId', () => {
    // 【補足】ID 指定で対応を削除し true を返すこと、未知の ID なら false を返すことを検証。
    it('removes mappings by daemon session id', async () => {
      const router = new SessionRouter(bridge, '/tmp');
      const sid = await router.resolve('ch', 'alice', 'chat1');

      expect(router.removeSessionId(sid)).toBe(true);
      expect(router.hasSession('ch', 'alice', 'chat1')).toBe(false);
      expect(router.getTarget(sid)).toBeUndefined();
      expect(router.removeSessionId('missing')).toBe(false);
    });

    // 【補足】削除後に永続化ファイルも更新される（空オブジェクトになる）ことを検証。
    it('persists after removing by daemon session id', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);
      const sid = await router.resolve('ch', 'alice', 'chat1');

      expect(existsSync(persistPath)).toBe(true);
      expect(router.removeSessionId(sid)).toBe(true);

      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({});
    });

    // 【補足】復元したセッションを再利用した際にグループへ格上げされたターゲット情報が永続化ファイルにも反映されることを検証。
    it('updates persisted target metadata when reusing a restored session', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      writePersistedSession(persistPath, 'ch:chat1');
      const router = new SessionRouter(bridge, '/tmp', 'thread', persistPath);

      await expect(router.restoreSessions()).resolves.toEqual({
        restored: 1,
        failed: 0,
      });
      const sid = await router.resolve(
        'ch',
        'alice',
        'chat1',
        undefined,
        '/tmp',
        true,
      );

      expect(sid).toBe('old-session');
      expect(router.getTarget(sid)).toEqual({
        channelName: 'ch',
        senderId: 'alice',
        chatId: 'chat1',
        threadId: undefined,
        isGroup: true,
      });
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({
        'ch:chat1': {
          sessionId: 'old-session',
          target: {
            channelName: 'ch',
            senderId: 'alice',
            chatId: 'chat1',
            isGroup: true,
          },
          cwd: '/tmp',
        },
      });
    });
  });

  // 【補足】restoreSessions()（eager 復旧: ブリッジ再起動後に永続化ファイルの全ルートを即座に loadSession し直す）の検証。
  // 実装は最初に全キーを「予約」して、復元中に来たメッセージが古い ID を返したり重複作成したりせず復元完了を待つようにしている。
  // 失敗したエントリは捨てられ（次のメッセージで新規作成）、成功したものだけで永続化ファイルを書き直す。
  describe('restoreSessions', () => {
    // 【補足】復元時の loadSession にもチャネルの承認モードが渡ることを検証。
    it('passes channel approval mode when restoring sessions', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      writePersistedSession(persistPath);
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);
      router.setChannelApprovalMode('ch', 'yolo');

      await expect(router.restoreSessions()).resolves.toEqual({
        restored: 1,
        failed: 0,
      });

      expect(bridge.loadSession).toHaveBeenCalledWith(
        'old-session',
        '/tmp',
        { approvalMode: 'yolo', sourceId: 'ch' },
        expect.any(Object),
      );
    });

    // 【補足】復元時の loadSession にも sourceId（チャネル名）が付くことを検証。
    it('stamps channel name as sourceId when restoring sessions', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      writePersistedSession(persistPath);
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);

      await expect(router.restoreSessions()).resolves.toEqual({
        restored: 1,
        failed: 0,
      });

      expect(bridge.loadSession).toHaveBeenCalledWith(
        'old-session',
        '/tmp',
        { sourceId: 'ch' },
        expect.any(Object),
      );
    });

    // 【補足】永続化ファイルが壊れた JSON の場合、例外にせず復元 0 件で続行し、stderr に「Corrupted persist file」を記録することを検証
    // （実装はファイルを .corrupt-<時刻> にリネームして隔離する）。
    it('logs malformed persisted session files', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      writeFileSync(persistPath, '{bad');
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);

      try {
        await expect(router.restoreSessions()).resolves.toEqual({
          restored: 0,
          failed: 0,
        });

        const logged = stderr.mock.calls.map((c) => String(c[0])).join('');
        expect(logged).toContain('[SessionRouter] Corrupted persist file at');
        expect(logged).toContain('sessions.json');
      } finally {
        stderr.mockRestore();
      }
    });

    // 【補足】復元失敗のログで、ファイル由来のキー・セッション ID・エラー理由に含まれる改行がエスケープ（\\n 表記）され、
    // 生の改行でログ行を偽造できないことを検証（sanitizeLogText）。
    it('logs failed restores with sanitized persisted fields', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      writeFileSync(
        persistPath,
        JSON.stringify({
          'ch:alice\nforged:chat1': {
            sessionId: 'old\nsession',
            target: {
              channelName: 'ch',
              senderId: 'alice',
              chatId: 'chat1',
            },
            cwd: '/tmp',
          },
        }),
      );
      bridge = {
        ...mockBridge(),
        loadSession: vi.fn().mockRejectedValue(new Error('bad\nreason')),
      } as unknown as ChannelAgentBridge;
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);

      try {
        await expect(router.restoreSessions()).resolves.toEqual({
          restored: 0,
          failed: 1,
        });

        const logged = stderr.mock.calls.map((c) => String(c[0])).join('');
        expect(logged).toContain('old\\nsession');
        expect(logged).toContain('ch:alice\\nforged:chat1');
        expect(logged).toContain('bad\\nreason');
        expect(logged).not.toContain('old\nsession');
        expect(logged).not.toContain('bad\nreason');
      } finally {
        stderr.mockRestore();
      }
    });

    // 【補足】loadSession が空文字を返したら復元失敗として扱い、ルートを捨てて永続化ファイルも空にすることを検証。
    it('treats falsy restored session ids as failed restores', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      writePersistedSession(persistPath, 'ch:alice:chat1');
      bridge = {
        ...mockBridge(),
        loadSession: vi.fn().mockResolvedValue(''),
      } as unknown as ChannelAgentBridge;
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);

      await expect(router.restoreSessions()).resolves.toEqual({
        restored: 0,
        failed: 1,
      });
      expect(router.getAll()).toEqual([]);
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({});
    });

    // 【補足】loadSession が文字列以外（undefined）を返した場合も同様に失敗扱いになることを検証。
    it('treats non-string restored session ids as failed restores', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      writePersistedSession(persistPath, 'ch:alice:chat1');
      bridge = {
        ...mockBridge(),
        loadSession: vi.fn().mockResolvedValue(undefined),
      } as unknown as ChannelAgentBridge;
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);

      await expect(router.restoreSessions()).resolves.toEqual({
        restored: 0,
        failed: 1,
      });
      expect(router.getAll()).toEqual([]);
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({});
    });

    // 【補足】再起動後の復元に失敗したら、メモリ上に残っていた古い対応も削除することを検証（死んだセッションへ配送しないため）。
    it('drops existing in-memory mappings when restore fails after restart', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);
      const sid = await router.resolve('ch', 'alice', 'chat1');
      const restartedBridge = {
        ...mockBridge(),
        loadSession: vi.fn().mockResolvedValue(''),
      } as unknown as ChannelAgentBridge;

      router.setBridge(restartedBridge);

      await expect(router.restoreSessions()).resolves.toEqual({
        restored: 0,
        failed: 1,
      });
      expect(router.hasSession('ch', 'alice', 'chat1')).toBe(false);
      expect(router.getTarget(sid)).toBeUndefined();
      expect(router.getAll()).toEqual([]);
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({});
    });

    // 【補足】永続化ファイル中の形式不正なエントリ（sessionId が数値など）は捨て、正しいエントリだけ復元し、ファイルからも不正エントリを除くことを検証。
    it('drops malformed persisted routes from existing eager state', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);
      const aliceSession = await router.resolve('ch', 'alice', 'chat1');
      await router.resolve('ch', 'bob', 'chat2');
      const persisted = JSON.parse(
        readFileSync(persistPath, 'utf-8'),
      ) as Record<string, unknown>;
      writeFileSync(
        persistPath,
        JSON.stringify({
          'ch:alice:chat1': persisted['ch:alice:chat1'],
          'ch:bob:chat2': { sessionId: 42 },
        }),
      );
      const restartedBridge = {
        ...mockBridge(),
        loadSession: vi
          .fn()
          .mockImplementation((sessionId: string) =>
            Promise.resolve(sessionId),
          ),
      } as unknown as ChannelAgentBridge;

      router.setBridge(restartedBridge);

      await expect(router.restoreSessions()).resolves.toEqual({
        restored: 1,
        failed: 0,
      });
      expect(restartedBridge.loadSession).toHaveBeenCalledWith(
        aliceSession,
        '/tmp',
        { sourceId: 'ch' },
        expect.any(Object),
      );
      expect(router.getSession('ch', 'alice', 'chat1')).toBe(aliceSession);
      expect(router.getSession('ch', 'bob', 'chat2')).toBeUndefined();
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({
        'ch:alice:chat1': expect.objectContaining({ sessionId: aliceSession }),
      });
    });

    // 【補足】loadSession が別の ID（置換セッション）を返した場合、その新しい ID でルートと永続化ファイルを更新することを検証。
    it('persists replacement ids returned by loadSession', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);
      await router.resolve('ch', 'alice', 'chat1');
      const restartedBridge = {
        ...mockBridge(),
        loadSession: vi.fn().mockResolvedValue('replacement-session'),
      } as unknown as ChannelAgentBridge;

      router.setBridge(restartedBridge);

      await expect(router.restoreSessions()).resolves.toEqual({
        restored: 1,
        failed: 0,
      });
      expect(router.getSession('ch', 'alice', 'chat1')).toBe(
        'replacement-session',
      );
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({
        'ch:alice:chat1': expect.objectContaining({
          sessionId: 'replacement-session',
        }),
      });
    });

    // 【補足】復元のロード中にそのセッションの死亡通知が届いた場合は、ルートを登録せず失敗扱いにすることを検証（ロードウィンドウによる検知）。
    it('does not restore a session that dies before the route is stored', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      writePersistedSession(persistPath, 'ch:alice:chat1');
      const state: { router?: SessionRouter } = {};
      bridge = {
        ...mockBridge(),
        loadSession: vi.fn(async () => {
          state.router?.removeSessionId('dead-restored-session');
          return 'dead-restored-session';
        }),
      };
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);
      state.router = router;

      await expect(router.restoreSessions()).resolves.toEqual({
        restored: 0,
        failed: 1,
      });

      expect(router.getSession('ch', 'alice', 'chat1')).toBeUndefined();
      expect(router.getTarget('dead-restored-session')).toBeUndefined();
      expect(router.getAll()).toEqual([]);
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({});
    });

    // 【補足】復元中に同じルートへ resolve が来ても、予約済みの復元結果を待って同じ ID を受け取り、新規作成しないことを検証。
    it('shares an in-flight restore with concurrent resolve for the same route', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      writePersistedSession(persistPath, 'ch:alice:chat1');
      let resolveLoadSession!: (sessionId: string) => void;
      const loadSession = vi.fn(
        () =>
          new Promise<string>((resolve) => {
            resolveLoadSession = resolve;
          }),
      );
      bridge = {
        ...mockBridge(),
        loadSession,
      };
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);

      const restore = router.restoreSessions();
      await Promise.resolve();
      const resolved = router.resolve('ch', 'alice', 'chat1');
      resolveLoadSession('restored-session');

      await expect(resolved).resolves.toBe('restored-session');
      await expect(restore).resolves.toEqual({ restored: 1, failed: 0 });
      expect(bridge.newSession).not.toHaveBeenCalled();
      expect(router.getSession('ch', 'alice', 'chat1')).toBe(
        'restored-session',
      );
      expect(router.getAll()).toHaveLength(1);
    });

    // 【補足】復元の予約が解決した直後（queueMicrotask で割り込む）にルートが削除された場合、待っていた resolve は
    // 'invalidated' で失敗し、ルートも永続化ファイルも空になることを検証（削除済みルートを復活させない）。
    it.each(['removeSession', 'removeSessionId'] as const)(
      'invalidates a restore waiter when %s runs after reservation resolution',
      async (removal) => {
        const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
        tempDirs.push(dir);
        const persistPath = join(dir, 'sessions.json');
        writePersistedSession(persistPath, 'ch:alice:chat1');
        let resolveLoadSession!: (sessionId: string) => void;
        bridge = {
          ...mockBridge(),
          loadSession: vi.fn(
            () =>
              new Promise<string>((resolve) => {
                resolveLoadSession = resolve;
              }),
          ),
        };
        const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);

        const restore = router.restoreSessions();
        await Promise.resolve();
        const resolved = router.resolve('ch', 'alice', 'chat1');
        resolveLoadSession('restored-session');
        queueMicrotask(() => {
          if (removal === 'removeSession') {
            router.removeSession('ch', 'alice', 'chat1');
          } else {
            router.removeSessionId('restored-session');
          }
        });

        await expect(resolved).rejects.toThrow('invalidated');
        await expect(restore).resolves.toEqual({ restored: 1, failed: 0 });
        expect(bridge.newSession).not.toHaveBeenCalled();
        expect(router.getSession('ch', 'alice', 'chat1')).toBeUndefined();
        expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({});
      },
    );

    // 【補足】復元が失敗した場合、待っていた resolve は新規セッションを作成して処理を続けられることを検証。
    it('creates a fresh session for concurrent resolve when restore fails', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      writePersistedSession(persistPath, 'ch:alice:chat1');
      let resolveLoadSession!: (sessionId: string) => void;
      const loadSession = vi.fn(
        () =>
          new Promise<string>((resolve) => {
            resolveLoadSession = resolve;
          }),
      );
      bridge = {
        ...mockBridge(),
        loadSession,
      };
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);

      const restore = router.restoreSessions();
      await Promise.resolve();
      const resolved = router.resolve('ch', 'alice', 'chat1');
      resolveLoadSession('');

      await expect(resolved).resolves.toBe('session-1');
      await expect(restore).resolves.toEqual({ restored: 0, failed: 1 });
      expect(bridge.newSession).toHaveBeenCalledTimes(1);
      expect(router.getSession('ch', 'alice', 'chat1')).toBe('session-1');
      expect(router.getAll()).toHaveLength(1);
    });

    // 【補足】復元は 1 件ずつ順に行うが、全ルートを最初に予約しているので、まだ順番が来ていない bob のルートへの resolve も
    // 復元結果を待ち、新規作成しないことを検証。
    it('reserves all persisted routes before restoring them', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);
      await router.resolve('ch', 'alice', 'chat1');
      await router.resolve('ch', 'bob', 'chat2');
      const loadResolvers: Array<(sessionId: string) => void> = [];
      const restartedBridge = {
        ...mockBridge(),
        loadSession: vi.fn(
          () =>
            new Promise<string>((resolve) => {
              loadResolvers.push(resolve);
            }),
        ),
      };
      router.setBridge(restartedBridge);

      const restore = router.restoreSessions();
      await Promise.resolve();
      const bobResolved = router.resolve('ch', 'bob', 'chat2');
      loadResolvers[0]!('restored-alice');
      await Promise.resolve();
      loadResolvers[1]!('restored-bob');

      await expect(bobResolved).resolves.toBe('restored-bob');
      await expect(restore).resolves.toEqual({ restored: 2, failed: 0 });
      expect(restartedBridge.newSession).not.toHaveBeenCalled();
      expect(router.getSession('ch', 'alice', 'chat1')).toBe('restored-alice');
      expect(router.getSession('ch', 'bob', 'chat2')).toBe('restored-bob');
      expect(router.getTarget('session-2')).toBeUndefined();
    });

    // 【補足】alice の復元中に、まだロードしていない bob の復元後 ID（restored-bob）の死亡通知が届いた場合でも、
    // 復元全体のロードウィンドウに記録されて bob の復元が失敗扱いになることを検証（死亡通知の取りこぼし防止）。
    it('keeps dead session ids within the active restore window', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      writeFileSync(
        persistPath,
        JSON.stringify({
          'ch:alice:chat1': {
            sessionId: 'old-alice',
            target: {
              channelName: 'ch',
              senderId: 'alice',
              chatId: 'chat1',
            },
            cwd: '/tmp',
          },
          'ch:bob:chat2': {
            sessionId: 'old-bob',
            target: {
              channelName: 'ch',
              senderId: 'bob',
              chatId: 'chat2',
            },
            cwd: '/tmp',
          },
        }),
      );
      const state: { router?: SessionRouter } = {};
      bridge = {
        ...mockBridge(),
        loadSession: vi.fn(async (sessionId: string) => {
          if (sessionId === 'old-alice') {
            state.router?.removeSessionId('restored-bob');
            return 'restored-alice';
          }
          return 'restored-bob';
        }),
      };
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);
      state.router = router;

      await expect(router.restoreSessions()).resolves.toEqual({
        restored: 1,
        failed: 1,
      });

      expect(router.getSession('ch', 'alice', 'chat1')).toBe('restored-alice');
      expect(router.getSession('ch', 'bob', 'chat2')).toBeUndefined();
      expect(router.getTarget('restored-bob')).toBeUndefined();
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({
        'ch:alice:chat1': expect.objectContaining({
          sessionId: 'restored-alice',
        }),
      });
    });
  });

  // 【補足】worktree 分離の管理タスクのルートを復元する経路の検証。永続化エントリに isolation: 'worktree' と workspaceCwd がある場合、
  // 通常の復元（保存済み cwd で loadSession）ではなく、ワークスペースのルートでロードして証明を再検証する管理ロード経路
  // （loadManagedSession）を通す。デーモンは登録済みワークスペースのルートとしか照合しないため、worktree のパスでは解決できないから。
  describe('restoreSessions with managed worktree routes', () => {
    const target = {
      channelName: 'ch',
      senderId: 'alice',
      chatId: 'chat1',
    };

    // 【補足】worktree タスクのルート（cwd は worktree パス、workspaceCwd はルート /tmp）を永続化ファイルに書き込むヘルパー。
    function writeWorktreeRoute(persistPath: string): void {
      writeFileSync(
        persistPath,
        JSON.stringify({
          'ch:alice:chat1': {
            sessionId: 'worktree-session',
            target,
            cwd: worktreeTaskPath,
            isolation: 'worktree',
            workspaceCwd: '/tmp',
          },
        }),
      );
    }

    // 【補足】指定セッションが worktreeTaskPath を所有していると証明する listSessions 用の情報を作る。
    function worktreeAttestation(sessionId: string) {
      return {
        sessionId,
        workspaceCwd: '/tmp',
        hasActivePrompt: false,
        worktree: {
          slug: 'task',
          path: worktreeTaskPath,
          branch: 'task',
        },
        worktreeState: 'persisted-v1' as const,
      };
    }

    // 【補足】一時ディレクトリに worktree ルート入りの永続化ファイルを用意し、そのパスを返す（後片付けは afterEach の tempDirs）。
    function setup(): { persistPath: string } {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      writeWorktreeRoute(persistPath);
      return { persistPath };
    }

    // 【補足】worktree ルートがワークスペースのルート（/tmp）でロードされ、cwd は証明された worktree パスになり、
    // 後の永続化でも isolation / workspaceCwd のメタデータが保たれることを検証。
    it('restores a worktree route through the managed load path', async () => {
      const { persistPath } = setup();
      bridge = {
        ...mockBridge(),
        listSessions: vi
          .fn()
          .mockReturnValue([worktreeAttestation('worktree-session')]),
      } satisfies ChannelAgentBridge;
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);

      await expect(router.restoreSessions()).resolves.toEqual({
        restored: 1,
        failed: 0,
      });

      // The managed path loads by workspace root; the persisted worktree
      // cwd never reaches the daemon as a workspace.
      // 管理経路はワークスペースのルートでロードする。永続化された worktree の cwd がワークスペースとしてデーモンに渡ることはない。
      expect(bridge.loadSession).toHaveBeenCalledWith(
        'worktree-session',
        '/tmp',
        { sourceId: 'ch' },
        expect.any(Object),
      );
      expect(router.getSession('ch', 'alice', 'chat1')).toBe(
        'worktree-session',
      );
      expect(router.getSessionCwd('worktree-session')).toBe(worktreeTaskPath);

      // A later persist keeps the restore metadata on the route.
      // 後の永続化でも、ルート上の復元用メタデータは保持される。
      router.activateManagedSession(
        'other-session',
        { channelName: 'ch', senderId: 'bob', chatId: 'chat2' },
        '/tmp',
      );
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({
        'ch:alice:chat1': {
          sessionId: 'worktree-session',
          target,
          cwd: worktreeTaskPath,
          isolation: 'worktree',
          workspaceCwd: '/tmp',
        },
        'ch:bob:chat2': {
          sessionId: 'other-session',
          target: { channelName: 'ch', senderId: 'bob', chatId: 'chat2' },
          cwd: '/tmp',
        },
      });
    });

    // 【補足】管理ロードの途中でルートが削除（無効化）された場合、loadManagedSession は独自のトークンでバインドしているため、
    // トークンなしの discardSession で確実に解放し、メモリ上の対応も巻き戻すことを検証。
    it('releases the binding when a managed restore is invalidated mid-load', async () => {
      const { persistPath } = setup();
      let finishLoad!: (sessionId: string) => void;
      let bindingToken: object | undefined;
      let released = false;
      bridge = {
        ...mockBridge(),
        listSessions: vi
          .fn()
          .mockReturnValue([worktreeAttestation('worktree-session')]),
        loadSession: vi.fn(
          (
            _sessionId: string,
            _cwd: string,
            _options: unknown,
            token?: object,
          ) =>
            new Promise<string>((resolve) => {
              bindingToken = token;
              finishLoad = resolve;
            }),
        ),
        // Token-guarded like the real bridges: a mismatched expected
        // token releases nothing, so this stays green only when the
        // invalidation cleanup discards without a token.
        // 本物のブリッジと同様にトークンで保護している: 期待トークンが一致しなければ何も解放しないので、
        // このテストが通るのは無効化時の後始末がトークンなしで破棄する場合だけである。
        discardSession: vi.fn(async (_sessionId: string, expected?: object) => {
          if (expected !== undefined && expected !== bindingToken) return;
          released = true;
        }),
      } satisfies ChannelAgentBridge;
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);

      const restore = router.restoreSessions();
      await Promise.resolve();
      router.removeSession('ch', 'alice', 'chat1');
      finishLoad('worktree-session');

      await expect(restore).resolves.toEqual({ restored: 0, failed: 1 });
      expect(bridge.discardSession).toHaveBeenCalledWith('worktree-session');
      expect(released).toBe(true);
      expect(router.isSessionLive('worktree-session')).toBe(false);
      expect(router.getTarget('worktree-session')).toBeUndefined();
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({});
    });

    // 【補足】復元対象が superseded だった場合、置換セッションへリダイレクトしてルートを張り、復元用メタデータも置換先が引き継ぐことを検証。
    it('routes the replacement when the restored session was superseded', async () => {
      const { persistPath } = setup();
      bridge = {
        ...mockBridge(),
        listSessions: vi
          .fn()
          .mockReturnValue([worktreeAttestation('replacement-session')]),
        loadSession: vi.fn(async (sessionId: string) => {
          if (sessionId === 'worktree-session') {
            throw daemonHttpError('worktree_session_superseded', {
              replacementSessionId: 'replacement-session',
            });
          }
          return sessionId;
        }),
      } satisfies ChannelAgentBridge;
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);

      await expect(router.restoreSessions()).resolves.toEqual({
        restored: 1,
        failed: 0,
      });

      expect(router.getSession('ch', 'alice', 'chat1')).toBe(
        'replacement-session',
      );
      expect(router.getSessionCwd('replacement-session')).toBe(
        worktreeTaskPath,
      );

      // The replacement inherits the route's restore metadata.
      // 置換セッションはルートの復元用メタデータを引き継ぐ。
      router.activateManagedSession(
        'other-session',
        { channelName: 'ch', senderId: 'bob', chatId: 'chat2' },
        '/tmp',
      );
      const data = JSON.parse(readFileSync(persistPath, 'utf-8'));
      expect(data['ch:alice:chat1']).toEqual({
        sessionId: 'replacement-session',
        target,
        cwd: worktreeTaskPath,
        isolation: 'worktree',
        workspaceCwd: '/tmp',
      });
    });

    // 【補足】リダイレクトによる ID の変化が restoreSessions の完了時点で既に永続化されていることを検証（後の操作を待たない）。
    it('persists a superseded redirect before any later route change', async () => {
      const { persistPath } = setup();
      bridge = {
        ...mockBridge(),
        listSessions: vi
          .fn()
          .mockReturnValue([worktreeAttestation('replacement-session')]),
        loadSession: vi.fn(async (sessionId: string) => {
          if (sessionId === 'worktree-session') {
            throw daemonHttpError('worktree_session_superseded', {
              replacementSessionId: 'replacement-session',
            });
          }
          return sessionId;
        }),
      } satisfies ChannelAgentBridge;
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);

      await expect(router.restoreSessions()).resolves.toEqual({
        restored: 1,
        failed: 0,
      });

      // Read the file before any later activation rewrites it: the
      // redirect must already be durable.
      // 後の activate がファイルを書き換える前に読む: リダイレクト結果はその時点で既に永続化されていなければならない。
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({
        'ch:alice:chat1': {
          sessionId: 'replacement-session',
          target,
          cwd: worktreeTaskPath,
          isolation: 'worktree',
          workspaceCwd: '/tmp',
        },
      });
    });

    // 【補足】メタデータ導入前の形式（isolation / workspaceCwd なし）で保存されたルートも、次の管理 activate でメタデータ付きに更新されることを検証。
    // ルートとセッションが同じでもメタデータが変われば永続化し直す（activateManagedSession の metaChanged）。
    it('migrates a metadata-free route on the next managed activation', () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      // Pre-PR shape: a worktree-task route persisted without metadata.
      // この変更（PR）以前の形式: メタデータなしで永続化された worktree タスクのルート。
      writeFileSync(
        persistPath,
        JSON.stringify({
          'ch:alice:chat1': {
            sessionId: 'worktree-session',
            target,
            cwd: worktreeTaskPath,
          },
        }),
      );
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath, {
        recoveryMode: 'lazy',
      });
      expect(router.restoreRoutes()).toEqual({ restored: 1, dropped: 0 });

      // Same key, same session, first activation carrying metadata.
      // 同じキー・同じセッションで、初めてメタデータ付きの activate を行う。
      router.activateManagedSession(
        'worktree-session',
        target,
        worktreeTaskPath,
        { isolation: 'worktree', workspaceCwd: '/tmp' },
      );

      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({
        'ch:alice:chat1': {
          sessionId: 'worktree-session',
          target,
          cwd: worktreeTaskPath,
          isolation: 'worktree',
          workspaceCwd: '/tmp',
        },
      });
    });

    // 【補足】復元時の証明に失敗した worktree ルートは捨て、永続化ファイルからも消すことを検証。
    it('drops a worktree route whose managed restore fails attestation', async () => {
      const { persistPath } = setup();
      bridge = {
        ...mockBridge(),
        listSessions: vi.fn().mockReturnValue([]),
      } satisfies ChannelAgentBridge;
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);

      await expect(router.restoreSessions()).resolves.toEqual({
        restored: 0,
        failed: 1,
      });

      expect(router.getSession('ch', 'alice', 'chat1')).toBeUndefined();
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({});
    });

    // 【補足】isolation: 'worktree' なのに workspaceCwd が無いエントリは形式不正として、ロードを試みずに捨てることを検証（isPersistedEntry）。
    it('drops a worktree entry missing its workspace cwd as malformed', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      writeFileSync(
        persistPath,
        JSON.stringify({
          'ch:alice:chat1': {
            sessionId: 'worktree-session',
            target,
            cwd: worktreeTaskPath,
            isolation: 'worktree',
          },
        }),
      );
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);

      await expect(router.restoreSessions()).resolves.toEqual({
        restored: 0,
        failed: 0,
      });

      expect(bridge.loadSession).not.toHaveBeenCalled();
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({});
    });

    // 【補足】worktree メタデータ付きで activate するとルートと一緒に永続化され、forgetManagedSession で消えることを検証。
    it('persists worktree restore metadata with the route', () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);

      router.activateManagedSession(
        'worktree-session',
        target,
        worktreeTaskPath,
        { isolation: 'worktree', workspaceCwd: '/tmp' },
      );

      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({
        'ch:alice:chat1': {
          sessionId: 'worktree-session',
          target,
          cwd: worktreeTaskPath,
          isolation: 'worktree',
          workspaceCwd: '/tmp',
        },
      });

      router.forgetManagedSession('worktree-session');
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({});
    });

    // 【補足】removeSessionId でもメタデータを含めてエントリが消えることを検証。
    it('clears restore metadata when the session is removed by id', () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'sessions.json');
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);

      router.activateManagedSession(
        'worktree-session',
        target,
        worktreeTaskPath,
        { isolation: 'worktree', workspaceCwd: '/tmp' },
      );
      expect(router.removeSessionId('worktree-session')).toBe(true);

      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({});
    });

    // 【補足】worktree の管理セッションを workspaceCwd なしで activate しようとすると例外になることを検証。
    it('requires a workspace cwd for worktree managed sessions', () => {
      const router = new SessionRouter(bridge, '/tmp', 'user');

      expect(() =>
        router.activateManagedSession(
          'worktree-session',
          target,
          worktreeTaskPath,
          { isolation: 'worktree', workspaceCwd: '' },
        ),
      ).toThrow('workspace cwd');
    });

    // 【補足】lazy 復旧（restoreRoutes: ロードせずに対応表だけ読み戻す）でも worktree メタデータが復元され、後の永続化で保たれることを検証。
    it('rehydrates worktree metadata in lazy route restore', () => {
      const { persistPath } = setup();
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath, {
        recoveryMode: 'lazy',
      });

      expect(router.restoreRoutes()).toEqual({ restored: 1, dropped: 0 });

      // A later persist keeps the rehydrated metadata on the route.
      // 後の永続化でも、読み戻したメタデータはルート上に保持される。
      router.activateManagedSession(
        'other-session',
        { channelName: 'ch', senderId: 'bob', chatId: 'chat2' },
        '/tmp',
      );
      const data = JSON.parse(readFileSync(persistPath, 'utf-8'));
      expect(data['ch:alice:chat1']).toEqual({
        sessionId: 'worktree-session',
        target,
        cwd: worktreeTaskPath,
        isolation: 'worktree',
        workspaceCwd: '/tmp',
      });
    });
  });

  // 【補足】ルート永続化ファイルの安全性（破損時の隔離・不正エントリの除外・原子的書き込みと権限）の検証。
  describe('persistence safety', () => {
    // 【補足】JSON として壊れたファイルは routes.json.corrupt-<時刻> にリネームして隔離し、ルート 0 件で起動することを検証（調査用に残しつつ起動は止めない）。
    it('quarantines invalid JSON and starts with no routes', () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      writeFileSync(persistPath, '{bad');
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath, {
        recoveryMode: 'lazy',
      });

      expect(router.restoreRoutes()).toEqual({ restored: 0, dropped: 0 });
      expect(existsSync(persistPath)).toBe(false);
      expect(
        readdirSync(dir).some((name) =>
          name.startsWith('routes.json.corrupt-'),
        ),
      ).toBe(true);
    });

    // 【補足】一部のエントリだけ不正な場合はそれだけを捨て（dropped: 1）、正しいエントリは復元し、ファイルも不正分を除いて書き直すことを検証。
    it('drops malformed entries but keeps valid siblings', () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      writeFileSync(
        persistPath,
        JSON.stringify({
          'ch:alice:chat1': {
            sessionId: 'valid-session',
            target: {
              channelName: 'ch',
              senderId: 'alice',
              chatId: 'chat1',
            },
            cwd: '/tmp',
          },
          broken: { sessionId: 42 },
        }),
      );
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath, {
        recoveryMode: 'lazy',
      });

      expect(router.restoreRoutes()).toEqual({ restored: 1, dropped: 1 });
      expect(router.getSession('ch', 'alice', 'chat1')).toBe('valid-session');
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({
        'ch:alice:chat1': expect.objectContaining({
          sessionId: 'valid-session',
        }),
      });
    });

    // 【補足】永続化は同じディレクトリの一時ファイル（.tmp）へ書いてから rename で置き換える原子的書き込みで行い、一時ファイルが残らず、
    // ディレクトリ 0o700・ファイル 0o600 になることを検証。同一ディレクトリなのは rename が同じファイルシステム内でのみ原子的なため。
    it('persists through a same-directory temporary file and rename', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);

      await router.resolve('ch', 'alice', 'chat1');

      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({
        'ch:alice:chat1': expect.objectContaining({ sessionId: 'session-1' }),
      });
      expect(mockRenameSync).toHaveBeenCalledWith(
        expect.stringMatching(/\.tmp$/),
        persistPath,
      );
      expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual(
        [],
      );
      if (process.platform !== 'win32') {
        expect(statSync(dir).mode & 0o777).toBe(0o700);
        expect(statSync(persistPath).mode & 0o777).toBe(0o600);
      }
    });
  });

  // 【補足】getAll()（クラッシュ復旧などのために全ルートを列挙する）の検証。
  describe('getAll', () => {
    it('returns all session entries', async () => {
      const router = new SessionRouter(bridge, '/tmp');
      await router.resolve('ch', 'alice', 'chat1');
      await router.resolve('ch', 'bob', 'chat2');
      const all = router.getAll();
      expect(all).toHaveLength(2);
      expect(all.map((e) => e.target.senderId).sort()).toEqual([
        'alice',
        'bob',
      ]);
    });

    // 【補足】ルートが無ければ空配列を返すことを検証。
    it('returns empty array when no sessions', () => {
      const router = new SessionRouter(bridge, '/tmp');
      expect(router.getAll()).toEqual([]);
    });
  });

  // 【補足】clearAll()（正常終了時にメモリ上の状態を消し、永続化ファイルも削除する）の検証。
  describe('clearAll', () => {
    it('clears all in-memory state', async () => {
      const router = new SessionRouter(bridge, '/tmp');
      await router.resolve('ch', 'alice', 'chat1');
      router.clearAll();
      expect(router.hasSession('ch', 'alice', 'chat1')).toBe(false);
      expect(router.getAll()).toEqual([]);
    });
  });

  // 【補足】setBridge()（クラッシュ復旧後にブリッジのインスタンスを差し替える）の検証。以後の新規作成は新しいブリッジで行われる。
  describe('setBridge', () => {
    it('replaces the bridge instance', async () => {
      const router = new SessionRouter(bridge, '/tmp');
      const newBridge = mockBridge();
      router.setBridge(newBridge);
      await router.resolve('ch', 'alice', 'chat1');
      expect(newBridge.newSession).toHaveBeenCalled();
      expect(bridge.newSession).not.toHaveBeenCalled();
    });
  });

  // 【補足】lazy 復旧（recoveryMode: 'lazy'）の検証。起動時は restoreRoutes() で対応表だけを読み戻し、デーモンのセッションはロードしない
  // （休止＝dormant 状態）。メッセージが来て resolve されたときに初めて loadSession し、失敗したら新規作成で置き換える。
  // デーモンの同時生存セッション数の上限を超える数のルートがあっても起動時に一斉ロードしないための方式。
  // また、ロード/作成の途中でルートが削除・破棄された場合の「無効化（invalidation）」と、遅れて届いたセッションの後始末を重点的に検証する。
  describe('lazy recovery', () => {
    // 【補足】eager モードのルーターで restoreRoutes() を呼ぶと例外になることを検証（モードの取り違え防止）。
    it('rejects route restoration outside lazy recovery mode', () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      writePersistedSession(persistPath, 'ch:alice:chat1');
      const router = new SessionRouter(bridge, '/tmp', 'user', persistPath);

      expect(() => router.restoreRoutes()).toThrow(
        'restoreRoutes requires lazy recovery mode',
      );
    });

    // 【補足】lazy モードのルーターを作るヘルパー。ブリッジを差し替えたいテストは第 2 引数で渡す。
    function createLazyRouter(persistPath: string, customBridge = bridge) {
      return new SessionRouter(customBridge, '/tmp', 'user', persistPath, {
        recoveryMode: 'lazy',
      });
    }

    // 【補足】restoreRoutes() は対応表を復元するだけで loadSession を呼ばないことを検証。
    it('restores route metadata without loading daemon sessions', () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      writePersistedSession(persistPath, 'ch:alice:chat1');
      const router = createLazyRouter(persistPath);

      expect(router.restoreRoutes()).toEqual({ restored: 1, dropped: 0 });
      expect(bridge.loadSession).not.toHaveBeenCalled();
      expect(router.getSession('ch', 'alice', 'chat1')).toBe('old-session');
    });

    // 【補足】休止ルートは最初の resolve で 1 回だけロードされ、以後は生存中のバインドを再利用することを検証。
    it('loads a dormant route once and then reuses the live binding', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      writePersistedSession(persistPath, 'ch:alice:chat1');
      const router = createLazyRouter(persistPath);
      router.restoreRoutes();

      await expect(router.resolve('ch', 'alice', 'chat1')).resolves.toBe(
        'old-session',
      );
      await expect(router.resolve('ch', 'alice', 'chat1')).resolves.toBe(
        'old-session',
      );
      expect(bridge.loadSession).toHaveBeenCalledTimes(1);
      expect(bridge.newSession).not.toHaveBeenCalled();
    });

    // 【補足】同じ休止ルートへの同時 resolve は 1 回のロードにまとめられることを検証。
    it('coalesces concurrent loads for one dormant route', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      writePersistedSession(persistPath, 'ch:alice:chat1');
      let finishLoad!: (value: string) => void;
      const lazyBridge = {
        ...mockBridge(),
        loadSession: vi.fn(
          () =>
            new Promise<string>((resolve) => {
              finishLoad = resolve;
            }),
        ),
      } satisfies ChannelAgentBridge;
      const router = createLazyRouter(persistPath, lazyBridge);
      router.restoreRoutes();

      const first = router.resolve('ch', 'alice', 'chat1');
      const second = router.resolve('ch', 'alice', 'chat1');
      await Promise.resolve();
      finishLoad('old-session');

      await expect(Promise.all([first, second])).resolves.toEqual([
        'old-session',
        'old-session',
      ]);
      expect(lazyBridge.loadSession).toHaveBeenCalledTimes(1);
    });

    // 【補足】実際の DaemonChannelBridge を使い、新規作成中にルートが削除されたら、遅れて完成したデーモンクライアントを detach で手放し
    // （cancel はしない＝セッション自体は止めない）、sessionDied も発火せず、ブリッジに何も残らないことを検証。二重 discard でも detach は 1 回だけ。
    it('discards a daemon client created after an absent route is cleared', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      const detach = vi.fn().mockResolvedValue(undefined);
      const session = daemonSession('late-session', detach);
      let finishFactory!: (session: DaemonChannelSessionClient) => void;
      const daemonBridge = new DaemonChannelBridge({
        cwd: '/tmp',
        sessionFactory: vi.fn(
          () =>
            new Promise<DaemonChannelSessionClient>((resolve) => {
              finishFactory = resolve;
            }),
        ),
      });
      const sessionDied = vi.fn();
      daemonBridge.on('sessionDied', sessionDied);
      await daemonBridge.start();
      const router = createLazyRouter(persistPath, daemonBridge);

      const resolving = router.resolve('ch', 'alice', 'chat1');
      await Promise.resolve();
      router.removeSession('ch', 'alice', 'chat1');
      finishFactory(session);

      await expect(resolving).rejects.toThrow('invalidated');
      expect(daemonBridge.listSessions()).toEqual([]);
      expect(detach).toHaveBeenCalledOnce();
      expect(session.cancel).not.toHaveBeenCalled();
      expect(sessionDied).not.toHaveBeenCalled();
      await daemonBridge.discardSession('late-session');
      expect(detach).toHaveBeenCalledOnce();
    });

    // 【補足】休止ルートのロード中にルートが削除された場合も、遅れて届いたクライアントを破棄することを検証（この経路では cancel が呼ばれる）。
    it('discards a loaded daemon client after its dormant route is cleared', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      writePersistedSession(persistPath, 'ch:alice:chat1');
      const session = daemonSession('old-session');
      let finishFactory!: (session: DaemonChannelSessionClient) => void;
      const daemonBridge = new DaemonChannelBridge({
        cwd: '/tmp',
        sessionFactory: vi.fn(
          () =>
            new Promise<DaemonChannelSessionClient>((resolve) => {
              finishFactory = resolve;
            }),
        ),
      });
      await daemonBridge.start();
      const router = createLazyRouter(persistPath, daemonBridge);
      router.restoreRoutes();

      const resolving = router.resolve('ch', 'alice', 'chat1');
      await Promise.resolve();
      router.removeSession('ch', 'alice', 'chat1');
      finishFactory(session);

      await expect(resolving).rejects.toThrow('invalidated');
      expect(daemonBridge.listSessions()).toEqual([]);
      expect(session.cancel).toHaveBeenCalledOnce();
    });

    // 【補足】ロード失敗後の代替作成中に無効化され、その後始末の detach が失敗した場合は cancel にフォールバックすることを検証。
    it('falls back to cancel when detach fails for an invalidated replacement', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      writePersistedSession(persistPath, 'ch:alice:chat1');
      const detach = vi.fn().mockRejectedValue(new Error('detach failed'));
      const session = daemonSession('replacement-session', detach);
      let finishFactory!: (session: DaemonChannelSessionClient) => void;
      const factory = vi
        .fn()
        .mockRejectedValueOnce(new Error('gone'))
        .mockImplementationOnce(
          () =>
            new Promise<DaemonChannelSessionClient>((resolve) => {
              finishFactory = resolve;
            }),
        );
      const daemonBridge = new DaemonChannelBridge({
        cwd: '/tmp',
        sessionFactory: factory,
      });
      await daemonBridge.start();
      const router = createLazyRouter(persistPath, daemonBridge);
      router.restoreRoutes();

      const resolving = router.resolve('ch', 'alice', 'chat1');
      await vi.waitFor(() => expect(factory).toHaveBeenCalledTimes(2));
      router.removeSession('ch', 'alice', 'chat1');
      finishFactory(session);

      await expect(resolving).rejects.toThrow('invalidated');
      expect(daemonBridge.listSessions()).toEqual([]);
      expect(detach).toHaveBeenCalledOnce();
      expect(session.cancel).toHaveBeenCalledOnce();
    });

    // 【補足】別ルートが同じ ID のセッションを使っている場合、無効化されたルートの後始末で他ルートのバインドまで破棄しないことを検証
    // （操作ごとのバインドトークンで所有者を区別する）。
    it('does not discard a same-id binding owned by another in-flight route', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      const firstSession = daemonSession('shared-session');
      const secondDetach = vi.fn().mockResolvedValue(undefined);
      const secondSession = daemonSession('shared-session', secondDetach);
      const finishFactories: Array<
        (session: DaemonChannelSessionClient) => void
      > = [];
      const daemonBridge = new DaemonChannelBridge({
        cwd: '/tmp',
        sessionFactory: vi.fn(
          () =>
            new Promise<DaemonChannelSessionClient>((resolve) => {
              finishFactories.push(resolve);
            }),
        ),
      });
      await daemonBridge.start();
      const router = createLazyRouter(persistPath, daemonBridge);

      const first = router.resolve('ch', 'alice', 'chat1');
      const second = router.resolve('ch', 'bob', 'chat2');
      await drainMicrotasks();
      expect(finishFactories).toHaveLength(2);
      router.removeSession('ch', 'alice', 'chat1');
      finishFactories[0]!(firstSession);
      finishFactories[1]!(secondSession);

      await expect(first).rejects.toThrow('invalidated');
      await expect(second).resolves.toBe('shared-session');
      expect(router.getSession('ch', 'bob', 'chat2')).toBe('shared-session');
      expect(daemonBridge.listSessions()).toEqual([
        {
          sessionId: 'shared-session',
          workspaceCwd: '/tmp',
          hasActivePrompt: false,
        },
      ]);
      expect(secondDetach).not.toHaveBeenCalled();

      daemonBridge.stop();
    });

    // 【補足】後始末の detach / cancel が永久に終わらなくても、無効化された resolve は待たずに即座に失敗を返すことを検証
    // （後始末は投げっぱなし＝fire-and-forget で、呼び出し元を巻き込まない）。
    it.each(['detach', 'cancel'] as const)(
      'does not wait for a hanging %s while rejecting invalidated creation',
      async (cleanup) => {
        const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
        tempDirs.push(dir);
        const persistPath = join(dir, 'routes.json');
        const neverSettles = vi.fn(() => new Promise<void>(() => undefined));
        const session = daemonSession(
          'late-session',
          cleanup === 'detach' ? neverSettles : undefined,
        );
        if (cleanup === 'cancel') {
          session.cancel = neverSettles;
        }
        let finishFactory!: (session: DaemonChannelSessionClient) => void;
        const daemonBridge = new DaemonChannelBridge({
          cwd: '/tmp',
          sessionFactory: vi.fn(
            () =>
              new Promise<DaemonChannelSessionClient>((resolve) => {
                finishFactory = resolve;
              }),
          ),
        });
        await daemonBridge.start();
        const router = createLazyRouter(persistPath, daemonBridge);

        let rejection: unknown;
        const resolving = router.resolve('ch', 'alice', 'chat1');
        void resolving.catch((error: unknown) => {
          rejection = error;
        });
        await drainMicrotasks();
        router.removeSession('ch', 'alice', 'chat1');
        finishFactory(session);
        await drainMicrotasks();

        expect(rejection).toEqual(
          expect.objectContaining({
            message: 'Session route operation was invalidated',
          }),
        );
        expect(neverSettles).toHaveBeenCalledOnce();
        expect(daemonBridge.listSessions()).toEqual([]);
      },
    );

    // 【補足】無関係な別ルートの作成が固まっていても、無効化された 2 ルートのバインドはきちんと破棄されることを検証。
    it('discards invalidated bindings despite an unrelated hung operation', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      const finishFactories: Array<
        (session: DaemonChannelSessionClient) => void
      > = [];
      const factory = vi.fn(() => {
        if (factory.mock.calls.length === 1) {
          return new Promise<DaemonChannelSessionClient>(() => undefined);
        }
        return new Promise<DaemonChannelSessionClient>((resolve) => {
          finishFactories.push(resolve);
        });
      });
      const daemonBridge = new DaemonChannelBridge({
        cwd: '/tmp',
        sessionFactory: factory,
      });
      await daemonBridge.start();
      const router = createLazyRouter(persistPath, daemonBridge);

      const hung = router.resolve('ch', 'hung', 'hung-chat');
      void hung.catch(() => undefined);
      const first = router.resolve('ch', 'alice', 'chat1');
      const second = router.resolve('ch', 'bob', 'chat2');
      await drainMicrotasks();
      expect(factory).toHaveBeenCalledTimes(3);
      expect(finishFactories).toHaveLength(2);
      router.removeSession('ch', 'alice', 'chat1');
      router.removeSession('ch', 'bob', 'chat2');
      finishFactories[0]!(daemonSession('late-alice'));
      finishFactories[1]!(daemonSession('late-bob'));

      await expect(first).rejects.toThrow('invalidated');
      await expect(second).rejects.toThrow('invalidated');
      await drainMicrotasks();
      expect(daemonBridge.listSessions()).toEqual([]);

      router.dispose();
      expect(daemonBridge.listSessions()).toEqual([]);
    });

    // 【補足】休止ルートのロード中に removeSession / removeSessionId でルートが消された場合、ロード結果を採用せず 'invalidated' で失敗し、
    // 永続化ファイルも空になることを検証。
    it.each(['removeSession', 'removeSessionId'] as const)(
      'rejects a dormant load invalidated by %s',
      async (removal) => {
        const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
        tempDirs.push(dir);
        const persistPath = join(dir, 'routes.json');
        writePersistedSession(persistPath, 'ch:alice:chat1');
        let finishLoad!: (value: string) => void;
        const lazyBridge = {
          ...mockBridge(),
          loadSession: vi.fn(
            () =>
              new Promise<string>((resolve) => {
                finishLoad = resolve;
              }),
          ),
        } satisfies ChannelAgentBridge;
        const router = createLazyRouter(persistPath, lazyBridge);
        router.restoreRoutes();

        const resolving = router.resolve('ch', 'alice', 'chat1');
        await Promise.resolve();
        if (removal === 'removeSession') {
          router.removeSession('ch', 'alice', 'chat1');
        } else {
          router.removeSessionId('old-session');
        }
        finishLoad('old-session');

        await expect(resolving).rejects.toThrow('invalidated');
        expect(router.getSession('ch', 'alice', 'chat1')).toBeUndefined();
        expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({});
      },
    );

    // 【補足】ロード失敗後の代替セッション作成中にルートが削除された場合、完成した代替セッションを登録しないことを検証。
    it('does not install a replacement created after route removal', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      writePersistedSession(persistPath, 'ch:alice:chat1');
      let finishCreation!: (value: string) => void;
      const lazyBridge = {
        ...mockBridge(),
        loadSession: vi.fn().mockRejectedValue(new Error('gone')),
        newSession: vi.fn(
          () =>
            new Promise<string>((resolve) => {
              finishCreation = resolve;
            }),
        ),
      } satisfies ChannelAgentBridge;
      const router = createLazyRouter(persistPath, lazyBridge);
      router.restoreRoutes();

      const resolving = router.resolve('ch', 'alice', 'chat1');
      await vi.waitFor(() => expect(lazyBridge.newSession).toHaveBeenCalled());
      router.removeSession('ch', 'alice', 'chat1');
      finishCreation('replacement-session');

      await expect(resolving).rejects.toThrow('invalidated');
      expect(router.getSession('ch', 'alice', 'chat1')).toBeUndefined();
      expect(router.getTarget('replacement-session')).toBeUndefined();
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({});
    });

    // 【補足】共有中の復旧操作が無効化された後にロードが失敗しても、待機していた 2 つの resolve はどちらも再試行（代替作成）せず失敗することを検証。
    it('does not retry an invalidated shared recovery operation', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      writePersistedSession(persistPath, 'ch:alice:chat1');
      let failLoad!: (error: Error) => void;
      const lazyBridge = {
        ...mockBridge(),
        loadSession: vi.fn(
          () =>
            new Promise<string>((_resolve, reject) => {
              failLoad = reject;
            }),
        ),
        newSession: vi.fn().mockResolvedValue('replacement-session'),
      } satisfies ChannelAgentBridge;
      const router = createLazyRouter(persistPath, lazyBridge);
      router.restoreRoutes();

      const first = router.resolve('ch', 'alice', 'chat1');
      const second = router.resolve('ch', 'alice', 'chat1');
      await Promise.resolve();
      router.removeSession('ch', 'alice', 'chat1');
      failLoad(new Error('gone'));

      await expect(first).rejects.toThrow('invalidated');
      await expect(second).rejects.toThrow('invalidated');
      expect(lazyBridge.loadSession).toHaveBeenCalledTimes(1);
      expect(lazyBridge.newSession).not.toHaveBeenCalled();
      expect(router.getSession('ch', 'alice', 'chat1')).toBeUndefined();
    });

    // 【補足】まだ存在しないルートの新規作成中に removeSession が呼ばれた場合（削除対象 0 件でも作成中操作は無効化される）、
    // 遅れて完成したセッションを登録せず、永続化ファイルも作らないことを検証。
    it('does not install an absent route created after its removal', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      let finishCreation!: (value: string) => void;
      const lazyBridge = {
        ...mockBridge(),
        newSession: vi.fn(
          () =>
            new Promise<string>((resolve) => {
              finishCreation = resolve;
            }),
        ),
      } satisfies ChannelAgentBridge;
      const router = createLazyRouter(persistPath, lazyBridge);

      const resolving = router.resolve('ch', 'alice', 'chat1');
      await Promise.resolve();
      expect(router.removeSession('ch', 'alice', 'chat1')).toEqual([]);
      finishCreation('late-session');

      await expect(resolving).rejects.toThrow('invalidated');
      expect(router.getSession('ch', 'alice', 'chat1')).toBeUndefined();
      expect(router.getTarget('late-session')).toBeUndefined();
      expect(existsSync(persistPath)).toBe(false);
    });

    // 【補足】ロード/作成の完了前にルーター全体が dispose() された場合、遅れて届いた結果を採用しないことを検証（ライフサイクル世代の不一致で検知）。
    it.each(['dormant load', 'absent creation'] as const)(
      'rejects a late %s after disposal',
      async (operation) => {
        const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
        tempDirs.push(dir);
        const persistPath = join(dir, 'routes.json');
        let finish!: (value: string) => void;
        const lazyBridge = {
          ...mockBridge(),
          loadSession: vi.fn(
            () =>
              new Promise<string>((resolve) => {
                finish = resolve;
              }),
          ),
          newSession: vi.fn(
            () =>
              new Promise<string>((resolve) => {
                finish = resolve;
              }),
          ),
        } satisfies ChannelAgentBridge;
        const router = createLazyRouter(persistPath, lazyBridge);
        if (operation === 'dormant load') {
          writePersistedSession(persistPath, 'ch:alice:chat1');
          router.restoreRoutes();
        }

        const resolving = router.resolve('ch', 'alice', 'chat1');
        await Promise.resolve();
        router.dispose();
        finish(operation === 'dormant load' ? 'old-session' : 'late-session');

        await expect(resolving).rejects.toThrow('invalidated');
        expect(router.getSession('ch', 'alice', 'chat1')).toBeUndefined();
        expect(router.getAll()).toEqual([]);
      },
    );

    // 【補足】休止ルートのロードが失敗したら新規セッションで置き換え、その新規作成にも sourceId が付き、永続化も置換後の ID になることを検証。
    it('replaces a route only after fallback creation succeeds', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      writePersistedSession(persistPath, 'ch:alice:chat1');
      const lazyBridge = {
        ...mockBridge(),
        loadSession: vi.fn().mockRejectedValue(new Error('gone')),
        newSession: vi.fn().mockResolvedValue('replacement-session'),
      } satisfies ChannelAgentBridge;
      const router = createLazyRouter(persistPath, lazyBridge);
      router.restoreRoutes();

      await expect(router.resolve('ch', 'alice', 'chat1')).resolves.toBe(
        'replacement-session',
      );
      // Load-failure replacement also stamps the channel name as sourceId.
      // ロード失敗時の置換作成でも、チャネル名が sourceId として付与される。
      expect(lazyBridge.newSession).toHaveBeenCalledWith(
        '/tmp',
        { sourceId: 'ch' },
        expect.any(Object),
      );
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({
        'ch:alice:chat1': expect.objectContaining({
          sessionId: 'replacement-session',
        }),
      });
    });

    // 【補足】ロードも代替作成も失敗した場合は休止ルートを消さずに残し（一時的な障害で履歴を失わないため）、作成側のエラーを返すことを検証。
    it('retains the dormant route when load and fallback creation both fail', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      writePersistedSession(persistPath, 'ch:alice:chat1');
      const lazyBridge = {
        ...mockBridge(),
        loadSession: vi.fn().mockRejectedValue(new Error('temporarily gone')),
        newSession: vi.fn().mockRejectedValue(new Error('at capacity')),
      } satisfies ChannelAgentBridge;
      const router = createLazyRouter(persistPath, lazyBridge);
      router.restoreRoutes();

      await expect(router.resolve('ch', 'alice', 'chat1')).rejects.toThrow(
        'at capacity',
      );
      expect(router.getSession('ch', 'alice', 'chat1')).toBe('old-session');
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({
        'ch:alice:chat1': expect.objectContaining({ sessionId: 'old-session' }),
      });
    });

    // 【補足】lazy モードではセッションの死亡通知でルートを消さずに休止状態へ戻し、次の resolve で再ロードすることを検証。
    it('marks a dead lazy session dormant and reloads it on next resolve', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      writePersistedSession(persistPath, 'ch:alice:chat1');
      const router = createLazyRouter(persistPath);
      router.restoreRoutes();
      await router.resolve('ch', 'alice', 'chat1');

      expect(router.handleSessionDied('old-session')).toBe(true);
      expect(router.hasSession('ch', 'alice', 'chat1')).toBe(true);
      await router.resolve('ch', 'alice', 'chat1');

      expect(bridge.loadSession).toHaveBeenCalledTimes(2);
    });

    // 【補足】25 件のルートを restoreRoutes しても loadSession は呼ばれないことを検証（デーモンの同時生存セッション上限を超えて一斉ロードしない）。
    it('does not eagerly load route counts above the daemon live-session cap', () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      const entries = Object.fromEntries(
        Array.from({ length: 25 }, (_, index) => [
          `ch:user-${index}:chat-${index}`,
          {
            sessionId: `old-${index}`,
            target: {
              channelName: 'ch',
              senderId: `user-${index}`,
              chatId: `chat-${index}`,
            },
            cwd: '/tmp',
          },
        ]),
      );
      writeFileSync(persistPath, JSON.stringify(entries));
      const router = createLazyRouter(persistPath);

      expect(router.restoreRoutes()).toEqual({ restored: 25, dropped: 0 });
      expect(bridge.loadSession).not.toHaveBeenCalled();
    });

    // 【補足】休止ルートを削除するとファイルからも消え、次の resolve はロードせず新規作成になることを検証。
    it('clears a dormant route destructively', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-router-'));
      tempDirs.push(dir);
      const persistPath = join(dir, 'routes.json');
      writePersistedSession(persistPath, 'ch:alice:chat1');
      const router = createLazyRouter(persistPath);
      router.restoreRoutes();

      expect(router.removeSession('ch', 'alice', 'chat1')).toEqual([
        'old-session',
      ]);
      expect(JSON.parse(readFileSync(persistPath, 'utf-8'))).toEqual({});
      await expect(router.resolve('ch', 'alice', 'chat1')).resolves.toBe(
        'session-1',
      );
      expect(bridge.loadSession).not.toHaveBeenCalled();
    });

    // 【補足】既定（eager）モードでは死亡通知でルートそのものを削除する従来の挙動のままであることを検証。
    it('keeps eager session-death behavior as the default', async () => {
      const router = new SessionRouter(bridge, '/tmp');
      const sessionId = await router.resolve('ch', 'alice', 'chat1');

      expect(router.handleSessionDied(sessionId)).toBe(true);
      expect(router.hasSession('ch', 'alice', 'chat1')).toBe(false);
    });
  });
});

// 【補足】デーモンの HTTP エラー解析ヘルパー（readDaemonHttpErrorCode / readSupersededReplacementId）の検証。
// どちらも name === 'DaemonHttpError' かつ status === 409 のエラーを形で判定し、cause チェーンを最大 5 段まで辿る。
describe('daemon error helpers', () => {
  // 【補足】409 エラーの body.code を取り出す関数の検証。
  describe('readDaemonHttpErrorCode', () => {
    // 【補足】DaemonHttpError の形をしたエラーから code を読めることを検証。
    it('reads the code from a DaemonHttpError-shaped error', () => {
      expect(
        readDaemonHttpErrorCode(daemonHttpError('worktree_reset_active')),
      ).toBe('worktree_reset_active');
    });

    // 【補足】2 段の cause に包まれていても code を読めることを検証。
    it('reads the code through a cause chain', () => {
      const error = new Error('outer', {
        cause: new Error('middle', {
          cause: daemonHttpError('worktree_reset_interrupted'),
        }),
      });

      expect(readDaemonHttpErrorCode(error)).toBe('worktree_reset_interrupted');
    });

    // 【補足】undefined・null・文字列・普通の Error・name 違い・status 違い・空の code などは undefined を返すことを検証。
    it('returns undefined for non-matching shapes', () => {
      expect(readDaemonHttpErrorCode(undefined)).toBeUndefined();
      expect(readDaemonHttpErrorCode(null)).toBeUndefined();
      expect(readDaemonHttpErrorCode('worktree_reset_active')).toBeUndefined();
      expect(readDaemonHttpErrorCode(new Error('plain'))).toBeUndefined();
      // Wrong name or status, and non-object or empty codes, do not match.
      // name や status が違うもの、オブジェクトでない/空の code は一致しない。
      expect(
        readDaemonHttpErrorCode(
          Object.assign(new Error('x'), {
            status: 409,
            body: { code: 'worktree_reset_active' },
          }),
        ),
      ).toBeUndefined();
      expect(
        readDaemonHttpErrorCode(
          Object.assign(new Error('x'), {
            name: 'DaemonHttpError',
            status: 500,
            body: { code: 'worktree_reset_active' },
          }),
        ),
      ).toBeUndefined();
      expect(
        readDaemonHttpErrorCode(
          Object.assign(new Error('x'), {
            name: 'DaemonHttpError',
            status: 409,
            body: { code: '' },
          }),
        ),
      ).toBeUndefined();
      expect(
        readDaemonHttpErrorCode(
          Object.assign(new Error('x'), {
            name: 'DaemonHttpError',
            status: 409,
            body: ['worktree_reset_active'],
          }),
        ),
      ).toBeUndefined();
    });

    // 【補足】cause チェーンが 5 段を超えて深い（ここでは 8 段）場合は探索を打ち切り undefined を返すことを検証（循環参照や異常に深い連鎖への備え）。
    it('bounds the cause-chain walk', () => {
      let error: Error = daemonHttpError('worktree_reset_active');
      for (let depth = 0; depth < 8; depth++) {
        error = new Error(`wrap-${depth}`, { cause: error });
      }

      expect(readDaemonHttpErrorCode(error)).toBeUndefined();
    });
  });

  // 【補足】409 worktree_session_superseded エラーから置換先セッション ID を取り出す関数の検証。
  describe('readSupersededReplacementId', () => {
    // 【補足】superseded エラーから replacementSessionId を読めることを検証。
    it('reads the replacement id from a superseded conflict', () => {
      expect(
        readSupersededReplacementId(
          daemonHttpError('worktree_session_superseded', {
            replacementSessionId: 'replacement-session',
          }),
        ),
      ).toBe('replacement-session');
    });

    // 【補足】cause に包まれていても置換先 ID を読めることを検証。
    it('reads the replacement id through a cause chain', () => {
      const error = new Error('outer', {
        cause: daemonHttpError('worktree_session_superseded', {
          replacementSessionId: 'replacement-session',
        }),
      });

      expect(readSupersededReplacementId(error)).toBe('replacement-session');
    });

    // 【補足】別のエラーコード、置換先 ID なし・空文字、普通の Error では undefined を返すことを検証。
    it('returns undefined for other codes or a missing replacement id', () => {
      expect(
        readSupersededReplacementId(daemonHttpError('worktree_reset_active')),
      ).toBeUndefined();
      expect(
        readSupersededReplacementId(
          daemonHttpError('worktree_session_superseded'),
        ),
      ).toBeUndefined();
      expect(
        readSupersededReplacementId(
          daemonHttpError('worktree_session_superseded', {
            replacementSessionId: '',
          }),
        ),
      ).toBeUndefined();
      expect(readSupersededReplacementId(new Error('plain'))).toBeUndefined();
    });
  });
});

// 【補足】セッションのローテーション（会話が長くなりすぎたセッションを引退させ、新しいセッションに切り替える）の検証。
// setChannelRotation() でチャネルごとに maxTurns（ターン数上限）/ maxAgeHours（経過時間上限）を設定すると、resolve 時に上限到達を判定し、
// 引退するセッションはリスナーへ通知・discardSession で解放したうえで、そのルートに新規セッションを作る。
// 処理中のターン（routing lease）や活動中チェッカーが true の間は引退させない。カウントは永続化され再起動後も引き継がれる。
describe('session rotation', () => {
  let bridge: ChannelAgentBridge;
  let tempDirs: string[];

  beforeEach(() => {
    sessionCounter = 0;
    bridge = mockBridge();
    tempDirs = [];
  });

  afterEach(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  // 【補足】上限（2 ターン）に達したルートだけが新しいセッションに切り替わり、別スレッドのルートは影響を受けないこと、
  // 引退したセッションがリスナーに通知され破棄されることを検証。
  it('rotates only the route that reached its message bound', async () => {
    const discardSession = vi.fn().mockResolvedValue(undefined);
    const router = new SessionRouter(
      { ...bridge, discardSession },
      '/tmp',
      'thread',
    );
    router.setChannelRotation('ch', { maxTurns: 2 });
    const retired = vi.fn();
    router.setRotationListener('ch', retired);

    const first = await router.resolve('ch', 'alice', 'chat', 'thread-a');
    const sibling = await router.resolve('ch', 'bob', 'chat', 'thread-b');
    expect(await router.resolve('ch', 'alice', 'chat', 'thread-a')).toBe(first);
    const replacement = await router.resolve('ch', 'alice', 'chat', 'thread-a');

    expect(replacement).not.toBe(first);
    expect(await router.resolve('ch', 'bob', 'chat', 'thread-b')).toBe(sibling);
    expect(retired).toHaveBeenCalledWith(
      first,
      expect.objectContaining({ threadId: 'thread-a' }),
    );
    expect(discardSession).toHaveBeenCalledWith(first);
  });

  // 【補足】ローテーション時は旧セッションの破棄（discardSession）が終わってから新規作成し、その間に来た同時メッセージも
  // 同じ新しいセッションを共有することを検証（旧セッションとの二重稼働を避ける）。
  it('releases the old bridge session before creating one for concurrent messages', async () => {
    let releaseDiscard!: () => void;
    const discardPending = new Promise<void>((resolve) => {
      releaseDiscard = resolve;
    });
    const discardSession = vi.fn(() => discardPending);
    const rotationBridge = { ...bridge, discardSession };
    const router = new SessionRouter(rotationBridge, '/tmp', 'thread');
    router.setChannelRotation('ch', { maxTurns: 1 });
    const first = await router.resolve('ch', 'alice', 'chat', 'thread');

    const second = router.resolve('ch', 'alice', 'chat', 'thread');
    const concurrent = router.resolve('ch', 'alice', 'chat', 'thread');
    await vi.waitFor(() => expect(discardSession).toHaveBeenCalledWith(first));
    expect(rotationBridge.newSession).toHaveBeenCalledTimes(1);

    releaseDiscard();
    const next = await second;
    expect(await concurrent).toBe(next);
    expect(next).not.toBe(first);
    expect(rotationBridge.newSession).toHaveBeenCalledTimes(2);
  });

  // 【補足】holdForTurn で取得したルーティングリース（処理中のターン）と、活動中チェッカー（キュー待ちのターン）がある間は
  // 上限に達していても引退させず、両方が解消してから切り替えることを検証。
  it('waits for a routed message and queued turn before retiring its session', async () => {
    const discardSession = vi.fn().mockResolvedValue(undefined);
    const router = new SessionRouter(
      { ...bridge, discardSession },
      '/tmp',
      'thread',
    );
    router.setChannelRotation('ch', { maxTurns: 1 });
    const queued = new Set<string>();
    router.setRotationActivityChecker('ch', (sessionId) =>
      queued.has(sessionId),
    );

    const first = await router.resolve(
      'ch',
      'alice',
      'chat',
      'thread',
      undefined,
      false,
      { holdForTurn: true },
    );
    expect(await router.resolve('ch', 'alice', 'chat', 'thread')).toBe(first);
    queued.add(first);
    router.releaseRoutingLease(first);
    expect(await router.resolve('ch', 'alice', 'chat', 'thread')).toBe(first);
    queued.delete(first);
    expect(await router.resolve('ch', 'alice', 'chat', 'thread')).not.toBe(
      first,
    );
    expect(discardSession).toHaveBeenCalledWith(first);
  });

  // 【補足】ターン数が永続化ファイルに保存され lazy 再起動後も引き継がれること、ターン数を持たない旧形式のエントリは
  // 初回使用時からカウントを始めることを検証。
  it('keeps the bound across lazy restart and starts old stores on first use', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'channel-rotation-'));
    tempDirs.push(dir);
    const file = join(dir, 'routes.json');
    const router = new SessionRouter(bridge, '/tmp', 'thread', file);
    router.setChannelRotation('ch', { maxTurns: 2 });
    const first = await router.resolve('ch', 'alice', 'chat', 'thread');
    expect(JSON.parse(readFileSync(file, 'utf8'))['ch:thread'].turns).toBe(1);

    const restarted = new SessionRouter(bridge, '/tmp', 'thread', file, {
      recoveryMode: 'lazy',
    });
    restarted.setChannelRotation('ch', { maxTurns: 2 });
    expect(restarted.restoreRoutes().restored).toBe(1);
    expect(await restarted.resolve('ch', 'alice', 'chat', 'thread')).toBe(
      first,
    );
    expect(await restarted.resolve('ch', 'alice', 'chat', 'thread')).not.toBe(
      first,
    );

    writePersistedSession(file, 'ch:legacy');
    const legacy = new SessionRouter(bridge, '/tmp', 'thread', file, {
      recoveryMode: 'lazy',
    });
    legacy.setChannelRotation('ch', { maxTurns: 1 });
    legacy.restoreRoutes();
    expect(await legacy.resolve('ch', 'alice', 'chat', 'legacy')).toBe(
      'old-session',
    );
    expect(await legacy.resolve('ch', 'alice', 'chat', 'legacy')).not.toBe(
      'old-session',
    );
  });

  // 【補足】eager 復元（restoreSessions）でも全ルートのターン数が引き継がれ、上限判定に使われることを検証。
  it('keeps counts for every route during eager restore', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'channel-rotation-'));
    tempDirs.push(dir);
    const file = join(dir, 'routes.json');
    const router = new SessionRouter(bridge, '/tmp', 'thread', file);
    router.setChannelRotation('ch', { maxTurns: 2 });
    const first = await router.resolve('ch', 'alice', 'chat', 'thread-a');
    await router.resolve('ch', 'bob', 'chat', 'thread-b');
    router.setBridge(mockBridge());

    expect(await router.restoreSessions()).toEqual({ restored: 2, failed: 0 });
    expect(await router.resolve('ch', 'alice', 'chat', 'thread-a')).toBe(first);
    expect(await router.resolve('ch', 'alice', 'chat', 'thread-a')).not.toBe(
      first,
    );
    expect(JSON.parse(readFileSync(file, 'utf8'))['ch:thread-b'].turns).toBe(1);
  });

  // 【補足】復元中（restoreDepth > 0）に復元済みルートへメッセージが来ても、まだ復元途中の不完全な対応表でファイルを上書きせず
  // （persistPending で保留）、復元完了後にまとめて保存することを検証。途中で書くと未復元のルート（thread-b）が消えてしまう。
  it('does not persist a partial route store when a restored route receives a message', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'channel-rotation-'));
    tempDirs.push(dir);
    const file = join(dir, 'routes.json');
    const original = new SessionRouter(bridge, '/tmp', 'thread', file);
    original.setChannelRotation('ch', { maxTurns: 3 });
    const first = await original.resolve('ch', 'alice', 'chat', 'thread-a');
    await original.resolve('ch', 'bob', 'chat', 'thread-b');

    let finishSecond!: (sessionId: string) => void;
    const secondLoad = new Promise<string>((resolve) => {
      finishSecond = resolve;
    });
    const restoringBridge = {
      ...mockBridge(),
      loadSession: vi.fn((sessionId: string) =>
        sessionId === first ? Promise.resolve(sessionId) : secondLoad,
      ),
    } as ChannelAgentBridge;
    const restarted = new SessionRouter(
      restoringBridge,
      '/tmp',
      'thread',
      file,
    );
    restarted.setChannelRotation('ch', { maxTurns: 3 });
    const restoring = restarted.restoreSessions();
    await vi.waitFor(() =>
      expect(restoringBridge.loadSession).toHaveBeenCalledTimes(2),
    );

    expect(await restarted.resolve('ch', 'alice', 'chat', 'thread-a')).toBe(
      first,
    );
    expect(JSON.parse(readFileSync(file, 'utf8'))['ch:thread-b']).toBeDefined();
    finishSecond('session-b');
    await restoring;
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    expect(saved['ch:thread-a'].turns).toBe(2);
    expect(saved['ch:thread-b'].turns).toBe(1);
  });

  // 【補足】復元中にルーターが dispose() された場合、保留していた永続化を実行せず、ファイルが元のまま残ることを検証。
  it('does not flush a partial route store after restore is disposed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'channel-rotation-'));
    tempDirs.push(dir);
    const file = join(dir, 'routes.json');
    const original = new SessionRouter(bridge, '/tmp', 'thread', file);
    original.setChannelRotation('ch', { maxTurns: 3 });
    const first = await original.resolve('ch', 'alice', 'chat', 'thread-a');
    await original.resolve('ch', 'bob', 'chat', 'thread-b');
    const savedBefore = readFileSync(file, 'utf8');

    let finishSecond!: (sessionId: string) => void;
    const secondLoad = new Promise<string>((resolve) => {
      finishSecond = resolve;
    });
    const restoringBridge = {
      ...mockBridge(),
      loadSession: vi.fn((sessionId: string) =>
        sessionId === first ? Promise.resolve(sessionId) : secondLoad,
      ),
    } as ChannelAgentBridge;
    const restarted = new SessionRouter(
      restoringBridge,
      '/tmp',
      'thread',
      file,
    );
    restarted.setChannelRotation('ch', { maxTurns: 3 });
    const restoring = restarted.restoreSessions();
    await vi.waitFor(() =>
      expect(restoringBridge.loadSession).toHaveBeenCalledTimes(2),
    );
    await restarted.resolve('ch', 'alice', 'chat', 'thread-a');
    restarted.dispose();
    finishSecond('session-b');
    await restoring;

    expect(readFileSync(file, 'utf8')).toBe(savedBefore);
  });

  // 【補足】上限設定を undefined で外すとローテーションしなくなることを検証。
  it('stops rotating when the channel removes its limit', async () => {
    const router = new SessionRouter(bridge, '/tmp', 'thread');
    router.setChannelRotation('ch', { maxTurns: 1 });
    const first = await router.resolve('ch', 'alice', 'chat', 'thread');
    router.setChannelRotation('ch', undefined);

    expect(await router.resolve('ch', 'alice', 'chat', 'thread')).toBe(first);
  });

  // 【補足】偽タイマー（vi.useFakeTimers）で 1 時間進めると経過時間上限によりローテーションすることを検証。finally で実タイマーに戻す。
  it('rotates when the age bound elapses', async () => {
    vi.useFakeTimers();
    try {
      const router = new SessionRouter(bridge, '/tmp', 'thread');
      router.setChannelRotation('ch', { maxAgeHours: 1 });
      const first = await router.resolve('ch', 'alice', 'chat', 'thread');
      vi.advanceTimersByTime(60 * 60 * 1000);
      expect(await router.resolve('ch', 'alice', 'chat', 'thread')).not.toBe(
        first,
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
