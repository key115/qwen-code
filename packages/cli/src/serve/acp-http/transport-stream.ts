/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP-over-HTTP トランスポートで使う「下り（デーモン→クライアント）ストリーム」の
// 共通インターフェースを定義する。実装は SSE 版の sse-stream.ts（SseStream）と WebSocket 版の
// ws-stream.ts（WsStream）の 2 つ。利用側は connection-registry.ts の AcpConnection（接続ストリーム／
// セッションストリームとして保持し、フレーム送信に使う）と dispatch.ts（DeliveryResult を参照）。
// トランスポートの差（SSE か WS か）をここで吸収し、上位ロジックはどちらでも同じコードで送信できる。

/**
 * Transport-agnostic stream interface consumed by `AcpConnection`.
 * Both `SseStream` (HTTP SSE) and `WsStream` (WebSocket) implement this.
 *
 * 日本語
 * `AcpConnection` が利用する、トランスポートに依存しないストリームのインターフェース。
 * `SseStream`（HTTP SSE）と `WsStream`（WebSocket）の両方がこれを実装する。
 *
 * 【補足】DeliveryResult は 1 フレームの送信結果を表す文字列リテラルのユニオン型
 * （Java の enum に近いが、実体はただの文字列）。
 *   - 'delivered'       : ソケットへの書き込みが完了した。
 *   - 'outcome_unknown' : 書き込み途中でソケットが閉じた／エラーになり、相手に届いたか不明。
 *   - 'closed'          : 書き込み開始前に既にストリームが閉じていた（確実に未送信）。
 *   - 'failed'          : 書き込み処理自体が例外などで失敗した。
 * 上位（connection-registry.ts）はこの区別を使い、再送してよいか（確実に未送信か）を判断する。
 */
export type DeliveryResult =
  | 'delivered'
  | 'outcome_unknown'
  | 'closed'
  | 'failed';

// 【補足】ストリームを閉じるときの理由。WebSocket の close コード（例: 1000 正常終了、1011 内部エラー）と
// 理由文字列に対応する。SSE 実装（SseStream.close）は引数を受け取らず無視する。
export interface TransportCloseReason {
  code: number;
  reason: string;
}

// 【補足】`kind` は実装種別の判別子（discriminator）。connection-registry.ts のスナップショット集計
// （sseStreams / wsStreams の数）などで、どちらのトランスポートかを見分けるのに使う。
export interface TransportStream {
  readonly kind: 'sse' | 'ws';
  /**
   * Serialize one frame. `id` is the bus event id (`BridgeEvent.id`) used as
   * the SSE `id:` resume cursor — present only for ring-backed session events,
   * omitted for JSON-RPC responses and synthetic terminal frames. The
   * WebSocket transport ignores it (stateful connection, no SSE replay).
   *
   * 日本語
   * 1 フレームをシリアライズして送る。`id` はバス（EventBus）のイベント ID（`BridgeEvent.id`）で、
   * SSE の `id:` 行（再接続時の再開カーソル）として使われる。リングバッファに保持される
   * セッションイベントにだけ付き、JSON-RPC の応答や合成された終端フレームには付かない。
   * WebSocket 実装はこれを無視する（ステートフルな接続で、SSE のリプレイ機構が無いため）。
   */
  send(message: unknown, id?: number): Promise<void>;
  // 【補足】シリアライズ済みのバイト列を送る版。connection-registry.ts は JSON 化を 1 回だけ行い
  // （バッファ予算の計算にバイト長が必要なため）、その結果をこちらで送る。send() と違い、
  // 送信結果（DeliveryResult）を返すので、配送できたかどうかを呼び出し元が判断できる。
  sendSerialized(payload: Buffer, id?: number): Promise<DeliveryResult>;
  close(reason?: TransportCloseReason): void;
  readonly isClosed: boolean;
}
