/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export interface ModelPricing {
  inputPerMillionTokens?: number;
  outputPerMillionTokens?: number;
}

export function calculateCost(args: {
  inputTokens: number;
  outputTokens: number;
  pricing?: ModelPricing;
}): number | null {
  const { inputTokens, outputTokens, pricing } = args;

  if (!pricing) return null;

  // `null` means "no cost to report", which is how callers read it: the stats
  // table renders it as `N/A` and hides the whole Cost section when no model
  // produces a number. Two things can make a cost unreportable -- no price is
  // configured, or the model recorded no usage -- and both are decided here,
  // before any arithmetic.
  //
  // 日本語
  // `null` は報告できる費用がないことを示す。呼び出し元の統計表は
  // `N/A` と表示し、どのモデルも数値を返さなければ Cost セクション全体を隠す。
  // 費用を報告できないのは、単価が未設定か、モデルの使用量が記録されて
  // いない場合。どちらもここで、
  // 費用を計算する前に判定する。
  if (
    pricing.inputPerMillionTokens == null &&
    pricing.outputPerMillionTokens == null
  ) {
    return null;
  }
  if (inputTokens <= 0 && outputTokens <= 0) {
    return null;
  }

  // Past this point the cost is knowable, so it is returned even when it comes
  // out as exactly zero. Testing the total instead conflated a zero cost with
  // an unknown one: a model the user had deliberately priced at 0 -- a free
  // OpenRouter variant, a local Ollama or LM Studio model -- reported `N/A`
  // despite $0.0000 being the correct and known answer, and the Cost section
  // disappeared entirely when that was the only model in the session.
  //
  // 日本語
  // ここより後では費用が分かるため、結果がちょうど 0 でも返す。
  // 合計値で判定すると、費用が 0 の場合と不明の場合を区別できなかった。
  // たとえばユーザーが意図的に単価を 0 にしたモデル（OpenRouter の無料版や
  // ローカルの Ollama、LM Studio のモデル）は、正確な費用が $0.0000 でも
  // `N/A` になった。セッションにそのモデルしかなければ、
  // Cost セクション自体が消えてしまっていた。
  const inputCost =
    pricing.inputPerMillionTokens != null
      ? (inputTokens / 1_000_000) * pricing.inputPerMillionTokens
      : 0;

  const outputCost =
    pricing.outputPerMillionTokens != null
      ? (outputTokens / 1_000_000) * pricing.outputPerMillionTokens
      : 0;

  return inputCost + outputCost;
}

/**
 * Legacy estimate for snapshots without per-event billable output counts.
 * An aggregate cannot detect partial usage inside the band; live telemetry
 * supplies an authoritative count computed before accumulation instead.
 *
 * `total - prompt` is the output under both usage conventions (reasoning
 * folded into `candidates`, or `thoughts` disjoint from it). Trust it only
 * inside the band those conventions allow: outside it an operand did not
 * survive the provider, and the subtraction would bill input as output. The
 * fallback sums instead of guessing whether `thoughts` is folded into
 * `candidates`: that depends on the provider's auth_type, which an
 * accumulated bucket no longer carries, and guessing wrong would drop a
 * disjoint provider's reasoning from the bill entirely (#15444).
 *
 * 日本語
 * イベントごとの課金対象の出力トークン数がないスナップショット向けの従来の推定。
 * 集計値からは許容範囲に収まる部分的な使用量報告を見抜けないため、
 * 稼働中のテレメトリでは集計前に算出した確定値を使う。
 * `total - prompt` で出力が得られるのは、推論が `candidates` に含まれる方式でも、
 * `thoughts` を別に報告する方式でも同じ。この値を使うのは、両方式が許容する範囲内に限る。
 * 範囲外なら、プロバイダーからどちらかの値が欠けて届き、差分では入力を出力として課金してしまう。
 * 代替計算では、`thoughts` が `candidates` に含まれるかを推測せず、合算する。
 * この違いを決めるプロバイダーの auth_type は集計後のバケットにはなく、
 * 推測を誤ると推論を別に報告するプロバイダーの推論分が課金から完全に漏れる（#15444）。
 */
export function billableOutputTokens(tokens: {
  prompt: number;
  candidates: number;
  thoughts: number;
  total: number;
}): number {
  const { prompt, candidates, thoughts, total } = tokens;
  const derived = total - prompt;
  if (derived >= candidates && derived <= candidates + thoughts) {
    return derived;
  }
  return candidates + thoughts;
}
