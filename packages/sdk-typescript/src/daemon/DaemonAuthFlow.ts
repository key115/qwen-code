/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OAuth のデバイスフロー（Device Authorization Grant: 画面に表示された
// URL とコードをユーザーがブラウザで入力して認可する方式）を SDK から簡単に扱うための高レベルラッパー。
// DaemonClient の startDeviceFlow / getDeviceFlow / cancelDeviceFlow（daemon の HTTP API）を組み合わせ、
// 「開始 → ユーザーの認可完了まで GET でポーリング → 終端状態を返す」を 1 つのハンドルにまとめる。
// 利用例: `client.auth.start(...)`（DaemonClient.ts の `get auth()` がこのクラスのインスタンスを遅延生成して返す）。
import type { DaemonClient } from './DaemonClient.js';
import { DaemonHttpError } from './DaemonHttpError.js';
import type { DaemonAuthProviderId, DaemonDeviceFlowState } from './types.js';

/**
 * Grace period added past the daemon-stated `expiresAt` before
 * `awaitCompletion` gives up. Covers (a) clock skew between SDK and
 * daemon, (b) the daemon's own sweep interval (so we don't bail one
 * tick before the daemon would surface a synthetic `expired`
 * terminal), and (c) per-poll network latency.
 *
 * **Why 30 s, and which daemon constant it relates to.** The relevant
 * daemon-side constant is `DEVICE_FLOW_SWEEP_INTERVAL_MS` (the
 * interval at which the registry's sweeper RUNS — currently 30 s),
 * NOT `DEVICE_FLOW_TERMINAL_GRACE_MS` (the 5-minute window during
 * which terminal entries remain GET-able before eviction). One sweep
 * cycle past `expiresAt` is enough to flip the entry to a synthetic
 * `expired`/`expired_token` terminal state; once that happens the
 * SDK's GET poll will return it immediately. Waiting any longer
 * client-side just delays the inevitable. PR #4255 fold-in 6 review
 * thread #3.
 *
 * **Not** to be confused with `TERMINAL_GRACE_MS` — terminal entries
 * remain queryable for 5 minutes after they go terminal, but that's
 * a reconnect-affordance for SDK clients that want to *re-read* a
 * settled state, not a window `awaitCompletion` needs to wait
 * through. Keep this aligned with `SWEEP_INTERVAL_MS`; if the daemon
 * ever raises its sweep cadence, raise this in lockstep.
 *
 * 日本語
 * daemon が示した `expiresAt` を過ぎてから `awaitCompletion` が諦めるまでに足す猶予時間。
 * 次の 3 点を吸収する: (a) SDK と daemon の時計のずれ（clock skew）、(b) daemon 自身の掃除（sweep）間隔
 * （daemon が合成の `expired` 終端状態を出す 1 tick 前に諦めてしまわないように）、(c) ポーリングごとの
 * ネットワーク遅延。
 *
 * **なぜ 30 秒か、どの daemon 定数に対応するか。** 対応する daemon 側の定数は
 * `DEVICE_FLOW_SWEEP_INTERVAL_MS`（レジストリの掃除処理が「実行される」間隔 — 現在 30 秒）であり、
 * `DEVICE_FLOW_TERMINAL_GRACE_MS`（終端状態のエントリが削除されるまで GET で取得できる 5 分間）ではない。
 * `expiresAt` を掃除 1 周期分過ぎれば、エントリは合成の `expired`/`expired_token` 終端状態に切り替わり、
 * 以降は SDK の GET ポーリングがすぐにそれを返す。クライアント側でそれ以上待っても
 * 避けられない結果を遅らせるだけである。（PR #4255 fold-in 6 のレビュースレッド #3）
 *
 * `TERMINAL_GRACE_MS` と混同**しないこと** — 終端状態のエントリは終端になってから 5 分間
 * 照会できるが、それは決着済みの状態を*読み直したい* SDK クライアントの再接続のための余裕であり、
 * `awaitCompletion` が待つべき時間ではない。この値は `SWEEP_INTERVAL_MS` と揃えておくこと。
 * daemon が掃除の周期を延ばしたら、こちらも同時に延ばすこと。
 */
export const DEVICE_FLOW_EXPIRY_GRACE_MS = 30_000;

/**
 * High-level convenience wrapper around the four `client.*DeviceFlow*` HTTP
 * helpers. SDK users should normally write:
 *
 *   const flow = await client.auth.start({ providerId: 'qwen-oauth' });
 *   console.log(`Open ${flow.verificationUri}\nCode: ${flow.userCode}`);
 *   const result = await flow.awaitCompletion({ signal });
 *
 * `awaitCompletion` polls `client.getDeviceFlow(...)` at the daemon-
 * supplied `intervalMs`, honors `slow_down`-driven interval bumps via
 * `getDeviceFlow`'s response, and terminates when the daemon's view
 * reaches a terminal status (`authorized`, `expired`, `error`,
 * `cancelled`). The same `auth_device_flow_*` SSE events are emitted
 * by the daemon for clients that ARE already subscribed to a session
 * stream — those provide a real-time hint, but `awaitCompletion`
 * itself does not require an SSE subscription and works against any
 * client that can hit the GET endpoint.
 *
 * Issue #4175 PR 21.
 *
 * 日本語
 * 4 つの `client.*DeviceFlow*` HTTP ヘルパーを包む、高レベルの便利ラッパー。
 * SDK 利用者は通常次のように書く:
 *
 *   const flow = await client.auth.start({ providerId: 'qwen-oauth' });
 *   console.log(`Open ${flow.verificationUri}\nCode: ${flow.userCode}`);
 *   const result = await flow.awaitCompletion({ signal });
 *
 * `awaitCompletion` は daemon が指定した `intervalMs` 間隔で `client.getDeviceFlow(...)` をポーリングし、
 * `slow_down`（IdP からの「ポーリングを遅くせよ」）による間隔の延長を `getDeviceFlow` の応答経由で反映し、
 * daemon 側の状態が終端（`authorized`, `expired`, `error`, `cancelled`）になったら終了する。
 * daemon は同じ内容の `auth_device_flow_*` SSE イベントも、すでにセッションのストリームを
 * 購読しているクライアント向けに出す — それはリアルタイムのヒントにはなるが、`awaitCompletion`
 * 自体は SSE 購読を必要とせず、GET エンドポイントを呼べるクライアントならどれでも動く。
 *
 */
export interface DaemonAuthFlowHandle {
  deviceFlowId: string;
  providerId: DaemonAuthProviderId;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresAt: number;
  intervalMs: number;
  /** True iff the daemon returned an existing pending entry rather than
   *  starting a fresh IdP request. （日本語: daemon が新しく IdP（認可サーバー）へのリクエストを始めたのではなく、保留中の既存エントリを返した場合に限り true） */
  attached: boolean;
  /** Block until the daemon settles the flow into a terminal state, then
   *  return the final state. The promise rejects on `signal.abort()`. （日本語: daemon がフローを終端状態に決着させるまで待ち、最終状態を返す。`signal.abort()` で Promise は reject される） */
  awaitCompletion(
    opts?: AwaitCompletionOptions,
  ): Promise<DaemonDeviceFlowState>;
  /** Cancel the in-flight device flow on the daemon. Idempotent. （daemon 上の進行中のデバイスフローを取り消す。冪等（何度呼んでも同じ結果）） */
  cancel(): Promise<void>;
}

/** 日本語: awaitCompletion() のオプション。 */
export interface AwaitCompletionOptions {
  /** Aborts both SSE consumption and GET-fallback polling. （SSE の受信と GET フォールバックのポーリングの両方を中断する） */
  signal?: AbortSignal;
  /** Called whenever the daemon reports an upstream `slow_down` (mirroring
   *  the `auth_device_flow_throttled` event). The new effective interval
   *  is the value the SDK will use for the next GET poll. （日本語: daemon が上流の `slow_down` を報告するたびに呼ばれる（`auth_device_flow_throttled` イベントに対応）。新しい実効間隔は、SDK が次の GET ポーリングで使う値である） */
  onThrottled?: (intervalMs: number) => void;
  /** Optional override of the GET-fallback interval. Defaults to the
   *  daemon-supplied `intervalMs` from `start(...)` and respects bumps
   *  from `slow_down`. （日本語: GET フォールバックの間隔を上書きする任意指定。既定は `start(...)` で daemon が返した `intervalMs` で、`slow_down` による延長も反映される） */
  pollOverrideMs?: number;
  /** Hard ceiling on `awaitCompletion`'s wall-clock duration, in ms.
   *  When omitted, `awaitCompletion` runs until the daemon-stated
   *  `expiresAt` plus `DEVICE_FLOW_EXPIRY_GRACE_MS` (default 30s),
   *  which lets the daemon's own sweeper surface the authoritative
   *  terminal state instead of timing out client-side. Set explicitly
   *  to clamp the wait shorter; values past `expiresAt` will still see
   *  the daemon return `expired` once its sweeper fires. （日本語: `awaitCompletion` の実時間（wall-clock）での上限（ミリ秒）。省略時は daemon が示した `expiresAt` + `DEVICE_FLOW_EXPIRY_GRACE_MS`（既定 30 秒）まで動き、クライアント側のタイムアウトではなく daemon の掃除処理が正式な終端状態を出すのを待つ。明示すると待ち時間を短く制限できる。`expiresAt` を超える値でも、掃除処理が動けば daemon は `expired` を返す） */
  timeoutMs?: number;
}

// 【補足】ポーリングを終える終端状態の集合。ReadonlySet は読み取り専用の Set 型（Java の Collections.unmodifiableSet に相当）。
const TERMINAL_STATUSES: ReadonlySet<DaemonDeviceFlowState['status']> = new Set(
  ['authorized', 'expired', 'error', 'cancelled'],
);

// 【補足】DaemonAuthFlow: デバイスフローの開始・状態取得・取消を提供するクラス。
// `constructor(private readonly client: ...)` は TypeScript のパラメータプロパティ構文で、
// 引数の宣言と同時に同名の private フィールドを定義・代入する（Java で書くフィールド宣言＋代入を省略できる）。
export class DaemonAuthFlow {
  constructor(private readonly client: DaemonClient) {}

  async start(opts: {
    providerId: DaemonAuthProviderId;
    clientId?: string;
  }): Promise<DaemonAuthFlowHandle> {
    // 【補足】daemon にフロー開始を依頼し、返ってきた情報（ユーザーコード・URL 等）と
    // cancel / awaitCompletion の操作をまとめたハンドルを返す。ユーザーに URL とコードを表示するのは呼び出し側の役目。
    const initial = await this.client.startDeviceFlow(opts);
    const handleClient = this.client;
    const handle: DaemonAuthFlowHandle = {
      deviceFlowId: initial.deviceFlowId,
      providerId: initial.providerId,
      userCode: initial.userCode,
      verificationUri: initial.verificationUri,
      verificationUriComplete: initial.verificationUriComplete,
      expiresAt: initial.expiresAt,
      intervalMs: initial.intervalMs,
      attached: initial.attached,
      cancel: () =>
        handleClient.cancelDeviceFlow(initial.deviceFlowId, {
          clientId: opts.clientId,
        }),
      awaitCompletion: async (waitOpts = {}) => {
        const finalState = await awaitCompletion(
          handleClient,
          initial,
          opts.clientId,
          waitOpts,
        );
        return finalState;
      },
    };
    return handle;
  }

  status(deviceFlowId: string, opts?: { clientId?: string }) {
    return this.client.getDeviceFlow(deviceFlowId, opts);
  }

  cancel(deviceFlowId: string, opts?: { clientId?: string }) {
    return this.client.cancelDeviceFlow(deviceFlowId, opts);
  }
}

async function awaitCompletion(
  client: DaemonClient,
  start: {
    deviceFlowId: string;
    intervalMs: number;
    expiresAt: number;
    providerId: DaemonAuthProviderId;
  },
  clientId: string | undefined,
  opts: AwaitCompletionOptions,
): Promise<DaemonDeviceFlowState> {
  //
  // 日本語
  // ワークスペース単位のイベントは、その時点で生きているセッションのバスを通じて配信されるが、
  // `awaitCompletion` はワークスペース単位（セッション ID なし）なので、1 本の SSE ストリームに
  // つなぐことはここでは安定した約束にならない。daemon が持つ正式なデバイスフロー状態に対する
  // GET ポーリングが万能な経路であり、`auth_device_flow_*` イベントは、すでにセッションの
  // ストリームを購読しているクライアントにとってのリアルタイムのヒントにとどまる。
  // Workspace-scoped events fan out through whatever session buses
  // happen to be live, but `awaitCompletion` is workspace-level (no
  // session id) — so attaching to a single SSE stream isn't a stable
  // contract here. GET polling against the daemon's authoritative
  // device-flow state is the universal path; `auth_device_flow_*`
  // events remain a real-time hint for clients that ARE already
  // subscribed to a session stream.
  return await pollUntilTerminal(client, start, clientId, opts);
}

/**
 * Read the daemon's view of a device flow, mapping a 404 from the
 * GET endpoint to a synthetic terminal `error`/`not_found_or_evicted`
 * state instead of letting `DaemonHttpError(404)` escape. PR #4255
 * fold-in 7 review thread #4: extracted from the inline catch in
 * `pollUntilTerminal` so the timeout-ceiling final read uses the same
 * logic — without this, the ceiling read would reject with a raw
 * `DaemonHttpError` if the daemon evicted the entry exactly at the
 * boundary, breaking `awaitCompletion`'s "always returns a settled
 * `DaemonDeviceFlowState`" contract.
 *
 * 日本語
 * daemon 上のデバイスフローの状態を読む。GET エンドポイントの 404 は `DaemonHttpError(404)` として
 * 外に漏らさず、合成の終端状態 `error`/`not_found_or_evicted` に変換する。PR #4255 fold-in 7
 * レビュースレッド #4: `pollUntilTerminal` 内のインラインの catch から切り出し、タイムアウト上限での
 * 最終読み込みでも同じ処理を使うようにした — これが無いと、daemon がちょうど境界でエントリを
 * 削除した場合に上限での読み込みが生の `DaemonHttpError` で reject され、`awaitCompletion` の
 * 「必ず決着済みの `DaemonDeviceFlowState` を返す」という約束が破れてしまう。
 */
async function getDeviceFlowOrSynthetic404(
  client: DaemonClient,
  start: {
    deviceFlowId: string;
    providerId: DaemonAuthProviderId;
  },
  clientId: string | undefined,
  signal: AbortSignal | undefined,
): Promise<DaemonDeviceFlowState> {
  try {
    return await client.getDeviceFlow(start.deviceFlowId, {
      clientId,
      signal,
    });
  } catch (err: unknown) {
    if (err instanceof DaemonHttpError && err.status === 404) {
      // PR #4255 fold-in 3 (#4): a 404 here can mean (a) the entry
      // expired and the sweeper reaped it past the terminal grace
      // window, (b) the daemon was restarted and lost the registry,
      // (c) the deviceFlowId was wrong / spoofed. The earlier
      // synthetic `'expired'` status conflated all three. Surface
      // `status: 'error'` + `errorKind: 'not_found_or_evicted'` so
      // SDK consumers can distinguish "your flow expired during your
      // disconnect" from "this id was never valid on this daemon."
      //
      // 日本語
      // PR #4255 fold-in 3 (#4): ここでの 404 は (a) エントリが期限切れになり、終端の猶予期間を過ぎて
      // 掃除処理に回収された、(b) daemon が再起動してレジストリを失った、(c) deviceFlowId が誤り／偽装、
      // のいずれかを意味しうる。以前の合成 `'expired'` ステータスはこの 3 つを区別できなかった。
      // `status: 'error'` + `errorKind: 'not_found_or_evicted'` を返すことで、SDK 利用者は
      // 「切断中にフローが期限切れになった」と「この ID はこの daemon で一度も有効でなかった」を区別できる。
      return {
        deviceFlowId: start.deviceFlowId,
        providerId: start.providerId,
        status: 'error',
        errorKind: 'not_found_or_evicted',
        hint: 'device-flow not found on daemon (evicted past terminal grace, daemon restart, or unknown deviceFlowId)',
        createdAt: Date.now(),
      };
    }
    throw err;
  }
}

/**
 * Validate an `AwaitCompletionOptions` numeric field. PR #4255
 * fold-in 7 review thread #5: `NaN` / `Infinity` from a misbehaving
 * caller would otherwise produce a `ceiling` of `NaN` (so `now >=
 * ceiling` is always `false` — the loop runs forever) or a
 * `setTimeout(NaN)` (Node clamps to a 1 ms delay — tight polling
 * loop). Reject non-finite-positive values; when the caller's intent
 * was sloppy ("a long timeout") they fall back to the documented
 * default rather than getting a pathological loop.
 *
 * 日本語
 * `AwaitCompletionOptions` の数値フィールドを検証する。PR #4255 fold-in 7 レビュースレッド #5:
 * おかしな呼び出し側から `NaN` / `Infinity` が来ると、`ceiling` が `NaN` になる（`now >= ceiling` が
 * 常に `false` — ループが永久に回る）か、`setTimeout(NaN)` になる（Node は 1 ms の遅延に丸める —
 * 忙しいポーリングループになる）。有限の正の値以外は拒否する。呼び出し側の意図がいい加減
 * （「長めのタイムアウト」）でも、異常なループではなく文書化された既定値にフォールバックする。
 * 【補足】戻り値 undefined は「無効なので既定値を使え」という意味。
 */
function sanitizePositiveMs(
  raw: number | undefined,
  opts: { allowZero?: boolean } = {},
): number | undefined {
  if (raw === undefined) return undefined;
  if (!Number.isFinite(raw)) return undefined;
  // PR #4255 fold-in 9 review thread #6: `timeoutMs: 0` is the
  // documented "settle immediately, return current daemon view"
  // contract — must be honored, not collapsed to falsy. Opt-in via
  // `allowZero` so `pollOverrideMs: 0` still falls back to the
  // default (a 0 ms poll interval is a tight loop, not a useful
  // contract).
  //
  // 日本語
  // PR #4255 fold-in 9 レビュースレッド #6: `timeoutMs: 0` は文書化された「即座に決着し、daemon の
  // 現在の状態を返す」という約束であり、偽値（falsy）として潰さず尊重しなければならない。
  // `allowZero` で明示的に許可する方式にしているので、`pollOverrideMs: 0` は従来どおり既定値に
  // フォールバックする（0 ms のポーリング間隔は忙しいループであり、有用な約束ではない）。
  if (opts.allowZero ? raw < 0 : raw <= 0) return undefined;
  return raw;
}

// 【補足】pollUntilTerminal: デバイスフローが終端状態になるまで GET でポーリングする本体。
// 1. 入力値を検証し、待機の上限時刻（ceiling）とポーリング間隔（最低 1 秒）を決める。
// 2. ループ: 中断チェック → 上限超過なら最後に 1 回読んで返す → 状態を取得。
// 3. daemon が返す間隔が変わっていれば（slow_down）間隔を更新し onThrottled で通知する。
// 4. 終端状態なら返し、そうでなければ interval だけ待って繰り返す。
async function pollUntilTerminal(
  client: DaemonClient,
  start: {
    deviceFlowId: string;
    intervalMs: number;
    expiresAt: number;
    /** Carried through from the parent `start` so the synthetic 404
     *  fallback below reports the actual provider rather than the
     *  hardcoded `'qwen-oauth'` (PR #4255 review C1). （日本語: 親の `start` から引き継ぎ、下の合成 404 フォールバックがハードコードされた `'qwen-oauth'` ではなく実際のプロバイダーを報告できるようにする（PR #4255 レビュー C1）） */
    providerId: DaemonAuthProviderId;
  },
  clientId: string | undefined,
  opts: AwaitCompletionOptions,
): Promise<DaemonDeviceFlowState> {
  const signal = opts.signal;
  // PR #4255 fold-in 7 review thread #5: validate caller-supplied
  // numeric inputs BEFORE composing the ceiling / interval. NaN /
  // Infinity slip past the original `?? default` form (they're
  // truthy-ish) and break the loop's wall-clock guard.
  //
  // 日本語
  // PR #4255 fold-in 7 レビュースレッド #5: 呼び出し側から渡された数値は、上限や間隔を組み立てる
  // 「前に」検証する。NaN / Infinity は元の `?? default` 形式をすり抜け（null/undefined ではないため）、
  // ループの実時間ガードを壊してしまう。
  const sanitizedTimeoutMs = sanitizePositiveMs(opts.timeoutMs, {
    allowZero: true,
  });
  const sanitizedPollOverrideMs = sanitizePositiveMs(opts.pollOverrideMs);
  // PR #4255 fold-in 9 review thread #6: use `!== undefined` (not
  // truthy check) so `timeoutMs: 0` produces a `ceiling = Date.now()`
  // — which the loop's `now >= ceiling` guard will satisfy on the
  // very first iteration, returning the daemon's current snapshot
  // immediately. The earlier `?` form treated 0 as falsy and
  // silently fell back to the default.
  //
  // 日本語
  // PR #4255 fold-in 9 レビュースレッド #6: 真偽判定ではなく `!== undefined` を使うことで、
  // `timeoutMs: 0` が `ceiling = Date.now()` を生む — ループの `now >= ceiling` ガードが
  // 最初の反復で成立し、daemon の現在のスナップショットをすぐに返す。以前の `?` 形式は 0 を
  // 偽値として扱い、黙って既定値にフォールバックしていた。
  const ceiling =
    sanitizedTimeoutMs !== undefined
      ? Date.now() + sanitizedTimeoutMs
      : start.expiresAt + DEVICE_FLOW_EXPIRY_GRACE_MS;
  let interval = Math.max(
    1_000,
    sanitizedPollOverrideMs ?? start.intervalMs ?? 5_000,
  );
  let lastIntervalMs = interval;
  while (true) {
    if (signal?.aborted) {
      throw signalAbortError(signal);
    }
    const now = Date.now();
    if (now >= ceiling) {
      // PR #4255 fold-in 7 #4: route the ceiling read through the
      // same 404-aware helper as the loop body. A 404 at the
      // boundary is a settled state, not a throw.
      //
      // 日本語
      // PR #4255 fold-in 7 #4: 上限到達時の読み込みも、ループ本体と同じ 404 対応ヘルパーを通す。
      // 境界での 404 は例外ではなく決着済みの状態として扱う。
      return await getDeviceFlowOrSynthetic404(client, start, clientId, signal);
    }
    const snapshot = await getDeviceFlowOrSynthetic404(
      client,
      start,
      clientId,
      signal,
    );
    if (snapshot.intervalMs && snapshot.intervalMs !== lastIntervalMs) {
      lastIntervalMs = snapshot.intervalMs;
      interval = snapshot.intervalMs;
      opts.onThrottled?.(snapshot.intervalMs);
    }
    if (TERMINAL_STATUSES.has(snapshot.status)) return snapshot;
    await waitFor(interval, signal);
  }
}

// 【補足】waitFor: ms ミリ秒待つ。待機中に signal が中断されたら即座に reject する（中断可能な sleep）。
// abort リスナーはタイマー完了時・中断時のどちらでも外し、リスナーの溜まり（メモリリーク）を防ぐ。
async function waitFor(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw signalAbortError(signal);
  await new Promise<void>((resolve, reject) => {
    // PR #4255 review C5: do NOT `unref()` this timer. The earlier
    // version did, which on a standalone Node CLI/script that does
    // `await client.auth.start().awaitCompletion()` and nothing else
    // could leave Node with no remaining ref'd handles between polls
    // and exit the process before the user finishes authorization.
    // This sleep is foreground work the caller explicitly awaits;
    // unref'ing it broke the contract.
    //
    // 日本語
    // PR #4255 レビュー C5: このタイマーは `unref()` しては「いけない」。以前の版は unref していたため、
    // `await client.auth.start().awaitCompletion()` だけを行う単独の Node CLI/スクリプトでは、
    // ポーリングの合間に参照中のハンドルが無くなり、ユーザーが認可を終える前にプロセスが
    // 終了してしまうことがあった。このスリープは呼び出し側が明示的に await している前景の処理であり、
    // unref するとその約束が壊れる。
    const handle = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(signalAbortError(signal));
    };
    function cleanup() {
      clearTimeout(handle);
      signal?.removeEventListener('abort', onAbort);
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

// 【補足】signalAbortError: AbortSignal の reason（中断理由）を Error に変換する。
// reason が Error ならそのまま、文字列なら Error に包み、どちらでもなければ汎用の 'aborted' エラーにする。
function signalAbortError(signal: AbortSignal | undefined): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  if (typeof reason === 'string') return new Error(reason);
  return new Error('aborted');
}
