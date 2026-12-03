/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { systemPromptFromText } from '../prompts/system-prompt.js';
import type { Config } from '../config/config.js';
import * as insightModel from './modelRequest.js';
import type { AggregatedData, InsightResults, AtAGlance } from './types.js';

// 【補足】このファイルの役割: /insights パイプラインの Phase 4「インサイト生成」。
// aggregator.ts の集計結果（AggregatedData）をテキスト化（buildDataContext）して LLM に渡し、
// レポートの各セクション（要約・トピック・言語・活動パターン・生産性のヒント・傾向）を生成する。
// 生成は 2 段階:
//   - 第 1 段階: 6 セクションを Promise.all で並列に LLM 生成
//   - 第 2 段階: 第 1 段階の結果をまとめて「At a Glance（概要）」を LLM で統合生成
// pipeline.ts の generateInsights() から呼ばれ、結果は reportGenerator.ts が HTML に描画する。
const TOTAL_SECTIONS = 7; // 6 parallel + 1 synthesis （並列 6 セクション + 統合 1 セクション。進捗表示の分母）

/**
 * Generates multi-section insights by calling the LLM in parallel.
 *
 * 日本語
 * LLM を並列に呼び出して、複数セクションからなるインサイトを生成する。
 *
 * 【補足】onSectionComplete はセクションが 1 つ終わるたびに (完了数, 7) で呼ばれ、
 * pipeline.ts 経由で UI の進捗表示に反映される。
 * 注意: 第 1 段階のどれか 1 つでも LLM 呼び出しが失敗すると Promise.all 全体が reject され、
 * インサイト生成（ひいてはレポート生成）全体が失敗する。フォールバックがあるのは第 2 段階の At a Glance のみ。
 * sessionId は現在の CLI セッションの ID で、LLM リクエストの識別に使う（解析対象のセッション ID ではない）。
 */
export async function generateInsightResults(
  aggregated: AggregatedData,
  config: Config,
  abortSignal: AbortSignal,
  onSectionComplete: (completed: number, total: number) => void,
): Promise<InsightResults> {
  const sessionId = config.getSessionId();
  const dataContext = buildDataContext(aggregated);

  let completedCount = 0;
  const markComplete = () => {
    completedCount++;
    onSectionComplete(completedCount, TOTAL_SECTIONS);
  };

  // 【補足】配列の分割代入（destructuring）。Promise.all が返す結果配列の各要素を、
  // 渡した Promise と同じ順番で個別の変数に受け取る。各 Promise は .then() で
  // 進捗カウントを進めつつ、必要に応じて LLM の JSON 応答を型付きの値へ変換している。
  const [
    summary,
    topTopics,
    topLanguages,
    activityPatterns,
    productivityTips,
    trends,
  ] = await Promise.all([
    // 1. Summary
    // 1. 要約（2〜3 文、schema なし＝文字列で返る）
    insightModel
      .generateInsight(config, {
        sessionId,
        messages: [
          {
            role: 'user',
            content: `Based on this usage data, write a concise 2-3 sentence summary of the user's coding activity patterns:\n\n${dataContext}`,
          },
        ],
        systemPrompt: systemPromptFromText(
          'You are a data analyst writing a brief executive summary of a developer\'s AI assistant usage. Be specific about numbers and patterns. Write in second person ("You...").',
        ),
        abortSignal,
        promptId: 'insights-summary',
      })
      .then((result) => {
        markComplete();
        return result;
      }),

    // 2. Top Topics
    // 2. 主要トピック（上位 5 件と説明、JSON Schema で構造化）
    insightModel
      .generateInsight(config, {
        sessionId,
        messages: [
          {
            role: 'user',
            content: `Based on this usage data, identify the top 5 topics with brief descriptions:\n\n${dataContext}`,
          },
        ],
        schema: {
          type: 'object',
          properties: {
            topics: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  count: { type: 'number' },
                  description: { type: 'string' },
                },
                required: ['name', 'count', 'description'],
              },
            },
          },
          required: ['topics'],
        },
        systemPrompt: systemPromptFromText(
          'Extract the top topics from the usage data. Provide a one-sentence description for each topic explaining what the user worked on.',
        ),
        abortSignal,
        promptId: 'insights-top-topics',
      })
      .then((result) => {
        markComplete();
        return parseTopTopics(result);
      }),

    // 3. Top Languages
    // 3. 主要言語（件数と割合、JSON Schema で構造化）
    insightModel
      .generateInsight(config, {
        sessionId,
        messages: [
          {
            role: 'user',
            content: `Based on this usage data, identify the top programming languages used with percentages:\n\n${dataContext}`,
          },
        ],
        schema: {
          type: 'object',
          properties: {
            languages: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  count: { type: 'number' },
                  percentage: { type: 'number' },
                },
                required: ['name', 'count', 'percentage'],
              },
            },
          },
          required: ['languages'],
        },
        systemPrompt: systemPromptFromText(
          'Extract the top programming languages from the usage data with counts and percentage of total sessions.',
        ),
        abortSignal,
        promptId: 'insights-top-languages',
      })
      .then((result) => {
        markComplete();
        return parseTopLanguages(result);
      }),

    // 4. Activity Patterns
    // 4. 活動パターン（時間帯・曜日・継続性、文字列）
    insightModel
      .generateInsight(config, {
        sessionId,
        messages: [
          {
            role: 'user',
            content: `Based on this usage data, describe the user's activity patterns (time of day, days of week, consistency):\n\n${dataContext}`,
          },
        ],
        systemPrompt: systemPromptFromText(
          "You are a productivity coach analyzing a developer's work patterns. Describe when they are most active, any notable patterns, and how consistent their usage is. Write 2-3 sentences in second person.",
        ),
        abortSignal,
        promptId: 'insights-activity-patterns',
      })
      .then((result) => {
        markComplete();
        return result;
      }),

    // 5. Productivity Tips
    // 5. 生産性向上のヒント（3〜5 件、文字列配列）
    insightModel
      .generateInsight(config, {
        sessionId,
        messages: [
          {
            role: 'user',
            content: `Based on this usage data, suggest 3-5 actionable productivity tips:\n\n${dataContext}`,
          },
        ],
        schema: {
          type: 'object',
          properties: {
            tips: {
              type: 'array',
              items: { type: 'string' },
            },
          },
          required: ['tips'],
        },
        systemPrompt: systemPromptFromText(
          'You are a productivity coach for developers. Based on the usage data, suggest actionable tips to improve their workflow with the AI assistant. Each tip should be specific and practical (1-2 sentences).',
        ),
        abortSignal,
        promptId: 'insights-productivity-tips',
      })
      .then((result) => {
        markComplete();
        return asStringArray(result['tips']);
      }),

    // 6. Trends
    // 6. 傾向（時間経過による変化、文字列）
    insightModel
      .generateInsight(config, {
        sessionId,
        messages: [
          {
            role: 'user',
            content: `Based on this usage data, describe any notable trends over time:\n\n${dataContext}`,
          },
        ],
        systemPrompt: systemPromptFromText(
          "You are a data analyst describing trends in a developer's AI assistant usage over time. Note any increases/decreases in activity, shifts in topics or languages, or changes in complexity. Write 2-3 sentences in second person.",
        ),
        abortSignal,
        promptId: 'insights-trends',
      })
      .then((result) => {
        markComplete();
        return result;
      }),
  ]);

  // Stage 2: Synthesize "At a Glance" from section results
  // 第 2 段階: 各セクションの結果から「At a Glance（概要）」を統合生成する
  const atAGlance = await generateAtAGlance(
    {
      summary,
      topTopics,
      topLanguages,
      activityPatterns,
      productivityTips,
      trends,
    },
    dataContext,
    config,
    sessionId,
    abortSignal,
  );
  markComplete();

  return {
    summary,
    atAGlance,
    topTopics,
    topLanguages,
    activityPatterns,
    productivityTips,
    trends,
  };
}

// 【補足】集計結果を、LLM のプロンプトに埋め込むための人間可読なテキストに変換する。
// Map は JSON 化しにくくトークンも多くなるため、上位 10 件などに絞った箇条書きにしている。
// 例:
//   Total sessions: 12
//   Topic frequency:
//     - testing: 5
//   Hourly distribution (sessions per hour):
//     - 09:00: 3
// 全 6 セクションと At a Glance の共通入力になる。
function buildDataContext(aggregated: AggregatedData): string {
  const lines: string[] = [];

  lines.push(`Total sessions: ${aggregated.totalSessions}`);
  lines.push(`Total messages: ${aggregated.totalMessages}`);
  lines.push(`Total user messages: ${aggregated.totalUserMessages}`);
  lines.push(
    `Date range: ${new Date(aggregated.dateRange.start).toISOString().slice(0, 10)} to ${new Date(aggregated.dateRange.end).toISOString().slice(0, 10)}`,
  );

  lines.push('');
  lines.push('Topic frequency:');
  for (const [topic, count] of sortedEntries(aggregated.topicCounts, 10)) {
    lines.push(`  - ${topic}: ${count}`);
  }

  lines.push('');
  lines.push('Language frequency:');
  for (const [lang, count] of sortedEntries(aggregated.languageCounts, 10)) {
    lines.push(`  - ${lang}: ${count}`);
  }

  lines.push('');
  lines.push('Intent frequency:');
  for (const [intent, count] of sortedEntries(aggregated.intentCounts, 10)) {
    lines.push(`  - ${intent}: ${count}`);
  }

  lines.push('');
  lines.push('Hourly distribution (sessions per hour):');
  for (let h = 0; h < 24; h++) {
    if (aggregated.hourlyDistribution[h] > 0) {
      lines.push(
        `  - ${String(h).padStart(2, '0')}:00: ${aggregated.hourlyDistribution[h]}`,
      );
    }
  }

  lines.push('');
  lines.push(
    `Complexity: low=${aggregated.complexityDistribution.low}, medium=${aggregated.complexityDistribution.medium}, high=${aggregated.complexityDistribution.high}`,
  );

  lines.push('');
  lines.push('Daily activity (last 14 days):');
  // 【補足】日付キー（YYYY-MM-DD）の降順で上位 14 件を取る。暦上の「直近 14 日」ではなく、
  // セッションがあった日のうち新しい 14 日分である点に注意。
  const sortedDays = [...aggregated.dailyDistribution.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .slice(0, 14);
  for (const [date, count] of sortedDays) {
    lines.push(`  - ${date}: ${count} sessions`);
  }

  return lines.join('\n');
}

// 【補足】Map を件数の多い順に並べ、上位 limit 件の [キー, 件数] タプル配列で返す。
function sortedEntries(
  map: Map<string, number>,
  limit: number,
): Array<[string, number]> {
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
}

// 【補足】以下は LLM の JSON 応答（unknown）を安全に扱うための検査ヘルパー。
// hasOwnProperty.call を使うのは、プロトタイプチェーン上のプロパティ（toString など）を誤検出しないため。
function isStringProp(obj: Record<string, unknown>, key: string): boolean {
  return (
    Object.prototype.hasOwnProperty.call(obj, key) &&
    typeof obj[key] === 'string'
  );
}

function isObjectWithProp(
  value: unknown,
  prop: string,
): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    Object.prototype.hasOwnProperty.call(value, prop)
  );
}

// 【補足】LLM 応答の topics 配列から、name と description を持つ要素だけを取り出して整形する。
// count が数値に変換できなければ 0。型述語 `t is {...}` で filter 後の要素型を絞り込んでいる。
function parseTopTopics(
  result: Record<string, unknown>,
): Array<{ name: string; count: number; description: string }> {
  const topics = result['topics'];
  if (!Array.isArray(topics)) return [];
  return topics
    .filter(
      (t): t is { name: string; count: number; description: string } =>
        isObjectWithProp(t, 'name') && isObjectWithProp(t, 'description'),
    )
    .map((t) => ({
      name: String(t.name),
      count: Number(t.count) || 0,
      description: String(t.description),
    }));
}

function parseTopLanguages(
  result: Record<string, unknown>,
): Array<{ name: string; count: number; percentage: number }> {
  const languages = result['languages'];
  if (!Array.isArray(languages)) return [];
  return languages
    .filter((l): l is { name: string; count: number; percentage: number } =>
      isObjectWithProp(l, 'name'),
    )
    .map((l) => ({
      name: String(l.name),
      count: Number(l.count) || 0,
      percentage: Number(l.percentage) || 0,
    }));
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string');
  }
  return [];
}

/**
 * Stage 2: Synthesize "At a Glance" from already-generated section results.
 * This produces a higher-level overview that cross-references findings.
 *
 * 日本語
 * 第 2 段階: 生成済みの各セクションの結果から「At a Glance（概要）」を統合生成する。
 * 各セクションの知見を相互に参照した、より上位の概要を作る。
 *
 * 【補足】生データ（dataContext）と第 1 段階の全セクションを 1 つのプロンプトにまとめて LLM に渡す。
 * LLM 呼び出しが失敗した場合は例外を投げず、要約と生産性ヒントの先頭 3 件を流用した簡易版を返す。
 */
async function generateAtAGlance(
  sections: {
    summary: string;
    topTopics: Array<{ name: string; count: number; description: string }>;
    topLanguages: Array<{ name: string; count: number; percentage: number }>;
    activityPatterns: string;
    productivityTips: string[];
    trends: string;
  },
  dataContext: string,
  config: Config,
  sessionId: string,
  abortSignal: AbortSignal,
): Promise<AtAGlance> {
  // Build rich context from the generated sections
  // 生成済みセクションから情報量の多いコンテキストを組み立てる
  const topicsText = sections.topTopics
    .map((t) => `- ${t.name}: ${t.description}`)
    .join('\n');
  const languagesText = sections.topLanguages
    .map((l) => `- ${l.name} (${l.percentage}%)`)
    .join('\n');
  const tipsText = sections.productivityTips.map((t) => `- ${t}`).join('\n');

  const synthesisPrompt = `You are analyzing a developer's AI assistant usage to produce an executive "At a Glance" overview.

Here is the raw usage data:
${dataContext}

Here are the already-generated insight sections:

SUMMARY:
${sections.summary}

TOP TOPICS:
${topicsText}

LANGUAGES:
${languagesText}

ACTIVITY PATTERNS:
${sections.activityPatterns}

TRENDS:
${sections.trends}

PRODUCTIVITY TIPS:
${tipsText}

Based on ALL the above, produce a synthesized "At a Glance" overview with 4 parts:
1. "whatsWorking" — What's working well: describe the user's strengths and effective patterns (2-3 sentences)
2. "whatsHindering" — What's hindering them: identify friction points or missed opportunities (2-3 sentences)
3. "quickWins" — 3 specific, actionable quick wins they can try immediately
4. "ambitiousWorkflows" — 2-3 ambitious workflows or advanced techniques they could adopt as they grow`;

  try {
    const result = await insightModel.generateInsight(config, {
      sessionId,
      messages: [{ role: 'user', content: synthesisPrompt }],
      schema: {
        type: 'object',
        properties: {
          whatsWorking: { type: 'string' },
          whatsHindering: { type: 'string' },
          quickWins: { type: 'array', items: { type: 'string' } },
          ambitiousWorkflows: { type: 'array', items: { type: 'string' } },
        },
        required: [
          'whatsWorking',
          'whatsHindering',
          'quickWins',
          'ambitiousWorkflows',
        ],
      },
      systemPrompt: systemPromptFromText(
        'You are a senior developer productivity coach. Synthesize insights from multiple analysis sections into a cohesive, actionable overview. Write in second person ("You..."). Be specific — reference actual topics, languages, and patterns from the data.',
      ),
      abortSignal,
      promptId: 'insights-at-a-glance',
    });

    return {
      whatsWorking: isStringProp(result, 'whatsWorking')
        ? String(result['whatsWorking'])
        : '',
      whatsHindering: isStringProp(result, 'whatsHindering')
        ? String(result['whatsHindering'])
        : '',
      quickWins: asStringArray(result['quickWins']),
      ambitiousWorkflows: asStringArray(result['ambitiousWorkflows']),
    };
  } catch {
    return {
      whatsWorking: sections.summary,
      whatsHindering: '',
      quickWins: sections.productivityTips.slice(0, 3),
      ambitiousWorkflows: [],
    };
  }
}
