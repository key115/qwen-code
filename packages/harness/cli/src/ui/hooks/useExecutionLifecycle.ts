/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーが入力欄から直接実行するシェルコマンド（`!ls` のようなシェルモード入力）を
// 実行し、その進捗を「実行中ツール」として画面に出し、終了後に履歴へ確定させる React フック。
// 主な呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx の useExecutionLifecycle(...)。
// 実際のプロセス起動は @qwen-code/core の runUserShellCommand() に任せ、このフックは
// 「UI 状態（実行中 PID・最終出力時刻）」と「Ctrl+B によるバックグラウンド化」の橋渡しだけを担う。
// 状態遷移は ./shellReducer.ts の shellFocusReducer（useReducer 用の純粋関数）で管理する。
import type {
  HistoryItemWithoutId,
  IndividualToolCallDisplay,
} from '../types.js';
import { useCallback, useReducer, useRef } from 'react';
import type { Config } from '@qwen-code/core';
import {
  backgroundUserShellCommand,
  ExecutionLifecycleService,
  CoreToolCallStatus,
  runUserShellCommand,
} from '@qwen-code/core';
import { type PartListUnion } from '@google/genai';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import { SHELL_COMMAND_NAME } from '../constants.js';
import { shellFocusReducer, initialShellFocusState } from './shellReducer.js';
import type { AppFocusStateMachine } from '../state/AppFocusStateMachine.js';
import type { BashCommandOutcome } from './localSession.shared.js';

/**
 * Hook for foreground shell command execution and Ctrl+B backgrounding.
 *
 * Background task tracking (UI panel, progress, eviction) is handled by the
 * unified TaskRegistry system. This hook only manages:
 * - Foreground shell focus (activeShellId)
 * - Shell output timing (lastShellOutputTime)
 * - The Ctrl+B backgrounding action (backgroundForegroundExecutions)
 * - The /shell interactive command flow (handleShellCommand)
 */
// フォアグラウンドのシェルコマンド実行と Ctrl+B でのバックグラウンド化を扱うフック。
// バックグラウンドタスクの UI パネル、進捗、追い出しは共通の TaskRegistry が追跡する。
// このフックの担当は、フォアグラウンドシェルのフォーカス（activeShellId）、シェル出力の時刻（lastShellOutputTime）、Ctrl+B でのバックグラウンド化（backgroundForegroundExecutions）、/shell の対話コマンド処理（handleShellCommand）に限る。
export const useExecutionLifecycle = (
  addItemToHistory: UseHistoryManagerReturn['addItem'],
  setPendingHistoryItem: React.Dispatch<
    React.SetStateAction<HistoryItemWithoutId | null>
  >,
  onDebugMessage: (message: string) => void,
  config: Config,
  focusMachine: AppFocusStateMachine | null,
  terminalWidth?: number,
  _terminalHeight?: number,
  foregroundToolExecutionIds: readonly number[] = [],
  _isWaitingForConfirmation?: boolean,
) => {
  // 【補足】useReducer は「(現在の状態, アクション) => 次の状態」の reducer で状態を管理する React の仕組み。
  // state.activeShellId（実行中シェルの PID）と state.lastShellOutputTime（最後に出力が来た時刻）を保持する。
  // 引数の _terminalHeight / _isWaitingForConfirmation は先頭 `_` で「未使用だが呼び出し側との互換のため残す」引数を表す慣習。
  const [state, dispatch] = useReducer(
    shellFocusReducer,
    initialShellFocusState,
  );
  // 【補足】useRef は再レンダーを起こさずに値を保持する箱（Java のインスタンスフィールドに近い）。
  // バックグラウンド化するときにコマンド文字列をタスク表示用に渡すため、実行中のコマンドを覚えておく。
  const activeShellCommandRef = useRef<string | null>(null);

  // 【補足】Ctrl+B 押下時に呼ばれ、フォアグラウンドで走っている実行をすべてバックグラウンドへ移す。
  // 1. ユーザーのシェルコマンド（activeShellId）が実行中なら backgroundUserShellCommand() で移す。
  // 2. モデルが起動したツール実行（foregroundToolExecutionIds）は ExecutionLifecycleService.background() で移す。
  //    1 で扱った PID は二重に処理しないよう Set から除く。
  // 戻り値は実際に移せた件数。0 なら呼び出し側は「移すものが無かった」と判断できる。
  // useCallback は依存配列が変わらない限り同じ関数インスタンスを返し、不要な再レンダーを避ける。
  const backgroundForegroundExecutions = useCallback((): number => {
    const toolExecutionIds = new Set(foregroundToolExecutionIds);
    let handled = 0;

    if (state.activeShellId !== null) {
      backgroundUserShellCommand(
        state.activeShellId,
        config.getSessionId?.() ?? 'default',
        activeShellCommandRef.current ?? '',
      );
      toolExecutionIds.delete(state.activeShellId);
      handled += 1;
    }

    for (const executionId of toolExecutionIds) {
      if (ExecutionLifecycleService.background(executionId, 'user')) {
        handled += 1;
      }
    }

    return handled;
  }, [state.activeShellId, foregroundToolExecutionIds, config]);

  // 【補足】シェルモードの入力 1 件を実行する本体。
  // 戻り値: 文字列でない／空の入力なら false（呼び出し側はシェル実行として扱わない）、
  // それ以外は BashCommandOutcome（完了 or キャンセル）を返し、呼び出し側がモデルへの続行可否を判断する。
  // 流れ:
  // 1. ユーザー入力を履歴に `user_shell` として追加する。
  // 2. 実行中ツール表示（pending の tool_group）を出す。
  // 3. runUserShellCommand() で実行し、PID 通知・進捗通知のたびに pending 表示を更新する。
  // 4. 終了後に pending を消し、成功/エラー/キャンセルを判定して確定履歴に追加する。
  // 5. finally で中止リスナー解除・実行中 PID クリア・チャット入力へのフォーカス復帰を行う。
  const handleShellCommand = useCallback(
    async (
      rawQuery: PartListUnion,
      abortSignal: AbortSignal,
    ): Promise<BashCommandOutcome | false> => {
      if (typeof rawQuery !== 'string' || rawQuery.trim() === '') {
        return false;
      }

      const userMessageTimestamp = Date.now();
      // 【補足】callId は pending 表示中のツール行を特定するための ID。時刻ベースで一意にしている。
      const callId = `shell-${userMessageTimestamp}`;
      addItemToHistory(
        { type: 'user_shell', text: rawQuery },
        userMessageTimestamp,
      );

      const commandToExecute = rawQuery.trim();

      const executeCommand = async (): Promise<BashCommandOutcome> => {
        const initialToolDisplay: IndividualToolCallDisplay = {
          callId,
          name: SHELL_COMMAND_NAME,
          description: rawQuery,
          status: CoreToolCallStatus.Executing,
          isClientInitiated: true,
          resultDisplay: '',
          confirmationDetails: undefined,
          startedAt: userMessageTimestamp,
        };

        setPendingHistoryItem({
          type: 'tool_group',
          tools: [initialToolDisplay],
        });

        let executionPid: number | undefined;
        let latestProgress:
          | { totalLines: number; totalBytes: number }
          | undefined;

        // 【補足】AbortSignal（中止シグナル。Esc/Ctrl+C などで発火）を監視し、中止時にデバッグログを出すだけのリスナー。
        // 実際のプロセス停止は runUserShellCommand() に signal を渡すことで core 側が行う。
        const abortHandler = () => {
          onDebugMessage(
            `Aborting shell command (PID: ${executionPid ?? 'unknown'})`,
          );
        };
        abortSignal.addEventListener('abort', abortHandler, { once: true });

        onDebugMessage(
          `Executing through the default shell tool in ${config.getTargetDir()}: ${commandToExecute}`,
        );
        activeShellCommandRef.current = commandToExecute;

        try {
          const outcome = await runUserShellCommand({
            config,
            command: commandToExecute,
            signal: abortSignal,
            callId,
            // 【補足】プロセス起動後に PID が判明したら呼ばれる。PID を状態に入れることで
            // Ctrl+B のバックグラウンド化や入力フォーカスの切り替えが可能になる。
            // setPendingHistoryItem に関数を渡すのは「直前の値をもとに更新する」React の書き方（古い値の上書きを防ぐ）。
            onExecutionId: (pid) => {
              executionPid = pid;
              dispatch({ type: 'SET_ACTIVE_SHELL', pid });
              setPendingHistoryItem((prevItem) => {
                if (prevItem?.type !== 'tool_group') return prevItem;
                return {
                  ...prevItem,
                  tools: prevItem.tools.map((tool) =>
                    tool.callId === callId
                      ? { ...tool, executionId: pid }
                      : tool,
                  ),
                };
              });
            },
            // 【補足】出力が届くたびに呼ばれ、表示中の出力（resultDisplay）と行数/バイト数の進捗を更新する。
            // SET_OUTPUT_TIME は「最後に出力があった時刻」を記録し、UI 側の無出力検知などに使われる【推測】。
            onProgress: (progress) => {
              if (
                progress.totalLines !== undefined &&
                progress.totalBytes !== undefined
              ) {
                latestProgress = {
                  totalLines: progress.totalLines,
                  totalBytes: progress.totalBytes,
                };
              }
              dispatch({ type: 'SET_OUTPUT_TIME', time: Date.now() });
              setPendingHistoryItem((prevItem) => {
                if (prevItem?.type !== 'tool_group') return prevItem;
                return {
                  ...prevItem,
                  tools: prevItem.tools.map((tool) =>
                    tool.callId === callId
                      ? {
                          ...tool,
                          resultDisplay: progress.output,
                          shellProgress: latestProgress ?? tool.shellProgress,
                        }
                      : tool,
                  ),
                };
              });
            },
          });

          setPendingHistoryItem(null);
          // 【補足】最終ステータスの判定（三項演算子のネスト）:
          // - cancelled → Cancelled
          // - completed でもエラーメッセージ・シグナル終了・0 以外の終了コードのいずれかがあれば → Error
          // - それ以外 → Success
          const finalStatus =
            outcome.kind === 'cancelled'
              ? CoreToolCallStatus.Cancelled
              : outcome.kind === 'completed' &&
                  (outcome.errorMessage ||
                    outcome.signal !== null ||
                    (outcome.exitCode !== null && outcome.exitCode !== 0))
                ? CoreToolCallStatus.Error
                : CoreToolCallStatus.Success;

          const finalToolDisplay: IndividualToolCallDisplay = {
            ...initialToolDisplay,
            status: finalStatus,
            resultDisplay: outcome.displayOutput,
            executionId: executionPid,
            shellProgress:
              outcome.progress?.totalLines !== undefined &&
              outcome.progress.totalBytes !== undefined
                ? {
                    totalLines: outcome.progress.totalLines,
                    totalBytes: outcome.progress.totalBytes,
                  }
                : latestProgress,
          };

          // 【補足】キャンセル時は確定履歴に tool_group を残さない（キャンセル表示は別経路で出る【推測】）。
          if (finalStatus !== CoreToolCallStatus.Cancelled) {
            addItemToHistory(
              {
                type: 'tool_group',
                tools: [finalToolDisplay],
              } as HistoryItemWithoutId,
              userMessageTimestamp,
            );
          }

          return outcome;
        } catch (err) {
          setPendingHistoryItem(null);
          const errorMessage = err instanceof Error ? err.message : String(err);
          addItemToHistory(
            {
              type: 'error',
              text: `An unexpected error occurred: ${errorMessage}`,
            },
            userMessageTimestamp,
          );

          // Only an explicit abort suppresses model continuation. Execution
          // failures remain completed so the model can explain the error.
          // 明示的な中止のときだけモデルによる続行を抑止する。
          // 実行に失敗しても完了扱いにし、モデルがエラーを説明できるようにする。
          if (abortSignal.aborted) {
            return {
              kind: 'cancelled',
              command: commandToExecute,
              displayOutput: `Command was cancelled.\n${errorMessage}`,
              modelOutput: { stdout: '', stderr: errorMessage },
              timedOut: false,
            };
          }

          return {
            kind: 'completed',
            command: commandToExecute,
            displayOutput: errorMessage,
            modelOutput: { stdout: '', stderr: errorMessage },
            exitCode: null,
            signal: null,
            errorMessage,
          };
        } finally {
          abortSignal.removeEventListener('abort', abortHandler);

          dispatch({ type: 'SET_ACTIVE_SHELL', pid: null });
          activeShellCommandRef.current = null;
          // 【補足】実行中はシェル側に入力フォーカスが移る場合があるため、終了時に必ずチャット入力欄へ戻す。
          focusMachine?.focusChat();
        }
      };

      return executeCommand();
    },
    [
      config,
      onDebugMessage,
      addItemToHistory,
      setPendingHistoryItem,
      focusMachine,
      dispatch,
    ],
  );

  return {
    handleShellCommand,
    activeShellId: state.activeShellId,
    lastShellOutputTime: state.lastShellOutputTime,
    backgroundForegroundExecutions,
  };
};
