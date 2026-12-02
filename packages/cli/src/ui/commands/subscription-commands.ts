/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen サブスクリプション（Qwen アカウントの OAuth ログインによる契約）向けの
// スラッシュコマンド `/logout`（サインアウト）と `/upgrade`（料金プランのページを開く）の定義。
// どちらも認証方式が AuthType.QWEN_SUBSCRIPTION でサインイン済みのときだけ意味を持つため、
// filterSubscriptionCommands() でコマンド一覧から出し入れする。呼び出し元:
// packages/cli/src/ui/hooks/use-subscription-command-visibility.ts、packages/cli/src/ui/opentui/commands-dispatch.ts。

import { getQwenSubscriptionPlansUrl } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { openBrowserSecurely } from '@qwen-code/qwen-code-core/utils/secure-browser-launcher.js';
import { t } from '../../i18n/index.js';
import { MessageType } from '../types.js';
import { CommandKind, type SlashCommand } from './types.js';

export const logoutCommand: SlashCommand = {
  name: 'logout',
  get description() {
    return t('Sign out of your Qwen account');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'],
  // 【補足】ESC でこのコマンドを放棄できないようにしている（canCancel: false）。
  // 【推測】サインアウト（資格情報の削除・トークン失効）の途中で中断されると状態が中途半端になるため。
  canCancel: false,
  action: async (context) => {
    const { config } = context.services;
    if (
      config?.getAuthType() !== AuthType.QWEN_SUBSCRIPTION ||
      !new QwenSubscriptionSession().isSignedIn()
    ) {
      return {
        type: 'message',
        messageType: 'info',
        content: t(
          'This connection does not require /logout. Use /auth to switch model providers.',
        ),
      };
    }
    // 【補足】モデルの応答中（isIdleRef が false）はサインアウトせず、完了を待つよう警告を返す。
    // 【推測】実行中のリクエストが途中で資格情報を失うのを避けるため。
    if (!context.ui.isIdleRef.current) {
      return {
        type: 'message',
        messageType: 'warning',
        content: t(
          'Wait for the current response to finish before signing out.',
        ),
      };
    }
    // 【補足】signOut() はローカルの資格情報削除とサーバー側セッションの失効（revoke）を行う。
    // 失効（stage === 'revoke'）だけが失敗した場合はローカルではサインアウト済みなので、警告を出して続行する。
    // ローカル資格情報の削除自体に失敗した場合はエラーとして中断する。
    let warning: string | undefined;
    try {
      await new QwenSubscriptionSession().signOut();
    } catch (error) {
      if (error instanceof SubscriptionOAuthError && error.stage === 'revoke') {
        warning = t(
          'You are signed out locally, but the remote session could not be revoked.',
        );
      } else {
        return {
          type: 'message',
          messageType: 'error',
          content: t(
            'Could not remove local Qwen credentials. Check local file permissions.',
          ),
        };
      }
    }
    // 【補足】サインアウト後の後始末: 実行中の /btw を中断し、バックグラウンドタスクをすべて
    // 通知なしで中断（状態は 'cancelled' として保存）し、保持していた契約プラン情報を消す。
    // ここで config が null でないことは、冒頭の `config?.getAuthType() !== ...` の早期 return により
    // TypeScript が型の絞り込み（narrowing）で把握しているので、`?.` なしで呼べる。
    context.ui.cancelBtw();
    config
      .getBackgroundTaskRegistry()
      .abortAll({ notify: false, persistedStatus: 'cancelled' });
    config.setSubscriptionPlan(undefined);
    if (warning) {
      context.ui.addItem(
        { type: MessageType.WARNING, text: warning },
        Date.now(),
      );
    }
    return;
  },
};

export const upgradeCommand: SlashCommand = {
  name: 'upgrade',
  get description() {
    return t('Open Qwen subscription plans');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'],
  action: async (context) => {
    if (
      context.services.config?.getAuthType() !== AuthType.QWEN_SUBSCRIPTION ||
      !new QwenSubscriptionSession().isSignedIn()
    ) {
      return {
        type: 'message',
        messageType: 'info',
        content: t(
          'This command is only available with Qwen Subscription login. Use /auth to sign in to Qwen Subscription.',
        ),
      };
    }
    // 【補足】ブラウザ起動が抑止されている場合（環境変数 NO_BROWSER の指定や SSH 接続中など）は開かず、URL を表示するだけにする。
    const url = getQwenSubscriptionPlansUrl('cli');
    if (!context.services.config?.isBrowserLaunchSuppressed()) {
      try {
        await openBrowserSecurely(url);
      } catch {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Could not open your browser. Visit {{url}}', { url }),
        };
      }
    }
    return {
      type: 'message',
      messageType: 'info',
      content: t('Qwen subscription plans: {{url}}', { url }),
    };
  },
};

// 【補足】Qwen サブスクリプションでサインイン済みでなければ、/logout と /upgrade をコマンド一覧から除く。
// 判定はコマンド名ではなく action 関数の参照の同一性で行う（【推測】別名や改名に影響されないため）。
// signedIn はデフォルト引数で、呼び出し時に毎回サインイン状態を確認する（テストでは差し替え可能）。
// 除外した場合は Object.freeze() で変更不可の配列にして返す（戻り値の型は readonly SlashCommand[]）。
export function filterSubscriptionCommands(
  commands: readonly SlashCommand[],
  authType: AuthType | undefined,
  signedIn = new QwenSubscriptionSession().isSignedIn(),
): readonly SlashCommand[] {
  return authType === AuthType.QWEN_SUBSCRIPTION && signedIn
    ? commands
    : Object.freeze(
        commands.filter(
          (command) =>
            command.action !== logoutCommand.action &&
            command.action !== upgradeCommand.action,
        ),
      );
}
