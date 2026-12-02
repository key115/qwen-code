/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { QualitativeInsights } from './QualitativeInsightTypes.js';

// 【補足】このファイルの役割: insight レポートの「定量データ」と、LLM が各セッションから
// 抽出する「facets（セッション特徴）」の型定義。
// - InsightData: DataProcessor.generateInsights() の戻り値で、TemplateRenderer が JSON 化して
//   HTML に埋め込み、packages/web-templates/src/insight 側の React コードが読み取る。
//   つまりこの型はパッケージ間の暗黙のデータ契約（フィールド名変更は Web 側も要修正）。
// - SessionFacets: LLM に JSON 形式で出力させるセッション分析結果。snake_case のキー名は
//   LLM 向けスキーマ（DataProcessor.ts 内）と一致させている。
// TypeScript の interface は実行時には存在しない（Java と違い型チェック専用）。

// 【補足】インデックスシグネチャ `[date: string]: number` は「任意の文字列キー → 数値」の
// 辞書型（Java の Map<String, Integer> 相当）。キーは dates.ts の dayKey()（YYYY-MM-DD）、値はその日の活動量。
export interface HeatMapData {
  [date: string]: number;
}

// 【補足】`?` 付きのフィールドは省略可能（undefined 可）。集計や LLM 分析が失敗・未実施でも
// レポートを出せるようにオプショナルにしている【推測】。
export interface InsightData {
  heatmap: HeatMapData;
  currentStreak: number;
  longestStreak: number;
  longestWorkDate: string | null;
  longestWorkDuration: number; // in minutes （単位は分）
  activeHours: { [hour: number]: number };
  latestActiveTime: string | null;
  totalSessions?: number;
  totalMessages?: number;
  totalHours?: number;
  totalLinesAdded?: number;
  totalLinesRemoved?: number;
  totalFiles?: number;
  topTools?: Array<[string, number]>;
  qualitative?: QualitativeInsights;
  satisfaction?: Record<string, number>;
  friction?: Record<string, number>;
  primarySuccess?: Record<string, number>;
  outcomes?: Record<string, number>;
  topGoals?: Record<string, number>;
}

export interface StreakData {
  currentStreak: number;
  longestStreak: number;
  dates: string[];
}

// 【補足】文字列リテラルのユニオン型（'a' | 'b' | ...）は、Java の enum に近い「取りうる値の列挙」。
// 実行時はただの文字列で、LLM の出力値をこの集合に制限する意図で使われている。
export interface SessionFacets {
  session_id: string;
  underlying_goal: string;
  goal_categories: Record<string, number>;
  outcome:
    | 'fully_achieved'
    | 'mostly_achieved'
    | 'partially_achieved'
    | 'not_achieved'
    | 'unclear_from_transcript';
  user_satisfaction_counts: Record<string, number>;
  Qwen_helpfulness:
    | 'unhelpful'
    | 'slightly_helpful'
    | 'moderately_helpful'
    | 'very_helpful'
    | 'essential';
  session_type:
    | 'single_task'
    | 'multi_task'
    | 'iterative_refinement'
    | 'exploration'
    | 'quick_question';
  friction_counts: Record<string, number>;
  friction_detail: string;
  primary_success:
    | 'none'
    | 'fast_accurate_search'
    | 'correct_code_edits'
    | 'good_explanations'
    | 'proactive_help'
    | 'multi_file_changes'
    | 'good_debugging';
  brief_summary: string;
}

export interface StaticInsightTemplateData {
  styles: string;
  content: string;
  data: InsightData;
  scripts: string;
  generatedTime: string;
}

// 【補足】進捗通知用の関数型（Java の関数型インターフェース相当）。
// stage は段階名、progress は 0〜100 の進捗率、detail は補足表示（例: 処理中のセッション数）【推測】。
export type InsightProgressCallback = (
  stage: string,
  progress: number,
  detail?: string,
) => void;
