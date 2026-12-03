/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 実際の CLI（--yolo で承認不要モード）を子プロセスとして起動し、
// モデルが「複数ファイル読み込み」の要求に対して read_many_files ツール、または read_file を
// 2 回以上呼ぶことを確認する統合テスト（integration test）。
// TestRig（integration-tests/test-helper.ts）がテスト用一時ディレクトリの作成、CLI 実行、
// テレメトリログからのツール呼び出し抽出（readToolLogs / waitForToolCall）を担う。
// 実モデルの振る舞いに依存するため、現在は it.skip で無効化されている。

import { describe, it, expect } from 'vitest';
import {
  TestRig,
  printDebugInfo,
  validateModelOutput,
} from '../test-helper.js';

describe('read_many_files', () => {
  // 【補足】file1.txt / file2.txt を作成し、両方の内容を表示させるプロンプトを送る。
  // 検証対象は「ツール呼び出しの形」であり、モデルの回答文面は警告扱い（validateModelOutput）にとどまる。
  it.skip('should be able to read multiple files', async () => {
    const rig = new TestRig();
    await rig.setup('should be able to read multiple files');
    rig.createFile('file1.txt', 'file 1 content');
    rig.createFile('file2.txt', 'file 2 content');

    const prompt = `Use the read_many_files tool to read the contents of file1.txt and file2.txt and then print the contents of each file.`;

    const result = await rig.run(prompt);

    // Check for either read_many_files or multiple read_file calls
    // read_many_files の呼び出し、または複数回の read_file 呼び出しのどちらかを確認する
    // 【補足】waitForToolCall はテレメトリ準備完了を待ってからポーリングし、見つからなければ
    // タイムアウト後に false を返す（例外は投げない）。
    const allTools = rig.readToolLogs();
    const readManyFilesCall = await rig.waitForToolCall('read_many_files');
    const readFileCalls = allTools.filter(
      (t) => t.toolRequest.name === 'read_file',
    );

    // Accept either read_many_files OR at least 2 read_file calls
    // read_many_files、または 2 回以上の read_file 呼び出しのどちらでも合格とする
    const foundValidPattern = readManyFilesCall || readFileCalls.length >= 2;

    // Add debugging information
    // 失敗時の調査用にデバッグ情報を出力する
    if (!foundValidPattern) {
      printDebugInfo(rig, result, {
        'read_many_files called': readManyFilesCall,
        'read_file calls': readFileCalls.length,
      });
    }

    expect(
      foundValidPattern,
      'Expected to find either read_many_files or multiple read_file tool calls',
    ).toBeTruthy();

    // Validate model output - will throw if no output
    // モデル出力を検証する。出力が空なら例外を投げる
    validateModelOutput(result, null, 'Read many files test');
  });
});
