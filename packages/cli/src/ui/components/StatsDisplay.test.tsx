/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /stats コマンドや終了時サマリーで表示されるセッション統計
// StatsDisplay（packages/cli/src/ui/components/StatsDisplay.tsx）のテスト。
// 呼び出し元は HistoryItemDisplay.tsx（/stats の結果）と SessionSummaryDisplay.tsx（終了時）。
// 検証の観点:
// - データの有無に応じたセクション（Performance / Efficiency / User Agreement / Code Changes）の出し分け
// - ツール成功率に応じた色分け（緑/黄/赤）をスナップショットで固定
// - サブエージェント（subagent）ごとのモデル利用を「モデル名 (source)」の行として区別する表示
// - タイトル指定時の表示と、グラデーション色が足りないテーマでもクラッシュしないこと
import { render } from 'ink-testing-library';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StatsDisplay } from './StatsDisplay.js';
import * as SessionContext from '../contexts/SessionContext.js';
import type {
  ModelMetrics,
  ModelMetricsCore,
  SessionMetrics,
} from '../contexts/SessionContext.js';
import { MAIN_SOURCE } from '@qwen-code/qwen-code-core';
import { DEFAULT_THEME, themeManager } from '../themes/theme-manager.js';

// Wraps a core metrics object as a ModelMetrics with a single `main` source
// bucket, matching the shape produced by processing an API call with no
// subagent attribution. Used to keep fixtures terse.
//
// 日本語
// コアのメトリクスを、`main` ソースのバケット 1 つだけを持つ ModelMetrics に包む。
// これはサブエージェントへの帰属がない API 呼び出しを処理した結果と同じ形になる。
// テストデータ（fixture）を簡潔に書くために使う。
const mainOnly = (core: ModelMetricsCore): ModelMetrics => ({
  ...core,
  bySource: { [MAIN_SOURCE]: core },
});

// Mock the context to provide controlled data for testing
// テスト用に制御したデータを渡すため、コンテキストをモックする
// 【補足】useSessionStats だけを差し替える部分モック（他のエクスポートは本物のまま）。
vi.mock('../contexts/SessionContext.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionContext>();
  return {
    ...actual,
    useSessionStats: vi.fn(),
  };
});

const useSessionStatsMock = vi.mocked(SessionContext.useSessionStats);
// 【補足】NO_COLOR 環境変数をテスト前に消し（色付き出力でスナップショットを取るため）、
// テスト後に元へ戻す。テーマもカスタムテーマを破棄して既定に戻し、テスト間の干渉を防ぐ。
const originalNoColor = process.env['NO_COLOR'];

beforeEach(() => {
  delete process.env['NO_COLOR'];
});

afterEach(() => {
  if (originalNoColor === undefined) {
    delete process.env['NO_COLOR'];
  } else {
    process.env['NO_COLOR'] = originalNoColor;
  }
  themeManager.loadCustomThemes({});
  themeManager.setActiveTheme(DEFAULT_THEME.name);
});

// 【補足】useSessionStats が指定のメトリクスを返すよう設定し、StatsDisplay を描画するヘルパー。
const renderWithMockedStats = (metrics: SessionMetrics) => {
  useSessionStatsMock.mockReturnValue({
    stats: {
      sessionId: 'test-session-id',
      sessionStartTime: new Date(),
      metrics,
      lastPromptTokenCount: 0,
      promptCount: 5,
    },

    getPromptCount: () => 5,
    startNewPrompt: vi.fn(),
  });

  return render(<StatsDisplay duration="1s" />);
};

describe('<StatsDisplay />', () => {
  // 【補足】何も活動がない状態では Performance と Interaction Summary だけが出て、
  // 効率セクションやモデル表（ヘッダー 'Model'）は出ないことを検証する。
  it('renders only the Performance section in its zero state', () => {
    const zeroMetrics: SessionMetrics = {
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

    const { lastFrame } = renderWithMockedStats(zeroMetrics);
    const output = lastFrame();

    expect(output).toContain('Performance');
    expect(output).toContain('Interaction Summary');
    expect(output).not.toContain('Efficiency & Optimizations');
    expect(output).not.toContain('Model'); // The table header （表のヘッダー）
    expect(output).toMatchSnapshot();
  });

  // 【補足】2 つのモデルの行を持つ表が描画され、数値が 3 桁区切り（1,000 / 25,000）で表示されることを検証する。
  it('renders a table with two models correctly', () => {
    const metrics: SessionMetrics = {
      models: {
        'gemini-2.5-pro': mainOnly({
          api: { totalRequests: 3, totalErrors: 0, totalLatencyMs: 15000 },
          tokens: {
            prompt: 1000,
            candidates: 2000,
            total: 43234,
            cached: 500,
            thoughts: 100,
          },
        }),
        'gemini-2.5-flash': mainOnly({
          api: { totalRequests: 5, totalErrors: 1, totalLatencyMs: 4500 },
          tokens: {
            prompt: 25000,
            candidates: 15000,
            total: 150000000,
            cached: 10000,
            thoughts: 2000,
          },
        }),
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

    const { lastFrame } = renderWithMockedStats(metrics);
    const output = lastFrame();

    expect(output).toContain('gemini-2.5-pro');
    expect(output).toContain('gemini-2.5-flash');
    expect(output).toContain('1,000');
    expect(output).toContain('25,000');
    expect(output).toMatchSnapshot();
  });

  // 【補足】モデル・ツール・判断（承認）データ・キャッシュがすべてある場合に全セクションが出ることを検証する。
  it('renders all sections when all data is present', () => {
    const metrics: SessionMetrics = {
      models: {
        'gemini-2.5-pro': mainOnly({
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
          tokens: {
            prompt: 100,
            candidates: 100,
            total: 250,
            cached: 50,
            thoughts: 0,
          },
        }),
      },
      tools: {
        totalCalls: 2,
        totalSuccess: 1,
        totalFail: 1,
        totalDurationMs: 123,
        totalDecisions: { accept: 1, reject: 0, modify: 0 },
        byName: {
          'test-tool': {
            count: 2,
            success: 1,
            fail: 1,
            durationMs: 123,
            decisions: { accept: 1, reject: 0, modify: 0 },
          },
        },
      },
      files: {
        totalLinesAdded: 0,
        totalLinesRemoved: 0,
      },
    };

    const { lastFrame } = renderWithMockedStats(metrics);
    const output = lastFrame();

    expect(output).toContain('Performance');
    expect(output).toContain('Interaction Summary');
    expect(output).toContain('User Agreement');
    expect(output).toContain('Savings Highlight');
    expect(output).toContain('gemini-2.5-pro');
    expect(output).toMatchSnapshot();
  });

  // 【補足】データの有無でセクションを表示/非表示する条件分岐のテスト群。
  describe('Conditional Rendering Tests', () => {
    // 【補足】ユーザーがツール実行の承認/拒否を一度もしていなければ「User Agreement」を出さない。
    it('hides User Agreement when no decisions are made', () => {
      const metrics: SessionMetrics = {
        models: {},
        tools: {
          totalCalls: 2,
          totalSuccess: 1,
          totalFail: 1,
          totalDurationMs: 123,
          totalDecisions: { accept: 0, reject: 0, modify: 0 }, // No decisions （判断なし）
          byName: {
            'test-tool': {
              count: 2,
              success: 1,
              fail: 1,
              durationMs: 123,
              decisions: { accept: 0, reject: 0, modify: 0 },
            },
          },
        },
        files: {
          totalLinesAdded: 0,
          totalLinesRemoved: 0,
        },
      };

      const { lastFrame } = renderWithMockedStats(metrics);
      const output = lastFrame();

      expect(output).toContain('Interaction Summary');
      expect(output).toContain('Success Rate');
      expect(output).not.toContain('User Agreement');
      expect(output).toMatchSnapshot();
    });

    // 【補足】キャッシュされたトークンが 0 なら「Efficiency & Optimizations」（節約効果）を出さない。
    it('hides Efficiency section when cache is not used', () => {
      const metrics: SessionMetrics = {
        models: {
          'gemini-2.5-pro': mainOnly({
            api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
            tokens: {
              prompt: 100,
              candidates: 100,
              total: 200,
              cached: 0,
              thoughts: 0,
            },
          }),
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

      const { lastFrame } = renderWithMockedStats(metrics);
      const output = lastFrame();

      expect(output).not.toContain('Efficiency & Optimizations');
      expect(output).toMatchSnapshot();
    });
  });

  // 【補足】ツール成功率に応じた色分けのテスト群。色は ANSI エスケープとしてスナップショットに残るので、
  // スナップショット比較で色の違いを検証している（10/10 = 緑、9/10 = 黄、5/10 = 赤）。
  describe('Conditional Color Tests', () => {
    it('renders success rate in green for high values', () => {
      const metrics: SessionMetrics = {
        models: {},
        tools: {
          totalCalls: 10,
          totalSuccess: 10,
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
      const { lastFrame } = renderWithMockedStats(metrics);
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders success rate in yellow for medium values', () => {
      const metrics: SessionMetrics = {
        models: {},
        tools: {
          totalCalls: 10,
          totalSuccess: 9,
          totalFail: 1,
          totalDurationMs: 0,
          totalDecisions: { accept: 0, reject: 0, modify: 0 },
          byName: {},
        },
        files: {
          totalLinesAdded: 0,
          totalLinesRemoved: 0,
        },
      };
      const { lastFrame } = renderWithMockedStats(metrics);
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders success rate in red for low values', () => {
      const metrics: SessionMetrics = {
        models: {},
        tools: {
          totalCalls: 10,
          totalSuccess: 5,
          totalFail: 5,
          totalDurationMs: 0,
          totalDecisions: { accept: 0, reject: 0, modify: 0 },
          byName: {},
        },
        files: {
          totalLinesAdded: 0,
          totalLinesRemoved: 0,
        },
      };
      const { lastFrame } = renderWithMockedStats(metrics);
      expect(lastFrame()).toMatchSnapshot();
    });
  });

  // 【補足】エージェントによるコード変更量（追加行 / 削除行）の表示テスト群。
  describe('Code Changes Display', () => {
    it('displays Code Changes when line counts are present', () => {
      const metrics: SessionMetrics = {
        models: {},
        tools: {
          totalCalls: 1,
          totalSuccess: 1,
          totalFail: 0,
          totalDurationMs: 100,
          totalDecisions: { accept: 0, reject: 0, modify: 0 },
          byName: {},
        },
        files: {
          totalLinesAdded: 42,
          totalLinesRemoved: 18,
        },
      };

      const { lastFrame } = renderWithMockedStats(metrics);
      const output = lastFrame();

      expect(output).toContain('Code Changes:');
      expect(output).toContain('+42');
      expect(output).toContain('-18');
      expect(output).toMatchSnapshot();
    });

    it('hides Code Changes when no lines are added or removed', () => {
      const metrics: SessionMetrics = {
        models: {},
        tools: {
          totalCalls: 1,
          totalSuccess: 1,
          totalFail: 0,
          totalDurationMs: 100,
          totalDecisions: { accept: 0, reject: 0, modify: 0 },
          byName: {},
        },
        files: {
          totalLinesAdded: 0,
          totalLinesRemoved: 0,
        },
      };

      const { lastFrame } = renderWithMockedStats(metrics);
      const output = lastFrame();

      expect(output).not.toContain('Code Changes:');
      expect(output).toMatchSnapshot();
    });
  });

  // 【補足】サブエージェント（subagent）別の内訳表示のテスト群。bySource のキーが呼び出し元
  // （MAIN_SOURCE = メインエージェント、それ以外はサブエージェント名）を表す。
  describe('Subagent source attribution', () => {
    const baseTools: SessionMetrics['tools'] = {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      totalDurationMs: 0,
      totalDecisions: { accept: 0, reject: 0, modify: 0 },
      byName: {},
    };
    const baseFiles: SessionMetrics['files'] = {
      totalLinesAdded: 0,
      totalLinesRemoved: 0,
    };
    // 【補足】リクエスト数とトークン数だけを指定して ModelMetricsCore を作るヘルパー。
    const coreMetrics = (reqs: number, tokens: number): ModelMetricsCore => ({
      api: { totalRequests: reqs, totalErrors: 0, totalLatencyMs: 100 },
      tokens: {
        prompt: tokens,
        candidates: tokens,
        total: tokens * 2,
        cached: 0,
        thoughts: 0,
      },
    });

    // 【補足】メインエージェントしか使っていなければ、余計な「(main)」を付けず素のモデル名で表示する。
    it('renders a plain model name when only main is a source', () => {
      const metrics: SessionMetrics = {
        models: { 'glm-5': mainOnly(coreMetrics(1, 100)) },
        tools: baseTools,
        files: baseFiles,
      };

      const { lastFrame } = renderWithMockedStats(metrics);
      const output = lastFrame();

      expect(output).toContain('glm-5');
      expect(output).not.toContain('glm-5 (main)');
      expect(output).not.toContain('(main)');
    });

    // 【補足】同じモデルをメインとサブエージェント（echoer）が使った場合は、
    // 「glm-5 (main)」「glm-5 (echoer)」のように呼び出し元ごとに行を分ける。
    it('shows main and subagent suffixes when the same model has multiple sources', () => {
      const mainCore = coreMetrics(2, 200);
      const echoerCore = coreMetrics(1, 40);
      const metrics: SessionMetrics = {
        models: {
          'glm-5': {
            api: {
              totalRequests:
                mainCore.api.totalRequests + echoerCore.api.totalRequests,
              totalErrors: 0,
              totalLatencyMs: 200,
            },
            tokens: {
              prompt: mainCore.tokens.prompt + echoerCore.tokens.prompt,
              candidates:
                mainCore.tokens.candidates + echoerCore.tokens.candidates,
              total: mainCore.tokens.total + echoerCore.tokens.total,
              cached: 0,
              thoughts: 0,
            },
            bySource: {
              [MAIN_SOURCE]: mainCore,
              echoer: echoerCore,
            },
          },
        },
        tools: baseTools,
        files: baseFiles,
      };

      const { lastFrame } = renderWithMockedStats(metrics);
      const output = lastFrame();

      expect(output).toContain('glm-5 (main)');
      expect(output).toContain('glm-5 (echoer)');
    });

    it('labels main rows session-wide when a subagent uses a different model', () => {
      // Session has two models: glm-5 used only by main, qwen-plus used only by
      // a subagent. Even though glm-5 has a single main source, it must still
      // render with `(main)` because the session-wide rule triggers on qwen-plus.
      //
      // 日本語
      // セッションには 2 つのモデルがある: glm-5 はメインだけが使い、qwen-plus はサブエージェントだけが使う。
      // glm-5 のソースはメインだけだが、qwen-plus によってセッション全体のルールが発動するため、
      // glm-5 も `(main)` 付きで表示されなければならない。
      const metrics: SessionMetrics = {
        models: {
          'glm-5': mainOnly(coreMetrics(2, 200)),
          'qwen-plus': {
            api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
            tokens: {
              prompt: 40,
              candidates: 40,
              total: 80,
              cached: 0,
              thoughts: 0,
            },
            bySource: {
              researcher: coreMetrics(1, 40),
            },
          },
        },
        tools: baseTools,
        files: baseFiles,
      };

      const { lastFrame } = renderWithMockedStats(metrics);
      const output = lastFrame();

      expect(output).toContain('glm-5 (main)');
      expect(output).toContain('qwen-plus (researcher)');
      // The bare `glm-5` label (not followed by a space + `(`) must not appear
      // as a row label in this session.
      //
      // 日本語
      // 素の `glm-5` ラベル（後ろに空白 + `(` が続かないもの）は、このセッションでは
      // 行ラベルとして現れてはならない。
      // 【補足】正規表現 /glm-5\s{2,}/ は「glm-5 の直後に空白が 2 個以上」＝表の列区切りの空白にマッチする。
      expect(output).not.toMatch(/glm-5\s{2,}/);
    });

    // 【補足】2 つのサブエージェントが同じモデルを使えば別々の行になり、使っていない (main) 行は出ない。
    it('shows distinct rows when two subagents share a model', () => {
      const alphaCore = coreMetrics(1, 10);
      const bravoCore = coreMetrics(1, 20);
      const metrics: SessionMetrics = {
        models: {
          'glm-5': {
            api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 100 },
            tokens: {
              prompt: 30,
              candidates: 30,
              total: 60,
              cached: 0,
              thoughts: 0,
            },
            bySource: {
              alpha: alphaCore,
              bravo: bravoCore,
            },
          },
        },
        tools: baseTools,
        files: baseFiles,
      };

      const { lastFrame } = renderWithMockedStats(metrics);
      const output = lastFrame();

      expect(output).toContain('glm-5 (alpha)');
      expect(output).toContain('glm-5 (bravo)');
      expect(output).not.toContain('glm-5 (main)');
    });
  });

  // 【補足】ダイアログ上部のタイトル表示のテスト群。title prop は SessionSummaryDisplay が終了時に渡す。
  describe('Title Rendering', () => {
    const zeroMetrics: SessionMetrics = {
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

    // 【補足】title 未指定なら既定の「Session Stats」を表示する。
    it('renders the default title when no title prop is provided', () => {
      const { lastFrame } = renderWithMockedStats(zeroMetrics);
      const output = lastFrame();
      expect(output).toContain('Session Stats');
      expect(output).not.toContain('Agent powering down');
      expect(output).toMatchSnapshot();
    });

    // 【補足】title を指定するとそれが既定タイトルの代わりに表示される。
    it('renders the custom title when a title prop is provided', () => {
      useSessionStatsMock.mockReturnValue({
        stats: {
          sessionId: 'test-session-id',
          sessionStartTime: new Date(),
          metrics: zeroMetrics,
          lastPromptTokenCount: 0,
          promptCount: 5,
        },

        getPromptCount: () => 5,
        startNewPrompt: vi.fn(),
      });

      const { lastFrame } = render(
        <StatsDisplay duration="1s" title="Agent powering down. Goodbye!" />,
      );
      const output = lastFrame();
      expect(output).toContain('Agent powering down. Goodbye!');
      expect(output).not.toContain('Session Stats');
      expect(output).toMatchSnapshot();
    });

    // 【補足】タイトルはテーマのグラデーション色で描画されるが、グラデーションには最低 2 色必要。
    // 1 色しかないカスタムテーマでも、グラデーションライブラリのエラー（Invalid number of stops）で
    // 落ちずにプレーンテキストで表示されることを検証する（回帰テスト）。
    it('renders a custom title as plain text when the theme has too few gradient colors', () => {
      themeManager.loadCustomThemes({
        OneColorGradient: {
          name: 'OneColorGradient',
          type: 'custom',
          ui: { gradient: ['red'] },
        },
      });
      themeManager.setActiveTheme('OneColorGradient');
      useSessionStatsMock.mockReturnValue({
        stats: {
          sessionId: 'test-session-id',
          sessionStartTime: new Date(),
          metrics: zeroMetrics,
          lastPromptTokenCount: 0,
          promptCount: 5,
        },

        getPromptCount: () => 5,
        startNewPrompt: vi.fn(),
      });

      const { lastFrame } = render(
        <StatsDisplay duration="1s" title="Agent powering down. Goodbye!" />,
      );
      const output = lastFrame();
      expect(output).toContain('Agent powering down. Goodbye!');
      expect(output).not.toContain('Invalid number of stops');
    });
  });
});
