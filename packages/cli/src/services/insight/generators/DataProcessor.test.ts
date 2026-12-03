/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DataProcessor } from './DataProcessor.js';
import { dayKey } from '../dates.js';
import type { Config, ChatRecord } from '@qwen-code/qwen-code-core';
import type {
  InsightData,
  SessionFacets,
} from '../types/StaticInsightTypes.js';

// 【補足】このファイルの役割: DataProcessor（./DataProcessor.ts）の単体テスト。DataProcessor は /insight レポートの
// データ集計の中核で、StaticInsightGenerator.generateStaticInsight() から generateInsights() が呼ばれる。処理の流れ:
//   1. scanChatFiles: ~/.qwen/projects/<プロジェクト>/chats/*.jsonl（セッションの会話記録）を探す
//   2. generateMetrics: 定量指標（メッセージ数、ヒートマップ、連続日数 streak、活動時間帯、ツール使用数、変更行数）を集計
//   3. generateFacets / analyzeSession: 各セッションを LLM に分析させ「facets」（目的・結果・満足度・摩擦など）を得る
//      （facets は facets ディレクトリに JSON でキャッシュし、次回は再利用する）
//   4. aggregateFacetsData / generateQualitativeInsights: facets を集約し、LLM にセクションごとの定性分析を書かせる
// テストでは private メソッドを `as unknown as { メソッド名(...): ... }` で型を付け替えて直接呼ぶ
// （TypeScript の private はコンパイル時だけの制約なので、実行時には呼べる）。
// LLM の出力は信用できない入力として扱い、不正な値を正規化（normalize）することも重要な検証対象。

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
}));
const mockRunSideQuery = vi.hoisted(() => vi.fn());
// 【補足】runSideQuery は core の「本筋の会話とは別に LLM へ単発の問い合わせをする」関数。
// DataProcessor はこれで LLM に JSON を生成させる。テストでは mockGenerateJson に転送して結果を制御する。

// Mock dependencies
// 依存モジュールをモックする
// 【補足】core はほぼ本物（importActual）を使い、JSONL 読み込み（read）・デバッグロガー・runSideQuery だけ差し替える。
// fs/promises は全面的にモックし、実ファイルシステムには触れない。
vi.mock('@qwen-code/qwen-code-core', async () => {
  const actual = await vi.importActual<
    typeof import('@qwen-code/qwen-code-core')
  >('@qwen-code/qwen-code-core');
  return {
    ...actual,
    read: vi.fn(),
    createDebugLogger: vi.fn(() => mockLogger),
    runSideQuery: mockRunSideQuery,
  };
});

vi.mock('fs/promises', () => ({
  default: {
    readdir: vi.fn(),
    stat: vi.fn(),
    readFile: vi.fn(),
    writeFile: vi.fn(),
  },
}));

import fs from 'fs/promises';
import { read as readJsonlFile } from '@qwen-code/qwen-code-core';

// 【補足】vi.mocked() は型だけを「モック関数の型」に付け替えるヘルパー（mockResolvedValue 等を型安全に呼べる）。
const mockedFs = vi.mocked(fs);
const mockedReadJsonlFile = vi.mocked(readJsonlFile);

describe('DataProcessor', () => {
  let mockConfig: Config;
  let dataProcessor: DataProcessor;
  let mockGenerateJson: ReturnType<typeof vi.fn>;

  // 【補足】各テストの前に、LLM 呼び出し（generateJson / runSideQuery）のモックと、モデル名 'test-model' を返す
  // 最小限の Config を用意して DataProcessor を作り直す。
  beforeEach(() => {
    vi.clearAllMocks();

    mockGenerateJson = vi.fn();
    mockRunSideQuery.mockImplementation((_config, request) =>
      mockGenerateJson(request),
    );
    mockConfig = {
      getBaseLlmClient: vi.fn(() => ({
        generateJson: mockGenerateJson,
      })),
      getModel: vi.fn(() => 'test-model'),
    } as unknown as Config;

    dataProcessor = new DataProcessor(mockConfig);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】formatRecordsForAnalysis: セッションの会話記録（ChatRecord の配列）を、LLM に分析させるための
  // 人間が読める台本形式（`[User]: ...` / `[Assistant]: ...` / `[Tool: 名前]`）のテキストに変換する。
  // 余計な情報（フックが注入した文脈など）を混ぜると分析結果が歪むため、何を含め何を除くかを検証する。
  describe('formatRecordsForAnalysis', () => {
    it('should format empty records array', () => {
      const records: ChatRecord[] = [];
      const result = (
        dataProcessor as unknown as {
          formatRecordsForAnalysis(records: ChatRecord[]): string;
        }
      ).formatRecordsForAnalysis(records);
      expect(result).toContain('Session: unknown');
      expect(result).toContain('Duration: 0 turns');
    });

    it('should format user messages correctly', () => {
      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'user',
          message: {
            role: 'user',
            parts: [{ text: 'Hello, world!' }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          formatRecordsForAnalysis(records: ChatRecord[]): string;
        }
      ).formatRecordsForAnalysis(records);
      expect(result).toContain('Session: test-session');
      expect(result).toContain('[User]: Hello, world!');
    });

    // 【補足】UserPromptSubmit フックが追加した文脈（<qwen:user-prompt-submit-context> タグ）や @file 展開後の
    // プロンプトではなく、ユーザーが実際に入力した表示用テキスト（systemPayload.displayText）を使うこと。
    it('should analyze clean user display text instead of hook context', () => {
      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'user',
          message: {
            role: 'user',
            parts: [
              { text: 'expanded model prompt' },
              {
                text: [
                  '<qwen:user-prompt-submit-context>',
                  'hook-only context',
                  '</qwen:user-prompt-submit-context>',
                ].join('\n'),
              },
            ],
          },
          systemPayload: {
            displayText: 'raw @file prompt',
            hookContext: 'hook-only context',
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          formatRecordsForAnalysis(records: ChatRecord[]): string;
        }
      ).formatRecordsForAnalysis(records);

      expect(result).toContain('[User]: raw @file prompt');
      expect(result).not.toContain('hook-only context');
    });

    // 【補足】通知（subtype: 'notification'。例: バックグラウンドエージェントの完了通知）は逆に、
    // 画面表示用のラベルではなくモデルに渡した本文を使うこと（内容が分析に必要なため）。
    it('should keep notification model text instead of its display label', () => {
      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'user',
          subtype: 'notification',
          message: {
            role: 'user',
            parts: [{ text: 'notification model text' }],
          },
          systemPayload: { displayText: 'Background agent completed' },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          formatRecordsForAnalysis(records: ChatRecord[]): string;
        }
      ).formatRecordsForAnalysis(records);

      expect(result).toContain('[User]: notification model text');
      expect(result).not.toContain('Background agent completed');
    });

    // 【補足】systemPayload（メタデータ）が無い古い記録でも、最後のパートがフック文脈のタグだけで構成されて
    // いれば取り除くこと。
    it('should strip a complete final tag-only context part without metadata', () => {
      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'user',
          message: {
            role: 'user',
            parts: [
              { text: 'user prompt' },
              {
                text: [
                  '<qwen:user-prompt-submit-context>',
                  'hook-only context',
                  '</qwen:user-prompt-submit-context>',
                ].join('\n'),
              },
            ],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          formatRecordsForAnalysis(records: ChatRecord[]): string;
        }
      ).formatRecordsForAnalysis(records);

      expect(result).toContain('[User]: user prompt');
      expect(result).not.toContain('hook-only context');
    });

    it('should format assistant text messages correctly', () => {
      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'assistant',
          message: {
            role: 'assistant',
            parts: [{ text: 'I can help you with that.' }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          formatRecordsForAnalysis(records: ChatRecord[]): string;
        }
      ).formatRecordsForAnalysis(records);
      expect(result).toContain('[Assistant]: I can help you with that.');
    });

    it('should format function calls correctly', () => {
      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'assistant',
          message: {
            role: 'assistant',
            parts: [{ functionCall: { name: 'read_file', args: {} } }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          formatRecordsForAnalysis(records: ChatRecord[]): string;
        }
      ).formatRecordsForAnalysis(records);
      expect(result).toContain('[Tool: read_file]');
    });

    it('should handle multiple message parts', () => {
      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'assistant',
          message: {
            role: 'assistant',
            parts: [
              { text: 'Let me check that.' },
              { functionCall: { name: 'search', args: {} } },
            ],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          formatRecordsForAnalysis(records: ChatRecord[]): string;
        }
      ).formatRecordsForAnalysis(records);
      expect(result).toContain('[Assistant]: Let me check that.');
      expect(result).toContain('[Tool: search]');
    });

    // 【補足】parts が無いメッセージは空の `[Assistant]:` 行を出さずに読み飛ばすこと。
    it('should handle messages without parts', () => {
      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'assistant',
          message: {
            role: 'assistant',
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          formatRecordsForAnalysis(records: ChatRecord[]): string;
        }
      ).formatRecordsForAnalysis(records);
      expect(result).not.toContain('[Assistant]:');
    });
  });

  // 【補足】calculateStreaks: 活動した日の日キー（'YYYY-MM-DD'）の一覧から、連続日数（streak）を求める。
  // longestStreak は過去最長の連続日数、currentStreak は「今日または昨日で終わる」連続日数。
  // 今日の日付に依存するテストは、relKey(n)（n 日前の日キー）で相対的に日付を作り、実行日に左右されないようにしている。
  describe('calculateStreaks', () => {
    it('should return zero streaks for empty dates array', () => {
      const result = (
        dataProcessor as unknown as {
          calculateStreaks(dates: string[]): {
            currentStreak: number;
            longestStreak: number;
            dates: string[];
          };
        }
      ).calculateStreaks([]);
      expect(result.currentStreak).toBe(0);
      expect(result.longestStreak).toBe(0);
      expect(result.dates).toEqual([]);
    });

    it('reports a historical single date as longest 1 with no current streak', () => {
      const result = (
        dataProcessor as unknown as {
          calculateStreaks(dates: string[]): {
            currentStreak: number;
            longestStreak: number;
            dates: string[];
          };
        }
      ).calculateStreaks(['2025-01-15']);
      // #6835: `currentStreak` means "the streak ending today or
      // yesterday" — a months-old date is not a current streak.
      // #6835: `currentStreak` は「今日または昨日で終わる連続日数」を意味する。何か月も前の日付は現在の連続ではない。
      expect(result.currentStreak).toBe(0);
      expect(result.longestStreak).toBe(1);
    });

    it('keeps longestStreak for a historical run but zeroes currentStreak', () => {
      const dates = ['2025-01-15', '2025-01-16', '2025-01-17'];
      const result = (
        dataProcessor as unknown as {
          calculateStreaks(dates: string[]): {
            currentStreak: number;
            longestStreak: number;
            dates: string[];
          };
        }
      ).calculateStreaks(dates);
      expect(result.currentStreak).toBe(0);
      expect(result.longestStreak).toBe(3);
    });

    it('reports the trailing run as current when it ends today', () => {
      const relKey = (daysAgo: number) => {
        const d = new Date();
        d.setDate(d.getDate() - daysAgo);
        return dayKey(d);
      };
      const result = (
        dataProcessor as unknown as {
          calculateStreaks(dates: string[]): {
            currentStreak: number;
            longestStreak: number;
          };
        }
      ).calculateStreaks([relKey(2), relKey(1), relKey(0)]);
      expect(result.currentStreak).toBe(3);
      expect(result.longestStreak).toBe(3);
    });

    // 【補足】昨日で終わっていても現在の連続とみなす（今日まだ作業していないだけかもしれないため）。
    it('still counts a streak ending yesterday as current', () => {
      const relKey = (daysAgo: number) => {
        const d = new Date();
        d.setDate(d.getDate() - daysAgo);
        return dayKey(d);
      };
      const result = (
        dataProcessor as unknown as {
          calculateStreaks(dates: string[]): {
            currentStreak: number;
            longestStreak: number;
          };
        }
      ).calculateStreaks([relKey(3), relKey(2), relKey(1)]);
      expect(result.currentStreak).toBe(3);
    });

    it('zeroes currentStreak once the trailing run ended two days ago', () => {
      const relKey = (daysAgo: number) => {
        const d = new Date();
        d.setDate(d.getDate() - daysAgo);
        return dayKey(d);
      };
      const result = (
        dataProcessor as unknown as {
          calculateStreaks(dates: string[]): {
            currentStreak: number;
            longestStreak: number;
          };
        }
      ).calculateStreaks([relKey(4), relKey(3), relKey(2)]);
      expect(result.currentStreak).toBe(0);
      expect(result.longestStreak).toBe(3);
    });

    it('should handle non-consecutive dates', () => {
      const dates = ['2025-01-15', '2025-01-17', '2025-01-18'];
      const result = (
        dataProcessor as unknown as {
          calculateStreaks(dates: string[]): {
            currentStreak: number;
            longestStreak: number;
            dates: string[];
          };
        }
      ).calculateStreaks(dates);
      expect(result.longestStreak).toBe(2); // Jan 17-18 （1 月 17〜18 日）
    });

    it('should sort dates before calculating streaks', () => {
      const dates = ['2025-01-18', '2025-01-15', '2025-01-16', '2025-01-17'];
      const result = (
        dataProcessor as unknown as {
          calculateStreaks(dates: string[]): {
            currentStreak: number;
            longestStreak: number;
            dates: string[];
          };
        }
      ).calculateStreaks(dates);
      expect(result.longestStreak).toBe(4);
    });

    // 【補足】同じ日が重複していても例外にならないこと（同じ日は 1 日として数えるのが期待値）。
    it('should handle duplicate dates', () => {
      const dates = ['2025-01-15', '2025-01-15', '2025-01-16'];
      const result = (
        dataProcessor as unknown as {
          calculateStreaks(dates: string[]): {
            currentStreak: number;
            longestStreak: number;
            dates: string[];
          };
        }
      ).calculateStreaks(dates);
      expect(result.longestStreak).toBeGreaterThanOrEqual(1);
    });
  });

  // 【補足】aggregateFacetsData: 全セッションの facets を合算し、満足度・摩擦（friction）・主な成功要因・結果・
  // 目的カテゴリごとの件数を集計する。結果はレポートのグラフや、定性分析プロンプトのデータになる。
  describe('aggregateFacetsData', () => {
    it('should return empty aggregates for empty facets array', () => {
      const result = (
        dataProcessor as unknown as {
          aggregateFacetsData(facets: SessionFacets[]): {
            satisfactionAgg: Record<string, number>;
            frictionAgg: Record<string, number>;
            primarySuccessAgg: Record<string, number>;
            outcomesAgg: Record<string, number>;
            goalsAgg: Record<string, number>;
          };
        }
      ).aggregateFacetsData([]);
      expect(result.satisfactionAgg).toEqual({});
      expect(result.frictionAgg).toEqual({});
      expect(result.primarySuccessAgg).toEqual({});
      expect(result.outcomesAgg).toEqual({});
      expect(result.goalsAgg).toEqual({});
    });

    it('should aggregate satisfaction counts', () => {
      const facets: SessionFacets[] = [
        {
          session_id: 's1',
          underlying_goal: 'test',
          goal_categories: {},
          outcome: 'fully_achieved',
          user_satisfaction_counts: { satisfied: 2, neutral: 1 },
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Test summary',
        },
        {
          session_id: 's2',
          underlying_goal: 'test2',
          goal_categories: {},
          outcome: 'mostly_achieved',
          user_satisfaction_counts: { satisfied: 1, frustrated: 2 },
          Qwen_helpfulness: 'moderately_helpful',
          session_type: 'multi_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Test summary 2',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          aggregateFacetsData(facets: SessionFacets[]): {
            satisfactionAgg: Record<string, number>;
          };
        }
      ).aggregateFacetsData(facets);
      expect(result.satisfactionAgg).toEqual({
        satisfied: 3,
        neutral: 1,
        frustrated: 2,
      });
    });

    // 【補足】LLM が返した件数に 0・NaN・Infinity が混じっていても、集計から除外すること（グラフが壊れないように）。
    it('should ignore zero and non-finite count values', () => {
      const facets = [
        {
          session_id: 's1',
          underlying_goal: 'test',
          goal_categories: { coding: 0, debugging: Number.NaN, testing: 2 },
          outcome: 'fully_achieved',
          user_satisfaction_counts: { satisfied: 0, happy: 1 },
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: { slow_response: Number.POSITIVE_INFINITY },
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Test summary',
        },
      ] as unknown as SessionFacets[];

      const result = (
        dataProcessor as unknown as {
          aggregateFacetsData(facets: SessionFacets[]): {
            satisfactionAgg: Record<string, number>;
            frictionAgg: Record<string, number>;
            goalsAgg: Record<string, number>;
          };
        }
      ).aggregateFacetsData(facets);

      expect(result.satisfactionAgg).toEqual({ happy: 1 });
      expect(result.frictionAgg).toEqual({});
      expect(result.goalsAgg).toEqual({ testing: 2 });
    });

    // 【補足】件数オブジェクトが null などの不正な形でも落ちないこと。結果（outcome）が null なら
    // 'unclear_from_transcript'（記録からは判断できない）として数える。
    it('should ignore malformed count objects when aggregating facets', () => {
      const facets = [
        {
          session_id: 's1',
          underlying_goal: 'test',
          goal_categories: null,
          outcome: null,
          user_satisfaction_counts: null,
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: null,
          friction_detail: '',
          primary_success: null,
          brief_summary: 'Test summary',
        },
      ] as unknown as SessionFacets[];

      const result = (
        dataProcessor as unknown as {
          aggregateFacetsData(facets: SessionFacets[]): {
            satisfactionAgg: Record<string, number>;
            frictionAgg: Record<string, number>;
            primarySuccessAgg: Record<string, number>;
            outcomesAgg: Record<string, number>;
            goalsAgg: Record<string, number>;
          };
        }
      ).aggregateFacetsData(facets);

      expect(result.satisfactionAgg).toEqual({});
      expect(result.frictionAgg).toEqual({});
      expect(result.primarySuccessAgg).toEqual({});
      expect(result.goalsAgg).toEqual({});
      expect(result.outcomesAgg).toEqual({
        unclear_from_transcript: 1,
      });
    });

    it('should aggregate friction counts', () => {
      const facets: SessionFacets[] = [
        {
          session_id: 's1',
          underlying_goal: 'test',
          goal_categories: {},
          outcome: 'fully_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: { slow_response: 1, unclear_answer: 2 },
          friction_detail: 'Some friction',
          primary_success: 'none',
          brief_summary: 'Test summary',
        },
        {
          session_id: 's2',
          underlying_goal: 'test2',
          goal_categories: {},
          outcome: 'mostly_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'moderately_helpful',
          session_type: 'multi_task',
          friction_counts: { slow_response: 2 },
          friction_detail: 'More friction',
          primary_success: 'none',
          brief_summary: 'Test summary 2',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          aggregateFacetsData(facets: SessionFacets[]): {
            frictionAgg: Record<string, number>;
          };
        }
      ).aggregateFacetsData(facets);
      expect(result.frictionAgg).toEqual({
        slow_response: 3,
        unclear_answer: 2,
      });
    });

    // 【補足】主な成功要因が 'none'（特になし）のセッションは集計に含めないこと。
    it('should aggregate primary success excluding none', () => {
      const facets: SessionFacets[] = [
        {
          session_id: 's1',
          underlying_goal: 'test',
          goal_categories: {},
          outcome: 'fully_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'correct_code_edits',
          brief_summary: 'Test summary',
        },
        {
          session_id: 's2',
          underlying_goal: 'test2',
          goal_categories: {},
          outcome: 'mostly_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'moderately_helpful',
          session_type: 'multi_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Test summary 2',
        },
        {
          session_id: 's3',
          underlying_goal: 'test3',
          goal_categories: {},
          outcome: 'partially_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'slightly_helpful',
          session_type: 'exploration',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'good_explanations',
          brief_summary: 'Test summary 3',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          aggregateFacetsData(facets: SessionFacets[]): {
            primarySuccessAgg: Record<string, number>;
          };
        }
      ).aggregateFacetsData(facets);
      expect(result.primarySuccessAgg).toEqual({
        correct_code_edits: 1,
        good_explanations: 1,
      });
      expect(result.primarySuccessAgg['none']).toBeUndefined();
    });

    it('should aggregate outcomes', () => {
      const facets: SessionFacets[] = [
        {
          session_id: 's1',
          underlying_goal: 'test',
          goal_categories: {},
          outcome: 'fully_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Test summary',
        },
        {
          session_id: 's2',
          underlying_goal: 'test2',
          goal_categories: {},
          outcome: 'fully_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'moderately_helpful',
          session_type: 'multi_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Test summary 2',
        },
        {
          session_id: 's3',
          underlying_goal: 'test3',
          goal_categories: {},
          outcome: 'partially_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'slightly_helpful',
          session_type: 'exploration',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Test summary 3',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          aggregateFacetsData(facets: SessionFacets[]): {
            outcomesAgg: Record<string, number>;
          };
        }
      ).aggregateFacetsData(facets);
      expect(result.outcomesAgg).toEqual({
        fully_achieved: 2,
        partially_achieved: 1,
      });
    });

    it('should aggregate goal categories', () => {
      const facets: SessionFacets[] = [
        {
          session_id: 's1',
          underlying_goal: 'test',
          goal_categories: { coding: 2, debugging: 1 },
          outcome: 'fully_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Test summary',
        },
        {
          session_id: 's2',
          underlying_goal: 'test2',
          goal_categories: { coding: 1, refactoring: 3 },
          outcome: 'mostly_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'moderately_helpful',
          session_type: 'multi_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Test summary 2',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          aggregateFacetsData(facets: SessionFacets[]): {
            goalsAgg: Record<string, number>;
          };
        }
      ).aggregateFacetsData(facets);
      expect(result.goalsAgg).toEqual({
        coding: 3,
        debugging: 1,
        refactoring: 3,
      });
    });
  });

  // 【補足】analyzeSession: 1 セッション分の会話記録を LLM に渡し、JSON スキーマ付きで facets を生成させる。
  // LLM の出力は形式が崩れることがあるため、正規化（前後空白の除去、未知の列挙値を既定値に置換、
  // 大文字小文字違いを正規の値に統一、null を空に）を行う。失敗時は例外ではなく null を返す。
  describe('analyzeSession', () => {
    it('should return null for empty records', async () => {
      const result = await (
        dataProcessor as unknown as {
          analyzeSession(records: ChatRecord[]): Promise<SessionFacets | null>;
        }
      ).analyzeSession([]);
      expect(result).toBeNull();
    });

    it('should analyze session and return facets', async () => {
      const mockFacet = {
        underlying_goal: 'Test goal',
        goal_categories: { coding: 1 },
        outcome: 'fully_achieved',
        user_satisfaction_counts: { satisfied: 1 },
        Qwen_helpfulness: 'very_helpful',
        session_type: 'single_task',
        friction_counts: {},
        friction_detail: '',
        primary_success: 'correct_code_edits',
        brief_summary: 'Test summary',
      };

      mockGenerateJson.mockResolvedValue(mockFacet);

      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'user',
          message: {
            role: 'user',
            parts: [{ text: 'Help me with code' }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      const result = await (
        dataProcessor as unknown as {
          analyzeSession(records: ChatRecord[]): Promise<SessionFacets | null>;
        }
      ).analyzeSession(records);

      expect(result).not.toBeNull();
      expect(result?.session_id).toBe('test-session');
      expect(result?.underlying_goal).toBe('Test goal');
      expect(mockGenerateJson).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'test-model',
          schema: expect.any(Object),
        }),
      );
    });

    // 【補足】不正な値の正規化の例: outcome: null → 'unclear_from_transcript'、Qwen_helpfulness: 'invalid' →
    // 'moderately_helpful'（未知の値はデバッグログに記録）、session_type: null → 'single_task'、件数 null → {}。
    it('should normalize malformed LLM facet fields', async () => {
      mockGenerateJson.mockResolvedValue({
        underlying_goal: ' Test goal ',
        goal_categories: { coding: 1 },
        outcome: null,
        user_satisfaction_counts: null,
        Qwen_helpfulness: 'invalid',
        session_type: null,
        friction_counts: null,
        friction_detail: null,
        primary_success: null,
        brief_summary: ' Test summary ',
      });

      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'user',
          message: {
            role: 'user',
            parts: [{ text: 'Help me with code' }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      const result = await (
        dataProcessor as unknown as {
          analyzeSession(records: ChatRecord[]): Promise<SessionFacets | null>;
        }
      ).analyzeSession(records);

      expect(result).toEqual({
        session_id: 'test-session',
        underlying_goal: 'Test goal',
        goal_categories: { coding: 1 },
        outcome: 'unclear_from_transcript',
        user_satisfaction_counts: {},
        Qwen_helpfulness: 'moderately_helpful',
        session_type: 'single_task',
        friction_counts: {},
        friction_detail: '',
        primary_success: 'none',
        brief_summary: 'Test summary',
      });
      expect(mockLogger.debug).toHaveBeenCalledWith(
        'Normalized unknown insight enum value "invalid" to fallback "moderately_helpful"',
      );
    });

    it('should normalize case-variant LLM facet fields to canonical values', async () => {
      mockGenerateJson.mockResolvedValue({
        underlying_goal: 'Test goal',
        goal_categories: { coding: 1 },
        outcome: 'FULLY_ACHIEVED',
        user_satisfaction_counts: null,
        Qwen_helpfulness: 'Very_Helpful',
        session_type: 'Multi_Task',
        friction_counts: null,
        friction_detail: null,
        primary_success: null,
        brief_summary: 'Test summary',
      });

      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'user',
          message: {
            role: 'user',
            parts: [{ text: 'Help me with code' }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      const result = await (
        dataProcessor as unknown as {
          analyzeSession(records: ChatRecord[]): Promise<SessionFacets | null>;
        }
      ).analyzeSession(records);

      expect(result).toEqual({
        session_id: 'test-session',
        underlying_goal: 'Test goal',
        goal_categories: { coding: 1 },
        outcome: 'fully_achieved',
        user_satisfaction_counts: {},
        Qwen_helpfulness: 'very_helpful',
        session_type: 'multi_task',
        friction_counts: {},
        friction_detail: '',
        primary_success: 'none',
        brief_summary: 'Test summary',
      });
    });

    // 【補足】LLM が空のオブジェクトを返したら、分析できなかったとして null を返す。
    it('should return null when LLM returns empty result', async () => {
      mockGenerateJson.mockResolvedValue({});

      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'user',
          message: {
            role: 'user',
            parts: [{ text: 'Help' }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      const result = await (
        dataProcessor as unknown as {
          analyzeSession(records: ChatRecord[]): Promise<SessionFacets | null>;
        }
      ).analyzeSession(records);

      expect(result).toBeNull();
    });

    // 【補足】LLM 呼び出しが失敗しても例外を投げず null を返す（1 セッションの失敗でレポート全体を止めない）。
    it('should handle LLM errors gracefully', async () => {
      mockGenerateJson.mockRejectedValue(new Error('LLM Error'));

      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'user',
          message: {
            role: 'user',
            parts: [{ text: 'Help' }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      const result = await (
        dataProcessor as unknown as {
          analyzeSession(records: ChatRecord[]): Promise<SessionFacets | null>;
        }
      ).analyzeSession(records);

      expect(result).toBeNull();
    });
  });

  // 【補足】scanChatFiles: baseDir（~/.qwen/projects）配下の各プロジェクトの chats ディレクトリから
  // 会話記録の .jsonl ファイルを集め、パスと更新時刻（mtime）を返す。fs.readdir / fs.stat はパスに応じて
  // 返す値を変えるモック（mockImplementation）で、仮想的なディレクトリ構造を再現している。
  describe('scanChatFiles', () => {
    // 【補足】ENOENT（ファイル/ディレクトリが存在しない）は「まだ記録が無い」とみなし、空配列を返す。
    it('should return empty array when base directory does not exist', async () => {
      const error = new Error('Directory not found') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      mockedFs.readdir.mockRejectedValue(error);

      const result = await (
        dataProcessor as unknown as {
          scanChatFiles(
            baseDir: string,
          ): Promise<Array<{ path: string; mtime: number }>>;
        }
      ).scanChatFiles('/nonexistent');

      expect(result).toEqual([]);
    });

    it('should scan project directories and find chat files', async () => {
      mockedFs.readdir.mockResolvedValueOnce([
        'project1',
        'project2',
      ] as unknown as Awaited<ReturnType<typeof fs.readdir>>);

      mockedFs.stat.mockImplementation((path) => {
        const pathStr = String(path);
        if (pathStr.includes('project1') || pathStr.includes('project2')) {
          return Promise.resolve({
            isDirectory: () => true,
            mtimeMs: 1234567890,
          } as Awaited<ReturnType<typeof fs.stat>>);
        }
        if (pathStr.endsWith('.jsonl')) {
          return Promise.resolve({
            isDirectory: () => false,
            mtimeMs: 1234567890,
          } as Awaited<ReturnType<typeof fs.stat>>);
        }
        throw new Error('Unexpected path');
      });

      mockedFs.readdir.mockImplementation((path) => {
        const pathStr = String(path);
        if (pathStr.endsWith('chats')) {
          if (pathStr.includes('project1')) {
            return Promise.resolve([
              'chat1.jsonl',
              'chat2.jsonl',
            ] as unknown as Awaited<ReturnType<typeof fs.readdir>>);
          }
          if (pathStr.includes('project2')) {
            return Promise.resolve(['chat3.jsonl'] as unknown as Awaited<
              ReturnType<typeof fs.readdir>
            >);
          }
        }
        return Promise.resolve(
          [] as unknown as Awaited<ReturnType<typeof fs.readdir>>,
        );
      });

      const result = await (
        dataProcessor as unknown as {
          scanChatFiles(
            baseDir: string,
          ): Promise<Array<{ path: string; mtime: number }>>;
        }
      ).scanChatFiles('/base');

      expect(result).toHaveLength(3);
      const paths = result.map((r) => r.path);
      expect(paths.some((p) => p.includes('chat1.jsonl'))).toBe(true);
      expect(paths.some((p) => p.includes('chat2.jsonl'))).toBe(true);
      expect(paths.some((p) => p.includes('chat3.jsonl'))).toBe(true);
    });

    // 【補足】<セッション ID>.ledger.jsonl は会話記録の横に置かれる補助ファイル（sidecar）で、会話そのものではない。
    // 同じ .jsonl 拡張子でも分析対象から除外すること。
    it('should skip prompt terminal ledger sidecars when scanning chat files', async () => {
      mockedFs.readdir.mockResolvedValueOnce(['project1'] as unknown as Awaited<
        ReturnType<typeof fs.readdir>
      >);

      mockedFs.stat.mockImplementation((path) => {
        const pathStr = String(path);
        if (pathStr.includes('project1') && !pathStr.includes('chats')) {
          return Promise.resolve({
            isDirectory: () => true,
            mtimeMs: 1234567890,
          } as Awaited<ReturnType<typeof fs.stat>>);
        }
        if (pathStr.endsWith('.jsonl')) {
          return Promise.resolve({
            isDirectory: () => false,
            mtimeMs: 1234567890,
          } as Awaited<ReturnType<typeof fs.stat>>);
        }
        throw new Error('Unexpected path: ' + pathStr);
      });

      const sessionId = '550e8400-e29b-41d4-a716-446655440000';
      mockedFs.readdir.mockImplementation((path) => {
        const pathStr = String(path);
        if (pathStr.endsWith('chats')) {
          return Promise.resolve([
            `${sessionId}.jsonl`,
            `${sessionId}.ledger.jsonl`,
          ] as unknown as Awaited<ReturnType<typeof fs.readdir>>);
        }
        return Promise.resolve(
          [] as unknown as Awaited<ReturnType<typeof fs.readdir>>,
        );
      });

      const result = await (
        dataProcessor as unknown as {
          scanChatFiles(
            baseDir: string,
          ): Promise<Array<{ path: string; mtime: number }>>;
        }
      ).scanChatFiles('/base');

      // The ledger sidecar is not a transcript: only the real session
      // JSONL may be selected.
      // ledger の補助ファイル（sidecar）は会話記録（transcript）ではない。本物のセッションの JSONL だけが選ばれること。
      expect(result).toHaveLength(1);
      expect(result[0].path).toContain(`${sessionId}.jsonl`);
      expect(result[0].path).not.toContain('.ledger.jsonl');
    });

    // 【補足】chats ディレクトリが無いプロジェクトは読み飛ばし、他のプロジェクトのファイルは集めること。
    it('should skip projects without chats directory', async () => {
      mockedFs.readdir.mockResolvedValueOnce([
        'project1',
        'project2',
      ] as unknown as Awaited<ReturnType<typeof fs.readdir>>);

      mockedFs.stat.mockImplementation((path) => {
        const pathStr = String(path);
        if (pathStr.includes('project1') || pathStr.includes('project2')) {
          return Promise.resolve({ isDirectory: () => true } as Awaited<
            ReturnType<typeof fs.stat>
          >);
        }
        if (pathStr.endsWith('.jsonl')) {
          return Promise.resolve({
            isDirectory: () => false,
            mtimeMs: 1234567890,
          } as Awaited<ReturnType<typeof fs.stat>>);
        }
        throw new Error('Unexpected path');
      });

      const error = new Error('No chats dir') as NodeJS.ErrnoException;
      error.code = 'ENOENT';

      mockedFs.readdir.mockImplementation((path) => {
        const pathStr = String(path);
        if (pathStr.endsWith('chats')) {
          if (pathStr.includes('project1')) {
            return Promise.resolve(['chat1.jsonl'] as unknown as Awaited<
              ReturnType<typeof fs.readdir>
            >);
          }
          if (pathStr.includes('project2')) {
            return Promise.reject(error);
          }
        }
        return Promise.resolve(
          [] as unknown as Awaited<ReturnType<typeof fs.readdir>>,
        );
      });

      const result = await (
        dataProcessor as unknown as {
          scanChatFiles(
            baseDir: string,
          ): Promise<Array<{ path: string; mtime: number }>>;
        }
      ).scanChatFiles('/base');

      expect(result).toHaveLength(1);
      expect(result[0].path).toContain('chat1.jsonl');
    });

    it('should handle file stat errors gracefully', async () => {
      mockedFs.readdir.mockResolvedValueOnce(['project1'] as unknown as Awaited<
        ReturnType<typeof fs.readdir>
      >);

      mockedFs.stat.mockImplementation((path) => {
        const pathStr = String(path);
        if (pathStr.includes('project1') && !pathStr.includes('chats')) {
          return Promise.resolve({ isDirectory: () => true } as Awaited<
            ReturnType<typeof fs.stat>
          >);
        }
        if (pathStr.endsWith('chat1.jsonl')) {
          return Promise.reject(new Error('Stat failed'));
        }
        throw new Error('Unexpected path: ' + pathStr);
      });

      mockedFs.readdir.mockImplementation((path) => {
        const pathStr = String(path);
        if (pathStr.endsWith('chats')) {
          return Promise.resolve(['chat1.jsonl'] as unknown as Awaited<
            ReturnType<typeof fs.readdir>
          >);
        }
        return Promise.resolve(
          [] as unknown as Awaited<ReturnType<typeof fs.readdir>>,
        );
      });

      const result = await (
        dataProcessor as unknown as {
          scanChatFiles(
            baseDir: string,
          ): Promise<Array<{ path: string; mtime: number }>>;
        }
      ).scanChatFiles('/base');

      // When stat fails for a file, it should be skipped but not crash
      // ファイルの stat に失敗したら、そのファイルは読み飛ばし、処理全体は落とさない
      expect(result).toEqual([]);
    });
  });

  // 【補足】generateMetrics: 会話記録ファイルを読み（readJsonlFile はモック）、定量指標を集計する。
  describe('generateMetrics', () => {
    // 【補足】メッセージ数はユーザーとアシスタントのテキストメッセージを数え（system の slash_command や
    // ツール呼び出しだけの応答は数えない）、ヒートマップ・活動時間帯・ツール上位などが揃うこと。
    it('should generate metrics from chat files', async () => {
      const mockRecords: ChatRecord[] = [
        {
          sessionId: 'session1',
          timestamp: '2025-01-15T10:00:00Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'Hello' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
        {
          sessionId: 'session1',
          timestamp: '2025-01-15T10:01:00Z',
          type: 'system',
          subtype: 'slash_command',
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
        {
          sessionId: 'session1',
          timestamp: '2025-01-15T10:05:00Z',
          type: 'assistant',
          message: { role: 'assistant', parts: [{ text: 'Hi' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
        {
          sessionId: 'session1',
          timestamp: '2025-01-15T10:06:00Z',
          type: 'assistant',
          message: {
            role: 'assistant',
            parts: [{ functionCall: { name: 'read_file', args: {} } }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      mockedReadJsonlFile.mockResolvedValue(mockRecords);

      const files = [{ path: '/test/chat.jsonl', mtime: 1234567890 }];
      const result = await (
        dataProcessor as unknown as {
          generateMetrics(
            files: Array<{ path: string; mtime: number }>,
          ): Promise<unknown>;
        }
      ).generateMetrics(files);

      expect(result).toMatchObject({
        totalMessages: 2,
        totalSessions: 1,
        heatmap: expect.any(Object),
        activeHours: expect.any(Object),
        topTools: expect.any(Array),
      });
    });

    // 【補足】Code Mode では exec ツールの中から他のツールが呼ばれ、その結果も記録に残る
    // （subtype: 'code_mode_tool_result'、callId は 'outer:code:1' のような入れ子形式）。
    // 入れ子の結果まで数えると変更ファイル数・追加行数が二重計上になるため、外側の結果だけを集計すること。
    it('keeps nested Code Mode writes out of file and line totals', async () => {
      const base = {
        sessionId: 'session1',
        uuid: '',
        parentUuid: null,
        cwd: '',
        version: '',
      };
      const mockRecords: ChatRecord[] = [
        {
          ...base,
          timestamp: '2025-01-15T10:00:00Z',
          type: 'tool_result',
          toolCallResult: {
            callId: 'outer',
            resultDisplay: {
              fileName: '/workspace/direct.txt',
              fileDiff: '',
              originalContent: '',
              newContent: '',
              diffStat: {
                model_added_lines: 2,
                model_removed_lines: 0,
                model_added_chars: 0,
                model_removed_chars: 0,
                user_added_lines: 0,
                user_removed_lines: 0,
                user_added_chars: 0,
                user_removed_chars: 0,
              },
            },
          },
        },
        {
          ...base,
          timestamp: '2025-01-15T10:01:00Z',
          type: 'tool_result',
          subtype: 'code_mode_tool_result',
          toolCallResult: {
            callId: 'outer:code:1',
            resultDisplay: {
              fileName: '/workspace/nested.txt',
              fileDiff: '',
              originalContent: '',
              newContent: '',
              diffStat: {
                model_added_lines: 12,
                model_removed_lines: 2,
                model_added_chars: 0,
                model_removed_chars: 0,
                user_added_lines: 0,
                user_removed_lines: 0,
                user_added_chars: 0,
                user_removed_chars: 0,
              },
            },
          },
        },
      ];

      mockedReadJsonlFile.mockResolvedValue(mockRecords);

      const files = [{ path: '/test/chat.jsonl', mtime: 1234567890 }];
      const result = await (
        dataProcessor as unknown as {
          generateMetrics(
            files: Array<{ path: string; mtime: number }>,
          ): Promise<unknown>;
        }
      ).generateMetrics(files);

      expect(result).toMatchObject({
        totalFiles: 1,
        totalLinesAdded: 2,
        totalLinesRemoved: 0,
      });
    });

    // 【補足】「最後に作業した時刻」（latestActiveTime）は、記録の並び順に関係なく最新のタイムスタンプの
    // ローカル時刻（時:分）であること。
    it('reports the wall-clock time of the most recent user interaction', async () => {
      const early = '2025-01-15T09:12:00Z';
      const late = '2025-01-16T14:37:00Z';
      const mockRecords: ChatRecord[] = [
        {
          sessionId: 'session1',
          timestamp: late,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'later' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
        {
          sessionId: 'session1',
          timestamp: early,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'earlier' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      mockedReadJsonlFile.mockResolvedValue(mockRecords);

      const files = [{ path: '/test/chat.jsonl', mtime: 1234567890 }];
      const result = (await (
        dataProcessor as unknown as {
          generateMetrics(
            files: Array<{ path: string; mtime: number }>,
          ): Promise<{ latestActiveTime: string | null }>;
        }
      ).generateMetrics(files)) as { latestActiveTime: string | null };

      // Reflects the real latest timestamp's wall-clock time (in local tz),
      // regardless of input order.
      // 入力の順序に関係なく、本当に最新のタイムスタンプの実時刻（ローカルのタイムゾーン）を反映すること。
      const expected = new Date(late).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
      expect(result.latestActiveTime).toBe(expected);

      // Regression: the old code derived the time from date-only heatmap keys,
      // so `new Date(key)` was UTC midnight and the time was a constant — never
      // the real activity time.
      // 回帰テスト: 以前のコードは日付だけのヒートマップのキーから時刻を求めていたため、`new Date(key)` が
      // UTC の深夜 0 時になり、時刻は常に同じ値だった（実際の活動時刻にはならなかった）。
      const buggyConstant = new Date('2025-01-16').toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
      expect(result.latestActiveTime).not.toBe(buggyConstant);
    });

    // 【補足】ツール名ごとの呼び出し回数を [名前, 回数] のタプルの配列で返すこと。
    it('should track tool usage correctly', async () => {
      const mockRecords: ChatRecord[] = [
        {
          sessionId: 'session1',
          timestamp: '2025-01-15T10:00:00Z',
          type: 'assistant',
          message: {
            role: 'assistant',
            parts: [{ functionCall: { name: 'read_file', args: {} } }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
        {
          sessionId: 'session1',
          timestamp: '2025-01-15T10:01:00Z',
          type: 'assistant',
          message: {
            role: 'assistant',
            parts: [{ functionCall: { name: 'read_file', args: {} } }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
        {
          sessionId: 'session1',
          timestamp: '2025-01-15T10:02:00Z',
          type: 'assistant',
          message: {
            role: 'assistant',
            parts: [{ functionCall: { name: 'write_file', args: {} } }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      mockedReadJsonlFile.mockResolvedValue(mockRecords);

      const files = [{ path: '/test/chat.jsonl', mtime: 1234567890 }];
      const result = await (
        dataProcessor as unknown as {
          generateMetrics(
            files: Array<{ path: string; mtime: number }>,
          ): Promise<{ topTools: Array<[string, number]> }>;
        }
      ).generateMetrics(files);

      expect(result.topTools).toContainEqual(['read_file', 2]);
      expect(result.topTools).toContainEqual(['write_file', 1]);
    });

    // 【補足】記録ファイルが読めなくても例外にせず、0 件として集計を続けること。
    it('should handle file read errors gracefully', async () => {
      mockedReadJsonlFile.mockRejectedValue(new Error('Read failed'));

      const files = [{ path: '/test/chat.jsonl', mtime: 1234567890 }];
      const result = await (
        dataProcessor as unknown as {
          generateMetrics(
            files: Array<{ path: string; mtime: number }>,
          ): Promise<{ totalMessages: number }>;
        }
      ).generateMetrics(files);

      expect(result.totalMessages).toBe(0);
    });

    // 【補足】ファイル処理の進捗を onProgress コールバックで通知すること（/insight 実行中の進捗表示に使われる）。
    it('should call progress callback during processing', async () => {
      const mockRecords: ChatRecord[] = [
        {
          sessionId: 'session1',
          timestamp: '2025-01-15T10:00:00Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'Hello' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      mockedReadJsonlFile.mockResolvedValue(mockRecords);

      const files = [
        { path: '/test/chat1.jsonl', mtime: 1234567890 },
        { path: '/test/chat2.jsonl', mtime: 1234567891 },
      ];
      const onProgress = vi.fn();

      await (
        dataProcessor as unknown as {
          generateMetrics(
            files: Array<{ path: string; mtime: number }>,
            onProgress?: (stage: string, progress: number) => void,
          ): Promise<unknown>;
        }
      ).generateMetrics(files, onProgress);

      expect(onProgress).toHaveBeenCalled();
    });
  });

  // 【補足】prepareCommonPromptData: 定性分析用の各 LLM プロンプトに共通で埋め込むデータ部分
  // （DATA:・SESSION SUMMARIES:・FRICTION DETAILS: の各セクション）を組み立てる。
  describe('prepareCommonPromptData', () => {
    it('should prepare prompt data with all required sections', () => {
      const metrics = {
        heatmap: { '2025-01-15': 5, '2025-01-16': 3 },
        totalSessions: 10,
        totalMessages: 100,
        totalHours: 5,
        topTools: [
          ['read_file', 20],
          ['write_file', 10],
        ],
      } as unknown as Omit<InsightData, 'facets' | 'qualitative'>;

      const facets: SessionFacets[] = [
        {
          session_id: 's1',
          underlying_goal: 'Goal 1',
          goal_categories: { coding: 2, debugging: 1 },
          outcome: 'fully_achieved',
          user_satisfaction_counts: { satisfied: 2 },
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: { slow: 1 },
          friction_detail: 'Some friction detail',
          primary_success: 'correct_code_edits',
          brief_summary: 'Summary 1',
        },
      ];

      const result = (
        dataProcessor as unknown as {
          prepareCommonPromptData(
            metrics: Omit<InsightData, 'facets' | 'qualitative'>,
            facets: SessionFacets[],
          ): string;
        }
      ).prepareCommonPromptData(metrics, facets);

      expect(result).toContain('DATA:');
      expect(result).toContain('SESSION SUMMARIES:');
      expect(result).toContain('FRICTION DETAILS:');
      expect(result).toContain('Summary 1');
      expect(result).toContain('Some friction detail');
    });

    // 【補足】空文字や空白だけの friction_detail は「- 」付きの箇条書きとして出力しないこと（無意味な行で
    // プロンプトを汚さないため）。
    it('should filter out empty friction details', () => {
      const metrics = {
        heatmap: {},
        totalSessions: 1,
        totalMessages: 10,
        totalHours: 1,
        topTools: [],
      } as unknown as Omit<InsightData, 'facets' | 'qualitative'>;

      const facets: SessionFacets[] = [
        {
          session_id: 's1',
          underlying_goal: 'Goal 1',
          goal_categories: {},
          outcome: 'fully_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Summary 1',
        },
        {
          session_id: 's2',
          underlying_goal: 'Goal 2',
          goal_categories: {},
          outcome: 'mostly_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'moderately_helpful',
          session_type: 'multi_task',
          friction_counts: {},
          friction_detail: '   ',
          primary_success: 'none',
          brief_summary: 'Summary 2',
        },
      ];

      const result = (
        dataProcessor as unknown as {
          prepareCommonPromptData(
            metrics: Omit<InsightData, 'facets' | 'qualitative'>,
            facets: SessionFacets[],
          ): string;
        }
      ).prepareCommonPromptData(metrics, facets);

      // Check that FRICTION DETAILS section is empty or only contains whitespace
      // FRICTION DETAILS セクションが空、または空白だけであることを確認する
      const frictionSection =
        result.split('FRICTION DETAILS:')[1]?.split('USER INSTRUCTIONS')[0] ||
        '';
      const hasNonEmptyFrictionDetail =
        frictionSection.trim().length > 0 && frictionSection.includes('-');
      expect(hasNonEmptyFrictionDetail).toBe(false);
    });
  });

  // 【補足】generateQualitativeInsights: セクションごと（印象的なワークフロー、プロジェクト領域、摩擦点、
  // 今後の機会など計 8 つ）に LLM を呼び、レポートの文章部分を生成する。セクションは独立に生成されるので、
  // 一部が失敗しても成功した分だけで部分的なレポートを返す。
  describe('generateQualitativeInsights', () => {
    const mockMetrics = {
      totalSessions: 5,
      totalMessages: 50,
      totalHours: 2,
      heatmap: { '2025-01-15': 3 },
      topTools: [['read_file', 10]] as Array<[string, number]>,
      activeDays: 1,
      activeHours: { '10': 5 },
      totalLinesAdded: 100,
      totalLinesRemoved: 50,
      totalFiles: 10,
      streak: { currentStreak: 1, longestStreak: 1, dates: [] },
    } as unknown as Omit<InsightData, 'facets' | 'qualitative'>;

    const mockFacets: SessionFacets[] = [
      {
        session_id: 'test-1',
        underlying_goal: 'Fix bug',
        goal_categories: { debugging: 1 },
        outcome: 'fully_achieved',
        user_satisfaction_counts: { satisfied: 1 },
        Qwen_helpfulness: 'very_helpful',
        session_type: 'single_task',
        friction_counts: {},
        friction_detail: '',
        primary_success: 'correct_code_edits',
        brief_summary: 'Fixed a bug',
      },
    ];

    it('should return partial qualitative data when some LLM calls fail', async () => {
      // Schema validation rejects partial objects, so build a fully-populated
      // response — only the explicitly-rejected calls should land as undefined.
      // スキーマ検証は不完全なオブジェクトを拒否するので、全フィールドを埋めた応答を作る。
      // 明示的に失敗させた呼び出し（偶数回目）のセクションだけが undefined になるはず。
      let callIndex = 0;
      mockGenerateJson.mockImplementation(() => {
        callIndex++;
        if (callIndex % 2 === 0) {
          return Promise.reject(new Error('LLM timeout'));
        }
        return Promise.resolve({
          intro: 'test',
          impressive_workflows: [],
          areas: [],
          opportunities: [],
          friction_points: [],
          memorable_moments: [],
          improvements: [],
          interaction_style: {
            archetype: 'collaborative',
            description: 'test',
            traits: [],
          },
          at_a_glance: {
            top_strengths: [],
            common_pitfalls: [],
          },
        });
      });

      const result = await (
        dataProcessor as unknown as {
          generateQualitativeInsights(
            metrics: Omit<InsightData, 'facets' | 'qualitative'>,
            facets: SessionFacets[],
          ): Promise<
            | import('../types/QualitativeInsightTypes.js').QualitativeInsights
            | undefined
          >;
        }
      ).generateQualitativeInsights(mockMetrics, mockFacets);

      expect(result).toBeDefined();
      expect(result!.impressiveWorkflows).toBeDefined();
      expect(result!.projectAreas).toBeUndefined();
      expect(result!.futureOpportunities).toBeDefined();
      expect(result!.frictionPoints).toBeUndefined();
    });

    // 【補足】分析対象のセッション（facets）が無ければ LLM を呼ばずに undefined を返す。
    it('should return undefined when facets are empty', async () => {
      const result = await (
        dataProcessor as unknown as {
          generateQualitativeInsights(
            metrics: Omit<InsightData, 'facets' | 'qualitative'>,
            facets: SessionFacets[],
          ): Promise<
            | import('../types/QualitativeInsightTypes.js').QualitativeInsights
            | undefined
          >;
        }
      ).generateQualitativeInsights(mockMetrics, []);

      expect(result).toBeUndefined();
    });

    // 【補足】8 回とも空の結果なら、定性分析は無かったものとして undefined を返す。
    it('should return undefined when all qualitative sections are empty', async () => {
      mockGenerateJson.mockResolvedValue({});

      const result = await (
        dataProcessor as unknown as {
          generateQualitativeInsights(
            metrics: Omit<InsightData, 'facets' | 'qualitative'>,
            facets: SessionFacets[],
          ): Promise<
            | import('../types/QualitativeInsightTypes.js').QualitativeInsights
            | undefined
          >;
        }
      ).generateQualitativeInsights(mockMetrics, mockFacets);

      expect(result).toBeUndefined();
      expect(mockGenerateJson).toHaveBeenCalledTimes(8);
    });

    it('should return full qualitative data when all LLM calls succeed', async () => {
      mockGenerateJson.mockResolvedValue({ intro: 'test', areas: [] });

      const result = await (
        dataProcessor as unknown as {
          generateQualitativeInsights(
            metrics: Omit<InsightData, 'facets' | 'qualitative'>,
            facets: SessionFacets[],
          ): Promise<
            | import('../types/QualitativeInsightTypes.js').QualitativeInsights
            | undefined
          >;
        }
      ).generateQualitativeInsights(mockMetrics, mockFacets);

      expect(result).toBeDefined();
      expect(mockGenerateJson).toHaveBeenCalledTimes(8);
    });
  });

  // 【補足】generateFacets: 各セッションの facets を用意する。facets ディレクトリにキャッシュ
  // （<セッション ID>.json）があれば LLM を呼ばずに再利用し、無ければ analyzeSession で LLM に分析させる。
  describe('generateFacets', () => {
    // 【補足】ユーザーの発言だけでアシスタントの応答が無いセッションは、分析する中身が無いので LLM に渡さないこと
    // （無駄な API 呼び出しを避ける）。
    it('should skip non-conversational sessions', async () => {
      const userOnlyRecords: ChatRecord[] = [
        {
          sessionId: 'user-only',
          timestamp: '2025-01-15T10:00:00Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'Hello' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      const conversationalRecords: ChatRecord[] = [
        {
          sessionId: 'conversational',
          timestamp: '2025-01-15T10:00:00Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'Hello' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
        {
          sessionId: 'conversational',
          timestamp: '2025-01-15T10:01:00Z',
          type: 'assistant',
          message: { role: 'assistant', parts: [{ text: 'Hi' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      // First file is user-only, second is conversational
      // 1 つ目のファイルはユーザー発言のみ、2 つ目は会話になっている
      mockedReadJsonlFile
        .mockResolvedValueOnce(userOnlyRecords)
        .mockResolvedValueOnce(conversationalRecords);

      const mockFacet = {
        underlying_goal: 'Test',
        goal_categories: {},
        outcome: 'fully_achieved',
        user_satisfaction_counts: {},
        Qwen_helpfulness: 'very_helpful',
        session_type: 'single_task',
        friction_counts: {},
        friction_detail: '',
        primary_success: 'none',
        brief_summary: 'Test',
      };
      mockGenerateJson.mockResolvedValue(mockFacet);

      const files = [
        { path: '/test/user-only.jsonl', mtime: 2000 },
        { path: '/test/conversational.jsonl', mtime: 1000 },
      ];

      const result = await (
        dataProcessor as unknown as {
          generateFacets(
            files: Array<{ path: string; mtime: number }>,
            facetsOutputDir?: string,
          ): Promise<SessionFacets[]>;
        }
      ).generateFacets(files);

      // Only the conversational session should be analyzed
      // 分析されるのは会話になっているセッションだけのはず
      expect(mockGenerateJson).toHaveBeenCalledTimes(1);
      expect(result).toHaveLength(1);
      expect(result[0].session_id).toBe('conversational');
    });

    // 【補足】キャッシュ済みの facets も古い形式・不正な値を含み得るので、再利用前に正規化し、
    // 正規化した内容でキャッシュファイルを書き直す（writeFile）こと。LLM は呼ばない。
    it('should normalize cached facets before reusing them', async () => {
      const conversationalRecords: ChatRecord[] = [
        {
          sessionId: 'cached-session',
          timestamp: '2025-01-15T10:00:00Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'Hello' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
        {
          sessionId: 'cached-session',
          timestamp: '2025-01-15T10:01:00Z',
          type: 'assistant',
          message: { role: 'assistant', parts: [{ text: 'Hi' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      mockedReadJsonlFile.mockResolvedValue(conversationalRecords);
      mockedFs.readFile.mockResolvedValue(
        JSON.stringify({
          underlying_goal: ' Cached goal ',
          goal_categories: null,
          outcome: null,
          user_satisfaction_counts: null,
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: null,
          friction_detail: null,
          primary_success: null,
          brief_summary: ' Cached summary ',
        }),
      );

      const files = [{ path: '/test/cached-session.jsonl', mtime: 1000 }];

      const result = await (
        dataProcessor as unknown as {
          generateFacets(
            files: Array<{ path: string; mtime: number }>,
            facetsOutputDir?: string,
          ): Promise<SessionFacets[]>;
        }
      ).generateFacets(files, '/facets');

      expect(mockGenerateJson).not.toHaveBeenCalled();
      expect(result).toEqual([
        {
          session_id: 'cached-session',
          underlying_goal: 'Cached goal',
          goal_categories: {},
          outcome: 'unclear_from_transcript',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Cached summary',
        },
      ]);
      expect(mockedFs.writeFile).toHaveBeenCalledWith(
        expect.stringMatching(/[\\/]facets[\\/]cached-session\.json$/),
        JSON.stringify(result[0], null, 2),
        'utf-8',
      );
    });

    // 【補足】正規化したキャッシュの書き戻しに失敗しても（例: ディスクがいっぱい）、警告ログを出すだけで
    // 正規化済みの facets はそのまま使うこと。
    it('should reuse normalized cached facets when writeback fails', async () => {
      const conversationalRecords: ChatRecord[] = [
        {
          sessionId: 'cached-session',
          timestamp: '2025-01-15T10:00:00Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'Hello' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
        {
          sessionId: 'cached-session',
          timestamp: '2025-01-15T10:01:00Z',
          type: 'assistant',
          message: { role: 'assistant', parts: [{ text: 'Hi' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];
      const writeError = new Error('disk full');

      mockedReadJsonlFile.mockResolvedValue(conversationalRecords);
      mockedFs.readFile.mockResolvedValue(
        JSON.stringify({
          underlying_goal: 'Cached goal',
          brief_summary: 'Cached summary',
        }),
      );
      mockedFs.writeFile.mockRejectedValueOnce(writeError);

      const files = [{ path: '/test/cached-session.jsonl', mtime: 1000 }];

      const result = await (
        dataProcessor as unknown as {
          generateFacets(
            files: Array<{ path: string; mtime: number }>,
            facetsOutputDir?: string,
          ): Promise<SessionFacets[]>;
        }
      ).generateFacets(files, '/facets');

      expect(mockGenerateJson).not.toHaveBeenCalled();
      expect(result).toEqual([
        expect.objectContaining({
          session_id: 'cached-session',
          underlying_goal: 'Cached goal',
          brief_summary: 'Cached summary',
        }),
      ]);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Failed to write back normalized facet for cached-session:',
        writeError,
      );
    });
  });
});
