/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コンテキスト管理（context management）設定の型定義。
// LLM に送る会話履歴が長くなりすぎないよう、古いツール出力をマスク（省略表示に置換）する
// 機能の閾値をまとめる。値の実体は profiles.ts（generalistProfile）や
// packages/harness/core/src/config/config.ts の設定読み込みで組み立てられる。
// TypeScript の interface は Java と違い実行時には存在せず、型チェック専用（構造的型付け）。

// 【補足】ツール出力マスキング（tool output masking）の閾値設定。
// 【推測】フィールドの意味（フィールド名と既定値からの推測）:
// - protectionThresholdTokens: 新しい側から数えてこのトークン数までのツール出力は保護する
// - minPrunableThresholdTokens: マスク対象の合計がこれ未満なら、効果が薄いのでマスクしない
// - protectLatestTurn: true なら最新ターンのツール出力は閾値に関係なく保護する
export interface ToolOutputMaskingConfig {
  protectionThresholdTokens: number;
  minPrunableThresholdTokens: number;
  protectLatestTurn: boolean;
}

// 【補足】コンテキスト管理全体の設定。enabled が false なら機能全体を無効化する。
// tools はインラインのオブジェクト型（Java なら入れ子クラスに相当）で、
// 将来ツール以外の管理項目を追加できる形になっている。
export interface ContextManagementConfig {
  enabled: boolean;
  tools: {
    outputMasking: ToolOutputMaskingConfig;
  };
}
