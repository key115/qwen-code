/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unified session picker hook for both dialog and standalone modes.
 *
 * IMPORTANT:
 * - Uses KeypressContext (`useKeypress`) so it behaves correctly inside the main app.
 * - Standalone mode should wrap the picker in `<KeypressProvider>` when rendered
 *   outside the main app.
 *
 * 日本語
 * ダイアログモードとスタンドアロンモードの両方で使う、統一されたセッションピッカーのフック。
 *
 * 重要:
 * - KeypressContext（`useKeypress`）を使うので、メインアプリ内でも正しく動作する。
 * - スタンドアロンモードでメインアプリの外に描画する場合は、ピッカーを `<KeypressProvider>` で
 *   包む必要がある。
 *
 * 【補足】このファイルの役割: 過去セッションの一覧（/resume や /delete 等で使う）を
 * ページングで読み込み、ブランチ・テキストで絞り込み、キーボードで選択・複数選択・
 * プレビューする UI ロジックを、描画から分離して提供する。
 * - 呼び出し元: packages/cli/src/ui/components/SessionPicker.tsx（描画コンポーネント）。
 *   それを DialogManager.tsx（アプリ内ダイアログ）と StandaloneSessionPicker.tsx
 *   （`qwen --resume` 等アプリ起動前の単独表示）が使う。
 * - セッション一覧の取得は core の SessionService.listSessions()、絞り込みは
 *   ../utils/sessionPickerUtils.ts の filterSessions()、検索入力の編集は
 *   ./useSessionSearchInput.ts に委譲する。
 * - viewMode は 'list'（一覧操作）/ 'search'（検索入力中）/ 'preview'（内容プレビュー中）の 3 状態。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AGENT_HOST_SESSION_SOURCE_TYPE,
  AGENT_SESSION_SOURCE_TYPE,
} from '../../runtime/agent-session-source.js';
import type {
  ListSessionsResult,
  SessionListItem,
  SessionService,
} from '@qwen-code/qwen-code-core';
import {
  filterSessions,
  SESSION_PAGE_SIZE,
  type SessionState,
} from '../utils/sessionPickerUtils.js';
import { useKeypress } from './useKeypress.js';
import {
  isPrintableSearchChar,
  useSessionSearchInput,
} from './useSessionSearchInput.js';

// 【補足】フックの設定。sessionService が null の場合は読み込みを行わない。
// onSelect は単一選択の確定、onCancel はキャンセル（Esc / Ctrl+C）、maxVisibleItems は
// 一度に表示する行数。
export interface UseSessionPickerOptions {
  sessionService: SessionService | null;
  currentBranch?: string;
  onSelect: (sessionId: string) => void;
  onCancel: () => void;
  maxVisibleItems: number;
  /**
   * If true, computes centered scroll offset (keeps selection near middle).
   * If false, uses follow mode (scrolls when selection reaches edge).
   *
   * 日本語
   * true なら中央寄せのスクロール位置を計算する（選択行を中央付近に保つ）。
   * false なら追従モード（選択行が端に達したときにスクロールする）を使う。
   */
  centerSelection?: boolean;
  /**
   * Pre-filtered sessions to display instead of loading from sessionService.
   * When provided, skips the initial listSessions() call and disables
   * pagination (load-more). Used by /resume <title> when multiple sessions
   * match the given title.
   *
   * 日本語
   * sessionService から読み込む代わりに表示する、事前に絞り込まれたセッション。
   * 指定した場合、最初の listSessions() 呼び出しを省略し、ページング（追加読み込み）を無効にする。
   * /resume <title> で複数のセッションが指定タイトルに一致したときに使われる。
   */
  initialSessions?: SessionListItem[];
  /**
   * Enable/disable input handling.
   *
   * 日本語
   * 入力処理の有効/無効を切り替える。
   */
  isActive?: boolean;
  /**
   * Enable Space-to-preview. See SessionPickerProps.enablePreview for the
   * safety rationale (preview's Enter forwards to onSelect).
   *
   * 日本語
   * Space キーでのプレビューを有効にする。安全上の理由は SessionPickerProps.enablePreview を参照
   * （プレビュー画面での Enter は onSelect に転送される）。
   */
  enablePreview?: boolean;
  /**
   * Enable multi-select mode. Space toggles selection on the cursor item,
   * Enter commits — invoking {@link onConfirmMulti} when one or more items
   * are checked, falling back to {@link onSelect} (single-select) otherwise.
   * Disabled by default.
   *
   * 日本語
   * 複数選択モードを有効にする。Space でカーソル行の選択を切り替え、Enter で確定する —
   * 1 件以上チェックされていれば {@link onConfirmMulti} を呼び、そうでなければ
   * {@link onSelect}（単一選択）にフォールバックする。既定では無効。
   */
  enableMultiSelect?: boolean;
  /**
   * Receives the full set of checked session IDs when the user commits a
   * multi-selection. Required when {@link enableMultiSelect} is true.
   *
   * 日本語
   * ユーザーが複数選択を確定したとき、チェックされたセッション ID の全集合を受け取る。
   * {@link enableMultiSelect} が true のときは必須。
   */
  onConfirmMulti?: (sessionIds: string[]) => void;
  /**
   * Session IDs that cannot be checked in multi-select mode (e.g. the
   * currently active session must not be deletable). They remain
   * navigable but Space is a no-op on them and they never appear in the
   * commit set.
   *
   * Only consulted when {@link enableMultiSelect} is true. In
   * single-select mode this option is silently inert because there is
   * no checkbox state to gate — the Space binding routes to preview (or
   * nothing) rather than to `toggleChecked`.
   *
   * 日本語
   * 複数選択モードでチェックできないセッション ID（例: 現在アクティブなセッションは削除できては
   * ならない）。カーソル移動はできるが、Space は何もせず、確定集合にも決して含まれない。
   *
   * {@link enableMultiSelect} が true のときだけ参照される。単一選択モードではチェック状態が
   * 存在しないので、このオプションは黙って無効になる — Space は `toggleChecked` ではなく
   * プレビュー（または何もしない）に割り当てられる。
   */
  disabledIds?: readonly string[];
}

// 【補足】描画コンポーネント（SessionPicker.tsx）に渡す状態と操作。
// visibleSessions はスクロール位置で切り出した表示中の行、showScrollUp/Down は
// 上下に続きがあることを示す矢印表示用のフラグ。
export interface UseSessionPickerResult {
  selectedIndex: number;
  sessionState: SessionState;
  filteredSessions: SessionListItem[];
  filterByBranch: boolean;
  isLoading: boolean;
  scrollOffset: number;
  visibleSessions: SessionListItem[];
  showScrollUp: boolean;
  showScrollDown: boolean;
  loadMoreSessions: () => Promise<void>;
  viewMode: 'list' | 'search' | 'preview';
  previewSessionId: string | null;
  exitPreview: () => void;
  /**
   * Set of session IDs the user has checked. Empty until the user toggles
   * Space on at least one item; consumers should treat empty as "no
   * multi-selection in progress" and fall back to single-select.
   *
   * 日本語
   * ユーザーがチェックしたセッション ID の集合。少なくとも 1 件で Space を押すまでは空。
   * 利用側は空を「複数選択は進行中でない」とみなし、単一選択にフォールバックすること。
   */
  checkedIds: ReadonlySet<string>;
  /** Toggle the checked state for a session id (no-op when disabled). （セッション ID のチェック状態を切り替える（無効な ID では何もしない）。） */
  toggleChecked: (sessionId: string) => void;
  /**
   * Memoized lookup for the `disabledIds` option. Exposed so render-side
   * consumers can ask "is this row disabled?" without rebuilding the set.
   *
   * 日本語
   * `disabledIds` オプションをメモ化した検索用集合。描画側が集合を作り直さずに
   * 「この行は無効か?」を問い合わせられるように公開している。
   */
  disabledIdSet: ReadonlySet<string>;
  /** Free-text filter applied on top of branch filter. （ブランチ絞り込みに加えて適用される自由テキストの絞り込み。） */
  searchQuery: string;
  /**
   * True iff `viewMode === 'search'`. Convenience for UI that conditions
   * on "the user is currently typing a query".
   *
   * 日本語
   * `viewMode === 'search'` のときだけ true。「ユーザーがクエリ入力中か」で表示を変える UI 向けの便利プロパティ。
   */
  isSearchActive: boolean;
}

export function useSessionPicker({
  sessionService,
  currentBranch,
  onSelect,
  onCancel,
  maxVisibleItems,
  centerSelection = false,
  initialSessions,
  isActive = true,
  enablePreview = false,
  enableMultiSelect = false,
  onConfirmMulti,
  disabledIds,
}: UseSessionPickerOptions): UseSessionPickerResult {
  // Both modes bind Space — they cannot coexist without a different chord.
  // Fail loudly so a future caller doesn't silently lose preview when they
  // turn on multi-select (or vice-versa).
  // 両モードとも Space キーを使うので、別のキー組み合わせを用意しない限り共存できない。
  // 将来の呼び出し側が複数選択を有効にしたときに（またはその逆で）プレビューが黙って
  // 失われないよう、はっきりと例外を投げる。
  if (enableMultiSelect && enablePreview) {
    throw new Error(
      'useSessionPicker: enableMultiSelect and enablePreview both bind Space; pick one or wire a different chord.',
    );
  }
  // Without onConfirmMulti the Enter handler skips the multi-select branch
  // and silently falls through to single-select on the cursor row — Space
  // still toggles checkboxes and the footer reads "N selected", so the
  // user thinks N items will be deleted but only 1 is. Refuse the config.
  // onConfirmMulti がないと Enter のハンドラーは複数選択の分岐を飛ばし、カーソル行の単一選択に
  // 黙ってフォールスルーする — Space ではチェックを切り替えられ、フッターにも「N selected」と
  // 表示されるので、ユーザーは N 件削除されると思うが実際は 1 件だけになる。この設定は拒否する。
  if (enableMultiSelect && !onConfirmMulti) {
    throw new Error(
      'useSessionPicker: enableMultiSelect requires onConfirmMulti.',
    );
  }

  // 【補足】initialSessions が渡された場合は一覧が確定済み（hasMore: false、読み込み中ではない）。
  // そうでなければ空一覧＋hasMore: true（読み込み中）で開始し、下の useEffect で最初のページを取得する。
  const hasInitialSessions = initialSessions !== undefined;
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [sessionState, setSessionState] = useState<SessionState>(
    hasInitialSessions
      ? { sessions: initialSessions, hasMore: false, nextCursor: undefined }
      : { sessions: [], hasMore: true, nextCursor: undefined },
  );
  const [filterByBranch, setFilterByBranch] = useState(false);
  const [isLoading, setIsLoading] = useState(!hasInitialSessions);

  // For follow mode (non-centered)
  // 追従モード（中央寄せでない）用のスクロール位置
  const [followScrollOffset, setFollowScrollOffset] = useState(0);

  // Picker mode state
  // ピッカーのモード状態
  const [viewMode, setViewMode] = useState<'list' | 'search' | 'preview'>(
    'list',
  );
  const [previewSessionId, setPreviewSessionId] = useState<string | null>(null);

  // Multi-select state. Empty until the user actively toggles Space; an
  // empty set means "no multi-selection in progress" and the picker keeps
  // its single-select semantics on Enter.
  // 複数選択の状態。ユーザーが実際に Space で切り替えるまでは空。空集合は
  // 「複数選択は進行中でない」を意味し、ピッカーは Enter で単一選択の動作を保つ。
  // 【補足】useState に関数を渡すと初回レンダリング時だけ実行される（遅延初期化）。
  const [checkedIds, setCheckedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const disabledIdSet = useMemo(
    () => new Set(disabledIds ?? []),
    [disabledIds],
  );

  // 【補足】チェック状態の切り替え。Set を直接変更せず新しい Set を作って返すのは、
  // React が参照の変化で state 更新を検知するため（イミュータブル更新）。
  const toggleChecked = useCallback(
    (sessionId: string) => {
      if (disabledIdSet.has(sessionId)) return;
      setCheckedIds((prev) => {
        const next = new Set(prev);
        if (next.has(sessionId)) {
          next.delete(sessionId);
        } else {
          next.add(sessionId);
        }
        return next;
      });
    },
    [disabledIdSet],
  );

  const exitPreview = useCallback(() => {
    setViewMode('list');
    setPreviewSessionId(null);
  }, []);

  // Search-mode editor — owns the query buffer and handles the
  // edit-keys (printable chars, Backspace/Delete, Ctrl+U/L, Esc).
  // The outer hook below dispatches keys to it whenever
  // `viewMode === 'search'`.
  // 検索モード用のエディター — クエリバッファを持ち、編集キー（表示可能な文字、Backspace/Delete、
  // Ctrl+U/L、Esc）を処理する。下の外側のフックは `viewMode === 'search'` のときに
  // キーをこちらへ振り分ける。
  const onExitToList = useCallback(() => {
    setViewMode('list');
  }, []);
  const { searchQuery, setSearchQuery, handleSearchKey } =
    useSessionSearchInput({ onExitToList });

  // 【補足】追加読み込み中フラグ。state ではなく ref にしているのは、同じレンダリング内で
  // 連続して loadMoreSessions が呼ばれても即座に二重実行を防げるようにするため。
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

  // 【補足】スクロール位置の計算。
  // - 中央寄せモード: 選択位置から表示行数の半分を引き、0〜（件数−表示行数）の範囲に収める。
  // - 追従モード: moveSelection() で更新される followScrollOffset をそのまま使う。
  const scrollOffset = useMemo(() => {
    if (centerSelection) {
      if (filteredSessions.length <= maxVisibleItems) {
        return 0;
      }
      const halfVisible = Math.floor(maxVisibleItems / 2);
      let offset = selectedIndex - halfVisible;
      offset = Math.max(0, offset);
      offset = Math.min(filteredSessions.length - maxVisibleItems, offset);
      return offset;
    }
    return followScrollOffset;
  }, [
    centerSelection,
    filteredSessions.length,
    followScrollOffset,
    maxVisibleItems,
    selectedIndex,
  ]);

  const visibleSessions = useMemo(
    () => filteredSessions.slice(scrollOffset, scrollOffset + maxVisibleItems),
    [filteredSessions, maxVisibleItems, scrollOffset],
  );
  const showScrollUp = scrollOffset > 0;
  const showScrollDown =
    scrollOffset + maxVisibleItems < filteredSessions.length;

  // Initial load — skip when pre-filtered sessions are provided
  // 初回読み込み — 事前に絞り込まれたセッションが渡されている場合は省略する
  // 【補足】excludeSourceTypes で source type が 'agent'（マルチエージェントのエージェント用
  // セッション）と 'agent-host'（旧スレッド機能のホストセッション）のものを除外する
  // （定数は packages/cli/src/runtime/agent-session-source.ts）。ユーザーが直接操作する
  // 通常のセッションだけを一覧に出すため。【推測】
  // 失敗時も finally で isLoading を false に戻す（例外自体は catch しないので未処理の reject になる）。
  useEffect(() => {
    if (!sessionService || hasInitialSessions) {
      return;
    }

    const loadInitialSessions = async () => {
      try {
        const result: ListSessionsResult = await sessionService.listSessions({
          size: SESSION_PAGE_SIZE,
          excludeSourceTypes: [
            AGENT_HOST_SESSION_SOURCE_TYPE,
            AGENT_SESSION_SOURCE_TYPE,
          ],
        });
        setSessionState({
          sessions: result.items,
          hasMore: result.hasMore,
          nextCursor: result.nextCursor,
        });
      } finally {
        setIsLoading(false);
      }
    };

    void loadInitialSessions();
  }, [sessionService, hasInitialSessions]);

  // 【補足】次のページを取得して既存一覧の末尾に追加する（カーソル方式のページング）。
  // nextCursor が返らなければ hasMore を false にして以降の読み込みを止める。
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

  // Reset selection when any filter changes (branch toggle or text query).
  // 絞り込み条件（ブランチ切り替えまたはテキストクエリ）が変わったら選択位置をリセットする。
  useEffect(() => {
    setSelectedIndex(0);
    setFollowScrollOffset(0);
  }, [filterByBranch, searchQuery]);

  // Ensure selectedIndex is valid when filtered sessions change
  // 絞り込み後のセッション一覧が変わったら selectedIndex が有効範囲内にあるよう補正する
  useEffect(() => {
    if (
      selectedIndex >= filteredSessions.length &&
      filteredSessions.length > 0
    ) {
      setSelectedIndex(filteredSessions.length - 1);
    }
  }, [filteredSessions.length, selectedIndex]);

  // Auto-load more when centered mode hits the sentinel or list is empty.
  // 中央寄せモードで末尾の目印（sentinel）が見えたとき、または一覧が空のときに自動で追加読み込みする。
  // 【補足】追従モードでの追加読み込みは moveSelection() 内（末尾 3 行手前に達したとき）で行う。
  useEffect(() => {
    if (
      isLoading ||
      !sessionState.hasMore ||
      isLoadingMoreRef.current ||
      !centerSelection
    ) {
      return;
    }

    const sentinelVisible =
      scrollOffset + maxVisibleItems >= filteredSessions.length;
    const shouldLoadMore = filteredSessions.length === 0 || sentinelVisible;

    if (shouldLoadMore) {
      void loadMoreSessions();
    }
  }, [
    centerSelection,
    filteredSessions.length,
    isLoading,
    loadMoreSessions,
    maxVisibleItems,
    scrollOffset,
    sessionState.hasMore,
  ]);

  const moveSelection = useCallback(
    (delta: -1 | 1) => {
      // Both directions need the same empty-list guard. Without it, the
      // -1 branch coasts on `Math.max(0, 0-1) === 0` (no crash), but the
      // asymmetry was a tell that the empty case wasn't being thought
      // about — share the early-return so a future tweak in either
      // branch can't drift past length 0.
      // 両方向とも同じ「空リスト」のガードが必要。これがないと -1 方向は
      // `Math.max(0, 0-1) === 0` でたまたま動く（クラッシュしない）が、その非対称性は空のケースが
      // 考慮されていなかった兆候だった — 早期 return を共有し、将来どちらかの分岐を変えても
      // 長さ 0 を越えてずれないようにする。
      if (filteredSessions.length === 0) return;
      if (delta === -1) {
        setSelectedIndex((prev) => {
          const newIndex = Math.max(0, prev - 1);
          if (!centerSelection && newIndex < followScrollOffset) {
            setFollowScrollOffset(newIndex);
          }
          return newIndex;
        });
        return;
      }
      // 【補足】下方向: 末尾で止まる。追従モードでは選択行が表示範囲の下端を越えたら
      // スクロールし、残り 3 行以内に近づいたら次ページを先読みする。
      setSelectedIndex((prev) => {
        const newIndex = Math.min(filteredSessions.length - 1, prev + 1);
        if (
          !centerSelection &&
          newIndex >= followScrollOffset + maxVisibleItems
        ) {
          setFollowScrollOffset(newIndex - maxVisibleItems + 1);
        }
        if (!centerSelection && newIndex >= filteredSessions.length - 3) {
          void loadMoreSessions();
        }
        return newIndex;
      });
    },
    [
      centerSelection,
      filteredSessions.length,
      followScrollOffset,
      loadMoreSessions,
      maxVisibleItems,
    ],
  );

  useKeypress(
    (key) => {
      // Preview mode is gated by the `isActive` option below, so this
      // callback only runs in list/search modes — no inline guard
      // needed.
      // プレビューモードは下の `isActive` オプションで止めているので、このコールバックは
      // list/search モードでしか実行されない — ここで個別にガードする必要はない。
      // 【補足】キー処理の優先順位: Ctrl+C → Enter → 上下移動 → （検索モードなら検索入力へ委譲）
      // → Esc → j/k → Space → Ctrl+B → '/' → 表示可能文字（暗黙の検索開始）。
      const { name, sequence, ctrl } = key;

      if (ctrl && name === 'c') {
        onCancel();
        return;
      }

      if (name === 'return') {
        if (viewMode === 'search') {
          if (filteredSessions.length === 0) {
            // Nothing to commit to — keep editing.
            // 確定できる対象がない — 編集を続ける。
            return;
          }
          setViewMode('list');
          return;
        }
        if (enableMultiSelect && checkedIds.size > 0 && onConfirmMulti) {
          // Commit *every* checked id (minus disabled), not just the
          // currently-filtered ones. If the user checked A-E and then
          // typed a search matching only C-E, intersecting with the
          // visible set would silently drop A and B — a partial-delete
          // the user never asked for. Filter is a navigation aid; the
          // commit set is whatever the user explicitly checked.
          //
          // Order by the full session list so the receiver can present
          // "Deleted N sessions" feedback in display order, even for
          // items that were filtered out at commit time.
          //
          // 日本語
          // 現在絞り込まれているものだけでなく、チェックされた *すべての* ID（無効なものを除く）を
          // 確定する。ユーザーが A〜E をチェックした後、C〜E だけに一致する検索を入力した場合、
          // 表示中の集合と積集合を取ると A と B が黙って落ちる — ユーザーが求めていない部分的な削除になる。
          // 絞り込みは移動の補助であり、確定集合はユーザーが明示的にチェックしたものすべてである。
          //
          // 全セッション一覧の順に並べることで、受け取り側が確定時に絞り込みで隠れていた項目も含め、
          // 「N 件のセッションを削除しました」というフィードバックを表示順で出せるようにする。
          const orderedIds = sessionState.sessions
            .map((s) => s.sessionId)
            .filter((id) => checkedIds.has(id) && !disabledIdSet.has(id));
          if (orderedIds.length > 0) {
            onConfirmMulti(orderedIds);
            return;
          }
          // Commit set ended up empty — every checked id is disabled.
          // Don't fall through to single-select on the cursor row, that
          // would silently delete a different session than the one the
          // footer's "N selected" hint promised.
          // 確定集合が空になった — チェックされた ID がすべて無効だった。
          // カーソル行の単一選択へフォールスルーしてはならない。そうするとフッターの
          // 「N selected」表示が約束したものとは別のセッションを黙って削除してしまう。
          return;
        }
        const session = filteredSessions[selectedIndex];
        // Disabled rows render dimmed with a "cannot delete" hint; honor
        // that here so a stray Enter on the active session doesn't close
        // the dialog and leave the receiver to bounce back with an error.
        // 無効な行は「削除できない」というヒント付きで薄く描画される。ここでもそれを尊重し、
        // アクティブなセッション上でうっかり Enter を押してもダイアログが閉じて受け取り側が
        // エラーで差し戻す、ということが起きないようにする。
        if (session && !disabledIdSet.has(session.sessionId)) {
          onSelect(session.sessionId);
        }
        return;
      }

      // Arrow keys are mode-aware (cross between search and list).
      // Hoist Ctrl+P/Ctrl+N alongside as their readline-style equivalents so
      // they escape the search input the same way arrows do. Bare `k`/`j`
      // remain list-only further below (they would otherwise seed the search
      // query with the letter and the design intent — see the comment near
      // the `name === 'k'` branch — is that vim-style keys do not cross
      // modes).
      // 矢印キーはモードを意識する（検索とリストの間を行き来する）。
      // readline 風の同等キーである Ctrl+P/Ctrl+N もここに引き上げ、矢印と同じように検索入力から
      // 抜けられるようにする。修飾なしの `k`/`j` は後方でリストモード専用のまま
      // （そうしないとその文字で検索クエリが始まってしまう。設計意図 — `name === 'k'` の分岐付近の
      // コメント参照 — は、vim 風のキーではモードをまたがないことである）。
      // 【補足】検索モード中の上下キーは（候補があれば）リストモードへ戻るだけ。リストモードの
      // 先頭行で上キーを押すと検索モードへ入る。
      const isNavUp = name === 'up' || (ctrl && name === 'p');
      const isNavDown = name === 'down' || (ctrl && name === 'n');
      if (isNavUp || isNavDown) {
        const delta = isNavUp ? -1 : +1;
        const inSearch = viewMode === 'search';
        if (inSearch) {
          if (filteredSessions.length === 0) return;
          setViewMode('list');
          return;
        }
        if (
          delta === -1 &&
          filteredSessions.length > 0 &&
          selectedIndex === 0
        ) {
          setViewMode('search');
          return;
        }
        moveSelection(delta);
        return;
      }

      // While the search input is focused it owns the keyboard
      // exclusively: anything `handleSearchKey` doesn't claim is
      // intentionally swallowed (e.g. Ctrl+B, '/' typed as a query
      // char, etc.). The mode-independent shortcuts above (Ctrl+C,
      // Enter, ↑↓) are the only escape hatches. To make a list-mode
      // shortcut work in search, hoist it above this delegate the
      // way Enter / ↑↓ already are.
      // 検索入力にフォーカスがある間は、検索入力がキーボードを独占する: `handleSearchKey` が
      // 処理しないキーは意図的に握りつぶされる（例: Ctrl+B、クエリ文字として打った '/' など）。
      // 上にあるモード非依存のショートカット（Ctrl+C、Enter、↑↓）だけが脱出口である。
      // リストモードのショートカットを検索中にも効かせたい場合は、Enter / ↑↓ と同様に
      // この委譲より上に引き上げること。
      if (viewMode === 'search') {
        handleSearchKey(key);
        return;
      }

      // ── list mode ──
      // ── リストモード ──
      // 【補足】Esc は、検索クエリが残っていればクエリのクリア、空ならピッカーのキャンセル。
      if (name === 'escape') {
        if (searchQuery !== '') {
          setSearchQuery('');
        } else {
          onCancel();
        }
        return;
      }

      // `j`/`k` are list-mode navigation only — intentionally claimed
      // BEFORE the implicit-search-seed branch below, so typing `j`
      // never seeds the query with "j". vim users stay in list mode;
      // anyone wanting to search for a literal "j..." can press `/`
      // first to enter search explicitly.
      // `j`/`k` はリストモード専用の移動キー — 下の「暗黙の検索開始」の分岐より *前* に
      // 意図的に処理するので、`j` を打ってもクエリが "j" で始まることはない。vim ユーザーは
      // リストモードに留まり、文字通り "j..." を検索したい人は先に `/` を押して明示的に検索に入る。
      if (name === 'k') {
        moveSelection(-1);
        return;
      }
      if (name === 'j') {
        moveSelection(+1);
        return;
      }

      if (name === 'space') {
        // The constructor invariant ensures at most one of these is on.
        // 冒頭の不変条件チェックにより、これらのうち有効なのは高々 1 つ。
        if (enableMultiSelect) {
          const session = filteredSessions[selectedIndex];
          if (session) {
            toggleChecked(session.sessionId);
          }
          return;
        }
        if (enablePreview) {
          const session = filteredSessions[selectedIndex];
          if (session) {
            setPreviewSessionId(session.sessionId);
            setViewMode('preview');
          }
          return;
        }
      }

      // 【補足】Ctrl+B: 現在の Git ブランチで作られたセッションだけに絞り込む/解除する
      // （ブランチが不明なら何もしない）。
      if (ctrl && (name === 'b' || name === 'B')) {
        if (currentBranch) {
          setFilterByBranch((prev) => !prev);
        }
        return;
      }

      if (sequence === '/') {
        setViewMode('search');
        return;
      }

      if (isPrintableSearchChar(key)) {
        // Skip Space when it would seed a leading-whitespace query —
        // hits this branch only when enablePreview=false (otherwise
        // the Space-preview shortcut above already returned).
        // 先頭が空白のクエリになってしまう場合は Space を無視する — この分岐に来るのは
        // enablePreview=false のときだけ（そうでなければ上の Space プレビューのショートカットで
        // すでに return している）。
        if (sequence === ' ') {
          return;
        }
        setViewMode('search');
        setSearchQuery((q) => q + sequence);
      }
    },
    // 【補足】プレビュー中はプレビュー側コンポーネントがキー入力を処理するので、ここでは受け付けない。
    { isActive: isActive && viewMode !== 'preview' },
  );

  return {
    selectedIndex,
    sessionState,
    filteredSessions,
    filterByBranch,
    isLoading,
    scrollOffset,
    visibleSessions,
    showScrollUp,
    showScrollDown,
    loadMoreSessions,
    viewMode,
    previewSessionId,
    exitPreview,
    checkedIds,
    toggleChecked,
    disabledIdSet,
    searchQuery,
    isSearchActive: viewMode === 'search',
  };
}
