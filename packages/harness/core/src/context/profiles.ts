/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { ContextManagementConfig } from './types.js';

// 【補足】このファイルの役割: コンテキスト管理（context management）設定のプリセット
// （プロファイル）を定義する。現在は汎用プロファイル generalistProfile のみ。
// packages/harness/cli/src/config/config.ts や
// packages/harness/resource/src/settings/settingsSchema.ts から参照され、
// ツール出力マスキング（古いツール結果をコンテキストから間引く仕組み）の既定値として使われる。

// 【補足】汎用プロファイル。数値の意味は types.ts の ToolOutputMaskingConfig を参照。
// - protectionThresholdTokens: 直近のツール出力のうち、この トークン数分は保護して間引かない
// - minPrunableThresholdTokens: 間引ける量がこのトークン数未満なら間引き自体を行わない
// - protectLatestTurn: 最新ターンのツール出力は常に保護する
// 数値中の `_` は Java と同じく桁区切り（50_000 = 50000）。
export const generalistProfile: ContextManagementConfig = {
  enabled: true,
  tools: {
    outputMasking: {
      protectionThresholdTokens: 50_000,
      minPrunableThresholdTokens: 30_000,
      protectLatestTurn: true,
    },
  },
};
