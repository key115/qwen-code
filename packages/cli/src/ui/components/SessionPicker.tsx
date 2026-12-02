/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import type {
  SessionListItem as SessionData,
  SessionService,
} from '@qwen-code/qwen-code-core';
import { theme } from '../semantic-colors.js';
import { useSessionPicker } from '../hooks/useSessionPicker.js';
import { formatRelativeTime } from '../utils/formatters.js';
import {
  formatMessageCount,
  truncateText,
} from '../utils/sessionPickerUtils.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { t } from '../../i18n/index.js';
import { SessionPreview } from './SessionPreview.js';

// 【補足】このファイルの役割: 過去セッションの一覧を表示し、1 件（または複数件）を選ばせる
// 全画面のピッカー UI。状態管理（読み込み・検索・ブランチ絞り込み・スクロール・キー操作）は
// フック useSessionPicker（../hooks/useSessionPicker.ts）に任せ、このファイルは描画に専念する。
// 主な利用箇所:
//   - packages/cli/src/ui/components/DialogManager.tsx: `/resume`（プレビュー有効）と
//     セッション削除（タイトル「Delete Session」、複数選択有効、現在のセッションは選択不可）
//   - packages/cli/src/ui/components/StandaloneSessionPicker.tsx: `qwen --resume` の起動時ピッカー
// Space でプレビューすると SessionPreview.tsx に画面を切り替える。

// 【補足】sessionService が null の間は「読み込み中」を表示する（Config 初期化前など）。
export interface SessionPickerProps {
  sessionService: SessionService | null;
  onSelect: (sessionId: string) => void;
  onCancel: () => void;
  currentBranch?: string;

  /**
   * Custom title for the picker header. Defaults to "Resume Session".
   * （ピッカーのヘッダーに出すタイトル。既定は "Resume Session"）
   */
  title?: string;

  /**
   * Scroll mode. When true, keep selection centered (fullscreen-style).
   * Defaults to true so dialog + standalone behave identically.
   *
   * 日本語
   * スクロール方式。true なら選択行を中央に保つ（全画面スタイル）。
   * ダイアログ版と単体起動版で同じ挙動になるよう、既定は true。
   */
  centerSelection?: boolean;

  /**
   * Pre-filtered sessions to display instead of loading all sessions.
   * When provided, skips initial load and disables pagination.
   *
   * 日本語
   * 全セッションを読み込む代わりに表示する、絞り込み済みのセッション一覧。
   * 指定された場合は初回読み込みを省略し、ページング（追加読み込み）も無効にする。
   */
  initialSessions?: SessionData[];

  /**
   * Enable Space-to-preview. Off by default — preview's Enter shortcut
   * forwards to `onSelect`, which for resume flows is "resume", but for
   * destructive flows (e.g. delete) would commit the action. Only opt in
   * for non-destructive selection flows.
   *
   * 日本語
   * Space キーでのプレビューを有効にする。既定は無効 — プレビュー画面の Enter は
   * `onSelect` へそのまま渡されるため、再開フローなら「再開」になるが、破壊的なフロー
   * （例: 削除）では操作を確定してしまう。破壊的でない選択フローでだけ有効にすること。
   */
  enablePreview?: boolean;

  /**
   * Enable multi-select mode. Space toggles a checkbox on the cursor item;
   * Enter commits the checked set via {@link onConfirmMulti}. With nothing
   * checked, Enter falls back to single-select via {@link onSelect}.
   *
   * 日本語
   * 複数選択モードを有効にする。Space でカーソル行のチェックボックスを切り替え、
   * Enter でチェック済みの集合を {@link onConfirmMulti} に渡して確定する。
   * 何もチェックされていなければ、Enter は {@link onSelect} による単一選択として動く。
   */
  enableMultiSelect?: boolean;

  /**
   * Receives the list of session IDs the user committed when in
   * multi-select mode. Required when {@link enableMultiSelect} is true.
   *
   * 日本語
   * 複数選択モードでユーザーが確定したセッション ID の一覧を受け取る。
   * {@link enableMultiSelect} が true のときは必須。
   */
  onConfirmMulti?: (sessionIds: string[]) => void;

  /**
   * Session IDs the user is not allowed to check (e.g. the current
   * active session can't be batch-deleted). They render dimmed with a
   * hint and Space is a no-op while the cursor is on them. Enter is also
   * suppressed on disabled rows when multi-select falls back to single-select.
   *
   * Callers that need to forbid selecting a specific session outside this
   * picker behavior should filter `initialSessions` instead.
   *
   * 日本語
   * ユーザーがチェックできないセッション ID（例: 現在アクティブなセッションは一括削除できない）。
   * これらは薄く表示されヒントが付き、カーソルがあっても Space は何もしない。
   * 複数選択が単一選択にフォールバックした場合も、無効な行での Enter は抑止される。
   *
   * このピッカーの挙動とは別に特定セッションの選択自体を禁止したい呼び出し元は、
   * 代わりに `initialSessions` から除外すること。
   * 【補足】`readonly string[]` は変更不可の配列型（Java の Collections.unmodifiableList に近い）。
   */
  disabledIds?: readonly string[];
}

// 【補足】各行の先頭に付ける記号。選択行は「›」、一覧の上下にまだ項目があるときは
// 先頭行・末尾行に「↑」「↓」を表示してスクロール可能であることを示す。
const PREFIX_CHARS = {
  selected: '› ',
  scrollUp: '↑ ',
  scrollDown: '↓ ',
  normal: '  ',
};

interface SessionListItemViewProps {
  session: SessionData;
  isSelected: boolean;
  isFirst: boolean;
  isLast: boolean;
  showScrollUp: boolean;
  showScrollDown: boolean;
  maxPromptWidth: number;
  prefixChars?: {
    selected: string;
    scrollUp: string;
    scrollDown: string;
    normal: string;
  };
  boldSelectedPrefix?: boolean;
  /** When defined, render a leading `[x]`/`[ ]` checkbox. （定義されている場合、先頭に `[x]`/`[ ]` のチェックボックスを描画する） */
  isChecked?: boolean;
  /** Item cannot be checked — render dim and append a hint. （チェックできない項目 — 薄く表示しヒントを付ける） */
  isDisabled?: boolean;
  /** Reason text shown beside disabled rows (e.g. "current"). （無効な行の横に表示する理由テキスト（例: "current"）） */
  disabledHint?: string;
}

// 【補足】一覧の 1 行分（2 行構成: 1 行目 = タイトル/最初のプロンプト、2 行目 = 更新時刻・
// メッセージ数・ブランチ）を描画する。isChecked が undefined か否かで複数選択モードかを判別する。
function SessionListItemView({
  session,
  isSelected,
  isFirst,
  isLast,
  showScrollUp,
  showScrollDown,
  maxPromptWidth,
  prefixChars = PREFIX_CHARS,
  boldSelectedPrefix = true,
  isChecked,
  isDisabled = false,
  disabledHint,
}: SessionListItemViewProps): React.JSX.Element {
  const timeAgo = formatRelativeTime(session.mtime);
  // `messageCount` is now optional on `SessionListItem` because counting
  // requires a full readline pass over the JSONL — far too expensive to do
  // in the listing path. The row simply omits the "N messages" segment
  // when the count isn't available; preview-style consumers that care can
  // call `SessionService.countSessionMessages(sessionId)` lazily.
  // `SessionListItem` の `messageCount` は現在オプショナルになっている。件数を数えるには
  // JSONL 全体を readline で 1 パス読む必要があり、一覧表示の経路では高コストすぎるため。
  // 件数が無いときは行から「N messages」部分を省略するだけ。件数が必要なプレビュー系の
  // 利用側は `SessionService.countSessionMessages(sessionId)` を必要時に遅延呼び出しすればよい。
  const messageText =
    typeof session.messageCount === 'number'
      ? formatMessageCount(session.messageCount)
      : undefined;

  const showUpIndicator = isFirst && showScrollUp;
  const showDownIndicator = isLast && showScrollDown;

  const prefix = isSelected
    ? prefixChars.selected
    : showUpIndicator
      ? prefixChars.scrollUp
      : showDownIndicator
        ? prefixChars.scrollDown
        : prefixChars.normal;

  // 【補足】表示テキストの優先順位: ユーザー/自動で付いたタイトル → 最初のプロンプト →
  // ゴール（goal）の目的 → '(empty prompt)'。`||` は空文字列も「偽」として次へ進む点に注意（`??` との違い）。
  const promptText =
    session.customTitle ||
    session.prompt ||
    session.goalObjective ||
    '(empty prompt)';
  // Reserve space for the checkbox when multi-select is active so the
  // prompt column doesn't shift between modes.
  // 複数選択モードではチェックボックス分の幅を確保し、モード間でプロンプト列の位置がずれないようにする。
  const checkboxWidth = isChecked === undefined ? 0 : 4; // "[x] " （"[x] " の 4 文字分）
  const truncatedPrompt = truncateText(
    promptText,
    Math.max(1, maxPromptWidth - checkboxWidth),
  );
  // Dim auto-generated titles so users can distinguish a model guess from
  // a title they chose themselves with `/rename`. Selected row keeps the
  // accent color — legibility of the focused row wins over source hinting.
  // 自動生成されたタイトルは薄い色で表示し、モデルによる推測なのか、ユーザーが `/rename` で
  // 自分で付けたタイトルなのかを区別できるようにする。選択行はアクセント色のまま —
  // タイトルの出所を示すより、フォーカス行の読みやすさを優先する。
  const isAutoTitle =
    session.titleSource === 'auto' && Boolean(session.customTitle);

  return (
    <Box flexDirection="column" marginBottom={isLast ? 0 : 1}>
      <Box>
        <Text
          color={
            isSelected
              ? theme.text.accent
              : showUpIndicator || showDownIndicator
                ? theme.text.secondary
                : undefined
          }
          bold={isSelected && boldSelectedPrefix}
        >
          {prefix}
        </Text>
        {isChecked !== undefined && (
          <Text
            color={
              isDisabled
                ? theme.text.secondary
                : isChecked
                  ? theme.text.accent
                  : isSelected
                    ? theme.text.accent
                    : theme.text.secondary
            }
            bold={isChecked}
          >
            {isChecked ? '[x] ' : '[ ] '}
          </Text>
        )}
        <Text
          color={
            isDisabled
              ? theme.text.secondary
              : isSelected
                ? theme.text.accent
                : isAutoTitle
                  ? theme.text.secondary
                  : theme.text.primary
          }
          bold={isSelected && !isDisabled}
        >
          {truncatedPrompt}
        </Text>
      </Box>
      <Box paddingLeft={2}>
        <Text color={theme.text.secondary}>
          {timeAgo}
          {messageText !== undefined && ` · ${messageText}`}
          {session.gitBranch && ` · ${session.gitBranch}`}
          {isDisabled && disabledHint ? ` · ${disabledHint}` : ''}
        </Text>
      </Box>
    </Box>
  );
}

export function SessionPicker(props: SessionPickerProps) {
  const {
    sessionService,
    onSelect,
    onCancel,
    currentBranch,
    title,
    centerSelection = true,
    initialSessions,
    enablePreview = false,
    enableMultiSelect = false,
    onConfirmMulti,
    disabledIds,
  } = props;

  const { columns: width, rows: height } = useTerminalSize();

  // Calculate box width (marginX={2})
  // ボックス幅を計算する（左右マージン 2 ずつ）
  const boxWidth = width - 4;
  // Calculate visible items.
  // Reserved space: header (1), search row (1), footer (1), separators (2),
  // borders (2). The search row is rendered as a thin "Press / to search"
  // hint in list mode and a live query in search mode — same height in
  // both, so the visible-item count doesn't shift between modes.
  //
  // 日本語
  // 一度に表示できる項目数を計算する。
  // 予約行: ヘッダー (1)、検索行 (1)、フッター (1)、区切り線 (2)、枠線 (2)。
  // 検索行は一覧モードでは控えめな「Press / to search」ヒント、検索モードでは入力中の
  // クエリとして描画される。どちらも同じ高さなので、モード間で表示項目数は変わらない。
  const reservedLines = 7;
  // Each item takes 2 lines (prompt + metadata) + 1 line margin between items
  // 各項目は 2 行（プロンプト + メタ情報）＋ 項目間のマージン 1 行を使う
  const itemHeight = 3;
  const maxVisibleItems = Math.max(
    1,
    Math.floor((height - reservedLines) / itemHeight),
  );

  // 【補足】状態とキー操作はすべて useSessionPicker フックが管理し、描画に必要な値
  // （filteredSessions / visibleSessions / selectedIndex / scrollOffset / checkedIds など）を返す。
  const picker = useSessionPicker({
    sessionService,
    currentBranch,
    onSelect,
    onCancel,
    maxVisibleItems,
    centerSelection,
    initialSessions,
    isActive: true,
    enablePreview,
    enableMultiSelect,
    onConfirmMulti,
    disabledIds,
  });

  // 【補足】プレビューモード中は一覧の代わりに SessionPreview を全面表示する。
  // プレビューで Enter を押すと onSelect（= 再開）がそのまま呼ばれる。
  if (
    enablePreview &&
    picker.viewMode === 'preview' &&
    picker.previewSessionId &&
    sessionService
  ) {
    const previewed = picker.filteredSessions.find(
      (s) => s.sessionId === picker.previewSessionId,
    );
    return (
      <SessionPreview
        sessionService={sessionService}
        sessionId={picker.previewSessionId}
        sessionTitle={
          previewed?.customTitle ||
          previewed?.prompt ||
          previewed?.goalObjective
        }
        messageCount={previewed?.messageCount}
        mtime={previewed?.mtime}
        gitBranch={previewed?.gitBranch}
        onExit={picker.exitPreview}
        onResume={onSelect}
      />
    );
  }

  // 【補足】以下の JSX 内にある英語コメント（{/* ... */}）の訳:
  // - Header row: ヘッダー行（タイトル・ブランチ絞り込み・検索ヒット件数）
  // - Search row: 検索行 — 次の 3 状態が同じ高さでこの行を共有するため、状態間で表示項目数がずれない:
  //   - 検索中: "Search: <クエリ>▌"（入力中、キャレット表示）
  //   - 一覧 + クエリあり: "Filter: <クエリ>"（読み取り専用でキャレットなし。入力は
  //     終えたがフィルターは維持されている）
  //   - 一覧 + クエリなし: "Press / to search" のヒント
  // - Separator: 区切り線
  // - Session list: セッション一覧（読み込み中 / 0 件 / 表示範囲の項目）
  // - Footer: フッター（操作ヒント）
  return (
    <Box
      flexDirection="column"
      width={boxWidth}
      height={height - 1}
      overflow="hidden"
    >
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={theme.border.default}
        width={boxWidth}
        height={height - 1}
        overflow="hidden"
      >
        {/* Header row */}
        <Box paddingX={1}>
          <Text bold color={theme.text.primary}>
            {title ?? t('Resume Session')}
          </Text>
          {picker.filterByBranch && currentBranch && (
            <Text color={theme.text.secondary}>
              {' '}
              {t('(branch: {{branch}})', { branch: currentBranch })}
            </Text>
          )}
          {picker.searchQuery !== '' && (
            <Text color={theme.text.secondary}>
              {' '}
              {t('({{count}} matches)', {
                count: String(picker.filteredSessions.length),
              })}
            </Text>
          )}
        </Box>

        {/* Search row — three states share this row at constant height so
            the visible-item count doesn't shift between them:
              - search: "Search: <query>▌" (live editing, caret visible)
              - list + non-empty query: "Filter: <query>" (read-only,
                no caret — user has stopped typing but the filter sticks)
              - list + empty query: "Press / to search" hint */}
        <Box paddingX={1}>
          {picker.isSearchActive ? (
            <>
              <Text color={theme.text.secondary}>{t('Search: ')}</Text>
              <Text color={theme.text.primary}>
                {picker.searchQuery}
                <Text color={theme.text.secondary}>▌</Text>
              </Text>
            </>
          ) : picker.searchQuery !== '' ? (
            <>
              <Text color={theme.text.secondary}>{t('Filter: ')}</Text>
              <Text color={theme.text.primary}>{picker.searchQuery}</Text>
            </>
          ) : (
            <Text color={theme.text.secondary}>{t('Press / to search')}</Text>
          )}
        </Box>

        {/* Separator */}
        <Box>
          <Text color={theme.border.default}>{'─'.repeat(boxWidth - 2)}</Text>
        </Box>

        {/* Session list */}
        <Box flexDirection="column" flexGrow={1} paddingX={1} overflow="hidden">
          {!sessionService || picker.isLoading ? (
            <Box paddingY={1} justifyContent="center">
              <Text color={theme.text.secondary}>
                {t('Loading sessions...')}
              </Text>
            </Box>
          ) : picker.filteredSessions.length === 0 ? (
            <Box paddingY={1} justifyContent="center">
              <Text color={theme.text.secondary}>
                {picker.searchQuery !== ''
                  ? t('No sessions match "{{query}}"', {
                      query: picker.searchQuery,
                    })
                  : picker.filterByBranch
                    ? t('No sessions found for branch "{{branch}}"', {
                        branch: currentBranch ?? '',
                      })
                    : t('No sessions found')}
              </Text>
            </Box>
          ) : (
            picker.visibleSessions.map((session, visibleIndex) => {
              const actualIndex = picker.scrollOffset + visibleIndex;
              const isDisabled = picker.disabledIdSet.has(session.sessionId);
              return (
                <SessionListItemView
                  key={session.sessionId}
                  session={session}
                  isSelected={
                    !picker.isSearchActive &&
                    actualIndex === picker.selectedIndex
                  }
                  isFirst={visibleIndex === 0}
                  isLast={visibleIndex === picker.visibleSessions.length - 1}
                  showScrollUp={picker.showScrollUp}
                  showScrollDown={picker.showScrollDown}
                  maxPromptWidth={boxWidth - 6}
                  prefixChars={PREFIX_CHARS}
                  boldSelectedPrefix={false}
                  isChecked={
                    enableMultiSelect
                      ? picker.checkedIds.has(session.sessionId)
                      : undefined
                  }
                  isDisabled={enableMultiSelect && isDisabled}
                  disabledHint={
                    enableMultiSelect && isDisabled
                      ? t('current — cannot delete')
                      : undefined
                  }
                />
              );
            })
          )}
        </Box>

        {/* Separator */}
        <Box>
          <Text color={theme.border.default}>{'─'.repeat(boxWidth - 2)}</Text>
        </Box>

        {/* Footer */}
        <Box paddingX={1}>
          <Box flexDirection="row">
            {picker.isSearchActive ? (
              <Text color={theme.text.secondary}>
                {t('Type to search · Enter to commit · Esc to clear')}
              </Text>
            ) : (
              <>
                {currentBranch && (
                  <Text color={theme.text.secondary}>
                    <Text
                      bold={picker.filterByBranch}
                      color={
                        picker.filterByBranch ? theme.text.accent : undefined
                      }
                    >
                      Ctrl+B
                    </Text>
                    {t(' to toggle branch · ')}
                  </Text>
                )}
                {enablePreview && (
                  <Text color={theme.text.secondary}>
                    {t('Space to preview · ')}
                  </Text>
                )}
                {enableMultiSelect &&
                  (() => {
                    // Count every checked id that's also committable
                    // (not disabled) — regardless of whether the current
                    // filter happens to hide it. This is the exact set
                    // Enter will commit, so the footer can't drift from
                    // it (no more "0 selected" while the user has 3
                    // checks hidden by a search).
                    // チェック済みかつ確定可能（無効でない）な ID をすべて数える —
                    // 現在のフィルターで隠れているかどうかは問わない。これは Enter で確定される
                    // 集合とちょうど一致するので、フッター表示がそれとずれることはない
                    // （検索で 3 件のチェックが隠れているのに「0 selected」と出ることはもうない）。
                    // 【補足】`(() => { ... })()` は即時実行関数（IIFE）。JSX 内で複数文の処理を書くための手法。
                    let committableCheckedCount = 0;
                    for (const id of picker.checkedIds) {
                      if (!picker.disabledIdSet.has(id)) {
                        committableCheckedCount++;
                      }
                    }
                    return (
                      <Text color={theme.text.secondary}>
                        {committableCheckedCount > 0
                          ? t('Space to toggle · {{count}} selected · ', {
                              count: String(committableCheckedCount),
                            })
                          : t('Space to select multiple · ')}
                      </Text>
                    );
                  })()}
                <Text color={theme.text.secondary}>
                  {t('↑↓ to navigate · Type to search · Esc to cancel')}
                </Text>
              </>
            )}
          </Box>
        </Box>
      </Box>
    </Box>
  );
}
