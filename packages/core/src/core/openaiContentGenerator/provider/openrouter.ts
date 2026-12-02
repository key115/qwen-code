/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ContentGeneratorConfig } from '../../contentGenerator.js';

// 【補足】このファイルの役割: 接続先 baseUrl が OpenRouter（複数ベンダーのモデルを中継する
// ゲートウェイ）かどうかを判定する関数だけを提供する。OpenRouter 専用のプロバイダークラスは無く、
// リクエストは DefaultOpenAICompatibleProvider（default.ts）を通る。
// 主な呼び出し元: ../pipeline.ts（思考モード無効化時の `reasoning` パラメータ付与など）、
// default.ts、../../kimi-reasoning.ts、../../reasoning-overrides.ts。

/**
 * Hostname-only check used to decide whether a thinking-disable request
 * should carry OpenRouter's provider-level `reasoning` parameter. Mirrors
 * `isDeepSeekHostname`: hostname matching only — no model-name fallback.
 * OpenRouter's `reasoning` parameter is a gateway-level extension of the
 * chat-completions API; pushing it at strict OpenAI-compatible backends
 * (self-hosted vLLM/SGLang, official OpenAI) could trip an unknown-key
 * rejection, and those gateways have their own thinking switches anyway.
 *
 * Parses the baseUrl with `new URL(...)` and matches the hostname against
 * `openrouter.ai` (and its subdomains) exactly — a naive substring check
 * would false-positive on hostile hosts like
 * `https://openrouter.ai.evil.com/v1`. Invalid URLs are treated as
 * non-OpenRouter. The hostname shape mirrors `openRouterProvider.ownsModel`
 * in `providers/presets/openrouter.ts`.
 *
 * Exposed as a free function so consumers (the pipeline post-processing
 * hook, in particular) can run the check without a provider class —
 * OpenRouter requests flow through `DefaultOpenAICompatibleProvider`.
 *
 * 日本語
 * 思考（thinking）を無効化するリクエストに、OpenRouter のプロバイダーレベルの
 * `reasoning` パラメータを載せるべきかを決めるための、ホスト名だけによる判定。
 * `isDeepSeekHostname` と同じ方針で、ホスト名のみを見てモデル名によるフォールバックはしない。
 * OpenRouter の `reasoning` は chat-completions API に対するゲートウェイ独自の拡張であり、
 * 厳格な OpenAI 互換バックエンド（セルフホストの vLLM/SGLang、公式 OpenAI）に送ると
 * 未知キーとして拒否されうる。また、それらのゲートウェイには独自の思考切り替え手段がある。
 *
 * baseUrl を `new URL(...)` で解析し、ホスト名が `openrouter.ai`（とそのサブドメイン）に
 * 厳密一致するかを見る。単純な部分文字列チェックでは
 * `https://openrouter.ai.evil.com/v1` のような悪意あるホストを誤検知してしまう。
 * 不正な URL は OpenRouter ではないとみなす。ホスト名の判定方法は
 * `providers/presets/openrouter.ts` の `openRouterProvider.ownsModel` と揃えている。
 *
 * プロバイダークラスを使わずに判定できるよう、独立した関数として公開している
 * （特にパイプラインの後処理フックから利用する）。OpenRouter へのリクエストは
 * `DefaultOpenAICompatibleProvider` を通る。
 *
 * 【補足】`.replace(/\.$/, '')` は末尾ドット付きの完全修飾ドメイン名（例: `openrouter.ai.`）を
 * 正規化するため。`?? ''` は baseUrl が null/undefined のときだけ空文字にする Null 合体演算子。
 */
// 【補足】`Pick<T, 'baseUrl'>` は T から baseUrl だけを抜き出した型。必要最小限の形だけ要求するので、
// ContentGeneratorConfig 全体でなくても baseUrl を持つ任意のオブジェクトを渡せる（構造的型付け）。
export function isOpenRouterHostname(
  contentGeneratorConfig: Pick<ContentGeneratorConfig, 'baseUrl'>,
): boolean {
  const baseUrl = contentGeneratorConfig.baseUrl ?? '';
  if (!baseUrl) return false;
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase().replace(/\.$/, '');
    return hostname === 'openrouter.ai' || hostname.endsWith('.openrouter.ai');
  } catch {
    return false;
  }
}
