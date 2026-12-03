/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 予約済みプロバイダー ID（汎用のカスタムプロバイダーパーサーでは扱えないもの）
// 用に、専用の「プロバイダー組み立て関数（composer）」を登録・取得するグローバルなレジストリ。
// - 登録側: qwen/subscription/provider.ts（Qwen サブスクリプションのようなアカウント連携型プロバイダー）。
// - 取得側: customModelProviderFactory.ts（settings からプロバイダーを生成する際、composer があればそれを使う）。
// - こうすることで、アカウント認証のロジックを汎用カスタムプロバイダー側に持ち込まずに済む（依存の逆転）。

import type { SettingsService } from '@qwen-code/resource';

import type { ModelProvider } from '../modelProvider.js';
import type { ModelTransportManager } from '../transport/modelTransportManager.js';
import type { ModelConfigStoreScope } from './modelConfigStore.js';

/** Raw `settings.providers.<id>` entry plus the session binding it needs. （生の `settings.providers.<id>` エントリと、それに必要なセッション側の束縛情報） */
// 【補足】value は settings に書かれた値そのもの（未検証なので unknown 型）。検証は composer 側の責務。
export interface ComposeCustomProviderContext {
  readonly providerId: string;
  readonly value: unknown;
  readonly transportManager: ModelTransportManager;
  readonly settingsService: SettingsService;
  readonly scope: ModelConfigStoreScope;
  readonly cwd?: string;
}

/**
 * Builds a provider for a reserved settings id that the generic custom-provider
 * parser rejects. Account-backed providers use this so their entry can still
 * live in settings without shipping account logic into the custom provider.
 *
 * 日本語
 * 汎用カスタムプロバイダーのパーサーが拒否する「予約済み settings ID」用にプロバイダーを組み立てる関数。
 * アカウント連携型プロバイダーはこれを使うことで、エントリを settings に置いたまま、アカウント処理を
 * カスタムプロバイダー側に持ち込まずに済む。
 * 【補足】undefined を返すと「このエントリからはプロバイダーを作れない」ことを表す。
 */
export type CustomProviderComposer = (
  context: ComposeCustomProviderContext,
) => ModelProvider | undefined;

// 【補足】モジュールスコープの Map（プロセス内シングルトン）。providerId → composer。
const composers = new Map<string, CustomProviderComposer>();

// 【補足】composer に undefined を渡すと登録解除になる（テストや機能無効化時の後始末用）。
export function registerCustomProviderComposer(
  providerId: string,
  composer: CustomProviderComposer | undefined,
): void {
  if (composer) composers.set(providerId, composer);
  else composers.delete(providerId);
}

export function getCustomProviderComposer(
  providerId: string,
): CustomProviderComposer | undefined {
  return composers.get(providerId);
}
