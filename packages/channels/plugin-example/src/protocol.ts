/**
 * Shared protocol types for mock channel WebSocket communication.
 *
 * 日本語
 * モックチャネルの WebSocket 通信で共有するプロトコル型。
 * 【補足】このファイルの役割: モックサーバー（mock-server.ts）とプラグインチャネル（MockPluginChannel.ts）が
 * やり取りする JSON メッセージの型定義。実際のチャットプラットフォームの代わりに、この 3 種類で
 * 「受信 → ストリーミング断片 → 最終応答」の流れを表現する。いずれも messageId で同じ依頼に紐付く。
 */

/** Server → Plugin Channel (WebSocket) （サーバー → プラグインチャネル。ユーザーからの受信メッセージ） */
export interface InboundMessage {
  type: 'inbound';
  messageId: string;
  senderId: string;
  senderName: string;
  chatId: string;
  text: string;
}

/** Plugin Channel → Server (WebSocket) — streaming chunk （プラグインチャネル → サーバー。ストリーミングの断片） */
export interface ChunkMessage {
  type: 'chunk';
  messageId: string;
  chatId: string;
  text: string;
}

/** Plugin Channel → Server (WebSocket) — final response （プラグインチャネル → サーバー。最終応答） */
export interface OutboundMessage {
  type: 'outbound';
  messageId: string;
  chatId: string;
  text: string;
}

// 【補足】判別可能ユニオン（discriminated union）。共通の `type` プロパティの値で、どの型かを
// TypeScript が絞り込める（例: `if (msg.type === 'chunk')` の中では msg は ChunkMessage 型として扱われる）。
export type WsMessage = InboundMessage | ChunkMessage | OutboundMessage;
