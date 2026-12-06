/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { semanticNumber } from './semanticNumber.js';

// 【補足】このファイルの役割: semanticNumber.ts の semanticNumber() のテスト。
// semanticBoolean() の数値版で、zod スキーマに「'42' や '-5'、'3.14' のような数値文字列を
// number に変換する」前処理を付ける。agents/registry/agentLoader.ts などで使われる。
// 数値にならない文字列・空文字列・真偽値は拒否する（空文字列が 0 に化けるのを防ぐ）。
describe('semanticNumber', () => {
  const schema = z.object({ count: semanticNumber() });

  it('accepts a number', () => {
    expect(schema.parse({ count: 42 })).toEqual({ count: 42 });
  });

  it('coerces integer string', () => {
    expect(schema.parse({ count: '42' })).toEqual({ count: 42 });
  });

  it('coerces negative integer string', () => {
    expect(schema.parse({ count: '-5' })).toEqual({ count: -5 });
  });

  it('coerces float string', () => {
    expect(schema.parse({ count: '3.14' })).toEqual({ count: 3.14 });
  });

  it('rejects non-numeric strings', () => {
    expect(() => schema.parse({ count: 'abc' })).toThrow();
  });

  it('rejects empty string', () => {
    expect(() => schema.parse({ count: '' })).toThrow();
  });

  it('rejects boolean', () => {
    expect(() => schema.parse({ count: true })).toThrow();
  });

  // 【補足】内側のスキーマを差し替えて optional()（省略可）や default()（既定値）と組み合わせられることを確認。
  it('works with optional()', () => {
    const optSchema = z.object({
      count: semanticNumber(z.number().optional()),
    });
    expect(optSchema.parse({ count: undefined })).toEqual({
      count: undefined,
    });
    expect(optSchema.parse({ count: '10' })).toEqual({ count: 10 });
    expect(optSchema.parse({})).toEqual({});
  });

  it('works with default()', () => {
    const defSchema = z.object({
      count: semanticNumber(z.number().default(0)),
    });
    expect(defSchema.parse({})).toEqual({ count: 0 });
    expect(defSchema.parse({ count: '99' })).toEqual({ count: 99 });
  });
});
