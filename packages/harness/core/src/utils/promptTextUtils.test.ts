/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: promptTextUtils.ts の単体テスト。
// extractTextFromBlocks() はプロンプトのコンテンツブロック配列（テキスト・画像など）からテキストだけを連結する。
// extractUserVisiblePromptText() はさらに <system-reminder> 等の内部向けブロックを除き、ユーザーが実際に
// 入力した部分だけを取り出す（event-bus/query/query-stream.ts で履歴表示用の promptText 作成に使われる）。
import { describe, expect, it } from 'vitest';
import {
  extractTextFromBlocks,
  extractUserVisiblePromptText,
} from './promptTextUtils.js';

describe('promptTextUtils', () => {
  describe('extractTextFromBlocks', () => {
    // 【補足】テキストブロックだけを改行で連結し、画像ブロックは読み飛ばすことを検証する。
    it('joins text blocks and skips non-text blocks', () => {
      expect(
        extractTextFromBlocks([
          { type: 'text', text: '第一段' },
          {
            type: 'image',
            source: {
              type: 'base64',
              mediaType: 'image/png',
              data: 'abc',
            },
          },
          { type: 'text', text: '第二段' },
        ]),
      ).toBe('第一段\n第二段');
    });
  });

  describe('extractUserVisiblePromptText', () => {
    // 【補足】ブロック形式のプロンプトでは、内部用の <system-reminder> ブロックがユーザー表示テキストに混ざらないことを検証する。
    it('omits system-reminder text blocks from block prompts', () => {
      expect(
        extractUserVisiblePromptText([
          { type: 'text', text: '用户问题' },
          {
            type: 'text',
            text: '<system-reminder>internal</system-reminder>',
          },
          { type: 'text', text: '补充说明' },
        ]),
      ).toBe('用户问题\n补充说明');
    });

    // （テスト名の訳）凍結（freeze）された標準コンテンツを読むだけで、画像やキャッシュのメタデータを変更しないこと。
    // 【補足】Object.freeze で不変にしておくことで、関数が入力を書き換えようとすれば例外で検出できる。
    // cacheControl（プロンプトキャッシュ指定）が保持されることも確認している。
    it('读取冻结的标准内容，不修改图片或缓存元数据', () => {
      const blocks = Object.freeze([
        Object.freeze({ type: 'text', text: '用户问题' }),
        Object.freeze({
          type: 'image',
          source: Object.freeze({ type: 'url', url: 'https://example.test/image.png' }),
          cacheControl: Object.freeze({ type: 'ephemeral', ttl: '1h' }),
        }),
      ]);
      expect(extractTextFromBlocks(blocks)).toBe('用户问题');
      expect(extractUserVisiblePromptText(blocks)).toBe('用户问题');
      expect(blocks[1]).toMatchObject({ cacheControl: { type: 'ephemeral', ttl: '1h' } });
    });

    // 【補足】文字列のプロンプトは（旧形式との互換のため）<system-reminder> を含んでいてもそのまま返すことを検証する。
    it('passes string prompts through unchanged', () => {
      const prompt =
        '用户问题\n<system-reminder>legacy text stays</system-reminder>';

      expect(extractUserVisiblePromptText(prompt)).toBe(prompt);
    });
  });
});
