/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback } from 'react';

// 【補足】このファイルの役割: 統計ダイアログ（セッションのトークン使用量などを表示する画面）の
// 開閉状態を管理する React フック。呼び出し元は packages/cli/src/ui/AppContainer.tsx
// （useStatsDialog()）。open/close は useCallback で参照を固定している。

export interface UseStatsDialogReturn {
  isStatsDialogOpen: boolean;
  openStatsDialog: () => void;
  closeStatsDialog: () => void;
}

export const useStatsDialog = (): UseStatsDialogReturn => {
  const [isStatsDialogOpen, setIsStatsDialogOpen] = useState(false);
  const openStatsDialog = useCallback(() => setIsStatsDialogOpen(true), []);
  const closeStatsDialog = useCallback(() => setIsStatsDialogOpen(false), []);
  return { isStatsDialogOpen, openStatsDialog, closeStatsDialog };
};
