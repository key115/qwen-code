/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { getErrorMessage } from './errors.js';
import { type HttpError } from './httpErrors.js';

// 【補足】このファイルの役割: errors.ts の getErrorMessage() が、undici（Node.js の fetch 実装）の
// タイムアウトエラーや Error でない値（plain object）からも適切なメッセージを取り出せるかを検証する。
// getErrorMessage() は LLM API 呼び出し失敗などをユーザーに表示する多くの箇所で使われる汎用関数。

describe('getErrorMessage with timeout errors', () => {
  // 【補足】Error のインスタンスではなく、message プロパティを持つだけの普通のオブジェクトでも
  // "[object Object]" ではなく message を返すことを確認する。
  it('should handle undici HeadersTimeoutError correctly', () => {
    // Simulate what undici might throw if it's not a proper Error instance
    // or has a specific code.
    // undici が「正しい Error インスタンスではない値」や「特定の code を持つ値」を投げた場合を模擬する。
    const timeoutError = {
      name: 'HeadersTimeoutError',
      code: 'UND_ERR_HEADERS_TIMEOUT',
      message: 'Headers timeout error',
    };

    // If it's a plain object, getErrorMessage might struggle if it expects an Error
    // plain object の場合、Error を前提にした getErrorMessage はうまく扱えないかもしれない。
    const message = getErrorMessage(timeoutError);
    // Based on existing implementation:
    // friendlyError = toFriendlyError(timeoutError) -> returns timeoutError
    // if (friendlyError instanceof Error) -> false
    // return String(friendlyError) -> "[object Object]"
    //
    // 日本語
    // 既存実装に基づく流れ:
    // friendlyError = toFriendlyError(timeoutError) → timeoutError がそのまま返る
    // friendlyError instanceof Error → false
    // String(friendlyError) を返す → "[object Object]"
    // 【注意: 実装との差異】上の説明は古い実装の話。現在の getErrorMessage() は instanceof Error の後に
    // 「message が文字列のオブジェクトなら message を返す」分岐があるため、下の期待値どおり
    // 'Headers timeout error' が返る（このテストはその改善を固定する回帰テスト）。

    expect(message).toBe('Headers timeout error');
  });

  // 【補足】本物の Error に name / status / code を後付けしたケース。status 504 があっても
  // 変換されず message がそのまま返ることを確認する。`as HttpError` は型アサーション
  // （Java のキャストに近いが実行時チェックは無い）で、プロパティ代入を型チェックに通すためのもの。
  it('should handle undici HeadersTimeoutError as an Error instance', () => {
    const error = new Error('Headers timeout error');
    (error as HttpError).name = 'HeadersTimeoutError';
    (error as HttpError).status = 504; // simulate status for test （テスト用に HTTP ステータスを模擬）
    (error as HttpError & { code?: string }).code = 'UND_ERR_HEADERS_TIMEOUT';

    const message = getErrorMessage(error);
    expect(message).toBe('Headers timeout error');
  });

  // 【補足】message を持たないオブジェクトは String() 変換の結果（"[object Object]"）にフォールバックする。
  it('should return String representation for objects without a message property', () => {
    const error = { some: 'other', object: 123 };
    const message = getErrorMessage(error);
    expect(message).toBe('[object Object]');
  });
});
