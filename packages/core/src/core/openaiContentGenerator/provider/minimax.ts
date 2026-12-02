/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type OpenAI from 'openai';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import type { OpenAIResponseParsingOptions } from '../responseParsingOptions.js';
import { DefaultOpenAICompatibleProvider } from './default.js';

// 【補足】このファイルの役割: MiniMax の OpenAI 互換 API 向けプロバイダー。
// (1) 引数なしツールに空のオブジェクトスキーマを補う、(2) `<think>…</think>` のような
// タグ形式の思考出力をレスポンス解析時に分離させる（taggedThinkingTags）、の 2 点が差分。
// ../index.ts の determineProvider() で isMiniMaxProvider() が true のときに選ばれる。

/** Well-known MiniMax API hostnames for exact matching. （完全一致で判定する既知の MiniMax API ホスト名） */
const MINIMAX_KNOWN_HOSTS = ['api.minimaxi.com', 'api.minimax.io'] as const;

/**
 * Suffix patterns for custom MiniMax OpenAI-compatible API hosts.
 * Note: suffix matching is intentionally permissive — it enables
 * tagged thinking parsing for any subdomain under minimaxi.com /
 * minimax.io. If a user configures a proxy at a minimaxi subdomain
 * that points to a non-MiniMax backend, tagged thinking parsing
 * could be incorrectly enabled. The known-host exact match above
 * covers official endpoints; the suffix fallback exists for custom
 * MiniMax deployments.
 *
 * 日本語
 * カスタムの MiniMax OpenAI 互換 API ホスト用のサフィックス（後方一致）パターン。
 * 注意: サフィックス一致は意図的に緩くしてあり、minimaxi.com / minimax.io の任意の
 * サブドメインでタグ形式の思考解析が有効になる。ユーザーが minimaxi のサブドメインに
 * MiniMax 以外のバックエンドを指すプロキシを置いた場合、タグ形式の思考解析が誤って
 * 有効になる可能性がある。公式エンドポイントは上の既知ホストの完全一致でカバーし、
 * サフィックスによるフォールバックはカスタムの MiniMax デプロイ向けに存在する。
 */
const MINIMAX_HOST_SUFFIXES = ['.minimaxi.com', '.minimax.io'] as const;

export class MiniMaxOpenAICompatibleProvider extends DefaultOpenAICompatibleProvider {
  // 【補足】既知ホストに完全一致、またはサフィックスに後方一致すれば MiniMax とみなす。
  // `as readonly string[]` は、リテラル型タプルの includes() に任意の string を渡せるようにするための型の広げ。
  static isMiniMaxProvider(config: ContentGeneratorConfig): boolean {
    if (!config.baseUrl) return false;

    try {
      const hostname = new URL(config.baseUrl).hostname.toLowerCase();
      if ((MINIMAX_KNOWN_HOSTS as readonly string[]).includes(hostname)) {
        return true;
      }
      return MINIMAX_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
    } catch {
      return false;
    }
  }

  /**
   * MiniMax rejects a function tool that carries no `parameters` at all
   * (#11834: `400 invalid params, function parameters is empty (2013)`), so
   * zero-argument tools get an empty object schema injected here.
   *
   * This deliberately reverses the converter's invariant one layer down:
   * converter.ts sets `parameters = undefined` for parameterless tools
   * (#11431), because the default-provider endpoints #10080 was written for
   * (llama.cpp, LM Studio, vLLM) reject the empty-object shape. Keep this
   * MiniMax-scoped: do not hoist it into DefaultOpenAICompatibleProvider,
   * and do not move it into the converter ahead of
   * `relaxSchemaForFunctionCalling`, which strips empty `properties` and
   * would emit the bare `{"type":"object"}` that #11410 reports as a 400.
   *
   * 日本語
   * MiniMax は `parameters` をまったく持たない function ツールを拒否する
   * （#11834: `400 invalid params, function parameters is empty (2013)`）。そのため
   * 引数なしツールにはここで空のオブジェクトスキーマを注入する。
   *
   * これは意図的に、1 つ下の層であるコンバーターの不変条件を逆転させている:
   * converter.ts は引数なしツールに `parameters = undefined` を設定する（#11431）。
   * #10080 が対象とした既定プロバイダーのエンドポイント（llama.cpp, LM Studio, vLLM）が
   * 空オブジェクト形式を拒否するためである。この処理は MiniMax 専用に留めること:
   * DefaultOpenAICompatibleProvider に引き上げてはならず、また
   * `relaxSchemaForFunctionCalling` より前にコンバーターへ移してもならない
   * （それは空の `properties` を取り除き、#11410 が 400 として報告した素の
   * `{"type":"object"}` を出力してしまう）。
   * 【補足】このメソッドは baseRequest.tools を直接書き換える（親が返した新しいオブジェクトなので共有状態には影響しない）。
   */
  override buildRequest(
    request: OpenAI.Chat.ChatCompletionCreateParams,
    userPromptId: string,
  ): OpenAI.Chat.ChatCompletionCreateParams {
    const baseRequest = super.buildRequest(request, userPromptId);
    baseRequest.tools = baseRequest.tools?.map((tool) =>
      tool.function.parameters === undefined
        ? {
            ...tool,
            function: {
              ...tool.function,
              parameters: { type: 'object', properties: {} },
            },
          }
        : tool,
    );
    return baseRequest;
  }

  // 【補足】MiniMax は思考内容を本文中のタグ（`<think>` 等）で返すため、レスポンス解析側
  // （../pipeline.ts → converter）でタグを思考パートとして切り出すよう指示する。
  override getResponseParsingOptions(): OpenAIResponseParsingOptions {
    return { taggedThinkingTags: true };
  }
}
