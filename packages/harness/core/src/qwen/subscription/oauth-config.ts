/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen 会員アカウント連携の固定設定（OAuth サーバー URL、クライアント ID、
// 推論ゲートウェイ URL、プロバイダー ID、資格情報ファイルの保存先など）を一元管理する。
// oauth-client.ts / session.ts / models.ts / provider.ts から参照され、
// core/src/provider/custom/types.ts でもプロバイダー ID を予約名として使っている。

import path from 'node:path';

import { Storage } from '../../config/storage.js';

/** Provider id used by the `settings.providers` entry written at sign-in. （サインイン時に書き込む `settings.providers` エントリのプロバイダー ID） */
export const QWEN_SUBSCRIPTION_PROVIDER_ID = 'qwen-subscription';
/** Fixed inference gateway for Qwen membership accounts. （Qwen 会員アカウント用の固定推論ゲートウェイ。OpenAI 互換 API） */
export const QWEN_SUBSCRIPTION_BASE_URL =
  'https://api.qwen.ai/compatible-mode/v1';
/** Model activated by an explicit sign-in when the catalog lists it. （明示的にサインインしたとき、カタログに含まれていれば有効化するモデル） */
export const QWEN_SUBSCRIPTION_MODEL = 'qwen3.8-max';
/**
 * Placeholder credential stored in settings. The real bearer token is read
 * from the subscription credential file at request time.
 *
 * 日本語
 * settings に保存するダミーの資格情報（プレースホルダー）。本物のベアラートークン（bearer token）は
 * リクエスト時にサブスクリプション資格情報ファイルから読み出す。
 * 【補足】トークンは定期的に更新（ローテーション）されるため settings に固定値を書けない。
 * 代わりにこの目印を書き、実際の値は provider.ts の getBearerAsync() → session.ts で取得する。
 */
export const QWEN_SUBSCRIPTION_TOKEN_PLACEHOLDER =
  'QWEN_SUBSCRIPTION_DYNAMIC_TOKEN';

// 【補足】baseUrl=OAuth API のサーバー、clientId=このクライアントの識別子、webOrigin=ブラウザで開く Web 画面のオリジン。
export interface QwenOAuthConfig {
  readonly baseUrl: string;
  readonly clientId: string;
  readonly webOrigin: string;
}

export function getQwenOAuthConfig(): QwenOAuthConfig {
  return {
    baseUrl: 'https://auth.qwen.ai',
    clientId: 'qwen-code-cli',
    webOrigin: 'https://chat.qwen.ai',
  };
}

/** Membership plans page shared by `/upgrade` and the purchase guidance. （`/upgrade` コマンドと購入案内で共用する会員プランページの URL） */
export function getQwenSubscriptionPlansUrl(): string {
  const url = new URL('/', getQwenOAuthConfig().webOrigin);
  url.searchParams.set('memberPlan', 'qwen_code');
  return url.toString();
}

/** Browser authorization page for a device code. （デバイスコードを承認するブラウザ用ページの URL） */
// 【補足】デバイスコード方式では、CLI が表示したこの URL をユーザーがブラウザで開き、ログインして承認する。
export function getQwenSubscriptionAuthorizationUrl(device: {
  readonly user_code: string;
}): string {
  const url = new URL('/authorize', getQwenOAuthConfig().webOrigin);
  url.searchParams.set('user_code', device.user_code);
  url.searchParams.set('client', 'qwen-code');
  return url.toString();
}

// 【補足】アクセストークン／リフレッシュトークンを保存するファイル（グローバル設定ディレクトリ配下の
// subscription_credentials.json）。読み書きは session.ts が担当する。
export function getQwenSubscriptionCredentialsPath(): string {
  return path.join(
    Storage.getGlobalConfigDir(),
    'subscription_credentials.json',
  );
}
