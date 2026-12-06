/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  UsageSummaryRecord,
  AggregatedReport,
  TokenUsageDailyByModel,
} from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: `/stats` ダイアログ用の統計データ組み立て（./statsDataService.ts の
// loadStatsData / computeDelta）の単体テスト。
// データ源は 2 つあり、それをどう組み合わせるかが主な検証対象:
//   - 利用履歴レコード（UsageSummaryRecord）: セッション単位。所要時間・ツール・ファイル変更・プロジェクト等を持つ。
//   - トークン台帳（ledger, TokenUsageDailyByModel）: API 応答 1 件ごとの記録を「日 → モデル → 集計」にしたもの。
// 台帳がある日はトークン数・リクエスト数を台帳で「置き換え」（加算しない＝二重計上防止）、セッション単位の項目は
// レコードから取る。前期間比（delta）は「今日を除く完了した日」だけで、同じ長さ・同じ基準（台帳 or レコード）の
// 2 期間を比べる、というのが主要な仕様。
// モック方針: vi.mock でモジュールを差し替え、loadUsageHistory（履歴読み込み）と loadLedgerOrEmpty（台帳読み込み）を
// テストごとに任意の値を返す関数にする。importOriginal で本物の他の関数は残す（部分モック）。
// 一部のテストは vi.importActual で本物の台帳ローダーに戻し、一時ディレクトリの実ファイルで検証する。
// 【補足】vi.mock は import より前に巻き上げ（hoist）られて実行されるため、下の import は既にモック版を受け取る。
vi.mock(
  '@qwen-code/qwen-code-core/services/usageHistoryService.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/usageHistoryService.js')
      >();
    return {
      ...actual,
      loadUsageHistory: vi.fn(),
      dedupBySessionId: vi.fn(actual.dedupBySessionId),
    };
  },
);

vi.mock(
  '@qwen-code/qwen-code-core/services/usage-dashboard-service.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/usage-dashboard-service.js')
      >();
    return {
      ...actual,
      // Default: no ledger coverage, so records drive every field. Without this
      // the real loader would read the developer's own ~/.qwen/usage.
      // 既定では台帳のカバー範囲なし（空 Map）とし、すべての項目をレコードから算出させる。
      // これが無いと本物のローダーが開発者自身の ~/.qwen/usage を読みに行ってしまう。
      loadLedgerOrEmpty: vi.fn(async () => new Map()),
    };
  },
);

import {
  dedupBySessionId,
  loadUsageHistory,
} from '@qwen-code/qwen-code-core/services/usageHistoryService.js';
import { loadLedgerOrEmpty } from '@qwen-code/qwen-code-core/services/usage-dashboard-service.js';
import {
  loadStatsData,
  computeDelta,
  _resetStatsLedgerCacheForTest,
} from './statsDataService.js';

// 【補足】vi.mocked() は型だけをモック型（mockResolvedValue 等が使える型）に変換するヘルパー。実行時は同じ関数。
const mockedLoadUsageHistory = vi.mocked(loadUsageHistory);

// 【補足】テスト用の利用履歴レコードを作るファクトリ。既定値は qwen-max で 3 リクエスト・合計 1550 トークン、
// ツール 5 回（edit 3 / bash 2）、追加 20 行・削除 5 行。overrides（Partial 型＝全プロパティ省略可）で一部を上書きする。
function makeRecord(
  overrides?: Partial<UsageSummaryRecord>,
): UsageSummaryRecord {
  return {
    version: 1,
    sessionId: 'sess-1',
    timestamp: Date.now(),
    startTime: Date.now() - 60000,
    project: '/my/project',
    durationMs: 60000,
    totalLatencyMs: 2000,
    models: {
      'qwen-max': {
        requests: 3,
        inputTokens: 1000,
        outputTokens: 500,
        cachedTokens: 200,
        thoughtsTokens: 50,
        totalTokens: 1550,
      },
    },
    tools: {
      totalCalls: 5,
      totalSuccess: 4,
      totalFail: 1,
      byName: {
        edit: { count: 3, success: 2, fail: 1, totalDurationMs: 1500 },
        bash: { count: 2, success: 2, fail: 0, totalDurationMs: 800 },
      },
    },
    files: {
      linesAdded: 20,
      linesRemoved: 5,
    },
    ...overrides,
  };
}

// 【補足】computeDelta(current, previous) は 2 期間の集計レポートの差を計算する。
// セッション数・時間・トークンは変化率（%）、キャッシュ率・ツール成功率・平均レイテンシは
// 値そのものの差（ポイント差・ミリ秒差）で返す。前期間の分母が 0 なら null（比較不能）を返す。
describe('computeDelta', () => {
  function makeReport(overrides?: Partial<AggregatedReport>): AggregatedReport {
    return {
      timeRange: 'all',
      periodStart: new Date(0),
      periodEnd: new Date(),
      sessionCount: 10,
      totalDurationMs: 600000,
      totalLatencyMs: 5000,
      totalRequests: 20,
      models: {
        'qwen-max': {
          requests: 20,
          inputTokens: 10000,
          outputTokens: 5000,
          cachedTokens: 2000,
          thoughtsTokens: 500,
          totalTokens: 15500,
          totalLatencyMs: 5000,
        },
      },
      tools: {
        totalCalls: 50,
        totalSuccess: 45,
        totalFail: 5,
        topTools: [],
      },
      files: { linesAdded: 100, linesRemoved: 30 },
      skills: { totalCalls: 0, topSkills: [] },
      projects: [],
      ...overrides,
    };
  }

  it('computes percentage change for sessions', () => {
    const current = makeReport({ sessionCount: 12 });
    const previous = makeReport({ sessionCount: 10 });

    const delta = computeDelta(current, previous);

    // (12-10)/10 * 100 = 20%
    // （12 - 10）÷ 10 × 100 = 20%
    expect(delta.sessions).toBeCloseTo(20);
  });

  it('computes percentage change for duration', () => {
    const current = makeReport({ totalDurationMs: 120000 });
    const previous = makeReport({ totalDurationMs: 100000 });

    const delta = computeDelta(current, previous);

    // (120000-100000)/100000 * 100 = 20%
    // （120000 - 100000）÷ 100000 × 100 = 20%
    expect(delta.duration).toBeCloseTo(20);
  });

  it('computes percentage change for tokens', () => {
    const current = makeReport({
      models: {
        'qwen-max': {
          requests: 10,
          inputTokens: 5000,
          outputTokens: 2500,
          cachedTokens: 1000,
          thoughtsTokens: 0,
          totalTokens: 7500,
          totalLatencyMs: 2000,
        },
      },
    });
    const previous = makeReport({
      models: {
        'qwen-max': {
          requests: 10,
          inputTokens: 4000,
          outputTokens: 2000,
          cachedTokens: 800,
          thoughtsTokens: 0,
          totalTokens: 6000,
          totalLatencyMs: 1500,
        },
      },
    });

    const delta = computeDelta(current, previous);

    // current totalTokens: 7500, previous: 6000, (7500-6000)/6000*100 = 25%
    // 今期の合計トークン 7500、前期 6000 なので（7500 - 6000）÷ 6000 × 100 = 25%
    expect(delta.tokens).toBeCloseTo(25);
  });

  it('computes absolute diff for cacheRate', () => {
    // current: cachedTokens=3000, inputTokens=10000 -> 30%
    // previous: cachedTokens=2000, inputTokens=10000 -> 20%
    // diff: 30 - 20 = 10
    // 今期: キャッシュ 3000 ÷ 入力 10000 → 30%、前期: 2000 ÷ 10000 → 20%。
    // 差: 30 - 20 = 10（変化率ではなくポイント差）
    const current = makeReport({
      models: {
        m: {
          requests: 5,
          inputTokens: 10000,
          outputTokens: 3000,
          cachedTokens: 3000,
          thoughtsTokens: 0,
          totalTokens: 13000,
          totalLatencyMs: 4000,
        },
      },
    });
    const previous = makeReport({
      models: {
        m: {
          requests: 5,
          inputTokens: 10000,
          outputTokens: 3000,
          cachedTokens: 2000,
          thoughtsTokens: 0,
          totalTokens: 12000,
          totalLatencyMs: 3500,
        },
      },
    });

    const delta = computeDelta(current, previous);

    expect(delta.cacheRate).toBeCloseTo(10);
  });

  it('computes absolute diff for toolSuccess', () => {
    const current = makeReport({
      tools: { totalCalls: 100, totalSuccess: 90, totalFail: 10, topTools: [] },
    });
    const previous = makeReport({
      tools: { totalCalls: 80, totalSuccess: 64, totalFail: 16, topTools: [] },
    });

    const delta = computeDelta(current, previous);

    // current: 90/100*100=90%, previous: 64/80*100=80%, diff=10
    // 今期の成功率 90%、前期 80%、差は 10 ポイント
    expect(delta.toolSuccess).toBeCloseTo(10);
  });

  it('computes absolute diff for avgLatency', () => {
    const current = makeReport({ totalLatencyMs: 5000, totalRequests: 10 });
    const previous = makeReport({ totalLatencyMs: 4000, totalRequests: 10 });

    const delta = computeDelta(current, previous);

    // current avg: 500, previous avg: 400, diff: 100
    // 今期の平均 500ms、前期 400ms、差 100ms
    expect(delta.avgLatency).toBeCloseTo(100);
  });

  // 【補足】前期間が空（0 件）だとゼロ除算になるので、全項目が null になることを確認。UI では「—」表示などになる。
  it('returns null values when previous has zero denominators', () => {
    const current = makeReport({ sessionCount: 5 });
    const previous = makeReport({
      sessionCount: 0,
      totalDurationMs: 0,
      totalLatencyMs: 0,
      totalRequests: 0,
      models: {},
      tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, topTools: [] },
    });

    const delta = computeDelta(current, previous);

    expect(delta.sessions).toBeNull();
    expect(delta.duration).toBeNull();
    expect(delta.tokens).toBeNull();
    expect(delta.cacheRate).toBeNull();
    expect(delta.toolSuccess).toBeNull();
    expect(delta.avgLatency).toBeNull();
  });
});

// 【補足】loadStatsData が返す delta / efficiency / toolLeaderboard などのフィールドの基本的な算出を検証する。
describe('loadStatsData - new fields', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetStatsLedgerCacheForTest();
  });

  // 【補足】全期間（'all'）には比較対象の「前の期間」が存在しないので delta は null。
  it('returns delta as null for range "all"', async () => {
    const now = Date.now();
    const records = [makeRecord({ timestamp: now - 1000 })];
    mockedLoadUsageHistory.mockResolvedValue(records);

    const result = await loadStatsData('all');

    expect(result.delta).toBeNull();
  });

  // 【補足】'today' の今日はまだ途中なので、丸一日分ある昨日と比べると不公平。よって delta は null。
  it('does not compare a partial today with a completed yesterday', async () => {
    const now = new Date();
    const todayStart = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
    );
    const todayTimestamp = Math.max(todayStart.getTime(), now.getTime() - 1000);
    const yesterdayMid = todayStart.getTime() - 12 * 60 * 60 * 1000; // yesterday noon （昨日の正午）

    const todayRecord = makeRecord({
      sessionId: 'today-1',
      timestamp: todayTimestamp,
      startTime: todayTimestamp - 60000,
      durationMs: 60000,
      totalLatencyMs: 1000,
      models: {
        'qwen-max': {
          requests: 2,
          inputTokens: 500,
          outputTokens: 200,
          cachedTokens: 100,
          thoughtsTokens: 0,
          totalTokens: 700,
        },
      },
      tools: { totalCalls: 10, totalSuccess: 8, totalFail: 2, byName: {} },
    });

    const yesterdayRecord = makeRecord({
      sessionId: 'yesterday-1',
      timestamp: yesterdayMid,
      startTime: yesterdayMid - 60000,
      durationMs: 30000,
      totalLatencyMs: 800,
      models: {
        'qwen-max': {
          requests: 2,
          inputTokens: 400,
          outputTokens: 150,
          cachedTokens: 50,
          thoughtsTokens: 0,
          totalTokens: 550,
        },
      },
      tools: { totalCalls: 5, totalSuccess: 4, totalFail: 1, byName: {} },
    });

    mockedLoadUsageHistory.mockResolvedValue([yesterdayRecord, todayRecord]);

    const result = await loadStatsData('today');

    expect(result.delta).toBeNull();
  });

  // 【補足】効率指標（キャッシュヒット率・ツール成功率・平均レイテンシ）の計算式を確認。
  it('computes efficiency fields correctly', async () => {
    const now = Date.now();
    const records = [
      makeRecord({
        timestamp: now - 1000,
        totalLatencyMs: 3000,
        models: {
          'qwen-max': {
            requests: 10,
            inputTokens: 2000,
            outputTokens: 1000,
            cachedTokens: 500,
            thoughtsTokens: 0,
            totalTokens: 3000,
            // metricsToUsageRecord always writes the per-model latency; the
            // accounting table reads it there, not from the record total.
            // metricsToUsageRecord は常にモデル別のレイテンシを書き込む。集計表はレコード全体の合計ではなく、
            // このモデル別の値を読む。
            totalLatencyMs: 3000,
          },
        },
        tools: {
          totalCalls: 20,
          totalSuccess: 18,
          totalFail: 2,
          byName: {},
        },
      }),
    ];
    mockedLoadUsageHistory.mockResolvedValue(records);

    const result = await loadStatsData('all');

    // cacheHitRate = 500/2000*100 = 25
    // キャッシュヒット率 = キャッシュ 500 ÷ 入力 2000 × 100 = 25
    expect(result.efficiency.cacheHitRate).toBeCloseTo(25);
    // toolSuccessRate = 18/20*100 = 90
    // ツール成功率 = 成功 18 ÷ 呼び出し 20 × 100 = 90
    expect(result.efficiency.toolSuccessRate).toBeCloseTo(90);
    // avgLatencyMs = 3000/10 = 300
    // 平均レイテンシ = 合計 3000ms ÷ 10 リクエスト = 300ms
    expect(result.efficiency.avgLatencyMs).toBeCloseTo(300);
  });

  // 【補足】入力トークンが 0 でもゼロ除算にならない（NaN にしない）ことを確認。
  it('handles zero inputTokens for cacheHitRate', async () => {
    const now = Date.now();
    const records = [
      makeRecord({
        timestamp: now - 1000,
        models: {},
        tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
      }),
    ];
    mockedLoadUsageHistory.mockResolvedValue(records);

    const result = await loadStatsData('all');

    expect(result.efficiency.cacheHitRate).toBe(0);
    expect(result.efficiency.toolSuccessRate).toBe(0);
    expect(result.efficiency.avgLatencyMs).toBeNull();
  });

  // 【補足】ツールランキングが呼び出し回数の多い順に並び、回数・合計時間・成功率（%）を持つことを確認。
  it('computes toolLeaderboard from topTools', async () => {
    const now = Date.now();
    const records = [
      makeRecord({
        timestamp: now - 1000,
        tools: {
          totalCalls: 15,
          totalSuccess: 13,
          totalFail: 2,
          byName: {
            edit: { count: 8, success: 7, fail: 1, totalDurationMs: 3000 },
            bash: { count: 5, success: 4, fail: 1, totalDurationMs: 2000 },
            grep: { count: 2, success: 2, fail: 0, totalDurationMs: 400 },
          },
        },
      }),
    ];
    mockedLoadUsageHistory.mockResolvedValue(records);

    const result = await loadStatsData('all');

    expect(result.toolLeaderboard.length).toBeLessThanOrEqual(8);
    expect(result.toolLeaderboard[0]).toEqual({
      name: 'edit',
      count: 8,
      totalDurationMs: 3000,
      successRate: (7 / 8) * 100,
    });
    expect(result.toolLeaderboard[1]).toEqual({
      name: 'bash',
      count: 5,
      totalDurationMs: 2000,
      successRate: (4 / 5) * 100,
    });
    expect(result.toolLeaderboard[2]).toEqual({
      name: 'grep',
      count: 2,
      totalDurationMs: 400,
      successRate: 100,
    });
  });

  // 【補足】ツールが 12 種類あってもランキングは上位 8 件に制限される（ダイアログの表示枠に合わせるため）。
  it('limits toolLeaderboard to 8 entries', async () => {
    const now = Date.now();
    const byName: Record<
      string,
      { count: number; success: number; fail: number; totalDurationMs: number }
    > = {};
    for (let i = 0; i < 12; i++) {
      byName[`tool-${i}`] = {
        count: 12 - i,
        success: 12 - i,
        fail: 0,
        totalDurationMs: 100,
      };
    }
    const records = [
      makeRecord({
        timestamp: now - 1000,
        tools: { totalCalls: 78, totalSuccess: 78, totalFail: 0, byName },
      }),
    ];
    mockedLoadUsageHistory.mockResolvedValue(records);

    const result = await loadStatsData('all');

    expect(result.toolLeaderboard.length).toBe(8);
  });
});

// 【補足】リクエスト単位のトークン台帳（ledger）を使った集計のテスト群。
// ポイント:
//   1. 台帳がある日は、トークン・リクエスト数・API 時間を台帳の値で「置き換える」（レコード分を足さない）。
//   2. 台帳に無い日は、レコード由来のトークンをそのまま使う。
//   3. トークンは「応答が発生した日」に計上する（セッション開始日ではない）。
//   4. delta は今日を除く完了日だけで、同じ長さの 2 期間を、同じ基準（両方台帳 or 両方レコード）で比べる。
describe('loadStatsData — per-request ledger accounting', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    _resetStatsLedgerCacheForTest();
  });

  const dayKey = (ms: number) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const DAY = 24 * 60 * 60 * 1000;
  const ledgerDay = (o: {
    requests: number;
    inputTokens: number;
    outputTokens?: number;
    cachedTokens?: number;
    apiDurationMs?: number;
  }) =>
    new Map([
      [
        'qwen-max',
        {
          requests: o.requests,
          inputTokens: o.inputTokens,
          outputTokens: o.outputTokens ?? 0,
          cachedTokens: o.cachedTokens ?? 0,
          thoughtsTokens: 0,
          totalTokens: o.inputTokens + (o.outputTokens ?? 0),
          apiDurationMs: o.apiDurationMs ?? 0,
        },
      ],
    ]);
  const reportTokens = (r: AggregatedReport) =>
    Object.values(r.models).reduce((s, m) => s + m.totalTokens, 0);
  // 【補足】上のヘルパー: dayKey はローカル時刻の 'YYYY-MM-DD' キー、ledgerDay は qwen-max 1 モデル分の
  // 1 日の台帳エントリ（Map<モデル名, 集計>）を作る、reportTokens はレポート全モデルの合計トークン数。

  // 【補足】モデル名がプロバイダー由来の任意文字列なので、'__proto__' のような特殊キーでも集計が壊れないことを確認。
  // 普通のオブジェクトに obj['__proto__'] = ... と書くとプロトタイプが書き換わり値が消える（プロトタイプ汚染）ため、
  // 実装側は Map や Object.create(null) 等で安全に扱う必要がある。
  it('preserves ledger totals for a provider-supplied "__proto__" model key', async () => {
    const timestamp = Date.now();
    const modelUsage = {
      requests: 1,
      inputTokens: 400,
      outputTokens: 100,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 500,
      apiDurationMs: 50,
    };
    const ledgerDaily: TokenUsageDailyByModel = new Map([
      [dayKey(timestamp), new Map([['__proto__', modelUsage]])],
    ]);
    mockedLoadUsageHistory.mockResolvedValue([
      makeRecord({
        timestamp,
        models: Object.fromEntries([['__proto__', modelUsage]]),
      }),
    ]);
    vi.mocked(loadLedgerOrEmpty).mockResolvedValue(ledgerDaily);

    const data = await loadStatsData('today');

    expect(reportTokens(data.report)).toBe(500);
    expect(data.report.models['__proto__']?.totalTokens).toBe(500);
    expect(data.report.totalRequests).toBe(1);
  });

  // 【補足】台帳に '__proto__' モデルだけがあり、レコードには qwen-max がある場合、両方が別モデルとして残る（1550 + 500）。
  it('retains a different model beside a "__proto__" ledger key', async () => {
    const timestamp = Date.now();
    const ledgerDaily: TokenUsageDailyByModel = new Map([
      [
        dayKey(timestamp),
        new Map([
          [
            '__proto__',
            {
              requests: 1,
              inputTokens: 400,
              outputTokens: 100,
              cachedTokens: 0,
              thoughtsTokens: 0,
              totalTokens: 500,
              apiDurationMs: 50,
            },
          ],
        ]),
      ],
    ]);
    mockedLoadUsageHistory.mockResolvedValue([makeRecord({ timestamp })]);
    vi.mocked(loadLedgerOrEmpty).mockResolvedValue(ledgerDaily);

    const data = await loadStatsData('today');

    expect(reportTokens(data.report)).toBe(2050);
    expect(data.report.totalRequests).toBe(4);
    expect(data.report.models['qwen-max']?.totalTokens).toBe(1550);
    expect(data.report.models['__proto__']?.totalTokens).toBe(500);
  });

  // 【補足】2026-11-22（日曜）を「今日」とし、前週・今週の平日 5 日ずつにレコード（各 100）と台帳（前週 100・今週 200）を
  // 用意するフィクスチャ。週末は利用なし（データが無い日）。
  const weekdaysWithSparseWeekends = () => {
    vi.setSystemTime(new Date('2026-11-22T12:00:00Z'));
    const at = (day: string) => Date.parse(`${day}T12:00:00Z`);
    const previous = ['09', '10', '11', '12', '13'].map(
      (day) => `2026-11-${day}`,
    );
    const current = ['16', '17', '18', '19', '20'].map(
      (day) => `2026-11-${day}`,
    );
    const records = [...previous, ...current].map((day) =>
      makeRecord({
        sessionId: day,
        timestamp: at(day),
        startTime: at(day) - 60_000,
        models: {
          'qwen-max': {
            requests: 1,
            inputTokens: 100,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 100,
          },
        },
      }),
    );
    const ledgerDaily: TokenUsageDailyByModel = new Map([
      ...previous.map(
        (day) =>
          [
            dayKey(at(day)),
            ledgerDay({ requests: 1, inputTokens: 100 }),
          ] as const,
      ),
      ...current.map(
        (day) =>
          [
            dayKey(at(day)),
            ledgerDay({ requests: 1, inputTokens: 200 }),
          ] as const,
      ),
    ]);
    return { records, ledgerDaily, at };
  };

  // 【補足】週末に台帳が無いのは「単に使っていない」だけなので台帳基準のままで良い。今週 1000・前週 500 → +100%。
  it('uses the ledger when a weekend is merely inactive', async () => {
    const { records, ledgerDaily } = weekdaysWithSparseWeekends();
    mockedLoadUsageHistory.mockResolvedValue(records);
    vi.mocked(loadLedgerOrEmpty).mockResolvedValue(ledgerDaily);

    const result = await loadStatsData('week');

    expect(reportTokens(result.report)).toBe(1000);
    expect(result.delta?.tokens).toBeCloseTo(100);
  });

  // 【補足】土曜にトークンを持つレコードがあるのに台帳が無い＝台帳が本当に欠けている。この場合は両期間ともレコード基準で比べる
  // （今週 500 + 50 = 550、前週 500 → +10%）。片方だけ台帳にすると不公平な比較になるため。
  it('uses the record basis for both sides when a model record is genuinely uncovered', async () => {
    const { records, ledgerDaily, at } = weekdaysWithSparseWeekends();
    records.push(
      makeRecord({
        sessionId: 'uncovered-saturday',
        timestamp: at('2026-11-21'),
        startTime: at('2026-11-21') - 60_000,
        models: {
          'qwen-max': {
            requests: 1,
            inputTokens: 50,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 50,
          },
        },
      }),
    );
    mockedLoadUsageHistory.mockResolvedValue(records);
    vi.mocked(loadLedgerOrEmpty).mockResolvedValue(ledgerDaily);

    const result = await loadStatsData('week');

    expect(result.delta?.tokens).toBeCloseTo(10);
  });

  // 【補足】台帳には成功した応答しか載らないので、失敗したリクエストの回数や時間はレコードから残す必要がある。
  // リクエスト 2（成功 1 + 失敗 1）、レイテンシ合計 200、平均 100 になることを確認。
  it('retains failed attempts and duration when the ledger replaces successful usage', async () => {
    const timestamp = Date.now();
    mockedLoadUsageHistory.mockResolvedValue([
      makeRecord({
        sessionId: 'one-success-one-failure',
        timestamp,
        models: {
          'qwen-max': {
            requests: 2,
            inputTokens: 120,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 120,
            totalLatencyMs: 200,
            errors: 1,
            errorLatencyMs: 150,
          },
        },
      }),
    ]);
    vi.mocked(loadLedgerOrEmpty).mockResolvedValue(
      new Map([
        [
          dayKey(timestamp),
          ledgerDay({ requests: 1, inputTokens: 120, apiDurationMs: 50 }),
        ],
      ]),
    );

    const data = await loadStatsData('all');

    expect(data.report.totalRequests).toBe(2);
    expect(data.report.totalLatencyMs).toBe(200);
    expect(reportTokens(data.report)).toBe(120);
    expect(data.efficiency.avgLatencyMs).toBe(100);
  });

  // 【補足】今期・前期の両方の計算で台帳の日付キーを 1 回しか走査しない（keys() の呼び出し 1 回）ことを確認する性能テスト。
  it('enumerates ledger days once across both comparison windows', async () => {
    const records = [];
    const daily: TokenUsageDailyByModel = new Map();
    for (let daysAgo = 1; daysAgo <= 21; daysAgo++) {
      const timestamp = Date.now() - daysAgo * DAY;
      daily.set(
        dayKey(timestamp),
        ledgerDay({ requests: 1, inputTokens: 100 }),
      );
      if (daysAgo === 1 || daysAgo === 14) {
        records.push(
          makeRecord({ sessionId: `covered-${daysAgo}`, timestamp }),
        );
      }
    }
    mockedLoadUsageHistory.mockResolvedValue(records);
    vi.mocked(loadLedgerOrEmpty).mockResolvedValue(daily);
    const keys = vi.spyOn(daily, 'keys');
    try {
      const result = await loadStatsData('week');
      expect(result.delta?.tokens).toBe(0);
      expect(keys).toHaveBeenCalledTimes(1);
    } finally {
      keys.mockRestore();
    }
  });

  // 【補足】昨日開始して今日終わったセッションでも、応答が昨日なら昨日に計上する。'today' では 0、'week' では 900。
  // mockImplementation で since（読み込み開始日）以降の日だけを返し、本物のローダーの絞り込みを再現している。
  it('attributes overnight spend identically in today and week views', async () => {
    const now = Date.now();
    const yesterday = now - DAY;
    const day = dayKey(yesterday);
    mockedLoadUsageHistory.mockResolvedValue([
      makeRecord({
        sessionId: 'overnight',
        timestamp: now,
        startTime: yesterday,
        models: {
          'qwen-max': {
            requests: 1,
            inputTokens: 900,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 900,
          },
        },
      }),
    ]);
    const daily: TokenUsageDailyByModel = new Map([
      [day, ledgerDay({ requests: 1, inputTokens: 900 })],
    ]);
    vi.mocked(loadLedgerOrEmpty).mockImplementation(
      async (since) => new Map([...daily].filter(([key]) => key >= since)),
    );

    const today = await loadStatsData('today');
    const week = await loadStatsData('week');
    expect(reportTokens(today.report)).toBe(0);
    expect(today.heatmap[dayKey(now)]).toBeUndefined();
    expect(reportTokens(week.report)).toBe(900);
    expect(week.tokensPerDay).toEqual([
      { date: day, model: 'qwen-max', tokens: 900 },
    ]);
  });

  // 【補足】台帳がある日はレコードのトークンを足さずに置き換える。セッション数・ツール・ファイル・プロジェクト別トークンなど
  // 台帳に無いセッション単位の項目はレコードの値のまま。
  it('replaces a ledger-covered day instead of adding the record copy', async () => {
    const now = Date.now();
    mockedLoadUsageHistory.mockResolvedValue([makeRecord({ timestamp: now })]);
    vi.mocked(loadLedgerOrEmpty).mockResolvedValue(
      new Map([
        [
          dayKey(now),
          ledgerDay({
            requests: 2,
            inputTokens: 300,
            outputTokens: 30,
            apiDurationMs: 400,
          }),
        ],
      ]),
    );

    const result = await loadStatsData('today');

    // 330, not the record's 1550 and not 1880.
    // 330 になる。レコードの 1550 でも、両者を足した 1880 でもない。
    expect(reportTokens(result.report)).toBe(330);
    expect(result.report.totalRequests).toBe(2);
    expect(result.report.totalLatencyMs).toBe(400);
    expect(result.efficiency.avgLatencyMs).toBe(200);
    // Session-granular fields the ledger cannot supply stay on the records.
    // 台帳では提供できないセッション単位の項目は、レコードの値のまま残る。
    expect(result.report.sessionCount).toBe(1);
    expect(result.report.tools.totalCalls).toBe(5);
    expect(result.report.files.linesAdded).toBe(20);
    expect(result.report.projects[0]!.totalTokens).toBe(1550);
  });

  // 【補足】台帳の日付ごとにトークンが振り分けられ、ヒートマップや日別トークンにも反映されることを確認。
  it('attributes tokens to the day each response happened', async () => {
    const now = Date.now();
    const yesterday = now - DAY;
    mockedLoadUsageHistory.mockResolvedValue([makeRecord({ timestamp: now })]);
    vi.mocked(loadLedgerOrEmpty).mockResolvedValue(
      new Map([
        [dayKey(yesterday), ledgerDay({ requests: 4, inputTokens: 1000 })],
        [dayKey(now), ledgerDay({ requests: 2, inputTokens: 330 })],
      ]),
    );

    const today = await loadStatsData('today');
    expect(reportTokens(today.report)).toBe(330);

    const week = await loadStatsData('week');
    expect(reportTokens(week.report)).toBe(1330);
    expect(week.heatmap[dayKey(yesterday)]).toBe(1000);
    expect(week.heatmap[dayKey(now)]).toBe(330);
    expect(
      week.tokensPerDay.find((p) => p.date === dayKey(yesterday))?.tokens,
    ).toBe(1000);
  });

  // 【補足】同じセッションの「過去の実行（昨日・100,000）」と「現在の実行（今日・1）」は runScoped（実行単位）なので
  // 重ならない期間として足し合わせられる。'today' では今日の 1 だけ、'week' では両方（100,001）で、セッション数は 1。
  it('keeps only this run in a live current record and disjoint prior runs', async () => {
    const now = Date.now();
    const old = now - DAY;
    const prior = makeRecord({
      sessionId: 'session-same',
      timestamp: old,
      startTime: old - 60_000,
      durationMs: 60_000,
      runScoped: true,
      models: {
        'qwen-max': {
          requests: 1,
          inputTokens: 100_000,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 100_000,
        },
      },
      skills: {
        totalCalls: 3,
        totalSuccess: 3,
        totalFail: 0,
        byName: { review: { count: 3, success: 3, fail: 0 } },
      },
    });
    mockedLoadUsageHistory.mockResolvedValue([prior]);
    vi.mocked(loadLedgerOrEmpty).mockResolvedValue(new Map());
    const current = makeRecord({
      sessionId: 'session-same',
      timestamp: now,
      startTime: now - 1000,
      durationMs: 0,
      totalLatencyMs: 0,
      runScoped: true,
      models: {
        'qwen-max': {
          requests: 1,
          inputTokens: 1,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 1,
        },
      },
      tools: { totalCalls: 1, totalSuccess: 1, totalFail: 0, byName: {} },
      files: { linesAdded: 0, linesRemoved: 0 },
    });

    const today = await loadStatsData('today', current);
    expect(reportTokens(today.report)).toBe(1);
    expect(today.report.sessionCount).toBe(1);
    expect(today.report.skills.totalCalls).toBe(0);

    const week = await loadStatsData('week', current);
    expect(reportTokens(week.report)).toBe(100_001);
    expect(week.report.sessionCount).toBe(1);
    expect(week.report.skills.totalCalls).toBe(3);
    expect(week.heatmap[dayKey(old)]).toBe(100_000);
    expect(week.heatmap[dayKey(now)]).toBe(1);
  });

  // 【補足】実行中セッションを履歴に合流させる際、重複排除（dedupBySessionId）は同じセッション ID のグループ（2 件）にだけ
  // 適用し、他の 20 セッションは処理しないことを確認（効率のため）。合計 = 100 + 7 + 1550 × 20 = 31,107。
  it('merges only the current session group', async () => {
    vi.mocked(loadLedgerOrEmpty).mockResolvedValue(new Map());
    const now = Date.now();
    const old = makeRecord({
      sessionId: 'current',
      timestamp: now - DAY,
      runScoped: true,
      models: {
        'qwen-max': {
          requests: 1,
          inputTokens: 100,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 100,
        },
      },
    });
    const otherSessions = Array.from({ length: 20 }, (_, index) =>
      makeRecord({ sessionId: `other-${index}`, timestamp: now - DAY }),
    );
    mockedLoadUsageHistory.mockResolvedValue([old, ...otherSessions]);
    const live = makeRecord({
      sessionId: 'current',
      timestamp: now,
      runScoped: true,
      models: {
        'qwen-max': {
          requests: 1,
          inputTokens: 7,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 7,
        },
      },
    });

    const result = await loadStatsData('all', live);

    expect(vi.mocked(dedupBySessionId).mock.calls).toHaveLength(1);
    expect(vi.mocked(dedupBySessionId).mock.calls[0]![0]).toHaveLength(2);
    expect(reportTokens(result.report)).toBe(31_107);
  });

  // 【補足】'week' では前期間の分まで遡って台帳を読む（14 日前から）こと、完了日どうしの比較で差が 0% になることを確認。
  it('compares the delta against a ledger-backed previous window', async () => {
    const now = new Date();
    const todayStart = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
    ).getTime();
    const todayTs = Math.max(todayStart, now.getTime() - 1000);
    const yesterdayTs = todayStart - 12 * 60 * 60 * 1000;
    mockedLoadUsageHistory.mockResolvedValue([
      makeRecord({ sessionId: 't', timestamp: todayTs }),
      makeRecord({ sessionId: 'y', timestamp: yesterdayTs }),
    ]);
    const ledger: TokenUsageDailyByModel = new Map();
    for (let i = 0; i <= 14; i++) {
      const day = new Date();
      day.setDate(day.getDate() - i);
      ledger.set(
        dayKey(day.getTime()),
        ledgerDay({ requests: 2, inputTokens: 100 }),
      );
    }
    vi.mocked(loadLedgerOrEmpty).mockImplementation(
      async (since) => new Map([...ledger].filter(([day]) => day >= since)),
    );

    const result = await loadStatsData('week');

    // Both completed seven-day windows contain equal token totals;
    // today's partial amount belongs to the display, not the delta.
    // 完了した 7 日間の 2 つの期間はトークン合計が等しい。今日の途中の分は表示用であり、delta には含めない。
    expect(result.delta?.tokens).toBeCloseTo(0);
    expect(vi.mocked(loadLedgerOrEmpty)).toHaveBeenCalledWith(
      dayKey(new Date().setDate(new Date().getDate() - 14)),
      expect.any(Map),
    );
  });

  // 【補足】台帳導入前など台帳が無い古い日（40 日前）は、レコード由来のトークン（1550）を使う。
  it('keeps record tokens for days the ledger does not cover', async () => {
    const now = Date.now();
    const old = now - 40 * DAY;
    mockedLoadUsageHistory.mockResolvedValue([
      makeRecord({ sessionId: 'old', timestamp: old }),
    ]);
    vi.mocked(loadLedgerOrEmpty).mockResolvedValue(
      new Map([[dayKey(now), ledgerDay({ requests: 1, inputTokens: 70 })]]),
    );

    const result = await loadStatsData('all');

    // The uncovered day keeps its record-derived tokens in the heatmap.
    // 台帳がカバーしない日は、ヒートマップでもレコード由来のトークン数を保つ。
    expect(result.heatmap[dayKey(old)]).toBe(1550);
    expect(result.heatmap[dayKey(now)]).toBe(70);
    expect(reportTokens(result.report)).toBe(1620);
  });

  // 【補足】同時に 2 回呼ばれても台帳の読み込みは 1 回にまとめる（進行中の Promise を共有）が、
  // 読み込み完了後に再度開いたときは改めて読み込む（古い値を使い回さない）ことを確認。
  // release は外から resolve するための関数で、`let release!:` の `!` は「後で必ず代入される」と型検査に伝える明確代入アサーション。
  it('coalesces concurrent reads but reloads on the next open', async () => {
    mockedLoadUsageHistory.mockResolvedValue([
      makeRecord({ timestamp: Date.now() }),
    ]);
    let release!: (table: TokenUsageDailyByModel) => void;
    const pending = new Promise<TokenUsageDailyByModel>((resolve) => {
      release = resolve;
    });
    vi.mocked(loadLedgerOrEmpty).mockReturnValue(pending);

    const first = loadStatsData('all');
    const second = loadStatsData('all');
    await vi.waitFor(() => {
      expect(vi.mocked(loadLedgerOrEmpty)).toHaveBeenCalledTimes(1);
    });
    release(new Map());
    await Promise.all([first, second]);

    await loadStatsData('all');
    expect(vi.mocked(loadLedgerOrEmpty)).toHaveBeenCalledTimes(2);
  });

  // 【補足】ダイアログを開き直したとき、その間に追加されたトークンが（TTL による期限切れを待たずに）すぐ反映されることを、
  // 本物の台帳ローダーと一時ディレクトリの台帳ファイルで確認。requestExecutionIds で台帳行とレコードを正確に結び付ける。
  it('sees tokens added between opens without waiting for a TTL', async () => {
    // Exact replacement needs the real per-response evidence, not just totals.
    // 正確な置き換えには、合計値だけでなく応答ごとの実際の証跡（台帳の各行）が必要。
    const fixtureHome = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-stats-refresh-'),
    );
    const previousHome = process.env['QWEN_HOME'];
    const previousRuntime = process.env['QWEN_RUNTIME_DIR'];
    process.env['QWEN_HOME'] = fixtureHome;
    process.env['QWEN_RUNTIME_DIR'] = fixtureHome;
    try {
      const dashboard = await vi.importActual<
        typeof import('@qwen-code/qwen-code-core/services/usage-dashboard-service.js')
      >('@qwen-code/qwen-code-core/services/usage-dashboard-service.js');
      const tokenUsage = await vi.importActual<
        typeof import('@qwen-code/qwen-code-core/services/tokenUsageService.js')
      >('@qwen-code/qwen-code-core/services/tokenUsageService.js');
      vi.mocked(loadLedgerOrEmpty).mockImplementation(
        dashboard.loadLedgerOrEmpty,
      );
      const now = Date.now();
      const localDate = dayKey(now);
      const responseRecord = (sessionId: string, ids: string[]) =>
        makeRecord({
          sessionId,
          timestamp: now,
          startTime: now - 1000,
          runScoped: true,
          requestExecutionIds: ids,
          successfulRequestExecutionIds: ids,
          totalLatencyMs: 0,
          models: {
            'qwen-max': {
              requests: ids.length,
              inputTokens: ids.length * 100,
              outputTokens: 0,
              cachedTokens: 0,
              thoughtsTokens: 0,
              totalTokens: ids.length * 100,
            },
          },
        });
      const writeLedger = (records: UsageSummaryRecord[]) => {
        const rows = records.flatMap((record) =>
          record.requestExecutionIds!.map((executionId) => ({
            schemaVersion: 1,
            id: `ledger-${executionId}`,
            timestamp: new Date(now).toISOString(),
            localDate,
            localMonth: localDate.slice(0, 7),
            sessionId: record.sessionId,
            model: 'qwen-max',
            authType: 'openai',
            source: 'main',
            executionId,
            inputTokens: 100,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 100,
            apiDurationMs: 0,
          })),
        );
        const file = tokenUsage.getTokenUsageFilePath(localDate.slice(0, 7));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(
          file,
          rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
        );
      };
      const firstLive = responseRecord('sess-1', ['current-request-1']);
      mockedLoadUsageHistory.mockResolvedValue([]);
      writeLedger([firstLive]);
      expect(
        reportTokens((await loadStatsData('today', firstLive)).report),
      ).toBe(100);

      const nextLive = responseRecord('sess-1', [
        'current-request-1',
        'current-request-2',
        'current-request-3',
      ]);
      // A response persisted before an unclean exit can exist without history.
      // 異常終了の前に台帳へ記録された応答は、履歴レコード無しで存在し得る。
      const older = responseRecord('ledger-only-session', [
        'ledger-only-request',
      ]);
      writeLedger([nextLive, older]);
      expect(
        reportTokens((await loadStatsData('today', nextLive)).report),
      ).toBe(400);
      expect(vi.mocked(loadLedgerOrEmpty)).toHaveBeenCalledTimes(2);
    } finally {
      if (previousHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousHome;
      if (previousRuntime === undefined) delete process.env['QWEN_RUNTIME_DIR'];
      else process.env['QWEN_RUNTIME_DIR'] = previousRuntime;
      fs.rmSync(fixtureHome, { recursive: true, force: true });
    }
  });

  // 【補足】2 か月前の台帳に 10,005 行（証跡の上限を超える量）があっても、今日の実行中セッションは正確に結び付けられる
  // （100 トークン・1 リクエスト）ことを確認。startTime が NaN / 0、models 欠落などの壊れたレコードが混ざっても
  // 例外にならないことも検証している。台帳は 1 回目に最古の日から、2 回目に昨日から読まれる。
  it('keeps active session exact coverage when older ledger history exceeds the evidence budget', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0));
    const fixtureHome = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-stats-budget-'),
    );
    const previousHome = process.env['QWEN_HOME'];
    const previousRuntime = process.env['QWEN_RUNTIME_DIR'];
    process.env['QWEN_HOME'] = fixtureHome;
    process.env['QWEN_RUNTIME_DIR'] = fixtureHome;
    try {
      const dashboard = await vi.importActual<
        typeof import('@qwen-code/qwen-code-core/services/usage-dashboard-service.js')
      >('@qwen-code/qwen-code-core/services/usage-dashboard-service.js');
      const tokenUsage = await vi.importActual<
        typeof import('@qwen-code/qwen-code-core/services/tokenUsageService.js')
      >('@qwen-code/qwen-code-core/services/tokenUsageService.js');
      vi.mocked(loadLedgerOrEmpty).mockImplementation(
        dashboard.loadLedgerOrEmpty,
      );
      const now = Date.now();
      const today = dayKey(now);
      const oldDate = new Date(now);
      oldDate.setMonth(oldDate.getMonth() - 2);
      const oldDay = dayKey(oldDate.getTime());
      const oldFile = tokenUsage.getTokenUsageFilePath(oldDay.slice(0, 7));
      fs.mkdirSync(path.dirname(oldFile), { recursive: true });
      const oldLines: string[] = [];
      for (let i = 0; i < 10_005; i++) {
        oldLines.push(
          JSON.stringify({
            schemaVersion: 1,
            id: `old-${i}`,
            timestamp: oldDate.toISOString(),
            localDate: oldDay,
            localMonth: oldDay.slice(0, 7),
            sessionId: `old-sess-${i % 20}`,
            model: 'qwen-max',
            authType: 'openai',
            source: 'main',
            executionId: `old-exec-${i}`,
            inputTokens: 1,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 1,
            apiDurationMs: 0,
          }),
        );
      }
      fs.writeFileSync(oldFile, `${oldLines.join('\n')}\n`);

      const todayFile = tokenUsage.getTokenUsageFilePath(today.slice(0, 7));
      fs.mkdirSync(path.dirname(todayFile), { recursive: true });
      fs.writeFileSync(
        todayFile,
        `${JSON.stringify({
          schemaVersion: 1,
          id: 'today-1',
          timestamp: new Date(now).toISOString(),
          localDate: today,
          localMonth: today.slice(0, 7),
          sessionId: 'active-today',
          model: 'qwen-max',
          authType: 'openai',
          source: 'main',
          executionId: 'active-req-1',
          inputTokens: 100,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 100,
          apiDurationMs: 0,
        })}\n`,
      );

      mockedLoadUsageHistory.mockResolvedValue([
        makeRecord({
          sessionId: 'old-persisted',
          startTime: oldDate.getTime(),
          timestamp: oldDate.getTime() + 1000,
        }),
        makeRecord({
          sessionId: 'corrupt-start',
          startTime: NaN,
          timestamp: oldDate.getTime() + 2000,
        }),
        makeRecord({
          sessionId: 'zero-start',
          startTime: 0,
          timestamp: oldDate.getTime() + 3000,
        }),
        {
          ...makeRecord({
            sessionId: 'corrupt-missing-models',
            startTime: oldDate.getTime(),
            timestamp: oldDate.getTime() + 4000,
          }),
          models: undefined,
        } as unknown as UsageSummaryRecord,
      ]);
      const live = makeRecord({
        sessionId: 'active-today',
        startTime: now - 1000,
        timestamp: now,
        runScoped: true,
        requestExecutionIds: ['active-req-1'],
        successfulRequestExecutionIds: ['active-req-1'],
        totalLatencyMs: 0,
        models: {
          'qwen-max': {
            requests: 1,
            inputTokens: 100,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 100,
          },
        },
      });
      const result = await loadStatsData('today', live);
      expect(reportTokens(result.report)).toBe(100);
      expect(result.report.totalRequests).toBe(1);
      const yesterday = new Date(now);
      yesterday.setDate(yesterday.getDate() - 1);
      expect(vi.mocked(loadLedgerOrEmpty)).toHaveBeenNthCalledWith(
        1,
        oldDay,
        expect.any(Map),
      );
      expect(vi.mocked(loadLedgerOrEmpty)).toHaveBeenNthCalledWith(
        2,
        dayKey(yesterday.getTime()),
        expect.any(Map),
      );
      await expect(loadStatsData('week', live)).resolves.toBeDefined();
    } finally {
      vi.useRealTimers();
      if (previousHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousHome;
      if (previousRuntime === undefined) delete process.env['QWEN_RUNTIME_DIR'];
      else process.env['QWEN_RUNTIME_DIR'] = previousRuntime;
      fs.rmSync(fixtureHome, { recursive: true, force: true });
    }
  });

  // 【補足】models が欠けた壊れたレコードは delta 計算で無視され、台帳の値だけで比較される（200 vs 100 → +100%）。
  it('ignores in-window corrupt records missing models when computing ledger deltas', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0));
    try {
      const yesterday = new Date(2026, 5, 14, 12, 0, 0).getTime();
      const prevWeek = new Date(2026, 5, 6, 12, 0, 0).getTime();
      const corruptInCurrent = {
        ...makeRecord({
          sessionId: 'corrupt-current-week',
          startTime: yesterday - 1000,
          timestamp: yesterday,
        }),
        models: undefined,
      } as unknown as UsageSummaryRecord;
      const corruptInPrev = {
        ...makeRecord({
          sessionId: 'corrupt-prev-week',
          startTime: prevWeek - 1000,
          timestamp: prevWeek,
        }),
        models: undefined,
      } as unknown as UsageSummaryRecord;
      mockedLoadUsageHistory.mockResolvedValue([
        corruptInCurrent,
        corruptInPrev,
      ]);
      vi.mocked(loadLedgerOrEmpty).mockResolvedValueOnce(
        new Map([
          [dayKey(yesterday), ledgerDay({ requests: 2, inputTokens: 200 })],
          [dayKey(prevWeek), ledgerDay({ requests: 1, inputTokens: 100 })],
        ]),
      );
      const result = await loadStatsData('week');
      expect(reportTokens(result.report)).toBe(200);
      expect(result.delta?.tokens).toBe(100);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】'week' と 'month' で今期と前期が同じ長さになり、毎日一定の利用なら差が 0% になること、
  // 台帳を前期の開始日（week は 14 日前、month は 60 日前）から読むことを確認。$range はテスト名に値を埋め込む書式。
  it.each([
    { range: 'week' as const, days: 20 },
    { range: 'month' as const, days: 70 },
  ])('compares equal-length windows for $range', async ({ range, days }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 20, 12, 0, 0));
    try {
      const daily: TokenUsageDailyByModel = new Map();
      for (let i = 0; i < days; i++) {
        const day = new Date();
        day.setDate(day.getDate() - i);
        daily.set(
          dayKey(day.getTime()),
          ledgerDay({ requests: 1, inputTokens: 100 }),
        );
      }
      mockedLoadUsageHistory.mockResolvedValue([]);
      vi.mocked(loadLedgerOrEmpty).mockImplementation(
        async (since) => new Map([...daily].filter(([day]) => day >= since)),
      );

      const result = await loadStatsData(range);

      expect(result.delta?.tokens).toBeCloseTo(0);
      const previousStart = new Date();
      previousStart.setDate(
        previousStart.getDate() - (range === 'week' ? 14 : 60),
      );
      expect(vi.mocked(loadLedgerOrEmpty)).toHaveBeenCalledWith(
        dayKey(previousStart.getTime()),
        expect.any(Map),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】今日（0 時 30 分時点）に大量のトークンがあっても、未完了の日は delta の両側から除外され差は 0%。
  it('excludes an unfinished day from both sides of the delta', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 20, 0, 30, 0));
    try {
      const daily: TokenUsageDailyByModel = new Map();
      for (let i = 0; i < 30; i++) {
        const day = new Date();
        day.setDate(day.getDate() - i);
        daily.set(
          dayKey(day.getTime()),
          ledgerDay({ requests: 1, inputTokens: 100 }),
        );
      }
      // A large partial day must not contaminate a stable completed-day delta.
      // 途中の日の大きな値が、完了日に基づく安定した delta を汚染してはならない。
      daily.set(
        dayKey(Date.now()),
        ledgerDay({ requests: 13, inputTokens: 10_000 }),
      );
      mockedLoadUsageHistory.mockResolvedValue([]);
      vi.mocked(loadLedgerOrEmpty).mockResolvedValue(daily);

      const result = await loadStatsData('week');

      expect(result.delta?.tokens).toBeCloseTo(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】夏時間（DST）の切り替え日（米国東部の 3 月・11 月）付近でも、1 日を 24 時間と決め打ちせずに
  // 暦日で数えるので、毎日一定の利用なら差が 0% になることを確認。process.env.TZ でタイムゾーンを切り替えている。
  // new Date(year, month, ...) の month は 0 始まり（2 = 3 月、10 = 11 月）である点に注意（Java の Calendar と同じ）。
  it.each([
    [2026, 2, 12, 0, 30],
    [2026, 10, 5, 23, 30],
  ] as const)(
    'keeps flat daily usage neutral across DST at %s-%s-%sT%s:%s',
    async (year, month, day, hour, minute) => {
      const originalTimezone = process.env['TZ'];
      process.env['TZ'] = 'America/New_York';
      vi.useFakeTimers();
      vi.setSystemTime(new Date(year, month, day, hour, minute));
      try {
        const daily: TokenUsageDailyByModel = new Map();
        for (let i = 0; i < 90; i++) {
          const date = new Date();
          date.setDate(date.getDate() - i);
          daily.set(
            dayKey(date.getTime()),
            ledgerDay({ requests: 1, inputTokens: 100 }),
          );
        }
        mockedLoadUsageHistory.mockResolvedValue([]);
        vi.mocked(loadLedgerOrEmpty).mockResolvedValue(daily);

        const result = await loadStatsData('week');

        expect(result.delta?.tokens).toBeCloseTo(0);
      } finally {
        vi.useRealTimers();
        if (originalTimezone === undefined) delete process.env['TZ'];
        else process.env['TZ'] = originalTimezone;
      }
    },
  );

  // 【補足】期間の境界日（7 日前の 0:30）のレコードも、トークンだけでなくセッション数・時間・ツール・ファイルの全項目が含まれる。
  it('counts every session-granular field on the whole boundary day', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 20, 12, 0, 0));
    try {
      const boundary = new Date();
      boundary.setDate(boundary.getDate() - 7);
      boundary.setHours(0, 30, 0, 0);
      const record = makeRecord({
        timestamp: boundary.getTime(),
        startTime: boundary.getTime() - 60_000,
        durationMs: 60_000,
      });
      mockedLoadUsageHistory.mockResolvedValue([record]);
      vi.mocked(loadLedgerOrEmpty).mockResolvedValue(
        new Map([
          [
            dayKey(boundary.getTime()),
            ledgerDay({ requests: 1, inputTokens: 17_000_000 }),
          ],
        ]),
      );

      const result = await loadStatsData('week');

      expect(reportTokens(result.report)).toBe(17_000_000);
      expect(result.report.sessionCount).toBe(1);
      expect(result.report.totalDurationMs).toBe(60_000);
      expect(result.report.tools.totalCalls).toBe(5);
      expect(result.report.files.linesAdded).toBe(20);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】セッション数・時間の delta も完了日だけで比べる（前期 1 件 30 秒 vs 今期 1 件 60 秒 → セッション 0%・時間 +100%）。
  // 一方、画面のタイル表示には今日の未完了分も含む（2 セッション・102 秒）。
  it('compares sessions and duration only over completed local days', async () => {
    const now = Date.now();
    mockedLoadUsageHistory.mockResolvedValue([
      makeRecord({
        sessionId: 'previous',
        timestamp: now - 14 * DAY,
        durationMs: 30_000,
      }),
      makeRecord({
        sessionId: 'completed',
        timestamp: now - DAY,
        durationMs: 60_000,
      }),
      makeRecord({
        sessionId: 'unfinished',
        timestamp: now,
        durationMs: 42_000,
      }),
    ]);
    vi.mocked(loadLedgerOrEmpty).mockResolvedValue(new Map());

    const result = await loadStatsData('week');

    expect(result.delta?.sessions).toBeCloseTo(0);
    expect(result.delta?.duration).toBeCloseTo(100);
    // Whole-week tiles include today's unfinished session, but the delta does not.
    // 週全体のタイルには今日の未完了セッションも含むが、delta には含めない。
    expect(result.report.sessionCount).toBe(2);
    expect(result.report.totalDurationMs).toBe(102_000);
  });

  // 【補足】片方の期間に台帳が無ければ、両期間ともレコード基準で比べる（基準を混ぜない）。
  it('uses one record basis when a completed side lacks ledger coverage', async () => {
    const now = Date.now();
    mockedLoadUsageHistory.mockResolvedValue([
      makeRecord({
        sessionId: 'previous',
        timestamp: now - 14 * DAY,
        durationMs: 30_000,
        models: {
          'qwen-max': {
            requests: 1,
            inputTokens: 500,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 500,
          },
        },
      }),
      makeRecord({ sessionId: 'today', timestamp: now }),
    ]);
    const currentDays: TokenUsageDailyByModel = new Map();
    for (let i = 0; i < 8; i++) {
      const day = new Date();
      day.setDate(day.getDate() - i);
      currentDays.set(
        dayKey(day.getTime()),
        ledgerDay({ requests: 1, inputTokens: 100 }),
      );
    }
    vi.mocked(loadLedgerOrEmpty).mockResolvedValue(currentDays);

    const result = await loadStatsData('week');

    // The ledger has 700 current tokens, but the records-only prior sum is
    // zero and its token total is 500. An unfair ledger-vs-record delta
    // would report growth instead of this same-basis -100%.
    // 台帳には今期 700 トークンあるが、レコードのみで見た今期の合計は 0、前期のトークン合計は 500。
    // 台帳 vs レコードという不公平な比較だと増加と報告されてしまうが、同一基準なら -100% になる。
    expect(result.delta?.tokens).toBeCloseTo(-100);
    expect(result.delta?.sessions).toBeCloseTo(-100);
    expect(result.delta?.duration).toBeCloseTo(-100);
  });

  // 【補足】前期の台帳が完全でも、今期に台帳の無いトークン付きレコードがあれば、両側をレコード基準で比べる。
  it('uses records on both delta sides when current coverage is incomplete', async () => {
    const now = Date.now();
    mockedLoadUsageHistory.mockResolvedValue([
      makeRecord({
        sessionId: 'previous',
        timestamp: now - 14 * DAY,
        durationMs: 30_000,
        models: {
          'qwen-max': {
            requests: 1,
            inputTokens: 500,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 500,
          },
        },
      }),
      makeRecord({
        sessionId: 'current-uncovered',
        timestamp: now - 2 * DAY,
        durationMs: 30_000,
        models: {
          'qwen-max': {
            requests: 1,
            inputTokens: 300,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 300,
          },
        },
      }),
      makeRecord({ sessionId: 'today', timestamp: now }),
    ]);
    const ledger: TokenUsageDailyByModel = new Map();
    for (let i = 8; i <= 14; i++) {
      const day = new Date();
      day.setDate(day.getDate() - i);
      ledger.set(
        dayKey(day.getTime()),
        ledgerDay({ requests: 1, inputTokens: 500 }),
      );
    }
    const yesterday = new Date(now - DAY);
    ledger.set(
      dayKey(yesterday.getTime()),
      ledgerDay({ requests: 1, inputTokens: 1000 }),
    );
    vi.mocked(loadLedgerOrEmpty).mockResolvedValue(ledger);

    const result = await loadStatsData('week');

    // The current model-bearing record makes sparse coverage insufficient,
    // even though the previous ledger is complete. Compare 300 with 500 on
    // the record basis, not 1000 with 3500 on a mixed token basis.
    // 今期にトークンを持つレコードがあるため、まばらな台帳カバーでは不十分と判断する（前期の台帳が完全でも）。
    // レコード基準で 300 と 500 を比べ（-40%）、混在した基準で 1000 と 3500 を比べることはしない。
    expect(result.delta?.tokens).toBeCloseTo(-40);
    expect(result.delta?.sessions).toBeCloseTo(0);
    expect(result.delta?.duration).toBeCloseTo(0);
  });

  // 【補足】レコードが無く台帳だけがまばらにある場合でも、台帳基準で delta を出せる（200 vs 100 → +100%）。
  it('computes a delta across sparse ledger-only completed windows', async () => {
    mockedLoadUsageHistory.mockResolvedValue([]);
    const now = Date.now();
    const ledger: TokenUsageDailyByModel = new Map([
      [dayKey(now - 2 * DAY), ledgerDay({ requests: 1, inputTokens: 200 })],
      [dayKey(now - 10 * DAY), ledgerDay({ requests: 1, inputTokens: 100 })],
    ]);
    vi.mocked(loadLedgerOrEmpty).mockResolvedValue(ledger);

    const result = await loadStatsData('week');

    expect(result.delta?.tokens).toBeCloseTo(100);
    expect(reportTokens(result.report)).toBe(200);
  });

  // 【補足】スキル呼び出しだけでトークン使用が無い日は、スキル統計には数えるが連続利用日数（streak）には数えない。
  it('keeps skill activity without creating a token streak', async () => {
    vi.mocked(loadLedgerOrEmpty).mockResolvedValue(new Map());
    mockedLoadUsageHistory.mockResolvedValue([]);
    const current = makeRecord({
      sessionId: 'skills-only',
      timestamp: Date.now(),
      runScoped: true,
      models: {},
      skills: {
        totalCalls: 1,
        totalSuccess: 1,
        totalFail: 0,
        byName: { review: { count: 1, success: 1, fail: 0 } },
      },
    });

    const result = await loadStatsData('today', current);

    expect(result.report.skills?.totalCalls).toBe(1);
    expect(result.currentStreak).toBe(0);
    expect(result.longestStreak).toBe(0);
  });

  // 【補足】今期と前期の期間が重ならない（同じ日を両方に数えない）ことを確認。
  it('keeps the previous window disjoint from the current one', async () => {
    const now = Date.now();
    mockedLoadUsageHistory.mockResolvedValue([makeRecord({ timestamp: now })]);
    const ledger: TokenUsageDailyByModel = new Map();
    for (let i = 0; i < 8; i++) {
      const day = new Date();
      day.setDate(day.getDate() - i);
      ledger.set(
        dayKey(day.getTime()),
        ledgerDay({
          requests: i === 0 ? 2 : 4,
          inputTokens: i === 0 ? 330 : 1000,
        }),
      );
    }
    for (let i = 8; i <= 14; i++) {
      const day = new Date();
      day.setDate(day.getDate() - i);
      ledger.set(
        dayKey(day.getTime()),
        ledgerDay({ requests: 2, inputTokens: 500 }),
      );
    }
    vi.mocked(loadLedgerOrEmpty).mockResolvedValue(ledger);

    const result = await loadStatsData('week');

    // Displayed current tokens stay 7330 for seven completed days plus today.
    // The delta compares 7000 completed tokens against 3500 previously,
    // never including today's partial 330.
    // 表示される今期トークンは完了 7 日分＋今日で 7330 のまま。
    // delta は完了分 7000 と前期 3500 を比べ、今日の途中分 330 は決して含めない。
    expect(reportTokens(result.report)).toBe(7330);
    expect(result.delta?.tokens).toBeCloseTo(100);
  });

  // 【補足】前期間にレコードが無く台帳だけがある場合でも delta を算出できる（null にしない）ことを確認。
  it('builds the delta when only the ledger covers the previous window', async () => {
    const now = new Date();
    const todayStart = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
    ).getTime();
    const todayTs = Math.max(todayStart, now.getTime() - 1000);
    // A run killed before exit writes no record, so the previous window exists
    // only in the ledger.
    // 終了前に強制終了された実行はレコードを書かないので、前期間は台帳にしか存在しない。
    mockedLoadUsageHistory.mockResolvedValue([
      makeRecord({ sessionId: 't', timestamp: todayTs }),
    ]);
    const ledger: TokenUsageDailyByModel = new Map();
    for (let i = 0; i <= 14; i++) {
      const day = new Date();
      day.setDate(day.getDate() - i);
      ledger.set(
        dayKey(day.getTime()),
        ledgerDay({ requests: 2, inputTokens: 100 }),
      );
    }
    vi.mocked(loadLedgerOrEmpty).mockImplementation(
      async (since) => new Map([...ledger].filter(([day]) => day >= since)),
    );

    const result = await loadStatsData('week');

    expect(result.delta).not.toBeNull();
    expect(result.delta?.tokens).toBeCloseTo(0);
  });

  // 【補足】履歴レコードの無い「台帳だけのセッション」もセッション数に数え、レコードと台帳の両方にあるセッションは
  // 和集合で重複排除することを、本物の台帳ローダーと一時ファイルで確認（今期 4・前期 2 → +100%）。
  it('counts distinct ledger-only active sessions in report.sessionCount and delta.sessions', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-census-'));
    const prevQwenHome = process.env['QWEN_HOME'];
    const prevRuntime = process.env['QWEN_RUNTIME_DIR'];
    process.env['QWEN_HOME'] = tmpDir;
    process.env['QWEN_RUNTIME_DIR'] = tmpDir;
    try {
      const actualDashboard = await vi.importActual<
        typeof import('@qwen-code/qwen-code-core/services/usage-dashboard-service.js')
      >('@qwen-code/qwen-code-core/services/usage-dashboard-service.js');
      vi.mocked(loadLedgerOrEmpty).mockImplementation(
        actualDashboard.loadLedgerOrEmpty,
      );

      const now = new Date();
      const shiftDay = (offsetDays: number) => {
        const d = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate() + offsetDays,
          12,
        );
        return {
          ts: d.getTime(),
          iso: d.toISOString(),
          localDate: dayKey(d.getTime()),
          localMonth: dayKey(d.getTime()).slice(0, 7),
        };
      };

      const usageDir = path.join(tmpDir, 'usage');
      fs.mkdirSync(usageDir, { recursive: true });
      const rowsByMonth = new Map<string, string[]>();
      const pushRow = (
        offsetDays: number,
        sessionId: string,
        executionId: string,
      ) => {
        const d = shiftDay(offsetDays);
        const list = rowsByMonth.get(d.localMonth) ?? [];
        list.push(
          JSON.stringify({
            schemaVersion: 1,
            id: executionId,
            executionId,
            timestamp: d.iso,
            localDate: d.localDate,
            localMonth: d.localMonth,
            sessionId,
            model: 'qwen-max',
            authType: 'openai',
            source: 'main',
            inputTokens: 80,
            outputTokens: 20,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 100,
            apiDurationMs: 10,
          }),
        );
        rowsByMonth.set(d.localMonth, list);
      };

      // Previous completed 6-day window (for 'week' = 6 completed days + today):
      // 2 distinct ledger-only sessions (no usage_record.jsonl entries at all).
      // 前期の完了 6 日間（'week' = 完了 6 日 + 今日）: 台帳だけのセッションが 2 つ（usage_record.jsonl には一切無い）。
      pushRow(-8, 'prev-sess-1', 'e-prev-1');
      pushRow(-9, 'prev-sess-2', 'e-prev-2');
      // Current completed 6-day window: 4 distinct sessions (one also has 2
      // persisted runs to verify union deduplication).
      // 今期の完了 6 日間: 異なるセッションが 4 つ（うち 1 つは永続化された実行を 2 件持ち、和集合での重複排除を検証する）。
      pushRow(-1, 'cur-sess-1', 'e-cur-1');
      pushRow(-1, 'cur-sess-2', 'e-cur-2');
      pushRow(-2, 'cur-sess-3', 'e-cur-3');
      pushRow(-3, 'cur-sess-4', 'e-cur-4');

      for (const [month, lines] of rowsByMonth) {
        fs.writeFileSync(
          path.join(usageDir, `token-usage-${month}.jsonl`),
          lines.join('\n') + '\n',
        );
      }

      const d1 = shiftDay(-1).ts;
      mockedLoadUsageHistory.mockResolvedValue([
        makeRecord({
          sessionId: 'cur-sess-1',
          timestamp: d1,
          startTime: d1 - 1000,
          runScoped: true,
        }),
        makeRecord({
          sessionId: 'cur-sess-1',
          timestamp: d1 + 1000,
          startTime: d1 + 500,
          runScoped: true,
        }),
      ]);

      const result = await loadStatsData('week');
      expect(result.report.sessionCount).toBe(4);
      expect(result.delta?.sessions).toBeCloseTo(100);
    } finally {
      if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = prevQwenHome;
      if (prevRuntime === undefined) delete process.env['QWEN_RUNTIME_DIR'];
      else process.env['QWEN_RUNTIME_DIR'] = prevRuntime;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】同じセッションを何度も再開（resume）して実行レコードが 3 件あっても、全体・プロジェクト別ともセッション数は 1。
  it('counts distinct sessions per project to match report.sessionCount when a session resumes multiple times', async () => {
    vi.mocked(loadLedgerOrEmpty).mockResolvedValue(new Map());
    const now = Date.now();
    mockedLoadUsageHistory.mockResolvedValue([
      makeRecord({
        sessionId: 'same-proj-session',
        project: '/workspace/demo',
        timestamp: now - 3_000,
        startTime: now - 3_500,
        runScoped: true,
      }),
      makeRecord({
        sessionId: 'same-proj-session',
        project: '/workspace/demo',
        timestamp: now - 2_000,
        startTime: now - 2_500,
        runScoped: true,
      }),
      makeRecord({
        sessionId: 'same-proj-session',
        project: '/workspace/demo',
        timestamp: now - 1_000,
        startTime: now - 1_500,
        runScoped: true,
      }),
    ]);

    const result = await loadStatsData('today');
    expect(result.report.sessionCount).toBe(1);
    expect(result.report.projects).toHaveLength(1);
    expect(result.report.projects[0]?.path).toBe('/workspace/demo');
    expect(result.report.projects[0]?.sessionCount).toBe(1);
  });

  // 【補足】時計のずれ等で未来の日時を持つレコードはセッション数・リクエスト数・プロジェクト一覧から除外される。
  it('excludes future-dated run records from report.sessionCount and per-project session counts', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-27T10:00:00.000Z'));
      vi.mocked(loadLedgerOrEmpty).mockResolvedValue(new Map());
      const now = Date.now();
      mockedLoadUsageHistory.mockResolvedValue([
        makeRecord({
          sessionId: 'future-dated-session',
          project: '/workspace/future',
          startTime: now + 30_000,
          timestamp: now + 60_000,
          models: {},
          runScoped: true,
        }),
      ]);

      const result = await loadStatsData('today');
      expect(result.report.sessionCount).toBe(0);
      expect(result.report.totalRequests).toBe(0);
      expect(result.report.projects).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
