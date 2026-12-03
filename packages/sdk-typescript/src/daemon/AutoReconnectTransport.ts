/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: daemon との通信路（DaemonTransport: REST+SSE / ACP WebSocket / ACP HTTP）を
// 包むデコレーター（decorator）。内側のトランスポートが DaemonTransportClosedError（接続が閉じた）を
// 投げたら、新しいトランスポートを作り直して 1 回だけ再試行する。
// 外部には transports.ts から公開され、SDK 利用者が DaemonClient に渡して使う（任意機能）。
// 関連: DaemonTransport.ts（インターフェース定義）、RestSseTransport.ts（最終的なフォールバック先）。
import type { DaemonEvent } from './types.js';
import type {
  DaemonTransport,
  DaemonTransportFetchOptions,
  DaemonTransportSubscribeOptions,
  DaemonTransportType,
} from './DaemonTransport.js';
import { DaemonTransportClosedError } from './DaemonTransport.js';
import { RestSseTransport } from './RestSseTransport.js';

/**
 * Factory function that creates a transport given the type hint.
 * The caller supplies this to `AutoReconnectTransport` so the
 * reconnect logic can recreate the preferred transport without
 * importing every concrete class itself.
 *
 * 日本語
 * 種別のヒントを受け取ってトランスポートを作るファクトリ関数。
 * 呼び出し側がこれを `AutoReconnectTransport` に渡すことで、再接続処理は
 * 具象クラスをすべて自分で import しなくても、優先するトランスポートを作り直せる。
 * 【補足】戻り値は同期でも Promise でもよい（WebSocket の接続確立を待つ場合などは Promise）。
 */
export type TransportFactory = (
  type: DaemonTransportType,
) => DaemonTransport | Promise<DaemonTransport>;

/**
 * Optional wrapper transport that handles reconnection on
 * `DaemonTransportClosedError`.
 *
 * On a transport-closed error:
 *   1. Attempt to recreate the preferred transport via `factory`.
 *   2. If that fails, fall back to a `RestSseTransport` (always works
 *      against a daemon that's still running).
 *   3. Re-initialize the new transport and retry the failed call.
 *
 * **Session-level recovery** (re-attaching the ACP session) is NOT
 * handled here — the caller must `session/load` after the transport
 * layer reconnects. This transport only provides transport-level
 * reconnection.
 *
 * 日本語
 * `DaemonTransportClosedError` 発生時の再接続を担当する、任意で使うラッパートランスポート。
 *
 * トランスポートが閉じたエラーを受けたら:
 *   1. `factory` で優先トランスポートの再作成を試みる。
 *   2. 失敗したら `RestSseTransport` にフォールバックする（daemon が動いていれば必ず使える）。
 *   3. 新しいトランスポートを再初期化し、失敗した呼び出しを再試行する。
 *      【注意: 実装との差異】このクラス自体は明示的な初期化処理を呼ばず、新しいトランスポートで
 *      呼び出しを再実行するだけ（初期化が要るなら factory 側で済ませておく前提）。
 *
 * **セッション単位の復旧**（ACP セッションの再アタッチ）はここでは扱わない —
 * トランスポート層が再接続した後に、呼び出し側が `session/load` する必要がある。
 * このトランスポートはトランスポート層の再接続だけを提供する。
 */
export class AutoReconnectTransport implements DaemonTransport {
  private inner: DaemonTransport;
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly preferredType: DaemonTransportType;
  private readonly factory?: TransportFactory;
  private _disposed = false;

  /** Mutex: only one reconnect attempt at a time. （排他制御（mutex）: 再接続の試行は同時に 1 つだけ） */
  private reconnecting: Promise<void> | undefined;

  // 【補足】REST 呼び出し用の fetch 関数。DaemonTransport インターフェースの一部で、
  // DaemonClient が ACP 経由で運べない REST エンドポイントを呼ぶときに使う【推測】。
  readonly restFetch: typeof globalThis.fetch;

  constructor(opts: {
    baseUrl: string;
    token?: string;
    fetch?: typeof globalThis.fetch;
    preferredType?: DaemonTransportType;
    factory?: TransportFactory;
    initial?: DaemonTransport;
  }) {
    // 【補足】fetch 関数の決定順: 明示指定 → 初期トランスポートの restFetch → グローバル fetch。
    // `.bind(globalThis)` は this を固定するため（素の fetch を変数に入れて呼ぶと環境によって
    // "Illegal invocation" になる）。初期トランスポートが無ければ REST+SSE から始める。
    this.baseUrl = opts.baseUrl;
    this.token = opts.token;
    this.fetchFn =
      opts.fetch ??
      opts.initial?.restFetch ??
      globalThis.fetch.bind(globalThis);
    this.restFetch = this.fetchFn;
    this.preferredType = opts.preferredType ?? 'rest';
    this.factory = opts.factory;
    this.inner =
      opts.initial ??
      new RestSseTransport(this.baseUrl, this.token, this.fetchFn);
  }

  // 【補足】以下の getter は内側のトランスポートの状態をそのまま見せる（再接続で中身が変わっても追従する）。
  get type(): DaemonTransportType {
    return this.inner.type;
  }

  get supportsReplay(): boolean {
    return this.inner.supportsReplay;
  }

  get connected(): boolean {
    return !this._disposed && this.inner.connected;
  }

  async fetch(
    url: string,
    init: RequestInit,
    opts?: DaemonTransportFetchOptions,
  ): Promise<Response> {
    if (this._disposed) throw new DaemonTransportClosedError();

    // 【補足】接続が閉じたエラーのときだけ再接続して 1 回再試行する。それ以外のエラーや、
    // 再試行でも失敗した場合はそのまま呼び出し元へ伝える。再接続待ちの間に dispose() されたら閉じたエラーにする。
    try {
      return await this.inner.fetch(url, init, opts);
    } catch (err) {
      if (err instanceof DaemonTransportClosedError && !this._disposed) {
        await this.reconnect();
        if (this._disposed) throw new DaemonTransportClosedError();
        return this.inner.fetch(url, init, opts);
      }
      throw err;
    }
  }

  // 【補足】`async *` は非同期ジェネレーター。`yield*` は内側のジェネレーターの値をそのまま流す委譲構文。
  // 購読中に接続が切れたら再接続し、新しいトランスポートで購読し直す。
  // 【推測】途中まで受け取ったイベントの続きからではなく、opts（lastEventId 等）のまま再購読するため、
  // 重複・欠落の扱いは呼び出し側（lastEventId 管理）に依存する。
  async *subscribeEvents(
    sessionId: string,
    opts: DaemonTransportSubscribeOptions = {},
  ): AsyncGenerator<DaemonEvent> {
    if (this._disposed) throw new DaemonTransportClosedError();

    try {
      yield* this.inner.subscribeEvents(sessionId, opts);
    } catch (err) {
      if (err instanceof DaemonTransportClosedError && !this._disposed) {
        await this.reconnect();
        if (this._disposed) throw new DaemonTransportClosedError();
        yield* this.inner.subscribeEvents(sessionId, opts);
      } else {
        throw err;
      }
    }
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this.inner.dispose();
  }

  // -- Internal ---------------------------------------------------------- （内部の処理）

  private async reconnect(): Promise<void> {
    // Mutex: if a reconnect is already in progress, wait for it
    // instead of starting a concurrent attempt (reconnect storm).
    //
    // 日本語
    // 排他制御: すでに再接続中なら、並行して別の試行を始める（再接続の嵐: reconnect storm）のではなく、
    // その完了を待つ。
    // 【補足】複数の fetch / 購読が同時に切断エラーを受けても、共有の Promise を待つだけになる。
    // finally で reconnecting を空に戻すので、次の切断時にはまた新しく再接続できる。
    if (this.reconnecting) return this.reconnecting;
    this.reconnecting = this._doReconnect().finally(() => {
      this.reconnecting = undefined;
    });
    return this.reconnecting;
  }

  private async _doReconnect(): Promise<void> {
    // Dispose the old transport.
    // 古いトランスポートを破棄する。
    try {
      this.inner.dispose();
    } catch {
      /* already disposed （すでに破棄済み） */
    }

    // Try preferred transport via factory.
    // factory で優先トランスポートを試す。
    let replacement: DaemonTransport | undefined;
    if (this.factory) {
      try {
        replacement = await this.factory(this.preferredType);
      } catch {
        // Factory failed — fall back to REST.
        // 日本語: factory が失敗した — REST にフォールバックする。
      }
    }

    if (this._disposed) {
      // 【補足】再接続中に dispose() された場合、作ったばかりのトランスポートを片付けて閉じたエラーにする
      // （放置すると WebSocket などが開いたまま漏れる）。
      try {
        replacement?.dispose();
      } catch {
        /* cleanup must not replace the closure error （後片付けの失敗で「閉じた」エラーを置き換えてはならない） */
      }
      throw new DaemonTransportClosedError();
    }

    // Use the preferred transport, or fall back to REST.
    // 優先トランスポートを使う。なければ REST にフォールバックする。
    this.inner =
      replacement ??
      new RestSseTransport(this.baseUrl, this.token, this.fetchFn);
  }
}
