/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: daemon（`qwen serve`）と HTTP + SSE で ACP（JSON-RPC 2.0）通信する
// DaemonTransport 実装。WebSocket 版（AcpWsTransport.ts）と違い、送信と受信が別の HTTP 接続になる:
//   - 送信: `POST /acp` に JSON-RPC を送る（initialize 以外は 202 受理だけが返る）。
//   - 受信: `GET /acp` の SSE ストリームで応答・通知を受け取る。ストリームは 2 種類ある:
//       接続単位（connection-scoped）… initialize / session/new などの応答が届く。
//       セッション単位（session-scoped, Acp-Session-Id ヘッダー付き）… セッションイベントと、
//       session/prompt など一部メソッドの応答が届く。再開（replay）可能。
// 要求と応答は JSON-RPC の id で pending マップにより対応付ける。
// DaemonClient の REST 風 fetch() 呼び出しを acpRouteTable で JSON-RPC に変換し、応答を擬似 Response で返す。
// 関連: acpTransportUtils.ts（ルート照合・Response 合成）、sse.ts（SSE フレーム解析）、AcpEventDenormalizer.ts。
import type { DaemonEvent } from './types.js';
import type {
  DaemonTransport,
  DaemonTransportFetchOptions,
  DaemonTransportSubscribeOptions,
} from './DaemonTransport.js';
import { DaemonTransportClosedError } from './DaemonTransport.js';
import { consumeFrames } from './sse.js';
import {
  denormalizeAcpNotification,
  type JsonRpcNotification,
} from './AcpEventDenormalizer.js';
import {
  matchRoute,
  synthesizeResponse,
  jsonRpcErrorToHttpStatusWithData,
  isRecord,
  composeAbortSignals,
  mergeHeaders,
} from './acpTransportUtils.js';

/**
 * Cap the unread SSE buffer of the session-stream parser. Mirrors
 * `parseSseStream`'s `MAX_BUF_CHARS` — an unbounded buffer is a memory-pressure
 * vector (a tab crash for browser consumers) if a server/proxy never emits a
 * frame boundary or serves a non-SSE body.
 *
 * 日本語
 * セッションストリーム解析器の未読 SSE バッファの上限。`parseSseStream` の `MAX_BUF_CHARS` に合わせている —
 * サーバーやプロキシがフレームの区切りを一切出さない、または SSE でない本文を返した場合、
 * 上限のないバッファはメモリ圧迫の原因になる（ブラウザ利用者ならタブのクラッシュ）。
 */
const MAX_SSE_BUF_CHARS = 16 * 1024 * 1024;

/**
 * ACP methods whose JSON-RPC reply the daemon routes onto the SESSION stream
 * (`replySession`) rather than the connection stream — every other request
 * replies on the connection stream the transport already pumps. For these, a
 * `sendRequest` made without an active `subscribeEvents` consumer must open a
 * background session-reply pump or it would hang. All require an already-owned
 * session, so the pump's `GET /acp` is always authorized.
 *
 *
 * 日本語
 * daemon が JSON-RPC の応答を接続ストリームではなく「セッション」ストリームに流す
 * （`replySession`）ACP メソッドの集合 — それ以外の要求は、このトランスポートがすでに読み続けている
 * 接続ストリームに応答する。これらのメソッドでは、`subscribeEvents` の消費者がいない状態で
 * `sendRequest` すると、バックグラウンドのセッション応答ポンプ（reply pump）を開かなければ
 * 永遠に待ち続けてしまう。いずれも所有済みのセッションが前提なので、ポンプの `GET /acp` は常に認可される。
 *
 * INVARIANT: this set must mirror the `replySession` call sites in the daemon
 * dispatcher at `packages/cli/src/serve/acp-http/dispatch.ts`. That file lives
 * in a different package the SDK doesn't import, so the coupling can't be
 * type-checked. If a future PR adds a `replySession(...)` for a new method
 * without adding it here, a no-subscriber `sendRequest` for that method opens
 * no reply pump and HANGS until abort; removing one here that the daemon still
 * routes to the session stream has the same effect. A build-time grep check or
 * a shared method-name constant would enforce this mechanically — tracked as a
 * follow-up (out of this PR's scope).
 *
 * 日本語
 * 不変条件（INVARIANT）: この集合は daemon のディスパッチャー
 * `packages/cli/src/serve/acp-http/dispatch.ts` の `replySession` 呼び出し箇所と一致していなければならない。
 * そのファイルは SDK が import しない別パッケージにあるため、この結合は型チェックできない。
 * 将来の PR が新しいメソッドに `replySession(...)` を追加してここに足し忘れると、購読者なしの
 * `sendRequest` は応答ポンプを開かず、中断されるまで固まる。daemon がまだセッションストリームに
 * 流しているメソッドをここから消しても同じ結果になる。ビルド時の grep チェックや共有のメソッド名定数が
 * あれば機械的に強制できる — 後続作業として追跡中（この PR の範囲外）。
 */
const SESSION_STREAM_REPLY_METHODS = new Set<string>([
  'session/prompt',
  'session/cancel',
  'session/set_config_option',
  'session/set_mode',
  'session/set_model',
]);

// ---------------------------------------------------------------------------
// JSON-RPC types
// JSON-RPC の型
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Pending request tracking
// 保留中（応答待ち）の要求の追跡
// ---------------------------------------------------------------------------

interface PendingRequest {
  resolve: (response: JsonRpcResponse) => void;
  reject: (error: Error) => void;
  /**
   * Routing scope. `undefined` ⇒ the reply rides the CONNECTION stream;
   * a sessionId ⇒ it rides that SESSION stream (the daemon routes a handful of
   * `session/*` method replies there — see `SESSION_STREAM_REPLY_METHODS`). The
   * two stream pumps share this one map but must only sweep THEIR OWN scope on
   * failure: a connection-stream error must not reject a session-scoped pending
   * the session stream is about to resolve, and vice-versa.
   *
   * 日本語
   * 経路のスコープ。`undefined` ⇒ 応答は「接続」ストリームに乗る。sessionId ⇒ その「セッション」
   * ストリームに乗る（daemon は一部の `session/*` メソッドの応答をそちらに流す —
   * `SESSION_STREAM_REPLY_METHODS` を参照）。2 つのストリームのポンプはこの 1 つのマップを共有するが、
   * 失敗時には「自分の」スコープだけを掃除しなければならない: 接続ストリームのエラーで、セッション
   * ストリームがこれから解決しようとしているセッションスコープの保留要求を reject してはならず、逆も同様。
   */
  sessionId?: string;
}

/**
 * Map a `session/request_permission` JSON-RPC request (as the daemon sends it
 * on the session-scoped `/acp` stream) to a `permission_request` DaemonEvent,
 * mirroring what the REST surface emits so consumers handle it identically.
 * The agent-stamped `requestId` (in `_meta.qwen.requestId`) is the correlator
 * the eventual vote must echo (§1.7). Returns `undefined` if it can't be read.
 *
 * 日本語
 * `session/request_permission` JSON-RPC 要求（daemon がセッション単位の `/acp` ストリームで送ってくるもの）を
 * `permission_request` DaemonEvent に変換する。REST 側が出すものと同じ形にし、消費側が同じように扱えるようにする。
 * エージェントが付けた `requestId`（`_meta.qwen.requestId` にある）は、後で返す投票（承認／拒否）が
 * そのまま返さなければならない対応付けキー（§1.7）。読み取れなければ `undefined` を返す。
 * 【補足】これはツール実行の許可確認（「このコマンドを実行してよいか」）を UI に出すためのイベント。
 * busId はセッションバス上のイベント ID（SSE の id）で、再開時の位置として使われる。
 */
function permissionRequestToEvent(
  msg: Record<string, unknown>,
  busId: number | undefined,
): DaemonEvent | undefined {
  const params = isRecord(msg['params']) ? msg['params'] : {};
  const meta = isRecord(params['_meta']) ? params['_meta'] : undefined;
  const qwenMeta = meta && isRecord(meta['qwen']) ? meta['qwen'] : undefined;
  const requestId =
    qwenMeta && typeof qwenMeta['requestId'] === 'string'
      ? qwenMeta['requestId']
      : undefined;
  if (!requestId) return undefined;
  return {
    id: busId,
    v: 1,
    type: 'permission_request',
    data: {
      requestId,
      sessionId:
        typeof params['sessionId'] === 'string'
          ? params['sessionId']
          : undefined,
      toolCall: params['toolCall'],
      options: params['options'],
    },
    _meta: meta,
  };
}

// ---------------------------------------------------------------------------
// AcpHttpTransport
// AcpHttpTransport（HTTP+SSE ベースの ACP トランスポート）
// ---------------------------------------------------------------------------

/**
 * HTTP+SSE ACP transport. Sends JSON-RPC requests via `POST /acp`
 * and receives responses + notifications via a connection-scoped SSE
 * stream at `GET /acp`.
 *
 * Lazy-init: the first `fetch()` call sends `POST /acp { initialize }`
 * (which returns 200 with the initialize result inline), then opens a
 * connection-scoped SSE stream at `GET /acp` for subsequent responses.
 *
 * Subsequent `POST /acp` requests return 202 (ack); the real JSON-RPC
 * response rides an SSE stream. Responses are correlated by `id` using a
 * `Map<id, {resolve, reject}>` shared across both streams.
 *
 * Session events AND session-scoped JSON-RPC responses are received via the
 * session-scoped SSE stream at `GET /acp` (with `Acp-Session-Id`), which is
 * the resumable §1.8 stream the daemon's `replySession` routes session replies
 * onto. `subscribeEvents` reads it and dispatches each frame: a JSON-RPC
 * response resolves its pending request (so e.g. `session/prompt` doesn't hang
 * waiting on a reply it would otherwise never observe), a notification becomes
 * a `DaemonEvent`, and a `session/request_permission` request is surfaced as a
 * `permission_request` event (responding to it is the §1.7 follow-up). The
 * connection-scoped stream still carries replies to connection-level requests
 * (e.g. `initialize`, `session/new`).
 *
 * 日本語
 * HTTP+SSE の ACP トランスポート。JSON-RPC 要求は `POST /acp` で送り、応答と通知は
 * `GET /acp` の接続単位の SSE ストリームで受け取る。
 *
 * 遅延初期化（lazy-init）: 最初の `fetch()` 呼び出しで `POST /acp { initialize }` を送り
 * （これは initialize の結果をそのまま 200 で返す）、以降の応答用に `GET /acp` の接続単位 SSE ストリームを開く。
 *
 * 以降の `POST /acp` 要求は 202（受理）を返し、本当の JSON-RPC 応答は SSE ストリームに乗って届く。
 * 応答は両ストリームで共有する `Map<id, {resolve, reject}>` により `id` で対応付ける。
 *
 * セッションイベントと、セッション単位の JSON-RPC 応答は、`GET /acp`（`Acp-Session-Id` 付き）の
 * セッション単位 SSE ストリームで受け取る。これは daemon の `replySession` がセッションの応答を流す、
 * 再開可能な §1.8 のストリームである。`subscribeEvents` はこれを読んで各フレームを振り分ける:
 * JSON-RPC 応答は対応する保留要求を解決し（例えば `session/prompt` が、本来観測できない応答を
 * 待って固まらないように）、通知は `DaemonEvent` になり、`session/request_permission` 要求は
 * `permission_request` イベントとして表に出す（それへの応答は §1.7 の後続作業）。
 * 接続単位のストリームは引き続き接続レベルの要求（例: `initialize`, `session/new`）の応答を運ぶ。
 */
export class AcpHttpTransport implements DaemonTransport {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly _fetch: typeof globalThis.fetch;

  private _disposed = false;
  private _initialized = false;
  private initPromise: Promise<void> | undefined = undefined;
  private nextId = 1;
  private initResult: unknown = undefined;
  /** Connection id returned by the ACP initialize handshake. （ACP の initialize ハンドシェイクが返した接続 ID） */
  private connectionId: string | undefined;

  /** Pending requests awaiting their JSON-RPC response on the SSE stream. （SSE ストリーム上で JSON-RPC 応答を待っている要求） */
  private readonly pending = new Map<number, PendingRequest>();
  /** Abort controller for the connection-scoped SSE stream. （接続単位 SSE ストリーム用の AbortController） */
  private connStreamAbort: AbortController | undefined;
  /**
   * Per-session count of in-progress `subscribeEvents` iterations. When > 0 a
   * consumer is already reading that session's `/acp` stream and routing its
   * JSON-RPC replies to `pending` — so `sendRequest` must NOT open a competing
   * background reply pump (the daemon's session stream is single-reader; a
   * second `GET /acp` would detach the consumer's).
   *
   * 日本語
   * セッションごとの、進行中の `subscribeEvents` 反復の数。0 より大きければ、消費者がすでにその
   * セッションの `/acp` ストリームを読んでいて JSON-RPC 応答を `pending` に回している —
   * だから `sendRequest` は競合するバックグラウンド応答ポンプを開いては「ならない」
   * （daemon のセッションストリームは単一読者（single-reader）であり、2 本目の `GET /acp` は消費者のものを切り離してしまう）。
   */
  private readonly activeSessionSubscriptions = new Map<string, number>();
  /**
   * Background reply pumps started by `sendRequest` for a session-scoped
   * request when no consumer subscription is active, keyed by sessionId and
   * reference-counted so concurrent session requests share one pump. The
   * daemon routes replies to `session/prompt` & friends onto the SESSION
   * stream (not the connection stream), so without this a `DaemonClient.prompt`
   * that never iterates `subscribeEvents` would hang forever.
   *
   * 日本語
   * セッション単位の要求に対し、消費者の購読が無いときに `sendRequest` が開始するバックグラウンド
   * 応答ポンプ。sessionId をキーとし、参照カウント（reference-counted）で同時のセッション要求が
   * 1 つのポンプを共有する。daemon は `session/prompt` などの応答を（接続ストリームではなく）
   * セッションストリームに流すため、これが無いと `subscribeEvents` を回さない `DaemonClient.prompt` は永遠に固まる。
   */
  private readonly sessionReplyPumps = new Map<
    string,
    { abort: AbortController; refs: number }
  >();

  // 【補足】supportsReplay = true: セッションストリームは Last-Event-ID による取りこぼし分の再送に対応する（WS 版は false）。
  readonly type = 'acp-http' as const;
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
    return this._initialized && !this._disposed;
  }

  // 【補足】DaemonClient からの REST 風リクエストを ACP に変換する中心メソッド。流れは WS 版と同じで、
  // 初期化保証 → ルート照合 → 通知なら送って 204 → 要求なら POST して SSE 上の応答を待つ → 擬似 Response に変換。
  async fetch(
    url: string,
    init: RequestInit,
    _opts?: DaemonTransportFetchOptions,
  ): Promise<Response> {
    if (this._disposed) throw new DaemonTransportClosedError();

    await this.ensureInitialized();

    const parsedUrl = new URL(url);
    const path = parsedUrl.pathname;
    let body: unknown;
    if (typeof init.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }

    const httpMethod = (init.method ?? 'GET').toUpperCase();
    const match = matchRoute(path, httpMethod);

    if (!match) {
      return synthesizeResponse(404, {
        error: `No ACP mapping for ${httpMethod} ${path}`,
      });
    }

    const { mapping, segments } = match;

    if (mapping.method === '_capabilities') {
      return synthesizeResponse(200, this.initResult ?? { v: 1 });
    }

    // For notifications, send via POST /acp and return 204.
    // 通知の場合は POST /acp で送り、204 を返す。
    if (mapping.notification) {
      const params = mapping.extractParams(
        segments,
        body,
        httpMethod,
        parsedUrl.searchParams,
      );
      await this.sendNotification(mapping.method, params, init.headers);
      return synthesizeResponse(204, null);
    }

    //
    // 日本語
    // 通常の要求: JSON-RPC 要求本文で POST /acp する。
    // POST は 202（受理）を返し、本当の応答は SSE ストリームに乗って届く。
    // Normal request: POST /acp with the JSON-RPC request body.
    // The POST returns 202 (ack); the real response rides the SSE stream.
    const params = mapping.extractParams(
      segments,
      body,
      httpMethod,
      parsedUrl.searchParams,
    );
    const response = await this.sendRequest(
      mapping.method,
      params,
      init.signal ?? undefined,
      init.headers,
    );

    if (response.error) {
      // Recover the original HTTP status when available (set by our
      // sendRequest wrapper), otherwise fall back to the JSON-RPC
      // error-code → HTTP-status mapping.
      //
      // 日本語
      // 元の HTTP ステータスが分かればそれを復元する（sendRequest のラッパーが設定する）。
      // なければ JSON-RPC のエラーコード → HTTP ステータスの対応表にフォールバックする。
      const errorData = response.error.data;
      const httpStatus =
        isRecord(errorData) && typeof errorData['httpStatus'] === 'number'
          ? errorData['httpStatus']
          : jsonRpcErrorToHttpStatusWithData(
              response.error.code,
              response.error.data,
            );
      return synthesizeResponse(httpStatus, {
        error: response.error.message,
        ...(response.error.data != null ? { data: response.error.data } : {}),
      });
    }

    return synthesizeResponse(200, response.result);
  }

  async *subscribeEvents(
    sessionId: string,
    opts: DaemonTransportSubscribeOptions = {},
  ): AsyncGenerator<DaemonEvent> {
    if (this._disposed) throw new DaemonTransportClosedError();
    // Mark this session as having an active consumer reader for the duration of
    // the iteration, so `sendRequest` knows replies are already being routed
    // and won't open a competing background pump (single-reader session stream).
    //
    // 日本語
    // 反復している間、このセッションには読者（消費者）がいると記録する。これにより `sendRequest` は
    // 応答がすでに回されていると分かり、競合するバックグラウンドポンプを開かない（単一読者のセッションストリーム）。
    this.activeSessionSubscriptions.set(
      sessionId,
      (this.activeSessionSubscriptions.get(sessionId) ?? 0) + 1,
    );
    // The session `/acp` stream is single-reader: this consumer's GET will make
    // the daemon detach any background reply pump started earlier by a no-iter
    // `sendRequest`. Abort that pump NOW so it tears down cleanly (its sweep is
    // skipped on abort) — otherwise its dying `.finally` would re-scan `pending`
    // and spuriously reject the very `session/prompt` this consumer is taking
    // over delivery of. The consumer now owns reply routing for this session.
    //
    // Delete the map entry SYNCHRONOUSLY (not just abort and let the pump's
    // async `.finally` remove it). Otherwise, if this subscription exits before
    // that microtask runs, BOTH stranded-pending guards miss: the consumer sweep
    // (`subscribeEventsInner` finally) sees the entry still present and defers to
    // the pump, while the pump's own sweep is skipped because its signal is
    // aborted — leaving a live `session/prompt` in `pending` forever. Removing it
    // here makes the consumer sweep deterministically responsible.
    //
    // 日本語
    // セッションの `/acp` ストリームは単一読者である: この消費者の GET により、daemon は、反復なしの
    // `sendRequest` が以前に開始したバックグラウンド応答ポンプを切り離す。そのポンプを「今」中断し、
    // きれいに終了させる（中断時はポンプの掃除がスキップされる）— さもないと、終了間際の `.finally` が
    // `pending` を再走査し、この消費者が配送を引き継ごうとしている当の `session/prompt` を誤って reject してしまう。
    // 以後、このセッションの応答の振り分けは消費者が担う。
    //
    // マップのエントリは「同期的に」削除する（中断してポンプの非同期 `.finally` に削除を任せるだけにしない）。
    // さもないと、そのマイクロタスクが走る前にこの購読が終了した場合、取り残された保留要求を拾う 2 つの
    // 安全策の両方が漏れる: 消費者側の掃除（`subscribeEventsInner` の finally）はエントリがまだあるのを見て
    // ポンプに任せ、ポンプ自身の掃除はシグナルが中断済みなのでスキップされる — その結果、生きた
    // `session/prompt` が `pending` に永遠に残る。ここで削除すれば、消費者側の掃除が確実に責任を持つ。
    const existingPump = this.sessionReplyPumps.get(sessionId);
    if (existingPump) {
      existingPump.abort.abort();
      this.sessionReplyPumps.delete(sessionId);
    }
    let subscriptionError: Error | undefined;
    try {
      yield* this.subscribeEventsInner(sessionId, opts);
    } catch (err) {
      // Capture WHY the subscription ended so the sweep below can reject with
      // the real cause. On the fast-fail path (401 / wrong content-type thrown
      // before the inner read loop) this wrapper finally is the ONLY sweep that
      // fires, so a generic message would hide the actual failure (M4DWx parity).
      //
      // 日本語
      // 購読が「なぜ」終わったかを記録し、下の掃除で本当の原因を付けて reject できるようにする。
      // 早期失敗の経路（内側の読み込みループより前に 401 や誤った content-type で例外になる場合）では、
      // このラッパーの finally が唯一動く掃除なので、汎用メッセージでは本当の失敗が隠れてしまう（M4DWx と同等の扱い）。
      subscriptionError = err instanceof Error ? err : new Error(String(err));
      throw err;
    } finally {
      const n = (this.activeSessionSubscriptions.get(sessionId) ?? 1) - 1;
      if (n <= 0) this.activeSessionSubscriptions.delete(sessionId);
      else this.activeSessionSubscriptions.set(sessionId, n);
      // This consumer owned reply routing for the session (no reply pump runs
      // while a subscription is active). On exit — whether the stream closed
      // cleanly OR `subscribeEventsInner` failed fast before its read loop (a
      // fetch reject / non-OK / wrong content-type) — if it was the LAST route
      // (no other active subscription left, no reply pump), reject its still-live
      // session-scoped pendings so a `session/prompt` caller can't hang on a
      // reply that will never arrive. This finally ALWAYS runs, so it covers the
      // fast-fail path the inner read-loop finally cannot. Mirrors the
      // reply-pump and connection-stream sweeps.
      //
      // 日本語
      // この消費者がセッションの応答の振り分けを担っていた（購読中は応答ポンプは動かない）。
      // 終了時 — ストリームが正常に閉じた場合でも、`subscribeEventsInner` が読み込みループ前に早期失敗した場合
      // （fetch の reject / OK でない応答 / 誤った content-type）でも — それが「最後の」経路なら
      // （他に有効な購読が無く、応答ポンプも無い）、まだ生きているセッションスコープの保留要求を reject し、
      // `session/prompt` の呼び出し側が決して届かない応答を待って固まらないようにする。この finally は
      // 「必ず」実行されるので、内側の読み込みループの finally では拾えない早期失敗の経路もカバーする。
      // 応答ポンプ側・接続ストリーム側の掃除と対になっている。
      if (!this._disposed && n <= 0 && !this.sessionReplyPumps.has(sessionId)) {
        const reason =
          subscriptionError ??
          new Error('Session SSE stream closed unexpectedly');
        for (const [id, entry] of this.pending) {
          if (entry.sessionId !== sessionId) continue;
          entry.reject(reason);
          this.pending.delete(id);
        }
      }
    }
  }

  // 【補足】subscribeEventsInner: セッション単位の SSE（GET /acp）を開いて読み、フレームを振り分ける本体。
  // 1. 認証・接続 ID・セッション ID・再開位置（Last-Event-ID / epoch）のヘッダーを組み立てる。
  // 2. 接続フェーズのタイムアウト付きで fetch し、ステータスと content-type を検証する。
  // 3. 本文を読み続け、SSE フレームに分割して id: と data: を取り出す。
  // 4. data の JSON を形で判定: (1) 応答 → pending を解決、(2) 許可要求 → permission_request イベント、
  //    (3) 通知 → DaemonEvent に変換して yield。
  private async *subscribeEventsInner(
    sessionId: string,
    opts: DaemonTransportSubscribeOptions = {},
  ): AsyncGenerator<DaemonEvent> {
    await this.ensureInitialized();

    // Open the SESSION-scoped `/acp` stream (GET /acp + Acp-Session-Id), NOT
    // REST `/session/:id/events`. This is the resumable §1.8 stream and — the
    // reason for this routing — the stream the daemon's `replySession` puts
    // session-scoped JSON-RPC *responses* on. Reading it here is what lets a
    // `session/prompt` reply resolve its pending request instead of hanging.
    //
    // 日本語
    // REST の `/session/:id/events` ではなく、「セッション」単位の `/acp` ストリーム（GET /acp + Acp-Session-Id）を開く。
    // これは再開可能な §1.8 のストリームであり — この経路を選ぶ理由として — daemon の `replySession` が
    // セッション単位の JSON-RPC「応答」を流すストリームでもある。ここで読むからこそ、`session/prompt` の
    // 応答が固まらずに保留要求を解決できる。
    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
    };
    if (this.token) {
      headers['Authorization'] = `Bearer ${this.token}`;
    }
    if (this.connectionId) {
      headers['Acp-Connection-Id'] = this.connectionId;
    }
    headers['Acp-Session-Id'] = sessionId;
    if (opts.lastEventId !== undefined) {
      headers['Last-Event-ID'] = String(opts.lastEventId);
      // Pair the resume cursor with the epoch of the bus that produced it
      // so a restarted daemon (new epoch) forces a resync instead of
      // resuming from a stale cursor (DAEMON-001). Meaningless without a
      // cursor, hence nested.
      //
      // 日本語
      // 再開カーソルを、それを生成したバスの epoch と組にして送る。こうすると再起動した daemon
      // （新しい epoch）は古いカーソルから再開せず、再同期（resync）を強制する（DAEMON-001）。
      // カーソルが無ければ意味がないので、内側にネストしている。
      if (opts.epoch !== undefined) {
        headers['X-Qwen-Event-Epoch'] = opts.epoch;
      }
    }
    // NOTE: `opts.maxQueued` and the SSE lifecycle fields (`clientId`,
    // `sseConnectReason`, `previousSseStreamId`, `onSseStreamAccepted`) do NOT
    // apply to this transport. The REST
    // `/session/:id/events` surface accepted it as a per-subscription queue
    // bound, but the `/acp` session stream is backed by the daemon's
    // server-controlled EventBus ring (a fixed `DEFAULT_RING_SIZE`), so there
    // is no client-tunable queue to forward it to. It's intentionally ignored
    // here rather than silently mis-applied; the field stays on the shared
    // `DaemonTransportSubscribeOptions` for the REST transport. In particular,
    // ACP's accepted `/acp` stream must not be reported as an accepted REST
    // stream or joined into the REST predecessor lineage.
    //
    // 日本語
    // 注意: `opts.maxQueued` と SSE のライフサイクル関連フィールド（`clientId`, `sseConnectReason`,
    // `previousSseStreamId`, `onSseStreamAccepted`）はこのトランスポートには適用されない。REST の
    // `/session/:id/events` は購読ごとのキュー上限としてこれを受け付けていたが、`/acp` セッション
    // ストリームは daemon がサーバー側で管理する EventBus のリングバッファ（固定の `DEFAULT_RING_SIZE`）で
    // 支えられているため、転送先となるクライアント調整可能なキューが無い。黙って誤適用するのではなく
    // 意図的にここでは無視する。このフィールドは REST トランスポートのために共通の
    // `DaemonTransportSubscribeOptions` に残してある。特に、ACP が受け入れた `/acp` ストリームを、
    // 受け入れ済みの REST ストリームとして報告したり、REST の前任ストリームの系譜に加えたりしてはならない。

    // Connect-phase timeout.
    // 接続フェーズのタイムアウト。
    // 【補足】fetch がヘッダーを受け取るまでの時間だけを制限する（finally で clearTimeout）。
    // unref() するのは、このタイマーのためだけにプロセスを生かし続けないため。
    const connectCtrl = new AbortController();
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    if (opts.connectTimeoutMs && Number.isFinite(opts.connectTimeoutMs)) {
      connectTimer = setTimeout(
        () =>
          connectCtrl.abort(
            new DOMException('Initial connect timed out', 'TimeoutError'),
          ),
        opts.connectTimeoutMs,
      );
      if (
        typeof connectTimer === 'object' &&
        connectTimer &&
        'unref' in connectTimer
      ) {
        (connectTimer as { unref: () => void }).unref();
      }
    }

    // 【補足】呼び出し側の中断シグナルと接続タイムアウトのどちらかで fetch を中断できるよう、2 つのシグナルを合成する。
    const fetchSignal = opts.signal
      ? composeAbortSignals([opts.signal, connectCtrl.signal])
      : connectCtrl.signal;

    let res: Response;
    try {
      res = await this._fetch(`${this.baseUrl}/acp`, {
        headers,
        signal: fetchSignal,
      });
    } finally {
      if (connectTimer !== undefined) clearTimeout(connectTimer);
    }

    if (!res.ok) {
      let body: unknown;
      try {
        const text = await res.text();
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      } catch {
        /* body unreadable （本文が読めない） */
      }
      const detail =
        body && typeof body === 'object' && 'error' in body
          ? String((body as { error: unknown }).error)
          : `HTTP ${res.status}`;
      throw Object.assign(new Error(`GET /acp (session stream): ${detail}`), {
        status: res.status,
        body,
      });
    }

    const ct = res.headers.get('content-type') ?? '';
    if (!ct.toLowerCase().includes('text/event-stream')) {
      try {
        await res.body?.cancel();
      } catch {
        /* body already consumed or no body （本文はすでに消費済み、または本文が無い） */
      }
      throw Object.assign(
        new Error(
          `GET /acp (session stream): expected content-type text/event-stream, got "${ct}"`,
        ),
        { status: res.status, body: ct },
      );
    }

    if (!res.body) {
      throw new Error('SSE response has no body');
    }

    // Learn the daemon's current bus epoch so the caller can pair it with
    // its resume cursor on the next reconnect (DAEMON-001).
    //
    // 日本語
    // daemon の現在のバス epoch を知り、呼び出し側が次の再接続で再開カーソルと組にできるようにする（DAEMON-001）。
    const responseEpoch = res.headers.get('x-qwen-event-epoch');
    if (responseEpoch) {
      opts.onEpoch?.(responseEpoch);
    }

    // The `/acp` session stream carries RAW JSON-RPC frames (not REST
    // `BridgeEvent` envelopes), so parse them directly and dispatch by shape.
    // Each SSE frame may carry an `id:` line — the EventBus cursor we stamp
    // onto yielded events so the consumer resumes from the REAL daemon id
    // (the denormalizer's synthetic id is not resume-compatible); frames with
    // no `id:` (synthetic terminals) yield `id: undefined`, which the consumer
    // ignores for Last-Event-ID tracking.
    //
    // 日本語
    // `/acp` セッションストリームは（REST の `BridgeEvent` エンベロープではなく）生の JSON-RPC フレームを
    // 運ぶので、直接解析して形で振り分ける。各 SSE フレームは `id:` 行を持つことがある — それは EventBus の
    // カーソルで、yield するイベントに付与し、消費側が（変換器の合成 ID ではなく：それは再開に使えない）
    // daemon の本当の ID から再開できるようにする。`id:` の無いフレーム（合成の終端フレーム）は
    // `id: undefined` で yield され、消費側は Last-Event-ID の追跡でそれを無視する。
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const signal = opts.signal;
    // `reader.read()` doesn't observe `signal` on its own — race it against an
    // abort rejection so dispose()/caller-abort can unblock a hanging read.
    // Keep the listener in a named ref and remove it in the `finally`: a
    // long-lived signal reused across reconnects (the scenario this resumable
    // transport enables) would otherwise accumulate one listener per call.
    //
    // 日本語
    // `reader.read()` は単独では `signal` を見ないので、中断による reject と競争（race）させ、
    // dispose() や呼び出し側の中断で固まった read を解除できるようにする。
    // リスナーは名前付きの参照に保持し、`finally` で外す: 再接続をまたいで使い回される長寿命のシグナル
    // （この再開可能なトランスポートが可能にするシナリオ）では、さもないと呼び出しごとにリスナーが溜まっていく。
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      if (signal) {
        onAbort = () =>
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    // If `signal` is already aborted at entry, the `while (!signal?.aborted)`
    // loop below never runs, so `Promise.race` never consumes this rejection.
    // Attach a no-op handler so that early-abort case can't surface as an
    // unhandled rejection (Node `UnhandledPromiseRejectionWarning` / browser
    // `unhandledrejection`). The race still settles on the same rejection.
    //
    // 日本語
    // 入口の時点で `signal` が中断済みだと、下の `while (!signal?.aborted)` ループは一度も回らず、
    // `Promise.race` がこの reject を消費しない。何もしないハンドラーを付けて、その早期中断のケースが
    // 未処理の reject（Node の `UnhandledPromiseRejectionWarning` / ブラウザの `unhandledrejection`）として
    // 表に出ないようにする。race は引き続き同じ reject で決着する。
    abortPromise.catch(() => {});

    try {
      if (!signal?.aborted) opts.onEventStreamReady?.();
      while (!signal?.aborted) {
        const { value, done } = await Promise.race([
          reader.read(),
          abortPromise,
        ]);
        if (done) break;
        // 【補足】受信したバイト列を文字列に復号してバッファに足す。{ stream: true } はマルチバイト文字が
        // チャンクの境界で分断されても正しく復号するための指定。
        buf += decoder.decode(value, { stream: true });
        if (buf.length > MAX_SSE_BUF_CHARS) {
          throw new Error(
            `AcpHttpTransport: unread SSE buffer exceeded ${MAX_SSE_BUF_CHARS} ` +
              `bytes without a frame boundary`,
          );
        }

        // Reuse the shared CRLF-aware frame splitter (handles both `\n\n` and
        // `\r\n\r\n`) instead of reimplementing it.
        //
        // 日本語
        // 共通の CRLF 対応フレーム分割関数（`\n\n` と `\r\n\r\n` の両方を扱う）を再利用し、ここで再実装しない。
        // 【補足】frames は完成したフレーム、tail はまだ区切りが来ていない残り（次のチャンクと連結する）。
        const { frames, tail } = consumeFrames(buf);
        buf = tail;
        for (const rawFrame of frames) {
          let busId: number | undefined;
          const dataParts: string[] = [];
          for (const rawLine of rawFrame.split('\n')) {
            // Strip a trailing CR so CRLF line endings don't corrupt JSON.parse.
            // 日本語: 末尾の CR を取り除き、CRLF の改行で JSON.parse が壊れないようにする。
            const line = rawLine.endsWith('\r')
              ? rawLine.slice(0, -1)
              : rawLine;
            if (line.startsWith('id:')) {
              // Match the server's `parseLastEventId` strictness (pure decimal,
              // within MAX_SAFE_INTEGER) so a proxy-mangled `id:` can't seed a
              // cursor the daemon would later reject — `Number()` would wave
              // through hex / `1e5` / `''`→0.
              //
              // 日本語
              // サーバーの `parseLastEventId` と同じ厳しさ（純粋な 10 進数で MAX_SAFE_INTEGER 以内）で照合し、
              // プロキシに壊された `id:` が、daemon が後で拒否するカーソルの種にならないようにする —
              // `Number()` だと 16 進数や `1e5`、`''`→0 を通してしまう。
              const raw = line.slice(3).trim();
              // A later `id:` line in the same frame overrides an earlier one;
              // an INVALID one resets the cursor to undefined rather than
              // leaving a stale value from a prior line (so a proxy-mangled
              // trailing `id:` can't carry a wrong cursor into the event).
              //
              // 日本語
              // 同じフレーム内の後の `id:` 行は前のものを上書きする。「無効な」行は、前の行の古い値を残すのではなく
              // カーソルを undefined に戻す（プロキシに壊された末尾の `id:` が誤ったカーソルをイベントに持ち込まないように）。
              if (/^\d+$/.test(raw)) {
                const n = Number.parseInt(raw, 10);
                busId =
                  Number.isFinite(n) && n <= Number.MAX_SAFE_INTEGER
                    ? n
                    : undefined;
              } else {
                busId = undefined;
              }
            } else if (line.startsWith('data:')) {
              // Per the SSE spec, multiple `data:` lines in one event join with
              // a newline.
              // 日本語: SSE の仕様により、1 つのイベント内の複数の `data:` 行は改行で連結する。
              dataParts.push(line.slice('data:'.length).replace(/^ /, ''));
            }
          }
          if (dataParts.length === 0) continue;
          const dataLine = dataParts.join('\n');

          let msg: unknown;
          try {
            msg = JSON.parse(dataLine);
          } catch {
            // Non-empty payload that failed to parse ⇒ a corrupt data frame
            // (genuine heartbeats/comments carry no `data:` and were filtered
            // by the `dataParts.length === 0` guard above). We drop it and move
            // on: the SDK has no logger and the package's lint config forbids
            // `console`, so there's no in-convention channel to trace it here.
            // Surfacing dropped frames is left to a follow-up once the SDK
            // grows a logging facility.
            //
            // 日本語
            // 空でないのに解析に失敗した本文 ⇒ 壊れた data フレーム（本物のハートビートやコメントは `data:` を
            // 持たず、上の `dataParts.length === 0` のチェックで除外済み）。捨てて先へ進む: SDK にはロガーが無く、
            // パッケージの lint 設定が `console` を禁止しているため、ここで追跡を残す規約内の手段が無い。
            // 捨てたフレームの可視化は、SDK にログ機能ができた後の後続作業とする。
            continue;
          }
          if (!isRecord(msg)) continue;

          const hasId = 'id' in msg;
          const method = (msg as { method?: unknown }).method;

          // (1) JSON-RPC response (id, no method) → resolve the pending request.
          // THIS is the W2 fix: a `session/prompt` reply routed here by the
          // daemon's `replySession` now settles its promise instead of hanging.
          //
          // 日本語
          // (1) JSON-RPC の応答（id あり、method なし）→ 保留中の要求を解決する。
          // これが W2 の修正: daemon の `replySession` がここに流した `session/prompt` の応答が、
          // 固まらずに Promise を決着させるようになった。
          if (hasId && typeof method !== 'string') {
            const rid = (msg as { id: unknown }).id;
            if (typeof rid === 'number') {
              const pending = this.pending.get(rid);
              if (pending) {
                // Defense-in-depth: don't let a reply on this session's stream
                // resolve a pending scoped to a different session (mirror of the
                // reply-pump guard).
                //
                // 日本語
                // 多層防御（defense-in-depth）: このセッションのストリームに来た応答で、別セッションに
                // スコープされた保留要求を解決させない（応答ポンプ側のガードと対になる）。
                if (
                  pending.sessionId !== undefined &&
                  pending.sessionId !== sessionId
                ) {
                  continue;
                }
                this.pending.delete(rid);
                pending.resolve(msg as unknown as JsonRpcResponse);
              }
            }
            continue;
          }

          // (2) Agent→client permission request → surface as an event so the
          // consumer can show it. Responding (POSTing the vote) is the §1.7
          // permission-coordination follow-up; here we only deliver it.
          //
          // 日本語
          // (2) エージェント→クライアントの許可要求 → 消費側が表示できるようイベントとして表に出す。
          // 応答（投票を POST すること）は §1.7 の許可調整の後続作業であり、ここでは届けるだけ。
          if (method === 'session/request_permission') {
            const ev = permissionRequestToEvent(msg, busId);
            if (ev) yield ev;
            continue;
          }

          // (3) Notification → DaemonEvent, stamped with the real bus cursor.
          // (3) 通知 → DaemonEvent。本当のバスカーソルを付与する。
          if (typeof method === 'string' && !hasId) {
            const ev = denormalizeAcpNotification(
              msg as unknown as JsonRpcNotification,
            );
            if (ev) {
              ev.id = busId; // authoritative cursor (or undefined → ignored) （正式なカーソル。undefined なら無視される）
              yield ev;
            }
            continue;
          }
          // else: unrecognized frame → ignore （それ以外: 認識できないフレーム → 無視）
        }
      }
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      try {
        reader.cancel().catch(() => {});
      } catch {
        /* already closed （すでに閉じている） */
      }
      // NOTE: the session-scoped pending sweep lives in the `subscribeEvents`
      // WRAPPER's finally, not here. This read-loop finally only runs if the
      // pump reached the read loop — a fast failure (fetch reject / non-OK /
      // wrong content-type, all BEFORE this try) would skip it and strand the
      // pending. The wrapper finally always runs, so the sweep belongs there.
      //
      // 日本語
      // 注意: セッションスコープの保留要求の掃除はここではなく `subscribeEvents` の「ラッパー」の finally にある。
      // この読み込みループの finally は、ポンプが読み込みループまで到達した場合にしか実行されない —
      // 早期失敗（fetch の reject / OK でない応答 / 誤った content-type。いずれもこの try より前）では
      // 飛ばされ、保留要求が取り残される。ラッパーの finally は必ず実行されるので、掃除はそちらに置く。
    }
  }

  // 【補足】トランスポートを破棄する。接続ストリーム・全応答ポンプを中断し、保留中の要求をすべて
  // DaemonTransportClosedError で reject する（AutoReconnectTransport はこのエラーを見て再接続する）。
  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._initialized = false;

    // Tear down the connection-scoped SSE stream.
    // 接続単位の SSE ストリームを停止する。
    this.connStreamAbort?.abort();
    this.connStreamAbort = undefined;

    // Tear down any background session-reply pumps.
    // バックグラウンドのセッション応答ポンプをすべて停止する。
    for (const [sid, entry] of this.sessionReplyPumps) {
      entry.abort.abort();
      this.sessionReplyPumps.delete(sid);
    }

    // Reject all pending requests.
    // 保留中の要求をすべて reject する。
    for (const [id, entry] of this.pending) {
      entry.reject(new DaemonTransportClosedError());
      this.pending.delete(id);
    }
  }

  // -- Internal ---------------------------------------------------------- （内部の処理）

  private async ensureInitialized(): Promise<void> {
    if (this._initialized) return;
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
    this.initPromise = this.initialize().catch((err) => {
      this.initPromise = undefined;
      throw err;
    });
    await this.initPromise;
  }

  // 【補足】initialize: ACP のハンドシェイク。POST /acp に initialize を送り（この応答だけは本文で直接返る）、
  // 以降の通信で使う接続 ID（Acp-Connection-Id）を取り出す。その後、REST の /capabilities も取得して
  // capabilities() が正しい形を返せるようにする（取得失敗は致命的ではない）。
  private async initialize(): Promise<void> {
    const initReq: JsonRpcRequest = {
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'initialize',
      params: {
        clientInfo: { name: 'qwen-code-sdk', version: '1.0.0' },
      },
    };

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.token) {
      headers['Authorization'] = `Bearer ${this.token}`;
    }

    const res = await this._fetch(`${this.baseUrl}/acp`, {
      method: 'POST',
      headers,
      body: JSON.stringify(initReq),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`ACP initialize failed: HTTP ${res.status} ${text}`);
    }

    const response = (await res.json()) as JsonRpcResponse;
    if (response.error) {
      throw new Error(`ACP initialize error: ${response.error.message}`);
    }

    // Extract connectionId: try the response header first (canonical),
    // then the JSON body at agentCapabilities._meta.qwen.connectionId,
    // then the legacy path _meta.qwen.connectionId.
    //
    // 日本語
    // connectionId を取り出す: まず応答ヘッダー（正式な場所）、次に JSON 本文の
    // agentCapabilities._meta.qwen.connectionId、最後に旧来のパス _meta.qwen.connectionId を試す。
    // 【補足】`(headerConnId || undefined) ??` は空文字のヘッダーを「無し」として扱い、次の候補へ進むための書き方。
    const result = response.result;
    const headerConnId = res.headers.get('acp-connection-id');
    this.connectionId =
      (headerConnId || undefined) ??
      extractConnectionId(result, [
        'agentCapabilities',
        '_meta',
        'qwen',
        'connectionId',
      ]) ??
      extractConnectionId(result, ['_meta', 'qwen', 'connectionId']);

    this.initResult = result;
    this._initialized = true;

    // Fetch REST /capabilities separately so capabilities() returns the
    // right shape (the ACP initialize result has a different schema).
    //
    // 日本語
    // REST の /capabilities を別に取得し、capabilities() が正しい形を返せるようにする
    // （ACP の initialize 結果はスキーマが異なる）。
    try {
      const capHeaders: Record<string, string> = {};
      if (this.token) {
        capHeaders['Authorization'] = `Bearer ${this.token}`;
      }
      const capRes = await this._fetch(`${this.baseUrl}/capabilities`, {
        headers: capHeaders,
      });
      if (capRes.ok) {
        this.initResult = await capRes.json();
      }
    } catch {
      // Non-fatal — initResult stays as the ACP initialize result.
      // 日本語: 致命的ではない — initResult は ACP の initialize 結果のまま残る。
    }
  }

  /**
   * Open a connection-scoped SSE stream at `GET /acp` with the
   * `Acp-Connection-Id` header. Incoming JSON-RPC responses are
   * matched to pending requests by `id`.
   *
   * 日本語
   * `Acp-Connection-Id` ヘッダー付きで `GET /acp` の接続単位 SSE ストリームを開く。
   * 届いた JSON-RPC 応答は `id` で保留中の要求と対応付ける。
   */
  private openConnStream(): void {
    const abort = new AbortController();
    this.connStreamAbort = abort;

    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
    };
    if (this.token) {
      headers['Authorization'] = `Bearer ${this.token}`;
    }
    if (this.connectionId) {
      headers['Acp-Connection-Id'] = this.connectionId;
    }

    // Fire-and-forget: pump the SSE stream in the background.
    // 投げっぱなし（fire-and-forget）: SSE ストリームをバックグラウンドで読み続ける。
    // 【補足】`void` は「この Promise を意図的に await しない」ことを示す書き方（lint の警告回避も兼ねる）。
    void this.pumpConnStream(headers, abort.signal)
      .catch((err) => {
        // Stream ended or errored — reject remaining CONNECTION-scoped pendings
        // only. Session-scoped replies ride the session stream / its reply pump,
        // which owns their lifecycle; sweeping them here would reject a
        // `session/prompt` the session stream is about to resolve (§W2 race).
        // Carry the pump's real error (HTTP 401/503, network drop) as the reject
        // reason — mirroring `ensureSessionReplyPump` — so a caller can tell an
        // auth failure from a generic close instead of a one-size-fits-all msg.
        //
        // 日本語
        // ストリームが終了またはエラーになった — 残っている「接続」スコープの保留要求だけを reject する。
        // セッションスコープの応答はセッションストリーム／その応答ポンプに乗り、そちらがライフサイクルを
        // 管理する。ここで掃除すると、セッションストリームがこれから解決しようとしている `session/prompt` を
        // reject してしまう（§W2 の競合）。reject の理由にはポンプの本当のエラー（HTTP 401/503、ネットワーク
        // 切断）を使い — `ensureSessionReplyPump` と同様 — 呼び出し側が一律のメッセージではなく、
        // 認証失敗と通常の切断を区別できるようにする。
        if (!this._disposed) {
          const reason =
            err instanceof Error
              ? err
              : new Error('Connection SSE stream closed unexpectedly');
          for (const [id, entry] of this.pending) {
            if (entry.sessionId !== undefined) continue;
            entry.reject(reason);
            this.pending.delete(id);
          }
        }
      })
      .finally(() => {
        // The pump has settled (clean close, error, or abort). Clear the
        // controller so the NEXT connection-scoped request reopens the stream
        // via `ensureConnStream` — without this, a stream that 500s, serves no
        // body, or closes leaves `connStreamAbort` non-null forever and every
        // later 202 request hangs with no pump to deliver its reply. Guard on
        // identity so a newer `openConnStream` that already replaced the
        // controller isn't clobbered.
        //
        // 日本語
        // ポンプが決着した（正常終了・エラー・中断のいずれか）。コントローラーをクリアし、次の接続スコープの
        // 要求が `ensureConnStream` 経由でストリームを開き直せるようにする — これが無いと、500 を返した・
        // 本文が無かった・閉じたストリームが `connStreamAbort` を永遠に非 null のまま残し、以後の 202 要求は
        // 応答を届けるポンプが無いまま固まる。同一性で確認し、すでにコントローラーを置き換えた新しい
        // `openConnStream` を上書きしないようにする。
        if (this.connStreamAbort === abort) this.connStreamAbort = undefined;
      });
  }

  // 【補足】pumpConnStream: 接続単位の SSE を読み続け、届いた JSON-RPC 応答で「接続」スコープの
  // 保留要求を解決する。initialize / session/new などの応答はここを通る。
  private async pumpConnStream(
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<void> {
    const res = await this._fetch(`${this.baseUrl}/acp`, {
      headers,
      signal,
    });

    // A non-2xx response or a missing body is a HARD failure, not a silent
    // no-op: throwing lets `openConnStream`'s catch reject the connection-scoped
    // pendings (otherwise a 202 request would hang forever waiting for a reply
    // on a stream that never opened).
    //
    // 日本語
    // 2xx 以外の応答や本文の欠落は、黙って何もしないのではなく「致命的な」失敗である: 例外を投げることで
    // `openConnStream` の catch が接続スコープの保留要求を reject できる（さもないと 202 の要求は、
    // 一度も開かなかったストリーム上の応答を永遠に待ち続ける）。
    if (!res.ok || !res.body) {
      throw new Error(
        `Connection SSE stream failed: HTTP ${res.status} ${res.statusText}`,
      );
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    // Build an abort-aware read helper: `reader.read()` does not
    // respect the signal on its own (the fetch mock may return a
    // pre-built ReadableStream that isn't wired to the signal).
    // Race each read against a signal-based rejection so dispose()
    // can unblock a hanging `reader.read()`.
    // Keep the abort listener in a named ref and remove it in the `finally`:
    // on a clean drain that never aborts, an anonymous `{ once: true }` listener
    // would otherwise leak on a long-lived signal reused across reconnects
    // (mirrors `subscribeEventsInner` / `pumpSessionReplies`).
    //
    // 日本語
    // 中断を意識した read の仕組みを作る: `reader.read()` は単独ではシグナルを尊重しない
    // （fetch のモックはシグナルにつながっていない作成済みの ReadableStream を返すことがある）。
    // 各 read をシグナルによる reject と競争させ、dispose() で固まった `reader.read()` を解除できるようにする。
    // 中断リスナーは名前付き参照に保持し、`finally` で外す: 一度も中断されない正常終了の場合、無名の
    // `{ once: true }` リスナーは、再接続をまたいで使い回される長寿命のシグナル上に漏れ続けてしまう
    // （`subscribeEventsInner` / `pumpSessionReplies` と同様）。
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      if (signal.aborted) {
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      onAbort = () =>
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    // No-op catch so a synchronous reject (signal already aborted) can't surface
    // as an unhandledrejection if the read loop throws before the race sees it.
    //
    // 日本語
    // 何もしない catch を付け、同期的な reject（シグナルがすでに中断済み）が、race がそれを見る前に
    // 読み込みループが例外を投げた場合に unhandledrejection として表に出ないようにする。
    abortPromise.catch(() => {});

    try {
      while (!signal.aborted) {
        const { value, done } = await Promise.race([
          reader.read(),
          abortPromise,
        ]);
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        // Bound the unread buffer — the same OOM guard the session readers have.
        // A server/proxy that never emits a `\n\n` frame boundary would
        // otherwise grow this without limit on the connection-scoped stream.
        //
        // 日本語
        // 未読バッファの上限を設ける — セッション側の読み込みと同じメモリ不足（OOM）対策。
        // `\n\n` のフレーム区切りを一切出さないサーバー／プロキシがいると、接続単位のストリームでは
        // これが無制限に増えてしまう。
        if (buf.length > MAX_SSE_BUF_CHARS) {
          throw new Error(
            `AcpHttpTransport: unread SSE buffer exceeded ${MAX_SSE_BUF_CHARS} ` +
              `bytes without a frame boundary`,
          );
        }

        // Reuse the shared CRLF-aware frame splitter (handles both `\n\n` and
        // `\r\n\r\n`) instead of an LF-only `indexOf('\n\n')`. A server/proxy
        // emitting `\r\n\r\n` separators never produces a `\n\n` substring, so
        // the old scan found no boundary, grew `buf` to the cap, and killed
        // this pump — leaving every conn-scoped JSON-RPC reply unresolved. This
        // matches the session readers' framing exactly.
        //
        // 日本語
        // 共通の CRLF 対応フレーム分割関数（`\n\n` と `\r\n\r\n` の両方を扱う）を、LF 専用の `indexOf('\n\n')`
        // の代わりに再利用する。`\r\n\r\n` 区切りを出すサーバー／プロキシは `\n\n` という部分文字列を決して
        // 作らないため、旧来の走査は区切りを見つけられず、`buf` を上限まで膨らませてこのポンプを落としていた —
        // 接続スコープの JSON-RPC 応答がすべて未解決のまま残る。これでセッション側の読み込みとフレーム分割が完全に一致する。
        const { frames, tail } = consumeFrames(buf);
        buf = tail;
        for (const rawFrame of frames) {
          // Per the SSE spec multiple `data:` lines join with a newline; strip a
          // trailing CR so CRLF line endings don't corrupt JSON.parse.
          //
          // 日本語
          // SSE の仕様により、複数の `data:` 行は改行で連結する。末尾の CR を取り除き、
          // CRLF の改行で JSON.parse が壊れないようにする。
          const dataParts: string[] = [];
          for (const rawLine of rawFrame.split('\n')) {
            const line = rawLine.endsWith('\r')
              ? rawLine.slice(0, -1)
              : rawLine;
            if (line.startsWith('data:')) {
              dataParts.push(line.slice('data:'.length).replace(/^ /, ''));
            }
          }
          if (dataParts.length === 0) continue;
          try {
            const parsed = JSON.parse(dataParts.join('\n')) as JsonRpcResponse;
            if (
              typeof parsed === 'object' &&
              parsed !== null &&
              'id' in parsed
            ) {
              const pending = this.pending.get(parsed.id);
              if (pending) {
                // Defense-in-depth scope guard, mirroring `subscribeEventsInner`
                // and `pumpSessionReplies`: the CONNECTION stream only carries
                // conn-scoped replies, so never resolve a SESSION-scoped pending
                // here — a daemon routing regression that mis-delivered a
                // session reply on the conn stream must not cross session
                // boundaries (matches the `openConnStream` error sweep, which
                // also skips `entry.sessionId !== undefined`).
                //
                // 日本語
                // 多層防御のスコープ確認（`subscribeEventsInner` と `pumpSessionReplies` と同様）: 「接続」ストリームは
                // 接続スコープの応答しか運ばないので、ここで「セッション」スコープの保留要求を決して解決しない —
                // daemon の振り分けの退行（regression）でセッションの応答が接続ストリームに誤配送されても、
                // セッションの境界を越えてはならない（`entry.sessionId !== undefined` を飛ばす `openConnStream` の
                // エラー掃除とも一致する）。
                if (pending.sessionId === undefined) {
                  this.pending.delete(parsed.id);
                  pending.resolve(parsed);
                }
              }
            }
          } catch {
            // Ignore unparseable frames (heartbeats, etc.)
            // 日本語: 解析できないフレーム（ハートビートなど）は無視する
          }
        }
      }
    } catch (err) {
      // An intentional abort (dispose / reconnect) is a clean shutdown — the
      // aborter owns pending cleanup, so swallow it. Any OTHER error (read
      // failure, mid-stream socket drop) must PROPAGATE so `openConnStream`'s
      // catch rejects the connection-scoped pendings rather than leaving them
      // hung on a dead stream.
      //
      // 日本語
      // 意図的な中断（dispose / 再接続）は正常な停止 — 保留要求の後片付けは中断した側が担うので、
      // ここでは握りつぶす。それ以外のエラー（読み込み失敗、ストリーム途中のソケット切断）は「伝播」させ、
      // `openConnStream` の catch が、死んだストリーム上で固まったままにせず接続スコープの保留要求を reject できるようにする。
      if (signal.aborted) return;
      throw err;
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      // Best-effort cancel with a timeout guard — some ReadableStream
      // implementations (especially in test environments) can hang on
      // cancel() if the underlying source never closes.
      //
      // 日本語
      // タイムアウト対策付きのベストエフォートな cancel — 一部の ReadableStream 実装（特にテスト環境）は、
      // 下層のソースが閉じないと cancel() で固まることがある。
      // 【補足】【注意: 実装との差異】実際にはタイムアウトは設けておらず、cancel() の完了を await しない
      // （投げっぱなし）ことで固まりを回避している。
      try {
        reader.cancel().catch(() => {});
      } catch {
        /* already closed （すでに閉じている） */
      }
    }
  }

  // 【補足】JSON-RPC 通知（応答なし）を POST /acp で送る。トランスポートのヘッダー（認証・接続 ID）に、
  // 呼び出し側のヘッダー（X-Qwen-Client-Id 等）をマージする。
  private async sendNotification(
    method: string,
    params: Record<string, unknown>,
    callerHeaders?: HeadersInit,
  ): Promise<void> {
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      params,
    };

    const transportHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.token) {
      transportHeaders['Authorization'] = `Bearer ${this.token}`;
    }
    if (this.connectionId) {
      transportHeaders['Acp-Connection-Id'] = this.connectionId;
    }

    // Merge caller headers (from init.headers) with transport headers.
    // 呼び出し側のヘッダー（init.headers 由来）をトランスポートのヘッダーとマージする。
    const headers = mergeHeaders(transportHeaders, callerHeaders);

    await this._fetch(`${this.baseUrl}/acp`, {
      method: 'POST',
      headers,
      body: JSON.stringify(notification),
    });
  }

  /**
   * Ensure the connection-scoped SSE stream is open. Called lazily on
   * the first sendRequest that needs it (i.e. when the server returns
   * 202, meaning the real response rides the SSE stream).
   *
   * 日本語
   * 接続単位の SSE ストリームが開いていることを保証する。それを必要とする最初の sendRequest
   * （つまりサーバーが 202 を返した＝本当の応答が SSE ストリームに乗るとき）で遅延的に呼ばれる。
   */
  private ensureConnStream(): void {
    if (this.connStreamAbort) return;
    this.openConnStream();
  }

  /**
   * Send a JSON-RPC request via `POST /acp` (returns 202 ack) and wait
   * for the matching response on the connection-scoped SSE stream.
   *
   * 日本語
   * JSON-RPC 要求を `POST /acp` で送り（202 の受理が返る）、接続単位の SSE ストリーム上の対応する応答を待つ。
   * 【補足】SESSION_STREAM_REPLY_METHODS に含まれるメソッドでは、応答はセッションストリームに乗るため、
   * 購読者がいなければバックグラウンドの応答ポンプを開いて受け取る。
   */
  private async sendRequest(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    callerHeaders?: HeadersInit,
  ): Promise<JsonRpcResponse> {
    const req: JsonRpcRequest = {
      jsonrpc: '2.0',
      id: this.nextId++,
      method,
      params,
    };

    const transportHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.token) {
      transportHeaders['Authorization'] = `Bearer ${this.token}`;
    }
    if (this.connectionId) {
      transportHeaders['Acp-Connection-Id'] = this.connectionId;
    }

    // Merge caller headers with transport headers.
    // 呼び出し側のヘッダーをトランスポートのヘッダーとマージする。
    const headers = mergeHeaders(transportHeaders, callerHeaders);

    const res = await this._fetch(`${this.baseUrl}/acp`, {
      method: 'POST',
      headers,
      body: JSON.stringify(req),
      signal,
    });

    if (!res.ok) {
      // POST itself failed — return a synthetic error response.
      // 日本語: POST 自体が失敗した — 合成したエラー応答を返す。
      // 【補足】data.httpStatus に元のステータスを入れておくと、fetch() 側で同じ HTTP ステータスの擬似 Response に戻せる。
      const text = await res.text().catch(() => '');
      return {
        jsonrpc: '2.0',
        id: req.id,
        error: {
          code: -res.status,
          message: `HTTP ${res.status}: ${text}`,
          data: { httpStatus: res.status },
        },
      };
    }

    // If the server returned 200 with a JSON body (e.g. a server
    // that doesn't use 202+SSE), consume it directly.
    //
    // 日本語
    // サーバーが JSON 本文付きの 200 を返した場合（例: 202+SSE 方式を使わないサーバー）は、それを直接使う。
    const ct = res.headers.get('content-type') ?? '';
    if (res.status === 200 && ct.includes('application/json')) {
      return (await res.json()) as JsonRpcResponse;
    }

    // 202 (ack) — the real response rides an SSE stream. Ensure the
    // connection-scoped stream is open and register the pending request.
    //
    // 日本語
    // 202（受理）— 本当の応答は SSE ストリームに乗る。接続単位のストリームが開いていることを保証し、
    // 保留中の要求を登録する。
    this.ensureConnStream();

    // The daemon routes a handful of session methods' replies onto the SESSION
    // stream, not the connection stream. If this is one of them and the caller
    // isn't already iterating `subscribeEvents` for that session (which would
    // route the reply itself), open a background reply pump so the request can
    // resolve — otherwise `DaemonClient.prompt()` and friends hang forever.
    //
    // 日本語
    // daemon は一部のセッションメソッドの応答を、接続ストリームではなく「セッション」ストリームに流す。
    // これがその 1 つで、呼び出し側がそのセッションの `subscribeEvents` をまだ回していない（回していれば
    // 応答はそちらが振り分ける）場合は、要求が解決できるようバックグラウンドの応答ポンプを開く —
    // さもないと `DaemonClient.prompt()` などが永遠に固まる。
    const sessionId =
      typeof params['sessionId'] === 'string'
        ? (params['sessionId'] as string)
        : undefined;
    // This reply rides the SESSION stream iff it's one of the session-routed
    // methods (regardless of whether the reply pump or an active subscription
    // ultimately delivers it). Tag the pending entry with that scope so a
    // connection-stream failure can't sweep it (§W2 cross-stream race).
    //
    // 日本語
    // この応答がセッションストリームに乗るのは、セッションへ振り分けられるメソッドの 1 つである場合に限る
    // （最終的に応答ポンプと有効な購読のどちらが届けるかは問わない）。保留エントリにそのスコープを付けておき、
    // 接続ストリームの失敗で掃除されないようにする（§W2 のストリーム間の競合）。
    const replyScopeSessionId =
      sessionId && SESSION_STREAM_REPLY_METHODS.has(method)
        ? sessionId
        : undefined;
    // 【補足】releaseSessionPump: ポンプを使った場合だけ「参照を返す」関数が入り、応答の決着時に呼ばれる。
    const releaseSessionPump =
      replyScopeSessionId &&
      !this.activeSessionSubscriptions.has(replyScopeSessionId)
        ? this.ensureSessionReplyPump(replyScopeSessionId)
        : undefined;

    // 【補足】resolve / reject を pending に登録するだけの Promise。実際の解決は SSE を読むポンプ側
    // （pumpConnStream / pumpSessionReplies / subscribeEventsInner）が id を見て行う。
    const responsePromise = new Promise<JsonRpcResponse>((resolve, reject) => {
      this.pending.set(req.id, {
        resolve,
        reject,
        sessionId: replyScopeSessionId,
      });
    });

    // Handle abort signal: if the caller aborts, reject the pending
    // request and clean up.
    //
    // 日本語
    // 中断シグナルの処理: 呼び出し側が中断したら、保留中の要求を reject して後片付けする。
    let removeAbortHandler: (() => void) | undefined;
    if (signal) {
      const abortHandler = () => {
        const entry = this.pending.get(req.id);
        if (entry) {
          this.pending.delete(req.id);
          entry.reject(
            signal.reason ?? new DOMException('Aborted', 'AbortError'),
          );
        }
      };
      signal.addEventListener('abort', abortHandler, { once: true });
      // `{ once: true }` self-removes only when the signal FIRES. On the happy
      // path (request resolves normally) the listener would otherwise stay
      // attached, so a long-lived caller signal reused across many requests
      // accumulates one closure per call. Remove it explicitly on settle.
      //
      // 日本語
      // `{ once: true }` はシグナルが「発火したとき」にしか自動で外れない。正常系（要求が普通に解決）では
      // リスナーが付いたままになり、多数の要求で使い回される長寿命の呼び出し側シグナルに呼び出しごとの
      // クロージャが溜まっていく。決着時に明示的に外す。
      removeAbortHandler = () =>
        signal.removeEventListener('abort', abortHandler);
    }

    // Release the background reply pump AND drop the abort listener once the
    // request settles (resolved by the pump, rejected by abort/stream-close) —
    // the pump closes when its last in-flight request drains.
    //
    // 日本語
    // 要求が決着したら（ポンプによる解決、中断／ストリーム終了による reject）、バックグラウンドの応答ポンプを
    // 解放し、中断リスナーも外す — ポンプは処理中の最後の要求が片付いたときに閉じる。
    const cleanup = () => {
      removeAbortHandler?.();
      releaseSessionPump?.();
    };
    return removeAbortHandler || releaseSessionPump
      ? responsePromise.finally(cleanup)
      : responsePromise;
  }

  /**
   * Ensure a background session-reply pump is running for `sessionId`, returning
   * a release callback. Reference-counted: concurrent session requests share one
   * pump and it tears down when the last releases. The pump reads the session
   * `/acp` stream and routes JSON-RPC *responses* to `pending` (mirroring
   * `pumpConnStream`); it ignores events (no consumer) — a consumer that wants
   * events uses `subscribeEvents`, which suppresses this pump entirely.
   *
   * NOTE (daemon-side attach semantics): the pump opens `GET /acp` with
   * `Acp-Session-Id` but NO `Last-Event-ID`, so the daemon does a fresh
   * (non-resumptive) session attach — content events produced before the pump
   * attaches are delivered live, not replayed. A later `subscribeEvents`
   * consumer that resumes with a `Last-Event-ID` therefore won't see those
   * pre-pump content events replayed (they were live-delivered to a pump that
   * only routes JSON-RPC *responses* and drops events). This is fine for the
   * pump's job — resolving a no-subscriber `session/prompt` reply — but a
   * consumer that needs the full event history should open `subscribeEvents`
   * before issuing session RPCs.
   *
   * 日本語
   * `sessionId` 用のバックグラウンドのセッション応答ポンプが動いていることを保証し、解放用のコールバックを返す。
   * 参照カウント方式: 同時のセッション要求は 1 つのポンプを共有し、最後の解放で停止する。ポンプはセッションの
   * `/acp` ストリームを読んで JSON-RPC の「応答」を `pending` に振り分ける（`pumpConnStream` と同様）。
   * イベントは無視する（消費者がいないため）— イベントが欲しい消費者は `subscribeEvents` を使い、
   * その場合このポンプは一切使われない。
   *
   * 注意（daemon 側のアタッチの意味）: ポンプは `Acp-Session-Id` 付き・`Last-Event-ID` 無しで `GET /acp` を
   * 開くので、daemon は新規の（再開ではない）セッションアタッチを行う — ポンプがアタッチする前に生成された
   * 内容イベントは再送されず、ライブで配信される。したがって、後で `Last-Event-ID` 付きで再開する
   * `subscribeEvents` の消費者は、そのポンプ前の内容イベントの再送を受け取れない（それらは JSON-RPC の
   * 応答だけを振り分けてイベントを捨てるポンプにライブ配信されたため）。これはポンプの役目 —
   * 購読者のいない `session/prompt` 応答の解決 — には問題ないが、完全なイベント履歴が必要な消費者は、
   * セッションの RPC を出す前に `subscribeEvents` を開くべきである。
   */
  private ensureSessionReplyPump(sessionId: string): () => void {
    let entry = this.sessionReplyPumps.get(sessionId);
    if (!entry) {
      const abort = new AbortController();
      const created = { abort, refs: 0 };
      entry = created;
      this.sessionReplyPumps.set(sessionId, created);
      // Capture the pump's error (e.g. `HTTP 401`, wrong content-type) so the
      // sweep can reject pendings WITH that reason instead of a generic message
      // — the caller can then tell an auth failure from a network drop.
      //
      // 日本語
      // ポンプのエラー（例: `HTTP 401`、誤った content-type）を記録し、掃除で汎用メッセージではなく
      // その理由で保留要求を reject できるようにする — 呼び出し側は認証失敗とネットワーク切断を区別できる。
      let pumpError: Error | undefined;
      void this.pumpSessionReplies(sessionId, abort.signal)
        .catch((err) => {
          pumpError = err instanceof Error ? err : new Error(String(err));
        })
        .finally(() => {
          if (this.sessionReplyPumps.get(sessionId) === created) {
            this.sessionReplyPumps.delete(sessionId);
          }
          // If the pump ended on its own (stream error) rather than via a clean
          // release (`abort` fires only when the last ref drops, after each
          // request already settled), reject this session's still-live pendings
          // so they don't hang. Scoped to THIS sessionId — the mirror of the
          // connection-stream sweep (§W2 race).
          //
          // 日本語
          // ポンプがきれいな解放（`abort` は最後の参照が外れたとき、つまり各要求が決着した後にしか発火しない）
          // ではなく自力で終わった（ストリームのエラー）場合、このセッションのまだ生きている保留要求を reject し、
          // 固まらないようにする。範囲はこの sessionId に限る — 接続ストリーム側の掃除と対になる（§W2 の競合）。
          if (!this._disposed && !abort.signal.aborted) {
            const reason =
              pumpError ??
              new Error('Session SSE reply stream closed unexpectedly');
            for (const [id, pending] of this.pending) {
              if (pending.sessionId !== sessionId) continue;
              pending.reject(reason);
              this.pending.delete(id);
            }
          }
        });
    }
    // 【補足】ここから下は参照カウントの管理。返す関数は 2 回呼ばれても 1 回分しか減らさない（released フラグ）。
    entry.refs += 1;
    let released = false;
    const active = entry;
    return () => {
      if (released) return;
      released = true;
      active.refs -= 1;
      if (active.refs <= 0) {
        active.abort.abort();
        if (this.sessionReplyPumps.get(sessionId) === active) {
          this.sessionReplyPumps.delete(sessionId);
        }
      }
    };
  }

  /**
   * Read a session-scoped `/acp` stream purely to route JSON-RPC *responses*
   * (`id`, no `method`) to `pending`. Notifications and agent→client requests
   * (`session/request_permission`, which also carry an `id`) are skipped — the
   * `method` guard prevents a permission request id from being mis-routed onto
   * a pending response slot.
   *
   * 日本語
   * セッション単位の `/acp` ストリームを、JSON-RPC の「応答」（`id` あり、`method` なし）を `pending` に
   * 振り分ける目的だけで読む。通知と、エージェント→クライアントの要求（`id` も持つ
   * `session/request_permission`）は飛ばす — `method` の確認により、許可要求の id が保留中の応答枠に
   * 誤って振り分けられるのを防ぐ。
   */
  private async pumpSessionReplies(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const headers: Record<string, string> = { Accept: 'text/event-stream' };
    if (this.token) headers['Authorization'] = `Bearer ${this.token}`;
    if (this.connectionId) headers['Acp-Connection-Id'] = this.connectionId;
    headers['Acp-Session-Id'] = sessionId;

    const res = await this._fetch(`${this.baseUrl}/acp`, { headers, signal });
    // Surface the HTTP status (401 stale token / 404 gone session / 5xx) in the
    // thrown error so the caller's sweep + any log can tell them apart. Caught
    // by `ensureSessionReplyPump`'s `.catch(() => {})`; the pending rejection
    // still happens in its `.finally`.
    //
    // 日本語
    // 投げる例外に HTTP ステータス（401 古いトークン / 404 消えたセッション / 5xx）を含め、呼び出し側の
    // 掃除やログで区別できるようにする。`ensureSessionReplyPump` の `.catch(() => {})` で捕まえられ、
    // 保留要求の reject はその `.finally` で行われる。
    // 【注意: 実装との差異】実際の `.catch` は空ではなく、エラーを pumpError に保存して reject 理由に使っている。
    if (!res.ok || !res.body) {
      throw new Error(
        `session reply pump: HTTP ${res.status} ${res.statusText}`,
      );
    }
    // Validate the content-type before parsing as SSE — mirror
    // `subscribeEventsInner`. A non-SSE 2xx body (an HTML error page / a JSON
    // proxy error injected by a CDN) would otherwise be fed to the frame parser,
    // which would consume garbage or hang waiting for `data:` lines that never
    // come. Don't leave the reply channel with weaker validation than events.
    //
    // 日本語
    // SSE として解析する前に content-type を検証する — `subscribeEventsInner` と同様。SSE でない 2xx の本文
    // （HTML のエラーページや CDN が差し込んだ JSON のプロキシエラー）は、さもないとフレーム解析器に渡され、
    // ゴミを消費するか、来ない `data:` 行を待って固まる。応答用の経路をイベント用より弱い検証のままにしない。
    const ct = res.headers.get('content-type') ?? '';
    if (!ct.toLowerCase().includes('text/event-stream')) {
      try {
        await res.body.cancel();
      } catch {
        /* body already consumed or no body （本文はすでに消費済み、または本文が無い） */
      }
      throw new Error(
        `session reply pump: expected content-type text/event-stream, got "${ct}"`,
      );
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    // Mirror `subscribeEventsInner`: keep the abort listener in a named ref so
    // `finally` can remove it (it's `once`, so a clean drain that never aborts
    // would otherwise leak it on a reused parent signal), and attach a no-op
    // `.catch` so a synchronous reject (signal already aborted) can't surface as
    // an unhandledrejection if the read loop throws before the race observes it.
    //
    // 日本語
    // `subscribeEventsInner` と同様: 中断リスナーを名前付き参照に保持して `finally` で外せるようにし
    // （`once` なので、一度も中断されない正常終了では、使い回される親シグナル上にリスナーが漏れてしまう）、
    // 何もしない `.catch` を付けて、race が観測する前に読み込みループが例外を投げた場合に、同期的な reject
    // （シグナルがすでに中断済み）が unhandledrejection として表に出ないようにする。
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      if (signal.aborted) {
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      onAbort = () =>
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    abortPromise.catch(() => {});

    try {
      while (!signal.aborted) {
        const { value, done } = await Promise.race([
          reader.read(),
          abortPromise,
        ]);
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        if (buf.length > MAX_SSE_BUF_CHARS) {
          throw new Error('session reply pump: SSE buffer exceeded cap');
        }
        const { frames, tail } = consumeFrames(buf);
        buf = tail;
        for (const rawFrame of frames) {
          const dataParts: string[] = [];
          for (const rawLine of rawFrame.split('\n')) {
            const line = rawLine.endsWith('\r')
              ? rawLine.slice(0, -1)
              : rawLine;
            if (line.startsWith('data:')) {
              dataParts.push(line.slice('data:'.length).replace(/^ /, ''));
            }
          }
          if (dataParts.length === 0) continue;
          let msg: unknown;
          try {
            msg = JSON.parse(dataParts.join('\n'));
          } catch {
            continue;
          }
          if (!isRecord(msg)) continue;
          // Only JSON-RPC responses (id present, NO method) route to pending —
          // skip notifications and permission requests (which carry a method).
          //
          // 日本語
          // JSON-RPC の応答（id あり、method なし）だけを pending に振り分ける —
          // 通知と許可要求（method を持つ）は飛ばす。
          if (!('id' in msg) || typeof msg['method'] === 'string') continue;
          const rid = msg['id'];
          if (typeof rid !== 'number') continue;
          const pending = this.pending.get(rid);
          if (pending) {
            // Defense-in-depth: a reply arriving on THIS session's stream must
            // not resolve a pending scoped to a different session. The daemon
            // enforces session ownership on `/acp`, but a future routing
            // regression must not silently cross-deliver across the SDK boundary.
            //
            // 日本語
            // 多層防御: この「セッション」のストリームに届いた応答で、別のセッションにスコープされた保留要求を
            // 解決してはならない。daemon は `/acp` でセッションの所有権を強制しているが、将来の振り分けの退行で
            // SDK の境界を越えて黙って誤配送されてはならない。
            if (
              pending.sessionId !== undefined &&
              pending.sessionId !== sessionId
            ) {
              continue;
            }
            this.pending.delete(rid);
            pending.resolve(msg as unknown as JsonRpcResponse);
          }
        }
      }
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      try {
        reader.cancel().catch(() => {});
      } catch {
        /* already closed （すでに閉じている） */
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ヘルパー関数
// ---------------------------------------------------------------------------

/**
 * Walk an object along a key path and return the leaf value if it's a
 * string, otherwise `undefined`.
 *
 * 日本語
 * オブジェクトをキーのパスに沿ってたどり、末端の値が文字列ならそれを、そうでなければ `undefined` を返す。
 * 例: extractConnectionId(result, ['_meta', 'qwen', 'connectionId']) は result._meta.qwen.connectionId を安全に読む。
 */
function extractConnectionId(obj: unknown, path: string[]): string | undefined {
  let cur: unknown = obj;
  for (const key of path) {
    if (!isRecord(cur)) return undefined;
    cur = cur[key];
  }
  return typeof cur === 'string' ? cur : undefined;
}
