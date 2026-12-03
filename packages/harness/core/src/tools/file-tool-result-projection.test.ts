/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: file-tool-result-projection.ts の projectFileToolResultForExternalUse() のテスト。
// Edit / Write ツールの内部結果（元ファイル全文、置換前後の文字列、構造化パッチなど）を、
// 外部（ヘッドレス出力や SDK、engine/headless-projection.ts、services/transcript/session-writer.ts）向けの
// 小さな要約（ファイルパス、unified diff、追加/削除行数、書き込みバイト数）に変換する。
// ファイル全文を外部に流さないことで、出力サイズの肥大化と不要な内容の露出を防ぐ。
import { describe, expect, it } from 'vitest';
import {
  MAX_EXTERNAL_FILE_TOOL_DIFF_BYTES,
  projectFileToolResultForExternalUse,
} from './file-tool-result-projection.js';

describe('projectFileToolResultForExternalUse', () => {
  // 【補足】Edit の結果は diff（'@@ -1,1 +1,1 @@' 形式の unified diff）と行数統計だけになり、
  // originalFile / oldString / newString / structuredPatch は含まれないことを確認する。
  it('projects Edit results without complete file or replacement contents', () => {
    const projected = projectFileToolResultForExternalUse({
      filePath: '/workspace/example.ts',
      oldString: 'old',
      newString: 'new',
      originalFile: 'const value = "old";\n',
      structuredPatch: [
        {
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 1,
          lines: ['-const value = "old";', '+const value = "new";'],
        },
      ],
      userModified: false,
      replaceAll: false,
    });

    expect(projected).toEqual({
      success: true,
      file_path: '/workspace/example.ts',
      diff:
        '@@ -1,1 +1,1 @@\n-const value = "old";\n+const value = "new";\n',
      additions: 1,
      deletions: 1,
    });
    expect(projected).not.toHaveProperty('originalFile');
    expect(projected).not.toHaveProperty('oldString');
    expect(projected).not.toHaveProperty('newString');
    expect(projected).not.toHaveProperty('structuredPatch');
  });

  // 【補足】Write の結果は本文の代わりに書き込みバイト数を返す。'你好' は UTF-8 で 1 文字 3 バイトなので 6 バイト
  // （文字数ではなくバイト数で数えていることの確認）。
  it('projects Write results with byte count instead of file bodies', () => {
    const projected = projectFileToolResultForExternalUse({
      type: 'create',
      filePath: '/workspace/你好.txt',
      content: '你好',
      structuredPatch: [],
      originalFile: null,
    });

    expect(projected).toEqual({
      success: true,
      file_path: '/workspace/你好.txt',
      bytesWritten: 6,
      additions: 0,
      deletions: 0,
    });
    expect(projected).not.toHaveProperty('content');
    expect(projected).not.toHaveProperty('originalFile');
    expect(projected).not.toHaveProperty('structuredPatch');
  });

  // 【補足】10 万行の巨大な diff は MAX_EXTERNAL_FILE_TOOL_DIFF_BYTES 以下に切り詰めて diff_truncated: true を付けるが、
  // additions（追加行数）は切り詰め前の全量を正しく数える。また多バイト文字の途中で切って
  // 置換文字 '\uFFFD' が生じないことも確認する。
  it('bounds large UTF-8 diffs while retaining complete line statistics', () => {
    const addedLines = Array.from({ length: 100_000 }, () => '+你好');
    const projected = projectFileToolResultForExternalUse({
      filePath: '/workspace/large.txt',
      oldString: '',
      newString: 'large',
      originalFile: '',
      structuredPatch: [
        {
          oldStart: 1,
          oldLines: 0,
          newStart: 1,
          newLines: addedLines.length,
          lines: addedLines,
        },
      ],
      userModified: false,
      replaceAll: false,
    }) as Record<string, unknown>;

    expect(projected['diff_truncated']).toBe(true);
    expect(projected['additions']).toBe(addedLines.length);
    expect(Buffer.byteLength(projected['diff'] as string, 'utf8')).toBeLessThanOrEqual(
      MAX_EXTERNAL_FILE_TOOL_DIFF_BYTES,
    );
    expect(projected['diff']).not.toContain('\uFFFD');
  });

  // 【補足】Edit/Write の形をしていない結果は変換せず、同じ参照をそのまま返す。
  it('leaves unrelated tool results unchanged', () => {
    const result = { filePath: '/workspace/example.ts', content: 'partial' };
    expect(projectFileToolResultForExternalUse(result)).toBe(result);
  });
});
