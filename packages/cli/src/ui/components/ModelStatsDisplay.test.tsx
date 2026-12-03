/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { ModelStatsDisplay } from './ModelStatsDisplay.js';
import * as SessionContext from '../contexts/SessionContext.js';
import type {
  ModelMetrics,
  ModelMetricsCore,
  SessionMetrics,
} from '../contexts/SessionContext.js';
import { MAIN_SOURCE } from '@qwen-code/qwen-code-core';
import { SettingsContext } from '../contexts/SettingsContext.js';
import type { LoadedSettings } from '../../config/settings.js';

// 【補足】このファイルの役割: ModelStatsDisplay（/stats model で表示される、モデルごとの API 呼び出し回数・
// エラー・レイテンシ・トークン数・推定コストの表。HistoryItemDisplay.tsx から描画される）のテスト。
// 検証項目: データ有無による行の出し分け、複数モデルの列レイアウト、大きな数値、
// サブエージェント（subagent）別の列分割、settings の modelPricing に基づく推定コスト計算。
//
// 【補足】ModelMetrics は「モデル単位の集計（ModelMetricsCore）」に加え、bySource に
// 呼び出し元（メインエージェント = MAIN_SOURCE、サブエージェント名など）ごとの内訳を持つ。
// mainOnly() は「全部メインエージェントからの呼び出し」という最も単純な形を作るヘルパー。
const mainOnly = (core: ModelMetricsCore): ModelMetrics => ({
  ...core,
  bySource: { [MAIN_SOURCE]: core },
});

// Mock the context to provide controlled data for testing
// （テスト用に制御したデータを渡せるよう、コンテキストをモック化する）
// 【補足】importOriginal で本物のモジュールを読み込み、useSessionStats だけを vi.fn() に差し替える
// 部分モック。型（ModelMetrics 等）や他のエクスポートは本物のまま使える。
vi.mock('../contexts/SessionContext.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionContext>();
  return {
    ...actual,
    useSessionStats: vi.fn(),
  };
});

const useSessionStatsMock = vi.mocked(SessionContext.useSessionStats);

// 【補足】指定したセッション集計値（metrics）・モデル単価設定（modelPricing: 100 万トークンあたりの
// 入力/出力単価）・表示幅（width）で ModelStatsDisplay を描画するヘルパー。
// 1. useSessionStats が固定の stats を返すようにする。
// 2. SettingsContext.Provider で設定（merged.modelPricing）を注入する。
//    `as unknown as LoadedSettings` は必要な項目だけ持つオブジェクトを型変換する二段キャスト。
const renderWithMockedStats = (
  metrics: SessionMetrics,
  modelPricing?: Record<
    string,
    { inputPerMillionTokens?: number; outputPerMillionTokens?: number }
  >,
  width?: number,
) => {
  useSessionStatsMock.mockReturnValue({
    stats: {
      sessionId: '',
      sessionStartTime: new Date(),
      metrics,
      lastPromptTokenCount: 0,
      promptCount: 5,
    },

    getPromptCount: () => 5,
    startNewPrompt: vi.fn(),
    startNewSession: vi.fn(),
  });

  const mockSettings = {
    merged: { modelPricing },
  } as unknown as LoadedSettings;

  return render(
    <SettingsContext.Provider value={mockSettings}>
      <ModelStatsDisplay width={width} />
    </SettingsContext.Provider>,
  );
};

describe('<ModelStatsDisplay />', () => {
  // 【補足】数値の桁区切り（toLocaleString）は実行環境のロケールで結果が変わり、スナップショットが
  // 環境依存になるため、Number.prototype.toLocaleString を en-US 固定の実装に差し替える。
  beforeAll(() => {
    vi.spyOn(Number.prototype, 'toLocaleString').mockImplementation(function (
      this: number,
    ) {
      // Use a stable 'en-US' format for test consistency.
      //
      // 日本語
      // テスト結果が環境で変わらないよう、en-US の書式に固定する。
      return new Intl.NumberFormat('en-US').format(this);
    });
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  it('should render "no API calls" message when there are no active models', () => {
    const { lastFrame } = renderWithMockedStats({
      models: {},
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        totalDecisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
        byName: {},
      },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    });

    expect(lastFrame()).toContain(
      'No API calls have been made in this session.',
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】Cached（キャッシュ利用トークン）や Thoughts（思考トークン）の行は、
  // どのモデルにも値が無ければ表示しない（表を不要な 0 行で埋めない）ことを検証。
  it('should not display conditional rows if no model has data for them', () => {
    const { lastFrame } = renderWithMockedStats({
      models: {
        'gemini-2.5-pro': mainOnly({
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
          tokens: {
            prompt: 10,
            candidates: 20,
            total: 30,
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
        totalDecisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
        byName: {},
      },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    });

    const output = lastFrame();
    expect(output).not.toContain('Cached');
    expect(output).not.toContain('Thoughts');
    expect(output).toMatchSnapshot();
  });

  // 【補足】1 つでも値を持つモデルがあれば、その行を（他モデルも含めて）表示することを検証。
  it('should display conditional rows if at least one model has data', () => {
    const { lastFrame } = renderWithMockedStats({
      models: {
        'gemini-2.5-pro': mainOnly({
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
          tokens: {
            prompt: 10,
            candidates: 20,
            total: 30,
            cached: 5,
            thoughts: 2,
          },
        }),
        'gemini-2.5-flash': mainOnly({
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 50 },
          tokens: {
            prompt: 5,
            candidates: 10,
            total: 15,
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
        totalDecisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
        byName: {},
      },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    });

    const output = lastFrame();
    expect(output).toContain('Cached');
    expect(output).toContain('Thoughts');
    expect(output).toMatchSnapshot();
  });

  it('should display stats for multiple models correctly', () => {
    const { lastFrame } = renderWithMockedStats({
      models: {
        'gemini-2.5-pro': mainOnly({
          api: { totalRequests: 10, totalErrors: 1, totalLatencyMs: 1000 },
          tokens: {
            prompt: 100,
            candidates: 200,
            total: 300,
            cached: 50,
            thoughts: 10,
          },
        }),
        'gemini-2.5-flash': mainOnly({
          api: { totalRequests: 20, totalErrors: 2, totalLatencyMs: 500 },
          tokens: {
            prompt: 200,
            candidates: 400,
            total: 600,
            cached: 100,
            thoughts: 20,
          },
        }),
      },
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        totalDecisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
        byName: {},
      },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    });

    const output = lastFrame();
    expect(output).toContain('gemini-2.5-pro');
    expect(output).toContain('gemini-2.5-flash');
    expect(output).toMatchSnapshot();
  });

  // 【補足】9 桁の大きな値でも列が折り返したり重なったりしないことをスナップショットで確認する。
  it('should handle large values without wrapping or overlapping', () => {
    const { lastFrame } = renderWithMockedStats({
      models: {
        'gemini-2.5-pro': mainOnly({
          api: {
            totalRequests: 999999999,
            totalErrors: 123456789,
            totalLatencyMs: 9876,
          },
          tokens: {
            prompt: 987654321,
            candidates: 123456789,
            total: 999999999,
            cached: 123456789,
            thoughts: 111111111,
          },
        }),
      },
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        totalDecisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
        byName: {},
      },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    });

    expect(lastFrame()).toMatchSnapshot();
  });

  it('should display a single model correctly', () => {
    const { lastFrame } = renderWithMockedStats({
      models: {
        'gemini-2.5-pro': mainOnly({
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
          tokens: {
            prompt: 10,
            candidates: 20,
            total: 30,
            cached: 5,
            thoughts: 2,
          },
        }),
      },
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        totalDecisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
        byName: {},
      },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    });

    const output = lastFrame();
    expect(output).toContain('gemini-2.5-pro');
    expect(output).not.toContain('gemini-2.5-flash');
    expect(output).toMatchSnapshot();
  });

  // 【補足】モデルが 1 つだけで表示幅（100 桁）に余裕があるときは、長いモデル名（ローカル LLM の
  // GGUF 名など）を途中で折り返さず「Metric」見出しと同じ行に表示することを検証。
  it('keeps a long single model name on the metric header line when space is available', () => {
    const modelName = 'ggml-org/gemma-4-E4B-it-GGUF';
    const { lastFrame } = renderWithMockedStats(
      {
        models: {
          [modelName]: mainOnly({
            api: { totalRequests: 2, totalErrors: 1, totalLatencyMs: 220000 },
            tokens: {
              prompt: 17953,
              candidates: 225,
              total: 18178,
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
          totalDecisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
          byName: {},
        },
        files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
      },
      undefined,
      100,
    );

    expect(lastFrame()).toContain(`Metric                      ${modelName}`);
  });

  // 【補足】一方、複数モデルの場合は幅に余裕（120 桁）があっても各モデル列を固定幅（24 桁）に保つことを検証。
  // 見出し行で model-a と model-b の開始位置の差がちょうど 24 であることで列幅を確かめている。
  it('keeps fixed model column widths for multiple models even when space is available', () => {
    const { lastFrame } = renderWithMockedStats(
      {
        models: {
          'model-a': mainOnly({
            api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
            tokens: {
              prompt: 10,
              candidates: 20,
              total: 30,
              cached: 0,
              thoughts: 0,
            },
          }),
          'model-b': mainOnly({
            api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
            tokens: {
              prompt: 10,
              candidates: 20,
              total: 30,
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
          totalDecisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
          byName: {},
        },
        files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
      },
      undefined,
      120,
    );

    const headerLine = lastFrame()
      ?.split('\n')
      .find((line) => line.includes('Metric') && line.includes('model-a'));

    expect(headerLine).toBeDefined();
    expect(
      headerLine!.indexOf('model-b') - headerLine!.indexOf('model-a'),
    ).toBe(24);
  });

  // 【補足】サブエージェント（メインエージェントが Task ツール等で起動する子エージェント）ごとの
  // 呼び出し元の帰属表示のテスト。同じモデルでも呼び出し元が複数あれば「モデル名 (呼び出し元)」の列に分ける。
  describe('Subagent source attribution', () => {
    const baseTools: SessionMetrics['tools'] = {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      totalDurationMs: 0,
      totalDecisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
      byName: {},
    };
    const baseFiles: SessionMetrics['files'] = {
      totalLinesAdded: 0,
      totalLinesRemoved: 0,
    };
    const makeCore = (reqs: number): ModelMetricsCore => ({
      api: { totalRequests: reqs, totalErrors: 0, totalLatencyMs: 100 },
      tokens: {
        prompt: 10,
        candidates: 20,
        total: 30,
        cached: 0,
        thoughts: 0,
      },
    });

    // 【補足】呼び出し元がメインだけなら「glm-5 (main)」とは書かず、単に「glm-5」とする（冗長表示の回避）。
    it('collapses the column header when only main is a source', () => {
      const { lastFrame } = renderWithMockedStats({
        models: { 'glm-5': mainOnly(makeCore(1)) },
        tools: baseTools,
        files: baseFiles,
      });
      const output = lastFrame();
      expect(output).toContain('glm-5');
      expect(output).not.toContain('glm-5 (main)');
    });

    it('renders distinct columns for main and subagent when same model has multiple sources', () => {
      const mainCore = makeCore(1);
      const echoerCore = makeCore(1);
      const { lastFrame } = renderWithMockedStats({
        models: {
          'glm-5': {
            api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 200 },
            tokens: {
              prompt: 20,
              candidates: 40,
              total: 60,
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
      });
      const output = lastFrame();
      expect(output).toContain('glm-5 (main)');
      expect(output).toContain('glm-5 (echoer)');
    });

    // 【補足】推定コストの計算と表示のテスト。基本式は
    //   コスト = 入力トークン × 入力単価 / 100 万 + 課金対象の出力トークン × 出力単価 / 100 万
    // で、表示は小数 4 桁（$0.0000 形式）。単価は settings.json の modelPricing（モデル名をキー）から読む。
    describe('Cost estimation', () => {
      // 【補足】入力・出力・思考トークン数を指定して集計値を作る（total は 3 つの合計＝互いに重ならない形）。
      const makeCore = (
        prompt: number,
        candidates: number,
        thoughts: number,
      ): ModelMetricsCore => ({
        api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
        tokens: {
          prompt,
          candidates,
          total: prompt + candidates + thoughts,
          cached: 0,
          thoughts,
          tool: 0,
        },
      });

      const baseTools: SessionMetrics['tools'] = {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        totalDecisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
        byName: {},
      };
      const baseFiles: SessionMetrics['files'] = {
        totalLinesAdded: 0,
        totalLinesRemoved: 0,
      };

      const renderCostTest = (
        models: Record<string, ModelMetrics>,
        pricing?: Record<
          string,
          { inputPerMillionTokens?: number; outputPerMillionTokens?: number }
        >,
      ) =>
        renderWithMockedStats(
          { models, tools: baseTools, files: baseFiles },
          pricing,
        );

      // 【補足】metrics.billableOutputTokens（課金対象の出力トークン数。テレメトリ側で確定した「正」の値）が
      // あれば、トークン集計値から計算し直すのではなくその値を使ってコストを出すことを検証。
      // 出力単価 $1/100 万なので、表示額は output / 1,000,000 にちょうど一致するはず。
      it.each([0, 180_000])(
        'uses authoritative output %i instead of raw aggregate arithmetic',
        (output) => {
          const core = makeCore(120_000, 60_000, 120_000);
          core.tokens.total = 270_000;
          const { lastFrame } = renderWithMockedStats(
            {
              models: { model: mainOnly(core) },
              tools: baseTools,
              files: baseFiles,
              billableOutputTokens: {
                model: { total: output, bySource: { main: output } },
              },
            },
            { model: { outputPerMillionTokens: 1 } },
          );
          expect(lastFrame()).toContain(`$${(output / 1_000_000).toFixed(4)}`);
        },
      );

      // 【補足】思考トークンだけが報告され課金対象の使用量が 0 の場合は、Cost 欄自体を出さないことを検証。
      it('omits Cost when only reasoning is reported and billable usage is zero', () => {
        const core = makeCore(0, 0, 50_000);
        core.tokens.total = 0;
        const { lastFrame } = renderWithMockedStats(
          {
            models: { model: mainOnly(core) },
            tools: baseTools,
            files: baseFiles,
            billableOutputTokens: {
              model: { total: 0, bySource: { main: 0 } },
            },
          },
          { model: { outputPerMillionTokens: 1 } },
        );
        expect(lastFrame()).not.toContain('Cost');
        expect(lastFrame()).not.toContain('Estimated');
      });

      it('should not display Cost section when no pricing and no thoughts', () => {
        const { lastFrame } = renderCostTest(
          { 'gemini-2.5-pro': mainOnly(makeCore(10, 20, 0)) },
          {},
        );
        expect(lastFrame()).not.toContain('Cost');
        expect(lastFrame()).not.toContain('Estimated');
      });

      it('should display Cost section when pricing is configured', () => {
        const { lastFrame } = renderCostTest(
          { 'gemini-2.5-pro': mainOnly(makeCore(10, 20, 0)) },
          {
            'gemini-2.5-pro': {
              inputPerMillionTokens: 1,
              outputPerMillionTokens: 2,
            },
          },
        );
        expect(lastFrame()).toContain('Cost');
        expect(lastFrame()).toContain('Estimated');
        // 10 * 1/1M + 20 * 2/1M = 0.00001 + 0.00004 = 0.00005 -> 0.0001
        // （入力 10 × $1/100 万 + 出力 20 × $2/100 万 = 0.00005 → 小数 4 桁に丸めて 0.0001）
        expect(lastFrame()).toContain('0.0001');
      });

      // 【補足】単価 0（無料モデル）が明示設定されている場合は「単価未設定（N/A）」ではなく $0.0000 と表示する。
      // `||` や真偽判定で 0 を未設定扱いしてしまうバグ（JS では 0 は falsy）を防ぐための検証。
      it('should display $0.0000 rather than N/A for a model priced at zero', () => {
        const { lastFrame } = renderCostTest(
          { 'qwen3-coder:free': mainOnly(makeCore(1000, 2000, 0)) },
          {
            'qwen3-coder:free': {
              inputPerMillionTokens: 0,
              outputPerMillionTokens: 0,
            },
          },
        );
        expect(lastFrame()).toContain('Estimated');
        expect(lastFrame()).toContain('0.0000');
        expect(lastFrame()).not.toContain('N/A');
      });

      it('should include thoughts tokens in cost calculation (regression)', () => {
        const { lastFrame } = renderCostTest(
          { 'gemini-2.5-pro': mainOnly(makeCore(10, 20, 5)) },
          {
            'gemini-2.5-pro': {
              inputPerMillionTokens: 1,
              outputPerMillionTokens: 2,
            },
          },
        );
        expect(lastFrame()).toContain('Cost');
        // With thoughts=5: (10*1 + 25*2)/1M = 0.00006 -> rounds to 0.0001
        // Without thoughts: (10*1 + 20*2)/1M = 0.00005 -> rounds to 0.0001
        // Use larger numbers to make the difference visible
        //
        // 日本語
        // 思考 5 あり: (10*1 + 25*2)/100 万 = 0.00006 → 丸めて 0.0001
        // 思考なし:   (10*1 + 20*2)/100 万 = 0.00005 → 丸めて 0.0001
        // この値では差が見えないので、次のテストで大きな数値を使って差を確認する。
        // 【補足】このテストは Cost 欄が出ることだけを確認している（思考トークンは出力として課金される）。
      });

      it('should include thoughts tokens — larger numbers to expose difference', () => {
        // 1000 prompt, 2000 candidates, 500 thoughts
        // With thoughts: (1000*1 + 2500*2)/1M = 0.001 + 0.005 = 0.006
        // Without thoughts: (1000*1 + 2000*2)/1M = 0.001 + 0.004 = 0.005
        //
        // 日本語
        // 入力 1000・出力 2000・思考 500 の場合
        // 思考を含める: (1000*1 + 2500*2)/100 万 = 0.001 + 0.005 = 0.006
        // 思考を含めない: (1000*1 + 2000*2)/100 万 = 0.001 + 0.004 = 0.005
        // 【補足】0.0060 と表示されれば思考トークンが出力として課金計算に入っている。
        const { lastFrame } = renderCostTest(
          { 'gemini-2.5-pro': mainOnly(makeCore(1000, 2000, 500)) },
          {
            'gemini-2.5-pro': {
              inputPerMillionTokens: 1,
              outputPerMillionTokens: 2,
            },
          },
        );
        expect(lastFrame()).toContain('Cost');
        expect(lastFrame()).toContain('0.0060');
      });

      it('bills total - prompt for OpenAI-shaped usage (#15444)', () => {
        // `makeCore` derives total = prompt + candidates + thoughts, i.e. the
        // disjoint shape on which both derivations agree, so this leg needs its
        // own literal tokens: reasoning is already inside `candidates` here.
        //
        // 日本語
        // `makeCore` は total = prompt + candidates + thoughts（互いに重ならない形）として作るため、
        // どちらの計算方法でも結果が一致してしまう。そこでこのケースは専用のトークン値を直接書く:
        // ここでは推論（reasoning）トークンがすでに `candidates` に含まれている。
        // 【補足】OpenAI 形式の usage では completion_tokens（= candidates）に推論トークンが含まれるため、
        // 単純に candidates + thoughts を出力とすると二重計上になる（150,000 + 120,000 = 270,000 → $0.27）。
        // 正しくは「出力 = total − prompt」= 150,000 → $0.15 になることを検証する（Issue #15444 の回帰テスト）。
        const openAiCore: ModelMetricsCore = {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
          tokens: {
            prompt: 100_000,
            candidates: 150_000,
            total: 250_000,
            cached: 0,
            thoughts: 120_000,
            tool: 0,
          },
        };
        const { lastFrame } = renderCostTest(
          { 'qwen3-max-001': mainOnly(openAiCore) },
          // Output at $1/M makes the rendered figure exactly output / 1M.
          // （出力単価を $1/100 万にすると、表示額がちょうど「出力トークン数 / 100 万」になる）
          { 'qwen3-max-001': { outputPerMillionTokens: 1 } },
        );
        expect(lastFrame()).toContain('$0.1500');
        expect(lastFrame()).not.toContain('$0.2700');
      });

      it('should use raw model name for pricing with subagent attribution', () => {
        const core = makeCore(10, 20, 0);
        const { lastFrame } = renderCostTest(
          {
            'gemini-2.5-pro': {
              ...core,
              bySource: {
                [MAIN_SOURCE]: core,
                echoer: { ...core, tokens: { ...core.tokens } },
              },
            } as unknown as ModelMetrics,
          },
          // Pricing keyed by raw name, not "gemini-2.5-pro::echoer"
          // （単価は "gemini-2.5-pro::echoer" のような呼び出し元付きの名前ではなく、素のモデル名で引く）
          // 【補足】サブエージェント別に列が分かれても、単価設定は元のモデル名 1 つで共有されることを検証する。
          {
            'gemini-2.5-pro': {
              inputPerMillionTokens: 1,
              outputPerMillionTokens: 2,
            },
          },
        );
        expect(lastFrame()).toContain('Cost');
        expect(lastFrame()).toContain('Estimated');
      });

      it('should handle multiple models with different pricing', () => {
        const { lastFrame } = renderCostTest(
          {
            'model-a': mainOnly(makeCore(100, 200, 10)),
            'model-b': mainOnly(makeCore(50, 80, 0)),
          },
          {
            'model-a': { inputPerMillionTokens: 2, outputPerMillionTokens: 4 },
            'model-b': { inputPerMillionTokens: 1, outputPerMillionTokens: 3 },
          },
        );
        expect(lastFrame()).toContain('Cost');
      });
    });
  });
});
