/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonTextTranscriptBlock,
  DaemonToolTranscriptBlock,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonPromptStatus,
  DaemonTodoItem,
  DaemonTodoList,
} from './types.js';

// 【補足】このファイルの役割: トランスクリプトブロック配列（会話履歴を UI 表示用に変換したもの）から
// 派生情報を計算する純粋関数（セレクター）群。権限確認待ち一覧、Todo リスト、サブエージェント
// ツール呼び出し、ストリーミング状態（考え中／応答中など）を抽出する。
// 主な呼び出し元: DaemonSessionProvider.tsx のフック（useDaemonPendingPermissions、
// useDaemonActiveTodoList、useDaemonStreamingState）が useMemo で包んで使う。公開 API でもある。

// 【補足】UI のストリーミング状態。ユニオン型（文字列リテラルの列挙。Java の enum に近い）。
// idle: 何もしていない / waiting: 送信済みで応答待ち / responding: 応答・ツール実行中 / thinking: 思考（reasoning）出力中
export type DaemonStreamingState =
  | 'idle'
  | 'waiting'
  | 'responding'
  | 'thinking';

// 【補足】未解決（resolved が undefined）の権限確認ブロックだけを返す。
// `Extract<Union, { kind: 'permission' }>` はユニオン型から kind が 'permission' のメンバーを取り出す型。
// filter のコールバックが型ガードなので、戻り値の配列も permission ブロック型に絞られる。
export function selectDaemonPendingPermissions(
  blocks: readonly DaemonTranscriptBlock[],
): ReadonlyArray<Extract<DaemonTranscriptBlock, { kind: 'permission' }>> {
  return blocks.filter(
    (block): block is Extract<DaemonTranscriptBlock, { kind: 'permission' }> =>
      block.kind === 'permission' && block.resolved === undefined,
  );
}

// 【補足】すべてのツールブロックから Todo リスト（TodoWrite ツールやプランの更新）を抽出する。
// flatMap で「該当しなければ []、該当すれば [要素]」を返すことで filter と map を同時に行っている。
// plan.id / plan.sourceCallId はあるときだけプロパティを付ける。
export function selectDaemonTodoLists(
  blocks: readonly DaemonTranscriptBlock[],
): DaemonTodoList[] {
  return blocks.flatMap((block): DaemonTodoList[] => {
    if (block.kind !== 'tool') return [];
    const items = extractDaemonTodosFromToolBlock(block);
    if (!items) return [];
    const rawOutput = getRecord(block.rawOutput);
    const plan = getRecord(rawOutput?.['plan']);
    const planId = getString(plan, 'id');
    const sourceCallId = getString(plan, 'sourceCallId');
    return [
      {
        blockId: block.id,
        toolCallId: block.toolCallId,
        title: block.title,
        status: block.status,
        ...(planId ? { planId } : {}),
        ...(sourceCallId ? { sourceCallId } : {}),
        items,
        raw: block,
      },
    ];
  });
}

// 【補足】最新（配列の最後）の Todo リスト。`.at(-1)` は末尾要素を返す（空なら undefined）。
export function selectDaemonLatestTodoList(
  blocks: readonly DaemonTranscriptBlock[],
): DaemonTodoList | undefined {
  return selectDaemonTodoLists(blocks).at(-1);
}

export function selectDaemonActiveTodoList(
  blocks: readonly DaemonTranscriptBlock[],
): DaemonTodoList | undefined {
  const latest = selectDaemonLatestTodoList(blocks);
  // Only the latest list is considered active; earlier active items are stale
  // once a newer TodoWrite/plan snapshot has arrived.
  // 最新のリストだけをアクティブとみなす。より新しい TodoWrite / プランのスナップショットが届いた時点で、
  // それ以前のリストに残る未完了項目は古い（stale）ものになるため。
  return latest && hasDaemonActiveTodos(latest.items) ? latest : undefined;
}

// 【補足】1 つのツールブロックから Todo 項目を取り出す。Todo 用ツールでなければ undefined。
// 判定と探索の順序:
//   1. ツール名が todowrite / todo_write、または toolKind が updated_plan / todo なら Todo ツール。
//      toolKind が 'other' のもの（種類不明なツール）も中身を見て判定する。それ以外は対象外
//   2. rawInput.todos（ツール呼び出しの引数）があれば最優先で使う
//   3. 次に rawOutput.todos（ツールの結果）
//   4. 最後に rawOutput.entries（ACP のプラン形式）
// 'other' のツールは項目が 0 件なら Todo ツールとみなさない（誤検出防止）。ただし出力にプラン ID が
// あれば 0 件でも空の Todo リストとして扱う（全項目が消えた更新を表現するため）。
export function extractDaemonTodosFromToolBlock(
  block: DaemonToolTranscriptBlock,
): DaemonTodoItem[] | undefined {
  const toolName = (block.toolName ?? '').toLowerCase();
  const toolKind = (block.toolKind ?? '').toLowerCase();
  const isTodoTool =
    toolName === 'todowrite' ||
    toolName === 'todo_write' ||
    toolKind === 'updated_plan' ||
    toolKind === 'todo';
  if (!isTodoTool && toolKind !== 'other') {
    return undefined;
  }

  const rawOutput = getRecord(block.rawOutput);
  const hasPlanMetadata =
    getString(getRecord(rawOutput?.['plan']), 'id') !== undefined;
  const rawInput = getRecord(block.rawInput);
  const inputTodos = getTodoArray(rawInput);
  if (inputTodos) {
    const todos = parseDaemonTodoItemsFromEntries(inputTodos);
    return todos.length > 0 || isTodoTool ? todos : undefined;
  }

  const outputTodos = getTodoArray(rawOutput);
  if (outputTodos) {
    const todos = parseDaemonTodoItemsFromEntries(outputTodos);
    return todos.length > 0 || isTodoTool || hasPlanMetadata
      ? todos
      : undefined;
  }

  const entries = Array.isArray(rawOutput?.['entries'])
    ? rawOutput['entries']
    : undefined;
  if (!entries) return undefined;
  const todos = parseDaemonTodoItemsFromEntries(entries);
  return todos.length > 0 || isTodoTool || hasPlanMetadata ? todos : undefined;
}

// 【補足】生の配列（unknown[]）を DaemonTodoItem[] に変換する。content が無い要素は捨てる。
// id は _meta.qwenTodo.id → id → `plan-<添字>` の順で決める。blockedBy（依存する Todo の ID 群）と
// priority は値があるときだけ付ける。status が不正値なら 'pending' 扱い。
// `...(() => {...})()` は即時実行関数（IIFE）の戻り値をスプレッドしている。
export function parseDaemonTodoItemsFromEntries(
  entries: readonly unknown[],
): DaemonTodoItem[] {
  const todos = entries.flatMap((entry, index): DaemonTodoItem[] => {
    const item = getRecord(entry);
    const content = getString(item, 'content');
    if (!content) return [];
    const meta = getRecord(item?.['_meta']);
    const qwenTodo = getRecord(meta?.['qwenTodo']);
    const id =
      getString(qwenTodo, 'id') ?? getString(item, 'id') ?? `plan-${index}`;
    const blockedBy = getStringArray(qwenTodo, 'blockedBy');
    return [
      {
        id,
        content,
        status: getTodoStatus(getString(item, 'status')),
        ...(blockedBy ? { blockedBy } : {}),
        ...(() => {
          const priority = getTodoPriority(getString(item, 'priority'));
          return priority ? { priority } : {};
        })(),
      },
    ];
  });
  return todos;
}

// 【補足】未着手（pending）または進行中（in_progress）の項目が 1 つでもあれば true。
export function hasDaemonActiveTodos(
  items: readonly DaemonTodoItem[],
): boolean {
  return items.some(
    (item) => item.status === 'pending' || item.status === 'in_progress',
  );
}

// 【補足】サブエージェント（Agent/Task ツールで起動される子エージェント）関連のツールブロックか。
// ツール名、親ツール呼び出し ID、サブエージェント種別、rawOutput.type === 'task_execution'、
// 引数の subagent_type のいずれかで判定する（デーモンのバージョン差に対応するため複数の手がかりを見る）。
export function isDaemonSubAgentToolBlock(
  block: DaemonToolTranscriptBlock,
): boolean {
  const toolName = (block.toolName ?? '').toLowerCase();
  if (toolName === 'agent' || toolName === 'task') return true;
  if (block.parentToolCallId || block.parentBlockId || block.subagentType) {
    return true;
  }
  if (isTaskExecutionRaw(block.rawOutput)) return true;
  const rawInput = getRecord(block.rawInput);
  return Boolean(getString(rawInput, 'subagent_type'));
}

export function selectDaemonSubAgentToolBlocks(
  blocks: readonly DaemonTranscriptBlock[],
): DaemonToolTranscriptBlock[] {
  return blocks.filter(
    (block): block is DaemonToolTranscriptBlock =>
      block.kind === 'tool' && isDaemonSubAgentToolBlock(block),
  );
}

// 【補足】トランスクリプトだけからストリーミング状態を推定する（'waiting' は判定できないので除外した型）。
// 1. 最後のブロックが思考中のストリーミング → 'thinking'
// 2. 最後がアシスタント応答のストリーミング、または実行中のツール → 'responding'
// 3. 最後のユーザーメッセージ以降に実行中ツールが残っていれば 'responding'
// 4. それ以外は 'idle'
// `Exclude<Union, 'waiting'>` はユニオン型から 'waiting' を除いた型。
export function selectDaemonTranscriptStreamingState(
  blocks: readonly DaemonTranscriptBlock[],
): Exclude<DaemonStreamingState, 'waiting'> {
  if (blocks.length === 0) return 'idle';

  const last = blocks[blocks.length - 1];
  if (last?.kind === 'thought' && isStreamingTextBlock(last)) {
    return 'thinking';
  }
  if (last?.kind === 'assistant' && isStreamingTextBlock(last)) {
    return 'responding';
  }
  if (last?.kind === 'tool' && isRunningToolBlock(last)) {
    return 'responding';
  }

  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.kind === 'user') break;
    if (block.kind === 'tool' && isRunningToolBlock(block)) {
      return 'responding';
    }
  }

  return 'idle';
}

export function selectDaemonStreamingState(
  blocks: readonly DaemonTranscriptBlock[],
  promptStatus?: DaemonPromptStatus,
): DaemonStreamingState {
  const transcriptState = selectDaemonTranscriptStreamingState(blocks);
  // `promptStatus` is sourced from the daemon/session action state and is the
  // authority for whether the current prompt is active after load/resume.
  // Replayed transcript blocks may still contain stale running tool states.
  // `promptStatus` はデーモン／セッションのアクション状態から得られる値で、ロードや再開（resume）の後に
  // 現在のプロンプトが実行中かどうかを決める正（authority）の情報源である。
  // 再生（replay）されたトランスクリプトのブロックには、古い「実行中」のツール状態が残っている場合がある。
  // 【補足】優先順位: promptStatus が 'idle' なら必ず idle → トランスクリプトが非 idle ならその値 →
  // promptStatus が未知ならトランスクリプトの値（idle）→ promptStatus が waiting なら 'waiting'、他は 'responding'。
  if (promptStatus === 'idle') {
    return 'idle';
  }
  if (transcriptState !== 'idle') {
    return transcriptState;
  }
  if (promptStatus === undefined) {
    return transcriptState;
  }
  return promptStatus === 'waiting' ? 'waiting' : 'responding';
}

function isStreamingTextBlock(block: DaemonTextTranscriptBlock): boolean {
  return block.streaming === true;
}

function isRunningToolBlock(block: DaemonToolTranscriptBlock): boolean {
  return block.status === 'running' || block.status === 'in_progress';
}

function getTodoArray(
  record: Record<string, unknown> | undefined,
): readonly unknown[] | undefined {
  const todos = record?.['todos'];
  return Array.isArray(todos) ? todos : undefined;
}

function getTodoStatus(value: string | undefined): DaemonTodoItem['status'] {
  return value === 'completed' || value === 'in_progress' || value === 'pending'
    ? value
    : 'pending';
}

function getTodoPriority(
  value: string | undefined,
): DaemonTodoItem['priority'] | undefined {
  return value === 'high' || value === 'medium' || value === 'low'
    ? value
    : undefined;
}

function isTaskExecutionRaw(raw: unknown): boolean {
  const record = getRecord(raw);
  return record?.['type'] === 'task_execution';
}

// 【補足】以下は unknown な値を安全に読むための小さなヘルパー（プレーンオブジェクト / 非空文字列 / 文字列配列）。
function getRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function getString(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function getStringArray(
  record: Record<string, unknown> | undefined,
  key: string,
): string[] | undefined {
  const value = record?.[key];
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? value
    : undefined;
}
