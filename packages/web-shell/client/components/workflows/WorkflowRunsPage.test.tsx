// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionAgentTaskStatus,
  DaemonSessionWorkflowTasksStatus,
  DaemonSessionWorkflowTaskStatus,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';

// 【補足】このファイルの役割: Web Shell の「Workflows」ページ（./WorkflowRunsPage.tsx、App.tsx から表示）の描画テスト。
// このページは 3 つのタブ（Saved=保存済みワークフロー定義 / Running=実行中 / History=終了済み履歴）を持ち、
// デーモン（バックエンドの常駐プロセス）から取得したタスク一覧と、保存済みワークフロー一覧を表示する。
// デーモンとの通信部分（@qwen-code/web-shell/daemon-react-sdk の useActions / useConnection フック）を
// vi.mock で差し替え、各 API の戻り値をテストごとに制御して、読み込み失敗・セッション切り替え・
// 古い非同期結果の無視（レースコンディション対策）などを検証する。

// 【補足】型エイリアス。後半のテストで読みやすい名前として使う。
type DaemonSessionTasksStatus = DaemonSessionWorkflowTasksStatus;

// 【補足】vi.hoisted() で、vi.mock() の巻き上げより前に評価されるモック群を作る。
// actionsMock は useActions() が返す「デーモンへの操作関数」群、connectionMock は useConnection() が返す
// 接続情報（現在のセッション ID・利用可能なコマンド/保存済みワークフロー一覧）。
// connectionMock はテスト中に直接書き換えてセッション切り替えなどを再現する（afterEach で元に戻す）。

const {
  actionsMock,
  connectionMock,
  getTasksMock,
  getWorkflowTasksMock,
  refreshCommandsMock,
  runSavedWorkflowMock,
  readSavedWorkflowMock,
} = vi.hoisted(() => {
  // Two distinct mocks on purpose: aliasing them hid which route the page
  // binds, and the legacy getTasks route returns no workflow tasks at all
  // (buildSessionTasksStatus without includeWorkflows), so a flip to it
  // empties every tab in production while the suite stays green.
  // 意図的に 2 つの別々のモックにしている: 同じモックを共有させると、ページがどちらのルートを使っているかが
  // 見えなくなる。旧来の getTasks ルートはワークフロータスクを一切返さない（includeWorkflows なしの
  // buildSessionTasksStatus）ため、もしそちらに切り替わると本番では全タブが空になるのに、テストは緑のままになってしまう。
  const getTasks = vi.fn();
  const getWorkflowTasks = vi.fn();
  const refreshCommands = vi.fn();
  const runSavedWorkflow = vi.fn();
  const readSavedWorkflow = vi.fn();
  return {
    getTasksMock: getTasks,
    getWorkflowTasksMock: getWorkflowTasks,
    refreshCommandsMock: refreshCommands,
    runSavedWorkflowMock: runSavedWorkflow,
    readSavedWorkflowMock: readSavedWorkflow,
    actionsMock: {
      getTasks,
      getWorkflowTasks,
      refreshCommands,
      runSavedWorkflow,
      readSavedWorkflow,
      cancelTask: vi.fn(),
      controlWorkflowTask: vi.fn(),
    },
    connectionMock: {
      sessionId: 'session-1' as string | undefined,
      supportedCommands: {
        v: 1 as const,
        sessionId: 'session-1',
        availableCommands: [],
        availableSkills: [],
        savedWorkflows: [] as Array<{
          name: string;
          source: 'project' | 'user' | 'extension';
        }>,
      },
    },
  };
});

// 【補足】ページが使う 2 つのフックだけを差し替える。モック後にページを読み込むため、下で動的 import している。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => actionsMock,
  useConnection: () => connectionMock,
}));

const { WorkflowRunsPage } = await import('./WorkflowRunsPage');
const createViaChatMock = vi.fn();
const workflowRunStartedMock = vi.fn();

// 【補足】React に「act() を使うテスト環境である」と伝えるフラグ。未設定だと act() 関連の警告が出る。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// 【補足】各テスト後に、描画したルートをすべて unmount し、書き換えた接続情報とモックの状態を初期値に戻す。
// mockReset() は呼び出し履歴と設定済みの戻り値の両方を消すので、既定の戻り値をその後で再設定している。
afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  connectionMock.sessionId = 'session-1';
  connectionMock.supportedCommands.savedWorkflows = [];
  getTasksMock.mockReset();
  getWorkflowTasksMock.mockReset();
  refreshCommandsMock.mockReset();
  runSavedWorkflowMock.mockReset();
  readSavedWorkflowMock.mockReset();
  createViaChatMock.mockReset();
  workflowRunStartedMock.mockReset();
  refreshCommandsMock.mockResolvedValue(undefined);
  runSavedWorkflowMock.mockResolvedValue({ started: true });
});

// 【補足】テストデータ生成ヘルパー。workflowTask() は実行中のワークフロータスク（overrides で状態を上書き可）、
// agentTask() はワークフローではない通常のエージェントタスク（どのタブにも出てはいけない対照データ）。
function workflowTask(
  id: string,
  label: string,
  overrides: Partial<DaemonSessionWorkflowTaskStatus> = {},
): DaemonSessionWorkflowTaskStatus {
  return {
    kind: 'workflow',
    id,
    workflowName: label,
    label,
    description: label,
    status: 'running',
    startTime: 1_000,
    runtimeMs: 5_000,
    isBackgrounded: true,
    currentPhase: 'Inspect',
    phaseVisits: [
      {
        id: `${id}-phase`,
        index: 0,
        title: 'Inspect',
        startedAt: 1_000,
      },
    ],
    dispatches: [],
    agentsDispatched: 0,
    agentsCompleted: 0,
    tokensSpent: 0,
    tokenBudgetTotal: null,
    recentLogs: [],
    pendingApprovalCount: 0,
    pendingApprovals: [],
    ...overrides,
  };
}

function agentTask(): DaemonSessionAgentTaskStatus {
  return {
    kind: 'agent',
    id: 'agent-1',
    label: 'ordinary-agent',
    description: 'Not a workflow',
    status: 'running',
    startTime: 2_000,
    runtimeMs: 2_000,
    isBackgrounded: true,
    subagentType: 'general-purpose',
  };
}

// 【補足】ページを描画するヘルパー。async の act() を使い、初回読み込み（Promise）の解決まで待ってから返す。
async function mountPage() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });

  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <WorkflowRunsPage
          onCreateViaChat={createViaChatMock}
          onWorkflowRunStarted={workflowRunStartedMock}
        />
      </I18nProvider>,
    );
  });

  return container;
}

// 【補足】タスク取得 API の戻り値（スナップショット）を設定してから描画するヘルパー。
async function renderPage(snapshot: DaemonSessionWorkflowTasksStatus) {
  getWorkflowTasksMock.mockResolvedValue(snapshot);
  refreshCommandsMock.mockResolvedValue(undefined);
  runSavedWorkflowMock.mockResolvedValue({ started: true });
  return mountPage();
}

// 【補足】ラベル文字列を含むボタン（タブ）を探してフォーカス＋クリックし、タブ切り替えを反映させるヘルパー。
// `await Promise.resolve()` はマイクロタスクを 1 回進めて、非同期の状態更新を act() 内で確定させるための定番の書き方。
async function selectTab(container: HTMLElement, label: string) {
  const tab = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button'),
  ).find((button) => button.textContent?.includes(label));
  expect(tab).toBeDefined();
  await act(async () => {
    tab!.focus();
    tab!.click();
    await Promise.resolve();
  });
}

describe('WorkflowRunsPage', () => {
  // 【補足】ツールバーの「New」ボタンで、チャット経由のワークフロー作成（onCreateViaChat）が始まること。
  it('starts workflow creation from the toolbar', async () => {
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [],
    });

    const createButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('New'));
    expect(createButton).toBeDefined();

    await act(async () => createButton!.click());

    expect(createViaChatMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】ページを開くと直接タブ本体（空の Saved タブ）が表示され、ワークフロー対応のルート（getWorkflowTasks）を使うこと。
  it('opens directly on compact workflow navigation', async () => {
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [],
    });

    // The tab body itself has to be on screen — the toolbar alone renders
    // whether or not the page opened directly onto the tabs, and the two
    // strings this used to guard exist nowhere in the repo, so they could
    // never fail.
    // タブ本体そのものが画面に出ている必要がある — ツールバーだけなら、ページがタブを直接開いたかどうかに
    // 関係なく描画される。また以前このテストが確認していた 2 つの文字列はリポジトリのどこにも存在せず、
    // 失敗しようがなかった。
    expect(container.textContent).toContain('No reusable workflows saved yet');
    expect(
      container.querySelector('button[aria-label="Refresh"]'),
    ).not.toBeNull();
    // The page must read the workflow-aware route: the legacy one returns
    // no workflow tasks at all, which empties every tab.
    // ページはワークフロー対応のルートを読まなければならない: 旧ルートはワークフロータスクを一切返さず、全タブが空になる。
    expect(getWorkflowTasksMock).toHaveBeenCalled();
    expect(getTasksMock).not.toHaveBeenCalled();
  });

  // 【補足】補助的なコマンド一覧の再取得（refreshCommands）だけが失敗しても、タスク一覧は正常に表示されること。
  it('loads the page when only the auxiliary commands refresh fails', async () => {
    // refreshCommands is not load-bearing: coupling it into the same
    // Promise.all as the task fetch discarded an already-fetched snapshot
    // and hid all three tabs behind the failure banner, so a persistently
    // failing refresh made the page unusable while task status worked. It
    // reports itself through its own notice before throwing.
    // refreshCommands は必須ではない: タスク取得と同じ Promise.all に結び付けていたため、取得済みのスナップショットが
    // 捨てられ、3 つのタブすべてが失敗バナーの裏に隠れていた。そのため refresh が失敗し続けると、タスク状態は
    // 取れているのにページが使えなくなっていた。refreshCommands は例外を投げる前に自分専用の通知で失敗を知らせる。
    // 【補足】Promise.all は 1 つでも reject すると全体が reject になる点が原因（Java の CompletableFuture.allOf と同様）。
    getWorkflowTasksMock.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [workflowTask('workflow-live', 'live-review')],
    });
    refreshCommandsMock.mockRejectedValue(new Error('boom'));
    runSavedWorkflowMock.mockResolvedValue({ started: true });

    const container = await mountPage();

    expect(container.textContent).not.toContain('Failed to load workflow runs');
    expect(container.textContent).toContain('Running1');
    expect(getWorkflowTasksMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】セッションを切り替えたら、前のセッションの読み込み失敗バナーを消すこと。
  it("drops the previous session's load failure when the session changes", async () => {
    // reload clears loadError only on success, so without a reset the old
    // session's banner renders over the new one — indefinitely if the new
    // session's load hangs.
    // reload は成功時にしか loadError を消さないので、リセットしないと古いセッションのバナーが新しいセッションの
    // 上に表示され続ける — 新しいセッションの読み込みが終わらなければ無期限に。
    getWorkflowTasksMock.mockRejectedValueOnce(new Error('boom'));
    refreshCommandsMock.mockResolvedValue(undefined);
    const container = await mountPage();
    expect(container.textContent).toContain('Failed to load workflow runs');

    // Session B's load never settles.
    // セッション B の読み込みは永遠に完了しない（解決しない Promise を返す）。
    getWorkflowTasksMock.mockReturnValue(new Promise(() => {}));
    connectionMock.sessionId = 'session-2';
    connectionMock.supportedCommands.sessionId = 'session-2';
    const root = mounted.at(-1)!.root;
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkflowRunsPage
            onCreateViaChat={createViaChatMock}
            onWorkflowRunStarted={workflowRunStartedMock}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).not.toContain('Failed to load workflow runs');
  });

  // 【補足】実行中のワークフローは Running タブ、終了済み（isHistorical）は History タブに分かれ、
  // ワークフローではない通常エージェントはどちらにも出ないこと。
  it('separates active runs from saved and terminal history', async () => {
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [
        workflowTask('workflow-live', 'live-review'),
        workflowTask('workflow-history', 'saved-review', {
          status: 'failed',
          endTime: 8_000,
          isHistorical: true,
        }),
        agentTask(),
      ],
    });

    // The two run panes are forceMount'd so their pollers keep the badge
    // counts live while the user browses the Saved tab — Radix keeps the
    // inactive one in the DOM but hidden, so separation is asserted on the
    // visible pane, not on the whole container.
    // data-state is Radix's own signal and is independent of HOW the pane
    // is hidden (the forced ones are hidden by this page's CSS, which jsdom
    // does not apply).
    // 2 つの実行ペインは forceMount されている。これはユーザーが Saved タブを見ている間も、各ペインの
    // ポーリング処理がバッジの件数を最新に保つため — Radix（UI ライブラリ）は非アクティブなペインを DOM に
    // 残したまま隠すので、分離の確認はコンテナ全体ではなく「表示中のペイン」に対して行う。
    // data-state は Radix 自身の状態シグナルで、ペインを「どう」隠しているかには依存しない
    // （強制マウントされたペインはこのページの CSS で隠されており、jsdom はその CSS を適用しない）。
    const visibleText = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          '[data-slot="tabs-content"][data-state="active"]',
        ),
      )
        .map((pane) => pane.textContent ?? '')
        .join('');

    await selectTab(container, 'Running');

    expect(visibleText()).toContain('live-review');
    expect(visibleText()).not.toContain('saved-review');
    expect(visibleText()).not.toContain('ordinary-agent');

    await selectTab(container, 'History');

    expect(visibleText()).toContain('saved-review');
    expect(visibleText()).not.toContain('live-review');
    expect(visibleText()).not.toContain('ordinary-agent');
  });

  // 【補足】保存済みワークフローを出所（project / user / extension）別の説明付きで一覧表示し、
  // 「Run」ボタンで runSavedWorkflow を呼んで、開始後は Running タブへ自動で切り替わること。
  it('lists reusable project and user workflows and starts a new run', async () => {
    connectionMock.supportedCommands.savedWorkflows = [
      { name: 'deep-review', source: 'project' },
      { name: 'release-check', source: 'user' },
      { name: 'gcp:audit', source: 'extension' },
    ];
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [workflowTask('workflow-started', 'deep-review')],
    });
    // After renderPage, which resets this mock to a bare { started: true }
    // — programming it earlier meant the taskId/status payload never
    // reached the component.
    // renderPage の後で設定する。renderPage はこのモックを素の { started: true } に再設定するため、
    // 先に設定していた頃は taskId/status を含む戻り値がコンポーネントに届いていなかった。
    runSavedWorkflowMock.mockResolvedValue({
      started: true,
      taskId: 'workflow-started',
      status: 'running',
    });

    expect(container.textContent).toContain('/deep-review');
    expect(container.textContent).toContain('Available in this project');
    expect(container.textContent).toContain('/release-check');
    expect(container.textContent).toContain('Available across projects');
    expect(container.textContent).toContain('/gcp:audit');
    expect(container.textContent).toContain(
      'Provided by an installed extension',
    );
    const extensionEntry = container.querySelector('[data-scope="extension"]');
    expect(
      extensionEntry?.querySelector('[data-slot="badge"]')?.textContent,
    ).toBe('Extension');

    const runButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Run deep-review"]',
    );
    expect(runButton).not.toBeNull();
    await act(async () => runButton!.click());

    expect(runSavedWorkflowMock).toHaveBeenCalledWith('deep-review');
    expect(workflowRunStartedMock).toHaveBeenCalledOnce();
    const runningTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Running'));
    expect(runningTab?.getAttribute('aria-selected')).toBe('true');
    expect(container.textContent).toContain('deep-review');
  });

  // 【補足】保存済みワークフローの詳細を展開すると、readSavedWorkflow で定義を読み込み、説明・使いどころ・
  // フェーズ・スクリプトパス・この定義の実行履歴件数を表示すること。ソースは「Show source」で初めて表示し、
  // もう一度トグルを押すと閉じる（aria-expanded も false に戻る）。
  it('expands a saved workflow into its definition, recent runs, and source', async () => {
    connectionMock.supportedCommands.savedWorkflows = [
      { name: 'deep-review', source: 'project' },
    ];
    const script = [
      'export const meta = {',
      "  name: 'deep-review',",
      "  description: 'Review a branch in depth',",
      "  whenToUse: 'Before merging risky changes',",
      "  phases: [{ title: 'Scan', detail: 'collect files' }, { title: 'Verify' }],",
      '}',
      "return await agent('go')",
    ].join('\n');
    readSavedWorkflowMock.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      name: 'deep-review',
      source: 'project',
      scriptPath: '/repo/.qwen/workflows/deep-review.js',
      script,
      meta: {
        name: 'deep-review',
        description: 'Review a branch in depth',
        whenToUse: 'Before merging risky changes',
        phases: [
          { title: 'Scan', detail: 'collect files' },
          { title: 'Verify' },
        ],
      },
    });
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [
        workflowTask('workflow-done', 'Release readiness', {
          workflowName: 'deep-review',
          status: 'completed',
          endTime: 8_000,
          isHistorical: true,
        }),
        workflowTask('workflow-other', 'Release readiness', {
          workflowName: 'release-check',
        }),
      ],
    });

    expect(container.querySelector('[data-workflow-detail]')).toBeNull();
    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show details for deep-review"]',
    );
    expect(toggle).not.toBeNull();
    expect(toggle!.getAttribute('aria-expanded')).toBe('false');

    await act(async () => toggle!.click());

    expect(readSavedWorkflowMock).toHaveBeenCalledWith('deep-review');
    expect(toggle!.getAttribute('aria-expanded')).toBe('true');
    const detail = container.querySelector(
      '[data-workflow-detail="deep-review"]',
    );
    expect(detail).not.toBeNull();
    expect(detail!.textContent).toContain('Review a branch in depth');
    expect(detail!.textContent).toContain('Before merging risky changes');
    expect(detail!.textContent).toContain('Phases (2)');
    expect(detail!.textContent).toContain('collect files');
    expect(detail!.textContent).toContain(
      '/repo/.qwen/workflows/deep-review.js',
    );
    // Only runs of this definition count, and the source stays folded.
    // この定義の実行だけを数え（別定義 release-check の実行は含めない）、ソースは折りたたんだままにする。
    expect(detail!.textContent).toContain('View 1 run in History');
    expect(detail!.textContent).not.toContain('release-check');
    expect(container.querySelector('[data-workflow-source]')).toBeNull();

    const showSource = Array.from(
      detail!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Show source'));
    expect(showSource).toBeDefined();
    await act(async () => showSource!.click());
    expect(
      container.querySelector('[data-workflow-source]')?.textContent,
    ).toContain("return await agent('go')");

    await act(async () => toggle!.click());
    expect(container.querySelector('[data-workflow-detail]')).toBeNull();
    expect(toggle!.getAttribute('aria-expanded')).toBe('false');
  });

  // 【補足】デーモンが定義を読めなくなった（readSavedWorkflow が null）場合、「もう利用できない」旨を表示し、ソース欄は出さない。
  it('reports a definition that the daemon can no longer read', async () => {
    connectionMock.supportedCommands.savedWorkflows = [
      { name: 'deep-review', source: 'project' },
    ];
    readSavedWorkflowMock.mockResolvedValueOnce(null);
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [],
    });

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show details for deep-review"]',
    );
    await act(async () => toggle!.click());

    const detail = container.querySelector(
      '[data-workflow-detail="deep-review"]',
    );
    expect(detail?.textContent).toContain(
      'This workflow definition is no longer available.',
    );
    expect(detail?.querySelector('[data-workflow-source]')).toBeNull();
  });

  // 【補足】同じ名前でも出所（project→user）が変わったら別の定義なので、開いていた詳細を閉じること。
  it('closes detail when the same name switches saved-workflow scope', async () => {
    connectionMock.supportedCommands.savedWorkflows = [
      { name: 'deploy', source: 'project' },
    ];
    readSavedWorkflowMock.mockResolvedValue(null);
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [],
    });
    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show details for deploy"]',
    );
    await act(async () => toggle!.click());
    expect(
      container.querySelector('[data-workflow-detail="deploy"]'),
    ).not.toBeNull();

    connectionMock.supportedCommands.savedWorkflows = [
      { name: 'deploy', source: 'user' },
    ];
    const root = mounted.at(-1)!.root;
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkflowRunsPage
            onCreateViaChat={createViaChatMock}
            onWorkflowRunStarted={workflowRunStartedMock}
          />
        </I18nProvider>,
      );
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-workflow-detail="deploy"]'),
    ).toBeNull();
  });

  // 【補足】レースコンディション対策の検証: セッション 1 で開始したワークフローの結果（Promise）が
  // セッション 2 へ切り替えた後に返ってきても、その結果（失敗バナーやタブ切り替え）を新しいセッションに反映しないこと。
  // 手順: 1) 解決を手動で制御できる Promise を runSavedWorkflow に返させる、2) Run を押す、
  // 3) セッション 2 に切り替えて再描画、4) 古い Promise を「失敗」で解決、5) Saved タブのままでバナーが無いことを確認。
  // `let resolveStart!:` の `!` は「後で必ず代入される」と TypeScript に伝える明確な代入アサーション。
  it('ignores a saved-workflow completion from the previous session', async () => {
    connectionMock.supportedCommands.savedWorkflows = [
      { name: 'deep-review', source: 'project' },
    ];
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [],
    });
    let resolveStart!: (value: { started: boolean }) => void;
    runSavedWorkflowMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStart = resolve;
      }),
    );
    const runButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Run deep-review"]',
    );
    // Without these the optional-chained click no-ops when the button is
    // missing and every assertion below passes vacuously — the test would
    // certify a guard it never exercised.
    // これらの確認が無いと、ボタンが存在しないときにオプショナルチェーンのクリックが何もせず、以下のアサーションが
    // すべて空振りで通ってしまう — 一度も実行していないガードを合格扱いにしてしまう。
    expect(runButton).not.toBeNull();
    act(() => runButton?.click());
    expect(runSavedWorkflowMock).toHaveBeenCalledTimes(1);

    connectionMock.sessionId = 'session-2';
    connectionMock.supportedCommands.sessionId = 'session-2';
    getWorkflowTasksMock.mockResolvedValue({
      v: 1,
      sessionId: 'session-2',
      now: 11_000,
      tasks: [],
    });
    const root = mounted.at(-1)!.root;
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkflowRunsPage
            onCreateViaChat={createViaChatMock}
            onWorkflowRunStarted={workflowRunStartedMock}
          />
        </I18nProvider>,
      );
      await Promise.resolve();
    });

    // Resolve the stale start as a FAILURE: the banner is only reachable
    // through `!started` or the catch, so resolving it green left the whole
    // error path unexercised. The guard's job is to keep that failure off
    // the session the user switched to.
    // 古い開始処理を「失敗」として解決する: バナーは `!started` か catch 経由でしか表示されないため、成功で解決すると
    // エラー経路全体が実行されないままになる。ガードの役目は、その失敗をユーザーが切り替えた先のセッションに出さないこと。
    await act(async () => {
      resolveStart({ started: false });
      await Promise.resolve();
    });

    const savedTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Saved'));
    expect(savedTab?.getAttribute('aria-selected')).toBe('true');
    // The rendered copy is 'The saved workflow could not be started.' —
    // toContain is case-sensitive, and the capitalised form this used to
    // check appears nowhere, so it passed even with the banner up.
    // 実際の表示文言は 'The saved workflow could not be started.' — toContain は大文字小文字を区別し、以前確認していた
    // 先頭大文字の形はどこにも現れないため、バナーが出ていてもテストが通ってしまっていた。
    expect(container.textContent).not.toContain(
      'The saved workflow could not be started',
    );
  });

  // 【補足】セッション未選択（ウェルカム画面）では、読み込み失敗ではなく「セッションを開いてください」と案内し、API も呼ばないこと。
  it('asks for a session instead of reporting a load failure on the welcome page', async () => {
    connectionMock.sessionId = undefined;
    const container = await renderPage({
      v: 1,
      sessionId: 'unused',
      now: 10_000,
      tasks: [],
    });

    expect(container.textContent).toContain(
      'Open a session in this project to view its workflow runs.',
    );
    expect(container.textContent).not.toContain('Failed to load');
    expect(getWorkflowTasksMock).not.toHaveBeenCalled();
    expect(getTasksMock).not.toHaveBeenCalled();
  });

  // 【補足】Refresh ボタンで再取得した結果に、表示中の実行一覧が置き換わること（古い項目が残らない）。
  it('replaces the visible run list after a manual refresh', async () => {
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [workflowTask('workflow-old', 'old-review')],
    });
    await selectTab(container, 'Running');

    getWorkflowTasksMock.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 11_000,
      tasks: [workflowTask('workflow-new', 'new-review')],
    });

    const refresh = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh"]',
    );
    expect(refresh).not.toBeNull();
    await act(async () => refresh!.click());

    expect(container.textContent).toContain('new-review');
    expect(container.textContent).not.toContain('old-review');
  });

  // 【補足】セッション A の読み込みが遅れて、セッション B に切り替えた後で完了しても、A の結果で B の表示を上書きしないこと。
  // getWorkflowTasks の 1 回目は手動解決の Promise（A）、2 回目は即時解決（B）を返すよう設定している。
  it('ignores a stale workflow load after switching sessions', async () => {
    const sessionA: DaemonSessionTasksStatus = {
      v: 1,
      sessionId: 'session-a',
      now: 10_000,
      tasks: [workflowTask('workflow-a', 'session-a-review')],
    };
    const sessionB: DaemonSessionTasksStatus = {
      v: 1,
      sessionId: 'session-b',
      now: 11_000,
      tasks: [workflowTask('workflow-b', 'session-b-review')],
    };
    let resolveSessionA!: (snapshot: DaemonSessionTasksStatus) => void;
    const pendingSessionA = new Promise<DaemonSessionTasksStatus>((resolve) => {
      resolveSessionA = resolve;
    });
    connectionMock.sessionId = 'session-a';
    getWorkflowTasksMock
      .mockReturnValueOnce(pendingSessionA)
      .mockResolvedValueOnce(sessionB);
    refreshCommandsMock.mockResolvedValue(undefined);
    const container = await mountPage();

    connectionMock.sessionId = 'session-b';
    const root = mounted.at(-1)!.root;
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkflowRunsPage
            onCreateViaChat={createViaChatMock}
            onWorkflowRunStarted={workflowRunStartedMock}
          />
        </I18nProvider>,
      );
      await Promise.resolve();
    });
    await selectTab(container, 'Running');
    expect(container.textContent).toContain('session-b-review');

    await act(async () => {
      resolveSessionA(sessionA);
      await pendingSessionA;
    });

    expect(container.textContent).toContain('session-b-review');
    expect(container.textContent).not.toContain('session-a-review');
  });

  // 【補足】Escape キーはダイアログ等を閉じる用途に使われるが、ページ自体の一覧は Escape で消えないこと。
  it('keeps the page list visible when Escape is pressed', async () => {
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [workflowTask('workflow-live', 'live-review')],
    });
    await selectTab(container, 'Running');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    expect(container.textContent).toContain('live-review');
  });
});
