/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 過去のセッション（会話履歴）を一覧から選んで再開・削除・プレビューする
// 「セッションブラウザー」画面（/resume や起動オプション --resume の検索で開く）。
// - 呼び出し元: DialogManager.tsx の <SessionBrowser ...>（開閉は hooks/useSessionBrowser.ts が管理）。
// - 構成: useSessionBrowserState（状態の集約）→ useLoadSessions（一覧の読み込み）→
//   useSessionBrowserInput（キー操作）→ SessionBrowserView（描画）。小部品は ./SessionBrowser/ 配下。
// - 表示範囲は 3 軸で切り替えられる: プロジェクト（現在のリポジトリ / 全プロジェクト）、
//   ワークツリー（現在 / 全 git worktree）、ブランチ（全て / 現在のブランチ）。
// - セッション情報の取得・読み込みは utils/sessionUtils.ts の SessionSelector が行う。
import type React from 'react';
import {
  useState,
  useCallback,
  useMemo,
  useEffect,
  useLayoutEffect,
  useRef,
} from 'react';
import { Box, Text, useApp } from 'ink';
import { theme } from '../semantic-colors.js';
import { Colors } from '../colors.js';
import { figures } from '../utils/figures.js';
import { type ShortcutHint } from '../hooks/useContainerKeyboard.js';
import { Command } from '../key/keyMatchers.js';
import { isSingleLineTextInput } from '../key/textInput.js';
import type { Config } from '@qwen-code/core';
import type {
  SessionInfo,
  SessionScopes,
  SessionSelectionResult,
} from '../../utils/sessionUtils.js';
import {
  formatRelativeTime,
  SessionSelector,
} from '../../utils/sessionUtils.js';
import { BaseTabDialog } from './shared/BaseTabDialog.js';
import {
  useRegisterActionHandlers,
  useRegisterFallbackHandler,
  type ActionHandler,
} from '../contexts/ActionHandlerRegistry.js';
import type { Key } from '../contexts/KeypressContext.js';
// Note: useRegisterHints is NOT used here because useSessionBrowserInput runs
// in the SessionBrowser parent component, OUTSIDE BaseTabDialog's
// HintRegistryProvider. Instead, hints are returned and passed to
// SessionBrowserView as extraHints prop for BTD.
// useSessionBrowserInput が動くのは、BaseTabDialog の HintRegistryProvider の外側にある親の SessionBrowser。
// ここでは useRegisterHints を使わず、ヒントを戻り値として SessionBrowserView に渡し、BaseTabDialog の extraHints として表示する。
import { useKeyMatchers } from '../hooks/useKeyMatchers.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { useI18nService } from '../i18n/index.js';

/**
 * Props for the main SessionBrowser component.
 */
// セッション一覧の本体コンポーネントに渡すプロパティ。
export interface SessionBrowserProps {
  /** Application configuration object */
  // アプリケーションの設定オブジェクト。
  config: Config;
  /** Git branch captured when the browser opens. */
  // セッション一覧を開いた時点の Git ブランチ。
  currentGitBranch?: string;
  /** Optional initial search query when opening the browser */
  // 一覧を開いたときにあらかじめ検索欄へ設定する、任意の検索語。
  initialSearchQuery?: string;
  /** Callback when user selects a session to resume */
  // ユーザーが再開するセッションを選んだときに呼ぶコールバック。
  onResumeSession: (
    session: SessionInfo,
    resolvedSession?: SessionSelectionResult,
  ) => void;
  /** Callback when user deletes a session */
  // ユーザーがセッションを削除したときに呼ぶコールバック。
  onDeleteSession: (session: SessionInfo) => Promise<void>;
  /** Callback when user exits the session browser */
  // ユーザーがセッション一覧を閉じたときに呼ぶコールバック。
  onExit: () => void;
}

/**
 * Centralized state interface for SessionBrowser component.
 * Eliminates prop drilling by providing all state in a single object.
 */
// セッション一覧の状態を1つにまとめるインターフェース。
// 個々の値をプロパティとして何段も渡す必要がなくなる。
export interface SessionBrowserState {
  // Data state
  // セッションデータの状態
  /** Independently deduplicated current/all worktree sessions */
  // 現在のワークツリーの一覧と、全ワークツリーの一覧。
  // 重複はそれぞれの一覧内で取り除く。
  sessionScopes: SessionScopes;
  /** Replace both loaded session scopes */
  // 読み込み済みの両方の範囲のセッションを差し替える。
  setSessionScopes: React.Dispatch<React.SetStateAction<SessionScopes>>;
  /** Currently visible worktree scope */
  // 現在表示するワークツリーの範囲。
  worktreeScope: WorktreeScope;
  /** Toggle current/all worktree scope and reset selection */
  // 表示を現在のワークツリーと全ワークツリーの間で切り替え、選択位置をリセットする。
  toggleWorktreeScope: () => void;
  /** Resumable sessions in the active worktree scope */
  // 選択中のワークツリーの範囲で再開できるセッション。
  sessions: SessionInfo[];
  /** Current repository or all stored transcript projects. */
  // 現在のリポジトリか、履歴を保存したすべてのプロジェクトかを表す。
  projectScope: ProjectScope;
  /** Cached all-project sessions, loaded only after Ctrl+A. */
  // 全プロジェクトのセッションのキャッシュ。
  // Ctrl+A が押されて初めて読み込む。
  allProjectSessions: SessionInfo[] | null;
  /** Update the cached all-project session list. */
  // 全プロジェクトのセッションのキャッシュを更新する。
  setAllProjectSessions: React.Dispatch<
    React.SetStateAction<SessionInfo[] | null>
  >;
  /** Change project scope and reset list selection. */
  // プロジェクトの範囲を変え、一覧の選択位置をリセットする。
  selectProjectScope: (scope: ProjectScope) => void;
  /** Branch used by the current-branch filter. */
  // 現在のブランチで絞り込むときに使うブランチ名。
  currentGitBranch?: string;
  /** Currently visible branch scope. */
  // 現在表示するブランチの範囲。
  branchScope: BranchScope;
  /** Toggle all/current branch scope and reset selection. */
  // すべてのブランチと現在のブランチを切り替え、選択位置をリセットする。
  toggleBranchScope: () => void;
  /** Whether any resumable session exists in the same repository */
  // 同じリポジトリ内に再開可能なセッションがあるかどうか。
  hasAnyResumableSessions: boolean;
  /** Whether the all scope contains a resumable cross-worktree session */
  // 全ワークツリーを表示する範囲に、別のワークツリーで再開できるセッションが含まれるかどうか。
  hasCrossWorktreeSessions: boolean;
  /** Sessions after filtering and sorting */
  // 絞り込みと並べ替えを適用したセッションの一覧。
  filteredAndSortedSessions: SessionInfo[];
  /** Lazy-loaded preview for the selected session. */
  // 選択したセッションのプレビュー。
  // 必要になった時点で読み込む。
  preview: SessionPreviewState | null;
  /** Update or close the selected session preview. */
  // 選択したセッションのプレビューを更新するか閉じる。
  setPreview: React.Dispatch<React.SetStateAction<SessionPreviewState | null>>;

  // UI state
  // 画面の状態
  /** Whether sessions are currently loading */
  // セッションを読み込んでいる最中かどうか。
  loading: boolean;
  /** Error message if loading failed */
  // 読み込みに失敗したときのエラーメッセージ。
  error: string | null;
  /** Index of currently selected session */
  // 現在選択しているセッションの位置。
  activeIndex: number;
  /** Current scroll offset for pagination */
  // ページ表示に使う現在のスクロール位置。
  scrollOffset: number;
  /** Whether secondary session shortcuts are visible in the footer */
  // フッターに補助的なセッション操作のショートカットを表示するかどうか。
  showShortcutHelp: boolean;
  /** Session awaiting explicit deletion confirmation. */
  // 削除してよいという明示的な確認を待っているセッション。
  pendingDeleteSessionId: string | null;
  /** Whether the confirmed session is currently being deleted. */
  // 確認済みのセッションを削除している最中かどうか。
  isDeletingSession: boolean;
  /** Raw deletion failure detail. */
  // 削除に失敗した場合の元のエラー情報。
  deleteError: string | null;

  // Search state
  // 検索の状態
  /** Current search query string */
  // 現在の検索文字列。
  searchQuery: string;
  /** Whether user is in search input mode */
  // ユーザーが検索語を入力するモードにいるかどうか。
  isSearchMode: boolean;
  /** Whether full content has been loaded for search */
  // 検索用にセッションの全文を読み込み済みかどうか。
  hasLoadedFullContent: boolean;

  // Sort state
  // 並べ替えの状態
  /** Current sort criteria */
  // 現在の並べ替え基準。
  sortOrder: 'date' | 'messages' | 'name';
  /** Whether sort order is reversed */
  // 並び順を反転しているかどうか。
  sortReverse: boolean;

  // Computed values
  // 状態から計算する値
  /** Total number of filtered sessions */
  // 絞り込み後のセッションの総数。
  totalSessions: number;
  /** Start index for current page */
  // 現在のページの先頭位置。
  startIndex: number;
  /** End index for current page */
  // 現在のページの末尾位置。
  endIndex: number;
  /** Sessions visible on current page */
  // 現在のページに表示するセッション。
  visibleSessions: SessionInfo[];
  /** Number of sessions that fit in the current terminal height */
  // 現在の端末の高さに収まるセッションの件数。
  sessionsPerPage: number;

  // State setters
  // 状態を更新する関数
  /** Update loading state */
  // 読み込み状態を更新する。
  setLoading: React.Dispatch<React.SetStateAction<boolean>>;
  /** Update error state */
  // エラーの状態を更新する。
  setError: React.Dispatch<React.SetStateAction<string | null>>;
  /** Update active session index */
  // 選択中のセッションの位置を更新する。
  setActiveIndex: React.Dispatch<React.SetStateAction<number>>;
  /** Update scroll offset */
  // スクロール位置を更新する。
  setScrollOffset: React.Dispatch<React.SetStateAction<number>>;
  /** Show or hide secondary session shortcuts in the footer */
  // フッターに補助的なセッション操作のショートカットを表示するか、隠すかを切り替える。
  setShowShortcutHelp: React.Dispatch<React.SetStateAction<boolean>>;
  setPendingDeleteSessionId: React.Dispatch<
    React.SetStateAction<string | null>
  >;
  setIsDeletingSession: React.Dispatch<React.SetStateAction<boolean>>;
  setDeleteError: React.Dispatch<React.SetStateAction<string | null>>;
  /** Update search query */
  // 検索語を更新する。
  setSearchQuery: React.Dispatch<React.SetStateAction<string>>;
  /** Update search mode state */
  // 検索モードの状態を更新する。
  setIsSearchMode: React.Dispatch<React.SetStateAction<boolean>>;
  /** Update sort order */
  // 並べ替え順を更新する。
  setSortOrder: React.Dispatch<
    React.SetStateAction<'date' | 'messages' | 'name'>
  >;
  /** Update sort reverse flag */
  // 並び順を反転するかどうかを更新する。
  setSortReverse: React.Dispatch<React.SetStateAction<boolean>>;
  setHasLoadedFullContent: React.Dispatch<React.SetStateAction<boolean>>;
}

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体は単なる文字列で、
// 列挙した値以外を代入するとコンパイルエラーになる。
export type WorktreeScope = 'current' | 'all';
export type BranchScope = 'all' | 'current';
export type ProjectScope = 'current-repo' | 'all-projects';

// 【補足】プレビュー表示中のセッションと、その本文の読み込み状態（読み込み中 / 結果 / エラー）。
export interface SessionPreviewState {
  session: SessionInfo;
  loading: boolean;
  resolved?: SessionSelectionResult;
  error?: string;
}

// 【補足】一覧のページング用の定数。
// - MAX_SESSIONS_PER_PAGE: 端末が大きくても 1 ページに出す上限件数。
// - SESSION_BROWSER_RESERVED_ROWS: 見出し・ヒント・枠線など一覧以外が使う行数。端末の高さからこれを引いて件数を求める。
// - SESSION_ITEM_ROW_HEIGHT / SEARCH_...: 1 件あたりの行数（タイトル + メタ情報 + 空行。検索中は抜粋行が増えて 4 行）。
// - PREFIX_COLUMN_WIDTH: 選択カーソル（❯）用の左端の列幅。
const MAX_SESSIONS_PER_PAGE = 20;
const SESSION_BROWSER_RESERVED_ROWS = 13;
const SESSION_ITEM_ROW_HEIGHT = 3;
const SEARCH_SESSION_ITEM_ROW_HEIGHT = 4;
const PREFIX_COLUMN_WIDTH = 2;

// 【補足】ファイルサイズを B / KB / MB の表記にする。小数第 1 位が 0 なら省く（例: 2048 → "2 KB"、1536 → "1.5 KB"）。
function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kilobytes = bytes / 1024;
  if (kilobytes < 1024) {
    return `${kilobytes.toFixed(1).replace(/\.0$/, '')} KB`;
  }
  const megabytes = kilobytes / 1024;
  return `${megabytes.toFixed(1).replace(/\.0$/, '')} MB`;
}

// 【補足】ESM では import 文はファイル内のどこに書いても先頭で読み込まれる（巻き上げ / hoisting）ため、
// 定義の途中にある import でも動作は変わらない。
import {
  SearchModeDisplay,
  NoResultsDisplay,
} from './SessionBrowser/SessionBrowserNav.js';
import { SessionListHeader } from './SessionBrowser/SessionListHeader.js';
import { SessionBrowserLoading } from './SessionBrowser/SessionBrowserLoading.js';
import { SessionBrowserError } from './SessionBrowser/SessionBrowserError.js';
import { SessionBrowserEmpty } from './SessionBrowser/SessionBrowserEmpty.js';
import { SessionPreview } from './SessionBrowser/SessionPreview.js';
import {
  sortSessions,
  filterSessions,
  splitTextMatches,
} from './SessionBrowser/utils.js';

/**
 * Match snippet display component for search results.
 */
// 検索結果のうち一致箇所の前後を表示するコンポーネント。
const MatchSnippetDisplay = ({
  session,
  textColor,
}: {
  session: SessionInfo;
  textColor: (color?: string) => string;
}): React.JSX.Element | null => {
  const i18n = useI18nService();
  if (!session.matchSnippets || session.matchSnippets.length === 0) {
    return null;
  }

  // 【補足】表示するのは最初の一致箇所だけ。残りの件数は「+N more」として後ろに付ける。
  // 発言者（あなた / モデル）を色分けしたラベルを先頭に置き、一致部分は赤の太字で強調する。
  const firstMatch = session.matchSnippets[0];
  const rolePrefix =
    firstMatch.role === 'user'
      ? i18n.get('session.role.you')
      : i18n.get('session.role.model');
  const roleColor = textColor(
    firstMatch.role === 'user' ? Colors.AccentGreen : Colors.AccentBlue,
  );

  return (
    <Box
      flexDirection="row"
      flexWrap="nowrap"
      width="100%"
      height={1}
      overflow="hidden"
    >
      <Box
        flexGrow={1}
        flexShrink={1}
        flexBasis={0}
        minWidth={0}
        height={1}
        overflow="hidden"
      >
        <Text wrap="truncate-end">
          <Text color={roleColor} bold>
            {rolePrefix}{' '}
          </Text>
          {firstMatch.before}
          <Text color={textColor(Colors.AccentRed)} bold>
            {firstMatch.match}
          </Text>
          {firstMatch.after}
          {session.matchCount && session.matchCount > 1 && (
            <Text color={textColor(Colors.Gray)} bold={false}>
              {i18n.get('session.matches.more', {
                count: session.matchCount - 1,
              })}
            </Text>
          )}
        </Text>
      </Box>
    </Box>
  );
};

/**
 * Individual session row component.
 */
// セッション1件を一覧の1行に表示するコンポーネント。
const SessionItem = ({
  session,
  state,
  formatRelativeTime,
}: {
  session: SessionInfo;
  state: SessionBrowserState;
  formatRelativeTime: (dateString: string, style: 'short' | 'long') => string;
}): React.JSX.Element => {
  const i18n = useI18nService();
  // 【補足】ページ内の位置にページ先頭位置（startIndex）を足して、全体での位置に変換し、選択中かを判定する。
  // 現在使用中のセッション（isCurrentSession）は再開できないので灰色で無効表示にする。
  const originalIndex =
    state.startIndex + state.visibleSessions.indexOf(session);
  const isActive = originalIndex === state.activeIndex;
  const isDisabled = session.isCurrentSession;
  const textColor = (c: string = Colors.Foreground) => {
    if (isDisabled) {
      return Colors.Gray;
    }
    return isActive ? theme.ui.focus : c;
  };

  const prefix = isActive ? `${figures.pointer} ` : '  ';
  let titleSuffix = '';

  // Add "(current)" label for the current session
  // 現在のセッションには「(current)」を付ける。
  if (session.isCurrentSession) {
    titleSuffix = ` ${i18n.get('session.current')}`;
  }

  // Mark loop sessions (CC behavior: isLoopSession)
  // CC の isLoopSession と同様に、ループ実行のセッションに目印を付ける。
  if (session.isLoopSession || session.firstUserMessage?.startsWith('/loop')) {
    titleSuffix += ` ${i18n.get('session.loop')}`;
  }

  // 【補足】2 行目のメタ情報: 相対時刻（例: "3h ago"）・ブランチ・サイズ。
  // ファイルサイズが分かればそれを、分からなければメッセージ件数を「サイズ」の代わりに表示する。
  const age = formatRelativeTime(session.lastUpdated, 'short');
  const size =
    session.fileSize === undefined
      ? i18n.get(
          session.messageCount === 1
            ? 'session.messageCount.one'
            : 'session.messageCount.other',
          { count: session.messageCount },
        )
      : formatFileSize(session.fileSize);
  const metadata = [age, session.gitBranch, size].filter(
    (value): value is string => Boolean(value),
  );

  // Show match snippets if searching and matches exist.
  // Keep the session title visible so body hits don't hide which session matched.
  // 検索中で一致箇所がある場合は前後の抜粋を表示する。
  // 本文に一致した場合も、どのセッションの結果か分かるようタイトルを残す。
  const hasMatchSnippet =
    state.searchQuery &&
    session.matchSnippets &&
    session.matchSnippets.length > 0;

  return (
    <Box flexDirection="column" width="100%" overflow="hidden">
      <Box
        flexDirection="column"
        width="100%"
        overflow="hidden"
        backgroundColor={isActive ? theme.background.focus : undefined}
      >
        <Box
          flexDirection="row"
          flexWrap="nowrap"
          width="100%"
          height={1}
          overflow="hidden"
        >
          <Box width={PREFIX_COLUMN_WIDTH} flexShrink={0}>
            <Text color={textColor()} dimColor={isDisabled}>
              {prefix}
            </Text>
          </Box>
          <Box
            flexGrow={1}
            flexShrink={1}
            flexBasis={0}
            minWidth={0}
            height={1}
            overflow="hidden"
          >
            <Text
              color={textColor(Colors.Comment)}
              dimColor={isDisabled}
              wrap="truncate-end"
            >
              {session.displayName.length === 0 ? (
                <Text color={textColor(Colors.Gray)} dimColor>
                  {i18n.get('session.noMessages')}
                </Text>
              ) : (
                splitTextMatches(session.displayName, state.searchQuery).map(
                  (segment, index) => (
                    <Text
                      key={`${session.displayName}-${index}-${segment.text}`}
                      color={
                        segment.isMatch
                          ? textColor(Colors.AccentRed)
                          : textColor(Colors.Comment)
                      }
                      bold={segment.isMatch}
                    >
                      {segment.text}
                    </Text>
                  ),
                )
              )}
              {titleSuffix && (
                <Text color={textColor(Colors.Gray)} dimColor bold={false}>
                  {titleSuffix}
                </Text>
              )}
            </Text>
          </Box>
        </Box>

        <Box
          flexDirection="row"
          flexWrap="nowrap"
          width="100%"
          height={1}
          overflow="hidden"
        >
          <Box width={PREFIX_COLUMN_WIDTH} flexShrink={0}>
            <Text color={textColor(Colors.Gray)} dimColor={isDisabled}>
              {' '.repeat(PREFIX_COLUMN_WIDTH)}
            </Text>
          </Box>
          <Text
            color={textColor(Colors.Gray)}
            dimColor={isDisabled}
            wrap="truncate-end"
          >
            {metadata.join(' · ')}
          </Text>
        </Box>

        {hasMatchSnippet && (
          <Box
            flexDirection="row"
            flexWrap="nowrap"
            width="100%"
            height={1}
            overflow="hidden"
          >
            <Box width={PREFIX_COLUMN_WIDTH} flexShrink={0}>
              <Text color={textColor(Colors.Gray)} dimColor={isDisabled}>
                {' '.repeat(PREFIX_COLUMN_WIDTH)}
              </Text>
            </Box>
            <MatchSnippetDisplay session={session} textColor={textColor} />
          </Box>
        )}
      </Box>

      <Text> </Text>
    </Box>
  );
};

/**
 * Session list container component.
 */
// セッション一覧をまとめるコンポーネント。
const SessionList = ({
  state,
  formatRelativeTime,
}: {
  state: SessionBrowserState;
  formatRelativeTime: (dateString: string, style: 'short' | 'long') => string;
}): React.JSX.Element => {
  const i18n = useI18nService();
  // 【補足】全ワークツリー・全プロジェクトを表示しているときは、別の場所のセッションが混ざるため、
  // 選択中セッションのパス（表示用パス → 履歴のプロジェクトルート → 元のワークツリーの順に採用）を一覧の上に出す。
  // wrap="truncate-start" で長いパスは先頭側を省略し、末尾（ディレクトリ名）が見えるようにする。
  const selectedSession =
    state.filteredAndSortedSessions[state.activeIndex] ?? null;
  const selectedPath =
    selectedSession?.displayProjectPath ??
    selectedSession?.transcriptProjectRoot ??
    selectedSession?.sourceWorktreePath;

  return (
    <Box flexDirection="column">
      {(state.projectScope === 'all-projects' ||
        state.worktreeScope === 'all') &&
        selectedPath && (
          <Box flexDirection="row" width="100%">
            <Box flexShrink={0}>
              <Text color={Colors.AccentPurple}>
                {i18n.get('session.path')}{' '}
              </Text>
            </Box>
            <Box flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
              <Text color={Colors.Foreground} wrap="truncate-start">
                {selectedPath}
              </Text>
            </Box>
          </Box>
        )}

      {state.scrollOffset > 0 && <Text color={Colors.Gray}>▲</Text>}

      <Text> </Text>

      {state.visibleSessions.map((session) => (
        <SessionItem
          key={session.id}
          session={session}
          state={state}
          formatRelativeTime={formatRelativeTime}
        />
      ))}

      <Text color={Colors.Gray}>
        {state.endIndex < state.totalSessions ? (
          <>▼</>
        ) : (
          <Text dimColor>▼</Text>
        )}
      </Text>
    </Box>
  );
};

/**
 * Hook to manage all SessionBrowser state.
 */
// セッション一覧が使うすべての状態を管理するフック。
export const useSessionBrowserState = (
  initialSessions: SessionInfo[] = [],
  initialLoading = true,
  initialError: string | null = null,
  initialSearchQuery = '',
  initialAllSessions: SessionInfo[] = initialSessions,
  currentGitBranch?: string,
  initialAllProjectSessions: SessionInfo[] | null = null,
): SessionBrowserState => {
  // 【補足】React の useState は「[現在値, 更新関数]」のペアを返す。ここで画面の全状態を宣言し、
  // 最後に 1 つの SessionBrowserState オブジェクトにまとめて返す（子コンポーネントへはこの state だけを渡す）。
  // 引数の initial* は主にテストで初期状態を与えるためのもの。
  const [sessionScopes, setSessionScopes] = useState<SessionScopes>({
    current: initialSessions,
    all: initialAllSessions,
  });
  const [worktreeScope, setWorktreeScope] = useState<WorktreeScope>('current');
  const [projectScope, setProjectScope] =
    useState<ProjectScope>('current-repo');
  const [allProjectSessions, setAllProjectSessions] = useState<
    SessionInfo[] | null
  >(initialAllProjectSessions);
  // 【補足】ブランチは開いた時点の値で固定する（更新関数を受け取らない）。開いている間にブランチが変わっても絞り込み条件はぶれない。
  const [branchFilter] = useState(currentGitBranch);
  const [branchScope, setBranchScope] = useState<BranchScope>('all');
  const [loading, setLoading] = useState(initialLoading);
  const [error, setError] = useState<string | null>(initialError);
  const [activeIndex, setActiveIndex] = useState(0);
  const [scrollOffset, setScrollOffset] = useState(0);
  const [sortOrder, setSortOrder] = useState<'date' | 'messages' | 'name'>(
    'date',
  );
  const [sortReverse, setSortReverse] = useState(false);
  const [searchQuery, setSearchQuery] = useState(initialSearchQuery);
  const [isSearchMode, setIsSearchMode] = useState(false);
  const [showShortcutHelp, setShowShortcutHelp] = useState(false);
  const [pendingDeleteSessionId, setPendingDeleteSessionId] = useState<
    string | null
  >(null);
  const [isDeletingSession, setIsDeletingSession] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [hasLoadedFullContent, setHasLoadedFullContent] = useState(false);
  const [preview, setPreview] = useState<SessionPreviewState | null>(null);
  const { rows: terminalRows } = useTerminalSize();

  // 【補足】一覧には「再開可能な」セッションだけを出すため、いま使用中のセッションを除外する。
  // その後、プロジェクト範囲・ワークツリー範囲に応じて表示元の一覧（sessions）を選ぶ。
  const resumableSessionScopes = useMemo<SessionScopes>(
    () => ({
      current: sessionScopes.current.filter(
        (session) => !session.isCurrentSession,
      ),
      all: sessionScopes.all.filter((session) => !session.isCurrentSession),
    }),
    [sessionScopes],
  );
  const resumableAllProjectSessions = useMemo(
    () =>
      (allProjectSessions ?? []).filter((session) => !session.isCurrentSession),
    [allProjectSessions],
  );
  const sessions =
    projectScope === 'all-projects'
      ? resumableAllProjectSessions
      : resumableSessionScopes[worktreeScope];
  const hasAnyResumableSessions =
    resumableSessionScopes.all.length > 0 ||
    resumableAllProjectSessions.length > 0;
  const hasCrossWorktreeSessions = resumableSessionScopes.all.some(
    (session) => session.sourceWorktreePath,
  );

  // 【補足】範囲切り替え系の関数。切り替えると一覧の中身が変わるので、選択位置とスクロールを先頭に戻す。
  // 別ワークツリーのセッションが無い場合や、ブランチが不明な場合は切り替えても意味がないので何もしない。
  const toggleWorktreeScope = useCallback(() => {
    if (!hasCrossWorktreeSessions) return;
    setWorktreeScope((scope) => (scope === 'current' ? 'all' : 'current'));
    setActiveIndex(0);
    setScrollOffset(0);
  }, [hasCrossWorktreeSessions]);

  const selectProjectScope = useCallback((scope: ProjectScope) => {
    setProjectScope(scope);
    setActiveIndex(0);
    setScrollOffset(0);
  }, []);

  const toggleBranchScope = useCallback(() => {
    if (!branchFilter) return;
    setBranchScope((scope) => (scope === 'all' ? 'current' : 'all'));
    setActiveIndex(0);
    setScrollOffset(0);
  }, [branchFilter]);

  // 【補足】表示用の一覧を作るパイプライン: (1) ブランチで絞る → (2) 検索語で絞る → (3) 並べ替える。
  // 依存する値が変わったときだけ再計算する（useMemo）。
  const filteredAndSortedSessions = useMemo(() => {
    const branchFilteredSessions =
      branchScope === 'current' && branchFilter
        ? sessions.filter((session) => session.gitBranch === branchFilter)
        : sessions;
    const filtered = filterSessions(branchFilteredSessions, searchQuery);
    return sortSessions(filtered, sortOrder, sortReverse);
  }, [
    sessions,
    branchScope,
    branchFilter,
    searchQuery,
    sortOrder,
    sortReverse,
  ]);

  // Reset full content flag when search is cleared
  // 検索語を消去したら、全文読み込み済みのフラグを戻す。
  useEffect(() => {
    if (!searchQuery) {
      setHasLoadedFullContent(false);
    }
  }, [searchQuery]);

  // 【補足】端末の高さから 1 ページに入る件数を計算する（最低 1 件、最大 MAX_SESSIONS_PER_PAGE 件）。
  // 例: 端末 40 行、通常表示（1 件 3 行）なら floor((40 - 13) / 3) = 9 件。
  const totalSessions = filteredAndSortedSessions.length;
  const sessionItemRowHeight = searchQuery
    ? SEARCH_SESSION_ITEM_ROW_HEIGHT
    : SESSION_ITEM_ROW_HEIGHT;
  const sessionsPerPage = Math.max(
    1,
    Math.min(
      MAX_SESSIONS_PER_PAGE,
      Math.floor(
        (terminalRows - SESSION_BROWSER_RESERVED_ROWS) / sessionItemRowHeight,
      ),
    ),
  );

  // 【補足】絞り込みで件数が減ったとき、選択位置が範囲外にならないよう末尾に寄せる。
  useEffect(() => {
    setActiveIndex((currentIndex) =>
      Math.max(0, Math.min(currentIndex, totalSessions - 1)),
    );
  }, [totalSessions]);

  // 【補足】選択位置が常に画面内に見えるようスクロール位置を調整する。
  // 選択がページより上なら選択位置を先頭に、下にはみ出したら選択位置が最下行になるようずらす。
  // maxOffset で、末尾付近で空行ばかりのページにならないよう上限も設ける。
  useEffect(() => {
    setScrollOffset((currentOffset) => {
      const maxOffset = Math.max(0, totalSessions - sessionsPerPage);
      let nextOffset = Math.min(currentOffset, maxOffset);

      if (activeIndex < nextOffset) {
        nextOffset = activeIndex;
      } else if (activeIndex >= nextOffset + sessionsPerPage) {
        nextOffset = activeIndex - sessionsPerPage + 1;
      }

      return Math.max(0, nextOffset);
    });
  }, [activeIndex, sessionsPerPage, totalSessions]);

  const startIndex = scrollOffset;
  const endIndex = Math.min(scrollOffset + sessionsPerPage, totalSessions);
  const visibleSessions = filteredAndSortedSessions.slice(startIndex, endIndex);

  const state: SessionBrowserState = {
    sessionScopes,
    setSessionScopes,
    worktreeScope,
    toggleWorktreeScope,
    sessions,
    projectScope,
    allProjectSessions,
    setAllProjectSessions,
    selectProjectScope,
    currentGitBranch: branchFilter,
    branchScope,
    toggleBranchScope,
    hasAnyResumableSessions,
    hasCrossWorktreeSessions,
    loading,
    setLoading,
    error,
    setError,
    activeIndex,
    setActiveIndex,
    scrollOffset,
    setScrollOffset,
    showShortcutHelp,
    setShowShortcutHelp,
    pendingDeleteSessionId,
    setPendingDeleteSessionId,
    isDeletingSession,
    setIsDeletingSession,
    deleteError,
    setDeleteError,
    searchQuery,
    setSearchQuery,
    isSearchMode,
    setIsSearchMode,
    hasLoadedFullContent,
    setHasLoadedFullContent,
    sortOrder,
    setSortOrder,
    sortReverse,
    setSortReverse,
    filteredAndSortedSessions,
    preview,
    setPreview,
    totalSessions,
    startIndex,
    endIndex,
    visibleSessions,
    sessionsPerPage,
  };

  return state;
};

/**
 * Hook to load sessions on mount.
 */
// 画面を初めて表示したときにセッションを読み込むフック。
const useLoadSessions = (
  config: Config,
  state: SessionBrowserState,
): {
  reloadVisibleSessions: () => Promise<void>;
  toggleProjectScope: () => Promise<void>;
} => {
  const {
    setSessionScopes,
    projectScope,
    allProjectSessions,
    setAllProjectSessions,
    selectProjectScope,
    setLoading,
    setError,
    searchQuery,
    sortOrder,
    hasLoadedFullContent,
    setHasLoadedFullContent,
  } = state;

  // 【補足】読み込み関数は 2 種類:
  // - loadSessionScopes: 現在のリポジトリのセッション（現在ワークツリー分と全ワークツリー分）を読み込む。
  // - loadAllProjectSessions: 保存されている全プロジェクトのセッションを読み込む（Ctrl+A で初めて必要になる）。
  // includeFullContent=true のときは検索・メッセージ数ソートのために本文まで読む（重いので必要時のみ）。
  const loadSessionScopes = useCallback(
    async (includeFullContent: boolean) => {
      const sessionSelector = new SessionSelector(config);
      const scopes = await sessionSelector.listSessionScopes({
        includeFullContent,
      });
      setSessionScopes(scopes);
    },
    [config, setSessionScopes],
  );

  const loadAllProjectSessions = useCallback(
    async (includeFullContent: boolean) => {
      const sessions = await new SessionSelector(config).listAllProjectSessions(
        { includeFullContent },
      );
      setAllProjectSessions(sessions);
    },
    [config, setAllProjectSessions],
  );

  const loadVisibleSessions = useCallback(
    async (includeFullContent: boolean) => {
      if (projectScope === 'all-projects') {
        await loadAllProjectSessions(includeFullContent);
      } else {
        await loadSessionScopes(includeFullContent);
      }
    },
    [projectScope, loadAllProjectSessions, loadSessionScopes],
  );

  // 【補足】初回表示時に軽量な一覧（本文なし）を読み込む。成功・失敗にかかわらず最後に loading を解除する。
  // useEffect のコールバック自体は async にできない（戻り値はクリーンアップ関数でなければならない）ため、
  // 内部で async 関数を定義して呼んでいる。
  useEffect(() => {
    const loadSessions = async () => {
      try {
        await loadSessionScopes(false);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    };

    // eslint-disable-next-line @typescript-eslint/no-floating-promises
    loadSessions();
  }, [loadSessionScopes, setLoading, setError]);

  // 【補足】遅延読み込み（lazy loading）: 検索語が入力された、またはメッセージ数で並べ替えた時点で初めて
  // 本文を含む完全な情報を読み直す。一度読めば hasLoadedFullContent=true になり再読み込みしない
  // （検索語を消すと useSessionBrowserState 側でフラグが戻る）。起動を速く保つための工夫。
  useEffect(() => {
    const loadFullContent = async () => {
      const needsFullSessionDetails =
        searchQuery.trim().length > 0 || sortOrder === 'messages';
      if (needsFullSessionDetails && !hasLoadedFullContent) {
        try {
          await loadVisibleSessions(true);
          setHasLoadedFullContent(true);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    };

    // eslint-disable-next-line @typescript-eslint/no-floating-promises
    loadFullContent();
  }, [
    searchQuery,
    sortOrder,
    hasLoadedFullContent,
    loadVisibleSessions,
    setHasLoadedFullContent,
    setError,
  ]);

  // 【補足】削除後などに、現在の表示範囲の一覧を同じ詳細度（本文の有無）で読み直す。
  const reloadVisibleSessions = useCallback(async () => {
    try {
      await loadVisibleSessions(hasLoadedFullContent);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [hasLoadedFullContent, loadVisibleSessions, setError]);

  // 【補足】「現在のリポジトリ ⇔ 全プロジェクト」の切り替え。
  // - 全プロジェクト → 現在のリポジトリ: 範囲を戻すだけ（全文フラグは戻して必要なら再読み込みさせる）。
  // - 現在のリポジトリ → 全プロジェクト: まだキャッシュが無い、または検索中で本文が必要なら読み込んでから切り替える。
  //   読み込み中はローディング表示にし、失敗したらエラー表示にする。
  const toggleProjectScope = useCallback(async () => {
    if (projectScope === 'all-projects') {
      selectProjectScope('current-repo');
      setHasLoadedFullContent(false);
      return;
    }

    const includeFullContent = searchQuery.trim().length > 0;
    setLoading(true);
    setError(null);
    try {
      if (allProjectSessions === null || includeFullContent) {
        await loadAllProjectSessions(includeFullContent);
      }
      selectProjectScope('all-projects');
      setHasLoadedFullContent(includeFullContent);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [
    projectScope,
    searchQuery,
    allProjectSessions,
    loadAllProjectSessions,
    selectProjectScope,
    setHasLoadedFullContent,
    setLoading,
    setError,
  ]);

  return { reloadVisibleSessions, toggleProjectScope };
};

/**
 * Hook to handle selection movement.
 */
// 選択位置の移動を扱うフック。
export const useMoveSelection = (state: SessionBrowserState) => {
  const {
    totalSessions,
    activeIndex,
    scrollOffset,
    sessionsPerPage,
    setActiveIndex,
    setScrollOffset,
  } = state;

  // 【補足】delta だけ選択を動かす（負なら上、正なら下）。範囲外にならないよう 0〜末尾に収め、
  // 選択位置が画面外に出たらスクロール位置も合わせる。PageUp/Down は delta=±1 ページ分で呼ばれる。
  return useCallback(
    (delta: number) => {
      const newIndex = Math.max(
        0,
        Math.min(totalSessions - 1, activeIndex + delta),
      );
      setActiveIndex(newIndex);

      // Adjust scroll offset if needed
      // 必要に応じてスクロール位置を調整する。
      if (newIndex < scrollOffset) {
        setScrollOffset(newIndex);
      } else if (newIndex >= scrollOffset + sessionsPerPage) {
        setScrollOffset(newIndex - sessionsPerPage + 1);
      }
    },
    [
      totalSessions,
      activeIndex,
      scrollOffset,
      sessionsPerPage,
      setActiveIndex,
      setScrollOffset,
    ],
  );
};

/**
 * Hook to handle sort order cycling.
 */
// 並べ替えの基準を順に切り替えるフック。
export const useCycleSortOrder = (state: SessionBrowserState) => {
  const { sortOrder, setSortOrder } = state;

  return useCallback(() => {
    const orders: Array<'date' | 'messages' | 'name'> = [
      'date',
      'messages',
      'name',
    ];
    // 【補足】date → messages → name → date … と循環させる（% で末尾から先頭に戻る）。
    const currentIndex = orders.indexOf(sortOrder);
    const nextIndex = (currentIndex + 1) % orders.length;
    setSortOrder(orders[nextIndex]);
  }, [sortOrder, setSortOrder]);
};

/**
 * Hook to handle SessionBrowser input.
 *
 * Registers action handlers and fallback handlers on the Dialog context
 * directly via context routing.
 *
 * Returns the active hints array so the caller can pass it to
 * SessionBrowserView (which forwards it as BTD's `extraHints` prop).
 * We can't use useRegisterHints here because this hook runs OUTSIDE
 * BaseTabDialog's HintRegistryProvider.
 */
// キー入力の振り分けを通じて、Dialog に操作とフォールバックのハンドラーを直接登録する。
// このフックは BaseTabDialog の HintRegistryProvider より外側で動くため、useRegisterHints を呼ばず、表示中のヒントを返す。
// 呼び出し元の SessionBrowserView から BaseTabDialog の extraHints に渡す。
export const useSessionBrowserInput = (
  state: SessionBrowserState,
  moveSelection: (delta: number) => void,
  cycleSortOrder: () => void,
  onResumeSession: (
    session: SessionInfo,
    resolvedSession?: SessionSelectionResult,
  ) => void,
  onDeleteSession: (session: SessionInfo) => Promise<void>,
  reloadVisibleSessions: () => Promise<void>,
  toggleProjectScope: () => Promise<void>,
  resolveSelectedSession: (
    session: SessionInfo,
    signal?: AbortSignal,
  ) => Promise<SessionSelectionResult>,
  onExit: () => void,
): ShortcutHint[] => {
  const keyMatchers = useKeyMatchers();
  const i18n = useI18nService();
  const getUiText = i18n.get;
  // 【補足】削除処理が実行中かどうか。state ではなく ref にしているのは、連打されたときに
  // 再描画を待たず即座に二重実行を防ぐため（state の更新は次の描画まで反映されない）。
  const deleteInFlightRef = useRef(false);
  /** 预览解析代次：关闭/切换/确认后，迟到结果不再接管，并归还其恢复租约。 */
  // （上の中国語コメントの訳）プレビュー読み込みの世代番号。閉じる・切り替える・確定した後に遅れて届いた結果は
  // 採用せず、その結果が確保していた再開用のリース（lease、一時的な占有権）を返却する。
  // 【補足】プレビューの非同期読み込みの競合対策:
  // - previewRequestRef: リクエストごとに増やす番号。完了時に番号が変わっていれば「古い結果」とみなして捨てる。
  // - previewOwnerRef: 現在のプレビューを所有する読み込み。AbortController（中断用のコントローラー）と、
  //   読み込み結果（resolved）を持つ。resolved.resumeAttempt は「このセッションを再開しようとしている」ことを示す
  //   ロックのようなもので、使わないなら finish() で必ず解放しないと、他から同じセッションを再開できなくなる。
  const previewRequestRef = useRef(0);
  const previewOwnerRef = useRef<{
    controller: AbortController;
    resolved?: SessionSelectionResult;
  } | null>(null);
  // 【補足】現在のプレビューを破棄する: 世代番号を進め、読み込み中なら abort() で中断し、
  // 読み込み済みなら resumeAttempt.finish() で再開用のロックを解放する。
  // 下の useEffect(() => cancelPreview, ...) は、コンポーネントのアンマウント時（画面を閉じたとき）に
  // クリーンアップとして cancelPreview を呼ぶための書き方（コールバックが関数を返すとそれが後始末になる）。
  const cancelPreview = useCallback(() => {
    previewRequestRef.current++;
    const owner = previewOwnerRef.current;
    previewOwnerRef.current = null;
    owner?.controller.abort();
    owner?.resolved?.resumeAttempt?.finish();
  }, []);
  useEffect(() => cancelPreview, [cancelPreview]);

  // 【補足】削除確認中に Enter が押されたときの処理。
  // 1. 確認待ちのセッションが無い、または実行中なら何もしない。
  // 2. 対象が見つからない・使用中のセッションなら確認状態を解除して終わる（使用中のセッションは削除させない）。
  // 3. onDeleteSession（実際の削除）→ 成功したら一覧を再読み込みして確認状態を解除、失敗したらエラーを表示。
  // 4. 最後に実行中フラグを戻す。
  const confirmDelete = useCallback(() => {
    if (!state.pendingDeleteSessionId || deleteInFlightRef.current) return;
    const selectedSession = state.filteredAndSortedSessions.find(
      (session) => session.id === state.pendingDeleteSessionId,
    );
    if (!selectedSession || selectedSession.isCurrentSession) {
      state.setPendingDeleteSessionId(null);
      return;
    }

    deleteInFlightRef.current = true;
    state.setIsDeletingSession(true);
    state.setDeleteError(null);
    void onDeleteSession(selectedSession)
      .then(async () => {
        await reloadVisibleSessions();
        state.setPendingDeleteSessionId(null);
      })
      .catch((error) => {
        state.setDeleteError(
          error instanceof Error ? error.message : String(error),
        );
      })
      .finally(() => {
        deleteInFlightRef.current = false;
        state.setIsDeletingSession(false);
      });
  }, [state, onDeleteSession, reloadVisibleSessions]);

  const previewHandlers = useMemo<Record<string, ActionHandler>>(
    () => ({
      'dialog:confirm': () => {
        if (state.preview?.resolved) {
          const { session, resolved } = state.preview;
          previewRequestRef.current++;
          // 确认后由恢复流程持有租约，卸载预览不能再取消它。
          // （上の中国語コメントの訳）確定後はリースの所有権を再開処理に渡すので、プレビューを閉じても取り消してはならない。
          previewOwnerRef.current = null;
          // 预览租约超过恢复时限会自行失效；此时重新解析，不能把已结束的 attempt
          // 当作仍可接管的候选交给恢复流程。
          // （上の中国語コメントの訳）プレビューのリースは再開の制限時間を過ぎると自動で失効する。その場合は解析し直す。
          // 既に終了した attempt を、まだ引き継げる候補として再開処理に渡してはならない。
          // 【補足】つまり失効していれば onResumeSession(session) だけを渡して再開側に読み直させ、
          // 有効なら読み込み済みの resolved も渡して二重読み込みを省く。
          if (resolved.resumeAttempt?.signal.aborted) {
            onResumeSession(session);
          } else {
            onResumeSession(session, resolved);
          }
        }
        return true;
      },
      'dialog:escape': () => {
        cancelPreview();
        state.setPreview(null);
        return true;
      },
    }),
    [state, onResumeSession, cancelPreview],
  );

  // 【補足】第 3 引数は有効フラグ。このダイアログには「プレビュー / 検索 / 一覧移動」の 3 モードがあり、
  // それぞれのハンドラーを同じ 'Dialog' コンテキストに登録しつつ、現在のモードのものだけを有効にしている。
  // !!x は値を真偽値に変換する JS の慣用句。
  useRegisterActionHandlers('Dialog', previewHandlers, !!state.preview);

  // ---- Search mode action handlers ----
  // 検索モードの操作ハンドラー
  const searchHandlers = useMemo<Record<string, ActionHandler>>(
    () => ({
      'dialog:confirm': () => {
        const selectedSession =
          state.filteredAndSortedSessions[state.activeIndex];
        if (selectedSession && !selectedSession.isCurrentSession) {
          onResumeSession(selectedSession);
        }
        return true;
      },
      'dialog:escape': () => {
        state.setIsSearchMode(false);
        state.setSearchQuery('');
        state.setActiveIndex(0);
        state.setScrollOffset(0);
        return true;
      },
      'dialog:navigate:up': () => {
        moveSelection(-1);
        return true;
      },
      'dialog:navigate:down': () => {
        moveSelection(1);
        return true;
      },
      'scroll:pageUp': () => {
        moveSelection(-state.sessionsPerPage);
        return true;
      },
      'scroll:pageDown': () => {
        moveSelection(state.sessionsPerPage);
        return true;
      },
    }),
    [state, moveSelection, onResumeSession],
  );

  useRegisterActionHandlers(
    'Dialog',
    searchHandlers,
    state.isSearchMode && !state.preview,
  );

  // Search mode rawHandlers → fallback
  // 検索モードの生のキー入力はフォールバックで扱う。
  // 【補足】検索モードでの文字入力: Backspace で 1 文字削除、それ以外の 1 行テキスト入力は検索語に追加する。
  // 検索語が変わると結果が変わるので、選択位置とスクロールを先頭に戻す。
  const searchFallback = useCallback(
    (key: Key) => {
      if (key.name === 'backspace') {
        state.setSearchQuery((prev) => prev.slice(0, -1));
        state.setActiveIndex(0);
        state.setScrollOffset(0);
        return true;
      }
      if (isSingleLineTextInput(key)) {
        state.setSearchQuery((prev) => prev + key.sequence);
        state.setActiveIndex(0);
        state.setScrollOffset(0);
        return true;
      }
      return false;
    },
    [state],
  );

  useRegisterFallbackHandler(
    'Dialog',
    searchFallback,
    state.isSearchMode && !state.preview,
  );

  // Search mode hints
  // 検索モードの操作ヒント
  const searchHints = useMemo(
    (): ShortcutHint[] => [
      {
        label: getUiText('session.hint.navigate'),
        order: 10,
        command: Command.DIALOG_NAVIGATION_UP,
      },
      {
        label: getUiText('session.hint.select'),
        order: 20,
        command: Command.RETURN,
      },
      {
        label: getUiText('session.search.cancel'),
        order: 100,
        command: Command.ESCAPE,
      },
    ],
    [getUiText],
  );

  // (searchHints will be returned below — not registered via useRegisterHints
  // because this hook runs outside BTD's HintRegistryProvider)
  // このフックは BaseTabDialog の HintRegistryProvider の外にあるため、searchHints は useRegisterHints で登録せず、下の戻り値で返す。

  // ---- Navigation mode action handlers ----
  // 一覧の移動モードの操作ハンドラー
  const navHandlers = useMemo<Record<string, ActionHandler>>(
    () => ({
      // 【補足】一覧移動モードの Esc: 削除確認中なら確認を取り消す（削除実行中は無視）、そうでなければ画面を閉じる。
      // Enter: 削除確認中なら削除を実行、そうでなければ選択中のセッションを再開する。
      'dialog:escape': () => {
        if (state.pendingDeleteSessionId) {
          if (deleteInFlightRef.current) return true;
          state.setPendingDeleteSessionId(null);
          state.setDeleteError(null);
          return true;
        }
        onExit();
        return true;
      },
      'dialog:confirm': () => {
        if (state.pendingDeleteSessionId) {
          confirmDelete();
          return true;
        }
        const selectedSession =
          state.filteredAndSortedSessions[state.activeIndex];
        if (selectedSession && !selectedSession.isCurrentSession) {
          onResumeSession(selectedSession);
        }
        return true;
      },
      'dialog:navigate:up': () => {
        moveSelection(-1);
        return true;
      },
      'dialog:navigate:down': () => {
        moveSelection(1);
        return true;
      },
      'scroll:pageUp': () => {
        moveSelection(-state.sessionsPerPage);
        return true;
      },
      'scroll:pageDown': () => {
        moveSelection(state.sessionsPerPage);
        return true;
      },
    }),
    [state, moveSelection, onResumeSession, onExit, confirmDelete],
  );

  useRegisterActionHandlers(
    'Dialog',
    navHandlers,
    !state.isSearchMode && !state.preview,
  );

  // Navigation mode rawHandlers → fallback (letter shortcuts)
  // 移動モードの文字キーのショートカットは、未処理のキーを受けるフォールバックで扱う。
  const navFallback = useCallback(
    (key: Key) => {
      if (state.pendingDeleteSessionId || state.isDeletingSession) {
        return true;
      }
      if (keyMatchers[Command.SESSION_TOGGLE_PROJECT_SCOPE](key)) {
        void toggleProjectScope();
        return true;
      }
      if (
        state.currentGitBranch &&
        keyMatchers[Command.SESSION_TOGGLE_BRANCH_SCOPE](key)
      ) {
        state.toggleBranchScope();
        return true;
      }
      if (keyMatchers[Command.SESSION_PREVIEW](key)) {
        const selectedSession =
          state.filteredAndSortedSessions[state.activeIndex];
        if (!selectedSession) return true;

        // 换预览前归还上一次解析结果占用的恢复名额。
        // （上の中国語コメントの訳）プレビューを切り替える前に、前回の解析結果が占有していた再開枠を返却する。
        // 【補足】プレビューの読み込み手順:
        // 1. 新しい AbortController を持つ所有者を登録し、世代番号を進める（request に控える）。
        // 2. まず loading=true でプレビュー画面を表示する。
        // 3. 読み込み完了時、世代番号が変わっていれば（閉じた・切り替えた）結果を捨ててロックを解放する。
        // 4. 最新なら結果（またはエラー）をプレビューに反映する。
        cancelPreview();
        const owner: NonNullable<typeof previewOwnerRef.current> = {
          controller: new AbortController(),
        };
        previewOwnerRef.current = owner;
        const request = ++previewRequestRef.current;
        state.setPreview({ session: selectedSession, loading: true });
        void resolveSelectedSession(selectedSession, owner.controller.signal)
          .then((resolved) => {
            if (previewRequestRef.current !== request) {
              resolved.resumeAttempt?.finish();
              return;
            }
            owner.resolved = resolved;
            state.setPreview({
              session: selectedSession,
              loading: false,
              resolved,
            });
          })
          .catch((error) => {
            if (previewRequestRef.current !== request) return;
            state.setPreview({
              session: selectedSession,
              loading: false,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        return true;
      }
      if (
        state.hasCrossWorktreeSessions &&
        keyMatchers[Command.SESSION_TOGGLE_WORKTREE_SCOPE](key)
      ) {
        state.toggleWorktreeScope();
        return true;
      }
      if (
        state.sessions.length > 0 &&
        keyMatchers[Command.SESSION_TOGGLE_SHORTCUT_HELP](key)
      ) {
        state.setShowShortcutHelp((visible) => !visible);
        return true;
      }
      // 【補足】以下は vim 風のショートカット: g=先頭、G=末尾、s=並べ替え基準の切替、r=昇順/降順の反転、
      // /=検索開始、q=閉じる、x=削除確認、u/d=半ページ上下。
      if (key.sequence === 'g') {
        state.setActiveIndex(0);
        state.setScrollOffset(0);
        return true;
      }
      if (key.sequence === 'G') {
        state.setActiveIndex(Math.max(0, state.totalSessions - 1));
        state.setScrollOffset(
          Math.max(0, state.totalSessions - state.sessionsPerPage),
        );
        return true;
      }
      if (key.sequence === 's') {
        cycleSortOrder();
        return true;
      }
      if (key.sequence === 'r') {
        state.setSortReverse(!state.sortReverse);
        return true;
      }
      if (key.sequence === '/') {
        state.setIsSearchMode(true);
        return true;
      }
      if (key.sequence === 'q' || key.sequence === 'Q') {
        onExit();
        return true;
      }
      if (key.sequence === 'x' || key.sequence === 'X') {
        const selectedSession =
          state.filteredAndSortedSessions[state.activeIndex];
        if (selectedSession && !selectedSession.isCurrentSession) {
          state.setPendingDeleteSessionId(selectedSession.id);
          state.setDeleteError(null);
        }
        return true;
      }
      if (key.sequence === 'u') {
        moveSelection(-Math.round(state.sessionsPerPage / 2));
        return true;
      }
      if (key.sequence === 'd') {
        moveSelection(Math.round(state.sessionsPerPage / 2));
        return true;
      }
      return false;
    },
    [
      state,
      moveSelection,
      cycleSortOrder,
      toggleProjectScope,
      resolveSelectedSession,
      cancelPreview,
      onExit,
      keyMatchers,
    ],
  );

  useRegisterFallbackHandler(
    'Dialog',
    navFallback,
    !state.isSearchMode && !state.preview,
  );

  // Navigation mode hints
  // 一覧の移動モードの操作ヒント
  const navHints = useMemo((): ShortcutHint[] => {
    const hints: ShortcutHint[] =
      state.sessions.length > 0
        ? state.showShortcutHelp
          ? [
              {
                label: getUiText('session.hint.sortReverse'),
                order: 10,
              },
              { label: getUiText('session.hint.delete'), order: 20 },
              {
                label: getUiText('session.hint.firstLast'),
                order: 30,
              },
              {
                label: getUiText('session.hint.halfPage'),
                order: 40,
              },
              {
                label: getUiText('session.hint.hideShortcuts'),
                order: 50,
                command: Command.SESSION_TOGGLE_SHORTCUT_HELP,
              },
            ]
          : [
              {
                label: getUiText('session.hint.navigate'),
                order: 50,
                command: Command.DIALOG_NAVIGATION_UP,
              },
              {
                label: getUiText('session.hint.select'),
                order: 60,
                command: Command.RETURN,
              },
              { label: getUiText('session.hint.search'), order: 70 },
              {
                label: getUiText('session.hint.shortcuts'),
                order: 80,
                command: Command.SESSION_TOGGLE_SHORTCUT_HELP,
              },
            ]
        : [];

    if (!state.showShortcutHelp) {
      hints.push({
        label:
          state.projectScope === 'current-repo'
            ? getUiText('session.hint.allProjects')
            : getUiText('session.hint.currentRepo'),
        order: 10,
        command: Command.SESSION_TOGGLE_PROJECT_SCOPE,
      });
    }

    if (state.hasCrossWorktreeSessions && !state.showShortcutHelp) {
      hints.push({
        label:
          state.worktreeScope === 'current'
            ? getUiText('session.hint.allWorktrees')
            : getUiText('session.hint.currentWorktree'),
        order: 30,
        command: Command.SESSION_TOGGLE_WORKTREE_SCOPE,
      });
    }

    if (state.currentGitBranch && !state.showShortcutHelp) {
      hints.push({
        label:
          state.branchScope === 'all'
            ? getUiText('session.hint.currentBranch')
            : getUiText('session.hint.allBranches'),
        order: 20,
        command: Command.SESSION_TOGGLE_BRANCH_SCOPE,
      });
    }

    if (state.sessions.length > 0 && !state.showShortcutHelp) {
      hints.push({
        label: getUiText('session.hint.preview'),
        order: 40,
        command: Command.SESSION_PREVIEW,
      });
    }

    hints.push({
      label: getUiText('session.hint.close'),
      order: 100,
      command: Command.ESCAPE,
    });

    return hints;
  }, [
    state.hasCrossWorktreeSessions,
    state.projectScope,
    state.currentGitBranch,
    state.branchScope,
    state.sessions.length,
    state.showShortcutHelp,
    state.worktreeScope,
    getUiText,
  ]);

  // (navHints returned below — not registered via useRegisterHints
  // because this hook runs outside BTD's HintRegistryProvider)
  // このフックは BaseTabDialog の HintRegistryProvider の外にあるため、navHints は useRegisterHints で登録せず、下の戻り値で返す。

  // 【補足】プレビュー表示中のヒント。読み込み済みなら Enter で再開できることを示す。
  const previewHints = useMemo((): ShortcutHint[] => {
    const hints: ShortcutHint[] = [];
    if (state.preview?.resolved) {
      hints.push({
        label: getUiText('session.hint.resume'),
        order: 10,
        command: Command.RETURN,
      });
    }
    hints.push({
      label: state.preview?.error
        ? getUiText('session.hint.goBack')
        : getUiText('session.hint.cancel'),
      order: 100,
      command: Command.ESCAPE,
    });
    return hints;
  }, [state.preview, getUiText]);

  // 【補足】現在のモードに応じて返すヒントを選ぶ。優先順位は 削除確認 → プレビュー → 検索 → 一覧移動。
  // 削除実行中はどのキーも受け付けないのでヒントを空にする。
  if (state.pendingDeleteSessionId) {
    if (state.isDeletingSession) return [];
    return [
      {
        label: i18n.get('session.hint.confirmDelete'),
        order: 10,
        command: Command.RETURN,
      },
      {
        label: i18n.get('session.hint.cancelDelete'),
        order: 100,
        command: Command.ESCAPE,
      },
    ];
  }

  return state.preview
    ? previewHints
    : state.isSearchMode
      ? searchHints
      : navHints;
};

// 【補足】描画専用のコンポーネント。state の内容に応じて表示を切り替える:
// プレビュー → 読み込み中 → エラー → 再開できるセッションなし → 通常の一覧（削除確認・検索欄を含む）。
// 状態を持たず props だけで描画するので、テストでは useSessionBrowserState で作った state を渡して検証できる。
export function SessionBrowserView({
  state,
  onExit,
  extraHints,
}: {
  state: SessionBrowserState;
  onExit?: () => void;
  extraHints?: ShortcutHint[];
}): React.JSX.Element {
  const { requestTranscriptReplacement } = useApp();
  const i18n = useI18nService();
  const { locale } = i18n;
  const isPreviewVisible = state.preview !== null;
  const previousPreviewVisibleRef = useRef(isPreviewVisible);

  // 【補足】一覧 ⇔ プレビューの切り替え時だけ、Ink に画面（トランスクリプト）全体の描き直しを依頼する。
  // 表示内容の高さが大きく変わるため、古い描画が残らないようにする目的と考えられる【推測】。
  // useLayoutEffect は描画の確定直前に同期的に実行される useEffect の変種。
  useLayoutEffect(() => {
    if (previousPreviewVisibleRef.current === isPreviewVisible) return;
    previousPreviewVisibleRef.current = isPreviewVisible;
    requestTranscriptReplacement?.();
  }, [isPreviewVisible, requestTranscriptReplacement]);

  if (state.preview) {
    return (
      <BaseTabDialog
        title={i18n.get('session.preview.title')}
        tabs={[]}
        activeKey=""
        onTabChange={() => {}}
        extraHints={extraHints}
      >
        <SessionPreview {...state.preview} />
      </BaseTabDialog>
    );
  }

  if (state.loading) {
    return (
      <BaseTabDialog
        title={i18n.get('session.title')}
        tabs={[]}
        activeKey=""
        onTabChange={() => {}}
        onClose={onExit}
        extraHints={extraHints}
        defaultHintLabels={{ goBack: i18n.get('session.hint.close') }}
      >
        <SessionBrowserLoading />
      </BaseTabDialog>
    );
  }

  if (state.error) {
    return (
      <BaseTabDialog
        title={i18n.get('session.title')}
        tabs={[]}
        activeKey=""
        onTabChange={() => {}}
        onClose={onExit}
        extraHints={extraHints}
        defaultHintLabels={{ goBack: i18n.get('session.hint.close') }}
      >
        <SessionBrowserError state={state} />
      </BaseTabDialog>
    );
  }

  if (!state.hasAnyResumableSessions) {
    return (
      <BaseTabDialog
        title={i18n.get('session.title')}
        tabs={[]}
        activeKey=""
        onTabChange={() => {}}
        onClose={onExit}
        extraHints={extraHints}
        defaultHintLabels={{ goBack: i18n.get('session.hint.close') }}
      >
        <SessionBrowserEmpty />
      </BaseTabDialog>
    );
  }

  return (
    <BaseTabDialog
      title={i18n.get('session.title')}
      tabs={[]}
      activeKey=""
      onTabChange={() => {}}
      extraHints={extraHints}
    >
      <SessionListHeader state={state} />

      {state.pendingDeleteSessionId &&
        (() => {
          const pendingSession = state.filteredAndSortedSessions.find(
            (session) => session.id === state.pendingDeleteSessionId,
          );
          const displayName =
            pendingSession?.displayName ||
            pendingSession?.id ||
            state.pendingDeleteSessionId;
          return (
            <Box flexDirection="column" marginTop={1}>
              <Text color={Colors.AccentRed}>
                {i18n.get('session.delete.confirm', { session: displayName })}
              </Text>
              {state.isDeletingSession && (
                <Text color={Colors.Gray}>
                  {i18n.get('session.delete.deleting')}
                </Text>
              )}
              {state.deleteError && (
                <Text color={Colors.AccentRed}>
                  {i18n.get('session.delete.failed')} {state.deleteError}
                </Text>
              )}
            </Box>
          );
        })()}

      {state.isSearchMode && <SearchModeDisplay state={state} />}

      {state.totalSessions === 0 ? (
        state.searchQuery ? (
          <NoResultsDisplay state={state} />
        ) : (
          <SessionBrowserEmpty
            canShowAllWorktrees={
              state.worktreeScope === 'current' &&
              state.hasCrossWorktreeSessions
            }
          />
        )
      ) : (
        <SessionList
          state={state}
          formatRelativeTime={(timestamp, style) =>
            formatRelativeTime(timestamp, style, locale)
          }
        />
      )}
    </BaseTabDialog>
  );
}

// 【補足】外部に公開する本体。各フックを組み合わせるだけで、描画は SessionBrowserView に任せる。
// DialogManager.tsx から config・現在のブランチ・初期検索語と、再開・削除・終了のコールバックを受け取る。
export function SessionBrowser({
  config,
  currentGitBranch,
  initialSearchQuery,
  onResumeSession,
  onDeleteSession,
  onExit,
}: SessionBrowserProps): React.JSX.Element {
  // Use all our custom hooks
  // セッション一覧用の各フックを呼ぶ。
  const state = useSessionBrowserState(
    [],
    true,
    null,
    initialSearchQuery,
    [],
    currentGitBranch,
  );
  const { reloadVisibleSessions, toggleProjectScope } = useLoadSessions(
    config,
    state,
  );
  const moveSelection = useMoveSelection(state);
  const cycleSortOrder = useCycleSortOrder(state);
  // 【補足】選択したセッションの会話本文を読み込む関数（プレビューで使う）。signal で途中中断できる。
  const resolveSelectedSession = useCallback(
    (session: SessionInfo, signal?: AbortSignal) =>
      new SessionSelector(config).resolveSelectedSession(session, signal),
    [config],
  );
  const hints = useSessionBrowserInput(
    state,
    moveSelection,
    cycleSortOrder,
    onResumeSession,
    onDeleteSession,
    reloadVisibleSessions,
    toggleProjectScope,
    resolveSelectedSession,
    onExit,
  );

  return (
    <SessionBrowserView state={state} onExit={onExit} extraHints={hints} />
  );
}
