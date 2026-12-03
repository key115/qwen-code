/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: computeStats.ts の純粋関数（エラー率・平均レイテンシ・キャッシュヒット率・
// セッション統計・TPS/TTFT）の単体テスト。これらの値は /stats コマンドや終了時サマリー
// （components/StatsDisplay.tsx, StatsSessionTab.tsx など）にそのまま表示されるため、
// 計算式と「分母が 0 のときに NaN/Infinity ではなく 0 や undefined を返す」境界動作を固定する。
// 外部依存が無い純粋関数なのでモックは使わず、入力オブジェクトを直接組み立てて期待値と比較する。

import { describe, it, expect } from 'vitest';
import {
  computeGenerationRates,
  outputTokensPerSecond,
  calculateAverageLatency,
  calculateCacheHitRate,
  calculateErrorRate,
  computeSessionStats,
} from './computeStats.js';
import type {
  ModelMetricsCore,
  SessionMetrics,
} from '../contexts/SessionContext.js';

// 【補足】エラー率（%）= totalErrors ÷ totalRequests × 100。リクエスト 0 件時の 0 除算回避と、
// 通常ケース（10 件中 2 件失敗 → 20%）を検証する。
describe('calculateErrorRate', () => {
  it('should return 0 if totalRequests is 0', () => {
    const metrics: ModelMetricsCore = {
      api: { totalRequests: 0, totalErrors: 0, totalLatencyMs: 0 },
      tokens: {
        prompt: 0,
        candidates: 0,
        total: 0,
        cached: 0,
        thoughts: 0,
      },
    };
    expect(calculateErrorRate(metrics)).toBe(0);
  });

  it('should calculate the error rate correctly', () => {
    const metrics: ModelMetricsCore = {
      api: { totalRequests: 10, totalErrors: 2, totalLatencyMs: 0 },
      tokens: {
        prompt: 0,
        candidates: 0,
        total: 0,
        cached: 0,
        thoughts: 0,
      },
    };
    expect(calculateErrorRate(metrics)).toBe(20);
  });
});

// 【補足】平均レイテンシ（ms）= totalLatencyMs ÷ totalRequests。
// 1 件目のテストはレイテンシ合計が 1000 でもリクエスト数 0 なら 0 を返す（0 除算しない）ことを確認する。
describe('calculateAverageLatency', () => {
  it('should return 0 if totalRequests is 0', () => {
    const metrics: ModelMetricsCore = {
      api: { totalRequests: 0, totalErrors: 0, totalLatencyMs: 1000 },
      tokens: {
        prompt: 0,
        candidates: 0,
        total: 0,
        cached: 0,
        thoughts: 0,
      },
    };
    expect(calculateAverageLatency(metrics)).toBe(0);
  });

  it('should calculate the average latency correctly', () => {
    const metrics: ModelMetricsCore = {
      api: { totalRequests: 10, totalErrors: 0, totalLatencyMs: 1500 },
      tokens: {
        prompt: 0,
        candidates: 0,
        total: 0,
        cached: 0,
        thoughts: 0,
      },
    };
    expect(calculateAverageLatency(metrics)).toBe(150);
  });
});

// 【補足】キャッシュヒット率（%）= cached ÷ prompt × 100。分母はリクエスト数ではなくプロンプトトークン数。
// prompt が 0 なら cached が 100 でも 0 を返すこと、200 中 50 がキャッシュなら 25% になることを確認する。
describe('calculateCacheHitRate', () => {
  it('should return 0 if prompt tokens is 0', () => {
    const metrics: ModelMetricsCore = {
      api: { totalRequests: 0, totalErrors: 0, totalLatencyMs: 0 },
      tokens: {
        prompt: 0,
        candidates: 0,
        total: 0,
        cached: 100,
        thoughts: 0,
      },
    };
    expect(calculateCacheHitRate(metrics)).toBe(0);
  });

  it('should calculate the cache hit rate correctly', () => {
    const metrics: ModelMetricsCore = {
      api: { totalRequests: 0, totalErrors: 0, totalLatencyMs: 0 },
      tokens: {
        prompt: 200,
        candidates: 0,
        total: 0,
        cached: 50,
        thoughts: 0,
      },
    };
    expect(calculateCacheHitRate(metrics)).toBe(25);
  });
});

// 【補足】セッション全体の派生統計（ComputedSessionStats）を検証する。
// SessionMetrics は models（モデル名ごとの API/トークン集計）・tools（ツール呼び出し集計と
// ユーザーの accept/reject/modify 判断数）・files（追加/削除行数）の 3 部構成。
// 各テストは注目する項目以外を 0 にした最小の入力を組み立て、1 つの計算式ずつ確認している。
describe('computeSessionStats', () => {
  // 【補足】セッション開始直後（何もしていない状態）でも全項目が 0 になり、NaN が表示されないこと。
  // toEqual で戻り値オブジェクト全体を比較するので、項目の増減もここで検知される。
  it('should return all zeros for initial empty metrics', () => {
    const metrics: SessionMetrics = {
      models: {},
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        totalDecisions: { accept: 0, reject: 0, modify: 0 },
        byName: {},
      },
      files: {
        totalLinesAdded: 0,
        totalLinesRemoved: 0,
      },
    };

    const result = computeSessionStats(metrics);

    expect(result).toEqual({
      totalApiTime: 0,
      totalToolTime: 0,
      agentActiveTime: 0,
      apiTimePercent: 0,
      toolTimePercent: 0,
      cacheEfficiency: 0,
      totalDecisions: 0,
      successRate: 0,
      agreementRate: 0,
      totalPromptTokens: 0,
      totalCachedTokens: 0,
      totalLinesAdded: 0,
      totalLinesRemoved: 0,
    });
  });

  // 【補足】agentActiveTime = API 時間 750ms + ツール時間 250ms = 1000ms、
  // その内訳が API 75% / ツール 25% になることを確認する。
  // 'gemini-pro' は単なるモデル名キーの例で、計算には影響しない。
  it('should correctly calculate API and tool time percentages', () => {
    const metrics: SessionMetrics = {
      models: {
        'gemini-pro': {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 750 },
          tokens: {
            prompt: 10,
            candidates: 10,
            total: 20,
            cached: 0,
            thoughts: 0,
          },
          bySource: {},
        },
      },
      tools: {
        totalCalls: 1,
        totalSuccess: 1,
        totalFail: 0,
        totalDurationMs: 250,
        totalDecisions: { accept: 0, reject: 0, modify: 0 },
        byName: {},
      },
      files: {
        totalLinesAdded: 0,
        totalLinesRemoved: 0,
      },
    };

    const result = computeSessionStats(metrics);

    expect(result.totalApiTime).toBe(750);
    expect(result.totalToolTime).toBe(250);
    expect(result.agentActiveTime).toBe(1000);
    expect(result.apiTimePercent).toBe(75);
    expect(result.toolTimePercent).toBe(25);
  });

  // 【補足】キャッシュ効率 = 全モデルの cached 合計 ÷ prompt 合計。50/150 は割り切れないので
  // toBeCloseTo（小数第 2 位までの近似比較）を使う。
  it('should correctly calculate cache efficiency', () => {
    const metrics: SessionMetrics = {
      models: {
        'gemini-pro': {
          api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 1000 },
          tokens: {
            prompt: 150,
            candidates: 10,
            total: 160,
            cached: 50,
            thoughts: 0,
          },
          bySource: {},
        },
      },
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        totalDecisions: { accept: 0, reject: 0, modify: 0 },
        byName: {},
      },
      files: {
        totalLinesAdded: 0,
        totalLinesRemoved: 0,
      },
    };

    const result = computeSessionStats(metrics);

    expect(result.cacheEfficiency).toBeCloseTo(33.33); // 50 / 150
  });

  // 【補足】successRate = 成功数 ÷ 呼び出し数、agreementRate = accept ÷ (accept + reject + modify)。
  // modify（ユーザーが内容を修正して実行）は「同意」に含めない点が仕様。
  it('should correctly calculate success and agreement rates', () => {
    const metrics: SessionMetrics = {
      models: {},
      tools: {
        totalCalls: 10,
        totalSuccess: 8,
        totalFail: 2,
        totalDurationMs: 1000,
        totalDecisions: { accept: 6, reject: 2, modify: 2 },
        byName: {},
      },
      files: {
        totalLinesAdded: 0,
        totalLinesRemoved: 0,
      },
    };

    const result = computeSessionStats(metrics);

    expect(result.successRate).toBe(80); // 8 / 10
    expect(result.agreementRate).toBe(60); // 6 / 10
  });

  // 【補足】すべての割合系の項目で分母が 0 のとき 0 を返すことをまとめて確認する
  // （JS では 0/0 が例外ではなく NaN になるため、ガードが無いと画面に "NaN%" が出てしまう）。
  it('should handle division by zero gracefully', () => {
    const metrics: SessionMetrics = {
      models: {},
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        totalDecisions: { accept: 0, reject: 0, modify: 0 },
        byName: {},
      },
      files: {
        totalLinesAdded: 0,
        totalLinesRemoved: 0,
      },
    };

    const result = computeSessionStats(metrics);

    expect(result.apiTimePercent).toBe(0);
    expect(result.toolTimePercent).toBe(0);
    expect(result.cacheEfficiency).toBe(0);
    expect(result.successRate).toBe(0);
    expect(result.agreementRate).toBe(0);
  });

  // 【補足】ファイル編集の追加/削除行数は計算せずそのまま結果に引き継がれることを確認する。
  it('should correctly include line counts', () => {
    const metrics: SessionMetrics = {
      models: {},
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        totalDecisions: { accept: 0, reject: 0, modify: 0 },
        byName: {},
      },
      files: {
        totalLinesAdded: 42,
        totalLinesRemoved: 18,
      },
    };

    const result = computeSessionStats(metrics);

    expect(result.totalLinesAdded).toBe(42);
    expect(result.totalLinesRemoved).toBe(18);
  });
});

// 【補足】出力トークン毎秒（TPS）の基本関数。時間はミリ秒で渡す（200 トークン / 10 秒 = 20）。
// トークン数か時間が 0 の場合は「計測不能」として undefined を返し、表示側で項目ごと省略させる。
describe('outputTokensPerSecond', () => {
  it('divides output tokens by the time', () => {
    expect(outputTokensPerSecond(200, 10_000)).toBe(20);
  });

  it('is undefined without output tokens or time', () => {
    expect(outputTokensPerSecond(0, 1_000)).toBeUndefined();
    expect(outputTokensPerSecond(10, 0)).toBeUndefined();
  });
});

// 【補足】/stats 用の「直近 TPS・平均 TTFT（最初のトークンまでの時間）・セッション TPS」を検証する。
// 入力の GenerationMetrics は packages/core/src/telemetry/uiTelemetry.ts で集計される型。
describe('computeGenerationRates', () => {
  // 【補足】まだ一度も計測していない（generation が undefined）場合は 3 項目とも undefined。
  it('is empty without generation metrics', () => {
    expect(computeGenerationRates(undefined)).toEqual({
      lastTps: undefined,
      averageTtft: undefined,
      sessionTps: undefined,
    });
  });

  // 【補足】期待値の計算:
  // 1. lastTps = 100 トークン ÷ (TTFT 500ms + 生成 1500ms = 2 秒) = 50（TTFT を分母に含める）
  // 2. averageTtft = totalTtftMs 1000 ÷ timedRequests 2 = 500
  // 3. sessionTps = totalOutputSpeedTokens 600 ÷ totalOutputSpeedDurationMs 5 秒 = 120
  //    （リクエストごとの TPS の平均ではなく、総トークン ÷ 総時間 = トークン数による加重平均）
  it('includes TTFT in the latest rate and weights the session rate', () => {
    expect(
      computeGenerationRates({
        timedRequests: 2,
        totalTtftMs: 1_000,
        totalGenerationDurationMs: 4_000,
        totalThroughputOutputTokens: 600,
        totalTimedGenerationDurationMs: 4_000,
        totalOutputSpeedTokens: 600,
        totalOutputSpeedDurationMs: 5_000,
        last: {
          model: 'qwen3-coder',
          ttftMs: 500,
          generationDurationMs: 1_500,
          outputTokens: 100,
        },
      }),
    ).toEqual({ lastTps: 50, averageTtft: 500, sessionTps: 120 });
  });

  // 【補足】応答が 1 チャンクで届き生成時間が 0ms の場合でも、TTFT 500ms を分母にして
  // 30 ÷ 0.5 秒 = 60 TPS と計算できること（生成時間だけを分母にすると 0 除算で undefined になってしまう）。
  it('measures a single-chunk response over its TTFT', () => {
    expect(
      computeGenerationRates({
        timedRequests: 1,
        totalTtftMs: 500,
        totalGenerationDurationMs: 0,
        totalThroughputOutputTokens: 0,
        totalTimedGenerationDurationMs: 0,
        totalOutputSpeedTokens: 30,
        totalOutputSpeedDurationMs: 500,
        last: {
          model: 'qwen3-coder',
          ttftMs: 500,
          generationDurationMs: 0,
          outputTokens: 30,
        },
      }).lastTps,
    ).toBe(60);
  });
});
