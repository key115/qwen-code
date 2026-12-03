// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type { DaemonSessionTaskStatus } from '@qwen-code/sdk/daemon';
import type { ACPToolCall, TodoItem } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import { SessionWorkflowCockpit } from './SessionWorkflowCockpit';
import { SessionWorkflowInspector } from './SessionWorkflowInspector';

// Acceptance #10865: the cockpit, the inspector and the graph embedded in
// the cockpit share one projection per render instead of deriving three
// copies. These counters watch both the projection build and the
// task-execution index it carries; a regression re-introduces extra builds
// in the component bodies (App builds exactly one and passes it down).
// In its own file so the module mocks cannot reach the behavioural suites.
//
// 日本語
// 受け入れ条件 #10865: コックピット、Inspector、コックピットに埋め込まれたグラフは、描画ごとに 3 つのコピーを
// 導出するのではなく、1 つの projection を共有する。これらのカウンタは projection の構築と、それが保持する
// タスク実行インデックスの両方を監視する。回帰が起きるとコンポーネント本体で余計な構築が再び発生する
// （App は projection をちょうど 1 つ作って下へ渡す）。
// モジュールのモックが振る舞いテストに及ばないよう、独立したファイルにしている。
//
// 【補足】このファイルの役割: App.tsx が作った projection を props で渡したとき、各表示面（surface）が
// それを再計算せず使い回すこと、また単独で使われた場合は自分で 1 回だけ導出することを、呼び出し回数で検証する。
// vi.hoisted() は vi.mock() の巻き上げ（hoist）より前に評価される共有カウンタを作るための仕組み。
const counts = vi.hoisted(() => ({ projections: 0, indexBuilds: 0 }));

// 【補足】以下 2 つの vi.mock は「本物を呼ぶ前にカウンタを増やすだけ」の部分モック（スパイ）。挙動は本物のまま。
vi.mock('./session-workflow-model', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./session-workflow-model')>();
  return {
    ...actual,
    buildSessionWorkflowProjection: (
      ...args: Parameters<typeof actual.buildSessionWorkflowProjection>
    ) => {
      counts.projections += 1;
      return actual.buildSessionWorkflowProjection(...args);
    },
  };
});

vi.mock('../messages/taskExecutionIndex', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../messages/taskExecutionIndex')>();
  return {
    ...actual,
    createTaskExecutionIndex: (
      ...args: Parameters<typeof actual.createTaskExecutionIndex>
    ) => {
      counts.indexBuilds += 1;
      return actual.createTaskExecutionIndex(...args);
    },
  };
});

// 【補足】モック適用後のモジュールから関数を取り出すため、トップレベル await で動的 import する。
const { buildSessionWorkflowProjection } = await import(
  './session-workflow-model'
);

const todos: TodoItem[] = [
  { id: 'prepare', content: 'Prepare inputs', status: 'completed' },
  {
    id: 'build',
    content: 'Build the thing',
    status: 'in_progress',
    blockedBy: ['prepare'],
  },
  {
    id: 'verify',
    content: 'Verify the thing',
    status: 'pending',
    blockedBy: ['build'],
  },
];

const tools: ACPToolCall[] = [
  {
    callId: 'build-step',
    toolName: 'workflow_step',
    status: 'in_progress',
    args: { todo_id: 'build' },
    subTools: [
      {
        callId: 'build-agent',
        toolName: 'Agent',
        title: 'Build Agent',
        status: 'in_progress',
      },
    ],
  },
];

const tasks: DaemonSessionTaskStatus[] = [
  {
    kind: 'agent',
    id: 'build-task',
    label: 'Build Agent',
    description: 'Building',
    status: 'running',
    startTime: 1,
    runtimeMs: 1_000,
    isBackgrounded: false,
    toolUseId: 'build-agent',
  },
];

// 【補足】テスト用の描画ヘルパー。jsdom 上に div を作り、I18nProvider（言語コンテキスト）で包んで描画する。
// このファイルでは unmount していないが、各テストの検証は描画直後のカウンタと DOM に限られる。
function mount(node: React.ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
  return container;
}

describe('session workflow surfaces share one projection', () => {
  // 【補足】App から共有 projection を渡した場合、Cockpit と Inspector を同時に描画しても
  // projection 構築・インデックス構築がともに 0 回（追加なし）であること。
  it('builds no extra projection or index when the app passes one down', () => {
    // The app-level derivation (App.tsx memoizes one projection per render
    // and hands the same object to every surface). This call is the single
    // build for the whole render; the counters below must stay at zero.
    // アプリ全体での導出を模している（App.tsx は描画ごとに projection を 1 つメモ化し、同じオブジェクトを
    // すべての表示面に渡す）。この呼び出しが描画全体で唯一の構築であり、以降のカウンタは 0 のままでなければならない。
    const shared = buildSessionWorkflowProjection(todos, tools, tasks);
    expect(counts.projections).toBe(1);
    expect(counts.indexBuilds).toBe(1);
    counts.projections = 0;
    counts.indexBuilds = 0;

    const onSelectedTodoIdChange = vi.fn();
    const container = mount(
      <>
        <SessionWorkflowCockpit
          sessionId="session-1"
          connected
          todos={todos}
          tools={tools}
          tasks={tasks}
          projection={shared}
          onSelectedTodoIdChange={onSelectedTodoIdChange}
          onBackToChat={vi.fn()}
          onOpenSubagent={vi.fn()}
        />
        <SessionWorkflowInspector
          todos={todos}
          tools={tools}
          tasks={tasks}
          projection={shared}
          artifacts={[]}
          onSelectedTodoIdChange={onSelectedTodoIdChange}
          onExpandGraph={vi.fn()}
          onOpenSubagent={vi.fn()}
        />
      </>,
    );

    // The cockpit (with its embedded graph) and the inspector rendered from
    // the shared projection without re-deriving it or its task index.
    // コックピット（埋め込みグラフ込み）と Inspector は、共有 projection からそのまま描画され、
    // projection もタスクインデックスも再導出していない。
    expect(counts.projections).toBe(0);
    expect(counts.indexBuilds).toBe(0);
    expect(
      container.querySelector('[data-testid="session-workflow-cockpit"]'),
    ).toBeTruthy();
    // The embedded graph derived its nodes from the same projection.
    // 埋め込みグラフは同じ projection からノードを導出した。
    expect(
      container.querySelector('[data-plan-node-id="verify"]'),
    ).toBeTruthy();
    expect(container.textContent).toContain('Verify the thing');
    // The inspector reads the same state the cockpit header does.
    // Inspector はコックピットのヘッダーと同じ状態を読んでいる。
    expect(container.textContent).toContain('Build the thing');
  });

  // 【補足】projection を渡さずに Cockpit 単体で描画した場合、Cockpit が 1 回だけ導出し、埋め込みグラフはそれを再利用すること。
  it('derives the projection once for a standalone cockpit tree', () => {
    counts.projections = 0;
    counts.indexBuilds = 0;

    const container = mount(
      <SessionWorkflowCockpit
        sessionId="session-1"
        connected
        todos={todos}
        tools={tools}
        tasks={tasks}
        onSelectedTodoIdChange={vi.fn()}
        onBackToChat={vi.fn()}
        onOpenSubagent={vi.fn()}
      />,
    );

    // One projection per render: the cockpit derives it and the embedded
    // graph reuses it — the graph used to rebuild its own grouping, node
    // states and counts from the raw props. One task index per projection.
    // 描画ごとに projection は 1 つ: コックピットが導出し、埋め込みグラフはそれを再利用する — かつてグラフは
    // 生の props から独自にグルーピング・ノード状態・件数を作り直していた。タスクインデックスも projection ごとに 1 つ。
    expect(counts.projections).toBe(1);
    expect(counts.indexBuilds).toBe(1);
    expect(
      container.querySelector('[data-plan-node-id="verify"]'),
    ).toBeTruthy();
  });

  // 【補足】Inspector 単体で描画した場合も、projection・インデックスとも 1 回だけ導出すること。
  it('derives the projection once for a standalone inspector', () => {
    counts.projections = 0;
    counts.indexBuilds = 0;

    const container = mount(
      <SessionWorkflowInspector
        todos={todos}
        tools={tools}
        tasks={tasks}
        artifacts={[]}
        onSelectedTodoIdChange={vi.fn()}
        onExpandGraph={vi.fn()}
        onOpenSubagent={vi.fn()}
      />,
    );

    expect(counts.projections).toBe(1);
    expect(counts.indexBuilds).toBe(1);
    expect(container.textContent).toContain('Verify the thing');
  });
});
