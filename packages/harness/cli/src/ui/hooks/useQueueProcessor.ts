/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * React hook that processes queued commands when conditions are met.
 *
 * Uses a single unified command queue
 * (module-level store) and QueryGuard for concurrency control. Priority
 * determines processing order: 'now' > 'next' (user input) > 'later'
 * (task notifications).
 *
 * Processing triggers when:
 * - No query active (queryGuard — reactive via useSyncExternalStore)
 * - Queue has items
 */
// 条件がそろうと待機中のコマンドを処理する React フック。
// モジュール単位の共通キューと並行制御用の QueryGuard を使う。
// now、ユーザー入力の next、タスク通知の later の順に優先する。
// useSyncExternalStore で監視する queryGuard に進行中の問い合わせがなく、キューに項目があれば処理する。

import { useEffect, useSyncExternalStore } from 'react';
import {
  subscribeToCommandQueue,
  getCommandQueueSnapshot,
  processQueueIfReady,
  runLogger,
  type QueuedCommand,
  type QueryGuard,
} from '@qwen-code/core';

export interface UseQueueProcessorParams {
  /**
   * Callback to execute queued commands.
   * Each call receives an array of commands (batched by same commandMode).
   */
  // 待機中のコマンドを実行するコールバック。
  // 一度の呼び出しには同じ commandMode のコマンドを配列にまとめて渡す。
  executeQueuedInput: (commands: QueuedCommand[]) => Promise<void>;

  /**
   * QueryGuard instance for concurrency control.
   * When active (dispatching or running), the processor defers.
   */
  // 並行制御を行う QueryGuard。
  // ディスパッチ中または実行中なら処理を延期する。
  queryGuard: QueryGuard;

  /**
   * External readiness gate (e.g. config initialized AND MCP servers ready).
   * When false, the processor defers even if the queue has items.
   */
  // 設定の初期化と MCP サーバーの準備完了など、外部の準備条件。
  // false ならキューに項目があっても待機する。
  isReady: boolean;
}

/**
 * Processes queued commands when the model is idle.
 *
 * Processing triggers when:
 * - `queryGuard.isActive` is false
 * - Queue has items
 *
 * Slash commands and bash-mode commands are processed one at a time.
 * Other commands are batched by same commandMode.
 */
// モデルが待機中で queryGuard.isActive が false、かつキューに項目があればコマンドを処理する。
// スラッシュコマンドと bash モードのコマンドは一つずつ、それ以外は同じ commandMode でまとめて扱う。
export function useQueueProcessor({
  executeQueuedInput,
  queryGuard,
  isReady,
}: UseQueueProcessorParams): void {
  // Subscribe to the query guard. Re-renders when a query starts or ends.
  // 問い合わせの開始と終了で再描画するよう QueryGuard を購読する。
  const isQueryActive = useSyncExternalStore(
    queryGuard.subscribe,
    queryGuard.getSnapshot,
  );

  // Subscribe to the unified command queue via useSyncExternalStore.
  // useSyncExternalStore を使って共通のコマンドキューを購読する。
  const queueSnapshot = useSyncExternalStore(
    subscribeToCommandQueue,
    getCommandQueueSnapshot,
  );

  useEffect(() => {
    if (!isReady) {
      if (queueSnapshot.length > 0) {
        runLogger.debug(
          `[useQueueProcessor] blocked: isReady=false, queueLen=${queueSnapshot.length}`,
        );
      }
      return;
    }
    if (isQueryActive) {
      if (queueSnapshot.length > 0) {
        runLogger.debug(
          `[useQueueProcessor] blocked: isQueryActive=true, queueLen=${queueSnapshot.length}`,
        );
      }
      return;
    }
    if (queueSnapshot.length === 0) return;

    runLogger.debug(
      `[useQueueProcessor] processing: queueLen=${queueSnapshot.length}, ` +
        `modes=${queueSnapshot.map((c) => c.commandMode).join(',')}`,
    );
    processQueueIfReady({
      executeInput: executeQueuedInput,
      queryGuard,
    });
  }, [
    queueSnapshot,
    isQueryActive,
    executeQueuedInput,
    isReady,
    queryGuard,
  ]);
}
