/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションの統計（/stats コマンドなどで表示する API 呼び出し回数・トークン数・ツール実行数）から、
// 表示用の割合や合計を計算する純粋関数群。元データは contexts/SessionContext.tsx が蓄積している。
// 主な利用元: components/StatsDisplay.tsx（computeSessionStats）、components/ModelStatsDisplay.tsx（モデル別の率）。
// いずれも分母が 0 のときは 0 を返し、0 除算（NaN）を表示しないようにしている。
import type {
  SessionStats,
  ComputedSessionStats,
  ModelStats,
} from '../contexts/SessionContext.js';

export function calculateErrorRate(stats: ModelStats): number {
  if (stats.api.totalRequests === 0) {
    return 0;
  }
  return (stats.api.totalErrors / stats.api.totalRequests) * 100;
}

export function calculateAverageLatency(stats: ModelStats): number {
  if (stats.api.totalRequests === 0) {
    return 0;
  }
  return stats.api.totalLatencyMs / stats.api.totalRequests;
}

// 【補足】キャッシュヒット率 = プロンプトトークンのうち、プロバイダー側のプロンプトキャッシュから再利用された割合（%）。
// 同じ会話の前半部分を毎回送り直すため、キャッシュが効くほど料金と応答時間が減る。
export function calculateCacheHitRate(stats: ModelStats): number {
  if (stats.tokens.prompt === 0) {
    return 0;
  }
  return (stats.tokens.cached / stats.tokens.prompt) * 100;
}

// 【補足】全モデル分を合計してセッション全体の値を作る。
// - agentActiveTime: API 待ち時間とツール実行時間の合計（エージェントが実際に動いていた時間）。
// - agreementRate: ツール実行の確認で、ユーザーが承認（手動 accept + 自動承認）した割合。
// Object.values(models).reduce(...) はモデル別の値を足し合わせる処理（Java の stream().mapToLong().sum() に相当）。
export const computeSessionStats = (
  stats: SessionStats,
): ComputedSessionStats => {
  const { models, tools, files } = stats;
  const totalApiTime = Object.values(models).reduce(
    (acc, model) => acc + model.api.totalLatencyMs,
    0,
  );
  const totalToolTime = tools.totalDurationMs;
  const agentActiveTime = totalApiTime + totalToolTime;
  const apiTimePercent =
    agentActiveTime > 0 ? (totalApiTime / agentActiveTime) * 100 : 0;
  const toolTimePercent =
    agentActiveTime > 0 ? (totalToolTime / agentActiveTime) * 100 : 0;

  const totalCachedTokens = Object.values(models).reduce(
    (acc, model) => acc + model.tokens.cached,
    0,
  );
  const totalInputTokens = Object.values(models).reduce(
    (acc, model) => acc + model.tokens.input,
    0,
  );
  const totalPromptTokens = Object.values(models).reduce(
    (acc, model) => acc + model.tokens.prompt,
    0,
  );
  const cacheEfficiency =
    totalPromptTokens > 0 ? (totalCachedTokens / totalPromptTokens) * 100 : 0;

  const totalDecisions =
    tools.totalDecisions.accept +
    tools.totalDecisions.reject +
    tools.totalDecisions.modify +
    tools.totalDecisions.auto_accept;
  const successRate =
    tools.totalCalls > 0 ? (tools.totalSuccess / tools.totalCalls) * 100 : 0;
  const agreementRate =
    totalDecisions > 0
      ? ((tools.totalDecisions.accept + tools.totalDecisions.auto_accept) /
          totalDecisions) *
        100
      : 0;

  return {
    totalApiTime,
    totalToolTime,
    agentActiveTime,
    apiTimePercent,
    toolTimePercent,
    cacheEfficiency,
    totalDecisions,
    successRate,
    agreementRate,
    totalCachedTokens,
    totalInputTokens,
    totalPromptTokens,
    totalLinesAdded: files.totalLinesAdded,
    totalLinesRemoved: files.totalLinesRemoved,
  };
};
