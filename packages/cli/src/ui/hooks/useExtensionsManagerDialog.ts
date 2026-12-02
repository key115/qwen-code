/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能管理ダイアログ（/extensions manage 等）の開閉状態だけを持つ小さなフック。
// open / close 関数は useCallback で安定化しているので、子コンポーネントの不要な再レンダリングを避けられる。
// 主な呼び出し元: ui/AppContainer.tsx。
import { useState, useCallback } from 'react';

interface UseExtensionsManagerDialogReturn {
  isExtensionsManagerDialogOpen: boolean;
  openExtensionsManagerDialog: () => void;
  closeExtensionsManagerDialog: () => void;
}

export const useExtensionsManagerDialog =
  (): UseExtensionsManagerDialogReturn => {
    const [isExtensionsManagerDialogOpen, setIsExtensionsManagerDialogOpen] =
      useState(false);

    const openExtensionsManagerDialog = useCallback(() => {
      setIsExtensionsManagerDialogOpen(true);
    }, []);

    const closeExtensionsManagerDialog = useCallback(() => {
      setIsExtensionsManagerDialogOpen(false);
    }, []);

    return {
      isExtensionsManagerDialogOpen,
      openExtensionsManagerDialog,
      closeExtensionsManagerDialog,
    };
  };
