/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ContentGeneratorConfig } from '../contentGenerator.js';
import { supportsExplicitOpenAIPromptCaching } from '../openaiContentGenerator/prefix-caching.js';
import { normalizeOpenAiWireBaseUrl } from '../openaiContentGenerator/constants.js';
import type { ResponsesApiRequest } from './types.js';

// 【補足】このファイルの役割: OpenAI Responses API リクエストに、明示的なプロンプトキャッシュの
// ブレークポイント（`prompt_cache_breakpoint: { mode: 'explicit' }`）を付与する。
// 会話の先頭から「安定した接頭辞（stable prefix）」の終わりまでの範囲で、user メッセージ / ツール結果の
// input_text ブロックに目印を付け、サーバー側でその位置までのプロンプトをキャッシュ再利用させる
// （トークン課金・レイテンシの削減）。呼び出し元: responses-pipeline.ts のリクエスト構築処理。
// Chat Completions 側の同等処理は openaiContentGenerator/prefix-caching.ts にある。

/** End of the stable prefix, before request-only memory or image reattachment. （安定した接頭辞の終端。リクエスト限定のメモリや画像の再添付より前の位置） */
export interface ResponsesCacheBoundary {
  // 【補足】request.input 配列内の項目の位置。
  itemIndex: number;
  // 【補足】その項目の content / output 配列内のブロック位置（省略時は末尾ブロックまでが対象）。
  contentIndex?: number;
}

// 【補足】キャッシュブレークポイントを付けたリクエストを返す（元のリクエストは変更しない）。
// 適用しない（request をそのまま返す）条件:
//   - 境界が無い、設定で enableCacheControl === false、モデルが明示キャッシュ非対応（gpt-5.6 未満など）
//   - prompt_cache_options が既にあり、implicit 以外のモードが指定されている
//   - 公式（api.openai.com）以外のホストで、明示的なオプトイン（enableCacheControl === true 等）が無い
//   - 呼び出し側が既にどこかにブレークポイントを付けている
// 適用時の手順:
//   1. 文字列のツール結果・user メッセージを input_text ブロックの配列形式に正規化する。
//   2. 境界までの各項目について、最後の input_text ブロックを候補として集める。
//   3. 候補のうち新しい 3 つにブレークポイントを付け、prompt_cache_options を implicit で補う。
export function applyResponsesPromptCaching(
  request: ResponsesApiRequest,
  config: ContentGeneratorConfig,
  boundary: ResponsesCacheBoundary | undefined,
): ResponsesApiRequest {
  const options = request.prompt_cache_options;
  if (
    !boundary ||
    config.enableCacheControl === false ||
    !supportsExplicitOpenAIPromptCaching(request.model) ||
    (options !== undefined &&
      (!options ||
        typeof options !== 'object' ||
        (options.mode !== undefined && options.mode !== 'implicit')))
  ) {
    return request;
  }
  // A compatible proxy must opt in; its model name alone is not a capability.
  // 互換プロキシは明示的にオプトインしなければならない。モデル名だけでは機能対応の証拠にならない。
  const official =
    new URL(normalizeOpenAiWireBaseUrl(config.baseUrl)).hostname ===
    'api.openai.com';
  if (!official && config.enableCacheControl !== true && !options) {
    return request;
  }
  if (
    request.input.some((item) => {
      const blocks =
        item.type === 'message'
          ? item.content
          : item.type === 'function_call_output' ||
              item.type === 'custom_tool_call_output'
            ? item.output
            : undefined;
      return (
        Array.isArray(blocks) &&
        blocks.some((block) => 'prompt_cache_breakpoint' in block)
      );
    })
  ) {
    return request;
  }

  // Normalize every historical text output, including ones whose marker has
  // aged out. Rotating markers must not reshape the earlier rendered prefix.
  // 過去のテキスト出力はすべて正規化する（目印が既に古くなって外れたものも含む）。目印の位置が
  // 入れ替わっても、以前にレンダリングされた接頭辞の形を変えてはならない。
  // 【補足】文字列形式と配列形式ではサーバー側でのトークン化結果が変わりうるため、常に配列形式に
  // 揃えておかないと、目印が外れた瞬間に接頭辞が変わりキャッシュが無効になる【推測】。
  const input = request.input.map((item) => {
    if (
      item.type === 'function_call_output' &&
      typeof item.output === 'string'
    ) {
      return {
        ...item,
        output: [{ type: 'input_text' as const, text: item.output }],
      };
    }
    if (
      item.type === 'message' &&
      item.role === 'user' &&
      typeof item.content === 'string'
    ) {
      return {
        ...item,
        content: [{ type: 'input_text' as const, text: item.content }],
      };
    }
    return item;
  });
  // 【補足】候補を集める。対象は user メッセージと、連続するツール結果のうち最後のもの
  // （【推測】ツール結果の途中に目印を付けると、並列ツール呼び出しの結果の間で区切ってしまうため）。
  const candidates: ResponsesCacheBoundary[] = [];
  for (let index = 0; index <= boundary.itemIndex; index++) {
    const item = input[index];
    const next = input[index + 1];
    const blocks =
      item?.type === 'message' && item.role === 'user'
        ? item.content
        : item?.type === 'function_call_output' &&
            next?.type !== 'function_call_output' &&
            next?.type !== 'custom_tool_call_output'
          ? item.output
          : undefined;
    if (!Array.isArray(blocks)) continue;
    const end =
      index === boundary.itemIndex && boundary.contentIndex !== undefined
        ? boundary.contentIndex
        : blocks.length - 1;
    for (let partIndex = end; partIndex >= 0; partIndex--) {
      if (blocks[partIndex]?.type !== 'input_text') continue;
      candidates.push({ itemIndex: index, contentIndex: partIndex });
      break;
    }
  }
  if (candidates.length === 0) return request;

  // The implicit tail uses the fourth write slot. Keep older boundaries for
  // lookup while the newest stable boundary grows on subsequent requests.
  // 暗黙（implicit）の末尾キャッシュが 4 つ目の書き込みスロットを使う。後続のリクエストで最新の
  // 安定境界が伸びていく間も、古い境界は参照（lookup）用に残しておく。
  // 【補足】そのため明示的な目印は最新 3 候補（slice(-3)）にだけ付ける。
  for (const candidate of candidates.slice(-3)) {
    const item = input[candidate.itemIndex];
    if (item?.type !== 'message' && item?.type !== 'function_call_output') {
      continue;
    }
    const blocks = item.type === 'message' ? item.content : item.output;
    if (!Array.isArray(blocks)) continue;
    const marked = blocks.map((block, index) =>
      index === candidate.contentIndex && block.type === 'input_text'
        ? { ...block, prompt_cache_breakpoint: { mode: 'explicit' as const } }
        : block,
    );
    input[candidate.itemIndex] =
      item.type === 'message'
        ? { ...item, content: marked }
        : { ...item, output: marked };
  }
  return {
    ...request,
    input,
    prompt_cache_options: { mode: 'implicit', ...options },
  };
}
