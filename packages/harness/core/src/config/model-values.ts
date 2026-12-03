/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定ファイル（JSON）やフロントマターなど「型が保証されない値」を
// 安全に読み取るための小さな変換関数群と、推論の努力度合い（reasoning effort）の定義。
// 引数はすべて unknown（Java の Object に近い）で受け、期待する型でなければ undefined を返す。
// 例外を投げずに undefined で「値なし」を表すのが TS でよく使われる書き方。
// 主な利用箇所: packages/harness/core/src/config/generation-config.ts、
// packages/harness/core/src/provider/utils/modelThinkingUtils.ts、
// packages/harness/cli/src/ui/commands/modelCommand.ts など。

/** Only accepts values that are already numbers. （すでに数値型である値だけを受け付ける。NaN・Infinity は除外） */
export function readNumberStrict(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

// 【補足】推論（thinking）にどれだけ労力をかけるかの段階。'none' は推論なし、'max' が最大。
// `as const` を付けると配列が読み取り専用のリテラル型（'none' | 'low' | ...）として扱われ、
// 次行の ReasoningEffortLevel 型（Java の enum に近い文字列ユニオン型）を配列から導出できる。
export const REASONING_EFFORT_LEVELS = [
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type ReasoningEffortLevel = (typeof REASONING_EFFORT_LEVELS)[number];

const VALID_EFFORT_LEVELS: ReadonlySet<string> = new Set(
  REASONING_EFFORT_LEVELS,
);

const REASONING_EFFORT_ALIASES: ReadonlyMap<string, ReasoningEffortLevel> =
  new Map([
    ['disabled', 'none'],
    ['off', 'none'],
  ]);

// 【補足】ユーザー入力の文字列を ReasoningEffortLevel に変換する。大文字小文字・前後空白は無視し、
// 'disabled' / 'off' は 'none' の別名として扱う。不正値は undefined。
// 例: ' HIGH ' → 'high', 'off' → 'none', 'ultra' → undefined。
// `normalized as ReasoningEffortLevel` は型アサーション（実行時チェックなしのキャスト）で、
// 直前の has() で妥当性を確認済みなので安全。
export function parseReasoningEffortLevel(
  value: unknown,
): ReasoningEffortLevel | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.toLowerCase().trim();
  const alias = REASONING_EFFORT_ALIASES.get(normalized);
  if (alias) return alias;
  return VALID_EFFORT_LEVELS.has(normalized)
    ? (normalized as ReasoningEffortLevel)
    : undefined;
}
// 【補足】旧来の「思考トークン予算（thinking budget、トークン数）」指定を、努力度合いの段階に
// 換算する。例: 0 以下→none, 〜1024→low, 〜8192→medium, 〜24576→high, 〜49152→xhigh, それ超→max。
// 予算指定しかない設定やモデル定義を、effort ベースの API に橋渡しするために使う。
export function reasoningEffortFromThinkingBudget(
  budget: number | undefined,
): ReasoningEffortLevel | undefined {
  if (budget === undefined) return undefined;
  if (budget <= 0) return 'none';
  if (budget <= 1024) return 'low';
  if (budget <= 8192) return 'medium';
  if (budget <= 24576) return 'high';
  if (budget <= 49152) return 'xhigh';
  return 'max';
}

/** Accepts numbers and numeric strings, coercing strings to numbers. （数値と数値形式の文字列を受け付け、文字列は数値に変換する） */
// 【補足】例: 42 → 42, ' 3.5 ' → 3.5, '' → undefined, 'abc' → undefined（Number('abc') は NaN）。
// 空文字を先に弾くのは、Number('') が 0 になってしまう JS の仕様を避けるため。
export function readNumberCoerce(value: unknown): number | undefined {
  if (typeof value === 'number')
    return !Number.isFinite(value) ? undefined : value;
  if (typeof value === 'string') {
    const normalized = value.trim();
    if (normalized === '') return undefined;
    const n = Number(normalized);
    return !Number.isFinite(n) ? undefined : n;
  }
  return undefined;
}

/** Coerces to integer, truncating decimals. （整数に変換する。小数部は切り捨て） */
export function readIntegerCoerce(value: unknown): number | undefined {
  const n = readNumberCoerce(value);
  return n !== undefined ? Math.trunc(n) : undefined;
}

/** Only accepts values that are already non-negative integers. （すでに 0 以上の整数である数値だけを受け付ける） */
export function readNonNegativeInteger(value: unknown): number | undefined {
  const number = readNumberStrict(value);
  return number !== undefined && Number.isInteger(number) && number >= 0
    ? number
    : undefined;
}

/** Only accepts values that are already finite, non-negative numbers. （すでに有限かつ 0 以上の数値だけを受け付ける） */
export function readNonNegativeNumber(value: unknown): number | undefined {
  const number = readNumberStrict(value);
  return number !== undefined && number >= 0 ? number : undefined;
}

/** Only accepts values that are already non-empty strings. （すでに空でない文字列である値だけを受け付ける） */
export function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Accepts any string, including the empty string. Use this instead of
 * {@link readString} when `''` carries meaning of its own and must be
 * distinguished from an absent value.
 *
 * 日本語
 * 空文字列を含む任意の文字列を受け付ける。`''` 自体に意味があり、値が無い場合と
 * 区別しなければならないときは {@link readString} の代わりにこちらを使う。
 * 【補足】例: 「空文字を設定して既定値を明示的に打ち消す」ような設定項目。
 */
export function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Checks if value is a plain object record. （値がプレーンなオブジェクト（連想配列）かを判定する） */
// 【補足】戻り値型 `value is Record<string, unknown>` は型ガード（type guard）。true を返した
// if ブロック内では value がその型として扱われる（Java の instanceof パターンマッチに近い）。
// JS では typeof null === 'object' で、配列も 'object' なので、両方を明示的に除外している。
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
