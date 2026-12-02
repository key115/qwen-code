// 【補足】このファイルの役割: サイドバーの「セッション検索」ダイアログ（コマンドパレット風）。
// 検索語を入力すると全ワークスペースのセッションをタイトル・内容で検索し、↑↓ で選択、Enter で開く。
// - WebShellSidebar.tsx から描画される。検索処理そのものは use-session-search.ts の useSessionSearch が担当。
// - キーボード操作（↑↓/Enter）は hooks/useListboxKeyboard.ts に委譲し、このファイルは表示とフォーカス管理を担う。
// - customContent が渡された場合（親が独自の一覧を描画するモード）は、内蔵の検索とキーボード操作を無効化する。
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CornerDownLeftIcon,
  LoaderCircleIcon,
  MessageCircleIcon,
  SearchIcon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { useListboxKeyboard } from '../../hooks/useListboxKeyboard';
import { Dialog, DialogClose, DialogContent, DialogTitle } from '../ui/dialog';
import { Input } from '../ui/input';
import { useSessionSearch } from './use-session-search';

// 【補足】Parameters<typeof f>[0] は関数 f の第 1 引数の型、ReturnType<...>['entries'][number] は
// 戻り値の entries 配列の要素型を取り出す TypeScript の型演算。型を二重定義せずにフックの型へ追従できる。
type SearchOptions = Parameters<typeof useSessionSearch>[0];
type SearchEntry = ReturnType<typeof useSessionSearch>['entries'][number];

// 【補足】検索オプション（query 以外）をそのまま受け取り、ダイアログ固有の props を追加する。
// restoreFocus: 閉じたときにフォーカスを戻す要素（検索ボタン）。additionalContent: 一覧の上に差し込む追加要素。
interface SessionSearchDialogProps extends Omit<SearchOptions, 'query'> {
  onClose: () => void;
  onSelect: (entry: SearchEntry) => void;
  restoreFocus: HTMLElement | null;
  customContent?: ReactNode;
  additionalContent?: ReactNode;
  onQueryChange: (query: string) => void;
}

// 【補足】text 中で最初に query と一致する箇所（大文字小文字を無視）を <mark> で強調表示する。
// query は正規表現のメタ文字をエスケープしてから RegExp にする（ユーザー入力をそのまま正規表現にしない）。
function Match({ text, query }: { text: string; query: string }) {
  if (!query) return text;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(escaped, 'i').exec(text);
  if (!match) return text;
  const start = match.index;
  const end = start + match[0].length;
  return (
    <>
      {text.slice(0, start)}
      <mark className="bg-transparent font-semibold text-foreground">
        {text.slice(start, end)}
      </mark>
      {text.slice(end)}
    </>
  );
}

export function SessionSearchDialog({
  onClose,
  onSelect,
  restoreFocus,
  customContent,
  additionalContent,
  onQueryChange,
  ...options
}: SessionSearchDialogProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const id = useId();
  // 【補足】customContent があるときは client を undefined にして内蔵検索のリクエストを発生させない。
  const { entries, loading, failed, retry } = useSessionSearch({
    ...options,
    client: customContent === undefined ? options.client : undefined,
    query,
  });
  // 【補足】選択位置を結果件数内に収める（0 件なら -1 = 選択なし）。activeId は aria-activedescendant 用の要素 ID。
  const activeIndex = Math.min(selected, entries.length - 1);
  const activeId = activeIndex >= 0 ? `${id}-${activeIndex}` : undefined;
  const trimmed = query.trim();

  // 【補足】選択中の行が見えるようにスクロールする。`?.(...)` は scrollIntoView が無い環境（テストの jsdom 等）でも落ちないため。
  useEffect(() => {
    if (activeId)
      document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeId]);

  useEffect(() => {
    // Radix dismisses on document capture and prevents the native IME
    // cancellation. Hide a composing Escape from that listener only, then
    // restore it before the event reaches the focused input (the same shape as
    // DialogShell's preserveImeEscape).
    //
    // 日本語
    // Radix はドキュメントのキャプチャフェーズでダイアログを閉じ（dismiss）、ネイティブの IME 変換キャンセルを妨げてしまう。
    // そこで、IME 変換中の Escape をそのリスナーからだけ隠し、フォーカス中の入力欄に届く前に元へ戻す
    // （DialogShell の preserveImeEscape と同じ形）。
    // 【補足】具体的な手順:
    // 1. window のキャプチャで先に keydown を受け、変換中（isComposing または keyCode 229）の Escape なら
    //    event.key を一時的に 'Process' に見せかける → Radix は Escape と認識せずダイアログを閉じない。
    // 2. document のキャプチャに一度だけのリスナーを登録し、そこで上書きした key を削除して本来の 'Escape' に戻す。
    // 結果として、日本語入力の変換取り消し（Escape）でダイアログが閉じてしまう問題を防ぐ。
    const preserveImeEscape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        (!event.isComposing && event.keyCode !== 229)
      ) {
        return;
      }
      Object.defineProperty(event, 'key', {
        configurable: true,
        value: 'Process',
      });
      document.addEventListener(
        'keydown',
        (currentEvent) => {
          if (currentEvent === event) Reflect.deleteProperty(event, 'key');
        },
        { capture: true, once: true },
      );
    };
    window.addEventListener('keydown', preserveImeEscape, { capture: true });
    return () =>
      window.removeEventListener('keydown', preserveImeEscape, {
        capture: true,
      });
  }, []);

  // 【補足】選択確定: ダイアログを閉じてから親に選択されたセッションを通知する（親が該当セッションを開く）。
  const select = (entry: SearchEntry) => {
    onClose();
    onSelect(entry);
  };

  // 【補足】↑↓/Enter のキーボード操作。keyboardMode はキーボード操作中かどうかで、その間はマウスホバーの強調を抑える。
  const { keyboardMode } = useListboxKeyboard({
    itemCount: entries.length,
    activeIndex,
    onActiveIndexChange: setSelected,
    onConfirm: (index) => {
      const entry = entries[index];
      if (entry) select(entry);
    },
    enabled: customContent === undefined,
    scope: panelRef,
  });

  // 【補足】描画構成:
  // - Dialog は常に open で描画し、閉じる操作（Esc・外側クリック・× ボタン）は onOpenChange(false) → onClose で親へ委ねる。
  // - 開いたときは検索欄へフォーカス、閉じたときは restoreFocus（まだ DOM にあれば）へフォーカスを戻す。
  // - 入力のたびに選択を先頭へ戻し、一覧を最上部へスクロールする。
  // - 一覧は ARIA の listbox/option パターン。マウス移動（pointerType === 'mouse'）でのみ選択を追従させる
  //   （タッチでは追従させない）。ワークスペース名は表示名 → パスの末尾 → パス全体の順で決める。
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        ref={panelRef}
        showCloseButton={false}
        aria-describedby={undefined}
        className="flex w-[92vw] max-w-[48rem] flex-col gap-0 overflow-hidden rounded-2xl p-0 shadow-2xl sm:max-w-[48rem]"
        // The dialog portals outside the drawer subtree. These two markers are
        // what the App-level drawer guards key on: [data-web-shell-dialog]
        // keeps touch scrolling alive, and [data-keyboard-scope] leaves Escape
        // to the dialog instead of the drawer behind it.
        // このダイアログはドロワー（drawer）のサブツリー外にポータル描画される。App 側のドロワーのガードは
        // 次の 2 つのマーカーを見ている: [data-web-shell-dialog] はタッチスクロールを有効に保ち、
        // [data-keyboard-scope] は Escape を背後のドロワーではなくダイアログに処理させる。
        data-web-shell-dialog
        data-keyboard-scope
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          inputRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (restoreFocus?.isConnected) restoreFocus.focus();
        }}
      >
        <DialogTitle className="sr-only">{t('sidebar.search')}</DialogTitle>
        <div className="flex h-16 shrink-0 items-center gap-3 border-b border-border/60 px-5">
          <SearchIcon
            className="size-5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            ref={inputRef}
            value={query}
            placeholder={t('sidebar.searchPlaceholder')}
            aria-label={t('sidebar.search')}
            autoComplete="off"
            aria-controls={customContent === undefined ? id : undefined}
            aria-activedescendant={
              customContent === undefined ? activeId : undefined
            }
            className="h-full rounded-none border-0 bg-transparent px-0 text-base shadow-none focus-visible:border-transparent focus-visible:ring-0 md:text-base dark:bg-transparent"
            onChange={(event) => {
              setQuery(event.target.value);
              setSelected(0);
              listRef.current?.scrollTo?.({ top: 0 });
              onQueryChange(event.target.value);
            }}
          />
          {loading && customContent === undefined && (
            <LoaderCircleIcon
              aria-label={t('common.loading')}
              className="size-4 shrink-0 animate-spin text-muted-foreground"
            />
          )}
          <DialogClose
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
            aria-label={t('common.close')}
          >
            <XIcon className="size-4" />
          </DialogClose>
        </div>
        <div
          ref={listRef}
          className="h-[min(440px,60dvh)] overflow-y-auto overscroll-contain p-2"
        >
          {additionalContent}
          {customContent !== undefined ? (
            customContent
          ) : (
            <>
              <div className="px-3 pt-2 pb-3 text-xs font-medium text-muted-foreground">
                {trimmed
                  ? t('sidebar.searchResults')
                  : t('sidebar.recentSessions')}
              </div>
              {failed && (
                <div
                  role="status"
                  className="flex items-center justify-between gap-3 px-3 pb-3 text-xs text-muted-foreground"
                >
                  <span>{t('sidebar.searchPartialFailure')}</span>
                  <button
                    type="button"
                    onClick={retry}
                    className="shrink-0 rounded px-2 py-1 text-foreground hover:bg-accent"
                  >
                    {t('common.retry')}
                  </button>
                </div>
              )}
              <div
                id={id}
                role="listbox"
                aria-label={t('sidebar.searchResults')}
                aria-busy={loading}
              >
                {entries.map((entry, index) => {
                  const title =
                    entry.session.displayName?.trim() ||
                    t('sidebar.untitledSession');
                  const workspaceName = entry.workspaceCwd
                    ? options.workspaces.find(
                        (workspace) => workspace.cwd === entry.workspaceCwd,
                      )?.displayName ||
                      entry.workspaceCwd.split(/[\\/]/).filter(Boolean).pop() ||
                      entry.workspaceCwd
                    : t('sidebar.noWorkspace');
                  return (
                    <div
                      id={`${id}-${index}`}
                      key={JSON.stringify([
                        entry.workspaceCwd,
                        entry.session.sessionId,
                      ])}
                      role="option"
                      aria-selected={index === activeIndex}
                      className={`group flex cursor-pointer items-center gap-3 rounded-lg px-3 py-3 ${
                        index === activeIndex
                          ? 'bg-accent'
                          : keyboardMode
                            ? ''
                            : 'hover:bg-accent/60'
                      }`}
                      onPointerMove={(event) => {
                        if (event.pointerType === 'mouse') setSelected(index);
                      }}
                      onClick={() => select(entry)}
                    >
                      <MessageCircleIcon
                        className="size-[18px] shrink-0 text-muted-foreground"
                        strokeWidth={1.5}
                        aria-hidden="true"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm text-foreground">
                          <Match text={title} query={trimmed} />
                        </div>
                        {entry.snippet && (
                          <div className="mt-1 truncate text-xs text-muted-foreground">
                            <Match text={entry.snippet} query={trimmed} />
                          </div>
                        )}
                      </div>
                      <span
                        title={entry.workspaceCwd}
                        className="max-w-24 truncate text-xs text-muted-foreground"
                      >
                        {workspaceName}
                      </span>
                      <CornerDownLeftIcon
                        className={`hidden size-3.5 shrink-0 text-muted-foreground sm:block ${index === activeIndex ? '' : 'invisible'}`}
                        aria-hidden="true"
                      />
                    </div>
                  );
                })}
              </div>
              {!entries.length && !failed && (
                <div
                  role="status"
                  className="flex h-60 flex-col items-center justify-center gap-3 px-6 text-center"
                >
                  <SearchIcon
                    className="size-7 text-muted-foreground/60"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <p className="text-sm text-muted-foreground">
                    {loading
                      ? t('sidebar.searchLoading')
                      : trimmed
                        ? t('sidebar.searchEmpty')
                        : t('sidebar.searchRecentEmpty')}
                  </p>
                  {!loading && trimmed && (
                    <p className="text-xs text-muted-foreground">
                      {t('sidebar.searchEmptyHint')}
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </div>
        <div className="flex min-h-10 shrink-0 items-center gap-4 border-t border-border/60 px-5 text-[11px] text-muted-foreground">
          {customContent === undefined && (
            <>
              <span className="flex items-center gap-1">
                <ArrowUpIcon className="size-3" />
                <ArrowDownIcon className="size-3" />
                {t('sidebar.searchNavigate')}
              </span>
              <span className="flex items-center gap-1">
                <CornerDownLeftIcon className="size-3" />
                {t('sidebar.searchOpen')}
              </span>
            </>
          )}
          <span className="ml-auto flex items-center gap-1.5">
            <kbd className="rounded border border-border px-1">Esc</kbd>
            {t('common.close')}
          </span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
