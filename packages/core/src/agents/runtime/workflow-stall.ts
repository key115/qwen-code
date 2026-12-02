/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * ワークフローが起動するエージェントの停滞を監視し、再試行します。モデルがループする、プロバイダーがストリーム途中で止まる、ツールが戻らないといった場合、ワークフローの agent() はいつまでも待つおそれがあります。サブエージェント自身の max_time_minutes（試行ごとに 10 分）は大まかな上限です。停滞監視は、観測できる進展が stallMs（既定で 3 分）にわたりなければその試行を中断し、ラッパーが MAX_STALL_ATTEMPTS まで試行してから諦めます。
 * 進展とは、ラウンド開始、テキストの受信、トークン使用量、ツール呼び出しや結果など、サブエージェントの推論ループのイベントです。ツールの実行中は監視タイマーを止めます。90 秒かかるシェルのビルドや遅い MCP 呼び出しなど、正当に時間のかかる処理を停滞と誤認しないためです。タイマーで測るのは、エージェントに進展がなく、実行中のツールもない実時間だけです。リクエストが RETRY_WAIT で通知する再試行の待機も、宣言した待ち時間に限りタイマーを止めます。
 * ラッパーは試行ごとの AbortController と AgentEventEmitter を持ちます。呼び出し元の親シグナルをコントローラーに連動させ、試行ごとのシグナルとエミッターを一回分の実行に渡します。停滞時は controller.abort('stalled') が発生し、サブエージェントは CANCELLED を返します。一回分の実行は「did not complete」の終了エラーを投げ、ラッパーが捕捉します。ラッパーは watchdog.stalled() と親の signal.aborted を見て、再試行する停滞とそのまま伝播する親の中断を区別します。
 * スキーマモードでは、有効な structured_output を得た後に停滞が検知されても、一回分の実行は終了モードを調べる前にその結果を返します。ラッパーは成功として扱い、再試行しません。
 * @fileoverview Stall watchdog + retry for workflow agent dispatches. A
 * workflow `agent()` can hang indefinitely if the model loops, the provider
 * stalls mid-stream, or a tool never returns. The subagent's own
 * `max_time_minutes` (10 min, per attempt) is a coarse backstop; the stall
 * watchdog is finer-grained: it aborts a dispatch after `stallMs` (default 3 min) of NO
 * observable progress, and the resilient wrapper retries up to
 * `MAX_STALL_ATTEMPTS` times before abandoning.
 *
 * "Progress" = any of the subagent's reasoning-loop events (round start,
 * streamed text, token usage, tool call/result). Crucially the timer is
 * SUSPENDED while a tool is in flight: a legitimately long-running tool
 * (a 90s shell build, a slow MCP call) must not be flagged as a stall. The
 * timer only counts wall-clock during which the subagent is producing
 * nothing AND has no tool executing. A retry-owned backoff sleep the request
 * announces (`RETRY_WAIT`) likewise holds the timer, but only until its declared
 * delay elapses.
 *
 * Design (low-invasiveness): the resilient wrapper owns the per-attempt
 * `AbortController` and `AgentEventEmitter`. It chains the caller's parent
 * signal into the per-attempt controller (so parent cancellation still
 * propagates) and passes BOTH the per-attempt signal and emitter into the
 * single-attempt dispatch. A stall fires `controller.abort('stalled')`,
 * which makes the subagent return `CANCELLED`; the single-attempt dispatch
 * then throws its "did not complete" terminal, which the wrapper catches.
 * The wrapper distinguishes a stall-abort (retry) from a parent-abort
 * (propagate) via `watchdog.stalled()` + the parent `signal.aborted` flag.
 *
 * Schema-mode rescue happens for free: if a stall fires AFTER the subagent
 * already captured a valid `structured_output`, the single-attempt dispatch
 * returns that payload BEFORE reaching the terminate-mode check, so the
 * wrapper sees a success and never retries.
 */

import {
  AgentEventEmitter,
  AgentEventType,
  type AgentRetryWaitEvent,
} from './agent-events.js';
import {
  WORKFLOW_ABORT_REASON_STALLED,
  WorkflowAgentFailedError,
} from './workflow-agent-failure.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { parsePositiveIntegerEnv } from '../../utils/env.js';

/**
 * Default stall timeout: no progress (with no tool in flight) for this long
 * ends the attempt.
 *
 * Repository-managed backoff sleeps — the `retryWithBackoff` ladder, stream-side
 * rate-limit sleeps (`RATE_LIMIT_RETRY_OPTIONS` in llm-chat.ts —
 * 60s/120s/240s/300s), an unclamped provider `Retry-After`, and unattended-mode
 * persistent backoff (a `Retry-After` there is capped only at 6h) — are
 * announced as retry waits and extend the window themselves (see
 * `attachStallWatchdog`). Retries inside a provider SDK sleep without any
 * announcement, so the window stays sized against the `retryWithBackoff`
 * ladder — 1.5s, 3s, 6s, 12s, 24s then 30s between attempts
 * (`DEFAULT_RETRY_OPTIONS` in utils/retry.ts), 76.5s nominal — as the
 * silent stretch a healthy request may show.
 *
 * 日本語
 * 既定の停滞判定時間です。ツールの実行中を除き、この時間に進展がなければ試行を終えます。
 * リポジトリ側で管理する再試行の待ち時間には、retryWithBackoff、llm-chat.ts の RATE_LIMIT_RETRY_OPTIONS にあるストリーム側のレート制限への待機（60 秒、120 秒、240 秒、300 秒）、上限で切り詰めないプロバイダーの Retry-After、無人モードで継続するバックオフ（Retry-After の上限は 6 時間）があります。いずれも再試行の待機として通知し、それぞれが監視時間を延長します。attachStallWatchdog を参照してください。プロバイダーの SDK 内部での再試行は通知を出さないため、正常なリクエストでも無通信になり得る時間として retryWithBackoff の設定を基準にします。utils/retry.ts の DEFAULT_RETRY_OPTIONS では試行間に 1.5 秒、3 秒、6 秒、12 秒、24 秒、30 秒を待ち、基準値の合計は 76.5 秒です。
 */
export const DEFAULT_STALL_MS = 180_000;

/** Largest delay `setTimeout` accepts without overflowing to ~immediate. （setTimeout がオーバーフローしてほぼ即時にならない最大の待ち時間です。） */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Total attempts (initial + retries) for a single `agent()` dispatch. （一回の agent() 呼び出しの総試行回数です。初回と再試行を含みます。） */
export const MAX_STALL_ATTEMPTS = 3;

export const MAX_WORKFLOW_STALL_MS_ENV = 'QWEN_CODE_WORKFLOW_STALL_SECONDS';

/**
 * Resolve the per-dispatch stall timeout. Precedence: the per-call
 * `agent({stallMs})` override, then `QWEN_CODE_WORKFLOW_STALL_SECONDS`
 * (whole seconds), then `DEFAULT_STALL_MS`. A non-positive / non-finite
 * override falls back to the default. A value of `0` disables the watchdog
 * (returns `0` — callers treat 0 as "no watchdog").
 *
 * 日本語
 * 実行ごとの停滞判定時間を求めます。agent({stallMs}) の呼び出し単位の値、QWEN_CODE_WORKFLOW_STALL_SECONDS の整数秒、DEFAULT_STALL_MS の順に優先します。有効でない上書き値は既定値に戻します。明示的な 0 は監視を無効にし、0 を受け取った呼び出し元も監視なしとして扱います。
 */
export function resolveStallMs(
  perCall: number | undefined,
  env: Record<string, string | undefined> = process.env,
): number {
  if (typeof perCall === 'number' && Number.isFinite(perCall)) {
    // Explicit 0 disables; negative is a caller bug → default.
    //
    // 日本語
    // 明示的な 0 は監視を無効にし、負の値は呼び出し元の指定ミスとして既定値を使います。
    if (perCall === 0) return 0;
    if (perCall > 0) return perCall;
  }
  const raw = env[MAX_WORKFLOW_STALL_MS_ENV];
  const trimmed = raw?.trim();
  if (trimmed) {
    if (trimmed === '0') return 0;
    const sec = parsePositiveIntegerEnv(trimmed, 0);
    if (sec > 0) return sec * 1000;
  }
  return DEFAULT_STALL_MS;
}

const debugLogger = createDebugLogger('WORKFLOW_STALL');

export interface StallWatchdogHandle {
  /** True once the watchdog has fired `controller.abort('stalled')`. （監視が controller.abort('stalled') を呼んだ後は true です。） */
  stalled(): boolean;
  /** Clear the timer + detach listeners. Idempotent; call in a `finally`. （タイマーを消し、リスナーを外します。何度呼んでも結果は同じです。finally から呼び出してください。） */
  dispose(): void;
}

/**
 * Attach a stall watchdog to a subagent's event emitter. The watchdog arms
 * a `stallMs` timer that any progress event resets; while a tool is in
 * flight the timer is held (a long tool call is not a stall). When the
 * timer elapses with no in-flight tool, it fires `controller.abort('stalled')`.
 *
 * The watchdog arms on the first progress event rather than at attach time, but
 * that excludes far less than it appears to. `ROUND_START` is emitted as soon as
 * `await sendMessageStream(...)` resolves — and that call returns a lazily
 * iterated async generator, so it resolves BEFORE the request reaches the wire;
 * the generator body issues it on first iteration. The deferred arm therefore
 * only skips round 1's pre-generator work (the send-lock drain, route
 * resolution, and any auto-compaction), not the request itself. Connection
 * setup, server-side queueing, and a reasoning model's pre-first-token thinking
 * all elapse with the timer already running.
 *
 * So `stallMs` must be wide enough to cover a healthy first response, not just a
 * mid-stream gap. The binding case this window is sized against is the
 * `retryWithBackoff` silent retry ladder — see `DEFAULT_STALL_MS`. Once the
 * provider streams anything at all, including thought deltas, `STREAM_TEXT`
 * resets the timer.
 *
 * A `RETRY_WAIT` start registers a finite wait: while it is active the
 * deadline is its declared end plus `stallMs`, and its `end` restarts the full
 * window from the moment the request actually resumed. A wait whose end never
 * arrives stops shielding once its delay elapses, and repeated or unknown
 * notifications cannot extend anything. A wait also arms the watchdog, so a
 * request that starts waiting before `ROUND_START` is still bounded.
 *
 * A `stallMs` of 0 means "no watchdog" — this returns an inert handle.
 *
 * 日本語
 * サブエージェントのイベントエミッターに停滞監視を取り付けます。進展イベントのたびに stallMs のタイマーをリセットします。ツールの実行中はタイマーを止め、長いツール呼び出しを停滞とみなしません。実行中のツールがないまま時間が過ぎたら、controller.abort('stalled') を呼びます。
 * 監視は取り付け時ではなく、最初の進展イベントで始まります。await sendMessageStream(...) が完了するとすぐ ROUND_START が出ます。この呼び出しは遅延反復する非同期ジェネレーターを返し、最初の反復でリクエストを送るため、ROUND_START は実際の送信より先に発生します。監視前に行うのは、初回ラウンドでジェネレーターを作るまでの処理だけです。送信ロックの解放待ち、ルートの解決、自動圧縮などが該当します。接続確立、サーバー側のキュー待ち、推論モデルが最初のトークンを出す前の思考は、タイマーの動作中に進みます。
 * stallMs はストリーム途中の無通信に加え、正常な初回応答が届くまでの時間も十分に取ります。retryWithBackoff が通知せずに再試行する場合の待ち時間が、この設定を決める基準です。DEFAULT_STALL_MS を参照してください。思考の差分も含め、プロバイダーがストリーミングを始めれば STREAM_TEXT がタイマーをリセットします。
 * RETRY_WAIT の開始では有限の待機を登録します。待機中の期限は、宣言した終了時刻に stallMs を加えた時刻です。end が届いたら、リクエストが実際に再開した時点から監視時間を丸ごと取り直します。end が来なくても宣言した時間を過ぎれば保護しません。重複した通知や対応のない通知では時間を延長しません。待機自体でも監視を開始するため、ROUND_START より前に待機を始めたリクエストにも上限があります。
 * stallMs が 0 なら監視せず、何もしないハンドルを返します。
 */
export function attachStallWatchdog(
  emitter: AgentEventEmitter,
  controller: AbortController,
  stallMs: number,
): StallWatchdogHandle {
  if (stallMs <= 0) {
    return { stalled: () => false, dispose: () => {} };
  }

  let inFlightTools = 0;
  let fired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  // Monotonic time of the last progress, or of when the last retry wait
  // ended. Undefined until the first progress event or retry wait.
  //
  // 日本語
  // 最後に進展があったか、最後の再試行待機が終わったときの単調時刻です。
  // 最初の進展イベントまたは再試行待機までは undefined です。
  let lastActivity: number | undefined;
  // Active retry waits → monotonic time their declared delay elapses.
  //
  // 日本語
  // 開始済みの再試行待機を、宣言した待ち時間が過ぎる単調時刻に対応付けます。
  const waits = new Map<string, number>();
  // Every waitId this attempt has started, so a repeated start cannot renew it.
  //
  // 日本語
  // この試行で開始した全ての waitId を保持し、開始通知の重複で時間が更新されないようにします。
  const startedWaitIds = new Set<string>();

  const clear = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const markActivity = (): void => {
    lastActivity = Math.max(lastActivity ?? 0, performance.now());
  };

  const arm = (): void => {
    clear();
    if (disposed || fired) return;
    // Suspend the timer while any tool is executing — a slow tool is not a
    // stall. The TOOL_RESULT handler re-arms once the tool count returns to 0.
    //
    // 日本語
    // ツールが一つでも実行中ならタイマーを止め、遅いツールを停滞とみなしません。
    // TOOL_RESULT の処理でツールの件数が 0 に戻ったら、監視を再開します。
    if (inFlightTools > 0) return;
    if (lastActivity === undefined && waits.size === 0) return;
    const now = performance.now();
    let base = lastActivity ?? now;
    for (const [waitId, until] of waits) {
      // A wait whose end never arrived stops shielding once its declared
      // delay elapses; that moment then counts as when it ended.
      //
      // 日本語
      // 終了通知が来ない待機も、宣言した時間を過ぎると停滞監視を止める効果がなくなります。
      // その時点を、待機の終了として扱います。
      if (until <= now) {
        waits.delete(waitId);
        lastActivity = Math.max(lastActivity ?? until, until);
      }
      base = Math.max(base, until);
    }
    const due = base + stallMs;
    if (due > now) {
      // Re-evaluated on wake, so an over-long delay is split into chunks
      // rather than overflowing setTimeout.
      //
      // 日本語
      // タイマーが作動した時点で改めて評価するため、長すぎる待ち時間は区切って待ちます。
      // これにより setTimeout のオーバーフローを防ぎます。
      timer = setTimeout(arm, Math.min(due - now, MAX_TIMER_DELAY_MS));
      // Don't keep the event loop alive solely for the watchdog timer.
      //
      // 日本語
      // 停滞監視タイマーだけを理由に、イベントループを動かし続けてはいけません。
      timer.unref?.();
      return;
    }
    fired = true;
    debugLogger.warn(
      `[Workflow] agent dispatch stalled — no progress for ${stallMs}ms; aborting.`,
    );
    try {
      controller.abort(WORKFLOW_ABORT_REASON_STALLED);
    } catch (e) {
      debugLogger.warn('stall watchdog abort threw:', e);
    }
  };

  const onActivity = (): void => {
    markActivity();
    arm();
  };
  const onToolCall = (): void => {
    inFlightTools += 1;
    clear(); // hold the timer while the tool runs（ツールの実行中はタイマーを止めます。）
  };
  const onToolResult = (): void => {
    inFlightTools = Math.max(0, inFlightTools - 1);
    markActivity();
    arm();
  };
  const onRetryWait = (event: AgentRetryWaitEvent): void => {
    if (event.phase === 'start') {
      if (startedWaitIds.has(event.waitId)) return;
      if (!Number.isFinite(event.delayMs) || event.delayMs <= 0) return;
      startedWaitIds.add(event.waitId);
      const now = performance.now();
      waits.set(event.waitId, now + event.delayMs);
      lastActivity ??= now;
    } else {
      if (!waits.delete(event.waitId)) return;
      // The resumed request gets a full window from when it actually resumed.
      //
      // 日本語
      // 実際にリクエストを再開した時点から、監視時間を最初から計ります。
      markActivity();
    }
    arm();
  };

  emitter.on(AgentEventType.ROUND_START, onActivity);
  emitter.on(AgentEventType.ROUND_END, onActivity);
  emitter.on(AgentEventType.STREAM_TEXT, onActivity);
  emitter.on(AgentEventType.USAGE_METADATA, onActivity);
  emitter.on(AgentEventType.TOOL_CALL, onToolCall);
  emitter.on(AgentEventType.TOOL_RESULT, onToolResult);
  emitter.on(AgentEventType.RETRY_WAIT, onRetryWait);

  // Intentionally NOT armed here — the first `onActivity` (or retry wait) arms
  // it. Note this defers arming only past round 1's pre-request work, NOT past
  // the request: `ROUND_START` fires before the call is on the wire (see the
  // doc comment).
  // A first-response hang is therefore caught by this watchdog, not left to
  // the subagent's `max_time_minutes` (which is per attempt and resets on
  // every stall retry, so it never bounds the sequence).
  //
  // 日本語
  // ここでは意図的に開始せず、最初の onActivity または再試行の待機で監視を始めます。
  // 監視の開始を遅らせるのは、初回ラウンドでリクエストを準備する作業が終わるまでです。
  // リクエストそのものを送る前に ROUND_START が発生します。
  // 詳細はこの関数の説明を参照してください。
  // このため、最初の応答を待つ間の停止は、この監視で検知します。
  // サブエージェントの max_time_minutes は試行ごとの上限で、停滞後の再試行のたびにリセットするため、
  // 一連の試行全体に上限を設けることはできません。

  return {
    stalled: () => fired,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clear();
      waits.clear();
      emitter.off(AgentEventType.ROUND_START, onActivity);
      emitter.off(AgentEventType.ROUND_END, onActivity);
      emitter.off(AgentEventType.STREAM_TEXT, onActivity);
      emitter.off(AgentEventType.USAGE_METADATA, onActivity);
      emitter.off(AgentEventType.TOOL_CALL, onToolCall);
      emitter.off(AgentEventType.TOOL_RESULT, onToolResult);
      emitter.off(AgentEventType.RETRY_WAIT, onRetryWait);
    },
  };
}

/**
 * One single-attempt dispatch. Receives the per-attempt abort signal (the
 * wrapper chains the parent signal into it + the watchdog aborts it) and
 * the per-attempt emitter (the watchdog is already attached). Returns the
 * agent result on success; throws on any non-success terminal.
 *
 * 日本語
 * 一回分の実行です。試行専用の中断シグナルとエミッターを受け取ります。ラッパーは親のシグナルを連動させ、停滞監視は必要時に試行のシグナルを中断します。エミッターには監視がすでに取り付けられています。成功すればエージェントの結果を返し、それ以外の終了状態では例外を投げます。
 */
export type StallAttemptFn<T> = (
  attemptSignal: AbortSignal,
  emitter: AgentEventEmitter,
) => Promise<T>;

export interface RunStallResilientOptions {
  stallMs: number;
  /** Caller's parent abort signal (cancellation, wall-clock). （呼び出し元の親の中断シグナルです。キャンセルや実時間の上限で中断します。） */
  signal?: AbortSignal;
  /** For the abandoned-error message. （再試行を諦めたときのエラーメッセージに使います。） */
  label?: string;
}

/**
 * Run a single-attempt dispatch under the stall watchdog, retrying on stall
 * up to `MAX_STALL_ATTEMPTS`. A non-stall failure (MAX_TURNS, TIMEOUT,
 * ERROR, schema-nudge-exhaustion) propagates immediately without retry —
 * those are deterministic outcomes a retry won't fix. A parent abort
 * propagates without retry.
 *
 * The watchdog is disabled (no retries, raw single attempt) when
 * `stallMs <= 0`.
 *
 * 日本語
 * 一回分の実行を停滞監視付きで行い、停滞時には最大 MAX_STALL_ATTEMPTS まで試行します。MAX_TURNS、TIMEOUT、ERROR、スキーマ出力の再要求を使い切った場合など、停滞以外の失敗は、再試行では変わらない結果なので直ちに伝播させます。親の中断も再試行せず伝播させます。
 * stallMs <= 0 の場合は監視を無効にし、再試行せずに一回だけ直接実行します。
 */
export async function runStallResilient<T>(
  attemptFn: StallAttemptFn<T>,
  opts: RunStallResilientOptions,
): Promise<T> {
  const { stallMs, signal, label } = opts;

  // Watchdog disabled: single raw attempt, parent signal threaded straight
  // through (no per-attempt controller needed).
  //
  // 日本語
  // 監視が無効なので一回だけ直接実行します。親のシグナルをそのまま渡し、
  // 試行専用のコントローラーは作りません。
  if (stallMs <= 0) {
    const emitter = new AgentEventEmitter();
    return attemptFn(signal ?? new AbortController().signal, emitter);
  }

  let attempt = 0;
  for (;;) {
    attempt += 1;
    const controller = new AbortController();
    // Chain the parent signal so cancellation / wall-clock still aborts the
    // attempt. Named handler so we can detach it after each attempt.
    //
    // 日本語
    // 親のシグナルと連動させ、キャンセルや実時間の上限で試行も中断します。
    // 試行ごとに取り外せるよう、名前の付いたハンドラーを使います。
    let onParentAbort: (() => void) | undefined;
    if (signal) {
      if (signal.aborted) {
        controller.abort(signal.reason);
      } else {
        onParentAbort = () => controller.abort(signal.reason);
        signal.addEventListener('abort', onParentAbort);
      }
    }
    const emitter = new AgentEventEmitter();
    const watchdog = attachStallWatchdog(emitter, controller, stallMs);
    try {
      return await attemptFn(controller.signal, emitter);
    } catch (err) {
      // Parent abort takes priority — never retry a user/wall-clock cancel.
      //
      // 日本語
      // 親の中断を優先します。ユーザーのキャンセルや実時間の上限による中断は再試行しません。
      if (signal?.aborted) throw err;
      // A stall manifests as the attempt's "did not complete (CANCELLED)"
      // throw; the watchdog flag is the authoritative signal that WE aborted.
      //
      // 日本語
      // 停滞した試行は「did not complete (CANCELLED)」の例外を投げます。
      // この監視が中断したかどうかは、監視のフラグで確定します。
      if (watchdog.stalled() && attempt < MAX_STALL_ATTEMPTS) {
        debugLogger.warn(
          `[Workflow] agent "${label ?? 'workflow-agent'}" stalled ` +
            `(attempt ${attempt}/${MAX_STALL_ATTEMPTS}) — retrying.`,
        );
        continue;
      }
      if (watchdog.stalled()) {
        throw new WorkflowAgentFailedError(
          `agent "${label ?? 'workflow-agent'}" stalled on all ` +
            `${MAX_STALL_ATTEMPTS} attempts (no progress for ${stallMs}ms each).`,
          'stalled',
        );
      }
      throw err;
    } finally {
      watchdog.dispose();
      if (onParentAbort && signal) {
        signal.removeEventListener('abort', onParentAbort);
      }
    }
  }
}
