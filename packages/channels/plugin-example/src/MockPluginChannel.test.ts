// 【補足】このファイルの役割: MockPluginChannel（packages/channels/plugin-example/src/MockPluginChannel.ts）の
// 「どの受信メッセージへの返信か（messageId の対応付け）」と「発信元ラベルの付与」を検証するユニットテスト。
// MockPluginChannel は外部プラットフォームの代わりにモックサーバーへ WebSocket で接続するサンプルチャネルで、
// 送信フレームの messageId をサーバー側が保留中リクエストとの対応付けに使う。messageId を取り違えると
// 別ユーザーの質問に別の回答が返ってしまうため、並行処理時の対応付けを重点的にテストしている。
// 基底クラス ChannelBase と ws ライブラリはモックに差し替え、実際のネットワーク接続は行わない。
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Envelope } from '@qwen-code/channel-base';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される変数を作る仕組み。vi.mock() は
// ファイル先頭へ巻き上げ（hoist）られるため、普通の const ではファクトリ内から参照できない。
// baseHandleInbound は「基底クラス ChannelBase.handleInbound() の中身」をテストごとに差し替えるためのモック。
const baseHandleInbound = vi.hoisted(() => vi.fn());

// 【補足】@qwen-code/channel-base を最小限の偽 ChannelBase に置き換える。
// - handleInbound(): baseHandleInbound に処理を委譲する（`call(this, ...)` で this をチャネル自身に束縛し、
//   テスト側の実装から this.sendMessage() を呼べるようにしている）
// - getResponseMessageId(): 常に undefined（セッション経由の messageId 解決を無効化し、segment.messageId だけを検証する）
// - formatAttributedText(): 本物と同じく「ラベルがあり、本文が空白だけでない」ときだけ先頭にラベルを付ける

vi.mock('@qwen-code/channel-base', () => ({
  ChannelBase: class {
    protected name: string;

    constructor(name: string) {
      this.name = name;
    }

    protected handleInbound(envelope: Envelope): Promise<void> {
      return baseHandleInbound.call(this, envelope) as Promise<void>;
    }

    protected getResponseMessageId(): string | undefined {
      return undefined;
    }

    protected formatAttributedText(text: string, sourceLabel?: string): string {
      return sourceLabel && text.trim().length > 0
        ? `${sourceLabel} ${text}`
        : text;
    }
  },
}));

// 【補足】ws（WebSocket ライブラリ）をモック化。実装側は `WebSocket.OPEN` 定数との比較にしか使わないので、
// static OPEN = 1 だけを持つ空クラスで十分。実際の送信は createChannel() で差し込む偽 ws.send が受け取る。
vi.mock('ws', () => ({
  default: class MockWebSocket {
    static OPEN = 1;
  },
}));

import { MockPluginChannel } from './MockPluginChannel.js';

// 【補足】外から resolve() できる Promise を作るヘルパー（いわゆる Deferred）。
// 非同期処理の完了順序をテスト側で自由に制御し、「後から来たメッセージが先に終わる」状況を再現するのに使う。
// `let resolve!:` の `!` は「代入前に使わない」とコンパイラに伝える明確な代入アサーション（definite assignment assertion）。
function deferredPromise() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

// 【補足】テスト用の受信メッセージ（Envelope = チャネル共通の受信メッセージ形式）を作るヘルパー。
// chatId を全メッセージで 'shared-chat' に固定し、「同じチャットに複数メッセージが並行して届く」状況を作る。
// こうすると chatId では返信先を区別できず、messageId による対応付けが正しいかだけを検証できる。
function envelope(messageId: string): Envelope {
  return {
    channelName: 'mock',
    senderId: `sender-${messageId}`,
    senderName: messageId,
    chatId: 'shared-chat',
    text: messageId,
    messageId,
    isGroup: false,
    isMentioned: false,
    isReplyToBot: false,
  };
}

// 【補足】テスト対象チャネルを生成し、内部の ws フィールドを「接続済み（readyState=1=OPEN）の偽ソケット」に
// 差し替える。これで connect() を呼ばずに送信処理を動かせ、送られた JSON フレームを send モックで検査できる。
// `as never` / `as unknown as {...}` は TypeScript の型チェックを意図的に回避するキャスト
// （private フィールドへのアクセスや、テストで不要な引数の型合わせのため。Java のリフレクションに近い用途）。
function createChannel() {
  const channel = new MockPluginChannel(
    'mock',
    {
      type: 'mock',
      token: 'test-token',
      serverWsUrl: 'ws://example.test',
      senderPolicy: 'open',
      allowedUsers: [],
      sessionScope: 'user',
      cwd: process.cwd(),
      groupPolicy: 'disabled',
      dmPolicy: 'open',
      groups: {},
    },
    new EventEmitter() as never,
  );
  const send = vi.fn();
  (channel as unknown as { ws: { readyState: number; send: typeof send } }).ws =
    { readyState: 1, send };
  return { channel, send };
}

// 【補足】メッセージ対応付け（correlation）のテスト群。送信フレームの messageId と、発信元ラベル付与の
// 状態管理（attributedSegments）が正しいかを確認する。
describe('MockPluginChannel message correlation', () => {
  // 【補足】テスト間で baseHandleInbound の実装・呼び出し履歴が漏れないよう毎回リセットする。
  beforeEach(() => {
    baseHandleInbound.mockReset();
  });

  // 【補足】2 件の受信処理が並行し、後着の msg-b が先に完了するケース。
  // 手順: 1) msg-a, msg-b の handleInbound を開始（どちらも Deferred で待機） 2) msg-b を先に解放
  //       3) msg-a を後で解放。sendMessage() は引数に messageId を持たないため、実装は
  //       AsyncLocalStorage（非同期処理をまたいで値を引き継ぐ仕組み。Java の ThreadLocal に近い）で
  //       「今どの受信を処理中か」を引き継いでいる。それが await をまたいでも混線しないことを検証する。
  //       単純に「最後に受信した messageId」を保持する実装だと、両方の返信が msg-b に紐付いてしまう。
  it('keeps overlapping inbound command replies bound to their own messages', async () => {
    const { channel, send } = createChannel();
    const first = deferredPromise();
    const second = deferredPromise();
    baseHandleInbound.mockImplementation(async function (
      this: MockPluginChannel,
      inbound: Envelope,
    ) {
      await (inbound.messageId === 'msg-a' ? first.promise : second.promise);
      await this.sendMessage(inbound.chatId, `reply-${inbound.messageId}`);
    });

    const pendingA = channel.handleInbound(envelope('msg-a'));
    const pendingB = channel.handleInbound(envelope('msg-b'));
    second.resolve();
    await pendingB;
    first.resolve();
    await pendingA;

    // 【補足】完了順（msg-b → msg-a）に送信され、それぞれ自分の messageId を持つことを確認する。
    expect(send.mock.calls.map(([frame]) => JSON.parse(String(frame)))).toEqual(
      [
        {
          type: 'outbound',
          messageId: 'msg-b',
          chatId: 'shared-chat',
          text: 'reply-msg-b',
        },
        {
          type: 'outbound',
          messageId: 'msg-a',
          chatId: 'shared-chat',
          text: 'reply-msg-a',
        },
      ],
    );
  });

  // 【補足】ストリーミング断片（onResponseChunk → type 'chunk'）と最終応答（onResponseComplete → type 'outbound'）
  // が、セッションからの推測ではなく引数 segment.messageId をそのまま使うことを検証する。
  // protected メソッドなのでキャストで型を付け直して直接呼んでいる。
  it('uses output segment message IDs for chunks and final responses', async () => {
    const { channel, send } = createChannel();
    const output = channel as unknown as {
      onResponseChunk: (
        chatId: string,
        chunk: string,
        sessionId: string,
        segment: { messageId: string },
      ) => void;
      onResponseComplete: (
        chatId: string,
        text: string,
        sessionId: string,
        segment: { messageId: string },
      ) => Promise<void>;
    };

    output.onResponseChunk('shared-chat', 'chunk-a', 'session-a', {
      messageId: 'msg-a',
    });
    await output.onResponseComplete('shared-chat', 'final-b', 'session-b', {
      messageId: 'msg-b',
    });

    expect(send.mock.calls.map(([frame]) => JSON.parse(String(frame)))).toEqual(
      [
        {
          type: 'chunk',
          messageId: 'msg-a',
          chatId: 'shared-chat',
          text: 'chunk-a',
        },
        {
          type: 'outbound',
          messageId: 'msg-b',
          chatId: 'shared-chat',
          text: 'final-b',
        },
      ],
    );
  });

  // 【補足】発信元ラベル（sourceLabel）の付与ルールを検証する。sourceLabel は名前付きセッション
  // （named session）のタスク出力に付く '[review]' のような見出しで、どのタスクの発言かを示す。
  // - ストリーミング断片ではセグメントの「最初の断片」にだけラベルを付ける（2 つ目以降に付けると文中に何度も出る）
  // - 最終応答（outbound）は単独で表示されうるので、常にラベルを付ける
  // - 完了後は attributedSegments（ラベル付与済みセグメント ID の Set）から削除され、メモリに残らない
  it('attributes the first chunk and the final response for a segment', async () => {
    const { channel, send } = createChannel();
    const output = channel as unknown as {
      onResponseChunk: (
        chatId: string,
        chunk: string,
        sessionId: string,
        segment: { messageId: string; segmentId: string; sourceLabel: string },
      ) => void;
      onResponseComplete: (
        chatId: string,
        text: string,
        sessionId: string,
        segment: { messageId: string; segmentId: string; sourceLabel: string },
      ) => Promise<void>;
    };
    const segment = {
      messageId: 'msg-a',
      segmentId: 'segment-a',
      sourceLabel: '[review]',
    };

    output.onResponseChunk('shared-chat', 'first', 'session-a', segment);
    output.onResponseChunk('shared-chat', 'second', 'session-a', segment);
    await output.onResponseComplete(
      'shared-chat',
      'complete',
      'session-a',
      segment,
    );

    expect(send.mock.calls.map(([frame]) => JSON.parse(String(frame)))).toEqual(
      [
        expect.objectContaining({ type: 'chunk', text: '[review] first' }),
        expect.objectContaining({ type: 'chunk', text: 'second' }),
        expect.objectContaining({
          type: 'outbound',
          text: '[review] complete',
        }),
      ],
    );
    // 【補足】private フィールドをキャストで覗き、完了時に記録が掃除されたこと（リーク防止）を確認する。
    expect(
      (
        channel as unknown as {
          attributedSegments: Set<string>;
        }
      ).attributedSegments.size,
    ).toBe(0);
  });

  // 【補足】最初の断片が空白だけの場合はラベルを付けず「付与済み」にもしないことを検証する。
  // ストリーミングでは先頭に空白や改行だけの断片が来ることがあり、そこで付与済み扱いにすると
  // 実際の本文（'body'）にラベルが付かなくなってしまう。
  it('waits for non-whitespace content before marking a segment attributed', () => {
    const { channel, send } = createChannel();
    const output = channel as unknown as {
      onResponseChunk: (
        chatId: string,
        chunk: string,
        sessionId: string,
        segment: { messageId: string; segmentId: string; sourceLabel: string },
      ) => void;
    };
    const segment = {
      messageId: 'msg-a',
      segmentId: 'segment-a',
      sourceLabel: '[review]',
    };

    output.onResponseChunk('shared-chat', '   ', 'session-a', segment);
    output.onResponseChunk('shared-chat', 'body', 'session-a', segment);

    expect(send.mock.calls.map(([frame]) => JSON.parse(String(frame)))).toEqual(
      [
        expect.objectContaining({ type: 'chunk', text: '   ' }),
        expect.objectContaining({ type: 'chunk', text: '[review] body' }),
      ],
    );
  });
});
