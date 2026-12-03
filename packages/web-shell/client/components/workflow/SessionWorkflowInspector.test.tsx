// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import type { ACPToolCall, TodoItem } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import { SessionWorkflowInspector } from './SessionWorkflowInspector';

// 【補足】このファイルの役割: チャット横のサイドパネルでワークフローの進行状況を一覧表示する
// SessionWorkflowInspector（./SessionWorkflowInspector.tsx）の描画・操作テスト。
// Inspector は「ステップ一覧 → 選択ステップの詳細（依存関係・紐づくエージェント・アクティビティ・成果物）」を
// リスト形式で見せ、依存グラフ（DAG）が必要な時だけ「Expand dependency graph」で全画面の
// SessionWorkflowCockpit に切り替える設計になっている。
// 入力は todos（計画ステップ）・tools（ACP のツール呼び出し履歴）・tasks（デーモンが報告する実行中タスク）・
// artifacts（成果物）で、コールバックは vi.fn() のモックにして「呼ばれたか・何の引数で」を検証する。
// 各テストは jsdom 上に div を作って createRoot で描画し、最後に unmount と DOM 除去で後片付けする。

describe('SessionWorkflowInspector', () => {
  // 【補足】基本シナリオの検証:
  // 1) 通常はグラフ（data-plan-node-id を持つノード）を描かずリスト表示にする。
  // 2) 進行中ステップ 'ship' が自動選択され、onSelectedTodoIdChange('ship') で親に通知される。
  // 3) ステップに紐づくエージェントのツール呼び出し数・トークン数が表示される。
  // 4) DOM 上でステップ一覧が詳細より前にある（compareDocumentPosition で順序を確認）。
  // 5) 「Expand dependency graph」ボタンで onExpandGraph、エージェント行のクリックで onOpenSubagent が呼ばれる。
  // shippingAgent は parentToolCallId で workflow_step 呼び出しの子（subTools）としてぶら下がっている点に注意。
  it('keeps routine workflow inspection in a list and escalates the DAG explicitly', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onSelectedTodoIdChange = vi.fn();
    const onExpandGraph = vi.fn();
    const onOpenSubagent = vi.fn();
    const todos: TodoItem[] = [
      { id: 'prepare', content: 'Prepare inputs', status: 'completed' },
      {
        id: 'ship',
        content: 'Ship result',
        status: 'in_progress',
        blockedBy: ['prepare'],
      },
    ];
    const shippingAgent: ACPToolCall = {
      callId: 'ship-agent',
      toolName: 'Agent',
      title: 'Shipping Agent',
      status: 'in_progress',
      parentToolCallId: 'ship-step',
    };
    const tools: ACPToolCall[] = [
      {
        callId: 'ship-step',
        toolName: 'workflow_step',
        status: 'in_progress',
        args: { todo_id: 'ship' },
        subTools: [shippingAgent],
      },
    ];
    const tasks = [
      {
        kind: 'agent' as const,
        id: 'ship-task',
        label: 'Shipping Agent',
        description: 'Publishing the result',
        status: 'running' as const,
        startTime: 1,
        runtimeMs: 5_000,
        isBackgrounded: true,
        toolUseId: 'ship-agent',
        stats: { toolUses: 4, totalTokens: 1_200, durationMs: 5_000 },
      },
    ];

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={todos}
            tools={tools}
            tasks={tasks}
            artifacts={[]}
            onSelectedTodoIdChange={onSelectedTodoIdChange}
            onExpandGraph={onExpandGraph}
            onOpenSubagent={onOpenSubagent}
          />
        </I18nProvider>,
      );
    });

    expect(container.querySelector('[data-plan-node-id]')).toBeNull();
    expect(container.textContent).toContain('Ship result');
    expect(container.textContent).toContain('Prepare inputs');
    expect(container.textContent).toContain('Shipping Agent');
    expect(container.textContent).toContain('4 tool calls');
    expect(container.textContent).toContain('1,200 tokens');
    expect(onSelectedTodoIdChange).toHaveBeenCalledWith('ship');
    const stepList = container.querySelector(
      '[data-testid="workflow-step-list"]',
    );
    const stepDetail = container.querySelector(
      '[data-testid="workflow-step-detail"]',
    );
    expect(
      stepList?.compareDocumentPosition(stepDetail as Node) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const expand = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Expand dependency graph'),
    );
    act(() => expand?.click());
    expect(onExpandGraph).toHaveBeenCalledOnce();

    const agent = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Shipping Agent'),
    );
    act(() => agent?.click());
    expect(onOpenSubagent).toHaveBeenCalledWith(shippingAgent);

    act(() => root.unmount());
    container.remove();
  });

  // 【補足】サブエージェントのセッションがまだ作成中（subagentSessionReady=false）の間は、
  // 「紐づくエージェント」と「アクティビティ」の 2 種類の詳細ボタンを開けないようにすること。
  // - 無効化は disabled 属性ではなく aria-disabled="true" で行う（フォーカスは当てられるが、クリックしても何も起きない）。
  //   disabled にするとフォーカス移動できずキーボード利用者が状態を読めなくなるため、この方式にしている【推測】。
  // - 同じボタン要素のまま ready=true で再描画すると、aria-disabled が外れクリックで onOpenSubagent が 2 回呼ばれる。
  // title="创建中" は zh-CN の「作成中」ツールチップ。
  it('gates both linked-agent and activity detail buttons until ready', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onOpenSubagent = vi.fn();
    const render = (subagentSessionReady: boolean) => {
      const agent: ACPToolCall = {
        callId: 'ship-agent',
        toolName: 'Agent',
        title: 'Shipping Agent',
        status: 'in_progress',
        args: { todo_id: 'ship' },
        subagentSessionReady,
      };
      act(() =>
        root.render(
          <I18nProvider language="zh-CN">
            <SessionWorkflowInspector
              todos={[{ id: 'ship', content: 'Ship', status: 'in_progress' }]}
              tools={[agent]}
              tasks={[
                {
                  kind: 'agent',
                  id: 'ship-task',
                  label: 'Shipping Agent',
                  description: 'Ship',
                  status: 'running',
                  startTime: 1,
                  runtimeMs: 1000,
                  isBackgrounded: false,
                  toolUseId: 'ship-agent',
                },
              ]}
              artifacts={[]}
              onSelectedTodoIdChange={vi.fn()}
              onExpandGraph={vi.fn()}
              onOpenSubagent={onOpenSubagent}
            />
          </I18nProvider>,
        ),
      );
    };
    try {
      render(false);
      const buttons = [
        ...container.querySelectorAll<HTMLButtonElement>(
          'button[title="创建中"]',
        ),
      ];
      expect(buttons).toHaveLength(2);
      for (const button of buttons) {
        expect(button.getAttribute('aria-disabled')).toBe('true');
        button.focus();
        expect(document.activeElement).toBe(button);
        act(() => button.click());
      }
      expect(onOpenSubagent).not.toHaveBeenCalled();
      render(true);
      for (const button of buttons) {
        expect(button.hasAttribute('aria-disabled')).toBe(false);
        expect(button.title).not.toBe('创建中');
        act(() => button.click());
      }
      expect(onOpenSubagent).toHaveBeenCalledTimes(2);
      expect(onOpenSubagent).toHaveBeenCalledWith(
        expect.objectContaining({
          callId: 'ship-agent',
          subagentSessionReady: true,
        }),
      );
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  // R11-2: same input as the overview strip's transcript-only case — one
  // in_progress Agent tool call, no live daemon tasks. The strip reports
  // "Active agents: 1" via the executionStatus fallback; the summary here
  // must not contradict it with a live-only count of 0.
  //
  // 日本語
  // R11-2（レビュー指摘の番号）: 概要ストリップの「トランスクリプトのみ」ケースと同じ入力 — 進行中の Agent
  // ツール呼び出しが 1 件あり、デーモンのライブタスクは無い。ストリップは executionStatus からの
  // フォールバックで「Active agents: 1」と表示するので、ここのサマリーもライブタスクだけ数えた 0 件で
  // 矛盾した表示をしてはならない。
  it('counts transcript-only agents the same as the overview strip', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const todos: TodoItem[] = [
      { id: 'build', content: 'Build', status: 'in_progress' },
    ];
    const tools: ACPToolCall[] = [
      {
        callId: 'build-agent',
        toolName: 'Agent',
        title: 'Build Agent',
        status: 'in_progress',
        args: { todo_id: 'build' },
      },
    ];

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={todos}
            tools={tools}
            tasks={[]}
            artifacts={[]}
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('1 active Agent');

    act(() => root.unmount());
    container.remove();
  });

  // 【補足】詳細パネルの依存関係チップ（上流＝blockedBy、下流＝このステップを待つもの）の検証。
  // チップは id ではなく「番号＋タイトル」で表示され、クリックするとそのステップが選択される。
  it('selects the referenced step from a dependency, by number and title', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onSelectedTodoIdChange = vi.fn();
    const todos: TodoItem[] = [
      { id: 'prepare', content: 'Prepare inputs', status: 'completed' },
      {
        id: 'ship',
        content: 'Ship result',
        status: 'in_progress',
        blockedBy: ['prepare'],
      },
    ];

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={todos}
            tools={[]}
            tasks={[]}
            artifacts={[]}
            selectedTodoId="ship"
            onSelectedTodoIdChange={onSelectedTodoIdChange}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const upstream = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-dependency-prepare"]',
    );
    // The reference reads as the step it points at — the step number the list
    // and graph both show, plus its title — not the bare `prepare` id.
    // 参照は、指す先のステップとして読めるように表示する — 一覧とグラフの両方に出るステップ番号とタイトルであり、
    // 素の `prepare` という id ではない。
    expect(upstream).toBeTruthy();
    expect(upstream?.textContent).toContain('1');
    expect(upstream?.textContent).toContain('Prepare inputs');
    // The host keyboard handlers isolate plan controls through this marker
    // (TasksStatusMessage/ToolApproval early-return on it), so these
    // controls must carry it like the graph's own buttons do.
    // ホスト側のキーボードハンドラーはこのマーカーでプラン操作用コントロールを切り分けている
    // （TasksStatusMessage/ToolApproval はこれがあると早期 return する）ので、グラフ自身のボタンと同様に
    // これらのコントロールにも付けなければならない。
    // 【補足】付け忘れると、チップ上で押したキー（Enter など）がツール承認などのショートカットとして誤作動しうる。
    expect(upstream?.hasAttribute('data-plan-interactive')).toBe(true);

    onSelectedTodoIdChange.mockClear();
    act(() => upstream?.click());
    expect(onSelectedTodoIdChange).toHaveBeenCalledWith('prepare');

    // Downstream too: the two directions render through the same helper but
    // read from different sources (`blockedBy` vs the projection's
    // `dependentsByTodo`), so covering one does not cover the other.
    // 下流側も確認する: 2 方向は同じヘルパーで描画されるが、読み出し元が異なる（`blockedBy` と、
    // プロジェクション（projection）の `dependentsByTodo`）ため、片方をテストしても他方はカバーされない。
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={todos}
            tools={[]}
            tasks={[]}
            artifacts={[]}
            selectedTodoId="prepare"
            onSelectedTodoIdChange={onSelectedTodoIdChange}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    const downstream = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-dependency-ship"]',
    );
    expect(downstream?.textContent).toContain('2');
    expect(downstream?.textContent).toContain('Ship result');
    expect(downstream?.hasAttribute('data-plan-interactive')).toBe(true);
    onSelectedTodoIdChange.mockClear();
    act(() => downstream?.click());
    expect(onSelectedTodoIdChange).toHaveBeenCalledWith('ship');

    act(() => root.unmount());
    container.remove();
  });

  it('dedups a repeated dependency id in the upstream list', () => {
    // blockedBy is model-authored and can repeat an id; without the dedup
    // the list rendered two links sharing one key.
    // blockedBy はモデル（LLM）が書くので同じ id が重複しうる。重複除去しないと、一覧に同じ key を持つ
    // リンクが 2 つ描画されてしまう（React の key 重複警告・描画不整合の原因になる）。
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const todos: TodoItem[] = [
      { id: 'prepare', content: 'Prepare inputs', status: 'completed' },
      {
        id: 'ship',
        content: 'Ship result',
        status: 'in_progress',
        blockedBy: ['prepare', 'prepare'],
      },
    ];

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={todos}
            tools={[]}
            tasks={[]}
            artifacts={[]}
            selectedTodoId="ship"
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelectorAll('[data-testid="workflow-dependency-prepare"]'),
    ).toHaveLength(1);

    act(() => root.unmount());
    container.remove();
  });

  it('drops a self-reference from the upstream list', () => {
    // The projection's dependentsByTodo builder skips self-blocks
    // (session-workflow-model.ts), and the DAG draws no edge for them; the
    // inspector's upstream filter must apply the same rule, or a todo
    // naming itself in blockedBy renders a chip that only re-selects the
    // already-selected step.
    // プロジェクションの dependentsByTodo 構築処理は自己参照（自分自身を blockedBy に書く）を飛ばし
    // （session-workflow-model.ts）、DAG もその辺を描かない。Inspector の上流フィルタも同じ規則を
    // 適用しなければならない。さもないと blockedBy に自分を書いた TODO に、すでに選択中のステップを
    // 選び直すだけのチップが表示されてしまう。
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const todos: TodoItem[] = [
      { id: 'prepare', content: 'Prepare inputs', status: 'completed' },
      {
        id: 'ship',
        content: 'Ship result',
        status: 'in_progress',
        blockedBy: ['ship', 'prepare'],
      },
    ];

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={todos}
            tools={[]}
            tasks={[]}
            artifacts={[]}
            selectedTodoId="ship"
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="workflow-dependency-ship"]'),
    ).toBeNull();
    expect(
      container.querySelectorAll('[data-testid="workflow-dependency-prepare"]'),
    ).toHaveLength(1);

    act(() => root.unmount());
    container.remove();
  });

  // 【補足】アクティビティ一覧はプレビューとして先頭 6 件までに制限されるが、「すべて表示」ボタン
  // （workflow-activity-show-all）で全 8 件に到達できること。ボタンには総数 8 が表示され、展開後は消える。
  // activityList() は「時刻（例: 0:01）で始まるボタン」をアクティビティ行とみなして数えるヘルパー。
  it('keeps every activity row reachable past the preview cap', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const todos: TodoItem[] = [
      { id: 'build', content: 'Build', status: 'in_progress' },
    ];
    const tools: ACPToolCall[] = Array.from({ length: 8 }, (_, index) => ({
      callId: `agent-${index}`,
      toolName: 'Agent',
      title: `Agent ${index}`,
      status: 'completed' as const,
      args: { todo_id: 'build' },
    }));
    const tasks = tools.map((tool, index) => ({
      kind: 'agent' as const,
      id: `task-${index}`,
      label: `Agent ${index}`,
      description: `Ran step ${index}`,
      status: 'completed' as const,
      startTime: 1_000 + index,
      endTime: 2_000 + index,
      runtimeMs: 1_000,
      isBackgrounded: true,
      toolUseId: tool.callId,
    }));

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={todos}
            tools={tools}
            tasks={tasks}
            artifacts={[]}
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const activityList = () =>
      Array.from(container.querySelectorAll('button')).filter((button) =>
        /^\d{1,2}:\d{2}/.test(button.textContent?.trim() ?? ''),
      );
    const beforeExpand = activityList().length;
    const showAll = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-activity-show-all"]',
    );
    // The count beside the list reports the true total, so the cap has to be
    // an invitation rather than a silent truncation.
    // 一覧横の件数は本当の総数を表示するので、上限は黙って切り捨てるのではなく「続きを見る」誘導でなければならない。
    expect(beforeExpand).toBe(6);
    expect(showAll?.textContent).toContain('8');
    // Same host-keyboard isolation as the dependency links above.
    // 上の依存リンクと同じく、ホストのキーボード処理から切り離すためのマーカー。
    expect(showAll?.hasAttribute('data-plan-interactive')).toBe(true);

    act(() => showAll?.click());
    expect(activityList().length).toBe(8);
    expect(
      container.querySelector('[data-testid="workflow-activity-show-all"]'),
    ).toBeNull();

    act(() => root.unmount());
    container.remove();
  });

  // 【補足】成果物（deliverable）の表示名の規則: ワークスペース内のファイル（workspacePath あり）は
  // タイトルではなくファイル名で表示し、リンク型（kind: 'link'）の成果物はタイトルを表示する。
  // `as DaemonSessionArtifact[]` は型アサーション（Java のキャストに近いが実行時チェックはない）で、
  // テストに不要な必須フィールドを省略するために使っている。
  it('shows a workspace deliverable by filename and keeps a link title', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={[
              {
                id: 'prepare',
                content: 'Prepare inputs',
                status: 'completed',
              },
            ]}
            tools={[]}
            tasks={[]}
            artifacts={
              [
                {
                  id: 'pptx',
                  kind: 'document',
                  status: 'available',
                  title: 'artifact_test 节点创建报告 PPT',
                  workspacePath: 'artifact_test_节点创建报告.pptx',
                },
                {
                  id: 'link',
                  kind: 'link',
                  status: 'available',
                  title: 'Table details',
                },
              ] as DaemonSessionArtifact[]
            }
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('artifact_test_节点创建报告.pptx');
    expect(container.textContent).not.toContain(
      'artifact_test 节点创建报告 PPT',
    );
    expect(container.textContent).toContain('Table details');

    act(() => root.unmount());
    container.remove();
  });
});
