/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger } from '../../utils/runLogger.js';
import {
  getConfigService,
  getConfigValue,
  subscribeConfigValue,
} from '../index.js';
import type { ConfigValueUnsubscribe } from '../config-service.js';
import {
  parseEnabledGateValue,
  parseObjectGateValue,
} from './gateParseUtils.js';

// 【補足】このファイルの役割: プロンプト提案（prompt suggestion＝ターン完了後に「次にユーザーが入力しそうな文」を
// 予測して提示する機能）の機能ゲート 'prompt_suggestion' を解釈する。
// 利用元: packages/harness/core/src/services/promptSuggestionService.ts（予測開始時の設定を記録し、
// 実行中に設定が変わったら isPromptSuggestionPolicyCurrent() で検知して予測を中断・破棄する）、
// packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts、
// packages/harness/cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts など。

export const PROMPT_SUGGESTION_FEATURE_GATE = 'prompt_suggestion';
// 【補足】'legacy': 従来の予測プロンプト/出力フィルター。'shared': 統一ルール（unified rules）版。
export type PromptSuggestionMode = 'legacy' | 'shared';

export interface PromptSuggestionFeatureConfig {
  readonly enabled: boolean;
  /** Selects the prediction prompt and output filters. （予測用プロンプトと出力フィルターを選ぶ） */
  readonly mode: PromptSuggestionMode;
  /** Run the prediction on the completed parent turn instead of a summary. （要約ではなく、完了した親ターンそのものを元に予測を実行する） */
  readonly forkEnabled: boolean;
}

// 【補足】解釈ルール:
// - enabled: 共通パーサーで判定し、値が無い/不正なら true（既存の提案動作を維持）
// - mode: unifiedRulesEnabled が真偽値ならそれに従い、無ければ旧形式の mode === 'shared' または 'fork' で 'shared'
// - forkEnabled: forkEnabled が未指定なら mode === 'fork'（旧形式の別名）に従い、指定されていれば === true のときだけ有効
function parseGateValue(value: unknown): PromptSuggestionFeatureConfig {
  const record = parseObjectGateValue(value);
  // The initial fork rollout selected both shared rules and fork transport.
  // 初期の fork 展開では、共有ルールと fork 方式の両方を選択していた。
  const forkAlias = record?.['mode'] === 'fork';
  const rulesFlag = record?.['unifiedRulesEnabled'];
  // Keep existing mode-based rollouts working while clients migrate.
  // クライアントの移行期間中も、既存の mode ベースの展開が動き続けるようにする。
  const useUnifiedRules =
    typeof rulesFlag === 'boolean'
      ? rulesFlag
      : record?.['mode'] === 'shared' || forkAlias;
  // Missing rollout configuration must preserve existing recommendation behavior.
  // 展開設定が無い場合は、既存の提案動作を維持しなければならない。
  return {
    enabled: parseEnabledGateValue(value) ?? true,
    mode: useUnifiedRules ? 'shared' : 'legacy',
    forkEnabled:
      record?.['forkEnabled'] === undefined
        ? forkAlias
        : record['forkEnabled'] === true,
  };
}

// 【補足】予測開始時の設定（started）が、現在の設定（current）でもまだ有効かを判定する。
// 現在が有効で、mode と forkEnabled が開始時と同じなら true。途中で方針が変わった予測結果を表示しないために使う。
export function isPromptSuggestionPolicyCurrent(
  started: PromptSuggestionFeatureConfig,
  current: PromptSuggestionFeatureConfig,
): boolean {
  return (
    current.enabled &&
    current.mode === started.mode &&
    current.forkEnabled === started.forkEnabled
  );
}

export function getPromptSuggestionFeatureConfig(): PromptSuggestionFeatureConfig {
  return parseGateValue(getConfigValue(PROMPT_SUGGESTION_FEATURE_GATE));
}

export function isPromptSuggestionFeatureGateEnabled(): boolean {
  return getPromptSuggestionFeatureConfig().enabled;
}

// 【補足】設定変更を解析済みの形で購読する。subscribeConfigValue() と違い、ソース未導入なら警告せず undefined を返す
// （呼び出し側は戻り値が undefined なら購読なしとして扱う）。
export function subscribePromptSuggestionFeatureGate(
  listener: (config: PromptSuggestionFeatureConfig) => void,
): ConfigValueUnsubscribe | undefined {
  return getConfigService()?.onValueChange(
    PROMPT_SUGGESTION_FEATURE_GATE,
    (value) => listener(parseGateValue(value)),
  );
}

// 【補足】購読は解析結果をログに出すだけ（状態は保持しない）。
export function registerPromptSuggestionFeature(): void {
  subscribeConfigValue(PROMPT_SUGGESTION_FEATURE_GATE, (value) => {
    runLogger.log(
      '[config-service] prompt_suggestion feature gate value received',
      parseGateValue(value),
    );
  });
}
