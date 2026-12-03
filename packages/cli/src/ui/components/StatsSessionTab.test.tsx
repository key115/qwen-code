/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /stats ダイアログの「セッション」タブ（StatsSessionTab.tsx の SessionTab）のうち、
// 「Generation Metrics」（生成速度指標: TTFT と tok/s）セクションの表示を検証するテスト。
// SessionTab は useSessionStats()（../contexts/SessionContext.tsx）からセッション統計を読むので、
// ここではその Hook をモックして任意の metrics を流し込み、描画結果の文字列を確認する。
// 用語: TTFT（Time To First Token）= リクエスト送信から最初のトークンが届くまでの時間。
// tok/s = 1 秒あたりの出力トークン数（出力速度）。
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import type { SessionMetrics } from '../contexts/SessionContext.js';
import * as SessionContext from '../contexts/SessionContext.js';
import { SessionTab } from './StatsSessionTab.js';

// 【補足】SessionContext モジュールを部分モックする。importOriginal で本物を取り込み、
// useSessionStats だけを vi.fn() に差し替える（Java の Mockito.spy で 1 メソッドだけ stub するイメージ）。
// これで React Context の Provider を用意せずに、テストごとに統計値を自由に設定できる。
vi.mock('../contexts/SessionContext.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionContext>();
  return {
    ...actual,
    useSessionStats: vi.fn(),
  };
});

// 【補足】vi.mocked() は型だけをモック型に変換するヘルパー（実行時は同じ関数）。mockReturnValue などが型安全に使える。
const useSessionStatsMock = vi.mocked(SessionContext.useSessionStats);

// 【補足】全カウンタが 0 の SessionMetrics を毎回新しく作るファクトリ。各テストで generation だけ上書きして使う。
const baseMetrics = (): SessionMetrics => ({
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
});

// 【補足】指定した metrics を返すよう useSessionStats をモックし、SessionTab を描画して最終フレーム（画面文字列）を返す。
// ink-testing-library の render() は Ink（ターミナル向け React）のコンポーネントを仮想ターミナルに描画する。
function renderSessionTab(metrics: SessionMetrics) {
  useSessionStatsMock.mockReturnValue({
    stats: {
      sessionId: 'session-1',
      sessionStartTime: new Date(),
      metrics,
      lastPromptTokenCount: 0,
      promptCount: 1,
      userPromptCount: 1,
    },
    startNewSession: vi.fn(),
    getPromptCount: () => 1,
    startNewPrompt: vi.fn(),
    recordUserPrompt: vi.fn(),
    seedPromptCount: vi.fn(),
  });

  return render(<SessionTab />).lastFrame();
}

// 【補足】生成速度指標セクションの表示ルールを検証する describe。
describe('<SessionTab /> generation metrics', () => {
  // 【補足】直近リクエスト（last）の値と、セッション全体の加重平均の両方が表示されることを確認する。
  it('shows latest-request and weighted session timing', () => {
    const metrics = baseMetrics();
    metrics.generation = {
      timedRequests: 2,
      totalTtftMs: 800,
      totalGenerationDurationMs: 7000,
      totalThroughputOutputTokens: 300,
      totalTimedGenerationDurationMs: 7000,
      totalOutputSpeedTokens: 300,
      totalOutputSpeedDurationMs: 7800,
      last: {
        model: 'qwen3-coder',
        ttftMs: 342,
        generationDurationMs: 4210,
        outputTokens: 187,
      },
    };

    const output = renderSessionTab(metrics);

    expect(output).toContain('Generation Metrics');
    expect(output).toContain('qwen3-coder');
    expect(output).toContain('342ms');
    expect(output).toContain('4.2s');
    expect(output).toMatch(/Output \(incl\. Reasoning\):\s+187/);
    // 187 tokens over 342 ms + 4210 ms; 300 tokens over 800 ms + 7000 ms.
    // （訳）直近: 187 トークン ÷ (342ms + 4210ms) ≒ 41.1 tok/s。セッション: 300 トークン ÷ (800ms + 7000ms) ≒ 38.5 tok/s。TTFT 平均は 800ms ÷ 2 = 400ms
    expect(output).toContain('41.1 tok/s');
    expect(output).toContain('400ms');
    expect(output).toContain('38.5 tok/s');
  });

  // 【補足】計測済みリクエストが 1 件も無い（generation 未設定）間はセクション自体を出さないことを確認。
  it('hides the section until a timed response exists', () => {
    expect(renderSessionTab(baseMetrics())).not.toContain('Generation Metrics');
  });

  // 【補足】ストリームが 1 チャンクだけで終わり generationDurationMs=0 の場合でも、
  // リクエスト開始からの時間（TTFT 100ms）を分母にして 3 トークン ÷ 0.1 秒 = 30.0 tok/s と計算されることを確認（0 除算の回避）。
  it('measures a single-chunk response from the request start', () => {
    const metrics = baseMetrics();
    metrics.generation = {
      timedRequests: 1,
      totalTtftMs: 100,
      totalGenerationDurationMs: 0,
      totalThroughputOutputTokens: 0,
      totalTimedGenerationDurationMs: 0,
      totalOutputSpeedTokens: 3,
      totalOutputSpeedDurationMs: 100,
      last: {
        model: 'qwen3-coder',
        ttftMs: 100,
        generationDurationMs: 0,
        outputTokens: 3,
      },
    };

    expect(renderSessionTab(metrics)).toContain('30.0 tok/s');
  });

  // 【補足】プロバイダーが出力トークン数を報告しなかった（0）場合、誤った tok/s を出さず「—」で「不明」と表示することを確認。
  it('renders unavailable TPS without reported output tokens', () => {
    const metrics = baseMetrics();
    metrics.generation = {
      timedRequests: 1,
      totalTtftMs: 100,
      totalGenerationDurationMs: 400,
      totalThroughputOutputTokens: 0,
      totalTimedGenerationDurationMs: 400,
      totalOutputSpeedTokens: 0,
      totalOutputSpeedDurationMs: 0,
      last: {
        model: 'qwen3-coder',
        ttftMs: 100,
        generationDurationMs: 400,
        outputTokens: 0,
      },
    };

    const output = renderSessionTab(metrics);
    expect(output).not.toContain('tok/s');
    expect(output).toContain('—');
  });
});
