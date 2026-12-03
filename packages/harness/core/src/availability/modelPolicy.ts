/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル API の失敗時に「ユーザーへ確認するか／黙ってフォールバックするか」と
// 「モデルの健康状態をどう遷移させるか」を定義するポリシーの型。
// RetryAvailabilityContext は utils/retry.ts の再試行ロジックが、ModelPolicy は fallback/types.ts が参照する。
// 状態そのものは modelAvailabilityService.ts の ModelAvailabilityService が保持する。
import type {
  ModelAvailabilityService,
  ModelHealthStatus,
  ModelId,
} from './modelAvailabilityService.js';

/**
 * Whether to prompt the user or fallback silently on a model API failure.
 *
 * 日本語
 * モデル API の失敗時に、ユーザーへ確認する（prompt）か、黙ってフォールバックする（silent）か。
 */
export type FallbackAction = 'silent' | 'prompt';

/**
 * Type of possible errors from model API failures.
 *
 * 日本語
 * モデル API の失敗で起こりうるエラーの種類。
 */
export type FailureKind = 'terminal' | 'transient' | 'not_found' | 'unknown';

/**
 * Map from model API failure reason to user interaction.
 *
 * 日本語
 * モデル API の失敗理由から、ユーザーとのやり取り方法への対応表。
 * 【補足】Partial<Record<K, V>> は「K の各キーを持つかもしれない（省略可）オブジェクト」型。Java の EnumMap に近い。
 */
export type ModelPolicyActionMap = Partial<Record<FailureKind, FallbackAction>>;

/**
 * What state (e.g. Terminal, Sticky Retry) to set a model after failed API call.
 *
 * 日本語
 * API 呼び出しが失敗した後に、モデルをどの状態（例: Terminal、Sticky Retry）にするか。
 */
export type ModelPolicyStateMap = Partial<
  Record<FailureKind, ModelHealthStatus>
>;

/**
 * Defines the policy for a single model in the availability chain.
 *
 * This includes:
 * - Which model this policy applies to.
 * - What actions to take (prompt vs silent fallback) for different failure kinds.
 * - How the model's health status should transition upon failure.
 * - Whether this model is considered a "last resort" (i.e. use if all models are unavailable).
 *
 * 日本語
 * 利用可否チェーン（availability chain）内の 1 モデルに対するポリシーを定義する。
 *
 * 含まれるもの:
 * - このポリシーがどのモデルに適用されるか
 * - 失敗の種類ごとにどう対応するか（確認する／黙ってフォールバックする）
 * - 失敗時にモデルの健康状態をどう遷移させるか
 * - このモデルが「最後の手段（last resort）」か（つまり全モデルが使えないときに使う）
 */
export interface ModelPolicy {
  model: ModelId;
  actions: ModelPolicyActionMap;
  stateTransitions: ModelPolicyStateMap;
  isLastResort?: boolean;
}

/**
 * Context required by retry logic to apply availability policies on failure.
 *
 * 日本語
 * 失敗時に利用可否ポリシーを適用するため、再試行ロジック（utils/retry.ts）が必要とするコンテキスト。
 */
export interface RetryAvailabilityContext {
  service: ModelAvailabilityService;
  policy: ModelPolicy;
}
