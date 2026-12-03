/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  beginRetryWait,
  bindRetryWaitObserver,
  runWithRetryWaitObserver,
  type RetryWaitEvent,
} from './retry-wait.js';

// 【補足】このファイルの役割: retry-wait.ts（リトライのバックオフ待機の開始/終了を通知する仕組み）の単体テスト。
// 本番では agents/runtime/agent-core.ts がサブエージェントのラウンドを runWithRetryWaitObserver /
// bindRetryWaitObserver で囲んでオブザーバー（observer: 通知を受け取るコールバック）を登録し、
// retry.ts / core/llm-chat.ts がバックオフ待機のたびに beginRetryWait(delayMs) を呼ぶ。
// beginRetryWait は 'start' イベントを送り、戻り値の関数を呼ぶと 'end' イベントを送る。
// オブザーバーは AsyncLocalStorage（Java の ThreadLocal に近い非同期コンテキスト）で受け渡されるので、
// 「オブザーバーなしでも安全」「start/end が 1 対 1」「並行実行で混ざらない」「ジェネレーターの遅延実行でも届く」を確認する。

describe('retry wait observer', () => {
  // 【補足】オブザーバー未登録なら何もしない（例外も出さない）。リトライ層は常に beginRetryWait を呼ぶため。
  it('is a no-op without an observer', () => {
    expect(() => beginRetryWait(1000)()).not.toThrow();
  });

  // 【補足】end() を 2 回呼んでも 'end' イベントは 1 回だけ。start と end は同じ waitId で対応付けられる。
  it('pairs one start with one end and ignores repeated end calls', () => {
    const events: RetryWaitEvent[] = [];
    runWithRetryWaitObserver(
      (e) => events.push(e),
      () => {
        const end = beginRetryWait(1500);
        end();
        end();
      },
    );
    expect(events).toEqual([
      { phase: 'start', waitId: expect.any(String), delayMs: 1500 },
      { phase: 'end', waitId: events[0]!.waitId },
    ]);
  });

  // 【補足】0・負数・NaN・無限大の待機時間は「有限の待機」ではないので通知しない（start も end も出ない）。
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'does not announce an invalid delay %s',
    (delayMs) => {
      const events: RetryWaitEvent[] = [];
      runWithRetryWaitObserver(
        (e) => events.push(e),
        () => beginRetryWait(delayMs)(),
      );
      expect(events).toEqual([]);
    },
  );

  it('gives every wait a distinct id', () => {
    const ids = new Set<string>();
    runWithRetryWaitObserver(
      (e) => ids.add(e.waitId),
      () => {
        beginRetryWait(1)();
        beginRetryWait(1)();
      },
    );
    expect(ids.size).toBe(2);
  });

  // 【補足】オブザーバー側が例外を投げても握りつぶし、リトライ処理本体を壊さないことを確認する。
  it('swallows observer errors', () => {
    const end = runWithRetryWaitObserver(
      () => {
        throw new Error('boom');
      },
      () => beginRetryWait(10),
    );
    expect(() => end()).not.toThrow();
  });

  // 【補足】非同期ジェネレーターは生成時ではなく反復（for await）時に本体が実行される。
  // オブザーバーの外で生成したジェネレーターでも、bindRetryWaitObserver で包んで反復すれば、
  // yield の前後どちらの beginRetryWait もオブザーバーに届くことを確認する（ストリーミング応答はジェネレーターで処理されるため）。
  it('keeps the observer across a lazily iterated generator body', async () => {
    const events: RetryWaitEvent[] = [];
    async function* lazy() {
      await Promise.resolve();
      const end = beginRetryWait(10);
      await new Promise((r) => setTimeout(r, 1));
      end();
      yield 1;
      beginRetryWait(20)();
    }
    // Created outside any observer, iterated through the bound wrapper.
    // どのオブザーバーの範囲外で生成し、束縛（bind）したラッパー経由で反復する。
    const generator = lazy();
    const values: number[] = [];
    for await (const v of bindRetryWaitObserver(
      (e) => events.push(e),
      generator,
    )) {
      values.push(v);
    }
    expect(values).toEqual([1]);
    expect(events.map((e) => e.phase)).toEqual([
      'start',
      'end',
      'start',
      'end',
    ]);
  });

  // 【補足】2 つの処理を Promise.all で並行実行しても、それぞれのイベントは自分のオブザーバーにだけ届く
  // （AsyncLocalStorage によるコンテキスト分離。複数サブエージェントの並行実行を想定）。
  it('isolates concurrent observers', async () => {
    const a: RetryWaitEvent[] = [];
    const b: RetryWaitEvent[] = [];
    const work = async (delayMs: number) => {
      await new Promise((r) => setTimeout(r, 1));
      beginRetryWait(delayMs)();
    };
    await Promise.all([
      runWithRetryWaitObserver(
        (e) => a.push(e),
        () => work(1),
      ),
      runWithRetryWaitObserver(
        (e) => b.push(e),
        () => work(2),
      ),
    ]);
    expect(a.filter((e) => e.phase === 'start')).toEqual([
      expect.objectContaining({ delayMs: 1 }),
    ]);
    expect(b.filter((e) => e.phase === 'start')).toEqual([
      expect.objectContaining({ delayMs: 2 }),
    ]);
  });
});
