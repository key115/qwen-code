/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール名（特に MCP ツールの `mcp__<server>__<tool>` 形式）を、
// LLM プロバイダー（Gemini / OpenAI 互換 / Anthropic 互換）が受け付ける関数名の制約
// （英字始まり、英数字と _ - のみ、最大 63 文字程度）に合わせて正規化する。
// 長すぎる/不正文字を含む名前はハッシュ付きの決定的（deterministic）な名前に変換するので、
// 同じ入力からは常に同じ名前が得られ、会話履歴との対応が崩れない。
// 主な呼び出し元: packages/core/src/tools/mcp-tool.ts、tools/tool-registry.ts、
// core/openaiContentGenerator/converter.ts、core/anthropicContentGenerator/converter.ts、
// permissions/rule-parser.ts（権限ルールの旧名互換）、core/coreToolScheduler.ts。

/** Maximum accepted function-name length across supported providers. （サポートする全プロバイダーで受け付けられる関数名の最大長） */
const MAX_TOOL_NAME_LENGTH = 63;
// 【補足】プロバイダー安全な名前: 英字で始まり、英数字・アンダースコア・ハイフンのみ。
const PROVIDER_SAFE_TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;

/**
 * Head window `generateLegacyMcpToolName` keeps when middle-truncating past
 * the 63-character budget. Only these characters of a truncated reduction
 * are positionally faithful to the name it reduced — the injected `'___'`
 * and the shifted tail are not — so provenance gates and prefix matching
 * must never read past them (R12-1, R12-2).
 *
 * 日本語
 * `generateLegacyMcpToolName` が 63 文字の上限を超えて中間を切り詰める際に残す先頭部分の長さ。
 * 切り詰めた結果のうち、元の名前と位置的に一致しているのはこの先頭の文字だけである（挿入される `'___'` と
 * ずらされた末尾は一致しない）。そのため、由来の判定（provenance gate）や前方一致の比較は、
 * この範囲より先を決して読んではならない（R12-1、R12-2）。
 */
export const LEGACY_REDUCTION_HEAD_LENGTH = 28;

/**
 * Produces a deterministic name accepted by Gemini and stricter
 * OpenAI-compatible and Anthropic-compatible providers.
 *
 * 日本語
 * Gemini、および制約のより厳しい OpenAI 互換・Anthropic 互換のプロバイダーが受け付ける、決定的な名前を生成する。
 *
 * 【補足】既に安全な名前ならそのまま返す。そうでなければ不正文字を `_` に置換し、
 * 元の名前のハッシュを `_xxxxxxx` として末尾に付け、全体を 63 文字以内に収める
 * （切り詰めで別名同士が衝突しないよう、元の名前全体から計算したハッシュで区別する）。
 */
export function normalizeToolNameForProvider(name: string): string {
  if (
    name.length <= MAX_TOOL_NAME_LENGTH &&
    PROVIDER_SAFE_TOOL_NAME.test(name)
  ) {
    return name;
  }

  const normalized = sanitizeToolNameForProvider(name);

  const suffix = `_${stableToolNameHash(name)}`;
  return `${normalized.slice(0, MAX_TOOL_NAME_LENGTH - suffix.length)}${suffix}`;
}

/** Character-only normalization for code that needs an MCP server prefix. （MCP サーバー接頭辞が必要なコード向けの、文字種だけの正規化。不正文字を `_` に置換し、英字で始まらなければ `tool_` を前置する。長さは制限しない） */
export function sanitizeToolNameForProvider(name: string): string {
  const sanitized = name.replace(/[^A-Za-z0-9_-]/g, '_');
  return /^[A-Za-z]/.test(sanitized) ? sanitized : `tool_${sanitized}`;
}

/** Only legacy MCP names need normalization when converting stored history. （保存済みの会話履歴を変換する際、正規化が必要なのは旧来の MCP ツール名（`mcp__` で始まるもの）だけである） */
export function normalizeMcpToolName(name: string): string {
  return name.startsWith('mcp__') ? normalizeToolNameForProvider(name) : name;
}

/** Recreates the pre-provider-compatibility name for persisted settings. （保存済み設定のために、プロバイダー互換対応より前の旧ツール名を再現する） */
// 【補足】旧方式: `.` も許容し、63 文字を超えたら「先頭 28 文字 + '___' + 末尾 32 文字」に中間を切り詰める。
// 例えば権限設定（settings.json）に旧名で書かれたツールを新しい名前と照合するために使う。
export function generateLegacyMcpToolName(name: string): string {
  let legacyName = name.replace(/[^A-Za-z0-9_.-]/g, '_');
  if (legacyName.length > MAX_TOOL_NAME_LENGTH) {
    legacyName =
      legacyName.slice(0, LEGACY_REDUCTION_HEAD_LENGTH) +
      '___' +
      legacyName.slice(-32);
  }
  return legacyName;
}

/** FNV-1a keeps aliases stable without adding a runtime crypto dependency. （FNV-1a ハッシュにより、実行時の暗号ライブラリ依存を増やさずに別名を安定させる） */
// 【補足】FNV-1a: オフセット基底 2166136261 から始め、各文字で XOR → FNV 素数 16777619 を乗算する
// 軽量な非暗号ハッシュ。Math.imul は 32 ビット整数の乗算（オーバーフローを Java の int と同様に切り捨てる）。
// `>>> 0` で符号なし 32 ビット整数にし、36 進数 7 桁（ゼロ埋め）の文字列にする。
function stableToolNameHash(name: string): string {
  let hash = 2166136261;
  for (let index = 0; index < name.length; index += 1) {
    hash = Math.imul(hash ^ name.charCodeAt(index), 16777619);
  }
  return (hash >>> 0).toString(36).padStart(7, '0');
}
