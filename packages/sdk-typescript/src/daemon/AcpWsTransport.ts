/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: daemon（`qwen serve`）と WebSocket 1 本で ACP（JSON-RPC 2.0）通信する
// DaemonTransport 実装。DaemonClient は REST 風の URL（例: POST /session/:id/prompt）で fetch() を呼ぶが、
// このクラスがそれを acpRouteTable（acpTransportUtils.ts の matchRoute）で JSON-RPC メソッドに変換して送り、
// 応答を擬似的な HTTP Response（synthesizeResponse）に戻す。こうすることで DaemonClient 側は
// 通信方式を意識せずに済む（アダプターパターン）。
// サーバーからの通知は AcpEventDenormalizer.ts で DaemonEvent に変換し、subscribeEvents() の購読者へ配る。
// 生成元: negotiateTransport.ts / transports.ts（daemon と交渉して ACP WS が使えるときに選ばれる）【推測】。
import type { DaemonEvent } from './types.js';
import type {
  DaemonTransport,
  DaemonTransportFetchOptions,
  DaemonTransportSubscribeOptions,
} from './DaemonTransport.js';
import { DaemonTransportClosedError } from './DaemonTransport.js';
import {
  denormalizeAcpNotification,
  type JsonRpcNotification,
} from './AcpEventDenormalizer.js';
import {
  matchRoute,
  synthesizeResponse,
  jsonRpcErrorToHttpStatusWithData,
  isRecord,
} from './acpTransportUtils.js';

// ---------------------------------------------------------------------------
// JSON-RPC message types
// JSON-RPC のメッセージ型
// ---------------------------------------------------------------------------

// 【補足】JsonRpcRequest: id 付きの要求（応答が返る）。JsonRpcResponse: result か error のどちらかを持つ応答。
// PendingRequest: 応答待ちの要求を id で管理するための記録（Promise の resolve/reject を保持する）。
interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface PendingRequest {
  resolve: (value: JsonRpcResponse) => void;
  reject: (reason: Error) => void;
  signal?: AbortSignal;
  sessionId?: string;
}

// ---------------------------------------------------------------------------
// Constants
// 定数の定義
// ---------------------------------------------------------------------------

/** Maximum queued events per generator before drop-oldest. （ジェネレーターごとに溜められるイベント数の上限。超えたら最も古いものを捨てる） */
const MAX_GENERATOR_QUEUE_SIZE = 256;

/** Default timeout for the initialize handshake (ms). （initialize ハンドシェイクの既定タイムアウト（ミリ秒）） */
const INIT_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// AcpWsTransport
// AcpWsTransport（WebSocket ベースの ACP トランスポート）
// ---------------------------------------------------------------------------

/**
 * WebSocket-based ACP transport. Multiplexes all requests over a
 * single WS connection using JSON-RPC 2.0 framing.
 *
 * Lazy-init: the WebSocket connection is established on the first
 * `fetch()` call. An `initialize` JSON-RPC request is sent on connect. Daemon
 * capabilities use REST discovery, with the initialize result retained only
 * as a fallback for ACP-only deployments.
 *
 * **Browser limitation**: The browser WebSocket API does not support
 * custom headers on the upgrade request. In Node (>=22), the token
 * is passed via an `Authorization` header. In browser environments,
 * the transport connects without auth headers — callers must rely on
 * token-less loopback access or a proxy that injects auth. A future
 * enhancement may use a subprotocol or query-param based token
 * exchange for browser contexts.
 *
 * 日本語
 * WebSocket ベースの ACP トランスポート。JSON-RPC 2.0 の枠組みで、すべての要求を
 * 1 本の WS 接続に多重化（multiplex）する。
 *
 * 遅延初期化（lazy-init）: WebSocket 接続は最初の `fetch()` 呼び出し時に確立する。接続時に
 * `initialize` JSON-RPC 要求を送る。daemon の能力情報（capabilities）は REST の探索結果を使い、
 * initialize の結果は ACP 専用デプロイ向けのフォールバックとしてのみ保持する。
 *
 * **ブラウザの制限**: ブラウザの WebSocket API は、アップグレード要求にカスタムヘッダーを付けられない。
 * Node（>=22）ではトークンを `Authorization` ヘッダーで渡す。ブラウザ環境では認証ヘッダーなしで
 * 接続する — 呼び出し側はトークン不要のループバック接続か、認証を注入するプロキシに頼る必要がある。
 * 将来、サブプロトコルやクエリパラメータでトークンを渡す方式をブラウザ向けに使う可能性がある。
 */
export class AcpWsTransport implements DaemonTransport {
  private readonly wsUrl: string;
  private readonly token: string | undefined;

  private ws: WebSocket | null = null;
  private _connected = false;
  private _disposed = false;
  private nextId = 1;
  // 【補足】pending: 応答待ちの要求を JSON-RPC の id で引けるようにした表。WS は 1 本なので、
  // 届いた応答の id を見て、どの呼び出しの Promise を解決すべきかを判断する。
  private readonly pending = new Map<number, PendingRequest>();

  /**
   * Shared notification stream. Every JSON-RPC notification that
   * arrives on the WS is denormalized into a `DaemonEvent` and
   * pushed into this array of listeners. `subscribeEvents` registers
   * a per-session filter.
   *
   * 日本語
   * 共有の通知ストリーム。WS に届いた JSON-RPC 通知はすべて `DaemonEvent` に変換され、
   * このリスナー群に渡される。`subscribeEvents` はセッションごとのフィルター付きリスナーを登録する。
   * 【注意: 実装との差異】「array of listeners」とあるが、実際は Set で保持している。
   */
  private readonly notificationListeners = new Set<
    (event: DaemonEvent) => void
  >();

  /**
   * Active async generators. Aborted when the WS closes so parked
   * generators throw `DaemonTransportClosedError` instead of hanging.
   *
   * 日本語
   * 動作中の非同期ジェネレーター。WS が閉じたら中断（abort）し、待機中のジェネレーターが
   * 固まったままにならず `DaemonTransportClosedError` を投げるようにする。
   */
  private readonly _activeGenerators = new Set<AbortController>();

  /** Cached `initialize` result for `GET /capabilities`. （`GET /capabilities` 用にキャッシュした `initialize` の結果） */
  private initResult: unknown = undefined;
  // 【補足】initPromise: 接続＋initialize 処理の Promise。同時に複数の fetch が来ても接続は 1 回だけにする。
  private initPromise: Promise<void> | undefined = undefined;

  // 【補足】`as const` で type の型を文字列リテラル 'acp-ws' に固定する（DaemonTransportType のユニオンに合わせる）。
  // supportsReplay = false: Last-Event-ID による取りこぼしイベントの再送に対応しないことを示す。
  readonly type = 'acp-ws' as const;
  readonly supportsReplay = false;
  readonly restFetch: typeof globalThis.fetch;

  constructor(
    wsUrl: string,
    token?: string,
    restFetch?: typeof globalThis.fetch,
  ) {
    this.wsUrl = wsUrl;
    this.token = token;
    // Resolve globalThis.fetch lazily so the transport still constructs in
    // environments where fetch only exists later (or is injected per call).
    //
    // 日本語
    // globalThis.fetch は遅延して解決する。こうすると、fetch が後から用意される（または呼び出しごとに
    // 注入される）環境でもトランスポートを構築できる。
    this.restFetch =
      restFetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  get connected(): boolean {
    return this._connected && !this._disposed;
  }

  // 【補足】DaemonClient からの REST 風リクエストを ACP に変換して送る中心メソッド。流れ:
  // 1. WS 接続と initialize を保証する。
  // 2. URL のパスと HTTP メソッドからルート表を引き、対応する JSON-RPC メソッドを決める（無ければ 404）。
  // 3. `_capabilities` は特別扱い（REST の探索結果を優先）。
  // 4. 通知（応答なし）なら送って即 204、要求なら応答を待つ。
  // 5. JSON-RPC のエラーは HTTP ステータスに変換し、擬似 Response にして返す。
  async fetch(
    url: string,
    init: RequestInit,
    _opts?: DaemonTransportFetchOptions,
  ): Promise<Response> {
    if (this._disposed) throw new DaemonTransportClosedError();

    // Ensure WS is connected and initialized.
    // WS が接続済みかつ初期化済みであることを保証する。
    await this.ensureConnected();

    // Parse the URL to extract the path relative to the base.
    // URL を解析して、ベースからの相対パスを取り出す。
    const parsedUrl = new URL(url);
    const path = parsedUrl.pathname;

    // Parse the body if present.
    // 本文（body）があれば解析する。
    let body: unknown;
    if (typeof init.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }

    const httpMethod = (init.method ?? 'GET').toUpperCase();

    // Match against the route table.
    // ルート表と照合する。
    const match = matchRoute(path, httpMethod);
    if (!match) {
      // Unrecognized route — fall through with an error response.
      // 未知のルート — エラー応答で処理を抜ける。
      return synthesizeResponse(404, {
        error: `No ACP mapping for ${httpMethod} ${path}`,
      });
    }

    const { mapping, segments } = match;

    // The ACP initialize result has a different schema from the daemon
    // capabilities envelope. Prefer the REST discovery response when this
    // transport was constructed with a REST fetch (as negotiateTransport
    // does), and retain the initialize result only as an ACP-only fallback.
    // The envelope must actually carry a `features` array: a reverse proxy
    // or SPA can answer 200 with HTML for unknown paths, and accepting that
    // body would resurface the very `caps.features` TypeError this path
    // exists to avoid.
    //
    // 日本語
    // ACP の initialize 結果は、daemon の capabilities エンベロープとはスキーマが異なる。
    // このトランスポートが REST 用 fetch 付きで構築された場合（negotiateTransport がそうする）は REST の
    // 探索応答を優先し、initialize の結果は ACP 専用環境向けのフォールバックとしてのみ使う。
    // エンベロープは実際に `features` 配列を持っていなければならない: リバースプロキシや SPA は
    // 未知のパスに HTML で 200 を返すことがあり、その本文を受け入れると、この経路が避けるために
    // 存在する `caps.features` の TypeError が再発してしまう。
    // 【補足】404 以外のエラー応答はそのまま返し、404 や例外のときだけ initialize 結果から合成する。
    // response.clone() は本文を読んでも元の Response を呼び出し元に返せるようにするため（本文は 1 回しか読めない）。
    if (mapping.method === '_capabilities') {
      try {
        const response = await this.restFetch(url, init);
        if (!response.ok) {
          if (response.status !== 404) return response;
        } else {
          const envelope: unknown = await response.clone().json();
          if (isRecord(envelope) && Array.isArray(envelope['features'])) {
            return response;
          }
        }
      } catch {
        // ACP-only deployments can still use the initialize fallback.
        // 日本語: ACP 専用のデプロイでも initialize のフォールバックは使える。
      }
      return synthesizeResponse(200, {
        ...(isRecord(this.initResult) ? this.initResult : {}),
        v: 1,
        features: [],
      });
    }

    // For notifications, send and return 204 immediately.
    // 通知の場合は送信して、すぐに 204 を返す。
    // 【補足】JSON-RPC 通知には応答が無いので、待たずに「本文なし成功（204 No Content）」を合成する。
    if (mapping.notification) {
      const params = mapping.extractParams(
        segments,
        body,
        httpMethod,
        parsedUrl.searchParams,
      );
      const notifMeta = extractHeaderMeta(init.headers);
      if (notifMeta) {
        params['_meta'] = {
          ...(isRecord(params['_meta']) ? params['_meta'] : {}),
          ...notifMeta,
        };
      }
      this.sendNotification(mapping.method, params);
      return synthesizeResponse(204, null);
    }

    // Normal request-response.
    // 通常の要求・応答。
    const params = mapping.extractParams(
      segments,
      body,
      httpMethod,
      parsedUrl.searchParams,
    );

    // Forward per-request headers as JSON-RPC _meta so the server can
    // see X-Qwen-Client-Id and similar metadata that HTTP transports
    // carry natively.
    //
    // 日本語
    // リクエストごとのヘッダーを JSON-RPC の _meta として転送する。こうするとサーバーは、
    // HTTP トランスポートなら自然に運ばれる X-Qwen-Client-Id などのメタデータを参照できる。
    const headerMeta = extractHeaderMeta(init.headers);
    if (headerMeta) {
      params['_meta'] = {
        ...(isRecord(params['_meta']) ? params['_meta'] : {}),
        ...headerMeta,
      };
    }

    const response = await this.sendRequest(
      mapping.method,
      params,
      init.signal ?? undefined,
      // Extract sessionId for abort→cancel forwarding.
      // 日本語: 中断（abort）→ cancel 転送のために sessionId を取り出す。
      typeof (params as { sessionId?: unknown }).sessionId === 'string'
        ? (params as { sessionId: string }).sessionId
        : undefined,
    );

    if (response.error) {
      // 【補足】daemon がエラーの data に httpStatus を入れていればそれを優先し、
      // なければ JSON-RPC のエラーコードから HTTP ステータスを推定する。DaemonClient は HTTP ステータスで
      // エラー種別を判定するため、この変換が必要。
      const errorData = response.error.data;
      const status =
        isRecord(errorData) && typeof errorData['httpStatus'] === 'number'
          ? errorData['httpStatus']
          : jsonRpcErrorToHttpStatusWithData(
              response.error.code,
              response.error.data,
            );
      return synthesizeResponse(status, {
        error: response.error.message,
        ...(response.error.data != null ? { data: response.error.data } : {}),
      });
    }

    return synthesizeResponse(200, response.result);
  }

  // 【補足】セッションのイベントを非同期ジェネレーターとして返す。WS 上の共有通知ストリームに
  // リスナーを登録し、該当セッション（またはワークスペース全体）のイベントだけをキューに溜めて yield する。
  // 「イベントを待つ Promise の resolve を保持し、リスナーが push したら起こす」という
  // プロデューサー／コンシューマーの手作りキューになっている。
  async *subscribeEvents(
    sessionId: string,
    opts: DaemonTransportSubscribeOptions = {},
  ): AsyncGenerator<DaemonEvent> {
    if (this._disposed) throw new DaemonTransportClosedError();

    // NOTE: `opts.epoch` / `opts.onEpoch` do NOT apply to this transport.
    // The WS stream has no `Last-Event-ID` resume mechanism (it filters a
    // live shared notification stream, never replays), so there is no
    // stale-cursor problem for the epoch token to solve and no HTTP
    // response headers to learn the epoch from. Intentionally ignored
    // rather than silently mis-applied — same policy as `maxQueued` and the
    // REST SSE lifecycle fields (`clientId`, `sseConnectReason`,
    // `previousSseStreamId`, `onSseStreamAccepted`), which are likewise
    // REST-only and unused here.
    //
    // 日本語
    // 注意: `opts.epoch` / `opts.onEpoch` はこのトランスポートには適用されない。WS ストリームには
    // `Last-Event-ID` による再開の仕組みが無い（生きた共有通知ストリームを絞り込むだけで、再送はしない）ため、
    // epoch トークンで解決すべき古いカーソルの問題が無く、epoch を知るための HTTP 応答ヘッダーも無い。
    // 黙って誤適用するのではなく意図的に無視する — `maxQueued` や REST SSE のライフサイクル関連の
    // フィールド（`clientId`, `sseConnectReason`, `previousSseStreamId`, `onSseStreamAccepted`）と
    // 同じ方針で、これらも REST 専用でありここでは使わない。

    await this.ensureConnected();

    // Track this generator so we can abort it when the WS closes.
    // WS が閉じたときに中断できるよう、このジェネレーターを追跡する。
    const genAbort = new AbortController();
    this._activeGenerators.add(genAbort);

    // Create a queue that the notification listener pushes into.
    // Capped at MAX_GENERATOR_QUEUE_SIZE with drop-oldest to prevent
    // unbounded memory growth if the consumer is slow.
    //
    // 日本語
    // 通知リスナーが積み込むキューを作る。消費側が遅い場合にメモリが無制限に増えないよう、
    // MAX_GENERATOR_QUEUE_SIZE を上限とし、溢れたら最も古いものを捨てる（drop-oldest）。
    const queue: DaemonEvent[] = [];
    let resolve: (() => void) | null = null;
    let done = false;

    const listener = (event: DaemonEvent) => {
      // Filter by session: if the event has a sessionId, only yield
      // if it matches. Workspace-scoped events (no sessionId) pass.
      //
      // 日本語
      // セッションで絞り込む: イベントが sessionId を持つなら一致する場合だけ返す。
      // ワークスペース単位のイベント（sessionId なし）は通す。
      const data = event.data;
      if (isRecord(data)) {
        const evtSessionId = data['sessionId'];
        if (
          typeof evtSessionId === 'string' &&
          evtSessionId.length > 0 &&
          evtSessionId !== sessionId
        ) {
          return;
        }
      }
      // Drop oldest if queue is full.
      // キューが満杯なら最も古いものを捨てる。
      if (queue.length >= MAX_GENERATOR_QUEUE_SIZE) {
        queue.shift();
      }
      queue.push(event);
      // 【補足】消費側がイベント待ちで眠っていれば起こす。
      if (resolve) {
        resolve();
        resolve = null;
      }
    };

    this.notificationListeners.add(listener);

    // Wire abort to cleanup.
    // 中断（abort）を後片付けに結びつける。
    const onAbort = () => {
      done = true;
      this.notificationListeners.delete(listener);
      if (resolve) {
        resolve();
        resolve = null;
      }
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        this._activeGenerators.delete(genAbort);
        return;
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    // Also wire the generator-level abort (fired on WS close).
    // ジェネレーター単位の中断（WS が閉じたときに発火）にも結びつける。
    genAbort.signal.addEventListener('abort', onAbort, { once: true });

    try {
      // 【補足】onEventStreamReady は「購読の準備ができた」ことを呼び出し側に知らせる任意のコールバック。
      // `?.()` は関数が定義されているときだけ呼ぶ（オプショナル呼び出し）。
      opts.onEventStreamReady?.();
      while (!done && !this._disposed) {
        // Check if the generator was aborted (WS close).
        // ジェネレーターが中断されたか（WS が閉じたか）を確認する。
        if (genAbort.signal.aborted) {
          throw new DaemonTransportClosedError(
            'WebSocket closed while generator was active',
          );
        }
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        // Wait for the next event.
        // 次のイベントを待つ。
        await new Promise<void>((r) => {
          resolve = r;
        });
        // Re-check abort after waking up.
        // 起きた後にもう一度中断を確認する。
        if (genAbort.signal.aborted) {
          throw new DaemonTransportClosedError(
            'WebSocket closed while generator was active',
          );
        }
      }
    } finally {
      // 【補足】finally はジェネレーターが正常終了・例外・呼び出し側の break（return()）のどれで終わっても実行され、
      // リスナーと abort ハンドラーを確実に外す。
      this._activeGenerators.delete(genAbort);
      this.notificationListeners.delete(listener);
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
      genAbort.signal.removeEventListener('abort', onAbort);
    }
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._connected = false;

    // Reject all pending requests.
    // 保留中の要求をすべて reject する。
    for (const [, pending] of this.pending) {
      pending.reject(new DaemonTransportClosedError());
    }
    this.pending.clear();

    // Abort all active generators.
    // 動作中のジェネレーターをすべて中断する。
    for (const ac of this._activeGenerators) {
      ac.abort();
    }

    // Close the WebSocket.
    // WebSocket を閉じる。
    if (this.ws) {
      try {
        this.ws.close(1000, 'transport disposed');
      } catch {
        /* already closed （すでに閉じている） */
      }
      this.ws = null;
    }
  }

  // -- Internal ---------------------------------------------------------- （内部の処理）

  private async ensureConnected(): Promise<void> {
    if (this._connected) return;
    if (this.initPromise) {
      await this.initPromise;
      return;
    }

    // Reset on failure so the next call retries instead of parking
    // on a permanently rejected promise.
    //
    // 日本語
    // 失敗したら初期化 Promise をリセットし、次の呼び出しで再試行できるようにする
    // （永久に reject された Promise で止まり続けないように）。
    this.initPromise = this.connect().catch((err) => {
      this.initPromise = undefined;
      throw err;
    });
    await this.initPromise;
  }

  private async connect(): Promise<void> {
    // 【補足】WebSocket を開き、initialize 要求の応答を受けるまでを 1 つの Promise にする。
    // WebSocket はイベント駆動（onopen / onmessage / onerror / onclose）なので、各ハンドラー内で
    // resolveConnect / rejectConnect を呼んで Promise の決着をつける。onmessage は接続後も
    // すべての応答・通知の受信処理として使われ続ける。
    return new Promise<void>((resolveConnect, rejectConnect) => {
      // Pass token via Authorization header on the upgrade request.
      // Node >=22 supports an options object as the second argument:
      //   new WebSocket(url, { headers: { ... } })
      // The browser WebSocket API does NOT support custom headers —
      // in browser environments we connect without auth and rely on
      // loopback/proxy auth (see class JSDoc).
      //
      // 日本語
      // トークンはアップグレード要求の Authorization ヘッダーで渡す。
      // Node >=22 は第 2 引数にオプションオブジェクトを受け付ける:
      //   new WebSocket(url, { headers: { ... } })
      // ブラウザの WebSocket API はカスタムヘッダーに対応しない —
      // ブラウザ環境では認証なしで接続し、ループバック／プロキシの認証に頼る（クラスの JSDoc を参照）。
      const isBrowser =
        typeof globalThis.window !== 'undefined' &&
        typeof globalThis.window.document !== 'undefined';
      let ws: WebSocket;
      if (isBrowser || !this.token) {
        ws = new WebSocket(this.wsUrl);
      } else {
        // Node: cast through unknown because DOM typings only declare
        // (url, protocols?) — Node accepts an options bag.
        //
        // 日本語
        // Node: DOM の型定義は (url, protocols?) しか宣言していないので unknown 経由でキャストする —
        // Node はオプションオブジェクトを受け付ける。
        ws = new (WebSocket as unknown as new (
          url: string,
          opts?: { headers?: Record<string, string> },
        ) => WebSocket)(this.wsUrl, {
          headers: { Authorization: `Bearer ${this.token}` },
        });
      }
      this.ws = ws;

      // Timeout for the initialize handshake.
      // initialize ハンドシェイクのタイムアウト。
      const initTimeout = setTimeout(() => {
        ws.close(1002, 'Initialize timeout');
        rejectConnect(
          new DaemonTransportClosedError(
            `WebSocket initialize timed out after ${INIT_TIMEOUT_MS}ms`,
          ),
        );
      }, INIT_TIMEOUT_MS);

      ws.onopen = () => {
        this._connected = true;
        // Send initialize request.
        // initialize 要求を送る。
        // 【補足】応答は onmessage → pending の resolve に届き、そこで initResult を保存して接続完了になる。
        const initId = this.nextId++;
        const initReq: JsonRpcRequest = {
          jsonrpc: '2.0',
          id: initId,
          method: 'initialize',
          params: {
            clientInfo: { name: 'qwen-code-sdk', version: '1.0.0' },
          },
        };
        this.pending.set(initId, {
          resolve: (response) => {
            clearTimeout(initTimeout);
            this.initResult = response.result;
            resolveConnect();
          },
          reject: (err) => {
            clearTimeout(initTimeout);
            rejectConnect(err);
          },
        });
        ws.send(JSON.stringify(initReq));
      };

      ws.onmessage = (event) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(
            typeof event.data === 'string' ? event.data : String(event.data),
          );
        } catch {
          return; // ignore non-JSON messages （JSON でないメッセージは無視する）
        }

        // JSON-RPC response (has `id` field).
        // JSON-RPC の応答（`id` フィールドを持つ）。
        // 【補足】id で pending から呼び出し元を探し、その Promise を解決する。該当がなければ（中断済み等）捨てる。
        if ('id' in msg && typeof msg['id'] === 'number') {
          const pending = this.pending.get(msg['id'] as number);
          if (pending) {
            this.pending.delete(msg['id'] as number);
            pending.resolve(msg as unknown as JsonRpcResponse);
          }
          return;
        }

        // JSON-RPC notification (no `id` field, has `method`).
        // JSON-RPC の通知（`id` を持たず、`method` を持つ）。
        // 【補足】DaemonEvent に変換し、登録済みの全リスナー（subscribeEvents のジェネレーター）へ配る。
        if (
          'method' in msg &&
          typeof msg['method'] === 'string' &&
          msg['jsonrpc'] === '2.0'
        ) {
          const notification = msg as unknown as JsonRpcNotification;
          const daemonEvent = denormalizeAcpNotification(notification);
          if (daemonEvent) {
            for (const listener of this.notificationListeners) {
              try {
                listener(daemonEvent);
              } catch {
                /* swallow listener errors （リスナーの例外は握りつぶす） */
              }
            }
          }
        }
      };

      ws.onerror = () => {
        // Node WebSocket may only fire 'error' without 'close' on
        // connection refused / unreachable. Reject the connect
        // promise so the caller doesn't hang forever.
        //
        // 日本語
        // Node の WebSocket は、接続拒否／到達不能のときに 'close' を出さず 'error' だけを出すことがある。
        // 呼び出し側が永遠に待たないよう、接続の Promise を reject する。
        if (!this._connected) {
          clearTimeout(initTimeout);
          rejectConnect(
            new DaemonTransportClosedError('WebSocket connection failed'),
          );
        }
      };

      ws.onclose = (event) => {
        clearTimeout(initTimeout);
        this._connected = false;
        this.ws = null;
        this.initPromise = undefined;

        const closeError = new DaemonTransportClosedError(
          `WebSocket closed: ${event.code} ${event.reason}`,
        );

        // Reject all pending requests.
        // 保留中の要求をすべて reject する。
        for (const [, pending] of this.pending) {
          pending.reject(closeError);
        }
        this.pending.clear();

        // Abort all active generators so they throw instead of parking.
        // 動作中のジェネレーターをすべて中断し、待機せずに例外を投げるようにする。
        for (const ac of this._activeGenerators) {
          ac.abort();
        }

        // If we never connected, reject the connect promise.
        // 一度も接続できていなければ、接続の Promise を reject する。
        // 【補足】実際の条件は「dispose 済みでなければ」。接続済みなら Promise はすでに解決済みで、
        // 2 回目の reject は無視されるため実害はない。
        if (!this._disposed) {
          rejectConnect(closeError);
        }
      };
    });
  }

  // 【補足】JSON-RPC 通知（応答を待たない一方通行のメッセージ）を送る。WS が開いていなければ黙って捨てる。
  private sendNotification(
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const msg: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      params,
    };
    this.ws.send(JSON.stringify(msg));
  }

  // 【補足】JSON-RPC 要求を送り、同じ id の応答が届くまで待つ。pending に resolve/reject を登録し、
  // onmessage から解決される。WS が閉じれば onclose で reject される。
  private async sendRequest(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    sessionId?: string,
  ): Promise<JsonRpcResponse> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new DaemonTransportClosedError();
    }

    const id = this.nextId++;
    const req: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      params,
    };

    return new Promise<JsonRpcResponse>((resolve, reject) => {
      // Wire abort signal: if the caller aborts a prompt request,
      // send a cancel notification.
      //
      // 日本語
      // 中断シグナルを結びつける: 呼び出し側がプロンプト要求を中断したら、cancel 通知を送る。
      // 【補足】session/prompt の場合だけ daemon に session/cancel を送り、エージェントの実行も止める。
      // 呼び出し元には fetch と同じ形の AbortError（DOMException）を返す。
      let onAbort: (() => void) | undefined;
      if (signal) {
        onAbort = () => {
          this.pending.delete(id);
          if (sessionId && method === 'session/prompt') {
            this.sendNotification('session/cancel', {
              sessionId,
              _meta: {
                'qwen.cancelReason': 'interrupted',
              },
            });
          }
          reject(new DOMException('The operation was aborted', 'AbortError'));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, {
        resolve: (response) => {
          if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort);
          }
          resolve(response);
        },
        reject: (err) => {
          if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort);
          }
          reject(err);
        },
      });

      // 【補足】`this.ws!` の `!` は非 null アサーション。関数冒頭で OPEN を確認済みのため。
      this.ws!.send(JSON.stringify(req));
    });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ヘルパー関数
// ---------------------------------------------------------------------------

/** Headers forwarded from per-request `init.headers` into JSON-RPC `_meta`. （リクエストごとの `init.headers` から JSON-RPC の `_meta` に転送するヘッダー） */
const FORWARDED_HEADERS = ['x-qwen-client-id'] as const;

/**
 * Extract metadata-relevant headers from `RequestInit.headers` and
 * return them as a plain object suitable for merging into `_meta`.
 * Returns `undefined` when no relevant headers are present.
 *
 * 日本語
 * `RequestInit.headers` からメタデータとして必要なヘッダーを取り出し、`_meta` に
 * マージできるプレーンなオブジェクトとして返す。該当ヘッダーが無ければ `undefined` を返す。
 * 【補足】HeadersInit は Headers インスタンス・[キー, 値] 配列・プレーンオブジェクトの 3 形式があるため、
 * get() で形式ごとに大文字小文字を無視して値を探す。
 */
function extractHeaderMeta(
  headers: HeadersInit | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;

  const meta: Record<string, string> = {};

  const get = (key: string): string | undefined => {
    if (headers instanceof Headers) return headers.get(key) ?? undefined;
    if (Array.isArray(headers)) {
      const pair = headers.find(([k]) => k.toLowerCase() === key.toLowerCase());
      return pair ? pair[1] : undefined;
    }
    // Plain object
    // 日本語: プレーンなオブジェクト
    const h = headers as Record<string, string>;
    for (const k of Object.keys(h)) {
      if (k.toLowerCase() === key.toLowerCase()) return h[k];
    }
    return undefined;
  };

  for (const hdr of FORWARDED_HEADERS) {
    const value = get(hdr);
    if (value !== undefined) {
      // Normalize header name to a camelCase _meta key.
      // 'x-qwen-client-id' → 'clientId'
      //
      // 日本語
      // ヘッダー名を camelCase の _meta キーに正規化する。
      // 'x-qwen-client-id' → 'clientId'
      if (hdr === 'x-qwen-client-id') {
        meta['clientId'] = value;
      }
    }
  }

  return Object.keys(meta).length > 0 ? meta : undefined;
}
