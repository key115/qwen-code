import type {
  DaemonEvent,
  DaemonSessionShellTaskStatus,
  DaemonSessionWorkflowTaskStatus,
} from '@qwen-code/sdk/daemon';
import { test, expect, type Page, type TestInfo } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  permissionRequestEvent,
  replayCompleteEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 入力欄の上に表示される「タスクチップ」（[data-testid=composer-task-chips]）の E2E テスト。
// タスクチップは、バックグラウンドで動いているワークフロー（workflow。複数のサブエージェントを段階的に動かす仕組み）や
// バックグラウンドシェル（例: npm run dev）の件数を「1 workflow」「2 shells」のように表示するボタン。
// - 1 件ならクリックでトランスクリプト内の該当実行へスクロール/展開、または詳細パネルを開く。
//   複数件なら一覧（composer-task-list）を開き、各行で「開く」と「?」（btw のサイド質問で説明を求める）を選べる。
// - タスク一覧はデーモンの GET /session/:id/tasks をポーリングして取得する（モックはシナリオの workflowTasks を返す）。
// - 検証の大半はフォーカス管理（キーボード操作・Escape・Tab 移動・ポインタ押下中の状態変化）と開閉状態の整合性。
// 関連: utils/mockDaemon.ts、型 DaemonSessionWorkflowTaskStatus / DaemonSessionShellTaskStatus（@qwen-code/sdk/daemon）。

// 【補足】このファイルの全テストを 1280x820 のビューポートで実行する。
test.use({ viewport: { width: 1280, height: 820 } });

// 【補足】実行中ワークフロータスクのテストデータを作るファクトリ。
// "Review" フェーズで 2 つのディスパッチ（サブエージェント実行。correctness=実行中、tests=完了）を持つ。
// Partial<T> は T の全プロパティを省略可能にした型で、overrides で必要な項目だけ上書きできる
// （最後のスプレッド `...overrides` が既定値を上書きする）。
function workflowTask(
  overrides: Partial<DaemonSessionWorkflowTaskStatus> = {},
): DaemonSessionWorkflowTaskStatus {
  const now = Date.now();
  return {
    kind: 'workflow',
    id: 'workflow-review',
    toolUseId: 'workflow-call',
    label: 'Review and fix',
    description: 'Review the change and fix what it finds',
    status: 'running',
    startTime: now - 42_000,
    runtimeMs: 42_000,
    isBackgrounded: true,
    currentPhase: 'Review',
    phaseVisits: [
      { id: 'review', index: 0, title: 'Review', startedAt: now - 42_000 },
    ],
    dispatches: (
      [
        ['correctness', 'running', 'agent-correctness'],
        ['tests', 'completed', 'agent-tests'],
      ] as const
    ).map(([id, status, subagentId]) => ({
      id,
      phaseVisitId: 'review',
      label: `review: ${id}`,
      prompt: `Review the change for ${id}.`,
      status,
      subagentId,
      dependsOn: [],
      queuedAt: now - 30_000,
      startedAt: now - 30_000,
    })),
    agentsDispatched: 2,
    agentsCompleted: 1,
    tokensSpent: 1_200,
    tokenBudgetTotal: null,
    recentLogs: [],
    pendingApprovalCount: 0,
    pendingApprovals: [],
    ...overrides,
  };
}

// Enough later conversation that the workflow's row sits far above the fold.
// （日本語）ワークフローの行が画面のずっと上（スクロールしないと見えない位置）に来るよう、後続の会話を十分に用意する。
const laterTurns = Array.from({ length: 6 }, (_, index) =>
  assistantTextEvent(
    Array.from(
      { length: 8 },
      (_, line) => `Follow-up note ${index + 1}.${line + 1}: keep going.`,
    ).join('\n\n'),
    { id: 10 + index },
  ),
);

// 【補足】ワークフロー機能を有効にしたシナリオでセッションを開く共通ヘルパー。
// 既定の履歴は「ユーザー依頼 → workflow ツール呼び出し（runId でタスクと紐付く）→ 長い後続会話 → ターン完了」。
// 戻り値の tasksPolled は、最初の /tasks ポーリング応答を待つための Promise（goto より前に待ち受けを登録しておく）。
async function openSession(
  page: Page,
  testInfo: TestInfo,
  tasks: DaemonSessionWorkflowTaskStatus[],
  events: DaemonEvent[] = [
    userTextEvent('Review my change and fix what you find.', { id: 1 }),
    toolCallEvent(
      'workflow-call',
      'workflow',
      { name: 'Review and fix' },
      { id: 2, rawOutput: { runId: 'workflow-review' } },
    ),
    ...laterTurns,
    turnCompleteEvent('review', { id: 30 }),
  ],
) {
  const scenario = createWebShellDaemonScenario({
    supportedCommands: { workflowsEnabled: true, savedWorkflows: [] },
    workflowTasks: tasks,
    events,
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const tasksPolled = page.waitForResponse((response) =>
    new URL(response.url()).pathname.endsWith(
      `/session/${scenario.sessionId}/tasks`,
    ),
  );
  await page.goto(`/session/${scenario.sessionId}?theme=dark`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: events.length,
    }),
  );
  return { daemon, scenario, tasksPolled };
}

// 【補足】チップ 1 件をクリックすると、画面外にあったワークフローの実行表示（ディスパッチのノード）まで
// スクロールして展開し、表示領域内に入ることを確認する。前後のスクリーンショットをレポートに添付する。
test('a workflow chip above the composer locates and opens the run', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [workflowTask()]);

  const chip = page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '1 workflow' });
  await expect(chip).toBeVisible();
  const node = page.locator('[data-workflow-dispatch="correctness"]');
  await expect(node).not.toBeInViewport();
  await testInfo.attach('chip', {
    body: await page.screenshot(),
    contentType: 'image/png',
  });

  await chip.click();

  await expect(node).toBeVisible();
  await expect(node).toBeInViewport();
  await testInfo.attach('located', {
    body: await page.screenshot(),
    contentType: 'image/png',
  });
});

// 【補足】チップで開いたワークフロー表示が、同じターンに新しいツール呼び出し（shell）が追加されても
// 閉じたり再マウントで畳まれたりせず、開いたままであることを確認する。
test('a located workflow stays open as the same turn adds tools @smoke', async ({
  page,
}, testInfo) => {
  const { daemon } = await openSession(
    page,
    testInfo,
    [workflowTask()],
    [
      userTextEvent('Start a background review, then inspect the project.', {
        id: 1,
      }),
      toolCallEvent(
        'workflow-call',
        'workflow',
        { name: 'Review and fix' },
        { id: 2, rawOutput: { runId: 'workflow-review' } },
      ),
    ],
  );
  const chip = page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '1 workflow' });
  const node = page.locator('[data-workflow-dispatch="correctness"]');
  await chip.click();
  await expect(node).toBeVisible();

  await daemon.sendEvent(
    toolCallEvent('shell-call', 'shell', { command: 'pwd' }, { id: 3 }),
  );

  await expect(
    page.locator('[data-transcript-tool-call-id="shell-call"]'),
  ).toBeVisible();
  await expect(node).toBeVisible();
  await expect(chip).toBeVisible();
});

// 【補足】複数のワークフローがあるとチップは「2 workflows」となり、クリックで一覧が開く。
// トランスクリプト内に対応する行が無い（toolUseId 無し）実行を選ぶと「Background tasks」ダイアログで開く。
test('a chip for several runs lists them to pick from', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [
    workflowTask(),
    workflowTask({
      id: 'workflow-docs',
      toolUseId: undefined,
      label: 'Update the docs',
      status: 'paused',
    }),
  ]);

  await page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 workflows' })
    .click();
  const list = page.getByTestId('composer-task-list');
  await expect(list).toBeVisible();
  await testInfo.attach('list', {
    body: await page.screenshot(),
    contentType: 'image/png',
  });

  // A run with no row in this transcript opens in the tasks dialog.
  // （日本語）このトランスクリプト内に行を持たない実行は、タスクダイアログで開かれる。
  await list
    .getByTestId('composer-task-open')
    .filter({ hasText: 'Update the docs' })
    .click();
  await expect(
    page.getByRole('dialog', { name: 'Background tasks' }),
  ).toBeVisible();
});

// 【補足】展開済みのチップを再クリックすると一覧が閉じ、aria-expanded が false に戻り、フォーカスはチップに残る。
// 一覧のフォーカスできない部分（タイトル等）をクリックしても一覧は開いたままで、フォーカスは一覧内の項目に留まる。
test('clicking an expanded multi-task chip again collapses its list', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [
    workflowTask(),
    workflowTask({
      id: 'workflow-docs',
      toolUseId: undefined,
      label: 'Update the docs',
      status: 'paused',
    }),
  ]);

  const chip = page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 workflows' });
  const list = page.getByTestId('composer-task-list');

  await chip.click();
  await expect(list).toBeVisible();
  await expect(chip).toHaveAttribute('aria-expanded', 'true');

  await chip.click();
  await expect(list).toHaveCount(0);
  await expect(chip).toHaveAttribute('aria-expanded', 'false');
  await expect(chip).toBeFocused();

  // Pressing a non-focusable part of the list must not leave an expanded
  // list with keyboard focus outside its handling container.
  //
  // 日本語
  // 一覧のフォーカス不可な部分を押したとき、展開中の一覧のキーボードフォーカスが
  // それを処理するコンテナの外に出たままになってはならない。
  await chip.click();
  await expect(page.getByTestId('composer-task-open').first()).toBeFocused();
  await list.locator('div').first().click();
  await expect(list).toBeVisible();
  await expect(page.getByTestId('composer-task-open').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(chip).toBeFocused();
});

// 【補足】チップをマウスで押している最中（mousedown 〜 mouseup の間）にタスク一覧の再取得（/tasks の GET）が起きても、
// mouseup で確定する「一覧を閉じる」操作が再描画で取り消されないことを確認する競合状態（race）の回帰テスト。
// 再取得を誘発するために新しい workflow ツール呼び出しイベントを送り、runtimeMs を変えた応答を返している。
test('a task refresh during pointer press does not undo the chip collapse', async ({
  page,
}, testInfo) => {
  const tasks = [
    workflowTask(),
    workflowTask({
      id: 'workflow-docs',
      toolUseId: undefined,
      label: 'Update the docs',
      status: 'paused',
    }),
  ];
  const { daemon, scenario } = await openSession(page, testInfo, tasks);
  await page.route(`**/session/${scenario.sessionId}/tasks`, async (route) => {
    await route.fulfill({
      json: {
        v: 1,
        sessionId: scenario.sessionId,
        now: Date.now(),
        tasks: tasks.map((task) => ({
          ...task,
          runtimeMs: task.runtimeMs + 3000,
        })),
      },
    });
  });
  const chip = page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 workflows' });
  const list = page.getByTestId('composer-task-list');
  await chip.click();
  await expect(list).toBeVisible();
  const box = (await chip.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();

  await daemon.sendEvent(
    toolCallEvent('workflow-refresh-tool', 'workflow', {
      name: 'Keep the task list active',
    }),
  );
  const refreshed = page.waitForResponse(
    (response) =>
      response.url().includes(`/session/${scenario.sessionId}/tasks`) &&
      response.request().method() === 'GET',
    { timeout: 6000 },
  );
  await refreshed;
  await page.mouse.up();

  await expect(list).toHaveCount(0);
  await expect(chip).toHaveAttribute('aria-expanded', 'false');
});

// 【補足】一覧のタイトル部分をマウスで押したまま Tab キーでフォーカスを入力欄まで移動させると、
// その時点で一覧が閉じ、mouseup しても再び開かないことを確認する（最大 20 回 Tab を押して入力欄に到達させる）。
test('keyboard focus leaving during a pointer press closes the task list', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [
    workflowTask(),
    workflowTask({
      id: 'workflow-docs',
      toolUseId: undefined,
      label: 'Update the docs',
      status: 'paused',
    }),
  ]);
  const chip = page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 workflows' });
  const list = page.getByTestId('composer-task-list');
  await chip.click();
  await expect(page.getByTestId('composer-task-open').first()).toBeFocused();

  const titleBox = (await list.locator('div').first().boundingBox())!;
  await page.mouse.move(
    titleBox.x + titleBox.width / 2,
    titleBox.y + titleBox.height / 2,
  );
  await page.mouse.down();
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  for (let index = 0; index < 20; index += 1) {
    await page.keyboard.press('Tab');
    if (
      await editor.evaluate((element) => element === document.activeElement)
    ) {
      break;
    }
  }
  await expect(editor).toBeFocused();
  await expect(list).toHaveCount(0);
  await page.mouse.up();
  await expect(list).toHaveCount(0);
});

// 【補足】バックグラウンドシェル 1 件のチップ（「1 shell」）はクリックで詳細パネル（artifact パネル）を開き、
// もう一度クリックすると閉じる（トグル）ことを確認する。
test('clicking an expanded single-task shell chip again collapses its detail panel', async ({
  page,
}, testInfo) => {
  const shellTask: DaemonSessionShellTaskStatus = {
    kind: 'shell',
    id: 'shell-collapse',
    label: 'npm run dev',
    description: 'npm run dev',
    status: 'running',
    startTime: Date.now() - 20_000,
    runtimeMs: 20_000,
    command: 'npm run dev',
    cwd: '/workspace',
  };
  const events: DaemonEvent[] = [
    userTextEvent('Run the dev server in the background.', { id: 1 }),
    toolCallEvent(
      'shell-call',
      'run_shell_command',
      { command: 'npm run dev', is_background: true },
      { id: 2 },
    ),
    turnCompleteEvent('shell-collapse', { id: 3 }),
  ];
  const scenario = createWebShellDaemonScenario({
    workflowTasks: [shellTask],
    events,
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?theme=dark`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: events.length,
    }),
  );

  const chip = page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '1 shell' });
  const panelExplain = page.getByTestId('artifact-panel-explain');

  await expect(chip).toHaveAttribute('aria-expanded', 'false');
  await chip.click();
  await expect(panelExplain).toBeVisible();
  await expect(chip).toHaveAttribute('aria-expanded', 'true');

  await chip.click();
  await expect(panelExplain).toHaveCount(0);
  await expect(chip).toHaveAttribute('aria-expanded', 'false');
});

// 【補足】一覧の 2 行目にマウスを押し下げた時点ではフォーカスは 1 行目のまま、一覧も開いたまま。
// mouseup（クリック確定）で初めて選択が行われ、一覧が閉じて 2 行目のシェルの詳細パネルが開くことを確認する。
test('mouse presses on a task-row button preserve list focus until selection', async ({
  page,
}, testInfo) => {
  const firstShell: DaemonSessionShellTaskStatus = {
    kind: 'shell',
    id: 'shell-first',
    command: 'First command',
    label: 'First command',
    description: 'First command',
    status: 'running',
    startTime: Date.now() - 20_000,
    runtimeMs: 20_000,
    cwd: '/workspace',
  };
  await openSession(page, testInfo, [
    firstShell,
    {
      ...firstShell,
      id: 'shell-second',
      command: 'Second command',
      label: 'Second command',
      description: 'Second command',
    },
  ]);
  await page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 shells' })
    .click();
  const list = page.getByTestId('composer-task-list');
  const firstRow = list.getByTestId('composer-task-open').first();
  const secondRow = list.getByTestId('composer-task-open').nth(1);
  await expect(firstRow).toBeFocused();

  await secondRow.hover();
  await page.mouse.down();
  await expect(list).toBeVisible();
  await expect(firstRow).toBeFocused();
  await page.mouse.up();
  await expect(list).toHaveCount(0);
  await expect(page.getByTestId('artifact-panel-explain')).toBeVisible();
});

// 【補足】トランスクリプトに紐付かないワークフローのチップを押すと、ダイアログ表示前に
// /tasks?includeWorkflows=true の取得が走る。その応答待ち中にもう一度チップを押すとキャンセル扱いになり、
// 応答が届いてもダイアログは開かないこと（要求は 1 回だけ）を確認する。
// responseGate（手動で解決する Promise）で応答を保留し、requestAnimationFrame 1 回分待って描画を反映させてから判定する。
test('clicking an unlinked workflow chip again cancels its pending dialog', async ({
  page,
}, testInfo) => {
  const { scenario, tasksPolled } = await openSession(page, testInfo, [
    workflowTask({ toolUseId: undefined }),
  ]);
  await tasksPolled;
  const chip = page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '1 workflow' });
  await expect(chip).toBeVisible();
  let requests = 0;
  let releaseResponse!: () => void;
  const responseGate = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  await page.route(
    (url) =>
      url.pathname.endsWith(`/session/${scenario.sessionId}/tasks`) &&
      url.searchParams.get('includeWorkflows') === 'true',
    async (route) => {
      requests += 1;
      await responseGate;
      await route.fulfill({
        json: {
          v: 1,
          sessionId: scenario.sessionId,
          now: Date.now(),
          tasks: scenario.workflowTasks ?? [],
        },
      });
    },
  );
  const dialogRequest = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return (
      url.pathname.endsWith(`/session/${scenario.sessionId}/tasks`) &&
      url.searchParams.get('includeWorkflows') === 'true' &&
      request.method() === 'GET'
    );
  });

  await chip.click();
  await dialogRequest;
  await chip.click();
  releaseResponse();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
  );

  expect(requests).toBe(1);
  await expect(
    page.getByRole('dialog', { name: 'Background tasks' }),
  ).toHaveCount(0);
});

// 【補足】一覧の行の「?」ボタンで、そのタスクについての説明をサイド質問（btw。会話本体を汚さない脇の質問）として送る。
// モックデーモンの定型回答 "A side answer." が btw パネルに流れ、表示される質問文は短い一文で、
// 内部で組み立てた事実列挙（"Task facts:"）は表示しないことを確認する。
test('a "?" on a task choice asks a side question for an explanation', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [
    workflowTask(),
    workflowTask({
      id: 'workflow-docs',
      toolUseId: undefined,
      label: 'Update the docs',
      status: 'paused',
    }),
  ]);

  await page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 workflows' })
    .click();
  const list = page.getByTestId('composer-task-list');
  await list.getByTestId('composer-task-explain').first().click();

  // The mock daemon's stock side answer streams into the btw panel; the
  // list stays open so another task can be asked about next. The panel
  // echoes a short display line, not the composed fact dump.
  //
  // 日本語
  // モックデーモンの定型のサイド回答が btw パネルにストリーミングされる。一覧は開いたままなので、
  // 次に別のタスクについて質問できる。パネルに出るのは短い表示用の一文で、組み立てた事実の列挙ではない。
  const panel = page.locator('[class*="btwPanel"]');
  await expect(panel).toContainText('A side answer.');
  await expect(panel).toContainText(
    'Explain what this task is doing: Review and fix',
  );
  await expect(panel).not.toContainText('Task facts:');
  await expect(list).toBeVisible();
});

// 【補足】「?」にフォーカスがある状態で Escape を押すと一覧だけが閉じ、btw パネルの説明は消えないことを確認する。
test('Escape on a "?" closes the list without dismissing the explanation', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [
    workflowTask(),
    workflowTask({
      id: 'workflow-docs',
      toolUseId: undefined,
      label: 'Update the docs',
      status: 'paused',
    }),
  ]);

  await page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 workflows' })
    .click();
  const list = page.getByTestId('composer-task-list');
  await list.getByTestId('composer-task-explain').first().click();
  const panel = page.locator('[class*="btwPanel"]');
  await expect(panel).toContainText('A side answer.');

  // App's window-capture btw shortcut must leave Escape inside the chips
  // to the chips: the list closes, the panel survives.
  //
  // 日本語
  // アプリがウィンドウのキャプチャ段階で拾う btw のショートカットは、チップ内で押された Escape を
  // チップ側に任せなければならない。つまり一覧は閉じ、パネルは残る。
  await list.getByTestId('composer-task-explain').last().focus();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(panel).toContainText('A side answer.');
});

// 【補足】一覧の行のどこをクリックしても「開く」か「?」のいずれかのボタンに当たる（反応しない隙間が無い）こと、
// および「?」にキーボードフォーカスしたときのフォーカスリング（box-shadow）がチップ自身と同じ見た目であることを確認する。
test('the row highlight is the open click target and the "?" keeps the chip focus ring', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [
    workflowTask(),
    workflowTask({
      id: 'workflow-docs',
      toolUseId: undefined,
      label: 'Update the docs',
      status: 'paused',
    }),
  ]);

  const chip = page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 workflows' });
  await chip.click();
  const list = page.getByTestId('composer-task-list');
  const row = list.locator('[data-testid="composer-task-row"]').first();
  await expect(row).toBeVisible();

  // Every painted point of the row must belong to one of its two buttons:
  // the left gutter and the column left of the "?" to the open button, the
  // strips above/below the "?" to the "?" itself. A null hit (point outside
  // the viewport, unpainted row) is a failure, not a pass.
  //
  // 日本語
  // 行の描画されたすべての点は、2 つのボタンのどちらかに属していなければならない。左端の余白と
  // 「?」の左隣の列は「開く」ボタンに、「?」の上下の帯は「?」自身に属する。ヒットなし（ビューポート外の点や、
  // 描画されていない行）は成功ではなく失敗として扱う。
  // 【補足】document.elementFromPoint() で各サンプル点の最前面要素を調べ、closest() でどのボタン配下かを判定している。
  const owners = await row.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const explainEl = el.querySelector(
      '[data-testid="composer-task-explain"]',
    ) as HTMLElement;
    const er = explainEl.getBoundingClientRect();
    const sample = (x: number, y: number) => {
      const hit = document.elementFromPoint(x, y);
      if (!(hit instanceof Element)) return 'none';
      if (hit.closest('[data-testid="composer-task-open"]')) return 'open';
      if (hit.closest('[data-testid="composer-task-explain"]'))
        return 'explain';
      return 'row';
    };
    return {
      gutter: sample(rect.left + 4, rect.top + rect.height / 2),
      gapColumn: sample(er.left - 2, rect.top + rect.height / 2),
      aboveExplain: sample(er.left + er.width / 2, rect.top + 1),
      belowExplain: sample(er.left + er.width / 2, rect.bottom - 1),
    };
  });
  expect(owners).toEqual({
    gutter: 'open',
    gapColumn: 'open',
    aboveExplain: 'explain',
    belowExplain: 'explain',
  });

  // Keyboard focus on the row "?" draws the same ring as the chip itself.
  // Reopen via keyboard so every focus step below has keyboard origin.
  //
  // 日本語
  // 行の「?」にキーボードフォーカスがあると、チップ自身と同じリングが描かれる。
  // 以下のフォーカス移動がすべてキーボード由来になるよう、キーボードで開き直す。
  // 【補足】:focus-visible のリングはキーボード操作由来のフォーカスでだけ表示されるため、マウスで開くと比較できない。
  await page.keyboard.press('Escape');
  await expect(chip).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  const explain = list.getByTestId('composer-task-explain').first();
  await expect(explain).toBeFocused();
  const explainRing = await page.evaluate(
    () => getComputedStyle(document.activeElement as HTMLElement).boxShadow,
  );
  expect(explainRing).not.toBe('none');
  // Escape returns focus to the chip (keyboard origin): its ring is the control.
  // （日本語）Escape でフォーカスはチップに戻る（キーボード由来）。そのリングを比較基準（対照）にする。
  await page.keyboard.press('Escape');
  await expect(chip).toBeFocused();
  const chipRing = await page.evaluate(() => {
    const el = document.querySelector('[data-kind="workflow"]') as HTMLElement;
    return getComputedStyle(el).boxShadow;
  });
  expect(explainRing).toBe(chipRing);
});

// 【補足】シェルの詳細パネルにも「?」があり、押すと説明がパネル内にも入力欄上の btw パネルにも同じく表示されること。
// ボタン経由の説明は入力した /btw コマンドではないので、質問文に '/btw' のようなスラッシュコマンド接頭辞が付かないことを、
// 正規表現の先頭一致（^Explain ...）で確認している。
test('the shell detail panel offers "?" and mirrors the explanation in place', async ({
  page,
}, testInfo) => {
  const shellTask: DaemonSessionShellTaskStatus = {
    kind: 'shell',
    id: 'shell-panel',
    label: 'npm run dev',
    description: 'npm run dev',
    status: 'running',
    startTime: Date.now() - 20_000,
    runtimeMs: 20_000,
    command: 'npm run dev',
    cwd: '/workspace',
  };
  const events: DaemonEvent[] = [
    userTextEvent('Run the dev server in the background.', { id: 1 }),
    toolCallEvent(
      'shell-call',
      'run_shell_command',
      { command: 'npm run dev', is_background: true },
      { id: 2 },
    ),
    turnCompleteEvent('shell-panel', { id: 3 }),
  ];
  const scenario = createWebShellDaemonScenario({
    workflowTasks: [shellTask],
    events,
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?theme=dark`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: events.length,
    }),
  );

  // The single-task shell chip opens its detail panel.
  // （日本語）タスクが 1 件だけのシェルチップは、その詳細パネルを開く。
  await page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '1 shell' })
    .click();
  const panelExplain = page.getByTestId('artifact-panel-explain');
  await expect(panelExplain).toBeVisible();
  await panelExplain.click();

  // The answer mirrors in place inside the panel, with the display line
  // rather than the fact dump; the btw panel above the composer has it too.
  // A button-triggered explanation is not a typed /btw command: neither
  // copy may carry the slash-command prefix.
  //
  // 日本語
  // 回答はパネル内のその場にも反映され、事実の列挙ではなく表示用の一文が使われる。入力欄上の btw パネルにも同じものが出る。
  // ボタンから起動した説明は入力された /btw コマンドではないので、どちらの表示にもスラッシュコマンドの接頭辞を付けてはならない。
  const block = page.getByTestId('artifact-panel-explanation');
  await expect(block).toContainText('A side answer.');
  await expect(block).not.toContainText('Task facts:');
  await expect(block.locator('[class*="question"]')).toHaveText(
    /^Explain what this task is doing: npm run dev/,
  );
  const composerPanel = page.locator('[class*="btwPanel"]');
  await expect(composerPanel).toContainText('A side answer.');
  await expect(composerPanel.locator('[class*="question"]')).toHaveText(
    /^Explain what this task is doing: npm run dev/,
  );
});

// 【補足】チップで一度展開（reveal）したワークフローをユーザーが手動で畳んだ後、猶予時間（約 1 秒）が過ぎてから
// 同じターン内の別ツール（shell）に権限確認（permission request）が来ても、ワークフローが勝手に再展開されないことを確認する。
// 権限パネルは表示されるが、ワークフローのノードは非表示のまま。
test('an expired reveal does not reopen a collapsed workflow on sibling approval', async ({
  page,
}, testInfo) => {
  const { daemon, scenario } = await openSession(
    page,
    testInfo,
    [workflowTask()],
    [
      userTextEvent('Run a workflow and inspect the project.', { id: 1 }),
      toolCallEvent(
        'workflow-call',
        'workflow',
        { name: 'Review and fix' },
        { id: 2, rawOutput: { runId: 'workflow-review' } },
      ),
      toolCallEvent('shell-call', 'shell', { command: 'pwd' }, { id: 3 }),
    ],
  );
  await page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '1 workflow' })
    .click();
  const graph = page.locator('[data-workflow-dispatch="correctness"]');
  await expect(graph).toBeVisible();
  await page
    .locator('[data-transcript-tool-call-id="workflow-call"] [role="button"]')
    .first()
    .click();
  await expect(graph).toHaveCount(0);
  // Let the one-second reveal/remount grace expire before changing branches.
  // （日本語）表示ブランチを変える前に、展開/再マウントの 1 秒の猶予を期限切れにする。
  await page.waitForTimeout(1300);
  await daemon.sendEvent(
    permissionRequestEvent('approval-sibling', {
      id: 4,
      sessionId: scenario.sessionId,
      toolCall: {
        toolCallId: 'shell-call',
        title: 'shell',
        kind: 'execute',
        _meta: { toolName: 'shell' },
        rawInput: { command: 'pwd' },
      },
    }),
  );

  await expect(page.locator('[data-web-shell-permission-panel]')).toBeVisible();
  await expect(graph).toHaveCount(0);
});

// 【補足】一覧を開いた状態で Tab を押していくと、各行の「開く」→「?」→ 次の行 … → チップの順に移動し、
// さらに Tab で入力欄へ抜けると一覧が閉じ、そのまま文字入力を続けられることを確認する。
test('keyboard focus leaving task choices closes the list', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [
    workflowTask(),
    workflowTask({ id: 'workflow-docs', label: 'Update the docs' }),
  ]);
  const chip = page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 workflows' });
  const list = page.getByTestId('composer-task-list');
  const firstOpen = list
    .getByTestId('composer-task-open')
    .filter({ hasText: 'Review and fix' });
  const secondOpen = list
    .getByTestId('composer-task-open')
    .filter({ hasText: 'Update the docs' });
  const explains = list.getByTestId('composer-task-explain');
  await chip.focus();
  await page.keyboard.press('Enter');
  await expect(firstOpen).toBeFocused();
  // Each row offers two actions: open the task, then ask "?" about it.
  // （日本語）各行には 2 つの操作がある。タスクを開く操作と、それについて「?」で質問する操作。
  await page.keyboard.press('Tab');
  await expect(explains.first()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(secondOpen).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(explains.last()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(chip).toBeFocused();
  await expect(list).toBeVisible();
  await page.keyboard.press('Tab');

  const composer = page.locator('.cm-content').first();
  await expect(composer).toBeFocused();
  await expect(list).toHaveCount(0);
  await page.keyboard.type('keep typing');
  await expect(composer).toHaveText('keep typing');
});

// 【補足】フォーカスが常に入力欄付近に留まることのテスト:
// 1. 一覧から 1 件目を Enter で選ぶと一覧が閉じてワークフロー表示が開き、フォーカスはチップに戻る。
// 2. 一覧を開いている間に 2 件目が完了（scenario.workflowTasks を書き換え、次のポーリングで反映）すると、
//    チップは「1 workflow」になり一覧は閉じ、フォーカスはチップに残る。
// 3. 全件完了でチップが消えると、フォーカスは入力欄へ移り、そのまま入力できる（フォーカスが迷子にならない）。
test('selection and task completion keep focus near the composer', async ({
  page,
}, testInfo) => {
  const first = workflowTask();
  const second = workflowTask({
    id: 'workflow-docs',
    label: 'Update the docs',
  });
  const { scenario } = await openSession(page, testInfo, [first, second]);
  const chip = page
    .getByTestId('composer-task-chips')
    .locator('[data-kind="workflow"]');
  const list = page.getByTestId('composer-task-list');
  const firstOpen = list
    .getByTestId('composer-task-open')
    .filter({ hasText: 'Review and fix' });
  await chip.focus();
  await page.keyboard.press('Enter');
  await expect(firstOpen).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(list).toHaveCount(0);
  await expect(
    page.locator('[data-workflow-dispatch="correctness"]'),
  ).toBeVisible();
  await expect(chip).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(firstOpen).toBeFocused();
  scenario.workflowTasks = [first, { ...second, status: 'completed' }];
  await expect(chip).toHaveText('1 workflow');
  await expect(list).toHaveCount(0);
  await expect(chip).toBeFocused();

  scenario.workflowTasks = [
    { ...first, status: 'completed' },
    { ...second, status: 'completed' },
  ];
  await expect(chip).toHaveCount(0);
  const composer = page.locator('.cm-content').first();
  await expect(composer).toBeFocused();
  await page.keyboard.type('next task');
  await expect(composer).toHaveText('next task');
});

// 【補足】複数件チップのキーボード操作: Enter/Space で一覧を開き先頭項目にフォーカス、Escape で閉じてチップへ戻る。
// Tab で「?」→ 2 行目へ移動し、Enter で（トランスクリプトに行が無いため）Background tasks ダイアログが開く。
test('a multi-task chip opens keyboard choices and returns focus on Escape @smoke', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [
    workflowTask(),
    workflowTask({
      id: 'workflow-docs',
      toolUseId: undefined,
      label: 'Update the docs',
      status: 'paused',
    }),
  ]);

  const chip = page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 workflows' });
  const list = page.getByTestId('composer-task-list');
  const first = list
    .getByTestId('composer-task-open')
    .filter({ hasText: 'Review and fix' });
  const second = list
    .getByTestId('composer-task-open')
    .filter({ hasText: 'Update the docs' });
  await chip.focus();
  await page.keyboard.press('Enter');
  await expect(first).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(chip).toBeFocused();

  await page.keyboard.press('Space');
  await expect(first).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(list.getByTestId('composer-task-explain').first()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(second).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('dialog', { name: 'Background tasks' }),
  ).toBeVisible();
});

// 【補足】完了済みワークフローしか無い場合はチップを表示しないこと。
// ただし「チップが無い」だけでは、タスク一覧の取得自体が失敗していても通ってしまうため、
// 完了済み実行がトランスクリプト内のインライン表示に反映されていることを先に確認している。
test('a finished workflow leaves no chip behind', async ({
  page,
}, testInfo) => {
  const { tasksPolled } = await openSession(page, testInfo, [
    workflowTask({ status: 'completed', endTime: Date.now() }),
  ]);

  // Prove the snapshot with the finished run reached the page — its inline
  // view renders from it — before checking that no chip came with it.
  //
  // 日本語
  // チップが一緒に現れていないことを確かめる前に、完了済みの実行を含むスナップショットがページに届いたことを
  // 証明する（インライン表示はそのスナップショットから描画される）。
  await tasksPolled;
  await page.getByRole('button', { name: 'Expand steps' }).first().click();
  await page
    .getByRole('button', { name: 'Workflow', exact: true })
    .first()
    .click();
  await expect(page.locator('[data-workflow-dispatch="tests"]')).toBeVisible();
  await expect(page.getByTestId('composer-task-chips')).toHaveCount(0);
});
