/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: TUI の /model 画面から、ユーザー独自のモデルプロバイダー
// （Custom Provider: OpenAI 互換 API のエンドポイントなど）を追加・編集・削除する処理。
// 呼び出し元: ui/components/ModelSelector.tsx、ui/components/shared/LocalCustomModelForm.tsx、
// ui/components/shared/CustomModelDeleteDialog.tsx。
// 設定ファイルの実際の読み書きは core の CustomProviderManager（config.getCustomProviderManager()）に任せ、
// ここでは「操作してよいか」の確認と、保存後の再読み込み・反映確認だけを行う。

import {
  customModelProviderConfigError,
  parseCustomProviderSettings,
  type Config,
  type CustomModelProviderConfigInput,
  type CustomProviderModelEdit,
} from '@qwen-code/core';
import { resolveEnvVarsInObject } from '@qwen-code/resource';

/** TUI 只编排会话准入与刷新；配置读写交给共享管理器。 */
// TUI はセッションでの操作可否の確認と再読み込みの段取りだけを担い、設定の読み書きは共有のマネージャーに任せる。
// 【補足】追加の手順:
// 1. ローカルのカスタムプロバイダー機能が使えるか確認（ensureLocalAccess）し、ユーザー設定が書き込み可能か確認。
// 2. manager.check() で入力値を検証（接続確認などを含む【推測】）。
// 3. 環境変数参照（$VAR など）を展開して設定を解析し、同じ「プロバイダーID/モデルID」が既に無いか確認。
// 4. 中断（AbortSignal）されていなければ onPersist を通知して保存（manager.create）。
// 5. 設定を再読み込みし、新しいモデルが実際に使える状態か（applied）を返す。
export async function createLocalProviderFromTui(
  config: Config,
  input: CustomModelProviderConfigInput,
  options?: { signal?: AbortSignal; onPersist?: () => void },
): Promise<{ modelKey: string; applied: boolean }> {
  await ensureLocalAccess(config);
  if (config.getLoadedSettings().user.readOnly) {
    throw customModelProviderConfigError(
      'persistFailed',
      'User settings are not writable',
    );
  }
  const manager = config.getCustomProviderManager();
  options?.signal?.throwIfAborted();
  await manager.check(input, options?.signal);
  // 【補足】分割代入の残余（rest）構文。providerId を取り出し、残りのプロパティを setting にまとめる。
  const { providerId, ...setting } = input;
  const parsed = parseCustomProviderSettings(
    resolveEnvVarsInObject({ [providerId]: setting }),
  );
  for (const model of parsed.providers[0]!.models.values()) {
    if (
      await config
        .getModelProviderManager()
        .getModel(`${providerId}/${model.modelId}`)
    ) {
      throw customModelProviderConfigError(
        'alreadyExists',
        'Model key already exists',
      );
    }
  }
  // Cancellation is supported until persistence starts; saved settings cannot be undone here.
  // 永続化を始めるまでは取り消せる。
  // 保存済みの設定はここでは元に戻せない。
  options?.signal?.throwIfAborted();
  options?.onPersist?.();
  await manager.create(input);
  const modelKey = `${providerId}/${parsed.providers[0]!.models.keys().next().value}`;
  return applySavedModel(config, modelKey);
}

// 【補足】ディスク上の設定ファイルからモデル設定を読み直し、カスタムプロバイダーの最新状態を返す。
export async function refreshLocalProvidersFromTui(
  config: Config,
): ReturnType<Config['replaceCustomProviderSettings']> {
  await config.reloadModelConfigFromDisk();
  return config.getCustomProvidersState();
}

/** 会话只允许操作没有受信任来源覆盖的单模型 user 配置。 */
// セッションから操作できるのは、信頼された別の出所で上書きされていない、単一モデルのユーザー設定だけ。
// 【補足】戻り値は「削除・編集できない理由」で、undefined なら操作可能:
// - 'unavailable': ローカルのカスタムプロバイダー機能が無効、modelKey の形式が不正、設定の解析に問題がある。
// - 'source': --settings フラグ・（信頼済みワークスペースの）プロジェクト/ローカル設定で同じプロバイダーが
//   定義されている、設定の読み込みエラーがある、ユーザー設定が読み取り専用、などで「その設定元で編集すべき」。
// - 'shared': 1 つのプロバイダー定義に複数モデルがあり、1 モデルだけ消すと他も巻き込むため不可。
// CustomModelDeleteDialog.tsx がこの理由に応じた案内文を出す。
export function getLocalProviderDeletionBlock(
  config: Config,
  modelKey: string,
): 'source' | 'shared' | 'unavailable' | undefined {
  const settings = config.getLoadedSettings();
  if (config.getCustomProviderAccessMode() !== 'local') return 'unavailable';
  const slash = modelKey.indexOf('/');
  if (slash <= 0) return 'unavailable';
  const providerId = modelKey.slice(0, slash);
  const overrides = [
    settings.flag,
    ...(settings.isTrusted ? [settings.project, settings.local] : []),
  ];
  if (
    settings.errors.length ||
    settings.user.readOnly ||
    overrides.some((file) =>
      Object.hasOwn(file.settings.providers ?? {}, providerId),
    )
  )
    return 'source';
  const own = settings.user.settings.providers?.[providerId];
  if (!own) return 'source';
  const parsed = parseCustomProviderSettings(
    resolveEnvVarsInObject({ [providerId]: own }),
  );
  const models = parsed.providers[0]?.models;
  if (!models || parsed.issues.length) return 'unavailable';
  if (models.size !== 1) return 'shared';
  if (`${providerId}/${models.keys().next().value}` !== modelKey)
    return 'source';
  return undefined;
}

// 【補足】編集可能なモデルなら、編集フォームに初期表示する現在値を返す。編集不可なら undefined。
export function getLocalModelEdit(
  config: Config,
  modelKey: string,
): CustomProviderModelEdit | undefined {
  if (getLocalProviderDeletionBlock(config, modelKey)) return undefined;
  return config.getCustomProviderManager().getModelEdit(modelKey);
}

// 【補足】既存モデルの設定（ベース URL・API キー・モデル情報）を更新し、再読み込みして反映状況を返す。
export async function updateLocalModelFromTui(
  config: Config,
  original: CustomProviderModelEdit,
  input: {
    baseUrl: string;
    apiKey?: string;
    model: CustomProviderModelEdit['model'];
  },
): Promise<{ modelKey: string; applied: boolean }> {
  await ensureLocalAccess(config);
  ensureUserOwnedModel(config, original.modelKey);
  await config.getCustomProviderManager().updateModel(original, input);
  return applySavedModel(config, original.modelKey);
}

// 【補足】ユーザー設定が持つモデルを削除し、設定を再読み込みする。
export async function deleteLocalProviderFromTui(
  config: Config,
  modelKey: string,
): Promise<void> {
  await ensureLocalAccess(config);
  ensureUserOwnedModel(config, modelKey);
  await config.getCustomProviderManager().deleteModel(modelKey);
  await refreshLocalProvidersFromTui(config);
}

// 【補足】カスタムプロバイダーの管理方式が 'local'（このマシンの設定ファイルで管理）で、
// アクセス確認にも通る場合だけ処理を続ける。それ以外は accessDenied エラーを投げる。
async function ensureLocalAccess(config: Config): Promise<void> {
  if (
    config.getCustomProviderAccessMode() !== 'local' ||
    !(await config.ensureCustomProvidersAccess())
  ) {
    throw customModelProviderConfigError(
      'accessDenied',
      'Local Custom Providers are unavailable',
    );
  }
}

// 【補足】getLocalProviderDeletionBlock が理由を返したら（＝ユーザー設定の単独モデルでなければ）例外にする。
function ensureUserOwnedModel(config: Config, modelKey: string): void {
  if (getLocalProviderDeletionBlock(config, modelKey)) {
    throw customModelProviderConfigError(
      'accessDenied',
      'This configuration must be edited in its source settings',
    );
  }
}

async function applySavedModel(
  config: Config,
  modelKey: string,
): Promise<{ modelKey: string; applied: boolean }> {
  try {
    const state = await refreshLocalProvidersFromTui(config);
    return {
      modelKey,
      applied:
        state.status === 'active' &&
        (await config.getModelProviderManager().getModel(modelKey)) !==
          undefined,
    };
  } catch {
    // 写入已完成，刷新失败不能诱导用户重复创建。
    // 書き込みは完了しているので、再読み込みの失敗を理由にユーザーへ再作成させてはいけない。
    // 【補足】ここでエラーを投げると、UI が「作成失敗」と表示してユーザーが同じモデルをもう一度
    // 作ろうとし、alreadyExists エラーになってしまう。そのため applied: false として成功扱いで返す。
    return { modelKey, applied: false };
  }
}
