/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useReducer } from 'react';
import {
  QODER_PROVIDER_ID,
  declaredOutputTokens,
  type Config,
  type Model,
} from '@qwen-code/core';
import { useModelList } from '../contexts/ConfigContext.js';
import type { ContextWindowCapableModel } from '../utils/contextWindow.js';

// 【補足】このファイルの役割: /model（モデル選択ダイアログ）と /agents（エージェント詳細画面）で表示する
// 「モデル一覧の行データ」を組み立てるフック。
// - 呼び出し元: packages/harness/cli/src/ui/components/ModelSelector.tsx と
//   packages/harness/cli/src/ui/components/AgentDetailView.tsx。
// - データ源は 2 つ: (1) コアのモデルマネージャーが返すライブなモデル一覧（useModelList 経由）、
//   (2) 設定ファイル（settings の providers）由来のカスタムプロバイダー・レジストリ。
//   これらを key で重複排除して 1 本のリストにし、Qoder カタログ→カスタム の順で並べる。
// 【補足】ModelEntry は UI 表示用の行データ。フィールド名が snake_case なのは、
// 元のモデル一覧 API のレスポンス形式に合わせているため【推測】。
export interface ModelEntry extends ContextWindowCapableModel {
  key: string;
  display_name: string;
  format: string;
  is_vl: boolean;
  is_reasoning: boolean;
  source: string;
  url: string;
  max_input_tokens: number;
  max_output_tokens?: number;
  available_context_windows?: readonly number[] | null;
  default_context_window?: number | null;
  context_window_is_estimate?: boolean;
  efforts?: readonly string[];
  supports_disabled?: boolean;
  default_effort?: string;
  enable: boolean;
  is_default: boolean;
  is_new: boolean;
  tags: readonly string[] | null;
  model_provider?: string;
}
// 【補足】コアの Model（camelCase の構造化オブジェクト）を UI 用 ModelEntry に変換する。
// `...(条件 ? { key: 値 } : {})` は「条件を満たすときだけそのプロパティを付ける」TypeScript/JS の定番イディオム。
// 値が無いときにプロパティ自体を省くことで、undefined を明示的に持たせるのと区別できる。
// 出力トークン上限が宣言されていなければ 8,192 を既定値にしている。
function toModelEntry(model: Model): ModelEntry {
  const contextWindows = model.capabilities.contextWindows.map(
    ({ tokens }) => tokens,
  );
  const defaultContextWindow = model.defaultModelConfig?.context?.contextWindow;
  return {
    key: model.key,
    display_name: model.displayName,
    format: 'openai',
    is_vl: model.capabilities.vision,
    is_reasoning: model.capabilities.reasoning.supported,
    source: model.source,
    url: '',
    max_input_tokens: model.limits.maxContextTokens,
    max_output_tokens: declaredOutputTokens(model) ?? 8_192,
    ...(contextWindows.length > 0
      ? { available_context_windows: contextWindows }
      : {}),
    ...(defaultContextWindow !== undefined
      ? { default_context_window: defaultContextWindow }
      : {}),
    efforts: [...model.capabilities.reasoning.supportedEfforts],
    enable: model.enabled !== false,
    is_default: model.isDefault === true,
    is_new: false,
    tags: null,
    model_provider: model.source,
  };
}

/** Local custom models keep their editable entries; provider models fill the rest. */
// ローカルのカスタムモデルについては編集可能な項目を保ち、残りをプロバイダーのモデルで埋める。
function mergeModelEntries(
  registryModels: readonly ModelEntry[],
  providerModels: readonly ModelEntry[],
): ModelEntry[] {
  // 【補足】Map は挿入順を保つ。先にレジストリ（ローカル編集可能な定義）を入れ、
  // 同じ key のプロバイダーモデルは追加しないので「レジストリ側が優先」になる。
  const byKey = new Map<string, ModelEntry>();
  for (const model of registryModels) byKey.set(model.key, model);
  for (const model of providerModels) {
    if (!byKey.has(model.key)) byKey.set(model.key, model);
  }
  return [...byKey.values()];
}

/** Shared /model and /agents model rows, including local registry entries. */
// ローカルのレジストリ項目を含め、/model と /agents で共用するモデルの一覧行。
export function useModelSelectionEntries(
  config: Config | undefined,
  modelListRevision: number,
  listedModels: readonly Model[] = [],
) {
  // 【補足】値そのものは使わず「呼ぶと再レンダーを起こす」強制更新用カウンターとして useReducer を使っている。
  // レジストリは React の state ではないため、初期化完了を画面に反映するにはこの再描画が必要。
  const [, reloadRegistry] = useReducer((value: number) => value + 1, 0);
  // The registry is the metadata source for protocol labels and local model
  // edits. Sessions started straight on a custom provider never go through
  // the Qoder runtime path that populates it.
  // プロトコルの表示名やローカルでモデルを編集するためのメタデータはレジストリから取得する。
  // カスタムプロバイダーで直接開始したセッションは、レジストリに値を登録する Qoder ランタイムの処理を通らない。
  useEffect(() => {
    if (!config) return;
    const providers = config.getLoadedSettings().merged.providers;
    if (!providers || Object.keys(providers).length === 0) return;
    if (config.getCustomProviderRegistry().getPublicModels().length > 0) return;
    // 【補足】非同期初期化の完了前にアンマウント／config 変更が起きた場合に、古い Promise の結果で
    // 再描画しないためのフラグ（React でよく使うキャンセルパターン）。
    // 条件: providers 設定があり、かつレジストリがまだ空のときだけ initializeCustomProviders() を呼ぶ。
    let cancelled = false;
    void config.initializeCustomProviders().then(
      () => {
        if (!cancelled) reloadRegistry();
      },
      () => {
        // Keep the manager-backed rows; labels fall back to the provider id.
        // マネージャーから取得した行は残し、ラベルがなければプロバイダー ID を使う。
      },
    );
    return () => {
      cancelled = true;
    };
  }, [config]);
  const liveModels = useModelList(config, modelListRevision, listedModels);
  // 【補足】レジストリのモデルは能力情報が乏しいため、入力 128,000 / 出力 8,192 トークンなどの
  // 仮の値で ModelEntry を作る。正確な値を持つライブ一覧と同じ key があれば、上の merge でレジストリ側が残る点に注意。
  const registryModels = config
    ? config
        .getCustomProviderRegistry()
        .getPublicModels()
        .map(
          (model): ModelEntry => ({
            key: model.key,
            display_name: model.displayName,
            format: model.format,
            is_vl: false,
            is_reasoning: Boolean(model.capabilities?.thinking),
            source: 'custom',
            url: '',
            max_input_tokens: 128_000,
            max_output_tokens: 8_192,
            efforts: model.capabilities?.thinking?.supportedEffortLevels
              ? [...model.capabilities.thinking.supportedEffortLevels]
              : undefined,
            enable: true,
            is_default: false,
            is_new: false,
            tags: null,
            model_provider: model.providerId,
          }),
        )
    : [];
  const merged = mergeModelEntries(
    registryModels,
    liveModels.map(toModelEntry),
  );
  const qoderModels = merged.filter(
    (model) => model.source === QODER_PROVIDER_ID,
  );
  const customProviderModels = merged.filter(
    (model) => model.source !== QODER_PROVIDER_ID,
  );
  return {
    models: merged,
    customProviderModels,
    // Qwen order: Qoder catalog entries first, then local/provider models.
    // Qwen の表示順は Qoder のカタログ項目が先、続いてローカルやプロバイダーのモデル。
    selectableModels: [...qoderModels, ...customProviderModels],
  };
}
