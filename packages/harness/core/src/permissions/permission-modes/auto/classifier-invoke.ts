/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { extractJsonFromText } from '../../../utils/extractJson.js';
import { SchemaValidator } from '../../../utils/schemaValidator.js';
import {
  DEFAULT_MAX_ATTEMPTS,
  retryWithBackoff,
} from '../../../utils/retry.js';
import type { ClassifierInvokeFn } from './classifier.js';
import { addCacheBreakpoints } from '../../../prompts/cache-control.js';
import type { ModelStreamMessage } from '../../../provider/modelStreamRequest.js';

// 【補足】このファイルの役割: auto モード分類器の LLM 呼び出しの共通部分。
// システムプロンプトに JSON Schema を付けて「{ shouldBlock, reason } の JSON だけを返せ」と指示し、
// 応答を JSON として解釈・検証して、形が不正なら再試行する。実際の送信処理は引数 send で受け取るので、
// プロバイダーに依存しない。呼び出し元は classifier-llm.ts の createClassifierInvoke()。

// 【補足】分類器の応答は短い JSON なので、出力トークン上限を小さく抑える。
export const CLASSIFIER_MAX_OUTPUT_TOKENS = 1024;
// 【補足】Parameters<F>[0] は「関数型 F の第 1 引数の型」を取り出すユーティリティ型。
type Options = Parameters<ClassifierInvokeFn>[0];
export type ClassifierPromptMessages = ModelStreamMessage[];

/** Reuse one selection across content retries; the sender owns per-attempt metadata. （内容不正による再試行の間も同じモデル選択を使い回す。試行ごとのメタデータは send 側が扱う） */
export async function invokeClassifierJson(
  options: Options,
  send: (messages: ClassifierPromptMessages) => Promise<string>,
): ReturnType<ClassifierInvokeFn> {
  const { systemPrompt, userPrompt, abortSignal } = options;
  const schema = {
    type: 'object',
    properties: {
      shouldBlock: {
        type: 'boolean',
        description: 'Whether the action should be blocked',
      },
      reason: {
        type: 'string',
        description:
          'One short sentence; when blocking, it begins with the matched BLOCK rule name in square brackets',
      },
    },
    required: ['shouldBlock', 'reason'],
  };

  // 【補足】メッセージ構成: system（指示＋スキーマ）→ 過去の会話履歴（あれば）→ 今回の判定対象（user）。
  // addCacheBreakpoints はプロンプトキャッシュ（prompt caching）の区切りを付け、同じ前半部分を
  // 繰り返し送るときのコストと遅延を下げる。
  const messages: ClassifierPromptMessages = addCacheBreakpoints([
    {
      role: 'system',
      content: `${systemPrompt}\nReturn only a JSON object that conforms to this JSON Schema.\nDo not wrap the JSON in Markdown.\n${JSON.stringify(schema)}`,
    },
    ...(options.history ?? []),
    { role: 'user', content: [{ type: 'text', text: userPrompt }] },
  ]);
  // 【補足】最後に受け取った生テキスト。診断用に結果へ含める。
  let responseText = '';
  const result = await retryWithBackoff(
    async (): Promise<Record<string, unknown>> => {
      const text = await send(messages);
      responseText = text;
      // 【補足】JSON として読めなければ空オブジェクトを返す。空オブジェクトはスキーマ検証に
      // 失敗するので、下の shouldRetryOnContent により再試行される。
      try {
        return JSON.parse(extractJsonFromText(text));
      } catch {
        return {};
      }
    },
    {
      maxAttempts: DEFAULT_MAX_ATTEMPTS,
      signal: abortSignal,
      // 【補足】通信エラー等の例外ではここでは再試行しない（そのまま呼び出し元へ伝える）。
      shouldRetryOnError: () => false,
      // AJV coercion must not change the actual verdict.
      // AJV（JSON Schema 検証ライブラリ）の型変換（coercion）で実際の判定値が書き換わってはならない。
      // 【補足】そのため structuredClone でコピーを検証に渡している。null 以外（エラーあり）なら再試行。
      shouldRetryOnContent: (result) =>
        SchemaValidator.validate(schema, structuredClone(result)) !== null,
    },
  );
  // Runtime-validate LLM output. JSON schema validation is provider-dependent
  // and cannot be trusted to coerce types — e.g. "true" (string) or 1 (number)
  // are truthy but not actual booleans, which would incorrectly block every
  // action if consumed as-is via `as boolean`.
  // Fail-closed: if shouldBlock is not a proper boolean, default to true (block).
  //
  // 日本語
  // LLM の出力を実行時に検証する。JSON Schema による検証はプロバイダー依存で、型変換まで任せることは
  // できない。たとえば "true"（文字列）や 1（数値）は truthy だが本物の boolean ではないので、
  // そのまま `as boolean` で使うと、すべての操作を誤ってブロックしてしまいかねない。
  // フェイルクローズ（fail-closed: 迷ったら安全側に倒す）: shouldBlock が正しい boolean でなければ
  // true（ブロック）を既定値とする。
  const hasValidShouldBlock = isBooleanValue(result['shouldBlock']);
  const shouldBlock = hasValidShouldBlock
    ? (result['shouldBlock'] as boolean)
    : true;

  // reason must be a non-empty string, otherwise use a default message.
  // reason は空でない文字列でなければならない。そうでなければ既定のメッセージを使う。
  const hasValidReason = isNonEmptyString(result['reason']);
  const reason = hasValidReason
    ? (result['reason'] as string)
    : 'Classifier did not provide a valid reason';

  return {
    responseText,
    shouldBlock,
    reason,
    // 【補足】どちらかが不正なら解析エラー扱い。上位（classifier.ts）で判定不能として扱われる。
    parsingError: !hasValidShouldBlock || !hasValidReason,
  };
}

function isBooleanValue(value: unknown): value is boolean {
  return value === true || value === false;
}
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
