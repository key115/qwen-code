/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ContentGenerator,
  ContentGeneratorConfig,
} from '../contentGenerator.js';
import type { Config } from '../../config/config.js';
import type {
  EmbedContentParameters,
  EmbedContentResponse,
  GenerateContentParameters,
  GenerateContentResponse,
} from '@google/genai';
import type OpenAI from 'openai';
import {
  ResponsesPipeline,
  normalizeOpenAiWireBaseUrl,
} from './responses-pipeline.js';
import { buildSessionAwareFetch } from '../outbound-session-id.js';
import {
  buildRuntimeFetchOptions,
  redactProxyError,
} from '../../utils/runtimeFetchOptions.js';
import { extractTextFromContents } from '../../utils/extract-text-from-contents.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import {
  DEFAULT_MAX_RETRIES,
  resolveRequestTimeout,
} from '../openaiContentGenerator/constants.js';

const debugLogger = createDebugLogger('RESPONSES');

// 【補足】このファイルの役割: OpenAI Responses API（/v1/responses）を使う ContentGenerator の実装と、
// そのファクトリ関数。認証種別が USE_OPENAI_RESPONSES のとき、core/contentGenerator.ts から
// 動的 import で createOpenAIResponsesContentGenerator() が呼ばれる。
// 生成（generateContent / generateContentStream）は ResponsesPipeline（responses-pipeline.ts）に委譲し、
// 埋め込み（embedContent）だけは OpenAI SDK の embeddings API を直接使う。
// 【補足】ContentGenerator は Gemini（@google/genai）形式のリクエスト/レスポンスを共通インターフェースとする
// 抽象で、各プロバイダー実装が自分のワイヤー形式に変換する（Java のインターフェース実装に相当）。
export class OpenAIResponsesContentGenerator implements ContentGenerator {
  private readonly pipeline: ResponsesPipeline;
  private readonly contentGeneratorConfig: ContentGeneratorConfig;
  private readonly cliConfig: Config;
  private openaiClient: OpenAI | null = null;

  constructor(
    contentGeneratorConfig: ContentGeneratorConfig,
    cliConfig: Config,
  ) {
    this.contentGeneratorConfig = contentGeneratorConfig;
    this.cliConfig = cliConfig;
    this.pipeline = new ResponsesPipeline(contentGeneratorConfig, cliConfig);
  }

  // 【補足】埋め込み用の OpenAI SDK クライアントを遅延生成してキャッシュする。
  // `await import('openai')` は動的 import で、埋め込みを使わない場合は SDK の読み込みコストを払わない。
  // API キーは設定値 → 環境変数（apiKeyEnvKey で指定された名前）の順で解決する。
  private async getOpenAIClient(): Promise<OpenAI> {
    if (this.openaiClient) return this.openaiClient;
    const OpenAISDK = (await import('openai')).default;
    const apiKey =
      this.contentGeneratorConfig.apiKey ??
      (this.contentGeneratorConfig.apiKeyEnvKey
        ? process.env[this.contentGeneratorConfig.apiKeyEnvKey]
        : undefined);
    const runtimeOptions = buildRuntimeFetchOptions(
      'openai',
      this.cliConfig.getProxy(),
    );
    // This generator's own baseUrl convention is /v1-less (the streaming
    // pipeline strips any trailing /v1 and appends /v1/responses itself),
    // but the OpenAI SDK does not append /v1 to a custom baseURL on its
    // own -- only to its own built-in default. Normalize the same way the
    // streaming pipeline does so a bare-origin baseUrl still resolves to
    // .../v1/embeddings instead of .../embeddings (404).
    //
    // 日本語
    // このジェネレーター自身の baseUrl の規約は /v1 なし（ストリーミングパイプラインは末尾の /v1 を
    // 取り除いてから自分で /v1/responses を付ける）。しかし OpenAI SDK は、カスタム baseURL に対しては
    // 自分で /v1 を付けない（付けるのは SDK 組み込みのデフォルトに対してだけ）。ストリーミング
    // パイプラインと同じ方法で正規化し、オリジンだけの baseUrl でも .../embeddings（404）ではなく
    // .../v1/embeddings に解決されるようにする。
    const baseURL = this.contentGeneratorConfig.baseUrl
      ? `${normalizeOpenAiWireBaseUrl(this.contentGeneratorConfig.baseUrl)}/v1`
      : undefined;
    this.openaiClient = new OpenAISDK({
      apiKey,
      baseURL,
      timeout: resolveRequestTimeout(this.contentGeneratorConfig.timeout),
      maxRetries: this.contentGeneratorConfig.maxRetries ?? DEFAULT_MAX_RETRIES,
      // Mirror the streaming pipeline (responses-pipeline.ts), which
      // applies customHeaders to every request -- without this, headers
      // configured for the streaming path (e.g. a proxy auth header)
      // silently don't reach embedContent's requests.
      // ストリーミングパイプライン（responses-pipeline.ts）は全リクエストに customHeaders を付けるので、
      // それに合わせる。これが無いと、ストリーミング経路向けに設定したヘッダー（例: プロキシ認証
      // ヘッダー）が embedContent のリクエストには黙って届かなくなる。
      ...(this.contentGeneratorConfig.customHeaders
        ? { defaultHeaders: this.contentGeneratorConfig.customHeaders }
        : {}),
      ...(runtimeOptions || {}),
      // defaultHeaders above is baked in once, so a `${session_id}` in it
      // could only reach the wire literally. The wrapper resolves it per
      // request (and drops it when the consent gate is off), matching what the
      // Chat wire installs on its own client -- issue #11936.
      // 上の defaultHeaders は一度だけ焼き込まれるので、そこに含まれる `${session_id}` はそのままの
      // 文字列として送られてしまう。このラッパーはリクエストごとにそれを解決し（同意ゲートがオフなら
      // 削除し）、Chat 側のワイヤーが自分のクライアントに組み込むものと揃える — issue #11936。
      // 【補足】buildSessionAwareFetch は core/outbound-session-id.ts で定義。プロキシ設定由来の fetch を包む。
      fetch: buildSessionAwareFetch(
        runtimeOptions?.fetch,
        this.cliConfig,
        this.contentGeneratorConfig.customHeaders,
      ),
    });
    return this.openaiClient;
  }

  // 【補足】非ストリーミング生成。中断シグナル（AbortSignal）はリクエスト設定から取り出してパイプラインへ渡す。
  // `?? undefined` は null を undefined に揃えるため。
  async generateContent(
    request: GenerateContentParameters,
    userPromptId: string,
  ): Promise<GenerateContentResponse> {
    return this.pipeline.execute(
      request,
      userPromptId,
      request.config?.abortSignal ?? undefined,
    );
  }

  async generateContentStream(
    request: GenerateContentParameters,
    userPromptId: string,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    // 【補足】ストリーミング生成。connectStream は接続（レスポンス受信開始）まで待ってから
    // AsyncGenerator（for await で順に取り出せる非同期イテレーター）を返す。接続時の HTTP エラーが
    // 返り値の Promise から投げられるので、呼び出し側のリトライ（retryWithBackoff）で再試行できる。
    const signal = request.config?.abortSignal ?? undefined;
    return this.pipeline.connectStream(request, userPromptId, signal);
  }

  async embedContent(
    request: EmbedContentParameters,
  ): Promise<EmbedContentResponse> {
    const text = extractTextFromContents(request.contents);

    // 【補足】モデル名に 'embed' を含めばそれを埋め込みモデルとして使い、そうでなければ
    // text-embedding-ada-002 を使う。エラー時はプロキシ認証情報などを伏せ字にして（redactProxyError）から投げ直す。
    const client = await this.getOpenAIClient();
    try {
      const embedding = await client.embeddings.create({
        model: this.contentGeneratorConfig.model.includes('embed')
          ? this.contentGeneratorConfig.model
          : 'text-embedding-ada-002',
        input: text,
      });
      const first = embedding.data[0];
      if (!first) {
        throw new Error('Embedding API returned empty data array');
      }
      return {
        embeddings: [{ values: first.embedding }],
      };
    } catch (error) {
      const redactedError = redactProxyError(error);
      debugLogger.error('Embedding error:', redactedError);
      throw new Error(
        `Embedding error: ${redactedError instanceof Error ? redactedError.message : String(redactedError)}`,
      );
    }
  }
}

export function createOpenAIResponsesContentGenerator(
  contentGeneratorConfig: ContentGeneratorConfig,
  cliConfig: Config,
): ContentGenerator {
  return new OpenAIResponsesContentGenerator(contentGeneratorConfig, cliConfig);
}
