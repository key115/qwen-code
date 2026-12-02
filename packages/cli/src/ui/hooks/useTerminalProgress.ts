/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useCallback } from 'react';
import { useStdout } from 'ink';
import { StreamingState } from '../types.js';
import {
  OSC_PREFIX,
  BEL,
  wrapForMultiplexer,
  detectTerminal,
} from '../../utils/osc.js';

// 【補足】このファイルの役割: ツール実行中に端末のタブ/タイトルバーへ「処理中」の進捗表示
// （OSC 9;4 シーケンス）を出し、アイドルになったら消すフック。
// 呼び出し元: ui/AppContainer.tsx の useTerminalProgress(streamingState, hasExecutingTool)。
// シーケンス定数や端末判定は utils/osc.ts を利用する。

/**
 * OSC 9;4 progress sequences for terminal tab/title bar progress.
 * Supported terminals: iTerm2 3.6.6+, Ghostty 1.2.0+, ConEmu,
 * Windows Terminal 1.6+.
 * @see https://iterm2.com/documentation-escape-codes.html
 * @see https://learn.microsoft.com/en-us/windows/terminal/tutorials/progress-bar-sequences
 *
 * 日本語
 * 端末のタブ/タイトルバーに進捗を表示する OSC 9;4 シーケンス。
 * 対応端末: iTerm2 3.6.6 以降、Ghostty 1.2.0 以降、ConEmu、Windows Terminal 1.6 以降。
 * 【補足】`9;4;0` は進捗表示の解除、`9;4;3` は不確定（indeterminate、進み具合不明のスピナー）表示。
 */
const PROGRESS_CLEAR = wrapForMultiplexer(`${OSC_PREFIX}9;4;0;${BEL}`);
const PROGRESS_INDETERMINATE = wrapForMultiplexer(`${OSC_PREFIX}9;4;3;;${BEL}`);

function isProgressBarSupported(): boolean {
  // Don't emit escape sequences when stdout is not a TTY (CI, piped output,
  // redirected to log files, etc.)
  // stdout が TTY でない場合（CI、パイプ出力、ログファイルへのリダイレクトなど）は
  // エスケープシーケンスを出力しない。
  // 【補足】以降は TERM_PROGRAM 由来の端末判定と、ConEmu / Windows Terminal が設定する環境変数で判定する。
  if (!process.stdout?.isTTY) return false;
  const term = detectTerminal();
  if (term === 'iTerm.app') return true;
  if (term === 'ghostty') return true;
  if (process.env['ConEmuPID']) return true;
  if (process.env['WT_SESSION']) return true;
  return false;
}

/**
 * Emits OSC 9;4 terminal progress bar sequences based on streaming state.
 * Shows an indeterminate progress spinner in the terminal tab when tools
 * are executing, and clears it when idle.
 *
 * 日本語
 * ストリーミング状態に応じて OSC 9;4 の端末進捗バーシーケンスを出力する。
 * ツール実行中は端末タブに不確定（indeterminate）の進捗スピナーを表示し、アイドル時に消す。
 * 【補足】Responding かつツール実行中 → 表示、Idle → 消去。それ以外（例: 確認待ち、ツール未実行の応答中）は
 * effect 本体では何も書かないが、依存値が変わるたびに直前の effect のクリーンアップが PROGRESS_CLEAR を
 * 書くため、結果として表示は消えた状態になる。
 */
export function useTerminalProgress(
  streamingState: StreamingState,
  hasToolExecuting: boolean,
): void {
  const { stdout } = useStdout();

  const writeProgress = useCallback(
    (seq: string) => {
      stdout?.write(seq);
    },
    [stdout],
  );

  useEffect(() => {
    if (!isProgressBarSupported()) return;

    if (streamingState === StreamingState.Responding && hasToolExecuting) {
      writeProgress(PROGRESS_INDETERMINATE);
    } else if (streamingState === StreamingState.Idle) {
      writeProgress(PROGRESS_CLEAR);
    }

    return () => {
      writeProgress(PROGRESS_CLEAR);
    };
  }, [streamingState, hasToolExecuting, writeProgress]);

  // Clear the progress bar on process exit so the terminal tab does not
  // stay stuck showing progress after qwen terminates. We deliberately
  // hook only 'exit' (not SIGINT/SIGTERM) to avoid swallowing those
  // signals — other parts of the CLI already own the signal-to-shutdown
  // path and will ultimately call process.exit(), at which point 'exit'
  // fires and this cleanup runs.
  // プロセス終了時に進捗バーを消し、qwen 終了後も端末タブに進捗が残り続けないようにする。
  // あえて 'exit' だけをフックし、SIGINT/SIGTERM はフックしない（それらのシグナルを横取りしないため）。
  // シグナル→終了処理の経路は CLI の別の箇所が担当しており、最終的に process.exit() を呼ぶので、
  // そのとき 'exit' が発火してこのクリーンアップが実行される。
  useEffect(() => {
    if (!isProgressBarSupported()) return;
    const clearOnExit = () => {
      stdout?.write(PROGRESS_CLEAR);
    };
    process.on('exit', clearOnExit);
    return () => {
      process.removeListener('exit', clearOnExit);
    };
  }, [stdout]);
}
