/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロンプト入力欄で左クリックした位置にテキストカーソルを
// 移動させる、描画を持たない（headless な）マウス層 TextInputMouseController。
// 主な利用元: components/BaseTextInput.tsx（マウス入力有効時のみマウントされる）。
// クリック座標 → バッファ内オフセットの変換は utils/input-mouse.ts の visualClickToOffset が行う。
import { type MutableRefObject, useCallback } from 'react';
import { type DOMElement } from 'ink';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { useMouseEvents } from '../../hooks/useMouseEvents.js';
import { useContextMenu } from '../../context-menu/ContextMenuContext.js';
import { type MouseEvent } from '../../utils/mouse.js';
import {
  measureElementPosition,
  layoutRowForEvent,
} from '../../utils/measure-element-position.js';
import {
  visualClickToOffset,
  type ClickableBufferState,
} from '../../utils/input-mouse.js';

export interface TextInputMouseControllerProps {
  /** The lines container node (the text area, positioned after the prefix). （行コンテナのノード。プレフィックスの後ろに配置されるテキスト領域） */
  linesRef: MutableRefObject<DOMElement | null>;
  // 【補足】`A & { ... }` は交差型（intersection type）。ClickableBufferState の全メンバーに
  // 追加メンバーを足した型を表す（Java ならインターフェースを extends して増やす感覚）。
  /** Buffer visual state plus the cursor mover. （バッファの表示状態と、カーソル移動関数） */
  buffer: ClickableBufferState & {
    visualScrollRow: number;
    moveToOffset: (offset: number) => void;
  };
  /** Number of visual lines currently rendered (linesToRender.length). （現在描画されている表示行数） */
  visibleLineCount: number;
}

/**
 * Headless mouse layer for the prompt input: a left-click positions the text
 * cursor under the pointer. Rendered only while mouse input is enabled, so its
 * provider dependencies (KeypressProvider, via useMouseEvents) are only
 * required then.
 *
 * Only `left-press` is handled — the input has no hover behavior — so this
 * subscribes at the cheaper `'button'` tracking level (no bare-motion stream).
 *
 * Coordinates are taken relative to the measured lines container, so the input
 * border row and the prefix column are accounted for automatically. Like the
 * other mouse layers this assumes alternate-screen coordinates; the owning
 * component only mounts it in that mode.
 *
 * 日本語
 * プロンプト入力用の描画を持たないマウス層。左クリックでポインター下にテキストカーソルを置く。
 * マウス入力が有効なときだけ描画されるので、依存プロバイダー（useMouseEvents 経由の
 * KeypressProvider）はそのときだけ必要になる。
 *
 * 入力欄にホバー動作は無いので `left-press` だけを扱う。そのため、より軽い `'button'`
 * トラッキングレベル（単なるポインター移動のイベント列を受け取らない）で購読する。
 *
 * 座標は計測した行コンテナからの相対値として扱うので、入力欄の枠線の行やプレフィックスの列は
 * 自動的に考慮される。他のマウス層と同様に代替画面の座標を前提としており、
 * 所有コンポーネントはそのモードでのみこれをマウントする。
 */
export function TextInputMouseController({
  linesRef,
  buffer,
  visibleLineCount,
}: TextInputMouseControllerProps): null {
  const { rows: terminalHeight } = useTerminalSize();
  // Quiet while the context menu owns the pointer so a click on the menu
  // overlay can't also move the composer cursor underneath it.
  // （コンテキストメニューがポインターを占有している間は静かにする。メニューの
  // オーバーレイ上でのクリックが、その下の入力欄のカーソルまで動かしてしまわないようにするため。）
  const { menu: contextMenu } = useContextMenu();

  const handleMouse = useCallback(
    (event: MouseEvent) => {
      if (event.name !== 'left-press') return;

      const lines = linesRef.current;
      if (!lines) return;

      const rect = measureElementPosition(lines);
      if (rect.height <= 0) return;

      // 【補足】クリック位置を入力欄内の座標に変換する手順:
      //   1. layoutRowForEvent で端末上の行をレイアウト上の行に直し、行コンテナの y を引く
      //   2. 表示範囲外（負 or visibleLineCount 以上）なら無視
      //   3. 列は 1 始まりの event.col を 0 始まりに直し、コンテナの x を引く
      //   4. スクロール量（visualScrollRow）を足してバッファ全体での表示行に変換
      //   5. visualClickToOffset で文字オフセットを求め、カーソルを移動
      const clickVisualRow =
        layoutRowForEvent(lines, event.row, terminalHeight) - rect.y;
      if (clickVisualRow < 0 || clickVisualRow >= visibleLineCount) return;

      const clickVisualCol = Math.max(0, event.col - 1 - rect.x);
      const absoluteVisualRow = buffer.visualScrollRow + clickVisualRow;
      const offset = visualClickToOffset(
        buffer,
        absoluteVisualRow,
        clickVisualCol,
      );
      if (offset !== null) buffer.moveToOffset(offset);
    },
    [linesRef, buffer, visibleLineCount, terminalHeight],
  );

  useMouseEvents(handleMouse, {
    isActive: contextMenu === null,
    tracking: 'button',
  });

  return null;
}
