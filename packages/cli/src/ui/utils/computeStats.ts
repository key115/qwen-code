/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション統計（/stats コマンドや終了時サマリー）に表示する
// 派生指標を、テレメトリが集計した生の数値（SessionMetrics）から計算する純粋関数群。
// - TPS（tokens per second、出力トークン/秒）・TTFT（time to first token、最初のトークンまでの時間）
// - モデルごとのエラー率・平均レイテンシ・キャッシュヒット率
// - セッション全体の API 時間/ツール時間の割合、キャッシュ効率、ツール成功率・承認率
// 主な呼び出し元: packages/cli/src/ui/components/StatsDisplay.tsx, StatsSessionTab.tsx,
// ModelStatsDisplay.tsx, packages/cli/src/ui/commands/statsCommand.ts。
// 元データの型は packages/core/src/telemetry/uiTelemetry.ts（GenerationMetrics など）。
// 【補足】`import type` は型情報だけを取り込む構文で、コンパイル後の JS からは消える（実行時依存を作らない）。

import type { GenerationMetrics } from '@qwen-code/qwen-code-core';
import type {
  SessionMetrics,
  ComputedSessionStats,
  ModelMetricsCore,
} from '../contexts/SessionContext.js';

/**
 * Output tokens per second over `durationMs`; undefined without output tokens
 * (no usage reported) or time.
 *
 * 日本語
 * `durationMs` あたりの出力トークン毎秒（TPS）を返す。出力トークンが無い（使用量が報告されていない）
 * 場合や時間が 0 の場合は undefined。
 * 【補足】0 除算や「0 tok/s」という誤解を招く表示を避けるため、数値の代わりに undefined を返し、
 * 呼び出し側で表示を省略させる。
 */
export function outputTokensPerSecond(
  outputTokens: number,
  durationMs: number,
): number | undefined {
  return outputTokens > 0 && durationMs > 0
    ? outputTokens / (durationMs / 1000)
    : undefined;
}

/**
 * Latest-request TPS, average TTFT and session TPS for `/stats`. TPS covers
 * the time from sending a request to its last visible output, TTFT included;
 * session TPS is token-weighted.
 *
 * 日本語
 * `/stats` 用に、直近リクエストの TPS・平均 TTFT・セッション全体の TPS を計算する。
 * TPS の分母はリクエスト送信から最後の可視出力までの時間で、TTFT を含む。
 * セッション TPS はトークン数で重み付けされる（リクエストごとの TPS の単純平均ではなく、
 * 総出力トークン ÷ 総時間）。
 * 【補足】generation が undefined（まだ計測データが無い）でも落ちないよう、オプショナルチェーン
 * `?.` と三項演算子で各値を undefined にしている。
 */
export function computeGenerationRates(
  generation: GenerationMetrics | undefined,
): {
  lastTps: number | undefined;
  averageTtft: number | undefined;
  sessionTps: number | undefined;
} {
  const last = generation?.last;
  return {
    lastTps: last
      ? outputTokensPerSecond(
          last.outputTokens,
          last.ttftMs + last.generationDurationMs,
        )
      : undefined,
    averageTtft:
      generation && generation.timedRequests > 0
        ? generation.totalTtftMs / generation.timedRequests
        : undefined,
    sessionTps: generation
      ? outputTokensPerSecond(
          generation.totalOutputSpeedTokens,
          generation.totalOutputSpeedDurationMs,
        )
      : undefined,
  };
}

// 【補足】以下 3 関数はモデル単位の指標。リクエスト数（またはプロンプトトークン数）が 0 のときは
// 0 除算（JS では NaN / Infinity になる）を避けて 0 を返す。
// エラー率（%）= エラー数 ÷ リクエスト数 × 100
export function calculateErrorRate(metrics: ModelMetricsCore): number {
  if (metrics.api.totalRequests === 0) {
    return 0;
  }
  return (metrics.api.totalErrors / metrics.api.totalRequests) * 100;
}

// 【補足】平均レイテンシ（ms）= 合計レイテンシ ÷ リクエスト数
export function calculateAverageLatency(metrics: ModelMetricsCore): number {
  if (metrics.api.totalRequests === 0) {
    return 0;
  }
  return metrics.api.totalLatencyMs / metrics.api.totalRequests;
}

// 【補足】キャッシュヒット率（%）= キャッシュ済みトークン ÷ プロンプトトークン × 100。
// プロバイダー側のプロンプトキャッシュ（同じ接頭辞の再利用）がどれだけ効いているかを示す。
export function calculateCacheHitRate(metrics: ModelMetricsCore): number {
  if (metrics.tokens.prompt === 0) {
    return 0;
  }
  return (metrics.tokens.cached / metrics.tokens.prompt) * 100;
}

// 【補足】セッション全体の派生統計を一括計算する。
// - agentActiveTime = 全モデルの API レイテンシ合計 + ツール実行時間合計（ユーザー待ち時間は含まない）
// - apiTimePercent / toolTimePercent: その内訳の割合
// - cacheEfficiency: 全モデル合計のキャッシュヒット率
// - successRate: ツール呼び出しの成功率
// - agreementRate: ユーザーがツール実行の確認で accept した割合（reject / modify を含む全判断のうち）
// Object.values(models).reduce(...) は、モデル名をキーにした連想配列の値を合計する定型句
// （Java の stream().mapToLong(...).sum() に相当）。
export const computeSessionStats = (
  metrics: SessionMetrics,
): ComputedSessionStats => {
  const { models, tools, files } = metrics;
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
  const totalPromptTokens = Object.values(models).reduce(
    (acc, model) => acc + model.tokens.prompt,
    0,
  );
  const cacheEfficiency =
    totalPromptTokens > 0 ? (totalCachedTokens / totalPromptTokens) * 100 : 0;

  const totalDecisions =
    tools.totalDecisions.accept +
    tools.totalDecisions.reject +
    tools.totalDecisions.modify;
  const successRate =
    tools.totalCalls > 0 ? (tools.totalSuccess / tools.totalCalls) * 100 : 0;
  const agreementRate =
    totalDecisions > 0
      ? (tools.totalDecisions.accept / totalDecisions) * 100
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
    totalPromptTokens,
    totalLinesAdded: files.totalLinesAdded,
    totalLinesRemoved: files.totalLinesRemoved,
  };
};
