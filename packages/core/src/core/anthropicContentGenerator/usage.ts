/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import { setGenAiUsageProvenance } from '../../telemetry/gen-ai-usage.js';

// 【補足】このファイルの役割: Anthropic API が返すトークン使用量（usage）を、
// コードベース共通の Gemini 形式 `usageMetadata`（GenerateContentResponseUsageMetadata）に正規化する。
// - 呼び出し元: ./converter.ts の convertAnthropicResponseToGemini()（非ストリーミング応答）、
//   ./anthropicContentGenerator.ts のストリーミング処理（message_start / message_delta 受信時）。
// - 出力の promptTokenCount は UI のフッター表示（コンテキスト使用量）や
//   チャット圧縮の判定などに使われるため、正しく合算されないと表示や圧縮タイミングがずれる。

// 【補足】buildAnthropicUsageMetadata() の入力。
// - inputTokens: キャッシュ対象外の入力トークン（Anthropic の input_tokens）
// - cacheReadTokens: プロンプトキャッシュから読み出したトークン（cache_read_input_tokens）
// - cacheCreationTokens: 今回キャッシュに書き込んだトークン（cache_creation_input_tokens）
// - outputTokens: 出力トークン。ストリーミング途中では未確定のため省略可能（`?:`）
// - *Reported: API がそのフィールドを実際に返したか（0 と「未報告」を区別するためのフラグ）
export interface AnthropicTokenParts {
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens?: number;
  cacheReadTokensReported?: boolean;
  cacheCreationTokensReported?: boolean;
}

/**
 * Normalize Anthropic-side token counts into Gemini's `usageMetadata` shape.
 *
 * Anthropic reports the prompt across three mutually-exclusive fields:
 * `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`.
 * The full prompt is the sum.
 *
 * `cache_creation_input_tokens` is unique to Anthropic's protocol — OpenAI
 * has no equivalent — so its presence is a strong signal the response
 * follows real Anthropic semantics. Use that as the primary discriminator:
 *
 *   - cache_creation field reported → Anthropic semantics, sum all three
 *   - else if cache_read > 0 and input ≥ cache_read → OpenAI-style on the
 *     Anthropic protocol (input already covers the cached portion), trust
 *     input alone
 *   - else                → sum (when no cache activity, sum equals input)
 *
 * An earlier version of this guard compared `inputTokens` to *both* cache
 * fields and fell back to "input alone" whenever input was the larger
 * value. That mis-fired on long real Anthropic conversations: once enough
 * history accumulates, `inputTokens` naturally grows past
 * `cache_creation_input_tokens`, which would silently drop the cache
 * portion from the displayed prompt size and produce a one-shot Footer
 * "drop" at the crossover point.
 *
 * 日本語
 * Anthropic 側のトークン数を Gemini の `usageMetadata` 形式に正規化する。
 *
 * Anthropic はプロンプトを互いに重複しない 3 つのフィールドに分けて報告する:
 * `input_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens`。
 * プロンプト全体はその合計である。
 *
 * `cache_creation_input_tokens` は Anthropic プロトコル固有で OpenAI には相当するものがない。
 * そのため、このフィールドがあれば応答は本物の Anthropic の意味論に従っているという強い手がかりになる。
 * これを主な判別材料とする:
 *
 *   - cache_creation フィールドが報告されている → Anthropic 意味論。3 つを合計する
 *   - そうでなく cache_read > 0 かつ input ≥ cache_read → Anthropic プロトコル上の OpenAI 流
 *     （input が既にキャッシュ分を含んでいる）。input だけを信用する
 *   - それ以外 → 合計する（キャッシュ利用がなければ合計は input と等しい）
 *
 * 以前の版では `inputTokens` を両方のキャッシュフィールドと比較し、input の方が大きければ
 * 常に「input のみ」にフォールバックしていた。これは長い本物の Anthropic 会話で誤作動した:
 * 履歴が十分たまると `inputTokens` が自然に `cache_creation_input_tokens` を上回り、
 * 表示上のプロンプトサイズからキャッシュ分が黙って抜け落ち、その境目でフッターの値が
 * 一度だけ「急減」して見えてしまっていた。
 *
 * 【補足】具体例: input=1000, cache_read=50000, cache_creation=0（未報告）→ input < cache_read
 * なので合計 51000。OpenAI 互換ゲートウェイで input=51000, cache_read=50000 → input ≥ cache_read
 * なので 51000（input のみ）。二重計上を避けつつ本物の Anthropic を取りこぼさない設計。
 */
export function buildAnthropicUsageMetadata(
  parts: AnthropicTokenParts,
): GenerateContentResponseUsageMetadata {
  const { inputTokens, cacheReadTokens, cacheCreationTokens, outputTokens } =
    parts;
  const looksLikeOpenAi =
    parts.cacheCreationTokensReported !== true &&
    cacheCreationTokens === 0 &&
    cacheReadTokens > 0 &&
    inputTokens >= cacheReadTokens;
  const promptTotal = looksLikeOpenAi
    ? inputTokens
    : inputTokens + cacheReadTokens + cacheCreationTokens;
  // 【補足】`...(cond ? {...} : {})` はスプレッド構文による条件付きプロパティ追加。
  // outputTokens が未確定（undefined）のときは candidatesTokenCount/totalTokenCount を
  // キーごと付けない（undefined 値のキーを作らない）。
  const usage: GenerateContentResponseUsageMetadata = {
    promptTokenCount: promptTotal,
    cachedContentTokenCount: cacheReadTokens,
    ...(outputTokens !== undefined
      ? {
          candidatesTokenCount: outputTokens,
          totalTokenCount: promptTotal + outputTokens,
        }
      : {}),
  };
  // 【補足】テレメトリ（telemetry/gen-ai-usage.ts）向けに「どの値が実際に API から報告されたか」
  // という出所情報（provenance）を usage オブジェクトに付随させる。
  // 実体は WeakMap（usage オブジェクト → provenance）への登録で、usage 自体のプロパティは増えない。
  // 後で getGenAiUsageProvenance() で取り出される。
  setGenAiUsageProvenance(usage, {
    cachedInputTokensReported: parts.cacheReadTokensReported === true,
    cacheCreationInputTokens:
      parts.cacheCreationTokensReported === true
        ? cacheCreationTokens
        : undefined,
  });
  return usage;
}
