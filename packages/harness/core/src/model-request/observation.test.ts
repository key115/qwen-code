/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  modelRequestObservationError,
  observationWaitFailureStatus,
} from './observation.js';

// 【補足】このファイルの役割: model-request/observation.ts のテスト。
// モデルリクエストの観測（observation: ログ・テレメトリ用の計測記録）に載せるエラー情報が
// 「元の Error を保持しない」「API キー等の機密を含まない」「異常なオブジェクトでも例外を投げない」
// ことを確認する。観測処理が本処理（モデル呼び出し）を壊したり、ログに機密が漏れたりするのを防ぐための回帰テスト。
// 本体は core/model-request-execution.ts から呼ばれる。

describe('model request observation diagnostics', () => {
  // 【補足】modelRequestObservationError の正規化を検証する:
  //   1. cause チェーン（error → cause → error …の循環参照）でも無限ループせず、cause は 1 段だけ記録される
  //   2. providerError のコード（50001）とステータス（503）がトップレベルに取り出される
  //   3. cause のメッセージに含まれる api_key の値（secret-value）が結果の JSON に出ない（マスキング）
  //   4. statusCode プロパティだけの Error でも status_code が取れる
  //   5. 全プロパティアクセスで例外を投げる Proxy（敵対的オブジェクト）を渡しても throw しない
  it('normalizes bounded causes without retaining errors or secrets', () => {
    const cause = Object.assign(
      new Error('{"api_key":"secret-value","message":"connection failed"}'),
      { code: 'ECONNRESET' },
    );
    const error = Object.assign(
      new Error('wrapped request failure', { cause }),
      {
        providerError: { code: 50001, statusCode: 503 },
      },
    );
    // 【補足】わざと循環参照（error.cause = cause, cause.cause = error）を作る。seen による打ち切りの確認用。
    cause.cause = error;
    const result = modelRequestObservationError(error);
    expect(result).toMatchObject({
      error_type: 'Error',
      error_code: '50001',
      status_code: 503,
      error_causes: [{ error_code: 'ECONNRESET' }],
    });
    expect(JSON.stringify(result)).not.toContain('secret-value');
    expect(result['error_causes']).toHaveLength(1);
    expect(
      modelRequestObservationError(
        Object.assign(new Error('Client request failed'), { statusCode: 503 }),
      )['status_code'],
    ).toBe(503);
    expect(() =>
      modelRequestObservationError(
        new Proxy(
          {},
          {
            get() {
              throw error;
            },
          },
        ),
      ),
    ).not.toThrow();
  });

  // 【補足】observationWaitFailureStatus（待機失敗を 'failed' / 'aborted' に分類する関数）の検証。
  // cause の getter が例外を投げても分類処理自体は失敗せず 'failed' を返し、元のエラー（message）も
  // 書き換えないこと、そして AbortError（中断）は 'aborted' に分類されることを確認する。
  it('contains abort-classification failures without replacing the original error', () => {
    const original = new Error('request failed');
    Object.defineProperty(original, 'cause', {
      get() {
        throw new Error('diagnostic getter failed');
      },
    });
    expect(observationWaitFailureStatus(original)).toBe('failed');
    expect(original.message).toBe('request failed');
    expect(
      observationWaitFailureStatus(new DOMException('stopped', 'AbortError')),
    ).toBe('aborted');
  });
});
