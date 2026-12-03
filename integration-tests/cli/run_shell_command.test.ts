/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 実際の CLI を --yolo（ツール実行の承認をすべて自動許可）で起動し、
// モデルが run_shell_command ツールでシェルコマンドを実行できることを確認する統合テスト。
// 検証観点は 4 つ: (1) 引数プロンプトでの実行、(2) 標準入力（stdin）からのプロンプト、
// (3) 親プロセスの環境変数が子プロセス（シェル）に引き継がれること、(4) OS ごとの一覧コマンド。
// TestRig（integration-tests/test-helper.ts）が CLI 実行とテレメトリからのツールログ取得を担う。

import { describe, it, expect } from 'vitest';
import {
  TestRig,
  printDebugInfo,
  validateModelOutput,
} from '../test-helper.js';

describe('run_shell_command', () => {
  // 【補足】echo hello-world を実行させ、ツール呼び出しが記録されることを検証する（必須条件）。
  // 回答文面に hello-world が含まれるかは validateModelOutput による警告扱い。
  it('should be able to run a shell command', async () => {
    const rig = new TestRig();
    await rig.setup('should be able to run a shell command');

    const prompt = `Please run the command "echo hello-world" and show me the output`;

    const result = await rig.run(prompt);

    const foundToolCall = await rig.waitForToolCall('run_shell_command');

    // Add debugging information
    // 失敗時の調査用にデバッグ情報を出力する
    if (!foundToolCall || !result.includes('hello-world')) {
      printDebugInfo(rig, result, {
        'Found tool call': foundToolCall,
        'Contains hello-world': result.includes('hello-world'),
      });
    }

    expect(
      foundToolCall,
      'Expected to find a run_shell_command tool call',
    ).toBeTruthy();

    // Validate model output - will throw if no output, warn if missing expected content
    // Model often reports exit code instead of showing output
    //
    // 日本語
    // モデル出力を検証する。出力が空なら例外、期待する内容が無ければ警告のみ。
    // モデルは出力そのものではなく終了コードを報告することが多いので、'exit code 0' も期待値に含める。
    validateModelOutput(
      result,
      ['hello-world', 'exit code 0'],
      'Shell command test',
    );
  });

  // 【補足】プロンプトを引数ではなく標準入力（stdin）経由で渡す経路を検証する。
  // rig.run({ stdin }) は子プロセスの input にプロンプトを流し込む。
  it('should be able to run a shell command via stdin', async () => {
    const rig = new TestRig();
    await rig.setup('should be able to run a shell command via stdin');

    const prompt = `Please run the command "echo test-stdin" and show me what it outputs`;

    const result = await rig.run({ stdin: prompt });

    const foundToolCall = await rig.waitForToolCall('run_shell_command');

    // Add debugging information
    // 失敗時の調査用にデバッグ情報を出力する
    if (!foundToolCall || !result.includes('test-stdin')) {
      printDebugInfo(rig, result, {
        'Test type': 'Stdin test',
        'Found tool call': foundToolCall,
        'Contains test-stdin': result.includes('test-stdin'),
      });
    }

    expect(
      foundToolCall,
      'Expected to find a run_shell_command tool call',
    ).toBeTruthy();

    // Validate model output - will throw if no output, warn if missing expected content
    // モデル出力を検証する。出力が空なら例外、期待する内容が無ければ警告のみ
    validateModelOutput(result, 'test-stdin', 'Shell command stdin test');
  });

  // 【補足】テストプロセスの process.env に乱数付きの値を設定し、CLI → シェル子プロセスへ
  // 環境変数が伝播することを確認する。ここでは validateModelOutput に加えて expect(...).toContain で
  // 回答に値が含まれることも必須にしている（値はシェル実行しないと知り得ないため）。
  // finally で環境変数を必ず削除し、他テストへの影響を防ぐ。
  it('should propagate environment variables to the child process', async () => {
    const rig = new TestRig();
    await rig.setup('should propagate environment variables');

    const varName = 'QWEN_CODE_TEST_VAR';
    const varValue = `test-value-${Math.random().toString(36).substring(7)}`;
    process.env[varName] = varValue;

    try {
      const prompt = `Use echo to learn the value of the environment variable named ${varName} and tell me what it is.`;
      const result = await rig.run(prompt);

      const foundToolCall = await rig.waitForToolCall('run_shell_command');

      if (!foundToolCall || !result.includes(varValue)) {
        printDebugInfo(rig, result, {
          'Found tool call': foundToolCall,
          'Contains varValue': result.includes(varValue),
        });
      }

      expect(
        foundToolCall,
        'Expected to find a run_shell_command tool call',
      ).toBeTruthy();
      validateModelOutput(result, varValue, 'Env var propagation test');
      expect(result).toContain(varValue);
    } finally {
      delete process.env[varName];
    }
  });

  // 【補足】Windows では dir、それ以外では ls を使わせ、作成したファイル名が回答に現れることを検証する。
  // list_directory ツールで代替されないよう、プロンプトで run_shell_command の使用を明示している。
  it('should run a platform-specific file listing command', async () => {
    const rig = new TestRig();
    await rig.setup('should run platform-specific file listing');
    const fileName = `test-file-${Math.random().toString(36).substring(7)}.txt`;
    rig.createFile(fileName, 'test content');

    const lsCmd = process.platform === 'win32' ? 'dir' : 'ls';
    const prompt = `Use the run_shell_command tool to run "${lsCmd}" in the current directory. You must use run_shell_command, not list_directory. Tell me what files you see.`;
    const result = await rig.run(prompt);

    const foundToolCall = await rig.waitForToolCall('run_shell_command');

    // Debugging info
    // 失敗時のデバッグ情報
    if (!foundToolCall || !result.includes(fileName)) {
      printDebugInfo(rig, result, {
        'Found tool call': foundToolCall,
        'Contains fileName': result.includes(fileName),
      });
    }

    expect(
      foundToolCall,
      'Expected to find a run_shell_command tool call',
    ).toBeTruthy();

    validateModelOutput(result, fileName, 'Platform-specific listing test');
    expect(result).toContain(fileName);
  });
});
