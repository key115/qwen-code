/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import {
  type IdeContext,
  type MCPServerConfig,
} from '@qwen-code/qwen-code-core';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { isNarrowWidth } from '../utils/isNarrowWidth.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: 「Using: 2 open files (ctrl+g to view) | 1 QWEN.md file | 3 MCP servers (ctrl+t to view)」
// のように、現在 LLM に渡されているコンテキストの概要を 1 行（狭い端末では箇条書き）で表示する。
// - open files: IDE 連携で取得した、エディターで開いているファイル数
// - memory files: QWEN.md などのコンテキスト（メモリ）ファイル数。全部同じファイル名ならその名前を、違えば 'context' と表示
// - MCP servers: 設定済み MCP（Model Context Protocol）サーバー数と、ブロックされたサーバー数
// 【推測】packages/cli 内の本番コードからは描画されておらず（テストのみ）、同名の別実装
// packages/harness/cli/src/ui/components/ContextSummaryDisplay.tsx が harness 側の StatusDisplay.tsx から使われている。
// 【補足】各テキストは即時実行関数式（IIFE: `(() => { ... })()`）で組み立てている。
// 複数の分岐を持つ値を const で 1 回だけ定義するための JS の定番パターン。

interface ContextSummaryDisplayProps {
  memoryFileCount: number;
  contextFileNames: string[];
  mcpServers?: Record<string, MCPServerConfig>;
  blockedMcpServers?: Array<{ name: string; extensionName: string }>;
  showToolDescriptions?: boolean;
  ideContext?: IdeContext;
}

export const ContextSummaryDisplay: React.FC<ContextSummaryDisplayProps> = ({
  memoryFileCount,
  contextFileNames,
  mcpServers,
  blockedMcpServers,
  showToolDescriptions,
  ideContext,
}) => {
  const { columns: terminalWidth } = useTerminalSize();
  const isNarrow = isNarrowWidth(terminalWidth);
  const mcpServerCount = Object.keys(mcpServers || {}).length;
  const blockedMcpServerCount = blockedMcpServers?.length || 0;
  const openFileCount = ideContext?.workspaceState?.openFiles?.length ?? 0;

  if (
    memoryFileCount === 0 &&
    mcpServerCount === 0 &&
    blockedMcpServerCount === 0 &&
    openFileCount === 0
  ) {
    return <Text> </Text>; // Render an empty space to reserve height （高さを確保するために空白を 1 つ描画する）
  }

  const openFilesText = (() => {
    if (openFileCount === 0) {
      return '';
    }
    const fileText =
      openFileCount === 1
        ? t('{{count}} open file', { count: String(openFileCount) })
        : t('{{count}} open files', { count: String(openFileCount) });
    return `${fileText} ${t('(ctrl+g to view)')}`;
  })();

  const memoryFileText = (() => {
    if (memoryFileCount === 0) {
      return '';
    }
    const allNamesTheSame = new Set(contextFileNames).size < 2;
    const name = allNamesTheSame ? contextFileNames[0] : 'context';
    return memoryFileCount === 1
      ? t('{{count}} {{name}} file', {
          count: String(memoryFileCount),
          name,
        })
      : t('{{count}} {{name}} files', {
          count: String(memoryFileCount),
          name,
        });
  })();

  const mcpText = (() => {
    if (mcpServerCount === 0 && blockedMcpServerCount === 0) {
      return '';
    }

    const parts = [];
    if (mcpServerCount > 0) {
      const serverText =
        mcpServerCount === 1
          ? t('{{count}} MCP server', { count: String(mcpServerCount) })
          : t('{{count}} MCP servers', { count: String(mcpServerCount) });
      parts.push(serverText);
    }

    if (blockedMcpServerCount > 0) {
      let blockedText = t('{{count}} Blocked', {
        count: String(blockedMcpServerCount),
      });
      if (mcpServerCount === 0) {
        const serverText =
          blockedMcpServerCount === 1
            ? t('{{count}} MCP server', {
                count: String(blockedMcpServerCount),
              })
            : t('{{count}} MCP servers', {
                count: String(blockedMcpServerCount),
              });
        blockedText += ` ${serverText}`;
      }
      parts.push(blockedText);
    }
    let text = parts.join(', ');
    // Add ctrl+t hint when MCP servers are available
    // MCP サーバーがあるときは ctrl+t のヒント（ツール説明の表示切り替え）を付け足す
    if (mcpServers && Object.keys(mcpServers).length > 0) {
      if (showToolDescriptions) {
        text += ` ${t('(ctrl+t to toggle)')}`;
      } else {
        text += ` ${t('(ctrl+t to view)')}`;
      }
    }
    return text;
  })();

  // 【補足】filter(Boolean) で空文字列（該当なし）の要素を取り除く定番イディオム。
  const summaryParts = [openFilesText, memoryFileText, mcpText].filter(Boolean);

  if (isNarrow) {
    return (
      <Box flexDirection="column">
        <Text color={theme.text.secondary}>{t('Using:')}</Text>
        {summaryParts.map((part, index) => (
          <Text key={index} color={theme.text.secondary}>
            {'  '}- {part}
          </Text>
        ))}
      </Box>
    );
  }

  return (
    <Box>
      <Text color={theme.text.secondary}>
        {t('Using:')} {summaryParts.join(' | ')}
      </Text>
    </Box>
  );
};
