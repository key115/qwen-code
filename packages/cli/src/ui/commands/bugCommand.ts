/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CommandContext,
  type SlashCommand,
  CommandKind,
} from './types.js';
import { openBrowserSecurely } from '@qwen-code/qwen-code-core';
import { MessageType, type HistoryItem } from '../types.js';
import { getExtendedSystemInfo } from '../systemInfo.js';
import { getSystemInfoFields } from '../systemInfoFields.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: スラッシュコマンド `/bug <description>` の定義。
// システム情報（バージョン・OS・モデル等）を埋め込んだ GitHub Issue 作成 URL を組み立て、
// 履歴にリンクとして表示したうえでブラウザで開く。
// システム情報は ui/systemInfo.ts の getExtendedSystemInfo() と ui/systemInfoFields.ts で収集・整形する。
// services/BuiltinCommandLoader.ts で登録される。

export const bugCommand: SlashCommand = {
  name: 'bug',
  get description() {
    return t('submit a bug report');
  },
  kind: CommandKind.BUILT_IN,
  argumentHint: '<description>',
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  canRunDuringStreaming: true,
  action: async (context: CommandContext, args?: string): Promise<void> => {
    const bugDescription = (args || '').trim();
    const systemInfo = await getExtendedSystemInfo(context);

    const fields = getSystemInfoFields(systemInfo);

    const info = fields
      .map((field) => `${field.label}: ${field.value}`)
      .join('\n');

    // 【補足】既定は QwenLM/qwen-code の bug_report テンプレート。設定 `bugCommand.urlTemplate`
    // （Config.getBugCommand()）があればそちらを使い、社内トラッカーなどへ向け先を変えられる。
    // `{title}` と `{info}` のプレースホルダーを URL エンコードした値で置換する。
    let bugReportUrl =
      'https://github.com/QwenLM/qwen-code/issues/new?template=bug_report.yml&title={title}&info={info}';

    const bugCommandSettings = context.services.config?.getBugCommand();
    if (bugCommandSettings?.urlTemplate) {
      bugReportUrl = bugCommandSettings.urlTemplate;
    }

    bugReportUrl = bugReportUrl
      .replace('{title}', encodeURIComponent(bugDescription))
      .replace('{info}', encodeURIComponent(`\n${info}\n`));

    // 【補足】`Extract<HistoryItem, { type: 'info' }>` はユニオン型 HistoryItem から type が 'info' の
    // メンバーだけを取り出すユーティリティ型。さらに Omit で id を除いている。
    // ブラウザを開けない環境（SSH 等）でもユーザーが URL をコピーできるよう、先に履歴へ表示しておく。
    const bugReportItem: Omit<Extract<HistoryItem, { type: 'info' }>, 'id'> = {
      type: MessageType.INFO,
      text: 'To submit your bug report, please open the following URL in your browser:',
      linkUrl: bugReportUrl,
      linkText: 'Open GitHub bug report form',
    };

    context.ui.addItem(bugReportItem, Date.now());

    // 【補足】openBrowserSecurely()（packages/core）は URL を検証したうえで OS 標準の方法で開く。
    // 失敗してもコマンド自体は失敗させず、エラー項目を履歴に追加するだけにする。
    try {
      await openBrowserSecurely(bugReportUrl);
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      context.ui.addItem(
        {
          type: MessageType.ERROR,
          text: `Could not open URL in browser: ${errorMessage}`,
        },
        Date.now(),
      );
    }
  },
};
