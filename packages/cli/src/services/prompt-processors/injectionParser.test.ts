/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { extractInjections } from './injectionParser.js';

// 【補足】このファイルの役割: ./injectionParser.ts の extractInjections() の単体テスト。
// extractInjections はプロンプト文字列から `!{...}`（シェル実行）や `@{...}`（ファイル埋め込み）を探し、
// 中身（content、前後の空白は除去）と元文字列上の位置（startIndex=トリガー先頭, endIndex=閉じ括弧の直後）を返す。
// 中括弧の入れ子を数えて「対応する閉じ括弧」を探すのが特徴で、JSON や awk の `{...}` を含むコマンドも扱える。
// 呼び出し元: ./shellProcessor.ts（!{ と {{args}} 処理）と ./atFileProcessor.ts（@{ 処理）。
// ここで返る位置情報を使って各プロセッサが文字列を分割・置換するので、インデックスの正確さが重要になる。

describe('extractInjections', () => {
  const SHELL_TRIGGER = '!{';
  const AT_FILE_TRIGGER = '@{';

  // 【補足】基本動作: トリガーなし・1 件・複数件・別トリガー（@{）での抽出結果と位置を確認するグループ。
  describe('Basic Functionality', () => {
    it('should return an empty array if no trigger is present', () => {
      const prompt = 'This is a simple prompt without injections.';
      const result = extractInjections(prompt, SHELL_TRIGGER);
      expect(result).toEqual([]);
    });

    // 【補足】例: 'Run this command: ' は 18 文字なので startIndex=18、'!{ls -la}' の 9 文字分進んで endIndex=27。
    // endIndex は閉じ括弧の「次」の位置（slice(start, end) でそのまま切り出せる半開区間）。
    it('should extract a single, simple injection', () => {
      const prompt = 'Run this command: !{ls -la}';
      const result = extractInjections(prompt, SHELL_TRIGGER);
      expect(result).toEqual([
        {
          content: 'ls -la',
          startIndex: 18,
          endIndex: 27,
        },
      ]);
    });

    it('should extract multiple injections', () => {
      const prompt = 'First: !{cmd1}, Second: !{cmd2}';
      const result = extractInjections(prompt, SHELL_TRIGGER);
      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        content: 'cmd1',
        startIndex: 7,
        endIndex: 14,
      });
      expect(result[1]).toEqual({
        content: 'cmd2',
        startIndex: 24,
        endIndex: 31,
      });
    });

    it('should handle different triggers (e.g., @{)', () => {
      const prompt = 'Read this file: @{path/to/file.txt}';
      const result = extractInjections(prompt, AT_FILE_TRIGGER);
      expect(result).toEqual([
        {
          content: 'path/to/file.txt',
          startIndex: 16,
          endIndex: 35,
        },
      ]);
    });
  });

  // 【補足】位置や境界のケース（先頭・末尾・隣接・空・空白・紛らわしいパターン・余分な閉じ括弧）を確認するグループ。
  describe('Positioning and Edge Cases', () => {
    it('should handle injections at the start and end of the prompt', () => {
      const prompt = '!{start} middle text !{end}';
      const result = extractInjections(prompt, SHELL_TRIGGER);
      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        content: 'start',
        startIndex: 0,
        endIndex: 8,
      });
      expect(result[1]).toEqual({
        content: 'end',
        startIndex: 21,
        endIndex: 27,
      });
    });

    // 【補足】`!{A}!{B}` のように隙間なく並んでも、前の endIndex と次の startIndex が一致して正しく分かれることを確認。
    it('should handle adjacent injections', () => {
      const prompt = '!{A}!{B}';
      const result = extractInjections(prompt, SHELL_TRIGGER);
      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({ content: 'A', startIndex: 0, endIndex: 4 });
      expect(result[1]).toEqual({ content: 'B', startIndex: 4, endIndex: 8 });
    });

    // 【補足】`!{}` の中身は空文字として抽出される（エラーにはしない）。
    it('should handle empty injections', () => {
      const prompt = 'Empty: !{}';
      const result = extractInjections(prompt, SHELL_TRIGGER);
      expect(result).toEqual([
        {
          content: '',
          startIndex: 7,
          endIndex: 10,
        },
      ]);
    });

    // 【補足】中身の前後の改行・タブ・空白は trim されるが、位置（endIndex）は元文字列上の値のまま。
    it('should trim whitespace within the content', () => {
      const prompt = '!{  \n command with space  \t }';
      const result = extractInjections(prompt, SHELL_TRIGGER);
      expect(result).toEqual([
        {
          content: 'command with space',
          startIndex: 0,
          endIndex: 29,
        },
      ]);
    });

    // 【補足】`!(`、`{` 単独、`! {`（間に空白）はトリガー `!{` と完全一致しないので無視されることを確認。
    it('should ignore similar patterns that are not the exact trigger', () => {
      const prompt = 'Not a trigger: !(cmd) or {cmd} or ! {cmd}';
      const result = extractInjections(prompt, SHELL_TRIGGER);
      expect(result).toEqual([]);
    });

    // 【補足】トリガーより前にある孤立した `}` は括弧カウントに影響しない（トリガー検出後からカウント開始）。
    it('should ignore extra closing braces before the trigger', () => {
      const prompt = 'Ignore this } then !{run}';
      const result = extractInjections(prompt, SHELL_TRIGGER);
      expect(result).toEqual([
        {
          content: 'run',
          startIndex: 19,
          endIndex: 25,
        },
      ]);
    });

    it('should stop parsing at the first balanced closing brace (non-greedy)', () => {
      // This tests that the parser doesn't greedily consume extra closing braces
      // 日本語
      // パーサーが余分な閉じ括弧まで貪欲（greedy）に読み込まないことを確認する。
      // 【補足】`!{ls -l}}` では最初に対応が取れた `}` で終わり、残りの `}` は通常のテキストとして扱われる。
      const prompt = 'Run !{ls -l}} extra braces';
      const result = extractInjections(prompt, SHELL_TRIGGER);
      expect(result).toEqual([
        {
          content: 'ls -l',
          startIndex: 4,
          endIndex: 12,
        },
      ]);
    });
  });

  // 【補足】内容に対応の取れた入れ子の中括弧を含むケース。シェルコマンドやパスでは `{}` がよく現れるため重要。
  describe('Nested Braces (Balanced)', () => {
    it('should correctly parse content with simple nested braces (e.g., JSON)', () => {
      const prompt = `Send JSON: !{curl -d '{"key": "value"}'}`;
      const result = extractInjections(prompt, SHELL_TRIGGER);
      expect(result).toHaveLength(1);
      expect(result[0].content).toBe(`curl -d '{"key": "value"}'`);
    });

    it('should correctly parse content with shell constructs (e.g., awk)', () => {
      const prompt = `Process text: !{awk '{print $1}' file.txt}`;
      const result = extractInjections(prompt, SHELL_TRIGGER);
      expect(result).toHaveLength(1);
      expect(result[0].content).toBe(`awk '{print $1}' file.txt`);
    });

    // 【補足】入れ子が 3 段でも外側の括弧まで正しく対応付け、endIndex が文字列末尾と一致することを確認。
    it('should correctly parse multiple levels of nesting', () => {
      const prompt = `!{level1 {level2 {level3}} suffix}`;
      const result = extractInjections(prompt, SHELL_TRIGGER);
      expect(result).toHaveLength(1);
      expect(result[0].content).toBe(`level1 {level2 {level3}} suffix`);
      expect(result[0].endIndex).toBe(prompt.length);
    });

    it('should correctly parse paths containing balanced braces', () => {
      const prompt = 'Analyze @{path/with/{braces}/file.txt}';
      const result = extractInjections(prompt, AT_FILE_TRIGGER);
      expect(result).toHaveLength(1);
      expect(result[0].content).toBe('path/with/{braces}/file.txt');
    });

    it('should correctly handle an injection containing the trigger itself', () => {
      // This works because the parser counts braces, it doesn't look for the trigger again until the current one is closed.
      // 日本語
      // パーサーは中括弧を数えており、現在の注入が閉じるまでは再びトリガーを探さないので、これは正しく動く。
      // 【補足】つまり内側の `!{ confusing }` は独立したシェル注入ではなく、外側コマンドの文字列の一部として扱われる。
      const prompt = '!{echo "The trigger is !{ confusing }"}';
      const expectedContent = 'echo "The trigger is !{ confusing }"';
      const result = extractInjections(prompt, SHELL_TRIGGER);
      expect(result).toHaveLength(1);
      expect(result[0].content).toBe(expectedContent);
    });
  });

  // 【補足】閉じられていない・括弧の対応が崩れている場合に、位置情報付きの分かりやすいエラーを投げることを確認するグループ。
  // 黙って無視すると、コマンド作成者が誤りに気づかず意図しないプロンプトが LLM に送られてしまうため。
  describe('Error Handling (Unbalanced/Unclosed)', () => {
    it('should throw an error for a simple unclosed injection', () => {
      const prompt = 'This prompt has !{an unclosed trigger';
      expect(() => extractInjections(prompt, SHELL_TRIGGER)).toThrow(
        /Invalid syntax: Unclosed injection starting at index 16 \('!{'\)/,
      );
    });

    // 【補足】入れ子の内側（`{inner`）で文字列が終わっても、エラーの位置は外側のトリガー（index 12）を指す。
    it('should throw an error if the prompt ends inside a nested block', () => {
      const prompt = 'This fails: !{outer {inner';
      expect(() => extractInjections(prompt, SHELL_TRIGGER)).toThrow(
        /Invalid syntax: Unclosed injection starting at index 12 \('!{'\)/,
      );
    });

    // 【補足】第 3 引数（コマンド名）を渡すと、どのカスタムコマンドで構文エラーが起きたかがメッセージに含まれる。
    it('should include the context name in the error message if provided', () => {
      const prompt = 'Failing !{command';
      const contextName = 'test-command';
      expect(() =>
        extractInjections(prompt, SHELL_TRIGGER, contextName),
      ).toThrow(
        /Invalid syntax in command 'test-command': Unclosed injection starting at index 8/,
      );
    });

    it('should throw if content contains unbalanced braces (e.g., missing closing)', () => {
      // This is functionally the same as an unclosed injection from the parser's perspective.
      // 日本語
      // パーサーの視点では、これは閉じられていない注入と機能的に同じ。
      // 【補足】`{example.txt}` の `{` が開いたまま数えられ、最後の `}` はそれを閉じるだけなので、外側の `@{` が閉じない。
      const prompt = 'Analyze @{path/with/braces{example.txt}';
      expect(() => extractInjections(prompt, AT_FILE_TRIGGER)).toThrow(
        /Invalid syntax: Unclosed injection starting at index 8 \('@{'\)/,
      );
    });

    // 【補足】エラーメッセージに「対応の取れない括弧を含むパスやコマンドは直接はサポートしない」旨が含まれ、
    // ユーザーが原因を理解できることを確認する。
    it('should clearly state that unbalanced braces in content are not supported in the error', () => {
      const prompt = 'Analyze @{path/with/braces{example.txt}';
      expect(() => extractInjections(prompt, AT_FILE_TRIGGER)).toThrow(
        /Paths or commands with unbalanced braces are not supported directly/,
      );
    });
  });
});
