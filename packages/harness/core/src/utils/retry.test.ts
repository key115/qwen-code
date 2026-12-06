/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ApiError } from '@google/genai';
import { AuthType } from '@qwen-code/resource';
import { type HttpError, ModelNotFoundError } from './httpErrors.js';
import { isStaleConnectionError, retryWithBackoff } from './retry.js';
import { setSimulate429 } from './testUtils.js';
import { runLogger } from './runLogger.js';
import {
  TerminalQuotaError,
  RetryableQuotaError,
} from './googleQuotaErrors.js';
import type { ModelPolicy } from '../availability/modelPolicy.js';
import { createAvailabilityServiceMock } from '../availability/testUtils.js';
import type { ModelAvailabilityService } from '../availability/modelAvailabilityService.js';

// 【補足】このファイルの役割: retry.ts の retryWithBackoff() / isStaleConnectionError() のテスト。
// retryWithBackoff(fn, options) は、非同期関数 fn が一時的なエラー（429・5xx・ネットワーク切断など）で
// 失敗したとき、指数バックオフ（exponential backoff）＋ジッター（jitter: 待ち時間のランダムな揺らぎ）
// で待ってから再実行する共通ユーティリティ。既定の最大試行回数は 5 回（DEFAULT_MAX_ATTEMPTS）。
// 呼び出し元の例: services/sessionTitleService.ts、hooks/hookRunner.ts、
// permissions/permission-modes/auto/classifier-invoke.ts、insights/modelRequest.ts。
// テストでは vi.useFakeTimers() で待ち時間を仮想化し、vi.runAllTimersAsync() 等で即座に進める。
// 「再試行すべきエラー／すべきでないエラー」「Retry-After の尊重」「中断シグナル（AbortSignal）」
// 「クォータ（quota）エラーの扱い」「モデル可用性サービスとの連携」などを網羅的に検証している。

// 【補足】プレビュー版モデル名の想定値。下流のテスト（本ファイル後半）で使われる。
const PREVIEW_MODEL = 'qwen-vl';

// Helper to create a mock function that fails a certain number of times
// （訳）指定回数だけ失敗し、その後は成功するモック関数を作るヘルパー。
// 【補足】失敗時は status=500 の HttpError を投げる（既定では再試行対象）。
// 何回目の試行で投げたかをメッセージに含めるので、最後に投げられたエラーを特定できる。
const createFailingFunction = (
  failures: number,
  successValue: string = 'success',
) => {
  let attempts = 0;
  return vi.fn(async () => {
    attempts++;
    if (attempts <= failures) {
      // Simulate a retryable error
      // （訳）再試行可能なエラーを模擬する
      const error: HttpError = new Error(`Simulated error attempt ${attempts}`);
      error.status = 500; // Simulate a server error （サーバーエラーを模擬）
      throw error;
    }
    return successValue;
  });
};

// Custom error for testing non-retryable conditions
// （訳）「再試行しない」条件をテストするための独自エラー。shouldRetryOnError で instanceof 判定に使う。
class NonRetryableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableError';
  }
}

describe('retryWithBackoff', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Disable 429 simulation for tests
    // （訳）テスト中は 429 の擬似発生機能を無効にする（testUtils の開発用機能が結果を乱さないように）
    setSimulate429(false);
    // Suppress unhandled promise rejection warnings for tests that expect errors
    // （訳）エラーを期待するテストで出る警告ログを抑止する
    // 【補足】実際には runLogger.warn を空のモックに置き換え、再試行時の警告出力を黙らせている。
    runLogger.warn = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('should return the result on the first attempt if successful', async () => {
    const mockFn = createFailingFunction(0);
    const result = await retryWithBackoff(mockFn);
    expect(result).toBe('success');
    expect(mockFn).toHaveBeenCalledTimes(1);
  });

  it('should retry and succeed if failures are within maxAttempts', async () => {
    const mockFn = createFailingFunction(2);
    const promise = retryWithBackoff(mockFn, {
      maxAttempts: 3,
      initialDelayMs: 10,
    });

    await vi.runAllTimersAsync(); // Ensure all delays and retries complete （すべての待機と再試行を完了させる）

    const result = await promise;
    expect(result).toBe('success');
    expect(mockFn).toHaveBeenCalledTimes(3);
  });

  it('should throw an error if all attempts fail', async () => {
    const mockFn = createFailingFunction(3);

    // 1. Start the retryable operation, which returns a promise.
    // （訳）1. 再試行付きの処理を開始する（Promise が返る）。
    const promise = retryWithBackoff(mockFn, {
      maxAttempts: 3,
      initialDelayMs: 10,
    });

    // 2. Run timers and await expectation in parallel.
    // （訳）2. タイマーを進める処理と、失敗の期待（rejects）を並行して待つ。
    // 【補足】先に expect(...).rejects を登録しておかないと、タイマー進行中に Promise が reject され
    // 「未処理の拒否（unhandled rejection）」として報告されてしまうため、Promise.all で同時に待つ。
    await Promise.all([
      expect(promise).rejects.toThrow('Simulated error attempt 3'),
      vi.runAllTimersAsync(),
    ]);

    // 3. Finally, assert the number of calls.
    // （訳）3. 最後に呼び出し回数を検証する。
    expect(mockFn).toHaveBeenCalledTimes(3);
  });

  it('should default to 5 maxAttempts if no options are provided', async () => {
    // This function will fail more than 5 times to ensure all retries are used.
    // （訳）5 回より多く失敗する関数にして、再試行枠を使い切らせる。
    const mockFn = createFailingFunction(15);

    const promise = retryWithBackoff(mockFn);

    await Promise.all([
      expect(promise).rejects.toThrow('Simulated error attempt 5'),
      vi.runAllTimersAsync(),
    ]);

    expect(mockFn).toHaveBeenCalledTimes(5);
  });

  it('should default to 5 maxAttempts if options.maxAttempts is undefined', async () => {
    // This function will fail more than 5 times to ensure all retries are used.
    // （訳）5 回より多く失敗する関数にして、再試行枠を使い切らせる。
    // 【補足】maxAttempts: undefined を明示的に渡しても既定値 5 が使われる（?? による既定値適用）ことを確認。
    const mockFn = createFailingFunction(15);

    const promise = retryWithBackoff(mockFn, { maxAttempts: undefined });

    // Expect it to fail with the error from the 5th attempt.
    // （訳）5 回目の試行のエラーで失敗することを期待する。
    await Promise.all([
      expect(promise).rejects.toThrow('Simulated error attempt 5'),
      vi.runAllTimersAsync(),
    ]);

    expect(mockFn).toHaveBeenCalledTimes(5);
  });

  it('should not retry if shouldRetry returns false', async () => {
    const mockFn = vi.fn(async () => {
      throw new NonRetryableError('Non-retryable error');
    });
    const shouldRetryOnError = (error: Error) =>
      !(error instanceof NonRetryableError);

    const promise = retryWithBackoff(mockFn, {
      shouldRetryOnError,
      initialDelayMs: 10,
    });

    await expect(promise).rejects.toThrow('Non-retryable error');
    expect(mockFn).toHaveBeenCalledTimes(1);
  });

  // 【補足】通常は再試行対象の 429/502/503 でも、呼び出し側の shouldRetryOnError が false を返したら
  // 即座に諦め、元のエラーオブジェクトをそのまま（ラップせず）投げることを確認する。
  // 呼び出し側の判断（拒否権 / veto）が既定のステータス判定より優先される。
  it.each([
    [429, 1],
    [429, 3],
    [502, 1],
    [502, 3],
    [503, 1],
    [503, 3],
  ])(
    'honors an error veto and preserves HTTP %s with %s allowed attempts',
    async (status, maxAttempts) => {
      const error: HttpError = new Error('Bad gateway');
      error.status = status;
      const mockFn = vi.fn(async () => {
        throw error;
      });
      const shouldRetryOnError = vi.fn(() => false);

      const promise = retryWithBackoff(mockFn, {
        shouldRetryOnError,
        initialDelayMs: 10,
        maxAttempts,
      });
      await Promise.all([
        expect(promise).rejects.toBe(error),
        vi.runAllTimersAsync(),
      ]);

      expect(mockFn).toHaveBeenCalledTimes(1);
      expect(shouldRetryOnError).toHaveBeenCalledTimes(1);
    },
  );

  it('honors an explicit error veto for a typed quota error without HTTP status', async () => {
    const error = new RetryableQuotaError('Per-minute limit', {} as any);
    const mockFn = vi.fn().mockRejectedValue(error);

    await expect(
      retryWithBackoff(mockFn, {
        maxAttempts: 3,
        shouldRetryOnError: () => false,
      }),
    ).rejects.toBe(error);
    expect(mockFn).toHaveBeenCalledTimes(1);
  });

  it('should throw an error if maxAttempts is not a positive number', async () => {
    const mockFn = createFailingFunction(1);

    // Test with 0
    // （訳）0 を指定した場合を検証
    await expect(retryWithBackoff(mockFn, { maxAttempts: 0 })).rejects.toThrow(
      'maxAttempts must be a positive number.',
    );

    // The function should not be called at all if validation fails
    // （訳）引数検証に失敗したら関数は一度も呼ばれないこと
    expect(mockFn).not.toHaveBeenCalled();
  });

  it('should retry on HTTP 499 (Client Closed Request) error', async () => {
    let attempts = 0;
    const mockFn = vi.fn(async () => {
      attempts++;
      if (attempts === 1) {
        const error: HttpError = new Error('Simulated 499 error');
        error.status = 499;
        throw error;
      }
      return 'success';
    });

    const promise = retryWithBackoff(mockFn, {
      maxAttempts: 2,
      initialDelayMs: 10,
    });

    await vi.runAllTimersAsync();

    const result = await promise;
    expect(result).toBe('success');
    expect(mockFn).toHaveBeenCalledTimes(2);
  });

  // 【補足】以下 4 件は shouldRetryOnError を渡さない場合の既定判定: 429 は再試行、400 は再試行しない。
  // @google/genai の ApiError でも、status プロパティを持つ汎用 Error でも同じ判定になる。
  it('should use default shouldRetry if not provided, retrying on ApiError 429', async () => {
    const mockFn = vi.fn(async () => {
      throw new ApiError({ message: 'Too Many Requests', status: 429 });
    });

    const promise = retryWithBackoff(mockFn, {
      maxAttempts: 2,
      initialDelayMs: 10,
    });

    await Promise.all([
      expect(promise).rejects.toThrow('Too Many Requests'),
      vi.runAllTimersAsync(),
    ]);

    expect(mockFn).toHaveBeenCalledTimes(2);
  });

  it('should use default shouldRetry if not provided, not retrying on ApiError 400', async () => {
    const mockFn = vi.fn(async () => {
      throw new ApiError({ message: 'Bad Request', status: 400 });
    });

    const promise = retryWithBackoff(mockFn, {
      maxAttempts: 2,
      initialDelayMs: 10,
    });
    await expect(promise).rejects.toThrow('Bad Request');
    expect(mockFn).toHaveBeenCalledTimes(1);
  });

  it('should use default shouldRetry if not provided, retrying on generic error with status 429', async () => {
    const mockFn = vi.fn(async () => {
      const error = new Error('Too Many Requests') as any;
      error.status = 429;
      throw error;
    });

    const promise = retryWithBackoff(mockFn, {
      maxAttempts: 2,
      initialDelayMs: 10,
    });

    // Run timers and await expectation in parallel.
    // （訳）タイマー進行と失敗の期待を並行して待つ。
    await Promise.all([
      expect(promise).rejects.toThrow('Too Many Requests'),
      vi.runAllTimersAsync(),
    ]);

    expect(mockFn).toHaveBeenCalledTimes(2);
  });

  it('should use default shouldRetry if not provided, not retrying on generic error with status 400', async () => {
    const mockFn = vi.fn(async () => {
      const error = new Error('Bad Request') as any;
      error.status = 400;
      throw error;
    });

    const promise = retryWithBackoff(mockFn, {
      maxAttempts: 2,
      initialDelayMs: 10,
    });
    await expect(promise).rejects.toThrow('Bad Request');
    expect(mockFn).toHaveBeenCalledTimes(1);
  });

  it('should respect maxDelayMs', async () => {
    const mockFn = createFailingFunction(3);
    const setTimeoutSpy = vi.spyOn(global, 'setTimeout');

    const promise = retryWithBackoff(mockFn, {
      maxAttempts: 4,
      initialDelayMs: 100,
      maxDelayMs: 250, // Max delay is less than 100 * 2 * 2 = 400 （上限 250 は 3 回目の本来値 400 より小さい）
    });

    await vi.advanceTimersByTimeAsync(1000); // Advance well past all delays （全待機を十分超えるまで進める）
    await promise;

    // 【補足】setTimeout をスパイし、各再試行前の待ち時間（第 2 引数）を収集する。
    const delays = setTimeoutSpy.mock.calls.map((call) => call[1] as number);

    // Delays should be around initial, initial*2, maxDelay (due to cap)
    // Jitter makes exact assertion hard, so we check ranges / caps
    //
    // 日本語
    // 待ち時間は 初期値 → 初期値×2 → 上限値（キャップ）のおよそ順になるはず。
    // ジッターがあるため厳密値では比較できないので、±30% の範囲と上限で検証する。
    expect(delays.length).toBe(3);
    expect(delays[0]).toBeGreaterThanOrEqual(100 * 0.7);
    expect(delays[0]).toBeLessThanOrEqual(100 * 1.3);
    expect(delays[1]).toBeGreaterThanOrEqual(200 * 0.7);
    expect(delays[1]).toBeLessThanOrEqual(200 * 1.3);
    // The third delay should be capped by maxDelayMs (250ms), accounting for jitter
    // （訳）3 回目の待ち時間は maxDelayMs（250ms）で頭打ちになる（ジッター分の揺らぎは許容）。
    expect(delays[2]).toBeGreaterThanOrEqual(250 * 0.7);
    expect(delays[2]).toBeLessThanOrEqual(250 * 1.3);
  });

  it('should handle jitter correctly, ensuring varied delays', async () => {
    let mockFn = createFailingFunction(5);
    const setTimeoutSpy = vi.spyOn(global, 'setTimeout');

    // Run retryWithBackoff multiple times to observe jitter
    // （訳）ジッターを観測するため retryWithBackoff を複数回実行する
    // 【補足】runRetry はアロー関数なので、呼ばれた時点の mockFn 変数（後で再代入される）を参照する。
    const runRetry = () =>
      retryWithBackoff(mockFn, {
        maxAttempts: 2, // Only one retry, so one delay （再試行は 1 回だけ＝待機も 1 回）
        initialDelayMs: 100,
        maxDelayMs: 1000,
      });

    // We expect rejections as mockFn fails 5 times
    // （訳）mockFn は 5 回失敗するので、2 回試行した時点で reject されるはず
    const promise1 = runRetry();
    // Run timers and await expectation in parallel.
    // （訳）タイマー進行と失敗の期待を並行して待つ。
    await Promise.all([
      expect(promise1).rejects.toThrow(),
      vi.runAllTimersAsync(),
    ]);

    const firstDelaySet = setTimeoutSpy.mock.calls.map(
      (call) => call[1] as number,
    );
    setTimeoutSpy.mockClear(); // Clear calls for the next run （次の実行用に呼び出し記録を消す）

    // Reset mockFn to reset its internal attempt counter for the next run
    // （訳）次の実行のため mockFn を作り直し、内部の試行カウンターをリセットする
    mockFn = createFailingFunction(5); // Re-initialize with 5 failures （5 回失敗する設定で再生成）

    const promise2 = runRetry();
    // Run timers and await expectation in parallel.
    // （訳）タイマー進行と失敗の期待を並行して待つ。
    await Promise.all([
      expect(promise2).rejects.toThrow(),
      vi.runAllTimersAsync(),
    ]);

    const secondDelaySet = setTimeoutSpy.mock.calls.map(
      (call) => call[1] as number,
    );

    // Check that the delays are not exactly the same due to jitter
    // This is a probabilistic test, but with +/-30% jitter, it's highly likely they differ.
    //
    // 日本語
    // ジッターにより 2 回の待ち時間が完全一致しないことを確認する。
    // 確率的なテストだが、±30% のジッターがあれば異なる値になる可能性は極めて高い。
    if (firstDelaySet.length > 0 && secondDelaySet.length > 0) {
      // Check the first delay of each set
      // （訳）それぞれの実行の最初の待ち時間を比較する
      expect(firstDelaySet[0]).not.toBe(secondDelaySet[0]);
    } else {
      // If somehow no delays were captured (e.g. test setup issue), fail explicitly
      // （訳）何らかの理由で待ち時間が記録されなかった場合（テスト準備の不備など）は明示的に失敗させる
      throw new Error('Delays were not captured for jitter test');
    }

    // Ensure delays are within the expected jitter range [70, 130] for initialDelayMs = 100
    // （訳）initialDelayMs = 100 の場合、待ち時間がジッター込みの想定範囲 [70, 130] に収まることを確認する
    [...firstDelaySet, ...secondDelaySet].forEach((d) => {
      expect(d).toBeGreaterThanOrEqual(100 * 0.7);
      expect(d).toBeLessThanOrEqual(100 * 1.3);
    });
  });

  // 【補足】ネットワーク層のエラー（HTTP ステータスを持たない）の再試行判定を検証するグループ。
  //   - 'fetch failed' / 'Incomplete JSON segment' のようなメッセージ判定は retryFetchErrors: true のときだけ
  //   - ECONNRESET / ETIMEDOUT / SSL 系 / EPROTO のようなエラーコード判定は retryFetchErrors に関係なく再試行
  //   - コードは error.cause の連鎖を深くたどって探す
  // 一時的な回線切断で LLM リクエストが即失敗しないようにするための仕組み。
  describe('Fetch error retries', () => {
    it("should retry on 'fetch failed' when retryFetchErrors is true", async () => {
      const mockFn = vi.fn();
      mockFn.mockRejectedValueOnce(new TypeError('fetch failed'));
      mockFn.mockResolvedValueOnce('success');

      const promise = retryWithBackoff(mockFn, {
        retryFetchErrors: true,
        initialDelayMs: 10,
      });

      await vi.runAllTimersAsync();

      const result = await promise;
      expect(result).toBe('success');
      expect(mockFn).toHaveBeenCalledTimes(2);
    });

    it("should retry on 'Incomplete JSON segment' when retryFetchErrors is true", async () => {
      const mockFn = vi.fn();
      mockFn.mockRejectedValueOnce(
        new Error('Incomplete JSON segment at the end'),
      );
      mockFn.mockResolvedValueOnce('success');

      const promise = retryWithBackoff(mockFn, {
        retryFetchErrors: true,
        initialDelayMs: 10,
      });

      await vi.runAllTimersAsync();

      const result = await promise;
      expect(result).toBe('success');
      expect(mockFn).toHaveBeenCalledTimes(2);
    });

    it('should retry on common network error codes (ECONNRESET)', async () => {
      const mockFn = vi.fn();
      const error = new Error('read ECONNRESET');
      (error as any).code = 'ECONNRESET';
      mockFn.mockRejectedValueOnce(error);
      mockFn.mockResolvedValueOnce('success');

      const promise = retryWithBackoff(mockFn, {
        retryFetchErrors: true,
        initialDelayMs: 10,
      });

      await vi.runAllTimersAsync();

      const result = await promise;
      expect(result).toBe('success');
      expect(mockFn).toHaveBeenCalledTimes(2);
    });

    it('should retry on common network error codes in cause (ETIMEDOUT)', async () => {
      const mockFn = vi.fn();
      const cause = new Error('Connect Timeout');
      (cause as any).code = 'ETIMEDOUT';
      const error = new Error('fetch failed');
      (error as any).cause = cause;

      mockFn.mockRejectedValueOnce(error);
      mockFn.mockResolvedValueOnce('success');

      const promise = retryWithBackoff(mockFn, {
        retryFetchErrors: true,
        initialDelayMs: 10,
      });

      await vi.runAllTimersAsync();

      const result = await promise;
      expect(result).toBe('success');
      expect(mockFn).toHaveBeenCalledTimes(2);
    });

    it("should retry on 'fetch failed' when retryFetchErrors is true (short delays)", async () => {
      const mockFn = vi
        .fn()
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValue('success');

      const promise = retryWithBackoff(mockFn, {
        retryFetchErrors: true,
        initialDelayMs: 1,
        maxDelayMs: 1,
      });
      await vi.runAllTimersAsync();
      await expect(promise).resolves.toBe('success');
    });

    it("should not retry on 'fetch failed' when retryFetchErrors is false", async () => {
      const mockFn = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
      const promise = retryWithBackoff(mockFn, {
        retryFetchErrors: false,
        initialDelayMs: 1,
        maxDelayMs: 1,
      });
      await expect(promise).rejects.toThrow('fetch failed');
      expect(mockFn).toHaveBeenCalledTimes(1);
    });

    it('should retry on network error code (ETIMEDOUT) even when retryFetchErrors is false', async () => {
      const error = new Error('connect ETIMEDOUT');
      (error as any).code = 'ETIMEDOUT';
      const mockFn = vi
        .fn()
        .mockRejectedValueOnce(error)
        .mockResolvedValue('success');

      const promise = retryWithBackoff(mockFn, {
        retryFetchErrors: false,
        initialDelayMs: 1,
        maxDelayMs: 1,
      });
      await vi.runAllTimersAsync();
      await expect(promise).resolves.toBe('success');
    });

    it('should retry on SSL error code (ERR_SSL_SSLV3_ALERT_BAD_RECORD_MAC)', async () => {
      const error = new Error('SSL error');
      (error as any).code = 'ERR_SSL_SSLV3_ALERT_BAD_RECORD_MAC';
      const mockFn = vi
        .fn()
        .mockRejectedValueOnce(error)
        .mockResolvedValue('success');

      const promise = retryWithBackoff(mockFn, {
        initialDelayMs: 1,
        maxDelayMs: 1,
      });
      await vi.runAllTimersAsync();
      await expect(promise).resolves.toBe('success');
      expect(mockFn).toHaveBeenCalledTimes(2);
    });

    it('should retry on SSL error code in deeply nested cause chain', async () => {
      const deepCause = new Error('OpenSSL error');
      (deepCause as any).code = 'ERR_SSL_BAD_RECORD_MAC';

      const middleCause = new Error('TLS handshake failed');
      (middleCause as any).cause = deepCause;

      const outerError = new Error('fetch failed');
      (outerError as any).cause = middleCause;

      const mockFn = vi
        .fn()
        .mockRejectedValueOnce(outerError)
        .mockResolvedValue('success');

      const promise = retryWithBackoff(mockFn, {
        initialDelayMs: 1,
        maxDelayMs: 1,
      });
      await vi.runAllTimersAsync();
      await expect(promise).resolves.toBe('success');
      expect(mockFn).toHaveBeenCalledTimes(2);
    });

    it('should retry on EPROTO error (generic protocol/SSL error)', async () => {
      const error = new Error('Protocol error');
      (error as any).code = 'EPROTO';
      const mockFn = vi
        .fn()
        .mockRejectedValueOnce(error)
        .mockResolvedValue('success');

      const promise = retryWithBackoff(mockFn, {
        initialDelayMs: 1,
        maxDelayMs: 1,
      });
      await vi.runAllTimersAsync();
      await expect(promise).resolves.toBe('success');
      expect(mockFn).toHaveBeenCalledTimes(2);
    });

    it('should retry on gaxios-style SSL error with code property', async () => {
      // This matches the exact structure from issue #17318
      // （訳）issue #17318 で報告されたエラーと同じ構造を再現している
      // 【補足】gaxios（Google の HTTP クライアント）は type/errno/code をエラーに直接持たせる形式。
      const error = new Error(
        'request to https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent failed',
      );
      (error as any).type = 'system';
      (error as any).errno = 'ERR_SSL_SSLV3_ALERT_BAD_RECORD_MAC';
      (error as any).code = 'ERR_SSL_SSLV3_ALERT_BAD_RECORD_MAC';

      const mockFn = vi
        .fn()
        .mockRejectedValueOnce(error)
        .mockResolvedValue('success');

      const promise = retryWithBackoff(mockFn, {
        initialDelayMs: 1,
        maxDelayMs: 1,
      });
      await vi.runAllTimersAsync();
      await expect(promise).resolves.toBe('success');
      expect(mockFn).toHaveBeenCalledTimes(2);
    });
  });

  // 【補足】クォータ（利用枠）エラーの扱いを検証するグループ（上流 Gemini CLI 由来の名前）。
  //   - TerminalQuotaError: 日次上限など、待っても回復しない枠切れ → onPersistent429 コールバックで
  //     代替モデルへのフォールバック（fallback）を呼び出し側に委ねる
  //   - RetryableQuotaError: 分あたり上限など、指定時間待てば回復する枠切れ → retryDelayMs だけ待つ
  describe('Flash model fallback for OAuth users', () => {
    // 【補足】onPersistent429 が新モデル名を返したら、そのモデルで再実行され成功する。
    it('should trigger fallback for OAuth personal users on TerminalQuotaError', async () => {
      const fallbackCallback = vi.fn().mockResolvedValue('gemini-2.5-flash');

      let fallbackOccurred = false;
      const mockFn = vi.fn().mockImplementation(async () => {
        if (!fallbackOccurred) {
          throw new TerminalQuotaError('Daily limit reached', {} as any);
        }
        return 'success';
      });

      const promise = retryWithBackoff(mockFn, {
        maxAttempts: 3,
        initialDelayMs: 100,
        onPersistent429: async (authType?: string, error?: unknown) => {
          fallbackOccurred = true;
          return await fallbackCallback(authType, error);
        },
        authType: 'oauth-personal',
      });

      await vi.runAllTimersAsync();

      await expect(promise).resolves.toBe('success');
      expect(fallbackCallback).toHaveBeenCalledWith(
        'oauth-personal',
        expect.any(TerminalQuotaError),
      );
      expect(mockFn).toHaveBeenCalledTimes(2);
    });

    // 【補足】RetryableQuotaError の第 3 引数（秒: 12.345）がミリ秒換算（12345ms）の待ち時間として
    // 使われ、上振れのジッター（最大 +20%）だけ許容されることを確認する。
    it('should use retryDelayMs from RetryableQuotaError', async () => {
      const setTimeoutSpy = vi.spyOn(global, 'setTimeout');
      const mockFn = vi.fn().mockImplementation(async () => {
        throw new RetryableQuotaError('Per-minute limit', {} as any, 12.345);
      });

      const promise = retryWithBackoff(mockFn, {
        maxAttempts: 2,
        initialDelayMs: 100,
      });

      // Attach the rejection expectation *before* running timers
      // （訳）タイマーを進める「前」に reject の期待を登録しておく（未処理の拒否を防ぐため）
      // eslint-disable-next-line vitest/valid-expect
      const assertionPromise = expect(promise).rejects.toThrow();
      await vi.runAllTimersAsync();
      await assertionPromise;

      expect(setTimeoutSpy).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(Number),
      );
      const calledDelayMs = setTimeoutSpy.mock.calls[0][1];
      expect(calledDelayMs).toBeGreaterThanOrEqual(12345);
      expect(calledDelayMs).toBeLessThanOrEqual(12345 * 1.2);
    });

    // 【補足】Google 以外の認証方式でも、TerminalQuotaError では onPersistent429 に判断を委ねる。
    // コールバックが何も返さない（フォールバックしない）場合は 1 回で諦めて元のエラーを投げる。
    it.each([[AuthType.QODER_BROWSER], [AuthType.QODER_PAT], [undefined]])(
      'should invoke onPersistent429 callback (delegating decision) for non-Google auth users (authType: %s) on TerminalQuotaError',
      async (authType) => {
        const fallbackCallback = vi.fn();
        const mockFn = vi.fn().mockImplementation(async () => {
          throw new TerminalQuotaError('Daily limit reached', {} as any);
        });

        const promise = retryWithBackoff(mockFn, {
          maxAttempts: 3,
          onPersistent429: fallbackCallback,
          authType,
        });

        await expect(promise).rejects.toThrow('Daily limit reached');
        expect(fallbackCallback).toHaveBeenCalled();
        expect(mockFn).toHaveBeenCalledTimes(1);
      },
    );
  });
  // 【補足】再試行の待機中に AbortSignal が中断されたら、残りの再試行をやめて AbortError で終わる。
  // ユーザーが Esc などで処理を止めたときに、裏で再試行が続かないようにするため。
  it('should abort the retry loop when the signal is aborted', async () => {
    const abortController = new AbortController();
    const mockFn = vi.fn().mockImplementation(async () => {
      const error: HttpError = new Error('Server error');
      error.status = 500;
      throw error;
    });

    const promise = retryWithBackoff(mockFn, {
      maxAttempts: 5,
      initialDelayMs: 100,
      signal: abortController.signal,
    });
    await vi.advanceTimersByTimeAsync(50);
    abortController.abort();

    await expect(promise).rejects.toThrow(
      expect.objectContaining({ name: 'AbortError' }),
    );
    expect(mockFn).toHaveBeenCalledTimes(1);
  });

  // 【補足】次の 2 件: 中断がエラー処理（catch 側）や応答内容判定（shouldRetryOnContent 側）の直前に
  // 起きた場合、onRetry コールバックも警告ログも出さずに AbortError で終わる
  // （UI に「再試行中」と誤表示しないため）。
  it('should not emit onRetry when aborted before catch retry handling', async () => {
    const abortController = new AbortController();
    const onRetry = vi.fn();
    const mockFn = vi.fn().mockImplementation(async () => {
      const error = new Error('Server error') as HttpError;
      error.status = 500;
      abortController.abort();
      throw error;
    });

    const promise = retryWithBackoff(mockFn, {
      maxAttempts: 3,
      initialDelayMs: 100,
      signal: abortController.signal,
      onRetry,
    });

    await expect(promise).rejects.toThrow(
      expect.objectContaining({ name: 'AbortError' }),
    );
    expect(onRetry).not.toHaveBeenCalled();
    expect(runLogger.warn).not.toHaveBeenCalled();
    expect(mockFn).toHaveBeenCalledTimes(1);
  });

  it('should not emit onRetry when aborted before content retry handling', async () => {
    const abortController = new AbortController();
    const onRetry = vi.fn();
    const shouldRetryOnContent = vi.fn().mockImplementation(() => {
      abortController.abort();
      return true;
    });
    const mockFn = vi.fn().mockResolvedValue({});

    const promise = retryWithBackoff(mockFn, {
      maxAttempts: 3,
      initialDelayMs: 100,
      signal: abortController.signal,
      onRetry,
      shouldRetryOnContent,
    });

    await expect(promise).rejects.toThrow(
      expect.objectContaining({ name: 'AbortError' }),
    );
    expect(onRetry).not.toHaveBeenCalled();
    expect(runLogger.warn).not.toHaveBeenCalled();
    expect(shouldRetryOnContent).toHaveBeenCalledTimes(1);
    expect(mockFn).toHaveBeenCalledTimes(1);
  });

  // 【補足】500 エラーが最大試行回数まで続いた場合も onPersistent429 が呼ばれ、
  // フォールバック先モデルで追加の 1 回が実行される。
  it('should trigger fallback for OAuth personal users on persistent 500 errors', async () => {
    const fallbackCallback = vi.fn().mockResolvedValue('gemini-2.5-flash');

    let fallbackOccurred = false;
    const mockFn = vi.fn().mockImplementation(async () => {
      if (!fallbackOccurred) {
        const error: HttpError = new Error('Internal Server Error');
        error.status = 500;
        throw error;
      }
      return 'success';
    });

    const promise = retryWithBackoff(mockFn, {
      maxAttempts: 3,
      initialDelayMs: 100,
      onPersistent429: async (authType?: string, error?: unknown) => {
        fallbackOccurred = true;
        return await fallbackCallback(authType, error);
      },
      authType: AuthType.QODER_BROWSER,
    });

    await vi.runAllTimersAsync();

    await expect(promise).resolves.toBe('success');
    expect(fallbackCallback).toHaveBeenCalledWith(
      AuthType.QODER_BROWSER,
      expect.objectContaining({ status: 500 }),
    );
    // 3 attempts (initial + 2 retries) fail with 500, then fallback triggers, then 1 success
    // （訳）3 回（初回＋再試行 2 回）が 500 で失敗 → フォールバック発動 → 1 回成功、で合計 4 回
    expect(mockFn).toHaveBeenCalledTimes(4);
  });

  // 【補足】モデルが見つからない（404）場合は再試行せず、即座にフォールバックへ進む（呼び出しは計 2 回）。
  it('should trigger fallback for OAuth personal users on ModelNotFoundError', async () => {
    const fallbackCallback = vi.fn().mockResolvedValue(PREVIEW_MODEL);

    let fallbackOccurred = false;
    const mockFn = vi.fn().mockImplementation(async () => {
      if (!fallbackOccurred) {
        throw new ModelNotFoundError('Requested entity was not found.', 404);
      }
      return 'success';
    });

    const promise = retryWithBackoff(mockFn, {
      maxAttempts: 3,
      initialDelayMs: 100,
      onPersistent429: async (authType?: string, error?: unknown) => {
        fallbackOccurred = true;
        return await fallbackCallback(authType, error);
      },
      authType: AuthType.QODER_BROWSER,
    });

    await vi.runAllTimersAsync();

    await expect(promise).resolves.toBe('success');
    expect(fallbackCallback).toHaveBeenCalledWith(
      AuthType.QODER_BROWSER,
      expect.any(ModelNotFoundError),
    );
    expect(mockFn).toHaveBeenCalledTimes(2);
  });

  // 【補足】モデル可用性サービス（ModelAvailabilityService）との連携を検証するグループ。
  // getAvailabilityContext は試行ごとに { service, policy } を返し、ポリシーの stateTransitions に
  // 従ってサービスへ「このモデルは使えない（markTerminal）」等を通知する想定の仕組み。
  // 【注意: 実装との差異】テスト名は「遷移を適用する」「sticky_retry を付ける」と読めるが、
  // 実際のアサーションはいずれも markTerminal / markRetryOncePerTurn が「呼ばれない」ことを確認している。
  // 現在の retry.ts は成功時に service.markHealthy() を呼ぶだけで、失敗時の遷移は適用しない。
  // 【推測】上流（Gemini CLI）由来のテスト名が残り、アサーションだけが現実装に合わせて反転された。
  describe('Availability Context Integration', () => {
    let mockService: ModelAvailabilityService;
    let mockPolicy1: ModelPolicy;
    let mockPolicy2: ModelPolicy;

    beforeEach(() => {
      vi.useRealTimers();
      mockService = createAvailabilityServiceMock();

      mockPolicy1 = {
        model: 'model-1',
        actions: {},
        stateTransitions: {
          terminal: 'terminal',
          transient: 'sticky_retry',
        },
      };

      mockPolicy2 = {
        model: 'model-2',
        actions: {},
        stateTransitions: {
          terminal: 'terminal',
        },
      };
    });

    it('updates availability context per attempt and applies transitions to the correct policy', async () => {
      const error = new TerminalQuotaError(
        'quota exceeded',
        { code: 429, message: 'quota', details: [] },
        10,
      );

      const fn = vi.fn().mockImplementation(async () => {
        throw error; // Always fail with quota （常にクォータエラーで失敗）
      });

      const onPersistent429 = vi
        .fn()
        .mockResolvedValueOnce('model-2') // First fallback success （1 回目のフォールバックは成功）
        .mockResolvedValueOnce(null); // Second fallback fails (give up) （2 回目は失敗＝諦める）

      // Context provider returns policy1 first, then policy2
      // （訳）コンテキスト提供関数は 1 回目に policy1、2 回目に policy2 を返す
      const getContext = vi
        .fn()
        .mockReturnValueOnce({ service: mockService, policy: mockPolicy1 })
        .mockReturnValueOnce({ service: mockService, policy: mockPolicy2 });

      await expect(
        retryWithBackoff(fn, {
          maxAttempts: 3,
          initialDelayMs: 1,
          getAvailabilityContext: getContext,
          onPersistent429,
          authType: AuthType.QODER_BROWSER,
        }),
      ).rejects.toThrow(TerminalQuotaError);

      // Verify failures
      // （訳）失敗時の通知を検証する
      expect(mockService.markTerminal).not.toHaveBeenCalled();
      expect(mockService.markTerminal).not.toHaveBeenCalled();

      // Verify sequences
      // （訳）呼び出し順序を検証する
      // 【補足】このコメントの後に検証コードは無い（順序の検証は実装されていない）。
    });

    it('marks sticky_retry after retries are exhausted for transient failures', async () => {
      const transientError = new RetryableQuotaError(
        'transient error',
        { code: 429, message: 'transient', details: [] },
        0,
      );

      const fn = vi.fn().mockRejectedValue(transientError);

      const getContext = vi
        .fn()
        .mockReturnValue({ service: mockService, policy: mockPolicy1 });

      vi.useFakeTimers();
      const promise = retryWithBackoff(fn, {
        maxAttempts: 3,
        getAvailabilityContext: getContext,
        initialDelayMs: 1,
        maxDelayMs: 1,
      }).catch((err) => err);

      await vi.runAllTimersAsync();
      const result = await promise;
      expect(result).toBe(transientError);

      expect(fn).toHaveBeenCalledTimes(3);
      expect(mockService.markRetryOncePerTurn).not.toHaveBeenCalled();
      expect(mockService.markRetryOncePerTurn).not.toHaveBeenCalled();
      expect(mockService.markTerminal).not.toHaveBeenCalled();
    });

    it('maps different failure kinds to correct terminal reasons', async () => {
      const quotaError = new TerminalQuotaError(
        'quota',
        { code: 429, message: 'q', details: [] },
        10,
      );
      const notFoundError = new ModelNotFoundError('not found', 404);
      const genericError = new Error('unknown error');

      const fn = vi
        .fn()
        .mockRejectedValueOnce(quotaError)
        .mockRejectedValueOnce(notFoundError)
        .mockRejectedValueOnce(genericError);

      const policy: ModelPolicy = {
        model: 'model-1',
        actions: {},
        stateTransitions: {
          terminal: 'terminal', // from quotaError （quotaError に対応）
          not_found: 'terminal', // from notFoundError （notFoundError に対応）
          unknown: 'terminal', // from genericError （genericError に対応）
        },
      };

      const getContext = vi
        .fn()
        .mockReturnValue({ service: mockService, policy });

      // Run for quotaError
      // （訳）quotaError のケースを実行する（maxAttempts: 1 なので 1 回で終わる）
      await retryWithBackoff(fn, {
        maxAttempts: 1,
        getAvailabilityContext: getContext,
      }).catch(() => {});
      expect(mockService.markTerminal).not.toHaveBeenCalled();
    });
  });
});

// 【補足】isStaleConnectionError(): 再利用中の HTTP 接続（keep-alive のコネクションプール）が
// 相手側で既に閉じられていたことを示すエラーかを判定する。true なら呼び出し側は接続プールを作り直す。
// undici（Node.js 標準 fetch の実装）の UND_ERR_SOCKET、特定の文言、ECONNRESET/EPIPE を対象とし、
// DNS 失敗などの無関係なエラーは false。
describe('isStaleConnectionError', () => {
  it('recognizes undici mid-stream peer closes so pools get recycled', () => {
    const error = Object.assign(new Error('other side closed'), {
      name: 'SocketError',
      code: 'UND_ERR_SOCKET',
    });

    expect(isStaleConnectionError(error)).toBe(true);
  });

  it.each(['other side closed', 'socket connection was closed unexpectedly'])(
    'recognizes the socket close wording %s without an error code',
    (message) => {
      expect(isStaleConnectionError(new Error(message))).toBe(true);
    },
  );

  it.each(['ECONNRESET', 'EPIPE'])('still recognizes %s', (code) => {
    expect(
      isStaleConnectionError(Object.assign(new Error('reset'), { code })),
    ).toBe(true);
  });

  it('leaves unrelated failures alone', () => {
    expect(isStaleConnectionError(new Error('model refused'))).toBe(false);
    expect(
      isStaleConnectionError(
        Object.assign(new Error('dns lookup failed'), { code: 'ENOTFOUND' }),
      ),
    ).toBe(false);
  });
});
