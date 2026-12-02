/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import process from 'node:process';
import {
  type CommandContext,
  type SlashCommand,
  CommandKind,
} from './types.js';
import { openBrowserSecurely } from '@qwen-code/qwen-code-core';
import { MessageType } from '../types.js';
import { t, getCurrentLanguage } from '../../i18n/index.js';

// 【補足】このファイルの役割: スラッシュコマンド `/docs` の定義。Qwen Code の公式ドキュメントを
// ブラウザーで開く。表示言語（getCurrentLanguage()）が中国語なら zh 版、それ以外は en 版の URL を使う。
// 実行モードごとの挙動:
// - 非対話（non_interactive）/ ACP: ブラウザーを開けない（または開くべきでない）ので URL を文字列で返す。
// - 対話（interactive）: サンドボックス内ならブラウザーを開けないため URL を案内するだけ。
//   それ以外は openBrowserSecurely()（packages/core 側の安全なブラウザー起動関数）で開く。
// 組み込みコマンドとして packages/cli/src/services/BuiltinCommandLoader.ts で登録される。
export const docsCommand: SlashCommand = {
  name: 'docs',
  get description() {
    return t('open full Qwen Code documentation in your browser');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  canRunDuringStreaming: true,
  action: async (context: CommandContext) => {
    const langPath = getCurrentLanguage()?.startsWith('zh') ? 'zh' : 'en';
    const docsUrl = `https://qwenlm.github.io/qwen-code-docs/${langPath}`;

    // Non-interactive/ACP: return URL directly, no browser, no addItem
    // 非対話/ACP: ブラウザーも addItem（履歴への表示追加）も使わず、URL をそのまま返す
    if (context.executionMode !== 'interactive') {
      return {
        type: 'message' as const,
        messageType: 'info' as const,
        content: `Qwen Code documentation: ${docsUrl}`,
      };
    }

    // 【補足】環境変数 SANDBOX はコンテナ型サンドボックス（Docker/Podman）内で実行中であることを示す。
    // コンテナ内からはホストのブラウザーを起動できないので URL の案内だけにする。
    // 'sandbox-exec' は macOS Seatbelt（ホスト上で動く）なので、ブラウザー起動を試みてよい。
    if (process.env['SANDBOX'] && process.env['SANDBOX'] !== 'sandbox-exec') {
      context.ui.addItem(
        {
          type: MessageType.INFO,
          text: t(
            'Please open the following URL in your browser to view the documentation:\n{{url}}',
            {
              url: docsUrl,
            },
          ),
        },
        Date.now(),
      );
    } else {
      context.ui.addItem(
        {
          type: MessageType.INFO,
          text: t('Opening documentation in your browser: {{url}}', {
            url: docsUrl,
          }),
        },
        Date.now(),
      );
      // 【補足】ブラウザー起動に失敗しても（GUI の無い環境など）例外で落とさず、URL を表示して手動で開いてもらう。
      try {
        await openBrowserSecurely(docsUrl);
      } catch (_error) {
        context.ui.addItem(
          {
            type: MessageType.ERROR,
            text: t('Failed to open browser. View documentation at {{url}}', {
              url: docsUrl,
            }),
          },
          Date.now(),
        );
      }
    }
    return;
  },
};
