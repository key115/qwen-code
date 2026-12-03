/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルの「思考（thinking / reasoning）」内容を履歴の中に
// インライン表示するかどうかの設定値を取り出す。HistoryItemDisplay.tsx が思考メッセージの
// 描画可否を決めるときに呼ぶ。設定ファイルで ui.inlineThinkingMode が未指定なら 'full'（全文表示）。

import type { LoadedSettings } from '../../config/settings.js';

// 【補足】'off' は思考を表示しない、'full' は全文を表示する。TypeScript の文字列リテラルの
// ユニオン型（union type）で、Java の enum に近いが実体はただの文字列。
export type InlineThinkingMode = 'off' | 'full';

export function getInlineThinkingMode(
  settings: LoadedSettings,
): InlineThinkingMode {
  // 【補足】settings.merged はユーザー設定・ワークスペース設定などを統合した結果。
  // `?.`（オプショナルチェーン）で ui が無くても例外にならず、`??` で未設定時の既定値を補う。
  return settings.merged.ui?.inlineThinkingMode ?? 'full';
}
