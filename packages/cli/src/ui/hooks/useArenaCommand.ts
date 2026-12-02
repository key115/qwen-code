/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useState } from 'react';

// 【補足】このファイルの役割: /arena コマンド（複数モデル・エージェントを並べて競わせる機能）の
// どのダイアログ（開始・選択・停止・状態表示）を開いているかを保持するフック。
// 主な利用箇所: packages/cli/src/ui/hooks/slashCommandProcessor.ts、useDialogClose.ts、
// contexts/UIStateContext.tsx、contexts/UIActionsContext.tsx。

// 【補足】ArenaDialogType は文字列リテラルのユニオン型（Java の enum に近いが実体は単なる文字列）。
// null は「ダイアログを開いていない」状態。`Exclude<ArenaDialogType, null>` は null を除いた型。
export type ArenaDialogType = 'start' | 'select' | 'stop' | 'status' | null;

interface UseArenaCommandReturn {
  activeArenaDialog: ArenaDialogType;
  openArenaDialog: (type: Exclude<ArenaDialogType, null>) => void;
  closeArenaDialog: () => void;
}

export function useArenaCommand(): UseArenaCommandReturn {
  const [activeArenaDialog, setActiveArenaDialog] =
    useState<ArenaDialogType>(null);

  const openArenaDialog = useCallback(
    (type: Exclude<ArenaDialogType, null>) => {
      setActiveArenaDialog(type);
    },
    [],
  );

  const closeArenaDialog = useCallback(() => {
    setActiveArenaDialog(null);
  }, []);

  return {
    activeArenaDialog,
    openArenaDialog,
    closeArenaDialog,
  };
}
