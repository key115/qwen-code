/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /permissions スラッシュコマンドの定義（ファイル名は policies だがコマンド名は permissions）。
// ツール実行の許可（allow）・拒否（deny）ルールを一覧・編集する PermissionRuleList
// （components/permissions/PermissionRuleList.tsx）ダイアログを開く。
// 自動モード（auto mode）の分類器（autoClassifier）が拒否したコマンドを、ユーザーがこの画面で承認し直すと、
// 拒否記録を消したうえで「再試行して」というメタメッセージを次のターンに積み、モデルに再実行させる。
// BuiltinCommandLoader.ts で組み込みコマンドとして登録される。

import { CommandKind, type SlashCommand } from './types.js';
import { MessageType } from '../types.js';
import { PermissionRuleList } from '../components/permissions/PermissionRuleList.js';
import { enqueue } from '@qwen-code/core';

const listPoliciesCommand: SlashCommand = {
  name: 'list',
  description: 'Manage allow & deny tool permission rules',
  kind: CommandKind.BUILT_IN,
  isSafeConcurrent: true,
  autoExecute: true,
  action: async (context) => {
    const agentContext = context.services.agentContext;
    const config = agentContext?.config;
    if (!config) {
      context.ui.addItem(
        { type: MessageType.ERROR, text: 'Error: Config not available.' },
        Date.now(),
      );
      return;
    }

    const permission = config.permission;
    if (!permission) {
      context.ui.addItem(
        {
          type: MessageType.ERROR,
          text: 'Error: permissions are not available in this session.',
        },
        Date.now(),
      );
      return;
    }

    // 【補足】ルールを設定ファイルへ書き込むためのオブジェクト。提供されない環境では undefined（編集の保存不可）。
    const settingsWriter = config.permission?.getSettingsWriter?.();

    // 【補足】onRetryDenials: 承認し直したコマンドの一覧を受け取り、enqueue() で priority: 'next'（次のターン）の
    // メタメッセージとして投入する。isUserDecision: true は「ユーザー自身の判断による指示」であることを示す。
    // onExit: ダイアログを閉じ、変更結果の文言があれば画面に表示する。

    return {
      type: 'custom_dialog' as const,
      component: (
        <PermissionRuleList
          permission={permission}
          autoMode={permission.autoClassifier}
          settingsWriter={settingsWriter}
          onRetryDenials={(commands) => {
            permission.autoClassifier.clearDenials(permission.getSessionId());
            enqueue({
              prompt: `The user approved the following previously-denied commands via /permissions. Please retry them:\n${commands.map((c) => `- ${c}`).join('\n')}`,
              commandMode: 'prompt',
              priority: 'next',
              isMeta: true,
              isUserDecision: true,
            });
          }}
          onExit={(result) => {
            context.ui.removeComponent();
            if (result) {
              context.ui.addItem(
                {
                  type: MessageType.INFO,
                  text: result,
                },
                Date.now(),
              );
            }
          }}
        />
      ),
    };
  },
};

export const policiesCommand: SlashCommand = {
  name: 'permissions',
  description: 'Manage permissions',
  kind: CommandKind.BUILT_IN,
  isSafeConcurrent: true,
  autoExecute: true,
  // Default action: open the interactive permission manager
  // 既定では対話式の権限管理画面を開く。
  action: listPoliciesCommand.action,
  subCommands: [listPoliciesCommand],
};
