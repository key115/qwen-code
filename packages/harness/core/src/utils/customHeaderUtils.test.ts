/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: customHeaderUtils.ts の parseCustomHeaders() の単体テスト。
// "Name: value, Name2: value2" 形式の文字列（環境変数や設定で指定するカスタム HTTP ヘッダー）を
// { Name: 'value', Name2: 'value2' } のオブジェクトに変換する処理を検証する。
// 主な仕様: コロンの無い項目・名前が空の項目・空項目は無視、前後の空白は trim、値の中のコロンやカンマは保持、ヘッダー名の大文字小文字は変えない。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parseCustomHeaders } from './customHeaderUtils.js';

describe('parseCustomHeaders', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('should return an empty object if input is undefined', () => {
    expect(parseCustomHeaders(undefined)).toEqual({});
  });

  it('should return an empty object if input is empty string', () => {
    expect(parseCustomHeaders('')).toEqual({});
  });

  it('should parse a single header correctly', () => {
    const input = 'Authorization: Bearer abc123';
    expect(parseCustomHeaders(input)).toEqual({
      Authorization: 'Bearer abc123',
    });
  });

  it('should parse multiple headers separated by commas', () => {
    const input =
      'Authorization: Bearer abc123, Content-Type: application/json';
    expect(parseCustomHeaders(input)).toEqual({
      Authorization: 'Bearer abc123',
      'Content-Type': 'application/json',
    });
  });

  it('should ignore entries without colon', () => {
    const input = 'Authorization Bearer abc123, Content-Type: application/json';
    expect(parseCustomHeaders(input)).toEqual({
      'Content-Type': 'application/json',
    });
  });

  it('should trim whitespace around names and values', () => {
    const input =
      '  Authorization  :   Bearer abc123  ,  Content-Type : application/json  ';
    expect(parseCustomHeaders(input)).toEqual({
      Authorization: 'Bearer abc123',
      'Content-Type': 'application/json',
    });
  });

  // 【補足】最初のコロンだけを名前と値の区切りにするので、値の中のコロン（value:with:colons）はそのまま残る。
  it('should handle headers with colons in the value', () => {
    const input = 'X-Custom: value:with:colons, Authorization: Bearer xyz';
    expect(parseCustomHeaders(input)).toEqual({
      'X-Custom': 'value:with:colons',
      Authorization: 'Bearer xyz',
    });
  });

  it('should skip headers with empty name', () => {
    const input = ': no-name, Authorization: Bearer abc';
    expect(parseCustomHeaders(input)).toEqual({
      Authorization: 'Bearer abc',
    });
  });

  it('should skip completely empty entries', () => {
    const input = ', , Authorization: Bearer abc';
    expect(parseCustomHeaders(input)).toEqual({
      Authorization: 'Bearer abc',
    });
  });

  it('should handle Authorization Bearer with different casing', () => {
    const input = 'authorization: Bearer token123';
    expect(parseCustomHeaders(input)).toEqual({
      authorization: 'Bearer token123',
    });
  });

  // 【補足】カンマは項目区切りだが、「次の項目が Name: の形をしていない」カンマは値の一部として扱う。
  // 例: 'X-Header: value,with,commas' の with / commas はコロンを含まないので値に含まれる。
  it('should handle values with commas correctly', () => {
    const input = 'X-Header: value,with,commas, Authorization: Bearer abc';
    expect(parseCustomHeaders(input)).toEqual({
      'X-Header': 'value,with,commas',
      Authorization: 'Bearer abc',
    });
  });
});
