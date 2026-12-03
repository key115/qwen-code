/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションブラウザー（../SessionBrowser.tsx）の一覧上部に出す見出し行。
// 左側に「N 件のセッション（表示範囲）」とブランチ絞り込み・検索絞り込みの有無、閉じ方を、
// 右側に現在の並べ替え条件（日付 / メッセージ数 / 名前、昇順・降順）を表示する。
// 文言はすべて i18n キーで引くので、表示言語に応じて切り替わる。
import type React from 'react';
import { Box, Text } from 'ink';
import { Colors } from '../../colors.js';
import type { SessionBrowserState } from '../SessionBrowser.js';
import { useI18nService } from '../../i18n/index.js';

/**
 * Header component showing session count and sort information.
 */
// セッション数と並べ替えの情報を表示する見出し。
export const SessionListHeader = ({
  state,
}: {
  state: SessionBrowserState;
}): React.JSX.Element => {
  const i18n = useI18nService();
  // 【補足】表示範囲の文言を選ぶ（全プロジェクト → 現在のワークツリー → 全ワークツリーの順に判定）。
  const scope = i18n.get(
    state.projectScope === 'all-projects'
      ? 'session.scope.allProjects'
      : state.worktreeScope === 'current'
        ? 'session.scope.currentWorktree'
        : 'session.scope.allWorktrees',
  );
  return (
    <Box flexDirection="row" justifyContent="space-between">
      <Text color={Colors.AccentPurple}>
        {i18n.get('session.header', { count: state.totalSessions, scope })}
        {state.branchScope === 'current'
          ? i18n.get('session.header.currentBranch')
          : ''}
        {state.searchQuery ? i18n.get('session.header.filtered') : ''}
        {i18n.get('session.header.close')}
      </Text>
      <Text color={Colors.Gray}>
        {i18n.get('session.sorted', {
          field: i18n.get(
            state.sortOrder === 'date'
              ? 'session.sort.date'
              : state.sortOrder === 'messages'
                ? 'session.sort.messages'
                : 'session.sort.name',
          ),
          direction: i18n.get(
            state.sortReverse
              ? 'session.sort.direction.asc'
              : 'session.sort.direction.desc',
          ),
        })}
      </Text>
    </Box>
  );
};
