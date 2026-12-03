/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModelToolUseBlock } from '../../provider/event/modelCompleteEvent.js';
import type { QueryEvent } from '../../core/query-event.js';
import type { SystemMessage } from '../../protocol/transcript/message.js';
import { TASK_LIFECYCLE_SUBTYPES } from '../../protocol/transcript/message-utils.js';
import {
  drainSubagentSdkEvents,
  waitForSubagentSdkEvent,
} from '../../agents/subagent-sdk-events.js';

// 【補足】このファイルの役割: ツール実行（execution の Promise）の完了を待つ間に、サブエージェント
// （Agent ツールが起動した子エージェント）が発した SDK イベントを親のイベントストリームへ中継する。
// - 呼び出し元: streaming-tool-executor.ts（`yield* waitForExecutionWithSubagentEvents(...)`）。
// - これが無いと、子エージェントの進捗（assistant / user / stream_event やタスク開始・終了）が
//   ツール完了までまとめて届かず、UI や SDK 利用者がリアルタイムに進捗を見られない。
// - イベントのキューは packages/harness/core/src/agents/subagent-sdk-events.ts が管理する。

// 【補足】タスクのライフサイクル（開始・終了など）を表す system イベントかを判定する型ガード（type guard）。
// 戻り値型 `event is SystemMessage` により、true の分岐では event が SystemMessage 型として扱われる。
function isTaskSystemEvent(event: QueryEvent): event is SystemMessage {
  return event.type === 'system' && TASK_LIFECYCLE_SUBTYPES.has(event.subtype);
}

// 【補足】このバッチのツール呼び出しに属するイベントだけを選ぶ判定関数を作る。
// - assistant / user / stream_event: parent_tool_use_id がこのバッチのいずれかの tool_use id なら対象。
// - タスク system イベント: tool_use_id で判定。ただしセッション全体のスナップショットは別扱い。
// - それ以外は対象外（他のバッチや他のクエリのイベントを横取りしないため）。
function createSubagentEventMatcher(
  toolUseBlocks: ModelToolUseBlock[],
  includeSessionSnapshots: boolean,
): (event: QueryEvent) => boolean {
  const allowedToolUseIds = new Set(toolUseBlocks.map((block) => block.id));
  return (event: QueryEvent): boolean => {
    if (
      event.type === 'assistant' ||
      event.type === 'user' ||
      event.type === 'stream_event'
    ) {
      return (
        typeof event.parent_tool_use_id === 'string' &&
        allowedToolUseIds.has(event.parent_tool_use_id)
      );
    }

    if (isTaskSystemEvent(event)) {
      // Session-wide snapshots have no tool_use_id and belong to the root query.
      // Forward them alongside launches, without child queries taking them away.
      // セッション全体のスナップショットには tool_use_id が無く、ルートのクエリに属する。
      // 起動イベントと一緒に転送するが、子クエリに奪われないようにする（includeSessionSnapshots で制御）。
      if (event.subtype === 'background_tasks_changed') {
        return includeSessionSnapshots;
      }
      return (
        typeof event.tool_use_id === 'string' &&
        allowedToolUseIds.has(event.tool_use_id)
      );
    }

    return false;
  };
}

// 【補足】`async function*` は非同期ジェネレーター（async generator）。イベントを yield で 1 件ずつ返しつつ、
// 最後に execution の結果（型 T）を return する。呼び出し側は `yield*` で中継し、戻り値を受け取る。
// 処理の流れ（ループ 1 周ごと）:
// 1. 待機用の AbortController を作り、外部の signal が中断されたら待機も中断されるようにする。
// 2. 「次のサブエージェントイベント」と「ツール実行の完了」を Promise.race で競わせる。
// 3. イベントが先なら yield して次の周へ。待機が中断された（wait）なら溜まったイベントを吐き出して継続。
// 4. 実行完了が先なら、取りこぼしたイベントを回収・排出してから結果を返す（エラーなら throw）。
export async function* waitForExecutionWithSubagentEvents<T>(
  sessionId: string,
  toolUseBlocks: ModelToolUseBlock[],
  execution: Promise<T>,
  signal: AbortSignal,
  includeSessionSnapshots: boolean,
): AsyncGenerator<QueryEvent, T> {
  const matches = createSubagentEventMatcher(
    toolUseBlocks,
    includeSessionSnapshots,
  );

  // 【補足】成功・失敗の両方を値に変換しておく。こうすると Promise.race で reject による例外が飛ばず、
  // 後でイベント排出を済ませてから throw できる。
  const settled = execution.then(
    (value) => ({ kind: 'result' as const, value }),
    (error) => ({ kind: 'error' as const, error }),
  );
  let abortObserved = signal.aborted;

  for (;;) {
    const waitController = new AbortController();
    let abortWait: (() => void) | undefined;
    if (!abortObserved && signal.aborted) {
      abortObserved = true;
    }
    if (!abortObserved) {
      abortWait = () => waitController.abort();
      signal.addEventListener('abort', abortWait, { once: true });
    }

    const pendingEvent = waitForSubagentSdkEvent(
      sessionId,
      matches,
      waitController.signal,
    );
    const next = await Promise.race([
      pendingEvent.then((event) =>
        event ? { kind: 'event' as const, event } : { kind: 'wait' as const },
      ),
      settled,
    ]);
    if (abortWait) {
      signal.removeEventListener('abort', abortWait);
    }
    waitController.abort();

    if (next.kind === 'event') {
      yield next.event;
      continue;
    }

    if (next.kind === 'wait') {
      // Signal was aborted. Keep draining the already-started tool executor so
      // completed tool results are preserved and only unfinished calls become
      // cancelled results. The parent turn still stops after those results.
      // 中断シグナルが発火した。すでに開始したツール実行は最後まで待ち続け（排出し続け）、完了済みの結果は
      // 保持し、未完了の呼び出しだけをキャンセル結果にする。親ターンはそれらの結果の後で停止する。
      abortObserved = true;
      for (const pendingEvent of drainSubagentSdkEvents(sessionId, matches)) {
        yield pendingEvent;
      }
      continue;
    }

    // A background Agent can enqueue task_started and return its launch result
    // before this wait begins. waitForSubagentSdkEvent removes an immediately
    // available event from the queue. If the already-settled execution wins
    // Promise.race, recover that captured event before returning so it cannot
    // disappear between the queue and the SDK stream.
    // バックグラウンドの Agent は、この待機が始まる前に task_started をキューに入れて起動結果を返すことがある。
    // waitForSubagentSdkEvent は、すぐ取り出せるイベントがあればキューから取り除いてしまう。
    // もし決着済みの実行が Promise.race に勝った場合でも、戻る前にその取り出し済みイベントを回収して、
    // キューと SDK ストリームの間でイベントが消えないようにする。
    const capturedEvent = await pendingEvent;
    if (capturedEvent) {
      yield capturedEvent;
    }

    for (const pendingEvent of drainSubagentSdkEvents(sessionId, matches)) {
      yield pendingEvent;
    }

    if (next.kind === 'error') {
      throw next.error;
    }

    return next.value;
  }
}
