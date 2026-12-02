/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ProviderModelConfig,
  Config,
  ProviderConfig,
} from '@qwen-code/qwen-code-core';
import {
  ALL_PROVIDERS,
  applyProviderInstallPlan,
  buildInstallPlan,
  getModelsForProviderProtocol,
  buildProviderTemplate,
  computeModelListVersion,
  discoverProviderModels,
  getDefaultModelIds,
  PROVIDER_METADATA_NS,
  providerMatchesCredentials,
  resolveBaseUrl,
  resolveMetadataKey,
  tryResolveModelProtocol,
  resolveOwnsModel,
} from '@qwen-code/qwen-code-core';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import { t } from '../../i18n/index.js';
import { createLoadedSettingsAdapter } from '../../config/loadedSettingsAdapter.js';
import { getModelProvidersOwnerScope } from '../../config/modelProvidersScope.js';
import { getErrorMessage } from '../../utils/errors.js';

// 【補足】このファイルの役割: 組み込みプロバイダー（Coding Plan / Token Plan 等、モデル一覧が
// プリセットとして CLI に同梱されているもの）のモデル定義テンプレートが更新されたことを起動時に検出し、
// ユーザーに「更新する / 後で / スキップ」を尋ねて settings.json の modelProviders を更新する
// React フック useProviderUpdates を提供する。
// - 呼び出し元: packages/cli/src/ui/AppContainer.tsx（useProviderUpdates(...)）。戻り値の
//   providerUpdateRequest は UIStateContext 経由で packages/cli/src/ui/components/DialogManager.tsx に渡り、
//   ProviderUpdatePrompt.tsx（確認ダイアログ）が表示される。
// - 判定の基準は settings の `providerMetadata.<key>` 名前空間に保存された状態
//   （version: インストール時のモデル一覧バージョン、ignoredVersion: スキップした版、
//   postponedVersion/postponedAt: 「後で」を選んだ版と時刻、servedModels: API キーに提供されていた
//   モデル一覧など）。
// - モデル探索（discovery、`/models` API）に対応するプロバイダーは、保存済み API キーで実際に
//   使えるモデルだけに更新内容を絞り込む（narrowToServedModels）。
// - 実際の設定書き換えは core の buildInstallPlan() / applyProviderInstallPlan() で行う。

// ---------------------------------------------------------------------------
// Public types
// 公開する型
// ---------------------------------------------------------------------------

// 【補足】更新前後のモデル ID の差分。currentModelAffected は、現在選択中のモデルが削除対象に含まれるか。

export interface ModelUpdateDiff {
  added: string[];
  removed: string[];
  currentModelAffected: boolean;
}

// 【補足】ダイアログでのユーザーの選択: 更新する / 後で（24 時間は再度尋ねない）/ この版はスキップ。
export type UpdateChoice = 'update' | 'later' | 'skip';

export interface ProviderUpdateEntry {
  providerLabel: string;
  diff: ModelUpdateDiff;
}

// 【補足】ダイアログ表示の要求。entries は 1 回のダイアログでまとめて尋ねるプロバイダーの一覧、
// onConfirm はユーザーの選択を受け取るコールバック。
export interface ProviderUpdateRequest {
  /** Distinct per prompt, so the dialog remounts with a fresh selection. （プロンプトごとに異なる値。ダイアログが新しい選択状態で再マウントされるようにする。） */
  id: number;
  entries: ProviderUpdateEntry[];
  onConfirm: (choice: UpdateChoice) => void;
}

// ---------------------------------------------------------------------------
// Internal helpers
// 内部の補助関数
// ---------------------------------------------------------------------------

// 【補足】settings の providerMetadata.<key> に保存されるプロバイダーごとの状態。

interface ProviderMetadata {
  version?: string;
  baseUrl?: string;
  ignoredVersion?: string;
  postponedVersion?: string;
  postponedAt?: number;
  /** Built-in model ids served to the key when the provider was last checked. （前回の確認時に、その API キーに提供されていた組み込みモデルの ID。） */
  servedModels?: string[];
  /** Unserved built-ins retained to protect the selected model. （選択中のモデルを守るために残している、提供されていない組み込みモデル。） */
  retainedModels?: string[];
  /** Served model ids whose re-check prompt was answered with "Later". （再確認のプロンプトに「後で」と答えた時点の提供モデル ID。） */
  postponedServedModels?: string[];
}

// "Later" suppresses re-prompting for the same version for this long, so a
// user who defers is not nagged on every launch. A new model-list version
// still re-prompts immediately (postponedVersion no longer matches).
// 「後で」を選ぶと、同じバージョンについてはこの期間再び尋ねないので、先送りしたユーザーが
// 起動のたびに催促されることはない。新しいモデル一覧のバージョンなら（postponedVersion が
// 一致しなくなるので）すぐに再び尋ねる。
const LATER_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24h （24 時間）
// Persist tombstones so lower-scope postponements cannot reappear on reload.
// 下位スコープの先送り設定が再読み込み時に復活しないよう、「消去済み」を示す値（tombstone）を保存する。
// 【補足】設定は複数スコープ（ユーザー / ワークスペース等）がマージされるため、キーを単に削除すると
// 別スコープの古い値が見えてしまう。空文字・空配列で明示的に上書きする。
const CLEARED_POSTPONEMENT = {
  postponedVersion: '',
  postponedServedModels: [] as string[],
  postponedAt: undefined,
};

// 【補足】マージ済み設定から providerMetadata.<metadataKey> を取り出す。無ければ空オブジェクト。
function getProviderMetadata(
  settings: LoadedSettings,
  metadataKey: string,
): ProviderMetadata {
  const mergedSettings = settings.merged as Record<string, unknown>;
  const ns = mergedSettings[PROVIDER_METADATA_NS] as
    | Record<string, unknown>
    | undefined;
  if (!ns) return {};
  const metadata = ns[metadataKey];
  return metadata && typeof metadata === 'object'
    ? (metadata as ProviderMetadata)
    : {};
}

// ---------------------------------------------------------------------------
// Migration: move legacy top-level keys into providerMetadata namespace
// 移行処理: 旧形式のトップレベルのキーを providerMetadata 名前空間へ移す
// ---------------------------------------------------------------------------

// 【補足】旧キー名 → 新しい名前空間内のキー名の対応。

const LEGACY_KEY_MAP: Record<string, string> = {
  codingPlan: 'coding-plan',
  tokenPlan: 'token-plan',
};

// 【補足】旧形式（settings のトップレベルに codingPlan 等がある）を
// providerMetadata.<newKey>.<field> へ書き写し、旧キーを削除する。
// 書き込み先は modelProviders を所有しているスコープ（無ければユーザースコープ）。
function migrateProviderMetadata(settings: LoadedSettings): void {
  const mergedSettings = settings.merged as Record<string, unknown>;
  const persistScope =
    getModelProvidersOwnerScope(settings) ?? SettingScope.User;
  let migrated = false;

  const migrateKey = (oldKey: string, newKey: string) => {
    const data = mergedSettings[oldKey];
    if (!data || typeof data !== 'object') return;
    const entries = data as Record<string, unknown>;
    for (const [field, value] of Object.entries(entries)) {
      if (value !== undefined) {
        settings.setValue(
          persistScope,
          `${PROVIDER_METADATA_NS}.${newKey}.${field}`,
          value,
        );
      }
    }
    settings.setValue(persistScope, oldKey, undefined);
    migrated = true;
  };

  for (const [oldKey, newKey] of Object.entries(LEGACY_KEY_MAP)) {
    migrateKey(oldKey, newKey);
  }

  for (const provider of ALL_PROVIDERS) {
    const key = resolveMetadataKey(provider);
    if (!key) continue;
    if (mergedSettings[key] && typeof mergedSettings[key] === 'object') {
      migrateKey(key, key);
    }
  }

  if (migrated) {
    // eslint-disable-next-line no-console
    console.log(
      '[info] Migrated provider metadata to providerMetadata namespace.',
    );
  }
}

// ---------------------------------------------------------------------------

// 【補足】既存のモデル ID 一覧と新しい一覧から、追加・削除されたモデルを計算する。
function computeModelDiff(
  existingModelIds: string[],
  newModelIds: string[],
  currentModel: string,
): ModelUpdateDiff {
  const existingSet = new Set(existingModelIds);
  const newSet = new Set(newModelIds);

  const added = newModelIds.filter((id) => !existingSet.has(id));
  const removed = existingModelIds.filter((id) => !newSet.has(id));
  const currentModelAffected = removed.includes(currentModel);

  return { added, removed, currentModelAffected };
}

// 【補足】ユーザーに提示する候補となった 1 プロバイダー分の更新情報。
// findAllPendingUpdates() で作られ、narrowToServedModels() で探索結果により絞り込まれる。
interface PendingUpdate {
  provider: ProviderConfig;
  metadataKey: string;
  baseUrl: string;
  currentVersion: string;
  /**
   * The stored version already matches the preset. Such an install is only
   * re-checked for a change in the models served to its key.
   *
   * 日本語
   * 保存済みのバージョンがすでにプリセットと一致している。このようなインストールは、
   * その API キーに提供されるモデルの変化についてだけ再確認される。
   */
  upToDate: boolean;
  /** Served model ids recorded by the last check. （前回の確認で記録された提供モデル ID。） */
  storedServedModels?: string[];
  storedRetainedModels?: string[];
  /** Served model ids postponed by "Later", set only while the cooldown runs. （「後で」で先送りした提供モデル ID。クールダウン中だけ設定される。） */
  postponedServedModels?: string[];
  existingModelIds: string[];
  diff: ModelUpdateDiff;
  /** Key for `/models`, set only for providers that support discovery. （`/models` 呼び出し用の API キー。モデル探索に対応するプロバイダーだけ設定される。） */
  discoveryApiKey?: string;
  /**
   * Built-in model ids to install, when discovery narrowed the list. The
   * prompt's diff is computed from the same list. Unset means every built-in.
   *
   * 日本語
   * 探索によって一覧が絞り込まれた場合にインストールする組み込みモデルの ID。
   * プロンプトの差分も同じ一覧から計算される。未設定ならすべての組み込みモデル。
   */
  installModelIds?: string[];
  /** Sorted built-in model ids served to the key, when narrowed. （絞り込まれた場合の、API キーに提供される組み込みモデル ID（ソート済み）。） */
  servedModels?: string[];
  retainedModels?: string[];
}

function resolveDiscoveryApiKey(provider: ProviderConfig): string | undefined {
  // Owned models always carry the provider's envKey, so the stored key is
  // read from that variable.
  // プロバイダーが所有するモデルは常にプロバイダーの envKey を持つので、保存済みの API キーは
  // その環境変数から読む。
  // 【補足】探索非対応、または envKey が無ければ undefined（＝探索しない）。
  if (!provider.supportsModelDiscovery || typeof provider.envKey !== 'string') {
    return undefined;
  }
  return process.env[provider.envKey]?.trim() || undefined;
}

// 【補足】設定から読んだ unknown 値が文字列配列なら返す（型ガード `id is string` で検証）。
function readModelIdList(value: unknown): string[] | undefined {
  return Array.isArray(value) &&
    value.every((id): id is string => typeof id === 'string')
    ? value
    : undefined;
}

// 【補足】2 つのモデル ID 配列が順序まで含めて等しいか（b が undefined なら false）。
function sameModelIds(a: readonly string[], b: readonly string[] | undefined) {
  return (
    b !== undefined && a.length === b.length && a.every((id, i) => id === b[i])
  );
}

function isCooldownActive(postponedAt: unknown): boolean {
  // Negative elapsed time (a backward clock jump) is treated as expired so
  // the prompt is not suppressed until the wall clock catches up.
  // 経過時間が負（時計が過去に戻った）の場合は期限切れとして扱い、実時間が追いつくまで
  // プロンプトが抑止され続けることがないようにする。
  if (typeof postponedAt !== 'number') return false;
  const elapsed = Date.now() - postponedAt;
  return elapsed >= 0 && elapsed < LATER_COOLDOWN_MS;
}

// 【補足】設定 modelProviders のうち、このプロバイダーのプロトコルに属し、かつプロバイダーが
// 所有する（ownsModel が true の）インストール済みモデル定義を返す。
function readInstalledOwnedModels(
  settings: LoadedSettings,
  provider: ProviderConfig,
): ProviderModelConfig[] {
  if (!provider.protocol) return [];
  const ownsModel = resolveOwnsModel(provider);
  return getModelsForProviderProtocol(
    settings.merged.modelProviders,
    provider.protocol,
    settings.merged.providerProtocol,
  ).filter((model) => !ownsModel || ownsModel(model));
}

function getInstalledOwnedModelIds(
  settings: LoadedSettings,
  provider: ProviderConfig,
): string[] {
  // Only compare built-in model IDs — user-added custom models should not
  // appear as "removed" in the diff since they were never part of the
  // provider's built-in list. Uses the same reader as the update itself, so
  // a built-in stored on the Responses wire counts as installed.
  // 組み込みモデルの ID だけを比較する — ユーザーが追加したカスタムモデルは、もともと
  // プロバイダーの組み込み一覧に含まれていないので、差分で「削除」として出てはならない。
  // 更新処理自体と同じ読み取り関数を使うので、Responses 形式（wire）で保存された組み込みモデルも
  // インストール済みとして数えられる。
  const builtinIds = new Set(getDefaultModelIds(provider));
  return [
    ...new Set(
      readInstalledOwnedModels(settings, provider)
        .map((model) => model.id)
        .filter((id) => builtinIds.has(id)),
    ),
  ];
}

// 【補足】全プロバイダーを走査し、更新を提示すべき候補を集める。判定の流れ:
// 1. providerMetadata にバージョンが記録されていない（未インストール）ならスキップ。
// 2. 現在のプリセットからモデル一覧のバージョンを計算し、保存済みと比較（upToDate）。
// 3. 最新かつ探索不可 → 何もしない。古いが ignoredVersion（スキップ済み）と同じ → 何もしない。
// 4. 古い版で「後で」のクールダウン中かつ同じ版 → 何もしない。
// 5. それ以外は差分を計算して候補に加える（最新でも探索可能なら提供モデルの変化を後で確認する）。
function findAllPendingUpdates(
  settings: LoadedSettings,
  currentModel: string,
): PendingUpdate[] {
  const results: PendingUpdate[] = [];
  for (const provider of ALL_PROVIDERS) {
    const metadataKey = resolveMetadataKey(provider);
    if (!metadataKey) continue;

    const metadata = getProviderMetadata(settings, metadataKey);
    if (!metadata.version) continue;

    const baseUrl = metadata.baseUrl || resolveBaseUrl(provider);
    const currentVersion = computeModelListVersion(
      buildProviderTemplate(provider, baseUrl),
    );
    const discoveryApiKey = resolveDiscoveryApiKey(provider);

    // An up-to-date install is still re-checked when the provider supports
    // discovery: the models served to the key can change without a preset
    // change (a different key, plan or entitlement).
    // 最新のインストールでも、プロバイダーが探索に対応していれば再確認する: API キーに提供される
    // モデルはプリセットの変更なしに変わりうる（別のキー、プラン、利用権限）。
    const upToDate = metadata.version === currentVersion;
    if (upToDate && !discoveryApiKey) continue;
    if (!upToDate && metadata.ignoredVersion === currentVersion) continue;

    // A "later" choice suppresses re-prompting for the same version while the
    // cooldown is active. A new version (postponedVersion mismatch) re-prompts.
    // An up-to-date install is postponed per served-model set instead, which
    // is only known after discovery.
    // 「後で」を選ぶと、クールダウン中は同じバージョンについて再び尋ねない。新しいバージョン
    // （postponedVersion の不一致）なら尋ねる。最新のインストールは代わりに提供モデル集合ごとに
    // 先送りされるが、それは探索の後でしか分からない。
    const cooldownActive = isCooldownActive(metadata.postponedAt);
    if (
      !upToDate &&
      cooldownActive &&
      metadata.postponedVersion === currentVersion
    ) {
      continue;
    }
    const storedServedModels = readModelIdList(metadata.servedModels);
    const postponedServedModels = cooldownActive
      ? readModelIdList(metadata.postponedServedModels)
      : undefined;

    const existingModelIds = getInstalledOwnedModelIds(settings, provider);
    // 【補足】`!` は非 null アサーション（null/undefined でないとコンパイラーに伝える。実行時チェックはない）。
    const newModelIds = provider.models!.map((s) => s.id);
    const diff = computeModelDiff(existingModelIds, newModelIds, currentModel);

    results.push({
      provider,
      metadataKey,
      baseUrl,
      currentVersion,
      upToDate,
      ...(storedServedModels ? { storedServedModels } : {}),
      storedRetainedModels: readModelIdList(metadata.retainedModels),
      ...(postponedServedModels ? { postponedServedModels } : {}),
      existingModelIds,
      diff,
      ...(discoveryApiKey ? { discoveryApiKey } : {}),
    });
  }
  return results;
}

/**
 * Narrow a pending update to the built-in models served to the stored key,
 * the same filter the setup wizard applies at install time. Without it, an
 * update would install every built-in model, including ones the key's plan
 * or region rejects (403/404). Falls back to the full built-in list when
 * discovery fails or matches no built-in model.
 *
 * 日本語
 * 保留中の更新を、保存済みの API キーに提供されている組み込みモデルだけに絞り込む。これはセットアップ
 * ウィザードがインストール時に適用するのと同じ絞り込みである。これがないと、更新がすべての組み込みモデルを
 * インストールしてしまい、キーのプランや地域が拒否するもの（403/404）まで含まれてしまう。探索が失敗した
 * 場合や、どの組み込みモデルにも一致しなかった場合は、組み込みの完全な一覧にフォールバックする。
 *
 * 【補足】外部 API（プロバイダーの `/models`）への HTTP リクエストを伴う非同期処理。signal で中断できる。
 */
async function narrowToServedModels(
  pending: PendingUpdate,
  getCurrentModel: () => string,
  signal: AbortSignal,
): Promise<PendingUpdate> {
  if (!pending.discoveryApiKey) return pending;
  const builtInModels = pending.provider.models ?? [];
  const discovered = await discoverProviderModels({
    baseUrl: resolveBaseUrl(pending.provider, pending.baseUrl),
    apiKey: pending.discoveryApiKey,
    staticModels: builtInModels,
    signal,
  });
  if (!discovered) return pending;
  const servedIds = new Set(discovered.map((model) => model.id));
  const builtInIds = builtInModels.map((model) => model.id);
  const servedBuiltInIds = builtInIds.filter((id) => servedIds.has(id));
  if (servedBuiltInIds.length === 0) return pending;
  // Read the selection after the request: the user can switch models while
  // it is in flight. Discovery alone never removes the selected model, so
  // one incomplete listing cannot drop the model in use. The preset can
  // still remove it.
  // 選択中のモデルはリクエストの後で読む: リクエスト中にユーザーがモデルを切り替えることがあるため。
  // 探索だけで選択中のモデルが削除されることは決してないので、1 回の不完全な一覧で使用中のモデルが
  // 落ちることはない。プリセット側の変更では削除されうる。
  const currentModel = getCurrentModel();
  const existingIds = new Set(pending.existingModelIds);
  const keepsCurrentModel = existingIds.has(currentModel);
  // An up-to-date install keeps the user's own selection: it only adds
  // models that became served since the last check. Without a recorded
  // check nothing is added, so a model left out in /auth is not offered.
  // 最新のインストールではユーザー自身の選択を保つ: 前回の確認以降に提供されるようになったモデルだけを
  // 追加する。確認の記録がなければ何も追加しないので、/auth で外したモデルが提示されることはない。
  // 【補足】offers(id) の意味: 古い版の更新なら常に提示。最新なら「すでにインストール済み」か
  // 「前回は提供されていなかった（＝新たに提供された）」モデルだけを提示する。
  const storedServed = new Set(pending.storedServedModels ?? servedBuiltInIds);
  const offers = (id: string) =>
    !pending.upToDate || existingIds.has(id) || !storedServed.has(id);
  const installModelIds = builtInIds.filter(
    (id) =>
      (servedIds.has(id) && offers(id)) ||
      (keepsCurrentModel && id === currentModel),
  );
  // An empty install is not supported. Keep the provider unchanged until a
  // later check offers at least one built-in, rather than prompting a failure.
  // 空のインストールはサポートしていない。失敗を尋ねるのではなく、後の確認で少なくとも 1 つの
  // 組み込みモデルが提示されるまでプロバイダーを変更しないでおく。
  if (installModelIds.length === 0) return pending;
  const retainedModels = installModelIds.filter((id) => !servedIds.has(id));
  return {
    ...pending,
    installModelIds,
    servedModels: [...servedBuiltInIds].sort(),
    retainedModels: retainedModels.length ? retainedModels.sort() : undefined,
    diff: computeModelDiff(
      pending.existingModelIds,
      installModelIds,
      currentModel,
    ),
  };
}

/**
 * Whether installing a narrowed update would change nothing for the key.
 * For an up-to-date install that means no model added or removed. For a new
 * preset version it also needs every installed model to match its template,
 * which happens when the version only touches models the key is not served.
 *
 * 日本語
 * 絞り込んだ更新をインストールしても、そのキーにとって何も変わらないかどうか。最新のインストールでは
 * モデルの追加も削除もないことを意味する。新しいプリセットバージョンでは、さらにインストール済みの
 * すべてのモデルがテンプレートと一致している必要がある。これは、そのバージョンがキーに提供されていない
 * モデルだけを変更している場合に起こる。
 */
function isNarrowedUpdateNoop(
  settings: LoadedSettings,
  pending: PendingUpdate,
): boolean {
  const { installModelIds, diff } = pending;
  if (!installModelIds || diff.added.length || diff.removed.length) {
    return false;
  }
  if (pending.upToDate) return true;
  const installed = readInstalledOwnedModels(settings, pending.provider);
  const ids = new Set(installModelIds);
  return buildProviderTemplate(pending.provider, pending.baseUrl)
    .filter((model) => ids.has(model.id))
    .every((template) => {
      const model = installed.find((m) => m.id === template.id);
      if (!model) return false;
      // Owned models of discovery providers always carry the provider's
      // envKey, so every template field, envKey included, is compared.
      // 探索対応プロバイダーの所有モデルは常にプロバイダーの envKey を持つので、envKey も含めて
      // テンプレートのすべてのフィールドを比較する。
      // 【補足】JSON.stringify で値を文字列化して比較する簡易的な深い等価判定。
      return Object.entries(template).every(
        ([key, value]) =>
          JSON.stringify(model[key as keyof ProviderModelConfig]) ===
          JSON.stringify(value),
      );
    });
}

// ---------------------------------------------------------------------------
// Hook
// フック本体
// ---------------------------------------------------------------------------

/**
 * Hook for detecting and handling provider model template updates.
 * Checks ALL providers with static model lists for version changes.
 *
 * 日本語
 * プロバイダーのモデルテンプレート更新を検出して処理するフック。
 * 静的なモデル一覧を持つすべてのプロバイダーについて、バージョンの変化を確認する。
 *
 * 【補足】引数 addItem は履歴に info/error/warning メッセージを追加するコールバック。
 * 戻り値 providerUpdateRequest が undefined でない間、DialogManager が確認ダイアログを表示する。
 */
export function useProviderUpdates(
  settings: LoadedSettings,
  config: Config,
  addItem: (
    item: { type: 'info' | 'error' | 'warning'; text: string },
    timestamp: number,
  ) => void,
) {
  const [updateRequest, setUpdateRequest] = useState<
    ProviderUpdateRequest | undefined
  >();
  const migrated = useRef(false);
  // Prompts waiting for the one on screen to close. Providers with model
  // discovery prompt after their `/models` request, which can resolve while
  // another provider's prompt is still open.
  // 画面上のプロンプトが閉じるのを待っているプロンプト群。モデル探索に対応するプロバイダーは
  // `/models` リクエストの後に尋ねるので、別のプロバイダーのプロンプトが開いている間に結果が
  // 返ってくることがある。
  // 【補足】promptOpen: 現在ダイアログを表示中か。promptCount: ダイアログ ID の採番用。
  // いずれも描画に直接使わないので useRef で持つ。
  const promptQueue = useRef<PendingUpdate[][]>([]);
  const promptOpen = useRef(false);
  const promptCount = useRef(0);

  // 【補足】「更新」が選ばれたときに 1 プロバイダー分の設定を書き換える。手順:
  // 1. インストールするモデル ID（defaultIds）を決める。絞り込み結果があればそれを使うが、
  //    使用中のモデルが外れてしまう場合は使用中のモデルを残す。
  // 2. 既存のモデル定義（wireApi・envKey 等のユーザー設定）を保ったままテンプレートで上書きした
  //    定義を作り、ユーザーが追加したカスタムモデルも残す。
  // 3. buildInstallPlan() でインストール計画を作り、providerMetadata の version 等を更新、
  //    API キー環境変数とモデル選択は変更しないよう計画から削除する。
  // 4. 現在使用中のプロバイダーを更新する場合は、適用後に認証（refreshAuth）をやり直す。
  // 5. 成功/失敗を履歴に表示し、true/false を返す。
  const executeUpdate = useCallback(
    async (pending: PendingUpdate) => {
      try {
        const providerCfg = pending.provider;
        const resolved = resolveBaseUrl(providerCfg, pending.baseUrl);
        const builtInIds = getDefaultModelIds(providerCfg);
        // Re-check the selection at confirm time as well, so a narrowed
        // update never removes the model in use.
        // 確定時にも選択中のモデルを再確認し、絞り込んだ更新が使用中のモデルを削除しないようにする。
        const liveModel = config.getModel();
        const installIds = pending.installModelIds;
        const defaultIds = !installIds
          ? builtInIds
          : installIds.includes(liveModel) ||
              !pending.existingModelIds.includes(liveModel)
            ? installIds
            : builtInIds.filter(
                (id) => installIds.includes(id) || id === liveModel,
              );
        const existingModels = readInstalledOwnedModels(settings, providerCfg);
        const prebuiltModels: ProviderModelConfig[] = defaultIds.flatMap(
          (id) => {
            const installed = existingModels.filter((model) => model.id === id);
            return (installed.length ? installed : [undefined]).flatMap(
              (existing) =>
                buildInstallPlan(providerCfg, {
                  baseUrl: resolved,
                  apiKey: '',
                  modelIds: [id],
                  wireApi: existing?.wireApi,
                }).modelProviders![0]!.models.map((model) => ({
                  ...existing,
                  ...model,
                  ...(existing?.wireApi ? { wireApi: existing.wireApi } : {}),
                  envKey: existing?.envKey ?? model.envKey,
                })),
            );
          },
        );
        // Keep user-added models; a built-in model no longer served to the
        // key is dropped rather than kept as if it were custom.
        // ユーザーが追加したモデルは残す。キーに提供されなくなった組み込みモデルは、
        // カスタムモデルであるかのように残すのではなく削除する。
        prebuiltModels.push(
          ...existingModels.filter((model) => !builtInIds.includes(model.id)),
        );
        const installPlan = buildInstallPlan(providerCfg, {
          baseUrl: resolved,
          apiKey: '',
          modelIds: prebuiltModels.map((model) => model.id),
          prebuiltModels,
        });
        const providerState =
          installPlan.providerState![
            `${PROVIDER_METADATA_NS}.${pending.metadataKey}`
          ]!;
        providerState['version'] = pending.currentVersion;
        // Unset when discovery did not narrow the list, which clears the
        // served models recorded for an earlier key.
        // 探索が一覧を絞り込まなかった場合は未設定になり、以前のキーについて記録した提供モデルが消える。
        providerState['servedModels'] = pending.servedModels;
        const retainedModels =
          pending.servedModels &&
          defaultIds.filter((id) => !pending.servedModels!.includes(id)).sort();
        providerState['retainedModels'] = retainedModels ?? [];
        Object.assign(providerState, CLEARED_POSTPONEMENT);
        delete installPlan.env;
        // Template updates never change the selected model.
        // テンプレートの更新では選択中のモデルを決して変更しない。
        delete installPlan.modelSelection;
        // 【補足】更新対象のモデルのいずれかが現在の認証方式（authType）と同じプロトコルで、
        // かつ現在のベース URL・API キー環境変数と一致するなら「使用中のプロバイダー」を更新している。
        const activeConfig = config.getContentGeneratorConfig();
        const updatesActiveProvider =
          activeConfig?.authType !== undefined &&
          prebuiltModels.some(
            (model) =>
              tryResolveModelProtocol(providerCfg.protocol, model) ===
              activeConfig.authType,
          ) &&
          providerMatchesCredentials(
            providerCfg,
            activeConfig.baseUrl,
            activeConfig.apiKeyEnvKey,
          );
        const settingsAdapter = createLoadedSettingsAdapter(
          settings,
          getModelProvidersOwnerScope(settings) ?? SettingScope.User,
        );

        await applyProviderInstallPlan(installPlan, {
          settings: {
            ...settingsAdapter,
            setValue: (key, value) => {
              // Template updates never change the selected auth method.
              // テンプレートの更新では選択中の認証方式を決して変更しない。
              if (key !== 'security.auth.selectedType') {
                settingsAdapter.setValue(key, value);
              }
            },
          },
          reloadModelProviders: (mp) => config.reloadModelProvidersConfig(mp),
          ...(updatesActiveProvider && {
            refreshAuth: () => config.refreshAuth(activeConfig!.authType!),
          }),
        });

        const displayName = t(providerCfg.label);
        addItem(
          {
            type: 'info',
            text: t('{{plan}} configuration updated successfully.', {
              plan: displayName,
            }),
          },
          Date.now(),
        );

        addItem(
          {
            type: 'info',
            text: t(
              'Tip: Use /model to switch between available {{plan}} models.',
              { plan: displayName },
            ),
          },
          Date.now(),
        );

        return true;
      } catch (error) {
        addItem(
          {
            type: 'error',
            text: t('Failed to update provider configuration: {{message}}', {
              message: getErrorMessage(error),
            }),
          },
          Date.now(),
        );
        return false;
      }
    },
    [settings, config, addItem],
  );

  // 【補足】キューの先頭のプロンプトを取り出してダイアログ表示を要求する。ユーザーが選択すると
  // onConfirm が呼ばれ、選択に応じた処理の後（finally）で次のプロンプトを表示する（再帰的に順番処理）。
  const showNextPrompt = useCallback(() => {
    const pendingList = promptQueue.current.shift();
    promptOpen.current = pendingList !== undefined;
    if (!pendingList) return;

    const entries: ProviderUpdateEntry[] = pendingList.map((p) => ({
      providerLabel: t(p.provider.label),
      diff: p.diff,
    }));

    // Escape calls onConfirm straight from the keypress handler, so two
    // Escapes in one input chunk can call it twice. Answer each request once.
    // Escape はキー入力ハンドラーから直接 onConfirm を呼ぶので、1 つの入力チャンクに 2 回の Escape が
    // 含まれると 2 回呼ばれうる。各要求には 1 回だけ応答する。
    let settled = false;
    setUpdateRequest({
      id: ++promptCount.current,
      entries,
      onConfirm: async (choice: UpdateChoice) => {
        if (settled) return;
        settled = true;
        setUpdateRequest(undefined);
        try {
          if (choice === 'update') {
            for (const p of pendingList) {
              await executeUpdate(p);
            }
          } else if (choice === 'skip') {
            const persistScope =
              getModelProvidersOwnerScope(settings) ?? SettingScope.User;
            try {
              // Skipping accepts the current state, including any retained
              // models, until the served set or preset changes again.
              // スキップは、提供モデル集合かプリセットが再び変わるまで、残しているモデルも含めて
              // 現在の状態を受け入れることを意味する。
              // 【補足】最新版なら servedModels を記録、古い版なら ignoredVersion に現在の版を記録する。
              settings.setValues(
                pendingList.flatMap((p) =>
                  Object.entries({
                    ...CLEARED_POSTPONEMENT,
                    retainedModels: [],
                    ...(p.upToDate
                      ? { servedModels: p.servedModels }
                      : { ignoredVersion: p.currentVersion }),
                  }).map(([field, value]) => ({
                    scope: persistScope,
                    key: `${PROVIDER_METADATA_NS}.${p.metadataKey}.${field}`,
                    value,
                  })),
                ),
              );
            } catch (error) {
              addItem(
                {
                  type: 'error',
                  text: t('Failed to save the skipped update: {{message}}', {
                    message: getErrorMessage(error),
                  }),
                },
                Date.now(),
              );
            }
          } else if (choice === 'later') {
            // Persist a cooldown so "later" does not re-prompt on every launch.
            // One batched write keeps the version/timestamp pair atomic, so a
            // partial persist cannot invalidate the cooldown guard on next launch.
            // An up-to-date install postpones its served-model set, so a later
            // change to that set still prompts.
            // 「後で」が起動のたびに再び尋ねないよう、クールダウンを保存する。
            // 1 回のまとめた書き込みでバージョンとタイムスタンプの組を不可分（atomic）に保つので、
            // 部分的な保存によって次回起動時のクールダウン判定が無効になることはない。
            // 最新のインストールは提供モデル集合を先送りするので、その集合が後で変われば再び尋ねる。
            // 【補足】各プロバイダーについて 3 件書き込む: (1) 先送り対象（最新なら postponedServedModels、
            // 古い版なら postponedVersion）、(2) もう一方の先送り値を空にする、(3) postponedAt（時刻）。
            const persistScope =
              getModelProvidersOwnerScope(settings) ?? SettingScope.User;
            const postponedAt = Date.now();
            try {
              settings.setValues(
                pendingList.flatMap((p) => [
                  p.upToDate
                    ? {
                        scope: persistScope,
                        key: `${PROVIDER_METADATA_NS}.${p.metadataKey}.postponedServedModels`,
                        value: p.servedModels,
                      }
                    : {
                        scope: persistScope,
                        key: `${PROVIDER_METADATA_NS}.${p.metadataKey}.postponedVersion`,
                        value: p.currentVersion,
                      },
                  {
                    scope: persistScope,
                    key: `${PROVIDER_METADATA_NS}.${p.metadataKey}.${p.upToDate ? 'postponedVersion' : 'postponedServedModels'}`,
                    value: p.upToDate ? '' : [],
                  },
                  {
                    scope: persistScope,
                    key: `${PROVIDER_METADATA_NS}.${p.metadataKey}.postponedAt`,
                    value: postponedAt,
                  },
                ]),
              );
            } catch (error) {
              addItem(
                {
                  type: 'error',
                  text: t('Failed to save update postponement: {{message}}', {
                    message: getErrorMessage(error),
                  }),
                },
                Date.now(),
              );
            }
          }
        } finally {
          showNextPrompt();
        }
      },
    });
  }, [settings, executeUpdate, addItem]);

  // 【補足】プロンプトをキューに積み、ダイアログが開いていなければすぐに表示する。
  const queueUpdatePrompt = useCallback(
    (pendingList: PendingUpdate[]) => {
      if (pendingList.length === 0) return;
      promptQueue.current.push(pendingList);
      if (!promptOpen.current) showNextPrompt();
    },
    [showNextPrompt],
  );

  // 【補足】更新確認の本体。初回だけ旧形式の設定を移行し、候補を集め、探索非対応のものは
  // すぐに、探索対応のものは `/models` の応答を待って（並列に Promise.all）から尋ねる。
  const checkForUpdates = useCallback(
    (signal: AbortSignal) => {
      if (!migrated.current) {
        migrated.current = true;
        migrateProviderMetadata(settings);
      }

      const currentModel = config.getModel();
      const pendingList = findAllPendingUpdates(settings, currentModel);

      if (pendingList.length === 0) return;

      // Providers without discovery prompt right away. Providers with it
      // compare against the models served to the stored key, so the prompt's
      // diff matches what Update installs; they prompt once `/models` answers.
      // 探索に対応しないプロバイダーはすぐに尋ねる。対応するものは保存済みキーに提供されている
      // モデルと比較するので、プロンプトの差分は「更新」で実際にインストールされる内容と一致する。
      // それらは `/models` が応答してから尋ねる。
      queueUpdatePrompt(pendingList.filter((p) => !p.discoveryApiKey));
      const discoverable = pendingList.filter((p) => p.discoveryApiKey);
      if (discoverable.length === 0) return;

      void Promise.all(
        discoverable.map((p) =>
          narrowToServedModels(p, () => config.getModel(), signal),
        ),
      )
        .then((narrowed) => {
          if (signal.aborted) return;
          const toPrompt: PendingUpdate[] = [];
          const persistScope =
            getModelProvidersOwnerScope(settings) ?? SettingScope.User;
          for (const p of narrowed) {
            if (p.upToDate) {
              // Re-check a changed served set or a former selection's
              // retention; without discovery there is nothing to compare.
              // 提供モデル集合の変化、または以前の選択モデルの保持状況を再確認する。探索結果がなければ
              // 比較するものがない。
              // 【補足】提供集合が前回と同じで、保持していたモデルの削除もなければ尋ねない。
              // 「後で」で先送りした集合と同じ場合も尋ねない。
              if (!p.servedModels) continue;
              if (
                sameModelIds(p.servedModels, p.storedServedModels) &&
                !p.diff.removed.some((id) =>
                  p.storedRetainedModels?.includes(id),
                )
              )
                continue;
              if (sameModelIds(p.servedModels, p.postponedServedModels)) {
                continue;
              }
            }
            if (!isNarrowedUpdateNoop(settings, p)) {
              toPrompt.push(p);
              continue;
            }
            // Nothing changes for this key: record the version and served
            // models without asking, in one write.
            // このキーにとって何も変わらない: 尋ねずに、バージョンと提供モデルを 1 回の書き込みで記録する。
            try {
              settings.setValues(
                Object.entries({
                  ...CLEARED_POSTPONEMENT,
                  ...(p.upToDate ? {} : { version: p.currentVersion }),
                  servedModels: p.servedModels,
                  retainedModels: p.retainedModels ?? [],
                }).map(([field, value]) => ({
                  scope: persistScope,
                  key: `${PROVIDER_METADATA_NS}.${p.metadataKey}.${field}`,
                  value,
                })),
              );
            } catch (error) {
              addItem(
                {
                  type: 'error',
                  text: t(
                    'Failed to update provider configuration: {{message}}',
                    { message: getErrorMessage(error) },
                  ),
                },
                Date.now(),
              );
            }
          }
          queueUpdatePrompt(toPrompt);
        })
        .catch((error: unknown) => {
          addItem(
            {
              type: 'error',
              text: t('Failed to update provider configuration: {{message}}', {
                message: getErrorMessage(error),
              }),
            },
            Date.now(),
          );
        });
    },
    [settings, config, addItem, queueUpdatePrompt],
  );

  // 【補足】マウント時（および checkForUpdates の依存＝settings/config が変わったとき）に更新確認を行う。
  // クリーンアップで AbortController を中断し、進行中の `/models` 探索の結果を無視させる。
  useEffect(() => {
    const controller = new AbortController();
    checkForUpdates(controller.signal);
    return () => {
      controller.abort();
      // A re-run re-checks from scratch; drop prompts queued by this run.
      // 再実行時は最初から確認し直すので、この実行でキューに積んだプロンプトは捨てる。
      promptQueue.current = [];
      promptOpen.current = false;
    };
  }, [checkForUpdates]);

  return {
    providerUpdateRequest: updateRequest,
  };
}
