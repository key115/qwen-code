/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「設定上は Custom Provider のモデルとして登録されているが、
// 現在レジストリで利用できない」モデルを検出する共通述語を 1 か所に置く。
// config.ts から再 export され（packages/harness/core/src/config/config.ts）、
// モデルのルーティング戦略とユーティリティクライアントの双方が同じ判定を使う。
import type { Config } from './config.js';

/**
 * Returns the first candidate that is configured as a Custom Provider model
 * but is not currently available in the registry (e.g. access denied or the
 * provider failed to load), or `undefined` when every candidate is fine.
 *
 * Centralizes the "configured-but-unavailable" predicate shared by the routing
 * strategy and the utility client, so the semantics can't drift between them. Call sites turn a non-undefined result into their own
 * domain error. Tolerates a partial/absent `config` for defensive call sites.
 *
 * 日本語
 * Custom Provider のモデルとして設定されているのに、現在レジストリで利用できない
 * （例: アクセス拒否、プロバイダーの読み込み失敗）最初の候補を返す。全候補に問題がなければ `undefined`。
 *
 * ルーティング戦略とユーティリティクライアントで共有する「設定済みだが利用不可」の判定を集約し、
 * 両者で意味がずれないようにする。呼び出し側は undefined 以外の結果をそれぞれのドメインエラーに変換する。
 * 防御的な呼び出し元のため、`config` が部分的/未指定でも動作する。
 *
 * 【補足】`Pick<Config, ...>` は Config から指定メソッドだけを抜き出した型。テストで最小限の
 * スタブを渡せる。`...candidates` は可変長引数（Java の `String...` 相当）。
 * `config?.getCustomProviderRegistry?.()` はオブジェクトもメソッドも省略可能として安全に呼ぶ構文。
 */
export function findUnavailableConfiguredCustomProviderModel(
  config:
    | Pick<
        Config,
        'getCustomProviderRegistry' | 'isConfiguredCustomProviderModelKey'
      >
    | undefined,
  ...candidates: Array<string | undefined>
): string | undefined {
  const registry = config?.getCustomProviderRegistry?.();
  return candidates.find(
    (candidate) =>
      config?.isConfiguredCustomProviderModelKey?.(candidate) === true &&
      registry?.isCustomProviderModel(candidate) !== true,
  );
}
