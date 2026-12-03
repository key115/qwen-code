/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /stats 系の表示のうち「スキル（skill）の呼び出し統計」を出す
// SkillStatsDisplay（packages/cli/src/ui/components/SkillStatsDisplay.tsx）のテスト。
// 呼び出しが 0 件なら空状態のメッセージ、呼び出しがあればスキルごとの回数と成功率を表示することを検証する。
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import { SkillStatsDisplay } from './SkillStatsDisplay.js';
import * as SessionContext from '../contexts/SessionContext.js';
import type { SessionMetrics } from '../contexts/SessionContext.js';

// 【補足】useSessionStats フックだけをモックに差し替える部分モック。importOriginal で本物の
// モジュールを読み込み、他のエクスポートはそのまま残す。これで任意の統計値を注入できる。
vi.mock('../contexts/SessionContext.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionContext>();
  return {
    ...actual,
    useSessionStats: vi.fn(),
  };
});

const useSessionStatsMock = vi.mocked(SessionContext.useSessionStats);

// 【補足】useSessionStats が指定の統計値を返すよう設定してから描画するヘルパー。
// 戻り値の関数群（startNewPrompt 等）はこのテストでは使わないので空のモックで埋めている。
function renderWithMockedStats(metrics: SessionMetrics) {
  useSessionStatsMock.mockReturnValue({
    stats: {
      sessionId: 'session-1',
      sessionStartTime: new Date(),
      metrics,
      lastPromptTokenCount: 0,
      promptCount: 5,
      userPromptCount: 5,
    },
    getPromptCount: () => 5,
    startNewPrompt: vi.fn(),
    recordUserPrompt: vi.fn(),
    seedPromptCount: vi.fn(),
    startNewSession: vi.fn(),
  });

  return render(<SkillStatsDisplay />);
}

// 【補足】スキル統計だけを差し替え、モデル・ツール・ファイル統計はすべて 0 の SessionMetrics を作る。
// SessionMetrics['skills'] は「SessionMetrics 型の skills プロパティの型」を取り出す
// インデックスアクセス型（Java にはない TypeScript の型演算）。
function createMetrics(skills: SessionMetrics['skills']): SessionMetrics {
  return {
    models: {},
    tools: {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      totalDurationMs: 0,
      totalDecisions: {
        accept: 0,
        reject: 0,
        modify: 0,
        auto_accept: 0,
      },
      byName: {},
    },
    files: {
      totalLinesAdded: 0,
      totalLinesRemoved: 0,
    },
    skills,
  };
}

describe('<SkillStatsDisplay />', () => {
  // 【補足】スキルが一度も呼ばれていない場合に空状態のメッセージが出ることを検証する。
  it('renders an empty state when no skills have been called', () => {
    const { lastFrame } = renderWithMockedStats(
      createMetrics({
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        byName: {},
      }),
    );

    expect(lastFrame()).toContain(
      'No skill calls have been made in this session.',
    );
  });

  // 【補足】スキルごとの行が表示され、成功率が review = 1/2 = 50.0%、testing = 1/1 = 100.0% と
  // 小数 1 桁で計算・表示されることを検証する。
  it('renders per-skill call counts and outcomes', () => {
    const { lastFrame } = renderWithMockedStats(
      createMetrics({
        totalCalls: 3,
        totalSuccess: 2,
        totalFail: 1,
        byName: {
          review: { count: 2, success: 1, fail: 1 },
          testing: { count: 1, success: 1, fail: 0 },
        },
      }),
    );

    const output = lastFrame();
    expect(output).toContain('Skill Stats For Nerds');
    expect(output).toContain('review');
    expect(output).toContain('testing');
    expect(output).toContain('50.0%');
    expect(output).toContain('100.0%');
  });
});
