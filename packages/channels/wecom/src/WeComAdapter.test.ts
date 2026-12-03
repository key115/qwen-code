import {
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
import type {
  ChannelAgentBridge,
  ChannelConfig,
  Envelope,
} from '@qwen-code/channel-base';

// 【補足】このファイルの役割: WeComAdapter.ts の WeComChannel（channelType 'wecom'、WeCom の
// インテリジェントボット SDK を WebSocket で使う従来経路のチャネル）の単体テスト。検証範囲は広く、
// 1) 接続: SDK の認証待ち・タイムアウト、サーバーからの kick や無通信時の再接続（指数バックオフ・世代管理）
// 2) 受信: メッセージの正規化（Envelope 化）、重複排除、preflight（許可判定）、グループポリシー
// 3) 添付: メディア URL の SSRF 対策（私的/予約 IP の拒否、DNS 結果の検査）、サイズ・時間上限、
//    一時ファイルの保存とプロンプト終了時の後片付け
// 4) 送信: markdown の分割送信、[IMAGE: path] マーカーの画像アップロード、送信可能なパスの制限
// 5) ログ: 秘密情報（secret・token・aeskey など）を stderr に出さないこと
// 外部依存（@wecom/aibot-node-sdk、DNS、https、fs/promises）はすべてモックし、実通信は行わない。
// マネージド経路版のテストは managed-wecom-adapter.test.ts。
//
// 【補足】vi.hoisted() の中身は vi.mock() より前（ファイルの import 評価前）に実行される。
// vi.mock() のファクトリから参照するモック実体はここで作っておく必要がある（CLAUDE.md のテスト注意点）。
// ここで作るもの:
// - MockWSClient: SDK の WSClient の偽物。on/off/emit でイベントを手動発火でき、connect の挙動を state で制御する
// - httpsRequest: node:https の request の偽物。end() 後にマイクロタスクで応答・data・end を順に発火する
// - lookup: DNS 解決の偽物（既定は公開 IP 93.184.216.34 を返す）
// - open/readFile/writeFile: 送信画像の読み込み・受信添付の保存用 fs の偽物
// - state: 各テストが接続失敗回数や「応答が終わらない」などの異常系を切り替えるためのフラグ群
const mocks = vi.hoisted(() => {
  type MockHttpResponse = {
    statusCode: number;
    headers: Record<string, string>;
    on(
      event: string,
      handler: (value?: Buffer | Error) => void,
    ): MockHttpResponse;
    resume: ReturnType<typeof vi.fn>;
  };
  type MockHttpRequest = {
    on: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    setTimeout: ReturnType<typeof vi.fn>;
  };
  type MockHttpCall = {
    options: unknown;
    request: MockHttpRequest;
    response: MockHttpResponse;
  };
  type MockFileHandle = {
    stat: ReturnType<typeof vi.fn>;
    readFile: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };

  const instances: MockWSClient[] = [];
  const httpCalls: MockHttpCall[] = [];
  const openHandles: MockFileHandle[] = [];
  const lookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
  const decryptFile = vi.fn((buffer: Buffer, _aesKey: string) => buffer);
  const open = vi.fn(async (_path: string, _flags: string | number) => {
    const handle: MockFileHandle = {
      stat: vi.fn(async () => ({ isFile: () => true, size: 4 })),
      readFile: vi.fn(async () => Buffer.from([0x89, 0x50, 0x4e, 0x47])),
      close: vi.fn(async () => {}),
    };
    openHandles.push(handle);
    return handle;
  });
  const readFile = vi.fn(async (_path: string) =>
    Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  );
  const writeFile = vi.fn(
    async (_path: string, _data: Buffer, _options: unknown) => {},
  );
  const httpResponse = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: Buffer.from('downloaded'),
  };
  const httpsRequest = vi.fn(
    (
      _url: string,
      _options: unknown,
      callback: (response: MockHttpResponse) => void,
    ) => {
      const handlers = new Map<
        string,
        Array<(value?: Buffer | Error) => void>
      >();
      const response: MockHttpResponse = {
        statusCode: httpResponse.statusCode,
        headers: httpResponse.headers,
        on(event, handler) {
          const eventHandlers = handlers.get(event) ?? [];
          eventHandlers.push(handler);
          handlers.set(event, eventHandlers);
          return response;
        },
        resume: vi.fn(),
      };
      const emit = (event: string, value?: Buffer | Error): void => {
        for (const handler of handlers.get(event) ?? []) {
          handler(value);
        }
      };
      const request: MockHttpRequest = {
        on: vi.fn(() => request),
        end: vi.fn(() => {
          queueMicrotask(() => {
            callback(response);
            queueMicrotask(() => {
              if (state.mediaResponseErrors) {
                emit('error', new Error('response failed'));
                return;
              }
              emit('data', httpResponse.body);
              if (state.mediaResponseNeverEnds) return;
              emit('end');
            });
          });
          return request;
        }),
        destroy: vi.fn(() => request),
        setTimeout: vi.fn(() => request),
      };
      httpCalls.push({ options: _options, request, response });
      return request;
    },
  );
  // 【補足】モックの挙動を切り替えるフラグ。beforeEach で毎回既定値に戻す。
  // - autoAuthenticate: connect() 後に自動で 'authenticated' イベントを出すか
  // - connectErrorsRemaining: 残り何回 connect() を失敗させるか
  // - connectNeverSettles / connectWaitsForRelease: connect() の Promise を永遠に/解放されるまで保留するか
  // - kickAfterConnectsRemaining: 接続直後に再び kick（event.disconnected_event）を発生させる回数
  // - mediaResponseErrors / mediaResponseNeverEnds: メディアのダウンロード応答をエラーにする/終わらせない
  const state = {
    autoAuthenticate: true,
    connectErrorsRemaining: 0,
    connectNeverSettles: false,
    connectResolvers: [] as Array<() => void>,
    connectWaitsForRelease: false,
    kickAfterConnectsRemaining: 0,
    mediaResponseErrors: false,
    mediaResponseNeverEnds: false,
  };

  class MockWSClient {
    readonly options: Record<string, unknown>;
    readonly handlers = new Map<string, Array<(payload: unknown) => void>>();
    connect = vi.fn(() => {
      if (state.connectErrorsRemaining > 0) {
        state.connectErrorsRemaining -= 1;
        return Promise.reject(new Error('connect failed'));
      }
      if (state.connectNeverSettles) {
        return new Promise(() => {});
      }
      if (state.connectWaitsForRelease) {
        if (state.autoAuthenticate) {
          queueMicrotask(() => this.emit('authenticated', {}));
        }
        return new Promise<MockWSClient>((resolve) => {
          state.connectResolvers.push(() => resolve(this));
        });
      }
      if (state.autoAuthenticate) {
        queueMicrotask(() => this.emit('authenticated', {}));
      }
      if (state.kickAfterConnectsRemaining > 0) {
        state.kickAfterConnectsRemaining -= 1;
        queueMicrotask(() =>
          this.emit('event.disconnected_event', 'kicked again'),
        );
      }
      return this;
    });
    disconnect = vi.fn();
    sendMessage = vi.fn(async (_chatId: string, _message: unknown) => ({
      headers: { req_id: 'req-1' },
    }));
    uploadMedia = vi.fn(
      async (_data: Buffer, _options: { type: string; filename: string }) => ({
        media_id: 'media-1',
      }),
    );
    sendMediaMessage = vi.fn(
      async (_chatId: string, _mediaType: string, _mediaId: string) => ({
        headers: { req_id: 'media-req-1' },
      }),
    );
    downloadFile = vi.fn(async (_url: string, _aesKey?: string) => ({
      buffer: Buffer.from('downloaded'),
    }));

    constructor(options: Record<string, unknown>) {
      this.options = options;
      instances.push(this);
    }

    on(event: string, handler: (payload: unknown) => void): void {
      const handlers = this.handlers.get(event) ?? [];
      handlers.push(handler);
      this.handlers.set(event, handlers);
    }

    off(event: string, handler: (payload: unknown) => void): void {
      const handlers = this.handlers.get(event) ?? [];
      this.handlers.set(
        event,
        handlers.filter((candidate) => candidate !== handler),
      );
    }

    emit(event: string, payload: unknown): void {
      for (const handler of this.handlers.get(event) ?? []) {
        handler(payload);
      }
    }
  }

  return {
    MockWSClient,
    instances,
    httpCalls,
    openHandles,
    lookup,
    decryptFile,
    open,
    readFile,
    writeFile,
    httpResponse,
    httpsRequest,
    state,
  };
});

// 【補足】モジュール単位の差し替え。WeComAdapter.ts が import する SDK・DNS・https・fs/promises を
// 上で作った偽物に置き換える。import { WeComChannel } はこの vi.mock 指定の後に評価される
// （vitest が vi.mock をファイル先頭へ巻き上げる）。
vi.mock('@wecom/aibot-node-sdk', () => ({
  WSClient: mocks.MockWSClient,
  decryptFile: mocks.decryptFile,
}));
vi.mock('node:dns/promises', () => ({
  lookup: mocks.lookup,
}));
vi.mock('node:https', () => ({
  request: mocks.httpsRequest,
}));
vi.mock('node:fs/promises', () => ({
  open: mocks.open,
  readFile: mocks.readFile,
  writeFile: mocks.writeFile,
}));

import { WeComChannel } from './WeComAdapter.js';
import { plugin } from './index.js';

type MockWSClient = InstanceType<typeof mocks.MockWSClient>;

// 【補足】既定のチャネル設定（botId/secret 付き、DM は open、グループは disabled）を作り、
// テストごとに一部だけ上書きできるようにするヘルパー。
function makeConfig(
  overrides: Partial<ChannelConfig & Record<string, unknown>> = {},
): ChannelConfig & Record<string, unknown> {
  return {
    type: 'wecom',
    token: '',
    senderPolicy: 'open',
    allowedUsers: [],
    sessionScope: 'user',
    cwd: process.cwd(),
    groupPolicy: 'disabled',
    dmPolicy: 'open',
    groups: {},
    botId: 'bot-id',
    secret: 'bot-secret',
    ...overrides,
  };
}

// 【補足】エージェントとの橋渡し（ChannelAgentBridge）の偽物。セッション作成・prompt などは即座に成功する。
function makeBridge(): ChannelAgentBridge {
  return {
    availableCommands: [],
    on: vi.fn(),
    off: vi.fn(),
    newSession: vi.fn(async () => 'session-1'),
    loadSession: vi.fn(async (id: string) => id),
    prompt: vi.fn(async () => ''),
    cancelSession: vi.fn(async () => {}),
  } as unknown as ChannelAgentBridge;
}

// 【補足】以下はテスト用のサブクラス群。protected メソッドを上書きして、内部の処理段階を観測・制御する。
// TestWeComChannel: processInbound()（エージェントへ渡す最終段）を差し替え、正規化された Envelope を
// envelopes に貯めるだけにする。preflight 済みの呼び出しも preflightedInbound で記録する。
// sendAttributed() は出典ラベル付き送信（sendThreadMessage）をテストから呼ぶための窓口。
class TestWeComChannel extends WeComChannel {
  readonly envelopes: Envelope[] = [];
  readonly preflightedInbound = vi.fn();

  protected override async processPreflightedInbound(
    envelope: Envelope,
    process: () => Promise<void> = () => this.processInbound(envelope),
  ): Promise<void> {
    this.preflightedInbound(envelope);
    await super.processPreflightedInbound(envelope, process);
  }

  protected override async processInbound(envelope: Envelope): Promise<void> {
    this.envelopes.push(envelope);
  }

  sendAttributed(chatId: string, text: string, sourceLabel: string) {
    return this.sendThreadMessage(chatId, undefined, text, sourceLabel);
  }
}

// 【補足】プロンプト終了フック onPromptEnd() を任意のタイミングで呼べるようにする（添付の後片付けの検証用）。
class PromptEndWeComChannel extends WeComChannel {
  finishPrompt(chatId: string, sessionId: string, messageId?: string): void {
    this.onPromptEnd(chatId, sessionId, messageId);
  }
}

// 【補足】preflight（エージェントに渡す前の許可判定）が例外を投げる場合を再現する。
class FailingPreflightWeComChannel extends WeComChannel {
  readonly preflights = vi.fn(async (_envelope: Envelope) => {
    throw new Error('preflight failed');
  });

  protected override async preflightInbound(
    envelope: Envelope,
  ): Promise<boolean> {
    return this.preflights(envelope);
  }
}

// 【補足】preflight が false（拒否）を返す場合を再現する。
class RejectingPreflightWeComChannel extends WeComChannel {
  readonly preflights = vi.fn(async (_envelope: Envelope) => false);

  protected override async preflightInbound(
    envelope: Envelope,
  ): Promise<boolean> {
    return this.preflights(envelope);
  }
}

// 【補足】preflight を releasePreflights() が呼ばれるまで止めておく。preflight 中に同じメッセージが
// 再送された場合の重複排除などを検証するために使う。
class BlockingPreflightWeComChannel extends TestWeComChannel {
  readonly preflights = vi.fn();
  private readonly preflightResolvers: Array<() => void> = [];

  releasePreflights(): void {
    this.preflightResolvers.splice(0).forEach((resolve) => resolve());
  }

  protected override async preflightInbound(
    envelope: Envelope,
  ): Promise<boolean> {
    this.preflights(envelope);
    await new Promise<void>((resolve) => {
      this.preflightResolvers.push(resolve);
    });
    return super.preflightInbound(envelope);
  }
}

// 【補足】preflight 後の本処理（processInbound）が失敗する場合を再現する。
class FailingProcessWeComChannel extends WeComChannel {
  readonly processes = vi.fn(async (_envelope: Envelope) => {
    throw new Error('process failed after side effects started');
  });

  protected override async processInbound(envelope: Envelope): Promise<void> {
    return this.processes(envelope);
  }
}

// 【補足】送信者 alice のメッセージ処理だけを releaseAlice() まで止める。
// 別送信者・別セッションの処理が並行して進むケースの検証用。
class BlockingAliceProcessWeComChannel extends WeComChannel {
  private releaseAliceProcess?: () => void;
  readonly aliceBlocked = new Promise<void>((resolve) => {
    this.releaseAliceProcess = resolve;
  });

  releaseAlice(): void {
    this.releaseAliceProcess?.();
  }

  protected override async processInbound(envelope: Envelope): Promise<void> {
    if (envelope.senderId === 'alice') {
      await this.aliceBlocked;
    }
    await super.processInbound(envelope);
  }
}

// 【補足】最後に生成された SDK クライアント（再接続のたびに新しく作られる）を返す。
function lastClient(): MockWSClient {
  const client = mocks.instances.at(-1);
  if (!client) throw new Error('missing mock client');
  return client;
}

// 【補足】受信添付を保存する一時ディレクトリ（<tmpdir>/channel-files/ 配下）の一覧。後片付けの検証に使う。
function channelFileDirs(): string[] {
  const parent = join(tmpdir(), 'channel-files');
  if (!existsSync(parent)) return [];
  return readdirSync(parent).map((entry) => join(parent, entry));
}

// Capture before tests stub TMPDIR; one assertion checks the host temp root.
// TMPDIR を差し替える前の本来の一時ディレクトリを記録しておく（あるテストで実ホストの一時ルートを確認するため）。
const realTmpDir = tmpdir();
const suiteTmpDir = mkdtempSync(join(realTmpDir, 'qwen-wecom-test-'));

describe('WeComChannel', () => {
  // 【補足】スイート全体で一時ディレクトリ（TMPDIR/TMP/TEMP）をテスト専用ディレクトリに向け、
  // 添付ファイルの保存先が実環境を汚さないようにする。
  beforeAll(() => {
    vi.stubEnv('TMPDIR', suiteTmpDir);
    vi.stubEnv('TMP', suiteTmpDir);
    vi.stubEnv('TEMP', suiteTmpDir);
    // Channel event journals must not land in the developer's real ~/.qwen.
    // チャネルのイベント記録（ジャーナル）が開発者の実際の ~/.qwen に書き込まれないようにする。
    vi.stubEnv('QWEN_HOME', join(suiteTmpDir, 'qwen-home'));
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(suiteTmpDir, { recursive: true, force: true });
  });

  // 【補足】テスト間で状態が漏れないよう、モックの記録・state フラグ・HTTP 応答・DNS 結果を既定に戻し、
  // 添付保存用ディレクトリも削除する。writeFile は本物の writeFileSync に流して実ファイルを作らせる。
  beforeEach(() => {
    mocks.instances.length = 0;
    mocks.httpCalls.length = 0;
    mocks.openHandles.length = 0;
    mocks.state.autoAuthenticate = true;
    mocks.state.connectErrorsRemaining = 0;
    mocks.state.connectNeverSettles = false;
    mocks.state.connectResolvers.length = 0;
    mocks.state.connectWaitsForRelease = false;
    mocks.state.kickAfterConnectsRemaining = 0;
    mocks.state.mediaResponseErrors = false;
    mocks.state.mediaResponseNeverEnds = false;
    mocks.httpResponse.statusCode = 200;
    mocks.httpResponse.headers = {};
    mocks.httpResponse.body = Buffer.from('downloaded');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('ok')),
    );
    vi.clearAllMocks();
    mocks.decryptFile.mockImplementation((buffer: Buffer) => buffer);
    mocks.readFile.mockResolvedValue(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    mocks.writeFile.mockImplementation(
      async (path: string, data: Buffer, _options: unknown) => {
        writeFileSync(path, data);
      },
    );
    mocks.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    rmSync(join(tmpdir(), 'channel-files'), { recursive: true, force: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    rmSync(join(tmpdir(), 'channel-files'), { recursive: true, force: true });
  });

  // 【補足】sessionScope が chat_thread（チャット＋スレッド単位でセッションを共有）のとき、添付の振り分けキーは
  // 送信者が違っても同じ、チャットが違えば別になること（セッションの単位と添付の単位を一致させる）。
  it('shares attachment routing across senders in chat_thread scope', () => {
    const channel = new WeComChannel(
      'bot',
      makeConfig({ sessionScope: 'chat_thread' }),
      makeBridge(),
    );
    const routeKey = (
      channel as unknown as {
        attachmentRouteKey(
          senderId: string,
          chatId: string,
          threadId?: string,
        ): string;
      }
    ).attachmentRouteKey.bind(channel);

    expect(routeKey('alice', 'chat-1', 'topic-1')).toBe(
      routeKey('bob', 'chat-1', 'topic-1'),
    );
    expect(routeKey('alice', 'chat-1', 'topic-1')).not.toBe(
      routeKey('alice', 'chat-2', 'topic-1'),
    );
  });

  // 【補足】botId・secret が空なら生成時に例外。wsUrl を上書きする場合は暗号化された wss:// 以外を拒否する。
  it('requires botId and secret', () => {
    expect(
      () => new WeComChannel('bot', makeConfig({ botId: '' }), makeBridge()),
    ).toThrow('requires botId and secret');
    expect(
      () => new WeComChannel('bot', makeConfig({ secret: '' }), makeBridge()),
    ).toThrow('requires botId and secret');
    expect(
      () =>
        new WeComChannel(
          'bot',
          makeConfig({ wsUrl: 'ws://example.invalid/ws' }),
          makeBridge(),
        ),
    ).toThrow('requires wsUrl to use wss://');
  });

  // 【補足】能動送信（エージェント側からのメッセージ送信）に対応していること。
  it('supports proactive sends', () => {
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());

    expect(channel.supportsProactiveSend()).toBe(true);
  });

  // 【補足】SDK の WSClient に botId/secret/wsUrl が渡され connect() されること。
  // また SDK に渡すロガーが debug を出力せず、warn は URL 等の引数を落として出し、
  // error イベントの入れ子オブジェクト内の authorization や secret を [REDACTED] に置き換えることを確認する。
  // stderr への書き込みは spyOn でキャプチャしている。
  it('connects the official SDK with bot credentials', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new WeComChannel(
      'bot',
      makeConfig({ wsUrl: 'wss://example.invalid/ws' }),
      makeBridge(),
    );

    await channel.connect();

    const client = lastClient();
    expect(client.options).toMatchObject({
      botId: 'bot-id',
      secret: 'bot-secret',
      wsUrl: 'wss://example.invalid/ws',
    });
    expect(client.connect).toHaveBeenCalledTimes(1);
    const logger = client.options['logger'] as {
      debug(message: string): void;
      warn(message: string, ...args: unknown[]): void;
      error(message: string, ...args: unknown[]): void;
    };
    expect(logger).toBeDefined();

    logger.debug('body={"text":"secret","aeskey":"key"}');
    expect(stderr).not.toHaveBeenCalledWith(expect.stringContaining('secret'));

    logger.warn('No aesKey provided:', 'https://example.invalid/file');
    expect(stderr).toHaveBeenCalledWith(
      '[WeCom:bot] SDK warn: No aesKey provided:\n',
    );
    expect(stderr).not.toHaveBeenCalledWith(
      expect.stringContaining('https://example.invalid/file'),
    );

    client.emit('error', {
      config: {
        headers: { authorization: 'Bearer nested-token' },
        data: { secret: 'nested-secret' },
      },
      response: { status: 401 },
    });
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('[REDACTED]'));
    expect(stderr).not.toHaveBeenCalledWith(
      expect.stringContaining('nested-token'),
    );
    expect(stderr).not.toHaveBeenCalledWith(
      expect.stringContaining('nested-secret'),
    );
    stderr.mockRestore();
  });

  // 【補足】WebSocket の接続だけでなく 'authenticated' イベントを受けて初めて「接続完了」とすること。
  it('waits for SDK authentication before reporting connected', async () => {
    mocks.state.autoAuthenticate = false;
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());

    const connecting = channel.connect();
    const client = lastClient();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(stderr).not.toHaveBeenCalledWith(
      '[WeCom:bot] Connected via smart bot.\n',
    );

    client.emit('authenticated', {});
    await connecting;

    expect(stderr).toHaveBeenCalledWith(
      '[WeCom:bot] Connected via smart bot.\n',
    );
    stderr.mockRestore();
  });

  // 【補足】認証待ちのために一時的に登録したリスナーは接続後に外す（リーク防止）。常設の error ハンドラは 1 つ残る。
  it('removes temporary authentication listeners after connect settles', async () => {
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());

    await channel.connect();

    const client = lastClient();
    expect(client.handlers.get('authenticated')).toHaveLength(0);
    expect(client.handlers.get('error')).toHaveLength(1);
  });

  // 【補足】認証前に切断されても SDK 自身の再接続に任せて待ち続け、クライアントを破棄しないこと。
  it('keeps waiting when the SDK disconnects before authentication', async () => {
    mocks.state.autoAuthenticate = false;
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());

    const connecting = channel.connect();
    const client = lastClient();
    client.emit('disconnected', 'auth failed');

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.disconnect).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      '[WeCom:bot] WebSocket auth failed; waiting for SDK reconnect.\n',
    );

    client.emit('authenticated', {});
    await connecting;

    expect(stderr).toHaveBeenCalledWith(
      '[WeCom:bot] Connected via smart bot.\n',
    );
    stderr.mockRestore();
  });

  // 【補足】認証完了前に届いたメッセージは処理せず捨てる（ログを出す）。
  it('drops messages received before authentication completes', async () => {
    mocks.state.autoAuthenticate = false;
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());

    const connecting = channel.connect();
    const client = lastClient();
    client.emit('message.text', {
      msgid: 'msg-before-auth',
      msgtype: 'text',
      chattype: 'single',
      from: { userid: 'alice' },
      text: { content: 'hello' },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(channel.envelopes).toHaveLength(0);
    expect(stderr).toHaveBeenCalledWith(
      '[WeCom:bot] dropping message before authentication.\n',
    );

    client.emit('authenticated', {});
    await connecting;
    stderr.mockRestore();
  });

  // 【補足】接続後の一時的な WebSocket 切断では SDK の再接続を待ち、同じクライアントで送信できること。
  it('keeps the active SDK client when the websocket disconnects', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('disconnected', 'closed');
    await channel.sendMessage('chat-1', 'hello');

    expect(stderr).toHaveBeenCalledWith(
      '[WeCom:bot] WebSocket closed; waiting for SDK reconnect.\n',
    );
    expect(client.sendMessage).toHaveBeenCalledWith('chat-1', {
      msgtype: 'markdown',
      markdown: { content: 'hello' },
    });
    stderr.mockRestore();
  });

  // 【補足】切断理由がオブジェクト（code/reason/wasClean）でも、ログに読める形で出力されること。
  it('preserves structured websocket disconnect reasons in logs', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('disconnected', {
      code: 1006,
      reason: 'abnormal closure',
      wasClean: false,
    });

    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        'code=1006 reason=abnormal closure wasClean=false',
      ),
    );
    stderr.mockRestore();
  });

  // 【補足】切断理由の文字列に secret=… や token=… が含まれていてもマスクされること。
  it('redacts sensitive fields in structured websocket disconnect reasons', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('disconnected', {
      code: 1006,
      reason: 'secret=nested-secret token=token-value',
      wasClean: false,
    });

    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('[REDACTED]'));
    expect(stderr).not.toHaveBeenCalledWith(
      expect.stringContaining('nested-secret'),
    );
    expect(stderr).not.toHaveBeenCalledWith(
      expect.stringContaining('token-value'),
    );
    stderr.mockRestore();
  });

  // 【補足】WeCom サーバーが「別のクライアントが接続した」として接続を切る（kick、event.disconnected_event）と、
  // 1 秒後に古いクライアントを破棄して新しいクライアントで再接続すること。偽タイマーで時間を進めて確認する。
  it('reconnects when WeCom kicks the connection for a newer client', async () => {
    vi.useFakeTimers();
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const oldClient = lastClient();

    oldClient.emit('event.disconnected_event', {
      errcode: 45009,
      errmsg: 'another client connected',
    });

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(mocks.instances).toHaveLength(2));
    expect(oldClient.disconnect).toHaveBeenCalled();
    expect(lastClient().connect).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledWith(
      '[WeCom:bot] WebSocket errcode=45009 errmsg=another client connected; reconnecting after server kick.\n',
    );
    channel.disconnect();
    stderr.mockRestore();
  });

  // 【補足】再接続待ちの間に接続世代（disconnectGeneration）が進んだら、その再接続は放棄されること。
  // 世代番号は「古い非同期処理が新しい状態を上書きしない」ための仕組み。内部フィールドを直接書き換えて再現する。
  it('logs when kick reconnect is superseded before retrying', async () => {
    vi.useFakeTimers();
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const inspectable = channel as unknown as { disconnectGeneration: number };

    lastClient().emit('event.disconnected_event', 'kicked');
    inspectable.disconnectGeneration += 1;

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() =>
      expect(stderr).toHaveBeenCalledWith(
        '[WeCom:bot] reconnect after server kick abandoned: connection generation changed.\n',
      ),
    );
    expect(mocks.instances).toHaveLength(1);

    channel.disconnect();
    stderr.mockRestore();
  });

  // 【補足】再接続を 3 回（1 秒→2 秒→4 秒の指数バックオフ）失敗したら、諦めずに 5 分後にもう一度試みること。
  it('keeps retrying later after kick reconnect attempts are exhausted', async () => {
    vi.useFakeTimers();
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const oldClient = lastClient();
    mocks.state.connectErrorsRemaining = 3;

    oldClient.emit('event.disconnected_event', 'kicked');

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(4_000);
    await vi.waitFor(() => expect(mocks.instances).toHaveLength(4));
    expect(stderr).toHaveBeenCalledWith(
      '[WeCom:bot] reconnect after server kick gave up after 3 attempts; retrying later.\n',
    );

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(mocks.instances).toHaveLength(5));
    expect(lastClient().connect).toHaveBeenCalledTimes(1);

    channel.disconnect();
    stderr.mockRestore();
  });

  // 【補足】遅延再試行のタイマーに unref() を呼んでいること。unref したタイマーは Node.js プロセスの
  // 終了を妨げない（タイマーだけが残ってプロセスが終われなくなるのを防ぐ）。
  it('does not keep the delayed kick reconnect retry alive', () => {
    const unref = vi.fn();
    const timeout = { unref } as unknown as ReturnType<typeof setTimeout>;
    const setTimeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockReturnValue(timeout);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    const inspectable = channel as unknown as {
      kickReconnectRetry?: ReturnType<typeof setTimeout>;
      scheduleKickReconnectRetry(
        reason: unknown,
        disconnectGeneration: number,
      ): void;
    };

    inspectable.scheduleKickReconnectRetry('kicked', 0);

    expect(inspectable.kickReconnectRetry).toBe(timeout);
    expect(unref).toHaveBeenCalledTimes(1);
    setTimeoutSpy.mockRestore();
  });

  // 【補足】試行回数を使い切って遅延再試行待ちのときに新しい kick が来たら、回数をリセットしてすぐ再接続を始めること。
  it('resets exhausted kick attempts when a fresh kick cancels a delayed retry', async () => {
    vi.useFakeTimers();
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const retry = setTimeout(() => {}, 60_000);
    const reset = setTimeout(() => {}, 60_000);
    const inspectable = channel as unknown as {
      kickReconnectAttempts: number;
      kickReconnectRetry?: ReturnType<typeof setTimeout>;
      kickReconnectReset?: ReturnType<typeof setTimeout>;
    };
    inspectable.kickReconnectAttempts = 3;
    inspectable.kickReconnectRetry = retry;
    inspectable.kickReconnectReset = reset;

    lastClient().emit('event.disconnected_event', 'kicked');

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(mocks.instances).toHaveLength(2));
    expect(inspectable.kickReconnectAttempts).toBe(0);
    expect(inspectable.kickReconnectReset).not.toBe(reset);

    channel.disconnect();
  });

  // 【補足】再接続処理自体が想定外の例外で失敗しても、ログを出して長い間隔の再試行を予約すること（黙って止まらない）。
  it('schedules a long retry when kick reconnect fails unexpectedly', async () => {
    vi.useFakeTimers();
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    const inspectable = channel as unknown as {
      reconnectAfterKick(
        reason: unknown,
        reconnectReason?: string,
      ): Promise<void>;
      startKickReconnect(reason: unknown, reconnectReason?: string): void;
      kickReconnectRetry?: ReturnType<typeof setTimeout>;
    };
    inspectable.reconnectAfterKick = vi.fn(async () => {
      throw new Error('state corrupt');
    });

    inspectable.startKickReconnect('kicked', 'server kick');

    await vi.waitFor(() =>
      expect(inspectable.kickReconnectRetry).toBeDefined(),
    );
    expect(stderr).toHaveBeenCalledWith(
      '[WeCom:bot] kick-reconnect failed: state corrupt\n',
    );

    stderr.mockRestore();
  });

  // 【補足】想定外失敗後の長期再試行（15 分）が走るときは、再試行サイクル数をリセットしてから試みること。
  it('resets retry cycles for long retry after unexpected kick reconnect failure', async () => {
    vi.useFakeTimers();
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    const inspectable = channel as unknown as {
      reconnectAfterKick(
        reason: unknown,
        reconnectReason?: string,
      ): Promise<void>;
      startKickReconnect(reason: unknown, reconnectReason?: string): void;
      kickReconnectRetryCycles: number;
    };
    inspectable.kickReconnectRetryCycles = 3;
    inspectable.reconnectAfterKick = vi.fn(async () => {
      throw new Error('state corrupt');
    });

    inspectable.startKickReconnect('kicked', 'server kick');
    await vi.waitFor(() =>
      expect(stderr).toHaveBeenCalledWith(
        '[WeCom:bot] kick-reconnect failed: state corrupt\n',
      ),
    );

    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(inspectable.kickReconnectRetryCycles).toBe(0);

    stderr.mockRestore();
  });

  // 【補足】SDK 切断後のフォールバック再接続タイマーも unref() されていること。
  it('does not keep the SDK disconnect fallback reconnect alive', () => {
    const unref = vi.fn();
    const timeout = { unref } as unknown as ReturnType<typeof setTimeout>;
    const setTimeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockReturnValue(timeout);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    const client = {};
    const inspectable = channel as unknown as {
      disconnectReconnectFallback?: ReturnType<typeof setTimeout>;
      scheduleDisconnectReconnectFallback(
        reason: unknown,
        client: unknown,
        disconnectGeneration: number,
      ): void;
    };

    inspectable.scheduleDisconnectReconnectFallback('closed', client, 0);

    expect(inspectable.disconnectReconnectFallback).toBe(timeout);
    expect(unref).toHaveBeenCalledTimes(1);
    setTimeoutSpy.mockRestore();
  });

  // 【補足】切断後 30 秒経っても SDK の自動再接続が回復しない場合、アダプター側でクライアントを作り直すこと。
  it('falls back to adapter reconnect when SDK disconnect stalls', async () => {
    vi.useFakeTimers();
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const oldClient = lastClient();

    oldClient.emit('disconnected', 'closed');

    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(mocks.instances).toHaveLength(2));
    expect(oldClient.disconnect).toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      '[WeCom:bot] SDK reconnect did not recover after WebSocket closed; reconnecting adapter.\n',
    );

    channel.disconnect();
    stderr.mockRestore();
  });

  // 【補足】5 分間 SDK から何のイベントも来ない（無言で死んだ接続）場合、活動監視（watchdog）が再接続すること。
  it('reconnects when the SDK stays silent past the activity watchdog', async () => {
    vi.useFakeTimers();
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const oldClient = lastClient();

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(1_000);

    await vi.waitFor(() => expect(mocks.instances).toHaveLength(2));
    expect(oldClient.disconnect).toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      '[WeCom:bot] no SDK activity for 5 minutes; reconnecting adapter.\n',
    );

    channel.disconnect();
    stderr.mockRestore();
  });

  // 【補足】活動監視と重複排除の掃除用の setInterval が unref() されていること。
  it('does not keep the activity watchdog alive', async () => {
    const activityWatchdog = {
      unref: vi.fn(),
    } as unknown as ReturnType<typeof setInterval>;
    const dedupTimer = {
      unref: vi.fn(),
    } as unknown as ReturnType<typeof setInterval>;
    const setIntervalSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockReturnValueOnce(activityWatchdog)
      .mockReturnValueOnce(dedupTimer);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());

    await channel.connect();

    expect(activityWatchdog.unref).toHaveBeenCalledTimes(1);
    expect(dedupTimer.unref).toHaveBeenCalledTimes(1);
    channel.disconnect();
    setIntervalSpy.mockRestore();
  });

  // 【補足】古いクライアントの disconnect() が例外を投げても、ログを出して再接続を続けること。
  it('keeps kick reconnect alive when SDK disconnect throws', async () => {
    vi.useFakeTimers();
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const oldClient = lastClient();
    oldClient.disconnect.mockImplementationOnce(() => {
      throw new Error('socket already closed');
    });

    oldClient.emit('event.disconnected_event', 'kicked');

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(mocks.instances).toHaveLength(2));
    expect(stderr).toHaveBeenCalledWith(
      '[WeCom:bot] client.disconnect() threw: socket already closed\n',
    );

    channel.disconnect();
    stderr.mockRestore();
  });

  // 【補足】利用者側の disconnect() の最中に SDK が kick イベントを同期的に出しても（しかも off が無く
  // ハンドラを外せない古い SDK を想定）、再接続を始めないこと。意図的な切断を「異常切断」と誤認しないため。
  it('does not reconnect when disconnect emits a kick event', async () => {
    vi.useFakeTimers();
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const oldClient = lastClient();
    oldClient.off = undefined as unknown as MockWSClient['off'];
    oldClient.disconnect.mockImplementationOnce(() => {
      oldClient.emit('event.disconnected_event', 'kicked');
    });

    channel.disconnect();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(mocks.instances).toHaveLength(1);
  });

  // 【補足】同上で、disconnect() 中に 'disconnected' イベントが出た場合もフォールバック再接続しないこと。
  it('does not reconnect when disconnect emits a disconnected event', async () => {
    vi.useFakeTimers();
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const oldClient = lastClient();
    oldClient.off = undefined as unknown as MockWSClient['off'];
    oldClient.disconnect.mockImplementationOnce(() => {
      oldClient.emit('disconnected', 'closed');
    });

    channel.disconnect();
    await vi.advanceTimersByTimeAsync(31_000);

    expect(mocks.instances).toHaveLength(1);
  });

  // 【補足】通常切断のフォールバック再接続を始めるときも、kick 再試行サイクル数を 0 に戻すこと（別の失敗系の回数を持ち越さない）。
  it('resets exhausted kick retry cycles before SDK-disconnect fallback reconnect', async () => {
    vi.useFakeTimers();
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const inspectable = channel as unknown as {
      kickReconnectRetryCycles: number;
    };
    inspectable.kickReconnectRetryCycles = 3;

    lastClient().emit('disconnected', 'closed');

    await vi.advanceTimersByTimeAsync(30_000);
    expect(inspectable.kickReconnectRetryCycles).toBe(0);

    channel.disconnect();
  });

  // 【補足】「3 回試行 → 5 分待ち」のサイクルを 3 回使い切っても諦めず、15 分後にさらに再試行すること
  // （接続 9 回失敗させ、10 回目で成功＝クライアント 11 個目）。常駐ボットが永久に止まらないための設計。
  it('continues kick reconnect after repeated retry cycles are exhausted', async () => {
    vi.useFakeTimers();
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const inspectable = channel as unknown as {
      kickReconnectRetryCycles: number;
    };
    const oldClient = lastClient();
    mocks.state.connectErrorsRemaining = 9;

    oldClient.emit('event.disconnected_event', 'kicked');

    for (let cycle = 0; cycle < 3; cycle += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(4_000);
      await vi.waitFor(() =>
        expect(mocks.instances).toHaveLength(4 + cycle * 3),
      );
      if (cycle < 2) {
        await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      }
    }

    expect(stderr).toHaveBeenCalledWith(
      '[WeCom:bot] reconnect after server kick exhausted 3 retry cycles; next attempt in 15 minutes.\n',
    );
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(mocks.instances).toHaveLength(11));
    expect(inspectable.kickReconnectRetryCycles).toBe(0);

    channel.disconnect();
    stderr.mockRestore();
  });

  // 【補足】再接続に成功したら試行回数の予算がリセットされ、kick が何度（4 回＝上限の 3 回超）来ても毎回再接続できること。
  it('resets the kick reconnect attempt budget after a successful reconnect', async () => {
    vi.useFakeTimers();
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();

    for (let kick = 0; kick < 4; kick += 1) {
      lastClient().emit('event.disconnected_event', 'kicked');
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(mocks.instances).toHaveLength(kick + 2));
      await vi.waitFor(() =>
        expect(
          (
            channel as unknown as {
              reconnectingAfterKick: boolean;
            }
          ).reconnectingAfterKick,
        ).toBe(false),
      );
    }

    channel.disconnect();
  });

  // 【補足】再接続失敗時は 1 秒→2 秒→4 秒と待ち時間を倍にして再試行し、各失敗をログに残すこと。
  it('retries failed kick reconnect attempts with exponential backoff', async () => {
    vi.useFakeTimers();
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    mocks.state.connectErrorsRemaining = 2;

    lastClient().emit('event.disconnected_event', 'kicked');

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(4_000);
    await vi.waitFor(() => expect(mocks.instances).toHaveLength(4));
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('reconnect after server kick attempt 1 failed'),
    );
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('reconnect after server kick attempt 2 failed'),
    );
    expect(lastClient().connect).toHaveBeenCalledTimes(1);

    channel.disconnect();
    stderr.mockRestore();
  });

  // 【補足】再接続待ちの間に disconnect() されたら、再接続しないこと。
  it('stops kick reconnect when the channel disconnects mid-retry', async () => {
    vi.useFakeTimers();
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();

    lastClient().emit('event.disconnected_event', 'kicked');
    channel.disconnect();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.instances).toHaveLength(1);
  });

  // 【補足】再接続中に来た kick を「後で処理する」ための保留フラグ（pendingKickReconnect）は disconnect() で消えること。
  it('clears pending kick reconnect state on disconnect', async () => {
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    (
      channel as unknown as {
        pendingKickReconnect: boolean;
      }
    ).pendingKickReconnect = true;

    channel.disconnect();

    expect(
      (
        channel as unknown as {
          pendingKickReconnect: boolean;
        }
      ).pendingKickReconnect,
    ).toBe(false);
  });

  // 【補足】再接続中に保留された kick は、その再接続が成功したら無意味なので再実行しないこと（余計な接続し直しを防ぐ）。
  it('does not replay a pending kick after a successful reconnect', async () => {
    vi.useFakeTimers();
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();

    lastClient().emit('event.disconnected_event', 'kicked');
    (
      channel as unknown as {
        pendingKickReconnect: boolean;
      }
    ).pendingKickReconnect = true;

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(mocks.instances).toHaveLength(2));
    await vi.waitFor(() =>
      expect(
        (
          channel as unknown as {
            reconnectingAfterKick: boolean;
          }
        ).reconnectingAfterKick,
      ).toBe(false),
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.instances).toHaveLength(2);
    expect(
      (
        channel as unknown as {
          pendingKickReconnect: boolean;
        }
      ).pendingKickReconnect,
    ).toBe(false);

    channel.disconnect();
  });

  // 【補足】再接続の connect() 完了と disconnect() が競合（race）した場合、切断後に
  // 試行回数リセット用タイマーを新たに予約しないこと（切断済みのチャネルにタイマーを残さない）。
  it('does not schedule reconnect reset after disconnect races with connect success', async () => {
    vi.useFakeTimers();
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    mocks.state.connectWaitsForRelease = true;

    lastClient().emit('event.disconnected_event', 'kicked');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.instances).toHaveLength(2);

    channel.disconnect();
    mocks.state.connectResolvers.splice(0).forEach((resolve) => resolve());
    await vi.runAllTicks();

    expect(
      (
        channel as unknown as {
          kickReconnectReset?: ReturnType<typeof setTimeout>;
        }
      ).kickReconnectReset,
    ).toBeUndefined();
  });

  // 【補足】再接続直後に古い接続由来の kick が届いても、回復済みの新しいクライアントを壊さないこと。
  it('does not tear down a recovered client for a pending kick', async () => {
    vi.useFakeTimers();
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    mocks.state.kickAfterConnectsRemaining = 1;

    lastClient().emit('event.disconnected_event', 'kicked');
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(mocks.instances).toHaveLength(2));
    await vi.waitFor(() =>
      expect(
        (
          channel as unknown as {
            reconnectingAfterKick: boolean;
          }
        ).reconnectingAfterKick,
      ).toBe(false),
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.instances).toHaveLength(2);

    channel.disconnect();
  });

  // 【補足】試行を 3 回使い切った後に保留中の kick を再実行する場合は、回数をリセットしてから試みること。
  it('resets exhausted kick attempts before replaying a pending kick', async () => {
    vi.useFakeTimers();
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    mocks.state.connectErrorsRemaining = 3;

    lastClient().emit('event.disconnected_event', 'kicked');
    (
      channel as unknown as {
        pendingKickReconnect: boolean;
      }
    ).pendingKickReconnect = true;

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(4_000);
    await vi.waitFor(() => expect(mocks.instances).toHaveLength(4));

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(mocks.instances).toHaveLength(5));

    channel.disconnect();
  });

  // 【補足】kick による再接続では、処理中プロンプトの添付ファイルや重複排除の記録などアダプターの状態を消さないこと。
  // 具体的には: 1) ファイル付きメッセージを受信し prompt を保留状態にする 2) kick → 再接続
  // 3) 添付ファイルが残っていること、4) 新クライアントで同じ msgid が再送されても重複として無視されること。
  it('does not clear adapter state when reconnecting after a kick', async () => {
    vi.useFakeTimers();
    const bridge = makeBridge();
    (bridge.prompt as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise<string>(() => {}),
    );
    const channel = new WeComChannel('bot', makeConfig(), bridge);
    await channel.connect();
    const oldClient = lastClient();

    oldClient.emit('message.file', {
      msgid: 'msg-kick-preserve',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'report.txt',
      },
    });

    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(1));
    const prompt = (bridge.prompt as ReturnType<typeof vi.fn>).mock
      .calls[0][1] as string;
    const filePath = prompt.match(/saved to: (.*report\.txt)/)?.[1];
    expect(filePath).toBeDefined();

    oldClient.emit('event.disconnected_event', {
      errcode: 45009,
      errmsg: 'another client connected',
    });
    expect(oldClient.disconnect).toHaveBeenCalled();
    expect(existsSync(filePath!)).toBe(true);

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(mocks.instances).toHaveLength(2));
    const newClient = lastClient();
    newClient.emit('message.file', {
      msgid: 'msg-kick-preserve',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'report.txt',
      },
    });

    await Promise.resolve();
    expect(bridge.prompt).toHaveBeenCalledTimes(1);
    expect(existsSync(filePath!)).toBe(true);
    channel.disconnect();
  });

  // 【補足】認証待ち中に kick されたら、30 秒のタイムアウトを待たずにすぐ connect() を失敗させること。
  it('fails a pending authentication promptly when the connection is kicked', async () => {
    mocks.state.autoAuthenticate = false;
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());

    const connecting = channel.connect();
    const client = lastClient();
    client.emit('event.disconnected_event', {
      errcode: 45009,
      errmsg: 'another client connected',
    });

    await expect(connecting).rejects.toThrow('kicked');
    expect(client.disconnect).toHaveBeenCalled();
  });

  // 【補足】認証待ち中に SDK の error が来たら、すぐ connect() を失敗させること。
  it('fails pending authentication promptly on SDK errors', async () => {
    mocks.state.autoAuthenticate = false;
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());

    const connecting = channel.connect();
    lastClient().emit('error', new Error('auth failed'));

    await expect(connecting).rejects.toThrow(
      'WeCom authentication failed: Error: auth failed',
    );
    stderr.mockRestore();
  });

  // 【補足】30 秒以内に認証されなければタイムアウトで失敗すること。
  it('fails pending authentication when the timeout elapses', async () => {
    vi.useFakeTimers();
    mocks.state.autoAuthenticate = false;
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());

    const connecting = channel.connect();
    const rejection = expect(connecting).rejects.toThrow(
      'WeCom authentication timed out.',
    );
    await vi.advanceTimersByTimeAsync(30_000);

    await rejection;
  });

  // 【補足】SDK の connect() 自体が返ってこない場合でもタイムアウトは働き、クライアントを破棄すること。
  it('fails authentication timeout even when SDK connect hangs', async () => {
    vi.useFakeTimers();
    mocks.state.autoAuthenticate = false;
    mocks.state.connectNeverSettles = true;
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());

    const connecting = channel.connect();
    const rejection = expect(connecting).rejects.toThrow(
      'WeCom authentication timed out.',
    );
    await vi.advanceTimersByTimeAsync(30_000);

    await rejection;
    expect(lastClient().disconnect).toHaveBeenCalled();
  });

  // 【補足】認証イベントは来たのに connect() の Promise が完了しない場合も、別メッセージのタイムアウトで失敗すること。
  it('fails when SDK authenticates but connect never settles', async () => {
    vi.useFakeTimers();
    mocks.state.autoAuthenticate = false;
    mocks.state.connectNeverSettles = true;
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());

    const connecting = channel.connect();
    const client = lastClient();
    let settled: string | undefined;
    connecting.then(
      () => {
        settled = 'resolved';
      },
      (err: unknown) => {
        settled = err instanceof Error ? err.message : String(err);
      },
    );

    client.emit('authenticated', {});
    await vi.advanceTimersByTimeAsync(30_000);
    await Promise.resolve();

    expect(settled).toBe('WeCom SDK connect timed out.');
    expect(client.disconnect).toHaveBeenCalled();
  });

  // 【補足】disconnect() 後は SDK のイベントハンドラがすべて外れ、後から届いたメッセージを処理しないこと。
  it('removes SDK event handlers on disconnect', async () => {
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    channel.disconnect();
    client.emit('message.text', {
      msgid: 'msg-after-disconnect',
      msgtype: 'text',
      chattype: 'single',
      from: { userid: 'alice' },
      text: { content: 'hello' },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(channel.envelopes).toHaveLength(0);
    expect(client.handlers.get('message.text')).toHaveLength(0);
    expect(client.handlers.get('message.image')).toHaveLength(0);
    expect(client.handlers.get('error')).toHaveLength(0);
    expect(client.handlers.get('disconnected')).toHaveLength(0);
    expect(client.handlers.get('event.disconnected_event')).toHaveLength(0);
  });

  // 【補足】未接続で送信しようとするとエラーになること。
  it('rejects sends when no SDK client is active', async () => {
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());

    await expect(channel.sendMessage('chat-1', 'hello')).rejects.toThrow(
      '[WeCom:bot] No active SDK client, cannot send.',
    );
  });

  // 【補足】空白だけのテキストは送信せず（API を呼ばず）、ログだけ残すこと。
  it('logs when sendMessage produces an empty payload', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    await channel.sendMessage('chat-1', '   ');

    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(client.uploadMedia).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      '[WeCom:bot] sendMessage produced empty payload for chatId=chat-1.\n',
    );
    stderr.mockRestore();
  });

  // 【補足】SDK から届いた 1 対 1 のテキストメッセージが、ChannelBase 共通の Envelope（送信者・チャット ID・
  // 本文・メッセージ ID・グループか・メンションされたか等）に正しく変換されること。DM は常に isMentioned=true 扱い。
  it('normalizes text messages into envelopes', async () => {
    const channel = new TestWeComChannel(
      'bot',
      makeConfig({ groupPolicy: 'open', groups: { '*': {} } }),
      makeBridge(),
    );
    await channel.connect();

    lastClient().emit('message.text', {
      msgid: 'msg-1',
      msgtype: 'text',
      chattype: 'single',
      from: { userid: 'alice' },
      text: { content: 'hello' },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    const envelope = channel.envelopes[0]!;
    expect(envelope).toMatchObject({
      channelName: 'bot',
      senderId: 'alice',
      senderName: 'alice',
      chatId: 'alice',
      text: 'hello',
      messageId: 'msg-1',
      isGroup: false,
      isMentioned: true,
      isReplyToBot: false,
    });
  });

  // 【補足】構造を解釈できないペイロード（undefined など）は処理せずログだけ出すこと（例外で落ちない）。
  it('logs malformed message payloads without processing them', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();

    lastClient().emit('message.text', undefined);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(channel.envelopes).toHaveLength(0);
    expect(stderr).toHaveBeenCalledWith(
      '[WeCom:bot] dropping message with unrecognized payload structure.\n',
    );
    stderr.mockRestore();
  });

  // 【補足】さまざまなメッセージ種別の正規化をまとめて確認する。
  // - mixed（テキスト＋音声＋画像の混在）: テキストと音声の文字起こしを改行で連結し、引用（quote）は referencedText に、
  //   画像はダウンロード・aeskey で復号して base64 の画像添付にする（同じ画像 URL は 1 回だけ取得）
  // - file: aeskey で復号し、ファイル名 '../report.pdf' のパス部分を除去して 'report.pdf' として一時ファイルに保存
  it('normalizes group, voice, mixed, quote, and file messages', async () => {
    const channel = new TestWeComChannel(
      'bot',
      makeConfig({
        groupPolicy: 'open',
        groups: { '*': {} },
      }),
      makeBridge(),
    );
    await channel.connect();
    const client = lastClient();
    mocks.httpResponse.body = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

    client.emit('message.mixed', {
      msgid: 'msg-2',
      msgtype: 'mixed',
      chattype: 'group',
      chatid: 'group-1',
      from: { userid: 'bob', name: 'Bob' },
      mixed: {
        msg_item: [
          { msgtype: 'text', text: { content: '@bot inspect this' } },
          { msgtype: 'voice', voice: { content: 'voice transcript' } },
          {
            msgtype: 'image',
            image: { url: 'https://example.invalid/image', aeskey: 'k1' },
          },
        ],
      },
      image: { url: 'https://example.invalid/image', aeskey: 'k1' },
      quote: {
        msgtype: 'voice',
        voice: { content: 'previous voice text' },
      },
    });

    client.emit('message.file', {
      msgid: 'msg-3',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'carol' },
      file: {
        url: 'https://example.invalid/file',
        aeskey: 'k2',
        filename: '../report.pdf',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(2));
    expect(mocks.httpsRequest).toHaveBeenCalledWith(
      'https://example.invalid/image',
      expect.objectContaining({ method: 'GET' }),
      expect.any(Function),
    );
    expect(mocks.httpsRequest).toHaveBeenCalledWith(
      'https://example.invalid/file',
      expect.objectContaining({ method: 'GET' }),
      expect.any(Function),
    );
    expect(mocks.httpsRequest).toHaveBeenCalledTimes(2);
    expect(mocks.decryptFile).toHaveBeenCalledWith(expect.any(Buffer), 'k1');
    expect(mocks.decryptFile).toHaveBeenCalledWith(expect.any(Buffer), 'k2');
    const mixed = channel.envelopes[0]!;
    expect(mixed.chatId).toBe('group-1');
    expect(mixed.isGroup).toBe(true);
    expect(mixed.isMentioned).toBe(true);
    expect(mixed.text).toBe('@bot inspect this\nvoice transcript');
    expect(mixed.referencedText).toBe('previous voice text');
    expect(mixed.attachments?.[0]).toMatchObject({
      type: 'image',
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
      mimeType: 'image/png',
    });

    const file = channel.envelopes[1]!;
    expect(file.text).toBe('(file: report.pdf)');
    expect(file.attachments?.[0]?.type).toBe('file');
    expect(file.attachments?.[0]?.fileName).toBe('report.pdf');
    expect(file.attachments?.[0]?.filePath).toContain('report.pdf');
  });

  // 【補足】日本語/中国語などの Unicode ファイル名がそのまま保たれ、複数ファイルが別パスに保存される（上書きされない）こと。
  it('preserves distinct unicode inbound filenames', async () => {
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.mixed', {
      msgid: 'msg-unicode-files',
      msgtype: 'mixed',
      chattype: 'single',
      from: { userid: 'alice' },
      mixed: {
        msg_item: [
          {
            msgtype: 'file',
            file: {
              url: 'https://example.invalid/report',
              filename: '報告.pdf',
            },
          },
          {
            msgtype: 'file',
            file: {
              url: 'https://example.invalid/photo',
              filename: '写真.pdf',
            },
          },
        ],
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    const attachments = channel.envelopes[0]?.attachments ?? [];
    expect(attachments.map((attachment) => attachment.fileName)).toEqual([
      '報告.pdf',
      '写真.pdf',
    ]);
    expect(
      new Set(attachments.map((attachment) => attachment.filePath)).size,
    ).toBe(2);
  });

  // 【補足】グループでボット自身の発言を引用して返信した場合、メンションが無くても isReplyToBot/isMentioned を true にし、
  // 引用元の本文を referencedText に入れること。
  it('normalizes replies to the bot in group callbacks', async () => {
    const channel = new TestWeComChannel(
      'bot',
      makeConfig({
        groupPolicy: 'open',
        groups: { '*': {} },
      }),
      makeBridge(),
    );
    await channel.connect();

    lastClient().emit('message.text', {
      msgid: 'msg-reply',
      msgtype: 'text',
      chattype: 'group',
      chatid: 'group-1',
      from: { userid: 'alice' },
      text: { content: 'follow up' },
      quote: {
        msgtype: 'text',
        from: { userid: 'bot-id' },
        text: { content: 'bot response' },
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]).toMatchObject({
      isGroup: true,
      isMentioned: true,
      isReplyToBot: true,
      referencedText: 'bot response',
    });
  });

  // 【補足】ダウンロード応答の Content-Disposition に '../secret.png' のようなパスが含まれても、ファイル名だけに無害化すること
  // （パストラバーサル対策）。画像のみのメッセージは本文が自動生成（syntheticText=true）になる。
  it('sanitizes downloaded image filenames before adding attachments', async () => {
    mocks.httpResponse.headers = {
      'content-disposition': 'attachment; filename="../secret.png"',
    };
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-image-filename',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: { url: 'https://example.invalid/image', aeskey: 'k1' },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments?.[0]?.fileName).toBe('secret.png');
    expect(channel.envelopes[0]?.syntheticText).toBe(true);
  });

  // 【補足】本文が「ユーザーが書いたもの」か「システムが補った合成テキスト（syntheticText）」かの判定。
  // 音声の文字起こしや mixed 内のテキストはユーザーの文として扱い（スラッシュコマンドとしても解釈されうる）、
  // 文字起こしが無い音声や画像だけの mixed は '(voice)' や空文字の合成テキストとしてメディア扱いにする。
  it.each([
    {
      label: 'a transcribed voice message carries user-authored text',
      event: 'message.voice',
      payload: {
        msgtype: 'voice',
        voice: { content: 'please look at the build' },
      },
      text: 'please look at the build',
      synthetic: undefined,
    },
    {
      label: 'a slash-prefixed transcript is preserved',
      event: 'message.voice',
      payload: {
        msgtype: 'voice',
        voice: { content: '/review please look at the build' },
      },
      text: '/review please look at the build',
      synthetic: undefined,
    },
    {
      label: 'an untranscribed voice message runs as media',
      event: 'message.voice',
      payload: { msgtype: 'voice', voice: {} },
      text: '(voice)',
      synthetic: true,
    },
    {
      label: 'a mixed message carries user-authored text',
      event: 'message.mixed',
      payload: {
        msgtype: 'mixed',
        mixed: {
          msg_item: [
            { msgtype: 'text', text: { content: 'inspect this' } },
            { msgtype: 'image', image: {} },
          ],
        },
      },
      text: 'inspect this',
      synthetic: undefined,
    },
    {
      label: 'a mixed message with no text runs as media',
      event: 'message.mixed',
      payload: {
        msgtype: 'mixed',
        mixed: { msg_item: [{ msgtype: 'image', image: {} }] },
      },
      text: '',
      synthetic: true,
    },
  ])('$label', async ({ event, payload, text, synthetic }) => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();

    lastClient().emit(event, {
      msgid: `msg-${event}`,
      chattype: 'single',
      from: { userid: 'alice' },
      ...payload,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.text).toBe(text);
    expect(channel.envelopes[0]?.syntheticText).toBe(synthetic);
  });

  // 【補足】環境変数 QWEN_CHANNEL_DEBUG_PAYLOAD にチャネル名を指定したときだけ受信ペイロードをログに出し、
  // その際も secret・token・response_url・url・aeskey を [redacted] に置き換えること。
  // 環境変数は finally で必ず元に戻す（他のテストへの影響を防ぐ）。
  it('logs sanitized payloads only when debug payload logging is enabled', async () => {
    const oldDebugPayload = process.env['QWEN_CHANNEL_DEBUG_PAYLOAD'];
    process.env['QWEN_CHANNEL_DEBUG_PAYLOAD'] = 'bot';
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    const writeSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    let logged = '';
    try {
      await channel.connect();
      lastClient().emit('message.text', {
        msgid: 'msg-debug-payload',
        msgtype: 'text',
        chattype: 'single',
        from: { userid: 'alice' },
        secret: 'bot-secret',
        token: 'access-token',
        response_url: 'https://example.invalid/hook?token=secret',
        image: {
          url: 'https://example.invalid/media',
          aeskey: 'media-key',
        },
        text: { content: 'hello' },
      });

      await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
      logged = writeSpy.mock.calls.map((call) => String(call[0])).join('');
    } finally {
      if (oldDebugPayload === undefined) {
        delete process.env['QWEN_CHANNEL_DEBUG_PAYLOAD'];
      } else {
        process.env['QWEN_CHANNEL_DEBUG_PAYLOAD'] = oldDebugPayload;
      }
      writeSpy.mockRestore();
    }

    expect(logged).toContain('[WeCom:bot] debug payload');
    expect(logged).toContain('"secret":"[redacted]"');
    expect(logged).toContain('"token":"[redacted]"');
    expect(logged).toContain('"response_url":"[redacted]"');
    expect(logged).toContain('"url":"[redacted]"');
    expect(logged).toContain('"aeskey":"[redacted]"');
    expect(logged).not.toContain('bot-secret');
    expect(logged).not.toContain('access-token');
    expect(logged).not.toContain('media-key');
  });

  // 【補足】SDK のコールバック全体（cmd/headers/body で包まれた形）が届いた場合も body を取り出して処理し、
  // グループメッセージでメンション情報が無くても「ボットに届いた＝メンションされた」とみなすこと
  // （WeCom はボットがメンションされたグループメッセージしか配信しないため【推測】）。
  it('accepts delivered group messages without mention metadata', async () => {
    const channel = new TestWeComChannel(
      'bot',
      makeConfig({ groupPolicy: 'open', groups: { '*': {} } }),
      makeBridge(),
    );
    await channel.connect();
    const client = lastClient();

    client.emit('message.text', {
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'req-group-mention' },
      body: {
        msgid: 'msg-missing-mention-metadata',
        aibotid: 'bot-id',
        msgtype: 'text',
        chattype: 'group',
        chatid: 'group-1',
        from: { userid: 'bob' },
        text: { content: 'inspect this' },
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]).toMatchObject({
      isGroup: true,
      isMentioned: true,
    });
  });

  // 【補足】グループポリシーで拒否されるメッセージの添付は、ダウンロード自体を行わないこと（無駄な通信や情報取得を避ける）。
  it('does not download attachments for messages rejected by group policy', async () => {
    const channel = new TestWeComChannel(
      'bot',
      makeConfig({ groupPolicy: 'disabled' }),
      makeBridge(),
    );
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-unmentioned-image',
      msgtype: 'image',
      chattype: 'group',
      chatid: 'group-1',
      from: { userid: 'bob' },
      image: { url: 'https://example.invalid/private-image', aeskey: 'k1' },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.downloadFile).not.toHaveBeenCalled();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(channel.envelopes).toHaveLength(0);
  });

  // 【補足】グループなのに chatid が無いメッセージは、送信者との DM に誤って振り分けず捨てること（応答の誤送信を防ぐ）。
  it('drops malformed group messages without falling back to sender chat', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel(
      'bot',
      makeConfig({ groupPolicy: 'open', groups: { '*': {} } }),
      makeBridge(),
    );
    await channel.connect();
    const client = lastClient();

    client.emit('message.text', {
      msgid: 'msg-missing-chat',
      msgtype: 'text',
      chattype: 'group',
      from: { userid: 'bob' },
      text: { content: '@bot inspect' },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(channel.envelopes).toHaveLength(0);
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('missing chatId'),
    );
    stderr.mockRestore();
  });

  // 【補足】/who のようなチャネル側で完結するローカルコマンドは、エージェントのセッションを作らず直接応答すること。
  it('does not create a session for local commands before base dispatch', async () => {
    const bridge = makeBridge();
    const channel = new WeComChannel('bot', makeConfig(), bridge);
    await channel.connect();
    const client = lastClient();

    client.emit('message.text', {
      msgid: 'msg-who',
      msgtype: 'text',
      chattype: 'single',
      from: { userid: 'alice' },
      text: { content: '/who' },
    });

    await vi.waitFor(() => expect(client.sendMessage).toHaveBeenCalled());
    expect(bridge.newSession).not.toHaveBeenCalled();
    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(client.sendMessage).toHaveBeenCalledWith(
      'alice',
      expect.objectContaining({
        markdown: expect.objectContaining({
          content: expect.stringContaining('Session: none'),
        }),
      }),
    );
  });

  // 【補足】グループでの '!' シェルコマンドは拒否され、その案内を返すだけでセッションを作らないこと。
  it('does not create a session for refused group shell commands', async () => {
    const bridge = makeBridge();
    const channel = new WeComChannel(
      'bot',
      makeConfig({ groupPolicy: 'open', groups: { '*': {} } }),
      bridge,
    );
    await channel.connect();
    const client = lastClient();

    client.emit('message.text', {
      msgid: 'msg-shell',
      msgtype: 'text',
      chattype: 'group',
      chatid: 'group-1',
      from: { userid: 'alice' },
      text: { content: '!pwd' },
    });

    await vi.waitFor(() => expect(client.sendMessage).toHaveBeenCalled());
    expect(bridge.newSession).not.toHaveBeenCalled();
    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(client.sendMessage).toHaveBeenCalledWith(
      'group-1',
      expect.objectContaining({
        markdown: expect.objectContaining({
          content: expect.stringContaining('Shell commands'),
        }),
      }),
    );
  });

  // 【補足】preflight が例外で失敗したら、重複排除の記録を取り消して同じ msgid の再送を受け付けること
  // （WeCom の再送で処理をやり直せるようにする。記録が残ると永久に無視されてしまう）。
  it('rolls back message dedup when preflight work fails', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new FailingPreflightWeComChannel(
      'bot',
      makeConfig(),
      makeBridge(),
    );
    await channel.connect();
    const client = lastClient();
    const payload = {
      msgid: 'msg-preflight-fails',
      msgtype: 'text',
      chattype: 'single',
      from: { userid: 'alice' },
      text: { content: 'hello' },
    };

    client.emit('message.text', payload);
    await vi.waitFor(() => expect(channel.preflights).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(stderr).toHaveBeenCalledWith(
        '[WeCom:bot] message handling failed for msg-preflight-fails: preflight failed\n',
      ),
    );

    client.emit('message.text', payload);
    await vi.waitFor(() => expect(channel.preflights).toHaveBeenCalledTimes(2));
    stderr.mockRestore();
  });

  // 【補足】preflight が拒否した場合も、同じメッセージの再送は再び判定されること（拒否ログが 2 回出る）。
  it('allows messages rejected by preflight to be retried', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = makeBridge();
    const channel = new RejectingPreflightWeComChannel(
      'bot',
      makeConfig(),
      bridge,
    );
    await channel.connect();
    const client = lastClient();
    const payload = {
      msgid: 'msg-preflight-rejected',
      msgtype: 'text',
      chattype: 'single',
      from: { userid: 'alice' },
      text: { content: 'hello' },
    };

    client.emit('message.text', payload);
    await vi.waitFor(() => expect(channel.preflights).toHaveBeenCalledTimes(1));
    expect(bridge.newSession).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(stderr).toHaveBeenCalledWith(
        '[WeCom:bot] dropping message msg-preflight-rejected: preflight rejected.\n',
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    client.emit('message.text', payload);
    await vi.waitFor(() => expect(channel.preflights).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => {
      const rejectLogs = stderr.mock.calls.filter(([message]) =>
        String(message).includes('preflight rejected'),
      );
      expect(rejectLogs).toHaveLength(2);
    });
    expect(bridge.newSession).not.toHaveBeenCalled();
    stderr.mockRestore();
  });

  // 【補足】添付のダウンロード中（DNS 解決待ち）に接続世代が変わって処理が中断された場合も、再送を受け付けること。
  it('allows messages interrupted during attachment download to be retried', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const inspectable = channel as unknown as { disconnectGeneration: number };
    const client = lastClient();
    let releaseLookup:
      | ((value: Array<{ address: string; family: number }>) => void)
      | undefined;
    mocks.lookup.mockImplementationOnce(
      async () =>
        await new Promise<Array<{ address: string; family: number }>>(
          (resolve) => {
            releaseLookup = resolve;
          },
        ),
    );
    const payload = {
      msgid: 'msg-download-interrupted',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: { url: 'https://example.invalid/image.png', aeskey: 'k1' },
    };

    client.emit('message.image', payload);
    await vi.waitFor(() => expect(mocks.lookup).toHaveBeenCalledTimes(1));
    expect(channel.preflightedInbound).toHaveBeenCalledTimes(1);
    inspectable.disconnectGeneration += 1;
    releaseLookup?.([{ address: '93.184.216.34', family: 4 }]);
    await vi.waitFor(() =>
      expect(stderr).toHaveBeenCalledWith(
        '[WeCom:bot] dropping message msg-download-interrupted: connection changed during attachment download.\n',
      ),
    );
    expect(channel.envelopes).toHaveLength(0);

    (
      channel as unknown as { disconnectClientOnly(err: Error): void }
    ).disconnectClientOnly(new Error('test reconnect'));
    await channel.connect();
    lastClient().emit('message.image', payload);
    await vi.waitFor(() => expect(mocks.httpCalls).toHaveLength(2));
    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    stderr.mockRestore();
  });

  // 【補足】preflight 処理中（未完了）に同じ msgid が再送されても、2 回目は処理しないこと（二重実行の防止）。
  it('deduplicates repeated messages while preflight is pending', async () => {
    const channel = new BlockingPreflightWeComChannel(
      'bot',
      makeConfig(),
      makeBridge(),
    );
    await channel.connect();
    const client = lastClient();
    const payload = {
      msgid: 'msg-preflight-pending',
      msgtype: 'text',
      chattype: 'single',
      from: { userid: 'alice' },
      text: { content: 'hello' },
    };

    client.emit('message.text', payload);
    await vi.waitFor(() => expect(channel.preflights).toHaveBeenCalledTimes(1));
    client.emit('message.text', payload);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(channel.preflights).toHaveBeenCalledTimes(1);

    channel.releasePreflights();
    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
  });

  // 【補足】preflight は通ったが本処理が途中で失敗した場合は、重複排除の記録を残すこと。
  // 既に副作用（エージェントへの送信など）が起きている可能性があるので、再送で二重実行しないことを優先する。
  // preflight 失敗時（記録を取り消す）との違いに注意。
  it('keeps message dedup when processing fails after side effects start', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new FailingProcessWeComChannel(
      'bot',
      makeConfig(),
      makeBridge(),
    );
    await channel.connect();
    const client = lastClient();
    const payload = {
      msgid: 'msg-process-fails',
      msgtype: 'text',
      chattype: 'single',
      from: { userid: 'alice' },
      text: { content: 'hello' },
    };

    client.emit('message.text', payload);
    await vi.waitFor(() => expect(channel.processes).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(stderr).toHaveBeenCalledWith(
        '[WeCom:bot] message handling failed for msg-process-fails: process failed after side effects started\n',
      ),
    );

    client.emit('message.text', payload);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(channel.processes).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledWith(
      '[WeCom:bot] dropping duplicate message msg-process-fails (already seen).\n',
    );
    stderr.mockRestore();
  });

  // 【補足】処理中の重複は「already in flight」、処理済みの重複は「already seen」とログを区別すること。
  it('logs duplicate messages that are already in flight', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new BlockingPreflightWeComChannel(
      'bot',
      makeConfig(),
      makeBridge(),
    );
    await channel.connect();
    const client = lastClient();
    const payload = {
      msgid: 'msg-in-flight',
      msgtype: 'text',
      chattype: 'single',
      from: { userid: 'alice' },
      text: { content: 'hello' },
    };

    client.emit('message.text', payload);
    await vi.waitFor(() => expect(channel.preflights).toHaveBeenCalledTimes(1));

    client.emit('message.text', payload);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(channel.preflights).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledWith(
      '[WeCom:bot] dropping duplicate message msg-in-flight (already in flight).\n',
    );
    channel.releasePreflights();
    stderr.mockRestore();
  });

  // 【補足】ここから受信メディア URL の SSRF（サーバー側リクエストフォージェリ）対策のテストが続く。
  // 攻撃者が細工した URL を送ると、ボットのサーバーから社内ネットワークやクラウドのメタデータサービス
  // （169.254.169.254、認証情報が取れる）にアクセスさせられる恐れがあるため、私的・予約アドレスへの
  // ダウンロードはすべて拒否し、添付なしでメッセージ本文だけ処理する（メッセージ自体は捨てない）。
  // まずは IP 直書きのリンクローカル（メタデータ）アドレスを拒否すること。
  it('does not download attachments from unsafe media URLs', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-unsafe-image',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://169.254.169.254/latest/meta-data/',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(client.downloadFile).not.toHaveBeenCalled();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('unsafe media URL'),
    );
    stderr.mockRestore();
  });

  // 【補足】http:// の URL は DNS 解決すら行わず拒否すること（暗号化されていない通信を使わない）。
  it('blocks non-HTTPS media URLs before probing them', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-http-image',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'http://169.254.169.254/latest/meta-data/',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('unsafe media URL'),
    );
    stderr.mockRestore();
  });

  // 【補足】URL に user:password@ の認証情報が埋め込まれていたら拒否すること。
  it('blocks media URLs with embedded credentials before probing them', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-userinfo-image',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://token:secret@example.com/file.png',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('URL contains embedded credentials'),
    );
    stderr.mockRestore();
  });

  // 【補足】localhost、.local ドメイン（末尾ドット付きも）、ドットを含まない裸のホスト名（社内 DNS 名の可能性）を拒否すること。
  it('blocks local and bare media hostnames before probing them', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    for (const [index, url] of [
      'https://localhost/latest/meta-data/',
      'https://metadata.local/latest/meta-data/',
      'https://metadata.local./latest/meta-data/',
      'https://metadata/latest/meta-data/',
    ].entries()) {
      client.emit('message.image', {
        msgid: `msg-local-host-${index}`,
        msgtype: 'image',
        chattype: 'single',
        from: { userid: 'alice' },
        image: { url, aeskey: 'k1' },
      });
    }

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(4));
    expect(channel.envelopes.every((entry) => !entry.attachments)).toBe(true);
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('unsafe media URL'),
    );
    stderr.mockRestore();
  });

  // 【補足】IPv4 射影 IPv6 アドレス（::ffff:169.254.169.254）のように、IPv6 表記に IPv4 を埋め込んで
  // チェックをすり抜ける手口を拒否すること。以下、さまざまな IPv6 表記・変換方式の抜け道を 1 つずつ塞いでいる。
  it('blocks IPv4-mapped IPv6 media URLs before probing them', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-mapped-ip',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://[::ffff:169.254.169.254]/latest/meta-data/',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(client.downloadFile).not.toHaveBeenCalled();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('unsafe media URL'),
    );
    stderr.mockRestore();
  });

  // 【補足】省略しない表記（0:0:0:0:0:0:0:0）の未指定アドレス :: も正規化して拒否すること。
  it('blocks non-canonical IPv6 unspecified addresses before probing them', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-unspecified-ipv6',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://[0:0:0:0:0:0:0:0]/latest/meta-data/',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('unsafe media URL (private address ::)'),
    );
    stderr.mockRestore();
  });

  // 【補足】省略しない表記の IPv4 射影アドレス（…:ffff:7f00:1 = 127.0.0.1）を拒否すること。
  it('blocks uncompressed IPv4-mapped IPv6 media URLs before probing them', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-uncompressed-mapped-ip',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://[0:0:0:0:0:ffff:7f00:1]/latest/meta-data/',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('unsafe media URL'),
    );
    stderr.mockRestore();
  });

  // 【補足】SIIT 形式（::ffff:0:a.b.c.d）に埋め込まれた私的 IPv4（10.0.0.1）を拒否すること。
  it('blocks SIIT IPv4-mapped IPv6 media URLs before probing them', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-siit-mapped-ip',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://[::ffff:0:a00:1]/latest/meta-data/',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('unsafe media URL'),
    );
    stderr.mockRestore();
  });

  // 【補足】SIIT 形式に埋め込まれたメタデータアドレス（169.254.169.254）を拒否すること。
  it('blocks SIIT IPv4-mapped metadata URLs before probing them', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-siit-metadata-ip',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://[::ffff:0:a9fe:a9fe]/latest/meta-data/',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('unsafe media URL'),
    );
    stderr.mockRestore();
  });

  // 【補足】IPv4 互換アドレス、6to4（2002::/16）、Teredo（2001::/32）など IPv6 移行技術の
  // アドレスに埋め込まれた IPv4 を取り出して検査し、拒否すること。
  it('blocks IPv6 transition media URLs before probing them', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    for (const [index, url] of [
      'https://[::]/internal-api',
      'https://[::a9fe:a9fe]/latest/meta-data/',
      'https://[2002:a9fe:a9fe::]/latest/meta-data/',
      'https://[2001::ffff:ffff:ffff:5601:5601]/latest/meta-data/',
    ].entries()) {
      client.emit('message.image', {
        msgid: `msg-ipv6-transition-${index}`,
        msgtype: 'image',
        chattype: 'single',
        from: { userid: 'alice' },
        image: { url, aeskey: 'k1' },
      });
    }

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(4));
    expect(client.downloadFile).not.toHaveBeenCalled();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('unsafe media URL'),
    );
    stderr.mockRestore();
  });

  // 【補足】キャリアグレード NAT（100.64.0.0/10）の共有アドレスも私的扱いで拒否すること（クラウドの内部サービスに使われることがある）。
  it('blocks CGNAT media URLs before probing them', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-cgnat-ip',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://100.100.100.200/latest/meta-data/',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(client.downloadFile).not.toHaveBeenCalled();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('unsafe media URL'),
    );
    stderr.mockRestore();
  });

  // 【補足】ホスト名自体は普通でも、DNS 解決の結果が私的アドレスなら拒否すること（DNS を使った回避の防止）。
  it('blocks media hostnames that resolve to private addresses', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    mocks.lookup.mockResolvedValueOnce([
      { address: '169.254.169.254', family: 4 },
    ]);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-rebinding-host',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://metadata.example.com/latest/meta-data/',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(mocks.lookup).toHaveBeenCalledWith('metadata.example.com', {
      all: true,
    });
    expect(client.downloadFile).not.toHaveBeenCalled();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        'unsafe media URL (metadata.example.com resolved to private address 169.254.169.254)',
      ),
    );
    stderr.mockRestore();
  });

  // 【補足】DNS 解決に失敗した場合は、その理由をログに含めて拒否すること。
  it('includes DNS lookup errors when rejecting media hostnames', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    mocks.lookup.mockRejectedValueOnce(new Error('queryA ETIMEDOUT'));
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-dns-failure',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://metadata.example.com/latest/meta-data/',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(client.downloadFile).not.toHaveBeenCalled();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        'unsafe media URL (DNS lookup failed for metadata.example.com: queryA ETIMEDOUT)',
      ),
    );
    stderr.mockRestore();
  });

  // 【補足】DNS が公開と私的のアドレスを混ぜて返した場合も拒否すること（1 つでも危険なら不可）。
  it('blocks media hostnames with mixed public and private DNS results', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    mocks.lookup.mockResolvedValueOnce([
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ]);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-mixed-dns-host',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://metadata.example.com/latest/meta-data/',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(mocks.lookup).toHaveBeenCalledWith('metadata.example.com', {
      all: true,
    });
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('unsafe media URL'),
    );
    stderr.mockRestore();
  });

  // 【補足】予約済み IPv6（2001:2::/48 のベンチマーク用など）に解決される場合も拒否すること。
  it('blocks media hostnames that resolve to reserved IPv6 addresses', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    mocks.lookup.mockResolvedValueOnce([{ address: '2001:2::1', family: 6 }]);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-reserved-ipv6-host',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://reserved.example.com/image',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('unsafe media URL'),
    );
    stderr.mockRestore();
  });

  // 【補足】https.request に渡す独自 lookup（接続時の DNS 解決を差し替える関数）が、Node.js から
  // all: true（全アドレスを配列で返す形式）で呼ばれたときに、配列形式で正しく返すこと。
  // 独自 lookup を使うのは、事前検査と実際の接続の間で DNS の結果が変わる攻撃（DNS リバインディング）を防ぐため。
  it('returns all resolved addresses when Node requests lookup all mode', async () => {
    type LookupCallback = (
      err: Error | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void;
    type RequestOptionsWithLookup = {
      lookup?: (
        hostname: string,
        options: { all?: boolean },
        callback: LookupCallback,
      ) => void;
    };
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-lookup-all',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://example.invalid/image',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(mocks.httpCalls).toHaveLength(1));
    const options = mocks.httpCalls[0]?.options as RequestOptionsWithLookup;
    const callback = vi.fn<LookupCallback>();

    options.lookup?.('example.invalid', { all: true }, callback);

    await vi.waitFor(() =>
      expect(callback).toHaveBeenCalledWith(null, [
        { address: '93.184.216.34', family: 4 },
      ]),
    );
  });

  // 【補足】ダウンロード先が 302 で内部アドレスへリダイレクトしても追跡せず拒否すること。
  // タイムアウト（setTimeout）が設定されていることも確認する。
  it('does not follow redirects while probing inbound media', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    mocks.httpResponse.statusCode = 302;
    mocks.httpResponse.headers = {
      location: 'http://169.254.169.254/latest/meta-data/',
    };
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-redirect-image',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://example.invalid/redirect',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(mocks.httpsRequest).toHaveBeenCalledWith(
      'https://example.invalid/redirect',
      expect.objectContaining({
        method: 'GET',
        lookup: expect.any(Function),
      }),
      expect.any(Function),
    );
    expect(mocks.httpCalls[0]?.request.setTimeout).toHaveBeenCalledWith(
      10_000,
      expect.any(Function),
    );
    expect(mocks.httpCalls[0]?.request.destroy).toHaveBeenCalled();
    expect(client.downloadFile).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('redirected media URL'),
    );
    stderr.mockRestore();
  });

  // 【補足】Content-Length が上限（20MB）を超える添付はダウンロードせずスキップし、ログに URL を出さないこと。
  it('skips inbound attachments that exceed the media size cap', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();
    mocks.httpResponse.headers = {
      'content-length': String(20 * 1024 * 1024 + 1),
    };

    client.emit('message.image', {
      msgid: 'msg-large-image',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: { url: 'https://example.invalid/large-image', aeskey: 'k1' },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(client.downloadFile).not.toHaveBeenCalled();
    expect(mocks.httpsRequest).toHaveBeenCalled();
    expect(mocks.httpCalls[0]?.request.destroy).toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('oversized attachment'),
    );
    expect(stderr).not.toHaveBeenCalledWith(
      expect.stringContaining('https://example.invalid/large-image'),
    );
    stderr.mockRestore();
  });

  // 【補足】Content-Length が無くても、受信中の累計サイズが上限を超えた時点で中断すること。
  it('aborts inbound attachments that exceed the streaming size cap', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();
    mocks.httpResponse.body = Buffer.alloc(20 * 1024 * 1024 + 1);

    client.emit('message.image', {
      msgid: 'msg-stream-large-image',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: { url: 'https://example.invalid/stream-large', aeskey: 'k1' },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.httpCalls[0]?.request.destroy).toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('oversized attachment'),
    );
    stderr.mockRestore();
  });

  // 【補足】応答が終わらない（少しずつ届き続ける）場合でも、全体の制限時間で中断すること。
  it('aborts inbound attachments on absolute download timeout', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    vi.useFakeTimers();
    const client = lastClient();
    mocks.state.mediaResponseNeverEnds = true;

    client.emit('message.image', {
      msgid: 'msg-slow-image',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: { url: 'https://example.invalid/slow-image', aeskey: 'k1' },
    });

    await vi.waitFor(() => expect(mocks.httpCalls).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(60_000);

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.httpCalls[0]?.request.destroy).toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('media download absolute timeout'),
    );
    stderr.mockRestore();
  });

  // 【補足】HTTP 500 などの失敗応答なら添付をスキップすること。
  it('skips inbound attachments when the media request returns non-success', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    mocks.httpResponse.statusCode = 500;
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-download-fails',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: { url: 'https://example.invalid/fails', aeskey: 'k1' },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(channel.envelopes[0]?.text).toBe(
      '(User sent media but download failed)',
    );
    expect(mocks.httpCalls[0]?.request.destroy).toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('media download failed: HTTP 500'),
    );
    stderr.mockRestore();
  });

  // 【補足】受信中のストリームでエラーが起きたらリクエストを破棄（destroy）し、添付をスキップすること。
  it('destroys the media request when the response stream errors', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    mocks.state.mediaResponseErrors = true;
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-response-error',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://example.invalid/response-error',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.httpCalls[0]?.request.destroy).toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('skipping image attachment: response failed'),
    );
    stderr.mockRestore();
  });

  // 【補足】中身が空の応答は添付として扱わないこと。
  it('skips inbound attachments when the media response is empty', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    mocks.httpResponse.body = Buffer.alloc(0);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-empty-media',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: { url: 'https://example.invalid/empty', aeskey: 'k1' },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('empty media response'),
    );
    stderr.mockRestore();
  });

  // 【補足】事前チェック後、実際の接続時の DNS 解決（独自 lookup）で私的アドレスが返ってきたら、
  // エラーをコールバックに渡して接続させないこと（DNS リバインディング対策の本体）。
  it('rejects private addresses during request-time lookup validation', async () => {
    type LookupCallback = (
      err: Error | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void;
    type RequestOptionsWithLookup = {
      lookup?: (
        hostname: string,
        options: { all?: boolean },
        callback: LookupCallback,
      ) => void;
    };
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-lookup-private',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://example.invalid/image',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(mocks.httpCalls).toHaveLength(1));
    mocks.lookup.mockResolvedValueOnce([
      { address: '169.254.169.254', family: 4 },
    ]);
    const options = mocks.httpCalls[0]?.options as RequestOptionsWithLookup;
    const callback = vi.fn<LookupCallback>();

    options.lookup?.('example.invalid', { all: true }, callback);

    await vi.waitFor(() => expect(callback).toHaveBeenCalled());
    expect(callback.mock.calls[0]?.[0]).toEqual(
      new Error(
        'unsafe resolved media address: example.invalid resolved to private address 169.254.169.254',
      ),
    );
    expect(callback).toHaveBeenCalledWith(expect.any(Error), '', 0);
  });

  // 【補足】接続時の DNS 解決結果が省略なし表記の IPv4 射影アドレス（127.0.0.1）でも拒否すること。
  it('rejects uncompressed mapped private addresses during request-time lookup validation', async () => {
    type LookupCallback = (
      err: Error | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void;
    type RequestOptionsWithLookup = {
      lookup?: (
        hostname: string,
        options: { all?: boolean },
        callback: LookupCallback,
      ) => void;
    };
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-lookup-uncompressed-mapped',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://example.invalid/image',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(mocks.httpCalls).toHaveLength(1));
    mocks.lookup.mockResolvedValueOnce([
      { address: '0:0:0:0:0:ffff:7f00:1', family: 6 },
    ]);
    const options = mocks.httpCalls[0]?.options as RequestOptionsWithLookup;
    const callback = vi.fn<LookupCallback>();

    options.lookup?.('example.invalid', { all: true }, callback);

    await vi.waitFor(() =>
      expect(callback).toHaveBeenCalledWith(expect.any(Error), '', 0),
    );
  });

  // 【補足】接続時の DNS 解決結果が、下位ビットに私的 IPv4 を埋め込んだ IPv6（::1:a9fe:1）でも拒否すること。
  it('rejects low-zero IPv6 private IPv4 embeddings during request-time lookup validation', async () => {
    type LookupCallback = (
      err: Error | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void;
    type RequestOptionsWithLookup = {
      lookup?: (
        hostname: string,
        options: { all?: boolean },
        callback: LookupCallback,
      ) => void;
    };
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-lookup-low-zero-private',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://example.invalid/image',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(mocks.httpCalls).toHaveLength(1));
    mocks.lookup.mockResolvedValueOnce([{ address: '::1:a9fe:1', family: 6 }]);
    const options = mocks.httpCalls[0]?.options as RequestOptionsWithLookup;
    const callback = vi.fn<LookupCallback>();

    options.lookup?.('example.invalid', { all: true }, callback);

    await vi.waitFor(() =>
      expect(callback).toHaveBeenCalledWith(expect.any(Error), '', 0),
    );
  });

  // 【補足】引用（quote）が深く入れ子になっていても、一定の深さより奥の添付は集めないこと
  // （悪意ある深い入れ子で再帰処理が暴走したり大量ダウンロードされるのを防ぐ）。
  it('limits quote recursion when collecting inbound attachments', async () => {
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.text', {
      msgid: 'msg-deep-quote',
      msgtype: 'text',
      chattype: 'single',
      from: { userid: 'alice' },
      text: { content: 'hello' },
      quote: {
        msgtype: 'text',
        quote: {
          msgtype: 'text',
          quote: {
            msgtype: 'text',
            quote: {
              msgtype: 'text',
              quote: {
                msgtype: 'image',
                image: { url: 'https://example.invalid/deep-image' },
              },
            },
          },
        },
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(client.downloadFile).not.toHaveBeenCalled();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
  });

  // 【補足】本文と引用に同じ画像 URL があっても、ダウンロードは 1 回だけにすること。
  it('deduplicates media URLs across quoted messages', async () => {
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.text', {
      msgid: 'msg-quote-duplicate',
      msgtype: 'text',
      chattype: 'single',
      from: { userid: 'alice' },
      text: { content: 'hello' },
      image: { url: 'https://example.invalid/image', aeskey: 'k1' },
      quote: {
        msgtype: 'image',
        image: { url: 'https://example.invalid/image', aeskey: 'k1' },
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(mocks.httpsRequest).toHaveBeenCalledTimes(1);
  });

  // 【補足】受信ファイルは非同期の writeFile で、所有者のみ読み書きできる権限（0o600）で一時ファイルに保存すること。
  it('stores inbound file attachments in private temp files asynchronously', async () => {
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.file', {
      msgid: 'msg-private-file',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'report.txt',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    const filePath = channel.envelopes[0]?.attachments?.[0]?.filePath;
    expect(filePath).toBeDefined();
    expect(mocks.writeFile).toHaveBeenCalledWith(
      filePath,
      Buffer.from('downloaded'),
      { mode: 0o600 },
    );
  });

  // 【補足】一時ファイルの書き込みに失敗したら（例: ファイル名が長すぎる）、添付をスキップしてメッセージ本文は処理すること。
  it('skips inbound file attachments when temp file writing fails', async () => {
    mocks.writeFile.mockRejectedValueOnce(new Error('ENAMETOOLONG'));
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    try {
      client.emit('message.file', {
        msgid: 'msg-write-fails',
        msgtype: 'file',
        chattype: 'single',
        from: { userid: 'alice' },
        file: {
          url: 'https://example.invalid/file',
          filename: 'report.txt',
        },
      });

      await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
      expect(channel.envelopes[0]?.attachments).toBeUndefined();
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('skipping file attachment: ENAMETOOLONG'),
      );
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】ファイル保存中に disconnect() された場合、保存完了後にそのディレクトリを削除し、エージェントにも渡さないこと
  // （切断後にゴミファイルを残さない）。
  it('removes file attachment dirs created during disconnect', async () => {
    let finishWrite: (() => void) | undefined;
    mocks.writeFile.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishWrite = resolve;
        }),
    );
    const bridge = makeBridge();
    const channel = new WeComChannel('bot', makeConfig(), bridge);
    await channel.connect();
    const client = lastClient();

    client.emit('message.file', {
      msgid: 'msg-disconnect-during-download',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'report.txt',
      },
    });

    await vi.waitFor(() => expect(mocks.writeFile).toHaveBeenCalledTimes(1));
    const filePath = mocks.writeFile.mock.calls[0]?.[0] as string;
    const dir = dirname(filePath);
    expect(existsSync(dir)).toBe(true);

    channel.disconnect();
    finishWrite?.();

    await vi.waitFor(() => expect(existsSync(dir)).toBe(false));
    expect(bridge.prompt).not.toHaveBeenCalled();
  });

  // 【補足】DNS 解決結果が IPv6 リンクローカル（fe80::/10）なら拒否すること。
  it('rejects media URLs that resolve to IPv6 link-local addresses', async () => {
    mocks.lookup.mockResolvedValue([{ address: 'fe90::1', family: 6 }]);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-link-local',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: { url: 'https://example.invalid/image', aeskey: 'k1' },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
  });

  // 【補足】DNS 解決結果が IPv6 サイトローカル（fec0::/10、廃止済みだが私的扱い）なら拒否すること。
  it('rejects media URLs that resolve to IPv6 site-local addresses', async () => {
    mocks.lookup.mockResolvedValue([{ address: 'fec0::1', family: 6 }]);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-site-local',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: { url: 'https://example.invalid/image', aeskey: 'k1' },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
  });

  // 【補足】DNS 解決結果が IPv6 マルチキャスト（ff00::/8）なら拒否すること。
  it('rejects media URLs that resolve to IPv6 multicast addresses', async () => {
    mocks.lookup.mockResolvedValue([{ address: 'ff02::1', family: 6 }]);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-multicast',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: { url: 'https://example.invalid/image', aeskey: 'k1' },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
  });

  // 【補足】Teredo アドレスは埋め込み IPv4 がビット反転されているので、デコードしてから安全性を判定すること。
  it('decodes Teredo media URLs before checking embedded IPv4 safety', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-teredo-xor',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://[2001::ffff:ffff:ffff:561:561]/latest/meta-data/',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('unsafe media URL'),
    );
    stderr.mockRestore();
  });

  // 【補足】NAT64（64:ff9b::/96）に埋め込まれた IPv4（10.0.0.1）を取り出して拒否すること。
  it('decodes NAT64 media URLs before checking embedded IPv4 safety', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-nat64',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://[64:ff9b::10.0.0.1]/latest/meta-data/',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('unsafe media URL'),
    );
    stderr.mockRestore();
  });

  // 【補足】ローカル用 NAT64 プレフィックス（64:ff9b:1::/48）に埋め込まれた 127.0.0.1 も拒否すること。
  it('decodes NAT64 /48 media URLs before checking embedded IPv4 safety', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-nat64-48',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: {
        url: 'https://[64:ff9b:1::127.0.0.1]/latest/meta-data/',
        aeskey: 'k1',
      },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('unsafe media URL'),
    );
    stderr.mockRestore();
  });

  // 【補足】拒否範囲の境界の確認。ドキュメント用範囲（192.0.2.0/24 など）に隣接するが公開アドレスである
  // 192.0.32.1 は正常にダウンロードできること（過剰にブロックしない）。
  it('allows public IPv4 addresses adjacent to documentation ranges', async () => {
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-public-ipv4-adjacent',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: { url: 'https://192.0.32.1/image', aeskey: 'k1' },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(mocks.httpsRequest).toHaveBeenCalledWith(
      'https://192.0.32.1/image',
      expect.objectContaining({ method: 'GET' }),
      expect.any(Function),
    );
    expect(channel.envelopes[0]?.attachments).toHaveLength(1);
  });

  // 【補足】ドキュメント用 IPv4（192.0.2.0/24）は拒否すること。
  it('still rejects IPv4 documentation ranges', async () => {
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-doc-ipv4',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: { url: 'https://192.0.2.1/image', aeskey: 'k1' },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
  });

  // 【補足】ドキュメント用 IPv6（2001:db8::/32）は拒否すること。
  it('rejects IPv6 documentation ranges', async () => {
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-doc-ipv6',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: { url: 'https://[2001:db8::1]/image', aeskey: 'k1' },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
  });

  // 【補足】廃止された 6to4 リレー用エニーキャスト（192.88.99.0/24）は拒否すること。
  it('rejects deprecated 6to4 relay anycast IPv4 addresses', async () => {
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.image', {
      msgid: 'msg-6to4-relay',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'alice' },
      image: { url: 'https://192.88.99.1/image', aeskey: 'k1' },
    });

    await vi.waitFor(() => expect(channel.envelopes).toHaveLength(1));
    expect(channel.envelopes[0]?.attachments).toBeUndefined();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
  });

  // 【補足】ここから受信添付ファイルの「後片付け」のテスト。ファイルはエージェントへの prompt に
  // 「saved to: <パス>」として渡され、エージェントがそのパスを読むので、prompt が終わるまで消してはいけない。
  // 一方で終わったら確実に消さないと一時ディレクトリにゴミが溜まる。その両立を検証する。
  // このテスト: prompt が終わらない間は、時間が経っても（60 秒）ファイルが残っていること。
  it('keeps downloaded file attachments for base prompt consumers', async () => {
    vi.useFakeTimers();
    const bridge = makeBridge();
    (bridge.prompt as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise<string>(() => {}),
    );
    const channel = new WeComChannel('bot', makeConfig(), bridge);
    await channel.connect();
    const client = lastClient();

    client.emit('message.file', {
      msgid: 'msg-cleanup-dir',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'report.txt',
      },
    });

    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(1));
    const prompt = (bridge.prompt as ReturnType<typeof vi.fn>).mock
      .calls[0][1] as string;
    const filePath = prompt.match(/saved to: (.*report\.txt)/)?.[1];
    expect(filePath).toBeDefined();
    expect(existsSync(dirname(filePath!))).toBe(true);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(existsSync(filePath!)).toBe(true);
    expect(existsSync(dirname(filePath!))).toBe(true);
  });

  // 【補足】prompt が完了したら、そのメッセージの添付ディレクトリが削除されること。
  it('removes downloaded file attachments after the prompt finishes', async () => {
    const bridge = makeBridge();
    const channel = new WeComChannel('bot', makeConfig(), bridge);
    await channel.connect();
    const client = lastClient();

    client.emit('message.file', {
      msgid: 'msg-cleanup-after-prompt',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'report.txt',
      },
    });

    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(1));
    const prompt = (bridge.prompt as ReturnType<typeof vi.fn>).mock
      .calls[0][1] as string;
    const filePath = prompt.match(/saved to: (.*report\.txt)/)?.[1];
    expect(filePath).toBeDefined();
    await vi.waitFor(() => expect(existsSync(dirname(filePath!))).toBe(false));
  });

  // The read-only parent only blocks removal where permission bits bind:
  // Windows ignores them and root with its DAC capabilities bypasses them.
  // Ask the kernel, as the permission-bits helpers in other packages do, so a
  // root lane that drops those capabilities still runs this case. A probe
  // that cannot measure answers false too, and says so on stderr, as a
  // warning under GitHub Actions.
  //
  // 日本語
  // 親ディレクトリを読み取り専用にして削除を失敗させる手法は、パーミッションビットが効く環境でしか成立しない。
  // Windows はパーミッションビットを無視し、root は DAC ケーパビリティ（権限チェックを迂回する特権）で突破する。
  // そこで他パッケージのパーミッション判定ヘルパーと同様にカーネルに実際に試させて判定し、
  // root でもそのケーパビリティを外した実行環境なら、このケースが実行されるようにする。
  // 判定できなかった場合も false を返し、その旨を stderr に出す（GitHub Actions 上では warning 注釈として）。
  // 【補足】即時実行関数（IIFE）で「この環境でパーミッションビットが実際に効くか」を一度だけ調べる。
  // 権限 000 のディレクトリを作り、読み書きが EACCES で拒否されれば有効と判定する。
  // 効かない環境（Windows や root 実行）では次のテストを it.skipIf でスキップする。
  const permissionBitsEnforced = ((): boolean => {
    if (process.platform === 'win32') return false;
    let dir: string | undefined;
    const codeOf = (error: unknown): unknown =>
      (error as { code?: unknown } | null | undefined)?.code;
    const inconclusive = (error: unknown): false => {
      try {
        process.stderr.write(
          `${process.env['GITHUB_ACTIONS'] === 'true' ? '::warning::' : ''}` +
            `[permission-bits] probe inconclusive (${String(codeOf(error) ?? 'no errno')}) ` +
            'for WeComAdapter.test.ts; treating permission bits as unenforced, so ' +
            'the attachment cleanup case skips\n',
        );
      } catch {
        // A diagnostic must never fail the file it is meant to explain.
        // 診断メッセージの出力が、それが説明しようとしているテストファイル自体を失敗させてはならない。
      }
      return false;
    };
    const refused = (attempt: () => unknown): boolean => {
      try {
        attempt();
        return false;
      } catch (error) {
        return codeOf(error) === 'EACCES' || inconclusive(error);
      }
    };
    try {
      dir = mkdtempSync(join(tmpdir(), 'wecom-permission-probe-'));
      chmodSync(dir, 0o000);
      const probe = dir;
      return (
        refused(() => readdirSync(probe)) &&
        refused(() => writeFileSync(join(probe, 'probe'), ''))
      );
    } catch (error) {
      return inconclusive(error);
    } finally {
      if (dir !== undefined) {
        try {
          chmodSync(dir, 0o700);
        } catch {
          // Best effort, like the removal below.
          // ベストエフォート（失敗しても無視）。下の削除と同様。
        }
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best effort: a leftover probe must not fail the file.
          // ベストエフォート: 判定用ディレクトリが残ってもテストファイルを失敗させない。
        }
      }
    }
  })();

  // 【補足】削除できないディレクトリ（親を読み取り専用にして作る）が 1 つあっても、ログを出して
  // 残りのディレクトリの削除は続けること（1 件の失敗で後片付け全体が止まらない）。
  // 内部メソッド rememberAttachmentDir/cleanupAllAttachmentDirs を直接呼んで検証する。
  it.skipIf(!permissionBitsEnforced)(
    'continues attachment cleanup when one dir removal fails',
    async () => {
      const parent = join(tmpdir(), 'channel-files');
      mkdirSync(parent, { recursive: true });
      const blockedParent = mkdtempSync(join(parent, 'wecom-blocked-'));
      const firstDir = join(blockedParent, 'first');
      mkdirSync(firstDir);
      chmodSync(blockedParent, 0o500);
      const secondDir = mkdtempSync(join(parent, 'wecom-test-'));
      const channel = new WeComChannel('bot', makeConfig(), makeBridge());
      const harness = channel as unknown as {
        rememberAttachmentDir(
          dir: string,
          messageId?: string,
          routeKey?: string,
        ): void;
        cleanupAllAttachmentDirs(): void;
      };
      harness.rememberAttachmentDir(firstDir, 'msg-first');
      harness.rememberAttachmentDir(secondDir, 'msg-second');
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);

      try {
        harness.cleanupAllAttachmentDirs();

        expect(existsSync(firstDir)).toBe(true);
        expect(existsSync(secondDir)).toBe(false);
        expect(stderr).toHaveBeenCalledWith(
          expect.stringContaining('failed to remove attachment dir'),
        );
      } finally {
        stderr.mockRestore();
        chmodSync(blockedParent, 0o700);
        rmSync(blockedParent, { recursive: true, force: true });
        rmSync(secondDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】prompt 終了通知にメッセージ ID が無くても、セッション ID 経由で添付ディレクトリを特定して削除できること。
  it('removes session attachment dirs when prompt end has no message id', async () => {
    const bridge = makeBridge();
    (bridge.prompt as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise<string>(() => {}),
    );
    const channel = new PromptEndWeComChannel('bot', makeConfig(), bridge);
    await channel.connect();
    const client = lastClient();

    client.emit('message.file', {
      msgid: 'msg-session-cleanup',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'report.txt',
      },
    });

    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(1));
    const prompt = (bridge.prompt as ReturnType<typeof vi.fn>).mock
      .calls[0][1] as string;
    const attachmentPath = prompt.match(/saved to: (.*report\.txt)/)?.[1];
    expect(attachmentPath).toBeDefined();
    expect(existsSync(dirname(attachmentPath!))).toBe(true);

    channel.finishPrompt('alice', 'session-1');

    await vi.waitFor(() =>
      expect(existsSync(dirname(attachmentPath!))).toBe(false),
    );
  });

  // 【補足】受信メッセージ自体に msgid が無い場合でも、prompt 終了時に添付ディレクトリが削除されること。
  it('removes no-message-id attachment dirs when prompt end has no message id', async () => {
    const bridge = makeBridge();
    (bridge.prompt as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise<string>(() => {}),
    );
    const channel = new PromptEndWeComChannel('bot', makeConfig(), bridge);
    await channel.connect();
    const client = lastClient();

    client.emit('message.file', {
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'report.txt',
      },
    });

    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(1));
    const prompt = (bridge.prompt as ReturnType<typeof vi.fn>).mock
      .calls[0][1] as string;
    const attachmentPath = prompt.match(/saved to: (.*report\.txt)/)?.[1];
    expect(attachmentPath).toBeDefined();
    expect(existsSync(dirname(attachmentPath!))).toBe(true);

    channel.finishPrompt('alice', 'session-1');

    await vi.waitFor(() =>
      expect(existsSync(dirname(attachmentPath!))).toBe(false),
    );
  });

  // 【補足】msgid の無い添付がセッション単位で管理されていること。alice の処理を止めたまま bob の prompt が
  // 完了しても alice のファイルは消えず、alice の処理が終わった後に消えること（他人の完了で誤って消さない）。
  it('keeps no-message-id attachment dirs scoped to their session while another session completes', async () => {
    const bridge = makeBridge();
    const channel = new BlockingAliceProcessWeComChannel(
      'bot',
      makeConfig(),
      bridge,
    );
    await channel.connect();
    const client = lastClient();

    client.emit('message.file', {
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'alice.txt',
      },
    });

    await vi.waitFor(() => expect(channelFileDirs()).toHaveLength(1));
    const aliceDir = channelFileDirs().find((dir) =>
      existsSync(join(dir, 'alice.txt')),
    );
    expect(aliceDir).toBeDefined();
    expect(bridge.prompt).not.toHaveBeenCalled();

    client.emit('message.file', {
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'bob' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'bob.txt',
      },
    });

    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(channelFileDirs()).toHaveLength(1));
    expect(existsSync(aliceDir!)).toBe(true);

    channel.releaseAlice();

    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(channelFileDirs()).toHaveLength(0));
  });

  // 【補足】msgid に改行が含まれていてもログには \n とエスケープして出すこと（ログ偽装＝ログインジェクション対策）。
  it('sanitizes message ids before writing drop logs', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    client.emit('message.text', {
      msgid: 'msg-1\nfake log',
      msgtype: 'text',
      chattype: 'single',
      text: { content: 'hello' },
    });

    await vi.waitFor(() =>
      expect(stderr).toHaveBeenCalledWith(
        '[WeCom:bot] dropping message msg-1\\nfake log: missing senderId.\n',
      ),
    );
    stderr.mockRestore();
  });

  // 【補足】セッションの未追跡ディレクトリを消すときに、全メッセージの対応表を走査しないこと（性能対策）。
  // Map の values() を呼ぶと例外になるよう細工し、逆引き表（attachmentMessageByDir）だけで判定していることを確認する。
  // メッセージに紐づく（追跡中の）ディレクトリは残し、未追跡のものだけ消す。
  it('cleans untracked session dirs without scanning every message dir', () => {
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    const untrackedDir = mkdtempSync(join(tmpdir(), 'wecom-untracked-'));
    const trackedDir = mkdtempSync(join(tmpdir(), 'wecom-tracked-'));
    const inspectable = channel as unknown as {
      attachmentDirsBySession: Map<string, string[]>;
      attachmentDirsByMessage: Map<string, string[]>;
      attachmentMessageByDir: Map<string, string>;
      cleanupUntrackedAttachmentDirsForSession(sessionId: string): void;
    };
    const messageDirs = new Map<string, string[]>([['msg-1', [trackedDir]]]);
    messageDirs.values = vi.fn(() => {
      throw new Error('full message-dir scan');
    });
    inspectable.attachmentDirsBySession.set('session-1', [
      trackedDir,
      untrackedDir,
    ]);
    inspectable.attachmentDirsByMessage = messageDirs;
    inspectable.attachmentMessageByDir = new Map([[trackedDir, 'msg-1']]);

    inspectable.cleanupUntrackedAttachmentDirsForSession('session-1');

    expect(existsSync(untrackedDir)).toBe(false);
    expect(existsSync(trackedDir)).toBe(true);
  });

  // 【補足】/status のようなローカルコマンドで処理が完結し prompt が始まらなかった場合も、添付は削除されること。
  it('removes downloaded file attachments when no prompt starts', async () => {
    const bridge = makeBridge();
    const channel = new WeComChannel('bot', makeConfig(), bridge);
    await channel.connect();
    const client = lastClient();

    client.emit('message.file', {
      msgid: 'msg-command-cleanup',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'report.txt',
      },
      text: {
        content: '/status',
      },
    });

    await vi.waitFor(() =>
      expect(client.sendMessage).toHaveBeenCalledWith(
        'alice',
        expect.objectContaining({ msgtype: 'markdown' }),
      ),
    );
    expect(bridge.prompt).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(channelFileDirs()).toHaveLength(0));
  });

  // 【補足】dispatchMode 'collect'（処理中に届いたメッセージを溜め、次にまとめて 1 つの prompt にする）の場合、
  // まとめられた複数メッセージの添付すべてが、その合体 prompt の完了後に削除されること。
  it('removes every collected file attachment after the coalesced prompt finishes', async () => {
    const bridge = makeBridge();
    let finishPrompt: (() => void) | undefined;
    (bridge.prompt as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finishPrompt = () => resolve('');
        }),
    );
    const channel = new WeComChannel(
      'bot',
      makeConfig({ dispatchMode: 'collect' }),
      bridge,
    );
    await channel.connect();
    const client = lastClient();

    client.emit('message.file', {
      msgid: 'msg-active',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'active.txt',
      },
    });
    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(1));

    client.emit('message.file', {
      msgid: 'msg-buffered-1',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'first.txt',
      },
    });
    client.emit('message.file', {
      msgid: 'msg-buffered-2',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'second.txt',
      },
    });

    await vi.waitFor(() => expect(channelFileDirs()).toHaveLength(3));

    finishPrompt?.();

    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(channelFileDirs()).toHaveLength(0));
  });

  // 【補足】collect でまとめられたメッセージに msgid の無いものが混じっていても、その添付も削除されること。
  it('removes no-message-id attachments from a coalesced collect prompt', async () => {
    const bridge = makeBridge();
    let finishFirst: (() => void) | undefined;
    let finishSecond: (() => void) | undefined;
    (bridge.prompt as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishFirst = () => resolve('');
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishSecond = () => resolve('');
          }),
      );
    const channel = new WeComChannel(
      'bot',
      makeConfig({ dispatchMode: 'collect' }),
      bridge,
    );
    await channel.connect();
    const client = lastClient();

    client.emit('message.file', {
      msgid: 'msg-active',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'active.txt',
      },
    });
    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(1));

    client.emit('message.file', {
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'untracked.txt',
      },
    });
    client.emit('message.file', {
      msgid: 'msg-buffered',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'buffered.txt',
      },
    });

    await vi.waitFor(() => expect(channelFileDirs()).toHaveLength(3));

    finishFirst?.();
    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(2));

    finishSecond?.();
    await vi.waitFor(() => expect(channelFileDirs()).toHaveLength(0));
  });

  // 【補足】バッファに溜まっている間のメッセージの添付は、前の prompt が終わっても消さず、
  // 自分たちの合体 prompt が終わるまで残すこと。
  it('keeps buffered attachment files until their coalesced prompt runs', async () => {
    const bridge = makeBridge();
    let finishFirst: (() => void) | undefined;
    let finishSecond: (() => void) | undefined;
    (bridge.prompt as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishFirst = () => resolve('');
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishSecond = () => resolve('');
          }),
      );
    const channel = new WeComChannel(
      'bot',
      makeConfig({ dispatchMode: 'collect' }),
      bridge,
    );
    await channel.connect();
    const client = lastClient();

    client.emit('message.file', {
      msgid: 'msg-active',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'active.txt',
      },
    });
    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(1));

    client.emit('message.file', {
      msgid: 'msg-buffered',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'buffered.txt',
      },
    });

    await vi.waitFor(() => expect(channelFileDirs()).toHaveLength(2));
    const bufferedDir = channelFileDirs().find((dir) =>
      existsSync(join(dir, 'buffered.txt')),
    );
    expect(bufferedDir).toBeDefined();

    finishFirst?.();

    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(2));
    expect(existsSync(join(bufferedDir!, 'buffered.txt'))).toBe(true);

    finishSecond?.();

    await vi.waitFor(() => expect(channelFileDirs()).toHaveLength(0));
  });

  // 【補足】dispatchMode 'inject'（処理中のターンにメッセージを差し込む）でも、添付付きメッセージは差し込まず
  // （queueMidTurnMessage を呼ばず）バッファして次の prompt で渡すこと。理由は下の英語コメントのとおり。
  it('buffers a file attachment mid-turn under inject instead of dropping its path', async () => {
    const bridge = makeBridge();
    const queueMidTurnMessage = vi.fn(() => ({ accepted: true }));
    (
      bridge as unknown as { queueMidTurnMessage: typeof queueMidTurnMessage }
    ).queueMidTurnMessage = queueMidTurnMessage;
    let finishFirst: (() => void) | undefined;
    let finishSecond: (() => void) | undefined;
    (bridge.prompt as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishFirst = () => resolve('');
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishSecond = () => resolve('');
          }),
      );
    const channel = new WeComChannel(
      'bot',
      makeConfig({ dispatchMode: 'inject' }),
      bridge,
    );
    await channel.connect();
    const client = lastClient();

    client.emit('message.file', {
      msgid: 'msg-active',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'active.txt',
      },
    });
    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(1));

    client.emit('message.file', {
      msgid: 'msg-buffered',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'buffered.txt',
      },
    });

    // The mid-turn queue carries text only; injecting the `saved to:` path
    // while the adapter deletes the file would hand the agent a broken path.
    // ターン途中への差し込みキューはテキストしか運べない。`saved to:` のパスを差し込むと、
    // アダプターがそのファイルを（現在のターン終了時に）削除してしまい、エージェントに存在しないパスを渡すことになる。
    await vi.waitFor(() => expect(channelFileDirs()).toHaveLength(2));
    expect(queueMidTurnMessage).not.toHaveBeenCalled();
    const bufferedDir = channelFileDirs().find((dir) =>
      existsSync(join(dir, 'buffered.txt')),
    );
    expect(bufferedDir).toBeDefined();

    finishFirst?.();
    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(2));
    expect(existsSync(join(bufferedDir!, 'buffered.txt'))).toBe(true);

    finishSecond?.();
    await vi.waitFor(() => expect(channelFileDirs()).toHaveLength(0));
  });

  // 【補足】/clear でバッファが破棄されたら、そこに溜まっていたメッセージの添付も削除されること。
  it('removes buffered attachment files when a collect buffer is cleared', async () => {
    const bridge = makeBridge();
    (bridge.prompt as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise<string>(() => {}),
    );
    const channel = new WeComChannel(
      'bot',
      makeConfig({ dispatchMode: 'collect' }),
      bridge,
    );
    await channel.connect();
    const client = lastClient();

    client.emit('message.file', {
      msgid: 'msg-active',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'active.txt',
      },
    });
    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(1));

    client.emit('message.file', {
      msgid: 'msg-buffered',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'buffered.txt',
      },
    });

    await vi.waitFor(() => expect(channelFileDirs()).toHaveLength(2));
    const bufferedDir = channelFileDirs().find((dir) =>
      existsSync(join(dir, 'buffered.txt')),
    );
    expect(bufferedDir).toBeDefined();

    client.emit('message.text', {
      msgid: 'msg-clear',
      msgtype: 'text',
      chattype: 'single',
      from: { userid: 'alice' },
      text: { content: '/clear' },
    });

    await vi.waitFor(() => expect(existsSync(bufferedDir!)).toBe(false));
  });

  // 【補足】合体 prompt の実行中に新たに溜まったファイルは、その合体 prompt の完了で消されず、次の prompt に引き継がれること。
  it('keeps files buffered during a coalesced prompt for the next prompt', async () => {
    const bridge = makeBridge();
    let finishFirst: (() => void) | undefined;
    let finishSecond: (() => void) | undefined;
    let finishThird: (() => void) | undefined;
    (bridge.prompt as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishFirst = () => resolve('');
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishSecond = () => resolve('');
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishThird = () => resolve('');
          }),
      );
    const channel = new WeComChannel(
      'bot',
      makeConfig({ dispatchMode: 'collect' }),
      bridge,
    );
    await channel.connect();
    const client = lastClient();

    client.emit('message.file', {
      msgid: 'msg-active',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'active.txt',
      },
    });
    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(1));

    client.emit('message.file', {
      msgid: 'msg-buffered-1',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'first.txt',
      },
    });
    await vi.waitFor(() => expect(channelFileDirs()).toHaveLength(2));

    finishFirst?.();
    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(2));

    client.emit('message.file', {
      msgid: 'msg-buffered-2',
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'second.txt',
      },
    });
    await vi.waitFor(() => expect(channelFileDirs()).toHaveLength(2));

    finishSecond?.();
    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(3));
    const prompt = (bridge.prompt as ReturnType<typeof vi.fn>).mock
      .calls[2][1] as string;
    const filePath = prompt.match(/saved to: (.*second\.txt)/)?.[1];
    expect(filePath).toBeDefined();
    expect(existsSync(filePath!)).toBe(true);

    finishThird?.();
    await vi.waitFor(() => expect(channelFileDirs()).toHaveLength(0));
  });

  // 【補足】msgid の無いメッセージには合成のメッセージ ID を割り当てて添付ディレクトリを追跡すること。
  it('tracks attachment dirs for messages without msgid by synthetic message id', async () => {
    const bridge = makeBridge();
    (bridge.prompt as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise<string>(() => {}),
    );
    const channel = new WeComChannel('bot', makeConfig(), bridge);
    await channel.connect();

    lastClient().emit('message.file', {
      msgtype: 'file',
      chattype: 'single',
      from: { userid: 'alice' },
      file: {
        url: 'https://example.invalid/file',
        filename: 'no-id.txt',
      },
    });

    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(1));
    const prompt = (bridge.prompt as ReturnType<typeof vi.fn>).mock
      .calls[0][1] as string;
    const filePath = prompt.match(/saved to: (.*no-id\.txt)/)?.[1];
    expect(filePath).toBeDefined();
    expect(existsSync(filePath!)).toBe(true);
    expect(
      Array.from(
        (
          channel as unknown as {
            attachmentDirsByMessage: Map<string, string[]>;
          }
        ).attachmentDirsByMessage.keys(),
      ).some((messageId) => messageId.startsWith('synthetic-')),
    ).toBe(true);
    expect(
      (
        channel as unknown as {
          attachmentDirsWithoutMessageByRoute: Map<string, string[]>;
        }
      ).attachmentDirsWithoutMessageByRoute.size,
    ).toBe(0);

    channel.disconnect();
  });

  // 【補足】ここから送信側のテスト。エージェントの応答テキスト中の [IMAGE: パス] マーカーは本文から取り除き、
  // 画像をアップロード（uploadMedia）→ 画像メッセージ送信（sendMediaMessage）する。
  // ただしインラインコード（`...`）内のマーカーはただの文字列として本文に残すこと。
  it('sends markdown text and local media through the SDK', async () => {
    const parent = join(tmpdir(), 'channel-files');
    mkdirSync(parent, { recursive: true });
    const dir = mkdtempSync(join(parent, 'wecom-test-'));
    const imagePath = join(dir, 'out.png');
    writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    await channel.sendMessage(
      'chat-1',
      `result\n[IMAGE: ${imagePath}]\n\n\`[IMAGE: /tmp/example.png]\``,
    );

    expect(client.sendMessage).toHaveBeenCalledWith('chat-1', {
      msgtype: 'markdown',
      markdown: { content: 'result\n\n`[IMAGE: /tmp/example.png]`' },
    });
    expect(client.uploadMedia).toHaveBeenCalledWith(expect.any(Buffer), {
      type: 'image',
      filename: 'out.png',
    });
    expect(client.sendMediaMessage).toHaveBeenCalledWith(
      'chat-1',
      'image',
      'media-1',
    );
  });

  // 【補足】閉じられていないコードブロック（```）は末尾に ``` を補って閉じ、ブロック内のマーカーは画像として扱わないこと。
  it('closes unclosed fenced code blocks while leaving media markers as text', async () => {
    const parent = join(tmpdir(), 'channel-files');
    mkdirSync(parent, { recursive: true });
    const dir = mkdtempSync(join(parent, 'wecom-test-'));
    const imagePath = join(dir, 'out.png');
    writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const text = `debug:\n\`\`\`text\n[IMAGE: ${imagePath}]`;

    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    await channel.sendMessage('chat-1', text);

    expect(client.uploadMedia).not.toHaveBeenCalled();
    expect(client.sendMediaMessage).not.toHaveBeenCalled();
    expect(client.sendMessage).toHaveBeenCalledWith('chat-1', {
      msgtype: 'markdown',
      markdown: { content: `${text}\n\`\`\`` },
    });
  });

  // 【補足】~~~ で囲んだコードブロック内のマーカーも文字列のまま残すこと。
  it('leaves media markers inside tilde fenced code blocks as text', async () => {
    const parent = join(tmpdir(), 'channel-files');
    mkdirSync(parent, { recursive: true });
    const dir = mkdtempSync(join(parent, 'wecom-test-'));
    const imagePath = join(dir, 'out.png');
    writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const text = `debug:\n~~~text\n[IMAGE: ${imagePath}]\n~~~`;

    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    await channel.sendMessage('chat-1', text);

    expect(client.uploadMedia).not.toHaveBeenCalled();
    expect(client.sendMediaMessage).not.toHaveBeenCalled();
    expect(client.sendMessage).toHaveBeenCalledWith('chat-1', {
      msgtype: 'markdown',
      markdown: { content: text },
    });
  });

  // 【補足】``…`` のような複数バッククォートのインラインコード内のマーカーも文字列のまま残すこと。
  it('leaves media markers inside multi-backtick inline code spans as text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-test-'));
    const filePath = join(dir, 'secret.txt');
    writeFileSync(filePath, 'secret');
    const text = `debug \`\`[FILE: ${filePath}]\`\``;

    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    await channel.sendMessage('chat-1', text);

    expect(client.uploadMedia).not.toHaveBeenCalled();
    expect(client.sendMediaMessage).not.toHaveBeenCalled();
    expect(client.sendMessage).toHaveBeenCalledWith('chat-1', {
      msgtype: 'markdown',
      markdown: { content: text },
    });
  });

  // 【補足】実際の長い応答に近いテスト用 Markdown（packages/channels/base/src/fixtures/ の知識検索結果）を
  // 出典ラベル付きで送り、複数メッセージに分割されても 1) 引用 URL が途中で切れない（各 URL がちょうど 1 チャンクに含まれる）
  // 2) 表の行やヘッダーが崩れない 3) 各チャンク先頭にエスケープ済みラベルが付き 20,000 バイト以下であることを確認する。
  it('sends the synthetic knowledge-search fixture in multiple messages without splitting citation URLs or table rows', async () => {
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const text = readFileSync(
      new URL(
        '../../base/src/fixtures/synthetic-knowledge-search.md',
        import.meta.url,
      ),
      'utf8',
    );
    await channel.sendAttributed('chat-1', text, '[检索😀]');
    const contents = lastClient().sendMessage.mock.calls.map(
      (call) => (call[1] as { markdown: { content: string } }).markdown.content,
    );
    expect(contents.length).toBeGreaterThan(1);
    const urls = [...text.matchAll(/\[来源\]\((https:\/\/[^)]+)\)/gu)].map(
      (match) => match[1]!,
    );
    expect(urls).toHaveLength(12);
    for (const url of urls)
      expect(contents.filter((chunk) => chunk.includes(url))).toHaveLength(1);
    expect(contents.find((chunk) => chunk.includes('示例指标五'))).toContain(
      '| 文档 | 内容摘要 |\n|---|---|',
    );
    for (const chunk of contents) {
      expect(chunk.startsWith('\\[检索😀\\]\n')).toBe(true);
      expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(20_000);
    }
  });

  // 【補足】WeCom の markdown は 1 メッセージ 4096 バイト上限なので、長文は分割して送り、つなげると元に戻ること。
  it('splits long markdown responses before sending', async () => {
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    await channel.sendMessage('chat-1', 'a'.repeat(3900));

    expect(client.sendMessage).toHaveBeenCalledTimes(2);
    const first = client.sendMessage.mock.calls[0]?.[1] as unknown as {
      markdown: { content: string };
    };
    const second = client.sendMessage.mock.calls[1]?.[1] as unknown as {
      markdown: { content: string };
    };
    expect(Buffer.byteLength(first.markdown.content, 'utf8')).toBeLessThan(
      4096,
    );
    expect(Buffer.byteLength(second.markdown.content, 'utf8')).toBeLessThan(
      4096,
    );
    expect(first.markdown.content + second.markdown.content).toBe(
      'a'.repeat(3900),
    );
  });

  // 【補足】出典ラベル（短いもの〜非常に長いもの）付きで、長い中国語＋絵文字・巨大な表・長い行のコードブロックを送ったとき、
  // 分割数と合計サイズが元の長さに比例した上限内に収まり（ラベルが長くても爆発的に増えない）、
  // 各チャンクがラベルで始まり 20,000 バイト以下で、サロゲートペアを壊していない（isWellFormed）こと。
  // `%#` はテストケースの番号に置き換わる。
  it.each(['review', 'S'.repeat(1898), 'S'.repeat(1899), 'S'.repeat(3775)])(
    'plans a bounded attributed batch before sending (%#)',
    async (sourceLabel) => {
      const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
      await channel.connect();
      const client = lastClient();
      const prefix = sourceLabel + '\n';
      for (const text of [
        '中😀'.repeat(10000),
        '|' +
          'h'.repeat(1800) +
          '|\n|---|\n' +
          Array(100)
            .fill('|' + 'y'.repeat(600) + '|')
            .join('\n'),
        '```' +
          'x'.repeat(3800 - prefix.length - 11) +
          '\n' +
          'y'.repeat(30000) +
          '\n```',
      ]) {
        client.sendMessage.mockClear();
        await channel.sendAttributed('chat-1', text, sourceLabel);
        const chunks = client.sendMessage.mock.calls.map(
          (call) =>
            (call[1] as { markdown: { content: string } }).markdown.content,
        );
        expect(chunks.length).toBeLessThanOrEqual(
          4 * Math.ceil(Buffer.byteLength(text) / 3800),
        );
        expect(
          chunks.reduce((total, part) => total + Buffer.byteLength(part), 0),
        ).toBeLessThanOrEqual(4 * Buffer.byteLength(text) + 20000);
        for (const part of chunks) {
          expect(part.startsWith(prefix)).toBe(true);
          expect(Buffer.byteLength(part)).toBeLessThanOrEqual(20000);
          expect(part.isWellFormed()).toBe(true);
        }
        const bodies = chunks.map((part) => part.slice(prefix.length));
        if (text.startsWith('中')) expect(bodies.join('')).toBe(text);
        else
          expect(bodies.join('').match(/y/g)).toHaveLength(
            text.startsWith('|') ? 60000 : 30000,
          );
      }
    },
  );

  // 【補足】出典ラベルは Markdown の特殊文字（[ ] _ *）をエスケープして全チャンクの先頭に繰り返し付け、
  // 各チャンクは 3800 バイト以下に収めること。
  it('extracts media first and repeats an escaped label within every byte-limited chunk', async () => {
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();
    const sourceLabel = '[review_*]';

    await channel.sendAttributed(
      'chat-1',
      Array.from(
        { length: 80 },
        (_, index) => `paragraph ${index}: ${'x'.repeat(80)}`,
      ).join('\n'),
      sourceLabel,
    );

    const chunks = client.sendMessage.mock.calls.map((call) => {
      const message = call[1] as { markdown: { content: string } };
      return message.markdown.content;
    });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.startsWith('\\[review\\_\\*\\]\n')).toBe(true);
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(3800);
    }
  });

  // 【補足】コードブロックが分割される場合も、各チャンクで「ラベル行の次の行頭」にフェンス（``` か ~~~）が来ること
  // （行の途中にフェンスがあると Markdown として認識されない）。
  it('keeps attributed fenced-code openings line-leading in every chunk', async () => {
    const channel = new TestWeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    await channel.sendAttributed(
      'chat-1',
      `\`\`\`text\n${'x'.repeat(40_000)}\n\`\`\``,
      '[review]',
    );

    const chunks = client.sendMessage.mock.calls.map((call) => {
      const message = call[1] as { markdown: { content: string } };
      return message.markdown.content;
    });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk).toMatch(/^\\\[review\\\]\n(?:```|~~~)/u);
    }
  });

  // 【補足】分割処理で長い文字列を Array.from で丸ごと配列化しないこと（性能・メモリ対策の回帰テスト）。
  it('splits long markdown responses without array-copying the remaining line', async () => {
    const arrayFrom = vi.spyOn(Array, 'from');
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();

    await channel.sendMessage('chat-1', 'a'.repeat(3900));

    expect(
      arrayFrom.mock.calls.some(
        ([value]) => typeof value === 'string' && value.length > 100,
      ),
    ).toBe(false);
    arrayFrom.mockRestore();
  });

  // 【補足】コードブロックの途中で分割するときは、各チャンクで ``` を閉じ、次のチャンクで言語指定付きで開き直すこと
  // （各チャンクの ``` の数が偶数＝対応が取れている）。
  it('keeps fenced code blocks balanced across markdown chunks', async () => {
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();
    const text = `intro\n\`\`\`ts\n${'a'.repeat(40_000)}\n\`\`\`\noutro`;

    await channel.sendMessage('chat-1', text);

    const chunks = client.sendMessage.mock.calls.map((call) => {
      const message = call[1] as { markdown: { content: string } };
      return message.markdown.content;
    });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(3800);
      expect((chunk.match(/```/g) ?? []).length % 2).toBe(0);
    }
    expect(chunks[0]).toBe('intro\n');
    expect(chunks[1]).toMatch(/^```ts\n/);
    expect(chunks[1]).toMatch(/\n```$/);
    expect(chunks[1]).toMatch(/^```/);
    expect(chunks.at(-1)).toContain('outro');
  });

  // 【補足】1 行が非常に長く行の途中で分割される場合も、``` の対応が崩れないこと。
  it('keeps fenced code blocks balanced when a long line is split', async () => {
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();
    const text = `${'a'.repeat(3790)}\`\`\`${'b'.repeat(100)}\`\`\`outro`;

    await channel.sendMessage('chat-1', text);

    const chunks = client.sendMessage.mock.calls.map((call) => {
      const message = call[1] as { markdown: { content: string } };
      return message.markdown.content;
    });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(3800);
      expect((chunk.match(/```/g) ?? []).length % 2).toBe(0);
    }
    expect(chunks.join('')).toContain('outro');
  });

  // 【補足】``` のコードブロック内にある ~~~ を、分割時に誤ってフェンスとして扱わない（フェンスの種類を取り違えない）こと。
  // ブロック内のマーカーも画像として送らない。
  it('does not switch fence type when splitting a long fenced line', async () => {
    const parent = join(tmpdir(), 'channel-files');
    mkdirSync(parent, { recursive: true });
    const dir = mkdtempSync(join(parent, 'wecom-test-'));
    const imagePath = join(dir, 'out.png');
    writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();
    const text = `intro\n\`\`\`text\n${'a'.repeat(3790)}~~~[IMAGE: ${imagePath}]${'b'.repeat(100)}\n\`\`\``;

    await channel.sendMessage('chat-1', text);

    const chunks = client.sendMessage.mock.calls.map((call) => {
      const message = call[1] as { markdown: { content: string } };
      return message.markdown.content;
    });
    expect(client.uploadMedia).not.toHaveBeenCalled();
    expect(client.sendMediaMessage).not.toHaveBeenCalled();
    expect(chunks.length).toBeGreaterThan(1);
    expect((chunks.join('\n').match(/~~~/g) ?? []).length).toBe(1);
    for (const chunk of chunks) {
      expect((chunk.match(/```/g) ?? []).length % 2).toBe(0);
    }
  });

  // 【補足】相対パスの画像はチャネル設定の cwd を基準に解決し、O_NOFOLLOW（シンボリックリンクを辿らない）で開いて、
  // 同じファイルハンドルで stat・読み込み・close すること（確認と読み込みの間にファイルを差し替える TOCTOU 攻撃の防止）。
  it('resolves relative outbound image paths from channel cwd', async () => {
    const parent = join(tmpdir(), 'channel-files');
    mkdirSync(parent, { recursive: true });
    const dir = mkdtempSync(join(parent, 'wecom-test-'));
    writeFileSync(join(dir, 'out.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const channel = new WeComChannel(
      'bot',
      makeConfig({ cwd: dir }),
      makeBridge(),
    );
    await channel.connect();
    const client = lastClient();

    await channel.sendMessage('chat-1', '[IMAGE: out.png]');

    expect(mocks.open).toHaveBeenCalledWith(
      realpathSync(join(dir, 'out.png')),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    const handle = mocks.openHandles.at(-1);
    expect(handle?.stat).toHaveBeenCalled();
    expect(handle?.readFile).toHaveBeenCalled();
    expect(handle?.close).toHaveBeenCalled();
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(client.uploadMedia).toHaveBeenCalledWith(expect.any(Buffer), {
      type: 'image',
      filename: 'out.png',
    });
    expect(client.sendMediaMessage).toHaveBeenCalledWith(
      'chat-1',
      'image',
      'media-1',
    );
  });

  // 【補足】1 枚目のアップロードが media_id を返さなくても、ログを出して 2 枚目は送ること。
  it('logs and sends later media when one upload returns no media id', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const parent = join(tmpdir(), 'channel-files');
    mkdirSync(parent, { recursive: true });
    const dir = mkdtempSync(join(parent, 'wecom-test-'));
    writeFileSync(
      join(dir, 'first.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );
    writeFileSync(
      join(dir, 'second.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );
    const channel = new WeComChannel(
      'bot',
      makeConfig({ cwd: dir }),
      makeBridge(),
    );
    await channel.connect();
    const client = lastClient();
    client.uploadMedia = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ media_id: 'media-2' });

    await channel.sendMessage(
      'chat-1',
      '[IMAGE: first.png]\n[IMAGE: second.png]',
    );

    expect(client.uploadMedia).toHaveBeenCalledTimes(2);
    expect(client.sendMediaMessage).toHaveBeenCalledTimes(1);
    expect(client.sendMediaMessage).toHaveBeenCalledWith(
      'chat-1',
      'image',
      'media-2',
    );
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('upload returned no media_id'),
    );
    stderr.mockRestore();
  });

  // 【補足】1 枚目の画像送信がレート制限などで失敗しても 2 枚目は送り、最後に失敗件数をまとめてログに出すこと
  // （テキストは既に届いている可能性がある旨も含める）。
  it('logs and sends later media when one media send fails', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const parent = join(tmpdir(), 'channel-files');
    mkdirSync(parent, { recursive: true });
    const dir = mkdtempSync(join(parent, 'wecom-test-'));
    writeFileSync(
      join(dir, 'first.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );
    writeFileSync(
      join(dir, 'second.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );
    const channel = new WeComChannel(
      'bot',
      makeConfig({ cwd: dir }),
      makeBridge(),
    );
    await channel.connect();
    const client = lastClient();
    client.uploadMedia = vi
      .fn()
      .mockResolvedValueOnce({ media_id: 'media-1' })
      .mockResolvedValueOnce({ media_id: 'media-2' });
    client.sendMediaMessage = vi
      .fn()
      .mockRejectedValueOnce({
        errcode: 45009,
        errmsg: 'api freq out of limit',
      })
      .mockResolvedValueOnce({ headers: { req_id: 'media-req-2' } });

    await channel.sendMessage(
      'chat-1',
      '[IMAGE: first.png]\n[IMAGE: second.png]',
    );

    expect(client.uploadMedia).toHaveBeenCalledTimes(2);
    expect(client.sendMediaMessage).toHaveBeenCalledTimes(2);
    expect(client.sendMediaMessage).toHaveBeenLastCalledWith(
      'chat-1',
      'image',
      'media-2',
    );
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        'media send failed for image: errcode=45009 errmsg=api freq out of limit',
      ),
    );
    expect(stderr).toHaveBeenCalledWith(
      '[WeCom:bot] 1 media send(s) failed (markdown text may already be delivered): image: errcode=45009 errmsg=api freq out of limit\n',
    );
    stderr.mockRestore();
  });

  // 【補足】このチャネルが対応しない [FILE: ...] マーカーはアップロードせず、本文のまま送ること。
  it('leaves unsupported media markers in markdown text', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const dir = mkdtempSync(join(tmpdir(), 'wecom-test-'));
    const filePath = join(dir, 'secret.txt');
    writeFileSync(filePath, 'secret');
    const channel = new WeComChannel(
      'bot',
      makeConfig({ cwd: dir }),
      makeBridge(),
    );
    await channel.connect();
    const client = lastClient();
    stderr.mockClear();

    await channel.sendMessage('chat-1', `[FILE: ${filePath}]`);

    expect(client.uploadMedia).not.toHaveBeenCalled();
    expect(client.sendMediaMessage).not.toHaveBeenCalled();
    expect(client.sendMessage).toHaveBeenCalledWith('chat-1', {
      msgtype: 'markdown',
      markdown: { content: `[FILE: ${filePath}]` },
    });
    expect(stderr).not.toHaveBeenCalled();
    stderr.mockRestore();
  });

  // 【補足】モデルが出力した画像パスが許可ディレクトリ（channel-files 配下）の外（例: cwd の .env）なら送らないこと。
  // プロンプトインジェクションでモデルに秘密ファイルを送信させる攻撃を防ぐ。
  it('skips model-emitted image paths outside the channel file directory', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const dir = mkdtempSync(join(tmpdir(), 'wecom-cwd-'));
    const secretPath = join(dir, '.env');
    writeFileSync(secretPath, 'OPENAI_API_KEY=sk-secret');
    const channel = new WeComChannel(
      'bot',
      makeConfig({ cwd: dir }),
      makeBridge(),
    );
    await channel.connect();
    const client = lastClient();

    await channel.sendMessage('chat-1', `[IMAGE: ${secretPath}]`);

    expect(client.uploadMedia).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('outside allowed outbound directory'),
    );
    expect(stderr).not.toHaveBeenCalledWith(
      expect.stringContaining(secretPath),
    );
    stderr.mockRestore();
  });

  // 【補足】許可ディレクトリ（channel-files）がファイルになっているなど準備できない場合、送信せずエラーをログに出すこと。
  it('reports unsafe channel file directory setup failures', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const parent = join(tmpdir(), 'channel-files');
    writeFileSync(parent, 'not a directory');
    const dir = mkdtempSync(join(tmpdir(), 'wecom-cwd-'));
    const imagePath = join(dir, 'out.png');
    writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const channel = new WeComChannel(
      'bot',
      makeConfig({ cwd: dir }),
      makeBridge(),
    );
    await channel.connect();
    const client = lastClient();

    await channel.sendMessage('chat-1', `[IMAGE: ${imagePath}]`);

    expect(client.uploadMedia).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('Cannot prepare outbound media directory'),
    );
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('channel-files'),
    );
    stderr.mockRestore();
  });

  // 【補足】一時ディレクトリを差し替えている場合、固定の /tmp/channel-files を許可ディレクトリとして扱わないこと。
  // 本来の一時ディレクトリが /tmp の環境では区別できないのでスキップする。
  it('does not allow a hardcoded /tmp channel-files fallback', async () => {
    if (realTmpDir === '/tmp') return;

    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const parent = '/tmp/channel-files';
    mkdirSync(parent, { recursive: true });
    const dir = mkdtempSync(join(parent, 'wecom-test-'));
    const imagePath = join(dir, 'out.png');
    writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const channel = new WeComChannel('bot', makeConfig(), makeBridge());
    await channel.connect();
    const client = lastClient();

    try {
      await channel.sendMessage('chat-1', `[IMAGE: ${imagePath}]`);

      expect(client.uploadMedia).not.toHaveBeenCalled();
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('outside allowed outbound directory'),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
      stderr.mockRestore();
    }
  });

  // 【補足】index.ts の plugin が channelType 'wecom' で、必須項目が botId と secret であること。
  it('registers the wecom plugin with botId and secret fields', () => {
    expect(plugin.channelType).toBe('wecom');
    expect(plugin.requiredConfigFields).toEqual(['botId', 'secret']);
  });
});
