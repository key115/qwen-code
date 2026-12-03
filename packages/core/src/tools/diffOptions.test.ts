/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getDiffStat, hasHunks, createPatchSmart } from './diffOptions.js';

// 【補足】このファイルの役割: diffOptions.ts の 3 つのユーティリティの単体テスト。
// - hasHunks(): パッチ文字列にハンク（`@@ ... @@` で始まる変更ブロック）があるかの判定
// - createPatchSmart(): 空白だけの変更でも差分が消えない unified diff 生成
// - getDiffStat(): 「モデルの提案」と「ユーザーの修正」を分けた追加/削除の行数・文字数の集計
// これらは edit.ts / write-file.ts などのファイル編集ツールの確認ダイアログとテレメトリで使われるため、
// 判定を誤ると「変更なし」と誤表示されたり統計が狂ったりする。

// 【補足】hasHunks: ヘッダー（Index/---/+++ 行）だけのパッチは「変更なし」と判定し、
// `@@` 行があるときだけ true になることを確認する。
describe('hasHunks', () => {
  it('should return false for empty string', () => {
    expect(hasHunks('')).toBe(false);
  });

  it('should return false for header-only patch (no changes)', () => {
    const headerOnly =
      'Index: test.txt\n===================================================================\n--- test.txt\tCurrent\n+++ test.txt\tProposed\n';
    expect(hasHunks(headerOnly)).toBe(false);
  });

  it('should return true when a hunk header is present', () => {
    const withHunk =
      'Index: test.txt\n===================================================================\n--- test.txt\tCurrent\n+++ test.txt\tProposed\n@@ -1,1 +1,1 @@\n-old\n+new\n';
    expect(hasHunks(withHunk)).toBe(true);
  });
});

// 【補足】createPatchSmart: まず空白無視で差分を作り、ハンクが無ければ空白込みで作り直す仕様の検証。
// 1 つ目の it は「インデントだけ変えた」ケースでも差分（`@@`・`-`/`+` 行）が出ることを確認する。
// これが無いと再インデントの編集が「No changes detected」と表示されてしまう。
describe('createPatchSmart', () => {
  it('should show diff for whitespace-only changes', () => {
    const patch = createPatchSmart(
      'test.java',
      '        foo();\n',
      '    foo();\n',
      'Current',
      'Proposed',
    );
    expect(patch).toContain('@@ ');
    expect(patch).toContain('-        foo();');
    expect(patch).toContain('+    foo();');
  });

  it('should show diff for content changes (mixed with whitespace)', () => {
    const patch = createPatchSmart(
      'test.java',
      '    foo();\n',
      '        bar();\n',
      'Current',
      'Proposed',
    );
    expect(patch).toContain('@@ ');
  });

  it('should produce a no-hunk patch when content is identical', () => {
    const patch = createPatchSmart(
      'test.java',
      'foo();\n',
      'foo();\n',
      'Current',
      'Proposed',
    );
    expect(hasHunks(patch)).toBe(false);
  });
});

// 【補足】getDiffStat(fileName, oldStr, aiStr, userStr) は 3 つの版を比較する:
//   oldStr → aiStr の差分 = model_*（モデルが提案した変更量）
//   aiStr → userStr の差分 = user_*（ユーザーが確認時に手で直した変更量）
// 文字数は差分行の先頭記号（+/-）を除いた長さ。例: 'line3' の追加は added_chars=5。
// 各 it はこの 2 系統が混ざらず正しく数えられることを、追加・削除・変更の組み合わせで確認する。
describe('getDiffStat', () => {
  const fileName = 'test.txt';

  it('should return 0 for all stats when there are no changes', () => {
    const oldStr = 'line1\nline2\n';
    const aiStr = 'line1\nline2\n';
    const userStr = 'line1\nline2\n';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 0,
      model_removed_lines: 0,
      model_added_chars: 0,
      model_removed_chars: 0,
      user_added_lines: 0,
      user_removed_lines: 0,
      user_added_chars: 0,
      user_removed_chars: 0,
    });
  });

  it('should correctly report model additions', () => {
    const oldStr = 'line1\nline2\n';
    const aiStr = 'line1\nline2\nline3\n';
    const userStr = 'line1\nline2\nline3\n';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 1,
      model_removed_lines: 0,
      model_added_chars: 5,
      model_removed_chars: 0,
      user_added_lines: 0,
      user_removed_lines: 0,
      user_added_chars: 0,
      user_removed_chars: 0,
    });
  });

  it('should correctly report model removals', () => {
    const oldStr = 'line1\nline2\nline3\n';
    const aiStr = 'line1\nline3\n';
    const userStr = 'line1\nline3\n';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 0,
      model_removed_lines: 1,
      model_added_chars: 0,
      model_removed_chars: 5,
      user_added_lines: 0,
      user_removed_lines: 0,
      user_added_chars: 0,
      user_removed_chars: 0,
    });
  });

  // 【補足】1 行の書き換えは「1 行削除 + 1 行追加」として数える（'line2'=5 文字削除、'line_two'=8 文字追加）。
  it('should correctly report model modifications', () => {
    const oldStr = 'line1\nline2\nline3\n';
    const aiStr = 'line1\nline_two\nline3\n';
    const userStr = 'line1\nline_two\nline3\n';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 1,
      model_removed_lines: 1,
      model_added_chars: 8,
      model_removed_chars: 5,
      user_added_lines: 0,
      user_removed_lines: 0,
      user_added_chars: 0,
      user_removed_chars: 0,
    });
  });

  // 【補足】ここからは userStr が aiStr と異なるケース。user_* はモデル提案（aiStr）との差だけを数え、
  // 元ファイル（oldStr）との差ではないことがポイント。
  it('should correctly report user additions', () => {
    const oldStr = 'line1\nline2\n';
    const aiStr = 'line1\nline2\nline3\n';
    const userStr = 'line1\nline2\nline3\nline4\n';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 1,
      model_removed_lines: 0,
      model_added_chars: 5,
      model_removed_chars: 0,
      user_added_lines: 1,
      user_removed_lines: 0,
      user_added_chars: 5,
      user_removed_chars: 0,
    });
  });

  it('should correctly report user removals', () => {
    const oldStr = 'line1\nline2\n';
    const aiStr = 'line1\nline2\nline3\n';
    const userStr = 'line1\nline2\n';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 1,
      model_removed_lines: 0,
      model_added_chars: 5,
      model_removed_chars: 0,
      user_added_lines: 0,
      user_removed_lines: 1,
      user_added_chars: 0,
      user_removed_chars: 5,
    });
  });

  it('should correctly report user modifications', () => {
    const oldStr = 'line1\nline2\n';
    const aiStr = 'line1\nline2\nline3\n';
    const userStr = 'line1\nline2\nline_three\n';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 1,
      model_removed_lines: 0,
      model_added_chars: 5,
      model_removed_chars: 0,
      user_added_lines: 1,
      user_removed_lines: 1,
      user_added_chars: 10,
      user_removed_chars: 5,
    });
  });

  it('should handle complex changes from both model and user', () => {
    const oldStr = 'line1\nline2\nline3\nline4\n';
    const aiStr = 'line_one\nline2\nline_three\nline4\n';
    const userStr = 'line_one\nline_two\nline_three\nline4\nline5\n';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 2,
      model_removed_lines: 2,
      model_added_chars: 18,
      model_removed_chars: 10,
      user_added_lines: 2,
      user_removed_lines: 1,
      user_added_chars: 13,
      user_removed_chars: 5,
    });
  });

  // 【補足】末尾改行の無い 1 行ファイルでも、書き換えは追加 1・削除 1 として数えられることを確認する。
  it('should report a single line modification as one addition and one removal', () => {
    const oldStr = 'hello world';
    const aiStr = 'hello universe';
    const userStr = 'hello universe';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 1,
      model_removed_lines: 1,
      model_added_chars: 14,
      model_removed_chars: 11,
      user_added_lines: 0,
      user_removed_lines: 0,
      user_added_chars: 0,
      user_removed_chars: 0,
    });
  });

  // 【補足】空白だけの変更でも統計が 0 にならないこと（内部の structuredPatchSmart も空白込みへ
  // フォールバックすること）を確認する。文字数は実装詳細なので expect.any(Number) で緩く比較している。
  it('should count whitespace-only changes', () => {
    const oldStr = '    foo();\n';
    const aiStr = '        foo();\n';
    const userStr = '        foo();\n';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 1,
      model_removed_lines: 1,
      model_added_chars: expect.any(Number),
      model_removed_chars: expect.any(Number),
      user_added_lines: 0,
      user_removed_lines: 0,
      user_added_chars: 0,
      user_removed_chars: 0,
    });
  });
});
