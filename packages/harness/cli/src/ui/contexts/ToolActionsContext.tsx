/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import {
  createContext,
  useContext,
  useCallback,
} from 'react';
import {
  ToolConfirmationOutcome,
  type ToolConfirmationPayload,
  runLogger,
} from '@qwen-code/core';
import { settlePromptFromOutcome } from '../permissions/settleFromOutcome.js';
import type { QueuedPermissionPrompt } from '../permissions/permissionQueueStore.js';
import type { IndividualToolCallDisplay } from '../types.js';

// 【補足】このファイルの役割: ツール呼び出しの確認ダイアログ（「このシェルコマンドを実行してよいか？」など）で
// ユーザーが選んだ結果を、権限キュー（permission queue）に伝えるための操作を Context で提供する。
// あわせて、ツール出力の展開・折りたたみ状態の問い合わせと切り替えも配る。
// Provider の配置箇所: ui/AppContainer.tsx、permissions/PermissionQueue.tsx、
// components/PendingToolConfirmationQueue.tsx、utils/exportRenderer.tsx。
// 流れ: 確認 UI → useToolActions().confirm(callId, outcome) → permissionQueueLookup で対応する確認要求を探す
//      → settlePromptFromOutcome() でその要求を「許可 / 拒否」として確定 → 待っていたツール実行が再開または中止される。
interface ToolActionsContextValue {
  confirm: (
    callId: string,
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void>;
  cancel: (callId: string) => Promise<void>;
  isExpanded: (callId: string) => boolean;
  toggleExpansion: (callId: string) => void;
  toggleAllExpansion: (callIds: string[]) => void;
}

const ToolActionsContext = createContext<ToolActionsContextValue | null>(null);

export const useToolActions = (): ToolActionsContextValue => {
  const context = useContext(ToolActionsContext);
  if (!context) {
    throw new Error('useToolActions must be used within a ToolActionsProvider');
  }
  return context;
};

interface ToolActionsProviderProps {
  children: React.ReactNode;
  toolCalls: IndividualToolCallDisplay[];
  isExpanded: (callId: string) => boolean;
  toggleExpansion: (callId: string) => void;
  toggleAllExpansion: (callIds: string[]) => void;
  /**
   * Optional lookup function that resolves a callId (or correlationId) to a
   * PermissionRequestItem. When provided, the confirm() flow uses direct
   * item.onAllow/onReject callbacks.
   */
  // callId または correlationId から PermissionRequestItem を引く省略可能な関数。
  // 指定時は confirm() の処理から各項目の onAllow または onReject コールバックを直接呼ぶ。
  permissionQueueLookup?: (id: string) => QueuedPermissionPrompt | undefined;
}

export const ToolActionsProvider: React.FC<ToolActionsProviderProps> = (
  props: ToolActionsProviderProps,
) => {
  const {
    children,
    toolCalls,
    isExpanded,
    toggleExpansion,
    toggleAllExpansion,
    permissionQueueLookup,
  } = props;

  const confirm = useCallback(
    async (
      callId: string,
      outcome: ToolConfirmationOutcome,
      payload?: ToolConfirmationPayload,
    ) => {
      // 【補足】まず表示中のツール呼び出しから callId のものを探す。見つからなければ警告ログを出して終わる。
      const tool = toolCalls.find((t) => t.callId === callId);
      if (!tool) {
        runLogger.warn(`ToolActions: Tool ${callId} not found`);
        return;
      }

      // Settle the prompt the module raised for this call.
      // この呼び出しについてモジュールが表示したプロンプトへの応答を確定する。
      if (permissionQueueLookup) {
        // 【補足】確認要求は correlationId（ツール呼び出しと確認要求を結び付ける ID）で登録されていることがあるので、
        // あればそれを、無ければ callId を使って探す。見つかれば確定して終了する。
        const lookupId = tool.correlationId ?? callId;
        const prompt = permissionQueueLookup(lookupId);
        if (prompt) {
          settlePromptFromOutcome(prompt, outcome, payload);
          return;
        }
      }

      runLogger.warn(`ToolActions: No correlationId or callback for ${callId}`);
    },
    [toolCalls, permissionQueueLookup],
  );

  // 【補足】キャンセルは「Cancel という結果で confirm する」ことと同じ扱い。
  const cancel = useCallback(
    async (callId: string) => {
      await confirm(callId, ToolConfirmationOutcome.Cancel);
    },
    [confirm],
  );

  return (
    <ToolActionsContext.Provider
      value={{
        confirm,
        cancel,
        isExpanded,
        toggleExpansion,
        toggleAllExpansion,
      }}
    >
      {children}
    </ToolActionsContext.Provider>
  );
};
