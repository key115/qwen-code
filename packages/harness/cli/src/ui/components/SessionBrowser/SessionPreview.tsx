/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションブラウザー（../SessionBrowser.tsx）で選んだセッションの
// プレビュー（タイトル、更新時刻・メッセージ数・ブランチ、会話本文）を表示するコンポーネント。
// - 会話本文の読み込み（resolved）は親の SessionBrowser.tsx が非同期で行い、ここでは
//   読み込み中 / 失敗 / 読み込み済み の 3 状態を切り替えて描画するだけ。
// - 本文の描画は通常の会話履歴と同じ TranscriptHistoryView を再利用する。
import type React from 'react';
import { Box, Text } from 'ink';
import type {
  SessionInfo,
  SessionSelectionResult,
} from '../../../utils/sessionUtils.js';
import { formatRelativeTime } from '../../../utils/sessionUtils.js';
import { Colors } from '../../colors.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { TranscriptHistoryView } from '../TranscriptHistoryView.js';
import { useI18nService } from '../../i18n/index.js';

// 【補足】session: 一覧で選ばれたセッションの要約情報 / loading: 本文を読み込み中か /
// resolved: 読み込んだ会話（メッセージ一覧など） / error: 読み込み失敗時のメッセージ。
export interface SessionPreviewProps {
  session: SessionInfo;
  loading: boolean;
  resolved?: SessionSelectionResult;
  error?: string;
}

export function SessionPreview({
  session,
  loading,
  resolved,
  error,
}: SessionPreviewProps): React.JSX.Element {
  const { columns } = useTerminalSize();
  const i18n = useI18nService();
  const { locale } = i18n;
  // 【補足】メッセージ数は、本文を読み込み済みならその正確な値を優先する。
  // 一覧がメタデータのみ（isMetadataOnly、本文を読まずに作った軽量な情報）の場合は件数が不正確なので表示しない（undefined）。
  // その後、時刻・件数・ブランチのうち値があるものだけを filter で残し「 · 」で連結して 1 行にする。
  // filter の `(value): value is string` は型ガードで、結果の型を (string | undefined)[] から string[] に絞り込む。
  const messageCount =
    resolved?.sessionInfo.messageCount ??
    (session.isMetadataOnly ? undefined : session.messageCount);
  const metadata = [
    formatRelativeTime(session.lastUpdated, 'long', locale),
    messageCount === undefined
      ? undefined
      : i18n.get(
          messageCount === 1
            ? 'session.messageCount.one'
            : 'session.messageCount.other',
          { count: messageCount },
        ),
    session.gitBranch,
  ].filter((value): value is string => Boolean(value));

  // 【補足】conversationKey はプレビュー対象ごとに一意なキー。セッションを切り替えたときに
  // TranscriptHistoryView 内部の描画状態が前のセッションのまま残らないよう区別するためのもの【推測】。
  return (
    <Box flexDirection="column">
      <Text color={Colors.AccentPurple} bold wrap="truncate-end">
        {session.displayName || i18n.get('session.noMessages')}
      </Text>
      <Text color={Colors.Gray}>{metadata.join(' · ')}</Text>

      <Box marginTop={1} flexDirection="column">
        {loading ? (
          <Text color={Colors.Gray}>{i18n.get('session.preview.loading')}</Text>
        ) : error ? (
          <Box flexDirection="column">
            <Text color={Colors.AccentRed}>
              {i18n.get('session.preview.failed')} {error}
            </Text>
            <Text color={Colors.Gray}>
              {i18n.get('session.preview.recovery')}
            </Text>
          </Box>
        ) : resolved ? (
          <TranscriptHistoryView
            conversationKey={`session-preview:${session.sessionPath ?? session.id}`}
            messages={resolved.messages}
            terminalWidth={columns}
            showAll
          />
        ) : null}
      </Box>
    </Box>
  );
}
