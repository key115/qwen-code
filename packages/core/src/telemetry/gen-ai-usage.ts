/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: トークン使用量（usageMetadata）の解釈を補助する。
// - setGenAiUsageProvenance / getGenAiUsageProvenance: 各プロバイダーの変換器
//   （openaiContentGenerator/converter.ts、openaiResponsesContentGenerator/responses-converter.ts、
//   anthropicContentGenerator/usage.ts）が Gemini 形式の usageMetadata に変換する際、その形式では表せない
//   「出所情報（provenance）」を横に添えておき、loggingContentGenerator.ts がスパン属性作成時に読み出す。
// - outputIncludesThoughts / outputTokenCount: 出力トークン数に推論（thinking）トークンが含まれるかが
//   プロバイダーによって異なる問題を吸収し、推論トークンを二重計上しない出力トークン数を求める。
//   uiTelemetry.ts、services/tokenUsageService.ts、services/usage-dashboard-service.ts などが使う。
import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import { AuthType } from '../utils/auth-type.js';

// 【補足】cachedInputTokensReported: プロバイダーがキャッシュ入力トークン数を実際に報告したか
// （0 と「報告なし」を区別するため）。cacheCreationInputTokens: キャッシュ作成（書き込み）に使った入力トークン数。
export interface GenAiUsageProvenance {
  cachedInputTokensReported?: boolean;
  cacheCreationInputTokens?: number;
}

// 【補足】usageMetadata オブジェクトをキーに出所情報を紐付ける。WeakMap なのでキーのオブジェクトが
// 不要になれば自動的に GC され、メモリリークしない（Java の WeakHashMap に相当）。
// usageMetadata 自体に独自フィールドを足さずに済むので、@google/genai の型を汚さない。
const usageProvenance = new WeakMap<
  GenerateContentResponseUsageMetadata,
  GenAiUsageProvenance
>();

// 【補足】出所情報を登録する（呼び出し元は上記の各プロバイダー変換器）。
export function setGenAiUsageProvenance(
  usage: GenerateContentResponseUsageMetadata,
  provenance: GenAiUsageProvenance,
): void {
  usageProvenance.set(usage, provenance);
}

// 【補足】出所情報を取り出す。loggingContentGenerator.ts の usageSpanMetadata() や cli 側の
// services/mod-model.ts から呼ばれる。登録が無ければ undefined。
export function getGenAiUsageProvenance(
  usage: GenerateContentResponseUsageMetadata | undefined,
): GenAiUsageProvenance | undefined {
  return usage ? usageProvenance.get(usage) : undefined;
}

/**
 * Whether the provider's output count already includes its reasoning, so
 * `thoughtsTokenCount` is part of `candidatesTokenCount` rather than added to
 * it: chat completions report `completion_tokens` and the Responses API
 * `output_tokens` that way, while Gemini reports thoughts apart.
 *
 * 日本語
 * プロバイダーが報告する出力トークン数に推論（reasoning）トークンが既に含まれているか。
 * 含まれている場合、`thoughtsTokenCount` は `candidatesTokenCount` に加算されるものではなく、
 * その一部である。Chat Completions の `completion_tokens` や Responses API の `output_tokens` は
 * この方式で報告されるが、Gemini は思考トークンを別枠で報告する。
 * 【補足】Qwen OAuth / Qwen サブスクリプションも OpenAI 互換 API を使うため「含む」側に分類される。
 */
export function outputIncludesThoughts(authType: string | undefined): boolean {
  return (
    authType === AuthType.USE_OPENAI ||
    authType === AuthType.USE_OPENAI_RESPONSES ||
    authType === AuthType.QWEN_OAUTH ||
    authType === AuthType.QWEN_SUBSCRIPTION
  );
}

/**
 * The output tokens of one response, reasoning counted once. A total that
 * lies in the band both conventions allow decides; otherwise the provider's
 * convention does.
 *
 * 日本語
 * 1 回の応答の出力トークン数を、推論トークンを 1 回だけ数える形で返す。合計値が両方の方式で
 * あり得る範囲に収まっていればそれで判断し、そうでなければプロバイダーの方式に従う。
 * 【補足】具体的には:
 *   1. derived = total - input を計算する。
 *   2. derived が output 以上かつ output + thoughts 以下なら、それが実際の出力トークン数とみなす
 *      （total が実測なので最も信頼できる）。
 *   3. そうでなければ、outputIncludesThoughts() が true のプロバイダーは output をそのまま、
 *      false（Gemini 等）は output + thoughts を返す。
 *   例: input=100, output=50, thoughts=30, total=180 → derived=80（50〜80 の範囲内）なので 80。
 */
export function outputTokenCount(
  counts: { input: number; output: number; thoughts: number; total: number },
  authType: string | undefined,
): number {
  const derived = counts.total - counts.input;
  if (
    counts.total > 0 &&
    derived >= counts.output &&
    derived <= counts.output + counts.thoughts
  )
    return derived;
  return outputIncludesThoughts(authType)
    ? counts.output
    : counts.output + counts.thoughts;
}
