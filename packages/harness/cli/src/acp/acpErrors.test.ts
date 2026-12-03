/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { getAcpErrorMessage } from './acpErrors.js';

// 【補足】このファイルの役割: acpErrors.ts の getAcpErrorMessage() のユニットテスト。
// この関数は ACP（Agent Client Protocol）クライアント（Zed などの IDE）へ返すエラー文言を作るもので、
// acpServer.ts（JSON-RPC の RequestError 生成）と acpSessionHost.ts（プロンプト処理失敗時）から呼ばれる。
// LLM プロバイダー（特に Google API）のエラーは JSON 文字列がそのまま Error.message に入っていることが多く、
// IDE にそのまま出すと読みにくいため、内側の message を取り出せるかを形式ごとに確認する。
// 【補足】`.js` 拡張子で import しているのは ESM の規約（実体は acpErrors.ts。ビルド後の .js を指す書き方）。
describe('getAcpErrorMessage', () => {
  it('should return plain error message', () => {
    expect(getAcpErrorMessage(new Error('plain error'))).toBe('plain error');
  });

  it('should parse simple JSON error response', () => {
    const json = JSON.stringify({ error: { message: 'json error' } });
    expect(getAcpErrorMessage(new Error(json))).toBe('json error');
  });

  // 【補足】message の中にさらに JSON 文字列が入った「二重エンコード」のケース。再帰的にほどけることを確認する。
  it('should parse double-encoded JSON error response', () => {
    const innerJson = JSON.stringify({ error: { message: 'nested error' } });
    const outerJson = JSON.stringify({ error: { message: innerJson } });
    expect(getAcpErrorMessage(new Error(outerJson))).toBe('nested error');
  });

  it('should parse array-style JSON error response', () => {
    const json = JSON.stringify([{ error: { message: 'array error' } }]);
    expect(getAcpErrorMessage(new Error(json))).toBe('array error');
  });

  it('should parse JSON with top-level message field', () => {
    const json = JSON.stringify({ message: 'top-level message' });
    expect(getAcpErrorMessage(new Error(json))).toBe('top-level message');
  });

  it('should handle JSON with trailing newline', () => {
    const json = JSON.stringify({ error: { message: 'newline error' } }) + '\n';
    expect(getAcpErrorMessage(new Error(json))).toBe('newline error');
  });

  // 【補足】`{` で始まり `}` で終わるが JSON として不正な文字列でも例外にならず、元の文字列を返すこと。
  it('should return original message if JSON parsing fails', () => {
    const invalidJson = '{ not-json }';
    expect(getAcpErrorMessage(new Error(invalidJson))).toBe(invalidJson);
  });
});
