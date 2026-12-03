/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /effort スラッシュコマンドの定義。
// 現在のモデルの推論強度（reasoning effort: low/medium/high/xhigh/max など。モデルが考える量の目安）を設定する。
// 主な使い方:
//   - /effort high            … 指定値に変更（既定では設定ファイルへ保存。--session-only なら今のセッションのみ）
//   - /effort auto            … 明示指定を解除してモデルの既定値に戻す
//   - /effort ultracode       … xhigh + Workflow ツールによる動的オーケストレーション（UltraCode）を有効化
//   - /effort（引数なし）     … modelOptionsCommandUtils.ts の設定パネル（ダイアログ）を開く
// 実際の保存処理は utils/modelPreference.ts の setModelPreference()、パネルは modelOptionsCommandUtils.ts が担当する。
// BuiltinCommandLoader.ts で組み込みコマンドとして登録される。

import {
  getDisplayString,
  getErrorMessage,
  parseReasoningEffortLevel,
} from '@qwen-code/core';
import {
  getPreferredContextWindow,
  getPreferredReasoningEffort,
  setModelPreference,
} from '../../utils/modelPreference.js';
import type { ReasoningEffortLevel } from '@qwen-code/core';
import {
  type CommandContext,
  CommandKind,
  type SlashCommand,
} from './types.js';
import {
  createLocalCommandResultItem,
  type LocalCommandResultSeverity,
} from '../utils/localCommandResult.js';
import {
  formatEffortInline,
  getModelEfforts,
} from '../utils/reasoningEffort.js';
import {
  applyModelOptionsFromPanel,
  createModelOptionsDialog,
  getCurrentModelOptionsModel,
  hasConfigurableModelOptions,
  isUnsupportedSettingsError,
  type CurrentModelOptionsModel,
  type ModelOptionsState,
} from './modelOptionsCommandUtils.js';

const VALID_EFFORT_TEXT =
  'ultracode, disabled, off, none, low, medium, high, xhigh, max';
const AUTO_EFFORT = 'auto';
const ULTRACODE_EFFORT = 'ultracode';

// 【補足】ユニオン型（union type）。undefined は「auto（明示指定なし＝モデル既定）」を表す。
// ParsedEffortArg はさらに 'auto' / 'ultracode' という文字列リテラル型を含む。
// typeof AUTO_EFFORT は const 変数の型、つまりリテラル型 'auto' を取り出す書き方（Java には無い）。
type EffortCommandSelection = ReasoningEffortLevel | undefined;
type ParsedEffortArg =
  | ReasoningEffortLevel
  | typeof AUTO_EFFORT
  | typeof ULTRACODE_EFFORT
  | undefined;

// 【補足】コマンドの結果（情報 or エラー）を会話画面に 1 項目として追加する共通ヘルパー。
function addEffortCommandResult(
  context: CommandContext,
  text: string,
  severity: LocalCommandResultSeverity = 'info',
): void {
  context.ui.addItem(createLocalCommandResultItem(text, severity));
}

// 【補足】指定した推論強度が現在のモデルで使えるか検査する。問題なければ null、だめならエラーメッセージを返す。
function validateEffort(
  model: CurrentModelOptionsModel,
  effort: ReasoningEffortLevel,
): string | null {
  const supported = getModelEfforts(model);
  if (supported.length === 0) {
    return `Current model "${model.display_name}" does not support reasoning effort.`;
  }
  if (!supported.includes(effort)) {
    return `Current model "${model.display_name}" does not support reasoning effort "${effort}". Supported efforts: ${supported.join(', ')}`;
  }
  return null;
}

// 【補足】引数文字列を解釈する。'auto' と 'ultracode' は特別扱い（大文字小文字は無視）、
// それ以外は core の parseReasoningEffortLevel() に任せる（'off' → 'none' などの別名もそこで処理）。
// 解釈できない文字列なら undefined を返す。引数なしも undefined なので、呼び出し側で effortArg の有無を別途見る。
function parseEffortArg(effortArg: string | undefined): ParsedEffortArg {
  if (!effortArg) return undefined;
  if (effortArg.toLowerCase() === AUTO_EFFORT) return AUTO_EFFORT;
  if (effortArg.toLowerCase() === ULTRACODE_EFFORT) {
    return ULTRACODE_EFFORT;
  }
  return parseReasoningEffortLevel(effortArg);
}

function formatEffortResult(reasoningEffort: EffortCommandSelection): string {
  return reasoningEffort === undefined
    ? 'default'
    : formatEffortInline(reasoningEffort);
}

export const effortCommand: SlashCommand = {
  name: 'effort',
  description: 'Set reasoning effort for the current model',
  kind: CommandKind.BUILT_IN,
  isSafeConcurrent: true,
  autoExecute: false,
  showCompletionLoading: false,
  argumentHint:
    '[ultracode|auto|low|medium|high|xhigh|max|off] [--session-only]',
  // 【補足】Tab 補完の候補を返す。UltraCode は xhigh に対応したモデルで、かつ Workflow ツールが有効な場合だけ候補に出す。
  // 内部値 'none' はユーザー向けに 'off' と表示する。入力途中の文字列（partialArg）で前方一致フィルタする。
  completion: async (context, partialArg) => {
    const currentModel = context.services.agentContext?.config.getModel();
    if (!currentModel) return [];
    const model = await getCurrentModelOptionsModel(context, currentModel);
    const prefix = (partialArg ?? '').toLowerCase();
    const ultracodeAvailable =
      model !== undefined &&
      getModelEfforts(model).includes('xhigh') &&
      context.services.agentContext?.config.isWorkflowToolAvailable();
    return [
      ...(ultracodeAvailable ? [ULTRACODE_EFFORT] : []),
      'auto',
      ...getModelEfforts(model ?? {}),
    ]
      .map((effort) => (effort === 'none' ? 'off' : effort))
      .filter((effort) => !prefix || effort.startsWith(prefix));
  },
  action: async (context: CommandContext, args: string) => {
    const gcConfig = context.services.agentContext?.config;
    if (!gcConfig) {
      addEffortCommandResult(
        context,
        'No active configuration. Cannot set reasoning effort.',
        'error',
      );
      return;
    }

    const currentModel = gcConfig.getModel()?.trim();
    if (!currentModel) {
      addEffortCommandResult(
        context,
        'No current model is configured. Cannot set reasoning effort.',
        'error',
      );
      return;
    }

    // 【補足】引数を空白で分割し、'--' で始まるもの（--session-only）を除いた位置引数は最大 1 個まで。
    const parts = args.trim().split(/\s+/).filter(Boolean);
    const positionalParts = parts.filter((part) => !part.startsWith('--'));
    const effortArg = positionalParts[0];
    if (positionalParts.length > 1) {
      addEffortCommandResult(
        context,
        `Usage: /effort [auto, ${VALID_EFFORT_TEXT}] [--session-only]`,
        'error',
      );
      return;
    }

    // 【補足】モデル情報の取得は非同期（await）なので、その間にユーザーが /model でモデルを替えたり
    // /clear でセッションが替わったりする可能性がある。開始時点のモデル・識別情報・セッション ID を記録し、
    // stillCurrent() で「まだ同じ状況か」を確認してから設定を書き込む（古い状況への誤適用を防ぐ）。
    const identity = gcConfig.getModelRequestIdentity();
    const sessionId = gcConfig.getSessionId();
    const stillCurrent = () =>
      gcConfig === context.services.agentContext?.config &&
      gcConfig.getModel()?.trim() === currentModel &&
      gcConfig.getModelRequestIdentity() === identity &&
      gcConfig.getSessionId() === sessionId;
    const model = await getCurrentModelOptionsModel(context, currentModel);
    if (!stillCurrent()) return;
    if (!model) {
      addEffortCommandResult(
        context,
        `Current model "${currentModel}" was not found. Use /model to choose an available model first.`,
        'error',
      );
      return;
    }

    if (model.enable === false) {
      addEffortCommandResult(
        context,
        `Current model "${model.display_name}" is not enabled.`,
        'error',
      );
      return;
    }

    const supportedEfforts = getModelEfforts(model);
    const modelId = model.key || currentModel;
    const parsedEffort = parseEffortArg(effortArg);

    // 【補足】推論強度（とコンテキストウィンドウ）を実際に適用する内部関数。経路は 2 つ:
    //   A. sessionHandle がある場合（UI がセッション経由で会話を操作している構成）
    //      → session.setModel() でそのセッションにだけ反映する（設定ファイルには保存しない）。
    //        UltraCode が有効なら先に applySettings({ ultracode: false }) で解除する。
    //   B. ない場合 → setModelPreference() で Config に反映し、--session-only でなければ設定ファイルにも保存する。
    // どちらの経路でも成功すれば UltraCode は OFF になる（通常の /effort 選択は UltraCode を抜ける仕様）。
    const applyOptions = async (
      reasoningEffort: EffortCommandSelection,
      contextWindow: number | undefined,
    ) => {
      const session = context.services.sessionHandle;
      if (session) {
        const ultracodeRequested = gcConfig.getUltracode?.() === true;
        let sessionUltracodeDisabled = false;
        let sessionSettingsUnavailable = !session.applySettings;
        try {
          if (ultracodeRequested && session.applySettings) {
            try {
              await session.applySettings({ ultracode: false });
              sessionUltracodeDisabled = true;
            } catch (error) {
              // 【補足】セッションが applySettings に未対応なだけなら続行し、警告表示用にフラグを立てる。
              // それ以外のエラーは外側の catch へ再送出（rethrow）する。
              if (!isUnsupportedSettingsError(error)) throw error;
              sessionSettingsUnavailable = true;
            }
          }
          await session.setModel(modelId, reasoningEffort, contextWindow);
          // Ordinary /effort selections explicitly leave UltraCode. Keep this
          // command-level behavior out of Config.setReasoningEffort(): control
          // requests that only update effort do not implicitly change it.
          // 通常の /effort 選択では UltraCode を明示的に解除する。
          // 強度だけを更新する制御要求が暗黙に UltraCode を変更しないよう、この挙動は Config.setReasoningEffort() に含めず、コマンド内で処理する。
          gcConfig.setUltracode?.(false);
          addEffortCommandResult(
            context,
            ultracodeRequested && sessionSettingsUnavailable
              ? `Warning: reasoning effort set to ${formatEffortResult(reasoningEffort)} for ${model.display_name}, but this session does not support changing UltraCode.`
              : `Changes apply to this session only; reasoning effort set to ${formatEffortResult(reasoningEffort)} for ${model.display_name} (this session only)`,
          );
        } catch (err) {
          // 【補足】UltraCode の解除だけは成功していた場合、ローカルの状態もそれに合わせて OFF にする。
          if (sessionUltracodeDisabled) {
            gcConfig.setUltracode?.(false);
          }
          addEffortCommandResult(
            context,
            sessionUltracodeDisabled
              ? `UltraCode was disabled, but the reasoning effort change was rejected: ${getErrorMessage(err)}`
              : `Reasoning effort change rejected: ${getErrorMessage(err)}`,
            'error',
          );
        }
        return;
      }

      const sessionOnly = parts.includes('--session-only');
      const persist = !sessionOnly;
      if (!stillCurrent()) return;
      try {
        await setModelPreference(
          gcConfig,
          { reasoning: { effort: reasoningEffort } },
          { persist },
        );
      } catch (err) {
        if (stillCurrent()) {
          addEffortCommandResult(
            context,
            `Reasoning effort change rejected: ${getErrorMessage(err)}`,
            'error',
          );
        }
        return;
      }
      if (!stillCurrent()) return;
      gcConfig.setUltracode?.(false);
      addEffortCommandResult(
        context,
        `Reasoning effort set to ${formatEffortResult(reasoningEffort)} for ${getDisplayString(undefined, model.display_name || modelId)} (${persist ? 'persisted' : 'this session only'})`,
      );
    };

    // 【補足】コンテキストウィンドウは現在の設定値を維持し、推論強度だけを変える場合の簡易版。
    const applyEffort = (reasoningEffort: EffortCommandSelection) =>
      applyOptions(
        reasoningEffort,
        getPreferredContextWindow(gcConfig, model.preferenceModel),
      );

    if (effortArg) {
      if (parsedEffort === undefined) {
        addEffortCommandResult(
          context,
          `Invalid reasoning effort "${effortArg}". Valid efforts: auto, ${VALID_EFFORT_TEXT}.`,
          'error',
        );
        return;
      }
      if (parsedEffort === AUTO_EFFORT) {
        await applyEffort(undefined);
        return;
      }
      // 【補足】UltraCode の有効化。前提は (1) モデルが xhigh に対応、(2) Workflow ツールが有効。
      // セッション経由の場合は applySettings({ ultracode: true }) を試み、未対応なら xhigh を設定したうえで
      // ローカルだけ UltraCode を ON にして警告を出す。セッションがない場合は xhigh を設定に保存し、
      // UltraCode フラグ自体は今のセッションのみ有効（メッセージの "this session only"）。
      if (parsedEffort === ULTRACODE_EFFORT) {
        const effortError = validateEffort(model, 'xhigh');
        if (effortError) {
          addEffortCommandResult(context, effortError, 'error');
          return;
        }
        if (!gcConfig.isWorkflowToolAvailable()) {
          addEffortCommandResult(
            context,
            'UltraCode is unavailable because the Workflow tool is not enabled for this session.',
            'error',
          );
          return;
        }

        const session = context.services.sessionHandle;
        if (session) {
          if (session.applySettings) {
            try {
              await session.applySettings({
                ultracode: true,
              });
            } catch (error) {
              if (isUnsupportedSettingsError(error)) {
                await session.setModel(modelId, 'xhigh', undefined);
                gcConfig.setUltracode(true);
                addEffortCommandResult(
                  context,
                  'Warning: UltraCode enabled locally for this session; this session does not support changing UltraCode.',
                );
                return;
              }
              addEffortCommandResult(
                context,
                `UltraCode change rejected: ${getErrorMessage(error)}`,
                'error',
              );
              return;
            }
            gcConfig.setUltracode(true);
            addEffortCommandResult(
              context,
              `UltraCode enabled for ${model.display_name} (xhigh + dynamic workflow orchestration; this session only)`,
            );
            return;
          }

          await session.setModel(modelId, 'xhigh', undefined);
          gcConfig.setUltracode(true);
          addEffortCommandResult(
            context,
            'Warning: UltraCode enabled locally for this session; this session does not support changing UltraCode.',
          );
          return;
        }

        if (!stillCurrent()) return;
        await setModelPreference(gcConfig, {
          reasoning: { effort: 'xhigh' },
        });
        if (!stillCurrent()) return;
        gcConfig.setUltracode(true);
        addEffortCommandResult(
          context,
          `UltraCode enabled for ${getDisplayString(undefined, model.display_name || modelId)} (xhigh + dynamic workflow orchestration; this session only)`,
        );
        return;
      }
      if (supportedEfforts.length === 0) {
        addEffortCommandResult(
          context,
          `Current model "${model.display_name}" does not support reasoning effort.`,
          'error',
        );
        return;
      }
      const effortError = validateEffort(model, parsedEffort);
      if (effortError) {
        addEffortCommandResult(context, effortError, 'error');
        return;
      }
      await applyEffort(parsedEffort);
      return;
    }

    // 【補足】ここから先は引数なし（/effort のみ）の場合。設定できる項目があればダイアログを開く。
    if (!hasConfigurableModelOptions(model)) {
      addEffortCommandResult(
        context,
        `Current model "${model.display_name}" does not have configurable model options.`,
        'error',
      );
      return;
    }

    if (
      gcConfig.getUltracode() &&
      getPreferredReasoningEffort(gcConfig, model.preferenceModel) ===
        'xhigh' &&
      supportedEfforts.includes('xhigh') &&
      gcConfig.isWorkflowToolAvailable()
    ) {
      addEffortCommandResult(
        context,
        `Current effort: UltraCode for ${model.display_name} (xhigh + dynamic workflow orchestration; this session only)`,
      );
    }

    // 【補足】ダイアログを開く前の状態。パネルで適用したときに差分判定や失敗時の巻き戻しに使う
    // （modelOptionsCommandUtils.ts の applyModelOptionsFromPanel() を参照）。
    const previous: ModelOptionsState = {
      ultracode: gcConfig.getUltracode?.(),
      reasoningEffort: getPreferredReasoningEffort(
        gcConfig,
        model.preferenceModel,
      ),
      contextWindow: getPreferredContextWindow(gcConfig, model.preferenceModel),
    };
    const sessionOnly = parts.includes('--session-only');

    return createModelOptionsDialog(
      context,
      model,
      'effort',
      previous.reasoningEffort,
      previous.contextWindow,
      (reasoningEffort, contextWindow, ultracode) =>
        applyModelOptionsFromPanel(context, {
          model,
          modelId,
          sessionOnly,
          // 【補足】/effort のパネルで適用した場合は、通常の /effort 指定と同様に UltraCode を抜ける。
          exitUltracodeOnApply: true,
          previous,
          next: {
            reasoningEffort,
            contextWindow,
            ultracode,
          },
        }),
    );
  },
};
