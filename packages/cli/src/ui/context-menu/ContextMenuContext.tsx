/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: VP モードの右クリックコンテキストメニューの状態（開閉・項目・位置・選択中の項目）を
// React Context として共有するプロバイダーとフック、およびメニューの寸法・位置計算ヘルパーを提供する。
// - ContextMenuProvider は ui/AppContainer.tsx でアプリ全体を包むように配置される。
// - 状態の書き込み側は ContentMouseController.tsx（マウス操作）、読み取り・描画側は ContextMenuOverlay.tsx
//   （ui/layouts/DefaultAppLayout.tsx に配置され、AgentChatContent など他の画面とも共有される）。
//   hooks/useKeypress.ts は isMenuOpen() を使い、メニューを開いた直後でまだ描画されていない間のキー入力を捨てる。
// 【補足】React Context は、props を何階層もバケツリレーせずに子孫コンポーネントへ値を配る仕組み
// （DI コンテナからシングルトンを取り出すイメージに近い）。
import type React from 'react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

/** One executable entry of the right-click context menu. （右クリックコンテキストメニューの実行可能な 1 項目） */
export interface ContextMenuItem {
  id: string;
  label: string;
  onSelect: () => void;
}

/**
 * Open-menu state. `position` is the clamped composited-frame grid coordinate
 * where the menu's top-left border renders (same space `terminalToGrid`
 * produces), so the overlay and the mouse controller share one geometry.
 *
 * 日本語
 * 開いているメニューの状態。`position` はメニュー左上の枠線を描画する、クランプ済みの合成フレーム上の
 * グリッド座標（`terminalToGrid` が返すのと同じ座標系）。これによりオーバーレイとマウスコントローラーが
 * 同じ幾何情報を共有できる。
 */
export interface ContextMenuState {
  items: ContextMenuItem[];
  position: { x: number; y: number };
}

// 【補足】Context が配る値の型。menu が null ならメニューは閉じている。
// isMenuOpen() は描画を待たずに最新の開閉状態を同期的に返す（menuRef を参照）。
export interface ContextMenuContextValue {
  menu: ContextMenuState | null;
  isMenuOpen: () => boolean;
  selectedIndex: number;
  openMenu: (
    items: ContextMenuItem[],
    position: { x: number; y: number },
  ) => void;
  closeMenu: () => void;
  setSelectedIndex: (index: number) => void;
  /** Runs item `index` (bounds-checked) and closes the menu. （`index` 番目の項目を範囲チェック付きで実行し、メニューを閉じる） */
  executeIndex: (index: number) => void;
}

// 【補足】プロバイダー外で使われた場合の既定値（メニューなし・すべて何もしない操作）。
// 下の useContextMenu() の JSDoc にある通り、主にテストでプロバイダーなしに使うことを想定している。
const ContextMenuContext = createContext<ContextMenuContextValue>({
  menu: null,
  isMenuOpen: () => false,
  selectedIndex: 0,
  openMenu: () => {},
  closeMenu: () => {},
  setSelectedIndex: () => {},
  executeIndex: () => {},
});

export const ContextMenuProvider: React.FC<{
  children: React.ReactNode;
  /**
   * Notified whenever the menu opens or closes. AppContainer mirrors the
   * state into a ref to gate its always-active global keypress handler
   * (which lives outside this provider's subtree and cannot consume keys).
   *
   * 日本語
   * メニューが開閉するたびに通知されるコールバック。AppContainer はこの状態を ref に写し取り、
   * 常に有効なグローバルのキー入力ハンドラーを抑止するのに使う（そのハンドラーはこのプロバイダーの
   * 子孫ツリーの外にあり、キーを横取りできないため）。
   */
  onMenuChange?: (open: boolean) => void;
}> = ({ children, onMenuChange }) => {
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [selectedIndex, setSelectedIndexState] = useState(0);

  // Mirror of the current menu for stable callbacks that must read the latest
  // state without re-creating on every change (and without running side
  // effects inside a state updater, which StrictMode double-invokes).
  // 現在のメニューの写し。毎回作り直さない安定したコールバックから最新状態を読むためのもの
  // （また、StrictMode が 2 回呼び出す state 更新関数の中で副作用を実行しないようにするため）。
  // 【補足】useState の値は次の描画まで更新されないため、同一ティック内で連続して届くイベントでも
  // 正しい状態を読めるよう ref を同期的に書き換えている。
  const menuRef = useRef<ContextMenuState | null>(null);
  menuRef.current = menu;
  const isMenuOpen = useCallback(() => menuRef.current !== null, []);

  // 【補足】メニューを開く。項目が空なら何もしない。開いたら選択位置を先頭（0）に戻す。
  const openMenu = useCallback(
    (items: ContextMenuItem[], position: { x: number; y: number }) => {
      if (items.length === 0) return;
      menuRef.current = { items, position };
      // The app-level key handler sits outside this provider.
      // アプリレベルのキー入力ハンドラーはこのプロバイダーの外にあるため、描画を待たずに即座に通知する。
      onMenuChange?.(true);
      setMenu(menuRef.current);
      setSelectedIndexState(0);
    },
    [onMenuChange],
  );

  const closeMenu = useCallback(() => {
    // Clear the mirror synchronously: KeypressContext can dispatch a whole
    // stdin chunk in one tick with no render between, so an executeIndex
    // landing right after a dismissal must not read the stale menu.
    // 写しは同期的にクリアする: KeypressContext は stdin のチャンク全体を描画を挟まずに 1 ティックで
    // ディスパッチしうるので、閉じた直後に届いた executeIndex が古いメニューを読んではいけない。
    menuRef.current = null;
    setMenu(null);
  }, []);

  // 【補足】描画後にも開閉状態を通知し、closeMenu() など状態変更経由の開閉も onMenuChange に反映する。
  useEffect(() => {
    onMenuChange?.(menu !== null);
  }, [menu, onMenuChange]);

  const setSelectedIndex = useCallback((index: number) => {
    setSelectedIndexState(index);
  }, []);

  const executeIndex = useCallback((index: number) => {
    // Same synchronous guard as closeMenu: KeypressContext broadcasts a whole
    // stdin chunk in one tick with no render between, so a double Enter must
    // not run the item twice. Null the mirror before the async setMenu.
    // closeMenu と同じ同期ガード: KeypressContext は stdin のチャンク全体を描画を挟まず 1 ティックで配信するので、
    // Enter が 2 回届いても項目を 2 回実行してはいけない。非同期な setMenu の前に写しを null にする。
    // 【補足】`current?.items[index]?.onSelect()` のオプショナルチェーンにより、メニューが無い/範囲外の index なら何もしない（範囲チェック）。
    const current = menuRef.current;
    menuRef.current = null;
    setMenu(null);
    current?.items[index]?.onSelect();
  }, []);

  // 【補足】useMemo で Context の値オブジェクトを、依存値が変わったときだけ作り直す。
  // 毎描画で新オブジェクトにすると、利用側コンポーネントが不要に再描画されるため。
  const value = useMemo(
    () => ({
      menu,
      isMenuOpen,
      selectedIndex,
      openMenu,
      closeMenu,
      setSelectedIndex,
      executeIndex,
    }),
    [
      menu,
      isMenuOpen,
      selectedIndex,
      openMenu,
      closeMenu,
      setSelectedIndex,
      executeIndex,
    ],
  );

  return (
    <ContextMenuContext.Provider value={value}>
      {children}
    </ContextMenuContext.Provider>
  );
};

/**
 * Menu state + actions. Safe outside a provider (tests): reports no menu and
 * no-op actions.
 *
 * 日本語
 * メニューの状態と操作を返すフック。プロバイダーの外（テストなど）でも安全に使え、
 * その場合はメニューなし・何もしない操作が返る。
 */
export function useContextMenu(): ContextMenuContextValue {
  return useContext(ContextMenuContext);
}

/**
 * Outer size of the rendered menu box (border included) for a given item
 * list. Used by the mouse controller for hit-testing and the open-time clamp.
 * The overlay re-encodes this geometry itself (border + one-space padding per
 * row), so its row rendering must stay in sync with these constants by hand.
 *
 * 日本語
 * 指定の項目リストを描画したときのメニュー枠の外寸（枠線を含む）。マウスコントローラーが
 * 当たり判定と、開く時点の位置クランプに使う。オーバーレイ側はこの寸法を独自に再現している
 * （枠線 + 各行の左右 1 文字のパディング）ので、行の描画をこの定数と手作業で同期させておく必要がある。
 * 【補足】幅 = 最長ラベル + 左右パディング 2 + 左右枠線 2、高さ = 項目数 + 上下枠線 2。
 */
export function contextMenuSize(items: ContextMenuItem[]): {
  width: number;
  height: number;
} {
  const longest = items.reduce(
    (max, item) => Math.max(max, item.label.length),
    0,
  );
  return { width: longest + 4, height: items.length + 2 };
}

/**
 * Clamp a desired top-left so the menu fits inside the terminal, flipping up
 * / left near the bottom / right edges. Grid coordinates.
 *
 * 日本語
 * メニューが端末内に収まるよう、希望する左上座標をクランプする。下端/右端の近くでは上/左へ反転（flip）させる。
 * 座標はグリッド座標。
 * 【注意: 実装との差異】実装は「はみ出す分だけ上/左にずらす」クランプで、メニューを反転して上側・左側に開くわけではない。
 */
export function clampMenuPosition(
  desired: { x: number; y: number },
  size: { width: number; height: number },
  terminalColumns: number,
  terminalRows: number,
): { x: number; y: number } {
  return {
    x: Math.max(0, Math.min(desired.x, terminalColumns - size.width)),
    y: Math.max(0, Math.min(desired.y, terminalRows - size.height)),
  };
}
