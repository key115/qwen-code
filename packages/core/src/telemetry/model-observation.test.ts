/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  startModelInvocationObservation,
  withModelObservationScope,
  withModelObservationSource,
} from './model-observation.js';

// 【補足】このファイルの役割: model-observation.ts（モデル呼び出し 1 回ごとの観測＝計測）の単体テスト。
// 観測スコープは AsyncLocalStorage（Java の ThreadLocal の非同期版）で伝播し、
// managed-runtime/managed-session-diagnostics.ts が withModelObservationScope() でスコープを張り、
// core/loggingContentGenerator/loggingContentGenerator.ts が startModelInvocationObservation() で計測を開始する。
// ここでは次を検証する:
//   1. スコープ外や別セッションの呼び出しは観測しない
//   2. ネストした source（main → compression 等）とリトライ回数が正しく記録され、最初の終了結果だけが採用される
//   3. ストリームが放置されたら 'interrupted' として 1 回だけ確定する
//   4. 観測側（observe コールバック）が例外を投げてもモデル呼び出し本体には影響しない

// 【補足】3 つ目のテストでフェイクタイマーを使うため、各テスト後に実タイマーへ戻して他テストへの影響を防ぐ。
afterEach(() => vi.useRealTimers());
// 【補足】共通の入力。retryAttempt は 1 始まりの試行番号で、3 なら「2 回目のリトライ」（backoffRetryOrdinal=2）を意味する。
const input = {
  sessionId: 'session-1',
  executionId: '00000000-0000-4000-8000-000000000001',
  model: 'qwen-test',
  startedAt: 0,
  retryAttempt: 3,
};

describe('model invocation observer', () => {
  // 【補足】スコープが無い（誰も観測を要求していない）場合と、スコープの sessionId が別セッションの場合は
  // undefined が返り、observe が呼ばれないこと。他セッションの計測が混ざるのを防ぐための検証。
  it('ignores unowned and other-session generators', () => {
    expect(startModelInvocationObservation(input)).toBeUndefined();
    const observe = vi.fn();
    withModelObservationScope(
      {
        sessionId: 'other',
        source: 'main',
        observe,
        observationFailed: vi.fn(),
      },
      () => expect(startModelInvocationObservation(input)).toBeUndefined(),
    );
    expect(observe).not.toHaveBeenCalled();
  });

  // 【補足】検証内容:
  //   - 外側スコープ source='main' の中で withModelObservationSource('compression') をネストすると、source は内側の値になる
  //   - update() で渡したモデル名（resolved-model）が記録され、NaN のトークン数（thoughtsTokenCount）は捨てられる
  //   - finish() を 2 回呼んでも最初の 'success' だけが採用され、observe は 1 回しか呼ばれない（二重計上の防止）
  it('captures nested source and retry ordinal at invocation, with first terminal winning', () => {
    const observe = vi.fn();
    const failed = vi.fn();
    const tracker = withModelObservationScope(
      {
        sessionId: input.sessionId,
        source: 'main',
        observe,
        observationFailed: failed,
      },
      () =>
        withModelObservationSource('compression', () =>
          startModelInvocationObservation(input),
        ),
    )!;
    tracker.update(
      {
        promptTokenCount: 10,
        candidatesTokenCount: 3,
        thoughtsTokenCount: NaN,
      },
      'resolved-model',
    );
    tracker.finish('success');
    tracker.finish('error', new Error('business parse error'));
    expect(observe).toHaveBeenCalledOnce();
    expect(observe.mock.calls[0][0]).toMatchObject({
      source: 'compression',
      model: 'resolved-model',
      outcome: 'success',
      backoffRetryOrdinal: 2,
      usage: { promptTokenCount: 10, candidatesTokenCount: 3 },
    });
    expect(observe.mock.calls[0][0].usage).not.toHaveProperty(
      'thoughtsTokenCount',
    );
    expect(failed).not.toHaveBeenCalled();
  });

  // 【補足】ストリーム（async イテレーター）が 5 分間放置されると、タイマーで自動的に 'interrupted' として確定する。
  // vi.useFakeTimers() で時間を進めて再現する。確定後の update()/finish() は無視され、usage も記録されない。
  // これが無いと、利用者がストリームを最後まで読まなかった呼び出しが永遠に「進行中」のまま残ってしまう。
  it('closes an idle iterator once without depending on telemetry', () => {
    vi.useFakeTimers();
    const observe = vi.fn();
    const tracker = withModelObservationScope(
      {
        sessionId: input.sessionId,
        source: 'main',
        observe,
        observationFailed: vi.fn(),
      },
      () => startModelInvocationObservation(input),
    )!;
    tracker.touchStream();
    vi.advanceTimersByTime(300_000);
    tracker.update({ candidatesTokenCount: 99 });
    tracker.finish('success');
    expect(observe).toHaveBeenCalledOnce();
    expect(observe.mock.calls[0][0].outcome).toBe('interrupted');
    expect(observe.mock.calls[0][0].usage).toBeUndefined();
  });

  // 【補足】observe が例外を投げても finish() は例外を外に出さず、代わりに observationFailed が呼ばれること。
  // 計測はあくまで副次機能なので、その失敗で LLM 呼び出し（provider 側の処理）を壊してはいけない。
  it('contains observer failure without changing provider behavior', () => {
    const failed = vi.fn();
    const tracker = withModelObservationScope(
      {
        sessionId: input.sessionId,
        source: 'hook',
        observe: () => {
          throw new Error('observer');
        },
        observationFailed: failed,
      },
      () => startModelInvocationObservation(input),
    )!;
    expect(() => tracker.finish('success')).not.toThrow();
    expect(failed).toHaveBeenCalledOnce();
  });
});
