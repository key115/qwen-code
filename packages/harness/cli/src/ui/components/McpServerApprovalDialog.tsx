/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロジェクトの設定（.qwen/settings.json など）に定義された MCP サーバーを
// 起動してよいか確認するダイアログ。
// 【補足】なぜ必要か: MCP サーバーは任意のコマンドを実行したり外部サービスへ接続したりできる。
// クローンしただけのリポジトリが勝手にサーバー（＝任意のプログラム）を起動しないよう、未承認のものは保留し、
// ユーザーの判断を仰ぐ。呼び出し元は components/DialogManager.tsx。結果は AppContainer.tsx の
// handleMcpApproval() がユーザー設定へ保存し、承認されたサーバーへ接続する。
import { Box, Text } from 'ink';
import type React from 'react';
import { useMemo, useCallback } from 'react';
import { theme } from '../semantic-colors.js';
import type { MCPServerConfig } from '@qwen-code/core';
import {
  RadioButtonSelect,
  type RadioSelectItem,
} from './shared/RadioButtonSelect.js';
import { BaseTabDialog } from './shared/BaseTabDialog.js';

// 【補足】APPROVE_ALL＝今後このプロジェクトの MCP サーバーはすべて自動承認、APPROVE＝表示中のサーバーを承認、
// REJECT＝拒否（設定に拒否として記録）。
export enum McpApprovalChoice {
  APPROVE_ALL = 'approve_all',
  APPROVE = 'approve',
  REJECT = 'reject',
}

export interface McpApprovalResult {
  serverName: string;
  choice: McpApprovalChoice;
}

interface McpServerApprovalDialogProps {
  pendingServers: Record<string, MCPServerConfig>;
  onComplete: (results: McpApprovalResult[]) => void;
}

// 【補足】一覧に出すサーバーの説明。stdio 型（ローカルでコマンドを起動）ならコマンドライン、
// HTTP/SSE 型（リモート接続）なら URL を表示し、何が実行・接続されるかをユーザーが確認できるようにする。
function getServerDescription(config: MCPServerConfig): string {
  if (config.command) {
    const args = config.args ? ` ${config.args.join(' ')}` : '';
    return `${config.command}${args}`;
  }
  if (config.url) {
    return config.url;
  }
  return 'unknown';
}

/**
 * Dialog for approving/rejecting project-level MCP servers.
 * For a single pending server: shows 3 radio options.
 * For multiple: iterates through each server one at a time.
 */
// プロジェクト単位の MCP サーバーを許可または拒否する画面。
// 保留中のサーバーが1件なら3つの選択肢を表示し、複数あれば順に1件ずつ確認する。
// 【注意: 実装との差異】実装では複数ある場合も 1 件ずつ確認せず、全サーバーを一覧表示して
// 1 回の選択（すべて承認 / 常に承認 / すべて拒否）をまとめて適用している（下の isSingle 分岐と handleSelect を参照）。
export const McpServerApprovalDialog: React.FC<
  McpServerApprovalDialogProps
> = ({ pendingServers, onComplete }) => {
  const serverNames = useMemo(
    () => Object.keys(pendingServers),
    [pendingServers],
  );

  const handleReject = useCallback(() => {
    // On escape, reject all pending servers
    // Esc を押したら保留中のサーバーをすべて拒否する。
    const results: McpApprovalResult[] = serverNames.map((name) => ({
      serverName: name,
      choice: McpApprovalChoice.REJECT,
    }));
    onComplete(results);
  }, [serverNames, onComplete]);

  if (serverNames.length === 0) {
    return null;
  }

  // Handle all servers at once with a single choice
  // 1回の選択ですべてのサーバーをまとめて処理する。
  const isSingle = serverNames.length === 1;

  const options: Array<RadioSelectItem<McpApprovalChoice>> = isSingle
    ? [
        {
          label: 'Approve this server',
          value: McpApprovalChoice.APPROVE,
          key: 'approve',
        },
        {
          label: 'Always approve all project MCP servers',
          value: McpApprovalChoice.APPROVE_ALL,
          key: 'approve_all',
        },
        {
          label: 'Reject this server',
          value: McpApprovalChoice.REJECT,
          key: 'reject',
        },
      ]
    : [
        {
          label: 'Approve all listed servers',
          value: McpApprovalChoice.APPROVE,
          key: 'approve',
        },
        {
          label: 'Always approve all project MCP servers',
          value: McpApprovalChoice.APPROVE_ALL,
          key: 'approve_all',
        },
        {
          label: 'Reject all listed servers',
          value: McpApprovalChoice.REJECT,
          key: 'reject',
        },
      ];

  const handleSelect = (choice: McpApprovalChoice): void => {
    const results: McpApprovalResult[] = serverNames.map((name) => ({
      serverName: name,
      choice,
    }));
    onComplete(results);
  };

  const title = isSingle
    ? 'A project MCP server needs approval'
    : `${serverNames.length} project MCP servers need approval`;

  return (
    <BaseTabDialog
      title={title}
      onClose={handleReject}
      borderColor={theme.status.warning}
    >
      <Box marginBottom={1}>
        <Text color={theme.text.primary}>
          {isSingle
            ? 'This project defines an MCP server that has not been approved yet. MCP servers can execute code and access external services.'
            : 'This project defines MCP servers that have not been approved yet. MCP servers can execute code and access external services.'}
        </Text>
      </Box>

      <Box flexDirection="column" marginBottom={1}>
        {serverNames.map((name) => (
          <Box key={name} marginLeft={2} flexDirection="column">
            <Text color={theme.text.primary} bold>
              {name}
            </Text>
            <Text color={theme.text.secondary} dimColor>
              {getServerDescription(pendingServers[name])}
            </Text>
          </Box>
        ))}
      </Box>

      <RadioButtonSelect
        items={options}
        onSelect={handleSelect}
        isFocused={true}
      />
    </BaseTabDialog>
  );
};
