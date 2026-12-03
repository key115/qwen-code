// 【補足】このファイルの役割: QQChannel（QQChannel.ts）の「ループ（定期実行ジョブ）」と
// 「プロアクティブ送信（ユーザーの発言に対する返信ではなく、bot 側から能動的に送るメッセージ）」の単体テスト。
// 背景知識（QQ Bot API の送信方式）:
//  - 受動返信（passive reply）: ユーザーのメッセージ ID（msg_id）と連番（msg_seq）を付けて返信する。
//  - 能動メッセージ（active message）: msg_id なしで送る。グループ側で管理者が「能動メッセージ」を
//    オフ（groupActiveMsgEnabled = false）にすると送れない。
// ループ（cron で定期実行）やバックグラウンドタスクの結果は「誰かへの返信」ではないので、
// 必ず能動メッセージとして送り、直近の受信メッセージ ID に勝手に紐づけ（受動返信化し）ないことが重要。
// 紐づけてしまうと、管理者が能動メッセージをオフにしていても送れてしまい、設定をすり抜けることになる。
// 主な検証対象: loop ツールハンドラ（create / list / cancel）、runLoopPrompt()、dispatchBackgroundResponse()、
// deliverProactive() / pushProactive()、グループのライフサイクルイベント（bot 削除・能動メッセージ切替）。
// 永続化を含む結合テストは loop-store.test.ts を参照。
import { describe, it, expect, vi, beforeEach } from 'vitest';

// 【補足】QQ API 送信関数（sendQQMessage）の戻り値の形。fetch の Response の必要な部分だけを模している。
type SendResult = {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
};

// 【補足】vi.mock() のファクトリから参照するモック関数は vi.hoisted() で先に作る。
// mockSendQQMessage はジェネリクスで (base, path, accessToken, body) => Promise<SendResult> の型を付けており、
// テストで mock.calls[0] を分割代入したとき各引数に型が付く。
const { mockSendQQMessage, mockFetchAccessToken, mockNewSession, mockPrompt } =
  vi.hoisted(() => ({
    mockSendQQMessage:
      vi.fn<
        (
          base: string,
          path: string,
          accessToken: string,
          body: Record<string, unknown>,
        ) => Promise<SendResult>
      >(),
    mockFetchAccessToken: vi.fn(),
    mockNewSession: vi.fn(),
    mockPrompt: vi.fn(),
  }));

// 【補足】WebSocket ライブラリ ws をモック化する。QQ のゲートウェイ（リアルタイムイベント受信用の
// WebSocket 接続）へ実際につながないよう、何もしない偽クラスに置き換える。
vi.mock('ws', () => ({
  default: class {
    static OPEN = 1;
    readyState = 1;
    send = vi.fn();
    close = vi.fn();
    on(): this {
      return this;
    }
  },
}));

// 【補足】node:fs を部分的にモック化する。importOriginal() で本物を取り込み、`...actual` で展開した上で
// 書き込み系・存在確認などだけを何もしない関数に上書きする（状態ファイルや一時ディレクトリを実際に作らないため）。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    appendFileSync: vi.fn(),
    chmodSync: vi.fn(),
    existsSync: vi.fn(() => false),
    mkdirSync: vi.fn(),
    mkdtempSync: vi.fn(() => '/tmp/test-qq-loop-'),
    readdirSync: vi.fn(() => []),
    readFileSync: vi.fn(),
    renameSync: vi.fn(),
    rmSync: vi.fn(),
    statSync: vi.fn(),
    symlinkSync: vi.fn(),
    unlinkSync: vi.fn(),
    writeFileSync: vi.fn(),
  };
});

// 【補足】QQ の HTTP API（api.ts）のモック。送信は mockSendQQMessage で記録し、
// API のベース URL は本番と同じ値に固定する（送信先パスの検証に使う）。
vi.mock('./api.js', () => ({
  sendQQMessage: mockSendQQMessage,
  requestQQApi: vi.fn(),
  getApiBase: () => 'https://api.sgroup.qq.com',
  fetchAccessToken: mockFetchAccessToken,
  fetchGatewayUrl: vi.fn(),
  uploadQQRichMedia: vi.fn(),
  parseQQErrorCode: () => undefined,
  QQRichMediaError: class extends Error {},
}));

// 【補足】資格情報ファイルと QR ログインのモック。テストでは設定に appID/appSecret を直接与えるので使われない。
vi.mock('./accounts.js', () => ({
  getCredsFilePath: () => '/tmp/test-creds.json',
  loadCredentials: () => null,
  saveCredentials: vi.fn(),
}));

vi.mock('./login.js', () => ({
  qrCodeLogin: vi.fn(),
}));

// 【補足】モック設定の後で QQChannel を動的 import する（トップレベル await）。
// DeliveryError は QQ 送信失敗を表すエラークラス（code で失敗の種類を表す）。
const { QQChannel, DeliveryError } = await import('./QQChannel.js');
import { OpCode } from './types.js';
import { isChannelProactiveDeliveryError } from '@qwen-code/channel-base';
import type {
  ChannelAgentBridge,
  ChannelLoop,
  ChannelLoopController,
  ChannelLoopInput,
  ChannelLoopToolHandler,
  SessionRouter,
  SessionTarget,
} from '@qwen-code/channel-base';

// 【補足】テスト全体で使う固定 ID。CHAT_ID はグループの openid（QQ のグループ識別子）。
const CHAT_ID = 'group-openid-1';
const SENDER_ID = 'member-1';
const SESSION_ID = 'session-1';

// 【補足】テストから直接読み書きする QQChannel の private フィールドの型。
// TypeScript の private はコンパイル時だけの制約なので、`ch as unknown as RawChannel` と
// 型を付け替えれば実行時にはアクセスできる（Java のリフレクションに近い使い方）。
//  - accessToken / tokenExpiresAt: QQ API のアクセストークンと有効期限
//  - chatTypeMap: チャット ID → 'c2c'（1 対 1）/ 'group'
//  - replyMsgId: チャット単位の直近の受信メッセージ（返信アンカー）
//  - replyContextByMessageId: メッセージ ID → 返信文脈
//  - activePrompts: セッション ID → 処理中のターン（どのメッセージへの応答か）
//  - groupActiveMsgEnabled: グループごとの能動メッセージ可否
interface RawChannel {
  accessToken: string;
  tokenExpiresAt: number;
  chatTypeMap: Map<string, 'c2c' | 'group'>;
  replyMsgId: Map<string, { msgId: string; timestamp: number }>;
  replyContextByMessageId: Map<
    string,
    { chatId: string; msgId: string; timestamp: number }
  >;
  activePrompts: Map<string, { messageId?: string }>;
  groupActiveMsgEnabled: Map<string, boolean>;
  router: SessionRouter;
}

// 【補足】ブリッジの 'textChunk' イベント（エージェント応答のストリーミング断片）のリスナー型。
type ChunkListener = (sessionId: string, chunk: string) => void;

// 【補足】エージェントとの通信路（ChannelAgentBridge）の偽物を作る。
// QQChannel がコンストラクタで登録するループ用ツールハンドラと、'textChunk' イベントのリスナーを
// 捕まえておき、テストから getLoopHandler() / getChunkListener() で取り出せるようにする。
function makeBridge(): {
  bridge: ChannelAgentBridge;
  getLoopHandler: () => ChannelLoopToolHandler | undefined;
  getChunkListener: () => ChunkListener | undefined;
} {
  let loopHandler: ChannelLoopToolHandler | undefined;
  let chunkListener: ChunkListener | undefined;
  const bridge = {
    newSession: mockNewSession,
    prompt: mockPrompt,
    on: vi.fn((event: string, listener: ChunkListener) => {
      if (event === 'textChunk') chunkListener = listener;
    }),
    off: vi.fn(),
    registerChannelLoopToolHandler: vi.fn((handler: ChannelLoopToolHandler) => {
      loopHandler = handler;
    }),
  };
  return {
    bridge: bridge as unknown as ChannelAgentBridge,
    getLoopHandler: () => loopHandler,
    getChunkListener: () => chunkListener,
  };
}

// 【補足】ループの保存先（ChannelLoopController）の偽物。jobs というメモリ上の Map に保存する。
//  - create: 呼ばれてはいけない（QQ はチャット対象付きの createForTarget を使う）ので、呼ばれたら例外
//  - createForTarget: job-1, job-2... の ID を振って保存する
//  - listForChat: 指定チャットのジョブを返す（bot がグループから削除されたときの無効化で使う）
//  - disable: enabled を false にする（削除はしない）
function makeLoopController(): {
  controller: ChannelLoopController;
  jobs: Map<string, ChannelLoop>;
} {
  const jobs = new Map<string, ChannelLoop>();
  const controller: ChannelLoopController = {
    create: vi.fn(async () => {
      throw new Error('create must not be called');
    }),
    createForTarget: vi.fn(
      async (input: ChannelLoopInput): Promise<ChannelLoop> => {
        const job: ChannelLoop = {
          ...input,
          id: `job-${jobs.size + 1}`,
          enabled: true,
          createdAt: '2026-06-30T01:02:03.000Z',
          consecutiveFailures: 0,
          runCount: 0,
        };
        jobs.set(job.id, job);
        return job;
      },
    ),
    listForTarget: vi.fn(async () => [...jobs.values()]),
    listForChat: vi.fn(async (channelName: string, chatId: string) =>
      [...jobs.values()].filter(
        (job) =>
          job.channelName === channelName && job.target.chatId === chatId,
      ),
    ),
    disable: vi.fn(async (id: string) => {
      const job = jobs.get(id);
      if (!job) return false;
      job.enabled = false;
      return true;
    }),
    validateCron: vi.fn(),
  };
  return { controller, jobs };
}

// 【補足】テスト用 QQChannel を組み立てる。configOverrides で設定の一部を上書きできる。
// 生成後に、トークンを有効な状態にし（API 送信前のトークン取得を省くため）、CHAT_ID をグループとして登録する。
// registerBridgeEvents: false はブリッジのイベント購読を省略するオプション。
function makeChannel(configOverrides: Record<string, unknown> = {}): {
  ch: InstanceType<typeof QQChannel>;
  raw: RawChannel;
  controller: ChannelLoopController;
  jobs: Map<string, ChannelLoop>;
  getLoopHandler: () => ChannelLoopToolHandler | undefined;
  getChunkListener: () => ChunkListener | undefined;
} {
  const { controller, jobs } = makeLoopController();
  const { bridge, getLoopHandler, getChunkListener } = makeBridge();
  const ch = new QQChannel(
    'test-bot',
    {
      type: 'qq',
      token: '',
      senderPolicy: 'open' as const,
      allowedUsers: [],
      sessionScope: 'user' as const,
      cwd: '/tmp',
      groupPolicy: 'open' as const,
      groups: {},
      dmPolicy: 'open' as const,
      appID: 'test-app-id',
      appSecret: 'test-secret',
      ...configOverrides,
    },
    bridge,
    { loopController: controller, registerBridgeEvents: false },
  );
  const raw = ch as unknown as RawChannel;
  raw.accessToken = 'test-token';
  raw.tokenExpiresAt = Date.now() + 3_600_000;
  raw.chatTypeMap.set(CHAT_ID, 'group');
  return { ch, raw, controller, jobs, getLoopHandler, getChunkListener };
}

// 【補足】グループのライフサイクルイベントの private ハンドラ名。
//  - handleGroupDelRobot: bot がグループから削除された
//  - handleGroupMsgToggle: グループの能動メッセージ受信設定が切り替えられた
type GroupLifecycleHandler = 'handleGroupDelRobot' | 'handleGroupMsgToggle';

// 【補足】private メソッドを名前で呼び出すヘルパー。`pvt[handler]!` の `!` は「undefined ではない」という
// コンパイラ向けの宣言（非 null アサーション）。
async function invokeGroupLifecycleHandler(
  ch: InstanceType<typeof QQChannel>,
  handler: GroupLifecycleHandler,
  ...args: unknown[]
): Promise<void> {
  const pvt = ch as unknown as Record<
    string,
    (...params: unknown[]) => unknown
  >;
  await pvt[handler]!(...args);
}

// 【補足】private メソッド supportsProactiveTarget()（この宛先へ能動送信できるか）を呼ぶヘルパー。
// ループ実行前の「事前ゲート」として使われ、送れない宛先ではエージェントのターン自体を開始しない。
function isProactiveTargetSupported(
  ch: InstanceType<typeof QQChannel>,
  target: SessionTarget,
): boolean {
  const pvt = ch as unknown as {
    supportsProactiveTarget(target: SessionTarget): boolean;
  };
  return pvt.supportsProactiveTarget(target);
}

// 【補足】テスト用の典型的なループジョブ（CHAT_ID のグループ宛て、5 分ごと）を作る。
function loopJob(): ChannelLoop {
  return {
    id: 'job-1',
    channelName: 'test-bot',
    target: {
      channelName: 'test-bot',
      senderId: SENDER_ID,
      chatId: CHAT_ID,
      isGroup: true,
    },
    cwd: '/tmp',
    cron: '*/5 * * * *',
    prompt: 'summarize the day',
    label: 'summarize the day',
    recurring: true,
    enabled: true,
    createdBy: SENDER_ID,
    createdAt: '2026-06-30T01:02:03.000Z',
    consecutiveFailures: 0,
    runCount: 0,
  };
}

// 【補足】ルーター経由で SENDER_ID / CHAT_ID のグループ会話にセッションを割り当て、そのセッション ID を返す。
// ループのツールハンドラはセッション ID から宛先（チャット）を逆引きするため、先にこれを呼ぶ必要がある。
async function bindSession(raw: RawChannel): Promise<string> {
  return raw.router.resolve(
    'test-bot',
    SENDER_ID,
    CHAT_ID,
    undefined,
    '/tmp',
    true,
  );
}

// 【補足】CHAT_ID のグループを指す宛先（SessionTarget）を作る。
function groupTarget(): SessionTarget {
  return {
    channelName: 'test-bot',
    senderId: SENDER_ID,
    chatId: CHAT_ID,
    isGroup: true,
  };
}

/**
 * A fresh inbound anchor for a live turn: the per-session message id plus its
 * reply context, exactly what resolveResponseReplyContext reads.
 *
 * 日本語
 * 進行中のターン用の新しい受信アンカー: セッションごとのメッセージ ID とその返信文脈。
 * resolveResponseReplyContext が読むのはまさにこの 2 つである。
 * 【補足】これを設定すると「直近にユーザーの発言があった」状態になり、通常の応答なら
 * そのメッセージへの受動返信として送られる。バックグラウンド結果がこれに紐づかないことの検証に使う。
 */
function primeFreshAnchor(
  raw: RawChannel,
  sessionId: string,
  msgId: string,
): void {
  raw.replyContextByMessageId.set(msgId, {
    chatId: CHAT_ID,
    msgId,
    timestamp: Date.now(),
  });
  raw.activePrompts.set(sessionId, { messageId: msgId });
}

// 【補足】各テスト前にモック履歴をリセットし、newSession は常に SESSION_ID を返すようにする。
beforeEach(() => {
  vi.clearAllMocks();
  mockNewSession.mockResolvedValue(SESSION_ID);
});

// 【補足】ループ・能動送信に関するテスト群。
describe('QQ channel proactive loops', () => {
  // 【補足】QQ チャネルが能動送信に対応していると申告することを確認する（ループ機能を有効にする前提条件）。
  it('supports proactive send', () => {
    const { ch } = makeChannel();
    expect(ch.supportsProactiveSend()).toBe(true);
  });

  // 【補足】ツール経由でループを作成すると、セッションから逆引きした宛先（グループ）・cron・プロンプトで
  // createForTarget が呼ばれることを確認する。label は prompt から作られ、最後の 10 は
  // 1 宛先あたりの有効ループ数の上限（maxEnabledLoops）。
  it('creates a loop through the channel loop tool', async () => {
    const { raw, controller, getLoopHandler } = makeChannel();
    const sessionId = await bindSession(raw);
    const handler = getLoopHandler();
    expect(handler).toBeDefined();

    const result = await handler!.create(sessionId, {
      cron: '*/5 * * * *',
      prompt: 'drink water',
    });

    expect(result).toBe('Loop job-1: */5 * * * *');
    expect(controller.createForTarget).toHaveBeenCalledWith(
      {
        channelName: 'test-bot',
        target: {
          channelName: 'test-bot',
          senderId: SENDER_ID,
          chatId: CHAT_ID,
          threadId: undefined,
          isGroup: true,
        },
        cwd: '/tmp',
        cron: '*/5 * * * *',
        prompt: 'drink water',
        label: 'drink water',
        recurring: true,
        createdBy: SENDER_ID,
      },
      10,
    );
  });

  // 【補足】作成したループが一覧に出て、キャンセル後は削除ではなく disabled 表示になることを確認する。
  it('lists and cancels the loop for the session target', async () => {
    const { raw, getLoopHandler } = makeChannel();
    const sessionId = await bindSession(raw);
    const handler = getLoopHandler()!;
    await handler.create(sessionId, {
      cron: '*/5 * * * *',
      prompt: 'drink water',
    });

    const listed = await handler.list(sessionId);
    expect(listed).toContain('job-1');
    expect(listed).toContain('enabled');

    await expect(handler.cancel(sessionId, 'job-1')).resolves.toBe(
      'Cancelled loop job-1.',
    );
    const after = await handler.list(sessionId);
    expect(after).toContain('disabled');
  });

  // 【補足】runLoopPrompt() がエージェントへプロンプトを送り、その結果をグループへ能動メッセージとして
  // 1 回送ることを確認する。送信先は /v2/groups/<id>/messages、本文は markdown（msg_type: 2）で、
  // 受動返信用の msg_id / msg_seq が付いていないことが重要。
  it('delivers the loop result as an active QQ group message', async () => {
    const { ch, raw } = makeChannel();
    await bindSession(raw);
    mockPrompt.mockResolvedValue('Scheduled summary');
    mockSendQQMessage.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => '',
    });

    await expect(ch.runLoopPrompt(loopJob())).resolves.toBe(
      'Scheduled summary',
    );

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const [base, path, , body] = mockSendQQMessage.mock.calls[0]!;
    expect(base).toBe('https://api.sgroup.qq.com');
    expect(path).toBe(`/v2/groups/${CHAT_ID}/messages`);
    expect(body).toEqual({
      msg_type: 2,
      markdown: { content: 'Scheduled summary' },
    });
    expect(body).not.toHaveProperty('msg_id');
    expect(body).not.toHaveProperty('msg_seq');
  });

  // 【補足】グループに直近の受信メッセージ（返信アンカー）があっても、ループの結果は能動メッセージのまま
  // 送られる（msg_id が付かない）ことを確認する。
  it('keeps the loop delivery active when the chat has a fresh inbound anchor', async () => {
    const { ch, raw } = makeChannel();
    await bindSession(raw);
    // A recent inbound message leaves a chat-level reply anchor; a loop
    // delivery must not be re-parented onto it as a passive reply.
    // 日本語
    // 最近の受信メッセージはチャット単位の返信アンカーを残す。ループの配信をそこへ付け替えて
    // 受動返信にしてはならない。
    raw.replyMsgId.set(CHAT_ID, {
      msgId: 'inbound-anchor-msg-1',
      timestamp: Date.now(),
    });
    mockPrompt.mockResolvedValue('Scheduled summary');
    mockSendQQMessage.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => '',
    });

    await expect(ch.runLoopPrompt(loopJob())).resolves.toBe(
      'Scheduled summary',
    );

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const body = mockSendQQMessage.mock.calls[0]![3];
    expect(body).not.toHaveProperty('msg_id');
    expect(body).not.toHaveProperty('msg_seq');
  });

  // 【補足】markdown の能動送信が失敗（HTTP 500）したら、プレーンテキスト（msg_type: 0）で再送する
  // フォールバックを確認する。再送時も msg_id / msg_seq を付けない（能動のまま）ことが重要。
  it('falls back to an active plain-text send when active markdown is rejected', async () => {
    const { ch, raw } = makeChannel();
    await bindSession(raw);
    mockPrompt.mockResolvedValue('Scheduled summary');
    mockSendQQMessage
      .mockResolvedValueOnce({ ok: false, status: 500, text: async () => '' })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '' });

    await expect(ch.runLoopPrompt(loopJob())).resolves.toBe(
      'Scheduled summary',
    );

    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    const fallbackBody = mockSendQQMessage.mock.calls[1]![3];
    expect(fallbackBody).toEqual({
      content: 'Scheduled summary',
      msg_type: 0,
    });
    expect(fallbackBody).not.toHaveProperty('msg_id');
    expect(fallbackBody).not.toHaveProperty('msg_seq');
  });

  // 【補足】グループの能動メッセージがオフなら、ループの実行自体を拒否することを確認する。
  // 返信アンカーがあっても受動返信に切り替えて送ってはいけない。
  it('refuses to start a loop when the group active-message toggle is off', async () => {
    const { ch, raw } = makeChannel();
    await bindSession(raw);
    // The anchor must not turn the loop delivery into a passive reply that
    // bypasses the active-message toggle.
    // 日本語
    // アンカーによってループ配信が受動返信に変わり、能動メッセージの設定をすり抜けてはならない。
    raw.replyMsgId.set(CHAT_ID, {
      msgId: 'inbound-anchor-msg-1',
      timestamp: Date.now(),
    });
    raw.groupActiveMsgEnabled.set(CHAT_ID, false);

    await expect(ch.runLoopPrompt(loopJob())).rejects.toThrow(
      'Channel does not support proactive loop messages for this chat target.',
    );
    // The gate runs before the turn starts, so no unattended agent turn is
    // burned on a target that cannot receive the result.
    // 日本語
    // このゲートはターン開始前に判定されるので、結果を受け取れない宛先のために、無人の
    // エージェントターン（LLM 呼び出しのコスト）を無駄に消費しない。
    expect(mockPrompt).not.toHaveBeenCalled();
    expect(mockSendQQMessage).not.toHaveBeenCalled();
  });

  // 【補足】ユーザーがメンションして発言した通常のターン（受動返信）は、能動メッセージの設定に関係なく
  // 返信できる（msg_id 付きで送る）ことを true/false 両方で確認する。
  // 併せて、エージェントへ渡す workflowOrigin（ワークフロー起動元の情報）に、能動メッセージがオフなら
  // backgroundWorkflowBlocked: true が付くことを確認する。【推測】これはバックグラウンドで動くワークフローの
  // 結果を後から能動送信できないため、エージェント側に「バックグラウンド実行は不可」と知らせるもの。
  it.each([true, false])(
    'keeps passive replies and reports workflow delivery capability when active messages are %s',
    async (enabled) => {
      const { ch, raw } = makeChannel();
      raw.groupActiveMsgEnabled.set(CHAT_ID, enabled);
      const messageId = 'inbound-passive-workflow';
      raw.replyContextByMessageId.set(messageId, {
        chatId: CHAT_ID,
        msgId: messageId,
        timestamp: Date.now(),
      });
      mockPrompt.mockResolvedValueOnce('Passive reply');
      mockSendQQMessage.mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => '{}',
      });

      await ch.handleInbound({
        ...groupTarget(),
        senderName: 'Member',
        text: 'Run a workflow',
        messageId,
        isGroup: true,
        isMentioned: true,
        isReplyToBot: false,
      });

      expect(mockPrompt).toHaveBeenCalledOnce();
      const origin = mockPrompt.mock.calls[0]?.[2]?.workflowOrigin;
      expect(origin).toMatchObject({ ...groupTarget(), userInitiated: true });
      expect(origin?.backgroundWorkflowBlocked).toBe(
        enabled ? undefined : true,
      );
      expect(mockSendQQMessage.mock.calls[0]?.[3]).toMatchObject({
        msg_id: messageId,
      });
    },
  );

  // 【補足】能動メッセージがオフのグループでは、ループ作成ツールがエラー結果（isError: true）を返し、
  // 保存処理（createForTarget）まで進まないことを確認する。
  it('refuses to create a loop when the group active-message toggle is off', async () => {
    const { raw, controller, getLoopHandler } = makeChannel();
    const sessionId = await bindSession(raw);
    raw.groupActiveMsgEnabled.set(CHAT_ID, false);

    const result = await getLoopHandler()!.create(sessionId, {
      cron: '*/5 * * * *',
      prompt: 'drink water',
    });

    expect(result).toEqual({
      text: 'This channel does not support proactive loop messages for this chat target.',
      isError: true,
    });
    expect(controller.createForTarget).not.toHaveBeenCalled();
  });

  // 【補足】能動メッセージの設定はグループ専用なので、1 対 1（C2C）の宛先には適用しないことを確認する。
  it('does not apply the group active-message toggle to direct messages', () => {
    const { ch, raw } = makeChannel();
    // A stale/foreign group toggle entry must never block a C2C target.
    // 日本語
    // 古い・無関係なグループ用の設定エントリが、C2C の宛先を絶対にブロックしてはならない。
    raw.groupActiveMsgEnabled.set('dm-chat-1', false);
    raw.chatTypeMap.set('dm-chat-1', 'c2c');

    expect(
      isProactiveTargetSupported(ch, {
        channelName: 'test-bot',
        senderId: SENDER_ID,
        chatId: 'dm-chat-1',
        isGroup: false,
      }),
    ).toBe(true);
  });

  // 【補足】chatTypeMap には無く、設定（qqConfig.chatTypes）でのみグループと宣言された宛先でも、
  // 能動メッセージがオフなら事前ゲートで拒否することを確認する。
  it('gates a group declared only in qqConfig.chatTypes on the toggle', async () => {
    // The chat type is learned from the channel config, not chatTypeMap, so
    // the gate must resolve it through chatTypeFor — the same accessor
    // resolveRoute routes on. The target omits isGroup (the webhook and
    // persisted-loop shape).
    // 日本語
    // チャット種別は chatTypeMap ではなくチャネル設定から得られるので、ゲートは chatTypeFor を通して
    // 種別を解決しなければならない — resolveRoute が送信経路を決めるのに使うのと同じアクセサである。
    // 宛先には isGroup が無い（Webhook や永続化されたループの形）。
    const { ch, raw } = makeChannel({
      chatTypes: { [CHAT_ID]: 'group' },
    });
    // Declared only in the channel config: chatTypeMap has never learned it.
    // 日本語
    // チャネル設定でのみ宣言されている: chatTypeMap は一度もこれを学習していない。
    raw.chatTypeMap.delete(CHAT_ID);
    raw.groupActiveMsgEnabled.set(CHAT_ID, false);
    const target: SessionTarget = {
      channelName: 'test-bot',
      senderId: SENDER_ID,
      chatId: CHAT_ID,
    };

    expect(isProactiveTargetSupported(ch, target)).toBe(false);
    await expect(ch.runLoopPrompt({ ...loopJob(), target })).rejects.toThrow(
      'Channel does not support proactive loop messages for this chat target.',
    );
    // The gate runs before the turn starts, so no unattended agent turn is
    // burned on a target that cannot receive the result.
    // 日本語
    // このゲートはターン開始前に判定されるので、結果を受け取れない宛先のために、無人の
    // エージェントターンを無駄に消費しない。
    expect(mockPrompt).not.toHaveBeenCalled();
    expect(mockSendQQMessage).not.toHaveBeenCalled();
  });

  // 【補足】一度もメッセージを受けたことがない（種別不明の）グループ宛ては、事前ゲートで拒否することを確認する。
  it('rejects a group target whose chat type was never learned', () => {
    const { ch } = makeChannel();
    const target: SessionTarget = {
      channelName: 'test-bot',
      senderId: SENDER_ID,
      chatId: 'group-openid-unseen',
      isGroup: true,
    };

    // resolveRoute would refuse this after the turn ran (no chat type), so the
    // gate must reject it up front to avoid burning the unattended turn.
    // 日本語
    // resolveRoute はターン実行後にこれを拒否する（チャット種別が無いため）ので、無人のターンを
    // 無駄にしないよう、ゲートで先に拒否しなければならない。
    expect(isProactiveTargetSupported(ch, target)).toBe(false);
  });

  // 【補足】bot がグループから削除されたら、そのグループのループをすべて無効化することを確認する
  // （もう送れない宛先へ cron が発火し続けるのを防ぐ）。
  it('disables the group loops when the bot is removed from the group', async () => {
    const { ch, raw, controller, jobs, getLoopHandler } = makeChannel();
    const sessionId = await bindSession(raw);
    await getLoopHandler()!.create(sessionId, {
      cron: '*/5 * * * *',
      prompt: 'drink water',
    });
    expect(jobs.get('job-1')?.enabled).toBe(true);

    await invokeGroupLifecycleHandler(ch, 'handleGroupDelRobot', {
      group_openid: CHAT_ID,
      op_member_openid: 'admin-1',
      timestamp: Date.now(),
    });

    expect(controller.listForChat).toHaveBeenCalledWith('test-bot', CHAT_ID);
    expect(controller.disable).toHaveBeenCalledWith('job-1');
    expect(jobs.get('job-1')?.enabled).toBe(false);
  });

  // 【補足】能動メッセージをオフ → オンに切り替えても、ループは無効化されず残ることを確認する。
  it('keeps the group loops when active messages are toggled off and on', async () => {
    const { ch, raw, controller, jobs, getLoopHandler } = makeChannel();
    const sessionId = await bindSession(raw);
    await getLoopHandler()!.create(sessionId, {
      cron: '*/5 * * * *',
      prompt: 'drink water',
    });
    expect(jobs.get('job-1')?.enabled).toBe(true);

    const toggle = { group_openid: CHAT_ID, timestamp: Date.now() };
    await invokeGroupLifecycleHandler(
      ch,
      'handleGroupMsgToggle',
      { ...toggle, op_member_openid: 'admin-1' },
      false,
    );
    await invokeGroupLifecycleHandler(
      ch,
      'handleGroupMsgToggle',
      { ...toggle, op_member_openid: 'admin-1' },
      true,
    );

    // A toggle is reversible, so the handler must not retire loops: the
    // pre-flight target gate already refuses the next fire (no turn burned)
    // while the toggle is off, and a loop left failing is retired by the
    // scheduler's 5-consecutive-failure limit. Only handleGroupDelRobot
    // disables eagerly, because the gate cannot see a removal.
    // 日本語
    // 切り替えは元に戻せるので、ハンドラはループを廃止してはならない。設定がオフの間は、実行前の宛先ゲートが
    // 次の発火を既に拒否する（ターンは消費されない）し、失敗し続けるループはスケジューラーの
    // 「5 回連続失敗」上限で廃止される。即座に無効化するのは handleGroupDelRobot だけで、それは
    // ゲートからは（bot の）削除を検知できないためである。
    expect(controller.disable).not.toHaveBeenCalled();
    expect(jobs.get('job-1')?.enabled).toBe(true);
    expect(raw.groupActiveMsgEnabled.get(CHAT_ID)).toBe(true);
  });

  // 【補足】バックグラウンドタスク（名前付きタスクなど）の結果は、直近のターンのアンカーがあっても
  // 能動メッセージとして送る（msg_id を付けない）ことを確認する。
  it('delivers a background response unanchored despite a fresh anchor', async () => {
    const { ch, raw } = makeChannel();
    const sessionId = await bindSession(raw);
    // A live turn leaves a chat-level reply anchor behind. An unattended
    // background/named-task result is not that turn's reply and must not be
    // re-parented onto it as a passive reply.
    // 日本語
    // 進行中のターンはチャット単位の返信アンカーを残す。無人のバックグラウンド / 名前付きタスクの
    // 結果はそのターンへの返信ではないので、そこへ付け替えて受動返信にしてはならない。
    primeFreshAnchor(raw, sessionId, 'inbound-bg-anchor-1');
    mockSendQQMessage.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => '',
    });

    await ch.dispatchBackgroundResponse(sessionId, 'background result');

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const [base, path, , body] = mockSendQQMessage.mock.calls[0]!;
    expect(base).toBe('https://api.sgroup.qq.com');
    expect(path).toBe(`/v2/groups/${CHAT_ID}/messages`);
    expect(body).toEqual({
      msg_type: 2,
      markdown: { content: 'background result' },
    });
    expect(body).not.toHaveProperty('msg_id');
    expect(body).not.toHaveProperty('msg_seq');
  });

  // 【補足】能動メッセージがオフのグループへのバックグラウンド結果は、アンカーに紐づけて送るのではなく
  // 「恒久的な失敗（permanent）」としてエラーにすることを確認する。
  // `.then(() => undefined, (error) => error)` は、Promise の失敗（reject）を値として受け取るための書き方。
  it('fails a background response for a toggle-off group instead of anchoring it', async () => {
    const { ch, raw } = makeChannel();
    const sessionId = await bindSession(raw);
    primeFreshAnchor(raw, sessionId, 'inbound-bg-anchor-2');
    raw.groupActiveMsgEnabled.set(CHAT_ID, false);

    const err: unknown = await ch
      .dispatchBackgroundResponse(sessionId, 'background result')
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    // The anchored fallback (base's deliverBackgroundReply) would bypass the
    // active-message toggle through msg_id/msg_seq, so the delivery must fail
    // permanently instead of quietly receiving it as a passive reply.
    // 日本語
    // アンカー付きのフォールバック（基底クラスの deliverBackgroundReply）は msg_id/msg_seq によって
    // 能動メッセージの設定をすり抜けてしまうので、受動返信として黙って受け付けるのではなく、
    // 配信を恒久的に失敗させなければならない。
    expect(isChannelProactiveDeliveryError(err)).toBe(true);
    expect(err).toMatchObject({ disposition: 'permanent' });
    expect(mockSendQQMessage).not.toHaveBeenCalled();
  });

  // 【補足】deliverProactive()（外部から能動送信を依頼する公開 API）でも、能動メッセージがオフなら
  // 再試行しても無駄な「恒久的な失敗」として返すことを確認する。
  // disposition は呼び出し側（スケジューラー等）が再試行するかを判断するための分類（permanent / transient）。
  it('reports a disabled active-message toggle as a permanent proactive failure', async () => {
    const { ch, raw } = makeChannel();
    raw.groupActiveMsgEnabled.set(CHAT_ID, false);

    const err: unknown = await ch
      .deliverProactive(
        { channelName: 'test-bot', type: 'chat', id: CHAT_ID },
        'Scheduled summary',
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(isChannelProactiveDeliveryError(err)).toBe(true);
    expect(err).toMatchObject({ disposition: 'permanent' });
    expect(mockSendQQMessage).not.toHaveBeenCalled();
  });

  // 【補足】事前ゲートを通過した後に設定がオフに変わった場合（実行中の切り替え）でも、送信処理
  // pushProactive() 側で恒久的な失敗として扱うことを確認する。
  it('keeps a mid-flight disabled toggle permanent on the delivery arm', async () => {
    const { ch, raw } = makeChannel();
    raw.groupActiveMsgEnabled.set(CHAT_ID, false);
    const target: SessionTarget = {
      channelName: 'test-bot',
      senderId: SENDER_ID,
      chatId: CHAT_ID,
      isGroup: true,
    };

    // The target gate can pass before the toggle flips; the delivery arm must
    // still classify the resulting ACTIVE_MSG_DISABLED as permanent.
    // 日本語
    // 宛先ゲートは設定が切り替わる前に通過することがあり得る。その場合でも配信側は、結果として生じる
    // ACTIVE_MSG_DISABLED を恒久的な失敗に分類しなければならない。
    const err: unknown = await (
      ch as unknown as {
        pushProactive(target: SessionTarget, text: string): Promise<void>;
      }
    )
      .pushProactive(target, 'Scheduled summary')
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(isChannelProactiveDeliveryError(err)).toBe(true);
    expect(err).toMatchObject({ disposition: 'permanent' });
    expect(mockSendQQMessage).not.toHaveBeenCalled();
  });

  // 【補足】markdown 送信とプレーンテキストのフォールバックの両方が失敗した場合、恒久的な失敗とし、
  // 原因（cause）に DeliveryError（code: FALLBACK_FAILED）を保持することを確認する。
  it('classifies an exhausted fallback as a permanent proactive failure', async () => {
    const { ch } = makeChannel();
    // Both the markdown attempt and the plain-text fallback fail.
    // 日本語
    // markdown での送信もプレーンテキストのフォールバックも失敗する。
    mockSendQQMessage.mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => '',
    });

    const err: unknown = await (
      ch as unknown as {
        pushProactive(target: SessionTarget, text: string): Promise<void>;
      }
    )
      .pushProactive(groupTarget(), 'Scheduled summary')
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(isChannelProactiveDeliveryError(err)).toBe(true);
    expect(err).toMatchObject({ disposition: 'permanent' });
    expect((err as { cause?: unknown }).cause).toMatchObject({
      name: 'DeliveryError',
      code: 'FALLBACK_FAILED',
    });
    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
  });

  // 【補足】レート制限（HTTP 429）は一時的な失敗なので、恒久エラーに包まず DeliveryError（RATE_LIMITED）の
  // ままにし、基底クラス側の再試行に任せることを確認する。フォールバック送信もしない（呼び出しは 1 回）。
  it('leaves a rate-limited proactive failure unwrapped for retry', async () => {
    const { ch } = makeChannel();
    mockSendQQMessage.mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => '',
    });

    const err: unknown = await (
      ch as unknown as {
        pushProactive(target: SessionTarget, text: string): Promise<void>;
      }
    )
      .pushProactive(groupTarget(), 'Scheduled summary')
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    // A throttle is transient: it must reach base's delivery wrapper as the
    // raw DeliveryError, not as a permanent proactive-error wrapper.
    // 日本語
    // スロットリング（流量制限）は一時的なものなので、恒久的な能動送信エラーのラッパーではなく、
    // 生の DeliveryError のまま基底クラスの配信ラッパーに届かなければならない。
    expect(err).toBeInstanceOf(DeliveryError);
    expect((err as DeliveryError).code).toBe('RATE_LIMITED');
    expect(isChannelProactiveDeliveryError(err)).toBe(false);
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
  });

  // 【補足】送信経路（route）が恒久的に解決できない場合（ここではチャネルが破棄済み）、ループは
  // 恒久的な失敗になり、「配信済み」と記録されないことを確認する。
  it('fails the loop when the route block is permanent', async () => {
    const { ch, raw } = makeChannel();
    await bindSession(raw);
    // The channel is disposed after the gate ran, so the send resolves to a
    // permanent route block: the delivery is dropped before the wire and must
    // not be recorded as delivered.
    // 日本語
    // ゲートの判定後にチャネルが破棄されたので、送信は恒久的な経路ブロックになる: 配信は
    // 送信前（ネットワークに出る前）に破棄され、配信済みとして記録してはならない。
    (ch as unknown as Record<string, unknown>)['disposed'] = true;
    mockPrompt.mockResolvedValue('Scheduled summary');

    await expect(ch.runLoopPrompt(loopJob())).rejects.toMatchObject({
      name: 'ChannelProactiveDeliveryError',
      disposition: 'permanent',
      message: `outgoing route unresolved (permanent) for ${CHAT_ID}`,
    });
    expect(mockSendQQMessage).not.toHaveBeenCalled();
  });

  // 【補足】トークン更新の失敗のような一時的な理由で送信経路が解決できない場合、ループは
  // 一時的な失敗（transient）としてエラーになることを確認する（次回以降の再試行に期待できる）。
  // tokenExpiresAt = 0 でトークン期限切れにし、再取得（fetchAccessToken）を失敗させている。
  it('fails the loop when the route block is transient', async () => {
    const { ch, raw } = makeChannel();
    await bindSession(raw);
    raw.tokenExpiresAt = 0;
    mockFetchAccessToken.mockRejectedValue(new Error('token refresh failed'));
    mockPrompt.mockResolvedValue('Scheduled summary');

    await expect(ch.runLoopPrompt(loopJob())).rejects.toMatchObject({
      name: 'ChannelProactiveDeliveryError',
      disposition: 'transient',
      // The retry class is part of the operator-visible message so a route
      // block is distinguishable in /loop inspect's lastError.
      // 日本語
      // 再試行の分類は運用者に見えるメッセージにも含める。そうすれば /loop inspect の lastError で
      // 経路ブロックを見分けられる。
      message: `outgoing route unresolved (transient) for ${CHAT_ID}`,
    });
    expect(mockSendQQMessage).not.toHaveBeenCalled();
  });

  // 【補足】エージェントがストリーミングで返した断片（textChunk）を別途グループへ流さず、
  // 最終結果だけを 1 回送ることを確認する（同じ内容の二重送信防止）。
  // mockPrompt の中で chunk リスナーを呼び、実際のストリーミング中の状態を再現している。
  it('delivers the loop result once, not the streamed chunks as well', async () => {
    const { ch, raw, getChunkListener } = makeChannel();
    await bindSession(raw);
    const chunks = [
      'A'.repeat(1500),
      'B'.repeat(1500),
      'C'.repeat(1500),
      'D'.repeat(1500),
    ];
    const response = chunks.join('');
    mockPrompt.mockImplementation(async () => {
      const emit = getChunkListener();
      expect(emit).toBeDefined();
      for (const chunk of chunks) emit!(SESSION_ID, chunk);
      return response;
    });
    mockSendQQMessage.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => '',
    });

    await expect(ch.runLoopPrompt(loopJob())).resolves.toBe(response);

    // pushProactive is the single delivery arm for an unattended turn: the
    // streamed chunks must not also be flushed to the group.
    // 日本語
    // 無人のターンでは pushProactive が唯一の配信経路である: ストリーミングされた断片を
    // グループへフラッシュしてはならない。
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(mockSendQQMessage.mock.calls[0]![3]).toEqual({
      msg_type: 2,
      markdown: { content: response },
    });
  });

  // 【補足】ゲートウェイから GROUP_DEL_ROBOT イベントが届き、ループの保存先が例外を投げた場合でも、
  // 未処理の Promise 拒否（unhandledRejection）にならず、グループ ID 付きのエラーログが出ることを確認する。
  // 手順:
  //  1. listForChat が「JSON が壊れている」エラーで reject するようにする。
  //  2. stderr をスパイで黙らせ、process の unhandledRejection イベントを監視する。
  //  3. handleGatewayMessage() に DISPATCH（op）/ GROUP_DEL_ROBOT（t）のメッセージを渡す（戻り値は待たない）。
  //  4. setImmediate を 2 回待って非同期処理を進め、ログ内容と unhandledRejection の有無を確認する。
  // デーモンのワーカーで unhandledRejection が起きるとプロセス全体が落ちる恐れがあるため重要。
  it('logs a rejecting loop store from the GROUP_DEL_ROBOT dispatch with the group id', async () => {
    const { ch, raw, controller } = makeChannel();
    await bindSession(raw);
    // The realistic store failure: readJobs() throws on a corrupt file, and
    // the dispatch arm's .catch guard is what keeps it from becoming an
    // unhandled rejection in the daemon worker.
    // 日本語
    // 現実的なストア障害: 壊れたファイルで readJobs() が例外を投げる。ディスパッチ側の .catch による
    // ガードが、それがデーモンのワーカーで未処理の拒否（unhandled rejection）になるのを防いでいる。
    const storeError = new Error(
      'Malformed JSON in /tmp/qwen/loops.json; fix or delete the file.',
    );
    vi.mocked(controller.listForChat).mockRejectedValue(storeError);

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    let logged = '';
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      (
        ch as unknown as {
          handleGatewayMessage(
            msg: Record<string, unknown>,
            onReady: () => void,
          ): void;
        }
      ).handleGatewayMessage(
        {
          op: OpCode.DISPATCH,
          t: 'GROUP_DEL_ROBOT',
          d: {
            group_openid: CHAT_ID,
            op_member_openid: 'admin-1',
            timestamp: Date.now(),
          },
        },
        () => {},
      );
      // Two macrotask turns: the rejection propagates through the handler's
      // awaits and, if unguarded, Node emits unhandledRejection.
      // 日本語
      // マクロタスクを 2 回分進める: 拒否はハンドラ内の await を伝わっていき、ガードが無ければ
      // Node が unhandledRejection を発生させる。
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      logged = stderrSpy.mock.calls.map((call) => String(call[0])).join('');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      stderrSpy.mockRestore();
    }

    expect(unhandled).toEqual([]);
    // The failure line carries the group so a daemon serving several groups
    // can tell whose cleanup was discarded.
    // 日本語
    // 失敗ログにはグループが含まれるので、複数のグループを担当するデーモンでも、どのグループの
    // 後片付けが破棄されたのか分かる。
    expect(logged).toContain(`handleGroupDelRobot failed for group ${CHAT_ID}`);
    expect(logged).toContain(storeError.message);
  });
});
