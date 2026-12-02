/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: message-display-dispatcher.ts の MessageDisplayDispatcher の単体テスト。
// このクラスはモデル応答のストリーミング中に、MessageDisplay フック（ユーザー定義の外部コマンド等）へ
// 累積テキストを MessageBus 経由（HOOK_EXECUTION_REQUEST）で配送する。client.ts で生成・使用される。
// 検証している主な性質:
//   1. 途中フラッシュは同時に 1 件だけ実行し、実行中に来た分は最新の 1 件に合流（coalesce）する
//   2. finish() は is_final ペイロードを、古い途中配送の完了を待たずに即座に送る
//   3. finish() の待機は MESSAGE_DISPLAY_DRAIN_TIMEOUT_MS で打ち切り、警告を出す（配送自体は裏で続く）
//   4. 中断シグナル（AbortSignal）で is_final を抑止する、finish() は冪等、失敗はログのみで例外にしない
// MessageBus は request() の解決をテスト側で制御できるスタブに差し替えている。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  MessageDisplayDispatcher,
  MESSAGE_DISPLAY_DRAIN_TIMEOUT_MS,
} from './message-display-dispatcher.js';
import { MESSAGE_DISPLAY_DEBOUNCE_MS } from './message-display-buffer.js';
import { runWithHookExecutionOwner } from '../hooks/hook-execution-context.js';
import type { MessageBus } from '../confirmation-bus/message-bus.js';

// 【補足】スタブの MessageBus.request() が受け取ったフック入力（message.input）の形。
interface SentPayload {
  message_id: string;
  displayed_text: string;
  is_final: boolean;
}

/**
 * A MessageBus stub whose `request` resolves only when the test releases it,
 * so tests can hold a hook execution "in flight" while more flushes arrive.
 *
 * 日本語
 * `request` がテスト側で解放（release）したときにだけ解決される MessageBus のスタブ。
 * これによりテストは、追加のフラッシュが届く間もフック実行を「実行中（in flight）」のまま保持できる。
 * 【補足】戻り値の bus は `as unknown as MessageBus` で型を強制している（request だけを持つ部分的な
 * オブジェクトを本物の型として扱うため。Java の無検査キャストに近い）。
 */
function createControlledBus() {
  const sent: SentPayload[] = [];
  // Index-aligned with `sent`; entries are cleared (not removed) once
  // settled so positions stay stable.
  // `sent` とインデックスが揃っている。完了したエントリは削除せず undefined にするので、位置は変わらない。
  const releases: Array<(() => void) | undefined> = [];
  const request = vi.fn(
    (message: { input: SentPayload }) =>
      new Promise((resolve) => {
        sent.push(message.input);
        releases.push(() => resolve({}));
      }),
  );
  return {
    bus: { request } as unknown as MessageBus,
    request,
    sent,
    /**
     * Settle one unresolved request: the oldest by default, or the request
     * at `index` (position in `sent`) — so a test can settle the final
     * delivery while an older mid-stream one is still held in flight.
     *
     * 日本語
     * 未解決のリクエストを 1 つ完了させる。既定では最も古いもの、`index`（`sent` 内の位置）を
     * 指定すればそのリクエスト。これにより、古い途中配送を実行中のまま保持しつつ、
     * 最終配送だけを完了させるテストが書ける。
     */
    release: async (index?: number) => {
      const i = index ?? releases.findIndex((r) => r !== undefined);
      if (i >= 0) {
        releases[i]?.();
        releases[i] = undefined;
      }
      // Let the dispatcher's .then/.finally continuations run.
      // ディスパッチャーの .then/.finally の継続処理を実行させる。
      // 【補足】`await Promise.resolve()` を複数回挟むのは、マイクロタスクキューを数段進めて
      // Promise チェーン（then → catch → finally → pump()）を最後まで流すため。
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

// 【補足】テスト用のディスパッチャー生成ヘルパー。生成時刻 nowMs を 0 に固定するので、
// addChunk() に渡す時刻（PAST_DEBOUNCE など）だけでデバウンスの経過を制御できる。
function createDispatcher(
  bus: MessageBus,
  opts: { signal?: AbortSignal; warn?: (message: string) => void } = {},
) {
  return new MessageDisplayDispatcher(
    bus,
    opts.signal ?? new AbortController().signal,
    opts.warn ?? (() => {}),
    0,
  );
}

// 【補足】デバウンス間隔をちょうど超える時刻。これを addChunk() に渡すと途中フラッシュが発生する。
const PAST_DEBOUNCE = MESSAGE_DISPLAY_DEBOUNCE_MS + 1;

describe('MessageDisplayDispatcher', () => {
  // Centralized here instead of per-test: every test that spies on
  // console.warn (and the handful that also fake timers) needs the same
  // restore, so a shared afterEach removes the repeated try/finally
  // boilerplate. Restoring on tests that never touched these is a no-op.
  // テストごとではなくここに集約している: console.warn をスパイするすべてのテスト（と、
  // タイマーも偽装する数件）は同じ後始末を必要とするので、共通の afterEach にすることで
  // 繰り返しの try/finally の定型コードをなくしている。これらに触れないテストでの復元は何もしない。
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleWarnSpy.mockRestore();
    vi.useRealTimers();
  });

  // 【補足】コンストラクタで受け取ったフック実行のオーナー（owner: runtime/session/agent の識別子）が、
  // 別エージェント B のコンテキスト（runWithHookExecutionOwner）で finish() されても全リクエストに
  // そのまま付くこと、かつフック入力（input）側には漏れないことを確認する。サブエージェント並行時の
  // フック帰属の取り違え防止。
  it('keeps its captured owner while queued delivery resumes under another agent', async () => {
    const owner = { runtimeId: 'runtime', sessionId: 'session', agentId: 'A' };
    const { bus, request, release } = createControlledBus();
    const dispatcher = new MessageDisplayDispatcher(
      bus,
      new AbortController().signal,
      () => {},
      0,
      owner,
    );
    dispatcher.addChunk('first', PAST_DEBOUNCE);
    dispatcher.addChunk('second', PAST_DEBOUNCE * 2);
    const finished = runWithHookExecutionOwner({ ...owner, agentId: 'B' }, () =>
      dispatcher.finish(),
    );
    await release();
    await release();
    await finished;
    expect(request.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const [message] of request.mock.calls) {
      expect(message).toHaveProperty('owner', owner);
      expect(message.input).not.toHaveProperty('owner');
    }
  });

  it('delivers a due mid-stream flush and then the final flush, sharing one message_id', async () => {
    const { bus, sent, release } = createControlledBus();
    const dispatcher = createDispatcher(bus);

    dispatcher.addChunk('Hello, ', PAST_DEBOUNCE);
    await release();
    const finished = dispatcher.finish();
    await release();
    await finished;

    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      displayed_text: 'Hello, ',
      is_final: false,
    });
    expect(sent[1]).toMatchObject({
      displayed_text: 'Hello, ',
      is_final: true,
    });
    expect(sent[1].message_id).toBe(sent[0].message_id);
    expect(sent[0].message_id).toBe(dispatcher.messageId);
  });

  it('coalesces flushes that arrive while a hook is in flight, keeping only the newest', async () => {
    const { bus, sent, release } = createControlledBus();
    const dispatcher = createDispatcher(bus);

    // First due flush goes out and is held in flight.
    // 最初の期限到来フラッシュが送信され、実行中のまま保持される。
    dispatcher.addChunk('one ', PAST_DEBOUNCE);
    expect(sent).toHaveLength(1);

    // Three more due flushes arrive while it's still running: each should
    // overwrite the single pending slot, not queue up behind one another.
    // それが実行中のうちにさらに 3 つの期限到来フラッシュが届く: それぞれが単一の保留スロットを
    // 上書きするべきで、順番に後ろへ並ぶ（キューイングする）べきではない。
    dispatcher.addChunk('two ', 2 * PAST_DEBOUNCE);
    dispatcher.addChunk('three ', 3 * PAST_DEBOUNCE);
    dispatcher.addChunk('four', 4 * PAST_DEBOUNCE);
    expect(sent).toHaveLength(1);

    await release(); // first request settles -> pending (newest only) goes out （最初のリクエストが完了 → 保留中の最新 1 件だけが送られる）
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      displayed_text: 'one two three four',
      is_final: false,
    });

    await release();
    const finished = dispatcher.finish();
    await release();
    await finished;

    // Intermediate texts "one two " and "one two three " were superseded and
    // never delivered — lossless, since displayed_text is cumulative.
    // 中間のテキスト "one two " と "one two three " は置き換えられて配送されなかった。
    // displayed_text は累積なので、情報は失われない。
    expect(sent).toHaveLength(3);
    expect(sent[2]).toMatchObject({
      displayed_text: 'one two three four',
      is_final: true,
    });
  });

  it('lets the final flush supersede a pending mid-stream payload, keeping is_final', async () => {
    const { bus, sent, release } = createControlledBus();
    const dispatcher = createDispatcher(bus);

    dispatcher.addChunk('partial ', PAST_DEBOUNCE); // in flight （実行中のまま）
    dispatcher.addChunk('more ', 2 * PAST_DEBOUNCE); // pending （保留中のまま）
    const finished = dispatcher.finish(); // drops pending, dispatches is_final （保留を捨てて is_final を送る）
    await release();
    await release();
    await finished;

    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      displayed_text: 'partial more ',
      is_final: true,
    });
  });

  it('finish() resolves only once the final payload has been delivered', async () => {
    const { bus, sent, release } = createControlledBus();
    const dispatcher = createDispatcher(bus);

    dispatcher.addChunk('text', PAST_DEBOUNCE); // in flight （実行中のまま）
    let finishResolved = false;
    const finished = dispatcher.finish().then(() => {
      finishResolved = true;
    });
    expect(sent).toHaveLength(2); // final dispatched alongside the mid-stream one （最終ペイロードは途中配送と並行して送られる）

    await Promise.resolve();
    await Promise.resolve();
    expect(finishResolved).toBe(false); // final delivery still in flight （最終配送はまだ実行中）

    await release(); // mid-stream delivered; final still in flight （途中配送は完了、最終はまだ実行中）
    expect(finishResolved).toBe(false);

    await release(); // final delivered （最終配送が完了）
    await finished;
    expect(finishResolved).toBe(true);
  });

  it('finish() is idempotent — a second call neither re-fires is_final nor hangs', async () => {
    const { bus, sent, release } = createControlledBus();
    const dispatcher = createDispatcher(bus);

    dispatcher.addChunk('text', 0); // within debounce window: no mid-stream flush （デバウンス間隔内なので途中フラッシュなし）
    const first = dispatcher.finish();
    await release();
    await first;
    await dispatcher.finish();

    const finals = sent.filter((payload) => payload.is_final);
    expect(finals).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ displayed_text: 'text', is_final: true });
  });

  // 【補足】テキストが一度も来なかった（ツール呼び出しだけの応答など）場合、空の is_final を
  // 送ってフックを無駄に起動しないことの確認。
  it('fires nothing on finish() when no text ever streamed', async () => {
    const { bus, request } = createControlledBus();
    const dispatcher = createDispatcher(bus);

    await dispatcher.finish();

    expect(request).not.toHaveBeenCalled();
  });

  it('suppresses the final flush and does not wait on in-flight delivery when aborted', async () => {
    const { bus, sent } = createControlledBus();
    const controller = new AbortController();
    const dispatcher = createDispatcher(bus, { signal: controller.signal });

    dispatcher.addChunk('text', PAST_DEBOUNCE); // in flight, never released （実行中のまま、解放しない）
    controller.abort();

    // Resolves immediately despite the unsettled in-flight request.
    // 未完了の実行中リクエストがあっても、即座に解決する。
    await dispatcher.finish();

    expect(sent).toHaveLength(1);
    expect(sent.filter((payload) => payload.is_final)).toHaveLength(0);
  });

  it('logs a failed delivery with the message_id and still delivers the final flush', async () => {
    const warn = vi.fn();
    const sent: SentPayload[] = [];
    const request = vi.fn((message: { input: SentPayload }) => {
      sent.push(message.input);
      return message.input.is_final
        ? Promise.resolve({})
        : Promise.reject(new Error('hook process failed'));
    });
    const dispatcher = createDispatcher({ request } as unknown as MessageBus, {
      warn,
    });

    dispatcher.addChunk('text', PAST_DEBOUNCE); // this delivery fails （この配送は失敗する）
    // Let the failure settle while the message is still streaming — a
    // failure noticed only after finish() dispatched the final payload is
    // deliberately suppressed as superseded (see the next test).
    // メッセージがまだストリーミング中のうちに失敗を確定させる。finish() が最終ペイロードを
    // 送った後で初めて気づいた失敗は、置き換え済みとして意図的に抑止される（次のテストを参照）。
    await Promise.resolve();
    await Promise.resolve();
    await dispatcher.finish();

    expect(warn).toHaveBeenCalledWith(
      `MessageDisplay hook failed [${dispatcher.messageId}]: Error: hook process failed`,
    );
    // The injected sink is typically the gated debug-file logger, so the
    // dispatcher itself mirrors every warning to the console — a broken
    // delivery must be visible by default, on every surface.
    // 注入される出力先は通常ゲート付きのデバッグファイルロガーなので、ディスパッチャー自身が
    // すべての警告をコンソールにも複製する。配送の失敗は、どの画面でも既定で見えなければならない。
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      `MessageDisplay hook failed [${dispatcher.messageId}]: Error: hook process failed`,
    );
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ displayed_text: 'text', is_final: true });
  });

  it('does not warn when a superseded mid-stream delivery fails after the final was dispatched', async () => {
    const warn = vi.fn();
    const sent: SentPayload[] = [];
    let rejectMidStream!: (err: Error) => void;
    const request = vi.fn((message: { input: SentPayload }) => {
      sent.push(message.input);
      return message.input.is_final
        ? Promise.resolve({})
        : new Promise((_resolve, reject) => {
            rejectMidStream = reject;
          });
    });
    const dispatcher = createDispatcher({ request } as unknown as MessageBus, {
      warn,
    });

    dispatcher.addChunk('text', PAST_DEBOUNCE); // in flight, held （実行中のまま保持）
    await dispatcher.finish(); // final dispatched alongside, settles fine （最終は並行して送られ、正常に完了する）

    // The stale delivery's outcome no longer matters — the final payload
    // superseded it and was delivered. A late failure (e.g. the bus
    // request's own timeout) must not alarm anyone about a turn that
    // actually completed correctly.
    // 古い配送の結果はもはや重要ではない — 最終ペイロードがそれを置き換えて配送済みである。
    // 遅れて来た失敗（例: バスのリクエスト自体のタイムアウト）で、実際には正しく完了したターンに
    // ついて誰かを不安にさせてはならない。
    rejectMidStream(new Error('request timed out'));
    await Promise.resolve();
    await Promise.resolve();

    expect(warn).not.toHaveBeenCalled();
    expect(consoleWarnSpy).not.toHaveBeenCalled();
  });

  it('resolves the drain via the delivery settling just before the timeout, without warning', async () => {
    // 【補足】vi.useFakeTimers() で setTimeout を偽装し、advanceTimersByTimeAsync で時間を
    // 任意に進めて、ドレイン（drain）のタイムアウト境界を決定的に検証する。
    vi.useFakeTimers();
    const warn = vi.fn();
    const { bus, release } = createControlledBus();
    const dispatcher = createDispatcher(bus, { warn });

    dispatcher.addChunk('text', PAST_DEBOUNCE); // in flight, held （実行中のまま保持）
    let finishResolved = false;
    const finished = dispatcher.finish().then(() => {
      finishResolved = true;
    });

    await vi.advanceTimersByTimeAsync(MESSAGE_DISPLAY_DRAIN_TIMEOUT_MS - 1);
    expect(finishResolved).toBe(false);

    // Settle the final delivery (index 1: dispatched alongside the stale
    // mid-stream one) one tick before the drain timer would fire — the
    // drain must resolve via delivery.finally clearing the timer, not via
    // the timeout warning path.
    // ドレインのタイマーが発火する 1 tick 前に、最終配送（インデックス 1: 古い途中配送と並行して
    // 送られたもの）を完了させる。ドレインは、タイムアウト警告の経路ではなく、
    // delivery.finally がタイマーを解除する経路で解決されなければならない。
    await release(1);
    await finished;

    expect(finishResolved).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(consoleWarnSpy).not.toHaveBeenCalled();
  });

  it('does not shorten an already-started drain wait when the signal aborts afterward', async () => {
    // drainWithTimeout() has no abort check of its own — once finish() has
    // captured `finalDelivery` and started the drain, an abort arriving
    // later does not cut the wait short; only an abort present when
    // finish() itself runs affects dispatch (see the "suppresses the final
    // flush ... when aborted" test above).
    // drainWithTimeout() 自体は中断チェックを持たない — finish() が `finalDelivery` を捕捉して
    // ドレインを開始した後に中断が来ても、待機は短縮されない。配送に影響するのは finish() 実行時点で
    // 既に中断されている場合だけ（上の "suppresses the final flush ... when aborted" テストを参照）。
    vi.useFakeTimers();
    const controller = new AbortController();
    const { bus } = createControlledBus();
    const dispatcher = createDispatcher(bus, { signal: controller.signal });

    dispatcher.addChunk('text', PAST_DEBOUNCE); // in flight, never released （実行中のまま、解放しない）
    let finishResolved = false;
    const finished = dispatcher.finish().then(() => {
      finishResolved = true;
    });

    controller.abort();
    await vi.advanceTimersByTimeAsync(MESSAGE_DISPLAY_DRAIN_TIMEOUT_MS - 1);
    expect(finishResolved).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await finished;
    expect(finishResolved).toBe(true);
  });

  it('does not suppress a mid-stream flush from addChunk called after abort but before finish()', async () => {
    // Neither addChunk nor dispatch() consult the abort signal — only
    // finish()'s is_final dispatch does. Callers rely on their own
    // streaming loop's abort check before calling addChunk (see Session.ts's
    // `if (signal.aborted) return` guards); the dispatcher in isolation
    // still fires a due mid-stream flush after the signal has aborted.
    // addChunk も dispatch() も中断シグナルを参照しない — 参照するのは finish() の is_final 送信だけ。
    // 呼び出し側は addChunk の前に自前のストリーミングループで中断をチェックすることに頼っている
    // （Session.ts の `if (signal.aborted) return` ガードを参照）。ディスパッチャー単体では、
    // シグナルが中断された後でも期限到来の途中フラッシュを送る。
    const controller = new AbortController();
    const { bus, sent, release } = createControlledBus();
    const dispatcher = createDispatcher(bus, { signal: controller.signal });

    controller.abort();
    dispatcher.addChunk('text', PAST_DEBOUNCE);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ displayed_text: 'text', is_final: false });

    await release();
    await dispatcher.finish();

    // finish() itself still suppresses is_final once aborted.
    // 中断後は、finish() 自体は依然として is_final を抑止する。
    expect(sent.filter((payload) => payload.is_final)).toHaveLength(0);
  });

  it('shares one drain budget across concurrent finish() calls', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const { bus } = createControlledBus();
    const dispatcher = createDispatcher(bus, { warn });

    dispatcher.addChunk('text', PAST_DEBOUNCE); // in flight, never released （実行中のまま、解放しない）
    const first = dispatcher.finish();
    const second = dispatcher.finish(); // concurrent, not sequential （逐次ではなく同時に呼ぶ）

    await vi.advanceTimersByTimeAsync(MESSAGE_DISPLAY_DRAIN_TIMEOUT_MS);
    await first;
    await second;

    // Both calls shared ONE timer and produced ONE warning — a concurrent
    // second call must not open a second timeout window of its own.
    // 両方の呼び出しは 1 つのタイマーを共有し、警告も 1 回だけ — 同時に来た 2 回目の呼び出しが
    // 独自の 2 つ目のタイムアウト窓を開いてはならない。
    // 【補足】実装では `this.drain ??= new Promise(...)` で drain Promise を 1 度だけ作り共有している。
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('gives up waiting on drain after the timeout and warns, while delivery keeps running in the background', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const { bus, sent, release } = createControlledBus();
    const dispatcher = createDispatcher(bus, { warn });

    dispatcher.addChunk('text', PAST_DEBOUNCE); // in flight, never released （実行中のまま、解放しない）
    let finishResolved = false;
    const finished = dispatcher.finish().then(() => {
      finishResolved = true;
    });

    // The final payload was dispatched immediately, alongside the stale
    // mid-stream delivery — the timeout bounds waiting for the hook to
    // finish executing, not whether it receives is_final.
    // 最終ペイロードは古い途中配送と並行して即座に送られた — タイムアウトが制限するのは
    // フックの実行完了を待つ時間であって、フックが is_final を受け取るかどうかではない。
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ displayed_text: 'text', is_final: true });

    await vi.advanceTimersByTimeAsync(MESSAGE_DISPLAY_DRAIN_TIMEOUT_MS - 1);
    expect(finishResolved).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await finished;

    expect(finishResolved).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `MessageDisplay hook [${dispatcher.messageId}] still running after ${MESSAGE_DISPLAY_DRAIN_TIMEOUT_MS}ms`,
      ),
    );

    // finish() stopped waiting, but both deliveries are still running in
    // the background and settle normally once released.
    // finish() は待つのをやめたが、両方の配送はバックグラウンドで実行中のままで、
    // 解放されれば通常どおり完了する。
    await release();
    await release();
    expect(sent).toHaveLength(2);

    // The drain-timeout warning also reaches the console: the injected
    // sink is typically the gated debug-file logger, and this is the
    // moment a documented guarantee is being relaxed.
    // ドレインのタイムアウト警告もコンソールに届く: 注入される出力先は通常ゲート付きの
    // デバッグファイルロガーであり、かつこれは文書化された保証が緩められる瞬間だからである。
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        `MessageDisplay hook [${dispatcher.messageId}] still running after ${MESSAGE_DISPLAY_DRAIN_TIMEOUT_MS}ms`,
      ),
    );
  });

  it('dispatches is_final immediately alongside a stale in-flight mid-stream delivery instead of queueing behind it', async () => {
    const { bus, sent } = createControlledBus();
    const dispatcher = createDispatcher(bus);

    dispatcher.addChunk('The quick', PAST_DEBOUNCE); // in flight, held （実行中のまま保持）
    dispatcher.addChunk(' brown fox', 2 * PAST_DEBOUNCE); // pending, superseded （保留中、後で置き換えられる）
    // 【補足】`void` は戻り値の Promise を意図的に待たないことを示す（未処理 Promise の lint 警告回避）。
    void dispatcher.finish();

    // The final payload must not wait for the stale in-flight delivery to
    // settle: it strictly supersedes it (cumulative text), and queueing
    // behind it is what dropped is_final in short-lived processes.
    // 最終ペイロードは、古い実行中の配送の完了を待ってはならない: 累積テキストなので最終が
    // 厳密に上位互換であり、その後ろに並ばせていたことが、短命なプロセスで is_final が
    // 失われる原因だった。
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      displayed_text: 'The quick brown fox',
      is_final: true,
    });
  });

  it('finish() resolves once the final delivery settles, even while a superseded mid-stream delivery is still running', async () => {
    const warn = vi.fn();
    const { bus, sent, release } = createControlledBus();
    const dispatcher = createDispatcher(bus, { warn });

    dispatcher.addChunk('stale', PAST_DEBOUNCE); // in flight, never released （実行中のまま、解放しない）
    const finished = dispatcher.finish();

    expect(sent).toHaveLength(2); // final dispatched alongside the stale one （最終は古い配送と並行して送られる）
    await release(1); // settle ONLY the final delivery （最終配送だけを完了させる）
    await finished; // must not wait on the stale delivery (or the timeout) （古い配送やタイムアウトを待ってはならない）

    expect(warn).not.toHaveBeenCalled();
  });

  it('does not restart the drain budget when finish() is called again while delivery is still in flight', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const { bus } = createControlledBus();
    const dispatcher = createDispatcher(bus, { warn });

    dispatcher.addChunk('text', PAST_DEBOUNCE); // in flight, never released （実行中のまま、解放しない）
    const first = dispatcher.finish();
    await vi.advanceTimersByTimeAsync(MESSAGE_DISPLAY_DRAIN_TIMEOUT_MS);
    await first; // budget spent, one warning （待ち時間の予算を使い切り、警告は 1 回）

    // The client.ts sequence: an explicit finish() before the Stop hook,
    // then a second from the outer finally. The second call must not buy
    // the hung delivery another full timeout — the ceiling is the
    // constant, not a multiple of it.
    // client.ts の流れ: Stop フックの前に明示的に finish() を呼び、さらに外側の finally から
    // 2 回目を呼ぶ。2 回目の呼び出しで、ハングした配送に再度タイムアウト全体分の猶予を与えては
    // ならない — 上限はこの定数であり、その倍数ではない。
    let secondResolved = false;
    const second = dispatcher.finish().then(() => {
      secondResolved = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(secondResolved).toBe(true);
    await second;
    expect(warn).toHaveBeenCalledTimes(1);
  });

  // 【補足】finish() 後に届いた遅延チャンクは finished フラグで無視され、追加送信されないことの確認。
  it('ignores chunks that arrive after finish()', async () => {
    const { bus, sent, release } = createControlledBus();
    const dispatcher = createDispatcher(bus);

    dispatcher.addChunk('text', 0);
    const finished = dispatcher.finish();
    dispatcher.addChunk('late', 10 * PAST_DEBOUNCE);
    await release();
    await finished;

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ displayed_text: 'text', is_final: true });
  });
});
