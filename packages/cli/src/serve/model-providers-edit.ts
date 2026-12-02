/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: settings の modelProviders からモデルを 1 件削除した新しいオブジェクトを作る
// 純粋関数（removeModelFromProviders）と、削除対象が現在選択中のモデルかを判定する関数を提供する。
// 主な利用元: packages/cli/src/serve/routes/workspace-models.ts（isActiveModelSelection をモデル削除時に使用）。
// 【推測】removeModelFromProviders は現状プロダクションコードからの直接呼び出しが見当たらず
// （workspace-models.ts のコメントで言及されるのみ）、主にテストから使われている。
import { resolveModelProtocol } from '@qwen-code/qwen-code-core';
import type {
  ModelProvidersConfig,
  ProviderProtocolConfig,
} from '@qwen-code/qwen-code-core';

// 【補足】削除対象の指定。
export interface RemoveModelTarget {
  /** Resolved protocol/authType the model is grouped under (e.g. "openai"). （モデルが属する解決済みのプロトコル/authType。例: "openai"） */
  authType: string;
  /** The raw model id (ModelConfig.id / baseModelId). （加工前のモデル ID。ModelConfig.id / baseModelId） */
  modelId: string;
  /** Optional baseUrl to disambiguate same-id models across endpoints. （同じ ID のモデルがエンドポイント違いで複数あるときに区別するための任意の baseUrl） */
  baseUrl?: string;
}

export interface RemoveModelResult {
  next: ModelProvidersConfig;
  removed: boolean;
  /**
   * The `baseUrl` stored on the removed provider entry (raw, unsanitized), or
   * `undefined` when the entry had none / nothing was removed. Callers compare
   * this against the raw `model.baseUrl` in settings — the request's `baseUrl`
   * is sanitized by the providers status endpoint and would not match.
   *
   * 日本語
   * 削除したプロバイダーエントリに保存されていた `baseUrl`（加工前・未サニタイズ）。エントリに
   * baseUrl が無い／何も削除しなかった場合は `undefined`。呼び出し側はこれを settings 内の生の
   * `model.baseUrl` と比較する。要求側の `baseUrl` はプロバイダー状態エンドポイントでサニタイズ
   * されているため一致しない。
   */
  removedBaseUrl?: string;
}

/**
 * Return a copy of `modelProviders` with the model matching `target` removed.
 *
 * `modelProviders` is keyed by provider id; for built-in providers the key
 * equals the protocol/authType, and custom ids resolve to a protocol via
 * `providerProtocol`. We locate the model by resolving each key's protocol and
 * matching the model id (plus baseUrl when supplied, to disambiguate the same
 * id configured against different endpoints). Emptied provider keys are kept as
 * empty arrays (see `buildRemoval`).
 *
 * 日本語
 * `target` に一致するモデルを取り除いた `modelProviders` のコピーを返す。
 *
 * `modelProviders` はプロバイダー ID をキーとする。組み込みプロバイダーではキーがプロトコル/authType と
 * 等しく、カスタム ID は `providerProtocol` によってプロトコルに解決される。各キーのプロトコルを解決し、
 * モデル ID（指定があれば baseUrl も。異なるエンドポイントで設定された同一 ID を区別するため）を
 * 照合してモデルを見つける。空になったプロバイダーキーは空配列として残す（`buildRemoval` 参照）。
 * 【補足】元のオブジェクトは変更しない（イミュータブルな更新）。見つからなければ removed=false で元のまま返す。
 */
export function removeModelFromProviders(
  modelProviders: ModelProvidersConfig,
  providerProtocol: ProviderProtocolConfig | undefined,
  target: RemoveModelTarget,
): RemoveModelResult {
  // The caller's baseUrl comes from the providers status, which sanitizes
  // credential-bearing URLs — so prefer an exact id+baseUrl match but fall back
  // to an id-only match, which keeps deletion working when the sanitized baseUrl
  // no longer equals the stored one. The fallback takes the FIRST id match in
  // iteration order; if a provider has multiple models sharing an id and the
  // baseUrl matches none exactly, that first one is removed (an uncommon config,
  // and the exact-match branch above covers the normal case).
  //
  // 日本語
  // 呼び出し側の baseUrl はプロバイダー状態から来ており、認証情報を含む URL はサニタイズされている。
  // そのため ID + baseUrl の完全一致を優先しつつ、ID のみの一致にフォールバックする。これにより
  // サニタイズ後の baseUrl が保存値と一致しなくなっても削除が機能する。フォールバックは走査順で
  // 「最初の」ID 一致を採用する。あるプロバイダーに同じ ID のモデルが複数あり、どれも baseUrl が
  // 完全一致しない場合はその最初のものが削除される（珍しい設定であり、通常は上の完全一致の分岐で足りる）。
  let idOnly: { key: string; index: number } | undefined;
  for (const [key, models] of Object.entries(modelProviders)) {
    if (!Array.isArray(models)) continue;
    for (let index = 0; index < models.length; index++) {
      const protocol =
        resolveModelProtocol(key, models[index], providerProtocol) ?? key;
      if (protocol !== target.authType) continue;
      if (models[index].id !== target.modelId) continue;
      if (
        target.baseUrl === undefined ||
        (models[index].baseUrl ?? undefined) === target.baseUrl
      ) {
        return buildRemoval(modelProviders, key, index);
      }
      if (!idOnly) idOnly = { key, index };
    }
  }
  if (idOnly) return buildRemoval(modelProviders, idOnly.key, idOnly.index);
  return { next: modelProviders, removed: false };
}

// 【補足】key の index 番目を除いた新しい配列で置き換えたコピーを作り、削除したモデルの baseUrl を添えて返す。
function buildRemoval(
  modelProviders: ModelProvidersConfig,
  key: string,
  index: number,
): RemoveModelResult {
  const models = modelProviders[key] ?? [];
  const removedBaseUrl = models[index]?.baseUrl;
  const nextModels = models.filter((_, i) => i !== index);
  const next: ModelProvidersConfig = { ...modelProviders };
  // Keep the (possibly empty) provider key rather than deleting it: the settings
  // writer merges the modelProviders object per key and only replaces arrays
  // wholesale, so dropping a key here would leave a zombie entry in the file
  // while an emptied array is written correctly. An empty provider contributes
  // no models and is hidden from the model list.
  //
  // 日本語
  // （空になる可能性のある）プロバイダーキーは削除せずに残す。settings の書き込み処理は modelProviders
  // オブジェクトをキー単位でマージし、配列だけを丸ごと置き換えるため、ここでキーを消すとファイルに
  // ゾンビエントリが残ってしまう。一方、空配列なら正しく書き込まれる。空のプロバイダーはモデルを
  // 提供せず、モデル一覧にも表示されない。
  next[key] = nextModels;
  return {
    next,
    removed: true,
    ...(removedBaseUrl ? { removedBaseUrl } : {}),
  };
}

/**
 * Whether the given model is the currently-selected active model, so callers
 * can clear `model.name` when deleting it (leaving a dangling selection would
 * make the runtime fall back to an unrelated model on the next turn).
 *
 * 日本語
 * 指定モデルが現在選択中のアクティブモデルかどうか。呼び出し側は削除時に `model.name` をクリアできる
 * （選択が宙に浮いたままだと、次のターンでランタイムが無関係なモデルにフォールバックしてしまう）。
 */
export function isActiveModelSelection(
  activeModelName: string | undefined,
  activeBaseUrl: string | undefined,
  target: RemoveModelTarget,
  activeAuthType?: string,
): boolean {
  if (activeAuthType && activeAuthType !== target.authType) return false;
  if (!activeModelName || activeModelName !== target.modelId) return false;
  // No explicit active baseUrl → the selection isn't pinned to an endpoint, so
  // an id match is enough. When the active selection IS pinned to a baseUrl,
  // require the deletion to target that same baseUrl — otherwise an id-only
  // delete (which removes the first same-id variant, not necessarily the active
  // one) must not clear the active selection.
  //
  // 日本語
  // アクティブな baseUrl が明示されていない → 選択はエンドポイントに固定されていないので、ID 一致で十分。
  // アクティブな選択が baseUrl に固定されている場合は、削除対象も同じ baseUrl であることを要求する。
  // そうでないと、ID のみの削除（アクティブなものとは限らない、同 ID の最初の候補を削除する）で
  // アクティブな選択をクリアしてしまう。
  if (!activeBaseUrl) return true;
  if (!target.baseUrl) return false;
  return activeBaseUrl === target.baseUrl;
}
