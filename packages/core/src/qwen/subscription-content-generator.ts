/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import OpenAI from 'openai';
import type { Config } from '../config/config.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
} from '../core/contentGenerator.js';
import { OpenAIContentGenerator } from '../core/openaiContentGenerator/openaiContentGenerator.js';
import { DefaultOpenAICompatibleProvider } from '../core/openaiContentGenerator/provider/default.js';
import {
  DEFAULT_MAX_RETRIES,
  resolveRequestTimeout,
} from '../core/openaiContentGenerator/constants.js';
import { buildSessionAwareFetch } from '../core/outbound-session-id.js';
import { retryContext } from '../utils/retryContext.js';
import { buildRuntimeFetchOptions } from '../utils/runtimeFetchOptions.js';
import {
  QWEN_SUBSCRIPTION_BASE_URL,
  QWEN_SUBSCRIPTION_TOKEN_PLACEHOLDER,
} from './oauth-config.js';
import { QwenSubscriptionSession } from './subscription-session.js';
import {
  SubscriptionOAuthError,
  subscriptionError,
} from './subscription-oauth-client.js';
import {
  logSubscriptionGatewayResponse,
  subscriptionErrorMessage,
} from './subscription-errors.js';

// 【補足】このファイルの役割: 認証種別 QWEN_SUBSCRIPTION（qwen.ai の有料サブスクリプション）用の ContentGenerator を作る。
// 汎用の OpenAIContentGenerator をそのまま使い、内部の OpenAI SDK クライアントの fetch だけを差し替えて
// リクエストごとにサブスクリプションのアクセストークンを付与する。
// 生成元: packages/core/src/core/contentGenerator.ts の createContentGenerator()（AuthType.QWEN_SUBSCRIPTION の分岐、動的 import）。
// トークン管理は ./subscription-session.ts の QwenSubscriptionSession、エラー整形は ./subscription-errors.ts。

// 【補足】OpenAI 互換プロバイダーを継承し、SDK クライアント生成（buildClient）だけを上書きする。
class SubscriptionProvider extends DefaultOpenAICompatibleProvider {
  // 【補足】カスタム fetch を持つ OpenAI SDK クライアントを生成する。カスタム fetch の処理:
  //   1. 宛先 URL が `<BASE_URL>/chat/completions` 以外なら拒否する（トークンを想定外のエンドポイントへ送らないため）。
  //   2. QwenSubscriptionSession.getAccessToken() で有効なトークンを取得（期限が近ければ内部で更新される）。
  //      取得失敗時はユーザー向けメッセージ付きの SubscriptionOAuthError に変換して投げる。
  //   3. Authorization: Bearer <token> を付けて送信。redirect: 'error' でリダイレクトを禁止（トークン漏えい防止）。
  //   4. 401 の場合のみ、レスポンス本文を cancel（ソケット解放）し、拒否されたトークンを渡して強制更新させ、1 回だけ再送する。
  //      retryContext の singleAttempt が立っている場合は再送しない。
  // apiKey にはダミー値（QWEN_SUBSCRIPTION_TOKEN_PLACEHOLDER）を入れ、実トークンは fetch 内でだけ扱う。
  // isolatedRoute の時は organization / project を null にして、環境変数 OPENAI_ORG_ID 等が SDK に混入しないようにする【推測】。
  override buildClient(): OpenAI {
    const runtimeOptions = buildRuntimeFetchOptions(
      'openai',
      this.cliConfig.getProxy(),
    );
    const baseFetch = buildSessionAwareFetch(
      runtimeOptions?.fetch,
      this.cliConfig,
      this.contentGeneratorConfig.customHeaders,
    );
    const session = new QwenSubscriptionSession();
    return new OpenAI({
      apiKey: QWEN_SUBSCRIPTION_TOKEN_PLACEHOLDER,
      baseURL: QWEN_SUBSCRIPTION_BASE_URL,
      ...(this.contentGeneratorConfig.isolatedRoute && {
        organization: null,
        project: null,
      }),
      timeout: resolveRequestTimeout(this.contentGeneratorConfig.timeout),
      maxRetries: this.contentGeneratorConfig.maxRetries ?? DEFAULT_MAX_RETRIES,
      defaultHeaders: this.buildHeaders(),
      ...(runtimeOptions || {}),
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.href !== `${QWEN_SUBSCRIPTION_BASE_URL}/chat/completions`) {
          throw new Error('Unsupported Qwen Subscription inference request.');
        }
        const signal = init?.signal ?? undefined;
        const getToken = async (rejectedToken?: string) => {
          try {
            return await session.getAccessToken(signal, rejectedToken);
          } catch (error) {
            signal?.throwIfAborted();
            const failure = subscriptionError(error, 'credentials');
            throw new SubscriptionOAuthError(
              failure.code,
              failure.status,
              subscriptionErrorMessage(failure),
              failure.retryAfterMs,
              failure.stage,
            );
          }
        };
        const token = await getToken();
        const send = async (accessToken: string) => {
          const headers = new Headers(init?.headers);
          headers.set('Authorization', `Bearer ${accessToken}`);
          const response = await baseFetch(input, {
            ...init,
            headers,
            redirect: 'error',
          });
          logSubscriptionGatewayResponse(response);
          return response;
        };
        const response = await send(token);
        if (response.status !== 401 || retryContext.getStore()?.singleAttempt) {
          return response;
        }
        await response.body?.cancel();
        const refreshed = await getToken(token);
        return send(refreshed);
      },
    });
  }
}

// 【補足】サブスクリプション用 ContentGenerator のファクトリ関数。
// baseUrl が指定されていて公式ゲートウェイ以外なら拒否する（任意のゲートウェイにトークンを送らないため）。
// apiKey / baseUrl を固定値で上書きした設定で OpenAIContentGenerator を組み立てる。
export function createSubscriptionContentGenerator(
  config: ContentGeneratorConfig,
  cliConfig: Config,
): ContentGenerator {
  if (
    config.baseUrl !== undefined &&
    config.baseUrl !== QWEN_SUBSCRIPTION_BASE_URL
  ) {
    throw new Error('Unsupported Qwen Subscription gateway.');
  }
  const resolved = {
    ...config,
    apiKey: QWEN_SUBSCRIPTION_TOKEN_PLACEHOLDER,
    baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
  };
  return new OpenAIContentGenerator(
    resolved,
    cliConfig,
    new SubscriptionProvider(resolved, cliConfig),
  );
}
