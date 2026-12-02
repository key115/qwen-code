/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MessageDisplay フックの「配送側」。ストリーミング中の
// 1 メッセージについて、message-display-buffer.ts のデバウンス判定でフラッシュ時期を決め、
// MessageBus（confirmation-bus/message-bus.ts）経由で HOOK_EXECUTION_REQUEST を投げて
// ユーザー定義フックを実行させる。ストリーミングループは決してブロックしない。
// 生成元: packages/core/src/core/client.ts（ターン処理）と
// packages/cli/src/acp-integration/session/Session.ts（ACP セッション）。
import type { HookExecutionOwner } from '../hooks/hook-execution-context.js';

import { randomUUID } from 'node:crypto';
import type { MessageBus } from '../confirmation-bus/message-bus.js';
import {
  MessageBusType,
  type HookExecutionRequest,
  type HookExecutionResponse,
} from '../confirmation-bus/types.js';
import {
  createInitialMessageDisplayState,
  stepMessageDisplay,
  MESSAGE_DISPLAY_DEBOUNCE_MS,
  type MessageDisplayState,
} from './message-display-buffer.js';

/**
 * Ceiling on how long {@link MessageDisplayDispatcher.finish} waits for the
 * final payload's delivery to complete before letting the turn's teardown
 * proceed anyway. Well short of the 60s default command hook timeout
 * (`DEFAULT_COMMAND_HOOK_TIMEOUT_SECONDS` in hooks/hook-timeout.ts)
 * because a slow or hung MessageDisplay hook shouldn't be able to freeze
 * `qwen -p` or an ACP stream loop's `finally` for anywhere near that long.
 * The budget is shared across finish() calls (client.ts calls it from an
 * explicit exit site and again from a finally), so this constant is the
 * ceiling itself, not a per-call increment. The hook has already received
 * the `is_final` payload by the time this wait starts — the timeout only
 * bounds how long the caller waits for the hook to finish executing, and
 * delivery keeps running in the background past it.
 *
 * 日本語
 * {@link MessageDisplayDispatcher.finish} が最終ペイロードの配送完了を待つ時間の上限。これを
 * 過ぎたらターンの後片付けをそのまま進める。コマンドフックの既定タイムアウト 60 秒
 * （hooks/hook-timeout.ts の `DEFAULT_COMMAND_HOOK_TIMEOUT_SECONDS`）よりかなり短いのは、
 * 遅い・ハングした MessageDisplay フックが `qwen -p` や ACP ストリームループの `finally` を
 * そこまで長く止められてはならないためである。
 * この予算は finish() の複数回呼び出しで共有される（client.ts は明示的な終了箇所と finally の
 * 両方から呼ぶ）ので、この定数は 1 回ごとの加算量ではなく上限そのものである。待機が始まる
 * 時点でフックは既に `is_final` ペイロードを受け取っている — タイムアウトは呼び出し側が
 * フックの実行完了を待つ時間を制限するだけで、配送自体はそれを過ぎてもバックグラウンドで続く。
 */
export const MESSAGE_DISPLAY_DRAIN_TIMEOUT_MS = 5000;

/**
 * Owns the delivery side of the MessageDisplay hook for ONE streamed message:
 * mints the `message_id`, folds streamed chunks through the pure
 * {@link stepMessageDisplay} debounce, and dispatches due flushes through
 * MessageBus without ever blocking the streaming loop that feeds it.
 *
 * Mid-stream delivery is coalescing, not queueing: at most one hook request
 * is in flight at a time, and at most one payload is held pending behind it.
 * A newer flush simply overwrites the pending payload — lossless, because
 * `displayed_text` is cumulative, so the newest payload strictly supersedes
 * any older one. This bounds a slow hook's backlog to O(1) instead of letting
 * undelivered batches accumulate for the length of the stream.
 *
 * The final payload is the one exception to the single-request rule:
 * {@link finish} dispatches it immediately, alongside any still-running
 * mid-stream delivery, rather than queueing behind it. The same supersession
 * argument applies one slot further — an in-flight mid-stream payload carries
 * strictly less information than the final one, so waiting for it to settle
 * would only delay `is_final` by a full hook execution, and in a short-lived
 * process (headless `-p`) could drop it entirely when the process exits with
 * the final payload still queued. A hook may therefore see its last
 * mid-stream execution overlap the final one.
 *
 * {@link finish} is idempotent and resolves once the final payload's
 * delivery has completed, or after {@link MESSAGE_DISPLAY_DRAIN_TIMEOUT_MS}
 * — whichever comes first — so callers can await it before ending the turn
 * without a hung hook holding the turn hostage.
 *
 * 日本語
 * ストリーミングされる 1 メッセージについて、MessageDisplay フックの配送側を受け持つ:
 * `message_id` を発行し、ストリーミングされたチャンクを純粋関数 {@link stepMessageDisplay} の
 * デバウンスに通し、時期の来たフラッシュを MessageBus 経由で送る。それを供給する
 * ストリーミングループを決してブロックしない。
 *
 * ストリーム途中の配送はキューイングではなく「合流（coalescing）」である: 同時に実行中の
 * フック要求は最大 1 つ、その後ろに保留されるペイロードも最大 1 つ。新しいフラッシュは
 * 保留中のペイロードを単に上書きする。`displayed_text` は累積なので最新のペイロードが古いものを
 * 完全に包含し、情報は失われない。これにより遅いフックの滞留は O(1) に抑えられ、未配送の
 * バッチがストリームの長さ分たまることはない。
 *
 * 最終ペイロードだけは「同時 1 要求」ルールの例外: {@link finish} は、まだ実行中の
 * ストリーム途中配送の後ろに並ばせず、並行して即座に送る。同じ「包含」の論理がもう 1 枠
 * 先にも当てはまる — 実行中の途中ペイロードは最終ペイロードより厳密に情報が少ないので、
 * その完了を待つと `is_final` がフック 1 回分丸ごと遅れるだけであり、短命なプロセス
 * （ヘッドレスの `-p`）では最終ペイロードがキューに残ったままプロセスが終了し、完全に
 * 失われる恐れもある。そのため、フックからは最後の途中実行と最終実行が重なって見えることがある。
 *
 * {@link finish} は冪等（idempotent）で、最終ペイロードの配送が完了するか
 * {@link MESSAGE_DISPLAY_DRAIN_TIMEOUT_MS} が経過するか、早い方で解決する。よって呼び出し側は
 * ハングしたフックにターンを人質に取られることなく、ターン終了前にこれを await できる。
 */
export class MessageDisplayDispatcher {
  readonly messageId: string = randomUUID();

  private state: MessageDisplayState;
  /** Newest undelivered mid-stream text, coalesced behind {@link inFlight}. （{@link inFlight} の後ろで合流される、未配送の最新の途中テキスト） */
  private pending: string | null = null;
  /** The one in-flight mid-stream delivery (single-request rule). （実行中の唯一の途中配送。同時 1 要求ルール） */
  private inFlight: Promise<void> | null = null;
  /** The final payload's delivery, dispatched by {@link finish}. （{@link finish} が送る最終ペイロードの配送） */
  private finalDelivery: Promise<void> | null = null;
  private finished = false;
  /**
   * The one bounded wait on {@link finalDelivery}, shared by every finish()
   * call — a single timeout budget, no matter how many times (or how
   * concurrently) finish() is invoked.
   *
   * 日本語
   * {@link finalDelivery} に対する唯一の上限付き待機。すべての finish() 呼び出しで共有される —
   * finish() が何回（あるいはどれだけ並行して）呼ばれても、タイムアウト予算は 1 つだけ。
   */
  private drain: Promise<void> | null = null;

  /**
   * @param warn Additional sink for delivery warnings — typically the
   *   surface's debug-file logger. The dispatcher always mirrors warnings to
   *   `console.warn` itself, so callers don't need (and shouldn't add) their
   *   own console wiring: a warning here means a documented delivery
   *   guarantee is at stake, which must be visible by default even when no
   *   debug-log session is active.
   *   （配送警告の追加の出力先。通常は各画面のデバッグファイルロガー。ディスパッチャは
   *   警告を常に自分で `console.warn` にも出すので、呼び出し側が独自にコンソール出力を
   *   配線する必要はない（すべきでない）: ここでの警告は文書化された配送保証が危うい
   *   ことを意味し、デバッグログセッションが無効でも既定で見える必要がある。）
   * 【補足】signal はターンの中断シグナル（AbortSignal）。中断時は is_final を送らない。
   * owner はフック実行の所有者情報（hooks/hook-execution-context.ts の HookExecutionOwner:
   * runtimeId / sessionId / agentId 等）で、HOOK_EXECUTION_REQUEST にそのまま載せて送る。
   */
  constructor(
    private readonly messageBus: MessageBus,
    private readonly signal: AbortSignal,
    private readonly warn: (message: string) => void,
    nowMs: number = Date.now(),
    private readonly owner?: HookExecutionOwner,
  ) {
    this.state = createInitialMessageDisplayState(nowMs);
  }

  /**
   * Fold one streamed text chunk into the accumulator, firing a debounced
   * mid-stream flush if one is due. Never blocks: dispatch happens in the
   * background, and the caller's streaming loop continues immediately.
   *
   * 日本語
   * ストリーミングされたテキストチャンク 1 つを蓄積器に取り込み、時期が来ていれば
   * デバウンスされた途中フラッシュを発火する。ブロックしない: 送信はバックグラウンドで行われ、
   * 呼び出し側のストリーミングループは即座に続行する。
   */
  addChunk(chunk: string, nowMs: number = Date.now()): void {
    if (this.finished) {
      return;
    }
    const step = stepMessageDisplay(
      this.state,
      chunk,
      nowMs,
      MESSAGE_DISPLAY_DEBOUNCE_MS,
      false,
    );
    this.state = step.next;
    if (step.flush) {
      this.pending = step.flush.displayedText;
      this.pump();
    }
  }

  /**
   * Close out this message: dispatch the `is_final: true` payload (skipped
   * when no text ever streamed — a tool-call-only message — or when the turn
   * was aborted, matching the Stop hook's cancellation guard), then wait for
   * its delivery to complete, bounded by the shared drain budget. Idempotent
   * — extra calls just re-await the (already spent or already settled)
   * drain, so it is safe to call from both an explicit exit site and a
   * `finally` block without doubling the ceiling. The final flush
   * intentionally re-sends the same cumulative text as the last debounced
   * flush when nothing changed since then: `is_final` is itself new
   * information (it tells subscribers this message is done), so the event
   * still fires even when the text didn't.
   *
   * 日本語
   * このメッセージを締めくくる: `is_final: true` のペイロードを送り（テキストが一度も
   * ストリーミングされなかった場合 — ツール呼び出しだけのメッセージ — や、ターンが中断された
   * 場合はスキップ。Stop フックのキャンセル時ガードと同じ）、その配送完了を共有ドレイン予算の
   * 範囲で待つ。冪等 — 追加の呼び出しは（既に消費済み / 既に完了済みの）ドレインを再度
   * await するだけなので、明示的な終了箇所と `finally` ブロックの両方から呼んでも上限が
   * 2 倍になることはない。最後のデバウンス済みフラッシュ以降に変化がなくても、最終フラッシュは
   * 意図的に同じ累積テキストを再送する: `is_final` 自体が新しい情報（このメッセージが完了した
   * ことを購読者に伝える）なので、テキストが変わらなくてもイベントは発火する。
   */
  async finish(): Promise<void> {
    if (!this.finished) {
      this.finished = true;
      if (this.state.displayedText !== '' && !this.signal.aborted) {
        // The final payload strictly supersedes any queued or in-flight
        // mid-stream delivery (displayed_text is cumulative), so it never
        // waits behind one: drop the pending payload and dispatch is_final
        // NOW, alongside the stale delivery if one is still running. This
        // is what keeps is_final's dispatch prompt — and ordered before the
        // Stop hook — even when the hook is slower than the drain budget:
        // the budget below bounds how long we wait for the hook to finish
        // executing, not whether it receives the payload.
        //
        // 日本語
        // 最終ペイロードは、キュー中・実行中のどの途中配送も完全に包含する（displayed_text は
        // 累積）ので、その後ろで待つことはない: 保留ペイロードを捨て、古い配送がまだ実行中なら
        // それと並行して is_final を *今* 送る。これにより、フックがドレイン予算より遅くても
        // is_final の送信は迅速で、Stop フックより前に順序付けられる: 下の予算が制限するのは
        // フックの実行完了をどれだけ待つかであり、ペイロードを受け取るかどうかではない。
        this.pending = null;
        this.finalDelivery = this.dispatch(this.state.displayedText, true);
      }
    }
    if (this.signal.aborted) {
      // A cancelled turn never fires is_final (matching the Stop hook being
      // skipped on abort) and shouldn't hold the turn's teardown hostage to a
      // still-running hook process either — leave any in-flight mid-stream
      // delivery to settle in the background.
      // キャンセルされたターンは is_final を発火しない（中断時に Stop フックがスキップされる
      // のと同じ）。また、まだ実行中のフックプロセスにターンの後片付けを人質に取らせるべき
      // でもない — 実行中の途中配送はバックグラウンドで決着させておく。
      return;
    }
    await this.drainWithTimeout();
  }

  /** Send one payload through MessageBus; failures are logged, never thrown. （MessageBus 経由でペイロードを 1 つ送る。失敗はログに出すだけで、例外は投げない） */
  // 【補足】messageBus.request は要求を publish し、対応する HOOK_EXECUTION_RESPONSE が
  // 返るまで待つ Promise を返す。フック側の入力 JSON は snake_case
  // （message_id / displayed_text / is_final）で、フックスクリプトが受け取る形式そのもの。
  private dispatch(displayedText: string, isFinal: boolean): Promise<void> {
    return this.messageBus
      .request<HookExecutionRequest, HookExecutionResponse>(
        {
          type: MessageBusType.HOOK_EXECUTION_REQUEST,
          owner: this.owner,
          eventName: 'MessageDisplay',
          input: {
            message_id: this.messageId,
            displayed_text: displayedText,
            is_final: isFinal,
          },
          signal: this.signal,
        },
        MessageBusType.HOOK_EXECUTION_RESPONSE,
      )
      .then(() => undefined)
      .catch((err) => {
        if (this.finished && !isFinal) {
          // This delivery was superseded by the final payload before it
          // settled; its outcome no longer matters, so a late failure (e.g.
          // the bus request's own timeout) must not alarm anyone about a
          // turn that completed correctly.
          // この配送は決着前に最終ペイロードに取って代わられた。結果はもう重要でないので、
          // 遅れて来た失敗（例: バス要求自身のタイムアウト）で、正しく完了したターンについて
          // 誰かを警告で驚かせてはならない。
          return;
        }
        this.emitWarning(
          `MessageDisplay hook failed [${this.messageId}]: ${err}`,
        );
      });
  }

  /**
   * Route a warning to the console AND the injected sink. The sink is
   * typically a gated debug-file logger (a no-op without an active debug-log
   * session), and these warnings fire exactly when a documented delivery
   * guarantee is at stake — they must reach stderr by default on every
   * surface (headless, ACP — stdout carries the protocol, stderr is free —
   * and the TUI, where ink's patchConsole renders them above the app).
   *
   * 日本語
   * 警告をコンソールと注入された出力先の *両方* に送る。出力先は通常、ゲート付きの
   * デバッグファイルロガー（デバッグログセッションが無効なら何もしない）であり、これらの警告は
   * まさに文書化された配送保証が危うくなったときに出る — だから、あらゆる画面で既定で stderr に
   * 届かなければならない（ヘッドレス、ACP — stdout はプロトコル用で stderr は空いている —、
   * そして TUI。TUI では ink の patchConsole がアプリの上に表示する）。
   */
  private emitWarning(message: string): void {
    // eslint-disable-next-line no-console
    console.warn(message);
    this.warn(message);
  }

  // 【補足】途中配送のポンプ。実行中が無く保留があれば 1 件送り出し、その完了（成功・失敗
  // 問わず finally）で自分を再度呼んで次の保留を送る。これで「同時 1 要求 + 保留 1 件」を実現する。
  private pump(): void {
    if (this.inFlight || this.pending === null) {
      return;
    }
    const displayedText = this.pending;
    this.pending = null;
    this.inFlight = this.dispatch(displayedText, false).finally(() => {
      this.inFlight = null;
      this.pump();
    });
  }

  /**
   * Resolves once the final payload's delivery has settled, or after
   * {@link MESSAGE_DISPLAY_DRAIN_TIMEOUT_MS} elapses — whichever comes
   * first. A superseded mid-stream delivery still running in the background
   * never holds the drain; only the final payload's own delivery does. The
   * wait is memoized: every finish() call — sequential or concurrent —
   * shares the same single promise and timer, so the ceiling is the constant
   * itself, never a multiple of it, and a call after the delivery settled
   * costs nothing.
   *
   * 日本語
   * 最終ペイロードの配送が決着するか、{@link MESSAGE_DISPLAY_DRAIN_TIMEOUT_MS} が経過するか、
   * 早い方で解決する。バックグラウンドで実行中の、取って代わられた途中配送はドレインを
   * 引き留めない。引き留めるのは最終ペイロード自身の配送だけ。待機はメモ化されている:
   * すべての finish() 呼び出し（逐次でも並行でも）が同じ 1 つの Promise とタイマーを共有するので、
   * 上限は定数そのもので、その倍数になることはない。配送が決着した後の呼び出しはコストゼロ。
   * 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子（遅延初期化）。
   * `timer.unref?.()` はこのタイマーだけが残っていても Node プロセスの終了を妨げないようにする。
   */
  private drainWithTimeout(): Promise<void> {
    const delivery = this.finalDelivery;
    if (!delivery) {
      return Promise.resolve();
    }
    this.drain ??= new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.emitWarning(
          `MessageDisplay hook [${this.messageId}] still running after ` +
            `${MESSAGE_DISPLAY_DRAIN_TIMEOUT_MS}ms; continuing without ` +
            'waiting for it to finish (the hook already received the final ' +
            'payload; its execution continues in the background).',
        );
        resolve();
      }, MESSAGE_DISPLAY_DRAIN_TIMEOUT_MS);
      timer.unref?.();
      void delivery.finally(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    return this.drain;
  }
}
