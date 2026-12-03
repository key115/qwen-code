/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { systemPromptFromText } from '../prompts/system-prompt.js';
import type { Config } from '../config/config.js';
import { TranscriptRepository } from '../services/transcript/repository.js';
import {
  isHiddenUserMessageInDefaultHistory,
  getDisplayableUserText,
} from '../protocol/transcript/message-utils.js';
import type { UserMessage } from '../protocol/transcript/message.js';
import { generateInsight } from './modelRequest.js';
import { readCache, writeCache, isCacheFresh } from './cache.js';
import type { SessionMeta, SessionFacets } from './types.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: /insights パイプラインの Phase 2「ファセット抽出」。
// 1 セッション分のユーザー発言（先頭 10 件・合計 4000 文字まで）を LLM に渡し、
// 話題・言語・意図・感情・複雑度などを JSON Schema に沿った構造化データ（SessionFacets）として返させる。
// pipeline.ts の generateInsights() から、セッションごとに並列で呼ばれる。
// 結果は cache.ts の facets キャッシュに保存し、トランスクリプトが更新されない限り LLM を再度呼ばない。

// 【補足】LLM に送る量の上限。トークン消費とレイテンシを抑えるため、
// 会話の冒頭（＝何をしたかったセッションかが最も表れる部分）だけを使う。
const MAX_MESSAGES_FOR_EXTRACTION = 10;
const MAX_CONTENT_LENGTH = 4000;

// 【補足】LLM に返させる JSON の形を定める JSON Schema。modelRequest.ts の generateInsight() が
// システムプロンプトに埋め込み、さらに応答の検証（SchemaValidator）にも使う。
// 形が合わない応答は再試行の対象になる。`Record<string, unknown>` は Java の Map<String, Object> 相当。
const FACETS_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    topics: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Main topics discussed (e.g., refactoring, testing, deployment)',
    },
    languages: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Programming languages mentioned or used (e.g., typescript, python)',
    },
    intents: {
      type: 'array',
      items: { type: 'string' },
      description:
        'User intents (e.g., debug, explain, generate, review, refactor)',
    },
    entities: {
      type: 'array',
      items: { type: 'string' },
      description: 'Key entities: file names, libraries, APIs mentioned',
    },
    sentiment: {
      type: 'string',
      enum: ['positive', 'neutral', 'negative'],
      description: 'Overall sentiment of the conversation',
    },
    complexityEstimate: {
      type: 'string',
      enum: ['low', 'medium', 'high'],
      description: 'Estimated complexity of the tasks discussed',
    },
  },
  required: [
    'topics',
    'languages',
    'intents',
    'entities',
    'sentiment',
    'complexityEstimate',
  ],
};

// 【補足】ファセット抽出用のシステムプロンプト（LLM への指示文）。リストを短く保つこと、
// 言語名・トピックを小文字に正規化すること、口調から感情を、作業内容から複雑度を判定することを指示している。
const SYSTEM_PROMPT = `You are an expert at analyzing coding conversations. Given the following user messages from a coding assistant session, extract structured semantic facets.

Rules:
- Keep each list short (3-8 items max).
- Normalize language names to lowercase (e.g., "TypeScript" → "typescript").
- Normalize topics and intents to lowercase single words or short phrases.
- Be specific about entities (actual file names, library names, API endpoints mentioned).
- Assess sentiment based on the user's tone (frustration = negative, gratitude = positive, neutral otherwise).
- Estimate complexity: simple questions/fixes = low, multi-step tasks = medium, architectural/design work = high.`;

/**
 * Extracts semantic facets from a session using AI.
 * Results are cached per session ID; cache is invalidated when the transcript file changes.
 *
 * 日本語
 * AI を使って 1 セッションから意味的ファセットを抽出する。
 * 結果はセッション ID ごとにキャッシュされ、トランスクリプトファイルが変わるとキャッシュは無効になる。
 *
 * 【補足】この関数は例外を投げない設計: 内容が空なら既定値（キャッシュにも保存）、
 * LLM 呼び出しが失敗したら既定値（こちらはキャッシュしない＝次回再試行される）を返す。
 * これにより pipeline.ts の Promise.all が 1 件の失敗で全体失敗にならない。
 */
export async function extractFacets(
  session: SessionMeta,
  config: Config,
  abortSignal: AbortSignal,
): Promise<SessionFacets> {
  const cacheKey = session.id;

  // Check cache
  // キャッシュを確認する
  const cacheFresh = await isCacheFresh(
    'facets',
    cacheKey,
    session.lastUpdated,
  );
  if (cacheFresh) {
    const cached = await readCache<SessionFacets>('facets', cacheKey);
    if (cached) {
      return cached;
    }
  }

  // Cache miss — load transcript content
  // キャッシュミス — トランスクリプトの内容を読み込む
  const content = await loadSessionContent(session.filePath);
  if (!content) {
    // Return default facets for empty sessions
    // 空のセッションには既定のファセットを返す
    const defaultFacets: SessionFacets = {
      sessionId: session.id,
      topics: [],
      languages: [],
      intents: [],
      entities: [],
      sentiment: 'neutral',
      complexityEstimate: 'low',
    };
    await writeCache('facets', cacheKey, defaultFacets);
    return defaultFacets;
  }

  try {
    const result = await generateInsight(config, {
      sessionId: session.id,
      messages: [
        {
          role: 'user',
          content: `Analyze this coding session and extract facets:\n\n${content}`,
        },
      ],
      schema: FACETS_SCHEMA,
      systemPrompt: systemPromptFromText(SYSTEM_PROMPT),
      abortSignal,
      promptId: 'insights-extract-facets',
    });

    // 【補足】LLM の出力（unknown 型）を、下の as* 関数で型安全に SessionFacets へ変換する。
    // スキーマ検証済みでも、想定外の値が来た場合に備えて既定値へフォールバックする。
    const facets: SessionFacets = {
      sessionId: session.id,
      topics: asStringArray(result['topics']),
      languages: asStringArray(result['languages']).map((l) => l.toLowerCase()),
      intents: asStringArray(result['intents']).map((i) => i.toLowerCase()),
      entities: asStringArray(result['entities']),
      sentiment: asSentiment(result['sentiment']),
      complexityEstimate: asComplexity(result['complexityEstimate']),
    };

    await writeCache('facets', cacheKey, facets);
    return facets;
  } catch (err) {
    runLogger.debug(
      `[insights/facetExtractor] Failed to extract facets for session "${session.id}": ${err instanceof Error ? err.message : String(err)}`,
    );

    // Return default facets on failure rather than breaking the pipeline
    // 失敗時はパイプライン全体を止めず、既定のファセットを返す
    const fallbackFacets: SessionFacets = {
      sessionId: session.id,
      topics: [],
      languages: [],
      intents: [],
      entities: [],
      sentiment: 'neutral',
      complexityEstimate: 'low',
    };
    return fallbackFacets;
  }
}

// 【補足】LLM に渡す本文を作る。ユーザー発言のうち UI 非表示のものと圧縮要約を除き、
// 先頭 MAX_MESSAGES_FOR_EXTRACTION 件を、合計 MAX_CONTENT_LENGTH 文字に収まるよう切り詰めて
// '---' 区切りで連結する。有効なテキストが無ければ null。
// `(m): m is UserMessage => ...` は型述語（type predicate）で、filter 後の配列型を UserMessage[] に絞り込む。
async function loadSessionContent(filePath: string): Promise<string | null> {
  try {
    const loadResult = await new TranscriptRepository().resolveSession(
      filePath,
    );
    const messages = [...(loadResult?.messages ?? [])];

    const userMessages = messages
      .filter((m): m is UserMessage => m.type === 'user')
      .filter(
        (m) =>
          !isHiddenUserMessageInDefaultHistory(m) &&
          m.isCompactSummary !== true,
      );

    const selected = userMessages.slice(0, MAX_MESSAGES_FOR_EXTRACTION);
    const texts: string[] = [];
    let totalLength = 0;

    for (const msg of selected) {
      const text = getDisplayableUserText(msg);
      if (text && text.trim()) {
        const remaining = MAX_CONTENT_LENGTH - totalLength;
        if (remaining <= 0) break;
        const truncated = text.slice(0, remaining);
        texts.push(truncated);
        totalLength += truncated.length;
      }
    }

    return texts.length > 0 ? texts.join('\n---\n') : null;
  } catch {
    return null;
  }
}

// 【補足】以下の as* 関数は、LLM の応答（unknown）を検証しつつ目的の型に変換するヘルパー。
// 不正な値なら空配列・'neutral'・'low' などの安全な既定値に置き換える。
function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string');
  }
  return [];
}

function asSentiment(value: unknown): 'positive' | 'neutral' | 'negative' {
  if (value === 'positive' || value === 'neutral' || value === 'negative') {
    return value;
  }
  return 'neutral';
}

function asComplexity(value: unknown): 'low' | 'medium' | 'high' {
  if (value === 'low' || value === 'medium' || value === 'high') {
    return value;
  }
  return 'low';
}
