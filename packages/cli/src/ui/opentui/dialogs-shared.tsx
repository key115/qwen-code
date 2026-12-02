/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared OpenTUI dialog primitives (PR1 slice 3): the dialog frame, tab bar,
 * footer hint, and the DialogSelect list. DialogSelect reproduces the ink
 * `shared/BaseSelectionList.tsx` row layout (radio `›` indicator, padded row
 * numbers, ▲/▼ scroll arrows) and pairs with `useDialogSelect`, which
 * reproduces the `ui/hooks/useSelectionList.ts` keyboard behavior (↑/↓/j/k
 * wrap-around navigation, Enter to select, numeric quick-select) by routing
 * keys through the ORIGINAL keybinding table via key-map.ts. Mouse support is
 * native to OpenTUI: hover highlights, left-click selects, wheel scrolls.
 *
 * 日本語
 * OpenTUI 版ダイアログで共有する基本部品（PR1 スライス 3）: ダイアログ枠、タブバー、
 * フッターのヒント行、そして DialogSelect リスト。DialogSelect は ink 版
 * `shared/BaseSelectionList.tsx` の行レイアウト（ラジオ風の `›` インジケーター、
 * 桁をそろえた行番号、▲/▼ スクロール矢印）を再現し、`useDialogSelect` と組み合わせて使う。
 * `useDialogSelect` は `ui/hooks/useSelectionList.ts` のキーボード挙動（↑/↓/j/k の
 * 折り返しナビゲーション、Enter で選択、数字キーでのクイック選択）を、key-map.ts 経由で
 * 「元の（ink 版の）」キーバインド表にキーを通すことで再現する。マウス対応は OpenTUI に
 * 組み込みの機能で、ホバーでハイライト、左クリックで選択、ホイールでスクロールする。
 */

// 【補足】このファイルの役割: OpenTUI（ターミナル UI ライブラリ。React でターミナル描画を行う）版の
// ダイアログ群が共通で使う UI 部品とフックをまとめたもの。
//  - DialogFrame / FooterHint / DialogTabBar: 見た目（枠・ヒント・タブ）
//  - useDialogSelect + DialogSelect: キーボード/マウス対応の選択リスト（状態フック + 描画部品の分離）
//  - useFocusedKeyboard / useDialogFrameKeys: キー入力の購読
// 利用元: dialogs-theme.tsx / dialogs-settings.tsx / dialogs-permissions.tsx / dialogs-modes.tsx /
// dialogs-extensions.tsx / dialogs-mcp.tsx など packages/cli/src/ui/opentui 配下のほぼ全ダイアログ。
// 純粋な計算（スクロール窓・数字選択）は dialogs-core.ts に切り出され、ここでは React の状態管理を担う。
// 先頭の `@jsxImportSource @opentui/react` は JSX を OpenTUI 用の要素（<box>/<text>）に変換させる指定。

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { MouseButton, type KeyEvent } from '@opentui/core';
import {
  useAppContext,
  useKeyboard,
  useTerminalDimensions,
} from '@opentui/react';
import { C } from './theme.js';
import { useBatchSafeCursor } from './batch-cursor.js';
import { keyMatchers, Command } from '../keyMatchers.js';
import { toOriginalKey } from './key-map.js';
import { getCachedStringWidth, truncateToWidth } from '../utils/textUtils.js';
import {
  type scrollDialogLayout,
  applyNumberSelectKey,
  computeInitialActiveIndex,
  findNextEnabledIndex,
  followScrollOffset,
  getSelectionScrollOffset,
  selectionWindow,
  NUMBER_SELECT_TIMEOUT_MS,
  type DialogListItem,
} from './dialogs-core.js';

// 【補足】dialogs-core.ts の型を再エクスポートし、利用側がこのファイルだけ import すれば済むようにしている。
export { type DialogListItem };

// 【補足】選択リストで一度に表示する行数の既定値（ink 版 BaseSelectionList と同じ 10 行）。
export const DEFAULT_MAX_ITEMS_TO_SHOW = 10;

/**
 * Dialog-level Tab/Esc bindings shared by the slice 3 dialog family
 * (ThemeDialog, SettingsDialog, and extensions all cycle views with Tab and
 * dismiss with Esc; the list rows own ↑/↓/Enter/digits).
 *
 * 日本語
 * スライス 3 のダイアログ群で共有する、ダイアログ単位の Tab/Esc キー割り当て
 * （ThemeDialog・SettingsDialog・extensions はいずれも Tab でビューを切り替え、Esc で閉じる。
 * ↑/↓/Enter/数字キーはリスト行の側が担当する）。
 * 【補足】`handlers.onTab?.(...)` のオプショナルチェーン呼び出しは、ハンドラーが未指定なら何もしない。
 * toOriginalKey() で OpenTUI のキーイベントを ink 版のキー形式に変換してから判定している。
 */
export function useDialogFrameKeys(handlers: {
  onTab?: (shift: boolean) => void;
  onEscape?: () => void;
}): void {
  useKeyboard((key) => {
    const original = toOriginalKey(key);
    if (original.name === 'tab') handlers.onTab?.(original.shift);
    if (original.name === 'escape') handlers.onEscape?.();
  });
}

/**
 * Width ink gives every popup: the terminal minus the two-column margins the
 * dialog wrapper adds, capped at 100 so wide terminals keep a readable measure
 * instead of stretching bordered boxes edge to edge. The cap is what makes the
 * border stop at column 97 rather than the last column.
 *
 * 日本語
 * ink がすべてのポップアップに与える幅: ターミナル幅からダイアログのラッパーが付ける
 * 左右 2 桁ずつの余白を引き、上限を 100 にしたもの。上限があることで、幅の広い
 * ターミナルでも枠付きボックスが端から端まで伸びず読みやすい幅に保たれる。この上限のおかげで
 * 枠線は最終桁ではなく 97 桁目で止まる。
 */
export function dialogAreaWidth(terminalWidth: number): number {
  return Math.min(terminalWidth - 4, 100);
}

/**
 * Columns available inside a `DialogFrame` at the given terminal width: the
 * popup area minus one column of border and one of padding on each side. A
 * full-width rule has to be spelled out to this many characters because
 * OpenTUI has no single-sided border to draw one with.
 *
 * 日本語
 * 指定したターミナル幅のときに `DialogFrame` の内側で使える桁数: ポップアップ領域から、
 * 左右それぞれ枠線 1 桁とパディング 1 桁を引いたもの。OpenTUI には片側だけの枠線を
 * 描く機能がないため、幅いっぱいの区切り線を引くにはこの桁数ぶんの文字を実際に並べる必要がある。
 */
export function dialogContentWidth(terminalWidth: number): number {
  return Math.max(0, dialogAreaWidth(terminalWidth) - 4);
}

/**
 * Dialog frame matching the ink dialogs' chrome: `borderStyle="round"` +
 * padding 1 (OpenTUI spells the rounded border style "rounded").
 *
 * 日本語
 * ink 版ダイアログの外枠と同じ見た目のダイアログ枠: `borderStyle="round"` + パディング 1
 * （OpenTUI では角丸の枠線スタイルを "rounded" と綴る）。
 * 【補足】bodyLayout は dialogs-core.ts の scrollDialogLayout() の戻り値。高さが足りない領域では
 * compact（上下パディングなし）や border なしに切り替えて行数を節約する。`key` をレイアウトごとに
 * 変えているのは、枠の有無が切り替わったときに要素を作り直させるため【推測】。
 * `ReturnType<typeof f>` は「関数 f の戻り値型」を取り出す TypeScript の型演算子。
 */
export function DialogFrame(props: {
  children?: ReactNode;
  borderColor?: string;
  /**
   * Stretch to the whole popup region, as the ink dialogs that take an
   * explicit `clampDialogHeight(availableTerminalHeight)` do. Only those may
   * set it: ink leaves every other dialog content-height at the top of the
   * region, with the unused rows blank below it.
   *
   * 日本語
   * ポップアップ領域全体に引き伸ばす。ink 版で `clampDialogHeight(availableTerminalHeight)` を
   * 明示的に受け取るダイアログと同じ挙動。それらのダイアログだけが指定してよい: ink は
   * それ以外のダイアログを領域の上端に内容の高さのまま置き、余った行は下に空白として残す。
   */
  fill?: boolean;
  bodyLayout?: ReturnType<typeof scrollDialogLayout>;
}) {
  return (
    <box
      key={
        props.bodyLayout?.compact
          ? `compact-${props.bodyLayout.border}`
          : 'normal'
      }
      flexDirection="column"
      borderStyle="rounded"
      border={props.bodyLayout?.border === false ? [] : true}
      borderColor={props.borderColor ?? C.borderDefault}
      paddingLeft={1}
      paddingRight={1}
      paddingTop={props.bodyLayout?.compact ? 0 : 1}
      paddingBottom={props.bodyLayout?.compact ? 0 : 1}
      flexGrow={props.fill ? 1 : 0}
      // Region-mounted, like the sibling frames: a shrinkable frame lets a
      // short region squeeze the body's unsized text rows to zero and paint
      // them over each other mid-list, while the keys keep committing the
      // rows that stopped painting (measured on /mcp's tool list). Natural
      // height keeps the rows contiguous for the region's clip to cut at the
      // tail, the way ink clips /stats; the list-carrying bodies window
      // themselves from the region budget instead of relying on the clip.
      //
      // 日本語
      // 兄弟の枠と同様に領域（region）にマウントされる: 縮むことができる枠だと、高さの短い領域が
      // 本体の高さ未指定のテキスト行を 0 行まで押しつぶし、リストの途中で行同士が重なって描画される。
      // しかもキー操作は描画されなくなった行を確定し続けてしまう（/mcp のツール一覧で計測）。
      // 自然な高さのままにしておけば行が連続し、ink が /stats を切り詰めるのと同じように
      // 領域のクリップが末尾で切り落とせる。リストを持つ本体はクリップに頼らず、
      // 領域の行数予算から自分で表示窓（window）を決める。
      flexShrink={0}
    >
      {props.children}
    </box>
  );
}

/** Footer hint line — dim, one row of margin above. （フッターのヒント行。薄い色で、上に 1 行の余白を空ける） */
export function FooterHint(props: { text: string }) {
  return (
    <box marginTop={1}>
      <text fg={C.dim}>{props.text}</text>
    </box>
  );
}

export interface DialogTab {
  id: string;
  label: string;
}

/**
 * Tab bar parity (SettingsDialog ConfigTabBar / PermissionsDialog TabBar /
 * extensions TabBar): the active tab is a label on the accent background,
 * inactive tabs are dim, followed by a cycling hint.
 *
 * 日本語
 * タブバーの再現（SettingsDialog の ConfigTabBar / PermissionsDialog の TabBar /
 * extensions の TabBar と同等）: アクティブなタブはアクセント色の背景にラベルを表示し、
 * 非アクティブなタブは薄い色で表示し、その後ろに切り替え方のヒントを続ける。
 * 【補足】`id` に 'screen-reader-selected-tab' 等を付けているのは、スクリーンリーダー用の
 * プレーンテキスト出力（a11y-screen-reader.ts 等）が選択状態を判別するため【推測】。
 */
export function DialogTabBar(props: {
  tabs: readonly DialogTab[];
  activeId: string;
  hint?: string;
}) {
  const { width } = useTerminalDimensions();
  // Every caller's chrome budget charges the bar as one row; the hint gets
  // the columns the tabs leave rather than wrapping onto a second.
  // 日本語: どの呼び出し元も「装飾部分（chrome）の行数予算」でタブバーを 1 行として数えているので、
  // ヒントは 2 行目に折り返さず、タブが使い残した桁数に収まるよう切り詰める。
  // 【補足】getCachedStringWidth は全角文字などを考慮した表示幅（桁数）を返す。+2 は marginRight 分。
  const tabsWidth = props.tabs.reduce(
    (total, tab) => total + getCachedStringWidth(` ${tab.label} `) + 2,
    0,
  );
  return (
    <box flexDirection="row">
      {props.tabs.map((tab) => {
        const active = tab.id === props.activeId;
        return (
          <box key={tab.id} marginRight={2}>
            <text
              id={
                active
                  ? 'screen-reader-selected-tab'
                  : 'screen-reader-unselected-tab'
              }
              fg={active ? '#000000' : C.dim}
              bg={active ? C.accent : undefined}
              attributes={active ? 1 : undefined}
            >
              {` ${tab.label} `}
            </text>
          </box>
        );
      })}
      {props.hint ? (
        <text fg={C.dim}>
          {' '}
          {truncateToWidth(
            props.hint,
            Math.max(0, dialogAreaWidth(width) - tabsWidth - 1),
          )}
        </text>
      ) : null}
    </box>
  );
}

// 【補足】useDialogSelect() の引数。`TItem extends DialogListItem<unknown>` は Java の
// `<T extends DialogListItem<?>>` に相当する境界付き型パラメータ。`TItem['value']` は
// インデックスアクセス型で、「TItem の value プロパティの型」を表す。
export interface UseDialogSelectOptions<TItem extends DialogListItem<unknown>> {
  items: readonly TItem[];
  initialIndex?: number;
  /**
   * Re-apply initialIndex whenever this key changes. Dialogs that keep one
   * mounted hook for several views use it to re-sync the cursor on view
   * entry, matching ink's remounted selection components.
   *
   * 日本語
   * このキーが変わるたびに initialIndex を適用し直す。1 つのフックをマウントしたまま
   * 複数のビューを切り替えるダイアログは、これを使ってビューに入るたびにカーソルを同期し直す。
   * ink 版で選択コンポーネントが再マウントされるのと同じ結果になる。
   */
  resyncKey?: string | number;
  /** Only react to keys while true (multiple lists share one keyboard). （true の間だけキーに反応する。複数のリストが 1 つのキーボードを共有するため） */
  focused?: boolean;
  /** Numeric quick-select (the numbered rows' "type the row number"). （数字キーによるクイック選択。番号付きの行で「行番号を入力する」機能） */
  numbers?: boolean;
  /** Rows kept visible at once; drives the scroll window. （同時に表示する行数。スクロール窓の大きさを決める） */
  maxItemsToShow?: number;
  onSelect?: (value: TItem['value']) => void;
  onHighlight?: (value: TItem['value'], index: number) => void;
}

// 【補足】useDialogSelect() の戻り値。activeIndex（描画用の state）と activeIndexRef（即時に読める ref）を
// 両方返すのは、キーの連打（burst）中は再描画を待たずに最新位置を読む必要があるため（batch-cursor.ts 参照）。
export interface UseDialogSelectResult<TItem extends DialogListItem<unknown>> {
  activeIndex: number;
  /** The highlight as the current key/wheel burst sees it. （現在のキー/ホイールの連続入力から見たハイライト位置） */
  activeIndexRef: Readonly<{ current: number }>;
  scrollOffset: number;
  setScrollOffset: (offset: number) => void;
  setActiveIndex: (index: number) => void;
  /** Click-to-choose: highlight + select the row (disabled rows ignored). （クリックで選ぶ: 行をハイライトして選択する。無効行は無視） */
  selectIndex: (index: number) => void;
  highlightIndex: (index: number) => void;
  items: readonly TItem[];
}

// 【補足】focused が true の間だけ OpenTUI のキーハンドラーに 'keypress' リスナーを登録するフック。
// 標準の useKeyboard と違い、フォーカスが外れると購読自体を解除する（複数リストの同時反応を防ぐ）。
// handler は毎回の描画で変わるので ref に最新値を入れておき、リスナーは登録し直さずに ref 経由で呼ぶ
// （useEffect の依存配列から handler を外し、毎描画での購読解除・再登録を避ける React の定番パターン）。
export function useFocusedKeyboard(
  focused: boolean,
  handler: (key: KeyEvent) => void,
): void {
  const { keyHandler } = useAppContext();
  const currentHandler = useRef(handler);
  useLayoutEffect(() => {
    currentHandler.current = handler;
  });
  useEffect(() => {
    if (!focused) return;
    const listener = (key: KeyEvent) => currentHandler.current(key);
    keyHandler?.on('keypress', listener);
    return () => {
      keyHandler?.off('keypress', listener);
    };
  }, [keyHandler, focused]);
}

/**
 * Keyboard + selection + scroll-window state for DialogSelect. Mirrors
 * useSelectionList: SELECTION_UP/SELECTION_DOWN wrap around and skip
 * disabled rows, Enter selects the highlighted row, digits quick-select by
 * row number with a NUMBER_SELECT_TIMEOUT_MS flush. The scroll window
 * follows the highlight with BaseSelectionList's rules.
 *
 * 日本語
 * DialogSelect 用の「キーボード + 選択 + スクロール窓」の状態を管理するフック。
 * useSelectionList と同じ挙動: SELECTION_UP/SELECTION_DOWN は端で折り返し、無効行を飛ばす。
 * Enter はハイライト中の行を選択し、数字キーは行番号でクイック選択する
 * （NUMBER_SELECT_TIMEOUT_MS 経過で確定）。スクロール窓は BaseSelectionList と同じ規則で
 * ハイライトに追従する。
 * 【補足】呼び出し側はこのフックの戻り値を DialogSelect コンポーネントにそのまま渡して描画する
 * （例: dialogs-theme.tsx、dialogs-modes.tsx）。状態（フック）と描画（コンポーネント）を分けることで、
 * 1 つのダイアログが複数リストを持ち、focused でキー入力の受け手を切り替えられる。
 */
export function useDialogSelect<TItem extends DialogListItem<unknown>>(
  options: UseDialogSelectOptions<TItem>,
): UseDialogSelectResult<TItem> {
  const {
    items,
    initialIndex = 0,
    resyncKey,
    focused = true,
    numbers = true,
    maxItemsToShow = DEFAULT_MAX_ITEMS_TO_SHOW,
    onSelect,
    onHighlight,
  } = options;

  // 【補足】useBatchSafeCursor（batch-cursor.ts）は state と ref の両方にカーソル位置を書くフック。
  // 初期値は関数で渡す（遅延初期化）ので、この computeInitialActiveIndex 呼び出しはマウント時にだけ実行される。
  const {
    cursor: activeIndex,
    cursorRef,
    setCursor: moveCursor,
  } = useBatchSafeCursor(() => computeInitialActiveIndex(initialIndex, items));
  const [scrollOffset, setScrollOffset] = useState(() =>
    getSelectionScrollOffset(
      computeInitialActiveIndex(initialIndex, items),
      items.length,
      maxItemsToShow,
    ),
  );

  // 【補足】数字キー入力のバッファ（例: "1" → "12"）と、一定時間後に確定させるタイマー。
  // 再描画を起こす必要がないので state ではなく ref に持つ。
  const numberBuffer = useRef('');
  const numberTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Last items array this hook synced its cursor against (see the items
  // re-sync below). Declared before the resync block because a view swap
  // must count as a sync too.
  // 日本語: このフックが最後にカーソルを同期した items 配列（下の items 再同期を参照）。
  // ビュー切り替えも同期の一種として数える必要があるため、resync ブロックより前で宣言している。
  const itemsRef = useRef(items);

  // Resync during render when the key changes (React's adjust-state-during-
  // render pattern): consumers that swap views over one mounted hook get
  // the fresh initialIndex instead of the mount-time snapshot.
  // 日本語: キーが変わったら描画中に再同期する（React の「描画中に state を調整する」パターン）:
  // 1 つのマウント済みフックでビューを切り替える利用側は、マウント時点のスナップショットではなく
  // 新しい initialIndex を得られる。
  // 【補足】描画中の setState は React が即座にやり直し描画を行うため、useEffect より 1 フレーム早く反映される。
  const [appliedResyncKey, setAppliedResyncKey] = useState(resyncKey);
  if (appliedResyncKey !== resyncKey) {
    setAppliedResyncKey(resyncKey);
    // A view swap resets the selection context; an armed numeric flush
    // from the previous view must not commit a selection in the new one.
    // 日本語: ビュー切り替えは選択の文脈をリセットする。前のビューで予約された数字確定が
    // 新しいビューで選択を確定してはならない。
    if (numberTimer.current) {
      clearTimeout(numberTimer.current);
      numberTimer.current = null;
    }
    numberBuffer.current = '';
    // The swapped-in items are already accounted for by this reset; the
    // key-follow below must not override it with the previous view's key.
    // 日本語: 差し替わった items はこのリセットで処理済み。下のキー追従処理が
    // 前のビューのキーで上書きしてはならない。
    itemsRef.current = items;
    const next = computeInitialActiveIndex(initialIndex, items);
    moveCursor(next);
    setScrollOffset(
      getSelectionScrollOffset(next, items.length, maxItemsToShow),
    );
  }

  // The number-select flush reads the highlight at timeout time via a ref,
  // not inside a setState updater — updaters must stay pure (StrictMode
  // double-invokes them) and React re-renders keep the ref current.
  // 日本語: 数字選択の確定処理は、タイムアウト時点のハイライトを setState の updater 関数内ではなく
  // ref 経由で読む。updater は純粋でなければならず（StrictMode は二重に呼び出す）、
  // 再描画のたびに ref を最新に保てば十分だからである。
  // 【補足】setTimeout のコールバックは登録時の変数を閉じ込める（クロージャ）ため、そのままだと
  // 古い値を読んでしまう。毎描画で latestRef.current を上書きしてこれを回避している。
  const latestRef = useRef({
    items,
    activeIndex,
    focused,
    onSelect,
    scrollOffset,
    maxItemsToShow,
  });
  latestRef.current = {
    items,
    activeIndex,
    focused,
    onSelect,
    scrollOffset,
    maxItemsToShow,
  };

  // Ink parity: useSelectionList re-runs its INITIALIZE reducer on every
  // items change — the cursor follows the active item's key when it
  // survives the change and falls back to the initial index otherwise, so
  // a shrinking list (uninstalling the last extension) never strands the
  // cursor beyond the end where Enter would read items[activeIndex] ===
  // undefined.
  // 日本語: ink との同等性: useSelectionList は items が変わるたびに INITIALIZE リデューサーを
  // 再実行する。アクティブだった項目のキーが変更後も残っていればカーソルはそれに追従し、
  // 残っていなければ初期インデックスに戻る。そのため、リストが縮んでも（最後の拡張機能を
  // アンインストールした場合など）カーソルが末尾より先に取り残され、Enter で
  // items[activeIndex] === undefined を読んでしまうことはない。
  // 【補足】配列の比較は参照比較（Java の == と同じ）。呼び出し側が新しい配列を渡したときだけ実行される。
  if (itemsRef.current !== items) {
    const prevItems = itemsRef.current;
    itemsRef.current = items;
    const prevKey = prevItems[activeIndex]?.key;
    const followed =
      prevKey === undefined
        ? -1
        : items.findIndex((item) => item.key === prevKey);
    if (followed !== activeIndex) {
      const next =
        followed >= 0
          ? followed
          : computeInitialActiveIndex(initialIndex, items);
      moveCursor(next);
      setScrollOffset(
        getSelectionScrollOffset(next, items.length, maxItemsToShow),
      );
    }
  }

  // 【補足】アンマウント時に数字確定タイマーを解除するクリーンアップ（依存配列 [] なので 1 回だけ登録）。
  useEffect(
    () => () => {
      if (numberTimer.current) clearTimeout(numberTimer.current);
    },
    [],
  );

  // BaseSelectionList scroll-follow: the window only moves when the
  // highlight would leave it. A zero-row window has no anchor to follow to —
  // the rule would ping-pong between the highlight and the list end — so the
  // offset is left alone until the budget paints rows again.
  // 日本語: BaseSelectionList のスクロール追従: 窓が動くのはハイライトが窓の外に出そうなときだけ。
  // 0 行の窓には追従先の基準がない（規則がハイライト位置とリスト末尾の間を行ったり来たりする）ので、
  // 行数予算が再び行を描画できるようになるまでオフセットはそのままにする。
  useEffect(() => {
    if (maxItemsToShow < 1) return;
    const next = followScrollOffset(
      activeIndex,
      scrollOffset,
      items.length,
      maxItemsToShow,
    );
    if (next !== scrollOffset) setScrollOffset(next);
  }, [activeIndex, scrollOffset, items.length, maxItemsToShow]);

  const clearNumberBuffer = () => {
    if (numberTimer.current) {
      clearTimeout(numberTimer.current);
      numberTimer.current = null;
    }
    numberBuffer.current = '';
  };

  // 【補足】キーボードの ↑/↓ から呼ばれるハイライト移動。範囲外・同じ位置・無効行なら何もしない。
  const highlightIndex = (index: number) => {
    if (index < 0 || index >= items.length || index === cursorRef.current) {
      return;
    }
    if (items[index]?.disabled) return;
    moveCursor(index);
    const item = items[index];
    if (item) onHighlight?.(item.value, index);
  };

  // ink's SET_ACTIVE_INDEX permits landing on any in-range index — callers
  // like wheel/hover navigation step one row per gesture, and rejecting
  // disabled targets would leave them permanently stuck on a disabled row.
  // 日本語: ink の SET_ACTIVE_INDEX は範囲内であればどのインデックスにも移動できる。ホイールや
  // ホバーによる移動のような呼び出し元は 1 操作ごとに 1 行ずつ進むので、無効な移動先を拒否すると
  // 無効行の手前で永久に動けなくなってしまう。
  const setActiveIndex = (index: number) => {
    if (index < 0 || index >= items.length || index === cursorRef.current) {
      return;
    }
    // Moving the highlight by any means (wheel, hover) invalidates a
    // pending numeric flush: the flush must commit the typed row, not
    // wherever the pointer happened to land.
    // 日本語: どんな手段（ホイール、ホバー）でもハイライトを動かしたら、保留中の数字確定は無効になる。
    // 確定すべきは入力された行であり、ポインターがたまたま止まった位置ではない。
    clearNumberBuffer();
    moveCursor(index);
    const item = items[index];
    if (item) onHighlight?.(item.value, index);
  };

  const selectIndex = (index: number) => {
    const item = items[index];
    if (!item || item.disabled) return;
    // A click selects this row now; an armed numeric flush would fire a
    // second onSelect later.
    // 日本語: クリックは今この行を選択する。予約済みの数字確定が残っていると、後で 2 回目の
    // onSelect が発火してしまう。
    clearNumberBuffer();
    // ink dispatches SET_ACTIVE_INDEX before SELECT_CURRENT, so highlight
    // consumers (theme preview, scope selection) stay synced on mouse input
    // too, not just keyboard input.
    // 日本語: ink は SELECT_CURRENT の前に SET_ACTIVE_INDEX を発行するので、ハイライトを利用する側
    // （テーマのプレビュー、スコープ選択）はキーボード入力だけでなくマウス入力でも同期が保たれる。
    moveCursor(index);
    onHighlight?.(item.value, index);
    onSelect?.(item.value);
  };

  // 【補足】キー入力の本体。処理の流れ:
  //  1. 数字キー → applyNumberSelectKey でバッファ更新し、即確定 / タイマー予約 / 何もしない を判断
  //  2. それ以外のキー → 数字バッファを破棄
  //  3. ↑/↓（j/k を含む。keyMatchers が元のキーバインド表で判定）→ 無効行を飛ばして移動
  //  4. Enter → 表示中の窓に入っていればハイライト行を選択
  const handleKey = (key: KeyEvent) => {
    if (!focused || items.length === 0) return;
    const original = toOriginalKey(key);

    if (numbers && !original.ctrl && /^[0-9]$/.test(original.sequence)) {
      // The original hook clears the pending flush on every digit first —
      // an invalid digit (leading '0', out-of-range) must disarm it, or the
      // stale timer would later commit the pre-digit highlight.
      // 日本語: 元のフックは数字キーのたびにまず保留中の確定を解除する。無効な数字（先頭の '0'、
      // 範囲外）でもタイマーを解除しないと、古いタイマーが後から数字入力前のハイライトを確定してしまう。
      if (numberTimer.current) {
        clearTimeout(numberTimer.current);
        numberTimer.current = null;
      }
      const result = applyNumberSelectKey(
        { buffer: numberBuffer.current },
        original.sequence,
        items.length,
      );
      numberBuffer.current = result.buffer;
      if (result.activeIndex !== undefined) {
        // A completed number may only address a row the painted window shows:
        // on a short terminal the window is narrower than the list, and
        // moving to (or committing) an unpainted row would persist a choice
        // the user never saw — on a highlight-driven step like the scope one,
        // the highlight move alone already retargets what the next Enter
        // writes. A prefix that could still extend into a painted row keeps
        // its buffer and waits for the completing digit instead: it never
        // moves the highlight and never arms the committing flush, because
        // both commit the highlight.
        // 日本語: 完成した番号が指せるのは、描画中の窓に表示されている行だけ。高さの短い
        // ターミナルでは窓がリストより狭く、描画されていない行へ移動（または確定）すると、
        // ユーザーが一度も見ていない選択が保存されてしまう。スコープ選択のように
        // ハイライト駆動のステップでは、ハイライトの移動だけで次の Enter が書き込む対象が
        // 変わってしまう。まだ描画中の行へ伸びうる途中の数字（プレフィックス）はバッファを保持して
        // 次の数字を待つ。その間ハイライトは動かさず、確定用のタイマーも予約しない。
        // どちらもハイライトを確定させてしまうからである。
        // 【補足】例: 20 行のリストで 11〜20 行目だけ表示中に "1" を押すと、1 行目は窓外だが
        // "1x"（10〜19 行目）に伸びる可能性があるのでバッファを保持して待つ（ハイライトは動かさない）。
        // 続けて "5" で "15" が完成すると 15 行目は窓内なので移動・選択される。逆に 1〜10 行目の表示中に
        // "15" が完成した場合は、15 行目が窓外なので拒否される。
        const painted = selectionWindow(
          scrollOffset,
          items.length,
          maxItemsToShow,
        );
        if (
          result.activeIndex < painted.start ||
          result.activeIndex >= painted.end
        ) {
          if (result.selectNow) {
            numberBuffer.current = '';
          } else {
            // The kept prefix still expires on the same clock a live entry
            // flushes on, except this timer only clears: a prefix refused a
            // minute ago must not complete against the next digit.
            // 日本語: 保持したプレフィックスも、通常の入力が確定されるのと同じ時間で期限切れになる。
            // ただしこのタイマーはバッファを消すだけ。1 分前に拒否されたプレフィックスが、
            // 次に押された数字と組み合わさって完成してはならない。
            numberTimer.current = setTimeout(
              clearNumberBuffer,
              NUMBER_SELECT_TIMEOUT_MS,
            );
          }
          return;
        }
        moveCursor(result.activeIndex);
        const item = items[result.activeIndex];
        if (item) onHighlight?.(item.value, result.activeIndex);
      }
      // 【補足】selectNow: これ以上桁が伸びえない番号なので即確定。pendingSelect: 続けて数字が来る
      // 可能性があるので NUMBER_SELECT_TIMEOUT_MS 待ってから確定する（ink 版の 1 秒バッファと同じ）。
      // `??` は左辺が null/undefined のときだけ右辺を使う演算子（0 は有効値として扱われる）。
      if (result.selectNow) {
        clearNumberBuffer();
        const item = items[result.activeIndex ?? cursorRef.current];
        if (item && !item.disabled) onSelect?.(item.value);
      } else if (result.pendingSelect) {
        numberTimer.current = setTimeout(() => {
          clearNumberBuffer();
          // Flush against the highlight at timeout time, outside any setState
          // updater (updaters are pure and StrictMode re-runs them).
          // 日本語: タイムアウト時点のハイライトに対して確定する。setState の updater の外で行う
          // （updater は純粋であるべきで、StrictMode は再実行する）。
          const latest = latestRef.current;
          if (!latest.focused) return;
          // The digit armed this against the window it was typed into; a
          // resize in between can leave the highlight unpainted, and the
          // flush commits it a second later with nothing on screen to show
          // for it.
          // 日本語: このタイマーは数字が入力された時点の窓を前提に予約された。その間に画面サイズが
          // 変わるとハイライトが描画されなくなっている場合があり、そのまま確定すると 1 秒後に
          // 画面上に何も見えていない行が確定されてしまう。
          const painted = selectionWindow(
            latest.scrollOffset,
            latest.items.length,
            latest.maxItemsToShow,
          );
          if (
            latest.activeIndex < painted.start ||
            latest.activeIndex >= painted.end
          ) {
            return;
          }
          const item = latest.items[latest.activeIndex];
          if (item && !item.disabled) latest.onSelect?.(item.value);
        }, NUMBER_SELECT_TIMEOUT_MS);
      }
      return;
    }

    // Any non-digit key abandons a number in progress, exactly like the
    // original hook clears its buffer on a non-numeric key.
    // 日本語: 数字以外のキーは入力途中の番号を破棄する。元のフックが数字以外のキーで
    // バッファを消すのとまったく同じ。
    clearNumberBuffer();

    // The zero-row budget that refuses Enter has no painted row for the
    // arrows to reach either: a highlight move fires onHighlight, and on a
    // highlight-driven step like the scope one that alone retargets what the
    // next Enter writes.
    // 日本語: 行数予算が 0 行で Enter を拒否する状況では、矢印キーで到達できる描画済みの行もない。
    // ハイライトを動かすと onHighlight が発火し、スコープ選択のようなハイライト駆動のステップでは
    // それだけで次の Enter が書き込む対象が変わってしまう。
    if (maxItemsToShow < 1) return;
    if (keyMatchers[Command.SELECTION_UP](original)) {
      highlightIndex(findNextEnabledIndex(items, cursorRef.current, 'up'));
      return;
    }
    if (keyMatchers[Command.SELECTION_DOWN](original)) {
      highlightIndex(findNextEnabledIndex(items, cursorRef.current, 'down'));
      return;
    }
    if (original.name === 'return') {
      // A held arrow hands its whole burst to the handler the last render
      // registered: the cursor moves by ref while `scrollOffset` stays at the
      // rendered value, so Enter can land on a row the painted window never
      // showed. Re-check membership at commit time, mirroring the digit guard.
      // 日本語: 矢印キーを押しっぱなしにすると、その連続入力はすべて最後の描画で登録された
      // ハンドラーに渡される。カーソルは ref で動くが `scrollOffset` は描画時の値のままなので、
      // Enter が描画窓に一度も表示されていない行に当たることがある。数字キーのガードと同様に、
      // 確定時点で窓に含まれるかを再確認する。
      const painted = selectionWindow(
        scrollOffset,
        items.length,
        maxItemsToShow,
      );
      if (
        cursorRef.current < painted.start ||
        cursorRef.current >= painted.end
      ) {
        return;
      }
      const item = items[cursorRef.current];
      if (item && !item.disabled) onSelect?.(item.value);
    }
  };
  // 【補足】フォーカスを失ったら入力途中の数字を破棄する（依存配列なしなので毎描画後に実行）。
  useLayoutEffect(() => {
    if (!focused) clearNumberBuffer();
  });
  useFocusedKeyboard(focused, handleKey);

  return {
    activeIndex,
    // Handlers of a key or wheel burst read the live index, not the one this
    // render captured.
    // 日本語: キーやホイールの連続入力のハンドラーは、この描画が捕捉した値ではなく最新のインデックスを読む。
    activeIndexRef: cursorRef,
    scrollOffset,
    setScrollOffset,
    setActiveIndex,
    selectIndex,
    highlightIndex,
    items,
  };
}

export interface DialogSelectProps<TItem extends DialogListItem<unknown>> {
  items: readonly TItem[];
  activeIndex: number;
  scrollOffset: number;
  maxItemsToShow?: number;
  showNumbers?: boolean;
  /** Like BaseSelectionList, always render both arrows when enabled. （BaseSelectionList と同様、有効なら両方の矢印を常に描画する） */
  showScrollArrows?: boolean;
  focused?: boolean;
  onHover?: (index: number) => void;
  /** Wheel: move the highlight by one row per notch. （ホイール: 1 ノッチごとにハイライトを 1 行動かす） */
  onWheel?: (direction: 'up' | 'down') => void;
  /** Click-to-choose (highlight + select in one gesture). （クリックで選ぶ: 1 回の操作でハイライトと選択を行う） */
  onSelectIndex?: (index: number) => void;
  renderLabel?: (
    item: TItem,
    context: { isSelected: boolean; titleColor: string },
  ) => ReactNode;
}

/**
 * Presentational selection list. Row anatomy is BaseSelectionList parity:
 * 2-wide `›` indicator, right-aligned `N.` number column, then the label;
 * selected rows use the success color, disabled rows dim.
 *
 * 日本語
 * 表示専用の選択リスト。行の構成は BaseSelectionList と同じ: 2 桁幅の `›` インジケーター、
 * 右寄せの `N.` 番号列、そしてラベル。選択中の行は成功色（緑）、無効行は薄い色で表示する。
 * 【補足】状態は持たず、useDialogSelect() の戻り値（activeIndex / scrollOffset / selectIndex 等）を
 * props で受け取る。renderLabel を渡すと行ラベルの描画を差し替えられる。
 * window_ は selectionWindow() で計算した表示範囲で、items.slice() で見えている行だけ描画する。
 */
export function DialogSelect<TItem extends DialogListItem<unknown>>(
  props: DialogSelectProps<TItem>,
) {
  const {
    items,
    activeIndex,
    scrollOffset,
    maxItemsToShow = DEFAULT_MAX_ITEMS_TO_SHOW,
    showNumbers = true,
    showScrollArrows = false,
    focused = true,
    onHover,
    onWheel,
    onSelectIndex,
    renderLabel,
  } = props;

  const window_ = selectionWindow(scrollOffset, items.length, maxItemsToShow);
  const visible = items.slice(window_.start, window_.end);
  const numberColumnWidth = String(items.length).length;

  return (
    <box
      flexDirection="column"
      onMouseScroll={(e) => {
        const direction = e.scroll?.direction;
        if (direction === 'up' || direction === 'down') onWheel?.(direction);
      }}
    >
      {showScrollArrows && <text fg={window_.showUp ? C.text : C.dim}>▲</text>}
      {visible.map((item, rowIndex) => {
        const itemIndex = window_.start + rowIndex;
        const isSelected = focused && activeIndex === itemIndex;
        const titleColor = isSelected
          ? C.green
          : item.disabled
            ? C.dim
            : C.text;
        const numberColor =
          !showNumbers || (!focused && !item.disabled) ? C.dim : titleColor;
        const numberText = `${String(itemIndex + 1).padStart(numberColumnWidth)}.`;
        return (
          <box
            key={item.key}
            id={`screen-reader-${isSelected ? 'selected' : 'unselected'}-option${item.disabled ? '-disabled' : ''}`}
            flexDirection="row"
            onMouseOver={() => {
              if (!item.disabled) onHover?.(itemIndex);
            }}
            onMouseUp={(e) => {
              if (e.button === MouseButton.LEFT && !item.disabled) {
                onSelectIndex?.(itemIndex);
              }
            }}
          >
            <box width={2} flexShrink={0}>
              <text fg={isSelected ? C.green : C.text}>
                {isSelected ? '›' : ' '}
              </text>
            </box>
            {showNumbers && (
              <box width={numberText.length + 1} flexShrink={0}>
                <text fg={numberColor}>{numberText}</text>
              </box>
            )}
            <box flexGrow={1}>
              {renderLabel ? (
                renderLabel(item, { isSelected, titleColor })
              ) : (
                <text fg={titleColor}>{String(item.value)}</text>
              )}
            </box>
          </box>
        );
      })}
      {showScrollArrows && (
        <text fg={window_.showDown ? C.text : C.dim}>▼</text>
      )}
    </box>
  );
}
