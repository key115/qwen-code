/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 履歴アイテム type 'mcp_status' として、
// 設定済み MCP（Model Context Protocol）サーバーの接続状態・提供ツール・プロンプト・OAuth 認証状態を描画する。
// - components/HistoryItemDisplay.tsx から、履歴アイテムの内容に加えて serverStatus 関数
//   （core の getMCPServerStatus、現在の接続状態をその場で問い合わせる）を受け取る。
// - showDescriptions / showSchema はツール説明・入力スキーマの表示有無、showTips はヒント表示の有無。
// - blockedServers（サーバー名と、それを提供する拡張機能名の組）も「Blocked」として列挙する。
// 【注意】現在の /mcp コマンド（ui/commands/mcpCommand.ts）は desc/schema 指定も含めて MCP 管理ダイアログを開くだけで、
// packages/cli/src 内に 'mcp_status' アイテムを生成する箇所は見当たらない。
// 【推測】過去の履歴（保存済みセッションの再表示など）との互換のために残っている描画経路。
import type { MCPServerConfig } from '@qwen-code/qwen-code-core/config/mcp-server-config.js';
import { MCPServerStatus } from '@qwen-code/qwen-code-core/tools/mcp-status.js';
import { Box, Text } from 'ink';
import type React from 'react';
import { theme } from '../../semantic-colors.js';
import type {
  HistoryItemMcpStatus,
  JsonMcpPrompt,
  JsonMcpTool,
} from '../../types.js';
import { t } from '../../../i18n/index.js';

interface McpStatusProps {
  servers: Record<string, MCPServerConfig>;
  tools: JsonMcpTool[];
  prompts: JsonMcpPrompt[];
  blockedServers: Array<{ name: string; extensionName: string }>;
  serverStatus: (serverName: string) => MCPServerStatus;
  authStatus: HistoryItemMcpStatus['authStatus'];
  discoveryInProgress: boolean;
  connectingServers: string[];
  showDescriptions: boolean;
  showSchema: boolean;
  showTips: boolean;
}

export const McpStatus: React.FC<McpStatusProps> = ({
  servers,
  tools,
  prompts,
  blockedServers,
  serverStatus,
  authStatus,
  discoveryInProgress,
  connectingServers,
  showDescriptions,
  showSchema,
  showTips,
}) => {
  const serverNames = Object.keys(servers);

  // 【補足】設定済みサーバーもブロック済みサーバーも 1 つもなければ「未設定」とだけ表示して終わる。
  if (serverNames.length === 0 && blockedServers.length === 0) {
    return (
      <Box flexDirection="column">
        <Text>{t('No MCP servers configured.')}</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      {discoveryInProgress && (
        <Box flexDirection="column" marginBottom={1}>
          <Text color={theme.status.warning}>
            {t('◌ MCP servers are starting up ({{count}} initializing)...', {
              count: String(connectingServers.length),
            })}
          </Text>
          <Text color={theme.text.primary}>
            {t(
              'Note: First startup may take longer. Tool availability will update automatically.',
            )}
          </Text>
        </Box>
      )}

      <Text bold>{t('Configured MCP servers:')}</Text>
      <Box height={1} />

      {serverNames.map((serverName) => {
        const server = servers[serverName];
        const serverTools = tools.filter(
          (tool) => tool.serverName === serverName,
        );
        const serverPrompts = prompts.filter(
          (prompt) => prompt.serverName === serverName,
        );
        // 【補足】切断中（DISCONNECTED）でも過去に取得したツール/プロンプトがキャッシュされていれば
        // 利用可能とみなし、表示上は CONNECTED（Ready）扱いにする。
        const originalStatus = serverStatus(serverName);
        const hasCachedItems =
          serverTools.length > 0 || serverPrompts.length > 0;
        const status =
          originalStatus === MCPServerStatus.DISCONNECTED && hasCachedItems
            ? MCPServerStatus.CONNECTED
            : originalStatus;

        let statusIndicator = '';
        let statusText = '';
        let statusColor = theme.text.primary;

        switch (status) {
          case MCPServerStatus.CONNECTED:
            statusIndicator = '●';
            statusText = t('Ready');
            statusColor = theme.status.success;
            break;
          case MCPServerStatus.CONNECTING:
            statusIndicator = '◐';
            statusText = t('Starting... (first startup may take longer)');
            statusColor = theme.status.warning;
            break;
          case MCPServerStatus.DISCONNECTED:
          default:
            statusIndicator = '●';
            statusText = t('Disconnected');
            statusColor = theme.status.error;
            break;
        }

        let serverDisplayName = serverName;
        if (server.extensionName) {
          serverDisplayName += ` ${t('(from {{extensionName}})', {
            extensionName: server.extensionName,
          })}`;
        }

        // 【補足】ツール数・プロンプト数を単数形/複数形を使い分けた翻訳文字列にして parts に集める（例: "3 tools, 1 prompt"）。
        const toolCount = serverTools.length;
        const promptCount = serverPrompts.length;
        const parts = [];
        if (toolCount > 0) {
          parts.push(
            toolCount === 1
              ? t('{{count}} tool', { count: String(toolCount) })
              : t('{{count}} tools', { count: String(toolCount) }),
          );
        }
        if (promptCount > 0) {
          parts.push(
            promptCount === 1
              ? t('{{count}} prompt', { count: String(promptCount) })
              : t('{{count}} prompts', { count: String(promptCount) }),
          );
        }

        // 【補足】OAuth 認証状態に応じた注記ノード。authenticated / expired / unauthenticated 以外（OAuth 非対応など）は何も表示しない。
        const serverAuthStatus = authStatus[serverName];
        let authStatusNode: React.ReactNode = null;
        if (serverAuthStatus === 'authenticated') {
          authStatusNode = <Text> ({t('OAuth')})</Text>;
        } else if (serverAuthStatus === 'expired') {
          authStatusNode = (
            <Text color={theme.status.error}> ({t('OAuth expired')})</Text>
          );
        } else if (serverAuthStatus === 'unauthenticated') {
          authStatusNode = (
            <Text color={theme.status.warning}>
              {' '}
              ({t('OAuth not authenticated')})
            </Text>
          );
        }

        return (
          <Box key={serverName} flexDirection="column" marginBottom={1}>
            <Box>
              <Text color={statusColor}>{statusIndicator} </Text>
              <Text bold>{serverDisplayName}</Text>
              <Text>
                {' - '}
                {statusText}
                {status === MCPServerStatus.CONNECTED &&
                  parts.length > 0 &&
                  ` (${parts.join(', ')})`}
              </Text>
              {authStatusNode}
            </Box>
            {status === MCPServerStatus.CONNECTING && (
              <Text> ({t('tools and prompts will appear when ready')})</Text>
            )}
            {status === MCPServerStatus.DISCONNECTED && toolCount > 0 && (
              <Text>
                ({t('{{count}} tools cached', { count: String(toolCount) })})
              </Text>
            )}

            {showDescriptions && server?.description && (
              <Text color={theme.text.secondary}>
                {server.description.trim()}
              </Text>
            )}

            {serverTools.length > 0 && (
              <Box flexDirection="column" marginLeft={2}>
                <Text color={theme.text.primary}>{t('Tools:')}</Text>
                {serverTools.map((tool) => {
                  // 【補足】showSchema 時はツールの入力パラメータ JSON Schema を整形（インデント 2）して表示する。
                  // parametersJsonSchema を優先し、なければ parameters を使う。
                  const schemaContent =
                    showSchema &&
                    tool.schema &&
                    (tool.schema.parametersJsonSchema || tool.schema.parameters)
                      ? JSON.stringify(
                          tool.schema.parametersJsonSchema ??
                            tool.schema.parameters,
                          null,
                          2,
                        )
                      : null;

                  return (
                    <Box key={tool.name} flexDirection="column">
                      <Text>
                        - <Text color={theme.text.primary}>{tool.name}</Text>
                      </Text>
                      {showDescriptions && tool.description && (
                        <Box marginLeft={2}>
                          <Text color={theme.text.secondary}>
                            {tool.description.trim()}
                          </Text>
                        </Box>
                      )}
                      {schemaContent && (
                        <Box flexDirection="column" marginLeft={4}>
                          <Text color={theme.text.secondary}>
                            {t('Parameters:')}
                          </Text>
                          <Text color={theme.text.secondary}>
                            {schemaContent}
                          </Text>
                        </Box>
                      )}
                    </Box>
                  );
                })}
              </Box>
            )}

            {serverPrompts.length > 0 && (
              <Box flexDirection="column" marginLeft={2}>
                <Text color={theme.text.primary}>{t('Prompts:')}</Text>
                {serverPrompts.map((prompt) => (
                  <Box key={prompt.name} flexDirection="column">
                    <Text>
                      - <Text color={theme.text.primary}>{prompt.name}</Text>
                    </Text>
                    {showDescriptions && prompt.description && (
                      <Box marginLeft={2}>
                        <Text color={theme.text.primary}>
                          {prompt.description.trim()}
                        </Text>
                      </Box>
                    )}
                  </Box>
                ))}
              </Box>
            )}
          </Box>
        );
      })}

      {blockedServers.map((server) => (
        <Box key={server.name} marginBottom={1}>
          <Text color={theme.status.error}>● </Text>
          <Text bold>
            {server.name}
            {server.extensionName
              ? ` ${t('(from {{extensionName}})', {
                  extensionName: server.extensionName,
                })}`
              : ''}
          </Text>
          <Text> - {t('Blocked')}</Text>
        </Box>
      ))}

      {showTips && (
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.text.accent}>{t('★ Tips:')}</Text>
          <Text>
            {'  '}- {t('Use')} <Text color={theme.text.accent}>/mcp desc</Text>{' '}
            {t('to show server and tool descriptions')}
          </Text>
          <Text>
            {'  '}- {t('Use')}{' '}
            <Text color={theme.text.accent}>/mcp schema</Text>{' '}
            {t('to show tool parameter schemas')}
          </Text>
          <Text>
            {'  '}- {t('Use')}{' '}
            <Text color={theme.text.accent}>/mcp nodesc</Text>{' '}
            {t('to hide descriptions')}
          </Text>
          <Text>
            {'  '}- {t('Use')} <Text color={theme.text.accent}>/mcp</Text>{' '}
            {t('to authenticate with OAuth-enabled servers')}
          </Text>
          <Text>
            {'  '}- {t('Press')} <Text color={theme.text.accent}>Ctrl+T</Text>{' '}
            {t('to toggle tool descriptions on/off')}
          </Text>
        </Box>
      )}
    </Box>
  );
};
