/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI 実行時にテレメトリ（OpenTelemetry のログイベントとメトリクス）が
// 出力されることを確認する最小の統合テスト。TestRig は setup 時にテレメトリの出力先を
// テストディレクトリ内の telemetry.log に設定し、waitForTelemetryEvent / readMetric でそれを読む
// （integration-tests/test-helper.ts）。イベント送出側は packages/core/src/telemetry/ 配下。
import { describe, it, expect } from 'vitest';
import { TestRig } from '../test-helper.js';

describe('telemetry', () => {
  it('should emit a metric and a log event', async () => {
    const rig = new TestRig();
    await rig.setup('should emit a metric and a log event');

    // Run a simple command that should trigger telemetry
    // テレメトリを発生させるはずの単純なコマンドを実行する
    await rig.run('just saying hi');

    // Verify that a user_prompt event was logged
    // user_prompt イベントがログに記録されたことを確認する
    const hasUserPromptEvent = await rig.waitForTelemetryEvent('user_prompt');
    expect(hasUserPromptEvent).toBe(true);

    // Verify that a cli_command_count metric was emitted
    // cli_command_count メトリクスが出力されたことを確認する
    // 【補足】【注意: 実装との差異】実際に読んでいるメトリクス名は 'session.count' で、
    // コメントの cli_command_count とは一致しない（コメントが古いと思われる【推測】）。
    const cliCommandCountMetric = rig.readMetric('session.count');
    expect(cliCommandCountMetric).not.toBeNull();
  });
});
