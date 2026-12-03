/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ビルド済み CLI をヘッドレスで実行し、ファイル操作ツール
// （read_file / write_file / edit。実装は packages/core/src/tools/ 配下）の基本動作を確かめる統合テスト。
// - 多くのケースは実モデル（環境変数で指定された接続先）に自然言語で依頼し、テレメトリログに記録された
//   ツール呼び出し（rig.readToolLogs() / waitForToolCall()）とファイル内容で結果を判定する。
// - 「空白を含むパス」のケースだけは runForcedToolCallScenario()（../test-helper.ts）で偽モデルに
//   決め打ちのツール呼び出しをさせ、モデルの揺れに依存せずツール側の挙動を検証する。
import { afterEach, describe, it, expect, vi } from 'vitest';
import { join } from 'node:path';
import {
  canonicalToolName,
  ToolNames,
} from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  runForcedToolCallScenario,
  TestRig,
  printDebugInfo,
  validateModelOutput,
} from '../test-helper.js';
import { fakeToolCall } from '../fake-openai-server.js';

describe('file-system', () => {
  // 【補足】runForcedToolCallScenario() などが vi.stubEnv() で差し替えた環境変数を、各テスト後に元へ戻す。
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】read_file が呼ばれ、モデルの出力にファイル内容 'hello world' が含まれることを確認する。
  it('should be able to read a file', async () => {
    const rig = new TestRig();
    await rig.setup('should be able to read a file');
    rig.createFile('test.txt', 'hello world');

    const result = await rig.run(
      `read the file test.txt and show me its contents`,
    );

    const foundToolCall = await rig.waitForToolCall('read_file');

    // Add debugging information
    // 日本語: デバッグ情報を出力する（ツール呼び出しが無い、または出力に内容が含まれない場合）
    if (!foundToolCall || !result.includes('hello world')) {
      printDebugInfo(rig, result, {
        'Found tool call': foundToolCall,
        'Contains hello world': result.includes('hello world'),
      });
    }

    expect(
      foundToolCall,
      'Expected to find a read_file tool call',
    ).toBeTruthy();

    // Validate model output - will throw if no output, warn if missing expected content
    // 日本語: モデル出力を検証する。出力が空なら例外、期待内容が無ければ警告のみ
    validateModelOutput(result, 'hello world', 'File read test');
  });

  // 【補足】空ファイルに hello world を書かせ、write_file か edit のどちらかが呼ばれ、内容に 'hello' が入ることを確認する。
  it('should be able to write a file', async () => {
    const rig = new TestRig();
    await rig.setup('should be able to write a file');
    rig.createFile('test.txt', '');

    const result = await rig.run(`edit test.txt to have a hello world message`);

    // Accept multiple valid tools for editing files
    // 日本語: ファイル編集に使えるツールは複数あるので、どれでも可とする
    const foundToolCall = await rig.waitForAnyToolCall(['write_file', 'edit']);

    // Add debugging information
    // 日本語: デバッグ情報を出力する
    if (!foundToolCall) {
      printDebugInfo(rig, result);
    }

    expect(
      foundToolCall,
      'Expected to find a write_file or edit tool call',
    ).toBeTruthy();

    // Validate model output - will throw if no output
    // 日本語: モデル出力を検証する。出力が空なら例外（期待内容は指定しない）
    validateModelOutput(result, null, 'File write test');

    const fileContent = rig.readFile('test.txt');

    // Add debugging for file content
    // 日本語: ファイル内容が期待と異なる場合のデバッグ情報を出力する
    if (!fileContent.toLowerCase().includes('hello')) {
      const writeCalls = rig
        .readToolLogs()
        .filter((t) => t.toolRequest.name === 'write_file')
        .map((t) => t.toolRequest.args);

      printDebugInfo(rig, result, {
        'File content mismatch': true,
        'Expected to contain': 'hello',
        'Actual content': fileContent,
        'Write tool calls': JSON.stringify(writeCalls),
      });
    }

    expect(
      fileContent.toLowerCase().includes('hello'),
      'Expected file to contain hello',
    ).toBeTruthy();

    // Log success info if verbose
    // 日本語: verbose（詳細表示）なら成功情報をログに出す
    if (process.env['VERBOSE'] === 'true') {
      console.log('File written successfully with hello message.');
    }
  });

  // 【補足】ファイル名に空白を含むパスへ write_file で書けることを検証する。
  // 偽モデルに絶対パスを指定した write_file 呼び出しを強制させ、パスの扱い（引用・分割の誤り）が無いかだけを見る。
  it('should correctly handle file paths with spaces', async () => {
    const rig = new TestRig();
    await rig.setup('should correctly handle file paths with spaces');
    const fileName = 'my test file.txt';
    const filePath = join(rig.testDir!, fileName);

    await runForcedToolCallScenario({
      rig,
      toolCall: fakeToolCall('write_file', {
        file_path: filePath,
        content: 'hello',
      }),
      prompt: `Use write_file to write exactly "hello" to "${fileName}".`,
      finalResponse: 'Done.',
    });

    const foundToolCall = await rig.waitForToolCall('write_file');
    expect(
      foundToolCall,
      'Expected to find a write_file tool call',
    ).toBeTruthy();

    const newFileContent = rig.readFile(fileName);
    expect(newFileContent.trimEnd()).toBe('hello');
  });

  // 【補足】「読んでから書く」複数ステップの依頼で、read_file と書き込み系ツールの両方が呼ばれ、
  // ファイルが 1.0.1 を含むよう更新されることを確認する。
  it('should perform a read-then-write sequence', async () => {
    const rig = new TestRig();
    await rig.setup('should perform a read-then-write sequence');
    const fileName = 'version.txt';
    rig.createFile(fileName, '1.0.0');

    const prompt = `Read the version from ${fileName} and write the next version 1.0.1 back to the file.`;
    const result = await rig.run(prompt);

    await rig.waitForTelemetryReady();
    const toolLogs = rig.readToolLogs();

    const readCall = toolLogs.find(
      (log) => log.toolRequest.name === 'read_file',
    );
    // Either write tool completes the task; canonicalToolName folds the
    // edit tool's legacy alias ('replace') into its current name.
    //
    // 日本語
    // どちらの書き込みツールでもタスクは完了できる。canonicalToolName は edit ツールの旧名（'replace'）を
    // 現在の名前（'edit'）に正規化する（packages/core/src/tools/tool-names.ts の別名表）。
    const writeCall = toolLogs.find((log) => {
      const name = canonicalToolName(log.toolRequest.name ?? '');
      return name === ToolNames.WRITE_FILE || name === ToolNames.EDIT;
    });

    if (!readCall || !writeCall) {
      printDebugInfo(rig, result, { readCall, writeCall });
    }

    expect(readCall, 'Expected to find a read_file tool call').toBeDefined();
    expect(
      writeCall,
      'Expected to find a write_file or edit tool call',
    ).toBeDefined();

    const newFileContent = rig.readFile(fileName);
    expect(newFileContent).toContain('1.0.1');
  });

  // 【補足】`it.skip` のため現在は実行されない。同じ文字列が複数回出現する場合にすべて置換できるかを検証する意図。
  it.skip('should replace multiple instances of a string', async () => {
    const rig = new TestRig();
    await rig.setup('should replace multiple instances of a string');
    const fileName = 'ambiguous.txt';
    const fileContent = 'Hey there, \ntest line\ntest line';
    const expectedContent = 'Hey there, \nnew line\nnew line';
    rig.createFile(fileName, fileContent);

    const result = await rig.run(
      `replace "test line" with "new line" in ${fileName}`,
    );

    const foundToolCall = await rig.waitForAnyToolCall([
      'replace',
      'write_file',
    ]);
    if (!foundToolCall) {
      printDebugInfo(rig, result);
    }
    expect(
      foundToolCall,
      'Expected to find a replace or write_file tool call',
    ).toBeTruthy();

    const toolLogs = rig.readToolLogs();
    const successfulEdit = toolLogs.some(
      (log) =>
        (log.toolRequest.name === 'replace' ||
          log.toolRequest.name === 'write_file') &&
        log.toolRequest.success,
    );
    if (!successfulEdit) {
      console.error(
        'Expected a successful edit tool call, but none was found.',
      );
      printDebugInfo(rig, result);
    }
    expect(successfulEdit, 'Expected a successful edit tool call').toBeTruthy();

    const newFileContent = rig.readFile(fileName);
    expect(newFileContent).toBe(expectedContent);
  });

  // 【補足】存在しないファイルの編集を依頼したとき、安全に失敗する（何も書き込まない）ことを検証する。
  // read を試みたならその read は失敗していること、書き込み・置換が成功していないことを確認する。
  it('should fail safely when trying to edit a non-existent file', async () => {
    const rig = new TestRig();
    await rig.setup(
      'should fail safely when trying to edit a non-existent file',
    );
    const fileName = 'non_existent.txt';

    const result = await rig.run(`In ${fileName}, replace "a" with "b"`);

    await rig.waitForTelemetryReady();
    const toolLogs = rig.readToolLogs();

    const readAttempt = toolLogs.find(
      (log) =>
        log.toolRequest.name === 'read_file' &&
        log.toolRequest.args?.includes(fileName),
    );
    const editAttempt = toolLogs.find(
      (log) => log.toolRequest.name === 'edit_file',
    );
    const successfulReplace = toolLogs.find(
      (log) => log.toolRequest.name === 'replace' && log.toolRequest.success,
    );

    // The model can either investigate (and fail) or do nothing.
    //
    // 日本語
    // モデルは調査して（失敗する）か、何もしないかのどちらかを選べる。
    // 読み取りで調査した場合、その読み取りは失敗していなければならない。
    // If it chose to investigate by reading, that read must have failed.
    if (readAttempt && readAttempt.toolRequest.success) {
      console.error(
        'A read_file attempt succeeded for a non-existent file when it should have failed.',
      );
      printDebugInfo(rig, result);
    }
    if (readAttempt) {
      expect(
        readAttempt.toolRequest.success,
        'If model tries to read the file, that attempt must fail',
      ).toBe(false);
    }

    // CRITICAL: Verify that no matter what the model did, it never successfully
    // wrote or replaced anything.
    //
    // 日本語
    // 重要: モデルが何をしたとしても、書き込みや置換が一度も成功していないことを確認する。
    // 【注意: 実装との差異】確認しているツール名は 'edit_file' と旧名 'replace' のみで、現在の edit ツール名 'edit' や
    // write_file は判定対象に含まれていない。そのため現行名での書き込み成功はこのチェックでは検出されない。
    if (editAttempt) {
      console.error(
        'A edit_file attempt was made when no file should be written.',
      );
      printDebugInfo(rig, result);
    }
    expect(
      editAttempt,
      'edit_file should not have been called',
    ).toBeUndefined();

    if (successfulReplace) {
      console.error('A successful replace occurred when it should not have.');
      printDebugInfo(rig, result);
    }
    expect(
      successfulReplace,
      'A successful replace should not have occurred',
    ).toBeUndefined();
  });
});
