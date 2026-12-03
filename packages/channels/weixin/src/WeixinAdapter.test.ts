import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// 【補足】このファイルの役割: WeixinAdapter.ts の WeixinChannel（WeChat 用チャネルアダプター）を検証する。
// WeixinChannel は @qwen-code/channel-base の ChannelBase を継承し、WeChat とエージェントの間を仲介する。主な検証対象:
// 1. 受信: startPollLoop の onMessage で受けたメッセージを Envelope（共通メッセージ形式）に変換する処理
//    （syntheticText の引き継ぎ、画像ダウンロード失敗時の代替テキスト）
// 2. 送信: 帰属ラベル（"[task名]" 等）の付与と [IMAGE: パス] マーカーの扱い
// 3. 「入力中…」表示（typing indicator）: タスクのライフサイクルイベント（started/completed/cancelled）に応じて
//    TYPING/CANCEL を送り、ターン中は 4 秒ごとに再送（keepalive）し、10 分で打ち切る（backstop）
// 依存モジュール（api/send/monitor/media/accounts）はすべて vi.mock で差し替え、通信は行わない。
// 偽タイマー（vi.useFakeTimers）で keepalive の時間経過を制御する。
//
// 【補足】vi.hoisted() で作ったモックは vi.mock のファクトリー内から参照できる（vi.mock はファイル先頭へ巻き上げられるため）。
const apiMocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  sendTyping: vi.fn(),
}));
const sendMocks = vi.hoisted(() => ({
  sendText: vi.fn().mockResolvedValue(undefined),
  sendImage: vi.fn().mockResolvedValue(undefined),
}));
const monitorMocks = vi.hoisted(() => ({
  startPollLoop: vi.fn().mockResolvedValue(undefined),
}));
const mediaMocks = vi.hoisted(() => ({
  downloadAndDecrypt: vi.fn(),
}));
const accountMocks = vi.hoisted(() => ({
  loadAccount: vi.fn(() => ({ token: 'token', baseUrl: 'https://wx.invalid' })),
}));

// 【補足】各モジュールは importActual で本物を読み込んだうえで、一部の関数だけをモックに置き換えている
// （部分モック）。型や定数（MessageType 等）は本物のまま使える。
vi.mock('./monitor.js', async () => {
  const actual =
    await vi.importActual<typeof import('./monitor.js')>('./monitor.js');
  return { ...actual, startPollLoop: monitorMocks.startPollLoop };
});

vi.mock('./accounts.js', async () => {
  const actual =
    await vi.importActual<typeof import('./accounts.js')>('./accounts.js');
  return { ...actual, loadAccount: accountMocks.loadAccount };
});

vi.mock('./api.js', async () => {
  const actual = await vi.importActual<typeof import('./api.js')>('./api.js');
  return {
    ...actual,
    getConfig: apiMocks.getConfig,
    sendTyping: apiMocks.sendTyping,
  };
});

vi.mock('./send.js', async () => {
  const actual = await vi.importActual<typeof import('./send.js')>('./send.js');
  return {
    ...actual,
    sendText: sendMocks.sendText,
    sendImage: sendMocks.sendImage,
  };
});

vi.mock('./media.js', async () => {
  const actual =
    await vi.importActual<typeof import('./media.js')>('./media.js');
  return { ...actual, downloadAndDecrypt: mediaMocks.downloadAndDecrypt };
});

import { TYPING_KEEPALIVE_MAX_MS, WeixinChannel } from './WeixinAdapter.js';
import { TypingStatus } from './types.js';
import type { ParsedMessage } from './monitor.js';
import type {
  ChannelAgentBridge,
  ChannelConfig,
  ChannelTaskLifecycleEvent,
  Envelope,
} from '@qwen-code/channel-base';

// 【補足】ライフサイクルイベントのユニオン型から 'started' の型だけを取り出し（Extract）、
// type フィールドを除いた（Omit）型。テストで共通部分を作り、type だけ後から足すために使う。
type LifecycleBase = Omit<
  Extract<ChannelTaskLifecycleEvent, { type: 'started' }>,
  'type'
>;

// 【補足】テスト用のサブクラス。protected メソッドを外から呼べるようにし、受信処理の結果を観測可能にする:
// - prepareThenHandleInbound: 本来はエージェントへ渡す処理だが、prepare（画像ダウンロード等の前処理）だけ実行して
//   Envelope を inboundEnvelopes に溜める
// - emitLifecycle: protected の onTaskLifecycle を呼び出す窓口
// - sendAttributed: 帰属ラベル付き送信（sendThreadMessage）を呼び出す窓口
class TestWeixinChannel extends WeixinChannel {
  readonly inboundEnvelopes: Envelope[] = [];

  protected override async prepareThenHandleInbound(
    envelope: Envelope,
    prepare: () => Promise<boolean | void>,
  ): Promise<void> {
    if ((await prepare()) === false) return;
    this.inboundEnvelopes.push(envelope);
  }

  emitLifecycle(event: ChannelTaskLifecycleEvent): void {
    this.onTaskLifecycle(event);
  }

  sendAttributed(chatId: string, text: string, sourceLabel: string) {
    return this.sendThreadMessage(chatId, undefined, text, sourceLabel);
  }
}

const config: ChannelConfig = {
  type: 'weixin',
  token: 'token',
  senderPolicy: 'open',
  allowedUsers: [],
  sessionScope: 'user',
  cwd: process.cwd(),
  groupPolicy: 'disabled',
  dmPolicy: 'open',
  groups: {},
};

// 【補足】ChannelAgentBridge（エージェント本体との橋渡し）の偽物を EventEmitter に必要なメソッドを足して作り、
// テスト用チャネルを生成する。設定は上の config に configOverrides を上書きしたもの。
function createChannel(
  configOverrides: Partial<ChannelConfig> = {},
): TestWeixinChannel {
  const bridge = Object.assign(new EventEmitter(), {
    newSession: vi.fn(),
    loadSession: vi.fn(),
    prompt: vi.fn(),
    cancelSession: vi.fn(),
    availableCommands: [],
  });

  return new TestWeixinChannel(
    'weixin',
    { ...config, ...configOverrides },
    bridge as unknown as ChannelAgentBridge,
  );
}

// 【補足】外から resolve/reject できる Promise（deferred）を作るヘルパー。
// 「setTyping の応答が遅れて返ってくる」といった非同期の競合状態（race condition）を、テスト側で任意のタイミングで再現するのに使う。
// `let resolve!:` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
function deferredPromise<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('WeixinChannel', () => {
  beforeEach(() => {
    apiMocks.getConfig.mockReset();
    apiMocks.sendTyping.mockReset();
    sendMocks.sendText.mockClear();
    sendMocks.sendImage.mockClear();
    monitorMocks.startPollLoop.mockClear();
    mediaMocks.downloadAndDecrypt.mockReset();
    vi.useFakeTimers();
  });

  // 【補足】受信メッセージの syntheticText（本文が合成されたプレースホルダーかどうか）が Envelope に引き継がれることを確認する。
  // 画像/ファイルのみのメッセージは true、ユーザーが実際に入力したテキスト（"/review ..." のようなコマンド風文字列を含む）は undefined。
  // これにより、合成された "(image)" 等が誤ってスラッシュコマンドとして解釈されるのを防げる。
  // connect() 後に startPollLoop モックへ渡された onMessage コールバックを取り出し、直接呼び出して受信を模擬している。
  it.each([
    {
      label: 'a caption-less image',
      msg: { text: '(image)', syntheticText: true as const },
      synthetic: true,
    },
    {
      label: 'a caption-less file',
      msg: { text: '(file: report.pdf)', syntheticText: true as const },
      synthetic: true,
    },
    {
      label: 'text the user typed',
      msg: { text: '/review inspect this' },
      synthetic: undefined,
    },
  ])(
    'preserves the synthetic marker for $label',
    async ({ msg, synthetic }) => {
      const channel = createChannel();
      await channel.connect();
      const onMessage = monitorMocks.startPollLoop.mock.calls[0]?.[0]
        ?.onMessage as (parsed: ParsedMessage) => Promise<void>;

      await onMessage({ fromUserId: 'user-1', messageId: 'm-1', ...msg });

      expect(channel.inboundEnvelopes[0]?.syntheticText).toBe(synthetic);
    },
  );

  // 【補足】画像のダウンロード/復号に失敗したとき、"(image)" のままエージェントに渡すのではなく
  // "(User sent an image but download failed)" に置き換え、画像データ（imageBase64）は付けないことを確認する。
  // エージェントが「画像を受け取ったのに見えない」理由を理解できるようにするため。
  it('replaces a captionless image placeholder when the download fails', async () => {
    mediaMocks.downloadAndDecrypt.mockRejectedValue(
      new Error('download unavailable'),
    );
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const channel = createChannel();
    await channel.connect();
    const onMessage = monitorMocks.startPollLoop.mock.calls[0]?.[0]
      ?.onMessage as (parsed: ParsedMessage) => Promise<void>;

    await onMessage({
      fromUserId: 'user-1',
      messageId: 'm-image-failure',
      text: '(image)',
      syntheticText: true,
      image: { encryptQueryParam: 'query', aesKey: 'key' },
    });

    await vi.waitFor(() => expect(channel.inboundEnvelopes).toHaveLength(1));
    expect(channel.inboundEnvelopes[0]?.text).toBe(
      '(User sent an image but download failed)',
    );
    expect(channel.inboundEnvelopes[0]?.imageBase64).toBeUndefined();
  });

  // 【補足】以下 3 つは帰属ラベル付き送信の検証。
  // - インラインコード内の `[IMAGE: ...]` は画像送信指示ではなくただの文字列として扱い、ラベルはマークダウン変換（projection）の後に付ける
  // - マークダウン変換後に本文が空になっても、画像を送る場合はラベルだけのテキストを送って誰の返答か分かるようにする
  // - ラベル中のアンダースコア（fix_bug_2）が斜体記法と誤認されて消されない
  it('applies attribution only after raw image-marker projection', async () => {
    const channel = createChannel();

    await channel.sendAttributed(
      'user-1',
      '`[IMAGE: example.png]` remains text',
      '[review_*]',
    );

    expect(sendMocks.sendImage).not.toHaveBeenCalled();
    expect(sendMocks.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'user-1',
        text: '[review_*] [IMAGE: example.png] remains text',
      }),
    );
  });

  it('attributes images when markdown projection leaves no visible text', async () => {
    const channel = createChannel();

    await channel.sendAttributed(
      'user-1',
      '```\n```\n[IMAGE: example.png]',
      '[review]',
    );

    expect(sendMocks.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'user-1',
        text: '[review]',
      }),
    );
    expect(sendMocks.sendImage).toHaveBeenCalled();
  });

  it('preserves underscores in attributed task names', async () => {
    const channel = createChannel();

    await channel.sendAttributed(
      'user-1',
      '**Here** is the result.',
      '[fix_bug_2]',
    );

    expect(sendMocks.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'user-1',
        text: '[fix_bug_2] Here is the result.',
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】ここから「入力中」表示のテスト。setTyping をモックに差し替え、呼び出し回数と引数を観測する。
  // started が 2 回来ても TYPING は 1 回だけ、cancelled で CANCEL（false）、その後の completed では二重に送らないことを確認する。
  // `satisfies LifecycleBase` は型チェックだけ行い、変数の型自体は推論結果のまま保つ TypeScript の構文。
  it('maps lifecycle start and terminal events to typing state', () => {
    const channel = createChannel();
    const setTyping = vi.fn().mockResolvedValue(undefined);
    (channel as unknown as { setTyping: typeof setTyping }).setTyping =
      setTyping;

    const baseEvent = {
      channelName: 'weixin',
      chatId: 'user-1',
      sessionId: 'session-1',
      messageId: 'message-1',
      identity: { id: 'channel:weixin', displayName: 'weixin' },
      memoryScope: { namespace: 'channel:weixin', mode: 'metadata-only' },
    } satisfies LifecycleBase;

    channel.emitLifecycle({ ...baseEvent, type: 'started' });
    channel.emitLifecycle({ ...baseEvent, type: 'started' });
    channel.emitLifecycle({ ...baseEvent, type: 'cancelled', reason: 'clear' });
    channel.emitLifecycle({ ...baseEvent, type: 'completed' });

    expect(setTyping).toHaveBeenNthCalledWith(1, 'user-1', true);
    expect(setTyping).toHaveBeenNthCalledWith(2, 'user-1', false);
    expect(setTyping).toHaveBeenCalledTimes(2);
  });

  // 【補足】setTyping を差し替えず api 層（getConfig/sendTyping）をモックした状態で、最初の sendTyping が失敗しても
  // セッションはアクティブなまま残り、4 秒後の keepalive で再送されることを確認する。
  it('retries a failed initial typing request while the session is active', async () => {
    const channel = createChannel();
    const chatId = 'user-retry';
    const activeTypingSessions = (
      channel as unknown as {
        activeTypingSessions: Map<string, Map<string, number>>;
      }
    ).activeTypingSessions;

    apiMocks.getConfig.mockResolvedValue({ typing_ticket: 'ticket-1' });
    apiMocks.sendTyping
      .mockRejectedValueOnce(new Error('send failed'))
      .mockResolvedValueOnce({});

    const baseEvent = {
      channelName: 'weixin',
      chatId,
      sessionId: 'session-2',
      messageId: 'message-2',
      identity: { id: 'channel:weixin', displayName: 'weixin' },
      memoryScope: { namespace: 'channel:weixin', mode: 'metadata-only' },
    } satisfies LifecycleBase;

    channel.emitLifecycle({ ...baseEvent, type: 'started' });

    await vi.waitFor(() => {
      expect(apiMocks.sendTyping).toHaveBeenCalledTimes(1);
      expect(activeTypingSessions.get(chatId)?.has('session-2')).toBe(true);
    });

    await vi.advanceTimersByTimeAsync(4000);
    await vi.waitFor(() => {
      expect(apiMocks.sendTyping).toHaveBeenCalledTimes(2);
    });
  });

  // 【補足】同じチャットで複数セッションが同時に動いている場合、1 つが終わっても他が動いている間は
  // CANCEL を送らず、最後のセッションが終わったときに初めて CANCEL することを確認する（chatId → セッション集合で管理）。
  it('keeps typing until every session in the same chat terminates', () => {
    const channel = createChannel();
    const setTyping = vi.fn().mockResolvedValue(true);
    (channel as unknown as { setTyping: typeof setTyping }).setTyping =
      setTyping;
    const base = {
      channelName: 'weixin',
      chatId: 'shared-chat',
      messageId: 'message',
      identity: { id: 'channel:weixin', displayName: 'weixin' },
      memoryScope: { namespace: 'channel:weixin', mode: 'metadata-only' },
    } satisfies Omit<LifecycleBase, 'sessionId'>;

    channel.emitLifecycle({ ...base, sessionId: 'session-a', type: 'started' });
    channel.emitLifecycle({ ...base, sessionId: 'session-b', type: 'started' });
    channel.emitLifecycle({
      ...base,
      sessionId: 'session-a',
      type: 'completed',
    });

    expect(setTyping).toHaveBeenCalledTimes(1);
    expect(setTyping).toHaveBeenLastCalledWith('shared-chat', true);

    channel.emitLifecycle({
      ...base,
      sessionId: 'session-b',
      type: 'completed',
    });
    expect(setTyping).toHaveBeenCalledTimes(2);
    expect(setTyping).toHaveBeenLastCalledWith('shared-chat', false);
  });

  // 【補足】競合状態の検証: TYPING リクエストの応答が返る前にターンが終わり CANCEL が送られた場合、
  // 遅れて TYPING が成功すると「入力中」表示が残ってしまう。そのため遅延成功を検知したら CANCEL をもう一度送ることを確認する。
  it('stops typing again when a late lifecycle start resolves after terminal cleanup', async () => {
    const channel = createChannel();
    const start = deferredPromise<boolean>();
    const setTyping = vi
      .fn()
      .mockReturnValueOnce(start.promise)
      .mockResolvedValueOnce(true);
    (channel as unknown as { setTyping: typeof setTyping }).setTyping =
      setTyping;

    const baseEvent = {
      channelName: 'weixin',
      chatId: 'user-late-start',
      sessionId: 'session-3',
      messageId: 'message-3',
      identity: { id: 'channel:weixin', displayName: 'weixin' },
      memoryScope: { namespace: 'channel:weixin', mode: 'metadata-only' },
    } satisfies LifecycleBase;

    channel.emitLifecycle({ ...baseEvent, type: 'started' });
    channel.emitLifecycle({ ...baseEvent, type: 'completed' });

    expect(setTyping).toHaveBeenNthCalledWith(1, 'user-late-start', true);
    expect(setTyping).toHaveBeenNthCalledWith(2, 'user-late-start', false);

    start.resolve(true);

    await vi.waitFor(() => {
      expect(setTyping).toHaveBeenNthCalledWith(3, 'user-late-start', false);
      expect(setTyping).toHaveBeenCalledTimes(3);
    });
  });

  // 【補足】disconnect() でアクティブな入力中セッションの記録が消えることを確認する（private フィールドを型キャストで覗いている）。
  it('clears active typing state on disconnect', () => {
    const channel = createChannel();
    const setTyping = vi.fn().mockResolvedValue(true);
    (channel as unknown as { setTyping: typeof setTyping }).setTyping =
      setTyping;
    const activeTypingSessions = (
      channel as unknown as {
        activeTypingSessions: Map<string, Map<string, number>>;
      }
    ).activeTypingSessions;

    channel.emitLifecycle({
      type: 'started',
      channelName: 'weixin',
      chatId: 'user-disconnect',
      sessionId: 'session-4',
      messageId: 'message-4',
      identity: { id: 'channel:weixin', displayName: 'weixin' },
      memoryScope: { namespace: 'channel:weixin', mode: 'metadata-only' },
    });
    expect(activeTypingSessions.has('user-disconnect')).toBe(true);

    channel.disconnect();

    expect(activeTypingSessions.has('user-disconnect')).toBe(false);
  });

  // 【補足】typing keepalive の検証グループ。WeChat の「入力中」表示は一定時間で自動的に消えるため、
  // エージェントが長く考えている間は 4 秒（TYPING_KEEPALIVE_INTERVAL_MS）ごとに TYPING を再送して表示を維持する。
  // 終了イベントが来ないまま固まったターンに備え、TYPING_KEEPALIVE_MAX_MS（10 分）で強制停止する（backstop）。
  // 検証観点: 再送間隔、失敗時の再試行、重複リクエストの抑止、チャット間の独立性、ターン世代（generation）による
  // 古い応答の無視、disconnect 時の状態の完全解放。
  describe('typing keepalive', () => {
    const keepaliveEvent = (chatId: string, sessionId: string) =>
      ({
        channelName: 'weixin',
        chatId,
        sessionId,
        messageId: `message-${sessionId}`,
        identity: { id: 'channel:weixin', displayName: 'weixin' },
        memoryScope: { namespace: 'channel:weixin', mode: 'metadata-only' },
      }) satisfies LifecycleBase;

    function installSetTypingMock(
      channel: TestWeixinChannel,
      impl: ReturnType<typeof vi.fn>,
    ): void {
      (channel as unknown as { setTyping: typeof impl }).setTyping = impl;
    }

    // 【補足】0 秒で初回 TYPING、4 秒後に 2 回目、さらに 8 秒で計 4 回。completed で CANCEL（5 回目）を送り、
    // その後 16 秒進めても追加の呼び出しが無い（interval が止まっている）ことを確認する。
    it('refreshes TYPING while the turn is active and stops on the terminal event', async () => {
      const channel = createChannel();
      const setTyping = vi.fn().mockResolvedValue(true);
      installSetTypingMock(channel, setTyping);
      const base = keepaliveEvent('user-keepalive', 'session-keepalive');

      channel.emitLifecycle({ ...base, type: 'started' });
      await vi.advanceTimersByTimeAsync(0);
      expect(setTyping).toHaveBeenCalledTimes(1);
      expect(setTyping).toHaveBeenLastCalledWith('user-keepalive', true);

      await vi.advanceTimersByTimeAsync(4000);
      expect(setTyping).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(8000);
      expect(setTyping).toHaveBeenCalledTimes(4);
      expect(setTyping).toHaveBeenLastCalledWith('user-keepalive', true);

      channel.emitLifecycle({ ...base, type: 'completed' });
      expect(setTyping).toHaveBeenCalledTimes(5);
      expect(setTyping).toHaveBeenLastCalledWith('user-keepalive', false);

      await vi.advanceTimersByTimeAsync(16000);
      expect(setTyping).toHaveBeenCalledTimes(5);
    });

    // 【補足】setTyping が常に失敗（false）しても keepalive は止まらず、20 秒間で初回 + 5 回の再試行が行われることを確認する。
    it('retries through keepalive when the initial TYPING fails', async () => {
      const channel = createChannel();
      const setTyping = vi.fn().mockResolvedValue(false);
      installSetTypingMock(channel, setTyping);
      const base = keepaliveEvent('user-keepalive-fail', 'session-kf');

      channel.emitLifecycle({ ...base, type: 'started' });
      await vi.advanceTimersByTimeAsync(20000);

      expect(setTyping).toHaveBeenCalledTimes(6);
      expect(setTyping).toHaveBeenLastCalledWith('user-keepalive-fail', true);
    });

    it('does not overlap keepalive requests for the same chat', async () => {
      const channel = createChannel();
      let resolveKeepalive!: (value: boolean) => void;
      const pendingKeepalive = new Promise<boolean>((resolve) => {
        resolveKeepalive = resolve;
      });
      const setTyping = vi
        .fn()
        .mockResolvedValueOnce(true)
        .mockReturnValue(pendingKeepalive);
      installSetTypingMock(channel, setTyping);
      const base = keepaliveEvent('user-keepalive-overlap', 'session-ko');

      channel.emitLifecycle({ ...base, type: 'started' });
      await vi.advanceTimersByTimeAsync(0);
      expect(setTyping).toHaveBeenCalledTimes(1);

      // First keepalive tick fires and stays in flight.
      // 最初の keepalive が発火し、応答待ち（in flight）のまま残る。
      // 【補足】応答が遅いときに 4 秒ごとにリクエストを積み重ねないための重複抑止を検証している。
      await vi.advanceTimersByTimeAsync(4000);
      expect(setTyping).toHaveBeenCalledTimes(2);

      // Further ticks skip while the previous keepalive is in flight.
      // 前の keepalive が応答待ちの間、以降のタイマー発火はスキップされる。
      await vi.advanceTimersByTimeAsync(12000);
      expect(setTyping).toHaveBeenCalledTimes(2);

      resolveKeepalive(true);
      await vi.advanceTimersByTimeAsync(4000);
      expect(setTyping).toHaveBeenCalledTimes(3);
    });

    // 【補足】disconnect 後は setInterval が解除され、時間を進めても再送されないこと（タイマーリーク防止）。
    it('clears the keepalive interval on disconnect', async () => {
      const channel = createChannel();
      const setTyping = vi.fn().mockResolvedValue(true);
      installSetTypingMock(channel, setTyping);
      const base = keepaliveEvent('user-keepalive-disconnect', 'session-kd');

      channel.emitLifecycle({ ...base, type: 'started' });
      await vi.advanceTimersByTimeAsync(4000);
      expect(setTyping).toHaveBeenCalledTimes(2);

      channel.disconnect();

      await vi.advanceTimersByTimeAsync(16000);
      expect(setTyping).toHaveBeenCalledTimes(2);
    });

    it('does not arm the keepalive when the turn ends before TYPING confirms', async () => {
      const channel = createChannel();
      const start = deferredPromise<boolean>();
      const setTyping = vi
        .fn()
        .mockReturnValueOnce(start.promise)
        .mockResolvedValue(true);
      installSetTypingMock(channel, setTyping);
      const base = keepaliveEvent('user-keepalive-late', 'session-kl');

      channel.emitLifecycle({ ...base, type: 'started' });
      channel.emitLifecycle({ ...base, type: 'completed' });
      start.resolve(true);
      await vi.advanceTimersByTimeAsync(0);

      // Initial TYPING, terminal CANCEL, and the late-start CANCEL guard.
      // 初回 TYPING、終了時の CANCEL、そして遅れて成功した開始を打ち消すための CANCEL の 3 回。
      // 【補足】TYPING の成功確認前にターンが終わった場合は keepalive を開始しない（20 秒進めても増えない）ことを確認する。
      expect(setTyping).toHaveBeenCalledTimes(3);
      expect(setTyping).toHaveBeenLastCalledWith('user-keepalive-late', false);

      await vi.advanceTimersByTimeAsync(20000);
      expect(setTyping).toHaveBeenCalledTimes(3);
    });

    // 【補足】setTyping を差し替えず、実際の api 呼び出し経路で確認する。入力中表示には getConfig で得る
    // typing_ticket が必要で、これは最初の 1 回だけ取得してキャッシュされる。TYPING/CANCEL の status 値も検証する。
    it('refreshes through the api path with the cached ticket and cancels on completion', async () => {
      const channel = createChannel();
      const chatId = 'user-keepalive-api';
      apiMocks.getConfig.mockResolvedValue({ typing_ticket: 'ticket-ka' });
      apiMocks.sendTyping.mockResolvedValue({});
      const base = keepaliveEvent(chatId, 'session-ka');

      channel.emitLifecycle({ ...base, type: 'started' });
      await vi.advanceTimersByTimeAsync(0);
      expect(apiMocks.sendTyping).toHaveBeenCalledTimes(1);
      expect(apiMocks.sendTyping).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.any(String),
        expect.objectContaining({
          ilink_user_id: chatId,
          typing_ticket: 'ticket-ka',
          status: TypingStatus.TYPING,
        }),
      );

      await vi.advanceTimersByTimeAsync(4000);
      expect(apiMocks.sendTyping).toHaveBeenCalledTimes(2);
      // The ticket is cached after the first lookup.
      // ticket は最初の取得後にキャッシュされる（getConfig は 1 回だけ）。
      expect(apiMocks.getConfig).toHaveBeenCalledTimes(1);

      channel.emitLifecycle({ ...base, type: 'completed' });
      await vi.advanceTimersByTimeAsync(0);
      expect(apiMocks.sendTyping).toHaveBeenCalledTimes(3);
      expect(apiMocks.sendTyping).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.any(String),
        expect.objectContaining({ status: TypingStatus.CANCEL }),
      );

      await vi.advanceTimersByTimeAsync(16000);
      expect(apiMocks.sendTyping).toHaveBeenCalledTimes(3);
    });

    it('re-arms the keepalive on a second turn of the same chat', async () => {
      const channel = createChannel();
      const setTyping = vi.fn().mockResolvedValue(true);
      installSetTypingMock(channel, setTyping);
      const base = keepaliveEvent('user-rearm', 'session-rearm');

      channel.emitLifecycle({ ...base, type: 'started' });
      await vi.advanceTimersByTimeAsync(4000);
      channel.emitLifecycle({ ...base, type: 'completed' });
      // Initial TYPING, one refresh, terminal CANCEL.
      // 初回 TYPING、再送 1 回、終了時の CANCEL。
      // 【補足】同じチャットの 2 ターン目でも keepalive が再び有効になることを確認する。
      expect(setTyping).toHaveBeenCalledTimes(3);

      channel.emitLifecycle({ ...base, type: 'started' });
      await vi.advanceTimersByTimeAsync(0);
      expect(setTyping).toHaveBeenCalledTimes(4);

      await vi.advanceTimersByTimeAsync(4000);
      expect(setTyping).toHaveBeenCalledTimes(5);
      expect(setTyping).toHaveBeenLastCalledWith('user-rearm', true);
    });

    it('keeps other chats refreshing when one chat terminates', async () => {
      const channel = createChannel();
      const setTyping = vi.fn().mockResolvedValue(true);
      installSetTypingMock(channel, setTyping);
      const baseA = keepaliveEvent('user-iso-a', 'session-iso-a');
      const baseB = keepaliveEvent('user-iso-b', 'session-iso-b');

      channel.emitLifecycle({ ...baseA, type: 'started' });
      channel.emitLifecycle({ ...baseB, type: 'started' });
      await vi.advanceTimersByTimeAsync(0);
      expect(setTyping).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(4000);
      expect(setTyping).toHaveBeenCalledTimes(4);

      channel.emitLifecycle({ ...baseA, type: 'completed' });
      expect(setTyping).toHaveBeenCalledTimes(5);
      expect(setTyping).toHaveBeenLastCalledWith('user-iso-a', false);

      await vi.advanceTimersByTimeAsync(8000);
      // Only chat B keeps refreshing.
      // チャット B だけが再送を続ける（チャット A の終了が B に影響しない）。
      expect(setTyping).toHaveBeenCalledTimes(7);
      expect(setTyping).toHaveBeenLastCalledWith('user-iso-b', true);
    });

    it('keeps the keepalive armed when a refresh fails', async () => {
      const channel = createChannel();
      const setTyping = vi
        .fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false)
        .mockResolvedValue(true);
      installSetTypingMock(channel, setTyping);
      const base = keepaliveEvent('user-retry', 'session-retry');

      channel.emitLifecycle({ ...base, type: 'started' });
      await vi.advanceTimersByTimeAsync(0);
      expect(setTyping).toHaveBeenCalledTimes(1);

      // The first refresh fails transiently; the next tick still retries.
      // 最初の再送が一時的に失敗しても、次のタイマー発火で再試行される。
      await vi.advanceTimersByTimeAsync(4000);
      expect(setTyping).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(4000);
      expect(setTyping).toHaveBeenCalledTimes(3);
      expect(setTyping).toHaveBeenLastCalledWith('user-retry', true);
    });

    it('stops refreshing a wedged turn after the backstop elapses', async () => {
      const channel = createChannel();
      const setTyping = vi.fn().mockResolvedValue(true);
      installSetTypingMock(channel, setTyping);
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const base = keepaliveEvent('user-wedged', 'session-wedged');

      channel.emitLifecycle({ ...base, type: 'started' });
      await vi.advanceTimersByTimeAsync(0);
      expect(setTyping).toHaveBeenCalledTimes(1);

      // No terminal event ever arrives.
      // 終了イベントは最後まで届かない（ターンが固まった状態を模擬）。
      await vi.advanceTimersByTimeAsync(TYPING_KEEPALIVE_MAX_MS + 4000);
      const callsAtBackstop = setTyping.mock.calls.length;
      expect(setTyping).toHaveBeenLastCalledWith('user-wedged', false);
      // The backstop firing is the only signal of a wedged turn, so it must
      // leave a log line tying the dropped indicator to the chat.
      // backstop の発動はターンが固まったことを示す唯一の手がかりなので、どのチャットの表示を
      // 打ち切ったか分かるログ行（stderr）を必ず残さなければならない。
      expect(
        stderrSpy.mock.calls.some((args) =>
          String(args[0]).includes('Typing keepalive backstop'),
        ),
      ).toBe(true);
      stderrSpy.mockRestore();

      await vi.advanceTimersByTimeAsync(20000);
      expect(setTyping).toHaveBeenCalledTimes(callsAtBackstop);
    });

    // 【補足】backstop はセッション単位で判定される。古いセッションが 10 分を超えて期限切れになっても、
    // 同じチャットで後から始まった新しいセッションの表示は CANCEL せず維持することを確認する。
    it('expires an old session without cancelling a newer session in the same chat', async () => {
      const channel = createChannel();
      const setTyping = vi.fn().mockResolvedValue(true);
      installSetTypingMock(channel, setTyping);
      const oldSession = keepaliveEvent('user-shared', 'session-old');
      const newSession = keepaliveEvent('user-shared', 'session-new');

      channel.emitLifecycle({ ...oldSession, type: 'started' });
      await vi.advanceTimersByTimeAsync(TYPING_KEEPALIVE_MAX_MS - 4000);
      channel.emitLifecycle({ ...newSession, type: 'started' });

      await vi.advanceTimersByTimeAsync(4000);
      expect(setTyping).toHaveBeenLastCalledWith('user-shared', true);

      const activeTypingSessions = (
        channel as unknown as {
          activeTypingSessions: Map<string, Map<string, number>>;
        }
      ).activeTypingSessions;
      expect(activeTypingSessions.get('user-shared')?.has('session-old')).toBe(
        false,
      );
      expect(activeTypingSessions.get('user-shared')?.has('session-new')).toBe(
        true,
      );

      channel.emitLifecycle({ ...newSession, type: 'completed' });
      expect(setTyping).toHaveBeenLastCalledWith('user-shared', false);
    });

    // 【補足】onSessionDied（エージェントのセッションプロセスが異常終了したとき ChannelBase から呼ばれる）で、
    // 死んだセッションだけを取り除き、同じチャットに生きたセッションが残っていれば CANCEL しないことを確認する。
    it('removes only the dead session from a shared chat', () => {
      const channel = createChannel();
      const setTyping = vi.fn().mockResolvedValue(true);
      installSetTypingMock(channel, setTyping);
      const sessionA = keepaliveEvent('user-session-died', 'session-a');
      const sessionB = keepaliveEvent('user-session-died', 'session-b');

      channel.emitLifecycle({ ...sessionA, type: 'started' });
      channel.emitLifecycle({ ...sessionB, type: 'started' });
      channel.onSessionDied('session-a');
      expect(setTyping).toHaveBeenCalledTimes(1);

      channel.onSessionDied('session-b');
      expect(setTyping).toHaveBeenCalledTimes(2);
      expect(setTyping).toHaveBeenLastCalledWith('user-session-died', false);
    });

    // 【補足】以下 2 つは「前のターンの遅延応答が次のターンを壊さない」ことの検証。WeixinAdapter はチャットごとに
    // 世代番号（typingGenerations）を持ち、応答が返った時点で世代が変わっていれば古い応答として無視する。
    it('ignores a stale failed initial TYPING from a previous turn', async () => {
      const channel = createChannel();
      const stale = deferredPromise<boolean>();
      const setTyping = vi
        .fn()
        .mockReturnValueOnce(stale.promise)
        .mockResolvedValue(true);
      installSetTypingMock(channel, setTyping);
      const base = keepaliveEvent('user-stale', 'session-stale');

      channel.emitLifecycle({ ...base, type: 'started' });
      channel.emitLifecycle({
        ...base,
        type: 'cancelled',
        reason: 'cancel_command',
      });
      // Turn 2 starts before turn 1's stalled request settles.
      // ターン 1 の止まったリクエストが決着する前にターン 2 が始まる。
      channel.emitLifecycle({ ...base, type: 'started' });
      await vi.advanceTimersByTimeAsync(0);
      // Stalled initial, terminal CANCEL, turn-2 initial.
      // 止まったままの初回 TYPING、終了時の CANCEL、ターン 2 の初回 TYPING。
      expect(setTyping).toHaveBeenCalledTimes(3);

      // Turn 1's request finally fails — must not delete turn 2's state.
      // ターン 1 のリクエストがようやく失敗する —— これがターン 2 の状態を消してはならない。
      stale.resolve(false);
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(8000);
      // Turn-2 initial plus two keepalive refreshes.
      // ターン 2 の初回に加えて keepalive の再送が 2 回。
      expect(setTyping).toHaveBeenCalledTimes(5);
      expect(setTyping).toHaveBeenLastCalledWith('user-stale', true);

      channel.emitLifecycle({ ...base, type: 'completed' });
      expect(setTyping).toHaveBeenLastCalledWith('user-stale', false);
    });

    it('does not cancel a live successor turn when a stale initial TYPING resolves late', async () => {
      const channel = createChannel();
      const stale = deferredPromise<boolean>();
      const setTyping = vi
        .fn()
        .mockReturnValueOnce(stale.promise)
        .mockResolvedValue(true);
      installSetTypingMock(channel, setTyping);
      const base = keepaliveEvent('user-late-success', 'session-ls');

      channel.emitLifecycle({ ...base, type: 'started' });
      channel.emitLifecycle({
        ...base,
        type: 'cancelled',
        reason: 'cancel_command',
      });
      // Turn 2 starts and confirms before turn 1's stalled request settles.
      // ターン 1 の止まったリクエストが決着する前に、ターン 2 が始まり TYPING も確定する。
      channel.emitLifecycle({ ...base, type: 'started' });
      await vi.advanceTimersByTimeAsync(0);
      // Stalled initial, terminal CANCEL, turn-2 initial.
      // 止まったままの初回 TYPING、終了時の CANCEL、ターン 2 の初回 TYPING。
      expect(setTyping).toHaveBeenCalledTimes(3);

      // Turn 1's request finally succeeds. The stale-success compensation
      // must stay idle-gated: a successor turn is live, so an unconditional
      // CANCEL here would blank turn 2's indicator mid-turn.
      //
      // 日本語
      // ターン 1 のリクエストがようやく成功する。古い成功を打ち消す補正（CANCEL）は、チャットが
      // アイドルのときに限って行わなければならない: 後続ターンが動いているので、ここで無条件に CANCEL すると
      // ターン 2 の入力中表示を途中で消してしまう。
      stale.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(setTyping).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(8000);
      // Turn-2 initial plus two keepalive refreshes, no spurious CANCEL.
      // ターン 2 の初回と keepalive の再送 2 回のみで、余計な CANCEL は無い。
      expect(setTyping).toHaveBeenCalledTimes(5);
      expect(setTyping).toHaveBeenLastCalledWith('user-late-success', true);

      channel.emitLifecycle({ ...base, type: 'completed' });
      expect(setTyping).toHaveBeenLastCalledWith('user-late-success', false);
    });

    it('lets a successor turn refresh even if the previous refresh is still in flight', async () => {
      const channel = createChannel();
      const stalledRefresh = deferredPromise<boolean>();
      const setTyping = vi
        .fn()
        .mockResolvedValueOnce(true) // turn-1 initial （ターン 1 の初回）
        .mockReturnValueOnce(stalledRefresh.promise) // turn-1 refresh stalls （ターン 1 の再送が止まる）
        .mockResolvedValue(true);
      installSetTypingMock(channel, setTyping);
      const base = keepaliveEvent('user-inflight-boundary', 'session-ifb');

      channel.emitLifecycle({ ...base, type: 'started' });
      await vi.advanceTimersByTimeAsync(0);
      expect(setTyping).toHaveBeenCalledTimes(1);

      // The refresh fires and is still in flight when the turn ends.
      // 再送が発火し、ターン終了時点でまだ応答待ちのまま。
      await vi.advanceTimersByTimeAsync(4000);
      expect(setTyping).toHaveBeenCalledTimes(2);
      channel.emitLifecycle({ ...base, type: 'completed' });
      expect(setTyping).toHaveBeenCalledTimes(3);

      // The successor turn re-arms the keepalive.
      // 後続ターンが keepalive を再び有効にする。
      channel.emitLifecycle({ ...base, type: 'started' });
      await vi.advanceTimersByTimeAsync(0);
      expect(setTyping).toHaveBeenCalledTimes(4);

      // The stalled turn-1 refresh must not suppress turn-2 refreshes via
      // the in-flight dedup flag.
      // 止まったままのターン 1 の再送が、応答待ち重複抑止フラグを通じてターン 2 の再送を抑え込んではならない。
      await vi.advanceTimersByTimeAsync(4000);
      expect(setTyping).toHaveBeenCalledTimes(5);
      expect(setTyping).toHaveBeenLastCalledWith(
        'user-inflight-boundary',
        true,
      );

      stalledRefresh.resolve(true);
      await vi.advanceTimersByTimeAsync(4000);
      expect(setTyping).toHaveBeenCalledTimes(6);
    });

    it('reclaims all keepalive state on disconnect so a reused adapter starts clean', async () => {
      const channel = createChannel();
      const setTyping = vi.fn().mockResolvedValue(true);
      installSetTypingMock(channel, setTyping);
      const base = keepaliveEvent('user-reclaim', 'session-reclaim');

      channel.emitLifecycle({ ...base, type: 'started' });
      // Run close to the backstop so any leaked armedAt entry goes stale.
      // backstop の直前まで進め、もし開始時刻（armedAt）の記録が漏れて残っていれば古くなるようにする。
      // 【補足】disconnect 後に同じアダプターを再利用したとき、古い状態が残っていると新しいターンが即座に
      // backstop で打ち切られてしまう。それを検出するための準備。
      await vi.advanceTimersByTimeAsync(TYPING_KEEPALIVE_MAX_MS - 4000);
      const callsBeforeDisconnect = setTyping.mock.calls.length;
      expect(callsBeforeDisconnect).toBeGreaterThan(1);

      channel.disconnect();

      const priv = channel as unknown as {
        typingKeepaliveIntervals: Map<string, unknown>;
        typingKeepaliveInFlight: Set<string>;
        typingGenerations: Map<string, number>;
        activeTypingSessions: Map<string, Map<string, number>>;
      };
      expect(priv.typingKeepaliveIntervals.size).toBe(0);
      expect(priv.typingKeepaliveInFlight.size).toBe(0);
      expect(priv.typingGenerations.size).toBe(0);
      expect(priv.activeTypingSessions.size).toBe(0);

      // A fresh turn on the reused adapter must not be reaped early by
      // stale backstop state: it should refresh, not CANCEL.
      // 再利用されたアダプターでの新しいターンが、古い backstop 状態によって早々に打ち切られてはならない:
      // CANCEL ではなく再送されるべき。
      channel.emitLifecycle({ ...base, type: 'started' });
      await vi.advanceTimersByTimeAsync(4000);
      expect(setTyping).toHaveBeenCalledTimes(callsBeforeDisconnect + 2);
      expect(setTyping).toHaveBeenLastCalledWith('user-reclaim', true);
    });
  });
});
