/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback } from 'react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { ReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { getErrorMessage } from '@qwen-code/qwen-code-core/utils/errors.js';
import type { LoadedSettings } from '../../config/settings.js';
import { applyModelReasoningEffort } from '../../config/model-preferences.js';
import { MessageType, type HistoryItemWithoutId } from '../types.js';
import { formatEffortChangeMessage } from '../commands/effort-utils.js';

// 【補足】このファイルの役割: `/effort` コマンドで開く「推論エフォート（reasoning effort）選択ダイアログ」の
// 開閉状態と、選択結果の適用を管理する React フック。
// 主な呼び出し元: packages/cli/src/ui/AppContainer.tsx（useEffortCommand(settings, config, historyManager.addItem)）。
// 選択結果は packages/cli/src/config/model-preferences.ts の applyModelReasoningEffort() で
// Config（実行中セッション）と設定ファイル（モデル別の設定または model.reasoningEffort）に反映され、
// 結果メッセージは packages/cli/src/ui/commands/effort-utils.ts の formatEffortChangeMessage() で生成される。

// 【補足】フックの戻り値の型。isEffortDialogOpen はダイアログ表示中か、openEffortDialog は開く処理、
// handleEffortSelect はダイアログで選ばれた値（キャンセル時は undefined）を受け取るコールバック。

interface UseEffortCommandReturn {
  isEffortDialogOpen: boolean;
  openEffortDialog: () => void;
  handleEffortSelect: (effort: ReasoningEffort | undefined) => void;
}

// 【補足】addItem は省略可能（`?`）。渡されない場合は結果メッセージを履歴に表示しない。
export const useEffortCommand = (
  loadedSettings: LoadedSettings,
  config: Config,
  addItem?: (item: HistoryItemWithoutId, baseTimestamp: number) => void,
): UseEffortCommandReturn => {
  const [isEffortDialogOpen, setIsEffortDialogOpen] = useState(false);

  const openEffortDialog = useCallback(() => {
    setIsEffortDialogOpen(true);
  }, []);

  const handleEffortSelect = useCallback(
    (effort: ReasoningEffort | undefined) => {
      try {
        if (!effort) {
          // User cancelled the dialog — leave the current effort unchanged.
          // ユーザーがダイアログをキャンセルした。現在のエフォート設定は変更しない。
          // 【補足】return しても finally 節は実行されるので、ダイアログは閉じられる。
          return;
        }
        applyModelReasoningEffort(config, loadedSettings, effort);
        // Report the outcome in-chat instead of silently closing (the status
        // line is the only other signal). The setter no-ops when thinking is
        // explicitly disabled (`reasoning: false`): the tier is still persisted
        // for future sessions, but say it won't take effect until thinking is
        // re-enabled.
        //
        // 日本語
        // 黙ってダイアログを閉じるのではなく、結果をチャット内に報告する（それ以外の手がかりは
        // ステータスラインだけ）。思考（thinking）が明示的に無効化されている（`reasoning: false`）場合、
        // セッターは何もしない。その場合も段階（tier）自体は以降のセッション向けに保存されるが、
        // 思考が再度有効になるまで反映されない旨を伝える。
        // 【補足】recordSlashCommand() はチャット記録（セッション保存/再開用）にこの結果を残すための呼び出し。
        // getChatRecordingService?.()?. のオプショナルチェーンで、サービスが無い環境でも安全に呼べる。
        if (addItem) {
          const feedbackItem: HistoryItemWithoutId & Record<string, unknown> = {
            type: MessageType.INFO,
            text: formatEffortChangeMessage(config, effort),
          };
          addItem(feedbackItem, Date.now());
          config.getChatRecordingService?.()?.recordSlashCommand({
            phase: 'result',
            rawCommand: '/effort',
            outputHistoryItems: [feedbackItem],
          });
        }
      } catch (error) {
        // 【補足】設定保存などで例外が出た場合はエラーメッセージを履歴に表示する（アプリは落とさない）。
        addItem?.(
          { type: MessageType.ERROR, text: getErrorMessage(error) },
          Date.now(),
        );
      } finally {
        setIsEffortDialogOpen(false);
      }
    },
    [config, loadedSettings, addItem],
  );

  return {
    isEffortDialogOpen,
    openEffortDialog,
    handleEffortSelect,
  };
};
