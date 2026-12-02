/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import * as fs from 'node:fs/promises';
import {
  createDebugLogger,
  isNodeError,
  Storage,
} from '@qwen-code/qwen-code-core';
import {
  appendShellHistoryFile,
  parseShellHistoryText,
  SHELL_HISTORY_MAX_ENTRIES,
} from '../../utils/shell-history-file.js';
import { registerCleanup } from '../../utils/cleanup.js';

// 【補足】このファイルの役割: 入力欄のシェルモード（`!` で始めるシェルコマンド入力）用の
// コマンド履歴を管理する React フック useShellHistory を提供する。
// - 呼び出し元: packages/cli/src/ui/components/InputPrompt.tsx、
//   packages/cli/src/ui/opentui/input-prompt.tsx（上下キーで過去コマンドを呼び出す）。
// - 履歴はプロジェクトごとの一時ディレクトリ内のファイル（Storage.getHistoryFilePath()、
//   packages/core/src/config/storage.ts の `<projectTempDir>/shell_history`）に永続化される。
// - ファイル形式のパース・追記は packages/cli/src/utils/shell-history-file.ts に委譲している。
// - 書き込みは非同期で直列化（ファイルごとの Promise チェーン）し、プロセス終了時に
//   未完了の書き込みを待つ仕組み（registerCleanup）を持つ。

// 【補足】まだ完了していない履歴書き込み Promise の集合（モジュールスコープ＝全フックで共有）。
// unregisterExitDrain は「終了時に書き込み完了を待つ」クリーンアップ登録を解除する関数。
const pendingShellHistoryWrites = new Set<Promise<void>>();
let unregisterExitDrain: (() => void) | undefined;

// 【補足】書き込み Promise を追跡対象に加える。未完了の書き込みが 0 件→1 件になる瞬間にだけ、
// packages/cli/src/utils/cleanup.ts の registerCleanup() で終了時処理を登録する。
// これにより CLI 終了（/quit 等）時に履歴の追記が途中で切れるのを防ぐ。
function trackShellHistoryWrite(write: Promise<void>): void {
  if (pendingShellHistoryWrites.size === 0) {
    unregisterExitDrain = registerCleanup(async () => {
      // Include writes that arrive while the exit drain is already active.
      // 終了時の待機（drain）がすでに始まった後に到着した書き込みも含めて待つ。
      // 【補足】そのため 1 回の Promise.all で終わらず、集合が空になるまでループする。
      while (pendingShellHistoryWrites.size > 0) {
        await Promise.all([...pendingShellHistoryWrites]);
      }
    });
  }
  pendingShellHistoryWrites.add(write);
}

const MAX_HISTORY_LENGTH = SHELL_HISTORY_MAX_ENTRIES;
const debugLogger = createDebugLogger('SHELL_HISTORY');

// 【補足】フックの戻り値。history は新しい順（index 0 が最新）の配列。
// getPreviousCommand/getNextCommand は上/下キーでの履歴移動に対応する。
export interface UseShellHistoryReturn {
  history: string[];
  addCommandToHistory: (command: string) => void;
  getPreviousCommand: () => string | null;
  getNextCommand: () => string | null;
  resetHistoryPosition: () => void;
}

// 【補足】呼び出し側から Storage が渡されなければ projectRoot から新規に作る。
async function getHistoryFilePath(
  projectRoot: string,
  configStorage?: Storage,
): Promise<string> {
  const storage = configStorage ?? new Storage(projectRoot);
  return storage.getHistoryFilePath();
}

// Handle multiline commands
// 複数行のコマンドを扱う
// 【補足】複数行コマンドの復元は parseShellHistoryText() が担当する。ファイルが存在しない
// （ENOENT＝初回起動）場合は空履歴、その他の読み込みエラーはログだけ出して空履歴とする。
async function readHistoryFile(filePath: string): Promise<string[]> {
  try {
    const text = await fs.readFile(filePath, 'utf-8');
    return parseShellHistoryText(text);
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') return [];
    debugLogger.error('Error reading history:', err);
    return [];
  }
}

// 【補足】1 コマンドをファイル末尾に追記する。失敗してもログのみで例外は投げない
// （履歴保存の失敗で入力操作を止めないため）。
async function writeHistoryFile(filePath: string, command: string) {
  try {
    await appendShellHistoryFile(filePath, command);
  } catch (error) {
    debugLogger.error('Error writing shell history:', error);
  }
}

export function useShellHistory(
  projectRoot: string,
  storage?: Storage,
): UseShellHistoryReturn {
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [historyFilePath, setHistoryFilePath] = useState<string | null>(null);
  // 【補足】historyIndex: -1 は「履歴を辿っていない（現在の入力）」状態。0 以上は history の位置。
  // writeQueuesRef: ファイルパス → 最後に積んだ書き込み Promise。useRef なので再レンダリングでも
  // 同じ Map を保持し、変更しても再レンダリングは起きない。
  const writeQueuesRef = useRef(new Map<string, Promise<void>>());

  // 【補足】マウント時（および projectRoot/storage 変更時）に履歴ファイルを非同期で読み込む。
  // cancelled フラグは、読み込み完了前にアンマウント/再実行された場合に古い結果で
  // state を上書きしないためのもの（非同期 useEffect の定石）。
  useEffect(() => {
    let cancelled = false;

    async function loadHistory() {
      const filePath = await getHistoryFilePath(projectRoot, storage);
      if (cancelled) return;
      setHistoryFilePath(filePath);
      const loadedHistory = await readHistoryFile(filePath);
      if (!cancelled) {
        setHistory(loadedHistory.reverse()); // Newest first （新しい順にする）
      }
    }
    loadHistory();

    return () => {
      cancelled = true;
    };
  }, [projectRoot, storage]);

  // 【補足】コマンドを履歴に追加する処理:
  // 1. 空白のみ、または履歴ファイルパス未確定（読み込み前）なら何もしない。
  // 2. 同じコマンドの既存エントリを除いて先頭に追加し、最大件数で切り詰める（重複排除）。
  // 3. ファイル追記は、同じファイルへの前回の書き込み Promise の後ろに連結して直列化する
  //    （`previous.then(write, write)` で前回が失敗しても次を実行する）。
  // 4. 完了後の cleanup で、キュー末尾が自分ならキューを空にし、追跡集合から外す。
  //    未完了が 0 件になれば終了時処理の登録も解除する。
  // 5. 履歴位置を -1（現在の入力）に戻す。
  const addCommandToHistory = useCallback(
    (command: string) => {
      if (!command.trim() || !historyFilePath) {
        return;
      }
      const newHistory = [command, ...history.filter((c) => c !== command)]
        .slice(0, MAX_HISTORY_LENGTH)
        .filter(Boolean);
      setHistory(newHistory);
      const queues = writeQueuesRef.current;
      const previous = queues.get(historyFilePath) ?? Promise.resolve();
      const write = () => writeHistoryFile(historyFilePath, command);
      const next = previous.then(write, write);
      queues.set(historyFilePath, next);
      trackShellHistoryWrite(next);
      const cleanup = () => {
        if (queues.get(historyFilePath) === next) {
          queues.delete(historyFilePath);
        }
        pendingShellHistoryWrites.delete(next);
        if (pendingShellHistoryWrites.size === 0) {
          unregisterExitDrain?.();
          unregisterExitDrain = undefined;
        }
      };
      void next.then(cleanup, cleanup);
      setHistoryIndex(-1);
    },
    [history, historyFilePath],
  );

  // 【補足】上キー: 1 つ古いコマンドへ移動（最古で止まる）。履歴が空なら null。
  const getPreviousCommand = useCallback(() => {
    if (history.length === 0) {
      return null;
    }
    const newIndex = Math.min(historyIndex + 1, history.length - 1);
    setHistoryIndex(newIndex);
    return history[newIndex] ?? null;
  }, [history, historyIndex]);

  // 【補足】下キー: 1 つ新しいコマンドへ移動。履歴を辿っていなければ null、
  // 最新を越えたら空文字（入力欄を空に戻す）を返す。
  const getNextCommand = useCallback(() => {
    if (historyIndex < 0) {
      return null;
    }
    const newIndex = historyIndex - 1;
    setHistoryIndex(newIndex);
    if (newIndex < 0) {
      return '';
    }
    return history[newIndex] ?? null;
  }, [history, historyIndex]);

  const resetHistoryPosition = useCallback(() => {
    setHistoryIndex(-1);
  }, []);

  return {
    history,
    addCommandToHistory,
    getPreviousCommand,
    getNextCommand,
    resetHistoryPosition,
  };
}
