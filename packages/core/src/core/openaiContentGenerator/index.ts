/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI 互換 Chat Completions 系コンテンツ生成器の入口（バレルファイル）。
// - createOpenAIContentGenerator(): 設定からプロバイダーを判定し OpenAIContentGenerator を生成する
//   （../contentGenerator.ts の createContentGenerator() から動的 import で呼ばれる）。
// - determineProvider(): baseUrl やモデル名などから DashScope / DeepSeek / Z.ai などの
//   プロバイダー固有実装（./provider/ 配下）を選ぶ。どれにも該当しなければ Default。
// - パイプライン、変換器（converter）、エラーハンドラ、型などを再エクスポートする。

import type {
  ContentGenerator,
  ContentGeneratorConfig,
} from '../contentGenerator.js';
import type { Config } from '../../config/config.js';
import { OpenAIContentGenerator } from './openaiContentGenerator.js';
import {
  DashScopeOpenAICompatibleProvider,
  DeepSeekOpenAICompatibleProvider,
  ZaiOpenAICompatibleProvider,
  ModelScopeOpenAICompatibleProvider,
  MiMoOpenAICompatibleProvider,
  MiniMaxOpenAICompatibleProvider,
  MistralOpenAICompatibleProvider,
  CerebrasOpenAICompatibleProvider,
  FireworksOpenAICompatibleProvider,
  type OpenAICompatibleProvider,
  DefaultOpenAICompatibleProvider,
} from './provider/index.js';

export { OpenAIContentGenerator } from './openaiContentGenerator.js';
export { ContentGenerationPipeline } from './pipeline.js';
export type { ErrorHandler, PipelineConfig, RequestContext } from './types.js';

export {
  type OpenAICompatibleProvider,
  DashScopeOpenAICompatibleProvider,
  DeepSeekOpenAICompatibleProvider,
  MiMoOpenAICompatibleProvider,
  MiniMaxOpenAICompatibleProvider,
  MistralOpenAICompatibleProvider,
  CerebrasOpenAICompatibleProvider,
  FireworksOpenAICompatibleProvider,
} from './provider/index.js';

export { OpenAIContentConverter } from './converter.js';

/**
 * Create an OpenAI-compatible content generator with the appropriate provider
 * （適切なプロバイダーを使う OpenAI 互換コンテンツ生成器を作成する）
 * 【補足】contentGeneratorConfig はモデル単位の接続設定（baseUrl, apiKey, model など）、
 * cliConfig は CLI 全体の設定（Config）。戻り値は ContentGenerator インターフェースとして扱われ、
 * 呼び出し側（GeminiClient など）は裏のプロバイダーを意識しない。
 */
export function createOpenAIContentGenerator(
  contentGeneratorConfig: ContentGeneratorConfig,
  cliConfig: Config,
): ContentGenerator {
  const provider = determineProvider(contentGeneratorConfig, cliConfig);
  return new OpenAIContentGenerator(
    contentGeneratorConfig,
    cliConfig,
    provider,
  );
}

/**
 * Determine the appropriate provider based on configuration
 * （設定に基づいて適切なプロバイダーを決定する）
 * 【補足】各プロバイダークラスの静的メソッド isXxxProvider(config) を上から順に試し、
 * 最初に一致したものを採用する（判定順＝優先順位）。DashScope が先頭なのは
 * Qwen 公式エンドポイントを最優先で判定するため【推測】。
 * プロバイダーはリクエストヘッダーやリクエストボディ（例: 思考モードのパラメータ、
 * キャッシュ制御）をベンダーごとに調整する役割を持つ（./provider/ 配下を参照）。
 */
export function determineProvider(
  contentGeneratorConfig: ContentGeneratorConfig,
  cliConfig: Config,
): OpenAICompatibleProvider {
  // 【補足】`||` は左辺が falsy（null/undefined など）なら右辺を使う。引数が無い場合に
  // CLI 設定側の ContentGeneratorConfig へフォールバックする。
  const config =
    contentGeneratorConfig || cliConfig.getContentGeneratorConfig();

  // Check for DashScope provider
  // （DashScope プロバイダーかを確認）
  if (DashScopeOpenAICompatibleProvider.isDashScopeProvider(config)) {
    return new DashScopeOpenAICompatibleProvider(
      contentGeneratorConfig,
      cliConfig,
    );
  }

  if (DeepSeekOpenAICompatibleProvider.isDeepSeekProvider(config)) {
    return new DeepSeekOpenAICompatibleProvider(
      contentGeneratorConfig,
      cliConfig,
    );
  }

  if (ZaiOpenAICompatibleProvider.isZaiProvider(config)) {
    return new ZaiOpenAICompatibleProvider(contentGeneratorConfig, cliConfig);
  }

  if (MiMoOpenAICompatibleProvider.isMiMoProvider(config)) {
    return new MiMoOpenAICompatibleProvider(contentGeneratorConfig, cliConfig);
  }

  // Check for ModelScope provider
  // （ModelScope プロバイダーかを確認）
  if (ModelScopeOpenAICompatibleProvider.isModelScopeProvider(config)) {
    return new ModelScopeOpenAICompatibleProvider(
      contentGeneratorConfig,
      cliConfig,
    );
  }

  // Check for MiniMax provider
  // （MiniMax プロバイダーかを確認）
  if (MiniMaxOpenAICompatibleProvider.isMiniMaxProvider(config)) {
    return new MiniMaxOpenAICompatibleProvider(
      contentGeneratorConfig,
      cliConfig,
    );
  }

  // Check for Mistral provider
  // （Mistral プロバイダーかを確認）
  if (MistralOpenAICompatibleProvider.isMistralProvider(config)) {
    return new MistralOpenAICompatibleProvider(
      contentGeneratorConfig,
      cliConfig,
    );
  }

  // Check for Cerebras provider
  // （Cerebras プロバイダーかを確認）
  if (CerebrasOpenAICompatibleProvider.isCerebrasProvider(config)) {
    return new CerebrasOpenAICompatibleProvider(
      contentGeneratorConfig,
      cliConfig,
    );
  }

  // Check for Fireworks provider
  // （Fireworks プロバイダーかを確認）
  if (FireworksOpenAICompatibleProvider.isFireworksProvider(config)) {
    return new FireworksOpenAICompatibleProvider(
      contentGeneratorConfig,
      cliConfig,
    );
  }

  // Default provider for standard OpenAI-compatible APIs
  // （標準的な OpenAI 互換 API 向けの既定プロバイダー）
  return new DefaultOpenAICompatibleProvider(contentGeneratorConfig, cliConfig);
}

export { EnhancedErrorHandler } from './errorHandler.js';
