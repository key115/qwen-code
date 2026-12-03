/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: malformed-tool-use.ts のヘルパーを検証するテスト。
// モデルが解析不能なツール呼び出し（malformed tool use）を返したときのエラー型と、
// 自動再試行を無効化する環境変数の解釈を確認する。
import { afterEach, describe, expect, it } from 'vitest';
import {
  isMalformedToolUseRetryDisabled,
  MALFORMED_TOOL_USE_RETRY_DISABLE_ENV,
  MalformedToolUseError,
  MalformedToolUseExhaustedError,
} from './malformed-tool-use.js';

describe('malformed tool use helpers', () => {
  // 【補足】テスト中に環境変数（process.env）を書き換えるため、元の値を退避しておき、
  // afterEach（各テスト後のフック）で元に戻す。戻さないと他のテストに影響が漏れる。
  const originalDisableValue =
    process.env[MALFORMED_TOOL_USE_RETRY_DISABLE_ENV];

  afterEach(() => {
    if (originalDisableValue === undefined) {
      delete process.env[MALFORMED_TOOL_USE_RETRY_DISABLE_ENV];
    } else {
      process.env[MALFORMED_TOOL_USE_RETRY_DISABLE_ENV] = originalDisableValue;
    }
  });

  // 【補足】エラーオブジェクトの code / error_code が安定した文字列であり、retryable=false
  // （汎用リトライ機構では再試行しない）であることを確認する。呼び出し側がこの値で分岐するため、変わると困る。
  it('uses stable non-retryable error codes', () => {
    expect(new MalformedToolUseError()).toMatchObject({
      code: 'MALFORMED_TOOL_USE',
      error_code: 'MALFORMED_TOOL_USE',
      retryable: false,
    });
    expect(new MalformedToolUseExhaustedError()).toMatchObject({
      code: 'MALFORMED_TOOL_USE_EXHAUSTED',
      error_code: 'MALFORMED_TOOL_USE_EXHAUSTED',
      retryable: false,
    });
  });

  // 【補足】環境変数が未設定なら false、'true' なら true、解釈できない値なら false になることを確認する。
  // 不正な値で誤って再試行が無効化されないようにするため。
  it('parses only valid boolean escape-hatch values', () => {
    delete process.env[MALFORMED_TOOL_USE_RETRY_DISABLE_ENV];
    expect(isMalformedToolUseRetryDisabled()).toBe(false);
    process.env[MALFORMED_TOOL_USE_RETRY_DISABLE_ENV] = 'true';
    expect(isMalformedToolUseRetryDisabled()).toBe(true);
    process.env[MALFORMED_TOOL_USE_RETRY_DISABLE_ENV] = 'invalid';
    expect(isMalformedToolUseRetryDisabled()).toBe(false);
  });
});
