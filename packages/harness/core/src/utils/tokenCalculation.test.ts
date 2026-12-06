/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { estimateTokenCountSync } from './tokenCalculation.js';
import type { Part } from '@google/genai';

// 【補足】このファイルの役割: ./tokenCalculation.ts の estimateTokenCountSync() の単体テスト。
// トークナイザーを呼ばずに、メッセージ部品（Part 配列, @google/genai の型）からトークン数を同期的に概算する関数で、
// コンテキストウィンドウ（context window）の使用量見積もりなどに使われる。
// 概算ルール: ASCII 文字は 1 文字 0.25 トークン（≒ 4 文字で 1 トークン）、非 ASCII は 1 文字 1 トークン、
// 画像は一律 3000 トークン、functionResponse（ツール実行結果）は name と response の JSON 長 / 4、
// ネストした parts は最大深さ 3 まで再帰して数える。
// 関連: packages/harness/core/src/protocol/provider/request-converter.ts。

describe('tokenCalculation', () => {
  describe('estimateTokenCountSync', () => {
    it('should use fast heuristic for massive strings', () => {
      const massiveText = 'a'.repeat(200_000);
      // 200,000 / 4 = 50,000 tokens
      // 20 万文字 / 4 = 5 万トークン（巨大文字列は 1 文字ずつ判定せず高速な近似で数える）
      const parts: Part[] = [{ text: massiveText }];
      expect(estimateTokenCountSync(parts)).toBe(50000);
    });

    // 【補足】ツール結果（functionResponse）は Part 全体を JSON 化せず、name と response 部分だけから見積もる。
    it('should estimate functionResponse without full stringification', () => {
      const toolResult = 'result'.repeat(1000); // 6000 chars （6000 文字）
      const parts: Part[] = [
        {
          functionResponse: {
            name: 'my_tool',
            id: '123',
            response: { output: toolResult },
          },
        },
      ];

      const tokens = estimateTokenCountSync(parts);
      // payload ~6013 chars / 4 = 1503.25
      // name 7 / 4 = 1.75
      // total ~1505
      //
      // 日本語
      // 本体（response の JSON）約 6013 文字 / 4 = 1503.25
      // name 7 文字 / 4 = 1.75
      // 合計 約 1505
      expect(tokens).toBeGreaterThan(1500);
      expect(tokens).toBeLessThan(1600);
    });

    // 【補足】Gemini 3 ではツール結果の中に画像などのマルチモーダル部品を parts として入れ子にできる。
    // 入れ子の画像（3000）やテキストも合算されることを確認する。
    it('should handle Gemini 3 multimodal nested parts in functionResponse', () => {
      const parts: Part[] = [
        {
          functionResponse: {
            name: 'multimodal_tool',
            id: '456',
            response: { status: 'success' },
            // Gemini 3 nested parts
            // Gemini 3 の入れ子 parts
            parts: [
              { inlineData: { mimeType: 'image/png', data: 'base64...' } },
              { text: 'Look at this image' },
            ] as Part[],
          },
        },
      ];

      const tokens = estimateTokenCountSync(parts);
      // image 3000 + text 4.5 + response 5 = ~3009.5
      // 画像 3000 + テキスト 4.5 + response 5 = 約 3009.5
      expect(tokens).toBeGreaterThan(3000);
      expect(tokens).toBeLessThan(3100);
    });

    // 【補足】悪意ある/異常に深い入れ子でスタックや処理時間が膨らまないよう、再帰の深さに上限（3）がある。
    it('should respect the maximum recursion depth limit', () => {
      // Create a structure nested to depth 5 (exceeding limit of 3)
      // 深さ 5 まで入れ子にした構造を作る（上限 3 を超える）
      const parts: Part[] = [
        {
          functionResponse: {
            name: 'd0',
            response: { val: 'a' }, // ~12 chars -> 3 tokens （約 12 文字 → 3 トークン）
            parts: [
              {
                functionResponse: {
                  name: 'd1',
                  response: { val: 'a' }, // ~12 chars -> 3 tokens （約 12 文字 → 3 トークン）
                  parts: [
                    {
                      functionResponse: {
                        name: 'd2',
                        response: { val: 'a' }, // ~12 chars -> 3 tokens （約 12 文字 → 3 トークン）
                        parts: [
                          {
                            functionResponse: {
                              name: 'd3',
                              response: { val: 'a' }, // ~12 chars -> 3 tokens （約 12 文字 → 3 トークン）
                              parts: [
                                {
                                  functionResponse: {
                                    name: 'd4',
                                    response: { val: 'a' },
                                  },
                                },
                              ] as Part[],
                            },
                          },
                        ] as Part[],
                      },
                    },
                  ] as Part[],
                },
              },
            ] as Part[],
          },
        },
      ];

      const tokens = estimateTokenCountSync(parts);
      // It should count d0, d1, d2, d3 (depth 0, 1, 2, 3) but NOT d4 (depth 4)
      // d0..d3: 4 * ~4 tokens = ~16
      //
      // 日本語
      // d0〜d3（深さ 0〜3）は数えるが、d4（深さ 4）は数えないはず。
      // d0〜d3: 4 個 × 約 4 トークン = 約 16
      expect(tokens).toBeGreaterThan(10);
      expect(tokens).toBeLessThan(30);
    });

    // 【補足】空配列・空文字・中身のない Part でも例外を出さず 0 を返す。
    it('should handle empty or nullish inputs gracefully', () => {
      expect(estimateTokenCountSync([])).toBe(0);
      expect(estimateTokenCountSync([{ text: '' }])).toBe(0);
      expect(estimateTokenCountSync([{} as Part])).toBe(0);
    });
  });
});
