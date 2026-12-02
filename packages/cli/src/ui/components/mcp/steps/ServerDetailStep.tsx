/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバー 1 件の詳細画面。状態（接続済み/失敗/要承認/要認証/無効）、
// 出所、起動コマンド、作業ディレクトリ、ツール・プロンプト・リソース数を表示し、その下に
// サーバーの状態に応じた操作メニュー（ツール表示、リソース表示、再接続、承認、有効化/無効化、認証、認証解除）を出す。
// 利用元: mcp/MCPManagementDialog.tsx（SERVER_DETAIL ステップ）と、拡張機能管理画面の
// extensions/views/McpServerActionsView.tsx（同じ部品を再利用）。
// 実際の処理は props で受け取ったコールバックに委ね、この画面自体は表示と選択の振り分けだけを担う。

import { useMemo } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../../semantic-colors.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { RadioButtonSelect } from '../../shared/RadioButtonSelect.js';
import { t } from '../../../../i18n/index.js';
import { MCPServerStatus } from '@qwen-code/qwen-code-core';
import type { ServerDetailStepProps } from '../types.js';
import {
  getStatusColor,
  getStatusIcon,
  formatServerCommand,
} from '../utils.js';

// 标签列宽度
// ラベル列の幅（文字数）。
const LABEL_WIDTH = 15;

// 【補足】操作メニューで選べるアクションの種類（文字列リテラルのユニオン型）。
type ServerAction =
  | 'view-tools'
  | 'view-resources'
  | 'approve'
  | 'reconnect'
  | 'toggle-disable'
  | 'authenticate'
  | 'clear-auth';

export const ServerDetailStep: React.FC<ServerDetailStepProps> = ({
  server,
  onViewTools,
  onViewResources,
  onApprove,
  onReconnect,
  onDisable,
  onAuthenticate,
  onClearAuth,
  onBack,
  isActive = true,
}) => {
  // 受门控（#4615）但未审批的 server 被 discovery 跳过，不会进入连接/认证流程，
  // 审批原因优先展示。
  //
  // 日本語
  // 承認ゲート対象（#4615）で未承認のサーバーはディスカバリーでスキップされ、接続や認証の
  // 処理に進まない。そのため承認待ちの理由を最優先で表示する。
  const awaitingApproval =
    !!server && !server.isDisabled && !!server.approvalState;
  // 未连接且需要认证时，状态以"需要认证"展示，避免误导用户去排查连接问题。
  // requiresAuth 是加载时的快照，状态被实时推到 connected 后不再适用。
  //
  // 日本語
  // 未接続で認証が必要な場合は、状態を「要認証」と表示し、ユーザーが接続の問題を調べに行くよう
  // 誤誘導しないようにする。requiresAuth は読み込み時点のスナップショットなので、状態がリアルタイムに
  // connected へ更新された後は当てはまらない（そのため status も併せて確認している）。
  // 【補足】状態表示の優先順位: 無効 > 承認待ち > 要認証 > 実際の接続状態。前の 3 つはいずれも黄色で表示する。
  const needsAuth =
    !!server &&
    !server.isDisabled &&
    !awaitingApproval &&
    !!server.requiresAuth &&
    server.status !== MCPServerStatus.CONNECTED;
  const statusColor = server
    ? server.isDisabled || awaitingApproval || needsAuth
      ? 'yellow'
      : getStatusColor(server.status)
    : 'gray';

  // 根据服务器状态动态生成可用操作
  // サーバーの状態に応じて、選択可能な操作を動的に生成する。
  const actions = useMemo(() => {
    const result: Array<{
      key: string;
      label: string;
      value: ServerAction;
    }> = [];

    if (!server) {
      return result;
    }

    // 只在服务器未禁用且有工具时显示"查看工具"选项
    // サーバーが無効化されておらず、ツールがある場合にだけ「ツールを表示」を出す。
    // 【補足】`??` は Null 合体演算子。左辺が null/undefined のときだけ右辺（0）を使う。
    if (!server.isDisabled && (server.toolCount ?? 0) > 0) {
      result.push({
        key: 'view-tools',
        label: t('View tools'),
        value: 'view-tools',
      });
    }

    // 只在调用方接入了 onViewResources 回调、且服务器未禁用并有资源时显示
    // "查看资源"。onViewResources 是可选 prop：像扩展管理器（McpServerActionsView）
    // 这类同样复用 ServerDetailStep 的调用方，若未接入资源子视图就不应出现一个
    // 点了没反应的死操作。
    //
    // 日本語
    // 呼び出し側が onViewResources コールバックを渡しており、かつサーバーが無効化されておらず
    // リソースがある場合にだけ「リソースを表示」を出す。onViewResources は省略可能な prop である。
    // 拡張機能マネージャー（McpServerActionsView）のように ServerDetailStep を再利用する呼び出し側が
    // リソースのサブ画面を用意していない場合に、押しても何も起きない死んだ操作を出さないため。
    if (
      onViewResources &&
      !server.isDisabled &&
      (server.resourceCount ?? 0) > 0
    ) {
      result.push({
        key: 'view-resources',
        label: t('View resources'),
        value: 'view-resources',
      });
    }

    // 只在服务器未禁用且已断开连接时显示"重新连接"选项。受门控但未审批的 server
    // 被 discovery 跳过，重连无法推进（仍是 pending/rejected），故隐藏以与状态文案一致。
    //
    // 日本語
    // サーバーが無効化されておらず切断されている場合にだけ「再接続」を出す。承認ゲート対象で
    // 未承認のサーバーはディスカバリーでスキップされ、再接続しても進展しない（pending/rejected のまま）
    // ため、状態の表示文言と矛盾しないよう非表示にする。
    if (
      !server.isDisabled &&
      !awaitingApproval &&
      server.status === 'disconnected'
    ) {
      result.push({
        key: 'reconnect',
        label: t('Reconnect'),
        value: 'reconnect',
      });
    }

    // 受门控但未审批的 server 显示"审批"按钮，让用户可以在 /mcp 中直接审批
    // 而不必等待启动时的弹窗。
    //
    // 日本語
    // 承認ゲート対象で未承認のサーバーには「承認」ボタンを出し、起動時のポップアップ
    // （MCPServerApprovalDialog）を待たずに /mcp から直接承認できるようにする。
    if (awaitingApproval && onApprove) {
      result.push({
        key: 'approve',
        label: t('Approve'),
        value: 'approve',
      });
    }

    // 始终显示启用/禁用选项（扩展提供的服务器走扩展级禁用记录）
    // 有効化／無効化の操作は常に出す（拡張機能が提供するサーバーは拡張機能単位の無効化記録を使う）。
    result.push({
      key: 'toggle-disable',
      label: server.isDisabled ? t('Enable') : t('Disable'),
      value: 'toggle-disable',
    });

    // 已认证的服务器显示"重新认证"，未认证的显示"认证"。审批未通过时认证同样无法推进，隐藏。
    // 認証済みのサーバーには「再認証」、未認証なら「認証」を出す。未承認の場合は認証しても進展しないので非表示にする。
    if (!server.isDisabled && !awaitingApproval) {
      result.push({
        key: 'authenticate',
        label: server.hasOAuthTokens ? t('Re-authenticate') : t('Authenticate'),
        value: 'authenticate',
      });
    }

    // 只在存储有 OAuth 认证信息时显示“清空认证”选项
    // OAuth 認証情報が保存されている場合にだけ「認証情報を消去」を出す。
    if (!server.isDisabled && server.hasOAuthTokens) {
      result.push({
        key: 'clear-auth',
        label: t('Clear Authentication'),
        value: 'clear-auth',
      });
    }

    return result;
  }, [server, onViewResources, onApprove, awaitingApproval]);

  // 【補足】Esc で前の画面に戻る。上下移動と Enter は RadioButtonSelect 側が処理する。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onBack();
      }
    },
    { isActive },
  );

  if (!server) {
    return (
      <Box>
        <Text color={theme.status.error}>{t('No server selected')}</Text>
      </Box>
    );
  }

  // 【補足】errorMessage は型には定義されているが、MCPManagementDialog.tsx の fetchServerData() では
  // 設定されないため、/mcp ダイアログ経由では Error 行は通常表示されない。
  // 【補足】`?.()` はオプショナルな関数呼び出しで、コールバックが undefined なら何もしない。
  // 【補足】JSX 内コメントの訳:
  // - 服务器详情: サーバーの詳細
  // - 操作列表: 操作の一覧。選ばれたアクションを対応するコールバックに振り分ける
  return (
    <Box flexDirection="column" gap={1}>
      {/* 服务器详情 */}
      <Box flexDirection="column">
        <Box>
          <Box width={LABEL_WIDTH}>
            <Text color={theme.text.primary}>{t('Status:')}</Text>
          </Box>
          <Box>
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
          </Box>
        </Box>

        <Box>
          <Box width={LABEL_WIDTH}>
            <Text color={theme.text.primary}>{t('Source:')}</Text>
          </Box>
          <Box>
            <Text color={theme.text.primary}>
              {server.source === 'user'
                ? t('User Settings')
                : server.source === 'project'
                  ? '.mcp.json'
                  : server.source === 'workspace'
                    ? t('Workspace Settings')
                    : server.source === 'system'
                      ? t('System Settings')
                      : t('Extension')}
            </Text>
          </Box>
        </Box>

        <Box>
          <Box width={LABEL_WIDTH}>
            <Text color={theme.text.primary}>{t('Command:')}</Text>
          </Box>
          <Box>
            <Text wrap="truncate">{formatServerCommand(server)}</Text>
          </Box>
        </Box>

        {server.config.cwd && (
          <Box>
            <Box width={LABEL_WIDTH}>
              <Text color={theme.text.primary}>{t('Working Directory:')}</Text>
            </Box>
            <Box>
              <Text wrap="truncate">{server.config.cwd}</Text>
            </Box>
          </Box>
        )}

        {!server.isDisabled && (
          <Box>
            <Box width={LABEL_WIDTH}>
              <Text color={theme.text.primary}>{t('Tools:')}</Text>
            </Box>
            <Box>
              <Text>
                {server.toolCount}{' '}
                {server.toolCount === 1 ? t('tool') : t('tools')}
                {!!server.invalidToolCount && server.invalidToolCount > 0 && (
                  <Text color={theme.status.warning}>
                    {' '}
                    ({server.invalidToolCount}{' '}
                    {server.invalidToolCount === 1
                      ? t('invalid')
                      : t('invalid')}
                    )
                  </Text>
                )}
              </Text>
            </Box>
          </Box>
        )}

        {!server.isDisabled && server.promptCount > 0 && (
          <Box>
            <Box width={LABEL_WIDTH}>
              <Text color={theme.text.primary}>{t('Prompts:')}</Text>
            </Box>
            <Box>
              <Text>{server.promptCount}</Text>
            </Box>
          </Box>
        )}

        {!server.isDisabled && server.resourceCount > 0 && (
          <Box>
            <Box width={LABEL_WIDTH}>
              <Text color={theme.text.primary}>{t('Resources:')}</Text>
            </Box>
            <Box>
              <Text>{server.resourceCount}</Text>
            </Box>
          </Box>
        )}

        {server.errorMessage && (
          <Box>
            <Box width={LABEL_WIDTH}>
              <Text color={theme.status.error}>{t('Error:')}</Text>
            </Box>
            <Box>
              <Text color={theme.status.error} wrap="wrap">
                {server.errorMessage}
              </Text>
            </Box>
          </Box>
        )}
      </Box>

      {/* 操作列表 */}
      <Box>
        <RadioButtonSelect<ServerAction>
          items={actions}
          isFocused={isActive}
          showNumbers={false}
          onSelect={(value: ServerAction) => {
            switch (value) {
              case 'view-tools':
                onViewTools();
                break;
              case 'view-resources':
                onViewResources?.();
                break;
              case 'approve':
                onApprove?.();
                break;
              case 'reconnect':
                onReconnect?.();
                break;
              case 'toggle-disable':
                onDisable?.();
                break;
              case 'authenticate':
                onAuthenticate?.();
                break;
              case 'clear-auth':
                onClearAuth?.();
                break;
              default:
                break;
            }
          }}
        />
      </Box>
    </Box>
  );
};
