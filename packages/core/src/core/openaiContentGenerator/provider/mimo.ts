/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type OpenAI from 'openai';
import type { Config } from '../../../config/config.js';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import { DefaultOpenAICompatibleProvider } from './default.js';
import type { OpenAIRequestContextOverrides } from './types.js';
import { ensureReasoningContentOnAssistantMessage } from './utils.js';

// 【補足】このファイルの役割: Xiaomi MiMo の OpenAI 互換 API 向けプロバイダー。
// 1) 過去のアシスタントメッセージすべてに `reasoning_content`（無ければ空文字）を付与する
//    （思考モード API が全ターンでの再送を要求するため。utils.ts の ensureReasoningContentOnAssistantMessage）。
// 2) ツール結果中のメディアを別メッセージに分割する（splitToolMedia の既定値を true にする）。
// ../index.ts の determineProvider() で isMiMoProvider() が true のときに選ばれる。

// 【補足】判定順: (1) baseUrl のホスト名が xiaomimimo.com 系なら true、
// (2) そうでなければモデル名が 'mimo-' で始まるかで判定する。
export function isMiMoProvider(
  contentGeneratorConfig: ContentGeneratorConfig,
): boolean {
  const baseUrl = contentGeneratorConfig.baseUrl ?? '';
  if (baseUrl) {
    try {
      const hostname = new URL(baseUrl).hostname.toLowerCase();
      if (
        hostname === 'xiaomimimo.com' ||
        hostname.endsWith('.xiaomimimo.com')
      ) {
        return true;
      }
    } catch {
      // Non-MiMo URLs fall through to model-name detection.
      // MiMo 以外の URL（解析できない URL を含む）はモデル名による判定に進む。
    }
  }

  const model = contentGeneratorConfig.model ?? '';
  return model.toLowerCase().startsWith('mimo-');
}

export class MiMoOpenAICompatibleProvider extends DefaultOpenAICompatibleProvider {
  constructor(
    contentGeneratorConfig: ContentGeneratorConfig,
    cliConfig: Config,
  ) {
    super(contentGeneratorConfig, cliConfig);
  }

  static isMiMoProvider = isMiMoProvider;

  // 【補足】次のどちらかなら親クラスの結果をそのまま返す:
  // - モデルに推論能力プロファイルが設定されていて、かつ baseUrl が MiMo 公式ホストではない
  //   （`model: ''` で上書きしてホスト名だけで判定している）。つまりモデル名だけで MiMo と判定された
  //   ゲートウェイ経由の場合は、プロファイル側の扱いに任せる【推測】。
  // - メッセージが空（`?.length` はオプショナルチェーン。messages が undefined なら undefined → falsy）。
  // それ以外では全アシスタントメッセージに reasoning_content を補う。
  override buildRequest(
    request: OpenAI.Chat.ChatCompletionCreateParams,
    userPromptId: string,
  ): OpenAI.Chat.ChatCompletionCreateParams {
    const baseRequest = super.buildRequest(request, userPromptId);
    if (
      (this.getReasoningCapabilities(request.model)?.profile &&
        !isMiMoProvider({ ...this.contentGeneratorConfig, model: '' })) ||
      !baseRequest.messages?.length
    ) {
      return baseRequest;
    }

    return {
      ...baseRequest,
      messages: baseRequest.messages.map(
        ensureReasoningContentOnAssistantMessage,
      ),
    };
  }

  getRequestContextOverrides(): OpenAIRequestContextOverrides {
    // Respect explicit user configuration; default to true for MiMo compatibility.
    // ユーザーが明示的に設定していればそれを尊重し、未設定なら MiMo 互換のため true を既定にする。
    return {
      splitToolMedia: this.contentGeneratorConfig.splitToolMedia ?? true,
    };
  }
}
