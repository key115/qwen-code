/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル呼び出しが失敗（クォータ超過・容量不足など）したとき、
// 代替モデル（fallback model）へ切り替えるかどうかを UI 層とやり取りするための型定義。
// 実際の切り替え判断は ../availability/modelPolicy.ts と modelAvailabilityService.ts、
// ハンドラーの登録は ../config/config.ts（setFallbackModelHandler 等【推測】）で行われる。

import type { ModelSelectionResult } from '../availability/modelAvailabilityService.js';
import type {
  FailureKind,
  FallbackAction,
  ModelPolicy,
} from '../availability/modelPolicy.js';

/**
 * Defines the intent returned by the UI layer during a fallback scenario.
 *
 * 日本語
 * フォールバック発生時に UI 層が返す「ユーザーの意図」を表す。
 * 【補足】文字列リテラルのユニオン型で、Java の enum に相当する。
 */
export type FallbackIntent =
  | 'retry_always' // Retry with fallback model and stick to it for future requests. （代替モデルで再試行し、以後のリクエストも代替モデルを使い続ける）
  | 'retry_once' // Retry with fallback model for this request only. （このリクエストだけ代替モデルで再試行する）
  | 'stop' // Switch to fallback for future requests, but stop the current request. （以後は代替モデルに切り替えるが、現在のリクエストは中止する）
  | 'retry_later' // Stop the current request and do not fallback. Intend to try again later with the same model. （現在のリクエストを中止し、切り替えもしない。後で同じモデルで再試行する想定）
  | 'upgrade'; // Give user an option to upgrade the tier. （ユーザーに利用プラン（tier）のアップグレードを提案する）

// 【補足】可用性サービスが提示する「どのモデルへどう切り替えるか」の推奨内容。
// action（取るべき行動）、failureKind（失敗の種類）、失敗したモデルと選ばれたモデルのポリシーを持つ。
export interface FallbackRecommendation extends ModelSelectionResult {
  action: FallbackAction;
  failureKind: FailureKind;
  failedPolicy?: ModelPolicy;
  selectedPolicy: ModelPolicy;
}

/**
 * The interface for the handler provided by the UI layer (e.g., the CLI)
 * to interact with the user during a fallback scenario.
 *
 * 日本語
 * フォールバック発生時にユーザーとやり取りするため、UI 層（例: CLI）が提供するハンドラーの型。
 * 【補足】失敗したモデル名・代替モデル名・エラーを受け取り、ユーザーの選択（FallbackIntent）を非同期で返す。
 * null はハンドラーが判断しなかった（UI が無い等）ことを表す【推測】。
 */
export type FallbackModelHandler = (
  failedModel: string,
  fallbackModel: string,
  error?: unknown,
) => Promise<FallbackIntent | null>;
