/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useTextBuffer,
  type TextBuffer,
} from '../components/shared/text-buffer.js';
import { useUIState } from '../contexts/UIStateContext.js';

// 【補足】このファイルの役割: 設定画面・権限ルール画面・モデル追加フォームなどにある「1 行の検索／入力欄」用に、
// 共通のテキストバッファー（TextBuffer: カーソル移動や編集操作を持つ入力欄の状態）を作るフック。
// - 呼び出し元: SettingsListPanel.tsx、PermissionRulesTab.tsx、PermissionRuleInput.tsx、DirectoryPathInput.tsx、
//   LocalCustomModelForm.tsx（いずれも packages/harness/cli/src/ui/components 配下）。
// - 表示幅はメイン領域の幅から余白 8 桁を引いた値（最低 20 桁）。高さ 1 行・単一行モードで、初期カーソルは文末。
const MIN_VIEWPORT_WIDTH = 20;
const VIEWPORT_WIDTH_OFFSET = 8;

export interface UseSearchBufferProps {
  initialText?: string;
  onChange: (text: string) => void;
}

export function useSearchBuffer({
  initialText = '',
  onChange,
}: UseSearchBufferProps): TextBuffer {
  const { mainAreaWidth } = useUIState();
  const viewportWidth = Math.max(
    MIN_VIEWPORT_WIDTH,
    mainAreaWidth - VIEWPORT_WIDTH_OFFSET,
  );

  return useTextBuffer({
    initialText,
    initialCursorOffset: initialText.length,
    viewport: {
      width: viewportWidth,
      height: 1,
    },
    singleLine: true,
    onChange,
  });
}
