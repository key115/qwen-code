/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Z.ai / Zhipu（智譜）の GLM モデル向け OpenAI 互換プロバイダー。
// DefaultOpenAICompatibleProvider（provider/default.ts）を継承し、主に次の 2 点を差し替える:
//   1. 推論強度（reasoning effort）の段階を、Z.ai ホスト上の GLM-5.2+ では max まで含めて広げる。
//   2. 送信リクエストの入れ子 `reasoning: { effort }` を GLM 仕様のフラットな `reasoning_effort` に変換する。
// プロバイダーの選択は openaiContentGenerator/index.ts で isZaiProvider() を使って行われる。
import type OpenAI from 'openai';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import type { ReasoningEffort } from '../../reasoning-effort.js';
import { REASONING_EFFORT_TIERS } from '../../reasoning-effort.js';
import { DefaultOpenAICompatibleProvider } from './default.js';
import { createDebugLogger } from '../../../utils/debugLogger.js';

const debugLogger = createDebugLogger('ZAI');

/**
 * Hostname check for Z.ai / Zhipu GLM endpoints. GLM's OpenAI-compatible
 * chat-completions endpoint takes a flat `reasoning_effort` field (GLM-5.2+),
 * not the nested `reasoning: { effort }` object the OpenAI pipeline passes
 * through by default — see https://docs.z.ai/guides/capabilities/thinking.
 *
 * Hostname-gated so the reshape never leaks to an unrelated strict
 * OpenAI-compatible backend matched only by model name.
 *
 * 日本語
 * Z.ai / Zhipu GLM エンドポイントかどうかをホスト名で判定する。GLM の OpenAI 互換
 * chat-completions エンドポイントは、OpenAI パイプラインがデフォルトで渡す入れ子の
 * `reasoning: { effort }` オブジェクトではなく、フラットな `reasoning_effort` フィールド
 * （GLM-5.2 以降）を受け付ける。https://docs.z.ai/guides/capabilities/thinking を参照。
 *
 * ホスト名で判定（ゲート）しているのは、モデル名だけが一致した無関係な厳格 OpenAI 互換
 * バックエンドに、この形の組み替えが漏れないようにするため。
 * 【補足】baseUrl が不正で `new URL()` が例外を投げた場合も false を返す。
 */
export function isZaiHostname(
  contentGeneratorConfig: ContentGeneratorConfig,
): boolean {
  const baseUrl = contentGeneratorConfig.baseUrl;
  if (!baseUrl) {
    return false;
  }
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    return (
      hostname === 'z.ai' ||
      hostname.endsWith('.z.ai') ||
      hostname === 'bigmodel.cn' ||
      hostname.endsWith('.bigmodel.cn')
    );
  } catch {
    return false;
  }
}

/**
 * Broader routing check: hostname OR a `glm-*` model name. Only the hostname
 * gate drives the wire reshape (see buildRequest); the model-name fallback just
 * routes obviously-GLM configs through this provider.
 *
 * 日本語
 * より広いルーティング判定: ホスト名一致、または `glm-*` というモデル名。送信形式の組み替えを
 * 決めるのはホスト名ゲートだけで（buildRequest を参照）、モデル名によるフォールバックは
 * 明らかに GLM の設定をこのプロバイダーへ振り分けるためだけに使う。
 */
export function isZaiProvider(
  contentGeneratorConfig: ContentGeneratorConfig,
): boolean {
  if (isZaiHostname(contentGeneratorConfig)) {
    return true;
  }
  const model = contentGeneratorConfig.model ?? '';
  return model.toLowerCase().startsWith('glm-');
}

/**
 * True for GLM model ids at 5.2 or newer, the family Z.ai documents as taking
 * the tiered `reasoning_effort` (including `max`). Older GLM ids do not, so a
 * blanket `glm-*` check would claim a tier the endpoint can reject.
 * See https://docs.z.ai/guides/capabilities/thinking.
 *
 * 日本語
 * GLM のモデル ID が 5.2 以上なら true。Z.ai が段階的な `reasoning_effort`（`max` を含む）を
 * 受け付けると文書化しているのはこの系列。古い GLM ID は受け付けないため、`glm-*` を一律に
 * 判定するとエンドポイントが拒否しうる段階を宣言してしまう。
 * 【補足】正規表現で `glm-<major>[.<minor>]` を取り出して比較する。例: glm-5.2 → true、
 * glm-5 → false（minor は 0 扱い）、glm-6 → true、glm-4.5 → false。
 */
export function isGlmTieredEffortModel(model: string | undefined): boolean {
  if (!model) {
    return false;
  }
  const parsed = /^glm-(\d+)(?:\.(\d+))?/.exec(model.toLowerCase());
  if (!parsed) {
    return false;
  }
  const major = Number(parsed[1]);
  const minor = Number(parsed[2] ?? 0);
  return major > 5 || (major === 5 && minor >= 2);
}

export class ZaiOpenAICompatibleProvider extends DefaultOpenAICompatibleProvider {
  static isZaiProvider = isZaiProvider;
  static isZaiHostname = isZaiHostname;

  // Latch so the skipped-flatten warning fires once per provider lifetime.
  // フラット化をスキップした旨の警告を、プロバイダーの生存期間中に 1 回だけ出すためのラッチ。
  private nonZaiHostnameFlattenWarned = false;

  /**
   * The full ladder, including `max`, only on a verified Z.ai host running a
   * GLM-5.2+ model. Both halves matter: `isZaiProvider` also routes here on a
   * bare `glm-*` model name, which says nothing about what an arbitrary
   * self-hosted backend accepts, and older GLM ids predate the tiered field.
   * Anything else keeps the generic ceiling, matching the hostname gate the
   * wire reshape below already uses.
   *
   * 日本語
   * `max` を含む段階の全体（ladder）を使えるのは、検証済みの Z.ai ホストで GLM-5.2+ モデルを
   * 動かしている場合のみ。両方の条件が重要: `isZaiProvider` は素の `glm-*` モデル名でもここへ
   * 振り分けるが、それは任意のセルフホストのバックエンドが何を受け付けるかについて何も示さない。
   * また古い GLM ID は段階的フィールドより前のもの。それ以外は汎用の上限（親クラスの値）を保ち、
   * 下の送信形式の組み替えが既に使っているホスト名ゲートと揃える。
   */
  protected override supportedReasoningEffortsFor(
    model: string | undefined,
  ): readonly ReasoningEffort[] {
    return isZaiHostname(this.contentGeneratorConfig) &&
      isGlmTieredEffortModel(model ?? this.contentGeneratorConfig.model)
      ? REASONING_EFFORT_TIERS
      : super.supportedReasoningEffortsFor(model);
  }

  override buildRequest(
    request: OpenAI.Chat.ChatCompletionCreateParams,
    userPromptId: string,
  ): OpenAI.Chat.ChatCompletionCreateParams {
    // 【補足】まず親クラスで共通の整形（サンプリング設定、推論設定など）を行い、
    // Z.ai ホストの場合だけ reasoning_effort をフラット化する。
    const baseRequest = super.buildRequest(request, userPromptId);
    if (isZaiHostname(this.contentGeneratorConfig)) {
      return flattenReasoningEffort(baseRequest);
    }
    // A `glm-*` model on a non-z.ai/non-bigmodel.cn hostname (e.g. a
    // self-hosted GLM) still routes through this provider via the model-name
    // fallback in `isZaiProvider`, but the GLM-specific `reasoning_effort`
    // reshape stays hostname-gated so we don't push GLM's flat field at an
    // arbitrary OpenAI-compatible backend that may not understand it. Warn once
    // when this leaves a nested `reasoning: { effort }` unflattened so the gap
    // is discoverable in debug logs rather than silent.
    //
    // 日本語
    // z.ai / bigmodel.cn 以外のホスト上の `glm-*` モデル（セルフホスト GLM など）も、
    // `isZaiProvider` のモデル名フォールバックによりこのプロバイダーを通る。しかし GLM 固有の
    // `reasoning_effort` への組み替えはホスト名ゲートのままにし、GLM のフラットなフィールドを理解
    // できないかもしれない任意の OpenAI 互換バックエンドに送らないようにする。この結果、入れ子の
    // `reasoning: { effort }` がフラット化されずに残る場合は 1 回だけ警告し、その差異が黙って
    // 埋もれずデバッグログで見つけられるようにする。
    const reasoning = (baseRequest as unknown as Record<string, unknown>)[
      'reasoning'
    ] as { effort?: unknown } | undefined;
    if (
      reasoning?.effort &&
      !(baseRequest as unknown as Record<string, unknown>)[
        'reasoning_effort'
      ] &&
      !this.nonZaiHostnameFlattenWarned
    ) {
      debugLogger.warn(
        `GLM model '${
          this.contentGeneratorConfig.model ?? 'unknown'
        }' on a non-Z.ai hostname; leaving nested reasoning.effort='${String(
          reasoning.effort,
        )}' unflattened (reasoning_effort reshape is hostname-gated).`,
      );
      this.nonZaiHostnameFlattenWarned = true;
    }
    return baseRequest;
  }
}

/**
 * Move the unified nested `reasoning: { effort }` onto GLM's flat
 * `reasoning_effort` field, verbatim. Unlike DeepSeek (whose API only accepts
 * high/max, so its adapter remaps low/medium → high), GLM-5.2 accepts the full
 * ladder (low/medium/high/xhigh/max) and groups low/medium → high and
 * xhigh → max server-side, so we keep the raw tier for fidelity and
 * observability. A user-set top-level `reasoning_effort` (via
 * samplingParams/extra_body) wins and is left untouched.
 *
 * 日本語
 * 統一形式の入れ子 `reasoning: { effort }` を、GLM のフラットな `reasoning_effort` フィールドへ
 * そのまま移す。DeepSeek（API が high/max しか受け付けないため、そのアダプターは low/medium → high
 * に読み替える）と違い、GLM-5.2 は全段階（low/medium/high/xhigh/max）を受け付け、サーバー側で
 * low/medium → high、xhigh → max にまとめる。そのため忠実性と観測可能性のために元の段階を保持する。
 * ユーザーがトップレベルに設定した `reasoning_effort`（samplingParams / extra_body 経由）が優先され、
 * 変更されない。
 * 【補足】例: { reasoning: { effort: 'high' } } → { reasoning_effort: 'high' }。
 * { reasoning: { effort: 'high', budget_tokens: 100 } } → { reasoning_effort: 'high', reasoning: { budget_tokens: 100 } }。
 */
function flattenReasoningEffort(
  request: OpenAI.Chat.ChatCompletionCreateParams,
): OpenAI.Chat.ChatCompletionCreateParams {
  const r = request as unknown as Record<string, unknown>;
  const nested = r['reasoning'] as { effort?: unknown } | undefined;
  const effort = nested?.effort;
  if (typeof effort !== 'string' || !effort) {
    return request;
  }

  const next: Record<string, unknown> = { ...r };
  if (
    typeof next['reasoning_effort'] !== 'string' ||
    !next['reasoning_effort']
  ) {
    next['reasoning_effort'] = effort;
  }

  // Drop the duplicated nested `effort` so we don't ship two competing knobs;
  // keep any sibling keys (e.g. budget_tokens) the server may honor.
  // 重複した入れ子の `effort` を削除し、競合する 2 つの設定値を送らないようにする。
  // サーバーが解釈しうる兄弟キー（例: budget_tokens）は残す。
  // 【補足】`const { effort: _drop, ...rest } = ...` は分割代入（destructuring）で effort だけを
  // 取り除いた残りを rest に集める書き方（Java には直接の対応構文がない）。
  if (nested && Object.keys(nested).length === 1) {
    delete next['reasoning'];
  } else if (nested) {
    const { effort: _drop, ...rest } = nested as Record<string, unknown>;
    next['reasoning'] = rest;
  }

  return next as unknown as OpenAI.Chat.ChatCompletionCreateParams;
}
