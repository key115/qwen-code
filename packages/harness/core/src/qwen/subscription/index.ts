/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen 会員（membership / subscription）アカウント連携機能の公開窓口（バレルファイル）。
// サブモジュールの公開 API をまとめて再エクスポートする。core/src/index.ts の `export * from './qwen/subscription/index.js'`
// 経由で cli 側（cli/src/auth/authPlugin.ts、ui/auth/AuthDialog.tsx など）から利用される。
// 構成:
//   - oauth-config.ts: 固定 URL・クライアント ID・定数・資格情報ファイルのパス
//   - oauth-client.ts: デバイスコード方式 OAuth の HTTP クライアント
//   - session.ts: ログイン状態・トークンの保存／更新（リフレッシュ）／ログアウトを管理
//   - models.ts: 会員向けモデル一覧と settings.providers エントリの生成
//   - provider.ts: 推論リクエストで使う ModelProvider の組み立てと登録
// `type Xxx` は型だけの再エクスポート（実行時には消える）。

export {
  getQwenOAuthConfig,
  getQwenSubscriptionAuthorizationUrl,
  getQwenSubscriptionCredentialsPath,
  getQwenSubscriptionPlansUrl,
  QWEN_SUBSCRIPTION_BASE_URL,
  QWEN_SUBSCRIPTION_MODEL,
  QWEN_SUBSCRIPTION_PROVIDER_ID,
  QWEN_SUBSCRIPTION_TOKEN_PLACEHOLDER,
  type QwenOAuthConfig,
} from './oauth-config.js';
export {
  QwenSubscriptionOAuthClient,
  QwenSubscriptionOAuthError,
  retryAfterMs,
  toSubscriptionOAuthError,
  type QwenSubscriptionDeviceAuthorization,
  type QwenSubscriptionOAuthStage,
  type QwenSubscriptionTokens,
  type QwenSubscriptionUserInfo,
} from './oauth-client.js';
export { QwenSubscriptionSession } from './session.js';
export {
  buildQwenSubscriptionProviderEntry,
  orderSubscriptionModels,
  qwenSubscriptionModel,
  qwenSubscriptionModelKey,
  selectQwenSubscriptionModel,
} from './models.js';
export {
  composeQwenSubscriptionProvider,
  QwenSubscriptionProviderConfig,
  registerQwenSubscriptionProviderComposer,
} from './provider.js';
