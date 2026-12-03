/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Queue processor — unified dispatcher for the command queue.
 *
 * - Slash commands and bash-mode commands are processed one at a time
 * - Other commands are batched by same commandMode
 * - Main-thread filter skips sub-agent commands
 *
 * 日本語
 * キュー処理（Queue processor）— コマンドキューを一元的に捌くディスパッチャ。
 *
 * - スラッシュコマンドと bash モードのコマンドは 1 件ずつ処理する
 * - それ以外のコマンドは同じ commandMode のものをまとめて（バッチで）処理する
 * - メインスレッド用フィルタにより、サブエージェント宛てのコマンドはスキップする
 */

// 【補足】このファイルの役割: ユーザーが「LLM の応答中に打ち込んだ入力」などを溜めておくコマンドキュー
// （packages/harness/core/src/services/messageQueueManager.ts）から、次に実行すべきものを取り出して
// 実行関数（executeInput）へ渡す。
// - 主な呼び出し元: packages/harness/cli/src/ui/hooks/useQueueProcessor.ts（TUI がアイドルになるたびに呼ぶ）。
// - 二重実行防止には QueryGuard（./QueryGuard.ts）を使う。React の state 更新は遅延するため、
//   「取り出し → 非同期でクエリ開始」までの隙間を QueryGuard の予約（reserve）で同期的に塞ぐ。
// - 1 回の呼び出しで処理するのは 1 単位（単発コマンド 1 件 or 同モードのバッチ 1 つ）だけ。
//   キューが空になるまで繰り返し呼ぶのは呼び出し側の責任。

import type { QueuedCommand } from '../input/types.js';
import type { QueryGuard } from './QueryGuard.js';
import {
  clearInFlightDrainBatch,
  dequeue,
  dequeueAllMatching,
  isSlashCommand,
  peek,
  setInFlightDrainBatch,
} from './messageQueueManager.js';
import { runLogger } from '../utils/runLogger.js';
import { runWithoutAgentContext } from '../utils/agentContext.js';

export interface ProcessQueueParams {
  executeInput: (commands: QueuedCommand[]) => Promise<void>;
  queryGuard: QueryGuard;
}

export interface ProcessQueueResult {
  processed: boolean;
}

/**
 * Processes commands from the queue.
 *
 * Slash commands (starting with '/') and bash-mode commands are processed
 * one at a time so each goes through the executeInput path individually.
 * Other non-slash commands are batched: all items with the same commandMode
 * as the highest-priority item are drained at once and passed as a single
 * array to executeInput. Different modes (e.g. prompt vs task-notification)
 * are never mixed because they are treated differently downstream.
 *
 * The caller is responsible for ensuring no query is currently running
 * and for calling this function again after each command completes
 * until the queue is empty.
 *
 * 日本語
 * キューからコマンドを取り出して処理する。
 *
 * スラッシュコマンド（'/' で始まる）と bash モードのコマンドは 1 件ずつ処理し、
 * それぞれが個別に executeInput を通るようにする。
 * それ以外のコマンドはまとめて処理する: 最優先の項目と同じ commandMode を持つ項目を一度に
 * すべて取り出し、1 つの配列として executeInput に渡す。モードが異なるもの
 * （例: 通常プロンプトとタスク通知 task-notification）は後段で扱いが違うため、決して混ぜない。
 *
 * 呼び出し側は「現在クエリが実行中でないこと」を保証し、各コマンドの完了後に
 * キューが空になるまでこの関数を再度呼び出す責任を負う。
 *
 * 【補足】戻り値 processed は「今回何かをディスパッチしたか」。false ならキューが空
 * （またはガードが予約できなかった）ので、呼び出し側はそれ以上ループしなくてよい。
 */
export function processQueueIfReady({
  executeInput,
  queryGuard,
}: ProcessQueueParams): ProcessQueueResult {
  // Reserve synchronously before dequeueing. React state updates lag behind
  // this call, so the guard owns the dequeue -> async query handoff gap.
  // 取り出し（dequeue）の前に同期的に予約する。React の state 更新はこの呼び出しより遅れて
  // 反映されるため、「取り出し → 非同期クエリ開始」の受け渡しの隙間はガードが管理する。
  // 【補足】reserve() は idle → dispatching へ遷移させる。既に実行中/予約中なら false が返り、
  // 何もせず終わる（二重送信の防止）。
  if (!queryGuard.reserve()) {
    return { processed: false };
  }

  // 【補足】取り出すものが無かった場合に予約を取り消して idle に戻すヘルパー。
  // これを忘れると dispatching のまま固まり、以後キューが一切処理されなくなる。
  const cancelReservation = (): ProcessQueueResult => {
    queryGuard.cancelReservation();
    return { processed: false };
  };

  const dispatch = (commands: QueuedCommand[]): ProcessQueueResult => {
    // 【補足】実行中のバッチを記録しておく（キャンセル操作時に「今まさに処理中のコマンド」を
    // 特定するため。messageQueueManager.ts 側で参照される）。
    setInFlightDrainBatch(commands);
    // A teammate can enqueue a continuation for the main loop from inside its
    // own async context. Detach before starting the main turn so caller
    // identity and all derived attribution remain owned by the main session.
    //
    // 日本語
    // チームメイト（別エージェント）は自分の非同期コンテキスト内からメインループ向けの続きを
    // キューに積むことがある。メインのターンを始める前にそのコンテキストから切り離し、
    // 呼び出し元の識別情報やそこから導かれる帰属（attribution）がメインセッションのものになるようにする。
    // 【補足】agentContext は Node.js の AsyncLocalStorage（Java の ThreadLocal に近いが、
    // async/await の継続にも引き継がれる）で実装されている。切り離さないとメインのターンが
    // サブエージェントの実行として誤って記録される。
    runWithoutAgentContext(() => {
      // 【補足】void は「Promise を待たずに投げっぱなしにする」ことを明示する書き方。
      // 完了（成功・失敗とも）時に finally で後片付けをする。
      void executeInput(commands).finally(() => {
        clearInFlightDrainBatch(commands);
        // No-op once the reservation has transitioned to a running query. （予約が既に実行中クエリへ遷移していれば何もしない）
        queryGuard.cancelReservation();
      });
    });
    return { processed: true };
  };

  // Main-thread filter: skip anything addressed to a subagent.
  // メインスレッド用フィルタ: サブエージェント宛てのものはスキップする。
  // 【補足】targetAgentId が設定されたコマンドはサブエージェント側の処理系が拾う。
  const isMainThread = (cmd: QueuedCommand): boolean =>
    cmd.targetAgentId === undefined;

  const next = peek(isMainThread);
  if (!next) {
    return cancelReservation();
  }

  runLogger.debug(
    `[QueueProcessor] processQueueIfReady: next.commandMode=${next.commandMode}, ` +
      `next.priority=${next.priority}, prompt=${typeof next.prompt === 'string' ? next.prompt.slice(0, 80) : '[ContentBlock]'}`,
  );

  // Slash commands and bash-mode commands are processed individually.
  // スラッシュコマンドと bash モードのコマンドは個別に処理する。
  // 【補足】peek() は最優先の項目を「覗くだけ」で取り出さない。種類を見て処理方針を決めてから
  // dequeue() で実際に取り出す。
  if (isSlashCommand(next) || next.commandMode === 'bash') {
    const cmd = dequeue(isMainThread);
    if (!cmd) return cancelReservation();
    runLogger.debug(
      `[QueueProcessor] dispatching single: commandMode=${cmd.commandMode}`,
    );
    return dispatch([cmd]);
  }

  // Drain all non-slash-command items with the same mode at once.
  // スラッシュコマンド以外で同じモードの項目を一度にすべて取り出す。
  // 【補足】例: 応答中にユーザーが 3 回プロンプトを打った場合、3 件をまとめて 1 ターンとして
  // LLM に送る（3 回別々に往復するより効率的で、文脈もまとまる）。
  const targetMode = next.commandMode;
  const commands = dequeueAllMatching(
    (cmd) =>
      isMainThread(cmd) &&
      !isSlashCommand(cmd) &&
      cmd.commandMode === targetMode,
  );
  if (commands.length === 0) {
    return cancelReservation();
  }

  runLogger.debug(
    `[QueueProcessor] dispatching batch: commandMode=${targetMode}, count=${commands.length}`,
  );
  return dispatch(commands);
}
