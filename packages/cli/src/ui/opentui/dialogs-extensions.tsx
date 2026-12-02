/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI parity of the ink `/extensions` dialog (audit 01 G-4 / 05 G-12):
 * the Installed / Discover / Sources tab shell with its cycling rules
 * (Tab/Shift+Tab/←/→, Discover's marketplace filter clears in place on Tab,
 * Esc to close, status message coloring) plus the Installed-tab management
 * keys the footer promises — ↑↓ navigate (wrap-around), Space enable/disable,
 * f favorite, Enter details. The detail view reproduces the ink
 * ExtensionActionsView stack: info panel + actions list, scope select, and a
 * y/n uninstall confirm. Discover/Sources degrade honestly (they say so —
 * no fake loading state, no fake footer hints). Rows and mutations are
 * backend work (dialog-data.ts); MCP servers are managed in the /mcp dialog.
 *
 * 日本語
 * ink 版 `/extensions` ダイアログ（監査 01 G-4 / 05 G-12）の OpenTUI 互換実装:
 * Installed / Discover / Sources のタブ枠と、その切り替え規則（Tab/Shift+Tab/←/→。Discover で
 * マーケットプレイスの絞り込みがあるときは Tab でタブを移動せずその場で絞り込みを解除、Esc で閉じる、
 * 状態メッセージの色分け）に加え、フッターが案内している Installed タブの管理キー
 * （↑↓ 移動（端で折り返し）、Space 有効/無効、f お気に入り、Enter 詳細）を実装する。
 * 詳細ビューは ink の ExtensionActionsView の画面スタックを再現する: 情報パネル + 操作一覧、
 * スコープ選択、y/n のアンインストール確認。Discover/Sources は正直に機能を縮退させる
 * （未対応である旨を表示し、偽の読み込み中表示や偽のフッターヒントは出さない）。
 * 行データと変更処理はバックエンド（dialog-data.ts）の仕事。MCP サーバーは /mcp ダイアログで管理する。
 * 【注意: 実装との差異】現在は props に catalog（ExtensionCatalogContext）が渡されると、Discover /
 * Sources タブは ExtensionDiscoverTab.tsx / ExtensionSourcesTab.tsx の実装で実際に動作する。
 * 「縮退表示」になるのは catalog が無い場合だけ。
 */

// 【補足】このファイルの役割:
//  - 拡張機能（extensions: スキルや MCP サーバー、コマンドなどを束ねて追加するパッケージ）を管理する
//    OpenTuiExtensionsDialog を提供する。Installed タブの一覧・詳細・スコープ変更・アンインストール確認は
//    ここで描画し、Discover / Sources タブの中身とインストール時の同意/設定入力 UI は
//    ExtensionDiscoverTab.tsx / ExtensionSourcesTab.tsx / ExtensionAcquisition.tsx に委譲する。
//  - 主な利用元: opentui-dialog-mount.tsx（<OpenTuiExtensionsDialog> をマウントし、
//    dialog-data.ts の関数で行データ生成や有効化・更新などの変更処理を行う）。
//  - ExtensionRow / ExtensionsStatusMessage 型は dialog-data.ts や Extension*Tab.tsx からも参照される。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { C } from './theme.js';
import { t } from '../../i18n/index.js';
import { toOriginalKey } from './key-map.js';
import { useKeyboard, useTerminalDimensions } from '@opentui/react';
import { chromeRows, cycleTab, regionListWindow } from './dialogs-core.js';
import {
  DEFAULT_MAX_ITEMS_TO_SHOW,
  DialogSelect,
  dialogAreaWidth,
  useDialogSelect,
  type DialogListItem,
} from './dialogs-shared.js';
import { clampDialogHeight } from '../utils/layoutUtils.js';
import {
  getCachedStringWidth,
  stripUnsafeCharacters,
  truncateToWidth,
} from '../utils/textUtils.js';
import type { ExtensionUpdateCheckState } from './dialog-data.js';
import { OpenTuiExtensionDiscoverTab } from './ExtensionDiscoverTab.js';
import { OpenTuiExtensionSourcesTab } from './ExtensionSourcesTab.js';
import {
  OpenTuiExtensionPermission,
  useExtensionAcquisition,
  type ExtensionCatalogContext,
} from './ExtensionAcquisition.js';

// 【補足】タブ ID の定数。`as const` を付けると各値が string ではなくリテラル型
// （'installed' など）として扱われ、読み取り専用にもなる。
// 下の ExtensionsTab 型は「この定数オブジェクトの値のユニオン」= 'installed' | 'discover' | 'sources'。
// Java の enum の代わりに TypeScript でよく使われるパターン。
export const EXTENSIONS_TABS = {
  INSTALLED: 'installed',
  DISCOVER: 'discover',
  SOURCES: 'sources',
} as const;

export type ExtensionsTab =
  (typeof EXTENSIONS_TABS)[keyof typeof EXTENSIONS_TABS];

// 【補足】タブの表示順かつ Tab / ←→ で巡回する順序（cycleTab に渡す）。
export const EXTENSIONS_TAB_ORDER: readonly ExtensionsTab[] = [
  EXTENSIONS_TABS.INSTALLED,
  EXTENSIONS_TABS.DISCOVER,
  EXTENSIONS_TABS.SOURCES,
];

/** Parity of tabLabel in extensions/TabBar.tsx. （extensions/TabBar.tsx の tabLabel と同じ。タブの表示名を返す） */
export function extensionsTabLabel(tab: ExtensionsTab): string {
  switch (tab) {
    case EXTENSIONS_TABS.DISCOVER:
      return t('Discover');
    case EXTENSIONS_TABS.INSTALLED:
      return t('Installed');
    case EXTENSIONS_TABS.SOURCES:
      return t('Sources');
    default:
      return tab;
  }
}

/**
 * Footer hint for the Installed tab (the original text). Discover/Sources
 * get an honest hint instead: their ink footers promise keys this renderer
 * does not implement, so repeating them would be a lie.
 *
 * 日本語
 * Installed タブのフッターヒント（元と同じ文言）。Discover/Sources には正直なヒントを出す:
 * ink 版のフッターはこのレンダラーが実装していないキーを案内しているので、そのまま出すと嘘になる。
 * 【補足】catalog があり Discover/Sources の実装がフッターを指定した場合は、そちら（tabFooter）が優先される。
 */
export function extensionsFooterHint(tab: ExtensionsTab): string {
  switch (tab) {
    case EXTENSIONS_TABS.INSTALLED:
      return t(
        '↑↓ navigate · Space enable/disable · f favorite · Enter details · Esc close',
      );
    case EXTENSIONS_TABS.DISCOVER:
    case EXTENSIONS_TABS.SOURCES:
      return t('Tab / ←→ to switch · Esc to close');
    default:
      return '';
  }
}

// 【補足】ダイアログ下部に出す状態メッセージ（インストール成功・エラーなど）。type で色が決まる。
export interface ExtensionsStatusMessage {
  type: 'info' | 'success' | 'warning' | 'error';
  text: string;
}

/** Parity of the status Text coloring in ExtensionsManagerDialog. （ExtensionsManagerDialog の状態メッセージの色分けと同じ） */
export function extensionsStatusColor(status: ExtensionsStatusMessage): string {
  switch (status.type) {
    case 'error':
      return C.red;
    case 'warning':
      return C.yellow;
    case 'success':
      return C.green;
    default:
      return C.dim;
  }
}

// 【補足】Installed タブの 1 行（1 拡張機能）の表示用データ。dialog-data.ts で組み立てられる。
//  - key: 一意キー（選択状態の追跡に使う）/ label: 表示名 / enabled: false のときだけ無効扱い
//  - scope: インストール先（user = グローバル、project = ワークスペース）
//  - source / origin: 取得元（インストール元 URL やマーケットプレイス等）/ components: 含まれる部品の要約文字列
export interface ExtensionRow {
  key: string;
  label: string;
  meta?: string;
  enabled?: boolean;
  favorite?: boolean;
  scope?: 'user' | 'project';
  version?: string;
  source?: string;
  origin?: string;
  components?: string;
}

/** Detail-view actions (parity of PluginDetailAction). （詳細ビューの操作。PluginDetailAction と同じ） */
export type ExtensionDetailAction =
  | 'toggle'
  | 'favorite'
  | 'change-scope'
  | 'mark-update'
  | 'update'
  | 'uninstall';

// 【補足】Installed タブ内の画面状態。list（一覧）→ detail（詳細）→ scope-select / uninstall-confirm と進む。
type InstalledView = 'list' | 'detail' | 'scope-select' | 'uninstall-confirm';

// 【補足】OpenTuiExtensionsDialog の props。catalog があると Discover/Sources タブとインストール機能が有効になる。
export interface OpenTuiExtensionsDialogProps {
  catalog?: ExtensionCatalogContext;
  onClose: () => void;
  initialTab?: ExtensionsTab;
  status?: ExtensionsStatusMessage | null;
  /** True while a tab owns a sub-view (locks tab cycling). （タブがサブビューを開いている間は true。タブ切り替えをロックする） */
  tabLocked?: boolean;
  /** Optional tab-provided footer hint wins over the generic hint. （タブ側が指定するフッターヒント。汎用ヒントより優先） */
  tabFooter?: string | null;
  /** Marketplace filter for the Discover tab (set via Sources "Browse"). （Discover タブのマーケットプレイス絞り込み。Sources の "Browse" で設定される） */
  discoverFilter?: string | null;
  onDiscoverFilterChange?: (filter: string | null) => void;
  // 【補足】Partial<Record<K, V>> は「キー K の一部だけを持つかもしれないマップ型」。実際に使うのは Installed のみ。
  rowsByTab?: Partial<Record<ExtensionsTab, readonly ExtensionRow[]>>;
  /** Space / f on the highlighted Installed row. （Installed タブでハイライト中の行に対する Space / f 操作） */
  onRowAction?: (row: ExtensionRow, action: 'toggle' | 'favorite') => void;
  /**
   * Detail-view actions. `mark-update` resolves to the check state so the
   * detail view can offer "Update Now" right away (ink checkedUpdateState).
   *
   * 日本語
   * 詳細ビューの操作。`mark-update` は更新チェックの結果状態を返す（Promise で解決する）ので、
   * 詳細ビューはすぐに「Update Now」を提示できる（ink の checkedUpdateState と同じ）。
   * 【補足】戻り値の型が Promise / 値 / void のユニオンなので、呼び出し側は Promise.resolve() で包んで統一的に扱う。
   * arg は change-scope のときの移動先スコープ。
   */
  onDetailAction?: (
    row: ExtensionRow,
    action: ExtensionDetailAction,
    arg?: 'user' | 'project',
  ) =>
    | Promise<ExtensionUpdateCheckState | void>
    | ExtensionUpdateCheckState
    | void;
  /** True while a mutation is in flight (mashing Space is ignored). （変更処理の実行中は true。Space の連打は無視される） */
  busy?: boolean;
  /** The popup region's row budget; the Installed list windows from it. （ポップアップ領域の行予算。Installed 一覧の表示範囲はここから決まる） */
  availableTerminalHeight?: number;
}

// 【補足】/extensions ダイアログ本体。状態の概要:
//  - activeTab: 表示中のタブ / view: Installed タブ内の画面段階 / selectedKey: 詳細表示中の行のキー
//  - tabLocked: 外部指定・カタログ側のサブビュー・インストール中（acquisition.pending）のいずれかで true になり、
//    タブ切り替えを禁止する
//  - acquisition.permission: インストール中にユーザーの同意/入力が必要なとき、その UI を本体の代わりに表示する
export function OpenTuiExtensionsDialog(props: OpenTuiExtensionsDialogProps) {
  const {
    onClose,
    initialTab,
    status,
    tabLocked: tabLockedProp = false,
    tabFooter: tabFooterProp,
    discoverFilter: discoverFilterProp,
    onDiscoverFilterChange,
    rowsByTab,
    onRowAction,
    onDetailAction,
    busy = false,
    availableTerminalHeight,
    catalog,
  } = props;
  const acquisition = useExtensionAcquisition(catalog);
  // 【補足】カタログ側（Discover/Sources）のロック状態を state と ref の両方で持つ。state は再描画用、
  // ref はキーハンドラーが同じイベント処理中でも最新値を同期的に読めるようにするため
  // （state の更新は次の描画まで反映されない）。
  const [catalogLocked, setCatalogLocked] = useState(false);
  const catalogLockRef = useRef(false);
  const lockCatalog = useCallback((locked: boolean) => {
    catalogLockRef.current = locked;
    setCatalogLocked(locked);
  }, []);
  const [catalogFooter, setCatalogFooter] = useState<string | null>(null);
  // 【補足】catalogReload はカウンター。値を増やすと子タブに reloadSignal として伝わり、一覧を読み直させる。
  const [catalogReload, setCatalogReload] = useState(0);
  const onCatalogChanged = catalog?.onChanged;
  const onCatalogStatus = catalog?.onStatus;
  const catalogChanged = useCallback(() => {
    onCatalogChanged?.();
    setCatalogReload((n) => n + 1);
  }, [onCatalogChanged]);
  const tabLocked = tabLockedProp || catalogLocked || acquisition.pending;
  const tabFooter = catalogFooter ?? tabFooterProp;

  const [activeTab, setActiveTab] = useState<ExtensionsTab>(
    initialTab ?? EXTENSIONS_TABS.INSTALLED,
  );
  const [discoverFilter, setDiscoverFilter] = useState<string | null>(
    discoverFilterProp ?? null,
  );
  const [view, setView] = useState<InstalledView>('list');
  // Selected row tracked by key: rows are re-read after every mutation, so
  // keying keeps the cursor (and any open detail view) on the SAME item even
  // when it moves or changes state.
  // 選択行はキーで追跡する: 変更のたびに行データが読み直されるので、キーで持っておけば
  // その項目の位置や状態が変わっても、カーソル（と開いている詳細ビュー）は同じ項目に留まる。
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  // 【補足】詳細ビューで「Mark for Update」した結果。'update-available' なら「Update Now」を追加表示する。
  const [checkedUpdateState, setCheckedUpdateState] = useState<
    ExtensionUpdateCheckState | undefined
  >(undefined);

  const clearDiscoverFilter = useCallback(() => {
    setDiscoverFilter(null);
    onDiscoverFilterChange?.(null);
  }, [onDiscoverFilterChange]);

  // 【補足】タブを前後に巡回する。切り替え時に状態メッセージ・カタログのフッター・Discover の絞り込みを消す。
  // useCallback は関数の同一性を保ち（依存が変わらない限り同じ関数オブジェクト）、不要な再描画を避ける。
  const cycle = useCallback(
    (direction: 1 | -1) => {
      onCatalogStatus?.(null);
      setCatalogFooter(null);
      setDiscoverFilter(null);
      setActiveTab((current) =>
        cycleTab(EXTENSIONS_TAB_ORDER, current, direction),
      );
    },
    [onCatalogStatus],
  );

  const rows: readonly ExtensionRow[] = useMemo(
    () => rowsByTab?.[EXTENSIONS_TABS.INSTALLED] ?? [],
    [rowsByTab],
  );
  const currentRow = useMemo(
    () =>
      selectedKey
        ? (rows.find((row) => row.key === selectedKey) ?? null)
        : null,
    [rows, selectedKey],
  );

  // A reload that removed the item whose detail is open falls back to the
  // list (ink parity) — otherwise the view stays locked with no target.
  // 詳細を開いている項目が再読み込みで消えた（アンインストール等）場合は一覧に戻す（ink と同じ）。
  // そうしないと、対象の無いままビューがロックされ続けてしまう。
  useEffect(() => {
    if (view !== 'list' && !currentRow) {
      setView('list');
      setSelectedKey(null);
    }
  }, [view, currentRow]);

  const listItems: Array<DialogListItem<string> & { row: ExtensionRow }> =
    useMemo(
      () =>
        rows.map((row) => ({
          key: row.key,
          value: row.key,
          row,
        })),
      [rows],
    );

  // The single border (2), the tab bar (1), the content margin (1) and the
  // margins over the status line and the footer hint are the rows no run can
  // wrap into; the status text and the footer hint are charged the rows they
  // wrap into at the frame's content width (border and padding take a column
  // each side), and the list windows from what is left.
  // 一重の枠線 (2)、タブバー (1)、本文の余白 (1)、状態行とフッターヒントの上の余白は、折り返し得ない行。
  // 状態テキストとフッターヒントは、枠の内容幅（枠線とパディングで左右 1 桁ずつ消費）で折り返した行数で
  // 計上し、一覧はその残りから表示範囲を決める。
  // 【補足】下の fixed: 5 + (status ? 1 : 0) がこの固定行数。内容幅は dialogAreaWidth − 4。
  // catalogBodyHeight は Discover/Sources タブへ渡す本文の高さ（状態メッセージ分を差し引いたもの）。
  const hint =
    tabFooter ??
    (tabLocked || view !== 'list'
      ? t('Enter to select · Esc to go back')
      : extensionsFooterHint(activeTab));
  const { width, height } = useTerminalDimensions();
  const extensionsContentWidth = Math.max(1, dialogAreaWidth(width) - 4);
  const catalogBodyHeight = Math.max(
    0,
    (clampDialogHeight(availableTerminalHeight ?? height) ?? height) -
      (status
        ? 1 +
          chromeRows({
            fixed: 0,
            runs: [{ text: status.text, width: extensionsContentWidth }],
          })
        : 0),
  );
  const listWindow = regionListWindow(
    clampDialogHeight(availableTerminalHeight),
    {
      fixed: 5 + (status ? 1 : 0),
      runs: [
        ...(status
          ? [{ text: status.text, width: extensionsContentWidth }]
          : []),
        { text: hint, width: extensionsContentWidth },
      ],
    },
    listItems.length,
    DEFAULT_MAX_ITEMS_TO_SHOW,
  );
  // 【補足】Installed 一覧の選択リスト。Enter で選んだ行の詳細ビューを開く（更新チェック状態はリセット）。
  const listSelect = useDialogSelect({
    items: listItems,
    numbers: false,
    focused:
      activeTab === EXTENSIONS_TABS.INSTALLED &&
      view === 'list' &&
      !acquisition.pending,
    maxItemsToShow: listWindow.maxItemsToShow,
    onSelect: (key) => {
      setSelectedKey(key);
      setCheckedUpdateState(undefined);
      setView('detail');
    },
  });

  // 【補足】詳細ビューの操作一覧。有効/無効やお気に入りの状態に応じてラベルを切り替え、
  // 更新が見つかった場合だけ「Update Now」を挟み、最後に「Uninstall」を置く。
  const detailActions = useMemo(() => {
    if (!currentRow) return [];
    const enabled = currentRow.enabled !== false;
    const items: Array<
      DialogListItem<ExtensionDetailAction> & { label: string }
    > = [
      {
        key: 'toggle',
        value: 'toggle',
        label: enabled ? t('Disable') : t('Enable'),
      },
      {
        key: 'favorite',
        value: 'favorite',
        label: currentRow.favorite
          ? t('Remove from Favorites')
          : t('Add to Favorites'),
      },
      {
        key: 'change-scope',
        value: 'change-scope',
        label: t('Change scope'),
      },
      {
        key: 'mark-update',
        value: 'mark-update',
        label: t('Mark for Update'),
      },
    ];
    if (checkedUpdateState === 'update-available') {
      items.push({
        key: 'update',
        value: 'update',
        label: t('Update Now'),
      });
    }
    items.push({
      key: 'uninstall',
      value: 'uninstall',
      label: t('Uninstall'),
    });
    return items;
  }, [currentRow, checkedUpdateState]);

  const detailSelect = useDialogSelect({
    items: detailActions,
    // Re-sync the cursor when re-entering detail: the action list shrinks
    // (checked-update state resets) so the stale activeIndex can be out of
    // range — Enter would read items[5] = undefined.
    // 詳細ビューに入り直したときはカーソルを再同期する: 操作一覧が短くなる（更新チェック状態がリセット
    // される）ため、古い activeIndex が範囲外になり得る — そのまま Enter すると items[5] = undefined を読んでしまう。
    resyncKey: view,
    numbers: false,
    focused: view === 'detail' && !acquisition.pending,
    // 【補足】操作ごとの分岐:
    //  - change-scope / uninstall: 次の画面（スコープ選択 / 確認）へ進むだけで、まだ実行しない
    //  - mark-update / update: 実行し、返ってきた更新チェック状態を保存する（Update Now 表示の判定用）
    //  - toggle / favorite: そのまま実行
    // `void Promise.resolve(...).catch(() => {})` は「結果を待たずに投げっぱなしにし、
    // 失敗しても未処理の Promise 拒否（unhandled rejection）にしない」ための定型句。
    // エラーの表示は onDetailAction 側（status メッセージ）で行われる【推測】。
    onSelect: (action) => {
      if (!currentRow) return;
      if (action === 'change-scope') {
        setView('scope-select');
        return;
      }
      if (action === 'uninstall') {
        setView('uninstall-confirm');
        return;
      }
      if (action === 'mark-update' || action === 'update') {
        void Promise.resolve(onDetailAction?.(currentRow, action))
          .then((state) => {
            if (state) setCheckedUpdateState(state);
          })
          .catch(() => {});
        return;
      }
      void Promise.resolve(onDetailAction?.(currentRow, action)).catch(
        () => {},
      );
    },
  });

  const scopeItems = useMemo<
    Array<DialogListItem<'user' | 'project'> & { label: string }>
  >(
    () => [
      {
        key: 'user',
        value: 'user' as const,
        label: t('Global (User Scope)'),
      },
      {
        key: 'project',
        value: 'project' as const,
        label: t('Project (Workspace)'),
      },
    ],
    [],
  );

  const scopeSelect = useDialogSelect({
    items: scopeItems,
    numbers: false,
    // Default the cursor to the current scope so the user sees what is in
    // effect (ink scopeItems initialIndex parity).
    // カーソルの初期位置を現在のスコープに合わせ、何が有効になっているかをユーザーに見せる
    // （ink の scopeItems の initialIndex と同じ）。
    initialIndex: currentRow?.scope === 'project' ? 1 : 0,
    // ink remounts the radio select on every scope-view entry; resync on
    // entry re-applies the live-scope initialIndex (the mount-time lazy
    // initializer runs before any row is selected).
    // ink はスコープ画面に入るたびにラジオ選択を再マウントする。ここでは入るたびに再同期して、
    // その時点のスコープに基づく initialIndex を適用し直す（マウント時の遅延初期化は、
    // まだどの行も選ばれていない時点で走ってしまうため、それだけでは足りない）。
    resyncKey: view,
    focused: view === 'scope-select' && !acquisition.pending,
    onSelect: (scope) => {
      if (currentRow)
        void Promise.resolve(
          onDetailAction?.(currentRow, 'change-scope', scope),
        ).catch(() => {});
      setView('detail');
    },
  });

  // 【補足】ダイアログ全体のキー処理。優先順:
  //  1. インストール処理中（acquisition.pending）は何もしない（同意 UI 側がキーを処理する）
  //  2. Installed のサブビュー中: Esc で 1 段戻る、アンインストール確認なら y/Enter で実行・n で戻る
  //  3. タブがロック中なら以降を無視
  //  4. Tab / ← → でタブ切り替え、Esc で閉じる
  //  5. Installed 一覧では Space で有効/無効、f でお気に入り（busy 中は無視して連打による二重実行を防ぐ）
  useKeyboard((key) => {
    if (acquisition.pending) return;
    const original = toOriginalKey(key);
    const name = original.name;

    if (view !== 'list') {
      // Locked sub-view: Esc walks back one level; Tab/←→ stay inert.
      // ロックされたサブビュー: Esc で 1 段戻る。Tab/←→ は反応しない。
      if (name === 'escape') {
        setView((current) => (current === 'detail' ? 'list' : 'detail'));
        return;
      }
      if (view === 'uninstall-confirm') {
        // y/Enter confirms (ink UninstallConfirmStep), n backs out.
        // y/Enter で確定（ink の UninstallConfirmStep と同じ）、n で取り消して詳細へ戻る。
        if (original.sequence === 'y' || name === 'return') {
          if (currentRow)
            void Promise.resolve(
              onDetailAction?.(currentRow, 'uninstall'),
            ).catch(() => {});
          setView('list');
        } else if (original.sequence === 'n') {
          setView('detail');
        }
      }
      return;
    }

    if (tabLocked || catalogLockRef.current) return;
    if (name === 'tab') {
      // On Discover with an active marketplace filter, Tab clears the
      // filter in place instead of leaving the tab — the "(Tab to clear)"
      // promise from the original.
      // Discover タブでマーケットプレイスの絞り込みが有効なときは、Tab でタブを離れずにその場で
      // 絞り込みを解除する — 元実装が表示している「(Tab to clear)」の約束どおり。
      if (activeTab === EXTENSIONS_TABS.DISCOVER && discoverFilter) {
        clearDiscoverFilter();
      } else {
        cycle(original.shift ? -1 : 1);
      }
    } else if (name === 'right') {
      cycle(1);
    } else if (name === 'left') {
      cycle(-1);
    } else if (name === 'escape') {
      onClose();
    } else if (activeTab === EXTENSIONS_TABS.INSTALLED && !busy) {
      // 【補足】一覧が 1 行も表示されていない（端末が低すぎる）ときは、見えない行を操作しないよう無視する。
      // activeIndexRef.current はカーソル位置の最新値（ref なので描画を待たずに読める）。
      if (listWindow.maxItemsToShow < 1) return;
      const row = listItems[listSelect.activeIndexRef.current]?.row;
      if (!row) return;
      if (name === 'space' || original.sequence === ' ') {
        onRowAction?.(row, 'toggle');
      } else if (
        original.sequence === 'f' &&
        !original.ctrl &&
        !original.meta
      ) {
        onRowAction?.(row, 'favorite');
      }
    }
  });

  // 【補足】Installed タブの本文を view に応じて描き分ける:
  // detail（情報パネル + 操作一覧）/ scope-select / uninstall-confirm / 空表示 / 一覧。
  const renderInstalledContent = () => {
    if (view === 'detail' && currentRow) {
      const enabled = currentRow.enabled !== false;
      return (
        <box flexDirection="column">
          <box flexDirection="column">
            <box flexDirection="row">
              <box width={10} flexShrink={0}>
                <text fg={C.text}>{t('Name:')}</text>
              </box>
              <text fg={C.text}>{currentRow.label}</text>
            </box>
            {currentRow.version !== undefined && (
              <box flexDirection="row">
                <box width={10} flexShrink={0}>
                  <text fg={C.text}>{t('Version:')}</text>
                </box>
                <text fg={C.text}>{currentRow.version}</text>
              </box>
            )}
            <box flexDirection="row">
              <box width={10} flexShrink={0}>
                <text fg={C.text}>{t('Scope:')}</text>
              </box>
              <text fg={C.text}>
                {currentRow.scope === 'project' ? t('Project') : t('User')}
              </text>
            </box>
            <box flexDirection="row">
              <box width={10} flexShrink={0}>
                <text fg={C.text}>{t('Status:')}</text>
              </box>
              <text fg={enabled ? C.green : C.dim}>
                {enabled ? t('active') : t('disabled')}
              </text>
              {currentRow.favorite ? <text fg={C.yellow}> ★</text> : null}
            </box>
            {currentRow.source && (
              <box flexDirection="row">
                <box width={10} flexShrink={0}>
                  <text fg={C.text}>{t('Source:')}</text>
                </box>
                <text fg={C.text}>{currentRow.source}</text>
              </box>
            )}
            {currentRow.origin && (
              <box flexDirection="row">
                <box width={10} flexShrink={0}>
                  <text fg={C.text}>{t('Origin:')}</text>
                </box>
                <text fg={C.text}>{currentRow.origin}</text>
              </box>
            )}
            <box flexDirection="row">
              <box width={10} flexShrink={0}>
                <text fg={C.text}>{t('Components:')}</text>
              </box>
              <text fg={C.text}>{currentRow.components ?? t('None')}</text>
            </box>
          </box>
          <box marginTop={1} flexDirection="column">
            <text fg={C.dim}>{t('Actions')}</text>
            <DialogSelect
              items={detailActions}
              activeIndex={detailSelect.activeIndex}
              scrollOffset={detailSelect.scrollOffset}
              showNumbers={false}
              showScrollArrows
              focused={view === 'detail'}
              onHover={detailSelect.highlightIndex}
              onWheel={(direction) =>
                detailSelect.highlightIndex(
                  Math.max(
                    0,
                    Math.min(
                      detailActions.length - 1,
                      detailSelect.activeIndexRef.current +
                        (direction === 'down' ? 1 : -1),
                    ),
                  ),
                )
              }
              onSelectIndex={detailSelect.selectIndex}
              renderLabel={(item, context) => (
                <text fg={context.titleColor}>{item.label}</text>
              )}
            />
          </box>
        </box>
      );
    }

    if (view === 'scope-select' && currentRow) {
      return (
        <box flexDirection="column">
          <text fg={C.text}>
            {t('Change scope for "{{name}}":', { name: currentRow.label })}
          </text>
          <DialogSelect
            items={scopeItems}
            activeIndex={scopeSelect.activeIndex}
            scrollOffset={scopeSelect.scrollOffset}
            showNumbers={false}
            focused={view === 'scope-select'}
            onHover={scopeSelect.highlightIndex}
            onWheel={(direction) =>
              scopeSelect.highlightIndex(
                Math.max(
                  0,
                  Math.min(
                    scopeItems.length - 1,
                    scopeSelect.activeIndexRef.current +
                      (direction === 'down' ? 1 : -1),
                  ),
                ),
              )
            }
            onSelectIndex={scopeSelect.selectIndex}
            renderLabel={(item, context) => (
              <text fg={context.titleColor}>{item.label}</text>
            )}
          />
        </box>
      );
    }

    if (view === 'uninstall-confirm' && currentRow) {
      return (
        <box flexDirection="column">
          <text fg={C.red}>
            {t('Are you sure you want to uninstall extension "{{name}}"?', {
              name: currentRow.label,
            })}
          </text>
          <text fg={C.red}>
            {t('Note: Uninstall permanently removes this extension.')}
          </text>
          <text fg={C.dim}>{t('y to confirm · n/Esc to go back')}</text>
        </box>
      );
    }

    if (rows.length === 0) {
      return <text fg={C.dim}>{t('No extensions installed.')}</text>;
    }

    return (
      <DialogSelect
        items={listItems}
        activeIndex={listSelect.activeIndex}
        scrollOffset={listSelect.scrollOffset}
        maxItemsToShow={listWindow.maxItemsToShow}
        showNumbers={false}
        showScrollArrows={listWindow.showScrollArrows}
        focused={activeTab === EXTENSIONS_TABS.INSTALLED && view === 'list'}
        onHover={listSelect.highlightIndex}
        onWheel={(direction) =>
          listSelect.highlightIndex(
            Math.max(
              0,
              Math.min(
                listItems.length - 1,
                listSelect.activeIndexRef.current +
                  (direction === 'down' ? 1 : -1),
              ),
            ),
          )
        }
        onSelectIndex={listSelect.selectIndex}
        renderLabel={(item, context) => {
          const row = item.row;
          const enabled = row.enabled !== false;
          const color = context.isSelected ? C.green : enabled ? C.text : C.dim;
          // The row is charged one physical row, so its runs clip to the
          // columns it owns: the content width less DialogSelect's indicator
          // box (2), less the scope/status run that shares the row. An
          // unclipped npm-style name wraps the row into two and the window
          // paints rows the region clips off the tail.
          // 行は物理 1 行として計上されているので、各文字列はその行が使える桁数に切り詰める:
          // 内容幅から DialogSelect の選択マーカー欄 (2) と、同じ行に並ぶスコープ/状態の文字列を引いた幅。
          // 切り詰めないと npm 風の長い名前で行が 2 行に折り返し、表示範囲の末尾の行が領域のクリップで消える。
          const scopeRun = row.scope === 'project' ? ` (${t('project')})` : '';
          const statusRun = enabled
            ? ` (${t('active')})`
            : ` (${t('disabled')})`;
          const labelWidth = Math.max(
            1,
            extensionsContentWidth -
              2 -
              getCachedStringWidth(scopeRun) -
              getCachedStringWidth(statusRun),
          );
          const starRun = row.favorite && labelWidth > 2 ? ' ★' : '';
          const nameRun = truncateToWidth(
            row.label,
            Math.max(1, labelWidth - getCachedStringWidth(starRun)),
          );
          return (
            <box flexDirection="row">
              <box flexGrow={1}>
                <text fg={color}>{nameRun}</text>
                {starRun ? <text fg={C.yellow}>{starRun}</text> : null}
              </box>
              <text fg={context.isSelected ? C.green : C.dim}>
                {scopeRun}
                {statusRun}
              </text>
            </box>
          );
        }}
      />
    );
  };

  // 【補足】描画構成: インストール中の同意/設定入力 UI（あれば）→ 本体の枠（同意 UI 表示中は visible=false で隠す）。
  // 本体はタブバー → タブ本文 → 状態メッセージ → フッターヒント。
  // タブ本文は catalog の有無で分岐し、catalog があれば Discover/Sources は実装済みのタブ部品、
  // 無ければ「OpenTUI ではまだ使えません」という縮退表示になる。
  // Sources の onBrowse はマーケットプレイス名で Discover を絞り込んで切り替える。名前は外部由来なので
  // stripUnsafeCharacters で制御文字を除去してから使う。
  return (
    <>
      {acquisition.permission ? (
        <OpenTuiExtensionPermission
          permission={acquisition.permission}
          width={extensionsContentWidth}
          availableTerminalHeight={availableTerminalHeight ?? height}
        />
      ) : null}
      <box
        visible={!acquisition.permission}
        flexDirection="column"
        borderStyle="single"
        borderColor={C.dim}
        paddingX={1}
      >
        <box flexDirection="row">
          {EXTENSIONS_TAB_ORDER.map((tab) => {
            const isActive = tab === activeTab;
            return (
              <box key={tab} marginRight={2}>
                <text
                  fg={isActive ? '#000000' : C.dim}
                  bg={isActive ? C.accent : undefined}
                  attributes={isActive ? 1 : undefined}
                >
                  {` ${extensionsTabLabel(tab)} `}
                </text>
              </box>
            );
          })}
          <text fg={tabLocked || view !== 'list' ? '#555555' : C.dim}>
            {
              // The chrome charges the tab bar one row, so the hint gets the
              // columns the tabs leave rather than wrapping onto a second.
              // 枠の計算ではタブバーを 1 行として数えているので、ヒントは 2 行目へ折り返さず、
              // タブが使った残りの桁数に切り詰める。
              truncateToWidth(
                t('(Tab / ←→ to switch)'),
                Math.max(
                  0,
                  extensionsContentWidth -
                    EXTENSIONS_TAB_ORDER.reduce(
                      (total, tab) =>
                        total +
                        getCachedStringWidth(` ${extensionsTabLabel(tab)} `) +
                        2,
                      0,
                    ),
                ),
              )
            }
          </text>
        </box>

        <box marginTop={1} flexDirection="column">
          {activeTab === EXTENSIONS_TABS.DISCOVER &&
          discoverFilter &&
          !catalog ? (
            <text fg={C.dim}>
              {t('Marketplace: {{name}}', { name: discoverFilter })}{' '}
              {t('(Tab to clear)')}
            </text>
          ) : null}
          {catalog && activeTab === EXTENSIONS_TABS.DISCOVER ? (
            <OpenTuiExtensionDiscoverTab
              manager={catalog.manager}
              cwd={catalog.cwd}
              isCurrent={catalog.isCurrent}
              isActive={!acquisition.permission}
              availableTerminalHeight={catalogBodyHeight}
              reloadSignal={catalogReload}
              marketplaceFilter={discoverFilter}
              onLockChange={lockCatalog}
              onStatus={catalog.onStatus}
              onInstalled={catalogChanged}
              onFooter={setCatalogFooter}
              install={(source, scope) =>
                acquisition.install(source, scope, true)
              }
            />
          ) : catalog && activeTab === EXTENSIONS_TABS.SOURCES ? (
            <OpenTuiExtensionSourcesTab
              manager={catalog.manager}
              cwd={catalog.cwd}
              isCurrent={catalog.isCurrent}
              isActive={!acquisition.permission}
              availableTerminalHeight={catalogBodyHeight}
              reloadSignal={catalogReload}
              onLockChange={lockCatalog}
              onStatus={catalog.onStatus}
              onChanged={catalogChanged}
              onFooter={setCatalogFooter}
              install={(source, scope) =>
                acquisition.install(source, scope, false)
              }
              onBrowse={(name) => {
                catalog.onStatus(null);
                lockCatalog(false);
                setCatalogFooter(null);
                setDiscoverFilter(stripUnsafeCharacters(name));
                setActiveTab(EXTENSIONS_TABS.DISCOVER);
              }}
            />
          ) : activeTab === EXTENSIONS_TABS.DISCOVER ? (
            <box flexDirection="column">
              <text fg={C.dim}>
                {t('Discover is not yet available in the OpenTUI renderer.')}
              </text>
              <text fg={C.dim}>
                {t('Manage installed extensions on the Installed tab.')}
              </text>
            </box>
          ) : activeTab === EXTENSIONS_TABS.SOURCES ? (
            <text fg={C.dim}>
              {t(
                'Marketplace sources are not yet available in the OpenTUI renderer.',
              )}
            </text>
          ) : (
            renderInstalledContent()
          )}
        </box>

        {status && (
          <box marginTop={1}>
            <text fg={extensionsStatusColor(status)}>{status.text}</text>
          </box>
        )}

        <box marginTop={1}>
          <text fg={C.dim}>{hint}</text>
        </box>
      </box>
    </>
  );
}
