/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Google Gemini API（@google/genai SDK の generateContentStream）向け変換ファクトリーのユニットテスト。
// - buildGeminiStreamReq()（request/geminiStreamReqFactory.ts）: 共通の ModelStreamRequest を Gemini のリクエスト
//   （model, contents, config.systemInstruction / tools / toolConfig / thinkingConfig 等）へ変換する。
// - buildGeminiStreamEvents()（response/geminiStreamRespFactory.ts）: Gemini のストリーム応答フレーム
//   （GenerateContentResponse）を共通ストリームイベントへ変換する。
// Gemini は OpenAI/Anthropic とロール名（assistant → 'model'）、ツール結果の表現（functionResponse）、
// 思考署名（thoughtSignature: 次ターンで思考の続きを検証するためにそのまま送り返す必要がある不透明な値）などが異なるため、
// その差分を正しく吸収できているかを確認する。
import { describe, expect, it } from 'vitest';
import { FinishReason, type GenerateContentResponse } from '@google/genai';
import type { Model, ModelConfig } from '../../../model/model.js';
import type {
  ModelPrompt,
  ModelStreamRequest,
} from '../../../modelStreamRequest.js';
import type { ModelStreamEvent } from '../../../event/modelStreamEvent.js';
import { buildGeminiStreamReq } from './request/geminiStreamReqFactory.js';
import { buildGeminiStreamEvents } from './response/geminiStreamRespFactory.js';

// 【補足】テスト用モデル。key が 'local/example' と「ソース/モデル名」形式で、Gemini へ送る model 名は 'example' になる（下のテストで確認）。
const model: Model = {
  source: 'local',
  key: 'local/example',
  displayName: 'Example',
  capabilities: {
    tools: true,
    vision: true,
    reasoning: { supported: true, supportedEfforts: ['low', 'high'] },
    contextWindows: [],
  },
  limits: { maxContextTokens: 200_000 },
};

// 【補足】プロンプトと設定から ModelStreamRequest を組み立てるヘルパー（他のファクトリーテストと同じ形）。
function req(
  prompt: Partial<ModelPrompt>,
  config: ModelConfig = {},
  selectedModel = model,
): ModelStreamRequest {
  return {
    resolution: { model: selectedModel, config },
    prompt: { messages: [], ...prompt },
  };
}

// 【補足】フレーム配列を非同期ジェネレーターで流し込み、変換後イベントを配列に集めるヘルパー。第 2 引数 'example' は、フレームに modelVersion が無い場合に使う代替モデル名（fallbackModel）。
async function collect(
  frames: ReadonlyArray<Partial<GenerateContentResponse>>,
): Promise<ModelStreamEvent[]> {
  async function* stream() {
    for (const frame of frames) yield frame as GenerateContentResponse;
  }
  const events: ModelStreamEvent[] = [];
  for await (const event of buildGeminiStreamEvents(stream(), 'example')) {
    events.push(event);
  }
  return events;
}

describe('buildGeminiStreamReq', () => {
  // 【補足】総合的なリクエスト変換の確認。主なポイント:
  // 1. system の複数テキストブロックは空行区切りで連結し、config.systemInstruction に入れる。
  // 2. 画像は inlineData（mimeType + base64）に、assistant は role 'model' に変換。
  // 3. 思考ブロックは thought: true のパートとして、署名（thoughtSignature）付きで送り返す。ツール呼び出しにも署名を付ける。
  // 4. ツール結果は role 'user' の functionResponse。isError の場合は response.error に内容を入れる。
  // 5. Gemini のスキーマは additionalProperties を受け付けないため、ツール定義から（ネストした中も含め）取り除く。
  // 6. toolChoice で特定ツールを指定すると mode: 'ANY' + allowedFunctionNames に変換。
  // 7. effort 'high' は thinkingBudget 24576 トークンに換算され、includeThoughts: true（思考内容を応答に含める）になる。
  it('maps messages, tools and generation config', () => {
    const body = buildGeminiStreamReq(
      req(
        {
          messages: [
            {
              role: 'system',
              content: [
                { type: 'text', text: 'sys' },
                { type: 'text', text: 'dyn' },
              ],
            },
            {
              role: 'user',
              content: [
                { type: 'text', text: 'look' },
                {
                  type: 'image',
                  source: {
                    type: 'base64',
                    mediaType: 'image/png',
                    data: 'AAA',
                  },
                },
              ],
            },
            {
              role: 'assistant',
              content: [
                { type: 'thinking', thinking: 'hmm', signature: 'think-sig' },
                { type: 'text', text: 'a' },
              ],
              toolCalls: [
                {
                  id: 'c1',
                  name: 'read',
                  arguments: '{"p":1}',
                  thoughtSignature: 'sig-1',
                },
              ],
            },
            { role: 'tool', toolCallId: 'c1', content: 'ok', isError: true },
          ],
          tools: [
            {
              name: 'read',
              description: 'read a file',
              parameters: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  path: { type: 'string', additionalProperties: false },
                  options: {
                    type: 'array',
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      properties: { recursive: { type: 'boolean' } },
                    },
                  },
                },
                required: ['path'],
              },
            },
          ],
          toolChoice: { name: 'read' },
        },
        {
          sampling: { temperature: 0.3, topP: 0.9, topK: 5, stop: ['END'] },
          context: { maxOutputTokens: 512 },
          reasoning: { effort: 'high' },
        },
      ),
    );

    expect(body.model).toBe('example');
    expect(body.config?.systemInstruction).toEqual({
      role: 'user',
      parts: [{ text: 'sys\n\ndyn' }],
    });
    expect(body.contents).toEqual([
      {
        role: 'user',
        parts: [
          { text: 'look' },
          { inlineData: { mimeType: 'image/png', data: 'AAA' } },
        ],
      },
      {
        role: 'model',
        parts: [
          { text: 'hmm', thought: true, thoughtSignature: 'think-sig' },
          { text: 'a' },
          {
            functionCall: { name: 'read', args: { p: 1 } },
            thoughtSignature: 'sig-1',
          },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'read', response: { error: 'ok' } } },
        ],
      },
    ]);
    expect(body.config?.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: 'read',
            description: 'read a file',
            parameters: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                options: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: { recursive: { type: 'boolean' } },
                  },
                },
              },
              required: ['path'],
            },
          },
        ],
      },
    ]);
    expect(body.config?.toolConfig?.functionCallingConfig).toEqual({
      mode: 'ANY',
      allowedFunctionNames: ['read'],
    });
    expect(body.config?.temperature).toBe(0.3);
    expect(body.config?.topP).toBe(0.9);
    expect(body.config?.topK).toBe(5);
    expect(body.config?.stopSequences).toEqual(['END']);
    expect(body.config?.maxOutputTokens).toBe(512);
    expect(body.config?.thinkingConfig).toEqual({
      thinkingBudget: 24_576,
      includeThoughts: true,
    });
  });

  // 【補足】effort 'none' では thinkingBudget を 0 にして思考を無効化し、思考内容も要求しないことを確認。
  it('disables thinking with a zero budget', () => {
    const body = buildGeminiStreamReq(
      req({ messages: [] }, { reasoning: { effort: 'none' } }),
    );
    expect(body.config?.thinkingConfig).toEqual({
      thinkingBudget: 0,
      includeThoughts: false,
    });
  });
});

describe('buildGeminiStreamEvents', () => {
  // 【補足】応答変換の総合確認。テキスト → 思考 → ツール呼び出しが別フレームで届いた場合に:
  // - 種類が切り替わるたびに前のブロックを閉じ（content_block_stop）、新しいブロックを開く。
  // - 思考の署名は signature_delta として、ツール呼び出しの署名は tool_use ブロックの thoughtSignature として保持する。
  // - Gemini はツール呼び出し ID を返さないので 'gemini-tool-<index>' 形式の ID を生成する。
  // - finishReason が STOP でもツール呼び出しがあれば stopReason は 'tool_use' になる（エージェントにツール実行を促すため）。
  // - usageMetadata は inputTokens / outputTokens / reasoningTokens（思考トークン）/ cacheReadInputTokens（キャッシュ読み取り）に写される。
  it('projects text, thoughts, tool calls and usage', async () => {
    const events = await collect([
      {
        modelVersion: 'gemini-2.5-pro',
        candidates: [{ content: { role: 'model', parts: [{ text: 'hi' }] } }],
        usageMetadata: { promptTokenCount: 5 },
      },
      {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  text: 'plan',
                  thought: true,
                  thoughtSignature: 'think-sig',
                },
              ],
            },
          },
        ],
      },
      {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: { name: 'read', args: { p: 1 } },
                  thoughtSignature: 'sig-1',
                },
              ],
            },
          },
        ],
      },
      {
        candidates: [{ finishReason: FinishReason.STOP }],
        usageMetadata: {
          promptTokenCount: 5,
          candidatesTokenCount: 7,
          thoughtsTokenCount: 2,
          cachedContentTokenCount: 1,
        },
      },
    ]);

    expect(events).toEqual([
      {
        type: 'message_start',
        message: {
          id: '',
          role: 'assistant',
          model: 'gemini-2.5-pro',
          usage: { inputTokens: 5 },
        },
      },
      { type: 'content_block_start', index: 0, contentBlock: { type: 'text', text: '' } },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'hi' },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'content_block_start',
        index: 1,
        contentBlock: { type: 'thinking', thinking: '' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'thinking_delta', thinking: 'plan' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'signature_delta', signature: 'think-sig' },
      },
      { type: 'content_block_stop', index: 1 },
      {
        type: 'content_block_start',
        index: 2,
        contentBlock: {
          type: 'tool_use',
          id: 'gemini-tool-2',
          name: 'read',
          input: {},
          thoughtSignature: 'sig-1',
        },
      },
      {
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'input_json_delta', partial_json: '{"p":1}' },
      },
      { type: 'content_block_stop', index: 2 },
      {
        type: 'message_delta',
        delta: { stopReason: 'tool_use' },
        usage: {
          inputTokens: 5,
          outputTokens: 7,
          reasoningTokens: 2,
          cacheReadInputTokens: 1,
        },
      },
      { type: 'message_stop' },
    ]);
  });

  // 【補足】安全性フィルター（SAFETY）による停止は stopReason 'refusal'（拒否）に変換されることを確認。
  // events.at(-2) は末尾から 2 番目（最後は message_stop なので、その直前の message_delta）。
  it('maps safety stops to refusal', async () => {
    const events = await collect([
      { candidates: [{ finishReason: FinishReason.SAFETY }] },
    ]);
    expect(events.at(-2)).toMatchObject({
      type: 'message_delta',
      delta: { stopReason: 'refusal' },
    });
  });
});
