/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part, PartListUnion } from '@google/genai';
import type { Config } from '../config/config.js';
import {
  DEFAULT_IMAGE_TOKEN_ESTIMATE,
  estimatePartChars,
  resolveSlimmingConfig,
  TOKEN_TO_CHAR_RATIO,
} from '../services/compactionInputSlimming.js';

// 【補足】このファイルの役割: ツール出力（モデルへ返す Part 群）の大きさを
// 文字数と推定トークン数で測り、さらに「出自情報（provenance: どのツール呼び出しの出力か、
// どの予算で切り詰められたか）」を Part に見えない形で付けるためのヘルパー。
// - measureToolOutput は shell.ts / web-fetch.ts / web-search.ts / mcp-tool.ts /
//   truncation.ts / tool-response-finalizer.ts などから呼ばれる。
// - provenance は coreToolScheduler.ts で付与され、telemetry/types.ts が
//   テレメトリ（ツール出力サイズの計測イベント）用に読み出す。
// 推定トークン数は compactionInputSlimming.ts の文字数推定と TOKEN_TO_CHAR_RATIO を共有する。

// 【補足】chars は実際のテキスト文字数、estimatedTokens は画像などを含めた推定トークン数。
export interface ToolOutputSize {
  chars: number;
  estimatedTokens: number;
}

// 【補足】出力を切り詰めた予算（上限）がどこから来たかを表す文字列リテラルのユニオン型
// （Java の enum に相当）。'send_guard' は tool-response-finalizer.ts の送信前ガードによる切り詰め。
// 【推測】'per_tool' はツール個別設定、'global' は全体設定、'explicit' は明示指定、
// 'batch' は並列実行バッチ全体の予算に由来する。
export type ToolOutputBudgetSource =
  | 'per_tool'
  | 'global'
  | 'explicit'
  | 'batch'
  | 'send_guard';

// 【補足】ツール出力の出自情報。rawSize は切り詰め前のサイズ、budget/budgetSource/truncated は
// 切り詰めが起きた場合にだけ updateToolOutputBudget() で埋められる。
export interface ToolOutputProvenance {
  callId: string;
  toolName: string;
  promptId: string;
  toolType: 'native' | 'mcp';
  rawSize?: ToolOutputSize;
  budget?: number;
  budgetSource?: ToolOutputBudgetSource;
  truncated?: boolean;
}

// 【補足】Symbol キーなので JSON.stringify には出ず、モデルへのリクエストに混ざらない。
// ただし tool-output-recovery.ts と違い、ここでは通常の代入（列挙可能）で付けるため
// スプレッド構文でコピーすると Symbol キーのプロパティも一緒にコピーされる。
const provenanceKey = Symbol('tool-output-provenance');
type MeasuredPart = Part & { [provenanceKey]?: ToolOutputProvenance };

// 【補足】ツール出力の大きさを測る。
// - content は文字列 / Part / それらの配列のいずれも受け付ける（PartListUnion）。
// - imageConfig は画像 1 枚あたりの推定トークン数（数値）か、圧縮設定を読める Config。
// 処理: 各 Part のテキストと functionResponse.response の値（文字列はそのまま、
// それ以外は JSON 化した長さ）を数え、推定文字数をトークン比率で割ってトークン数にする。
export function measureToolOutput(
  content: PartListUnion,
  imageConfig:
    | number
    | Pick<Config, 'getChatCompression'> = DEFAULT_IMAGE_TOKEN_ESTIMATE,
): ToolOutputSize {
  const imageTokenEstimate =
    typeof imageConfig === 'number'
      ? imageConfig
      : resolveSlimmingConfig(imageConfig.getChatCompression?.())
          .imageTokenEstimate;
  const parts = (Array.isArray(content) ? content : [content]).map((part) =>
    typeof part === 'string' ? { text: part } : part,
  );
  let chars = 0;
  let estimatedChars = 0;
  for (const part of parts) {
    let partChars = 0;
    let structuredChars = 0;
    if (typeof part.text === 'string') partChars += part.text.length;
    const response = part.functionResponse?.response;
    if (response) {
      for (const value of Object.values(response)) {
        if (typeof value === 'string') {
          partChars += value.length;
          continue;
        }
        let nested = 0;
        try {
          nested = JSON.stringify(value)?.length ?? 0;
        } catch {
          // Unserializable payloads (circular, BigInt) contribute nothing here;
          // the wrapper floor still applies via estimatePartChars.
          //
          // 日本語
          // シリアライズできないペイロード（循環参照、BigInt）はここでは 0 として扱う。
          // ラッパー分の下限は estimatePartChars によって引き続き計上される。
        }
        partChars += nested;
        structuredChars += nested;
      }
    }
    chars += partChars;
    // ponytail: estimatePartChars bills a structured functionResponse only its
    // wrapper floor, so bill the structured values here instead of changing the
    // estimator that compaction, retention and /context all share. The guard
    // keeps this helper total: a part the estimator cannot serialize (circular,
    // BigInt) degrades to its counted textual chars instead of failing the tool
    // or model request this measurement only observes.
    //
    // 日本語
    // ponytail: estimatePartChars は構造化された functionResponse に対してラッパー分の下限しか
    // 計上しないので、圧縮（compaction）・保持（retention）・/context が共有する推定関数を
    // 変える代わりに、構造化された値の分をここで加算する。try/catch のガードはこの関数を
    // 全域関数（必ず値を返す）に保つためのもの: 推定関数がシリアライズできない Part
    // （循環参照、BigInt）は、この計測が観測しているだけのツールやモデルリクエストを
    // 失敗させるのではなく、数えたテキスト文字数に格下げして扱う。
    let estimated: number;
    try {
      estimated = estimatePartChars(part, imageTokenEstimate) + structuredChars;
    } catch {
      /* Telemetry is observational. （テレメトリは観測目的にすぎない。） */
      estimated = partChars;
    }
    estimatedChars += estimated;
  }
  return {
    chars,
    estimatedTokens: Math.ceil(estimatedChars / TOKEN_TO_CHAR_RATIO),
  };
}

// 【補足】Part に付いた出自情報を読む。付いていなければ undefined。
export function getToolOutputProvenance(
  part: Part,
): ToolOutputProvenance | undefined {
  return (part as MeasuredPart)[provenanceKey];
}

// 【補足】各 Part を浅くコピーし、Symbol キーで出自情報を付けた新しい配列を返す。
// 同じ provenance オブジェクトを全 Part で共有するので、後の updateToolOutputBudget による
// 書き換えは全 Part に反映される。
export function attachToolOutputProvenance(
  parts: Part[],
  provenance: ToolOutputProvenance,
): Part[] {
  return parts.map(
    (part): MeasuredPart => ({ ...part, [provenanceKey]: provenance }),
  );
}

// 【補足】切り詰めが起きたことを出自情報に記録する（オブジェクトを直接書き換える副作用あり）。
// 出自情報を持たない Part は無視する。tool-response-finalizer.ts の送信前ガードなどから呼ばれる。
export function updateToolOutputBudget(
  parts: Part[],
  budget: number,
  source: ToolOutputBudgetSource,
): void {
  for (const part of parts) {
    const provenance = getToolOutputProvenance(part);
    if (!provenance) continue;
    provenance.truncated = true;
    provenance.budget = budget;
    provenance.budgetSource = source;
  }
}
