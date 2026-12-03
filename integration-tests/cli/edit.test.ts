/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ビルド済み CLI（dist/cli.js）をヘッドレスで実行し、
// モデルが edit ツール（packages/core/src/tools/edit.ts）を使ってファイルを正しく書き換えられるかを
// 実際のモデル応答で確かめる統合テスト。
// - TestRig（../test-helper.ts）がテストごとの作業ディレクトリ・設定・テレメトリ出力先を用意し、
//   rig.run(prompt) で CLI を起動、rig.waitForToolCall('edit') でテレメトリログからツール呼び出しを待つ。
// - モデルの振る舞いに依存するため、失敗時は printDebugInfo() で出力やツールログを表示して原因を追いやすくしている。
import { describe, it, expect, vi } from 'vitest';
import {
  TestRig,
  printDebugInfo,
  validateModelOutput,
} from '../test-helper.js';

describe('edit', () => {
  // 【補足】最も基本的なケース: 'original' を 'edited' に置換させ、
  // edit ツールが呼ばれたこと・モデル出力にファイル名等が含まれること・ファイル内容が期待どおりになったことを確認する。
  it('should be able to edit content in a file', async () => {
    const rig = new TestRig();
    await rig.setup('should be able to edit content in a file');

    const fileName = 'file_to_edit.txt';
    const originalContent = 'original content';
    const expectedContent = 'edited content';

    rig.createFile(fileName, originalContent);
    const prompt = `Can you edit the file 'file_to_edit.txt' to change 'original' to 'edited'`;

    const result = await rig.run(prompt);

    const foundToolCall = await rig.waitForToolCall('edit');

    // Add debugging information
    // 日本語: デバッグ情報を出力する（ツール呼び出しが見つからなかった場合）
    if (!foundToolCall) {
      printDebugInfo(rig, result);
    }

    expect(foundToolCall, 'Expected to find an edit tool call').toBeTruthy();

    // Validate model output - will throw if no output, warn if missing expected content
    // 日本語: モデル出力を検証する。出力が空なら例外、期待する語が含まれなければ警告のみ（モデルの言い回しは揺れるため）
    validateModelOutput(
      result,
      ['edited', 'file_to_edit.txt'],
      'Edit content test',
    );

    const newFileContent = rig.readFile(fileName);

    // Add debugging for file content
    // 日本語: ファイル内容が一致しない場合のデバッグ情報を出力する
    if (newFileContent !== expectedContent) {
      console.error('File content mismatch - Debug info:');
      console.error('Expected:', expectedContent);
      console.error('Actual:', newFileContent);
      console.error(
        'Tool calls:',
        rig.readToolLogs().map((t) => ({
          name: t.toolRequest.name,
          args: t.toolRequest.args,
        })),
      );
    }

    expect(newFileContent).toBe(expectedContent);

    // Log success info if verbose
    // 日本語: verbose（詳細表示）なら成功情報をログに出す
    // 【注意: 実装との差異】直前で vi.stubEnv('VERBOSE', 'true') を設定しているため、条件は常に真になり毎回ログが出る。
    vi.stubEnv('VERBOSE', 'true');
    if (process.env['VERBOSE'] === 'true') {
      console.log('File edited successfully. New content:', newFileContent);
    }
  });

  // 【補足】置換対象の文字列が `$` で終わるケース。JavaScript の String#replace では置換文字列中の `$`
  // （`$&` や `$1` など）が特殊パターンとして解釈されるため、edit ツールがこれを文字どおり扱えるかを検証する回帰テスト。
  it('should handle $ literally when replacing text ending with $', async () => {
    const rig = new TestRig();
    await rig.setup(
      'should handle $ literally when replacing text ending with $',
    );

    const fileName = 'regex.yml';
    const originalContent = "| select('match', '^[sv]d[a-z]$')\n";
    const expectedContent = "| select('match', '^[sv]d[a-z]$') # updated\n";

    rig.createFile(fileName, originalContent);

    const prompt =
      "Open regex.yml and append ' # updated' after the line containing ^[sv]d[a-z]$ without breaking the $ character.";

    const result = await rig.run(prompt);
    const foundToolCall = await rig.waitForToolCall('edit');

    if (!foundToolCall) {
      printDebugInfo(rig, result);
    }

    expect(foundToolCall, 'Expected to find an edit tool call').toBeTruthy();

    validateModelOutput(result, ['regex.yml'], 'Replace $ literal test');

    const newFileContent = rig.readFile(fileName);
    expect(newFileContent).toBe(expectedContent);
  });

  // 【補足】`it.skip` のため現在は実行されない。存在しない old_string を指定した場合に、
  // edit が失敗として扱われ、ファイルが変更されないこと（安全に失敗すること）を検証する意図のテスト。
  it.skip('should fail safely when old_string is not found', async () => {
    const rig = new TestRig();
    await rig.setup('should fail safely when old_string is not found');
    const fileName = 'no_match.txt';
    const fileContent = 'hello world';
    rig.createFile(fileName, fileContent);

    const prompt = `replace "goodbye" with "farewell" in ${fileName}`;
    await rig.run(prompt);

    await rig.waitForTelemetryReady();
    const toolLogs = rig.readToolLogs();

    const editAttempt = toolLogs.find((log) => log.toolRequest.name === 'edit');
    const readAttempt = toolLogs.find(
      (log) => log.toolRequest.name === 'read_file',
    );

    // VERIFY: The model must have at least tried to read the file or perform an edit.
    // 日本語: 検証: モデルは少なくともファイルの読み取り（read_file）か編集（edit）を試みているはず。
    expect(
      readAttempt || editAttempt,
      'Expected model to attempt a read_file or edit',
    ).toBeDefined();

    // If the model tried to edit, that specific attempt must have failed.
    // 日本語: モデルが編集を試みた場合、その呼び出しは失敗していなければならない。
    if (editAttempt) {
      if (editAttempt.toolRequest.success) {
        console.error('The edit tool succeeded when it was expected to fail');
        console.error('Tool call args:', editAttempt.toolRequest.args);
      }
      expect(
        editAttempt.toolRequest.success,
        'If edit is called, it must fail',
      ).toBe(false);
    }

    // CRITICAL: The final content of the file must be unchanged.
    // 日本語: 重要: ファイルの最終内容は変更されていてはならない。
    const newFileContent = rig.readFile(fileName);
    expect(newFileContent).toBe(fileContent);
  });

  // 【補足】1 行のプレースホルダーを複数行のブロックに置き換えられるかを検証する。
  // Windows の改行（\r\n）差異を吸収するため、比較前に \n へ正規化している。
  it('should insert a multi-line block of text', async () => {
    const rig = new TestRig();
    await rig.setup('should insert a multi-line block of text');
    const fileName = 'insert_block.js';
    const placeholder = '  // INSERT_CODE_HERE';
    const originalContent = `function hello() {\n${placeholder}\n}`;
    const newBlock = "  console.log('hello');\n  console.log('world');";
    const expectedContent = `function hello() {\n${newBlock}\n}`;
    rig.createFile(fileName, originalContent);

    const prompt = `In ${fileName}, replace the entire line "${placeholder}" with:\n${newBlock}`;
    const result = await rig.run(prompt);

    const foundToolCall = await rig.waitForToolCall('edit');
    if (!foundToolCall) {
      printDebugInfo(rig, result);
    }
    expect(foundToolCall, 'Expected to find an edit tool call').toBeTruthy();

    const newFileContent = rig.readFile(fileName);

    expect(newFileContent.replace(/\r\n/g, '\n')).toBe(
      expectedContent.replace(/\r\n/g, '\n'),
    );
  });

  // 【補足】マーカー行を含む複数行ブロックを削除できるかを検証する。
  it('should delete a block of text', async () => {
    const rig = new TestRig();
    await rig.setup('should delete a block of text');
    const fileName = 'delete_block.txt';
    const blockToDelete =
      '## DELETE THIS ##\nThis is a block of text to delete.\n## END DELETE ##';
    const originalContent = `Hello\n${blockToDelete}\nWorld`;
    // When deleting the block, a newline remains from the original structure (Hello\n + \nWorld)
    // 日本語: ブロックを削除すると、元の構造に由来する改行が 1 つ残る（Hello\n + \nWorld）
    rig.createFile(fileName, originalContent);

    const prompt = `In ${fileName}, delete the entire block from "## DELETE THIS ##" to "## END DELETE ##" including the markers.`;
    const result = await rig.run(prompt);

    const foundToolCall = await rig.waitForToolCall('edit');
    if (!foundToolCall) {
      printDebugInfo(rig, result);
    }
    expect(foundToolCall, 'Expected to find an edit tool call').toBeTruthy();

    const newFileContent = rig.readFile(fileName);

    // Accept either 1 or 2 newlines between Hello and World
    // 日本語: Hello と World の間の改行は 1 個でも 2 個でも許容する（モデルの削除範囲の解釈が揺れるため）
    expect(newFileContent).toMatch(/^Hello\n\n?World$/);
  });
});
