/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「モデル設定パネル」（推論強度 effort とコンテキストウィンドウ context window を
// 1 画面で調整するダイアログ）の共通処理。/effort（effortCommand.ts）と /context-window（contextWindowCommand.ts）が共用する。
// 主な関数:
//   - getCurrentModelOptionsModel() … 現在のモデルの能力情報（対応する強度・ウィンドウサイズ）をパネル用の形で取得
//   - createModelOptionsDialog()    … ModelOptionsSelector（components/ModelSelector.tsx）ダイアログを作る
//   - applyModelOptionsFromPanel()  … パネルで選んだ値を適用・保存し、実際に変わった項目だけを報告する
// モデル情報の出どころは 2 系統ある: セッション経由（sessionHandle。リモートのワーカーが持つモデル目録）と、
// ローカルの Config のモデルプロバイダー管理（ModelProviderManager）。

import React from 'react';
import {
  QODER_PROVIDER_ID,
  getErrorMessage,
  isCustomProviderModel,
  parseContextWindowConfig,
  parseReasoningEffortLevel,
  runLogger,
  tokenLimit,
  type Model,
  type ReasoningEffortLevel,
} from '@qwen-code/core';
import { createLocalCommandResultItem } from '../utils/localCommandResult.js';
import { setModelPreference } from '../../utils/modelPreference.js';
import {
  type EffortCapableModel,
  ModelOptionsSelector,
} from '../components/ModelSelector.js';
import type { SessionModelInfo } from '../../session/sessionModels.js';
import {
  formatContextWindowValueLabel,
  getModelContextWindows,
  type ContextWindowCapableModel,
} from '../utils/contextWindow.js';
import {
  formatEffortInline,
  getModelEfforts,
} from '../utils/reasoningEffort.js';
import {
  type CommandContext,
  type OpenCustomDialogActionReturn,
} from './types.js';

// 【補足】パネルを開いたとき最初にフォーカスする行。/effort なら 'effort'、/context-window なら 'context-window'。
export type ModelOptionsFocusKey = 'context-window' | 'effort';

// 【補足】パネルが扱うモデル情報。3 つの型を & で合成した交差型で、推論強度・有効フラグ・
// 設定保存用の Model オブジェクト（preferenceModel）・コンテキストウィンドウの情報をまとめて持つ。

export type CurrentModelOptionsModel = EffortCapableModel & {
  enable?: boolean;
  preferenceModel?: Model;
} & ContextWindowCapableModel;

// 【補足】セッションのモデル一覧から、ID・値・表示名のいずれかで一致するモデルを探す（完全一致を優先し、次に大文字小文字無視）。
function findSessionModel(
  models: readonly SessionModelInfo[] | undefined,
  modelName: string,
): SessionModelInfo | undefined {
  if (!models) return undefined;
  const normalizedName = modelName.toLowerCase();
  return models.find(
    (model) =>
      model.modelId === modelName ||
      model.value === modelName ||
      model.displayName === modelName ||
      model.modelId.toLowerCase() === normalizedName ||
      model.value?.toLowerCase() === normalizedName ||
      model.displayName.toLowerCase() === normalizedName,
  );
}

// 【補足】セッション（リモート側）が報告するモデル情報 SessionModelInfo を、パネル用の CurrentModelOptionsModel に変換する。
// 設定保存（setModelPreference）に使えるよう、core の Model 型（preferenceModel）も合わせて組み立てる。
// ui/session/sessionConfig.ts からも呼ばれる。
export function sessionModelToOptionsModel(
  model: SessionModelInfo,
): CurrentModelOptionsModel {
  const parsedContextConfig = parseContextWindowConfig(model.context_config);
  const contextWindows =
    parsedContextConfig?.windows ?? model.availableContextWindows ?? [];
  const defaultContextWindow =
    parsedContextConfig?.defaultWindow ?? model.defaultContextWindow;
  const supportedEfforts = (model.efforts ?? []).flatMap((value) => {
    const effort = parseReasoningEffortLevel(value);
    return effort ? [effort] : [];
  });
  if (model.supportsDisabled && !supportedEfforts.includes('none')) {
    supportedEfforts.push('none');
  }
  const defaultEffort = parseReasoningEffortLevel(model.defaultEffort);
  // 远端目录是 worker 模型能力的权威来源；仅用于 controller 偏好投影，
  // 不从本地目录借用同名模型，也不用于本地选模或推理。
  // リモートのモデル目録は、ワーカー側モデルの能力についての正式な情報源。
  // ここで作る Model はコントローラー側の設定（preference）の反映にだけ使い、ローカル目録の同名モデルの情報は借りない。
  // ローカルでのモデル選択や推論にも使わない。
  const preferenceModel: Model = {
    source:
      model.source === 'custom'
        ? (model.provider ?? model.modelId.split('/')[0]!)
        : QODER_PROVIDER_ID,
    key: model.modelId,
    displayName: model.displayName,
    enabled: model.isEnabled,
    isDefault: model.isDefault,
    capabilities: {
      tools: true,
      vision: model.isVl === true,
      reasoning: {
        supported:
          model.isReasoning === true ||
          supportedEfforts.some((effort) => effort !== 'none'),
        supportedEfforts,
      },
      contextWindows: contextWindows.map((tokens) => ({ tokens })),
    },
    limits: {
      maxContextTokens:
        model.maxInputTokens ?? contextWindows.at(-1) ?? tokenLimit(undefined),
      maxOutputTokens: model.maxOutputTokens,
    },
    defaultModelConfig: {
      reasoning: { effort: defaultEffort },
      context: { contextWindow: defaultContextWindow },
    },
  };
  return {
    preferenceModel,
    key: model.modelId,
    display_name: model.displayName,
    enable: model.isEnabled,
    efforts: model.efforts,
    defaultEffort: model.defaultEffort,
    supportsDisabled: model.supportsDisabled,
    availableContextWindows:
      parsedContextConfig?.windows ?? model.availableContextWindows,
    defaultContextWindow:
      parsedContextConfig?.defaultWindow ?? model.defaultContextWindow,
    maxInputTokens: model.maxInputTokens,
  };
}

// 【補足】現在のモデルのパネル用情報を取得する。
//   1. sessionHandle があれば、セッションが報告するモデル一覧から探す（見つかればそれを優先）
//   2. なければローカルの ModelProviderManager に問い合わせる。失敗はデバッグログだけ出して undefined
// 問い合わせ（await）の間にモデルやセッションが変わっていたら、古い情報を返さないよう undefined にする。
export async function getCurrentModelOptionsModel(
  context: CommandContext,
  currentModel: string,
): Promise<CurrentModelOptionsModel | undefined> {
  const session = context.services.sessionHandle;
  if (session !== undefined) {
    const sessionModel = findSessionModel(
      session.getState().models,
      currentModel,
    );
    if (sessionModel) return sessionModelToOptionsModel(sessionModel);
  }

  const config = context.services.agentContext?.config;
  if (!config) return undefined;
  const identity = config.getModelRequestIdentity();
  const sessionId = config.getSessionId();
  const listed = await config
    .getModelProviderManager()
    .getModel(currentModel)
    .catch((error: unknown) => {
      // 【補足】ログ文言は「モデルの問い合わせに失敗」の意。
      runLogger.debug('[model-options] 模型查询失败:', error);
      return undefined;
    });
  if (
    config !== context.services.agentContext?.config ||
    currentModel !== config.getModel() ||
    identity !== config.getModelRequestIdentity() ||
    sessionId !== config.getSessionId()
  )
    return undefined;
  return listed ? listedModelToOptionsModel(listed) : undefined;
}

// 【補足】ローカルの Model をパネル用の形に変換する。強度の候補から 'none' を除き、'none' 対応は supportsDisabled で表す。
// `...(条件 ? { key: value } : {})` は、条件が真のときだけプロパティを追加する TypeScript/JavaScript の定番の書き方。
function listedModelToOptionsModel(model: Model): CurrentModelOptionsModel {
  const efforts = model.capabilities.reasoning.supportedEfforts;
  const windows = model.capabilities.contextWindows.map(
    (window) => window.tokens,
  );
  return {
    key: model.key,
    preferenceModel: model,
    display_name: model.displayName,
    ...(isCustomProviderModel(model) ? { source: 'custom' } : {}),
    enable: model.enabled !== false,
    efforts: efforts.filter((effort) => effort !== 'none'),
    supportsDisabled: efforts.includes('none'),
    defaultEffort: model.defaultModelConfig?.reasoning?.effort,
    ...(windows.length > 0 ? { availableContextWindows: windows } : {}),
    defaultContextWindow: model.defaultModelConfig?.context?.contextWindow,
    maxInputTokens: model.limits.maxContextTokens,
  };
}

// 【補足】パネルを開く意味があるか（調整できる推論強度が 1 つ以上、またはウィンドウサイズの選択肢が 2 つ以上）。
export function hasConfigurableModelOptions(
  model: CurrentModelOptionsModel,
): boolean {
  return (
    getModelEfforts(model).length > 0 ||
    getModelContextWindows(model).length > 1
  );
}

// 【補足】パネルの状態（変更前 previous / 変更後 next の比較に使う）。reasoningEffort / contextWindow の undefined は「既定値」。
export interface ModelOptionsState {
  /** Undefined preserves the current request when the option is unavailable. */
  // オプションを使えない場合は undefined を渡し、現在の要求を維持する。
  ultracode?: boolean;
  reasoningEffort: ReasoningEffortLevel | undefined;
  contextWindow: number | undefined;
}

function formatEffortValue(effort: ReasoningEffortLevel | undefined): string {
  return effort === undefined ? 'default' : formatEffortInline(effort);
}

function formatContextWindowValue(contextWindow: number | undefined): string {
  return contextWindow === undefined
    ? 'default'
    : formatContextWindowValueLabel(contextWindow);
}

/**
 * Describes which model options actually changed between two states. The model
 * options panel applies effort and context window together, so a result
 * message based on the invoking command alone (e.g. always "Reasoning effort
 * set to ...") is wrong when the user adjusts a different setting. This
 * compares previous vs. next and reports only what moved.
 */
// ２つの状態を比べ、実際に変わったモデル設定を示す。
// 設定画面では推論強度とコンテキストウィンドウを同時に適用するため、開いたコマンドだけで結果を決めると別の設定を変えた場合に誤った案内になる。
// 変更前後を比較し、変化した項目だけを報告する。
export function summarizeModelOptionChanges(
  model: CurrentModelOptionsModel,
  previous: ModelOptionsState,
  next: ModelOptionsState,
): string[] {
  const changes: string[] = [];
  const entersUltracode =
    next.ultracode === true && previous.ultracode !== true;
  if (entersUltracode) {
    changes.push('thinking effort to Ultracode');
  }

  // Only report dimensions the model can actually adjust — a model without an
  // effort row never really "changes" effort even if the stored value differs
  // from the panel's undefined default.
  // モデルが実際に調整できる項目だけを報告する。
  // 推論強度の行がないモデルでは、保存値とパネルの既定値 undefined が異なっていても強度を変更したことにはならない。
  if (
    !entersUltracode &&
    getModelEfforts(model).length > 0 &&
    (previous.reasoningEffort !== next.reasoningEffort ||
      (previous.ultracode === true && next.ultracode === false))
  ) {
    changes.push(
      `thinking effort to ${formatEffortValue(next.reasoningEffort)}`,
    );
  }

  if (
    getModelContextWindows(model).length > 1 &&
    previous.contextWindow !== next.contextWindow
  ) {
    changes.push(
      `context window to ${formatContextWindowValue(next.contextWindow)}`,
    );
  }

  return changes;
}

/**
 * Builds the result message shown after applying model options from the panel.
 * `persistenceLabel` is the parenthetical, e.g. "persisted" or
 * "this session only".
 */
// パネルの設定を適用した後に表示する結果メッセージを作る。
// persistenceLabel は "persisted" や "this session only" など、括弧内に表示する文言。
export function formatModelOptionsResult(
  model: CurrentModelOptionsModel,
  previous: ModelOptionsState,
  next: ModelOptionsState,
  persistenceLabel: string,
  ultracodeDisabled = false,
): string {
  const changes = summarizeModelOptionChanges(model, previous, next);
  if (changes.length === 0) {
    if (ultracodeDisabled) {
      return `UltraCode disabled for ${model.display_name} (this session only)`;
    }
    return `No model settings changed for ${model.display_name}.`;
  }
  const suffix = ultracodeDisabled
    ? `${persistenceLabel}; UltraCode off for this session`
    : persistenceLabel;
  return `Updated ${model.display_name}: ${changes.join(', ')} (${suffix})`;
}

/**
 * Persists the options selected in the model options panel (remote or local)
 * and reports exactly which settings changed. Shared by /effort and
 * /context-window so the result message matches what the user adjusted,
 * regardless of which command opened the panel.
 */
// リモートまたはローカルのモデル設定画面で選んだオプションを保存し、変更した設定だけを報告する。
// /effort と /context-window が共用し、どちらから画面を開いても実際の操作に合った結果を表示する。
export async function applyModelOptionsFromPanel(
  context: CommandContext,
  params: {
    model: CurrentModelOptionsModel;
    modelId: string;
    sessionOnly: boolean;
    previous: ModelOptionsState;
    next: ModelOptionsState;
    /** Preserve the existing effort-panel apply behavior. */
    // 推論強度パネルの既存の適用動作を維持する。
    exitUltracodeOnApply?: boolean;
  },
): Promise<void> {
  // 【補足】処理は 2 経路:
  //   A. sessionHandle がある場合 → session.setModel() でそのセッションだけに反映（UltraCode の解除も試みる）。
  //   B. ない場合 → ローカル Config に対して、変化した項目だけを setModelPreference() で保存する。
  //      UltraCode を有効化する場合は「モデルが xhigh 対応」「Workflow ツールが有効」などを検証してから適用する。
  // どちらも、非同期処理の途中でモデルやセッションが変わったら（stillCurrent() が false）結果を捨てる。
  const { model, modelId, sessionOnly, previous, next } = params;
  const addResult = (text: string, severity: 'info' | 'error' = 'info') =>
    context.ui.addItem(createLocalCommandResultItem(text, severity));

  const session = context.services.sessionHandle;
  const effortChanged = previous.reasoningEffort !== next.reasoningEffort;
  if (session) {
    const exitsUltracode =
      effortChanged || params.exitUltracodeOnApply === true;
    const shouldDisableUltracode =
      exitsUltracode &&
      context.services.agentContext?.config.getUltracode?.() === true;
    let sessionUltracodeDisabled = false;
    let sessionSettingsUnavailable = !session.applySettings;
    try {
      if (shouldDisableUltracode && session.applySettings) {
        try {
          await session.applySettings({ ultracode: false });
          sessionUltracodeDisabled = true;
        } catch (error) {
          if (!isUnsupportedSettingsError(error)) throw error;
          sessionSettingsUnavailable = true;
        }
      }
      await session.setModel(modelId, next.reasoningEffort, next.contextWindow);
      if (exitsUltracode) {
        context.services.agentContext?.config.setUltracode?.(false);
      }
      const settingsWarning =
        shouldDisableUltracode && sessionSettingsUnavailable
          ? ' Warning: this session does not support changing UltraCode.'
          : '';
      addResult(
        `Changes apply to this session only; ${formatModelOptionsResult(
          model,
          previous,
          next,
          'this session only',
          sessionUltracodeDisabled,
        )}${settingsWarning}`,
      );
    } catch (err) {
      if (sessionUltracodeDisabled) {
        context.services.agentContext?.config.setUltracode?.(false);
      }
      addResult(
        sessionUltracodeDisabled
          ? `UltraCode was disabled, but the model settings change was rejected: ${getErrorMessage(err)}`
          : `Model settings change rejected: ${getErrorMessage(err)}`,
        'error',
      );
    }
    return;
  }

  const contextWindowChanged = previous.contextWindow !== next.contextWindow;
  const enablesUltracode = next.ultracode === true;
  const exitsUltracode =
    !enablesUltracode && (effortChanged || next.ultracode === false);
  const gcConfig = context.services.agentContext?.config;
  if (!gcConfig || gcConfig.getModel() !== modelId) {
    addResult('当前模型已变化，未更新模型设置。', 'error'); // （現在のモデルが変わったため、モデル設定を更新しなかった）
    return;
  }
  const identity = gcConfig.getModelRequestIdentity();
  const sessionId = gcConfig.getSessionId();
  const stillCurrent = () =>
    gcConfig === context.services.agentContext?.config &&
    gcConfig.getModel() === modelId &&
    gcConfig.getModelRequestIdentity() === identity &&
    gcConfig.getSessionId() === sessionId;
  let listed: Model | undefined;
  try {
    listed = await gcConfig.getModelProviderManager().getModel(modelId);
  } catch (error) {
    runLogger.debug('[model-options] 模型查询失败:', error);
    if (stillCurrent()) addResult('模型查询失败，未更新模型设置。', 'error'); // （モデルの問い合わせに失敗したため、設定を更新しなかった）
    return;
  }
  if (!stillCurrent()) return;
  if (
    enablesUltracode &&
    (next.reasoningEffort !== 'xhigh' ||
      !getModelEfforts(model).includes('xhigh') ||
      listed?.key !== model.key ||
      !gcConfig.isUltracodeAvailable(listed))
  ) {
    addResult(
      'Ultracode is unavailable: the current model must support xhigh and the Workflow tool must be enabled. No model settings changed.',
      'error',
    );
    return;
  }
  const ultracodeRequested =
    context.services.agentContext?.config.getUltracode?.() === true;
  const shouldDisableUltracode = exitsUltracode && ultracodeRequested;

  const persist = !sessionOnly;
  const target = listed ?? modelId;
  // UltraCode 的 xhigh 只在本会话生效，其余字段按 persist 落盘；未变化的字段不写。
  // UltraCode による xhigh は今のセッションだけで有効にし、それ以外の項目は persist に従ってディスクに保存する。変化していない項目は書き込まない。
  try {
    if (
      effortChanged ||
      (previous.ultracode === true && next.ultracode === false)
    ) {
      await setModelPreference(
        gcConfig,
        { reasoning: { effort: next.reasoningEffort } },
        { model: target, persist: !enablesUltracode && persist },
      );
    }
    if (!stillCurrent()) return;
    if (contextWindowChanged) {
      await setModelPreference(
        gcConfig,
        { context: { contextWindow: next.contextWindow } },
        { model: target, persist },
      );
    }
  } catch (error) {
    if (stillCurrent()) {
      addResult(
        `Model settings change rejected: ${getErrorMessage(error)}`,
        'error',
      );
    }
    return;
  }
  if (!stillCurrent()) return;
  if (enablesUltracode) {
    gcConfig.setUltracode(true);
  }
  if (exitsUltracode) {
    gcConfig.setUltracode(false);
  }
  addResult(
    formatModelOptionsResult(
      model,
      previous,
      next,
      enablesUltracode
        ? persist && contextWindowChanged
          ? 'Ultracode this session only; other changed settings persisted'
          : 'this session only'
        : persist
          ? 'persisted'
          : 'this session only',
      shouldDisableUltracode,
    ),
  );
}

// 【補足】session.applySettings() が「このセッションは設定変更に未対応」で失敗したかを判定する。
// 専用のエラークラスがないため、TypeError かつ決まったメッセージかどうかで見分けている。
export function isUnsupportedSettingsError(error: unknown): boolean {
  return (
    error instanceof TypeError &&
    error.message === 'Session settings are not supported'
  );
}

// 【補足】モデル設定パネルのダイアログを作って返す（戻り値は slashCommandProcessor.ts が表示する custom_dialog）。
// UltraCode の選択肢は、セッション経由でない・モデルが xhigh 対応・Workflow ツールが有効、のときだけ出す。
// 選択時は、ダイアログを開いてからモデルやセッションが変わっていないか確認し、変わっていれば何もしない。
// try/finally により、成功・失敗・中止のいずれでも最後にダイアログを閉じる。
export function createModelOptionsDialog(
  context: CommandContext,
  model: CurrentModelOptionsModel,
  initialFocusKey: ModelOptionsFocusKey,
  currentReasoningEffort: ReasoningEffortLevel | undefined,
  currentContextWindow: number | undefined,
  onSelect: (
    reasoningEffort: ReasoningEffortLevel | undefined,
    contextWindow: number | undefined,
    ultracode?: boolean,
  ) => void | Promise<void>,
): OpenCustomDialogActionReturn {
  const hasSessionBinding = context.services.sessionHandle !== undefined;
  const config = context.services.agentContext?.config;
  const identity = config?.getModelRequestIdentity();
  const sessionId = config?.getSessionId();
  const modelKey = config?.getModel();
  const ultracodeAvailable =
    !hasSessionBinding &&
    getModelEfforts(model).includes('xhigh') &&
    config?.isWorkflowToolAvailable() === true;
  return {
    type: 'custom_dialog',
    component: React.createElement(ModelOptionsSelector, {
      model,
      currentReasoningEffort,
      currentUltracode:
        ultracodeAvailable &&
        config?.getUltracode() === true &&
        currentReasoningEffort === 'xhigh',
      ultracodeAvailable,
      currentContextWindow,
      initialFocusKey,
      onSelect: async (
        reasoningEffort: ReasoningEffortLevel | undefined,
        contextWindow: number | undefined,
        ultracode?: boolean,
      ) => {
        try {
          if (
            !hasSessionBinding &&
            (config !== context.services.agentContext?.config ||
              config?.getModelRequestIdentity() !== identity ||
              config?.getSessionId() !== sessionId ||
              config?.getModel() !== modelKey)
          )
            return;
          await onSelect(
            reasoningEffort,
            contextWindow,
            hasSessionBinding ? undefined : ultracode,
          );
        } finally {
          context.ui.removeComponent();
        }
      },
      onCancel: () => context.ui.removeComponent(),
    }),
  };
}
