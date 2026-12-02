/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { getErrorMessage } from '@qwen-code/qwen-code-core/utils/errors.js';
import { logAuth } from '@qwen-code/qwen-code-core/telemetry/loggers.js';
import { AuthEvent } from '@qwen-code/qwen-code-core/telemetry/types.js';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import {
  isSubscriptionSessionExpired,
  subscriptionErrorMessage,
} from '@qwen-code/qwen-code-core/qwen/subscription-errors.js';
import { t } from '../i18n/index.js';

// 【補足】このファイルの役割: CLI 起動時の「初回の自動認証」を行う。
// packages/cli/src/core/initializer.ts の initializeApp() から performInitialAuth() が呼ばれ、
// 実体の認証処理は Config.refreshAuth()（packages/core 側）に委譲する。
// 成否はテレメトリー（logAuth / AuthEvent）に記録し、失敗時はエラーメッセージ文字列を返す。
// 戻り値は initializeApp() の authError となり、認証ダイアログを開くかどうかの判定に使われる。

/**
 * Handles the initial authentication flow.
 * @param config The application config.
 * @param authType The selected auth type.
 * @param subscriptionFallbackModel A saved user model eligible for startup fallback.
 * @param allowUnlistedSubscriptionModel Whether to defer model availability to the inference gateway.
 * @returns An error message if authentication fails, otherwise null.
 *
 * 日本語
 * 起動時の初回認証フローを処理する。
 * - config: アプリケーション設定（Config）。
 * - authType: 選択された認証方式。
 * - subscriptionFallbackModel: 起動時のフォールバック先として使える、保存済みのユーザーモデル。
 * - allowUnlistedSubscriptionModel: モデルが利用可能かの判定を推論ゲートウェイ（inference gateway）側に委ねるかどうか。
 * - 戻り値: 認証に失敗した場合はエラーメッセージ、それ以外は null。
 *
 * 【補足】例外を投げずに「エラー文字列 or null」を返す設計。呼び出し側（initializeApp）は
 * これを UI の認証ダイアログ表示に使うため、起動自体は失敗させない。
 */
export async function performInitialAuth(
  config: Config,
  authType: AuthType | undefined,
  subscriptionFallbackModel?: string,
  allowUnlistedSubscriptionModel?: boolean,
): Promise<string | null> {
  // 【補足】認証方式が未選択なら何もしない（後で UI の認証ダイアログで選ばせる）。
  if (!authType) {
    return null;
  }
  // 【補足】Qwen サブスクリプション認証で未サインインの場合も、ここでは認証を試みずに null を返す。
  // エラー扱いにしないのは、サインイン操作をユーザーに委ねるため【推測】。
  if (
    authType === AuthType.QWEN_SUBSCRIPTION &&
    !new QwenSubscriptionSession().isSignedIn()
  )
    return null;

  try {
    // 【補足】refreshAuth() の第 2 引数 true は isInitialAuth（初回＝起動時の認証）フラグ。
    // 内部で rebuildContentGenerator() が呼ばれ、LLM 通信用のコンテンツ生成器（ContentGenerator）を作り直す。
    await config.refreshAuth(
      authType,
      true,
      subscriptionFallbackModel,
      allowUnlistedSubscriptionModel,
    );
    // The console.log is intentionally left out here.
    // We can add a dedicated startup message later if needed.
    // ここでは意図的に console.log を出していない。
    // 必要になれば、後で専用の起動メッセージを追加できる。

    // Log authentication success
    // 認証成功をログ（テレメトリー）に記録する。'auto' は自動（起動時）認証であることを表す。
    const authEvent = new AuthEvent(authType, 'auto', 'success');
    logAuth(config, authEvent);
  } catch (e) {
    // 【補足】サブスクリプションのセッション期限切れはエラー表示せず null を返す
    // （再サインインは UI 側の通常フローに任せる【推測】）。
    if (
      authType === AuthType.QWEN_SUBSCRIPTION &&
      isSubscriptionSessionExpired(e)
    )
      return null;
    // 【補足】SubscriptionOAuthError なら専用の翻訳済みメッセージ、それ以外は汎用の失敗メッセージを作る。
    // instanceof による型の絞り込み（Java の instanceof と同様だが、TS では分岐内で型が自動的に狭まる）。
    const errorMessage =
      e instanceof SubscriptionOAuthError
        ? t(subscriptionErrorMessage(e))
        : `Failed to login. Message: ${getErrorMessage(e)}`;

    // Log authentication failure
    // 認証失敗をログ（テレメトリー）に記録する。
    const authEvent = new AuthEvent(authType, 'auto', 'error', errorMessage);
    logAuth(config, authEvent);

    return errorMessage;
  }

  return null;
}
