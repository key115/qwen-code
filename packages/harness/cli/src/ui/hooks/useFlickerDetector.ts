/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AFTER_LAYOUT_PRIORITY,
  type DOMElement,
  measureElement,
  useAfterLayout,
} from 'ink';
import { appEvents, AppEvent } from '../../utils/events.js';
import { useUIState } from '../contexts/UIStateContext.js';

/**
 * A hook that detects when the UI flickers (renders taller than the terminal).
 * This is a sign of a rendering bug that should be fixed.
 *
 * @param rootUiRef A ref to the root UI element.
 * @param terminalHeight The height of the terminal.
 */
// UI の表示がちらつく状態（端末の高さを超えた描画）を検知するフック。
// 修正が必要な描画不具合の兆候となる。
// rootUiRef は UI ルート要素への参照、terminalHeight は端末の高さ。
export function useFlickerDetector(
  rootUiRef: React.RefObject<DOMElement | null>,
  terminalHeight: number,
) {
  const { constrainHeight } = useUIState();

  // Runs after the frame's layout rather than after every commit: as a
  // dependency-less effect calling measureElement it would force a Yoga pass
  // per commit, which is exactly what per-frame layout exists to avoid.
  // 毎回のコミット後ではなく、フレームのレイアウト後に実行する。
  // 依存配列を指定しないエフェクトから measureElement を呼べばコミットごとに Yoga のレイアウト計算が必要になるが、フレーム単位のレイアウトはまさにそれを避けるためにある。
  useAfterLayout(() => {
    if (rootUiRef.current) {
      const measurement = measureElement(rootUiRef.current);
      if (measurement.height > terminalHeight) {
        // If we are not constraining the height, we are intentionally
        // overflowing the screen.
        // 高さを制限していない場合に内容が画面の高さを超えるのは意図した動作。
        if (!constrainHeight) {
          return;
        }

        appEvents.emit(AppEvent.Flicker);
      }
    }
  }, AFTER_LAYOUT_PRIORITY.diagnostics);
}
