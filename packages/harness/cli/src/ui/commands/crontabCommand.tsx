/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createElement } from 'react';
import { CommandKind, type SlashCommand } from './types.js';
import { MessageType } from '../types.js';
import { CrontabDialog } from '../components/crontab/CrontabDialog.js';

// 【補足】このファイルの役割: スラッシュコマンド /crontab の定義。定期実行ループや
// cron ジョブ（決まった時刻・間隔でプロンプトを自動実行する仕組み）を管理する CrontabDialog を開く。
// ダイアログ終了時に結果文字列（例: 削除した旨など）が返されれば、会話欄に INFO として表示する。
// `as const` は 'custom_dialog' を string ではなくリテラル型として扱わせ、戻り値の型判定を通すための指定。
// createElement は JSX（<CrontabDialog ... />）と同じ要素を関数呼び出しで作る書き方。
export const crontabCommand: SlashCommand = {
  name: 'crontab',
  description: 'Manage scheduled loops and cron jobs',
  kind: CommandKind.BUILT_IN,
  isSafeConcurrent: true,
  autoExecute: true,
  action: async (context) => ({
    type: 'custom_dialog' as const,
    component: createElement(CrontabDialog, {
      onExit: (result) => {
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
      },
    }),
  }),
};
