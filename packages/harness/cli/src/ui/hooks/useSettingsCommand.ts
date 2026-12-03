/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定ダイアログ（/settings で開く画面）の開閉状態を持つだけの小さなフック。
// 呼び出し元: ui/AppContainer.tsx。isSettingsDialogOpen は、他のダイアログ表示中かどうかの判定などにも使われる。
// useCallback で包むのは、描画ごとに関数が作り直されて子コンポーネントが無駄に再描画されるのを防ぐため。
import { useState, useCallback } from 'react';

export function useSettingsCommand() {
  const [isSettingsDialogOpen, setIsSettingsDialogOpen] = useState(false);

  const openSettingsDialog = useCallback(() => {
    setIsSettingsDialogOpen(true);
  }, []);

  const closeSettingsDialog = useCallback(() => {
    setIsSettingsDialogOpen(false);
  }, []);

  return {
    isSettingsDialogOpen,
    openSettingsDialog,
    closeSettingsDialog,
  };
}
