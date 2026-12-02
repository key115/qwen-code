// 【補足】このファイルの役割: チャネルプラグイン実装のサンプル（MockPluginChannel）。
// ChannelBase（packages/channels/base/src/ChannelBase.ts）を継承し、モックサーバー（mock-server.ts）に
// WebSocket クライアントとして接続する。プラットフォームからの受信を Envelope に変換して handleInbound() に渡し、
// エージェントの応答をストリーミング断片（chunk）と最終応答（outbound）として送り返す、という
// チャネルアダプターの最小構成を示す。メッセージ形式は protocol.ts。
// 生成元: index.ts の plugin.createChannel()。結合テスト integration-tests/channel-plugin.test.ts で実際に使われる。
import { ChannelBase } from '@qwen-code/channel-base';
import type {
  ChannelConfig,
  ChannelBaseOptions,
  Envelope,
  ChannelAgentBridge,
  ChannelOutputSegmentContext,
  ChannelOutputSegmentEndReason,
} from '@qwen-code/channel-base';
import WebSocket from 'ws';
import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  InboundMessage,
  OutboundMessage,
  ChunkMessage,
} from './protocol.js';

// 【補足】このチャネル固有の設定。serverWsUrl = 接続先モックサーバーの WebSocket URL（例: ws://localhost:9201）。
export interface MockPluginConfig extends ChannelConfig {
  serverWsUrl: string;
}

// 【補足】フィールド:
//   - ws: サーバーとの WebSocket 接続（未接続・切断時は null）
//   - inboundMessage: AsyncLocalStorage（非同期処理をまたいで値を引き継ぐ仕組み。Java の ThreadLocal に近い）。
//     handleInbound() の処理中に呼ばれた sendMessage() が、どの受信メッセージへの返信かを知るために使う
//   - attributedSegments: 発信元ラベルを既に付けた出力セグメントの ID。ストリーミングでは最初の断片にだけ
//     ラベルを付け、以降の断片には付けないための記録
export class MockPluginChannel extends ChannelBase {
  private ws: WebSocket | null = null;
  private serverWsUrl: string;
  private inboundMessage = new AsyncLocalStorage<{ messageId?: string }>();
  private attributedSegments = new Set<string>();

  constructor(
    name: string,
    config: MockPluginConfig & Record<string, unknown>,
    bridge: ChannelAgentBridge,
    options?: ChannelBaseOptions,
  ) {
    super(name, config, bridge, options);
    this.serverWsUrl = config.serverWsUrl;
  }

  // 【補足】サーバーに接続し、open で resolve する。イベントハンドラー:
  //   - message: JSON を解析し、type が 'inbound' なら受信処理へ（不正な JSON は無視）
  //   - close: ws を null に戻す（以後の送信はスキップされる）
  //   - error: 接続確立前のエラーなら connect() を reject（確立後のエラーは close で扱う）
  // 【推測】再接続処理は持たない（サンプルのため最小構成にしている）。
  async connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.ws = new WebSocket(this.serverWsUrl);

      this.ws.on('open', () => {
        resolve();
      });

      this.ws.on('message', (data: Buffer) => {
        try {
          const msg = JSON.parse(data.toString()) as InboundMessage;
          if (msg.type === 'inbound') {
            this.onInboundMessage(msg);
          }
        } catch {
          // ignore parse errors
          // JSON の解析エラーは無視する
        }
      });

      this.ws.on('close', () => {
        this.ws = null;
      });

      this.ws.on('error', (err: Error) => {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
          reject(err);
        }
      });
    });
  }

  // 【補足】受信メッセージをチャネル共通の Envelope に変換して ChannelBase に渡す。
  // サンプルなので常に 1 対 1（isGroup: false）として扱う。handleInbound の完了は待たない
  // （WebSocket のイベントハンドラーをエージェント処理の間ブロックしないため）。
  private onInboundMessage(msg: InboundMessage): void {
    const envelope: Envelope = {
      channelName: this.name,
      senderId: msg.senderId,
      senderName: msg.senderName,
      chatId: msg.chatId,
      text: msg.text,
      messageId: msg.messageId,
      isGroup: false,
      isMentioned: false,
      isReplyToBot: false,
    };

    this.handleInbound(envelope).catch(() => {
      // errors handled internally by ChannelBase
      // エラーは ChannelBase 内部で処理済み
    });
  }

  // 【補足】エージェント応答のストリーミング断片ごとに ChannelBase から呼ばれる。
  // セグメント（タスク等の出力のまとまり）に発信元ラベルがあれば、そのセグメントの最初の断片にだけ付ける。
  // messageId は元の受信メッセージ ID（サーバー側で保留中リクエストとの対応付けに使う）。
  protected override onResponseChunk(
    chatId: string,
    chunk: string,
    sessionId: string,
    segment?: ChannelOutputSegmentContext,
  ): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    let text = chunk;
    if (
      segment?.sourceLabel &&
      !this.attributedSegments.has(segment.segmentId)
    ) {
      const attributed = this.formatAttributedText(chunk, segment.sourceLabel);
      if (attributed !== chunk) {
        text = attributed;
        this.attributedSegments.add(segment.segmentId);
      }
    }

    const msg: ChunkMessage = {
      type: 'chunk',
      messageId:
        segment?.messageId ?? this.getResponseMessageId(sessionId) ?? 'unknown',
      chatId,
      text,
    };
    this.ws.send(JSON.stringify(msg));
  }

  // 【補足】出力セグメントの終了時にラベル付与の記録を消し、基底クラスの処理に委ねる。
  protected override onOutputSegmentEnd(
    chatId: string,
    sessionId: string,
    segment: ChannelOutputSegmentContext,
    reason: ChannelOutputSegmentEndReason,
  ): void | Promise<void> {
    this.attributedSegments.delete(segment.segmentId);
    return super.onOutputSegmentEnd(chatId, sessionId, segment, reason);
  }

  // 【補足】最終応答を 'outbound' として送る。サーバーはこれを受け取って HTTP 応答/Promise を完了させる。
  // finally でラベル付与の記録を必ず消す（送信失敗時もメモリに残さない）。
  protected override async onResponseComplete(
    chatId: string,
    fullText: string,
    sessionId: string,
    segment?: ChannelOutputSegmentContext,
  ): Promise<void> {
    try {
      this.sendOutbound(
        chatId,
        segment?.sourceLabel
          ? this.formatAttributedText(fullText, segment.sourceLabel)
          : fullText,
        segment?.messageId ?? this.getResponseMessageId(sessionId),
      );
    } finally {
      if (segment?.sourceLabel) {
        this.attributedSegments.delete(segment.segmentId);
      }
    }
  }

  // 【補足】ChannelBase の汎用送信（コマンド応答やエラー通知など）。AsyncLocalStorage から現在処理中の
  // 受信メッセージ ID を取り出して紐付ける。
  async sendMessage(chatId: string, text: string): Promise<void> {
    this.sendOutbound(chatId, text, this.inboundMessage.getStore()?.messageId);
  }

  private sendOutbound(chatId: string, text: string, messageId?: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }

    const outbound: OutboundMessage = {
      type: 'outbound',
      messageId: messageId ?? 'unknown',
      chatId,
      text,
    };

    this.ws.send(JSON.stringify(outbound));
  }

  disconnect(): void {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  // 【補足】基底の handleInbound() を AsyncLocalStorage.run() の中で実行し、その処理中（await の先を含む）は
  // getStore() で受信メッセージ ID を取得できるようにする。
  override async handleInbound(envelope: Envelope): Promise<void> {
    await this.inboundMessage.run({ messageId: envelope.messageId }, async () =>
      super.handleInbound(envelope),
    );
  }
}
