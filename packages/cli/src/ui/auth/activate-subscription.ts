/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen 購読（Qwen Plus / Pro サブスクリプション）でサインイン済みのユーザーについて、
// 認証方式を QWEN_SUBSCRIPTION に切り替え、利用可能なモデルを選んで設定とランタイムに反映する（=「有効化」）。
// 主な呼び出し元:
// - packages/cli/src/ui/auth/useAuth.ts（Ink UI の /auth フロー。SubscriptionDialog の onConnect から）
// - packages/cli/src/ui/opentui/dialogs-auth.tsx（OpenTUI 版 UI）
// サインイン自体（デバイス認可フロー）は use-subscription.ts の useSubscription() が先に済ませている前提。
import type { Config } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { applyProviderInstallPlan } from '@qwen-code/qwen-code-core/providers/install.js';
import type { SubscriptionUserInfo } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import { selectSubscriptionModel } from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import type { LoadedSettings } from '../../config/settings.js';
import { createLoadedSettingsAdapter } from '../../config/loadedSettingsAdapter.js';

// 【補足】処理手順:
// 1. 中断シグナル（AbortSignal）を確認し、ワークスペースが信頼済み（trusted）でなければ拒否する。
// 2. 管理者ポリシー security.auth.enforcedType が別の認証方式を強制していれば拒否する。
// 3. 保存済みの認証情報でユーザー情報を取得し、会員種別が plus / pro であることを確認する。
// 4. 購読で使えるモデル一覧を取得し、selectSubscriptionModel() で先頭のモデルを選ぶ。
// 5. applyProviderInstallPlan()（packages/core/src/providers/install.ts）で設定ファイルへの書き込みと
//    ランタイム側の認証切り替え（syncModelSelection / refreshAuth）を行う。
// 6. Config に現在のプランを記録し、ユーザー情報を返す（呼び出し側は成功メッセージ表示に使う）。
// 各 await の後で signal.throwIfAborted() を呼び、ダイアログが閉じられたら途中で例外として中断する。
export async function activateSubscription(
  settings: LoadedSettings,
  config: Config,
  signal: AbortSignal,
): Promise<SubscriptionUserInfo> {
  signal.throwIfAborted();
  if (!settings.isTrusted) {
    throw new Error('Workspace is not trusted.');
  }
  const enforced = settings.merged.security?.auth?.enforcedType;
  if (enforced && enforced !== AuthType.QWEN_SUBSCRIPTION) {
    throw new Error('Authentication is restricted by policy.');
  }
  const info = await new QwenSubscriptionSession().getUserInfo(signal);
  signal.throwIfAborted();
  // 【補足】`info?.member_type` のオプショナルチェーン `?.` は info が null/undefined なら undefined を返す
  // （Java の NullPointerException にならない）。
  const plan = info?.member_type.toLowerCase();
  if (!info || (plan !== 'plus' && plan !== 'pro')) {
    throw new Error('An active Qwen Plus or Pro subscription is required.');
  }
  const { models } = await config.refreshSubscriptionModels(signal);
  const modelId = selectSubscriptionModel(models);
  signal.throwIfAborted();
  // After committing settings, finish the runtime switch even if the dialog closes.
  // 設定をコミットした後は、ダイアログが閉じられてもランタイムの切り替えを最後までやり遂げる。
  // 【補足】ここ以降は signal を渡していない。設定だけ書き換わってランタイムが旧認証のまま、という
  // 中途半端な状態を避けるため。
  await applyProviderInstallPlan(
    {
      providerId: 'qwen-subscription',
      authType: AuthType.QWEN_SUBSCRIPTION,
      modelSelection: {
        modelId,
        baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
      },
    },
    {
      settings: createLoadedSettingsAdapter(settings),
      syncAuthState: (authType, modelId, baseUrl) => {
        config.syncModelSelection(authType, modelId, baseUrl);
      },
      refreshAuth: (authType) => config.refreshAuth(authType),
    },
  );
  // 【補足】ここに到達する時点で plan は 'plus' か 'pro' に確定している（上のチェックで保証）。
  config.setSubscriptionPlan(plan);
  return info;
}
