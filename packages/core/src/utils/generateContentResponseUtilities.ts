/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  GenerateContentResponse,
  Part,
  FunctionCall,
} from '@google/genai';
import { getResponseText } from './partUtils.js';

// 【補足】このファイルの役割: LLM 応答（@google/genai の GenerateContentResponse / Part 配列）から
// テキスト・関数呼び出し（Tool Calling の function call）・ツール結果表示用テキストを取り出す小さな関数群。
// Qwen Code は OpenAI 互換など複数プロバイダーを使うが、内部表現は Gemini SDK の型（Part, FunctionCall 等）に
// 統一されているため、ここの関数はプロバイダー非依存に使える。
// 主な呼び出し元:
// - packages/core/src/core/baseLlmClient.ts: getFunctionCalls() でモデル応答にツール呼び出しがあるか判定
// - packages/core/src/core/coreToolScheduler.ts: getResponseTextFromParts() と TOOL_SUCCEEDED_OUTPUT
// - packages/cli/src/ui/hooks/useReactToolScheduler.ts / resumeHistoryUtils.ts: getToolResponseDisplayText()
// getStructuredResponse* / getFunctionCallsAsJson* 系は、このリポジトリの本番コードからは直接呼ばれていない
// （index.ts から再エクスポートされ、テストで使われている）。

// 【補足】Part 配列のうち text を持つ Part だけを連結して返す（区切り文字なし）。text が 1 つも無ければ undefined。
// `(text): text is string => ...` は型ガード（type predicate）で、filter 後の配列型を (string | undefined)[] から
// string[] に絞り込む TypeScript 固有の構文。
export function getResponseTextFromParts(parts: Part[]): string | undefined {
  if (!parts) {
    return undefined;
  }
  const textSegments = parts
    .map((part) => part.text)
    .filter((text): text is string => typeof text === 'string');

  if (textSegments.length === 0) {
    return undefined;
  }
  return textSegments.join('');
}

/**
 * Default `output` string `convertToFunctionResponse` (in `coreToolScheduler`)
 * writes when a tool returned no text (e.g. media-only / empty results).
 * Exported as the single source of truth so the producer (coreToolScheduler)
 * and this consumer cannot drift: `getToolResponseDisplayText` treats it as
 * non-informative and falls back to media placeholders / the summary
 * `resultDisplay` instead of surfacing the literal.
 *
 * 日本語
 * ツールがテキストを返さなかった場合（例: メディアのみ／空の結果）に、`coreToolScheduler` の
 * `convertToFunctionResponse` が書き込む既定の `output` 文字列。
 * 生成側（coreToolScheduler）とこの利用側の値がずれないよう、唯一の正（single source of truth）として
 * エクスポートしている。`getToolResponseDisplayText` はこれを「情報を持たない値」として扱い、
 * この文字列をそのまま表示する代わりに、メディアのプレースホルダーや要約の `resultDisplay` にフォールバックする。
 */
export const TOOL_SUCCEEDED_OUTPUT = 'Tool execution succeeded.';

/**
 * Sanitize a MIME type / file URI before interpolating it into a
 * `<media: …>` placeholder: strip control characters and the angle brackets
 * that delimit the placeholder, so a crafted tool response can't inject control
 * codes or forge/mangle the placeholder markup. Returns undefined for
 * non-strings or once emptied, so callers fall back to their default label.
 *
 * 日本語
 * MIME タイプ／ファイル URI を `<media: …>` プレースホルダーに埋め込む前に無害化する。
 * 制御文字と、プレースホルダーの区切りである山括弧（< >）を取り除くことで、細工されたツール応答が
 * 制御コード（端末のエスケープシーケンス等）を注入したり、プレースホルダーの記法を偽造・破壊したりできないようにする。
 * 文字列でない場合や、除去の結果空になった場合は undefined を返し、呼び出し側が既定のラベルにフォールバックできるようにする。
 * 【補足】引数型が `unknown` なのは、永続化されたデータ由来で型が保証されないため。`unknown` は Java の Object に近いが、
 * typeof 等で型を確認するまでプロパティアクセスができない安全な型。
 */
function sanitizeMediaLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  // 【補足】\x00-\x1f（C0 制御文字）、\x7f-\x9f（DEL と C1 制御文字）、< と > を削除する。
  // 次行の eslint-disable は正規表現内の制御文字を許可するためのもの（直後の行に密着している必要がある）。
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\x00-\x1f\x7f-\x9f<>]/g, '').trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Extract the FULL tool-result text for display (Ctrl+O transcript full detail),
 * from the persisted `functionResponse` parts.
 *
 * Tool results are wrapped as `{ functionResponse: { response: { output },
 * parts?: media } }` (see `createFunctionResponsePart`). The complete content
 * lives in `response.output`; media attachments live in the NESTED
 * `functionResponse.parts`. `getResponseTextFromParts` only reads top-level
 * `part.text`, so it cannot see this — hence a dedicated extractor.
 *
 * Rules:
 * - concatenate every non-empty `response.output` (skipping the non-informative
 *   "Tool execution succeeded." placeholder);
 * - for nested media parts emit a `<media: mime>` placeholder; keep nested text;
 * - output present → return it (+ any media placeholders);
 * - no output but media present → return the placeholder(s);
 * - nothing extractable → return `undefined` so the UI falls back to the
 *   summary `resultDisplay`.
 *
 * Does NOT apply any character cap — the bound is whatever core already applied
 * (truncateToolOutput / per-tool paging). Full-detail semantics, §4.9.
 *
 * 日本語
 * 永続化された `functionResponse` パーツから、表示用（Ctrl+O のトランスクリプト詳細表示）の
 * ツール結果テキストを「全文」取り出す。
 *
 * ツール結果は `{ functionResponse: { response: { output }, parts?: media } }` の形で包まれている
 * （`createFunctionResponsePart` を参照）。完全な内容は `response.output` にあり、メディア添付は
 * 「入れ子の」`functionResponse.parts` にある。`getResponseTextFromParts` はトップレベルの
 * `part.text` しか読まないのでこれを見られない――そのため専用の抽出関数を用意している。
 *
 * ルール:
 * - 空でない `response.output` をすべて連結する（情報を持たない "Tool execution succeeded." プレースホルダーは除く）。
 * - 入れ子のメディアパーツには `<media: mime>` プレースホルダーを出力し、入れ子のテキストは保持する。
 * - output がある → それを返す（＋あればメディアのプレースホルダー）。
 * - output は無いがメディアがある → プレースホルダーを返す。
 * - 抽出できるものが無い → `undefined` を返し、UI が要約の `resultDisplay` にフォールバックできるようにする。
 *
 * 文字数の上限は一切適用しない――上限は core 側ですでに適用されたもの
 * （truncateToolOutput / ツールごとのページング）に従う。全文詳細表示のセマンティクス、§4.9。
 * 【補足】§4.9 は設計ドキュメントの節番号と思われるが、参照先文書はこのファイルからは特定できない【推測】。
 * 各セグメントは改行（'\n'）で連結される。呼び出し元は packages/cli/src/ui/hooks/useReactToolScheduler.ts、
 * packages/cli/src/ui/utils/resumeHistoryUtils.ts（セッション再開時の履歴復元）、
 * packages/core/src/goals/goal-tool-result-provenance.ts など。
 */
export function getToolResponseDisplayText(
  parts: Part[] | undefined,
): string | undefined {
  if (!parts || parts.length === 0) {
    return undefined;
  }
  const segments: string[] = [];
  for (const part of parts) {
    // 【補足】SDK の型では functionResponse.parts 等の形が緩いため、必要な形だけを型アサーションで明示している
    // （実行時の検証ではない。以降は ?. と typeof / Array.isArray で防御的に読む）。
    const fr = part.functionResponse as
      | {
          response?: { output?: unknown };
          parts?: Part[];
        }
      | undefined;
    if (!fr) {
      // Non-functionResponse part (rare inside tool results) — keep its text.
      // functionResponse でないパーツ（ツール結果内では稀）——そのテキストは保持する。
      if (typeof part.text === 'string' && part.text.length > 0) {
        segments.push(part.text);
      }
      continue;
    }
    const output = fr.response?.output;
    if (
      typeof output === 'string' &&
      output.length > 0 &&
      output !== TOOL_SUCCEEDED_OUTPUT
    ) {
      segments.push(output);
    }
    // 【補足】入れ子のパーツ: inlineData（base64 埋め込みの画像等）→ MIME タイプ、fileData（URI 参照）→ MIME タイプか URI を
    // ラベルにしたプレースホルダーを出す。バイナリ本体は表示しない。`??` は左辺が null/undefined のときだけ右辺を使う演算子。
    if (Array.isArray(fr.parts)) {
      for (const nested of fr.parts) {
        if (nested.inlineData) {
          segments.push(
            `<media: ${sanitizeMediaLabel(nested.inlineData.mimeType) ?? 'inline'}>`,
          );
        } else if (nested.fileData) {
          segments.push(
            `<media: ${
              sanitizeMediaLabel(nested.fileData.mimeType) ??
              sanitizeMediaLabel(nested.fileData.fileUri) ??
              'file'
            }>`,
          );
        } else if (typeof nested.text === 'string' && nested.text.length > 0) {
          segments.push(nested.text);
        }
      }
    }
  }
  if (segments.length === 0) {
    return undefined;
  }
  return segments.join('\n');
}

// 【補足】モデル応答の先頭候補（candidates[0]）から関数呼び出し（ツール呼び出し要求）を取り出す。
// 1 件も無ければ undefined。packages/core/src/core/baseLlmClient.ts が、応答にツール呼び出しが含まれるかの判定に使う。
// `candidates?.[0]?.content?.parts` はオプショナルチェーンで、途中が null/undefined なら例外を投げずに undefined になる
// （Java なら各段階で null チェックが必要なところ）。
export function getFunctionCalls(
  response: GenerateContentResponse,
): FunctionCall[] | undefined {
  const parts = response.candidates?.[0]?.content?.parts;
  if (!parts) {
    return undefined;
  }
  const functionCallParts = parts
    .filter((part) => !!part.functionCall)
    .map((part) => part.functionCall as FunctionCall);

  // Handle special case: model returns two tool_calls where first has name but no args,
  // and second has no name but has args. Merge them together.
  // 特殊ケースへの対処: モデルが 2 つの tool_call を返し、1 つ目は名前のみで引数が無く、
  // 2 つ目は名前が無く引数のみを持つ場合がある。これらを 1 つにまとめる。
  // 【補足】一部の OpenAI 互換プロバイダーがストリーミングで関数呼び出しを分割して返すケースへの対策と思われる【推測】。
  // ちょうど 2 件のときだけ判定し、3 件以上の分割には対応しない。
  if (functionCallParts.length === 2) {
    const [first, second] = functionCallParts;
    const firstHasNameOnly =
      first.name && (!first.args || Object.keys(first.args).length === 0);
    const secondHasArgsOnly =
      !second.name && second.args && Object.keys(second.args).length > 0;

    if (firstHasNameOnly && secondHasArgsOnly) {
      return [
        {
          name: first.name,
          args: second.args,
        },
      ];
    }
  }

  return functionCallParts.length > 0 ? functionCallParts : undefined;
}

// 【補足】Part 配列版の getFunctionCalls()。こちらは上記の「2 件を結合する」特殊処理を行わない。
export function getFunctionCallsFromParts(
  parts: Part[],
): FunctionCall[] | undefined {
  if (!parts) {
    return undefined;
  }
  const functionCallParts = parts
    .filter((part) => !!part.functionCall)
    .map((part) => part.functionCall as FunctionCall);
  return functionCallParts.length > 0 ? functionCallParts : undefined;
}

// 【補足】以下の *AsJson 関数は、関数呼び出しを 2 スペースインデントの JSON 文字列にする（ログ・デバッグ表示向け）。
export function getFunctionCallsAsJson(
  response: GenerateContentResponse,
): string | undefined {
  const functionCalls = getFunctionCalls(response);
  if (!functionCalls) {
    return undefined;
  }
  return JSON.stringify(functionCalls, null, 2);
}

export function getFunctionCallsFromPartsAsJson(
  parts: Part[],
): string | undefined {
  const functionCalls = getFunctionCallsFromParts(parts);
  if (!functionCalls) {
    return undefined;
  }
  return JSON.stringify(functionCalls, null, 2);
}

// 【補足】応答テキストと関数呼び出し JSON を「テキスト\nJSON」の形にまとめた文字列を返す。
// どちらか一方しか無ければその一方、両方無ければ undefined。getStructuredResponseFromParts() は Part 配列版。
export function getStructuredResponse(
  response: GenerateContentResponse,
): string | undefined {
  const textContent = getResponseText(response);
  const functionCallsJson = getFunctionCallsAsJson(response);

  if (textContent && functionCallsJson) {
    return `${textContent}\n${functionCallsJson}`;
  }
  if (textContent) {
    return textContent;
  }
  if (functionCallsJson) {
    return functionCallsJson;
  }
  return undefined;
}

export function getStructuredResponseFromParts(
  parts: Part[],
): string | undefined {
  const textContent = getResponseTextFromParts(parts);
  const functionCallsJson = getFunctionCallsFromPartsAsJson(parts);

  if (textContent && functionCallsJson) {
    return `${textContent}\n${functionCallsJson}`;
  }
  if (textContent) {
    return textContent;
  }
  if (functionCallsJson) {
    return functionCallsJson;
  }
  return undefined;
}
