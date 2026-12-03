/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  QODER_ACCOUNT_REGIONS,
  QoderProvider,
  createQoderClient,
  hasQoderStoredAccount,
  resolveQoderAccountRegion,
  runLogger,
  resolveQoderRegionEndpoints,
  type QoderAccountRegion,
  type ModelProvider,
  type ModelTransportManager,
} from '@qwen-code/core';
import type { SettingsService } from '@qwen-code/resource';

// 【補足】このファイルの役割: Qoder アカウント（OAuth ログイン）を使うモデルプロバイダーの
// 生成と、使用するリージョン（国内/海外など、アカウントの保存先）の決定を行う。
// 主な呼び出し元: ui/auth/AuthDialog.tsx（認証ダイアログでプロバイダーを組み立てるとき
// createQoderProviders() を使う）。アカウントの保存有無の確認やエンドポイント解決は
// core 側（hasQoderStoredAccount / resolveQoderRegionEndpoints）に委ねている。

/**
 * Whether a Qoder account is available to this process. Provider composition
 * uses it so an existing login keeps contributing Qoder models even when
 * settings select another provider.
 */
// このプロセスで Qoder のアカウントを使えるかどうか。設定で別のプロバイダーを
// 選択していても、ログイン済みの Qoder モデルを候補に含められるよう、
// プロバイダーの組み立てで使う。
export function isQoderAccountConfigured(): boolean {
  return QODER_ACCOUNT_REGIONS.some((region) =>
    hasQoderStoredAccount(region),
  );
}

/** Prefer the configured region, then any region that has a stored account. */
// 設定されたリージョンを優先し、次にアカウントが保存されているリージョンを探す。
export function resolveConfiguredQoderRegion(): QoderAccountRegion {
  const preferred = resolveQoderAccountRegion();
  if (hasQoderStoredAccount(preferred)) return preferred;
  return (
    QODER_ACCOUNT_REGIONS.find((region) => hasQoderStoredAccount(region)) ??
    preferred
  );
}

/**
 * Qoder OAuth provider: dynamic qcode catalog with explicit request attribution
 * over the shared Responses codecs. Registered for `qoder-oauth` or whenever a
 * Qoder account is already available.
 */
// Qoder の OAuth プロバイダー。共通の Responses コーデックを使い、リクエストの帰属先を
// 明示した動的な qcode カタログを提供する。`qoder-oauth` を選んだ場合、または利用可能な
// Qoder アカウントがすでにある場合に登録する。
export function createQoderProviders(
  settingsService: SettingsService,
  _transportManager: ModelTransportManager,
  region: QoderAccountRegion = resolveConfiguredQoderRegion(),
): readonly ModelProvider[] {
  // 【補足】リージョンに対応するゲートウェイ URL を決め、そのリージョン用の Qoder クライアントを
  // 渡して QoderProvider を 1 つ返す。_transportManager は現在使っていない
  // （先頭の `_` は未使用引数であることを示す慣例）。
  const gatewayBaseUrl = resolveQoderRegionEndpoints(region).gatewayBaseUrl;
  const client = createQoderClient({ region });
  runLogger.log(
    `[qoder-provider] provider enabled region=${region} gateway=${gatewayBaseUrl}`,
  );
  return [new QoderProvider({ client, gatewayBaseUrl, settingsService })];
}
