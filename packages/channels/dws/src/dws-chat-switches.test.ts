/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: DwsChannel（dws-channel.ts）の「グループチャット / 個人チャットを
// それぞれ独立に有効・無効にするスイッチ」（groupPolicy / dmPolicy / privatePolicy）の挙動を検証するテスト。
// 確認している主な観点:
// 1. 無効にした種類のメッセージは購読（subscribeToIm）も履歴ポーリング（list*Messages）もしない。
// 2. 無効化中に溜まっていた処理待ち（pending）や履歴の読み取り位置は捨てずに保留し、再有効化で再開する。
// 3. 無効化後に遅れて届いたイベントは処理しない。無効側の保留が有効側の処理枠を食いつぶさない。
// 実際の dws CLI は使わず、DwsClientLike を満たすモック（clientFixture）を注入している。
// チャンネルの状態ファイル（cursor）は QWEN_HOME 配下に保存されるため、テストごとに一時ディレクトリを使う。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChannelAgentBridge,
  ChannelConfig,
  Envelope,
} from '@qwen-code/channel-base';
import { DwsChannel } from './dws-channel.js';
import type {
  DwsClientLike,
  DwsImMessage,
  DwsImMessageResult,
  DwsImSource,
} from './dws-client.js';

// 【補足】DingTalk のドキュメントでボットがコメントにメンションされたときに個人チャットへ届く通知カードの本文を模したもの。
// 最終行の URL に文書 ID（doc-1）とコメントキー（comment-1）が含まれ、DwsChannel はこれを解析して
// 文書を読み込み（readDocument）、エージェントへの依頼に変換する。
const documentCard = [
  'Project plan',
  '@DataWorksAgent review the document',
  'Alice',
  '<https://alidocs.dingtalk.com/i/nodes/doc-1?iframeQuery=mention_source%3D2%26comment_key%3Dcomment-1>',
].join('\n');

// 【補足】テスト用の受信メッセージを作るヘルパー。既定は Alice からの個人チャット（o2o）メッセージ。
// 呼び出し側でスプレッド構文 `{ ...message(), messageId: 'x' }` を使い一部だけ上書きして使う。
function message(content = 'hello'): DwsImMessage {
  return {
    type: 'user_im_message_receive_o2o_all',
    eventId: 'event-1',
    messageId: 'message-1',
    conversationId: 'conversation-1',
    content,
    senderId: 'open-alice',
    senderName: 'Alice',
    eventTime: Date.now(),
  };
}

// 【補足】DwsClientLike のモック一式を作る。subscribeToIm が呼ばれるたびに、購読元（source）と
// メッセージ受信コールバック（onMessage）を streams に記録するので、テストは
// 「どの種類を購読したか」の確認と、onMessage を直接呼んでのライブイベント注入ができる。
// 購読ハンドルの closed は stop() が呼ばれるまで解決しない（購読が生きている状態を模擬）。
// 認証結果の selfSenderIds（'open-self'）はボット自身の ID で、自分の発言を無視する判定に使われる。
function clientFixture() {
  const streams: Array<{
    source: DwsImSource;
    onMessage: (message: DwsImMessage) => DwsImMessageResult;
  }> = [];
  const client: DwsClientLike = {
    assertAuthenticated: vi.fn().mockResolvedValue({
      profile: 'corp:test-self',
      selfSenderIds: ['open-self'],
    }),
    subscribeToIm: vi.fn(async (source, onMessage) => {
      streams.push({ source, onMessage });
      let close!: () => void;
      const closed = new Promise<void>((resolve) => {
        close = resolve;
      });
      return { closed, stop: close };
    }),
    sendImMessage: vi.fn().mockResolvedValue(undefined),
    replyToImMessage: vi.fn().mockResolvedValue(undefined),
    addImReaction: vi.fn().mockResolvedValue(undefined),
    removeImReaction: vi.fn().mockResolvedValue(undefined),
    listDirectMessages: vi.fn().mockResolvedValue({ messages: [] }),
    listMentionedMessages: vi.fn().mockResolvedValue({ messages: [] }),
    readDocument: vi.fn().mockResolvedValue('# Plan'),
    replyToComment: vi.fn().mockResolvedValue(undefined),
    listTodoTasks: vi.fn().mockResolvedValue([]),
    getTodoTask: vi.fn(),
    addTodoComment: vi.fn().mockResolvedValue(undefined),
  };
  return { client, streams };
}

// 【補足】テスト用に DwsChannel を継承し、protected な内部状態へアクセスする口を足したサブクラス。
// - startPollLoop を空にして自動ポーリングを止め、poll() で 1 回ずつ手動実行できるようにする。
// - todoPollInterval を 0 にして ToDo のポーリング間隔待ちをなくす。
// - handleInbound を差し替え、エージェントへ渡す代わりに inbound 配列へ記録する
//   （forwardToBridge=true のときだけ本来の処理＝bridge.prompt 呼び出しまで進める）。
// - disableChats / seed* / state は cursor（永続化状態）を直接操作・取得するためのもの。
class ProbeChannel extends DwsChannel {
  readonly inbound: Envelope[] = [];
  forwardToBridge = false;
  protected override startPollLoop(): void {}
  protected override get todoPollInterval(): number {
    return 0;
  }
  override async handleInbound(envelope: Envelope): Promise<void> {
    if (this.forwardToBridge) return super.handleInbound(envelope);
    this.inbound.push(envelope);
  }
  get prompt() {
    return this.bridge.prompt;
  }
  // 【補足】接続済みのチャンネルで、後からグループ・個人の両方を無効化した状態を作る。
  // privatePolicy は接続時の設定から導出済みのプロパティなので、Object.defineProperty で直接上書きしている。
  disableChats(): void {
    this.config.groupPolicy = 'disabled';
    Object.defineProperty(this, 'privatePolicy', { value: 'disabled' });
  }
  // 【補足】個人チャット由来の処理待ちメッセージを count 件、cursor に直接積んで保存する。
  seedDirectPending(count: number): void {
    this.cursor.pendingMessages = Array.from({ length: count }, (_, index) => ({
      source: { kind: 'direct' } as const,
      message: { ...message(), messageId: `parked-${index}` },
    }));
    this.saveCursor();
  }
  async poll(): Promise<void> {
    await this.pollOnce();
  }
  // 【補足】「前回の実行で処理途中だった状態」を作る。個人・@メンションの処理待ちメッセージ各 1 件、
  // 処理待ちの文書通知 1 件、履歴の既読位置（watermark）、および履歴ページングの途中位置（checkpoint:
  // 1000〜2000 の時間窓を 2 ページ目から読む）を設定して保存する。
  seedPending(): void {
    this.cursor.pendingMessages = [
      { source: { kind: 'direct' }, message: message() },
      {
        source: { kind: 'at' },
        message: {
          ...message(),
          type: 'user_im_message_receive_at',
          messageId: 'group-message-1',
          conversationId: 'group-1',
        },
      },
    ];
    this.cursor.pendingDocumentNotifications = [
      {
        documentId: 'doc-pending',
        commentKey: 'comment-pending',
        request: 'review pending document',
        messageId: 'doc-message-1',
        conversationId: 'doc-conversation-1',
        senderId: 'open-alice',
        senderName: 'Alice',
      },
    ];
    this.cursor.mentionWatermark = 1000;
    this.cursor.notificationWatermark = 2000;
    this.cursor.mentionCheckpoint = {
      startTime: 1000,
      endTime: 2000,
      cursor: 'group-page-2',
    };
    this.cursor.notificationCheckpoint = {
      startTime: 1000,
      endTime: 2000,
      cursor: 'direct-page-2',
    };
    this.saveCursor();
  }
  state() {
    return {
      pendingMessages: this.cursor.pendingMessages,
      pendingDocuments: this.cursor.pendingDocumentNotifications,
      mentionWatermark: this.cursor.mentionWatermark,
      notificationWatermark: this.cursor.notificationWatermark,
      mentionCheckpoint: this.cursor.mentionCheckpoint,
      notificationCheckpoint: this.cursor.notificationCheckpoint,
    };
  }
}

// 【補足】各テストで QWEN_HOME を一時ディレクトリに向け、チャンネルの状態ファイルが実ユーザーの
// ~/.qwen を汚さないようにする。afterEach で接続を切り、環境変数を元に戻し、ディレクトリを削除する。
// channels.splice(0) は配列を空にしつつ取り出した要素を返すイディオム。
let qwenHome: string;
let previousQwenHome: string | undefined;
const channels: ProbeChannel[] = [];
beforeEach(() => {
  previousQwenHome = process.env['QWEN_HOME'];
  qwenHome = mkdtempSync(join(tmpdir(), 'qwen-dws-switch-'));
  process.env['QWEN_HOME'] = qwenHome;
});
afterEach(() => {
  for (const channel of channels.splice(0)) channel.disconnect();
  if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
  else process.env['QWEN_HOME'] = previousQwenHome;
  rmSync(qwenHome, { recursive: true, force: true });
});

// 【補足】テスト用の設定でチャンネルを作り、connect() まで済ませて返すヘルパー。
// 既定は全開放（open）の設定で、overrides で一部の項目だけ上書きする。
// bridge（エージェント本体との接続）は必要なメソッドだけを持つモックで、`as unknown as` により
// 型を強制変換している（Java のキャストと違い実行時チェックはなく、型検査を黙らせるだけ）。
// 同じ name を使うと同じ状態ファイルを共有するため、「再起動後の再開」を模擬できる。
async function ready(
  client: DwsClientLike,
  overrides: Record<string, unknown> = {},
  name = 'chat-switch-probe',
) {
  const config: ChannelConfig & Record<string, unknown> = {
    type: 'dws',
    token: '',
    senderPolicy: 'open',
    allowedUsers: [],
    groupPolicy: 'open',
    dmPolicy: 'open',
    groups: { '*': {} },
    sessionScope: 'chat_thread',
    cwd: '/tmp/test',
    ...overrides,
  };
  const bridge = {
    newSession: vi.fn().mockResolvedValue('session-1'),
    loadSession: vi.fn(),
    prompt: vi.fn().mockResolvedValue('response'),
    cancelSession: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    emit: vi.fn(),
  } as unknown as ChannelAgentBridge;
  const channel = new ProbeChannel(name, config, bridge, undefined, client);
  channels.push(channel);
  await channel.connect();
  return channel;
}

// 【補足】onMessage の戻り値（void / Promise / { admitted, completed }）のどれでも処理完了まで待つヘルパー。
// `'completed' in result` は in 演算子による型ガードで、DwsImDispatch 型に絞り込める。
async function deliver(result: DwsImMessageResult) {
  if (result && 'completed' in result) {
    await result.admitted;
    await result.completed;
  } else await result;
}

describe('DWS independent chat switches', () => {
  // 【補足】グループ/個人のポリシーの組み合わせ 4 通りで、購読するイベント源が変わることを検証する。
  // グループ有効なら @メンション（at）と特定グループ（group）、個人有効なら direct を購読する。
  it.each([
    ['open', 'open', ['at', 'group', 'direct']],
    ['open', 'disabled', ['at', 'group']],
    ['disabled', 'open', ['direct']],
    ['disabled', 'disabled', []],
  ])(
    'subscribes only enabled sources: groups=%s direct=%s',
    async (groupPolicy, dmPolicy, expected) => {
      const { client, streams } = clientFixture();
      await ready(client, {
        groupPolicy,
        dmPolicy,
        groups: { 'group-1': { requireMention: false } },
      });
      expect(streams.map(({ source }) => source.kind)).toEqual(expected);
    },
  );

  // 【補足】同じ 4 通りで、履歴ポーリング（取りこぼし補完用）も有効な種類だけ呼ばれることを検証する。
  // グループ側は listMentionedMessages、個人側は listDirectMessages。ToDo 監視は両者と独立に動く。
  it.each([
    ['open', 'open', 1, 1],
    ['open', 'disabled', 1, 0],
    ['disabled', 'open', 0, 1],
    ['disabled', 'disabled', 0, 0],
  ])(
    'polls only enabled sources: groups=%s direct=%s',
    async (groupPolicy, dmPolicy, mentions, direct) => {
      const { client } = clientFixture();
      const channel = await ready(client, {
        groupPolicy,
        dmPolicy,
        watchTodos: true,
      });
      await channel.poll();
      expect(client.listMentionedMessages).toHaveBeenCalledTimes(
        mentions as number,
      );
      expect(client.listDirectMessages).toHaveBeenCalledTimes(direct as number);
      expect(client.listTodoTasks).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】privatePolicy を明示した場合は旧来の dmPolicy より優先されることを検証する。
  // disabled 以外（open / pairing / allowlist）なら個人チャットは有効。`as const` で配列要素を
  // リテラル型のタプルとして扱い、各値が文字列リテラル型のまま渡るようにしている。
  it.each([
    ['disabled', 'open', false],
    ['open', 'disabled', true],
    ['pairing', 'disabled', true],
    ['allowlist', 'disabled', true],
  ] as const)(
    'uses explicit privatePolicy=%s over dmPolicy=%s for direct sources',
    async (privatePolicy, dmPolicy, enabled) => {
      const { client, streams } = clientFixture();
      const channel = await ready(client, { privatePolicy, dmPolicy });
      await channel.poll();
      expect(streams.some(({ source }) => source.kind === 'direct')).toBe(
        enabled,
      );
      expect(client.listDirectMessages).toHaveBeenCalledTimes(enabled ? 1 : 0);
    },
  );

  // 【補足】groupPolicy=allowlist では、明示されたグループだけを対象にする。
  // '*' はワイルドカードの既定設定で、個別設定に無い項目（requireMention）はそこから継承される。
  // - group-1: 継承で requireMention=false → 全発言を受けるため group 購読する。
  // - group-2: requireMention=true → @メンション時だけ反応すればよいので個別購読せず at 購読でまかなう。
  it('subscribes allowlisted groups using the inherited mention setting', async () => {
    const { client, streams } = clientFixture();
    await ready(client, {
      groupPolicy: 'allowlist',
      privatePolicy: 'disabled',
      groups: {
        '*': { requireMention: false },
        'group-1': {},
        'group-2': { requireMention: true },
      },
    });
    expect(streams.map(({ source }) => source)).toEqual([
      { kind: 'at' },
      { kind: 'group', conversationId: 'group-1' },
    ]);
  });

  // 【補足】個人チャットが有効なら、文書コメント通知カードを受けて文書を読み込み、
  // エージェントへの入力（inbound）が 1 件生成されることを検証する。
  // `direct!` の `!` は非 null アサーション（直前の expect で存在確認済みのため）。
  it('admits document notifications when direct chat is enabled', async () => {
    const { client, streams } = clientFixture();
    const channel = await ready(client);
    const direct = streams.find(({ source }) => source.kind === 'direct');
    expect(direct).toBeDefined();
    await deliver(direct!.onMessage(message(documentCard)));
    expect(client.readDocument).toHaveBeenCalledWith(
      'doc-1',
      expect.any(AbortSignal),
    );
    expect(channel.inbound).toHaveLength(1);
  });

  // 【補足】個人チャット無効時は、履歴に文書通知があっても処理しない（文書も読まない）ことを検証する。
  // setImmediate を待つのは、非同期に起き得る処理がイベントループ 1 周の間に走らないことを確認するため。
  it('does not promote document notifications from disabled direct history', async () => {
    const { client } = clientFixture();
    vi.mocked(client.listDirectMessages).mockResolvedValue({
      messages: [message(documentCard)],
    });
    const channel = await ready(client, { dmPolicy: 'disabled' });
    await channel.poll();
    await new Promise((resolve) => setImmediate(resolve));
    expect(client.readDocument).not.toHaveBeenCalled();
    expect(channel.inbound).toEqual([]);
  });

  // 【補足】無効化中は保留状態を「捨てずに保留（park）」し、再有効化後に再開することを検証する。手順:
  // 1. first で処理途中の状態（seedPending）を保存して切断する。
  // 2. 両方無効の設定で同じ名前のチャンネルを起動・ポーリング → 何も処理せず、状態も一切変わらない。
  // 3. 再び有効な設定で起動 → 保存状態がそのまま読み込まれ、ポーリングで
  //    保留メッセージ 2 件 + 保留文書通知 1 件 + checkpoint の続きのページから読んだ履歴 2 件 = 計 5 件を処理する。
  // 4. 履歴取得が保存された時間窓（1000〜2000）と続きのページカーソルで呼ばれ、保留キューが空になる。
  // structuredClone は深いコピー（後から状態が変わっても比較用のスナップショットが影響を受けない）。
  it('parks disabled work and resumes pending work and old history pages after re-enabling', async () => {
    const first = await ready(clientFixture().client);
    first.seedPending();
    const initial = structuredClone(first.state());
    first.disconnect();
    const { client } = clientFixture();
    const disabled = await ready(client, {
      groupPolicy: 'disabled',
      dmPolicy: 'disabled',
    });
    await disabled.poll();
    await new Promise((resolve) => setImmediate(resolve));
    expect(disabled.inbound).toEqual([]);
    expect(client.readDocument).not.toHaveBeenCalled();
    expect(disabled.state()).toEqual(initial);
    disabled.disconnect();

    const resumedClient = clientFixture().client;
    vi.mocked(resumedClient.listDirectMessages).mockResolvedValue({
      messages: [
        {
          ...message('old direct history'),
          messageId: 'old-direct',
          eventTime: 1500,
        },
      ],
    });
    vi.mocked(resumedClient.listMentionedMessages).mockResolvedValue({
      messages: [
        {
          ...message('old group history'),
          type: 'user_im_message_receive_at',
          messageId: 'old-group',
          conversationId: 'group-1',
          eventTime: 1500,
        },
      ],
    });
    const resumed = await ready(resumedClient);
    expect(resumed.state()).toEqual(initial);
    await resumed.poll();
    await vi.waitFor(() => expect(resumed.inbound).toHaveLength(5));
    expect(resumedClient.listMentionedMessages).toHaveBeenCalledWith(
      1000,
      2000,
      expect.any(AbortSignal),
      'group-page-2',
    );
    expect(resumedClient.listDirectMessages).toHaveBeenCalledWith(
      1000,
      2000,
      expect.any(AbortSignal),
      'direct-page-2',
    );
    expect(resumed.inbound.map(({ messageId }) => messageId).sort()).toEqual([
      'doc-message-1',
      'group-message-1',
      'message-1',
      'old-direct',
      'old-group',
    ]);
    expect(resumed.state().pendingMessages).toEqual([]);
    expect(resumed.state().pendingDocuments).toEqual([]);
  });

  // 【補足】購読中にチャットを無効化した後、既存の購読コールバックへ遅れてイベントが届いても
  // 処理しない（入力化しない、文書を読まない、状態も変えない）ことを検証する。
  // 購読停止は非同期なので、停止前に届いたイベントでも有効性を毎回確認する必要がある。
  it('ignores retained live callbacks after their chat sources are disabled', async () => {
    const { client, streams } = clientFixture();
    const channel = await ready(client, {
      groups: { 'group-1': { requireMention: false } },
    });
    channel.disableChats();
    const before = structuredClone(channel.state());
    for (const { source, onMessage } of streams) {
      await deliver(
        onMessage({
          ...message(
            source.kind === 'direct' ? documentCard : 'late group message',
          ),
          messageId: `late-${source.kind}`,
          conversationId: source.kind === 'direct' ? 'direct-1' : 'group-1',
          type:
            source.kind === 'direct'
              ? 'user_im_message_receive_o2o_all'
              : source.kind === 'at'
                ? 'user_im_message_receive_at'
                : 'user_im_message_receive_group',
        }),
      );
    }
    expect(channel.inbound).toEqual([]);
    expect(client.readDocument).not.toHaveBeenCalled();
    expect(channel.state()).toEqual(before);
  });

  // 【補足】処理待ちキューの上限（MAX_PROCESSED_ITEMS = 5000）判定は「有効な種類の件数」だけで行うことを検証する。
  // 無効な個人チャット由来の保留が 5000 件溜まっていても、有効なグループの新規メッセージは処理され、
  // 無効側の保留 5000 件は消されずにそのまま残る。これがないと無効側のゴミで有効側が止まってしまう。
  it('keeps disabled pending work from blocking enabled ambient groups at capacity', async () => {
    const { client, streams } = clientFixture();
    const channel = await ready(client, {
      dmPolicy: 'disabled',
      groups: { 'group-1': { requireMention: false } },
    });
    channel.seedDirectPending(5000);
    const group = streams.find(({ source }) => source.kind === 'group');
    expect(group).toBeDefined();
    await deliver(
      group!.onMessage({
        ...message('new group request'),
        type: 'user_im_message_receive_group',
        messageId: 'ambient-message',
        conversationId: 'group-1',
      }),
    );
    expect(channel.inbound.map(({ messageId }) => messageId)).toEqual([
      'ambient-message',
    ]);
    expect(channel.state().pendingMessages).toHaveLength(5000);
    expect(
      channel
        .state()
        .pendingMessages?.every(({ source }) => source.kind === 'direct'),
    ).toBe(true);
  });

  // 【補足】privatePolicy=disabled のときは、DingTalk の ToDo 監視（watchTodos=true）があっても
  // ToDo からエージェントを起動しない（prompt もコメント追加もしない）ことを検証する。
  // ToDo は個人宛ての依頼として扱われるため、個人アクセスの無効化が優先される。
  // dmPolicy=open でも privatePolicy が優先されるので個人チャット履歴も取得されない。
  // ToDo が無い 1 回目のポーリングと、ToDo を返すようにした 2 回目のポーリングの両方で何も起動しないことを確認する。
  it('denies native todo agent work when private access is disabled', async () => {
    const { client } = clientFixture();
    const channel = await ready(client, {
      groupPolicy: 'disabled',
      privatePolicy: 'disabled',
      dmPolicy: 'open',
      watchTodos: true,
    });
    channel.forwardToBridge = true;
    await channel.poll();
    expect(channel.prompt).not.toHaveBeenCalled();
    const todo = {
      taskId: 'todo-1',
      title: 'Review todo',
      creatorId: 'open-alice',
      creatorName: 'Alice',
      data: {
        taskId: 'todo-1',
        subject: 'Review todo',
        creatorId: 'open-alice',
      },
    };
    vi.mocked(client.listTodoTasks).mockResolvedValue([todo]);
    vi.mocked(client.getTodoTask).mockResolvedValue(todo);
    await channel.poll();
    expect(channel.prompt).not.toHaveBeenCalled();
    expect(client.addTodoComment).not.toHaveBeenCalled();
    expect(client.listDirectMessages).not.toHaveBeenCalled();
    expect(client.listMentionedMessages).not.toHaveBeenCalled();
  });
});
