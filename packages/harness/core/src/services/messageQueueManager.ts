/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェントに渡す「コマンド」（ユーザー入力、バックグラウンドタスクの完了通知、
// 宙に浮いた権限確認など）を 1 本のキューで管理するモジュール。
// - キュー本体はモジュールスコープの変数（Java でいう static なシングルトン）で、React の状態とは独立している。
// - React 側（packages/harness/cli/src/ui/hooks/useUserMessageQueue.ts など）は useSyncExternalStore で購読し、
//   UI にキューの内容を表示する。
// - モデルが待機状態になると services/queueProcessor.ts がキューから取り出して次のターンとして実行する。
// - ターンの途中（ツール実行の合間など）では event-bus/llm/request-preparation-helpers.ts が
//   getMidTurnEligibleCommands() で取り出し、実行中の会話に差し込む（mid-turn drain）。
// - 「取り出したがまだ実行開始していないバッチ（in-flight batch）」もここで保持し、その間に届いた
//   キャンセル要求を取りこぼさないようにする。
import { backgroundContinuationRegistry } from '../tasks/background-continuation-registry.js';

/**
 * Unified message queue manager.
 *
 * - Module-level queue, independent of React state
 * - Priority-based dequeuing: 'now' > 'next' > 'later'
 * - React integration via subscribe/getSnapshot (useSyncExternalStore)
 * - Non-React code reads via getQueueLength/dequeue
 *
 * All commands — user input, task notifications, orphaned permissions — go
 * through this single queue. React consumers drain it when the model is idle.
 *
 * 日本語
 * 統合メッセージキュー・マネージャー。
 *
 * - モジュールレベルのキューで、React の状態から独立している
 * - 優先度順に取り出す: 'now' > 'next' > 'later'
 * - subscribe/getSnapshot による React 連携（useSyncExternalStore）
 * - React 以外のコードは getQueueLength/dequeue で読む
 *
 * すべてのコマンド（ユーザー入力、タスク通知、宙に浮いた権限確認）がこの単一キューを通る。
 * React のコンシューマーはモデルがアイドルのときにキューを取り出して処理する。
 */

import { runLogger } from '../utils/runLogger.js';
import { isSlashCommandStyleUserPromptText } from '../utils/commandStyleText.js';
import type {
  QueuedCommand,
  CommandMode,
  QueuePriority,
} from '../input/types.js';

// Re-export for convenience
// 利便性のための再エクスポート
// 【補足】`export type { ... }` は型だけを再エクスポートする構文。実行時の JavaScript には何も残らない。
export type { QueuedCommand, CommandMode, QueuePriority };

// 【補足】優先度を数値に変換する表。小さいほど優先度が高い。Record<K, V> は「キー K から値 V への
// マップ型」で、QueuePriority の全値を網羅していないとコンパイルエラーになる（列挙漏れ防止）。
const PRIORITY_ORDER: Record<QueuePriority, number> = {
  now: 0,
  next: 1,
  later: 2,
};

// ============================================================================
// Module-level queue
//
// 日本語
// モジュールレベルのキュー
// ============================================================================

// 【補足】commandQueue: キュー本体（到着順の配列）。commandQueueRevision: 変更のたびに増える版番号
// （呼び出し側が「前回見たときから変化したか」を判定するのに使う）。
const commandQueue: QueuedCommand[] = [];
let commandQueueRevision = 0;
/** Frozen snapshot -- recreated on every mutation for useSyncExternalStore. （凍結（freeze）したスナップショット。useSyncExternalStore のため、変更のたびに作り直す。） */
// 【補足】useSyncExternalStore は「同じ状態なら同じ参照を返す」ことを要求する。配列を毎回コピーして返すと
// 無限再レンダリングになるため、変更時だけ新しい凍結配列を作り、それ以外は同じ参照を返す。
let snapshot: readonly QueuedCommand[] = Object.freeze([]);
const listeners = new Set<() => void>();
/**
 * Commands already selected for the next turn but not yet committed to
 * execution. The batch stays observable to cancellation even when an idle
 * dispatcher has physically removed it from the queue.
 *
 * 日本語
 * 次のターン用に選ばれたが、まだ実行が確定していないコマンド群。アイドル時のディスパッチャーが
 * 物理的にキューから取り除いた後でも、このバッチはキャンセル処理から見える状態に保たれる。
 * 【補足】cancelEntireInFlightDrainBatch が true なら、バッチ全体を無条件に破棄する予約が入っている。
 */
let inFlightDrainBatch: readonly QueuedCommand[] | null = null;
let cancelEntireInFlightDrainBatch = false;
/**
 * UUIDs targeted after their command entered the in-flight batch.
 *
 * Once commands have been coalesced, only the representative command (the
 * last UUID-bearing command in the batch) can cancel execution, and it
 * cancels the entire batch. Markers for non-representative commands are
 * consumed as no-ops.
 *
 * 日本語
 * コマンドが実行中バッチ（in-flight batch）に入った後でキャンセル対象になった UUID の集合。
 *
 * コマンドが結合（coalesce）された後は、代表コマンド（バッチ内で UUID を持つ最後のコマンド）だけが
 * 実行をキャンセルでき、その場合はバッチ全体がキャンセルされる。代表以外のコマンドに対する
 * マーカーは何もせずに消費される。
 * 【補足】「結合」とは、キューに溜まった複数のユーザー入力を 1 回のターンにまとめて送ること。
 */
const cancelPendingUuids = new Set<string>();

// 【補足】continuationId は「バックグラウンド処理の結果がまだ消費されていない」ことを示す登録 ID
// （tasks/background-continuation-registry.ts）。これが残っている間はセッションを終了扱いにしない。
// consume: コマンドが実行に使われたので登録を消す。discard: コマンドが破棄されたので登録を消す
// （現実装では同じ処理だが、意味を区別するために関数を分けている）。
export function consumeCommandContinuations(
  commands: readonly QueuedCommand[],
): void {
  backgroundContinuationRegistry.consume(
    commands.flatMap((command) =>
      command.continuationId ? [command.continuationId] : [],
    ),
  );
}

export function discardCommandContinuations(
  commands: readonly QueuedCommand[],
): void {
  backgroundContinuationRegistry.discard(
    commands.flatMap((command) =>
      command.continuationId ? [command.continuationId] : [],
    ),
  );
}

// 【補足】スナップショットを作り直して全購読者に通知する。notifyQueueMutation は内容が変わったときに
// 版番号も進める版。recheckCommandQueue() は版番号を進めずに通知だけしたい場合に notifySubscribers を使う。
function notifySubscribers(): void {
  snapshot = Object.freeze([...commandQueue]);
  for (const listener of listeners) {
    listener();
  }
}

function notifyQueueMutation(): void {
  commandQueueRevision += 1;
  notifySubscribers();
}

// ============================================================================
// useSyncExternalStore interface
//
// 日本語
// useSyncExternalStore 用のインターフェース
// ============================================================================

/**
 * Subscribe to command queue changes.
 * Compatible with React's useSyncExternalStore.
 *
 * 日本語
 * コマンドキューの変更を購読する。React の useSyncExternalStore と互換。
 * 【補足】戻り値は購読解除関数（React がアンマウント時に呼ぶ）。
 */
export function subscribeToCommandQueue(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Get current snapshot of the command queue.
 * Compatible with React's useSyncExternalStore.
 *
 * 日本語
 * コマンドキューの現在のスナップショットを取得する。React の useSyncExternalStore と互換。
 */
export function getCommandQueueSnapshot(): readonly QueuedCommand[] {
  return snapshot;
}

// ============================================================================
// Read operations
//
// 日本語
// 読み取り操作
// ============================================================================

/**
 * Get a mutable copy of the current queue.
 * Use for one-off reads where you need the actual commands.
 *
 * 日本語
 * 現在のキューの変更可能なコピーを取得する。実際のコマンドが必要な単発の読み取りに使う。
 */
export function getCommandQueue(): QueuedCommand[] {
  return [...commandQueue];
}

/**
 * Get the current queue length without copying.
 *
 * 日本語
 * コピーせずに現在のキュー長を取得する。
 */
export function getCommandQueueLength(): number {
  return commandQueue.length;
}

export function getCommandQueueRevision(): number {
  return commandQueueRevision;
}

/**
 * Check if there are commands in the queue.
 *
 * 日本語
 * キューにコマンドがあるか確認する。
 */
export function hasCommandsInQueue(): boolean {
  return commandQueue.length > 0;
}

/**
 * Trigger a re-check by notifying subscribers.
 * Use after async processing completes to ensure remaining commands
 * are picked up by useSyncExternalStore consumers.
 *
 * 日本語
 * 購読者に通知して再確認を促す。
 * 非同期処理の完了後に呼び、残っているコマンドが useSyncExternalStore の利用側に
 * 確実に拾われるようにする。
 */
export function recheckCommandQueue(): void {
  if (commandQueue.length > 0) {
    notifySubscribers();
  }
}

/**
 * Retain the dequeued batch while its async input dispatch is in progress.
 * This keeps commands observable across the dequeue -> query handoff gap.
 *
 * 日本語
 * 取り出したバッチを、その非同期の入力ディスパッチが進行中の間だけ保持しておく。
 * これにより、取り出し（dequeue）→ クエリ開始の受け渡しの隙間でもコマンドが観測可能なままになる。
 * 【補足】呼び出し元: services/queueProcessor.ts（アイドル時の実行）、
 * event-bus/llm/request-preparation-helpers.ts（ターン途中の差し込み）。
 */
export function setInFlightDrainBatch(
  commands: readonly QueuedCommand[],
): void {
  inFlightDrainBatch = commands;
  cancelEntireInFlightDrainBatch = false;
}

/**
 * Clear the current in-flight batch. When a batch is provided, only clear an
 * identical reservation so a stale finally block cannot erase newer state.
 *
 * 日本語
 * 現在の実行中バッチをクリアする。バッチが渡された場合は、それと同一の予約だけをクリアする。
 * こうすることで、古い finally ブロックが新しい状態を消してしまうのを防ぐ。
 * 【補足】比較は参照の同一性（===）。別の配列で同じ内容でも一致しない。
 */
export function clearInFlightDrainBatch(
  commands?: readonly QueuedCommand[],
): void {
  if (commands === undefined || inFlightDrainBatch === commands) {
    inFlightDrainBatch = null;
    cancelEntireInFlightDrainBatch = false;
  }
}

/** Return whether the current in-flight drain contains a matching command. （現在の実行中バッチに条件に合うコマンドが含まれているかを返す。） */
export function someInFlightDrainCommand(
  predicate: (cmd: QueuedCommand) => boolean,
): boolean {
  return inFlightDrainBatch?.some(predicate) ?? false;
}

/** Return a stable copy of the current in-flight batch. （現在の実行中バッチの安定したコピーを返す。） */
export function getInFlightDrainBatch(): readonly QueuedCommand[] {
  return inFlightDrainBatch ? [...inFlightDrainBatch] : [];
}

/**
 * Record a cancellation that arrived after a command entered an in-flight
 * coalesced batch.
 *
 * Repeated cancellation requests for the same UUID remain idempotent.
 *
 * 日本語
 * 結合済みの実行中バッチにコマンドが入った後で届いたキャンセルを記録する。
 *
 * 同じ UUID へのキャンセル要求が繰り返されても冪等（idempotent、何度やっても結果が同じ）である。
 */
export function markCancelPending(uuid: string): void {
  cancelPendingUuids.add(uuid);
}

/**
 * Mark the current dequeue-to-dispatch batch for unconditional removal.
 *
 * Standard `cancel_async_message` retains representative-UUID granularity.
 * An interrupt with `cancel_queued:true` uses this operation when the batch
 * contains a matching main-thread command, including a command without a
 * public UUID.
 *
 * 日本語
 * 現在の「取り出し→ディスパッチ」中のバッチを、無条件に削除する対象としてマークする。
 *
 * 通常の `cancel_async_message` は代表 UUID 単位の粒度を保つ。`cancel_queued:true` 付きの割り込みは、
 * バッチにメインスレッドの該当コマンド（公開 UUID を持たないコマンドを含む）があるときにこの操作を使う。
 * 【補足】戻り値は predicate に合致したコマンド（呼び出し側がキャンセル結果の報告に使う）。
 * 呼び出し元: packages/harness/cli/src/thread-manager/thread-session/command/sessionCommandQueue.ts。
 */
export function markInFlightDrainBatchCancelPending(
  predicate: (command: QueuedCommand) => boolean = () => true,
): readonly QueuedCommand[] {
  if (!inFlightDrainBatch || !inFlightDrainBatch.some(predicate)) return [];
  cancelEntireInFlightDrainBatch = true;
  return inFlightDrainBatch.filter(predicate);
}

/**
 * Consume a dequeue-to-dispatch cancellation marker.
 *
 * Returns `true` exactly once for each UUID recorded by
 * `markCancelPending()`.
 *
 * 日本語
 * 「取り出し→ディスパッチ」中のキャンセルマーカーを消費する。
 *
 * `markCancelPending()` で記録された UUID ごとに、ちょうど 1 回だけ `true` を返す。
 */
export function consumeCancelPending(uuid: string): boolean {
  return cancelPendingUuids.delete(uuid);
}

/**
 * Settle cancellation markers for a coalesced in-flight batch.
 *
 * The last command with a public UUID is the batch representative. Cancelling
 * it drops the entire batch; cancelling any other member is a no-op. All
 * member markers are consumed so they cannot affect a later command that
 * reuses a UUID.
 *
 * Known gap: a cross-session peer message carries a UUID too, so one landing at
 * the end of a coalesced batch becomes that batch's representative — and an SDK
 * client cancelling its own command then finds nothing dropped. Peer traffic is
 * not sent by that client and has no business representing its batch, but
 * narrowing the rule is a queue-semantics change rather than a transport fix.
 * Tracked separately; do not read the peer transport's own hardening as having
 * closed this.
 *
 * 日本語
 * 結合済みの実行中バッチについて、キャンセルマーカーを精算する。
 *
 * 公開 UUID を持つ最後のコマンドがバッチの代表となる。代表をキャンセルするとバッチ全体が破棄され、
 * それ以外のメンバーのキャンセルは何もしない。UUID を再利用する後続のコマンドに影響しないよう、
 * メンバーのマーカーはすべて消費される。
 *
 * 既知の問題: セッションをまたぐピアメッセージも UUID を持つため、それが結合バッチの末尾に来ると
 * そのバッチの代表になってしまい、SDK クライアントが自分のコマンドをキャンセルしても何も破棄されない。
 * ピアのメッセージはそのクライアントが送ったものではなく、そのバッチを代表すべきではないが、
 * ルールを狭めるのはトランスポートの修正ではなくキューのセマンティクスの変更になる。
 * 別途追跡中であり、ピア側トランスポートの強化でこの問題が解決したと解釈しないこと。
 * 【補足】戻り値が true ならバッチを実行せずに破棄すべき。呼び出し元:
 * event-bus/llm/request-preparation-helpers.ts（ターン開始直前にチェックする）。
 * 例: [A(uuid=a), B(uuid=b)] のバッチで b がキャンセルされていれば true、a だけなら false（マーカーは消費）。
 */
export function consumeInFlightBatchCancellation(
  commands: readonly QueuedCommand[],
): boolean {
  const cancelEntireBatch =
    inFlightDrainBatch === commands && cancelEntireInFlightDrainBatch;
  const representativeUuid = commands.findLast(
    (command) => command.uuid !== undefined,
  )?.uuid;
  let representativeCancelled = false;

  for (const command of commands) {
    if (!command.uuid) continue;
    const cancelled = consumeCancelPending(command.uuid);
    if (command.uuid === representativeUuid && cancelled) {
      representativeCancelled = true;
    }
  }

  if (cancelEntireBatch) {
    cancelEntireInFlightDrainBatch = false;
  }
  if (cancelEntireBatch || representativeCancelled)
    discardCommandContinuations(commands);
  return cancelEntireBatch || representativeCancelled;
}

// ============================================================================
// Write operations
//
// 日本語
// 書き込み操作
// ============================================================================

/**
 * Add a command to the queue.
 * Used for user-initiated commands (prompt, bash, orphaned-permission).
 * Defaults priority to 'next' (processed before task notifications).
 *
 * 日本語
 * コマンドをキューに追加する。
 * ユーザー起点のコマンド（prompt、bash、orphaned-permission）に使う。
 * 優先度の既定値は 'next'（タスク通知より先に処理される）。
 */
export function enqueue(command: QueuedCommand): void {
  commandQueue.push({ ...command, priority: command.priority ?? 'next' });
  notifyQueueMutation();
  runLogger.debug(
    `[MessageQueue] enqueue: commandMode=${command.commandMode}, priority=${command.priority ?? 'next'}, ` +
      `queueLength=${commandQueue.length}`,
  );
}

/**
 * Add a task notification to the queue.
 * Convenience wrapper that defaults priority to 'later' so user input
 * is never starved by system messages.
 *
 * 日本語
 * タスク通知をキューに追加する。
 * 優先度の既定値を 'later' にする便利ラッパーで、システムメッセージのせいでユーザー入力が
 * 後回しにされ続ける（飢餓状態、starvation）ことがないようにする。
 */
export function enqueuePendingNotification(command: QueuedCommand): void {
  commandQueue.push({ ...command, priority: command.priority ?? 'later' });
  notifyQueueMutation();
  runLogger.debug(
    `[MessageQueue] enqueue: commandMode=${command.commandMode}, priority=${command.priority ?? 'later'}, ` +
      `queueLength=${commandQueue.length}`,
  );
}

/**
 * Find the index of the highest-priority command matching an optional filter.
 * Returns -1 if the queue is empty or no command matches.
 *
 * 日本語
 * 任意のフィルターに合致する中で最も優先度の高いコマンドのインデックスを探す。
 * キューが空、または合致するコマンドが無ければ -1 を返す。
 * 【補足】比較が `<`（厳密に小さい）なので、同じ優先度なら先に見つかった＝古いものが選ばれる（FIFO）。
 */
function findHighestPriorityIndex(
  filter?: (cmd: QueuedCommand) => boolean,
): number {
  if (commandQueue.length === 0) return -1;
  let bestIdx = -1;
  let bestPriority = Infinity;
  for (let i = 0; i < commandQueue.length; i++) {
    const cmd = commandQueue[i];
    if (!cmd) continue;
    if (filter && !filter(cmd)) continue;
    const priority = PRIORITY_ORDER[cmd.priority ?? 'next'];
    if (priority < bestPriority) {
      bestIdx = i;
      bestPriority = priority;
    }
  }
  return bestIdx;
}

/**
 * Remove and return the highest-priority command, or undefined if empty.
 * Within the same priority level, commands are dequeued FIFO.
 *
 * An optional `filter` narrows the candidates: only commands for which the
 * predicate returns true are considered.
 *
 * 日本語
 * 最も優先度の高いコマンドを取り除いて返す。空なら undefined。
 * 同じ優先度の中では FIFO（先入れ先出し）で取り出される。
 *
 * 任意の `filter` で候補を絞り込める: predicate が true を返したコマンドだけが対象になる。
 */
export function dequeue(
  filter?: (cmd: QueuedCommand) => boolean,
): QueuedCommand | undefined {
  const bestIdx = findHighestPriorityIndex(filter);
  if (bestIdx === -1) return undefined;

  const [dequeued] = commandQueue.splice(bestIdx, 1);
  notifyQueueMutation();
  return dequeued;
}

/**
 * Return the highest-priority command without removing it, or undefined if empty.
 * Accepts an optional `filter` — only commands passing the predicate are considered.
 *
 * 日本語
 * 最も優先度の高いコマンドを取り除かずに返す。空なら undefined。
 * 任意の `filter` を受け付け、predicate を通過したコマンドだけが対象になる。
 */
export function peek(
  filter?: (cmd: QueuedCommand) => boolean,
): QueuedCommand | undefined {
  const bestIdx = findHighestPriorityIndex(filter);
  if (bestIdx === -1) return undefined;
  return commandQueue[bestIdx];
}

/**
 * Remove and return all commands matching a predicate.
 * Non-matching commands stay in the queue.
 *
 * 日本語
 * predicate に合致するコマンドをすべて取り除いて返す。合致しないコマンドはキューに残る。
 */
export function dequeueAllMatching(
  predicate: (cmd: QueuedCommand) => boolean,
): QueuedCommand[] {
  const matched: QueuedCommand[] = [];
  const remaining: QueuedCommand[] = [];
  for (const cmd of commandQueue) {
    if (predicate(cmd)) {
      matched.push(cmd);
    } else {
      remaining.push(cmd);
    }
  }
  if (matched.length === 0) {
    return [];
  }
  // 【補足】`commandQueue` は const なので再代入できない。length = 0 で中身を空にしてから詰め直し、
  // 同じ配列オブジェクトを使い続けている。
  commandQueue.length = 0;
  commandQueue.push(...remaining);
  notifyQueueMutation();
  return matched;
}

/**
 * Return all commands at or above a given priority threshold WITHOUT removing them.
 * Used for mid-turn drain where commands are consumed then explicitly removed.
 *
 * 日本語
 * 指定した優先度のしきい値以上（同じかより高い）のコマンドを、取り除かずにすべて返す。
 * ターン途中の取り込み（mid-turn drain）で、消費した後に明示的に remove() する用途で使う。
 */
export function getCommandsByMaxPriority(
  maxPriority: QueuePriority,
  filter?: (cmd: QueuedCommand) => boolean,
): QueuedCommand[] {
  const threshold = PRIORITY_ORDER[maxPriority];
  return commandQueue.filter(
    (cmd) =>
      PRIORITY_ORDER[cmd.priority ?? 'next'] <= threshold &&
      (!filter || filter(cmd)),
  );
}

/**
 * Remove specific commands from the queue by reference identity.
 *
 * 日本語
 * 参照の同一性（オブジェクトそのもの）で指定したコマンドをキューから取り除く。
 * 【補足】取り除いたコマンドの continuation 登録は破棄扱い（discard）にする。
 * 後ろから走査しているのは、splice でインデックスがずれても未走査の要素に影響しないようにするため。
 */
export function remove(commandsToRemove: QueuedCommand[]): void {
  if (commandsToRemove.length === 0) {
    return;
  }

  const toRemove = new Set(commandsToRemove);
  const before = commandQueue.length;
  for (let i = commandQueue.length - 1; i >= 0; i--) {
    const cmd = commandQueue[i];
    if (cmd && toRemove.has(cmd)) {
      discardCommandContinuations([cmd]);
      commandQueue.splice(i, 1);
    }
  }

  if (commandQueue.length !== before) {
    notifyQueueMutation();
  }
}

/**
 * Remove commands matching a predicate.
 * Returns the removed commands.
 *
 * 日本語
 * predicate に合致するコマンドを取り除き、取り除いたコマンドを返す。
 */
export function removeByFilter(
  predicate: (cmd: QueuedCommand) => boolean,
): QueuedCommand[] {
  const removed: QueuedCommand[] = [];
  for (let i = commandQueue.length - 1; i >= 0; i--) {
    const cmd = commandQueue[i];
    if (cmd && predicate(cmd)) {
      removed.unshift(commandQueue.splice(i, 1)[0]);
    }
  }

  if (removed.length > 0) {
    discardCommandContinuations(removed);
    notifyQueueMutation();
  }

  return removed;
}

/**
 * Clear all commands from the queue.
 * Used by ESC cancellation to discard queued notifications.
 *
 * 日本語
 * キューのコマンドをすべてクリアする。
 * ESC によるキャンセルで、キュー内の通知を破棄するのに使う。
 */
export function clearCommandQueue(): void {
  discardCommandContinuations(commandQueue);
  if (commandQueue.length === 0) {
    return;
  }
  commandQueue.length = 0;
  notifyQueueMutation();
}

/**
 * Returns true if the command is a slash command that should be routed through
 * processSlashCommand rather than sent to the model as text.
 *
 * 日本語
 * そのコマンドがスラッシュコマンド（/help など）で、モデルにテキストとして送るのではなく
 * processSlashCommand 経由で処理すべきなら true を返す。
 * 【補足】skipSlashCommands が立っている入力は、/ で始まっていても通常のテキストとして扱う。
 */
export function isSlashCommand(cmd: QueuedCommand): boolean {
  return (
    typeof cmd.prompt === 'string' &&
    isSlashCommandStyleUserPromptText(cmd.prompt, {
      commandCatalogReady: false,
    }) &&
    !cmd.skipSlashCommands
  );
}

// 【補足】ターン途中の取り込み対象を決める範囲。isSubagent: 現在のターンがサブエージェントのものか、
// subagentAgentId: そのサブエージェントの ID、sessionId: 現在のセッション ID。
interface MidTurnQueueScope {
  isSubagent: boolean;
  subagentAgentId?: string;
  sessionId: string;
}

// 【補足】ターン途中に取り込んでよいコマンドかを判定する。条件:
// 1. 優先度が 'now' か 'next'（'later' のタスク通知は次のターンまで待つ）。
// 2. スラッシュコマンドではない（会話に混ぜずに個別処理が必要なため）。
// 3. セッション ID が指定されていれば現在のセッションと一致する。
// 4. メインスレッドなら宛先エージェント指定なし、サブエージェントなら宛先がそのサブエージェントであること。
function isMidTurnEligibleCommand(
  cmd: QueuedCommand,
  scope: MidTurnQueueScope,
): boolean {
  if (PRIORITY_ORDER[cmd.priority ?? 'next'] > PRIORITY_ORDER.next) return false;
  if (isSlashCommand(cmd)) return false;
  if (cmd.sessionId !== undefined && cmd.sessionId !== scope.sessionId) {
    return false;
  }
  if (!scope.isSubagent) {
    return cmd.targetAgentId === undefined;
  }
  return (
    cmd.targetAgentId !== undefined &&
    cmd.targetAgentId === scope.subagentAgentId
  );
}

// 【補足】ターン途中に取り込める候補をすべて返す（取り除かない）。
// request-preparation-helpers.ts では drainMidTurnQueue という別名で再エクスポートされている。
export function getMidTurnEligibleCommands(
  scope: MidTurnQueueScope,
): QueuedCommand[] {
  return commandQueue.filter((cmd) => isMidTurnEligibleCommand(cmd, scope));
}

// 【補足】ターン途中に実際に消費できる（prompt またはタスク通知の）コマンドが 1 つでもあるか。
export function hasMidTurnConsumableCommand(scope: MidTurnQueueScope): boolean {
  return commandQueue.some(
    (cmd) => isMidTurnEligibleCommand(cmd, scope) && isMidTurnConsumableCommand(cmd),
  );
}

export function isMidTurnConsumableCommand(cmd: QueuedCommand): boolean {
  return cmd.commandMode === 'prompt' || cmd.commandMode === 'task-notification';
}

// ============================================================================
// Test helpers
//
// 日本語
// テスト用ヘルパー
// ============================================================================

/** @internal Test helper -- clears all queue state. （テスト用ヘルパー。キューの全状態をクリアする。【補足】モジュールスコープの状態がテスト間で残らないように各テストの前後で呼ぶ。） */
export function _resetQueueForTest(): void {
  commandQueue.length = 0;
  commandQueueRevision = 0;
  snapshot = Object.freeze([]);
  listeners.clear();
  inFlightDrainBatch = null;
  cancelPendingUuids.clear();
  cancelEntireInFlightDrainBatch = false;
}
