/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen 購読でのサインイン・有効化に成功したときに表示する複数行メッセージを組み立てる。
// 呼び出し元: packages/cli/src/ui/auth/useAuth.ts（activateSubscription() 成功後の履歴メッセージ）と
// packages/cli/src/ui/opentui/dialogs-auth.tsx。t() は i18n（多言語化）の翻訳関数で、{{email}} などのプレースホルダーを置換する。
import type { SubscriptionUserInfo } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { t } from '../../i18n/index.js';

// 【補足】info: ユーザー情報（メールアドレスと会員種別）、model: 選択されたモデル ID、
// authorizationUrl: 指定時のみ「ブラウザが開かなかった場合はこの URL へ」という案内行を追加する。
// 会員種別は先頭だけ大文字に整形する（例: 'PRO' → 'Pro'）。
// `...(cond ? [a, b] : [])` は条件付きで配列要素を展開（スプレッド）する TypeScript/JavaScript の定番パターン。
export function subscriptionSuccessMessage(
  info: SubscriptionUserInfo,
  model: string,
  authorizationUrl?: string,
): string {
  return [
    `✓ ${t('Signed in successfully · {{email}}', { email: info.email })}`,
    `✓ ${t('Current plan: Qwen {{plan}}. Qwen Code is ready.', {
      plan:
        info.member_type.charAt(0).toUpperCase() +
        info.member_type.slice(1).toLowerCase(),
    })}`,
    `  ${t('Model: {{model}}. Run /upgrade to upgrade your plan, /usage to view usage, /model to switch models, or /effort to change reasoning effort.', { model })}`,
    ...(authorizationUrl
      ? [
          `  ${t("If the browser didn't open, visit:")}`,
          `  ${authorizationUrl}`,
        ]
      : []),
    `  ${t('Common commands: /usage   /upgrade   /model   /effort   /status   /logout')}`,
  ].join('\n');
}
