/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback } from 'react';

// 【補足】このファイルの役割: スキル管理ダイアログ（Skills Manager）の開閉状態を管理する
// React フック。呼び出し元は packages/cli/src/ui/AppContainer.tsx（useSkillsManagerDialog()）。
// useSettingsCommand.ts / useStatsDialog.ts と同じ「boolean state + open/close 関数」パターン。

// 【補足】フックの戻り値の型。TypeScript の interface は構造的型付けなので、
// 同じ形のオブジェクトなら明示的に implements しなくても適合する（Java との違い）。
export interface UseSkillsManagerDialogReturn {
  isSkillsManagerDialogOpen: boolean;
  openSkillsManagerDialog: () => void;
  closeSkillsManagerDialog: () => void;
}

export const useSkillsManagerDialog = (): UseSkillsManagerDialogReturn => {
  const [isSkillsManagerDialogOpen, setIsSkillsManagerDialogOpen] =
    useState(false);

  const openSkillsManagerDialog = useCallback(() => {
    setIsSkillsManagerDialogOpen(true);
  }, []);

  const closeSkillsManagerDialog = useCallback(() => {
    setIsSkillsManagerDialogOpen(false);
  }, []);

  return {
    isSkillsManagerDialogOpen,
    openSkillsManagerDialog,
    closeSkillsManagerDialog,
  };
};
