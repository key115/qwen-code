import { describe, expect, it } from 'vitest';
import { normalizeDaemonEvent } from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message, TodoItem } from '../adapters/types';
import {
  computeTodoDetails,
  computeTodoTimeline,
  extractTodoStats,
  extractTodosFromToolCall,
  getAgentToolsForPlan,
  getFloatingTodos,
  getLatestSuccessfulTodos,
  getSessionWorkflowTodos,
  getActiveTodosForPlanRevision,
  getTodoStatusIcon,
  getTodoWindow,
  isExitPlanApprovalRequest,
  isTodoWriteToolName,
  todoDetailSignature,
  todoStateKey,
  todoTimelineSignature,
  type TodoStatsSnapshot,
} from './todos';

// 【補足】このファイルの役割: utils/todos.ts（エージェントの TODO リスト／計画（plan）の表示ロジック）の単体テスト。
// エージェントは作業計画を `todo_write` ツール呼び出し（または ACP ブリッジ経由の `plan` メッセージ）で送ってくる。
// 1 回の呼び出しが TODO リスト全体の「スナップショット」で、各項目は pending / in_progress / completed の状態を持つ。
// todos.ts は会話のメッセージ配列（transcript）からそれらを読み取り、次のような表示用データを作る:
// - getFloatingTodos(): 画面に浮かぶ TODO パネルに出す最新リスト（ユーザーが次の発言をしたら消える）。
// - computeTodoTimeline() / computeTodoDetails(): スナップショット間で何が開始・完了したか、各タスクの所要時間・トークン等。
// - getAgentToolsForPlan(): 計画の実行中に起動されたサブエージェント（Agent ツール）呼び出しの一覧。
// - その他、署名（signature）計算、表示ウィンドウ、ツール名判定、統計（stats）の抽出など。
// 主な呼び出し元: App.tsx、components/ChatPane.tsx、components/WebShellTranscript.tsx。

// 【補足】以下はテストデータを組み立てるヘルパー関数群。
// - todo(): 内容が `task <id>` の TODO 項目。item(): 内容を指定できる TODO 項目。
// - planMessage(): ACP ブリッジ形式の `plan` メッセージ。
// - todoWriteMessage(): `todo_write` ツール呼び出しを 1 件含む tool_group メッセージ。callId は `call-<id>`。
//   stats（使用量の累積値）、planId（計画 ID）、sessionWorkflow フラグを指定すると rawOutput に入れる。
// - toolMessage(): 開始・終了時刻を持つ TODO 以外のツール呼び出し（ツール時間の集計テスト用）。
// - userMessage() / userShellMessage() / assistantMessage(): ユーザー発言、ユーザーのシェルコマンド実行、アシスタント応答。
// 【補足】`TodoItem['status']` はインデックスアクセス型で、TodoItem 型の status プロパティの型（ユニオン型）を取り出す。
function todo(id: string, status: TodoItem['status']): TodoItem {
  return { id, content: `task ${id}`, status };
}

function item(
  id: string,
  content: string,
  status: TodoItem['status'],
): TodoItem {
  return { id, content, status };
}

function planMessage(id: string, todos: TodoItem[]): Message {
  return { id, role: 'plan', todos };
}

function todoWriteMessage(
  id: string,
  todos: TodoItem[],
  stats?: TodoStatsSnapshot,
  planId?: string,
  sessionWorkflow = false,
): Message {
  const tool: ACPToolCall = {
    callId: `call-${id}`,
    toolName: 'todo_write',
    status: 'completed',
    kind: 'think',
    args: { todos },
    ...(stats || planId || sessionWorkflow
      ? {
          rawOutput: {
            ...(stats ? { stats } : {}),
            ...(planId ? { plan: { id: planId } } : {}),
            ...(sessionWorkflow ? { sessionWorkflow: true } : {}),
          },
        }
      : {}),
  };
  return { id, role: 'tool_group', tools: [tool] };
}

/** A non-todo tool call carrying a wall-clock span, used for tool-time tests. （開始・終了の実時刻を持つ TODO 以外のツール呼び出し。ツール時間のテストで使う） */
function toolMessage(
  id: string,
  startTime: number,
  endTime: number,
  toolName = 'read',
): Message {
  return {
    id,
    role: 'tool_group',
    tools: [
      {
        callId: `tc-${id}`,
        toolName,
        status: 'completed',
        kind: 'read',
        startTime,
        endTime,
      },
    ],
  };
}

function userMessage(id: string): Message {
  return { id, role: 'user', content: 'hello' };
}

function userShellMessage(id: string): Message {
  return { id, role: 'user_shell', command: 'npm test', output: '' };
}

function assistantMessage(id: string): Message {
  return { id, role: 'assistant', content: 'working on it' };
}

// 【補足】getFloatingTodos(): 画面上の TODO パネルに表示するリストを決める。
// 規則: 最新の TODO スナップショットを採用し、その後にユーザー発言（user / user_shell）があれば空にする。
// 全項目が completed なら allCompleted=true（「すべて完了」演出用）。sourceMessageId はリストの出どころのメッセージ ID。
describe('getFloatingTodos', () => {
  // 【補足】TODO を含むメッセージがなければ空の状態を返す。
  it('returns the empty state when no messages carry todos', () => {
    expect(
      getFloatingTodos([userMessage('u1'), assistantMessage('a1')]),
    ).toEqual({
      todos: [],
      planId: null,
      allCompleted: false,
      sourceMessageId: null,
    });
  });

  // 【補足】複数のスナップショットがあれば最新のもの（m2）を採用する。
  it('returns the latest active list with its source message', () => {
    const first = [todo('1', 'in_progress')];
    const second = [todo('1', 'completed'), todo('2', 'in_progress')];
    const state = getFloatingTodos([
      todoWriteMessage('m1', first),
      todoWriteMessage('m2', second),
    ]);
    expect(state.todos.map((t) => t.id)).toEqual(['1', '2']);
    expect(state.allCompleted).toBe(false);
    expect(state.sourceMessageId).toBe('m2');
  });

  // 【補足】rawOutput.entries 形式（ACP の plan エントリ形式）でも読め、計画 ID（plan.id）と、
  // `_meta.qwenTodo` に入った安定した項目 ID・依存関係（blockedBy: どのタスクの完了を待つか）を保持すること。
  it('preserves a stable plan id and dependency metadata', () => {
    const tool: ACPToolCall = {
      callId: 'call-plan',
      toolName: 'todo_write',
      status: 'completed',
      rawOutput: {
        entries: [
          {
            content: 'Build',
            status: 'pending',
            _meta: { qwenTodo: { id: 'build', blockedBy: ['research'] } },
          },
        ],
        plan: { id: 'plan-1' },
      },
    };
    const state = getFloatingTodos([
      { id: 'message-plan', role: 'tool_group', tools: [tool] },
    ]);

    expect(state.planId).toBe('plan-1');
    expect(state.todos).toEqual([
      {
        id: 'build',
        content: 'Build',
        status: 'pending',
        blockedBy: ['research'],
      },
    ]);
  });

  // 【補足】_meta がなければエントリ直下の blockedBy を読む。ID がないので位置ベースの ID（plan-0）が振られる。
  it('reads a top-level blockedBy when _meta is absent', () => {
    const tool: ACPToolCall = {
      callId: 'call-flat',
      toolName: 'todo_write',
      status: 'completed',
      rawOutput: {
        entries: [
          { content: 'Deploy', status: 'pending', blockedBy: ['build'] },
        ],
      },
    };
    const state = getFloatingTodos([
      { id: 'message-flat', role: 'tool_group', tools: [tool] },
    ]);
    expect(state.todos).toEqual([
      {
        id: 'plan-0',
        content: 'Deploy',
        status: 'pending',
        blockedBy: ['build'],
      },
    ]);
  });

  // 【補足】両方にある場合は _meta.qwenTodo 側を優先する（直下の値は古い可能性があるため）。
  it('lets _meta.qwenTodo.blockedBy win when both sources are present', () => {
    const tool: ACPToolCall = {
      callId: 'call-both',
      toolName: 'todo_write',
      status: 'completed',
      rawOutput: {
        entries: [
          {
            content: 'Deploy',
            status: 'pending',
            blockedBy: ['stale-top-level'],
            _meta: { qwenTodo: { id: 'deploy', blockedBy: ['build'] } },
          },
        ],
      },
    };
    const state = getFloatingTodos([
      { id: 'message-both', role: 'tool_group', tools: [tool] },
    ]);
    expect(state.todos).toEqual([
      {
        id: 'deploy',
        content: 'Deploy',
        status: 'pending',
        blockedBy: ['build'],
      },
    ]);
  });

  // 【補足】plan メッセージ由来のリストでも sourceMessageId を記録する。
  it('tracks the source message for plan messages', () => {
    const state = getFloatingTodos([planMessage('p1', [todo('1', 'pending')])]);
    expect(state.sourceMessageId).toBe('p1');
  });

  // 【補足】実行中のリストでも、その後にユーザーが発言したら（新しい依頼とみなし）パネルを消す。
  it('clears an active list after the next user message', () => {
    const state = getFloatingTodos([
      todoWriteMessage('m1', [todo('1', 'in_progress')]),
      userMessage('u1'),
    ]);
    expect(state.todos).toHaveLength(0);
    expect(state.allCompleted).toBe(false);
  });

  // 【補足】ユーザーのシェルコマンド実行（user_shell）もユーザー発言と同様に扱う。
  it('clears an active list after the next user shell message', () => {
    const state = getFloatingTodos([
      todoWriteMessage('m1', [todo('1', 'in_progress')]),
      userShellMessage('shell-1'),
    ]);
    expect(state.todos).toHaveLength(0);
    expect(state.allCompleted).toBe(false);
  });

  // 【補足】全完了リストは、アシスタント応答が続いても表示され続け、ユーザー発言で消える。
  it('returns an all-completed list until the next user message', () => {
    const done = [todo('1', 'completed'), todo('2', 'completed')];
    const visible = getFloatingTodos([
      todoWriteMessage('m1', done),
      assistantMessage('a1'),
    ]);
    expect(visible.todos).toHaveLength(2);
    expect(visible.allCompleted).toBe(true);

    const hidden = getFloatingTodos([
      todoWriteMessage('m1', done),
      userMessage('u1'),
    ]);
    expect(hidden.todos).toHaveLength(0);
  });

  // 【補足】ユーザー発言で消えた後に新しいリストが来たら、そちらを表示する。
  it('shows a new active list started after a finished one', () => {
    const state = getFloatingTodos([
      todoWriteMessage('m1', [todo('1', 'completed')]),
      userMessage('u1'),
      todoWriteMessage('m2', [todo('2', 'pending')]),
    ]);
    expect(state.todos.map((t) => t.id)).toEqual(['2']);
    expect(state.sourceMessageId).toBe('m2');
  });

  // 【補足】未完了のまま放置された古いリストがユーザー発言で消えた後も、新しいリストは表示される。
  it('shows a new active list started after clearing a stale active one', () => {
    const state = getFloatingTodos([
      todoWriteMessage('m1', [todo('1', 'in_progress')]),
      userMessage('u1'),
      todoWriteMessage('m2', [todo('2', 'pending')]),
    ]);
    expect(state.todos.map((t) => t.id)).toEqual(['2']);
    expect(state.allCompleted).toBe(false);
    expect(state.sourceMessageId).toBe('m2');
  });

  // 【補足】TODO 更新より「前」のユーザー発言は関係ない（消す条件は「後」の発言だけ）。
  it('ignores user messages sent before the todo update', () => {
    const state = getFloatingTodos([
      userMessage('u1'),
      todoWriteMessage('m1', [todo('1', 'completed')]),
    ]);
    expect(state.todos).toHaveLength(1);
    expect(state.allCompleted).toBe(true);
  });

  // 【補足】空の plan メッセージが来たらリストが空になりパネルが消える。
  it('clears the panel when a plan message empties the list', () => {
    const state = getFloatingTodos([
      todoWriteMessage('m1', [todo('1', 'in_progress')]),
      planMessage('p1', []),
    ]);
    expect(state.todos).toHaveLength(0);
  });

  it('returns a completed list from a plan with all-completed todos', () => {
    // Unlike the old App.tsx helper (which cleared the panel for an
    // all-completed plan), the list is retained so the "all done" moment can
    // render; App's todoPanelMode then decides whether to show it.
    // 以前の App.tsx のヘルパー（全完了の計画ではパネルを消していた）と違い、「すべて完了」の瞬間を
    // 描画できるようリストを保持する。実際に表示するかは App の todoPanelMode が決める。
    const state = getFloatingTodos([
      planMessage('p1', [todo('1', 'completed'), todo('2', 'completed')]),
    ]);
    expect(state.todos).toHaveLength(2);
    expect(state.allCompleted).toBe(true);
    expect(state.sourceMessageId).toBe('p1');
  });
});

// 【補足】getSessionWorkflowTodos(): rawOutput.sessionWorkflow === true の TODO だけを対象にする（セッション全体の
// ワークフロー計画）。getFloatingTodos と違い、後からユーザー発言や通常の todo_write があっても最新のワークフローを保持する。
describe('getSessionWorkflowTodos', () => {
  it('retains the latest workflow after a later user message', () => {
    const state = getSessionWorkflowTodos([
      todoWriteMessage(
        'done',
        [todo('first', 'completed'), todo('second', 'completed')],
        undefined,
        'plan-1',
        true,
      ),
      userMessage('follow-up'),
      todoWriteMessage('ordinary', [todo('unrelated', 'pending')]),
      assistantMessage('reply'),
    ]);

    expect(state.todos.map((todo) => todo.id)).toEqual(['first', 'second']);
    expect(state.planId).toBe('plan-1');
    expect(state.allCompleted).toBe(true);
    expect(state.sourceMessageId).toBe('done');
  });
});

// 【補足】getActiveTodosForPlanRevision(): 計画承認（exit plan mode の承認 UI）が指している特定の版（revision）の
// TODO を返す。版は「計画 ID + その TODO を書いたツール呼び出しの callId」で特定し、一致しなければ空配列。
// 承認画面が、承認対象とは別の（新しい・古い）計画の内容を表示しないようにするため。
describe('getActiveTodosForPlanRevision', () => {
  // 【補足】同じ計画 ID のスナップショットが 2 つあっても、callId が一致する m2 の内容だけを返す。
  it('returns only the snapshot named by the approval revision', () => {
    const todos = [todo('1', 'in_progress')];
    const revisedTodos = [todo('2', 'pending')];
    expect(
      getActiveTodosForPlanRevision(
        [
          todoWriteMessage('m1', todos, undefined, 'plan-1'),
          userMessage('revision'),
          todoWriteMessage('m2', revisedTodos, undefined, 'plan-1'),
        ],
        { planId: 'plan-1', sourceCallId: 'call-m2' },
      ),
    ).toEqual(revisedTodos);
  });

  // 【補足】版の指定がない、または計画 ID が一致しなければ空配列。全完了の（終端の）スナップショットでも一致すればそのまま返す。
  it('rejects missing and mismatched revisions but preserves terminal ones', () => {
    expect(getActiveTodosForPlanRevision([], undefined)).toEqual([]);
    expect(
      getActiveTodosForPlanRevision(
        [todoWriteMessage('m1', [todo('1', 'pending')], undefined, 'plan-1')],
        undefined,
      ),
    ).toEqual([]);
    expect(
      getActiveTodosForPlanRevision(
        [todoWriteMessage('m1', [todo('1', 'pending')], undefined, 'plan-1')],
        { planId: 'plan-other', sourceCallId: 'call-m1' },
      ),
    ).toEqual([]);
    const completed = [todo('1', 'completed')];
    expect(
      getActiveTodosForPlanRevision(
        [todoWriteMessage('done', completed, undefined, 'plan-1')],
        { planId: 'plan-1', sourceCallId: 'call-done' },
      ),
    ).toEqual(completed);
  });
});

// 【補足】getAgentToolsForPlan(): 現在の計画の実行中に呼ばれたサブエージェント（Agent ツール）の呼び出しを集める。
// 計画の開始メッセージから走査し、別の計画が来た・計画が完了／クリアされた時点で打ち切る。
// ネストした（parentToolCallId を持つ）Agent 呼び出しは対象外（トップレベルだけ）。
// 以下のヘルパー: planUpdate() は pending 1 件の計画更新、completedPlanUpdate() は全完了の更新、
// clearedPlanUpdate() は項目 0 件（クリア）の更新、agentUpdate() は Agent ツール呼び出し 1 件のメッセージ。
describe('getAgentToolsForPlan', () => {
  const planUpdate = (messageId: string, planId: string): Message => ({
    id: messageId,
    role: 'tool_group',
    tools: [
      {
        callId: `call-${messageId}`,
        toolName: 'todo_write',
        status: 'completed',
        rawOutput: {
          entries: [{ content: planId, status: 'pending' }],
          plan: { id: planId },
        },
      },
    ],
  });
  const completedPlanUpdate = (messageId: string, planId: string): Message => ({
    id: messageId,
    role: 'tool_group',
    tools: [
      {
        callId: `call-${messageId}`,
        toolName: 'todo_write',
        status: 'completed',
        rawOutput: {
          entries: [{ content: planId, status: 'completed' }],
          plan: { id: planId },
        },
      },
    ],
  });
  const clearedPlanUpdate = (messageId: string, planId: string): Message => ({
    id: messageId,
    role: 'tool_group',
    tools: [
      {
        callId: `call-${messageId}`,
        toolName: 'todo_write',
        status: 'completed',
        rawOutput: {
          entries: [],
          plan: { id: planId },
        },
      },
    ],
  });
  const agentUpdate = (
    messageId: string,
    callId: string,
    parentToolCallId?: string,
  ): Message => ({
    id: messageId,
    role: 'tool_group',
    tools: [
      {
        callId,
        toolName: 'Agent',
        status: 'completed',
        args: { todo_id: 'work' },
        ...(parentToolCallId ? { parentToolCallId } : {}),
      },
    ],
  });

  // 【補足】指定した計画 ID の範囲内の、トップレベルの Agent 呼び出しだけを返す（ネストした nested-agent は除外）。
  it('collects only top-level Agent calls from the current stable plan', () => {
    const messages = [
      planUpdate('old-plan', 'old'),
      agentUpdate('old-agent', 'old-agent'),
      planUpdate('new-plan', 'new'),
      agentUpdate('new-agent', 'new-agent'),
      agentUpdate('nested-agent', 'nested-agent', 'new-agent'),
    ];

    expect(
      getAgentToolsForPlan(messages, {
        planId: 'new',
        sourceMessageId: 'new-plan',
      }).map((tool) => tool.callId),
    ).toEqual(['new-agent']);
    expect(
      getAgentToolsForPlan(messages, {
        planId: 'old',
        sourceMessageId: 'old-plan',
      }).map((tool) => tool.callId),
    ).toEqual(['old-agent']);
  });

  // 【補足】同じ計画 ID の途中更新では打ち切らず収集を続け、別の計画 ID が来たら止まる。
  it('keeps collecting agents after an update to the same plan', () => {
    const messages = [
      planUpdate('plan-start', 'stable'),
      agentUpdate('first-agent', 'first-agent'),
      planUpdate('plan-progress', 'stable'),
      agentUpdate('second-agent', 'second-agent'),
      planUpdate('next-plan', 'next'),
      agentUpdate('next-agent', 'next-agent'),
    ];

    expect(
      getAgentToolsForPlan(messages, {
        planId: 'stable',
        sourceMessageId: 'plan-start',
      }).map((tool) => tool.callId),
    ).toEqual(['first-agent', 'second-agent']);
  });

  // 【補足】計画が全完了になったら、その後の Agent 呼び出しは無関係とみなして収集しない。
  it('stops collecting as soon as a plan is completed', () => {
    const messages = [
      planUpdate('plan-start', 'stable'),
      agentUpdate('plan-agent', 'plan-agent'),
      completedPlanUpdate('plan-complete', 'stable'),
      agentUpdate('unrelated-agent', 'unrelated-agent'),
    ];

    expect(
      getAgentToolsForPlan(messages, {
        planId: 'stable',
        sourceMessageId: 'plan-start',
      }).map((tool) => tool.callId),
    ).toEqual(['plan-agent']);
  });

  // 【補足】計画が空にクリアされた場合も同様に打ち切る。
  it('stops collecting as soon as a plan is cleared', () => {
    const messages = [
      planUpdate('plan-start', 'stable'),
      agentUpdate('plan-agent', 'plan-agent'),
      clearedPlanUpdate('plan-clear', 'stable'),
      agentUpdate('unrelated-agent', 'unrelated-agent'),
    ];

    expect(
      getAgentToolsForPlan(messages, {
        planId: 'stable',
        sourceMessageId: 'plan-start',
      }).map((tool) => tool.callId),
    ).toEqual(['plan-agent']);
  });

  // 【補足】計画 ID を持たない ACP の plan メッセージは sourceMessageId で開始位置を決め、次の plan メッセージで打ち切る。
  it('stops an ACP plan at the next plan message', () => {
    const messages = [
      planMessage('first', [todo('first', 'in_progress')]),
      agentUpdate('first-agent', 'first-agent'),
      planMessage('second', [todo('second', 'in_progress')]),
      agentUpdate('second-agent', 'second-agent'),
    ];

    expect(
      getAgentToolsForPlan(messages, {
        planId: null,
        sourceMessageId: 'first',
      }).map((tool) => tool.callId),
    ).toEqual(['first-agent']);
  });

  // 【補足】計画の出どころがなければ（sourceMessageId: null）何も集めない。
  it('returns immediately when there is no active plan source', () => {
    expect(
      getAgentToolsForPlan([agentUpdate('agent', 'agent')], {
        planId: null,
        sourceMessageId: null,
      }),
    ).toEqual([]);
  });
});

// 【補足】computeTodoTimeline(): スナップショットを順に走査し、各スナップショットで「開始した（started）」
// 「完了した（completed）」項目のイベントを計算する。戻り値は Map（キーは tool の callId か plan メッセージの id）で、
// 会話履歴の各行が自分の変化を引けるようにする。項目の同一性は id + 内容（todoStateKey）で判定する。
describe('computeTodoTimeline', () => {
  // 【補足】基本形: p1 で 1 が開始、p2 で 1 が完了し 2 が開始。
  it('emits started and completed events across snapshots', () => {
    const timeline = computeTodoTimeline([
      planMessage('p1', [todo('1', 'in_progress'), todo('2', 'pending')]),
      planMessage('p2', [todo('1', 'completed'), todo('2', 'in_progress')]),
    ]);

    expect(timeline.get('p1')).toEqual({
      events: [{ kind: 'started', id: '1', content: 'task 1' }],
    });
    expect(timeline.get('p2')).toEqual({
      events: [
        { kind: 'completed', id: '1', content: 'task 1' },
        { kind: 'started', id: '2', content: 'task 2' },
      ],
    });
  });

  // 【補足】pending から in_progress を経ずに直接 completed になっても、完了イベントを出す。
  it('emits a completed event when an item skips in_progress', () => {
    const timeline = computeTodoTimeline([
      planMessage('p1', [todo('1', 'pending')]),
      planMessage('p2', [todo('1', 'completed')]),
    ]);

    expect(timeline.get('p1')?.events).toEqual([]);
    expect(timeline.get('p2')?.events).toEqual([
      { kind: 'completed', id: '1', content: 'task 1' },
    ]);
  });

  // 【補足】最初に見たときから completed の項目（復元されたセッションの初回スナップショットなど）は、
  // 今起きたかのように完了イベントを再生しない。
  it('does not replay completions for items first seen already completed', () => {
    const timeline = computeTodoTimeline([
      planMessage('p1', [todo('1', 'completed'), todo('2', 'in_progress')]),
    ]);

    expect(timeline.get('p1')).toEqual({
      events: [{ kind: 'started', id: '2', content: 'task 2' }],
    });
  });

  // 【補足】同じ内容のスナップショットが再送されてもイベントは出さない。
  it('produces no events for an unchanged re-emitted snapshot', () => {
    const timeline = computeTodoTimeline([
      planMessage('p1', [todo('1', 'in_progress')]),
      planMessage('p2', [todo('1', 'in_progress')]),
    ]);

    expect(timeline.get('p2')?.events).toEqual([]);
  });

  // 【補足】todo_write 由来のスナップショットは、メッセージ ID ではなくツールの callId（call-m1 など）をキーにする。
  it('tracks todo_write tool-call snapshots, keyed by callId', () => {
    const timeline = computeTodoTimeline([
      todoWriteMessage('m1', [todo('1', 'in_progress')]),
      todoWriteMessage('m2', [todo('1', 'completed')]),
    ]);

    expect(timeline.get('call-m1')?.events).toEqual([
      { kind: 'started', id: '1', content: 'task 1' },
    ]);
    expect(timeline.get('call-m2')?.events).toEqual([
      { kind: 'completed', id: '1', content: 'task 1' },
    ]);
  });

  // 【補足】TODO を含まないメッセージは Map に登録しない。
  it('ignores messages that carry no todo snapshot', () => {
    const timeline = computeTodoTimeline([
      userMessage('u1'),
      assistantMessage('a1'),
      todoWriteMessage('m1', [todo('1', 'in_progress')]),
    ]);

    expect(timeline.size).toBe(1);
    expect(timeline.get('call-m1')?.events).toEqual([
      { kind: 'started', id: '1', content: 'task 1' },
    ]);
  });

  it('does not diff a reused id against a previous, unrelated plan', () => {
    // Both plans number their first item "1" (positional/per-plan numbering),
    // but they are different tasks. Plan A leaves "1" in_progress; plan B's "1"
    // must still register its own start and completion rather than being
    // suppressed by plan A's stale id-"1" status.
    // どちらの計画も最初の項目を "1" と番号付けしている（位置ベース／計画ごとの採番）が、別のタスクである。
    // 計画 A は "1" を in_progress のまま残す。計画 B の "1" は、計画 A の古い id "1" の状態に
    // 抑制されることなく、自分自身の開始と完了を記録しなければならない。
    const timeline = computeTodoTimeline([
      planMessage('a', [item('1', 'Set up project', 'in_progress')]),
      userMessage('u1'),
      planMessage('b1', [item('1', 'Write the report', 'in_progress')]),
      planMessage('b2', [item('1', 'Write the report', 'completed')]),
    ]);

    expect(timeline.get('b1')?.events).toEqual([
      { kind: 'started', id: '1', content: 'Write the report' },
    ]);
    expect(timeline.get('b2')?.events).toEqual([
      { kind: 'completed', id: '1', content: 'Write the report' },
    ]);
  });

  // 【補足】todo_write と plan メッセージという異なる経路のスナップショットをまたいでも、同じ項目として追跡できる。
  it('tracks the same item across a tool call and a later plan snapshot', () => {
    const timeline = computeTodoTimeline([
      todoWriteMessage('m1', [todo('1', 'in_progress')]),
      planMessage('p1', [todo('1', 'completed')]),
    ]);

    expect(timeline.get('call-m1')?.events).toEqual([
      { kind: 'started', id: '1', content: 'task 1' },
    ]);
    expect(timeline.get('p1')?.events).toEqual([
      { kind: 'completed', id: '1', content: 'task 1' },
    ]);
  });

  it('tracks an item that carries over and completes in a later turn', () => {
    // id+content keys the same task across a user turn, so a "continue" turn
    // that finishes a carried-over item still surfaces the completion (a
    // user-turn reset would drop this).
    // id + 内容をキーにすると、ユーザーのターンをまたいでも同じタスクとして扱えるので、
    // 前から持ち越した項目を「続けて」のターンで完了させた場合も完了が表示される
    // （ユーザーターンごとにリセットする方式だとこれが失われる）。
    const timeline = computeTodoTimeline([
      planMessage('p1', [item('1', 'Build feature', 'in_progress')]),
      userMessage('u1'),
      planMessage('p2', [item('1', 'Build feature', 'completed')]),
    ]);

    expect(timeline.get('p2')?.events).toEqual([
      { kind: 'completed', id: '1', content: 'Build feature' },
    ]);
  });

  // Documented limitation of id+content keying: a mid-task reword reads as a new
  // task, so its completion is treated as first-seen and omitted from the diff.
  // id + 内容をキーにする方式の既知の制限（ドキュメント化済み）: 作業途中で文言を変えると新しいタスクとみなされ、
  // その完了は「初めて見た項目」として扱われ、差分から省かれる。
  it('omits the completion when a todo is reworded on the same id (known gap)', () => {
    const timeline = computeTodoTimeline([
      planMessage('p1', [item('1', 'Write report', 'in_progress')]),
      planMessage('p2', [item('1', 'Write the final report', 'completed')]),
    ]);

    expect(timeline.get('p2')?.events).toEqual([]);
  });

  // Documented limitation: two unrelated plans reusing both id AND content
  // collide, so the second plan's completion is suppressed.
  // 既知の制限: 無関係な 2 つの計画が id と内容の両方を再利用すると衝突し、2 つ目の計画の完了が抑制される。
  it('collides when unrelated plans reuse the same id and content (known gap)', () => {
    const timeline = computeTodoTimeline([
      planMessage('a', [item('1', 'Run tests', 'completed')]),
      userMessage('u1'),
      planMessage('b', [item('1', 'Run tests', 'completed')]),
    ]);

    expect(timeline.get('b')?.events).toEqual([]);
  });
});

// 【補足】todoTimelineSignature(): TODO スナップショットだけから作る軽量な文字列署名。App.tsx はこれをキーに
// タイムライン計算をメモ化（useMemo）し、ストリーミング中の無関係な更新でコンテキスト値の参照が変わって
// TODO 行が全部再描画されるのを防ぐ。
describe('todoTimelineSignature', () => {
  // 【補足】TODO 以外のメッセージ（アシスタント本文など）が変わっても署名は変わらない。
  it('is unchanged by edits to non-todo messages', () => {
    const a = todoTimelineSignature([
      planMessage('p1', [todo('1', 'in_progress')]),
      assistantMessage('a1'),
    ]);
    const b = todoTimelineSignature([
      planMessage('p1', [todo('1', 'in_progress')]),
      { id: 'a1', role: 'assistant', content: 'different text' },
    ]);
    expect(b).toBe(a);
  });

  // 【補足】項目の id・状態・内容のどれかが変われば署名も変わる（変化の見逃しがない）。
  it('changes when an item id, status, or content changes', () => {
    const base = todoTimelineSignature([
      planMessage('p1', [todo('1', 'in_progress')]),
    ]);
    const status = todoTimelineSignature([
      planMessage('p1', [todo('1', 'completed')]),
    ]);
    const id = todoTimelineSignature([
      planMessage('p1', [todo('2', 'in_progress')]),
    ]);
    const content = todoTimelineSignature([
      planMessage('p1', [item('1', 'reworded', 'in_progress')]),
    ]);
    expect(status).not.toBe(base);
    expect(id).not.toBe(base);
    expect(content).not.toBe(base);
  });

  // 【補足】TODO がなければ空文字。
  it('is empty for a transcript with no todo snapshots', () => {
    expect(todoTimelineSignature([])).toBe('');
    expect(todoTimelineSignature([userMessage('u1')])).toBe('');
  });
});

// 【補足】isTodoWriteToolName(): ツール名が TODO 書き込みツールかの判定。通信上の名前 `todo_write` と、
// 古い経路や ACP の plan ブリッジが使う `todowrite` の両方を、大文字小文字を区別せず受け付ける。
describe('isTodoWriteToolName', () => {
  it.each(['todo_write', 'todowrite', 'TodoWrite', 'TODO_WRITE'])(
    'matches %s',
    (name) => {
      expect(isTodoWriteToolName(name)).toBe(true);
    },
  );

  it.each(['read', 'edit', 'write_file', ''])('rejects %s', (name) => {
    expect(isTodoWriteToolName(name)).toBe(false);
  });
});

// 【補足】isExitPlanApprovalRequest(): 「計画モード（plan mode）を終了して実行に移ってよいか」の承認要求かを判定する。
// 種類（toolKind）が switch_mode で、ツール名が exit_plan_mode（大文字小文字無視）の両方を満たす場合だけ true。
// App / ChatPane / ToolApproval で共有し、承認 UI の判定がずれないようにしている。
describe('isExitPlanApprovalRequest', () => {
  it('matches a switch_mode exit_plan_mode request', () => {
    expect(
      isExitPlanApprovalRequest({
        toolKind: 'switch_mode',
        toolName: 'Exit_Plan_Mode',
      }),
    ).toBe(true);
  });

  it('rejects a mismatched kind or name', () => {
    expect(
      isExitPlanApprovalRequest({
        toolKind: 'execute',
        toolName: 'exit_plan_mode',
      }),
    ).toBe(false);
    expect(
      isExitPlanApprovalRequest({
        toolKind: 'switch_mode',
        toolName: 'read_file',
      }),
    ).toBe(false);
  });

  it('rejects a missing or null request', () => {
    expect(isExitPlanApprovalRequest(undefined)).toBe(false);
    expect(isExitPlanApprovalRequest(null)).toBe(false);
    expect(isExitPlanApprovalRequest({})).toBe(false);
  });
});

// 【補足】extractTodosFromToolCall(): 1 件のツール呼び出しから TODO リストを取り出す。
// TODO が入り得る場所は複数（args.todos、args.entries、rawOutput.todos、rawOutput.entries、content 内の JSON 等）あり、
// その優先順位と、TODO ツールでない場合に undefined を返すことを検証する。
describe('extractTodosFromToolCall', () => {
  // 【補足】既定値が完了済みの todo_write 呼び出しで、必要な項目だけ上書きするヘルパー。
  function toolCall(overrides: Partial<ACPToolCall>): ACPToolCall {
    return {
      callId: 'c1',
      toolName: 'todo_write',
      status: 'completed',
      kind: 'think',
      ...overrides,
    };
  }

  // 【補足】args に todos と entries の両方があれば todos を優先する。
  it('reads todos from args', () => {
    const todos = extractTodosFromToolCall(
      toolCall({
        args: {
          todos: [item('1', 'A', 'pending')],
          entries: [item('2', 'B', 'completed')],
        },
      }),
    );
    expect(todos).toEqual([{ id: '1', content: 'A', status: 'pending' }]);
  });

  // 【補足】rawOutput が単なる文字列（'Todos updated'）のときは、args.entries（プレビュー用エントリ）から読む。
  it('reads safe todo preview entries from args', () => {
    const todos = extractTodosFromToolCall(
      toolCall({
        args: {
          entries: [
            {
              content: 'A',
              status: 'pending',
              _meta: { qwenTodo: { id: 'a' } },
            },
          ],
        },
        rawOutput: 'Todos updated',
      }),
    );

    expect(todos).toEqual([{ id: 'a', content: 'A', status: 'pending' }]);
  });

  // 【補足】rawOutput.todos（ツールの実行結果）から読む。
  it('reads todos from rawOutput.todos', () => {
    const todos = extractTodosFromToolCall(
      toolCall({ rawOutput: { todos: [item('1', 'A', 'in_progress')] } }),
    );
    expect(todos?.map((t) => t.status)).toEqual(['in_progress']);
  });

  // 【補足】rawOutput.entries（ACP の plan エントリ形式）から読む。
  it('reads todos from rawOutput.entries', () => {
    const todos = extractTodosFromToolCall(
      toolCall({ rawOutput: { entries: [item('1', 'A', 'completed')] } }),
    );
    expect(todos?.map((t) => t.status)).toEqual(['completed']);
  });

  // 【補足】エントリの _meta.qwenTodo から安定 ID と依存関係（blockedBy）を読む。
  it('reads stable ids and dependencies from entry metadata', () => {
    const todos = extractTodosFromToolCall(
      toolCall({
        rawOutput: {
          entries: [
            {
              content: 'A',
              status: 'pending',
              _meta: { qwenTodo: { id: 'a', blockedBy: ['root'] } },
            },
          ],
        },
      }),
    );
    expect(todos).toEqual([
      {
        id: 'a',
        content: 'A',
        status: 'pending',
        blockedBy: ['root'],
      },
    ]);
  });

  // 【補足】TODO ツール以外（read など）は、たまたま todos 配列を持っていても TODO として扱わない（undefined）。
  it('returns undefined for a non-todo tool even if it carries a todos array', () => {
    const todos = extractTodosFromToolCall(
      toolCall({
        toolName: 'read',
        kind: 'read',
        args: { todos: [item('1', 'A', 'pending')] },
      }),
    );
    expect(todos).toBeUndefined();
  });

  // 【補足】別のツール（MCP ツールなど）の空の entries を「計画のクリア」と誤認しない。
  // 誤認すると、無関係なツール結果で TODO パネルが消えてしまう。
  it('does not treat an empty output from another tool as a plan clear', () => {
    expect(
      extractTodosFromToolCall(
        toolCall({
          toolName: 'mcp__example__list',
          kind: 'other',
          rawOutput: { entries: [], plan: {} },
        }),
      ),
    ).toBeUndefined();
  });
});

// 【補足】getTodoStatusIcon(): 状態ごとの表示記号（完了 ●、実行中 ◐、未着手 ○）。
describe('getTodoStatusIcon', () => {
  it('maps each status to its glyph', () => {
    expect(getTodoStatusIcon('completed')).toBe('●');
    expect(getTodoStatusIcon('in_progress')).toBe('◐');
    expect(getTodoStatusIcon('pending')).toBe('○');
  });
});

// 【補足】getTodoWindow(todos, maxVisible): 長い TODO リストを折りたたみ表示するとき、どの範囲 [start, end) を見せるか。
// 基準（anchor）は最初の in_progress（なければ最初の pending）。基準の上に完了済みを 1 行だけ文脈として残し、
// 残りの枠を基準より下に使う。下が足りなければ上へ広げて枠を埋める。
describe('getTodoWindow', () => {
  // 【補足】状態の配列から、id が '1','2',... の TODO 配列を作るヘルパー。
  const statuses = (list: Array<TodoItem['status']>): TodoItem[] =>
    list.map((status, i) => todo(String(i + 1), status));

  // 【補足】件数が上限以内なら全件表示。
  it('shows everything when the list fits', () => {
    const todos = statuses(['completed', 'in_progress', 'pending']);
    expect(getTodoWindow(todos, 5)).toEqual({ start: 0, end: 3 });
  });

  // 【補足】index 3 の in_progress を基準に、上に完了 1 行（index 2）、下に 3 行で計 5 行 → [2, 7)。
  it('anchors on the in_progress item with one completed line above', () => {
    const todos = statuses([
      'completed',
      'completed',
      'completed',
      'in_progress',
      'pending',
      'pending',
      'pending',
      'pending',
    ]);
    expect(getTodoWindow(todos, 5)).toEqual({ start: 2, end: 7 });
  });

  // 【補足】基準が先頭なら上に文脈行はなく、先頭から 5 行。
  it('starts at the top when the anchor is the first item', () => {
    const todos = statuses([
      'in_progress',
      'pending',
      'pending',
      'pending',
      'pending',
      'pending',
    ]);
    expect(getTodoWindow(todos, 5)).toEqual({ start: 0, end: 5 });
  });

  // 【補足】基準が末尾近くで下に行が足りないときは、上の完了済みで埋めて 5 行にする → [3, 8)。
  it('backfills the window when the anchor is near the end', () => {
    const todos = statuses([
      'completed',
      'completed',
      'completed',
      'completed',
      'completed',
      'completed',
      'completed',
      'in_progress',
    ]);
    expect(getTodoWindow(todos, 5)).toEqual({ start: 3, end: 8 });
  });

  // 【補足】in_progress がなければ最初の pending（index 3）を基準にする。
  it('anchors on the first pending item when nothing is in progress', () => {
    const todos = statuses([
      'completed',
      'completed',
      'completed',
      'pending',
      'pending',
      'pending',
      'pending',
    ]);
    expect(getTodoWindow(todos, 5)).toEqual({ start: 2, end: 7 });
  });

  // 【補足】全完了なら基準がないので先頭から表示する。
  it('falls back to the head of the list when everything is completed', () => {
    const todos = statuses([
      'completed',
      'completed',
      'completed',
      'completed',
      'completed',
      'completed',
    ]);
    expect(getTodoWindow(todos, 5)).toEqual({ start: 0, end: 5 });
  });
});

// 【補足】stats(): エージェントが各 todo_write に刻印する「使用量の累積値」スナップショット（TodoStatsSnapshot）を作る。
// 引数は順に、入力トークン（prompt）、キャッシュヒットしたトークン、出力トークン（candidate）、API 呼び出しの累計時間（ms）。
// 累積値なので、タスクの開始時と終了時の差分がそのタスクで使った量になる。
// at(): メッセージにタイムスタンプ（ms）を付けて返すヘルパー（スプレッド構文でコピーして timestamp を追加）。
function stats(
  promptTokens: number,
  cachedTokens: number,
  candidateTokens: number,
  apiTimeMs: number,
): TodoStatsSnapshot {
  return { promptTokens, cachedTokens, candidateTokens, apiTimeMs };
}

const at = (message: Message, timestamp: number): Message => ({
  ...message,
  timestamp,
});

// 【補足】extractTodoStats(): todo_write の rawOutput.stats から使用量スナップショットを読む。
// トークンの 3 項目は必須（欠けたり数値でなければ undefined＝計測なし扱い）。apiTimeMs はライブ実行中にしか進まないので、
// 欠落や非有限値は 0 として扱い、トークン情報は捨てない。
describe('extractTodoStats', () => {
  // 【補足】指定した rawOutput を持つ todo_write 呼び出しを作るヘルパー。
  function toolCall(rawOutput: unknown): ACPToolCall {
    return {
      callId: 'c1',
      toolName: 'todo_write',
      status: 'completed',
      kind: 'think',
      rawOutput,
    };
  }

  // 【補足】4 項目すべてが揃った正常系。
  it('reads a complete stats snapshot from rawOutput', () => {
    expect(
      extractTodoStats(
        toolCall({
          stats: {
            promptTokens: 1,
            cachedTokens: 2,
            candidateTokens: 3,
            apiTimeMs: 4,
          },
        }),
      ),
    ).toEqual({
      promptTokens: 1,
      cachedTokens: 2,
      candidateTokens: 3,
      apiTimeMs: 4,
    });
  });

  // 【補足】stats がない（刻印する前の古いエージェント等）なら undefined。
  it('returns undefined when stats is absent', () => {
    expect(extractTodoStats(toolCall({ entries: [] }))).toBeUndefined();
  });

  // 【補足】トークン項目が欠けている、または文字列など数値でなければ、信頼できないので undefined。
  it('returns undefined when a token field is missing or non-numeric', () => {
    expect(
      extractTodoStats(
        toolCall({
          // candidateTokens missing （candidateTokens が欠けている）
          stats: { promptTokens: 1, cachedTokens: 2, apiTimeMs: 4 },
        }),
      ),
    ).toBeUndefined();
    expect(
      extractTodoStats(
        toolCall({
          stats: {
            promptTokens: '1', // non-numeric （数値でない）
            cachedTokens: 2,
            candidateTokens: 3,
            apiTimeMs: 4,
          },
        }),
      ),
    ).toBeUndefined();
  });

  // 【補足】apiTimeMs がなければ 0 とし、トークン情報は保持する（再生されたセッションでは API 時間がないため）。
  it('defaults the live-only apiTimeMs to 0 when omitted, keeping the tokens', () => {
    expect(
      extractTodoStats(
        toolCall({
          stats: { promptTokens: 1, cachedTokens: 2, candidateTokens: 3 },
        }),
      ),
    ).toEqual({
      promptTokens: 1,
      cachedTokens: 2,
      candidateTokens: 3,
      apiTimeMs: 0,
    });
  });

  // 【補足】apiTimeMs が NaN 等の非有限値でもスナップショット全体を捨てず、0 として扱う。
  it('treats a non-finite apiTimeMs as 0 rather than dropping the snapshot', () => {
    expect(
      extractTodoStats(
        toolCall({
          stats: {
            promptTokens: 1,
            cachedTokens: 2,
            candidateTokens: 3,
            apiTimeMs: Number.NaN,
          },
        }),
      ),
    ).toEqual({
      promptTokens: 1,
      cachedTokens: 2,
      candidateTokens: 3,
      apiTimeMs: 0,
    });
  });
});

// 【補足】computeTodoDetails(): TODO 項目ごとの詳細（開始時刻 startTs、終了時刻 endTs、使ったリソース）を計算する。
// 戻り値は Map で、キーは todoStateKey()（id + 内容）。UI ではタスクを展開したときに所要時間やトークン数として表示される。
// 計算の流れ:
// 1. 項目が in_progress になったスナップショットの時刻と stats を「開始境界」、completed になった時点を「終了境界」とする。
// 2. トークン・API 時間 = 終了境界の stats − 開始境界の stats（項目ごとに 0 未満は 0 に丸める）。
// 3. ツール時間 = 開始〜終了の間に「開始した」TODO 以外のツール呼び出しの所要時間の合計。
// 4. 意味のない値（差分がすべて 0、計測なし）は resources に含めない。
describe('computeTodoDetails', () => {
  // 【補足】stats がなくても、メッセージのタイムスタンプから開始・終了時刻は記録できる。
  // キーは todoStateKey（id + 内容）なので、状態の違う todo('1','pending') でも同じキーになる。
  it('records start and end timestamps from the transcript with no stats', () => {
    const details = computeTodoDetails([
      at(planMessage('p1', [todo('1', 'in_progress')]), 1000),
      at(planMessage('p2', [todo('1', 'completed')]), 5000),
    ]);
    expect(details.get(todoStateKey(todo('1', 'pending')))).toEqual({
      startTs: 1000,
      endTs: 5000,
    });
  });

  // 【補足】開始(100,10,20,500) と 終了(300,40,80,1500) の差分 → 入力 200、キャッシュ 30、出力 60、API 時間 1000ms。
  it('derives token and API resources from the diff of the boundary snapshots', () => {
    const details = computeTodoDetails([
      at(
        todoWriteMessage(
          'm1',
          [todo('1', 'in_progress')],
          stats(100, 10, 20, 500),
        ),
        1000,
      ),
      at(
        todoWriteMessage(
          'm2',
          [todo('1', 'completed')],
          stats(300, 40, 80, 1500),
        ),
        5000,
      ),
    ]);
    expect(details.get(todoStateKey(todo('1', 'pending')))).toEqual({
      startTs: 1000,
      endTs: 5000,
      resources: {
        inputTokens: 200,
        cachedTokens: 30,
        outputTokens: 60,
        apiTimeMs: 1000,
      },
    });
  });

  // 【補足】開始側に stats がなければ差分を計算できないので、時刻だけを記録する。
  it('omits token resources when the start boundary has no stamped snapshot', () => {
    const details = computeTodoDetails([
      at(todoWriteMessage('m1', [todo('1', 'in_progress')]), 1000),
      at(
        todoWriteMessage(
          'm2',
          [todo('1', 'completed')],
          stats(300, 40, 80, 1500),
        ),
        5000,
      ),
    ]);
    expect(details.get(todoStateKey(todo('1', 'pending')))).toEqual({
      startTs: 1000,
      endTs: 5000,
    });
  });

  it('clamps an individually shrinking token field to zero', () => {
    // Tokens shrink (clamp to 0) while API time grows, so the diff is not
    // all-zero and stays surfaced — exercising the per-field clamp.
    // トークンは減少（0 に丸める）し、API 時間は増えるので、差分は全部 0 にはならず表示される —
    // つまり項目ごとのクランプ（下限 0 への切り詰め）を検証している。
    // 【補足】累積値が減るのは、コンテキスト圧縮やセッション再開などで集計がリセットされた場合【推測】。
    const details = computeTodoDetails([
      at(
        todoWriteMessage(
          'm1',
          [todo('1', 'in_progress')],
          stats(300, 40, 80, 1500),
        ),
        1000,
      ),
      at(
        todoWriteMessage(
          'm2',
          [todo('1', 'completed')],
          stats(100, 10, 20, 1600),
        ),
        5000,
      ),
    ]);
    expect(details.get(todoStateKey(todo('1', 'pending')))?.resources).toEqual({
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      apiTimeMs: 100,
    });
  });

  it('treats an all-zero token diff as not captured, keeping the timestamps', () => {
    // Equal (or fully shrinking) snapshots measure nothing; the task still
    // shows start/end but no misleading row of zeros.
    // 等しい（または全項目が減少した）スナップショット同士では何も測れていない。タスクの開始・終了は表示するが、
    // 誤解を招く 0 だらけの行は出さない。
    const details = computeTodoDetails([
      at(
        todoWriteMessage(
          'm1',
          [todo('1', 'in_progress')],
          stats(300, 40, 80, 1500),
        ),
        1000,
      ),
      at(
        todoWriteMessage(
          'm2',
          [todo('1', 'completed')],
          stats(100, 10, 20, 500),
        ),
        5000,
      ),
    ]);
    const detail = details.get(todoStateKey(todo('1', 'pending')));
    expect(detail?.startTs).toBe(1000);
    expect(detail?.endTs).toBe(5000);
    expect(detail?.resources).toBeUndefined();
  });

  it('omits API time when the diff did not advance it (resume path)', () => {
    // Replayed sessions carry token counts but not per-turn durations, so the
    // API time component stays flat and is dropped while tokens still show.
    // 再生（replay）されたセッションはトークン数を持つがターンごとの所要時間を持たない。そのため API 時間は
    // 変化せず表示から外されるが、トークンは表示される。
    const details = computeTodoDetails([
      at(
        todoWriteMessage(
          'm1',
          [todo('1', 'in_progress')],
          stats(100, 0, 0, 500),
        ),
        1000,
      ),
      at(
        todoWriteMessage('m2', [todo('1', 'completed')], stats(300, 0, 0, 500)),
        5000,
      ),
    ]);
    const resources = details.get(
      todoStateKey(todo('1', 'pending')),
    )?.resources;
    expect(resources?.inputTokens).toBe(200);
    expect(resources?.apiTimeMs).toBeUndefined();
  });

  it('spans intermediate snapshots while a task stays in progress', () => {
    // First start (m1) and completion (m3) bound the window; the middle
    // boundary (m2) does not affect the cumulative diff.
    // 最初の開始（m1）と完了（m3）が期間を区切る。途中の境界（m2）は累積値の差分に影響しない。
    // （入力 500−100=400、API 時間 900−100=800）
    const details = computeTodoDetails([
      at(
        todoWriteMessage(
          'm1',
          [todo('1', 'in_progress')],
          stats(100, 0, 0, 100),
        ),
        1000,
      ),
      at(
        todoWriteMessage(
          'm2',
          [todo('1', 'in_progress')],
          stats(300, 0, 0, 500),
        ),
        3000,
      ),
      at(
        todoWriteMessage('m3', [todo('1', 'completed')], stats(500, 0, 0, 900)),
        5000,
      ),
    ]);
    const detail = details.get(todoStateKey(todo('1', 'pending')));
    expect(detail?.startTs).toBe(1000);
    expect(detail?.endTs).toBe(5000);
    expect(detail?.resources?.inputTokens).toBe(400);
    expect(detail?.resources?.apiTimeMs).toBe(800);
  });

  // 【補足】タスク期間（1000〜5000）内に開始したツール（t1: 500ms）だけをツール時間として合計し、期間外の t0, t2 は除く。
  it('sums tool time from transcript tool spans started within the window', () => {
    const details = computeTodoDetails([
      toolMessage('t0', 100, 500), // before the window （期間より前）
      at(todoWriteMessage('m1', [todo('1', 'in_progress')]), 1000),
      toolMessage('t1', 2000, 2500), // within: 500ms （期間内に開始: 500ms）
      at(todoWriteMessage('m2', [todo('1', 'completed')]), 5000),
      toolMessage('t2', 6000, 9000), // after the window （期間より後）
    ]);
    expect(details.get(todoStateKey(todo('1', 'pending')))?.resources).toEqual({
      toolTimeMs: 500,
    });
  });

  // 【補足】最初から完了済みの項目は開始を観測していないので詳細を作らない。
  it('yields no detail for an item first seen already completed', () => {
    const details = computeTodoDetails([
      at(planMessage('p1', [todo('1', 'completed')]), 1000),
    ]);
    expect(details.has(todoStateKey(todo('1', 'pending')))).toBe(false);
  });

  // 【補足】in_progress を経ずに完了した項目は、終了時刻だけを記録する。
  it('records an end with no start when an item skips in_progress', () => {
    const details = computeTodoDetails([
      at(planMessage('p1', [todo('1', 'pending')]), 1000),
      at(planMessage('p2', [todo('1', 'completed')]), 5000),
    ]);
    expect(details.get(todoStateKey(todo('1', 'pending')))).toEqual({
      endTs: 5000,
    });
  });

  it('starts a fresh window when a completed id+content is reused by a new task', () => {
    // The ACP bridge reuses positional ids across plans, so two unrelated tasks
    // can share id+content. The second occurrence must diff against its own
    // start (plan B: 900→1000, 5000→5200) — not plan A's far-earlier boundary,
    // which would render a cross-plan window with inflated numbers.
    // ACP ブリッジは計画をまたいで位置ベースの ID を再利用するので、無関係な 2 つのタスクが id + 内容を共有し得る。
    // 2 回目の出現は自分自身の開始との差分（計画 B: 900→1000、5000→5200）を取らねばならない —
    // ずっと前の計画 A の境界と比べると、計画をまたいだ期間になり数値が水増しされてしまう。
    const details = computeTodoDetails([
      at(
        todoWriteMessage(
          'a1',
          [item('1', 'Run tests', 'in_progress')],
          stats(100, 0, 0, 100),
        ),
        1000,
      ),
      at(
        todoWriteMessage(
          'a2',
          [item('1', 'Run tests', 'completed')],
          stats(200, 0, 0, 300),
        ),
        2000,
      ),
      userMessage('u1'),
      at(
        todoWriteMessage(
          'b1',
          [item('1', 'Run tests', 'in_progress')],
          stats(900, 0, 0, 5000),
        ),
        8000,
      ),
      at(
        todoWriteMessage(
          'b2',
          [item('1', 'Run tests', 'completed')],
          stats(1000, 0, 0, 5200),
        ),
        9000,
      ),
    ]);
    const detail = details.get(
      todoStateKey(item('1', 'Run tests', 'completed')),
    );
    expect(detail?.startTs).toBe(8000);
    expect(detail?.endTs).toBe(9000);
    expect(detail?.resources?.inputTokens).toBe(100);
    expect(detail?.resources?.apiTimeMs).toBe(200);
  });

  it('resets the window when a task reopens via pending (completed → pending → in_progress)', () => {
    // The intervening `pending` makes prev `pending` (not `completed`) at the
    // re-activation, so this relies on the "ever completed" tracking; the
    // reopened run must diff its own window (900→1000, 5000→5200), not span
    // back to the original start.
    // 間に `pending` を挟むので、再開時の直前の状態は（`completed` ではなく）`pending` になる。そのため
    // 「一度でも完了したか」の追跡に頼ることになる。再開後の実行は自分自身の期間（900→1000、5000→5200）で
    // 差分を取らねばならず、最初の開始まで遡ってはいけない。
    const details = computeTodoDetails([
      at(
        todoWriteMessage(
          'a1',
          [item('1', 'Build', 'in_progress')],
          stats(100, 0, 0, 100),
        ),
        1000,
      ),
      at(
        todoWriteMessage(
          'a2',
          [item('1', 'Build', 'completed')],
          stats(200, 0, 0, 300),
        ),
        2000,
      ),
      at(todoWriteMessage('a3', [item('1', 'Build', 'pending')]), 3000),
      at(
        todoWriteMessage(
          'a4',
          [item('1', 'Build', 'in_progress')],
          stats(900, 0, 0, 5000),
        ),
        8000,
      ),
      at(
        todoWriteMessage(
          'a5',
          [item('1', 'Build', 'completed')],
          stats(1000, 0, 0, 5200),
        ),
        9000,
      ),
    ]);
    const detail = details.get(todoStateKey(item('1', 'Build', 'completed')));
    expect(detail?.startTs).toBe(8000);
    expect(detail?.endTs).toBe(9000);
    expect(detail?.resources?.inputTokens).toBe(100);
    expect(detail?.resources?.apiTimeMs).toBe(200);
  });

  it('upgrades a stats-less start baseline to a later snapshot that has stats', () => {
    // A `plan`-message start carries no stats (the baseline is stored as
    // undefined); a later in_progress snapshot with real stats must become the
    // baseline, which a plain Map.has guard would block.
    // `plan` メッセージでの開始は stats を持たない（基準値は undefined として保存される）。後から stats 付きの
    // in_progress スナップショットが来たら、それを基準にしなければならない。単純な Map.has による
    // 「既に登録済みなら更新しない」ガードではこれが妨げられてしまう。
    const details = computeTodoDetails([
      at(planMessage('p1', [item('1', 'X', 'in_progress')]), 1000),
      at(planMessage('p2', [item('1', 'X', 'pending')]), 2000),
      at(
        todoWriteMessage(
          'm1',
          [item('1', 'X', 'in_progress')],
          stats(100, 0, 0, 500),
        ),
        3000,
      ),
      at(
        todoWriteMessage(
          'm2',
          [item('1', 'X', 'completed')],
          stats(300, 0, 0, 900),
        ),
        5000,
      ),
    ]);
    const detail = details.get(todoStateKey(item('1', 'X', 'completed')));
    expect(detail?.resources?.inputTokens).toBe(200); // 300 - 100 （300−100）
    expect(detail?.resources?.apiTimeMs).toBe(400); // 900 - 500
  });

  // 【補足】期間内に開始した 2 つのツール（500ms + 700ms = 1200ms）だけを合計する。
  it('sums only tool spans whose start falls within the task window', () => {
    const details = computeTodoDetails([
      toolMessage('t-before', 100, 500),
      at(todoWriteMessage('m1', [todo('1', 'in_progress')]), 1000),
      toolMessage('t-a', 1500, 2000), // 500ms, in window （500ms、期間内に開始）
      toolMessage('t-b', 3000, 3700), // 700ms, in window （700ms、期間内に開始）
      at(todoWriteMessage('m2', [todo('1', 'completed')]), 5000),
      toolMessage('t-after', 6000, 9000),
    ]);
    expect(details.get(todoStateKey(todo('1', 'pending')))?.resources).toEqual({
      toolTimeMs: 1200,
    });
  });

  // 【補足】複数のツール呼び出しが 1 つの tool_group にまとめられている場合、メッセージの timestamp（50）ではなく、
  // 各 todo_write ツール自身の終了時刻（開始境界 1100、終了境界 2000）を使い、間の read（500ms）をツール時間に数える。
  it('uses todo tool timestamps inside a merged tool group', () => {
    const start = todoWriteMessage('m1', [todo('1', 'in_progress')]);
    const end = todoWriteMessage('m2', [todo('1', 'completed')]);
    if (start.role !== 'tool_group' || end.role !== 'tool_group') {
      throw new Error('Expected tool groups');
    }
    const details = computeTodoDetails([
      {
        id: 'merged',
        role: 'tool_group',
        timestamp: 50,
        tools: [
          { ...start.tools[0]!, startTime: 1000, endTime: 1100 },
          {
            callId: 'read',
            toolName: 'read',
            status: 'completed',
            startTime: 1200,
            endTime: 1700,
          },
          { ...end.tools[0]!, startTime: 1900, endTime: 2000 },
        ],
      },
    ]);

    expect(details.get(todoStateKey(todo('1', 'pending')))).toEqual({
      startTs: 1100,
      endTs: 2000,
      resources: { toolTimeMs: 500 },
    });
  });
});

describe('plan stats contract (SDK normalizer → extractTodoStats)', () => {
  it('round-trips an agent-stamped _meta.stats into a defined snapshot', () => {
    // Field names mirror what the cli PlanEmitter stamps. Exercising the real
    // SDK normalizer locks the sdk → web-shell hop: if normalizePlanUpdate stops
    // forwarding stats, or extractTodoStats's field names drift from the
    // forwarded shape, this returns undefined and fails here rather than
    // silently rendering "not captured". (The cli field names are pinned
    // separately by PlanEmitter.test.)
    // フィールド名は CLI の PlanEmitter が刻印するものと同じ。本物の SDK 正規化処理（normalizeDaemonEvent）を通すことで、
    // SDK → Web Shell の受け渡しを固定する: normalizePlanUpdate が stats を転送しなくなったり、extractTodoStats の
    // フィールド名が転送される形とずれたりすると、ここで undefined が返ってテストが失敗する
    // （黙って「計測なし」と表示されるのではなく）。CLI 側のフィールド名は PlanEmitter.test で別途固定されている。
    // 【補足】デーモンから届く生イベント（session_update / plan）を SDK に正規化させ、その rawOutput を
    // TodoWrite ツール呼び出しとして extractTodoStats に渡し、元の stats がそのまま読めることを確認する契約テスト。
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'plan',
          entries: [
            { content: 'Task', status: 'completed', priority: 'medium' },
          ],
          _meta: {
            stats: {
              promptTokens: 100,
              cachedTokens: 10,
              candidateTokens: 20,
              apiTimeMs: 500,
            },
          },
        },
      },
    });
    const rawOutput = (events[0] as { rawOutput?: unknown }).rawOutput;
    const tool: ACPToolCall = {
      callId: 'c',
      toolName: 'TodoWrite',
      status: 'completed',
      kind: 'think',
      rawOutput,
    };
    expect(extractTodoStats(tool)).toEqual({
      promptTokens: 100,
      cachedTokens: 10,
      candidateTokens: 20,
      apiTimeMs: 500,
    });
  });
});

// 【補足】todoDetailSignature(): todoTimelineSignature に加え、computeTodoDetails が読む情報（スナップショットの時刻・stats、
// すべてのツールの開始・終了時刻）も含めた署名。App.tsx が TodoDetailContext の値をメモ化するキーに使う。
describe('todoDetailSignature', () => {
  // 【補足】ツールの終了時刻が後から届いたら署名が変わる（詳細の再計算が必要なため）。
  it('changes when a todo tool end time arrives', () => {
    const message = todoWriteMessage('m1', [todo('1', 'in_progress')]);
    if (message.role !== 'tool_group') throw new Error('Expected tool group');
    const tool = message.tools[0]!;
    const before = todoDetailSignature([
      { ...message, tools: [{ ...tool, startTime: 1000 }] },
    ]);
    const after = todoDetailSignature([
      { ...message, tools: [{ ...tool, startTime: 1000, endTime: 2000 }] },
    ]);

    expect(after).not.toBe(before);
  });

  // 【補足】スナップショットのタイムスタンプが変われば署名が変わる。
  it('changes when a snapshot timestamp changes', () => {
    const a = todoDetailSignature([
      at(planMessage('p1', [todo('1', 'in_progress')]), 1000),
    ]);
    const b = todoDetailSignature([
      at(planMessage('p1', [todo('1', 'in_progress')]), 2000),
    ]);
    expect(b).not.toBe(a);
  });

  // 【補足】TODO と無関係なメッセージ本文の変更では署名は変わらない（無駄な再描画を防ぐ）。
  it('is unchanged by edits to non-todo messages', () => {
    const a = todoDetailSignature([
      at(planMessage('p1', [todo('1', 'in_progress')]), 1000),
      assistantMessage('a1'),
    ]);
    const b = todoDetailSignature([
      at(planMessage('p1', [todo('1', 'in_progress')]), 1000),
      { id: 'a1', role: 'assistant', content: 'different text' },
    ]);
    expect(b).toBe(a);
  });
});

// 【補足】getLatestSuccessfulTodos(): Managed セッション（永続化されたセッション表示）用。成功して完了したツール呼び出しの
// rawOutput（確定した結果）だけを採用し、失敗・キャンセルされた呼び出しや、args（モデルが要求しただけの内容）は無視する。
// 検証内容:
// 1. first（確定）→ failed → cancelled → requested（args のみ）の順でも、最新の確定リストは first のもの。
// 2. 成功した「空リスト」は本物のスナップショットとして扱い、[] を返す（パネルを消すため）。
// 3. 確定したスナップショットが 1 つもなければ undefined（読み込み中と区別するため）。
it('uses committed Managed Todo output, ignoring requested, failed and cancelled lists', () => {
  const committed = (id: string, todos: TodoItem[]): Message => ({
    id,
    role: 'tool_group',
    tools: [
      {
        callId: id,
        toolName: 'todo_write',
        status: 'completed',
        rawOutput: { todos },
      },
    ],
  });
  const first = committed('first', [todo('a', 'pending')]);
  const failed = committed('failed', []);
  const cancelled = committed('cancelled', []);
  if (failed.role !== 'tool_group' || cancelled.role !== 'tool_group')
    throw new Error('Invalid fixture');
  failed.tools[0].status = 'failed';
  cancelled.tools[0].wasCancelled = true;
  const requested = todoWriteMessage('requested', []);
  expect(
    getLatestSuccessfulTodos([first, failed, cancelled, requested]),
  ).toEqual([expect.objectContaining({ id: 'a', status: 'pending' })]);
  expect(getLatestSuccessfulTodos([first, committed('clear', [])])).toEqual([]);
  expect(getLatestSuccessfulTodos([requested])).toBeUndefined();
});
