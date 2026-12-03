/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: sdk.ts の initializeTelemetry() / shutdownTelemetry() の最小限のテスト。
// OpenTelemetry の NodeSDK（トレース・メトリクス・ログの送信基盤）を vi.mock で丸ごと偽物に置き換え、
// 「初期化で SDK が生成・start() され、終了処理で shutdown() が呼ばれる」ことだけを確認する。
// 実際に OTLP エンドポイント（localhost:4317）へ通信はしない。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  initializeTelemetry,
  shutdownTelemetry,
  isTelemetrySdkInitialized,
} from './sdk.js';
import { Config } from '../config/config.js';
import { NodeSDK } from '@opentelemetry/sdk-node';

// 【補足】vi.mock() はファイル先頭に巻き上げ（hoist）られ、import より先に適用される。
// これにより sdk.ts が import する NodeSDK と Config は自動モック（全メソッドが空の vi.fn）になる。
vi.mock('@opentelemetry/sdk-node');
vi.mock('../config/config.js');

describe('telemetry', () => {
  let mockConfig: Config;
  let mockNodeSdk: NodeSDK;

  // 【補足】Config は自動モックされているため、テストで使う getter だけを spyOn で戻り値付きにする。
  // テレメトリ有効・送信先・セッション ID を与えて initializeTelemetry() が初期化処理に進むようにしている。
  beforeEach(() => {
    vi.resetAllMocks();

    mockConfig = new Config({
      model: 'test-model',
      targetDir: '/test/dir',
      debugMode: false,
      cwd: '/test/dir',
    });
    vi.spyOn(mockConfig, 'getTelemetryEnabled').mockReturnValue(true);
    vi.spyOn(mockConfig, 'getTelemetryOtlpEndpoint').mockReturnValue(
      'http://localhost:4317',
    );
    vi.spyOn(mockConfig, 'getSessionId').mockReturnValue('test-session-id');
    // 【補足】NodeSDK のコンストラクタが常にこの偽オブジェクトを返すようにし、start/shutdown の呼び出しを検証可能にする。
    // `as unknown as NodeSDK` は TypeScript の二段キャスト（Java の強制キャストに近い）で、型を無理やり合わせている。
    mockNodeSdk = {
      start: vi.fn(),
      shutdown: vi.fn().mockResolvedValue(undefined),
    } as unknown as NodeSDK;
    vi.mocked(NodeSDK).mockImplementation(() => mockNodeSdk);
  });

  afterEach(async () => {
    // Ensure we shut down telemetry even if a test fails.
    // テストが失敗した場合でも、必ずテレメトリを終了させる。
    // 【補足】sdk.ts は初期化済みフラグをモジュール内のグローバル状態として持つため、
    // 終了し忘れると次のテストで「初期化済み」と判定され、結果が前のテストに引きずられる。
    if (isTelemetrySdkInitialized()) {
      await shutdownTelemetry();
    }
  });

  it('should initialize the telemetry service', async () => {
    await initializeTelemetry(mockConfig);
    expect(NodeSDK).toHaveBeenCalled();
    expect(mockNodeSdk.start).toHaveBeenCalled();
  });

  it('should shutdown the telemetry service', async () => {
    await initializeTelemetry(mockConfig);
    await shutdownTelemetry();

    expect(mockNodeSdk.shutdown).toHaveBeenCalled();
  });
});
