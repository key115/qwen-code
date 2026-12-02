/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback } from 'react';

// 【補足】このファイルの役割: サブエージェント管理ダイアログ（/agents manage 等で開く画面）の
// 開閉状態を保持するだけの単純なフック。呼び出し元: packages/cli/src/ui/AppContainer.tsx。
// useCallback で開閉関数の参照を固定し、子コンポーネントへ渡しても不要な再レンダーが起きにくくしている。

export interface UseAgentsManagerDialogReturn {
  isAgentsManagerDialogOpen: boolean;
  openAgentsManagerDialog: () => void;
  closeAgentsManagerDialog: () => void;
}

export const useAgentsManagerDialog = (): UseAgentsManagerDialogReturn => {
  const [isAgentsManagerDialogOpen, setIsAgentsManagerDialogOpen] =
    useState(false);

  const openAgentsManagerDialog = useCallback(() => {
    setIsAgentsManagerDialogOpen(true);
  }, []);

  const closeAgentsManagerDialog = useCallback(() => {
    setIsAgentsManagerDialogOpen(false);
  }, []);

  return {
    isAgentsManagerDialogOpen,
    openAgentsManagerDialog,
    closeAgentsManagerDialog,
  };
};
