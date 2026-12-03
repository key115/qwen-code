/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: EnvConfigService（環境変数ベースの設定ソース）を実際に installConfigService() で導入し、
// features/*.ts の「本物の利用側関数」（getAutoMemoryFeatureGateConfig() など）が期待どおりの値を返すかを確かめる結合テスト。
// 単体テスト（env-config-service.test.ts）は生の文字列しか見ないが、ここでは
// 「EnvConfigService の既定 JSON → 各機能ゲートのパース処理 → 利用側が見る値」という経路全体を検証する。
// 既定値の形式を変えたのに利用側のパーサーを直し忘れる、といった不整合を検出するのが目的。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EnvConfigService } from './env-config-service.js';
import { installConfigService, stopConfigService } from './index.js';
import { getAutoMemoryFeatureGateConfig } from './features/autoMemory.js';
import { getAutoMemoryPolicyConfig } from './features/autoMemoryPolicy.js';
import { isAutoDreamFeatureGateEnabled } from './features/autoDream.js';
import {
  getCodeModeFeatureConfig,
  CODE_MODE_FEATURE_ENV,
} from './features/codeMode.js';
import { getCodebaseBackflowConfig } from './features/codebaseBackflow.js';
import { isContextWindowSelectionEnabled } from './features/contextWindowSelection.js';
import { isLegacyInferDomainFailoverEnabledByFeatureGate } from './features/legacyInferDomainFailover.js';
import { getModelRequestZstdConfig } from './features/modelRequestZstd.js';
import { getModelStreamDiagnosticsConfig } from './features/modelStreamDiagnostics.js';
import { isPowerShellToolQcsEnabled } from './features/powerShellTool.js';
import { getPromptSuggestionFeatureConfig } from './features/promptSuggestion.js';
import { resolveReadPartialGate } from './features/readPartial.js';
import { getAutoCompactModelThresholdCap } from '../compression-v2/config/autoCompactModelThresholdCaps.js';

// 【補足】installConfigService() はモジュール全体で 1 つのソースしか保持できない（2 回目に別インスタンスを
// 入れると例外）。そのため各テストの後で stopConfigService() を呼び、シングルトン状態を初期化して次のテストに備える。
afterEach(async () => {
  await stopConfigService();
});

describe('EnvConfigService feature defaults with real consumers', () => {
  // 【補足】環境変数が何も無い状態（environment: {}）で、自動メモリ（auto memory: 会話から記憶を抽出する機能）、
  // 毎ターンの抽出（extractionEveryNTurns: 1）、Dream（記憶の整理を行うバックグラウンド処理）が既定で有効になることを確認する。
  it('enables memory consumption, turn-complete generation and Dream without environment setup', () => {
    installConfigService(new EnvConfigService({ environment: {} }));

    expect(getAutoMemoryFeatureGateConfig()).toEqual({
      projectEnabled: true,
      userEnabled: true,
    });
    expect(getAutoMemoryPolicyConfig()).toEqual({
      enabled: true,
      extractionEveryNTurns: 1,
    });
    expect(isAutoDreamFeatureGateEnabled()).toBe(true);
  });

  // 【補足】その他の機能ゲートも既定で有効になるが、「閾値」や「許可する組織 ID」のような値は勝手に作らない
  // （空配列や undefined のまま）ことを確認する。
  // vi.stubEnv(..., undefined) は実際の process.env に残っている変数を一時的に消す。いくつかの機能は
  // EnvConfigService とは別に process.env の専用変数（例: OPEN_READ_PARTIAL）も読むため、開発者の環境変数で結果が変わらないようにしている。
  it('enables the other feature gates without inventing thresholds or organization targets', () => {
    vi.stubEnv(CODE_MODE_FEATURE_ENV, undefined);
    vi.stubEnv('QWEN_FEATURE_CODEBASE_BACKFLOW', undefined);
    vi.stubEnv('QWEN_ZSTD_REQUEST_BODIES', undefined);
    vi.stubEnv('OPEN_READ_PARTIAL', undefined);
    installConfigService(new EnvConfigService({ environment: {} }));

    expect(getCodeModeFeatureConfig()).toEqual({
      enabled: true,
      defaultMode: 'on',
    });
    expect(getCodebaseBackflowConfig()).toEqual({
      enabled: true,
      allowedOrgIds: [],
    });
    expect(isContextWindowSelectionEnabled()).toBe(true);
    expect(isLegacyInferDomainFailoverEnabledByFeatureGate()).toBe(true);
    expect(getModelRequestZstdConfig()).toMatchObject({
      enabled: true,
      transports: ['legacy'],
      minBodyChars: 4096,
      level: 1,
    });
    expect(getModelStreamDiagnosticsConfig()).toMatchObject({ enabled: true });
    expect(isPowerShellToolQcsEnabled()).toBe(true);
    expect(getPromptSuggestionFeatureConfig()).toEqual({
      enabled: true,
      mode: 'shared',
      forkEnabled: true,
    });
    // 【補足】read_partial は「ゲートが有効」かつ呼び出し側が true を渡したときだけ有効になる（AND 条件）ことを確認している。
    expect(resolveReadPartialGate(true).enabled).toBe(true);
    expect(resolveReadPartialGate(false).enabled).toBe(false);
    // 【補足】auto_compact_model_threshold_caps の既定は空のマップなので、未知モデルの上限は undefined（＝制限を作らない）。
    expect(getAutoCompactModelThresholdCap('unknown-model')).toBeUndefined();
  });

  // 【補足】環境変数で明示的に無効化した値が既定値より優先されること、そして値は毎回その場で読まれるので
  // 途中で environment を書き換えると次の読み取りから反映されること（抽出間隔 3 ターン）を確認する。
  it('honors explicit environment disabling and a custom extraction interval', () => {
    const environment: NodeJS.ProcessEnv = {
      QWEN_CONFIG_AUTO_MEMORY: '{"project_enabled":false,"user_enabled":false}',
      QWEN_CONFIG_AUTO_MEMORY_POLICY:
        '{"enabled":false,"extraction_every_n_turns":1}',
      QWEN_CONFIG_AUTO_DREAM: '{"enabled":false}',
    };
    installConfigService(new EnvConfigService({ environment }));

    expect(getAutoMemoryFeatureGateConfig()).toEqual({
      projectEnabled: false,
      userEnabled: false,
    });
    expect(getAutoMemoryPolicyConfig().enabled).toBe(false);
    expect(isAutoDreamFeatureGateEnabled()).toBe(false);

    environment['QWEN_CONFIG_AUTO_MEMORY_POLICY'] =
      '{"enabled":true,"extraction_every_n_turns":3}';
    expect(getAutoMemoryPolicyConfig()).toEqual({
      enabled: true,
      extractionEveryNTurns: 3,
    });
  });
});
