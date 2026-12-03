/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: model_stream_diagnostics 機能ゲート（./modelStreamDiagnostics.ts）のテスト。
// このゲートはモデル応答のストリーミング中に診断ログ（一定間隔 progressIntervalMs／一定チャンク数 progressChunkEvery ごとの進捗、
// エラー時のリソーススナップショット）を出すかを決める。値の解釈、範囲外の値の丸め（clamp）、
// 購読で受け取った値のキャッシュと「不正値なら直前の有効値を保持」する動作を検証する。
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getConfigValue: vi.fn(),
  subscribeConfigValue: vi.fn(),
}));

vi.mock('../index.js', () => ({
  getConfigValue: mocks.getConfigValue,
  subscribeConfigValue: mocks.subscribeConfigValue,
}));

vi.mock('../../utils/runLogger.js', () => ({
  runLogger: {
    log: vi.fn(),
    warn: vi.fn(),
  },
}));

describe('config-service/features/modelStreamDiagnostics', () => {
  let feature: typeof import('./modelStreamDiagnostics.js');
  let valueListener: ((value: unknown) => void) | undefined;

  // 【補足】モジュールを読み直して内部キャッシュをリセットし、購読コールバックを valueListener に保存して後で手動で呼べるようにする。
  beforeEach(async () => {
    vi.resetModules();
    mocks.getConfigValue.mockReset();
    mocks.subscribeConfigValue.mockReset();
    valueListener = undefined;
    mocks.subscribeConfigValue.mockImplementation(
      (_key: string, listener: (value: unknown) => void) => {
        valueListener = listener;
        return () => {};
      },
    );
    feature = await import('./modelStreamDiagnostics.js');
  });

  // 【補足】値が無いときは無効。進捗間隔 15 秒・128 チャンクごと・エラー時スナップショットありが既定値。
  it('is disabled by default when the gate is missing', () => {
    mocks.getConfigValue.mockReturnValue(undefined);

    expect(feature.getModelStreamDiagnosticsConfig()).toEqual({
      enabled: false,
      progressIntervalMs: 15_000,
      progressChunkEvery: 128,
      includeResourceSnapshotOnError: true,
    });
  });

  // 【補足】'true' のような真偽値だけの値でも有効化でき、その他の項目は既定値になることを確認する。
  it('supports boolean feature gate values', () => {
    mocks.getConfigValue.mockReturnValueOnce('true');

    expect(feature.getModelStreamDiagnosticsConfig()).toEqual({
      enabled: true,
      progressIntervalMs: 15_000,
      progressChunkEvery: 128,
      includeResourceSnapshotOnError: true,
    });
  });

  // 【補足】JSON 文字列の設定を読み、範囲外の値は丸められる（間隔 1ms → 下限 1000ms、99,999 チャンク → 上限 10,000）ことを確認する。
  it('reads JSON string config values and clamps progress controls', () => {
    mocks.getConfigValue.mockReturnValueOnce(
      JSON.stringify({
        enabled: true,
        progress_interval_ms: 1,
        progress_chunk_every: 99_999,
        include_resource_snapshot_on_error: false,
      }),
    );

    expect(feature.getModelStreamDiagnosticsConfig()).toEqual({
      enabled: true,
      progressIntervalMs: 1_000,
      progressChunkEvery: 10_000,
      includeResourceSnapshotOnError: false,
    });
  });

  // 【補足】購読コールバックで受け取った値（camelCase キーや別名 resourceSnapshotOnError も可）はキャッシュされ、
  // getConfigValue() が値を返さないとき（クライアント側キャッシュが空）はこちらが使われることを確認する。
  it('falls back to the onChange cache when the client cache has no value', () => {
    feature.registerModelStreamDiagnosticsFeature();

    expect(mocks.subscribeConfigValue).toHaveBeenCalledWith(
      'model_stream_diagnostics',
      expect.any(Function),
    );

    valueListener?.({
      enabled: true,
      progressIntervalMs: 30_000,
      progressChunkEvery: 256,
      resourceSnapshotOnError: false,
    });
    mocks.getConfigValue.mockReturnValue(undefined);

    expect(feature.getModelStreamDiagnosticsConfig()).toEqual({
      enabled: true,
      progressIntervalMs: 30_000,
      progressChunkEvery: 256,
      includeResourceSnapshotOnError: false,
    });
  });

  // 【補足】購読で有効な値を受け取った後、getConfigValue() が壊れた JSON を返しても直前の有効値を使い続けることを確認する。
  it('keeps the last valid value when a fresh gate value is invalid', () => {
    feature.registerModelStreamDiagnosticsFeature();

    valueListener?.({
      enabled: true,
      progress_interval_ms: 20_000,
      progress_chunk_every: 64,
    });

    mocks.getConfigValue.mockReturnValue('{bad json');

    expect(feature.getModelStreamDiagnosticsConfig()).toEqual({
      enabled: true,
      progressIntervalMs: 20_000,
      progressChunkEvery: 64,
      includeResourceSnapshotOnError: true,
    });
  });
});
