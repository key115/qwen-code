/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: diff-utils.ts の getDiffContextSnippet() のテスト。
// この関数は編集前後の文字列を比べ、変更行の前後数行（コンテキスト行）だけを切り出したスニペットを返す。
// 離れた変更の間は '...' で省略される。編集ツール（edit.ts / write-file 等）が
// モデルに「どこがどう変わったか」を短く返すために使う【推測】。
import { describe, expect, it } from 'vitest';
import { getDiffContextSnippet } from './diff-utils.js';

describe('getDiffContextSnippet', () => {
  it('should return the whole new content if originalContent is empty', () => {
    const original = '';
    const modified = 'line1\nline2\nline3';
    expect(getDiffContextSnippet(original, modified)).toBe(modified);
  });

  it('should return the whole content if there are no changes', () => {
    const content = 'line1\nline2\nline3';
    expect(getDiffContextSnippet(content, content)).toBe(content);
  });

  it('should show added lines with context', () => {
    const original = '1\n2\n3\n4\n5\n6\n7\n8\n9\n10';
    const modified = '1\n2\n3\n4\n5\nadded\n6\n7\n8\n9\n10';
    // Default context is 5 lines.
    // デフォルトのコンテキストは前後 5 行。10 行程度のファイルなら全体が含まれるので結果は modified 全体になる。
    expect(getDiffContextSnippet(original, modified)).toBe(modified);
  });

  // 【補足】contextLines=2 で、2 行目付近と 19 行目付近の離れた 2 箇所を変更した場合、
  // それぞれの周辺だけが残り、間が '...' で省略されることを確認する。
  it('should use ellipses for changes far apart', () => {
    const original = Array.from({ length: 20 }, (_, i) => `${i + 1}`).join(
      '\n',
    );
    const modified = original
      .replace('2\n', '2\nadded1\n')
      .replace('19', '19\nadded2');
    const snippet = getDiffContextSnippet(original, modified, 2);

    expect(snippet).toContain('1\n2\nadded1\n3\n4');
    expect(snippet).toContain('...');
    expect(snippet).toContain('18\n19\nadded2\n20');
  });

  it('should respect custom contextLines', () => {
    const original = '1\n2\n3\n4\n5\n6\n7\n8\n9\n10';
    const modified = '1\n2\n3\n4\n5\nadded\n6\n7\n8\n9\n10';
    const snippet = getDiffContextSnippet(original, modified, 1);

    expect(snippet).toBe('...\n5\nadded\n6\n...');
  });

  // 【補足】近い変更同士はコンテキスト範囲が重なるため 1 つの範囲に結合され、間に '...' が入らないことを確認する。
  it('should handle multiple changes close together by merging ranges', () => {
    const original = '1\n2\n3\n4\n5\n6\n7\n8\n9\n10';
    const modified = '1\nadded1\n2\nadded2\n3\n4\n5\n6\n7\n8\n9\n10';
    const snippet = getDiffContextSnippet(original, modified, 1);

    expect(snippet).toBe('1\nadded1\n2\nadded2\n3\n...');
  });

  it('should handle removals', () => {
    const original = '1\n2\n3\n4\n5\n6\n7\n8\n9\n10';
    const modified = '1\n2\n3\n4\n6\n7\n8\n9\n10';
    const snippet = getDiffContextSnippet(original, modified, 1);

    expect(snippet).toBe('...\n4\n6\n...');
  });
});
