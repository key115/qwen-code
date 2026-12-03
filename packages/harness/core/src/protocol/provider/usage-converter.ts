/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { NonNullableUsage } from '../schemas/common.js';
import {
  isCacheReadUsageAvailable,
  isCacheWriteUsageAvailable,
  markCacheReadUsageAvailable,
  markCacheWriteUsageAvailable,
} from './empty-usage.js';

// 【補足】このファイルの役割: LLM プロバイダーが返すトークン使用量（usage）を扱うユーティリティ群。
// - プロバイダーごとに名前が違う「思考トークン数」（thinking_tokens / thoughts_token_count /
//   completion_tokens_details.reasoning_tokens）や total_tokens を統一的に読み出す
// - コンテキスト使用率（context_usage_ratio）を書き込む
// - 複数回のリクエストの usage を合算する（addAnthropicUsage）
// usage の形は Anthropic SDK の Usage 型（NonNullableUsage）を基準にしている。
// 主な呼び出し元: core/src/event-bus/llm/inference.ts、core/src/core/model-request-execution.ts、
// core/src/event-bus/conversation/model-settled.ts、cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts。

// 【補足】Partial<T> は全プロパティを省略可能にした型。& は交差型（intersection）で、
// 「既知の usage フィールド」と「任意の追加キー」の両方を持てる型を表す。
type UsageLikeWithThinking = Partial<NonNullableUsage> &
  Record<string, unknown>;

// 【補足】有限かつ 0 以上の数値だけをトークン数として採用する（NaN・負数・文字列などは undefined）。
function readFiniteTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// 【補足】思考（推論）トークン数をプロバイダー差異を吸収して読む。`??` は左辺が null/undefined のときだけ
// 右辺を使う演算子なので、次の優先順位で最初に見つかった値を返す:
// 1. thinking_tokens（内部拡張）  2. thoughts_token_count（Gemini 系の名前）
// 3. completion_tokens_details.reasoning_tokens（OpenAI 系の名前）
function readOptionalThinkingTokenCount(
  usage?: UsageLikeWithThinking | null,
): number | undefined {
  if (!usage) return undefined;
  const completionTokenDetails = readRecord(usage['completion_tokens_details']);
  return (
    readFiniteTokenCount(usage['thinking_tokens']) ??
    readFiniteTokenCount(usage['thoughts_token_count']) ??
    readFiniteTokenCount(completionTokenDetails?.['reasoning_tokens'])
  );
}

function readOptionalTotalTokenCount(
  usage?: UsageLikeWithThinking | null,
): number | undefined {
  if (!usage) return undefined;
  return readFiniteTokenCount(usage['total_tokens']);
}

export function getThinkingTokenCount(
  usage?: UsageLikeWithThinking | null,
): number {
  return readOptionalThinkingTokenCount(usage) ?? 0;
}

// 【補足】総トークン数。プロバイダーが total_tokens を返していればそれを優先し、
// なければ 入力 + 出力 + 思考トークン で計算する。
export function getTotalTokenCount(
  usage?: UsageLikeWithThinking | null,
): number {
  const totalTokens = readOptionalTotalTokenCount(usage);
  if (totalTokens !== undefined) return totalTokens;
  if (!usage) return 0;

  return (
    (readFiniteTokenCount(usage.input_tokens) ?? 0) +
    (readFiniteTokenCount(usage.output_tokens) ?? 0) +
    getThinkingTokenCount(usage)
  );
}

// 【補足】usage オブジェクトに思考トークン数を「列挙されない（enumerable: false）」プロパティとして付ける。
// 列挙されないプロパティは JSON.stringify やスプレッド構文 `{...usage}` の対象外になるため、
// 内部では `usage.thinking_tokens` として読めるが、SDK へ出力する JSON には含まれない。
// 呼び出し元: core/src/event-bus/llm/inference.ts、core/src/core/model-response-to-query-event.ts。
export function attachThinkingTokenCount<T extends object>(
  usage: T,
  thinkingTokens: number | undefined,
): T & { thinking_tokens?: number; thoughts_token_count?: number } {
  const tokenCount = readFiniteTokenCount(thinkingTokens);
  if (tokenCount === undefined) return usage;
  // Keep this internal extension out of serialized SDK usage payloads.
  // この内部拡張フィールドは、シリアライズされる SDK の usage ペイロードには含めない。
  Object.defineProperties(usage, {
    thinking_tokens: {
      value: tokenCount,
      enumerable: false,
      writable: true,
      configurable: true,
    },
    thoughts_token_count: {
      value: tokenCount,
      enumerable: false,
      writable: true,
      configurable: true,
    },
  });
  return usage as T & {
    thinking_tokens?: number;
    thoughts_token_count?: number;
  };
}

function attachTotalTokenCount<T extends object>(
  usage: T,
  totalTokens: number | undefined,
): T & { total_tokens?: number } {
  const tokenCount = readFiniteTokenCount(totalTokens);
  if (tokenCount === undefined) return usage;
  // Preserve upstream total_tokens without serializing it into SDK usage.
  // 上流（プロバイダー）の total_tokens は保持するが、SDK の usage にはシリアライズしない。
  Object.defineProperty(usage, 'total_tokens', {
    value: tokenCount,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return usage as T & { total_tokens?: number };
}

/**
 * INVARIANT — `input_tokens` IS the complete prompt size.
 * OpenAI's `prompt_tokens` already includes cached tokens, so
 * `cache_read_input_tokens` is a SUBSET of `input_tokens`, not a sibling term.
 * Never compute context size as `input + cache_read (+ cache_creation)`.
 *
 * 日本語
 * 不変条件（INVARIANT）— `input_tokens` がプロンプト全体のサイズである。
 * OpenAI の `prompt_tokens` はすでにキャッシュ済みトークンを含んでいるため、
 * `cache_read_input_tokens` は `input_tokens` の「内訳（部分集合）」であって、別に足すべき項ではない。
 * コンテキストサイズを `input + cache_read (+ cache_creation)` で計算してはならない（二重計上になる）。
 *
 * 【補足】入力トークン数 ÷ モデルの最大入力トークン数 を 0〜1 に丸めて usage.context_usage_ratio に書き込む
 * （戻り値なし、引数を直接変更する）。UI のコンテキスト使用率表示や自動圧縮の判断材料になる【推測】。
 * maxInputTokens が不明・不正なら何もしない。
 * 呼び出し元: core/src/event-bus/llm/inference.ts、core/src/core/model-request-execution.ts など。
 */
export function annotateContextUsageRatio(
  usage: NonNullableUsage,
  maxInputTokens: number | undefined,
): void {
  if (
    typeof maxInputTokens !== 'number' ||
    !Number.isFinite(maxInputTokens) ||
    maxInputTokens <= 0
  ) {
    return;
  }

  if (!Number.isFinite(usage.input_tokens)) {
    return;
  }

  (usage as NonNullableUsage & Record<string, unknown>)['context_usage_ratio'] =
    Math.min(1, Math.max(0, usage.input_tokens / maxInputTokens));
}

/**
 * 跨请求求和：将多轮 usage 累加到一起，用于 agent-loop 累积整个会话的 usage。
 *
 * 对于非数值字段（service_tier / inference_geo / iterations / speed），
 * 取 next 的值（后者优先）。
 *
 * 日本語
 * リクエストをまたいだ合計: 複数ターンの usage を足し合わせる。agent-loop がセッション全体の usage を
 * 累積するために使う。
 *
 * 数値でないフィールド（service_tier / inference_geo / iterations / speed）は next の値を採用する（後勝ち）。
 *
 * 【補足】処理の流れ:
 * 1. next が無い場合: accumulated のコピーを返す（ネストしたオブジェクト・配列も複製して共有を避ける）。
 *    credits / original_credits / billable は合算対象外なので削除する。
 * 2. next がある場合: 各トークン数・サーバーツール利用回数・キャッシュ作成内訳を足し算する。
 *    request_id と context_usage_ratio は next を優先し、値があるときだけ含める
 *    （`...(cond ? {...} : {})` は条件付きでプロパティを追加する TypeScript/JS の定番イディオム）。
 * 3. 列挙されない内部フィールド（思考トークン数・total_tokens）と、キャッシュ読み書きの
 *    「値が利用可能か」マーカーは通常のスプレッドではコピーされないため、最後に明示的に付け直す。
 *    total_tokens はどちらかに値がある場合のみ、無い側は getTotalTokenCount で推計して合計する。
 * 呼び出し元: core/src/event-bus/conversation/model-settled.ts、
 * cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts など。
 */
export function addAnthropicUsage(
  accumulated: Readonly<NonNullableUsage>,
  next?: Partial<NonNullableUsage> | null,
): NonNullableUsage {
  if (!next) {
    const result: NonNullableUsage = {
      ...accumulated,
      server_tool_use: { ...accumulated.server_tool_use },
      cache_creation: { ...accumulated.cache_creation },
      iterations: [...accumulated.iterations],
    };
    delete result.credits;
    delete result.original_credits;
    delete result.billable;
    attachThinkingTokenCount(
      result,
      readOptionalThinkingTokenCount(accumulated),
    );
    attachTotalTokenCount(result, readOptionalTotalTokenCount(accumulated));
    markCacheReadUsageAvailable(
      result,
      isCacheReadUsageAvailable(accumulated),
    );
    markCacheWriteUsageAvailable(
      result,
      isCacheWriteUsageAvailable(accumulated),
    );
    return result;
  }

  const requestId = next.request_id ?? accumulated.request_id;
  const contextUsageRatio =
    (next as Record<string, unknown>)['context_usage_ratio'] ??
    (accumulated as Record<string, unknown>)['context_usage_ratio'];
  const hasContextUsageRatio =
    typeof contextUsageRatio === 'number' && Number.isFinite(contextUsageRatio);
  const result: NonNullableUsage = {
    input_tokens: accumulated.input_tokens + (next.input_tokens ?? 0),
    output_tokens: accumulated.output_tokens + (next.output_tokens ?? 0),
    cache_creation_input_tokens:
      accumulated.cache_creation_input_tokens +
      (next.cache_creation_input_tokens ?? 0),
    cache_read_input_tokens:
      accumulated.cache_read_input_tokens + (next.cache_read_input_tokens ?? 0),
    server_tool_use: {
      web_search_requests:
        accumulated.server_tool_use.web_search_requests +
        (next.server_tool_use?.web_search_requests ?? 0),
      web_fetch_requests:
        accumulated.server_tool_use.web_fetch_requests +
        (next.server_tool_use?.web_fetch_requests ?? 0),
    },
    cache_creation: {
      ephemeral_1h_input_tokens:
        accumulated.cache_creation.ephemeral_1h_input_tokens +
        (next.cache_creation?.ephemeral_1h_input_tokens ?? 0),
      ephemeral_5m_input_tokens:
        accumulated.cache_creation.ephemeral_5m_input_tokens +
        (next.cache_creation?.ephemeral_5m_input_tokens ?? 0),
    },
    service_tier: next.service_tier ?? accumulated.service_tier,
    inference_geo: next.inference_geo ?? accumulated.inference_geo,
    iterations: next.iterations ?? accumulated.iterations,
    speed: next.speed ?? accumulated.speed,
    ...(requestId !== undefined ? { request_id: requestId } : {}),
    ...(hasContextUsageRatio ? { context_usage_ratio: contextUsageRatio } : {}),
  };
  const thinkingTokens =
    (readOptionalThinkingTokenCount(accumulated) ?? 0) +
    (readOptionalThinkingTokenCount(next) ?? 0);
  const accumulatedTotalTokens = readOptionalTotalTokenCount(accumulated);
  const nextTotalTokens = readOptionalTotalTokenCount(next);
  const totalTokens =
    accumulatedTotalTokens !== undefined || nextTotalTokens !== undefined
      ? (accumulatedTotalTokens ?? getTotalTokenCount(accumulated)) +
        (nextTotalTokens ?? getTotalTokenCount(next))
      : undefined;
  attachTotalTokenCount(result, totalTokens);
  attachThinkingTokenCount(result, thinkingTokens);
  markCacheReadUsageAvailable(
    result,
    isCacheReadUsageAvailable(accumulated) || isCacheReadUsageAvailable(next),
  );
  markCacheWriteUsageAvailable(
    result,
    isCacheWriteUsageAvailable(accumulated) ||
      isCacheWriteUsageAvailable(next),
  );
  return result;
}
