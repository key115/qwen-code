/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResponsesHttpError } from './responses-http-error.js';
import { retryWithBackoff } from './retry.js';
import { classifyRetryError } from './retryErrorClassification.js';
import { getRetryAfterDelayMs } from './retryPolicy.js';

// 【補足】このファイルの役割: OpenAI Responses API の HTTP エラー（ResponsesHttpError）が、
// リトライ機構（retry.ts の retryWithBackoff）とエラー分類（retryErrorClassification.ts の classifyRetryError）、
// 待ち時間計算（retryPolicy.ts の getRetryAfterDelayMs）の 3 つと正しく連携するかを結合的に検証する。
// ResponsesHttpError は core/openaiResponsesContentGenerator/responses-pipeline.ts が非 2xx 応答時に投げる。
// ポイントはサーバーが返す `x-should-retry` ヘッダー（OpenAI 公式 SDK と同じ流儀）で、
// 'true' / 'false' が付いていればステータスコードの既定判断より優先してリトライ可否を決める。

describe('Responses HTTP recovery', () => {
  afterEach(() => vi.useRealTimers());

  // 【補足】テーブル駆動テスト。各行は [HTTP ステータス, x-should-retry ヘッダー値, リトライされるべきか]。
  // 既定: 408（タイムアウト）/ 409（競合）/ 503（一時的な利用不可）はリトライ、401 / 400 / 404 はリトライしない。
  // ヘッダーで上書き: 404 + 'true' はリトライ、500 / 429 + 'false' はリトライしない。不正な値（'invalid'）は無視。
  // 最初の呼び出しだけ失敗し 2 回目は 'recovered' を返すモックで、リトライされたら 'recovered'、されなければ元のエラーが
  // 結果になる。偽タイマー（vi.useFakeTimers + runAllTimersAsync）でバックオフ待機を一瞬で進めている。
  it.each([
    [408, undefined, true],
    [409, undefined, true],
    [404, undefined, false],
    [404, 'true', true],
    [500, 'false', false],
    [429, 'false', false],
    [503, undefined, true],
    [401, undefined, false],
    [400, undefined, false],
    [404, 'invalid', false],
  ] as const)(
    'handles HTTP %i with directive %s',
    async (status, directive, retry) => {
      vi.useFakeTimers();
      const headers = new Headers();
      if (directive) headers.set('x-should-retry', directive);
      const error = new ResponsesHttpError(status, '{}', headers);
      const call = vi
        .fn()
        .mockRejectedValueOnce(error)
        .mockResolvedValue('recovered');
      const result = retryWithBackoff(call, {
        maxAttempts: 2,
        initialDelayMs: 10,
        persistentMode: false,
      }).catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      expect(await result).toBe(retry ? 'recovered' : error);
      expect(call).toHaveBeenCalledTimes(retry ? 2 : 1);
      expect(classifyRetryError(error).diagnosis).toBe(
        retry ? 'retryable' : 'fail-fast',
      );
    },
  );

  // 【補足】サーバーが Retry-After: 3（秒）を指示した場合、maxDelayMs（20ms）の上限を無視して 3 秒きっちり待つ。
  // 2999ms 時点ではまだ再送されず、3000ms で再送されることを偽タイマーで確認する。
  it('honors Retry-After for a retryable 404 without the exponential cap', async () => {
    vi.useFakeTimers();
    const error = new ResponsesHttpError(
      404,
      '{}',
      new Headers({ 'x-should-retry': 'true', 'retry-after': '3' }),
    );
    const call = vi.fn().mockRejectedValueOnce(error).mockResolvedValue('ok');
    const result = retryWithBackoff(call, {
      maxAttempts: 2,
      initialDelayMs: 10,
      maxDelayMs: 20,
      persistentMode: false,
    });
    await vi.advanceTimersByTimeAsync(2999);
    expect(call).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe('ok');
    expect(call).toHaveBeenCalledTimes(2);
  });

  // 【補足】Retry-After で 100 秒待っている最中に AbortController で中断すると、待機をやめて
  // 'Retry aborted by signal' で終わり、追加のリクエストを送らない（ユーザーのキャンセルが即座に効く）。
  it('aborts a provider-directed wait without issuing another request', async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const error = new ResponsesHttpError(
      408,
      '{}',
      new Headers({ 'retry-after': '100' }),
    );
    const call = vi.fn().mockRejectedValue(error);
    const result = retryWithBackoff(call, {
      signal: abort.signal,
      persistentMode: false,
    }).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(1);
    abort.abort();
    expect(await result).toMatchObject({ message: 'Retry aborted by signal' });
    expect(call).toHaveBeenCalledTimes(1);
  });

  // 【補足】設定で追加したリトライ対象コード（ここでは 418）を shouldRetry の引数で渡すとリトライ対象になる。
  it('respects the existing configurable retry codes', () => {
    const error = new ResponsesHttpError(418, '{}');
    expect(error.shouldRetry()).toBe(false);
    expect(error.shouldRetry([418])).toBe(true);
  });

  // 【補足】ミリ秒単位の retry-after-ms ヘッダーがあれば秒単位の Retry-After より優先する。
  // 値が不正（負数）なら Retry-After（9 秒 = 9000ms）にフォールバックする。
  it('uses retry-after-ms before Retry-After, falling back on invalid milliseconds', () => {
    expect(
      getRetryAfterDelayMs(
        new ResponsesHttpError(
          408,
          '{}',
          new Headers({ 'retry-after-ms': '125.5', 'retry-after': '9' }),
        ),
      ),
    ).toBe(125.5);
    expect(
      getRetryAfterDelayMs(
        new ResponsesHttpError(
          408,
          '{}',
          new Headers({ 'retry-after-ms': '-1', 'retry-after': '9' }),
        ),
      ),
    ).toBe(9000);
  });
});
