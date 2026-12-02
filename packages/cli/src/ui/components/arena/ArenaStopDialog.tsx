/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - `/arena stop` で開く Arena セッション停止ダイアログ。停止後の成果物の扱いを選ばせる:
//   「cleanup」＝worktree とセッションファイルをすべて削除、「preserve」＝後で調べられるよう残す。
// - 呼び出し元: ../DialogManager.tsx（uiState.activeArenaDialog === 'stop'）。
// - 設定 agents.arena.preserveArtifacts が有効なら preserve を初期選択にする。

import type React from 'react';
import { useCallback, useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import { ArenaSessionStatus } from '@qwen-code/qwen-code-core/agents/arena/types.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { theme } from '../../semantic-colors.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { MessageType, type HistoryItemWithoutId } from '../../types.js';
import type { UseHistoryManagerReturn } from '../../hooks/useHistoryManager.js';
import { DescriptiveRadioButtonSelect } from '../shared/DescriptiveRadioButtonSelect.js';
import type { DescriptiveRadioSelectItem } from '../shared/DescriptiveRadioButtonSelect.js';

const debugLogger = createDebugLogger('ARENA_STOP_DIALOG');

// 【補足】停止時の動作。文字列リテラルのユニオン型で、Java の enum に近い役割を持つ。
type StopAction = 'cleanup' | 'preserve';

interface ArenaStopDialogProps {
  config: Config;
  addItem: UseHistoryManagerReturn['addItem'];
  closeArenaDialog: () => void;
}

export function ArenaStopDialog({
  config,
  addItem,
  closeArenaDialog,
}: ArenaStopDialogProps): React.JSX.Element {
  const [isProcessing, setIsProcessing] = useState(false);

  // 【補足】結果メッセージを履歴に追加し、チャット記録にも `/arena stop` の結果として残す
  // （ArenaSelectDialog.tsx の pushMessage と同じ実装）。
  const pushMessage = useCallback(
    (result: { messageType: 'info' | 'error'; content: string }) => {
      const item: HistoryItemWithoutId = {
        type:
          result.messageType === 'info' ? MessageType.INFO : MessageType.ERROR,
        text: result.content,
      };
      addItem(item, Date.now());

      try {
        const chatRecorder = config.getChatRecordingService();
        chatRecorder?.recordSlashCommand({
          phase: 'result',
          rawCommand: '/arena stop',
          outputHistoryItems: [{ ...item } as Record<string, unknown>],
        });
      } catch {
        // Best-effort recording
        // （記録はベストエフォート。失敗しても無視する）
      }
    },
    [addItem, config],
  );

  // 【補足】停止処理の流れ（async）:
  //   1. 二重実行を isProcessing で防ぎ、ダイアログを閉じる。
  //   2. セッションが実行中／初期化中なら cancel() でエージェントを止める。
  //   3. waitForSettled() で起動処理（エラー処理・リスナー解除を含む）が落ち着くのを待つ。
  //   4. preserve なら cleanupRuntime()（プロセス・バックエンド・メモリだけ解放し、ディスク上の
  //      worktree とセッションファイルは残す）、cleanup なら cleanup()（worktree も削除）。
  //   5. config.setArenaManager(null) でセッションを手放し、結果を履歴に表示する。
  //   途中の例外はデバッグログに記録し、エラーメッセージとして表示する。
  const onStop = useCallback(
    async (action: StopAction) => {
      if (isProcessing) return;
      setIsProcessing(true);
      closeArenaDialog();

      const mgr = config.getArenaManager();
      if (!mgr) {
        pushMessage({
          messageType: 'error',
          content: 'No running Arena session found.',
        });
        return;
      }

      try {
        const sessionStatus = mgr.getSessionStatus();
        if (
          sessionStatus === ArenaSessionStatus.RUNNING ||
          sessionStatus === ArenaSessionStatus.INITIALIZING
        ) {
          pushMessage({
            messageType: 'info',
            content: 'Stopping Arena agents…',
          });
          await mgr.cancel();
        }
        await mgr.waitForSettled();
        pushMessage({
          messageType: 'info',
          content: 'Cleaning up Arena resources…',
        });

        if (action === 'preserve') {
          await mgr.cleanupRuntime();
        } else {
          await mgr.cleanup();
        }
        config.setArenaManager(null);

        if (action === 'preserve') {
          pushMessage({
            messageType: 'info',
            content:
              'Arena session stopped. Worktrees and session files were preserved. ' +
              'Use /arena select --discard to manually clean up later.',
          });
        } else {
          pushMessage({
            messageType: 'info',
            content:
              'Arena session stopped. All Arena resources (including Git worktrees) were cleaned up.',
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        debugLogger.error('Failed to stop Arena session:', error);
        pushMessage({
          messageType: 'error',
          content: `Failed to stop Arena session: ${message}`,
        });
      }
    },
    [isProcessing, closeArenaDialog, config, pushMessage],
  );

  const configPreserve =
    config.getAgentsSettings().arena?.preserveArtifacts ?? false;

  const items: Array<DescriptiveRadioSelectItem<StopAction>> = useMemo(
    () => [
      {
        key: 'cleanup',
        value: 'cleanup' as StopAction,
        title: <Text>Stop and clean up</Text>,
        description: (
          <Text color={theme.text.secondary}>
            Remove all worktrees and session files
          </Text>
        ),
      },
      {
        key: 'preserve',
        value: 'preserve' as StopAction,
        title: <Text>Stop and preserve artifacts</Text>,
        description: (
          <Text color={theme.text.secondary}>
            Keep worktrees and session files for later inspection
          </Text>
        ),
      },
    ],
    [],
  );

  // 【補足】選択肢の初期位置（0＝cleanup、1＝preserve）。処理中は Esc も選択リストも無効にする。
  const defaultIndex = configPreserve ? 1 : 0;

  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        closeArenaDialog();
      }
    },
    { isActive: !isProcessing },
  );

  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      padding={1}
      width="100%"
    >
      <Text bold color={theme.text.primary}>
        Stop Arena Session
      </Text>

      <Box marginTop={1}>
        <Text color={theme.text.secondary}>
          Choose what to do with Arena artifacts:
        </Text>
      </Box>

      <Box marginTop={1} flexDirection="column">
        <DescriptiveRadioButtonSelect
          items={items}
          initialIndex={defaultIndex}
          onSelect={(action: StopAction) => {
            onStop(action);
          }}
          isFocused={!isProcessing}
          showNumbers={false}
        />
      </Box>

      {configPreserve && (
        <Box marginTop={1}>
          <Text color={theme.text.secondary} dimColor>
            Default: preserve (agents.arena.preserveArtifacts is enabled)
          </Text>
        </Box>
      )}

      <Box marginTop={1}>
        <Text color={theme.text.secondary}>
          Enter to confirm, Esc to cancel
        </Text>
      </Box>
    </Box>
  );
}
