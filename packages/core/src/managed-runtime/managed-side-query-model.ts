/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  FinishReason,
  GoogleGenAI,
  type GenerateContentParameters,
  GenerateContentResponse,
  type GenerateContentResponseUsageMetadata,
} from '@google/genai';
import {
  AuthType,
  type ContentGeneratorConfig,
} from '../core/contentGenerator.js';
import { ManagedSideQueryError } from './managed-side-query.js';
import { normalizeOpenAiWireBaseUrl } from '../core/openaiContentGenerator/constants.js';

// 【補足】このファイルの役割: managed-side-query.ts が組み立てたサイドクエリ（btw / recap）の
// リクエストを、設定された認証種別（AuthType）に応じたプロバイダー SDK で 1 回だけ送信し、
// ストリーミング応答を集約して結果（outcome とテキスト）に分類する。
// 対応プロバイダー: Gemini（@google/genai）、Anthropic（@anthropic-ai/sdk）、
// OpenAI Responses API、OpenAI Chat Completions（いずれも openai SDK）。
// 通常の対話用 ContentGenerator（packages/core/src/core/*ContentGenerator）を使わず、
// リトライやフォールバックも行わない軽量な経路。主な呼び出し元:
// packages/cli/src/serve/hosted-side-query.ts。
// Anthropic / OpenAI SDK は動的 import（`await import(...)`）で必要なときだけ読み込む。

// 【補足】outcome は 'success' / 'empty_response' / 'filtered'（安全フィルタ）/ 'truncated'（出力上限到達）/
// 'tool_request'（ツール呼び出しを要求された＝サイドクエリでは不可）/ 'unknown_completion' のいずれか。
export interface ManagedSideQueryResult {
  outcome: string;
  text: string;
  usage?: GenerateContentResponseUsageMetadata;
}

// 【補足】Gemini 形式の応答ストリーム（AsyncIterable）を `for await` で最後まで読み、テキストを連結する。
// テキストが増えるたびに progress（累積テキスト）を呼ぶ。最終 outcome は
// filtered > truncated > tool_request > 最後に確定した completion の優先順で決める
// （途中のチャンクで一度でもフィルタ等が起きたらそれを優先する）。
// `||=` は「左辺が falsy のときだけ代入」する論理代入演算子。
async function collectStream(
  stream: AsyncIterable<GenerateContentResponse>,
  progress: (text: string) => void,
): Promise<ManagedSideQueryResult> {
  let text = '';
  let usage: GenerateContentResponseUsageMetadata | undefined;
  let completion = 'unknown_completion';
  let tool = false;
  let filtered = false;
  let truncated = false;
  for await (const response of stream) {
    const chunk = classifyManagedSideQueryResponse(response);
    text += chunk.text;
    if (chunk.text) progress(text);
    usage = chunk.usage ?? usage;
    tool ||= chunk.outcome === 'tool_request';
    filtered ||= chunk.outcome === 'filtered';
    truncated ||= chunk.outcome === 'truncated';
    if (chunk.outcome !== 'unknown_completion') completion = chunk.outcome;
  }
  if (completion === 'empty_response' && text.trim()) completion = 'success';
  return {
    text,
    usage,
    outcome: filtered
      ? 'filtered'
      : truncated
        ? 'truncated'
        : tool
          ? 'tool_request'
          : completion,
  };
}

// 【補足】1 つの応答（チャンク）を分類する。思考（thought）パートは本文から除外する。
// 判定順: promptFeedback.blockReason または安全系の finishReason → 'filtered'、MAX_TOKENS → 'truncated'、
// functionCall を含む → 'tool_request'、STOP → 本文があれば 'success' 無ければ 'empty_response'、
// それ以外（ストリーム途中で finishReason 未確定など）→ 'unknown_completion'。
export function classifyManagedSideQueryResponse(
  response: GenerateContentResponse,
): ManagedSideQueryResult {
  const candidate = response.candidates?.[0];
  const parts = candidate?.content?.parts ?? [];
  const text = parts
    .filter((part) => !part.thought && !part.thoughtSignature)
    .map((part) => part.text ?? '')
    .join('');
  const reason = candidate?.finishReason;
  const outcome =
    response.promptFeedback?.blockReason ||
    [
      'SAFETY',
      'RECITATION',
      'BLOCKLIST',
      'PROHIBITED_CONTENT',
      'SPII',
      'IMAGE_SAFETY',
    ].includes(reason ?? '')
      ? 'filtered'
      : reason === 'MAX_TOKENS'
        ? 'truncated'
        : parts.some((part) => part.functionCall)
          ? 'tool_request'
          : reason === 'STOP'
            ? text.trim()
              ? 'success'
              : 'empty_response'
            : 'unknown_completion';
  return { outcome, text, usage: response.usageMetadata };
}

/** One SDK call; intentionally has no Config, Session, retry loop, or fallback. （SDK を 1 回呼ぶだけ。Config・セッション・リトライループ・フォールバックを意図的に持たない） */
// 【補足】前提条件: apiKey・baseUrl・authType が揃い、リクエストのモデル名が設定と一致すること。
// 中断シグナル（AbortSignal）が既に中断済みなら即座に例外を投げる。
// progress は累積テキストが 512 KiB を超えると 'response_too_large' を投げてストリームを打ち切る。
// タイムアウトは設定値か既定 300 秒。各 SDK のリトライはすべて無効（attempts: 1 / maxRetries: 0）。
export async function generateManagedSideQuery(
  model: ContentGeneratorConfig,
  request: GenerateContentParameters,
  signal: AbortSignal,
  onProgress?: (text: string) => void,
): Promise<ManagedSideQueryResult> {
  if (
    !model.apiKey ||
    !model.baseUrl ||
    !model.authType ||
    request.model !== model.model
  )
    throw new ManagedSideQueryError('model_config_unavailable');
  signal.throwIfAborted();
  const maxTokens = request.config?.maxOutputTokens;
  const sampling = model.samplingParams;
  const timeout = model.timeout ?? 300_000;
  const progress = (text: string): void => {
    if (Buffer.byteLength(text) > 512 * 1024)
      throw new ManagedSideQueryError('response_too_large');
    onProgress?.(text);
  };
  if (model.authType === AuthType.USE_GEMINI) {
    const client = new GoogleGenAI({
      apiKey: model.apiKey,
      vertexai: false,
      httpOptions: {
        baseUrl: model.baseUrl,
        timeout,
        retryOptions: { attempts: 1 },
      },
    });
    return collectStream(
      await client.models.generateContentStream({
        ...request,
        config: {
          ...request.config,
          temperature: sampling?.temperature,
          topP: sampling?.top_p,
          topK: sampling?.top_k,
          presencePenalty: sampling?.presence_penalty,
          frequencyPenalty: sampling?.frequency_penalty,
          seed:
            typeof sampling?.['seed'] === 'number'
              ? sampling['seed']
              : undefined,
          abortSignal: signal,
          httpOptions: { timeout, retryOptions: { attempts: 1 } },
        },
      }),
      progress,
    );
  }
  // 【補足】Anthropic 経路: 本家ホスト（*.anthropic.com）なら x-api-key（apiKey）で認証し、
  // 互換エンドポイントなら Bearer トークン（authToken）として送る。User-Agent も出し分ける。
  // Gemini 形式のリクエストを AnthropicContentConverter で変換し、ストリームのテキスト差分で
  // progress を通知した後、最終メッセージを Gemini 形式に戻して分類する。
  if (model.authType === AuthType.USE_ANTHROPIC) {
    const [{ default: Anthropic }, { AnthropicContentConverter }] =
      await Promise.all([
        import('@anthropic-ai/sdk'),
        import('../core/anthropicContentGenerator/converter.js'),
      ]);
    const hostname = new URL(model.baseUrl).hostname.toLowerCase();
    const native =
      hostname === 'api.anthropic.com' || hostname.endsWith('.anthropic.com');
    const client = new Anthropic({
      ...(native
        ? { apiKey: model.apiKey, authToken: null }
        : { apiKey: null, authToken: model.apiKey }),
      baseURL: model.baseUrl,
      maxRetries: 0,
      timeout,
      defaultHeaders: native
        ? { 'User-Agent': 'QwenCode/side-query/1' }
        : {
            'User-Agent': 'claude-cli/unknown (external, cli)',
            'x-app': 'cli',
          },
    });
    const converter = new AnthropicContentConverter(model.model, 'auto', false);
    const converted = converter.convertLlmRequestToAnthropic(request, {
      stripAssistantThinking: true,
    });
    const stream = client.messages.stream(
      {
        model: model.model,
        ...converted,
        max_tokens: maxTokens ?? 4096,
        temperature: sampling?.temperature,
        top_p: sampling?.top_p,
        top_k: sampling?.top_k,
      },
      { signal, maxRetries: 0 },
    );
    let text = '';
    for await (const event of stream) {
      if (
        event.type === 'content_block_start' &&
        event.content_block.type === 'text'
      ) {
        text += event.content_block.text;
        if (text) progress(text);
      }
      if (
        event.type === 'content_block_delta' &&
        event.delta.type === 'text_delta'
      ) {
        text += event.delta.text;
        progress(text);
      }
    }
    const response = await stream.finalMessage();
    return classifyManagedSideQueryResponse(
      converter.convertAnthropicResponseToLlm(response),
    );
  }
  // 【補足】ここから OpenAI 系。Responses API の場合は baseUrl を正規化して /v1 を付ける。
  const { default: OpenAI } = await import('openai');
  const client = new OpenAI({
    apiKey: model.apiKey,
    baseURL:
      model.authType === AuthType.USE_OPENAI_RESPONSES
        ? `${normalizeOpenAiWireBaseUrl(model.baseUrl)}/v1`
        : model.baseUrl,
    organization: null,
    project: null,
    maxRetries: 0,
    timeout,
  });
  if (model.authType === AuthType.USE_OPENAI_RESPONSES) {
    const {
      convertGeminiContentsToResponsesInput,
      convertResponsesEventToGemini,
      ResponsesStreamState,
    } = await import(
      '../core/openaiResponsesContentGenerator/responses-converter.js'
    );
    const converted = convertGeminiContentsToResponsesInput(request);
    const stream = await client.responses.create(
      {
        model: model.model,
        instructions: converted.instructions,
        input:
          converted.input as unknown as import('openai/resources/responses/responses.js').ResponseInput,
        max_output_tokens: maxTokens,
        temperature: sampling?.temperature,
        top_p: sampling?.top_p,
        store: false,
        stream: true,
      },
      { signal, maxRetries: 0 },
    );
    // 【補足】Responses API の SSE イベントを Gemini 形式の応答に変換する非同期ジェネレーター
    // （`async function*` と `yield`。Java の Iterator を非同期にしたもの）。
    // 拒否（refusal）イベントや拒否パートを含む完了は SAFETY 扱い（→ 'filtered'）にし、
    // 出力上限・コンテンツフィルタ以外の理由で incomplete になった場合は finishReason を
    // 未指定に落として 'unknown_completion' に分類されるようにする。
    const state = new ResponsesStreamState();
    async function* convertedStream() {
      for await (const event of stream) {
        let response = convertResponsesEventToGemini(
          {
            event:
              event.type as import('../core/openaiResponsesContentGenerator/types.js').ResponsesSSEEvent['event'],
            data: event as unknown as Record<string, unknown>,
          },
          model.model,
          state,
        );
        const terminal =
          event.type === 'response.completed' ||
          event.type === 'response.incomplete';
        const refused =
          event.type.startsWith('response.refusal.') ||
          (terminal &&
            event.response.output?.some(
              (item) =>
                item.type === 'message' &&
                item.content.some((part) => part.type === 'refusal'),
            ));
        if (refused) {
          response ??= new GenerateContentResponse();
          response.candidates ??= [{}];
          response.candidates[0]!.finishReason = FinishReason.SAFETY;
        } else if (
          event.type === 'response.incomplete' &&
          !['max_output_tokens', 'content_filter'].includes(
            event.response.incomplete_details?.reason ?? '',
          ) &&
          response?.candidates?.[0]
        ) {
          response.candidates[0].finishReason =
            FinishReason.FINISH_REASON_UNSPECIFIED;
        }
        if (response) yield response;
      }
    }
    return collectStream(convertedStream(), progress);
  }
  // 【補足】最後は OpenAI Chat Completions 経路。それ以外の authType はサポート外としてエラー。
  // チャンクの delta.refusal（拒否文）は本文に追加した上で SAFETY として扱う。
  if (model.authType !== AuthType.USE_OPENAI)
    throw new ManagedSideQueryError('model_config_unavailable');
  const { convertLlmRequestToOpenAI, convertOpenAIChunkToLlm } = await import(
    '../core/openaiContentGenerator/converter.js'
  );
  const { StreamingToolCallParser } = await import(
    '../core/openaiContentGenerator/streamingToolCallParser.js'
  );
  const context = {
    model: model.model,
    modalities: {},
    startTime: Date.now(),
    maxOutputTokens: maxTokens,
    toolCallParser: new StreamingToolCallParser(),
  };
  const stream = await client.chat.completions.create(
    {
      model: model.model,
      messages: convertLlmRequestToOpenAI(request, context),
      max_tokens: maxTokens,
      temperature: sampling?.temperature,
      top_p: sampling?.top_p,
      ...(sampling?.top_k !== undefined ? { top_k: sampling.top_k } : {}),
      presence_penalty: sampling?.presence_penalty,
      frequency_penalty: sampling?.frequency_penalty,
      seed:
        typeof sampling?.['seed'] === 'number' ? sampling['seed'] : undefined,
      stream: true,
      stream_options: { include_usage: true },
    },
    { signal, maxRetries: 0 },
  );
  async function* convertedStream() {
    for await (const chunk of stream) {
      const response = convertOpenAIChunkToLlm(chunk, context);
      const refusal = chunk.choices?.[0]?.delta?.refusal;
      if (typeof refusal === 'string') {
        response.candidates ??= [{}];
        const candidate = response.candidates[0]!;
        candidate.content ??= { role: 'model', parts: [] };
        candidate.content.parts ??= [];
        candidate.content.parts.push({ text: refusal });
        candidate.finishReason = FinishReason.SAFETY;
      }
      yield response;
    }
  }
  return collectStream(convertedStream(), progress);
}
