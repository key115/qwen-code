/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AgentEventEmitter, AgentEventType } from './agent-events.js';
import {
  attachStallWatchdog,
  resolveStallMs,
  runStallResilient,
  DEFAULT_STALL_MS,
  MAX_STALL_ATTEMPTS,
  MAX_WORKFLOW_STALL_MS_ENV,
} from './workflow-stall.js';
import {
  isWorkflowAgentFailedError,
  type WorkflowAgentFailedError,
} from './workflow-agent-failure.js';
import { DEFAULT_RETRY_OPTIONS } from '../../utils/retry.js';
import { getRetryDelayMs } from '../../utils/retryPolicy.js';

describe('resolveStallMs', () => {
  it('uses the per-call override when positive', () => {
    expect(resolveStallMs(5000, {})).toBe(5000);
  });
  it('per-call 0 disables the watchdog', () => {
    expect(resolveStallMs(0, {})).toBe(0);
  });
  it('falls back to env seconds when no per-call override', () => {
    expect(
      resolveStallMs(undefined, { [MAX_WORKFLOW_STALL_MS_ENV]: '30' }),
    ).toBe(30_000);
  });
  it('env 0 disables', () => {
    expect(
      resolveStallMs(undefined, { [MAX_WORKFLOW_STALL_MS_ENV]: '0' }),
    ).toBe(0);
  });
  it.each(['0x10', '1e3', '1.0', '2.5', '0x0'])(
    'ignores malformed env seconds %j',
    (value) => {
      expect(
        resolveStallMs(undefined, { [MAX_WORKFLOW_STALL_MS_ENV]: value }),
      ).toBe(DEFAULT_STALL_MS);
    },
  );
  it('falls back to default when nothing set', () => {
    expect(resolveStallMs(undefined, {})).toBe(DEFAULT_STALL_MS);
  });
  it('ignores a negative per-call value (falls through to default)', () => {
    expect(resolveStallMs(-5, {})).toBe(DEFAULT_STALL_MS);
  });

  // The default is not an arbitrary round number: it has to outlast the
  // transport's own silent retry ladder, or a request that is retrying exactly
  // as designed reads as a stall. `DEFAULT_RETRY_OPTIONS` in utils/retry.ts
  // sleeps 1.5s, 3s, 6s, 12s, 24s, 30s between attempts, and agent-core
  // consumes each `retry` stream event without emitting anything the watchdog
  // counts as progress — so the whole ladder is one silent stretch.
  //
  // Asserting the relationship rather than the literal keeps this meaningful if
  // either number is retuned later.
  //
  // The ladder is DERIVED from `DEFAULT_RETRY_OPTIONS`, not hand-copied: a
  // local literal would keep this test green while a retune of the real
  // options pushed the real ladder past the window — the exact false-stall
  // regression this test exists to prevent. Mirrors retryWithBackoff's error
  // path: `maxAttempts - 1` sleeps, `currentDelay` doubling from
  // `initialDelayMs` under the `maxDelayMs` cap, each sleep run through
  // `getRetryDelayMs` with the ±30% jitter that path applies.
  //
  // 日本語
  // 既定値は、切りの良さではなく、通信層が通知せずに再試行する間隔の合計を
  // 上回ることを基準にします。短すぎると、設計どおりに再試行中のリクエストを
  // 停滞と誤認します。utils/retry.ts の DEFAULT_RETRY_OPTIONS は、
  // 試行間に 1.5 秒、3 秒、6 秒、12 秒、24 秒、30 秒待ちます。
  // agent-core は retry ストリームイベントを処理しても、監視が進展とみなすイベントを
  // 送らないため、この一連の待ち時間は全体で無通信に見えます。
  //
  // 数値そのものではなく大小関係を検証すれば、
  // どちらかを後で調整してもテストの意味が保たれます。
  //
  // 試行間隔の一覧は手で複製せず、DEFAULT_RETRY_OPTIONS から求めます。
  // 固定値を書けば、実際の設定を変えて一連の試行が監視時間を超えても、
  // テストが通り続けます。このテストは、まさにその停滞の誤検知を防ぎます。
  // retryWithBackoff のエラー処理と同様に、
  // maxAttempts - 1 回待ちます。currentDelay は
  // initialDelayMs から倍増し、maxDelayMs の範囲に収めます。各待ち時間は
  // getRetryDelayMs がこの経路で適用する ±30% の変動も反映します。
  const transportLadderMs = (random: () => number) => {
    const { maxAttempts, initialDelayMs, maxDelayMs } = DEFAULT_RETRY_OPTIONS;
    let currentDelay = initialDelayMs;
    let total = 0;
    for (let sleep = 1; sleep < maxAttempts; sleep++) {
      total += getRetryDelayMs({
        attempt: 1,
        initialDelayMs: currentDelay,
        maxDelayMs,
        jitterRatio: 0.3,
        random,
      });
      currentDelay = Math.min(maxDelayMs, currentDelay * 2);
    }
    return total;
  };

  it('outlasts the transport retry ladder it has to survive', () => {
    const nominal = transportLadderMs(() => 0.5); // jitter cancels out（変動が相殺される場合です。）
    const worstCase = transportLadderMs(() => 1); // every sleep +30%, then capped（各待ち時間は 30% 増え、その後で上限を適用します。）
    expect(nominal).toBe(76_500);
    expect(worstCase).toBe(89_250);
    // The window has to outlast the ladder on an UNLUCKY run, not just the
    // nominal sum: a `DEFAULT_STALL_MS` retuned into the (76.5s, 89.25s] band
    // would false-trip under jitter while a nominal-only assertion stayed green.
    //
    // 日本語
    // 監視時間は基準値の合計だけでなく、待ち時間が長い方に振れた場合の合計も上回る必要があります。
    // DEFAULT_STALL_MS を 76.5 秒超 89.25 秒以下に調整すると、
    // 変動によって停滞を誤検知しても、基準値の合計だけを検証するテストは通ってしまいます。
    expect(DEFAULT_STALL_MS).toBeGreaterThan(worstCase);
  });
});

describe('attachStallWatchdog', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires after stallMs of silence once armed (ROUND_START)', () => {
    const emitter = new AgentEventEmitter();
    const controller = new AbortController();
    const wd = attachStallWatchdog(emitter, controller, 1000);
    // Not armed until the first progress event — so advancing past stallMs
    // here does nothing. In a real dispatch that event is ROUND_START, which
    // fires before the request reaches the wire (see the doc comment on
    // `attachStallWatchdog`), so this pre-arm silence is only round 1's
    // pre-generator work, NOT the time-to-first-token window — that window is
    // watched, and is pinned by the test below.
    //
    // 日本語
    // 最初の進展イベントが届くまで監視は始まりません。ここで stallMs を超えても何も起きません。
    // 実際の実行では、リクエストを通信路に送る前に ROUND_START が届きます。
    // attachStallWatchdog の説明を参照してください。
    // 監視開始前にイベントがないのは、初回ラウンドでジェネレーターを作る前の処理だけです。
    // 最初のトークンを待つ時間には監視が動いており、
    // その点は下のテストで確認します。
    vi.advanceTimersByTime(2000);
    expect(wd.stalled()).toBe(false);
    // ROUND_START arrives → watchdog arms; then silence trips it.
    //
    // 日本語
    // ROUND_START で監視を開始し、その後に進展がなければ停止を検知します。
    emitter.emit(AgentEventType.ROUND_START, {} as never);
    vi.advanceTimersByTime(999);
    expect(wd.stalled()).toBe(false);
    vi.advanceTimersByTime(2);
    expect(wd.stalled()).toBe(true);
    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBe('stalled');
    wd.dispose();
  });

  // Replaces a test that asserted the watchdog does not fire during the
  // time-to-first-response window. That test never emitted ROUND_START, so it
  // only proved that a silent emitter does not trip a watchdog that was never
  // armed — and it encoded a model of the transport that is not true. In a real
  // dispatch ROUND_START has already fired by this point: `sendMessageStream`
  // returns a lazily iterated generator, so the `await` on it resolves before
  // the request reaches the wire, and agent-core emits ROUND_START on the very
  // next line. These two tests pin what actually happens.
  //
  // 日本語
  // 以前のテストは、最初の応答を待つ間は監視が作動しないと検証していましたが、
  // ROUND_START を一度も送っていませんでした。
  // 確認できたのは、監視を開始していなければイベントが来なくても
  // 検知しないことだけです。実際の通信ではこの時点で
  // ROUND_START はすでに発生しています。sendMessageStream は
  // 遅延反復するジェネレーターを返すため、await はリクエストを送る前に完了し、
  // agent-core は直後の行で ROUND_START を送ります。
  // この二つのテストで、実際の動作を固定します。
  it('does not arm before the first progress event', () => {
    const emitter = new AgentEventEmitter();
    const controller = new AbortController();
    const wd = attachStallWatchdog(emitter, controller, 1000);
    // Nothing emitted: the timer was never armed, so nothing can elapse.
    //
    // 日本語
    // イベントを一つも出していないため、タイマーは始まらず、監視時間も経過しません。
    vi.advanceTimersByTime(10_000);
    expect(wd.stalled()).toBe(false);
    expect(controller.signal.aborted).toBe(false);
    wd.dispose();
  });

  it('DOES count the time-to-first-token window, because ROUND_START precedes the request', () => {
    const emitter = new AgentEventEmitter();
    const controller = new AbortController();
    const wd = attachStallWatchdog(emitter, controller, 1000);
    // Exactly what agent-core does: emit ROUND_START immediately after
    // `await sendMessageStream(...)` resolves — i.e. before any bytes are sent.
    //
    // 日本語
    // agent-core と同じように、await sendMessageStream(...) が完了した直後に
    // ROUND_START を出します。通信にデータを送る前の時点です。
    emitter.emit(AgentEventType.ROUND_START, {} as never);
    // The provider is still connecting/queueing/thinking; no deltas yet.
    //
    // 日本語
    // プロバイダーはまだ接続、キュー待ち、または思考中で、差分は来ていません。
    vi.advanceTimersByTime(1001);
    expect(wd.stalled()).toBe(true);
    expect(controller.signal.reason).toBe('stalled');
    wd.dispose();
  });

  it('resets the timer on a progress event', () => {
    const emitter = new AgentEventEmitter();
    const controller = new AbortController();
    const wd = attachStallWatchdog(emitter, controller, 1000);
    vi.advanceTimersByTime(800);
    emitter.emit(AgentEventType.STREAM_TEXT, {} as never); // activity → reset（進展があったのでタイマーをリセットします。）
    vi.advanceTimersByTime(800);
    expect(wd.stalled()).toBe(false); // would have fired at 1000 without reset（リセットしなければ 1000 の時点で作動していました。）
    vi.advanceTimersByTime(300);
    expect(wd.stalled()).toBe(true);
    wd.dispose();
  });

  it('suspends the timer while a tool is in flight', () => {
    const emitter = new AgentEventEmitter();
    const controller = new AbortController();
    const wd = attachStallWatchdog(emitter, controller, 1000);
    emitter.emit(AgentEventType.TOOL_CALL, {} as never); // tool starts（ツールが実行を開始します。）
    vi.advanceTimersByTime(5000); // long tool — must NOT count as stall（長時間かかるツールを、停滞として数えてはいけません。）
    expect(wd.stalled()).toBe(false);
    emitter.emit(AgentEventType.TOOL_RESULT, {} as never); // tool done → re-arm（ツールが終了したので、監視タイマーを再び有効にします。）
    vi.advanceTimersByTime(1001);
    expect(wd.stalled()).toBe(true);
    wd.dispose();
  });

  it('does not fire after dispose', () => {
    const emitter = new AgentEventEmitter();
    const controller = new AbortController();
    const wd = attachStallWatchdog(emitter, controller, 1000);
    wd.dispose();
    vi.advanceTimersByTime(5000);
    expect(wd.stalled()).toBe(false);
    expect(controller.signal.aborted).toBe(false);
  });

  it('stallMs <= 0 returns an inert handle', () => {
    const emitter = new AgentEventEmitter();
    const controller = new AbortController();
    const wd = attachStallWatchdog(emitter, controller, 0);
    vi.advanceTimersByTime(100_000);
    expect(wd.stalled()).toBe(false);
    expect(controller.signal.aborted).toBe(false);
    wd.dispose();
  });
});

describe('attachStallWatchdog retry waits', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const meta = { subagentId: 'a', round: 1, promptId: 'p', timestamp: 0 };
  const startWait = (
    emitter: AgentEventEmitter,
    waitId: string,
    delayMs: number,
  ) =>
    emitter.emit(AgentEventType.RETRY_WAIT, {
      ...meta,
      phase: 'start',
      waitId,
      delayMs,
    });
  const endWait = (emitter: AgentEventEmitter, waitId: string) =>
    emitter.emit(AgentEventType.RETRY_WAIT, { ...meta, phase: 'end', waitId });
  const setup = (stallMs = 1000) => {
    const emitter = new AgentEventEmitter();
    const controller = new AbortController();
    const wd = attachStallWatchdog(emitter, controller, stallMs);
    emitter.emit(AgentEventType.ROUND_START, {} as never);
    return { emitter, controller, wd };
  };

  it.each([60_000, 120_000, 240_000, 300_000])(
    'holds through a %ims stream rate-limit wait under the default window',
    (delayMs) => {
      const { emitter, controller, wd } = setup(DEFAULT_STALL_MS);
      startWait(emitter, 'w', delayMs);
      vi.advanceTimersByTime(delayMs);
      expect(wd.stalled()).toBe(false);
      endWait(emitter, 'w');
      vi.advanceTimersByTime(DEFAULT_STALL_MS - 1);
      expect(wd.stalled()).toBe(false);
      // A request that hangs after the wait still trips the watchdog.
      //
      // 日本語
      // 待機の後にリクエストが止まれば、引き続き監視によって停滞を検知します。
      vi.advanceTimersByTime(1);
      expect(wd.stalled()).toBe(true);
      expect(controller.signal.reason).toBe('stalled');
      wd.dispose();
    },
  );

  it('holds through consecutive waits on one dispatch', () => {
    const { emitter, wd } = setup(DEFAULT_STALL_MS);
    for (const [i, delayMs] of [60_000, 120_000, 240_000, 300_000].entries()) {
      startWait(emitter, `w${i}`, delayMs);
      vi.advanceTimersByTime(delayMs);
      endWait(emitter, `w${i}`);
    }
    expect(wd.stalled()).toBe(false);
    wd.dispose();
  });

  it('gives the resumed request a full window after an early end (skip)', () => {
    const { emitter, wd } = setup();
    startWait(emitter, 'w', 60_000);
    vi.advanceTimersByTime(5_000);
    endWait(emitter, 'w');
    vi.advanceTimersByTime(999);
    expect(wd.stalled()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(wd.stalled()).toBe(true);
    wd.dispose();
  });

  it('bounds a wait whose end never arrives by its delay plus stallMs', () => {
    const { emitter, wd } = setup();
    startWait(emitter, 'w', 10_000);
    vi.advanceTimersByTime(10_999);
    expect(wd.stalled()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(wd.stalled()).toBe(true);
    wd.dispose();
  });

  it('keeps an expired wait as the time base instead of stalling at its end', () => {
    const { emitter, wd } = setup();
    startWait(emitter, 'w', 10_000);
    vi.advanceTimersByTime(10_500);
    // Re-armed after the wait expired without an end: the remaining window is
    // measured from the wait's end, not from the old ROUND_START.
    //
    // 日本語
    // 終了通知が来ないまま待ち時間を過ぎたら監視を再開します。
    // 残り時間は古い ROUND_START ではなく、待機が終わった時点から測ります。
    endWait(emitter, 'unknown');
    emitter.emit(AgentEventType.TOOL_CALL, {} as never);
    emitter.emit(AgentEventType.TOOL_RESULT, {} as never);
    vi.advanceTimersByTime(999);
    expect(wd.stalled()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(wd.stalled()).toBe(true);
    wd.dispose();
  });

  it('ignores repeated, unknown and late notifications', () => {
    const { emitter, wd } = setup();
    startWait(emitter, 'w', 5_000);
    vi.advanceTimersByTime(4_000);
    startWait(emitter, 'w', 5_000); // duplicate start does not renew（開始通知が重複しても、待ち時間を更新しません。）
    endWait(emitter, 'other'); // unknown end does not count as resume（対応する開始のない終了通知を、再開として数えません。）
    vi.advanceTimersByTime(1_000);
    endWait(emitter, 'w');
    endWait(emitter, 'w'); // duplicate end does not extend（終了通知が重複しても、監視時間を延長しません。）
    vi.advanceTimersByTime(500);
    startWait(emitter, 'w', 60_000); // restart of an ended wait does not renew（終了済みの待機を再度開始しても、待ち時間を更新しません。）
    vi.advanceTimersByTime(500);
    expect(wd.stalled()).toBe(true);
    wd.dispose();
  });

  it('keeps an overlapping wait active when the other one ends', () => {
    for (const first of ['a', 'b']) {
      const { emitter, wd } = setup();
      startWait(emitter, 'a', 10_000);
      startWait(emitter, 'b', 20_000);
      vi.advanceTimersByTime(2_000);
      endWait(emitter, first);
      vi.advanceTimersByTime(first === 'a' ? 17_999 : 7_999);
      expect(wd.stalled()).toBe(false);
      endWait(emitter, first === 'a' ? 'b' : 'a');
      vi.advanceTimersByTime(999);
      expect(wd.stalled()).toBe(false);
      vi.advanceTimersByTime(1);
      expect(wd.stalled()).toBe(true);
      wd.dispose();
    }
  });

  it('keeps tool suspension and still honors a wait after the last tool', () => {
    const { emitter, wd } = setup();
    emitter.emit(AgentEventType.TOOL_CALL, {} as never);
    emitter.emit(AgentEventType.TOOL_CALL, {} as never);
    startWait(emitter, 'w', 30_000);
    vi.advanceTimersByTime(10_000);
    emitter.emit(AgentEventType.TOOL_RESULT, {} as never);
    vi.advanceTimersByTime(5_000);
    expect(wd.stalled()).toBe(false); // one tool still in flight（まだ一つのツールが実行中です。）
    emitter.emit(AgentEventType.TOOL_RESULT, {} as never);
    vi.advanceTimersByTime(15_999);
    expect(wd.stalled()).toBe(false); // the wait is still active（待機は引き続き有効です。）
    vi.advanceTimersByTime(1);
    expect(wd.stalled()).toBe(true);
    wd.dispose();
  });

  it('arms on a wait that starts before any progress event', () => {
    const emitter = new AgentEventEmitter();
    const controller = new AbortController();
    const wd = attachStallWatchdog(emitter, controller, 1000);
    startWait(emitter, 'w', 5_000);
    vi.advanceTimersByTime(5_999);
    expect(wd.stalled()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(wd.stalled()).toBe(true);
    wd.dispose();
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'does not register an invalid delay %s',
    (delayMs) => {
      const { emitter, wd } = setup();
      startWait(emitter, 'w', delayMs);
      vi.advanceTimersByTime(1000);
      expect(wd.stalled()).toBe(true);
      wd.dispose();
    },
  );

  it('splits an over-long wait instead of overflowing setTimeout', () => {
    const { emitter, wd } = setup();
    const delayMs = 3 * 2 ** 31;
    startWait(emitter, 'w', delayMs);
    vi.advanceTimersByTime(2 ** 31);
    expect(wd.stalled()).toBe(false);
    vi.advanceTimersByTime(delayMs - 2 ** 31 + 999);
    expect(wd.stalled()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(wd.stalled()).toBe(true);
    wd.dispose();
  });

  it('detaches its listeners and timer on dispose', () => {
    const { emitter, controller, wd } = setup();
    startWait(emitter, 'w', 5_000);
    wd.dispose();
    expect(emitter.rawListeners(AgentEventType.RETRY_WAIT)).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(controller.signal.aborted).toBe(false);
  });
});

describe('runStallResilient with retry waits', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const waitThenFinish = (
    signal: AbortSignal,
    emitter: AgentEventEmitter,
    delayMs: number,
  ) =>
    new Promise<void>((resolve, reject) => {
      emitter.emit(AgentEventType.ROUND_START, {} as never);
      emitter.emit(AgentEventType.RETRY_WAIT, {
        subagentId: 'a',
        round: 1,
        promptId: 'p',
        timestamp: 0,
        phase: 'start',
        waitId: 'w',
        delayMs,
      });
      const t = setTimeout(() => {
        emitter.emit(AgentEventType.RETRY_WAIT, {
          subagentId: 'a',
          round: 1,
          promptId: 'p',
          timestamp: 0,
          phase: 'end',
          waitId: 'w',
        });
        resolve();
      }, delayMs);
      signal.addEventListener('abort', () => {
        clearTimeout(t);
        reject(new Error('did not complete (terminate mode: CANCELLED).'));
      });
    });

  it('keeps a legitimate wait on the same dispatch attempt', async () => {
    let calls = 0;
    const p = runStallResilient(
      async (signal, emitter) => {
        calls += 1;
        await waitThenFinish(signal, emitter, 2_000);
        return 'ok';
      },
      { stallMs: 500 },
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(p).resolves.toBe('ok');
    expect(calls).toBe(1);
  });

  it('still retries a request that hangs after its wait', async () => {
    let calls = 0;
    const p = runStallResilient(
      async (signal, emitter) => {
        calls += 1;
        if (calls === 1) {
          await waitThenFinish(signal, emitter, 2_000);
          // The resumed request never answers.
          //
          // 日本語
          // 再開したリクエストは応答しません。
          await new Promise((_, reject) =>
            signal.addEventListener('abort', () =>
              reject(
                new Error('did not complete (terminate mode: CANCELLED).'),
              ),
            ),
          );
        }
        return 'ok';
      },
      { stallMs: 500 },
    );
    await vi.advanceTimersByTimeAsync(2_499);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toBe('ok');
    expect(calls).toBe(2);
  });

  it('ignores a late wait from a finished attempt', async () => {
    const emitters: AgentEventEmitter[] = [];
    let calls = 0;
    const p = runStallResilient(
      async (signal, emitter) => {
        calls += 1;
        emitters.push(emitter);
        emitter.emit(AgentEventType.ROUND_START, {} as never);
        if (calls === 1) {
          await new Promise((_, reject) =>
            signal.addEventListener('abort', () =>
              reject(
                new Error('did not complete (terminate mode: CANCELLED).'),
              ),
            ),
          );
        }
        await new Promise((_, reject) =>
          signal.addEventListener('abort', () =>
            reject(new Error('did not complete (terminate mode: CANCELLED).')),
          ),
        );
        return 'unreachable';
      },
      { stallMs: 500 },
    );
    const settled = p.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(2);
    // The stale attempt's emitter has no watchdog left to shield.
    //
    // 日本語
    // 古い試行のエミッターには、一時停止の対象となる監視がもう残っていません。
    emitters[0]!.emit(AgentEventType.RETRY_WAIT, {
      subagentId: 'a',
      round: 1,
      promptId: 'p',
      timestamp: 0,
      phase: 'start',
      waitId: 'late',
      delayMs: 60_000,
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(3);
    await vi.advanceTimersByTimeAsync(500);
    expect(isWorkflowAgentFailedError(await settled)).toBe(true);
  });
});

describe('runStallResilient', () => {
  it('returns the result on success (no stall, no retry)', async () => {
    let calls = 0;
    const result = await runStallResilient(
      async () => {
        calls += 1;
        return 'ok';
      },
      { stallMs: 1000 },
    );
    expect(result).toBe('ok');
    expect(calls).toBe(1);
  });

  it('retries on stall up to MAX_STALL_ATTEMPTS then abandons', async () => {
    let calls = 0;
    // Each attempt stalls immediately: the attemptFn waits for the watchdog
    // to abort its signal, then throws the "did not complete" terminal.
    //
    // 日本語
    // 各試行はすぐに停滞します。attemptFn は監視がシグナルを中断するまで待ち、
    // その後「did not complete」の終了エラーを投げます。
    const attemptFn = async (
      signal: AbortSignal,
      emitter: AgentEventEmitter,
    ): Promise<string> => {
      calls += 1;
      // Emit ROUND_START so the watchdog arms — in a real dispatch that fires
      // before the request reaches the wire, so the time-to-first-token window
      // IS watched — then go silent → it trips.
      //
      // 日本語
      // ROUND_START を送って監視を開始します。実際の実行でも、
      // リクエストを送る前に発生するので、最初のトークンを待つ間も監視します。
      // その後イベントを送らず、停滞を検知させます。
      emitter.emit(AgentEventType.ROUND_START, {} as never);
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      throw new Error(
        'Workflow subagent did not complete (terminate mode: CANCELLED).',
      );
    };
    // Use a tiny stallMs with real timers so the watchdog fires fast.
    //
    // 日本語
    // 実際のタイマーで非常に短い stallMs を使い、監視をすぐに作動させます。
    let caught: unknown;
    try {
      await runStallResilient(attemptFn, { stallMs: 5, label: 'slow' });
    } catch (e) {
      caught = e;
    }
    expect(calls).toBe(MAX_STALL_ATTEMPTS);
    expect(isWorkflowAgentFailedError(caught)).toBe(true);
    expect((caught as WorkflowAgentFailedError).kind).toBe('stalled');
    expect(String(caught)).toMatch(/stalled on all 3 attempts/);
  });

  it('retries on stall then SUCCEEDS on a later attempt', async () => {
    let calls = 0;
    const attemptFn = async (
      signal: AbortSignal,
      emitter: AgentEventEmitter,
    ): Promise<string> => {
      calls += 1;
      if (calls < 2) {
        // First attempt stalls: emit ROUND_START to arm the watchdog — in a
        // real dispatch that fires before the request reaches the wire — then
        // go silent until it aborts.
        //
        // 日本語
        // 一回目の試行は停滞します。ROUND_START を出して監視を開始します。
        // 実際の実行ではリクエストを送る前に発生します。
        // その後は中断されるまでイベントを送らずに待ちます。
        emitter.emit(AgentEventType.ROUND_START, {} as never);
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        throw new Error('did not complete (terminate mode: CANCELLED).');
      }
      return 'recovered';
    };
    const result = await runStallResilient(attemptFn, { stallMs: 5 });
    expect(result).toBe('recovered');
    expect(calls).toBe(2);
  });

  it('does NOT retry a non-stall failure (propagates immediately)', async () => {
    let calls = 0;
    const attemptFn = async (): Promise<string> => {
      calls += 1;
      throw new Error(
        'Workflow subagent did not complete (terminate mode: MAX_TURNS).',
      );
    };
    let caught: unknown;
    try {
      await runStallResilient(attemptFn, { stallMs: 1000 });
    } catch (e) {
      caught = e;
    }
    expect(calls).toBe(1);
    expect(String(caught)).toMatch(/MAX_TURNS/);
  });

  it('does NOT retry on parent abort (propagates)', async () => {
    const parent = new AbortController();
    let calls = 0;
    const attemptFn = async (signal: AbortSignal): Promise<string> => {
      calls += 1;
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      throw new Error('did not complete (terminate mode: CANCELLED).');
    };
    const p = runStallResilient(attemptFn, {
      stallMs: 100_000, // watchdog won't fire（監視は作動しません。）
      signal: parent.signal,
    });
    parent.abort('user-cancel');
    let caught: unknown;
    try {
      await p;
    } catch (e) {
      caught = e;
    }
    expect(calls).toBe(1); // no retry on parent abort（親が中断した場合は再試行しません。）
    expect(String(caught)).toMatch(/CANCELLED/);
  });

  it('parent abort propagates to the per-attempt signal', async () => {
    const parent = new AbortController();
    let capturedSignal: AbortSignal | undefined;
    const attemptFn = async (signal: AbortSignal): Promise<string> => {
      capturedSignal = signal;
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return 'aborted-and-returned';
    };
    const p = runStallResilient(attemptFn, {
      stallMs: 100_000,
      signal: parent.signal,
    });
    // Let the attempt start + register its listener.
    //
    // 日本語
    // 試行が始まり、リスナーが登録されるまで待ちます。
    await Promise.resolve();
    expect(capturedSignal!.aborted).toBe(false);
    parent.abort('user-cancel');
    expect(capturedSignal!.aborted).toBe(true);
    await p;
  });

  it('stallMs=0 runs a single raw attempt with the parent signal', async () => {
    const parent = new AbortController();
    let capturedSignal: AbortSignal | undefined;
    let calls = 0;
    await runStallResilient(
      async (signal) => {
        calls += 1;
        capturedSignal = signal;
        return 'ok';
      },
      { stallMs: 0, signal: parent.signal },
    );
    expect(calls).toBe(1);
    // With the watchdog disabled, the parent signal is threaded straight
    // through (same object).
    //
    // 日本語
    // 監視を無効にすると、親のシグナルをそのまま渡します。
    // 同一のオブジェクトです。
    expect(capturedSignal).toBe(parent.signal);
  });
});
