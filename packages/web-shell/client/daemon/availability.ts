/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: daemon（qwen serve）への接続が「利用可能 / 利用不可 /
// 認証が必要」のどれかを追跡し、障害時は自動で /health → /capabilities を再プローブして
// 復旧を検知する可用性コントローラー（DaemonAvailability）を提供する。
// - ./workspace/DaemonWorkspaceProvider.tsx が DaemonAvailability を生成し
//   registerDaemonAvailability() で登録する。
// - ./rest-request.ts や ../components/terminal/TerminalPanel.tsx などは
//   findDaemonAvailability() で同じ接続の可用性を探し、createDaemonClient() で
//   fetch / transport を可用性監視付きにラップした DaemonClient を作る。
// - 状態は ../utils/service-availability.ts の ServiceAvailabilityState と共通の型。
// 利用不可の間は assertAvailable() がリクエストを即座に失敗させ、
// 「壊れたサーバーへ大量のリクエストを投げ続ける」ことを防ぐ。

import { DaemonClient } from '@qwen-code/sdk/daemon';
import type {
  DaemonCapabilities,
  DaemonClientOptions,
  DaemonTransport,
} from '@qwen-code/sdk/daemon';
import {
  ServiceUnavailableError,
  type ServiceAvailabilityController,
  type ServiceAvailabilityState,
} from '../utils/service-availability.js';

export type DaemonAvailabilityState = ServiceAvailabilityState;

// 【補足】可用性が 'available' でない間にリクエストしようとすると投げられるエラー。
// UI 側は isDaemonUnavailableError() で判定し、通常のエラー表示と区別できる。
export class DaemonUnavailableError extends ServiceUnavailableError {
  constructor() {
    super('The daemon is unavailable. Automatic refresh is paused.');
    this.name = 'DaemonUnavailableError';
  }
}

export function isDaemonUnavailableError(error: unknown): boolean {
  return error instanceof DaemonUnavailableError;
}

// 【補足】接続キー（baseUrl + token）→ 登録された可用性エントリ集合 のモジュール全体の
// レジストリ。同じキーで複数登録された場合は最後に登録されたものを使う（Set は挿入順を保持）。
// エントリをオブジェクトで包むのは、同一 DaemonAvailability が二重登録されても
// 解除関数がそれぞれ自分の分だけを消せるようにするため。
const connections = new Map<
  string,
  Set<{ availability: DaemonAvailability }>
>();
// 【補足】createDaemonClient() で作ったクライアント → その可用性 の対応。WeakMap なので
// クライアントが GC されれば自動的にエントリも消える（Java の WeakHashMap に相当）。
const clientConnections = new WeakMap<DaemonClient, DaemonAvailability>();
// 【補足】接続キーを作る。ブラウザ上では相対 URL を絶対 URL に解決し、末尾の / を除いて
// 正規化することで、表記ゆれ（'/' と 'http://host/'）でも同じキーになるようにする。
const keyOf = (baseUrl: string, token?: string) => {
  const resolved =
    typeof window === 'undefined'
      ? baseUrl
      : new URL(baseUrl || '/', window.location.origin).href;
  return JSON.stringify([resolved.replace(/\/+$/, ''), token ?? '']);
};

// 【補足】指定クライアント（あれば優先）または baseUrl+token に対応する可用性を探す。
// 見つからなければ undefined（可用性監視なしで動く）。
export function findDaemonAvailability(
  baseUrl: string,
  token?: string,
  client?: DaemonClient,
) {
  const owner = client && clientConnections.get(client);
  if (owner) return owner;
  const entries = connections.get(keyOf(baseUrl, token));
  return entries ? [...entries].at(-1)?.availability : undefined;
}

// 【補足】可用性を登録し、登録解除用の関数を返す（React の useEffect のクリーンアップで
// 呼ばれる想定）。最後の 1 件が消えたらキー自体を削除する。
export function registerDaemonAvailability(
  baseUrl: string,
  token: string | undefined,
  availability: DaemonAvailability,
): () => void {
  const key = keyOf(baseUrl, token);
  const entry = { availability };
  const entries = connections.get(key) ?? new Set<typeof entry>();
  entries.add(entry);
  connections.set(key, entries);
  return () => {
    if (entries.delete(entry) && entries.size === 0) connections.delete(key);
  };
}

const PROBE_TIMEOUT_MS = 5_000;
// A front proxy or rate limiter may ask for minutes; parking the shell past
// operator patience is worse than re-probing a little early.
//
// 日本語
// 前段のプロキシやレートリミッターは数分待てと指示してくることがある。運用者が待ちきれない
// ほど長くシェルを止めておくよりは、少し早めに再プローブする方がましである。
// 【補足】そのため Retry-After の値はこの上限（30 秒）で切り詰める。
const MAX_RETRY_AFTER_MS = 30_000;

// 【補足】HTTP の Retry-After ヘッダーを解釈してミリ秒に変換する。値は「秒数」または
// 「HTTP 日付」のどちらでもよいので、数値として解釈できなければ日付として扱う。
// 解釈できなければ undefined を返し、呼び出し側は既定のバックオフ間隔を使う。
function retryAfterMsFrom(response: Response): number | undefined {
  const header = response.headers.get('retry-after');
  if (!header) return undefined;
  const seconds = Number(header);
  const requested = Number.isFinite(seconds)
    ? seconds * 1_000
    : Date.parse(header) - Date.now();
  if (!Number.isFinite(requested)) return undefined;
  return Math.max(0, Math.min(requested, MAX_RETRY_AFTER_MS));
}

/** One recovery loop for all requests owned by an active daemon connection. （アクティブな daemon 接続に属する全リクエストで共有する、単一の復旧ループ。） */
// 【補足】状態遷移の概要:
//   available ──(ネットワーク障害)──▶ unavailable ──(プローブ成功)──▶ available
//             ──(401/5xx など)────▶ check() で確認し、失敗なら unavailable
//   プローブで 401/403 が返ると auth-required（自動再試行はせず、明示的な check(true) を待つ）。
// - generation: available から外れるたびに +1 される世代番号。障害発生前に開始した
//   リクエスト/プローブの結果が、新しい障害の状態を誤って上書きしないために使う。
// - getSnapshot/subscribe は React の useSyncExternalStore で購読できる形
//   （./availability-context.tsx 参照）。
export class DaemonAvailability implements ServiceAvailabilityController {
  private state: DaemonAvailabilityState = 'available';
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private probe?: Promise<void>;
  private controller?: AbortController;
  private attempt = 0;
  private generation = 0;
  private disposed = false;
  // 【補足】直近のプローブ成功時に取得した /capabilities の内容。復旧後に UI が
  // 機能フラグを再評価するために参照する。
  recoveredCapabilities?: DaemonCapabilities;

  constructor(
    private baseUrl: string,
    private token?: string,
    private nativeFetch: typeof globalThis.fetch = globalThis.fetch.bind(
      globalThis,
    ),
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  // 【補足】アロー関数のクラスフィールドにしているのは、this を束縛したまま
  // useSyncExternalStore などへ関数として渡せるようにするため。
  getSnapshot = (): DaemonAvailabilityState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private publish(state: DaemonAvailabilityState) {
    // Successful diagnostics also publish fresh capabilities without an outage.
    // （訳）障害がなくても、診断（プローブ）が成功したら新しい capabilities を通知する。
    // 【補足】そのため 'available' → 'available' の同値遷移だけは抑止せずにリスナーへ通知する。
    // available から外れる遷移では generation を進める。
    if (this.disposed || (this.state === state && state !== 'available'))
      return;
    if (this.state === 'available' && state !== 'available') this.generation++;
    this.state = state;
    for (const listener of this.listeners) listener();
  }

  assertAvailable() {
    if (this.disposed || this.state !== 'available') {
      throw new DaemonUnavailableError();
    }
  }

  // 【補足】可用性が available に戻るまで待つ Promise を返す。AbortSignal で中断されたら
  // その理由で reject、dispose されたら DaemonUnavailableError で reject する。
  // イベント購読（subscribeEvents）の開始前に使われる。
  waitUntilAvailable(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.disposed) return Promise.reject(new DaemonUnavailableError());
    if (this.state === 'available') return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        unsubscribe();
        signal?.removeEventListener('abort', aborted);
      };
      const aborted = () => {
        cleanup();
        reject(signal?.reason);
      };
      const unsubscribe = this.subscribe(() => {
        if (this.state === 'available' || this.disposed) {
          cleanup();
          if (this.disposed) reject(new DaemonUnavailableError());
          else resolve();
        }
      });
      signal?.addEventListener('abort', aborted, { once: true });
    });
  }

  getGeneration(): number {
    return this.generation;
  }

  // 【補足】リクエストの結果（失敗またはステータスコード）を報告し、必要なら状態を変える。
  // 判定ルール:
  //   1. dispose 済み、世代が古い、すでに DaemonUnavailableError なら無視
  //   2. 呼び出し側の中断（タイムアウト以外の abort）は障害ではないので無視
  //   3. fetch 由来の TypeError（ネットワーク到達不能）、トランスポート切断、
  //      "network request failed" は即座に unavailable にしてプローブ開始
  //   4. それ以外の TypeError / タイムアウト / 401・502・503・504 は、状態は変えずに
  //      プローブだけ走らせて本当に落ちているかを確認する
  reportFailure(
    error: unknown,
    signal?: AbortSignal,
    generation = this.generation,
    source: 'fetch' | 'consumer' = 'consumer',
  ) {
    if (
      this.disposed ||
      generation !== this.generation ||
      isDaemonUnavailableError(error)
    )
      return;
    const failure = (signal?.aborted ? signal.reason : error) as {
      name?: string;
      status?: number;
      message?: string;
    };
    if (
      signal?.aborted &&
      (signal.reason as { name?: string } | undefined)?.name !== 'TimeoutError'
    ) {
      return;
    }
    if (
      (source === 'fetch' && failure?.name === 'TypeError') ||
      failure?.name === 'DaemonTransportClosedError' ||
      failure?.message?.endsWith(': network request failed')
    ) {
      if (this.state === 'available') {
        this.publish('unavailable');
        void this.check();
      }
    } else if (
      failure?.name === 'TypeError' ||
      failure?.name === 'TimeoutError' ||
      [401, 502, 503, 504].includes(failure?.status ?? 0)
    ) {
      if (this.state === 'available') void this.check();
    }
  }

  // 【補足】fetch 関数をラップし、送信前に可用性をチェックし、結果を reportFailure() へ
  // 渡すようにする。世代番号は送信前に記録しておき、古い世代の結果は無視される。
  wrapFetch(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
    return async (input, init) => {
      const generation = this.generation;
      this.assertAvailable();
      try {
        const response = await fetch(input, init);
        this.reportFailure(
          { status: response.status },
          init?.signal ?? undefined,
          generation,
        );
        return response;
      } catch (error) {
        this.reportFailure(
          error,
          init?.signal ?? undefined,
          generation,
          'fetch',
        );
        throw error;
      }
    };
  }

  // 【補足】SDK のトランスポート（HTTP / WebSocket など）を可用性監視付きでラップする。
  // getter で元のトランスポートの状態を透過し、REST・fetch・イベント購読の各経路に
  // 可用性チェックと失敗報告を挟む。
  // 非同期ジェネレーター（async *）の中では外側の this を使えないため、
  // 必要なメソッドを事前に bind して変数に取っている。
  wrapTransport(transport: DaemonTransport): DaemonTransport {
    const waitUntilAvailable = this.waitUntilAvailable.bind(this);
    const reportFailure = this.reportFailure.bind(this);
    const getGeneration = this.getGeneration.bind(this);
    const assertAvailable = this.assertAvailable.bind(this);
    return {
      get type() {
        return transport.type;
      },
      get supportsReplay() {
        return transport.supportsReplay;
      },
      get connected() {
        return transport.connected;
      },
      restFetch: this.wrapFetch(transport.restFetch ?? this.nativeFetch),
      fetch: async (url, init, opts) => {
        const generation = this.generation;
        this.assertAvailable();
        try {
          const response = await transport.fetch(url, init, opts);
          this.reportFailure(
            { status: response.status },
            init.signal ?? undefined,
            generation,
          );
          return response;
        } catch (error) {
          this.reportFailure(
            error,
            init.signal ?? undefined,
            generation,
            'fetch',
          );
          throw error;
        }
      },
      // 【補足】イベントストリーム購読は、利用不可なら復旧まで待ってから開始する。
      // yield* で元のストリームの値をそのまま中継する。
      async *subscribeEvents(sessionId, opts) {
        await waitUntilAvailable(opts.signal);
        assertAvailable();
        const generation = getGeneration();
        try {
          yield* transport.subscribeEvents(sessionId, opts);
        } catch (error) {
          reportFailure(error, opts.signal, generation);
          throw error;
        }
      },
      dispose: () => transport.dispose(),
    };
  }

  // 【補足】復旧プローブを開始する（または進行中のものを返す）。
  // immediate=false のときは、再試行タイマー待ち中や auth-required 中なら何もしない。
  // immediate=true（ユーザーの「再試行」操作など）ならタイマーを取り消して即座に実行する。
  // Promise.resolve().then(...) で 1 tick 遅らせてから runProbe を呼び、
  // this.probe の代入を先に済ませて重複起動を防いでいる。
  check = (immediate = false): Promise<void> => {
    if (this.disposed) return Promise.resolve();
    if (this.probe) return this.probe;
    if (
      !immediate &&
      (this.timer !== undefined || this.state === 'auth-required')
    ) {
      return Promise.resolve();
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    this.probe = Promise.resolve().then(() => this.runProbe());
    return this.probe;
  };

  // 【補足】実際のプローブ処理。手順:
  //   1. GET /health が ok かつ JSON の status === 'ok' であることを確認
  //   2. GET /capabilities が ok で features 配列を含むことを確認
  //   3. 成功なら capabilities を保存し、試行回数をリセットして available を通知
  //   4. 失敗時、401/403 なら auth-required、それ以外は unavailable にして
  //      Retry-After または 5s→15s→30s のバックオフで再プローブを予約
  // 途中で generation が変わった（プローブ中に新たな障害が起きた）場合は結果を捨てる。
  private async runProbe() {
    if (this.disposed) return;
    const generation = this.generation;
    let superseded = false;
    const isCurrent = () => {
      if (this.disposed) return false;
      superseded = generation !== this.generation;
      return !superseded;
    };
    // Each leg gets its own deadline: a slow /health must not consume the
    // budget /capabilities needs to answer a cold-starting runtime.
    //
    // 日本語
    // 各リクエストに個別の期限を設ける: /health が遅くても、コールドスタート中の
    // ランタイムが /capabilities に応答するのに必要な時間を食いつぶしてはならない。
    const probeFetch = async (url: string): Promise<Response> => {
      const controller = new AbortController();
      this.controller = controller;
      const timeout = setTimeout(
        () => controller.abort(new DOMException('timeout', 'TimeoutError')),
        PROBE_TIMEOUT_MS,
      );
      try {
        return await this.nativeFetch(url, {
          headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
          cache: 'no-store' as const,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
        if (this.controller === controller) this.controller = undefined;
      }
    };
    let authenticated = true;
    let retryAfterMs: number | undefined;
    try {
      const health = await probeFetch(`${this.baseUrl}/health`);
      authenticated = health.status !== 401 && health.status !== 403;
      if (!health.ok) {
        retryAfterMs = retryAfterMsFrom(health);
        throw new Error('Daemon health check failed');
      }
      if ((await health.json()).status !== 'ok') {
        throw new Error('Daemon health check failed');
      }
      if (!isCurrent()) return;
      const response = await probeFetch(`${this.baseUrl}/capabilities`);
      authenticated = response.status !== 401 && response.status !== 403;
      if (!response.ok) {
        retryAfterMs = retryAfterMsFrom(response);
        throw new Error('Daemon capabilities check failed');
      }
      const capabilities = (await response.json()) as DaemonCapabilities;
      if (!Array.isArray(capabilities.features)) {
        throw new Error('Invalid daemon capabilities');
      }
      if (!isCurrent()) return;
      this.recoveredCapabilities = capabilities;
      this.attempt = 0;
      this.publish('available');
      superseded = generation !== this.generation;
    } catch {
      if (!isCurrent()) return;
      if (!authenticated) {
        this.publish('auth-required');
      } else {
        this.publish('unavailable');
        const delay =
          retryAfterMs ?? [5_000, 15_000, 30_000][Math.min(this.attempt++, 2)];
        this.timer = setTimeout(() => {
          this.timer = undefined;
          void this.check();
        }, delay);
      }
    } finally {
      this.probe = undefined;
      // A diagnostic probe started before a new outage cannot reopen traffic.
      // （訳）新しい障害の前に開始された診断プローブが、通信を再開させてはならない。
      // 【補足】そのため世代が変わっていたら、改めてプローブをやり直す。
      if (superseded && !this.disposed) void this.check();
    }
  }

  // 【補足】破棄処理。進行中のプローブを中断し、タイマーを止め、待機中の
  // waitUntilAvailable() が reject されるよう最後に一度リスナーへ通知してから全解除する。
  dispose() {
    this.disposed = true;
    this.state = 'unavailable';
    clearTimeout(this.timer);
    this.controller?.abort();
    for (const listener of this.listeners) listener();
    this.listeners.clear();
  }
}

// 【補足】DaemonClient を生成する。登録済みの可用性があれば、REST 用 fetch と
// トランスポートを可用性監視付きにラップし、クライアント → 可用性 の対応を記録する。
// 可用性がなければ素の DaemonClient を返す。
// fetch の優先順位: options.fetch → transport.restFetch → グローバル fetch。
export function createDaemonClient(
  options: DaemonClientOptions,
  availability = findDaemonAvailability(options.baseUrl, options.token),
): DaemonClient {
  if (!availability) return new DaemonClient(options);
  const client = new DaemonClient({
    ...options,
    fetch: availability.wrapFetch(
      options.fetch ??
        options.transport?.restFetch ??
        globalThis.fetch.bind(globalThis),
    ),
    ...(options.transport
      ? { transport: availability.wrapTransport(options.transport) }
      : {}),
  });
  clientConnections.set(client, availability);
  return client;
}
