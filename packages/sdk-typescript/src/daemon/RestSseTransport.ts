/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonEvent } from './types.js';
import type {
  DaemonTransport,
  DaemonTransportFetchOptions,
  DaemonTransportSubscribeOptions,
} from './DaemonTransport.js';
import { DaemonTransportClosedError } from './DaemonTransport.js';
import { DaemonHttpError } from './DaemonHttpError.js';
import { parseSseStream } from './sse.js';

// 【補足】このファイルの役割: DaemonTransport の既定実装。素の HTTP（REST）でリクエストを送り、
// セッションのイベントは SSE（Server-Sent Events: HTTP レスポンスを開きっぱなしにして
// サーバーから 1 行ずつイベントを流し込む方式）で受け取る。
// DaemonClient.ts のコンストラクタでトランスポート未指定のときに生成される。
// SSE 本体のパースは sse.ts の parseSseStream に任せ、ここでは接続の確立・ヘッダー付与・
// エラー判定・後片付け（接続の確実なクローズ）を担当する。

// Keep in sync with the daemon route's predecessor-query validator.
// （訳）デーモン側ルートの「直前ストリーム ID」クエリ検証ロジックと同期を保つこと。
// 【補足】UUID（バージョン 1〜8）形式に一致するかを見る正規表現。サーバーが返した
// ストリーム ID が想定外の形式なら採用しない（下の onSseStreamAccepted 呼び出し参照）。
const SSE_STREAM_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Default REST+SSE transport. Delegates `fetch()` to the underlying
 * `_fetch` callable and implements `subscribeEvents()` by opening an
 * SSE connection to `GET /session/:id/events`.
 *
 * This is the transport `DaemonClient` uses when no explicit transport
 * is provided — it exactly reproduces the pre-abstraction behavior.
 *
 * 日本語
 * 既定の REST + SSE トランスポート。`fetch()` は内部の `_fetch` 関数にそのまま委譲し、
 * `subscribeEvents()` は `GET /session/:id/events` への SSE 接続を開いて実装する。
 *
 * `DaemonClient` に明示的なトランスポートが渡されなかったときに使われるもので、
 * トランスポート抽象化を導入する前の振る舞いをそのまま再現している。
 */
export class RestSseTransport implements DaemonTransport {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly _fetch: typeof globalThis.fetch;
  // 【補足】現在開いている SSE 接続の AbortController 一覧。dispose() 時に全部中断するために保持する。
  private readonly activeSseRequests = new Set<AbortController>();
  private _disposed = false;

  // 【補足】`as const` を付けると型が string ではなくリテラル型 'rest' になり、
  // DaemonTransportType の判別子として使える。
  readonly type = 'rest' as const;
  readonly supportsReplay = true;
  readonly restFetch: typeof globalThis.fetch;

  constructor(
    baseUrl: string,
    token: string | undefined,
    fetchFn: typeof globalThis.fetch,
  ) {
    this.baseUrl = baseUrl;
    this.token = token;
    this._fetch = fetchFn;
    this.restFetch = fetchFn;
  }

  get connected(): boolean {
    return !this._disposed;
  }

  async fetch(
    url: string,
    init: RequestInit,
    _opts?: DaemonTransportFetchOptions,
  ): Promise<Response> {
    // 【補足】REST ではタイムアウト等のオプションは DaemonClient 側で処理済みなので、
    // ここでは dispose 済みチェックだけして素の fetch に渡す（_opts は未使用）。
    if (this._disposed) {
      throw new DaemonTransportClosedError();
    }
    return this._fetch(url, init);
  }

  /**
   * Open an SSE stream for the given session. Mirrors the inline
   * logic that previously lived in `DaemonClient.subscribeEvents`:
   *   - connect-phase timeout via AbortController
   *   - `Last-Event-ID` header
   *   - `?maxQueued=N` query param
   *   - content-type validation
   *   - delegation to `parseSseStream`
   *
   * 日本語
   * 指定セッションの SSE ストリームを開く。以前は `DaemonClient.subscribeEvents` の中に
   * 直接書かれていた処理をそのまま移したもの:
   *   - AbortController による接続フェーズのタイムアウト
   *   - `Last-Event-ID` ヘッダー
   *   - `?maxQueued=N` クエリパラメータ
   *   - content-type の検証
   *   - `parseSseStream` への委譲
   * 【補足】`async *` は非同期ジェネレーター。`yield*` で parseSseStream が生成する
   * イベントを 1 件ずつ呼び出し側の `for await` に流す。呼び出し側がループを抜けると
   * finally が実行され、接続が閉じられる。
   */
  async *subscribeEvents(
    sessionId: string,
    opts: DaemonTransportSubscribeOptions = {},
  ): AsyncGenerator<DaemonEvent> {
    if (this._disposed) {
      throw new DaemonTransportClosedError();
    }

    // Request-lifetime controller. It drives the connect-phase timeout
    // (request → headers received) AND owns teardown of the long-lived
    // SSE body: aborting it in the `finally` below releases the
    // underlying fetch/TCP connection when the consumer exits the
    // iterator for any reason (break, return, throw, or normal end),
    // even when no caller signal was supplied. Without this,
    // `reader.cancel()` alone does not reliably close the connection on
    // some runtimes (e.g. Bun), leaking the daemon-side EventBus
    // subscriber. It is also tracked in `activeSseRequests` so
    // `dispose()` can abort in-flight subscriptions. The SSE body must
    // NOT be timed out, so the connect timer only fires before headers
    // arrive.
    //
    // 日本語
    // リクエストの生存期間を管理するコントローラー。接続フェーズのタイムアウト
    // （リクエスト送信 → ヘッダー受信）を駆動すると同時に、長寿命な SSE ボディの後片付けも担う。
    // 下の `finally` でこれを abort することで、利用側がどんな理由（break, return, throw,
    // 正常終了）でイテレーターを抜けても、呼び出し側のシグナルが無い場合でも、
    // 下位の fetch / TCP 接続が解放される。これが無いと、一部のランタイム（例: Bun）では
    // `reader.cancel()` だけでは接続が確実に閉じず、デーモン側の EventBus 購読者がリークする。
    // `dispose()` から実行中の購読を中断できるよう `activeSseRequests` にも登録する。
    // SSE ボディにはタイムアウトを掛けてはいけないので、接続タイマーはヘッダー到着前にしか発火しない。
    const requestCtrl = new AbortController();
    this.activeSseRequests.add(requestCtrl);

    try {
      const headers: Record<string, string> = { Accept: 'text/event-stream' };
      if (this.token) {
        headers['Authorization'] = `Bearer ${this.token}`;
      }
      if (opts.clientId) {
        headers['X-Qwen-Client-Id'] = opts.clientId;
      }
      if (opts.lastEventId !== undefined) {
        headers['Last-Event-ID'] = String(opts.lastEventId);
        // Pair the resume cursor with the epoch of the bus that produced
        // it so a restarted daemon (new epoch) forces a resync instead of
        // resuming from a stale cursor (DAEMON-001). Meaningless without
        // a cursor, hence nested.
        //
        // 日本語
        // 再開カーソル（Last-Event-ID）には、それを発行したバスのエポックを必ず組にして送る。
        // こうするとデーモンが再起動した（エポックが変わった）場合、古いカーソルから再開せず
        // 再同期（resync）が強制される（DAEMON-001）。カーソルが無ければ意味が無いのでネストしている。
        if (opts.epoch !== undefined) {
          headers['X-Qwen-Event-Epoch'] = opts.epoch;
        }
      }

      // 【補足】呼び出し側のキャンセル（opts.signal）と内部コントローラーのどちらでも fetch を中断できるよう合成する。
      const fetchSignal = opts.signal
        ? composeAbortSignals([opts.signal, requestCtrl.signal])
        : requestCtrl.signal;

      // Build the SSE URL with optional subscription diagnostics.
      // （訳）SSE の URL を組み立てる。購読の診断情報（接続理由・直前のストリーム ID）は任意で付与。
      let url = `${this.baseUrl}/session/${encodeURIComponent(sessionId)}/events`;
      const query = new URLSearchParams();
      if (opts.maxQueued !== undefined) {
        query.set('maxQueued', String(opts.maxQueued));
      }
      if (opts.sseConnectReason !== undefined) {
        query.set('connectReason', opts.sseConnectReason);
      }
      if (opts.previousSseStreamId !== undefined) {
        query.set('previousStreamId', opts.previousSseStreamId);
      }
      const queryString = query.toString();
      if (queryString) {
        url += `?${queryString}`;
      }

      // Connect-phase timeout (request → headers received). The SSE
      // body itself is long-lived and must NOT be timed out.
      //
      // 日本語
      // 接続フェーズのタイムアウト（リクエスト → ヘッダー受信）。SSE ボディ自体は長寿命なので
      // タイムアウトさせてはいけない。
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      const connectTimeoutMs = opts.connectTimeoutMs;
      if (connectTimeoutMs && Number.isFinite(connectTimeoutMs)) {
        connectTimer = setTimeout(
          () =>
            requestCtrl.abort(
              new DOMException('Initial connect timed out', 'TimeoutError'),
            ),
          connectTimeoutMs,
        );
        // 【補足】Node.js ではタイマーが Timeout オブジェクトになり、unref() すると
        // 「このタイマーだけが残っている」状況でもプロセス終了を妨げない。ブラウザでは数値なので呼ばない。
        if (
          typeof connectTimer === 'object' &&
          connectTimer &&
          'unref' in connectTimer
        ) {
          (connectTimer as { unref: () => void }).unref();
        }
      }

      let res: Response;
      try {
        res = await this._fetch(url, { headers, signal: fetchSignal });
      } finally {
        if (connectTimer !== undefined) clearTimeout(connectTimer);
      }

      if (!res.ok) {
        // Read the error body for the caller. （呼び出し側のためにエラーボディを読む。JSON なら解析、ダメなら文字列のまま）
        let body: unknown;
        try {
          const text = await res.text();
          try {
            body = JSON.parse(text);
          } catch {
            body = text;
          }
        } catch {
          /* body unreadable （ボディが読めない場合は undefined のまま） */
        }
        // 【補足】ボディが `{ error: "..." }` 形式ならそのメッセージを、そうでなければ "HTTP 404" 等を例外メッセージに使う。
        const detail =
          body && typeof body === 'object' && 'error' in body
            ? String((body as { error: unknown }).error)
            : `HTTP ${res.status}`;
        throw new DaemonHttpError(
          res.status,
          body,
          `GET /session/:id/events: ${detail}`,
        );
      }

      // Content-type validation — a misconfigured proxy that swallows
      // the SSE response would otherwise silently produce zero frames.
      //
      // 日本語
      // content-type の検証。SSE レスポンスを飲み込んでしまう設定ミスのプロキシがあると、
      // これが無ければイベントが 1 件も来ないまま黙って終わってしまう。
      const ct = res.headers.get('content-type') ?? '';
      if (!ct.toLowerCase().includes('text/event-stream')) {
        try {
          await res.body?.cancel();
        } catch {
          /* body already consumed or no body （既に消費済み、またはボディ無し） */
        }
        throw new DaemonHttpError(
          res.status,
          ct,
          `GET /session/:id/events: expected content-type text/event-stream, got "${ct}"`,
        );
      }

      if (!res.body) {
        throw new Error('No SSE body');
      }

      const responseStreamId = res.headers.get('x-qwen-sse-stream-id');
      opts.onSseStreamAccepted?.(
        responseStreamId && SSE_STREAM_ID_RE.test(responseStreamId)
          ? responseStreamId.toLowerCase()
          : undefined,
      );

      // Learn the daemon's current bus epoch so the caller can pair it
      // with its resume cursor on the next reconnect (DAEMON-001).
      //
      // 日本語
      // デーモンの現在のバスエポックを把握し、次回再接続時に呼び出し側が再開カーソルと
      // 組にして送れるようにする（DAEMON-001）。
      const responseEpoch = res.headers.get('x-qwen-event-epoch');
      if (responseEpoch) {
        opts.onEpoch?.(responseEpoch);
      }

      opts.onEventStreamReady?.();
      // 【補足】ここからストリームが終わる（またはシグナルで中断される）まで、パースしたイベントを順次 yield する。
      yield* parseSseStream(res.body, fetchSignal);
    } finally {
      // 【補足】どの経路で抜けても必ず接続を中断し、追跡リストから外す。
      requestCtrl.abort();
      this.activeSseRequests.delete(requestCtrl);
    }
  }

  // 【補足】トランスポートを破棄する。以後の fetch/subscribeEvents は DaemonTransportClosedError になり、
  // 実行中の SSE 接続はすべて中断される。2 回目以降の呼び出しは何もしない（冪等）。
  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    for (const requestCtrl of this.activeSseRequests) {
      requestCtrl.abort();
    }
    this.activeSseRequests.clear();
  }
}

// ---------------------------------------------------------------------------
// Minimal abort-signal composition (same logic as DaemonClient's
// `composeAbortSignals` but kept transport-local to avoid a circular
// import). REST is the only transport that needs this inline; the ACP
// transports compose differently.
// ---------------------------------------------------------------------------
//
// 日本語
// 最小限の AbortSignal 合成（DaemonClient の `composeAbortSignals` と同じロジックだが、
// 循環 import を避けるためトランスポート内にローカルで持っている）。
// これをインラインで必要とするのは REST トランスポートだけで、ACP トランスポートは別の方法で合成する。
// 【補足】手順は acpTransportUtils.ts の composeAbortSignals と同じ: AbortSignal.any があれば使い、
// 無ければ各入力シグナルに abort リスナーを張り、合成側が中断されたらリスナーを全解除する。

function composeAbortSignals(signals: AbortSignal[]): AbortSignal {
  const anyFn = (
    AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }
  ).any;
  if (typeof anyFn === 'function') return anyFn.call(AbortSignal, signals);

  const ctrl = new AbortController();
  const cleanups: Array<() => void> = [];
  const detachAll = () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      try {
        fn?.();
      } catch {
        /* swallow （解除処理の例外は無視する） */
      }
    }
  };
  for (const s of signals) {
    if (s.aborted) {
      ctrl.abort(s.reason);
      detachAll();
      return ctrl.signal;
    }
    const onAbort = () => {
      ctrl.abort(s.reason);
      detachAll();
    };
    s.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => s.removeEventListener('abort', onAbort));
  }
  ctrl.signal.addEventListener('abort', detachAll, { once: true });
  return ctrl.signal;
}
