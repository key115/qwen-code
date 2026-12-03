/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: auto_memory_policy 機能ゲート（./autoMemoryPolicy.ts）のテスト。
// このポリシーは「ターン完了時に自動メモリ抽出を行うか（enabled）」と「何ターンごとに抽出するか（extraction_every_n_turns）」を決める。
// 設定サービスとログをモックし、値の解釈と、不正値が「無効・1 ターンごと」に安全に落ちることを確認する。
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getConfigValue: vi.fn(),
  subscribeConfigValue: vi.fn(),
  runLogger: {
    log: vi.fn(),
  },
}));

vi.mock('../index.js', () => ({
  getConfigValue: mocks.getConfigValue,
  subscribeConfigValue: mocks.subscribeConfigValue,
}));

vi.mock('../../utils/runLogger.js', () => ({
  runLogger: mocks.runLogger,
}));

describe('config-service/features/autoMemoryPolicy', () => {
  let feature: typeof import('./autoMemoryPolicy.js');

  // 【補足】モジュールを読み直して内部状態をリセットし、各テストを独立させる。
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.getConfigValue.mockReset();
    mocks.subscribeConfigValue.mockReset();
    feature = await import('./autoMemoryPolicy.js');
  });

  // 【補足】登録時に 'auto_memory_policy' を購読し、値が無ければ間隔 1・ターン完了時生成は無効（安全側の既定）であることを確認する。
  it('registers the policy gate with a safe disabled default', () => {
    feature.registerAutoMemoryPolicyFeature();

    expect(mocks.subscribeConfigValue).toHaveBeenCalledWith(
      'auto_memory_policy',
      expect.any(Function),
    );
    expect(feature.getAutoMemoryExtractionEveryNTurns()).toBe(1);
    expect(feature.isAutoMemoryTurnCompleteGenerationEnabled()).toBe(false);
  });

  // 【補足】オブジェクトと JSON 文字列の両方を受け付けること、camelCase キーや文字列の数値 "4" も解釈できることを確認する。
  it('accepts object and JSON-encoded interval payloads', () => {
    mocks.getConfigValue.mockReturnValue({
      enabled: true,
      extraction_every_n_turns: 3,
    });
    expect(feature.getAutoMemoryExtractionEveryNTurns()).toBe(3);
    expect(feature.isAutoMemoryTurnCompleteGenerationEnabled()).toBe(true);

    mocks.getConfigValue.mockReturnValue(
      '{"enabled":true,"extractionEveryNTurns":"4"}',
    );
    expect(feature.getAutoMemoryExtractionEveryNTurns()).toBe(4);
  });

  // 【補足】enabled が無い／false、0 以下・小数・非数値の間隔、無関係なフィールド、壊れた JSON は
  // すべて「間隔 1・無効」に戻ることを確認する。enabled:false なら間隔の指定（5）も無視される点に注意。
  it.each([
    undefined,
    {},
    { enabled: false, extraction_every_n_turns: 5 },
    { extraction_every_n_turns: 5 },
    { extraction_every_n_turns: 0 },
    { extraction_every_n_turns: -1 },
    { extraction_every_n_turns: 2.5 },
    { extraction_every_n_turns: 'invalid' },
    { text: 'test' },
    'malformed-json',
  ])('defaults malformed or invalid values to one: %#', (value) => {
    mocks.getConfigValue.mockReturnValue(value);
    expect(feature.getAutoMemoryExtractionEveryNTurns()).toBe(1);
    expect(feature.isAutoMemoryTurnCompleteGenerationEnabled()).toBe(false);
  });

  // 【補足】購読コールバックへ値を流し、実際に適用された値（不正な 0 は無効・間隔 1 に補正されたもの）がログに出ることを確認する。
  // QCS は製品層の設定サービス（リモート配信される設定）を指す【推測】。
  it('logs the effective interval when QCS changes', () => {
    feature.registerAutoMemoryPolicyFeature();
    const valueListener = mocks.subscribeConfigValue.mock.calls[0]?.[1] as (
      value: unknown,
    ) => void;

    valueListener({ enabled: true, extraction_every_n_turns: 5 });
    valueListener({ enabled: true, extraction_every_n_turns: 0 });

    expect(mocks.runLogger.log).toHaveBeenNthCalledWith(
      1,
      '[config-service] auto_memory_policy feature gate value received',
      { enabled: true, extractionEveryNTurns: 5 },
    );
    expect(mocks.runLogger.log).toHaveBeenNthCalledWith(
      2,
      '[config-service] auto_memory_policy feature gate value received',
      { enabled: false, extractionEveryNTurns: 1 },
    );
  });
});
