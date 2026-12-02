/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: シェルモード（入力が `!` で始まる、またはシェルモード切替時）で
// ユーザーが直接入力したシェルコマンドを実行する React フック。
// 1. 入力を履歴に 'user_shell' として表示し、実行中は pending の 'tool_group' として出力をストリーム表示する。
// 2. core の executeRuntimeShell（sandbox/runtime-shell.ts）でコマンドを実行する（PTY または child_process）。
// 3. 終了後、結果を UI 履歴に確定し、addShellCommandToLlmHistory で LLM の会話履歴にも
//    「ユーザーがこのコマンドを実行した結果」として追加する（次のプロンプトの文脈になる）。
// 主な呼び出し元: ui/hooks/use-llm-stream.ts（useShellCommandProcessor）、
// ui/opentui/shell-mode.ts（addShellCommandToLlmHistory のみ）。

import type {
  HistoryItemWithoutId,
  IndividualToolCallDisplay,
} from '../types.js';
import { ToolCallStatus } from '../types.js';
import { useCallback, useState } from 'react';
import type {
  AnsiOutput,
  Config,
  LlmClient,
  ShellExecutionResult,
} from '@qwen-code/qwen-code-core';
import {
  compactToolResultDisplayForHistory,
  createDebugLogger,
  isSignalTermination,
  isBinary,
} from '@qwen-code/qwen-code-core';
import { type PartListUnion } from '@google/genai';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import { SHELL_COMMAND_NAME } from '../constants.js';
import { formatMemoryUsage } from '../utils/formatters.js';
import { executeRuntimeShell } from '@qwen-code/qwen-code-core/sandbox/runtime-shell.js';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { themeManager } from '../../ui/themes/theme-manager.js';

export const OUTPUT_UPDATE_INTERVAL_MS = 1000;
const MAX_OUTPUT_LENGTH = 10000;
const debugLogger = createDebugLogger('SHELL_COMMAND_PROCESSOR');

// 【補足】【推測】split/join で新しい文字列を作り直すのは、substring の結果が元の巨大な出力文字列を
// 内部参照し続ける（V8 のスライス文字列）ことによるメモリ保持を避けるため。
function copyString(value: string): string {
  return value.split('').join('');
}

// 【補足】シェルコマンドとその出力を、user ロールのメッセージとして LLM の会話履歴に追加する。
// 出力が MAX_OUTPUT_LENGTH（10000 文字）を超える場合は切り詰めてコンテキストウィンドウの消費を抑える。
// 実際の API 送信は次回のプロンプト送信時に履歴の一部として行われる。
export function addShellCommandToLlmHistory(
  llmClient: LlmClient,
  rawQuery: string,
  resultText: string,
) {
  const modelContent =
    resultText.length > MAX_OUTPUT_LENGTH
      ? copyString(resultText.substring(0, MAX_OUTPUT_LENGTH)) +
        '\n... (truncated)'
      : resultText;

  llmClient.addHistory({
    role: 'user',
    parts: [
      {
        text: `I ran the following shell command:
\`\`\`sh
${rawQuery}
\`\`\`

This produced the following result:
\`\`\`
${modelContent}
\`\`\``,
      },
    ],
  });
}

/**
 * Hook to process shell commands.
 * Orchestrates command execution and updates history and agent context.
 *
 * 日本語
 * シェルコマンドを処理するフック。
 * コマンドの実行を統括し、UI 履歴とエージェントのコンテキスト（LLM 履歴）を更新する。
 *
 * 【補足】戻り値:
 * - handleShellCommand(rawQuery, abortSignal): 文字列コマンドなら実行を開始して true、
 *   それ以外（空文字や Part 配列）なら false を返す。実行完了を表す Promise は onExec に渡される。
 * - activeShellPtyId: 実行中の PTY のプロセス ID。UI がキー入力を PTY に転送する際に使う（keyToAnsi.ts 参照）。
 */
export const useShellCommandProcessor = (
  addItemToHistory: UseHistoryManagerReturn['addItem'],
  setPendingHistoryItem: React.Dispatch<
    React.SetStateAction<HistoryItemWithoutId | null>
  >,
  onExec: (command: Promise<void>) => void,
  onDebugMessage: (message: string) => void,
  config: Config,
  llmClient: LlmClient,
  setShellInputFocused: (value: boolean) => void,
  terminalWidth?: number,
  terminalHeight?: number,
) => {
  const [activeShellPtyId, setActiveShellPtyId] = useState<number | null>(null);
  const handleShellCommand = useCallback(
    (rawQuery: PartListUnion, abortSignal: AbortSignal): boolean => {
      if (typeof rawQuery !== 'string' || rawQuery.trim() === '') {
        return false;
      }

      const userMessageTimestamp = Date.now();
      const callId = `shell-${userMessageTimestamp}`;
      addItemToHistory(
        { type: 'user_shell', text: rawQuery },
        userMessageTimestamp,
      );

      const isWindows = os.platform() === 'win32';
      const targetDir = config.getTargetDir();
      let commandToExecute = rawQuery;
      let pwdFilePath: string | undefined;

      // On non-windows, wrap the command to capture the final working directory.
      // Windows 以外では、最終的な作業ディレクトリを取得するためにコマンドをラップする。
      // 【補足】シェル実行サンドボックス（getShellExecutionSandbox）有効時はラップしない。
      // 【推測】サンドボックス内からホスト側の一時ファイルへ書けない可能性があるため。
      // 取得した pwd は「cd しても次のコマンドには引き継がれない」警告の表示に使う（後半参照）。
      if (!isWindows && !config.getShellExecutionSandbox?.()) {
        let command = rawQuery.trim();
        const pwdFileName = `shell_pwd_${crypto.randomBytes(6).toString('hex')}.tmp`;
        pwdFilePath = path.join(os.tmpdir(), pwdFileName);
        // A command ending in an odd run of backslashes leaves a dangling
        // line continuation; the `;` appended below would be escaped into a
        // literal argument (`ls \` would run `ls ';'`). Close the continuation
        // first so the terminator ends the user's own command (R6-8).
        // 奇数個のバックスラッシュで終わるコマンドは行継続が宙に浮いた状態になり、下で付け足す `;` が
        // エスケープされてリテラルの引数になってしまう（`ls \` が `ls ';'` として実行される）。
        // 先に継続を閉じ、終端記号がユーザー自身のコマンドを終わらせるようにする（R6-8）。
        const trailingBackslashes = /\\+$/.exec(command)?.[0].length ?? 0;
        if (trailingBackslashes % 2 === 1) {
          command += '\n';
        }
        // Ensure command ends with a separator before adding our own.
        // 独自の処理を追加する前に、コマンドが区切り文字で終わるようにする。
        if (!command.endsWith(';') && !command.endsWith('&')) {
          command += ';';
        }
        // The brace group closes on its own line: a one-line `{ ... #comment; };`
        // lets a trailing comment swallow the wrapper tail and the shell dies
        // on a syntax error before the user's command runs at all.
        // ブレースグループは独立した行で閉じる。1 行の `{ ... #comment; };` だと、末尾のコメントが
        // ラッパーの後半を飲み込み、ユーザーのコマンドが実行される前にシェルが構文エラーで終了してしまう。
        // 【補足】最終形: `{ <ユーザーのコマンド>\n}; __code=$?; pwd > "<一時ファイル>"; exit $__code`
        // ユーザーのコマンドの終了コードを保持したまま、最後に pwd を一時ファイルへ書き出す。
        commandToExecute = `{ ${command}\n}; __code=$?; pwd > "${pwdFilePath}"; exit $__code`;
      }

      // 【補足】実際の実行処理。Promise のコンストラクタから resolve を受け取り、
      // 成功・失敗いずれの場合も cleanupShellCommand 内で resolve する（Promise は決して reject しない）。
      const executeCommand = async (
        resolve: (value: void | PromiseLike<void>) => void,
      ) => {
        let lastUpdateTime = Date.now();
        let cumulativeStdout: string | AnsiOutput = '';
        let isBinaryStream = false;
        let binaryBytesReceived = 0;

        const initialToolDisplay: IndividualToolCallDisplay = {
          callId,
          name: SHELL_COMMAND_NAME,
          description: rawQuery,
          status: ToolCallStatus.Executing,
          resultDisplay: '',
          confirmationDetails: undefined,
        };

        setPendingHistoryItem({
          type: 'tool_group',
          tools: [initialToolDisplay],
          isUserInitiated: true,
        });

        let executionPid: number | undefined;

        const abortHandler = () => {
          onDebugMessage(
            `Aborting shell command (PID: ${executionPid ?? 'unknown'})`,
          );
        };
        abortSignal.addEventListener('abort', abortHandler, { once: true });

        onDebugMessage(`Executing in ${targetDir}: ${commandToExecute}`);

        // 【補足】後始末: abort リスナー解除、pwd 一時ファイル削除、PTY 状態とフォーカスの解除、Promise の解決。
        const cleanupShellCommand = () => {
          abortSignal.removeEventListener('abort', abortHandler);
          if (pwdFilePath && fs.existsSync(pwdFilePath)) {
            fs.unlinkSync(pwdFilePath);
          }
          setActiveShellPtyId(null);
          setShellInputFocused(false);
          resolve();
        };

        try {
          const activeTheme = themeManager.getActiveTheme();
          const shellExecutionConfig = {
            ...config.getShellExecutionConfig(),
            terminalWidth,
            terminalHeight,
            defaultFg: activeTheme.colors.Foreground,
            defaultBg: activeTheme.colors.Background,
          };

          const { pid, result } = await executeRuntimeShell(
            config,
            commandToExecute,
            targetDir,
            // 【補足】出力イベントのコールバック。'data'（テキスト出力）/ 'binary_detected'（バイナリ検出）/
            // 'binary_progress'（バイナリ受信量）の 3 種類を受け取り、表示用の出力を更新する。
            (event) => {
              let shouldUpdate = false;
              switch (event.type) {
                case 'data':
                  // Do not process text data if we've already switched to binary mode.
                  // すでにバイナリモードに切り替わっていればテキストデータは処理しない。
                  if (isBinaryStream) break;
                  // PTY provides the full screen state, so we just replace.
                  // Child process provides chunks, so we append.
                  // PTY は画面全体の状態を渡すので置き換える。
                  // child_process は断片（チャンク）を渡すので追記する。
                  if (config.getShouldUseNodePtyShell()) {
                    cumulativeStdout = event.chunk;
                    shouldUpdate = true;
                  } else if (
                    typeof event.chunk === 'string' &&
                    typeof cumulativeStdout === 'string'
                  ) {
                    cumulativeStdout += event.chunk;
                  }
                  break;
                case 'binary_detected':
                  isBinaryStream = true;
                  // Force an immediate UI update to show the binary detection message.
                  // バイナリ検出メッセージを表示するため、UI を即座に強制更新する。
                  shouldUpdate = true;
                  break;
                case 'binary_progress':
                  isBinaryStream = true;
                  binaryBytesReceived = event.bytesReceived;
                  break;
                default: {
                  throw new Error('An unhandled ShellOutputEvent was found.');
                }
              }

              // Compute the display string based on the *current* state.
              // *現在の* 状態に基づいて表示文字列を計算する。
              let currentDisplayOutput: string | AnsiOutput;
              if (isBinaryStream) {
                if (binaryBytesReceived > 0) {
                  currentDisplayOutput = `[Receiving binary output... ${formatMemoryUsage(
                    binaryBytesReceived,
                  )} received]`;
                } else {
                  currentDisplayOutput =
                    '[Binary output detected. Halting stream...]';
                }
              } else {
                currentDisplayOutput = cumulativeStdout;
              }

              // Throttle pending UI updates, but allow forced updates.
              // pending の UI 更新は間引く（スロットリング）が、強制更新は許可する。
              // 【補足】OUTPUT_UPDATE_INTERVAL_MS（1 秒）より短い間隔の更新は捨て、React の再描画負荷を抑える。
              // setPendingHistoryItem に関数を渡すのは、最新の state を元に不変（immutable）に更新するため。
              if (
                shouldUpdate ||
                Date.now() - lastUpdateTime > OUTPUT_UPDATE_INTERVAL_MS
              ) {
                setPendingHistoryItem((prevItem) => {
                  if (prevItem?.type === 'tool_group') {
                    return {
                      ...prevItem,
                      tools: prevItem.tools.map((tool) =>
                        tool.callId === callId
                          ? {
                              ...tool,
                              resultDisplay:
                                typeof currentDisplayOutput === 'string'
                                  ? compactToolResultDisplayForHistory(
                                      currentDisplayOutput,
                                    )
                                  : compactToolResultDisplayForHistory({
                                      ansiOutput: currentDisplayOutput,
                                    }),
                            }
                          : tool,
                      ),
                    };
                  }
                  return prevItem;
                });
                lastUpdateTime = Date.now();
              }
            },
            abortSignal,
            config.getShouldUseNodePtyShell(),
            shellExecutionConfig,
          );

          debugLogger.debug(terminalHeight, terminalWidth);

          // 【補足】プロセス ID（pid）が得られた場合は記録し、ツール表示に ptyId として付ける
          // （UI がこの ptyId を見て、キー入力を PTY に転送する入力欄を表示する）。
          executionPid = pid;
          if (pid) {
            setActiveShellPtyId(pid);
            setPendingHistoryItem((prevItem) => {
              if (prevItem?.type === 'tool_group') {
                return {
                  ...prevItem,
                  tools: prevItem.tools.map((tool) =>
                    tool.callId === callId ? { ...tool, ptyId: pid } : tool,
                  ),
                };
              }
              return prevItem;
            });
          }

          // 【補足】result はコマンド終了時に解決する Promise。ここでは await せずに then/catch/finally で
          // 処理し、終了状態（エラー / キャンセル / シグナル終了 / 非 0 終了コード）に応じて
          // 最終ステータスとメッセージを決める。
          result
            .then((result: ShellExecutionResult) => {
              setPendingHistoryItem(null);

              let mainContent: string;

              if (isBinary(result.rawOutput)) {
                mainContent =
                  '[Command produced binary output, which is not shown.]';
              } else {
                mainContent =
                  result.output.trim() || '(Command produced no output)';
              }

              let finalOutput = mainContent;
              let finalStatus = ToolCallStatus.Success;

              if (result.error) {
                finalStatus = ToolCallStatus.Error;
                finalOutput = `${result.error.message}\n${finalOutput}`;
              } else if (result.aborted) {
                finalStatus = ToolCallStatus.Canceled;
                finalOutput = `Command was cancelled.\n${finalOutput}`;
              } else if (isSignalTermination(result.signal)) {
                finalStatus = ToolCallStatus.Error;
                finalOutput = `Command terminated by signal: ${result.signal}.\n${finalOutput}`;
              } else if (result.exitCode !== 0) {
                finalStatus = ToolCallStatus.Error;
                finalOutput = `Command exited with code ${result.exitCode}.\n${finalOutput}`;
              }

              // 【補足】ラッパーが書き出した最終ディレクトリが元と違えば、シェルモードは状態を保持しない
              // （cd は次に引き継がれない）旨の警告を先頭に付ける。
              if (pwdFilePath && fs.existsSync(pwdFilePath)) {
                const finalPwd = fs.readFileSync(pwdFilePath, 'utf8').trim();
                if (finalPwd && finalPwd !== targetDir) {
                  const warning = `WARNING: shell mode is stateless; the directory change to '${finalPwd}' will not persist.`;
                  finalOutput = `${warning}\n\n${finalOutput}`;
                }
              }

              const finalToolDisplay: IndividualToolCallDisplay = {
                ...initialToolDisplay,
                status: finalStatus,
                resultDisplay: compactToolResultDisplayForHistory(finalOutput),
              };

              // Add the compacted, contextual result to the local UI history.
              // 圧縮した、文脈付きの結果をローカルの UI 履歴に追加する。
              addItemToHistory(
                {
                  type: 'tool_group',
                  tools: [finalToolDisplay],
                  isUserInitiated: true,
                } as HistoryItemWithoutId,
                userMessageTimestamp,
              );

              // Keep the existing LLM history behavior unchanged.
              // LLM 履歴への追加は従来の挙動のまま維持する。
              addShellCommandToLlmHistory(llmClient, rawQuery, finalOutput);
            })
            .catch((err) => {
              setPendingHistoryItem(null);
              const errorMessage =
                err instanceof Error ? err.message : String(err);
              addItemToHistory(
                {
                  type: 'error',
                  text: `An unexpected error occurred: ${errorMessage}`,
                },
                userMessageTimestamp,
              );
            })
            .finally(() => {
              cleanupShellCommand();
            });
        } catch (err) {
          // This block handles synchronous errors from `execute`
          // このブロックは `execute` の同期的なエラーを処理する
          // 【補足】実際には executeRuntimeShell の await で発生した例外（起動失敗など）もここで捕捉される。
          setPendingHistoryItem(null);
          const errorMessage = err instanceof Error ? err.message : String(err);
          addItemToHistory(
            {
              type: 'error',
              text: `An unexpected error occurred: ${errorMessage}`,
            },
            userMessageTimestamp,
          );

          cleanupShellCommand();
        }
      };

      // 【補足】実行完了を表す Promise を作って onExec に渡す（呼び出し側はこれで「実行中」状態を管理する）。
      // handleShellCommand 自体は実行完了を待たずに即座に true を返す。
      const execPromise = new Promise<void>((resolve) => {
        executeCommand(resolve);
      });

      onExec(execPromise);
      return true;
    },
    [
      config,
      onDebugMessage,
      addItemToHistory,
      setPendingHistoryItem,
      onExec,
      llmClient,
      setShellInputFocused,
      terminalHeight,
      terminalWidth,
    ],
  );

  return { handleShellCommand, activeShellPtyId };
};
