/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 非同期処理を指数バックオフ（exponential backoff）＋ジッター（jitter）で
// 再試行する汎用ユーティリティ retryWithBackoff() と、その既定のリトライ判定・待機処理を提供する。
// LLM API 呼び出しの再試行の中核で、主な呼び出し元は packages/core/src/core/llm-chat.ts
// （ストリーミング API 呼び出し）、packages/core/src/core/baseLlmClient.ts、packages/core/src/core/client.ts、
// packages/core/src/tools/mcp-client.ts（MCP の OAuth 設定取得など）。
// 関連ファイル: retryPolicy.ts（待ち時間計算・Retry-After 解析）、retryErrorClassification.ts（エラー分類）、
// retryContext.ts（試行回数などを非同期コンテキストで伝える）、retry-wait.ts（待機の開始/終了通知）。
// 「永続リトライモード（persistent mode）」は無人実行（CI など）向けで、429/529 を上限なく待ち続ける。
import type { GenerateContentResponse } from '@google/genai';
import { AuthType } from './auth-type.js';
import {
  isQwenQuotaExceededError,
  isQuotaExhaustedError,
  formatQuotaExhaustedMessage,
} from './quotaErrorDetection.js';
import { createDebugLogger } from './debugLogger.js';
import { getErrorStatus } from './errors.js';
import { getRetryAfterDelayMs, getRetryDelayMs } from './retryPolicy.js';
import {
  classifyRetryError,
  isRetryableUpstreamError,
} from './retryErrorClassification.js';
import { retryContext } from './retryContext.js';
import { beginRetryWait } from './retry-wait.js';
import { ResponsesHttpError } from './responses-http-error.js';

const debugLogger = createDebugLogger('RETRY');

// Persistent retry mode constants
// 永続リトライモード用の定数
const PERSISTENT_MAX_BACKOFF_MS = 5 * 60 * 1000; // 5 minutes — single retry backoff cap （5 分 — 1 回あたりのバックオフ上限）
const PERSISTENT_CAP_MS = 6 * 60 * 60 * 1000; // 6 hours — absolute single wait cap （6 時間 — 1 回の待機の絶対上限）
const HEARTBEAT_INTERVAL_MS = 30_000; // 30 seconds （30 秒。待機中にハートビートを送る間隔）

// 【補足】HTTP ステータスを持ち得るエラーの型。TypeScript のインターフェースは構造的型付けなので、
// status プロパティを持つ Error なら明示的に implements しなくてもこの型として扱える（Java と異なる点）。
export interface HttpError extends Error {
  status?: number;
}

// 【補足】永続リトライの長い待機中に heartbeatFn へ渡す情報（試行回数・残り待機時間・原因エラー）。
// 呼び出し側は CI のログ出力などに使い、ジョブが無出力タイムアウトで殺されるのを防ぐ。
export interface HeartbeatInfo {
  attempt: number;
  remainingMs: number;
  error: unknown;
}

/**
 * Information passed to `RetryOptions.onRetry` after each failed attempt.
 * Lets callers (LLM call sites) emit `ApiRetryEvent` telemetry without
 * coupling `retry.ts` to telemetry concerns.
 *
 * 日本語
 * 試行が失敗するたびに `RetryOptions.onRetry` へ渡される情報。
 * 呼び出し元（LLM 呼び出し箇所）が `ApiRetryEvent` テレメトリーを送れるようにしつつ、
 * `retry.ts` 自体はテレメトリーの関心事に依存しないようにするためのもの。
 */
export interface RetryAttemptInfo {
  /**
   * 1-based monotonic iteration counter — same value as ALS context's `attempt`.
   *
   * 日本語
   * 1 始まりで単調増加する反復カウンター。非同期コンテキスト（ALS）の `attempt` と同じ値。
   */
  attempt: number;
  error: unknown;
  errorStatus?: number;
  /** Computed backoff delay that follows this failed attempt (ms). （この失敗した試行の後に行うバックオフ待機時間（ミリ秒）の計算値） */
  delayMs: number;
}

// 【補足】retryWithBackoff の設定。主な項目:
// - maxAttempts: 最大試行回数（初回を含む）。singleAttempt=true なら 1 回だけ試行する
// - initialDelayMs / maxDelayMs: バックオフ待機の初期値と上限
// - shouldRetryOnError: エラー時に再試行するかの判定関数
// - shouldRetryOnContent: 正常応答でも内容が不十分なら再試行させる判定関数（任意）
// - extraRetryErrorCodes: 追加でリトライ対象にする HTTP ステータス
// - signal: 中断シグナル（AbortSignal）。中断されたら待機を打ち切る
export interface RetryOptions {
  maxAttempts: number;
  singleAttempt?: boolean;
  initialDelayMs: number;
  maxDelayMs: number;
  shouldRetryOnError: (error: Error) => boolean;
  shouldRetryOnContent?: (content: GenerateContentResponse) => boolean;
  authType?: string;
  extraRetryErrorCodes?: readonly number[];
  // Persistent retry mode options
  // 永続リトライモードのオプション
  persistentMode?: boolean;
  persistentMaxBackoffMs?: number;
  persistentCapMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatFn?: (info: HeartbeatInfo) => void;
  signal?: AbortSignal;
  /**
   * Optional. Called once per failed attempt after the backoff delay is
   * computed but BEFORE the sleep. Use this to emit retry telemetry events
   * (e.g. `ApiRetryEvent` for LLM call sites); leave undefined for non-LLM
   * callers so they stay silent in LLM-specific telemetry channels.
   *
   * Contract:
   * - Invoked only after `await fn()` rejects in the catch block of
   *   `retryWithBackoff` (OUTSIDE the `retryContext.run()` ALS frame).
   *   This is true for both synchronous and asynchronous throws from `fn`.
   *   All retry-context data is passed via the `RetryAttemptInfo` parameter
   *   — do NOT read `retryContext.getStore()` inside an `onRetry` callback.
   * - Content-retries via `shouldRetryOnContent` do NOT fire `onRetry`.
   *   If a future caller wires content retries, extend `retry.ts` to fire
   *   `onRetry` on that path too.
   * - Callback errors are swallowed and logged via `debugLogger.warn`; they
   *   never affect retry behavior (best-effort telemetry).
   *
   * 日本語
   * 任意。試行が失敗するたびに 1 回、バックオフ待機時間を計算した後・待機（sleep）の前に呼ばれる。
   * リトライのテレメトリーイベント（例: LLM 呼び出し箇所での `ApiRetryEvent`）の送信に使う。
   * LLM 以外の呼び出し元は undefined のままにして、LLM 専用のテレメトリーチャネルに何も流さないこと。
   *
   * 契約:
   * - `retryWithBackoff` の catch ブロックで `await fn()` が reject した後にのみ呼ばれる
   *   （`retryContext.run()` の ALS フレームの外側）。`fn` が同期的に throw した場合も非同期の場合も同様。
   *   リトライコンテキストの情報はすべて `RetryAttemptInfo` 引数で渡されるので、
   *   `onRetry` コールバック内で `retryContext.getStore()` を読んではならない。
   * - `shouldRetryOnContent` による内容起因の再試行では `onRetry` は呼ばれない。
   *   将来の呼び出し元が内容起因の再試行を使う場合は、その経路でも `onRetry` を呼ぶよう `retry.ts` を拡張すること。
   * - コールバック内の例外は握りつぶされ `debugLogger.warn` で記録されるだけで、
   *   リトライ動作には一切影響しない（ベストエフォートのテレメトリー）。
   */
  onRetry?: (info: RetryAttemptInfo) => void;
}

/**
 * Default ladder for the normal HTTP retry path. Exported so callers that
 * must outlast it — the workflow stall watchdog sizes `DEFAULT_STALL_MS`
 * against it — can derive the ladder rather than hand-copy it.
 *
 * 日本語
 * 通常の HTTP リトライ経路で使う既定の待機段階（ladder）。これより長く待つ必要がある呼び出し元
 * （ワークフローの停滞監視が `DEFAULT_STALL_MS` をこの値に合わせて決めている）が、手で値を写さずに
 * ここから導出できるようエクスポートしている。
 * 【補足】初回 1.5 秒から倍々で増え、30 秒で頭打ち。最大 7 回試行する。
 */
export const DEFAULT_RETRY_OPTIONS: RetryOptions = {
  maxAttempts: 7,
  initialDelayMs: 1500,
  maxDelayMs: 30000, // 30 seconds （30 秒。通常経路の待機上限）
  shouldRetryOnError: defaultShouldRetry,
};

/**
 * Default predicate function to determine if a retry should be attempted.
 * Retries on 5xx server errors, on provider rate-limit codes, and on anything
 * else the classifier calls retryable — transport failures and status-less
 * upstream error bodies, which no HTTP status can decide.
 *
 * 日本語
 * 再試行すべきかを判定する既定の関数。
 * 5xx サーバーエラー、プロバイダーのレート制限コード、そして分類器が「再試行可能」と判断した
 * その他のエラー（通信障害や、HTTP ステータスでは判断できないステータス無しの上流エラー本文）で再試行する。
 * @param error The error object. （エラーオブジェクト）
 * @returns True if the error is a transient error, false otherwise. （一時的なエラーなら true、そうでなければ false）
 */
function defaultShouldRetry(
  error: Error | unknown,
  extraRetryErrorCodes?: readonly number[],
): boolean {
  if (error instanceof ResponsesHttpError) {
    return error.shouldRetry(extraRetryErrorCodes);
  }
  const status = getErrorStatus(error);
  if (status !== undefined && status >= 500 && status < 600) {
    return true;
  }
  // HTTP 429/503 and the provider rate-limit codes reach the retry through the
  // shared verdict, whose classification already returns 'retryable' for them;
  // the verdict's separate rate-limit term matters only where a higher branch
  // classified the error fail-fast, and its doc names that case. Sharing the
  // verdict with LlmChat's inline stream predicate is what keeps a change to
  // the status-less policy from landing on one path and not the other.
  //
  // 日本語
  // HTTP 429/503 とプロバイダーのレート制限コードは共通の判定（verdict）経由でリトライに到達する。
  // その分類はこれらに対してすでに 'retryable' を返す。判定に含まれる別枠のレート制限条件が効くのは、
  // より上位の分岐がエラーを fail-fast（即失敗）と分類した場合だけで、そのケースは判定側のドキュメントに記載がある。
  // この判定を LlmChat のストリーム内の判定関数と共有しているからこそ、ステータス無しエラーの
  // 方針変更が片方の経路にだけ反映される、という事態を防げている。
  return isRetryableUpstreamError(error, extraRetryErrorCodes);
}

/**
 * Statuses that may carry a provider-directed `Retry-After` header. 429 (Too
 * Many Requests) and 503 (Service Unavailable) both commonly include it per
 * RFC 7231, and the stream-side path already honors both — the HTTP path stays
 * consistent by parsing Retry-After for the same set.
 *
 * 日本語
 * プロバイダー指定の `Retry-After` ヘッダーを伴い得るステータス。429（Too Many Requests）と
 * 503（Service Unavailable）はどちらも RFC 7231 上よくこのヘッダーを含み、ストリーム側の経路は
 * すでに両方を尊重している。HTTP 経路も同じ集合について Retry-After を解析して一貫性を保つ。
 */
function hasRetryAfterStatus(status?: number): boolean {
  return status === 429 || status === 503;
}

/**
 * Determines if an error is a transient capacity error eligible for persistent retry.
 * Only 429 (Rate Limit) and 529 (Overloaded) qualify — HTTP 500 is excluded
 * because it may indicate a permanent server bug.
 *
 * 日本語
 * エラーが永続リトライの対象となる「一時的な容量不足エラー」かを判定する。
 * 対象は 429（レート制限）と 529（過負荷）のみ。HTTP 500 は恒久的なサーバーのバグを
 * 示している可能性があるため除外する。
 */
export function isTransientCapacityError(error: unknown): boolean {
  const status = getErrorStatus(error);
  return status === 429 || status === 529;
}

/**
 * Detects whether persistent retry mode is explicitly enabled.
 * Requires the user to opt in via QWEN_CODE_UNATTENDED_RETRY — we intentionally
 * do NOT auto-activate on CI=true, because silently turning a fast-fail CI job
 * into an infinite-wait job would be surprising and dangerous.
 *
 * 日本語
 * 永続リトライモードが明示的に有効化されているかを検出する。
 * ユーザーが QWEN_CODE_UNATTENDED_RETRY で明示的にオプトインする必要がある。CI=true では
 * あえて自動有効化しない。すぐ失敗するはずの CI ジョブが黙って無限待機のジョブに変わるのは、
 * 予想外で危険だからである。
 * 【補足】呼び出し元: packages/core/src/core/llm-chat.ts、packages/core/src/core/baseLlmClient.ts
 * （persistentMode オプションにこの値を渡す）。
 */
export function isUnattendedMode(): boolean {
  const val = process.env['QWEN_CODE_UNATTENDED_RETRY'];
  return val === 'true' || val === '1';
}

/**
 * Delays execution for a specified number of milliseconds.
 *
 * 日本語
 * 指定ミリ秒だけ実行を遅延させる。
 * 【補足】signal が中断されると、タイマーを解除して 'Retry aborted by signal' で reject する。
 * @param ms The number of milliseconds to delay. （遅延させるミリ秒数）
 * @param signal Optional signal used to abort the delay. （遅延を中断するための任意のシグナル）
 * @returns A promise that resolves after the delay. （遅延後に resolve される Promise）
 */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(new Error('Retry aborted by signal'));
    }
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    function onAbort() {
      clearTimeout(timeout);
      cleanup();
      reject(new Error('Retry aborted by signal'));
    }

    const timeout = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    // Re-check after listener registration to close the TOCTOU race window.
    // リスナー登録後に再確認し、TOCTOU（確認と使用の間の時間差）競合の隙間を塞ぐ。
    // 【補足】最初の aborted チェックからリスナー登録までの間に中断された場合、abort イベントは
    // 既に発火済みで onAbort が呼ばれないため、ここで拾う必要がある。
    if (signal?.aborted) {
      clearTimeout(timeout);
      cleanup();
      reject(new Error('Retry aborted by signal'));
    }
  });
}

/**
 * Sleeps in chunks, emitting heartbeat callbacks at regular intervals.
 * Supports AbortSignal for graceful cancellation.
 *
 * 日本語
 * 待機を細切れに分けて眠り、一定間隔でハートビートのコールバックを呼ぶ。
 * AbortSignal による穏当なキャンセルに対応する。
 * 【補足】永続リトライの長い待機（最大 6 時間）でも、heartbeatInterval ごとに残り時間を通知する。
 */
async function sleepWithHeartbeat(
  totalMs: number,
  ctx: {
    attempt: number;
    error: unknown;
    heartbeatInterval: number;
    heartbeatFn?: (info: HeartbeatInfo) => void;
    signal?: AbortSignal;
  },
): Promise<void> {
  let remaining = totalMs;

  while (remaining > 0) {
    if (ctx.signal?.aborted) {
      throw new Error('Retry aborted by signal');
    }

    const chunk = Math.max(1, Math.min(remaining, ctx.heartbeatInterval));
    await delay(chunk, ctx.signal);
    remaining -= chunk;

    if (remaining > 0 && ctx.heartbeatFn) {
      ctx.heartbeatFn({
        attempt: ctx.attempt,
        remainingMs: remaining,
        error: ctx.error,
      });
    }
  }
}

/**
 * Runs one retry-owned backoff sleep as a single announced retry wait, so the
 * request's owner can tell a scheduled backoff from a hung request.
 *
 * 日本語
 * リトライ処理が行う 1 回のバックオフ待機を、通知付きの 1 つの「リトライ待機」として実行する。
 * これによりリクエストの所有者は、予定されたバックオフ待機とハングしたリクエストを区別できる。
 * 【補足】finally で必ず endWait() を呼ぶので、待機が中断・失敗しても終了イベントが送られる。
 */
async function observedDelay(
  delayMs: number,
  sleep: () => Promise<void>,
): Promise<void> {
  const endWait = beginRetryWait(delayMs);
  try {
    await sleep();
  } finally {
    endWait();
  }
}

/**
 * Retries a function with exponential backoff and jitter.
 * Supports persistent retry mode for unattended/CI environments where transient
 * capacity errors (429/529) should be retried indefinitely rather than failing.
 *
 * 日本語
 * 関数を指数バックオフとジッターで再試行する。
 * 無人実行/CI 環境向けの永続リトライモードに対応しており、一時的な容量不足エラー（429/529）は
 * 失敗扱いにせず無期限に再試行する。
 *
 * 【補足】処理の流れ（1 回のループ = 1 回の試行）:
 * 1. retryContext.run() で試行回数などを非同期コンテキストに載せて fn() を実行
 * 2. 成功しても shouldRetryOnContent が true なら、待機して再試行（内容起因の再試行）
 * 3. 失敗したらエラーを分類し、中断（abort）なら即再送出、Qwen OAuth の無料枠終了やクォータ枯渇なら
 *    案内メッセージ付きで即失敗
 * 4. 永続リトライ対象なら Retry-After または指数バックオフで待ち、試行回数を上限で止めて無限ループ
 * 5. 通常経路では試行回数が上限に達するか再試行不可なら元のエラーを投げ、そうでなければ待って再試行
 * @param fn The asynchronous function to retry. （再試行する非同期関数）
 * @param options Optional retry configuration. （任意のリトライ設定）
 * @returns A promise that resolves with the result of the function if successful. （成功すれば関数の結果で resolve される Promise）
 * @throws The last error encountered if all attempts fail. （すべての試行が失敗した場合は最後に発生したエラーを投げる）
 */
export async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  options?: Partial<RetryOptions>,
): Promise<T> {
  if (options?.maxAttempts !== undefined && options.maxAttempts <= 0) {
    throw new Error('maxAttempts must be a positive number.');
  }

  // 【補足】null/undefined の値を取り除いてから既定値にマージする。こうしないと
  // { maxAttempts: undefined } のような指定が既定値を undefined で上書きしてしまう。
  const cleanOptions = options
    ? Object.fromEntries(Object.entries(options).filter(([_, v]) => v != null))
    : {};

  const {
    maxAttempts: configuredMaxAttempts,
    singleAttempt,
    initialDelayMs,
    maxDelayMs,
    authType,
    extraRetryErrorCodes,
    shouldRetryOnError,
    shouldRetryOnContent,
    persistentMode,
    persistentMaxBackoffMs,
    persistentCapMs,
    heartbeatIntervalMs,
    heartbeatFn,
    signal,
    onRetry,
  } = {
    ...DEFAULT_RETRY_OPTIONS,
    ...cleanOptions,
  };
  // 【補足】呼び出し元が独自の shouldRetryOnError を渡したかどうか。渡していなければ、
  // extraRetryErrorCodes を考慮できる defaultShouldRetry を直接使う（下の callerAllowsRetry 参照）。
  const hasCustomShouldRetryOnError =
    typeof options?.shouldRetryOnError === 'function';

  // 【補足】singleAttempt のときは試行 1 回・永続モード無効。`??` は null/undefined のときだけ右辺を使う演算子
  // （`||` と違い 0 や false は既定値に置き換えない）。
  const maxAttempts = singleAttempt ? 1 : configuredMaxAttempts;
  const persistent = !singleAttempt && (persistentMode ?? false);
  const maxBackoff = persistentMaxBackoffMs ?? PERSISTENT_MAX_BACKOFF_MS;
  const capMs = persistentCapMs ?? PERSISTENT_CAP_MS;
  const heartbeatInterval = heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;

  let attempt = 0;
  let persistentAttempt = 0;
  let currentDelay = initialDelayMs;

  // Phase 4b — retry telemetry context. `iterationCount` is the monotonic
  // counter that always reflects "this is the Nth time fn was called",
  // regardless of normal vs persistent retry mode. Decoupled from the
  // `attempt` variable above which is clamped at `maxAttempts - 1` in
  // persistent mode to keep the while-loop alive.
  //
  // 日本語
  // Phase 4b — リトライのテレメトリー用コンテキスト。`iterationCount` は、通常モードか永続モードかに
  // 関係なく常に「fn を何回目に呼んだか」を表す単調増加カウンター。永続モードではループを
  // 続けるために `maxAttempts - 1` で頭打ちにされる上の `attempt` 変数とは切り離してある。
  const requestEntryTime = Date.now();
  let iterationCount = 0;
  let retryTotalDelayMs = 0;

  // Tracks the most recent response that failed `shouldRetryOnContent`, so that
  // when content retries exhaust the attempt budget we can return that
  // best-effort result (with its real content) instead of a context-free error.
  //
  // 日本語
  // `shouldRetryOnContent` で不合格になった直近の応答を保持しておく。内容起因の再試行が試行回数を
  // 使い切ったとき、文脈の無いエラーではなく、その（実際の内容を持つ）ベストエフォートの結果を返せるようにするため。
  let lastContentResult: T | undefined;
  let hadContentRetry = false;

  while (attempt < maxAttempts) {
    attempt++;
    iterationCount++;
    const requestSetupMs = Date.now() - requestEntryTime;
    // 【補足】requestSetupMs: 最初の呼び出しからこの試行開始までの経過時間（テレメトリー用）。
    try {
      // 【補足】下の `...(singleAttempt && { singleAttempt })` は、singleAttempt が true のときだけ
      // プロパティを追加する書き方（false のスプレッドは何も追加しない）。
      const result = await retryContext.run(
        {
          attempt: iterationCount,
          retryTotalDelayMs,
          requestSetupMs,
          ...(singleAttempt && { singleAttempt }),
        },
        () => fn(),
      );

      // 【補足】成功応答でも shouldRetryOnContent が true を返したら（内容が不十分）、待機して再試行する。
      if (
        !singleAttempt &&
        shouldRetryOnContent &&
        shouldRetryOnContent(result as GenerateContentResponse)
      ) {
        lastContentResult = result;
        hadContentRetry = true;
        const delayMs = getRetryDelayMs({
          // attempt: 1 — currentDelay already tracks exponential growth;
          // getRetryDelayMs is called here only for jitter calculation.
          // attempt: 1 — 指数的な増加は currentDelay ですでに管理しているので、
          // getRetryDelayMs はジッター計算のためだけにここで呼んでいる。
          attempt: 1,
          initialDelayMs: currentDelay,
          maxDelayMs,
          jitterRatio: 0.3,
        });
        debugLogger.warn(
          `Attempt ${iterationCount}: response rejected by content check. ` +
            `Retrying with backoff in ${Math.ceil(delayMs / 1000)}s...`,
        );
        await observedDelay(delayMs, () => delay(delayMs, signal));
        // Note: this inflates retryTotalDelayMs beyond what onRetry/ApiRetryEvent
        // reports — content-retry delays are invisible in the api_retry telemetry
        // channel (onRetry only fires from the catch-block error path). The LLM
        // span's retry_total_delay_ms attribute includes ALL delays (content +
        // error), which is the accurate "total time the user waited in backoff."
        //
        // 日本語
        // 注: これにより retryTotalDelayMs は onRetry/ApiRetryEvent が報告する値より大きくなる。
        // 内容起因の再試行の待機は api_retry テレメトリーチャネルには現れない（onRetry は catch ブロックの
        // エラー経路からしか呼ばれない）。LLM スパンの retry_total_delay_ms 属性はすべての待機
        // （内容起因 + エラー起因）を含み、「ユーザーがバックオフで待った合計時間」として正確な値になる。
        retryTotalDelayMs += delayMs;
        currentDelay = Math.min(maxDelayMs, currentDelay * 2);
        continue;
      }

      return result;
    } catch (error) {
      const errorStatus = getErrorStatus(error);

      // Classification drives logging plus three control decisions in this
      // function: an 'abort' kind rethrows immediately below; a 'fail-fast'
      // verdict keeps a permanent error out of the unbounded persistent loop
      // (see shouldPersist below); and a 'retryable' verdict decides the retry
      // itself wherever defaultShouldRetry is the operative shouldRetryOnError
      // — which it is unless the caller supplied its own. Computed before the
      // Qwen quota fast-fail so the original error (status, request id,
      // provider body) is always classified and logged, even when we replace it
      // with a guidance message.
      //
      // 日本語
      // 分類結果はログ出力に加え、この関数内の 3 つの制御判断に使われる: 'abort' 種別は下ですぐ再送出する。
      // 'fail-fast' 判定は恒久的なエラーが上限なしの永続ループに入るのを防ぐ（下の shouldPersist 参照）。
      // 'retryable' 判定は、defaultShouldRetry が実際の shouldRetryOnError として使われる場合
      // （呼び出し元が独自のものを渡していない場合）にリトライ自体を決める。
      // Qwen のクォータ即失敗の判定より前に計算しているので、たとえ案内メッセージに置き換える場合でも、
      // 元のエラー（ステータス、リクエスト ID、プロバイダーの本文）が必ず分類・記録される。
      const fullClassification = classifyRetryError(error, {
        authType,
        extraRetryErrorCodes,
      });

      // Cancellation is authoritative: once the caller aborts (or the call
      // throws an abort/cancel error), never schedule another attempt,
      // regardless of a permissive shouldRetryOnError predicate.
      //
      // 日本語
      // キャンセルは最優先: 呼び出し元が中断した（あるいは呼び出しが abort/cancel エラーを投げた）なら、
      // shouldRetryOnError が寛容に true を返す場合でも、次の試行は決して予定しない。
      if (fullClassification.kind === 'abort') {
        throw error;
      }

      // Check for Qwen OAuth quota exceeded error - throw immediately without retry
      // Qwen OAuth のクォータ超過エラーか確認する — 再試行せずに即座に投げる
      // 【補足】Qwen OAuth の無料枠は 2026-04-15 で終了したため、代替プロバイダーへの移行案内を出す。
      if (authType === AuthType.QWEN_OAUTH && isQwenQuotaExceededError(error)) {
        debugLogger.error(
          'Qwen OAuth quota exceeded, fast-failing',
          fullClassification,
          error,
        );
        throw new Error(
          `Qwen OAuth free tier has been discontinued as of 2026-04-15.\n\n` +
            `To continue using Qwen Code, try one of these alternatives:\n` +
            `  - OpenRouter:    https://openrouter.ai/docs/quickstart\n` +
            `  - Fireworks AI:  https://docs.fireworks.ai/api-reference/introduction\n` +
            `  - ModelStudio:   https://help.aliyun.com/zh/model-studio/coding-plan\n\n` +
            `After setting up your API key, run /auth to configure your provider.`,
          singleAttempt ? { cause: error } : undefined,
        );
      }

      // Permanent quota exhaustion (e.g. Bailian token-plan "1-week quota has
      // been exhausted, will reset at …"). Unlike transient 429 throttling,
      // retrying cannot succeed until the reset time — fast-fail and surface a
      // friendly message so the session does not hang through the full retry
      // budget with no output. Applies to any auth type since a reset time is
      // the universal signal of a permanently exhausted quota.
      //
      // 日本語
      // 恒久的なクォータ枯渇（例: Bailian のトークンプランの「1 週間分のクォータを使い切りました。…にリセットされます」）。
      // 一時的な 429 のスロットリングと違い、リセット時刻まではいくら再試行しても成功しない。
      // 即失敗させて分かりやすいメッセージを出し、出力の無いままリトライ予算を使い切るまで
      // セッションが固まらないようにする。リセット時刻の提示はクォータが恒久的に枯渇したことを示す
      // 共通のシグナルなので、認証方式に関係なく適用する。
      if (isQuotaExhaustedError(error)) {
        debugLogger.error(
          'Quota exhausted, fast-failing',
          fullClassification,
          error,
        );
        // Intentionally throws a plain Error with no `.status`: a 429 status
        // would make isRateLimitError() return true and re-trigger the
        // stream-side rate-limit retry loop in llm-chat.ts (up to 10 retries
        // at 1-5 min delays), reintroducing the silent hang this fast-fail
        // eliminates. This also skips model fallback — quota exhaustion is
        // provider-scoped and temporary, so the user should retry after the
        // reset time rather than burning fallback provider quota. `cause`
        // preserves the original error for diagnostics.
        //
        // 日本語
        // あえて `.status` を持たない素の Error を投げる: 429 ステータスがあると isRateLimitError() が true を返し、
        // llm-chat.ts のストリーム側レート制限リトライループ（1〜5 分間隔で最大 10 回）が再び起動して、
        // この即失敗で解消したはずの無言のハングが再発してしまう。これによりモデルのフォールバックも
        // スキップされる — クォータ枯渇はプロバイダー単位かつ一時的なので、フォールバック先のクォータを
        // 消費するより、リセット後にユーザーが再試行すべきである。`cause` には診断用に元のエラーを保持する。
        throw new Error(formatQuotaExhaustedMessage(error), { cause: error });
      }

      // Determine if this error qualifies for persistent retry.
      // Persistent mode still respects shouldRetryOnError — callers can force
      // fast-fail even for transient errors if they explicitly return false.
      //
      // 日本語
      // このエラーが永続リトライの対象かを判定する。
      // 永続モードでも shouldRetryOnError は尊重する — 呼び出し元が明示的に false を返せば、
      // 一時的なエラーでも即失敗させられる。
      const isTransient = isTransientCapacityError(error);
      const callerAllowsRetry = hasCustomShouldRetryOnError
        ? shouldRetryOnError(error as Error)
        : defaultShouldRetry(error, extraRetryErrorCodes);
      // A permanent business failure can surface with a transient-looking status
      // (e.g. DashScope `Throttling.AllocationQuota` arrives as HTTP 429). Such
      // errors are classified as 'fail-fast'; they must not enter the unbounded
      // persistent loop, where they would retry for hours and never recover.
      // Excluding them here falls back to the normal, maxAttempts-bounded retry
      // path so the request still gets a few attempts but is guaranteed to
      // terminate.
      //
      // 日本語
      // 恒久的な業務エラーが一時的に見えるステータスで返ってくることがある
      // （例: DashScope の `Throttling.AllocationQuota` は HTTP 429 で届く）。こうしたエラーは 'fail-fast' に
      // 分類され、上限なしの永続ループに入ってはならない（入ると何時間も再試行し続けて回復しない）。
      // ここで除外すると、通常の maxAttempts で上限のあるリトライ経路にフォールバックするので、
      // 数回は試行しつつも必ず終了する。
      const isFailFast = fullClassification.diagnosis === 'fail-fast';
      const shouldPersist =
        persistent && isTransient && callerAllowsRetry && !isFailFast;

      // Check if we've exhausted retries or shouldn't retry
      // 再試行回数を使い切ったか、再試行すべきでないかを確認する
      if (!shouldPersist) {
        if (attempt >= maxAttempts || !callerAllowsRetry) {
          throw error;
        }
      }

      // === Calculate delay ===
      // === 待機時間を計算する ===
      let delayMs: number;

      if (shouldPersist) {
        persistentAttempt++;

        const retryAfterMs =
          hasRetryAfterStatus(errorStatus) ||
          error instanceof ResponsesHttpError
            ? getRetryAfterDelayMs(error)
            : null;

        if (retryAfterMs !== null && retryAfterMs > 0) {
          // Retry-After is a server-specified wait — respect it, only cap at
          // the absolute limit (capMs/6h), NOT at maxBackoff (5min).
          // Retry-After はサーバーが指定した待ち時間なので尊重し、絶対上限（capMs/6 時間）でのみ
          // 頭打ちにする。maxBackoff（5 分）では切らない。
          delayMs = Math.min(retryAfterMs, capMs);
        } else {
          // Exponential backoff — cap at maxBackoff (5min) then absolute cap
          // 指数バックオフ — maxBackoff（5 分）で頭打ちにし、さらに絶対上限で制限する
          delayMs = getRetryDelayMs({
            attempt: persistentAttempt,
            initialDelayMs,
            maxDelayMs: Math.min(maxBackoff, capMs),
            jitterRatio: 0.25,
          });
        }

        const reportedAttempt = persistentAttempt;
        debugLogger.warn(
          `[Persistent] Attempt ${reportedAttempt} failed with status ${errorStatus ?? 'unknown'}. ` +
            `Retrying in ${Math.ceil(delayMs / 1000)}s...`,
          fullClassification,
          error,
        );

        // Phase 4b — fire onRetry telemetry callback BEFORE sleep, so
        // operators see retry events live. Guard with signal?.aborted so we
        // don't emit a phantom retry event for an attempt that will never
        // actually proceed (signal fires during the previous sleep or between
        // catch and this point). Wrap in try/catch: a logging failure must
        // NEVER break the retry loop.
        //
        // 日本語
        // Phase 4b — 待機の前に onRetry テレメトリーコールバックを呼び、運用者がリトライイベントを
        // リアルタイムに見られるようにする。signal?.aborted で保護し、実際には進まない試行
        // （前回の待機中や、catch からここまでの間にシグナルが発火した場合）について
        // 幻のリトライイベントを出さないようにする。try/catch で包む: ログ出力の失敗が
        // リトライループを壊すことは決してあってはならない。
        if (!signal?.aborted) {
          try {
            onRetry?.({
              attempt: iterationCount,
              error,
              errorStatus,
              delayMs,
            });
          } catch (cbError) {
            debugLogger.warn(
              `onRetry callback threw (swallowed): ${cbError instanceof Error ? cbError.message : String(cbError)}`,
            );
          }
        }

        // Heartbeat sleep — chunked to keep CI alive
        // ハートビート付きの待機 — CI を生かし続けるため細切れにする
        await observedDelay(delayMs, () =>
          sleepWithHeartbeat(delayMs, {
            attempt: reportedAttempt,
            error,
            heartbeatInterval,
            heartbeatFn,
            signal,
          }),
        );
        retryTotalDelayMs += delayMs;

        // Clamp attempt so the while-loop never exits
        // attempt を頭打ちにして while ループが決して終了しないようにする
        // 【補足】永続モードでは成功するか、中断されるか、永続対象外のエラーになるまでループし続ける。
        if (attempt >= maxAttempts) {
          attempt = maxAttempts - 1;
        }
      } else {
        // Normal retry path.
        // 通常のリトライ経路。
        const retryAfterMs =
          hasRetryAfterStatus(errorStatus) ||
          error instanceof ResponsesHttpError
            ? getRetryAfterDelayMs(error)
            : null;

        let actualDelayMs: number;
        if (retryAfterMs !== null && retryAfterMs > 0) {
          // Normal HTTP retries intentionally preserve provider-directed
          // Retry-After waits instead of clamping to the exponential
          // maxDelayMs. The wait remains abort-aware so cancelled requests do
          // not stay parked for the full provider delay.
          //
          // 日本語
          // 通常の HTTP リトライでは、プロバイダー指定の Retry-After の待ち時間を指数バックオフの
          // maxDelayMs で切り詰めずに意図的にそのまま使う。待機は中断に対応しているので、
          // キャンセルされたリクエストがプロバイダー指定の待ち時間いっぱい止まり続けることはない。
          // 【補足】Retry-After に従った後は、次回の指数バックオフを初期値からやり直す（currentDelay をリセット）。
          actualDelayMs = retryAfterMs;
          currentDelay = initialDelayMs;
          logRetryAtStatusLevel(
            `Attempt ${attempt} failed with status ${errorStatus ?? 'unknown'}. Retrying after explicit delay of ${retryAfterMs}ms...`,
            fullClassification,
            error,
            errorStatus,
          );
        } else {
          actualDelayMs = getRetryDelayMs({
            // attempt: 1 — currentDelay already tracks exponential growth;
            // getRetryDelayMs is called here only for jitter calculation.
            // attempt: 1 — 指数的な増加は currentDelay ですでに管理しているので、
            // getRetryDelayMs はジッター計算のためだけにここで呼んでいる。
            attempt: 1,
            initialDelayMs: currentDelay,
            maxDelayMs,
            jitterRatio: 0.3,
          });
          currentDelay = Math.min(maxDelayMs, currentDelay * 2);
          logRetryAttempt(
            attempt,
            error,
            fullClassification,
            errorStatus,
            actualDelayMs,
          );
        }

        // Phase 4b — fire onRetry telemetry callback BEFORE sleep. Guard
        // with signal?.aborted to avoid phantom events when abort fires
        // between catch and here. Wrapped in try/catch so a logging failure
        // cannot break the retry loop.
        //
        // 日本語
        // Phase 4b — 待機の前に onRetry テレメトリーコールバックを呼ぶ。catch からここまでの間に
        // 中断が発火した場合の幻のイベントを避けるため signal?.aborted で保護する。
        // try/catch で包み、ログ出力の失敗がリトライループを壊さないようにする。
        if (!signal?.aborted) {
          try {
            onRetry?.({
              attempt: iterationCount,
              error,
              errorStatus,
              delayMs: actualDelayMs,
            });
          } catch (cbError) {
            debugLogger.warn(
              `onRetry callback threw (swallowed): ${cbError instanceof Error ? cbError.message : String(cbError)}`,
            );
          }
        }

        // Abort-aware: a cancelled request must not stay parked for the full
        // delay (including a provider-directed Retry-After wait).
        //
        // 日本語
        // 中断対応: キャンセルされたリクエストが待機時間いっぱい（プロバイダー指定の Retry-After の
        // 待機を含む）止まり続けてはならない。
        await observedDelay(actualDelayMs, () => delay(actualDelayMs, signal));
        retryTotalDelayMs += actualDelayMs;
      }
    }
  }
  // The loop only falls through here when `shouldRetryOnContent` retries
  // exhausted the attempt budget — the error path always throws inside the
  // catch, and persistent mode clamps `attempt` so it never exits normally.
  // Return the last response we received (best-effort) so the caller keeps the
  // actual content and its context rather than a context-free error.
  //
  // 日本語
  // ループをここまで抜けてくるのは、`shouldRetryOnContent` による再試行が試行回数を使い切った
  // ときだけである — エラー経路は必ず catch 内で投げ、永続モードは `attempt` を頭打ちにするので
  // 通常は抜けない。呼び出し元が文脈の無いエラーではなく実際の内容とその文脈を受け取れるよう、
  // 最後に受け取った応答（ベストエフォート）を返す。
  if (hadContentRetry) {
    return lastContentResult as T;
  }
  // Defensive fallback for type safety; not expected to be reached.
  // 型安全のための防御的なフォールバック。到達することは想定していない。
  throw new Error('Retry attempts exhausted');
}

/**
 * Logs a message for a retry attempt when using exponential backoff.
 *
 * 日本語
 * 指数バックオフ使用時の再試行について、ログメッセージを出力する。
 * @param attempt The current attempt number. （現在の試行回数）
 * @param error The error that caused the retry. （再試行の原因となったエラー）
 * @param errorStatus The HTTP status code of the error, if available. （エラーの HTTP ステータスコード（取得できれば））
 */
function logRetryAttempt(
  attempt: number,
  error: unknown,
  fullClassification: ReturnType<typeof classifyRetryError>,
  errorStatus?: number,
  delayMs?: number,
): void {
  const backoff =
    delayMs !== undefined
      ? `Retrying with backoff in ${Math.ceil(delayMs / 1000)}s...`
      : 'Retrying with backoff...';
  const message = errorStatus
    ? `Attempt ${attempt} failed with status ${errorStatus}. ${backoff}`
    : `Attempt ${attempt} failed. ${backoff}`;

  logRetryAtStatusLevel(message, fullClassification, error, errorStatus);
}

/**
 * Logs a retry message at a severity that matches the HTTP status: 5xx server
 * errors log at `error` (so error-level alerting fires), everything else
 * (including 429/503 throttling) at `warn`.
 *
 * 日本語
 * HTTP ステータスに応じた重要度でリトライのメッセージを記録する: 5xx サーバーエラーは
 * `error` レベル（エラーレベルのアラートが発火するように）、それ以外（429/503 の
 * スロットリングを含む）は `warn` レベルで記録する。
 */
function logRetryAtStatusLevel(
  message: string,
  fullClassification: ReturnType<typeof classifyRetryError>,
  error: unknown,
  errorStatus?: number,
): void {
  if (errorStatus !== undefined && errorStatus >= 500 && errorStatus < 600) {
    debugLogger.error(message, fullClassification, error);
  } else {
    debugLogger.warn(message, fullClassification, error);
  }
}
