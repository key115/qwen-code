/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type OpenAI from 'openai';
import type { Config } from '../../../config/config.js';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import type { ReasoningEffort } from '../../reasoning-effort.js';
import { REASONING_EFFORT_TIERS } from '../../reasoning-effort.js';
import { applyDeepSeekReasoningEffort } from '../../deepseek-reasoning.js';
import { DefaultOpenAICompatibleProvider } from './default.js';
import type { GenerateContentConfig } from '@google/genai';
import { ensureReasoningContentOnAssistantMessage } from './utils.js';

// 【補足】このファイルの役割: DeepSeek（公式 API およびセルフホストの DeepSeek モデル）向けプロバイダー。
// 主な差分:
// 1) 判定を 2 段階に分ける: isDeepSeekHostname（公式ホストのみ）と isDeepSeekProvider（ホスト名 or モデル名）
// 2) 公式ホストでは `reasoning.effort` を DeepSeek 独自の `reasoning_effort` に変換する
//    （../../deepseek-reasoning.ts の applyDeepSeekReasoningEffort）
// 3) 画像入力を宣言していないモデルでは、配列形式の content を 1 本の文字列に平坦化する
// 4) 過去のアシスタントメッセージに reasoning_content を補う
// ../index.ts の determineProvider() で DashScope の次に判定される。

/**
 * Hostname-only check used to decide whether `reasoning.effort` should be
 * rewritten into DeepSeek's flat `reasoning_effort` body parameter, and
 * whether to emit `thinking: { type: 'disabled' }` when reasoning is turned
 * off. The broader `isDeepSeekProvider` falls back to model-name matching to
 * cover self-hosted deployments (sglang/vllm/ollama) — that
 * fallback is right for selecting DeepSeek-specific content handling, but
 * explicit image support still takes precedence over text-only flattening.
 * Trusting it for the body-shape rewrite would push a DeepSeek extension at
 * strict OpenAI-compat backends that may not accept it. Keep the two decisions
 * separated.
 *
 * Parses the baseUrl with `new URL(...)` and matches the hostname
 * against `api.deepseek.com` (and its subdomains) exactly — a naive
 * substring check would false-positive on hostile hosts like
 * `https://api.deepseek.com.evil.com/v1`. Invalid URLs are treated as
 * non-DeepSeek. Mirrors `isDeepSeekAnthropicHostname` on the Anthropic
 * side.
 *
 * Exposed as a free function so consumers (the pipeline post-processing
 * hook, in particular) can run the check without coupling to the
 * concrete `DeepSeekOpenAICompatibleProvider` class.
 *
 * 日本語
 * ホスト名だけで判定する関数。`reasoning.effort` を DeepSeek のフラットな
 * `reasoning_effort` ボディパラメータへ書き換えるべきか、また推論（reasoning）を
 * オフにしたときに `thinking: { type: 'disabled' }` を送るべきかの判断に使う。
 * より広い `isDeepSeekProvider` は、セルフホスト環境（sglang/vllm/ollama）もカバーするため
 * モデル名一致へフォールバックする。そのフォールバックは DeepSeek 固有のコンテンツ処理を
 * 選ぶには適切だが、画像サポートが明示されていればテキスト専用への平坦化よりそちらが優先される。
 * ボディ形状の書き換えにまでそれを信用すると、DeepSeek 拡張を受け付けない可能性のある
 * 厳格な OpenAI 互換バックエンドへ送ってしまう。2 つの判断は分けておくこと。
 *
 * baseUrl を `new URL(...)` で解析し、ホスト名が `api.deepseek.com`（とそのサブドメイン）に
 * 厳密一致するかを見る。単純な部分文字列チェックでは `https://api.deepseek.com.evil.com/v1`
 * のような悪意あるホストを誤検知する。不正な URL は DeepSeek ではないとみなす。
 * Anthropic 側の `isDeepSeekAnthropicHostname` と同じ方針。
 *
 * 具体的な `DeepSeekOpenAICompatibleProvider` クラスに依存せずに（特にパイプラインの
 * 後処理フックから）判定できるよう、独立した関数として公開している。
 */
export function isDeepSeekHostname(
  contentGeneratorConfig: ContentGeneratorConfig,
): boolean {
  const baseUrl = contentGeneratorConfig.baseUrl ?? '';
  if (!baseUrl) return false;
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    return (
      hostname === 'api.deepseek.com' || hostname.endsWith('.api.deepseek.com')
    );
  } catch {
    return false;
  }
}

/**
 * Broad detection used to select the DeepSeek provider class for content-part
 * handling: hostname OR model-name. Self-hosted deployments
 * (sglang/vllm/ollama) running DeepSeek models share the same text-only input
 * constraint unless image support is explicitly declared. For decisions that
 * depend on the wire shape DeepSeek's own API exposes (e.g.
 * `reasoning_effort`, `thinking`), use `isDeepSeekHostname` instead — see
 * https://github.com/QwenLM/qwen-code/issues/3613.
 *
 * 日本語
 * コンテンツパートの扱いのために DeepSeek プロバイダークラスを選ぶ、広めの判定:
 * ホスト名 または モデル名。DeepSeek モデルを動かすセルフホスト環境（sglang/vllm/ollama）も、
 * 画像サポートが明示されない限り同じ「テキストのみ入力」の制約を持つ。DeepSeek 自身の API が
 * 公開するワイヤ形式に依存する判断（例: `reasoning_effort`, `thinking`）には、代わりに
 * `isDeepSeekHostname` を使うこと（上記 issue 参照）。
 */
export function isDeepSeekProvider(
  contentGeneratorConfig: ContentGeneratorConfig,
): boolean {
  if (isDeepSeekHostname(contentGeneratorConfig)) return true;
  const model = contentGeneratorConfig.model ?? '';
  return model.toLowerCase().includes('deepseek');
}

export class DeepSeekOpenAICompatibleProvider extends DefaultOpenAICompatibleProvider {
  constructor(
    contentGeneratorConfig: ContentGeneratorConfig,
    cliConfig: Config,
  ) {
    super(contentGeneratorConfig, cliConfig);
  }

  /**
   * Backward-compatible static delegates for the free `isDeepSeek*`
   * helpers. New call sites should import the free functions directly to
   * avoid coupling to this class.
   *
   * 日本語
   * 独立関数 `isDeepSeek*` への後方互換用の静的な委譲。新しい呼び出し箇所では、
   * このクラスへの依存を避けるため独立関数を直接 import すること。
   */
  static isDeepSeekProvider = isDeepSeekProvider;
  static isDeepSeekHostname = isDeepSeekHostname;

  /**
   * The full ladder, including `max`, only on a verified DeepSeek host.
   * `isDeepSeekProvider` also routes here on a `deepseek` substring in the
   * model name, which says nothing about what the endpoint accepts, so the
   * capability follows the rule the module comment above already states: a
   * decision about the wire shape DeepSeek's own API exposes uses
   * `isDeepSeekHostname`. Elsewhere the generic ceiling applies.
   *
   * 日本語
   * `max` を含む推論努力度（reasoning effort）の全段階は、検証済みの DeepSeek ホストでのみ許可する。
   * `isDeepSeekProvider` はモデル名に `deepseek` を含むだけでもここへ振り分けるが、
   * それはエンドポイントが何を受け付けるかについて何も保証しない。そのため、この能力判定は
   * 上のモジュールコメントで述べたルール（DeepSeek 自身の API のワイヤ形式に関わる判断は
   * `isDeepSeekHostname` を使う）に従う。それ以外では汎用の上限が適用される。
   * 【補足】モデルに推論能力プロファイル（ユーザー設定由来【推測】）が設定されている場合も
   * 親クラスの判定（super.supportedReasoningEffortsFor）に任せる。
   */
  protected override supportedReasoningEffortsFor(
    model: string | undefined,
  ): readonly ReasoningEffort[] {
    return !this.getReasoningCapabilities(model)?.profile &&
      isDeepSeekHostname(this.contentGeneratorConfig)
      ? REASONING_EFFORT_TIERS
      : super.supportedReasoningEffortsFor(model);
  }

  /**
   * Text-only DeepSeek APIs require message content to be a plain string, not
   * an array of content parts. Flatten text-only request arrays into joined
   * strings; non-text parts (image_url, audio, …) are replaced with an
   * `[Unsupported content type: <type>]` placeholder so the request still goes
   * through with a textual breadcrumb rather than silently dropping the part
   * or raising mid-conversation. Models that explicitly declare image input
   * retain multipart content for compatible gateways. Also translate the
   * standard `reasoning.effort` config into DeepSeek's flat `reasoning_effort`
   * body parameter — but only on actual DeepSeek hostnames, since the model-name
   * fallback above can match self-hosted/strict OpenAI-compat backends that
   * don't accept the DeepSeek extension.
   *
   * 日本語
   * テキスト専用の DeepSeek API では、メッセージの content はコンテンツパートの配列ではなく
   * 単純な文字列でなければならない。テキストのみの配列は連結した文字列に平坦化する。
   * テキスト以外のパート（image_url, audio など）は `[Unsupported content type: <type>]` という
   * プレースホルダーに置き換え、パートを黙って捨てたり会話の途中で例外を投げたりせず、
   * 文字の痕跡を残したままリクエストを通す。画像入力を明示的に宣言したモデルは、互換ゲートウェイ
   * 向けにマルチパートの content をそのまま保持する。さらに、標準の `reasoning.effort` 設定を
   * DeepSeek のフラットな `reasoning_effort` ボディパラメータへ変換する。ただしこれは実際の
   * DeepSeek ホスト名の場合に限る。上のモデル名フォールバックは、DeepSeek 拡張を受け付けない
   * セルフホスト/厳格な OpenAI 互換バックエンドにも一致しうるためである。
   *
   * 【補足】処理手順:
   * 1. 親クラス（default.ts）で共通の整形を行う
   * 2. プロファイル未設定または 'deepseek-openai' で、かつ公式ホストなら reasoning_effort へ変換
   * 3. 各メッセージについて、画像モダリティ未宣言なら flattenContentParts で文字列化
   * 4. 公式ホスト、またはプロファイルが未設定/'deepseek-openai' なら reasoning_content を補う
   *    （DeepSeek の思考モードは過去ターンの reasoning_content 再送を要求するため）
   */
  override buildRequest(
    request: OpenAI.Chat.ChatCompletionCreateParams,
    userPromptId: string,
  ): OpenAI.Chat.ChatCompletionCreateParams {
    const baseRequest = super.buildRequest(request, userPromptId);

    const profile = this.getReasoningCapabilities(baseRequest.model)?.profile;
    const reshaped =
      (!profile || profile === 'deepseek-openai') &&
      isDeepSeekHostname(this.contentGeneratorConfig)
        ? applyDeepSeekReasoningEffort(
            baseRequest,
            this.contentGeneratorConfig.baseUrl,
          )
        : baseRequest;
    if (!reshaped.messages?.length) {
      return reshaped;
    }

    const messages = reshaped.messages.map((message) => {
      const content = this.contentGeneratorConfig.modalities?.image
        ? message
        : flattenContentParts(message);
      return isDeepSeekHostname(this.contentGeneratorConfig) ||
        !profile ||
        profile === 'deepseek-openai'
        ? ensureReasoningContentOnAssistantMessage(content)
        : content;
    });

    return {
      ...reshaped,
      messages,
    };
  }

  // 【補足】DeepSeek では既定の生成パラメータ（temperature 等）を一切付けない（空オブジェクト）。
  override getDefaultGenerationConfig(): GenerateContentConfig {
    return {};
  }
}

// 【補足】配列形式の content を "\n\n" 区切りの 1 本の文字列にする。
// content が文字列/null/undefined、または content プロパティ自体が無いメッセージはそのまま返す。
// 例: [{type:'text',text:'A'},{type:'image_url',...}] → "A\n\n[Unsupported content type: image_url]"
function flattenContentParts(
  message: OpenAI.Chat.ChatCompletionMessageParam,
): OpenAI.Chat.ChatCompletionMessageParam {
  if (!('content' in message)) {
    return message;
  }

  const { content } = message;

  if (
    typeof content === 'string' ||
    content === null ||
    content === undefined
  ) {
    return message;
  }

  if (!Array.isArray(content)) {
    return message;
  }

  const text = content
    .map((part) => {
      if (typeof part === 'string') {
        return part;
      }
      if (part.type === 'text') {
        return part.text ?? '';
      }
      return `[Unsupported content type: ${part.type}]`;
    })
    .join('\n\n');

  return {
    ...message,
    content: text,
  } as OpenAI.Chat.ChatCompletionMessageParam;
}
