/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Ink（React ベースのターミナル UI ライブラリ）版 UI 向けに、
// ステータスライン（フッターに表示される、ユーザー定義コマンドやプリセットの出力行）の状態を組み立てるフック。
// 実体のロジックは ./useStatusLine.ts の useStatusLineState() にあり、ここでは Ink 側の
// React Context（Settings / UIState / Config / VimMode）とターミナル幅を集めて渡すだけの薄いラッパー。
// 主な呼び出し元: packages/cli/src/ui/components/Footer.tsx の Footer コンポーネント。
// OpenTUI 版（ui/opentui/opentui-app-shell.tsx）は Context を使わず useStatusLineState() を直接呼ぶため、
// Ink 専用の取得処理をこのファイルに分離していると思われる【推測】。

import { useSettings } from '../contexts/SettingsContext.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { useVimModeState } from '../contexts/VimModeContext.js';
import { useTerminalSize } from './useTerminalSize.js';
import { useStatusLineState } from './useStatusLine.js';

// 【補足】引数:
// - keepAutomaticContextIndicator: Footer.tsx からは isNarrow（狭いターミナルかどうか）が渡される。
//   true のとき自動のコンテキスト使用率表示を残す挙動を useStatusLineState 側で選ぶ。
// - availableWidth: Footer で実測したステータスライン領域の幅。未計測の間は undefined。
// 戻り値は useStatusLineState() の結果（lines, useThemeColors, hideContextIndicator など）をそのまま返す。
// vimMode は Vim モードが有効なときだけ渡し、無効なら undefined にして表示対象から外す。
export function useStatusLine(
  keepAutomaticContextIndicator = false,
  availableWidth?: number,
) {
  const settings = useSettings();
  const state = useUIState();
  const config = useConfig();
  const { vimEnabled, vimMode } = useVimModeState();
  const { columns: terminalWidth } = useTerminalSize();
  return useStatusLineState(
    {
      settings,
      state,
      config,
      terminalWidth,
      vimMode: vimEnabled ? vimMode : undefined,
    },
    keepAutomaticContextIndicator,
    availableWidth,
  );
}
