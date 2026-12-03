/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: subagents/types.ts で定義されるサブエージェント用の例外クラス SubagentError と
// エラーコード列挙 SubagentErrorCode の単体テスト。サブエージェント定義の読み込み・作成・検証で失敗したとき
// （subagents/subagent-manager.ts 等）に投げられ、呼び出し側は code でエラー種別を判別する。
import { describe, it, expect } from 'vitest';
import { SubagentError, SubagentErrorCode } from './types.js';

describe('SubagentError', () => {
  it('should create error with message and code', () => {
    const error = new SubagentError('Test error', SubagentErrorCode.NOT_FOUND);

    expect(error).toBeInstanceOf(Error);
    // 【補足】Error を継承していること（instanceof）と、name が 'SubagentError' に設定されていることを確認する。
    // TypeScript で Error を継承すると name が既定の 'Error' のままになりやすいので明示的に検証している。
    expect(error.name).toBe('SubagentError');
    expect(error.message).toBe('Test error');
    expect(error.code).toBe(SubagentErrorCode.NOT_FOUND);
    expect(error.subagentName).toBeUndefined();
  });

  it('should create error with subagent name', () => {
    const error = new SubagentError(
      'Test error',
      SubagentErrorCode.INVALID_CONFIG,
      'test-agent',
      // 【補足】エラーコードは文字列 enum。ログや外部への応答に文字列がそのまま出るため、値が変わらないことを固定する。
    );

    expect(error.subagentName).toBe('test-agent');
  });

  it('should have correct error codes', () => {
    expect(SubagentErrorCode.NOT_FOUND).toBe('NOT_FOUND');
    expect(SubagentErrorCode.ALREADY_EXISTS).toBe('ALREADY_EXISTS');
    expect(SubagentErrorCode.INVALID_CONFIG).toBe('INVALID_CONFIG');
    expect(SubagentErrorCode.INVALID_NAME).toBe('INVALID_NAME');
    expect(SubagentErrorCode.FILE_ERROR).toBe('FILE_ERROR');
    expect(SubagentErrorCode.VALIDATION_ERROR).toBe('VALIDATION_ERROR');
    expect(SubagentErrorCode.TOOL_NOT_FOUND).toBe('TOOL_NOT_FOUND');
  });
});
