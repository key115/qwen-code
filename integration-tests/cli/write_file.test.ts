/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 実モデルにファイル作成を依頼し、write_file ツールが呼ばれて
// dad.txt が空でない内容で作成されることを確認する、最も基本的な書き込みツールの統合テスト。
// write_file ツール本体は packages/core/src/tools/write-file.ts。
// 失敗時に原因を追えるよう、ツール呼び出しログやモデル出力をデバッグ出力するヘルパーを併用している。
import { describe, it, expect, vi } from 'vitest';
import {
  TestRig,
  createToolCallErrorMessage,
  printDebugInfo,
  validateModelOutput,
} from '../test-helper.js';

describe('write_file', () => {
  it('should be able to write a file', async () => {
    const rig = new TestRig();
    await rig.setup('should be able to write a file');
    const prompt = `show me an example of using the write tool. put a dad joke in dad.txt`;

    const result = await rig.run(prompt);

    const foundToolCall = await rig.waitForToolCall('write_file');

    // Add debugging information
    // デバッグ情報を追加する
    if (!foundToolCall) {
      printDebugInfo(rig, result);
    }

    const allTools = rig.readToolLogs();
    // The detailed message belongs on `expect`, not on `toBeTruthy` — the
    // latter takes no arguments, so this diagnostic was being built and
    // discarded on every failure, leaving only the bare literal.
    // 日本語
    // 詳細なメッセージは `toBeTruthy` ではなく `expect` に渡すべきである — 前者は引数を取らないため、
    // この診断メッセージは失敗のたびに組み立てられては捨てられ、素の文字列リテラルしか残っていなかった。
    // 【補足】vitest の expect(値, メッセージ) の第 2 引数が、失敗時に表示されるカスタムメッセージになる。
    expect(
      foundToolCall,
      createToolCallErrorMessage(
        'write_file',
        allTools.map((t) => t.toolRequest.name),
        result,
      ),
    ).toBeTruthy();

    // Validate model output - will throw if no output, warn if missing expected content
    // モデル出力を検証する（出力が無ければ例外、期待内容が無ければ警告）
    validateModelOutput(result, 'dad.txt', 'Write file test');

    const newFilePath = 'dad.txt';

    const newFileContent = rig.readFile(newFilePath);

    // Add debugging for file content
    // ファイル内容のデバッグ出力を追加する（空ファイルが作られた場合）
    if (newFileContent === '') {
      console.error('File was created but is empty');
      console.error(
        'Tool calls:',
        rig.readToolLogs().map((t) => ({
          name: t.toolRequest.name,
          args: t.toolRequest.args,
        })),
      );
    }

    expect(newFileContent).not.toBe('');

    // Log success info if verbose
    // VERBOSE 指定時は成功情報をログ出力する
    // 【補足】【注意: 実装との差異】直後の行で vi.stubEnv('VERBOSE', 'true') を設定しているため、
    // 下の if は常に true になり、「VERBOSE 指定時のみ」という意図どおりには働かない。
    vi.stubEnv('VERBOSE', 'true');
    if (process.env['VERBOSE'] === 'true') {
      console.log(
        'File created successfully with content:',
        newFileContent.substring(0, 100) + '...',
      );
    }
  });
});
