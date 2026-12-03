// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionWorkflowTaskStatus } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { getAgentDescription } from './toolFormatting';
import { SubagentDetailsProvider } from '../../subagentDetailsContext';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import {
  buildWorkflowGraphLayout,
  WORKFLOW_GRAPH_RENDER_LIMITS,
  WorkflowExecutionView,
} from './WorkflowExecutionView';

// 【補足】このファイルの役割: WorkflowExecutionView.tsx（ワークフロー実行を「フェーズごとのレーン＋
// ディスパッチ（サブエージェント起動 1 件）ノード＋依存関係の矢印」のグラフで表示するビュー）のテスト。
// - buildWorkflowGraphLayout(): 描画前のレイアウト計算（純粋関数）を直接呼んで検証する。
// - WorkflowExecutionView: jsdom 上に実際に描画し、data-* 属性やボタンを DOM から探して検証する。
// 主な観点は、計画中フェーズの表示、巨大なグラフの描画数上限、ノード選択・ホバー時の強調、
// 承認待ちの表示、再試行・再実行の比較、実行履歴（フィルタ・エクスポート・削除）、
// そしてノードからサブエージェントの詳細タブを開く条件。
// 1 行目の `@vitest-environment jsdom` は、このファイルを DOM が使える jsdom 環境で実行する指定。

// 【補足】描画したルートを記録し、afterEach でアンマウント・DOM 削除・モックとグローバル差し替えの復元をまとめて行う。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// 【補足】テスト用のワークフロータスクを作るヘルパー。既定の状態は次のとおり:
// - フェーズ: Inspect（完了済み）→ Review（実行中）
// - ディスパッチ: dispatch-1 'Scope mapper'（完了）→ dispatch-2 'Correctness'（実行中・サブエージェント ID あり）
//   と dispatch-3 'Architecture'（待機中）。2 と 3 は dispatch-1 に依存するので矢印は 1→2、1→3 の 2 本。
// overrides で必要な項目だけ上書きする。`1_000` の `_` は数値の桁区切り。
function workflowTask(
  overrides: Partial<DaemonSessionWorkflowTaskStatus> = {},
): DaemonSessionWorkflowTaskStatus {
  return {
    kind: 'workflow',
    id: 'wf-1',
    parentSessionId: 'workflow-parent',
    label: 'review-and-fix',
    description: 'Review and fix',
    status: 'running',
    startTime: 1_000,
    runtimeMs: 2_000,
    isBackgrounded: true,
    currentPhase: 'Review',
    phaseVisits: [
      {
        id: 'phase-1',
        index: 0,
        title: 'Inspect',
        startedAt: 1_000,
        endedAt: 1_200,
      },
      { id: 'phase-2', index: 1, title: 'Review', startedAt: 1_200 },
    ],
    dispatches: [
      {
        id: 'dispatch-1',
        phaseVisitId: 'phase-1',
        label: 'Scope mapper',
        prompt: 'Inspect repository boundaries',
        status: 'completed',
        dependsOn: [],
        queuedAt: 1_010,
        startedAt: 1_020,
        endedAt: 1_100,
      },
      {
        id: 'dispatch-2',
        phaseVisitId: 'phase-2',
        label: 'Correctness',
        prompt: 'Review behavior regressions',
        subagentId: 'correctness-agent-1',
        status: 'running',
        dependsOn: ['dispatch-1'],
        queuedAt: 1_210,
        startedAt: 1_220,
      },
      {
        id: 'dispatch-3',
        phaseVisitId: 'phase-2',
        label: 'Architecture',
        prompt: 'Review ownership boundaries',
        status: 'queued',
        dependsOn: ['dispatch-1'],
        queuedAt: 1_210,
      },
    ],
    agentsDispatched: 3,
    agentsCompleted: 1,
    tokensSpent: 1_200,
    tokenBudgetTotal: 8_000,
    recentLogs: [],
    pendingApprovalCount: 0,
    pendingApprovals: [],
    ...overrides,
  };
}

describe('WorkflowExecutionView', () => {
  // 【補足】保存済み（isHistorical）の完了した実行は、再生（replay）用のスライダー等を出さず、
  // 最終状態のグラフ（全エージェント完了の要約と依存の矢印）だけを表示すること。
  it('shows a saved run as its final graph without replay controls', () => {
    const task = workflowTask({
      isHistorical: true,
      status: 'completed',
      endTime: 3_000,
      agentsCompleted: 3,
      dispatches: workflowTask().dispatches.map((dispatch) => ({
        ...dispatch,
        status: 'completed' as const,
        endedAt: dispatch.endedAt ?? 2_000,
      })),
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={task} />
        </I18nProvider>,
      );
    });

    expect(container.querySelector('[data-run-replay]')).toBeNull();
    expect(container.querySelector('input[type="range"]')).toBeNull();
    expect(container.textContent).not.toContain('Run replay');
    expect(
      container.querySelector('[data-workflow-summary]')?.textContent,
    ).toContain('3/3 agents');
    expect(
      container.querySelector('[data-workflow-edge="dispatch-1:dispatch-2"]'),
    ).not.toBeNull();
  });

  // 【補足】ワークフローが宣言したフェーズ（plannedPhases）のうち、まだ到達していないもの（Fix / Report）を
  // 「計画中」（planned）のレーンとして後ろに追加すること。到達済みの Inspect / Review は通常のレーン（planned なし）。
  it('adds declared phases the run has not reached as planned lanes', () => {
    const task = workflowTask({
      plannedPhases: [
        { title: 'Inspect' },
        { title: 'Review', detail: 'One reviewer per dimension' },
        { title: 'Fix', detail: 'Apply the confirmed findings' },
        { title: 'Report' },
      ],
    });

    const layout = buildWorkflowGraphLayout(task);

    expect(
      layout.lanes.map((lane) => [lane.title, lane.planned ?? null]),
    ).toEqual([
      ['Inspect', null],
      ['Review', null],
      ['Fix', { detail: 'Apply the confirmed findings' }],
      ['Report', {}],
    ]);
    expect(layout.lanes.map((lane) => lane.index)).toEqual([0, 1, 2, 3]);
    expect(layout.omittedLanes).toBe(0);
  });

  // 【補足】完了・失敗した実行や、保存済みで一時停止のまま終わった実行では、未到達のフェーズに今後到達することは
  // ないので計画中レーンを出さないこと。実行中に一時停止しているだけ（isHistorical でない paused）なら再開しうるので出す。
  it('drops planned lanes once the run can no longer reach them', () => {
    const plannedPhases = [{ title: 'Fix' }];
    for (const task of [
      workflowTask({ plannedPhases, status: 'completed' }),
      workflowTask({ plannedPhases, status: 'failed' }),
      workflowTask({ plannedPhases, status: 'paused', isHistorical: true }),
    ]) {
      expect(
        buildWorkflowGraphLayout(task).lanes.some((lane) => lane.planned),
      ).toBe(false);
    }
    expect(
      buildWorkflowGraphLayout(
        workflowTask({ plannedPhases, status: 'paused' }),
      ).lanes.some((lane) => lane.planned),
    ).toBe(true);
  });

  // 【補足】まだ 1 件もディスパッチされていない段階でも、宣言済みフェーズを「Not started」の計画中レーンとして表示し、
  // 「最初のディスパッチを待っています」という空状態の文言やフェーズ無しレーンは出さないこと。
  it('shows the declared phases before the first agent is dispatched', () => {
    const task = workflowTask({
      currentPhase: null,
      phaseVisits: [],
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      plannedPhases: [
        { title: 'Review', detail: 'One reviewer per dimension' },
        { title: 'Verify' },
      ],
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={task} />
        </I18nProvider>,
      );
    });

    const lanes = [...container.querySelectorAll('[data-planned="true"]')];
    expect(
      lanes.map((lane) => lane.getAttribute('data-workflow-lane')),
    ).toEqual(['planned:0', 'planned:1']);
    expect(lanes[0]?.textContent).toContain('Review');
    expect(lanes[0]?.textContent).toContain('Not started');
    expect(lanes[0]?.textContent).toContain('One reviewer per dimension');
    expect(
      container.querySelector('[data-workflow-lane="no-phase"]'),
    ).toBeNull();
    expect(container.textContent).not.toContain(
      'Waiting for the first agent dispatch',
    );
  });

  // 【補足】矢印（edge）は記録された依存（dependsOn）からだけ作り、存在しないディスパッチ ID（'missing'）への
  // 依存は無視すること（推測で線を引かない）。
  it('builds edges only from recorded dispatch dependencies', () => {
    const task = workflowTask();
    task.dispatches[2]!.dependsOn = ['dispatch-1', 'missing'];

    const layout = buildWorkflowGraphLayout(task);

    expect(layout.lanes.map((lane) => lane.title)).toEqual([
      'Inspect',
      'Review',
    ]);
    expect(layout.edges.map(({ from, to }) => [from, to])).toEqual([
      ['dispatch-1', 'dispatch-2'],
      ['dispatch-1', 'dispatch-3'],
    ]);
  });

  // 【補足】80 フェーズ・300 ディスパッチ・依存は前の全ディスパッチという巨大なグラフでも、描画数を上限
  // （WORKFLOW_GRAPH_RENDER_LIMITS: レーン 64 / ノード 240 / 矢印 400）で打ち切り、省略した件数
  // （16 フェーズ・60 エージェント・N 本の接続）を画面に表示すること。上限が無いと DOM が膨れて画面が固まる。
  // 省略してもレーンごとのディスパッチ件数や状態の集計は全件から行われていることも確認する。
  it('keeps a large workflow graph bounded and reports omitted content', () => {
    const phaseVisits = Array.from({ length: 80 }, (_, index) => ({
      id: `large-phase-${index}`,
      index,
      title: `Phase ${index}`,
      startedAt: 1_000 + index,
      endedAt: 2_000 + index,
    }));
    const dispatches = Array.from({ length: 300 }, (_, index) => ({
      id: `large-dispatch-${index}`,
      phaseVisitId: `large-phase-${index % phaseVisits.length}`,
      label: `Agent ${index}`,
      prompt: `Prompt ${index}`,
      status: 'completed' as const,
      dependsOn: Array.from(
        { length: index },
        (_, dependencyIndex) => `large-dispatch-${dependencyIndex}`,
      ),
      queuedAt: 1_000 + index,
      startedAt: 1_100 + index,
      endedAt: 1_200 + index,
    }));
    const task = workflowTask({
      phaseVisits,
      dispatches,
      agentsDispatched: dispatches.length,
      agentsCompleted: dispatches.length,
    });

    const layout = buildWorkflowGraphLayout(task);

    expect(layout.lanes).toHaveLength(WORKFLOW_GRAPH_RENDER_LIMITS.lanes);
    expect(layout.nodes).toHaveLength(WORKFLOW_GRAPH_RENDER_LIMITS.nodes);
    expect(layout.edges).toHaveLength(WORKFLOW_GRAPH_RENDER_LIMITS.edges);
    expect(layout.omittedLanes).toBe(16);
    expect(layout.omittedNodes).toBe(60);
    expect(layout.omittedEdges).toBeGreaterThan(0);
    expect(layout.dispatchCountByLaneId.get('large-phase-0')).toBe(4);
    expect(layout.dispatchStatusById.get('large-dispatch-299')).toBe(
      'completed',
    );

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={task} />
        </I18nProvider>,
      );
    });

    expect(container.querySelectorAll('[data-workflow-lane]')).toHaveLength(
      WORKFLOW_GRAPH_RENDER_LIMITS.lanes,
    );
    expect(container.querySelectorAll('[data-workflow-dispatch]')).toHaveLength(
      WORKFLOW_GRAPH_RENDER_LIMITS.nodes,
    );
    expect(container.querySelectorAll('[data-workflow-edge]')).toHaveLength(
      WORKFLOW_GRAPH_RENDER_LIMITS.edges,
    );
    const omission = container.querySelector('[data-workflow-graph-omission]');
    expect(omission?.textContent).toContain('16 phases');
    expect(omission?.textContent).toContain('60 agents');
    expect(omission?.textContent).toContain(
      `${layout.omittedEdges} connections`,
    );
  });

  // 【補足】ノードをクリックすると、そのディスパッチが選択状態になり、インスペクターにプロンプトが表示されること。
  it('shows the selected dispatch prompt when a node is chosen', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={workflowTask()} />
        </I18nProvider>,
      );
    });

    const architecture = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Architecture'));
    expect(architecture).toBeDefined();
    act(() => architecture!.click());

    expect(container.textContent).toContain('Review ownership boundaries');
    expect(
      container.querySelector('[data-selected-dispatch="dispatch-3"]'),
    ).not.toBeNull();
    expect(container.querySelectorAll('[data-workflow-edge]')).toHaveLength(2);
    expect(
      container.querySelector('[data-active="true"] strong')?.textContent,
    ).toBe('Review');
    expect(container.querySelector('[data-workflow-prompt]')).not.toBeNull();
  });

  // 【補足】新しい実行（task の id が変わる）でディスパッチ ID が使い回されても、前の実行での選択を引き継がず、
  // 選択をリセットすること。初期選択は initialDispatchId() が「承認待ちの持ち主 → 失敗 → 実行中 → 待機中 → 先頭」の
  // 優先順で決めるので、ここでは新しい実行で失敗した dispatch-4 が自動選択されることを確認している。
  it('resets dispatch selection when a new run reuses dispatch ids', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const firstRun = workflowTask({ id: 'wf-first' });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={firstRun} />
        </I18nProvider>,
      );
    });
    const architecture = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Architecture'));
    act(() => architecture!.click());
    expect(
      container.querySelector('[data-selected-dispatch="dispatch-3"]'),
    ).not.toBeNull();

    const secondRun = workflowTask({
      id: 'wf-second',
      dispatches: [
        ...workflowTask().dispatches,
        {
          id: 'dispatch-4',
          phaseVisitId: 'phase-2',
          label: 'New failure',
          prompt: 'Inspect the new failure',
          status: 'failed',
          dependsOn: ['dispatch-3'],
          queuedAt: 1_300,
          startedAt: 1_310,
          endedAt: 1_320,
          error: 'new failure',
        },
      ],
      agentsDispatched: 4,
      agentsCompleted: 2,
    });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={secondRun} />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-selected-dispatch="dispatch-4"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Inspect the new failure');
  });

  // 【補足】ノードにマウスを乗せる、またはキーボードでフォーカスすると、そのノード（active）と直接つながる
  // ノード・矢印（related）を強調し、それ以外（dimmed）を薄くすること。離れると強調が解除されること。
  // キーボードでのフォーカスは選択も兼ねる（インスペクターの表示が切り替わる）。
  it('focuses direct graph connections on hover and keyboard focus', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={workflowTask()} />
        </I18nProvider>,
      );
    });

    const correctness = container.querySelector<HTMLButtonElement>(
      '[data-workflow-dispatch="dispatch-2"]',
    )!;
    const architecture = container.querySelector<HTMLButtonElement>(
      '[data-workflow-dispatch="dispatch-3"]',
    )!;
    const correctnessEdge = container.querySelector(
      '[data-workflow-edge="dispatch-1:dispatch-2"]',
    )!;
    const architectureEdge = container.querySelector(
      '[data-workflow-edge="dispatch-1:dispatch-3"]',
    )!;

    act(() => {
      correctness.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(correctness.getAttribute('data-path-emphasis')).toBe('active');
    expect(
      container
        .querySelector('[data-workflow-dispatch="dispatch-1"]')
        ?.getAttribute('data-path-emphasis'),
    ).toBe('related');
    expect(architecture.getAttribute('data-path-emphasis')).toBe('dimmed');
    expect(correctnessEdge.getAttribute('data-path-emphasis')).toBe('related');
    expect(architectureEdge.getAttribute('data-path-emphasis')).toBe('dimmed');

    act(() => {
      correctness.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    expect(correctnessEdge.hasAttribute('data-path-emphasis')).toBe(false);
    expect(architectureEdge.hasAttribute('data-path-emphasis')).toBe(false);

    act(() => {
      architecture.focus();
    });
    expect(architecture.getAttribute('data-path-emphasis')).toBe('active');
    expect(
      container.querySelector('[data-selected-dispatch="dispatch-3"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-workflow-prompt]')?.textContent).toBe(
      'Review ownership boundaries',
    );
    expect(correctnessEdge.getAttribute('data-path-emphasis')).toBe('dimmed');
    expect(architectureEdge.getAttribute('data-path-emphasis')).toBe('related');

    act(() => architecture.blur());
    expect(correctnessEdge.hasAttribute('data-path-emphasis')).toBe(false);
    expect(architectureEdge.hasAttribute('data-path-emphasis')).toBe(false);
  });

  // 【補足】承認待ちが新たに届いたときは、その承認を持つノードへ自動で選択を移す仕様がある。
  // その判定が誤って、「最新の承認に回答した結果、古い承認が最後尾になった」ケースまで新着と見なさないこと。
  it('keeps the user selection when the newest approval settles', () => {
    // Tracking one last-observed id cannot tell "a new approval arrived"
    // from "the newest was settled and an older one is now last": answering
    // the newest of two made the next poll re-select the older one's owner
    // and yank the inspector off the node the user was reading.
    // 最後に見た ID を 1 つ追跡するだけでは、「新しい承認が届いた」と「最新の承認が処理されて古いものが
    // 最後尾になった」を区別できない。2 件のうち最新に回答すると、次のポーリングで古い承認の持ち主が
    // 再選択され、ユーザーが読んでいたノードからインスペクターが引き剥がされてしまっていた。
    const task = workflowTask();
    task.pendingApprovalCount = 2;
    task.pendingApprovals = [
      {
        approvalId: 'wfap-1',
        subagentId: 'correctness-agent-1',
        name: 'write_file',
        description: 'First',
        at: 1_300,
      },
      {
        approvalId: 'wfap-2',
        subagentId: 'architecture-agent-1',
        name: 'write_file',
        description: 'Second',
        at: 1_400,
      },
    ];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const render = (next: typeof task) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WorkflowExecutionView task={next} />
          </I18nProvider>,
        );
      });

    render(task);

    // The user deliberately inspects a node that owns no approval.
    // ユーザーが、承認を持たないノードを意図的に選んで見ている。
    const manual = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Architecture'));
    expect(manual).toBeDefined();
    act(() => manual!.click());
    expect(
      container.querySelector('[data-selected-dispatch="dispatch-3"]'),
    ).not.toBeNull();

    // The newest approval is answered; the next poll delivers only the older
    // one. That is not a new approval and must not move the selection.
    // 最新の承認に回答済みとなり、次のポーリングでは古い 1 件だけが届く。これは新しい承認ではないので、
    // 選択を動かしてはならない。
    const afterSettle = {
      ...task,
      pendingApprovalCount: 1,
      pendingApprovals: [task.pendingApprovals![0]!],
    };
    render(afterSettle);

    expect(
      container.querySelector('[data-selected-dispatch="dispatch-3"]'),
    ).not.toBeNull();
  });

  // 【補足】承認待ち（ツール実行の許可待ち）は、それを要求したサブエージェントのノード上に表示するが、
  // 承認・拒否のボタンは置かず「チャットで回答してください」と案内するだけにすること
  // （承認操作はチャット側の UI に一本化し、二重の操作口を作らない）。ボタンが 3 つ＝ノード 3 つだけであることで確認する。
  it('locates a pending permission on its dispatch without duplicating approval controls', () => {
    const task = workflowTask();
    task.pendingApprovalCount = 1;
    task.pendingApprovals = [
      {
        approvalId: 'wfap-1',
        subagentId: 'correctness-agent-1',
        name: 'write_file',
        description: 'Update the implementation',
        at: 1_300,
      },
    ];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={task} />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-workflow-approval="wfap-1"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Approval needed');
    expect(container.textContent).toContain('Update the implementation');
    expect(container.textContent).toContain('Respond in chat');
    expect(container.querySelectorAll('button')).toHaveLength(3);
  });

  // 【補足】再試行（startMode: 'retry'）の実行では、元の実行 ID と、記録（journal）から復元して再実行しなかった
  // ディスパッチ（status: 'cached'）の件数を表示すること。
  it('shows how many dispatches were restored from a retry journal', () => {
    const task = workflowTask({
      sourceRunId: 'wf-1',
      startMode: 'retry',
      dispatches: [
        {
          ...workflowTask().dispatches[0]!,
          status: 'cached',
        },
        ...workflowTask().dispatches.slice(1),
      ],
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={task} />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('Retried from wf-1');
    expect(container.textContent).toContain('1 cached');
  });

  // 【補足】全体の再実行（startMode: 'rerun'）で元の実行（sourceTask）が渡されると「Compare runs」ボタンが出て、
  // 押すと（aria-expanded が true になり）元と今回の完了数・トークン数などの比較表が開くこと。
  it('expands a source and current run comparison for a full rerun', () => {
    const sourceTask = workflowTask({
      id: 'wf-source',
      status: 'failed',
      runtimeMs: 5_000,
      agentsDispatched: 4,
      agentsCompleted: 3,
      tokensSpent: 4_000,
    });
    const task = workflowTask({
      id: 'wf-current',
      sourceRunId: sourceTask.id,
      startMode: 'rerun',
      runtimeMs: 2_000,
      agentsDispatched: 3,
      agentsCompleted: 1,
      tokensSpent: 1_200,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView task={task} sourceTask={sourceTask} />
        </I18nProvider>,
      );
    });

    const compare = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Compare runs');
    expect(compare).toBeDefined();
    expect(compare?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-run-comparison]')).toBeNull();

    act(() => compare!.click());

    const comparison = container.querySelector('[data-run-comparison]');
    expect(compare?.getAttribute('aria-expanded')).toBe('true');
    expect(comparison).not.toBeNull();
    expect(comparison?.textContent).toContain('wf-source');
    expect(comparison?.textContent).toContain('wf-current');
    expect(comparison?.textContent).toContain('3/4');
    expect(comparison?.textContent).toContain('1/3');
    expect(comparison?.textContent).toContain('4.0k');
    expect(comparison?.textContent).toContain('1.2k');
  });

  // 【補足】保存済みの実行履歴を開き、履歴の 1 件を選ぶと現在の実行との比較が表示され、
  // もう一度押すと選択が解除されて比較が閉じること（aria-pressed でトグル状態を表す）。
  it('opens saved run history and compares a selected historical run', () => {
    const older = workflowTask({
      id: 'wf-older',
      isHistorical: true,
      status: 'completed',
      startTime: 500,
      runtimeMs: 4_000,
      agentsDispatched: 2,
      agentsCompleted: 2,
      tokensSpent: 700,
    });
    const failed = workflowTask({
      id: 'wf-failed',
      isHistorical: true,
      status: 'failed',
      startTime: 1_000,
      runtimeMs: 5_000,
      agentsDispatched: 4,
      agentsCompleted: 3,
      tokensSpent: 4_000,
    });
    const current = workflowTask({ id: 'wf-current', startTime: 2_000 });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView
            task={current}
            historyTasks={[older, failed]}
          />
        </I18nProvider>,
      );
    });

    const history = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Run history (2)');
    expect(history).toBeDefined();
    act(() => history!.click());

    expect(
      container.querySelector('[data-run-history]')?.textContent,
    ).toContain('wf-failed');
    const failedRun = container.querySelector<HTMLButtonElement>(
      '[data-history-run="wf-failed"]',
    );
    expect(failedRun).not.toBeNull();
    act(() => failedRun!.click());

    const comparison = container.querySelector('[data-run-comparison]');
    expect(comparison?.textContent).toContain('wf-failed');
    expect(comparison?.textContent).toContain('wf-current');
    expect(comparison?.textContent).toContain('3/4');
    expect(comparison?.textContent).toContain('4.0k');

    act(() => failedRun!.click());

    expect(container.querySelector('[data-run-comparison]')).toBeNull();
    expect(failedRun?.getAttribute('aria-pressed')).toBe('false');
  });

  // 【補足】履歴を状態で絞り込み（ここでは failed のみ）、「Export visible」で表示中の履歴だけを JSON で
  // ダウンロードできること。さらに、エクスポートにはラベル・プロンプト・ログ・エラー・承認内容・
  // サブエージェント ID などの機微情報（sensitive）を含めず、ID・状態・時刻・依存関係だけを出すことを確認する。
  // 該当なしのフィルタでは空状態の文言を表示し、エクスポートボタンを無効化する。
  it('filters saved runs and exports only the visible history', async () => {
    const completed = workflowTask({
      id: 'wf-completed',
      isHistorical: true,
      status: 'completed',
      startTime: 2_000,
      endTime: 3_000,
    });
    const failed = workflowTask({
      id: 'wf-failed',
      isHistorical: true,
      status: 'failed',
      startTime: 1_000,
      endTime: 1_500,
      label: 'sensitive workflow label',
      description: 'sensitive workflow description',
      recentLogs: ['sensitive workflow log'],
      error: 'sensitive workflow error',
      pendingApprovalCount: 1,
      pendingApprovals: [
        {
          approvalId: 'wfap-sensitive',
          subagentId: 'sensitive-subagent',
          name: 'sensitive approval name',
          description: 'sensitive approval description',
          at: 1_400,
        },
      ],
      events: [
        {
          id: 'event-1',
          type: 'log',
          at: 1_400,
          message: 'sensitive event log',
        },
      ],
      dispatches: workflowTask().dispatches.map((dispatch) => ({
        ...dispatch,
        label: 'sensitive dispatch label',
        prompt: 'sensitive dispatch prompt',
        subagentId: 'sensitive-subagent',
        error: 'sensitive dispatch error',
      })),
    });
    // 【補足】ダウンロード処理のモック。URL.createObjectURL を差し替えて生成された Blob を捕まえ、
    // <a> 要素の click は何もしないようにする（jsdom では実際のダウンロードができないため）。
    const createObjectURL = vi.fn(() => 'blob:workflow-history');
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL,
      revokeObjectURL: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView
            task={workflowTask({ id: 'wf-current' })}
            historyTasks={[completed, failed]}
          />
        </I18nProvider>,
      );
    });
    const history = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Run history (2)',
    );
    act(() => history?.click());
    const filter = container.querySelector<HTMLSelectElement>(
      '[aria-label="Filter runs"]',
    );
    expect(filter).not.toBeNull();
    act(() => {
      filter!.value = 'failed';
      filter!.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(
      container.querySelector('[data-history-run="wf-failed"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-history-run="wf-completed"]'),
    ).toBeNull();
    const exportButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Export visible',
    );
    act(() => exportButton?.click());

    expect(createObjectURL).toHaveBeenCalledOnce();
    // 【補足】捕まえた Blob を FileReader で文字列に戻し、エクスポート内容を検査する。
    // FileReader はコールバック形式の API なので、new Promise で包んで await できるようにしている。
    const blob = createObjectURL.mock.calls[0]![0] as Blob;
    const text = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error);
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(blob);
    });
    const exported = JSON.parse(text) as {
      runs: Array<{
        id: string;
        dispatches: Array<Record<string, unknown>>;
      }>;
    };
    expect(exported.runs.map((run) => run.id)).toEqual(['wf-failed']);
    expect(exported.runs[0]?.dispatches[0]).toEqual({
      id: 'dispatch-1',
      phaseVisitId: 'phase-1',
      status: 'completed',
      dependsOn: [],
      queuedAt: 1_010,
      startedAt: 1_020,
      endedAt: 1_100,
    });
    expect(text).not.toMatch(
      /sensitive workflow|sensitive dispatch|sensitive approval|sensitive-subagent|sensitive event/,
    );

    act(() => {
      filter!.value = 'cancelled';
      filter!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.textContent).toContain('No saved runs match this filter.');
    expect(exportButton?.disabled).toBe(true);
  });

  // 【補足】保存済みの実行を削除するときは、「Delete」を押しただけでは削除せず、
  // 「Confirm delete」で確認した後に初めて onDeleteHistory が実行 ID 付きで呼ばれること（誤操作防止）。
  it('requires confirmation before deleting an individual saved run', () => {
    const onDeleteHistory = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowExecutionView
            task={workflowTask({ id: 'wf-current' })}
            historyTasks={[
              workflowTask({
                id: 'wf-abcd',
                isHistorical: true,
                status: 'failed',
              }),
            ]}
            onDeleteHistory={onDeleteHistory}
          />
        </I18nProvider>,
      );
    });
    const history = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Run history (1)',
    );
    act(() => history?.click());
    const remove = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Delete',
    );
    act(() => remove?.click());
    expect(onDeleteHistory).not.toHaveBeenCalled();

    const confirm = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Confirm delete',
    );
    act(() => confirm?.click());

    expect(onDeleteHistory).toHaveBeenCalledWith('wf-abcd');
  });
});

// 【補足】ディスパッチのノードから、そのサブエージェントの詳細（会話）タブを開く処理の検証。
// SubagentDetailsProvider の onOpen（モック）に、エージェントのツール呼び出し情報と親セッション ID が
// 渡されるかで判定する。
describe('workflow agent details', () => {
  // 【補足】描画用ヘルパー。documentMode = true なら文書（エクスポート）表示モードで描画する。
  // 戻り値の render で別の task を渡して再描画（ポーリング更新の模擬）でき、node(id) でノードのボタンを取得できる。
  function mount(task = workflowTask(), documentMode = false) {
    const onOpen = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const render = (next: DaemonSessionWorkflowTaskStatus) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <TranscriptRenderModeProvider
              value={documentMode ? 'document' : 'interactive'}
            >
              <SubagentDetailsProvider onOpen={onOpen}>
                <WorkflowExecutionView task={next} />
              </SubagentDetailsProvider>
            </TranscriptRenderModeProvider>
          </I18nProvider>,
        );
      });
    render(task);
    const node = (id: string) =>
      container.querySelector<HTMLButtonElement>(
        `[data-workflow-dispatch="${id}"]`,
      )!;
    return { onOpen, render, node };
  }

  // 【補足】ラベルに "Review: ..." のような「コロン＋空白」が含まれても、エージェントパネルの説明文で
  // "Review" 部分がツール名の接頭辞と誤認されて削られないこと。
  it('preserves colon-space labels in the Agent panel description', () => {
    const task = workflowTask();
    task.dispatches[1].label = 'Review: check regressions';
    const { onOpen, node } = mount(task);
    act(() => node('dispatch-2').click());
    expect(getAgentDescription(onOpen.mock.calls[0][0])).toBe(
      'Review: check regressions',
    );
  });

  // 【補足】詳細タブはクリック（明示的な操作）でだけ開き、初期選択・フォーカス・ポーリングによる再描画では
  // 開かないこと。開くときは、そのディスパッチのサブエージェント ID を callId とする 'agent' ツール呼び出しとして、
  // ワークフローの親セッション ID と一緒に渡すこと。
  it('opens the exact agent on activation, not initial selection, focus or polling', () => {
    const { onOpen, render, node } = mount();
    act(() => node('dispatch-2').focus());
    render(workflowTask({ runtimeMs: 3_000 }));
    expect(onOpen).not.toHaveBeenCalled();
    act(() => node('dispatch-2').click());
    expect(onOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        callId: 'correctness-agent-1',
        toolName: 'agent',
        title: 'Agent: Correctness',
        status: 'in_progress',
        args: {
          description: 'Correctness',
          prompt: 'Review behavior regressions',
        },
      }),
      'workflow-parent',
    );
  });

  // 【補足】終了済み（完了・失敗・キャンセル）のディスパッチでも、保存されたサブエージェント ID で開けること。
  // キャンセルは表示上 'failed' として扱い、元の状態は rawOutput（タスク実行記録）の status に残す。
  it.each(['completed', 'failed', 'cancelled'] as const)(
    'opens %s executions using their own persisted agent identity',
    (status) => {
      const task = workflowTask();
      task.dispatches[1] = { ...task.dispatches[1]!, status, endedAt: 2_000 };
      const { onOpen, node } = mount(task);
      act(() => node('dispatch-2').click());
      expect(onOpen).toHaveBeenCalledWith(
        expect.objectContaining({
          callId: 'correctness-agent-1',
          status: status === 'completed' ? 'completed' : 'failed',
          endTime: 2_000,
          rawOutput: { type: 'task_execution', workflowRunId: 'wf-1', status },
        }),
        'workflow-parent',
      );
    },
  );

  // 【補足】サブエージェントの会話が存在しないディスパッチ（ID 無し・待機中・キャッシュから復元・未開始）は、
  // クリックしても選択（aria-pressed）されるだけで、詳細タブは開かないこと。
  it('keeps missing, queued and cached dispatches as summary-only selections', () => {
    const task = workflowTask();
    task.dispatches[1] = { ...task.dispatches[1]!, status: 'cached' };
    task.dispatches[2] = { ...task.dispatches[2]!, subagentId: 'not-started' };
    const { onOpen, node } = mount(task);
    for (const dispatch of task.dispatches) {
      act(() => node(dispatch.id).click());
      expect(node(dispatch.id).getAttribute('aria-pressed')).toBe('true');
    }
    expect(onOpen).not.toHaveBeenCalled();
  });

  // 【補足】再実行で同じディスパッチ ID に新しいサブエージェント ID が割り当てられたら、新しい ID で開くこと。
  // 実行が切り替わっただけでは自動で開かないこと。
  it('uses the new agent identity after a run changes without opening automatically', () => {
    const { onOpen, render, node } = mount();
    const task = workflowTask({ id: 'rerun' });
    task.dispatches[1] = { ...task.dispatches[1]!, subagentId: 'rerun-agent' };
    render(task);
    expect(onOpen).not.toHaveBeenCalled();
    act(() => node('dispatch-2').click());
    expect(onOpen).toHaveBeenCalledWith(
      expect.objectContaining({ callId: 'rerun-agent' }),
      'workflow-parent',
    );
  });

  // 【補足】保存済みの実行は、現在のセッションではなく、それを実行した元のチャット（parentSessionId）の
  // セッションとして開くこと（サブエージェントの記録はそのセッションの下にあるため）。
  it('opens historical executions with their original parent session', () => {
    const { onOpen, node } = mount(
      workflowTask({ isHistorical: true, parentSessionId: 'original-chat-a' }),
    );
    act(() => node('dispatch-2').click());
    expect(onOpen).toHaveBeenCalledWith(
      expect.objectContaining({ callId: 'correctness-agent-1' }),
      'original-chat-a',
    );
  });

  // 【補足】親セッション ID を持たない旧形式の保存済み実行は、どのセッションのものか推測せず、開かないこと
  // （選択だけはする）。誤ったセッションで開くと別の会話を表示してしまうため。
  it('does not guess the owner of legacy historical executions', () => {
    const { onOpen, node } = mount(
      workflowTask({ isHistorical: true, parentSessionId: undefined }),
    );
    act(() => node('dispatch-2').click());
    expect(onOpen).not.toHaveBeenCalled();
    expect(node('dispatch-2').getAttribute('aria-pressed')).toBe('true');
  });

  // 【補足】文書としてエクスポートした表示（document モード）では、タブを開く操作をしないこと。
  it('does not open agent tabs from document exports', () => {
    const { onOpen, node } = mount(workflowTask(), true);
    act(() => node('dispatch-2').click());
    expect(onOpen).not.toHaveBeenCalled();
  });
});
