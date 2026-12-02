/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback } from 'react';

// 【補足】このファイルの役割: 設定ダイアログ（/settings コマンドで開く画面）の
// 開閉状態を管理する小さな React フック。
// - 呼び出し元: packages/cli/src/ui/AppContainer.tsx（useSettingsCommand()）。
//   戻り値の open/close 関数はスラッシュコマンド処理やダイアログ側に渡される。
// - useCallback の依存配列が [] なので、関数の参照は再レンダリングをまたいで同一に保たれ、
//   子コンポーネントの不要な再描画や useEffect の再実行を防ぐ。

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
