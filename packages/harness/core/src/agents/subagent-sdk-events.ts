/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { QueryEvent } from '../core/query-event.js';
import type { SystemMessage } from '../protocol/transcript/message.js';
import type { TaskRegistry } from '../tasks/task-registry.js';

// 【補足】このファイルの役割: サブエージェント（子 Agent）やバックグラウンドタスクが出す
// SDK 向けイベントを、親セッションの SDK 出力ストリームへ受け渡すための「セッション別イベントキュー」と、
// task_started / task_progress / task_updated / task_notification などの system イベント生成関数。
// 仕組み（プロデューサー/コンシューマー）:
//   1. 生成側: agents/run-agent.ts・agents/subagent-tool.ts・agents/teams/agent-team-tools.ts が
//      enqueueSubagentSdkEvent() でルートセッション ID 宛てにイベントを積む。
//   2. 消費側: tool-executor/streaming/tool-execution-wait.ts がツール実行待ちの間に
//      waitForSubagentSdkEvent() / drainSubagentSdkEvents() で取り出して SDK ストリームに yield する。
//      ターン外で発生したイベントは harness/cli の threadSession.ts / queryProjection.ts などが drain する。
// キューはモジュールレベルの Map（プロセス内シングルトン）なので、セッション終了時に
// disposeSessionEventQueue() で掃除しないとエントリが残り続ける。

// 【補足】1 セッションあたりのキュー上限。誰も消費しない場合のメモリ肥大を防ぐため、
// 超えたら古いイベントから捨てる（下の enqueueSubagentSdkEvent 参照）。
const MAX_QUEUE_SIZE = 1000;

// 【補足】イベントを受け取るかどうかを判定する述語関数の型（Java の Predicate<QueryEvent> 相当）。
type EventMatcher = (event: QueryEvent) => boolean;

// 【補足】イベント到着を待っている側（waitForSubagentSdkEvent が作る Promise）の登録情報。
// resolve を呼ぶと待機中の Promise が完了する。null は「待機が打ち切られた」ことを表す。
interface PendingWaiter {
  matches: EventMatcher;
  resolve: (event: QueryEvent | null) => void;
}

// 【補足】セッションごとの状態。events は誰にもまだ取られていないイベント、
// waiters はイベントを待っている待機者。到着時に待機者がいれば直接渡し、いなければ events に積む。
interface SessionEventQueue {
  events: QueryEvent[];
  waiters: PendingWaiter[];
}

// 【補足】キー: ルートセッション ID。モジュールスコープの変数はプロセス全体で共有される（static フィールド相当）。
const sessionQueues = new Map<string, SessionEventQueue>();
// 【補足】セッションごとに直近送ったバックグラウンドタスク一覧の JSON 文字列。重複送信の抑止に使う。
const backgroundTaskSignatures = new Map<string, string>();

// 【補足】キューを取得し、無ければ遅延生成する。
function getQueue(sessionId: string): SessionEventQueue {
  let queue = sessionQueues.get(sessionId);
  if (!queue) {
    queue = { events: [], waiters: [] };
    sessionQueues.set(sessionId, queue);
  }
  return queue;
}

// 【補足】イベントも待機者も空になったキューを Map から削除する（不要エントリを残さないため）。
function cleanupQueue(sessionId: string): void {
  const queue = sessionQueues.get(sessionId);
  if (!queue) {
    return;
  }
  if (queue.events.length === 0 && queue.waiters.length === 0) {
    sessionQueues.delete(sessionId);
  }
}

/**
 * Tear down a session's event queue, resolving any pending waiters with null.
 * Call this when a session terminates to prevent leaked entries in the
 * module-level sessionQueues Map.
 *
 * 日本語
 * セッションのイベントキューを破棄し、待機中の待機者をすべて null で解決する。
 * モジュールレベルの sessionQueues Map にエントリが漏れ残らないよう、
 * セッション終了時に呼ぶこと。
 * 【補足】null で解決することで、イベント待ちで止まっている呼び出し側（await）を確実に解放する。
 */
export function disposeSessionEventQueue(sessionId: string): void {
  backgroundTaskSignatures.delete(sessionId);
  const queue = sessionQueues.get(sessionId);
  if (!queue) {
    return;
  }
  for (const waiter of queue.waiters) {
    waiter.resolve(null);
  }
  sessionQueues.delete(sessionId);
}

// 【補足】イベントを 1 件投入する。
// 1. 条件に合う待機者がいれば、最初に一致した待機者へ直接渡す（キューには積まない）。
// 2. いなければ events 末尾に追加し、MAX_QUEUE_SIZE を超えたら先頭（最古）を捨てる。
export function enqueueSubagentSdkEvent(
  sessionId: string,
  event: QueryEvent,
): void {
  const queue = getQueue(sessionId);
  const waiterIndex = queue.waiters.findIndex((waiter) =>
    waiter.matches(event),
  );
  if (waiterIndex >= 0) {
    const [waiter] = queue.waiters.splice(waiterIndex, 1);
    waiter?.resolve(event);
    cleanupQueue(sessionId);
    return;
  }

  queue.events.push(event);
  if (queue.events.length > MAX_QUEUE_SIZE) {
    queue.events.shift();
  }
}

// 【補足】条件に合うイベントをすべて取り出して返し（キューからは削除）、合わないものは残す。
// 待たずに即座に返す同期関数。ツール実行完了後やターン境界での回収に使われる。
export function drainSubagentSdkEvents(
  sessionId: string,
  matches: EventMatcher,
): QueryEvent[] {
  const queue = sessionQueues.get(sessionId);
  if (!queue || queue.events.length === 0) {
    return [];
  }

  const drained: QueryEvent[] = [];
  const remaining: QueryEvent[] = [];
  for (const event of queue.events) {
    if (matches(event)) {
      drained.push(event);
    } else {
      remaining.push(event);
    }
  }
  queue.events = remaining;
  cleanupQueue(sessionId);
  return drained;
}

/** 子 Agent 事件归属的任务身份；字段读取留在 core，会话层只消费中立身份。 （子 Agent のイベントが属するタスクの識別情報。フィールドの読み取りは core 側に留め、セッション層は中立的な識別情報だけを使う。） */
export interface SubagentSdkEventTaskIdentity {
  readonly taskId?: string;
  readonly toolUseId?: string;
}

// 【補足】イベントからタスク識別情報を抽出する。
// - assistant/user/stream_event: parent_tool_use_id（親 Agent ツール呼び出しの ID）を toolUseId とする。
// - system: task_id / tool_use_id を持っていればそれを返す。
// - その他: 空オブジェクト。
// `...(cond ? { a } : {})` は「条件を満たすときだけプロパティを足す」TypeScript/JS の定番イディオム。
// 呼び出し元: harness/cli の query/backgroundSubagentEvents.ts（どのバックグラウンドタスクのイベントか振り分ける）。
export function getSubagentSdkEventTaskIdentity(
  event: QueryEvent,
): SubagentSdkEventTaskIdentity {
  if (
    event.type === 'assistant' ||
    event.type === 'user' ||
    event.type === 'stream_event'
  ) {
    const toolUseId = event.parent_tool_use_id;
    return typeof toolUseId === 'string' && toolUseId.length > 0
      ? { toolUseId }
      : {};
  }
  if (event.type !== 'system') {
    return {};
  }
  return {
    ...(event.task_id ? { taskId: event.task_id } : {}),
    ...(event.tool_use_id ? { toolUseId: event.tool_use_id } : {}),
  };
}

// 【補足】条件に合うイベントを 1 件待つ。戻り値は Promise（非同期の結果。Java の CompletableFuture に近い）。
// 1. 既に該当イベントがキューにあれば、それを取り出して即座に解決済み Promise を返す。
// 2. なければ待機者を登録し、enqueueSubagentSdkEvent() が一致イベントを渡したときに解決する。
// 3. signal（AbortSignal）が中断されたら待機者を外して null で解決する。
// 呼び出し元: tool-executor/streaming/tool-execution-wait.ts。ツール実行の完了と
// Promise.race で競わせ、実行中に届いた子イベントを逐次 SDK に流すために使う。
export function waitForSubagentSdkEvent(
  sessionId: string,
  matches: EventMatcher,
  signal?: AbortSignal,
): Promise<QueryEvent | null> {
  const queue = getQueue(sessionId);
  const immediateIndex = queue.events.findIndex((event) => matches(event));
  if (immediateIndex >= 0) {
    const [event] = queue.events.splice(immediateIndex, 1);
    cleanupQueue(sessionId);
    return Promise.resolve(event ?? null);
  }

  return new Promise<QueryEvent | null>((resolve) => {
    // 【補足】正常解決時は abort リスナーを外す（リスナーが残るとリークや二重 resolve の原因になる）。
    const waiter: PendingWaiter = {
      matches,
      resolve: (event) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(event);
      },
    };

    const onAbort = () => {
      const currentQueue = sessionQueues.get(sessionId);
      if (currentQueue) {
        currentQueue.waiters = currentQueue.waiters.filter((w) => w !== waiter);
      }
      cleanupQueue(sessionId);
      resolve(null);
    };

    // 【補足】既に中断済みなら登録せずに即 null。`{ once: true }` は 1 回発火したら自動で外れるリスナー指定。
    if (signal?.aborted) {
      resolve(null);
      return;
    }

    signal?.addEventListener('abort', onAbort, { once: true });
    queue.waiters.push(waiter);
  });
}

// 【補足】ここから下は SDK 向け system イベント（SystemMessage）を組み立てるファクトリ関数群。
// subtype で種類を区別し、SDK 側の型（SDKTaskStartedMessage など）にそのまま写像される。
// フィールド名は SDK 互換のため snake_case（task_id 等）。uuid と timestamp は生成時に付与する。
//
// 【補足】task_started: タスク（サブエージェント等）の開始通知。
// 主な呼び出し元: agents/run-agent.ts（サブエージェント開始時）。
export function createTaskStartedEvent(params: {
  sessionId: string;
  taskId: string;
  toolUseId?: string;
  description: string;
  taskType?: string;
  subagentType?: string;
  workflowName?: string;
  prompt?: string;
  /**
   * Names of all tools available to the subagent at task start time
   * (post tool whitelist / MCP discovery / disallowedTools blacklist).
   * Forwarded into SDKTaskStartedMessage.tools for SDK-side observability.
   *
   * 日本語
   * タスク開始時点でサブエージェントが利用できる全ツールの名前
   * （ツールのホワイトリスト適用・MCP 検出・disallowedTools ブラックリスト適用の後）。
   * SDK 側から観測できるよう SDKTaskStartedMessage.tools に転送される。
   */
  tools?: string[];
}): SystemMessage {
  return {
    type: 'system',
    subtype: 'task_started',
    content: '',
    level: 'info',
    task_id: params.taskId,
    tool_use_id: params.toolUseId,
    description: params.description,
    task_type: params.taskType,
    subagent_type: params.subagentType,
    workflow_name: params.workflowName,
    prompt: params.prompt,
    tools: params.tools,
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    sessionId: params.sessionId,
  };
}

// 【補足】task_progress: 実行中タスクの進捗（最後に使ったツール名、要約、トークン数・ツール使用回数・経過時間）。
export function createTaskProgressEvent(params: {
  sessionId: string;
  taskId: string;
  toolUseId?: string;
  description: string;
  lastToolName?: string;
  summary?: string;
  subagentType?: string;
  usage?: {
    total_tokens?: number;
    tool_uses: number;
    duration_ms: number;
  };
}): SystemMessage {
  return {
    type: 'system',
    subtype: 'task_progress',
    content: '',
    level: 'info',
    task_id: params.taskId,
    tool_use_id: params.toolUseId,
    description: params.description,
    last_tool_name: params.lastToolName,
    summary: params.summary,
    subagent_type: params.subagentType,
    usage: params.usage,
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    sessionId: params.sessionId,
  };
}

// 【補足】SystemMessage の patch フィールドの型から undefined/null を除いたもの。
// `SystemMessage['patch']` はインデックスアクセス型（プロパティの型を取り出す）、
// NonNullable<T> は T から null と undefined を取り除くユーティリティ型。
export type TaskUpdatedPatch = NonNullable<SystemMessage['patch']>;

// 【補足】task_updated: タスク状態の差分更新。引数は 2 形式のユニオン型:
//   (a) 任意の patch をそのまま渡す形式
//   (b) 終了状態（completed/failed/killed）と終了時刻を渡す簡易形式
// `'patch' in params` は in 演算子による型ガードで、どちらの形式かを判別して型を絞り込む。
export function createTaskUpdatedEvent(
  params:
    | {
        sessionId: string;
        taskId: string;
        patch: TaskUpdatedPatch;
      }
    | {
        sessionId: string;
        taskId: string;
        status: 'completed' | 'failed' | 'killed';
        endTime: number;
      },
): SystemMessage {
  const patch =
    'patch' in params
      ? params.patch
      : { status: params.status, end_time: params.endTime };
  return {
    type: 'system',
    subtype: 'task_updated',
    content: '',
    level: 'info',
    task_id: params.taskId,
    patch,
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    sessionId: params.sessionId,
  };
}

// 【補足】background_tasks_changed: 現在動いているバックグラウンドタスク一覧のスナップショット。
export function createBackgroundTasksChangedEvent(params: {
  sessionId: string;
  tasks: Array<{
    taskId: string;
    taskType: string;
    description: string;
  }>;
}): SystemMessage {
  return {
    type: 'system',
    subtype: 'background_tasks_changed',
    content: '',
    level: 'info',
    tasks: params.tasks.map((task) => ({
      task_id: task.taskId,
      task_type: task.taskType,
      description: task.description,
    })),
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    sessionId: params.sessionId,
  };
}

/** Emit one deduplicated SDK snapshot of the session's user-visible background tasks. （セッションのユーザーに見えるバックグラウンドタスク一覧を、重複を除いて SDK スナップショットとして 1 件送出する。） */
// 【補足】処理の流れ:
// 1. TaskRegistry の全タスクから「このセッション（またはセッション未指定）」「pending/running」
//    「バックグラウンド化済み」「completionBehavior が silent でない」ものを抽出する。
//    `'isBackgrounded' in task` は、そのプロパティを持つタスク型だけに絞り込む型ガード。
// 2. 一覧を JSON 文字列化して前回送信分と比較し、同じなら送らず false を返す（重複抑止）。
// 3. 変化があれば記録を更新し、background_tasks_changed イベントをキューへ積んで true を返す。
// 呼び出し元: agents/subagent-tool.ts、services/auto-memory-generation/independent-model-incremental-agent.ts。
export function enqueueBackgroundTasksChangedFromRegistry(
  sessionId: string,
  registry: TaskRegistry,
): boolean {
  const tasks = registry
    .all()
    .filter(
      (task) =>
        (task.sessionId === undefined || task.sessionId === sessionId) &&
        (task.status === 'pending' || task.status === 'running') &&
        'isBackgrounded' in task &&
        task.isBackgrounded &&
        task.completionBehavior !== 'silent',
    )
    .map((task) => ({
      taskId: task.publicId ?? task.id,
      taskType: task.type,
      description: task.description,
    }));
  const signature = JSON.stringify(tasks);
  if (backgroundTaskSignatures.get(sessionId) === signature) {
    return false;
  }
  backgroundTaskSignatures.set(sessionId, signature);
  enqueueSubagentSdkEvent(
    sessionId,
    createBackgroundTasksChangedEvent({ sessionId, tasks }),
  );
  return true;
}

// 【補足】task_notification: タスク終了の通知（状態・出力ファイルパス・要約・使用量）。
// バックグラウンドタスクの完了を SDK 利用者に知らせるために使われる【推測】。
export function createTaskNotificationEvent(params: {
  sessionId: string;
  taskId: string;
  toolUseId?: string;
  status: 'completed' | 'failed' | 'stopped';
  outputFile: string;
  summary: string;
  usage?: {
    total_tokens?: number;
    tool_uses: number;
    duration_ms: number;
  };
}): SystemMessage {
  return {
    type: 'system',
    subtype: 'task_notification',
    content: '',
    level: 'info',
    task_id: params.taskId,
    tool_use_id: params.toolUseId,
    status: params.status,
    output_file: params.outputFile,
    summary: params.summary,
    usage: params.usage,
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    sessionId: params.sessionId,
  };
}

// 【補足】LLM レスポンスの usage から合計トークン数を計算する。入力・出力・キャッシュ作成・
// キャッシュ読み込みの各トークンを合算する（未定義は `?? 0` で 0 扱い）。
// 呼び出し元: agents/run-agent.ts（進捗表示・完了時の使用量集計）。
export function countUsageTotalTokens(
  usage:
    | {
        input_tokens?: number;
        output_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
      }
    | undefined,
): number {
  if (!usage) {
    return 0;
  }
  return (
    (usage.input_tokens ?? 0) +
    (usage.output_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0)
  );
}
