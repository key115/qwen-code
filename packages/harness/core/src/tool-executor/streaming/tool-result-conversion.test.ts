/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール実行結果の変換（特に画像などマルチモーダルな内容）のテスト。
// ツールの実行結果は次の順に形を変えて LLM プロバイダーへ届く:
//   1. ToolExecutionResult（ツールが返した生の結果。llmContent は Gemini 形式の Part 配列）
//   2. convertToolResultToCompletedToolCall（pre-execution-gate.ts）で CompletedToolCall（functionResponse 形式）へ
//   3. completedToolCallToResult（tool-result-conversion.ts）で tool_result ブロック（Anthropic 風の内部形式）へ
//   4. 会話履歴（transcript）経由で、Chat Completions / Messages / Responses の 3 種類の API リクエスト形式へ
// 画像を扱えるモデル（vision model）では画像が functionResponse の中に入れ子（nested）にされ、
// 扱えないモデルでは兄弟（sibling）の Part として置かれる。どちらの経路でも画像が欠落・重複・捏造されないことを検証する。
import { describe, expect, it } from 'vitest';
import type { PartListUnion } from '@google/genai';
import { testListedModel } from '../../test-utils/listed-model.js';
import { MockTool } from '../../test-utils/mock-tool.js';
import type { ToolResult } from '../../tools/tools.js';
import type { ToolExecutionResult } from './tool-execution-result.js';
import { convertToolResultToCompletedToolCall } from './pre-execution-gate.js';
import { completedToolCallToResult } from './tool-result-conversion.js';
import {
  createAssistantMessage,
  createToolResultMessage,
} from '../../protocol/transcript/conversions.js';
import {
  convertMessages,
  normalizeMessagesForAPI,
} from '../../protocol/provider/request-converter.js';
import { buildChatCompletionsStreamReq } from '../../provider/transport/impl/chat-completions-factory/request/chatCompletionsStreamReqFactory.js';
import { buildMessagesStreamReq } from '../../provider/transport/impl/messages-factory/request/messagesStreamReqFactory.js';
import { buildResponsesStreamReq } from '../../provider/transport/impl/responses-factory/request/responsesStreamReqFactory.js';

// 【補足】テスト共通の値: 画像対応モデル、Read ツールのフェイク、base64 の PNG 画像（Gemini 形式）と、
// 変換後に期待される image ブロック（内部形式）。
const visionModel = testListedModel('vision-model', { is_vl: true });
const tool = new MockTool({ name: 'Read' });
const image = { inlineData: { data: 'aW1hZ2U=', mimeType: 'image/png' } };
const imageContent = {
  type: 'image',
  source: { type: 'base64', data: 'aW1hZ2U=', mediaType: 'image/png' },
};

// 【補足】Read ツールが llmContent を返したという実行結果（ToolExecutionResult）を作るヘルパー。overrides で結果を上書きできる。
function makeExecution(
  llmContent: PartListUnion,
  overrides: Partial<ToolResult> = {},
): ToolExecutionResult {
  return {
    request: {
      callId: 'read-image',
      name: 'Read',
      args: { file_path: '/test/image.png' },
      prompt_id: 'prompt',
    },
    tool,
    invocation: tool.build({}),
    result: { llmContent, returnDisplay: 'Read image', ...overrides },
    error: undefined,
    cancelled: false,
    durationMs: 1,
  };
}

// 【補足】実行結果を手順 2→3 の順に変換して tool_result を得るヘルパー。vision=false なら画像非対応モデルとして変換する。
function convert(execution: ToolExecutionResult, vision = true) {
  const completed = convertToolResultToCompletedToolCall(
    execution,
    'root',
    vision ? visionModel : testListedModel('text-model'),
  );
  return completedToolCallToResult(completed);
}

describe('tool result multimodal conversion', () => {
  // 【補足】画像対応モデルでは画像が functionResponse.parts に入れ子で入り、最終的な tool_result にも
  // 「バイナリ内容を 1 件提供」テキスト＋画像ブロックとして残ること、意味的な結果（toolUseResult）も保持されることを確認する。
  it('preserves Read image data nested by the vision-model conversion', () => {
    const semanticResult = { type: 'image', file: { base64: 'aW1hZ2U=' } };
    const execution = makeExecution([image], { toolUseResult: semanticResult });
    const completed = convertToolResultToCompletedToolCall(
      execution,
      'root',
      visionModel,
    );
    expect(completed.response.responseParts[0].functionResponse?.parts).toEqual([
      image,
    ]);
    expect(completed.resultMessages).toBeUndefined();
    expect(completedToolCallToResult(completed)).toMatchObject({
      tool_use_id: 'read-image',
      content: [
        { type: 'text', text: 'Binary content provided (1 item(s)).' },
        imageContent,
      ],
      toolUseResult: semanticResult,
      is_error: false,
    });
  });

  // 【補足】テキストと複数画像の順序が保たれ、同じデータの画像でも重複排除されないことを確認する（2 枚とも残る）。
  it('keeps text and every image in order without deduplicating equal data', () => {
    expect(convert(makeExecution([{ text: 'caption' }, image, image])).content)
      .toEqual([{ type: 'text', text: 'caption' }, imageContent, imageContent]);
  });

  // 【補足】画像非対応モデル（入れ子にしない経路）でも、兄弟の inlineData として画像が保持されることを確認する。
  it('continues to preserve sibling inlineData for the non-nested path', () => {
    expect(convert(makeExecution([image]), false).content).toEqual([
      { type: 'text', text: 'Binary content provided (1 item(s)).' },
      imageContent,
    ]);
  });

  // 【補足】URL 参照の画像（fileData）が、入れ子の画像と並んで URL 形式の image ブロックとして残ることを確認する。
  it('preserves fileData siblings alongside nested images', () => {
    expect(
      convert(
        makeExecution([
          image,
          { fileData: { mimeType: 'image/jpeg', fileUri: 'https://test/image.jpg' } },
        ]),
      ).content,
    ).toEqual([
      { type: 'text', text: 'Binary content provided (2 item(s)).' },
      imageContent,
      { type: 'image', source: { type: 'url', url: 'https://test/image.jpg' } },
    ]);
  });

  // 【補足】対応していないメディア（例: 音声 audio/wav）は、入れ子・兄弟どちらの経路でも同じプレースホルダーになり、
  // 誤って image ブロックにされないことを確認する。
  it('uses the same unsupported-media placeholder for nested and sibling data', () => {
    const execution = makeExecution([
      { inlineData: { data: 'audio', mimeType: 'audio/wav' } },
    ]);
    const nested = convert(execution).content;
    const sibling = convert(execution, false).content;
    expect(nested).toEqual(sibling);
    expect(nested).not.toEqual('Binary content provided (1 item(s)).');
    expect(JSON.stringify(nested)).not.toContain('"type":"image"');
  });

  // 【補足】入れ子の中に空の inlineData や fileData がある場合、空データから画像を作り出さず、
  // URL 画像だけが残ることを確認する（functionResponse.parts を直接書き換えて異常系を作っている）。
  it('handles nested fileData and empty inline data without inventing images', () => {
    const completed = convertToolResultToCompletedToolCall(
      makeExecution('caption'),
      'root',
      visionModel,
    );
    completed.response.responseParts[0].functionResponse!.parts = [
      { inlineData: { data: '', mimeType: 'image/png' } },
      { fileData: { mimeType: 'image/jpeg', fileUri: 'https://test/image.jpg' } },
    ];
    expect(completedToolCallToResult(completed).content).toEqual([
      { type: 'text', text: 'caption' },
      { type: 'image', source: { type: 'url', url: 'https://test/image.jpg' } },
    ]);
  });

  // 【補足】変換後の結果を会話履歴に入れ、3 種類のプロバイダー API 形式のリクエストを組み立てたときに、
  // それぞれの形式で画像が正しく表現されることを確認する（エンドツーエンドに近い検証）。
  //   - Chat Completions（OpenAI 互換）: role 'tool' のメッセージ内の image_url（data URL）
  //   - Messages（Anthropic 互換）: user メッセージ内の tool_result の中の base64 image
  //   - Responses（OpenAI Responses API）: function_call_output の input_image
  it('carries Read images through transcript conversion into all three wire formats', () => {
    const result = convert(makeExecution([image]));
    const assistant = createAssistantMessage({
      messageId: 'assistant',
      model: visionModel.key,
      blocks: [{ type: 'tool_use', id: 'read-image', name: 'Read', input: {} }],
    });
    const history = [assistant, createToolResultMessage([result], assistant.uuid)];
    const request = {
      resolution: { model: visionModel, config: {} },
      prompt: { messages: convertMessages(normalizeMessagesForAPI(history)) },
    };
    const url = 'data:image/png;base64,aW1hZ2U=';
    expect(buildChatCompletionsStreamReq(request).messages[1]).toMatchObject({
      role: 'tool',
      tool_call_id: 'read-image',
      content: expect.arrayContaining([
        expect.objectContaining({ type: 'image_url', image_url: { url } }),
      ]),
    });
    expect(buildMessagesStreamReq(request).messages[1]).toMatchObject({
      role: 'user',
      content: expect.arrayContaining([
        expect.objectContaining({
          type: 'tool_result',
          tool_use_id: 'read-image',
          content: expect.arrayContaining([
            expect.objectContaining({
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' },
            }),
          ]),
        }),
      ]),
    });
    expect(buildResponsesStreamReq(request).input).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'function_call_output',
          call_id: 'read-image',
          output: expect.arrayContaining([{ type: 'input_image', image_url: url }]),
        }),
      ]),
    );
  });

  // 【補足】最終的なモデル向け出力（トークン予算で切り詰めた後の llmContent）に含まれない画像を、
  // toolUseResult（意味的な結果）から復元しないことを確認する。復元すると予算制限を回避して大きな画像を送ってしまうため。
  it('does not restore semantic images absent from finalized model output', () => {
    expect(
      convert(
        makeExecution('budgeted output', {
          toolUseResult: { type: 'image', file: { base64: 'unbudgeted' } },
        }),
      ).content,
    ).toBe('budgeted output');
  });

  // 【補足】テキストのみの出力、空出力時の代替文言「(Read completed with no output)」、isError によるエラー扱いが維持されることを確認する。
  it('preserves text-only output, empty-output fallback and semantic errors', () => {
    expect(convert(makeExecution('plain text')).content).toBe('plain text');
    expect(convert(makeExecution('')).content).toBe('(Read completed with no output)');
    expect(convert(makeExecution('denied', { isError: true }))).toMatchObject({
      content: 'denied',
      is_error: true,
    });
  });

  // 【補足】実行エラー（error あり・result なし）とキャンセル時に、エラーとして文字列の内容が返ることを確認する。
  it('preserves cancellation and execution-error behavior', () => {
    const execution = makeExecution([image]);
    const error = new Error('Read failed');
    expect(convert({ ...execution, result: undefined, error })).toMatchObject({
      content: 'Error: Read failed',
      is_error: true,
    });
    const cancelled = convert({ ...execution, cancelled: true });
    expect(cancelled.is_error).toBe(true);
    expect(typeof cancelled.content).toBe('string');
  });
});
