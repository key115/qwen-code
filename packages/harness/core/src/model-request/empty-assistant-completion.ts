/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { collectErrorObjects } from '../utils/errors.js';
import type { ModelMessage } from '../provider/event/modelCompleteEvent.js';
import type { ModelStreamRequest } from '../provider/modelStreamRequest.js';
import { ASK_USER_ASYNC_TOOL_NAME } from '../tools/tool-names.js';
import { SINGLE_REQUEST_FORK } from './request-scope.js';

// 【補足】このファイルの役割:
// LLM が「ターン終了（end_turn）」を返したのに、ユーザーに見える回答テキストもツール呼び出しも
// 含まれていない「空の応答」を検出し、リトライ可能なエラー（EmptyAssistantCompletionError）に変換する。
// - validateAssistantCompletion: provider/impl/customModelInference.ts が応答完了時に呼ぶ。
// - findEmptyAssistantCompletionError: エラーの cause チェーンからこのエラーを探す
//   （event-bus/conversation/presentation.ts の表示処理、compression-v2/fork-compact.ts などで使用）。
// これが無いと、思考（thinking）ブロックだけで終わった応答などが「正常終了」扱いになり、
// ユーザーには何も返らないままターンが終わってしまう。

/** The question itself is the deliverable; only its immediate empty continuation may finish silently. （質問そのものが成果物なので、その直後の空の続きだけは黙って終了してよい） */
// 【補足】例外ケースの判定: モデルが AskUserAsync ツール（非同期でユーザーに質問するツール）を
// 呼んだ直後のリクエストで、モデルが空テキストで end_turn した場合は「空応答エラー」にしない。
// 質問を出した時点で仕事は済んでおり、あとはユーザーの回答を待つだけだから。
// 判定条件（すべて満たすと true）:
//   1. 単発フォーク（SINGLE_REQUEST_FORK）ではない。
//   2. stopReason が end_turn で、ブロックがすべて空白のみのテキスト。
//   3. 履歴の末尾がエラーでないツール結果の連続で、その直前のアシスタントメッセージの
//      ツール呼び出しが全部 AskUserAsync で、すべてに結果が揃っている。
export function allowsEmptyCompletionAfterAsyncQuestion(
  request: ModelStreamRequest,
  result: ModelMessage,
): boolean {
  // 【補足】`SINGLE_REQUEST_FORK in request` は、リクエストオブジェクトに Symbol キーの
  // 目印が付いているか（= 予測などの単発フォーク用リクエストか）を調べている。
  if (
    SINGLE_REQUEST_FORK in request ||
    result.stopReason !== 'end_turn' ||
    !result.blocks.every(
      (block) => block.type === 'text' && block.text.trim().length === 0,
    )
  )
    return false;

  // 【補足】履歴を末尾から遡り、連続するツール結果（role 'tool'）の toolCallId を集める。
  // ループを抜けた位置 index が、それらのツールを呼んだアシスタントメッセージのはず。
  const messages = request.prompt.messages;
  const resultIds = new Set<string>();
  let index = messages.length - 1;
  while (index >= 0) {
    const message = messages[index];
    if (message.role !== 'tool') break;
    if (message.isError) return false;
    resultIds.add(message.toolCallId);
    index--;
  }
  const assistant = messages[index];
  if (assistant?.role !== 'assistant' || !assistant.toolCalls?.length)
    return false;

  return (
    resultIds.size === assistant.toolCalls.length &&
    assistant.toolCalls.every(
      (call) =>
        call.name === ASK_USER_ASYNC_TOOL_NAME && resultIds.has(call.id),
    )
  );
}

// 【補足】エラーを識別するための機械可読なコード（ログ・テレメトリ・リトライ判定で使う）。
export const EMPTY_ASSISTANT_COMPLETION_CODE = 'empty_assistant_completion';

// 【補足】空応答の理由: reasoning_only = 思考ブロックだけで回答が無い、
// no_visible_content = 思考すら無く見える内容が何も無い。
export type EmptyAssistantCompletionReason =
  | 'reasoning_only'
  | 'no_visible_content';

// 【補足】エラー生成時に渡す診断情報（ブロック数・文字数・モデル名・通信方式など）。
export interface EmptyAssistantCompletionContext {
  reason: EmptyAssistantCompletionReason;
  finishReason: 'end_turn';
  contentBlockCount: number;
  reasoningBlockCount: number;
  textCharacterCount: number;
  model: string;
  transport: string;
  serverRequestId?: string;
}

/** A complete model response that produced no user-visible answer or action. （ユーザーに見える回答も行動（ツール呼び出し）も生まなかった、完結したモデル応答を表すエラー） */
// 【補足】retryable = true を持つので、上位のリトライ処理はこのエラーを再試行対象として扱える。
// Java のカスタム例外クラスと同様に Error を継承し、診断用フィールドを readonly で保持する。
export class EmptyAssistantCompletionError extends Error {
  readonly code = EMPTY_ASSISTANT_COMPLETION_CODE;
  readonly retryable = true;
  readonly reason: EmptyAssistantCompletionReason;
  readonly finishReason: 'end_turn';
  readonly contentBlockCount: number;
  readonly reasoningBlockCount: number;
  readonly textCharacterCount: number;
  readonly model: string;
  readonly transport: string;
  readonly serverRequestId?: string;

  constructor(context: EmptyAssistantCompletionContext) {
    super(
      `Empty assistant completion: model ended the turn without answer text ` +
        `or a tool call (reason=${context.reason}, ` +
        `transport=${context.transport}, ` +
        `contentBlockCount=${context.contentBlockCount}, ` +
        `reasoningBlockCount=${context.reasoningBlockCount}, ` +
        `textCharacterCount=${context.textCharacterCount}, ` +
        `serverRequestId=${context.serverRequestId ?? ''})`,
    );
    this.name = 'EmptyAssistantCompletionError';
    this.reason = context.reason;
    this.finishReason = context.finishReason;
    this.contentBlockCount = context.contentBlockCount;
    this.reasoningBlockCount = context.reasoningBlockCount;
    this.textCharacterCount = context.textCharacterCount;
    this.model = context.model;
    this.transport = context.transport;
    this.serverRequestId = context.serverRequestId;
  }
}

// 【補足】モデル応答を検証し、空応答なら EmptyAssistantCompletionError を throw する。
// 次のいずれかなら問題なしとして何もしない:
//   - stopReason が end_turn 以外（max_tokens や tool_use など。空でも別の理由がある）
//   - tool_use ブロック、または空白以外を含む text ブロックがある
//   - AskUserAsync 直後の許容ケース（allowsEmptyCompletionAfterAsyncQuestion）
// 呼び出し元: provider/impl/customModelInference.ts（ストリーム完了時）。
export function validateAssistantCompletion(
  request: ModelStreamRequest,
  result: ModelMessage,
  transport: string,
): void {
  if (
    result.stopReason !== 'end_turn' ||
    result.blocks.some(
      (block) =>
        block.type === 'tool_use' ||
        (block.type === 'text' && block.text.trim().length > 0),
    ) ||
    allowsEmptyCompletionAfterAsyncQuestion(request, result)
  )
    return;

  const reasoningBlockCount = result.blocks.filter(
    (block) => block.type === 'thinking' || block.type === 'redacted_thinking',
  ).length;
  throw new EmptyAssistantCompletionError({
    reason: reasoningBlockCount > 0 ? 'reasoning_only' : 'no_visible_content',
    finishReason: 'end_turn',
    contentBlockCount: result.blocks.length,
    reasoningBlockCount,
    textCharacterCount: result.blocks.reduce(
      (count, block) => count + (block.type === 'text' ? block.text.length : 0),
      0,
    ),
    model: result.model,
    transport,
  });
}

// 【補足】型ガード。true なら error を EmptyAssistantCompletionError 型として扱える。
export function isEmptyAssistantCompletionError(
  error: unknown,
): error is EmptyAssistantCompletionError {
  return error instanceof EmptyAssistantCompletionError;
}

/** Preserve semantic-empty diagnostics through the inference error boundary. （推論エラーの境界をまたいでも「意味的に空」の診断情報を失わないようにする） */
// 【補足】上位層でエラーが別のエラーに包まれても（cause チェーン）、collectErrorObjects で
// 連鎖をたどって元の EmptyAssistantCompletionError を見つけ出す。見つからなければ undefined。
export function findEmptyAssistantCompletionError(
  error: unknown,
): EmptyAssistantCompletionError | undefined {
  return collectErrorObjects(error).find(isEmptyAssistantCompletionError);
}
