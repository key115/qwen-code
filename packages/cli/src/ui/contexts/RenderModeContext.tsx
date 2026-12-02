/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Markdown 表示モード（整形表示 'render' か生テキスト 'raw' か）を
// UI ツリー全体で共有する Context。
// - 値の保持と切り替えは ui/AppContainer.tsx（settings.merged.ui.renderMode を初期値に useState で持ち、
//   キー操作 handleRenderModeToggleKey() で切り替え）が行い、<RenderModeProvider value=...> で配る。
// - 読み取り側は ui/utils/MarkdownDisplay.tsx（表や Mermaid 図などの視覚的ブロックを描画するか判定）。

import React from 'react';

// 【補足】文字列リテラルのユニオン型。Java の enum に相当するが、実体はただの文字列。
export type RenderMode = 'render' | 'raw';

interface RenderModeContextValue {
  renderMode: RenderMode;
  setRenderMode: React.Dispatch<React.SetStateAction<RenderMode>>;
}

// 【補足】既定値（Provider の外で使われた場合）は 'render' 固定で、setRenderMode は何もしない。
// テストや単体描画で Provider を用意しなくても MarkdownDisplay が動くようにするため【推測】。
const RenderModeContext = React.createContext<RenderModeContextValue>({
  renderMode: 'render',
  setRenderMode: () => undefined,
});

export const RenderModeProvider = RenderModeContext.Provider;

export function useRenderMode(): RenderModeContextValue {
  return React.useContext(RenderModeContext);
}
