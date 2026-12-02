/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 縦に並んだ行リストに対するマウス操作（ホバーで強調、
// 左クリックで選択）を担う、描画を持たない（headless な）コンポーネント RowMouseController。
// 主な利用元: shared/BaseSelectionList.tsx（選択メニュー）と SuggestionsDisplay.tsx（補完候補）。
// マウス座標 → リスト上のインデックスへの変換は utils/mouse-hit.ts の findElementAtMouseEvent に委譲する。
import { type MutableRefObject, useCallback } from 'react';
import { type DOMElement } from 'ink';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { useMouseEvents } from '../../hooks/useMouseEvents.js';
import { useContextMenu } from '../../context-menu/ContextMenuContext.js';
import { type MouseEvent } from '../../utils/mouse.js';
import { findElementAtMouseEvent } from '../../utils/mouse-hit.js';

export interface RowMouseControllerProps {
  /** Outer list container node — bounds interactions horizontally. （リスト外側のコンテナノード。横方向の操作範囲を限定する） */
  containerRef: MutableRefObject<DOMElement | null>;
  /** Visible item nodes, indexed by visible position (0..visibleCount-1). （表示中アイテムのノード。表示位置 0..visibleCount-1 で添字付け） */
  itemRefs: MutableRefObject<Array<DOMElement | null>>;
  /** Index of the first visible item within the full list. （全リスト中で最初に表示されているアイテムのインデックス） */
  scrollOffset: number;
  /** Optional: indices that are non-interactive (skipped for hover/select). （任意: 操作不可のインデックス。ホバー・選択の対象外） */
  isDisabled?: (index: number) => boolean;
  /** Highlight the row under the pointer (hover). （ポインター下の行を強調する＝ホバー） */
  onHoverIndex: (index: number) => void;
  /** Select the row under the pointer (click). （ポインター下の行を選択する＝クリック） */
  onSelectIndex: (index: number) => void;
}

/**
 * Headless mouse layer for a vertical list of rows — shared by select menus
 * (BaseSelectionList) and completion suggestions (SuggestionsDisplay). Rendered
 * only while mouse input is enabled, so the providers it depends on
 * (KeypressProvider, via useMouseEvents) are only required when the feature is
 * on.
 *
 * Subscribes at the `'any'` tracking level so bare pointer motion (hover, no
 * button held) is reported. `move` highlights the row under the pointer;
 * `left-press` selects it. Disabled rows and interactions outside the list's
 * columns are ignored.
 *
 * Coordinates assume alternate-screen mode. When the frame fits within the
 * terminal (`frameHeight <= terminalHeight`) the anchor is 0 and the layout row
 * is just `event.row - 1`. When the frame overflows, Ink bottom-pins it and the
 * top rows scroll off-screen; the frame anchor (`terminalHeight - frameHeight`,
 * negative) corrects terminal rows back into layout space. This is why the code
 * below routes through `frameAnchor`/`terminalRowToLayoutRow` rather than a bare
 * `event.row - 1`. VirtualizedList.hitTestScrollbar does not apply this
 * correction (it operates only on the scrollbar track, which is always in the
 * visible region); list-item hit-testing needs it. The owning component only
 * mounts this layer in alternate-screen mode; inline mode, where the live region
 * floats, is intentionally unsupported here.
 *
 * 日本語
 * 縦方向の行リスト用の、描画を持たないマウス層。選択メニュー（BaseSelectionList）と
 * 補完候補（SuggestionsDisplay）で共有される。マウス入力が有効なときだけ描画されるので、
 * これが依存するプロバイダー（useMouseEvents 経由の KeypressProvider）は機能が有効な
 * 場合にのみ必要になる。
 *
 * ボタンを押していない単なるポインター移動（ホバー）も報告されるよう、`'any'` の
 * トラッキングレベルで購読する。`move` でポインター下の行を強調し、`left-press` で選択する。
 * 無効な行や、リストの列範囲外での操作は無視する。
 *
 * 座標は代替画面（alternate screen）モードを前提とする。フレームが端末内に収まる
 * （`frameHeight <= terminalHeight`）ならアンカーは 0 で、レイアウト上の行は単に
 * `event.row - 1`。フレームがはみ出すと Ink はそれを下端に固定し、上の行が画面外へ
 * スクロールして消える。このときフレームアンカー（`terminalHeight - frameHeight`、負の値）で
 * 端末上の行をレイアウト空間の行に補正する。下のコードが素の `event.row - 1` ではなく
 * `frameAnchor`/`terminalRowToLayoutRow` を経由するのはこのため。
 * VirtualizedList.hitTestScrollbar はこの補正をしない（常に可視領域にあるスクロールバーの
 * トラックだけを扱うため）が、リストアイテムの当たり判定には必要。所有コンポーネントは
 * 代替画面モードでのみこの層をマウントする。ライブ領域が浮動するインラインモードは、
 * ここでは意図的にサポートしていない。
 *
 * 【補足】戻り値の型が null なのは、画面には何も描かずフック（useMouseEvents）を
 * 登録するためだけのコンポーネントだから。条件付きでフックを使いたいときに、
 * コンポーネントごと条件付きマウントする React の定石。
 */
export function RowMouseController({
  containerRef,
  itemRefs,
  scrollOffset,
  isDisabled,
  onHoverIndex,
  onSelectIndex,
}: RowMouseControllerProps): null {
  const { rows: terminalHeight } = useTerminalSize();
  // Quiet while the context menu owns the pointer so a click on the menu
  // overlay can't also select a list row underneath it.
  // （コンテキストメニューがポインターを占有している間は静かにする。メニューの
  // オーバーレイ上でのクリックが、その下のリスト行まで選択してしまわないようにするため。）
  const { menu: contextMenu } = useContextMenu();

  // 【補足】マウスイベント → 全リスト上のインデックス（該当なしなら null）に変換する。
  // useCallback で関数参照をメモ化し、依存値が変わらない限り同じ関数を再利用する。
  const resolveIndex = useCallback(
    (event: MouseEvent): number | null =>
      findElementAtMouseEvent(
        containerRef.current,
        itemRefs.current,
        event,
        terminalHeight,
        'row',
        scrollOffset,
      ),
    [containerRef, itemRefs, scrollOffset, terminalHeight],
  );

  const handleMouse = useCallback(
    (event: MouseEvent) => {
      if (event.name !== 'move' && event.name !== 'left-press') return;

      const index = resolveIndex(event);
      // 【補足】`isDisabled?.(index)` はオプショナルチェーン呼び出し。isDisabled が未指定
      // （undefined）なら呼ばずに undefined を返す。
      if (index === null || isDisabled?.(index)) return;

      if (event.name === 'move') {
        onHoverIndex(index);
      } else {
        onSelectIndex(index);
      }
    },
    [resolveIndex, isDisabled, onHoverIndex, onSelectIndex],
  );

  useMouseEvents(handleMouse, {
    isActive: contextMenu === null,
    tracking: 'any',
  });

  return null;
}
