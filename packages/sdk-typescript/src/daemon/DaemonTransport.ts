/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonEvent } from './types.js';

// 【補足】このファイルの役割: SDK（DaemonClient）とデーモン（qwen serve）の間の
// 「通信手段（トランスポート）」を差し替え可能にするためのインターフェース定義。
// Java でいえば Strategy パターンのインターフェースに相当する。実装クラスは:
//   - RestSseTransport.ts: 既定。素の HTTP REST + SSE（Server-Sent Events）でイベント購読。
//   - AcpHttpTransport.ts: ACP（JSON-RPC）を HTTP で運ぶ。
//   - AcpWsTransport.ts: ACP（JSON-RPC）を WebSocket で運ぶ。
// DaemonClient.ts は常にこのインターフェース越しに fetch()/subscribeEvents() を呼ぶので、
// どの実装でも DaemonClient 側の処理フローは変わらない。

// ---------------------------------------------------------------------------
// Transport abstraction layer
// ---------------------------------------------------------------------------
// （訳）トランスポート抽象化レイヤー

/**
 * Options for {@link DaemonTransport.fetch}. Mirrors the subset of
 * per-call tuning knobs that `DaemonClient.fetchWithTimeout` supports.
 *
 * 日本語
 * {@link DaemonTransport.fetch} のオプション。`DaemonClient.fetchWithTimeout` が
 * 呼び出しごとに調整できる項目のうち一部をそのまま映したもの。
 */
export interface DaemonTransportFetchOptions {
  /** Per-call timeout in ms. `0` = no timeout. （呼び出しごとのタイムアウト（ミリ秒）。`0` はタイムアウト無し） */
  timeout?: number;
}

// 【補足】SSE 接続を（再）確立した理由。診断（ログ・デーモン側の統計）専用で、処理には影響しない。
// 'initial' = 初回接続、'resume' = 切断後の再開、'prompt_restart' = プロンプト送信に伴う張り直し、
// 'stream_end' = ストリームがサーバー側で終わった後の再接続、'transport_error' = 通信エラー後、
// 'state_resync' = 状態の再同期要求（state_resync_required）を受けた後、'unknown' = 不明。
// 【補足】TypeScript の文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列。
export type DaemonSseConnectReason =
  | 'initial'
  | 'resume'
  | 'prompt_restart'
  | 'stream_end'
  | 'transport_error'
  | 'state_resync'
  | 'unknown';

/**
 * Options for {@link DaemonTransport.subscribeEvents}. Mirrors
 * `DaemonClient.SubscribeOptions` — the transport layer consumes
 * these to build the appropriate wire representation (SSE query
 * params, JSON-RPC params, etc.).
 *
 * 日本語
 * {@link DaemonTransport.subscribeEvents} のオプション。`DaemonClient.SubscribeOptions` を
 * 映したもので、トランスポート層はこれを使って通信路上の表現（SSE のクエリパラメータ、
 * JSON-RPC の params など）を組み立てる。
 */
export interface DaemonTransportSubscribeOptions {
  /** Resume from after this event id (`Last-Event-ID` for REST/SSE). （このイベント ID の次から再開する。REST/SSE では `Last-Event-ID` ヘッダーになる） */
  lastEventId?: number;
  /**
   * Epoch token of the bus that produced {@link lastEventId}. Sent as the
   * `X-Qwen-Event-Epoch` request header alongside `Last-Event-ID`; a daemon
   * whose bus epoch differs forces a `state_resync_required` (reason
   * `epoch_reset`, detail `epoch_mismatch`) instead of resuming from a
   * stale cursor. Ignored when {@link lastEventId} is absent.
   *
   * 日本語
   * {@link lastEventId} を発行したイベントバスのエポック（世代）トークン。
   * `Last-Event-ID` と一緒に `X-Qwen-Event-Epoch` リクエストヘッダーとして送る。
   * デーモン側のバスのエポックが異なる場合（例: デーモンが再起動してイベント ID が振り直された）、
   * 古いカーソルから再開するのではなく `state_resync_required`（reason `epoch_reset`、
   * detail `epoch_mismatch`）を強制する。{@link lastEventId} が無いときは無視される。
   */
  epoch?: string;
  /**
   * Invoked with the daemon's current epoch token when the transport learns
   * it from the `X-Qwen-Event-Epoch` response header. Callers persist it and
   * hand it back via {@link epoch} on reconnect.
   *
   * 日本語
   * トランスポートが `X-Qwen-Event-Epoch` レスポンスヘッダーからデーモンの現在のエポックを
   * 知ったときに呼ばれる。呼び出し側はこれを保存し、再接続時に {@link epoch} として渡し返す。
   */
  onEpoch?: (epoch: string) => void;
  /** Per-subscriber backlog cap (SSE `?maxQueued=N`). （購読者ごとの未送信イベントの上限。SSE の `?maxQueued=N`） */
  maxQueued?: number;
  /** Client identity used by REST/SSE. Ignored by ACP transports. （REST/SSE で使うクライアント識別子。ACP トランスポートでは無視） */
  clientId?: string;
  /** Diagnostic-only REST/SSE connection reason. （診断専用: REST/SSE の接続理由） */
  sseConnectReason?: DaemonSseConnectReason;
  /** Diagnostic-only predecessor for the next REST/SSE stream. （診断専用: 次の REST/SSE ストリームの直前のストリーム ID） */
  previousSseStreamId?: string;
  /** Called after a REST/SSE handshake is accepted. （REST/SSE のハンドシェイクが受理された後に呼ばれる） */
  onSseStreamAccepted?: (streamId: string | undefined) => void;
  /** Called when the subscription is ready to receive session events. （購読がセッションイベントを受信できる状態になったときに呼ばれる） */
  onEventStreamReady?: () => void;
  /** Aborts the subscription cleanly. （購読をきれいに中断するためのシグナル） */
  signal?: AbortSignal;
  /**
   * Connect-phase timeout in ms. Applied to the initial request →
   * headers-received phase; the long-lived event body itself is NOT
   * timed. `0` or `undefined` = no connect timeout.
   *
   * 日本語
   * 接続フェーズのタイムアウト（ミリ秒）。最初のリクエスト送信 → レスポンスヘッダー受信までに
   * だけ適用され、その後長く続くイベントのボディ（ストリーム本体）には適用されない。
   * `0` または `undefined` なら接続タイムアウト無し。
   */
  connectTimeoutMs?: number;
}

/** Transport type discriminant. （トランスポート種別を区別するための判別子） */
export type DaemonTransportType = 'rest' | 'acp-http' | 'acp-ws';

/**
 * Pluggable transport for the daemon SDK.
 *
 * The default transport (`RestSseTransport`) speaks the existing
 * `qwen serve` REST+SSE surface. ACP transports (`AcpHttpTransport`,
 * `AcpWsTransport`) map the same URL-shaped calls to JSON-RPC over
 * HTTP or WebSocket, synthesizing standard `Response` objects so
 * `DaemonClient` needs no control-flow changes.
 *
 * 日本語
 * デーモン SDK 用の差し替え可能なトランスポート。
 *
 * 既定のトランスポート（`RestSseTransport`）は従来の `qwen serve` の REST + SSE をそのまま話す。
 * ACP トランスポート（`AcpHttpTransport`, `AcpWsTransport`）は同じ「URL 形式の呼び出し」を
 * HTTP または WebSocket 上の JSON-RPC に変換し、標準の `Response` オブジェクトを合成して返す。
 * そのため `DaemonClient` 側は制御フローを一切変えずに済む。
 */
export interface DaemonTransport {
  /** Native HTTP fetch used by REST-only daemon endpoints. （REST でしか提供されないデーモンのエンドポイント用の素の fetch） */
  readonly restFetch?: typeof globalThis.fetch;

  /**
   * Issue an HTTP-shaped request. REST transports delegate to the
   * underlying `fetch`; ACP transports translate the URL + body into
   * a JSON-RPC request and synthesize a `Response`.
   *
   * 日本語
   * HTTP 形式のリクエストを発行する。REST トランスポートは内部の `fetch` に委譲し、
   * ACP トランスポートは URL とボディを JSON-RPC リクエストに変換して `Response` を合成する。
   */
  fetch(
    url: string,
    init: RequestInit,
    opts?: DaemonTransportFetchOptions,
  ): Promise<Response>;

  /**
   * Open a session event stream. REST transports open an SSE
   * connection; ACP transports filter a shared notification stream
   * by session id.
   *
   * 日本語
   * セッションのイベントストリームを開く。REST トランスポートは SSE 接続を開き、
   * ACP トランスポートは共有の通知ストリームをセッション ID で絞り込む。
   * 【補足】戻り値の AsyncGenerator は `for await (const ev of ...)` で 1 件ずつ取り出せる
   * 非同期イテレーター（Java の Iterator の非同期版のようなもの）。
   */
  subscribeEvents(
    sessionId: string,
    opts: DaemonTransportSubscribeOptions,
  ): AsyncGenerator<DaemonEvent>;

  /** Transport family discriminant. （トランスポートの系統を示す判別子） */
  readonly type: DaemonTransportType;

  /**
   * Whether this transport supports `Last-Event-ID` replay. SSE
   * transports return `true`; WebSocket transports return `false`
   * (notifications are fire-and-forget on the WS).
   *
   * 日本語
   * `Last-Event-ID` による再送（replay）に対応しているか。SSE 系は `true`、
   * WebSocket 系は `false`（WS 上の通知は送りっぱなしで再送されない）。
   */
  readonly supportsReplay: boolean;

  /**
   * Whether the underlying connection is currently open. Stateless
   * transports (REST) always return `true`.
   *
   * 日本語
   * 下位の接続が現在開いているか。ステートレスなトランスポート（REST）は常に `true`。
   */
  readonly connected: boolean;

  /**
   * Release any underlying connection resources (WebSocket close,
   * SSE abort, etc.). Idempotent — safe to call multiple times.
   *
   * 日本語
   * 下位の接続リソース（WebSocket の close、SSE の中断など）を解放する。
   * 冪等（idempotent）なので何度呼んでも安全。
   */
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Transport errors
// （訳）トランスポートのエラー
// ---------------------------------------------------------------------------

/**
 * Thrown when an operation is attempted on a transport whose
 * connection has been closed (disposed, WS close, etc.).
 *
 * 日本語
 * 接続が閉じられた（dispose 済み、WS が close したなど）トランスポートに対して
 * 操作しようとしたときに投げられる。
 */
export class DaemonTransportClosedError extends Error {
  constructor(message?: string) {
    super(message ?? 'Transport connection closed');
    this.name = 'DaemonTransportClosedError';
  }
}
