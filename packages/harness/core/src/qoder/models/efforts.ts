/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  parseReasoningEffortLevel,
  type ReasoningEffortLevel,
} from '../../config/model-values.js';

// 【補足】このファイルの役割: モデルカタログの「推論努力度（reasoning effort）」メタデータを正規化する。
// reasoning effort は思考型モデルにどれだけ考えさせるかの段階（none/low/medium/high/xhigh/max）。
// - サーバーから来る形式が配列・カンマ区切り文字列・オブジェクトとまちまちなので、ここで統一形に変換する。
// - getSupportedReasoningEfforts は cli/src/ui/utils/reasoningEffort.ts（effort 選択 UI）から使われる。
// - 個々の値の解釈は core/src/config/model-values.ts の parseReasoningEffortLevel に委ねる。

// 【補足】プレーンオブジェクト（配列・null 以外の object）なら Record として返し、それ以外は undefined。
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// 【補足】efforts=対応段階の一覧、defaultEffort=既定段階、supportsDisabled=思考を無効化（none）できるか。
export interface ParsedModelEfforts {
  efforts: ReasoningEffortLevel[];
  defaultEffort?: ReasoningEffortLevel;
  supportsDisabled: boolean;
}

// 【補足】段階一覧だけが欲しい場合の簡易版。`?.` は左辺が undefined なら全体を undefined にする（null 安全な参照）。
export function normalizeModelEfforts(
  raw: unknown,
): ReasoningEffortLevel[] | undefined {
  return normalizeModelEffortMetadata(raw)?.efforts;
}

function readDefaultEffortFlag(value: unknown): boolean {
  const record = asRecord(value);
  return record?.['is_default'] === true || record?.['isDefault'] === true;
}

// 【補足】値の配列を有効な段階だけに絞り、出現順を保って重複排除する（'off' 等の別名は 'none' に変換される）。
function normalizeEffortValues(
  values: readonly unknown[],
): ReasoningEffortLevel[] | undefined {
  if (values.length === 0) return undefined;

  const out: ReasoningEffortLevel[] = [];
  const seen = new Set<ReasoningEffortLevel>();
  for (const value of values) {
    const effort = parseReasoningEffortLevel(value);
    if (!effort || seen.has(effort)) continue;
    seen.add(effort);
    out.push(effort);
  }
  return out.length > 0 ? out : undefined;
}

// 【補足】3 つの入力形式を受け付ける:
//   1. 配列: ["low", "high"]
//   2. 文字列: "low, medium high"（カンマまたは空白区切り）
//   3. オブジェクト: { "low": {}, "high": { "is_default": true } } — キーが段階名、値の is_default/isDefault で既定を示す
// どの形式でも supportsDisabled はここでは常に false（無効化可否は別フィールド supports_disabled で表される）。
export function normalizeModelEffortMetadata(
  raw: unknown,
): ParsedModelEfforts | undefined {
  if (Array.isArray(raw)) {
    const efforts = normalizeEffortValues(raw);
    return efforts ? { efforts, supportsDisabled: false } : undefined;
  }

  if (typeof raw === 'string') {
    const efforts = normalizeEffortValues(raw.split(/[,\s]+/));
    return efforts ? { efforts, supportsDisabled: false } : undefined;
  }

  const record = asRecord(raw);
  if (!record) return undefined;

  const efforts = normalizeEffortValues(Object.keys(record));
  if (!efforts) return undefined;

  let defaultEffort: ReasoningEffortLevel | undefined;
  for (const [key, value] of Object.entries(record)) {
    const effort = parseReasoningEffortLevel(key);
    if (!effort || !readDefaultEffortFlag(value)) continue;
    defaultEffort = effort;
    break;
  }

  return defaultEffort
    ? { efforts, defaultEffort, supportsDisabled: false }
    : { efforts, supportsDisabled: false };
}

// 【補足】UI に出す選択肢を返す。モデルが supports_disabled なら 'none'（思考なし）を末尾に追加する（重複は避ける）。
// 引数型をインラインのオブジェクト型で書いており、この形を満たす任意のオブジェクトを渡せる（構造的型付け）。
export function getSupportedReasoningEfforts(model: {
  efforts?: readonly string[] | null;
  supports_disabled?: boolean | null;
  supportsDisabled?: boolean | null;
}): ReasoningEffortLevel[] {
  const efforts = normalizeModelEfforts(model.efforts ?? []) ?? [];
  if (model.supports_disabled !== true && model.supportsDisabled !== true) {
    return efforts;
  }
  return efforts.includes('none') ? efforts : [...efforts, 'none'];
}
