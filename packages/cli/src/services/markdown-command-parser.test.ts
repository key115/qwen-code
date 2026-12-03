/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  parseMarkdownCommand,
  MarkdownCommandDefSchema,
} from './markdown-command-parser.js';

// 【補足】このファイルの役割: Markdown 形式のカスタムスラッシュコマンド定義ファイル（.md）の解析を検証する。
// 例えば `.qwen/commands/foo.md` の先頭に `---` で囲んだ YAML フロントマター（description 等のメタ情報）を書き、
// その後ろにプロンプト本文を書く形式。実装本体は core の utils/markdown-command.ts で、このファイル
// （./markdown-command-parser.ts）は再エクスポートの窓口。FileCommandLoader.ts がコマンド読込時に使う。

// 【補足】parseMarkdownCommand: ファイル内容を { frontmatter, prompt } に分解する関数。
// フロントマターの有無・空・改行コード（LF / CRLF / CR のみ）・UTF-8 BOM など、ユーザーが実際に作りがちな
// さまざまなファイルを正しく読めることを確認する（読めないとコマンドの説明やプロンプトが壊れる）。
describe('parseMarkdownCommand', () => {
  it('should parse markdown with YAML frontmatter', () => {
    const content = `---
description: Test command
argument-hint: "[issue-number]"
---

This is the prompt content.`;

    const result = parseMarkdownCommand(content);

    expect(result).toEqual({
      frontmatter: {
        description: 'Test command',
        'argument-hint': '[issue-number]',
      },
      prompt: 'This is the prompt content.',
    });
  });

  it('should parse markdown without frontmatter', () => {
    const content = 'This is just a prompt without frontmatter.';

    const result = parseMarkdownCommand(content);

    expect(result).toEqual({
      prompt: 'This is just a prompt without frontmatter.',
    });
  });

  it('should handle multi-line prompts', () => {
    const content = `---
description: Multi-line test
---

First line of prompt.
Second line of prompt.
Third line of prompt.`;

    const result = parseMarkdownCommand(content);

    expect(result.prompt).toBe(
      'First line of prompt.\nSecond line of prompt.\nThird line of prompt.',
    );
  });

  it('should trim whitespace from prompt', () => {
    const content = `---
description: Whitespace test
---

  Prompt with leading and trailing spaces  
`;

    const result = parseMarkdownCommand(content);

    expect(result.prompt).toBe('Prompt with leading and trailing spaces');
  });

  it('should handle empty frontmatter', () => {
    const content = `---
---

Prompt content after empty frontmatter.`;

    const result = parseMarkdownCommand(content);

    // Empty YAML frontmatter returns undefined, not {}
    // 空の YAML フロントマターは {} ではなく undefined を返す
    expect(result.frontmatter).toBeUndefined();
    expect(result.prompt).toBe('Prompt content after empty frontmatter.');
  });

  it('should handle invalid YAML frontmatter gracefully', () => {
    // The YAML parser we use is quite tolerant, so most "invalid" YAML
    // actually parses successfully. This test verifies that behavior.
    // 使っている YAML パーサーはかなり寛容なので、「不正」に見える YAML の多くも実際には正常に解析される。
    // このテストはその挙動（例外を投げずに frontmatter が得られること）を確認する。
    const content = `---
description: test
---

Prompt content.`;

    const result = parseMarkdownCommand(content);

    expect(result.frontmatter).toBeDefined();
    expect(result.prompt).toBe('Prompt content.');
  });

  // 【補足】Windows で作成された CRLF（\r\n）改行のファイルでもフロントマターを認識できること。
  it('should parse frontmatter in CRLF files', () => {
    const content =
      '---\r\ndescription: Windows command\r\n---\r\n\r\nLine 1\r\nLine 2\r\n';

    const result = parseMarkdownCommand(content);

    expect(result).toEqual({
      frontmatter: {
        description: 'Windows command',
      },
      prompt: 'Line 1\nLine 2',
    });
  });

  it('should parse frontmatter in CR-only files', () => {
    const content =
      '---\rdescription: Old mac command\r---\r\rLine 1\rLine 2\r';

    const result = parseMarkdownCommand(content);

    expect(result).toEqual({
      frontmatter: {
        description: 'Old mac command',
      },
      prompt: 'Line 1\nLine 2',
    });
  });

  // 【補足】一部のエディタが先頭に付ける BOM（\uFEFF）があっても、先頭の `---` を認識できること。
  it('should parse frontmatter when content starts with UTF-8 BOM', () => {
    const content = `\uFEFF---
description: BOM command
---

Prompt from BOM file.`;

    const result = parseMarkdownCommand(content);

    expect(result).toEqual({
      frontmatter: {
        description: 'BOM command',
      },
      prompt: 'Prompt from BOM file.',
    });
  });
});

// 【補足】MarkdownCommandDefSchema: 解析結果の形を検証する zod スキーマ（実行時の型チェック）。
// prompt は必須の文字列、frontmatter は省略可能であることを確認する。
describe('MarkdownCommandDefSchema', () => {
  it('should validate valid markdown command def', () => {
    const validDef = {
      frontmatter: {
        description: 'Test description',
        'argument-hint': '[issue-number]',
      },
      prompt: 'Test prompt',
    };

    const result = MarkdownCommandDefSchema.safeParse(validDef);

    expect(result.success).toBe(true);
  });

  it('should validate markdown command def without frontmatter', () => {
    const validDef = {
      prompt: 'Test prompt',
    };

    const result = MarkdownCommandDefSchema.safeParse(validDef);

    expect(result.success).toBe(true);
  });

  it('should reject command def without prompt', () => {
    const invalidDef = {
      frontmatter: {
        description: 'Test description',
      },
    };

    const result = MarkdownCommandDefSchema.safeParse(invalidDef);

    expect(result.success).toBe(false);
  });

  it('should reject command def with non-string prompt', () => {
    const invalidDef = {
      prompt: 123,
    };

    const result = MarkdownCommandDefSchema.safeParse(invalidDef);

    expect(result.success).toBe(false);
  });
});
