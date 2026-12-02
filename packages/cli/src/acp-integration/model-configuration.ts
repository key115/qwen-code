/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP セッションで公開する「推論強度（reasoning effort / 思考の強さ）」の
// 設定項目を扱う。具体的には:
// - モデルごとに選べる推論強度の段階（low / medium / high / xhigh / max）や、思考のオン/オフのみか
//   （toggleOnly）、思考を無効化できるか（canDisable）を決める（組み込み表 MODEL_CONFIGURATIONS・
//   GPT 系の組み込み能力・設定ファイルの capabilities.reasoning の順に参照）。
// - クライアント（IDE/WebShell）に見せる ACP の SessionConfigOption（選択肢 UI）を組み立てる。
// - ユーザーの選択（ReasoningSelection）を ContentGeneratorConfig.reasoning に反映する。
// - samplingParams / extra_body に直接書かれた reasoning_effort 等の「上書き設定」を検出・解釈する。
// 主な呼び出し元: packages/cli/src/acp-integration/acpAgent.ts、session/Session.ts、
// packages/cli/src/serve/workspace-providers-status.ts、packages/cli/src/ui/commands/effort-command.ts
// （getReasoningEffortsForConfig）、packages/cli/src/ui/hooks/useStatusLine.ts（getReasoningForDisplay）。
import { normalizeReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import {
  resolveModelPreferenceReasoning,
  type ModelPreference,
} from '@qwen-code/qwen-code-core/models/model-preferences.js';
import {
  parseModelReasoningCapabilities,
  REASONING_EFFORT_TIERS,
  getGptReasoningCapabilities,
  isReasoningEffortPlaceholder,
  isOpenRouterHostname,
  clampReasoningEffort,
  reasoningEffortsForCapability,
  type Config,
  type ContentGeneratorConfig,
  type ReasoningEffort,
} from '@qwen-code/qwen-code-core';
import {
  resolveReasoningForModel,
  getEffectiveReasoning,
  hasOpenRouterReasoningEffortOverride,
  type ReasoningProfile,
  type ResolvedReasoning,
} from '@qwen-code/qwen-code-core/core/reasoning-overrides.js';
import { getBuiltinKimiK3Reasoning } from '@qwen-code/qwen-code-core/core/kimi-reasoning.js';
import {
  getBuiltinDeepSeekReasoning,
  getDeepSeekReasoningState,
} from '@qwen-code/qwen-code-core/core/deepseek-reasoning.js';
import { getRequestModel } from '@qwen-code/qwen-code-core/core/request-model.js';
import { isTieredEffortQwenPrefix } from '@qwen-code/qwen-code-core/core/modalityDefaults.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import type { LoadedSettings } from '../config/settings.js';
import { ACP_ROUTE_ID_PREFIX } from '../utils/acpModelUtils.js';

// 【補足】モデルの推論能力の型。2 通りのどちらか（判別可能なユニオン型）に、任意の profile
// （推論パラメータの送り方の種類）を交差型 `&` で足したもの。
// - toggleOnly: true … 思考のオン/オフだけを切り替えられる（段階は選べない）。
// - それ以外 … efforts（選べる段階）・defaultEffort（既定段階）・defaultEnabled（既定で思考を有効にするか）を持つ。
// canDisable?: false は「思考を無効化できない」ことを表す（指定しなければ無効化可能）。
export type ModelReasoningConfiguration = (
  | {
      readonly thinking: true;
      readonly toggleOnly: true;
      readonly canDisable?: false;
    }
  | {
      readonly thinking: true;
      readonly toggleOnly?: false;
      readonly efforts: readonly ReasoningEffort[];
      readonly defaultEffort?: ReasoningEffort;
      readonly defaultEnabled?: boolean;
      readonly canDisable?: false;
    }
) & { readonly profile?: ReasoningProfile };

// 【補足】Qwen モデルの組み込み推論能力表（モデル ID の完全一致で引く）。
// qwen3.5〜3.7 系はオン/オフのみ、qwen3.8 系と qwen4-max は段階選択に対応する。
const MODEL_CONFIGURATIONS: Readonly<
  Record<string, { readonly reasoning?: ModelReasoningConfiguration }>
> = {
  'qwen3.5-plus': {
    reasoning: {
      thinking: true,
      toggleOnly: true,
    },
  },
  'qwen3.6-plus': {
    reasoning: {
      thinking: true,
      toggleOnly: true,
    },
  },
  'qwen3.6-flash': {
    reasoning: {
      thinking: true,
      toggleOnly: true,
    },
  },
  'qwen3.7-plus': {
    reasoning: {
      thinking: true,
      toggleOnly: true,
    },
  },
  'qwen3.7-max': {
    reasoning: {
      thinking: true,
      toggleOnly: true,
    },
  },
  'qwen3.8-max': {
    reasoning: {
      thinking: true,
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    },
  },
  'qwen3.8-flash': {
    reasoning: {
      thinking: true,
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    },
  },
  'qwen4-max': {
    reasoning: {
      thinking: true,
      efforts: ['low', 'high', 'xhigh'],
      defaultEffort: 'high',
    },
  },
};

// 【補足】段階以外の特別な選択値: 'default' は「モデル/プロバイダーの既定に任せる」、'none' は「思考を無効化」。
// ReasoningSelection はユーザーが選べる値全体（段階 | 'none' | 'default'）のユニオン型。
// `typeof REASONING_EFFORT_NONE` は定数の値そのもの（'none'）をリテラル型として使う書き方。
export const REASONING_EFFORT_DEFAULT = 'default';
export const REASONING_EFFORT_NONE = 'none';

export type ReasoningSelection =
  | ReasoningEffort
  | typeof REASONING_EFFORT_NONE
  | typeof REASONING_EFFORT_DEFAULT;

// 【補足】ACP の session/set_config_option で使う _meta のキー。前者はクライアント（デーモンの HTTP ルート
// packages/cli/src/serve/routes/session.ts で persist: true のとき付与）が「推論強度の選択を永続化してほしい」と
// 要求するフラグ、後者は acpAgent.ts が永続化を行ったことを応答で知らせるフラグ。
export const PERSIST_REASONING_SELECTION_META_KEY =
  'qwenCode/persistReasoningSelection';
export const REASONING_SELECTION_PERSISTED_META_KEY =
  'qwenCode/reasoningSelectionPersisted';

// 【補足】各段階の表示名（選択肢 UI のラベル）。
export const REASONING_EFFORT_NAMES: Record<ReasoningEffort, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

// 【補足】選択肢 UI を組み立てるときの現在状態。enabled: 思考が有効か、effort: 現在の段階、
// thinkingMandatory: 思考を無効化できないか、enableValue / canEnable: 思考を有効化するときに使う値・有効化できるか。
export type ModelReasoningConfigState = {
  enabled?: boolean;
  effort?: ReasoningEffort;
  thinkingMandatory?: boolean;
  enableValue?: typeof REASONING_EFFORT_DEFAULT;
  canEnable?: false;
};

export function getDefaultReasoningConfig(
  config: Config,
  settings: LoadedSettings,
): ContentGeneratorConfig['reasoning'] {
  // Runtime snapshots already include the persisted selection, not its defaults.
  // 実行時スナップショットには永続化された選択が含まれており、既定値ではないので、ここでは使わない。
  // 【補足】この関数は「既定の reasoning 設定」を返す。実行時スナップショットでなければモデルレジストリの
  // 解決済み設定（モデル個別の generationConfig.reasoning）を、無ければ settings の
  // model.generationConfig.reasoning を返す。'default' 選択時の復元値として applyReasoningSelection() に渡される。
  const authType = config.getAuthType?.();
  const model =
    authType && !config.getActiveRuntimeModelSnapshot?.()
      ? config.getResolvedModelConfig?.(
          authType,
          config.getModel(),
          config.getCurrentModelRegistryBaseUrl?.() ?? undefined,
        )
      : undefined;
  if (model) return model.generationConfig.reasoning;
  return (
    settings.merged.model?.generationConfig as
      | Partial<ContentGeneratorConfig>
      | undefined
  )?.reasoning;
}

// 【補足】samplingParams / extra_body に直接書かれた推論パラメータ（フラットな `reasoning_effort` や
// OpenRouter 形式の入れ子 `reasoning: { enabled, effort, max_tokens }`）による「上書き」状態を解釈する。
// 上書きがあれば { enabled, effort, useDefaultEffort, blocksTierChange: true } を返し、無ければ undefined。
// blocksTierChange: true は「設定ファイル側で固定されているので UI から段階を変えられない」ことを示す。
// 対象は GPT 系の組み込み能力を持つモデル、または profile が openai-effort / openai-reasoning のモデルのみ。
// 大まかな判定順:
// 1. OpenRouter 以外でフラットな reasoning_effort が実値なら、それを上書きとして返す
//    （ただし思考必須モデルで 'none' が指定された場合は除外: removedFlatNone）。
// 2. 入れ子の reasoning が無ければ、条件次第で上書きとみなすか undefined を返す。
// 3. OpenRouter でない、または reasoning: null なら「既定の段階で固定」とみなす。
// 4. OpenRouter の入れ子 reasoning から enabled / effort を解釈する。
export function getGptReasoningOverrideState(
  generation: ContentGeneratorConfig,
  configuredReasoning?: ModelReasoningConfiguration,
  config?: Pick<Config, 'getResolvedModelConfig'>,
):
  | {
      enabled: boolean;
      effort?: ReasoningEffort;
      useDefaultEffort: boolean;
      blocksTierChange: true;
    }
  | undefined {
  const model = getRequestModel(generation);
  const capabilities = getGptReasoningCapabilities(model);
  const profile = configuredReasoning?.profile;
  if ((!capabilities && !profile) || generation.reasoning === false) {
    return undefined;
  }
  if (
    profile &&
    profile !== 'openai-effort' &&
    profile !== 'openai-reasoning'
  ) {
    return undefined;
  }
  const reasoning = getModelConfiguration(
    model,
    configuredReasoning,
  )?.reasoning;
  const defaultEnabled =
    !reasoning || reasoning.toggleOnly || reasoning.defaultEnabled !== false;
  const efforts =
    reasoning && !reasoning.toggleOnly
      ? reasoning.efforts
      : (capabilities?.efforts ?? REASONING_EFFORT_TIERS);
  const raw = { ...generation.samplingParams, ...generation.extra_body };
  const flat = raw['reasoning_effort'];
  const nested = raw['reasoning'] as
    | { enabled?: boolean; effort?: unknown; max_tokens?: number }
    | false
    | null
    | undefined;
  const openRouter =
    profile === 'openai-reasoning' || isOpenRouterHostname(generation);
  const removedFlatNone =
    ((model === generation.model && generation.thinkingMandatory === true) ||
      reasoning?.canDisable === false ||
      capabilities?.thinkingMandatory) &&
    flat === REASONING_EFFORT_NONE;
  if (!openRouter && !isReasoningEffortPlaceholder(flat) && !removedFlatNone) {
    const effort = efforts.find((tier) => tier === flat);
    return {
      enabled: flat !== REASONING_EFFORT_NONE,
      ...(effort ? { effort } : {}),
      useDefaultEffort: effort === undefined,
      blocksTierChange: true,
    };
  }
  if (nested === undefined) {
    const suppressedConfiguredTier = openRouter
      ? getBuiltinKimiK3Reasoning({ ...generation, model })
        ? !removedFlatNone &&
          hasOpenRouterReasoningEffortOverride(config, generation, model)
        : !parseModelReasoningCapabilities(configuredReasoning) &&
          !isReasoningEffortPlaceholder(
            generation.samplingParams?.['reasoning_effort'],
          ) &&
          !isReasoningEffortPlaceholder(flat)
      : removedFlatNone;
    const effort = removedFlatNone
      ? undefined
      : efforts.find((tier) => tier === flat);
    return suppressedConfiguredTier
      ? {
          enabled: removedFlatNone
            ? defaultEnabled
            : flat !== REASONING_EFFORT_NONE,
          ...(effort ? { effort } : {}),
          useDefaultEffort: effort === undefined,
          blocksTierChange: true,
        }
      : undefined;
  }
  if (!openRouter || nested === null) {
    return {
      enabled: defaultEnabled,
      useDefaultEffort: true,
      blocksTierChange: true,
    };
  }
  const effort =
    nested === false
      ? undefined
      : efforts.find((tier) => tier === nested.effort);
  const enabled =
    nested === false ||
    nested.enabled === false ||
    nested.effort === REASONING_EFFORT_NONE
      ? false
      : nested.enabled === true ||
          (typeof nested.effort === 'string' && nested.effort.length > 0) ||
          (nested.max_tokens ?? 0) > 0
        ? true
        : defaultEnabled;
  return {
    enabled,
    ...(effort ? { effort } : {}),
    useDefaultEffort: effort === undefined,
    blocksTierChange: true,
  };
}

// 【補足】永続化された選択値（value）から、選択肢 UI 用の状態を復元する。
// profile 付きの段階型、または GPT 系（設定に能力宣言なし）の場合は、選択値をモデルが対応する段階に丸め込む
// （clampReasoningEffort）。未指定・'default'・非対応の選択なら thinkingMandatory だけを返す。
// `||=` は左辺が偽のときだけ右辺を代入する演算子。
export function resolvePersistedReasoningConfigState(
  modelId: string | undefined,
  value: unknown,
  thinkingMandatory = false,
  reasoning?: ModelReasoningConfiguration,
): ModelReasoningConfigState {
  const gptReasoning = getGptReasoningCapabilities(modelId);
  thinkingMandatory ||=
    getModelConfiguration(modelId, reasoning)?.reasoning?.canDisable === false;
  let selection = parseReasoningSelection(value);
  if (
    ((reasoning?.profile && !reasoning.toggleOnly) ||
      (gptReasoning && !parseModelReasoningCapabilities(reasoning))) &&
    selection &&
    selection !== REASONING_EFFORT_NONE &&
    selection !== REASONING_EFFORT_DEFAULT
  ) {
    selection = clampReasoningEffort(
      selection,
      reasoning && !reasoning.toggleOnly
        ? reasoning.efforts
        : gptReasoning!.efforts,
    );
  }
  if (
    !selection ||
    selection === REASONING_EFFORT_DEFAULT ||
    !isReasoningSelectionSupported(
      modelId,
      selection,
      thinkingMandatory,
      reasoning,
    )
  ) {
    return { thinkingMandatory };
  }
  return selection === REASONING_EFFORT_NONE
    ? { enabled: false, thinkingMandatory }
    : { enabled: true, effort: selection, thinkingMandatory };
}

// 【補足】モデルの推論能力を決める。優先順位:
// 1. 設定ファイル由来の能力宣言（parseModelReasoningCapabilities で検証済みのもの）。
//    profile が無く GPT 系の組み込み情報が思考必須なら canDisable: false を付け足す。
// 2. GPT 系の組み込み能力（getGptReasoningCapabilities）。
// 3. 組み込みの Qwen 表 MODEL_CONFIGURATIONS（完全一致）、無ければ段階型 Qwen 接頭辞のフォールバック。
export function getModelConfiguration(
  modelId: string | undefined,
  reasoning?: ModelReasoningConfiguration,
):
  | {
      readonly reasoning?: ModelReasoningConfiguration;
    }
  | undefined {
  const configured = parseModelReasoningCapabilities(reasoning);
  const gpt = getGptReasoningCapabilities(modelId);
  return configured
    ? {
        reasoning:
          !reasoning?.profile && gpt?.thinkingMandatory
            ? { ...configured, canDisable: false }
            : configured,
      }
    : gpt
      ? {
          reasoning: {
            thinking: true,
            efforts: gpt.efforts,
            defaultEffort: gpt.defaultEffort,
            defaultEnabled: gpt.defaultEnabled,
            ...(gpt.thinkingMandatory ? { canDisable: false } : {}),
          },
        }
      : modelId
        ? (MODEL_CONFIGURATIONS[modelId] ??
          (isTieredEffortQwenPrefix(modelId)
            ? tieredQwenManifest(modelId)
            : undefined))
        : undefined;
}

/**
 * Prefix fallback for tiered Qwen ids without an exact manifest row (dated
 * snapshots, `-latest` aliases). Only qwen4-max takes the qwen4-max ladder
 * (low/high/xhigh, default high); other qwen4* routes and the invitation-only
 * latest-series previews keep the stable qwen3.8-max ladder, so existing models
 * retain their shipped effort controls.
 *
 * 日本語
 * 表に完全一致の行が無い段階型 Qwen ID（日付付きスナップショットや `-latest` エイリアス）のための
 * 接頭辞フォールバック。qwen4-max だけが qwen4-max の段階（low/high/xhigh、既定 high）を使い、
 * その他の qwen4* 経路や招待制の latest-series プレビューは安定版の qwen3.8-max の段階を維持する。
 * これにより既存モデルは出荷済みの推論強度の操作をそのまま保つ。
 */
function tieredQwenManifest(
  modelId: string,
): { readonly reasoning?: ModelReasoningConfiguration } | undefined {
  return modelId.toLowerCase().startsWith('qwen4-max')
    ? MODEL_CONFIGURATIONS['qwen4-max']
    : MODEL_CONFIGURATIONS['qwen3.8-max'];
}

/**
 * Routed (opaque) selectors keep their effort controls when the manifest
 * carries a tiered contract for the model: the new Qwen prefixes and the
 * stable tiered family they inherit their ladder from. Toggle-only manifest
 * entries stay on the generic route guard.
 *
 * 日本語
 * 経路指定された（中身が不透明な opaque）セレクターでも、表がそのモデルに段階型の契約を持っていれば
 * 推論強度の操作を残す。対象は新しい Qwen 接頭辞と、それらが段階を継承する安定版の段階型ファミリー。
 * オン/オフのみの表エントリは汎用の経路ガードのまま扱う。
 */
export function hasTieredManifestReasoning(
  modelId: string | undefined,
): boolean {
  if (!modelId) return false;
  if (isTieredEffortQwenPrefix(modelId)) return true;
  const entry = MODEL_CONFIGURATIONS[modelId]?.reasoning;
  return !!entry && !entry.toggleOnly;
}

// 【補足】現在の Config（認証・ベース URL・リクエストモデル）からモデルの推論能力を解決する。
// 実行時スナップショット使用中や ACP 経路 ID（ACP_ROUTE_ID_PREFIX で始まるモデル）の場合は undefined。
// 設定・組み込みの解決（resolveReasoningForModel）で見つからなければ、fallbackToManifest が true のとき
// このファイルの getModelConfiguration()（組み込み表）にフォールバックする。
export function getConfiguredModelReasoning(
  config: Config,
  modelId = config.getModel?.(),
  fallbackToManifest = true,
): ModelReasoningConfiguration | undefined {
  if (
    !modelId ||
    config.getActiveRuntimeModelSnapshot?.() ||
    config.getModel?.().startsWith(ACP_ROUTE_ID_PREFIX)
  ) {
    return undefined;
  }
  const active = config.getContentGeneratorConfig?.();
  const generation = {
    ...active,
    model: active?.model ?? modelId,
    authType: active?.authType ?? config.getAuthType?.(),
    baseUrl:
      active?.baseUrl ?? config.getCurrentModelRegistryBaseUrl?.() ?? undefined,
  };
  const reasoning = resolveReasoningForModel(config, generation, modelId);
  const requestModel = getRequestModel(generation, modelId);
  return (
    reasoning ??
    (fallbackToManifest
      ? getModelConfiguration(requestModel)?.reasoning
      : undefined)
  );
}

export function getReasoningEffortsForConfig(
  config: Config,
): readonly ReasoningEffort[] {
  const modelId = config.getModel?.();
  // One tier rule for `/effort` and a workflow agent's per-call effort, but the
  // lookup must include the built-in tables like the model dialog's controls
  // do: skipping them offered the whole ladder for models whose tiers are
  // already known, and persisted a tier the wire then re-tiered (#17411).
  // `/effort` とワークフローエージェントの呼び出し単位の effort で段階ルールは 1 つだが、参照はモデル選択
  // ダイアログの操作と同じく組み込みの表も含めなければならない。表を飛ばすと、段階が既に分かっている
  // モデルにも全段階を提示してしまい、さらに通信時に別の段階へ丸め直される段階を永続化してしまった（#17411）。
  return reasoningEffortsForCapability(
    getConfiguredModelReasoning(config, modelId),
  );
}

// 【補足】unknown な入力を ReasoningSelection（'none' / 'default' / 既知の段階）に変換する。該当しなければ undefined。
export function parseReasoningSelection(
  value: unknown,
): ReasoningSelection | undefined {
  if (value === REASONING_EFFORT_NONE || value === REASONING_EFFORT_DEFAULT) {
    return value;
  }
  return REASONING_EFFORT_TIERS.find((tier) => tier === value);
}

// 【補足】そのモデルでその選択が有効か。
// - 推論能力が分からない Qwen 系（'qwen*' / 'coder-model'）は一切非対応。
// - 'default' は常に可、'none' は思考を無効化できる場合のみ可。
// - 段階は、能力が分かっていれば段階型でその段階を含む場合のみ可。能力不明（Qwen 以外）なら既知の段階すべて可。
export function isReasoningSelectionSupported(
  modelId: string | undefined,
  selection: ReasoningSelection,
  thinkingMandatory = false,
  configuredReasoning?: ModelReasoningConfiguration,
): boolean {
  if (!modelId) return false;
  const reasoning = getModelConfiguration(
    modelId,
    configuredReasoning,
  )?.reasoning;
  if (!reasoning?.thinking) {
    const normalized = modelId.toLowerCase();
    if (normalized.startsWith('qwen') || normalized === 'coder-model')
      return false;
  }
  if (selection === REASONING_EFFORT_DEFAULT) return true;
  if (selection === REASONING_EFFORT_NONE) {
    return reasoning?.canDisable !== false && !thinkingMandatory;
  }
  return reasoning?.thinking
    ? !reasoning.toggleOnly && reasoning.efforts?.includes(selection) === true
    : REASONING_EFFORT_TIERS.includes(selection);
}

// 【補足】ユーザーが UI で推論強度を選び直す前に、extra_body / samplingParams にある推論系の上書き
// （enable_thinking / reasoning_effort / thinking_budget、DeepSeek なら thinking と reasoning.effort も）を消す。
// GPT 系や、上書きが段階変更をブロックする設定（blocksTierChange）の場合は何も消さずに戻る。
// 元オブジェクトは直接変更せず、コピー（next）を作って差し替える。
// `as const` を付けた配列により source の型が 'extra_body' | 'samplingParams' に絞られ、generation[source] が型安全になる。
export function clearReasoningRequestOverrides(
  generation: ContentGeneratorConfig,
  config?: Pick<Config, 'getResolvedModelConfig'>,
): void {
  const deepSeek = getDeepSeekReasoningState(
    generation,
    resolveReasoningForModel(config, generation),
  );
  if (
    getGptReasoningCapabilities(getRequestModel(generation)) ||
    getGptReasoningOverrideState(
      generation,
      resolveReasoningForModel(config, generation),
      config,
    )?.blocksTierChange
  )
    return;
  for (const source of ['extra_body', 'samplingParams'] as const) {
    const layer = generation[source];
    if (!layer) continue;
    const next = { ...layer };
    delete next['enable_thinking'];
    delete next['reasoning_effort'];
    delete next['thinking_budget'];
    if (deepSeek) {
      delete next['thinking'];
      const reasoning = next['reasoning'];
      if (
        reasoning &&
        typeof reasoning === 'object' &&
        !Array.isArray(reasoning)
      ) {
        // 【補足】分割代入の残余（rest）構文で effort だけを取り除く。残りが空なら reasoning 自体を削除する。
        const { effort: _effort, ...rest } = reasoning as Record<
          string,
          unknown
        >;
        if (Object.keys(rest).length) next['reasoning'] = rest;
        else delete next['reasoning'];
      }
    }
    generation[source] = next;
  }
}

// 【補足】ユーザーの選択を ContentGeneratorConfig.reasoning に反映する。
// - 'none': reasoning = false（思考を無効化）。
// - 'default': defaultReasoning があればそれに戻す。無ければ既存の reasoning から effort だけを外す。
// - 段階: 既存の reasoning（無ければ defaultReasoning）に effort を設定する。
// 反映先は現在の生成設定（live）と、モデル切り替え時に再構築に使われる ModelsConfig 側の設定の両方
// （同一オブジェクトなら 1 回だけ）。DeepSeek の組み込み推論では、設定の由来（sources）情報も
// 'none' なら「プログラムによる指定」として記録し、それ以外なら削除する。
export function applyReasoningSelection(
  config: Config,
  selection: ReasoningSelection,
  defaultReasoning?: ContentGeneratorConfig['reasoning'],
): void {
  const apply = (
    generation: Partial<ContentGeneratorConfig> | undefined,
  ): void => {
    if (!generation) return;
    if (selection === REASONING_EFFORT_NONE) {
      generation.reasoning = false;
      return;
    }
    if (selection === REASONING_EFFORT_DEFAULT) {
      if (defaultReasoning !== undefined) {
        generation.reasoning = defaultReasoning
          ? { ...defaultReasoning }
          : false;
        return;
      }
      if (!generation.reasoning) {
        generation.reasoning = undefined;
        return;
      }
      const next = { ...generation.reasoning };
      delete next.effort;
      generation.reasoning = Object.keys(next).length > 0 ? next : undefined;
      return;
    }
    generation.reasoning = {
      ...(generation.reasoning || defaultReasoning || {}),
      effort: selection,
    };
  };

  const live = config.getContentGeneratorConfig?.();
  apply(live);
  const modelsConfig = config.getModelsConfig?.();
  const rebuildable = modelsConfig?.getGenerationConfig?.();
  if (rebuildable !== live) apply(rebuildable);
  if (
    live &&
    getBuiltinDeepSeekReasoning({ ...live, model: getRequestModel(live) })
  ) {
    for (const sources of [
      config.getContentGeneratorConfigSources?.(),
      modelsConfig?.getGenerationConfigSources?.(),
    ]) {
      if (!sources) continue;
      if (selection === REASONING_EFFORT_NONE) {
        sources['reasoning'] = {
          kind: 'programmatic',
          detail: 'reasoning selection',
        };
      } else {
        delete sources['reasoning'];
      }
    }
  }
}

// 【補足】ACP クライアントに見せる「Reasoning effort」選択肢（SessionConfigOption, type: 'select'）を組み立てる。
// 1. モデルの推論能力が無ければ undefined（選択肢を出さない）。
// 2. 無効化可否・有効状態・現在の段階（必要なら対応段階に丸め込み）から currentValue を決める。
// 3. 選択肢: 無効化可能なら 'Thinking off'、toggleOnly なら 'Thinking on'、段階型なら
//    （既定段階が無いときだけ）'Default' と各段階。
// 4. _meta['qwenCode/reasoning'] に toggleOnly / thinkingMandatory / defaultEffort などの補助情報を載せ、
//    クライアント側の表示制御に使わせる。
export function buildModelReasoningConfigOption(
  modelId: string | undefined,
  state: ModelReasoningConfigState = {},
  configuredReasoning?: ModelReasoningConfiguration,
): SessionConfigOption | undefined {
  const reasoning = getModelConfiguration(
    modelId,
    configuredReasoning,
  )?.reasoning;
  if (!reasoning?.thinking) return undefined;
  const canDisable =
    reasoning.canDisable !== false && state.thinkingMandatory !== true;
  const enabled =
    state.enabled ??
    (state.effort !== undefined ||
      reasoning.toggleOnly ||
      reasoning.defaultEnabled !== false);
  const effort =
    state.effort &&
    !reasoning.toggleOnly &&
    (configuredReasoning?.profile ||
      (getGptReasoningCapabilities(modelId) &&
        !parseModelReasoningCapabilities(configuredReasoning)))
      ? clampReasoningEffort(state.effort, reasoning.efforts)
      : state.effort;
  const currentValue =
    !enabled && canDisable
      ? REASONING_EFFORT_NONE
      : reasoning.toggleOnly
        ? REASONING_EFFORT_DEFAULT
        : (reasoning.efforts.find((candidate) => candidate === effort) ??
          reasoning.defaultEffort ??
          REASONING_EFFORT_DEFAULT);

  return {
    id: 'reasoning_effort',
    name: 'Reasoning effort',
    description: `Thinking and reasoning effort for ${modelId}`,
    category: 'thought_level',
    type: 'select',
    currentValue,
    options: [
      ...(canDisable
        ? [
            {
              value: REASONING_EFFORT_NONE,
              name: 'Thinking off',
              description: 'Disable thinking for this session',
            },
          ]
        : []),
      ...(reasoning.toggleOnly
        ? [
            {
              value: REASONING_EFFORT_DEFAULT,
              name: 'Thinking on',
              description: 'Use the model or provider thinking default',
            },
          ]
        : [
            ...(reasoning.defaultEffort
              ? []
              : [
                  {
                    value: REASONING_EFFORT_DEFAULT,
                    name: 'Default',
                    description: 'Use the model or provider default',
                  },
                ]),
            ...reasoning.efforts.map((effort) => ({
              value: effort,
              name: REASONING_EFFORT_NAMES[effort],
              description: 'Apply this effort to the next request',
            })),
          ]),
    ],
    _meta: {
      'qwenCode/reasoning': reasoning.toggleOnly
        ? {
            toggleOnly: true,
            ...(state.canEnable === false ? { canEnable: false } : {}),
            ...(canDisable ? {} : { thinkingMandatory: true }),
          }
        : {
            ...(state.enableValue ? { enableValue: state.enableValue } : {}),
            ...(state.canEnable === false ? { canEnable: false } : {}),
            ...(reasoning.defaultEffort
              ? { defaultEffort: reasoning.defaultEffort }
              : {}),
            ...(canDisable ? {} : { thinkingMandatory: true }),
          },
    },
  };
}

// 【補足】生成設定（generation）の上書き状態も考慮した選択肢のプレビューを返す（配列 1 要素 or undefined）。
// - profile 付きで「有効・既定段階」の上書きがあるなら、選択肢を出さない。
// - 上書きがあれば enabled / effort を上書き値で置き換える。
// - reasoning を外した状態でも上書きが段階変更をブロックするなら、有効化時の値（enableValue）か
//   有効化不可（canEnable: false）を付ける。
export function buildModelReasoningConfigPreview(
  modelId: string | undefined,
  state: ModelReasoningConfigState = {},
  configuredReasoning?: ModelReasoningConfiguration,
  generation?: ContentGeneratorConfig,
): SessionConfigOption[] | undefined {
  const reasoning = getModelConfiguration(
    modelId,
    configuredReasoning,
  )?.reasoning;
  if (!reasoning?.thinking) return undefined;
  const effectiveReasoning =
    state.enabled === false
      ? false
      : state.enabled === true
        ? { effort: state.effort }
        : generation?.reasoning;
  const override =
    generation &&
    getGptReasoningOverrideState(
      {
        ...generation,
        reasoning: effectiveReasoning,
      },
      configuredReasoning,
    );
  if (
    configuredReasoning?.profile &&
    override?.enabled &&
    override.useDefaultEffort
  ) {
    return undefined;
  }
  const enableOverride =
    generation &&
    getGptReasoningOverrideState(
      { ...generation, reasoning: undefined },
      configuredReasoning,
    );
  const option = buildModelReasoningConfigOption(
    modelId,
    {
      ...state,
      ...(override
        ? {
            enabled: override.enabled,
            effort: override.useDefaultEffort ? undefined : override.effort,
          }
        : {}),
      ...(enableOverride?.blocksTierChange
        ? {
            ...(effectiveReasoning === false ? { enabled: false } : {}),
            ...(enableOverride.enabled && generation?.reasoning !== false
              ? { enableValue: REASONING_EFFORT_DEFAULT }
              : { canEnable: false as const }),
          }
        : {}),
    },
    configuredReasoning,
  );
  return option ? [option] : undefined;
}

// 【補足】特定のモデル経路（generation）についての選択肢プレビューを作る。主な流れ:
// 1. 解決済みの推論能力が無ければ、段階型 Qwen の組み込み表で代用する（qwenManifest）。
// 2. 不透明な経路（opaqueRoute）で、サブスクリプション以外・profile も組み込み表も DeepSeek 状態も無いなら出さない。
// 3. モデルの好み設定（preference）があれば、それを generation.reasoning に反映し、selection は使わない。
// 4. 選択が無い/非対応なら DeepSeek の状態を補完し、buildModelReasoningConfigPreview() に委ねる。
// 呼び出し元: acpAgent.ts、packages/cli/src/serve/workspace-providers-status.ts。
export function buildModelReasoningRoutePreview(
  generation: ContentGeneratorConfig,
  reasoning: ResolvedReasoning | undefined,
  selection: unknown,
  opaqueRoute = false,
  preference?: ModelPreference['reasoning'],
): SessionConfigOption[] | undefined {
  const model = getRequestModel(generation);
  const thinkingMandatory =
    model === generation.model && generation.thinkingMandatory === true;
  const qwenManifest =
    reasoning === undefined && hasTieredManifestReasoning(model)
      ? (getModelConfiguration(model)?.reasoning as
          | ResolvedReasoning
          | undefined)
      : undefined;
  const routeReasoning = reasoning ?? qwenManifest;
  if (
    opaqueRoute &&
    generation.authType !== AuthType.QWEN_SUBSCRIPTION &&
    !routeReasoning?.profile &&
    !qwenManifest &&
    !getDeepSeekReasoningState(generation, routeReasoning)
  )
    return undefined;
  if (preference) {
    const capability = getModelConfiguration(model, routeReasoning)?.reasoning;
    generation = {
      ...generation,
      reasoning: resolveModelPreferenceReasoning(
        generation.reasoning,
        preference,
        selection === REASONING_EFFORT_NONE
          ? selection
          : normalizeReasoningEffort(
              typeof selection === 'string' ? selection : undefined,
            ),
        !thinkingMandatory && capability?.canDisable !== false,
        routeReasoning ?? getGptReasoningCapabilities(model),
      ),
    };
    selection = undefined;
  }
  const parsedSelection = parseReasoningSelection(selection);
  const usesConfiguredState =
    !parsedSelection ||
    parsedSelection === REASONING_EFFORT_DEFAULT ||
    !isReasoningSelectionSupported(
      model,
      parsedSelection,
      thinkingMandatory,
      routeReasoning,
    );
  const deepSeekState = usesConfiguredState
    ? getDeepSeekReasoningState(
        {
          ...generation,
          ...(parsedSelection &&
          parsedSelection !== REASONING_EFFORT_DEFAULT &&
          parsedSelection !== REASONING_EFFORT_NONE &&
          generation.reasoning !== false
            ? {
                reasoning: { ...generation.reasoning, effort: parsedSelection },
              }
            : {}),
        },
        routeReasoning,
      )
    : undefined;
  return buildModelReasoningConfigPreview(
    model,
    {
      enabled: generation.reasoning === false ? false : undefined,
      effort: generation.reasoning ? generation.reasoning.effort : undefined,
      ...resolvePersistedReasoningConfigState(
        model,
        selection,
        thinkingMandatory,
        routeReasoning,
      ),
      ...deepSeekState,
    },
    routeReasoning,
    generation,
  );
}

// 【補足】ステータスライン等に表示する実効の reasoning を返す（packages/cli/src/ui/hooks/useStatusLine.ts から呼ばれる）。
// 優先順: 推論能力が未解決ならそのまま → DeepSeek の状態 → GPT 系の上書き状態 → /effort の上書きがあれば
// 生成設定の値 → それ以外は getEffectiveReasoning() による実効値。false は「思考無効」を表す。
export function getReasoningForDisplay(
  config: Config,
  generation: ContentGeneratorConfig,
) {
  const resolved = resolveReasoningForModel(config, generation);
  if (!resolved) return generation.reasoning;
  const deepSeek = getDeepSeekReasoningState(generation, resolved);
  if (deepSeek) return deepSeek.enabled ? { effort: deepSeek.effort } : false;
  const override = getGptReasoningOverrideState(generation, resolved, config);
  if (override) return override.enabled ? { effort: override.effort } : false;
  if (config.getReasoningEffortOverride?.()) return generation.reasoning;
  return getEffectiveReasoning(generation, resolved);
}
