/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: insights（利用状況分析レポート）モジュールの公開窓口（barrel ファイル）。
// 外部に見せるのは型群と generateInsights() だけで、scanner や aggregator などの内部実装は隠す。
// packages/harness/core/src/index.ts から再エクスポートされ、
// packages/harness/cli/src/ui/commands/insightsCommand.ts（/insights コマンド）が利用する。
// `export type { ... }` は型だけを再エクスポートする構文で、コンパイル後の JS からは消える。
export type {
  SessionMeta,
  SessionFacets,
  AggregatedData,
  InsightResults,
  AtAGlance,
  GenerateInsightsOptions,
  InsightsReport,
} from './types.js';

export { generateInsights } from './pipeline.js';
