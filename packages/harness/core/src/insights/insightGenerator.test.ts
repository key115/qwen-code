/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { ModelStreamRequest } from '../provider/modelStreamRequest.js';
import type { AggregatedData } from './types.js';
import { generateInsightResults } from './insightGenerator.js';

// 【補足】このファイルの役割: insights/insightGenerator.ts の generateInsightResults() の単体テスト。
// generateInsightResults() は /insights レポートの文章部分を LLM で生成する関数で、
// 集計データ（AggregatedData）を元に 6 セクションを並列生成し、最後にそれらをまとめた
// 「At a Glance（概要）」を 1 回生成する（合計 7 回の LLM 呼び出し）。
// ここでは ModelProvider の select()（モデル選択）と inference()（推論）をモックし、
// 呼び出し回数・順序・渡す引数・結果の組み立て・進捗コールバックを検証する。

// 【補足】aggregator.ts が作る集計結果の最小限のテストデータ（3 セッション分）。
// Map は Java の Map と同様のキー→値の対応。hourlyDistribution は 24 時間ごとの件数（10 時だけ 3 件）。
function makeAggregatedData(): AggregatedData {
  return {
    totalSessions: 3,
    totalMessages: 30,
    totalUserMessages: 12,
    dateRange: {
      start: Date.UTC(2026, 0, 1),
      end: Date.UTC(2026, 0, 2),
    },
    topicCounts: new Map([
      ['testing', 2],
      ['debugging', 1],
    ]),
    languageCounts: new Map([['typescript', 3]]),
    intentCounts: new Map([['fix', 2]]),
    hourlyDistribution: Array.from({ length: 24 }, (_, hour) =>
      hour === 10 ? 3 : 0,
    ),
    dailyDistribution: new Map([['2026-01-02', 3]]),
    complexityDistribution: { low: 1, medium: 1, high: 1 },
  };
}

describe('generateInsightResults', () => {
  // 【補足】各テスト後に vi.spyOn 等で差し替えたものを元に戻す。
  afterEach(() => vi.restoreAllMocks());

  // 【補足】7 セクションすべてが「select() でモデルを選んでから inference() で推論する」経路を
  // 通ることを確認するテスト。確認内容:
  //   1. select / inference がそれぞれ 7 回呼ばれ、毎回 select が先（invocationCallOrder で順序を比較）
  //   2. inference には選択したモデル・推論設定と、現在のセッション ID（'report-session'）が渡る
  //   3. 生成結果が summary / atAGlance などのフィールドに正しく入る
  //   4. 最後（7 回目）の At a Glance 生成のプロンプトに、前段の要約とトピックの結果が埋め込まれる
  //   5. 進捗コールバックが (1,7), (2,7), …, (7,7) の順で呼ばれる
  it('routes all seven report sections through select and inference with the selected model', async () => {
    const selectedModel = {
      key: 'provider-selected',
      source: 'fixture-provider',
      limits: { maxOutputTokens: 2048 },
    };
    const select = vi.fn(async () => ({
      model: selectedModel,
      config: { reasoning: { effort: 'none' } },
    }));
    // 【補足】inference() が呼ばれた順に返す LLM 応答の一覧（shift() で先頭から取り出す）。
    // 文字列はそのままテキスト、オブジェクトは JSON 文字列にして返す。
    // 順番は insightGenerator.ts 側の呼び出し順（要約→トピック→言語→活動パターン→ヒント→傾向→概要）に対応する。
    const results = [
      'summary',
      {
        topics: [
          { name: 'testing', count: 2, description: 'Focused on tests.' },
        ],
      },
      { languages: [{ name: 'typescript', count: 3, percentage: 100 }] },
      'activity patterns',
      { tips: ['Batch related fixes.'] },
      'trends',
      {
        whatsWorking: 'Consistent TypeScript work.',
        whatsHindering: 'Few sessions.',
        quickWins: ['Add focused tests.'],
        ambitiousWorkflows: ['Automate reports.'],
      },
    ];
    // 【補足】推論のモック。実際の inference() はストリーミングを開始し、completed が
    // 「最終的な応答ブロックと終了理由（stopReason）」で解決する。ここでは即座に解決させる。
    const inference = vi.fn(async (_request: ModelStreamRequest) => {
      const result = results.shift();
      return {
        completed: Promise.resolve({
          stopReason: 'end_turn',
          blocks: [
            {
              type: 'text',
              text:
                typeof result === 'string' ? result : JSON.stringify(result),
            },
          ],
        }),
      };
    });
    const modelProvider = {
      listModels: vi.fn(async () => [
        { ...selectedModel, key: 'fixture-provider/session-model' },
        selectedModel,
      ]),
      setMainModel: vi.fn(),
      select,
      inference,
    };
    // 【補足】テストに必要なメソッドだけを持つ偽の Config（`as unknown as Config` で型を合わせる）。
    const config = {
      getSessionId: () => 'report-session',
      getModelRequestIdentity: () => 'test-account',
      getModel: () => 'fixture-provider/session-model',
      isConfiguredCustomProviderModelKey: () => true,
      getModelProviderManager: () => modelProvider,
    } as unknown as Config;
    const progress = vi.fn();
    const result = await generateInsightResults(
      makeAggregatedData(),
      config,
      new AbortController().signal,
      progress,
    );
    expect(select).toHaveBeenCalledTimes(7);
    expect(inference).toHaveBeenCalledTimes(7);
    for (let i = 0; i < 7; i++) {
      expect(select.mock.calls[i]).toEqual([{ purpose: 'insights' }]);
      expect(select.mock.invocationCallOrder[i]).toBeLessThan(
        inference.mock.invocationCallOrder[i],
      );
      expect(inference.mock.calls[i][0]).toMatchObject({
        resolution: {
          model: selectedModel,
          config: { reasoning: { effort: 'none' } },
        },
        qoder: { identity: { sessionId: 'report-session' } },
      });
    }
    expect(result.summary).toBe('summary');
    expect(result.atAGlance.quickWins).toEqual(['Add focused tests.']);
    expect(inference.mock.calls[6][0].prompt.messages[1].content).toContain(
      'SUMMARY:\nsummary',
    );
    expect(inference.mock.calls[6][0].prompt.messages[1].content).toContain(
      'TOP TOPICS:\n- testing: Focused on tests.',
    );
    expect(progress.mock.calls).toEqual(
      Array.from({ length: 7 }, (_, i) => [i + 1, 7]),
    );
  });
});
