/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI 互換プロバイダー（provider/*.ts）間で共有される小さなリクエスト整形ヘルパー群。
// - filterIsolatedModelOverrides: 単発試行（mod 補完）時に設定の extra_body / samplingParams から
//   リクエストの中核フィールドを上書きするキーを除外する（provider/default.ts, provider/dashscope.ts,
//   openaiContentGenerator/pipeline.ts, openaiResponsesContentGenerator/responses-pipeline.ts から呼ばれる）。
// - ensureReasoningContentOnAssistantMessage: assistant メッセージに空の reasoning_content を補う
//   （provider/deepseek.ts, provider/mimo.ts, pipeline.ts から呼ばれる）。
// - stripReasoningContent: 送信直前に reasoning_content を取り除く（provider/mistral.ts, provider/cerebras.ts）。
import type OpenAI from 'openai';
import { retryContext } from '../../../utils/retryContext.js';
import type { ExtendedChatCompletionAssistantMessageParam } from '../converter.js';

// 【補足】設定由来の上書き（extra_body 等）で変更されると、呼び出し側が組み立てたリクエストの
// 意味（モデル・メッセージ・ツール・ストリーミング有無など）が変わってしまうフィールドの一覧。
// 単発試行（singleAttempt）のときだけ、これらのキーを上書きから除外する。
const ISOLATED_MODEL_REQUEST_FIELDS = new Set([
  'model',
  'models',
  'messages',
  'input',
  'instructions',
  'prompt',
  'conversation',
  'previous_response_id',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'functions',
  'function_call',
  'web_search_options',
  'enable_search',
  'search_options',
  'plugins',
  'n',
  'background',
  'stream',
  'stream_options',
]);

export function filterIsolatedModelOverrides<T extends Record<string, unknown>>(
  overrides: T | undefined,
): Partial<T> | undefined {
  // Mod completions have a single-attempt context even on the active model.
  // mod の補完は、アクティブモデル上で動く場合でも単発試行（single-attempt）コンテキストを持つ。
  // 【補足】retryContext は AsyncLocalStorage（非同期処理の流れに沿って値を引き回す仕組み。
  // Java の ThreadLocal に近い）で、utils/retryContext.ts で定義される。singleAttempt でなければ
  // overrides をそのまま返し、そうであれば ISOLATED_MODEL_REQUEST_FIELDS のキーを除いた新オブジェクトを返す。
  if (!overrides || !retryContext.getStore()?.singleAttempt) return overrides;
  return Object.fromEntries(
    Object.entries(overrides).filter(
      ([key]) => !ISOLATED_MODEL_REQUEST_FIELDS.has(key),
    ),
  ) as Partial<T>;
}

// Some thinking-mode OpenAI-compatible APIs require `reasoning_content` to be
// replayed on every prior assistant turn, even when the model returned no
// visible reasoning text for that turn.
//
// 日本語
// 一部の思考モード（thinking-mode）対応 OpenAI 互換 API は、過去のすべての assistant ターンで
// `reasoning_content` を再送（replay）することを要求する。そのターンでモデルが可視の推論テキストを
// 返さなかった場合でも同様である。
// 【補足】assistant 以外のメッセージや、既に文字列の reasoning_content を持つメッセージはそのまま返す。
// それ以外は reasoning_content: '' を付与した浅いコピーを返す（元オブジェクトは変更しない）。
export function ensureReasoningContentOnAssistantMessage(
  message: OpenAI.Chat.ChatCompletionMessageParam,
): OpenAI.Chat.ChatCompletionMessageParam {
  if (message.role !== 'assistant') {
    return message;
  }

  const assistant = message as ExtendedChatCompletionAssistantMessageParam;
  if (typeof assistant.reasoning_content === 'string') {
    return message;
  }

  return {
    ...assistant,
    reasoning_content: '',
  } as OpenAI.Chat.ChatCompletionMessageParam;
}

// Some strict OpenAI-compatible endpoints (Mistral, Cerebras) reject the
// non-standard `reasoning_content` field on input with HTTP 400. Shared
// conversation history must stay intact for providers that require the
// replay; remove the field only at the outbound request boundary, omitting
// reasoning-only segments that would otherwise become empty assistant messages.
//
// 日本語
// 一部の厳格な OpenAI 互換エンドポイント（Mistral, Cerebras）は、入力に含まれる非標準の
// `reasoning_content` フィールドを HTTP 400 で拒否する。共有の会話履歴は再送を必要とする
// プロバイダーのために無傷で保つ必要があるので、このフィールドは送信リクエストの境界でのみ取り除く。
// その際、除去すると空の assistant メッセージになってしまう「推論だけのセグメント」は丸ごと省く。
// 【補足】戻り値が配列なのは、呼び出し側が `messages.flatMap(stripReasoningContent)` で使い、
// 「省く」場合に [] を返してメッセージを消せるようにするため。
// 判定条件: assistant で、推論テキストが空でなく、残りのフィールドが role / name 以外すべて空
// （undefined・null・''・空配列）なら推論専用メッセージとみなして除外する。
export function stripReasoningContent(
  message: OpenAI.Chat.ChatCompletionMessageParam,
): OpenAI.Chat.ChatCompletionMessageParam[] {
  if (!('reasoning_content' in message)) {
    return [message];
  }

  const next = { ...(message as unknown as Record<string, unknown>) };
  const reasoningContent = next['reasoning_content'];
  delete next['reasoning_content'];
  if (
    message.role === 'assistant' &&
    typeof reasoningContent === 'string' &&
    reasoningContent.length > 0 &&
    Object.entries(next).every(
      ([key, value]) =>
        key === 'role' ||
        key === 'name' ||
        value === undefined ||
        value === null ||
        value === '' ||
        (Array.isArray(value) && value.length === 0),
    )
  ) {
    return [];
  }
  return [next as unknown as OpenAI.Chat.ChatCompletionMessageParam];
}
