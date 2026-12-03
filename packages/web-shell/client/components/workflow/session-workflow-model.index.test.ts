// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionAgentTaskStatus,
  DaemonSessionTaskStatus,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall, TodoItem } from '../../adapters/types';

// 【補足】このファイルの役割: buildSessionWorkflowProjection()（./session-workflow-model.ts）の
// 性能上の回帰テスト。「タスク実行インデックス（task execution index）」の構築が、計画の大きさに
// かかわらず 1 回だけであることを、構築関数をモックで包んで呼び出し回数を数えることで検証する。
// この projection は SessionWorkflowInspector / SessionWorkflowCockpit / PlanExecutionView の描画ごとに
// 呼ばれるため、無駄な再構築があると大きな計画で描画が重くなる。

// The projection used to delegate to `getPlanNodeState` (once per todo) and
// `nestedTasksForTool` (once per tool), each of which privately rebuilt the
// task execution index — O((todos + tools) x tasks) for an index that only
// depends on `tasks`. Those private rebuilds are module-internal and so
// invisible to this mock, which is exactly what makes the assertion sharp:
// before the fix the projection built nothing itself and this counter read 0.
// This lives in its own file so the module mock cannot reach the behavioural
// suite next to it.
//
// 日本語
// かつて projection は `getPlanNodeState`（TODO ごとに 1 回）と `nestedTasksForTool`（ツールごとに 1 回）に
// 処理を委譲しており、それぞれが内部でタスク実行インデックスを作り直していた — `tasks` だけに依存する
// インデックスなのに O((todos + tools) x tasks) の計算量だった。それらの内部的な再構築はモジュール内部の
// 呼び出しなのでこのモックからは見えない。だからこそアサーションが鋭くなる: 修正前は projection 自身が
// 何も構築しておらず、このカウンタは 0 だった。
// モジュールのモックが隣の振る舞いテスト（session-workflow-model.test.ts）に影響しないよう、別ファイルにしている。
//
// 【補足】vi.hoisted() は vi.mock() より前（ファイル読み込み時）に評価される変数を作る仕組み。
// vi.mock() はファイル先頭へ自動的に巻き上げ（hoist）られるため、普通の const ではモック内から参照できない。
const indexBuilds = vi.hoisted(() => ({ count: 0 }));

// 【補足】taskExecutionIndex モジュールを部分モックする。importOriginal() で本物を取得し、
// createTaskExecutionIndex だけを「回数を数えてから本物を呼ぶ」ラッパー（スパイ）に差し替える。
vi.mock('../messages/taskExecutionIndex', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../messages/taskExecutionIndex')>();
  return {
    ...actual,
    createTaskExecutionIndex: (
      ...args: Parameters<typeof actual.createTaskExecutionIndex>
    ) => {
      indexBuilds.count += 1;
      return actual.createTaskExecutionIndex(...args);
    },
  };
});

// 【補足】モックを確実に適用した後でテスト対象を読み込むため、トップレベル await の動的 import を使っている（ESM の機能）。
const { buildSessionWorkflowProjection } = await import(
  './session-workflow-model'
);

// 【補足】以下はテストデータ生成ヘルパー。todo() は計画ステップ、agentTool() は todo_id 付きの Agent ツール呼び出し、
// liveTask() はそのツール呼び出し（toolUseId）に対応するデーモン側の実行中タスクを作る。
// `...(cond ? { blockedBy } : {})` は条件付きでプロパティを追加するスプレッド構文の定番イディオム。
function todo(id: string, blockedBy?: string[]): TodoItem {
  return {
    id,
    content: `Step ${id}`,
    status: 'in_progress',
    ...(blockedBy ? { blockedBy } : {}),
  };
}

function agentTool(callId: string, todoId: string): ACPToolCall {
  return {
    callId,
    toolName: 'Agent',
    title: `Agent ${callId}`,
    status: 'in_progress',
    args: { todo_id: todoId },
  };
}

function liveTask(id: string, toolUseId: string): DaemonSessionAgentTaskStatus {
  return {
    kind: 'agent',
    id,
    label: id,
    description: '',
    status: 'running',
    startTime: 1,
    runtimeMs: 1,
    isBackgrounded: false,
    toolUseId,
  };
}

describe('buildSessionWorkflowProjection index reuse', () => {
  // 【補足】12 ステップの直列チェーン（各ステップが 1 つ前に依存）と、それぞれに対応するツール・タスクを用意し、
  // projection を 1 回構築したときインデックス構築がちょうど 1 回であることを確認する。
  it('builds the task execution index once regardless of plan size', () => {
    const todos = Array.from({ length: 12 }, (_, index) =>
      todo(`step-${index}`, index === 0 ? undefined : [`step-${index - 1}`]),
    );
    const tools = todos.map((item, index) =>
      agentTool(`call-${index}`, item.id),
    );
    const tasks = tools.map((tool, index) =>
      liveTask(`agent-${index}`, tool.callId),
    ) as readonly DaemonSessionTaskStatus[];

    indexBuilds.count = 0;
    buildSessionWorkflowProjection(todos, tools, tasks);

    expect(indexBuilds.count).toBe(1);
  });
});
