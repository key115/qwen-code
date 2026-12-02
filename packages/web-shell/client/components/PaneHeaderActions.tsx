/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Children,
  Fragment,
  isValidElement,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { MoreHorizontalIcon } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';
import { useI18n } from '../i18n';
import styles from './ChatPane.module.css';

// 【補足】このファイルの役割: 分割表示（split view）の各チャットペインのヘッダー右側に並ぶ
// アクションボタン群を描画する。ホスト（Web Shell を埋め込むアプリ）が渡したアクションが
// ヘッダー幅に収まればそのまま並べ、収まらなければ「…」ドロップダウンメニューにまとめる。
// 主な呼び出し元: components/ChatPane.tsx（ペインヘッダー）。
// ResizeObserver で幅の変化を監視し、ペイン分割・リサイズでタイトルが潰れないようにする。

/** Minimum width reserved for the truncating pane title. （省略表示されるペインタイトルのために確保する最小幅） */
const TITLE_MIN_WIDTH_PX = 64;

// 【補足】オーバーフローメニューからクリックを代理実行できる「操作可能な要素」の CSS セレクタ。
const INTERACTIVE_SELECTOR =
  'button, a[href], [role="button"], input[type="button"], input[type="submit"], summary';

export interface PaneHeaderActionsProps {
  /** Host-provided actions for this pane; omit or null when none. （このペイン用にホストが提供するアクション。無い場合は省略または null） */
  children?: ReactNode;
  /** Built-in trailing controls (e.g. close) that stay outside the overflow. （閉じるボタン等の組み込みの末尾コントロール。オーバーフローには入れない） */
  trailing?: ReactNode;
}

/** Flatten Fragments (and nested Fragments) into concrete action elements. （Fragment（入れ子含む）を展開し、具体的なアクション要素の配列にする） */
function flattenActionElements(node: ReactNode): ReactElement[] {
  const out: ReactElement[] = [];
  for (const child of Children.toArray(node)) {
    if (!isValidElement(child)) continue;
    if (child.type === Fragment) {
      const fragmentChildren = (child.props as { children?: ReactNode })
        .children;
      out.push(...flattenActionElements(fragmentChildren));
      continue;
    }
    out.push(child);
  }
  return out;
}

// 【補足】React 要素の props からメニュー項目のラベルを決める（DOM が未マウントの場合のフォールバック）。
// 優先順: aria-label → title → 文字列/数値の children → 既定ラベル。
function actionMenuLabelFromProps(
  element: ReactElement,
  defaultLabel: string,
): ReactNode {
  const props = element.props as {
    'aria-label'?: string;
    title?: string;
    children?: ReactNode;
  };
  if (props['aria-label']) return props['aria-label'];
  if (props.title) return props.title;
  if (
    props.children != null &&
    props.children !== false &&
    (typeof props.children === 'string' || typeof props.children === 'number')
  ) {
    return props.children;
  }
  return defaultLabel;
}

// 【補足】index 番目のアクションを包むスロット <span data-pane-header-action-index> を DOM から探す。
function actionSlot(
  host: HTMLElement | null,
  index: number,
): HTMLElement | null {
  const slot = host?.querySelector(
    `[data-pane-header-action-index="${index}"]`,
  );
  return slot instanceof HTMLElement ? slot : null;
}

// 【補足】スロット内の最初の操作可能要素を返す。見つからなければスロット自身（`??` は null/undefined 時の代替値）。
function interactiveInSlot(slot: HTMLElement): HTMLElement {
  return slot.querySelector<HTMLElement>(INTERACTIVE_SELECTOR) ?? slot;
}

/**
 * Text content of an element, ignoring `aria-hidden` subtrees so a decorative
 * glyph never becomes an action's accessible name.
 *
 * 日本語
 * 要素のテキスト内容。`aria-hidden` のサブツリーは無視するので、装飾用の記号が
 * アクションのアクセシブルネーム（読み上げ名）になることはない。
 * 【補足】DOM ツリーを再帰的にたどり、テキストノードだけを連結する。
 */
function visibleText(element: HTMLElement): string {
  let text = '';
  const walk = (node: Node): void => {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const child = node as HTMLElement;
      if (child.getAttribute('aria-hidden') === 'true') return;
      for (const grandchild of Array.from(child.childNodes)) walk(grandchild);
      return;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.nodeValue ?? '';
    }
  };
  for (const child of Array.from(element.childNodes)) walk(child);
  return text.trim();
}

/** Prefer the mounted DOM label so opaque custom components still get a name. （マウント済み DOM のラベルを優先し、中身の見えない独自コンポーネントでも名前が付くようにする） */
// 【補足】DOM 上の操作可能要素の aria-label → title → 可視テキストの順に探し、
// 何も無ければ props ベースの actionMenuLabelFromProps() にフォールバックする。
function resolveActionLabel(
  host: HTMLElement | null,
  index: number,
  element: ReactElement,
  defaultLabel: string,
): ReactNode {
  const slot = actionSlot(host, index);
  if (slot) {
    const target = interactiveInSlot(slot);
    const ariaLabel = target.getAttribute('aria-label');
    if (ariaLabel) return ariaLabel;
    const title = target.getAttribute('title');
    if (title) return title;
    const text = visibleText(target);
    if (text) return text;
  }
  return actionMenuLabelFromProps(element, defaultLabel);
}

// 【補足】メニュー項目選択時、隠れたままマウントされている本物のアクション要素の click() を呼んで代理実行する。
function activateHostAction(host: HTMLElement | null, index: number): void {
  const slot = actionSlot(host, index);
  if (!slot) return;
  interactiveInSlot(slot).click();
}

/**
 * Whether a slot holds an interactive element the overflow menu can proxy a
 * click to. A non-interactive child (e.g. an `aria-hidden` separator) would
 * show as a dead menu item, so it is left out. An absent slot is treated as
 * activatable so a real action is never dropped before its host renders.
 *
 * 日本語
 * スロットが、オーバーフローメニューからクリックを代理実行できる操作可能要素を含むかどうか。
 * 操作できない子要素（例: `aria-hidden` の区切り線）は押しても何も起きないメニュー項目になってしまうため除外する。
 * スロットが存在しない場合は実行可能とみなし、ホストが描画される前に本物のアクションが
 * 落とされることがないようにする。
 */
function slotIsActivatable(host: HTMLElement | null, index: number): boolean {
  const slot = actionSlot(host, index);
  if (!slot) return true;
  return slot.querySelector(INTERACTIVE_SELECTOR) !== null;
}

/**
 * Renders pane-header host actions inline when they fit, otherwise collapses
 * them into a `…` menu. Measures against the header width so split-pane
 * resizing / add-remove does not crush the title.
 *
 * Host actions stay mounted in one host slot across collapse so stateful
 * actions are not reset. Each action is wrapped in a stable slot; the overflow
 * menu proxies clicks to the interactive descendant inside that slot so opaque
 * host components do not need to forward internal props.
 *
 * 日本語
 * ペインヘッダーのホストアクションを、収まる場合はインラインで描画し、収まらない場合は
 * `…` メニューにまとめる。ヘッダー幅を基準に測定するので、分割ペインのリサイズや
 * ペインの追加・削除でタイトルが潰れない。
 *
 * ホストアクションは折りたたみの前後を通して 1 つのホストスロット内にマウントされたままなので、
 * 状態を持つアクションがリセットされない。各アクションは安定したスロットで包まれ、
 * オーバーフローメニューはそのスロット内の操作可能な子孫要素へクリックを代理で送る。
 * そのため中身の見えないホストコンポーネントが内部の props を転送する必要がない。
 * 【補足】折りたたみ時もホスト行は styles.headerActionsHostHidden で視覚的に隠すだけで
 * アンマウントしない（aria-hidden も付与）。
 */
export function PaneHeaderActions({
  children,
  trailing,
}: PaneHeaderActionsProps) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const trailingRef = useRef<HTMLDivElement | null>(null);
  // 【補足】ホストアクションを全部インラインで並べた場合に必要な幅（scrollWidth）の最新値。
  const preferredWidthRef = useRef(0);
  // 【補足】true のとき「…」メニューに折りたたむ。
  const [collapsed, setCollapsed] = useState(false);
  const hasHostActions = children != null && children !== false;
  const actionElements = hasHostActions ? flattenActionElements(children) : [];
  const defaultActionLabel = t('splitView.defaultActionLabel');

  // 【補足】幅の計測と折りたたみ判定。親要素（ヘッダー）・ホスト行・末尾コントロールを
  // ResizeObserver で監視し、サイズが変わるたびに update() を再実行する。
  // 利用可能幅 = ヘッダー幅 − 左右 padding − ワークスペースタグ幅（と gap）− タイトル最小幅
  //            − 末尾コントロール幅 − ヘッダーの gap − アクション内の gap
  // 必要幅がこれを超えたら折りたたむ。クリーンアップで observer を切断する。
  useLayoutEffect(() => {
    if (!hasHostActions) {
      preferredWidthRef.current = 0;
      setCollapsed(false);
      return;
    }

    const header = rootRef.current?.parentElement;
    if (!header) return;

    const update = () => {
      if (hostRef.current) {
        preferredWidthRef.current = hostRef.current.scrollWidth;
      }
      const needed = preferredWidthRef.current;
      // Skip until the host row has a real width — jsdom and the first paint
      // often report 0, which would otherwise force a false collapse.
      // ホスト行に実際の幅が付くまでは判定をスキップする。jsdom や初回描画では
      // 0 が報告されることが多く、そのままだと誤って折りたたまれてしまう。
      if (needed === 0) {
        setCollapsed(false);
        return;
      }
      const trailingWidth = trailingRef.current?.offsetWidth ?? 0;
      const style = getComputedStyle(header);
      const headerGap = parseFloat(style.gap) || 0;
      const actionsStyle = rootRef.current
        ? getComputedStyle(rootRef.current)
        : null;
      const actionsGap =
        trailingWidth > 0 ? parseFloat(actionsStyle?.gap ?? '') || 0 : 0;
      const padding =
        (parseFloat(style.paddingLeft) || 0) +
        (parseFloat(style.paddingRight) || 0);
      const workspaceTag = header.querySelector<HTMLElement>(
        '[data-web-shell-pane-workspace]',
      );
      const workspaceTagWidth = workspaceTag?.offsetWidth ?? 0;
      const workspaceTagGap = workspaceTagWidth > 0 ? headerGap : 0;
      const available =
        header.clientWidth -
        padding -
        workspaceTagWidth -
        workspaceTagGap -
        TITLE_MIN_WIDTH_PX -
        trailingWidth -
        headerGap -
        actionsGap;
      setCollapsed(needed > available);
    };

    update();
    const observer = new ResizeObserver(update);
    observer.observe(header);
    if (hostRef.current) observer.observe(hostRef.current);
    if (trailingRef.current) observer.observe(trailingRef.current);
    return () => observer.disconnect();
  }, [hasHostActions]);

  // 【補足】描画構成: (1) ホストアクション行（各要素をインデックス付きスロットで包む。折りたたみ時は隠すだけ）、
  // (2) 折りたたみ時のみ「…」ドロップダウン（実行可能なスロットごとにメニュー項目を作り、選択で代理クリック）、
  // (3) 末尾の組み込みコントロール。
  return (
    <div
      ref={rootRef}
      className={styles.headerActions}
      data-testid="pane-header-actions"
    >
      {hasHostActions && (
        <div
          ref={hostRef}
          className={
            collapsed
              ? styles.headerActionsHostHidden
              : styles.headerActionsInline
          }
          data-testid={
            collapsed
              ? 'pane-header-actions-host'
              : 'pane-header-actions-inline'
          }
          aria-hidden={collapsed || undefined}
        >
          {actionElements.map((element, index) => (
            <span
              key={element.key ?? `pane-header-action-${index}`}
              className={styles.headerActionSlot}
              data-pane-header-action-index={String(index)}
            >
              {element}
            </span>
          ))}
        </div>
      )}

      {hasHostActions && collapsed && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className={styles.headerActionButton}
              aria-label={t('splitView.morePaneActions')}
              title={t('splitView.morePaneActions')}
              data-testid="pane-header-overflow"
            >
              <MoreHorizontalIcon size={16} aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="w-auto min-w-40"
            data-testid="pane-header-overflow-menu"
          >
            <div className={styles.headerOverflowPanel}>
              {actionElements.map((element, index) => {
                if (!slotIsActivatable(hostRef.current, index)) return null;
                return (
                  <DropdownMenuItem
                    key={element.key ?? `pane-header-menu-${index}`}
                    onSelect={() => {
                      activateHostAction(hostRef.current, index);
                    }}
                  >
                    {resolveActionLabel(
                      hostRef.current,
                      index,
                      element,
                      defaultActionLabel,
                    )}
                  </DropdownMenuItem>
                );
              })}
            </div>
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {trailing != null && (
        <div ref={trailingRef} className={styles.headerTrailing}>
          {trailing}
        </div>
      )}
    </div>
  );
}
