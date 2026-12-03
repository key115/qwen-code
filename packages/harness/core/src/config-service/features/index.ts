/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: 組み込みの機能ゲート（feature gate＝設定値で機能の ON/OFF やパラメータを切り替える仕組み）
// の登録関数をすべて呼び出す集約ポイント。各 register*Feature() は getConfigValue() で初期値を読み、
// subscribeConfigValue() で更新を購読して、モジュール内の状態を更新する。
// 呼び出し元: config-service/index.ts の prepareConfigService()（ソース生成直後、初回のみ）。
import { registerAutoCompactModelThresholdCapsFeature } from '../../compression-v2/config/autoCompactModelThresholdCaps.js';
import { registerEchoFeature } from './echo.js';
import { registerContextWindowSelectionFeature } from './contextWindowSelection.js';
import { registerModelStreamDiagnosticsFeature } from './modelStreamDiagnostics.js';
import { registerCodebaseBackflowFeature } from './codebaseBackflow.js';
import { registerDynamicCommandsFeature } from './dynamicCommands.js';
import { registerPowerShellToolFeature } from './powerShellTool.js';
import { registerAutoMemoryFeature } from './autoMemory.js';
import { registerPromptPolicyFeature } from './promptPolicy.js';
import { registerAutoMemoryPolicyFeature } from './autoMemoryPolicy.js';
import { registerAutoDreamFeature } from './autoDream.js';
import { registerAgentsMdSizePolicyFeature } from './agentsMdSizePolicy.js';
import { registerLegacyInferDomainFailoverFeature } from './legacyInferDomainFailover.js';
import { registerModelRequestZstdFeature } from './modelRequestZstd.js';
import { registerCodeModeFeature } from './codeMode.js';
import { registerDynamicTurnBudgetFeature } from './dynamicTurnBudget.js';
import { registerPromptSuggestionFeature } from './promptSuggestion.js';
import { registerAsyncUserInteractionFeature } from './asyncUserInteraction.js';

/**
 * Register all built-in feature gates.
 * Used by the legacy ConfigClient startup path before client.start().
 *
 * 日本語
 * すべての組み込み機能ゲートを登録する。
 * 旧 ConfigClient の起動経路で client.start() の前に使われる。
 * 【注意: 実装との差異】現在のソースには ConfigClient という実装は無く（テストに setConfigClient の名残があるのみ）、
 * 実際には config-service/index.ts の prepareConfigService() から、source.start() の前に呼ばれる。
 */
export function registerBuiltInFeatures(): void {
  registerAutoCompactModelThresholdCapsFeature();
  registerEchoFeature();
  registerContextWindowSelectionFeature();
  registerModelStreamDiagnosticsFeature();
  registerCodebaseBackflowFeature();
  registerDynamicCommandsFeature();
  registerPowerShellToolFeature();
  registerAutoMemoryFeature();
  registerPromptPolicyFeature();
  registerAutoMemoryPolicyFeature();
  registerAutoDreamFeature();
  registerAgentsMdSizePolicyFeature();
  registerLegacyInferDomainFailoverFeature();
  registerModelRequestZstdFeature();
  registerCodeModeFeature();
  registerDynamicTurnBudgetFeature();
  registerPromptSuggestionFeature();
  registerAsyncUserInteractionFeature();
  // Future: registerAwarenessFeature(), registerModelRouteFeature(), ...
  // 将来追加予定: registerAwarenessFeature()、registerModelRouteFeature() など
}
