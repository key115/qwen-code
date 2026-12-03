/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションブラウザー（過去の会話を選んで再開する画面、../SessionBrowser.tsx）の
// 補助表示部品をまとめたもの。
// - SearchModeDisplay: 検索モード中の入力欄（入力済みの検索語と、キャンセル方法の案内）。
// - NoResultsDisplay: 検索結果 0 件のときのメッセージ。
// どちらも SessionBrowser.tsx から state（SessionBrowserState）を受け取って描画するだけで、状態は持たない。
import type React from 'react';
import { Box, Text } from 'ink';
import { Colors } from '../../colors.js';
import type { SessionBrowserState } from '../SessionBrowser.js';
import { InputFrame } from '../shared/InputFrame.js';
import { useI18nService } from '../../i18n/index.js';

/**
 * Search input display component.
 */
// 検索入力欄を表示するコンポーネント。
export const SearchModeDisplay = ({
  state,
}: {
  state: SessionBrowserState;
}): React.JSX.Element => {
  const i18n = useI18nService();
  return (
    <InputFrame active>
      <Text color={Colors.Gray}>{i18n.get('session.search.label')} </Text>
      <Text color={Colors.AccentPurple}>{state.searchQuery}</Text>
      <Text color={Colors.Gray}> ({i18n.get('session.search.cancel')})</Text>
    </InputFrame>
  );
};

/**
 * No results display component for empty search results.
 */
// 検索結果が0件のときの表示。
export const NoResultsDisplay = ({
  state,
}: {
  state: SessionBrowserState;
}): React.JSX.Element => {
  const i18n = useI18nService();
  // 【補足】「どの範囲を検索したか」をメッセージに含める。優先順位は
  // 全プロジェクト → 現在のワークツリー（git worktree）のみ → 全ワークツリー。三項演算子の入れ子で選んでいる。
  return (
    <Box marginTop={1}>
      <Text color={Colors.Gray} dimColor>
        {i18n.get('session.search.noResults', {
          query: state.searchQuery,
          scope: i18n.get(
            state.projectScope === 'all-projects'
              ? 'session.scope.allProjects'
              : state.worktreeScope === 'current'
                ? 'session.scope.currentWorktreeSearch'
                : 'session.scope.allWorktrees',
          ),
        })}
      </Text>
    </Box>
  );
};
