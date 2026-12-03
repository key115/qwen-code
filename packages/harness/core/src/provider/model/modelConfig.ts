/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Model, ModelConfig } from './model.js';

export type { ModelConfig } from './model.js';

// 【補足】このファイルの役割: ModelConfig（推論設定）の合成・補正・検証を行う純粋関数群。
// - mergeModelConfig: 複数の設定を「後勝ち」で重ねる（セッション設定 + リクエスト上書きなど）。
// - resolveSelectedModelConfig: 選ばれたモデルの能力に合わせて設定を合法な値へ補正し、既定値を補う。
// - findUnsupportedModelConfig / assertModelConfigSupported: ユーザー設定を保存する前の検証。
// 主な呼び出し元: provider/impl/modelProviderManager.ts（選択結果の確定）、
// provider/impl/sessionModelSelector.ts（セッション単位の設定合成）。

/** 后者覆盖前者；reasoning、sampling 按子字段合并，缺省字段不擦除下层。 （後の引数が前を上書きする。reasoning・sampling などはサブフィールド単位でマージし、未指定（undefined）のフィールドは下の層の値を消さない） */
// 【補足】例: merge({reasoning:{effort:'high', preserve:true}}, {reasoning:{effort:'low'}})
//   → {reasoning:{effort:'low', preserve:true}}。オブジェクトのスプレッド構文 `{...a, ...b}` は
//   浅いコピーで b が a を上書きするため、ネストしたフィールドは個別にスプレッドしている。
export function mergeModelConfig(
  ...configs: ReadonlyArray<ModelConfig | undefined>
): ModelConfig {
  let merged: ModelConfig = {};
  for (const config of configs) {
    if (!config) continue;
    const { reasoning, context, sampling, ...rest } = config;
    merged = {
      ...merged,
      ...withoutUndefined(rest),
      ...(reasoning
        ? { reasoning: { ...merged.reasoning, ...withoutUndefined(reasoning) } }
        : {}),
      ...(context
        ? { context: { ...merged.context, ...withoutUndefined(context) } }
        : {}),
      ...(sampling
        ? { sampling: { ...merged.sampling, ...withoutUndefined(sampling) } }
        : {}),
    };
  }
  return merged;
}

/**
 * 按所选模型能力把配置修正为合法值，并补齐 effort / contextWindow 默认。
 * effort 'none' 视为显式关闭思考，始终放行；sampling 无能力元数据，原样透传。
 *
 * 日本語
 * 選択されたモデルの能力に合わせて設定を合法な値へ補正し、effort / contextWindow の既定値を補う。
 * effort 'none' は「思考を明示的に無効化」とみなし常に許可する。sampling は能力メタデータが
 * 無いので、そのまま素通しする。
 *
 * 【補足】決定ルール:
 * 1. effort: モデルが推論非対応なら 'none'。要求が 'none' なら 'none'。それ以外は
 *    「要求値 → モデル既定値 → 'medium'」の順に、supportedEfforts に含まれる最初の値（無ければ undefined）。
 * 2. contextWindow: 「要求値 → モデル既定値」の順に、正の安全整数かつ宣言済み段階に一致
 *    （段階が無ければ maxContextTokens 以下）する最初の値。どれも不適なら最大段階（または maxContextTokens）。
 * 3. maxOutputTokens: 要求値をモデルの上限で頭打ちにする。
 * 4. thinking は推論対応モデルのときだけ残す。
 */
export function resolveSelectedModelConfig(
  model: Model,
  preferences: ModelConfig = {},
): ModelConfig {
  const reasoning = model.capabilities.reasoning;
  const efforts = reasoning.supportedEfforts;
  const requested = preferences.reasoning?.effort;
  const effort = !reasoning.supported
    ? 'none'
    : requested === 'none'
      ? 'none'
      : [
          requested,
          model.defaultModelConfig?.reasoning?.effort,
          'medium' as const,
        ].find((value) => value !== undefined && efforts.includes(value));
  const windows = model.capabilities.contextWindows
    .map(({ tokens }) => tokens)
    .filter((window) => Number.isSafeInteger(window) && window > 0);
  const window = [
    preferences.context?.contextWindow,
    model.defaultModelConfig?.context?.contextWindow,
  ].find(
    (value) =>
      value !== undefined &&
      Number.isSafeInteger(value) &&
      value > 0 &&
      (windows.length > 0
        ? windows.includes(value)
        : value <= model.limits.maxContextTokens),
  );
  const outputLimit = model.limits.maxOutputTokens;
  const maxOutputTokens =
    preferences.context?.maxOutputTokens !== undefined && outputLimit !== undefined
      ? Math.min(preferences.context.maxOutputTokens, outputLimit)
      : preferences.context?.maxOutputTokens;
  const thinking = reasoning.supported
    ? preferences.reasoning?.thinking
    : undefined;
  const preserve = preferences.reasoning?.preserve;
  return {
    reasoning: {
      ...(effort !== undefined ? { effort } : {}),
      ...(thinking !== undefined ? { thinking } : {}),
      ...(preserve !== undefined ? { preserve } : {}),
    },
    context: {
      contextWindow:
        window ??
        (windows.length > 0
          ? Math.max(...windows)
          : model.limits.maxContextTokens),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    },
    ...(preferences.sampling ? { sampling: preferences.sampling } : {}),
  };
}

/**
 * 偏好写入前按模型能力校验：effort 须在 supportedEfforts 内（'none' 与选模修正一致，始终放行），
 * contextWindow 须是声明档位之一（无档位时不超过 maxContextTokens）。显式 undefined 表示清除，
 * 不校验；其余字段没有能力元数据，原样放行。返回首个不支持字段的说明，全部支持时返回 undefined。
 *
 * 日本語
 * ユーザー設定（preferences）を書き込む前にモデル能力で検証する。effort は supportedEfforts に
 * 含まれる必要がある（'none' は選択時の補正と同様に常に許可）。contextWindow は宣言済みの段階の
 * いずれかである必要がある（段階が無いときは maxContextTokens 以下）。明示的な undefined は
 * 「クリア」を意味するので検証しない。その他のフィールドは能力メタデータが無いのでそのまま許可。
 * 最初に見つかった非対応フィールドの説明文を返し、すべて対応していれば undefined を返す。
 * 【補足】resolveSelectedModelConfig() は不正値を黙って補正するが、こちらは保存時に不正値を拒否するための関数。
 */
export function findUnsupportedModelConfig(
  model: Model,
  patch: ModelConfig,
): string | undefined {
  const effort = patch.reasoning?.effort;
  if (
    effort !== undefined &&
    effort !== 'none' &&
    !model.capabilities.reasoning.supportedEfforts.includes(effort)
  ) {
    return `Model '${model.key}' does not support reasoning effort '${effort}'.`;
  }
  const window = patch.context?.contextWindow;
  if (window === undefined) return undefined;
  const windows = model.capabilities.contextWindows.map(({ tokens }) => tokens);
  const supported =
    Number.isSafeInteger(window) &&
    window > 0 &&
    (windows.length > 0
      ? windows.includes(window)
      : window <= model.limits.maxContextTokens);
  return supported
    ? undefined
    : `Model '${model.key}' does not support context window ${window}.`;
}

/** {@link findUnsupportedModelConfig} 的写入侧门禁：不支持时抛错。 （書き込み側のゲート。非対応なら例外を投げる） */
export function assertModelConfigSupported(
  model: Model,
  patch: ModelConfig,
): void {
  const reason = findUnsupportedModelConfig(model, patch);
  if (reason !== undefined) throw new Error(reason);
}

// 【補足】値が undefined のプロパティを取り除いたコピーを返す。スプレッドで上書きする際に
// `{effort: undefined}` が下の層の値を消してしまうのを防ぐため。
function withoutUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as Partial<T>;
}
