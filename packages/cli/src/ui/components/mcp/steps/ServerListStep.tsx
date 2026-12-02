/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/mcp` ダイアログの最初の画面で、設定済み MCP サーバーを出所
// （ユーザー設定 / .mcp.json / ワークスペース / システム / 拡張機能）ごとにグループ化して一覧表示する。
// 各行にサーバー名と状態（接続済み・失敗・無効・承認待ち・要認証）、無効ツール数の警告を表示し、
// 上下キーで選択、Enter で詳細画面（ServerDetailStep）に進む。Esc でのダイアログ終了は親が処理する。
// 親: mcp/MCPManagementDialog.tsx（SERVER_LIST ステップ）。グループ化は utils.ts の groupServersBySource()。

import { useState, useMemo } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../../semantic-colors.js';
import { ICON } from '../../../constants.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { keyMatchers, Command } from '../../../keyMatchers.js';
import { t } from '../../../../i18n/index.js';
import { MCPServerStatus } from '@qwen-code/qwen-code-core/tools/mcp-status.js';
import type { ServerListStepProps, MCPServerDisplayInfo } from '../types.js';
import {
  groupServersBySource,
  getStatusIcon,
  getStatusColor,
} from '../utils.js';

export const ServerListStep: React.FC<ServerListStepProps> = ({
  servers,
  onSelect,
}) => {
  // 【補足】selectedIndex はグループ化後に平坦化した並び（flatServers）での位置。
  const [selectedIndex, setSelectedIndex] = useState(0);

  const groupedServers = useMemo(
    () => groupServersBySource(servers),
    [servers],
  );

  // 【補足】サーバー名列の幅を、最長のサーバー名から動的に決める。
  const serverNameWidth = useMemo(() => {
    if (servers.length === 0) return 20;
    const maxLength = Math.max(...servers.map((s) => s.name.length));
    // 最小 20，最大 35，留一些余量
    // 最小 20、最大 35 とし、少し余白を持たせる（+2）。
    return Math.min(Math.max(maxLength + 2, 20), 35);
  }, [servers]);

  // 【補足】グループ順に並べ直した 1 次元のサーバー配列。上下キーでの移動範囲の計算に使う。
  const flatServers = useMemo(() => {
    const result: MCPServerDisplayInfo[] = [];
    for (const group of groupedServers) {
      result.push(...group.servers);
    }
    return result;
  }, [groupedServers]);

  // 【補足】キー操作: 上下で選択移動（端で止まる）、Enter で onSelect(selectedIndex) を呼ぶ。
  // 【注意】selectedIndex はグループ化後（flatServers）の並びでの位置だが、親の
  // MCPManagementDialog.tsx は受け取った値を元の servers 配列（設定の列挙順）のインデックスとして使う
  // （servers[selectedServerIndex]）。出所の異なるサーバーが設定上で交互に並んでいると、並び順が食い違い、
  // 表示とは別のサーバーの詳細が開く可能性がある【推測: 実際に発生するかは設定のマージ順次第】。
  useKeypress(
    (key) => {
      if (keyMatchers[Command.SELECTION_UP](key)) {
        setSelectedIndex((prev) => Math.max(0, prev - 1));
      } else if (keyMatchers[Command.SELECTION_DOWN](key)) {
        setSelectedIndex((prev) => Math.min(flatServers.length - 1, prev + 1));
      } else if (key.name === 'return') {
        onSelect(selectedIndex);
      }
    },
    { isActive: true },
  );

  if (servers.length === 0) {
    return (
      <Box flexDirection="column">
        <Text color={theme.text.secondary}>
          {t('No MCP servers configured.')}
        </Text>
        <Text color={theme.text.secondary}>
          {t('Add MCP servers to your settings to get started.')}
        </Text>
      </Box>
    );
  }

  // 【補足】平坦化した位置（globalIndex）を「何番目のグループの何番目の項目か」に変換する。
  // 例: グループ A が 2 件、B が 3 件のとき globalIndex=3 → { groupIndex: 1, itemIndex: 1 }。
  // 描画時に各行が選択中かどうかを判定するために使う。
  const getSelectionPosition = (globalIndex: number) => {
    let currentIndex = 0;
    for (const group of groupedServers) {
      if (globalIndex < currentIndex + group.servers.length) {
        return {
          groupIndex: groupedServers.indexOf(group),
          itemIndex: globalIndex - currentIndex,
        };
      }
      currentIndex += group.servers.length;
    }
    return { groupIndex: 0, itemIndex: 0 };
  };

  const currentPosition = getSelectionPosition(selectedIndex);

  // 【補足】JSX 内コメントの訳:
  // - 分组服务器列表: グループ化したサーバー一覧
  // - 提示信息…: ヒント表示。「本当に接続に失敗した」サーバーがある場合だけ出す。承認ゲートで
  //   スキップされた（承認待ちの）サーバーはエラーではないので、ログ確認は促さない。
  return (
    <Box flexDirection="column">
      {/* 分组服务器列表 */}
      {groupedServers.map((group, groupIndex) => (
        <Box
          key={group.source}
          flexDirection="column"
          marginBottom={groupIndex === groupedServers.length - 1 ? 0 : 1}
        >
          <Text bold color={theme.text.primary}>
            {`  ${group.displayName}`}
            {group.servers[0]?.configPath && (
              <Text color={theme.text.secondary}>
                {' '}
                ({group.servers[0].configPath})
              </Text>
            )}
          </Text>
          <Box flexDirection="column">
            {group.servers.map((server, itemIndex) => {
              const isSelected =
                groupIndex === currentPosition.groupIndex &&
                itemIndex === currentPosition.itemIndex;
              // 受门控（#4615）但未审批的 server：discovery 直接跳过，不会进入
              // 连接/认证流程，所以审批原因优先于"需要认证"展示。
              //
              // 日本語
              // 承認ゲート対象（#4615）で未承認のサーバーは、ディスカバリーが直接スキップするため
              // 接続や認証の処理に進まない。そのため承認待ちの理由を「要認証」より優先して表示する。
              const awaitingApproval =
                !server.isDisabled && !!server.approvalState;
              // 未连接且需要认证时，状态以"需要认证"展示（requiresAuth 是
              // 加载时的快照，状态被实时推到 connected 后不再适用）
              //
              // 日本語
              // 未接続で認証が必要な場合は、状態を「要認証」と表示する（requiresAuth は読み込み時点の
              // スナップショットなので、状態がリアルタイムに connected へ更新された後は当てはまらない）。
              // 【補足】判定ロジックは ServerDetailStep.tsx と同じ（無効 > 承認待ち > 要認証 > 接続状態）。
              const needsAuth =
                !server.isDisabled &&
                !awaitingApproval &&
                !!server.requiresAuth &&
                server.status !== MCPServerStatus.CONNECTED;
              const statusColor =
                server.isDisabled || awaitingApproval || needsAuth
                  ? 'yellow'
                  : getStatusColor(server.status);

              // 【補足】JSX 内コメントの訳:
              // - 服务器名称 - 固定宽度: サーバー名。固定幅
              // - 状态图标和文本: 状態アイコンとテキスト
              // - 显示无效工具警告: 無効なツールがあれば警告を表示
              return (
                <Box key={server.name}>
                  <Box minWidth={2}>
                    <Text
                      color={
                        isSelected ? theme.text.accent : theme.text.primary
                      }
                    >
                      {isSelected ? '❯' : ' '}
                    </Text>
                  </Box>
                  {/* 服务器名称 - 固定宽度 */}
                  <Box width={serverNameWidth}>
                    <Text
                      color={
                        isSelected ? theme.text.accent : theme.text.primary
                      }
                      wrap="truncate"
                    >
                      {server.name}
                    </Text>
                  </Box>
                  <Text color={theme.text.secondary}> · </Text>
                  {/* 状态图标和文本 */}
                  <Text
                    color={
                      statusColor === 'green'
                        ? theme.status.success
                        : statusColor === 'yellow'
                          ? theme.status.warning
                          : theme.status.error
                    }
                  >
                    {getStatusIcon(server.status)}{' '}
                    {server.isDisabled
                      ? t('disabled')
                      : awaitingApproval
                        ? server.approvalState === 'rejected'
                          ? t('rejected — edit config to re-approve')
                          : t('needs approval')
                        : needsAuth
                          ? t('needs authentication')
                          : t(server.status)}
                  </Text>
                  {/* 显示无效工具警告 */}
                  {!!server.invalidToolCount && server.invalidToolCount > 0 && (
                    <Text color={theme.status.warning}>
                      {' '}
                      {t('{{count}} invalid tools', {
                        count: String(server.invalidToolCount),
                      })}
                    </Text>
                  )}
                </Box>
              );
            })}
          </Box>
        </Box>
      ))}

      {/* 提示信息：仅针对"真正连接失败"的 server；被门控跳过（awaiting
          approval）不是错误，不提示查日志 */}
      {servers.some(
        (s) => s.status === 'disconnected' && !s.isDisabled && !s.approvalState,
      ) && (
        <Box marginTop={1}>
          <Text color={theme.status.warning}>
            {ICON.REFERENCE} {t('Run qwen --debug to see error logs')}
          </Text>
        </Box>
      )}
    </Box>
  );
};
