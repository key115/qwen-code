/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { buildAnthropicUsageMetadata } from './usage.js';
import { getGenAiUsageProvenance } from '../../telemetry/gen-ai-usage.js';

// 【補足】このファイルの役割: ./usage.ts の buildAnthropicUsageMetadata() の単体テスト。
// Anthropic の 3 つの入力トークン欄（input / cache_read / cache_creation）を
// Gemini 形式の usageMetadata（promptTokenCount など）へ正しく合算できるかを検証する。
// 特に「本物の Anthropic（3 欄は互いに排他で合計が全体）」と
// 「Anthropic プロトコルを話す OpenAI 系ゲートウェイ（input が既にキャッシュ分を含む）」の
// 判別ロジックが二重計上・取りこぼしを起こさないことが焦点。
// promptTokenCount は CLI フッターのコンテキスト使用量表示やチャット圧縮判定に使われるため、
// ここが狂うと表示値の急変や圧縮タイミングのずれにつながる。

describe('buildAnthropicUsageMetadata', () => {
  // 【補足】標準の Anthropic 意味論: input と cache_read が別枠なので合計 30,000 になることを確認。
  // input(5,000) < cache_read(25,000) なので OpenAI 流とは判定されない。
  it('sums all three prompt fields under standard Anthropic semantics', () => {
    expect(
      buildAnthropicUsageMetadata({
        inputTokens: 5_000,
        cacheReadTokens: 25_000,
        cacheCreationTokens: 0,
        outputTokens: 1_000,
      }),
    ).toEqual({
      promptTokenCount: 30_000,
      candidatesTokenCount: 1_000,
      totalTokenCount: 31_000,
      cachedContentTokenCount: 25_000,
    });
  });

  // 【補足】初回のキャッシュ書き込み（cache_creation のみ非 0）でも合計されることを確認。
  // cache_creation は Anthropic 固有の欄なので、値があれば Anthropic 意味論とみなされる。
  it('sums when only cache_creation is set (first cache write)', () => {
    expect(
      buildAnthropicUsageMetadata({
        inputTokens: 10_000,
        cacheReadTokens: 0,
        cacheCreationTokens: 20_000,
        outputTokens: 500,
      }),
    ).toEqual({
      promptTokenCount: 30_000,
      candidatesTokenCount: 500,
      totalTokenCount: 30_500,
      cachedContentTokenCount: 0,
    });
  });

  // 【補足】OpenAI 互換ゲートウェイの典型: input(30,000) ≥ cache_read(25,000) かつ
  // cache_creation 未報告 → input が既にキャッシュ分を含むとみなし、input だけを採用する（二重計上防止）。
  it('uses inputTokens alone when it already covers cache fields (OpenAI semantics on Anthropic protocol)', () => {
    expect(
      buildAnthropicUsageMetadata({
        inputTokens: 30_000,
        cacheReadTokens: 25_000,
        cacheCreationTokens: 0,
        outputTokens: 800,
      }),
    ).toEqual({
      promptTokenCount: 30_000,
      candidatesTokenCount: 800,
      totalTokenCount: 30_800,
      cachedContentTokenCount: 25_000,
    });
  });

  // 【補足】上のテストと同じ数値だが、cache_creation が「0 として明示的に報告された」場合は
  // 本物の Anthropic と判定して合計（55,000）する。*Reported フラグで
  // 「0」と「欄自体が無い」を区別していることの検証。
  it('includes cache reads when Anthropic explicitly reports zero cache creation', () => {
    expect(
      buildAnthropicUsageMetadata({
        inputTokens: 30_000,
        cacheReadTokens: 25_000,
        cacheCreationTokens: 0,
        outputTokens: 800,
        cacheReadTokensReported: true,
        cacheCreationTokensReported: true,
      }),
    ).toEqual({
      promptTokenCount: 55_000,
      candidatesTokenCount: 800,
      totalTokenCount: 55_800,
      cachedContentTokenCount: 25_000,
    });
  });

  // 【補足】キャッシュ利用が無い場合は合計＝input となり、どちらの判定でも同じ値になることの確認。
  it('reports inputTokens directly when no cache fields are present', () => {
    expect(
      buildAnthropicUsageMetadata({
        inputTokens: 12_345,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 678,
      }),
    ).toEqual({
      promptTokenCount: 12_345,
      candidatesTokenCount: 678,
      totalTokenCount: 13_023,
      cachedContentTokenCount: 0,
    });
  });

  it('keeps summing when inputTokens grows past cache_creation in a long Anthropic conversation', () => {
    // Regression: an earlier guard mis-classified this as OpenAI-style
    // (because input >= cache_creation) and dropped the cache_creation
    // portion, producing a one-shot Footer "drop" at the crossover point.
    // 回帰テスト: 以前のガードは（input >= cache_creation だったため）これを OpenAI 流と誤判定し、
    // cache_creation 分を落としていた。その結果、境目でフッター表示の値が一度だけ「急減」していた。
    expect(
      buildAnthropicUsageMetadata({
        inputTokens: 50_000,
        cacheReadTokens: 0,
        cacheCreationTokens: 32_088,
        outputTokens: 200,
      }),
    ).toEqual({
      promptTokenCount: 82_088,
      candidatesTokenCount: 200,
      totalTokenCount: 82_288,
      cachedContentTokenCount: 0,
    });
  });

  it('sums all three buckets when a warm turn both reads and writes cache (real Anthropic mid-conversation)', () => {
    // Mid-conversation turn on real Anthropic: the system+tools prefix is
    // served from cache (cache_read) AND a new cache breakpoint extends
    // the cached region further into the conversation (cache_creation > 0).
    // input_tokens carries only the still-non-cached tail. All three buckets
    // are mutually exclusive on real Anthropic so the prompt total is their
    // sum, and `cachedContentTokenCount` reports the read portion only.
    //
    // 日本語
    // 本物の Anthropic での会話途中のターン: system＋tools の先頭部分はキャッシュから読まれ（cache_read）、
    // さらに新しいキャッシュブレークポイント（cache breakpoint）がキャッシュ範囲を会話の奥へ広げる
    // （cache_creation > 0）。input_tokens はまだキャッシュされていない末尾部分だけを表す。
    // 本物の Anthropic では 3 つの欄は互いに排他なのでプロンプト合計はその和となり、
    // `cachedContentTokenCount` は読み出し分だけを報告する。
    expect(
      buildAnthropicUsageMetadata({
        inputTokens: 2_500,
        cacheReadTokens: 32_088,
        cacheCreationTokens: 8_700,
        outputTokens: 400,
      }),
    ).toEqual({
      promptTokenCount: 43_288,
      candidatesTokenCount: 400,
      totalTokenCount: 43_688,
      cachedContentTokenCount: 32_088,
    });
  });

  // 【補足】すべて 0 のときに NaN や例外にならず 0 を返すことの確認（境界値）。
  it('handles all-zero usage cleanly', () => {
    expect(
      buildAnthropicUsageMetadata({
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
      }),
    ).toEqual({
      promptTokenCount: 0,
      candidatesTokenCount: 0,
      totalTokenCount: 0,
      cachedContentTokenCount: 0,
    });
  });

  // 【補足】ストリーミングの message_start 時点など outputTokens が未確定のときは、
  // candidatesTokenCount / totalTokenCount のキー自体を出さないことを確認
  // （toEqual は undefined 値のキーと欠落キーを同一視するが、意図は「キーを付けない」）。
  it('omits output and total before output usage is reported', () => {
    expect(
      buildAnthropicUsageMetadata({
        inputTokens: 2,
        cacheReadTokens: 3,
        cacheCreationTokens: 4,
        cacheReadTokensReported: true,
        cacheCreationTokensReported: true,
      }),
    ).toEqual({
      promptTokenCount: 9,
      cachedContentTokenCount: 3,
    });
  });

  // 【補足】テレメトリ用の出所情報（provenance）が usage オブジェクトの外（WeakMap）に
  // 記録され、公開される usage の形は変わらないことを確認する。
  // getGenAiUsageProvenance() は telemetry/gen-ai-usage.ts で、OpenTelemetry の GenAI 属性出力時に使われる。
  it('records cache provenance without changing the public usage shape', () => {
    const usage = buildAnthropicUsageMetadata({
      inputTokens: 10,
      cacheReadTokens: 0,
      cacheCreationTokens: 5,
      outputTokens: 2,
      cacheReadTokensReported: true,
      cacheCreationTokensReported: true,
    });

    expect(usage).toEqual({
      promptTokenCount: 15,
      candidatesTokenCount: 2,
      totalTokenCount: 17,
      cachedContentTokenCount: 0,
    });
    expect(getGenAiUsageProvenance(usage)).toEqual({
      cachedInputTokensReported: true,
      cacheCreationInputTokens: 5,
    });
  });
});
