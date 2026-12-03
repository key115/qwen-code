/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isRecord,
  parseReasoningEffortLevel,
  readNonNegativeNumber,
  readNumberStrict,
  reasoningEffortFromThinkingBudget,
  type ReasoningEffortLevel,
} from './model-values.js';
import type {
  ModelConfig,
  ModelThinkingConfig,
} from '../provider/model/model.js';

// 【補足】このファイルの役割: LLM の「生成パラメータ」（temperature, topP, topK, maxTokens と
// 推論 = reasoning/thinking 設定）を、内部の統一表現 LlmGenerationConfig で扱うための
// 正規化・マージ・変換関数群。
// データの流れ（概略）:
// 1. 設定ファイル / サーバーのモデル定義 / リクエスト等の生の値 → normalize* で検証・整形
// 2. 複数の層（既定値 < 旧形式の値 < 明示指定）を mergeLlmGenerationConfigs で優先順位どおり合成
//    （packages/harness/core/src/config/config.ts から呼ばれる）
// 3. 送信時に各トランスポート（通信方式）の形式へ投影:
//    - toRemoteWireParameters: リモートチャットサーバー向け（snake_case のパラメータ名）
//    - toCustomProviderWireFields: OpenAI 互換などのカスタムプロバイダー向け
//    - modelConfigFromGeneration / generationFromModelConfig: ModelConfig（モデル選択の契約型）との相互変換
//      （packages/harness/cli/src/utils/modelPreference.ts、
//       packages/harness/core/src/agents/agentModelConfig.ts など）
// 「wire」は実際に通信路（HTTP の JSON 本文）に載る形式、という意味。
// 推論設定には次の 3 つの表し方が混在しており、それらの整合を取るのがこのファイルの中心的な仕事:
// - enabled（true/false）: 思考のオン/オフだけを指定
// - thinking（adaptive / enabled + 予算トークン数 / disabled）: 明示的な思考モード
// - effort（none〜max）: 努力度合い。'none' は「思考オフ」の別名として扱う

/**
 * Unified client-side reasoning configuration. This is the single internal
 * representation; each transport projects it to its own wire field names.
 *
 * 日本語
 * クライアント側で統一した推論（reasoning）設定。内部表現はこれ 1 つで、各トランスポートが
 * それぞれの通信用フィールド名へ投影（変換）する。
 */
export interface LlmReasoningConfig {
  /** Explicit provider-independent thinking mode. （プロバイダーに依存しない明示的な思考モード） */
  thinking?: LlmThinkingConfig;
  /** Whether thinking is enabled using the model's provider-native mode. （モデル/プロバイダー本来の方式で思考を有効にするか） */
  enabled?: boolean;
  // 【補足】推論の努力度合い（none / low / medium / high / xhigh / max）。
  effort?: ReasoningEffortLevel;
  /** @deprecated Compatibility input only. Use `thinking.budgetTokens`. （互換性のための入力専用。`thinking.budgetTokens` を使うこと。正規化時に thinking へ変換される） */
  budgetTokens?: number;
  /** Preserve prior thinking across turns. （以前のターンの思考内容をターンをまたいで保持する） */
  preserve?: boolean;
}

// 【補足】思考モードの判別共用体（discriminated union）。type フィールドの値で形が決まり、
// `type: 'enabled'` のときだけ budgetTokens（思考に使ってよいトークン数の上限）を持つ。
// - adaptive: モデルが必要に応じて思考量を自分で調整
// - enabled: 固定予算で思考する
// - disabled: 思考しない
// Java なら sealed interface + record の組み合わせに近い。switch (x.type) で安全に分岐できる。
export type LlmThinkingConfig =
  | { type: 'adaptive' }
  | { type: 'enabled'; budgetTokens: number }
  | { type: 'disabled' };

/**
 * Unified client-side generation parameters. Stored as flattened fields under
 * `model.preferences[modelId]` and carried structurally on
 * {@link ModelTransportRequest.generation} down to each transport.
 *
 * 日本語
 * クライアント側で統一した生成パラメータ。`model.preferences[modelId]` の下に平坦な
 * フィールドとして保存され、{@link ModelTransportRequest.generation} として構造を保ったまま
 * 各トランスポートまで運ばれる。
 * 【補足】temperature: 出力のランダムさ / topP: 確率上位の累積 P までの候補から選ぶ /
 * topK: 上位 K 個の候補から選ぶ / maxTokens: 出力トークン数の上限。
 */
export interface LlmGenerationConfig {
  temperature?: number;
  topP?: number;
  topK?: number;
  maxTokens?: number;
  reasoning?: LlmReasoningConfig;
}

/**
 * Merges generation configuration from lowest to highest priority.
 *
 * Sampling fields use normal last-writer-wins semantics. `reasoning` is merged
 * independently so a narrow override such as `{ preserve: false }` does not
 * erase an inherited effort or thinking choice. The final value is normalized
 * once, making this the single precedence boundary shared by transports.
 *
 * 日本語
 * 生成設定を、優先度の低いものから高いものの順にマージする。
 *
 * サンプリング系フィールドは通常の「後に書いたものが勝つ（last-writer-wins）」方式。
 * `reasoning` は別枠でマージするので、`{ preserve: false }` のような一部だけの上書きで、
 * 継承した effort や thinking の選択が消えることはない。最終結果は 1 回だけ正規化するので、
 * ここが各トランスポート共通の唯一の優先順位の境界になる。
 *
 * 【補足】`...configs` は可変長引数（Java の `LlmGenerationConfig... configs`）。
 * 例: merge({temperature: 0.2, reasoning: {effort: 'high'}}, {temperature: 0.7, reasoning: {preserve: true}})
 *   → {temperature: 0.7, reasoning: {effort: 'high', preserve: true}}
 * 各要素を正規化 → reasoning とそれ以外に分割 → それ以外は Object.assign で上書き、
 * reasoning は mergeReasoningConfigs で深いマージ、という手順。
 */
export function mergeLlmGenerationConfigs(
  ...configs: Array<LlmGenerationConfig | undefined>
): LlmGenerationConfig | undefined {
  const merged: LlmGenerationConfig = {};
  let reasoning: LlmReasoningConfig | undefined;

  for (const config of configs) {
    const normalized = normalizeLlmGenerationConfig(config);
    if (!normalized) continue;
    const { reasoning: nextReasoning, ...sampling } = normalized;
    Object.assign(merged, sampling);
    if (nextReasoning) {
      reasoning = mergeReasoningConfigs(reasoning, nextReasoning);
    }
  }

  if (reasoning) merged.reasoning = reasoning;
  return normalizeLlmGenerationConfig(merged);
}

function mergeReasoningConfigs(
  lowerPriority: LlmReasoningConfig | undefined,
  higherPriority: LlmReasoningConfig,
): LlmReasoningConfig {
  const merged = { ...(lowerPriority ?? {}) };

  // `enabled` and `thinking` are two atomic forms of the same intent. A
  // higher-priority choice must replace, rather than combine with, the lower
  // layer's choice. Other reasoning controls still deep-merge independently.
  // `enabled` と `thinking` は同じ意図（思考する/しない）を表す 2 つの不可分な形式。
  // 優先度の高い層の選択は、低い層の選択と組み合わせるのではなく置き換えなければならない。
  // それ以外の推論設定（effort, preserve）は引き続きそれぞれ独立に深いマージを行う。
  // 【補足】例: 低={thinking:{type:'enabled',budgetTokens:4096}}、高={enabled:false} なら
  // 低の thinking を消してから重ねるので、結果は {enabled:false}（矛盾した両方の指定が残らない）。
  // thinking はネストしたオブジェクトなので、共有を避けるためコピーしてから入れる。
  if (higherPriority.thinking) {
    delete merged.enabled;
  } else if (higherPriority.enabled !== undefined) {
    delete merged.thinking;
  }
  return {
    ...merged,
    ...higherPriority,
    ...(higherPriority.thinking
      ? { thinking: { ...higherPriority.thinking } }
      : {}),
  };
}

/**
 * Deep-clones a generation config (including its nested `reasoning`) so mutating
 * the copy never touches shared defaults.
 *
 * 日本語
 * 生成設定を（入れ子の `reasoning` も含めて）深くコピーし、コピーを変更しても共有の既定値に
 * 影響しないようにする。
 * 【補足】スプレッド構文 `{...obj}` は浅いコピーなので、ネストした reasoning / thinking も
 * 個別にスプレッドしてコピーしている。packages/harness/core/src/provider/custom/parser.ts で使用。
 */
export function cloneLlmGenerationConfig(
  gen: LlmGenerationConfig,
): LlmGenerationConfig {
  return {
    ...gen,
    ...(gen.reasoning
      ? {
          reasoning: {
            ...gen.reasoning,
            ...(gen.reasoning.thinking
              ? { thinking: { ...gen.reasoning.thinking } }
              : {}),
          },
        }
      : {}),
  };
}

/**
 * 把按模型存储的生成偏好投影为 select 契约的 {@link ModelConfig}。
 * `enabled: false` 等价于显式关闭思考；`enabled: true` 表示沿用模型原生行为，
 * 不产生 thinking 字段。独立 effort 优先，否则保留生成配置自身的 effort。
 *
 * 日本語
 * モデルごとに保存された生成設定（preferences）を、select（モデル選択）の契約型である
 * {@link ModelConfig} に投影する。`enabled: false` は思考を明示的にオフにするのと同じ。
 * `enabled: true` はモデル本来の振る舞いをそのまま使うことを意味し、thinking フィールドは作らない。
 * 引数で別途渡された effort が優先され、無ければ生成設定自身の effort を使う。
 *
 * 【補足】出力の形: `{ reasoning: {effort?, thinking?, preserve?}, context?: {contextWindow?,
 * maxOutputTokens?}, sampling?: {temperature?, topP?, topK?} }`。
 * `...(条件 ? { key: 値 } : {})` は「条件が真のときだけプロパティを足す」TS/JS の定番イディオムで、
 * undefined のキーをオブジェクトに残さないために多用している。
 * 呼び出し元: packages/harness/cli/src/utils/modelPreference.ts、
 * packages/harness/core/src/agents/agentModelConfig.ts など。
 */
export function modelConfigFromGeneration(
  gen: LlmGenerationConfig | undefined,
  effort?: ReasoningEffortLevel,
  contextWindow?: number,
): ModelConfig {
  const reasoning = normalizeReasoningConfig(gen?.reasoning);
  const effectiveEffort = effort ?? parseReasoningEffortLevel(gen?.reasoning?.effort);
  const thinking: ModelThinkingConfig | undefined = reasoning?.thinking
    ? { ...reasoning.thinking }
    : reasoning?.enabled === false
      ? { type: 'disabled' }
      : undefined;
  const sampling = {
    ...(gen?.temperature !== undefined ? { temperature: gen.temperature } : {}),
    ...(gen?.topP !== undefined ? { topP: gen.topP } : {}),
    ...(gen?.topK !== undefined ? { topK: gen.topK } : {}),
  };
  return {
    reasoning: {
      ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
      ...(thinking ? { thinking } : {}),
      ...(reasoning?.preserve !== undefined
        ? { preserve: reasoning.preserve }
        : {}),
    },
    ...(contextWindow !== undefined || gen?.maxTokens !== undefined
      ? {
          context: {
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(gen?.maxTokens !== undefined ? { maxOutputTokens: gen.maxTokens } : {}),
          },
        }
      : {}),
    ...(Object.keys(sampling).length > 0 ? { sampling } : {}),
  };
}

/**
 * select 结果投影为会话快照与压缩记录的生成配置；推理直接消费 ModelConfig。
 * effort 'none' 折叠为关闭思考。
 *
 * 日本語
 * select（モデル選択）の結果を、セッションのスナップショットや圧縮（compaction）記録用の
 * 生成設定に投影する（modelConfigFromGeneration の逆方向）。推論処理自体は ModelConfig を直接使う。
 * effort 'none' は思考オフにまとめられる（正規化で enabled: false になる）。
 * 【補足】呼び出し元: packages/harness/core/src/core/compact-request-resolver.ts、
 * packages/harness/core/src/event-bus/llm/request-preparation.ts など。
 */
export function generationFromModelConfig(
  config: ModelConfig,
): LlmGenerationConfig | undefined {
  const { reasoning, sampling } = config;
  return normalizeLlmGenerationConfig({
    temperature: sampling?.temperature,
    topP: sampling?.topP,
    topK: sampling?.topK,
    maxTokens: config.context?.maxOutputTokens,
    reasoning: reasoning
      ? {
          ...(reasoning.thinking ? { thinking: reasoning.thinking } : {}),
          ...(reasoning.effort !== undefined
            ? { effort: reasoning.effort }
            : {}),
          ...(reasoning.preserve !== undefined
            ? { preserve: reasoning.preserve }
            : {}),
        }
      : undefined,
  });
}

/** Custom-provider (OpenAI-compatible) wire field names. （カスタムプロバイダー（OpenAI 互換）に送るときのフィールド名） */
// 【補足】API の JSON は snake_case なので、内部の camelCase（topP など）とは名前が異なる。
export interface CustomProviderWireGenerationFields {
  temperature?: number;
  top_p?: number;
  top_k?: number;
  max_tokens?: number;
  enable_thinking?: boolean;
  thinking_budget?: number;
  preserve_thinking?: boolean;
  reasoning_effort?: ReasoningEffortLevel;
}

/** Accepts a probability in the provider-independent top_p range [0, 1]. （プロバイダー非依存の top_p の範囲 [0, 1] に収まる確率値だけを受け付ける） */
function normalizeProbability(value: unknown): number | undefined {
  const n = readNumberStrict(value);
  return n !== undefined && n >= 0 && n <= 1 ? n : undefined;
}

/** Accepts a strictly positive integer (top_k / max_tokens / budgetTokens). （1 以上の整数だけを受け付ける。0 や小数は不可） */
function normalizePositiveInt(value: unknown): number | undefined {
  const n = readNumberStrict(value);
  return n !== undefined && Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * Normalizes a raw reasoning object into {@link LlmReasoningConfig}.
 *
 * The normalized representation keeps the high-level `enabled` intent,
 * explicit thinking mode, and effort independent. The legacy `budgetTokens`
 * input is converted to an explicit fixed-budget thinking mode;
 * `effort: none` remains a compatibility alias for disabled thinking.
 *
 * 日本語
 * 生の reasoning オブジェクトを {@link LlmReasoningConfig} に正規化する。
 *
 * 正規化後の表現では、高レベルな `enabled` の意図、明示的な思考モード（thinking）、effort を
 * それぞれ独立に保持する。旧形式の `budgetTokens` 入力は、予算固定の明示的な思考モードに変換する。
 * `effort: none` は「思考オフ」の互換用エイリアスとして引き続き扱う。
 *
 * 【補足】思考の指定は次の優先順位で 1 つだけ採用する（enabled と thinking が同時に残らない）:
 * 1. 有効な thinking があればそれ
 * 2. enabled: false か effort: 'none' なら enabled: false
 * 3. budgetTokens があれば thinking: { type: 'enabled', budgetTokens }
 * 4. enabled: true なら enabled: true
 * effort は 'none' 以外なら別途保持。何も残らなければ undefined を返す。
 * 例: { effort: 'none', budgetTokens: 2048 } → { enabled: false }
 */
export function normalizeReasoningConfig(
  raw: unknown,
): LlmReasoningConfig | undefined {
  if (!isRecord(raw)) return undefined;

  const effort = parseReasoningEffortLevel(raw['effort']);
  const rawEnabled = raw['enabled'];
  const enabled = typeof rawEnabled === 'boolean' ? rawEnabled : undefined;
  const budgetTokens = normalizePositiveInt(raw['budgetTokens']);
  const rawPreserve = raw['preserve'];
  const preserve = typeof rawPreserve === 'boolean' ? rawPreserve : undefined;

  const result: LlmReasoningConfig = {};

  const thinking = normalizeThinkingConfig(raw['thinking']);
  if (thinking) {
    result.thinking = thinking;
  } else if (enabled === false || effort === 'none') {
    result.enabled = false;
  } else if (budgetTokens !== undefined) {
    result.thinking = { type: 'enabled', budgetTokens };
  } else if (enabled === true) {
    result.enabled = true;
  }

  if (effort && effort !== 'none') result.effort = effort;

  if (preserve !== undefined) result.preserve = preserve;

  return Object.keys(result).length > 0 ? result : undefined;
}

// 【補足】生の thinking オブジェクトを検証する。type が未知の値だったり、'enabled' なのに
// 有効な budgetTokens が無かったりする場合は undefined（= 指定なし扱い）にする。
function normalizeThinkingConfig(raw: unknown): LlmThinkingConfig | undefined {
  if (!isRecord(raw)) return undefined;
  const type = raw['type'];
  if (type === 'adaptive' || type === 'disabled') {
    return { type };
  }
  if (type !== 'enabled') return undefined;
  const budgetTokens = normalizePositiveInt(raw['budgetTokens']);
  return budgetTokens === undefined
    ? undefined
    : { type: 'enabled', budgetTokens };
}

/**
 * Validates and normalizes an arbitrary object into {@link LlmGenerationConfig}.
 * Returns `undefined` when nothing usable remains.
 *
 * 日本語
 * 任意のオブジェクトを検証・正規化して {@link LlmGenerationConfig} にする。
 * 使える値が何も残らなければ `undefined` を返す。
 * 【補足】不正な値（負の temperature、範囲外の topP、0 以下の maxTokens など）は黙って捨てる。
 * 設定ファイルの値は手書きされることが多く、1 つの誤りで全体を失敗させないための方針。
 */
export function normalizeLlmGenerationConfig(
  raw: unknown,
): LlmGenerationConfig | undefined {
  if (!isRecord(raw)) return undefined;

  const result: LlmGenerationConfig = {};
  const temperature = readNonNegativeNumber(raw['temperature']);
  if (temperature !== undefined) result.temperature = temperature;
  const topP = normalizeProbability(raw['topP']);
  if (topP !== undefined) result.topP = topP;
  const topK = normalizePositiveInt(raw['topK']);
  if (topK !== undefined) result.topK = topK;
  const maxTokens = normalizePositiveInt(raw['maxTokens']);
  if (maxTokens !== undefined) result.maxTokens = maxTokens;
  const reasoning = normalizeReasoningConfig(raw['reasoning']);
  if (reasoning) result.reasoning = reasoning;

  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Resolves the effective reasoning effort level from a generation config.
 * Disabled thinking resolves to `'none'`; otherwise returns the explicit
 * effort, falling back to a level derived from a fixed thinking budget. This
 * compatibility projection is used only by the remote chat protocol.
 *
 * 日本語
 * 生成設定から実際に有効な推論の努力度合い（effort）を求める。思考オフなら `'none'`。
 * それ以外は明示的な effort を返し、無ければ固定の思考予算から導いた段階にフォールバックする。
 * この互換用の投影はリモートチャットプロトコルでのみ使う。
 */
export function resolveEffectiveReasoningEffort(
  gen: LlmGenerationConfig | undefined,
): ReasoningEffortLevel | undefined {
  return reasoningEffortOf(normalizeReasoningConfig(gen?.reasoning), true);
}

/** Returns only a user-configured effort; fixed budgets are not converted. （ユーザーが設定した effort だけを返す。固定予算からの換算はしない） */
export function resolveExplicitReasoningEffort(
  gen: LlmGenerationConfig | undefined,
): ReasoningEffortLevel | undefined {
  return reasoningEffortOf(normalizeReasoningConfig(gen?.reasoning), false);
}

/**
 * Reads the effort out of an *already normalized* reasoning block. Callers that
 * hold a normalized config (e.g. the output of
 * {@link resolveCustomProviderGenerationConfig}) use this directly so a single
 * request never re-normalizes the same object several times.
 *
 * 日本語
 * *正規化済み* の reasoning ブロックから effort を読み出す。正規化済みの設定を持っている呼び出し元
 * （例: {@link resolveCustomProviderGenerationConfig} の出力）はこれを直接使い、1 回のリクエストで
 * 同じオブジェクトを何度も正規化し直さないようにする。
 *
 * 【補足】deriveFromBudget の意味:
 * - true: 思考オフなら必ず 'none'。effort が無ければ固定予算から段階を換算する
 * - false: 思考オフでも明示的な effort があればそれを返す（effort が無いときだけ 'none'）。
 *   予算からの換算はしない
 */
export function reasoningEffortOf(
  reasoning: LlmReasoningConfig | undefined,
  deriveFromBudget: boolean,
): ReasoningEffortLevel | undefined {
  if (!reasoning) return undefined;
  const disabled =
    reasoning.enabled === false || reasoning.thinking?.type === 'disabled';
  if (disabled && (deriveFromBudget || reasoning.effort === undefined)) {
    return 'none';
  }
  if (reasoning.effort) return reasoning.effort;
  return deriveFromBudget
    ? reasoningEffortFromThinkingBudget(
        reasoning.thinking?.type === 'enabled'
          ? reasoning.thinking.budgetTokens
          : undefined,
      )
    : undefined;
}

/**
 * Returns a copy of `gen` with its reasoning effort overridden (e.g. by an SDK
 * pull-mode policy). `undefined` effort leaves `gen` unchanged. Effort `'none'`
 * disables thinking; any other effort enables it.
 *
 * 日本語
 * `gen` の推論 effort を上書きしたコピーを返す（例: SDK のプルモードのポリシーによる上書き）。
 * effort が `undefined` なら `gen` をそのまま返す。effort `'none'` は思考をオフにし、
 * それ以外の effort は思考をオンにする。
 */
export function withReasoningEffortOverride(
  gen: LlmGenerationConfig | undefined,
  effort: ReasoningEffortLevel | undefined,
): LlmGenerationConfig | undefined {
  if (effort === undefined) return gen;
  const existing = normalizeReasoningConfig(gen?.reasoning);
  // Common case (no real override): the config already resolves to this effort,
  // so avoid re-allocating.
  // よくあるケース（実質的な上書きでない）: 設定がすでにこの effort に解決されるので、
  // 新しいオブジェクトを作らない。
  if (reasoningEffortOf(existing, true) === effort) return gen;
  // A fixed budget already implies an effort for transports that only support
  // effort levels. Replacing that derived value must also remove the budget;
  // otherwise the request would carry two conflicting controls.
  // 固定予算は、effort しか扱えないトランスポートにとってはすでに effort を意味している。
  // その導出値を置き換えるなら予算も取り除かなければならない。そうしないとリクエストが
  // 矛盾する 2 つの指定を持ってしまう。
  // 【補足】例: thinking={enabled, 24576}（≒ high）に effort 'low' を上書きするなら、
  // 予算を消して effort: 'low' だけにする。
  const reasoningBase =
    existing?.thinking?.type === 'enabled'
      ? { ...existing, thinking: undefined }
      : existing;
  const reasoning = foldReasoningEffort(reasoningBase, effort, {
    enableWhenDisabled: true,
  });
  return { ...(gen ?? {}), ...(reasoning ? { reasoning } : {}) };
}

/**
 * Folds a canonical effort into a reasoning block. Effort `'none'` is the
 * compatibility alias for disabled thinking, so it always clears an explicit
 * thinking mode; `enableWhenDisabled` additionally lets a real effort override
 * re-enable thinking that the block had turned off.
 *
 * Single owner of the effort/thinking coupling rule — callers must not restate
 * it, or the two copies will drift.
 *
 * 日本語
 * 正規形の effort を reasoning ブロックに畳み込む。effort `'none'` は思考オフの互換エイリアスなので、
 * 常に明示的な思考モードを消す。`enableWhenDisabled` を指定すると、さらに本物の effort の上書きで、
 * ブロック側がオフにしていた思考を再び有効にできる。
 *
 * effort と thinking の連動ルールの唯一の持ち主 — 呼び出し側でこのルールを書き直してはならない。
 * 書き直すと 2 つのコピーが食い違っていく。
 *
 * 【補足】ケース別の結果:
 * - effort 'none' → 既存の effort/thinking を捨てて enabled: false
 * - effort あり + enableWhenDisabled + 元が思考オフ（または未設定）→ effort を設定し enabled: true
 * - それ以外 → 既存設定を保ったまま effort だけ差し替える（effort undefined なら effort を削除）
 * 第 3 引数 `{ enableWhenDisabled }` は引数オブジェクトの分割代入（名前付き引数の代わり）。
 */
export function foldReasoningEffort(
  reasoning: LlmReasoningConfig | undefined,
  effort: ReasoningEffortLevel | undefined,
  { enableWhenDisabled }: { enableWhenDisabled: boolean },
): LlmReasoningConfig | undefined {
  const existing = reasoning ?? {};
  const { effort: _dropped, ...withoutEffort } = existing;
  if (effort === 'none') {
    return normalizeReasoningConfig({
      ...withoutEffort,
      thinking: undefined,
      enabled: false,
    });
  }
  // Thinking counts as "off" when it was disabled explicitly, or never
  // configured at all — both cases a real effort override may re-enable.
  // 思考は、明示的に無効化された場合と、そもそも何も設定されていない場合に「オフ」とみなす —
  // どちらも本物の effort 上書きで再び有効化してよいケース。
  const thinkingWasOff =
    existing.enabled === false ||
    existing.thinking?.type === 'disabled' ||
    (existing.enabled === undefined && existing.thinking === undefined);
  const shouldReEnable =
    enableWhenDisabled && effort !== undefined && thinkingWasOff;
  return normalizeReasoningConfig({
    ...withoutEffort,
    ...(effort !== undefined ? { effort } : {}),
    ...(shouldReEnable ? { thinking: undefined, enabled: true } : {}),
  });
}

/**
 * Returns a copy of `gen` with the reasoning *effort* removed, keeping only the
 * reasoning extras (enabled/thinking/preserve). Effort is stored canonically
 * elsewhere (e.g. Config.reasoningEffort), so it must not be duplicated here.
 *
 * 日本語
 * `gen` から推論の *effort* だけを取り除き、推論のその他の設定（enabled/thinking/preserve）は
 * 残したコピーを返す。effort は別の場所（例: Config.reasoningEffort）で正として保持されるため、
 * ここで重複して持ってはならない（2 か所にあると食い違いの原因になる）。
 */
export function stripReasoningEffort(
  gen: LlmGenerationConfig | undefined,
): LlmGenerationConfig {
  if (!gen) return {};
  const { reasoning, ...sampling } = gen;
  const result: LlmGenerationConfig = { ...sampling };
  if (reasoning) {
    const { effort: _droppedEffort, ...reasoningExtras } = reasoning;
    if (Object.keys(reasoningExtras).length > 0) {
      result.reasoning = reasoningExtras;
    }
  }
  return result;
}

/** Builds a generation config carrying only a reasoning effort, or undefined. （推論 effort だけを持つ生成設定を作る。effort が不正なら undefined） */
function generationConfigFromEffort(
  rawEffort: unknown,
): LlmGenerationConfig | undefined {
  const effort = parseReasoningEffortLevel(rawEffort);
  if (!effort) return undefined;
  const reasoning = normalizeReasoningConfig({ effort });
  return reasoning ? { reasoning } : undefined;
}

/**
 * Builds a generation config from the legacy flat settings fields, used during
 * migration. `contextWindow` is intentionally NOT part of generation.
 *
 * 日本語
 * 旧形式の平坦な設定フィールドから生成設定を作る。設定の移行（migration）時に使う。
 * `contextWindow` は意図的に生成設定には含めない（モデルの性質であって生成パラメータではないため）。
 */
export function generationConfigFromLegacyFields(fields: {
  reasoningEffort?: unknown;
}): LlmGenerationConfig | undefined {
  return generationConfigFromEffort(fields.reasoningEffort);
}

/**
 * Builds a default generation config from a server model entry's advertised
 * defaults, for example for UI prefill. Request defaults are materialized by
 * buildRemoteChatAskForLoop after applying explicit generation preferences.
 *
 * 日本語
 * サーバーのモデル定義が公開している既定値（default_effort）から既定の生成設定を作る。
 * 例えば UI の初期値表示に使う。リクエスト時の既定値は、明示的な生成設定を適用した後で
 * buildRemoteChatAskForLoop が具体化する。
 */
export function generationConfigFromServerModel(entry: {
  default_effort?: string;
}): LlmGenerationConfig | undefined {
  return generationConfigFromEffort(entry.default_effort);
}

/**
 * Every wire parameter name that carries reasoning state. Kept adjacent to
 * {@link generationConfigFromWireParameters}, the only reader of these keys, so
 * the strip below cannot drift from what the reader consumes.
 *
 * 日本語
 * 推論の状態を運ぶすべての通信パラメータ名。これらのキーを読む唯一の関数
 * {@link generationConfigFromWireParameters} のすぐ近くに置き、下の除去処理
 * （resolveCustomProviderGenerationConfig）が読み取り側と食い違わないようにしている。
 */
const REASONING_WIRE_PARAMETER_KEYS = [
  'reasoning_effort',
  'enable_thinking',
  'reasoning_budget_tokens',
  'thinking_budget',
  'preserve_thinking',
] as const;

/**
 * Reconstructs a generation config from wire `parameters` (reverse of
 * {@link toRemoteWireParameters}). Used as a fallback when a structured
 * `generation` was not carried explicitly.
 *
 * 日本語
 * 通信用の `parameters`（snake_case の平坦なキー）から生成設定を復元する
 * （{@link toRemoteWireParameters} の逆変換）。構造化された `generation` が明示的に
 * 渡されなかった場合のフォールバックとして使う。
 * 【補足】予算は 'reasoning_budget_tokens'（リモート用）を優先し、無ければ 'thinking_budget'
 * （カスタムプロバイダー用）を読む。値の検証は normalizeLlmGenerationConfig に任せる。
 */
export function generationConfigFromWireParameters(
  parameters: Record<string, unknown> | undefined,
): LlmGenerationConfig | undefined {
  if (!parameters) return undefined;
  return normalizeLlmGenerationConfig({
    temperature: parameters['temperature'],
    topP: parameters['top_p'],
    topK: parameters['top_k'],
    maxTokens: parameters['max_tokens'],
    reasoning: {
      effort: parameters['reasoning_effort'],
      enabled: parameters['enable_thinking'],
      budgetTokens:
        parameters['reasoning_budget_tokens'] ?? parameters['thinking_budget'],
      preserve: parameters['preserve_thinking'],
    },
  });
}

/**
 * Resolves the effective generation config for a custom-provider request by
 * layering the model's advertised defaults, a legacy config reconstructed from
 * the flat wire fields, and the structured `request.generation` override. Shared
 * by the OpenAI- and Anthropic-compatible transports so the precedence order
 * stays identical between them.
 *
 * 日本語
 * カスタムプロバイダー向けリクエストの実効的な生成設定を求める。次の順に重ねる（後ほど優先）:
 * 1. モデルが公開している既定値（generationDefaults）
 * 2. 平坦な通信用フィールドから復元した旧形式の設定
 * 3. 構造化された `request.generation` による上書き
 * OpenAI 互換と Anthropic 互換の両トランスポートで共有し、優先順位が両者で同一に保たれるようにする。
 */
export function resolveCustomProviderGenerationConfig(
  request: {
    parameters?: Record<string, unknown>;
    temperature?: number;
    max_tokens?: number;
    reasoningEffort?: ReasoningEffortLevel;
    generation?: LlmGenerationConfig;
  },
  generationDefaults: LlmGenerationConfig | undefined,
): LlmGenerationConfig | undefined {
  // A structured reasoning block is authoritative. In particular, a
  // request may carry a compatibility effort derived from a fixed budget on
  // the flat request fields; custom provider transports must not mistake that value
  // for an explicitly configured effort.
  // 構造化された reasoning ブロックがあればそれが正（authoritative）。特に、リクエストの
  // 平坦なフィールドには固定予算から導出した互換用の effort が載っていることがあり、
  // カスタムプロバイダーのトランスポートはその値を明示的に設定された effort と誤認してはならない。
  // 【補足】そのため構造化 reasoning があるときは、parameters のコピーから推論系キー
  // （REASONING_WIRE_PARAMETER_KEYS）を削除し、request.reasoningEffort も使わない。
  // 元の request.parameters は変更しない（コピーしてから delete する）。
  const hasStructuredReasoning = request.generation?.reasoning !== undefined;
  let legacyParameters = request.parameters;
  if (hasStructuredReasoning && legacyParameters) {
    legacyParameters = { ...legacyParameters };
    for (const key of REASONING_WIRE_PARAMETER_KEYS) {
      delete legacyParameters[key];
    }
  }
  const legacyGeneration = generationConfigFromWireParameters({
    ...legacyParameters,
    ...(request.temperature !== undefined
      ? { temperature: request.temperature }
      : {}),
    ...(request.max_tokens !== undefined
      ? { max_tokens: request.max_tokens }
      : {}),
    ...(!hasStructuredReasoning && request.reasoningEffort !== undefined
      ? { reasoning_effort: request.reasoningEffort }
      : {}),
  });
  return mergeLlmGenerationConfigs(
    generationDefaults,
    legacyGeneration,
    request.generation,
  );
}

/**
 * Shared wire projection for generation configs. Sampling and reasoning fields
 * map to identical wire keys across transports; only the reasoning-budget key
 * differs (`reasoning_budget_tokens` for the remote server vs `thinking_budget`
 * for custom providers). Undefined fields are omitted.
 *
 * 日本語
 * 生成設定を通信用フィールドへ投影する共通処理。サンプリング系と推論系のフィールドは
 * トランスポート間で同じキーに対応し、推論予算のキーだけが異なる（リモートサーバーは
 * `reasoning_budget_tokens`、カスタムプロバイダーは `thinking_budget`）。undefined の
 * フィールドは出力しない。
 *
 * 【補足】deriveEffortFromBudget は reasoningEffortOf() にそのまま渡すほか、'adaptive' 時に
 * enable_thinking: true を出すかにも影響する（リモート用 true、カスタムプロバイダー用 false）。
 */
function projectWireFields(
  gen: LlmGenerationConfig | undefined,
  budgetKey: string,
  deriveEffortFromBudget: boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const normalized = normalizeLlmGenerationConfig(gen);
  if (!normalized) return out;
  if (normalized.temperature !== undefined)
    out['temperature'] = normalized.temperature;
  if (normalized.topP !== undefined) out['top_p'] = normalized.topP;
  if (normalized.topK !== undefined) out['top_k'] = normalized.topK;
  if (normalized.maxTokens !== undefined)
    out['max_tokens'] = normalized.maxTokens;

  const r = normalized.reasoning;
  if (r) {
    const effort = reasoningEffortOf(r, deriveEffortFromBudget);
    if (effort) out['reasoning_effort'] = effort;
    // `normalizeReasoningConfig` never emits `enabled` alongside `thinking`, so
    // exactly one of these cases applies.
    // `normalizeReasoningConfig` は `thinking` と同時に `enabled` を出力しないので、
    // 以下のケースのうちちょうど 1 つだけが当てはまる。
    // 【補足】case 'enabled' の中で r.thinking.budgetTokens に型エラーなくアクセスできるのは、
    // switch で type が絞り込まれる（判別共用体の narrowing）ため。
    switch (r.thinking?.type) {
      case 'disabled':
        out['enable_thinking'] = false;
        break;
      case 'adaptive':
        if (deriveEffortFromBudget) out['enable_thinking'] = true;
        break;
      case 'enabled':
        out['enable_thinking'] = true;
        out[budgetKey] = r.thinking.budgetTokens;
        break;
      default:
        if (r.enabled !== undefined) out['enable_thinking'] = r.enabled;
    }
    if (r.preserve !== undefined) out['preserve_thinking'] = r.preserve;
  }
  return out;
}

/**
 * Projects a generation config to the remote chat wire parameter names
 * (used by the Legacy transport). Undefined fields are omitted.
 *
 * 日本語
 * 生成設定をリモートチャットの通信パラメータ名へ投影する（Legacy トランスポートが使用）。
 * undefined のフィールドは出力しない。
 */
export function toRemoteWireParameters(
  gen: LlmGenerationConfig | undefined,
): Record<string, unknown> {
  return projectWireFields(gen, 'reasoning_budget_tokens', true);
}

/**
 * Projects a generation config to custom-provider (OpenAI-compatible) wire
 * field names. Undefined fields are omitted so callers can merge over
 * provider-configured defaults.
 *
 * 日本語
 * 生成設定をカスタムプロバイダー（OpenAI 互換）の通信用フィールド名へ投影する。
 * undefined のフィールドは出力しないので、呼び出し側はプロバイダー設定の既定値の上に
 * そのまま重ねて（マージして）使える。
 */
export function toCustomProviderWireFields(
  gen: LlmGenerationConfig | undefined,
): CustomProviderWireGenerationFields {
  return projectWireFields(
    gen,
    'thinking_budget',
    false,
  ) as CustomProviderWireGenerationFields;
}
