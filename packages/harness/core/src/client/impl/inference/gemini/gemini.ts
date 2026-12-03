/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Google Gemini REST API（POST {baseUrl}/models/{model}:streamGenerateContent?alt=sse）
// のストリーミング呼び出し実装。他プロトコルと違い、@google/genai SDK のパラメーター形状を
// REST の JSON 形状へ組み替える処理がある（下記コメント参照）。
// 呼び出し元: packages/harness/core/src/provider/transport/impl/geminiTransport.ts。
import type {
  GenerateContentParameters,
  GenerateContentResponse,
} from '@google/genai';
import type { Pipeline } from '../../../pipeline/pipeline.js';
import type { CustomInferenceGeminiApi } from '../../../api/inference/gemini/gemini.js';
import type { CustomInferenceStreamOptions } from '../../../api/inference/customInferenceStreamOptions.js';
import { streamInferenceSse } from '../inferenceSse.js';

export class CustomInferenceGeminiApiImpl implements CustomInferenceGeminiApi {
  constructor(protected readonly pipeline: Pipeline) {}

  stream(
    input: GenerateContentParameters,
    options: CustomInferenceStreamOptions = {},
  ): AsyncIterable<GenerateContentResponse> {
    const { model, contents, config } = input;
    // REST splits the SDK config: tools/systemInstruction/toolConfig are
    // top-level, the generation knobs (temperature, maxOutputTokens,
    // thinkingConfig, …) live under generationConfig.
    //
    // 日本語
    // REST API は SDK の config を分割して受け取る: tools / systemInstruction / toolConfig は
    // 最上位に置き、生成パラメーター（temperature, maxOutputTokens, thinkingConfig など）は
    // generationConfig の下に入れる。
    // 【補足】分割代入（destructuring）と残余（rest）構文 `...generationConfig` で、列挙したキー以外を
    // まとめて generationConfig に集めている。httpOptions / abortSignal は SDK ローカルの設定で
    // 送信してはいけないため `_` 付きの変数に受けて捨てている（未使用変数の lint を避ける慣習）。
    const {
      httpOptions: _httpOptions,
      abortSignal: _abortSignal,
      tools,
      toolConfig,
      systemInstruction,
      ...generationConfig
    } = config ?? {};
    const body: Record<string, unknown> = { contents };
    if (tools) body['tools'] = tools;
    if (toolConfig) body['toolConfig'] = toolConfig;
    if (systemInstruction) body['systemInstruction'] = systemInstruction;
    if (Object.keys(generationConfig).length > 0) {
      body['generationConfig'] = generationConfig;
    }
    // 【補足】`?alt=sse` を付けると Gemini は SSE 形式でチャンクを返す。モデル名は URL パスに入るため
    // encodeURIComponent でエスケープする。
    return streamInferenceSse<GenerateContentResponse>(this.pipeline, {
      operation: 'inference.gemini.stream',
      path: `/models/${encodeURIComponent(stripModelsPrefix(model))}:streamGenerateContent?alt=sse`,
      body,
      signal: options.signal,
    });
  }
}

// 【補足】SDK では "models/gemini-..." 形式も許されるが、パスには既に "/models/" があるため接頭辞を除く。
function stripModelsPrefix(model: string): string {
  return model.startsWith('models/') ? model.slice('models/'.length) : model;
}
