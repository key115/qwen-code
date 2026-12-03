/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isRecord } from '../../utils/markdownUtils.js';
import { BRAND_PROTOCOL_NAMESPACE } from '../../config/brand.js';
import type { ModelToolUseBlock } from '../../provider/event/modelCompleteEvent.js';

// 【補足】このファイルの役割: LLM が返したツール呼び出し（tool_use）の引数文字列を、
// 厳格に JSON オブジェクトへ変換する。壊れた JSON や非オブジェクト（配列・数値など）は
// 勝手に補完せず、予約キー UNPARSED_TOOL_INPUT の下に「失敗の証拠」として残す。
// 主な利用箇所:
// - core/src/provider/transport/impl/messages-factory/request/messagesStreamReqFactory.ts（parseToolInput）
// - core/src/core/model-response-to-query-event.ts、core/src/event-bus/llm/result-assembly.ts、
//   core/src/tool-executor/streaming/streaming-tool-executor.ts（normalizeModelToolUseBlock）
// - core/src/protocol/provider/request-converter.ts（hasUnparsedToolInput）
// これにより「実行」「完了イベント」「会話履歴」のすべてで同じ判定結果を共有できる。

/** Strict, serializable tool input parsing. Never manufacture missing arguments. （厳格かつシリアライズ可能なツール入力の解析。欠けている引数を勝手に作り出してはならない） */
// 【補足】予約キー名。ブランドの名前空間が入るため、例えば `__qwen_unparsed_tool_input` のような文字列になる。
// 通常のツール引数とぶつからないよう、先頭に `__` を付けている。
export const UNPARSED_TOOL_INPUT = `__${BRAND_PROTOCOL_NAMESPACE}_unparsed_tool_input`;

// 【補足】解析失敗の内容。reason は文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
// - 'json_parse': JSON として解析できなかった
// - 'object_required': JSON としては正しいがオブジェクトではなかった（例: `[1,2]`、`"abc"`）
// raw は元文字列の先頭部分（最大 2048 文字）、length は元文字列の全長。
export interface ToolInputFailure {
  reason: 'json_parse' | 'object_required';
  raw: string;
  length: number;
}

// 【補足】ツール引数の JSON 文字列を解析する。
// 1. 空文字・空白のみ → 引数なしとみなし `{}` を返す
// 2. JSON.parse に成功しオブジェクトなら、そのまま返す
// 3. それ以外は `{ [UNPARSED_TOOL_INPUT]: { reason, raw, length } }` を返す
// 例外を投げずに「失敗マーカー付きのオブジェクト」を返すのは、ストリーミング処理を止めずに、
// 後段（ツール実行時）でモデルへ分かりやすいエラーを返すため。
export function parseToolInput(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  let reason: ToolInputFailure['reason'] = 'json_parse';
  try {
    const value: unknown = JSON.parse(raw);
    if (isRecord(value)) return value;
    reason = 'object_required';
  } catch {
    // Preserve evidence, without retaining an unbounded malformed payload.
    // 失敗の証拠は残すが、壊れた巨大なペイロードを丸ごと保持はしない（下で 2048 文字に切り詰める）。
  }
  return {
    [UNPARSED_TOOL_INPUT]: {
      reason,
      raw: raw.slice(0, 2048),
      length: raw.length,
    },
  };
}

/** 标准工具块保留参数解析失败证据；执行、完成事件及历史使用同一校验。 （標準化したツールブロックに引数解析失敗の証拠を残す。実行・完了イベント・履歴のすべてで同じ検証結果を使う） */
// 【補足】ModelToolUseBlock の input を正規化する。
// - inputJson（ストリーミングで蓄積した生の JSON 文字列）があれば、それを parseToolInput で解析
// - なければ input がオブジェクトかを見て、オブジェクトなら structuredClone で深いコピー
//   （呼び出し元が後から元オブジェクトを書き換えても影響しないようにするため）
// - オブジェクト以外なら一度 JSON 文字列化してから parseToolInput に通し、失敗マーカーを付ける
//   （JSON.stringify(undefined) は undefined を返すので `?? 'null'` で補う）
// 元の block は変更せず、スプレッド構文 `{ ...block, input }` で新しいオブジェクトを返す。
export function normalizeModelToolUseBlock(
  block: ModelToolUseBlock,
): ModelToolUseBlock {
  const input =
    block.inputJson !== undefined
      ? parseToolInput(block.inputJson)
      : isRecord(block.input)
        ? structuredClone(block.input)
        : parseToolInput(JSON.stringify(block.input) ?? 'null');
  return { ...block, input };
}

/** The reserved marker cannot be escaped by changing its shape or adding keys. （予約マーカーは、値の形を変えたり別のキーを足したりしても回避できない） */
// 【補足】キーの「存在」だけで判定する（Object.hasOwn）。値が null でも他のキーが混ざっていても失敗扱い。
// モデルが偶然／意図的にこのキーを含む引数を送ってきても、正常な入力として実行されないようにするため。
export function hasUnparsedToolInput(input: Record<string, unknown>): boolean {
  return Object.hasOwn(input, UNPARSED_TOOL_INPUT);
}

// 【補足】失敗マーカー付きの入力に対し、モデルへ返すエラーメッセージを作る（正常な入力なら undefined）。
// reason が 'object_required' なら「オブジェクトでなければならない」、それ以外（値が壊れている場合も含む）は
// 「正しい JSON ではない」というメッセージになる。`'reason' in detail` は TypeScript の型の絞り込み（narrowing）用。
export function toolInputFailureMessage(
  input: Record<string, unknown>,
): string | undefined {
  if (!hasUnparsedToolInput(input)) return undefined;
  const detail = input[UNPARSED_TOOL_INPUT];
  const shapeError =
    detail !== null &&
    typeof detail === 'object' &&
    'reason' in detail &&
    detail.reason === 'object_required';
  return shapeError
    ? 'INVALID_TOOL_PARAMS: Tool arguments must be a JSON object.'
    : 'JSON_PARSE: Tool arguments are not valid JSON. Submit a complete JSON object.';
}
