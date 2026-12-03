/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  outputSpeed,
  summarizeSessionUsage,
} from '../artifacts/tokenUsageTotals';
import { diagnosticStats } from './managed-diagnostics.test-fixtures';
import { managedDiagnosticStatsToUsageSnapshot } from './managed-usage-stats';

// 【補足】このファイルの役割: managed-usage-stats.ts の managedDiagnosticStatsToUsageSnapshot のテスト。
// Managed セッションの診断統計（フィクスチャ diagnosticStats: managed-diagnostics.test-fixtures.ts）を
// 共通スナップショット形式へ変換し、それを実際の集計関数 summarizeSessionUsage / outputSpeed
// （artifacts/tokenUsageTotals.ts）に通して、入力欄の使用量表示に出る数値まで確認している。

describe('managedDiagnosticStatsToUsageSnapshot', () => {
  // 【補足】availability が 'available' と 'partial' のどちらでも合計値（total 110 / prompt 100 /
  // cached 20 / output 10 / requests 1）が正しく射影され、promptCount は 0（Managed はユーザーターン数を
  // 持たない）、出力速度は「出力トークン数 / 生成時間(ms) × 1000」で計算されることを検証する。
  it('projects available and partial ManagedDiagnosticStats totals onto the shared usage snapshot', () => {
    for (const availability of ['available', 'partial'] as const) {
      const snapshot = managedDiagnosticStatsToUsageSnapshot({
        ...diagnosticStats,
        availability,
      });
      expect(snapshot.sessionId).toBe('s1');
      expect(snapshot.promptCount).toBe(0);
      expect(snapshot.cacheHitUnknown).toBe(false);

      const totals = summarizeSessionUsage(snapshot);
      expect(totals.total).toBe(110);
      expect(totals.prompt).toBe(100);
      expect(totals.cached).toBe(20);
      expect(totals.output).toBe(10);
      expect(totals.requests).toBe(1);
      expect(totals.legacySpeed).toBe(true);
      expect(outputSpeed(totals.generation, totals.legacySpeed)).toBeCloseTo(
        (10 * 1000) / 900,
        5,
      );
    }
  });

  // 【補足】モデル別内訳が空・省略（modelBreakdownOmitted）でも、statistics.totals から合計を読むので
  // 合計 110 が維持されることを検証する。内訳を足し合わせる実装だと 0 になってしまう。
  it('reads statistics.totals even when per-model breakdown is omitted or overflowed', () => {
    const snapshot = managedDiagnosticStatsToUsageSnapshot({
      ...diagnosticStats,
      statistics: {
        ...diagnosticStats.statistics!,
        models: [],
        modelBreakdownOmitted: true,
      },
    });
    expect(summarizeSessionUsage(snapshot).total).toBe(110);
  });

  // 【補足】cached トークン数が 50 とあっても、usageKnown.cached が 0（どのリクエストも cached を報告して
  // いない）なら値を信用せず cached=0・cacheHitUnknown=true にすることを検証する。
  // 不明な値を「キャッシュヒット率」として誤表示しないための fail closed 動作。
  it('marks cacheHitUnknown and zeroes cached when no request reported cached usage', () => {
    const base = diagnosticStats.statistics!;
    const snapshot = managedDiagnosticStatsToUsageSnapshot({
      ...diagnosticStats,
      statistics: {
        ...base,
        totals: {
          ...base.totals,
          tokens: { ...base.totals.tokens, cached: 50 },
          usageKnown: { ...base.totals.usageKnown, cached: 0 },
        },
      },
    });
    expect(snapshot.cacheHitUnknown).toBe(true);
    const totals = summarizeSessionUsage(snapshot);
    expect(totals.cached).toBe(0);
    expect(totals.total).toBe(110);
  });

  // 【補足】統計が使えない 5 パターン（非対応・未記録・statistics が null・リクエスト 0 件・
  // 既知のトークン数なし）では、セッション ID だけを持つ空のスナップショット（models が空、合計 0）を
  // 返すこと（fail closed）を検証する。`$label` はテスト名にケースの label を埋め込む vitest の書式。
  it.each([
    {
      label: 'unsupported availability',
      stats: { ...diagnosticStats, availability: 'unsupported' as const },
    },
    {
      label: 'not_recorded availability',
      stats: { ...diagnosticStats, availability: 'not_recorded' as const },
    },
    {
      label: 'null statistics',
      stats: { ...diagnosticStats, statistics: null },
    },
    {
      label: 'zero requests',
      stats: {
        ...diagnosticStats,
        statistics: {
          ...diagnosticStats.statistics!,
          totals: {
            ...diagnosticStats.statistics!.totals,
            requests: {
              total: 0,
              success: 0,
              error: 0,
              cancelled: 0,
              interrupted: 0,
            },
          },
        },
      },
    },
    {
      label: 'no known token counts',
      stats: {
        ...diagnosticStats,
        statistics: {
          ...diagnosticStats.statistics!,
          totals: {
            ...diagnosticStats.statistics!.totals,
            usageKnown: {
              prompt: 0,
              candidates: 0,
              total: 0,
              cached: 0,
              thoughts: 0,
            },
          },
        },
      },
    },
  ])('fails closed with empty models on $label', ({ stats }) => {
    const snapshot = managedDiagnosticStatsToUsageSnapshot(stats);
    expect(snapshot.sessionId).toBe('s1');
    expect(snapshot.promptCount).toBe(0);
    expect(snapshot.models).toEqual({});
    expect(summarizeSessionUsage(snapshot).total).toBe(0);
  });
});
