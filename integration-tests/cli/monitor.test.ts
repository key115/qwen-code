/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: monitor ツール（バックグラウンドでコマンドを実行し、その出力をイベントとして
// 監視させるツール）が、ビルド済み CLI で登録されていること、および実モデルに依頼したときに呼び出されて成功することを
// 確かめる統合テスト。実モデルの応答に依存するため、判定はツールログ（テレメトリ）とモデル出力の簡易検証で行う。
import { describe, it, expect, afterEach } from 'vitest';
import { TestRig, validateModelOutput } from '../test-helper.js';

describe('monitor-tool', () => {
  let rig: TestRig;

  // 【補足】各テスト後に作業ディレクトリを後始末する（rig が未作成のまま失敗した場合に備えて存在確認する）。
  afterEach(async () => {
    if (rig) {
      await rig.cleanup();
    }
  });

  // 【補足】モデルに「monitor ツールを持っているか」を尋ね、yes と答える（＝ツール一覧に含まれている）ことを確認する。
  it('should have monitor tool registered', async () => {
    rig = new TestRig();
    await rig.setup('monitor-tool-registered');

    const result = await rig.run(
      'Do you have access to a tool called "monitor"? Reply with just "yes" or "no".',
    );

    validateModelOutput(result, null, 'monitor tool registered');
    expect(result.toLowerCase()).toContain('yes');
  });

  // 【補足】コマンドの監視を依頼し、monitor ツールが呼ばれ、少なくとも 1 回は成功していることを確認する。
  // rig.run() と waitForToolCall() を Promise.all で並行に待ち、CLI の終了とツール呼び出しの検出の両方を待つ。
  it('should call monitor tool when asked to watch a command', async () => {
    rig = new TestRig();
    await rig.setup('monitor-tool-call', {
      settings: {
        // Cut real-model round trips from the critical path: tools.visible
        // skips the tool_search discovery call, and the background extractor
        // adds a post-turn request before exit; provider TTFT spikes
        // (30-45s observed) otherwise push the run past the timeout (#13001).
        //
        // 日本語
        // 実モデルとの往復をクリティカルパスから減らす: tools.visible で tool_search（ツール探索）の呼び出しを省き、
        // またバックグラウンドの記憶抽出は終了前にターン後のリクエストを追加するので無効化する。
        // そうしないとプロバイダーの TTFT（最初のトークンまでの時間）の急増（30〜45 秒を観測）で実行がタイムアウトを超える（#13001）。
        tools: { visible: ['monitor'] },
        memory: { enableManagedAutoMemory: false },
      },
    });

    const resultPromise = rig.run(
      'Use the monitor tool to watch this command: for i in 1 2 3; do echo "EVENT_$i"; sleep 0.3; done. ' +
        'Set description to "test events". After starting the monitor, just say "Monitor launched."',
    );

    const [result, foundMonitor] = await Promise.all([
      resultPromise,
      rig.waitForToolCall('monitor', 180_000),
    ]);
    expect(foundMonitor).toBeTruthy();
    const monitorCalls = rig
      .readToolLogs()
      .filter((log) => log.toolRequest.name === 'monitor');
    expect(
      monitorCalls.some((log) => log.toolRequest.success === true),
      `monitor call did not succeed: ${JSON.stringify(monitorCalls)}`,
    ).toBe(true);
    validateModelOutput(result, null, 'monitor tool call');
  });
});
