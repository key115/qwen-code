/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Google GenAI SDK（Gemini API / Vertex AI）を使う ContentGenerator の
// ファクトリー関数 createLlmContentGenerator() と、関連シンボルの再エクスポートを提供するエントリポイント。
// core/contentGenerator.ts の createContentGenerator() が、認証方式が Gemini / Vertex AI のときに呼ぶ。
// ここで User-Agent などの HTTP ヘッダー、Vertex を使うかどうか、baseUrl を決めて SDK 設定を組み立てる。

import {
  LlmContentGenerator,
  normalizeGeminiBaseUrl,
} from './llm-content-generator.js';
import { AuthType } from '../contentGenerator.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
} from '../contentGenerator.js';
import type { Config } from '../../config/config.js';
import { InstallationManager } from '../../config/installationManager.js';

export {
  LlmContentGenerator,
  normalizeGeminiBaseUrl,
} from './llm-content-generator.js';

/**
 * Create the Google GenAI-backed LLM content generator.
 *
 * 日本語
 * Google GenAI SDK をバックエンドとする LLM コンテンツジェネレーターを生成する。
 *
 * 【補足】処理の流れ:
 *   1. User-Agent を決める（設定値優先、無ければ `QwenCode/<版> (<OS>; <CPU>)`）。
 *   2. 利用統計が有効なら、インストール ID を `x-gemini-api-privileged-user-id` ヘッダーに載せる。
 *   3. Vertex AI を使うか（vertexai）を決め、baseUrl があれば正規化して httpOptions に入れる。
 *   4. 空文字の API キーは undefined として扱い（SDK に環境変数等から解決させる意図と【推測】）、
 *      LlmContentGenerator を生成して返す。
 */
export function createLlmContentGenerator(
  config: ContentGeneratorConfig,
  gcConfig: Config,
): ContentGenerator {
  const version = process.env['CLI_VERSION'] || process.version;
  const userAgent =
    config.userAgent ||
    `QwenCode/${version} (${process.platform}; ${process.arch})`;
  const baseHeaders: Record<string, string> = {
    'User-Agent': userAgent,
  };

  let headers: Record<string, string> = { ...baseHeaders };
  if (gcConfig?.getUsageStatisticsEnabled()) {
    const installationManager = new InstallationManager();
    const installationId = installationManager.getInstallationId();
    headers = {
      ...headers,
      'x-gemini-api-privileged-user-id': `${installationId}`,
    };
  }
  const useVertex = config.authType === AuthType.USE_VERTEX_AI;
  // Ambient SDK settings and the parent's mode cannot select the protocol
  // of an isolated route. Other callers keep their existing overrides.
  // 環境由来の SDK 設定や親の動作モードが、分離されたルート（isolated route）のプロトコルを選んではならない。
  // それ以外の呼び出し元は既存の上書き設定を維持する。
  // 【補足】isolatedRoute（baseLlmClient.ts の resolveForModel() などで、メインとは別のプロバイダー設定を使う
  // 独立したモデル経路。contentGenerator.ts の ContentGeneratorConfig を参照）では authType だけで
  // Vertex かどうかを決める。そうでなければ config.vertexai を優先し、未指定なら authType から推定する
  // （Vertex でなければ undefined にして SDK の既定判断に任せる）。
  const vertexai = config.isolatedRoute
    ? useVertex
    : (config.vertexai ?? (useVertex || undefined));
  const httpOptions = config.baseUrl
    ? {
        headers,
        baseUrl: normalizeGeminiBaseUrl(config.baseUrl, Boolean(vertexai)),
      }
    : { headers };

  const llmContentGenerator = new LlmContentGenerator(
    {
      apiKey: config.apiKey === '' ? undefined : config.apiKey,
      vertexai,
      httpOptions,
    },
    config,
    gcConfig,
  );

  return llmContentGenerator;
}
