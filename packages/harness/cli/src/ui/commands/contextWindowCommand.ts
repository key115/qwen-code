/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
  applyModelOptionsFromPanel,
  createModelOptionsDialog,
  getCurrentModelOptionsModel,
  hasConfigurableModelOptions,
  type ModelOptionsState,
} from './modelOptionsCommandUtils.js';
import {
  getPreferredContextWindow,
  getPreferredReasoningEffort,
} from '../../utils/modelPreference.js';

// 【補足】このファイルの役割: スラッシュコマンド /context-window [--session-only] の定義。
// 現在のモデルで使うコンテキストウィンドウ長（例: 128K / 1M トークン）を選ぶパネルを開く。
// パネル本体と保存処理は modelOptionsCommandUtils.ts に共通化されており、/effort（推論強度）と共用している。
// --session-only を付けると、設定ファイルに保存せず今回のセッションだけに適用する。

// 【補足】コマンド結果（情報/エラー）を会話欄に 1 行追加する小さなヘルパー。
function addContextWindowCommandResult(
  context: CommandContext,
  text: string,
  severity: LocalCommandResultSeverity = 'info',
): void {
  context.ui.addItem(createLocalCommandResultItem(text, severity));
}

export const contextWindowCommand: SlashCommand = {
  name: 'context-window',
  description: 'Set context window for the current model',
  kind: CommandKind.BUILT_IN,
  autoExecute: false,
  showCompletionLoading: false,
  argumentHint: '[--session-only]',
  action: async (context: CommandContext, args: string) => {
    const gcConfig = context.services.agentContext?.config;
    if (!gcConfig) {
      addContextWindowCommandResult(
        context,
        'No active configuration. Cannot set context window.',
        'error',
      );
      return;
    }

    // 【補足】引数を空白で分割し、--session-only 以外が含まれていたら使い方を表示して終了する。
    // filter(Boolean) は空文字を取り除くイディオム。
    const parts = args.trim().split(/\s+/).filter(Boolean);
    const unsupportedParts = parts.filter((part) => part !== '--session-only');
    if (unsupportedParts.length > 0) {
      addContextWindowCommandResult(
        context,
        'Usage: /context-window [--session-only]',
        'error',
      );
      return;
    }

    const currentModel = gcConfig.getModel()?.trim();
    if (!currentModel) {
      addContextWindowCommandResult(
        context,
        'No current model is configured. Cannot set context window.',
        'error',
      );
      return;
    }

    // 【補足】現在のモデル名から、選択可能なオプション（コンテキスト長・推論強度など）の情報を取得する。
    // 見つからない・無効化されている・調整できる項目がない、の各場合はエラーで終了する。
    const model = await getCurrentModelOptionsModel(context, currentModel);
    if (!model) {
      addContextWindowCommandResult(
        context,
        `Current model "${currentModel}" was not found. Use /model to choose an available model first.`,
        'error',
      );
      return;
    }

    if (model.enable === false) {
      addContextWindowCommandResult(
        context,
        `Current model "${model.display_name}" is not enabled.`,
        'error',
      );
      return;
    }

    if (!hasConfigurableModelOptions(model)) {
      addContextWindowCommandResult(
        context,
        `Current model "${model.display_name}" does not have configurable model options.`,
        'error',
      );
      return;
    }

    const modelId = model.key || currentModel;
    const sessionOnly = parts.includes('--session-only');
    // 【補足】変更前の値を控えておく。パネルで確定したとき、previous と next を比べて
    // 「実際に変わった設定だけ」を結果メッセージに出すために使われる（applyModelOptionsFromPanel）。
    const previous: ModelOptionsState = {
      ultracode: gcConfig.getUltracode?.(),
      reasoningEffort: getPreferredReasoningEffort(
        gcConfig,
        model.preferenceModel,
      ),
      contextWindow: getPreferredContextWindow(gcConfig, model.preferenceModel),
    };

    // 【補足】モデルオプションのパネルを 'context-window' モードで開き、確定時のコールバックで保存処理を行う。
    return createModelOptionsDialog(
      context,
      model,
      'context-window',
      previous.reasoningEffort,
      previous.contextWindow,
      (reasoningEffort, contextWindow, ultracode) =>
        applyModelOptionsFromPanel(context, {
          model,
          modelId,
          sessionOnly,
          previous,
          next: {
            ultracode,
            reasoningEffort,
            contextWindow,
          },
        }),
    );
  },
};
