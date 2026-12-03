/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  validateAndTruncateMcpTextOutput,
  getMaxMcpOutputTokens,
} from './mcpOutputValidation.js';
import type { Part } from '@google/genai';
import * as fs from 'node:fs';
import { READ_FILE_TOOL_NAME } from '../tools/tool-names.js';
import { ENV_MAX_MCP_OUTPUT_TOKENS } from '../config/brand.js';

// 【補足】このファイルの役割: ./mcpOutputValidation.ts を検証する。MCP ツールが返した巨大な
// テキスト出力をそのまま LLM に渡すとコンテキストウィンドウ（トークン上限）を圧迫するため、
// 推定トークン数が上限（既定 25000、環境変数 ENV_MAX_MCP_OUTPUT_TOKENS で変更可）を超えたら、
//   1. 全文を一時ファイルに書き出し（spill）、
//   2. LLM には先頭のプレビュー + 「ファイル読み取りツールで続きを読め」という案内だけを返す。
// 呼び出し元: tools/mcp-tool.ts（validateAndTruncateMcpTextOutputWithResult 経由）。
// 画像（inlineData）はトークン推定から除外し、位置も保つことが重要。

// Mock fs to avoid actual file writes in tests
// テストで実際にファイルを書き込まないよう fs をモック化する
// 【補足】mkdirSync / writeFileSync だけを差し替え、書き込まれた内容を mock.calls から検証する。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
  };
});

describe('mcpOutputValidation', () => {
  /** Content handed to the most recent spill write. （直近の書き出し（spill）で渡された内容） */
  function lastPersistedContent(): string {
    expect(fs.writeFileSync).toHaveBeenCalled();
    const calls = vi.mocked(fs.writeFileSync).mock.calls;
    return String(calls[calls.length - 1][1]);
  }

  // 【補足】テストごとにモックの呼び出し履歴と、vi.stubEnv で設定した環境変数を元に戻す。
  beforeEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】上限トークン数の決定。不正値（数値でない・0・負数）は既定値 25000 に戻すこと。
  describe('getMaxMcpOutputTokens', () => {
    it('should return default value when env var is not set', () => {
      expect(getMaxMcpOutputTokens()).toBe(25000);
    });

    it('should return env var value when set', () => {
      vi.stubEnv(ENV_MAX_MCP_OUTPUT_TOKENS, '10000');
      expect(getMaxMcpOutputTokens()).toBe(10000);
    });

    it('should return default for invalid env var', () => {
      vi.stubEnv(ENV_MAX_MCP_OUTPUT_TOKENS, 'invalid');
      expect(getMaxMcpOutputTokens()).toBe(25000);
    });

    it('should return default for zero env var', () => {
      vi.stubEnv(ENV_MAX_MCP_OUTPUT_TOKENS, '0');
      expect(getMaxMcpOutputTokens()).toBe(25000);
    });

    it('should return default for negative env var', () => {
      vi.stubEnv(ENV_MAX_MCP_OUTPUT_TOKENS, '-100');
      expect(getMaxMcpOutputTokens()).toBe(25000);
    });
  });

  // 【補足】出力の検証と切り詰め本体のテスト群。
  describe('validateAndTruncateMcpTextOutput', () => {
    it('should return empty array as-is', () => {
      const result = validateAndTruncateMcpTextOutput([], 'server', 'tool');
      expect(result).toEqual([]);
    });

    it('should return small text output unchanged', () => {
      const parts: Part[] = [{ text: 'Hello world' }];
      const result = validateAndTruncateMcpTextOutput(parts, 'server', 'tool');
      expect(result).toEqual(parts);
    });

    it('should return multiple small parts unchanged', () => {
      const parts: Part[] = [
        { text: 'Part 1' },
        { text: 'Part 2' },
        { text: 'Part 3' },
      ];
      const result = validateAndTruncateMcpTextOutput(parts, 'server', 'tool');
      expect(result).toEqual(parts);
    });

    it('should truncate text exceeding token budget', () => {
      // 25000 tokens * 3 chars/token = 75000 chars threshold
      // Create content that clearly exceeds this
      // 25000 トークン × 3 文字/トークン = 75000 文字がしきい値
      // それを明らかに超える内容を作る
      const longText = 'x'.repeat(100_000);
      const parts: Part[] = [{ text: longText }];

      const result = validateAndTruncateMcpTextOutput(
        parts,
        'my-server',
        'my-tool',
      );

      // Should return a single Part with truncation instructions
      // 切り詰めの案内を含む Part が 1 つだけ返るはず
      // 【補足】案内にはサーバー名・ツール名・ファイル読み取りツール名・プレビューが含まれる。
      expect(result).toHaveLength(1);
      expect(result[0].text).toContain('OUTPUT TRUNCATED');
      expect(result[0].text).toContain('my-server');
      expect(result[0].text).toContain('my-tool');
      expect(result[0].text).toContain(READ_FILE_TOOL_NAME);
      expect(result[0].text).toContain('Preview');
    });

    it('should persist full output to disk when truncating', () => {
      const longText = 'x'.repeat(100_000);
      const parts: Part[] = [{ text: longText }];

      validateAndTruncateMcpTextOutput(parts, 'server', 'tool');

      // writeFileSync is called by persistFullOutput
      // writeFileSync は persistFullOutput から呼ばれる
      // 【補足】ファイル名に 'server_tool' が含まれ、全文が UTF-8 で書き出されること。
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('server_tool'),
        longText,
        'utf-8',
      );
    });

    // 【補足】1 行の巨大 JSON は、行単位で読むファイル読み取りツールでは分割して読めない。
    // そこで整形（改行・インデント付き）して保存し、内容（パース結果）は変えないこと。
    it('should reflow a single-line JSON payload so line reads can slice it', () => {
      const rows = Array.from({ length: 4000 }, (_, i) => ({
        id: i,
        label: `row-${i}`,
      }));
      const singleLine = JSON.stringify({ rows });
      expect(singleLine).not.toContain('\n');

      validateAndTruncateMcpTextOutput([{ text: singleLine }], 'server', 'tool');

      const written = lastPersistedContent();
      expect(written.split('\n').length).toBeGreaterThan(100);
      expect(written).toContain('"rows": [');
      expect(JSON.parse(written)).toEqual({ rows });
    });

    // 【補足】複数の Part がそれぞれ JSON なら、Part ごとに整形されること。
    it('should reflow each text part so multi-part JSON stays readable', () => {
      const part = (tag: string) =>
        JSON.stringify({
          tag,
          rows: Array.from({ length: 5000 }, (_, i) => ({ id: i })),
        });

      validateAndTruncateMcpTextOutput(
        [{ text: part('first') }, { text: part('second') }],
        'server',
        'tool',
      );

      const written = lastPersistedContent();
      expect(written).toContain('"tag": "first"');
      expect(written).toContain('"tag": "second"');
      expect(written.split('\n').length).toBeGreaterThan(100);
    });

    // 【補足】JSON に見えるが壊れている出力は、整形を諦めてそのまま保存する（例外で落とさない）。
    it('should persist malformed JSON-looking output unchanged', () => {
      const malformed = `{"rows":[${'1,'.repeat(60_000)}`;

      validateAndTruncateMcpTextOutput([{ text: malformed }], 'server', 'tool');

      expect(lastPersistedContent()).toBe(malformed);
    });

    it('should include file path in truncated output', () => {
      const longText = 'x'.repeat(100_000);
      const parts: Part[] = [{ text: longText }];

      const result = validateAndTruncateMcpTextOutput(parts, 'server', 'tool');

      // The file path should be in the output
      // 出力にファイルパスが含まれているはず
      expect(result[0].text).toContain('Full output has been saved to:');
      expect(result[0].text).toContain('server_tool');
    });

    it('should include preview of first 2000 bytes', () => {
      const longText = 'A'.repeat(5000) + 'B'.repeat(95_000);
      const parts: Part[] = [{ text: longText }];

      const result = validateAndTruncateMcpTextOutput(parts, 'server', 'tool');

      // Preview should contain the start of the content
      // プレビューには内容の先頭が含まれる
      expect(result[0].text).toContain('A'.repeat(2000));
      // But not the entire content
      // ただし全文は含まれない
      expect(result[0].text).not.toContain('B'.repeat(1000));
    });

    it('should concatenate multiple text parts for truncation', () => {
      // Each part has 40000 chars => ~13333 tokens each => ~40000 total > 25000
      // 各 Part は 40000 文字 → 約 13333 トークン、合計約 40000 > 25000
      // 【補足】個々の Part は上限未満でも、合計で判定されること。
      const parts: Part[] = [
        { text: 'A'.repeat(40_000) },
        { text: 'B'.repeat(40_000) },
        { text: 'C'.repeat(40_000) },
      ];

      const result = validateAndTruncateMcpTextOutput(parts, 'server', 'tool');

      expect(result).toHaveLength(1);
      expect(result[0].text).toContain('OUTPUT TRUNCATED');

      // Persisted content should include all parts joined
      // 保存された内容には全 Part が連結されて含まれるはず
      const writeCall = vi.mocked(fs.writeFileSync).mock.calls[0];
      const persistedContent = writeCall[1] as string;
      expect(persistedContent).toContain('A'.repeat(40_000));
      expect(persistedContent).toContain('B'.repeat(40_000));
      expect(persistedContent).toContain('C'.repeat(40_000));
    });

    // 【補足】テキストと画像が交互に並ぶ場合、画像は同じ位置・同じオブジェクト（toBe）のまま残し、
    // 切り詰めの案内は末尾に追加されること。LLM が画像とテキストの対応関係を失わないため。
    it('should preserve image positions when truncating interleaved content', () => {
      const firstImage: Part = {
        inlineData: { data: 'first-image', mimeType: 'image/png' },
      };
      const secondImage: Part = {
        inlineData: { data: 'second-image', mimeType: 'image/jpeg' },
      };
      const parts: Part[] = [
        { text: 'before-first-image' },
        firstImage,
        { text: 'between-images' },
        secondImage,
        { text: 'x'.repeat(100_000) },
      ];

      const result = validateAndTruncateMcpTextOutput(
        parts,
        'server',
        'tool',
      );

      expect(result[0]).toEqual({ text: 'before-first-image' });
      expect(result[1]).toBe(firstImage);
      expect(result[2]).toEqual({ text: 'between-images' });
      expect(result[3]).toBe(secondImage);
      expect(result[4].text).toMatch(/^x+$/);
      expect(result.at(-1)?.text).toContain('OUTPUT TRUNCATED');
      expect(result.at(-1)?.text).toContain('image positions are preserved');
    });

    // 【補足】画像の base64 データはテキストトークンとして数えない（数えると画像付き応答が
    // 常に切り詰められてしまう）。テキストが小さければ何も書き出さず、そのまま返す。
    it('should ignore inlineData when estimating text output tokens', () => {
      const largeBase64 = 'A'.repeat(300_000); // ~225k raw bytes, many tokens （生データで約 225KB、トークンに換算すると大量）
      const parts: Part[] = [
        {
          inlineData: {
            data: largeBase64,
            mimeType: 'image/png',
          },
        },
        { text: 'Small text' },
      ];

      const result = validateAndTruncateMcpTextOutput(parts, 'server', 'tool');

      expect(result).toEqual(parts);
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });

    it('should use fast path for very small output', () => {
      // Content well below 50% of threshold should skip estimation entirely
      // しきい値の 50% を大きく下回る内容は、推定自体をスキップするはず
      const parts: Part[] = [{ text: 'tiny' }];

      const result = validateAndTruncateMcpTextOutput(parts, 'server', 'tool');

      expect(result).toEqual(parts);
      // No file operations should occur
      // ファイル操作は一切起きないはず
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });

    it('should respect custom token limit from env var', () => {
      // Set a very low limit so even short content triggers truncation
      // 短い内容でも切り詰めが起きるよう、上限をとても小さくする
      vi.stubEnv(ENV_MAX_MCP_OUTPUT_TOKENS, '10');

      // 10 tokens * 3 chars/token = 30 chars, content of 100 chars will exceed
      // 10 トークン × 3 文字/トークン = 30 文字。100 文字の内容は超過する
      const parts: Part[] = [{ text: 'x'.repeat(100) }];

      const result = validateAndTruncateMcpTextOutput(parts, 'server', 'tool');

      expect(result).toHaveLength(1);
      expect(result[0].text).toContain('OUTPUT TRUNCATED');
    });

    it('should sanitize server and tool names in filename', () => {
      const longText = 'x'.repeat(100_000);
      const parts: Part[] = [{ text: longText }];

      validateAndTruncateMcpTextOutput(
        parts,
        'server/with:special',
        'tool@name!',
      );

      const writeCall = vi.mocked(fs.writeFileSync).mock.calls[0];
      const filePath = writeCall[0] as string;
      // Special characters should be replaced with underscores
      // 特殊文字はアンダースコアに置き換えられるはず
      // 【補足】サーバー名の '/' がパス区切りとして解釈され、意図しないディレクトリに書き込まれるのを防ぐ。
      expect(filePath).not.toContain('/with:special');
      expect(filePath).not.toContain('@');
      expect(filePath).not.toContain('!');
    });
  });
});
