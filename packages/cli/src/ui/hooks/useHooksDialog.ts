/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /hooks コマンドで開く「フック設定ダイアログ」の開閉状態だけを持つ小さなフック。
// ここでいう「フック」はユーザー定義のライフサイクルフック（ツール実行前後などに走るスクリプト）のことで、
// React のフックとは別物。主な呼び出し元: ui/AppContainer.tsx。
import { useState, useCallback } from 'react';

export interface UseHooksDialogReturn {
  isHooksDialogOpen: boolean;
  openHooksDialog: () => void;
  closeHooksDialog: () => void;
}

export const useHooksDialog = (): UseHooksDialogReturn => {
  const [isHooksDialogOpen, setIsHooksDialogOpen] = useState(false);

  const openHooksDialog = useCallback(() => {
    setIsHooksDialogOpen(true);
  }, []);

  const closeHooksDialog = useCallback(() => {
    setIsHooksDialogOpen(false);
  }, []);

  return {
    isHooksDialogOpen,
    openHooksDialog,
    closeHooksDialog,
  };
};
