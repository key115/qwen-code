// 【補足】このファイルの役割: モバイル（タッチ端末）でセッション行を長押し/「…」したときに下からせり上がる
// アクションシート（ボトムシート。vaul ライブラリの Drawer を使用）。
// - WebShellSidebar.tsx が描画し、表示するアクション一覧（ピン留め・名前変更・PR 紐付け・自動修正・グループ・
//   アーカイブ・エクスポート・分割表示・削除）や実処理は props の actions / groupPicker で受け取る。
// - 上部にセッション詳細（SessionDetailsTooltip.tsx の SessionDetailsContent を variant="sheet" で）を表示できる。
// - 2 ページ構成: 'root'（アクション一覧）と 'group'（グループ/色の選択サブページ）。
// - 名前変更・削除などダイアログを開くアクションは、シートが閉じきってから実行する（下の closeAndRun / finishClose）。
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import type {
  DaemonSessionGroupColor,
  DaemonSessionGroupPresetColor,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowLeftIcon,
  CheckIcon,
  ChevronRightIcon,
  Columns2Icon,
  DownloadIcon,
  EyeIcon,
  FolderInputIcon,
  GitPullRequestIcon,
  PencilIcon,
  PinIcon,
  PlusIcon,
  RotateCwIcon,
  Trash2Icon,
  WrenchIcon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Drawer, DrawerContent, DrawerTitle } from '../ui/drawer';
import { SessionDetailsContent } from './SessionDetailsTooltip';
import styles from './WebShellSidebar.module.css';

export type SessionActionSheetItemId =
  | 'pin'
  | 'rename'
  | 'bindPr'
  | 'autofixOpen'
  | 'autofixResume'
  | 'autofixStart'
  | 'group'
  | 'archive'
  | 'unarchive'
  | 'export'
  | 'split'
  | 'delete';

// 【補足】アクション 1 件の定義。
// - destructive: 削除など破壊的操作（下段に区切って赤字で表示）。
// - opensDialog: 実行するとダイアログを開く（シートを閉じ終えてから onSelect を呼ぶ）。
// - opensGroupSubpage: グループ選択サブページへ遷移する（groupPicker.onLoad の完了を待つ）。
// - disabledTitle: 無効時の理由（ツールチップと、ボタン下の補足文として表示）。
export interface SessionActionSheetItem {
  key?: string;
  id: SessionActionSheetItemId;
  label: string;
  disabled?: boolean;
  disabledTitle?: string;
  destructive?: boolean;
  opensDialog?: boolean;
  opensGroupSubpage?: boolean;
  trailingLabel?: string;
  onSelect: () => void;
}

export interface SessionActionSheetGroupItem {
  id: string;
  name: string;
  color: DaemonSessionGroupColor;
}

// 【補足】グループ選択サブページ用のデータと操作。onLoad はグループ一覧の読み込みで、成功時 true を返す。
// 「未分類」・プリセット色・ユーザー定義グループ・新規作成から選べる。
export interface SessionActionSheetGroupPicker {
  loading: boolean;
  groups: readonly SessionActionSheetGroupItem[];
  colorOptions: readonly DaemonSessionGroupPresetColor[];
  selectedGroupId: string | null;
  selectedColor: DaemonSessionGroupPresetColor | null;
  onLoad: () => Promise<boolean>;
  onAssignGroup: (groupId: string | null) => void;
  onAssignColor: (color: DaemonSessionGroupPresetColor) => void;
  onCreateGroup: () => void;
}

// 【補足】returnFocusEl: シートを閉じたときにフォーカスを戻す要素（開いた元のボタン等）。
// showDetails: 上部にセッション詳細を表示するか。readOnly: 詳細内の操作を無効化する（閲覧専用セッション等）。
export interface SessionActionSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  session: DaemonSessionSummary | null;
  label: string;
  time: string;
  completedUnread: boolean;
  statusLabel?: string;
  workspaceLabel?: string;
  readOnly?: boolean;
  showDetails: boolean;
  actions: readonly SessionActionSheetItem[];
  groupPicker?: SessionActionSheetGroupPicker;
  returnFocusEl?: HTMLElement | null;
}

type SheetPage = 'root' | 'group';

// Stay above `.mobileDrawer` (z-50) while open, then drop behind modal
// dialogs (z-50) and release pointer events as soon as the closing animation
// begins so handed-off rename/delete dialogs are immediately interactive.
//
// 日本語
// 開いている間は `.mobileDrawer`（z-50）より上に置き、閉じるアニメーションが始まった時点で
// モーダルダイアログ（z-50）の背後に下げてポインターイベントも解放する。こうすることで、
// 引き継いだ名前変更/削除ダイアログをすぐに操作できるようにする。
const ACTION_SHEET_Z_CLASS =
  'z-[calc(var(--web-shell-dialog-backdrop-z-index,50)+2)] data-[state=closed]:z-[calc(var(--web-shell-dialog-backdrop-z-index,50)-1)] data-[state=closed]:pointer-events-none';

// 【補足】グループ色 → 色ドット用 CSS クラス。'#rrggbb' の任意色は custom クラス＋インラインスタイル（getGroupDotStyle）。
function getGroupDotClass(color: DaemonSessionGroupColor): string | undefined {
  if (color.startsWith('#')) return styles.groupColorCustom;
  switch (color) {
    case 'red':
      return styles.groupColorRed;
    case 'orange':
      return styles.groupColorOrange;
    case 'yellow':
      return styles.groupColorYellow;
    case 'green':
      return styles.groupColorGreen;
    case 'blue':
      return styles.groupColorBlue;
    case 'purple':
      return styles.groupColorPurple;
    default:
      return undefined;
  }
}

function getGroupDotStyle(
  color: DaemonSessionGroupColor,
): CSSProperties | undefined {
  return color.startsWith('#') ? { backgroundColor: color } : undefined;
}

// 【補足】アクション ID ごとのアイコン。switch がユニオン型の全ケースを網羅しているため、
// TypeScript は戻り値が常にあると判断できる（ケースを追加し忘れると型エラーで気づける）。
function ActionIcon({ id }: { id: SessionActionSheetItemId }) {
  switch (id) {
    case 'pin':
      return <PinIcon className="size-4 shrink-0" aria-hidden="true" />;
    case 'rename':
      return <PencilIcon className="size-4 shrink-0" aria-hidden="true" />;
    case 'bindPr':
      return (
        <GitPullRequestIcon className="size-4 shrink-0" aria-hidden="true" />
      );
    case 'autofixOpen':
      return <EyeIcon className="size-4 shrink-0" aria-hidden="true" />;
    case 'autofixResume':
      return <RotateCwIcon className="size-4 shrink-0" aria-hidden="true" />;
    case 'autofixStart':
      return <WrenchIcon className="size-4 shrink-0" aria-hidden="true" />;
    case 'group':
      return <FolderInputIcon className="size-4 shrink-0" aria-hidden="true" />;
    case 'archive':
      return <ArchiveIcon className="size-4 shrink-0" aria-hidden="true" />;
    case 'unarchive':
      return (
        <ArchiveRestoreIcon className="size-4 shrink-0" aria-hidden="true" />
      );
    case 'export':
      return <DownloadIcon className="size-4 shrink-0" aria-hidden="true" />;
    case 'split':
      return <Columns2Icon className="size-4 shrink-0" aria-hidden="true" />;
    case 'delete':
      return <Trash2Icon className="size-4 shrink-0" aria-hidden="true" />;
  }
}

export function SessionActionSheet({
  open,
  onOpenChange,
  session,
  label,
  time,
  completedUnread,
  statusLabel,
  workspaceLabel,
  readOnly = false,
  showDetails,
  actions,
  groupPicker,
  returnFocusEl,
}: SessionActionSheetProps) {
  const { t } = useI18n();
  // 【補足】主な ref の役割:
  // - pendingCloseActionRef: シートが閉じきった後に実行する予約アクション（ダイアログを開く処理など）。
  // - returnFocusOnCloseRef: 閉じたときにフォーカスを元の要素へ戻すか（シート外をタップして閉じた場合は戻さない）。
  // - lastReturnFocusElRef: 開いた時点の returnFocusEl を記録したもの。
  // - loadRequestRef: グループ読み込みリクエストの世代番号。古い（キャンセル扱いの）応答を無視するために使う。
  const [page, setPage] = useState<SheetPage>('root');
  const [loadingGroups, setLoadingGroups] = useState(false);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const pendingCloseActionRef = useRef<(() => void) | null>(null);
  const returnFocusOnCloseRef = useRef(true);
  const lastReturnFocusElRef = useRef<HTMLElement | null>(null);
  const loadRequestRef = useRef(0);

  // 【補足】閉じ終わったときの後処理。予約アクションがあればそれを実行し（フォーカスはダイアログ側に任せる）、
  // 無ければ元の要素へフォーカスを戻す（要素がまだ DOM に接続されている場合のみ）。
  // onCloseAutoFocus と下の effect の両方から呼ばれ得るが、ref を先に null にするので二重実行されない。
  const finishClose = useCallback(() => {
    const action = pendingCloseActionRef.current;
    const focusTarget = lastReturnFocusElRef.current;
    pendingCloseActionRef.current = null;
    lastReturnFocusElRef.current = null;
    if (action) {
      action();
      return;
    }
    if (returnFocusOnCloseRef.current && focusTarget?.isConnected) {
      focusTarget.focus({ preventScroll: true });
    }
  }, []);

  // 【補足】開閉の監視。開いたらフォーカス復帰の設定を初期化し、閉じたら読み込み中のリクエストを無効化して
  // ルートページへ戻す。onCloseAutoFocus が発火しなかった場合（シートごと非表示になった等）に備え、
  // setTimeout(0) で finishClose を呼ぶ保険を張る【推測】。
  useEffect(() => {
    if (open) {
      returnFocusOnCloseRef.current = true;
      lastReturnFocusElRef.current = returnFocusEl ?? null;
      return undefined;
    }
    loadRequestRef.current += 1;
    setPage('root');
    setLoadingGroups(false);
    if (pendingCloseActionRef.current || lastReturnFocusElRef.current) {
      const timer = window.setTimeout(finishClose, 0);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [finishClose, open, returnFocusEl]);

  // 【補足】グループサブページへ切り替わったら、次の描画フレーム（requestAnimationFrame）で最初の選択肢へフォーカスする。
  // DOM が描画される前に querySelector しても要素が無いため、1 フレーム待つ。
  useEffect(() => {
    if (!open || page !== 'group') return;
    const raf = window.requestAnimationFrame(() => {
      const firstItem = contentRef.current?.querySelector<HTMLElement>(
        '[role="menuitemradio"]',
      );
      firstItem?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, page]);

  // 【補足】対象セッションが変わったら、読み込み中リクエストを無効化してルートページに戻す。
  useEffect(() => {
    loadRequestRef.current += 1;
    setPage('root');
    setLoadingGroups(false);
  }, [session?.sessionId]);

  // 【補足】アクションを予約してからシートを閉じる。実行は finishClose（閉じ終わり）で行われる。
  const closeAndRun = useCallback(
    (action: () => void) => {
      pendingCloseActionRef.current = action;
      onOpenChange(false);
    },
    [onOpenChange],
  );

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        loadRequestRef.current += 1;
        setPage('root');
        setLoadingGroups(false);
      }
      onOpenChange(nextOpen);
    },
    [onOpenChange],
  );

  // 【補足】アクション選択時の分岐:
  // 1. 無効なら何もしない。
  // 2. グループサブページ: 世代番号を発行して onLoad を待ち、最新の要求で成功した場合だけ 'group' ページへ。
  // 3. ダイアログを開くもの: 閉じ終わってから実行（closeAndRun）。
  // 4. それ以外: シートを閉じて即実行。
  const handleActionClick = (item: SessionActionSheetItem) => {
    if (item.disabled) return;
    if (item.opensGroupSubpage && groupPicker) {
      const requestId = ++loadRequestRef.current;
      setLoadingGroups(true);
      void groupPicker
        .onLoad()
        .then((loaded) => {
          if (loadRequestRef.current !== requestId) return;
          setLoadingGroups(false);
          if (loaded) setPage('group');
        })
        .catch(() => {
          if (loadRequestRef.current === requestId) {
            setLoadingGroups(false);
          }
        });
      return;
    }
    if (item.opensDialog) {
      closeAndRun(item.onSelect);
      return;
    }
    onOpenChange(false);
    item.onSelect();
  };

  // 【補足】通常操作と破壊的操作を分けて表示する。ungroupedSelected: 現在グループにも色にも属していないか。
  const standardActions = actions.filter((item) => !item.destructive);
  const destructiveActions = actions.filter((item) => item.destructive);
  const ungroupedSelected =
    groupPicker !== undefined &&
    groupPicker.selectedGroupId === null &&
    groupPicker.selectedColor === null;

  // 【補足】描画構成:
  // - Drawer は open かつ session がある場合だけ開く。onClick/onDoubleClick の stopPropagation で背後の行に伝播させない。
  // - onOpenAutoFocus ではシート本体にフォーカスし（最初のボタンに自動フォーカスしない）、
  //   シート外を触って閉じた場合（onPointerDownOutside / onInteractOutside）はフォーカスを戻さない。
  // - ヘッダー: サブページなら戻るボタン、タイトル、閉じるボタン。
  // - 'root' ページ: 詳細表示、通常アクション（グループ読み込み中はグループ項目も無効化）、区切り線、破壊的アクション。
  // - 'group' ページ: 未分類・プリセット色・ユーザー定義グループ（ARIA の menuitemradio）と「グループを作成」。
  //   グループ作成はダイアログを開くため closeAndRun 経由。
  // - スクロール領域の data-vaul-no-drag は、中身のスクロールでシートがドラッグ（閉じる操作）されないようにする指定。
  return (
    <Drawer
      open={open && session !== null}
      onOpenChange={handleOpenChange}
      shouldScaleBackground={false}
    >
      <DrawerContent
        ref={contentRef}
        tabIndex={-1}
        aria-describedby={undefined}
        data-web-shell-session-action-sheet=""
        overlayProps={{ className: ACTION_SHEET_Z_CLASS }}
        // Override vaul's runtime-injected unlayered `[data-vaul-drawer]{touch-action:none}`
        // so native vertical touch scrolling works inside the sheet on iOS/Android.
        // vaul が実行時に注入するレイヤー外の `[data-vaul-drawer]{touch-action:none}` を上書きし、
        // iOS/Android でシート内のネイティブな縦タッチスクロールが効くようにする。
        style={{ touchAction: 'pan-y' }}
        className={`${ACTION_SHEET_Z_CLASS} max-h-[85dvh] pb-[max(1rem,env(safe-area-inset-bottom))] outline-none sm:mx-auto sm:max-w-md sm:rounded-t-2xl`}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          contentRef.current?.focus({ preventScroll: true });
        }}
        onPointerDownOutside={() => {
          returnFocusOnCloseRef.current = false;
        }}
        onInteractOutside={() => {
          returnFocusOnCloseRef.current = false;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          finishClose();
        }}
      >
        <div className="flex items-start gap-2 px-3 pt-1 pb-2">
          {page === 'group' && (
            <Button
              type="button"
              variant="ghost"
              className="size-11 shrink-0"
              aria-label={t('common.back')}
              onClick={() => setPage('root')}
            >
              <ArrowLeftIcon />
            </Button>
          )}
          <DrawerTitle className="min-w-0 flex-1 self-center break-words text-base font-medium leading-snug">
            {page === 'group' ? t('sidebar.sessionGroup') : label}
          </DrawerTitle>
          <Button
            type="button"
            variant="ghost"
            className="size-11 shrink-0"
            aria-label={t('common.close')}
            onClick={() => handleOpenChange(false)}
          >
            <XIcon />
          </Button>
        </div>
        <div
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-2 touch-pan-y"
          data-vaul-no-drag
          data-web-shell-session-action-sheet-scroll=""
        >
          {page === 'root' && session && (
            <div className="flex flex-col gap-2">
              {showDetails && (
                <SessionDetailsContent
                  session={session}
                  label={label}
                  time={time}
                  completedUnread={completedUnread}
                  statusLabel={statusLabel}
                  workspaceLabel={workspaceLabel}
                  readOnly={readOnly}
                  variant="sheet"
                  resetSignal={open}
                  onActionTriggered={() => handleOpenChange(false)}
                />
              )}
              {standardActions.length > 0 && (
                <div className="flex flex-col gap-0.5" role="group">
                  {standardActions.map((item) => {
                    const isDisabled =
                      Boolean(item.disabled) ||
                      (Boolean(item.opensGroupSubpage) &&
                        (loadingGroups || Boolean(groupPicker?.loading)));
                    return (
                      <button
                        key={item.key ?? item.id}
                        type="button"
                        disabled={isDisabled}
                        title={item.disabledTitle}
                        className="flex min-h-12 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm font-normal text-popover-foreground transition-colors active:bg-accent disabled:pointer-events-none disabled:opacity-50"
                        onClick={() => handleActionClick(item)}
                      >
                        <ActionIcon id={item.id} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{item.label}</span>
                          {isDisabled && item.disabledTitle && (
                            <span
                              className="block whitespace-normal text-xs leading-snug text-muted-foreground"
                              data-web-shell-action-disabled-reason
                            >
                              {item.disabledTitle}
                            </span>
                          )}
                        </span>
                        {item.trailingLabel && (
                          <span className="max-w-28 truncate text-xs text-muted-foreground">
                            {item.trailingLabel}
                          </span>
                        )}
                        {item.opensGroupSubpage && (
                          <ChevronRightIcon
                            className="size-4 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
              {destructiveActions.length > 0 && (
                <>
                  {standardActions.length > 0 && (
                    <div className="my-1 h-px bg-border" role="separator" />
                  )}
                  <div className="flex flex-col gap-0.5" role="group">
                    {destructiveActions.map((item) => (
                      <button
                        key={item.key ?? item.id}
                        type="button"
                        disabled={item.disabled}
                        title={item.disabledTitle}
                        className="flex min-h-12 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm font-normal text-destructive transition-colors active:bg-destructive/10 disabled:pointer-events-none disabled:opacity-50"
                        onClick={() => handleActionClick(item)}
                      >
                        <ActionIcon id={item.id} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{item.label}</span>
                          {item.disabled && item.disabledTitle && (
                            <span
                              className="block whitespace-normal text-xs leading-snug text-muted-foreground"
                              data-web-shell-action-disabled-reason
                            >
                              {item.disabledTitle}
                            </span>
                          )}
                        </span>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}
          {page === 'group' && groupPicker && (
            <div
              className="flex flex-col gap-0.5"
              role="menu"
              aria-label={t('sidebar.sessionGroup')}
            >
              <button
                type="button"
                role="menuitemradio"
                aria-checked={ungroupedSelected}
                className="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-popover-foreground transition-colors active:bg-accent"
                onClick={() => {
                  onOpenChange(false);
                  groupPicker.onAssignGroup(null);
                }}
              >
                <span className={styles.groupMenuEmptyDot} aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">
                  {t('sidebar.groupUngrouped')}
                </span>
                {ungroupedSelected && (
                  <CheckIcon className="size-4 shrink-0" aria-hidden="true" />
                )}
              </button>
              {groupPicker.colorOptions.map((color) => {
                const selected = groupPicker.selectedColor === color;
                return (
                  <button
                    key={`color:${color}`}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-popover-foreground transition-colors active:bg-accent"
                    onClick={() => {
                      onOpenChange(false);
                      groupPicker.onAssignColor(color);
                    }}
                  >
                    <span
                      className={`${styles.groupMenuDot} ${getGroupDotClass(color) ?? ''}`}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {t(`sidebar.groupColor.${color}`)}
                    </span>
                    {selected && (
                      <CheckIcon
                        className="size-4 shrink-0"
                        aria-hidden="true"
                      />
                    )}
                  </button>
                );
              })}
              {groupPicker.groups.map((group) => {
                const selected = groupPicker.selectedGroupId === group.id;
                return (
                  <button
                    key={group.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-popover-foreground transition-colors active:bg-accent"
                    onClick={() => {
                      onOpenChange(false);
                      groupPicker.onAssignGroup(group.id);
                    }}
                  >
                    <span
                      className={`${styles.groupMenuDot} ${getGroupDotClass(group.color) ?? ''}`}
                      style={getGroupDotStyle(group.color)}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {group.name}
                    </span>
                    {selected && (
                      <CheckIcon
                        className="size-4 shrink-0"
                        aria-hidden="true"
                      />
                    )}
                  </button>
                );
              })}
              <div className="my-1 h-px bg-border" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-popover-foreground transition-colors active:bg-accent"
                onClick={() => closeAndRun(groupPicker.onCreateGroup)}
              >
                <PlusIcon className="size-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">
                  {t('sidebar.groupCreate')}
                </span>
              </button>
            </div>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  );
}
