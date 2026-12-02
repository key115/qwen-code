/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebSocket } from 'ws';
import { writeStderrLineSafe } from '../../utils/stdioHelpers.js';
import type {
  DeliveryResult,
  TransportCloseReason,
  TransportStream,
} from './transport-stream.js';

// 【補足】このファイルの役割: ACP の WebSocket トランスポート用の下り送信ストリーム（TransportStream 実装）。
// index.ts の WS 'upgrade' 処理で、クライアントが initialize を送った時点で `new WsStream(ws, ...)` が作られ、
// connection-registry.ts の AcpConnection.attachConnStream() に接続ストリームとして登録される。
// WS では 1 本のソケットが接続ストリームと全セッションストリームを兼ねる（SSE はセッションごとに別 GET）。
// 主な責務:
//   1. 送信の直列化（writeChain で前の送信完了を待ってから次を送る）
//   2. 15 秒ごとの ping/pong による死活監視（pong が返らなければ close）
//   3. close 時のコールバック（onClose）で上位の接続後始末を起動
// SSE 版は sse-stream.ts。共通インターフェースは transport-stream.ts。

// 【補足】`implements TransportStream` は Java の implements と同じく、インターフェースの実装を
// コンパイル時に検査する（TypeScript は構造的型付けなので、無くても形が合えば代入は可能）。
export class WsStream implements TransportStream {
  // 【補足】`as const` により型が string ではなくリテラル型 'ws' になる（TransportStream.kind の
  // 'sse' | 'ws' に適合させるため）。
  readonly kind = 'ws' as const;

  private writeChain: Promise<void> = Promise.resolve();
  private _closed = false;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  // 【補足】送信中（ws.send のコールバック待ち）の各 Promise を「途中で close された」として
  // 決着させるための関数の集合。close() 時に全部呼び、待ちっぱなしの Promise が残らないようにする。
  private readonly activeSendClosers = new Set<() => void>();

  // 【補足】`private readonly ws: WebSocket` のようにコンストラクタ引数へ修飾子を付けると、
  // 同名のフィールド宣言と代入が自動で行われる（TypeScript の parameter properties。Java には無い省略記法）。
  // onClose: ストリームが閉じたときに 1 回だけ呼ばれる（index.ts では接続の削除や猶予付き切り離しを行う）。
  // onHeartbeat: ハートビートごとに呼ばれる（index.ts では conn.touch() でアイドル TTL を延長する）。
  constructor(
    private readonly ws: WebSocket,
    private readonly onClose?: () => void,
    private readonly onHeartbeat?: () => void,
  ) {
    ws.on('close', () => this.close());
    ws.on('error', (err) => {
      this.close();
      writeStderrLineSafe(
        `qwen serve: /acp WS error: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    // 【補足】ping/pong による死活監視。15 秒ごとに ping を送り、次の周期までに pong が来なければ
    // 相手が応答不能（ネットワーク断・ハング）とみなして close する。`alive` はクロージャで共有される
    // ローカル変数（Java の匿名クラスと違い、キャプチャした変数を書き換えられる）。
    let alive = true;
    ws.on('pong', () => {
      alive = true;
    });
    this.heartbeat = setInterval(() => {
      if (this._closed) return;
      if (!alive) {
        this.close();
        return;
      }
      alive = false;
      try {
        this.onHeartbeat?.();
      } catch {
        /* swallow — heartbeat callback must not crash the interval */
        /* （例外は握りつぶす — ハートビートのコールバックがインターバル処理を壊してはならない） */
      }
      try {
        this.ws.ping();
      } catch {
        /* socket may be gone */
        /* （ソケットが既に無くなっている可能性がある） */
      }
    }, 15_000);
    // 【補足】unref() はこのタイマーだけが残っていても Node.js プロセスの終了を妨げないようにする指定。
    this.heartbeat.unref();
  }

  // `_id` (bus event id) is accepted for `TransportStream` parity but ignored:
  // WebSocket is a stateful connection with no SSE `Last-Event-ID` replay
  // (matches `AcpWsTransport.supportsReplay = false`).
  //
  // 日本語
  // `_id`（バスのイベント ID）は `TransportStream` とシグネチャを揃えるために受け取るだけで使わない。
  // WebSocket はステートフルな接続で、SSE の `Last-Event-ID` によるリプレイが無いため
  // （`AcpWsTransport.supportsReplay = false` と整合）。
  // 【補足】引数名の先頭 `_` は「意図的に未使用」を示す慣習で、未使用変数の lint 警告を避ける。
  send(message: unknown, _id?: number): Promise<void> {
    const data = JSON.stringify(message);
    return this.enqueueSend(data).then(() => undefined);
  }

  // 【補足】Buffer をそのまま ws.send すると既定ではバイナリフレームになるため、
  // `{ binary: false }` を指定してテキストフレーム（JSON 文字列）として送る。
  sendSerialized(data: Buffer, _id?: number): Promise<DeliveryResult> {
    return this.enqueueSend(data, { binary: false });
  }

  // 【補足】送信を writeChain（Promise チェーン）に繋いで直列化する。手順:
  //   1. 前の送信が終わってから実行する（then で連結）。
  //   2. 既に close 済みなら 'closed'、ソケットが OPEN でなければ 'closed'（確実に未送信）。
  //   3. ws.send のコールバックでエラー無しなら 'delivered'、エラーなら 'outcome_unknown' として close。
  //   4. 送信中に close() されたら activeSendClosers 経由で 'outcome_unknown' に決着させる。
  //   5. ws.send 自体が同期例外を投げたら 'failed'。チェーン側で検知して close + ログ出力する。
  // `settled` フラグで、送信コールバックと close() 経由の決着のうち最初の 1 回だけを有効にする
  // （例: close() で 'outcome_unknown' に決着した後に送信コールバックが遅れて呼ばれても、結果も
  // activeSendClosers の後片付けも 1 回目のまま）。
  private enqueueSend(
    data: string | Buffer,
    options?: { binary: boolean },
  ): Promise<DeliveryResult> {
    const next = this.writeChain
      .then(
        () =>
          new Promise<DeliveryResult>((resolve) => {
            if (this._closed) {
              resolve('closed');
              return;
            }
            let settled = false;
            const settle = (result: DeliveryResult) => {
              if (settled) return;
              settled = true;
              this.activeSendClosers.delete(onSocketClose);
              resolve(result);
            };
            const onSocketClose = () => settle('outcome_unknown');
            const callback = (err?: Error) => {
              settle(err ? 'outcome_unknown' : 'delivered');
              if (err) this.close();
            };
            if (this.ws.readyState !== this.ws.OPEN) {
              settle('closed');
              return;
            }
            this.activeSendClosers.add(onSocketClose);
            try {
              if (options) this.ws.send(data, options, callback);
              else this.ws.send(data, callback);
            } catch {
              settle('failed');
            }
          }),
      )
      .catch(() => 'failed' as const);
    this.writeChain = next.then((result) => {
      if (result === 'failed' && !this._closed) {
        this.close();
        writeStderrLineSafe('qwen serve: /acp WS write failed');
      }
    });
    return next;
  }

  get isClosed(): boolean {
    return this._closed;
  }

  // 【補足】冪等（何度呼んでも 1 回目だけ有効）なクローズ処理。送信待ちを決着させ、ハートビートを止め、
  // ソケットがまだ OPEN なら close フレームを送り（既定コード 1000 = 正常終了）、最後に onClose を呼ぶ。
  // ws の 'close'/'error' イベント、pong 途絶、送信失敗、上位（connection-registry.ts）からの明示的な
  // 切断のいずれからも呼ばれる。`??` は左辺が null/undefined のときだけ右辺を使う演算子。
  close(closeReason?: TransportCloseReason): void {
    if (this._closed) return;
    this._closed = true;
    for (const settle of this.activeSendClosers) settle();
    if (this.heartbeat) clearInterval(this.heartbeat);
    try {
      if (this.ws.readyState === this.ws.OPEN) {
        this.ws.close(closeReason?.code ?? 1000, closeReason?.reason);
      }
    } catch {
      /* socket gone */
      /* （ソケットは既に無い） */
    }
    // 【補足】onClose が例外を投げても、ここは ws のイベントハンドラ内から呼ばれ得るため、
    // 例外を外へ漏らさずログに残すだけにする（プロセスのクラッシュ防止）。
    try {
      this.onClose?.();
    } catch (err) {
      writeStderrLineSafe(
        `qwen serve: /acp WS onClose threw: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
