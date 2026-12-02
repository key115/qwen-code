// 【補足】このファイルの役割: サイドバーのセッショングループ（ユーザー定義グループや日付グループ）を
// 折りたたみ可能なセクションとして描画する共通コンポーネント。
// - 呼び出し元: WebShellSidebar.tsx、WorkspaceSection.tsx、ActivityDateSessions.tsx。
// - 見出し（色ドット/アイコン・名前・件数・開閉矢印）、名前変更/削除の操作、
//   件数が多いときの「さらに表示」（SIDEBAR_SESSION_PREVIEW_LIMIT 件から EXPAND_STEP 件ずつ増やす）を担当。
import {
  Children,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import type { DaemonSessionGroupColor } from '@qwen-code/sdk/daemon';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisVerticalIcon,
  PencilIcon,
  Trash2Icon,
} from 'lucide-react';
import {
  SIDEBAR_SESSION_EXPAND_STEP,
  SIDEBAR_SESSION_PREVIEW_LIMIT,
} from '../../constants/sessions';
import { useI18n } from '../../i18n';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import styles from './WebShellSidebar.module.css';

// 【補足】ドロップダウンメニューはポータル（body 直下等の別 DOM）に描画されるため、
// Web Shell のポップオーバー用 z-index 変数より 1 つ上に置き、他の重なり要素の下に隠れないようにする。
const GROUP_MENU_PORTAL_STYLE: CSSProperties = {
  zIndex: 'calc(var(--web-shell-popover-z-index, 1000) + 1)',
};

// 【補足】主な props:
// - children / itemCount / renderChildren: 子要素の渡し方は 2 通り。children で全件渡すか、
//   renderChildren(visibleCount) で表示件数分だけ遅延生成する（件数が多いときに無駄な描画を避ける）。
//   後者の場合は総件数を itemCount で渡す。
// - limitSessions: false にすると件数制限をせず全件表示する（編集中の行を隠さない用途など）。
// - isTouchActions: タッチ端末向けに、操作ボタンを「…」メニューにまとめる。
// - onMenuOpenChange: メニュー開閉を親に知らせる（開いている間、親側でホバー表示を維持する等に使う）。
export interface SessionGroupSectionProps {
  id: string;
  label: string;
  count: number;
  expanded: boolean;
  color?: DaemonSessionGroupColor;
  icon?: ReactNode;
  children?: ReactNode;
  itemCount?: number;
  renderChildren?: (visibleCount: number) => ReactNode;
  onToggle: () => void;
  onRename?: () => void;
  onDelete?: () => void;
  renameLabel?: string;
  deleteLabel?: string;
  actionsDisabled?: boolean;
  limitSessions?: boolean;
  isTouchActions?: boolean;
  onMenuOpenChange?: (open: boolean) => void;
}

export function SessionGroupSection({
  label,
  count,
  expanded,
  color,
  icon,
  children,
  itemCount,
  renderChildren,
  onToggle,
  onRename,
  onDelete,
  renameLabel,
  deleteLabel,
  actionsDisabled,
  limitSessions = true,
  isTouchActions = false,
  onMenuOpenChange,
}: SessionGroupSectionProps) {
  const { t } = useI18n();
  const menuOpenRef = useRef(false);
  const onMenuOpenChangeRef = useRef(onMenuOpenChange);
  onMenuOpenChangeRef.current = onMenuOpenChange;
  // 【補足】メニューが開いたままアンマウント、またはタッチ/非タッチ表示が切り替わった場合、
  // 【推測】Radix の onOpenChange(false) が呼ばれないため、cleanup で明示的に「閉じた」と親へ通知する。
  // これが無いと親が「メニューが開いている」状態のまま残ってしまう。
  useEffect(
    () => () => {
      if (menuOpenRef.current) {
        menuOpenRef.current = false;
        onMenuOpenChangeRef.current?.(false);
      }
    },
    [isTouchActions],
  );
  const [visibleCount, setVisibleCount] = useState(
    SIDEBAR_SESSION_PREVIEW_LIMIT,
  );
  const items = Children.toArray(children);
  const total = itemCount ?? items.length;
  // 【補足】グループを折りたたんだら表示件数を初期値に戻す。
  useEffect(() => {
    if (!expanded) setVisibleCount(SIDEBAR_SESSION_PREVIEW_LIMIT);
  }, [expanded]);
  const previewLimited = limitSessions && total > visibleCount;
  // 【補足】グループ色の扱い: '#' で始まる任意色は CSS カスタムプロパティ経由で指定し、
  // 'blue' 等の既定色名は groupColorBlue のような CSS Modules クラス名に変換する。色が無ければ薄い色のドット。
  const colorClass = color?.startsWith('#')
    ? styles.groupColorCustom
    : color
      ? styles[
          `groupColor${color[0]!.toUpperCase()}${color.slice(1)}` as keyof typeof styles
        ]
      : styles.sessionGroupDotMuted;
  const dotStyle: CSSProperties | undefined = color?.startsWith('#')
    ? ({ '--session-group-custom-color': color } as CSSProperties)
    : undefined;
  const renameText = renameLabel ?? t('sidebar.groupRename');
  const deleteText = deleteLabel ?? t('sidebar.groupDelete');
  return (
    <section className={styles.sessionGroupSection} aria-label={label}>
      <div className={styles.sessionGroupHeaderRow}>
        <button
          type="button"
          className={styles.sessionGroupHeader}
          aria-expanded={expanded}
          onClick={onToggle}
        >
          {icon ? (
            <span className={styles.sessionGroupIcon} aria-hidden="true">
              {icon}
            </span>
          ) : (
            <span
              className={`${styles.sessionGroupDot} ${colorClass}`}
              style={dotStyle}
              aria-hidden="true"
            />
          )}
          <span className={styles.sessionGroupTitle}>{label}</span>
          <span className={styles.sessionGroupCount}>· {count}</span>
          <span className={styles.sessionGroupChevron} aria-hidden="true">
            {expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
          </span>
        </button>
        {(onRename || onDelete) && (
          <div
            className={styles.sessionGroupHeaderActions}
            data-touch-actions={isTouchActions ? 'true' : undefined}
          >
            {isTouchActions ? (
              <DropdownMenu
                onOpenChange={(open) => {
                  menuOpenRef.current = open;
                  onMenuOpenChange?.(open);
                }}
              >
                <DropdownMenuTrigger asChild>
                  <button
                    className={styles.sessionGroupActionButton}
                    type="button"
                    title={t('sidebar.moreActions')}
                    aria-label={`${t('sidebar.moreActions')}: ${label}`}
                    disabled={actionsDisabled}
                    onClick={(event) => event.stopPropagation()}
                  >
                    <EllipsisVerticalIcon />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="w-auto min-w-36"
                  style={GROUP_MENU_PORTAL_STYLE}
                >
                  {onRename && (
                    <DropdownMenuItem
                      className="min-h-11 gap-2 px-3 py-2"
                      disabled={actionsDisabled}
                      onSelect={onRename}
                    >
                      <PencilIcon />
                      {renameText}
                    </DropdownMenuItem>
                  )}
                  {onDelete && (
                    <DropdownMenuItem
                      variant="destructive"
                      className="min-h-11 gap-2 px-3 py-2"
                      disabled={actionsDisabled}
                      onSelect={onDelete}
                    >
                      <Trash2Icon />
                      {deleteText}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <>
                {onRename && (
                  <button
                    className={styles.sessionGroupActionButton}
                    type="button"
                    title={renameLabel}
                    aria-label={renameLabel}
                    disabled={actionsDisabled}
                    onClick={onRename}
                  >
                    <PencilIcon />
                  </button>
                )}
                {onDelete && (
                  <button
                    className={styles.sessionGroupActionButton}
                    type="button"
                    title={deleteLabel}
                    aria-label={deleteLabel}
                    disabled={actionsDisabled}
                    onClick={onDelete}
                  >
                    <Trash2Icon />
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>
      {expanded && (
        <div className={styles.sessionGroupList}>
          {renderChildren
            ? renderChildren(previewLimited ? visibleCount : total)
            : previewLimited
              ? items.slice(0, visibleCount)
              : items}
          {previewLimited && (
            <button
              type="button"
              className={styles.showAllSessions}
              onClick={() =>
                setVisibleCount((count) => count + SIDEBAR_SESSION_EXPAND_STEP)
              }
            >
              {t('sidebar.showMoreSessions', {
                count: Math.min(
                  SIDEBAR_SESSION_EXPAND_STEP,
                  total - visibleCount,
                ),
              })}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
