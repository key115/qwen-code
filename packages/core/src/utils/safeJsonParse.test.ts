/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { safeJsonParse } from './safeJsonParse.js';

// 【補足】このファイルの役割: safeJsonParse（safeJsonParse.ts）の単体テスト。
// safeJsonParse は LLM が返すツール呼び出し引数などの「壊れているかもしれない JSON」を
// 1) 通常の JSON.parse → 2) 失敗したら jsonrepair で修復して再解析 → 3) それでもダメならフォールバック値
// の順で解析する関数で、openaiContentGenerator/converter.ts や streamingToolCallParser.ts から使われる。
// ここでは「正しい JSON」「修復可能な JSON」「空・null・undefined 入力」「型パラメーター」の 4 観点を検証する。

describe('safeJsonParse', () => {
  // 【補足】このファイル自体はモックを使っていないが、他テストからの影響を避けるため
  // 各テスト前後でモックの呼び出し履歴クリア・スパイの復元を行う定型処理。
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】正しい JSON はそのまま JSON.parse で解析されることを確認する（修復処理を通らない基本経路）。
  describe('valid JSON parsing', () => {
    it('should parse valid JSON correctly', () => {
      const validJson = '{"name": "test", "value": 123}';
      const result = safeJsonParse(validJson);

      expect(result).toEqual({ name: 'test', value: 123 });
    });

    it('should parse valid JSON arrays', () => {
      const validArray = '["item1", "item2", "item3"]';
      const result = safeJsonParse(validArray);

      expect(result).toEqual(['item1', 'item2', 'item3']);
    });

    it('should parse valid JSON with nested objects', () => {
      const validNested =
        '{"config": {"paths": ["testlogs/*.py"], "options": {"recursive": true}}}';
      const result = safeJsonParse(validNested);

      expect(result).toEqual({
        config: {
          paths: ['testlogs/*.py'],
          options: { recursive: true },
        },
      });
    });
  });

  // 【補足】LLM が出しがちな「JavaScript 風だが JSON としては不正」な文字列
  // （シングルクォート・クォート無しのキー・末尾カンマ・コメント）が jsonrepair で修復され、
  // 期待どおりのオブジェクトになることを確認する。これが無いとツール呼び出しの引数が失われる。
  describe('malformed JSON with jsonrepair fallback', () => {
    it('should handle malformed JSON with single quotes', () => {
      const malformedJson = "{'name': 'test', 'value': 123}";
      const result = safeJsonParse(malformedJson);

      expect(result).toEqual({ name: 'test', value: 123 });
    });

    it('should handle malformed JSON with unquoted keys', () => {
      const malformedJson = '{name: "test", value: 123}';
      const result = safeJsonParse(malformedJson);

      expect(result).toEqual({ name: 'test', value: 123 });
    });

    it('should handle malformed JSON with trailing commas', () => {
      const malformedJson = '{"name": "test", "value": 123,}';
      const result = safeJsonParse(malformedJson);

      expect(result).toEqual({ name: 'test', value: 123 });
    });

    it('should handle malformed JSON with comments', () => {
      const malformedJson = '{"name": "test", // comment\n "value": 123}';
      const result = safeJsonParse(malformedJson);

      expect(result).toEqual({ name: 'test', value: 123 });
    });
  });

  // 【補足】入力が空・null・undefined のときは解析を試みずフォールバック値を返すことを確認する。
  // null/undefined は型上 string ではないので `as unknown as string` で無理やり渡している
  // （TypeScript の二段階キャスト。実行時には何も変換しない）。
  describe('fallback behavior', () => {
    it('should return fallback value for empty string', () => {
      const emptyString = '';
      const fallback = { default: 'value' };

      const result = safeJsonParse(emptyString, fallback);

      expect(result).toEqual(fallback);
    });

    it('should return fallback value for null input', () => {
      const nullInput = null as unknown as string;
      const fallback = { default: 'value' };

      const result = safeJsonParse(nullInput, fallback);

      expect(result).toEqual(fallback);
    });

    it('should return fallback value for undefined input', () => {
      const undefinedInput = undefined as unknown as string;
      const fallback = { default: 'value' };

      const result = safeJsonParse(undefinedInput, fallback);

      expect(result).toEqual(fallback);
    });

    // 【注意: 実装との差異】テスト名は「既定のフォールバック（空オブジェクト）を返す」だが、
    // 実際には jsonrepair が 'invalid json' を文字列 "invalid json" に修復して解析が成功するため、
    // フォールバックではなく元の文字列が返ることを検証している。
    it('should return empty object as default fallback', () => {
      const invalidJson = 'invalid json';

      const result = safeJsonParse(invalidJson);

      // jsonrepair returns the original string for completely invalid JSON
      // 完全に不正な JSON に対しては、jsonrepair は元の文字列（を JSON 文字列化したもの）を返す
      expect(result).toEqual('invalid json');
    });

    // 【注意: 実装との差異】テスト名は「カスタムのフォールバック値を返す」だが、上と同じ理由で
    // jsonrepair による修復が成功するため、customFallback ではなく文字列が返る。
    it('should return custom fallback when parsing fails', () => {
      const invalidJson = 'invalid json';
      const customFallback = { error: 'parsing failed', data: null };

      const result = safeJsonParse(invalidJson, customFallback);

      // jsonrepair returns the original string for completely invalid JSON
      // 完全に不正な JSON に対しては、jsonrepair は元の文字列を返す
      expect(result).toEqual('invalid json');
    });
  });

  // 【補足】ジェネリクスの型パラメーター T が戻り値の型として使われることを確認する。
  // ただし TypeScript の型は実行時には消える（型消去）ため、実行時に確かめられるのは typeof の値だけ。
  describe('type safety', () => {
    it('should preserve generic type when parsing valid JSON', () => {
      const validJson = '{"name": "test", "value": 123}';
      const result = safeJsonParse<{ name: string; value: number }>(validJson);

      expect(result).toEqual({ name: 'test', value: 123 });
      // TypeScript should infer the correct type
      // TypeScript が正しい型を推論できているはず（result.name が string として扱える）
      expect(typeof result.name).toBe('string');
      expect(typeof result.value).toBe('number');
    });

    it('should return fallback type when parsing fails', () => {
      const invalidJson = 'invalid json';
      const fallback = { error: 'fallback' } as const;

      const result = safeJsonParse(invalidJson, fallback);

      // jsonrepair returns the original string for completely invalid JSON
      // 完全に不正な JSON に対しては、jsonrepair は元の文字列を返す
      expect(result).toEqual('invalid json');
      // TypeScript should preserve the fallback type
      // TypeScript 上はフォールバック値の型が保たれる
      // 【補足】型上は `{ readonly error: 'fallback' }` だが、実行時の値は文字列である点に注意（型と実体のずれ）。
      expect(typeof result).toBe('string');
    });
  });
});
