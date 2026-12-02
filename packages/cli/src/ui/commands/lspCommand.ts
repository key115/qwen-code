/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド `/lsp` の定義。
// LSP（Language Server Protocol）クライアントが管理している各言語サーバーの状態を Markdown の表で表示する。
// - LSP が有効なときだけ登録される（packages/cli/src/services/BuiltinCommandLoader.ts で
//   config.isLspEnabled() を見て追加）。ただし実行時にも再確認している。
// - canRunDuringStreaming: true なので、モデル応答のストリーミング中でも即時実行できる（状態を読むだけのため）。
import {
  type CommandContext,
  type MessageActionReturn,
  type SlashCommand,
  CommandKind,
} from './types.js';
import { MessageType } from '../types.js';
import { t } from '../../i18n/index.js';

// 【補足】実行モードに応じてメッセージの出し方を切り替える補助関数。
// - 対話モード（TUI）: context.ui.addItem() で履歴に直接追加し、何も返さない（void）
// - 非対話 / ACP: MessageActionReturn を返し、呼び出し側（nonInteractiveCli.ts や ACP Session）に表示を任せる
function emitMessage(
  context: CommandContext,
  messageType: 'info' | 'error',
  content: string,
): MessageActionReturn | void {
  if (context.executionMode !== 'interactive') {
    return {
      type: 'message',
      messageType,
      content,
    };
  }

  context.ui.addItem(
    {
      type: messageType === 'error' ? MessageType.ERROR : MessageType.INFO,
      text: content,
    },
    Date.now(),
  );
}

export const lspCommand: SlashCommand = {
  name: 'lsp',
  get description() {
    return t('Show LSP server status. Usage: /lsp [status]');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  canRunDuringStreaming: true,
  action: async (
    context: CommandContext,
    _args?: string,
  ): Promise<MessageActionReturn | void> => {
    const config = context.services.config;

    if (!config) {
      return emitMessage(context, 'error', t('Config not available.'));
    }

    if (!config.isLspEnabled()) {
      return emitMessage(
        context,
        'info',
        t(
          'LSP is not enabled. Turn on the `tools.lspEnabled` setting (user or system scope) or start Qwen Code with `--experimental-lsp`; `QWEN_CODE_ENABLE_LSP=1` also enables it.',
        ),
      );
    }

    const client = config.getLspClient();
    if (!client) {
      return emitMessage(
        context,
        'info',
        t(
          'LSP is enabled but no client is connected. Check debug logs under `${QWEN_RUNTIME_DIR:-~/.qwen}/debug/` or see the LSP troubleshooting docs.',
        ),
      );
    }

    // 【補足】getServerStatus は任意実装のメソッド（インターフェース上 optional）なので、存在を確認してから呼ぶ。
    if (!client.getServerStatus) {
      return emitMessage(
        context,
        'info',
        t('LSP is enabled, but server status is unavailable.'),
      );
    }

    const servers = client.getServerStatus();

    if (servers.length === 0) {
      return emitMessage(
        context,
        'info',
        t(
          'No LSP servers configured. Add a `.lsp.json` file to your project root. See `/help` for details.',
        ),
      );
    }

    // 【補足】サーバーごとに 1 行の Markdown 表を組み立てる。エラーがあれば状態の後ろに理由を併記する。
    const lines: string[] = ['**LSP Server Status**', ''];
    lines.push('| Server | Command | Languages | Status |');
    lines.push('|--------|---------|-----------|--------|');

    for (const server of servers) {
      const cmd = server.command ?? '(n/a)';
      const langs = server.languages.join(', ') || '(auto)';
      const statusText = server.error
        ? `${server.status} - ${server.error}`
        : server.status;
      lines.push(`| ${server.name} | \`${cmd}\` | ${langs} | ${statusText} |`);
    }

    return emitMessage(context, 'info', lines.join('\n'));
  },
};
