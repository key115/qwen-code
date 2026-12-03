/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 描画後に UI ルート要素の高さを測り、端末の高さを超えていたら
// AppEvent.Flicker を発行する診断用フック。端末は画面外にはみ出した描画をうまく扱えず、
// スクロールやちらつき（flicker）の原因になるため、その発生を検知する。
// 呼び出し元: packages/harness/cli/src/ui/layouts/DefaultAppLayout.tsx。
// 発行されたイベントは packages/harness/cli/src/ui/components/profiler-state.ts が購読し、フリッカー回数として集計する。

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
  // 【補足】constrainHeight は「UI の高さを端末内に収めるモード」かどうか。false のときは全表示モードで、はみ出しは仕様。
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
    // 【補足】diagnostics は診断用の優先度。通常の描画処理より後回しにして本来の描画を邪魔しないためと思われる【推測】。
  }, AFTER_LAYOUT_PRIORITY.diagnostics);
}
