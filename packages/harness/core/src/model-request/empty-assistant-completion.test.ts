/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: model-request/empty-assistant-completion.ts のテスト。
// LLM が end_turn（ターン終了）を返したのに、見える回答テキストもツール呼び出しも無い「空の応答」を
// リトライ可能なエラー（EmptyAssistantCompletionError）に変換する処理を検証する。
// 本体の validateAssistantCompletion は provider/impl/customModelInference.ts が応答完了時に呼ぶ。
// 例外として、AskUserAsync（非同期でユーザーに質問するツール）を出した直後の空応答だけは正常終了として許可する。
import { describe, expect, it } from 'vitest';
import type { ModelMessage } from '../provider/event/modelCompleteEvent.js';
import type {
  ModelStreamMessage,
  ModelStreamRequest,
} from '../provider/modelStreamRequest.js';
import { ASK_USER_ASYNC_TOOL_NAME } from '../tools/tool-names.js';
import { SINGLE_REQUEST_FORK } from './request-scope.js';
import {
  allowsEmptyCompletionAfterAsyncQuestion,
  validateAssistantCompletion,
  EMPTY_ASSISTANT_COMPLETION_CODE,
  EmptyAssistantCompletionError,
  isEmptyAssistantCompletionError,
} from './empty-assistant-completion.js';

// 【補足】エラーオブジェクト自体の形を検証する。code（機械可読な識別子）・retryable=true（リトライ対象）と、
// 調査用の診断情報（理由・終了理由・モデル・通信方式・サーバー側リクエスト ID）が保持され、型判定関数でも識別できること。
describe('EmptyAssistantCompletionError', () => {
  it('carries a stable semantic code and structured diagnostics', () => {
    const error = new EmptyAssistantCompletionError({
      reason: 'reasoning_only',
      finishReason: 'end_turn',
      contentBlockCount: 1,
      reasoningBlockCount: 1,
      textCharacterCount: 0,
      model: 'test-model',
      transport: 'external-openai',
      serverRequestId: 'server-1',
    });

    expect(error).toMatchObject({
      name: 'EmptyAssistantCompletionError',
      code: EMPTY_ASSISTANT_COMPLETION_CODE,
      retryable: true,
      reason: 'reasoning_only',
      finishReason: 'end_turn',
      model: 'test-model',
      transport: 'external-openai',
      serverRequestId: 'server-1',
    });
    expect(isEmptyAssistantCompletionError(error)).toBe(true);
  });
});

// 【補足】以下は「AskUserAsync の質問を出し、その発行（publication）に成功した直後」を表すテスト用データ。
//   questionMessages: アシスタントが AskUserAsync を呼び、ツール結果 'published'（発行成功）が返った履歴
//   emptyResult:      ブロックが空で stopReason が end_turn のモデル応答（＝空応答）
//   questionRequest:  上の履歴をプロンプトに持つ、最小限のモデル設定付きリクエスト
const questionMessages: ModelStreamMessage[] = [
  {
    role: 'assistant',
    content: '',
    toolCalls: [{ id: 'ask', name: ASK_USER_ASYNC_TOOL_NAME, arguments: '{}' }],
  },
  { role: 'tool', toolCallId: 'ask', content: 'published' },
];
const emptyResult: ModelMessage = {
  messageId: 'm',
  model: 'test',
  blocks: [],
  stopReason: 'end_turn',
};

const questionRequest: ModelStreamRequest = {
  resolution: {
    model: {
      source: 'local',
      key: 'test',
      displayName: 'Test',
      capabilities: {
        tools: true,
        vision: false,
        reasoning: { supported: false, supportedEfforts: [] },
        contextWindows: [],
      },
      limits: { maxContextTokens: 200000 },
    },
    config: {},
  },
  prompt: { messages: questionMessages },
};

// 【補足】空応答を許可する例外条件（質問発行の直後か）の判定を検証する。
describe('allowsEmptyCompletionAfterAsyncQuestion', () => {
  // 【補足】質問発行の直後なら、ブロック無し・空白だけのテキストのどちらも許可され、validateAssistantCompletion も例外を投げない。
  // it.each はテーブル駆動テスト（JUnit の @ParameterizedTest に相当）。%s に各行の先頭要素が入る。
  it.each([
    ['no blocks', []],
    ['blank text', [{ type: 'text', text: '  ' }]],
  ] as const)(
    'accepts %s immediately after successful publication',
    (_name, blocks) => {
      expect(
        allowsEmptyCompletionAfterAsyncQuestion(questionRequest, {
          ...emptyResult,
          blocks,
        }),
      ).toBe(true);
      expect(() =>
        validateAssistantCompletion(
          questionRequest,
          { ...emptyResult, blocks },
          'test-transport',
        ),
      ).not.toThrow();
    },
  );

  // 【補足】「質問発行の直後」と言えない履歴では許可されず、空応答エラーになることを確認する:
  //   - 履歴なし / 発行が失敗（isError）/ ツール結果の ID が一致しない
  //   - すでにユーザーの回答が届いている / アシスタントが続きを話した / 別のツール（Sleep）が後に続いた
  //   - AskUserAsync と別ツール（Read）を同時に呼んだ（質問だけのターンではない）/ 発行結果がまだ無い
  // satisfies は「型に合っているか検査するが、推論された具体的な型は保つ」TypeScript の演算子（Java には無い）。
  it.each([
    ['no publication', []],
    [
      'failed publication',
      [
        questionMessages[0],
        { role: 'tool', toolCallId: 'ask', content: 'failed', isError: true },
      ],
    ],
    [
      'unmatched result',
      [
        questionMessages[0],
        { role: 'tool', toolCallId: 'other', content: 'published' },
      ],
    ],
    [
      'answer arrived',
      [...questionMessages, { role: 'user', content: 'Blue' }],
    ],
    [
      'assistant continued',
      [...questionMessages, { role: 'assistant', content: 'Working on it' }],
    ],
    [
      'another tool followed',
      [
        ...questionMessages,
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'sleep', name: 'Sleep', arguments: '{}' }],
        },
        { role: 'tool', toolCallId: 'sleep', content: 'timeout' },
      ],
    ],
    [
      'mixed tool batch',
      [
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'ask', name: ASK_USER_ASYNC_TOOL_NAME, arguments: '{}' },
            { id: 'read', name: 'Read', arguments: '{}' },
          ],
        },
        questionMessages[1],
        { role: 'tool', toolCallId: 'read', content: 'file' },
      ],
    ],
    ['missing publication result', [questionMessages[0]]],
  ] satisfies Array<[string, ModelStreamMessage[]]>)(
    'rejects %s',
    (_name, messages) => {
      expect(
        allowsEmptyCompletionAfterAsyncQuestion(
          { ...questionRequest, prompt: { messages } },
          emptyResult,
        ),
      ).toBe(false);
      expect(() =>
        validateAssistantCompletion(
          { ...questionRequest, prompt: { messages } },
          emptyResult,
          'test-transport',
        ),
      ).toThrow(EmptyAssistantCompletionError);
    },
  );

  // 【補足】応答側が条件を満たさない場合は、履歴が質問直後でも例外扱いしない:
  // stopReason が無い/max_tokens（途中切れ）、思考ブロックだけ、内容が伏せられた思考（redacted_thinking）、本物の回答がある場合。
  // %j は値を JSON で表示するプレースホルダー。
  it.each([
    { ...emptyResult, stopReason: undefined },
    { ...emptyResult, stopReason: 'max_tokens' },
    {
      ...emptyResult,
      blocks: [{ type: 'thinking', thinking: 'still thinking' }],
    },
    { ...emptyResult, blocks: [{ type: 'redacted_thinking', data: 'opaque' }] },
    { ...emptyResult, blocks: [{ type: 'text', text: 'answer' }] },
  ] satisfies ModelMessage[])(
    'does not exempt other completions: %j',
    (result) => {
      expect(
        allowsEmptyCompletionAfterAsyncQuestion(questionRequest, result),
      ).toBe(false);
    },
  );

  // 【補足】単発フォーク（SINGLE_REQUEST_FORK 付き、例: プロンプト候補の予測）では例外を適用せず、空応答はエラーにする。
  it('retains single-request fork semantics', () => {
    const request = {
      ...questionRequest,
      [SINGLE_REQUEST_FORK]: true,
    };
    expect(allowsEmptyCompletionAfterAsyncQuestion(request, emptyResult)).toBe(
      false,
    );
    expect(() =>
      validateAssistantCompletion(request, emptyResult, 'test-transport'),
    ).toThrow(EmptyAssistantCompletionError);
  });
});

// 【補足】空応答の判定そのもの（例外条件に該当しない一般のケース）を検証する。
describe('validateAssistantCompletion', () => {
  // 【補足】空応答とみなさないケース: end_turn 以外の終了（max_tokens・refusal）、テキスト回答あり、ツール呼び出しあり。
  it.each([
    { ...emptyResult, stopReason: 'max_tokens' },
    { ...emptyResult, stopReason: 'refusal' },
    { ...emptyResult, blocks: [{ type: 'text', text: 'answer' }] },
    {
      ...emptyResult,
      blocks: [{ type: 'tool_use', id: 'read', name: 'Read', input: {} }],
    },
  ] satisfies ModelMessage[])('accepts nonempty or non-end-turn results: %j', (result) => {
    expect(() =>
      validateAssistantCompletion(questionRequest, result, 'test-transport'),
    ).not.toThrow();
  });

  // 【補足】空応答エラーの理由と診断情報を検証する。思考ブロック + 空白テキスト → reasoning_only、
  // 空白テキストだけ → no_visible_content。textCharacterCount は空白 2 文字分の 2 になる。
  it.each([
    ['reasoning_only', [{ type: 'thinking', thinking: 'thinking' }, { type: 'text', text: '  ' }], 1],
    ['no_visible_content', [{ type: 'text', text: '  ' }], 0],
  ] satisfies Array<[string, ModelMessage['blocks'], number]>)(
    'preserves %s diagnostics',
    (reason, blocks, reasoningBlockCount) => {
      expect(() =>
        validateAssistantCompletion(
          { ...questionRequest, prompt: { messages: [] } },
          { ...emptyResult, blocks },
          'test-transport',
        ),
      ).toThrow(expect.objectContaining({
        reason,
        finishReason: 'end_turn',
        contentBlockCount: blocks.length,
        reasoningBlockCount,
        textCharacterCount: 2,
        model: emptyResult.model,
        transport: 'test-transport',
      }));
    },
  );
});
