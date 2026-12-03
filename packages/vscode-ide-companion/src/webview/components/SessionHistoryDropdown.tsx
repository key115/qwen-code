/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: VS Code 拡張の Webview ヘッダーにある「履歴」ボタンで開く、
// 過去セッション一覧のドロップダウン（モーダルダイアログ）を描画する React コンポーネント。
// - EmbeddedApp.tsx が sessionHistoryOpen のときに描画し、一覧データ（sessions）や
//   読み込み状態、選択/名前変更/削除/追加読み込みのコールバックを props で渡す。
// - セッション一覧自体はデーモン（qwen serve）から DaemonClient 経由で取得され、
//   ページング（cursor）で追加読み込みされる。このコンポーネントは表示と操作 UI だけを担当する。
// - 機能: 日付グループ分け（今日/昨日/今週/それ以前）、名前での絞り込み、インライン名前変更、
//   2 段階確認付き削除、スクロール末尾での自動追加読み込み、キーボード操作とフォーカス管理（アクセシビリティ）。
import { useEffect, useRef, useState } from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { ChromeStrings } from '../strings.js';
import { LoaderCircle, Pencil, Search, Trash2 } from 'lucide-react';

// 【補足】props の定義。主なもの:
// - sessions: 表示するセッション要約の配列（readonly = この配列を変更しないことを型で保証）。
// - currentSessionId: 現在開いているセッション。一覧で選択状態にし、削除ボタンを出さない。
// - searchQuery / onSearchChange: 検索文字列の状態は親（EmbeddedApp）が保持する「制御コンポーネント」方式。
// - hasMore / onLoadMore: まだ取得していない古いセッションがあるか、追加取得の要求。
// - onRename / onDelete: デーモンへの更新を行う非同期処理（Promise を返す）。
interface SessionHistoryDropdownProps {
  t: ChromeStrings;
  sessions: readonly DaemonSessionSummary[];
  currentSessionId?: string;
  searchQuery: string;
  loading: boolean;
  hasMore: boolean;
  error?: string;
  onSearchChange: (query: string) => void;
  onSelect: (session: DaemonSessionSummary) => void;
  onRename: (session: DaemonSessionSummary, title: string) => Promise<void>;
  onDelete: (session: DaemonSessionSummary) => Promise<void>;
  onLoadMore: () => void;
  onClose: () => void;
}

// 【補足】セッションを更新日時で「今日 / 昨日 / 今週 / それ以前」の 4 グループに振り分ける。
// 1. ローカル時刻の 0 時を基準に today・yesterday・weekStart（今週の月曜 0 時）を作る。
// 2. 各セッションの updatedAt（無ければ createdAt）の「日付部分」と比較してラベルを決める。
//    日時が無い/不正なものは「それ以前」に入れる。
// 3. Map は挿入順を保持するので、グループは常に today → older の順で返る。空のグループは除外。
// ラベル文字列（翻訳済み）を Map のキーにしているのは、そのまま見出しとして表示するため。
function groupSessions(
  sessions: readonly DaemonSessionSummary[],
  t: ChromeStrings,
) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  // Monday-first start of the current calendar week, derived from the same
  // local day boundary as `today`/`yesterday`. Use setDate rather than
  // millisecond arithmetic so a DST transition cannot shift the bucket edge.
  // 日本語
  // 月曜始まりで数えた「今週の開始日」。today / yesterday と同じローカル日付の境界から求める。
  // ミリ秒の引き算ではなく setDate を使うのは、夏時間（DST）の切り替えで境界がずれないようにするため。
  // 【補足】getDay() は日曜=0〜土曜=6。(getDay() + 6) % 7 で月曜=0〜日曜=6 に変換し、その日数だけ戻す。
  const weekStart = new Date(today);
  weekStart.setDate(today.getDate() - ((today.getDay() + 6) % 7));
  const groups = new Map<string, DaemonSessionSummary[]>([
    [t('group.today'), []],
    [t('group.yesterday'), []],
    [t('group.thisWeek'), []],
    [t('group.older'), []],
  ]);

  for (const session of sessions) {
    const timestamp = session.updatedAt ?? session.createdAt;
    const date = timestamp ? new Date(timestamp) : undefined;
    let label = t('group.older');
    if (date && !Number.isNaN(date.getTime())) {
      const day = new Date(date);
      day.setHours(0, 0, 0, 0);
      if (day.getTime() === today.getTime()) label = t('group.today');
      else if (day.getTime() === yesterday.getTime()) {
        label = t('group.yesterday');
      } else if (day.getTime() >= weekStart.getTime()) {
        label = t('group.thisWeek');
      }
    }
    groups.get(label)?.push(session);
  }

  return Array.from(groups, ([label, entries]) => ({
    label,
    sessions: entries,
  })).filter((group) => group.sessions.length > 0);
}

// 【補足】各行の右端に出す相対時刻（「今」「5m」「3h」「昨日」「4d」、7 日以上は日付）を作る。
// 不正な日時文字列だと getTime() が NaN になり elapsed も NaN になるので、Number.isFinite で弾いて空文字を返す。
function timeAgo(timestamp: string | undefined, t: ChromeStrings): string {
  if (!timestamp) return '';
  const elapsed = Date.now() - new Date(timestamp).getTime();
  if (!Number.isFinite(elapsed)) return '';
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return t('time.now');
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(elapsed / 3_600_000);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(elapsed / 86_400_000);
  if (days === 1) return t('group.yesterday');
  if (days < 7) return `${days}d`;
  return new Date(timestamp).toLocaleDateString();
}

/**
 * Row actions are revealed by hover *or* keyboard focus. Gating them on a
 * React `hovered` flag alone left rename and delete unreachable without a
 * mouse, and unmounting the focused button on mouse-out drops focus to
 * `<body>`; CSS keeps them mounted and reachable.
 *
 * 日本語
 * 行の操作ボタン（名前変更・削除）は、マウスのホバー「または」キーボードフォーカスで表示する。
 * React の `hovered` フラグだけで出し分けると、マウスなしでは名前変更・削除に到達できず、
 * さらにマウスが離れたときにフォーカス中のボタンがアンマウント（DOM から削除）されて
 * フォーカスが `<body>` に落ちてしまう。CSS で visibility を切り替えれば、ボタンは常に
 * マウントされたまま操作可能になる。
 * 【補足】`data-confirming` 属性が付いた行（削除確認中）は、ホバーが外れても表示し続ける。
 */
const DROPDOWN_CSS = `
  .qwen-session-row-actions { visibility: hidden; }
  .qwen-session-row:hover .qwen-session-row-actions,
  .qwen-session-row:focus-within .qwen-session-row-actions,
  .qwen-session-row-actions[data-confirming] { visibility: visible; }
  .qwen-session-row:focus-visible,
  .qwen-session-search:focus-visible,
  .qwen-session-icon-button:focus-visible {
    outline: 1px solid var(--vscode-focusBorder);
    outline-offset: -1px;
  }
  .qwen-session-icon-button:hover {
    background: var(--vscode-toolbar-hoverBackground);
  }
`;

// 【補足】ドロップダウン本体。状態（useState）と参照（useRef）の役割:
// - searchRef / renameRef: 検索欄・名前変更欄の DOM 要素への参照（フォーカス制御用）。
// - cancelRenameRef: Escape で名前変更を取り消したことを onBlur 側に伝えるフラグ。
//   useRef は再描画を起こさない可変の箱で、イベントハンドラ間で値を共有するのに使う。
// - hoveredId: マウスが乗っている行（背景色の強調用）。
// - renamingId / renameValue: 名前変更中の行と入力中の文字列。
// - confirmDeleteId: 削除ボタンを 1 回押して「削除しますか?」確認状態になっている行。
export function SessionHistoryDropdown({
  t,
  sessions,
  currentSessionId,
  searchQuery,
  loading,
  hasMore,
  error,
  onSearchChange,
  onSelect,
  onRename,
  onDelete,
  onLoadMore,
  onClose,
}: SessionHistoryDropdownProps) {
  const searchRef = useRef<HTMLInputElement>(null);
  const renameRef = useRef<HTMLInputElement>(null);
  const cancelRenameRef = useRef(false);
  const [hoveredId, setHoveredId] = useState<string>();
  const [renamingId, setRenamingId] = useState<string>();
  const [renameValue, setRenameValue] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string>();

  // 【補足】開いた直後（初回マウント時のみ。依存配列が []）に検索欄へフォーカスする。
  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  // A stale "Delete?" must not survive a change of what is on screen.
  // 古い「削除しますか?」確認状態を、表示内容が変わった（検索文字列が変わった）後まで残してはならない。
  useEffect(() => {
    setConfirmDeleteId(undefined);
  }, [searchQuery]);

  // 【補足】名前変更の開始・終了時のフォーカス制御。
  // - 開始時（renamingId がセット）: 入力欄にフォーカスし、既存の名前を全選択する。
  // - 終了時（renamingId が undefined に戻る）: 直前に編集していた行（lastRenamingIdRef で記憶）を
  //   data-session-id 属性で探してフォーカスを戻す。行が消えていれば検索欄に戻す。
  const lastRenamingIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (renamingId) {
      lastRenamingIdRef.current = renamingId;
      renameRef.current?.focus();
      renameRef.current?.select();
      return;
    }
    const finished = lastRenamingIdRef.current;
    if (!finished) return;
    lastRenamingIdRef.current = undefined;
    // The rename input unmounts when the rename ends; without a restore,
    // focus falls to <body> and the dialog stops receiving key events.
    // 名前変更が終わると入力欄はアンマウントされる。フォーカスを戻さないと
    // <body> に落ちてしまい、ダイアログがキーイベントを受け取れなくなる。
    const row = Array.from(
      document.querySelectorAll<HTMLElement>(
        '#qwen-session-history [data-session-id]',
      ),
    ).find((element) => element.dataset.sessionId === finished);
    (row ?? searchRef.current)?.focus();
  }, [renamingId]);

  // Focus can also land on <body> when a focused element unmounts (a deleted
  // row) or non-focusable content is clicked. Those events never pass
  // through the dialog div's onKeyDown, so guard Escape and re-trap Tab at
  // the window level while the dropdown is mounted.
  // 日本語
  // フォーカス中の要素がアンマウントされた場合（削除された行など）や、フォーカスできない
  // 要素をクリックした場合にも、フォーカスが <body> に落ちることがある。そうしたキー操作は
  // ダイアログ div の onKeyDown を通らないので、ドロップダウン表示中は window レベルで
  // Escape を処理し、Tab をダイアログ内（検索欄）に再び閉じ込める。
  // 【補足】ダイアログ内にフォーカスがある Tab はここでは何もしない（下の div の onKeyDown が処理）。
  // クリーンアップ関数（return のアロー関数）でリスナーを外し、アンマウント後のリークを防ぐ。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
        return;
      }
      if (
        event.key !== 'Tab' ||
        document
          .getElementById('qwen-session-history')
          ?.contains(document.activeElement)
      ) {
        return;
      }
      event.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  // 【補足】検索文字列による絞り込み（大文字小文字を区別しない部分一致）。
  // クライアント側で、既に取得済みの sessions だけを対象に絞り込む。
  const filtered = searchQuery.trim()
    ? sessions.filter((session) =>
        (session.displayName ?? 'Untitled')
          .toLowerCase()
          .includes(searchQuery.trim().toLowerCase()),
      )
    : sessions;

  // 【補足】名前変更の確定処理。入力欄の onBlur（Enter でも blur させる）から呼ばれる。
  // Escape で取り消された場合・空文字・変更なしの場合はデーモンに送らない。
  // 実際の更新は親の onRename（EmbeddedApp がデーモン API を呼ぶ）に委ねる。
  const finishRename = async (session: DaemonSessionSummary) => {
    const cancelled = cancelRenameRef.current;
    cancelRenameRef.current = false;
    const title = renameValue.trim();
    setRenamingId(undefined);
    if (!cancelled && title && title !== (session.displayName ?? '')) {
      await onRename(session, title);
    }
  };

  // 【補足】描画構造:
  // 1. 画面全体を覆う透明ボタン（背景クリックで閉じる）。
  // 2. role="dialog" aria-modal のダイアログ本体。クリックは stopPropagation して背景に伝えない。
  //    onKeyDown で Escape → 閉じる、Tab → ダイアログ内でフォーカスを循環させる（フォーカストラップ）。
  // 3. 検索欄。↓/Home で先頭行、↑/End で最終行へフォーカスを移す。
  // 4. エラー表示、role="listbox" の一覧（日付グループ → 各行 role="option"）。
  //    末尾から 48px 以内までスクロールし、続きがあり読み込み中でなければ onLoadMore を呼ぶ（無限スクロール）。
  // 5. 各行: クリック/Enter/Space で選択、↑↓/Home/End で行間移動。名前変更中は入力欄を表示。
  //    削除は 2 段階（ゴミ箱 → 「削除?」ボタン）で、現在のセッションは削除不可。
  // 6. 空表示・読み込み中表示・「さらに読み込む」ボタン。
  return (
    <>
      <button
        type="button"
        aria-label={t('session.closeHistory')}
        onClick={onClose}
        style={{
          position: 'absolute',
          inset: 0,
          zIndex: 999,
          padding: 0,
          border: 0,
          background: 'transparent',
        }}
      />
      <div
        id="qwen-session-history"
        role="dialog"
        aria-modal="true"
        aria-label={t('header.history')}
        style={{
          position: 'absolute',
          top: 30,
          left: 10,
          zIndex: 1000,
          display: 'flex',
          width: 'min(400px, calc(100% - 20px))',
          maxHeight: 'min(500px, calc(100% - 42px))',
          flexDirection: 'column',
          overflow: 'hidden',
          border:
            '1px solid var(--vscode-menu-border, var(--vscode-panel-border))',
          borderRadius: 6,
          background:
            'var(--vscode-menu-background, var(--vscode-sideBar-background))',
          color: 'var(--vscode-menu-foreground, var(--vscode-foreground))',
          boxShadow: '0 4px 16px rgba(0, 0, 0, 0.28)',
        }}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Escape') {
            onClose();
            return;
          }
          // `aria-modal` promises the dialog contains focus; without a trap
          // Tab walks into the transcript behind the overlay.
          // `aria-modal` は「フォーカスがダイアログ内に留まる」ことを約束する属性。トラップしないと
          // Tab でオーバーレイの背後にある会話ログ（transcript）へフォーカスが移ってしまう。
          if (event.key !== 'Tab') return;
          const focusable = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>(
              'input, button, [tabindex]:not([tabindex="-1"])',
            ),
          ).filter((element) => element.tabIndex !== -1);
          if (focusable.length === 0) return;
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          const active = document.activeElement;
          if (event.shiftKey && active === first) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && active === last) {
            event.preventDefault();
            first.focus();
          }
        }}
      >
        <style>{DROPDOWN_CSS}</style>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '8px 10px',
            borderBottom:
              '1px solid var(--vscode-menu-separatorBackground, var(--vscode-panel-border))',
          }}
        >
          <Search size={15} aria-hidden="true" style={{ opacity: 0.65 }} />
          <input
            ref={searchRef}
            type="text"
            className="qwen-session-search"
            aria-label={t('session.searchLabel')}
            placeholder={t('session.searchPlaceholder')}
            value={searchQuery}
            onChange={(event) => onSearchChange(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key !== 'ArrowDown' &&
                event.key !== 'ArrowUp' &&
                event.key !== 'Home' &&
                event.key !== 'End'
              ) {
                return;
              }
              const rows = Array.from(
                event.currentTarget
                  .closest('[role="dialog"]')
                  ?.querySelectorAll<HTMLElement>('[role="option"]') ?? [],
              );
              if (rows.length === 0) return;
              event.preventDefault();
              const index =
                event.key === 'ArrowUp' || event.key === 'End'
                  ? rows.length - 1
                  : 0;
              rows[index]?.focus();
            }}
            style={{
              minWidth: 0,
              flex: 1,
              padding: 0,
              border: 0,
              outline: 0,
              background: 'transparent',
              color: 'inherit',
              font: 'inherit',
            }}
          />
        </div>

        {error && (
          <div
            role="alert"
            style={{
              padding: '6px 10px',
              borderBottom: '1px solid var(--vscode-panel-border)',
              color: 'var(--vscode-errorForeground)',
              fontSize: 12,
            }}
          >
            {error}
          </div>
        )}

        <div
          role="listbox"
          aria-label={t('session.listLabel')}
          style={{
            minWidth: 0,
            overflowX: 'hidden',
            overflowY: 'auto',
            padding: 6,
          }}
          onScroll={(event) => {
            const element = event.currentTarget;
            if (
              element.scrollHeight - element.scrollTop - element.clientHeight <
                48 &&
              hasMore &&
              !loading
            ) {
              onLoadMore();
            }
          }}
        >
          {groupSessions(filtered, t).map((group) => (
            <div role="group" aria-label={group.label} key={group.label}>
              <div
                aria-hidden="true"
                style={{
                  padding: '7px 8px 4px',
                  color: 'var(--vscode-descriptionForeground)',
                  fontSize: 11,
                  fontWeight: 600,
                }}
              >
                {group.label}
              </div>
              {group.sessions.map((session) => {
                const active = session.sessionId === currentSessionId;
                const hovered = session.sessionId === hoveredId;
                const renaming = session.sessionId === renamingId;
                return (
                  <div
                    key={session.sessionId}
                    role="option"
                    className="qwen-session-row"
                    aria-selected={active}
                    tabIndex={renaming ? -1 : 0}
                    data-session-id={session.sessionId}
                    onMouseEnter={() => setHoveredId(session.sessionId)}
                    onMouseLeave={() => {
                      setHoveredId(undefined);
                      // Don't leave a primed "Delete?" behind on a row the
                      // pointer has left.
                      // ポインターが離れた行に、押す準備ができた「削除?」を残さない。
                      setConfirmDeleteId((current) =>
                        current === session.sessionId ? undefined : current,
                      );
                    }}
                    style={{
                      display: 'flex',
                      minHeight: 26,
                      alignItems: 'center',
                      gap: 6,
                      padding: '4px 8px',
                      overflow: 'hidden',
                      borderRadius: 4,
                      background: active
                        ? 'var(--vscode-list-activeSelectionBackground)'
                        : hovered
                          ? 'var(--vscode-list-hoverBackground)'
                          : 'transparent',
                      color: active
                        ? 'var(--vscode-list-activeSelectionForeground)'
                        : 'inherit',
                      cursor: renaming ? 'default' : 'pointer',
                    }}
                    onClick={() => {
                      if (active || renaming) return;
                      onSelect(session);
                    }}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget || renaming) {
                        return;
                      }
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        if (!active) onSelect(session);
                        return;
                      }
                      if (
                        event.key !== 'ArrowDown' &&
                        event.key !== 'ArrowUp' &&
                        event.key !== 'Home' &&
                        event.key !== 'End'
                      ) {
                        return;
                      }
                      event.preventDefault();
                      // Groups wrap rows, so walk up to the listbox — the
                      // immediate parent only holds one date group.
                      // 行は日付グループで包まれているので listbox まで遡る。直接の親は
                      // 1 つの日付グループしか含まないため。
                      const rows = Array.from(
                        event.currentTarget
                          .closest('[role="listbox"]')
                          ?.querySelectorAll<HTMLElement>('[role="option"]') ??
                          [],
                      );
                      const index = rows.indexOf(event.currentTarget);
                      const nextIndex =
                        event.key === 'Home'
                          ? 0
                          : event.key === 'End'
                            ? rows.length - 1
                            : Math.max(
                                0,
                                Math.min(
                                  rows.length - 1,
                                  index + (event.key === 'ArrowDown' ? 1 : -1),
                                ),
                              );
                      rows[nextIndex]?.focus();
                    }}
                  >
                    {renaming ? (
                      <input
                        ref={renameRef}
                        maxLength={200}
                        value={renameValue}
                        onChange={(event) => setRenameValue(event.target.value)}
                        onClick={(event) => event.stopPropagation()}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            event.currentTarget.blur();
                          }
                          if (event.key === 'Escape') {
                            event.preventDefault();
                            event.stopPropagation();
                            cancelRenameRef.current = true;
                            setRenamingId(undefined);
                          }
                        }}
                        onBlur={() => void finishRename(session)}
                        style={{
                          minWidth: 0,
                          flex: 1,
                          padding: '3px 6px',
                          border: '1px solid var(--vscode-focusBorder)',
                          borderRadius: 3,
                          outline: 0,
                          background: 'var(--vscode-input-background)',
                          color: 'var(--vscode-input-foreground)',
                          font: 'inherit',
                        }}
                      />
                    ) : (
                      <span
                        style={{
                          minWidth: 0,
                          flex: 1,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          fontWeight: active ? 600 : 400,
                        }}
                      >
                        {session.displayName || t('session.untitled')}
                      </span>
                    )}

                    {!renaming && (
                      <span
                        className="qwen-session-row-actions"
                        {...(confirmDeleteId === session.sessionId
                          ? { 'data-confirming': '' }
                          : {})}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 2,
                        }}
                      >
                        <button
                          type="button"
                          className="qwen-session-icon-button"
                          title={t('session.rename')}
                          aria-label={t('session.renameLabel')}
                          onClick={(event) => {
                            event.stopPropagation();
                            cancelRenameRef.current = false;
                            setRenamingId(session.sessionId);
                            setRenameValue(session.displayName ?? '');
                          }}
                          style={iconButtonStyle}
                        >
                          <Pencil size={13} aria-hidden="true" />
                        </button>
                        {!active &&
                          (confirmDeleteId === session.sessionId ? (
                            <button
                              type="button"
                              className="qwen-session-icon-button"
                              aria-label={t('session.deleteConfirmLabel')}
                              onClick={(event) => {
                                event.stopPropagation();
                                setConfirmDeleteId(undefined);
                                void onDelete(session);
                              }}
                              style={{
                                ...iconButtonStyle,
                                width: 'auto',
                                padding: '0 5px',
                                color: 'var(--vscode-errorForeground)',
                              }}
                            >
                              {t('session.deleteConfirm')}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="qwen-session-icon-button"
                              title={t('session.delete')}
                              aria-label={t('session.deleteLabel')}
                              onClick={(event) => {
                                event.stopPropagation();
                                setConfirmDeleteId(session.sessionId);
                              }}
                              style={iconButtonStyle}
                            >
                              <Trash2 size={13} aria-hidden="true" />
                            </button>
                          ))}
                      </span>
                    )}
                    {!renaming ? (
                      <span
                        style={{
                          flex: '0 0 auto',
                          opacity: 0.6,
                          fontSize: 11,
                        }}
                      >
                        {timeAgo(session.updatedAt ?? session.createdAt, t)}
                      </span>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ))}

          {!loading && !hasMore && filtered.length === 0 && (
            <div
              style={{
                padding: 20,
                textAlign: 'center',
                color: 'var(--vscode-descriptionForeground)',
              }}
            >
              {searchQuery ? t('session.emptyFiltered') : t('session.empty')}
            </div>
          )}
          {loading && (
            <div
              role="status"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 7,
                padding: 12,
                color: 'var(--vscode-descriptionForeground)',
              }}
            >
              <LoaderCircle
                size={15}
                aria-hidden="true"
                style={{ animation: 'qwen-vscode-spin 0.8s linear infinite' }}
              />
              {t('session.loading')}
            </div>
          )}
        </div>
        {hasMore && !loading && (
          <button
            type="button"
            className="qwen-session-icon-button"
            onClick={onLoadMore}
            style={{
              padding: 8,
              border: 0,
              borderRadius: 3,
              background: 'transparent',
              color: 'inherit',
              font: 'inherit',
              cursor: 'pointer',
            }}
          >
            {t('session.loadMore')}
          </button>
        )}
      </div>
    </>
  );
}

// 【補足】行内のアイコンボタン共通スタイル。`as const` で各値をリテラル型として固定し、
// style prop（CSSProperties）に渡したときに 'inline-flex' などが string に広がって型エラーになるのを防ぐ。
const iconButtonStyle = {
  display: 'inline-flex',
  width: 22,
  height: 22,
  alignItems: 'center',
  justifyContent: 'center',
  padding: 0,
  border: 0,
  borderRadius: 3,
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
} as const;
