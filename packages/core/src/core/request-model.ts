/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ContentGeneratorConfig } from './contentGenerator.js';
import { AuthType } from '../utils/auth-type.js';
import { retryContext } from '../utils/retryContext.js';

// 【補足】このファイルの役割: 「実際に API へ送るモデル名」と「システムプロンプト選択に使うモデル名」を決める。
// ユーザーは settings の samplingParams / extra_body に `model` を書いて、送信時のモデル名を上書きできる
// （例: 表示上は qwen3-coder だが、実際には別名のエンドポイントへ送る）。その上書きを考慮した名前を返す。
// 主な呼び出し元:
//   - getRequestModel(): openaiContentGenerator/pipeline.ts、reasoning-overrides.ts、deepseek-reasoning.ts、
//     packages/core/src/config/config.ts、packages/cli/src/acp-integration/*
//   - getSystemPromptModel(): packages/core/src/core/client.ts、llm-chat.ts（モデル別のプロンプト選択）
// retryContext（AsyncLocalStorage）の singleAttempt が true のとき（Mod の補完リクエストなど、呼び出し側の
// リクエスト項目をそのまま使うべき場面）は上書きを適用しない。

// 【補足】システムプロンプトの選択に使うモデル名を返す。
// - Anthropic / OpenAI Responses 認証: 設定上のモデル名（上書きは無視）
// - Qwen サブスクリプション認証: extra_body.model の上書きのみを考慮（singleAttempt 時を除く）
// - それ以外: getRequestModel() と同じ（実際に送るモデル名）
// `model = generation.model ?? ''` はデフォルト引数。`Partial<T>` は T の全プロパティを省略可能にした型。
export function getSystemPromptModel(
  generation: Partial<ContentGeneratorConfig>,
  model = generation.model ?? '',
): string {
  if (
    generation.authType === AuthType.USE_ANTHROPIC ||
    generation.authType === AuthType.USE_OPENAI_RESPONSES
  ) {
    return generation.model ?? model;
  }
  if (generation.authType === AuthType.QWEN_SUBSCRIPTION) {
    const override = generation.extra_body?.['model'];
    return !retryContext.getStore()?.singleAttempt &&
      typeof override === 'string'
      ? override
      : model;
  }
  return getRequestModel(generation, model);
}

// 【補足】実際にリクエストへ載せるモデル名を返す。
// 上書きを適用するのは OpenAI 互換（USE_OPENAI）と Qwen OAuth 認証（authType 未設定も含む）のみで、
// samplingParams と extra_body をマージ（extra_body が優先）した中の `model` が文字列ならそれを使う。
// singleAttempt 中や他の認証方式では引数の model をそのまま返す。
export function getRequestModel(
  generation: Partial<ContentGeneratorConfig>,
  model = generation.model ?? '',
): string {
  if (
    retryContext.getStore()?.singleAttempt ||
    (generation.authType !== undefined &&
      generation.authType !== AuthType.USE_OPENAI &&
      generation.authType !== AuthType.QWEN_OAUTH)
  )
    return model;
  const override = {
    ...generation.samplingParams,
    ...generation.extra_body,
  }['model'];
  return typeof override === 'string' ? override : model;
}
