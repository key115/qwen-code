/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: DingTalk（钉钉）を DWS CLI 経由で扱うチャネル DwsChannel（./dws-channel.ts）の単体テスト。
// 実際の dws CLI やエージェントは起動せず、次の偽物（テストダブル）で置き換えて挙動を検証する:
// - FakeDwsClient: DwsClientLike の偽実装。IM 送受信・履歴 API・文書・ToDo の呼び出しを vi.fn() で記録する
// - TestableDwsChannel: handleInbound（エージェントへの受け渡し）を横取りし、受信メッセージの振り分け・永続化だけを見る
// - PolicyDwsChannel: ChannelBase の本物の受信処理（アクセス制御・ペアリング・セッション・返信送信）まで通して見る
// 検証範囲は、IM メッセージのライブ購読と履歴ポーリングの重複排除、保留キュー（pending）への永続化と再処理（replay）、
// 返信の送信待ち・再送、文書コメントの @メンション通知、ToDo 監視、ペアリング（利用承認）、リアクション表示など。
// コメント中の「R2-1」「R4-3」などは、過去のコードレビュー指摘（ラウンド-番号）を指す識別子と思われる【推測】。
// 用語: watermark（ウォーターマーク）= 履歴ポーリングで「この時刻までは処理済み」とみなす境界時刻。
// checkpoint = 1 回で取り切れなかった履歴の時間窓とページ位置。park（保留）= 処理できなかったメッセージを
// カーソル（永続状態ファイル）の pendingMessages に退避し、後のポーリングで再処理すること。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PairingStore,
  type ChannelAgentBridge,
  type ChannelBaseOptions,
  type ChannelConfig,
  type Envelope,
} from '@qwen-code/channel-base';
import { DwsChannel } from './dws-channel.js';
import {
  DwsClient,
  DwsCommandError,
  type DwsClientLike,
  type DwsCommandRunner,
  type DwsIdentity,
  type DwsImMessageResult,
  type DwsImMessage,
  type DwsImSource,
  type DwsImTarget,
  type DwsTodoTask,
} from './dws-client.js';
import {
  DwsEventProcessError,
  type DwsEventProcessStarter,
  type DwsEventSubscription,
} from './dws-event-stream.js';

// 【補足】テスト用のチャネル設定を作る。既定は「誰でも利用可」（senderPolicy / groupPolicy / dmPolicy が 'open'、
// 全グループ用の '*' 設定あり）。overrides に渡したキーで上書きする（`...overrides` はスプレッド構文で、後に書いた方が優先）。
function makeConfig(
  overrides: Record<string, unknown> = {},
): ChannelConfig & Record<string, unknown> {
  return {
    type: 'dws',
    token: '',
    senderPolicy: 'open',
    allowedUsers: [],
    sessionScope: 'chat_thread',
    cwd: '/tmp/test',
    groupPolicy: 'open',
    dmPolicy: 'open',
    groups: { '*': {} },
    ...overrides,
  };
}

// 【補足】エージェント本体（ACP ブリッジ）のモック。newSession は 'session-1'、prompt は常に 'response' を返す。
// `as unknown as ChannelAgentBridge` は型を強制的に付け替える TypeScript のキャスト（実行時チェックは無い）。
function makeBridge(): ChannelAgentBridge {
  return {
    newSession: vi.fn().mockResolvedValue('session-1'),
    loadSession: vi.fn(),
    prompt: vi.fn().mockResolvedValue('response'),
    cancelSession: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    emit: vi.fn(),
  } as unknown as ChannelAgentBridge;
}

// 【補足】チャネルメモリ機能のモック（常に空・変更なしを返す）。ChannelBaseOptions に渡して使う。
function makeChannelMemory(): NonNullable<ChannelBaseOptions['channelMemory']> {
  return {
    readChannelMemory: vi.fn().mockResolvedValue(''),
    listChannelMemoryEntries: vi.fn().mockResolvedValue([]),
    addChannelMemoryEntries: vi.fn().mockResolvedValue({
      changed: false,
      added: [],
      duplicateIds: [],
    }),
    updateChannelMemoryEntry: vi.fn().mockResolvedValue({ changed: false }),
    removeChannelMemoryEntries: vi
      .fn()
      .mockResolvedValue({ changed: false, removed: [] }),
    clearChannelMemory: vi.fn().mockResolvedValue({ changed: false }),
  };
}

// 【補足】DWS の IM メッセージ（DwsImMessage）のテストデータを作るファクトリ関数。
// type は購読元の種類: _at = ボットへの @メンション、_o2o_all = 個人チャット（DM）、_group_all = 全グループの通常発言。
// 既定では送信者 Alice（open-alice）、会話 cid-1、eventTime = 現在時刻。overrides で個別に上書きする。
function message(
  type: DwsImMessage['type'],
  messageId: string,
  content: string,
  overrides: Partial<DwsImMessage> = {},
): DwsImMessage {
  return {
    type,
    eventId: `event-${messageId}`,
    messageId,
    conversationId: 'cid-1',
    content,
    senderId: 'open-alice',
    senderName: 'Alice',
    // Real DWS messages always carry an event time, and history queries are
    // windowed on it. Defaulting to `undefined` made every fixture read as
    // epoch 0, which only ever worked because the fake ignored its window.
    // 日本語
    // 実際の DWS メッセージは必ずイベント時刻を持ち、履歴の問い合わせもこの時刻で範囲（時間窓）指定される。
    // 既定値を `undefined` にしていた頃は、全てのテストデータが時刻 0（1970 年）扱いになっていた。
    // それでも動いていたのは、偽クライアントが時間窓を無視していたからにすぎない。
    eventTime: Date.now(),
    ...overrides,
  };
}

// 【補足】文書（DingTalk Docs）のコメントでボットが @メンションされたとき、DM に届く通知カードの本文を再現する。
// 最終行の URL（/i/nodes/<文書ID>?…）の iframeQuery に comment_key が埋め込まれており、DwsChannel はこれを
// 正規表現で取り出して「文書 ID + コメントキー」の文書タスクとして扱い、そのコメントへ返信する。
function documentMentionCard(
  documentId = 'doc-1',
  commentKey = '1786589783750e2a797d2c2c141c295519dbcb07f2274',
): string {
  const query = new URLSearchParams({
    corpId: 'corp-1',
    utm_medium: 'im_card',
    iframeQuery: new URLSearchParams({
      mention_source: '2',
      comment_stid: 'global',
      comment_key: commentKey,
      comment_id: commentKey.slice(13),
      sender_id: '5724713341',
    }).toString(),
    utm_source: 'im',
  });
  const url = `https://alidocs.dingtalk.com/i/nodes/${documentId}?${query}`;
  return [
    'Project plan',
    ' @DataWorksAgent reply with the document code',
    'Alice',
    '  @DataWorksAgent  reply with the document code',
    'View now',
    'DingTalk Docs',
    `[${url}](${url})`,
  ].join('\n');
}

// 【補足】ToDo タスクのテストデータ。data は ToDo の生データで、DwsChannel は内容の指紋（fingerprint, ハッシュ）を
// 計算して変更を検出する。overrides で data の項目だけを変えると「タスクが編集された」状態を作れる。
function todoTask(
  taskId: string,
  title: string,
  overrides: Record<string, unknown> = {},
): DwsTodoTask {
  const data = {
    taskId,
    subject: title,
    creatorId: 'alice',
    creatorName: 'Alice',
    priority: 20,
    ...overrides,
  };
  return {
    taskId,
    title,
    creatorId: 'alice',
    creatorName: 'Alice',
    data,
  };
}

// 【補足】イベント購読（実際は `dws event consume` の常駐子プロセス）の偽物。
// - stop(): 停止要求。配信中のタスクが無ければすぐ close する
// - close(): 購読の終了（closed Promise を解決）。テストから呼ぶと「プロセスが予期せず終了した」状況を作れる
// - track(): 配信中タスクを登録。停止要求後も、配信中タスクが全部終わるまで close しない（drain の再現）
// `resolveClosed!` の `!` は「コンストラクタ内で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
class FakeSubscription implements DwsEventSubscription {
  readonly stop = vi.fn(() => {
    this.stopped = true;
    if (this.pending.size === 0) this.close();
  });
  readonly closed: Promise<void>;
  private resolveClosed!: () => void;
  private readonly pending = new Set<Promise<unknown>>();
  private stopped = false;

  constructor() {
    this.closed = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  close(): void {
    this.resolveClosed();
  }

  track(task: Promise<unknown>): void {
    this.pending.add(task);
    void task
      .finally(() => {
        this.pending.delete(task);
        if (this.stopped && this.pending.size === 0) this.close();
      })
      .catch(() => undefined);
  }
}

// 【補足】購読 1 本分の記録。テストは client.streams[i].onMessage / onError を直接呼んでライブ受信やエラーを模擬する。
interface FakeStream {
  source: DwsImSource;
  onMessage: (message: DwsImMessage) => DwsImMessageResult;
  onError: (error: Error) => void;
  subscription: FakeSubscription;
}

// 【補足】DwsClientLike を実装した偽クライアント。実際の dws CLI を起動しない。
// - identity: 認証済みアカウント（プロファイル名と、自分の送信者 ID = selfSenderIds）。自分の発言の判定に使われる
// - directMessages / mentionedMessages / todoTasks: 配列を入れておくと、履歴 API・ToDo API の結果として返る
// - sendImMessage / replyToImMessage / addImReaction など: vi.fn() のスパイ。呼び出し引数や回数を検証し、
// mockRejectedValue で送信失敗（レート制限など）も注入できる
class FakeDwsClient implements DwsClientLike {
  identity: DwsIdentity = {
    profile: 'corp:user-self',
    selfSenderIds: ['open-self'],
  };
  streams: FakeStream[] = [];
  directMessages: DwsImMessage[] = [];
  mentionedMessages: DwsImMessage[] = [];
  todoTasks: DwsTodoTask[] = [];
  assertAuthenticated = vi.fn(async () => Promise.resolve(this.identity));
  sendImMessage = vi
    .fn<(target: DwsImTarget, content: string, key: string) => Promise<void>>()
    .mockResolvedValue(undefined);
  replyToImMessage = vi
    .fn<
      (
        conversationId: string,
        messageId: string,
        senderId: string,
        content: string,
        key: string,
      ) => Promise<void>
    >()
    .mockResolvedValue(undefined);
  addImReaction = vi.fn().mockResolvedValue(undefined);
  removeImReaction = vi.fn().mockResolvedValue(undefined);
  // R2-1: the real client is queried as `--start <windowStart> --end <now>`
  // and returns only what falls inside. A fake that ignores its window can
  // certify recoveries the production arithmetic cannot perform, which is
  // exactly what happened: a fixture pinned "polling recovers this" for a
  // message strictly outside every window the watermark will ever produce.
  // 日本語
  // R2-1: 実際のクライアントは `--start <窓の開始> --end <現在>` で問い合わせられ、その範囲内のメッセージだけを返す。
  // 時間窓を無視する偽物だと、本番の計算では実現できない「回復」までテストが合格扱いにしてしまう。実際にそれが起きた:
  // あるテストデータが「ポーリングで回復できる」と固定していたメッセージは、ウォーターマークから作られるどの時間窓にも
  // 決して入らない時刻のものだった。
  // 【補足】そのため、この偽物も start〜end の範囲でフィルタする。eventTime が無いものは時刻 0 とみなす。
  private inWindow(message: DwsImMessage, start: number, end: number): boolean {
    const time = message.eventTime ?? 0;
    return time >= start && time <= end;
  }

  listDirectMessages = vi.fn(
    async (startTime: number, endTime: number, _signal?: AbortSignal) =>
      Promise.resolve({
        messages: this.directMessages.filter((item) =>
          this.inWindow(item, startTime, endTime),
        ),
      }),
  );
  listMentionedMessages = vi.fn(
    async (startTime: number, endTime: number, _signal?: AbortSignal) =>
      Promise.resolve({
        messages: this.mentionedMessages.filter((item) =>
          this.inWindow(item, startTime, endTime),
        ),
      }),
  );
  readDocument = vi.fn(async (_documentId: string, _signal?: AbortSignal) =>
    Promise.resolve('# Plan\nUse DWS.'),
  );
  replyToComment = vi.fn().mockResolvedValue(undefined);
  listTodoTasks = vi.fn(async (_signal?: AbortSignal) =>
    Promise.resolve(this.todoTasks),
  );
  getTodoTask = vi.fn(async (taskId: string, _signal?: AbortSignal) => {
    const task = this.todoTasks.find(
      (candidate) => candidate.taskId === taskId,
    );
    if (!task) throw new Error(`Missing fake todo ${taskId}.`);
    return Promise.resolve(task);
  });
  addTodoComment = vi.fn().mockResolvedValue(undefined);

  async subscribeToIm(
    source: DwsImSource,
    onMessage: (message: DwsImMessage) => DwsImMessageResult,
    onError: (error: Error) => void,
  ): Promise<DwsEventSubscription> {
    const subscription = new FakeSubscription();
    this.streams.push({ source, onMessage, onError, subscription });
    return subscription;
  }

  // 【補足】streams[sourceIndex] の購読に 1 件のメッセージを届け、受け入れ（admitted）と処理完了（completed）まで待つ。
  // onMessage の戻り値は、受け入れ・完了の 2 段階の Promise を持つオブジェクトか、単純な Promise のどちらか
  // （`'completed' in result` で判別する。in 演算子による型の絞り込み）。
  // 既定設定の readyChannel では streams[0] = @メンション購読、streams[1] = 個人チャット購読。
  // グループ全件購読を有効にすると [0] = at、[1] = group-all、[2] = direct の順になる。
  async emit(sourceIndex: number, event: DwsImMessage): Promise<void> {
    const stream = this.streams[sourceIndex];
    if (!stream) throw new Error(`Missing fake stream ${sourceIndex}.`);
    const result = stream.onMessage(event);
    if (result && 'completed' in result) {
      await result.admitted;
      await result.completed;
    } else await result;
  }

  // 【補足】複数メッセージを連続で届ける。各メッセージの受け入れ（admitted）だけを待ち、処理完了は待たない。
  // 配信全体を subscription.track() に登録するので、途中で stop されても配信し切るまで購読は閉じない。
  emitBurst(sourceIndex: number, events: DwsImMessage[]): Promise<void> {
    const stream = this.streams[sourceIndex];
    if (!stream) throw new Error(`Missing fake stream ${sourceIndex}.`);
    const delivery = (async () => {
      for (const event of events) {
        const result = stream.onMessage(event);
        if (result && 'completed' in result) {
          await result.admitted;
          void result.completed.catch(() => undefined);
        } else await result;
      }
    })();
    stream.subscription.track(delivery);
    return delivery;
  }
}

// 【補足】テスト用に DwsChannel を継承したクラス。
// 1. startPollLoop() を空にして自動ポーリングを止め、poll() で 1 回分（pollOnce）を明示的に実行できるようにする
// 2. handleInbound()（受信メッセージをエージェントへ渡す ChannelBase の処理）を上書きし、Envelope を inbound に記録する。
// inboundError で失敗、inboundHandler で遅延や任意の処理を注入できる
// 3. saveCursor() に「次の 1 回だけ失敗」（nextCursorSaveError）を注入できる
// 4. private な内部状態を覗くヘルパーを提供する
// エージェントを実際には動かさないので、受信・重複排除・保留・永続化のロジックだけを検証できる。
class TestableDwsChannel extends DwsChannel {
  inbound: Envelope[] = [];
  inboundError?: Error;
  inboundHandler?: (envelope: Envelope) => Promise<void>;
  nextCursorSaveError?: Error;
  responseMessageId?: string;
  responseSenderId?: string;
  responseThreadId?: string;

  protected override startPollLoop(): void {}

  protected override get todoPollInterval(): number {
    return 0;
  }

  protected override saveCursor(): void {
    if (this.nextCursorSaveError) {
      const error = this.nextCursorSaveError;
      this.nextCursorSaveError = undefined;
      throw error;
    }
    super.saveCursor();
  }

  inboundAttempts = 0;

  override async handleInbound(envelope: Envelope): Promise<void> {
    this.inboundAttempts += 1;
    if (this.inboundError) throw this.inboundError;
    if (this.inboundHandler) return this.inboundHandler(envelope);
    this.inbound.push(envelope);
  }

  protected override getResponseMessageId(): string | undefined {
    return this.responseMessageId;
  }

  protected override getResponseSenderId(): string | undefined {
    return this.responseSenderId;
  }

  protected override getResponseThreadId(): string | undefined {
    return this.responseThreadId;
  }

  // 【補足】ポーリング 1 回分（履歴取得・保留の再処理・送信待ちの再送・ToDo 監視）を実行する。
  async poll(): Promise<void> {
    await this.pollOnce();
  }

  // 【補足】最終応答の送信処理（sendResponseMessage）を直接呼ぶ。responseMessageId / responseSenderId で
  // 「どのメッセージへの返信か」を差し替えて、引用返信と通常送信の切り替えなどを検証する。
  async respond(
    chatId: string,
    text: string,
    sourceLabel?: string,
  ): Promise<void> {
    await this.sendResponseMessage(chatId, text, 'session-1', sourceLabel);
  }

  async sendThread(
    chatId: string,
    threadId: string,
    text: string,
  ): Promise<void> {
    await this.sendThreadMessage(chatId, threadId, text);
  }

  instructions(): string | undefined {
    return this.config.instructions;
  }

  approvalMode(): string | undefined {
    return this.config.approvalMode;
  }

  notificationWatermark(): number | undefined {
    return this.cursor.notificationWatermark;
  }

  notificationCheckpoint(): unknown {
    return this.cursor.notificationCheckpoint;
  }

  mentionCheckpoint(): unknown {
    return this.cursor.mentionCheckpoint;
  }

  mentionWatermark(): number | undefined {
    return this.cursor.mentionWatermark;
  }

  pendingMessageIds(): string[] {
    return (this.cursor.pendingMessages ?? []).map(
      ({ message }) => message.messageId,
    );
  }

  processedMessageIds(): string[] {
    return this.cursor.processedMessages;
  }

  // 【補足】保留キュー（pendingMessages）を指定件数のダミーで埋めて保存する。5_000 件入れると保留キューが満杯の状態を作れる。
  seedPendingMessages(count: number, separateConversations = false): void {
    this.cursor.pendingMessages = Array.from(
      { length: count },
      (_unused, index) => ({
        source: { kind: 'direct' } as const,
        message: message(
          'user_im_message_receive_o2o_all',
          `parked-${index}`,
          `request ${index}`,
          {
            conversationId: separateConversations
              ? `conversation-capacity-${index}`
              : 'conversation-capacity',
          },
        ),
      }),
    );
    this.saveCursor();
  }

  appendPendingMessage(
    source: DwsImSource,
    pendingMessage: DwsImMessage,
  ): void {
    this.cursor.pendingMessages = [
      ...(this.cursor.pendingMessages ?? []),
      { source, message: pendingMessage },
    ];
    this.saveCursor();
  }

  // 【補足】private メソッド removePendingMessage を無理やり呼んで保留を解除する。
  // キーは `会話ID\0メッセージID`（NUL 文字区切り）。
  releasePendingMessage(conversationId: string, messageId: string): void {
    const removePendingMessage = (
      this as unknown as { removePendingMessage(key: string): boolean }
    ).removePendingMessage.bind(this);
    removePendingMessage(`${conversationId}\0${messageId}`);
    this.saveCursor();
  }

  markPendingMessageProcessed(conversationId: string, messageId: string): void {
    this.cursor.processedMessages.push(`${conversationId}\0${messageId}`);
    this.saveCursor();
  }

  // 【補足】文書スレッド / IM 会話のセッションを router 経由で解決する（未作成なら bridge.newSession が呼ばれる）。
  resolveSession(): Promise<string> {
    return this.router.resolve(this.name, 'alice', 'doc-1', 'comment-1');
  }

  resolveImSession(): Promise<string> {
    return this.router.resolve(this.name, 'alice', 'cid-1');
  }

  // 【補足】自分の送信者 ID が未取得だった旧状態（個人宛ての送信先だけが記録されている）のカーソルを再現する。
  seedLegacyDirectTarget(profile: string): void {
    this.cursor.selfProfile = profile;
    this.cursor.selfSenderIds = [];
    this.cursor.imTargets = [
      {
        conversationId: 'cid-1',
        target: { kind: 'direct', openDingTalkId: 'open-operator' },
      },
    ];
    this.saveCursor();
  }

  seedInboundFailure(key: string, attempts: number): void {
    this.cursor.inboundFailures = [{ key, attempts }];
    this.saveCursor();
  }

  inboundFailures(): unknown[] {
    return this.cursor.inboundFailures ?? [];
  }

  // 【補足】以下は private な内部状態を読むためのヘルパー。TypeScript の private はコンパイル時だけの制約なので、
  // `as unknown as { ... }` で型を付け替えれば実行時には読み書きできる（Java のリフレクションに近い裏技）。
  // pendingMessageCapacityWaiters は「保留キューに空きが出るのを待っている」処理の集合。
  pendingMessageCapacityWaiterCount(): number {
    return (
      this as unknown as {
        pendingMessageCapacityWaiters: Set<() => void>;
      }
    ).pendingMessageCapacityWaiters.size;
  }

  queuedMessage(key: string): Promise<void> | undefined {
    return (
      this as unknown as {
        queuedMessages: Map<string, Promise<void>>;
      }
    ).queuedMessages.get(key);
  }

  conversationTailIds(): string[] {
    return [
      ...(
        this as unknown as {
          conversationTails: Map<string, unknown>;
        }
      ).conversationTails.keys(),
    ];
  }

  replayDispatchCount(): number {
    return (
      this as unknown as {
        replayDispatches: Map<string, unknown>;
      }
    ).replayDispatches.size;
  }

  replaceQueuedMessage(key: string, task: Promise<void>): void {
    (
      this as unknown as {
        queuedMessages: Map<string, Promise<void>>;
      }
    ).queuedMessages.set(key, task);
  }
}

// 【補足】handleInbound を上書きしない版のテスト用チャネル。ChannelBase の本物の受信処理
// （アクセス制御・ペアリング・セッション管理・bridge.prompt 呼び出し・返信送信）を通すので、
// エージェントに渡るプロンプトや返信の送られ方まで検証できる。saveCursor() には 3 種類の失敗を注入できる:
// persistentCursorSaveError = 常に失敗、failNextImDeliverySave = 送信待ち返信があるときに 1 回だけ失敗、
// nextCursorSaveError = 次の 1 回だけ失敗。
class PolicyDwsChannel extends DwsChannel {
  failNextImDeliverySave = false;
  nextCursorSaveError?: Error;
  persistentCursorSaveError?: Error;

  protected override startPollLoop(): void {}

  protected override get todoPollInterval(): number {
    return 0;
  }

  protected override saveCursor(): void {
    if (this.persistentCursorSaveError) throw this.persistentCursorSaveError;
    if (
      this.failNextImDeliverySave &&
      (this.cursor.pendingImDeliveries ?? []).length > 0
    ) {
      this.failNextImDeliverySave = false;
      throw new Error('delivery cursor unavailable');
    }
    if (this.nextCursorSaveError) {
      const error = this.nextCursorSaveError;
      this.nextCursorSaveError = undefined;
      throw error;
    }
    super.saveCursor();
  }

  async poll(): Promise<void> {
    await this.pollOnce();
  }

  pendingMessageIds(): string[] {
    return (this.cursor.pendingMessages ?? []).map(
      ({ message }) => message.messageId,
    );
  }

  pendingDocumentNotifications(): unknown[] {
    return this.cursor.pendingDocumentNotifications ?? [];
  }

  pendingImDeliveries(): unknown[] {
    return this.cursor.pendingImDeliveries ?? [];
  }

  // 【補足】送信待ち返信から quoteReply（引用返信にするか）を消し、そのフィールドが無かった旧バージョンのカーソルを再現する。
  removePendingQuoteChoices(): void {
    for (const delivery of this.cursor.pendingImDeliveries ?? []) {
      delete delivery.quoteReply;
    }
    this.saveCursor();
  }

  imResponseKindCount(): number {
    return (
      this as unknown as {
        imResponseKinds: Map<string, boolean>;
      }
    ).imResponseKinds.size;
  }

  hasImResponseKind(conversationId: string, messageId: string): boolean {
    return (
      this as unknown as {
        imResponseKinds: Map<string, boolean>;
      }
    ).imResponseKinds.has(`${conversationId}\0${messageId}`);
  }

  // 【補足】送信待ちの返信を件数指定で積む。due=true なら即再送対象、false なら再送時刻を遠い未来にして再送させない。
  seedPendingImDeliveries(count: number, due = false): void {
    this.cursor.pendingImDeliveries = Array.from(
      { length: count },
      (_unused, index) => ({
        conversationId: `parked-conversation-${index}`,
        messageId: `parked-message-${index}`,
        senderId: 'open-alice',
        content: `parked reply ${index}`,
        idempotencyKey: `parked-delivery-${index}`,
        attempts: 1,
        nextRetryAt: due ? 0 : Number.MAX_SAFE_INTEGER,
      }),
    );
    this.saveCursor();
  }

  forgetImTarget(conversationId: string): void {
    this.cursor.imTargets = this.cursor.imTargets.filter(
      (entry) => entry.conversationId !== conversationId,
    );
  }

  queuedMessageCount(): number {
    return (
      this as unknown as {
        queuedMessages: Map<string, Promise<void>>;
      }
    ).queuedMessages.size;
  }

  conversationTailIds(): string[] {
    return [
      ...(
        this as unknown as {
          conversationTails: Map<string, unknown>;
        }
      ).conversationTails.keys(),
    ];
  }

  documentSetSize(): number {
    return (this as unknown as { documentSet: Set<string> }).documentSet.size;
  }

  rememberDocumentReferences(count: number): void {
    const rememberDocumentId = (
      this as unknown as { rememberDocumentId(documentId: string): void }
    ).rememberDocumentId.bind(this);
    for (let index = 0; index < count; index += 1) {
      rememberDocumentId(`doc-${index}`);
    }
  }

  documentIds(): string[] {
    return [...(this as unknown as { documentSet: Set<string> }).documentSet];
  }

  // 【補足】未承認の送信者からの文書通知が、承認待ちとして保留されている状態を作る。
  seedPendingDocumentNotifications(count: number): void {
    this.cursor.pendingDocumentNotifications = Array.from(
      { length: count },
      (_unused, index) => ({
        documentId: `parked-doc-${index}`,
        commentKey: `parked-comment-${index}`,
        request: `parked request ${index}`,
        messageId: `parked-message-${index}`,
        conversationId: 'cid-parked',
        senderId: 'open-unpaired',
        senderName: 'Unpaired Member',
      }),
    );
    this.saveCursor();
  }

  notificationWatermark(): number | undefined {
    return this.cursor.notificationWatermark;
  }
}

// 【補足】各テストで環境変数 QWEN_HOME を一時ディレクトリに差し替える。カーソル（永続状態）やペアリング情報の
// ファイルがテスト間で混ざらず、実ユーザーの ~/.qwen も汚さない。afterEach では作ったチャネルを全部切断し
// （購読・タイマーの後始末）、環境変数を元に戻して一時ディレクトリを消す。
let qwenHome: string;
let previousQwenHome: string | undefined;
const channels: DwsChannel[] = [];

beforeEach(() => {
  previousQwenHome = process.env['QWEN_HOME'];
  qwenHome = mkdtempSync(join(tmpdir(), 'qwen-dws-channel-'));
  process.env['QWEN_HOME'] = qwenHome;
});

afterEach(() => {
  for (const channel of channels.splice(0)) channel.disconnect();
  if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
  else process.env['QWEN_HOME'] = previousQwenHome;
  rmSync(qwenHome, { recursive: true, force: true });
});

// 【補足】TestableDwsChannel を作って connect() まで済ませる。同じ name で作り直すと同じカーソルファイルを読むので、
// 「disconnect → 別インスタンスで connect」でデーモンの再起動を再現できる。
async function readyChannel(
  client: FakeDwsClient,
  config = makeConfig(),
  name = 'test-dws',
): Promise<TestableDwsChannel> {
  const channel = new TestableDwsChannel(
    name,
    config,
    makeBridge(),
    undefined,
    client,
  );
  channels.push(channel);
  await channel.connect();
  return channel;
}

// 【補足】PolicyDwsChannel 版。プロンプト検証用に bridge も一緒に返す。
async function readyPolicyChannel(
  client: FakeDwsClient,
  config = makeConfig(),
  name = 'policy-dws',
  options?: ChannelBaseOptions,
): Promise<{ channel: PolicyDwsChannel; bridge: ChannelAgentBridge }> {
  const bridge = makeBridge();
  const channel = new PolicyDwsChannel(name, config, bridge, options, client);
  channels.push(channel);
  await channel.connect();
  return { channel, bridge };
}

// 【補足】DwsChannel 全体のテスト。以降の it は概ね、設定・接続 → IM 受信と順序制御 → 文書通知 → 履歴ポーリング →
// スラッシュコマンド → ToDo → ペアリング → リアクション → 失敗時の再試行 → 返信の送信待ち・再送 の順に並ぶ。
describe('DwsChannel', () => {
  // 【補足】引用返信の設定（quotePrivateReply / quoteGroupReply）に真偽値以外（'false' 文字列・0・null）を渡すと
  // コンストラクタが例外を出すこと。文字列 'false' が真と解釈されるような設定ミスを起動時に検出するため。
  it.each(['quotePrivateReply', 'quoteGroupReply'])(
    'rejects non-boolean %s settings',
    (field) => {
      for (const value of ['false', 0, null]) {
        expect(
          () =>
            new DwsChannel(
              'invalid-quotes',
              makeConfig({ [field]: value }),
              makeBridge(),
            ),
        ).toThrow(`${field} must be a boolean`);
      }
    },
  );

  // 【補足】個人チャットとグループで、引用返信（replyToImMessage）にするか通常送信（sendImMessage）にするかを
  // それぞれ独立に選べること。4 通りの組み合わせ + 未指定（既定は両方 false = 通常送信）を全部確かめる。
  it.each([
    {},
    { quotePrivateReply: false, quoteGroupReply: false },
    { quotePrivateReply: true, quoteGroupReply: false },
    { quotePrivateReply: false, quoteGroupReply: true },
    { quotePrivateReply: true, quoteGroupReply: true },
  ])('chooses private and group quoting independently: %j', async (options) => {
    const client = new FakeDwsClient();
    await readyPolicyChannel(client, makeConfig(options));

    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'private-origin', 'hello', {
        conversationId: 'private-chat',
      }),
    );
    await client.emit(
      0,
      message('user_im_message_receive_at', 'group-origin', '@Bot hello', {
        conversationId: 'group-chat',
      }),
    );

    const expectedSends = [];
    const expectedReplies = [];
    if (options.quotePrivateReply) {
      expectedReplies.push([
        'private-chat',
        'private-origin',
        'open-alice',
        'response',
        expect.any(String),
      ]);
    } else {
      expectedSends.push([
        { kind: 'direct', openDingTalkId: 'open-alice' },
        'response',
        expect.any(String),
      ]);
    }
    if (options.quoteGroupReply) {
      expectedReplies.push([
        'group-chat',
        'group-origin',
        'open-alice',
        'response',
        expect.any(String),
      ]);
    } else {
      expectedSends.push([
        { kind: 'group', conversationId: 'group-chat' },
        'response',
        expect.any(String),
      ]);
    }
    expect(client.sendImMessage.mock.calls).toEqual(expectedSends);
    expect(client.replyToImMessage.mock.calls).toEqual(expectedReplies);
  });

  // 【補足】引用返信が有効でも、引用に必要な元メッセージ ID か送信者 ID が分からなければ通常送信にフォールバックすること。
  // `as const` で配列要素をリテラル型にし、channel[missingField] への代入を型安全にしている。
  it.each(['responseMessageId', 'responseSenderId'] as const)(
    'sends ordinarily when %s is missing even with quoting enabled',
    async (missingField) => {
      const client = new FakeDwsClient();
      const channel = await readyChannel(
        client,
        makeConfig({ quotePrivateReply: true, quoteGroupReply: true }),
      );
      await client.emit(
        0,
        message('user_im_message_receive_at', 'origin', 'hello'),
      );
      channel.responseMessageId = 'origin';
      channel.responseSenderId = 'open-alice';
      channel[missingField] = undefined;

      await channel.respond('cid-1', 'fallback');

      expect(client.sendImMessage).toHaveBeenCalledWith(
        { kind: 'group', conversationId: 'cid-1' },
        'fallback',
        expect.any(String),
      );
      expect(client.replyToImMessage).not.toHaveBeenCalled();
    },
  );

  // 【補足】送信失敗で送信待ちになった返信は、引用するか（quoteReply）を記録時点で固定し、再起動後に設定が逆になっても
  // 同じ方法で再送すること。エージェントを再実行せず（bridge.prompt が呼ばれない）、送信待ちも空になることを確認する。
  it.each([false, true])(
    'keeps quoteReply=%s across restart and config changes',
    async (quoteReply) => {
      vi.useFakeTimers();
      try {
        const name = 'frozen-quote-delivery-dws';
        const client = new FakeDwsClient();
        client.sendImMessage.mockRejectedValue(
          new DwsCommandError('rate limited', 'unknown'),
        );
        client.replyToImMessage.mockRejectedValue(
          new DwsCommandError('rate limited', 'unknown'),
        );
        const first = await readyPolicyChannel(
          client,
          makeConfig({
            quotePrivateReply: quoteReply,
            quoteGroupReply: quoteReply,
          }),
          name,
        );
        await client.emit(
          1,
          message(
            'user_im_message_receive_o2o_all',
            'private-frozen',
            'hello',
            { conversationId: 'private-chat' },
          ),
        );
        await client.emit(
          0,
          message('user_im_message_receive_at', 'group-frozen', '@Bot hello', {
            conversationId: 'group-chat',
          }),
        );
        expect(first.channel.pendingImDeliveries()).toEqual([
          expect.objectContaining({
            isGroup: false,
            quoteReply,
            directTarget: { kind: 'direct', openDingTalkId: 'open-alice' },
          }),
          expect.objectContaining({ isGroup: true, quoteReply }),
        ]);
        const originalCalls = quoteReply
          ? client.replyToImMessage.mock.calls
          : client.sendImMessage.mock.calls;
        expect(originalCalls).toHaveLength(2);
        first.channel.disconnect();

        vi.advanceTimersByTime(5_000);
        const restartedClient = new FakeDwsClient();
        const restarted = await readyPolicyChannel(
          restartedClient,
          makeConfig({
            quotePrivateReply: !quoteReply,
            quoteGroupReply: !quoteReply,
          }),
          name,
        );
        await restarted.channel.poll();
        expect(restartedClient.replyToImMessage.mock.calls).toEqual(
          quoteReply ? originalCalls : [],
        );
        expect(restartedClient.sendImMessage.mock.calls).toEqual(
          quoteReply ? [] : originalCalls,
        );
        expect(restarted.bridge.prompt).not.toHaveBeenCalled();
        expect(restarted.channel.pendingImDeliveries()).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // 【補足】quoteReply を持たない旧形式の送信待ち返信が、新しい既定値のもとでも当時の方法（個人 = 通常送信、
  // グループ = 引用返信）で 1 回ずつ再送されること。アップグレード時に送信待ちの返信が失われたり送り方が変わったりしないため。
  it('retains legacy queued private sends and group replies under the new defaults', async () => {
    vi.useFakeTimers();
    try {
      const name = 'legacy-quote-delivery-dws';
      const client = new FakeDwsClient();
      client.sendImMessage.mockRejectedValue(
        new DwsCommandError('rate limited', 'unknown'),
      );
      client.replyToImMessage.mockRejectedValue(
        new DwsCommandError('rate limited', 'unknown'),
      );
      const first = await readyPolicyChannel(
        client,
        makeConfig({ quoteGroupReply: true }),
        name,
      );
      await client.emit(
        1,
        message('user_im_message_receive_o2o_all', 'private-legacy', 'hello', {
          conversationId: 'private-chat',
        }),
      );
      await client.emit(
        0,
        message('user_im_message_receive_at', 'group-legacy', '@Bot hello', {
          conversationId: 'group-chat',
        }),
      );
      first.channel.removePendingQuoteChoices();
      first.channel.disconnect();

      vi.advanceTimersByTime(5_000);
      const restartedClient = new FakeDwsClient();
      const restarted = await readyPolicyChannel(
        restartedClient,
        makeConfig(),
        name,
      );
      await restarted.channel.poll();
      expect(restartedClient.sendImMessage.mock.calls).toEqual(
        client.sendImMessage.mock.calls,
      );
      expect(restartedClient.replyToImMessage.mock.calls).toEqual(
        client.replyToImMessage.mock.calls,
      );
      expect(restartedClient.sendImMessage).toHaveBeenCalledOnce();
      expect(restartedClient.replyToImMessage).toHaveBeenCalledOnce();
      expect(restarted.bridge.prompt).not.toHaveBeenCalled();
      expect(restarted.channel.pendingImDeliveries()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】messageRoutes（/review などの接頭辞 → 専用指示）による振り分け。@メンションを取り除いた後の接頭辞で判定し、
  // ルートごとに別セッションを使い、接頭辞は本文から除かれる。どのルートにも一致しないメッセージは
  // 処理されない（リアクションも保留も無し）。
  it('routes prefixed IM messages after mention normalization and filters unmatched messages', async () => {
    const client = new FakeDwsClient();
    const { bridge, channel } = await readyPolicyChannel(
      client,
      makeConfig({
        messageRoutes: {
          '/review': 'Review pull requests only.',
          '/QA': 'Answer source questions only.',
        },
      }),
    );
    vi.mocked(bridge.newSession)
      .mockResolvedValueOnce('review-session')
      .mockResolvedValueOnce('qa-session');

    await client.emit(
      0,
      message('user_im_message_receive_at', 'unmatched', 'hello'),
    );
    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(client.addImReaction).not.toHaveBeenCalled();
    expect(channel.pendingMessageIds()).toEqual([]);

    await client.emit(
      0,
      message('user_im_message_receive_at', 'review-route', '@Bot /review 123'),
    );
    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'qa-route',
        '@Bot /QA how does this work?',
      ),
    );
    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'review-followup',
        '@Bot /review 456',
      ),
    );

    expect(bridge.newSession).toHaveBeenCalledTimes(2);
    const prompts = vi.mocked(bridge.prompt).mock.calls;
    expect(prompts.map(([sessionId]) => sessionId)).toEqual([
      'review-session',
      'qa-session',
      'review-session',
    ]);
    expect(prompts[0]?.[1]).toContain('Review pull requests only.');
    expect(prompts[0]?.[1]).toContain('123');
    expect(prompts[0]?.[1]).not.toContain('/review 123');
    expect(prompts[1]?.[1]).toContain('Answer source questions only.');
    expect(prompts[1]?.[1]).not.toContain('Review pull requests only.');
    expect(prompts[2]?.[1]).toContain('456');
    expect(prompts[2]?.[1]).not.toContain('Review pull requests only.');
    expect(channel.pendingMessageIds()).toEqual([]);
  });

  // 【補足】defaultMessageRoute を設定すると、接頭辞の無いメッセージもそのルートの指示で処理されること。
  it('uses default instructions for unmatched direct messages', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({
        messageRoutes: {
          '/review': 'Review pull requests only.',
          '/QA': 'Answer general source questions.',
        },
        defaultMessageRoute: '/QA',
      }),
    );

    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'default-route',
        'how does this work?',
      ),
    );

    expect(bridge.prompt).toHaveBeenCalledOnce();
    expect(vi.mocked(bridge.prompt).mock.calls[0]?.[1]).toContain(
      'Answer general source questions.',
    );
    expect(vi.mocked(bridge.prompt).mock.calls[0]?.[1]).toContain(
      'how does this work?',
    );
  });

  // 【補足】IM のルート設定があっても、文書コメント通知と ToDo タスクはルートの影響を受けずに処理されること。
  it('preserves native document and todo triggers with IM routes configured', async () => {
    const client = new FakeDwsClient();
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({
        messageRoutes: { '/review': 'Review pull requests only.' },
        watchTodos: true,
      }),
    );
    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'document-route',
        documentMentionCard(),
      ),
    );
    expect(bridge.prompt).toHaveBeenCalledOnce();
    expect(vi.mocked(bridge.prompt).mock.calls[0]?.[1]).toContain(
      'reply with the document code',
    );
    await channel.poll();
    client.todoTasks = [todoTask('native-todo', 'Investigate source behavior')];
    await channel.poll();
    expect(bridge.prompt).toHaveBeenCalledTimes(2);
    expect(vi.mocked(bridge.prompt).mock.calls[1]?.[1]).toContain(
      'Investigate source behavior',
    );
    for (const [, prompt] of vi.mocked(bridge.prompt).mock.calls) {
      expect(prompt).not.toContain('Review pull requests only.');
    }
  });

  // 【補足】DWS のプロファイル（ログインアカウント）を切り替えると処理済み記録はリセットされ、同じ文書通知でも
  // 新しいアカウントで改めて処理されること。処理済み判定はアカウント単位であるべきため。
  it('reprocesses document notifications after a DWS profile switch', async () => {
    const name = 'profile-scoped-notification-dws';
    const card = documentMentionCard('doc-shared', 'comment-shared');
    const firstClient = new FakeDwsClient();
    firstClient.identity = {
      profile: 'corp-one',
      selfSenderIds: ['open-account-one'],
    };
    const first = await readyChannel(firstClient, makeConfig(), name);
    firstClient.directMessages = [
      message('user_im_message_receive_o2o_all', 'notification-one', card),
    ];
    await first.poll();
    expect(first.inbound).toHaveLength(1);
    first.disconnect();

    const secondClient = new FakeDwsClient();
    secondClient.identity = {
      profile: 'corp-two',
      selfSenderIds: ['open-account-two'],
    };
    const second = await readyChannel(secondClient, makeConfig(), name);
    secondClient.directMessages = [
      message('user_im_message_receive_o2o_all', 'notification-two', card),
    ];

    await second.poll();

    expect(second.inbound).toHaveLength(1);
  });

  // 【補足】既定では @メンション購読と個人チャット全件購読の 2 本を開始し、旧設定項目（disableAtMessages など）は無視すること。
  it('starts @ and all direct messages while ignoring legacy source settings', async () => {
    const client = new FakeDwsClient();

    await readyChannel(
      client,
      makeConfig({
        disableAtMessages: true,
        imUserIds: ['user-2'],
        imGroupIds: ['cid-legacy'],
      }),
    );

    expect(client.assertAuthenticated).toHaveBeenCalledOnce();
    expect(client.streams.map((item) => item.source)).toEqual([
      { kind: 'at' },
      { kind: 'direct' },
    ]);
  });

  // 【補足】'*' でメンション不要（requireMention: false）にすると、グループ全件（group-all）購読が追加されること。
  it('subscribes to all groups when wildcard mention gating is disabled', async () => {
    const client = new FakeDwsClient();

    await readyChannel(
      client,
      makeConfig({
        groups: {
          '*': { requireMention: false },
          'cid-mentioned': { requireMention: true },
          'cid-ambient': { requireMention: false },
        },
      }),
    );

    expect(client.streams.map((item) => item.source)).toEqual([
      { kind: 'at' },
      { kind: 'group-all' },
      { kind: 'direct' },
    ]);
  });

  // 【補足】groupPolicy が allowlist（許可リスト）のときは、明示的に列挙したメンション不要グループだけを個別に購読すること。
  // ambient（アンビエント）= ボット宛てでない、グループ内の通常の会話。
  it('subscribes only to explicit ambient groups in allowlist mode', async () => {
    const client = new FakeDwsClient();

    await readyChannel(
      client,
      makeConfig({
        groupPolicy: 'allowlist',
        groups: {
          '*': { requireMention: false },
          'cid-ambient': { requireMention: false },
        },
      }),
    );

    expect(client.streams.map((item) => item.source)).toEqual([
      { kind: 'at' },
      { kind: 'group', conversationId: 'cid-ambient' },
      { kind: 'direct' },
    ]);
  });

  // 【補足】個人チャットの購読開始に、認証確認以外のアカウント情報の問い合わせが要らないこと。
  it('starts direct messages without querying account identity metadata', async () => {
    const client = new FakeDwsClient();

    await expect(readyChannel(client, makeConfig())).resolves.toBeDefined();
    expect(client.streams.map((item) => item.source)).toEqual([
      { kind: 'at' },
      { kind: 'direct' },
    ]);
  });

  // 【補足】自分の送信者 ID（selfSenderIds）が分からないと、自分の返信を他人の発言と区別できず無限ループの恐れがあるため、
  // 接続を失敗させること（購読も開始しない）。
  it('requires authoritative self sender metadata for direct messages', async () => {
    const client = new FakeDwsClient();
    client.identity = { profile: 'corp-only' };

    await expect(readyChannel(client, makeConfig())).rejects.toThrow(
      'DWS IM sources require the authenticated identity to expose an openDingTalkId.',
    );
    expect(client.streams).toEqual([]);
  });

  // 【補足】一度覚えた自分の送信者 ID は、再接続時に ID が取得できない（degraded）場合でもカーソルに残り、
  // 自分の発言（own echo）を引き続き無視できること。再接続を 2 回繰り返しても消えないことを確認する。
  it('preserves self sender history across degraded group reconnects', async () => {
    const config = makeConfig({
      dmPolicy: 'disabled',
      groups: { '*': { requireMention: false } },
    });
    const name = 'degraded-self-id-dws';
    const firstClient = new FakeDwsClient();
    firstClient.identity = {
      profile: 'corp:bot',
      selfSenderIds: ['open-self-old'],
    };
    const first = await readyChannel(firstClient, config, name);
    first.disconnect();

    const secondClient = new FakeDwsClient();
    secondClient.identity = { profile: 'corp:bot' };
    const second = await readyChannel(secondClient, config, name);
    await secondClient.emit(
      1,
      message(
        'user_im_message_receive_group_all',
        'degraded-self-1',
        'own echo',
        {
          senderId: 'open-self-old',
        },
      ),
    );
    expect(second.inbound).toEqual([]);
    second.disconnect();

    const thirdClient = new FakeDwsClient();
    thirdClient.identity = { profile: 'corp:bot' };
    const third = await readyChannel(thirdClient, config, name);
    await thirdClient.emit(
      1,
      message(
        'user_im_message_receive_group_all',
        'degraded-self-2',
        'own echo',
        {
          senderId: 'open-self-old',
        },
      ),
    );
    expect(third.inbound).toEqual([]);
  });

  // 【補足】同じプロファイルで送信者 ID が変わっても、古い ID と新しい ID の両方を自分として扱うこと。
  it('retains rotated self sender IDs within the same profile', async () => {
    const config = makeConfig({
      dmPolicy: 'disabled',
      groups: { '*': { requireMention: false } },
    });
    const name = 'rotated-self-id-dws';
    const firstClient = new FakeDwsClient();
    firstClient.identity = {
      profile: 'corp:bot',
      selfSenderIds: ['open-self-a'],
    };
    const first = await readyChannel(firstClient, config, name);
    first.disconnect();

    const secondClient = new FakeDwsClient();
    secondClient.identity = {
      profile: 'corp:bot',
      selfSenderIds: ['open-self-b'],
    };
    const second = await readyChannel(secondClient, config, name);
    await secondClient.emit(
      1,
      message(
        'user_im_message_receive_group_all',
        'rotated-self-a',
        'old echo',
        {
          senderId: 'open-self-a',
        },
      ),
    );
    await secondClient.emit(
      1,
      message(
        'user_im_message_receive_group_all',
        'rotated-self-b',
        'new echo',
        {
          senderId: 'open-self-b',
        },
      ),
    );
    expect(second.inbound).toEqual([]);
  });

  // 【補足】プロファイルを切り替えたら、前のアカウントの送信者 ID は自分扱いしない（他人の発言として処理する）こと。
  it('drops self sender history after a profile switch', async () => {
    const config = makeConfig({
      dmPolicy: 'disabled',
      groups: { '*': { requireMention: false } },
    });
    const name = 'profile-self-id-dws';
    const firstClient = new FakeDwsClient();
    firstClient.identity = {
      profile: 'corp:one',
      selfSenderIds: ['open-self-a'],
    };
    const first = await readyChannel(firstClient, config, name);
    first.disconnect();

    const secondClient = new FakeDwsClient();
    secondClient.identity = {
      profile: 'corp:two',
      selfSenderIds: ['open-self-b'],
    };
    const second = await readyChannel(secondClient, config, name);
    await secondClient.emit(
      1,
      message(
        'user_im_message_receive_group_all',
        'old-profile-sender',
        'peer text',
        {
          senderId: 'open-self-a',
        },
      ),
    );
    expect(second.inbound.map((item) => item.text)).toEqual(['peer text']);
  });

  // 【補足】受信処理の失敗回数（再試行の残り予算）もプロファイル切り替えでリセットされること。
  it('drops inbound failure budgets after a profile switch', async () => {
    const name = 'profile-inbound-failures-dws';
    const firstClient = new FakeDwsClient();
    firstClient.identity.profile = 'corp-one';
    const first = await readyChannel(firstClient, makeConfig(), name);
    first.seedInboundFailure('todo-failure:task-shared', 4);
    first.disconnect();

    const secondClient = new FakeDwsClient();
    secondClient.identity.profile = 'corp-two';
    const second = await readyChannel(secondClient, makeConfig(), name);

    expect(second.inboundFailures()).toEqual([]);
  });

  // 【補足】自分の ID が未取得の間に記録された個人宛て送信先は信頼できないため、ID が判明した時点で破棄されること
  // （その会話への送信は「送信先不明」で失敗する）。
  it('drops unverified direct targets after self identity becomes authoritative', async () => {
    const name = 'legacy-direct-target-dws';
    const client = new FakeDwsClient();
    client.identity = {
      profile: 'corp:user-self',
      selfSenderIds: ['open-self'],
    };
    const channel = new TestableDwsChannel(
      name,
      makeConfig(),
      makeBridge(),
      undefined,
      client,
    );
    channels.push(channel);
    channel.seedLegacyDirectTarget(client.identity.profile!);

    await channel.connect();

    await expect(channel.sendMessage('cid-1', 'hello')).rejects.toThrow(
      'no DWS message target is known',
    );
  });

  // 【補足】メンション不要グループの購読でも自分の送信者 ID は必須で、無ければ接続を失敗させること。
  it('requires authoritative self sender metadata for ambient groups', async () => {
    const client = new FakeDwsClient();
    client.identity = { profile: 'corp-only' };

    await expect(
      readyChannel(
        client,
        makeConfig({
          dmPolicy: 'disabled',
          groups: { 'cid-ambient': { requireMention: false } },
        }),
      ),
    ).rejects.toThrow(
      'DWS IM sources require the authenticated identity to expose an openDingTalkId.',
    );
    expect(client.streams).toEqual([]);
  });

  // 【補足】偽クライアントではなく本物の DwsClient に、CLI 実行結果（version → profile 一覧 → 認証 → 連絡先取得失敗）を
  // モックした runner を渡し、自分の ID を解決できない場合にイベント購読プロセスを起動せず接続が失敗することを確認する。
  it('rejects ambient groups when the real client cannot resolve self identity', async () => {
    const runner = vi
      .fn<DwsCommandRunner>()
      .mockResolvedValueOnce({
        stdout: JSON.stringify({ version: '1.0.57' }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          profiles: [{ profile: 'corp:bot', isCurrent: true }],
        }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          authenticated: true,
          user_id: 'AI574',
          user_name: 'QwenBot',
        }),
        stderr: '',
      })
      .mockRejectedValueOnce(new Error('contact unavailable'));
    const eventStarter = vi.fn<DwsEventProcessStarter>();
    const client = new DwsClient(
      { executable: '/opt/dws', profile: 'corp:bot' },
      runner,
      eventStarter,
    );
    const channel = new TestableDwsChannel(
      'real-client-missing-self-dws',
      makeConfig({
        dmPolicy: 'disabled',
        groups: { 'cid-ambient': { requireMention: false } },
      }),
      makeBridge(),
      undefined,
      client,
    );
    channels.push(channel);

    await expect(channel.connect()).rejects.toThrow(
      'DWS IM sources require the authenticated identity to expose an openDingTalkId.',
    );
    expect(eventStarter).not.toHaveBeenCalled();
  });

  // 【補足】認証待ちの間に disconnect されたら、その後に認証が完了しても接続を取り消し、購読を開始しないこと。
  // 古い接続処理が切断後に動き出す競合（race condition）を防ぐため。
  it('cancels a connection that finishes authenticating after disconnect', async () => {
    const client = new FakeDwsClient();
    let resolveIdentity!: (identity: DwsIdentity) => void;
    client.assertAuthenticated.mockImplementation(
      async () =>
        new Promise<DwsIdentity>((resolve) => {
          resolveIdentity = resolve;
        }),
    );
    const channel = new TestableDwsChannel(
      'cancelled-dws',
      makeConfig(),
      makeBridge(),
      undefined,
      client,
    );
    channels.push(channel);

    const connecting = channel.connect();
    await vi.waitFor(() =>
      expect(client.assertAuthenticated).toHaveBeenCalledOnce(),
    );
    channel.disconnect();
    resolveIdentity(client.identity);

    await expect(connecting).rejects.toThrow('connection was cancelled');
    expect(client.streams).toHaveLength(0);
  });

  // 【補足】承認モード（ツール実行の確認方式）を指定しなければ 'default' で新規セッションが作られること。
  it('defaults new sessions to the default approval mode', async () => {
    const client = new FakeDwsClient();
    const bridge = makeBridge();
    const channel = new TestableDwsChannel(
      'test-dws',
      makeConfig(),
      bridge,
      undefined,
      client,
    );
    channels.push(channel);
    await channel.connect();
    await channel.resolveSession();

    expect(channel.approvalMode()).toBe('default');
    expect(bridge.newSession).toHaveBeenCalledWith(
      '/tmp/test',
      { approvalMode: 'default', sourceId: 'test-dws' },
      expect.any(Object),
    );
  });

  // 【補足】DWS チャネルでサポートしない承認モード（'auto' など）はコンストラクタで拒否すること。
  it('rejects unsupported approval modes', () => {
    expect(
      () =>
        new TestableDwsChannel(
          'auto-dws',
          makeConfig({ approvalMode: 'auto' }),
          makeBridge(),
          undefined,
          new FakeDwsClient(),
        ),
    ).toThrow('require approvalMode');
  });

  // 【補足】'yolo'（確認なしで全ツールを実行）を指定すると、それがセッション作成に渡ること。
  it('propagates yolo approval mode to sessions', async () => {
    const client = new FakeDwsClient();
    const bridge = makeBridge();
    const channel = new TestableDwsChannel(
      'yolo-dws',
      makeConfig({ approvalMode: 'yolo' }),
      bridge,
      undefined,
      client,
    );
    channels.push(channel);
    await channel.connect();
    await channel.resolveImSession();

    expect(channel.approvalMode()).toBe('yolo');
    expect(bridge.newSession).toHaveBeenCalledWith(
      '/tmp/test',
      { approvalMode: 'yolo', sourceId: 'yolo-dws' },
      expect.any(Object),
    );
  });

  // 【補足】エージェントへの指示に、固定したプロファイルで dws を呼ぶ方法（--profile "corp:user"）が含まれること。
  it('gives workspace actions the pinned DWS profile', async () => {
    const client = new FakeDwsClient();
    client.identity.profile = 'corp:user';
    const channel = await readyChannel(
      client,
      makeConfig({ profile: 'corp:user' }),
    );

    expect(channel.instructions()).toContain(
      'invoke dws --profile "corp:user"',
    );
  });

  // 【補足】購読プロセスが予期せず終了したら、待ち時間（バックオフ）の後に同じ購読元を再起動すること。
  // vi.useFakeTimers() でタイマーを偽物にし、advanceTimersByTimeAsync で時間を進めて検証する。
  it('restarts an event source after its consumer closes unexpectedly', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeDwsClient();
      await readyChannel(client);

      client.streams[0]?.subscription.close();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(2_000);

      expect(client.streams).toHaveLength(3);
      expect(client.streams[2]?.source).toEqual({ kind: 'at' });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】再起動中（起動完了待ち）の代替購読があるときに disconnect → connect した場合の挙動:
  // 保留キューが満杯で待機中の配信も含めて、届いたメッセージを捨てずに保留キューへ保存し（drain）、
  // 古い代替購読は停止、新しい接続では購読をやり直すこと。
  it('drains a replacement subscription that is still starting', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeDwsClient();
      const channel = await readyChannel(
        client,
        makeConfig({ groups: { '*': { requireMention: false } } }),
      );
      const subscribeToIm = client.subscribeToIm.bind(client);
      let releaseReplacement!: () => void;
      const replacementReady = new Promise<void>((resolve) => {
        releaseReplacement = resolve;
      });
      let groupSubscriptionCalls = 0;
      let replacementSubscription: FakeSubscription | undefined;
      client.subscribeToIm = vi.fn(async (source, onMessage, onError) => {
        if (source.kind !== 'group-all') {
          return subscribeToIm(source, onMessage, onError);
        }
        groupSubscriptionCalls += 1;
        if (groupSubscriptionCalls !== 1) {
          return subscribeToIm(source, onMessage, onError);
        }
        const subscription = new FakeSubscription();
        replacementSubscription = subscription;
        client.streams.push({ source, onMessage, onError, subscription });
        await replacementReady;
        return subscription;
      });

      client.streams[1]?.subscription.close();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(groupSubscriptionCalls).toBe(1);

      channel.seedPendingMessages(5_000);
      const replacementIndex = client.streams.findLastIndex(
        ({ source }) => source.kind === 'group-all',
      );
      const delivery = client.emitBurst(
        replacementIndex,
        ['first', 'second', 'third'].map((suffix) =>
          message(
            'user_im_message_receive_group_all',
            `replacement-startup-${suffix}`,
            'please preserve this group request',
            { conversationId: 'cid-group' },
          ),
        ),
      );
      await vi.waitFor(() =>
        expect(channel.pendingMessageCapacityWaiterCount()).toBe(1),
      );

      channel.disconnect();
      const reconnect = channel.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(groupSubscriptionCalls).toBe(1);

      releaseReplacement();
      await expect(delivery).resolves.toBeUndefined();
      await reconnect;

      expect(replacementSubscription?.stop).toHaveBeenCalledOnce();
      expect(groupSubscriptionCalls).toBe(2);
      expect(channel.inboundAttempts).toBe(0);
      expect(channel.pendingMessageIds().slice(-3)).toEqual([
        'replacement-startup-first',
        'replacement-startup-second',
        'replacement-startup-third',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】接続時の購読開始が「再試行可能」なエラーで失敗したら、待ってから再試行し、接続自体は成功させること。
  it('retries a retryable initial event subscription before failing startup', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeDwsClient();
      vi.spyOn(client, 'subscribeToIm').mockRejectedValueOnce(
        new DwsEventProcessError('try again', true),
      );

      const connecting = readyChannel(client);
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(connecting).resolves.toBeInstanceOf(DwsChannel);

      expect(client.subscribeToIm).toHaveBeenCalledTimes(3);
      expect(client.streams.map((item) => item.source)).toEqual([
        { kind: 'direct' },
        { kind: 'at' },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】エラーが 7 日後の再試行を求めても、待ち時間には上限があり、5 分以内に再試行して接続できること。
  it('caps retryable initial event subscription delay', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeDwsClient();
      vi.spyOn(client, 'subscribeToIm').mockRejectedValueOnce(
        new DwsEventProcessError('try much later', true, 7 * 24 * 60 * 60_000),
      );

      const connecting = readyChannel(client);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await expect(connecting).resolves.toBeInstanceOf(DwsChannel);

      expect(client.subscribeToIm).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  // R4-3: `retryable: false` is terminal before ready (`retryLimit` returns
  // 0), but `scheduleImRestart` never consulted it, and `startImSource` resets
  // `restartAttempts` to 0 every time a subscription becomes ready — so the
  // backoff exponent stayed at 0 and a permanently denied consumer was
  // respawned at a constant ~3s, forever, while the channel reported itself
  // connected and delivered nothing for that source.
  // 日本語
  // R4-3: `retryable: false`（再試行不可）のエラーは、購読が準備完了になる前なら終端扱い（`retryLimit` が 0 を返す）。
  // しかし `scheduleImRestart` はこの値を見ておらず、さらに `startImSource` は購読が準備完了になるたびに
  // `restartAttempts` を 0 に戻していた。そのためバックオフの指数は 0 のまま、恒久的に拒否される購読プロセスが
  // 約 3 秒間隔で永遠に再起動され続け、チャネルは「接続中」と報告しながらその購読元からは何も届けていなかった。
  // 【補足】準備完了後に再試行不可のエラーで終了した購読は、再起動しないこと（60 秒進めても購読は増えない）。
  it('stops restarting a source that died permanently after becoming ready', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeDwsClient();
      await readyChannel(client);

      client.streams[0]?.onError(
        new DwsEventProcessError('subscription is not allowed', false),
      );
      client.streams[0]?.subscription.close();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(60_000);

      // No respawn — the two streams `readyChannel` opened, and nothing more.
      // 再起動なし。`readyChannel` が開いた 2 本の購読だけで、それ以上は無い。
      expect(client.streams).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】再起動した購読が準備完了になったら再起動回数がリセットされ、再び落ちても短い待ちで再起動されること。
  it('resets restart allowance when a replacement stream becomes ready', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeDwsClient();
      await readyChannel(client);

      client.streams[0]?.subscription.close();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(2_000);
      client.streams[2]?.subscription.close();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(2_000);

      expect(client.streams[3]?.source).toEqual({ kind: 'at' });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】再起動のための再試行回数を使い切っても、購読の再起動自体は諦めずに続けること。
  it('keeps retrying after the replacement retry budget is exhausted', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeDwsClient();
      await readyChannel(client);
      const subscribe = vi
        .spyOn(client, 'subscribeToIm')
        .mockRejectedValueOnce(new DwsEventProcessError('retry one', true))
        .mockRejectedValueOnce(new DwsEventProcessError('retry two', true))
        .mockRejectedValueOnce(new DwsEventProcessError('retry three', true));

      client.streams[0]?.subscription.close();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(30_000);

      expect(subscribe).toHaveBeenCalledTimes(4);
      expect(client.streams[2]?.source).toEqual({ kind: 'at' });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】@メンションを受信したらエージェントへ渡し、その会話（グループ）を送信先として記録して、返信がグループに送られること。
  it('dispatches an @ message and remembers its group delivery target', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);

    await client.emit(
      0,
      message('user_im_message_receive_at', 'message-1', 'please help', {
        referencedText: 'Qwen Code is slow after connecting over SSH.',
      }),
    );
    await channel.sendMessage('cid-1', 'done');

    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'cid-1',
        messageId: 'message-1',
        senderId: 'open-alice',
        text: 'please help',
        isGroup: true,
        isMentioned: true,
        isReplyToBot: false,
        referencedText: 'Qwen Code is slow after connecting over SSH.',
      }),
    ]);
    expect(client.sendImMessage).toHaveBeenCalledWith(
      { kind: 'group', conversationId: 'cid-1' },
      'done',
      expect.any(String),
    );
  });

  // 【補足】ユーザーが別メッセージを引用して発言した場合、引用元の本文（referencedText）が返信の文脈としてプロンプトに入ること。
  it('adds live quoted text to the agent prompt as reply context', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(client);

    await client.emit(
      0,
      message('user_im_message_receive_at', 'quoted-message', 'please help', {
        referencedText: 'Qwen Code is slow after connecting over SSH.',
      }),
    );

    expect(bridge.prompt).toHaveBeenCalledWith(
      'session-1',
      expect.stringContaining(
        '[Replying to: "Qwen Code is slow after connecting over SSH."]',
      ),
      expect.any(Object),
    );
  });

  // 【補足】接続前の古いイベントが再配信されても、それを元にペアリング要求（承認コードの送信）を作らないこと。
  // 再起動のたびに過去の発言者へ承認コードが送られてしまうのを防ぐ。
  it('does not create pairing requests from historical replayed events', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(client);

    await client.emit(1, {
      type: 'user_im_message_receive_o2o_all',
      eventId: 'old-event',
      messageId: 'old-message',
      conversationId: 'old-conversation',
      content: 'old message',
      senderId: 'open-old-sender',
      senderName: 'Old sender',
      eventTime: Date.now() - 60_000,
    });

    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(client.sendImMessage).not.toHaveBeenCalled();
  });

  // 【補足】通常の本文も、「/」で始まるがコマンドではない本文（例: パス）も、そのままの文字列でエージェントへ渡ること。
  it('dispatches ordinary text and preserves literal slash-prefixed text', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const messages = [
      ['plain', 'please review 123'],
      ['command', '/review'],
      ['similar', '/reviewer 123'],
      ['embedded', 'please /review 123'],
      ['wrong-case', '/Review 123'],
      ['joined', '@Qwen/review 123'],
      ['multiple-mentions', '@Qwen@Other /review 123'],
    ];
    for (const [messageId, content] of messages) {
      await client.emit(
        1,
        message('user_im_message_receive_o2o_all', messageId, content),
      );
    }
    expect(channel.inbound).toEqual(
      messages.map(([messageId, text]) =>
        expect.objectContaining({ messageId, text }),
      ),
    );
  });

  // 【補足】DingTalk が生成する文書コメント通知カードを受信したら、文書を読み込み（readDocument）、文書タスクとして処理すること。
  it('dispatches provider-generated document notifications', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client, makeConfig());

    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'document-without-prefix',
        documentMentionCard('doc-prefixed'),
      ),
    );

    expect(client.readDocument).toHaveBeenCalledWith(
      'doc-prefixed',
      expect.any(AbortSignal),
    );
    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'doc-prefixed',
        threadId: '1786589783750e2a797d2c2c141c295519dbcb07f2274',
      }),
    ]);
  });

  // 【補足】接続前の時刻を持つ再配信（stale replay）の文書通知は、ライブ購読では捨てても、履歴ポーリングで回収されること。
  it('lets polling recover a stale replayed document notification', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const replay = message(
      'user_im_message_receive_o2o_all',
      'replayed-document',
      documentMentionCard('doc-replayed', 'comment-replayed'),
      { eventTime: Date.now() - 60_000 },
    );
    client.directMessages = [replay];

    await client.emit(1, replay);
    await channel.poll();

    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'doc-replayed',
        threadId: 'comment-replayed',
      }),
    ]);
  });

  // 【補足】接続前の時刻の個人チャットも同様に、ライブ購読ではログを出して保留し、ポーリングで 1 回だけ処理されること。
  it('lets polling recover a stale replayed direct message', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const client = new FakeDwsClient();
      const channel = await readyChannel(client);
      const replay = message(
        'user_im_message_receive_o2o_all',
        'replayed-direct',
        'stale direct request',
        { eventTime: Date.now() - 60_000 },
      );
      client.directMessages = [replay];

      await client.emit(1, replay);
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('parked a stale direct message'),
      );
      await channel.poll();

      expect(channel.inbound).toEqual([
        expect.objectContaining({
          chatId: 'cid-1',
          messageId: 'replayed-direct',
          text: 'stale direct request',
        }),
      ]);

      await channel.poll();
      expect(channel.inbound).toHaveLength(1);
    } finally {
      stderr.mockRestore();
    }
  });

  // R3-2: the stale-replay rescue is deliberately direct-only; every other
  // source is still marked processed and dropped here. The mark is what keeps
  // a replayed mention from becoming a fresh turn after a restart: the
  // persisted mention watermark re-opens the overlap window over the downtime
  // gap — which can lie entirely before the new connection's drop boundary —
  // so history polling re-fetches the replay and only the mark drops it.
  // 日本語
  // R3-2: 古い再配信を救済するのは意図的に個人チャット（direct）だけ。それ以外の購読元のものは、ここで処理済みとして
  // 記録した上で捨てる。この記録こそが、再起動後に再配信のメンションが新しいターンになるのを防いでいる:
  // 永続化されたメンションのウォーターマークは停止期間をまたいで重なり窓を開き直す（その期間は新しい接続の
  // 破棄境界より完全に前にあり得る）ため、履歴ポーリングは再配信分を取り直してしまい、それを落とせるのは記録だけだから。
  it('still drops a stale replayed non-direct message', async () => {
    vi.useFakeTimers();
    try {
      const name = 'stale-at-replay-dws';
      const firstClient = new FakeDwsClient();
      const first = await readyChannel(firstClient, makeConfig(), name);
      firstClient.mentionedMessages = [
        message('user_im_message_receive_at', 'seed-mention', '@Qwen seed'),
      ];
      await first.poll();
      expect(first.inbound).toHaveLength(1);
      first.disconnect();

      await vi.advanceTimersByTimeAsync(30_000);

      const secondClient = new FakeDwsClient();
      const second = await readyChannel(secondClient, makeConfig(), name);
      const replay = message(
        'user_im_message_receive_at',
        'stale-at-replay',
        '@Qwen stale mention',
        { eventTime: Date.now() - 15_000 },
      );
      secondClient.mentionedMessages = [replay];
      const windows: Array<[number, number]> = [];
      const listMentionedMessages =
        secondClient.listMentionedMessages.getMockImplementation();
      secondClient.listMentionedMessages.mockImplementation(
        async (startTime, endTime, signal, cursor) => {
          windows.push([startTime, endTime]);
          return listMentionedMessages!(startTime, endTime, signal, cursor);
        },
      );

      await secondClient.emit(0, replay);
      expect(second.inbound).toEqual([]);

      await second.poll();
      expect(second.inbound).toEqual([]);
      // The restored watermark's window has to actually reach back over the
      // replay — asserting only on `inbound` would pass on a watermark that
      // restarted at the second connect and silently vacate the witness.
      // 日本語
      // 復元したウォーターマークの時間窓が、本当に再配信分の時刻まで遡っていることを確かめる必要がある。
      // `inbound` だけを検証すると、2 回目の接続時から始まるウォーターマークでも合格してしまい、検証の意味がなくなる。
      expect(windows[0][0]).toBeLessThanOrEqual(replay.eventTime!);
      expect(windows[0][1]).toBeGreaterThanOrEqual(replay.eventTime!);
    } finally {
      vi.useRealTimers();
    }
  });

  // R4-4: the pullback above only rescues the replay if the poll that was in
  // flight when it happened does not finish by writing its own window's end
  // back over it. `checkpoint.endTime` is always past the replay's `eventTime`,
  // and the replay is left UNMARKED on purpose — so one clobber puts it outside
  // every future window, forever, with no log and no error.
  // 日本語
  // R4-4: 上記の「引き戻し」（ウォーターマークを再配信分の時刻まで戻すこと）は、その時点で実行中だったポーリングが
  // 完了時に自分の時間窓の終端でウォーターマークを上書きしない場合にしか再配信を救えない。
  // `checkpoint.endTime` は常に再配信の `eventTime` より後で、再配信は意図的に「未処理」のまま残してある。
  // そのため 1 回上書きされただけで、再配信はログもエラーも無く、以後のどの時間窓からも永久に外れてしまう。
  // 【補足】ポーリング実行中に再配信が届いても、引き戻しが失われず次のポーリングで回収されることを確認する。
  it('keeps the stale-replay pullback when a poll was already in flight', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const replay = message(
      'user_im_message_receive_o2o_all',
      'replayed-in-flight',
      documentMentionCard('doc-inflight', 'comment-inflight'),
      { eventTime: Date.now() - 60_000 },
    );
    const windows: Array<[number, number]> = [];
    const listDirectMessages =
      client.listDirectMessages.getMockImplementation();
    client.listDirectMessages.mockImplementation(
      async (startTime, endTime, signal, cursor) => {
        windows.push([startTime, endTime]);
        // The replay lands while this window's fetch is awaiting — the exact
        // race `runLoop` opens on connect, since the IM subscriptions start
        // before the first poll.
        // 日本語
        // この時間窓の取得を待っている最中に再配信が届く。IM 購読は最初のポーリングより先に始まるので、
        // これは接続直後に `runLoop` が実際に作り出す競合そのもの。
        if (windows.length === 1) await client.emit(1, replay);
        return listDirectMessages!(startTime, endTime, signal, cursor);
      },
    );

    await channel.poll();
    client.directMessages = [replay];
    await channel.poll();

    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'doc-inflight',
        threadId: 'comment-inflight',
      }),
    ]);
    // The second window has to actually reach back over the replay; asserting
    // only on `inbound` would pass on a fake that ignored its window.
    // 日本語
    // 2 回目の時間窓が実際に再配信分まで遡っている必要がある。`inbound` だけの検証では、時間窓を無視する偽物でも合格してしまう。
    expect(windows[1][0]).toBeLessThanOrEqual(replay.eventTime!);
  });

  // R6-1: the flag `pollOnce` consults is cleared before every fetch, so it
  // only ever covers a replay that landed DURING one. A pullback in the gap
  // between two polls is reset before it is read, and a persisted multi-page
  // checkpoint then resumes a window that starts after the replay and finishes
  // by writing its own `endTime` back over the pulled-back watermark — the
  // same permanent loss R4-4 closed, through the other door.
  // 日本語
  // R6-1: `pollOnce` が参照するフラグは毎回の取得の前にクリアされるため、取得「中」に届いた再配信しかカバーしない。
  // 2 回のポーリングの合間に起きた引き戻しは読まれる前にリセットされ、さらに永続化された複数ページのチェックポイントが
  // 再配信より後から始まる時間窓を再開し、完了時に自分の `endTime` で引き戻したウォーターマークを上書きしてしまう。
  // R4-4 で塞いだのと同じ恒久的な取りこぼしが、別の入口から起きていた。
  it('keeps a stale-replay pullback that arrives between two polls', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const replay = message(
      'user_im_message_receive_o2o_all',
      'replayed-between-polls',
      documentMentionCard('doc-between', 'comment-between'),
      { eventTime: Date.now() - 60_000 },
    );
    const windows: Array<[number, number]> = [];
    const listDirectMessages =
      client.listDirectMessages.getMockImplementation();
    client.listDirectMessages.mockImplementation(
      async (startTime, endTime, signal, cursor) => {
        windows.push([startTime, endTime]);
        const page = await listDirectMessages!(
          startTime,
          endTime,
          signal,
          cursor,
        );
        // The first window is bounded, so the poll persists a checkpoint to
        // resume from — the restart-after-downtime state.
        // 日本語
        // 最初の時間窓は件数で打ち切られるので、ポーリングは再開用のチェックポイントを保存する（停止明けの再起動と同じ状態）。
        return windows.length === 1
          ? { ...page, nextCursor: 'cursor-page-2' }
          : page;
      },
    );

    await channel.poll();
    expect(channel.notificationCheckpoint()).toEqual(
      expect.objectContaining({ cursor: 'cursor-page-2' }),
    );

    // No poll is in flight here: this is the 5-second gap between them.
    // 日本語
    // ここではポーリングは実行中でない。これはポーリング間の 5 秒の隙間。
    await client.emit(1, replay);
    expect(channel.notificationCheckpoint()).toBeUndefined();

    client.directMessages = [replay];
    await channel.poll();

    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'doc-between',
        threadId: 'comment-between',
      }),
    ]);
    // The resumed checkpoint's window would have opened past the replay; the
    // one actually issued has to reach back over it.
    // 日本語
    // 再開されたチェックポイントの時間窓なら再配信より後から始まっていたはず。実際に発行された時間窓は再配信まで遡る必要がある。
    expect(windows[1][0]).toBeLessThanOrEqual(replay.eventTime!);
  });

  // 【補足】通常の個人チャットを受け付け、その相手個人（openDingTalkId）宛てに返信すること。
  it('accepts ordinary direct messages and replies to that user', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);

    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'message-1', 'check my todo'),
    );
    await channel.sendMessage('cid-1', 'done');

    expect(channel.inbound[0]).toMatchObject({
      text: 'check my todo',
      isGroup: false,
      isMentioned: false,
    });
    expect(client.sendImMessage).toHaveBeenCalledWith(
      { kind: 'direct', openDingTalkId: 'open-alice' },
      'done',
      expect.any(String),
    );
  });

  // 【補足】会話ごとに直列キューが分かれているため、ある会話の処理が止まっていても別の会話は並行して処理されること。
  it('does not let one direct conversation block another', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseSecond!: () => void;
    const secondBlocked = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const started: string[] = [];
    channel.inboundHandler = async (envelope) => {
      started.push(envelope.messageId);
      if (envelope.messageId === 'conversation-a') await firstBlocked;
      if (envelope.messageId === 'conversation-b') await secondBlocked;
      channel.inbound.push(envelope);
    };

    const firstDelivery = client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'conversation-a',
        'first request',
        { conversationId: 'conversation-a' },
      ),
    );
    await vi.waitFor(() => expect(started).toEqual(['conversation-a']));
    expect(channel.pendingMessageIds()).toEqual(['conversation-a']);

    const secondDelivery = client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'conversation-b',
        'second request',
        { conversationId: 'conversation-b' },
      ),
    );

    await vi.waitFor(() =>
      expect(started).toEqual(['conversation-a', 'conversation-b']),
    );
    expect(channel.pendingMessageIds()).toEqual([
      'conversation-a',
      'conversation-b',
    ]);
    releaseFirst();
    releaseSecond();
    await Promise.all([firstDelivery, secondDelivery]);
    await vi.waitFor(() => expect(channel.inbound).toHaveLength(2));
    await vi.waitFor(() => expect(channel.pendingMessageIds()).toEqual([]));
  });

  // 【補足】followup モード（前のターンが終わってから次を処理）では、同じ会話のメッセージが受信順に 1 件ずつ処理されること。
  it('preserves direct-message order within one conversation', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({ dispatchMode: 'followup' }),
    );
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let promptCount = 0;
    (bridge.prompt as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      promptCount += 1;
      if (promptCount === 1) await firstBlocked;
      return 'response';
    });

    const firstDelivery = client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'conversation-a-1',
        'first request',
        { conversationId: 'conversation-a' },
      ),
    );
    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledOnce());
    const secondDelivery = client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'conversation-a-2',
        'second request',
        { conversationId: 'conversation-a' },
      ),
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(bridge.prompt).toHaveBeenCalledOnce();
    releaseFirst();
    await Promise.all([firstDelivery, secondDelivery]);
    expect(bridge.prompt).toHaveBeenCalledTimes(2);
  });

  // 【補足】3 件目以降も順序が保たれ、会話の処理が全部終わったら会話キューの末尾（tail）の記録が解放されること（メモリリーク防止）。
  it('keeps direct-message order past the second turn and frees the tail', async () => {
    const client = new FakeDwsClient();
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({ dispatchMode: 'followup' }),
    );
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondBlocked = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let promptCount = 0;
    (bridge.prompt as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      promptCount += 1;
      if (promptCount === 1) await firstBlocked;
      if (promptCount === 2) await secondBlocked;
      return 'response';
    });
    const emit = (messageId: string, content: string) =>
      client.emit(
        1,
        message('user_im_message_receive_o2o_all', messageId, content, {
          conversationId: 'conversation-ordered',
        }),
      );

    const first = emit('ordered-1', 'first request');
    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledOnce());
    const second = emit('ordered-2', 'second request');

    // Turn 1 settles while turn 2 becomes the conversation tail. Without the
    // identity guard, turn 1's cleanup clears turn 2's entry, so the running
    // conversation loses the tail that later turns must queue behind.
    // 日本語
    // ターン 1 が完了する間に、ターン 2 が会話の末尾になる。同一性のチェックが無いと、ターン 1 の後片付けがターン 2 の
    // エントリを消してしまい、実行中の会話は後続のターンが並ぶべき末尾を失う。
    releaseFirst();
    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(2));
    expect(channel.conversationTailIds()).toEqual(['conversation-ordered']);

    const third = emit('ordered-3', 'third request');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(bridge.prompt).toHaveBeenCalledTimes(2);

    releaseSecond();
    await Promise.all([first, second, third]);
    expect(bridge.prompt).toHaveBeenCalledTimes(3);
    // A drained conversation must not keep a resolved tail around.
    // 処理し終えた会話が、解決済みの末尾を持ち続けてはいけない。
    await vi.waitFor(() => expect(channel.conversationTailIds()).toEqual([]));
  });

  // 【補足】既定の steer モード（新しい発言で実行中のターンを差し替える）でも、1 件目のメモリ意図分類
  // （「覚えて」等のチャネルメモリ操作かを判定する memoryIntentClassifier）が終わる前に届いた 2 件目が、
  // 先にエージェントへ渡されて順序が逆転しないこと。分類が終わるまで prompt は 1 回も呼ばれない。
  it('preserves default steer order while the first message is classified', async () => {
    const client = new FakeDwsClient();
    let finishClassification!: (result: {
      intent: 'none';
      confidence: number;
    }) => void;
    const classification = new Promise<{
      intent: 'none';
      confidence: number;
    }>((resolve) => {
      finishClassification = resolve;
    });
    const memoryIntentClassifier = {
      classifyChannelMemoryIntent: vi
        .fn()
        .mockReturnValueOnce(classification)
        .mockResolvedValue({ intent: 'none', confidence: 0.9 }),
    };
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig(),
      'classified-order-dws',
      {
        channelMemory: makeChannelMemory(),
        memoryIntentClassifier,
      },
    );
    (bridge.cancelSession as ReturnType<typeof vi.fn>).mockResolvedValue(
      undefined,
    );

    const firstDelivery = client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'classified-first',
        'remember this please',
        { conversationId: 'conversation-a' },
      ),
    );
    await vi.waitFor(() =>
      expect(
        memoryIntentClassifier.classifyChannelMemoryIntent,
      ).toHaveBeenCalledOnce(),
    );
    const secondDelivery = client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'classified-second',
        'what time is it',
        { conversationId: 'conversation-a' },
      ),
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(bridge.prompt).not.toHaveBeenCalled();
    finishClassification({ intent: 'none', confidence: 0.9 });
    await Promise.all([firstDelivery, secondDelivery]);
    expect(
      (bridge.prompt as ReturnType<typeof vi.fn>).mock.calls.map(
        (call) => call[1] as string,
      ),
    ).toEqual([
      expect.stringContaining('remember this please'),
      expect.stringContaining('what time is it'),
    ]);
  });

  // 【補足】保留メッセージの再処理（replay）を同時に走らせる数に上限（16）があること。大量の保留でエージェントを溢れさせないため。
  it('caps concurrent direct-message replay dispatches', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    channel.seedPendingMessages(25, true);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    channel.inboundHandler = async (envelope) => {
      await blocked;
      channel.inbound.push(envelope);
    };

    await channel.poll();
    await vi.waitFor(() => expect(channel.inboundAttempts).toBe(16));
    expect(channel.inboundAttempts).toBeLessThan(25);

    release();
    await vi.waitFor(() => expect(channel.pendingMessageIds()).toHaveLength(9));
  });

  // 【補足】1 つの会話の保留が再処理の枠を全部使ってしまい、独立した別の会話が待たされることがないこと。
  it('does not let one replay conversation consume every source slot', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    channel.seedPendingMessages(16);
    channel.appendPendingMessage(
      { kind: 'direct' },
      message(
        'user_im_message_receive_o2o_all',
        'independent-replay',
        'independent request',
        { conversationId: 'conversation-independent' },
      ),
    );
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    channel.inboundHandler = async (envelope) => {
      started.push(envelope.chatId);
      if (envelope.chatId === 'conversation-capacity') await blocked;
      channel.inbound.push(envelope);
    };

    try {
      await channel.poll();
      await vi.waitFor(() =>
        expect(started).toEqual([
          'conversation-capacity',
          'conversation-independent',
        ]),
      );
      channel.appendPendingMessage(
        { kind: 'direct' },
        message(
          'user_im_message_receive_o2o_all',
          'later-independent-replay',
          'later independent request',
          { conversationId: 'conversation-later-independent' },
        ),
      );
      await channel.poll();
      await vi.waitFor(() =>
        expect(started).toContain('conversation-later-independent'),
      );
    } finally {
      release();
    }
  });

  // 【補足】購読元ごとの上限で待たされた古いメッセージを、新しい別の購読元のメッセージが追い越さないこと（受信順の維持）。
  it('does not let a newer replay source overtake a source-capped message', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({ groups: { '*': { requireMention: false } } }),
    );
    for (let index = 0; index < 16; index += 1) {
      channel.appendPendingMessage(
        { kind: 'at' },
        message(
          'user_im_message_receive_at',
          `at-capacity-${index}`,
          `request ${index}`,
          { conversationId: `conversation-at-capacity-${index}` },
        ),
      );
    }
    channel.appendPendingMessage(
      { kind: 'at' },
      message('user_im_message_receive_at', 'mixed-older-at', 'older request', {
        conversationId: 'conversation-mixed-source',
      }),
    );
    channel.appendPendingMessage(
      { kind: 'group-all' },
      message(
        'user_im_message_receive_group_all',
        'mixed-newer-group',
        'newer request',
        { conversationId: 'conversation-mixed-source' },
      ),
    );
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    channel.inboundHandler = async (envelope) => {
      started.push(envelope.messageId);
      if (envelope.messageId.startsWith('at-capacity-')) await blocked;
      channel.inbound.push(envelope);
    };

    await channel.poll();
    await vi.waitFor(() => expect(started).toHaveLength(16));
    expect(started).not.toContain('mixed-newer-group');

    release();
    await vi.waitFor(() =>
      expect(channel.pendingMessageIds()).toEqual([
        'mixed-older-at',
        'mixed-newer-group',
      ]),
    );
    await channel.poll();
    await vi.waitFor(() =>
      expect(started.slice(-2)).toEqual([
        'mixed-older-at',
        'mixed-newer-group',
      ]),
    );
  });

  // 【補足】上限で待たされている保留分は、新しく履歴から取れたメンションより先に処理されること。
  it('queues source-capped backlog before newer mention history', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    for (let index = 0; index < 16; index += 1) {
      channel.appendPendingMessage(
        { kind: 'at' },
        message(
          'user_im_message_receive_at',
          `history-capacity-${index}`,
          `request ${index}`,
          { conversationId: `conversation-history-capacity-${index}` },
        ),
      );
    }
    channel.appendPendingMessage(
      { kind: 'at' },
      message(
        'user_im_message_receive_at',
        'history-older-pending',
        'older request',
        { conversationId: 'conversation-history-order' },
      ),
    );
    client.mentionedMessages = [
      message(
        'user_im_message_receive_at',
        'history-newer-message',
        'newer request',
        { conversationId: 'conversation-history-order' },
      ),
    ];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    channel.inboundHandler = async (envelope) => {
      started.push(envelope.messageId);
      if (envelope.messageId !== 'history-newer-message') await blocked;
      channel.inbound.push(envelope);
    };

    await channel.poll();
    await vi.waitFor(() => expect(started).toHaveLength(17));
    expect(started.at(-1)).toBe('history-older-pending');
    expect(started).not.toContain('history-newer-message');

    release();
    await vi.waitFor(() =>
      expect(started.slice(-2)).toEqual([
        'history-older-pending',
        'history-newer-message',
      ]),
    );
  });

  // 【補足】グループ全件購読で「メンション必須なので対象外」と判定された写しが保留に残っていても、
  // メンション履歴から取れた同じメッセージがそれを置き換えて処理されること。
  it('lets mention history replace a source-capped filtered ambient copy', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({
        groups: {
          '*': { requireMention: false },
          'conversation-filtered-history': { requireMention: true },
        },
      }),
    );
    for (let index = 0; index < 16; index += 1) {
      channel.appendPendingMessage(
        { kind: 'group-all' },
        message(
          'user_im_message_receive_group_all',
          `group-history-capacity-${index}`,
          `request ${index}`,
          { conversationId: `conversation-group-history-${index}` },
        ),
      );
    }
    const shared = message(
      'user_im_message_receive_group_all',
      'filtered-history-copy',
      'please help',
      { conversationId: 'conversation-filtered-history' },
    );
    channel.appendPendingMessage({ kind: 'group-all' }, shared);
    client.mentionedMessages = [
      { ...shared, type: 'user_im_message_receive_at' },
    ];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    channel.inboundHandler = async (envelope) => {
      started.push(envelope.messageId);
      if (envelope.messageId.startsWith('group-history-capacity-')) {
        await blocked;
      }
      channel.inbound.push(envelope);
    };

    await channel.poll();
    await vi.waitFor(() => expect(started).toHaveLength(17));
    expect(started.at(-1)).toBe('filtered-history-copy');

    release();
    await vi.waitFor(() =>
      expect(channel.pendingMessageIds()).not.toContain(
        'filtered-history-copy',
      ),
    );
  });

  // 【補足】保留中にそのグループの設定がメンション必須に変わったら、メンションの無い保留メッセージは再処理せず破棄すること。
  it('drops explicit-group pending work after mentions become required', async () => {
    const name = 'explicit-group-config-change-dws';
    const firstClient = new FakeDwsClient();
    const first = await readyChannel(
      firstClient,
      makeConfig({
        groups: {
          'conversation-explicit': { requireMention: false },
        },
      }),
      name,
    );
    first.appendPendingMessage(
      { kind: 'group', conversationId: 'conversation-explicit' },
      message(
        'user_im_message_receive_group',
        'explicit-before-config-change',
        'ordinary message',
        { conversationId: 'conversation-explicit' },
      ),
    );
    first.disconnect();

    const secondClient = new FakeDwsClient();
    const second = await readyChannel(
      secondClient,
      makeConfig({
        groups: {
          'conversation-explicit': { requireMention: true },
        },
      }),
      name,
    );
    await second.poll();

    expect(second.inbound).toEqual([]);
    expect(second.pendingMessageIds()).toEqual([]);
  });

  // 【補足】再起動後、同じ会話では保留していた古いメッセージが、新しく届いたライブメッセージより先に処理されること。
  it('queues persisted messages before a new live message in the same conversation', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({ dispatchMode: 'followup' }),
    );
    channel.seedPendingMessages(2);
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const started: string[] = [];
    channel.inboundHandler = async (envelope) => {
      started.push(envelope.messageId);
      if (envelope.messageId === 'parked-0') await firstBlocked;
      channel.inbound.push(envelope);
    };

    const live = client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'live-after-restart',
        'new request',
        { conversationId: 'conversation-capacity' },
      ),
    );
    await vi.waitFor(() => expect(started).toEqual(['parked-0']));

    releaseFirst();
    await live;
    expect(started).toEqual(['parked-0', 'parked-1', 'live-after-restart']);
  });

  // 【補足】ある会話のライブメッセージが大量に滞留していても、別会話の保留メッセージの再処理が締め出されないこと。
  it('does not let a live followup backlog starve parked replay dispatches', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({ dispatchMode: 'followup' }),
    );
    // One parked failed direct message, in a conversation of its own. Replay is
    // its only redelivery surface, so a starved replay pass strands it.
    // 日本語
    // 失敗して保留された個人チャットが 1 件、独立した会話にある。再処理が唯一の再配信経路なので、再処理が締め出されると取り残される。
    channel.seedPendingMessages(1);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    channel.inboundHandler = async () => blocked;

    // A single conversation's backlog fills queuedMessages to the cap
    // while only the head turn actually runs.
    // 日本語
    // 1 つの会話の滞留が queuedMessages を上限まで埋めるが、実際に走っているのは先頭のターンだけ。
    const deliveries = Array.from({ length: 16 }, (_unused, index) =>
      client.emit(
        1,
        message(
          'user_im_message_receive_o2o_all',
          `backlog-${index}`,
          `request ${index}`,
          { conversationId: 'conversation-backlog' },
        ),
      ),
    );
    await vi.waitFor(() => expect(channel.inboundAttempts).toBe(1));
    expect(channel.pendingMessageIds()).toHaveLength(17);

    await channel.poll();

    // The parked entry belongs to another conversation, so it dispatches
    // immediately once the cap stops counting the backlog.
    // 日本語
    // 保留分は別の会話のものなので、上限が滞留分を数えなくなれば即座に処理が始まる。
    await vi.waitFor(() => expect(channel.inboundAttempts).toBe(2));
    expect(channel.replayDispatchCount()).toBe(1);

    release();
    await Promise.all(deliveries);
  });

  // 【補足】切断時に、処理待ちのキュー（queuedMessages）がメモリから消えること。
  it('clears queued direct messages when disconnected', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    channel.inboundHandler = async () => blocked;
    const event = message(
      'user_im_message_receive_o2o_all',
      'disconnect-queued',
      'request',
    );
    const key = `${event.conversationId}\0${event.messageId}`;

    const delivery = client.emit(1, event);
    await vi.waitFor(() => expect(channel.queuedMessage(key)).toBeDefined());
    channel.disconnect();

    expect(channel.queuedMessage(key)).toBeUndefined();
    release();
    await delivery;
  });

  // 【補足】切断時に会話キューの末尾も消し、再接続後の新しいメッセージが前の接続の（終わらない）処理の後ろに並ばないこと。
  it('drops conversation tails on disconnect so reconnects do not chain onto them', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({ dispatchMode: 'followup' }),
    );
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    channel.inboundHandler = async () => blocked;

    const stranded = client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'tail-before-disconnect',
        'first request',
        { conversationId: 'conversation-tail' },
      ),
    );
    await vi.waitFor(() => expect(channel.inboundAttempts).toBe(1));
    expect(channel.conversationTailIds()).toEqual(['conversation-tail']);

    channel.disconnect();
    expect(channel.conversationTailIds()).toEqual([]);
    // Isolate the in-memory tail lifecycle from persisted replay ordering.
    // A real parked message must stay ahead of newer live traffic after a
    // reconnect, which is covered separately above.
    // 日本語
    // メモリ上の末尾のライフサイクルを、永続化された再処理の順序から切り離して検証する。
    // 本物の保留メッセージが再接続後も新しいライブメッセージより先に来ることは、上の別テストで確認済み。
    channel.releasePendingMessage(
      'conversation-tail',
      'tail-before-disconnect',
    );

    await channel.connect();
    const afterReconnect = client.emit(
      client.streams.length - 1,
      message(
        'user_im_message_receive_o2o_all',
        'tail-after-reconnect',
        'second request',
        { conversationId: 'conversation-tail' },
      ),
    );

    // The pre-disconnect turn is still blocked. Had its tail survived, the new
    // message would chain behind a promise from the previous lifecycle and
    // never start.
    // 日本語
    // 切断前のターンはまだ止まったまま。その末尾が残っていたら、新しいメッセージは前のライフサイクルの Promise の後ろに連結され、
    // いつまでも始まらない。
    await vi.waitFor(() => expect(channel.inboundAttempts).toBe(2));

    release();
    await Promise.all([stranded, afterReconnect]);
  });

  // 【補足】前の接続世代の処理が、最新の接続の「処理開始」ゲート（同じ会話の次のメッセージを始めてよいかの合図）を
  // 誤って開けてしまわないこと。
  it('keeps stale reconnect work from releasing the latest message start gate', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    let releaseOld!: () => void;
    const oldBlocked = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    let releaseReplay!: () => void;
    const replayBlocked = new Promise<void>((resolve) => {
      releaseReplay = resolve;
    });
    const started: string[] = [];
    let repeatedAttempts = 0;
    channel.inboundHandler = async (envelope) => {
      started.push(envelope.messageId);
      if (envelope.messageId !== 'reconnected-same-key') {
        channel.inbound.push(envelope);
        return;
      }
      repeatedAttempts += 1;
      if (repeatedAttempts === 1) {
        await oldBlocked;
        throw new Error('old lifecycle failed');
      }
      await replayBlocked;
      channel.inbound.push(envelope);
    };

    const oldDelivery = client
      .emit(
        1,
        message(
          'user_im_message_receive_o2o_all',
          'reconnected-same-key',
          'first request',
          { conversationId: 'conversation-reconnect-order' },
        ),
      )
      .catch(() => undefined);
    await vi.waitFor(() => expect(started).toEqual(['reconnected-same-key']));
    channel.disconnect();
    await channel.connect();

    const staleNewerDelivery = client.emit(
      client.streams.length - 1,
      message(
        'user_im_message_receive_o2o_all',
        'reconnected-newer',
        'second request',
        { conversationId: 'conversation-reconnect-order' },
      ),
    );
    await vi.waitFor(() =>
      expect(
        channel.queuedMessage(
          'conversation-reconnect-order\0reconnected-newer',
        ),
      ).toBeDefined(),
    );
    channel.disconnect();
    await channel.connect();
    channel.releasePendingMessage(
      'conversation-reconnect-order',
      'reconnected-newer',
    );

    const latestDelivery = client.emit(
      client.streams.length - 1,
      message(
        'user_im_message_receive_o2o_all',
        'reconnected-latest',
        'third request',
        { conversationId: 'conversation-reconnect-order' },
      ),
    );
    releaseOld();
    await vi.waitFor(() =>
      expect(started).toEqual(['reconnected-same-key', 'reconnected-same-key']),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(started).not.toContain('reconnected-newer');
    expect(started).not.toContain('reconnected-latest');

    releaseReplay();
    await Promise.all([oldDelivery, staleNewerDelivery, latestDelivery]);
    expect(started).toEqual([
      'reconnected-same-key',
      'reconnected-same-key',
      'reconnected-latest',
    ]);
  });

  // 【補足】受け入れ前にフィルタされた（ボット宛てでない）グループの通常発言も、グループ履歴（文脈）としては保持され、
  // 後のメンション時にプロンプトに含まれること。重複して含まれないことも確認する。
  it('preserves ambient group history filtered before admission', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({
        groupHistoryLimit: 5,
        groups: {
          '*': { requireMention: false },
          'conversation-shadowed': {
            dispatchMode: 'followup',
            requireMention: true,
          },
        },
      }),
      'filtered-group-history-dws',
      { groupHistoryPath: join(qwenHome, 'group-history.json') },
    );

    await client.emit(
      1,
      message(
        'user_im_message_receive_group_all',
        'ambient-shadowed',
        'ambient chatter in the shadowed group',
        { conversationId: 'conversation-shadowed' },
      ),
    );
    await client.emit(
      1,
      message(
        'user_im_message_receive_group_all',
        'ambient-shadowed',
        'ambient chatter in the shadowed group',
        { conversationId: 'conversation-shadowed' },
      ),
    );
    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'mention-shadowed',
        '@QwenBot summarize the conversation',
        { conversationId: 'conversation-shadowed' },
      ),
    );

    const prompt = String(vi.mocked(bridge.prompt).mock.calls[0]?.[1]);
    expect(prompt.match(/ambient chatter in the shadowed group/g)).toHaveLength(
      1,
    );
  });

  // 【補足】対象のグループの通常発言が、グループ履歴として次のプロンプトに含まれること。
  it('retains eligible ambient group history', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({
        groupHistoryLimit: 5,
        groups: {
          '*': { requireMention: false },
          'conversation-shadowed': {
            dispatchMode: 'followup',
            requireMention: true,
          },
        },
      }),
      'ambient-group-history-dws',
      { groupHistoryPath: join(qwenHome, 'group-history.json') },
    );

    await client.emit(
      1,
      message(
        'user_im_message_receive_group_all',
        'ambient-message',
        'ambient chatter',
        { conversationId: 'conversation-shadowed' },
      ),
    );
    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'direct-mention',
        '@QwenBot summarize',
        { conversationId: 'conversation-shadowed' },
      ),
    );

    const prompt = String(vi.mocked(bridge.prompt).mock.calls[0]?.[1]);
    expect(prompt).toContain('ambient chatter');
  });

  // 【補足】同じ発言が @メンション購読とグループ購読の両方から届いた場合（双子 = twin）、グループ履歴に二重に入らないこと。
  it('does not add an @ message twin to its own group history', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({ groupHistoryLimit: 5 }),
      'filtered-group-twins-dws',
      { groupHistoryPath: join(qwenHome, 'group-history.json') },
    );
    const ambientFirst = message(
      'user_im_message_receive_group_all',
      'ambient-first-twin',
      'ambient first twin text',
    );

    await client.emit(1, ambientFirst);
    await client.emit(0, {
      ...ambientFirst,
      type: 'user_im_message_receive_at',
    });

    const mentionFirst = message(
      'user_im_message_receive_at',
      'mention-first-twin',
      'mention first twin text',
    );
    await client.emit(0, mentionFirst);
    await client.emit(1, {
      ...mentionFirst,
      type: 'user_im_message_receive_group_all',
    });
    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'next-mention',
        'next mention text',
      ),
    );

    const firstPrompt = String(vi.mocked(bridge.prompt).mock.calls[0]?.[1]);
    const nextPrompt = String(vi.mocked(bridge.prompt).mock.calls[2]?.[1]);
    expect(firstPrompt.match(/ambient first twin text/g)).toHaveLength(1);
    expect(nextPrompt).not.toContain('ambient first twin text');
    expect(nextPrompt).not.toContain('mention first twin text');
  });

  // 【補足】処理済みのスラッシュコマンドの双子はグループ履歴から消すが、他の履歴は消さないこと。
  it('forgets a handled slash-command twin without draining other history', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({
        groupHistoryLimit: 5,
        groups: {
          '*': { requireMention: false },
          'conversation-command': { requireMention: true },
        },
      }),
      'filtered-command-twin-dws',
      { groupHistoryPath: join(qwenHome, 'group-history.json') },
    );
    const command = message(
      'user_im_message_receive_group_all',
      'command-twin',
      '@QwenBot /compact',
      { conversationId: 'conversation-command' },
    );

    await client.emit(1, command);
    await client.emit(0, {
      ...command,
      type: 'user_im_message_receive_at',
    });
    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'next-command-mention',
        'what happened?',
        { conversationId: 'conversation-command' },
      ),
    );

    const nextPrompt = String(vi.mocked(bridge.prompt).mock.calls[1]?.[1]);
    expect(nextPrompt).not.toContain('/compact');
  });

  // 【補足】チャネル側でローカル処理したコマンド（/who など。エージェントを呼ばない）の双子も、グループ履歴に残さないこと。
  it('forgets a locally handled slash-command twin', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({
        groupHistoryLimit: 5,
        groups: {
          '*': { requireMention: false },
          'conversation-command': { requireMention: true },
        },
      }),
      'filtered-local-command-twin-dws',
      { groupHistoryPath: join(qwenHome, 'group-history.json') },
    );
    const command = message(
      'user_im_message_receive_group_all',
      'local-command-twin',
      '@QwenBot /who',
      { conversationId: 'conversation-command' },
    );

    await client.emit(1, command);
    await client.emit(0, {
      ...command,
      type: 'user_im_message_receive_at',
    });
    expect(bridge.prompt).not.toHaveBeenCalled();

    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'next-local-command-mention',
        'what happened?',
        { conversationId: 'conversation-command' },
      ),
    );

    const nextPrompt = String(vi.mocked(bridge.prompt).mock.calls[0]?.[1]);
    expect(nextPrompt).not.toContain('/who');
  });

  // 【補足】保留キューが満杯でも、ライブの個人チャットは保留を経由せず直接処理され、空き待ちもしないこと。
  it('dispatches a direct message without parking when capacity is full', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    channel.seedPendingMessages(5_000);

    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'direct-at-capacity',
        'request',
      ),
    );

    expect(channel.inbound).toEqual([
      expect.objectContaining({ messageId: 'direct-at-capacity' }),
    ]);
    expect(channel.pendingMessageIds()).toHaveLength(5_000);
    expect(channel.pendingMessageCapacityWaiterCount()).toBe(0);
  });

  // 【補足】@メンションも同様に、保留キューが満杯でも直接処理されること。
  it('dispatches an at-message without parking when capacity is full', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    channel.seedPendingMessages(5_000);

    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'at-capacity',
        'please handle this mention',
      ),
    );

    expect(channel.inbound).toEqual([
      expect.objectContaining({ messageId: 'at-capacity' }),
    ]);
    expect(channel.pendingMessageIds()).toHaveLength(5_000);
  });

  // 【補足】保留されずに直接処理したメンションの場合、そのターンが終わるまでメンションのウォーターマークを進めないこと。
  // 途中で落ちても履歴ポーリングで取り直せるようにするため。
  it('holds the mention watermark until an unparked turn completes', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const initialWatermark = channel.mentionWatermark()!;
    channel.seedPendingMessages(5_000, true);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    channel.inboundHandler = async (envelope) => {
      started.push(envelope.messageId!);
      await blocked;
    };
    const mention = message(
      'user_im_message_receive_at',
      'history-mention-at-capacity',
      '@QwenBot please handle this mention',
      { eventTime: initialWatermark + 1_000 },
    );
    client.mentionedMessages = [mention];
    const now = vi
      .spyOn(Date, 'now')
      .mockReturnValue(initialWatermark + 10_000);

    try {
      const polling = channel.poll();
      await vi.waitFor(() =>
        expect(started).toContain('history-mention-at-capacity'),
      );

      expect(channel.mentionWatermark()).toBe(initialWatermark);

      release();
      await polling;
      expect(channel.mentionWatermark()).toBeGreaterThan(mention.eventTime!);
    } finally {
      release();
      now.mockRestore();
    }
  });

  // 【補足】直接処理中のターンが切断で中断されたら、ウォーターマーク・チェックポイントを進めず、処理済みにも記録しないこと。
  it('does not advance mention history after an unparked turn is disconnected', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const initialWatermark = channel.mentionWatermark()!;
    const initialCheckpoint = channel.mentionCheckpoint();
    channel.seedPendingMessages(4_999, true);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    channel.inboundHandler = async () => blocked;
    const conversationId = 'disconnected-mention-conversation';
    const predecessor = client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'mention-predecessor',
        'wait before the mention',
        { conversationId },
      ),
    );
    await vi.waitFor(() =>
      expect(channel.pendingMessageIds()).toHaveLength(5_000),
    );
    const mention = message(
      'user_im_message_receive_at',
      'disconnected-history-mention',
      '@QwenBot do not lose this mention',
      { conversationId, eventTime: initialWatermark + 1_000 },
    );
    client.mentionedMessages = [mention];
    const now = vi
      .spyOn(Date, 'now')
      .mockReturnValue(initialWatermark + 10_000);
    const key = `${conversationId}\0${mention.messageId}`;

    try {
      const polling = channel.poll();
      await vi.waitFor(() => expect(channel.queuedMessage(key)).toBeDefined());

      channel.disconnect();
      release();
      await predecessor;
      await polling;

      expect(channel.mentionWatermark()).toBe(initialWatermark);
      expect(channel.mentionCheckpoint()).toEqual(initialCheckpoint);
      expect(channel.pendingMessageIds()).not.toContain(mention.messageId);
      expect(channel.processedMessageIds()).not.toContain(key);
    } finally {
      release();
      now.mockRestore();
    }
  });

  // 【補足】古いタスクの後片付けが、同じキーで置き換わった新しいキューのエントリを消してしまわないこと。
  it('does not let an older task delete a replacement queue entry', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    channel.inboundHandler = async () => blocked;
    const event = message(
      'user_im_message_receive_o2o_all',
      'replaced-queue-entry',
      'request',
    );
    const key = `${event.conversationId}\0${event.messageId}`;
    const delivery = client.emit(1, event);
    await vi.waitFor(() => expect(channel.queuedMessage(key)).toBeDefined());
    const replacement = new Promise<void>(() => undefined);
    channel.replaceQueuedMessage(key, replacement);

    release();
    await delivery;

    expect(channel.queuedMessage(key)).toBe(replacement);
  });

  // 【補足】ライブの個人チャットのターンが失敗したとき、エラーの報告が 1 回だけであること（重複したエラー出力をしない）。
  it('reports one stream error for a failed live direct turn', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const client = new FakeDwsClient();
      const channel = await readyChannel(client);
      channel.inboundError = new Error('agent unavailable');
      const stream = client.streams[1]!;
      const result = stream.onMessage(
        message(
          'user_im_message_receive_o2o_all',
          'single-live-error',
          'request',
        ),
      );
      if (!result || !('completed' in result)) {
        throw new Error('Expected a detached direct-message dispatch.');
      }
      const admissionSucceeded = result.admitted.then(
        () => true,
        () => false,
      );
      void result.completed.catch(async (error: unknown) => {
        if (await admissionSucceeded) {
          stream.onError(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      });

      await result.admitted;
      await expect(result.completed).rejects.toThrow('agent unavailable');
      await vi.waitFor(() => {
        const errors = stderr.mock.calls
          .map((call) => String(call[0]))
          .filter((line) => line.includes('DWS direct messages stream error'));
        expect(errors).toHaveLength(1);
      });
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】直接処理するメッセージのために、満杯の保留キューから既存の保留を追い出さないこと。
  it('does not evict a pending message for unparked direct admission', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    channel.seedPendingMessages(5_000);

    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'new-request', 'request', {
        conversationId: 'conversation-new',
      }),
    );

    expect(channel.inbound).toEqual([
      expect.objectContaining({ messageId: 'new-request' }),
    ]);
    expect(channel.pendingMessageIds()).toHaveLength(5_000);
    expect(channel.pendingMessageIds()[0]).toBe('parked-0');
    expect(channel.pendingMessageIds()).not.toContain('new-request');
  });

  // 【補足】個人チャット履歴でも、直接処理したターンが完了するまでウォーターマークを進めないこと。
  it('holds the direct watermark until an unparked turn completes', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const initialWatermark = channel.notificationWatermark()!;
    channel.seedPendingMessages(5_000, true);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    channel.inboundHandler = async (envelope) => {
      started.push(envelope.messageId!);
      await blocked;
      channel.inbound.push(envelope);
    };
    const victim = message(
      'user_im_message_receive_o2o_all',
      'history-capacity-victim',
      'request',
      {
        conversationId: 'history-victim',
        eventTime: initialWatermark - 1_000,
      },
    );
    client.directMessages = [victim];
    const now = vi
      .spyOn(Date, 'now')
      .mockReturnValue(initialWatermark + 10_000);
    try {
      const polling = channel.poll();
      await vi.waitFor(() =>
        expect(started).toContain('history-capacity-victim'),
      );

      expect(channel.notificationWatermark()).toBe(initialWatermark);
      expect(channel.pendingMessageCapacityWaiterCount()).toBe(0);

      release();
      await polling;
      expect(channel.notificationWatermark()).toBeGreaterThan(
        victim.eventTime!,
      );
      expect(channel.inbound).toContainEqual(
        expect.objectContaining({ messageId: 'history-capacity-victim' }),
      );
    } finally {
      release();
      now.mockRestore();
    }
  });

  // 【補足】直接処理した履歴のターンが失敗したら、再試行予算を使い切るまでウォーターマークを進めずに再試行し、その後に進めること。
  it('retries an unparked direct history turn before advancing', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const initialWatermark = channel.notificationWatermark()!;
    channel.seedPendingMessages(5_000, true);
    channel.inboundError = new Error('agent unavailable');
    const victim = message(
      'user_im_message_receive_o2o_all',
      'history-capacity-victim',
      'request',
      {
        conversationId: 'history-victim',
        eventTime: initialWatermark - 1_000,
      },
    );
    client.directMessages = [victim];
    const now = vi
      .spyOn(Date, 'now')
      .mockReturnValue(initialWatermark + 10_000);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      for (const expectedAttempts of [17, 34, 51, 68]) {
        await channel.poll();
        await vi.waitFor(() =>
          expect(channel.inboundAttempts).toBe(expectedAttempts),
        );
        expect(channel.notificationWatermark()).toBe(initialWatermark);
      }

      await channel.poll();
      await vi.waitFor(() => expect(channel.inboundAttempts).toBe(85));
      expect(channel.pendingMessageIds()).not.toContain(
        'history-capacity-victim',
      );
      expect(channel.notificationWatermark()).toBeGreaterThan(initialWatermark);
    } finally {
      stderr.mockRestore();
      now.mockRestore();
    }
  });

  // 【補足】カーソルの保存に失敗したら受け入れ完了を通知しない（例外を返す）こと。保存できていないのに「受け取った」と
  // 扱うと、プロセスが落ちたときにメッセージが失われるため。再送されれば次は処理される。
  it('does not acknowledge admission when cursor persistence fails', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const event = message(
      'user_im_message_receive_o2o_all',
      'retry-after-save-failure',
      'request',
    );
    channel.nextCursorSaveError = new Error('disk unavailable');

    await expect(client.emit(1, event)).rejects.toThrow('disk unavailable');
    expect(channel.pendingMessageIds()).toEqual([]);
    expect(channel.inbound).toEqual([]);

    await client.emit(1, event);
    expect(channel.inbound.map(({ messageId }) => messageId)).toEqual([
      'retry-after-save-failure',
    ]);
  });

  // 【補足】保留キューに残っているが既に処理済みのメッセージは、再処理せずに保留から削除すること。
  it('cleans up a persisted message that is already processed', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    channel.seedPendingMessages(1);
    channel.markPendingMessageProcessed('conversation-capacity', 'parked-0');

    await channel.poll();

    expect(channel.pendingMessageIds()).toEqual([]);
    expect(channel.inbound).toEqual([]);
  });

  // 【補足】同じ会話に処理済みの保留が残っている状態で、その後片付け（カーソル保存）が失敗した場合、
  // 「保留が劣化状態のまま」とログに出しつつ、新しく届いたライブメッセージ自体は処理されること。
  it('reports a pending-conversation admission failure', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    channel.seedPendingMessages(1);
    channel.markPendingMessageProcessed('conversation-capacity', 'parked-0');
    channel.nextCursorSaveError = new Error('disk unavailable');
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    try {
      await client.emit(
        1,
        message(
          'user_im_message_receive_o2o_all',
          'live-after-save-failure',
          'new request',
          { conversationId: 'conversation-capacity' },
        ),
      );

      await vi.waitFor(() =>
        expect(stderr).toHaveBeenCalledWith(
          expect.stringContaining(
            'pending DWS message remains degraded: disk unavailable',
          ),
        ),
      );
      expect(channel.inbound).toEqual([
        expect.objectContaining({ messageId: 'live-after-save-failure' }),
      ]);
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】文書コメントの @メンション通知を受けたら、文書 ID をチャット、コメントキーをスレッドとする文書タスクに変換し、
  // 文書本文を読み込んで、応答をそのコメントへの返信（replyToComment）として投稿すること。
  it('turns a document mention notification into a document task and replies to its comment', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const commentKey = '1786589783750e2a797d2c2c141c295519dbcb07f2274';

    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'notification-1',
        documentMentionCard('doc-1', commentKey),
      ),
    );

    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'doc-1',
        threadId: commentKey,
        messageId: 'notification-1',
        senderId: 'open-alice',
        text: expect.stringContaining('reply with the document code'),
        isMentioned: true,
      }),
    ]);
    expect(client.readDocument).toHaveBeenCalledWith(
      'doc-1',
      expect.any(AbortSignal),
    );

    channel.responseThreadId = commentKey;
    await channel.respond('doc-1', 'the code is 42');
    expect(client.replyToComment).toHaveBeenCalledWith(
      'doc-1',
      commentKey,
      'the code is 42',
    );
  });

  // 【補足】文書スレッドはグループではなく個人チャット側のアクセス制御（送信者ゲート）で判定されること。
  // グループ設定で送信者を制限していても、文書スレッドにはそれが適用されない。
  it('keeps a document thread on the direct-message axis when groups set senders', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({
        senderPolicy: 'open',
        groups: {
          '*': { senders: 'allowlist', allowedUsers: ['someone-else'] },
        },
      }),
    );
    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'notification-1',
        documentMentionCard('doc-1'),
      ),
    );
    const access = channel as unknown as {
      gate: unknown;
      senderGateFor(target: { isGroup: boolean; chatId: string }): unknown;
      isAuthorizedForSharedSession(envelope: Envelope): boolean;
    };
    const author = (chatId: string): Envelope => ({
      channelName: 'test-dws',
      senderId: 'open-alice',
      senderName: 'Alice',
      chatId,
      text: 'follow-up',
      isGroup: true,
      isMentioned: true,
      isReplyToBot: false,
    });

    expect(access.senderGateFor({ isGroup: true, chatId: 'doc-1' })).toBe(
      access.gate,
    );
    expect(access.isAuthorizedForSharedSession(author('doc-1'))).toBe(false);
    // An ordinary group with the same config still follows `groups`.
    // 同じ設定の通常のグループは、引き続き `groups` の設定に従う。
    expect(access.senderGateFor({ isGroup: true, chatId: 'group-1' })).not.toBe(
      access.gate,
    );
    expect(access.isAuthorizedForSharedSession(author('group-1'))).toBe(false);
  });

  // 【補足】中国語などの文字（CJK）がメンションの前にあっても、メンション以降を依頼文として取り出せること。
  it('extracts a document request when CJK text precedes the mention', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const url = documentMentionCard('doc-1', 'comment-1').match(
      /https:\/\/alidocs\.dingtalk\.com\/i\/nodes\/[^\]]+/u,
    )?.[0];
    expect(url).toBeDefined();

    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'notification-cjk-prefix',
        `${url}\n麻烦@DataWorksAgent 把表格汇总一下`,
      ),
    );

    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'doc-1',
        threadId: 'comment-1',
        text: expect.stringContaining('把表格汇总一下'),
      }),
    ]);
  });

  // 【補足】URL デコードした文書 ID が ToDo 用の chatId 名前空間（todo:...）と衝突する場合は文書タスクとして扱わず、
  // 通常の個人チャット（スレッド無し）として処理すること。ToDo への誤投稿を防ぐため。
  it('rejects a decoded document id that collides with the todo namespace', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const url =
      'https://alidocs.dingtalk.com/i/nodes/todo%3Atask-9?' +
      'iframeQuery=mention_source%3D2%26comment_key%3Dcomment-1';

    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'notification-doc-todo-collision',
        `${url}\n@DataWorksAgent summarize this thread`,
      ),
    );

    expect(channel.inbound).toEqual([
      expect.objectContaining({ chatId: 'cid-1' }),
    ]);
    expect(channel.inbound[0]).not.toHaveProperty('threadId');
  });

  // 【補足】再起動（cold restart）後も、記録しておいた文書 ID からコメントへの返信先を復元できること。
  it('restores document reply routing across a cold restart', async () => {
    const name = 'persistent-document-route';
    const firstClient = new FakeDwsClient();
    const first = await readyChannel(firstClient, makeConfig(), name);
    await firstClient.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'notification-persist-document',
        documentMentionCard('doc-restart', 'comment-restart'),
      ),
    );
    expect(first.inbound).toHaveLength(1);
    first.disconnect();

    const secondClient = new FakeDwsClient();
    const second = await readyChannel(secondClient, makeConfig(), name);
    second.responseThreadId = 'comment-restart';
    await second.respond('doc-restart', 'response after restart');
    await second.sendThread(
      'doc-restart',
      'comment-restart',
      'thread after restart',
    );

    expect(secondClient.replyToComment).toHaveBeenNthCalledWith(
      1,
      'doc-restart',
      'comment-restart',
      'response after restart',
    );
    expect(secondClient.replyToComment).toHaveBeenNthCalledWith(
      2,
      'doc-restart',
      'comment-restart',
      'thread after restart',
    );
  });

  // 【補足】URL の直後に文字が続く（Markdown リンクでない裸の URL）場合、コメントキーを推測で切り出さず、
  // 文書への返信ルートを作らない（通常の DM として扱う）こと。誤ったコメントへの返信を防ぐため。
  // 以降の it.each も、句読点や記号が URL に付いた場合の解析の境界条件を確認する。
  it('does not guess a document route after a bare URL suffix', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const card = documentMentionCard('doc-1', 'comment-1').replace(
      /\[(https:[^\]]+)\]\([^)]+\)/u,
      '$1，尽快',
    );

    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'notification-1', card),
    );

    expect(channel.inbound).toEqual([
      expect.objectContaining({ chatId: 'cid-1' }),
    ]);
    expect(channel.inbound[0]).not.toHaveProperty('threadId');
  });

  // 【補足】裸の URL の直後に句読点が続く場合も、文書への返信ルートを推測しないこと。
  it.each([',', '.', ';', '!', '?', '…', '~'])(
    'does not guess a document route after a bare URL followed by %s',
    async (punctuation) => {
      const client = new FakeDwsClient();
      const channel = await readyChannel(client);
      const url = documentMentionCard('doc-1', 'comment-1').match(
        /https:\/\/alidocs\.dingtalk\.com\/i\/nodes\/[^\]]+/u,
      )?.[0];
      expect(url).toBeDefined();

      await client.emit(
        1,
        message(
          'user_im_message_receive_o2o_all',
          `notification-${punctuation}`,
          `@DataWorksAgent reply with the document code\n${url}${punctuation} thanks`,
        ),
      );

      expect(channel.inbound).toEqual([
        expect.objectContaining({ chatId: 'cid-1' }),
      ]);
      expect(channel.inbound[0]).not.toHaveProperty('threadId');
    },
  );

  // 【補足】逆に -, _, = はコメントキーの一部になり得る文字なので、末尾にあっても切り捨てずに保持すること。
  it.each(['-', '_', '='])(
    'preserves a trailing %s in a document comment key',
    async (suffix) => {
      const client = new FakeDwsClient();
      const channel = await readyChannel(client);
      const commentKey = `comment${suffix}`;
      const url =
        'https://alidocs.dingtalk.com/i/nodes/doc-1?' +
        `iframeQuery=mention_source%3D2%26comment_key%3D${commentKey}`;

      await client.emit(
        1,
        message(
          'user_im_message_receive_o2o_all',
          `notification-${suffix}`,
          `${url}\n@DataWorksAgent summarize this thread`,
        ),
      );

      expect(channel.inbound).toEqual([
        expect.objectContaining({ threadId: commentKey }),
      ]);
    },
  );

  // 【補足】末尾の句読点でコメントキーが壊れる場合は、文書への返信ルートを作らないこと（通常の DM として処理）。
  it.each([',', '.', '!', '?'])(
    'does not route a document reply when trailing %s corrupts the final comment key',
    async (punctuation) => {
      const client = new FakeDwsClient();
      const channel = await readyChannel(client);
      const url =
        'https://alidocs.dingtalk.com/i/nodes/doc-1?' +
        'iframeQuery=mention_source%3D2%26comment_key%3Dcomment-1';

      await client.emit(
        1,
        message(
          'user_im_message_receive_o2o_all',
          `notification-${punctuation}`,
          `${url}${punctuation} summarize this thread`,
        ),
      );

      expect(channel.inbound).toHaveLength(1);
      expect(channel.inbound[0]).toMatchObject({ chatId: 'cid-1' });
      expect(channel.inbound[0]).not.toHaveProperty('threadId');
    },
  );

  // 【補足】URL の直後に全角句読点や中国語の文字が続く場合も、裸の URL から返信ルートを推測しないこと。
  it.each(['。', '，', '请'])(
    'does not guess a bare document route before a non-ASCII %s suffix',
    async (suffix) => {
      const client = new FakeDwsClient();
      const channel = await readyChannel(client);
      const url =
        'https://alidocs.dingtalk.com/i/nodes/doc-1?' +
        'iframeQuery=comment_key%3Dcomment-1%26mention_source%3D2';

      await client.emit(
        1,
        message(
          'user_im_message_receive_o2o_all',
          `notification-unicode-${suffix}`,
          `${url}${suffix}\n@DataWorksAgent summarize this thread`,
        ),
      );

      expect(channel.inbound).toEqual([
        expect.objectContaining({
          chatId: 'cid-1',
          text: expect.stringContaining('summarize this thread'),
        }),
      ]);
      expect(channel.inbound[0]).not.toHaveProperty('threadId');
    },
  );

  // 【補足】メンションの表記ゆれ（全角カンマ、区切り無し、文中、表示名 + (bot-id)、改行）があっても依頼文を正しく取り出せること。
  it.each([
    ['@DataWorksAgent，请总结这个评论的上下文', '请总结这个评论的上下文'],
    ['@DataWorksAgent请总结这个评论的上下文', '请总结这个评论的上下文'],
    ['please @DataWorksAgent summarize this thread', 'summarize this thread'],
    [
      '@Data Works Agent (bot-id) summarize this thread',
      'summarize this thread',
    ],
    ['@DataWorksAgent\nsummarize this thread', 'summarize this thread'],
  ])('extracts document request from %s', async (mention, request) => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const url = documentMentionCard('doc-1', 'comment-1').match(
      /https:\/\/alidocs\.dingtalk\.com\/i\/nodes\/[^\]]+/u,
    )?.[0];
    expect(url).toBeDefined();

    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        `notification-${request}`,
        `${url}\n${mention}`,
      ),
    );

    expect(channel.inbound).toEqual([
      expect.objectContaining({ text: expect.stringContaining(request) }),
    ]);
  });

  // 【補足】非 ASCII のアカウント名、括弧付きの依頼、ドットを含むハンドルでも、依頼文が欠けずに保持されること。
  it.each([
    [
      'a non-ASCII account name without a separator',
      '@数据助手请总结这个评论的上下文',
    ],
    [
      'a parenthetical request',
      '@DataWorksAgent summarize this doc (focus on section 2)',
    ],
    ['a dotted account handle', '@Qwen.Code summarize the doc'],
  ])(
    'preserves document request text for %s',
    async (_description, mention) => {
      const client = new FakeDwsClient();
      const channel = await readyChannel(client);
      const url = documentMentionCard('doc-1', 'comment-1').match(
        /https:\/\/alidocs\.dingtalk\.com\/i\/nodes\/[^\]]+/u,
      )?.[0];
      expect(url).toBeDefined();

      await client.emit(
        1,
        message(
          'user_im_message_receive_o2o_all',
          `notification-${_description}`,
          `${url}\n${mention}`,
        ),
      );

      expect(channel.inbound).toEqual([
        expect.objectContaining({
          chatId: 'doc-1',
          threadId: 'comment-1',
          text: expect.stringContaining(mention),
        }),
      ]);
    },
  );

  // 【補足】グループ個別の dispatchMode（ここでは followup）が通常のグループ発言に適用され、前のターンが終わるまで
  // 次のメッセージが始まらないこと。
  it('uses a group-level followup mode for ordinary group messages', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({
        dispatchMode: 'collect',
        groups: {
          'conversation-policy': {
            requireMention: false,
            dispatchMode: 'followup',
          },
        },
      }),
      'group-followup-override-dws',
    );
    let releaseFirst!: (value: string) => void;
    const firstPrompt = new Promise<string>((resolve) => {
      releaseFirst = resolve;
    });
    vi.mocked(bridge.prompt)
      .mockImplementationOnce(() => firstPrompt)
      .mockResolvedValueOnce('second response');

    const firstDelivery = client.emit(
      1,
      message(
        'user_im_message_receive_group',
        'group-followup-first',
        'first',
        {
          conversationId: 'conversation-policy',
        },
      ),
    );
    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledOnce());
    let secondSettled = false;
    const secondDelivery = client
      .emit(
        1,
        message(
          'user_im_message_receive_group',
          'group-followup-second',
          'second',
          { conversationId: 'conversation-policy' },
        ),
      )
      .finally(() => {
        secondSettled = true;
      });

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(secondSettled).toBe(false);
    expect(bridge.prompt).toHaveBeenCalledOnce();

    releaseFirst('first response');
    await Promise.all([firstDelivery, secondDelivery]);
    expect(bridge.prompt).toHaveBeenCalledTimes(2);
  });

  // 【補足】コメントの最大長（4,000 文字）ぎりぎりの通知でも、末尾にある依頼文が切れずに取り出せること。
  it('preserves a document request at the end of the comment budget', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const url = documentMentionCard('doc-1', 'comment-1').match(
      /https:\/\/alidocs\.dingtalk\.com\/i\/nodes\/[^\]]+/u,
    )?.[0];
    const request = '@DataWorksAgent summarize the tail';
    expect(url).toBeDefined();

    const padding = 'x'.repeat(4_000 - url!.length - request.length - 2);
    const content = `${url}\n${padding}\n${request}`;
    expect(content).toHaveLength(4_000);

    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'notification-comment-budget',
        content,
      ),
    );

    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'doc-1',
        threadId: 'comment-1',
        text: expect.stringContaining(request),
      }),
    ]);
  });

  // 【補足】通知の中に複数のメンションがあり、どれがボットへの依頼か曖昧な場合は、依頼文を推測しないこと。
  it.each([
    '@王五 你确认下数据\n@DataWorksAgent 总结文档',
    'CC @李四\n@DataWorksAgent 总结文档',
    '说的对不对 @王五\n@DataWorksAgent 总结文档',
    '@王五 CC @李四',
  ])(
    'does not guess an account request when document notification mentions are ambiguous',
    async (mention) => {
      const client = new FakeDwsClient();
      const channel = await readyChannel(client);
      const url = documentMentionCard('doc-1', 'comment-1').match(
        /https:\/\/alidocs\.dingtalk\.com\/i\/nodes\/[^\]]+/u,
      )?.[0];
      expect(url).toBeDefined();

      await client.emit(
        1,
        message(
          'user_im_message_receive_o2o_all',
          `notification-${mention}`,
          `${url}\n${mention}`,
        ),
      );

      expect(channel.inbound).toEqual([
        expect.objectContaining({
          chatId: 'cid-1',
          text: expect.stringContaining(mention),
        }),
      ]);
      expect(channel.inbound[0]).not.toHaveProperty('threadId');
    },
  );

  // 【補足】別の文書リンクの依頼文を、検証済みのコメントと誤って組み合わせないこと。
  it('does not pair request text from another document link with a validated comment', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const firstUrl = documentMentionCard('doc-a', 'comment-a')
      .match(/https:\/\/alidocs\.dingtalk\.com\/i\/nodes\/[^\]]+/u)?.[0]
      ?.replace('mention_source%3D2', 'mention_source%3D1');
    const secondUrl = documentMentionCard('doc-b', 'comment-b').match(
      /https:\/\/alidocs\.dingtalk\.com\/i\/nodes\/[^\]]+/u,
    )?.[0];
    expect(firstUrl).toBeDefined();
    expect(secondUrl).toBeDefined();

    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'notification-two-links',
        `@DataWorksAgent summarize the first link\n${firstUrl}\n${secondUrl}`,
      ),
    );

    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'cid-1',
        text: expect.stringContaining('summarize the first link'),
      }),
    ]);
    expect(channel.inbound[0]).not.toHaveProperty('threadId');
  });

  // 【補足】メールアドレスの @ をメンションと誤解して依頼文を切り出さないこと。
  it('does not parse an email address as a document request mention', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const url = documentMentionCard('doc-1', 'comment-1').match(
      /https:\/\/alidocs\.dingtalk\.com\/i\/nodes\/[^\]]+/u,
    )?.[0];
    expect(url).toBeDefined();

    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'notification-email',
        `${url}\nContact alice@example.com for details`,
      ),
    );

    expect(channel.inbound).toEqual([
      expect.objectContaining({
        text: 'Review the referenced DingTalk document comment and respond.',
      }),
    ]);
  });

  // 【補足】ボットへのメンションの後に CC のメンションが続く場合も、依頼文を推測しないこと。
  it('does not guess a document request when a later cc mention follows', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const url = documentMentionCard('doc-1', 'comment-1').match(
      /https:\/\/alidocs\.dingtalk\.com\/i\/nodes\/[^\]]+/u,
    )?.[0];
    expect(url).toBeDefined();

    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'notification-cc',
        `${url}\n@DataWorksAgent summarize this thread\ncc @Alice for visibility`,
      ),
    );

    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'cid-1',
        text: expect.stringContaining('summarize this thread'),
      }),
    ]);
    expect(channel.inbound[0]).not.toHaveProperty('threadId');
  });

  // 【補足】ライブ購読で取りこぼした文書通知を、個人チャットの履歴ポーリング（listDirectMessages）で拾えること。
  it('finds document mention notifications in direct-message history when the event stream misses them', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const commentKey = '1786589783750e2a797d2c2c141c295519dbcb07f2274';
    client.directMessages = [
      message(
        'user_im_message_receive_o2o_all',
        'history-notification',
        documentMentionCard('doc-history', commentKey),
        { eventTime: Date.now() },
      ),
    ];

    await channel.poll();

    expect(client.listDirectMessages).toHaveBeenCalledOnce();
    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'doc-history',
        threadId: commentKey,
        text: expect.stringContaining('reply with the document code'),
      }),
    ]);
  });

  // 【補足】取りこぼした通常の個人チャットも、履歴ポーリングで拾って処理されること。
  it('dispatches an ordinary direct message when the event stream misses it', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    client.directMessages = [
      message(
        'user_im_message_receive_o2o_all',
        'history-direct',
        'recover this request',
      ),
    ];

    await channel.poll();

    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'cid-1',
        messageId: 'history-direct',
        text: 'recover this request',
        isGroup: false,
      }),
    ]);
  });

  // 【補足】履歴の 1 ページ分は、各ターンの完了を待たずに受け入れ（保留キューへ永続化）、ウォーターマークを進めること。
  // 1 件の重いターンで履歴ポーリング全体が止まらないようにするため。
  it('admits a direct-message history page without waiting for a turn', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const started: string[] = [];
    channel.inboundHandler = async (envelope) => {
      started.push(envelope.messageId);
      if (envelope.messageId === 'history-a') await firstBlocked;
      channel.inbound.push(envelope);
    };
    const before = channel.notificationWatermark();
    const eventTime = Date.now();
    client.directMessages = [
      message('user_im_message_receive_o2o_all', 'history-a', 'first request', {
        conversationId: 'conversation-a',
        eventTime,
      }),
      message(
        'user_im_message_receive_o2o_all',
        'history-b',
        'second request',
        { conversationId: 'conversation-b', eventTime },
      ),
    ];

    await channel.poll();

    await vi.waitFor(() => expect(started).toEqual(['history-a', 'history-b']));
    expect(channel.notificationWatermark()).toBeGreaterThanOrEqual(before!);
    releaseFirst();
    await vi.waitFor(() => expect(channel.inbound).toHaveLength(2));
  });

  // 【補足】履歴中の文書通知の処理が、別の会話の履歴メッセージの処理を止めないこと。
  it('does not let a document notification block another history conversation', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    let releaseDocument!: () => void;
    const documentBlocked = new Promise<void>((resolve) => {
      releaseDocument = resolve;
    });
    let releaseOrdinary!: () => void;
    const ordinaryBlocked = new Promise<void>((resolve) => {
      releaseOrdinary = resolve;
    });
    const started: string[] = [];
    channel.inboundHandler = async (envelope) => {
      started.push(envelope.messageId);
      if (envelope.messageId === 'history-document') await documentBlocked;
      if (envelope.messageId === 'history-ordinary') await ordinaryBlocked;
      channel.inbound.push(envelope);
    };
    const eventTime = Date.now();
    client.directMessages = [
      message(
        'user_im_message_receive_o2o_all',
        'history-document',
        documentMentionCard('doc-history-blocked', 'comment-history-blocked'),
        { conversationId: 'conversation-document', eventTime },
      ),
      message(
        'user_im_message_receive_o2o_all',
        'history-ordinary',
        'second request',
        { conversationId: 'conversation-ordinary', eventTime },
      ),
    ];

    await channel.poll();

    await vi.waitFor(() =>
      expect(started).toEqual(['history-document', 'history-ordinary']),
    );
    expect(channel.pendingMessageIds()).toEqual([
      'history-document',
      'history-ordinary',
    ]);
    releaseDocument();
    releaseOrdinary();
    await vi.waitFor(() => expect(channel.inbound).toHaveLength(2));
    expect(channel.pendingMessageIds()).toEqual([]);
  });

  // R1-7: every history window re-opens at `watermark - 5s`, so every
  // live-dispatched direct message is re-fetched by a later poll. The
  // processed-key guard is the only thing standing between that refetch and
  // a duplicate agent turn.
  // 日本語
  // R1-7: 履歴の時間窓は毎回 `ウォーターマーク - 5 秒` から開き直すので、ライブで処理した個人チャットは必ず後の
  // ポーリングで取り直される。その取り直しと重複したエージェントのターンの間に立っているのは、処理済みキーのチェックだけ。
  it('deduplicates a direct message delivered by the live stream and history', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const event = message(
      'user_im_message_receive_o2o_all',
      'live-and-history',
      'hello once',
    );

    await client.emit(1, event);
    client.directMessages = [event];
    await channel.poll();

    expect(channel.inbound).toHaveLength(1);
  });

  // R2-1: the history loop dispatches every DM-history message, and
  // The self-message check in `admitReceivedMessage` is the only filter
  // keeping the bot's own replies — now ordinary sent messages that reappear
  // in every overlap window — out of the agent. If that check were ever
  // conditioned on `!fromHistory`, every poll would re-dispatch them as fresh
  // turns.
  // 日本語
  // R2-1: 履歴ループは個人チャット履歴のメッセージを全て処理に回す。ボット自身の返信（今は通常の送信メッセージなので、
  // 毎回の重なり窓に再び現れる）をエージェントから遠ざけているのは、`admitReceivedMessage` の自己メッセージ判定だけ。
  // もしこの判定が `!fromHistory`（履歴由来でない場合のみ）を条件にしてしまうと、毎回のポーリングで自分の返信を
  // 新しいターンとして処理し直すことになる。
  it('does not dispatch self-sent messages recovered from direct-message history', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    client.directMessages = [
      message('user_im_message_receive_o2o_all', 'own-reply', 'bot text', {
        senderId: 'open-self',
      }),
    ];

    await channel.poll();
    expect(channel.inbound).toEqual([]);

    await channel.poll();
    expect(channel.inbound).toEqual([]);
  });

  // R1-1 (fix-induced): without the loop-level processed-key skip, every
  // re-fetched self-message re-enters `admitReceivedMessage`, whose self
  // branch persists the whole cursor before the processed-key early return —
  // one blocking mkdir/write/rename per own reply per poll on top of the
  // end-of-poll persist.
  // 日本語
  // R1-1（修正が引き起こした問題）: ループ側での処理済みキーによるスキップが無いと、取り直した自己メッセージが毎回
  // `admitReceivedMessage` に入り、その自己メッセージ分岐が処理済みの早期 return より前にカーソル全体を保存してしまう。
  // ポーリング終了時の保存に加え、自分の返信 1 件ごと・ポーリングごとに、ブロッキングな mkdir/write/rename が 1 回ずつ走っていた。
  it('saves the cursor once per poll for own replies re-fetched in the overlap window', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    client.directMessages = [
      message('user_im_message_receive_o2o_all', 'own-reply-cost', 'bot text', {
        senderId: 'open-self',
      }),
    ];
    await channel.poll();
    const saveCursor = vi.spyOn(
      channel as unknown as { saveCursor: () => void },
      'saveCursor',
    );

    await channel.poll();

    expect(channel.inbound).toEqual([]);
    expect(saveCursor).toHaveBeenCalledTimes(1);
  });

  // R2-2: an inbound-turn failure during history dispatch escaped into the
  // fetch catch, logged an agent-side failure as "failed to poll DWS
  // direct-message history", and aborted the page. A failed direct message
  // is parked for replay, so the page can keep moving instead.
  // 日本語
  // R2-2: 履歴処理中のターン失敗が取得処理の catch に漏れ、エージェント側の失敗を「DWS の個人チャット履歴の取得に失敗」と
  // ログに出した上、そのページの処理を打ち切っていた。失敗した個人チャットは再処理用に保留されるので、ページは先に進められる。
  it('keeps the page moving when a direct-message turn fails mid-window', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const client = new FakeDwsClient();
      const channel = await readyChannel(client);
      channel.inboundError = new Error('agent unavailable');
      const now = Date.now();
      client.directMessages = [
        message('user_im_message_receive_o2o_all', 'failing-first', 'first', {
          eventTime: now - 1,
        }),
        message('user_im_message_receive_o2o_all', 'waiting-second', 'second', {
          eventTime: now,
        }),
      ];

      await channel.poll();

      await vi.waitFor(() => expect(channel.inboundAttempts).toBe(2));
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('DWS message turn failed (attempt 1/5)');
      expect(logged).not.toContain('failed to poll DWS direct-message history');
      await vi.waitFor(() => {
        expect(channel.queuedMessage('cid-1\0failing-first')).toBeUndefined();
        expect(channel.queuedMessage('cid-1\0waiting-second')).toBeUndefined();
      });

      channel.inboundError = undefined;
      await channel.poll();

      await vi.waitFor(() => expect(channel.inboundAttempts).toBe(4));
      await vi.waitFor(() =>
        expect(channel.inbound.map((envelope) => envelope.messageId)).toEqual([
          'failing-first',
          'waiting-second',
        ]),
      );
    } finally {
      stderr.mockRestore();
    }
  });

  // R2-2 discriminator: a failed document notification is durably admitted
  // before its turn starts. The detached turn must leave that pending entry
  // available for later polls until the shared retry budget is exhausted.
  // 日本語
  // R2-2 の判別用テスト: 失敗した文書通知は、ターン開始前に確実に受け入れ（永続化）済みになっている。切り離して走る
  // ターンは、共有の再試行予算を使い切るまで、その保留エントリを後のポーリング用に残しておかなければならない。
  it('keeps spending the retry budget of a parked document notification', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeDwsClient();
      const channel = await readyChannel(client);
      client.directMessages = [
        message(
          'user_im_message_receive_o2o_all',
          'stuck-notification',
          documentMentionCard('doc-stuck', 'd'.repeat(45)),
          { eventTime: Date.now() },
        ),
      ];
      channel.inboundHandler = async () => {
        throw new Error('agent unavailable');
      };

      for (let round = 0; round < 5; round += 1) {
        await channel.poll();
        await vi.advanceTimersByTimeAsync(6_000);
      }

      expect(channel.inboundAttempts).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】履歴から拾った個人チャットにも送信者ペアリング（未承認ならエージェントに渡さず承認コードを送る）が適用されること。
  it('applies sender pairing to a direct message recovered from history', async () => {
    const client = new FakeDwsClient();
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({ senderPolicy: 'pairing' }),
    );
    client.directMessages = [
      message(
        'user_im_message_receive_o2o_all',
        'history-pairing',
        'please help',
      ),
    ];

    await channel.poll();

    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(client.sendImMessage).toHaveBeenCalledWith(
      { kind: 'direct', openDingTalkId: 'open-alice' },
      expect.stringContaining('pairing code'),
      expect.any(String),
    );
  });

  // 【補足】取りこぼしたグループの @メンションを、メンション履歴ポーリング（listMentionedMessages）で拾えること。
  it('dispatches a group mention when the event stream misses it', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    client.mentionedMessages = [
      message('user_im_message_receive_at', 'history-mention', '@QwenBot hi', {
        conversationId: 'external-group',
        eventTime: Date.now(),
        referencedText: 'Qwen Code is slow after connecting over SSH.',
      }),
    ];

    await channel.poll();

    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'external-group',
        messageId: 'history-mention',
        text: '@QwenBot hi',
        isGroup: true,
        isMentioned: true,
        referencedText: 'Qwen Code is slow after connecting over SSH.',
      }),
    ]);
  });

  // 【補足】メンション履歴も、会話をまたいでターン完了を待たずに受け入れられること。
  it('admits group-mention history across conversations without waiting for turns', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseSecond!: () => void;
    const secondBlocked = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const started: string[] = [];
    channel.inboundHandler = async (envelope) => {
      started.push(envelope.messageId);
      if (envelope.messageId === 'mention-a') await firstBlocked;
      if (envelope.messageId === 'mention-b') await secondBlocked;
      channel.inbound.push(envelope);
    };
    const eventTime = Date.now();
    client.mentionedMessages = [
      message('user_im_message_receive_at', 'mention-a', '@QwenBot first', {
        conversationId: 'conversation-a',
        eventTime,
      }),
      message('user_im_message_receive_at', 'mention-b', '@QwenBot second', {
        conversationId: 'conversation-b',
        eventTime,
      }),
    ];

    const poll = channel.poll();
    try {
      await vi.waitFor(() =>
        expect(started).toEqual(['mention-a', 'mention-b']),
      );
      await poll;
      expect(channel.pendingMessageIds()).toEqual(['mention-a', 'mention-b']);
    } finally {
      releaseFirst();
      releaseSecond();
      await poll;
    }
    await vi.waitFor(() => expect(channel.inbound).toHaveLength(2));
    await vi.waitFor(() => expect(channel.pendingMessageIds()).toEqual([]));
  });

  // 【補足】グループの通常発言も、会話をまたいでターン完了を待たずに受け入れられること。
  it('admits ordinary group messages across conversations without waiting for turns', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({ groups: { '*': { requireMention: false } } }),
    );
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseSecond!: () => void;
    const secondBlocked = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const started: string[] = [];
    channel.inboundHandler = async (envelope) => {
      started.push(envelope.messageId);
      if (envelope.messageId === 'ambient-a') await firstBlocked;
      if (envelope.messageId === 'ambient-b') await secondBlocked;
      channel.inbound.push(envelope);
    };
    const firstDelivery = client.emit(
      1,
      message('user_im_message_receive_group_all', 'ambient-a', 'first', {
        conversationId: 'conversation-a',
      }),
    );
    await vi.waitFor(() => expect(started).toEqual(['ambient-a']));
    const secondDelivery = client.emit(
      1,
      message('user_im_message_receive_group_all', 'ambient-b', 'second', {
        conversationId: 'conversation-b',
      }),
    );

    try {
      await vi.waitFor(() =>
        expect(started).toEqual(['ambient-a', 'ambient-b']),
      );
      expect(channel.pendingMessageIds()).toEqual(['ambient-a', 'ambient-b']);
    } finally {
      releaseFirst();
      releaseSecond();
      await Promise.all([firstDelivery, secondDelivery]);
    }
    await vi.waitFor(() => expect(channel.inbound).toHaveLength(2));
    expect(channel.pendingMessageIds()).toEqual([]);
  });

  // 【補足】同じ会話に 2 件届いたとき、dispatchMode（followup = 順番待ち / collect = まとめて次ターン / steer = 差し替え）の
  // 適用は ChannelBase に任され、メンションとグループ通常発言のどちらでも DwsChannel 側が独自に順序を変えないこと。
  it.each([
    ['mention', 'followup', 0, 'user_im_message_receive_at'],
    ['mention', 'collect', 0, 'user_im_message_receive_at'],
    ['mention', 'steer', 0, 'user_im_message_receive_at'],
    [
      'ordinary group message',
      'followup',
      1,
      'user_im_message_receive_group_all',
    ],
    [
      'ordinary group message',
      'collect',
      1,
      'user_im_message_receive_group_all',
    ],
    ['ordinary group message', 'steer', 1, 'user_im_message_receive_group_all'],
  ] as const)(
    'lets ChannelBase apply $dispatchMode to a $sourceLabel in one conversation',
    async (sourceLabel, dispatchMode, streamIndex, messageType) => {
      const client = new FakeDwsClient();
      const { channel, bridge } = await readyPolicyChannel(
        client,
        makeConfig({
          dispatchMode,
          operators: ['open-alice'],
          ...(sourceLabel === 'ordinary group message'
            ? { groups: { '*': { requireMention: false } } }
            : {}),
        }),
        `${sourceLabel.replaceAll(' ', '-')}-${dispatchMode}-dws`,
      );
      let releaseFirst!: (value: string) => void;
      const firstPrompt = new Promise<string>((resolve) => {
        releaseFirst = resolve;
      });
      let promptCount = 0;
      vi.mocked(bridge.prompt).mockImplementation(() => {
        promptCount += 1;
        return promptCount === 1
          ? firstPrompt
          : Promise.resolve('later response');
      });
      vi.mocked(bridge.cancelSession).mockResolvedValue(undefined);

      const firstDelivery = client.emit(
        streamIndex,
        message(messageType, 'policy-first', 'first', {
          conversationId: 'conversation-policy',
        }),
      );
      await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledOnce());
      const secondDelivery = client.emit(
        streamIndex,
        message(messageType, 'policy-second', 'second', {
          conversationId: 'conversation-policy',
        }),
      );

      try {
        await vi.waitFor(() =>
          expect(channel.pendingMessageIds()).toContain('policy-second'),
        );
        if (dispatchMode === 'collect') {
          await secondDelivery;
          expect(bridge.prompt).toHaveBeenCalledOnce();
        } else if (dispatchMode === 'steer') {
          await vi.waitFor(() =>
            expect(bridge.cancelSession).toHaveBeenCalledOnce(),
          );
          expect(bridge.prompt).toHaveBeenCalledOnce();
        } else {
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(bridge.prompt).toHaveBeenCalledOnce();
          expect(bridge.cancelSession).not.toHaveBeenCalled();
        }
      } finally {
        releaseFirst('first response');
        await Promise.allSettled([firstDelivery, secondDelivery]);
      }

      await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(2));
      if (dispatchMode === 'collect') {
        expect(vi.mocked(bridge.prompt).mock.calls[1]?.[1]).toContain('second');
      } else if (dispatchMode === 'steer') {
        expect(bridge.cancelSession).toHaveBeenCalledOnce();
      }
    },
  );

  // 【補足】グループ個別設定が空オブジェクトなら、'*' の dispatchMode を引き継ぐこと。
  it('inherits wildcard dispatch mode through an empty exact-group config', async () => {
    const client = new FakeDwsClient();
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({
        dispatchMode: 'collect',
        groups: {
          '*': { dispatchMode: 'followup' },
          'conversation-policy': {},
        },
      }),
      'exact-group-dispatch-dws',
    );
    let releaseFirst!: (value: string) => void;
    const firstPrompt = new Promise<string>((resolve) => {
      releaseFirst = resolve;
    });
    vi.mocked(bridge.prompt)
      .mockImplementationOnce(() => firstPrompt)
      .mockResolvedValueOnce('collected response');

    const firstDelivery = client.emit(
      0,
      message('user_im_message_receive_at', 'exact-first', 'first', {
        conversationId: 'conversation-policy',
      }),
    );
    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledOnce());
    const secondDelivery = client.emit(
      0,
      message('user_im_message_receive_at', 'exact-second', 'second', {
        conversationId: 'conversation-policy',
      }),
    );

    try {
      await vi.waitFor(() =>
        expect(channel.pendingMessageIds()).toContain('exact-second'),
      );
      expect(bridge.prompt).toHaveBeenCalledOnce();
    } finally {
      releaseFirst('first response');
      await Promise.all([firstDelivery, secondDelivery]);
    }

    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(2));
    expect(vi.mocked(bridge.prompt).mock.calls[1]?.[1]).toContain('second');
  });

  // 【補足】「@ボット /btw 質問」のように先頭のボットメンションの後にスラッシュコマンドがあれば、メンションを外して
  // コマンドとして処理する（/btw = 実行中のタスクを邪魔せずに横から質問する機能）。エージェントの通常ターンは起動しない。
  // 以降のテストは、どんな場合にコマンド扱い / 本文（prose）扱いにするかの境界を確認する。
  it('routes a slash command after the leading bot mention to /btw', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({ operators: ['open-alice'] }),
    );
    const btw = vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      answer: 'Today is September 3, 2026.',
    });
    bridge.btw = btw;

    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'btw-after-mention',
        '@QwenBot(QwenBot)  /btw what day is it?',
      ),
    );

    expect(btw).toHaveBeenCalledWith(
      'session-1',
      'what day is it?',
      expect.any(AbortSignal),
    );
    expect(bridge.prompt).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(client.sendImMessage).toHaveBeenCalledTimes(2),
    );
    expect(client.sendImMessage.mock.calls[0]?.[1]).toMatch(
      /^BTW #[a-f0-9]{8} received\./u,
    );
    expect(client.sendImMessage.mock.calls[1]?.[1]).toMatch(
      /^BTW #[a-f0-9]{8}\n\nToday is September 3, 2026\.$/u,
    );
  });

  // 【補足】引数の無いコマンドも、先頭のメンションを外してコマンドとして処理されること。
  it('routes a bare slash command after the leading bot mention', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({ operators: ['open-alice'] }),
    );
    bridge.btw = vi.fn();

    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'bare-btw-after-mention',
        '@QwenBot(QwenBot) /btw',
      ),
    );

    expect(bridge.btw).not.toHaveBeenCalled();
    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(client.sendImMessage).toHaveBeenCalledWith(
      { kind: 'group', conversationId: 'cid-1' },
      'Usage: /btw <question>',
      expect.any(String),
    );
  });

  // 【補足】名前空間付きのコマンド（/ns:cmd 形式）でも先頭メンションが外れること。
  it('strips the leading bot mention from a namespaced slash command', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);

    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'namespaced-command-after-mention',
        '@QwenBot(QwenBot) /git:commit',
      ),
    );

    expect(channel.inbound).toEqual([
      expect.objectContaining({ text: '/git:commit' }),
    ]);
  });

  // 【補足】メンション不要グループ（グループ全件購読）では、メンションを残したまま本文として扱うこと。
  it('keeps an ambient group mention before a slash command', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({ groups: { '*': { requireMention: false } } }),
    );

    await client.emit(
      1,
      message(
        'user_im_message_receive_group_all',
        'ambient-mention-before-command',
        '@Alice /btw is this right?',
      ),
    );

    expect(channel.inbound).toEqual([
      expect.objectContaining({ text: '@Alice /btw is this right?' }),
    ]);
  });

  // 【補足】ボット以外のメンバー宛てのコマンドは、ボットのコマンドとして実行せず本文として扱うこと。
  it('keeps a slash command addressed to another mentioned member as prose', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(client);
    bridge.btw = vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      answer: 'not expected',
    });

    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'command-after-other-mention',
        '@Colleague /btw is this right? @QwenBot(QwenBot)',
      ),
    );

    expect(bridge.btw).not.toHaveBeenCalled();
    expect(bridge.prompt).toHaveBeenCalledWith(
      'session-1',
      expect.stringContaining(
        '@Colleague /btw is this right? @QwenBot(QwenBot)',
      ),
      expect.any(Object),
    );
  });

  // 【補足】コマンドにメンションがくっついている（空白無し）場合は本文として扱うこと。
  it('keeps a slash command carrying a glued mention suffix as prose', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(client);

    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'command-with-glued-mention',
        '@Colleague /approve@QwenBot(QwenBot)',
      ),
    );

    expect(bridge.prompt).toHaveBeenCalledWith(
      'session-1',
      expect.stringContaining('@Colleague /approve@QwenBot(QwenBot)'),
      expect.any(Object),
    );
  });

  // 【補足】ゼロ幅スペースや BOM といった見えない文字で区切られたメンションがある場合も、コマンドとせず本文として扱うこと。
  it.each([
    ['zero-width space', '\u200b'],
    ['byte-order mark', '\ufeff'],
  ])(
    'keeps a slash command before a %s mention as prose',
    async (_label, separator) => {
      const client = new FakeDwsClient();
      const { bridge } = await readyPolicyChannel(client);

      await client.emit(
        0,
        message(
          'user_im_message_receive_at',
          'command-before-hidden-mention',
          `@QwenBot(QwenBot) /approve @${separator}Alice`,
        ),
      );

      expect(bridge.prompt).toHaveBeenCalledWith(
        'session-1',
        expect.stringContaining('@QwenBot(QwenBot) /approve'),
        expect.any(Object),
      );
    },
  );

  // 【補足】後の行に別のメンションがある場合も本文として扱うこと。
  it('keeps a slash command with a later mention on another line as prose', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(client);
    bridge.btw = vi.fn();

    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'command-with-mention-on-later-line',
        '@QwenBot(QwenBot) /btw what day is it?\nsee the deploy log\n@Alice',
      ),
    );

    expect(bridge.btw).not.toHaveBeenCalled();
    expect(bridge.prompt).toHaveBeenCalledWith(
      'session-1',
      expect.stringContaining('@QwenBot(QwenBot) /btw what day is it?'),
      expect.any(Object),
    );
  });

  // 【補足】大量の空白を含むメンションでも、正規表現の過剰なバックトラッキング（ReDoS）を起こさず線形時間で処理できること。
  it('normalizes a padded mention in linear time', async () => {
    // Group message content is attacker-controlled and reaches the mention
    // strip uncapped. A whitespace run that backtracks into the whole-remainder
    // mention scan pays that scan once per space, which blocks the event loop
    // for seconds. The bound is generous to slow runners; one linear scan of
    // this payload costs microseconds.
    // 日本語
    // グループの本文は攻撃者が自由に書けるもので、長さ制限の無いままメンション除去処理に届く。空白の連続が
    // 「残り全体」を走査するメンション探索へバックトラックすると、空白 1 個ごとにその走査が 1 回走り、イベントループを数秒間止める。
    // 制限時間は遅い実行環境向けに余裕を持たせてある。このデータを 1 回線形に走査するだけなら数マイクロ秒で済む。
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const content = `@QwenBot(QwenBot) ${' '.repeat(100_000)}not a command`;
    const started = performance.now();

    await client.emit(
      0,
      message('user_im_message_receive_at', 'padded-mention', content),
    );

    expect(performance.now() - started).toBeLessThan(250);
    expect(channel.inbound).toEqual([
      expect.objectContaining({ text: content }),
    ]);
  }, 60_000);

  // 【補足】メンション内にゼロ幅スペースを含む場合も本文として扱うこと。
  it('keeps a slash command after a mention holding a zero-width space as prose', async () => {
    // Asserted on the envelope rather than the prompt: prompt sanitization
    // rewrites the invisible separator to a space before the agent sees it.
    // 日本語
    // プロンプトではなく Envelope で検証する。プロンプトの無害化処理が、エージェントに渡る前に見えない区切り文字を空白に置き換えるため。
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const content = '@QwenBot(QwenBot)\u200b /btw what day is it?';

    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'hidden-separator-mention',
        content,
      ),
    );

    expect(channel.inbound).toEqual([
      expect.objectContaining({ text: content }),
    ]);
  });

  // 【補足】先頭メンションとコマンドの間に空白が無い場合は本文として扱うこと。
  it('keeps a slash command glued to the leading mention as prose', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(client);
    bridge.btw = vi.fn();

    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'glued-command-mention',
        '@QwenBot(QwenBot)/btw hi',
      ),
    );

    expect(bridge.btw).not.toHaveBeenCalled();
    expect(bridge.prompt).toHaveBeenCalledWith(
      'session-1',
      expect.stringContaining('@QwenBot(QwenBot)/btw hi'),
      expect.any(Object),
    );
  });

  // 【補足】ハイフンを含むコマンド名でも先頭メンションが外れること。
  it('strips the leading bot mention from a hyphenated slash command', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);

    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'hyphenated-command-after-mention',
        '@QwenBot(QwenBot) /run-tests now',
      ),
    );

    expect(channel.inbound).toEqual([
      expect.objectContaining({ text: '/run-tests now' }),
    ]);
  });

  // 【補足】コマンドの引数にメールアドレスの @ があっても、メンションと誤解せずコマンドとして処理すること。
  it('routes a slash command whose argument holds an email address', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({ operators: ['open-alice'] }),
    );
    const btw = vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      answer: 'queued',
    });
    bridge.btw = btw;

    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'command-with-email-argument',
        '@QwenBot(QwenBot) /btw mail bob@example.com',
      ),
    );

    expect(btw).toHaveBeenCalledWith(
      'session-1',
      'mail bob@example.com',
      expect.any(AbortSignal),
    );
  });

  // 【補足】メンション不要グループでは、@ 購読とグループ全件購読のどちらが先に届いて重複排除に勝っても、
  // コマンドとしては実行せず本文としてエージェントに 1 回だけ渡ること。
  it.each([
    ['at stream first', 0, 1],
    ['group-all stream first', 1, 0],
  ])(
    'keeps an ambient group slash command prose when the %s wins dedup',
    async (_label, winner, loser) => {
      const client = new FakeDwsClient();
      const { bridge } = await readyPolicyChannel(
        client,
        makeConfig({ groups: { '*': { requireMention: false } } }),
      );
      bridge.btw = vi.fn();
      const content = '@QwenBot(QwenBot) /btw what day is it?';

      await client.emit(
        winner,
        message('user_im_message_receive_at', 'ambient-race', content),
      );
      await client.emit(
        loser,
        message('user_im_message_receive_group_all', 'ambient-race', content),
      );

      expect(bridge.btw).not.toHaveBeenCalled();
      expect(bridge.prompt).toHaveBeenCalledTimes(1);
      expect(bridge.prompt).toHaveBeenCalledWith(
        'session-1',
        expect.stringContaining(content),
        expect.any(Object),
      );
    },
  );

  // 【補足】句読点にくっついたメンションの前にあるコマンドは本文として扱うこと。
  it('keeps a slash command before a punctuation-glued mention as prose', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(client);
    bridge.btw = vi.fn();

    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'command-before-glued-mention',
        '@Colleague /btw is this right?@QwenBot(QwenBot)',
      ),
    );

    expect(bridge.btw).not.toHaveBeenCalled();
    expect(bridge.prompt).toHaveBeenCalledWith(
      'session-1',
      expect.stringContaining(
        '@Colleague /btw is this right?@QwenBot(QwenBot)',
      ),
      expect.any(Object),
    );
  });

  // 【補足】同じメンションが履歴とライブ購読の両方から届いても 1 回だけ処理されること。
  it('deduplicates a mention delivered by history and the live stream', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const mention = message(
      'user_im_message_receive_at',
      'history-and-live',
      '@QwenBot hi',
      { eventTime: Date.now() },
    );
    client.mentionedMessages = [mention];

    await channel.poll();
    await client.emit(0, mention);

    expect(channel.inbound).toHaveLength(1);
  });

  // 【補足】履歴から拾ったメンションでも、未承認グループならグループのペアリング（承認コード送信）を開始すること。
  it('starts group pairing for a mention recovered from history', async () => {
    const client = new FakeDwsClient();
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({ groupPolicy: 'pairing' }),
    );
    client.mentionedMessages = [
      message('user_im_message_receive_at', 'history-pairing', 'please help', {
        conversationId: 'external-group',
        eventTime: Date.now(),
      }),
    ];

    await channel.poll();

    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(client.sendImMessage).toHaveBeenCalledWith(
      { kind: 'group', conversationId: 'external-group' },
      expect.stringContaining('pairing code'),
      expect.any(String),
    );
  });

  // 【補足】個人チャット履歴を 1 回で取り切れなかったときのチェックポイント（時間窓とページカーソル）が保存され、
  // 再起動後にその続きから取得を再開し、取り終えたらクリアされること。
  it('resumes a bounded notification-history checkpoint after restart', async () => {
    const firstClient = new FakeDwsClient();
    firstClient.listDirectMessages.mockResolvedValueOnce({
      messages: [],
      nextCursor: 'cursor-100',
    });
    const first = await readyChannel(
      firstClient,
      makeConfig(),
      'checkpoint-dws',
    );

    await first.poll();
    expect(first.notificationCheckpoint()).toEqual(
      expect.objectContaining({ cursor: 'cursor-100' }),
    );
    first.disconnect();

    const secondClient = new FakeDwsClient();
    const second = await readyChannel(
      secondClient,
      makeConfig(),
      'checkpoint-dws',
    );
    await second.poll();

    expect(secondClient.listDirectMessages.mock.calls[0]?.[3]).toBe(
      'cursor-100',
    );
    expect(second.notificationCheckpoint()).toBeUndefined();
  });

  // 【補足】メンション履歴のチェックポイントも同様に再起動後に再開されること。
  it('resumes a bounded mention-history checkpoint after restart', async () => {
    const firstClient = new FakeDwsClient();
    firstClient.listMentionedMessages.mockResolvedValueOnce({
      messages: [],
      nextCursor: 'mention-cursor-100',
    });
    const first = await readyChannel(
      firstClient,
      makeConfig(),
      'mention-checkpoint-dws',
    );

    await first.poll();
    expect(first.mentionCheckpoint()).toEqual(
      expect.objectContaining({ cursor: 'mention-cursor-100' }),
    );
    first.disconnect();

    const secondClient = new FakeDwsClient();
    const second = await readyChannel(
      secondClient,
      makeConfig(),
      'mention-checkpoint-dws',
    );
    await second.poll();

    expect(secondClient.listMentionedMessages.mock.calls[0]?.[3]).toBe(
      'mention-cursor-100',
    );
    expect(second.mentionCheckpoint()).toBeUndefined();
  });

  // 【補足】メンション履歴の取得が失敗しても、ToDo 監視など他のポーリングは続き、メンションのウォーターマークは進めないこと。
  it('keeps other polling healthy when mention history is unavailable', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-08-17T05:00:00Z'));
      const client = new FakeDwsClient();
      client.listMentionedMessages.mockRejectedValue(
        new Error('mention history unavailable'),
      );
      const channel = await readyChannel(
        client,
        makeConfig({ watchTodos: true }),
      );
      const initialWatermark = channel.mentionWatermark();
      vi.setSystemTime(new Date('2026-08-17T05:01:00Z'));

      await expect(channel.poll()).resolves.toBeUndefined();

      expect(client.listTodoTasks).toHaveBeenCalledOnce();
      expect(channel.mentionWatermark()).toBe(initialWatermark);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】個人チャット履歴が取得できなくても、グループのメンション履歴は回収されること。
  it('recovers group mentions when direct-message history is unavailable', async () => {
    const client = new FakeDwsClient();
    client.listDirectMessages.mockRejectedValue(
      new Error('direct history unavailable'),
    );
    const channel = await readyChannel(client);
    client.mentionedMessages = [
      message(
        'user_im_message_receive_at',
        'mention-during-direct-outage',
        'hi',
        {
          conversationId: 'external-group',
          eventTime: Date.now(),
        },
      ),
    ];

    await expect(channel.poll()).resolves.toBeUndefined();

    expect(channel.inbound).toEqual([
      expect.objectContaining({ messageId: 'mention-during-direct-outage' }),
    ]);
  });

  // 【補足】ポーリングではメンション履歴を個人チャット履歴より先に取得すること（呼び出し順の確認）。
  it('polls group mentions before direct-message history', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);

    await channel.poll();

    expect(client.listMentionedMessages).toHaveBeenCalledOnce();
    expect(client.listDirectMessages).toHaveBeenCalledOnce();
    expect(
      client.listMentionedMessages.mock.invocationCallOrder[0],
    ).toBeLessThan(client.listDirectMessages.mock.invocationCallOrder[0] ?? 0);
  });

  // 【補足】同じ文書・同じコメントの通知が別のメッセージ ID で届いても 1 回だけ処理されること。
  it('deduplicates the same document notification across different message IDs', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const card = documentMentionCard('doc-1', 'comment-1');

    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'notification-1', card),
    );
    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'notification-2', card),
    );

    expect(channel.inbound).toHaveLength(1);
  });

  // 【補足】ToDo 監視（watchTodos）の初回ポーリングでは既存のタスクを「基準」として記録するだけで処理せず、
  // その後に新しく割り当てられたタスクだけを 1 回処理して、応答を ToDo のコメントとして投稿すること。
  it('baselines existing native todos and processes newly assigned todos once', async () => {
    const client = new FakeDwsClient();
    client.todoTasks = [todoTask('task-existing', 'Historical task')];
    const channel = await readyChannel(
      client,
      makeConfig({ watchTodos: true }),
    );

    await channel.poll();
    expect(channel.inbound).toHaveLength(0);

    client.todoTasks = [
      ...client.todoTasks,
      todoTask('task-new', 'Investigate the new failure'),
    ];
    await channel.poll();

    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'todo:task-new',
        threadId: 'task-new',
        senderId: 'alice',
        text: expect.stringContaining('Investigate the new failure'),
        metadata: expect.stringContaining('DWS native todo ID: task-new'),
      }),
    ]);
    await channel.respond('todo:task-new', 'Completed safely');
    expect(client.addTodoComment).toHaveBeenCalledWith(
      'task-new',
      'Completed safely',
    );

    await channel.poll();
    expect(channel.inbound).toHaveLength(1);
  });

  // 【補足】受け付けた ToDo をエージェントで処理し、最終応答を ToDo のコメントとして投稿すること。
  it('runs an accepted native todo and posts the final response as a comment', async () => {
    const client = new FakeDwsClient();
    client.todoTasks = [todoTask('task-existing', 'Historical task')];
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({ watchTodos: true }),
      'accepted-todos',
    );
    await channel.poll();
    client.todoTasks = [
      ...client.todoTasks,
      todoTask('task-new', 'Investigate the new failure'),
    ];

    await channel.poll();

    expect(bridge.prompt).toHaveBeenCalledOnce();
    expect(client.addTodoComment).toHaveBeenCalledWith('task-new', 'response');
  });

  // 【補足】処理中に ToDo が完了などで未完了一覧から消えても、応答は ToDo のコメントとして投稿されること（IM へ誤送信しない）。
  it('posts an in-flight todo response after the task leaves the open list', async () => {
    const client = new FakeDwsClient();
    client.todoTasks = [todoTask('task-existing', 'Historical task')];
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({ watchTodos: true }),
      'completed-todos',
    );
    await channel.poll();
    let finishPrompt!: (value: string) => void;
    const prompt = bridge.prompt as ReturnType<typeof vi.fn>;
    prompt.mockImplementation(
      async () =>
        new Promise<string>((resolve) => {
          finishPrompt = resolve;
        }),
    );
    client.todoTasks = [
      ...client.todoTasks,
      todoTask('task-in-flight', 'Finish after completion'),
    ];

    const delivery = channel.poll();
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
    client.todoTasks = client.todoTasks.filter(
      (task) => task.taskId !== 'task-in-flight',
    );
    await channel.poll();
    finishPrompt('final response');
    await delivery;

    expect(client.addTodoComment).toHaveBeenCalledWith(
      'task-in-flight',
      'final response',
    );
    expect(client.replyToImMessage).not.toHaveBeenCalled();
  });

  // 【補足】ある ToDo の詳細取得が失敗しても、他の ToDo の処理は続くこと。
  it('continues polling after one todo detail fetch fails', async () => {
    const client = new FakeDwsClient();
    client.todoTasks = [todoTask('task-existing', 'Historical task')];
    const channel = await readyChannel(
      client,
      makeConfig({ watchTodos: true }),
    );
    await channel.poll();
    client.todoTasks = [
      ...client.todoTasks,
      todoTask('task-failing', 'Unreadable task'),
      todoTask('task-good', 'Readable task'),
    ];
    client.getTodoTask.mockImplementation(async (taskId) => {
      if (taskId === 'task-failing') throw new Error('permission denied');
      const task = client.todoTasks.find((item) => item.taskId === taskId);
      if (!task) throw new Error(`Missing fake todo ${taskId}.`);
      return task;
    });

    await expect(channel.poll()).resolves.toBeUndefined();

    expect(channel.inbound).toEqual([
      expect.objectContaining({ threadId: 'task-good' }),
    ]);
  });

  // 【補足】ToDo 一覧の取得が失敗していても、通知履歴のウォーターマークは進むこと。
  it('advances notification history while the todo list is unavailable', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-08-14T08:00:00Z'));
      const client = new FakeDwsClient();
      client.listTodoTasks.mockRejectedValue(new Error('todo unavailable'));
      const channel = await readyChannel(
        client,
        makeConfig({ watchTodos: true }),
        'todo-outage-dws',
      );
      vi.setSystemTime(new Date('2026-08-14T08:01:00Z'));

      await expect(channel.poll()).resolves.toBeUndefined();
      const firstWatermark = channel.notificationWatermark();
      vi.setSystemTime(new Date('2026-08-14T08:02:00Z'));
      await expect(channel.poll()).resolves.toBeUndefined();

      expect(firstWatermark).toBe(new Date('2026-08-14T08:01:00Z').getTime());
      expect(channel.notificationWatermark()).toBe(
        new Date('2026-08-14T08:02:00Z').getTime(),
      );
      expect(client.listTodoTasks).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ToDo の内容（タイトル・優先度など）の変更には反応して再処理するが、コメント数などのメタ情報の変化は無視すること。
  // 自分の投稿したコメントで再処理が無限に続くのを防ぐため。
  it('reacts to actionable todo changes but ignores comment metadata', async () => {
    const client = new FakeDwsClient();
    client.todoTasks = [todoTask('task-1', 'Review the change')];
    const channel = await readyChannel(
      client,
      makeConfig({ watchTodos: true }),
    );
    await channel.poll();

    client.todoTasks = [
      todoTask('task-1', 'Review the change', {
        commentCount: 1,
        modifiedTime: 1_786_592_400_000,
        update_time: 1_786_592_400_000,
      }),
    ];
    await channel.poll();
    expect(channel.inbound).toHaveLength(0);

    client.todoTasks = [
      todoTask('task-1', 'Review the change', {
        commentCount: 2,
        modifiedTime: 1_786_592_430_000,
        update_time: 1_786_592_430_000,
        priority: 40,
      }),
    ];
    await channel.poll();
    await channel.poll();

    expect(channel.inbound).toHaveLength(1);
    expect(client.getTodoTask).toHaveBeenCalledTimes(1);
  });

  // 【補足】処理中に ToDo が編集されたら、処理後にもう一度処理すること。
  it('reprocesses an actionable todo edit made during its turn', async () => {
    const client = new FakeDwsClient();
    client.todoTasks = [todoTask('task-1', 'Initial title')];
    const channel = await readyChannel(
      client,
      makeConfig({ watchTodos: true }),
    );
    await channel.poll();
    client.todoTasks = [todoTask('task-1', 'First actionable edit')];
    channel.inboundHandler = async () => {
      client.todoTasks = [todoTask('task-1', 'Edit made during the turn')];
    };

    await channel.poll();
    await channel.poll();
    await channel.poll();

    expect(channel.inboundAttempts).toBe(2);
    expect(client.getTodoTask).toHaveBeenCalledTimes(2);
  });

  // 【補足】ToDo の指紋はカーソルに永続化され、再起動後に同じタスクを再処理しないこと。
  it('persists native todo fingerprints across restarts', async () => {
    const firstClient = new FakeDwsClient();
    firstClient.todoTasks = [todoTask('task-1', 'Existing task')];
    const first = await readyChannel(
      firstClient,
      makeConfig({ watchTodos: true }),
      'persistent-todos',
    );
    await first.poll();
    firstClient.todoTasks = [
      ...firstClient.todoTasks,
      todoTask('task-2', 'New task'),
    ];
    await first.poll();
    expect(first.inbound).toHaveLength(1);
    first.disconnect();

    const secondClient = new FakeDwsClient();
    secondClient.todoTasks = firstClient.todoTasks;
    const second = await readyChannel(
      secondClient,
      makeConfig({ watchTodos: true }),
      'persistent-todos',
    );
    await second.poll();

    await second.sendThread('todo:task-1', 'task-1', 'continued after restart');

    expect(second.inbound).toHaveLength(0);
    expect(secondClient.addTodoComment).toHaveBeenCalledWith(
      'task-1',
      'continued after restart',
    );
  });

  // 【補足】未承認の作成者の ToDo には、承認コードをコメントで 1 回だけ投稿し、承認されるまで処理を保留すること。
  it('comments one pairing code while keeping the todo pending for approval', async () => {
    const client = new FakeDwsClient();
    client.todoTasks = [todoTask('task-existing', 'Historical task')];
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({ watchTodos: true, senderPolicy: 'pairing' }),
      'paired-todos',
    );
    await channel.poll();
    client.todoTasks = [
      ...client.todoTasks,
      todoTask('task-new', 'Pair before running'),
    ];

    await channel.poll();
    await channel.poll();

    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(client.addTodoComment).toHaveBeenCalledTimes(1);
    expect(client.addTodoComment).toHaveBeenCalledWith(
      'task-new',
      expect.stringContaining('pairing code'),
    );
  });

  // The pending pairing request behind a stuck todo expires after an hour and
  // the gate mints a fresh code; the code-keyed in-memory dedup had never seen
  // it, so the todo collected one duplicate pairing comment per expiry, plus
  // one more per daemon restart.
  // 日本語
  // ToDo が止まったままの原因であるペアリング要求は 1 時間で期限切れになり、ゲートが新しいコードを発行する。
  // コードをキーにしたメモリ上の重複排除はそのコードを見たことが無いので、期限切れのたび（さらにデーモン再起動のたび）に
  // 重複したペアリングコメントが 1 件ずつ増えていた。
  // 【補足】コードの期限切れや再起動をまたいでも、ペアリングのコメントは 1 件だけであること。
  it('keeps one todo pairing comment across pairing-code expiry and restarts', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-08-20T08:00:00Z'));
      const config = makeConfig({
        watchTodos: true,
        senderPolicy: 'pairing',
      });
      const name = 'sticky-todo-pairing-dws';
      const client = new FakeDwsClient();
      client.todoTasks = [todoTask('task-existing', 'Historical task')];
      const { channel, bridge } = await readyPolicyChannel(
        client,
        config,
        name,
      );
      await channel.poll();
      client.todoTasks = [
        ...client.todoTasks,
        todoTask('task-new', 'Pair before running'),
      ];

      await channel.poll();
      await channel.poll();

      expect(bridge.prompt).not.toHaveBeenCalled();
      expect(client.addTodoComment).toHaveBeenCalledTimes(1);
      const firstCode = client.addTodoComment.mock.calls[0]?.[1]?.match(
        /pairing code is: ([A-Z0-9]+)/u,
      )?.[1];
      expect(firstCode).toBeDefined();

      vi.setSystemTime(new Date('2026-08-20T09:01:00Z'));
      await channel.poll();

      const pending = new PairingStore(name, config.cwd).listPending();
      expect(pending).toHaveLength(1);
      expect(pending[0]?.code).not.toBe(firstCode);
      expect(client.addTodoComment).toHaveBeenCalledTimes(1);

      channel.disconnect();
      const restartedClient = new FakeDwsClient();
      restartedClient.todoTasks = client.todoTasks;
      const { channel: restarted } = await readyPolicyChannel(
        restartedClient,
        config,
        name,
      );
      await restarted.poll();

      expect(restartedClient.addTodoComment).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】承認を取り消された作成者が ToDo を再び変更したら、改めてペアリング案内をコメントすること。
  it('re-notifies a revoked todo creator when the todo changes again', async () => {
    const config = makeConfig({ watchTodos: true, senderPolicy: 'pairing' });
    const name = 'revoked-todo-pairing-dws';
    const client = new FakeDwsClient();
    client.todoTasks = [todoTask('task-existing', 'Historical task')];
    const { channel, bridge } = await readyPolicyChannel(client, config, name);
    await channel.poll();
    client.todoTasks = [
      ...client.todoTasks,
      todoTask('task-new', 'Pair before running'),
    ];

    await channel.poll();

    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(client.addTodoComment).toHaveBeenCalledTimes(1);
    const code = client.addTodoComment.mock.calls[0]?.[1]?.match(
      /pairing code is: ([A-Z0-9]+)/u,
    )?.[1];
    expect(code).toBeDefined();

    const store = new PairingStore(name, config.cwd);
    expect(store.approve(code!)).not.toBeNull();
    await channel.poll();

    expect(bridge.prompt).toHaveBeenCalledTimes(1);
    // The approved turn published its response to the todo thread.
    // 承認後のターンは、応答を ToDo のスレッドに投稿した。
    expect(client.addTodoComment).toHaveBeenLastCalledWith(
      'task-new',
      'response',
    );

    expect(store.revoke('alice')).toBe(true);
    client.todoTasks = [
      todoTask('task-existing', 'Historical task'),
      todoTask('task-new', 'Pair before running', { priority: 40 }),
    ];

    await channel.poll();

    expect(bridge.prompt).toHaveBeenCalledTimes(1);
    expect(client.addTodoComment).toHaveBeenCalledTimes(3);
    expect(client.addTodoComment).toHaveBeenLastCalledWith(
      'task-new',
      expect.stringContaining('pairing code'),
    );
  });

  // R16-1: an approved creator whose turn fails must not keep the persisted
  // pairing marker. The marker was cleared only after a *successful* turn, so a
  // failed turn left it behind; after a later revocation the stale marker
  // matched the fresh pairing result and suppressed the re-pairing comment,
  // locking the creator out of the todo surface for this chat.
  // 日本語
  // R16-1: 承認済みの作成者のターンが失敗しても、永続化されたペアリングのマーカーを残してはいけない。以前はターンが
  // 「成功」したときだけマーカーを消していたので、失敗するとマーカーが残った。その後に承認が取り消されると、古いマーカーが
  // 新しいペアリング結果と一致して再ペアリングのコメントを抑止し、作成者はこのチャットでの ToDo 機能から締め出されていた。
  it('re-notifies a revoked todo creator whose approved turn failed', async () => {
    const config = makeConfig({ watchTodos: true, senderPolicy: 'pairing' });
    const name = 'failed-turn-todo-pairing-dws';
    const client = new FakeDwsClient();
    client.todoTasks = [todoTask('task-existing', 'Historical task')];
    const { channel, bridge } = await readyPolicyChannel(client, config, name);
    await channel.poll();
    client.todoTasks = [
      ...client.todoTasks,
      todoTask('task-new', 'Pair before running'),
    ];

    await channel.poll();

    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(client.addTodoComment).toHaveBeenCalledTimes(1);
    const code = client.addTodoComment.mock.calls[0]?.[1]?.match(
      /pairing code is: ([A-Z0-9]+)/u,
    )?.[1];
    expect(code).toBeDefined();

    const store = new PairingStore(name, config.cwd);
    expect(store.approve(code!)).not.toBeNull();
    // The approved turn fails; the pairing marker must still be cleared.
    // 承認後のターンが失敗する。それでもペアリングのマーカーは消されなければならない。
    bridge.prompt.mockRejectedValueOnce(new Error('turn failed'));
    await channel.poll();

    expect(bridge.prompt).toHaveBeenCalledTimes(1);
    expect(client.addTodoComment).toHaveBeenCalledTimes(1);

    expect(store.revoke('alice')).toBe(true);
    client.todoTasks = [
      todoTask('task-existing', 'Historical task'),
      todoTask('task-new', 'Pair before running', { priority: 40 }),
    ];

    await channel.poll();

    expect(bridge.prompt).toHaveBeenCalledTimes(1);
    expect(client.addTodoComment).toHaveBeenCalledTimes(2);
    expect(client.addTodoComment).toHaveBeenLastCalledWith(
      'task-new',
      expect.stringContaining('pairing code'),
    );
  });

  // 【補足】ペアリング案内の送信に失敗しても、ポーリングは例外を出さず続くこと。
  it('keeps polling when a direct pairing notification cannot be sent', async () => {
    const client = new FakeDwsClient();
    client.sendImMessage.mockRejectedValueOnce(
      new DwsCommandError('comment rejected', 'not_sent'),
    );
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({ senderPolicy: 'pairing' }),
    );
    client.directMessages = [
      message(
        'user_im_message_receive_o2o_all',
        'document-pairing',
        documentMentionCard('doc-pairing', 'comment-pairing'),
      ),
    ];

    await expect(channel.poll()).resolves.toBeUndefined();

    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(client.sendImMessage).toHaveBeenCalledWith(
      { kind: 'direct', openDingTalkId: 'open-alice' },
      expect.stringContaining('pairing code'),
      expect.any(String),
    );
  });

  // 【補足】返信ルーティング用に覚える文書 ID の数に上限（5,000）があり、超えたら古いものから捨てること。
  it('bounds live document routing references', async () => {
    const client = new FakeDwsClient();
    const { channel } = await readyPolicyChannel(
      client,
      makeConfig({ senderPolicy: 'pairing' }),
    );
    channel.rememberDocumentReferences(5_001);

    expect(channel.documentSetSize()).toBe(5_000);
    expect(channel.documentIds()[0]).toBe('doc-1');
    expect(channel.documentIds().at(-1)).toBe('doc-5000');
  });

  // The pending queue's only drain is an ALLOWED sender later processing the
  // same comment, so notifications parked for unapproved senders persist for
  // good — and the list persists in the cursor across restarts. Throwing at
  // the cap aborted `pollOnce`'s direct-message loop before the checkpoint,
  // the watermark and `markProcessedMessage`, so every 5s poll re-scanned a
  // growing window and re-threw on the same never-marked message: document
  // history polling stayed broken until manual cursor surgery. One unpaired
  // member @-mentioning the bot in 5,000 distinct comments was enough.
  // 日本語
  // 保留中の文書通知キューが減る唯一の経路は、許可された送信者が後で同じコメントを処理することだけ。そのため
  // 未承認の送信者の通知は永久に残り、しかもこのリストは再起動をまたいでカーソルに永続化される。上限で例外を投げると、
  // `pollOnce` の個人チャットのループがチェックポイント・ウォーターマーク・`markProcessedMessage` より前で中断され、
  // 5 秒ごとのポーリングは広がり続ける時間窓を再走査し、処理済みにならない同じメッセージでまた例外を投げていた。
  // カーソルを手作業で直すまで文書履歴のポーリングは壊れたまま。未承認のメンバー 1 人が 5,000 件の別々のコメントで
  // ボットを @メンションするだけで、この状態になり得た。
  it('keeps polling when the pending document queue is at its cap', async () => {
    const client = new FakeDwsClient();
    const { channel } = await readyPolicyChannel(
      client,
      makeConfig({ senderPolicy: 'pairing' }),
    );
    channel.seedPendingDocumentNotifications(5_000);
    client.directMessages = [
      message(
        'user_im_message_receive_o2o_all',
        'document-at-cap',
        documentMentionCard('doc-at-cap', 'comment-at-cap'),
        { eventTime: Date.now() },
      ),
    ];

    await expect(channel.poll()).resolves.toBeUndefined();

    // The queue stayed bounded, the newest notification is parked, and the
    // oldest was evicted rather than the poll aborting.
    // 日本語
    // キューは上限内に収まり、最新の通知は保留され、ポーリングを中断する代わりに最も古いものが追い出された。
    const pending = channel.pendingDocumentNotifications();
    expect(pending).toHaveLength(5_000);
    expect(pending).toContainEqual(
      expect.objectContaining({ documentId: 'doc-at-cap' }),
    );
    expect(pending).not.toContainEqual(
      expect.objectContaining({ documentId: 'parked-doc-0' }),
    );
    // And the poll actually finished: the watermark advanced, so the next one
    // does not re-scan this message forever.
    // 日本語
    // そしてポーリングは実際に最後まで終わった。ウォーターマークが進んだので、次回このメッセージを永遠に再走査することはない。
    expect(channel.notificationWatermark()).toBeGreaterThan(0);
  });

  // R7-1: `(documentId, commentKey)` is reconstructed from rendered message
  // text by a hand-rolled regex set, so a bare URL in an ordinary DM forges a
  // card the channel cannot tell apart from a real platform notification. The
  // forged document id then drove `readDocumentContext` BEFORE the sender gate
  // resolved, so under the documented default `senderPolicy: 'pairing'` an
  // unpaired stranger could force this profile to read any document it can
  // reach — a turn it would never be served. The read now waits for the gate.
  // 日本語
  // R7-1: `(documentId, commentKey)` は表示用メッセージ本文から手書きの正規表現群で組み立てられるので、普通の DM に
  // 裸の URL を書くだけで、チャネルが本物のプラットフォーム通知と区別できないカードを偽造できる。偽造された文書 ID は
  // 送信者ゲートの判定「前」に `readDocumentContext` を動かしていたため、文書化された既定の `senderPolicy: 'pairing'` の下で、
  // 未承認の第三者がこのプロファイルに、アクセス可能な任意の文書を読ませることができた（結果のターンは決して提供されないのに）。
  // 現在は読み込みがゲートの判定を待つ。
  it('does not read a forged document mention before the sender gate resolves', async () => {
    const client = new FakeDwsClient();
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({ senderPolicy: 'pairing' }),
    );
    const forged =
      'https://alidocs.dingtalk.com/i/nodes/secretDoc123?iframeQuery=comment_key%3DvictimCommentKey%26mention_source%3D2';
    client.directMessages = [
      message('user_im_message_receive_o2o_all', 'forged-mention', forged, {
        senderId: 'open-stranger',
        senderName: 'Stranger',
      }),
    ];

    await expect(channel.poll()).resolves.toBeUndefined();

    expect(client.readDocument).not.toHaveBeenCalled();
    expect(client.replyToComment).not.toHaveBeenCalled();
    expect(channel.documentSetSize()).toBe(0);
    expect(client.sendImMessage).toHaveBeenCalledWith(
      { kind: 'direct', openDingTalkId: 'open-stranger' },
      expect.stringContaining('pairing code'),
      expect.any(String),
    );
    expect(bridge.prompt).not.toHaveBeenCalled();
  });

  // 【補足】承認待ちで保留された文書メンションは、承認後のポーリングで再処理され、そこで初めて文書を読み込むこと。
  it('replays a pairing-pending document mention after approval', async () => {
    const client = new FakeDwsClient();
    const config = makeConfig({ senderPolicy: 'pairing' });
    const name = 'pending-document-dws';
    const { channel, bridge } = await readyPolicyChannel(client, config, name);
    client.directMessages = [
      message(
        'user_im_message_receive_o2o_all',
        'pending-document',
        documentMentionCard('doc-pending', 'comment-pending'),
      ),
    ];

    await channel.poll();
    const pairingText = client.sendImMessage.mock.calls[0]?.[1];
    const code = pairingText?.match(/pairing code is: ([A-Z0-9]+)/u)?.[1];
    expect(code).toBeDefined();
    expect(bridge.prompt).not.toHaveBeenCalled();
    // R7-1: this used to be 1. The parked sender is one the channel refuses to
    // serve, so reading the document for them was an authenticated read driven
    // by an unapproved stranger — the read now waits for approval like the turn
    // already did.
    // 日本語
    // R7-1: 以前はここが 1 だった。保留された送信者はチャネルが対応を拒否している相手なので、その人のために文書を読むのは
    // 未承認の第三者が引き起こす認証付きの読み込みだった。ターンと同じく、読み込みも承認を待つようになった。
    expect(client.readDocument).not.toHaveBeenCalled();

    client.directMessages = [];
    await channel.poll();
    await channel.poll();
    expect(client.readDocument).not.toHaveBeenCalled();

    expect(new PairingStore(name, config.cwd).approve(code!)).not.toBeNull();
    await channel.poll();

    // The deferred read happens on replay, so the approved turn still gets its
    // document context.
    // 日本語
    // 後回しにした読み込みは再処理時に行われるので、承認後のターンはちゃんと文書の文脈を受け取る。
    expect(client.readDocument).toHaveBeenCalledTimes(1);
    expect(bridge.prompt).toHaveBeenCalledOnce();
    expect(bridge.prompt).toHaveBeenCalledWith(
      'session-1',
      expect.stringContaining('reply with the document code'),
      expect.any(Object),
    );

    await channel.poll();
    expect(client.readDocument).toHaveBeenCalledTimes(1);
  });

  // 【補足】同じコメントへのメンションでも、拒否された送信者ごとに別々に保留し、承認された人の分だけが処理されること。
  it('parks the same document mention separately for each denied sender', async () => {
    const client = new FakeDwsClient();
    const config = makeConfig({ senderPolicy: 'pairing' });
    const name = 'multi-sender-pending-document-dws';
    const { channel, bridge } = await readyPolicyChannel(client, config, name);
    const card = documentMentionCard('doc-shared', 'comment-shared');
    const now = Date.now();
    client.directMessages = [
      message('user_im_message_receive_o2o_all', 'alice-document', card, {
        eventTime: now,
      }),
      message('user_im_message_receive_o2o_all', 'bob-document', card, {
        eventTime: now,
        senderId: 'open-bob',
        senderName: 'Bob',
      }),
    ];

    await channel.poll();

    await vi.waitFor(() =>
      expect(channel.pendingDocumentNotifications()).toEqual([
        expect.objectContaining({ senderId: 'open-alice' }),
        expect.objectContaining({ senderId: 'open-bob' }),
      ]),
    );
    const bobPairingText = client.sendImMessage.mock.calls.find(
      ([target]) =>
        target.kind === 'direct' && target.openDingTalkId === 'open-bob',
    )?.[1];
    const bobCode = bobPairingText?.match(/pairing code is: ([A-Z0-9]+)/u)?.[1];
    expect(bobCode).toBeDefined();
    expect(new PairingStore(name, config.cwd).approve(bobCode!)).not.toBeNull();
    client.directMessages = [];

    await channel.poll();
    await channel.poll();

    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(channel.pendingDocumentNotifications()).toEqual([]),
    );
  });

  // 【補足】プロファイル切り替え時に、前のアカウントの保留中の文書通知と IM 送信先を破棄すること（別アカウントで処理しない）。
  it('drops profile-scoped document work and IM targets on profile switch', async () => {
    const config = makeConfig({ senderPolicy: 'pairing' });
    const name = 'profile-scoped-pending-document-dws';
    const firstClient = new FakeDwsClient();
    firstClient.identity = {
      profile: 'corp-one',
      selfSenderIds: ['open-account-one'],
    };
    const { channel: first } = await readyPolicyChannel(
      firstClient,
      config,
      name,
    );
    firstClient.directMessages = [
      message(
        'user_im_message_receive_o2o_all',
        'pending-document',
        documentMentionCard('doc-pending', 'comment-pending'),
      ),
    ];
    await first.poll();
    const pairingText = firstClient.sendImMessage.mock.calls[0]?.[1];
    const code = pairingText?.match(/pairing code is: ([A-Z0-9]+)/u)?.[1];
    expect(code).toBeDefined();
    expect(new PairingStore(name, config.cwd).approve(code!)).not.toBeNull();
    await firstClient.emit(
      1,
      message('user_im_message_receive_o2o_all', 'remember-target', 'hello'),
    );
    first.disconnect();

    const secondClient = new FakeDwsClient();
    secondClient.identity = {
      profile: 'corp-two',
      selfSenderIds: ['open-account-two'],
    };
    const { channel: second, bridge } = await readyPolicyChannel(
      secondClient,
      config,
      name,
    );
    await second.poll();

    expect(secondClient.readDocument).not.toHaveBeenCalled();
    expect(secondClient.replyToComment).not.toHaveBeenCalled();
    expect(bridge.prompt).not.toHaveBeenCalled();
    await expect(second.sendMessage('cid-1', 'proactive')).rejects.toThrow(
      'no DWS message target is known',
    );
  });

  // 【補足】保留した文書通知の処理（返信投稿）が失敗したら、指数バックオフで再試行時刻を遅らせ、ポーリングごとに
  // 即再実行しないこと。
  it('backs off persisted document notification delivery failures', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-08-15T00:00:00Z'));
      const client = new FakeDwsClient();
      const config = makeConfig({ senderPolicy: 'pairing' });
      const name = 'backed-off-document-dws';
      const { channel, bridge } = await readyPolicyChannel(
        client,
        config,
        name,
      );
      client.directMessages = [
        message(
          'user_im_message_receive_o2o_all',
          'pending-document',
          documentMentionCard('doc-pending', 'comment-pending'),
        ),
      ];

      await channel.poll();
      const pairingText = client.sendImMessage.mock.calls[0]?.[1];
      const code = pairingText?.match(/pairing code is: ([A-Z0-9]+)/u)?.[1];
      expect(code).toBeDefined();
      expect(new PairingStore(name, config.cwd).approve(code!)).not.toBeNull();
      client.directMessages = [];
      client.replyToComment.mockRejectedValue(
        new DwsCommandError('comment deleted', 'not_sent'),
      );

      await channel.poll();
      await channel.poll();
      expect(bridge.prompt).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(2_000);
      await channel.poll();
      expect(bridge.prompt).toHaveBeenCalledTimes(2);
      channel.disconnect();

      const restartedClient = new FakeDwsClient();
      restartedClient.replyToComment.mockRejectedValue(
        new DwsCommandError('comment deleted', 'not_sent'),
      );
      const restarted = await readyPolicyChannel(restartedClient, config, name);
      await restarted.channel.poll();
      expect(restarted.bridge.prompt).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(2_000);
      await restarted.channel.poll();
      expect(restarted.bridge.prompt).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(2_000);
      await restarted.channel.poll();
      expect(restarted.bridge.prompt).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ここからはリアクション（絵文字）表示のテスト。文書通知のタスク実行中は、通知メッセージに既定の開始リアクション
  // （処理中の目印）を付け、完了したら外すこと。
  it('shows the default start reaction on a notification while its task runs', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(client);
    let finishPrompt!: (value: string) => void;
    const prompt = bridge.prompt as ReturnType<typeof vi.fn>;
    prompt.mockImplementation(
      async () =>
        new Promise<string>((resolve) => {
          finishPrompt = resolve;
        }),
    );

    const delivery = client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'document-notification',
        documentMentionCard('doc-1', 'comment-1'),
      ),
    );

    await vi.waitFor(() => {
      expect(client.addImReaction).toHaveBeenCalledWith(
        'cid-1',
        'document-notification',
        '🤔',
      );
    });

    finishPrompt('done');
    await delivery;

    await vi.waitFor(() => {
      expect(client.removeImReaction).toHaveBeenCalledWith(
        'cid-1',
        'document-notification',
        '🤔',
      );
    });
    expect(client.replyToComment).toHaveBeenCalledWith(
      'doc-1',
      'comment-1',
      'done',
    );
    expect(client.addImReaction).toHaveBeenCalledOnce();
  });

  // 【補足】受け付けた IM タスクの実行中だけ開始リアクションを付け、完了後に外すこと。
  it('shows the default start reaction only while an accepted IM task runs', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(client);
    let finishPrompt!: (value: string) => void;
    const prompt = bridge.prompt as ReturnType<typeof vi.fn>;
    prompt.mockImplementation(
      async () =>
        new Promise<string>((resolve) => {
          finishPrompt = resolve;
        }),
    );

    const delivery = client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'message-1', 'do the task'),
    );

    await vi.waitFor(() => {
      expect(client.addImReaction).toHaveBeenCalledWith(
        'cid-1',
        'message-1',
        '🤔',
      );
    });
    expect(client.removeImReaction).not.toHaveBeenCalled();

    finishPrompt('done');
    await delivery;

    await vi.waitFor(() => {
      expect(client.removeImReaction).toHaveBeenCalledWith(
        'cid-1',
        'message-1',
        '🤔',
      );
    });
    expect(client.addImReaction).toHaveBeenCalledOnce();
  });

  // 【補足】カスタムの開始リアクション（startReaction）は完了時に外され、終了リアクション（endReaction）に置き換わること。
  it('replaces a custom start reaction with a custom end reaction', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({ startReaction: '暗中观察', endReaction: '赞' }),
    );
    let finishPrompt!: (value: string) => void;
    const prompt = bridge.prompt as ReturnType<typeof vi.fn>;
    prompt.mockImplementation(
      async () =>
        new Promise<string>((resolve) => {
          finishPrompt = resolve;
        }),
    );

    const delivery = client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'message-1', 'do the task'),
    );

    await vi.waitFor(() => {
      expect(client.addImReaction).toHaveBeenCalledWith(
        'cid-1',
        'message-1',
        '暗中观察',
      );
    });

    finishPrompt('done');
    await delivery;

    await vi.waitFor(() => {
      expect(client.removeImReaction).toHaveBeenCalledWith(
        'cid-1',
        'message-1',
        '暗中观察',
      );
      expect(client.addImReaction).toHaveBeenLastCalledWith(
        'cid-1',
        'message-1',
        '赞',
      );
    });
  });

  // 【補足】処理中に切断されたら、開始リアクションを外すこと（終了リアクションは付けない）。「処理中」のまま残さないため。
  it('removes an active working reaction when the channel disconnects', async () => {
    const client = new FakeDwsClient();
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({ endReaction: '赞', operators: ['open-alice'] }),
    );
    let finishPrompt!: (value: string) => void;
    const prompt = bridge.prompt as ReturnType<typeof vi.fn>;
    prompt.mockImplementation(
      async () =>
        new Promise<string>((resolve) => {
          finishPrompt = resolve;
        }),
    );
    const delivery = client
      .emit(
        1,
        message('user_im_message_receive_o2o_all', 'running', 'do the task'),
      )
      .catch(() => undefined);

    await vi.waitFor(() => expect(client.addImReaction).toHaveBeenCalledOnce());
    channel.disconnect();

    await vi.waitFor(() => {
      expect(client.removeImReaction).toHaveBeenCalledWith(
        'cid-1',
        'running',
        '🤔',
      );
    });
    finishPrompt('done');
    await delivery;
    expect(client.addImReaction).toHaveBeenCalledOnce();
  });

  // 【補足】エージェントのセッションが異常終了した場合も、開始リアクションを外すこと。
  it('removes an active working reaction when the agent session dies', async () => {
    const client = new FakeDwsClient();
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({ endReaction: '赞', operators: ['open-alice'] }),
    );
    let finishPrompt!: (value: string) => void;
    const prompt = bridge.prompt as ReturnType<typeof vi.fn>;
    prompt.mockImplementation(
      async () =>
        new Promise<string>((resolve) => {
          finishPrompt = resolve;
        }),
    );
    const delivery = client
      .emit(
        1,
        message('user_im_message_receive_o2o_all', 'running', 'do the task'),
      )
      .catch(() => undefined);

    await vi.waitFor(() => expect(client.addImReaction).toHaveBeenCalledOnce());
    channel.onSessionDied('session-1');

    await vi.waitFor(() => {
      expect(client.removeImReaction).toHaveBeenCalledWith(
        'cid-1',
        'running',
        '🤔',
      );
    });
    finishPrompt('done');
    await delivery;
    expect(client.addImReaction).toHaveBeenCalledOnce();
  });

  // 【補足】ペアリングで拒否されたメッセージにはリアクションを付けないこと。
  it('does not add a working reaction to a message rejected by pairing', async () => {
    const client = new FakeDwsClient();
    await readyPolicyChannel(client, makeConfig({ senderPolicy: 'pairing' }));

    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'pair-dm', 'please help'),
    );

    expect(client.addImReaction).not.toHaveBeenCalled();
  });

  // 【補足】開始リアクションの付与に失敗しても処理は続け、完了時には終了リアクションを付けること。
  it('keeps processing and adds the end reaction when the start add fails', async () => {
    const client = new FakeDwsClient();
    client.addImReaction.mockRejectedValueOnce(new Error('reaction denied'));
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({ endReaction: '赞' }),
    );

    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'message-1', 'do the task'),
    );

    expect(bridge.prompt).toHaveBeenCalledOnce();
    expect(client.sendImMessage).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      expect(client.addImReaction).toHaveBeenLastCalledWith(
        'cid-1',
        'message-1',
        '赞',
      );
    });
  });

  // 【補足】タスクが失敗した場合も、開始リアクションを外して終了リアクションに置き換えること。
  it('replaces the start reaction with the end reaction when a task fails', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({ endReaction: '赞' }),
    );
    const prompt = bridge.prompt as ReturnType<typeof vi.fn>;
    prompt.mockRejectedValueOnce(new Error('agent unavailable'));

    await expect(
      client.emit(
        1,
        message('user_im_message_receive_o2o_all', 'failed', 'do the task'),
      ),
    ).rejects.toThrow('agent unavailable');

    await vi.waitFor(() => {
      expect(client.removeImReaction).toHaveBeenCalledWith(
        'cid-1',
        'failed',
        '🤔',
      );
      expect(client.addImReaction).toHaveBeenLastCalledWith(
        'cid-1',
        'failed',
        '赞',
      );
    });
  });

  // 【補足】新しい発言でタスクが差し替えられた（steer）場合も、前のタスクの開始リアクションを終了リアクションに置き換えること。
  it('replaces the start reaction with the end reaction when a task is steered', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({ endReaction: '赞', operators: ['open-alice'] }),
    );
    let finishPrompt!: (value: string) => void;
    const prompt = bridge.prompt as ReturnType<typeof vi.fn>;
    prompt
      .mockImplementationOnce(
        async () =>
          new Promise<string>((resolve) => {
            finishPrompt = resolve;
          }),
      )
      .mockResolvedValueOnce('replacement done');
    const cancelSession = bridge.cancelSession as ReturnType<typeof vi.fn>;
    cancelSession.mockImplementation(async () => finishPrompt('late'));

    const task = client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'running', 'do the task'),
    );
    await vi.waitFor(() => {
      expect(client.addImReaction).toHaveBeenCalledWith(
        'cid-1',
        'running',
        '🤔',
      );
    });

    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'replacement',
        'replace the task',
      ),
    );
    await task;

    expect(cancelSession).toHaveBeenCalledWith('session-1');
    await vi.waitFor(() => {
      expect(client.removeImReaction).toHaveBeenCalledWith(
        'cid-1',
        'running',
        '🤔',
      );
      expect(client.addImReaction).toHaveBeenCalledWith(
        'cid-1',
        'running',
        '赞',
      );
    });
  });

  // 【補足】終了リアクションの付与に失敗しても、送信済みの応答は取り消さず、再実行もしないこと。
  it('keeps the delivered response when the end reaction cannot be added', async () => {
    const client = new FakeDwsClient();
    client.addImReaction
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('end reaction denied'));
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({ endReaction: '赞' }),
    );

    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'message-1', 'do the task'),
    );

    expect(bridge.prompt).toHaveBeenCalledOnce();
    expect(client.sendImMessage).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      expect(client.addImReaction).toHaveBeenCalledTimes(2);
    });
  });

  // 【補足】開始リアクションの付与（非同期）がタスク完了より後に終わった場合でも、付いたリアクションを後から外すこと。
  it('removes a start reaction that finishes attaching after the task', async () => {
    const client = new FakeDwsClient();
    let finishReaction!: () => void;
    client.addImReaction.mockImplementationOnce(
      async () =>
        new Promise<void>((resolve) => {
          finishReaction = resolve;
        }),
    );
    await readyPolicyChannel(client);

    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'message-1', 'do the task'),
    );
    expect(client.removeImReaction).not.toHaveBeenCalled();

    finishReaction();

    await vi.waitFor(() => {
      expect(client.removeImReaction).toHaveBeenCalledOnce();
    });
  });

  // 【補足】開始と終了のリアクションが同じ絵文字の場合、付与中の開始リアクションの後処理で終了リアクションまで消さないこと。
  it('keeps a matching custom end reaction after an in-flight start add', async () => {
    const client = new FakeDwsClient();
    let finishReaction!: () => void;
    client.addImReaction.mockImplementationOnce(
      async () =>
        new Promise<void>((resolve) => {
          finishReaction = resolve;
        }),
    );
    await readyPolicyChannel(
      client,
      makeConfig({ startReaction: '赞', endReaction: '赞' }),
    );

    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'message-1', 'do the task'),
    );
    expect(client.removeImReaction).not.toHaveBeenCalled();

    finishReaction();

    await vi.waitFor(() => {
      expect(client.removeImReaction).toHaveBeenCalledWith(
        'cid-1',
        'message-1',
        '赞',
      );
      expect(client.addImReaction).toHaveBeenCalledTimes(2);
      expect(client.addImReaction).toHaveBeenLastCalledWith(
        'cid-1',
        'message-1',
        '赞',
      );
    });
  });

  // 【補足】同じメッセージが再試行されたとき、前回の後処理（リアクション削除）と今回の付与を直列化し、順序が入れ替わらないこと。
  // 以降のテストは、再試行・切断・セッション終了が重なったときのリアクション操作の競合を細かく確認する。
  it('serializes reaction transitions when the same message is retried', async () => {
    const client = new FakeDwsClient();
    let finishRemoval!: () => void;
    client.removeImReaction.mockImplementationOnce(
      async () =>
        new Promise<void>((resolve) => {
          finishRemoval = resolve;
        }),
    );
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({ startReaction: '暗中观察', endReaction: '赞' }),
    );
    let finishRetry!: (value: string) => void;
    const prompt = bridge.prompt as ReturnType<typeof vi.fn>;
    prompt
      .mockRejectedValueOnce(new Error('first turn failed'))
      .mockImplementationOnce(
        async () =>
          new Promise<string>((resolve) => {
            finishRetry = resolve;
          }),
      );
    const inbound = message(
      'user_im_message_receive_o2o_all',
      'retry-message',
      'do the task',
    );

    await expect(client.emit(1, inbound)).rejects.toThrow('first turn failed');
    await vi.waitFor(() => {
      expect(client.removeImReaction).toHaveBeenCalledWith(
        'cid-1',
        'retry-message',
        '暗中观察',
      );
    });

    const retry = client.emit(1, inbound);
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
    finishRemoval();

    await vi.waitFor(() => {
      expect(client.addImReaction).toHaveBeenCalledTimes(2);
    });
    expect(client.addImReaction).not.toHaveBeenCalledWith(
      'cid-1',
      'retry-message',
      '赞',
    );

    finishRetry('done');
    await retry;

    await vi.waitFor(() => {
      expect(client.addImReaction).toHaveBeenLastCalledWith(
        'cid-1',
        'retry-message',
        '赞',
      );
    });
  });

  // 【補足】前回分の削除中に再試行が完了しても、終了リアクションは 1 回だけ付けること。
  it('adds one end reaction when a retry finishes during prior removal', async () => {
    const client = new FakeDwsClient();
    let finishRemoval!: () => void;
    client.removeImReaction.mockImplementationOnce(
      async () =>
        new Promise<void>((resolve) => {
          finishRemoval = resolve;
        }),
    );
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({ startReaction: '暗中观察', endReaction: '赞' }),
    );
    const prompt = bridge.prompt as ReturnType<typeof vi.fn>;
    prompt
      .mockRejectedValueOnce(new Error('first turn failed'))
      .mockRejectedValueOnce(new Error('retry failed'));
    const inbound = message(
      'user_im_message_receive_o2o_all',
      'retry-message',
      'do the task',
    );

    await expect(client.emit(1, inbound)).rejects.toThrow('first turn failed');
    await vi.waitFor(() => {
      expect(client.removeImReaction).toHaveBeenCalledWith(
        'cid-1',
        'retry-message',
        '暗中观察',
      );
    });

    await expect(client.emit(1, inbound)).rejects.toThrow('retry failed');
    finishRemoval();

    await vi.waitFor(() => {
      expect(client.addImReaction).toHaveBeenCalledTimes(2);
      expect(
        client.addImReaction.mock.calls.filter(
          ([, , reaction]) => reaction === '赞',
        ),
      ).toHaveLength(1);
    });
  });

  // 【補足】付与中の開始リアクションがあるときに同じメッセージを再試行したら、二重に付けず、それを再利用すること。
  it('reuses an in-flight start reaction when the same message is retried', async () => {
    const client = new FakeDwsClient();
    let finishStartReaction!: () => void;
    client.addImReaction.mockImplementationOnce(
      async () =>
        new Promise<void>((resolve) => {
          finishStartReaction = resolve;
        }),
    );
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({ startReaction: '暗中观察', endReaction: '赞' }),
    );
    let finishRetry!: (value: string) => void;
    const prompt = bridge.prompt as ReturnType<typeof vi.fn>;
    prompt
      .mockRejectedValueOnce(new Error('first turn failed'))
      .mockImplementationOnce(
        async () =>
          new Promise<string>((resolve) => {
            finishRetry = resolve;
          }),
      );
    const inbound = message(
      'user_im_message_receive_o2o_all',
      'retry-message',
      'do the task',
    );

    const firstFailure = expect(client.emit(1, inbound)).rejects.toThrow(
      'first turn failed',
    );
    await vi.waitFor(() => expect(client.addImReaction).toHaveBeenCalledOnce());
    await firstFailure;

    const retry = client.emit(1, inbound);
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
    finishStartReaction();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(client.addImReaction).toHaveBeenCalledOnce();
    expect(client.removeImReaction).not.toHaveBeenCalled();

    finishRetry('done');
    await retry;

    await vi.waitFor(() => {
      expect(client.removeImReaction).toHaveBeenCalledWith(
        'cid-1',
        'retry-message',
        '暗中观察',
      );
      expect(client.addImReaction).toHaveBeenLastCalledWith(
        'cid-1',
        'retry-message',
        '赞',
      );
    });
  });

  // 【補足】再試行時に前回の終了リアクションを削除できなくても、終了リアクションが 2 つにならないこと。
  it('keeps a single end reaction when the retry cannot remove the prior one', async () => {
    const client = new FakeDwsClient();
    client.removeImReaction.mockImplementation(
      async (
        _conversationId: unknown,
        _messageId: unknown,
        reaction: unknown,
      ) => {
        if (reaction === '赞') {
          throw new Error('transient removal failure');
        }
      },
    );
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({ startReaction: '暗中观察', endReaction: '赞' }),
    );
    const prompt = bridge.prompt as ReturnType<typeof vi.fn>;
    prompt
      .mockRejectedValueOnce(new Error('first turn failed'))
      .mockRejectedValueOnce(new Error('retry failed'));
    const inbound = message(
      'user_im_message_receive_o2o_all',
      'retry-message',
      'do the task',
    );

    await expect(client.emit(1, inbound)).rejects.toThrow('first turn failed');
    await vi.waitFor(() => {
      expect(client.addImReaction).toHaveBeenCalledWith(
        'cid-1',
        'retry-message',
        '赞',
      );
    });

    await expect(client.emit(1, inbound)).rejects.toThrow('retry failed');

    await vi.waitFor(() => {
      expect(client.removeImReaction).toHaveBeenCalledTimes(3);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(client.addImReaction).toHaveBeenCalledTimes(3);
    expect(
      client.addImReaction.mock.calls.filter(
        ([, , reaction]) => reaction === '赞',
      ),
    ).toHaveLength(1);
  });

  // 【補足】前回分の削除中に再試行のセッションが終了したら、古い完了処理（終了リアクション付与）は捨てること。
  it('drops the stale finish when the retry session dies during prior removal', async () => {
    const client = new FakeDwsClient();
    let finishRemoval!: () => void;
    client.removeImReaction.mockImplementationOnce(
      async () =>
        new Promise<void>((resolve) => {
          finishRemoval = resolve;
        }),
    );
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({ startReaction: '暗中观察', endReaction: '赞' }),
    );
    const prompt = bridge.prompt as ReturnType<typeof vi.fn>;
    prompt
      .mockRejectedValueOnce(new Error('first turn failed'))
      .mockImplementationOnce(async () => new Promise<string>(() => undefined));
    const inbound = message(
      'user_im_message_receive_o2o_all',
      'retry-message',
      'do the task',
    );

    const firstFailure = expect(client.emit(1, inbound)).rejects.toThrow(
      'first turn failed',
    );
    await vi.waitFor(() => expect(client.addImReaction).toHaveBeenCalledOnce());
    await firstFailure;
    await vi.waitFor(() =>
      expect(client.removeImReaction).toHaveBeenCalledOnce(),
    );

    void client.emit(1, inbound).catch(() => undefined);
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
    channel.onSessionDied('session-1');

    finishRemoval();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(client.addImReaction).toHaveBeenCalledOnce();
    expect(client.addImReaction).not.toHaveBeenCalledWith(
      'cid-1',
      'retry-message',
      '赞',
    );
  });

  // 【補足】失敗したメッセージを後片付けの完了後に再試行する場合、前回の終了リアクションを外してから開始リアクションを付けること。
  it('removes a stale end reaction when a failed message is retried after cleanup completes', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({ startReaction: '暗中观察', endReaction: '赞' }),
    );
    let finishRetry!: (value: string) => void;
    const prompt = bridge.prompt as ReturnType<typeof vi.fn>;
    prompt
      .mockRejectedValueOnce(new Error('first turn failed'))
      .mockImplementationOnce(
        async () =>
          new Promise<string>((resolve) => {
            finishRetry = resolve;
          }),
      );
    const inbound = message(
      'user_im_message_receive_o2o_all',
      'retry-message',
      'do the task',
    );

    await expect(client.emit(1, inbound)).rejects.toThrow('first turn failed');
    await vi.waitFor(() => {
      expect(client.removeImReaction).toHaveBeenCalledWith(
        'cid-1',
        'retry-message',
        '暗中观察',
      );
      expect(client.addImReaction).toHaveBeenLastCalledWith(
        'cid-1',
        'retry-message',
        '赞',
      );
    });

    const retry = client.emit(1, inbound);
    await vi.waitFor(() => {
      expect(client.removeImReaction).toHaveBeenCalledWith(
        'cid-1',
        'retry-message',
        '赞',
      );
      expect(client.addImReaction).toHaveBeenCalledTimes(3);
    });

    finishRetry('done');
    await retry;

    await vi.waitFor(() => {
      expect(client.addImReaction).toHaveBeenLastCalledWith(
        'cid-1',
        'retry-message',
        '赞',
      );
      expect(
        client.addImReaction.mock.calls.filter(
          ([, , reaction]) => reaction === '赞',
        ),
      ).toHaveLength(2);
    });
  });

  // 【補足】リアクションの切り替え途中で切断されたら、終了リアクションは付けないこと。
  it('does not add an end reaction when the channel disconnects mid transition', async () => {
    const client = new FakeDwsClient();
    let finishStartAdd!: () => void;
    client.addImReaction.mockImplementationOnce(
      async () =>
        new Promise<void>((resolve) => {
          finishStartAdd = resolve;
        }),
    );
    const { channel } = await readyPolicyChannel(
      client,
      makeConfig({ endReaction: '赞' }),
    );

    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'message-1', 'do the task'),
    );
    await vi.waitFor(() => expect(client.addImReaction).toHaveBeenCalledOnce());
    channel.disconnect();

    finishStartAdd();

    await vi.waitFor(() => {
      expect(client.removeImReaction).toHaveBeenCalledWith(
        'cid-1',
        'message-1',
        '🤔',
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(client.addImReaction).toHaveBeenCalledOnce();
    expect(client.addImReaction).not.toHaveBeenCalledWith(
      'cid-1',
      'message-1',
      '赞',
    );
  });

  // 【補足】切断して再接続した後に、前の接続の古い終了リアクションが付かないこと。
  it('does not apply a stale end reaction after a disconnect and reconnect', async () => {
    const client = new FakeDwsClient();
    let finishStartAdd!: () => void;
    client.addImReaction.mockImplementationOnce(
      async () =>
        new Promise<void>((resolve) => {
          finishStartAdd = resolve;
        }),
    );
    const { channel } = await readyPolicyChannel(
      client,
      makeConfig({ endReaction: '赞' }),
    );

    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'message-1', 'do the task'),
    );
    await vi.waitFor(() => expect(client.addImReaction).toHaveBeenCalledOnce());
    channel.disconnect();
    await channel.connect();

    finishStartAdd();

    await vi.waitFor(() => {
      expect(client.removeImReaction).toHaveBeenCalledWith(
        'cid-1',
        'message-1',
        '🤔',
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(client.addImReaction).toHaveBeenCalledOnce();
    expect(client.addImReaction).not.toHaveBeenCalledWith(
      'cid-1',
      'message-1',
      '赞',
    );
  });

  // 【補足】キューに積まれたリアクション操作が全部終わったら、その追跡情報をメモリから消すこと（メモリリーク防止）。
  it('drops reaction operation tracking once queued transitions settle', async () => {
    const client = new FakeDwsClient();
    let finishRemoval!: () => void;
    client.removeImReaction.mockImplementationOnce(
      async () =>
        new Promise<void>((resolve) => {
          finishRemoval = resolve;
        }),
    );
    let finishRetryStartAdd!: () => void;
    client.addImReaction
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(
        async () =>
          new Promise<void>((resolve) => {
            finishRetryStartAdd = resolve;
          }),
      );
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({ startReaction: '暗中观察', endReaction: '赞' }),
    );
    const operations = channel as unknown as {
      reactionOperations: Map<string, Promise<void>>;
    };
    const prompt = bridge.prompt as ReturnType<typeof vi.fn>;
    prompt
      .mockRejectedValueOnce(new Error('first turn failed'))
      .mockImplementationOnce(async () => new Promise<string>(() => undefined));
    const inbound = message(
      'user_im_message_receive_o2o_all',
      'retry-message',
      'do the task',
    );

    const firstFailure = expect(client.emit(1, inbound)).rejects.toThrow(
      'first turn failed',
    );
    await vi.waitFor(() => expect(client.addImReaction).toHaveBeenCalledOnce());
    await firstFailure;
    await vi.waitFor(() =>
      expect(client.removeImReaction).toHaveBeenCalledOnce(),
    );
    expect(operations.reactionOperations.size).toBe(1);

    void client.emit(1, inbound).catch(() => undefined);
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
    expect(operations.reactionOperations.size).toBe(1);

    finishRemoval();
    await vi.waitFor(() =>
      expect(client.addImReaction).toHaveBeenCalledTimes(2),
    );
    expect(operations.reactionOperations.size).toBe(1);

    finishRetryStartAdd();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(operations.reactionOperations.size).toBe(0);
  });

  // 【補足】終了リアクションを付けたメッセージのキーの記録は、再利用で「最近」に更新され、件数は 1,000 件に制限されること。
  it('refreshes and bounds remembered end reaction keys', async () => {
    const client = new FakeDwsClient();
    const { channel } = await readyPolicyChannel(client);
    const state = channel as unknown as {
      rememberEndReaction(key: string): void;
      endReactionKeys: Set<string>;
    };

    state.rememberEndReaction('recent');
    expect(state.endReactionKeys.has('recent')).toBe(true);
    expect(state.endReactionKeys.size).toBe(1);

    for (let index = 0; index < 999; index += 1) {
      state.rememberEndReaction(`filler-${index}`);
    }
    expect(state.endReactionKeys.size).toBe(1000);

    state.rememberEndReaction('recent');
    expect(state.endReactionKeys.size).toBe(1000);

    state.rememberEndReaction('latest');
    expect(state.endReactionKeys.size).toBe(1000);
    expect(state.endReactionKeys.has('filler-0')).toBe(false);
    expect(state.endReactionKeys.has('filler-1')).toBe(true);
    expect(state.endReactionKeys.has('recent')).toBe(true);
    expect(state.endReactionKeys.has('latest')).toBe(true);
  });

  // 【補足】ここからはペアリング（未承認の利用者に承認コードを送り、管理者が承認するまで処理しない仕組み）のテスト。
  // senderPolicy: 'pairing' では、未承認の送信者の個人チャットをエージェントに渡さず、承認コードを返信すること。
  it('applies sender pairing to ordinary direct messages', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({ senderPolicy: 'pairing' }),
    );

    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'pair-dm', 'please help'),
    );

    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(client.sendImMessage).toHaveBeenCalledWith(
      { kind: 'direct', openDingTalkId: 'open-alice' },
      expect.stringContaining('pairing code'),
      expect.any(String),
    );
  });

  // 【補足】承認待ちの同じ送信者から何度メッセージが来ても、承認コードの通知は 1 回だけであること（スパム防止）。
  it('notifies a pending direct-message pairing request only once', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({ senderPolicy: 'pairing' }),
    );

    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'automated-message',
        'Automated review completed. Do not reply.',
        { senderId: 'open-aoned', senderName: 'AoneD(Devix)' },
      ),
    );
    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'automated-response',
        'The account is not configured to interact with this bot.',
        { senderId: 'open-aoned', senderName: 'AoneD(Devix)' },
      ),
    );

    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(client.sendImMessage).toHaveBeenCalledOnce();
  });

  // 【補足】承認コードの送信に失敗した場合は、次のメッセージで通知を再試行すること。
  it('retries a pending direct-message pairing notification after delivery fails', async () => {
    const client = new FakeDwsClient();
    client.sendImMessage.mockRejectedValueOnce(
      new DwsCommandError('not sent', 'not_sent'),
    );
    await readyPolicyChannel(client, makeConfig({ senderPolicy: 'pairing' }));

    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'first-attempt', 'hello'),
    );
    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'retry-attempt',
        'hello again',
      ),
    );

    expect(client.sendImMessage).toHaveBeenCalledTimes(2);
  });

  // 【補足】送信結果が不明（届いたか分からない）で再試行する場合は同じ冪等キー（idempotency key）を使い、
  // 相手に重複して届かないようにすること。
  it('retries an ambiguous pairing delivery with the same idempotency key', async () => {
    const client = new FakeDwsClient();
    client.sendImMessage.mockRejectedValueOnce(
      new DwsCommandError('connection reset', 'unknown'),
    );
    await readyPolicyChannel(client, makeConfig({ senderPolicy: 'pairing' }));

    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'first-attempt', 'hello'),
    );
    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'ambiguous-response',
        'hello again',
      ),
    );

    expect(client.sendImMessage).toHaveBeenCalledTimes(2);
    expect(client.sendImMessage.mock.calls[0]?.[2]).toBe(
      client.sendImMessage.mock.calls[1]?.[2],
    );
  });

  // 【補足】別々の送信者からのペアリング要求には、それぞれ通知すること。
  it('notifies different pending direct-message pairing requests', async () => {
    const client = new FakeDwsClient();
    await readyPolicyChannel(client, makeConfig({ senderPolicy: 'pairing' }));

    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'alice-request', 'hello'),
    );
    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'bob-request', 'hello', {
        conversationId: 'cid-2',
        senderId: 'open-bob',
        senderName: 'Bob',
      }),
    );

    expect(client.sendImMessage).toHaveBeenCalledTimes(2);
  });

  // 【補足】承認待ちの件数上限に達して拒否された送信者への通知も、繰り返し送らず 1 回だけにすること。
  it('notifies a repeated pairing-cap rejection only once', async () => {
    const client = new FakeDwsClient();
    await readyPolicyChannel(client, makeConfig({ senderPolicy: 'pairing' }));

    for (let index = 0; index < 3; index++) {
      await client.emit(
        1,
        message(
          'user_im_message_receive_o2o_all',
          `pending-${index}`,
          'hello',
          {
            conversationId: `cid-pending-${index}`,
            senderId: `open-pending-${index}`,
          },
        ),
      );
    }
    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'capped-first', 'hello', {
        conversationId: 'cid-automated',
        senderId: 'open-automated',
      }),
    );
    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'capped-response',
        'This account cannot interact with the bot.',
        {
          conversationId: 'cid-automated',
          senderId: 'open-automated',
        },
      ),
    );

    const automatedNotifications = client.sendImMessage.mock.calls.filter(
      ([target]) =>
        target.kind === 'direct' && target.openDingTalkId === 'open-automated',
    );
    expect(automatedNotifications).toHaveLength(1);
  });

  // 【補足】自分が送った返信のエコー（自分の発言が購読に戻ってくるもの）は 1 回分だけ消費して無視し、
  // 同じ本文を他人が送った場合は通常どおり受け付けること。
  it('consumes a tracked echo and still accepts matching peer text', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'request', 'hello'),
    );
    await channel.sendMessage('cid-1', 'shared text');

    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'echo', 'shared text', {
        senderId: 'open-self',
      }),
    );
    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'peer', 'shared text', {
        senderId: 'open-bob',
      }),
    );

    expect(channel.inbound.map((item) => item.text)).toEqual([
      'hello',
      'shared text',
    ]);
  });

  // 【補足】繰り返し・遅れて届く自分のエコーは無視しつつ、他人の発言は飲み込まないこと。
  it('filters repeated and delayed self echoes without swallowing peer text', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeDwsClient();
      const channel = await readyChannel(client, makeConfig(), 'self-id-dws');
      await client.emit(
        1,
        message('user_im_message_receive_o2o_all', 'request', 'hello'),
      );
      await channel.sendMessage('cid-1', 'shared text');
      await channel.sendMessage('cid-1', 'shared text');

      await client.emit(
        1,
        message(
          'user_im_message_receive_o2o_all',
          'peer-first',
          'shared text',
          {
            senderId: 'open-bob',
            senderName: 'Bob',
          },
        ),
      );
      await client.emit(
        1,
        message(
          'user_im_message_receive_o2o_all',
          'self-echo-1',
          'shared text',
          {
            senderId: 'open-self',
          },
        ),
      );
      await vi.advanceTimersByTimeAsync(60_000);
      await client.emit(
        1,
        message(
          'user_im_message_receive_o2o_all',
          'self-echo-2',
          'shared text',
          {
            senderId: 'open-self',
          },
        ),
      );
      await channel.sendMessage('cid-1', 'follow up');

      expect(channel.inbound.map((item) => item.text)).toEqual([
        'hello',
        'shared text',
      ]);
      expect(client.sendImMessage.mock.calls[2]?.[0]).toEqual({
        kind: 'direct',
        openDingTalkId: 'open-bob',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】他人がボットの出力と同じ本文を送っても、エコー扱いで捨てないこと（送信者 ID で区別する）。
  it('does not suppress peer text matching bot output', async () => {
    const client = new FakeDwsClient();
    client.identity = {
      profile: 'corp-only',
      selfSenderIds: ['open-self'],
    };
    const channel = await readyChannel(
      client,
      makeConfig({
        dmPolicy: 'disabled',
        groups: { '*': { requireMention: false } },
      }),
    );
    await client.emit(
      1,
      message('user_im_message_receive_group_all', 'request', 'please help'),
    );
    await channel.sendMessage('cid-1', 'ok');

    await client.emit(
      1,
      message('user_im_message_receive_group_all', 'peer', 'ok', {
        senderId: 'open-bob',
      }),
    );

    expect(channel.inbound.map((item) => item.text)).toEqual([
      'please help',
      'ok',
    ]);
  });

  // 【補足】メンション必須の会話ではグループ全件購読から自分の返信のエコーが届かないので、そこへの送信をエコーとして追跡しないこと。
  // 追跡してしまうと、同じ本文を他人（Bob）がメンションで送ったときにエコーと誤認して捨ててしまう。
  it('does not track group replies when their conversation requires mentions', async () => {
    const client = new FakeDwsClient();
    client.identity = {
      profile: 'corp-only',
      selfSenderIds: ['open-self'],
    };
    const channel = await readyChannel(
      client,
      makeConfig({
        dmPolicy: 'disabled',
        groups: {
          '*': { requireMention: false },
          'cid-1': { requireMention: true },
        },
      }),
    );
    await client.emit(
      0,
      message('user_im_message_receive_at', 'request', 'hello'),
    );
    await channel.sendMessage('cid-1', 'shared text');

    await client.emit(
      0,
      message('user_im_message_receive_at', 'peer', 'shared text', {
        senderId: 'open-bob',
      }),
    );

    expect(channel.inbound.map((item) => item.text)).toEqual([
      'hello',
      'shared text',
    ]);
  });

  // 【補足】明示的にメンション不要としたグループの通常発言は、エージェントに渡されること。
  it('dispatches ambient messages from an explicit non-mention group', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({
        groupPolicy: 'allowlist',
        groups: { 'cid-1': { requireMention: false } },
      }),
    );

    await client.emit(
      1,
      message('user_im_message_receive_group', 'ambient', 'normal chat'),
    );

    expect(bridge.prompt).toHaveBeenCalledOnce();
    expect(bridge.prompt).toHaveBeenCalledWith(
      'session-1',
      expect.stringContaining('normal chat'),
      expect.any(Object),
    );
  });

  // 【補足】同じメッセージがグループ購読と @ 購読の両方から届いても 1 回だけ処理されること。
  it('deduplicates a message delivered by both group and @ streams', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({ groups: { 'cid-1': { requireMention: false } } }),
    );
    const event = message(
      'user_im_message_receive_group',
      'message-1',
      'please help',
    );

    await client.emit(1, event);
    await client.emit(0, { ...event, type: 'user_im_message_receive_at' });

    expect(channel.inbound).toHaveLength(1);
  });

  // 【補足】メンション必須の設定でグループ全件購読の写しが先に届いて対象外になっても、後から届く @ 購読の写しは処理されること。
  it('lets an @ copy through when an ambient wildcard stream arrives first', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({
        groups: {
          '*': { requireMention: false },
          'cid-1': { requireMention: true },
        },
      }),
    );
    const event = message(
      'user_im_message_receive_group_all',
      'message-1',
      'please help',
    );

    await client.emit(1, event);
    await client.emit(0, { ...event, type: 'user_im_message_receive_at' });

    expect(channel.inbound).toEqual([
      expect.objectContaining({ text: 'please help', isMentioned: true }),
    ]);
  });

  // 【補足】写しを対象外にするかの判定は、'*' ではなくそのグループ個別のメンション設定を使うこと。
  it('uses exact group mention settings when filtering ambient copies', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({
        groups: {
          '*': { requireMention: false },
          'cid-1': { dispatchMode: 'collect' },
        },
      }),
    );
    const event = message(
      'user_im_message_receive_group_all',
      'exact-group-message',
      'please help',
    );

    await client.emit(1, event);
    await client.emit(0, { ...event, type: 'user_im_message_receive_at' });

    expect(channel.inbound).toEqual([
      expect.objectContaining({
        messageId: 'exact-group-message',
        isMentioned: true,
      }),
    ]);
  });

  // 【補足】対象外になったグループ購読の写しの後片付けが、受け入れ済みの @ メッセージの保留を消してしまわないこと。
  it('does not let a filtered ambient copy erase an admitted @ message', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({
        groups: {
          '*': { requireMention: false },
          'cid-1': { requireMention: true },
        },
      }),
    );
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    channel.inboundHandler = async (envelope) => {
      await blocked;
      channel.inbound.push(envelope);
    };
    const mention = message(
      'user_im_message_receive_at',
      'shared-message',
      'please help',
    );
    const mentionDelivery = client.emit(0, mention);

    try {
      await vi.waitFor(() =>
        expect(channel.pendingMessageIds()).toEqual(['shared-message']),
      );
      await client.emit(1, {
        ...mention,
        type: 'user_im_message_receive_group_all',
      });
      expect(channel.pendingMessageIds()).toEqual(['shared-message']);
    } finally {
      release();
      await mentionDelivery;
    }

    expect(channel.inbound).toEqual([
      expect.objectContaining({ messageId: 'shared-message' }),
    ]);
  });

  // 【補足】グループの許可リストとグループ内メンバーの許可リストの両方を満たす場合だけ処理されること。
  it('requires both group and group member allowlists before dispatching', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({
        groupPolicy: 'allowlist',
        groups: {
          'cid-allowed': { senders: 'allowlist', allowedUsers: ['open-bob'] },
        },
        privatePolicy: 'disabled',
      }),
    );

    await client.emit(
      0,
      message('user_im_message_receive_at', 'denied-group', 'do not run', {
        senderId: 'open-bob',
        senderName: 'Bob',
      }),
    );
    await client.emit(
      0,
      message('user_im_message_receive_at', 'denied-sender', 'do not run', {
        conversationId: 'cid-allowed',
      }),
    );
    await client.emit(
      0,
      message('user_im_message_receive_at', 'allowed', 'please run', {
        conversationId: 'cid-allowed',
        senderId: 'open-bob',
        senderName: 'Bob',
      }),
    );

    expect(bridge.prompt).toHaveBeenCalledOnce();
    expect(bridge.prompt).toHaveBeenCalledWith(
      'session-1',
      expect.stringContaining('please run'),
      expect.any(Object),
    );
  });

  // 【補足】groupPolicy: 'pairing' で未承認のグループは処理せず、グループのペアリング（承認コード送信）を始めること。
  it('starts group pairing instead of dispatching an unapproved conversation', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({ groupPolicy: 'pairing' }),
    );

    await client.emit(
      0,
      message('user_im_message_receive_at', 'pair-group', 'please help'),
    );

    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(client.sendImMessage).toHaveBeenCalledWith(
      { kind: 'group', conversationId: 'cid-1' },
      expect.stringContaining('pairing code'),
      expect.any(String),
    );
  });

  // 【補足】グループ全件購読の写しが先に届いて捨てられても、@ イベントの方でペアリングを開始できること。
  it('lets an @ event create pairing when its ambient copy arrives first', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({
        groupPolicy: 'pairing',
        groups: { 'cid-1': { requireMention: false } },
      }),
    );
    const event = message(
      'user_im_message_receive_group',
      'pair-group',
      'please help',
    );

    await client.emit(1, event);
    await client.emit(0, { ...event, type: 'user_im_message_receive_at' });

    expect(bridge.prompt).not.toHaveBeenCalled();
    expect(client.sendImMessage).toHaveBeenCalledOnce();
    expect(client.sendImMessage).toHaveBeenCalledWith(
      { kind: 'group', conversationId: 'cid-1' },
      expect.stringContaining('pairing code'),
      expect.any(String),
    );
  });

  // 【補足】dmPolicy: 'disabled' なら個人チャットを処理しないこと。
  it('drops direct messages when direct-message access is disabled', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({
        dmPolicy: 'disabled',
      }),
    );

    expect(client.streams.map((stream) => stream.source)).toEqual([
      { kind: 'at' },
    ]);
    expect(bridge.prompt).not.toHaveBeenCalled();
  });

  // 【補足】文書コメントの通知にも送信者のアクセス制御が適用され、許可されていない送信者の依頼は処理されないこと。
  it('applies sender access policy to document mention notifications', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({
        groupPolicy: 'allowlist',
        groups: {},
        senderPolicy: 'allowlist',
        allowedUsers: ['open-bob'],
      }),
    );

    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'denied-document',
        documentMentionCard('doc-1', 'comment-1'),
      ),
    );
    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'allowed-document',
        documentMentionCard('doc-2', 'comment-2'),
        { senderId: 'open-bob', senderName: 'Bob' },
      ),
    );

    expect(bridge.prompt).toHaveBeenCalledOnce();
    expect(bridge.prompt).toHaveBeenCalledWith(
      'session-1',
      expect.stringContaining('reply with the document code'),
      expect.any(Object),
    );
  });

  // R2-4: `notificationKey` is (document, comment) with NO sender in it, so a
  // denied sender's mention used to consume the slot permanently -- every later
  // mention of the same comment, including one from an allowed reviewer, was
  // dropped silently and forever (the cursor persists across restarts). The
  // test above cannot catch this: its denied and allowed notifications sit on
  // DIFFERENT comments.
  // 日本語
  // R2-4: `notificationKey` は (文書, コメント) の組で、送信者を含んでいない。そのため拒否された送信者のメンションが
  // その枠を永久に使い切ってしまい、同じコメントへの後のメンションは、許可されたレビュアーのものも含めて黙って永遠に
  // 捨てられていた（カーソルは再起動をまたいで永続化される）。上のテストではこれを検出できない。拒否と許可の通知が
  // 「別々の」コメントにあるからだ。
  it('lets an allowed sender through after a denied one on the same comment', async () => {
    const client = new FakeDwsClient();
    const { bridge } = await readyPolicyChannel(
      client,
      makeConfig({
        groupPolicy: 'allowlist',
        groups: {},
        senderPolicy: 'allowlist',
        allowedUsers: ['open-bob'],
      }),
    );

    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'denied-document',
        documentMentionCard('doc-1', 'comment-1'),
      ),
    );
    expect(bridge.prompt).not.toHaveBeenCalled();

    // Bob IS allowlisted, and mentions the bot on the SAME comment thread --
    // the ordinary multi-reviewer document flow.
    // 日本語
    // Bob は許可リストに入っており、「同じ」コメントスレッドでボットをメンションする。複数レビュアーでの普通の文書の使い方。
    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'allowed-document',
        documentMentionCard('doc-1', 'comment-1'),
        { senderId: 'open-bob', senderName: 'Bob' },
      ),
    );

    expect(bridge.prompt).toHaveBeenCalledOnce();
  });

  // R6-2: the same slot, taken concurrently. The test above lets the denied
  // turn finish first; when it is still IN FLIGHT, the allowed sender joins
  // the awaiter instead, and a parked outcome there used to mark the allowed
  // sender's own message processed without ever running it. Replay re-drives
  // a parked entry only for its own (denied) sender, and history skips a
  // marked key forever -- so the allowed reviewer's request was answered by
  // nothing, with no log, permanently.
  // 日本語
  // R6-2: 同じ枠を「同時に」取り合うケース。上のテストは拒否されたターンを先に終わらせる。それがまだ「実行中」だと、
  // 許可された送信者はその待機に合流する。そこで結果が「保留」になると、許可された送信者自身のメッセージを、
  // 一度も実行しないまま処理済みとして記録していた。再処理は保留エントリをその（拒否された）送信者のためにしか動かさず、
  // 履歴は記録済みのキーを永久にスキップする。つまり許可されたレビュアーの依頼には、ログも無く永久に何も応答しなかった。
  it('lets an allowed sender through while a denied turn on the same comment is in flight', async () => {
    const client = new FakeDwsClient();
    let releaseDocument!: () => void;
    const documentRead = new Promise<void>((resolve) => {
      releaseDocument = resolve;
    });
    const readDocument = client.readDocument.getMockImplementation();
    client.readDocument.mockImplementation(async (documentId, signal) => {
      await documentRead;
      return readDocument!(documentId, signal);
    });
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({
        groupPolicy: 'allowlist',
        groups: {},
        senderPolicy: 'allowlist',
        allowedUsers: ['open-bob'],
      }),
    );

    const denied = client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'denied-document',
        documentMentionCard('doc-1', 'comment-1'),
      ),
    );
    // Bob mentions the bot on the same comment seconds later, while the first
    // turn is still reading the document -- the ordinary multi-reviewer flow.
    // 日本語
    // 最初のターンがまだ文書を読んでいる数秒後に、Bob が同じコメントでボットをメンションする（複数レビュアーでの普通の流れ）。
    const allowed = client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'allowed-document',
        documentMentionCard('doc-1', 'comment-1'),
        { senderId: 'open-bob', senderName: 'Bob' },
      ),
    );
    releaseDocument();
    await Promise.all([denied, allowed]);

    // Bob's mention was left for the next poll rather than served inline, so
    // history has to be able to reach it -- which it cannot once his message
    // key is marked.
    // 日本語
    // Bob のメンションはその場で処理されず次のポーリングに回されたので、履歴から拾える必要がある。
    // しかし彼のメッセージキーが処理済みとして記録されてしまうと、拾えなくなる。
    client.directMessages = [
      message(
        'user_im_message_receive_o2o_all',
        'allowed-document',
        documentMentionCard('doc-1', 'comment-1'),
        { senderId: 'open-bob', senderName: 'Bob' },
      ),
    ];
    await channel.poll();

    expect(bridge.prompt).toHaveBeenCalledWith(
      'session-1',
      expect.stringContaining('doc-1'),
      expect.any(Object),
    );
  });

  // 【補足】拒否されたターンの実行中に届いた許可済み送信者のメンションが、後のポーリングで処理されること。
  it('replays an allowed catch-up mention after a denied turn was in flight', async () => {
    const client = new FakeDwsClient();
    let releasePairing!: () => void;
    const pairing = new Promise<void>((resolve) => {
      releasePairing = resolve;
    });
    client.sendImMessage.mockImplementation(async () => {
      await pairing;
    });
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({
        senderPolicy: 'pairing',
        allowedUsers: ['open-bob'],
      }),
    );
    const catchUp = message(
      'user_im_message_receive_o2o_all',
      'allowed-catch-up',
      documentMentionCard('doc-1', 'comment-1'),
      {
        senderId: 'open-bob',
        senderName: 'Bob',
        eventTime: Date.now() - 100_000,
      },
    );

    await client.emit(1, catchUp);
    client.directMessages = [catchUp];
    const denied = client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'denied-live',
        documentMentionCard('doc-1', 'comment-1'),
      ),
    );
    await vi.waitFor(() => expect(client.sendImMessage).toHaveBeenCalledOnce());
    const catchUpPoll = channel.poll();
    await vi.waitFor(() =>
      expect(client.listDirectMessages).toHaveBeenCalled(),
    );
    releasePairing();
    await Promise.all([denied, catchUpPoll]);

    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledOnce());
    expect(channel.pendingDocumentNotifications()).not.toContainEqual(
      expect.objectContaining({ messageId: 'allowed-catch-up' }),
    );
    expect(channel.notificationWatermark()).toBeGreaterThan(
      catchUp.eventTime! + 5_000,
    );

    client.directMessages = [];
    await channel.poll();

    expect(bridge.prompt).toHaveBeenCalledOnce();
    expect(bridge.prompt).toHaveBeenCalledWith(
      'session-1',
      expect.stringContaining('doc-1'),
      expect.any(Object),
    );
  });

  // 【補足】ここからは失敗・再試行・永続化のテスト。処理に成功したメッセージは処理済みとして永続化され、
  // 再起動後に再送されても再処理しないこと。
  it('deduplicates a successful message across restarts', async () => {
    const client = new FakeDwsClient();
    const first = await readyChannel(client, makeConfig(), 'persistent-dws');
    const duplicate = message(
      'user_im_message_receive_at',
      'message-1',
      'please help',
    );

    await client.emit(0, duplicate);
    first.disconnect();

    const secondClient = new FakeDwsClient();
    const second = await readyChannel(
      secondClient,
      makeConfig(),
      'persistent-dws',
    );
    await secondClient.emit(0, duplicate);

    expect(first.inbound).toHaveLength(1);
    expect(second.inbound).toHaveLength(0);
  });

  // 【補足】処理に失敗したメッセージは処理済みにならないので、再配信されたときに再試行できること。
  it('allows a redelivered event to retry after inbound dispatch fails', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const event = message(
      'user_im_message_receive_at',
      'message-1',
      'please retry',
    );
    channel.inboundError = new Error('agent unavailable');

    await expect(client.emit(0, event)).rejects.toThrow('agent unavailable');
    channel.inboundError = undefined;
    await client.emit(0, event);

    expect(channel.inbound.map((item) => item.text)).toEqual(['please retry']);
  });

  // 【補足】同じメッセージが同時に重複して届いたら 1 つにまとめ、保留したメッセージの再試行も 1 回だけにすること。
  it('coalesces concurrent duplicates and retries the persisted message once', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const duplicate = message(
      'user_im_message_receive_at',
      'message-1',
      'please retry',
    );
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let attempts = 0;
    channel.inboundHandler = async (envelope) => {
      attempts += 1;
      if (attempts === 1) {
        await firstGate;
        throw new Error('agent unavailable');
      }
      channel.inbound.push(envelope);
    };

    const first = client.emit(0, duplicate).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(attempts).toBe(1));
    const second = client.emit(0, duplicate).then(
      () => undefined,
      (error: unknown) => error,
    );
    const third = client.emit(0, duplicate).then(
      () => undefined,
      (error: unknown) => error,
    );
    releaseFirst();

    const results = await Promise.all([first, second, third]);
    for (const result of results) {
      expect(result).toEqual(new Error('agent unavailable'));
    }
    expect(attempts).toBe(1);

    await channel.poll();
    await vi.waitFor(() => expect(attempts).toBe(2));
    expect(channel.inbound.map((item) => item.text)).toEqual(['please retry']);
  });

  // 【補足】保留メッセージの再試行は、次のポーリングが始まる前に 1 回分だけ消費されること。
  it('spends one pending retry before another poll starts', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    channel.seedPendingMessages(1);
    let pendingAttempts = 0;
    channel.inboundHandler = async (envelope) => {
      if (envelope.messageId === 'parked-0') {
        pendingAttempts += 1;
        throw new Error('agent unavailable');
      }
      channel.inbound.push(envelope);
    };

    await channel.poll();
    await vi.waitFor(() => expect(pendingAttempts).toBe(1));
    await vi.waitFor(() =>
      expect(
        channel.queuedMessage('conversation-capacity\0parked-0'),
      ).toBeUndefined(),
    );

    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'live-after-failed-replay',
        'new request',
        { conversationId: 'conversation-capacity' },
      ),
    );

    expect(pendingAttempts).toBe(1);
    expect(channel.inbound.map((item) => item.messageId)).toEqual([
      'live-after-failed-replay',
    ]);

    await channel.poll();
    await vi.waitFor(() => expect(pendingAttempts).toBe(2));
  });

  // 【補足】失敗したイベントを即座に自動で再実行しないこと（再試行はポーリング経由で行う）。
  it('does not automatically rerun an event after inbound dispatch fails', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeDwsClient();
      const channel = await readyChannel(client);
      const event = message(
        'user_im_message_receive_at',
        'message-1',
        'please retry automatically',
      );
      channel.inboundError = new Error('agent unavailable');

      await expect(client.emit(0, event)).rejects.toThrow('agent unavailable');
      channel.inboundError = undefined;
      await vi.advanceTimersByTimeAsync(10_000);

      expect(channel.inbound).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // R2-2: a message whose turn throws was never marked processed and never
  // advanced the watermark, so history polling re-ran it as a FULL agent turn
  // every poll — one model call per iteration, forever, with no cap and no
  // backoff — while the pinned watermark grew the query window without bound
  // and the throw starved every newer message behind it. Pending-document
  // replay already had this accounting; this path had none.
  // 日本語
  // R2-2: ターンが例外を投げるメッセージは、処理済みにもならず、ウォーターマークも進めなかった。そのため履歴ポーリングは
  // それを毎回エージェントのフルターンとして再実行していた（1 回ごとにモデル呼び出し 1 回、永遠に、上限もバックオフも無し）。
  // その間、固定されたウォーターマークで問い合わせの時間窓は際限なく広がり、例外がその後ろの新しいメッセージを全て締め出した。
  // 保留文書の再処理には既にこの回数管理があったが、この経路には無かった。
  it('drops a message whose turn keeps failing, and moves the watermark on', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    channel.inboundError = new DwsCommandError('comment rejected', 'not_sent');
    client.mentionedMessages = [
      message('user_im_message_receive_at', 'poison', '@QwenBot hi', {
        eventTime: Date.now(),
      }),
    ];

    // The poll swallows a failed turn into a log line, so the observable is
    // the re-run count: unbounded before (one full agent turn per poll, for
    // the life of the channel), capped at the budget now.
    // 日本語
    // ポーリングは失敗したターンをログ 1 行にして飲み込むので、観測できるのは再実行の回数。修正前は無制限
    // （チャネルが動いている間ずっとポーリングごとにフルターン 1 回）、今は予算で上限がある。
    for (let round = 0; round < 8; round += 1) {
      await expect(channel.poll()).resolves.toBeUndefined();
    }

    expect(channel.inboundAttempts).toBe(5);
    // And the watermark is free to move again, so the query window stops
    // growing and newer mentions are no longer starved behind this one.
    // 日本語
    // そしてウォーターマークは再び進めるようになるので、問い合わせの時間窓は広がらなくなり、新しいメンションもこの 1 件の後ろで締め出されなくなる。
    expect(channel.mentionWatermark()).toBeGreaterThan(0);
  });

  // 【補足】カーソル保存に失敗しても、グループの通常発言は（保留なしの）ベストエフォートで処理を試みること。
  it('best-effort dispatches ambient messages when cursor persistence fails', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({ groups: { '*': { requireMention: false } } }),
    );
    channel.inboundError = new Error('agent unavailable');
    channel.nextCursorSaveError = new Error('disk unavailable');
    const event = message(
      'user_im_message_receive_group_all',
      'ambient-save-failure',
      'please retry this group request',
      { conversationId: 'cid-group' },
    );

    await expect(client.emit(1, event)).rejects.toThrow('agent unavailable');
    expect(channel.inboundAttempts).toBe(1);
    expect(channel.pendingMessageIds()).toEqual(['ambient-save-failure']);
    expect(channel.inboundFailures()).toEqual([
      expect.objectContaining({ attempts: 1 }),
    ]);

    channel.inboundError = undefined;
    await channel.poll();
    expect(channel.inbound).toEqual([
      expect.objectContaining({ messageId: 'ambient-save-failure' }),
    ]);
  });

  // 【補足】停止中（drain 中）の購読から届いた通常発言は、保存に失敗してもメモリ上に保持して失わないこと。
  it('keeps a draining ambient message in memory when persistence fails', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({ groups: { '*': { requireMention: false } } }),
    );
    channel.seedPendingMessages(5_000);
    const event = message(
      'user_im_message_receive_group_all',
      'ambient-drain-save-failure',
      'please preserve this group request',
      { conversationId: 'cid-group' },
    );
    const delivery = client.emit(1, event);
    await vi.waitFor(() =>
      expect(channel.pendingMessageCapacityWaiterCount()).toBe(1),
    );
    channel.nextCursorSaveError = new Error('disk unavailable');
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    try {
      channel.disconnect();
      await expect(delivery).resolves.toBeUndefined();

      expect(channel.pendingMessageIds()).toContain(
        'ambient-drain-save-failure',
      );
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining(
          'could not persist a draining DWS message; keeping it in memory: disk unavailable',
        ),
      );
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】@メッセージの場合は、保存に失敗したら受け入れ自体を拒否すること（履歴から取り直せるため）。
  it('still rejects at-message admission when cursor persistence fails', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    channel.nextCursorSaveError = new Error('disk unavailable');

    await expect(
      client.emit(
        0,
        message(
          'user_im_message_receive_at',
          'at-save-failure',
          'please retry this mention',
        ),
      ),
    ).rejects.toThrow('disk unavailable');
    expect(channel.inboundAttempts).toBe(0);
    expect(channel.pendingMessageIds()).toEqual([]);
  });

  // 【補足】失敗した通常発言の保留も、保留キューの上限を超えないよう空きを待つこと。
  it('keeps failed ambient parking behind the pending-message cap', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({ groups: { '*': { requireMention: false } } }),
    );
    channel.seedPendingMessages(5_000);
    channel.inboundError = new Error('agent unavailable');
    const event = message(
      'user_im_message_receive_group_all',
      'ambient-at-capacity',
      'please retry this group request',
      { conversationId: 'cid-group' },
    );

    const delivery = client.emit(1, event);
    const failedDelivery =
      expect(delivery).rejects.toThrow('agent unavailable');
    await vi.waitFor(() =>
      expect(channel.pendingMessageCapacityWaiterCount()).toBe(1),
    );
    expect(channel.pendingMessageIds()).toHaveLength(5_000);
    expect(channel.pendingMessageIds()).not.toContain('ambient-at-capacity');

    channel.releasePendingMessage('conversation-capacity', 'parked-0');
    await failedDelivery;
    expect(channel.pendingMessageIds()).toHaveLength(5_000);
    expect(channel.pendingMessageIds()).toContain('ambient-at-capacity');
  });

  // 【補足】失敗した通常発言の保留は、切断をまたいでも保持されること。
  it('retains a failed ambient message across a disconnect', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({ groups: { '*': { requireMention: false } } }),
    );
    let rejectTurn!: (error: Error) => void;
    const turn = new Promise<void>((_resolve, reject) => {
      rejectTurn = reject;
    });
    channel.inboundHandler = async () => turn;
    const event = message(
      'user_im_message_receive_group_all',
      'ambient-disconnect',
      'please retry this group request',
      { conversationId: 'cid-group' },
    );

    const delivery = client.emit(1, event);
    await vi.waitFor(() => expect(channel.inboundAttempts).toBe(1));
    channel.disconnect();
    rejectTurn(new Error('agent unavailable'));
    await expect(delivery).rejects.toThrow('agent unavailable');
    expect(channel.pendingMessageIds()).toEqual(['ambient-disconnect']);

    channel.inboundHandler = async (envelope) => {
      channel.inbound.push(envelope);
    };
    await channel.connect();
    await channel.poll();
    expect(channel.inbound).toEqual([
      expect.objectContaining({ messageId: 'ambient-disconnect' }),
    ]);
  });

  // 【補足】失敗したメンションは保留に永続化され、再起動後の再処理で処理されて保留から消えること。
  it('round-trips a failed mention through persisted replay', async () => {
    const name = 'pending-mention-dws';
    const firstClient = new FakeDwsClient();
    const first = await readyChannel(firstClient, makeConfig(), name);
    first.inboundError = new Error('agent unavailable');
    const event = message(
      'user_im_message_receive_at',
      'mention-restart',
      '@QwenBot please retry this request',
    );

    await expect(firstClient.emit(0, event)).rejects.toThrow(
      'agent unavailable',
    );
    first.disconnect();

    const restarted = await readyChannel(
      new FakeDwsClient(),
      makeConfig(),
      name,
    );
    expect(restarted.pendingMessageIds()).toContain('mention-restart');
    await restarted.poll();
    await vi.waitFor(() =>
      expect(restarted.pendingMessageIds()).not.toContain('mention-restart'),
    );
    expect(restarted.inbound).toEqual([
      expect.objectContaining({ messageId: 'mention-restart' }),
    ]);
  });

  // 【補足】保留後にその送信者が自分の ID だと判明したら（自分の発言だった）、保留から削除して処理しないこと。
  it('removes a parked message after its sender becomes self', async () => {
    const config = makeConfig({
      groups: { '*': { requireMention: false } },
    });
    const name = 'late-self-pending-dws';
    const firstClient = new FakeDwsClient();
    firstClient.identity = {
      profile: 'corp:bot',
      selfSenderIds: ['open-self-current'],
    };
    const first = await readyChannel(firstClient, config, name);
    first.inboundError = new Error('agent unavailable');
    await expect(
      firstClient.emit(
        1,
        message(
          'user_im_message_receive_group_all',
          'late-self-pending',
          'own echo',
          { senderId: 'open-self-late' },
        ),
      ),
    ).rejects.toThrow('agent unavailable');
    first.disconnect();

    const secondClient = new FakeDwsClient();
    secondClient.identity = {
      profile: 'corp:bot',
      selfSenderIds: ['open-self-late'],
    };
    const second = await readyChannel(secondClient, config, name);
    expect(second.pendingMessageIds()).toContain('late-self-pending');

    await second.poll();

    expect(second.pendingMessageIds()).not.toContain('late-self-pending');
    expect(second.inbound).toEqual([]);
  });

  // 【補足】送信者が自分だと判明した対象外の保留を再処理するとき、グループ履歴にも記録しないこと。
  it('does not record a filtered replay after its sender becomes self', async () => {
    const name = 'late-self-filtered-history-dws';
    const firstClient = new FakeDwsClient();
    firstClient.identity = {
      profile: 'corp:bot',
      selfSenderIds: ['open-self-current'],
    };
    const first = await readyChannel(
      firstClient,
      makeConfig({ groups: { '*': { requireMention: false } } }),
      name,
    );
    first.inboundError = new Error('agent unavailable');
    await expect(
      firstClient.emit(
        1,
        message(
          'user_im_message_receive_group_all',
          'late-self-filtered-pending',
          'own echo',
          { senderId: 'open-self-late' },
        ),
      ),
    ).rejects.toThrow('agent unavailable');
    first.disconnect();

    const secondClient = new FakeDwsClient();
    secondClient.identity = {
      profile: 'corp:bot',
      selfSenderIds: ['open-self-late'],
    };
    const { channel: second, bridge } = await readyPolicyChannel(
      secondClient,
      makeConfig({ groupHistoryLimit: 5 }),
      name,
      { groupHistoryPath: join(qwenHome, 'group-history.json') },
    );

    await second.poll();
    await secondClient.emit(
      0,
      message(
        'user_im_message_receive_at',
        'mention-after-late-self',
        'what happened?',
      ),
    );

    expect(bridge.prompt).toHaveBeenCalledOnce();
    expect(bridge.prompt).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining('own echo'),
      expect.any(Object),
    );
  });

  // 【補足】保留キューの空き待ちで止まっていた通常発言は、切断時にも永続化されて失われないこと。
  it('retains a capacity-blocked ambient message across a disconnect', async () => {
    const name = 'pending-capacity-disconnect-dws';
    const config = makeConfig({
      groups: { '*': { requireMention: false } },
    });
    const client = new FakeDwsClient();
    const channel = await readyChannel(client, config, name);
    channel.seedPendingMessages(5_000);
    channel.inboundError = new Error('agent unavailable');
    const events = ['first', 'second', 'third'].map((suffix) =>
      message(
        'user_im_message_receive_group_all',
        `ambient-capacity-disconnect-${suffix}`,
        'please retry this group request',
        { conversationId: 'cid-group' },
      ),
    );

    const delivery = client.emitBurst(1, events);
    await vi.waitFor(() =>
      expect(channel.pendingMessageCapacityWaiterCount()).toBe(1),
    );

    // disconnect() releases the capacity waiters. Ambient group messages have
    // no history fallback, so admission must still persist the message.
    // 日本語
    // disconnect() は空き待ちの待機者を解放する。グループの通常発言には履歴による回収経路が無いので、受け入れ時にメッセージを永続化しなければならない。
    channel.disconnect();
    await channel.connect();
    await expect(delivery).resolves.toBeUndefined();
    expect(channel.inboundAttempts).toBe(0);
    expect(channel.pendingMessageIds()).toEqual([
      ...Array.from({ length: 5_000 }, (_unused, index) => `parked-${index}`),
      'ambient-capacity-disconnect-first',
      'ambient-capacity-disconnect-second',
      'ambient-capacity-disconnect-third',
    ]);

    channel.disconnect();
    const restarted = await readyChannel(new FakeDwsClient(), config, name);
    expect(restarted.pendingMessageIds()).toHaveLength(5_003);
    expect(restarted.pendingMessageIds()).toContain('parked-0');
    expect(restarted.pendingMessageIds().slice(-3)).toEqual([
      'ambient-capacity-disconnect-first',
      'ambient-capacity-disconnect-second',
      'ambient-capacity-disconnect-third',
    ]);
  });

  // 【補足】切断後に起動が完了した購読は、届いたメッセージを保存し切ってから停止すること。
  it('drains a subscription that finishes starting after disconnect', async () => {
    const config = makeConfig({
      groups: { '*': { requireMention: false } },
    });
    const client = new FakeDwsClient();
    const subscribeToIm = client.subscribeToIm.bind(client);
    let releaseFirstGroupSubscription!: () => void;
    const firstGroupSubscriptionReady = new Promise<void>((resolve) => {
      releaseFirstGroupSubscription = resolve;
    });
    let groupSubscriptionCalls = 0;
    let firstGroupSubscription: FakeSubscription | undefined;
    client.subscribeToIm = vi.fn(async (source, onMessage, onError) => {
      if (source.kind !== 'group-all') {
        return subscribeToIm(source, onMessage, onError);
      }
      groupSubscriptionCalls += 1;
      if (groupSubscriptionCalls !== 1) {
        return subscribeToIm(source, onMessage, onError);
      }
      const subscription = new FakeSubscription();
      firstGroupSubscription = subscription;
      client.streams.push({ source, onMessage, onError, subscription });
      await firstGroupSubscriptionReady;
      return subscription;
    });
    const channel = new TestableDwsChannel(
      'starting-subscription-drain-dws',
      config,
      makeBridge(),
      undefined,
      client,
    );
    channels.push(channel);

    const firstConnectResult = channel.connect().then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(groupSubscriptionCalls).toBe(1));
    channel.seedPendingMessages(5_000);
    const groupStreamIndex = client.streams.findIndex(
      ({ source }) => source.kind === 'group-all',
    );
    expect(groupStreamIndex).toBeGreaterThanOrEqual(0);
    let releaseSubscriptionDrain!: () => void;
    const subscriptionDrain = new Promise<void>((resolve) => {
      releaseSubscriptionDrain = resolve;
    });
    firstGroupSubscription!.track(subscriptionDrain);
    const events = ['first', 'second', 'third'].map((suffix) =>
      message(
        'user_im_message_receive_group_all',
        `starting-subscription-${suffix}`,
        'please preserve this group request',
        { conversationId: 'cid-group' },
      ),
    );
    const delivery = client.emitBurst(groupStreamIndex, events);
    await vi.waitFor(() =>
      expect(channel.pendingMessageCapacityWaiterCount()).toBe(1),
    );

    channel.disconnect();
    const reconnect = channel.connect();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(groupSubscriptionCalls).toBe(1);

    releaseFirstGroupSubscription();
    let reconnectSettled = false;
    const observedReconnect = reconnect.finally(() => {
      reconnectSettled = true;
    });
    await vi.waitFor(() =>
      expect(firstGroupSubscription?.stop).toHaveBeenCalledOnce(),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(reconnectSettled).toBe(false);
    expect(groupSubscriptionCalls).toBe(1);

    releaseSubscriptionDrain();
    await expect(firstConnectResult).resolves.toBeInstanceOf(Error);
    await expect(delivery).resolves.toBeUndefined();
    await observedReconnect;

    expect(firstGroupSubscription?.stop).toHaveBeenCalledOnce();
    expect(groupSubscriptionCalls).toBe(2);
    expect(channel.inboundAttempts).toBe(0);
    expect(channel.pendingMessageIds().slice(-3)).toEqual([
      'starting-subscription-first',
      'starting-subscription-second',
      'starting-subscription-third',
    ]);
  });

  // 【補足】失敗したグループの通常発言は、再起動後に保留から再処理されること。
  it('replays a failed ambient group message after restart', async () => {
    const config = makeConfig({ groups: { '*': { requireMention: false } } });
    const name = 'pending-ambient-group-dws';
    const firstClient = new FakeDwsClient();
    const first = await readyChannel(firstClient, config, name);
    first.inboundError = new Error('agent unavailable');
    const event = message(
      'user_im_message_receive_group_all',
      'ambient-retry',
      'please retry this group request',
      { conversationId: 'cid-group' },
    );

    await expect(firstClient.emit(1, event)).rejects.toThrow(
      'agent unavailable',
    );
    first.disconnect();

    const restartedClient = new FakeDwsClient();
    const restarted = await readyChannel(restartedClient, config, name);
    await restarted.poll();
    await restarted.poll();

    expect(restarted.inboundAttempts).toBe(1);
    expect(restarted.inbound).toEqual([
      expect.objectContaining({
        chatId: 'cid-group',
        messageId: 'ambient-retry',
      }),
    ]);
  });

  // 【補足】再処理時にグループがメンション必須に変わっていても、保留中の通常発言を消さずに残すこと。
  it('preserves a pending ambient message when replay now requires mention', async () => {
    const name = 'pending-filtered-group-history-dws';
    const firstClient = new FakeDwsClient();
    const first = await readyChannel(
      firstClient,
      makeConfig({ groups: { '*': { requireMention: false } } }),
      name,
    );
    first.inboundError = new Error('agent unavailable');

    await expect(
      firstClient.emit(
        1,
        message(
          'user_im_message_receive_group_all',
          'ambient-filtered-on-replay',
          'preserve this pending ambient message',
        ),
      ),
    ).rejects.toThrow('agent unavailable');
    first.disconnect();

    const restartedClient = new FakeDwsClient();
    const { channel: restarted, bridge } = await readyPolicyChannel(
      restartedClient,
      makeConfig({ groupHistoryLimit: 5 }),
      name,
      { groupHistoryPath: join(qwenHome, 'group-history.json') },
    );
    await restarted.poll();
    await restartedClient.emit(
      0,
      message(
        'user_im_message_receive_at',
        'mention-after-filtered-replay',
        'summarize the conversation',
      ),
    );

    expect(vi.mocked(bridge.prompt).mock.calls[0]?.[1]).toContain(
      'preserve this pending ambient message',
    );
  });

  // 【補足】失敗し続けるグループの通常発言は、再試行回数の上限で諦めること。
  it('caps retries for a persistently failing ambient group message', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({ groups: { '*': { requireMention: false } } }),
    );
    channel.inboundError = new Error('agent unavailable');
    const event = message(
      'user_im_message_receive_group_all',
      'ambient-poison',
      'this group request keeps failing',
      { conversationId: 'cid-group' },
    );

    await expect(client.emit(1, event)).rejects.toThrow('agent unavailable');
    for (let round = 0; round < 7; round += 1) {
      await channel.poll();
    }

    expect(channel.inboundAttempts).toBe(5);
  });

  // R12-1: keep a local redelivery path when a direct-message turn throws.
  // The event stream is at most once and remote history can be unavailable,
  // so one transient failure must not lose the message forever.
  // 日本語
  // R12-1: 個人チャットのターンが例外を投げても、ローカルな再配信経路を残しておく。イベントストリームは
  // 最大 1 回（at most once）の配信で、リモートの履歴も使えないことがあるため、一時的な失敗 1 回でメッセージを永久に失ってはいけない。
  // 【補足】失敗した個人チャットは次のポーリングで再処理されること。
  it('replays a failed direct message on the next poll', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    channel.inboundError = new Error('agent unavailable');
    const event = message(
      'user_im_message_receive_o2o_all',
      'direct-retry',
      'please retry this direct request',
    );

    await expect(client.emit(1, event)).rejects.toThrow('agent unavailable');
    channel.inboundError = undefined;
    await channel.poll();

    expect(channel.inboundAttempts).toBe(2);
    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'cid-1',
        messageId: 'direct-retry',
      }),
    ]);
  });

  // 【補足】失敗した個人チャットは、再起動後にも再処理されること。
  it('replays a failed direct message after restart', async () => {
    const config = makeConfig();
    const name = 'pending-direct-dws';
    const firstClient = new FakeDwsClient();
    const first = await readyChannel(firstClient, config, name);
    first.inboundError = new Error('agent unavailable');
    const event = message(
      'user_im_message_receive_o2o',
      'direct-restart-retry',
      'please retry this direct request after restart',
    );

    await expect(firstClient.emit(1, event)).rejects.toThrow(
      'agent unavailable',
    );
    first.disconnect();

    const restartedClient = new FakeDwsClient();
    const restarted = await readyChannel(restartedClient, config, name);
    await restarted.poll();

    expect(restarted.inboundAttempts).toBe(1);
    expect(restarted.inbound).toEqual([
      expect.objectContaining({
        chatId: 'cid-1',
        messageId: 'direct-restart-retry',
      }),
    ]);
  });

  // 【補足】失敗し続ける個人チャットは、再試行回数の上限で諦めること。
  it('caps retries for a persistently failing direct message', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    channel.inboundError = new Error('agent unavailable');
    const event = message(
      'user_im_message_receive_o2o_all',
      'direct-poison',
      'this direct request keeps failing',
    );

    await expect(client.emit(1, event)).rejects.toThrow('agent unavailable');
    for (let round = 0; round < 7; round += 1) {
      await channel.poll();
    }

    expect(channel.inboundAttempts).toBe(5);
  });

  // R1-1: `replayPendingMessages` already re-drives a parked direct message
  // every poll, so the history dispatch must skip it. Driving it from both
  // surfaces spent the shared retry budget twice per poll, dropping a message
  // after a transient outage barely longer than two poll intervals.
  // 日本語
  // R1-1: `replayPendingMessages` は保留中の個人チャットを毎回のポーリングで再処理するので、履歴側の処理はそれをスキップ
  // しなければならない。両方の経路から処理すると共有の再試行予算をポーリングごとに 2 回消費し、ポーリング間隔 2 回分を
  // 少し超えるだけの一時的な障害でメッセージを捨ててしまっていた。
  it('spends one retry per poll on a failed direct message also in history', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    channel.inboundError = new Error('agent unavailable');
    const event = message(
      'user_im_message_receive_o2o_all',
      'direct-history-retry',
      'please retry this direct request',
    );
    client.directMessages = [event];

    await expect(client.emit(1, event)).rejects.toThrow('agent unavailable');
    await channel.poll();
    await channel.poll();

    expect(channel.inboundAttempts).toBe(3);

    channel.inboundError = undefined;
    await channel.poll();

    expect(channel.inboundAttempts).toBe(4);
    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'cid-1',
        messageId: 'direct-history-retry',
      }),
    ]);
  });

  // 【補足】@メッセージでも、保留と履歴の両方にある場合に 1 回のポーリングで再試行を 1 回しか消費しないこと。
  it('spends one retry per poll on a failed @ message also in history', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    channel.inboundError = new Error('agent unavailable');
    const event = message(
      'user_im_message_receive_at',
      'mention-history-retry',
      '@QwenBot please retry this request',
    );
    client.mentionedMessages = [event];

    await expect(client.emit(0, event)).rejects.toThrow('agent unavailable');
    await channel.poll();
    await channel.poll();

    expect(channel.inboundAttempts).toBe(3);

    channel.inboundError = undefined;
    await channel.poll();

    expect(channel.inboundAttempts).toBe(4);
    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'cid-1',
        messageId: 'mention-history-retry',
      }),
    ]);
  });

  // R3-1: history dispatch skips messages that are ALREADY parked, but a
  // direct message whose live turn is still in flight passes the skip and
  // blocks in `dispatchImMessage`'s in-flight wait. When the live turn then
  // fails it parks the message and spends attempt 1 — parked ≠ processed, so
  // the waiting history dispatch must not start a second turn in the same
  // poll and spend attempt 2.
  // 日本語
  // R3-1: 履歴の処理は「既に」保留されたメッセージをスキップするが、ライブのターンがまだ実行中の個人チャットはその
  // スキップをすり抜け、`dispatchImMessage` の実行中待ちで止まる。その後ライブのターンが失敗すると、メッセージは保留されて
  // 試行 1 回目を消費する。保留 ≠ 処理済みなので、待っていた履歴側の処理が同じポーリングで 2 回目のターンを始めて
  // 試行 2 回目を消費してはいけない。
  it('spends one retry per poll when the live turn fails while history waits on it', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const event = message(
      'user_im_message_receive_o2o_all',
      'direct-inflight-retry',
      'please retry this direct request',
    );
    client.directMessages = [event];

    let turnEntered!: () => void;
    let failTurn!: () => void;
    const entered = new Promise<void>((resolve) => {
      turnEntered = resolve;
    });
    const failing = new Promise<void>((resolve) => {
      failTurn = resolve;
    });
    channel.inboundHandler = async () => {
      turnEntered();
      await failing;
      throw new Error('agent unavailable');
    };

    const liveTurn = client.emit(1, event).then(
      () => undefined,
      () => undefined,
    );
    await entered;
    const poll = channel.poll();
    // Let the poll's history dispatch reach the in-flight wait before the
    // live turn is allowed to fail.
    // 日本語
    // ライブのターンを失敗させる前に、ポーリングの履歴処理を実行中待ちまで進ませる。
    await new Promise((resolve) => setTimeout(resolve, 0));
    failTurn();
    await Promise.all([liveTurn, poll]);

    expect(channel.inboundAttempts).toBe(1);

    channel.inboundHandler = undefined;
    await channel.poll();

    expect(channel.inboundAttempts).toBe(2);
    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'cid-1',
        messageId: 'direct-inflight-retry',
      }),
    ]);
  });

  // The gated in-flight re-check rethrows instead of returning:
  // `replayPendingMessages` deletes the parked entry after any normal
  // return, so a redelivered duplicate whose turn fails while the replay
  // waits on it must not make the replay drop the parking.
  // 日本語
  // ゲートを通る実行中の再確認は、return せずに例外を投げ直す。`replayPendingMessages` は通常の return の後に保留エントリを
  // 削除するので、再処理が待っている間に再配信された重複のターンが失敗しても、再処理が保留を捨ててはいけない。
  it('keeps a parked message parked when its replay waits on a failed duplicate turn', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const event = message(
      'user_im_message_receive_o2o_all',
      'direct-parked-duplicate',
      'please retry this direct request',
    );
    channel.inboundError = new Error('agent unavailable');

    await expect(client.emit(1, event)).rejects.toThrow('agent unavailable');

    let releaseDuplicate!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseDuplicate = resolve;
    });
    channel.inboundHandler = async () => {
      await held;
      throw new Error('agent unavailable');
    };
    channel.inboundError = undefined;
    const duplicateTurn = client.emit(1, event).then(
      () => undefined,
      () => undefined,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const poll = channel.poll();
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseDuplicate();
    await Promise.all([duplicateTurn, poll]);

    // The duplicate turn spent attempt 2; the replay spent nothing and must
    // have kept the parked entry.
    // 日本語
    // 重複したターンが試行 2 回目を消費した。再処理側は何も消費せず、保留エントリを残しているはず。
    expect(channel.inboundAttempts).toBe(2);

    channel.inboundHandler = undefined;
    await channel.poll();

    expect(channel.inboundAttempts).toBe(3);
    expect(channel.inbound).toEqual([
      expect.objectContaining({
        chatId: 'cid-1',
        messageId: 'direct-parked-duplicate',
      }),
    ]);
  });

  // R4-1: the budget above was wired into the mention path only. A document
  // notification whose turn throws escaped `pollOnce`'s sorted loop, so
  // nothing was marked processed, the checkpoint and watermark never advanced,
  // and every 5s poll re-ran the same full agent turn — starving every newer
  // notification behind it, forever.
  // 日本語
  // R4-1: 上の予算はメンションの経路にしか組み込まれていなかった。ターンが例外を投げる文書通知は `pollOnce` の
  // ソート済みループから漏れ出し、何も処理済みにならず、チェックポイントもウォーターマークも進まず、5 秒ごとのポーリングで
  // 同じフルターンを再実行し続けた。その後ろの新しい通知は永遠に締め出された。
  it('drops a document notification whose turn keeps failing, and stops starving newer ones', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const now = Date.now();
    client.directMessages = [
      message(
        'user_im_message_receive_o2o_all',
        'poison-notification',
        documentMentionCard('doc-poison', 'a'.repeat(45)),
        { eventTime: now },
      ),
      message(
        'user_im_message_receive_o2o_all',
        'fresh-notification',
        documentMentionCard('doc-fresh', 'b'.repeat(45)),
        { eventTime: now + 1 },
      ),
    ];
    channel.inboundHandler = async (envelope) => {
      if (envelope.chatId === 'doc-poison')
        throw new Error('agent unavailable');
      channel.inbound.push(envelope);
    };

    for (let round = 0; round < 8; round += 1) {
      await expect(channel.poll()).resolves.toBeUndefined();
    }

    // Five turns for the poison notification, then one for the newer one that
    // it used to stand in front of. Unbounded before, and `doc-fresh` was
    // never reached at all.
    // 日本語
    // 問題の通知に 5 回のターン、その後に、以前はその後ろで塞がれていた新しい通知に 1 回。修正前は無制限で、`doc-fresh` には一度も到達しなかった。
    expect(channel.inboundAttempts).toBe(6);
    expect(channel.inbound.map((envelope) => envelope.chatId)).toEqual([
      'doc-fresh',
    ]);
  });

  // R6-3: exhausting that budget takes five polls -- about 25s of transient
  // model or bridge trouble -- and the drop closure marked the sender-agnostic
  // `notificationKey`. So one bad minute killed every FUTURE mention of that
  // comment from anyone: `processedMessages` is persisted, and
  // `processDocumentNotification` returns on it before doing anything else.
  // 日本語
  // R6-3: その予算を使い切るにはポーリング 5 回、つまりモデルやブリッジの一時的な障害が約 25 秒続けば足りる。そして破棄時の
  // 処理は送信者を含まない `notificationKey` を処理済みにしていた。そのため悪い 1 分間が、そのコメントへの「今後の」誰からの
  // メンションも全て潰していた。`processedMessages` は永続化され、`processDocumentNotification` は何よりも先にそれを見て return するからだ。
  it('lets a later mention of a dropped comment retry with a fresh budget', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const now = Date.now();
    const commentKey = 'c'.repeat(45);
    client.directMessages = [
      message(
        'user_im_message_receive_o2o_all',
        'outage-notification',
        documentMentionCard('doc-outage', commentKey),
        { eventTime: now },
      ),
    ];
    let bridgeIsDown = true;
    channel.inboundHandler = async (envelope) => {
      if (bridgeIsDown) throw new Error('agent unavailable');
      channel.inbound.push(envelope);
    };

    for (let round = 0; round < 6; round += 1) {
      await expect(channel.poll()).resolves.toBeUndefined();
    }
    expect(channel.inbound).toEqual([]);

    // The outage passes, and a different reviewer mentions the bot on the very
    // same comment. Nothing about the dropped message says anything about
    // this one.
    // 日本語
    // 障害が収まり、別のレビュアーがまさに同じコメントでボットをメンションする。破棄されたメッセージについての事情は、このメッセージには何の関係も無い。
    bridgeIsDown = false;
    client.directMessages = [
      message(
        'user_im_message_receive_o2o_all',
        'later-notification',
        documentMentionCard('doc-outage', commentKey),
        { eventTime: now + 1, senderId: 'open-bob', senderName: 'Bob' },
      ),
    ];

    await channel.poll();

    expect(channel.inbound).toEqual([
      expect.objectContaining({ chatId: 'doc-outage', senderId: 'open-bob' }),
    ]);
  });

  // 【補足】許可された送信者のターンが予算を使い切っても、同じコメントで保留されている別の送信者の通知は残ること。
  it('keeps another sender pending when an allowed turn exhausts its budget', async () => {
    const client = new FakeDwsClient();
    const config = makeConfig({
      senderPolicy: 'pairing',
      allowedUsers: ['open-bob'],
    });
    const name = 'sender-scoped-document-failure-dws';
    const { channel, bridge } = await readyPolicyChannel(client, config, name);
    vi.mocked(bridge.prompt).mockRejectedValue(new Error('agent unavailable'));
    const now = Date.now();
    const commentKey = 'd'.repeat(45);
    client.directMessages = [
      message(
        'user_im_message_receive_o2o_all',
        'alice-pending',
        documentMentionCard('doc-shared', commentKey),
        { eventTime: now - 1 },
      ),
      message(
        'user_im_message_receive_o2o_all',
        'bob-failing',
        documentMentionCard('doc-shared', commentKey),
        { eventTime: now, senderId: 'open-bob', senderName: 'Bob' },
      ),
    ];

    for (let round = 0; round < 6; round += 1) {
      await channel.poll();
      await vi.waitFor(() =>
        expect(bridge.prompt).toHaveBeenCalledTimes(Math.min(round + 1, 5)),
      );
      await vi.waitFor(() => expect(channel.queuedMessageCount()).toBe(0));
    }

    expect(bridge.prompt).toHaveBeenCalledTimes(5);
    expect(channel.pendingDocumentNotifications()).toEqual([
      expect.objectContaining({
        documentId: 'doc-shared',
        commentKey,
        senderId: 'open-alice',
      }),
    ]);

    const pairingText = client.sendImMessage.mock.calls[0]?.[1];
    const code = pairingText?.match(/pairing code is: ([A-Z0-9]+)/u)?.[1];
    expect(code).toBeDefined();
    expect(new PairingStore(name, config.cwd).approve(code!)).not.toBeNull();
    vi.mocked(bridge.prompt).mockResolvedValue('recovered');
    client.directMessages = [];

    await channel.poll();

    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(6));
    await vi.waitFor(() =>
      expect(channel.pendingDocumentNotifications()).toEqual([]),
    );
  });

  // R4-1: `pollTodos` remembers a fingerprint only on success, so a todo whose
  // turn keeps throwing was re-fetched and re-run as a full agent turn on
  // every poll, forever.
  // 日本語
  // R4-1: `pollTodos` は成功時にしか指紋を記録しないので、ターンが例外を投げ続ける ToDo は毎回のポーリングで
  // 取り直され、フルターンとして永遠に再実行されていた。
  it('drops a native todo whose turn keeps failing', async () => {
    const client = new FakeDwsClient();
    client.todoTasks = [todoTask('task-existing', 'Historical task')];
    const channel = await readyChannel(
      client,
      makeConfig({ watchTodos: true }),
    );
    await channel.poll();
    expect(channel.inboundAttempts).toBe(0);

    client.todoTasks = [
      ...client.todoTasks,
      todoTask('task-poison', 'Unrunnable task'),
    ];
    channel.inboundError = new Error('agent unavailable');

    for (let round = 0; round < 8; round += 1) {
      await expect(channel.poll()).resolves.toBeUndefined();
    }

    expect(channel.inboundAttempts).toBe(5);
  });

  // R13-2: the R4-1 budget above is for turns that keep throwing. A
  // `getTodoTask` fetch failure runs no agent turn, so charging the budget
  // for it permanently fingerprinted away a still-open todo after a mere
  // transient outage.
  // 日本語
  // R13-2: 上の R4-1 の予算は、例外を投げ続ける「ターン」のためのもの。`getTodoTask` の取得失敗ではエージェントの
  // ターンは走らないので、そこで予算を消費すると、一時的な障害だけで未完了の ToDo を指紋で永久に除外してしまっていた。
  it('processes a todo once its repeatedly failing detail fetch recovers', async () => {
    const client = new FakeDwsClient();
    client.todoTasks = [todoTask('task-existing', 'Historical task')];
    const channel = await readyChannel(
      client,
      makeConfig({ watchTodos: true }),
    );
    await channel.poll();

    client.todoTasks = [
      ...client.todoTasks,
      todoTask('task-flaky', 'Flaky task'),
    ];
    let fetchFailures = 0;
    client.getTodoTask.mockImplementation(async (taskId) => {
      const task = client.todoTasks.find((item) => item.taskId === taskId);
      if (!task) throw new Error(`Missing fake todo ${taskId}.`);
      if (taskId === 'task-flaky' && fetchFailures < 5) {
        fetchFailures += 1;
        throw new Error('transient dws failure');
      }
      return task;
    });

    for (let round = 0; round < 5; round += 1) {
      await expect(channel.poll()).resolves.toBeUndefined();
    }
    expect(fetchFailures).toBe(5);
    expect(channel.inboundAttempts).toBe(0);

    await channel.poll();

    expect(channel.inbound).toEqual([
      expect.objectContaining({ threadId: 'task-flaky' }),
    ]);
  });

  // 【補足】20,000 段の入れ子を持つ ToDo データ（指紋計算の再帰でスタックオーバーフローし得る）があっても、
  // そのタスクだけが失敗し、他のタスクの変更検出と処理は止まらないこと。
  it('does not let a deeply nested todo block later tasks', async () => {
    let nested: Record<string, unknown> = { value: 'leaf' };
    for (let depth = 0; depth < 20_000; depth += 1) {
      nested = { child: nested };
    }
    const client = new FakeDwsClient();
    client.todoTasks = [
      todoTask('task-deep', 'Deep task', { nested }),
      todoTask('task-healthy', 'Healthy task'),
    ];
    const channel = await readyChannel(
      client,
      makeConfig({ watchTodos: true }),
    );

    await channel.poll();
    client.todoTasks = [
      client.todoTasks[0]!,
      todoTask('task-healthy', 'Healthy task changed'),
    ];
    await channel.poll();
    await channel.poll();

    expect(channel.inbound).toEqual([
      expect.objectContaining({
        threadId: 'task-healthy',
        text: expect.stringContaining('Healthy task changed'),
      }),
    ]);
  });

  // 【補足】ここからは最終応答の送信と送信待ち（pendingImDeliveries）のテスト。個人チャットへの最終応答は、
  // 冪等キー付きの通常メッセージとして送ること。
  it('sends an idempotent ordinary message for a final direct response', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    await client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'message-1', 'hello'),
    );
    channel.responseMessageId = 'message-1';
    channel.responseSenderId = 'open-alice';

    await channel.respond('cid-1', 'final answer');
    const firstKey = client.sendImMessage.mock.calls[0]?.[2];
    await channel.respond('cid-1', 'final answer');

    expect(client.sendImMessage).toHaveBeenNthCalledWith(
      1,
      { kind: 'direct', openDingTalkId: 'open-alice' },
      'final answer',
      expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
    );
    expect(client.sendImMessage.mock.calls[1]?.[2]).toBe(firstKey);
    expect(client.replyToImMessage).not.toHaveBeenCalled();
  });

  // 【補足】グループへの最終応答は、元のメッセージを引用する返信として送ること（quoteGroupReply 有効時）。
  it('uses the originating message for a final group reply', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({ quoteGroupReply: true }),
    );
    await client.emit(
      0,
      message('user_im_message_receive_at', 'message-1', '@Qwen hello', {
        conversationId: 'group-1',
      }),
    );
    channel.responseMessageId = 'message-1';
    channel.responseSenderId = 'open-alice';

    await channel.respond('group-1', 'final answer');

    expect(client.replyToImMessage).toHaveBeenCalledWith(
      'group-1',
      'message-1',
      'open-alice',
      'final answer',
      expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
    );
    expect(client.sendImMessage).not.toHaveBeenCalled();
  });

  // 【補足】最終応答の送信がレート制限で失敗しても、エージェントのターンを再実行せず、送信だけを後で再試行すること。
  it('does not rerun an admitted IM turn when final reply delivery is rate-limited', async () => {
    vi.useFakeTimers();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
      const client = new FakeDwsClient();
      client.replyToImMessage
        .mockRejectedValueOnce(new DwsCommandError('rate limited', 'unknown'))
        .mockResolvedValue(undefined);
      const { channel, bridge } = await readyPolicyChannel(
        client,
        makeConfig({ quoteGroupReply: true }),
      );

      await expect(
        client.emit(
          0,
          message(
            'user_im_message_receive_at',
            'rate-limited-reply',
            'review this',
          ),
        ),
      ).resolves.toBeUndefined();

      expect(bridge.prompt).toHaveBeenCalledOnce();
      expect(client.replyToImMessage).toHaveBeenCalledOnce();
      const firstDelivery = client.replyToImMessage.mock.calls[0];

      vi.advanceTimersByTime(4_999);
      await channel.poll();
      expect(client.replyToImMessage).toHaveBeenCalledOnce();

      vi.advanceTimersByTime(1);
      await channel.poll();

      expect(bridge.prompt).toHaveBeenCalledOnce();
      expect(client.replyToImMessage).toHaveBeenCalledTimes(2);
      expect(client.replyToImMessage.mock.calls[1]).toEqual(firstDelivery);
      expect(
        stderr.mock.calls.some(([text]) =>
          String(text).includes(
            'retrying delivery only in 5000ms without rerunning the originating task',
          ),
        ),
      ).toBe(true);
    } finally {
      stderr.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】送信待ちの応答は永続化され、再起動後にターンを再実行せず送信だけを再開すること。
  it('resumes a completed IM reply delivery after restart without rerunning the turn', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
      const name = 'persisted-im-delivery-dws';
      const firstClient = new FakeDwsClient();
      firstClient.replyToImMessage.mockRejectedValueOnce(
        new DwsCommandError('rate limited', 'unknown'),
      );
      const first = await readyPolicyChannel(
        firstClient,
        makeConfig({ quoteGroupReply: true }),
        name,
      );

      await firstClient.emit(
        0,
        message('user_im_message_receive_at', 'persisted-reply', 'review this'),
      );
      expect(first.bridge.prompt).toHaveBeenCalledOnce();
      const firstDelivery = firstClient.replyToImMessage.mock.calls[0];
      first.channel.disconnect();

      vi.advanceTimersByTime(5_000);
      const restartedClient = new FakeDwsClient();
      const restarted = await readyPolicyChannel(
        restartedClient,
        makeConfig({ quoteGroupReply: true }),
        name,
      );
      await restarted.channel.poll();

      expect(restarted.bridge.prompt).not.toHaveBeenCalled();
      expect(restartedClient.replyToImMessage).toHaveBeenCalledOnce();
      expect(restartedClient.replyToImMessage.mock.calls[0]).toEqual(
        firstDelivery,
      );
      restarted.channel.disconnect();

      const finalClient = new FakeDwsClient();
      const final = await readyPolicyChannel(
        finalClient,
        makeConfig({ quoteGroupReply: true }),
        name,
      );
      await final.channel.poll();
      expect(final.bridge.prompt).not.toHaveBeenCalled();
      expect(finalClient.replyToImMessage).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】個人チャットへの応答の再送でも、ターンを再実行しないこと。
  it('retries a completed direct response without rerunning the turn', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
      const client = new FakeDwsClient();
      client.sendImMessage
        .mockRejectedValueOnce(new DwsCommandError('rate limited', 'unknown'))
        .mockResolvedValue(undefined);
      const { channel, bridge } = await readyPolicyChannel(client);

      await client.emit(
        1,
        message(
          'user_im_message_receive_o2o_all',
          'rate-limited-direct',
          'review this',
        ),
      );
      expect(bridge.prompt).toHaveBeenCalledOnce();
      const firstDelivery = client.sendImMessage.mock.calls[0];

      vi.advanceTimersByTime(5_000);
      await channel.poll();

      expect(bridge.prompt).toHaveBeenCalledOnce();
      expect(client.sendImMessage).toHaveBeenCalledTimes(2);
      expect(client.sendImMessage.mock.calls[1]).toEqual(firstDelivery);
      expect(client.replyToImMessage).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】個人宛ての送信先が、再起動をまたいで送信待ちレコードに保持されること。
  it('round-trips a completed direct response target across restart', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
      const name = 'persisted-direct-delivery-dws';
      const firstClient = new FakeDwsClient();
      firstClient.sendImMessage.mockRejectedValueOnce(
        new DwsCommandError('rate limited', 'unknown'),
      );
      const first = await readyPolicyChannel(firstClient, makeConfig(), name);

      await firstClient.emit(
        1,
        message(
          'user_im_message_receive_o2o_all',
          'persisted-direct-reply',
          'review this',
        ),
      );
      first.channel.disconnect();

      vi.advanceTimersByTime(5_000);
      const restartedClient = new FakeDwsClient();
      const restarted = await readyPolicyChannel(
        restartedClient,
        makeConfig(),
        name,
      );
      await restarted.channel.poll();

      expect(restartedClient.sendImMessage).toHaveBeenCalledWith(
        { kind: 'direct', openDingTalkId: 'open-alice' },
        'response',
        expect.any(String),
      );
      expect(restartedClient.replyToImMessage).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】送信前のカーソル保存（チェックポイント）に失敗しても、送信自体は行うこと。
  it('keeps delivering when the pre-send cursor checkpoint fails', async () => {
    const client = new FakeDwsClient();
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({ quoteGroupReply: true }),
    );
    channel.failNextImDeliverySave = true;

    await client.emit(
      0,
      message(
        'user_im_message_receive_at',
        'checkpoint-failure',
        'review this',
      ),
    );

    expect(bridge.prompt).toHaveBeenCalledOnce();
    expect(client.replyToImMessage).toHaveBeenCalledOnce();
  });

  // 【補足】完了した応答は、最初の送信が終わる前に送信待ちとして永続化されること（送信中にプロセスが落ちても再送できる）。
  it('persists a completed response before its first delivery finishes', async () => {
    const name = 'durable-before-send-dws';
    const client = new FakeDwsClient();
    let releaseDelivery!: () => void;
    client.replyToImMessage.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseDelivery = resolve;
        }),
    );
    await readyPolicyChannel(
      client,
      makeConfig({ quoteGroupReply: true }),
      name,
    );

    await client.emit(
      0,
      message('user_im_message_receive_at', 'durable-reply', 'review this'),
    );
    const reloaded = await readyPolicyChannel(
      new FakeDwsClient(),
      makeConfig({ quoteGroupReply: true }),
      name,
    );

    expect(reloaded.channel.pendingImDeliveries()).toEqual([
      expect.objectContaining({ messageId: 'durable-reply' }),
    ]);
    releaseDelivery();
  });

  // 【補足】送信待ちの間に送信者の承認が取り消されたら、その応答は送らずに破棄すること（送信時点で権限を再確認する）。
  it('drops a queued response when its sender is revoked', async () => {
    vi.useFakeTimers();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
      const name = 'revoked-im-delivery-dws';
      const firstClient = new FakeDwsClient();
      firstClient.replyToImMessage.mockRejectedValueOnce(
        new DwsCommandError('rate limited', 'unknown'),
      );
      const first = await readyPolicyChannel(
        firstClient,
        makeConfig({
          quoteGroupReply: true,
          groups: {
            '*': { senders: 'allowlist', allowedUsers: ['open-alice'] },
          },
        }),
        name,
      );
      await firstClient.emit(
        0,
        message('user_im_message_receive_at', 'revoked-reply', 'review this'),
      );
      expect(first.channel.pendingImDeliveries()).toHaveLength(1);
      first.channel.disconnect();

      vi.advanceTimersByTime(5_000);
      const restartedClient = new FakeDwsClient();
      const restarted = await readyPolicyChannel(
        restartedClient,
        makeConfig({
          quoteGroupReply: true,
          groups: { '*': { senders: 'allowlist', allowedUsers: [] } },
        }),
        name,
      );
      expect(restarted.channel.pendingImDeliveries()).toHaveLength(1);
      stderr.mockClear();
      await restarted.channel.poll();

      expect(restartedClient.replyToImMessage).not.toHaveBeenCalled();
      expect(restarted.channel.pendingImDeliveries()).toEqual([]);
      expect(
        stderr.mock.calls.some(([text]) =>
          String(text).includes(
            'definitive authorization denial: conversationId=cid-1 messageId=revoked-reply',
          ),
        ),
      ).toBe(true);

      restarted.channel.disconnect();
      const final = await readyPolicyChannel(
        new FakeDwsClient(),
        makeConfig({
          quoteGroupReply: true,
          groups: { '*': { senders: 'allowlist', allowedUsers: [] } },
        }),
        name,
      );
      expect(final.channel.pendingImDeliveries()).toEqual([]);
    } finally {
      stderr.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】ペアリングで承認されたグループでは処理されるが、それによって個人チャットの権限（senderPolicy の許可リスト）が
  // 広がるわけではないこと。グループの応答は送信待ちにならずに送られる。
  it('keeps private permissions independent of approved paired groups', async () => {
    const name = 'paired-group-delivery-dws';
    const config = makeConfig({
      quoteGroupReply: true,
      groupPolicy: 'pairing',
      senderPolicy: 'allowlist',
      allowedUsers: [],
    });
    const client = new FakeDwsClient();
    const { channel, bridge } = await readyPolicyChannel(client, config, name);

    await client.emit(
      0,
      message('user_im_message_receive_at', 'pair-group', 'pair this group'),
    );
    const code = client.sendImMessage.mock.calls[0]?.[1]?.match(
      /pairing code is: ([A-Z0-9]+)/u,
    )?.[1];
    expect(code).toBeDefined();
    expect(new PairingStore(name, config.cwd).approve(code!)).not.toBeNull();
    client.sendImMessage.mockClear();

    await client.emit(
      0,
      message('user_im_message_receive_at', 'paired-reply', 'review this'),
    );

    expect(bridge.prompt).toHaveBeenCalledOnce();
    expect(client.replyToImMessage).toHaveBeenCalledOnce();
    expect(client.sendImMessage).not.toHaveBeenCalled();
    expect(channel.pendingImDeliveries()).toEqual([]);
  });

  // 【補足】ターン成功後に、応答種別（個人かグループか）のメモリ上の記録を片付けること。
  it('cleans up response-kind state after a successful inbound turn', async () => {
    const client = new FakeDwsClient();
    const { channel, bridge } = await readyPolicyChannel(client);
    vi.mocked(bridge.prompt).mockImplementation(async () => {
      expect(channel.hasImResponseKind('cid-1', 'response-kind-success')).toBe(
        true,
      );
      return 'response';
    });

    await client.emit(
      0,
      message('user_im_message_receive_at', 'response-kind-success', 'review'),
    );

    expect(channel.imResponseKindCount()).toBe(0);
  });

  // 【補足】最後の再試行も失敗して飲み込まれた場合も、応答種別の記録を片付けること。
  it('cleans up response-kind state when the final failed turn is swallowed', async () => {
    const client = new FakeDwsClient();
    const { channel, bridge } = await readyPolicyChannel(client);
    vi.mocked(bridge.prompt).mockImplementation(async () => {
      expect(channel.hasImResponseKind('cid-1', 'response-kind-failure')).toBe(
        true,
      );
      throw new Error('agent unavailable');
    });
    const event = message(
      'user_im_message_receive_at',
      'response-kind-failure',
      'review',
    );

    for (let attempt = 0; attempt < 4; attempt += 1) {
      await expect(client.emit(0, event)).rejects.toThrow('agent unavailable');
    }
    await expect(client.emit(0, event)).resolves.toBeUndefined();

    expect(bridge.prompt).toHaveBeenCalledTimes(5);
    expect(channel.imResponseKindCount()).toBe(0);
  });

  // 【補足】送信時の権限確認でペアリングの承認情報が一時的に読めなかった場合は、応答を破棄せず送信を延期すること。
  it('defers a pairing-backed authorization miss until approval is readable again', async () => {
    vi.useFakeTimers();
    const approval = vi.spyOn(PairingStore.prototype, 'isGroupApproved');
    try {
      vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
      const name = 'transient-group-approval-dws';
      const config = makeConfig({
        quoteGroupReply: true,
        groupPolicy: 'pairing',
      });
      const client = new FakeDwsClient();
      const { channel, bridge } = await readyPolicyChannel(
        client,
        config,
        name,
      );
      await client.emit(
        0,
        message('user_im_message_receive_at', 'pair-group', 'pair this group'),
      );
      const code = client.sendImMessage.mock.calls[0]?.[1]?.match(
        /pairing code is: ([A-Z0-9]+)/u,
      )?.[1];
      expect(code).toBeDefined();
      expect(new PairingStore(name, config.cwd).approve(code!)).not.toBeNull();
      client.sendImMessage.mockClear();
      client.replyToImMessage.mockRejectedValueOnce(
        new DwsCommandError('rate limited', 'unknown'),
      );
      await client.emit(
        0,
        message('user_im_message_receive_at', 'transient-reply', 'review this'),
      );
      expect(bridge.prompt).toHaveBeenCalledOnce();
      expect(channel.pendingImDeliveries()).toHaveLength(1);

      approval.mockReturnValue(false);
      for (let deferral = 1; deferral <= 17; deferral += 1) {
        const [delivery] = channel.pendingImDeliveries() as Array<{
          attempts: number;
          localDeferrals?: number;
          nextRetryAt: number;
        }>;
        vi.setSystemTime(delivery!.nextRetryAt);
        await channel.poll();
        expect(channel.pendingImDeliveries()).toEqual([
          expect.objectContaining({
            attempts: 1,
            localDeferrals: deferral,
          }),
        ]);
      }
      expect(client.replyToImMessage).toHaveBeenCalledOnce();
      expect(channel.pendingImDeliveries()).toHaveLength(1);

      approval.mockReturnValue(true);
      const retryAt = (
        channel.pendingImDeliveries()[0] as { nextRetryAt: number }
      ).nextRetryAt;
      vi.setSystemTime(retryAt);
      await channel.poll();
      expect(client.replyToImMessage).toHaveBeenCalledTimes(2);
      expect(channel.pendingImDeliveries()).toEqual([]);
    } finally {
      approval.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】ローカル要因（権限情報が読めない等）による送信延期の回数は、送信試行の回数とは別に上限管理されること。
  it('bounds local IM delivery deferrals separately from delivery attempts', async () => {
    vi.useFakeTimers();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const approval = vi.spyOn(PairingStore.prototype, 'isGroupApproved');
    try {
      vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
      const name = 'bounded-group-approval-deferral-dws';
      const config = makeConfig({
        quoteGroupReply: true,
        groupPolicy: 'pairing',
      });
      const client = new FakeDwsClient();
      const { channel } = await readyPolicyChannel(client, config, name);
      await client.emit(
        0,
        message('user_im_message_receive_at', 'pair-group', 'pair this group'),
      );
      const code = client.sendImMessage.mock.calls[0]?.[1]?.match(
        /pairing code is: ([A-Z0-9]+)/u,
      )?.[1];
      expect(code).toBeDefined();
      expect(new PairingStore(name, config.cwd).approve(code!)).not.toBeNull();
      client.sendImMessage.mockClear();
      client.replyToImMessage.mockRejectedValueOnce(
        new DwsCommandError('rate limited', 'unknown'),
      );
      await client.emit(
        0,
        message('user_im_message_receive_at', 'bounded-reply', 'review this'),
      );

      approval.mockReturnValue(false);
      for (let deferral = 1; deferral <= 32; deferral += 1) {
        const [delivery] = channel.pendingImDeliveries() as Array<{
          nextRetryAt: number;
        }>;
        vi.setSystemTime(delivery!.nextRetryAt);
        await channel.poll();
      }

      expect(client.replyToImMessage).toHaveBeenCalledOnce();
      expect(channel.pendingImDeliveries()).toEqual([]);
      expect(
        stderr.mock.calls.some(([text]) =>
          String(text).includes(
            'after 32 consecutive local deferrals without reaching transport',
          ),
        ),
      ).toBe(true);
    } finally {
      approval.mockRestore();
      stderr.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】切断による送信延期は永続化されるが、送信試行の回数は消費しないこと。
  it('persists disconnected delivery deferrals without spending delivery attempts', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
      const name = 'disconnected-im-delivery-deferral-dws';
      const client = new FakeDwsClient();
      client.replyToImMessage.mockRejectedValueOnce(
        new DwsCommandError('rate limited', 'unknown'),
      );
      const first = await readyPolicyChannel(
        client,
        makeConfig({ quoteGroupReply: true }),
        name,
      );
      await client.emit(
        0,
        message('user_im_message_receive_at', 'disconnected-reply', 'review'),
      );
      first.channel.disconnect();

      for (let deferral = 1; deferral <= 17; deferral += 1) {
        const [delivery] = first.channel.pendingImDeliveries() as Array<{
          attempts: number;
          localDeferrals?: number;
          nextRetryAt: number;
        }>;
        vi.setSystemTime(delivery!.nextRetryAt);
        await (
          first.channel as unknown as {
            attemptImDelivery(delivery: unknown): Promise<void>;
          }
        ).attemptImDelivery(delivery);
        expect(first.channel.pendingImDeliveries()).toEqual([
          expect.objectContaining({
            attempts: 1,
            localDeferrals: deferral,
          }),
        ]);
      }
      expect(client.replyToImMessage).toHaveBeenCalledOnce();

      const restartedClient = new FakeDwsClient();
      restartedClient.replyToImMessage.mockRejectedValueOnce(
        new DwsCommandError('rate limited again', 'unknown'),
      );
      const restarted = await readyPolicyChannel(
        restartedClient,
        makeConfig({ quoteGroupReply: true }),
        name,
      );
      const [persisted] = restarted.channel.pendingImDeliveries() as Array<{
        nextRetryAt: number;
      }>;
      vi.setSystemTime(persisted!.nextRetryAt);
      await restarted.channel.poll();
      expect(restarted.channel.pendingImDeliveries()).toEqual([
        expect.objectContaining({ attempts: 2, localDeferrals: 0 }),
      ]);

      const [retry] = restarted.channel.pendingImDeliveries() as Array<{
        nextRetryAt: number;
      }>;
      vi.setSystemTime(retry!.nextRetryAt);
      await restarted.channel.poll();
      expect(restartedClient.replyToImMessage).toHaveBeenCalledTimes(2);
      expect(restarted.channel.pendingImDeliveries()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ペアリング済み送信者の承認情報が読めないときも、応答を捨てずに延期すること。
  it('defers an unreadable paired-sender approval instead of dropping its reply', async () => {
    vi.useFakeTimers();
    const approval = vi.spyOn(PairingStore.prototype, 'isApproved');
    try {
      vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
      const name = 'transient-sender-approval-dws';
      const config = makeConfig({ senderPolicy: 'pairing' });
      const client = new FakeDwsClient();
      const { channel, bridge } = await readyPolicyChannel(
        client,
        config,
        name,
      );
      await client.emit(
        1,
        message('user_im_message_receive_o2o_all', 'pair-user', 'pair me'),
      );
      const code = client.sendImMessage.mock.calls[0]?.[1]?.match(
        /pairing code is: ([A-Z0-9]+)/u,
      )?.[1];
      expect(code).toBeDefined();
      expect(new PairingStore(name, config.cwd).approve(code!)).not.toBeNull();
      client.sendImMessage.mockClear();
      client.sendImMessage.mockRejectedValueOnce(
        new DwsCommandError('rate limited', 'unknown'),
      );
      await client.emit(
        1,
        message(
          'user_im_message_receive_o2o_all',
          'transient-sender-reply',
          'review this',
        ),
      );
      expect(bridge.prompt).toHaveBeenCalledOnce();
      expect(channel.pendingImDeliveries()).toHaveLength(1);

      approval.mockReturnValueOnce(false).mockReturnValue(true);
      vi.advanceTimersByTime(5_000);
      await channel.poll();
      expect(client.sendImMessage).toHaveBeenCalledOnce();
      expect(channel.pendingImDeliveries()).toHaveLength(1);

      const retryAt = (
        channel.pendingImDeliveries()[0] as { nextRetryAt: number }
      ).nextRetryAt;
      vi.setSystemTime(retryAt);
      await channel.poll();
      expect(client.sendImMessage).toHaveBeenCalledTimes(2);
      expect(channel.pendingImDeliveries()).toEqual([]);
    } finally {
      approval.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】ターン中にメモリ上の送信先キャッシュから会話が追い出されても、「個人チャットだった」ことが永続化されており、
  // グループ扱いの引用返信にならず個人宛てに送られること。
  it('persists direct conversation kind when its cached target is evicted mid-turn', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
      const name = 'evicted-direct-target-delivery-dws';
      const client = new FakeDwsClient();
      client.sendImMessage.mockRejectedValueOnce(
        new DwsCommandError('rate limited', 'unknown'),
      );
      const { channel, bridge } = await readyPolicyChannel(
        client,
        makeConfig(),
        name,
      );
      vi.mocked(bridge.prompt).mockImplementation(async () => {
        channel.forgetImTarget('cid-1');
        return 'response';
      });

      await client.emit(
        1,
        message(
          'user_im_message_receive_o2o_all',
          'evicted-direct-target',
          'review this',
        ),
      );

      expect(client.sendImMessage).toHaveBeenCalledWith(
        { kind: 'direct', openDingTalkId: 'open-alice' },
        'response',
        expect.any(String),
      );
      expect(client.replyToImMessage).not.toHaveBeenCalled();
      expect(channel.pendingImDeliveries()).toEqual([
        expect.objectContaining({
          messageId: 'evicted-direct-target',
          isGroup: false,
          quoteReply: false,
          directTarget: { kind: 'direct', openDingTalkId: 'open-alice' },
        }),
      ]);
      channel.disconnect();

      vi.advanceTimersByTime(5_000);
      const restartedClient = new FakeDwsClient();
      const restarted = await readyPolicyChannel(
        restartedClient,
        makeConfig({ dmPolicy: 'disabled' }),
        name,
      );
      await restarted.channel.poll();

      expect(restartedClient.replyToImMessage).not.toHaveBeenCalled();
      expect(restartedClient.sendImMessage).not.toHaveBeenCalled();
      expect(restarted.channel.pendingImDeliveries()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】collect モードでまとめて処理した個人チャットの応答も、送信先キャッシュが消えても個人宛てのままであること。
  it('keeps a collected direct reply private when its cached target is evicted', async () => {
    const client = new FakeDwsClient();
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({ dispatchMode: 'collect' }),
      'evicted-collected-direct-dws',
    );
    let releaseFirst!: (value: string) => void;
    const firstPrompt = new Promise<string>((resolve) => {
      releaseFirst = resolve;
    });
    vi.mocked(bridge.prompt)
      .mockImplementationOnce(() => firstPrompt)
      .mockImplementationOnce(async () => {
        channel.forgetImTarget('cid-1');
        return 'collected response';
      });

    const firstDelivery = client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'collect-first', 'first'),
    );
    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledOnce());
    const secondDelivery = client.emit(
      1,
      message('user_im_message_receive_o2o_all', 'collect-second', 'second'),
    );
    try {
      await vi.waitFor(() =>
        expect(channel.pendingMessageIds()).toContain('collect-second'),
      );
      await secondDelivery;
    } finally {
      releaseFirst('first response');
      await Promise.allSettled([firstDelivery, secondDelivery]);
    }

    await vi.waitFor(() =>
      expect(client.sendImMessage).toHaveBeenCalledWith(
        { kind: 'direct', openDingTalkId: 'open-alice' },
        'collected response',
        expect.any(String),
      ),
    );
    expect(client.replyToImMessage).not.toHaveBeenCalled();
  });

  // 【補足】送信待ちの間にグループが許可リストから外されたら、その送信待ちのグループ応答を破棄すること。
  it.each([false, true])(
    'drops a queued group reply after its group allowlist entry is removed (quoteGroupReply=%s)',
    async (quoteGroupReply) => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
        const name = 'revoked-group-delivery-dws';
        const allowedConfig = makeConfig({
          quoteGroupReply,
          groupPolicy: 'allowlist',
          groups: { 'cid-1': {} },
        });
        const firstClient = new FakeDwsClient();
        firstClient.sendImMessage.mockRejectedValueOnce(
          new DwsCommandError('rate limited', 'unknown'),
        );
        firstClient.replyToImMessage.mockRejectedValueOnce(
          new DwsCommandError('rate limited', 'unknown'),
        );
        const first = await readyPolicyChannel(
          firstClient,
          allowedConfig,
          name,
        );
        await firstClient.emit(
          0,
          message('user_im_message_receive_at', 'revoked-group', 'review this'),
        );
        expect(first.channel.pendingImDeliveries()).toHaveLength(1);
        first.channel.disconnect();

        vi.advanceTimersByTime(5_000);
        const deniedConfig = makeConfig({
          quoteGroupReply,
          groupPolicy: 'allowlist',
          groups: {},
        });
        const secondClient = new FakeDwsClient();
        const second = await readyPolicyChannel(
          secondClient,
          deniedConfig,
          name,
        );
        await second.channel.poll();
        expect(secondClient.sendImMessage).not.toHaveBeenCalled();
        expect(secondClient.replyToImMessage).not.toHaveBeenCalled();
        expect(second.channel.pendingImDeliveries()).toEqual([]);
        second.channel.disconnect();

        const thirdClient = new FakeDwsClient();
        const third = await readyPolicyChannel(thirdClient, deniedConfig, name);
        await third.channel.poll();
        expect(thirdClient.sendImMessage).not.toHaveBeenCalled();
        expect(thirdClient.replyToImMessage).not.toHaveBeenCalled();
        expect(third.channel.pendingImDeliveries()).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // 【補足】送信待ちの間に個人チャットが無効化されたら、その送信待ちの個人宛て応答を破棄すること。
  it.each([false, true])(
    'drops a queued direct reply after direct messages are disabled (quotePrivateReply=%s)',
    async (quotePrivateReply) => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
        const name = 'disabled-dm-delivery-dws';
        const firstClient = new FakeDwsClient();
        firstClient.replyToImMessage.mockRejectedValueOnce(
          new DwsCommandError('rate limited', 'unknown'),
        );
        firstClient.sendImMessage.mockRejectedValueOnce(
          new DwsCommandError('rate limited', 'unknown'),
        );
        const first = await readyPolicyChannel(
          firstClient,
          makeConfig({ quotePrivateReply }),
          name,
        );
        await firstClient.emit(
          1,
          message(
            'user_im_message_receive_o2o_all',
            'disabled-dm',
            'review this',
          ),
        );
        expect(first.channel.pendingImDeliveries()).toHaveLength(1);
        first.channel.disconnect();

        vi.advanceTimersByTime(5_000);
        const disabledConfig = makeConfig({ dmPolicy: 'disabled' });
        const secondClient = new FakeDwsClient();
        const second = await readyPolicyChannel(
          secondClient,
          disabledConfig,
          name,
        );
        await second.channel.poll();
        expect(secondClient.replyToImMessage).not.toHaveBeenCalled();
        expect(secondClient.sendImMessage).not.toHaveBeenCalled();
        expect(second.channel.pendingImDeliveries()).toEqual([]);
        second.channel.disconnect();

        const thirdClient = new FakeDwsClient();
        const third = await readyPolicyChannel(
          thirdClient,
          disabledConfig,
          name,
        );
        await third.channel.poll();
        expect(thirdClient.replyToImMessage).not.toHaveBeenCalled();
        expect(thirdClient.sendImMessage).not.toHaveBeenCalled();
        expect(third.channel.pendingImDeliveries()).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // 【補足】プロファイルを切り替えたら、前のアカウントの送信待ち応答は送らずに破棄すること。
  it('drops queued responses after a DWS profile switch', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
      const name = 'profile-scoped-im-delivery-dws';
      const firstClient = new FakeDwsClient();
      firstClient.identity.profile = 'corp-one';
      firstClient.replyToImMessage.mockRejectedValueOnce(
        new DwsCommandError('rate limited', 'unknown'),
      );
      const first = await readyPolicyChannel(
        firstClient,
        makeConfig({ quoteGroupReply: true }),
        name,
      );
      await firstClient.emit(
        0,
        message(
          'user_im_message_receive_at',
          'old-profile-reply',
          'review this',
        ),
      );
      first.channel.disconnect();

      vi.advanceTimersByTime(5_000);
      const secondClient = new FakeDwsClient();
      secondClient.identity.profile = 'corp-two';
      const second = await readyPolicyChannel(
        secondClient,
        makeConfig({ quoteGroupReply: true }),
        name,
      );
      await second.channel.poll();

      expect(secondClient.replyToImMessage).not.toHaveBeenCalled();
      expect(second.channel.pendingImDeliveries()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】送信待ちキューが満杯なら最も古いものを追い出し、エージェントの再実行はしないこと。
  it('evicts the oldest queued response instead of rerunning the agent', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const client = new FakeDwsClient();
      const { channel, bridge } = await readyPolicyChannel(
        client,
        makeConfig({ quoteGroupReply: true }),
      );
      channel.seedPendingImDeliveries(100);

      await client.emit(
        0,
        message('user_im_message_receive_at', 'capacity-reply', 'review this'),
      );

      expect(bridge.prompt).toHaveBeenCalledOnce();
      expect(client.replyToImMessage).toHaveBeenCalledOnce();
      const survivingKeys = (
        channel.pendingImDeliveries() as Array<{ idempotencyKey: string }>
      ).map(({ idempotencyKey }) => idempotencyKey);
      expect(survivingKeys).not.toContain('parked-delivery-0');
      expect(survivingKeys).toContain('parked-delivery-99');
      expect(survivingKeys).toHaveLength(99);
      expect(
        stderr.mock.calls.some(([text]) =>
          String(text).includes(
            'conversationId=parked-conversation-0 messageId=parked-message-0',
          ),
        ),
      ).toBe(true);
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】上限を超える送信待ちを含むカーソルを読み込んだら、最新の 100 件だけを残すこと。
  it('keeps only the newest completed replies when loading an oversized queue', async () => {
    const name = 'normalized-im-delivery-cap-dws';
    const first = await readyPolicyChannel(
      new FakeDwsClient(),
      makeConfig(),
      name,
    );
    first.channel.seedPendingImDeliveries(101);
    first.channel.disconnect();

    const second = await readyPolicyChannel(
      new FakeDwsClient(),
      makeConfig(),
      name,
    );
    const keys = (
      second.channel.pendingImDeliveries() as Array<{ idempotencyKey: string }>
    ).map(({ idempotencyKey }) => idempotencyKey);

    expect(keys).toHaveLength(100);
    expect(keys).not.toContain('parked-delivery-0');
    expect(keys).toContain('parked-delivery-100');
  });

  // 【補足】永続化する応答本文の長さはコードポイント数で 12,000 に制限され、超えたら切り詰めて注記を付けること。
  // 絵文字（サロゲートペア）は 1 文字と数えるので、7,000 個なら切り詰めない。
  it.each([
    {
      caseName: 'over the cap',
      content: 'x'.repeat(12_001),
      isTruncated: true,
    },
    {
      caseName: 'at the cap',
      content: 'x'.repeat(12_000),
      isTruncated: false,
    },
    {
      caseName: 'astral content below the code-point cap',
      content: '\u{1F389}'.repeat(7_000),
      isTruncated: false,
    },
  ])(
    'bounds the persisted content of a completed IM reply $caseName',
    async ({ content, isTruncated }) => {
      const client = new FakeDwsClient();
      client.replyToImMessage.mockRejectedValueOnce(
        new DwsCommandError('rate limited', 'unknown'),
      );
      const { channel, bridge } = await readyPolicyChannel(
        client,
        makeConfig({ quoteGroupReply: true }),
      );
      vi.mocked(bridge.prompt).mockResolvedValue(content);

      await client.emit(
        0,
        message('user_im_message_receive_at', 'bounded-content', 'review this'),
      );

      const [delivery] = channel.pendingImDeliveries() as Array<{
        content: string;
      }>;
      if (isTruncated) {
        expect(Array.from(delivery!.content)).toHaveLength(12_000);
        expect(delivery!.content).toMatch(
          /\[Response truncated for DWS delivery\.\]$/u,
        );
      } else {
        expect(delivery!.content).toBe(content);
        expect(delivery!.content).not.toContain(
          '[Response truncated for DWS delivery.]',
        );
      }
      expect(client.replyToImMessage.mock.calls[0]?.[3]).toBe(
        delivery!.content,
      );
    },
  );

  // 【補足】1 回のポーリングで再送する送信待ちは 16 件までに制限し、受信履歴のポーリングも並行して行うこと。
  it('bounds completed-reply replay work while still polling inbound history', async () => {
    const client = new FakeDwsClient();
    client.replyToImMessage.mockRejectedValue(
      new DwsCommandError('rate limited', 'unknown'),
    );
    const { channel } = await readyPolicyChannel(client);
    channel.seedPendingImDeliveries(17, true);

    await channel.poll();

    expect(client.listMentionedMessages).toHaveBeenCalledOnce();
    expect(client.listDirectMessages).toHaveBeenCalledOnce();
    expect(client.replyToImMessage).toHaveBeenCalledTimes(16);
    expect(channel.pendingImDeliveries()).toHaveLength(17);
  });

  // 【補足】送信試行の上限回数に達した応答は諦めて破棄すること。
  it('abandons a completed response after its bounded delivery attempts', async () => {
    vi.useFakeTimers();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
      const client = new FakeDwsClient();
      client.replyToImMessage.mockRejectedValue(
        new DwsCommandError('permanent failure', 'not_sent'),
      );
      const { channel, bridge } = await readyPolicyChannel(
        client,
        makeConfig({ quoteGroupReply: true }),
      );
      await client.emit(
        0,
        message('user_im_message_receive_at', 'terminal-reply', 'review this'),
      );

      for (let attempt = 1; attempt < 16; attempt += 1) {
        vi.advanceTimersByTime(300_000);
        await channel.poll();
      }

      expect(bridge.prompt).toHaveBeenCalledOnce();
      expect(client.replyToImMessage).toHaveBeenCalledTimes(16);
      expect(channel.pendingImDeliveries()).toEqual([]);
      vi.advanceTimersByTime(300_000);
      await channel.poll();
      expect(client.replyToImMessage).toHaveBeenCalledTimes(16);
      expect(
        stderr.mock.calls.some(([text]) =>
          String(text).includes(
            'abandoning a completed DWS IM reply after 16 failed delivery attempts',
          ),
        ),
      ).toBe(true);
    } finally {
      stderr.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】送信待ちの応答が再送を待っていても、同じ会話の次のターンは止めないこと。
  it('does not block the next turn while a completed IM reply waits for retry', async () => {
    const client = new FakeDwsClient();
    let releaseFirstDelivery!: () => void;
    const firstDelivery = new Promise<void>((resolve) => {
      releaseFirstDelivery = resolve;
    });
    client.replyToImMessage
      .mockImplementationOnce(() => firstDelivery)
      .mockResolvedValue(undefined);
    const { channel, bridge } = await readyPolicyChannel(
      client,
      makeConfig({ quoteGroupReply: true }),
    );

    await client.emit(
      0,
      message('user_im_message_receive_at', 'first-reply', 'first request'),
    );
    await client.emit(
      0,
      message('user_im_message_receive_at', 'second-reply', 'second request'),
    );

    expect(bridge.prompt).toHaveBeenCalledTimes(2);
    expect(client.replyToImMessage).toHaveBeenCalledTimes(2);
    expect(client.replyToImMessage.mock.calls[0]?.[1]).toBe('first-reply');
    expect(client.replyToImMessage.mock.calls[1]?.[1]).toBe('second-reply');
    await channel.poll();
    expect(client.replyToImMessage).toHaveBeenCalledTimes(2);
    releaseFirstDelivery();
    await firstDelivery;
  });

  // 【補足】並行して走った送信で既に送信待ちから消えた応答は、再送しないこと（二重送信防止）。
  it('does not replay a response removed by a concurrent delivery', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
      const client = new FakeDwsClient();
      let releaseFresh!: () => void;
      let releaseReplay!: () => void;
      client.replyToImMessage
        .mockRejectedValueOnce(new DwsCommandError('rate limited', 'unknown'))
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              releaseFresh = resolve;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              releaseReplay = resolve;
            }),
        )
        .mockResolvedValue(undefined);
      const { channel } = await readyPolicyChannel(
        client,
        makeConfig({ quoteGroupReply: true }),
      );
      await client.emit(
        0,
        message('user_im_message_receive_at', 'parked-reply', 'first request'),
      );
      vi.advanceTimersByTime(5_000);
      await client.emit(
        0,
        message('user_im_message_receive_at', 'fresh-reply', 'second request'),
      );

      const polling = channel.poll();
      await vi.waitFor(() =>
        expect(client.replyToImMessage).toHaveBeenCalledTimes(3),
      );
      releaseFresh();
      await vi.waitFor(() =>
        expect(channel.pendingImDeliveries()).toHaveLength(1),
      );
      releaseReplay();
      await polling;

      expect(client.replyToImMessage).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】送信は成功したがその後のカーソル保存に失敗した場合、すぐには再送せずバックオフを入れること。
  it('backs off after delivery succeeds but its checkpoint fails', async () => {
    vi.useFakeTimers();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
      const client = new FakeDwsClient();
      let releaseDelivery!: () => void;
      client.replyToImMessage.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseDelivery = resolve;
          }),
      );
      const { channel } = await readyPolicyChannel(
        client,
        makeConfig({ quoteGroupReply: true }),
      );
      await client.emit(
        0,
        message(
          'user_im_message_receive_at',
          'checkpoint-retry',
          'review this',
        ),
      );

      channel.nextCursorSaveError = new Error('disk unavailable');
      releaseDelivery();
      await vi.waitFor(() =>
        expect(channel.pendingImDeliveries()).toEqual([
          expect.objectContaining({ attempts: 1 }),
        ]),
      );
      const retryAt = (
        channel.pendingImDeliveries()[0] as { nextRetryAt: number }
      ).nextRetryAt;
      vi.setSystemTime(retryAt - 1);
      await channel.poll();
      expect(client.replyToImMessage).toHaveBeenCalledOnce();
      vi.setSystemTime(retryAt);
      await channel.poll();
      expect(client.replyToImMessage).toHaveBeenCalledTimes(2);
      expect(
        stderr.mock.calls.some(([text]) =>
          String(text).includes(
            'succeeded but its checkpoint failed; retrying with the same idempotency key in 5000ms',
          ),
        ),
      ).toBe(true);
    } finally {
      stderr.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】送信成功後の保存失敗が繰り返されたら、送信待ちを諦めたことをログに出すこと。
  it('logs abandonment when successful sends repeatedly cannot checkpoint', async () => {
    vi.useFakeTimers();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
      const client = new FakeDwsClient();
      let releaseDelivery!: () => void;
      client.replyToImMessage
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              releaseDelivery = resolve;
            }),
        )
        .mockResolvedValue(undefined);
      const { channel } = await readyPolicyChannel(
        client,
        makeConfig({ quoteGroupReply: true }),
      );
      await client.emit(
        0,
        message(
          'user_im_message_receive_at',
          'checkpoint-abandon',
          'review this',
        ),
      );

      channel.persistentCursorSaveError = new Error('disk unavailable');
      releaseDelivery();
      await vi.waitFor(() =>
        expect(channel.pendingImDeliveries()).toEqual([
          expect.objectContaining({ attempts: 1 }),
        ]),
      );

      for (let attempt = 1; attempt < 16; attempt += 1) {
        const [delivery] = channel.pendingImDeliveries() as Array<{
          nextRetryAt: number;
        }>;
        vi.setSystemTime(delivery!.nextRetryAt);
        await expect(channel.poll()).rejects.toThrow('disk unavailable');
      }

      expect(client.replyToImMessage).toHaveBeenCalledTimes(16);
      expect(channel.pendingImDeliveries()).toEqual([]);
      expect(
        stderr.mock.calls.some(([text]) =>
          String(text).includes(
            'abandoning a completed DWS IM reply because its success checkpoint repeatedly failed',
          ),
        ),
      ).toBe(true);
    } finally {
      stderr.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】再送時刻を過ぎた応答は、その後のカーソル保存が失敗しても先に送られていること。
  it('replays due responses before a later cursor checkpoint failure', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
      const client = new FakeDwsClient();
      client.replyToImMessage
        .mockRejectedValueOnce(new DwsCommandError('rate limited', 'unknown'))
        .mockResolvedValue(undefined);
      const { channel } = await readyPolicyChannel(
        client,
        makeConfig({ quoteGroupReply: true }),
      );
      await client.emit(
        0,
        message('user_im_message_receive_at', 'dead-disk-reply', 'review this'),
      );

      channel.persistentCursorSaveError = new Error('disk unavailable');
      vi.advanceTimersByTime(5_000);
      await expect(channel.poll()).rejects.toThrow('disk unavailable');

      expect(client.replyToImMessage).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】送信待ちの再送間隔（指数バックオフ）は最大 5 分で頭打ちになること。
  it('caps completed IM delivery backoff at five minutes', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-09-08T12:00:00Z'));
      const client = new FakeDwsClient();
      client.replyToImMessage.mockRejectedValue(
        new DwsCommandError('rate limited', 'unknown'),
      );
      const { channel, bridge } = await readyPolicyChannel(
        client,
        makeConfig({ quoteGroupReply: true }),
      );
      await client.emit(
        0,
        message('user_im_message_receive_at', 'backoff-reply', 'review this'),
      );

      const delays = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000];
      for (const [index, delay] of delays.entries()) {
        vi.advanceTimersByTime(delay - 1);
        await channel.poll();
        expect(client.replyToImMessage).toHaveBeenCalledTimes(index + 1);
        vi.advanceTimersByTime(1);
        await channel.poll();
        expect(client.replyToImMessage).toHaveBeenCalledTimes(index + 2);
      }

      vi.advanceTimersByTime(299_999);
      await channel.poll();
      expect(client.replyToImMessage).toHaveBeenCalledTimes(8);
      vi.advanceTimersByTime(1);
      await channel.poll();
      expect(client.replyToImMessage).toHaveBeenCalledTimes(9);
      expect(bridge.prompt).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】返信不要の目印 [NO_REPLY] の判定は、送信元ラベル（[review_*] など）を付ける前の生の応答で行うこと。
  // ラベルを先に付けると目印だけの応答と判定できず、[NO_REPLY] が送信されてしまうため。
  it('attributes an IM reply after checking the raw no-reply sentinel', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({ quoteGroupReply: true }),
    );
    channel.responseMessageId = 'message-1';
    channel.responseSenderId = 'open-alice';

    await channel.respond('cid-1', '[NO_REPLY]', '[review_*]');
    expect(client.replyToImMessage).not.toHaveBeenCalled();

    await channel.respond('cid-1', 'final answer', '[review_*]');
    expect(client.replyToImMessage).toHaveBeenCalledWith(
      'cid-1',
      'message-1',
      'open-alice',
      '[review_*] final answer',
      expect.any(String),
    );
  });

  // 【補足】ToDo のコメントに送信元ラベルを付けるとき、ラベルは Markdown エスケープして別の行に置き、
  // コードブロックの ``` が行頭のまま崩れないこと。
  it('keeps attributed todo Markdown fenced code line-leading', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    (
      channel as unknown as { todoTargets: Map<string, string> }
    ).todoTargets.set('todo:task-1', 'task-1');

    await channel.respond(
      'todo:task-1',
      '```ts\nconst x = 1;\n```',
      '[review_*]',
    );

    expect(client.addTodoComment).toHaveBeenCalledWith(
      'task-1',
      '\\[review\\_\\*\\]\n```ts\nconst x = 1;\n```',
    );
  });

  // R1-7: the unknown-outcome swallow decides whether a finished task is
  // rerun and its final comment posted twice. Pin both directions: an
  // ambiguous CLI outcome resolves the turn, a definitive rejection
  // rethrows so the inbound budget can retry.
  // 日本語
  // R1-7: 結果不明時に例外を飲み込むかどうかで、完了したタスクが再実行されて最終コメントが二重投稿されるかが決まる。
  // 両方向を固定する: CLI の結果が曖昧ならターンは完了扱い、確定的な拒否なら例外を投げ直して受信側の予算で再試行できるようにする。
  // 【補足】このテストは「結果不明（unknown）なら完了扱い」の方向を確認する。
  it('keeps a todo task finished when the final comment outcome is unknown', async () => {
    const client = new FakeDwsClient();
    client.todoTasks = [todoTask('task-1', 'Ambiguous task')];
    const channel = await readyChannel(
      client,
      makeConfig({ watchTodos: true }),
    );
    await channel.poll();
    // The first poll only baselines todos; the second registers the target.
    // 最初のポーリングは ToDo の基準を記録するだけ。2 回目で送信先が登録される。
    await channel.poll();
    client.addTodoComment.mockRejectedValue(
      new DwsCommandError('timed out', 'unknown'),
    );

    await expect(
      channel.respond('todo:task-1', 'the answer'),
    ).resolves.toBeUndefined();

    expect(client.addTodoComment).toHaveBeenCalledOnce();
  });

  // 【補足】確定的な拒否の場合は例外を投げ直すこと。
  it('rethrows a definitive todo comment rejection', async () => {
    const client = new FakeDwsClient();
    client.todoTasks = [todoTask('task-1', 'Rejected task')];
    const channel = await readyChannel(
      client,
      makeConfig({ watchTodos: true }),
    );
    await channel.poll();
    // The first poll only baselines todos; the second registers the target.
    // 最初のポーリングは ToDo の基準を記録するだけ。2 回目で送信先が登録される。
    await channel.poll();
    client.addTodoComment.mockRejectedValue(
      new DwsCommandError('comment rejected', 'not_sent'),
    );

    await expect(channel.respond('todo:task-1', 'the answer')).rejects.toThrow(
      'comment rejected',
    );
  });

  // 【補足】文書コメントへの返信でも、結果不明なら完了扱いにすること。
  it('keeps a document task finished when the final reply outcome is unknown', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const commentKey = '1786589783750e2a797d2c2c141c295519dbcb07f2274';
    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'notification-ambiguous',
        documentMentionCard('doc-1', commentKey),
      ),
    );
    client.replyToComment.mockRejectedValue(
      new DwsCommandError('timed out', 'unknown'),
    );

    channel.responseThreadId = commentKey;
    await expect(
      channel.respond('doc-1', 'the code is 42'),
    ).resolves.toBeUndefined();

    expect(client.replyToComment).toHaveBeenCalledOnce();
  });

  // 【補足】文書コメントへの返信が確定的に拒否されたら例外を投げ直すこと。
  it('rethrows a definitive document reply rejection', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    const commentKey = '1786589783750e2a797d2c2c141c295519dbcb07f2274';
    await client.emit(
      1,
      message(
        'user_im_message_receive_o2o_all',
        'notification-rejected',
        documentMentionCard('doc-1', commentKey),
      ),
    );
    client.replyToComment.mockRejectedValue(
      new DwsCommandError('comment deleted', 'not_sent'),
    );

    channel.responseThreadId = commentKey;
    await expect(channel.respond('doc-1', 'the code is 42')).rejects.toThrow(
      'comment deleted',
    );
  });

  // 【補足】返信不要の目印 [NO_REPLY] だけの応答は、どの送信先（IM・文書・ToDo）にも送らないこと。
  it('suppresses the no-reply sentinel for every DWS source', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    channel.responseMessageId = 'message-1';
    channel.responseSenderId = 'open-alice';

    await channel.respond('cid-1', '[NO_REPLY]');

    expect(client.replyToImMessage).not.toHaveBeenCalled();
    expect(client.sendImMessage).not.toHaveBeenCalled();
  });

  // 【補足】モデルが目印をコードブロックやインラインコードで囲んで返しても、返信不要として扱うこと。
  it('suppresses the no-reply sentinel wrapped in fences or inline code', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(
      client,
      makeConfig({ quoteGroupReply: true }),
    );
    channel.responseMessageId = 'message-1';
    channel.responseSenderId = 'open-alice';

    for (const wrapped of [
      '```\n[NO_REPLY]\n```',
      '```md\n[NO_REPLY]\n```',
      '```[NO_REPLY]```',
      '`[NO_REPLY]`',
      '``[NO_REPLY]``',
    ]) {
      await channel.respond('cid-1', wrapped);
    }
    // A fenced reply that is NOT the sentinel must still be published.
    // 目印「ではない」コードブロックの応答は、普通に送信されなければならない。
    await channel.respond('cid-1', '```\nreal answer\n```');

    expect(client.replyToImMessage).toHaveBeenCalledOnce();
    expect(client.sendImMessage).not.toHaveBeenCalled();
  });

  // 【補足】プロアクティブ送信（ユーザーの発言への返信でない送信）でも、目印だけの応答は送らないこと。
  it('suppresses the no-reply sentinel for proactive IM delivery', async () => {
    const client = new FakeDwsClient();
    const channel = await readyChannel(client);
    await client.emit(
      0,
      message('user_im_message_receive_at', 'message-1', 'please help'),
    );
    const sessionId = await channel.resolveImSession();

    await channel.dispatchBackgroundResponse(sessionId, '[NO_REPLY]');

    expect(client.sendImMessage).not.toHaveBeenCalled();
  });
});
