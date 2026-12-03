import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  beforeEach,
  afterEach,
  afterAll,
} from 'vitest';

// 【補足】このファイルの役割: QQ ボットチャネル（QQChannel.ts）の「受信イベント処理」を検証する大規模な単体テスト。
// QQ 公式ボット API は WebSocket ゲートウェイ経由でイベント（C2C=1 対 1 チャット、グループ @ メッセージ、
// グループ全メッセージ、ボットのグループ追加/削除 等）を送ってくる。QQChannel はそれを受け取り、
// 重複排除・送信者の許可判定・テキスト整形・添付メディアのダウンロードなどを行ってから、
// ChannelBase.handleInbound()（共通基盤 @qwen-code/channel-base）へ Envelope（封筒＝正規化済みメッセージ）として渡す。
// このテストでは:
// - 外部依存（ws の WebSocket、./api.js の QQ HTTP API、./accounts.js、./login.js、node:fs）をすべてモックする。
// - ChannelBase も最小限の偽クラスに差し替え、handleInbound に渡された Envelope を mockHandleInbound で記録して検証する。
// - private メソッド（handleC2C / handleGroup / isDuplicate 等）は `ch as unknown as QQChannelRaw` で型を外して直接呼ぶ。
//   （TypeScript の private はコンパイル時だけの制約なので、実行時には普通に呼べる。Java のリフレクションに近い発想。）
// テスト名の多くは中国語（元の開発者が中国語話者のため）。各 describe/it の直前に日本語で意図を補足している。

// 【補足】vi.hoisted(): vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、
// ファクトリ内から参照するモック関数も同じく先に作っておく必要がある。そのための仕組み。
// - mockSendQQMessage / mockRequestQQApi / mockFetchAccessToken: ./api.js（QQ HTTP API）の代役
// - mockHandleInbound: 偽 ChannelBase.handleInbound が呼ばれたときの Envelope を記録する
// - pendingDispatches: 非同期ディスパッチ（prepareThenHandleInbound）の Promise を溜め、テスト終了時にすべて待つため
const {
  mockSendQQMessage,
  mockRequestQQApi,
  mockFetchAccessToken,
  mockHandleInbound,
  pendingDispatches,
} = vi.hoisted(() => ({
  mockSendQQMessage: vi.fn(),
  mockRequestQQApi: vi.fn(),
  mockFetchAccessToken: vi.fn(),
  mockHandleInbound: vi.fn(),
  pendingDispatches: [] as Array<Promise<unknown>>,
}));

// 【補足】ws パッケージの WebSocket の代役。on() でリスナー登録、emit() でテストからイベントを発火できる。
// send / close は vi.fn() なので、送信内容や切断の有無を検証できる。実ネットワークには接続しない。
const { MockWebSocket } = vi.hoisted(() => {
  class MockWebSocket {
    static OPEN = 1;
    readyState = MockWebSocket.OPEN;
    send = vi.fn();
    close = vi.fn();
    private listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    constructor(_url: string) {}
    on(event: string, listener: (...args: unknown[]) => void): this {
      const arr = this.listeners.get(event) ?? [];
      arr.push(listener);
      this.listeners.set(event, arr);
      return this;
    }
    emit(event: string, ...args: unknown[]): void {
      for (const l of this.listeners.get(event) ?? []) l(...args);
    }
  }
  return { MockWebSocket };
});
vi.mock('ws', () => ({
  default: MockWebSocket,
}));

// 【補足】node:fs は実物を土台に、読み書き系だけモックする（永続化ファイルへの書き込みでディスクを汚さないため）。
// existsSync は常に false ＝「保存済み状態ファイルは無い」前提で起動させる。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: vi.fn(),
    writeFileSync: vi.fn(),
    existsSync: vi.fn(() => false),
    renameSync: vi.fn(),
  };
});

// 【補足】QQ の HTTP API 呼び出しをすべてモックする。getApiBase は固定 URL を返す。
vi.mock('./api.js', () => ({
  sendQQMessage: mockSendQQMessage,
  requestQQApi: mockRequestQQApi,
  getApiBase: () => 'https://api.sgroup.qq.com',
  fetchAccessToken: mockFetchAccessToken,
  fetchGatewayUrl: vi.fn(),
}));

// 【補足】資格情報（appID/secret のキャッシュファイル）とログイン（QR コード）もモック化し、外部状態に依存させない。
vi.mock('./accounts.js', () => ({
  getCredsFilePath: () => '/tmp/test-creds.json',
  loadCredentials: () => null,
  saveCredentials: vi.fn(),
}));

vi.mock('./login.js', () => ({
  qrCodeLogin: vi.fn(),
}));

// The purge's routing-key shape helpers and the sanitizers are pure: keep the
// shipped implementations in the double below rather than mirrors, so the mock
// cannot diverge from what production imports. The test double suite at the
// bottom of this file pins every one of those exports to the real module, so a
// reintroduced hand mirror reddens instead of silently drifting.
// 日本語
// パージ処理で使うルーティングキー形状のヘルパーとサニタイザー（sanitizer＝危険な文字の除去関数）は純粋関数なので、
// 下のテストダブル（モック）では手書きの複製ではなく本物の実装をそのまま使う。こうすれば本番コードが import する
// ものとモックが食い違うことはない。このファイル末尾のテストダブル検証スイートが、それらのエクスポートが本物の
// モジュールと同一であることを固定しているので、手書き複製が再導入されれば黙ってずれるのではなくテストが赤くなる。
const realChannelBase = await vi.importActual<
  typeof import('@qwen-code/channel-base')
>('@qwen-code/channel-base');

// 【補足】@qwen-code/channel-base（全チャネル共通の基盤パッケージ）のモック。
// - ChannelBase: QQChannel の親クラス。handleInbound は mockHandleInbound に Envelope を記録するだけ。
//   prepareThenHandleInbound は「準備（メディアのダウンロード等）→ handleInbound」を非同期で実行し、
//   その Promise を pendingDispatches に積む（後で settleDispatches() で待つ）。
// - SessionRouter: セッション復元などは何もしない空実装。
// - getGlobalQwenDir: 状態保存先を /tmp/test-qwen に固定。
vi.mock('@qwen-code/channel-base', () => ({
  singleScopeRoutingKey: realChannelBase.singleScopeRoutingKey,
  unwrapMessageRoutingKey: realChannelBase.unwrapMessageRoutingKey,
  wrapMessageRoutingKey: realChannelBase.wrapMessageRoutingKey,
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
    protected handleInbound(env: unknown): Promise<void> {
      mockHandleInbound(env);
      return Promise.resolve();
    }
    protected getResponseMessageId(_sessionId: string): string | undefined {
      return undefined;
    }
    protected isProactivePromptTurn(_sessionId: string): boolean {
      return false;
    }
    protected disableLoopJobsForChat(_chatId: string): Promise<number> {
      return Promise.resolve(0);
    }
    protected getResponseSenderId(_sessionId: string): string | undefined {
      return undefined;
    }
    protected prepareThenHandleInbound(
      env: unknown,
      prepare: () => Promise<boolean | void>,
    ): Promise<void> {
      const dispatch = (async () => {
        await prepare();
        return this.handleInbound(env);
      })();
      pendingDispatches.push(dispatch);
      return dispatch;
    }
    protected onSessionDied(_sessionId: string): void {
      // no-op in mock
      // 【補足】モックでは何もしない（no-op）。
    }
    setBridge(bridge: Record<string, unknown>): void {
      // Mirrors ChannelBase.setBridge's observable effect for the adapter:
      // the replacement bridge becomes the one adapters register against.
      // 日本語
      // 本物の ChannelBase.setBridge のうち、アダプターから見える効果だけを再現する:
      // 置き換え後のブリッジ（AcpBridge＝エージェント本体との通信路）が、アダプターがツール等を登録する先になる。
      this.bridge = bridge;
    }
  },
  SessionRouter: class {
    restoreSessions(): Promise<void> {
      return Promise.resolve();
    }
    getAll(): Array<{ key: string; sessionId: string; target: unknown }> {
      return [];
    }
    removeSessionId(_sessionId: string): boolean {
      return false;
    }
  },
  getGlobalQwenDir: () => '/tmp/test-qwen',
  truncateUtf16Units: realChannelBase.truncateUtf16Units,
  sanitizeLogText: realChannelBase.sanitizeLogText,
  sanitizeSenderName: realChannelBase.sanitizeSenderName,
  sanitizePromptText: realChannelBase.sanitizePromptText,
  truncateCodePoints: realChannelBase.truncateCodePoints,
}));

// 【補足】vi.mock() を全部定義した後で動的 import（await import）することで、モック済みの依存で QQChannel を読み込む。
// トップレベル await は ESM でのみ使える構文。
const { QQChannel } = await import('./QQChannel.js');
type Envelope = import('@qwen-code/channel-base').Envelope;
import type {
  QQMessageEvent,
  QQGroupMessageEvent,
  GroupAddRobotEvent,
  GroupDelRobotEvent,
  GroupMsgToggleEvent,
} from './types.js';
import { Intent } from './types.js';
import {
  QQ_FILE_MAX_BYTES,
  QQ_IMAGE_MAX_BYTES,
  QQ_VOICE_MAX_BYTES,
} from './media.js';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 【補足】スイート全体で使う一時ディレクトリ。メディアのダウンロード先を TMPDIR 等でここへ向け、最後に削除する。
const suiteTmpDir = await mkdtemp(join(tmpdir(), 'qwen-qqbot-media-'));

// 【補足】PNG / MP4 ファイルのマジックバイト（先頭シグネチャ）。ダウンロードしたメディアの種類判定に使われる。
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MP4_BYTES = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);

// 【補足】グローバル fetch をスタブし、どんな URL でも指定バイト列と Content-Type を返す Response にする
// （添付メディアのダウンロードテスト用）。
function stubFetchBytes(bytes: Buffer, contentType = 'image/jpeg'): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(bytes, { headers: { 'content-type': contentType } }),
    ),
  );
}

// 【補足】テスト用 QQChannel を作るヘルパー。既定設定は senderPolicy='open'（誰でも可）、sessionScope='user'
// （ユーザーごとにセッション）、groupPolicy='disabled'、キーワードトリガー ['help', '问答']。
// 引数で設定（config）・ブリッジ・オプションを部分上書きできる。
function makeChannel(
  configOverrides?: Record<string, unknown>,
  bridgeOverrides?: Record<string, unknown>,
  optionsOverrides?: Record<string, unknown>,
): InstanceType<typeof QQChannel> {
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
      groupAllPolicy: 'log',
      keywordTriggers: ['help', '问答'],
      ...configOverrides,
    },
    {
      ...bridgeOverrides,
    } as unknown as import('@qwen-code/channel-base').AcpBridge,
    optionsOverrides as never,
  );
  return ch;
}

// 【補足】private メソッドを名前で呼ぶための緩い型（「文字列キー → 何でも受け取る関数」の辞書）。
type QQChannelRaw = Record<string, (...args: unknown[]) => unknown>;

// 【補足】C2C（1 対 1 のプライベートチャット）メッセージイベントのテストデータを作る。overrides で一部を上書きできる。
function makeC2CEvent(overrides?: Partial<QQMessageEvent>): QQMessageEvent {
  return {
    id: 'msg-c2c-001',
    author: {
      user_openid: 'user-openid-1',
      id: 'user-legacy-1',
      username: 'Alice',
    },
    content: '你好，帮我查一下天气',
    ...overrides,
  };
}

// 【補足】グループで @ボット された（GROUP_AT_MESSAGE_CREATE 相当の）メッセージイベントを作る。
function makeGroupEvent(
  overrides?: Partial<QQGroupMessageEvent>,
): QQGroupMessageEvent {
  return {
    id: 'msg-group-001',
    author: {
      member_openid: 'ABCDEF0123456789ABCDEF0123456789',
      user_openid: 'ABCDEF0123456789ABCDEF0123456789',
      username: 'Bob',
    },
    content: '<@OPENID_BOT> 你好',
    group_openid: 'group-openid-1',
    ...overrides,
  };
}

// 【補足】@ なしのグループ全メッセージ（GROUP_MESSAGE_CREATE 相当、groupAll 系の処理対象）を作る。
function makeGroupAllEvent(
  overrides?: Partial<QQGroupMessageEvent>,
): QQGroupMessageEvent {
  return {
    id: 'msg-groupall-001',
    author: {
      member_openid: 'FEDCBA9876543210FEDCBA9876543210',
      username: 'Charlie',
    },
    content: '大家早上好',
    group_openid: 'group-openid-1',
    mentions: [],
    ...overrides,
  };
}

/**
 * Await every dispatch started through the mocked base so a late continuation
 * can never land in the next test (or after an assertion).
 *
 * 日本語
 * モック化した基盤クラス経由で開始されたディスパッチをすべて待ち合わせる。
 * こうしないと遅れて完了した処理が次のテストに（あるいはアサーションの後に）紛れ込みうる。
 */
async function settleDispatches(): Promise<void> {
  const pending = pendingDispatches.splice(0);
  if (pending.length === 0) return;
  await Promise.allSettled(pending);
  // dispatchInbound's finally runs just after the tracked promise resolves.
  // dispatchInbound の finally は追跡中の Promise が解決した直後に走るので、マイクロタスクを 1 回分待つ。
  await Promise.resolve();
}

// 【補足】各テストの前にモックとディスパッチ記録をリセットし、偽タイマー（fake timers）を有効にする。
// 偽タイマーにより setTimeout（メッセージのまとめ待ち等）を vi.advanceTimersByTimeAsync で即座に進められる。
beforeEach(() => {
  pendingDispatches.length = 0;
  vi.clearAllMocks();
  mockHandleInbound.mockClear();
  vi.useFakeTimers();
});

beforeAll(() => {
  vi.stubEnv('TMPDIR', suiteTmpDir);
  vi.stubEnv('TMP', suiteTmpDir);
  vi.stubEnv('TEMP', suiteTmpDir);
});

afterEach(async () => {
  await settleDispatches();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(suiteTmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// isDuplicate
// ---------------------------------------------------------------------------
// 日本語
// isDuplicate: 同じイベント ID の二重処理を防ぐ重複排除（QQ ゲートウェイは再接続時などに同じイベントを再送しうる）。
describe('isDuplicate', () => {
  // 【補足】初めての ID は重複ではない。
  it('首次消息不重复', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    expect(pvt['isDuplicate']('evt-001')).toBe(false);
  });

  // 【補足】同じ ID を 2 回目に渡すと重複（true）と判定される。
  it('相同 ID 第二次返回 true（重复）', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['isDuplicate']('evt-001');
    expect(pvt['isDuplicate']('evt-001')).toBe(true);
  });

  // 【補足】記録は約 5 分で期限切れになり掃除されるので、時間経過後は同じ ID でも重複扱いされない（メモリを無限に増やさないため）。
  it('5 分钟后旧条目被清理，相同 ID 不再重复', () => {
    vi.setSystemTime(0);
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['isDuplicate']('evt-001');
    vi.advanceTimersByTime(360_001);
    expect(pvt['isDuplicate']('evt-001')).toBe(false);
  });

  // 【補足】最初の isDuplicate 呼び出しで、古い記録を掃除するタイマー（seenCleanupTimer）が遅延起動されることを確認する。
  it('自动启动 seenCleanupTimer', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    expect(
      (ch as unknown as Record<string, unknown>)['seenCleanupTimer'],
    ).toBeNull();
    pvt['isDuplicate']('evt-001');
    expect(
      (ch as unknown as Record<string, unknown>)['seenCleanupTimer'],
    ).not.toBeNull();
  });

  // 【補足】異なる ID は互いに干渉しない。
  it('不同 ID 不重复', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    expect(pvt['isDuplicate']('evt-001')).toBe(false);
    expect(pvt['isDuplicate']('evt-002')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// handleC2C
// ---------------------------------------------------------------------------
// 日本語
// handleC2C: 1 対 1 チャット（C2C_MESSAGE_CREATE）を受け取ったときの処理。
describe('handleC2C', () => {
  // 【補足】送信者の openid をチャット ID として、チャット種別 'c2c' を記録する（返信時に C2C 用 API を選ぶため）。
  it('设置 chatTypeMap 为 c2c', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleC2C'](makeC2CEvent());
    const chatTypeMap = (ch as unknown as Record<string, unknown>)[
      'chatTypeMap'
    ] as Map<string, string>;
    expect(chatTypeMap.get('user-openid-1')).toBe('c2c');
  });

  // 【補足】返信時に「どのメッセージへの返信か」を QQ API に渡す必要があるので、受信メッセージ ID（msg_id）を保存する。
  // QQ は msg_id 付きの返信（受動返信）しか許さない場面が多いため重要。
  it('设置 replyMsgId', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleC2C'](makeC2CEvent());
    const replyMsgId = (ch as unknown as Record<string, unknown>)[
      'replyMsgId'
    ] as Map<string, { msgId: string; timestamp: number }>;
    const entry = replyMsgId.get('user-openid-1');
    expect(entry?.msgId).toBe('msg-c2c-001');
  });

  // 【補足】最終的に handleInbound へ渡る Envelope の中身を確認する。600ms 進めるのは、受信をまとめる遅延処理を消化するため。
  // テキストは "[atMention=true] [送信者名]: 本文" の形に整形され、モデル（LLM）が送信者や @ の有無を把握できるようにする。
  it('触发 handleInbound 带正确参数', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleC2C'](makeC2CEvent());
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['isGroup']).toBe(false);
    expect(env['isMentioned']).toBe(true);
    expect(env['senderId']).toBe('user-openid-1');
    expect(env['chatId']).toBe('user-openid-1');
    expect(env['text']).toBe('[atMention=true] [Alice]: 你好，帮我查一下天气');
  });

  // 【補足】スラッシュコマンド（/help 等）はラッパーを付けずそのまま渡す。付けるとコマンドとして認識されなくなるため。
  it('斜杠命令不包装 atMention', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleC2C'](makeC2CEvent({ content: '/help' }));
    await vi.advanceTimersByTimeAsync(600);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['text']).toBe('/help');
  });

  // 【補足】空白のみ（画像やスタンプだけのメッセージ）は処理しない。
  it('空消息（纯图片/贴纸）不触发 handleInbound', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleC2C'](makeC2CEvent({ content: '   ' }));
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).not.toHaveBeenCalled();
  });

  // 【補足】同じイベントが 2 回届いても handleInbound は 1 回だけ。
  it('重复消息不触发 handleInbound', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    const evt = makeC2CEvent();
    pvt['handleC2C'](evt);
    pvt['handleC2C'](evt);
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
  });

  // 【補足】送信者名の [ ] はテキスト整形の区切り記号と衝突し、なりすまし（プロンプトインジェクション）に使えるため除去される。
  it('作者名含 [ ] 字符时被清理', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleC2C'](
      makeC2CEvent({
        author: { user_openid: 'user-openid-2', username: '[GM] Eve' },
        content: 'hello',
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['text']).toBe('[atMention=true] [GM  Eve]: hello');
  });

  // 【補足】author が無い不正なイベントは捨てる。
  it('missing author 时不触发 handleInbound', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleC2C'](
      makeC2CEvent({ author: undefined } as Partial<QQMessageEvent>),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).not.toHaveBeenCalled();
  });

  // 【補足】C2C のスラッシュコマンドは整形も alreadyPrefixed フラグも付かず、そのまま実行対象になる。
  it('runs a C2C slash command without the wrapper', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleC2C'](makeC2CEvent({ content: '/status' }));
    await vi.advanceTimersByTimeAsync(600);

    const env = mockHandleInbound.mock.calls[0][0] as unknown as Envelope;
    expect(env.text).toBe('/status');
    expect(env.alreadyPrefixed).toBeUndefined();
  });

  // 【補足】forwardBotMessages 設定が有効なら、ボットが送ったメッセージも [bot] タグ付きでモデルに転送する。
  it('forwards bot C2C messages with a [bot] tag when forwardBotMessages is on', async () => {
    const ch = makeChannel({ forwardBotMessages: true });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleC2C'](
      makeC2CEvent({ author: { bot: true, user_openid: 'bot-1' } }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as unknown as Envelope;
    expect(env.text).toContain('[bot] ');
    expect(env.text).toContain('你好，帮我查一下天气');
  });

  // 【補足】bot フラグが真偽値以外（1 など）でも、破棄判定と同じ truthy 判定でボット扱いにする（判定の一貫性）。
  it('tags a non-boolean bot flag (truthiness, same as the drop guard)', async () => {
    const ch = makeChannel({ forwardBotMessages: true });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleC2C'](
      makeC2CEvent({
        author: { bot: 1 as unknown as boolean, user_openid: 'bot-1' },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as unknown as Envelope;
    expect(env.text).toContain('[bot] ');
    expect(env.senderTag).toBe('bot');
  });

  // 【補足】ボットメッセージ転送のログはチャットごとに 1 分に 1 回までに抑制される（ログ洪水防止）。
  // process.stderr.write をスパイしてログ行数を数えている。
  it('logs a forwarded bot message once per chat per minute', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const ch = makeChannel({ forwardBotMessages: true });
    const pvt = ch as unknown as QQChannelRaw;
    const forwardedLines = () =>
      stderr.mock.calls.filter(([line]) =>
        String(line).includes('forwardBotMessages: bot-authored message'),
      ).length;

    pvt['handleC2C'](
      makeC2CEvent({ id: 'm1', author: { bot: true, user_openid: 'bot-1' } }),
    );
    pvt['handleC2C'](
      makeC2CEvent({ id: 'm2', author: { bot: true, user_openid: 'bot-1' } }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(forwardedLines()).toBe(1);

    await vi.advanceTimersByTimeAsync(61_000);
    pvt['handleC2C'](
      makeC2CEvent({ id: 'm3', author: { bot: true, user_openid: 'bot-1' } }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(forwardedLines()).toBe(2);
    stderr.mockRestore();
  });

  // 【補足】messageRoutes（メッセージ経路設定）がある場合、ボット由来の "!コマンド"（シェル実行）はシェルではなくモデルへ渡す。
  // ボットに任意シェルを実行させないための安全策。
  it('forwards a routed bot !command to the model instead of the shell', async () => {
    const ch = makeChannel({
      forwardBotMessages: true,
      messageRoutes: { '/proj': '/proj' },
    });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleC2C'](
      makeC2CEvent({
        content: '!echo hi',
        author: { bot: true, user_openid: 'bot-1' },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as unknown as Envelope;
    // The routed text must reach matchMessageRoute unmarked, so the bot marker
    // rides on the envelope and ChannelBase renders it after routing/sanitizing.
    // 日本語
    // 経路判定（matchMessageRoute）には印の付いていない元テキストが届く必要があるので、ボットの印は Envelope の
    // senderTag に載せ、ChannelBase がルーティング/サニタイズの後で描画する。
    expect(env.text).toBe('!echo hi');
    expect(env.senderTag).toBe('bot');
  });

  // 【補足】ボットのスラッシュコマンド（/clear 等）は実行せず、[bot] 付きのテキストとしてモデルに渡す（先頭が / にならない）。
  // 他のボットがこちらのセッションをクリアする等の操作をできないようにするため。
  it('forwards a bot slash command to the model instead of running it', async () => {
    const ch = makeChannel({ forwardBotMessages: true });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleC2C'](
      makeC2CEvent({
        content: '/clear',
        author: { bot: true, user_openid: 'bot-1' },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as unknown as Envelope;
    expect(env.text).toContain('[bot] ');
    expect(env.text).toContain('/clear');
    expect(env.text.startsWith('/')).toBe(false);
  });

  // 【補足】forwardBotMessages が無効（既定）なら、ボットからの C2C メッセージは捨てる（ボット同士の無限応答ループ防止）。
  it('drops bot C2C messages unless forwardBotMessages is on', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleC2C'](
      makeC2CEvent({ author: { bot: true, user_openid: 'bot-1' } }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// handleGroup
// ---------------------------------------------------------------------------
// 日本語
// handleGroup: グループで @ボット されたメッセージ（GROUP_AT_MESSAGE_CREATE）の処理。
describe('handleGroup', () => {
  // 【補足】グループの openid をチャット ID として種別 'group' を記録する。
  it('设置 chatTypeMap 为 group', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](makeGroupEvent());
    const chatTypeMap = (ch as unknown as Record<string, unknown>)[
      'chatTypeMap'
    ] as Map<string, string>;
    expect(chatTypeMap.get('group-openid-1')).toBe('group');
  });

  // 【補足】グループでも返信用に msg_id を保存する。
  it('设置 replyMsgId', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](
      makeGroupEvent({
        mentions: [
          {
            member_openid: 'bot-openid',
            is_you: true,
            scope: 'single' as const,
          },
        ],
      }),
    );
    const replyMsgId = (ch as unknown as Record<string, unknown>)[
      'replyMsgId'
    ] as Map<string, { msgId: string; timestamp: number }>;
    const entry = replyMsgId.get('group-openid-1');
    expect(entry?.msgId).toBe('msg-group-001');
  });

  // 【補足】@ボット 付きグループメッセージは isGroup=true / isMentioned=true / isReplyToBot=true の Envelope になる。
  it('触发 handleInbound 带正确参数：isGroup=true, isMentioned=true', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](
      makeGroupEvent({
        mentions: [
          {
            member_openid: 'bot-openid',
            is_you: true,
            scope: 'single' as const,
          },
        ],
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['isGroup']).toBe(true);
    expect(env['isMentioned']).toBe(true);
    expect(env['isReplyToBot']).toBe(true);
    expect(env['chatId']).toBe('group-openid-1');
    // allowMention defaults to true
    // allowMention は既定で true（送信者の完全な OPENID を表示し、モデルがその人を @ できるようにする）
    expect(env['text']).toBe(
      '[atMention=true] [Bob(ABCDEF0123456789ABCDEF0123456789)]: 你好',
    );
  });

  // 【補足】本文からはボット自身への @ だけを取り除き、他メンバーへの @（<@OPENID_ALICE>）は残す。
  it('可见文本只移除机器人 mention', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@OPENID_BOT> ask <@OPENID_ALICE> now',
        mentions: [
          { member_openid: 'bot-openid', is_you: true },
          { member_openid: 'alice-openid', is_you: false },
        ],
      }),
    );
    await vi.advanceTimersByTimeAsync(600);

    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['text']).toContain(']: ask <@OPENID_ALICE> now');
  });

  // 【補足】allowMention=false のときは送信者の完全な OPENID を出さない（モデルが他人を勝手に @ できないようにする）。
  it('allowMention=false 时清理 <@OPENID> 标签', async () => {
    const ch = makeChannel({ allowMention: false });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@OPENID_BOT> 帮我翻译这段',
        mentions: [
          {
            member_openid: 'bot-openid',
            is_you: true,
            scope: 'single' as const,
          },
        ],
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    // allowMention=false → 8-char disambiguation fragment + ellipsis instead of full OPENID
    // allowMention=false → 完全な OPENID の代わりに、識別用の先頭 8 文字 ＋ 省略記号（…）を表示する
    expect(env['text']).toBe('[atMention=true] [Bob(ABCDEF01…)]: 帮我翻译这段');
  });

  // 【補足】QQ が author.username を省略した場合は中立的な表示名 'QQ User' を使う。
  it('uses a neutral display name when QQ omits author.username', async () => {
    const ch = makeChannel({ allowMention: false });
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleGroup'](
      makeGroupEvent({
        content: 'hello',
        author: {
          member_openid: 'ABCDEF0123456789ABCDEF0123456789',
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);

    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['senderName']).toBe('QQ User');
    expect(env['text']).toBe('[atMention=true] [QQ User(ABCDEF01…)]: hello');
  });

  // 【補足】名前が無いときに OPENID を名前としてもメンション用タグとしても二重に出さないことを確認する。
  it('does not duplicate an OPENID as both name and mention tag', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleGroup'](
      makeGroupEvent({
        content: 'hello',
        author: {
          member_openid: 'ABCDEF0123456789ABCDEF0123456789',
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);

    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['text']).toBe(
      '[atMention=true] [QQ User(ABCDEF0123456789ABCDEF0123456789)]: hello',
    );
  });

  // 【補足】ボットへの @ を取り除いたら空になったメッセージは処理しない。
  it('清理 <@OPENID> 标签后的空消息不触发', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](makeGroupEvent({ content: '<@OPENID_BOT>   ' }));
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).not.toHaveBeenCalled();
  });

  // 【補足】グループでも @ボット 後のスラッシュコマンドはラッパー無しでそのままコマンドとして渡す。
  it('斜杠命令不包装 atMention', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](
      makeGroupEvent({
        content: '/status',
        mentions: [
          {
            member_openid: 'bot-openid',
            is_you: true,
            scope: 'single' as const,
          },
        ],
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['text']).toBe('/status');
  });

  // 【補足】送信者名が本文と同じ文字列（なりすましを狙った名前）でも、送信者ラッパーや @ 情報が失われないことを確認する。
  // 本文末尾には「机器人 OPENID: …」（ボット自身の OPENID）の行が付与される。
  it('keeps the sender wrapper and member mentions when the body repeats the name', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@OPENID_OTHER> <@OPENID_BOT> please review hello',
        author: {
          member_openid: 'ABCDEF0123456789ABCDEF0123456789',
          user_openid: 'ABCDEF0123456789ABCDEF0123456789',
          username: '<@OPENID_OTHER>  please review hello',
        },
        mentions: [
          { member_openid: 'other-openid', is_you: false },
          { member_openid: '0123456789ABCDEF0123456789ABCDEF', is_you: true },
        ],
      }),
    );
    await vi.advanceTimersByTimeAsync(600);

    const env = mockHandleInbound.mock.calls[0][0] as unknown as Envelope;
    expect(env.text.split('<@OPENID_OTHER>  please review hello')).toHaveLength(
      3,
    );
    expect(env.text).toContain('[atMention=');
    expect(env.text).toContain('[<@OPENID_OTHER>  please review hello(');
    expect(env.text).toContain(
      '机器人 OPENID: 0123456789ABCDEF0123456789ABCDEF',
    );
    expect(
      env.text.endsWith(
        'hello\n机器人 OPENID: 0123456789ABCDEF0123456789ABCDEF',
      ),
    ).toBe(true);
  });

  // 【補足】本文中の他メンバーへの @ はそのまま残る。
  it('keeps a member mention in the message body', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@OPENID_BOT> ask <@OPENID_OTHER> about the deploy',
        mentions: [
          { member_openid: '0123456789ABCDEF0123456789ABCDEF', is_you: true },
          { member_openid: 'other-openid', is_you: false },
        ],
      }),
    );
    await vi.advanceTimersByTimeAsync(600);

    const env = mockHandleInbound.mock.calls[0][0] as unknown as Envelope;
    expect(env.text).toContain('ask <@OPENID_OTHER> about the deploy');
  });

  // 【補足】他メンバーへの @ の後に続くスラッシュコマンドも、コマンドとして認識される。
  it('其他成员 mention 后的斜杠命令仍被识别', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@OPENID_BOT> <@OPENID_ALICE> /schedule list',
        mentions: [
          { member_openid: 'bot-openid', is_you: true },
          { member_openid: 'alice-openid', is_you: false },
        ],
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['text']).toBe('/schedule list');
  });

  // 【補足】グループでも同一イベントの重複は 1 回だけ処理する。
  it('重复消息不触发', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    const evt = makeGroupEvent({ mentions: [{ is_you: true }] });
    pvt['handleGroup'](evt);
    pvt['handleGroup'](evt);
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
  });

  // 【補足】group_openid が無い不正イベントは何もせず終了する。
  it('缺失 group_openid 时直接 return', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](
      makeGroupEvent({
        group_openid: undefined,
      } as Partial<QQGroupMessageEvent>),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).not.toHaveBeenCalled();
  });

  // 【補足】GROUP_AT_MESSAGE_CREATE は「ボットが @ された」イベントなので、mentions が無くても（@all 等）@ されたものとして扱い、
  // 返信用 msg_id も新しいメッセージで上書きする。
  it('@all (isAtBot=false) with no mentions defaults to isAtBot=true for GROUP_AT_MESSAGE_CREATE', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    const replyMsgId = (ch as unknown as Record<string, unknown>)[
      'replyMsgId'
    ] as Map<string, { msgId: string; timestamp: number }>;
    replyMsgId.set('group-openid-1', { msgId: 'old-msg', timestamp: 0 });

    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@all> 大家看看',
        mentions: undefined,
      }),
    );

    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['isMentioned']).toBe(true);
    expect(env['text']).toContain('[atMention=true]');
    expect(replyMsgId.get('group-openid-1')?.msgId).toBe('msg-group-001');
  });

  // 【補足】グループの能動メッセージ（ボットからの自発送信）が無効でも、@ボット への受動返信は可能なので処理を続ける。
  it('groupActiveMsgEnabled=false 时 @bot 消息仍能通过（被动回复）', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    const groupActiveMsgEnabled = (ch as unknown as Record<string, unknown>)[
      'groupActiveMsgEnabled'
    ] as Map<string, boolean>;
    groupActiveMsgEnabled.set('group-openid-1', false);

    pvt['handleGroup'](
      makeGroupEvent({
        mentions: [
          {
            member_openid: 'bot-openid',
            is_you: true,
            scope: 'single' as const,
          },
        ],
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
  });

  // 【補足】以下数件はグループ版の forwardBotMessages の挙動（C2C と同じ規則）。転送時は [bot] タグを付ける。
  it('bot 消息在 forwardBotMessages 开启时被转发并打 [bot] 标签', async () => {
    const ch = makeChannel({ forwardBotMessages: true });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@OPENID_BOT> auto reply',
        author: {
          member_openid: 'bot-1',
          bot: true,
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['text']).toContain('[bot] ');
    expect(env['text']).toContain('auto reply');
  });

  // 【補足】bot フラグが truthy な非 boolean でもボット扱い。
  it('tags a group author whose bot flag is truthy but not boolean', async () => {
    const ch = makeChannel({ forwardBotMessages: true });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@OPENID_BOT> auto reply',
        author: {
          member_openid: 'bot-1',
          bot: 1 as unknown as boolean,
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['text']).toContain('[bot] ');
    expect(env['senderTag']).toBe('bot');
  });

  // 【補足】転送したボットメッセージの通知ログが 1 回出る。
  it('logs the forwarded notice for a delivered group message', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const ch = makeChannel({ forwardBotMessages: true });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@OPENID_BOT> auto reply',
        author: { member_openid: 'bot-1', bot: true },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    const notices = stderr.mock.calls.filter(([line]) =>
      String(line).includes('forwardBotMessages: bot-authored message'),
    ).length;
    expect(notices).toBe(1);
    stderr.mockRestore();
  });

  // 【補足】ボットのスラッシュメッセージはコマンド表ではなくモデルへ（先頭を / にしない）。
  it('forwarded bot slash messages in a group reach the model, not the command table', async () => {
    const ch = makeChannel({ forwardBotMessages: true });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@OPENID_BOT> /clear',
        author: {
          member_openid: 'bot-1',
          bot: true,
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['text']).toContain('[bot] ');
    expect(env['text']).toContain('/clear');
    expect(String(env['text']).startsWith('/')).toBe(false);
  });

  // 【補足】messageRoutes がある場合、ボットの "!コマンド" はシェル実行（bang gate）に入れず、テキストのまま senderTag='bot' で渡す。
  it('keeps a routed bot !command in the model context instead of the bang gate', async () => {
    const ch = makeChannel({
      forwardBotMessages: true,
      messageRoutes: { '/proj': '/proj' },
    });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@OPENID_BOT> !echo hi',
        mentions: [
          {
            member_openid: 'bot-openid',
            is_you: true,
            scope: 'single' as const,
          },
        ],
        author: {
          member_openid: 'bot-1',
          bot: true,
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    // Route matching sees the unmarked head; the marker is on the envelope so
    // ChannelBase can render it after routing (and keep it out of the bang gate).
    // 日本語
    // 経路判定は印の無い先頭部分を見る。ボットの印は Envelope 側に載せ、ChannelBase がルーティング後に描画できるようにする
    // （そして "!" によるシェル実行判定＝bang gate には掛からないようにする）。
    expect(env['text']).toBe('!echo hi');
    expect(env['senderTag']).toBe('bot');
  });

  // 【補足】人間の送信者による経路付きメッセージはテキストが一切変更されない（[bot] タグは付かない）。
  it('human routed messages keep their text unchanged (no [bot] tag)', async () => {
    const ch = makeChannel({
      messageRoutes: { '/proj': '/proj' },
    });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@OPENID_BOT> !echo hi',
        mentions: [
          {
            member_openid: 'bot-openid',
            is_you: true,
            scope: 'single' as const,
          },
        ],
        author: {
          member_openid: 'human-1',
          username: 'Bob',
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['text']).toBe('!echo hi');
  });

  // 【補足】forwardBotMessages が有効でも、人間のメッセージには [bot] タグを付けない。
  it('人类消息在 forwardBotMessages 开启时被转发且不打 [bot] 标签', async () => {
    const ch = makeChannel({ forwardBotMessages: true });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@OPENID_BOT> human reply',
        author: {
          member_openid: 'human-1',
          username: 'Bob',
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['text']).toContain('human reply');
    expect(env['text']).not.toContain('[bot] ');
  });

  // 【補足】既定（forwardBotMessages 無効）ではボットのメッセージは転送しない。
  it('bot 消息默认不被转发（forwardBotMessages 默认关闭）', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@OPENID_BOT> auto reply',
        author: {
          member_openid: 'bot-1',
          bot: true,
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).not.toHaveBeenCalled();
  });

  // 【補足】人間が本文に "[bot]" と書いてボットになりすますことはできない（タグは除去される）。
  it('用户消息里的 [bot] 被剥离，不能伪造机器人身份', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@OPENID_BOT> [bot] 假装是机器人',
        author: { member_openid: 'ABCDEF0123456789ABCDEF0123456789' },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['text']).not.toContain('[bot]');
  });

  // 【補足】送信者 OPENID が想定形式（32 桁の 16 進数）でなければ、8 文字片だけ表示し、stderr に警告を出す。
  it('senderOpenId 非 32 位 hex 时显示 8 位片段并打 stderr 日志', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    pvt['handleGroup'](
      makeGroupEvent({
        author: {
          member_openid: 'ZZZ12345',
          username: 'Bob',
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);

    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    // 校验不通过的 openid 显示 8 位片段（截断后加 …），而非完整 openid
    // 形式チェックに通らない openid は完全な値ではなく 8 文字の断片（切り詰めて … を付ける）で表示する
    expect(env['text']).toBe(
      '[atMention=true] [Bob(ZZZ12345…)]: <@OPENID_BOT> 你好',
    );

    const calls = stderrSpy.mock.calls.map((c) => String(c[0]));
    expect(
      calls.some(
        (c) =>
          c.includes('Unexpected senderOpenId format') &&
          c.includes('ZZZ12345'),
      ),
    ).toBe(true);

    stderrSpy.mockRestore();
  });

  // 【補足】31 桁の 16 進数＝文字種は正しく長さだけが違反するケース。正規表現の長さ制約 {32} の退行を検出するため。
  it('31 位纯 hex senderOpenId 只违反长度约束时显示 8 位片段并告警', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    // 31 hex chars: violates only the {32} length constraint, not the
    // character set — so if {32} ever regresses to {32,} or +, this test
    // fails instead of silently passing.
    // 日本語
    // 31 文字の 16 進数: 文字種ではなく {32} という長さ制約だけに違反する。もし {32} が {32,} や + に退行したら、
    // このテストは黙って通るのではなく失敗する。
    pvt['handleGroup'](
      makeGroupEvent({
        author: {
          member_openid: 'ABCDEF0123456789ABCDEF012345678',
          username: 'Bob',
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);

    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    // 校验不通过的 openid 显示 8 位片段（截断后加 …），而非完整 openid
    // 形式チェックに通らない openid は完全な値ではなく 8 文字の断片（切り詰めて … を付ける）で表示する
    expect(env['text']).toBe(
      '[atMention=true] [Bob(ABCDEF01…)]: <@OPENID_BOT> 你好',
    );

    const calls = stderrSpy.mock.calls.map((c) => String(c[0]));
    expect(
      calls.some(
        (c) =>
          c.includes('Unexpected senderOpenId format') &&
          c.includes('ABCDEF0123456789ABCDEF012345678'),
      ),
    ).toBe(true);

    stderrSpy.mockRestore();
  });

  // 【補足】同じチャット＋同じ不正 OPENID の警告は 1 回だけ（ログ洪水防止の重複排除）。
  it('同一 chatId + 同一非法 senderOpenId 只告警一次（去重）', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    pvt['handleGroup'](
      makeGroupEvent({
        id: 'msg-warn-dup-1',
        author: {
          member_openid: 'ZZZ12345',
          username: 'Bob',
        },
      }),
    );
    pvt['handleGroup'](
      makeGroupEvent({
        id: 'msg-warn-dup-2',
        author: {
          member_openid: 'ZZZ12345',
          username: 'Bob',
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);

    expect(mockHandleInbound).toHaveBeenCalledTimes(2);
    const warnCalls = stderrSpy.mock.calls
      .map((c) => String(c[0]))
      .filter((c) => c.includes('Unexpected senderOpenId format'));
    expect(warnCalls).toHaveLength(1);

    stderrSpy.mockRestore();
  });

  // 【補足】重複排除のキーはチャット ID 単位なので、別のチャットなら同じ不正 OPENID でもそれぞれ 1 回ずつ警告する。
  it('不同 chatId 下同一非法 senderOpenId 各告警一次（去重按 chatId 作用域）', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    // 默认 group-openid-1
    // 既定のチャットは group-openid-1
    pvt['handleGroup'](
      makeGroupEvent({
        id: 'd1',
        author: {
          member_openid: 'ZZZ12345',
          username: 'Bob',
        },
      }),
    );
    // 另一个 chatId，同一非法 senderOpenId——去重键是 `${chatId}:${senderOpenId}`
    // 別の chatId で同じ不正 senderOpenId を送る——重複排除のキーは `${chatId}:${senderOpenId}`
    pvt['handleGroup'](
      makeGroupEvent({
        id: 'd2',
        group_openid: 'group-openid-2',
        author: {
          member_openid: 'ZZZ12345',
          username: 'Bob',
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);

    expect(mockHandleInbound).toHaveBeenCalledTimes(2);
    const warnCalls = stderrSpy.mock.calls
      .map((c) => String(c[0]))
      .filter((c) => c.includes('Unexpected senderOpenId format'));
    expect(warnCalls).toHaveLength(2);

    stderrSpy.mockRestore();
  });

  // 【補足】チャット ID が長くても、警告の重複排除キーが（切り詰め等で）衝突せず区別されることを確認する。
  it('keeps malformed-sender warning keys distinct for long chat IDs', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const longChatId = 'g'.repeat(80);

    pvt['handleGroup'](
      makeGroupEvent({
        id: 'long-chat-warning-1',
        group_openid: longChatId,
        author: { member_openid: 'malformed-sender-one', username: 'Bob' },
      }),
    );
    pvt['handleGroup'](
      makeGroupEvent({
        id: 'long-chat-warning-2',
        group_openid: longChatId,
        author: { member_openid: 'malformed-sender-two', username: 'Alice' },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);

    const warnCalls = stderrSpy.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes('Unexpected senderOpenId format'));
    expect(warnCalls).toHaveLength(2);

    stderrSpy.mockRestore();
  });

  // 【補足】警告の重複排除キーの送信者部分は 64 コードポイント（Unicode code point）で切り詰められる（キーの肥大化防止）。
  // 先頭 64 個の絵文字が同じ 2 人はキーが同一になるので、警告は 1 回だけ。
  // Array.from(文字列) はコードポイント単位に分割するので、絵文字（UTF-16 では 2 単位）も 1 文字として数えられる。
  it('caps malformed-sender warning keys at 64 Unicode code points', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const sharedPrefix = '😀'.repeat(64);

    pvt['handleGroup'](
      makeGroupEvent({
        id: 'unicode-warning-key-1',
        author: { member_openid: `${sharedPrefix}A`, username: 'Bob' },
      }),
    );
    pvt['handleGroup'](
      makeGroupEvent({
        id: 'unicode-warning-key-2',
        author: { member_openid: `${sharedPrefix}B`, username: 'Alice' },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);

    const warningKeys = pvt['warnedSenderOpenIds'] as unknown as Set<string>;
    expect(warningKeys).toHaveLength(1);
    const [warningKey] = [...warningKeys];
    const senderComponent = warningKey.slice('group-openid-1:'.length);
    expect(Array.from(senderComponent)).toHaveLength(64);
    expect(senderComponent).toBe(sharedPrefix);

    const warnCalls = stderrSpy.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes('Unexpected senderOpenId format'));
    expect(warnCalls).toHaveLength(1);

    stderrSpy.mockRestore();
  });

  // 【補足】警告済みキーの集合（warnedSenderOpenIds）は 500 件を超えるとクリアされる（メモリ上限）。
  // クリア後は以前警告したキーでも再び警告されることを確認する。
  it('warnedSenderOpenIds 超过 500 条后重置，此前告警过的键重新告警', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    // 501 条不同非法 senderOpenId（非 32-hex，能通过非空检查），同一 chatId。
    // handleGroup/prepareGroupMessage 是同步的、stderr 告警即时发出，
    // 因此循环内无需逐条 advance timers，最后统一推进一次即可。
    // 日本語
    // 同じ chatId で、互いに異なる 501 個の不正 senderOpenId（32 桁 16 進でないが、空ではないので空チェックは通る）を送る。
    // handleGroup / prepareGroupMessage は同期的で stderr 警告もその場で出るので、
    // ループ内で毎回タイマーを進める必要はなく、最後にまとめて 1 回進めればよい。
    for (let i = 0; i < 501; i++) {
      pvt['handleGroup'](
        makeGroupEvent({
          id: `msg-warn-reset-${i}`,
          author: {
            member_openid: `ZZZ${String(i).padStart(3, '0')}`,
            username: 'Bob',
          },
        }),
      );
    }
    await vi.advanceTimersByTimeAsync(600);

    // 第 501 条触发 size>500 清空，重置后第 1 条用过的非法 openid 重新告警
    // 501 件目で size>500 となり集合がクリアされる。リセット後は、1 件目で使った不正 openid が再び警告される
    pvt['handleGroup'](
      makeGroupEvent({
        id: 'msg-warn-reset-final',
        author: {
          member_openid: 'ZZZ000',
          username: 'Bob',
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);

    expect(mockHandleInbound).toHaveBeenCalledTimes(502);
    const warnCalls = stderrSpy.mock.calls
      .map((c) => String(c[0]))
      .filter((c) => c.includes('Unexpected senderOpenId format'));
    expect(warnCalls).toHaveLength(502);

    stderrSpy.mockRestore();
  });

  // 【補足】allowMention=false で同じニックネームの別人がいても、OPENID の先頭 8 文字で区別できる。
  it('allowMention=false 时同昵称不同发送者用前 8 位消歧', async () => {
    const ch = makeChannel({ allowMention: false });
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleGroup'](
      makeGroupEvent({
        id: 'msg-disambig-1',
        content: '第一个 Bob',
        author: {
          member_openid: 'ABCDEF0123456789ABCDEF0123456789',
          username: 'Bob',
        },
      }),
    );
    pvt['handleGroup'](
      makeGroupEvent({
        id: 'msg-disambig-2',
        content: '第二个 Bob',
        author: {
          member_openid: 'FEDCBA9876543210FEDCBA9876543210',
          username: 'Bob',
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);

    expect(mockHandleInbound).toHaveBeenCalledTimes(2);
    const texts = mockHandleInbound.mock.calls.map(
      (c) => (c[0] as Record<string, unknown>)['text'] as string,
    );
    // 两条消息昵称相同，但前缀分别带各自前 8 位片段（+ …）用于消歧
    // 2 件のメッセージはニックネームが同じだが、それぞれ自分の OPENID 先頭 8 文字（＋ …）が付くので区別できる
    expect(texts[0]).toContain('[Bob(ABCDEF01…)]');
    expect(texts[1]).toContain('[Bob(FEDCBA98…)]');
  });

  // 【補足】allowMention=false の場合は不正な OPENID でも 8 文字片を表示し、形式警告は出さない
  // （完全な OPENID を使わないので形式は問題にならない）。
  it('allowMention=false 时非法 senderOpenId 仍显示 8 位片段且不告警', async () => {
    const ch = makeChannel({ allowMention: false });
    const pvt = ch as unknown as QQChannelRaw;

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    pvt['handleGroup'](
      makeGroupEvent({
        id: 'msg-invalid-fragment',
        content: '查一下天气',
        author: {
          member_openid: 'ZZZ12345',
          username: 'Bob',
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);

    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    // 任意非空值都得到 8 位片段（截断后加 …，sanitizeSenderName 原样返回该值），
    // 且 allowMention=false 门控抑制了格式告警
    // 日本語
    // 空でない値ならどれでも 8 文字の断片になる（切り詰めて … を付ける。sanitizeSenderName はその値をそのまま返す）。
    // また allowMention=false の分岐が形式警告を抑止している。
    expect(env['text']).toBe('[atMention=true] [Bob(ZZZ12345…)]: 查一下天气');

    const calls = stderrSpy.mock.calls.map((c) => String(c[0]));
    expect(
      calls.some((c) => c.includes('Unexpected senderOpenId format')),
    ).toBe(false);

    stderrSpy.mockRestore();
  });

  // 【補足】絵文字始まりの OPENID を切り詰めても、サロゲートペアが途中で割れて孤立サロゲート（不正文字）が残らないことを確認する。
  it('allowMention=false 时 emoji 开头的非法 senderOpenId 截断不产生孤立代理项', async () => {
    const ch = makeChannel({ allowMention: false });
    const pvt = ch as unknown as QQChannelRaw;

    // 'a😀😀😀😀' 非 32-hex、含多字节字符（U+1F600，UTF-16 下是代理对）。
    // 统一兜底走 truncateCodePoints 按码点截断：5 个码点 ≤ 8 → 完整保留。
    // 若按 UTF-16 单元 slice 会劈开代理对留下孤立代理项（渲染为 \uFFFD）。
    // 日本語
    // 'a😀😀😀😀' は 32 桁 16 進ではなく、マルチバイト文字（U+1F600。UTF-16 ではサロゲートペア＝2 単位で 1 文字）を含む。
    // 共通のフォールバック処理は truncateCodePoints でコードポイント単位に切り詰める: 5 コードポイント ≤ 8 → 全部残る。
    // もし UTF-16 単位で slice すると、サロゲートペアを分断して孤立サロゲート（� として表示される）が残ってしまう。
    pvt['handleGroup'](
      makeGroupEvent({
        id: 'msg-surrogate',
        content: '测试一下',
        author: {
          member_openid: 'a😀😀😀😀',
          username: 'Bob',
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);

    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    const text = env['text'] as string;
    // 8 位片段完整保留 5 个码点（+ 省略号），无替换符、无孤立代理项
    // 8 文字片には 5 コードポイントがすべて残り（＋省略記号）、置換文字も孤立サロゲートも無い
    expect(text).toBe('[atMention=true] [Bob(a😀😀😀😀…)]: 测试一下');
    expect(text).not.toContain('\uFFFD');
    expect(
      // 【補足】この正規表現は「後ろに下位サロゲートが続かない上位サロゲート」または「前に上位サロゲートが無い下位サロゲート」＝孤立サロゲートを探す。
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
        text,
      ),
    ).toBe(false);
  });

  // 【補足】旧形式の author.id しか無い場合、それを送信者 ID として使い、位置固定の識別タグ（8 文字片）として表示する。
  // 送信者名に OPENID 風の文字列を入れても、末尾の本物のタグで区別できる。
  it('uses legacy author.id as the positional identity tag', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleGroup'](
      makeGroupEvent({
        content: 'hello',
        author: {
          id: 'legacy-user-id',
          username: 'Eve(0123456789ABCDEF0123456789ABCDEF)',
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);

    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['senderId']).toBe('legacy-user-id');
    expect(env['text']).toBe(
      '[atMention=true] [Eve(0123456789ABCDEF0123456789ABCDEF)(legacy-u…)]: hello',
    );
  });

  // 【補足】旧形式 id のみの送信者は OPENID 形式の警告対象にしない（そもそも OPENID ではないため）。
  it('uses a legacy-only author id as identity without an OPENID warning', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    pvt['handleGroup'](
      makeGroupEvent({
        id: 'legacy-only-author',
        content: 'hello',
        author: { id: 'legacy-user-id' },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);

    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['senderId']).toBe('legacy-user-id');
    expect(env['senderName']).toBe('QQ User');
    expect(env['text']).toBe('[atMention=true] [QQ User(legacy-u…)]: hello');
    expect(
      stderrSpy.mock.calls.some(([message]) =>
        String(message).includes('Unexpected senderOpenId format'),
      ),
    ).toBe(false);

    stderrSpy.mockRestore();
  });

  // 【補足】旧形式 id が 16 進 32 桁に見えても、@ 可能な OPENID としては扱わない（8 文字片表示）。
  it('does not treat a hex-shaped legacy author id as a mentionable OPENID', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    pvt['handleGroup'](
      makeGroupEvent({
        id: 'hex-shaped-legacy-author',
        content: 'hello',
        author: { id: 'ABCDEF0123456789ABCDEF0123456789' },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);

    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['senderName']).toBe('QQ User');
    expect(env['text']).toBe('[atMention=true] [QQ User(ABCDEF01…)]: hello');
    expect(
      stderrSpy.mock.calls.some(([message]) =>
        String(message).includes('Unexpected senderOpenId format'),
      ),
    ).toBe(false);

    stderrSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// handleGroupAll
// ---------------------------------------------------------------------------
// 日本語
// handleGroupAll: @ なしを含むグループ全メッセージ（GROUP_MESSAGE_CREATE）の処理。
// groupAllPolicy 設定で扱いが変わる: 'log'（記録のみ、既定）/ 'all'（全部モデルへ）/ 'keyword'（キーワード一致時のみ）。
describe('handleGroupAll', () => {
  // 【補足】既定の policy=log ではログに残すだけでモデルへは渡さない。
  it('默认 policy=log 时不触发 handleInbound', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroupAll'](makeGroupAllEvent());
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).not.toHaveBeenCalled();
  });

  // 【補足】log でもチャット種別は記録しておく（後で返信等に使うため）。
  it('policy=log 时设置 chatTypeMap', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroupAll'](makeGroupAllEvent());
    const chatTypeMap = (ch as unknown as Record<string, unknown>)[
      'chatTypeMap'
    ] as Map<string, string>;
    expect(chatTypeMap.get('group-openid-1')).toBe('group');
  });

  // 【補足】policy=all なら @ なしメッセージもモデルへ渡し、[atMention=false] を付ける。
  it('policy=all 时触发 handleInbound', async () => {
    const ch = makeChannel({ groupAllPolicy: 'all' });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroupAll'](makeGroupAllEvent({ content: 'hello world' }));
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['isGroup']).toBe(true);
    expect(env['text']).toContain('[atMention=false]');
    expect(env['text']).toContain(']: hello world');
  });

  // 【補足】policy=keyword ではキーワード（大文字小文字は区別しない）を含むメッセージだけ渡す。
  it('policy=keyword 时只有匹配关键词才触发', async () => {
    const ch = makeChannel({
      groupAllPolicy: 'keyword',
      keywordTriggers: ['help', '问答'],
    });
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleGroupAll'](makeGroupAllEvent({ content: 'hello world' }));
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).not.toHaveBeenCalled();

    mockHandleInbound.mockClear();

    pvt['handleGroupAll'](
      makeGroupAllEvent({ id: 'msg-002', content: '我需要 HELP' }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
  });

  // 【補足】中国語キーワードでも一致判定できる。
  it('policy=keyword 时只有匹配中文关键词才触发', async () => {
    const ch = makeChannel({
      groupAllPolicy: 'keyword',
      keywordTriggers: ['问答'],
    });
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleGroupAll'](makeGroupAllEvent({ content: '有个问答想请教' }));
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
  });

  // 【補足】キーワードは単語境界で判定する: "helpful" は "help" に一致しない（誤反応の防止）。
  it('policy=keyword word-boundary: 不含关键词子串不触发 (e.g. "helpful" ≠ "help")', async () => {
    const ch = makeChannel({
      groupAllPolicy: 'keyword',
      keywordTriggers: ['help'],
    });
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleGroupAll'](
      makeGroupAllEvent({ content: 'this is helpful info' }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).not.toHaveBeenCalled();
  });

  // 【補足】ポリシーを通過したメッセージは @ なしでも返信用 msg_id を保存する。
  it('sets replyMsgId for all messages passing the policy gate (including non-@)', () => {
    const ch = makeChannel({ groupAllPolicy: 'all' });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroupAll'](
      makeGroupAllEvent({ content: 'hello', mentions: [] }),
    );
    const replyMsgId = (ch as unknown as Record<string, unknown>)[
      'replyMsgId'
    ] as Map<string, { msgId: string; timestamp: number }>;
    const entry = replyMsgId.get('group-openid-1');
    expect(entry?.msgId).toBe('msg-groupall-001');
  });

  // 【補足】@ボット 付きのメッセージでも返信用 msg_id を保存する。
  it('isAtBot=true 时设置 replyMsgId', () => {
    const ch = makeChannel({ groupAllPolicy: 'all' });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroupAll'](
      makeGroupAllEvent({
        content: '<@OPENID_BOT> hello',
        mentions: [
          {
            member_openid: 'bot-openid',
            is_you: true,
            scope: 'single' as const,
          },
        ],
      }),
    );
    const replyMsgId = (ch as unknown as Record<string, unknown>)[
      'replyMsgId'
    ] as Map<string, { msgId: string; timestamp: number }>;
    const entry = replyMsgId.get('group-openid-1');
    expect(entry?.msgId).toBe('msg-groupall-001');
  });

  // 【補足】@ボット ＋ / で始まるコマンドは、@ を除去した後のテキスト（cleanText）でコマンドとして渡す。
  it('斜杠命令（isAtBot + /prefix）用 cleanText 发送', async () => {
    const ch = makeChannel({ groupAllPolicy: 'all' });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroupAll'](
      makeGroupAllEvent({
        content: '<@OPENID_BOT> /help',
        mentions: [
          {
            member_openid: 'bot-openid',
            is_you: true,
            scope: 'single' as const,
          },
        ],
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['text']).toBe('/help');
  });

  // 【補足】groupAll でも forwardBotMessages が有効ならボットメッセージを [bot] タグ付きで転送する。
  it('bot 消息在 forwardBotMessages 开启时被 handleGroupAll 转发并打 [bot] 标签', async () => {
    const ch = makeChannel({ groupAllPolicy: 'all', forwardBotMessages: true });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroupAll'](
      makeGroupAllEvent({
        content: 'auto reply',
        author: { member_openid: 'bot-1', bot: true },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['text']).toContain('[bot] ');
    expect(env['text']).toContain('auto reply');
  });

  // 【補足】ポリシーで捨てられたボットメッセージについて「転送した」旨のログは出さない（ログ同士の矛盾防止）。
  it('does not announce a forwarded bot message that group-all policy drops', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const ch = makeChannel({ groupAllPolicy: 'log', forwardBotMessages: true });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroupAll'](
      makeGroupAllEvent({
        content: 'auto reply',
        author: { member_openid: 'bot-1', bot: true },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).not.toHaveBeenCalled();
    // The notice means "dispatched", so a policy-dropped message must not print
    // it — otherwise the two stderr lines contradict each other.
    // 日本語
    // この通知は「ディスパッチした」という意味なので、ポリシーで捨てたメッセージで出してはいけない。
    // さもないと stderr の 2 行が互いに矛盾する。
    expect(
      stderr.mock.calls.filter(([line]) =>
        String(line).includes('forwardBotMessages: bot-authored message'),
      ),
    ).toHaveLength(0);
    expect(
      stderr.mock.calls.some(([line]) => String(line).includes('log policy')),
    ).toBe(true);
    stderr.mockRestore();
  });

  // 【補足】実際に配送された groupAll メッセージでは転送通知ログが 1 回出る。
  it('logs the forwarded notice for a delivered group-all message', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const ch = makeChannel({ groupAllPolicy: 'all', forwardBotMessages: true });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroupAll'](
      makeGroupAllEvent({
        content: 'auto reply',
        mentions: [{ is_you: true }],
        author: { member_openid: 'bot-1', bot: true },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(
      stderr.mock.calls.filter(([line]) =>
        String(line).includes('forwardBotMessages: bot-authored message'),
      ),
    ).toHaveLength(1);
    stderr.mockRestore();
  });

  // 【補足】経路付きの groupAll ボットメッセージは経路判定用にテキストを変えず、印は senderTag で運ぶ。
  it('group-all routed bot messages keep route matching and carry the marker', async () => {
    const ch = makeChannel({
      groupAllPolicy: 'all',
      forwardBotMessages: true,
      messageRoutes: { '/proj': '/proj' },
    });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroupAll'](
      makeGroupAllEvent({
        content: 'route me',
        author: { member_openid: 'bot-1', bot: true },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['text']).toBe('route me');
    expect(env['senderTag']).toBe('bot');
  });

  // 【補足】既定ではボットメッセージは groupAll でも転送されない。
  it('bot 消息默认不被 handleGroupAll 转发', async () => {
    const ch = makeChannel({ groupAllPolicy: 'all' });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroupAll'](
      makeGroupAllEvent({
        content: 'auto reply',
        author: { member_openid: 'bot-1', bot: true },
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).not.toHaveBeenCalled();
  });

  // 【補足】グループで能動メッセージが無効化されていると、@ なしメッセージには反応しない（受動返信の対象外のため）。
  it('groupActiveMsgEnabled=false 时被阻断', async () => {
    const ch = makeChannel({ groupAllPolicy: 'all' });
    const pvt = ch as unknown as QQChannelRaw;
    const groupActiveMsgEnabled = (ch as unknown as Record<string, unknown>)[
      'groupActiveMsgEnabled'
    ] as Map<string, boolean>;
    groupActiveMsgEnabled.set('group-openid-1', false);

    pvt['handleGroupAll'](makeGroupAllEvent({ content: 'hello' }));
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).not.toHaveBeenCalled();
  });

  // 【補足】能動メッセージ無効でも、@ボット メッセージには受動返信できるので通す。
  it('groupActiveMsgEnabled=false 但 @-bot 消息允许通过（被动回复）', async () => {
    const ch = makeChannel({ groupAllPolicy: 'all' });
    const pvt = ch as unknown as QQChannelRaw;
    const groupActiveMsgEnabled = (ch as unknown as Record<string, unknown>)[
      'groupActiveMsgEnabled'
    ] as Map<string, boolean>;
    groupActiveMsgEnabled.set('group-openid-1', false);

    // @-bot mention passes through even when active messages disabled
    // 能動メッセージが無効でも @ボット のメンションは通す
    pvt['handleGroupAll'](
      makeGroupAllEvent({
        content: '<@OPENID_BOT> 你好',
        mentions: [
          {
            member_openid: 'ABCDEF0123456789ABCDEF0123456789',
            is_you: true,
            scope: 'single' as const,
          },
        ],
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    expect(env['isMentioned']).toBe(true);
  });

  // 【補足】groupAll でも同一イベントの重複は 1 回だけ。
  it('重复消息不触发', async () => {
    const ch = makeChannel({ groupAllPolicy: 'all' });
    const pvt = ch as unknown as QQChannelRaw;
    const evt = makeGroupAllEvent({ content: 'hello' });
    pvt['handleGroupAll'](evt);
    pvt['handleGroupAll'](evt);
    await vi.advanceTimersByTimeAsync(600);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
  });

  // 【補足】@ なしの場合のテキスト形式を固定する。
  it('isAtBot=false 时的 text 格式正确', async () => {
    const ch = makeChannel({ groupAllPolicy: 'all' });
    const pvt = ch as unknown as QQChannelRaw;
    pvt['handleGroupAll'](
      makeGroupAllEvent({ content: 'hello world', mentions: [] }),
    );
    await vi.advanceTimersByTimeAsync(600);
    const env = mockHandleInbound.mock.calls[0][0] as Record<string, unknown>;
    // isAtBot=false → no botOpenId, no suffix, but senderOpenId displayed
    // isAtBot=false → ボットの OPENID も末尾の付加情報も無いが、送信者 OPENID は表示する
    expect(env['text']).toBe(
      '[atMention=false] [Charlie(FEDCBA9876543210FEDCBA9876543210)]: hello world',
    );
  });

  // 【補足】policy=keyword なのにキーワードが空なら、@ なしメッセージは全部捨て、「no keywords configured」と警告する。
  it('policy=keyword with empty keywordTriggers drops non-@-bot messages', async () => {
    const ch = makeChannel({
      groupAllPolicy: 'keyword',
      keywordTriggers: [],
    });
    const pvt = ch as unknown as QQChannelRaw;

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    pvt['handleGroupAll'](makeGroupAllEvent({ content: 'hello world' }));
    await vi.advanceTimersByTimeAsync(600);

    expect(mockHandleInbound).not.toHaveBeenCalled();

    const calls = stderrSpy.mock.calls.map((c) => String(c[0]));
    expect(calls.some((c) => c.includes('no keywords configured'))).toBe(true);

    stderrSpy.mockRestore();
  });

  // 【補足】空文字列だけのキーワード一覧も「キーワード無し」と同じ扱い（空文字は全てに一致してしまうため）。
  it('policy=keyword with all-empty-string keywordTriggers drops non-@-bot messages', async () => {
    const ch = makeChannel({
      groupAllPolicy: 'keyword',
      keywordTriggers: ['', '', ''],
    });
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleGroupAll'](makeGroupAllEvent({ content: 'hello world' }));
    await vi.advanceTimersByTimeAsync(600);

    expect(mockHandleInbound).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 群管理事件
// 日本語
// グループ管理イベント（ボットのグループ追加/削除、能動メッセージの有効/無効切替）
// ---------------------------------------------------------------------------
describe('群管理事件', () => {
  // 【補足】GROUP_ADD_ROBOT: ボットがグループに追加されたら、そのグループをチャット種別 'group' として記録する。
  describe('handleGroupAddRobot', () => {
    it('设置 chatTypeMap', () => {
      const ch = makeChannel();
      const pvt = ch as unknown as QQChannelRaw;
      const evt: GroupAddRobotEvent = {
        group_openid: 'group-new-1',
        op_member_openid: 'admin-1',
        timestamp: Date.now(),
      };
      pvt['handleGroupAddRobot'](evt);
      const chatTypeMap = (ch as unknown as Record<string, unknown>)[
        'chatTypeMap'
      ] as Map<string, string>;
      expect(chatTypeMap.get('group-new-1')).toBe('group');
    });
  });

  // 【補足】GROUP_DEL_ROBOT: ボットがグループから外されたら、そのグループに関する状態をすべて掃除する。
  describe('handleGroupDelRobot', () => {
    // 【補足】チャット種別・返信用 msg_id・能動メッセージ可否の 3 つのマップから、そのグループの項目が消えることを確認する。
    it('清理 chatTypeMap, groupActiveMsgEnabled, replyMsgId', () => {
      const ch = makeChannel();
      const pvt = ch as unknown as QQChannelRaw;

      const chatTypeMap = (ch as unknown as Record<string, unknown>)[
        'chatTypeMap'
      ] as Map<string, string>;
      const replyMsgId = (ch as unknown as Record<string, unknown>)[
        'replyMsgId'
      ] as Map<string, { msgId: string; timestamp: number }>;
      const groupActiveMsgEnabled = (ch as unknown as Record<string, unknown>)[
        'groupActiveMsgEnabled'
      ] as Map<string, boolean>;

      chatTypeMap.set('group-del-1', 'group');
      replyMsgId.set('group-del-1', {
        msgId: 'msg-xyz',
        timestamp: Date.now(),
      });
      groupActiveMsgEnabled.set('group-del-1', true);

      const evt: GroupDelRobotEvent = {
        group_openid: 'group-del-1',
        op_member_openid: 'admin-1',
        timestamp: Date.now(),
      };
      pvt['handleGroupDelRobot'](evt);

      expect(chatTypeMap.has('group-del-1')).toBe(false);
      expect(replyMsgId.has('group-del-1')).toBe(false);
      expect(groupActiveMsgEnabled.has('group-del-1')).toBe(false);
    });

    // 【補足】moderationTools（モデレーション用ツール）が参照する「最近の受信メッセージ」リングバッファからもグループを消す。
    it('drops the group from the recent-inbound ring', () => {
      const ch = makeChannel({ moderationTools: true });
      const pvt = ch as unknown as QQChannelRaw;
      const ring = (ch as unknown as { recentInbound: Map<string, unknown[]> })
        .recentInbound;
      pvt['recordRecentInbound']('group-del-1', 'alice', 'msg-1');
      expect(ring.has('group-del-1')).toBe(true);

      pvt['handleGroupDelRobot']({
        group_openid: 'group-del-1',
        op_member_openid: 'admin-1',
        timestamp: Date.now(),
      } as GroupDelRobotEvent);

      expect(ring.has('group-del-1')).toBe(false);
    });

    // 【補足】実験的機能 cron-msg-experimental（定期実行ジョブの出力をまとめて送る）用のバッファとタイマーも、
    // グループ削除時に全部破棄される（clearTimeout が 2 回呼ばれる）。
    it('清理 cron buffer/timer（cron-msg-experimental 启用）', () => {
      const ch = makeChannel({ 'cron-msg-experimental': true });
      const pvt = ch as unknown as QQChannelRaw;

      const router = (ch as unknown as Record<string, unknown>)['router'] as {
        getTarget: ReturnType<typeof vi.fn>;
      };
      router.getTarget = vi.fn().mockReturnValue({
        chatId: 'group-cron',
      });

      // Populate streamState so Fix 1's streamState-based matching works.
      // streamState を用意しておき、Fix 1 で導入された streamState ベースの照合（どのセッションがこのグループ宛てか）が働くようにする。
      const streamState = (ch as unknown as Record<string, unknown>)[
        'streamState'
      ] as Map<
        string,
        {
          chatId: string;
          buffer: string;
          timer: ReturnType<typeof setTimeout> | null;
          retryCount: number;
          msgId?: string;
          turn: number;
        }
      >;

      const cronBuffer = (ch as unknown as Record<string, unknown>)[
        'cronBuffer'
      ] as Map<
        string,
        { buffer: string; timer: ReturnType<typeof setTimeout> | null }
      >;
      cronBuffer.set('cron-sid-1', {
        buffer: 'pending cron text',
        timer: setTimeout(() => {}, 9999),
      });
      cronBuffer.set('cron-sid-2', {
        buffer: 'other cron text',
        timer: setTimeout(() => {}, 8888),
      });

      streamState.set('cron-sid-1', {
        chatId: 'group-cron',
        buffer: '',
        timer: null,
        retryCount: 0,
        msgId: undefined,
        turn: 1,
      });
      streamState.set('cron-sid-2', {
        chatId: 'group-cron',
        buffer: '',
        timer: null,
        retryCount: 0,
        msgId: undefined,
        turn: 1,
      });

      const spy = vi.spyOn(globalThis, 'clearTimeout');

      const evt: GroupDelRobotEvent = {
        group_openid: 'group-cron',
        op_member_openid: 'admin-1',
        timestamp: Date.now(),
      };
      pvt['handleGroupDelRobot'](evt);

      expect(cronBuffer.has('cron-sid-1')).toBe(false);
      expect(cronBuffer.has('cron-sid-2')).toBe(false);
      expect(spy).toHaveBeenCalledTimes(2);
      spy.mockRestore();
    });

    // B1: streamState cleanup
    // B1: streamState の掃除
    // 【補足】streamState（ストリーミング送信中の応答をセッションごとに溜める状態）のうち、削除されたグループ宛ての項目だけを消し、
    // 保留中のフラッシュタイマーも止める。別グループの項目は残す。
    it('clears streamState entries and cancels timers for removed group', () => {
      const ch = makeChannel();
      const pvt = ch as unknown as QQChannelRaw;
      const chp = ch as unknown as Record<string, unknown>;

      // Pre-populate streamState with entries for the group
      // このグループ宛ての項目を streamState に事前投入する
      const streamState = chp['streamState'] as Map<
        string,
        {
          chatId: string;
          buffer: string;
          timer: ReturnType<typeof setTimeout> | null;
          retryCount: number;
        }
      >;
      streamState.set('sid-1', {
        chatId: 'group-del-stream',
        buffer: 'pending text',
        timer: setTimeout(() => {}, 9999),
        retryCount: 0,
      });
      streamState.set('sid-2', {
        chatId: 'other-group',
        buffer: 'other text',
        timer: null,
        retryCount: 0,
      });

      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');

      const evt: GroupDelRobotEvent = {
        group_openid: 'group-del-stream',
        op_member_openid: 'admin-1',
        timestamp: Date.now(),
      };
      pvt['handleGroupDelRobot'](evt);

      // Entry for removed group is deleted
      // 削除されたグループの項目は消える
      expect(streamState.has('sid-1')).toBe(false);
      // Entry for other group is preserved
      // 別グループの項目は残る
      expect(streamState.has('sid-2')).toBe(true);
      expect(streamState.get('sid-2')!.chatId).toBe('other-group');
      // Timer was cancelled
      // タイマーはキャンセルされた
      expect(clearTimeoutSpy).toHaveBeenCalled();

      clearTimeoutSpy.mockRestore();
    });

    // B2: detect type check — streamState entry has the right shape
    // B2: 型の確認 — streamState の項目が想定どおりの形をしている
    // 【補足】streamState の項目が chatId / buffer を持つ形であること（グループ削除処理が chatId で照合する前提）を確認し、
    // 実際にその項目が掃除されることを確かめる。
    it('detect type check: streamState entry has chatId and buffer fields for group-del cleanup', () => {
      const ch = makeChannel();
      const pvt = ch as unknown as QQChannelRaw;
      const chp = ch as unknown as Record<string, unknown>;

      const streamState = chp['streamState'] as Map<
        string,
        { chatId: string; buffer: string; timer: unknown; retryCount: number }
      >;
      streamState.set('sid-detect', {
        chatId: 'group-detect',
        buffer: 'test buffer',
        timer: null,
        retryCount: 0,
      });

      // Verify entry has correct shape before cleanup
      // 掃除の前に、項目が正しい形であることを確認する
      const entry = streamState.get('sid-detect')!;
      expect(entry.chatId).toBe('group-detect');
      expect(entry.buffer).toBe('test buffer');
      expect(entry.retryCount).toBe(0);

      // handleGroupDelRobot iterates streamState checking state.chatId === groupId
      // Verify the cleanup targets the right group
      // 日本語
      // handleGroupDelRobot は streamState を走査し state.chatId === groupId を調べる。
      // 掃除が正しいグループを対象にすることを確認する。
      const evt: GroupDelRobotEvent = {
        group_openid: 'group-detect',
        op_member_openid: 'admin-1',
        timestamp: Date.now(),
      };
      pvt['handleGroupDelRobot'](evt);

      expect(streamState.has('sid-detect')).toBe(false);
    });

    // B3: full cleanup — reply anchor, msgSeqMap cascade, session sets,
    // group-level state, onSessionDied
    // 日本語
    // B3: 完全な掃除 — 返信アンカー、msgSeqMap の連鎖削除、セッション単位の集合、グループ単位の状態、onSessionDied
    // 【補足】グループ削除時の「全部まとめて掃除」の検証。用語:
    // - sessionReplyMsgId: セッションごとの返信アンカー（どの受信メッセージ msg_id に対して返信しているか）。
    // - msgSeqMap: msg_id ごとの msg_seq カウンター。QQ は 1 つの msg_id に複数回返信するとき msg_seq を増やす必要があり、
    //   (msg_id, msg_seq) が同じだと重複として捨てる。アンカーが解放されたら不要になったカウンターも連鎖的に消す。
    // - flushingSessions / pendingStreamDelete / flushedSessions: ストリーミング送信の進行状態を表すセッション集合。
    // - botOpenIdByGroup / _lastKeywordNoMatchLog: グループ単位のキャッシュ・ログ抑制用状態。
    it('释放 sessionReplyMsgId 锚点并级联清理 msgSeqMap/会话集/group 级状态', () => {
      const ch = makeChannel();
      const pvt = ch as unknown as QQChannelRaw;
      const chp = ch as unknown as Record<string, unknown>;

      const groupId = 'group-del-full-1';
      const sessionReplyMsgId = chp['sessionReplyMsgId'] as Map<
        string,
        { msgId: string; timestamp: number }
      >;
      const msgSeqMap = chp['msgSeqMap'] as Map<string, number>;
      const replyMsgId = chp['replyMsgId'] as Map<
        string,
        { msgId: string; timestamp: number }
      >;
      const streamState = chp['streamState'] as Map<
        string,
        {
          chatId: string;
          buffer: string;
          timer: ReturnType<typeof setTimeout> | null;
          retryCount: number;
          msgId?: string;
          turn: number;
        }
      >;
      const flushingSessions = chp['flushingSessions'] as Map<string, unknown>;
      const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
      const flushedSessions = chp['flushedSessions'] as Set<string>;
      const botOpenIdByGroup = chp['botOpenIdByGroup'] as Map<string, string>;
      const _lastKeywordNoMatchLog = chp['_lastKeywordNoMatchLog'] as Map<
        string,
        number
      >;

      sessionReplyMsgId.set('sid-1', {
        msgId: 'msg-xyz',
        timestamp: Date.now(),
      });
      msgSeqMap.set('msg-xyz', 3);
      replyMsgId.set(groupId, { msgId: 'msg-xyz', timestamp: Date.now() });
      streamState.set('sid-1', {
        chatId: groupId,
        buffer: '',
        timer: null,
        retryCount: 0,
        msgId: 'msg-xyz',
        turn: 1,
      });
      // NOTE: no in-flight flush is seeded (no buffer/timer/flushingSessions)
      // — the release runs FIRST under the fixed ordering, and with nothing
      // still owning the msgId the orphaned msg_seq counter is cascaded away.
      // Seeding a live flush here would (correctly, per the wenshao blocking-1
      // fix) keep the counter until the flush settles instead.
      // 日本語
      // 注意: 進行中のフラッシュ（buffer / timer / flushingSessions）はあえて用意していない。
      // 修正後の順序では解放が先に走り、msgId を保持するものが何も残っていないので、孤立した msg_seq カウンターは連鎖的に消される。
      // ここで生きたフラッシュを用意すると、（wenshao 氏の blocking-1 指摘の修正どおり正しく）フラッシュ完了までカウンターが保持される。
      pendingStreamDelete.add('sid-1');
      flushedSessions.add('sid-1');
      botOpenIdByGroup.set(groupId, 'bot-openid-1');
      _lastKeywordNoMatchLog.set(groupId, Date.now());

      // mockImplementation: let the real onSessionDied NOT run, so the
      // assertions below are gated on handleGroupDelRobot's OWN cleanup loop
      // (the delete/release statements before the call), not on the method
      // body being re-entered (thread 68).
      // 日本語
      // mockImplementation で本物の onSessionDied を実行させない。これにより以下のアサーションは、
      // onSessionDied の本体が再実行された結果ではなく、handleGroupDelRobot 自身の掃除ループ（呼び出し前の delete / 解放文）
      // による結果だけを検証することになる（レビュースレッド 68 の指摘）。
      const onSessionDiedSpy = vi
        .spyOn(ch, 'onSessionDied')
        .mockImplementation(() => {});

      const evt: GroupDelRobotEvent = {
        group_openid: groupId,
        op_member_openid: 'admin-1',
        timestamp: Date.now(),
      };
      pvt['handleGroupDelRobot'](evt);

      // Reply anchor released (and msgSeqMap entry cascaded away)
      // 返信アンカーが解放され（msgSeqMap の項目も連鎖的に削除され）ている
      expect(sessionReplyMsgId.has('sid-1')).toBe(false);
      expect(msgSeqMap.has('msg-xyz')).toBe(false);
      // Session sets cleaned
      // セッション単位の集合が掃除されている
      expect(flushingSessions.has('sid-1')).toBe(false);
      expect(pendingStreamDelete.has('sid-1')).toBe(false);
      expect(flushedSessions.has('sid-1')).toBe(false);
      expect(streamState.has('sid-1')).toBe(false);
      // Group-level state cleaned
      // グループ単位の状態が掃除されている
      expect(botOpenIdByGroup.has(groupId)).toBe(false);
      expect(_lastKeywordNoMatchLog.has(groupId)).toBe(false);
      // onSessionDied fired (sessionScope 'user' !== 'single')
      // onSessionDied が呼ばれた（sessionScope が 'user' で 'single' ではないため）
      expect(onSessionDiedSpy).toHaveBeenCalledWith('sid-1');

      onSessionDiedSpy.mockRestore();
    });

    // B4: msgSeqMap guard — another live session still anchored to the
    // same msgId keeps the seq counter alive
    // 日本語
    // B4: msgSeqMap のガード — 同じ msgId にアンカーしている別の生きたセッションがあれば msg_seq カウンターは残す
    // 【補足】カウンターを消してしまうと、別セッションの次の返信が msg_seq=1 からやり直しになり、QQ に重複として捨てられる。
    it('其他 session 仍锚定 msg-xyz 时保留 msgSeqMap 计数', () => {
      const ch = makeChannel();
      const pvt = ch as unknown as QQChannelRaw;
      const chp = ch as unknown as Record<string, unknown>;

      const groupId = 'group-del-guard-1';
      const sessionReplyMsgId = chp['sessionReplyMsgId'] as Map<
        string,
        { msgId: string; timestamp: number }
      >;
      const msgSeqMap = chp['msgSeqMap'] as Map<string, number>;
      const replyMsgId = chp['replyMsgId'] as Map<
        string,
        { msgId: string; timestamp: number }
      >;
      const replyContextByMessageId = chp['replyContextByMessageId'] as Map<
        string,
        { chatId: string; msgId: string; timestamp: number }
      >;
      const streamState = chp['streamState'] as Map<
        string,
        {
          chatId: string;
          buffer: string;
          timer: ReturnType<typeof setTimeout> | null;
          retryCount: number;
          msgId?: string;
          turn: number;
        }
      >;

      // sid-1 will be cleaned by handleGroupDelRobot; sid-2 is a live
      // session anchored to the same msgId but routed to another group.
      // 日本語
      // sid-1 は handleGroupDelRobot で掃除される。sid-2 は同じ msgId にアンカーしているが、別グループへルーティングされた生きたセッション。
      sessionReplyMsgId.set('sid-1', {
        msgId: 'msg-xyz',
        timestamp: Date.now(),
      });
      sessionReplyMsgId.set('sid-2', {
        msgId: 'msg-xyz',
        timestamp: Date.now(),
      });
      msgSeqMap.set('msg-xyz', 3);
      replyMsgId.set(groupId, { msgId: 'msg-xyz', timestamp: Date.now() });
      // Seed the paired context entry so handleGroupDelRobot's context loop
      // actually reaches msg-xyz and runs its guard. The session anchor still
      // exists at this point, so the old and widened predicates agree: this
      // pins that the guard exists, not the predicate widening (see the
      // moved-anchor case below).
      // 日本語
      // 対になる文脈（context）項目を用意し、handleGroupDelRobot の文脈ループが実際に msg-xyz に到達してガードを実行するようにする。
      // この時点ではセッションのアンカーがまだ存在するので、旧来の判定と拡張後の判定は同じ結果になる。
      // つまりここで固定しているのは「ガードが存在すること」であり、判定の拡張ではない（下のアンカー移動ケースを参照）。
      replyContextByMessageId.set('msg-xyz', {
        chatId: groupId,
        msgId: 'msg-xyz',
        timestamp: Date.now(),
      });
      streamState.set('sid-1', {
        chatId: groupId,
        buffer: '',
        timer: null,
        retryCount: 0,
        msgId: 'msg-xyz',
        turn: 1,
      });

      const evt: GroupDelRobotEvent = {
        group_openid: groupId,
        op_member_openid: 'admin-1',
        timestamp: Date.now(),
      };
      pvt['handleGroupDelRobot'](evt);

      // sid-1's anchor is released, but sid-2 still anchors msg-xyz so the
      // msgSeqMap counter is preserved
      // 日本語
      // sid-1 のアンカーは解放されるが、sid-2 がまだ msg-xyz にアンカーしているので msgSeqMap のカウンターは保持される
      expect(sessionReplyMsgId.has('sid-1')).toBe(false);
      expect(sessionReplyMsgId.get('sid-2')!.msgId).toBe('msg-xyz');
      expect(msgSeqMap.get('msg-xyz')).toBe(3);
    });

    // B5: wenshao §4 — the per-session release must run BEFORE the
    // streamState/flushingSessions teardown in the cleanup loop, so the
    // in-flight flush guard inside releaseSessionReplyAnchor can see the live
    // tail send and keep the msg_seq counter. A delete-then-release order
    // would drop the counter here and the in-flight send's re-flush would
    // resolve nextSeq = 1 (QQ dedupes on msg_id + msg_seq and drops the tail).
    // 日本語
    // B5: wenshao 氏 §4 — 掃除ループでは、セッションごとの解放を streamState / flushingSessions の破棄より「前に」実行しなければならない。
    // そうすれば releaseSessionReplyAnchor 内の「送信中フラッシュ」ガードが進行中の末尾送信を検知し、msg_seq カウンターを残せる。
    // 「削除してから解放」の順序だとここでカウンターが消え、進行中の送信の再フラッシュが nextSeq = 1 を得てしまう
    // （QQ は msg_id + msg_seq で重複排除するので末尾が捨てられる）。
    it('releases before teardown while a flush is in flight, keeping the msg_seq counter (wenshao §4)', () => {
      const ch = makeChannel({ sessionScope: 'single' });
      const pvt = ch as unknown as QQChannelRaw;
      const chp = ch as unknown as Record<string, unknown>;

      const groupId = 'group-del-flight-1';
      const sessionReplyMsgId = chp['sessionReplyMsgId'] as Map<
        string,
        { msgId: string; timestamp: number }
      >;
      const msgSeqMap = chp['msgSeqMap'] as Map<string, number>;
      const replyContextByMessageId = chp['replyContextByMessageId'] as Map<
        string,
        { chatId: string; msgId: string; timestamp: number }
      >;
      const streamState = chp['streamState'] as Map<
        string,
        {
          chatId: string;
          buffer: string;
          timer: ReturnType<typeof setTimeout> | null;
          retryCount: number;
          msgId?: string;
          turn: number;
        }
      >;
      const flushingSessions = chp['flushingSessions'] as Map<string, unknown>;
      const turnCounter = chp['turnCounter'] as Map<string, number>;
      const orphanBuffer = chp['streamOrphanBuffer'] as Map<
        string,
        { turn: number; text: string; pre?: string }
      >;

      // A streaming session in this group with its flush in flight: the
      // entry still holds the msgId, flushingSessions is armed, and msg-X's
      // counter has been consumed by a previous segment.
      // 日本語
      // このグループで、フラッシュ送信中のストリーミングセッション: 項目はまだ msgId を保持し、flushingSessions は立っており、
      // msg-X のカウンターは前のセグメントで消費済み。
      sessionReplyMsgId.set('sid-1', {
        msgId: 'msg-X',
        timestamp: Date.now(),
      });
      msgSeqMap.set('msg-X', 3);
      // Seed the paired context entry so the context loop reaches msg-X and
      // its guard runs. The session anchor still exists here, so the old and
      // widened predicates agree: this pins that the guard exists, not the
      // predicate widening.
      // 日本語
      // 対になる文脈項目を用意し、文脈ループが msg-X に到達してガードを実行するようにする。
      // ここではセッションのアンカーがまだ存在するので旧判定と拡張判定は一致する。固定しているのはガードの存在であり判定の拡張ではない。
      replyContextByMessageId.set('msg-X', {
        chatId: groupId,
        msgId: 'msg-X',
        timestamp: Date.now(),
      });
      streamState.set('sid-1', {
        chatId: groupId,
        buffer: 'pending tail',
        timer: null,
        retryCount: 0,
        msgId: 'msg-X',
        turn: 1,
      });
      flushingSessions.set('sid-1', streamState.get('sid-1'));
      turnCounter.set('sid-1', 1);
      orphanBuffer.set('sid-1', {
        turn: 1,
        text: 'stray',
      });

      // 【補足】releaseSessionReplyAnchor（返信アンカー解放メソッド）をスパイし、呼ばれた回数を数える（本物の処理はそのまま実行される）。
      const releaseSpy = vi.spyOn(
        ch as unknown as { releaseSessionReplyAnchor: (s: string) => void },
        'releaseSessionReplyAnchor',
      );

      const evt: GroupDelRobotEvent = {
        group_openid: groupId,
        op_member_openid: 'admin-1',
        timestamp: Date.now(),
      };
      pvt['handleGroupDelRobot'](evt);

      // Under single scope onSessionDied is NOT invoked, so the cleanup
      // loop's own release is the only one — exactly once per session.
      // 日本語
      // single スコープでは onSessionDied は呼ばれないので、解放は掃除ループ自身の 1 回だけ ― セッションごとにちょうど 1 回。
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      // The release saw the live entry + flush marker and kept the counter.
      // 解放処理は生きた項目とフラッシュ中の印を見て、カウンターを残した。
      expect(msgSeqMap.get('msg-X')).toBe(3);
      // Everything the turn's flush touched is torn down, but the turn
      // counter and orphan-buffer ownership stay with the prompt lifecycle
      // (onPromptStart/onPromptEnd), not this group-removal loop: under
      // 'single' scope the matched session is channel-wide and its live turn
      // must not be reset by a group deletion.
      // 日本語
      // このターンのフラッシュが触れたものはすべて破棄されるが、ターンカウンターと孤立バッファ（orphan buffer）の所有権は
      // このグループ削除ループではなくプロンプトのライフサイクル（onPromptStart / onPromptEnd）にある。
      // 'single' スコープでは一致したセッションはチャネル全体で共有されているので、グループ削除でその進行中ターンを
      // リセットしてはならない。
      expect(streamState.has('sid-1')).toBe(false);
      expect(sessionReplyMsgId.has('sid-1')).toBe(false);
      expect(flushingSessions.has('sid-1')).toBe(false);
      expect(turnCounter.get('sid-1')).toBe(1);
      expect(orphanBuffer.get('sid-1')).toEqual({
        turn: 1,
        text: 'stray',
      });

      releaseSpy.mockRestore();
    });

    // B6: the widened predicate, where it genuinely differs from
    // isMsgIdAnchoredBySession — the session anchor has moved to a different
    // msgId while a streamState entry still carries the context msgId with a
    // non-empty buffer. The anchor-only predicate would drop the counter; the
    // shared predicate must keep it. The entry belongs to another chat, so this
    // teardown does not destroy it and its veto is the legitimate one; an entry
    // the same block deletes is covered by the case below.
    // 日本語
    // B6: 拡張後の判定が isMsgIdAnchoredBySession と実際に異なるケース — セッションのアンカーは別の msgId に移ったが、
    // streamState の項目がまだ文脈 msgId を空でないバッファ付きで持っている。アンカーだけを見る判定ではカウンターを消してしまうが、
    // 共有判定ではカウンターを残さなければならない。この項目は別チャットのもので今回の破棄では消されないので、その拒否（veto）は正当。
    // 同じブロックで削除される項目のケースは下のテストで扱う。
    it('keeps the counter when the session anchor moved but a surviving buffered entry still holds the context msgId', () => {
      const ch = makeChannel();
      const pvt = ch as unknown as QQChannelRaw;
      const chp = ch as unknown as Record<string, unknown>;

      const groupId = 'group-del-moved-1';
      const otherGroupId = 'group-del-moved-other';
      const sessionReplyMsgId = chp['sessionReplyMsgId'] as Map<
        string,
        { msgId: string; timestamp: number }
      >;
      const msgSeqMap = chp['msgSeqMap'] as Map<string, number>;
      const replyContextByMessageId = chp['replyContextByMessageId'] as Map<
        string,
        { chatId: string; msgId: string; timestamp: number }
      >;
      const streamState = chp['streamState'] as Map<
        string,
        {
          chatId: string;
          buffer: string;
          timer: ReturnType<typeof setTimeout> | null;
          retryCount: number;
          msgId?: string;
          turn: number;
        }
      >;

      // The session has already moved to a newer anchor (msg-Y), but its
      // streamState entry still carries the older context msgId (msg-X) with
      // a buffered residual. The predicate is keyed by msgId and is
      // deliberately chat-agnostic, so the entry keeps the counter even though
      // it belongs to another chat that this teardown leaves alone.
      // 日本語
      // セッションは既に新しいアンカー（msg-Y）に移っているが、streamState の項目は古い文脈 msgId（msg-X）と送り残しのバッファを持ったまま。
      // 判定は msgId をキーにしており意図的にチャットを区別しないので、この破棄処理が触らない別チャットの項目であってもカウンターは残る。
      sessionReplyMsgId.set('sid-1', {
        msgId: 'msg-Y',
        timestamp: Date.now(),
      });
      msgSeqMap.set('msg-X', 3);
      // This routing entry is only the trigger: handleGroupDelRobot's context
      // loop matches it by chatId, deletes it, then calls reclaimMsgSeq('msg-X').
      // Because the loop drops the entry before reclaiming, by the time
      // isMsgSeqStillInUse runs the buffered streamState entry below is the
      // only holder left — so this pins the streamState clause and not the
      // routing-map fallback.
      // 日本語
      // このルーティング項目は単なる引き金: handleGroupDelRobot の文脈ループが chatId でこれに一致し、削除してから reclaimMsgSeq('msg-X') を呼ぶ。
      // ループは回収の前に項目を消すので、isMsgSeqStillInUse が走る時点では下のバッファ付き streamState 項目が唯一の保持者になる。
      // したがってここで固定しているのは streamState 側の条件であり、ルーティングマップ側のフォールバックではない。
      replyContextByMessageId.set('msg-X', {
        chatId: groupId,
        msgId: 'msg-X',
        timestamp: Date.now(),
      });
      streamState.set('sid-1', {
        chatId: otherGroupId,
        buffer: 'pending tail',
        timer: null,
        retryCount: 0,
        msgId: 'msg-X',
        turn: 1,
      });

      const evt: GroupDelRobotEvent = {
        group_openid: groupId,
        op_member_openid: 'admin-1',
        timestamp: Date.now(),
      };
      pvt['handleGroupDelRobot'](evt);

      // The context loop reclaimed msg-X, and the guard saw the buffered entry
      // (whose chatId is another group, so this teardown leaves it in place) and
      // kept the counter. Dropping `s.buffer ||` from the streamState clause
      // makes reclaimMsgSeq('msg-X') succeed here and this assertion red.
      // 日本語
      // 文脈ループは msg-X を回収しようとしたが、ガードがバッファ付きの項目（chatId は別グループなので今回の破棄では残る）を見つけ、
      // カウンターを保持した。streamState 側の条件から `s.buffer ||` を消すと、ここで reclaimMsgSeq('msg-X') が成功してしまい、
      // このアサーションが赤になる。
      expect(msgSeqMap.get('msg-X')).toBe(3);
      expect(streamState.get('sid-1')!.buffer).toBe('pending tail');
    });

    // 【補足】逆に、このグループ削除でバッファごと破棄されるストリームについては、その msg_seq カウンターも連鎖的に消す。
    // 実際の onPromptStart → onResponseChunk を通してストリーム状態を作っている。
    it('cascades the msg_seq counter of a stream whose buffer it discards', () => {
      const ch = makeChannel();
      const pvt = ch as unknown as QQChannelRaw;
      const chp = ch as unknown as Record<string, unknown>;
      const groupId = 'group-del-orphan-1';
      const sessionReplyMsgId = chp['sessionReplyMsgId'] as Map<
        string,
        { msgId: string; timestamp: number }
      >;
      const msgSeqMap = chp['msgSeqMap'] as Map<string, number>;
      const streamState = chp['streamState'] as Map<string, unknown>;
      (chp['setReplyMsgId'] as (c: string, m: string) => void)(
        groupId,
        'msg-1',
      );
      (chp['onPromptStart'] as (c: string, s: string, m: string) => void)(
        groupId,
        'sid-1',
        'msg-1',
      );
      (chp['onResponseChunk'] as (c: string, t: string, s: string) => void)(
        groupId,
        'partial',
        'sid-1',
      );
      msgSeqMap.set('msg-1', 2); // consumed by an earlier segment （前のセグメントで消費済み）
      expect((streamState.get('sid-1') as { buffer: string }).buffer).toBe(
        'partial',
      );
      pvt['handleGroupDelRobot']({
        group_openid: groupId,
        op_member_openid: 'admin-1',
        timestamp: Date.now(),
      });
      expect(streamState.has('sid-1')).toBe(false);
      expect(sessionReplyMsgId.has('sid-1')).toBe(false);
      expect(msgSeqMap.has('msg-1')).toBe(false);
    });

    // The release must carry the matched entry's msgId identity (the
    // shared single-scope session may already belong to a newer turn) and
    // must not touch the turn counter / orphan buffer, which the prompt
    // lifecycle owns.
    // 日本語
    // 解放処理は、一致した項目の msgId を同一性として渡さなければならない（共有の single スコープセッションは既に新しいターンの
    // ものかもしれないため）。また、プロンプトのライフサイクルが所有するターンカウンター / 孤立バッファには触れてはならない。
    it("does not delete the shared single-scope session's newer anchor or turn state", () => {
      const ch = makeChannel({ sessionScope: 'single' });
      const pvt = ch as unknown as QQChannelRaw;
      const chp = ch as unknown as Record<string, unknown>;

      const groupId = 'group-del-shared-1';
      const sessionReplyMsgId = chp['sessionReplyMsgId'] as Map<
        string,
        { msgId: string; timestamp: number }
      >;
      const streamState = chp['streamState'] as Map<
        string,
        {
          chatId: string;
          buffer: string;
          timer: ReturnType<typeof setTimeout> | null;
          retryCount: number;
          msgId?: string;
          turn: number;
        }
      >;
      const turnCounter = chp['turnCounter'] as Map<string, number>;
      const orphanBuffer = chp['streamOrphanBuffer'] as Map<
        string,
        { turn: number; text: string; pre?: string }
      >;

      // The single-scope session is channel-wide: the entry this group's
      // cleanup matches belongs to an older turn, while the session already
      // holds a newer turn's anchor and buffered head.
      // 日本語
      // single スコープのセッションはチャネル全体で共有される: このグループの掃除が一致する項目は古いターンのものだが、
      // セッション自体は既に新しいターンのアンカーと、バッファ済みの先頭テキストを持っている。
      sessionReplyMsgId.set('__single__', {
        msgId: 'msg-live',
        timestamp: Date.now(),
      });
      streamState.set('__single__', {
        chatId: groupId,
        buffer: 'pending',
        timer: null,
        retryCount: 0,
        msgId: 'msg-old',
        turn: 1,
      });
      turnCounter.set('__single__', 2);
      orphanBuffer.set('__single__', {
        turn: 2,
        text: 'live-head',
      });

      const evt: GroupDelRobotEvent = {
        group_openid: groupId,
        op_member_openid: 'admin-1',
        timestamp: Date.now(),
      };
      pvt['handleGroupDelRobot'](evt);

      // The matched stream entry is still torn down (rest of the loop), but
      // the live anchor survives because the release is identity-gated.
      // 日本語
      // 一致したストリーム項目は（ループの残りの処理で）破棄されるが、解放は同一性で制限されているので生きたアンカーは残る。
      expect(streamState.has('__single__')).toBe(false);
      expect(sessionReplyMsgId.get('__single__')!.msgId).toBe('msg-live');
      expect(turnCounter.get('__single__')).toBe(2);
      expect(orphanBuffer.get('__single__')).toEqual({
        turn: 2,
        text: 'live-head',
      });
    });

    // A matched entry with no msgId (proactive/loop turn) offers no
    // identity to release against. Passing `undefined` to the release helper
    // means "no identity expectation", which would delete the shared
    // single-scope session's live anchor — the exact defect the identity gate
    // exists to prevent.
    // 日本語
    // msgId を持たない一致項目（能動送信 / ループジョブのターン）には、解放時に照合する同一性が無い。
    // 解放ヘルパーに `undefined` を渡すと「同一性の期待なし」という意味になり、共有された single スコープセッションの
    // 生きたアンカーを消してしまう ― まさに同一性ゲートが防ぐために存在する不具合。
    it('does not release the shared anchor when the matched entry has no msgId', () => {
      const ch = makeChannel({ sessionScope: 'single' });
      const pvt = ch as unknown as QQChannelRaw;
      const chp = ch as unknown as Record<string, unknown>;

      const groupId = 'group-del-no-msgid-1';
      const sessionReplyMsgId = chp['sessionReplyMsgId'] as Map<
        string,
        { msgId: string; timestamp: number }
      >;
      const msgSeqMap = chp['msgSeqMap'] as Map<string, number>;
      const streamState = chp['streamState'] as Map<
        string,
        {
          chatId: string;
          buffer: string;
          timer: ReturnType<typeof setTimeout> | null;
          retryCount: number;
          msgId?: string;
          turn: number;
        }
      >;

      // The matched entry belongs to a proactive/loop turn and carries no
      // msgId, while the channel-wide session already holds a live anchor.
      // 日本語
      // 一致した項目は能動送信 / ループのターンのもので msgId を持たない。一方チャネル共有のセッションは既に生きたアンカーを持っている。
      sessionReplyMsgId.set('__single__', {
        msgId: 'msg-live',
        timestamp: Date.now(),
      });
      msgSeqMap.set('msg-live', 3);
      streamState.set('__single__', {
        chatId: groupId,
        buffer: '',
        timer: null,
        retryCount: 0,
        turn: 1,
      });

      const evt: GroupDelRobotEvent = {
        group_openid: groupId,
        op_member_openid: 'admin-1',
        timestamp: Date.now(),
      };
      pvt['handleGroupDelRobot'](evt);

      // The matched stream entry is still torn down (rest of the loop), but
      // with no identity to check the release is skipped — the live anchor and
      // its msg_seq counter survive.
      // 日本語
      // 一致したストリーム項目は（ループの残りで）破棄されるが、照合する同一性が無いので解放はスキップされ、
      // 生きたアンカーとその msg_seq カウンターは残る。
      expect(streamState.has('__single__')).toBe(false);
      expect(sessionReplyMsgId.get('__single__')!.msgId).toBe('msg-live');
      expect(msgSeqMap.get('msg-live')).toBe(3);
    });
  });

  // 【補足】GROUP_MSG_REJECT / GROUP_MSG_RECEIVE: グループ管理者がボットの能動メッセージを拒否/許可したとき、
  // groupActiveMsgEnabled（グループごとの能動送信可否）を更新する。
  describe('handleGroupMsgToggle', () => {
    // 【補足】拒否（reject）イベントで false になる。
    it('设置 groupActiveMsgEnabled=false (reject)', () => {
      const ch = makeChannel();
      const pvt = ch as unknown as QQChannelRaw;

      const groupActiveMsgEnabled = (ch as unknown as Record<string, unknown>)[
        'groupActiveMsgEnabled'
      ] as Map<string, boolean>;
      groupActiveMsgEnabled.set('group-reject-1', true);

      const evt: GroupMsgToggleEvent = {
        group_openid: 'group-reject-1',
        op_member_openid: 'admin-1',
        timestamp: Date.now(),
      };
      pvt['handleGroupMsgToggle'](evt, false);
      expect(groupActiveMsgEnabled.get('group-reject-1')).toBe(false);
    });

    // 【補足】受信許可（receive）イベントで true になる。
    it('设置 groupActiveMsgEnabled=true (receive)', () => {
      const ch = makeChannel();
      const pvt = ch as unknown as QQChannelRaw;

      const groupActiveMsgEnabled = (ch as unknown as Record<string, unknown>)[
        'groupActiveMsgEnabled'
      ] as Map<string, boolean>;
      groupActiveMsgEnabled.set('group-recv-1', false);

      const evt: GroupMsgToggleEvent = {
        group_openid: 'group-recv-1',
        op_member_openid: 'admin-1',
        timestamp: Date.now(),
      };
      pvt['handleGroupMsgToggle'](evt, true);
      expect(groupActiveMsgEnabled.get('group-recv-1')).toBe(true);
    });
  });
  // 【補足】sendIdentify: ゲートウェイ接続時に送る IDENTIFY（op=2）ペイロードの intents（購読するイベント種別のビットフラグ）を検証する。
  // groupAllPolicy が設定されていれば（log を含む）GROUP_MESSAGE（@ なしグループ全メッセージ）を購読し、未設定なら購読しない。
  // ws を send だけ持つ偽オブジェクトに差し替え、送信 JSON を取り出して確認している。
  describe('sendIdentify intent subscription', () => {
    it('includes GROUP_MESSAGE intent when groupAllPolicy=keyword', () => {
      const ch = makeChannel({ groupAllPolicy: 'keyword' });
      const pvt = ch as unknown as QQChannelRaw;
      let sentPayload: string | null = null;
      (ch as unknown as Record<string, unknown>)['ws'] = {
        send: (data: string) => {
          sentPayload = data;
        },
      };
      (ch as unknown as Record<string, unknown>)['_ready'] = true;
      (ch as unknown as Record<string, unknown>)['accessToken'] = 'test-token';
      pvt['sendIdentify']();
      const parsed = JSON.parse(sentPayload!);
      expect(parsed.op).toBe(2); // IDENTIFY （IDENTIFY ＝ 認証して新規セッションを開始する要求）
      // 【補足】intents はビットフラグなので、& で該当ビットが立っているかを確認する。
      expect(parsed.d.intents & Intent.GROUP_MESSAGE).toBe(
        Intent.GROUP_MESSAGE,
      );
    });

    it('includes GROUP_MESSAGE intent when groupAllPolicy=all', () => {
      const ch = makeChannel({ groupAllPolicy: 'all' });
      const pvt = ch as unknown as QQChannelRaw;
      let sentPayload: string | null = null;
      (ch as unknown as Record<string, unknown>)['ws'] = {
        send: (data: string) => {
          sentPayload = data;
        },
      };
      (ch as unknown as Record<string, unknown>)['accessToken'] = 'test-token';
      pvt['sendIdentify']();
      const parsed = JSON.parse(sentPayload!);
      expect(parsed.d.intents & Intent.GROUP_MESSAGE).toBe(
        Intent.GROUP_MESSAGE,
      );
    });

    it('includes GROUP_MESSAGE intent when groupAllPolicy=log', () => {
      const ch = makeChannel({ groupAllPolicy: 'log' });
      const pvt = ch as unknown as QQChannelRaw;
      let sentPayload: string | null = null;
      (ch as unknown as Record<string, unknown>)['ws'] = {
        send: (data: string) => {
          sentPayload = data;
        },
      };
      (ch as unknown as Record<string, unknown>)['accessToken'] = 'test-token';
      pvt['sendIdentify']();
      const parsed = JSON.parse(sentPayload!);
      expect(parsed.d.intents & Intent.GROUP_MESSAGE).toBe(
        Intent.GROUP_MESSAGE,
      );
    });

    // 【補足】groupAllPolicy 未設定なら GROUP_MESSAGE を購読しない（不要なイベントを受け取らない／権限が無い場合の接続失敗を避ける）。
    it('excludes GROUP_MESSAGE intent when groupAllPolicy is undefined', () => {
      const ch = makeChannel({ groupAllPolicy: undefined });
      const pvt = ch as unknown as QQChannelRaw;
      let sentPayload: string | null = null;
      (ch as unknown as Record<string, unknown>)['ws'] = {
        send: (data: string) => {
          sentPayload = data;
        },
      };
      (ch as unknown as Record<string, unknown>)['accessToken'] = 'test-token';
      pvt['sendIdentify']();
      const parsed = JSON.parse(sentPayload!);
      expect(parsed.d.intents & Intent.GROUP_MESSAGE).toBe(0);
    });
  });

  // 【補足】INVALID_SESSION（op=9: ゲートウェイがセッション無効を通知）からの復旧。再 IDENTIFY 後、30 秒以内に READY が来なければ
  // 接続をコード 4002 で閉じ、connect() の Promise を reject する（永久に待ち続けないためのタイムアウト）。
  describe('INVALID_SESSION recovery', () => {
    it('sets readyTimeout on re-IDENTIFY and triggers ws.close(4002) + connectReject if READY never arrives', () => {
      vi.useFakeTimers();
      const ch = makeChannel();
      const pvt = ch as unknown as QQChannelRaw;
      const chp = ch as unknown as Record<string, unknown>;

      const wsClose = vi.fn();
      const wsSend = vi.fn();
      chp['ws'] = {
        close: wsClose,
        send: wsSend,
        readyState: 1, // WebSocket.OPEN （接続が開いている状態）
      };
      const connectReject = vi.fn();
      chp['connectReject'] = connectReject;

      // Simulate INVALID_SESSION (op=9)
      // INVALID_SESSION（op=9）を模擬する
      pvt['handleGatewayMessage']({ op: 9 }, () => {});

      // Verify re-IDENTIFY was sent
      // 再 IDENTIFY が送信されたことを確認する
      expect(wsSend).toHaveBeenCalled();

      // Verify readyTimeout was set (30s)
      // readyTimeout（30 秒）が設定されたことを確認する
      expect(chp['readyTimeout']).not.toBeNull();

      // Advance time past the 30s timeout
      // 30 秒のタイムアウトを過ぎるまで時間を進める
      vi.advanceTimersByTime(30_000);

      // Verify WS closed with code 4002
      // WS がコード 4002 で閉じられたことを確認する
      expect(wsClose).toHaveBeenCalledWith(4002);

      // Verify connectReject was invoked with timeout error
      // connectReject がタイムアウトエラーで呼ばれたことを確認する
      expect(connectReject).toHaveBeenCalledWith(
        new Error('Timed out waiting for READY'),
      );
      expect(chp['connectReject']).toBeNull();

      ch.disconnect();
    });

    // 【補足】30 秒以内に READY が届けばタイムアウトは解除され、接続は閉じられない。
    it('readyTimeout does not fire if READY arrives before 30s', () => {
      vi.useFakeTimers();
      const ch = makeChannel();
      const pvt = ch as unknown as QQChannelRaw;
      const chp = ch as unknown as Record<string, unknown>;

      const wsClose = vi.fn();
      const wsSend = vi.fn();
      chp['ws'] = {
        close: wsClose,
        send: wsSend,
        readyState: 1,
      };
      chp['connectReject'] = vi.fn();

      // Simulate INVALID_SESSION (op=9)
      // INVALID_SESSION（op=9）を模擬する
      pvt['handleGatewayMessage']({ op: 9 }, () => {});

      const timeoutBefore = chp['readyTimeout'];
      expect(timeoutBefore).not.toBeNull();

      // Simulate READY arriving before timeout
      // タイムアウト前に READY が届いたことを模擬する
      pvt['handleGatewayMessage'](
        { op: 0, t: 'READY', s: 1, d: { session_id: 'sess-new' } },
        () => {},
      );

      // Verify the old timeout was cleared
      // 古いタイムアウトが解除されたことを確認する
      const timeoutAfter = chp['readyTimeout'];
      expect(timeoutAfter).toBeNull();

      // Advance past 30s — should NOT fire
      // 30 秒を過ぎても発火しないはず
      vi.advanceTimersByTime(30_000);
      expect(wsClose).not.toHaveBeenCalled();

      ch.disconnect();
    });
  });
});

// ---------------------------------------------------------------------------
// connect() default instructions
// ---------------------------------------------------------------------------
// 日本語
// connect() が既定の指示文（instructions＝モデルへのシステム的な指示）を組み立てる処理
describe('connect() default instructions', () => {
  // 【補足】forwardBotMessages が有効なら、指示文に「[bot] 接頭辞は別のボットからのメッセージ」という説明を含める。
  // fetchAccessToken を失敗させて実際の接続には進ませない（指示文の組み立ては最初の await より前に同期的に行われる）。
  it('surfaces the [bot] meaning when forwardBotMessages is on', async () => {
    mockFetchAccessToken.mockRejectedValue(new Error('offline'));
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const ch = makeChannel({ forwardBotMessages: true });
    // The default prompt is assembled synchronously, before the first await.
    // 既定のプロンプトは最初の await より前に同期的に組み立てられる。
    const connectPromise = ch.connect().catch(() => undefined);
    const config = (ch as unknown as Record<string, unknown>)['config'] as {
      instructions?: string;
    };
    expect(config.instructions).toContain(
      '消息前缀 [bot] 表示该消息来自另一个机器人',
    );
    // Drain the 3-attempt retry loop so its timers cannot leak.
    // 3 回の再試行ループを最後まで消化し、そのタイマーが漏れ出さないようにする。
    await vi.advanceTimersByTimeAsync(4000);
    await connectPromise;
    mockFetchAccessToken.mockReset();
    stderrSpy.mockRestore();
  });

  // 【補足】forwardBotMessages が無効なら [bot] の説明は含めない。
  it('does not surface the [bot] meaning when forwardBotMessages is off', async () => {
    mockFetchAccessToken.mockRejectedValue(new Error('offline'));
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const ch = makeChannel();
    const connectPromise = ch.connect().catch(() => undefined);
    const config = (ch as unknown as Record<string, unknown>)['config'] as {
      instructions?: string;
    };
    expect(config.instructions).not.toContain('消息前缀 [bot]');
    await vi.advanceTimersByTimeAsync(4000);
    await connectPromise;
    mockFetchAccessToken.mockReset();
    stderrSpy.mockRestore();
  });

  // 【補足】運用者が設定した instructions の後ろにボット応答ループの「ブレーキ」（[bot] 説明と <noreply> 指示）を 1 回だけ追記する。
  // 再接続で connect() が何度呼ばれても重複追記されないことを確認する（split の結果が 2 要素 ＝ 出現 1 回）。
  it('appends the brake to operator instructions once, across reconnects', async () => {
    mockFetchAccessToken.mockRejectedValue(new Error('offline'));
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const ch = makeChannel({
      forwardBotMessages: true,
      instructions: '回答要简洁',
    });
    const config = (ch as unknown as Record<string, unknown>)['config'] as {
      instructions?: string;
    };
    const first = ch.connect().catch(() => undefined);
    expect(config.instructions).toContain('回答要简洁');
    expect(config.instructions).toContain('消息前缀 [bot]');
    expect(config.instructions).toContain('<noreply>');
    await vi.advanceTimersByTimeAsync(4000);
    await first;
    // connect() re-runs on reconnect: the append must not stack.
    // connect() は再接続のたびに再実行される: 追記が積み重なってはいけない。
    const second = ch.connect().catch(() => undefined);
    expect(config.instructions?.split('消息前缀 [bot]').length).toBe(2);
    expect(config.instructions?.split('<noreply>').length).toBe(2);
    await vi.advanceTimersByTimeAsync(4000);
    await second;
    mockFetchAccessToken.mockReset();
    stderrSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Gateway message handling (RESUMED, INVALID_SESSION coldStart)
// ---------------------------------------------------------------------------
// 日本語
// ゲートウェイメッセージの処理（RESUMED、INVALID_SESSION 時の coldStart）
// 【補足】QQ ゲートウェイの op コード: 0=イベント配送（t にイベント名）、2=IDENTIFY、6=RESUME、9=INVALID_SESSION。
// READY は新規セッション確立、RESUMED は切断前セッションの再開成功を表す。
describe('Gateway message handling', () => {
  // 【補足】RESUMED を受けたら準備完了（_ready=true）とし、再接続カウンター等をリセットする。
  it('RESUMED sets _ready to true and resets reconnect state', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    const chp = ch as unknown as Record<string, unknown>;

    chp['ws'] = { send: vi.fn() };
    chp['accessToken'] = 'test-token';
    chp['_ready'] = false;
    chp['reconnectAttempts'] = 3;
    chp['isReconnecting'] = true;

    // Simulate RESUME event (op=0, t=RESUMED)
    // RESUME 完了イベント（op=0, t=RESUMED）を模擬する
    pvt['handleGatewayMessage']({ op: 0, t: 'RESUMED', s: 1, d: {} }, () => {});

    expect(chp['_ready']).toBe(true);
    expect(chp['reconnectAttempts']).toBe(0);
    expect(chp['isReconnecting']).toBe(false);
  });

  // 【補足】RESUMED で保留中の READY 待ちタイムアウトも解除する。
  it('RESUMED clears pending readyTimeout', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    const chp = ch as unknown as Record<string, unknown>;

    chp['ws'] = { send: vi.fn(), close: vi.fn() };
    chp['accessToken'] = 'test-token';
    chp['readyTimeout'] = setTimeout(() => {}, 30000);

    pvt['handleGatewayMessage']({ op: 0, t: 'RESUMED', s: 1, d: {} }, () => {});

    expect(chp['readyTimeout']).toBeNull();

    ch.disconnect();
  });

  // 【補足】RESUMED で connect() の reject 用コールバックを破棄し、ハートビート（接続維持の定期送信）を開始する。
  it('RESUMED clears connectReject and starts heartbeat', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    const chp = ch as unknown as Record<string, unknown>;

    chp['ws'] = { send: vi.fn(), close: vi.fn() };
    chp['accessToken'] = 'test-token';
    chp['connectReject'] = vi.fn();
    chp['heartbeatTimer'] = null;

    pvt['handleGatewayMessage']({ op: 0, t: 'RESUMED', s: 1, d: {} }, () => {});

    expect(chp['connectReject']).toBeNull();
    // heartbeatTimer was set (startHeartbeat was called)
    // heartbeatTimer が設定された（startHeartbeat が呼ばれた）
    expect(chp['heartbeatTimer']).not.toBeNull();

    ch.disconnect();
  });

  // 【補足】INVALID_SESSION を受けたら、次の READY をコールドスタート（状態復元が必要な起動）として扱い、RESUME は試みない。
  it('INVALID_SESSION sets coldStart=true and _ready=false', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    const chp = ch as unknown as Record<string, unknown>;

    chp['ws'] = { send: vi.fn(), close: vi.fn(), readyState: 1 };
    chp['accessToken'] = 'test-token';
    chp['_ready'] = true;
    chp['coldStart'] = false;
    chp['tryResume'] = true;

    // Simulate INVALID_SESSION (op=9)
    // INVALID_SESSION（op=9）を模擬する
    pvt['handleGatewayMessage']({ op: 9 }, () => {});

    expect(chp['coldStart']).toBe(true);
    expect(chp['_ready']).toBe(false);
    expect(chp['tryResume']).toBe(false);

    ch.disconnect();
  });

  // 【補足】INVALID_SESSION 後は RESUME（op=6）ではなく IDENTIFY（op=2）で接続し直す。
  it('INVALID_SESSION flushes state and sends re-IDENTIFY', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    const chp = ch as unknown as Record<string, unknown>;

    const wsSend = vi.fn();
    chp['ws'] = { send: wsSend, close: vi.fn(), readyState: 1 };
    chp['accessToken'] = 'test-token';
    chp['_ready'] = true;

    // Simulate INVALID_SESSION (op=9)
    // INVALID_SESSION（op=9）を模擬する
    pvt['handleGatewayMessage']({ op: 9 }, () => {});

    // Should have sent IDENTIFY (not RESUME, since tryResume is set to false)
    // IDENTIFY を送っているはず（tryResume が false にされるので RESUME ではない）
    expect(wsSend).toHaveBeenCalled();
    const sent = wsSend.mock.calls[0][0] as string;
    const parsed = JSON.parse(sent);
    // After INVALID_SESSION, tryResume=false, so it sends IDENTIFY (op=2)
    // INVALID_SESSION の後は tryResume=false なので IDENTIFY（op=2）を送る
    expect(parsed.op).toBe(2);

    ch.disconnect();
  });

  // 【補足】コールドスタート時の READY では、QQ 固有の永続状態（restoreQQState）とセッション（router.restoreSessions）を復元する。
  it('READY cold start: calls restoreQQState and restoreSessions', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    const chp = ch as unknown as Record<string, unknown>;

    chp['ws'] = { send: vi.fn(), close: vi.fn() };
    chp['accessToken'] = 'test-token';
    chp['tokenExpiresAt'] = Date.now() + 3600_000;

    expect(chp['coldStart']).toBe(true);

    const restoreQQSpy = vi
      .spyOn(
        ch as unknown as { restoreQQState: () => boolean },
        'restoreQQState',
      )
      .mockReturnValue(true);
    const restoreSessionsSpy = vi
      .spyOn(
        chp['router'] as unknown as { restoreSessions: () => Promise<void> },
        'restoreSessions',
      )
      .mockResolvedValue(undefined);

    await (
      pvt['handleGatewayMessage'] as (
        msg: Record<string, unknown>,
        onReady: () => void,
      ) => Promise<void>
    )({ op: 0, t: 'READY', s: 1, d: { session_id: 'sess-cold' } }, () => {});

    expect(restoreQQSpy).toHaveBeenCalled();
    expect(restoreSessionsSpy).toHaveBeenCalled();
    expect(chp['_ready']).toBe(true);
    expect(chp['reconnectAttempts']).toBe(0);
    expect(chp['isReconnecting']).toBe(false);
    expect(chp['coldStart']).toBe(false);

    restoreQQSpy.mockRestore();
    restoreSessionsSpy.mockRestore();
    ch.disconnect();
  });

  // 【補足】セッション復元が途中で失敗しても、孤立したルート（古い single スコープ時代のセッション）の掃除は実行される。
  it('READY cold start: a failed restore still purges orphaned routes', async () => {
    const ch = makeChannel({ sessionScope: 'thread' });
    const pvt = ch as unknown as QQChannelRaw;
    const chp = ch as unknown as Record<string, unknown>;

    chp['ws'] = { send: vi.fn(), close: vi.fn() };
    chp['accessToken'] = 'test-token';
    chp['tokenExpiresAt'] = Date.now() + 3600_000;

    const restoreQQSpy = vi
      .spyOn(
        ch as unknown as { restoreQQState: () => boolean },
        'restoreQQState',
      )
      .mockReturnValue(true);
    // A partial restore: earlier sessions were loaded (each one is exactly what
    // the purge releases) and a later one rejects.
    // 日本語
    // 部分的な復元: 前半のセッションは読み込まれ（その各々がまさにパージで解放される対象）、後半の 1 つで reject される。
    const restoreSessionsSpy = vi
      .spyOn(
        chp['router'] as unknown as { restoreSessions: () => Promise<void> },
        'restoreSessions',
      )
      .mockRejectedValue(new Error('half restored'));
    const purgeSpy = vi.spyOn(
      ch as unknown as { purgeSingleScopeOrphans: () => void },
      'purgeSingleScopeOrphans',
    );

    await (
      pvt['handleGatewayMessage'] as (
        msg: Record<string, unknown>,
        onReady: () => void,
      ) => Promise<void>
    )({ op: 0, t: 'READY', s: 1, d: { session_id: 'sess-cold' } }, () => {});

    // The repair branch runs in the rejected promise's catch: flush microtasks.
    // 修復処理は reject された Promise の catch の中で走るので、マイクロタスクを消化する。
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(purgeSpy).toHaveBeenCalled();

    purgeSpy.mockRestore();
    restoreQQSpy.mockRestore();
    restoreSessionsSpy.mockRestore();
    ch.disconnect();
  });

  it('READY cold start: purgeSingleScopeOrphans clears single-scope orphans, keeps live thread-scope keys', async () => {
    // The purge must run as part of the READY restore chain and drop
    // single-era orphan keys from the router (thread 62 gate: previously the
    // purge had no wiring-level test).
    // 日本語
    // パージは READY の復元チェーンの一部として実行され、single 時代の孤立キーをルーターから削除しなければならない
    // （スレッド 62 の指摘: 以前はパージの配線レベルのテストが無かった）。
    // 【補足】sessionScope を変更した後、古いスコープのルーティングキーは新スコープでは二度と使われないので、
    // 残しておくとセッションが無駄に生き続ける。purgeLegacySessions: true でそれを掃除する。
    const ch = makeChannel({
      sessionScope: 'thread',
      purgeLegacySessions: true,
    });
    const pvt = ch as unknown as QQChannelRaw;
    const chp = ch as unknown as Record<string, unknown>;

    chp['ws'] = { send: vi.fn(), close: vi.fn() };
    chp['accessToken'] = 'test-token';
    chp['tokenExpiresAt'] = Date.now() + 3600_000;

    expect(chp['coldStart']).toBe(true);

    const removeSessionId = vi.fn((sid: string) => sid === 'single-era-1');
    chp['router'] = {
      restoreSessions: vi.fn().mockResolvedValue(undefined),
      getAll: () => [
        // Single-era orphan (exact-match on this channel's name).
        // single 時代の孤立キー（このチャネル名に完全一致）。
        {
          key: 'test-bot:__single__',
          sessionId: 'single-era-1',
          target: { channelName: 'test-bot' },
        },
        // User-scope key under thread scope: purged — unroutable under
        // thread scope, where the routing key is channel:chatId.
        // 日本語
        // thread スコープ下の user スコープキー: パージされる ― thread スコープではルーティングキーが channel:chatId なので
        // このキーには二度とルーティングされない。
        {
          key: 'test-bot:user-1:chat-1',
          sessionId: 'user-era-1',
          target: {
            channelName: 'test-bot',
            senderId: 'user-1',
            chatId: 'chat-1',
          },
        },
        // Live thread-scope two-part key: never purged.
        // 生きた thread スコープの 2 要素キー: パージされない。
        {
          key: 'test-bot:g1',
          sessionId: 'live-1',
          target: { channelName: 'test-bot', senderId: 'u1', chatId: 'g1' },
        },
      ],
      removeSessionId,
    };

    const restoreQQSpy = vi
      .spyOn(
        ch as unknown as { restoreQQState: () => boolean },
        'restoreQQState',
      )
      .mockReturnValue(true);

    await (
      pvt['handleGatewayMessage'] as (
        msg: Record<string, unknown>,
        onReady: () => void,
      ) => Promise<void>
    )({ op: 0, t: 'READY', s: 1, d: { session_id: 'sess-cold' } }, () => {});

    // purgeSingleScopeOrphans ran inside the restore chain and removed both
    // the single-scope orphan and this channel's unroutable user-scope key,
    // keeping the live thread-scope key.
    // 日本語
    // purgeSingleScopeOrphans は復元チェーン内で実行され、single スコープの孤立キーと、このチャネルのルーティング不能な
    // user スコープキーの両方を削除し、生きた thread スコープキーは残した。
    expect(removeSessionId).toHaveBeenCalledWith('single-era-1');
    expect(removeSessionId).toHaveBeenCalledWith('user-era-1');
    expect(removeSessionId).not.toHaveBeenCalledWith('live-1');
    expect(chp['_ready']).toBe(true);

    restoreQQSpy.mockRestore();
    ch.disconnect();
  });

  // 【補足】ウォーム再接続（coldStart=false）の READY では復元処理をスキップし、準備完了処理（finalizeReady）だけ行う。
  it('READY warm reconnect: skips restore but calls finalizeReady', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    const chp = ch as unknown as Record<string, unknown>;

    chp['ws'] = { send: vi.fn(), close: vi.fn() };
    chp['accessToken'] = 'test-token';
    chp['tokenExpiresAt'] = Date.now() + 3600_000;
    chp['coldStart'] = false;

    const restoreQQSpy = vi
      .spyOn(
        ch as unknown as { restoreQQState: () => boolean },
        'restoreQQState',
      )
      .mockReturnValue(true);
    const restoreSessionsSpy = vi
      .spyOn(
        chp['router'] as unknown as { restoreSessions: () => Promise<void> },
        'restoreSessions',
      )
      .mockResolvedValue(undefined);

    await (
      pvt['handleGatewayMessage'] as (
        msg: Record<string, unknown>,
        onReady: () => void,
      ) => Promise<void>
    )({ op: 0, t: 'READY', s: 1, d: { session_id: 'sess-warm' } }, () => {});

    expect(restoreQQSpy).not.toHaveBeenCalled();
    expect(restoreSessionsSpy).not.toHaveBeenCalled();
    expect(chp['_ready']).toBe(true);
    expect(chp['reconnectAttempts']).toBe(0);
    expect(chp['isReconnecting']).toBe(false);
    expect(chp['coldStart']).toBe(false);

    restoreQQSpy.mockRestore();
    restoreSessionsSpy.mockRestore();
    ch.disconnect();
  });
});

// ---------------------------------------------------------------------------
// Token refresh exhaustion (10 failures → reconnect)
// 日本語
// トークン更新の連続失敗（10 回失敗 → 再接続）
// 【補足】QQ API のアクセストークンは期限付きなので定期更新が必要。更新に 10 回連続で失敗したら接続をやり直す。
// ---------------------------------------------------------------------------
describe('Token refresh exhaustion', () => {
  // 【補足】scheduleTokenRefresh（トークン更新の予約）で fetchAccessToken を常に失敗させ、60 秒間隔の再試行を 10 回進めると
  // disconnect が呼ばれることを確認する。reconnectWithRetry はモックして実際の再接続はさせない。
  it('calls disconnect after 10 consecutive token refresh failures', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;

    // Set up token expiry near future so scheduleTokenRefresh fires soon
    // 有効期限を近い将来に設定し、scheduleTokenRefresh がすぐ発火するようにする
    chp['tokenExpiresAt'] = Date.now() + 20_000;
    chp['accessToken'] = 'test-token';
    chp['_reconnectId'] = 1;

    mockFetchAccessToken.mockRejectedValue(new Error('token endpoint down'));

    // Spy on disconnect to verify it's called
    // disconnect が呼ばれたことを検証するためにスパイする
    const disconnectSpy = vi.spyOn(
      ch as unknown as { disconnect: () => void },
      'disconnect',
    );

    // Spy on reconnectWithRetry
    // reconnectWithRetry をスパイする
    const reconnectSpy = vi
      .spyOn(
        ch as unknown as { reconnectWithRetry: () => Promise<void> },
        'reconnectWithRetry',
      )
      .mockResolvedValue(undefined);

    // Call scheduleTokenRefresh (private, accessed via type cast)
    // scheduleTokenRefresh を呼ぶ（private なので型キャストでアクセス）
    (chp['scheduleTokenRefresh'] as () => void).call(ch);

    // Advance past the initial delay
    // tokenExpiresAt = now + 20s
    // ttl = 20s
    // delay = min(20*0.8=16s, max(20-30=-10s, 10s)) = min(16s, 10s) = 10s
    // 日本語
    // 最初の待ち時間を経過させる:
    // tokenExpiresAt = 現在 + 20 秒、残り有効期間（ttl）= 20 秒
    // delay = min(20*0.8=16 秒, max(20-30=-10 秒, 10 秒)) = min(16 秒, 10 秒) = 10 秒
    await vi.advanceTimersByTimeAsync(10_000);

    // First fetchToken call was made and rejected
    // 最初の fetchToken 呼び出しが行われ、reject された
    expect(mockFetchAccessToken).toHaveBeenCalledTimes(1);

    // Now advance through the 10 retries (each 60s apart)
    // After each rejection, a new setTimeout(60000) fires
    // 日本語
    // ここから 10 回の再試行（60 秒間隔）を進める。
    // reject されるたびに新しい setTimeout(60000) が発火する。
    for (let i = 1; i <= 10; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
    }

    // After 10 failures (retryCount > 10), disconnect should have been called
    // 10 回失敗（retryCount > 10）した後には disconnect が呼ばれているはず
    expect(disconnectSpy).toHaveBeenCalled();

    disconnectSpy.mockRestore();
    reconnectSpy.mockRestore();
    vi.useRealTimers();
  });

  // 【補足】_reconnectId（再接続の世代番号）が変わった後に届いた古い再試行コールバックは無視される。
  // 切断・再接続をまたいで古いタイマーが新しい接続を壊さないための世代チェック。
  it('stale _reconnectId discards token refresh retry callbacks', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;

    chp['tokenExpiresAt'] = Date.now() + 20_000;
    chp['accessToken'] = 'test-token';
    const originalReconnectId = chp['_reconnectId'] as number;

    mockFetchAccessToken.mockRejectedValue(new Error('token endpoint down'));

    // Spy on disconnect
    // disconnect をスパイする
    const disconnectSpy = vi.spyOn(
      ch as unknown as { disconnect: () => void },
      'disconnect',
    );

    (chp['scheduleTokenRefresh'] as () => void).call(ch);

    // Advance to trigger first fetchToken -> reject
    // 最初の fetchToken を発火させて reject させる
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mockFetchAccessToken).toHaveBeenCalledTimes(1);

    // Change _reconnectId before the retry fires (simulate disconnect/reconnect)
    // 再試行が発火する前に _reconnectId を変える（切断/再接続を模擬）
    chp['_reconnectId'] = originalReconnectId + 1;

    // Advance 60s for the retry
    // 再試行のために 60 秒進める
    await vi.advanceTimersByTimeAsync(60_000);

    // Stale _reconnectId check fires in the .catch() handler, not in
    // fetchToken itself. fetchToken calls fetchAccessToken anyway,
    // but the .catch() returns early due to _reconnectId mismatch.
    // 日本語
    // 古い _reconnectId のチェックは fetchToken 自体ではなく .catch() ハンドラー内で行われる。
    // fetchToken はとにかく fetchAccessToken を呼ぶが、_reconnectId の不一致により .catch() が早期 return する。
    expect(mockFetchAccessToken).toHaveBeenCalledTimes(2);
    // disconnect was not called (guard returned early)
    // disconnect は呼ばれていない（ガードが早期 return した）
    expect(disconnectSpy).not.toHaveBeenCalled();

    disconnectSpy.mockRestore();
    vi.useRealTimers();
  });
});

// ---------------------------------------------------------------------------
// resolveRoute with chatTypes config fallback
// 日本語
// resolveRoute（送信先 API パスの決定）で、設定 chatTypes へのフォールバックを検証する
// 【補足】QQ ではチャット種別（c2c / group）で送信 API のパスが違う（/v2/users/... と /v2/groups/...）。
// 種別は通常、受信時に chatTypeMap に記録されるが、再起動直後などで未記録なら設定の chatTypes を参照する。
// ---------------------------------------------------------------------------
describe('resolveRoute chatTypes fallback', () => {
  // 【補足】chatTypeMap に無ければ設定 chatTypes の種別（group）でパスを決める。
  it('uses chatTypes config when chatTypeMap has no entry', async () => {
    const ch = makeChannel({
      chatTypes: { 'config-chat-id': 'group' },
    });
    const chp = ch as unknown as Record<string, unknown>;
    chp['accessToken'] = 'test-token';
    chp['tokenExpiresAt'] = Date.now() + 3600_000;

    const pvt = ch as unknown as QQChannelRaw;
    const result = await (
      pvt['resolveRoute'] as (
        chatId: string,
      ) => Promise<{ base: string; path: string } | null>
    )('config-chat-id');

    expect(result).not.toBeNull();
    expect(result!.path).toBe('/v2/groups/config-chat-id/messages');
  });

  // 【補足】両方にあるときは実際の受信で得た chatTypeMap を優先する。
  it('prefers chatTypeMap over chatTypes config', async () => {
    const ch = makeChannel({
      chatTypes: { 'dual-chat-id': 'c2c' },
    });
    const chp = ch as unknown as Record<string, unknown>;
    chp['accessToken'] = 'test-token';
    chp['tokenExpiresAt'] = Date.now() + 3600_000;
    (chp['chatTypeMap'] as Map<string, string>).set('dual-chat-id', 'group');

    const pvt = ch as unknown as QQChannelRaw;
    const result = await (
      pvt['resolveRoute'] as (
        chatId: string,
      ) => Promise<{ base: string; path: string } | null>
    )('dual-chat-id');

    expect(result).not.toBeNull();
    expect(result!.path).toBe('/v2/groups/dual-chat-id/messages');
  });

  // 【補足】どちらにも無いと送信先が決められないので「恒久的な阻止（permanent block）」を返す（再試行しても無駄なため）。
  it('reports a permanent block when neither chatTypeMap nor chatTypes has entry', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    chp['accessToken'] = 'test-token';
    chp['tokenExpiresAt'] = Date.now() + 3600_000;

    const pvt = ch as unknown as QQChannelRaw;
    const result = await (
      pvt['resolveRoute'] as (
        chatId: string,
      ) => Promise<{ base: string; path: string } | { block: string }>
    )('unknown-chat');

    // resolveRoute names the retry class beside the guard that produced it.
    // resolveRoute は、それを生んだガードの隣で再試行の分類（permanent / transient）を明示する。
    expect(result).toEqual({ block: 'permanent' });
  });

  it('reports a permanent block for a chatId the API cannot address', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    chp['accessToken'] = 'test-token';
    chp['tokenExpiresAt'] = Date.now() + 3600_000;

    const pvt = ch as unknown as QQChannelRaw;
    // A slash fails isValidChatId, so the retry can never resolve the route:
    // the invalid-chatId guard must name the permanent class, not transient.
    // 日本語
    // スラッシュは isValidChatId に通らないので、再試行してもルートは決して決まらない:
    // 不正 chatId のガードは transient ではなく permanent を名乗らなければならない。
    const result = await (
      pvt['resolveRoute'] as (
        chatId: string,
      ) => Promise<{ base: string; path: string } | { block: string }>
    )('bad/chat');

    expect(result).toEqual({ block: 'permanent' });
  });

  it('reports a transient block when the refreshed token is empty', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    chp['accessToken'] = '';
    chp['tokenExpiresAt'] = Date.now() - 1;
    mockFetchAccessToken.mockResolvedValue({
      accessToken: '',
      expiresIn: 7200,
    });

    const pvt = ch as unknown as QQChannelRaw;
    // An empty token is a recoverable token state: the guard must name the
    // transient class so a cancelled turn's stashed head is re-attempted
    // rather than dropped.
    // 日本語
    // 空のトークンは回復可能なトークン状態: ガードは transient（一時的）を名乗らなければならない。
    // そうすればキャンセルされたターンの退避済み先頭テキストが捨てられず、再送が試みられる。
    const result = await (
      pvt['resolveRoute'] as (
        chatId: string,
      ) => Promise<{ base: string; path: string } | { block: string }>
    )('group-1');

    expect(result).toEqual({ block: 'transient' });
  });
});

// ---------------------------------------------------------------------------
// extractBotOpenId
// ---------------------------------------------------------------------------
// 日本語
// extractBotOpenId: グループメッセージの mentions からボット自身（is_you=true）の OPENID を取り出す
describe('extractBotOpenId', () => {
  // 【補足】自分への @ が無ければ空文字。
  it('returns empty string when no self-mention found', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    const result = (
      pvt['extractBotOpenId'] as (
        mentions: QQGroupMessageEvent['mentions'],
        chatId?: string,
      ) => string
    )([], 'group-1');
    expect(result).toBe('');
  });

  // 【補足】OPENID 形式（16 進）でなければ空文字（不正値をプロンプトに出さない）。
  it('returns empty string for invalid botOpenId format', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    const result = (
      pvt['extractBotOpenId'] as (
        mentions: QQGroupMessageEvent['mentions'],
        chatId?: string,
      ) => string
    )([
      {
        member_openid: 'not-hex!!',
        is_you: true,
        scope: 'single' as const,
      },
    ]);
    expect(result).toBe('');
  });

  // 【補足】有効なら返すと同時に、グループごとのボット OPENID キャッシュ（botOpenIdByGroup）に保存する。
  it('returns botOpenId and saves to botOpenIdByGroup when valid', () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const pvt = ch as unknown as QQChannelRaw;
    const botOpenIdByGroup = chp['botOpenIdByGroup'] as Map<string, string>;

    const result = (
      pvt['extractBotOpenId'] as (
        mentions: QQGroupMessageEvent['mentions'],
        chatId?: string,
      ) => string
    )(
      [
        {
          member_openid: 'ABCDEF0123456789ABCDEF0123456789',
          is_you: true,
          scope: 'single' as const,
        },
      ],
      'group-openid-1',
    );

    expect(result).toBe('ABCDEF0123456789ABCDEF0123456789');
    expect(botOpenIdByGroup.get('group-openid-1')).toBe(
      'ABCDEF0123456789ABCDEF0123456789',
    );
  });

  // 【補足】member_openid と id の両方があれば member_openid を優先する。
  it('prefers member_openid over id', () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;
    const result = (
      pvt['extractBotOpenId'] as (
        mentions: QQGroupMessageEvent['mentions'],
        chatId?: string,
      ) => string
    )([
      {
        member_openid: '11111111222222223333333344444444',
        id: '99999999888888887777777766666666',
        is_you: true,
        scope: 'single' as const,
      },
    ]);
    expect(result).toBe('11111111222222223333333344444444');
  });

  // 【補足】WebSocket が異常終了（例: 4009 セッションタイムアウト）したら、RESUME せずコールドスタートで接続し直す設定にする。
  describe('WS close handler abnormal disconnect', () => {
    it('sets coldStart=true and tryResume=false on abnormal WS close (code 4009 session timeout)', () => {
      const ch = makeChannel();
      const chp = ch as unknown as Record<string, unknown>;

      chp['tryResume'] = true;
      chp['coldStart'] = false;

      // dialGateway creates the ws and registers close handler
      // dialGateway が ws を生成し、close ハンドラーを登録する
      (
        chp['dialGateway'] as (
          url: string,
          resolve: () => void,
          reject: (err: Error) => void,
        ) => void
      )('wss://gateway.test', vi.fn(), vi.fn());

      const ws = chp['ws'] as {
        emit: (event: string, ...args: unknown[]) => void;
      };
      ws.emit('close', 4009);

      expect(chp['tryResume']).toBe(false);
      expect(chp['coldStart']).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Inbound media (images and videos)
// ---------------------------------------------------------------------------
// 日本語
// 受信メディア（画像・動画・ファイル・音声）
// 【補足】QQ の添付ファイルは URL で届くので、QQChannel が fetch でダウンロードしてから Envelope.attachments に入れる。
// - 画像: base64 のインライン画像（モデルが直接見る）＋ディスク上のファイル（ツールで扱える）の 2 つを添付する。
// - 動画・ファイル: 一時ディレクトリ（TMPDIR/channel-files）に保存し、パスだけを渡す（パーミッション 0600）。
// - 本文が空なら "(image)" 等の代替テキスト（syntheticText=true）でターンを開始する。
// ここではタイマーを実時間に戻し（beforeEach で useRealTimers）、実ファイル I/O を行う。
describe('inbound media', () => {
  const IMAGE_URL = 'https://multimedia.nt.qq.com.cn/download?fileid=image';
  const VIDEO_URL = 'https://multimedia.nt.qq.com.cn/download?fileid=video';
  const FILE_URL = 'https://multimedia.nt.qq.com.cn/download?fileid=file';
  const VOICE_URL = 'https://multimedia.nt.qq.com.cn/download?fileid=voice';
  const VOICE_WAV_URL = 'https://qqbot.ugcimg.cn/download?fileid=voice-wav';

  // 【補足】DOCX（ZIP 形式、先頭が PK）、SILK（QQ の音声形式）、WAV のダミーバイト列。
  const DOCX_BYTES = Buffer.from('PK\u0003\u0004docx bytes');
  const SILK_BYTES = Buffer.from('SILK voice bytes');
  const WAV_BYTES = Buffer.from('RIFF....WAVEfmt ');

  // 【補足】各種添付ファイルのテストデータを作るヘルパー。
  function imageAttachment(filename = 'photo.png') {
    return { url: IMAGE_URL, content_type: 'image/jpeg', filename };
  }

  function videoAttachment(filename = 'clip.mp4') {
    return { url: VIDEO_URL, content_type: 'video/mp4', filename };
  }

  function fileAttachment(filename = 'report.docx') {
    return { url: FILE_URL, content_type: 'file', filename };
  }

  function voiceAttachment(voiceWavUrl?: string) {
    return {
      url: VOICE_URL,
      content_type: 'voice',
      ...(voiceWavUrl ? { voice_wav_url: voiceWavUrl } : {}),
    };
  }

  // 【補足】最初に handleInbound に渡された Envelope を返す。
  function lastEnvelope(): Envelope {
    return mockHandleInbound.mock.calls[0][0] as Envelope;
  }

  beforeEach(() => {
    vi.useRealTimers();
  });

  // 【補足】画像だけの C2C メッセージ: (image) で開始し、インライン画像とディスク上ファイルの 2 つを添付する。
  // 保存ファイルは所有者のみ読み書き可（0600）で、ターン終了（onPromptEnd）後も消されない（ツールで後から参照できるように）。
  it('runs a turn for an image-only C2C message', async () => {
    stubFetchBytes(PNG_BYTES);
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({ content: '', attachments: [imageAttachment()] }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(image)');
    expect(env.syntheticText).toBe(true);
    const attachments = env.attachments ?? [];
    expect(attachments).toHaveLength(2);
    const inline = attachments[0];
    expect(inline?.type).toBe('image');
    expect(inline?.mimeType).toBe('image/png');
    expect(inline?.fileName).toBe('photo.png');
    expect(inline?.data).toBe(PNG_BYTES.toString('base64'));
    expect(inline?.filePath).toBeUndefined();
    const onDisk = attachments[1];
    expect(onDisk?.type).toBe('file');
    expect(onDisk?.mimeType).toBe('image/png');
    expect(onDisk?.fileName).toBe('photo.png');
    expect(onDisk?.data).toBeUndefined();
    expect(onDisk?.filePath).toContain(join(suiteTmpDir, 'channel-files'));
    expect(onDisk?.filePath?.endsWith('photo.png')).toBe(true);
    await expect(readFile(onDisk!.filePath!)).resolves.toEqual(PNG_BYTES);
    const stats = await stat(onDisk!.filePath!);
    expect(stats.mode & 0o777).toBe(0o600);

    pvt['onPromptEnd'](env.chatId, 'session-1', env.messageId);

    await expect(readFile(onDisk!.filePath!)).resolves.toEqual(PNG_BYTES);
  });

  // 【補足】グループ @ でも画像だけのメッセージでターンを開始する。
  it('runs a turn for an image-only group @ message', async () => {
    stubFetchBytes(PNG_BYTES);
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@OPENID_BOT>',
        attachments: [imageAttachment()],
        mentions: [
          { member_openid: 'bot-openid', is_you: true, scope: 'single' },
        ],
      }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(image)');
    expect(env.syntheticText).toBe(true);
    expect(env.attachments).toHaveLength(2);
    expect(env.attachments?.[0]?.type).toBe('image');
    expect(env.attachments?.[0]?.data).toBe(PNG_BYTES.toString('base64'));
    expect(env.attachments?.[0]?.filePath).toBeUndefined();
    expect(env.attachments?.[1]?.type).toBe('file');
    expect(env.attachments?.[1]?.filePath).toBeDefined();
  });

  // 【補足】groupAll でも同様。
  it('runs a turn for an image-only group all-messages message', async () => {
    stubFetchBytes(PNG_BYTES);
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleGroupAll'](
      makeGroupAllEvent({
        content: '',
        attachments: [imageAttachment()],
        mentions: [{ is_you: true }],
      }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(image)');
    expect(env.syntheticText).toBe(true);
    expect(env.isMentioned).toBe(true);
    expect(env.attachments).toHaveLength(2);
    expect(env.attachments?.[0]?.type).toBe('image');
    expect(env.attachments?.[0]?.filePath).toBeUndefined();
    expect(env.attachments?.[1]?.type).toBe('file');
    expect(env.attachments?.[1]?.filePath).toBeDefined();
  });

  // 【補足】メディアだけのボット転送メッセージでは QQChannel 自身は接頭辞を付けず（alreadyPrefixed 未設定）、
  // 基盤（ChannelBase）が senderTag='bot' を見て [bot] 表示を付ける。
  it('leaves a media-only forwarded bot group message for the base attribution', async () => {
    stubFetchBytes(PNG_BYTES);
    const ch = makeChannel({ forwardBotMessages: true });
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@OPENID_BOT>',
        attachments: [imageAttachment()],
        mentions: [
          { member_openid: 'bot-openid', is_you: true, scope: 'single' },
        ],
        author: { member_openid: 'bot-1', bot: true },
      }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(image)');
    expect(env.senderTag).toBe('bot');
    // No self-prefix to keep: the base renders the [bot] attribution instead.
    // 保持すべき自前の接頭辞は無い: 代わりに基盤が [bot] の帰属表示を描画する。
    expect(env.alreadyPrefixed).toBeUndefined();
  });

  // 【補足】上と同じ検証の groupAll 版。
  it('leaves a media-only forwarded bot group-all message for the base attribution', async () => {
    stubFetchBytes(PNG_BYTES);
    const ch = makeChannel({ groupAllPolicy: 'all', forwardBotMessages: true });
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleGroupAll'](
      makeGroupAllEvent({
        content: '',
        attachments: [imageAttachment()],
        mentions: [{ is_you: true }],
        author: { member_openid: 'bot-1', bot: true },
      }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(image)');
    expect(env.senderTag).toBe('bot');
    expect(env.alreadyPrefixed).toBeUndefined();
  });

  // 【補足】上と同じ検証の C2C 版。
  it('leaves a media-only forwarded bot C2C message for the base attribution', async () => {
    stubFetchBytes(PNG_BYTES);
    const ch = makeChannel({ forwardBotMessages: true });
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({
        content: '',
        attachments: [imageAttachment()],
        author: { bot: true, user_openid: 'bot-1' },
      }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(image)');
    expect(env.senderTag).toBe('bot');
    expect(env.alreadyPrefixed).toBeUndefined();
  });

  // 【補足】メディアのダウンロードに失敗しても、ボット由来であるという印（senderTag）は失われない。
  it('keeps the forwarded-bot marker when the media download fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline');
      }),
    );
    const ch = makeChannel({ forwardBotMessages: true });
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({
        content: '',
        attachments: [imageAttachment()],
        author: { bot: true, user_openid: 'bot-1' },
      }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(User sent media but download failed)');
    expect(env.senderTag).toBe('bot');
  });

  // 【補足】画像にキャプション（本文）があれば、そのキャプションをユーザーテキストとして使う（代替テキストにしない）。
  it('keeps the caption as user text when an image is attached', async () => {
    stubFetchBytes(PNG_BYTES);
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({ content: '看看这张图', attachments: [imageAttachment()] }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('[atMention=true] [Alice]: 看看这张图');
    expect(env.syntheticText).toBeUndefined();
    expect(env.attachments).toHaveLength(2);
    expect(env.attachments?.[0]?.type).toBe('image');
    expect(env.attachments?.[0]?.data).toBe(PNG_BYTES.toString('base64'));
    expect(env.attachments?.[1]?.type).toBe('file');
  });

  // 【補足】動画は一時パスに保存し、パスで添付する。ファイル名の "../"（パストラバーサル）は除去され clip.mp4 になる。
  it('writes a video to a temp path and attaches it by path', async () => {
    stubFetchBytes(MP4_BYTES, 'video/mp4');
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({
        content: '',
        attachments: [videoAttachment('../clip.mp4')],
      }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(video)');
    expect(env.syntheticText).toBe(true);
    const attachment = env.attachments?.[0];
    expect(attachment?.type).toBe('video');
    expect(attachment?.mimeType).toBe('video/mp4');
    expect(attachment?.fileName).toBe('clip.mp4');
    expect(attachment?.data).toBeUndefined();
    expect(attachment?.filePath).toContain(join(suiteTmpDir, 'channel-files'));
    expect(attachment?.filePath?.endsWith(attachment!.fileName!)).toBe(true);
    await expect(readFile(attachment!.filePath!)).resolves.toEqual(MP4_BYTES);
    const stats = await stat(attachment!.filePath!);
    expect(stats.mode & 0o777).toBe(0o600);
  });

  // 【補足】ファイル添付はダウンロードして保存し、キャプションも残す。
  it('downloads a file attachment and keeps the caption', async () => {
    stubFetchBytes(DOCX_BYTES, 'file');
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({
        content: '请审阅这个文件',
        attachments: [fileAttachment()],
      }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('[atMention=true] [Alice]: 请审阅这个文件');
    expect(env.syntheticText).toBeUndefined();
    const attachments = env.attachments ?? [];
    // A file is delivered once, by path — never as an inline image entry.
    // ファイルはパスで 1 回だけ渡す ― インライン画像の項目としては決して渡さない。
    expect(attachments).toHaveLength(1);
    const attachment = attachments[0];
    // ChannelBase renders this entry into the prompt as
    // `User sent a file "report.docx". It has been saved to: <path>`
    // (ChannelBase.ts:7060), which is the line the agent actually sees.
    // 日本語
    // ChannelBase はこの項目をプロンプトに
    // `User sent a file "report.docx". It has been saved to: <path>` として描画する
    // （ChannelBase.ts:7060）。これがエージェントが実際に目にする行。
    expect(attachment?.type).toBe('file');
    expect(attachment?.data).toBeUndefined();
    expect(attachment?.mimeType).toBe('application/octet-stream');
    expect(attachment?.fileName).toBe('report.docx');
    expect(attachment?.filePath).toContain(join(suiteTmpDir, 'channel-files'));
    expect(attachment?.filePath?.endsWith('report.docx')).toBe(true);
    await expect(readFile(attachment!.filePath!)).resolves.toEqual(DOCX_BYTES);
    const stats = await stat(attachment!.filePath!);
    expect(stats.mode & 0o777).toBe(0o600);
  });

  // 【補足】ファイルだけの C2C メッセージは (file) という代替テキストで開始する。
  it('runs a turn for a file-only C2C message with the (file) placeholder', async () => {
    stubFetchBytes(DOCX_BYTES, 'file');
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({ content: '', attachments: [fileAttachment()] }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(file)');
    expect(env.syntheticText).toBe(true);
    expect(env.attachments).toHaveLength(1);
    expect(env.attachments?.[0]?.type).toBe('file');
    expect(env.attachments?.[0]?.filePath).toBeDefined();
  });

  // 【補足】グループ @ 版。
  it('runs a turn for a file-only group @ message with the (file) placeholder', async () => {
    stubFetchBytes(DOCX_BYTES, 'file');
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@OPENID_BOT>',
        attachments: [fileAttachment()],
        mentions: [
          { member_openid: 'bot-openid', is_you: true, scope: 'single' },
        ],
      }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(file)');
    expect(env.syntheticText).toBe(true);
    expect(env.attachments).toHaveLength(1);
    expect(env.attachments?.[0]?.type).toBe('file');
    expect(env.attachments?.[0]?.filePath).toBeDefined();
  });

  // 【補足】Content-Length がファイル上限（QQ_FILE_MAX_BYTES）を超えるものはダウンロードせずスキップし、stderr に 1 行出す。
  it('skips an over-limit file with one stderr line', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(DOCX_BYTES, {
            headers: { 'content-length': String(QQ_FILE_MAX_BYTES + 1) },
          }),
      ),
    );
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({ content: '', attachments: [fileAttachment()] }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(User sent media but download failed)');
    expect(env.attachments).toBeUndefined();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('[QQ:test-bot] skipping file attachment:'),
    );
    stderr.mockRestore();
  });

  // 【補足】画像上限は超えるがファイル上限内のファイルは保存される（種別ごとに正しい上限が使われることの確認）。
  it('keeps a file that is over the image cap under the file cap', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    // 8 MB + 1 is over the image cap and under the file cap, so the download
    // only succeeds when the file kind routes to QQ_FILE_MAX_BYTES.
    // 日本語
    // 8 MB + 1 は画像の上限を超え、ファイルの上限には収まる。だからファイル種別が QQ_FILE_MAX_BYTES に
    // 振り分けられたときだけダウンロードが成功する。
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(DOCX_BYTES, {
            headers: {
              'content-type': 'file',
              'content-length': String(QQ_IMAGE_MAX_BYTES + 1),
            },
          }),
      ),
    );
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({ content: '', attachments: [fileAttachment()] }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    const attachment = env.attachments?.[0];
    expect(attachment?.type).toBe('file');
    expect(attachment?.fileName).toBe('report.docx');
    await expect(readFile(attachment!.filePath!)).resolves.toEqual(DOCX_BYTES);
    expect(
      stderr.mock.calls.some(([line]) =>
        String(line).includes('skipping file attachment'),
      ),
    ).toBe(false);
    stderr.mockRestore();
  });

  // 【補足】送信者が付けたファイル拡張子は残す（"../" は除去）。拡張子が無い/不正（"<script>" 等）なら .bin にする。
  it('preserves the sender extension for a file and falls back to .bin', async () => {
    stubFetchBytes(DOCX_BYTES, 'file');
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({
        content: '',
        attachments: [
          fileAttachment('../report.docx'),
          fileAttachment('README'),
          fileAttachment('notes.<script>'),
        ],
      }),
    );

    await settleDispatches();
    expect(lastEnvelope().attachments?.map((a) => a.fileName)).toEqual([
      'report.docx',
      'README.bin',
      'notes.bin',
    ]);
  });

  // 【補足】音声は QQ 独自の SILK 形式で届くが、変換済み WAV の URL（voice_wav_url）があればそちらを優先して取得する
  // （WAV の方が一般的なツールで扱いやすいため）。
  it('prefers the converted WAV URL for a voice attachment', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(WAV_BYTES, { headers: { 'content-type': 'audio/wav' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({
        content: '',
        attachments: [voiceAttachment(VOICE_WAV_URL)],
      }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(voice)');
    expect(env.syntheticText).toBe(true);
    // The WAV URL is fetched, not the original SILK one.
    // 元の SILK ではなく WAV の URL を取得している。
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(VOICE_WAV_URL);
    const attachments = env.attachments ?? [];
    // A voice message is delivered once, by path — never as an inline entry.
    // 音声メッセージはパスで 1 回だけ渡す ― インラインの項目としては決して渡さない。
    expect(attachments).toHaveLength(1);
    const attachment = attachments[0];
    expect(attachment?.type).toBe('audio');
    expect(attachment?.mimeType).toBe('audio/wav');
    // QQ sends no filename, so the stem falls back to `qq_voice`.
    // QQ はファイル名を送ってこないので、ファイル名の語幹は `qq_voice` にフォールバックする。
    expect(attachment?.fileName).toBe('qq_voice.wav');
    expect(attachment?.data).toBeUndefined();
    expect(attachment?.filePath).toContain(join(suiteTmpDir, 'channel-files'));
    expect(attachment?.filePath?.endsWith('qq_voice.wav')).toBe(true);
    await expect(readFile(attachment!.filePath!)).resolves.toEqual(WAV_BYTES);
    const stats = await stat(attachment!.filePath!);
    expect(stats.mode & 0o777).toBe(0o600);
  });

  // 【補足】WAV URL が無ければ元の SILK を取得し、audio/silk として保存する。
  it('falls back to the original URL for a voice attachment without a WAV', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(SILK_BYTES, { headers: { 'content-type': 'voice' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({ content: '', attachments: [voiceAttachment()] }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(voice)');
    expect(fetchMock.mock.calls[0]?.[0]).toBe(VOICE_URL);
    const attachment = env.attachments?.[0];
    expect(attachment?.type).toBe('audio');
    expect(attachment?.mimeType).toBe('audio/silk');
    expect(attachment?.fileName).toBe('qq_voice.silk');
    await expect(readFile(attachment!.filePath!)).resolves.toEqual(SILK_BYTES);
  });

  // 【補足】音声だけの C2C メッセージは (voice) という代替テキストで開始する。
  it('runs a turn for a voice-only C2C message with the (voice) placeholder', async () => {
    stubFetchBytes(SILK_BYTES, 'voice');
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({ content: '', attachments: [voiceAttachment()] }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(voice)');
    expect(env.syntheticText).toBe(true);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    expect(env.attachments).toHaveLength(1);
    expect(env.attachments?.[0]?.type).toBe('audio');
    expect(env.attachments?.[0]?.filePath).toBeDefined();
  });

  // 【補足】グループ @ 版。
  it('runs a turn for a voice-only group @ message with the (voice) placeholder', async () => {
    stubFetchBytes(SILK_BYTES, 'voice');
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleGroup'](
      makeGroupEvent({
        content: '<@OPENID_BOT>',
        attachments: [voiceAttachment()],
        mentions: [
          { member_openid: 'bot-openid', is_you: true, scope: 'single' },
        ],
      }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(voice)');
    expect(env.syntheticText).toBe(true);
    expect(mockHandleInbound).toHaveBeenCalledTimes(1);
    expect(env.attachments).toHaveLength(1);
    expect(env.attachments?.[0]?.type).toBe('audio');
    expect(env.attachments?.[0]?.filePath).toBeDefined();
  });

  // 【補足】音声上限（QQ_VOICE_MAX_BYTES）を超えるものはスキップし、stderr に 1 行出す。
  it('skips an over-limit voice attachment with one stderr line', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(SILK_BYTES, {
            headers: { 'content-length': String(QQ_VOICE_MAX_BYTES + 1) },
          }),
      ),
    );
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({ content: '', attachments: [voiceAttachment()] }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(User sent media but download failed)');
    expect(env.attachments).toBeUndefined();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('[QQ:test-bot] skipping voice attachment:'),
    );
    stderr.mockRestore();
  });

  // 【補足】画像上限は超えるが音声上限内の音声は保存される。
  it('keeps a voice message over the image cap under the voice cap', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    // 8 MB + 1 is over the image cap and under the voice cap, so the download
    // only succeeds when the voice kind routes to QQ_VOICE_MAX_BYTES.
    // 日本語
    // 8 MB + 1 は画像の上限を超え、音声の上限には収まる。だから音声種別が QQ_VOICE_MAX_BYTES に
    // 振り分けられたときだけダウンロードが成功する。
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(SILK_BYTES, {
            headers: {
              'content-type': 'voice',
              'content-length': String(QQ_IMAGE_MAX_BYTES + 1),
            },
          }),
      ),
    );
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({ content: '', attachments: [voiceAttachment()] }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    const attachment = env.attachments?.[0];
    expect(attachment?.type).toBe('audio');
    expect(attachment?.fileName).toBe('qq_voice.silk');
    await expect(readFile(attachment!.filePath!)).resolves.toEqual(SILK_BYTES);
    expect(
      stderr.mock.calls.some(([line]) =>
        String(line).includes('skipping voice attachment'),
      ),
    ).toBe(false);
    stderr.mockRestore();
  });

  // 【補足】未対応の種類（application/octet-stream）の添付は無視し、ダウンロードもしない。本文はそのまま使う。
  it('ignores unsupported attachments and keeps the text', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({
        content: 'hello',
        attachments: [
          { url: IMAGE_URL, content_type: 'application/octet-stream' },
        ],
      }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('[atMention=true] [Alice]: hello');
    expect(env.attachments).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // 【補足】本文が空で未対応の添付しか無ければ、メッセージ自体を捨てる。
  it('drops a message with no text and only unsupported attachments', async () => {
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({
        content: '   ',
        attachments: [
          { url: IMAGE_URL, content_type: 'application/octet-stream' },
        ],
      }),
    );

    await settleDispatches();
    expect(mockHandleInbound).not.toHaveBeenCalled();
  });

  // 【補足】画像上限を超える画像はスキップし、ダウンロード失敗の代替テキストでターンを開始する。
  it('skips an over-limit attachment with one stderr line', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(PNG_BYTES, {
            headers: { 'content-length': String(QQ_IMAGE_MAX_BYTES + 1) },
          }),
      ),
    );
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({ content: '', attachments: [imageAttachment()] }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(User sent media but download failed)');
    expect(env.attachments).toBeUndefined();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('[QQ:test-bot] skipping image attachment:'),
    );
    stderr.mockRestore();
  });

  // 【補足】ダウンロードが HTTP エラー（403 等）で失敗しても、「メディアを送ったがダウンロードに失敗した」という代替テキストで
  // ターンは実行する（ユーザーへの無反応を避ける）。
  it('runs the turn with a failure placeholder when the download fails', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 403 })),
    );
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({ content: '', attachments: [imageAttachment()] }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(User sent media but download failed)');
    expect(env.syntheticText).toBe(true);
    expect(env.attachments).toBeUndefined();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('skipping image attachment: HTTP 403'),
    );
    stderr.mockRestore();
  });

  // 【補足】複数の添付のうち 1 つだけ失敗した場合、残りは添付される（1 件目 a.png が 500 エラー、2 件目 b.png は成功）。
  it('keeps the other attachments when one download fails', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        call += 1;
        return call === 1
          ? new Response('nope', { status: 500 })
          : new Response(PNG_BYTES, {
              headers: { 'content-type': 'image/png' },
            });
      }),
    );
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({
        content: '',
        attachments: [imageAttachment('a.png'), imageAttachment('b.png')],
      }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(image)');
    expect(env.attachments).toHaveLength(2);
    expect(env.attachments?.[0]?.type).toBe('image');
    expect(env.attachments?.[0]?.fileName).toBe('b.png');
    expect(env.attachments?.[1]?.type).toBe('file');
    expect(env.attachments?.[1]?.fileName).toBe('b.png');
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('skipping image attachment: HTTP 500'),
    );
    stderr.mockRestore();
  });

  // 【補足】1 メッセージあたりの添付は最大 5 件。超過分はスキップし、その旨を 1 回だけログに出す。
  it('handles at most five attachments per message and logs the excess once', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    stubFetchBytes(PNG_BYTES);
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({
        content: '',
        attachments: Array.from({ length: 6 }, (_, index) =>
          imageAttachment(`photo-${index}.png`),
        ),
      }),
    );

    await settleDispatches();
    // Five images, each contributing an inline entry and an on-disk file entry.
    // 5 枚の画像それぞれがインライン項目とディスク上ファイル項目を 1 つずつ生むので 10 件。
    expect(lastEnvelope().attachments).toHaveLength(10);
    const capLines = stderr.mock.calls.filter(([chunk]) =>
      String(chunk).includes('over the per-message limit of 5'),
    );
    expect(capLines).toHaveLength(1);
    expect(String(capLines[0]?.[0])).toContain('skipping 1 attachment(s)');
    stderr.mockRestore();
  });

  // 【補足】ディスク上の動画ファイル名の拡張子は、実際に判定した MIME から決める（名前無し→qq_video.mp4、clip.txt→clip.mp4）。
  it('names the on-disk video file from the resolved MIME', async () => {
    stubFetchBytes(MP4_BYTES, 'video/mp4');
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({
        content: '',
        attachments: [
          { url: VIDEO_URL, content_type: 'video/mp4' },
          {
            url: VIDEO_URL,
            content_type: 'video/mp4',
            filename: 'clip.txt',
          },
        ],
      }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    const attachments = env.attachments ?? [];
    expect(attachments).toHaveLength(2);
    expect(attachments[0]?.fileName).toBe('qq_video.mp4');
    expect(attachments[1]?.fileName).toBe('clip.mp4');
    await expect(readFile(attachments[0]!.filePath!)).resolves.toEqual(
      MP4_BYTES,
    );
    await expect(readFile(attachments[1]!.filePath!)).resolves.toEqual(
      MP4_BYTES,
    );
  });

  // 【補足】メディアだけかどうかはサニタイズ後の本文で判定する（"[bot]" は除去されて空になるので (image) 扱い）。
  it('uses the sanitized body to detect a media-only group message', async () => {
    stubFetchBytes(PNG_BYTES);
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleGroup'](
      makeGroupEvent({
        content: '[bot]',
        attachments: [imageAttachment()],
        mentions: [
          { member_openid: 'bot-openid', is_you: true, scope: 'single' },
        ],
      }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(image)');
    expect(env.syntheticText).toBe(true);
  });

  // 【補足】動画ファイルもターン終了後に削除されない。
  it('keeps the video file after the prompt ends', async () => {
    stubFetchBytes(MP4_BYTES, 'video/mp4');
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({ content: '', attachments: [videoAttachment()] }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    const filePath = env.attachments?.[0]?.filePath;
    expect(filePath).toBeDefined();
    await expect(readFile(filePath!)).resolves.toEqual(MP4_BYTES);

    pvt['onPromptEnd'](env.chatId, 'session-1', env.messageId);

    await expect(readFile(filePath!)).resolves.toEqual(MP4_BYTES);
  });

  // 【補足】content フィールド自体が無いメディアイベントでも、不正メッセージ扱いせず処理できる。
  it('handles a C2C media event with no content field', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    stubFetchBytes(PNG_BYTES);
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    const event = makeC2CEvent({ attachments: [imageAttachment()] });
    delete (event as { content?: string }).content;

    pvt['handleC2C'](event);

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(image)');
    expect(env.syntheticText).toBe(true);
    expect(env.attachments?.[0]?.type).toBe('image');
    expect(stderr).not.toHaveBeenCalledWith(
      expect.stringContaining('Malformed gateway message'),
    );
    stderr.mockRestore();
  });

  // 【補足】ファイル名の長さはコードポイント数ではなくバイト数で制限する（多くのファイルシステムは名前を 255 バイトまでに制限するため）。
  // '图' は UTF-8 で 3 バイト。
  it('caps the on-disk video name by bytes, not code points', async () => {
    stubFetchBytes(MP4_BYTES, 'video/mp4');
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({
        content: '',
        attachments: [videoAttachment('图'.repeat(200))],
      }),
    );

    await settleDispatches();
    const attachment = lastEnvelope().attachments?.[0];
    expect(attachment?.fileName).toBeDefined();
    expect(Buffer.byteLength(attachment!.fileName!)).toBeLessThanOrEqual(204);
    await expect(readFile(attachment!.filePath!)).resolves.toEqual(MP4_BYTES);
  });

  // 【補足】代替テキストは上限 5 件に切り詰めた後のリストから決める（6 件目の画像は捨てられるので (video)）。
  it('uses the capped list for the media placeholder', async () => {
    stubFetchBytes(MP4_BYTES, 'video/mp4');
    const ch = makeChannel();
    const pvt = ch as unknown as QQChannelRaw;

    pvt['handleC2C'](
      makeC2CEvent({
        content: '',
        attachments: [
          ...Array.from({ length: 5 }, (_, index) =>
            videoAttachment(`clip-${index}.mp4`),
          ),
          imageAttachment(),
        ],
      }),
    );

    await settleDispatches();
    const env = lastEnvelope();
    expect(env.text).toBe('(video)');
    expect(env.attachments).toHaveLength(5);
    expect(env.attachments?.every((entry) => entry.type === 'video')).toBe(
      true,
    );
  });
});

// The moderation tools are what the model calls for group management, so the
// registration path, the opt-in switch, and the recall target ring are pinned
// here rather than only in the tool-unit tests.
// 日本語
// モデレーションツール（グループ管理用に AI モデルが呼び出すツール群: メッセージ撤回、メンバー追放 等）。
// 登録経路、オプトインのスイッチ、撤回対象を記録するリングバッファは、ツール単体テストだけでなくここで固定しておく。
describe('qqbot moderation tools', () => {
  // 【補足】メッセージ撤回が可能な時間枠（2 分）。recordRecentInbound はこの時間内のメッセージを「撤回対象候補」として保持する。
  const RECALL_WINDOW_MS = 120_000;

  // 【補足】ブリッジの registerChannelTool をフックし、QQChannel が登録したツールを集めて返すヘルパー。
  function registeredTools(
    configOverrides?: Record<string, unknown>,
  ): Array<{ name: string }> {
    const registered: Array<{ name: string }> = [];
    makeChannel(configOverrides, {
      registerChannelTool: (tool: { name: string }) => registered.push(tool),
    });
    return registered;
  }

  // 【補足】既定ではツールを 1 つも登録しない（危険な操作なので明示的なオプトインが必要）。
  it('registers nothing by default', () => {
    expect(registeredTools()).toEqual([]);
  });

  // 【補足】moderationTools: true で 18 個のグループ管理ツールを登録する。
  it('registers the group-management tools when moderationTools is true', () => {
    const names = registeredTools({ moderationTools: true }).map(
      (tool) => tool.name,
    );
    expect(names).toHaveLength(18);
    expect(names[0]).toBe('qq_recall_message');
    expect(names).toContain('qq_kick_member');
    expect(names).toContain('qq_execute_join_approval_strategy');
  });

  it('registers nothing when moderationTools is false', () => {
    expect(registeredTools({ moderationTools: false })).toEqual([]);
  });

  // 【補足】"yes" のような truthy な非 boolean 値では有効にしない（厳密に true のときだけ）。
  it('registers nothing for a truthy but non-boolean value', () => {
    expect(registeredTools({ moderationTools: 'yes' })).toEqual([]);
  });

  // 【補足】ブリッジが registerChannelTool を持たない場合でも例外を投げずに登録をスキップする。
  it('skips registration on bridges without channel tool support', () => {
    expect(() => makeChannel({ moderationTools: true })).not.toThrow();
  });

  // 【補足】recentMemberMessage は送信者ごとの最新メッセージ ID を返す（「この人の直近の発言を撤回」に使う）。
  it('resolves the newest tracked message per sender', () => {
    const ch = makeChannel({ moderationTools: true });
    const raw = ch as unknown as QQChannelRaw;
    raw['recordRecentInbound']('group-1', 'alice', 'msg-1');
    raw['recordRecentInbound']('group-1', 'bob', 'msg-2');
    raw['recordRecentInbound']('group-1', 'alice', 'msg-3');

    expect(raw['recentMemberMessage']('group-1', 'alice')).toBe('msg-3');
    expect(raw['recentMemberMessage']('group-1', 'bob')).toBe('msg-2');
    expect(raw['recentMemberMessage']('group-1', 'carol')).toBeUndefined();
    expect(raw['recentMemberMessage']('group-2', 'alice')).toBeUndefined();
  });

  // 【補足】ID または送信者が無いメッセージは記録しない。
  it('ignores messages without an id or sender', () => {
    const ch = makeChannel({ moderationTools: true });
    const raw = ch as unknown as QQChannelRaw;
    raw['recordRecentInbound']('group-1', undefined, 'msg-1');
    raw['recordRecentInbound']('group-1', 'alice', '');
    expect(raw['recentMemberMessage']('group-1', 'alice')).toBeUndefined();
  });

  // 【補足】撤回時間枠を過ぎたメッセージは候補から外れる（QQ 側でも撤回できなくなるため）。
  it('drops messages past the configured recall window', () => {
    vi.useFakeTimers();
    try {
      const ch = makeChannel({
        moderationTools: true,
        moderationRecallWindowMs: RECALL_WINDOW_MS,
      });
      const raw = ch as unknown as QQChannelRaw;
      raw['recordRecentInbound']('group-1', 'alice', 'msg-old');
      vi.advanceTimersByTime(RECALL_WINDOW_MS + 1);
      expect(raw['recentMemberMessage']('group-1', 'alice')).toBeUndefined();

      raw['recordRecentInbound']('group-1', 'alice', 'msg-new');
      expect(raw['recentMemberMessage']('group-1', 'alice')).toBe('msg-new');
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】時間枠を設定しなければ時間制限なしで保持する。
  it('keeps an old message when no window is configured', () => {
    const ch = makeChannel({ moderationTools: true });
    const raw = ch as unknown as QQChannelRaw;
    raw['recordRecentInbound']('group-1', 'alice', 'msg-old');
    vi.advanceTimersByTime(10 * 60_000);
    expect(raw['recentMemberMessage']('group-1', 'alice')).toBe('msg-old');
  });

  // 【補足】moderationTools が無効なら何も記録しない（不要なメモリを使わない）。
  it('records nothing when moderationTools is false', () => {
    const ch = makeChannel();
    const raw = ch as unknown as QQChannelRaw;
    raw['recordRecentInbound']('group-1', 'alice', 'msg-1');
    const ring = (ch as unknown as { recentInbound: Map<string, unknown[]> })
      .recentInbound;
    expect(ring.size).toBe(0);
    expect(raw['recentMemberMessage']('group-1', 'alice')).toBeUndefined();
  });

  // 【補足】時間枠 0 は「メンバー指定の撤回を無効化」の意味: 何も記録せず、member_openid 指定の撤回はエラーになる。
  // ただし message_id を直接指定した撤回は QQ API（モック）経由で成功する。
  it('records nothing and rejects member targets when the window is 0', async () => {
    const tools: Array<{
      name: string;
      handler: (
        args: Record<string, unknown>,
        context: { sessionId: string },
      ) => Promise<unknown>;
    }> = [];
    const ch = makeChannel(
      { moderationTools: true, moderationRecallWindowMs: 0 },
      {
        registerChannelTool: (tool: { name: string }) =>
          tools.push(tool as never),
      },
      {
        router: {
          getTarget: () => ({
            channelName: 'test-bot',
            chatId: 'G1',
            isGroup: true,
          }),
        },
      },
    );
    const raw = ch as unknown as QQChannelRaw;
    raw['recordRecentInbound']('G1', 'alice', 'msg-1');
    const ring = (ch as unknown as { recentInbound: Map<string, unknown[]> })
      .recentInbound;
    expect(ring.size).toBe(0);

    const recall = tools.find((tool) => tool.name === 'qq_recall_message');
    const rejected = (await recall?.handler(
      { member_openid: 'alice' },
      { sessionId: 's-1' },
    )) as { text: string; isError?: boolean };
    expect(rejected.isError).toBe(true);
    expect(rejected.text).toContain('disabled');

    const internals = ch as unknown as {
      accessToken: string;
      tokenExpiresAt: number;
    };
    internals.accessToken = 'tok';
    internals.tokenExpiresAt = Date.now() + 3_600_000;
    mockRequestQQApi.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => '{}',
    });
    const recalled = await recall?.handler(
      { message_id: 'msg-1' },
      { sessionId: 's-1' },
    );
    expect(recalled).toBe('Message recalled (msg-1).');
  });

  // 【補足】不正な時間枠（整数でない 1.5 等）は警告を 1 回出し、時間制限なしにフォールバックする。
  it('warns and falls back to no time limit for an invalid window', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    let written = '';
    try {
      const ch = makeChannel({
        moderationTools: true,
        moderationRecallWindowMs: 1.5,
      });
      written = stderr.mock.calls.map((call) => String(call[0])).join('');
      const raw = ch as unknown as QQChannelRaw;
      raw['recordRecentInbound']('group-1', 'alice', 'msg-1');
      vi.advanceTimersByTime(10 * 60_000);
      expect(raw['recentMemberMessage']('group-1', 'alice')).toBe('msg-1');
    } finally {
      stderr.mockRestore();
    }
    expect(written).toContain('invalid moderationRecallWindowMs=1.5');
    expect(written.split('\n').filter(Boolean)).toHaveLength(1);
  });

  // 【補足】チャットごとのリングバッファは最大 50 件。古いものから捨てる。
  it('caps the per-chat ring at 50 entries', () => {
    const ch = makeChannel({ moderationTools: true });
    const raw = ch as unknown as QQChannelRaw;
    const ring = (
      ch as unknown as {
        recentInbound: Map<string, Array<{ messageId: string }>>;
      }
    ).recentInbound;
    for (let i = 0; i < 60; i++) {
      raw['recordRecentInbound']('group-1', 'alice', `msg-${i}`);
    }
    const entries = ring.get('group-1') ?? [];
    expect(entries).toHaveLength(50);
    expect(entries[0]?.messageId).toBe('msg-10');
    expect(entries[49]?.messageId).toBe('msg-59');
  });

  // 【補足】再送（replay）された同じメッセージ ID は重複登録しない。
  it('does not duplicate a replayed message id', () => {
    const ch = makeChannel({ moderationTools: true });
    const raw = ch as unknown as QQChannelRaw;
    const ring = (
      ch as unknown as {
        recentInbound: Map<string, Array<{ messageId: string }>>;
      }
    ).recentInbound;
    raw['recordRecentInbound']('group-1', 'alice', 'msg-1');
    raw['recordRecentInbound']('group-1', 'alice', 'msg-1');
    expect(ring.get('group-1')).toHaveLength(1);
  });

  // 【補足】再送された古い ID が「最新」に繰り上がってはいけない（誤って新しい発言ではなく古い発言を撤回対象にしないため）。
  it('keeps the first arrival order when a replayed id arrives again', () => {
    const ch = makeChannel({ moderationTools: true });
    const raw = ch as unknown as QQChannelRaw;
    raw['recordRecentInbound']('group-1', 'alice', 'msg-a');
    raw['recordRecentInbound']('group-1', 'alice', 'msg-b');
    // A replay of the older message must not become the newest entry.
    // 古いメッセージの再送が最新の項目になってはいけない。
    raw['recordRecentInbound']('group-1', 'alice', 'msg-a');

    expect(raw['recentMemberMessage']('group-1', 'alice')).toBe('msg-b');
  });

  // 【補足】再送されても受信時刻は更新されず、撤回時間枠が延長されない（実際の QQ の撤回期限は最初の送信時刻基準のため）。
  it('does not extend the recall window when a message is replayed', () => {
    const ch = makeChannel({
      moderationTools: true,
      moderationRecallWindowMs: RECALL_WINDOW_MS,
    });
    const raw = ch as unknown as QQChannelRaw;
    raw['recordRecentInbound']('group-1', 'alice', 'msg-a');
    vi.advanceTimersByTime(RECALL_WINDOW_MS - 10_000);
    raw['recordRecentInbound']('group-1', 'alice', 'msg-a');
    vi.advanceTimersByTime(15_000);

    expect(raw['recentMemberMessage']('group-1', 'alice')).toBeUndefined();
  });

  // 【補足】撤回済みメッセージはリングから消し、その人の 1 つ前のメッセージが次の撤回対象になる。
  it('drops a recalled message from the ring, leaving the older target reachable', () => {
    const ch = makeChannel({ moderationTools: true });
    const raw = ch as unknown as QQChannelRaw;
    raw['recordRecentInbound']('group-1', 'alice', 'msg-1');
    raw['recordRecentInbound']('group-1', 'alice', 'msg-2');
    expect(raw['recentMemberMessage']('group-1', 'alice')).toBe('msg-2');

    raw['dropRecentMessage']('group-1', 'msg-2');

    expect(raw['recentMemberMessage']('group-1', 'alice')).toBe('msg-1');
  });

  // 【補足】記録されていない ID の撤回では、リングは何も変わらない。
  it('leaves the ring untouched when the recalled id is not tracked', () => {
    const ch = makeChannel({ moderationTools: true });
    const raw = ch as unknown as QQChannelRaw;
    const ring = (
      ch as unknown as {
        recentInbound: Map<string, Array<{ messageId: string }>>;
      }
    ).recentInbound;
    raw['recordRecentInbound']('group-1', 'alice', 'msg-1');

    raw['dropRecentMessage']('group-1', 'msg-other');

    expect(ring.get('group-1')?.map((entry) => entry.messageId)).toEqual([
      'msg-1',
    ]);
  });

  // 【補足】撤回ツールはグループ専用なので、C2C（DM）はリングに記録しない。DM 300 件でもグループの記録が追い出されないことを確認する。
  it('keeps direct-message traffic out of the group recall ring', () => {
    const ch = makeChannel({ moderationTools: true });
    const raw = ch as unknown as QQChannelRaw;
    const ring = (ch as unknown as { recentInbound: Map<string, unknown[]> })
      .recentInbound;
    const sender = 'ABCDEF0123456789ABCDEF0123456789';

    // A real group inbound event populates the ring through its own call site.
    // 本物のグループ受信イベントが、それ自身の呼び出し箇所を通じてリングに記録する。
    raw['handleGroup'](
      makeGroupEvent({ id: 'msg-g', group_openid: 'GROUP_LIVE' }),
    );
    expect(raw['recentMemberMessage']('GROUP_LIVE', sender)).toBe('msg-g');

    // DMs are unreachable for the group-only recall tool, so they must not
    // consume the shared 256-chat ring budget (and evict GROUP_LIVE).
    // 日本語
    // DM はグループ専用の撤回ツールからは到達できないので、共有の 256 チャット分のリング容量を消費してはならない
    // （そして GROUP_LIVE を追い出してはならない）。
    for (let i = 0; i < 300; i++) {
      raw['handleC2C'](
        makeC2CEvent({
          id: `msg-c2c-${i}`,
          author: { user_openid: `user-${i}`, username: 'DM User' },
        }),
      );
    }

    expect(ring.size).toBe(1);
    expect(raw['recentMemberMessage']('GROUP_LIVE', sender)).toBe('msg-g');
  });

  // 【補足】撤回 API 呼び出しが中断（abort）などで完了しなかったときは、その対象をリングから外す。
  // 1 回目は msg-new の撤回がエラー（エラー文に message_id を含め、モデルが直接指定で再試行できるようにする）、
  // 2 回目の同じ指示では 1 つ前の msg-old が撤回対象になる。
  it('drops a recall target when the platform call never completed', async () => {
    const tools: Array<{
      name: string;
      handler: (
        args: Record<string, unknown>,
        context: { sessionId: string },
      ) => Promise<unknown>;
    }> = [];
    const ch = makeChannel(
      { moderationTools: true },
      {
        registerChannelTool: (tool: { name: string }) =>
          tools.push(tool as never),
      },
      {
        router: {
          getTarget: () => ({
            channelName: 'test-bot',
            chatId: 'G1',
            isGroup: true,
          }),
        },
      },
    );
    const raw = ch as unknown as QQChannelRaw;
    raw['recordRecentInbound']('G1', 'alice', 'msg-old');
    raw['recordRecentInbound']('G1', 'alice', 'msg-new');
    const internals = ch as unknown as {
      accessToken: string;
      tokenExpiresAt: number;
    };
    internals.accessToken = 'tok';
    internals.tokenExpiresAt = Date.now() + 3_600_000;
    mockRequestQQApi
      .mockRejectedValueOnce(new Error('The operation was aborted'))
      .mockResolvedValue({ ok: true, status: 204, text: async () => '' });

    const recall = tools.find((tool) => tool.name === 'qq_recall_message');
    const first = (await recall?.handler(
      { member_openid: 'alice' },
      { sessionId: 's-1' },
    )) as { text: string; isError?: boolean };
    expect(first.isError).toBe(true);
    expect(first.text).toContain('message_id="msg-new"');

    const second = await recall?.handler(
      { member_openid: 'alice' },
      { sessionId: 's-1' },
    );
    expect(second).toBe('Message recalled (msg-old).');
    expect(mockRequestQQApi.mock.calls[1]?.[2]).toBe(
      '/v2/groups/G1/messages/msg-old',
    );
  });

  // 【補足】requestModerationApi: モデレーション系ツールが共通で使う QQ API 呼び出しラッパー。
  // HTTP 応答を { ok, status, data } / { ok:false, status, code, message } の形に正規化する。
  describe('requestModerationApi', () => {
    // 【補足】有効なアクセストークンを設定済みのチャネルと、requestModerationApi を呼ぶ関数を返すヘルパー。
    function channelWithToken(): {
      ch: InstanceType<typeof QQChannel>;
      request: (input: Record<string, unknown>) => Promise<unknown>;
    } {
      const ch = makeChannel();
      const internals = ch as unknown as {
        accessToken: string;
        tokenExpiresAt: number;
        requestModerationApi: (
          input: Record<string, unknown>,
        ) => Promise<unknown>;
      };
      internals.accessToken = 'tok';
      internals.tokenExpiresAt = Date.now() + 3_600_000;
      return {
        ch,
        request: (input) => internals.requestModerationApi(input),
      };
    }

    // 【補足】成功時の JSON 本文は data にパースされる。また requestQQApi に (base, method, path, token, body) で渡されることを確認する。
    it('parses a JSON success body', async () => {
      mockRequestQQApi.mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ group_name: 'class' }),
      });
      const { request } = channelWithToken();
      await expect(
        request({ method: 'GET', path: '/v2/groups/g/info' }),
      ).resolves.toEqual({
        ok: true,
        status: 200,
        data: { group_name: 'class' },
      });
      expect(mockRequestQQApi).toHaveBeenCalledWith(
        'https://api.sgroup.qq.com',
        'GET',
        '/v2/groups/g/info',
        'tok',
        undefined,
      );
    });

    // 【補足】チャネル破棄（disposed）後は QQ API を呼ばずに失敗を返す（停止後に副作用のある操作をしないため）。
    it('refuses to call the platform after the channel is disposed', async () => {
      mockRequestQQApi.mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => '',
      });
      const { ch, request } = channelWithToken();
      (ch as unknown as { disposed: boolean }).disposed = true;

      await expect(
        request({ method: 'DELETE', path: '/v2/groups/g/messages/m' }),
      ).resolves.toEqual({
        ok: false,
        status: 0,
        message: 'channel disposed',
      });
      expect(mockRequestQQApi).not.toHaveBeenCalled();
    });

    // 【補足】成功で本文が空（DELETE 等）なら data は undefined。
    it('surfaces success with no body as undefined data', async () => {
      mockRequestQQApi.mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => '',
      });
      const { request } = channelWithToken();
      await expect(
        request({ method: 'DELETE', path: '/v2/groups/g/messages/m' }),
      ).resolves.toEqual({ ok: true, status: 200, data: undefined });
    });

    // 【補足】失敗時は本文の code / message（QQ プラットフォームのエラーコード・文言）を取り出す。
    it('extracts the platform code and message on failure', async () => {
      mockRequestQQApi.mockResolvedValue({
        ok: false,
        status: 403,
        text: async () =>
          JSON.stringify({ code: 11253, message: '应用无接口访问权限' }),
      });
      const { request } = channelWithToken();
      await expect(
        request({ method: 'POST', path: '/v2/groups/g/batch_remove_members' }),
      ).resolves.toEqual({
        ok: false,
        status: 403,
        code: 11253,
        message: '应用无接口访问权限',
      });
    });

    // 【補足】code の代わりに err_code があればそれを使い、message が無ければ生の本文を message にする。
    it('falls back to err_code and raw text', async () => {
      mockRequestQQApi.mockResolvedValue({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ err_code: 40061001 }),
      });
      const { request } = channelWithToken();
      await expect(
        request({ method: 'GET', path: '/v2/groups/g/info' }),
      ).resolves.toEqual({
        ok: false,
        status: 400,
        code: 40061001,
        message: '{"err_code":40061001}',
      });
    });

    // 【補足】通信自体の失敗（ソケット切断等）は status 0 とエラーメッセージで返す（例外を投げない）。
    it('reports a transport failure without a status', async () => {
      mockRequestQQApi.mockRejectedValue(new Error('socket hang up'));
      const { request } = channelWithToken();
      await expect(
        request({ method: 'GET', path: '/v2/groups/g/info' }),
      ).resolves.toEqual({
        ok: false,
        status: 0,
        message: 'socket hang up',
      });
    });
  });
});

// One bridge can serve several channels, and crash recovery replaces the
// bridge, so the tool registry must survive both: tools are tagged with the
// owning channel and re-registered whenever the bridge instance changes.
// 日本語
// 1 つのブリッジが複数のチャネルを担当しうるし、クラッシュ復旧ではブリッジ自体が置き換えられる。
// だからツール登録はその両方に耐えなければならない: ツールには所有チャネルのタグを付け、
// ブリッジのインスタンスが変わるたびに再登録する。
describe('qqbot moderation tool ownership and recovery', () => {
  // 【補足】登録される全ツールの owner が自チャネル名（test-bot）になっている。
  it('tags every registered tool with the owning channel', () => {
    const tools: Array<{ name: string; owner?: string }> = [];
    makeChannel(
      { moderationTools: true },
      {
        registerChannelTool: (tool: { name: string; owner?: string }) =>
          tools.push(tool),
      },
    );
    const names = tools.map((tool) => tool.name);
    expect(names).toHaveLength(18);
    expect(names[0]).toBe('qq_recall_message');
    expect(tools.every((tool) => tool.owner === 'test-bot')).toBe(true);
  });

  // 【補足】setBridge で新しいブリッジに替わったら、同じ 18 個のツールを再登録する。
  it('re-registers the moderation tools on a replacement bridge', () => {
    const first: string[] = [];
    const second: string[] = [];
    const ch = makeChannel(
      { moderationTools: true },
      {
        registerChannelTool: (tool: { name: string }) => first.push(tool.name),
      },
    );
    expect(first).toHaveLength(18);
    expect(first[0]).toBe('qq_recall_message');

    ch.setBridge({
      registerChannelTool: (tool: { name: string }) => second.push(tool.name),
    } as never);

    expect(second).toHaveLength(18);
    expect(second[0]).toBe('qq_recall_message');
    expect(second).toContain('qq_recall_message');
  });

  // 【補足】ツールが無効なら、ブリッジが替わっても再登録しない。
  it('does not re-register on a replacement bridge when tools are disabled', () => {
    const second: string[] = [];
    const ch = makeChannel(
      { moderationTools: false },
      {
        registerChannelTool: (tool: { name: string }) => second.push(tool.name),
      },
    );
    ch.setBridge({
      registerChannelTool: (tool: { name: string }) => second.push(tool.name),
    } as never);
    expect(second).toEqual([]);
  });

  // 【補足】セッションのルーティング先が別チャネル（other-bot）なら、このチャネルのツールとしては実行を拒否する。
  it('refuses a session that belongs to another channel', async () => {
    const tools: Array<{
      name: string;
      handler: (
        args: Record<string, unknown>,
        context: { sessionId: string },
      ) => Promise<unknown>;
    }> = [];
    makeChannel(
      { moderationTools: true },
      {
        registerChannelTool: (tool: { name: string }) =>
          tools.push(tool as never),
      },
      {
        router: {
          getTarget: () => ({
            channelName: 'other-bot',
            chatId: 'G1',
            isGroup: true,
          }),
        },
      },
    );

    const recall = tools.find((tool) => tool.name === 'qq_recall_message');
    const result = (await recall?.handler({}, { sessionId: 's-1' })) as {
      text: string;
      isError?: boolean;
    };
    expect(result.isError).toBe(true);
    expect(result.text).toContain('No QQ chat is bound');
  });

  // 【補足】sessionScope='single' でも、撤回は「現在のターンのチャット」（GROUP_B）で行う。
  // ルーターの宛先はセッションを作った GROUP_A に固定されているが、そちらを使ってはいけない（file-tools-target.test.ts と同じ不変条件）。
  it('recalls in the chat of the current turn under sessionScope single', async () => {
    const tools: Array<{
      name: string;
      handler: (
        args: Record<string, unknown>,
        context: { sessionId: string },
      ) => Promise<unknown>;
    }> = [];
    const ch = makeChannel(
      { moderationTools: true, sessionScope: 'single' },
      {
        registerChannelTool: (tool: { name: string }) =>
          tools.push(tool as never),
      },
      {
        router: {
          // Frozen at the chat that created the session: group A.
          // セッションを作成したチャット（グループ A）で固定されている。
          getTarget: () => ({
            channelName: 'test-bot',
            chatId: 'GROUP_A',
            isGroup: true,
          }),
        },
      },
    );
    const raw = ch as unknown as QQChannelRaw;
    const groupEvent = (id: string, groupOpenid: string) =>
      makeGroupEvent({
        id,
        group_openid: groupOpenid,
        author: { member_openid: 'MEMBER', username: 'Alice' },
      });
    raw['handleGroup'](groupEvent('msg-a', 'GROUP_A'));
    raw['handleGroup'](groupEvent('msg-b', 'GROUP_B'));
    // ChannelBase brackets each turn with onPromptStart(chatId, sessionId,
    // messageId); this is group B's turn, whose session is the shared one.
    // 日本語
    // ChannelBase は各ターンを onPromptStart(chatId, sessionId, messageId) で挟む。これはグループ B のターンで、
    // そのセッションは共有のもの。
    raw['onPromptStart']('GROUP_B', 's-shared', 'msg-b');

    const internals = ch as unknown as {
      accessToken: string;
      tokenExpiresAt: number;
    };
    internals.accessToken = 'tok';
    internals.tokenExpiresAt = Date.now() + 3_600_000;
    mockRequestQQApi.mockResolvedValue({
      ok: true,
      status: 204,
      text: async () => '',
    });

    const recall = tools.find((tool) => tool.name === 'qq_recall_message');
    const result = await recall?.handler(
      { member_openid: 'MEMBER' },
      { sessionId: 's-shared' },
    );

    expect(result).toBe('Message recalled (msg-b).');
    expect(mockRequestQQApi.mock.calls[0]?.[2]).toBe(
      '/v2/groups/GROUP_B/messages/msg-b',
    );
  });

  // 【補足】失敗時の応答本文が巨大で制御文字（ANSI エスケープ \u001b）を含んでも、stderr のログ行は短く切り詰められ、
  // サニタイズされる（ログ汚染・端末操作の防止）。モデルに返すエラー文にはツール名とステータスを含める。
  it('caps and sanitizes the stderr line for an unsanitized failure body', async () => {
    const tools: Array<{
      name: string;
      handler: (
        args: Record<string, unknown>,
        context: { sessionId: string },
      ) => Promise<unknown>;
    }> = [];
    const ch = makeChannel(
      { moderationTools: true },
      {
        registerChannelTool: (tool: { name: string }) =>
          tools.push(tool as never),
      },
      {
        router: {
          getTarget: () => ({
            channelName: 'test-bot',
            chatId: 'G1',
            isGroup: true,
          }),
        },
      },
    );
    const internals = ch as unknown as {
      accessToken: string;
      tokenExpiresAt: number;
    };
    internals.accessToken = 'tok';
    internals.tokenExpiresAt = Date.now() + 3_600_000;
    mockRequestQQApi.mockResolvedValue({
      ok: false,
      status: 502,
      text: async () => '<html>' + 'x'.repeat(5_000) + '\u001b[31m',
    });

    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    let written = '';
    let result: { text: string; isError?: boolean } | undefined;
    try {
      const recall = tools.find((tool) => tool.name === 'qq_recall_message');
      result = (await recall?.handler(
        { message_id: 'M1' },
        { sessionId: 's-1' },
      )) as { text: string; isError?: boolean };
      written = stderr.mock.calls.map((call) => String(call[0])).join('');
    } finally {
      stderr.mockRestore();
    }

    // The model-visible half is what the agent relays; the log half is not
    // the whole contract.
    // 日本語
    // モデルに見える側の結果はエージェントがユーザーに伝えるもの。ログ側だけが契約のすべてではない。
    expect(result?.isError).toBe(true);
    expect(result?.text).toContain('qq_recall_message');
    expect(result?.text).toContain('502');
    expect(written).toContain('qq_recall_message failed');
    expect(written.length).toBeLessThan(400);
    expect(written).not.toContain('\u001b');
  });
});

// 【補足】リングバッファ全体のチャット数の上限（256）を超えたとき、どのチャットを追い出すかの検証。
describe('qqbot recent-inbound ring bounds', () => {
  // 【補足】最初に挿入されたチャット（FIFO）ではなく、最も長く活動の無いチャット（LRU: Least Recently Used）を追い出す。
  it('evicts the least recently active chat, not the first inserted', () => {
    const ch = makeChannel({ moderationTools: true });
    const raw = ch as unknown as QQChannelRaw;
    const ring = (ch as unknown as { recentInbound: Map<string, unknown[]> })
      .recentInbound;

    vi.setSystemTime(1_000);
    raw['recordRecentInbound']('group-old', 'alice', 'msg-old');
    vi.setSystemTime(2_000);
    raw['recordRecentInbound']('group-recent', 'alice', 'msg-r1');
    for (let i = 0; i < 250; i++) {
      vi.setSystemTime(3_000 + i);
      raw['recordRecentInbound'](`group-${i}`, 'alice', `msg-${i}`);
    }
    // Touch the first-inserted chat last, so insertion order and activity
    // order disagree: FIFO would drop group-old, LRU must drop group-recent.
    // 日本語
    // 最初に挿入したチャットを最後に更新し、挿入順と活動順を食い違わせる:
    // FIFO なら group-old を捨てるが、LRU なら group-recent を捨てなければならない。
    vi.setSystemTime(5_000);
    raw['recordRecentInbound']('group-old', 'alice', 'msg-old-2');
    for (let i = 250; i < 310; i++) {
      vi.setSystemTime(6_000 + i);
      raw['recordRecentInbound'](`group-${i}`, 'alice', `msg-${i}`);
    }

    expect(ring.size).toBeLessThanOrEqual(256);
    expect(raw['recentMemberMessage']('group-recent', 'alice')).toBeUndefined();
    expect(raw['recentMemberMessage']('group-old', 'alice')).toBe('msg-old-2');
    expect(raw['recentMemberMessage']('group-309', 'alice')).toBe('msg-309');
  });
});

// 【補足】コンストラクタの第 4 引数（options）が基盤クラスにそのまま渡ることの確認。
describe('channel construction', () => {
  it('forwards optionsOverrides to the base channel', () => {
    const router = { getTarget: vi.fn() };
    const ch = makeChannel({}, {}, { router });
    expect((ch as unknown as { router: unknown }).router).toBe(router);
  });
});

// The channel-base mock above keeps the shipped implementations rather than
// mirrors, so the double cannot diverge from what production imports. Pin the
// exports to the real module — a reintroduced hand mirror reddens here instead
// of silently drifting — and keep the shipped truncation contract, which the
// channel's own surrogate handling depends on, as explicit expectations rather
// than a comparison of the double against itself.
// 日本語
// 上の channel-base のモックは手書きの複製ではなく本物の実装を使っているので、テストダブルが本番の import とずれることはない。
// エクスポートが本物のモジュールと同一であることをここで固定する（手書き複製が再導入されれば黙ってずれずにここが赤くなる）。
// また、チャネル自身のサロゲート処理が依存している切り詰めの契約は、テストダブル同士の比較ではなく明示的な期待値として持っておく。
describe('channel-base test double', () => {
  // 【補足】truncateUtf16Units は UTF-16 単位数の上限内で、コードポイント（サロゲートペア）を分断せずに切り詰める。
  it('truncateUtf16Units keeps whole code points inside the unit bound', async () => {
    const actual = await vi.importActual<
      typeof import('@qwen-code/channel-base')
    >('@qwen-code/channel-base');
    // `a𠮷b` at max 2 keeps the BMP char and drops the astral pair whole; a
    // plain `text.slice(0, max)` returns a split surrogate here. The astral
    // cases also catch an implementation that charges a surrogate pair one
    // unit.
    // 日本語
    // `a𠮷b` を上限 2 で切ると BMP 文字（a）は残り、アストラル文字（𠮷、サロゲートペア）は丸ごと落ちる。
    // 単純な `text.slice(0, max)` だとここで分断されたサロゲートが返る。
    // アストラル文字のケースは、サロゲートペアを 1 単位と数えてしまう実装も検出する。
    expect(actual.truncateUtf16Units('a𠮷b', 2)).toBe('a');
    expect(actual.truncateUtf16Units('a𠮷b', 3)).toBe('a𠮷');
    expect(actual.truncateUtf16Units('𠮷𠮷', 3)).toBe('𠮷');
    expect(actual.truncateUtf16Units('abc', 5)).toBe('abc');
    expect(actual.truncateUtf16Units('😀', 1)).toBe('');
    expect(actual.truncateUtf16Units('a😀b😀c', 5)).toBe('a😀b');
  });

  // 【補足】モックの sanitize 系エクスポートが本物の関数と同一参照（toBe）であることを確認する。
  it('sanitizer exports are the shipped implementations, not mirrors', async () => {
    const actual = await vi.importActual<
      typeof import('@qwen-code/channel-base')
    >('@qwen-code/channel-base');
    const mocked = await import('@qwen-code/channel-base');
    expect(mocked.sanitizeLogText).toBe(actual.sanitizeLogText);
    expect(mocked.sanitizeSenderName).toBe(actual.sanitizeSenderName);
    expect(mocked.sanitizePromptText).toBe(actual.sanitizePromptText);
    expect(mocked.truncateCodePoints).toBe(actual.truncateCodePoints);
    expect(mocked.truncateUtf16Units).toBe(actual.truncateUtf16Units);
  });
});

// The outbound media tools are what the model calls to hand a local file back
// to the chat, so their registration switch and chat binding are pinned here
// rather than only in the tool-unit tests.
// 日本語
// 外向きメディアツールは、モデルがローカルファイルをチャットへ送り返すときに呼ぶもの。
// そのため登録スイッチとチャットへの紐づけは、ツール単体テストだけでなくここで固定しておく。
describe('outbound media tool registration', () => {
  // 【補足】ブリッジに登録されたツールを集めるヘルパー。
  function registeredTools(
    configOverrides?: Record<string, unknown>,
  ): Array<{ name: string; owner?: string }> {
    const registered: Array<{ name: string; owner?: string }> = [];
    makeChannel(configOverrides, {
      registerChannelTool: (tool: { name: string; owner?: string }) =>
        registered.push(tool),
    });
    return registered;
  }

  // 【補足】fileTools: true で登録される 4 つの外向きメディア送信ツール。
  const OUTBOUND_TOOL_NAMES = [
    'qq_send_file',
    'qq_send_image',
    'qq_send_video',
    'qq_send_voice',
  ];

  // 【補足】登録ツールのうち外向きメディアツールの名前だけを取り出す。
  function fileToolNames(configOverrides?: Record<string, unknown>): string[] {
    return registeredTools(configOverrides)
      .map((tool) => tool.name)
      .filter((name) => OUTBOUND_TOOL_NAMES.includes(name));
  }

  // 【補足】既定では登録しない（ローカルファイルを外部へ送れる危険な機能なのでオプトイン）。
  it('registers nothing by default', () => {
    expect(fileToolNames()).toEqual([]);
  });

  it('registers the four outbound media tools when fileTools is true', () => {
    expect(fileToolNames({ fileTools: true })).toEqual(OUTBOUND_TOOL_NAMES);
  });

  // 【補足】厳密に true 以外（false や "yes"）は無効扱い。
  it('treats any value other than true as disabled', () => {
    expect(fileToolNames({ fileTools: false })).toEqual([]);
    expect(fileToolNames({ fileTools: 'yes' })).toEqual([]);
  });

  // 【補足】各ツールに所有チャネルのタグが付く。
  it('tags the tools with the owning channel', () => {
    expect(registeredTools({ fileTools: true })).toEqual(
      OUTBOUND_TOOL_NAMES.map((name) =>
        expect.objectContaining({ name, owner: 'test-bot' }),
      ),
    );
  });

  it('re-registers the media tools on a replacement bridge', () => {
    // Crash recovery replaces the bridge instance, so the adapter's setBridge
    // must re-offer the tools to the new one. Without this the tools silently
    // disappear after a recovery and no tool test notices.
    // 日本語
    // クラッシュ復旧ではブリッジのインスタンスが置き換わるので、アダプターの setBridge は新しいブリッジにツールを再提供しなければならない。
    // これが無いと復旧後にツールが黙って消え、どのツールテストも気付かない。
    const first: string[] = [];
    const ch = makeChannel(
      { fileTools: true },
      {
        registerChannelTool: (tool: { name: string }) => first.push(tool.name),
      },
    );
    expect(first.filter((name) => OUTBOUND_TOOL_NAMES.includes(name))).toEqual(
      OUTBOUND_TOOL_NAMES,
    );

    const second: string[] = [];
    ch.setBridge({
      registerChannelTool: (tool: { name: string }) => second.push(tool.name),
    } as never);

    expect(second.filter((name) => OUTBOUND_TOOL_NAMES.includes(name))).toEqual(
      OUTBOUND_TOOL_NAMES,
    );
  });

  // 【補足】無効ならブリッジが替わっても再登録しない。
  it('does not re-register the media tools on a replacement bridge when disabled', () => {
    const second: string[] = [];
    const ch = makeChannel(
      { fileTools: false },
      {
        registerChannelTool: (tool: { name: string }) => second.push(tool.name),
      },
    );
    ch.setBridge({
      registerChannelTool: (tool: { name: string }) => second.push(tool.name),
    } as never);
    expect(second.filter((name) => OUTBOUND_TOOL_NAMES.includes(name))).toEqual(
      [],
    );
  });

  // 【補足】ブリッジがツール登録に対応していなくても例外にならない。
  it('skips registration on bridges without channel tool support', () => {
    expect(() => makeChannel({ fileTools: true })).not.toThrow();
  });

  // 【補足】テスト用のツール型（file-tools-target.test.ts と同じ形）。
  type FileTool = {
    name: string;
    handler: (
      args: Record<string, unknown>,
      context: { sessionId: string },
    ) => Promise<string | { text: string; isError?: boolean }>;
  };

  // 【補足】指定のルーター（getTarget 等）でチャネルを作り、qq_send_file ツールを返すヘルパー。
  function fileToolWithRouter(router: Record<string, unknown>): FileTool {
    const registered: FileTool[] = [];
    makeChannel(
      { fileTools: true },
      { registerChannelTool: (tool: FileTool) => registered.push(tool) },
      { router: { getSessionCwd: () => '/tmp', ...router } },
    );
    const tool = registered.find((entry) => entry.name === 'qq_send_file');
    if (!tool) throw new Error('qq_send_file was not registered');
    return tool;
  }

  // 【補足】存在しないパスを渡してツールを呼ぶ。チャット紐づけを通過すれば「ファイルが存在しない」エラーになり、
  // 通過しなければ「No QQ chat is bound」エラーになるので、どちらの段階で止まったかが分かる。
  async function callTool(
    tool: FileTool,
    sessionId: string,
  ): Promise<{ text: string; isError: boolean }> {
    const result = await tool.handler(
      { path: '/definitely/not/here' },
      { sessionId },
    );
    return typeof result === 'string'
      ? { text: result, isError: false }
      : { text: result.text, isError: result.isError === true };
  }

  // 【補足】sessionScope='user'（既定）ではルーターの宛先でチャットを決め、その後パスのチェックに進む。
  it('resolves the chat from the router and then checks the path', async () => {
    const tool = fileToolWithRouter({
      getTarget: () => ({
        channelName: 'test-bot',
        chatId: 'user-chat-id',
      }),
    });

    const result = await callTool(tool, 's1');

    // Past the binding gate: the path check is what fails now.
    // 紐づけの関門は通過した: いま失敗しているのはパスのチェック。
    expect(result.text).toContain('the file does not exist');
    expect(result.text).not.toContain('No QQ chat is bound');
  });

  // 【補足】ルーターにセッションの宛先が無ければ拒否する。
  it('refuses the tool when the router has no target for the session', async () => {
    const tool = fileToolWithRouter({ getTarget: () => undefined });

    const result = await callTool(tool, 's1');

    expect(result.isError).toBe(true);
    expect(result.text).toContain('No QQ chat is bound');
  });

  // 【補足】宛先が別チャネルのものなら送らない。
  it('does not send through another channel target', async () => {
    const tool = fileToolWithRouter({
      getTarget: () => ({
        channelName: 'other-bot',
        chatId: 'other-chat-id',
      }),
    });

    const result = await callTool(tool, 's1');

    expect(result.isError).toBe(true);
    expect(result.text).toContain('No QQ chat is bound');
  });
});
