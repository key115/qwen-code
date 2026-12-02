/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コンテキストウィンドウの使用内訳（システムプロンプト・ツール定義・メモリ・
// スキル・会話メッセージがそれぞれ何トークンを占めるか）を表す ContextUsageV1 を検証・正規化・
// JSON 化し、LLM リクエストのスパン属性 `qwen-code.context.usage` として記録するためのユーティリティ。
// - packages/core/src/telemetry/session-tracing.ts: スパン開始時に serializeContextUsageForSpanStart()、
//   応答受信後に normalizeContextUsage()（プロバイダーが返した実際の入力トークン数で補正）→ serializeContextUsage()
// - packages/core/src/telemetry/sdk-impl.ts: SDK 初期化時に configureContextUsageAttributeLengthLimit() で
//   OTel のスパン属性長制限を反映する。

// 【補足】スパン属性名と、属性値（JSON 文字列）の最大長 1024 文字。
export const CONTEXT_USAGE_ATTRIBUTE = 'qwen-code.context.usage';
const MAX_CONTEXT_USAGE_ATTRIBUTE_LENGTH = 1024;
// Longest JSON spelling of a non-negative finite number (24 characters).
// 非負の有限数を JSON で表したときの最長の綴り（24 文字）。
// 【補足】serializeContextUsageForSpanStart() で「確定後の最大サイズ」を見積もるためのダミー値。
const MAX_SERIALIZED_NON_NEGATIVE_NUMBER = 0.0000010000000000000002;
// 【補足】モジュールレベルの可変状態。configureContextUsageAttributeLengthLimit() で更新される。
let contextUsageAttributeLengthLimit = MAX_CONTEXT_USAGE_ATTRIBUTE_LENGTH;

// 【補足】内訳のカテゴリ。FIXED_* は事前に見積もれる固定部分、messages_tokens は
// 「プロバイダー報告の合計 − 固定部分」として後から算出される残り部分。
const FIXED_CATEGORY_KEYS = [
  'system_prompt_tokens',
  'builtin_tools_tokens',
  'mcp_tools_tokens',
  'memory_files_tokens',
  'skills_tokens',
] as const;
const CATEGORY_KEYS = [...FIXED_CATEGORY_KEYS, 'messages_tokens'] as const;

// 【補足】`(typeof ARR)[number]` は配列の要素型を取り出す型演算。as const 配列なら文字列リテラルのユニオンになる。
type FixedCategoryKey = (typeof FIXED_CATEGORY_KEYS)[number];

// 【補足】コンテキスト使用量のスキーマ（バージョン 1）。スパン属性として外部に出るので、キー名は snake_case。
// estimated: true は「推定値である」ことを常に明示するためのリテラル型フィールド。
export interface ContextUsageV1 {
  version: 1;
  window_size_tokens: number;
  breakdown: {
    system_prompt_tokens: number;
    builtin_tools_tokens: number;
    mcp_tools_tokens: number;
    memory_files_tokens: number;
    skills_tokens: number;
    messages_tokens: number;
  };
  compaction_reserve_tokens: number;
  available_before_compaction_tokens?: number;
  estimated: true;
}

// 【補足】OTel のスパン属性値の長さ制限が設定されていれば、1024 とそのうち小さい方を上限にする。
// 上限を超える JSON は属性として出さない（【推測】途中で切られた不正な JSON を出さないため）。
export function configureContextUsageAttributeLengthLimit(
  otelSpanAttributeValueLengthLimit: number | undefined,
): void {
  contextUsageAttributeLengthLimit =
    otelSpanAttributeValueLengthLimit !== undefined &&
    otelSpanAttributeValueLengthLimit > 0
      ? Math.min(
          MAX_CONTEXT_USAGE_ATTRIBUTE_LENGTH,
          otelSpanAttributeValueLengthLimit,
        )
      : MAX_CONTEXT_USAGE_ATTRIBUTE_LENGTH;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// 【補足】unknown な値を厳密に検証し、正しい ContextUsageV1 なら既知のキーだけを持つ新しいオブジェクト
// （正規形）を返す。不正なら undefined。余計なプロパティを除去するので、属性に想定外のデータが混ざらない。
// try/catch は getter が例外を投げるような異常オブジェクトへの防御【推測】。
export function cloneContextUsage(value: unknown): ContextUsageV1 | undefined {
  try {
    if (!isRecord(value)) return undefined;
    const breakdown = value['breakdown'];
    if (!isRecord(breakdown)) return undefined;
    const windowSizeTokens = value['window_size_tokens'];
    const compactionReserveTokens = value['compaction_reserve_tokens'];
    const availableBeforeCompactionTokens =
      value['available_before_compaction_tokens'];
    const categoryTokens = Object.fromEntries(
      CATEGORY_KEYS.map((key) => [key, breakdown[key]]),
    ) as Record<(typeof CATEGORY_KEYS)[number], unknown>;
    const valid =
      value['version'] === 1 &&
      value['estimated'] === true &&
      Number.isSafeInteger(windowSizeTokens) &&
      (windowSizeTokens as number) > 0 &&
      isNonNegativeFinite(compactionReserveTokens) &&
      (availableBeforeCompactionTokens === undefined ||
        isNonNegativeFinite(availableBeforeCompactionTokens)) &&
      CATEGORY_KEYS.every(
        (key) =>
          Number.isSafeInteger(categoryTokens[key]) &&
          (categoryTokens[key] as number) >= 0,
      );
    if (!valid) return undefined;
    return {
      version: 1,
      window_size_tokens: windowSizeTokens as number,
      breakdown: {
        system_prompt_tokens: categoryTokens.system_prompt_tokens as number,
        builtin_tools_tokens: categoryTokens.builtin_tools_tokens as number,
        mcp_tools_tokens: categoryTokens.mcp_tools_tokens as number,
        memory_files_tokens: categoryTokens.memory_files_tokens as number,
        skills_tokens: categoryTokens.skills_tokens as number,
        messages_tokens: categoryTokens.messages_tokens as number,
      },
      compaction_reserve_tokens: compactionReserveTokens as number,
      ...(availableBeforeCompactionTokens === undefined
        ? {}
        : {
            available_before_compaction_tokens:
              availableBeforeCompactionTokens as number,
          }),
      estimated: true,
    };
  } catch {
    return undefined;
  }
}

// 【補足】型ガード（`value is ContextUsageV1`）。true を返した後、呼び出し側では value がその型として扱われる。
export function isValidContextUsage(value: unknown): value is ContextUsageV1 {
  return cloneContextUsage(value) !== undefined;
}

// 【補足】事前推定のスナップショットを、プロバイダー（LLM API）が報告した実際の入力トークン合計
// providerTotal に合わせて補正する。
//  - 固定カテゴリの合計 ≤ providerTotal: 固定カテゴリはそのまま、messages_tokens = 差分。
//  - 固定カテゴリの合計 > providerTotal（推定が過大）: 固定カテゴリを比例配分で縮小し、
//    合計がちょうど providerTotal になるよう最大剰余法（largest remainder method）で端数を配る。
//    messages_tokens は 0。
// 掛け算で桁あふれしないよう BigInt（任意精度整数、リテラルは 0n のように書く）で計算する。
// 入力が不正なら元の snapshot をそのまま返す。
export function normalizeContextUsage(
  snapshot: ContextUsageV1,
  providerTotal: number,
): ContextUsageV1 {
  const validSnapshot = cloneContextUsage(snapshot);
  if (
    !validSnapshot ||
    !Number.isSafeInteger(providerTotal) ||
    providerTotal < 0
  ) {
    return snapshot;
  }

  const providerTotalBigInt = BigInt(providerTotal);
  const fixedSum = FIXED_CATEGORY_KEYS.reduce(
    (sum, key) => sum + BigInt(validSnapshot.breakdown[key]),
    0n,
  );

  let fixed: Record<FixedCategoryKey, number>;
  let messagesTokens: number;
  if (fixedSum > providerTotalBigInt) {
    const allocations = FIXED_CATEGORY_KEYS.map((key, index) => {
      const numerator =
        BigInt(validSnapshot.breakdown[key]) * providerTotalBigInt;
      return {
        key,
        index,
        floor: numerator / fixedSum,
        remainder: numerator % fixedSum,
      };
    });
    let remaining =
      providerTotalBigInt -
      allocations.reduce((sum, item) => sum + item.floor, 0n);
    const rankedAllocations = [...allocations].sort((left, right) => {
      if (left.remainder === right.remainder) {
        return left.index - right.index;
      }
      return left.remainder > right.remainder ? -1 : 1;
    });
    for (const allocation of rankedAllocations) {
      if (remaining === 0n) break;
      allocation.floor += 1n;
      remaining -= 1n;
    }
    fixed = Object.fromEntries(
      allocations.map((allocation) => [
        allocation.key,
        Number(allocation.floor),
      ]),
    ) as Record<FixedCategoryKey, number>;
    messagesTokens = 0;
  } else {
    fixed = Object.fromEntries(
      FIXED_CATEGORY_KEYS.map((key) => [key, validSnapshot.breakdown[key]]),
    ) as Record<FixedCategoryKey, number>;
    messagesTokens = Number(providerTotalBigInt - fixedSum);
  }

  return {
    ...validSnapshot,
    breakdown: {
      ...fixed,
      messages_tokens: messagesTokens,
    },
    available_before_compaction_tokens: Math.max(
      0,
      validSnapshot.window_size_tokens -
        validSnapshot.compaction_reserve_tokens -
        providerTotal,
    ),
  };
}

// 【補足】検証・正規化したうえで JSON 文字列にする。不正または長さ上限超過なら undefined。
export function serializeContextUsage(
  contextUsage: unknown,
): string | undefined {
  try {
    const canonical = cloneContextUsage(contextUsage);
    if (!canonical) return undefined;
    return serializeCanonicalContextUsage(canonical);
  } catch {
    return undefined;
  }
}

// 【補足】スパン開始時用のシリアライズ。現時点の値が上限内に収まるだけでなく、応答後に
// normalizeContextUsage() で messages_tokens と available_before_compaction_tokens が最大桁数に
// なっても上限内に収まる場合に限って返す。開始時は記録できたのに終了時の更新が上限超過で
// 記録できない、という不整合を避けるため【推測】。
export function serializeContextUsageForSpanStart(
  contextUsage: unknown,
): string | undefined {
  const canonical = cloneContextUsage(contextUsage);
  if (!canonical) return undefined;
  const serialized = serializeCanonicalContextUsage(canonical);
  if (!serialized) return undefined;

  const maximumFinalizedSize = serializeCanonicalContextUsage({
    ...canonical,
    breakdown: {
      ...canonical.breakdown,
      messages_tokens: Number.MAX_SAFE_INTEGER,
    },
    available_before_compaction_tokens: MAX_SERIALIZED_NON_NEGATIVE_NUMBER,
  });
  return maximumFinalizedSize ? serialized : undefined;
}

// 【補足】正規形を JSON 化し、現在の長さ上限以下なら返す（超えたら undefined）。
function serializeCanonicalContextUsage(
  contextUsage: ContextUsageV1,
): string | undefined {
  const serialized = JSON.stringify(contextUsage);
  return serialized.length <= contextUsageAttributeLengthLimit
    ? serialized
    : undefined;
}
