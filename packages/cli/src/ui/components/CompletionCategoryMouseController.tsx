/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { type MutableRefObject, useCallback } from 'react';
import { type DOMElement } from 'ink';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { useMouseEvents } from '../hooks/useMouseEvents.js';
import { type MouseEvent } from '../utils/mouse.js';
import { findElementAtMouseEvent } from '../utils/mouse-hit.js';
import { type SuggestionCategory } from '../utils/suggestions.js';

// 【補足】このファイルの役割: 入力補完候補（スラッシュコマンド等の候補一覧）の上部にある
// カテゴリタブ（"all" や各カテゴリ）をマウスでクリックして切り替えるための、描画を持たない
// （null を返す）コンポーネント。マウスイベントを購読し、クリック位置にあるタブを特定して通知する。
// 主な呼び出し元: components/SuggestionsDisplay.tsx。

// 【補足】ユニオン型（union type）: SuggestionCategory のいずれか、または文字列リテラル 'all'。
type CompletionCategory = SuggestionCategory | 'all';

interface CompletionCategoryMouseControllerProps {
  containerRef: MutableRefObject<DOMElement | null>;
  categoryRefs: MutableRefObject<Array<DOMElement | null>>;
  categories: readonly CompletionCategory[];
  onSelectCategory: (category: CompletionCategory) => void;
}

/**
 * Headless click layer for the completion category tabs.
 *
 * Coordinates assume the alternate-screen virtual viewport used by the owning
 * suggestion UI. Ink bottom-pins an overflowing frame, so terminal rows must
 * pass through `layoutRowForEvent` before they are compared with layout-space
 * tab rectangles. Inline mode is intentionally unsupported; mount this only
 * behind the owning surface's `mouseEnabled` gate.
 *
 * 日本語
 * 補完カテゴリタブ用の、見た目を持たない（headless）クリック処理レイヤー。
 *
 * 座標は、これを所有する候補 UI が使う代替画面（alternate screen）上の仮想ビューポートを前提とする。
 * Ink ははみ出したフレームを画面下端に寄せて描画するため、端末上の行番号は
 * `layoutRowForEvent` を通してから、レイアウト座標系のタブ矩形と比較しなければならない。
 * インライン（非代替画面）モードは意図的に非対応。所有側の `mouseEnabled` 判定の内側でのみマウントすること。
 * 【補足】containerRef/categoryRefs は描画済み Ink 要素への参照（React の ref）。
 * findElementAtMouseEvent（../utils/mouse-hit.ts）がこれらの矩形とクリック座標を突き合わせて
 * タブのインデックスを返す。左ボタン押下（'left-press'）以外は無視する。
 */
export function CompletionCategoryMouseController({
  containerRef,
  categoryRefs,
  categories,
  onSelectCategory,
}: CompletionCategoryMouseControllerProps): null {
  const { rows: terminalHeight } = useTerminalSize();

  const handleMouse = useCallback(
    (event: MouseEvent) => {
      if (event.name !== 'left-press') return;

      const index = findElementAtMouseEvent(
        containerRef.current,
        categoryRefs.current,
        event,
        terminalHeight,
        'rect',
      );
      if (index !== null && index < categories.length) {
        onSelectCategory(categories[index]);
      }
    },
    [containerRef, categoryRefs, categories, onSelectCategory, terminalHeight],
  );

  // 【補足】tracking: 'button' は端末の SGR マウス追跡を ?1002h（ボタン操作ベース）で有効にする指定。
  // ホバー（移動）まで追う 'any'（?1003h）は不要なので使わない（../hooks/useMouseEvents.ts 参照）。
  useMouseEvents(handleMouse, { isActive: true, tracking: 'button' });

  return null;
}
