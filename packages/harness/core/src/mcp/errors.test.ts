/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SdkErrorCode } from '@modelcontextprotocol/client';
import { isStructuredTimeoutError } from './errors.js';

// 【補足】このファイルの役割: ./errors.ts の isStructuredTimeoutError() を検証する。
// MCP 操作の失敗が「タイムアウト」かどうかを、エラーの name / code（構造化された情報）だけで
// 判定する関数。結果は errors.ts 内でテレメトリ属性 mcp_operation_outcome の分類に使われる。
// メッセージ文字列の部分一致で推測しないこと、中断（AbortError）と区別することが重要。

describe('MCP timeout classification', () => {
  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // SDK のタイムアウトコード、Node.js の ETIMEDOUT、undici（Node 組み込み fetch）の各種
  // タイムアウトコードなど、すべてタイムアウトと判定されること。%j は引数を JSON 表示する書式。
  it.each([
    { name: 'TimeoutError' },
    { code: SdkErrorCode.RequestTimeout },
    { code: 'ETIMEDOUT' },
    { code: 'UND_ERR_CONNECT_TIMEOUT' },
    { code: 'UND_ERR_HEADERS_TIMEOUT' },
    { code: 'UND_ERR_BODY_TIMEOUT' },
    { code: 'ERR_MCP_REQUEST_TIMEOUT' },
  ])('recognizes structured timeout %j', (error) => {
    expect(isStructuredTimeoutError(error)).toBe(true);
  });

  // 【補足】誤判定の防止: 'timeout' という文言を含むだけのエラー、接続切断、ユーザーによる中断
  // （AbortError）はタイムアウト扱いしない。
  it('does not infer a timeout from message text or cancellation', () => {
    expect(
      isStructuredTimeoutError(new Error('timeout in server response')),
    ).toBe(false);
    expect(isStructuredTimeoutError({ code: SdkErrorCode.ConnectionClosed })).toBe(
      false,
    );
    expect(
      isStructuredTimeoutError(new DOMException('cancelled', 'AbortError')),
    ).toBe(false);
  });

  // 【補足】error.cause を辿って判定するため、cause が自分自身を指す循環でも無限ループしないこと。
  it('handles cyclic cause chains without hanging', () => {
    const error = new Error('connection failed');
    error.cause = error;
    expect(isStructuredTimeoutError(error)).toBe(false);
  });
});
