/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Response } from 'express';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import type { DeliveryResult, TransportStream } from './transport-stream.js';

/**
 * A long-lived Server-Sent-Events writer for the ACP-over-HTTP transport.
 *
 * Unlike the REST `/session/:id/events` stream (qwen event envelopes), the
 * ACP transport carries raw JSON-RPC 2.0 objects as the SSE `data:` payload
 * — one object per frame. The RFD keeps these streams open for the life of
 * the connection/session, so the writer must:
 *   - serialize writes through a single chain (heartbeat can't interleave),
 *   - respect backpressure (`res.write` → false ⇒ await `drain`),
 *   - emit periodic comment heartbeats to keep NAT/proxies alive.
 *
 * This mirrors the battle-tested pattern in `server.ts`'s SSE handler,
 * including the optional ring-buffer `id:` sequencing that drives
 * `Last-Event-ID` resume (see `docs/design/daemon-acp-http/sse-resumable-stream.md`).
 *
 * 日本語
 * ACP-over-HTTP トランスポート用の、長時間開き続ける Server-Sent Events（SSE）書き込み器。
 *
 * REST の `/session/:id/events` ストリーム（qwen 独自のイベントエンベロープ）と異なり、ACP トランスポートは
 * 生の JSON-RPC 2.0 オブジェクトを SSE の `data:` ペイロードとして運ぶ（1 フレームに 1 オブジェクト）。
 * RFD ではこれらのストリームを接続／セッションの存続期間中ずっと開いたままにするため、書き込み器は次を満たす必要がある:
 *   - 書き込みを単一のチェーンで直列化する（ハートビートが途中に割り込まない）
 *   - バックプレッシャー（backpressure）を尊重する（`res.write` が false ⇒ `drain` を待つ）
 *   - NAT やプロキシの接続を維持するため、定期的にコメント行のハートビートを送る
 *
 * これは `server.ts` の SSE ハンドラーで実績のあるパターンを踏襲しており、`Last-Event-ID` による
 * 再開を実現するリングバッファ由来の `id:` 採番（任意）も含む
 * （`docs/design/daemon-acp-http/sse-resumable-stream.md` を参照）。
 *
 * 【補足】生成元は index.ts の handleAcpGet()（GET /acp）。Acp-Session-Id ヘッダーが無ければ
 * 接続単位のストリーム、あればセッション単位のストリームとして作られ、connection-registry.ts の
 * AcpConnection.attachConnStream()/attachSessionStream() に登録される。SSE の 1 フレームは
 * `id: 42\n` `data: {...}\n` `\n` のような行の並びで、空行がフレームの終端になる。
 */
export class SseStream implements TransportStream {
  readonly kind = 'sse' as const;

  // 【補足】書き込みの直列化に使う Promise チェーン。新しい書き込みは常にこの末尾に繋がれる。
  private writeChain: Promise<void> = Promise.resolve();
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  // 【補足】open() で req/res に登録したイベントリスナー。close() で取り外すために保持する。
  private cleanupFn: (() => void) | undefined;
  // 【補足】書き込み中（doWrite の Promise）を「閉じられた」として決着させる関数の集合。
  // close() で全部呼び、drain を永遠に待つ Promise が残らないようにする。
  private readonly activeWriteClosers = new Set<() => void>();

  // 【補足】res: Express のレスポンス（HTTP 接続を開いたまま書き込み続ける）。
  // onClose: ストリームが閉じたときに 1 回だけ呼ばれる（index.ts では猶予付きの接続回収や
  // セッションの AbortController.abort() を行う）。
  constructor(
    private readonly res: Response,
    private readonly onClose?: () => void,
    /**
     * Fired on each heartbeat tick while the stream is open. Used to mark the
     * connection active so a long-running prompt that emits no intermediate
     * frames for >30 min isn't reaped by the idle-TTL sweep.
     *
     * 日本語
     * ストリームが開いている間、ハートビートの各周期で呼ばれる。接続をアクティブとしてマークし、
     * 30 分以上途中フレームを出さない長時間のプロンプトがアイドル TTL の掃除で回収されないようにする。
     */
    private readonly onHeartbeat?: () => void,
  ) {}

  // 【補足】ヘッダーの意味: text/event-stream で SSE であることを示し、no-cache/no-transform で
  // キャッシュや圧縮変換を禁止、X-Accel-Buffering: no で nginx 等のリバースプロキシのバッファリングを無効化する。
  // `retry: 3000` はクライアント（EventSource）に「切断時は 3 秒後に再接続せよ」と伝える。
  // `: hb` のようにコロンで始まる行は SSE のコメントで、クライアントには無視されるが接続維持に役立つ。
  /** Write SSE headers + retry hint and start the heartbeat. （SSE のヘッダーと再接続間隔のヒントを書き込み、ハートビートを開始する） */
  open(): void {
    this.res.status(200);
    this.res.setHeader('Content-Type', 'text/event-stream');
    this.res.setHeader('Cache-Control', 'no-cache, no-transform');
    this.res.setHeader('Connection', 'keep-alive');
    this.res.setHeader('X-Accel-Buffering', 'no');
    this.res.flushHeaders();
    void this.writeRaw('retry: 3000\n\n');

    this.heartbeat = setInterval(() => {
      if (this.closed) return;
      this.onHeartbeat?.();
      void this.writeRaw(': hb\n\n');
    }, 15_000);
    this.heartbeat.unref();

    // 【補足】クライアント切断（req 'close'）、レスポンス終了・エラーのいずれでも close() する。
    this.cleanupFn = () => this.close();
    this.res.req.on('close', this.cleanupFn);
    this.res.on('close', this.cleanupFn);
    this.res.on('error', this.cleanupFn);
    this.res.on('finish', this.cleanupFn);
  }

  /**
   * Serialize a JSON-RPC message as one SSE frame. When `id` is supplied
   * (a bus event id) prepend an `id:` line so an EventSource/SSE client
   * tracks it and resends it as `Last-Event-ID` on reconnect — the resume
   * cursor for ring replay. Omitted for JSON-RPC responses and synthetic
   * terminal frames (no bus id), matching REST `formatSseFrame`.
   *
   * 日本語
   * JSON-RPC メッセージを 1 つの SSE フレームとしてシリアライズする。`id`（バスのイベント ID）が
   * 渡された場合は `id:` 行を先頭に付け、EventSource/SSE クライアントがそれを記録して再接続時に
   * `Last-Event-ID` として送り返せるようにする（リングリプレイの再開カーソル）。JSON-RPC の応答や
   * 合成された終端フレーム（バス ID が無い）では省略する。REST の `formatSseFrame` と同じ挙動。
   */
  send(message: unknown, id?: number): Promise<void> {
    const payload = Buffer.from(JSON.stringify(message), 'utf8');
    return this.sendSerialized(payload, id).then(() => undefined);
  }

  // 【補足】1 フレームを `id:`（任意）→ `data: ` → ペイロード → `\n\n` の順に書き込む。
  // 4 回の書き込みは 1 つの enqueueWrite の中で連続して行うので、ハートビートなど他の書き込みが
  // フレームの途中に割り込むことはない。途中で失敗したら 'closed' を返す（最後の `\n\n` の結果だけは
  // 'outcome_unknown' などをそのまま返す: 本体は書けているので届いた可能性があるため）。
  sendSerialized(payload: Buffer, id?: number): Promise<DeliveryResult> {
    const idLine = id !== undefined ? `id: ${id}\n` : '';
    return this.enqueueWrite(async () => {
      if (this.closed || this.res.writableEnded) return 'closed';
      if (idLine && (await this.doWrite(idLine)) !== 'delivered') {
        return 'closed';
      }
      if ((await this.doWrite('data: ')) !== 'delivered') return 'closed';
      if ((await this.doWrite(payload)) !== 'delivered') return 'closed';
      const suffix = await this.doWrite('\n\n');
      if (suffix !== 'delivered') return suffix;
      return 'delivered';
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  // 【補足】冪等なクローズ処理: 書き込み待ちを決着 → ハートビート停止 → リスナー解除 →
  // レスポンス終了（res.end）→ onClose 通知、の順。TransportStream の close(reason) と違い引数は取らない
  // （SSE には WS の close コードに相当するものが無い。TypeScript では引数の少ない関数も代入互換）。
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const settle of this.activeWriteClosers) settle();
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.cleanupFn) {
      this.res.req.off('close', this.cleanupFn);
      this.res.off('close', this.cleanupFn);
      this.res.off('error', this.cleanupFn);
      this.res.off('finish', this.cleanupFn);
      this.cleanupFn = undefined;
    }
    try {
      if (!this.res.writableEnded) this.res.end();
    } catch {
      // socket already gone — nothing to flush
      // ソケットは既に無い — 送り出すものは何もない
    }
    // Guard `onClose`: `close()` can run inside a socket `'error'`/`'close'`
    // event handler, and a throwing callback there would escape into Node's
    // emitter stack (potential crash). Swallow + log instead.
    //
    // 日本語
    // `onClose` を保護する: `close()` はソケットの `'error'`/`'close'` イベントハンドラー内で実行され得るため、
    // そこでコールバックが例外を投げると Node のイベントエミッターのスタックへ漏れ出す（クラッシュの恐れ）。
    // 代わりに握りつぶしてログに残す。
    try {
      this.onClose?.();
    } catch (err) {
      writeStderrLine(
        `qwen serve: /acp SSE onClose threw: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  // 【補足】`retry:` 行やハートビートのコメント行など、フレーム以外の生データを書く内部用ヘルパー。
  private writeRaw(chunk: string | Buffer): Promise<void> {
    return this.enqueueWrite(() => this.doWrite(chunk)).then(() => undefined);
  }

  // 【補足】書き込み処理を writeChain の末尾に繋いで直列化する。`then(run, run)` と成功・失敗の
  // 両方で run を渡しているので、前の書き込みが失敗してもチェーンが止まらず次が実行される。
  // 呼び出し元へ返す Promise は reject せず、例外は 'failed' に変換される。
  private enqueueWrite(
    write: () => Promise<DeliveryResult>,
  ): Promise<DeliveryResult> {
    const run = () => write();
    const next = this.writeChain.then(run, run);
    // The stream OWNS write-failure handling: callers fire-and-forget
    // (`void stream.send(...)`), so a broken socket would otherwise leave a
    // zombie stream (heartbeats firing, no events delivered, no log). On the
    // first failure, log once and close so the subscription tears down.
    //
    // 日本語
    // 書き込み失敗の処理はストリーム自身が責任を持つ: 呼び出し元は結果を待たずに投げっぱなし
    // （`void stream.send(...)`）なので、そうしないと壊れたソケットがゾンビストリーム（ハートビートは動くが、
    // イベントは届かず、ログも出ない）として残ってしまう。最初の失敗で一度だけログを出して close し、
    // 購読（subscription）を後始末させる。
    this.writeChain = next
      .then(() => undefined)
      .catch((err: unknown) => {
        if (!this.closed) {
          writeStderrLine(
            `qwen serve: /acp SSE write failed, closing stream: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          this.close();
        }
        return undefined;
      });
    return next.catch(() => 'failed');
  }

  // 【補足】1 チャンクを res.write し、本当に書き終わるまで待つ Promise を返す。完了条件は次の 3 つが揃うこと:
  //   (a) res.write が戻った（writeReturned が設定済み）
  //   (b) write のコールバックがエラー無しで呼ばれた（callbackDone）
  //   (c) write が false（内部バッファが一杯 = バックプレッシャー）を返した場合は 'drain' イベントが来た（drainDone）
  // 途中で 'close'/'finish' が来たら、write 前なら 'closed'（確実に未送信）、write 後なら
  // 'outcome_unknown'（届いたか不明）で決着する。'error' や write の同期例外は reject になり、
  // enqueueWrite 側で 'failed' に変換されつつストリームが閉じられる。
  // `settled` フラグと cleanup() で、リスナーの付けっぱなしや二重決着を防いでいる。
  private doWrite(chunk: string | Buffer): Promise<DeliveryResult> {
    return new Promise<DeliveryResult>((resolve, reject) => {
      if (this.closed || this.res.writableEnded) {
        resolve('closed');
        return;
      }
      let settled = false;
      let callbackDone = false;
      let drainDone = false;
      let writeReturned: boolean | undefined;
      const cleanup = () => {
        this.activeWriteClosers.delete(onCloseEv);
        this.res.off('drain', onDrain);
        this.res.off('close', onCloseEv);
        this.res.off('finish', onCloseEv);
        this.res.off('error', onErrorEv);
      };
      const settle = (result: DeliveryResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };
      const finishIfReady = () => {
        if (writeReturned !== undefined && callbackDone && drainDone) {
          settle('delivered');
        }
      };
      const onDrain = () => {
        drainDone = true;
        finishIfReady();
      };
      const onCloseEv = () => {
        settle(writeReturned === undefined ? 'closed' : 'outcome_unknown');
      };
      const onErrorEv = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      this.res.once('close', onCloseEv);
      this.res.once('finish', onCloseEv);
      this.res.once('error', onErrorEv);
      this.activeWriteClosers.add(onCloseEv);
      try {
        writeReturned = this.res.write(chunk, (err?: Error | null) => {
          if (err) {
            onErrorEv(err);
            return;
          }
          callbackDone = true;
          finishIfReady();
        });
      } catch (err) {
        onErrorEv(err as Error);
        return;
      }
      if (settled) return;
      if (!writeReturned) {
        this.res.once('drain', onDrain);
      } else {
        drainDone = true;
      }
      finishIfReady();
      // 【補足】write の最中（同期的に）close された場合の取りこぼし対策。既に決着済みなら何もしない。
      if (this.closed || this.res.writableEnded) onCloseEv();
    });
  }
}
