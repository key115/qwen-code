/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type OpenAI from 'openai';
import { AuthType, type ContentGeneratorConfig } from '../contentGenerator.js';

// 【補足】このファイルの役割: 公式 OpenAI API（api.openai.com）のプロンプトキャッシュ
// （prefix caching: 前回と同じ先頭部分のトークンを再計算せず安く・速く処理する仕組み）を活用するための補助関数群。
// - prompt_cache_key: セッション単位のキャッシュキーを付け、同じキャッシュに当たりやすくする
// - 明示的ブレークポイント（prompt_cache_breakpoint）: gpt-5.6 以降で、キャッシュ境界を指定する
// 主な呼び出し元: ./pipeline.ts（isOfficialOpenAIEndpoint() で判定後に applyOfficialOpenAIPromptCaching() を適用）。
// `type ContentGeneratorConfig` のように import 内で個別に `type` を付けると、その名前だけ型専用 import になる。

// 【補足】`&`（交差型）で OpenAI SDK の型に SDK 未定義の追加フィールドを足している。
// Java でいえば既存クラスを継承して項目を追加するのに近いが、型レベルだけの合成である。
type OpenAIRequestWithExplicitCaching =
  OpenAI.Chat.ChatCompletionCreateParams & {
    prompt_cache_options?: {
      mode?: 'implicit' | 'explicit';
      ttl?: string;
    };
  };

type OpenAIContentPartWithBreakpoint = OpenAI.Chat.ChatCompletionContentPart & {
  prompt_cache_breakpoint?: { mode: 'explicit' };
};

// 【補足】キャッシュキーの接頭辞と、明示ブレークポイントを置く最大数（末尾側から 2 か所）。
const CACHE_KEY_PREFIX = 'qwen-code:';
const EXPLICIT_BREAKPOINT_COUNT = 2;

// 【補足】認証方式が OpenAI 互換 API キー（USE_OPENAI）か Qwen OAuth なら、
// プレフィックスキャッシュの対象になりうるとみなす。
// 呼び出し元: packages/core/src/services/chatCompressionService.ts。
export function supportsOpenAIPrefixCaching(
  contentGeneratorConfig: ContentGeneratorConfig,
): boolean {
  return (
    contentGeneratorConfig.authType === AuthType.USE_OPENAI ||
    contentGeneratorConfig.authType === AuthType.QWEN_OAUTH
  );
}

export function isOfficialOpenAIEndpoint(
  contentGeneratorConfig: ContentGeneratorConfig,
): boolean {
  if (contentGeneratorConfig.authType !== AuthType.USE_OPENAI) return false;
  const { baseUrl } = contentGeneratorConfig;
  // An unset base URL is routed to the DashScope provider by provider
  // selection, so only an explicit official OpenAI endpoint qualifies.
  // baseUrl が未設定の場合はプロバイダー選択で DashScope プロバイダーへ振り分けられるため、
  // 明示的に公式 OpenAI エンドポイントを指定した場合だけを対象にする。
  if (!baseUrl) return false;
  try {
    return new URL(baseUrl).hostname.toLowerCase() === 'api.openai.com';
  } catch {
    return false;
  }
}

// 【補足】モデル名が gpt-<major>[.<minor>] 形式で、バージョンが 5.6 以上なら明示キャッシュ対応とみなす。
// 例: gpt-5.6 → true, gpt-5.5-mini → false, gpt-6 → true, gpt-4o → false。
// 正規表現の `(?:[-.]|$)` はバージョン番号の直後が区切り文字か文字列末尾であることを要求する。
// Responses API 側の packages/core/src/core/openaiResponsesContentGenerator/prompt-caching.ts からも使われる。
export function supportsExplicitOpenAIPromptCaching(model: string): boolean {
  const match = /^gpt-(\d+)(?:\.(\d+))?(?:[-.]|$)/i.exec(model);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2] ?? 0);
  return major > 5 || (major === 5 && minor >= 6);
}

// 【補足】user/tool メッセージの最後のコンテンツパートにキャッシュブレークポイントの目印を付けた
// 新しいメッセージを返す。content が文字列なら 1 要素の text パート配列に変換して付ける。
// 対象外（assistant/system や空 content）なら undefined を返し、呼び出し側でスキップさせる。
function withCacheBreakpoint(
  message: OpenAI.Chat.ChatCompletionMessageParam,
): OpenAI.Chat.ChatCompletionMessageParam | undefined {
  if (message.role !== 'user' && message.role !== 'tool') return undefined;
  const marker = { prompt_cache_breakpoint: { mode: 'explicit' as const } };
  if (typeof message.content === 'string') {
    return {
      ...message,
      content: [{ type: 'text', text: message.content, ...marker }],
    };
  }
  if (!Array.isArray(message.content) || message.content.length === 0) {
    return undefined;
  }
  const content = [...message.content] as OpenAIContentPartWithBreakpoint[];
  const lastIndex = content.length - 1;
  content[lastIndex] = { ...content[lastIndex], ...marker };
  return { ...message, content } as OpenAI.Chat.ChatCompletionMessageParam;
}

// 【補足】公式 OpenAI 向けのキャッシュ設定をリクエストに適用する（元の request は変更せずコピーを返す）。
// 1. sessionId があり、まだ prompt_cache_key が無ければ `qwen-code:<sessionId>[:<partition>]` を設定
//    （cacheKeyPartition で同一セッション内でもキャッシュ空間を分けられる）
// 2. cacheSharing が false、またはモデルが明示キャッシュ非対応ならここで終了
// 3. 末尾から 2 番目のメッセージから遡り、user/tool メッセージ最大 2 件にブレークポイントを付ける
// 4. 1 件でも付けたら prompt_cache_options.mode を 'explicit' にする
export function applyOfficialOpenAIPromptCaching(
  request: OpenAI.Chat.ChatCompletionCreateParams,
  sessionId: string | undefined,
  cacheSharing: boolean,
  cacheKeyPartition?: string,
): OpenAI.Chat.ChatCompletionCreateParams {
  const result = { ...request } as OpenAIRequestWithExplicitCaching;
  if (sessionId && !result.prompt_cache_key) {
    const partition = cacheKeyPartition ? `:${cacheKeyPartition}` : '';
    result.prompt_cache_key = `${CACHE_KEY_PREFIX}${sessionId}${partition}`;
  }
  if (!cacheSharing || !supportsExplicitOpenAIPromptCaching(request.model)) {
    return result;
  }

  const messages = [...request.messages];
  let marked = 0;
  // Skip the trailing compression directive. Two earlier user/tool boundaries
  // cover both the last main request and an unsent pending tool result.
  // 末尾の圧縮（compression）指示メッセージは飛ばす。それより前の user/tool の境界 2 か所で、
  // 直前のメインリクエストと、まだ送信されていない保留中のツール結果の両方をカバーする。
  // 【補足】このため index は messages.length - 2 から始まる（末尾 1 件を除外）。
  for (
    let index = messages.length - 2;
    index >= 0 && marked < EXPLICIT_BREAKPOINT_COUNT;
    index -= 1
  ) {
    const message = messages[index];
    const updated = message ? withCacheBreakpoint(message) : undefined;
    if (!updated) continue;
    messages[index] = updated;
    marked += 1;
  }
  if (marked === 0) return result;

  result.messages = messages;
  result.prompt_cache_options = {
    ...result.prompt_cache_options,
    mode: 'explicit',
  };
  return result;
}
