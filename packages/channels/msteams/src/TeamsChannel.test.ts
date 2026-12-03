import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Activity } from '@microsoft/agents-activity';
import type {
  Request,
  WebResponse,
  TurnContext,
} from '@microsoft/agents-hosting';
import type { ChannelAgentBridge, Envelope } from '@qwen-code/channel-base';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_BODY_BYTES } from './ingress.js';
import type {
  TeamsConfig,
  TeamsHost,
  TeamsInboundEvent,
  TeamsReferenceStore,
} from './types.js';

// 【補足】このファイルの役割: TeamsChannel.ts（Microsoft Teams 用チャネルアダプター）の単体テスト。
// TeamsChannel はスタンドアロン（自前の HTTP サーバーで Webhook を受ける）とホスト（外部ゲートウェイが
// TeamsHost のフックで永続化・認可・再送制御を担う）の 2 モードで動く。主な検証観点:
//   1. 受付（acceptInbound）が永続化されるまで HTTP の ACK（200）を返さない／失敗時は 503
//   2. 認証は必ず SDK で行い、呼び出し側が渡した身元情報を信用しない
//   3. 送信はチャンク単位で host.beforeSend() による認可再確認と受領記録（onSendReceipt）を行い、
//      配信状態を sent / known_failed（確実に未送信）/ unknown（送ったか不明）に分類する
//   4. 停止（disconnect）後や認可取り消し後は送信・プロンプト実行をしない
//   5. スタンドアロンの HTTP サーバーの入力検証と重複排除
// モック方針: 基底クラス ChannelBase（channel-base）と Microsoft SDK の CloudAdapter を差し替え、
// 認証・ターン処理・送信（continueConversation）の挙動をテストごとに制御する。

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される変数を作る仕組み。vi.mock() は
// ファイル先頭へ巻き上げ（hoist）られるため、普通の const をファクトリ内で参照すると未初期化になる。
//   inbound: ChannelBase.handleInbound()（エージェントへの受け渡し）の代役
//   authorize / process / send: CloudAdapter の JWT 認証・ターン処理・continueConversation の代役
//   activity: 送信時の sendActivity()（Teams への 1 メッセージ送信）の代役
//   promptId: 実行中の応答が紐づくメッセージ ID（getResponseMessageId）の代役
//   cancel: 実行中プロンプトのキャンセル要求の代役
//   constructBase: 基底クラスのコンストラクタが呼ばれたかの記録用
const mocks = vi.hoisted(() => ({
  inbound: vi.fn(),
  authorize: vi.fn(),
  process: vi.fn(),
  send: vi.fn(),
  activity: vi.fn(),
  promptId: vi.fn(),
  cancel: vi.fn(),
  constructBase: vi.fn(),
}));
// 【補足】channel-base を最小限の偽 ChannelBase に置き換える。本物のセッション管理やキューを動かさず、
// TeamsChannel 固有の処理（受付・送信・ホストフック）だけを検証するため。
// canStartInboundTurn() を持たせているのは、新しい channel-base（スタンドアロン対応版）を装うため
// （最初のテストではこれを一時的に消して古い版を再現する）。
vi.mock('@qwen-code/channel-base', () => ({
  getGlobalQwenDir: () => '/unused',
  ChannelBase: class {
    constructor(
      protected name: string,
      _config: unknown,
      protected bridge: ChannelAgentBridge,
    ) {
      mocks.constructBase();
    }
    handleInbound(envelope: Envelope): Promise<void> {
      return mocks.inbound.call(this, envelope) as Promise<void>;
    }
    formatAttributedText(text: string, label?: string): string {
      return label ? `${label} ${text}` : text;
    }
    canStartInboundTurn(): boolean {
      return true;
    }
    registerCancelCommand(): void {}
    getResponseMessageId(): string | undefined {
      return mocks.promptId() as string | undefined;
    }
    setBridge(bridge: ChannelAgentBridge): void {
      this.bridge = bridge;
    }
    requestActivePromptCancellation(): Promise<boolean> {
      return mocks.cancel() as Promise<boolean>;
    }
  },
}));
// 【補足】Microsoft SDK は本物を読み込み（importOriginal）、CloudAdapter クラスだけを差し替える。
// これで Microsoft のサーバーへの JWT 検証やトークン取得・送信の通信が発生しない。
vi.mock('@microsoft/agents-hosting', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@microsoft/agents-hosting')>();
  return {
    ...original,
    CloudAdapter: class {
      onTurnError?: unknown;
      authorizeRequest = mocks.authorize;
      process = mocks.process;
      continueConversation = mocks.send;
    },
  };
});

import {
  TeamsChannel,
  TeamsDeliveryError,
  splitTeamsText,
} from './TeamsChannel.js';
import { normalizeActivity } from './activity.js';
import { createTeamsIngress } from './index.js';

// 【補足】テスト用のチャネル設定。認証情報はダミーで、ポリシーはすべて open（認可で弾かれないように）。
// `TeamsConfig & Record<string, unknown>` は交差型（intersection type）で、TeamsConfig の型を満たしつつ
// 任意の追加キーも許す（Java の型システムにはない表現）。
const config: TeamsConfig & Record<string, unknown> = {
  type: 'msteams',
  token: '',
  appId: 'bot-app',
  appPassword: 'test-only',
  tenantId: 'tenant-a',
  approvalMode: 'default',
  allowedUsers: [],
  sessionScope: 'chat_thread',
  cwd: '/unused',
  privatePolicy: 'open',
  groupPolicy: 'open',
  groups: {},
};
// 【補足】テスト用ヘルパー群:
//   body(): Teams から届く Webhook 本文（個人チャットの 'hello' メッセージ）
//   event(): body() を activity.ts の normalizeActivity() で正規化した受信イベント（ID 指定可）
//   deferred(): 外から resolve できる Promise。非同期処理を途中で止めて状態を観察するために使う
//   setup(): ホストモードのチャネルを作る（フックはすべて成功する vi.fn()、必要なものだけ上書き可）
//   standalone(): ホストなし（自前 HTTP サーバー、webhookPort: 0 = OS が空きポートを割り当て）のチャネルを作る
//   boundPort(): スタンドアロンの内部 server が実際に listen しているポート番号を取り出す
//   complete(): ChannelBase から呼ばれる protected な onResponseComplete()（最終応答の送信）を直接呼ぶ
// boundPort/complete の `as unknown as {...}` は private/protected メンバーにテストから触るための型キャスト。
function body(id = 'message-1'): Record<string, unknown> {
  return {
    type: 'message',
    id,
    channelId: 'msteams',
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    from: { id: 'teams-user', aadObjectId: 'user-a' },
    recipient: { id: '28:bot-app' },
    conversation: {
      id: 'chat-1',
      conversationType: 'personal',
      tenantId: 'tenant-a',
    },
    channelData: { tenant: { id: 'tenant-a' } },
    text: 'hello',
  };
}
function event(id = 'message-1'): TeamsInboundEvent {
  return normalizeActivity('teams', config, Activity.fromObject(body(id)))!;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function setup(hostOverride: Partial<TeamsHost> = {}) {
  const host: TeamsHost = {
    beforePrompt: vi.fn(async () => {}),
    onPromptSettled: vi.fn(async () => {}),
    acceptInbound: vi.fn(async () => {}),
    beforeSend: vi.fn(async () => {}),
    onSendReceipt: vi.fn(async () => {}),
    ...hostOverride,
  };
  const references: TeamsReferenceStore = {
    get: vi.fn(async () => undefined),
    set: vi.fn(async () => {}),
  };
  const channel = new TeamsChannel('teams', config, {} as ChannelAgentBridge, {
    host,
    referenceStore: references,
  });
  return { channel, host, references };
}

function standalone(
  configOverride: Partial<TeamsConfig & Record<string, unknown>> = {},
) {
  const references: TeamsReferenceStore = {
    get: vi.fn(async () => undefined),
    set: vi.fn(async () => {}),
  };
  const channel = new TeamsChannel(
    'teams',
    { ...config, webhookPort: 0, ...configOverride },
    {} as ChannelAgentBridge,
    { referenceStore: references },
  );
  return { channel, references };
}

function boundPort(channel: TeamsChannel): number {
  const address = (
    channel as unknown as {
      server?: { address(): AddressInfo | string | null };
    }
  ).server?.address();
  if (!address || typeof address === 'string')
    throw new Error('Teams listener is not bound.');
  return address.port;
}

function complete(
  channel: TeamsChannel,
  chatId: string,
  text: string,
  segment?: unknown,
): Promise<void> {
  return (
    channel as unknown as {
      onResponseComplete: (
        chatId: string,
        text: string,
        sessionId: string,
        segment?: unknown,
      ) => Promise<void>;
    }
  ).onResponseComplete(chatId, text, 'session-1', segment);
}

// 【補足】各テストの前にモックの呼び出し履歴を消し、既定の「すべて成功する」挙動に戻す:
//   - authorize: 認証成功として request.user を設定して next() を呼ぶ
//   - process: 本文を Activity にしてチャネルのロジック（受付処理）を実行し、200 を返す
//   - send: continueConversation として、sendActivity を差し込んだ文脈でロジックを実行する
//   - activity: Teams が受領 ID 'platform-receipt' を返したことにする
beforeEach(() => {
  vi.clearAllMocks();
  mocks.inbound.mockResolvedValue(undefined);
  mocks.promptId.mockReturnValue(undefined);
  mocks.cancel.mockResolvedValue(true);
  mocks.activity.mockResolvedValue({ id: 'platform-receipt' });
  mocks.authorize.mockImplementation(
    async (request: Request, _response: WebResponse, next: () => void) => {
      request.user = { aud: config.appId };
      next();
    },
  );
  mocks.process.mockImplementation(
    async (
      request: Request,
      response: WebResponse,
      logic: (context: Pick<TurnContext, 'activity'>) => Promise<void>,
    ) => {
      await logic({ activity: Activity.fromObject(request.body!) });
      response.status(200).end();
    },
  );
  mocks.send.mockImplementation(
    async (
      _appId: string,
      _reference: unknown,
      logic: (context: {
        sendActivity: () => Promise<{ id: string }>;
      }) => Promise<void>,
    ) => {
      await logic({ sendActivity: mocks.activity });
    },
  );
});

// 【補足】TeamsChannel とホスト（TeamsHost）との約束事（契約）と、送信・受付の安全性を検証するテスト群。
describe('Teams host contract', () => {
  // 【補足】古い channel-base（0.23.0）には canStartInboundTurn() がなく、停止後にキュー待ちのターンを
  // 止められない。そのため基底クラスのプロトタイプからメソッドを一時的に削除して古い版を再現し、
  // ホストなし（スタンドアロン）ではコンストラクタが例外、ホストありなら成功することを確認する。
  // finally でプロパティを元に戻し、他のテストへ影響しないようにしている。
  it('requires a host when the base lacks standalone lifecycle guards', () => {
    const basePrototype = Object.getPrototypeOf(
      TeamsChannel.prototype,
    ) as object;
    const descriptor = Object.getOwnPropertyDescriptor(
      basePrototype,
      'canStartInboundTurn',
    );
    expect(descriptor).toBeDefined();
    Reflect.deleteProperty(basePrototype, 'canStartInboundTurn');
    try {
      expect(
        () => new TeamsChannel('teams', config, {} as ChannelAgentBridge),
      ).toThrow('channel-base 0.23.0 requires a host');
      expect(() => setup()).not.toThrow();
    } finally {
      Object.defineProperty(basePrototype, 'canStartInboundTurn', descriptor!);
    }
  });

  it('permits standalone mode when the base has lifecycle guards', () => {
    expect(
      () => new TeamsChannel('teams', config, {} as ChannelAgentBridge),
    ).not.toThrow();
  });

  // 【補足】host.acceptInbound()（永続化）が終わるまで HTTP 応答を返さないこと、かつ HTTP 処理の中では
  // エージェント実行（mocks.inbound）を始めないことを確認する。永続化前に 200 を返すと、クラッシュ時に
  // メッセージが失われても Bot Service は再送しない。done フラグで「まだ応答していない」ことを観察している。
  it('awaits durable acceptance before ACK and does not execute at the HTTP boundary', async () => {
    const durable = deferred();
    const { channel, host } = setup({
      acceptInbound: vi.fn(() => durable.promise),
    });
    await channel.connect();
    let done = false;
    const response = channel
      .handleWebhook({ headers: {}, body: body() })
      .then((result) => {
        done = true;
        return result;
      });
    await vi.waitFor(() => expect(host.acceptInbound).toHaveBeenCalledOnce());
    expect(done).toBe(false);
    expect(mocks.inbound).not.toHaveBeenCalled();
    durable.resolve();
    expect((await response).status).toBe(200);
    await channel.disconnect();
  });

  // 【補足】永続化に失敗したら 503 を返し（Bot Service に再送させる）、実行もしないことを確認する。
  it('does not acknowledge a failed durable write', async () => {
    const { channel } = setup({
      acceptInbound: vi.fn(async () => {
        throw new Error('database unavailable');
      }),
    });
    await channel.connect();
    expect(
      (await channel.handleWebhook({ headers: {}, body: body() })).status,
    ).toBe(503);
    expect(mocks.inbound).not.toHaveBeenCalled();
  });

  // 【補足】認証は通っても他テナントのメッセージは 400（恒久的な拒否 = 再送しても無駄）で、受付もしない。
  it('permanently rejects authenticated cross-tenant messages without accepting them', async () => {
    const { channel, host } = setup();
    await channel.connect();
    const result = await channel.handleWebhook({
      headers: {},
      body: { ...body(), channelData: { tenant: { id: 'other-tenant' } } },
    });
    expect(result.status).toBe(400);
    expect(host.acceptInbound).not.toHaveBeenCalled();
  });

  // 【補足】呼び出し側が本文に user（認証済みの身元情報）を混ぜても、それを信用せず SDK の認証を必ず通すこと。
  // 認証が 401 を返したら process も受付も行わず、authorize に渡されたリクエストの user は未設定のままであること。
  it('never accepts a caller-supplied identity instead of SDK authentication', async () => {
    const { channel, host } = setup();
    mocks.authorize.mockImplementation(
      async (_request: Request, response: WebResponse) => {
        response.status(401).end();
      },
    );
    await channel.connect();
    const response = await channel.handleWebhook({
      headers: {},
      body: { ...body(), user: { aud: config.appId } },
    });
    expect(response.status).toBe(401);
    expect(mocks.process).not.toHaveBeenCalled();
    expect(host.acceptInbound).not.toHaveBeenCalled();
    expect(mocks.authorize.mock.calls[0][0].user).toBeUndefined();
  });

  // 【補足】1 件目（first）の処理が waiting で止まっている間に 2 件目（cancel などの制御メッセージ）を
  // 処理でき、それぞれの送信が自分のイベントに紐づく（取り違えない）ことを確認する。
  // TeamsChannel は AsyncLocalStorage で「今どのイベントを処理中か」を非同期の流れごとに保持している。
  // mockImplementation に `function (this: TeamsChannel, ...)` を使うのは、アロー関数と違い
  // 呼び出し時の this（チャネル自身）を受け取れるため。
  it('keeps per-event targets and permits controls while another prompt is pending', async () => {
    const waiting = deferred();
    const { channel, host } = setup();
    await channel.connect();
    mocks.inbound.mockImplementation(async function (
      this: TeamsChannel,
      envelope: Envelope,
    ) {
      if (envelope.messageId === event('first').eventId) await waiting.promise;
      await this.sendMessage(envelope.chatId, envelope.messageId!);
    });
    const first = channel.dispatchPersisted(event('first'));
    await vi.waitFor(() => expect(mocks.inbound).toHaveBeenCalledOnce());
    await channel.dispatchPersisted(event('cancel'));
    expect(host.beforeSend).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({ eventId: event('cancel').eventId }),
      }),
    );
    waiting.resolve();
    await first;
    expect(host.beforeSend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({ eventId: event('first').eventId }),
      }),
    );
  });

  // 【補足】13 KiB のテキストは 12 KiB 上限で 2 チャンクに分かれる。チャンクごとに beforeSend（認可確認）と
  // 送信が行われ、Teams の受領 ID とチャンク番号が onSendReceipt に記録されることを確認する。
  it('guards each chunk and preserves platform receipts', async () => {
    const { channel, host } = setup();
    await channel.connect();
    await channel.sendEventText(event(), 'x'.repeat(13 * 1024));
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(host.beforeSend).toHaveBeenCalledTimes(2);
    expect(host.onSendReceipt).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        state: 'sent',
        platformMessageId: 'platform-receipt',
        chunkIndex: 0,
        chunkCount: 2,
      }),
    );
    expect(host.onSendReceipt).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ state: 'sent', chunkIndex: 1 }),
    );
  });

  // 【補足】1 チャンク目の送信後に認可が取り消された（2 回目の beforeSend が reject）場合、
  // 2 チャンク目は送らず known_failed（確実に未送信）として記録・例外にすることを確認する。
  it('does not send when authorization changes between chunks', async () => {
    const guard = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('revoked'));
    const { channel, host } = setup({ beforeSend: guard });
    await channel.connect();
    await expect(
      channel.sendEventText(event(), 'x'.repeat(13 * 1024)),
    ).rejects.toMatchObject({ state: 'known_failed' });
    expect(mocks.activity).toHaveBeenCalledOnce();
    expect(host.onSendReceipt).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'known_failed', chunkIndex: 1 }),
    );
  });

  // 【補足】ホストがクラッシュ復旧などで途中から送り直すケース。手順:
  //   1. 25,000 文字（3 チャンク）を送ろうとし、2 チャンク目の beforeSend を失敗させる → 1 チャンク目のみ送信
  //   2. startChunkIndex: 1 で再開 → 2・3 チャンク目を送信（合計 3 回の送信）
  // 再開時もチャンク番号・総数（3）・元の全文・元のイベントが最初と同じで渡ることを確認する
  // （ホストが「どこまで送ったか」を正しく照合できるようにするため）。
  it('resumes a host-confirmed reply prefix with the original chunk metadata', async () => {
    let rejectSecondChunk = true;
    const { channel, host } = setup({
      beforeSend: vi.fn(async (context) => {
        if (context.chunkIndex === 1 && rejectSecondChunk) {
          throw new Error('Host temporarily unavailable');
        }
      }),
    });
    await channel.connect();
    const fullText = 'x'.repeat(25_000);
    await expect(
      channel.sendEventText(event(), fullText, 'response'),
    ).rejects.toMatchObject({ state: 'known_failed' });
    expect(mocks.activity).toHaveBeenCalledOnce();
    rejectSecondChunk = false;
    await channel.sendEventText(event(), fullText, 'response', {
      startChunkIndex: 1,
    });
    expect(mocks.activity).toHaveBeenCalledTimes(3);
    expect(
      vi
        .mocked(host.beforeSend)
        .mock.calls.map(([context]) => context.chunkIndex),
    ).toEqual([0, 1, 1, 2]);
    expect(
      vi
        .mocked(host.onSendReceipt)
        .mock.calls.map(([receipt]) => [receipt.chunkIndex, receipt.state]),
    ).toEqual([
      [0, 'sent'],
      [1, 'known_failed'],
      [1, 'sent'],
      [2, 'sent'],
    ]);
    for (const [context] of vi.mocked(host.beforeSend).mock.calls) {
      expect(context.fullText).toBe(fullText);
      expect(context.chunkCount).toBe(3);
      expect(context.event).toEqual(event());
    }
  });

  // 【補足】不正な startChunkIndex（負数・小数・NaN・無限大・チャンク数以上の 1）は、
  // beforeSend も送信も行う前に known_failed で拒否されることを確認する。
  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 1])(
    'rejects invalid startChunkIndex %s before contacting the platform',
    async (startChunkIndex) => {
      const { channel, host } = setup();
      await channel.connect();
      await expect(
        channel.sendEventText(event(), 'one chunk', 'response', {
          startChunkIndex,
        }),
      ).rejects.toMatchObject({ state: 'known_failed' });
      expect(host.beforeSend).not.toHaveBeenCalled();
      expect(mocks.send).not.toHaveBeenCalled();
    },
  );

  // 【補足】送信を試みた後のエラー（例: サーバーは受け取ったがタイムアウト）や、受領記録（onSendReceipt）の
  // 保存失敗は「届いたか不明（unknown）」に分類し、自動で再送しないことを確認する。
  // 再送すると同じメッセージが Teams に二重投稿される恐れがあるため。
  it('classifies send timeout or receipt persistence loss as unknown without retrying', async () => {
    const { channel, host } = setup();
    await channel.connect();
    mocks.send.mockImplementationOnce(
      async (
        _appId: string,
        _reference: unknown,
        logic: (context: {
          sendActivity: () => Promise<never>;
        }) => Promise<void>,
      ) => {
        await logic({
          sendActivity: async () => {
            throw new Error('timeout after server accepted');
          },
        });
      },
    );
    await expect(channel.sendEventText(event(), 'reply')).rejects.toMatchObject(
      { state: 'unknown' },
    );
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(host.onSendReceipt).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'unknown' }),
    );
    vi.mocked(host.onSendReceipt).mockRejectedValueOnce(
      new Error('receipt store unavailable'),
    );
    await expect(channel.sendEventText(event(), 'reply')).rejects.toMatchObject(
      { state: 'unknown' },
    );
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  // 【補足】(1) 検証されていない Envelope を handleInbound() で直接注入できない、
  // (2) チャネルと整合しないイベント（他テナント）は dispatchPersisted() で拒否される、
  // (3) disconnect 後は送信しない（known_failed）、の 3 点を確認する。
  it('rejects replay from another bot route and blocks sends after disconnect', async () => {
    const { channel } = setup();
    await channel.connect();
    await expect(channel.handleInbound(event().envelope)).rejects.toThrow(
      'authenticated',
    );
    await expect(
      channel.dispatchPersisted({ ...event(), tenantId: 'other-tenant' }),
    ).rejects.toThrow('does not match');
    await channel.disconnect();
    await expect(channel.sendEventText(event(), 'reply')).rejects.toMatchObject(
      { state: 'known_failed' },
    );
    expect(mocks.send).not.toHaveBeenCalled();
  });

  // 【補足】ブリッジの prompt()（エージェント実行）の直前に host.beforePrompt()（「送信中」状態の永続化）を
  // 待ち、完了後に onPromptSettled() へ結果（completed と最終テキスト）を通知することを確認する。
  // beforePrompt を deferred で止めている間は prompt が呼ばれないことも見ている。
  it('awaits prompt submission state and persists its outcome before delivering', async () => {
    const submitting = deferred();
    const prompt = vi.fn(async () => 'final text');
    const host: TeamsHost = {
      acceptInbound: vi.fn(async () => {}),
      beforeSend: vi.fn(async () => {}),
      onSendReceipt: vi.fn(async () => {}),
      beforePrompt: vi.fn(() => submitting.promise),
      onPromptSettled: vi.fn(async () => {}),
    };
    const channel = new TeamsChannel(
      'teams',
      config,
      { prompt } as unknown as ChannelAgentBridge,
      {
        host,
        referenceStore: { get: async () => undefined, set: async () => {} },
      },
    );
    await channel.connect();
    mocks.promptId.mockReturnValue(event().eventId);
    mocks.inbound.mockImplementation(async function (this: {
      bridge: ChannelAgentBridge;
    }) {
      await this.bridge.prompt('session-1', 'prompt');
    });
    const execution = channel.dispatchPersisted(event());
    await vi.waitFor(() => expect(host.beforePrompt).toHaveBeenCalledOnce());
    expect(prompt).not.toHaveBeenCalled();
    submitting.resolve();
    await execution;
    expect(host.beforePrompt).toHaveBeenCalledWith(event(), 'session-1');
    expect(host.onPromptSettled).toHaveBeenCalledWith(event(), 'session-1', {
      status: 'completed',
      resultText: 'final text',
    });
  });

  // 【補足】beforePrompt の待機中に disconnect された場合、待機が明けても prompt を実行せず
  // 'invalidated before submission' で失敗させ、onPromptSettled に failed を通知することを確認する。
  // 停止したチャネルがエージェントを動かし続けるのを防ぐため。
  it('never submits a queued prompt after stopping during its durable hook', async () => {
    const submitting = deferred();
    const prompt = vi.fn(async () => 'should not run');
    const host: TeamsHost = {
      acceptInbound: vi.fn(async () => {}),
      beforeSend: vi.fn(async () => {}),
      onSendReceipt: vi.fn(async () => {}),
      beforePrompt: vi.fn(() => submitting.promise),
      onPromptSettled: vi.fn(async () => {}),
    };
    const channel = new TeamsChannel(
      'teams',
      config,
      { prompt } as unknown as ChannelAgentBridge,
      {
        host,
        referenceStore: { get: async () => undefined, set: async () => {} },
      },
    );
    await channel.connect();
    mocks.promptId.mockReturnValue(event().eventId);
    mocks.inbound.mockImplementation(async function (this: {
      bridge: ChannelAgentBridge;
    }) {
      await this.bridge.prompt('session-1', 'prompt');
    });
    const execution = channel.dispatchPersisted(event());
    await vi.waitFor(() => expect(host.beforePrompt).toHaveBeenCalledOnce());
    await channel.disconnect();
    submitting.resolve();
    await expect(execution).rejects.toThrow('invalidated before submission');
    expect(prompt).not.toHaveBeenCalled();
    expect(host.onPromptSettled).toHaveBeenCalledWith(
      event(),
      'session-1',
      expect.objectContaining({ status: 'failed' }),
    );
  });

  // 【補足】ホストあり/なしの両方で、エージェントの最終応答の正規化を検証する（describe.each で 2 回実行）。
  //   - 空文字・空白のみ → 「テキスト応答なしで完了した」旨の定型文
  //   - 64 KiB 超（🙂 は UTF-8 で 4 バイト × 16,385 個）→ 「大きすぎて送れない」旨の定型文
  //   - 通常・ちょうど上限 → そのまま（前後の空白も保持）
  // ホストには正規化前の生の結果（resultText: result）を通知し、onPromptSettled の時点では
  // 送信しない（送信は別経路の onResponseComplete で行う）ことも確認する。
  describe.each([true, false])(
    'completed prompt results (hosted=%s)',
    (hosted) => {
      it.each([
        ['empty', '', 'The task completed without a text response.'],
        ['blank', ' \n\t', 'The task completed without a text response.'],
        [
          'oversized UTF-8',
          '🙂'.repeat(16_385),
          'The task completed, but its response is too large to send in Teams.',
        ],
        ['normal', ' original result ', ' original result '],
        ['at limit', 'x'.repeat(64 * 1024), 'x'.repeat(64 * 1024)],
      ])(
        'normalizes %s without sending from settlement',
        async (_label, result, expected) => {
          const prompt = vi.fn(async () => result);
          const host: TeamsHost = {
            acceptInbound: vi.fn(async () => {}),
            beforePrompt: vi.fn(async () => {}),
            onPromptSettled: vi.fn(async () => {}),
            beforeSend: vi.fn(async () => {}),
            onSendReceipt: vi.fn(async () => {}),
          };
          const channel = new TeamsChannel(
            'teams',
            { ...config, webhookPort: 0 },
            { prompt } as unknown as ChannelAgentBridge,
            {
              host: hosted ? host : undefined,
              referenceStore: {
                get: async () => undefined,
                set: async () => {},
              },
            },
          );
          mocks.promptId.mockReturnValue(event().eventId);
          let returned: string | undefined;
          mocks.inbound.mockImplementation(async function (this: {
            bridge: ChannelAgentBridge;
          }) {
            returned = await this.bridge.prompt('session-1', 'prompt');
          });
          await channel.connect();
          try {
            await channel.dispatchPersisted(event());
            expect(returned).toBe(expected);
            expect(prompt).toHaveBeenCalledOnce();
            if (hosted) {
              expect(host.onPromptSettled).toHaveBeenCalledWith(
                event(),
                'session-1',
                {
                  status: 'completed',
                  resultText: result,
                },
              );
            } else {
              expect(host.onPromptSettled).not.toHaveBeenCalled();
            }
            expect(mocks.send).not.toHaveBeenCalled();
            expect(host.beforeSend).not.toHaveBeenCalled();
          } finally {
            await channel.disconnect();
          }
        },
      );
    },
  );

  // 【補足】cancelEvent() は「現在実行中のターンが指定したイベントのものか」を確認してからキャンセルする。
  // 古いイベント ID での取り消し要求が、その後に始まった別のターンを止めてしまわないことを確認する。
  it('checks exact event before cancelling and never cancels a replacement turn', async () => {
    const { channel } = setup();
    await channel.connect();
    mocks.promptId.mockReturnValue('replacement-event');
    expect(await channel.cancelEvent('session-1', 'previous-event')).toBe(
      false,
    );
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(await channel.cancelEvent('session-1', 'replacement-event')).toBe(
      true,
    );
    expect(mocks.cancel).toHaveBeenCalledOnce();
  });

  // 【補足】SDK が送信用のコネクター（アクセストークン取得等）を準備している間に disconnect された場合、
  // 準備完了後にもう一度停止状態を確認して送信しない（known_failed）ことを確認する。
  it('rechecks stop state after the SDK obtains its connector', async () => {
    const { channel } = setup();
    await channel.connect();
    const connector = deferred();
    mocks.send.mockImplementationOnce(
      async (
        _appId: string,
        _reference: unknown,
        logic: (context: {
          sendActivity: typeof mocks.activity;
        }) => Promise<void>,
      ) => {
        await connector.promise;
        await logic({ sendActivity: mocks.activity });
      },
    );
    const sending = channel.sendEventText(event(), 'reply');
    await channel.disconnect();
    connector.resolve();
    await expect(sending).rejects.toMatchObject({ state: 'known_failed' });
    expect(mocks.activity).not.toHaveBeenCalled();
  });

  // 【補足】splitTeamsText() が絵文字（サロゲートペア・4 バイト文字）の途中で分割せず、各チャンクが
  // 12 KiB 以下になり、連結すると元に戻ること、全体が 64 KiB を超えると TeamsDeliveryError になることを確認する。
  it('chunks UTF-8 without splitting code points and bounds total output', () => {
    const text = '🙂'.repeat(4000);
    const chunks = splitTeamsText(text);
    expect(chunks.join('')).toBe(text);
    expect(
      chunks.every((chunk) => Buffer.byteLength(chunk, 'utf8') <= 12 * 1024),
    ).toBe(true);
    expect(() => splitTeamsText('x'.repeat(65 * 1024))).toThrow(
      TeamsDeliveryError,
    );
  });

  // 【補足】最終応答（onResponseComplete）が受け付けたイベントに紐づき、kind: 'response' で 1 回送られることを確認する。
  it('correlates the final answer with the accepted event', async () => {
    const { channel, host } = setup();
    await channel.connect();
    const accepted = event();
    mocks.inbound.mockImplementation(async function (this: TeamsChannel) {
      await complete(this, accepted.target.chatId, 'final text', {
        messageId: accepted.eventId,
      });
    });
    await channel.dispatchPersisted(accepted);
    expect(host.beforeSend).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'final text', kind: 'response' }),
    );
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  // 【補足】最終応答のメッセージ ID が処理中イベントと違う、またはチャット ID が違う場合は送信せず
  // known_failed にする（別のユーザー・スレッドへ応答が誤配信されるのを防ぐ）ことを確認する。
  it('rejects a completed answer whose event or chat does not match', async () => {
    const { channel } = setup();
    await channel.connect();
    const accepted = event();
    mocks.inbound.mockImplementation(async function (this: TeamsChannel) {
      await expect(
        complete(this, accepted.target.chatId, 'final text', {
          messageId: 'other-event',
        }),
      ).rejects.toMatchObject({ state: 'known_failed' });
      await expect(
        complete(this, 'msteams:tenant-a:other-chat', 'final text', {
          messageId: accepted.eventId,
        }),
      ).rejects.toMatchObject({ state: 'known_failed' });
    });
    await channel.dispatchPersisted(accepted);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  // 【補足】sourceLabel（例: サブエージェント名 'Writer'）付きの応答を分割したとき、各チャンクは Teams 上で
  // 別メッセージとして見えるので、すべてのチャンクの先頭にラベルを付け、ラベル込みで 12 KiB 以下に収める。
  // 次のテストは同じことをシステムメッセージ用の送信経路（sendThreadMessage）で確認する。
  it('repeats the source label on every independently visible chunk', async () => {
    const { channel, host } = setup();
    await channel.connect();
    const accepted = event();
    mocks.inbound.mockImplementation(async function (this: TeamsChannel) {
      await complete(this, accepted.target.chatId, 'x'.repeat(13 * 1024), {
        messageId: accepted.eventId,
        sourceLabel: 'Writer',
      });
    });
    await channel.dispatchPersisted(accepted);
    const texts = vi
      .mocked(host.beforeSend)
      .mock.calls.map(([context]) => context.text);
    expect(texts).toHaveLength(2);
    expect(texts.every((text) => text.startsWith('Writer '))).toBe(true);
    expect(
      texts.every((text) => Buffer.byteLength(text, 'utf8') <= 12 * 1024),
    ).toBe(true);
  });

  it('repeats the source label on system delivery chunks', async () => {
    const { channel, host, references } = setup();
    vi.mocked(references.get).mockResolvedValue(event().target);
    await channel.connect();
    const sender = channel as unknown as {
      sendThreadMessage(
        chatId: string,
        threadId: string | undefined,
        text: string,
        sourceLabel?: string,
      ): Promise<void>;
    };
    await sender.sendThreadMessage(
      event().target.chatId,
      undefined,
      'x'.repeat(13 * 1024),
      'Writer',
    );
    const texts = vi
      .mocked(host.beforeSend)
      .mock.calls.map(([context]) => context.text);
    expect(texts).toHaveLength(2);
    expect(texts.every((text) => text.startsWith('Writer '))).toBe(true);
    expect(
      texts.every((text) => Buffer.byteLength(text, 'utf8') <= 12 * 1024),
    ).toBe(true);
  });

  // 【補足】本文がちょうど 64 KiB でも、ラベル分のバイト数で上限超過と誤判定せず送信できること
  // （ラベルは上限の計算に含めない）を確認する。6 チャンクに分かれて送られる。
  it('delivers a reply at the 64 KiB cap when a source label is present', async () => {
    const { channel } = setup();
    await channel.connect();
    const accepted = event();
    mocks.inbound.mockImplementation(async function (this: TeamsChannel) {
      await complete(this, accepted.target.chatId, 'x'.repeat(64 * 1024), {
        messageId: accepted.eventId,
        sourceLabel: 'Writer',
      });
    });
    await expect(channel.dispatchPersisted(accepted)).resolves.toBeUndefined();
    expect(mocks.send).toHaveBeenCalledTimes(6);
  });
});

// 【補足】スタンドアロンモード（ホストなし）で TeamsChannel 自身が起動する HTTP サーバーの検証。
// 実際に 127.0.0.1 の空きポートで listen し、fetch で本物の HTTP リクエストを送っている。
describe('Teams standalone webhook listener', () => {
  // 【補足】先に別サーバー（blocker）で同じポートを使っておき、connect() が EADDRINUSE（ポート使用中）で
  // 失敗するようにする。その後 disconnect() が「listen していないサーバー」を閉じようとして
  // 例外にならないこと（失敗後の後片付けができること）を確認する。
  it('clears a server that never listened so a failed connect is disconnectable', async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) =>
      blocker.listen(0, '127.0.0.1', resolve),
    );
    const address = blocker.address() as AddressInfo;
    const { channel } = standalone({ webhookPort: address.port });
    try {
      await expect(channel.connect()).rejects.toThrow(/EADDRINUSE/);
      await expect(channel.disconnect()).resolves.toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  // 【補足】内蔵サーバーの入力検証: クエリ文字列付きでも正しいパスの POST は 200、GET や別パスは 404、
  // 不正な JSON や配列（オブジェクトでない）は 400、上限超過の本文は 413。
  it('frames standalone requests like the hosted ingress', async () => {
    const { channel } = standalone();
    await channel.connect();
    const url = `http://127.0.0.1:${boundPort(channel)}/api/messages`;
    try {
      expect(
        (
          await fetch(`${url}?validationToken=1`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body()),
          })
        ).status,
      ).toBe(200);
      expect((await fetch(url, { method: 'GET' })).status).toBe(404);
      expect(
        (await fetch(`${url}/wrong`, { method: 'POST', body: '{}' })).status,
      ).toBe(404);
      expect((await fetch(url, { method: 'POST', body: '{' })).status).toBe(
        400,
      );
      expect((await fetch(url, { method: 'POST', body: '[]' })).status).toBe(
        400,
      );
      expect(
        (
          await fetch(url, {
            method: 'POST',
            body: 'x'.repeat(MAX_BODY_BYTES + 1),
          })
        ).status,
      ).toBe(413);
    } finally {
      await channel.disconnect();
    }
  });

  // 【補足】Bot Service は応答が遅いと同じ Activity を再送してくることがある。スタンドアロンでは
  // メモリ上で重複排除し、同じメッセージ ID の 2 回目は 200 を返すだけで実行も返信先保存もしない
  // （別 ID の message-2 は実行される）ことを確認する。ホストモードでは重複排除はホストの責務。
  it('deduplicates repeated standalone callbacks', async () => {
    const { channel, references } = standalone();
    await channel.connect();
    try {
      expect(
        (await channel.handleWebhook({ headers: {}, body: body() })).status,
      ).toBe(200);
      await vi.waitFor(() => expect(mocks.inbound).toHaveBeenCalledTimes(1));
      const setsAfterFirst = vi.mocked(references.set).mock.calls.length;
      expect(
        (await channel.handleWebhook({ headers: {}, body: body() })).status,
      ).toBe(200);
      expect(mocks.inbound).toHaveBeenCalledTimes(1);
      expect(vi.mocked(references.set).mock.calls).toHaveLength(setsAfterFirst);
      expect(
        (await channel.handleWebhook({ headers: {}, body: body('message-2') }))
          .status,
      ).toBe(200);
      await vi.waitFor(() => expect(mocks.inbound).toHaveBeenCalledTimes(2));
    } finally {
      await channel.disconnect();
    }
  });
});

// 【補足】createTeamsIngress()（index.ts から公開。チャネルを作らず「認証 + 正規化 + 受付」だけを行う入口）の検証。
// 外部ゲートウェイが受付と実行を別プロセスに分けたい場合に使う。ChannelBase を生成しない
// （constructBase が呼ばれない）こと、実行・送信を一切しないことが重要な性質。
describe('Teams independent ingress', () => {
  const credentials = {
    appId: config.appId,
    appPassword: config.appPassword,
    tenantId: config.tenantId,
  };

  // 【補足】ボットの資格情報（appId 等）だけが必須で、approvalMode などの実行用設定は要らないこと、
  // 欠けていれば ChannelBase を作る前に例外になることを確認する。
  it('requires bot credentials without channel execution configuration', () => {
    expect(() =>
      createTeamsIngress(
        'teams',
        { ...credentials, appId: '' },
        async () => {},
      ),
    ).toThrow('Teams requires appId, appPassword, and tenantId.');
    expect(mocks.constructBase).not.toHaveBeenCalled();
  });

  // 【補足】受付コールバック（accept）に正規化済みイベントが渡され、それが完了するまで HTTP 応答を返さず、
  // その間も実行や送信を始めないことを確認する（チャネル版の 'awaits durable acceptance...' と同じ観点）。
  it('awaits acceptance without constructing a base or starting execution', async () => {
    const durable = deferred();
    const accept = vi.fn<(event: TeamsInboundEvent) => Promise<void>>(
      () => durable.promise,
    );
    const ingress = createTeamsIngress('teams', credentials, accept);
    let done = false;
    const response = ingress
      .handleWebhook({ headers: {}, body: body() })
      .then((result) => {
        done = true;
        return result;
      });
    await vi.waitFor(() => expect(accept).toHaveBeenCalledOnce());
    expect(accept.mock.calls[0]?.[0]).toEqual(event());
    expect(done).toBe(false);
    expect(mocks.constructBase).not.toHaveBeenCalled();
    expect(mocks.inbound).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    durable.resolve();
    expect((await response).status).toBe(200);
  });

  // 【補足】受付失敗は再送可能な 503 として返す。
  it('returns a retryable failure when acceptance rejects', async () => {
    const ingress = createTeamsIngress('teams', credentials, async () => {
      throw new Error('durable acceptance failed');
    });
    expect(await ingress.handleWebhook({ headers: {}, body: body() })).toEqual({
      status: 503,
      headers: {},
    });
  });

  // 【補足】入力オブジェクトの横（input.user）や本文内（body.user）に身元情報を紛れ込ませても使わず、
  // SDK の認証結果（ここでは 401）に従うことを確認する。
  it('does not trust identity supplied beside the HTTP input or in its body', async () => {
    mocks.authorize.mockImplementation(
      async (_request: Request, response: WebResponse) => {
        response.status(401).end();
      },
    );
    const accept = vi.fn(async () => {});
    const ingress = createTeamsIngress('teams', credentials, accept);
    const input = {
      headers: {},
      user: { aud: credentials.appId },
      body: { ...body(), user: { aud: credentials.appId } },
    };
    expect((await ingress.handleWebhook(input)).status).toBe(401);
    expect(mocks.authorize.mock.calls[0][0].user).toBeUndefined();
    expect(mocks.process).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();
  });

  it.each([
    { channelData: { tenant: { id: 'other-tenant' } } },
    { recipient: { id: '28:other-bot' } },
    { serviceUrl: 'https://untrusted.example/' },
    // 【補足】認証済みでも、他テナント・他ボット宛て・信頼できない serviceUrl のいずれかなら 400 で拒否し受付しない。
  ])('rejects invalid authenticated routing: %j', async (override) => {
    const accept = vi.fn(async () => {});
    const ingress = createTeamsIngress('teams', credentials, accept);
    expect(
      (
        await ingress.handleWebhook({
          headers: {},
          body: { ...body(), ...override },
        })
      ).status,
    ).toBe(400);
    expect(accept).not.toHaveBeenCalled();
  });

  // 【補足】(1) メンションのないグループ投稿は受付せずに 200（無視しても Bot Service に再送させない）、
  // (2) invoke Activity では SDK が書いたレスポンス（ステータス・ヘッダー・本文）をそのまま返す、を確認する。
  it('ignores unmentioned groups and preserves the SDK invoke response', async () => {
    const accept = vi.fn(async () => {});
    const ingress = createTeamsIngress('teams', credentials, accept);
    expect(
      (
        await ingress.handleWebhook({
          headers: {},
          body: {
            ...body(),
            conversation: { id: 'group', conversationType: 'groupChat' },
          },
        })
      ).status,
    ).toBe(200);
    mocks.process.mockImplementationOnce(
      async (
        request: Request,
        response: WebResponse,
        logic: (context: Pick<TurnContext, 'activity'>) => Promise<void>,
      ) => {
        await logic({ activity: Activity.fromObject(request.body!) });
        response.setHeader('content-type', 'application/json');
        response.status(501).send({ error: 'invoke not supported' }).end();
      },
    );
    expect(
      await ingress.handleWebhook({
        headers: {},
        body: { ...body(), type: 'invoke' },
      }),
    ).toEqual({
      status: 501,
      headers: { 'content-type': 'application/json' },
      body: { error: 'invoke not supported' },
    });
    expect(accept).not.toHaveBeenCalled();
  });

  // 【補足】独立 ingress はリクエストを直列化も重複排除もしない（それは accept を実装するホストの責務）。
  // 1 件目の受付が止まっている間に同じ Activity の 2 件目が来ても、すぐ処理されて accept が 2 回、
  // 同じ eventId で呼ばれることを確認する（ホストは eventId で重複判定できる）。
  it('does not serialize or deduplicate concurrent HTTP callbacks', async () => {
    const durable = deferred();
    const accept = vi
      .fn<(event: TeamsInboundEvent) => Promise<void>>()
      .mockImplementationOnce(() => durable.promise)
      .mockResolvedValue(undefined);
    const ingress = createTeamsIngress('teams', credentials, accept);
    const first = ingress.handleWebhook({ headers: {}, body: body() });
    await vi.waitFor(() => expect(accept).toHaveBeenCalledOnce());
    expect(
      (await ingress.handleWebhook({ headers: {}, body: body() })).status,
    ).toBe(200);
    expect(accept).toHaveBeenCalledTimes(2);
    expect(accept.mock.calls[0][0].eventId).toBe(
      accept.mock.calls[1][0].eventId,
    );
    durable.resolve();
    expect((await first).status).toBe(200);
  });

  // 【補足】本文が 1 MiB を超えると、SDK の認証処理を呼ぶ前に 413 で拒否する（巨大リクエストによる負荷を避ける）。
  it('rejects an oversized JSON body before SDK authentication', async () => {
    const accept = vi.fn(async () => {});
    const ingress = createTeamsIngress('teams', credentials, accept);
    expect(
      (
        await ingress.handleWebhook({
          headers: {},
          body: { text: 'a'.repeat(1024 * 1024) },
        })
      ).status,
    ).toBe(413);
    expect(mocks.authorize).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();
  });
});
