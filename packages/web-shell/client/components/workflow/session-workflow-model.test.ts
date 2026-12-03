// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionAgentTaskStatus,
  DaemonSessionTaskStatus,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall, TodoItem } from '../../adapters/types';
import {
  buildSessionWorkflowProjection,
  workflowClock,
} from './session-workflow-model';

// 【補足】このファイルの役割: ワークフロー表示用のデータ整形関数（./session-workflow-model.ts）の振る舞いテスト。
// buildSessionWorkflowProjection(todos, tools, tasks) は、計画ステップ・ツール呼び出し履歴（トランスクリプト）・
// デーモンのライブタスクを突き合わせ、「アクティブなエージェント一覧」「ステップ→依存先」「ツール⇔タスク」などの
// 参照用 Map をまとめた「プロジェクション（projection、表示用に投影した派生データ）」を作る。
// SessionWorkflowInspector / SessionWorkflowCockpit / PlanExecutionView がこの結果を共有して描画するので、
// ここで各集計規則（重複排除・自己参照の除外・未知 id の扱い）を固定している。
// workflowClock() はアクティビティ時刻の表示用フォーマッタ。

const todos: TodoItem[] = [
  { id: 'prepare', content: 'Prepare', status: 'completed' },
  {
    id: 'build',
    content: 'Build',
    status: 'in_progress',
    blockedBy: ['prepare'],
  },
];

function agentTool(callId: string, todoId: string): ACPToolCall {
  return {
    callId,
    toolName: 'Agent',
    title: `Agent ${todoId}`,
    status: 'in_progress',
    args: { todo_id: todoId },
  };
}

// 【補足】Partial<T> は T の全プロパティを省略可能にした型。既定値のタスクを作り、テストごとに一部だけ上書きできる。
function liveTask(
  overrides: Partial<DaemonSessionAgentTaskStatus> = {},
): DaemonSessionAgentTaskStatus {
  return {
    kind: 'agent',
    id: 'agent-build',
    label: 'Build agent',
    description: 'Build',
    status: 'running',
    startTime: 1,
    runtimeMs: 1,
    isBackgrounded: false,
    toolUseId: 'call-build',
    ...overrides,
  };
}

describe('buildSessionWorkflowProjection', () => {
  // R11-2: the inspector summary must tally active agents through the same
  // implementation as the overview strip. A transcript-only in_progress
  // Agent tool call with no live daemon task counts 1 on the strip, so the
  // projection must not report 0 for the same input.
  //
  // 日本語
  // R11-2: Inspector のサマリーは、概要ストリップと同じ実装でアクティブなエージェントを数えなければならない。
  // ライブなデーモンタスクを持たない、トランスクリプト上だけの in_progress な Agent ツール呼び出しは
  // ストリップでは 1 件と数えられるので、同じ入力に対して projection が 0 件と報告してはならない。
  it('counts transcript-only in_progress agents like the overview strip', () => {
    const projection = buildSessionWorkflowProjection(
      todos,
      [agentTool('call-build', 'build')],
      [],
    );

    expect(projection.activeAgents).toHaveLength(1);
    expect(projection.activeAgents[0]).toEqual(
      expect.objectContaining({
        kind: 'agent',
        status: 'running',
        toolUseId: 'call-build',
      }),
    );
  });

  // 【補足】同じエージェントがライブタスクとトランスクリプトの両方に現れる場合、1 件として数え、ライブタスク側を採用する。
  it('keeps live daemon tasks as the active agent entries', () => {
    const task = liveTask();
    const projection = buildSessionWorkflowProjection(
      todos,
      [agentTool('call-build', 'build')],
      [task] as readonly DaemonSessionTaskStatus[],
    );

    // The agent is observed through BOTH a live task and the transcript
    // tool call — it must count once, and the live task wins.
    // このエージェントはライブタスクとトランスクリプトのツール呼び出しの「両方」から観測されている —
    // 1 回だけ数え、ライブタスクを優先しなければならない。
    expect(projection.activeAgents).toEqual([task]);
  });

  // 【補足】完了済み（completed）のツール呼び出しはアクティブとして数えない。
  it('does not count finished transcript agents', () => {
    const projection = buildSessionWorkflowProjection(
      todos,
      [{ ...agentTool('call-build', 'build'), status: 'completed' }],
      [],
    );

    expect(projection.activeAgents).toHaveLength(0);
  });

  // 【補足】異なる親エージェント配下のサブツールが同じ callId（'call-child'）を持っていても、
  // ツール⇔タスクの対応を取り違えないこと。callId 文字列ではなくオブジェクト参照と parentAgentId で
  // 区別しているため、tasksByTool は Map のキーにツールオブジェクトそのものを使う（toBe は参照一致の比較）。
  it('keeps nested tool links separate when call IDs collide', () => {
    const childA = agentTool('call-child', 'build');
    const childB = agentTool('call-child', 'build');
    const rootA = { ...agentTool('call-root-a', 'build'), subTools: [childA] };
    const rootB = { ...agentTool('call-root-b', 'build'), subTools: [childB] };
    const taskA = liveTask({
      id: 'child-a',
      toolUseId: 'call-child',
      parentAgentId: 'root-a',
    });
    const taskB = liveTask({
      id: 'child-b',
      toolUseId: 'call-child',
      parentAgentId: 'root-b',
    });
    const projection = buildSessionWorkflowProjection(
      todos,
      [rootA, rootB],
      [
        liveTask({ id: 'root-a', toolUseId: 'call-root-a' }),
        liveTask({ id: 'root-b', toolUseId: 'call-root-b' }),
        taskA,
        taskB,
      ],
    );

    expect(projection.tasksByTool.get(childA)).toBe(taskA);
    expect(projection.tasksByTool.get(childB)).toBe(taskB);
    expect(projection.toolsByTaskId.get('child-a')).toBe(childA);
    expect(projection.toolsByTaskId.get('child-b')).toBe(childB);
  });

  // 【補足】blockedBy の逆引き（dependentsByTodo: あるステップの完了を待っているステップ一覧）を作ること。
  // 依存されていないステップ（'build'）にはエントリ自体を作らない。
  it('derives dependents once for every step that unblocks another', () => {
    const projection = buildSessionWorkflowProjection(todos, [], []);

    expect(projection.dependentsByTodo.get('prepare')).toEqual([todos[1]]);
    expect(projection.dependentsByTodo.get('build')).toBeUndefined();
  });

  // 【補足】LLM が書く blockedBy には自己参照・計画に無い id・重複が混ざりうるので、それぞれ無視/重複排除すること。
  it('ignores self-references and unknown ids when deriving dependents', () => {
    const selfBlocked: TodoItem[] = [
      { id: 'a', content: 'A', status: 'pending', blockedBy: ['a', 'ghost'] },
      { id: 'b', content: 'B', status: 'pending', blockedBy: ['a', 'a'] },
    ];
    const projection = buildSessionWorkflowProjection(selfBlocked, [], []);

    // 'a' unblocks 'b' exactly once despite the duplicate edge, and never
    // itself; 'ghost' is not in the plan so it contributes no entry.
    // 'a' は辺が重複していても 'b' を 1 回だけ解放し、自分自身は決して解放しない。
    // 'ghost' は計画に無いのでエントリを作らない。
    expect(projection.dependentsByTodo.get('a')).toEqual([selfBlocked[1]]);
    expect(projection.dependentsByTodo.has('ghost')).toBe(false);
  });

  // 【補足】存在しないステップを todo_id に指定したツール呼び出しは、ステップ別の Map に登録しない（未割り当て扱い）。
  it('files a tool pointing at an unknown step as unassigned', () => {
    const projection = buildSessionWorkflowProjection(
      todos,
      [agentTool('call-ghost', 'ghost')],
      [],
    );

    // The graph routes these into its "unassigned" bucket; the projection
    // must not file them under a key nothing ever reads.
    // グラフはこれらを「未割り当て（unassigned）」の枠に振り分ける。projection は、誰も読まないキーの下に登録してはならない。
    expect(projection.toolsByTodo.has('ghost')).toBe(false);
    expect(projection.agentToolsByTodo.has('ghost')).toBe(false);
  });
});

describe('workflowClock', () => {
  // 【補足】時刻表示はブラウザの既定ロケールではなく、アプリで選択された言語に従うこと。時刻が無ければ '--:--'。
  it('formats in the app language rather than the browser default', () => {
    const at = Date.UTC(2026, 0, 2, 15, 4);

    // en-US renders a 12-hour clock with a day period; de-DE renders 24-hour.
    // en-US は AM/PM 付きの 12 時間表記、de-DE は 24 時間表記になるので、両者の結果は異なるはず。
    expect(workflowClock(at, 'en-US')).not.toEqual(workflowClock(at, 'de-DE'));
    expect(workflowClock(undefined, 'en-US')).toBe('--:--');
  });
});
