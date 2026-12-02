/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  OpenDialogActionReturn,
  SlashCommand,
  SlashCommandActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: スラッシュコマンド `/auth`（別名 `/connect`, `/login`）の定義。
// LLM プロバイダーへの接続（認証方式の選択・API キー設定）用の auth ダイアログを開く。
// ダイアログは対話 UI でしか表示できないため、非対話モード（ヘッドレス / ACP）では
// 環境変数（OPENAI_API_KEY 等）での設定方法を案内するメッセージを返すだけにしている。
// services/BuiltinCommandLoader.ts で登録される。

export const authCommand: SlashCommand = {
  name: 'auth',
  altNames: ['connect', 'login'],
  get description() {
    return t('Connect an LLM provider');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'],
  action: (
    context,
    _args,
  ): OpenDialogActionReturn | SlashCommandActionReturn => {
    // 【補足】`??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を使う。
    // executionMode が未設定の古い呼び出し経路では対話モードとみなす。
    const executionMode = context.executionMode ?? 'interactive';
    if (executionMode !== 'interactive') {
      return {
        type: 'message',
        messageType: 'info',
        content: t(
          'Authentication configuration is only available in interactive mode. To configure authentication, run Qwen Code interactively and use /auth, or set environment variables: OPENAI_API_KEY, OPENAI_BASE_URL, OPENAI_MODEL.',
        ),
      };
    }
    return {
      type: 'dialog',
      dialog: 'auth',
    };
  },
};
