/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../core/contentGenerator.js';
import { tryResolveModelProtocol } from '../models/modelRegistry.js';
import type {
  ModelConfig,
  ModelProvidersConfig,
  ProviderProtocolConfig,
} from '../models/types.js';
import { getModelsForProviderProtocol } from './provider-config.js';

// 【補足】このファイルの役割: settings.json の modelProviders を書き戻す際に、ユーザーが書いた
// 環境変数プレースホルダー（例: `"baseUrl": "${MY_BASE_URL}"`）を解決済みの実値で上書きしてしまわないよう、
// 元の記述を復元する。設定読み込み時にプレースホルダーは resolveEnvVarsInObject で実値に展開されるため、
// そのまま保存すると秘密情報や環境依存値がファイルに焼き付いてしまう。
// 主な呼び出し元: packages/cli/src/config/loadedSettingsAdapter.ts（モデル設定の保存）、
// packages/cli/src/ui/auth/useProviderSetupFlow.ts、packages/vscode-ide-companion/src/services/settingsWriter.ts。

// 【補足】value（これから保存する値）・resolved（読み込み時に展開済みの値）・original（ファイルに書かれていた生の値）
// の 3 つを再帰的に突き合わせ、「値が展開後から変わっていない葉（文字列）」だけ original に戻す。
// ユーザーが変更した値はそのまま value を採用する。
// 例: original="${KEY}", resolved="sk-xxx", value="sk-xxx" → "${KEY}" を返す。value="sk-new" なら "sk-new"。
// 配列は添字ごと、オブジェクトはキーごとに再帰する。型が一致しない場合は value をそのまま返す。
function preservePlaceholders(
  value: unknown,
  resolved: unknown,
  original: unknown,
): unknown {
  if (typeof original === 'string' && value === resolved) return original;
  if (
    Array.isArray(value) &&
    Array.isArray(resolved) &&
    Array.isArray(original)
  ) {
    return value.map((entry, index) =>
      preservePlaceholders(entry, resolved[index], original[index]),
    );
  }
  if (
    value &&
    resolved &&
    original &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof resolved === 'object' &&
    !Array.isArray(resolved) &&
    typeof original === 'object' &&
    !Array.isArray(original)
  ) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        preservePlaceholders(
          entry,
          (resolved as Record<string, unknown>)[key],
          (original as Record<string, unknown>)[key],
        ),
      ]),
    );
  }
  return value;
}

// 【補足】保存対象のモデル配列 models の各要素について、対応する「展開済みエントリ」と「生エントリ」を探し、
// preservePlaceholders でプレースホルダーを復元したモデル配列を返す。
// 処理の流れ:
//   1. resolvedProviders（展開済み設定）の全エントリを走査し、対象 provider に属するものを
//      { providerId, resolved, source, raw } のペアにする。USE_OPENAI の場合は複数のプロバイダーバケットが
//      OpenAI 互換プロトコルに割り当てられうるので、getModelsForProviderProtocol で正規化した結果を resolved とする。
//      raw は rawProviders（ファイル上の生の設定）の同じ位置のエントリ（無ければ展開済みエントリで代用）。
//   2. 各モデルについて id・baseUrl・プロトコルが一致するペアを探す（モデルの「識別情報」）。
//   3. 曖昧（同一バケット内に同じ識別情報が複数あり、かつプレースホルダーを含む）なら例外を投げて保存を中止する。
//   4. 最初に一致したペアで preservePlaceholders を適用する。一致が無ければ（新規追加モデル）そのまま返す。
// `flatMap` は各要素を配列に変換して平坦化する（空配列を返せばその要素は除外される）。
export function preserveModelProviderPlaceholders(
  models: ModelConfig[],
  provider: string,
  resolvedProviders: ModelProvidersConfig,
  rawProviders: ModelProvidersConfig,
  mapping?: ProviderProtocolConfig,
): ModelConfig[] {
  const pairs = Object.entries(resolvedProviders).flatMap(
    ([providerId, entries]) => {
      if (!Array.isArray(entries)) return [];
      return entries.flatMap((entry, index) => {
        const resolved =
          provider === AuthType.USE_OPENAI
            ? getModelsForProviderProtocol(
                { [providerId]: [entry] },
                AuthType.USE_OPENAI,
                mapping,
              )[0]
            : providerId === provider
              ? entry
              : undefined;
        return resolved
          ? [
              {
                providerId,
                resolved,
                source: entry,
                raw: rawProviders[providerId]?.[index] ?? entry,
              },
            ]
          : [];
      });
    },
  );
  return models.map((model) => {
    const matches = pairs.filter(
      ({ resolved }) =>
        resolved.id === model.id &&
        resolved.baseUrl === model.baseUrl &&
        tryResolveModelProtocol(provider, resolved, mapping) ===
          tryResolveModelProtocol(provider, model, mapping),
    );
    // The registry uses the first bucket for duplicate identities. Only
    // duplicates inside that winning bucket make placeholder recovery ambiguous.
    //
    // 日本語
    // 識別情報が重複する場合、レジストリは最初のグループを選びます。
    // プレースホルダーの復元が曖昧になるのは、そのグループ内で重複した場合だけです。
    const sourceMatches = matches.filter(
      (pair) => pair.providerId === matches[0]?.providerId,
    );
    // 【補足】raw と source の JSON が異なる＝プレースホルダーが展開されたエントリ。
    // 同一グループ内に重複があり、かつそのいずれかが展開済みエントリの場合のみ、どの raw を使うべきか判断できないためエラーにする。
    if (
      sourceMatches.length > 1 &&
      sourceMatches.some(
        (pair) => JSON.stringify(pair.raw) !== JSON.stringify(pair.source),
      )
    ) {
      throw new Error(
        'Cannot preserve placeholders in an ambiguous model configuration. Remove duplicate model entries first.',
      );
    }
    const match = matches[0];
    return match
      ? (preservePlaceholders(model, match.resolved, match.raw) as ModelConfig)
      : model;
  });
}
