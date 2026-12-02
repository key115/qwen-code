/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: VP（Virtual Viewport）モードが有効かどうかを共有する Context。
// VP モード（設定 ui.useTerminalBuffer、表示名 "Virtualized History"）では、会話履歴を端末の
// スクロールバックではなくアプリ内のスクロール可能なビューポートに描画する（Shift+↑/↓ やマウスホイールで
// スクロールし、クリックでの選択や展開などのマウス操作も可能になる）。
// - 提供側: ui/AppContainer.tsx が起動時に決定した useTerminalBuffer を
//   <VirtualViewportContext.Provider> で配る。
// - 利用側: InputPrompt.tsx、HistoryItemDisplay.tsx、shared/BaseSelectionList.tsx、hooks/useMouseEvents.ts。

import { createContext, useContext } from 'react';

export const VirtualViewportContext = createContext<boolean | undefined>(
  undefined,
);

// 【補足】優先順位: Context の値 → 引数 fallback（呼び出し側は通常 settings の ui.useTerminalBuffer を渡す）
// → false。`??` は null/undefined のときだけ右辺を使う演算子（false は素通りする点が `||` と異なる）。
// Provider が無いテスト環境などでも設定値から判定できるようにするためのフォールバック。
export function useVirtualViewport(fallback?: boolean): boolean {
  return useContext(VirtualViewportContext) ?? fallback ?? false;
}
