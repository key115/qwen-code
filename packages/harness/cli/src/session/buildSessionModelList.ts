/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Config,
  type Model,
  type QoderListedModel,
  getSupportedContextWindows,
  isDirectConnectionModel,
} from '@qwen-code/core';

import type { SessionModelInfo, SessionModelSource } from './sessionModels.js';

// 【補足】このファイルの役割: ModelProviderManager が列挙したモデル（core の Model）を、
// セッションのコントローラー（SDK・TUI・ワーカー）に公開する SessionModelInfo の一覧へ変換する。
// 変換時に API キーなどの接続用秘密情報を出力へ含めないのが重要な設計方針。
// 主な呼び出し元:
//   - packages/harness/cli/src/worker/availableModelsSnapshot.ts（buildSessionModelList）
//   - packages/harness/cli/src/ui/session/localTuiSessionAdapter.ts（projectSessionListedModels）

// 【補足】モデルの出所を SessionModelSource に分類する。直接接続モデルは 'user'、
// カタログ由来は 'organization' / 'custom' をそのまま、それ以外は 'system'。
function listedModelSource(model: QoderListedModel): SessionModelSource {
  if (isDirectConnectionModel(model)) return 'user';
  return model.catalogSource === 'organization' ||
    model.catalogSource === 'custom'
    ? model.catalogSource
    : 'system';
}

/** Projects a listed server-provider model; direct-connection secrets are not copied. */
// 一覧にあるサーバープロバイダーのモデルを変換する。直接接続用の秘密情報はコピーしない。
// 【補足】`x || undefined` は「false なら undefined にしてフィールドごと省く」ための書き方
// （JSON シリアライズ時に undefined のキーは出力されない）。推論強度（effort）は 'none' を除いた
// ものを efforts に、'none' が選べるなら supportsDisabled=true として表す。
// 接続情報（connection）からは url・model・provider だけを写し、秘密情報は写さない。
function listedModelToInfo(model: QoderListedModel): SessionModelInfo {
  const efforts = model.capabilities.reasoning.supportedEfforts;
  const enabledEfforts = efforts.filter((effort) => effort !== 'none');
  const windows = model.capabilities.contextWindows.map(
    (window) => window.tokens,
  );
  const defaultEffort = model.defaultModelConfig?.reasoning?.effort;
  const defaultContextWindow = model.defaultModelConfig?.context?.contextWindow;
  const connection = model.connection;
  const info: SessionModelInfo = {
    value: model.key,
    modelId: model.key,
    displayName: model.displayName,
    description: model.description ?? '',
    descriptionEn: model.descriptionEn ?? '',
    source: listedModelSource(model),
    isDefault: model.isDefault || undefined,
    isEnabled: model.enabled !== false,
    isNew: model.isNew || undefined,
    isReasoning: model.capabilities.reasoning.supported || undefined,
    isVl: model.capabilities.vision || undefined,
  };
  if (model.outerProvider) info.outerProvider = model.outerProvider;
  if (enabledEfforts.length > 0) info.efforts = enabledEfforts;
  if (defaultEffort) info.defaultEffort = defaultEffort;
  if (efforts.includes('none')) info.supportsDisabled = true;
  const availableContextWindows = getSupportedContextWindows({
    availableContextWindows: windows.length > 0 ? windows : undefined,
    maxInputTokens: model.limits.maxContextTokens,
  });
  if (availableContextWindows.length > 0) {
    info.availableContextWindows = availableContextWindows;
  }
  if (defaultContextWindow !== undefined) {
    info.defaultContextWindow = defaultContextWindow;
  }
  info.maxInputTokens = model.limits.maxContextTokens;
  if (model.limits.maxOutputTokens !== undefined) {
    info.maxOutputTokens = model.limits.maxOutputTokens;
  }
  if (model.tags && model.tags.length > 0) info.tags = [...model.tags];
  if (model.strategies && model.strategies.length > 0) {
    info.strategies = [...model.strategies];
  }
  info.format = model.format ?? connection?.format ?? 'openai';
  if (model.serverScene) info.serverScene = model.serverScene;
  if (model.icon) info.icon = model.icon;
  if (connection?.url) info.url = connection.url;
  if (connection?.model) info.model = connection.model;
  if (connection?.provider) info.provider = connection.provider;
  return info;
}

/**
 * Projects a model snapshot onto the session model list: the server models
 * plus direct-connection models listed by the provider. Custom Provider
 * models stay local to the session.
 */
// モデルのスナップショットから、サーバーモデルとプロバイダーが列挙した
// 直接接続モデルでセッションのモデル一覧を作る。カスタムプロバイダーの
// モデルはセッション内だけで使う。
export function projectSessionListedModels(
  models: readonly Model[],
  options: { outerProviders?: readonly string[] } = {},
): SessionModelInfo[] {
  const requestedOuterProviders = options.outerProviders
    ? new Set(options.outerProviders)
    : undefined;
  const out: SessionModelInfo[] = [];
  const seen = new Set<string>();
  // 【補足】source が 'qoder'（サーバー提供のモデル）だけを対象にし、outerProviders が指定されて
  // いれば外部プロバイダーを絞り込み、同じ key の重複を除く。
  for (const model of models as readonly QoderListedModel[]) {
    if (model.source !== 'qoder') continue;
    if (
      model.outerProvider !== undefined &&
      requestedOuterProviders !== undefined &&
      !requestedOuterProviders.has(model.outerProvider)
    ) {
      continue;
    }
    if (seen.has(model.key)) continue;
    seen.add(model.key);
    out.push(listedModelToInfo(model));
  }
  return out;
}

/**
 * Build the full session model list a controller should see from the
 * session's ModelProviderManager snapshot. The output deliberately carries no
 * connection secrets.
 *
 * @param config - Application configuration
 */
// セッションの ModelProviderManager の
// スナップショットから、コントローラーに公開するモデルの全一覧を作る。接続用の秘密情報は
// 出力に含めない。
// 引数：config：アプリケーション設定
export async function buildSessionModelList(
  config: Config,
  options: { outerProviders?: readonly string[] } = {},
): Promise<SessionModelInfo[]> {
  return projectSessionListedModels(
    await config.getModelProviderManager().listModels(),
    options,
  );
}

/**
 * Build a model list for SDK on-demand queries: refreshes the session's
 * ModelProviderManager live (optionally appending external-provider channels)
 * and projects the result like buildSessionModelList(). Errors propagate.
 */
// SDK からの要求時にモデル一覧を作る。セッションの ModelProviderManager を
// その場で更新し、必要に応じて外部プロバイダーのチャネルを加え、
// buildSessionModelList() と同じ方法で結果を変換する。エラーは呼び出し元に伝える。
export async function buildLiveSessionModelList(
  config: Config,
  options: { outerProviders?: readonly string[] } = {},
): Promise<SessionModelInfo[]> {
  // 【補足】skipCache: true でキャッシュを使わず最新の一覧を取得する。
  // packages/harness/cli/daemon-host.ts から再公開され、製品側デーモンが利用する。
  const models = await config.getModelProviderManager().listModels({
    skipCache: true,
    ...(options.outerProviders?.length
      ? { outerProviders: options.outerProviders }
      : {}),
  });
  return projectSessionListedModels(models, options);
}
