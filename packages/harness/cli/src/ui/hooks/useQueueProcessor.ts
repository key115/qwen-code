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
// 【補足】このファイルの役割: モデル応答中にユーザーが打ち込んだ入力や、バックグラウンドタスクの完了通知などを
// 「コマンドキュー」に溜めておき、モデルが手すき（Idle）になった時点で順に流し込むフック。
// - 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx（isReady には「設定初期化済みかつ MCP 準備完了」等を渡す）。
// - キュー本体と取り出し処理（processQueueIfReady）はコア側 packages/harness/core/src/services/queueProcessor.ts にあり、
//   このフックは「いつ処理を起動するか」の判定だけを担う。
// - QueryGuard は「いまモデルへの問い合わせが進行中か」を管理する排他制御オブジェクト（Java の Lock に近い役割）。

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

  // 【補足】処理を起動する条件は 3 つ: (1) 外部の準備が完了（isReady）、(2) 問い合わせが進行中でない、
  // (3) キューが空でない。待たされている理由はデバッグログに残し、詰まりの調査に使えるようにしている。
  // キューのスナップショットや QueryGuard の状態が変わるたびにこの effect が再評価される。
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
