/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペース（プロジェクト）側の設定（.mcp.json や .qwen/settings.json）で
// 宣言された、まだ承認されていない（gated）MCP サーバーについて、起動してよいかをユーザーに尋ねる
// 承認ダイアログ。信頼できないリポジトリを開いただけで任意のコマンドが実行されるのを防ぐセキュリティ機能。
// - 表示: components/DialogManager.tsx が uiState.isMcpApprovalDialogOpen のときに描画する
// - 選択結果: hooks/useMcpApproval.ts の handleMcpApprovalSelect() が受け取り、承認状態を
//   config/mcpApprovals.ts（loadMcpApprovals）に保存して、承認されたサーバーを再接続する
// 承認は設定内容そのものに紐づくため、設定が変わると再度確認される。

import { Box, Text } from 'ink';
import type React from 'react';
import { theme } from '../../semantic-colors.js';
import type { RadioSelectItem } from '../shared/RadioButtonSelect.js';
import { RadioButtonSelect } from '../shared/RadioButtonSelect.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import type { PendingMcpServer } from '../../hooks/useMcpApproval.js';

// 【補足】ユーザーの選択肢。TypeScript の enum（文字列 enum）で、値は保存・比較用の文字列。
// APPROVE=このサーバーだけ承認、APPROVE_ALL=保留中のサーバーを一括承認、REJECT=拒否。
export enum McpApprovalChoice {
  APPROVE = 'approve',
  APPROVE_ALL = 'approve_all',
  REJECT = 'reject',
}

interface MCPServerApprovalDialogProps {
  /** Name of the gated server currently being decided. （現在判断対象になっている、承認ゲート対象のサーバー名） */
  serverName: string;
  /** One-line summary of its transport/config (e.g. `node slack.js (stdio)`). （そのサーバーの通信方式・設定を 1 行にまとめた要約。例: `node slack.js (stdio)`） */
  summary: string;
  /** Where the config came from (e.g. `.mcp.json`, `.qwen/settings.json`). （設定の出所。例: `.mcp.json`、`.qwen/settings.json`） */
  source: string;
  /** All pending servers that would be approved by "Approve all". （「すべて承認」で承認されることになる保留中の全サーバー） */
  pendingServers: PendingMcpServer[];
  /** How many more pending gated servers follow this one. （このサーバーの後に控えている保留中のゲート対象サーバーの数） */
  remaining: number;
  onSelect: (choice: McpApprovalChoice) => void;
}

export const MCPServerApprovalDialog: React.FC<
  MCPServerApprovalDialogProps
> = ({ serverName, summary, source, pendingServers, remaining, onSelect }) => {
  // Esc declines this server (treated as reject), matching the folder-trust
  // dialog's escape-to-deny convention.
  // Esc キーはこのサーバーを断る（拒否として扱う）。フォルダー信頼ダイアログの
  // 「Esc で拒否」という慣例に合わせている。
  // 【補足】useKeypress はキー入力を購読するフック。isActive: true なので常に反応する。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onSelect(McpApprovalChoice.REJECT);
      }
    },
    { isActive: true },
  );

  // 【補足】ラジオボタン形式の選択肢。ジェネリクス RadioSelectItem<McpApprovalChoice> により
  // onSelect に渡る値の型が McpApprovalChoice に限定される（Java のジェネリクスと同様）。
  const options: Array<RadioSelectItem<McpApprovalChoice>> = [
    {
      label: 'Approve this server',
      value: McpApprovalChoice.APPROVE,
      key: 'approve',
    },
    {
      label: 'Approve all pending servers in this workspace',
      value: McpApprovalChoice.APPROVE_ALL,
      key: 'approve_all',
    },
    {
      label: 'Reject (esc)',
      value: McpApprovalChoice.REJECT,
      key: 'reject',
    },
  ];

  // 【補足】描画内容: 警告色の枠の中に「どの設定ファイル由来か」「承認の意味」、対象サーバー名と要約、
  // 後続の保留サーバーがあれば「すべて承認」で信頼されるサーバー一覧、最後に選択肢を表示する。
  return (
    <Box flexDirection="column">
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={theme.status.warning}
        padding={1}
        width="100%"
        marginLeft={1}
      >
        <Box flexDirection="column" marginBottom={1}>
          <Text bold color={theme.text.primary}>
            {`Untrusted MCP server in ${source}`}
          </Text>
          <Text color={theme.text.primary}>
            {`This workspace declares an MCP server. Approving lets Qwen Code start it and run its tools. Approval is bound to this exact configuration — if ${source} changes, you will be asked again.`}
          </Text>
        </Box>

        <Box flexDirection="column" marginBottom={1}>
          <Text color={theme.text.primary}>
            <Text bold>{serverName}</Text>
            {`  ${summary}`}
          </Text>
          {remaining > 0 && (
            <Box flexDirection="column" marginTop={1}>
              <Text color={theme.text.secondary}>
                Approve all will trust these servers:
              </Text>
              {pendingServers.map((server) => (
                <Text key={server.name} color={theme.text.secondary}>
                  {`  ${server.name}  ${server.summary}`}
                </Text>
              ))}
            </Box>
          )}
        </Box>

        <RadioButtonSelect items={options} onSelect={onSelect} isFocused />
      </Box>
    </Box>
  );
};
