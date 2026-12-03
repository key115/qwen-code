/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createEmptyLoadedSettings } from '../test-utils/config.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Config } from '../config/config.js';
import fs from 'node:fs';
import {
  setSimulate429,
  disableSimulationAfterFallback,
  shouldSimulate429,
  resetRequestCounter,
} from './testUtils.js';
import { retryWithBackoff } from './retry.js';
import { AuthType } from '@qwen-code/resource';
// Import the new types (Assuming this test file is in packages/core/src/utils/)
// 新しい型を import する（このテストファイルが packages/core/src/utils/ にある前提のコメント。
// 現在の配置は packages/harness/core/src/utils/）
import type { FallbackModelHandler } from '../fallback/types.js';
import type { GoogleApiError } from './googleErrors.js';
import { type HttpError } from './httpErrors.js';
import { TerminalQuotaError } from './googleQuotaErrors.js';

// 【補足】このファイルの役割: 「モデルのフォールバック（クォータ超過時に別モデルへ切り替えて再試行）」に関する
// 結合テスト。主な対象は retry.ts の retryWithBackoff() の onPersistent429 コールバックと、
// config.ts の Config.setFallbackModelHandler()（ハンドラの登録口）。
// retryWithBackoff は LLM API 呼び出し（packages/harness/core/src/core 配下のクライアント等）を包み、
// 429/5xx などで指数バックオフ再試行を行う。回復不能なクォータ超過（TerminalQuotaError）や
// 再試行を使い切った場合に onPersistent429 を呼び、戻り値が truthy（＝代替モデルが用意できた）なら
// 試行回数をリセットして再試行、falsy ならエラーを投げる。
// 末尾のテストは testUtils.ts（429 を擬似発生させるテスト用ユーティリティ）自体の検証。

const FALLBACK_MODEL = 'lite';

// 【補足】Config のコンストラクタが targetDir の存在確認（existsSync / statSync）をするため、
// node:fs をモジュールごとモック化し、beforeEach で「存在するディレクトリ」として振る舞わせる。
vi.mock('node:fs');

// Update the description to reflect that this tests the retry utility's integration
// （このテストがリトライユーティリティとの結合を検証していることが分かるよう、describe の説明を更新した、というメモ）
describe('Retry Utility Fallback Integration', () => {
  let config: Config;
  let mockGoogleApiError: GoogleApiError;

  beforeEach(() => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.statSync).mockReturnValue({
      isDirectory: () => true,
    } as fs.Stats);
    config = new Config({
      loadedSettings: createEmptyLoadedSettings(),
      sessionId: 'test-session',
      targetDir: '/test',
      debugMode: false,
      cwd: '/test',
      model: 'gemini-2.5-pro',
    });
    mockGoogleApiError = {
      code: 429,
      message: 'mock error',
      details: [],
    };

    // Reset simulation state for each test
    // テストごとに 429 擬似発生（simulation）の状態をリセットする
    setSimulate429(false);
    resetRequestCounter();
  });

  // This test validates the Config's ability to store and execute the handler contract.
  // このテストは、Config がハンドラ（の契約＝関数の型）を保持し、実行できることを検証する。
  // 【補足】FallbackModelHandler は (失敗したモデル, 代替モデル, エラー) を受け取り、
  // 'retry_always' などの「次にどうするか（intent）」を返す非同期関数。通常は CLI 側が
  // ユーザーへの確認ダイアログ等を実装して登録する。
  it('should execute the injected FallbackHandler contract correctly', async () => {
    // Set up a minimal handler for testing, ensuring it matches the new type.
    // 新しい型に合致する、テスト用の最小限のハンドラを用意する
    const fallbackHandler: FallbackModelHandler = async () => 'retry_always';

    // Use the generalized setter
    // 汎用化されたセッターで登録する
    config.setFallbackModelHandler(fallbackHandler);

    // Call the handler directly via the config property
    // config のプロパティ経由でハンドラを直接呼び出す（`!` は「undefined ではない」と TS に伝える非 null アサーション）
    const result = await config.fallbackModelHandler!(
      'gemini-2.5-pro',
      FALLBACK_MODEL,
      new Error('test'),
    );

    // Verify it returns the correct intent
    // 正しい intent（意図）が返ることを確認する
    expect(result).toBe('retry_always');
  });

  // This test validates the retry utility's logic for triggering the callback.
  // このテストは、リトライユーティリティがコールバックを呼び出すロジックを検証する。
  // 【補足】流れ: 1 回目 TerminalQuotaError → onPersistent429 が true を返す → 試行回数リセットして再試行
  //   → 2 回目も TerminalQuotaError → 再びコールバック → 再試行 → 3 回目で成功。
  // そのため API 呼び出しは計 3 回（maxAttempts: 2 を超えても、フォールバック成功でリセットされる）。
  it('should trigger onPersistent429 on TerminalQuotaError for OAuth users', async () => {
    let fallbackCalled = false;

    const mockApiCall = vi
      .fn()
      .mockRejectedValueOnce(
        new TerminalQuotaError('Daily limit', mockGoogleApiError),
      )
      .mockRejectedValueOnce(
        new TerminalQuotaError('Daily limit', mockGoogleApiError),
      )
      .mockResolvedValueOnce('success after fallback');

    const mockPersistent429Callback = vi.fn(async (_authType?: string) => {
      fallbackCalled = true;
      return true;
    });

    const result = await retryWithBackoff(mockApiCall, {
      maxAttempts: 2,
      initialDelayMs: 1,
      maxDelayMs: 10,
      onPersistent429: mockPersistent429Callback,
      authType: AuthType.QODER_BROWSER,
    });

    expect(fallbackCalled).toBe(true);
    expect(mockPersistent429Callback).toHaveBeenCalledWith(
      AuthType.QODER_BROWSER,
      expect.any(TerminalQuotaError),
    );
    expect(result).toBe('success after fallback');
    expect(mockApiCall).toHaveBeenCalledTimes(3);
  });

  // 【補足】HTTP 499（クライアント側切断などで返る非標準ステータス）も再試行対象として扱われ、
  // maxAttempts を使い切ったときに onPersistent429 が 1 回呼ばれること。コールバックが null を返す
  // （＝代替モデルなし）ので、最終的に元のエラーが投げられる。
  it('should trigger onPersistent429 when HTTP 499 persists through all retry attempts', async () => {
    let fallbackCalled = false;
    const mockError: HttpError = new Error('Simulated 499 error');
    mockError.status = 499;

    const mockApiCall = vi.fn().mockRejectedValue(mockError); // Always fail with 499 （常に 499 で失敗させる）

    const mockPersistent429Callback = vi.fn(async (_authType?: string) => {
      fallbackCalled = true;
      // In a real scenario, this would change the model being called by mockApiCall
      // or similar, but for the test we just need to see if it's called.
      // We return null to stop retrying after the fallback attempt in this test.
      //
      // 日本語
      // 実際のシナリオでは、ここで mockApiCall などが呼び出すモデルを切り替えるが、
      // テストでは呼ばれたかどうかだけ分かればよい。
      // このテストではフォールバック試行後に再試行を止めるため null を返す。
      return null;
    });

    const promise = retryWithBackoff(mockApiCall, {
      maxAttempts: 2,
      initialDelayMs: 1,
      maxDelayMs: 10,
      onPersistent429: mockPersistent429Callback,
      authType: AuthType.QODER_BROWSER,
    });

    await expect(promise).rejects.toThrow('Simulated 499 error');
    expect(fallbackCalled).toBe(true);
    expect(mockPersistent429Callback).toHaveBeenCalledTimes(1);
  });

  // 【注意: 実装との差異】テスト名は「API キー利用者では onPersistent429 を呼ばない」だが、実際の期待値は
  // fallbackCallback が 1 回呼ばれること（toHaveBeenCalledTimes(1)）であり、authType も OAuth 系の
  // QODER_BROWSER のまま（行末コメントの "API key auth type" とも食い違う）。現在の retryWithBackoff は
  // authType で分岐せず、TerminalQuotaError なら常にコールバックを呼ぶ。実際に検証しているのは
  // 「コールバックが falsy（vi.fn() の既定戻り値 undefined）を返すと再試行せず即座にエラーを投げる」こと。
  it('should not trigger onPersistent429 for API key users', async () => {
    const fallbackCallback = vi.fn();

    const mockApiCall = vi
      .fn()
      .mockRejectedValueOnce(
        new TerminalQuotaError('Daily limit', mockGoogleApiError),
      );

    const promise = retryWithBackoff(mockApiCall, {
      maxAttempts: 2,
      initialDelayMs: 1,
      maxDelayMs: 10,
      onPersistent429: fallbackCallback,
      authType: AuthType.QODER_BROWSER, // API key auth type （API キー認証の種別、というコメントだが値は QODER_BROWSER）
    });

    await expect(promise).rejects.toThrow('Daily limit');
    expect(fallbackCallback).toHaveBeenCalledTimes(1);
    expect(mockApiCall).toHaveBeenCalledTimes(1);
  });

  // This test validates the test utilities themselves.
  // このテストはテスト用ユーティリティ（testUtils.ts）自体を検証する。
  it('should properly disable simulation state after fallback (Test Utility)', () => {
    // Enable simulation
    // 429 擬似発生を有効にする
    setSimulate429(true);

    // Verify simulation is enabled
    // 有効になったことを確認する
    expect(shouldSimulate429()).toBe(true);

    // Disable simulation after fallback
    // フォールバック後の状態として擬似発生を無効にする
    disableSimulationAfterFallback();

    // Verify simulation is now disabled
    // 無効になったことを確認する
    expect(shouldSimulate429()).toBe(false);
  });
});
