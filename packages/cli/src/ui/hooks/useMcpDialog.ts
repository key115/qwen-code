/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /mcp コマンドで開く MCP サーバー管理ダイアログの開閉状態だけを持つ小さなフック。
// 主な呼び出し元: ui/AppContainer.tsx。
import { useState, useCallback } from 'react';

export interface UseMcpDialogReturn {
  isMcpDialogOpen: boolean;
  openMcpDialog: () => void;
  closeMcpDialog: () => void;
}

export const useMcpDialog = (): UseMcpDialogReturn => {
  const [isMcpDialogOpen, setIsMcpDialogOpen] = useState(false);

  const openMcpDialog = useCallback(() => {
    setIsMcpDialogOpen(true);
  }, []);

  const closeMcpDialog = useCallback(() => {
    setIsMcpDialogOpen(false);
  }, []);

  return {
    isMcpDialogOpen,
    openMcpDialog,
    closeMcpDialog,
  };
};
