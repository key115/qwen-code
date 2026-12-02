/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブエージェント（subagent）作成ダイアログの開閉状態だけを持つ
// 小さな React フック。packages/cli/src/ui/AppContainer.tsx で使われ、戻り値の open/close 関数が
// スラッシュコマンド処理やダイアログ側に渡される。`/agents create`（ui/commands/agentsCommand.ts）が
// dialog: 'subagent_create' を返すと、ui/hooks/slashCommandProcessor.ts が openSubagentCreateDialog() を呼ぶ。
// ダイアログ本体の描画・入力処理は別コンポーネント側にあり、このフックは boolean の状態管理のみ。
import { useState, useCallback } from 'react';

// 【補足】useCallback の依存配列が [] なので、open/close 関数の参照は再レンダー間で不変。
// 子コンポーネントの props や useEffect の依存に渡しても無駄な再実行を起こさない。
export function useSubagentCreateDialog() {
  const [isSubagentCreateDialogOpen, setIsSubagentCreateDialogOpen] =
    useState(false);

  const openSubagentCreateDialog = useCallback(() => {
    setIsSubagentCreateDialogOpen(true);
  }, []);

  const closeSubagentCreateDialog = useCallback(() => {
    setIsSubagentCreateDialogOpen(false);
  }, []);

  return {
    isSubagentCreateDialogOpen,
    openSubagentCreateDialog,
    closeSubagentCreateDialog,
  };
}
