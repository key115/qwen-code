/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: promptShellExecution.ts の executeShellCommandsInPrompt() の単体テスト。
// スキル（skill）の本文に書かれた埋め込みシェル記法を実行し、その出力で置き換える機能。
//   - インライン形式: !`command`（行頭または空白の直後のみ）
//   - ブロック形式:   ```! の後に改行してコマンドを書き、``` で閉じる
// skills/inlineSkillActivation.ts から呼ばれ、置換後のテキストが LLM へのプロンプトになる。
// 実際のシェル実行は第 2 引数のコールバック（executor）に委譲されるので、テストではモック関数を渡して
// 「どのコマンドで呼ばれたか」「出力がどう埋め込まれたか」を検証する。第 3 引数はエラー表示用のスキル名。
//
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  executeShellCommandsInPrompt,
  PromptShellExecutionError,
} from './promptShellExecution.js';

describe('executeShellCommandsInPrompt', () => {
  // 【補足】vi.fn<型>() で引数と戻り値の型を指定したモック関数を作る（コマンド文字列 → 出力文字列の Promise）。
  const mockExecutor = vi.fn<(command: string) => Promise<string>>();

  beforeEach(() => {
    mockExecutor.mockReset();
  });

  it('should return text unchanged when no shell markers exist', async () => {
    const text = 'Hello world, no shell here.';
    const result = await executeShellCommandsInPrompt(
      text,
      mockExecutor,
      'test-skill',
    );
    expect(result).toBe(text);
    expect(mockExecutor).not.toHaveBeenCalled();
  });

  it('should replace inline !`command` with executor output', async () => {
    mockExecutor.mockResolvedValue('hello');
    const text = 'Say !`echo hello` please';
    const result = await executeShellCommandsInPrompt(
      text,
      mockExecutor,
      'test-skill',
    );
    expect(result).toBe('Say hello please');
    expect(mockExecutor).toHaveBeenCalledWith('echo hello');
  });

  it('should replace code block ```! command ``` with executor output', async () => {
    mockExecutor.mockResolvedValue('2026-04-16');
    const text = 'Today is:\n```!\ndate +%Y-%m-%d\n```\nEnd.';
    const result = await executeShellCommandsInPrompt(
      text,
      mockExecutor,
      'test-skill',
    );
    expect(result).toBe('Today is:\n2026-04-16\nEnd.');
    expect(mockExecutor).toHaveBeenCalledWith('date +%Y-%m-%d');
  });

  it('should handle multiple inline commands', async () => {
    mockExecutor.mockResolvedValueOnce('alice').mockResolvedValueOnce('bob');
    const text = 'User: !`whoami` Host: !`hostname`';
    const result = await executeShellCommandsInPrompt(
      text,
      mockExecutor,
      'test-skill',
    );
    expect(result).toBe('User: alice Host: bob');
    expect(mockExecutor).toHaveBeenCalledTimes(2);
  });

  it('should handle mixed inline and code block commands', async () => {
    mockExecutor
      .mockResolvedValueOnce('block-output')
      .mockResolvedValueOnce('inline-output');
    const text = '```!\nls\n```\nand !`pwd`';
    const result = await executeShellCommandsInPrompt(
      text,
      mockExecutor,
      'test-skill',
    );
    expect(result).toBe('block-output\nand inline-output');
    expect(mockExecutor).toHaveBeenCalledTimes(2);
  });

  // 【補足】出力中の $ が置換パターンとして解釈されず、そのまま埋め込まれることを検証する。
  it('should not corrupt output containing $ characters', async () => {
    mockExecutor.mockResolvedValue('$HOME is /Users/test and $$ is 1234');
    const text = 'Path: !`echo $HOME`';
    const result = await executeShellCommandsInPrompt(
      text,
      mockExecutor,
      'test-skill',
    );
    expect(result).toBe('Path: $HOME is /Users/test and $$ is 1234');
  });

  it('should not match !` inside a word (no leading whitespace)', async () => {
    // The lookbehind requires start-of-line or whitespace before !`
    // 後読み（lookbehind）の正規表現により、!` の直前は行頭か空白でなければならない
    // 【補足】foo!`bar` のような通常の文章・コード中の記号を誤ってコマンド実行しないための制約。
    const text = 'foo!`bar`';
    const result = await executeShellCommandsInPrompt(
      text,
      mockExecutor,
      'test-skill',
    );
    expect(result).toBe('foo!`bar`');
    expect(mockExecutor).not.toHaveBeenCalled();
  });

  it('should match !` at start of line', async () => {
    mockExecutor.mockResolvedValue('result');
    const text = '!`date`';
    const result = await executeShellCommandsInPrompt(
      text,
      mockExecutor,
      'test-skill',
    );
    expect(result).toBe('result');
  });

  // 【補足】コマンド失敗時は握りつぶさず PromptShellExecutionError として伝え、メッセージに元の原因を含めることを検証する。
  it('should propagate executor errors as PromptShellExecutionError', async () => {
    mockExecutor.mockRejectedValue(new Error('permission denied'));
    const text = 'Run !`rm -rf /`';
    await expect(
      executeShellCommandsInPrompt(text, mockExecutor, 'danger-skill'),
    ).rejects.toThrow(PromptShellExecutionError);
    await expect(
      executeShellCommandsInPrompt(text, mockExecutor, 'danger-skill'),
    ).rejects.toThrow(/permission denied/);
  });

  it('should handle empty command output', async () => {
    mockExecutor.mockResolvedValue('');
    const text = 'Before !`true` After';
    const result = await executeShellCommandsInPrompt(
      text,
      mockExecutor,
      'test-skill',
    );
    expect(result).toBe('Before  After');
  });

  it('should handle multiline code block command', async () => {
    mockExecutor.mockResolvedValue('combined-output');
    const text = '```!\ncd /tmp\nls -la\n```';
    const result = await executeShellCommandsInPrompt(
      text,
      mockExecutor,
      'test-skill',
    );
    expect(result).toBe('combined-output');
    expect(mockExecutor).toHaveBeenCalledWith('cd /tmp\nls -la');
  });

  it('should handle output containing replacement pattern characters', async () => {
    // String.replace would interpret $& as the matched string,
    // $` as the portion before the match, $' as the portion after.
    // Our implementation should handle these safely.
    // String.replace は置換文字列中の $& を「マッチした文字列」、$` を「マッチより前の部分」、
    // $' を「マッチより後の部分」として解釈してしまう。
    // この実装はそれらを安全に（文字どおりに）扱う必要がある。
    // 【補足】JavaScript の String.prototype.replace に文字列を渡すと $ が特殊扱いされる罠への回帰テスト。
    // 本体（promptShellExecution.ts）は replace を使わず、文字列のスライスで置き換えることでこれを回避している。
    mockExecutor.mockResolvedValue("$& $` $' $$");
    const text = 'Output: !`special`';
    const result = await executeShellCommandsInPrompt(
      text,
      mockExecutor,
      'test-skill',
    );
    expect(result).toBe("Output: $& $` $' $$");
  });
});
