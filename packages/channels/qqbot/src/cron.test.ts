// 【補足】このファイルの役割: QQChannel（packages/channels/qqbot/src/QQChannel.ts）の「cron（定期実行）経由の
// 出力を QQ に届ける仕組み」のユニットテスト。設定 'cron-msg-experimental' が有効なとき、QQChannel は
// ブリッジ（AcpBridge = エージェント本体とのやり取り口）の textChunk イベントを常駐リスナーで拾い、
// セッションごとの cronBuffer に溜めて 2 秒の無音でまとめて送信する（handleCronTextChunk → flushCronEntry）。
// 主な検証点:
// 1) 蓄積とフラッシュ: チャンクを連結し、2 秒後に Markdown（msg_type: 2）で 1 通送る
// 2) ゲート: _ready（接続済み）と _inCronFlow（cron フロー中の深さカウンター）が無いと取り込まない
// 3) プロンプト経路との判別（#6094）: 通常の対話ターン中のセッションのチャンクは cron 側で拾わない
// 4) 配信ラダー（delivery ladder）: 初回送信 → 5 秒後のリトライ 1 → 10 秒後の再リトライの 3 段階。
//    一時的失敗（RATE_LIMITED / route の 'transient'）は次段へ、恒久的失敗（RETRY_EXHAUSTED / FALLBACK_FAILED 等）は
//    ログを残して打ち切る。どの出口でも「送信中に届いた未送信テキスト」を失わないことを重点的に確認する
// 5) disconnect() 時の後片付けと、channel-base モックが本物の関数を指していることの確認
// vi.useFakeTimers() で setTimeout / setImmediate を偽の時計にし、advanceTimersByTimeAsync() で時間を進めて検証する。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
// Type-only: QQChannel.js is imported dynamically below, after `realChannelBase`
// is initialized, so the mocked `@qwen-code/channel-base` factory never runs
// against an uninitialized binding. A value import here would evaluate
// QQChannel.js (and thus the mock factory) before that top-level await.
//
// 日本語
// 型だけの import（import type）。QQChannel.js 本体は下で `realChannelBase` を初期化した後に動的 import するので、
// モック化した `@qwen-code/channel-base` のファクトリが未初期化の変数を参照して動くことはない。
// ここで値として import すると、トップレベル await より前に QQChannel.js（とモックのファクトリ）が評価されてしまう。
// 【補足】import type は型チェック時だけ使われ、コンパイル後の JS からは消える（実行時の読み込みは起きない）。
import type { QQChannel as QQChannelClass } from './QQChannel.js';

// 【補足】QQ API 呼び出しのモック。mockSendQQMessage の呼び出し回数・引数で「何を送ったか」を検査し、
// mockRejectedValueOnce(new DeliveryError(...)) で送信失敗を再現する。
const { mockSendQQMessage, mockFetchAccessToken } = vi.hoisted(() => ({
  mockSendQQMessage: vi.fn(),
  mockFetchAccessToken: vi.fn(),
}));

// 【補足】QQChannel はルーティング状態などをファイルに永続化するので、node:fs を空のモックにして
// ディスクへの読み書きを防ぐ（existsSync は常に false = 保存ファイル無し）。
vi.mock('node:fs', () => ({
  mkdirSync: vi.fn(),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  existsSync: vi.fn(() => false),
  renameSync: vi.fn(),
}));

// 【補足】api.js（QQ REST API クライアント）をモック化。getApiBase は本番 URL 固定、トークン取得・
// ゲートウェイ取得はダミー。実際の HTTP 通信は発生しない。
vi.mock('./api.js', () => ({
  sendQQMessage: mockSendQQMessage,
  getApiBase: () => 'https://api.sgroup.qq.com',
  fetchAccessToken: mockFetchAccessToken,
  fetchGatewayUrl: vi.fn(),
}));

// 【補足】資格情報ファイル（accounts.js）と QR コードログイン（login.js）も無効化する。
vi.mock('./accounts.js', () => ({
  getCredsFilePath: () => '/tmp/test-creds.json',
  loadCredentials: () => null,
  saveCredentials: vi.fn(),
}));

vi.mock('./login.js', () => ({
  qrCodeLogin: vi.fn(),
}));

// The pure channel-base helpers stay the shipped implementations rather than
// hand-written mirrors, so a test that drives one cannot diverge from what
// production imports. Every helper QQChannel imports from
// `@qwen-code/channel-base` is aliased here and pinned to the real module by
// the test double suite at the bottom of this file.
//
// 日本語
// channel-base の純粋なヘルパー関数は、手書きの模造品ではなく出荷される本物の実装をそのまま使う。
// そうすればテストで呼んだときの挙動が本番の import と食い違わない。QQChannel が `@qwen-code/channel-base`
// から import するヘルパーはすべてここで本物を割り当て、このファイル末尾のテスト（channel-base test double）で
// 本物と同一であることを固定している。
// 【補足】vi.importActual() はモックを経由せず本物のモジュールを読み込む API。トップレベル await で先に取得しておく。
const realChannelBase = await vi.importActual<
  typeof import('@qwen-code/channel-base')
>('@qwen-code/channel-base');

// 【補足】基底クラス ChannelBase を最小限の偽物に置き換える。QQChannel が継承時に使うフィールド
// （config / bridge / router / name）と、テストに影響しない protected メソッドの既定実装だけを持つ。
// router はコンストラクタ第 4 引数 options.router から受け取る（makeChannel() で偽 router を渡す）。
// SessionRouter も restoreSessions() だけを持つ偽物。getGlobalQwenDir は固定パスにする。
vi.mock('@qwen-code/channel-base', () => ({
  ChannelBase: class {
    protected config: Record<string, unknown> = {};
    protected bridge: Record<string, unknown> = {};
    protected router: Record<string, unknown> = {};
    protected name: string = '';
    constructor(
      name: string,
      config: Record<string, unknown>,
      bridge: Record<string, unknown>,
      options?: Record<string, unknown>,
    ) {
      this.name = name;
      this.config = config;
      this.bridge = bridge;
      this.router = (options?.['router'] ?? {}) as Record<string, unknown>;
    }
    protected handleInbound(_env: unknown): Promise<void> {
      return Promise.resolve();
    }
    protected getResponseMessageId(_sessionId: string): string | undefined {
      return undefined;
    }
    protected getResponseSourceLabel(_sessionId: string): undefined {
      return undefined;
    }
    protected isProactivePromptTurn(_sessionId: string): boolean {
      return false;
    }
    protected formatMarkdownAttributedText(
      text: string,
      sourceLabel?: string,
    ): string {
      const label = sourceLabel?.replace(/([\\`*_[\]{}()#+.!|>~-])/gu, '\\$1');
      return label ? `${label}\n${text}` : text;
    }
    protected formatAttributedText(text: string, sourceLabel?: string): string {
      return sourceLabel ? `${sourceLabel} ${text}` : text;
    }
    protected onSessionDied(_sessionId: string): void {}
  },
  SessionRouter: class {
    restoreSessions(): Promise<void> {
      return Promise.resolve();
    }
  },
  sanitizeSenderName: realChannelBase.sanitizeSenderName,
  sanitizePromptText: realChannelBase.sanitizePromptText,
  sanitizeLogText: realChannelBase.sanitizeLogText,
  singleScopeRoutingKey: realChannelBase.singleScopeRoutingKey,
  truncateCodePoints: realChannelBase.truncateCodePoints,
  truncateUtf16Units: realChannelBase.truncateUtf16Units,
  unwrapMessageRoutingKey: realChannelBase.unwrapMessageRoutingKey,
  getGlobalQwenDir: () => '/tmp/test-qwen',
}));

// 【補足】全モックの登録後にテスト対象を動的 import する。DeliveryError は配信失敗を表す例外クラスで、
// code（'RATE_LIMITED' = 一時的 / 'RETRY_EXHAUSTED'・'FALLBACK_FAILED' 等 = 恒久的）でリトライ可否が決まる。
const { QQChannel, DeliveryError } = await import('./QQChannel.js');

/** Shared array holding textChunk handler references captured by the bridge. （偽ブリッジが受け取った textChunk ハンドラーの参照を保持する共有配列） */
// 【補足】QQChannel がコンストラクタで bridge.on('textChunk', handler) を呼ぶと、偽ブリッジがここに保存する。
// triggerTextChunk() はここに溜まったハンドラーを直接呼び、エージェントの出力が届いた状況を再現する。
const textChunkHandlers: Array<(sessionId: string, text: string) => void> = [];

// 【補足】sendQQMessage が返す Response の最小限の偽物（ok / status / text() だけ）。
function mockResponse(
  ok: boolean,
  status = 200,
): { ok: boolean; status: number; text: () => Promise<string> } {
  return { ok, status, text: async () => '' };
}

// 【補足】テスト用の QQChannel を作るヘルパー。
// 1) 偽 router: getTarget() が常に { chatId: 'test-chat' } を返す（セッション → 送信先チャットの解決）
// 2) 偽 bridge: on('textChunk') で渡されたハンドラーを textChunkHandlers に記録する
// 3) 'cron-msg-experimental': true で cron 用の常駐リスナーを有効化（これが無いと textChunk を拾わない）
// 4) private フィールドを直接書き換え、有効なアクセストークンと「test-chat は C2C（1 対 1）」という
//    チャット種別を設定する。これで resolveRoute() が /v2/users/test-chat/messages を選び、トークン更新も走らない
// `as unknown as Record<string, unknown>` は private フィールドに触るための型回避キャスト。
function makeChannel(
  configOverrides?: Record<string, unknown>,
): QQChannelClass {
  textChunkHandlers.length = 0;

  const router = {
    getTarget: vi.fn().mockReturnValue({ chatId: 'test-chat' }),
  };

  const bridge = {
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      if (event === 'textChunk') {
        textChunkHandlers.push(
          handler as (sessionId: string, text: string) => void,
        );
      }
    }),
    off: vi.fn(),
  };

  const ch = new QQChannel(
    'test-bot',
    {
      type: 'qq',
      token: '',
      senderPolicy: 'open' as const,
      allowedUsers: [],
      sessionScope: 'user' as const,
      cwd: '/tmp',
      groupPolicy: 'disabled' as const,
      groups: {},
      appID: 'test-app-id',
      appSecret: 'test-secret',
      'cron-msg-experimental': true,
      ...configOverrides,
    },
    bridge as unknown as import('@qwen-code/channel-base').AcpBridge,
    { router } as unknown as Record<string, unknown>,
  );

  const chp = ch as unknown as Record<string, unknown>;
  chp['accessToken'] = 'test-token';
  chp['tokenExpiresAt'] = Date.now() + 3600_000;
  (chp['chatTypeMap'] as Map<string, string>).set('test-chat', 'c2c');

  return ch;
}

// 【補足】ブリッジから textChunk イベントが届いたことを模擬する（登録済みハンドラーを全部呼ぶ）。
// ハンドラー内部は setImmediate で遅延実行されるため、呼んだ後に flushSetImmediate() で進める必要がある。
function triggerTextChunk(sessionId: string, text: string): void {
  for (const handler of textChunkHandlers) {
    handler(sessionId, text);
  }
}

// ---------------------------------------------------------------------------
// cronTextHandler
// （cron 用 textChunk ハンドラー）
// ---------------------------------------------------------------------------
// 【補足】handleCronTextChunk（蓄積）と flushCronEntry（送信と配信ラダー）の振る舞いを検証するテスト群。
// 多くのテストは pvt['_ready'] = true（ゲートウェイ接続済み）と pvt['_inCronFlow'] = 1（cron フロー中）を
// 直接設定して「cron 出力を受け付ける状態」を作ってから始める。
describe('cronTextHandler', () => {
  // 【補足】各テストの前にモック履歴とハンドラー一覧を消し、送信は既定で成功させ、偽タイマーを有効にする。
  beforeEach(() => {
    vi.clearAllMocks();
    textChunkHandlers.length = 0;
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】偽タイマー下では setImmediate も偽の時計で管理されるので、時間を 0 ms 進めて待機中のコールバックを実行させる。
  async function flushSetImmediate(): Promise<void> {
    await vi.advanceTimersByTimeAsync(0);
  }

  // 【補足】基本動作: 複数チャンクが同じセッションのバッファに連結され、最後のチャンクから 2 秒の無音で
  // 1 通の Markdown メッセージとして送られ、送信後にバッファのエントリが消えることを確認する。
  // チャンクごとに送るとメッセージが細切れになり、QQ の送信回数制限にもすぐ達するためまとめて送る。
  it('accumulates chunks and flushes after 2s idle timer', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    triggerTextChunk('sess-1', 'hello ');
    await flushSetImmediate();

    const cronBuffer = pvt['cronBuffer'] as Map<
      string,
      { buffer: string; timer: unknown }
    >;
    expect(cronBuffer.has('sess-1')).toBe(true);
    expect(cronBuffer.get('sess-1')!.buffer).toBe('hello ');

    triggerTextChunk('sess-1', 'world');
    await flushSetImmediate();

    expect(cronBuffer.get('sess-1')!.buffer).toBe('hello world');

    await vi.advanceTimersByTimeAsync(2000);

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(mockSendQQMessage).toHaveBeenCalledWith(
      'https://api.sgroup.qq.com',
      '/v2/users/test-chat/messages',
      'test-token',
      { msg_type: 2, markdown: { content: 'hello world' } },
    );

    expect(cronBuffer.has('sess-1')).toBe(false);
  });

  // 【補足】ゲートウェイ未接続（_ready が false）の間に届いたチャンクは捨てられ、送信もされない。
  it('skips chunks when _ready is false', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;

    triggerTextChunk('sess-1', 'should be ignored');
    await flushSetImmediate();

    const cronBuffer = pvt['cronBuffer'] as Map<string, unknown>;
    expect(cronBuffer.has('sess-1')).toBe(false);
    expect(mockSendQQMessage).not.toHaveBeenCalled();
  });

  // 【補足】cron フロー外（_inCronFlow が 0）のチャンクは無視する。通常の対話では ChannelBase 側のリスナーが
  // 応答を配信するので、ここでも拾うと同じ文章が二重送信されたり、幽霊エントリが残ったりする。
  it('ignores chunks when _inCronFlow is 0 (gate)', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 0;

    triggerTextChunk('sess-gate', 'should be ignored');
    await flushSetImmediate();

    const cronBuffer = pvt['cronBuffer'] as Map<string, unknown>;
    expect(cronBuffer.has('sess-gate')).toBe(false);
    expect(mockSendQQMessage).not.toHaveBeenCalled();
  });

  // 【補足】セッション ID ごとに別のバッファを持ち、異なるセッションの出力が混ざらないことを確認する。
  it('maintains separate buffers for different sessionIds', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    triggerTextChunk('sess-a', 'buffer-a ');
    triggerTextChunk('sess-b', 'buffer-b ');
    await flushSetImmediate();

    const cronBuffer = pvt['cronBuffer'] as Map<
      string,
      { buffer: string; timer: unknown }
    >;
    expect(cronBuffer.get('sess-a')!.buffer).toBe('buffer-a ');
    expect(cronBuffer.get('sess-b')!.buffer).toBe('buffer-b ');
    expect(cronBuffer.size).toBe(2);
  });

  // 【補足】送信先チャットは送信時に router.getTarget(sessionId) で解決されることを確認する。
  it('resolves target via router.getTarget and sends accumulated text', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;

    pvt['_inCronFlow'] = 1;
    const router = (ch as unknown as Record<string, unknown>)['router'] as {
      getTarget: ReturnType<typeof vi.fn>;
    };

    triggerTextChunk('sess-route', 'routed text');
    await flushSetImmediate();

    vi.advanceTimersByTime(2000);
    await Promise.resolve();

    expect(router.getTarget).toHaveBeenCalledWith('sess-route');
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(mockSendQQMessage).toHaveBeenCalledWith(
      'https://api.sgroup.qq.com',
      '/v2/users/test-chat/messages',
      'test-token',
      { msg_type: 2, markdown: { content: 'routed text' } },
    );
  });

  // 【補足】送信成功後にエントリが削除される（メモリリークしない）ことを確認する。
  it('sends accumulated text and cleans up buffer after flush', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;

    pvt['_inCronFlow'] = 1;
    mockSendQQMessage.mockResolvedValue(mockResponse(true));

    triggerTextChunk('sess-cleanup', 'cleanup text');
    await flushSetImmediate();

    const cronBuffer = pvt['cronBuffer'] as Map<
      string,
      { buffer: string; timer: unknown }
    >;
    expect(cronBuffer.has('sess-cleanup')).toBe(true);

    await vi.advanceTimersByTimeAsync(2000);

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(cronBuffer.has('sess-cleanup')).toBe(false);
  });

  // A2: sendMessage failure → log + cleanup (no retry)
  // 日本語: A2: sendMessage が失敗 → ログを出して後片付け（リトライしない）
  // 【補足】RETRY_EXHAUSTED は「送信側の内部リトライを使い切った」恒久的失敗なので、cron 側では再試行せず、
  // stderr にログを出してエントリを削除する。リトライし続けると失敗し続ける送信でタイマーが残り続ける。
  it('logs error and cleans up cronBuffer on sendMessage rejection (no retry)', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    mockSendQQMessage.mockRejectedValue(
      new DeliveryError('RETRY_EXHAUSTED', 'network error'),
    );
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    triggerTextChunk('sess-fail', 'will fail');
    await flushSetImmediate();

    const cronBuffer = pvt['cronBuffer'] as Map<
      string,
      { buffer: string; timer: unknown }
    >;
    expect(cronBuffer.has('sess-fail')).toBe(true);

    await vi.advanceTimersByTimeAsync(2000);

    // Verify error was logged
    // 日本語: エラーがログに出たことを確認する
    const calls = stderrSpy.mock.calls.map((c) => String(c[0]));
    expect(calls.some((c) => c.includes('Cron flush send error'))).toBe(true);

    // Verify buffer was cleaned up — no retry, no lingering entry
    // RETRY_EXHAUSTED errors clean up immediately (permanent failure)
    // 日本語: バッファが片付いたことを確認する — リトライなし、エントリも残らない。
    // RETRY_EXHAUSTED のエラーは即座に片付けられる（恒久的な失敗）。
    expect(cronBuffer.has('sess-fail')).toBe(false);
    // RETRY_EXHAUSTED errors clean up immediately (permanent failure)
    // 日本語: RETRY_EXHAUSTED のエラーは即座に片付けられる（恒久的な失敗）。

    stderrSpy.mockRestore();
  });

  // A6: prompt-path isolation — cron handler skips sessions with an active
  // prompt turn. (Discriminator is activePromptSessions, keyed by
  // onPromptStart/onPromptEnd — see #6094. A bare streamState entry no
  // longer blocks cron; covered by the #6094 item 2 test below.)
  //
  // 日本語
  // A6: プロンプト経路の分離 — 対話ターン（prompt turn）が進行中のセッションは cron ハンドラーが読み飛ばす。
  // （判別には onPromptStart/onPromptEnd で出し入れする activePromptSessions を使う — #6094 参照。
  // streamState のエントリが残っているだけでは cron を止めなくなった。これは下の #6094 item 2 のテストで確認する。）
  // 【補足】対話ターンの応答はプロンプト経路が自分で配信するので、cron 側でも拾うと二重送信になる。
  it('prompt-path isolation: cron handler skips sessions with an active prompt turn', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    // ChannelBase brackets the prompt turn with onPromptStart/onPromptEnd.
    // 日本語: ChannelBase は対話ターンの前後を onPromptStart/onPromptEnd で挟む。
    (
      ch as unknown as {
        onPromptStart: (chatId: string, sessionId: string) => void;
      }
    ).onPromptStart('test-chat', 'sess-stream');

    triggerTextChunk('sess-stream', 'should be ignored by cron');
    await flushSetImmediate();

    const cronBuffer = pvt['cronBuffer'] as Map<string, unknown>;
    expect(cronBuffer.has('sess-stream')).toBe(false);
  });

  // 【補足】一時的失敗（RATE_LIMITED = QQ 側のレート制限）なら、エントリを残したまま 5 秒後にリトライし、
  // 2 回目の送信が成功したらエントリを削除することを確認する。
  it('RATE_LIMITED triggers re-schedule, retry succeeds', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    // First call fails with RATE_LIMITED
    // 日本語: 1 回目の呼び出しは RATE_LIMITED で失敗する
    mockSendQQMessage.mockRejectedValueOnce(
      new DeliveryError('RATE_LIMITED', 'rate limited'),
    );
    // Retry succeeds
    // 日本語: リトライは成功する
    mockSendQQMessage.mockResolvedValueOnce(mockResponse(true));

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    triggerTextChunk('sess-rate', 'rate limited text');
    await flushSetImmediate();

    const cronBuffer = pvt['cronBuffer'] as Map<
      string,
      { buffer: string; timer: unknown; pendingRetry?: string }
    >;
    expect(cronBuffer.has('sess-rate')).toBe(true);

    // Advance past the initial 2s flush to trigger send
    // 日本語: 最初の 2 秒のフラッシュを過ぎるまで時間を進め、送信させる
    await vi.advanceTimersByTimeAsync(2000);
    // Buffer should still exist after transient failure (retry scheduled)
    // 日本語: 一時的失敗の後もバッファは残っているはず（リトライが予約済み）
    expect(cronBuffer.has('sess-rate')).toBe(true);

    // Advance past the 5s retry delay
    // 日本語: 5 秒のリトライ待ちを過ぎるまで時間を進める
    await vi.advanceTimersByTimeAsync(5000);

    // Retry should have succeeded and cleaned up
    // 日本語: リトライが成功し、後片付けされているはず
    expect(cronBuffer.has('sess-rate')).toBe(false);
    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);

    stderrSpy.mockRestore();
  });

  // 【補足】一時的失敗の後、リトライ時点で送信先が解決できなくなった（セッションの紐付けが消えた等）場合は、
  // 「no target」とログを出してエントリを削除する（黙って捨てずに、失われたことを記録する）。
  it('transient failure, retry target is null → buffer cleaned up', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    const router = (ch as unknown as Record<string, unknown>)['router'] as {
      getTarget: ReturnType<typeof vi.fn>;
    };
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    // First call fails with RATE_LIMITED
    // 日本語: 1 回目の呼び出しは RATE_LIMITED で失敗する
    mockSendQQMessage.mockRejectedValueOnce(
      new DeliveryError('RATE_LIMITED', 'rate limited'),
    );

    // 【補足】stderr への書き込みを横取りして画面に出さず、ログ内容を検査できるようにする。
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    triggerTextChunk('sess-null-target', 'text with no target');
    await flushSetImmediate();
    await vi.advanceTimersByTimeAsync(2000);

    // Reset router.getTarget to return null for retry
    // 日本語: リトライ時だけ router.getTarget が null を返すように設定し直す
    router.getTarget.mockReturnValueOnce(null);

    await vi.advanceTimersByTimeAsync(5000);

    const cronBuffer = pvt['cronBuffer'] as Map<string, unknown>;
    expect(cronBuffer.has('sess-null-target')).toBe(false);

    const calls = stderrSpy.mock.calls.map((c) => String(c[0]));
    expect(
      calls.some((c) =>
        c.includes('Cron flush dropped after retry: no target'),
      ),
    ).toBe(true);

    stderrSpy.mockRestore();
  });

  // 【補足】リトライ 1 が恒久的エラーで失敗した場合、そこで打ち切ってログを出しエントリを削除する。
  it('retry send also fails → error logged, buffer cleaned up', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    // First call fails with RATE_LIMITED
    // 日本語: 1 回目の呼び出しは RATE_LIMITED で失敗する
    mockSendQQMessage.mockRejectedValueOnce(
      new DeliveryError('RATE_LIMITED', 'rate limited'),
    );
    // Retry also fails with a permanent error
    // 日本語: リトライも恒久的エラーで失敗する
    mockSendQQMessage.mockRejectedValueOnce(
      new DeliveryError('RETRY_EXHAUSTED', 'retries exhausted'),
    );

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    triggerTextChunk('sess-retry-fail', 'text that will fail twice');
    await flushSetImmediate();
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(5000);

    const cronBuffer = pvt['cronBuffer'] as Map<string, unknown>;
    expect(cronBuffer.has('sess-retry-fail')).toBe(false);

    const calls = stderrSpy.mock.calls.map((c) => String(c[0]));
    expect(calls.some((c) => c.includes('Cron flush retry failed'))).toBe(true);
    stderrSpy.mockRestore();
  });

  // 【補足】resolveRoute()（送信先 URL とトークンの準備）が「一時的にブロック（transient）」を返した場合のテスト。
  // この場合 sendMessageWithReplyContext は例外ではなく「ブロックされた」という値で正常終了するため、
  // 素直に成功扱いするとエントリが削除されてテキストが黙って失われる。そうならず、pendingRetry に
  // 退避して 5 秒後にリトライし、2 回目で届くことを確認する。
  // pvt['resolveRoute'] を差し替えて、1 回目だけブロック・2 回目以降は本物を呼ぶようにしている。
  it('re-buffers a route-blocked cron flush instead of silently dropping it (transient)', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    // A failed token refresh resolves as 'transient' (resolveRoute does not
    // throw); the retry attempt then resolves a usable route.
    // 日本語: トークン更新の失敗は 'transient' として値で返る（resolveRoute は例外を投げない）。
    // その後のリトライでは使えるルートが解決される。
    const realResolveRoute = pvt['resolveRoute'] as (
      chatId: string,
    ) => Promise<unknown>;
    let routeCalls = 0;
    pvt['resolveRoute'] = async (chatId: string) => {
      routeCalls++;
      if (routeCalls === 1) return { block: 'transient' };
      return realResolveRoute.call(ch, chatId);
    };

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    triggerTextChunk('sess-blocked', 'blocked cron text');
    await flushSetImmediate();
    const cronBuffer = pvt['cronBuffer'] as Map<
      string,
      {
        buffer: string;
        timer: unknown;
        pendingRetry?: string;
        retryCount?: number;
      }
    >;
    expect(cronBuffer.has('sess-blocked')).toBe(true);

    // The flush timer fires; the blocked send must not delete the entry (the
    // success body would, because the buffer was already cleared) — the
    // payload must be parked for retry.
    // 日本語: フラッシュのタイマーが発火する。ブロックされた送信でエントリを削除してはならない
    // （バッファは既に空にされているので、成功時の処理ならエントリを消してしまう）— 送るはずだった内容を
    // リトライ用に退避（park）しておく必要がある。
    await vi.advanceTimersByTimeAsync(2000);

    expect(cronBuffer.has('sess-blocked')).toBe(true);
    expect(cronBuffer.get('sess-blocked')!.pendingRetry).toBe(
      'blocked cron text',
    );
    expect(mockSendQQMessage).not.toHaveBeenCalled();
    expect(stderrSpy.mock.calls.map((c) => String(c[0])).join('')).toContain(
      'Cron flush send error',
    );

    // 5s retry delay; the retry's route resolves and the text reaches the wire.
    // 日本語: 5 秒のリトライ待ち。リトライではルートが解決し、テキストが実際に送信される。
    await vi.advanceTimersByTimeAsync(5000);

    expect(cronBuffer.has('sess-blocked')).toBe(false);
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(mockSendQQMessage).toHaveBeenCalledWith(
      'https://api.sgroup.qq.com',
      '/v2/users/test-chat/messages',
      'test-token',
      { msg_type: 2, markdown: { content: 'blocked cron text' } },
    );
    stderrSpy.mockRestore();
  });

  // Regression: a chunk that arrives while a send is genuinely in flight must
  // not be stranded when that attempt fails and its retry succeeds. The retry
  // scheduling clears the in-flight chunk's own flush timer, so the successful
  // attempt has to re-arm it instead of leaving the buffer with no timer.
  //
  // 日本語
  // 回帰テスト: 送信が実際に進行中（in flight）の間に届いたチャンクは、その試行が失敗してリトライが成功したときに
  // 取り残されてはならない。リトライの予約処理は、進行中に届いたチャンク用のフラッシュタイマーを消してしまうので、
  // 成功した試行がタイマーを再設定（re-arm）する必要がある。そうしないとタイマーの無いバッファが残り、二度と送られない。
  // 【補足】時系列: A を送信開始（resolveRoute で停止）→ B が届く → A の試行が transient でブロック（A を退避、
  // B のタイマーは消える）→ 5 秒後のリトライで A 送信成功 → B 用のタイマーが再設定されている → 2 秒後に B 送信。
  it('re-arms the flush for a chunk that arrived while the cron send was in flight', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    // Attempt 1 hangs in resolveRoute so chunk B can arrive mid-send; the
    // retry then resolves a usable route.
    // 日本語: 試行 1 は resolveRoute で止めておき、送信途中にチャンク B が届くようにする。リトライでは使えるルートが解決する。
    // 【補足】releaseFirstRoute を呼ぶまで 1 回目の resolveRoute が完了しない（外から解放できる Promise）。
    const realResolveRoute = pvt['resolveRoute'] as (
      chatId: string,
    ) => Promise<unknown>;
    let releaseFirstRoute: (() => void) | null = null;
    let routeCalls = 0;
    pvt['resolveRoute'] = async (chatId: string) => {
      routeCalls++;
      if (routeCalls === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstRoute = resolve;
        });
        return { block: 'transient' };
      }
      return realResolveRoute.call(ch, chatId);
    };

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    triggerTextChunk('sess-midflight', 'A');
    await flushSetImmediate();

    const cronBuffer = pvt['cronBuffer'] as Map<
      string,
      { buffer: string; timer: unknown; pendingRetry?: string }
    >;

    // The 2s flush fires and attempt 1 stays in flight.
    // 日本語: 2 秒のフラッシュが発火し、試行 1 は進行中のまま止まる。
    await vi.advanceTimersByTimeAsync(2000);
    expect(routeCalls).toBe(1);
    expect(cronBuffer.get('sess-midflight')!.buffer).toBe('');

    // Chunk B arrives while attempt 1 is in flight, arming its own flush.
    // 日本語: 試行 1 の進行中にチャンク B が届き、B 自身のフラッシュタイマーが設定される。
    triggerTextChunk('sess-midflight', 'B');
    await flushSetImmediate();
    expect(cronBuffer.get('sess-midflight')!.buffer).toBe('B');
    expect(cronBuffer.get('sess-midflight')!.timer).not.toBeNull();

    // Attempt 1 resolves route-blocked (transient): A is parked for the retry
    // and B's flush timer is cleared by the retry scheduling.
    // 日本語: 試行 1 がルートブロック（transient）で終わる: A はリトライ用に退避され、
    // B のフラッシュタイマーはリトライの予約処理によって消される。
    releaseFirstRoute!();
    await vi.advanceTimersByTimeAsync(0);
    expect(cronBuffer.get('sess-midflight')!.pendingRetry).toBe('A');
    expect(mockSendQQMessage).not.toHaveBeenCalled();

    // Retry 1 resolves a route and A reaches the wire.
    // 日本語: リトライ 1 でルートが解決し、A が送信される。
    await vi.advanceTimersByTimeAsync(5000);
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(mockSendQQMessage).toHaveBeenLastCalledWith(
      'https://api.sgroup.qq.com',
      '/v2/users/test-chat/messages',
      'test-token',
      { msg_type: 2, markdown: { content: 'A' } },
    );
    // The residual must already be owned by a fresh flush timer.
    // 日本語: 残り（B）は既に新しいフラッシュタイマーの管理下にあるはず。
    expect(cronBuffer.has('sess-midflight')).toBe(true);
    expect(cronBuffer.get('sess-midflight')!.buffer).toBe('B');
    expect(cronBuffer.get('sess-midflight')!.timer).not.toBeNull();

    // No further chunk arrives: B must still be delivered by that timer.
    // 日本語: これ以上チャンクが来なくても、そのタイマーによって B が送信されるはず。
    await vi.advanceTimersByTimeAsync(2000);
    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    expect(mockSendQQMessage).toHaveBeenLastCalledWith(
      'https://api.sgroup.qq.com',
      '/v2/users/test-chat/messages',
      'test-token',
      { msg_type: 2, markdown: { content: 'B' } },
    );
    expect(cronBuffer.has('sess-midflight')).toBe(false);

    stderrSpy.mockRestore();
  });

  // 【補足】resolveRoute() が「恒久的ブロック（permanent。チャネル破棄済み・不正な chatId・チャット種別不明など）」を
  // 返した場合は、リトライせずに破棄する。ただし黙って消すのではなく、FALLBACK_FAILED と理由をログに残すことを確認する。
  it('drops a route-blocked cron flush with a loss log, not silently (permanent)', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;
    pvt['resolveRoute'] = async () => ({ block: 'permanent' });

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    triggerTextChunk('sess-perm', 'permanent blocked text');
    await flushSetImmediate();
    await vi.advanceTimersByTimeAsync(2000);

    const cronBuffer = pvt['cronBuffer'] as Map<string, unknown>;
    // Permanent: the entry is dropped, but through the .catch() arm that names
    // the loss instead of the success body's silent delete.
    // 日本語: 恒久的ブロック: エントリは破棄されるが、成功時の処理による黙った削除ではなく、
    // 損失を明示する .catch() 側の経路を通って破棄される。
    expect(cronBuffer.has('sess-perm')).toBe(false);
    expect(mockSendQQMessage).not.toHaveBeenCalled();
    const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(logged).toContain('Cron flush send error');
    expect(logged).toContain('FALLBACK_FAILED');
    expect(logged).toContain(
      'outgoing route permanently blocked for test-chat',
    );
    stderrSpy.mockRestore();
  });

  // 【補足】初回とリトライ 1 の両方が一時的にブロックされても、テキストを捨てずに再退避し、
  // 10 秒後の再リトライ（ラダーの最終段）で送信できることを確認する。
  it('a route-blocked cron retry 1 re-schedules instead of dropping the text', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    // The initial flush and retry 1 are blocked; retry 2 resolves a usable
    // route, so the text must survive retry 1 and reach the wire.
    // 日本語: 初回のフラッシュとリトライ 1 はブロックされ、リトライ 2 で使えるルートが解決する。
    // したがってテキストはリトライ 1 を生き延びて、実際に送信されなければならない。
    const realResolveRoute = pvt['resolveRoute'] as (
      chatId: string,
    ) => Promise<unknown>;
    let routeCalls = 0;
    pvt['resolveRoute'] = async (chatId: string) => {
      routeCalls++;
      if (routeCalls <= 2) return { block: 'transient' };
      return realResolveRoute.call(ch, chatId);
    };

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    triggerTextChunk('sess-retry-blocked', 'retry blocked text');
    await flushSetImmediate();
    const cronBuffer = pvt['cronBuffer'] as Map<
      string,
      {
        buffer: string;
        timer: unknown;
        pendingRetry?: string;
        retryCount?: number;
      }
    >;

    await vi.advanceTimersByTimeAsync(2000);
    expect(cronBuffer.get('sess-retry-blocked')!.pendingRetry).toBe(
      'retry blocked text',
    );

    // Retry 1 is blocked too: the retry's success body would drop the parked
    // text silently, so it must be parked again for retry 2 instead.
    // 日本語: リトライ 1 もブロックされる。リトライ側の成功時処理だと退避中のテキストを黙って捨ててしまうので、
    // 代わりにリトライ 2 のために再び退避しなければならない。
    await vi.advanceTimersByTimeAsync(5000);
    expect(cronBuffer.has('sess-retry-blocked')).toBe(true);
    expect(cronBuffer.get('sess-retry-blocked')!.pendingRetry).toBe(
      'retry blocked text',
    );
    expect(mockSendQQMessage).not.toHaveBeenCalled();
    expect(stderrSpy.mock.calls.map((c) => String(c[0])).join('')).toContain(
      'Cron flush retry failed',
    );

    // Retry 2's 10s backoff: its route resolves and the text reaches the wire.
    // 日本語: リトライ 2 は 10 秒のバックオフ後に実行され、ルートが解決してテキストが送信される。
    await vi.advanceTimersByTimeAsync(10000);
    expect(cronBuffer.has('sess-retry-blocked')).toBe(false);
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(mockSendQQMessage).toHaveBeenCalledWith(
      'https://api.sgroup.qq.com',
      '/v2/users/test-chat/messages',
      'test-token',
      { msg_type: 2, markdown: { content: 'retry blocked text' } },
    );
    stderrSpy.mockRestore();
  });

  // 【補足】初回は一時的ブロック、リトライ 1 で恒久的ブロックになった場合、そこで打ち切って損失をログに残す。
  it('a permanently blocked cron retry 1 drops the text with a loss log', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    let routeCalls = 0;
    pvt['resolveRoute'] = async () => {
      routeCalls++;
      return { block: routeCalls === 1 ? 'transient' : 'permanent' };
    };

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    triggerTextChunk('sess-retry-perm', 'permanently blocked retry');
    await flushSetImmediate();
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(5000);

    const cronBuffer = pvt['cronBuffer'] as Map<string, unknown>;
    expect(cronBuffer.has('sess-retry-perm')).toBe(false);
    expect(mockSendQQMessage).not.toHaveBeenCalled();
    const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(logged).toContain('Cron flush retry failed');
    expect(logged).toContain('FALLBACK_FAILED');
    expect(logged).toContain(
      'outgoing route permanently blocked for test-chat',
    );
    stderrSpy.mockRestore();
  });

  // 【補足】毎回一時的ブロックが続く場合、3 段階（2 秒 → 5 秒 → 10 秒）を使い切った時点で諦め、
  // 「retries exhausted, dropped 10 chars」と失った文字数をログに残すことを確認する（無限リトライしない）。
  it('a route-blocked cron re-retry drops the text with an exhaustion log', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    // Every attempt is blocked transiently, so the final one is the re-retry.
    // 日本語: すべての試行が一時的にブロックされるので、最後の試行は再リトライ（re-retry）になる。
    pvt['resolveRoute'] = async () => ({ block: 'transient' });

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    triggerTextChunk('sess-exhausted', 'exhaust me');
    await flushSetImmediate();
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(10000);

    const cronBuffer = pvt['cronBuffer'] as Map<string, unknown>;
    expect(cronBuffer.has('sess-exhausted')).toBe(false);
    expect(mockSendQQMessage).not.toHaveBeenCalled();
    const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(logged).toContain('Cron flush re-retry failed');
    expect(logged).toContain(
      'Cron flush retries exhausted, dropped 10 chars for session sess-exhausted',
    );
    stderrSpy.mockRestore();
  });

  // 【補足】最終段の再リトライ（3 回目の resolveRoute）が恒久的ブロックだった場合も、損失をログに残して破棄する。
  it('a permanently blocked cron re-retry drops the text with a loss log', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    let routeCalls = 0;
    pvt['resolveRoute'] = async () => {
      routeCalls++;
      return { block: routeCalls === 3 ? 'permanent' : 'transient' };
    };

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    triggerTextChunk('sess-reretry-perm', 're-retry permanently blocked');
    await flushSetImmediate();
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(10000);

    const cronBuffer = pvt['cronBuffer'] as Map<string, unknown>;
    expect(cronBuffer.has('sess-reretry-perm')).toBe(false);
    expect(mockSendQQMessage).not.toHaveBeenCalled();
    const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(logged).toContain('Cron flush re-retry failed');
    expect(logged).toContain('FALLBACK_FAILED');
    expect(logged).toContain(
      'outgoing route permanently blocked for test-chat',
    );
    stderrSpy.mockRestore();
  });

  // Review finding on #13882: the terminal exits of the retry ladder deleted
  // the whole entry, including text that arrived while the failed send was in
  // flight and was never attempted.
  //
  // 日本語
  // #13882 のレビュー指摘: リトライラダーの終端（打ち切り）の出口がエントリ全体を削除しており、
  // 失敗した送信の進行中に届いた、まだ一度も送信を試みていないテキストまで消していた。
  // 【補足】以下のテストはこの不具合の回帰テスト。打ち切るのは「送ろうとして失敗した分」だけで、
  // 送信中に新しく届いた分（residual = 残り）はバッファに残し、通常のフラッシュで改めて送る。
  it('keeps text that arrived during an in-flight cron send when the retries are exhausted', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    // Attempt 1 and retry 1 fail transiently.
    // 日本語: 試行 1 とリトライ 1 は一時的失敗にする。
    mockSendQQMessage.mockRejectedValueOnce(
      new DeliveryError('RATE_LIMITED', 'rate limited'),
    );
    mockSendQQMessage.mockRejectedValueOnce(
      new DeliveryError('RATE_LIMITED', 'rate limited'),
    );

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    triggerTextChunk('sess-late', 'first');
    await flushSetImmediate();
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(5000);

    // The re-retry is in flight when new text arrives; it fails too, so the
    // ladder is exhausted while that text has never been attempted.
    // 日本語: 再リトライの進行中に新しいテキストが届く。再リトライも失敗するので、そのテキストを一度も送ろうと
    // していないままラダーを使い切ることになる。
    // 【補足】mockImplementationOnce で「rejectLast を呼ぶまで終わらない送信」を作り、失敗のタイミングを制御している。
    let rejectLast!: (e: unknown) => void;
    mockSendQQMessage.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectLast = reject;
        }),
    );
    await vi.advanceTimersByTimeAsync(10000);
    triggerTextChunk('sess-late', 'late');
    await flushSetImmediate();
    rejectLast(new DeliveryError('RATE_LIMITED', 'rate limited'));
    await vi.advanceTimersByTimeAsync(0);

    const cronBuffer = pvt['cronBuffer'] as Map<
      string,
      { buffer: string; timer: unknown }
    >;
    // Exhaustion must keep the never-attempted residual and name it.
    // 日本語: 使い切った場合でも、一度も試していない残り（'late' の 4 文字）は保持し、そのことをログに出す。
    expect(cronBuffer.get('sess-late')?.buffer).toBe('late');
    expect(stderrSpy.mock.calls.map((c) => String(c[0])).join('')).toContain(
      'kept 4 chars that arrived during the retries for a later flush',
    );

    // ...and the re-armed flush must still deliver it.
    // 日本語: …そして再設定されたフラッシュがそれを届けなければならない（送信は通算 4 回目）。
    await vi.advanceTimersByTimeAsync(2000);
    expect(mockSendQQMessage).toHaveBeenCalledTimes(4);
    const body = mockSendQQMessage.mock.calls[3][3] as Record<string, unknown>;
    expect((body.markdown as Record<string, string>).content).toBe('late');
    expect(cronBuffer.has('sess-late')).toBe(false);

    stderrSpy.mockRestore();
  });

  // The three permanent-failure exits of the ladder (first send, retry 1,
  // re-retry) must each abandon the payload without taking text that arrived
  // while that attempt was in flight.
  //
  // 日本語
  // ラダーの 3 つの恒久的失敗の出口（初回送信、リトライ 1、再リトライ）は、いずれも送ろうとした内容は諦めつつ、
  // その試行の進行中に届いたテキストを巻き添えにしてはならない。
  // 【補足】it.each の各行は [説明文, 恒久的失敗の前に起きる一時的失敗の回数]。回数ぶん RATE_LIMITED で失敗させた後、
  // 次の試行を保留しておき、その間に 'late' を届けてから RETRY_EXHAUSTED で失敗させる。
  const terminalExitRows: Array<[string, number]> = [
    ['the first send', 0],
    ['retry 1', 1],
    ['the re-retry', 2],
  ];
  it.each(terminalExitRows)(
    'keeps text that arrived during an in-flight cron send when %s fails permanently',
    async (_attempt, priorTransientFailures) => {
      const ch = makeChannel();
      const pvt = ch as unknown as Record<string, unknown>;
      pvt['_ready'] = true;
      pvt['_inCronFlow'] = 1;

      for (let i = 0; i < priorTransientFailures; i++) {
        mockSendQQMessage.mockRejectedValueOnce(
          new DeliveryError('RATE_LIMITED', 'rate limited'),
        );
      }
      let rejectAttempt!: (e: unknown) => void;
      mockSendQQMessage.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectAttempt = reject;
          }),
      );

      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);

      triggerTextChunk('sess-terminal', 'first');
      await flushSetImmediate();
      await vi.advanceTimersByTimeAsync(2000);
      if (priorTransientFailures >= 1) {
        await vi.advanceTimersByTimeAsync(5000);
      }
      if (priorTransientFailures >= 2) {
        await vi.advanceTimersByTimeAsync(10000);
      }

      // New text arrives while the doomed attempt is in flight; the permanent
      // failure then abandons the payload but must not take the residual.
      // 日本語: 失敗が決まっている試行の進行中に新しいテキストが届く。続く恒久的失敗で送信内容は諦めるが、
      // 残り（residual）まで持って行ってはならない。
      triggerTextChunk('sess-terminal', 'late');
      await flushSetImmediate();
      rejectAttempt(new DeliveryError('RETRY_EXHAUSTED', 'network error'));
      await vi.advanceTimersByTimeAsync(0);

      const cronBuffer = pvt['cronBuffer'] as Map<
        string,
        { buffer: string; timer: unknown }
      >;
      expect(cronBuffer.get('sess-terminal')?.buffer).toBe('late');

      await vi.advanceTimersByTimeAsync(2000);
      expect(mockSendQQMessage).toHaveBeenCalledTimes(
        priorTransientFailures + 2,
      );
      const body = mockSendQQMessage.mock.calls[
        priorTransientFailures + 1
      ][3] as Record<string, unknown> | undefined;
      expect((body?.markdown as Record<string, string>).content).toBe('late');
      expect(cronBuffer.has('sess-terminal')).toBe(false);

      stderrSpy.mockRestore();
    },
  );

  // Both no-target exits of the ladder (retry 1 and the re-retry) must keep a
  // residual that arrived while the failed attempt was in flight.
  //
  // 日本語
  // ラダーの「送信先なし（no target）」の 2 つの出口（リトライ 1 と再リトライ）でも、失敗した試行の進行中に
  // 届いた残りを保持しなければならない。
  // 【補足】router.getTarget.mockReturnValueOnce(null) で、該当するリトライの時点だけ送信先が見つからない状況を作る。
  const noTargetExitRows: Array<[string, number]> = [
    ['retry 1', 0],
    ['the re-retry', 1],
  ];
  it.each(noTargetExitRows)(
    're-arms text that arrived during an in-flight cron send when %s finds no target',
    async (_attempt, priorTransientFailures) => {
      const ch = makeChannel();
      const pvt = ch as unknown as Record<string, unknown>;
      const router = (ch as unknown as Record<string, unknown>)['router'] as {
        getTarget: ReturnType<typeof vi.fn>;
      };
      pvt['_ready'] = true;
      pvt['_inCronFlow'] = 1;

      let rejectFirst!: (e: unknown) => void;
      mockSendQQMessage.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          }),
      );
      if (priorTransientFailures === 1) {
        mockSendQQMessage.mockRejectedValueOnce(
          new DeliveryError('RATE_LIMITED', 'rate limited'),
        );
      }

      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);

      triggerTextChunk('sess-no-target', 'A');
      await flushSetImmediate();
      await vi.advanceTimersByTimeAsync(2000);

      // B arrives while attempt 1 is in flight; the exit that follows finds no
      // route, so B was never attempted.
      // 日本語: 試行 1 の進行中に B が届く。続く出口ではルートが見つからないので、B は一度も送信を試みられていない。
      triggerTextChunk('sess-no-target', 'B');
      await flushSetImmediate();
      if (priorTransientFailures === 0) {
        router.getTarget.mockReturnValueOnce(null);
      }
      rejectFirst(new DeliveryError('RATE_LIMITED', 'rate limited'));
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5000);
      if (priorTransientFailures === 1) {
        router.getTarget.mockReturnValueOnce(null);
        await vi.advanceTimersByTimeAsync(10000);
      }

      const cronBuffer = pvt['cronBuffer'] as Map<
        string,
        { buffer: string; timer: unknown }
      >;
      expect(cronBuffer.get('sess-no-target')?.buffer).toBe('B');
      expect(stderrSpy.mock.calls.map((c) => String(c[0])).join('')).toContain(
        'Cron flush dropped after retry: no target',
      );

      // The re-armed flush delivers the residual once the route resolves.
      // 日本語: ルートが解決すれば、再設定されたフラッシュが残りを届ける。
      await vi.advanceTimersByTimeAsync(2000);
      expect(mockSendQQMessage).toHaveBeenCalledTimes(
        priorTransientFailures + 2,
      );
      const body = mockSendQQMessage.mock.calls[
        priorTransientFailures + 1
      ][3] as Record<string, unknown> | undefined;
      expect((body?.markdown as Record<string, string>).content).toBe('B');
      expect(cronBuffer.has('sess-no-target')).toBe(false);

      stderrSpy.mockRestore();
    },
  );

  // 【補足】古い送信チェーンが失敗処理をしている間に、同じセッションに新しいエントリ（後継）が作られた場合、
  // 古いチェーンの後片付けが後継エントリを誤って削除しないことを確認する（実装は `cronBuffer.get(sessionId) !== entry` で自分のエントリかを判定する）。
  it('keeps a successor entry created while a failed cron flush is being handled', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    // The first flush's send stays in flight while a successor entry takes
    // over the session (the old entry was dropped, then new text arrived).
    // 日本語: 最初のフラッシュの送信は進行中のまま、その間に後継エントリがセッションを引き継ぐ
    // （古いエントリが削除され、その後に新しいテキストが届いた状況）。
    let rejectSend!: (e: unknown) => void;
    mockSendQQMessage.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSend = reject;
        }),
    );
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    triggerTextChunk('sess-overlap', 'first');
    await flushSetImmediate();
    await vi.advanceTimersByTimeAsync(2000);

    const cronBuffer = pvt['cronBuffer'] as Map<
      string,
      { buffer: string; timer: unknown }
    >;
    cronBuffer.delete('sess-overlap');
    triggerTextChunk('sess-overlap', 'D');
    await flushSetImmediate();
    expect(cronBuffer.get('sess-overlap')!.buffer).toBe('D');

    // The old chain gives up permanently: it must not delete the successor.
    // 日本語: 古いチェーンは恒久的に諦めるが、後継エントリを削除してはならない。
    rejectSend(new DeliveryError('RETRY_EXHAUSTED', 'network error'));
    await vi.advanceTimersByTimeAsync(0);

    expect(cronBuffer.get('sess-overlap')?.buffer).toBe('D');

    stderrSpy.mockRestore();
  });

  // The re-armed flush must not spin when the route never comes back: it runs
  // the normal flush once, which drops the residual through the existing
  // no-target loss log and deletes the entry.
  //
  // 日本語
  // ルートが二度と戻らない場合に、再設定されたフラッシュが空回り（無限ループ）してはならない。通常のフラッシュを
  // 1 回だけ実行し、既存の「送信先なし」の損失ログを出して残りを破棄し、エントリを削除する。
  it('drops the re-armed residual with a loss log when the route never returns', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    const router = (ch as unknown as Record<string, unknown>)['router'] as {
      getTarget: ReturnType<typeof vi.fn>;
    };
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    let rejectFirst!: (e: unknown) => void;
    mockSendQQMessage.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    triggerTextChunk('sess-no-route', 'A');
    await flushSetImmediate();
    await vi.advanceTimersByTimeAsync(2000);
    triggerTextChunk('sess-no-route', 'B');
    await flushSetImmediate();

    // The route never comes back, so every later lookup returns null.
    // 日本語: ルートは二度と戻らないので、以降の検索はすべて null を返す。
    router.getTarget.mockReturnValue(null);
    rejectFirst(new DeliveryError('RATE_LIMITED', 'rate limited'));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5000);

    const cronBuffer = pvt['cronBuffer'] as Map<
      string,
      { buffer: string; timer: unknown }
    >;
    expect(cronBuffer.get('sess-no-route')?.buffer).toBe('B');

    // One re-armed flush, then the entry is gone with the loss named.
    // 日本語: 再設定されたフラッシュが 1 回走り、損失がログに出たうえでエントリが消える。
    await vi.advanceTimersByTimeAsync(2000);
    expect(cronBuffer.has('sess-no-route')).toBe(false);
    expect(stderrSpy.mock.calls.map((c) => String(c[0])).join('')).toContain(
      'Cron flush dropped: no target for session sess-no-route, lost 1 chars',
    );

    // Nothing is re-armed behind it: no further attempts over the next minute.
    // 日本語: その後ろで何も再設定されない: 次の 1 分間、追加の送信試行は起きない。
    await vi.advanceTimersByTimeAsync(60000);
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(cronBuffer.has('sess-no-route')).toBe(false);

    stderrSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// _inCronFlow depth counter
// （_inCronFlow 深さカウンター）
// ---------------------------------------------------------------------------
// 【補足】runCronFlow(fn) は fn の実行中だけ _inCronFlow を +1 し、終了時に finally で -1 するラッパー。
// boolean ではなくカウンターなので、cron フローが同時に複数走っても、先に終わった方が「フロー外」に
// 戻してしまう（後のフローの出力を取りこぼす）ことがない。
describe('_inCronFlow depth counter', () => {
  // 【補足】2 つのフローを同時に開始すると深さは 1 → 2、終わるごとに 2 → 1 → 0 と正しく戻ることを確認する。
  it('supports concurrent runCronFlow without stomping depth', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;

    let resolve1!: () => void;
    let resolve2!: () => void;
    const p1 = new Promise<void>((r) => {
      resolve1 = r;
    });
    const p2 = new Promise<void>((r) => {
      resolve2 = r;
    });

    const runCronFlow = (
      ch as unknown as {
        runCronFlow: (fn: () => Promise<void>) => Promise<void>;
      }
    ).runCronFlow.bind(ch);

    const flow1 = runCronFlow(async () => {
      await p1;
    });
    expect(pvt['_inCronFlow']).toBe(1);

    const flow2 = runCronFlow(async () => {
      await p2;
    });
    expect(pvt['_inCronFlow']).toBe(2);

    resolve1();
    await flow1;
    expect(pvt['_inCronFlow']).toBe(1);

    resolve2();
    await flow2;
    expect(pvt['_inCronFlow']).toBe(0);
  });

  // 【補足】fn が例外を投げても finally で必ず減算され、例外は呼び出し元へ伝わることを確認する。
  // 減算漏れがあると _inCronFlow が 0 に戻らず、以後の通常出力まで cron バッファに取り込まれてしまう。
  it('runCronFlow finally decrements even when fn throws', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;

    const runCronFlow = (
      ch as unknown as {
        runCronFlow: (fn: () => Promise<void>) => Promise<void>;
      }
    ).runCronFlow.bind(ch);

    expect(pvt['_inCronFlow']).toBe(0);

    await expect(
      runCronFlow(async () => {
        throw new Error('cron task failed');
      }),
    ).rejects.toThrow('cron task failed');

    // Depth must be 0 even after the function threw
    // 日本語: 関数が例外を投げた後でも深さは 0 でなければならない
    expect(pvt['_inCronFlow']).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// disconnect cron cleanup
// （切断時の cron 関連の後片付け）
// ---------------------------------------------------------------------------
// 【補足】disconnect()（内部で resetRoutingState()）が cron の状態を確実に初期化することを検証する。
// 残ったタイマーが切断後に発火すると、破棄済みのチャネルから送信しようとしたりプロセス終了を妨げたりする。
describe('disconnect cron cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    textChunkHandlers.length = 0;
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('clears cronBuffer entries and cancels their timers on disconnect', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    triggerTextChunk('sess-disc', 'pending cron text');
    vi.advanceTimersByTime(0); // let setImmediate fire （setImmediate のコールバックを実行させる）

    const cronBuffer = pvt['cronBuffer'] as Map<
      string,
      { buffer: string; timer: ReturnType<typeof setTimeout> | null }
    >;
    expect(cronBuffer.has('sess-disc')).toBe(true);
    const entry = cronBuffer.get('sess-disc')!;
    expect(entry.timer).not.toBeNull();

    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');

    (ch as unknown as { disconnect: () => void }).disconnect();

    // Timer was cancelled
    // 日本語: タイマーがキャンセルされた
    expect(clearTimeoutSpy).toHaveBeenCalled();
    // Buffer was cleared
    // 日本語: バッファが空になった
    expect(cronBuffer.size).toBe(0);

    clearTimeoutSpy.mockRestore();
  });

  // 【補足】切断時に未完了の cron フローが残っていても（深さ 3）、深さを 0 に戻すことを確認する。
  it('disconnect resets _inCronFlow depth to zero', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_inCronFlow'] = 3;

    (ch as unknown as { disconnect: () => void }).disconnect();

    expect(pvt['_inCronFlow']).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// prompt/cron discriminator (issue #6094)
// （プロンプト/cron の判別、issue #6094）
// ---------------------------------------------------------------------------
// 【補足】同じ textChunk イベントが「通常の対話ターン（prompt）の応答」なのか「cron 実行の出力」なのかを
// どう見分けるかの検証。判別は activePromptSessions（onPromptStart で追加、onPromptEnd / onSessionDied で削除）で行う。
// 以前は streamState（ストリーミング表示用の状態）の有無で判定していたため、ターン終了後に残った
// streamState が cron 出力を黙って捨てる不具合（#6094）があった。
describe('prompt/cron textChunk discriminator (#6094)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    textChunkHandlers.length = 0;
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function flushSetImmediate(): Promise<void> {
    await vi.advanceTimersByTimeAsync(0);
  }

  // 【補足】protected な onPromptStart/onPromptEnd をテストから呼ぶための型付け直しヘルパー。
  function promptHooks(ch: QQChannelClass): {
    onPromptStart: (chatId: string, sessionId: string) => void;
    onPromptEnd: (chatId: string, sessionId: string) => void;
  } {
    return ch as unknown as {
      onPromptStart: (chatId: string, sessionId: string) => void;
      onPromptEnd: (chatId: string, sessionId: string) => void;
    };
  }

  // 【補足】cron フロー中でも、対話ターン中のセッションのチャンクは cronBuffer に取り込まず送信もしない（二重送信防止）。
  it('prompt chunks during a cron flow are not duplicated into cronBuffer', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;

    // ChannelBase brackets every prompt turn with onPromptStart/onPromptEnd.
    // 日本語: ChannelBase はすべての対話ターンを onPromptStart/onPromptEnd で挟む。
    promptHooks(ch).onPromptStart('test-chat', 'sess-prompt');

    // A cron flow is active concurrently (scheduled-message flow in flight).
    // 日本語: 同時に cron フローも動いている（予約メッセージのフローが進行中）。
    pvt['_inCronFlow'] = 1;

    triggerTextChunk('sess-prompt', 'prompt response text');
    await flushSetImmediate();

    const cronBuffer = pvt['cronBuffer'] as Map<string, { buffer: string }>;
    // The prompt text belongs to an active prompt — it must not be captured
    // by the cron buffer.
    // 日本語: このテキストは進行中の対話ターンのもの — cron バッファに取り込まれてはならない。
    expect(cronBuffer.has('sess-prompt')).toBe(false);

    await vi.advanceTimersByTimeAsync(2000);
    expect(mockSendQQMessage).not.toHaveBeenCalled();

    promptHooks(ch).onPromptEnd('test-chat', 'sess-prompt');
  });

  // 【補足】対話ターンが無いセッションの cron 出力は通常どおり配信される（判別が過剰に止めないこと）。
  it('cron chunks without an active prompt are still delivered', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    triggerTextChunk('sess-cron', 'cron text');
    await flushSetImmediate();

    await vi.advanceTimersByTimeAsync(2000);

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(mockSendQQMessage).toHaveBeenCalledWith(
      'https://api.sgroup.qq.com',
      '/v2/users/test-chat/messages',
      'test-token',
      { msg_type: 2, markdown: { content: 'cron text' } },
    );
  });

  // #6094 item 2: a lingering streamState entry from an earlier prompt (e.g.
  // cancelled/errored turn whose cleanup has not settled) silently drops all
  // subsequent cron textChunks for the same sessionId because the guard keys
  // on streamState. The guard must key on whether a prompt turn is actually
  // active, not on residual streaming state.
  //
  // 日本語
  // #6094 item 2: 以前の対話ターンの streamState エントリが残っていると（例: キャンセルやエラーで終わり、
  // 後片付けがまだ済んでいないターン）、ガードが streamState を見ていたため、同じ sessionId の以降の cron の
  // textChunk がすべて黙って捨てられていた。ガードは残ったストリーミング状態ではなく、
  // 対話ターンが実際に進行中かどうかで判定しなければならない。
  it('item 2: lingering streamState entry after prompt end does not block cron delivery', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;

    // A prompt turn streams a partial answer, then ends (ChannelBase always
    // runs onPromptEnd in its finally, even on error/cancel).
    // 日本語: 対話ターンが途中までの応答をストリーミングしてから終了する（ChannelBase はエラーやキャンセル時でも
    // finally で必ず onPromptEnd を呼ぶ）。
    promptHooks(ch).onPromptStart('test-chat', 'sess-leak');
    (
      ch as unknown as {
        onResponseChunk: (
          chatId: string,
          chunk: string,
          sessionId: string,
        ) => void;
      }
    ).onResponseChunk('test-chat', 'partial answer', 'sess-leak');
    promptHooks(ch).onPromptEnd('test-chat', 'sess-leak');

    // The streamState entry lingers until its idle flush settles.
    // 日本語: streamState のエントリは、アイドル時のフラッシュが終わるまで残り続ける。
    const ss = pvt['streamState'] as Map<string, unknown>;
    expect(ss.has('sess-leak')).toBe(true);

    // A cron flow now emits output for the same session.
    // 日本語: ここで cron フローが同じセッションに出力する。
    pvt['_inCronFlow'] = 1;
    triggerTextChunk('sess-leak', 'cron text');
    await flushSetImmediate();

    const cronBuffer = pvt['cronBuffer'] as Map<string, { buffer: string }>;
    expect(cronBuffer.get('sess-leak')?.buffer).toBe('cron text');

    await vi.advanceTimersByTimeAsync(2000);

    // The cron text must be delivered despite the lingering streamState.
    // 日本語: streamState が残っていても cron のテキストは配信されなければならない。
    // 【補足】streamState 側のフラッシュでも送信が起きうるため、呼び出し回数ではなく「cron text を含む送信があるか」で判定する。
    const sentBodies = mockSendQQMessage.mock.calls.map(
      (call) => call[3] as { markdown?: { content?: string } },
    );
    expect(
      sentBodies.some((body) => body.markdown?.content === 'cron text'),
    ).toBe(true);
  });

  // After the prompt turn ends, cron chunks for the session flow again.
  // 日本語: 対話ターンが終われば、そのセッションの cron チャンクは再び取り込まれる。
  it('resumes cron capture after the prompt turn ends', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    promptHooks(ch).onPromptStart('test-chat', 'sess-resume');
    promptHooks(ch).onPromptEnd('test-chat', 'sess-resume');

    triggerTextChunk('sess-resume', 'cron after prompt');
    await flushSetImmediate();

    const cronBuffer = pvt['cronBuffer'] as Map<string, { buffer: string }>;
    expect(cronBuffer.get('sess-resume')?.buffer).toBe('cron after prompt');
  });

  // Session-death cleanup: a dead session must not stay marked as an active
  // prompt (mirrors streamState cleanup in onSessionDied).
  // 日本語: セッション終了時の後片付け: 死んだセッションが「対話ターン進行中」の印を付けたまま残ってはならない
  // （onSessionDied で streamState を片付けるのと同じ扱い）。
  // 【補足】印が残ると、同じ ID の以降の cron 出力が永久に無視されてしまう。
  it('onSessionDied clears the active-prompt marker', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as Record<string, unknown>;
    pvt['_ready'] = true;
    pvt['_inCronFlow'] = 1;

    promptHooks(ch).onPromptStart('test-chat', 'sess-died');
    (
      ch as unknown as { onSessionDied: (sessionId: string) => void }
    ).onSessionDied('sess-died');

    triggerTextChunk('sess-died', 'cron after death');
    await flushSetImmediate();

    const cronBuffer = pvt['cronBuffer'] as Map<string, { buffer: string }>;
    expect(cronBuffer.get('sess-died')?.buffer).toBe('cron after death');
  });
});

// Pin the mock's pure channel-base helpers to the shipped module: dropping an
// export from the factory (as happened to `truncateUtf16Units`) reddens here
// instead of leaving a latent "No export is defined on the mock" error for the
// next test that drives QQChannel's call sites. This covers every helper
// QQChannel imports from `@qwen-code/channel-base`.
//
// 日本語
// モック内の channel-base 純粋ヘルパーが、出荷されるモジュールの関数そのものであることを固定する。
// ファクトリから export を書き漏らすと（`truncateUtf16Units` で実際に起きた）、QQChannel の該当箇所を通る
// 次のテストで初めて "No export is defined on the mock" エラーになる潜在バグが残るが、このテストならここで失敗して気付ける。
// QQChannel が `@qwen-code/channel-base` から import するヘルパーをすべて対象にしている。
// 【補足】toBe は参照の同一性（Java の ==）で比較するので、「同じ関数オブジェクト」であることを確認できる。
describe('channel-base test double', () => {
  it('exposes the shipped channel-base helpers by identity', async () => {
    const actual = await vi.importActual<
      typeof import('@qwen-code/channel-base')
    >('@qwen-code/channel-base');
    const mocked = await import('@qwen-code/channel-base');
    expect(mocked.sanitizeSenderName).toBe(actual.sanitizeSenderName);
    expect(mocked.sanitizePromptText).toBe(actual.sanitizePromptText);
    expect(mocked.sanitizeLogText).toBe(actual.sanitizeLogText);
    expect(mocked.singleScopeRoutingKey).toBe(actual.singleScopeRoutingKey);
    expect(mocked.truncateCodePoints).toBe(actual.truncateCodePoints);
    expect(mocked.truncateUtf16Units).toBe(actual.truncateUtf16Units);
    expect(mocked.unwrapMessageRoutingKey).toBe(actual.unwrapMessageRoutingKey);
  });
});
