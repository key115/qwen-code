import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  type DaemonRequestRecord,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 「ワークスペースなし（No workspace）セッション」＝ standalone セッションの
// Playwright E2E テスト。通常のセッションは特定のプロジェクトディレクトリ（ワークスペース）に紐づくが、
// standalone セッションはプロジェクトに属さない単発の会話で、デーモンの専用 API
// （/standalone/sessions 系）で作成・一覧・名前変更・アーカイブ・削除する。
// 主な検証内容:
// - 入力欄の「Workspace」ピッカーで「No workspace」を選ぶと POST /standalone/sessions で作成されること
// - サイドバーの「No-workspace sessions」グループの表示・折りたたみ・永続化
// - 作成結果が不明（ネットワーク断など）な場合に二重作成せず、状態確認で回復できること
// - デーモンが standalone_sessions_v1 に対応していなければ入口自体を隠すこと
// - デスクトップ版（Tauri）でのサブスクリプション有効化が、ワークスペース用 API を使わないこと
// デーモン API は ./utils/mockDaemon.ts でモックし、送信された要求は daemon.requests で検証する。

// 【補足】standalone セッションを扱うテストで共通に広告する機能フラグ。
// standalone_sessions_v1 が standalone 機能そのものの有効化スイッチ。
const standaloneFeatures = [
  'session_events',
  'permission_vote',
  'session_permission_vote',
  'session_scope_override',
  'session_source_metadata',
  'standalone_sessions_v1',
];

const WORKSPACE_CWD = '/tmp/qwen-web-shell-e2e';

// 【補足】デスクトップ版でのサブスクリプション（Qwen アカウントの有料プラン）有効化テストを 2 パターン生成する:
// - 'draft': まだセッションを作っていない下書き状態（No workspace を選んだ新規チャット画面）
// - 'session': 既存の standalone セッションを開いた状態
// どちらでも `/auth` → 「Qwen Account with Subscription」を選ぶと、ワークスペース単位の
// 有効化 API（/workspaces/*/auth/subscription）は呼ばれず、アカウント単位の
// /auth/subscription/model が 1 回だけ呼ばれることを確認する（standalone にはワークスペースが無いため）。
for (const target of ['draft', 'session'] as const) {
  test(`desktop activates subscription in a no-workspace ${target}`, async ({
    page,
  }, testInfo) => {
    const sessionId = 'standalone-subscription';
    const modelId = 'qwen3.8-max(qwen-subscription)';
    const scenario = createWebShellDaemonScenario({
      capabilities: {
        features: [...standaloneFeatures, 'standalone_session_options_v1'],
      },
      standaloneSessions: [standaloneSummary(sessionId, 'No-workspace chat')],
    });
    const daemon = await installScenario(page, scenario, testInfo);
    // 【補足】window.__TAURI__ を偽装し、デスクトップアプリ（Tauri 製）内で動いていると UI に判定させる。
    // 以下の page.route() 群は、認証プロバイダー一覧・standalone のモデル設定・サブスクリプションの
    // 状態とサインインフロー（すでにサインイン済み ready を返す）をモックする。
    await page.addInitScript(() => {
      Object.assign(window, {
        __TAURI__: { core: { invoke: async () => undefined } },
      });
    });
    await page.route('**/workspace/auth/providers', (route) =>
      route.fulfill({
        json: {
          v: 1,
          workspaceCwd: scenario.workspaceCwd,
          providers: [],
          groups: [],
        },
      }),
    );
    await page.route('**/standalone/session-options', (route) =>
      route.fulfill({
        json: {
          v: 1,
          initialized: true,
          current: { authType: 'openai', modelId: scenario.currentModel },
          approvalMode: 'default',
          providers: [
            {
              kind: 'model_provider',
              status: 'ok',
              authType: 'openai',
              current: true,
              models: [
                {
                  modelId: scenario.currentModel,
                  baseModelId: scenario.currentModel,
                  name: 'Previous standalone model',
                  isCurrent: true,
                  isRuntime: false,
                },
              ],
            },
          ],
        },
      }),
    );
    await page.route(/\/auth\/subscription(?:\?.*)?$/, (route) =>
      route.fulfill({
        json: { enabled: true, plansUrl: 'https://plans.example' },
      }),
    );
    await page.route(/\/auth\/subscription\/flows(?:\?.*)?$/, (route) =>
      route.fulfill({
        json: {
          id: 'signed-in',
          status: 'ready',
          userInfo: {
            sub: 'test',
            email: 'user@example.test',
            member_type: 'pro',
          },
        },
      }),
    );
    await page.route('**/auth/subscription/flows/signed-in', (route) =>
      route.fulfill({ status: 204 }),
    );
    // 【補足】ワークスペース単位の有効化 API は呼ばれてはいけないので、呼ばれたら記録して 403 を返す。
    // アカウント単位のモデル設定 API は呼ばれた回数を数え、モデル一覧を新しいモデルに更新する。
    const workspaceActivations: string[] = [];
    let accountModelRequests = 0;
    await page.route('**/workspaces/*/auth/subscription', async (route) => {
      workspaceActivations.push(new URL(route.request().url()).pathname);
      await route.fulfill({ status: 403 });
    });
    await page.route('**/auth/subscription/model', async (route) => {
      accountModelRequests++;
      scenario.state.models = {
        currentModelId: scenario.currentModel,
        availableModels: [{ modelId, name: 'Qwen Max' }],
      };
      await route.fulfill({
        json: { modelId: 'qwen3.8-max' },
      });
    });

    if (target === 'draft') {
      await gotoNewStandaloneChat(page);
      await expect(
        page.locator('[data-web-shell-model-button]'),
      ).toHaveAttribute('aria-label', /Previous standalone model/);
    } else {
      await page.goto(`/session/${sessionId}?context=standalone`);
      await daemon.sse.waitForConnection(sessionId);
      await daemon.sendEvent(replayCompleteEvent({ sessionId }));
    }
    await fillComposer(page, '/auth');
    await page.locator('[data-web-shell-composer-submit]').click();
    await page
      .getByRole('button', {
        name: 'Qwen Account with Subscription',
        exact: true,
      })
      .click();

    // 【補足】成功表示か再試行ボタンのどちらか先に出た方（`.or()`）を結果として待ち、
    // 会員種別「Qwen Pro」が表示されていることを確認する。
    const success = page.locator('[data-subscription-success]');
    const retry = page.getByRole('button', { name: 'Try again', exact: true });
    const outcome = success.or(retry).first();
    await expect(outcome).toBeVisible();
    expect(await outcome.textContent()).toContain('Qwen Pro');
    expect(workspaceActivations).toEqual([]);
    expect(accountModelRequests).toBe(1);
    if (target === 'session') {
      expect(daemon.modelRequests()).toEqual([
        expect.objectContaining({
          method: 'POST',
          path: `/session/${sessionId}/model`,
          // #16738 made desktop subscription activation opt out of
          // persisting the activated model as the workspace default.
          // #16738 で、デスクトップのサブスクリプション有効化は、有効化したモデルを
          // ワークスペースの既定モデルとして永続化しない（オプトアウトする）ようになった。
          body: {
            modelId,
            _meta: { 'qwen.session.modelPersistDefault': false },
          },
        }),
      ]);
      expect(scenario.currentModel).toBe(modelId);
    } else {
      // 【補足】下書きの場合はまだセッションが無いので、選択したモデルは画面側に保持され、
      // 最初のメッセージ送信時の POST /standalone/sessions の modelServiceId として渡される。
      // その後、作成されたセッションへ prompt が送られることも確認する。
      await page
        .getByRole('dialog')
        .getByRole('button', { name: 'close' })
        .click();
      await expect(
        page.locator('[data-web-shell-model-button]'),
      ).toHaveAttribute('aria-label', /qwen3\.8-max|Qwen Max/i);
      await fillComposer(page, 'Test the newly selected subscription model');
      await page.locator('[data-web-shell-composer-submit]').click();
      const created = await waitForRequest(
        daemon,
        (request) =>
          request.method === 'POST' && request.path === '/standalone/sessions',
      );
      expect(requestBody(created)['modelServiceId']).toBe(modelId);
      const createdSessionId = requestBody(created)['sessionId'];
      await waitForRequest(
        daemon,
        (request) =>
          request.method === 'POST' &&
          request.path === `/session/${createdSessionId}/prompt`,
      );
    }
  });
}

test('hides the empty no-workspace group while keeping New session available @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    capabilities: { features: standaloneFeatures },
    standaloneSessions: [],
  });
  // 【補足】standalone セッションが 0 件なら、サイドバーの「No-workspace sessions」グループ自体を隠す。
  // ただし一覧の取得（GET /standalone/sessions）が終わってから判定しないと、
  // 「まだ読み込み中で出ていないだけ」と区別できないため、先に要求を待つ。
  // グループが無くても、New session → No workspace 選択で standalone セッションを作れること。
  const daemon = await installScenario(page, scenario, testInfo);
  await page.goto('/');
  await waitForRequest(
    daemon,
    (request) =>
      request.method === 'GET' && request.path === '/standalone/sessions',
  );

  await expect(page.getByTestId('standalone-active-group')).toHaveCount(0);
  await clickNewTask(page);
  await expect(page.locator('[data-web-shell-composer-submit]')).toBeVisible();
  await selectNoWorkspaceTarget(page);
  await fillComposer(page, 'Start the first standalone conversation');
  await page.locator('[data-web-shell-composer-submit]').click();
  await waitForRequest(
    daemon,
    (request) =>
      request.method === 'POST' && request.path === '/standalone/sessions',
  );
});

/** Standalone creation calls, ignoring the Recents list reads. （standalone セッションの作成要求だけを抽出する。最近の一覧の読み込み要求は除外する。） */
function standaloneCreates(
  daemon: MockDaemonController,
): DaemonRequestRecord[] {
  return daemon.requests.filter(
    (request) =>
      request.method === 'POST' && request.path === '/standalone/sessions',
  );
}

// 【補足】新規 standalone セッションが「最初のターンが終わる前から」サイドバーに出ることを確認する。
// 入口は 2 種類: 入力欄のワークスペースピッカー（composer）と、サイドバーのグループの New session（sidebar）。
// 流れ:
// 1. 入口を操作しただけでは作成要求は出ない（下書き状態。グループの行は既存の 1 件のまま）。
// 2. 送信すると POST /standalone/sessions → SSE 接続 → prompt 送信。応答待ち中（esc to cancel 表示）に
//    仮の名前「Standalone 2」の行がグループに出る。
// 3. ターン完了（turn_complete）後、一覧を再取得して自動生成タイトル（ここでは 'Completed conversation'）に更新される。
for (const entry of ['composer', 'sidebar'] as const) {
  test(`lists a new standalone session before its first turn finishes from the ${entry} @smoke`, async ({
    page,
  }, testInfo) => {
    const scenario = createWebShellDaemonScenario({
      capabilities: { features: standaloneFeatures },
      standaloneSessions: [
        standaloneSummary(
          '11111111-1111-4111-8111-111111111111',
          'Existing conversation',
        ),
      ],
    });
    const daemon = await installScenario(page, scenario, testInfo);
    await page.goto('/');
    const group = page.getByTestId('standalone-active-group');
    await expect(
      group.getByText('Existing conversation', { exact: true }),
    ).toBeVisible();

    if (entry === 'composer') {
      await selectNoWorkspaceTarget(page);
    } else {
      await group
        .getByRole('button', { name: 'No-workspace sessions', exact: true })
        .hover();
      await group
        .getByRole('button', { name: 'New session', exact: true })
        .click();
    }
    expect(standaloneCreates(daemon)).toHaveLength(0);
    await expect(group.locator('[data-web-shell-session-title]')).toHaveCount(
      1,
    );

    await fillComposer(page, 'Start a standalone conversation');
    await page.locator('[data-web-shell-composer-submit]').click();
    const create = await waitForRequest(
      daemon,
      (request) =>
        request.method === 'POST' && request.path === '/standalone/sessions',
    );
    const sessionId = String(requestBody(create)['sessionId']);
    await daemon.sse.waitForConnection(sessionId);
    await daemon.sendEvent(replayCompleteEvent({ sessionId }));
    await waitForRequest(
      daemon,
      (request) => request.path === `/session/${sessionId}/prompt`,
    );
    await expect(
      page.getByRole('button', { name: 'esc to cancel' }),
    ).toBeVisible();
    await expect(
      group.locator('[data-web-shell-session-title]', {
        hasText: 'Standalone 2',
      }),
    ).toBeVisible();

    scenario.standaloneSessions.find(
      (session) => session.sessionId === sessionId,
    )!.displayName = 'Completed conversation';
    await daemon.sendEvent(
      turnCompleteEvent('prompt-e2e', { id: 1, sessionId }),
    );
    await expect(
      group.locator('[data-web-shell-session-title]', {
        hasText: 'Completed conversation',
      }),
    ).toBeVisible();
    await expect(group.locator('[data-web-shell-session-title]')).toHaveCount(
      2,
    );
  });
}

test('the composer no-workspace target creates an exact standalone session @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    capabilities: { features: standaloneFeatures },
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoNewStandaloneChat(page);
  await fillComposer(page, 'Start a standalone conversation');
  await page.locator('[data-web-shell-composer-submit]').click();

  const create = await waitForRequest(
    daemon,
    (request) =>
      request.method === 'POST' && request.path === '/standalone/sessions',
  );
  // 【補足】作成要求の本文は approvalMode と sessionId の 2 つのキーだけ（余計な情報を送らない）。
  // sessionId はクライアント側で生成した UUID v4 形式。クライアントが ID を決めるので、
  // 応答が失われても同じ ID で状態を照会できる（下の「結果不明」テストの前提）。
  // 通常セッション用の POST /session は呼ばれず、URL は /session/<id>?context=standalone になる。
  const body = requestBody(create);
  expect(Object.keys(body).sort()).toEqual(['approvalMode', 'sessionId']);
  expect(body['approvalMode']).toBe('default');
  expect(body['sessionId']).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect(daemon.requests).not.toContainEqual(
    expect.objectContaining({ method: 'POST', path: '/session' }),
  );

  const sessionId = String(body['sessionId']);
  await expect(page).toHaveURL(
    new RegExp(
      `/session/${sessionId.replaceAll('-', '\\-')}\\?context=standalone$`,
    ),
  );
});

test('the sidebar New session keeps the primary workspace route on a capable daemon @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    capabilities: { features: standaloneFeatures },
    standaloneSessions: [
      standaloneSummary(
        '11111111-1111-4111-8111-111111111111',
        'Existing standalone conversation',
      ),
    ],
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoNewTask(page);
  await expect(
    page
      .getByTestId('standalone-active-group')
      .getByText('Existing standalone conversation', {
        exact: true,
      }),
  ).toBeVisible();
  // 【補足】standalone 対応デーモンでも、サイドバーの New session は従来どおりプライマリワークスペースで
  // 通常セッション（POST /session、cwd = ワークスペース）を作ること。
  // また通常セッション作成時に standalone 一覧を余計に再取得しない（GET 回数が増えない）ことも確認する。
  const standaloneReadsBeforeCreate = daemon.requests.filter(
    (request) =>
      request.method === 'GET' && request.path === '/standalone/sessions',
  ).length;
  await fillComposer(page, 'Start a workspace conversation');
  await page.locator('[data-web-shell-composer-submit]').click();

  const create = await waitForRequest(
    daemon,
    (request) => request.method === 'POST' && request.path === '/session',
  );
  expect(requestBody(create)['cwd']).toBe(scenario.workspaceCwd);
  expect(standaloneCreates(daemon)).toEqual([]);

  const sessionId = scenario.sessionId;
  await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(replayCompleteEvent({ sessionId }));
  await waitForRequest(
    daemon,
    (request) => request.path === `/session/${sessionId}/prompt`,
  );
  await expect(
    page.getByRole('button', { name: 'esc to cancel' }),
  ).toBeVisible();
  expect(
    daemon.requests.filter(
      (request) =>
        request.method === 'GET' && request.path === '/standalone/sessions',
    ),
  ).toHaveLength(standaloneReadsBeforeCreate);
});

test('keeps workspace navigation reachable inside a standalone chat @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: WORKSPACE_CWD,
    capabilities: {
      features: standaloneFeatures,
      workspaces: [
        { id: 'primary', cwd: WORKSPACE_CWD, primary: true, trusted: true },
      ],
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoNewStandaloneChat(page);

  // The workspace row survives the projectless context: without it there is no
  // route back to a workspace.
  // プロジェクトなしの画面でもワークスペースの行は残る: これが無いとワークスペースへ戻る経路がない。
  const sidebar = page.getByRole('complementary');
  const workspaceRow = sidebar.getByRole('button', {
    name: /^qwen-web-shell-e2e/,
  });
  await expect(workspaceRow).toBeVisible();

  // Row actions are hidden until the row is hovered.
  // 行のアクションボタンはホバーするまで隠れている。
  await workspaceRow.hover();
  await workspaceRow
    .locator('..')
    .getByRole('button', { name: 'New session', exact: true })
    .click();

  await fillComposer(page, 'Back to the workspace');
  await page.locator('[data-web-shell-composer-submit]').click();

  const create = await waitForRequest(
    daemon,
    (request) => request.method === 'POST' && request.path === '/session',
  );
  expect(requestBody(create)['cwd']).toBe(WORKSPACE_CWD);
});

test('hides the standalone entry point without the capability @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await page.goto('/');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  // A single workspace with no creation capabilities and no standalone
  // support hides the composer picker entirely.
  // ワークスペースが 1 つだけで、作成機能も standalone 対応も無い場合は、入力欄のピッカー自体を隠す。
  // 【補足】その場合でも New session は従来の POST /session で通常セッションを作る（後方互換）。
  await expect(page.locator('button[aria-label="Workspace"]')).toHaveCount(0);

  await clickNewTask(page);
  await fillComposer(page, 'Start a legacy conversation');
  await page.locator('[data-web-shell-composer-submit]').click();

  await waitForRequest(
    daemon,
    (request) => request.method === 'POST' && request.path === '/session',
  );
  expect(standaloneCreates(daemon)).toEqual([]);
});

// 【補足】作成結果が「不明」なケースのテスト（アーカイブ済み/未アーカイブの 2 パターン）。
// デーモンが 500 + standalone_creation_outcome_unknown を返す＝作成に成功したかどうか分からない状況
// （例: タイムアウトで応答だけ失われた）。ここで自動再試行すると同じ会話が二重に作られうるので:
// 1. 「Creation may have succeeded」を表示し、作成要求は 1 回だけ。送信ボタンは無効化される。
// 2. ワークスペースピッカーも隠し、New session も回復ガードで止めて、2 回目の作成を起こさない。
// 3. 実はデーモン側に作成されていた（scenario に追加）として「Check status」を押すと、一覧を照会して回復する。
// 4. アーカイブ済みで見つかった場合は「Unarchive」で復元（POST /standalone/sessions/unarchive）してから表示する。
// 最後まで作成要求が 1 回のままであることを確認する。
for (const isArchived of [false, true]) {
  test(`an uncertain ${isArchived ? 'archived ' : ''}standalone create stays recoverable and is never retried @smoke`, async ({
    page,
  }, testInfo) => {
    const scenario = createWebShellDaemonScenario({
      capabilities: { features: standaloneFeatures },
      standaloneCreateError: {
        status: 500,
        code: 'standalone_creation_outcome_unknown',
        message: 'creation outcome is unknown',
      },
    });
    const daemon = await installScenario(page, scenario, testInfo);

    await gotoNewStandaloneChat(page);
    await fillComposer(page, 'Do not duplicate this conversation');
    await page.locator('[data-web-shell-composer-submit]').click();

    await expect(page.getByText('Creation may have succeeded')).toBeVisible();
    expect(
      daemon.requests.filter(
        (request) =>
          request.method === 'POST' && request.path === '/standalone/sessions',
      ),
    ).toHaveLength(1);
    expect(daemon.requests).not.toContainEqual(
      expect.objectContaining({ method: 'POST', path: '/session' }),
    );

    await expect(
      page.locator('[data-web-shell-composer-submit]'),
    ).toBeDisabled();
    // The composer picker is not offered while the outcome is unknown, and a
    // plain new task is blocked by the recovery guard, so neither path may
    // start a second create.
    // 結果が不明な間は入力欄のピッカーを出さず、通常の新規作成も回復ガードでブロックされるため、
    // どちらの経路からも 2 回目の作成は始まらない。
    await expect(page.locator('button[aria-label="Workspace"]')).toHaveCount(0);
    await clickNewTask(page);
    expect(
      daemon.requests.filter(
        (request) =>
          request.method === 'POST' && request.path === '/standalone/sessions',
      ),
    ).toHaveLength(1);

    const group = page.getByTestId('standalone-active-group');
    await expect(group.locator('[data-web-shell-session-title]')).toHaveCount(
      0,
    );
    const sessionId = String(
      requestBody(standaloneCreates(daemon)[0])['sessionId'],
    );
    scenario.standaloneSessions.push({
      ...standaloneSummary(sessionId, 'Recovered conversation'),
      isArchived,
    });
    await page
      .getByRole('button', { name: 'Check status', exact: true })
      .click();
    if (isArchived) {
      await expect(group.locator('[data-web-shell-session-title]')).toHaveCount(
        0,
      );
      expect(standaloneCreates(daemon)).toHaveLength(1);
      await page
        .getByRole('button', { name: 'Unarchive', exact: true })
        .click();
      const unarchive = await waitForRequest(
        daemon,
        (request) =>
          request.method === 'POST' &&
          request.path === '/standalone/sessions/unarchive',
      );
      expect(requestBody(unarchive)).toEqual({ sessionIds: [sessionId] });
    }
    await expect(
      group.locator('[data-web-shell-session-title]', {
        hasText: 'Recovered conversation',
      }),
    ).toBeVisible();
    expect(standaloneCreates(daemon)).toHaveLength(1);
  });
}

test('no-workspace sessions remain visible beside collapsed Workspaces and persist independently @smoke', async ({
  page,
}, testInfo) => {
  const sessionId = '33333333-3333-4333-8333-333333333333';
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [...standaloneFeatures, 'workspace_qualified_rest_core'],
    },
    standaloneSessions: [
      standaloneSummary(sessionId, 'Independent conversation'),
    ],
  });
  // 【補足】サイドバーの折りたたみ状態の独立性と永続化のテスト:
  // 1. 「Workspaces」セクションを折りたたんでも、「No-workspace sessions」グループは別枠なので見え続ける。
  // 2. 折りたたみ状態はリロード後も保持される（localStorage に保存）。
  // 3. No-workspace グループ側を折りたたむと、Workspaces を開閉しても影響されない（それぞれ独立して保存）。
  // 4. セッション検索ダイアログでは折りたたまれたグループのセッションも見つかり、検索しても
  //    グループが勝手に展開されない。結果クリックで standalone の URL へ遷移する。
  await installScenario(page, scenario, testInfo);
  await page.goto('/');

  const sidebar = page.getByRole('complementary', { includeHidden: true });
  const projects = sidebar
    .getByRole('button', {
      name: 'Workspaces',
      exact: true,
    })
    .first();
  await expect(sidebar.getByTestId('recent-sessions')).toBeVisible();
  const group = sidebar.getByTestId('standalone-active-group');
  const toggle = group.getByRole('button', {
    name: 'No-workspace sessions',
    exact: true,
    includeHidden: true,
  });
  const row = group.getByText('Independent conversation', { exact: true });
  await expect(row).toBeVisible();
  await projects.click();
  await expect(projects).toHaveAttribute('aria-expanded', 'false');
  await expect(group).toBeVisible();
  await expect(row).toBeVisible();
  await page.reload();
  await expect(projects).toHaveAttribute('aria-expanded', 'false');
  await expect(row).toBeVisible();

  await toggle.click();
  await page.reload();
  await expect(projects).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(row).toHaveCount(0);
  await projects.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await page.reload();
  await expect(projects).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');

  await sidebar
    .getByRole('button', { name: 'Search sessions', exact: true })
    .click();
  const searchDialog = page.getByRole('dialog', {
    name: 'Search sessions',
    exact: true,
  });
  await searchDialog
    .getByRole('textbox', { name: 'Search sessions', exact: true })
    .fill('Independent');
  const searchResult = searchDialog
    .getByRole('option')
    .filter({ hasText: 'Independent' });
  await expect(searchResult).toBeVisible();
  await expect(row).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(
    await page.evaluate(() =>
      window.localStorage.getItem(
        'qwen.web-shell.sidebar.workspace-expanded:standalone:active',
      ),
    ),
  ).toBe('false');
  await searchResult.click();
  await expect(page).toHaveURL(
    new URL(
      `/session/${sessionId}?context=standalone`,
      String(testInfo.project.use.baseURL),
    ).href,
  );
});

test('no-workspace category matches peer header geometry and expansion affordances @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [
        ...standaloneFeatures,
        'workspace_qualified_rest_core',
        'session_organization',
      ],
    },
    standaloneSessions: [standaloneSummary('standalone-header', 'Standalone')],
  });
  // 【補足】No-workspace グループの見出しが、他の見出し（Pinned / Workspaces / Recent）と
  // 同じ見た目・操作感になっていることを確認する。Pinned 見出しを出すため既存セッションをピン留めする。
  // - 全見出しが開閉でき、高さ 32px・ラベル位置・文字色が揃う
  // - 開閉を示す山形アイコン（chevron）はラベルの右にあり、通常は透明、ホバーかフォーカスで表示される
  // - Enter / Space キーでも開閉でき、アイコンの形（path の d 属性）が変わる
  scenario.sessions[0].isPinned = true;
  await installScenario(page, scenario, testInfo);
  await page.goto('/');

  const sidebar = page.getByRole('complementary');
  const names = ['Pinned', 'Workspaces', 'No-workspace sessions', 'Recent'];
  const toggles = names.map((name) =>
    sidebar.getByRole('button', { name, exact: true }).first(),
  );
  for (const toggle of toggles) {
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  }

  const geometry = await Promise.all(
    toggles.map((toggle) =>
      toggle.evaluate((button) => {
        const header = button.parentElement!;
        const label = button.querySelector('span')!;
        const style = getComputedStyle(button);
        return {
          height: header.getBoundingClientRect().height,
          labelLeft: label.getBoundingClientRect().left,
          labelTop:
            label.getBoundingClientRect().top -
            header.getBoundingClientRect().top,
          color: style.color,
          marginBottom: getComputedStyle(header.parentElement!).marginBottom,
        };
      }),
    ),
  );
  for (const header of geometry) {
    expect(header.height).toBe(32);
    expect(header.labelLeft).toBe(geometry[1].labelLeft);
    expect(header.labelTop).toBe(geometry[1].labelTop);
    expect(header.color).toBe(geometry[1].color);
  }
  expect(geometry[2].marginBottom).toBe('0px');

  const toggle = toggles[2];
  const chevron = toggle.locator('svg');
  await expect(chevron).toHaveCount(1);
  await expect(chevron).toHaveAttribute('aria-hidden', 'true');
  const labelBox = await toggle.locator('span').boundingBox();
  const iconBox = await chevron.boundingBox();
  expect(iconBox!.x).toBeGreaterThanOrEqual(labelBox!.x + labelBox!.width);
  await page.mouse.move(1000, 700);
  await expect(chevron).toHaveCSS('opacity', '0');
  await toggle.hover();
  await expect(chevron).toHaveCSS('opacity', '1');
  await page.mouse.move(1000, 700);
  await page.keyboard.press('Tab');
  await toggle.focus();
  await expect(chevron).toHaveCSS('opacity', '1');
  const collapsedPath = await chevron.locator('path').getAttribute('d');
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(chevron.locator('path')).not.toHaveAttribute(
    'd',
    collapsedPath!,
  );
  await page.keyboard.press('Space');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
});

test('standalone Recents keeps lifecycle actions on exact standalone routes @smoke', async ({
  page,
}, testInfo) => {
  // 【補足】standalone セッションのライフサイクル操作（名前変更・エクスポート・アーカイブ・復元・削除）が、
  // すべて standalone 専用 API（/standalone/sessions/...）に送られることを確認する。
  // 通常セッション用の API に送ると、ワークスペースが無いため失敗または別のセッションを操作してしまう。
  // また一覧に内部的な作業ディレクトリ（/tmp/standalone/<id>）を表示しないことも確認する。
  const currentSessionId = '11111111-1111-4111-8111-111111111111';
  const otherSessionId = '22222222-2222-4222-8222-222222222222';
  const scenario = createWebShellDaemonScenario({
    sessionId: currentSessionId,
    capabilities: { features: standaloneFeatures },
    standaloneSessions: [
      standaloneSummary(currentSessionId, 'Current conversation'),
      standaloneSummary(otherSessionId, 'Other conversation'),
    ],
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await page.goto(
    `/session/${encodeURIComponent(currentSessionId)}?context=standalone`,
  );
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(currentSessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId, replayedCount: 0 }),
  );
  await expect(
    page.getByText('Other conversation', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(`/tmp/standalone/${otherSessionId}`)).toHaveCount(
    0,
  );

  await openSessionAction(page, 'Other conversation', 'Rename');
  const renameDialog = page.getByRole('dialog', { name: 'Rename' });
  await renameDialog.getByRole('textbox').fill('Renamed conversation');
  await renameDialog.getByRole('button', { name: 'Save' }).click();
  await expect(
    page.getByText('Renamed conversation', { exact: true }),
  ).toBeVisible();

  const download = page.waitForEvent('download');
  await openSessionAction(
    page,
    'Renamed conversation',
    'Export conversation record',
  );
  await expect((await download).suggestedFilename()).toBe(
    `${otherSessionId}.html`,
  );

  await openSessionAction(page, 'Renamed conversation', 'Archive');
  await expect(
    page.getByText('Renamed conversation', { exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page
    .getByRole('navigation', { name: 'Settings' })
    .getByRole('button', { name: 'Archived conversations', exact: true })
    .click();
  await expect(
    page.getByText('Renamed conversation', { exact: true }),
  ).toBeVisible();

  const archivedRow = page
    .locator(
      '[data-web-shell-archived-sessions] [data-web-shell-session-title]',
      { hasText: 'Renamed conversation' },
    )
    .locator('..');
  await archivedRow.hover();
  await archivedRow
    .getByRole('button', { name: 'Restore', exact: true })
    .click();
  await expect(
    page.locator('[data-web-shell-archived-sessions]'),
  ).not.toContainText('Renamed conversation');
  await page
    .getByRole('region', { name: 'Settings', exact: true })
    .getByRole('button', { name: 'back', exact: true })
    .click();
  await expect(
    page.getByText('Renamed conversation', { exact: true }),
  ).toBeVisible();
  await openSessionAction(page, 'Renamed conversation', 'Delete');
  const deleteDialog = page.getByRole('dialog', { name: 'Delete' });
  await deleteDialog.getByRole('button', { name: 'Delete' }).click();
  await expect(
    page.getByText('Renamed conversation', { exact: true }),
  ).toHaveCount(0);

  expect(
    daemon.requests.map((request) => `${request.method} ${request.path}`),
  ).toEqual(
    expect.arrayContaining([
      `PATCH /standalone/sessions/${otherSessionId}/metadata`,
      `GET /standalone/sessions/${otherSessionId}/export`,
      'POST /standalone/sessions/archive',
      'POST /standalone/sessions/unarchive',
      'POST /standalone/sessions/delete',
    ]),
  );
});

async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

// 【補足】以下はテスト用ヘルパー群。
// clickNewTask: サイドバー等の最初の「New session」ボタンが押せるようになってから押す。
async function clickNewTask(page: Page): Promise<void> {
  const newTask = page
    .getByRole('button', { name: 'New session', exact: true })
    .first();
  await expect(newTask).toBeEnabled();
  await newTask.click();
}

async function gotoNewTask(page: Page): Promise<void> {
  await page.goto('/');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await clickNewTask(page);
}

// 【補足】入力欄の「Workspace」ピッカーを開き、「No workspace」（standalone）を選ぶ。
async function selectNoWorkspaceTarget(page: Page): Promise<void> {
  await page.locator('button[aria-label="Workspace"]').click();
  await page
    .getByRole('menuitemradio', {
      name: 'No workspace',
      exact: true,
    })
    .click();
}

async function gotoNewStandaloneChat(page: Page): Promise<void> {
  await page.goto('/');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await selectNoWorkspaceTarget(page);
}

async function fillComposer(page: Page, text: string): Promise<void> {
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.type(text);
}

// 【補足】サイドバーのセッション行にホバーして More actions メニューを開き、指定の項目を選ぶ。
async function openSessionAction(
  page: Page,
  sessionName: string,
  actionName: string,
): Promise<void> {
  const row = page
    .locator('[data-web-shell-session-title]', { hasText: sessionName })
    .locator('..');
  await row.hover();
  await row.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: actionName, exact: true }).click();
}

// 【補足】モックデーモンが返す standalone セッション一覧の 1 件を作る。
// sourceType / context.kind が 'standalone' であることで UI は standalone と判定する。
// workspaceCwd はデーモン内部の作業ディレクトリで、UI には表示されてはいけない値。
function standaloneSummary(sessionId: string, displayName: string) {
  return {
    sessionId,
    workspaceCwd: `/tmp/standalone/${sessionId}`,
    sourceType: 'standalone' as const,
    context: { kind: 'standalone' as const },
    createdAt: '2026-08-31T00:00:00.000Z',
    updatedAt: '2026-08-31T00:00:00.000Z',
    displayName,
    clientCount: 0,
    hasActivePrompt: false,
    isArchived: false,
  };
}

// 【補足】条件に合う要求がモックデーモンに記録されるまで expect.poll で待ち、最初の 1 件を返す。
async function waitForRequest(
  daemon: MockDaemonController,
  predicate: (request: DaemonRequestRecord) => boolean,
): Promise<DaemonRequestRecord> {
  await expect.poll(() => daemon.requests.some(predicate)).toBe(true);
  const request = daemon.requests.find(predicate);
  if (!request) throw new Error('Expected daemon request was not recorded.');
  return request;
}

// 【補足】記録された要求の本文がオブジェクトであることを確かめてから返す（型の絞り込み）。
// body は unknown 型なので、配列や null でないことを確認しないと `body['key']` でアクセスできない。
function requestBody(request: DaemonRequestRecord): Record<string, unknown> {
  if (
    typeof request.body !== 'object' ||
    request.body === null ||
    Array.isArray(request.body)
  ) {
    throw new Error(
      `Expected an object body for ${request.method} ${request.path}`,
    );
  }
  return request.body as Record<string, unknown>;
}
