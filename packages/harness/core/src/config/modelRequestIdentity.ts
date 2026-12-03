/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModelProvider } from '../provider/modelProvider.js';

/**
 * Identity of the request's owner within core.
 *
 * Auth state, token renewal and endpoint election live in the product provider,
 * so Core only fingerprints the providers that serve the request.
 *
 * 日本語
 * core 内でのリクエストの「所有者」を表す識別子。
 *
 * 認証状態・トークン更新・エンドポイント選択は製品側のプロバイダー（provider）が
 * 担うため、core はリクエストを処理するプロバイダー群の指紋（fingerprint）だけを取る。
 *
 * 【補足】戻り値は `["<accessMode>", ["providerA", "providerB"]]` のような JSON 文字列。
 * 文字列同士の比較で「認証モードや担当プロバイダーが変わったか」を判定するために使う。
 * 呼び出し元: packages/harness/cli/src/ui/commands/modelCommand.ts、
 * packages/harness/cli/src/ui/session/sessionConfig.ts など（モデル切替・セッション
 * 構成の変化検知）。
 * `readonly ModelProvider[]` は読み取り専用配列型で、Java の不変リストに近い（型上の制約のみ）。
 */
export function getModelRequestIdentity(
  accessMode: string,
  providers: readonly ModelProvider[] = [],
): string {
  return JSON.stringify([
    accessMode,
    providers.map((provider) => provider.providerId),
  ]);
}
