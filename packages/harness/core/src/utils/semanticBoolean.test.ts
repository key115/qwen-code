/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { semanticBoolean } from './semanticBoolean.js';

// 【補足】このファイルの役割: semanticBoolean.ts の semanticBoolean() のテスト。
// semanticBoolean() は zod（TypeScript 向けのスキーマ検証ライブラリ）のスキーマを包み、
// 文字列 'true' / 'false' を真偽値に変換してから検証する前処理（preprocess）を付ける。
// LLM やフロントマター（Markdown 先頭の YAML 設定）では真偽値が文字列で来ることがあるため、
// agents/registry/agentLoader.ts などのエージェント定義読み込みで使われる。
// 'yes' や 1 のような曖昧な値は受け付けない（意図しない true/false 解釈を避ける）。
describe('semanticBoolean', () => {
  const schema = z.object({ flag: semanticBoolean() });

  it('accepts true boolean', () => {
    expect(schema.parse({ flag: true })).toEqual({ flag: true });
  });

  it('accepts false boolean', () => {
    expect(schema.parse({ flag: false })).toEqual({ flag: false });
  });

  it('coerces "true" string to true', () => {
    expect(schema.parse({ flag: 'true' })).toEqual({ flag: true });
  });

  it('coerces "false" string to false', () => {
    expect(schema.parse({ flag: 'false' })).toEqual({ flag: false });
  });

  it('rejects other strings', () => {
    expect(() => schema.parse({ flag: 'yes' })).toThrow();
  });

  it('rejects numbers', () => {
    expect(() => schema.parse({ flag: 1 })).toThrow();
  });

  // 【補足】内側のスキーマを引数で渡せるので、optional()（省略可）や default()（既定値）とも組み合わせられる。
  it('works with optional()', () => {
    const optSchema = z.object({
      flag: semanticBoolean(z.boolean().optional()),
    });
    expect(optSchema.parse({ flag: undefined })).toEqual({ flag: undefined });
    expect(optSchema.parse({ flag: 'true' })).toEqual({ flag: true });
    expect(optSchema.parse({})).toEqual({});
  });

  it('works with default()', () => {
    const defSchema = z.object({
      flag: semanticBoolean(z.boolean().default(false)),
    });
    expect(defSchema.parse({})).toEqual({ flag: false });
    expect(defSchema.parse({ flag: 'true' })).toEqual({ flag: true });
  });
});
