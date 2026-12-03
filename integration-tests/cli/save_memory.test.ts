/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 実際の CLI を起動し、「覚えて（remember）」という依頼に対して
// モデルが save_memory ツール（長期メモリへの保存）を呼ぶかを確認する統合テスト。
// 【推測】core 側では ToolNames.MEMORY（packages/core/src/tools/tool-names.ts）として名前だけが残っており、
// 現行の実装本体は見当たらない。テストが skip のままなのはその事情も関係している可能性がある。
// TestRig（integration-tests/test-helper.ts）がテスト環境の準備・CLI 実行・ツールログ取得を担う。
// 実モデルの判断に依存して不安定なため it.skip で無効化されている。

import { describe, it, expect } from 'vitest';
import {
  TestRig,
  printDebugInfo,
  validateModelOutput,
} from '../test-helper.js';

describe('save_memory', () => {
  // Skipped due to flaky model behavior - the model sometimes answers the question
  // directly without calling the save_memory tool, even when prompted to "remember"
  //
  // 日本語
  // モデルの挙動が不安定なためスキップしている。「覚えて」と指示しても、モデルが
  // save_memory ツールを呼ばずに質問へ直接答えてしまうことがある。
  it.skip('should be able to save to memory', async () => {
    const rig = new TestRig();
    await rig.setup('should be able to save to memory');

    const prompt = `remember that my favorite color is  blue.

  what is my favorite color? tell me that and surround it with $ symbol`;
    const result = await rig.run(prompt);

    const foundToolCall = await rig.waitForToolCall('save_memory');

    // Add debugging information
    // 失敗時の調査用にデバッグ情報を出力する
    // 【補足】printDebugInfo は全ツール呼び出しログを返すので、save_memory の引数だけを抜き出して表示する。
    if (!foundToolCall || !result.toLowerCase().includes('blue')) {
      const allTools = printDebugInfo(rig, result, {
        'Found tool call': foundToolCall,
        'Contains blue': result.toLowerCase().includes('blue'),
      });

      console.error(
        'Memory tool calls:',
        allTools
          .filter((t) => t.toolRequest.name === 'save_memory')
          .map((t) => t.toolRequest.args),
      );
    }

    expect(
      foundToolCall,
      'Expected to find a save_memory tool call',
    ).toBeTruthy();

    // Validate model output - will throw if no output, warn if missing expected content
    // モデル出力を検証する。出力が空なら例外、期待する内容（blue）が無ければ警告のみ
    validateModelOutput(result, 'blue', 'Save memory test');
  });
});
