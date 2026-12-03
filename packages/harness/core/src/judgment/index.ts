/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: judgment（判定）モジュールの公開窓口（barrel ファイル）。
// judgment は「状態（state）と質問（questions）を外部の判定サービスに送り、選択肢・確率・スコアで答えを得る」仕組みで、
// 主に自動許可モード（auto permission mode）の分類器 JEV が、ツール実行を許可してよいかの判断に使う
// （permissions/permission-modes/auto/auto-classifier.ts, jev-settings.ts 参照）。
// 型定義（types.ts）、設定の検証（settings.ts）、TypeSafe バックエンド実装（typesafe.ts）、
// リクエスト/レスポンスの検証（validation.ts）をここから再エクスポートする。
export * from './types.js';
export { parseJudgmentSettings, typeSafeJudgmentSettingsSchema } from './settings.js';
export type { JudgmentSettings, TypeSafeJudgmentSettings } from './settings.js';
export { TypeSafeJudge } from './typesafe.js';
export type { JudgmentRequestFn } from './typesafe.js';
export { parseNativeJudgmentResponse, validateJudgmentRequest } from './validation.js';
