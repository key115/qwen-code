/** @vitest-environment jsdom */
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /stats ダイアログ StatsDialog（packages/cli/src/ui/components/StatsDialog.tsx）
// のテスト。主に次の 2 点を検証する:
// 1. buildCurrentSessionRecord: 実行中の「今回の実行（run）」の統計を、過去の履歴と合算できる
//    記録形式に変換する関数。セッション再開（resume）時に再生（replay）された過去の履歴を、
//    今回の実行分として二重計上しないこと。
// 2. StatsDialog のデータ読み込み: 表示用のセッション統計（再開時は過去分を含む）ではなく、
//    uiTelemetryService のライブ統計と実行開始時刻を loadStatsData に渡すこと。
// 先頭の `@vitest-environment jsdom` は、このファイルだけブラウザ風の DOM 環境で実行する指定
// （renderHook を使うため）。
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import type React from 'react';
import type { SessionMetrics } from '@qwen-code/qwen-code-core';
import type { useSessionStats } from '../contexts/SessionContext.js';

// 【補足】vi.hoisted() はモック関数を vi.mock() より先に作るための仕組み。vi.mock() はファイル先頭へ
// 巻き上げ（hoist）られて import より前に実行されるため、通常の const では参照できない。
const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  getLiveMetrics: vi.fn(),
  getRunStartTime: vi.fn(),
  stats: {} as ReturnType<typeof useSessionStats>,
}));

// 【補足】ライブ統計（getLiveMetrics）と今回の実行の開始時刻（getRunStartTime）を返す
// テレメトリサービスをモックする。
vi.mock('@qwen-code/qwen-code-core/telemetry/uiTelemetry.js', () => ({
  uiTelemetryService: {
    getLiveMetrics: mocks.getLiveMetrics,
    getRunStartTime: mocks.getRunStartTime,
  },
  getRequestExecutionIds: () => undefined,
  getSuccessfulRequestExecutionIds: () => undefined,
}));
// 【補足】統計データの読み込み（ディスク上の履歴集計）をモックし、呼び出し引数を検証できるようにする。
vi.mock('../utils/statsDataService.js', () => ({
  loadStatsData: mocks.load,
}));
vi.mock('../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));
// 【補足】Ink の Box / Text を子要素をそのまま返すだけの関数に置き換え、端末描画なしで
// コンポーネント関数を実行できるようにする。
vi.mock('ink', () => ({
  Box: ({ children }: React.PropsWithChildren) => children,
  Text: ({ children }: React.PropsWithChildren) => children,
}));
vi.mock('../contexts/SessionContext.js', () => ({
  useSessionStats: () => mocks.stats,
}));
vi.mock('../contexts/ConfigContext.js', () => ({
  useConfig: () => ({ getProjectRoot: () => '/project' }),
}));

// 【補足】モック定義の後で import する。vi.mock は巻き上げられるので順序上の必須ではないが、
// 「モック適用済みのモジュールを読む」意図を読み手に示している。
import { buildCurrentSessionRecord, StatsDialog } from './StatsDialog.js';

// 【補足】qwen-max モデルのリクエスト数とトークン数だけを指定した SessionMetrics を作るヘルパー。
// `as unknown as SessionMetrics` は型を強制変換する二段キャスト（テストに不要な項目を省くため）。
const metrics = (requests: number, tokens: number): SessionMetrics =>
  ({
    models: {
      'qwen-max': {
        api: { totalRequests: requests, totalErrors: 0, totalLatencyMs: 10 },
        bySource: {},
        tokens: {
          prompt: tokens,
          candidates: 0,
          total: tokens,
          cached: 0,
          thoughts: 0,
        },
      },
    },
    tools: {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      totalDurationMs: 0,
      byName: {},
    },
    files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
  }) as unknown as SessionMetrics;

describe('buildCurrentSessionRecord', () => {
  // 【補足】リクエスト 0 件・トークンだけあるメトリクスは、再開時に再生された過去の履歴に相当する。
  // 今回の実行での活動（run activity）ではないので、記録を作らず undefined を返すことを検証する。
  it('does not turn replayed history into a live run record', () => {
    expect(
      buildCurrentSessionRecord(
        'replay',
        new Date(1_000),
        '/project',
        metrics(0, 100_000),
      ),
    ).toBeUndefined();
  });

  // 【補足】モデルへのリクエストがなくスキル呼び出しだけがあった実行でも記録を作り（runScoped=true）、
  // 存在しないトークン数をでっち上げず 0 のままにすることを検証する。
  it('marks a skills-only run without inventing model tokens', () => {
    const live = metrics(0, 0);
    live.skills = {
      totalCalls: 1,
      totalSuccess: 1,
      totalFail: 0,
      byName: { review: { count: 1, success: 1, fail: 0 } },
    };

    const record = buildCurrentSessionRecord(
      'skills-only',
      new Date(1_000),
      '/project',
      live,
    );

    expect(record?.runScoped).toBe(true);
    expect(record?.skills?.totalCalls).toBe(1);
    expect(record?.models['qwen-max']?.totalTokens).toBe(0);
  });

  // 【補足】通常の実行中（live）の記録: runScoped=true、開始時刻は引数の値（セッション開始時刻とは
  // 独立）、トークン数はライブ統計の値、timestamp は開始時刻以降であることを検証する。
  it('marks the live run and its independent start time', () => {
    const start = new Date(1_000);
    const record = buildCurrentSessionRecord(
      'live',
      start,
      '/project',
      metrics(1, 7),
    );

    expect(record?.runScoped).toBe(true);
    expect(record?.startTime).toBe(1_000);
    expect(record?.models['qwen-max']?.totalTokens).toBe(7);
    expect(record?.timestamp).toBeGreaterThanOrEqual(start.getTime());
  });
});

describe('StatsDialog data loading', () => {
  // 【補足】再開されたセッション（sessionId 'resumed'）を想定した準備:
  // - 表示用 stats（useSessionStats）は再生済み履歴を含む 10 万トークン・開始時刻 1000
  // - ライブ統計は 1 リクエスト・7 トークン、実行開始時刻は 2000
  // - loadStatsData は解決しない Promise を返し、読み込み完了後の state 更新を起こさない
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.stats = {
      stats: {
        sessionId: 'resumed',
        sessionStartTime: new Date(1_000),
        lastPromptTokenCount: 0,
        promptCount: 1,
        userPromptCount: 1,
        metrics: metrics(0, 100_000),
      },
      startNewSession: vi.fn(),
      startNewPrompt: vi.fn(),
      recordUserPrompt: vi.fn(),
      getPromptCount: vi.fn(() => 1),
      seedPromptCount: vi.fn(),
    };
    mocks.getLiveMetrics.mockReturnValue(metrics(1, 7));
    mocks.getRunStartTime.mockReturnValue(new Date(2_000));
    mocks.load.mockImplementation(() => new Promise(() => {}));
  });

  // 【補足】loadStatsData に渡される「今回の実行の記録」が、表示用 stats（10 万トークン・時刻 1000）
  // ではなく、ライブ統計（7 トークン）と実行開始時刻（2000）から作られていることを検証する。
  // renderHook でコンポーネント関数をフックとして実行し、useEffect 内の読み込みを発火させている。
  it('loads the live run, not replayed display metrics or session time', async () => {
    const { unmount } = renderHook(() => StatsDialog({ onClose: () => {} }));
    try {
      await vi.waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(1));

      expect(mocks.load).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          runScoped: true,
          startTime: 2_000,
          models: {
            'qwen-max': expect.objectContaining({ totalTokens: 7 }),
          },
        }),
        'resumed',
        '/project',
      );
    } finally {
      unmount();
    }
  });
});
