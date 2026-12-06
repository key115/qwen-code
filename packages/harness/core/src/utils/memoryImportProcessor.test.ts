/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: memoryImportProcessor.ts の単体テスト。
// QWEN.md / AGENTS.md などのメモリファイル（エージェントに渡す指示ファイル）では
// `@./other.md` のように書くと別ファイルの内容を取り込める（@import 構文）。
// その取り込み処理 processImports()、パス安全性チェック validateImportPath()、
// 取り込みツリーから「子 → 親」対応表を作る collectImportParentMap()、
// `@xxx` がファイルパスらしいかを判定する isValidImportPath() を検証する。
// 本体は memoryDiscovery.ts（メモリファイル探索）から呼ばれ、結果は LLM に送る
// システムプロンプトのコンテキストに入るため、パス脱出（../../etc/passwd 等）の防止が重要。
// fs/promises はモック化し、実ファイルを使わずに読み込み結果を差し替えている。
//
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { marked } from 'marked';
import {
  processImports,
  validateImportPath,
  collectImportParentMap,
  isValidImportPath,
  type MemoryFile,
} from './memoryImportProcessor.js';
import { runLogger } from './runLogger.js';

// Helper function to create platform-agnostic test paths
// テスト用のパスを OS 非依存（Windows / POSIX どちらでも動く）形で組み立てるヘルパー関数
// 【補足】path.join を単純に使うと Windows の区切り文字 `\` との差で期待値がずれるため、
// 最後に path.normalize で OS ごとの正規形にそろえている。
function testPath(...segments: string[]): string {
  // Start with the first segment as is (might be an absolute path on Windows)
    // 先頭セグメントはそのまま使う（Windows では絶対パスの可能性がある）
  let result = segments[0];

  // Join remaining segments with the platform-specific separator
    // 残りのセグメントは OS 固有の区切り文字で連結する
  for (let i = 1; i < segments.length; i++) {
    if (segments[i].startsWith('/') || segments[i].startsWith('\\')) {
      // If segment starts with a separator, remove the trailing separator from the result
            // セグメントが区切り文字で始まる場合は、result 側末尾の区切り文字を取り除いてから連結する
      result = path.normalize(result.replace(/[\\/]+$/, '') + segments[i]);
    } else {
      // Otherwise join with the platform separator
            // それ以外は OS の区切り文字で連結する
      result = path.join(result, segments[i]);
    }
  }

  return path.normalize(result);
}

// 【補足】vi.mock('fs/promises') でモジュール全体を自動モック化する。vi.mocked() は
// 型だけを「モック型」として扱うためのヘルパーで、mockResolvedValue などが型エラーなく呼べる
// （Java の Mockito の mock() に近いが、import されたモジュール単位で差し替わる点が異なる）。
vi.mock('fs/promises');
const mockedFs = vi.mocked(fs);

// Helper functions using marked for parsing and validation
// marked（Markdown パーサー）で出力を解析・検証するためのヘルパー関数群
// 【補足】出力文字列を単純な includes で調べるだけでなく、Markdown としてトークン化して
// HTML コメント（<!-- Imported from: ... -->）やコードブロックを構造的に取り出す。
// walkTokens はトークンツリーを再帰的にたどる（段落の中のインラインコード等も拾うため）。
const parseMarkdown = (content: string) => marked.lexer(content);

const findMarkdownComments = (content: string): string[] => {
  const tokens = parseMarkdown(content);
  const comments: string[] = [];

  function walkTokens(tokenList: unknown[]) {
    for (const token of tokenList) {
      const t = token as { type: string; raw: string; tokens?: unknown[] };
      if (t.type === 'html' && t.raw.includes('<!--')) {
        comments.push(t.raw.trim());
      }
      if (t.tokens) {
        walkTokens(t.tokens);
      }
    }
  }

  walkTokens(tokens);
  return comments;
};

const findCodeBlocks = (
  content: string,
): Array<{ type: string; content: string }> => {
  const tokens = parseMarkdown(content);
  const codeBlocks: Array<{ type: string; content: string }> = [];

  function walkTokens(tokenList: unknown[]) {
    for (const token of tokenList) {
      const t = token as { type: string; text: string; tokens?: unknown[] };
      if (t.type === 'code') {
        codeBlocks.push({
          type: 'code_block',
          content: t.text,
        });
      } else if (t.type === 'codespan') {
        codeBlocks.push({
          type: 'inline_code',
          content: t.text,
        });
      }
      if (t.tokens) {
        walkTokens(t.tokens);
      }
    }
  }

  walkTokens(tokens);
  return codeBlocks;
};

describe('memoryImportProcessor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Mock console methods
        // コンソール（ログ）出力をモックして黙らせる
        // 【補足】runLogger の warn/error/debug を spyOn で空実装に差し替え、テスト出力を汚さずに
        // 「どのログが呼ばれたか」を検証できるようにしている。
    vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    vi.spyOn(runLogger, 'error').mockImplementation(() => {});
    vi.spyOn(runLogger, 'debug').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('processImports', () => {
        // 【補足】基本ケース: `@./test.md` が読み込まれ、前後に開始・終了マーカーの HTML コメントが
        // 挿入され、basePath 基準で解決したパスを readFile に渡すことを検証する。
    it('should process basic md file imports', async () => {
      const content = 'Some content @./test.md more content';
      const basePath = testPath('test', 'path');
      const importedContent = '# Imported Content\nThis is imported.';

      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile.mockResolvedValue(importedContent);

      const result = await processImports(content, basePath, true);

      // Use marked to find HTML comments (import markers)
            // marked を使って HTML コメント（取り込みマーカー）を探す
      const comments = findMarkdownComments(result.content);
      expect(comments.some((c) => c.includes('Imported from: ./test.md'))).toBe(
        true,
      );
      expect(
        comments.some((c) => c.includes('End of import from: ./test.md')),
      ).toBe(true);

      // Verify the imported content is present
            // 取り込んだ内容が出力に含まれることを確認する
      expect(result.content).toContain(importedContent);

      // Verify the markdown structure is valid
            // Markdown として正しい構造になっていることを確認する
      const tokens = parseMarkdown(result.content);
      expect(tokens).toBeDefined();
      expect(tokens.length).toBeGreaterThan(0);

      expect(mockedFs.readFile).toHaveBeenCalledWith(
        path.resolve(basePath, './test.md'),
        'utf-8',
      );
    });

        // 【補足】.md 以外（.txt など）も同じように取り込まれ、警告も出ないことを検証する。
    it('should import non-md files just like md files', async () => {
      const content = 'Some content @./instructions.txt more content';
      const basePath = testPath('test', 'path');
      const importedContent =
        '# Instructions\nThis is a text file with markdown.';

      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile.mockResolvedValue(importedContent);

      const result = await processImports(content, basePath, true);

      // Use marked to find import comments
            // marked で取り込みコメントを探す
      const comments = findMarkdownComments(result.content);
      expect(
        comments.some((c) => c.includes('Imported from: ./instructions.txt')),
      ).toBe(true);
      expect(
        comments.some((c) =>
          c.includes('End of import from: ./instructions.txt'),
        ),
      ).toBe(true);

      // Use marked to parse and validate the imported content structure
            // marked で取り込んだ内容をパースして構造を検証する
      const tokens = parseMarkdown(result.content);

      // Find headers in the parsed content
            // パース結果から見出し（heading）を探す
      const headers = tokens.filter((token) => token.type === 'heading');
      expect(
        headers.some((h) => (h as { text: string }).text === 'Instructions'),
      ).toBe(true);

      // Verify the imported content is present
            // 取り込んだ内容が出力に含まれることを確認する
      expect(result.content).toContain(importedContent);
      expect(runLogger.warn).not.toHaveBeenCalled();
      expect(mockedFs.readFile).toHaveBeenCalledWith(
        path.resolve(basePath, './instructions.txt'),
        'utf-8',
      );
    });

        // 【補足】循環参照（main.md → circular.md → main.md）で無限再帰にならず、
        // 「既に処理済み」のマーカーで止まることを検証する。
    it('should handle circular imports', async () => {
      const content = 'Content @./circular.md more content';
      const basePath = testPath('test', 'path');
      const circularContent = 'Circular @./main.md content';

      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile.mockResolvedValue(circularContent);

      // Set up the import state to simulate we're already processing main.md
            // main.md を処理中である状態をシミュレートするため、取り込み状態（importState）を用意する
      const importState = {
        processedFiles: new Set<string>(),
        maxDepth: 10,
        currentDepth: 0,
        currentFile: testPath('test', 'path', 'main.md'), // Simulate we're processing main.md （main.md を処理中であることを模擬）
      };

      const result = await processImports(content, basePath, true, importState);

      // The circular import should be detected when processing the nested import
            // 循環した取り込みは、ネストした取り込みを処理する段階で検出されるはず
      expect(result.content).toContain(
        '<!-- File already processed: ./main.md -->',
      );
    });

        // 【補足】ファイルが無い場合は例外を投げずに失敗マーカーを埋め込み、error ログを出すことを検証する。
    it('should handle file not found errors', async () => {
      const content = 'Content @./nonexistent.md more content';
      const basePath = testPath('test', 'path');

      mockedFs.access.mockRejectedValue(new Error('File not found'));

      const result = await processImports(content, basePath, true);

      expect(result.content).toContain(
        '<!-- Import failed: ./nonexistent.md - File not found -->',
      );
      expect(runLogger.error).toHaveBeenCalledWith(
        '[ERROR] [ImportProcessor]',
        'Failed to import ./nonexistent.md: File not found',
      );
    });

        // 【補足】最大深さ（maxDepth）に達していたら取り込みを止め、警告して内容を変更しないことを検証する。
        // 深いネストによる処理の暴走を防ぐ仕組み。
    it('should respect max depth limit', async () => {
      const content = 'Content @./deep.md more content';
      const basePath = testPath('test', 'path');
      const deepContent = 'Deep @./deeper.md content';

      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile.mockResolvedValue(deepContent);

      const importState = {
        processedFiles: new Set<string>(),
        maxDepth: 1,
        currentDepth: 1,
      };

      const result = await processImports(content, basePath, true, importState);

      expect(runLogger.warn).toHaveBeenCalledWith(
        '[WARN] [ImportProcessor]',
        'Maximum import depth (1) reached. Stopping import processing.',
      );
      expect(result.content).toBe(content);
    });

        // 【補足】mockResolvedValueOnce を連鎖させ、1 回目の readFile で nested.md、2 回目で inner.md の
        // 内容を返すことで、再帰的な取り込みを再現している。
    it('should handle nested imports recursively', async () => {
      const content = 'Main @./nested.md content';
      const basePath = testPath('test', 'path');
      const nestedContent = 'Nested @./inner.md content';
      const innerContent = 'Inner content';

      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile
        .mockResolvedValueOnce(nestedContent)
        .mockResolvedValueOnce(innerContent);

      const result = await processImports(content, basePath, true);

      expect(result.content).toContain('<!-- Imported from: ./nested.md -->');
      expect(result.content).toContain('<!-- Imported from: ./inner.md -->');
      expect(result.content).toContain(innerContent);
    });

        // 【補足】it 名は「絶対パスを扱う」だが、実際にはプロジェクトルート外の絶対パスが
        // ブロック（Import blocked）されることを検証している。
    it('should handle absolute paths in imports', async () => {
      const content = 'Content @/absolute/path/file.md more content';
      const basePath = testPath('test', 'path');
      const importedContent = 'Absolute path content';

      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile.mockResolvedValue(importedContent);

      const result = await processImports(content, basePath, true);

      expect(result.content).toContain(
        '<!-- Import blocked: /absolute/path/file.md - outside project root -->',
      );
    });

    it('should handle multiple imports in same content', async () => {
      const content = 'Start @./first.md middle @./second.md end';
      const basePath = testPath('test', 'path');
      const firstContent = 'First content';
      const secondContent = 'Second content';

      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile
        .mockResolvedValueOnce(firstContent)
        .mockResolvedValueOnce(secondContent);

      const result = await processImports(content, basePath, true);

      expect(result.content).toContain('<!-- Imported from: ./first.md -->');
      expect(result.content).toContain('<!-- Imported from: ./second.md -->');
      expect(result.content).toContain(firstContent);
      expect(result.content).toContain(secondContent);
    });

        // 【補足】``` で囲まれたコードブロック内の `@` は取り込み指示ではなくコード例なので
        // 無視されること（コード例が勝手に展開されると困る）を検証する。
    it('should ignore imports inside code blocks', async () => {
      const content = [
        'Normal content @./should-import.md',
        '```',
        'code block with @./should-not-import.md',
        '```',
        'More content @./should-import2.md',
      ].join('\n');
      const projectRoot = testPath('test', 'project');
      const basePath = testPath(projectRoot, 'src');
      const importedContent1 = 'Imported 1';
      const importedContent2 = 'Imported 2';
      // Only the imports outside code blocks should be processed
            // コードブロックの外にある取り込みだけが処理されるはず
      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile
        .mockResolvedValueOnce(importedContent1)
        .mockResolvedValueOnce(importedContent2);
      const result = await processImports(
        content,
        basePath,
        true,
        undefined,
        projectRoot,
      );

      // Use marked to verify imported content is present
            // marked を使い、取り込んだ内容が含まれていることを確認する
      expect(result.content).toContain(importedContent1);
      expect(result.content).toContain(importedContent2);

      // Use marked to find code blocks and verify the import wasn't processed
            // marked でコードブロックを探し、その中の取り込みが処理されていないことを確認する
      const codeBlocks = findCodeBlocks(result.content);
      const hasUnprocessedImport = codeBlocks.some((block) =>
        block.content.includes('@./should-not-import.md'),
      );
      expect(hasUnprocessedImport).toBe(true);

      // Verify no import comment was created for the code block import
            // コードブロック内の取り込みに対して取り込みコメントが作られていないことを確認する
      const comments = findMarkdownComments(result.content);
      expect(comments.some((c) => c.includes('should-not-import.md'))).toBe(
        false,
      );
    });

        // 【補足】バッククォート 1 つのインラインコード内の `@` も無視されることを検証する。
    it('should ignore imports inside inline code', async () => {
      const content = [
        'Normal content @./should-import.md',
        '`code with import @./should-not-import.md`',
        'More content @./should-import2.md',
      ].join('\n');
      const projectRoot = testPath('test', 'project');
      const basePath = testPath(projectRoot, 'src');
      const importedContent1 = 'Imported 1';
      const importedContent2 = 'Imported 2';
      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile
        .mockResolvedValueOnce(importedContent1)
        .mockResolvedValueOnce(importedContent2);
      const result = await processImports(
        content,
        basePath,
        true,
        undefined,
        projectRoot,
      );

      // Verify imported content is present
            // 取り込んだ内容が含まれていることを確認する
      expect(result.content).toContain(importedContent1);
      expect(result.content).toContain(importedContent2);

      // Use marked to find inline code spans
            // marked でインラインコード部分を探す
      const codeBlocks = findCodeBlocks(result.content);
      const inlineCodeSpans = codeBlocks.filter(
        (block) => block.type === 'inline_code',
      );

      // Verify the inline code span still contains the unprocessed import
            // インラインコードには未処理の取り込み記述がそのまま残っていることを確認する
      expect(
        inlineCodeSpans.some((span) =>
          span.content.includes('@./should-not-import.md'),
        ),
      ).toBe(true);

      // Verify no import comments were created for inline code imports
            // インラインコード内の取り込みに対して取り込みコメントが作られていないことを確認する
      const comments = findMarkdownComments(result.content);
      expect(comments.some((c) => c.includes('should-not-import.md'))).toBe(
        false,
      );
    });

    it('should handle nested tokens and non-unique content correctly', async () => {
      // This test verifies the robust findCodeRegions implementation
      // that recursively walks the token tree and handles non-unique content
            // このテストは、トークンツリーを再帰的にたどり、同じ内容が複数回出てくる場合も
            // 正しく扱える堅牢な findCodeRegions 実装を検証する
            // 【補足】同一のインラインコード文字列が 2 回出ると、単純な indexOf ベースの位置特定では
            // 2 つ目を取り違える恐れがある。その回帰を防ぐためのテスト。
      const content = [
        'Normal content @./should-import.md',
        'Paragraph with `inline code @./should-not-import.md` and more text.',
        'Another paragraph with the same `inline code @./should-not-import.md` text.',
        'More content @./should-import2.md',
      ].join('\n');
      const projectRoot = testPath('test', 'project');
      const basePath = testPath(projectRoot, 'src');
      const importedContent1 = 'Imported 1';
      const importedContent2 = 'Imported 2';
      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile
        .mockResolvedValueOnce(importedContent1)
        .mockResolvedValueOnce(importedContent2);
      const result = await processImports(
        content,
        basePath,
        true,
        undefined,
        projectRoot,
      );

      // Should process imports outside code regions
            // コード領域の外にある取り込みは処理されるはず
      expect(result.content).toContain(importedContent1);
      expect(result.content).toContain(importedContent2);

      // Should preserve imports inside inline code (both occurrences)
            // インラインコード内の取り込みは（2 箇所とも）そのまま残るはず
      expect(result.content).toContain('`inline code @./should-not-import.md`');

      // Should not have processed the imports inside code regions
            // コード領域内の取り込みは処理されていないはず
      expect(result.content).not.toContain(
        '<!-- Imported from: ./should-not-import.md -->',
      );
    });

    it('should not process imports in repeated inline code blocks', async () => {
      const content = '`@noimport` and `@noimport`';
      const projectRoot = testPath('test', 'project');
      const basePath = testPath(projectRoot, 'src');

      const result = await processImports(
        content,
        basePath,
        true,
        undefined,
        projectRoot,
      );

      expect(result.content).toBe(content);
    });

        // 【補足】インラインコード内の ` @import` でも取り込まれず、importTree.imports も
        // 作られない（undefined）ことを検証する。
    it('should not import when @ is inside an inline code block', async () => {
      const content =
        'We should not ` @import` when the symbol is inside an inline code string.';
      const testRootDir = testPath('test', 'project');
      const result = await processImports(content, testRootDir);
      expect(result.content).toBe(content);
      expect(result.importTree.imports).toBeUndefined();
    });

        // 【補足】プロジェクトルート内であれば親ディレクトリ（../）やサブディレクトリからの取り込みは許可される。
    it('should allow imports from parent and subdirectories within project root', async () => {
      const content =
        'Parent import: @../parent.md Subdir import: @./components/sub.md';
      const projectRoot = testPath('test', 'project');
      const basePath = testPath(projectRoot, 'src');
      const importedParent = 'Parent file content';
      const importedSub = 'Subdir file content';
      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile
        .mockResolvedValueOnce(importedParent)
        .mockResolvedValueOnce(importedSub);
      const result = await processImports(
        content,
        basePath,
        true,
        undefined,
        projectRoot,
      );
      expect(result.content).toContain(importedParent);
      expect(result.content).toContain(importedSub);
    });

        // 【補足】セキュリティ上重要: ../../../etc/passwd のようにプロジェクトルート外へ出るパスは
        // ブロックされ、ファイル内容が LLM に渡らないことを検証する。
    it('should reject imports outside project root', async () => {
      const content = 'Outside import: @../../../etc/passwd';
      const projectRoot = testPath('test', 'project');
      const basePath = testPath(projectRoot, 'src');
      const result = await processImports(
        content,
        basePath,
        true,
        undefined,
        projectRoot,
      );
      expect(result.content).toContain(
        '<!-- Import blocked: ../../../etc/passwd - outside project root -->',
      );
    });

        // 【補足】出力文字列に加えて、取り込み関係を表す importTree（ルート → nested.md → inner.md、
        // ルート → simple.md）が正しい入れ子構造で返ることを検証する。
    it('should build import tree structure', async () => {
      const content = 'Main content @./nested.md @./simple.md';
      const projectRoot = testPath('test', 'project');
      const basePath = testPath(projectRoot, 'src');
      const nestedContent = 'Nested @./inner.md content';
      const simpleContent = 'Simple content';
      const innerContent = 'Inner content';

      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile
        .mockResolvedValueOnce(nestedContent)
        .mockResolvedValueOnce(simpleContent)
        .mockResolvedValueOnce(innerContent);

      const result = await processImports(content, basePath, true);

      // Use marked to find and validate import comments
            // marked で取り込みコメントを探して検証する
      const comments = findMarkdownComments(result.content);
      const importComments = comments.filter((c) =>
        c.includes('Imported from:'),
      );

      expect(importComments.some((c) => c.includes('./nested.md'))).toBe(true);
      expect(importComments.some((c) => c.includes('./simple.md'))).toBe(true);
      expect(importComments.some((c) => c.includes('./inner.md'))).toBe(true);

      // Use marked to validate the markdown structure is well-formed
            // marked で Markdown 構造が正しい形であることを検証する
      const tokens = parseMarkdown(result.content);
      expect(tokens).toBeDefined();
      expect(tokens.length).toBeGreaterThan(0);

      // Verify the content contains expected text using marked parsing
            // marked でパースした段落テキストに、期待する文字列が含まれていることを確認する
      const textContent = tokens
        .filter((token) => token.type === 'paragraph')
        .map((token) => token.raw)
        .join(' ');

      expect(textContent).toContain('Main content');
      expect(textContent).toContain('Nested');
      expect(textContent).toContain('Simple content');
      expect(textContent).toContain('Inner content');

      // Verify import tree structure
            // 取り込みツリーの構造を確認する
      expect(result.importTree.path).toBe('unknown'); // No currentFile set in test （テストでは currentFile を設定していないため 'unknown'）
      expect(result.importTree.imports).toHaveLength(2);

      // First import: nested.md
      // Check that the paths match using includes to handle potential absolute/relative differences
            // 1 つ目の取り込み: nested.md
            // 絶対パス／相対パスの表記差に対応できるよう、パスの一致は toContain（部分一致）で確認する
      const expectedNestedPath = testPath(projectRoot, 'src', 'nested.md');

      expect(result.importTree.imports![0].path).toContain(expectedNestedPath);
      expect(result.importTree.imports![0].imports).toHaveLength(1);

      const expectedInnerPath = testPath(projectRoot, 'src', 'inner.md');
      expect(result.importTree.imports![0].imports![0].path).toContain(
        expectedInnerPath,
      );
      expect(result.importTree.imports![0].imports![0].imports).toBeUndefined();

      // Second import: simple.md
            // 2 つ目の取り込み: simple.md
      const expectedSimplePath = testPath(projectRoot, 'src', 'simple.md');
      expect(result.importTree.imports![1].path).toContain(expectedSimplePath);
      expect(result.importTree.imports![1].imports).toBeUndefined();
    });

        // 【補足】'flat' 形式（Claude 風の出力）では入れ子にせず、`--- File: ... ---` と
        // `--- End of File: ... ---` で区切ったファイルを一意・順序どおりに並べることを検証する。
    it('should produce flat output in Claude-style with unique files in order', async () => {
      const content = 'Main @./nested.md content @./simple.md';
      const projectRoot = testPath('test', 'project');
      const basePath = testPath(projectRoot, 'src');
      const nestedContent = 'Nested @./inner.md content';
      const simpleContent = 'Simple content';
      const innerContent = 'Inner content';

      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile
        .mockResolvedValueOnce(nestedContent)
        .mockResolvedValueOnce(simpleContent)
        .mockResolvedValueOnce(innerContent);

      const result = await processImports(
        content,
        basePath,
        true,
        undefined,
        projectRoot,
        'flat',
      );

      // Use marked to parse the output and validate structure
            // marked で出力をパースし、構造を検証する
      const tokens = parseMarkdown(result.content);
      expect(tokens).toBeDefined();

      // Find all file markers using marked parsing
            // marked のパース結果から全ファイルのマーカーを探す
      const fileMarkers: string[] = [];
      const endMarkers: string[] = [];

      function walkTokens(tokenList: unknown[]) {
        for (const token of tokenList) {
          const t = token as { type: string; raw: string; tokens?: unknown[] };
          if (t.type === 'paragraph' && t.raw.includes('--- File:')) {
            const match = t.raw.match(/--- File: (.+?) ---/);
            if (match) {
              // Normalize the path before adding to fileMarkers
                            // fileMarkers に追加する前にパスを正規化する
              fileMarkers.push(path.normalize(match[1]));
            }
          }
          if (t.type === 'paragraph' && t.raw.includes('--- End of File:')) {
            const match = t.raw.match(/--- End of File: (.+?) ---/);
            if (match) {
              // Normalize the path before adding to endMarkers
                            // endMarkers に追加する前にパスを正規化する
              endMarkers.push(path.normalize(match[1]));
            }
          }
          if (t.tokens) {
            walkTokens(t.tokens);
          }
        }
      }

      walkTokens(tokens);

      // Verify all expected files are present
            // 期待するファイルがすべて含まれていることを確認する
      const expectedFiles = ['nested.md', 'simple.md', 'inner.md'];

      // Check that each expected file is present in the content
            // 期待する各ファイル名が出力に含まれていることを確認する
      expectedFiles.forEach((file) => {
        expect(result.content).toContain(file);
      });

      // Verify content is present
            // 各ファイルの内容が含まれていることを確認する
      expect(result.content).toContain(
        'Main @./nested.md content @./simple.md',
      );
      expect(result.content).toContain('Nested @./inner.md content');
      expect(result.content).toContain('Simple content');
      expect(result.content).toContain('Inner content');

      // Verify end markers exist
            // 終了マーカーが存在することを確認する
      expect(endMarkers.length).toBeGreaterThan(0);
    });

        // 【補足】flat 形式で同じファイルが 2 回取り込まれても、読み込みは 1 回・出力も 1 回だけで
        // あることを検証する（重複でトークンを浪費しないため）。
    it('should not duplicate files in flat output if imported multiple times', async () => {
      const content = 'Main @./dup.md again @./dup.md';
      const projectRoot = testPath('test', 'project');
      const basePath = testPath(projectRoot, 'src');
      const dupContent = 'Duplicated content';

      // Reset mocks
            // モックをリセットする
      mockedFs.access.mockReset();
      mockedFs.readFile.mockReset();

      // Set up mocks
            // モックを設定する
      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile.mockResolvedValue(dupContent);

            // 【注意: 実装との差異】下の行末コメントの引数名は実装と一致しない。processImports() の
            // 第 3 引数は debugMode、第 4 引数は importState（取り込み状態）、第 6 引数は importFormat。
            // 'flat' を第 6 引数で渡している点は正しい。
      const result = await processImports(
        content,
        basePath,
        true, // followImports （取り込みを追う）
        undefined, // allowedPaths （許可パス）
        projectRoot,
        'flat', // outputFormat （出力形式）
      );

      // Verify readFile was called only once for dup.md
            // dup.md に対する readFile の呼び出しが 1 回だけであることを確認する
      expect(mockedFs.readFile).toHaveBeenCalledTimes(1);

      // Check that the content contains the file content only once
            // ファイル内容が出力に 1 回だけ含まれていることを確認する
      const contentStr = result.content;
      const firstIndex = contentStr.indexOf('Duplicated content');
      const lastIndex = contentStr.lastIndexOf('Duplicated content');
      expect(firstIndex).toBeGreaterThan(-1); // Content should exist （内容が存在すること）
      expect(firstIndex).toBe(lastIndex); // Should only appear once （1 回だけ現れること）
    });

    it('should handle nested imports in flat output', async () => {
      const content = 'Root @./a.md';
      const projectRoot = testPath('test', 'project');
      const basePath = testPath(projectRoot, 'src');
      const aContent = 'A @./b.md';
      const bContent = 'B content';

      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile
        .mockResolvedValueOnce(aContent)
        .mockResolvedValueOnce(bContent);

      const result = await processImports(
        content,
        basePath,
        true,
        undefined,
        projectRoot,
        'flat',
      );

      // Verify all files are present by checking for their basenames
            // ベース名をチェックして、すべてのファイルが含まれていることを確認する
      expect(result.content).toContain('a.md');
      expect(result.content).toContain('b.md');

      // Verify content is in the correct order
            // 内容が正しい順序（ルート → a.md → b.md）で並んでいることを確認する
      const contentStr = result.content;
      const aIndex = contentStr.indexOf('a.md');
      const bIndex = contentStr.indexOf('b.md');
      const rootIndex = contentStr.indexOf('Root @./a.md');

      expect(rootIndex).toBeLessThan(aIndex);
      expect(aIndex).toBeLessThan(bIndex);

      // Verify content is present
            // 内容が含まれていることを確認する
      expect(result.content).toContain('Root @./a.md');
      expect(result.content).toContain('A @./b.md');
      expect(result.content).toContain('B content');
    });

        // 【補足】存在しないファイルは failedImports に「どのファイルの、どの取り込みが、なぜ失敗したか」
        // として記録されることを検証する（tree 形式）。呼び出し側（memoryDiscovery.ts）が
        // ユーザーへの警告表示などに使う情報。
    it('should return failedImports for non-existent files (tree format)', async () => {
      const content = 'Content @./nonexistent.md more content';
      const projectRoot = testPath('test', 'project');
      const basePath = testPath(projectRoot, 'src');
      const currentFile = testPath(projectRoot, 'src', 'AGENTS.md');

      mockedFs.access.mockRejectedValue(new Error('ENOENT: no such file'));

      const result = await processImports(
        content,
        basePath,
        false,
        {
          processedFiles: new Set([currentFile]),
          maxDepth: 5,
          currentDepth: 0,
          currentFile,
        },
        projectRoot,
      );

      expect(result.failedImports).toHaveLength(1);
      expect(result.failedImports[0].importPath).toBe('./nonexistent.md');
      expect(result.failedImports[0].sourceFile).toBe(currentFile);
      expect(result.failedImports[0].error).toContain('ENOENT');
    });

        // 【補足】flat 形式でも同様に failedImports が返ることを検証する。
    it('should return failedImports for non-existent files (flat format)', async () => {
      const content = 'Content @./nonexistent.md more content';
      const projectRoot = testPath('test', 'project');
      const basePath = testPath(projectRoot, 'src');
      const currentFile = testPath(projectRoot, 'src', 'AGENTS.md');

      mockedFs.access.mockRejectedValue(new Error('ENOENT: no such file'));

      const result = await processImports(
        content,
        basePath,
        false,
        {
          processedFiles: new Set([currentFile]),
          maxDepth: 5,
          currentDepth: 0,
          currentFile,
        },
        projectRoot,
        'flat',
      );

      expect(result.failedImports).toHaveLength(1);
      expect(result.failedImports[0].importPath).toBe('./nonexistent.md');
      expect(result.failedImports[0].sourceFile).toContain('AGENTS.md');
      expect(result.failedImports[0].error).toContain('ENOENT');
    });

        // 【補足】プロジェクトルート外を指す取り込みは blockedExternalImports に記録されることを検証する
        // （外部ファイルの取り込みをユーザーに確認・許可させる用途のための情報）。【推測】
    it('should return blockedExternalImports for paths outside project root', async () => {
      const content = 'Content @../../outside/secret.md more content';
      const projectRoot = testPath('test', 'project');
      const basePath = testPath(projectRoot, 'src');
      const currentFile = testPath(projectRoot, 'src', 'AGENTS.md');

      const result = await processImports(
        content,
        basePath,
        false,
        {
          processedFiles: new Set([currentFile]),
          maxDepth: 5,
          currentDepth: 0,
          currentFile,
        },
        projectRoot,
      );

      expect(result.blockedExternalImports).toHaveLength(1);
      expect(result.blockedExternalImports[0].importPath).toBe(
        '../../outside/secret.md',
      );
      expect(result.blockedExternalImports[0].sourceFile).toBe(currentFile);
    });

        // 【補足】サブディレクトリ（src）にあるファイルからの ./ や ../ の取り込みが、
        // そのファイルのディレクトリ（basePath）を基準に解決されることを検証する。
    it('should resolve relative path imports correctly from subdirectory', async () => {
      const projectRoot = testPath('test', 'project');
      const basePath = testPath(projectRoot, 'src');
      const importedContent = 'Shared context content';

      // First call for ./shared/context.md, second for ../docs/guide.md
            // 1 回目の呼び出しは ./shared/context.md 用、2 回目は ../docs/guide.md 用
      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile
        .mockResolvedValueOnce(importedContent)
        .mockResolvedValueOnce('Guide content');

      const content =
        'Include shared: @./shared/context.md\nInclude guide: @../docs/guide.md';

      const result = await processImports(
        content,
        basePath,
        false,
        undefined,
        projectRoot,
      );

      expect(result.content).toContain(importedContent);
      expect(result.content).toContain('Guide content');
      expect(result.failedImports).toHaveLength(0);
      expect(result.blockedExternalImports).toHaveLength(0);

      // Verify correct path resolution
            // パスが正しく解決されていることを確認する
      expect(mockedFs.readFile).toHaveBeenCalledWith(
        path.resolve(basePath, './shared/context.md'),
        'utf-8',
      );
      expect(mockedFs.readFile).toHaveBeenCalledWith(
        path.resolve(basePath, '../docs/guide.md'),
        'utf-8',
      );
    });

        // 【補足】`./` を付けない `@utils/helpers.md` 形式（拡張子付き）も相対パスとして取り込まれることを検証する。
    it('should resolve bare relative path imports (without ./ prefix)', async () => {
      const projectRoot = testPath('test', 'project');
      const basePath = testPath(projectRoot, 'src');
      const importedContent = 'Utils content';

      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile.mockResolvedValueOnce(importedContent);

      const content = 'Include: @utils/helpers.md';

      const result = await processImports(
        content,
        basePath,
        false,
        undefined,
        projectRoot,
      );

      expect(result.content).toContain(importedContent);
      expect(result.failedImports).toHaveLength(0);
      expect(mockedFs.readFile).toHaveBeenCalledWith(
        path.resolve(basePath, 'utils/helpers.md'),
        'utf-8',
      );
    });
  });

    // 【補足】validateImportPath(importPath, basePath, allowedDirectories) は、取り込みパスが
    // 許可ディレクトリのいずれかの配下にあるかを判定する（true = 許可）。パストラバーサル対策の要。
  describe('validateImportPath', () => {
        // 【補足】URL（https:, http:, file:）からの取り込みは常に拒否する（外部取得による情報漏えい・改ざんを防ぐ）。
    it('should reject URLs', () => {
      const basePath = testPath('base');
      const allowedPath = testPath('allowed');
      expect(
        validateImportPath('https://example.com/file.md', basePath, [
          allowedPath,
        ]),
      ).toBe(false);
      expect(
        validateImportPath('http://example.com/file.md', basePath, [
          allowedPath,
        ]),
      ).toBe(false);
      expect(
        validateImportPath('file:///path/to/file.md', basePath, [allowedPath]),
      ).toBe(false);
    });

    it('should allow paths within allowed directories', () => {
      const basePath = path.resolve(testPath('base'));
      const allowedPath = path.resolve(testPath('allowed'));

      // Test relative paths - resolve them against basePath
            // 相対パスを検証する（basePath を基準に解決される）
      const relativePath = './file.md';
      path.resolve(basePath, relativePath);
      expect(validateImportPath(relativePath, basePath, [basePath])).toBe(true);

      // Test parent directory access (should be allowed if parent is in allowed paths)
            // 親ディレクトリへのアクセスを検証する（親が許可パスに含まれていれば許可されるはず）
      const parentPath = path.dirname(basePath);
      if (parentPath !== basePath) {
        // Only test if parent is different
                // 親ディレクトリが異なる場合のみテストする
                // 【補足】ルートディレクトリ（/）では dirname が自分自身になるため、その場合は飛ばす。
        const parentRelativePath = '../file.md';
        path.resolve(basePath, parentRelativePath);
        expect(
          validateImportPath(parentRelativePath, basePath, [parentPath]),
        ).toBe(true);

        path.resolve(basePath, 'sub');
        const resultSub = validateImportPath('sub', basePath, [basePath]);
        expect(resultSub).toBe(true);
      }

      // Test allowed path access - use a file within the allowed directory
            // 許可パスへのアクセスを検証する（許可ディレクトリ配下のファイルを使う）
      const allowedSubPath = 'nested';
      const allowedFilePath = path.join(allowedPath, allowedSubPath, 'file.md');
      expect(validateImportPath(allowedFilePath, basePath, [allowedPath])).toBe(
        true,
      );
    });

    it('should reject paths outside allowed directories', () => {
      const basePath = path.resolve(testPath('base'));
      const allowedPath = path.resolve(testPath('allowed'));
      const forbiddenPath = path.resolve(testPath('forbidden'));

      // Forbidden path should be blocked
            // 禁止パスはブロックされるはず
      expect(validateImportPath(forbiddenPath, basePath, [allowedPath])).toBe(
        false,
      );

      // Relative path to forbidden directory should be blocked
            // 禁止ディレクトリへの相対パスもブロックされるはず
      const relativeToForbidden = path.relative(
        basePath,
        path.join(forbiddenPath, 'file.md'),
      );
      expect(
        validateImportPath(relativeToForbidden, basePath, [allowedPath]),
      ).toBe(false);

      // Path that tries to escape the base directory should be blocked
            // ベースディレクトリから抜け出そうとするパスはブロックされるはず
      const escapingPath = path.join('..', '..', 'sensitive', 'file.md');
      expect(validateImportPath(escapingPath, basePath, [basePath])).toBe(
        false,
      );
    });

    it('should handle multiple allowed directories', () => {
      const basePath = path.resolve(testPath('base'));
      const allowed1 = path.resolve(testPath('allowed1'));
      const allowed2 = path.resolve(testPath('allowed2'));

      // File not in any allowed path
            // どの許可パスにも含まれないファイル
      const otherPath = path.resolve(testPath('other', 'file.md'));
      expect(
        validateImportPath(otherPath, basePath, [allowed1, allowed2]),
      ).toBe(false);

      // File in first allowed path
            // 1 つ目の許可パス内のファイル
      const file1 = path.join(allowed1, 'nested', 'file.md');
      expect(validateImportPath(file1, basePath, [allowed1, allowed2])).toBe(
        true,
      );

      // File in second allowed path
            // 2 つ目の許可パス内のファイル
      const file2 = path.join(allowed2, 'nested', 'file.md');
      expect(validateImportPath(file2, basePath, [allowed1, allowed2])).toBe(
        true,
      );

      // Test with relative path to allowed directory
            // 許可ディレクトリへの相対パスでも検証する
      const relativeToAllowed1 = path.relative(basePath, file1);
      expect(
        validateImportPath(relativeToAllowed1, basePath, [allowed1, allowed2]),
      ).toBe(true);
    });

    it('should handle relative paths correctly', () => {
      const basePath = path.resolve(testPath('base'));
      const parentPath = path.resolve(testPath('parent'));

      // Current directory file access
            // カレントディレクトリのファイルへのアクセス
      expect(validateImportPath('file.md', basePath, [basePath])).toBe(true);

      // Explicit current directory file access
            // ./ を明示したカレントディレクトリのファイルへのアクセス
      expect(validateImportPath('./file.md', basePath, [basePath])).toBe(true);

      // Parent directory access - should be blocked unless parent is in allowed paths
            // 親ディレクトリへのアクセス（親が許可パスに無ければブロックされるはず）
      const parentFile = path.join(parentPath, 'file.md');
      const relativeToParent = path.relative(basePath, parentFile);
      expect(validateImportPath(relativeToParent, basePath, [basePath])).toBe(
        false,
      );

      // Parent directory access when parent is in allowed paths
            // 親ディレクトリが許可パスに含まれている場合のアクセス
      expect(
        validateImportPath(relativeToParent, basePath, [basePath, parentPath]),
      ).toBe(true);

      // Nested relative path
            // ネストした相対パス
      const nestedPath = path.join('nested', 'sub', 'file.md');
      expect(validateImportPath(nestedPath, basePath, [basePath])).toBe(true);
    });

    it('should handle absolute paths correctly', () => {
      const basePath = path.resolve(testPath('base'));
      const allowedPath = path.resolve(testPath('allowed'));
      const forbiddenPath = path.resolve(testPath('forbidden'));

      // Allowed path should work - file directly in allowed directory
            // 許可パスは通るはず（許可ディレクトリ直下のファイル）
      const allowedFilePath = path.join(allowedPath, 'file.md');
      expect(validateImportPath(allowedFilePath, basePath, [allowedPath])).toBe(
        true,
      );

      // Allowed path should work - file in subdirectory of allowed directory
            // 許可パスは通るはず（許可ディレクトリのサブディレクトリ内のファイル）
      const allowedNestedPath = path.join(allowedPath, 'nested', 'file.md');
      expect(
        validateImportPath(allowedNestedPath, basePath, [allowedPath]),
      ).toBe(true);

      // Forbidden path should be blocked
            // 禁止パスはブロックされるはず
      const forbiddenFilePath = path.join(forbiddenPath, 'file.md');
      expect(
        validateImportPath(forbiddenFilePath, basePath, [allowedPath]),
      ).toBe(false);

      // Relative path to allowed directory should work
            // 許可ディレクトリへの相対パスは通るはず
      const relativeToAllowed = path.relative(basePath, allowedFilePath);
      expect(
        validateImportPath(relativeToAllowed, basePath, [allowedPath]),
      ).toBe(true);

      // Path that resolves to the same file but via different relative segments
            // 異なる相対セグメント（./../allowed/file.md）を経由して同じファイルに解決されるパス
            // 【補足】文字列比較ではなく、正規化して解決した実パスで判定していることを確かめる。
      const dotPath = path.join(
        '.',
        '..',
        path.basename(allowedPath),
        'file.md',
      );
      expect(validateImportPath(dotPath, basePath, [allowedPath])).toBe(true);
    });
  });

    // 【補足】collectImportParentMap(imports, parentPath) は取り込みツリーを再帰的にたどり、
    // Map<子のパス, 直接の親のパス> を作る。memoryDiscovery.ts で「どのファイル経由で
    // 取り込まれたか」を追跡するために使われる。
  describe('collectImportParentMap', () => {
    it('should return empty map for empty imports', () => {
      const result = collectImportParentMap([], '/root/AGENTS.md');
      expect(result.size).toBe(0);
    });

    it('should map direct children to parent', () => {
      const imports: MemoryFile[] = [
        { path: '/app/child1.md' },
        { path: '/app/child2.md' },
      ];
      const result = collectImportParentMap(imports, '/app/AGENTS.md');
      expect(result.get('/app/child1.md')).toBe('/app/AGENTS.md');
      expect(result.get('/app/child2.md')).toBe('/app/AGENTS.md');
      expect(result.size).toBe(2);
    });

    it('should handle nested imports with correct parent mapping', () => {
      const imports: MemoryFile[] = [
        {
          path: '/app/child.md',
          imports: [{ path: '/app/grandchild.md' }],
        },
      ];
      const result = collectImportParentMap(imports, '/app/AGENTS.md');
      expect(result.get('/app/child.md')).toBe('/app/AGENTS.md');
      expect(result.get('/app/grandchild.md')).toBe('/app/child.md');
      expect(result.size).toBe(2);
    });

        // 【補足】パスが 'unknown'（currentFile 未設定のルート）の要素は Map に含めないことを検証する。
    it('should skip entries with path "unknown"', () => {
      const imports: MemoryFile[] = [
        { path: 'unknown' },
        { path: '/app/real.md' },
      ];
      const result = collectImportParentMap(imports, '/app/AGENTS.md');
      expect(result.has('unknown')).toBe(false);
      expect(result.get('/app/real.md')).toBe('/app/AGENTS.md');
      expect(result.size).toBe(1);
    });

    it('should handle deeply nested import tree', () => {
      const imports: MemoryFile[] = [
        {
          path: '/a.md',
          imports: [
            {
              path: '/b.md',
              imports: [{ path: '/c.md' }],
            },
          ],
        },
      ];
      const result = collectImportParentMap(imports, '/root.md');
      expect(result.get('/a.md')).toBe('/root.md');
      expect(result.get('/b.md')).toBe('/a.md');
      expect(result.get('/c.md')).toBe('/b.md');
      expect(result.size).toBe(3);
    });
  });

    // 【補足】isValidImportPath() は本文中の `@xxx` が「ファイルパスらしいか」を判定するヒューリスティック。
    // `@someone` のようなメンションや `@types/node` のような npm パッケージ名を誤って
    // ファイル取り込みとして扱わないために必要。
  describe('isValidImportPath', () => {
    describe('should accept valid file paths', () => {
      it('accepts explicit relative paths with ./', () => {
        expect(isValidImportPath('./src/config.ts')).toBe(true);
        expect(isValidImportPath('./file.md')).toBe(true);
        expect(isValidImportPath('./.hidden/rules.md')).toBe(true);
      });

      it('accepts parent-relative paths with ../', () => {
        expect(isValidImportPath('../shared/rules.md')).toBe(true);
        expect(isValidImportPath('../config.yaml')).toBe(true);
      });

      it('accepts home-relative paths with ~/', () => {
        expect(isValidImportPath('~/rules.md')).toBe(true);
        expect(isValidImportPath('~/.claude/CLAUDE.md')).toBe(true);
      });

      it('accepts absolute paths', () => {
        expect(isValidImportPath('/etc/config.yaml')).toBe(true);
        expect(isValidImportPath('/home/user/rules.md')).toBe(true);
      });

      it('accepts bare filenames with extensions', () => {
        expect(isValidImportPath('config.yaml')).toBe(true);
        expect(isValidImportPath('rules.md')).toBe(true);
        expect(isValidImportPath('.env')).toBe(true);
      });

            // 【補足】拡張子の無い単語（Makefile, admin 等）はメンションと区別できないため、あえて拒否する。
      it('rejects bare filenames without extensions (could be mentions)', () => {
        expect(isValidImportPath('Makefile')).toBe(false);
        expect(isValidImportPath('README')).toBe(false);
        expect(isValidImportPath('Dockerfile')).toBe(false);
        expect(isValidImportPath('admin')).toBe(false);
        expect(isValidImportPath('someone')).toBe(false);
      });

      it('accepts paths with slash and file extension', () => {
        expect(isValidImportPath('src/utils/file.ts')).toBe(true);
        expect(isValidImportPath('docs/api.md')).toBe(true);
        expect(isValidImportPath('config/settings.json')).toBe(true);
      });

            // 【補足】先頭セグメントがドットで始まる（.config/ など）場合は拡張子が無くてもパスとみなす。
      it('accepts paths where first segment has a dot', () => {
        expect(isValidImportPath('.config/rules')).toBe(true);
        expect(isValidImportPath('.claude/agents')).toBe(true);
      });
    });

    describe('should reject non-file-path patterns', () => {
            // 【補足】`@testing-library/react` の @ を除いた形のような「単語/単語」（拡張子なし）は
            // npm のスコープ付きパッケージ名の可能性が高いので拒否する。
      it('rejects npm scoped package names (bare word + slash, no extension)', () => {
        expect(isValidImportPath('testing-library/react')).toBe(false);
        expect(isValidImportPath('testing-library/user-event')).toBe(false);
        expect(isValidImportPath('babel/preset-env')).toBe(false);
        expect(isValidImportPath('types/node')).toBe(false);
        expect(isValidImportPath('emotion/styled')).toBe(false);
      });

      it('rejects paths starting with @', () => {
        expect(isValidImportPath('@testing-library/react')).toBe(false);
        expect(isValidImportPath('@types/node')).toBe(false);
        expect(isValidImportPath('@@double')).toBe(false);
      });

      it('rejects paths starting with special characters', () => {
        expect(isValidImportPath('#channel')).toBe(false);
        expect(isValidImportPath('%something')).toBe(false);
        expect(isValidImportPath('***bold***')).toBe(false);
        expect(isValidImportPath('(parenthetical)')).toBe(false);
      });

      it('rejects bare "/" path', () => {
        expect(isValidImportPath('/')).toBe(false);
      });

      it('rejects empty string', () => {
        expect(isValidImportPath('')).toBe(false);
      });

      it('rejects paths starting with non-path characters', () => {
        expect(isValidImportPath('!important')).toBe(false);
        expect(isValidImportPath('+addition')).toBe(false);
      });
    });

    describe('edge cases', () => {
            // 【補足】途中のセグメント（src.old）にドットがあればパスとみなす。
      it('accepts multi-segment paths with extension in middle', () => {
        expect(isValidImportPath('src.old/utils/helpers')).toBe(true);
      });

      it('rejects multi-segment package-like paths without any extension', () => {
        expect(isValidImportPath('some-lib/sub-package/module')).toBe(false);
      });

      it('accepts paths with numbers', () => {
        expect(isValidImportPath('config2.yaml')).toBe(true);
        expect(isValidImportPath('0-init.sql')).toBe(true);
      });

      it('accepts paths starting with underscore or dash (with extension)', () => {
        expect(isValidImportPath('_helpers.ts')).toBe(true);
        expect(isValidImportPath('-config.md')).toBe(true);
      });

      it('rejects bare words that look like mentions', () => {
        expect(isValidImportPath('admin')).toBe(false);
        expect(isValidImportPath('someone')).toBe(false);
        expect(isValidImportPath('help')).toBe(false);
      });
    });
  });
});
