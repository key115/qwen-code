/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SlashCommand } from './types.js';
import { CommandKind } from './types.js';
import { MessageType, type HistoryItemAbout } from '../types.js';
import { getExtendedSystemInfo } from '../systemInfo.js';
import { t } from '../../i18n/index.js';
import {
  collectSessionPathInfo,
  formatSessionPathInfo,
} from '../../utils/sessionPaths.js';

// 【補足】このファイルの役割: スラッシュコマンド `/status`（別名 `/about`）の定義。
// バージョン・モデル・認証方式・OS・セッション ID などのシステム情報を表示する。
// サブコマンド `/status paths` は現在のセッションのファイル/ログの保存先パスを表示する。
// services/BuiltinCommandLoader.ts で組み込みコマンドとして登録される。
// 情報の収集は ui/systemInfo.ts の getExtendedSystemInfo()、パス情報は utils/sessionPaths.ts が担当する。

export const aboutCommand: SlashCommand = {
  name: 'status',
  altNames: ['about'],
  get description() {
    return t('show version info');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  canRunDuringStreaming: true,
  action: async (context) => {
    const systemInfo = await getExtendedSystemInfo(context);

    // 【補足】非対話モード（`qwen -p` のヘッドレス実行や ACP 経由の IDE 連携）では
    // Ink の専用表示コンポーネントが使えないため、プレーンテキストの行を組み立てて
    // `type: 'message'` として返す。`...(cond ? [x] : [])` は、値があるときだけ
    // 配列に要素を足すための TypeScript/JavaScript の定番イディオム（スプレッド構文）。
    // `as const` はリテラル型（'message' という文字列そのものの型）に固定し、
    // 戻り値の判別共用体（discriminated union）の型チェックを通すためのもの。

    if (context.executionMode !== 'interactive') {
      const authLabel =
        systemInfo.selectedAuthType === 'qwen-subscription'
          ? 'Qwen Subscription'
          : systemInfo.selectedAuthType;
      const lines = [
        `Qwen Code v${systemInfo.cliVersion}`,
        `Model: ${systemInfo.modelVersion}`,
        `Fast Model: ${systemInfo.fastModel ?? 'not set'}`,
        ...(systemInfo.agentLoop
          ? [`Agent Loop: ${systemInfo.agentLoop}`]
          : []),
        `Auth: ${authLabel}`,
        `Platform: ${systemInfo.osPlatform} ${systemInfo.osArch} (${systemInfo.osRelease})`,
        `Node.js: ${systemInfo.nodeVersion}`,
        `Session: ${systemInfo.sessionId}`,
        ...(systemInfo.gitCommit
          ? [`Git commit: ${systemInfo.gitCommit}`]
          : []),
        ...(systemInfo.ideClient ? [`IDE: ${systemInfo.ideClient}`] : []),
        ...(systemInfo.lspStatus ? [`LSP: ${systemInfo.lspStatus}`] : []),
      ];
      return {
        type: 'message' as const,
        messageType: 'info' as const,
        content: lines.join('\n'),
      };
    }

    // 【補足】対話モードでは履歴に ABOUT 型の項目を追加し、専用コンポーネントで整形表示させる。
    // `Omit<T, 'id'>` は T から id プロパティを除いた型。id は addItem() 側で採番される。
    const aboutItem: Omit<HistoryItemAbout, 'id'> = {
      type: MessageType.ABOUT,
      systemInfo,
    };

    context.ui.addItem(aboutItem, Date.now());
    return;
  },
  subCommands: [
    {
      name: 'paths',
      get description() {
        return t('show paths for current session files and logs');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      canRunDuringStreaming: true,
      action: async (context) => {
        const info = await collectSessionPathInfo(context);
        const content = formatSessionPathInfo(info);
        return {
          type: 'message' as const,
          messageType: 'info' as const,
          content,
        };
      },
    },
  ],
};
