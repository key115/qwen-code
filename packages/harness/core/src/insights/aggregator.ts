/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /insights コマンドのパイプライン（pipeline.ts の generateInsights()）の
// Phase 3「集計」を担当する。scanner.ts が集めたセッションのメタデータ（SessionMeta）と、
// facetExtractor.ts が LLM で抽出した意味的な特徴（SessionFacets）を受け取り、
// トピック別件数・時間帯別分布・複雑度分布などの統計（AggregatedData）にまとめる。
// 結果は insightGenerator.ts（LLM への入力）と reportGenerator.ts（HTML の表・グラフ）で使われる。
import type { SessionMeta, SessionFacets, AggregatedData } from './types.js';

/**
 * Aggregates session metadata and facets into rollup statistics.
 * Pure synchronous function with no I/O.
 *
 * 日本語
 * セッションのメタデータとファセット（facets）を集計し、ロールアップ（rollup）統計を作る。
 * I/O を一切行わない純粋な同期関数。
 *
 * 【補足】sessions はスキャンした全セッション、facets はそのうち先頭最大 50 件だけを
 * LLM 解析したもの（pipeline.ts の MAX_FACET_EXTRACTIONS）。そのため件数ベースの統計
 * （メッセージ数・時間帯分布）と、トピック・言語などファセットベースの統計とでは母数が異なり得る。
 */
export function aggregateData(
  sessions: SessionMeta[],
  facets: SessionFacets[],
): AggregatedData {
  const topicCounts = new Map<string, number>();
  const languageCounts = new Map<string, number>();
  const intentCounts = new Map<string, number>();
  // 【補足】Map<string, number> は Java の HashMap<String, Integer> に相当（キーの挿入順を保持する点が異なる）。
  // hourlyDistribution は 0〜23 時の各時間帯に開始したセッション数を入れる長さ 24 の配列。
  const hourlyDistribution = new Array<number>(24).fill(0);
  const dailyDistribution = new Map<string, number>();
  const complexityDistribution = { low: 0, medium: 0, high: 0 };

  let totalMessages = 0;
  let totalUserMessages = 0;
  // 【補足】最古の開始時刻・最新の更新時刻を求めるための番兵値。セッションが 0 件のまま
  // Infinity が残った場合は、戻り値の dateRange で Date.now() に置き換える。
  let minTime = Infinity;
  let maxTime = -Infinity;

  // Aggregate from session metadata
  // セッションのメタデータから集計する
  for (const session of sessions) {
    totalMessages += session.messageCount;
    totalUserMessages += session.userMessageCount;

    if (session.startTime < minTime) {
      minTime = session.startTime;
    }
    if (session.lastUpdated > maxTime) {
      maxTime = session.lastUpdated;
    }

    // Hourly distribution based on session start time
    // セッション開始時刻に基づく時間帯別分布
    // 【補足】getHours() は実行環境のローカルタイムゾーンでの「時」を返す。
    const hour = new Date(session.startTime).getHours();
    hourlyDistribution[hour]++;

    // Daily distribution based on session start date
    // セッション開始日に基づく日別分布
    // 【補足】toISOString() は UTC 基準なので、日付キー（YYYY-MM-DD）は UTC の日付になる。
    // 上の時間帯（ローカル時刻）とは基準が異なる点に注意。
    const dateKey = new Date(session.startTime).toISOString().slice(0, 10);
    dailyDistribution.set(dateKey, (dailyDistribution.get(dateKey) ?? 0) + 1);
  }

  // Aggregate from facets
  // ファセット（LLM が抽出した特徴）から集計する
  // 【補足】LLM の出力は表記揺れ（"TypeScript" と "typescript" など）があるため、小文字に正規化して数える。
  // `facet.topics ?? []` の `??`（Null 合体演算子）は、左辺が null/undefined のときだけ右辺を使う。
  for (const facet of facets) {
    for (const topic of facet.topics ?? []) {
      const normalized = topic.toLowerCase();
      topicCounts.set(normalized, (topicCounts.get(normalized) ?? 0) + 1);
    }

    for (const language of facet.languages ?? []) {
      const normalized = language.toLowerCase();
      languageCounts.set(normalized, (languageCounts.get(normalized) ?? 0) + 1);
    }

    for (const intent of facet.intents ?? []) {
      const normalized = intent.toLowerCase();
      intentCounts.set(normalized, (intentCounts.get(normalized) ?? 0) + 1);
    }

    // 【補足】complexityEstimate は 'low' | 'medium' | 'high' のユニオン型なので、
    // オブジェクトのキーとして直接インデックスでき、型チェックも通る。
    complexityDistribution[facet.complexityEstimate]++;
  }

  return {
    totalSessions: sessions.length,
    totalMessages,
    totalUserMessages,
    dateRange: {
      start: minTime === Infinity ? Date.now() : minTime,
      end: maxTime === -Infinity ? Date.now() : maxTime,
    },
    topicCounts,
    languageCounts,
    intentCounts,
    hourlyDistribution,
    dailyDistribution,
    complexityDistribution,
  };
}
