/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /memory コマンドで開くメモリ（QWEN.md などのコンテキストファイル）管理ダイアログの
// 開閉状態だけを持つ小さなフック。主な呼び出し元: ui/AppContainer.tsx（Ctrl+C での閉じ方は useDialogClose.ts 参照）。
import { useState, useCallback } from 'react';

export interface UseMemoryDialogReturn {
  isMemoryDialogOpen: boolean;
  openMemoryDialog: () => void;
  closeMemoryDialog: () => void;
}

export const useMemoryDialog = (): UseMemoryDialogReturn => {
  const [isMemoryDialogOpen, setIsMemoryDialogOpen] = useState(false);

  const openMemoryDialog = useCallback(() => {
    setIsMemoryDialogOpen(true);
  }, []);

  const closeMemoryDialog = useCallback(() => {
    setIsMemoryDialogOpen(false);
  }, []);

  return {
    isMemoryDialogOpen,
    openMemoryDialog,
    closeMemoryDialog,
  };
};
