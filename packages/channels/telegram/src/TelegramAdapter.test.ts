// 【補足】このファイルの役割: Telegram チャネル実装（./TelegramAdapter.ts の TelegramChannel）のユニットテスト。
// TelegramChannel は grammY ライブラリの Bot でロングポーリングし、受信メッセージを共通形式の Envelope に変換して
// ChannelBase（packages/channels/base/src/ChannelBase.ts）へ渡し、エージェントの応答を Telegram に送り返す。
// このテストでは実際の Bot を installFakeBot() の偽物に差し替え、主に次を検証する:
//   1. 「入力中…」表示（typing）の開始・継続・停止とタスクのライフサイクルイベントの対応
//   2. 起動時のコマンドメニュー登録と、その失敗に対する耐性
//   3. 写真・文書・音声の添付ダウンロードと、キャプション/プレースホルダー本文の扱い
//   4. フォーラムトピック（message_thread_id）への返信ルーティング
//   5. 4096 文字上限に合わせた HTML 分割送信と、送信元ラベル（sourceLabel）の付与・エスケープ
//   6. グループでのボットコマンド（/cancel@bot）のメンション判定
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { TelegramChannel } from './TelegramAdapter.js';
import type {
  ChannelAgentBridge,
  ChannelConfig,
  ChannelTaskLifecycleEvent,
  Envelope,
} from '@qwen-code/channel-base';

// 【補足】タスクのライフサイクルイベントのうち 'started' 型から type だけを除いた共通部分の型。
// Extract<Union, 条件> はユニオン型から条件に合うメンバーを取り出し、Omit<T, K> は T からキー K を除く
// （いずれも TypeScript のユーティリティ型）。テストでは共通部分に type を足して各イベントを作る。
type LifecycleBase = Omit<
  Extract<ChannelTaskLifecycleEvent, { type: 'started' }>,
  'type'
>;

// 【補足】Telegram Bot API のメッセージ/エンティティのうち、テストで使う項目だけを抜き出した最小の型。
// message_thread_id はスーパーグループの「フォーラムトピック」ID、entities は bot_command などの書式情報。
type TestTelegramMessage = {
  from: { id: number; first_name: string; last_name?: string };
  chat: { id: number; type: string; title?: string };
  message_thread_id?: number;
  reply_to_message?: { from?: { id: number }; text?: string };
};

type TestTelegramEntity = { type: string; offset: number; length: number };

// 【補足】テスト用サブクラス。protected/private なメソッドをテストから呼べるようにする窓口と、
// 一部の振る舞いの差し替えを持つ:
// - prepareThenHandleInbound(): 本来は「添付ダウンロード等の準備（prepare）→ ChannelBase の受信処理」を行うが、
//   ここでは呼ばれた envelope と prepare 関数を記録するだけにする。テストは記録した prepare を自分で実行し、
//   ダウンロード結果で envelope の本文・添付がどう変わるかを観察する（エージェントまで処理は進めない）。
// - beginTyping / emitLifecycle: typing 表示の開始とライフサイクルイベント受信を直接呼ぶ。
// - buildTestEnvelope / reportInboundErrorForTest: private メソッドを型変換で無理やり呼ぶ。
// - sendTestResponseFromThread: inboundRoute（AsyncLocalStorage。非同期処理をまたいで「今処理中の受信メッセージの
//   トピック ID」を保持する仕組み。Java の ThreadLocal に近い）の中で応答送信を実行する。
// - getInboundErrorSourceLabel(): エラー返信に付ける送信元ラベルを inboundErrorLabel で差し替える。
class TestTelegramChannel extends TelegramChannel {
  inboundErrorLabel?: string;
  readonly inboundPreparations: Array<{
    envelope: Envelope;
    prepare: () => Promise<boolean | void>;
  }> = [];

  protected override async prepareThenHandleInbound(
    envelope: Envelope,
    prepare: () => Promise<boolean | void>,
  ): Promise<void> {
    this.inboundPreparations.push({ envelope, prepare });
  }

  beginTyping(chatId: string): void {
    this.onPromptStart(chatId);
  }

  emitLifecycle(event: ChannelTaskLifecycleEvent): void {
    this.onTaskLifecycle(event);
  }

  buildTestEnvelope(
    msg: TestTelegramMessage,
    text: string,
    entities?: TestTelegramEntity[],
  ): Envelope {
    return (
      this as unknown as {
        buildEnvelope: (
          msg: TestTelegramMessage,
          text: string,
          entities?: TestTelegramEntity[],
        ) => Envelope;
      }
    ).buildEnvelope(msg, text, entities);
  }

  pushTestProactive(
    target: { chatId: string; threadId?: string },
    text: string,
    sourceLabel?: string,
  ) {
    return this.pushProactive(
      { channelName: 'telegram', senderId: '1', ...target },
      text,
      sourceLabel,
    );
  }

  sendTestResponse(
    chatId: string,
    text: string,
    sessionId: string,
    sourceLabel?: string,
  ) {
    return this.sendResponseMessage(chatId, text, sessionId, sourceLabel);
  }

  sendTestResponseFromThread(
    threadId: string | undefined,
    chatId: string,
    text: string,
    sessionId: string,
  ) {
    const inboundRoute = (
      this as unknown as {
        inboundRoute: {
          run<T>(store: { threadId?: string }, callback: () => T): T;
        };
      }
    ).inboundRoute;
    const route = threadId === undefined ? {} : { threadId };
    return inboundRoute.run(route, () =>
      this.sendResponseMessage(chatId, text, sessionId),
    );
  }

  reportInboundErrorForTest(
    inbound: Envelope,
    error: unknown,
    reply: () => Promise<unknown>,
  ): void {
    (
      this as unknown as {
        reportInboundError(
          inbound: Envelope,
          error: unknown,
          reply: () => Promise<unknown>,
        ): void;
      }
    ).reportInboundError(inbound, error, reply);
  }

  protected override getInboundErrorSourceLabel(
    _envelope: Envelope,
  ): string | undefined {
    return this.inboundErrorLabel;
  }
}

const config: ChannelConfig = {
  type: 'telegram',
  token: 'token',
  senderPolicy: 'open',
  allowedUsers: [],
  sessionScope: 'user',
  cwd: process.cwd(),
  groupPolicy: 'disabled',
  dmPolicy: 'open',
  groups: {},
};

// 【補足】テスト用チャネルの生成ヘルパー。ブリッジは空オブジェクト（エージェントは呼ばれない前提）、
// ルーター（セッションと送信先の対応を管理する ChannelBase の部品）は router 引数で差し替え可能。
// ルーターを渡すと ChannelBase はブリッジイベントの自動購読をしない（registerBridgeEvents の既定値）。
function createChannel(
  configOverrides: Partial<ChannelConfig> = {},
  router: unknown = { getTarget: vi.fn() },
): TestTelegramChannel {
  return new TestTelegramChannel(
    'telegram',
    { ...config, ...configOverrides },
    {} as ChannelAgentBridge,
    {
      router: { setChannelRotation: vi.fn(), ...(router as object) } as never,
    },
  );
}

// 【補足】DM（isGroup: false）の受信メッセージを表す Envelope（チャネル共通のメッセージ形式）を作るヘルパー。
function envelope(overrides: Partial<Envelope> = {}): Envelope {
  return {
    channelName: 'telegram',
    senderId: 'user-1',
    senderName: 'User 1',
    chatId: 'chat-1',
    text: 'hello',
    isGroup: false,
    isMentioned: false,
    isReplyToBot: false,
    ...overrides,
  };
}

// 【補足】grammY の Bot の代わりに、必要な API だけを持つ偽 Bot をチャネルの private フィールド bot に差し込む。
// - getMe: ボット自身の情報（username 'qwen_bot'）
// - getFile: 既定では失敗（ダウンロード不可）。成功させたいテストは mockResolvedValue で上書きする
// - setMyCommands: コマンドメニュー登録、sendChatAction: 「入力中…」表示、sendMessage: メッセージ送信
// - on: イベントハンドラー登録（テストは on.mock.calls から 'message:photo' 等のハンドラーを取り出して直接呼ぶ）
// - start/stop: ポーリングの開始・停止
// ReturnType<typeof vi.fn> は「vi.fn() が返すモック関数の型」を表す。
function installFakeBot(channel: TelegramChannel): {
  token: string;
  api: {
    getMe: ReturnType<typeof vi.fn>;
    getFile: ReturnType<typeof vi.fn>;
    setMyCommands: ReturnType<typeof vi.fn>;
    sendChatAction: ReturnType<typeof vi.fn>;
    sendMessage: ReturnType<typeof vi.fn>;
  };
  on: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
} {
  const bot = {
    token: 'token',
    api: {
      getMe: vi.fn().mockResolvedValue({ id: 123, username: 'qwen_bot' }),
      getFile: vi.fn().mockRejectedValue(new Error('download unavailable')),
      setMyCommands: vi.fn().mockResolvedValue(true),
      sendChatAction: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue(undefined),
    },
    on: vi.fn(),
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn(),
  };
  (channel as unknown as { bot: typeof bot }).bot = bot;
  return bot;
}

describe('TelegramChannel', () => {
  // 【補足】QWEN_HOME を一時ディレクトリに向け、添付のダウンロード先などがユーザーの実ホームを汚さないようにする。
  // 全テスト終了後に環境変数を戻し、一時ディレクトリを削除する。
  const qwenHome = mkdtempSync(join(tmpdir(), 'telegram-channel-home-'));

  beforeAll(() => {
    vi.stubEnv('QWEN_HOME', qwenHome);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(qwenHome, { recursive: true, force: true });
  });

  // 【補足】typing 表示は 4 秒ごとの setInterval で再送されるため、偽タイマーで時間を進めて回数を検証する。
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // 【補足】Telegram はユーザーからのメッセージを待たずにボットから送る「プロアクティブ送信」
  // （ループ/定期実行の結果通知など）に対応していること。
  it('supports proactive loop messages', () => {
    const channel = createChannel();

    expect(channel.supportsProactiveSend()).toBe(true);
  });

  // 【補足】切断時に、チャットごとの typing 用タイマー（2 チャット分）をすべて解除し、Bot も停止すること。
  // 解除漏れがあると切断後も sendChatAction が呼ばれ続け、プロセスも終了できなくなる。
  it('clears active typing intervals on disconnect', () => {
    const clearIntervalSpy = vi.spyOn(global, 'clearInterval');
    const channel = createChannel();
    const bot = installFakeBot(channel);

    channel.beginTyping('chat-1');
    channel.beginTyping('chat-2');
    expect(bot.api.sendChatAction).toHaveBeenCalledTimes(2);

    channel.disconnect();

    expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
    expect(bot.stop).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(4000);
    expect(bot.api.sendChatAction).toHaveBeenCalledTimes(2);
  });

  // 【補足】'started' で typing を開始（同じセッションで 2 回来ても 1 回分）、4 秒ごとに再送し、
  // 'completed' / 'failed' などの終了イベントで停止することを確認する。
  // `satisfies` は「型に適合するか検査するが、変数の型は推論結果のまま保つ」演算子（Java には相当なし）。
  it('maps lifecycle start and terminal events to typing', () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);

    const baseEvent = {
      channelName: 'telegram',
      chatId: 'chat-1',
      sessionId: 'session-1',
      messageId: 'message-1',
      identity: { id: 'channel:telegram', displayName: 'telegram' },
      memoryScope: { namespace: 'channel:telegram', mode: 'metadata-only' },
    } satisfies LifecycleBase;

    channel.emitLifecycle({ ...baseEvent, type: 'started' });
    channel.emitLifecycle({ ...baseEvent, type: 'started' });
    expect(bot.api.sendChatAction).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(4000);
    expect(bot.api.sendChatAction).toHaveBeenCalledTimes(2);

    channel.emitLifecycle({ ...baseEvent, type: 'completed' });
    channel.emitLifecycle({
      ...baseEvent,
      type: 'failed',
      error: 'boom',
      phase: 'agent',
    });

    vi.advanceTimersByTime(4000);
    expect(bot.api.sendChatAction).toHaveBeenCalledTimes(2);
  });

  // 【補足】同じチャットで 2 つのセッションが動いている場合、片方が終わっても typing は続き、
  // 両方とも終了（completed / cancelled）して初めて止まること。チャット単位でセッション数を数えている。
  it('keeps typing active until every session in the chat reaches terminal state', () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);

    const baseEvent = {
      channelName: 'telegram',
      chatId: 'chat-1',
      messageId: 'message-1',
      identity: { id: 'channel:telegram', displayName: 'telegram' },
      memoryScope: { namespace: 'channel:telegram', mode: 'metadata-only' },
    } satisfies Omit<LifecycleBase, 'sessionId'>;

    channel.emitLifecycle({
      ...baseEvent,
      sessionId: 'session-1',
      type: 'started',
    });
    channel.emitLifecycle({
      ...baseEvent,
      sessionId: 'session-2',
      type: 'started',
    });
    expect(bot.api.sendChatAction).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(4000);
    expect(bot.api.sendChatAction).toHaveBeenCalledTimes(2);

    channel.emitLifecycle({
      ...baseEvent,
      sessionId: 'session-1',
      type: 'completed',
    });

    vi.advanceTimersByTime(4000);
    expect(bot.api.sendChatAction).toHaveBeenCalledTimes(3);

    channel.emitLifecycle({
      ...baseEvent,
      sessionId: 'session-2',
      type: 'cancelled',
      reason: 'cancel_command',
    });

    vi.advanceTimersByTime(4000);
    expect(bot.api.sendChatAction).toHaveBeenCalledTimes(3);
  });

  // 【補足】セッションが終了イベントを出さずに異常終了（onSessionDied）した場合も typing を止め、
  // ルーターにも死亡を通知すること。これがないと「入力中…」が永遠に表示され続ける。
  it('clears typing when a session dies without a terminal event', () => {
    const handleSessionDied = vi.fn();
    const channel = createChannel({}, { handleSessionDied });
    const bot = installFakeBot(channel);

    channel.emitLifecycle({
      channelName: 'telegram',
      chatId: 'chat-1',
      sessionId: 'session-1',
      messageId: 'message-1',
      identity: { id: 'channel:telegram', displayName: 'telegram' },
      memoryScope: { namespace: 'channel:telegram', mode: 'metadata-only' },
      type: 'started',
    });
    expect(bot.api.sendChatAction).toHaveBeenCalledTimes(1);

    channel.onSessionDied('session-1');

    expect(handleSessionDied).toHaveBeenCalledWith('session-1');

    vi.advanceTimersByTime(4000);
    expect(bot.api.sendChatAction).toHaveBeenCalledTimes(1);
  });

  // 【補足】typing 表示はベストエフォート（失敗しても本処理に影響させない）。sendChatAction が例外を投げても
  // 呼び出し元に伝播せず、タイマーによる再送も続く（2 チャット × 開始時と 4 秒後 = 計 4 回）。
  it('treats typing status API failures as best-effort', () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    bot.api.sendChatAction.mockImplementation(() => {
      throw new Error('telegram unavailable');
    });

    expect(() => channel.beginTyping('chat-1')).not.toThrow();
    expect(() =>
      channel.emitLifecycle({
        channelName: 'telegram',
        chatId: 'chat-2',
        sessionId: 'session-2',
        messageId: 'message-2',
        identity: { id: 'channel:telegram', displayName: 'telegram' },
        memoryScope: { namespace: 'channel:telegram', mode: 'metadata-only' },
        type: 'started',
      }),
    ).not.toThrow();

    vi.advanceTimersByTime(4000);
    expect(bot.api.sendChatAction).toHaveBeenCalledTimes(4);
  });

  // 【補足】connect() で Telegram の「/」コマンドメニューを登録し、その後にポーリングを開始すること。
  // drop_pending_updates: true はボット停止中に溜まった古い更新を捨てる指定。
  // invocationCallOrder（モックの呼び出し通し番号）で呼び出し順を比較している。
  // process.once はシグナルハンドラー登録をモックし、テストプロセスに実ハンドラーを残さないため。
  it('registers the Telegram command menu before polling starts', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    const processOnceSpy = vi.spyOn(process, 'once').mockReturnValue(process);

    await channel.connect();

    expect(bot.api.setMyCommands).toHaveBeenCalledWith([
      { command: 'start', description: 'Show quick-start help' },
      { command: 'help', description: 'Show available commands' },
      { command: 'new', description: 'Start a fresh conversation' },
      { command: 'cancel', description: 'Cancel the running request' },
      { command: 'status', description: 'Show session info' },
    ]);
    expect(bot.start).toHaveBeenCalledWith({ drop_pending_updates: true });
    expect(bot.api.setMyCommands.mock.invocationCallOrder[0]).toBeLessThan(
      bot.start.mock.invocationCallOrder[0],
    );
    expect(processOnceSpy).toHaveBeenCalled();
  });

  // 【補足】受信処理側がキャプションからスキル指定（'/review'）を取り除いて本文を 'inspect this' に
  // 書き換えた（＝ルーティング済み。テストでは envelope.text を直接書き換えて再現）後で prepare() が走っても、ダウンロードの成否にかかわらず
  // 書き換え後の本文が保たれ、'/review' が復活しないことを確認する。
  // 成功時は本文そのまま、失敗時は末尾に「ダウンロード失敗」の注記が追加される。
  // fetch は globalThis.fetch をスパイして偽レスポンスを返す（実際のダウンロードはしない）。
  it.each([
    ['document', true],
    ['document', false],
    ['voice', true],
    ['voice', false],
  ] as const)(
    'preserves the routed %s caption when download succeeds=%s',
    async (kind, succeeds) => {
      const channel = createChannel();
      const bot = installFakeBot(channel);
      bot.api.getFile.mockResolvedValue({ file_path: 'input.bin' });
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: succeeds,
        status: 500,
        arrayBuffer: async () => new Uint8Array([1]).buffer,
      } as Response);
      vi.spyOn(process, 'once').mockReturnValue(process);
      await channel.connect();
      const handler = bot.on.mock.calls.find(
        ([event]) => event === `message:${kind}`,
      )?.[1] as (ctx: unknown) => Promise<void>;
      await handler({
        message: {
          message_id: 1,
          from: { id: 1, first_name: 'User' },
          chat: { id: 1, type: 'private' },
          caption: '/review inspect this',
          [kind]: { file_id: 'file-1', file_name: 'input.bin' },
        },
        api: bot.api,
        reply: vi.fn(),
      });
      const preparation = channel.inboundPreparations[0]!;
      preparation.envelope.text = 'inspect this';
      await preparation.prepare();
      expect(preparation.envelope.text).toMatch(/^inspect this/);
      expect(preparation.envelope.text).not.toContain('/review');
      if (succeeds) {
        expect(preparation.envelope.text).toBe('inspect this');
        rmSync(dirname(preparation.envelope.attachments![0]!.filePath), {
          recursive: true,
        });
      } else {
        expect(preparation.envelope.text).toContain('download failed');
      }
    },
  );

  // 【補足】文書のダウンロードが失敗（偽 Bot の getFile は既定で reject）した場合、キャプションを残したまま
  // 「ファイルを送ったがダウンロードに失敗した」という注記を本文に追記し、モデルに状況を伝える。
  it('preserves the document caption when the download fails', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    vi.spyOn(process, 'once').mockReturnValue(process);
    await channel.connect();
    const handler = bot.on.mock.calls.find(
      ([event]) => event === 'message:document',
    )?.[1] as ((ctx: unknown) => Promise<void>) | undefined;

    expect(handler).toBeDefined();
    await handler!({
      message: {
        message_id: 1,
        from: { id: 1, first_name: 'User' },
        chat: { id: 1, type: 'private' },
        caption: '/review inspect this',
        document: {
          file_id: 'file-1',
          file_name: 'input.txt',
          mime_type: 'text/plain',
        },
      },
      api: bot.api,
      reply: vi.fn(),
    });
    const preparation = channel.inboundPreparations[0]!;

    await preparation.prepare();

    expect(preparation.envelope.text).toBe(
      '/review inspect this\n\n(User sent a file "input.txt" but download failed)',
    );
  });

  // 【補足】ダウンロード成功時は、キャプションがそのまま本文になり、添付（type: 'file'）が付く。
  // 最後に rmSync でダウンロード先の一時ディレクトリを片付ける。
  it('keeps document captions after a successful download', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    bot.api.getFile.mockResolvedValue({ file_path: 'input.txt' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    } as Response);
    vi.spyOn(process, 'once').mockReturnValue(process);
    await channel.connect();
    const handler = bot.on.mock.calls.find(
      ([event]) => event === 'message:document',
    )?.[1] as ((ctx: unknown) => Promise<void>) | undefined;

    await handler!({
      message: {
        message_id: 1,
        from: { id: 1, first_name: 'User' },
        chat: { id: 1, type: 'private' },
        caption: '/review inspect this',
        document: {
          file_id: 'file-1',
          file_name: 'input.txt',
          mime_type: 'text/plain',
        },
      },
      api: bot.api,
      reply: vi.fn(),
    });
    const preparation = channel.inboundPreparations[0]!;
    await preparation.prepare();

    expect(preparation.envelope.text).toBe('/review inspect this');
    expect(preparation.envelope.attachments?.[0]).toMatchObject({
      type: 'file',
      fileName: 'input.txt',
    });
    rmSync(dirname(preparation.envelope.attachments![0]!.filePath), {
      recursive: true,
    });
  });

  // 【補足】音声メッセージも同様に、キャプションを本文として保持し、添付（type: 'audio'）を付ける。
  it('keeps voice captions after a successful download', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    bot.api.getFile.mockResolvedValue({ file_path: 'voice.ogg' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    } as Response);
    vi.spyOn(process, 'once').mockReturnValue(process);
    await channel.connect();
    const handler = bot.on.mock.calls.find(
      ([event]) => event === 'message:voice',
    )?.[1] as ((ctx: unknown) => Promise<void>) | undefined;

    await handler!({
      message: {
        message_id: 1,
        from: { id: 1, first_name: 'User' },
        chat: { id: 1, type: 'private' },
        caption: '/review inspect this',
        voice: { file_id: 'voice-1', mime_type: 'audio/ogg' },
      },
      api: bot.api,
      reply: vi.fn(),
    });
    const preparation = channel.inboundPreparations[0]!;
    await preparation.prepare();

    expect(preparation.envelope.text).toBe('/review inspect this');
    expect(preparation.envelope.attachments?.[0]).toMatchObject({
      type: 'audio',
      mimeType: 'audio/ogg',
    });
    rmSync(dirname(preparation.envelope.attachments![0]!.filePath), {
      recursive: true,
    });
  });

  // 【補足】キャプションなしの音声は、受信直後は '(voice message)' のようなプレースホルダー本文で、
  // syntheticText: true（アダプターが生成した本文でユーザー入力ではない）の印が付く。
  // ダウンロード成功後は添付だけで十分なので、プレースホルダーは消して本文を空にする。
  it('clears a captionless voice placeholder after download', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    bot.api.getFile.mockResolvedValue({ file_path: 'voice.ogg' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    } as Response);
    vi.spyOn(process, 'once').mockReturnValue(process);
    await channel.connect();
    const handler = bot.on.mock.calls.find(
      ([event]) => event === 'message:voice',
    )?.[1] as ((ctx: unknown) => Promise<void>) | undefined;

    await handler!({
      message: {
        message_id: 1,
        from: { id: 1, first_name: 'User' },
        chat: { id: 1, type: 'private' },
        voice: { file_id: 'voice-1', mime_type: 'audio/ogg' },
      },
      api: bot.api,
      reply: vi.fn(),
    });
    const preparation = channel.inboundPreparations[0]!;
    expect(preparation.envelope.syntheticText).toBe(true);
    await preparation.prepare();

    expect(preparation.envelope.text).toBe('');
    expect(preparation.envelope.attachments?.[0]).toMatchObject({
      type: 'audio',
    });
    rmSync(dirname(preparation.envelope.attachments![0]!.filePath), {
      recursive: true,
    });
  });

  // 【補足】キャプションなしの文書も、ダウンロード成功後はプレースホルダー本文を空にする。
  it('clears a captionless document placeholder after a successful download', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    bot.api.getFile.mockResolvedValue({ file_path: 'report.pdf' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    } as Response);
    vi.spyOn(process, 'once').mockReturnValue(process);
    await channel.connect();
    const handler = bot.on.mock.calls.find(
      ([event]) => event === 'message:document',
    )?.[1] as ((ctx: unknown) => Promise<void>) | undefined;

    await handler!({
      message: {
        message_id: 1,
        from: { id: 1, first_name: 'User' },
        chat: { id: 1, type: 'private' },
        document: {
          file_id: 'file-1',
          file_name: 'report.pdf',
          mime_type: 'application/pdf',
        },
      },
      api: bot.api,
      reply: vi.fn(),
    });
    const preparation = channel.inboundPreparations[0]!;
    await preparation.prepare();

    expect(preparation.envelope.text).toBe('');
    expect(preparation.envelope.attachments?.[0]).toMatchObject({
      type: 'file',
      fileName: 'report.pdf',
    });
    rmSync(dirname(preparation.envelope.attachments![0]!.filePath), {
      recursive: true,
    });
  });

  // 【補足】キャプションなしの写真・文書は、受信直後の envelope に syntheticText: true が付くこと
  // （テスト名の $label は各ケースの label を埋め込むプレースホルダー）。
  it.each([
    {
      label: 'photo',
      event: 'message:photo',
      message: { photo: [{ file_id: 'photo-1' }] },
    },
    {
      label: 'document',
      event: 'message:document',
      message: {
        document: {
          file_id: 'file-1',
          file_name: 'report.pdf',
          mime_type: 'application/pdf',
        },
      },
    },
  ])('marks a captionless $label as synthetic', async ({ event, message }) => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    vi.spyOn(process, 'once').mockReturnValue(process);
    await channel.connect();
    const handler = bot.on.mock.calls.find(
      ([registered]) => registered === event,
    )?.[1] as ((ctx: unknown) => Promise<void>) | undefined;

    await handler!({
      message: {
        message_id: 1,
        from: { id: 1, first_name: 'User' },
        chat: { id: 1, type: 'private' },
        ...message,
      },
      api: bot.api,
      reply: vi.fn(),
    });

    expect(channel.inboundPreparations[0]?.envelope.syntheticText).toBe(true);
  });

  // 【補足】キャプションなしでダウンロードが失敗した場合、プレースホルダー（'(image)' 等）は本文から外し、
  // 「〜を送ったがダウンロードに失敗した」という注記だけをモデルに渡す（本文は '\n\n' + 注記 になる）。
  // プレースホルダーと失敗注記が両方入ると、モデルに冗長で紛らわしい入力になるため。
  it.each([
    {
      label: 'photo',
      event: 'message:photo',
      message: { photo: [{ file_id: 'photo-1' }] },
      placeholder: '(image)',
      note: '(User sent an image but download failed)',
    },
    {
      label: 'document',
      event: 'message:document',
      message: {
        document: {
          file_id: 'file-1',
          file_name: 'report.pdf',
          mime_type: 'application/pdf',
        },
      },
      placeholder: '(file: report.pdf)',
      note: '(User sent a file "report.pdf" but download failed)',
    },
    {
      label: 'voice',
      event: 'message:voice',
      message: { voice: { file_id: 'voice-1', mime_type: 'audio/ogg' } },
      placeholder: '(voice message)',
      note: '(User sent a voice message but download failed)',
    },
  ])(
    'drops the $label placeholder from the prompt when the download fails',
    async ({ event, message, placeholder, note }) => {
      const channel = createChannel();
      const bot = installFakeBot(channel);
      vi.spyOn(process, 'once').mockReturnValue(process);
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      await channel.connect();
      const handler = bot.on.mock.calls.find(
        ([registered]) => registered === event,
      )?.[1] as ((ctx: unknown) => Promise<void>) | undefined;

      await handler!({
        message: {
          message_id: 1,
          from: { id: 1, first_name: 'User' },
          chat: { id: 1, type: 'private' },
          ...message,
        },
        api: bot.api,
        reply: vi.fn(),
      });
      const preparation = channel.inboundPreparations[0]!;
      await preparation.prepare();

      expect(preparation.envelope.text).not.toContain(placeholder);
      expect(preparation.envelope.text).toBe(`\n\n${note}`);
    },
  );

  // 【補足】キャプション付きの写真は、キャプションがユーザー本人の入力なので syntheticText を付けない。
  it('keeps a photo caption as user-authored text', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    vi.spyOn(process, 'once').mockReturnValue(process);
    await channel.connect();
    const handler = bot.on.mock.calls.find(
      ([event]) => event === 'message:photo',
    )?.[1] as ((ctx: unknown) => Promise<void>) | undefined;

    await handler!({
      message: {
        message_id: 1,
        from: { id: 1, first_name: 'User' },
        chat: { id: 1, type: 'private' },
        caption: 'inspect this photo',
        photo: [{ file_id: 'photo-1' }],
      },
      api: bot.api,
      reply: vi.fn(),
    });

    expect(channel.inboundPreparations[0]?.envelope.text).toBe(
      'inspect this photo',
    );
    expect(
      channel.inboundPreparations[0]?.envelope.syntheticText,
    ).toBeUndefined();
  });

  // 【補足】コマンドメニュー登録は付加機能なので、失敗しても警告を stderr に出すだけで起動（ポーリング開始）は続ける。
  it('continues startup when Telegram command menu registration fails', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    bot.api.setMyCommands.mockRejectedValue(new Error('bot api down'));
    vi.spyOn(process, 'once').mockReturnValue(process);
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    await channel.connect();

    expect(bot.start).toHaveBeenCalledWith({ drop_pending_updates: true });
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to register bot commands'),
    );
  });

  // 【補足】受信処理でエラーが起きた際の謝罪メッセージは、元メッセージのフォーラムトピック（threadId 42）へ、
  // 送信元ラベル '[review]' 付きで Bot API から直接送る。grammY の ctx.reply（reply）では
  // トピックやラベルを正しく扱えないため使わない【推測】。Promise.resolve() を await して非同期送信の完了を待つ。
  it('routes attributed inbound failures through the originating topic', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    const reply = vi.fn().mockResolvedValue(undefined);
    channel.inboundErrorLabel = '[review]';
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    channel.reportInboundErrorForTest(
      envelope({ chatId: '2', threadId: '42' }),
      new Error('agent unavailable'),
      reply,
    );
    await Promise.resolve();

    expect(bot.api.sendMessage).toHaveBeenCalledWith(
      '2',
      '[review] Sorry, something went wrong processing your message.',
      { parse_mode: 'HTML', message_thread_id: 42 },
    );
    expect(reply).not.toHaveBeenCalled();
  });

  // 【補足】写真ハンドラーはその場でダウンロードせず、まず prepareThenHandleInbound() に envelope と
  // prepare（ダウンロード処理）を渡すこと。prepare を実行して初めて getFile が呼ばれる。
  // こうすることでダウンロードも受信ルーティング（トピック情報の保持・順序制御）の内側で行われる。
  it('enters inbound routing before downloading a photo', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    vi.spyOn(process, 'once').mockReturnValue(process);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await channel.connect();
    const photoHandler = bot.on.mock.calls.find(
      ([event]) => event === 'message:photo',
    )?.[1] as ((context: unknown) => Promise<void>) | undefined;
    expect(photoHandler).toBeDefined();

    await photoHandler?.({
      message: {
        message_id: 1,
        from: { id: 1, first_name: 'User' },
        chat: { id: 2, type: 'private' },
        photo: [{ file_id: 'photo-1' }],
      },
      api: bot.api,
      reply: vi.fn().mockResolvedValue(undefined),
    });

    expect(channel.inboundPreparations).toHaveLength(1);
    expect(bot.api.getFile).not.toHaveBeenCalled();
    const prepare = channel.inboundPreparations[0]?.prepare;
    expect(prepare).toEqual(expect.any(Function));
    await prepare?.();
    expect(bot.api.getFile).toHaveBeenCalledWith('photo-1');
  });

  // 【補足】/start はエージェントに渡さず、チャネル内で案内メッセージを返す（ローカルコマンド）。
  it('handles /start locally', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);

    await channel.handleInbound(envelope({ text: '/start' }));

    expect(bot.api.sendMessage).toHaveBeenCalledWith(
      'chat-1',
      expect.stringContaining('Qwen Code Telegram bot'),
      { parse_mode: 'HTML' },
    );
  });

  // 【補足】Telegram アプリの「開始（Start）」ボタンは bot_command エンティティ付きの '/start' テキストとして届く。
  // 'message:text' ハンドラー経由でも案内が返ることを確認する。vi.waitFor() は条件が満たされるまで再試行して待つ。
  it('handles the Telegram Start button', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    vi.spyOn(process, 'once').mockReturnValue(process);
    await channel.connect();
    const handler = bot.on.mock.calls.find(
      ([event]) => event === 'message:text',
    )?.[1] as ((ctx: unknown) => Promise<void>) | undefined;

    await handler?.({
      message: {
        message_id: 1,
        from: { id: 1, first_name: 'User' },
        chat: { id: 1, type: 'private' },
        text: '/start',
        entities: [{ type: 'bot_command', offset: 0, length: 6 }],
      },
      reply: vi.fn().mockResolvedValue(undefined),
    });

    await vi.waitFor(() => expect(bot.api.sendMessage).toHaveBeenCalled());
    expect(bot.api.sendMessage).toHaveBeenCalledWith(
      '1',
      expect.stringContaining('Use /help'),
      { parse_mode: 'HTML' },
    );
    expect(String(bot.api.sendMessage.mock.calls[0]?.[1])).toContain(
      'Send any message to chat with Qwen Code.',
    );
  });

  // 【補足】フォーラムトピック内で送られたコマンドへの返信は、同じトピック（message_thread_id: 42）に返す。
  // threadId を付け忘れると、返信がグループの「General」トピックに出てしまう。
  it('sends command replies back to the Telegram forum topic', async () => {
    const channel = createChannel({
      groupPolicy: 'open',
      groups: { '*': { requireMention: false } },
    });
    const bot = installFakeBot(channel);

    await channel.handleInbound(
      envelope({
        chatId: '2',
        threadId: '42',
        text: '/start',
        isGroup: true,
      }),
    );

    expect(bot.api.sendMessage).toHaveBeenCalledWith(
      '2',
      expect.stringContaining('Qwen Code Telegram bot'),
      { parse_mode: 'HTML', message_thread_id: 42 },
    );
  });

  // 【補足】エージェントの応答は、ルーターがセッション ID から引いた送信先（getTarget）のトピックへ返す。
  it('sends agent responses back to their routed Telegram forum topic', async () => {
    const router = {
      getTarget: vi.fn().mockReturnValue({
        channelName: 'telegram',
        senderId: 'user-1',
        chatId: '2',
        threadId: '42',
      }),
    };
    const channel = createChannel({}, router);
    const bot = installFakeBot(channel);

    await channel.sendTestResponse('2', 'topic response', 'session-1');

    expect(router.getTarget).toHaveBeenCalledWith('session-1');
    expect(bot.api.sendMessage).toHaveBeenCalledWith('2', expect.any(String), {
      parse_mode: 'HTML',
      message_thread_id: 42,
    });
  });

  // 【補足】長い応答は Telegram の上限 4096 文字以内のチャンクに分割して送る。送信元ラベル（どのスキル/
  // ループからの応答かを示す接頭辞）は全チャンクの先頭に付け、HTML として送るので '<' '&' '>' をエスケープする。
  // `/u` フラグは正規表現の Unicode モード。
  it('escapes and repeats the source label on every bounded HTML chunk', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    const sourceLabel = '[review_*<&>]';
    const text = Array.from(
      { length: 80 },
      (_, index) => `paragraph ${index}: ${'x'.repeat(80)}`,
    ).join('\n');

    await channel.sendTestResponse('2', text, 'session-1', sourceLabel);

    const chunks = bot.api.sendMessage.mock.calls.map((call) => call[1]);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk).toMatch(/^\[review_\*&lt;&amp;&gt;\] /u);
      expect(chunk.length).toBeLessThanOrEqual(4096);
    }
  });

  // 【補足】本文 4090 文字は単体では上限内だが、ラベルを足すと 4096 を超える境界ケース。
  // 2 チャンクに分かれ、ラベルを除いて連結すると元の本文に戻ること（文字の欠落・重複がない）を確認する。
  it('keeps a near-limit labeled response as bounded HTML', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    const text = 'x'.repeat(4090);

    await channel.sendTestResponse('2', text, 'session-1', '[review]');

    const calls = bot.api.sendMessage.mock.calls;
    expect(calls).toHaveLength(2);
    expect(
      calls
        .map((call) => call[1])
        .join('')
        .replaceAll('[review] ', ''),
    ).toBe(text);
    for (const [, chunk, options] of calls) {
      expect(chunk).toMatch(/^\[review\] /u);
      expect(chunk.length).toBeLessThanOrEqual(4096);
      expect(options).toEqual({ parse_mode: 'HTML' });
    }
  });

  // 【補足】改行のない 5000 文字の 1 行を含むコードブロックでも、行の途中で強制分割して上限内に収めること。
  // HTML タグ（<pre> 等）を取り除いて連結すると元の内容に戻ることで、内容の欠落がないと確認する。
  it('keeps a labeled code block with one oversized line as bounded HTML', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    const text = `\`\`\`text\n${'x'.repeat(5000)}\n\`\`\``;

    await channel.sendTestResponse('2', text, 'session-1', '[review]');

    const calls = bot.api.sendMessage.mock.calls;
    expect(calls.length).toBeGreaterThan(1);
    expect(
      calls
        .map((call) => call[1].replace(/^\[review\] /u, ''))
        .join('')
        .replace(/<[^>]+>/gu, ''),
    ).toBe(`${'x'.repeat(5000)}\n`);
    for (const [, chunk, options] of calls) {
      expect(chunk).toMatch(/^\[review\] /u);
      expect(chunk.length).toBeLessThanOrEqual(4096);
      expect(options).toEqual({ parse_mode: 'HTML' });
    }
  });

  // 【補足】後ろのチャンクが分割を必要としても、前のチャンクの書式（**bold** → <b>）は HTML のまま保たれること。
  // 1 つでも長すぎると全体をプレーンテキストに落とす、といった劣化をしないことの確認。
  it('preserves safe HTML when a later labeled chunk needs splitting', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    const text = `**bold first**\n\n${'x'.repeat(4090)}`;

    await channel.sendTestResponse('2', text, 'session-1', '[review]');

    const calls = bot.api.sendMessage.mock.calls;
    expect(calls[0]).toEqual([
      '2',
      '[review] <b>bold first</b>\n\n',
      { parse_mode: 'HTML' },
    ]);
    for (const [, chunk, options] of calls) {
      expect(chunk).toMatch(/^\[review\] /u);
      expect(chunk.length).toBeLessThanOrEqual(4096);
      expect(options).toEqual({ parse_mode: 'HTML' });
    }
  });

  // 【補足】ラベルなしの場合も同様に、先頭チャンクの HTML 書式を保ちつつ、全チャンクが上限内であること。
  it('preserves unlabeled HTML when a later chunk is oversized', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    const text = `**bold first**\n\n${'x'.repeat(5000)}`;

    await channel.sendTestResponse('2', text, 'session-1');

    expect(bot.api.sendMessage).toHaveBeenNthCalledWith(
      1,
      '2',
      '<b>bold first</b>\n\n',
      { parse_mode: 'HTML' },
    );
    const calls = bot.api.sendMessage.mock.calls;
    expect(
      calls
        .map((call) => call[1])
        .join('')
        .replace(/<[^>]+>/gu, ''),
    ).toBe(`bold first\n\n${'x'.repeat(5000)}`);
    for (const [, chunk, options] of calls) {
      expect(chunk.length).toBeLessThanOrEqual(4096);
      expect(options).toEqual({ parse_mode: 'HTML' });
    }
  });

  // 【補足】HTML 送信が拒否された（パースエラー等）場合はプレーンテキストで再送する（parse_mode なし）。
  // そのときラベルはエスケープ前の元の文字列 '[review_*<&>]' に戻すこと（&lt; などが見えてしまわないように）。
  it('restores the plain source label when an HTML send falls back', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);
    bot.api.sendMessage
      .mockRejectedValueOnce(new Error('HTML rejected'))
      .mockResolvedValueOnce(undefined);

    await channel.sendTestResponse('2', 'result', 'session-1', '[review_*<&>]');

    expect(bot.api.sendMessage).toHaveBeenNthCalledWith(
      2,
      '2',
      '[review_*<&>] result',
      undefined,
    );
  });

  // 【補足】ルーターに記録されたセッションの送信先（トピック 42）は古い可能性がある。現在処理中の受信メッセージの
  // トピック（inboundRoute に保持）があればそれを優先する:
  //   1. トピック 43 からの受信中 → 43 に返信
  //   2. トピックなし（General）からの受信中 → message_thread_id を付けない（42 にはしない）
  it('prefers the current inbound topic over a stale session route', async () => {
    const router = {
      getTarget: vi.fn().mockReturnValue({
        channelName: 'telegram',
        senderId: 'user-1',
        chatId: '2',
        threadId: '42',
      }),
    };
    const channel = createChannel({}, router);
    const bot = installFakeBot(channel);

    await channel.sendTestResponseFromThread(
      '43',
      '2',
      'new topic response',
      'session-1',
    );
    await channel.sendTestResponseFromThread(
      undefined,
      '2',
      'general response',
      'session-1',
    );

    expect(bot.api.sendMessage).toHaveBeenNthCalledWith(
      1,
      '2',
      expect.any(String),
      { parse_mode: 'HTML', message_thread_id: 43 },
    );
    expect(bot.api.sendMessage).toHaveBeenNthCalledWith(
      2,
      '2',
      expect.any(String),
      { parse_mode: 'HTML' },
    );
  });

  // 【補足】グループでは、宛先付きのコマンド '/cancel@qwen_bot' だけをこのボットへのメンションとみなす。
  // 宛先なしの '/cancel' や他ボット宛ての '/cancel@other_bot' はメンション扱いしない
  // （グループ内の複数ボットが同じコマンドに反応してしまうのを防ぐ）。
  it('only treats addressed Telegram bot commands as mentions in groups', () => {
    const channel = createChannel();
    installFakeBot(channel);
    (channel as unknown as { botUsername: string }).botUsername = 'qwen_bot';

    const directCommand = channel.buildTestEnvelope(
      {
        from: { id: 1, first_name: 'User' },
        chat: { id: 2, type: 'group' },
      },
      '/cancel',
      [{ type: 'bot_command', offset: 0, length: 7 }],
    );
    const addressedCommand = channel.buildTestEnvelope(
      {
        from: { id: 1, first_name: 'User' },
        chat: { id: 2, type: 'group' },
      },
      '/cancel@qwen_bot',
      [{ type: 'bot_command', offset: 0, length: 16 }],
    );
    const otherBotCommand = channel.buildTestEnvelope(
      {
        from: { id: 1, first_name: 'User' },
        chat: { id: 2, type: 'group' },
      },
      '/cancel@other_bot',
      [{ type: 'bot_command', offset: 0, length: 17 }],
    );

    expect(directCommand.isMentioned).toBe(false);
    expect(addressedCommand.isMentioned).toBe(true);
    expect(otherBotCommand.isMentioned).toBe(false);
  });

  // 【補足】Telegram の数値 message_thread_id は、Envelope では文字列の threadId として保持される。
  it('preserves Telegram forum topic ids in envelopes', () => {
    const channel = createChannel();

    const topicMessage = channel.buildTestEnvelope(
      {
        from: { id: 1, first_name: 'User' },
        chat: { id: 2, type: 'supergroup' },
        message_thread_id: 42,
      },
      'topic message',
    );

    expect(topicMessage.threadId).toBe('42');
  });

  // 【補足】グループ/スーパーグループのタイトルは chatName に入る。DM（private）では title があっても無視する。
  it('preserves group and supergroup display names in envelopes', () => {
    const channel = createChannel();

    const groupMessage = channel.buildTestEnvelope(
      {
        from: { id: 1, first_name: 'User' },
        chat: { id: 2, type: 'group', title: 'Project Group' },
      },
      'group message',
    );
    const supergroupMessage = channel.buildTestEnvelope(
      {
        from: { id: 1, first_name: 'User' },
        chat: { id: 3, type: 'supergroup', title: 'Project Supergroup' },
      },
      'supergroup message',
    );
    const privateMessage = channel.buildTestEnvelope(
      {
        from: { id: 1, first_name: 'User' },
        chat: { id: 1, type: 'private', title: 'Ignored Title' },
      },
      'direct message',
    );

    expect(groupMessage.chatName).toBe('Project Group');
    expect(supergroupMessage.chatName).toBe('Project Supergroup');
    expect(privateMessage.chatName).toBeUndefined();
  });

  // 【補足】プロアクティブ送信も、送信先に threadId があればそのトピックに送ること。
  it('sends proactive messages back to the Telegram forum topic', async () => {
    const channel = createChannel();
    const bot = installFakeBot(channel);

    await channel.pushTestProactive(
      { chatId: '2', threadId: '42' },
      'topic response',
    );

    expect(bot.api.sendMessage).toHaveBeenCalledWith('2', expect.any(String), {
      parse_mode: 'HTML',
      message_thread_id: 42,
    });
  });

  // 【補足】メンション必須（requireMention: true）のグループでは、宛先なしの '/cancel' はゲートで止まり、
  // セッション検索（router.getSession）も返信も起きない。'/cancel@qwen_bot' ならゲートを通過し、
  // 実行中のリクエストがないので「No request is currently running.」と返す。
  it('does not let bare bot commands pass mention-gated groups', async () => {
    const router = { getSession: vi.fn().mockReturnValue(undefined) };
    const channel = createChannel(
      {
        groupPolicy: 'open',
        groups: { '*': { requireMention: true } },
      },
      router,
    );
    const bot = installFakeBot(channel);
    (channel as unknown as { botUsername: string }).botUsername = 'qwen_bot';
    const groupMessage = {
      from: { id: 1, first_name: 'User' },
      chat: { id: 2, type: 'group' },
    };

    await channel.handleInbound(
      channel.buildTestEnvelope(groupMessage, '/cancel', [
        { type: 'bot_command', offset: 0, length: 7 },
      ]),
    );

    expect(router.getSession).not.toHaveBeenCalled();
    expect(bot.api.sendMessage).not.toHaveBeenCalled();

    await channel.handleInbound(
      channel.buildTestEnvelope(groupMessage, '/cancel@qwen_bot', [
        { type: 'bot_command', offset: 0, length: 16 },
      ]),
    );

    expect(router.getSession).toHaveBeenCalledWith(
      'telegram',
      '1',
      '2',
      undefined,
      undefined,
    );
    expect(bot.api.sendMessage).toHaveBeenCalledWith(
      '2',
      'No request is currently running.',
      { parse_mode: 'HTML' },
    );
  });
});
