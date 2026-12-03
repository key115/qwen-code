/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Extension update hooks have been removed as part of the Plugin migration.
 * The shared confirmation queue remains active because local TUI features use
 * it independently of extension updates.
 */
// プラグインへの移行で拡張機能の更新用フックを削除した。
// 共通の確認キューはローカル TUI が拡張機能の更新とは独立に利用するため、引き続き有効。

// 【補足】このファイルの役割: 旧「拡張機能（extension）」の更新処理向けフックの名残。
// プラグイン（Plugin）方式への移行で実体の更新処理は無くなったが、AppContainer.tsx が同じ形の戻り値を
// 期待しているため、空実装（no-op）を返して呼び出し側の互換性を保っている。
// 主な呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx の useConfirmUpdateRequests() / useExtensionUpdates()。
// 確認キュー（confirmUpdateExtensionRequests）だけは現役で、要素がある間は確認ダイアログが表示される。

import { useCallback, useMemo, useState } from 'react';
import type { ConfirmationRequest } from '../types.js';
import type {
  ExtensionUpdateStatus,
  ExtensionUpdateState,
} from '../state/extensions.js';

// ---------- useConfirmUpdateRequests ----------
// ---------- 確認リクエストのキュー（useConfirmUpdateRequests） ----------

export const useConfirmUpdateRequests = () => {
  const [confirmUpdateExtensionRequests, setConfirmUpdateExtensionRequests] =
    useState<ConfirmationRequest[]>([]);
  // 【補足】キュー操作: request を渡すと末尾に追加、null を渡すと先頭（表示中の確認）を取り除く。
  // つまり FIFO キューで、先頭の 1 件だけが画面に確認ダイアログとして出る。
  const addConfirmUpdateExtensionRequest = useCallback(
    (request: ConfirmationRequest | null) => {
      setConfirmUpdateExtensionRequests((current) =>
        request === null ? current.slice(1) : [...current, request],
      );
    },
    [],
  );
  const dispatchConfirmUpdateExtensionRequests = useCallback(
    (_action: unknown) => {
      // no-op
      // 何もしない
    },
    [],
  );
  return {
    addConfirmUpdateExtensionRequest,
    confirmUpdateExtensionRequests,
    dispatchConfirmUpdateExtensionRequests,
  };
};

// ---------- useExtensionUpdates ----------
// ---------- 拡張機能の更新状態（useExtensionUpdates、現在は空実装） ----------

export const useExtensionUpdates = (
  _addItem: unknown,
  _enableExtensionReloading: boolean,
) => {
  // 【補足】useMemo(() => new Map(), []) で、再レンダーしても同じ空 Map を返し続ける。
  // 呼び出し側の参照比較（依存配列）が毎回変わらないようにするため。
  const extensionsUpdateState = useMemo(
    () => new Map<string, ExtensionUpdateState>(),
    [],
  );
  const extensionsUpdateStateInternal = useMemo(
    () => new Map<string, ExtensionUpdateStatus>(),
    [],
  );
  const dispatchExtensionStateUpdate = useCallback((_action: unknown) => {
    // no-op
    // 何もしない
  }, []);

  return {
    extensionsUpdateState,
    extensionsUpdateStateInternal,
    dispatchExtensionStateUpdate,
  };
};
