/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import {
  Fragment,
  useState,
  useCallback,
  useReducer,
  useRef,
  useEffect,
  useMemo,
  useLayoutEffect,
} from 'react';
import {
  Text,
  Box,
  ResizeObserver,
  type DOMElement,
  measureElement,
} from 'ink';
import { theme } from '../../semantic-colors.js';
import { getBorderStyle } from '../../utils/borderStyles.js';
import type { ShortcutHint } from '../../hooks/useContainerKeyboard.js';
import { useRegisterActionHandlers } from '../../contexts/ActionHandlerRegistry.js';
import { useRegisterKeyboardContext } from '../../contexts/KeyboardContextRegistry.js';
import {
  HintRegistryProvider,
  useRegisteredHints,
} from '../../contexts/HintRegistryContext.js';
import { SHORTCUT_HINTS } from '../../constants/shortcuts.js';
import { HorizontalLine } from './HorizontalLine.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';

/**
 * A single tab definition for BaseTabDialog.
 */
// BaseTabDialog のタブ1つ分の定義。
export interface TabItem {
  /** Unique identifier for this tab */
  // タブを一意に識別する値。
  key: string;
  /** Display label shown in the tab bar */
  // タブバーに表示するラベル。
  label: string;
}

/**
 * Props for the BaseTabDialog component.
 */
// BaseTabDialog コンポーネントに渡すプロパティ。
export interface BaseTabDialogProps {
  /** Command title shown before the tabs (e.g. "Model", "Settings") */
  // タブの前に表示するコマンドのタイトル。
  // 例は Model や Settings。
  title?: string;
  /** Tab definitions (default: [] — no tab bar) */
  // タブの定義。
  // 既定は空配列で、タブバーを表示しない。
  tabs?: TabItem[];
  /** Currently active tab key (default: '') */
  // 現在選択中のタブのキー。
  // 既定は空文字列。
  activeKey?: string;
  /** Called when the user switches tabs (default: no-op) */
  // ユーザーがタブを切り替えたときに呼ぶ。
  // 既定では何もしない。
  onTabChange?: (key: string) => void;
  /** Content to render below the tab bar (typically the active tab's body) */
  // タブバーの下に描画する内容。
  // 通常は選択中のタブの本文。
  children: React.ReactNode;
  /**
   * Footer hint text.
   * - If a string is provided it renders directly.
   * - If omitted, hints are auto-collected from registered action handlers
   *   and the extraHints prop.
   */
  // フッターの操作案内。
  // 文字列を渡せばそのまま描画し、省略すれば登録されたアクションハンドラーと extraHints から案内を集める。
  footer?: string;
  /** Whether the tab navigation is active (default: true) */
  // タブ間の移動を有効にするか。
  // 既定は true。
  isActive?: boolean;
  /** Whether to show the separator line below the tab bar (default: true) */
  // タブバーの下に区切り線を表示するか。
  // 既定は true。
  showSeparator?: boolean;
  /** Whether to show the content area below the tab bar (default: true) */
  // タブバーの下に本文領域を表示するか。
  // 既定は true。
  showContent?: boolean;
  /**
   * 开启后保留页签内容区高度，防止切换到较矮页签时布局收缩。
   *
   * 提供 `tabPanels` 时预先测量全部页签，并使用它代替 `children`。
   * 未提供时仅渲染活动页签的 `children`，保留当前终端尺寸下已显示内容的
   * 最大高度；更高内容仍可撑开容器，终端缩放后重新测量。
   *
   * (default: false)
   */
  equalizeTabHeight?: boolean;
  /**
   * Whether Left/Right also switch tabs. Default true.
   *
   * Set false when the dialog body needs the arrow keys for itself (the model
   * picker adjusts the focused row's reasoning effort with them). Tab /
   * Shift+Tab keep switching tabs either way, so there is always a way across.
   *
   * This is the opt-out rather than having the body out-prioritise BTD: a
   * parent that registers arrow handlers with `prepend` lands in front of the
   * *child* handlers too, which would steal Left/Right from the custom model wizard
   * inside the Custom tab.
   */
  // 左右の矢印でもタブを切り替えるか。
  // 既定は true。
  // モデル選択で推論の強度を調整する場合など、本文が両矢印を使うときは false にする。
  // Tab と Shift+Tab はどちらの場合もタブを移動できる。
  // 本文側の優先順位を上げる方式では、親が prepend したハンドラーが子よりも先になり、カスタムタブ内のモデル設定ウィザードから左右キーを奪うため、明示的に無効化する方式を使う。
  arrowTabNavigation?: boolean;
  /**
   * Minimum number of terminal rows reserved for the footer hint.
   *
   * The footer renders outside the equalized tab panel, and its `<Text>` wraps
   * rather than truncates — so a caller whose hint string changes length as the
   * user navigates (the model picker names the focused row's adjustable
   * columns) would make the whole dialog grow and shrink by a row. Reserving
   * the tallest variant up front keeps the wrap without the jitter.
   */
  // フッターの案内用に確保する端末の最小行数。
  // フッターは高さをそろえたタブパネルの外で描画し、Text は切り詰めず折り返す。
  // モデル選択で現在の行のうち調整可能な列名を出す場合など、移動によって案内の長さが変わると、ダイアログ全体の高さが1行ずつ伸縮する。
  // 最も高い場合の行数を先に確保し、折り返しを保ったまま揺れを抑える。
  footerMinHeight?: number;
  /**
   * Map of tab key → panel ReactNode.
   * 配合 `equalizeTabHeight` 使用时，可预先测量所有页签。
   *
   * Example:
   * ```tsx
   * tabPanels={{
   *   usage: <UsageTabContent ... />,
   *   status: <StatusTabContent ... />,
   * }}
   * ```
   */
  // 例
  tabPanels?: Record<string, React.ReactNode>;

  // ─── Unified keyboard behavior props ───
  // キーボード操作を共通に扱うためのプロパティ。

  /**
   * Optional close handler. When provided, Esc is automatically handled
   * so child components don't need to register their own Esc handler.
   */
  // 閉じる操作を扱う任意のハンドラー。
  // 指定すれば自動で Esc を処理するので、子がそれぞれ登録する必要はない。
  onClose?: () => void;

  /**
   * Separator character between the title and tabs (default: '·').
   */
  // タイトルとタブの間の区切り文字。
  // 既定は中点の ·。
  titleSeparator?: string;

  /**
   * When true, tabs represent ordered steps and are separated by '>'
   * between each tab (e.g. "Title · Content > Email > Submit").
   * Default: false — tabs are shown side by side without separators.
   */
  // true ならタブを順序のある手順として扱い、各タブの間を > で区切る。
  // 既定の false では区切り文字を入れず横に並べる。
  orderedTabs?: boolean;

  /**
   * Extra shortcut hints to display in the auto-generated footer.
   * Only used when `footer` prop is not provided.
   */
  // 自動生成するフッターに追加するショートカット案内。
  // footer を明示していない場合にだけ使う。
  extraHints?: ShortcutHint[];

  /** Optional P1-localized labels for the auto-generated tab/close hints. */
  // 自動生成するタブ移動と閉じる操作の案内に、P1 で翻訳したラベルを任意で指定できる。
  defaultHintLabels?: {
    goBack?: string;
    tabSwitch?: string;
  };

  /**
   * Optional border color for the outer box.
   * When provided, the entire dialog is wrapped in a rounded border with this color.
   * Useful for warning/attention dialogs (e.g. borderColor={theme.status.warning}).
   */
  // 外枠の任意の色。
  // 指定するとダイアログ全体をその色の角丸枠で囲む。
  // テーマの警告色を使うなど、警告や注意を示すダイアログで利用できる。
  borderColor?: string;
  /** Whether keyboard tab navigation wraps at the endpoints. */
  // キーボードでタブを移動し、端に達したら反対側に回り込むか。
  wrapTabs?: boolean;
}

/**
 * Generic tabbed container component.
 *
 * Visual design:
 * - Title (if provided) shown before tabs: "Title > [ActiveTab]  InactiveTab"
 * - Selected tab: background-highlighted, bold, accent color
 * - Unselected tab: plain text, secondary color
 * - Separator line spans terminal width
 * - Optional footer for shortcut hints (dimColor + italic)
 *
 * Navigation:
 * - Left/Right arrow keys
 * - Tab / Shift+Tab
 * - Managed by inline tab navigation reducer + Dialog context action handlers
 *
 * Height equalization:
 * - When equalizeTabHeight + tabPanels are provided, all tab panels are
 *   rendered on the first frame to measure their natural heights.
 * - On subsequent frames only the active panel is shown, and the container
 *   height is locked to the tallest measured panel.
 * - 未提供 tabPanels 时，保留已显示活动内容的最大高度。
 */
// 汎用のタブ付きコンテナ。
// タイトルを指定すると、タブの前に「Title > [ActiveTab]  InactiveTab」の形で表示する。
// 選択中のタブは背景を強調し、太字とアクセント色を使う。
// 他のタブは通常の文字と副次色で表示する。
// 区切り線は端末幅いっぱいに引き、必要に応じて薄い色に斜体を組み合わせたショートカット案内をフッターに表示する。
// 左右の矢印キー、Tab、Shift+Tab で移動でき、インラインのタブ移動リデューサーと Dialog コンテキストのアクションハンドラーが操作を扱う。
// equalizeTabHeight と tabPanels の指定時は、初回に全パネルを描画して本来の高さを測り、以後は選択中のパネルだけを表示してコンテナを測定した最大の高さに固定する。
// tabPanels がなければ、これまでに表示した内容の最大の高さを保つ。
export function BaseTabDialog({
  title,
  tabs = [],
  activeKey = '',
  onTabChange = () => {},
  children,
  footer,
  isActive = true,
  showSeparator = true,
  showContent = true,
  equalizeTabHeight = false,
  arrowTabNavigation = true,
  footerMinHeight,
  tabPanels,
  onClose,
  titleSeparator,
  orderedTabs,
  extraHints,
  defaultHintLabels,
  borderColor,
  wrapTabs = true,
}: BaseTabDialogProps): React.JSX.Element {
  return (
    <HintRegistryProvider>
      <BaseTabDialogInner
        title={title}
        tabs={tabs}
        activeKey={activeKey}
        onTabChange={onTabChange}
        footer={footer}
        isActive={isActive}
        showSeparator={showSeparator}
        showContent={showContent}
        equalizeTabHeight={equalizeTabHeight}
        arrowTabNavigation={arrowTabNavigation}
        footerMinHeight={footerMinHeight}
        tabPanels={tabPanels}
        onClose={onClose}
        titleSeparator={titleSeparator}
        orderedTabs={orderedTabs}
        extraHints={extraHints}
        defaultHintLabels={defaultHintLabels}
        borderColor={borderColor}
        wrapTabs={wrapTabs}
      >
        {children}
      </BaseTabDialogInner>
    </HintRegistryProvider>
  );
}

// ---------------------------------------------------------------------------
// Tab navigation reducer — manages tab index state for BTD.
// Inlined from the removed useTabNavigationBehavior hook since BTD is the
// only consumer and only needs goToNextTab / goToPrevTab callbacks.
// ---------------------------------------------------------------------------
// タブ移動用のリデューサーが BaseTabDialog の現在のタブ番号を管理する。
// 以前の useTabNavigationBehavior はこのコンポーネントしか使わず、次と前のタブへ移動するコールバックだけ必要だったため、内部にまとめた。

interface TabNavState {
  currentIndex: number;
  tabCount: number;
  pendingTabChange: boolean;
}

type TabNavAction =
  | { type: 'NEXT_TAB'; wrapTabs: boolean }
  | { type: 'PREV_TAB'; wrapTabs: boolean }
  | { type: 'INITIALIZE'; payload: { tabCount: number; initialIndex: number } }
  | { type: 'CLEAR_PENDING' };

function tabNavReducer(state: TabNavState, action: TabNavAction): TabNavState {
  switch (action.type) {
    case 'NEXT_TAB': {
      const { tabCount, currentIndex } = state;
      if (tabCount === 0) return state;
      const next = action.wrapTabs
        ? (currentIndex + 1) % tabCount
        : Math.min(currentIndex + 1, tabCount - 1);
      if (next === currentIndex) return state;
      return { ...state, currentIndex: next, pendingTabChange: true };
    }
    case 'PREV_TAB': {
      const { tabCount, currentIndex } = state;
      if (tabCount === 0) return state;
      const next = action.wrapTabs
        ? (currentIndex - 1 + tabCount) % tabCount
        : Math.max(0, currentIndex - 1);
      if (next === currentIndex) return state;
      return { ...state, currentIndex: next, pendingTabChange: true };
    }
    case 'INITIALIZE': {
      const { tabCount, initialIndex } = action.payload;
      const valid = Math.max(0, Math.min(initialIndex, tabCount - 1));
      return {
        ...state,
        tabCount,
        currentIndex: tabCount > 0 ? valid : 0,
        pendingTabChange: false,
      };
    }
    case 'CLEAR_PENDING':
      return { ...state, pendingTabChange: false };
    default:
      return state;
  }
}

// ---------------------------------------------------------------------------
// useBTDKeyboardHandlers — registers Dialog context + escape/tab-nav action
// handlers. Child components register their own action handlers and fallback
// handlers on the Dialog context via useRegisterActionHandlers /
// useRegisterFallbackHandler. BTD only handles:
// 1. Tab navigation (dialog:tab:next/previous, dialog:navigate:left/right)
// 2. Escape (dialog:escape → onClose, when provided)
// ---------------------------------------------------------------------------
// useBTDKeyboardHandlers は Dialog コンテキストと、Esc・タブ移動のアクションハンドラーを登録する。
// 子は useRegisterActionHandlers や useRegisterFallbackHandler で自身のハンドラーを同じコンテキストに登録する。
// BaseTabDialog が扱うのは前後のタブおよび左右の移動と、onClose が渡されたときの Esc だけ。

function useBTDKeyboardHandlers({
  tabs,
  onClose,
  tabNavActions,
  isActive,
  defaultHintLabels,
  arrowTabNavigation,
}: {
  tabs: TabItem[];
  onClose?: () => void;
  arrowTabNavigation: boolean;
  tabNavActions: {
    goToNextTab: () => void;
    goToPrevTab: () => void;
  };
  isActive: boolean;
  defaultHintLabels?: BaseTabDialogProps['defaultHintLabels'];
}): { tabNavHints: ShortcutHint[] } {
  // Register Dialog keyboard context so context routing resolves Dialog
  // actions (escape, tab nav, etc.) when this dialog is active.
  // ダイアログの表示中に Esc やタブ移動などの Dialog アクションが解決されるよう、Dialog キーボードコンテキストを登録する。
  useRegisterKeyboardContext('Dialog', isActive);

  // Build action handlers for tab navigation + optional escape
  // タブ移動と、指定があれば Esc のアクションハンドラーを組み立てる。
  const actionHandlers = useMemo(() => {
    const handlers: Record<string, () => boolean | void> = {};

    // Escape handling
    // Esc の処理。
    if (onClose) {
      handlers['dialog:escape'] = () => {
        onClose();
        return true;
      };
    }

    // Tab navigation (only when there are multiple tabs)
    // 複数のタブがある場合だけタブ移動を扱う。
    if (tabs.length > 1) {
      handlers['dialog:tab:next'] = () => {
        tabNavActions.goToNextTab();
        return true;
      };
      handlers['dialog:tab:previous'] = () => {
        tabNavActions.goToPrevTab();
        return true;
      };
      // Arrow tab-switching is opt-out: a dialog body that needs Left/Right
      // for itself passes arrowTabNavigation={false}.
      // 本文が左右の矢印を使いたい場合は、arrowTabNavigation に false を渡して、既定の矢印によるタブ切り替えを無効にする。
      if (arrowTabNavigation) {
        handlers['dialog:navigate:left'] = () => {
          tabNavActions.goToPrevTab();
          return true;
        };
        handlers['dialog:navigate:right'] = () => {
          tabNavActions.goToNextTab();
          return true;
        };
      }
    }

    return handlers;
  }, [onClose, tabs.length, tabNavActions, arrowTabNavigation]);

  useRegisterActionHandlers('Dialog', actionHandlers, isActive);

  // Collect hints
  // 操作案内を集める。
  const tabNavHints = useMemo<ShortcutHint[]>(() => {
    const hints: ShortcutHint[] = [];
    if (!isActive) return hints;
    if (onClose) {
      hints.push({
        label: defaultHintLabels?.goBack ?? SHORTCUT_HINTS.GO_BACK,
        order: 100,
      });
    }
    if (tabs.length > 1) {
      hints.push({
        label:
          defaultHintLabels?.tabSwitch ??
          // "Tab/<-> switch" would be a lie once the body owns the arrows.
          // 左右の矢印を本文が使う場合、矢印でもタブを切り替えられるという案内は正しくない。
          (arrowTabNavigation
            ? SHORTCUT_HINTS.TAB_SWITCH
            : SHORTCUT_HINTS.TAB_ONLY_SWITCH),
        order: 10,
      });
    }
    return hints;
  }, [defaultHintLabels, isActive, onClose, tabs.length, arrowTabNavigation]);

  return { tabNavHints };
}

function BaseTabDialogInner({
  title,
  tabs = [],
  activeKey = '',
  onTabChange = () => {},
  children,
  footer,
  isActive = true,
  showSeparator = true,
  showContent = true,
  equalizeTabHeight = false,
  arrowTabNavigation = true,
  footerMinHeight,
  tabPanels,
  onClose,
  titleSeparator = '·',
  orderedTabs = false,
  extraHints,
  defaultHintLabels,
  borderColor,
  wrapTabs = true,
}: BaseTabDialogProps): React.JSX.Element {
  // Track measured heights for each tab panel (used when equalizeTabHeight is on)
  // equalizeTabHeight が有効な場合のために、各タブパネルの実測した高さを保持する。
  const [tabHeights, setTabHeights] = useState<Record<string, number>>({});
  const [measured, setMeasured] = useState(false);

  const maxHeight =
    Object.values(tabHeights).length > 0
      ? Math.max(...Object.values(tabHeights))
      : undefined;

  const reportHeights = useCallback((heights: Record<string, number>) => {
    setTabHeights(heights);
    setMeasured(true);
  }, []);

  const useEqualization =
    equalizeTabHeight && tabPanels != null && tabs.length > 1;
  const retainActiveHeight =
    equalizeTabHeight && tabPanels == null && tabs.length > 1;
  const { columns, rows } = useTerminalSize();
  const layoutKey = `${columns}:${rows}`;
  const [activeHeight, setActiveHeight] = useState({ key: '', height: 0 });
  const activeHeightObserverRef = useRef<ResizeObserver | null>(null);

  // 保留内容区的高度下限，避免切到短页签时把头部再次写入原生滚屏历史。
  // 仅观察活动内容；高度只增不减，不会产生测量反馈循环，也不挂载隐藏页签。
  const activeContentRef = useCallback(
    (node: DOMElement | null) => {
      activeHeightObserverRef.current?.disconnect();
      activeHeightObserverRef.current = null;
      if (!node || !retainActiveHeight) return;
      const observer = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        const height = entry.contentRect.height;
        setActiveHeight((previous) => {
          const nextHeight =
            previous.key === layoutKey
              ? Math.max(previous.height, height)
              : height;
          return previous.key === layoutKey && previous.height === nextHeight
            ? previous
            : { key: layoutKey, height: nextHeight };
        });
      });
      observer.observe(node);
      activeHeightObserverRef.current = observer;
    },
    [retainActiveHeight, layoutKey],
  );
  useEffect(() => () => activeHeightObserverRef.current?.disconnect(), []);

  // --- Tab navigation state (inline reducer) ---
  // 内部のリデューサーで管理するタブ移動の状態。

  const activeIndex = Math.max(
    0,
    tabs.findIndex((t) => t.key === activeKey),
  );

  const [tabNavState, tabNavDispatch] = useReducer(tabNavReducer, {
    currentIndex: Math.max(0, Math.min(activeIndex, tabs.length - 1)),
    tabCount: tabs.length,
    pendingTabChange: false,
  });

  // Re-initialise when tab count or active key changes
  // タブ数または現在のタブのキーが変わったら初期化し直す。
  const prevTabCountRef = useRef(tabs.length);
  const prevActiveIndexRef = useRef(activeIndex);

  useEffect(() => {
    if (
      prevTabCountRef.current !== tabs.length ||
      prevActiveIndexRef.current !== activeIndex
    ) {
      tabNavDispatch({
        type: 'INITIALIZE',
        payload: { tabCount: tabs.length, initialIndex: activeIndex },
      });
      prevTabCountRef.current = tabs.length;
      prevActiveIndexRef.current = activeIndex;
    }
  }, [tabs.length, activeIndex]);

  // Fire onTabChange after reducer state transitions
  // リデューサーの状態が遷移した後で onTabChange を呼ぶ。
  useEffect(() => {
    if (tabNavState.pendingTabChange) {
      const tab = tabs[tabNavState.currentIndex];
      if (tab) {
        onTabChange(tab.key);
      }
      tabNavDispatch({ type: 'CLEAR_PENDING' });
    }
  }, [
    tabNavState.pendingTabChange,
    tabNavState.currentIndex,
    tabs,
    onTabChange,
  ]);

  const goToNextTab = useCallback(() => {
    tabNavDispatch({ type: 'NEXT_TAB', wrapTabs });
  }, [wrapTabs]);

  const goToPrevTab = useCallback(() => {
    tabNavDispatch({ type: 'PREV_TAB', wrapTabs });
  }, [wrapTabs]);

  const tabNavActions = useMemo(
    () => ({ goToNextTab, goToPrevTab }),
    [goToNextTab, goToPrevTab],
  );

  const { tabNavHints } = useBTDKeyboardHandlers({
    tabs,
    onClose,
    tabNavActions,
    isActive,
    defaultHintLabels,
    arrowTabNavigation,
  });

  // Read context-registered hints from child components (via HintRegistryProvider)
  // HintRegistryProvider を通じて子コンポーネントがコンテキストに登録した案内を読む。
  const contextHints = useRegisteredHints();

  // Determine footer content: explicit string prop > auto-generated from hints
  // フッターの内容は、指定された文字列を優先し、なければ案内から自動生成する。
  const footerText = useMemo(() => {
    if (footer) return footer;
    // Merge tab-nav hints + context-registered hints + extra hints
    // タブ移動の案内、コンテキストに登録された案内、追加の案内を統合する。
    const allHints = [
      ...tabNavHints,
      ...contextHints,
      ...(extraHints ?? []),
    ].sort((a, b) => a.order - b.order);
    if (allHints.length === 0) return undefined;
    // Deduplicate by label
    // ラベルが重なる案内を1つにまとめる。
    const seen = new Set<string>();
    const unique: ShortcutHint[] = [];
    for (const h of allHints) {
      if (!seen.has(h.label)) {
        seen.add(h.label);
        unique.push(h);
      }
    }
    return unique.map((h) => h.label).join(' \u00b7 ');
  }, [footer, tabNavHints, contextHints, extraHints]);

  const innerContent = (
    <Box flexDirection="column" width="100%">
      {/* Tab bar: Title > [ActiveTab]  InactiveTab（タブバーにはタイトル、選択中のタブ、ほかのタブを並べる。） */}
      <Box flexDirection="row" gap={1}>
        {title && tabs.length > 0 && (
          <>
            <Text color={theme.text.primary} bold>
              {` ${title}`}
            </Text>
            <Text color={theme.text.secondary}>{titleSeparator}</Text>
          </>
        )}
        {title && tabs.length === 0 && (
          <Text color={theme.text.primary} bold>
            {` ${title}`}
          </Text>
        )}
        {tabs.map((tab, index) => {
          const isSelected = tab.key === activeKey;
          return (
            <Fragment key={tab.key}>
              {orderedTabs && index > 0 && (
                <Text color={theme.text.secondary}>{'>'}</Text>
              )}
              {isSelected ? (
                <Box>
                  <Text
                    color={theme.ui.focus}
                    bold
                    backgroundColor={theme.background.focus}
                  >
                    {` ${tab.label} `}
                  </Text>
                </Box>
              ) : (
                <Box>
                  <Text color={theme.text.secondary}>{` ${tab.label} `}</Text>
                </Box>
              )}
            </Fragment>
          );
        })}
      </Box>

      {showSeparator && <HorizontalLine />}

      {/* Content area（本文の表示領域。） */}
      {showContent && (
        <Box
          flexDirection="column"
          paddingLeft={1}
          paddingRight={1}
          ref={retainActiveHeight ? activeContentRef : undefined}
          {...(retainActiveHeight && activeHeight.key === layoutKey
            ? { minHeight: activeHeight.height }
            : {})}
          {...(useEqualization && measured && maxHeight !== undefined
            ? { height: maxHeight }
            : {})}
        >
          {useEqualization ? (
            <EqualizedPanels
              tabs={tabs}
              activeKey={activeKey}
              tabPanels={tabPanels}
              measured={measured}
              reportHeights={reportHeights}
            />
          ) : (
            children
          )}
        </Box>
      )}

      {/* Footer hint（フッターに表示する操作案内。） */}
      {footerText && (
        <Box
          paddingLeft={1}
          marginTop={1}
          width="100%"
          {...(footerMinHeight !== undefined
            ? { minHeight: footerMinHeight }
            : {})}
        >
          <Text color={theme.text.secondary} dimColor italic>
            {footerText}
          </Text>
        </Box>
      )}
    </Box>
  );

  // Wrap in border if borderColor is specified
  // borderColor を指定した場合は枠で囲む。
  if (borderColor) {
    return (
      <Box flexDirection="column" width="100%">
        <Box
          flexDirection="column"
          borderStyle={getBorderStyle('dialog')}
          borderColor={borderColor}
          padding={1}
          marginLeft={1}
          marginRight={1}
        >
          {innerContent}
        </Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width="100%">
      {innerContent}
    </Box>
  );
}

/**
 * Internal: renders all tab panels on the first frame to measure their natural
 * heights, then switches to showing only the active panel.
 *
 * Frame 1 (measuring): All panels render stacked in a column. Each panel is
 * wrapped in a ref'd Box so measureElement can read its natural height.
 * After layout, heights are reported to the parent and `measured` flips true.
 *
 * Frame 2+ (display): Only the active panel renders. The parent container's
 * height is locked to the tallest measured panel via the `height` prop.
 */
// 初回フレームで全タブのパネルを縦に積んで描き、本来の高さを測った後、選択したパネルだけを表示する内部処理。
// 各パネルを ref 付きの Box で囲み、measureElement から高さを読めるようにする。
// レイアウト後に結果を親へ渡し、measured が true になる。
// 2フレーム目以降は選択中のパネルだけを描き、親の高さを height プロパティで実測値の最大に固定する。
function EqualizedPanels({
  tabs,
  activeKey,
  tabPanels,
  measured,
  reportHeights,
}: {
  tabs: TabItem[];
  activeKey: string;
  tabPanels: Record<string, React.ReactNode>;
  measured: boolean;
  reportHeights: (heights: Record<string, number>) => void;
}): React.JSX.Element {
  const refsMap = useRef<Record<string, DOMElement | null>>({});

  // Measure all panel heights after layout (synchronously via useLayoutEffect)
  // useLayoutEffect を使い、レイアウト後に全パネルの高さを同期的に測定する。
  useLayoutEffect(() => {
    if (measured) return;

    const heights: Record<string, number> = {};
    let allReady = true;
    for (const tab of tabs) {
      const el = refsMap.current[tab.key];
      if (el) {
        heights[tab.key] = measureElement(el).height;
      } else {
        allReady = false;
      }
    }
    if (allReady) {
      reportHeights(heights);
    }
  }, [measured, tabs, tabPanels, reportHeights]);

  // Phase 1: render all panels stacked so we can measure each one's natural height.
  // This is visible for exactly one frame, then `measured` flips true.
  // 最初は本来の高さを測るため全パネルを縦に重ねて描く。
  // この表示は1フレームだけで、その後 measured を true にする。
  if (!measured) {
    return (
      <Box flexDirection="column">
        {tabs.map((tab) => (
          <Box
            key={tab.key}
            ref={(el: DOMElement | null) => {
              refsMap.current[tab.key] = el;
            }}
            flexDirection="column"
          >
            {tabPanels[tab.key]}
          </Box>
        ))}
      </Box>
    );
  }

  // Phase 2: only render the active panel. Parent container height is locked.
  // 次に選択中のパネルだけを描く。
  // 親コンテナーの高さは固定済み。
  return <Box flexDirection="column">{tabPanels[activeKey]}</Box>;
}
