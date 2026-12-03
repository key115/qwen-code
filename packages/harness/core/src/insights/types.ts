/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /insights パイプラインの各段階でやり取りするデータ型の定義。
// 流れ: scanner.ts → SessionMeta / facetExtractor.ts → SessionFacets /
// aggregator.ts → AggregatedData / insightGenerator.ts → InsightResults（+ AtAGlance）/
// pipeline.ts → InsightsReport（最終戻り値）。GenerateInsightsOptions は CLI 側から渡す入力。
// TypeScript の interface は実行時には存在しない「形（shape）」の宣言で、Java のようにクラスで implements しなくても、
// 同じプロパティを持つオブジェクトなら代入できる（構造的型付け）。
import type { Config } from '../config/config.js';

/** Cached lightweight metadata for a single transcript session. （1 つのトランスクリプトセッションについてキャッシュされる軽量メタデータ） */
// 【補足】startTime / lastUpdated はエポックミリ秒。lastUpdated は .jsonl ファイルの mtime。
// firstUserMessage はユーザーの最初の発言（先頭 200 文字）で、displayName にも同じ値が入る。
export interface SessionMeta {
  id: string;
  projectRoot: string;
  filePath: string;
  startTime: number;
  messageCount: number;
  userMessageCount: number;
  lastUpdated: number;
  displayName?: string;
  firstUserMessage?: string;
}

/** AI-extracted semantic facets for a single session. Cached per session. （AI が 1 セッションから抽出した意味的ファセット。セッション単位でキャッシュされる） */
// 【補足】facetExtractor.ts が LLM にセッション内容を渡し、JSON スキーマ付きで返させた結果。
// topics=話題、languages=プログラミング言語、intents=ユーザーの意図（debug, refactor など）、
// entities=登場したライブラリ・ファイル名など、sentiment=雰囲気、complexityEstimate=作業の複雑さ。
export interface SessionFacets {
  sessionId: string;
  topics: string[];
  languages: string[];
  intents: string[];
  entities: string[];
  sentiment: 'positive' | 'neutral' | 'negative';
  complexityEstimate: 'low' | 'medium' | 'high';
}

/** Rolled-up aggregated data across all scanned sessions. （スキャンした全セッションを横断して集計したデータ） */
// 【補足】hourlyDistribution は 0〜23 時のセッション開始数（長さ 24）、dailyDistribution のキーは 'YYYY-MM-DD'。
// Map 型は JSON.stringify でそのままシリアライズできないため、LLM に渡す際は insightGenerator.ts で配列に変換している。
export interface AggregatedData {
  totalSessions: number;
  totalMessages: number;
  totalUserMessages: number;
  dateRange: { start: number; end: number };
  topicCounts: Map<string, number>;
  languageCounts: Map<string, number>;
  intentCounts: Map<string, number>;
  hourlyDistribution: number[];
  dailyDistribution: Map<string, number>;
  complexityDistribution: { low: number; medium: number; high: number };
}

/** LLM-generated insight results. （LLM が生成したインサイト結果） */
// 【補足】insightGenerator.ts が複数の LLM 呼び出し（セクションごと）で埋め、reportGenerator.ts が HTML に描画する。
export interface InsightResults {
  summary: string;
  atAGlance: AtAGlance;
  topTopics: Array<{ name: string; count: number; description: string }>;
  topLanguages: Array<{ name: string; count: number; percentage: number }>;
  activityPatterns: string;
  productivityTips: string[];
  trends: string;
}

/** Second-stage synthesized "At a Glance" overview. （第 2 段階で統合生成される「ひと目でわかる」概要） */
// 【補足】whatsWorking=うまくいっている点、whatsHindering=妨げになっている点、
// quickWins=すぐ効く改善策、ambitiousWorkflows=挑戦的なワークフローの提案。
export interface AtAGlance {
  whatsWorking: string;
  whatsHindering: string;
  quickWins: string[];
  ambitiousWorkflows: string[];
}

/** Options passed from the command layer to the core insights pipeline. （コマンド層から core の insights パイプラインへ渡すオプション） */
// 【補足】abortSignal はユーザーのキャンセル（Ctrl+C 等）を伝える中断シグナル（AbortSignal）。
// onProgress は各フェーズの進捗を UI に表示するためのコールバック。lookbackDays 省略時は 30 日。
// `?:` はオプショナルプロパティ（省略可能、値は undefined になる）。
export interface GenerateInsightsOptions {
  config: Config;
  cwd: string;
  abortSignal: AbortSignal;
  onProgress: (phase: string, detail: string) => void;
  lookbackDays?: number;
  /** 报告标题/页脚使用的产品显示名；缺省为通用的 "CLI"。 （レポートのタイトル・フッターに使う製品表示名。省略時は汎用の "CLI"） */
  productName?: string;
  /** 报告页脚可选的产品链接；不传则不渲染链接。 （レポートのフッターに出す任意の製品リンク。渡さなければリンクは描画しない） */
  footerLink?: string;
}

/** The final public API return type. （公開 API generateInsights() の最終的な戻り値の型） */
// 【補足】htmlPath は書き出した HTML レポートの絶対パス。CLI 側はこれをユーザーに表示・ブラウザで開く。
export interface InsightsReport {
  htmlPath: string;
  aggregated: AggregatedData;
  insights: InsightResults;
}
