/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド `/mcp` の定義。
// MCP（Model Context Protocol）サーバーの管理ダイアログを開く（type: 'dialog', dialog: 'mcp'）。
// ダイアログの表示処理は packages/cli/src/ui/hooks/slashCommandProcessor.ts の 'dialog' 分岐で行われる。
// 以前のサブコマンド `auth` / `noauth`（OAuth 認証）はダイアログ内の操作に移ったため、案内の警告だけを返す。
// 対話モード（TUI）専用。
import type {
  SlashCommand,
  MessageActionReturn,
  OpenDialogActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';

export const mcpCommand: SlashCommand = {
  name: 'mcp',
  get description() {
    return t('Open MCP management dialog');
  },
  argumentHint: 'desc|nodesc|schema',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  action: async (
    _context,
    args = '',
  ): Promise<MessageActionReturn | OpenDialogActionReturn> => {
    const [subcommand, serverName] = args.trim().split(/\s+/);

    if (subcommand === 'auth' || subcommand === 'noauth') {
      return {
        type: 'message',
        messageType: 'warning',
        content: serverName
          ? t(
              "MCP OAuth is now managed in the /mcp dialog. Open /mcp, select '{{serverName}}', then use the Auth actions there.",
              { serverName },
            )
          : t(
              'MCP OAuth is now managed in the /mcp dialog. Open /mcp, select a server, then use the Auth actions there.',
            ),
      };
    }

    // desc, nodesc, and schema open this same MCP dialog. Their display state
    // is owned outside this command, including Ctrl+T's slash-command path.
    // desc / nodesc / schema はどれも同じ MCP ダイアログを開く。それらの表示状態（説明やスキーマを出すか）は
    // このコマンドの外側で管理されており、Ctrl+T からスラッシュコマンドを経由する経路もそこに含まれる。
    // 【補足】Ctrl+T（ツール説明の表示切り替え）は packages/cli/src/ui/AppContainer.tsx で
    // '/mcp desc' / '/mcp nodesc' を発行している。
    return {
      type: 'dialog',
      dialog: 'mcp',
    };
  },
};
