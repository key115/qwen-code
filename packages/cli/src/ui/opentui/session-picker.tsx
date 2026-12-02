/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI port of the ink `SessionPicker`, shared by `/resume` and `/delete`
 * exactly as ink shares one component between them.
 *
 * The renderer-independent halves are ink's own modules — `filterSessions` and
 * `SESSION_PAGE_SIZE` for the list, `formatRelativeTime` / `formatMessageCount`
 * / `truncateText` for the row text, `useSessionSearchInput` for the query
 * buffer — so filtering and search editing cannot drift between backends. Only
 * the layout and the key dispatch are ported here, against `useKeyboard`.
 *
 * Space-to-preview is ink's `SessionPreview`: a separate borderless tree that
 * replaces the list, Enter resumes it and Esc comes back with the cursor, the
 * checks and the query untouched.
 *
 * 日本語
 * ink の `SessionPicker` の OpenTUI 移植版。ink が 1 つのコンポーネントを `/resume` と `/delete` で
 * 共有しているのとまったく同じように、両者で共有される。
 *
 * レンダラーに依存しない部分は ink 自身のモジュールを使う。一覧には `filterSessions` と `SESSION_PAGE_SIZE`、
 * 行のテキストには `formatRelativeTime` / `formatMessageCount` / `truncateText`、検索クエリの
 * バッファには `useSessionSearchInput`。これにより、絞り込みや検索の編集がバックエンド間でずれることはない。
 * ここで移植しているのはレイアウトとキー操作の振り分けだけで、`useKeyboard` を使って実装している。
 *
 * Space でのプレビューは ink の `SessionPreview` に相当する。一覧を置き換える枠線無しの別ツリーで、
 * Enter でそのセッションを再開し、Esc で戻るとカーソル・チェック・クエリはそのまま残っている。
 */

// 【補足】このファイルの役割: 保存済みセッションの一覧ダイアログ（/resume で再開先を選ぶ、/delete で削除対象を
// 複数選択する）。主な呼び出し元: dialogs-misc.tsx（/resume 用と /delete 用の 2 か所で OpenTuiSessionPicker を使う）。
// 機能: ページング読み込み（スクロール末尾で次ページを自動取得）、ブランチ絞り込み（Ctrl+B）、
// インクリメンタル検索（/ または文字入力）、プレビュー（Space、/resume のみ）、複数選択（Space、/delete のみ）。
// useBatchSafeCursor / useBatchSafeState（batch-cursor.ts）は、キー連打時に React の再描画を待たずに
// 最新値を ref で読めるようにする仕組み（session-rewind.tsx の pickIndexRef と同じ問題への対策）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useKeyboard, useTerminalDimensions } from '@opentui/react';
import type {
  ListSessionsResult,
  ResumedSessionData,
  SessionListItem,
  SessionService,
} from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  AGENT_HOST_SESSION_SOURCE_TYPE,
  AGENT_SESSION_SOURCE_TYPE,
} from '../../runtime/agent-session-source.js';
import { t } from '../../i18n/index.js';
import {
  filterSessions,
  formatMessageCount,
  SESSION_PAGE_SIZE,
  truncateText,
  type SessionState,
} from '../utils/sessionPickerUtils.js';
import { formatRelativeTime } from '../utils/formatters.js';
import {
  isPrintableSearchChar,
  useSessionSearchInput,
} from '../hooks/useSessionSearchInput.js';
import { toOriginalKey } from './key-map.js';
import { isPrintableKeyInput } from './input-prompt-key.js';
import { getCachedStringWidth, truncateToWidth } from '../utils/textUtils.js';
import { useBatchSafeCursor, useBatchSafeState } from './batch-cursor.js';
import { dialogAreaWidth } from './dialogs-shared.js';
import { clampDialogHeight } from '../utils/layoutUtils.js';
import { OpenTuiTranscriptView } from './transcript-view.js';
import { resumeEventsFromSession } from './resume-session.js';
import { foldLiveEvent, type LiveHistoryItem } from './live-session-model.js';
import { C } from './theme.js';

// 【補足】props の概要: sessionService=セッション一覧/読み込みの API（null なら読み込み中表示）、
// currentBranch=現在の Git ブランチ（ブランチ絞り込み用）、onSelect=1 件決定時、onCancel=閉じる、
// enableMultiSelect/onConfirmMulti=複数選択モードとその確定時コールバック。
export interface OpenTuiSessionPickerProps {
  sessionService: SessionService | null;
  currentBranch?: string;
  onSelect: (sessionId: string) => void;
  onCancel: () => void;
  /** Header title; ink defaults to "Resume Session". （見出しのタイトル。ink のデフォルトは "Resume Session"） */
  title?: string;
  /** Pre-filtered sessions (`/resume <title>` with several matches). （事前に絞り込まれたセッション一覧。`/resume <タイトル>` で複数一致した場合） */
  initialSessions?: SessionListItem[];
  /**
   * Enable Space-to-preview. Off by default, exactly like ink: the preview's
   * Enter forwards to `onSelect`, which resumes for `/resume` but would
   * commit a destructive flow. Multi-select owns Space, so it also disables
   * the preview and its footer hint.
   *
   * 日本語
   * Space によるプレビューを有効にする。ink と同じくデフォルトは無効。プレビュー中の Enter は `onSelect` に
   * 転送されるが、これは `/resume` なら再開になる一方、（/delete などでは）破壊的な処理を確定させてしまうため。
   * 複数選択モードは Space を使うので、プレビューとそのフッターのヒントも無効になる。
   */
  enablePreview?: boolean;
  enableMultiSelect?: boolean;
  onConfirmMulti?: (sessionIds: string[]) => void;
  /** Rows the user may not check or Enter — the live session, for /delete. （チェックも Enter もできない行。/delete では現在稼働中のセッション） */
  disabledIds?: readonly string[];
  /**
   * The popup region's row budget. The visible window derives from it rather
   * than the raw terminal height, so a row the region's clip takes is a row
   * the window never offers — Enter and the checkboxes only address painted
   * rows.
   *
   * 日本語
   * ポップアップ領域に使える行数。表示窓は端末の生の高さではなくこの値から求めるので、領域の切り取り（clip）で
   * 隠れる行が表示窓に含まれることはない。Enter やチェックボックスが対象にするのは実際に描画された行だけである。
   */
  availableTerminalHeight?: number;
}

/** Header/search/list/footers/separators/borders, in ink's own accounting. （見出し・検索行・一覧・フッター・区切り線・枠線が使う行数。ink と同じ数え方） */
const RESERVED_LINES = 7;
/** Prompt row + metadata row + the margin between items. （1 項目の高さ: プロンプト行 + メタ情報行 + 項目間の余白） */
const ITEM_HEIGHT = 3;

/** The three bodies ink's `SessionPreview` renders before/after its load. （ink の `SessionPreview` が読み込み前後に描く 3 種類の本文: 読み込み中・エラー・準備完了） */
type PreviewLoad =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | {
      status: 'ready';
      items: readonly LiveHistoryItem[];
      messageCount: number;
    };

// 日本語（下の JSDoc の訳）: プレビュー専用の一覧に畳み込む。稼働中のトランスクリプトには一切触れない。
// config を渡さないので、ツールグループは ink のプレビュー（null を渡す）と同じく名前だけの表示に退化する。
// 完全な表示は Enter で再開すれば得られる。
// 【補足】resumeEventsFromSession（resume-session.ts）で得たイベント列を foldLiveEvent で 1 つずつ畳み込み、
// 表示用の LiveHistoryItem 配列を作る（Java の Stream.reduce に相当）。
/** Folded into a list of its own: the live transcript is never touched. No
 * config is passed, so tool groups degrade to name-only exactly as ink's
 * preview does (it passes `null`); Enter resumes for full fidelity. */
function foldPreviewItems(
  data: ResumedSessionData,
): readonly LiveHistoryItem[] {
  let items: readonly LiveHistoryItem[] = [];
  for (const event of resumeEventsFromSession(data)) {
    items = foldLiveEvent(items, event);
  }
  return items;
}

// 日本語（下の JSDoc の訳）: `listSessions` は件数を省くので、ink は読み込んだばかりの会話から
// user/assistant の一意な uuid を数える。
/** `listSessions` omits the count, so ink counts the unique user/assistant
 * uuids of the conversation it just loaded. */
function countPreviewMessages(data: ResumedSessionData): number {
  const seen = new Set<string>();
  for (const message of data.conversation.messages) {
    if (message.type === 'user' || message.type === 'assistant') {
      seen.add(message.uuid);
    }
  }
  return seen.size;
}

export function OpenTuiSessionPicker(props: OpenTuiSessionPickerProps) {
  const {
    sessionService,
    currentBranch,
    onSelect,
    onCancel,
    title,
    initialSessions,
    enablePreview = false,
    enableMultiSelect = false,
    onConfirmMulti,
    disabledIds,
    availableTerminalHeight,
  } = props;

  const { width, height } = useTerminalDimensions();
  // 【補足】以下の幅・高さ計算は、描画されない行をキー操作で決定できてしまう不具合を防ぐためのもの。
  // The popup region is dialogAreaWidth wide (capped at 100 columns) and
  // clips what overruns it, so the box must size from the same cap — the raw
  // terminal width would lose the right border and every row's tail on a
  // terminal wider than 104 columns.
  // ポップアップ領域の幅は dialogAreaWidth（最大 100 桁）で、はみ出した分は切り取られる。
  // そのため box も同じ上限から寸法を決めなければならない。端末の生の幅を使うと、104 桁より広い端末で
  // 右の枠線と各行の末尾が失われる。
  const boxWidth = Math.max(0, dialogAreaWidth(width));
  // The window sizes from the popup region the mount hands over, not the raw
  // terminal height: the region is five rows shorter, so a raw-height window
  // offers rows the clip takes — the last windowed session's title row,
  // painted with the down-scroll marker on it, was Enter-committable without
  // ever being shown.
  // 表示窓は端末の生の高さではなく、マウント側から渡されたポップアップ領域から寸法を決める。
  // 領域は 5 行短いので、生の高さで作った窓は切り取りで隠れる行まで提示してしまう。実際、窓の最後の
  // セッションのタイトル行（下スクロール記号付きで描かれる）が、一度も表示されないまま Enter で決定できていた。
  const listRegionRows = clampDialogHeight(availableTerminalHeight) ?? height;
  // The floor is zero rows, not one: a region shorter than the reserved
  // chrome paints no session row, and a one-row floor kept Enter and Space
  // committing a cursor row nothing painted (the zero-window refusals on
  // those keys below are the other half of the invariant).
  // 下限は 1 行ではなく 0 行。予約された装飾部分より低い領域ではセッション行が 1 行も描かれないのに、
  // 下限 1 行だと、何も描かれていないカーソル行を Enter や Space で確定できてしまっていた
  // （下にあるこれらのキーでの「表示窓 0 件なら拒否」が、この不変条件のもう半分）。
  const maxVisibleItems = Math.max(
    0,
    Math.floor((listRegionRows - RESERVED_LINES) / ITEM_HEIGHT),
  );

  const hasInitialSessions = initialSessions !== undefined;
  const {
    cursor: selectedIndex,
    cursorRef: selectedIndexRef,
    setCursor: setSelectedIndex,
  } = useBatchSafeCursor(0);
  const [sessionState, setSessionState] = useState<SessionState>(() =>
    hasInitialSessions
      ? { sessions: initialSessions, hasMore: false, nextCursor: undefined }
      : { sessions: [], hasMore: true, nextCursor: undefined },
  );
  const [filterByBranch, setFilterByBranch] = useState(false);
  const [isLoading, setIsLoading] = useState(!hasInitialSessions);
  const {
    value: viewModeValue,
    ref: viewModeRef,
    setValue: setViewMode,
  } = useBatchSafeState<'list' | 'search'>('list');
  const {
    value: checkedIds,
    ref: checkedIdsRef,
    setValue: setCheckedIds,
  } = useBatchSafeState<ReadonlySet<string>>(new Set());
  // Space binds either the checkbox or the preview, never both, so the hint
  // can't advertise a binding multi-select already took.
  // Space はチェックボックスかプレビューのどちらか一方にだけ割り当て、両方にはしない。
  // そうすれば、複数選択がすでに使っているキーをヒントで案内してしまうことがない。
  const previewEnabled = enablePreview && !enableMultiSelect;
  const {
    value: previewSessionId,
    ref: previewSessionIdRef,
    setValue: setPreviewSessionId,
  } = useBatchSafeState<string | null>(null);
  const [previewLoad, setPreviewLoad] = useState<PreviewLoad>({
    status: 'loading',
  });

  const disabledIdSet = useMemo(
    () => new Set(disabledIds ?? []),
    [disabledIds],
  );

  const toggleChecked = useCallback(
    (sessionId: string) => {
      if (disabledIdSet.has(sessionId)) return;
      const next = new Set(checkedIdsRef.current);
      if (next.has(sessionId)) {
        next.delete(sessionId);
      } else {
        next.add(sessionId);
      }
      setCheckedIds(next);
    },
    [checkedIdsRef, setCheckedIds, disabledIdSet],
  );

  const exitToList = useCallback(() => setViewMode('list'), [setViewMode]);
  const { searchQuery, setSearchQuery, handleSearchKey } =
    useSessionSearchInput({ onExitToList: exitToList });

  // 【補足】次ページの読み込み中フラグ。state ではなく ref にして、二重読み込みを同期的に防ぐ。
  const isLoadingMoreRef = useRef(false);

  const filteredSessions = useMemo(
    () =>
      filterSessions(
        sessionState.sessions,
        filterByBranch,
        currentBranch,
        searchQuery,
      ),
    [sessionState.sessions, filterByBranch, currentBranch, searchQuery],
  );

  // 【補足】選択項目が表示窓の中央付近に来るようにスクロール位置を計算する（session-rewind-model の
  // rewindScrollWindow と同じ考え方）。useMemo は依存値が変わったときだけ再計算するキャッシュ。
  const scrollOffset = useMemo(() => {
    if (filteredSessions.length <= maxVisibleItems) return 0;
    const halfVisible = Math.floor(maxVisibleItems / 2);
    return Math.min(
      filteredSessions.length - maxVisibleItems,
      Math.max(0, selectedIndex - halfVisible),
    );
  }, [filteredSessions.length, maxVisibleItems, selectedIndex]);

  const visibleSessions = useMemo(
    () => filteredSessions.slice(scrollOffset, scrollOffset + maxVisibleItems),
    [filteredSessions, maxVisibleItems, scrollOffset],
  );
  const showScrollUp = scrollOffset > 0;
  const showScrollDown =
    scrollOffset + maxVisibleItems < filteredSessions.length;

  // 【補足】初回マウント時に最初のページを読み込む（事前絞り込みの一覧が渡されていれば不要）。
  // サブエージェント等が作ったセッション（agent / agent-host 由来）は一覧から除外する。
  // alive フラグはアンマウント後に state を更新しないためのもの。
  useEffect(() => {
    if (!sessionService || hasInitialSessions) return;
    let alive = true;
    void (async () => {
      try {
        const result: ListSessionsResult = await sessionService.listSessions({
          size: SESSION_PAGE_SIZE,
          excludeSourceTypes: [
            AGENT_HOST_SESSION_SOURCE_TYPE,
            AGENT_SESSION_SOURCE_TYPE,
          ],
        });
        if (!alive) return;
        setSessionState({
          sessions: result.items,
          hasMore: result.hasMore,
          nextCursor: result.nextCursor,
        });
      } finally {
        if (alive) setIsLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [sessionService, hasInitialSessions]);

  // 【補足】次ページ（nextCursor 以降）を読み込んで一覧の末尾に連結する（カーソルベースのページング）。
  const loadMoreSessions = useCallback(async () => {
    if (!sessionService || !sessionState.hasMore || isLoadingMoreRef.current) {
      return;
    }
    isLoadingMoreRef.current = true;
    try {
      const result: ListSessionsResult = await sessionService.listSessions({
        size: SESSION_PAGE_SIZE,
        cursor: sessionState.nextCursor,
        excludeSourceTypes: [
          AGENT_HOST_SESSION_SOURCE_TYPE,
          AGENT_SESSION_SOURCE_TYPE,
        ],
      });
      setSessionState((prev) => ({
        sessions: [...prev.sessions, ...result.items],
        hasMore: result.hasMore && result.nextCursor !== undefined,
        nextCursor: result.nextCursor,
      }));
    } finally {
      isLoadingMoreRef.current = false;
    }
  }, [sessionService, sessionState.hasMore, sessionState.nextCursor]);

  // 【補足】絞り込み条件が変わったらカーソルを先頭に戻し、一覧が縮んだらカーソルを範囲内に収める。
  useEffect(() => {
    setSelectedIndex(0);
  }, [filterByBranch, searchQuery, setSelectedIndex]);

  useEffect(() => {
    if (
      selectedIndex >= filteredSessions.length &&
      filteredSessions.length > 0
    ) {
      setSelectedIndex(filteredSessions.length - 1);
    }
  }, [filteredSessions.length, selectedIndex, setSelectedIndex]);

  // 【補足】表示窓が一覧の末尾に達した（または絞り込み結果が 0 件）ら、まだ続きがあれば次ページを自動で読み込む
  // （無限スクロール）。
  useEffect(() => {
    if (isLoading || !sessionState.hasMore || isLoadingMoreRef.current) return;
    const sentinelVisible =
      scrollOffset + maxVisibleItems >= filteredSessions.length;
    if (filteredSessions.length === 0 || sentinelVisible) {
      void loadMoreSessions();
    }
  }, [
    filteredSessions.length,
    isLoading,
    loadMoreSessions,
    maxVisibleItems,
    scrollOffset,
    sessionState.hasMore,
  ]);

  // ink SessionPreview: load on entry and drop whatever resolves after the
  // user left, so Esc can't be followed by a stale transcript painting over
  // the list.
  // ink の SessionPreview と同様: プレビューに入ったときに読み込み、ユーザーが離れた後に解決した結果は捨てる。
  // そうしないと、Esc の後に古いトランスクリプトが一覧の上に描かれてしまう。
  useEffect(() => {
    if (previewSessionId === null || !sessionService) return;
    let alive = true;
    setPreviewLoad({ status: 'loading' });
    void (async () => {
      try {
        const data = await sessionService.loadSession(previewSessionId);
        if (!alive) return;
        if (!data) {
          setPreviewLoad({ status: 'error', message: 'Session not found' });
          return;
        }
        setPreviewLoad({
          status: 'ready',
          items: foldPreviewItems(data),
          messageCount: countPreviewMessages(data),
        });
      } catch (error) {
        if (!alive) return;
        setPreviewLoad({
          status: 'error',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return () => {
      alive = false;
    };
  }, [previewSessionId, sessionService]);

  const moveSelection = useCallback(
    (delta: -1 | 1) => {
      const length = filteredSessions.length;
      if (length === 0) return;
      setSelectedIndex(
        Math.min(length - 1, Math.max(0, selectedIndexRef.current + delta)),
      );
    },
    [filteredSessions.length, selectedIndexRef, setSelectedIndex],
  );

  // 【補足】キー操作の振り分け（上から順に判定し、該当したら return）:
  //   1. プレビュー中: Esc/Ctrl+C=一覧に戻る、Enter=再開
  //   2. Ctrl+C=閉じる
  //   3. Enter: 検索中なら一覧へ、複数選択でチェックありなら一括確定、それ以外は選択中の 1 件を決定
  //   4. ↑↓（Ctrl+P/N）: 検索中なら一覧へ、先頭で↑なら検索へ、それ以外は移動
  //   5. 検索中: 残りのキーはすべて検索入力として処理
  //   6. 一覧: Esc=クエリ消去または閉じる、k/j=移動、Space=チェック/プレビュー、Ctrl+B=ブランチ絞り込み、
  //      /=検索開始、印字可能文字=その文字を入れて検索開始
  useKeyboard((raw) => {
    const key = toOriginalKey(raw);
    const { name, sequence, ctrl } = key;

    // ink hands the whole keyboard to SessionPreview while it is up (the
    // picker's own handler is deactivated), so only back and resume exist
    // here and ctrl+c backs out instead of cancelling the dialog.
    // ink は SessionPreview の表示中、キーボード全体をそちらに渡す（ピッカー自身のハンドラーは無効化される）。
    // そのためここには「戻る」と「再開」しか無く、ctrl+c もダイアログを閉じずにプレビューから戻るだけになる。
    const previewId = previewSessionIdRef.current;
    if (previewId !== null) {
      if (name === 'escape' || (ctrl && name === 'c')) {
        setPreviewSessionId(null);
      } else if (name === 'return' || name === 'enter') {
        onSelect(previewId);
      }
      return;
    }

    if (ctrl && name === 'c') {
      onCancel();
      return;
    }

    if (name === 'return' || name === 'enter') {
      if (viewModeRef.current === 'search') {
        // Nothing to commit to — keep editing.
        // 確定できる対象が無いので、編集を続ける。
        if (filteredSessions.length === 0) return;
        setViewMode('list');
        return;
      }
      if (
        enableMultiSelect &&
        checkedIdsRef.current.size > 0 &&
        onConfirmMulti
      ) {
        // Commit every checked id, not just the filtered-in ones: a search
        // is a navigation aid, and intersecting with it would silently drop
        // checks the user made before typing. Ordered by the full list so the
        // receiver reports deletions in display order.
        // 絞り込みで見えているものだけでなく、チェックしたすべての id を確定する。検索は移動の補助にすぎず、
        // 検索結果と積集合を取ると、入力前にユーザーが付けたチェックが黙って落ちてしまう。
        // 受け取り側が表示順で削除結果を報告できるよう、全体の一覧の順に並べる。
        const orderedIds = sessionState.sessions
          .map((session) => session.sessionId)
          .filter(
            (id) => checkedIdsRef.current.has(id) && !disabledIdSet.has(id),
          );
        if (orderedIds.length > 0) onConfirmMulti(orderedIds);
        return;
      }
      if (maxVisibleItems < 1) return;
      const session = filteredSessions[selectedIndexRef.current];
      if (session && !disabledIdSet.has(session.sessionId)) {
        onSelect(session.sessionId);
      }
      return;
    }

    const isNavUp = name === 'up' || (ctrl && name === 'p');
    const isNavDown = name === 'down' || (ctrl && name === 'n');
    if (isNavUp || isNavDown) {
      if (viewModeRef.current === 'search') {
        if (filteredSessions.length === 0) return;
        setViewMode('list');
        return;
      }
      if (
        isNavUp &&
        filteredSessions.length > 0 &&
        selectedIndexRef.current === 0
      ) {
        setViewMode('search');
        return;
      }
      moveSelection(isNavUp ? -1 : +1);
      return;
    }

    // While the query is focused it owns the keyboard: anything
    // `handleSearchKey` doesn't claim is swallowed, and the mode-independent
    // shortcuts above are the only way out.
    // クエリにフォーカスがある間はクエリがキーボードを占有する。`handleSearchKey` が処理しないキーは
    // 握りつぶされ、抜け出す手段は上にあるモード非依存のショートカットだけである。
    if (viewModeRef.current === 'search') {
      handleSearchKey(key);
      return;
    }

    if (name === 'escape') {
      if (searchQuery !== '') {
        setSearchQuery('');
      } else {
        onCancel();
      }
      return;
    }

    if (name === 'k') {
      moveSelection(-1);
      return;
    }
    if (name === 'j') {
      moveSelection(+1);
      return;
    }

    if (name === 'space' || sequence === ' ') {
      if (maxVisibleItems < 1) return;
      const session = filteredSessions[selectedIndexRef.current];
      if (!session) return;
      if (enableMultiSelect) toggleChecked(session.sessionId);
      else if (previewEnabled) setPreviewSessionId(session.sessionId);
      return;
    }

    if (ctrl && (name === 'b' || name === 'B')) {
      if (currentBranch) setFilterByBranch((prev) => !prev);
      return;
    }

    if (sequence === '/') {
      setViewMode('search');
      return;
    }

    // Typing a letter in list mode enters search with that letter already in
    // the buffer; release events are dropped so a key isn't inserted twice.
    // 一覧モードで文字を打つと、その文字がバッファに入った状態で検索に入る。キーを離したイベントは
    // 捨てるので、1 つのキーが 2 回挿入されることはない。
    if (isPrintableSearchChar(key) && isPrintableKeyInput(raw)) {
      setViewMode('search');
      setSearchQuery((query) => query + sequence);
    }
  });

  const maxPromptWidth = Math.max(0, boxWidth - 6);
  const checkboxWidth = enableMultiSelect ? 4 : 0;
  const isSearchActive = viewModeValue === 'search';

  // 【補足】チェック済みのうち、実際に確定できる（無効化されていない）件数。フッターの表示に使う。
  const committableCheckedCount = useMemo(() => {
    let count = 0;
    for (const id of checkedIds) {
      if (!disabledIdSet.has(id)) count++;
    }
    return count;
  }, [checkedIds, disabledIdSet]);

  const headerSuffix = [
    filterByBranch && currentBranch
      ? t('(branch: {{branch}})', { branch: currentBranch })
      : '',
    searchQuery !== ''
      ? t('({{count}} matches)', {
          count: String(filteredSessions.length),
        })
      : '',
  ]
    .filter((part) => part !== '')
    .join(' ');

  const previewed = filteredSessions.find(
    (session) => session.sessionId === previewSessionId,
  );
  const previewTitle =
    previewed?.customTitle ||
    previewed?.prompt ||
    previewed?.goalObjective ||
    t('Session Preview');
  // ink's preview meta line: the list entry's count when it has one, else the
  // count taken off the loaded conversation, then time and branch.
  // ink のプレビューのメタ情報行: 一覧の項目に件数があればそれを、無ければ読み込んだ会話から数えた件数を使い、
  // 続けて更新時刻とブランチを並べる。
  const previewCount =
    previewed?.messageCount ??
    (previewLoad.status === 'ready' ? previewLoad.messageCount : undefined);
  const previewMeta = [
    previewCount === undefined ? '' : formatMessageCount(previewCount),
    previewed ? formatRelativeTime(previewed.mtime) : '',
    previewed?.gitBranch ?? '',
  ]
    .filter((part) => part !== '')
    .join(' · ');

  const footerTail = `${currentBranch ? t(' to toggle branch · ') : ''}${
    previewEnabled ? t('Space to preview · ') : ''
  }${
    enableMultiSelect
      ? committableCheckedCount > 0
        ? t('Space to toggle · {{count}} selected · ', {
            count: String(committableCheckedCount),
          })
        : t('Space to select multiple · ')
      : ''
  }${t('↑↓ to navigate · Type to search · Esc to cancel')}`;

  // ink returns a separate `SessionPreview` tree here rather than swapping the
  // body of the list: the preview has no border, no top margin, and its
  // transcript spans the full inner width. All picker state lives above, so the
  // list comes back with the cursor, the checks and the query untouched.
  // ink はここで一覧の本文を差し替えるのではなく、別の `SessionPreview` ツリーを返す。プレビューには
  // 枠線も上余白も無く、トランスクリプトは内側の幅いっぱいに広がる。ピッカーの状態はすべて上（フック）に
  // あるので、一覧に戻るとカーソル・チェック・クエリはそのまま残っている。
  // 【補足】id="screen-reader-live-preview" は screen-reader-presentation.ts がプレビュー全体を
  // 1 つの動的ブロックとして読み上げるための目印。
  if (previewSessionId !== null) {
    return (
      <box
        key={`preview-${boxWidth}-${height}`}
        id="screen-reader-live-preview"
        flexDirection="column"
        width={boxWidth}
        height={Math.max(0, height - 1)}
        overflow="hidden"
        flexShrink={1}
      >
        <box paddingLeft={1} paddingRight={1}>
          <text fg={C.text} attributes={1}>
            {previewTitle}
          </text>
        </box>

        <Rule width={boxWidth} />

        <box flexDirection="column" flexGrow={1} overflow="hidden">
          {previewLoad.status === 'ready' ? (
            <OpenTuiTranscriptView
              items={previewLoad.items}
              availableWidth={boxWidth}
              availableTerminalHeight={height}
              thoughtsExpanded
              initialAnchor="top"
            />
          ) : previewLoad.status === 'error' ? (
            <CenteredNotice text={previewLoad.message} color={C.red} />
          ) : (
            <CenteredNotice text={t('Loading session preview...')} />
          )}
        </box>

        <Rule width={boxWidth} />

        {previewMeta !== '' ? (
          <box paddingLeft={1} paddingRight={1}>
            <text fg={C.dim}>{previewMeta}</text>
          </box>
        ) : null}

        <box paddingLeft={1} paddingRight={1}>
          <text fg={C.dim}>{t('Enter to resume · Esc to back')}</text>
        </box>
      </box>
    );
  }

  const headerTitle = title ?? t('Resume Session');
  // The row owns boxWidth - 4 columns: the border (2) and the row's own
  // padding (2) come off first, and the suffix measures what the clipped
  // title actually paid, in display columns rather than UTF-16 units.
  // 行が使えるのは boxWidth - 4 桁。枠線（2）と行自身のパディング（2）を先に差し引き、接尾辞の幅は
  // 切り詰めたタイトルが実際に使った幅を、UTF-16 単位ではなく表示桁数で測って求める。
  const shownTitle = truncateToWidth(headerTitle, Math.max(0, boxWidth - 4));

  // 日本語（JSX 内の検索行のコメントの訳）: 2 つの状態（検索中/通常）がこの行を一定の高さで共有するので、
  // 表示できる項目数が状態によって変わらない。

  return (
    // ink asks for `height - 1` here too and lets the popup region's fixed
    // height press the box down. @opentui resolves flexShrink to 0 whenever a
    // size is set explicitly (ink's Box always defaults to 1), so the shrink
    // has to be asked for: refusing it pushes the composer out of the viewport
    // instead of clipping the list. The size is folded into the key because
    // the renderer's width/height setters clear an explicit flexShrink back
    // to 0 and its reconciler never re-applies an unchanged prop — a resize
    // would otherwise disable the shrink until the picker was reopened. The
    // remount loses nothing: all picker state lives in the hooks above.
    //
    // 日本語
    // ink もここで `height - 1` を指定し、ポップアップ領域の固定高さが box を押し縮めるに任せている。
    // @opentui はサイズが明示されると flexShrink を常に 0 と解決する（ink の Box は常にデフォルト 1）ので、
    // 縮小は明示的に指定しなければならない。指定しないと、一覧を切り取る代わりに入力欄（composer）が
    // 表示領域の外に押し出される。サイズを key に含めているのは、レンダラーの width/height のセッターが
    // 明示した flexShrink を 0 に戻してしまい、リコンサイラーは変化していない prop を再適用しないため。
    // そうしないと、リサイズ後はピッカーを開き直すまで縮小が無効になってしまう。再マウントしても失うものは無い
    // （ピッカーの状態はすべて上のフックにある）。
    <box
      key={`list-${boxWidth}-${height}`}
      flexDirection="column"
      borderStyle="rounded"
      borderColor={C.borderDefault}
      width={boxWidth}
      height={Math.max(0, height - 1)}
      overflow="hidden"
      flexShrink={1}
    >
      <box flexDirection="row" paddingLeft={1} paddingRight={1}>
        <text fg={C.text} attributes={1}>
          {shownTitle}
          {headerSuffix ? ' ' : ''}
        </text>
        {headerSuffix ? (
          <text fg={C.dim}>
            {truncateToWidth(
              headerSuffix,
              Math.max(0, boxWidth - 4 - getCachedStringWidth(shownTitle) - 1),
            )}
          </text>
        ) : null}
      </box>

      {/* Two states share this row at constant height so the visible-item
          count doesn't shift between them. */}
      <box flexDirection="row" paddingLeft={1} paddingRight={1}>
        {isSearchActive ? (
          <text fg={C.dim}>
            {t('Search: ')}
            <span fg={C.text}>
              {truncateToWidth(
                searchQuery,
                Math.max(
                  0,
                  boxWidth - 4 - getCachedStringWidth(t('Search: ')) - 1,
                ),
              )}
            </span>
            <span fg={C.dim}>{'▌'}</span>
          </text>
        ) : searchQuery !== '' ? (
          <text fg={C.dim}>
            {t('Filter: ')}
            <span fg={C.text}>
              {truncateToWidth(
                searchQuery,
                Math.max(0, boxWidth - 4 - getCachedStringWidth(t('Filter: '))),
              )}
            </span>
          </text>
        ) : (
          <text fg={C.dim}>{t('Press / to search')}</text>
        )}
      </box>

      <Rule width={boxWidth} />

      <box
        flexDirection="column"
        flexGrow={1}
        paddingLeft={1}
        paddingRight={1}
        overflow="hidden"
      >
        {!sessionService || isLoading ? (
          <CenteredNotice text={t('Loading sessions...')} />
        ) : filteredSessions.length === 0 ? (
          <CenteredNotice
            text={
              searchQuery !== ''
                ? t('No sessions match "{{query}}"', { query: searchQuery })
                : filterByBranch
                  ? t('No sessions found for branch "{{branch}}"', {
                      branch: currentBranch ?? '',
                    })
                  : t('No sessions found')
            }
          />
        ) : (
          visibleSessions.map((session, visibleIndex) => {
            const isDisabled = disabledIdSet.has(session.sessionId);
            return (
              <SessionRow
                key={session.sessionId}
                session={session}
                isSelected={
                  !isSearchActive &&
                  selectedIndex === scrollOffset + visibleIndex
                }
                isFirst={visibleIndex === 0}
                isLast={visibleIndex === visibleSessions.length - 1}
                showScrollUp={showScrollUp}
                showScrollDown={showScrollDown}
                promptWidth={Math.max(1, maxPromptWidth - checkboxWidth)}
                metaWidth={maxPromptWidth}
                isChecked={
                  enableMultiSelect
                    ? checkedIds.has(session.sessionId)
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
      </box>

      <Rule width={boxWidth} />

      <box flexDirection="row" paddingLeft={1} paddingRight={1}>
        {isSearchActive ? (
          <text fg={C.dim}>
            {truncateToWidth(
              t('Type to search · Enter to commit · Esc to clear'),
              Math.max(0, boxWidth - 4),
            )}
          </text>
        ) : (
          <text fg={C.dim}>
            {currentBranch ? (
              <span
                fg={filterByBranch ? C.accent : C.dim}
                attributes={filterByBranch ? 1 : undefined}
              >
                {'Ctrl+B'}
              </span>
            ) : null}
            {truncateToWidth(
              footerTail,
              Math.max(0, boxWidth - 4 - (currentBranch ? 6 : 0)),
            )}
          </text>
        )}
      </box>
    </box>
  );
}

// 【補足】横罫線（区切り線）。枠線の左右 2 桁分を除いた幅で描く。
function Rule({ width }: { width: number }) {
  return (
    <box>
      <text fg={C.borderDefault}>{'─'.repeat(Math.max(0, width - 2))}</text>
    </box>
  );
}

// 【補足】中央寄せの通知文（読み込み中・該当なし・エラー）。
function CenteredNotice({ text, color }: { text: string; color?: string }) {
  return (
    <box flexDirection="row" justifyContent="center" paddingY={1}>
      <text fg={color ?? C.dim}>{text}</text>
    </box>
  );
}

interface SessionRowProps {
  session: SessionListItem;
  isSelected: boolean;
  isFirst: boolean;
  isLast: boolean;
  showScrollUp: boolean;
  showScrollDown: boolean;
  promptWidth: number;
  /** The meta line sits outside the checkbox column, so it gets the full budget. （メタ情報行はチェックボックス列の外にあるので、幅の予算を全部使える） */
  metaWidth: number;
  /** `undefined` renders no checkbox column at all. （`undefined` ならチェックボックス列そのものを描かない） */
  isChecked?: boolean;
  isDisabled: boolean;
  disabledHint?: string;
}

// 【補足】一覧の 1 項目（2 行: タイトル行とメタ情報行）。先頭のマーカーは、選択中なら「›」、
// 表示窓の先頭/末尾でさらに上/下に項目があれば「↑」/「↓」。
function SessionRow({
  session,
  isSelected,
  isFirst,
  isLast,
  showScrollUp,
  showScrollDown,
  promptWidth,
  metaWidth,
  isChecked,
  isDisabled,
  disabledHint,
}: SessionRowProps) {
  const showUpIndicator = isFirst && showScrollUp;
  const showDownIndicator = isLast && showScrollDown;
  const marker = isSelected
    ? '› '
    : showUpIndicator
      ? '↑ '
      : showDownIndicator
        ? '↓ '
        : '  ';
  const markerColor = isSelected
    ? C.accent
    : showUpIndicator || showDownIndicator
      ? C.dim
      : C.text;

  const promptText =
    session.customTitle ||
    session.prompt ||
    session.goalObjective ||
    '(empty prompt)';
  // Dim auto-generated titles so a model guess is distinguishable from a title
  // the user chose with /rename. The focused row keeps the accent color —
  // legibility of the selection wins over source hinting.
  // 自動生成されたタイトルは淡色にし、モデルの推測と、ユーザーが /rename で付けたタイトルを区別できるようにする。
  // ただし選択中の行はアクセント色のまま（出所のヒントより、選択の見やすさを優先する）。
  const isAutoTitle =
    session.titleSource === 'auto' && Boolean(session.customTitle);
  const titleColor = isDisabled
    ? C.dim
    : isSelected
      ? C.accent
      : isAutoTitle
        ? C.dim
        : C.text;

  // `messageCount` is optional on the list entry because counting needs a full
  // pass over the JSONL; the row omits the segment when it isn't known.
  // `messageCount` は数えるのに JSONL 全体の走査が必要なので、一覧の項目では省略可能になっている。
  // 不明なときは、行からその部分を省く。
  const messageText =
    typeof session.messageCount === 'number'
      ? formatMessageCount(session.messageCount)
      : undefined;
  const metaLead = `${formatRelativeTime(session.mtime)}${
    messageText !== undefined ? ` · ${messageText}` : ''
  }${session.gitBranch ? ` · ${session.gitBranch}` : ''}`;
  // The clip below buys the one-physical-row guarantee; a disabled row's
  // hint is its only on-screen explanation, so the hint survives the clip
  // and the leading segments give way instead.
  // 下の切り詰めで「物理的に 1 行」を保証する。無効化された行のヒントは画面上での唯一の説明なので、
  // ヒントは切り詰めから守り、代わりに前の部分（時刻など）を削る。

  // 日本語（下の JSX 内のコメントの訳）: 予算ではメタ情報を物理的に 1 行と数えている。切り詰めない長い文字列
  // （長いブランチ名など）は 2 行に折り返され、フレームの最後に描かれる行が予算に含まれない行になってしまう。
  const meta =
    isDisabled && disabledHint
      ? `${truncateToWidth(
          metaLead,
          Math.max(0, metaWidth - getCachedStringWidth(disabledHint) - 3),
        )} · ${disabledHint}`
      : metaLead;

  return (
    <box flexDirection="column" marginBottom={isLast ? 0 : 1}>
      <box flexDirection="row">
        <box width={2} flexShrink={0}>
          <text fg={markerColor}>{marker}</text>
        </box>
        {isChecked !== undefined && (
          <box width={4} flexShrink={0}>
            <text
              fg={
                isDisabled ? C.dim : isChecked || isSelected ? C.accent : C.dim
              }
              attributes={isChecked ? 1 : undefined}
            >
              {isChecked ? '[x] ' : '[ ] '}
            </text>
          </box>
        )}
        <box flexGrow={1}>
          <text
            fg={titleColor}
            attributes={isSelected && !isDisabled ? 1 : undefined}
          >
            {truncateText(promptText, promptWidth)}
          </text>
        </box>
      </box>
      <box paddingLeft={2}>
        {/* The budget counts the meta as one physical row; an unclipped run
            (a long branch name) wraps it into two, and the frame's last
            painted row becomes one the budget never paid for. */}
        <text fg={C.dim}>{truncateToWidth(meta, metaWidth)}</text>
      </box>
    </box>
  );
}
