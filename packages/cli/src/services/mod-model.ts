/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  hasExplicitOutputLimit,
  tokenLimit,
} from '@qwen-code/qwen-code-core/core/tokenLimits.js';
import {
  MOD_MAX_BYTES,
  type ModModelCompleteInput,
  type ModModelCompleteResult,
  type ModModelUsage,
} from '@qwen-code/qwen-code-core/mods/types.js';
import {
  getGenAiUsageProvenance,
  outputTokenCount,
} from '@qwen-code/qwen-code-core/telemetry/gen-ai-usage.js';
import { getErrorStatus } from '@qwen-code/qwen-code-core/utils/errors.js';
import {
  buildModelIdContext,
  resolveModelId,
} from '@qwen-code/qwen-code-core/utils/modelId.js';
import {
  isQuotaExhaustedError,
  isQwenQuotaExceededError,
} from '@qwen-code/qwen-code-core/utils/quotaErrorDetection.js';
import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import { classifyApiError } from '../utils/classify-api-error.js';
import { projectJsonStringToByteBudget } from '../utils/json-string-byte-projection.js';

// 【補足】このファイルの役割: Mod が `$.model.complete` で LLM を呼ぶための実装。
// - resolveModModel: Mod が指定したモデル名（Claude Code 互換の別名 haiku/sonnet/opus も可）を、
//   Qwen Code の BaseLlmClient が解釈できるセレクタ文字列に解決し、未設定のモデルは拒否する。
// - completeModModel: ツールも履歴も使わない単発のテキスト生成を行い、結果・使用トークン数・
//   エラー種別を Claude Code 互換の形式で返す。
// - modModelUsage: プロバイダーの usage メタデータを Anthropic API 風の 4 つのトークン数に変換する。
// 呼び出し元: packages/cli/src/services/mod-session.ts（Mod ワーカーからのモデル呼び出し要求の処理、
// およびトークン使用量の集計）。
// Mods は Claude Code のプラグイン API 互換を目指しているため、名前や値が Claude Code に合わせてある。

/** Claude Code's default reply cap for `$.model.complete`. （`$.model.complete` の応答トークン数上限の既定値（Claude Code と同じ値）。） */
export const MOD_MODEL_DEFAULT_MAX_TOKENS = 1024;

// Claude Code's model aliases, read as Qwen Code's selectors: the small model
// is the fast model, the others the session's own.
// Claude Code のモデル別名を Qwen Code のセレクタとして読み替える。小さいモデル（haiku）は
// 高速モデル（fast）に、それ以外（sonnet/opus）はセッション自身のモデル（inherit）に対応させる。
const ALIASES = new Map([
  ['haiku', 'fast'],
  ['sonnet', 'inherit'],
  ['opus', 'inherit'],
]);

const NO_USAGE: ModModelUsage = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

/**
 * The model a Mod named, as a selector `BaseLlmClient` routes: an alias, a
 * configured model id, or `authType:id`. Any other id is refused, since the
 * client would otherwise send the request to the session's model.
 *
 * 日本語
 * Mod が指定したモデルを、`BaseLlmClient` がルーティングに使うセレクタとして返す。受け付けるのは
 * 別名、設定済みのモデル ID、または `authType:id` 形式。それ以外の ID は拒否する。そうしないと
 * クライアントはリクエストをセッションのモデルへ送ってしまうため（Mod が指定したのと別のモデルで
 * 黙って応答されることを防ぐ【推測】）。
 * 【補足】手順:
 * 1) 別名を展開。'fast' なら設定の高速モデル（エンドポイント固定のもの）、無ければ 'inherit'。
 * 2) セレクタを `\0` で「モデル」と「エンドポイント（baseUrl）」に分割し、形式を検証する。
 * 3) resolveModelId で実際のモデル ID / 認証種別に解決する。
 * 4) 現在のセッションのモデルと同じか、設定済みのテキスト用モデル（音声・画像専用を除く）でなければ例外。
 * 5) 認証種別とエンドポイントを保ったセレクタを組み立てて返す。
 */
export function resolveModModel(
  config: Config,
  name: string,
): { selector: string; modelId: string; authType?: string } {
  const modelName = name.trim();
  const wanted = ALIASES.get(modelName) ?? modelName;
  const target =
    wanted === 'fast'
      ? (config.getFastModel?.({ requirePinnedEndpoint: true }) ?? 'inherit')
      : wanted;
  const context = buildModelIdContext(config);
  const [modelSelector, endpoint, extra] = target.split('\0');
  if (!modelSelector?.trim() || endpoint === '' || extra !== undefined) {
    throw new Error(`invalid model endpoint selector ${JSON.stringify(name)}`);
  }
  const resolved = resolveModelId(modelSelector, context);
  if (!resolved)
    throw new Error(`model ${JSON.stringify(name)} is not available`);
  const isSession =
    resolved.modelId === context.currentModel &&
    (!resolved.authType || resolved.authType === context.currentAuthType) &&
    (endpoint === undefined ||
      endpoint === config.getContentGeneratorConfig()?.baseUrl);
  const configured = config
    .getAllConfiguredModels(resolved.authType ? [resolved.authType] : undefined)
    .some(
      (model) =>
        model.id === resolved.modelId &&
        (endpoint === undefined || model.baseUrl === endpoint) &&
        !model.voiceOnly &&
        !model.imageOnly &&
        !model.visionOnly,
    );
  if (!isSession && !configured)
    throw new Error(`model ${JSON.stringify(name)} is not configured`);
  // BaseLlmClient parses the selector again, so preserve the provider and
  // endpoint to keep literal names like `inherit` from becoming aliases.
  // BaseLlmClient はセレクタを再度解析するので、プロバイダーとエンドポイントを保持して、
  // `inherit` のような文字どおりのモデル名が別名として解釈されないようにする。
  const selector = resolved.authType
    ? `${resolved.authType}:${resolved.modelId}`
    : resolved.modelId;
  return {
    selector: endpoint === undefined ? selector : `${selector}\0${endpoint}`,
    modelId: resolved.modelId,
    // 【補足】`...(cond && {...})` は条件付きでプロパティを追加するイディオム
    // （cond が偽なら `...undefined` 等になり何も追加されない）。
    ...(resolved.authType && { authType: resolved.authType }),
  };
}

// 【補足】0 以上の有限数なら切り捨てた整数、それ以外（undefined や NaN）は 0 にする。
function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

/**
 * A response's cost as the API's four counts. Cache writes are known only
 * where the provider reports them apart, as Anthropic's does.
 *
 * 日本語
 * 応答のコストを API の 4 種類のカウント（入力・出力・キャッシュ読み取り・キャッシュ書き込み）で表す。
 * キャッシュ書き込みは、Anthropic のようにプロバイダーが個別に報告する場合にだけ分かる。
 * 【補足】input_tokens はプロンプト全体からキャッシュ読み取り分と書き込み分を引いた「通常の入力」分。
 * 戻り値の各キー名は Anthropic API の usage 形式に合わせた snake_case。
 */
export function modModelUsage(
  metadata: GenerateContentResponseUsageMetadata | undefined,
  authType: string | undefined,
): ModModelUsage {
  if (!metadata) return { ...NO_USAGE };
  const prompt = tokenCount(metadata.promptTokenCount);
  const read = tokenCount(metadata.cachedContentTokenCount);
  const written = tokenCount(
    getGenAiUsageProvenance(metadata)?.cacheCreationInputTokens,
  );
  return {
    input_tokens: Math.max(0, prompt - read - written),
    // Counted as the session's billable output counts it.
    // セッションの課金対象出力と同じ数え方で数える（思考トークンの扱いは認証種別に依存）。
    output_tokens: outputTokenCount(
      {
        input: prompt,
        output: tokenCount(metadata.candidatesTokenCount),
        thoughts: tokenCount(metadata.thoughtsTokenCount),
        total: tokenCount(metadata.totalTokenCount),
      },
      authType,
    ),
    cache_read_input_tokens: read,
    cache_creation_input_tokens: written,
  };
}

// Claude Code's error kinds the shared classifier does not name.
// 共通の分類器（classifyApiError）が名付けない、Claude Code のエラー種別を補う。
// 【補足】判定順: 529 または overloaded → 'overloaded'、404 またはモデル不在 → 'model_not_found'、
// クォータ超過 → 'billing_error'、それ以外は共通分類器の結果（'loop_detected' は Mod 向けには 'unknown'）。
function apiErrorKind(error: unknown, status: number | undefined): string {
  const message = error instanceof Error ? error.message : String(error);
  if (status === 529 || /overloaded/i.test(message)) return 'overloaded';
  if (status === 404 || /model[^.]*not (found|exist)/i.test(message))
    return 'model_not_found';
  if (isQuotaExhaustedError(error) || isQwenQuotaExceededError(error))
    return 'billing_error';
  const kind = classifyApiError({ message, status });
  return kind === 'loop_detected' ? 'unknown' : kind;
}

/**
 * Runs one `$.model.complete` request on the session's client: no tools, no
 * history, and no system prompt but the request's own. It rejects only a
 * request it will not send (a model that is not configured, a cap over the
 * model's output limit); what the provider did is the result.
 *
 * 日本語
 * `$.model.complete` リクエストを 1 件、セッションのクライアントで実行する。ツールなし、履歴なし、
 * システムプロンプトはリクエスト自身のものだけ。例外で拒否するのは送信しないと決めたリクエスト
 * （未設定のモデル、モデルの出力上限を超える maxTokens）だけで、プロバイダー側で起きたこと
 * （中断・空応答・API エラー）は結果オブジェクト（isAnswered: false と reason）として返す。
 * 【補足】引数 mayDispatch は送信直前の最終確認で、false を返すと送信せず 'aborted' 扱いにする
 * （例: その間にセッションが切り替わった場合など【推測】）。
 */
export async function completeModModel(
  config: Config,
  input: ModModelCompleteInput,
  signal: AbortSignal,
  mayDispatch?: () => boolean,
): Promise<ModModelCompleteResult> {
  if (signal.aborted)
    return { isAnswered: false, reason: 'aborted', usage: { ...NO_USAGE } };
  const model = resolveModModel(config, input.model);
  const maxTokens = input.maxTokens ?? MOD_MODEL_DEFAULT_MAX_TOKENS;
  if (
    input.maxTokens !== undefined &&
    hasExplicitOutputLimit(model.modelId) &&
    maxTokens > tokenLimit(model.modelId, 'output')
  )
    throw new Error(
      `maxTokens ${maxTokens} is over ${model.modelId}'s output limit of ${tokenLimit(model.modelId, 'output')}`,
    );
  const abortSignal =
    input.timeoutMs === undefined
      ? signal
      : AbortSignal.any([signal, AbortSignal.timeout(input.timeoutMs)]);
  let onAbort: (() => void) | undefined;
  try {
    // 【補足】Promise.resolve().then(...) で送信処理を次のマイクロタスクに遅らせ、同期的な例外も
    // reject として扱えるようにしている。isolatedRequest: true はセッションの会話状態に影響しない独立リクエスト。
    const request = Promise.resolve().then(() => {
      if (mayDispatch?.() === false) return undefined;
      return config.getBaseLlmClient().generateText({
        contents: [{ role: 'user', parts: [{ text: input.prompt }] }],
        model: model.selector,
        ...(typeof input.system === 'string' &&
          input.system && { systemInstruction: input.system }),
        abortSignal,
        promptId: 'side-query:mod-model-complete',
        config: {
          maxOutputTokens: Math.min(
            maxTokens,
            hasExplicitOutputLimit(model.modelId)
              ? tokenLimit(model.modelId, 'output')
              : maxTokens,
          ),
          // Providers apply their own opt-out. An effort uses the route's
          // configured level.
          // 思考（thinking）を無効にする方法は各プロバイダーが独自に適用する。effort が指定された場合は、
          // その経路に設定された思考レベルを使う（effort の値そのものは使わず、有無だけで切り替える）。
          thinkingConfig: { includeThoughts: input.effort !== undefined },
        },
        isolatedRequest: true,
      });
    });
    // Generator setup can be waiting on a shared credential refresh.
    // ジェネレーターの準備が、共有の認証情報リフレッシュを待っていることがある。
    // 【補足】その待機は abortSignal に反応しないため、中断されたら即座に reject する Promise と
    // Promise.race で競わせ、中断時にすぐ戻れるようにしている。
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(abortSignal.reason);
      abortSignal.addEventListener('abort', onAbort, { once: true });
    });
    const result = await Promise.race([request, cancelled]);
    if (result === undefined)
      return { isAnswered: false, reason: 'aborted', usage: { ...NO_USAGE } };
    const usage = modModelUsage(
      result.usage,
      model.authType ?? config.getContentGeneratorConfig()?.authType,
    );
    if (!result.text)
      return { isAnswered: false, reason: 'empty-reply', usage };
    // A reply too long for a Mod payload keeps its head and tail.
    // Mod へのペイロードとして長すぎる応答は、先頭と末尾を残して中間を切り詰める。
    const text = projectJsonStringToByteBudget(
      result.text,
      MOD_MAX_BYTES / 2,
      '\n[... truncated for Mods ...]\n',
    );
    return { isAnswered: true, text, usage };
  } catch (error) {
    // 【補足】エラー処理: 中断なら 'aborted'。それ以外は error.cause の連鎖を最大 4 段たどって
    // HTTP ステータスを探し（ラップされたエラーの奥に本来のプロバイダーエラーがあるため）、
    // ステータスとエラー種別を 'api-error' として返す。
    if (abortSignal.aborted)
      return { isAnswered: false, reason: 'aborted', usage: { ...NO_USAGE } };
    const providerError =
      error instanceof Error ? (error.cause ?? error) : error;
    let cause = providerError;
    let status = getErrorStatus(cause);
    for (
      let depth = 0;
      depth < 4 &&
      status === undefined &&
      cause instanceof Error &&
      cause.cause !== undefined;
      depth++
    ) {
      cause = cause.cause;
      status = getErrorStatus(cause);
    }
    const providerStatus = status ?? getErrorStatus(error);
    return {
      isAnswered: false,
      reason: 'api-error',
      status: providerStatus ?? null,
      error: apiErrorKind(
        status === undefined ? providerError : cause,
        providerStatus,
      ),
      usage: { ...NO_USAGE },
    };
  } finally {
    if (onAbort) abortSignal.removeEventListener('abort', onAbort);
  }
}
