/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getErrorMessage } from './errorMessage.js';

// 【補足】このファイルの役割:
// - errorMessage.ts の getErrorMessage() が、JSON-RPC 形式のエラーオブジェクト（ACP 通信で qwen CLI から
//   返るエラー）から、詳細メッセージ data.details を取り出せることを検証する。
// - 汎用の message だけでなく details を表示できないと、ユーザーには「Internal error」のような
//   役に立たない文言しか見えなくなる。そのための回帰テスト。
describe('getErrorMessage', () => {
  // 【補足】トップレベルの data.details が文字列で、message が無い場合は details をそのまま返す。
  it('extracts detailed message from top-level data.details string', () => {
    expect(
      getErrorMessage({
        data: {
          details: 'Detailed error from backend',
        },
      }),
    ).toBe('Detailed error from backend');
  });

  // 【補足】{ error: { data: { details: { message } } } } のように、エラーが 1 段ネストされ、
  // details がさらにオブジェクトになっている形からも中の message を取り出せることを確認する。
  it('extracts detailed message from nested error.data.details.message', () => {
    expect(
      getErrorMessage({
        error: {
          data: {
            details: {
              message: 'Nested detailed error message',
            },
          },
        },
      }),
    ).toBe('Nested detailed error message');
  });
});
