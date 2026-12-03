/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { getEventListeners, getMaxListeners } from 'node:events';
import {
  combineAbortSignals,
  createAbortController,
  createChildAbortController,
} from './abortController.js';

// 【補足】このファイルの役割: abortController.ts の 3 つのユーティリティ
// （createAbortController / createChildAbortController / combineAbortSignals）の単体テスト。
// AbortController は「キャンセル要求」を伝える Web 標準 API（Java の Future.cancel や割り込みフラグに近い）。
// 本番コードではエージェント実行（packages/core/src/agents/runtime/agent-core.ts など）の
// 中断伝播に使われるため、特に次の点を重点的に検証している:
// 1. 親→子への中断伝播と、その逆方向には伝播しないこと
// 2. 長寿命の親シグナルに「死んだリスナー」が溜まらないこと（メモリリーク防止）
// 3. タイムアウトや途中中断の各経路で、リスナーとタイマーが確実に後片付けされること
// node:events の getEventListeners() で、シグナルに登録されたリスナー数を直接数えて確認している。

// 【補足】Node.js は既定でリスナー 10 個超で MaxListenersExceededWarning を出すため、
// 上限（maxListeners）が引き上げられているかを getMaxListeners() で確認する。
describe('createAbortController', () => {
  it('sets a default max-listener cap of 50 on the signal', () => {
    const controller = createAbortController();
    expect(getMaxListeners(controller.signal)).toBe(50);
  });

  it('honors a custom max-listener cap', () => {
    const controller = createAbortController(200);
    expect(getMaxListeners(controller.signal)).toBe(200);
  });

  it('produces a working, abortable controller', () => {
    const controller = createAbortController();
    expect(controller.signal.aborted).toBe(false);
    controller.abort('done');
    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBe('done');
  });
});

// 【補足】子コントローラー: 親の中断は子に伝わるが、子の中断は親に伝わらない（一方向）。
// 例: セッション全体（親）を止めればツール実行（子）も止まるが、ツール 1 つを止めてもセッションは続く。
describe('createChildAbortController', () => {
  it('aborts when the parent aborts and propagates the reason', () => {
    const parent = createAbortController();
    const child = createChildAbortController(parent);
    parent.abort('parent-reason');
    expect(child.signal.aborted).toBe(true);
    expect(child.signal.reason).toBe('parent-reason');
  });

  it('does not abort the parent when the child aborts', () => {
    const parent = createAbortController();
    const child = createChildAbortController(parent);
    child.abort('child-reason');
    expect(child.signal.aborted).toBe(true);
    expect(parent.signal.aborted).toBe(false);
  });

  it('aborts synchronously when the parent is already aborted (fast path)', () => {
    const parent = createAbortController();
    parent.abort('pre-aborted');
    const child = createChildAbortController(parent);
    expect(child.signal.aborted).toBe(true);
    expect(child.signal.reason).toBe('pre-aborted');
    // No listener should have been registered on the parent in the fast path.
    // 高速経路（fast path: 親が既に中断済み）では、親にリスナーを登録しないはず。
    expect(getEventListeners(parent.signal, 'abort').length).toBe(0);
  });

  // 【補足】「逆方向クリーンアップ」: 子が自分で中断したとき、親に登録していたリスナーを自分で外す。
  // これがないと、長寿命の親に子の数だけリスナーが残り続けてしまう。
  it('removes its parent listener once the child has aborted (reverse cleanup)', () => {
    const parent = createAbortController();
    const child = createChildAbortController(parent);
    expect(getEventListeners(parent.signal, 'abort').length).toBe(1);
    child.abort();
    expect(getEventListeners(parent.signal, 'abort').length).toBe(0);
  });

  it('removes its parent listener after parent abort fires (once: true)', () => {
    const parent = createAbortController();
    createChildAbortController(parent);
    expect(getEventListeners(parent.signal, 'abort').length).toBe(1);
    parent.abort();
    // The {once: true} listener should self-remove after firing.
    // {once: true} で登録したリスナーは、発火後に自動で外れるはず。
    expect(getEventListeners(parent.signal, 'abort').length).toBe(0);
  });

  // 【補足】1000 個の短命な子を作って中断しても、親のリスナー数が 0 に戻ることを確認（リーク防止の回帰テスト）。
  it('does not accumulate listeners on a long-lived parent across many short-lived children', () => {
    const parent = createAbortController();
    for (let i = 0; i < 1000; i++) {
      const child = createChildAbortController(parent);
      child.abort();
    }
    expect(getEventListeners(parent.signal, 'abort').length).toBe(0);
  });

  it('accepts an AbortSignal directly as the parent', () => {
    const parent = createAbortController();
    const child = createChildAbortController(parent.signal);
    parent.abort();
    expect(child.signal.aborted).toBe(true);
  });

  it('returns a plain controller when the parent is undefined', () => {
    const child = createChildAbortController(undefined);
    expect(child.signal.aborted).toBe(false);
    child.abort('manual');
    expect(child.signal.aborted).toBe(true);
  });

  it('forwards a custom maxListeners through to the child signal', () => {
    const parent = createAbortController();
    const child = createChildAbortController(parent, 123);
    expect(getMaxListeners(child.signal)).toBe(123);
  });
});

// 【補足】combineAbortSignals: 複数の入力シグナル（＋任意のタイムアウト）を 1 本の合成シグナルにまとめる。
// 戻り値は { signal, cleanup }。cleanup() は入力側に登録したリスナーとタイマーを外す後片付け関数。
describe('combineAbortSignals', () => {
  it('aborts when any input signal aborts', () => {
    const a = createAbortController();
    const b = createAbortController();
    const { signal } = combineAbortSignals([a.signal, b.signal]);
    expect(signal.aborted).toBe(false);
    b.abort('from-b');
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe('from-b');
  });

  it('aborts synchronously when an input is already aborted', () => {
    const a = createAbortController();
    a.abort('pre');
    const { signal, cleanup } = combineAbortSignals([a.signal]);
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe('pre');
    expect(() => cleanup()).not.toThrow();
  });

  it('ignores undefined entries', () => {
    const a = createAbortController();
    const { signal } = combineAbortSignals([undefined, a.signal, undefined]);
    a.abort();
    expect(signal.aborted).toBe(true);
  });

  // 【補足】vi.useFakeTimers() で setTimeout を偽のタイマーに置き換え、advanceTimersByTime() で
  // 時間を即座に進めて検証する（実際に 50ms 待たない）。finally で必ず本物のタイマーに戻す。
  // タイムアウト時の中断理由（reason）は DOMException の 'TimeoutError' になる。
  it('fires the timeout when no signal aborts first', async () => {
    vi.useFakeTimers();
    try {
      const { signal } = combineAbortSignals([], { timeoutMs: 50 });
      vi.advanceTimersByTime(50);
      expect(signal.aborted).toBe(true);
      expect((signal.reason as DOMException).name).toBe('TimeoutError');
    } finally {
      vi.useRealTimers();
    }
  });

  it('auto-cleans input-signal listeners when the timeout fires', async () => {
    // Timeout-driven aborts must run the same auto-cleanup as source-driven
    // aborts — otherwise long-lived input signals (e.g. a session-lived
    // AbortSignal) accumulate dead listeners across many short-lived
    // combinedSignal calls. Verifies cleanup is wired to the COMBINED
    // controller abort path, not just to source-signal events.
    //
    // 日本語
    // タイムアウトによる中断でも、入力シグナル起因の中断と同じ自動クリーンアップを走らせる必要がある。
    // そうしないと、長寿命の入力シグナル（例: セッション全体で生きる AbortSignal）に、
    // 短命な合成シグナル呼び出しのたびに死んだリスナーが溜まっていく。
    // このテストは、クリーンアップが入力シグナルのイベントだけでなく、
    // 「合成コントローラーが中断される経路」全体に結び付いていることを確認する。
    vi.useFakeTimers();
    try {
      const source = createAbortController();
      const before = getEventListeners(source.signal, 'abort').length;
      const { signal } = combineAbortSignals([source.signal], {
        timeoutMs: 50,
      });
      expect(getEventListeners(source.signal, 'abort').length).toBe(before + 1);
      vi.advanceTimersByTime(50);
      expect(signal.aborted).toBe(true);
      expect((signal.reason as DOMException).name).toBe('TimeoutError');
      expect(getEventListeners(source.signal, 'abort').length).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cleanup removes listeners from inputs', () => {
    const a = createAbortController();
    const before = getEventListeners(a.signal, 'abort').length;
    const { cleanup } = combineAbortSignals([a.signal]);
    expect(getEventListeners(a.signal, 'abort').length).toBe(before + 1);
    cleanup();
    expect(getEventListeners(a.signal, 'abort').length).toBe(before);
  });

  it('cleanup is idempotent', () => {
    const a = createAbortController();
    const { cleanup } = combineAbortSignals([a.signal]);
    cleanup();
    expect(() => cleanup()).not.toThrow();
  });

  it('manual cleanup() cancels a pending timeout so it never fires', () => {
    vi.useFakeTimers();
    try {
      const { signal, cleanup } = combineAbortSignals([], { timeoutMs: 50 });
      cleanup();
      vi.advanceTimersByTime(100);
      // Without the clearTimeout in cleanups[], the timer would still fire
      // and abort the (already-cleaned) signal with TimeoutError.
      // cleanups[] に clearTimeout が入っていなければ、タイマーはそのまま発火し、
      // （既に後片付け済みの）シグナルを TimeoutError で中断してしまう。
      expect(signal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】timeoutMs が 0 以下ならタイムアウト無し扱い。0 を「即時タイムアウト」と誤解釈しないことを確認する。
  it('treats timeoutMs <= 0 as "no timeout"', () => {
    vi.useFakeTimers();
    try {
      const zero = combineAbortSignals([], { timeoutMs: 0 });
      const negative = combineAbortSignals([], { timeoutMs: -1 });
      vi.advanceTimersByTime(1_000_000);
      expect(zero.signal.aborted).toBe(false);
      expect(negative.signal.aborted).toBe(false);
      zero.cleanup();
      negative.cleanup();
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts and stops registering listeners once an input is found aborted mid-iteration', () => {
    const a = createAbortController();
    const b = createAbortController();
    const c = createAbortController();
    // Simulate a signal whose `aborted` getter returns false during the initial
    // `find` scan and true on subsequent accesses, exercising the per-iteration
    // defensive check inside the for-loop (not the fast path).
    //
    // 日本語
    // 最初の `find` による走査では `aborted` getter が false を返し、2 回目以降は true を返す
    // シグナルを模擬する。これで（高速経路ではなく）for ループ内の各反復での防御的チェックを通す。
    // 【補足】Proxy は JavaScript のメタプログラミング機能で、プロパティアクセスを横取りできる
    // （Java の動的プロキシ java.lang.reflect.Proxy に近い）。ここでは 'aborted' の読み取り回数を数えている。
    let accessCount = 0;
    const proxied = new Proxy(b.signal, {
      get(target, prop, recv) {
        if (prop === 'aborted') {
          accessCount++;
          return accessCount > 1; // false on first access, true thereafter （初回アクセスは false、以降は true）
        }
        return Reflect.get(target, prop, recv);
      },
    }) as AbortSignal;
    const { signal } = combineAbortSignals([a.signal, proxied, c.signal]);
    // Per-iteration check fires when the loop reaches proxied (2nd `aborted`
    // access) and short-circuits → controller aborts, loop breaks before c.
    // 日本語: ループが proxied に到達した時点（`aborted` の 2 回目アクセス）で各反復のチェックが働き、
    // 即座に打ち切られる → コントローラーが中断され、c に到達する前にループを抜ける。
    expect(signal.aborted).toBe(true);
    // a was iterated before the break and DID get a listener — cleanup must
    // run synchronously (since adding to an already-aborted signal is a no-op),
    // otherwise the listener leaks on the long-lived input.
    // 日本語: a は break 前に処理済みでリスナーが付いている。既に中断済みのシグナルへ
    // リスナーを追加しても何も起きない（no-op）ため、クリーンアップを同期的に実行しなければ、
    // 長寿命の入力シグナル a にリスナーが漏れたままになる。
    expect(getEventListeners(a.signal, 'abort').length).toBe(0);
    // c never had a listener attached (we broke out of the loop before it).
    // 日本語: c にはリスナーが一度も付いていない（その手前でループを抜けたため）。
    expect(getEventListeners(c.signal, 'abort').length).toBe(0);
  });

  it('does not schedule a timeout when the per-iteration check aborts the controller mid-loop', () => {
    // Drives the `!controller.signal.aborted` guard inside the timeout
    // block (not the pre-loop fast path): the Proxy reports `aborted=false`
    // on the initial scan and `aborted=true` once the loop re-checks it.
    // Spy on setTimeout so we can distinguish "guard skipped scheduling"
    // from "scheduled then immediately cleared by synchronous cleanup" —
    // the latter would be observationally indistinguishable via timer
    // advancement alone since cleanup() runs synchronously and clears the
    // timer it just scheduled.
    //
    // 日本語
    // タイムアウト設定ブロック内の `!controller.signal.aborted` ガードを通す（ループ前の高速経路ではない）。
    // Proxy は最初の走査で `aborted=false`、ループで再確認したときに `aborted=true` を返す。
    // setTimeout をスパイすることで「ガードによりスケジュール自体が省略された」のか
    // 「スケジュールされた後、同期クリーンアップで即座に解除された」のかを区別する。
    // 後者は cleanup() が同期実行され直前のタイマーを消すため、タイマーを進めるだけでは観測上区別できない。
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const a = createAbortController();
      const b = createAbortController();
      let accessCount = 0;
      const proxied = new Proxy(b.signal, {
        get(target, prop, recv) {
          if (prop === 'aborted') {
            accessCount++;
            return accessCount > 1;
          }
          return Reflect.get(target, prop, recv);
        },
      }) as AbortSignal;
      const { signal } = combineAbortSignals([a.signal, proxied], {
        timeoutMs: 50,
      });
      expect(signal.aborted).toBe(true);
      // The guard must prevent setTimeout from being called at all.
      // ガードにより setTimeout 自体が一度も呼ばれてはならない。
      expect(setTimeoutSpy).not.toHaveBeenCalled();
      // Belt-and-suspenders: even if a timer somehow snuck through,
      // advancing past it must not change the abort reason.
      // 念のための二重チェック（belt-and-suspenders）: 仮にタイマーがすり抜けていても、
      // その時刻を過ぎて進めたときに中断理由が変わってはならない。
      const reasonAfterAbort = signal.reason;
      vi.advanceTimersByTime(100);
      expect(signal.reason).toBe(reasonAfterAbort);
    } finally {
      setTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('auto-cleans listeners on inputs when the combined signal aborts', () => {
    const a = createAbortController();
    const b = createAbortController();
    combineAbortSignals([a.signal, b.signal]);
    expect(getEventListeners(a.signal, 'abort').length).toBe(1);
    expect(getEventListeners(b.signal, 'abort').length).toBe(1);
    a.abort();
    expect(getEventListeners(a.signal, 'abort').length).toBe(0);
    expect(getEventListeners(b.signal, 'abort').length).toBe(0);
  });
});

// 【補足】ライフタイム（生存期間）の契約: 呼び出し側がコントローラーを保持しなくても中断が届くことを確認する。
describe('lifetime contract', () => {
  it('parent abort propagates to a signal whose controller the caller has dropped', () => {
    // Real-world pattern: caller pipes child.signal into an async API and
    // does not hold the controller object itself. The parent listener
    // closure keeps the controller alive long enough for parent abort to
    // reach the signal — verified WITHOUT --expose-gc because we don't
    // depend on GC behavior at all, only on the strong reference inside
    // the listener closure.
    //
    // 日本語
    // 実際によくあるパターン: 呼び出し側は child.signal を非同期 API に渡すだけで、コントローラー自体は保持しない。
    // 親に登録したリスナーのクロージャがコントローラーを強参照で保持するので、親の中断がシグナルへ届くまで生き続ける。
    // GC の挙動には一切依存せず、リスナー内の強参照だけに依存しているので、--expose-gc なしで検証できる。
    const parent = createAbortController();
    let signal: AbortSignal;
    (() => {
      const child = createChildAbortController(parent);
      signal = child.signal;
    })();
    expect(signal!.aborted).toBe(false);
    parent.abort('parent-reason');
    expect(signal!.aborted).toBe(true);
    expect(signal!.reason).toBe('parent-reason');
  });
});

// 【補足】GC（ガベージコレクション）安全性のテスト。node を --expose-gc 付きで起動したときだけ
// globalThis.gc が存在するので、無ければ it.skip でスキップする（通常の CI では実行されない）。
// WeakRef（Java の WeakReference 相当）で子を弱参照し、GC 後に回収されたかを deref() で確認する。
describe('GC safety (best-effort, requires --expose-gc)', () => {
  const maybeGc = (globalThis as { gc?: () => void }).gc;
  const itGc = maybeGc ? it : it.skip;

  itGc('controller becomes GC-eligible after the child aborts', async () => {
    // After child.abort(), the reverse-cleanup listener removes the
    // parent's handler closure — which was the strong holder of the
    // controller. With no other refs, the controller is collectable.
    //
    // 日本語
    // child.abort() の後、逆方向クリーンアップのリスナーが親側のハンドラーのクロージャを取り外す。
    // そのクロージャがコントローラーの唯一の強参照だったので、他に参照がなければコントローラーは回収可能になる。
    const parent = createAbortController();
    let weakChild: WeakRef<AbortController>;
    (() => {
      const child = createChildAbortController(parent);
      weakChild = new WeakRef(child);
      child.abort();
    })();
    await new Promise((r) => setTimeout(r, 0));
    maybeGc!();
    await new Promise((r) => setTimeout(r, 0));
    maybeGc!();
    expect(weakChild!.deref()).toBeUndefined();
  });
});
