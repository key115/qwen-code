/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルごとの設定（推論の深さ reasoning effort と、コンテキストウィンドウのサイズ）を
// settings.json の model.preferences.<モデルキー> に保存し、実行中の Config にも反映する。
// 主な呼び出し元: packages/cli/src/ui/commands/effort-command.ts（`/effort`）、
// packages/cli/src/ui/commands/context-window-command.ts、packages/cli/src/ui/hooks/use-effort-command.ts、
// packages/cli/src/ui/opentui/dialogs-modes.tsx。
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  applyReasoningEffort,
  type ReasoningEffort,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import {
  getPersistScopeForModelSelection,
  getWritableScopes,
} from './modelProvidersScope.js';
import type { LoadedSettings } from './settings.js';

// 【補足】モデル 1 つ分の設定を保存する。patch は effort か contextWindow のどちらか一方を持つユニオン型で、
// `'effort' in patch` でどちらかを判別している（判別後は TypeScript が型を絞り込む）。
// 保存先スコープの決め方:
// 1. 書き込み可能なスコープのうち、既にこのモデルの同じ項目が書かれているスコープがあればそこを更新する。
// 2. 無ければモデル選択の保存先スコープ（getPersistScopeForModelSelection）に書く。
// 値が undefined（設定の解除）で既存の値も無い場合は何も書かない。最後にマージ後の設定を Config に反映する。
// throwOnWriteFailure: true なので、ファイルへの書き込みに失敗すると例外になる。
export function saveModelPreference(
  config: Config,
  settings: LoadedSettings,
  modelKey: string,
  patch: { effort: ReasoningEffort } | { contextWindow: number | undefined },
): void {
  const isEffort = 'effort' in patch;
  const existingScope = getWritableScopes(settings).find((scope) => {
    const preference =
      settings.forScope(scope).settings.model?.preferences?.[modelKey];
    const value = isEffort
      ? preference?.reasoning?.effort
      : preference?.contextWindow;
    return value !== undefined;
  });
  const value = isEffort ? patch.effort : patch.contextWindow;
  if (value !== undefined || existingScope !== undefined) {
    settings.setValue(
      existingScope ?? getPersistScopeForModelSelection(settings),
      [
        'model',
        'preferences',
        modelKey,
        ...(isEffort ? ['reasoning', 'effort'] : ['contextWindow']),
      ],
      value,
      undefined,
      { throwOnWriteFailure: true },
    );
  }
  config.setModelPreferences(
    settings.merged.model?.preferences ?? {},
    isEffort ? 'reasoning' : 'contextWindow',
  );
}

// 【補足】推論の深さを適用する。
// - persist が true で現在のモデルにキーがあれば、モデルごとの設定として保存する（グローバル設定は変えない）。
// - そうでなければ実行中の Config に直接適用し、persist が true ならグローバルの model.reasoningEffort に保存する。
// config が undefined（まだ初期化前など）の場合は設定ファイルへの保存だけを行う。
export function applyModelReasoningEffort(
  config: Config | undefined,
  settings: LoadedSettings,
  effort: ReasoningEffort,
  persist = true,
): void {
  if (config) {
    const modelKey = persist ? config.getModelPreferenceKey() : undefined;
    if (modelKey) {
      saveModelPreference(config, settings, modelKey, { effort });
      return;
    }
    applyReasoningEffort(config, effort);
  }
  if (persist) {
    settings.setValue(
      getPersistScopeForModelSelection(settings),
      'model.reasoningEffort',
      effort,
    );
  }
}
