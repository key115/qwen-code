/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateInsightsOptions, InsightsReport } from './types.js';
import { scanProjectSessions } from './scanner.js';
import { extractFacets } from './facetExtractor.js';
import { aggregateData } from './aggregator.js';
import { generateInsightResults } from './insightGenerator.js';
import { generateHtmlReport } from './reportGenerator.js';
import { getCacheDir } from './cache.js';
import * as path from 'node:path';

// 【補足】このファイルの役割: /insights（利用状況分析レポート）の本体パイプライン。
// packages/harness/cli/src/ui/commands/insightsCommand.ts から generateInsights() が呼ばれ、
// 次の 5 フェーズを順に実行して HTML レポートを生成する:
//   1. scanner.ts: 現プロジェクトのトランスクリプト（.jsonl）を走査し SessionMeta を作る
//   2. facetExtractor.ts: 各セッションを LLM で解析し SessionFacets（話題・言語など）を抽出
//   3. aggregator.ts: 統計を集計（AggregatedData）
//   4. insightGenerator.ts: 集計結果を LLM に渡して文章のインサイトを生成
//   5. reportGenerator.ts: HTML を `<configHome>/usage-data/` に書き出す
// 各フェーズの間で abortSignal を確認し、ユーザーがキャンセルしたら例外で中断する。

// 【補足】DEFAULT_LOOKBACK_DAYS: 何日前までのセッションを対象にするか。
// CONCURRENCY: Phase 2 で同時に走らせる LLM 呼び出し数。MAX_FACET_EXTRACTIONS: LLM 解析するセッション数の上限
// （どちらも 50 なので、実際には 1 バッチで全件を並列実行することになる）。
const DEFAULT_LOOKBACK_DAYS = 30;
const CONCURRENCY = 50;
const MAX_FACET_EXTRACTIONS = 50;

/**
 * Main public API for the insights pipeline.
 * Orchestrates: scan → extract facets → aggregate → generate insights → render HTML.
 *
 * 日本語
 * insights パイプラインの主要な公開 API。
 * 走査 → ファセット抽出 → 集計 → インサイト生成 → HTML 描画 の順に処理を統括する。
 */
export async function generateInsights(
  options: GenerateInsightsOptions,
): Promise<InsightsReport> {
  const {
    config,
    cwd,
    abortSignal,
    onProgress,
    lookbackDays,
    productName,
    footerLink,
  } = options;
  const effectiveLookbackDays = lookbackDays ?? DEFAULT_LOOKBACK_DAYS;

  // Phase 1: Scan sessions
  // フェーズ 1: セッションを走査する
  onProgress('[Phase 1]', 'Scanning transcripts...');
  const sessions = await scanProjectSessions({
    config,
    cwd,
    lookbackDays: effectiveLookbackDays,
    abortSignal,
  });
  onProgress(
    '[Phase 1]',
    `Scanning transcripts... (${sessions.length} sessions found)`,
  );

  // 【補足】対象期間にセッションが無ければ、LLM を呼ぶ意味がないので早期にエラーにする。
  // このメッセージは CLI 側でそのままユーザーに表示される想定【推測】。
  if (sessions.length === 0) {
    throw new Error(
      'No sessions found in the last ' +
        effectiveLookbackDays +
        ' days for this project.',
    );
  }

  if (abortSignal.aborted) {
    throw new Error('Insights generation was cancelled.');
  }

  // Phase 2: Extract facets with concurrency control (batch size = 50)
  // フェーズ 2: 同時実行数を制御しながらファセットを抽出する（バッチサイズ = 50）
  // 【補足】CONCURRENCY 件ずつ Promise.all で並列に LLM 呼び出しを行い、1 バッチ完了ごとに進捗を通知する。
  // Promise.all は Java の CompletableFuture.allOf(...).join() に近く、全て完了するまで待つ。
  // extractFacets() は失敗時も例外を投げず既定値を返すため、1 件の失敗でバッチ全体が落ちることはない。
  onProgress('[Phase 2]', `Analyzing sessions... (0/${sessions.length})`);
  const facets = [];
  let extractedCount = 0;

  // Limit total extractions to MAX_FACET_EXTRACTIONS
  // 抽出件数の合計を MAX_FACET_EXTRACTIONS 件までに制限する
  // 【補足】sessions は scanner.ts で更新日時の新しい順に並んでいるので、直近 50 件が解析対象になる。
  const sessionsToExtract = sessions.slice(0, MAX_FACET_EXTRACTIONS);

  for (let i = 0; i < sessionsToExtract.length; i += CONCURRENCY) {
    if (abortSignal.aborted) {
      throw new Error('Insights generation was cancelled.');
    }

    const batch = sessionsToExtract.slice(i, i + CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map((session) => extractFacets(session, config, abortSignal)),
    );

    facets.push(...batchResults);
    extractedCount += batchResults.length;
    onProgress(
      '[Phase 2]',
      `Analyzing sessions... (${extractedCount}/${sessionsToExtract.length})`,
    );
  }

  if (abortSignal.aborted) {
    throw new Error('Insights generation was cancelled.');
  }

  // Phase 3: Aggregate data
  // フェーズ 3: データを集計する
  onProgress('[Phase 3]', 'Aggregating data...');
  const aggregated = aggregateData(sessions, facets);

  if (abortSignal.aborted) {
    throw new Error('Insights generation was cancelled.');
  }

  // Phase 4: Generate insights via LLM
  // フェーズ 4: LLM でインサイトを生成する
  // 【補足】第 4 引数のコールバックで、セクション単位の完了数を進捗表示に反映する。
  onProgress('[Phase 4]', 'Generating insights...');
  const insights = await generateInsightResults(
    aggregated,
    config,
    abortSignal,
    (completed, total) => {
      onProgress(
        '[Phase 4]',
        `Generating insights... (${completed}/${total} sections)`,
      );
    },
  );

  if (abortSignal.aborted) {
    throw new Error('Insights generation was cancelled.');
  }

  // Phase 5: Build HTML report
  // フェーズ 5: HTML レポートを組み立てる
  // 【補足】ファイル名用タイムスタンプ: ISO 文字列の ':' と '.' を '-' に置き換え（Windows でも使える名前にするため）、
  // 先頭 19 文字（例: 2026-12-03T10-20-30）に切り詰める。
  // `...(cond ? {} : { footerLink })` は条件付きでプロパティを追加する書き方で、
  // footerLink が undefined のときはキー自体を含めない（exactOptionalPropertyTypes 対策と思われる【推測】）。
  onProgress('[Phase 5]', 'Building report...');
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outputPath = path.join(
    getCacheDir(),
    `insights-report-${timestamp}.html`,
  );
  await generateHtmlReport(aggregated, insights, outputPath, {
    productName: productName ?? 'CLI',
    ...(footerLink === undefined ? {} : { footerLink }),
  });

  return {
    htmlPath: outputPath,
    aggregated,
    insights,
  };
}
