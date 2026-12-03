import { fileURLToPath } from 'node:url';
import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  permissionRequestEvent,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
  type DaemonRequestRecord,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';
import {
  emptyMobileComposerLayout,
  emptyMobileComposerSelectors,
  expectEmptyMobileComposerAnchored,
  expectEmptyMobileWelcomeChromeVisible,
  gotoEmptyMobileWelcomeHarness,
} from './utils/emptyMobileComposer';

// 【補足】このファイルの役割: Web Shell（ブラウザで動く Qwen Code のチャット UI）の基本機能をまとめて確認する
// Playwright のスモークテスト（@smoke）。CI の主要な回帰検出網で、以下を広く浅くカバーする:
// - 過去ログの再生（replay）、プロンプト送信とストリーミング応答の表示、会話の分岐（branch）
// - モデルの推論（reasoning / thinking）設定 UI と、セッション遅延作成（lazy session creation）時の設定の受け渡し
// - 拡張機能（Extension）アーカイブのアップロード、貼り付け、SSE 接続の管理
// - ツール実行の許可（permission）UI、スラッシュメニューや各種ダイアログ、音声入力のゲート
// - モバイル/デスクトップでの入力欄（コンポーザー）のレイアウト、画像の貼り付け・ドロップ
// 本物のデーモン（qwen serve）は使わず、./utils/mockDaemon.ts の installMockDaemon() が
// page.route() で HTTP API と SSE を横取りしてシナリオどおりに応答する。
// 「遅延作成」とは、ウェルカム画面（新規チャット）ではセッションを作らず、最初の送信時に POST /session する方式のこと。
//
// 【補足】入力欄レイアウトのテストで使うビューポートの高さ（px）。`as const` で読み取り専用のリテラル型にする。
const COMPOSER_VIEWPORT_HEIGHTS = [1000, 800, 600] as const;

// 【補足】以下 3 つは、デーモンがセッション/モデルごとに返す「設定オプション（configOptions）」のフィクスチャ。
// reasoning_effort（推論の強さ）を UI がどう描くかを検証するために使う。
// - qwen38ReasoningConfigOptions: 思考オフ（none）と 3 段階の強さを選べる通常パターン。
// - qwen38MandatoryReasoningConfigOptions: thinkingMandatory = 思考を切れないモデル（none が無い）。
// - toggleOnlyReasoningConfigOptions: 強さの段階が無く、思考のオン/オフだけ切り替えられるモデル。
// _meta['qwenCode/reasoning'] は UI 向けの補助情報（既定の強さなど）。
const qwen38ReasoningConfigOptions = (currentValue = 'xhigh') => [
  {
    id: 'reasoning_effort',
    name: 'Reasoning effort',
    type: 'select',
    currentValue,
    options: [
      { value: 'none', name: 'Thinking off' },
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'xhigh', name: 'Extra high' },
    ],
    _meta: {
      'qwenCode/reasoning': { defaultEffort: 'xhigh' },
    },
  },
];

const qwen38MandatoryReasoningConfigOptions = (currentValue = 'xhigh') => [
  {
    id: 'reasoning_effort',
    name: 'Reasoning effort',
    type: 'select',
    currentValue,
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'xhigh', name: 'Extra high' },
    ],
    _meta: {
      'qwenCode/reasoning': {
        defaultEffort: 'xhigh',
        thinkingMandatory: true,
      },
    },
  },
];

const toggleOnlyReasoningConfigOptions = (currentValue = 'default') => [
  {
    id: 'reasoning_effort',
    name: 'Reasoning effort',
    type: 'select',
    currentValue,
    options: [
      { value: 'none', name: 'Thinking off' },
      { value: 'default', name: 'Thinking on' },
    ],
    _meta: {
      'qwenCode/reasoning': { toggleOnly: true },
    },
  },
];

// 【補足】最も基本的なテスト: 過去ログ 3 イベント（ユーザー発言・回答・ターン完了）が再生されて表示されること。
// 加えて、メッセージのテキスト選択色（::selection）のスタイルがユーザー/アシスタント両方の行に効いていることを確認する。
test('loads replayed transcript and connects to fake daemon @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Hello from replay', { id: 1 }),
      assistantTextEvent('Hello from fake daemon', { id: 2 }),
      turnCompleteEvent('prompt-replay', { id: 3 }),
    ],
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);

  await expect(page.locator('[data-web-shell-message-list]')).toContainText(
    'Hello from replay',
  );
  await expect(page.locator('[data-web-shell-message-list]')).toContainText(
    'Hello from fake daemon',
  );

  // #8214: pin the explicit ::selection rule on message content. This
  // asserts the rule is present and matches every [data-user-selectable]
  // wrapper row (user and assistant alike), not just the first one; it
  // does not verify the Firefox paint effect itself (no Firefox project is
  // configured).
  //
  // 日本語
  // #8214: メッセージ本文に明示した ::selection ルールを固定確認する。このテストは、ルールが存在し、
  // 最初の 1 行だけでなく [data-user-selectable] のすべてのラッパー行（ユーザー・アシスタントとも）に
  // 当たっていることを確認する。Firefox での実際の描画効果そのものは検証しない
  // （Firefox 用のプロジェクトは設定されていない）。
  const selectionBackgrounds = await page.evaluate(() => {
    // Match the wrapper rows themselves, not their descendants - a single
    // row renders many descendant elements, so counting descendants does
    // not enforce the "both roles present" invariant.
    // ラッパー行そのものを対象にし、その子孫は数えない — 1 行は多数の子孫要素を描くので、
    // 子孫を数えると「両方の役割（ユーザー・アシスタント）がある」という前提を保証できない。
    const rows = document.querySelectorAll('[data-user-selectable]');
    return Array.from(rows, (row) => {
      // ::selection applies to the element's text content; sample the first
      // text-bearing descendant (or the row itself if it has none).
      // ::selection は要素のテキストに適用されるので、最初の子孫（無ければ行自身）を見本として調べる。
      const target = row.querySelector('*') ?? row;
      return getComputedStyle(target, '::selection').backgroundColor;
    });
  });
  // The fixture renders both a user and an assistant message, so there must
  // be at least two selectable rows and every one must carry the rule.
  // フィクスチャはユーザーとアシスタントのメッセージを 1 つずつ描くので、選択可能な行は少なくとも 2 つあり、
  // そのすべてにルールが適用されていなければならない。
  expect(selectionBackgrounds.length).toBeGreaterThanOrEqual(2);
  for (const bg of selectionBackgrounds) {
    expect(bg).toBe('rgba(0, 128, 255, 0.3)');
  }
});

// 【補足】会話の分岐（branch / fork）のテスト。3 ターンある会話の 1 ターン目の回答で「New chat from here」を押すと:
// 1. POST /session/<id>/branch に atRecordId（分岐点となる回答の記録 ID = branchRecordId）が送られる。
// 2. 新しいセッション（scenario.branch）へ遷移し、1 ターン目までの内容だけが表示される（2・3 ターン目は無い）。
//    元のセッションのイベント（9 件）は変更されない。
// 3. 分岐先で送信したプロンプトは分岐先のセッション ID 宛てに送られる。
// 4. リロード後も分岐先で「New chat from here」が使える（branchRecordId が再生後も保持される）。
test('branches from an earlier completed Assistant response and resumes the fork @smoke', async ({
  page,
}, testInfo) => {
  const branchRecordId = '11111111-1111-4111-8111-111111111111';
  const branchSessionId = 'web-shell-e2e-branch';
  const firstTurn = [
    userTextEvent('First question', { id: 1 }),
    assistantTextEvent('First completed answer', {
      id: 2,
      branchRecordId,
    }),
    turnCompleteEvent('prompt-1', { id: 3 }),
  ];
  const scenario = createWebShellDaemonScenario({
    events: [
      ...firstTurn,
      userTextEvent('Second question', { id: 4 }),
      assistantTextEvent('Second completed answer', {
        id: 5,
        branchRecordId: '22222222-2222-4222-8222-222222222222',
      }),
      turnCompleteEvent('prompt-2', { id: 6 }),
      userTextEvent('Third question', { id: 7 }),
      assistantTextEvent('Third completed answer', {
        id: 8,
        branchRecordId: '33333333-3333-4333-8333-333333333333',
      }),
      turnCompleteEvent('prompt-3', { id: 9 }),
    ],
    branch: {
      sessionId: branchSessionId,
      clientId: 'web-shell-e2e-branch-client',
      displayName: 'First answer branch',
      events: firstTurn,
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  const firstAnswerRow = page
    .locator('[data-web-shell-message-row]')
    .filter({ hasText: 'First completed answer' });
  await firstAnswerRow.hover();
  await firstAnswerRow
    .getByRole('button', { name: 'New chat from here', exact: true })
    .click();

  await expect.poll(() => daemon.branchRequests().length).toBe(1);
  const branchRequest = firstRequest(daemon.branchRequests());
  expect(branchRequest.path).toBe(
    `/session/${encodeURIComponent(scenario.sessionId)}/branch`,
  );
  expect(requestBodyRecord(branchRequest)).toEqual({
    atRecordId: branchRecordId,
  });
  await expect(page).toHaveURL(
    new RegExp(`/session/${encodeURIComponent(branchSessionId)}$`),
  );
  await completeReplay(
    page,
    daemon,
    branchSessionId,
    scenario.branch?.events.length,
  );
  const messages = page.locator('[data-web-shell-message-list]');
  await expect(messages).toContainText('First completed answer');
  await expect(messages).not.toContainText('Second completed answer');
  await expect(messages).not.toContainText('Third completed answer');
  expect(scenario.events).toHaveLength(9);

  await fillComposer(page, 'Continue from the fork');
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect
    .poll(
      () =>
        daemon
          .promptRequests()
          .filter(
            (request) => request.path === `/session/${branchSessionId}/prompt`,
          ).length,
    )
    .toBe(1);

  await page.reload();
  await completeReplay(
    page,
    daemon,
    branchSessionId,
    scenario.branch?.events.length,
  );
  const restoredFirstAnswer = page
    .locator('[data-web-shell-message-row]')
    .filter({ hasText: 'First completed answer' });
  await restoredFirstAnswer.hover();
  await expect(
    restoredFirstAnswer.getByRole('button', {
      name: 'New chat from here',
      exact: true,
    }),
  ).toBeVisible();
});

// 【補足】プロンプト送信 → ストリーミング応答の基本経路。送信要求の宛先・本文を確認した後、
// daemon.sse.split() で回答イベントを細切れの SSE フレームとして送り（チャンク境界をまたぐ受信の検証）、
// ターン完了で画面に回答が表示されることを確認する。
test('submits a prompt and renders a streamed assistant response @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  await fillComposer(page, 'Ping from browser smoke');
  await page.locator('[data-web-shell-composer-submit]').click();

  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  const promptRequest = firstRequest(daemon.promptRequests());
  expect(promptRequest.method).toBe('POST');
  expect(promptRequest.path).toBe(`/session/${scenario.sessionId}/prompt`);
  expectPromptBodyToContainText(
    requestBodyRecord(promptRequest),
    'Ping from browser smoke',
  );

  await daemon.sse.split(assistantTextEvent('Pong from fake SSE', { id: 10 }));
  await daemon.sendEvent(turnCompleteEvent('prompt-e2e', { id: 11 }));

  await expect(page.locator('[data-web-shell-message-list]')).toContainText(
    'Pong from fake SSE',
  );
});

// 【補足】既存セッションでのモデルポップオーバーからの推論設定。
// - 初期状態: 思考オン・強さ Extra High（xhigh）、モデルボタンにも表示される。
// - Medium を選ぶと POST .../config-option に { configId, value: 'medium', persist: true } が送られる。
// - 思考をオフにすると value: 'none' が送られ、強さボタンは無効化。押下表示は直前ではなく既定の xhigh に戻る。
// - 再度オンにすると既定の xhigh が送られる。
// - モデルのサブメニューは検索欄付きで開ける。
test('configures qwen3.8-max reasoning from the model popover @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    state: {
      configOptions: qwen38ReasoningConfigOptions(),
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  await page.locator('[data-web-shell-model-button]').click();
  const controls = page.locator('[data-web-shell-model-reasoning]');
  const modelButton = page.locator('[data-web-shell-model-button]');
  const modelSubmenu = page.locator('[data-web-shell-model-submenu-trigger]');
  const thinking = controls.locator('[data-web-shell-thinking-toggle]');
  const medium = controls.locator('[data-web-shell-effort="medium"]');
  const xhigh = controls.locator('[data-web-shell-effort="xhigh"]');
  await expect(controls).toBeVisible();
  await expect(modelSubmenu).toBeVisible();
  await expect(modelButton).toContainText('Extra High');
  await expect(thinking).toBeChecked();
  await expect(xhigh).toHaveAttribute('aria-pressed', 'true');

  await medium.click();
  await expect.poll(() => daemon.configOptionRequests().length).toBe(1);
  expect(
    requestBodyRecord(firstRequest(daemon.configOptionRequests())),
  ).toEqual({
    configId: 'reasoning_effort',
    value: 'medium',
    persist: true,
  });
  await expect(medium).toHaveAttribute('aria-pressed', 'true');
  await expect(modelButton).toContainText('Medium');

  await thinking.click();
  await expect.poll(() => daemon.configOptionRequests().length).toBe(2);
  expect(requestBodyRecord(daemon.configOptionRequests()[1]!)).toEqual({
    configId: 'reasoning_effort',
    value: 'none',
    persist: true,
  });
  await expect(thinking).not.toBeChecked();
  await expect(medium).toBeDisabled();
  await expect(medium).toHaveAttribute('aria-pressed', 'false');
  await expect(
    controls.locator('[data-web-shell-effort="xhigh"]'),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(modelButton).toContainText('Thinking Off');

  await thinking.click();
  await expect.poll(() => daemon.configOptionRequests().length).toBe(3);
  expect(requestBodyRecord(daemon.configOptionRequests()[2]!)).toEqual({
    configId: 'reasoning_effort',
    value: 'xhigh',
    persist: true,
  });
  await expect(thinking).toBeChecked();
  await expect(modelButton).toContainText('Extra High');

  await modelSubmenu.click();
  await expect(page.locator('[data-web-shell-model-submenu]')).toBeVisible();
  await expect(
    page.locator('[data-web-shell-model-submenu] input[type="search"]'),
  ).toBeVisible();
});

// 【補足】思考必須（thinkingMandatory）モデルでは思考トグルはオンのまま無効化されるが、
// 強さ（effort）は会話後でも、さらにプロンプト実行中でも変更できることを確認する。
// 実行中に設定変更を禁止すると、長い処理の途中で調整できず不便になるため。
test('keeps mandatory qwen3.8-max effort switchable after messages and while running @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    events: [
      userTextEvent('Completed question', { id: 1 }),
      assistantTextEvent('Completed answer', { id: 2 }),
      turnCompleteEvent('completed-prompt', { id: 3 }),
    ],
    state: {
      configOptions: qwen38MandatoryReasoningConfigOptions(),
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  await expect(page.locator('[data-web-shell-message-list]')).toContainText(
    'Completed answer',
  );
  const modelButton = page.locator('[data-web-shell-model-button]');
  await modelButton.click();
  const controls = page.locator('[data-web-shell-model-reasoning]');
  const thinking = controls.locator('[data-web-shell-thinking-toggle]');
  const medium = controls.locator('[data-web-shell-effort="medium"]');
  await expect(controls).toBeVisible();
  await expect(thinking).toBeChecked();
  await expect(thinking).toBeDisabled();
  await expect(medium).toBeEnabled();
  await medium.click();
  await expect.poll(() => daemon.configOptionRequests().length).toBe(1);
  expect(
    requestBodyRecord(firstRequest(daemon.configOptionRequests())),
  ).toEqual({
    configId: 'reasoning_effort',
    value: 'medium',
    persist: true,
  });

  await page.keyboard.press('Escape');
  await fillComposer(page, 'Keep switching while this prompt runs');
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await modelButton.click();
  const low = controls.locator('[data-web-shell-effort="low"]');
  await expect(low).toBeEnabled();
  await low.click();
  await expect.poll(() => daemon.configOptionRequests().length).toBe(2);
  expect(requestBodyRecord(daemon.configOptionRequests()[1]!)).toEqual({
    configId: 'reasoning_effort',
    value: 'low',
    persist: true,
  });
  await expect(modelButton).toContainText('Low');
});

// 【補足】ウェルカム画面（まだセッションが無い状態）での推論設定のプレビューと、送信時の反映のテスト。
// 1. セッション未作成でもプロバイダー一覧（/workspace/providers）のモデル情報から推論設定 UI を出せる。
//    操作してもデーモンへの config-option 要求や POST /session は送らない（画面内で保持するだけ）。
// 2. 推論設定を持たないモデル（-preview / -latest / qwen-plus）に切り替えると UI が消え、表示から強さが外れる。
//    元のモデルに戻ると既定値が表示される。
// 3. 送信すると、POST /session → モデル設定（/model）→ 推論設定（/config-option, medium）→ prompt の順で送られる。
//    順序が逆だとプロンプトが古い設定のまま実行されてしまうため、記録の index で順序を確認する。
// 4. providersDelayMs で遅れて届く古いプロバイダー応答が、選んだ設定（Medium）を上書きしないことを確認する。
// 5. New session でウェルカムに戻ってもプロバイダー一覧を再取得せず、設定は Medium のまま。
test('previews qwen3.8-max reasoning before lazy session creation @smoke', async ({
  page,
}, testInfo) => {
  const stableModel = {
    modelId: 'qwen3.8-max',
    baseModelId: 'qwen3.8-max',
    name: 'qwen3.8-max',
    contextLimit: 131_072,
    isCurrent: true,
    isRuntime: false,
    configOptions: qwen38ReasoningConfigOptions(),
  };
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    state: {
      configOptions: qwen38ReasoningConfigOptions('none'),
      models: {
        currentModelId: 'qwen3.8-max',
        availableModels: [
          {
            modelId: 'qwen3.8-max',
            baseModelId: 'qwen3.8-max',
            name: 'qwen3.8-max',
            contextLimit: 131_072,
          },
        ],
      },
    },
    providers: {
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'qwen-oauth',
          current: true,
          models: [
            stableModel,
            {
              modelId: 'qwen3.8-max-preview',
              baseModelId: 'qwen3.8-max-preview',
              name: 'qwen3.8-max-preview',
              isCurrent: false,
              isRuntime: false,
            },
            {
              modelId: 'qwen3.8-max-latest',
              baseModelId: 'qwen3.8-max-latest',
              name: 'qwen3.8-max-latest',
              isCurrent: false,
              isRuntime: false,
            },
            {
              modelId: 'qwen-plus',
              baseModelId: 'qwen-plus',
              name: 'qwen-plus',
              isCurrent: false,
              isRuntime: false,
            },
          ],
        },
      ],
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await page.goto('/');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();

  const modelButton = page.locator('[data-web-shell-model-button]');
  await expect(modelButton).toContainText('qwen3.8-max · Extra High');
  await modelButton.click();
  const controls = page.locator('[data-web-shell-model-reasoning]');
  await expect(controls).toBeVisible();
  await expect(
    controls.locator('[data-web-shell-thinking-toggle]'),
  ).toBeChecked();
  await expect(
    controls.locator('[data-web-shell-thinking-toggle]'),
  ).toBeEnabled();
  await expect(controls.locator('[data-web-shell-effort="low"]')).toBeEnabled();
  const medium = controls.locator('[data-web-shell-effort="medium"]');
  await expect(medium).toBeEnabled();
  await expect(
    controls.locator('[data-web-shell-effort="xhigh"]'),
  ).toBeVisible();
  await medium.click();
  await expect(medium).toHaveAttribute('aria-pressed', 'true');
  await expect(modelButton).toContainText('qwen3.8-max · Medium');
  const thinking = controls.locator('[data-web-shell-thinking-toggle]');
  await thinking.click();
  await expect(thinking).not.toBeChecked();
  await expect(medium).toBeDisabled();
  await expect(medium).toHaveAttribute('aria-pressed', 'false');
  await expect(
    controls.locator('[data-web-shell-effort="xhigh"]'),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(modelButton).toContainText('qwen3.8-max · Thinking Off');
  await thinking.click();
  await expect(thinking).toBeChecked();
  await expect(medium).toBeEnabled();
  await expect(modelButton).toContainText('qwen3.8-max · Extra High');
  expect(daemon.configOptionRequests()).toHaveLength(0);
  expect(
    daemon.requests.filter(
      (request) => request.method === 'POST' && request.path === '/session',
    ),
  ).toHaveLength(0);
  await page.locator('[data-web-shell-model-submenu-trigger]').click();
  await page
    .locator('[data-web-shell-model-submenu]')
    .getByRole('button', { name: 'qwen3.8-max-preview', exact: true })
    .click();
  await expect(modelButton).toContainText('qwen3.8-max-preview');
  await expect(modelButton).not.toContainText('Extra High');

  await modelButton.click();
  await expect(page.locator('[data-web-shell-model-reasoning]')).toHaveCount(0);
  await page
    .locator('[data-web-shell-toolbar-popover]:visible')
    .getByRole('button', { name: 'qwen3.8-max-latest', exact: true })
    .click();
  await expect(modelButton).toContainText('qwen3.8-max-latest');
  await expect(modelButton).not.toContainText('Extra High');

  await modelButton.click();
  await page
    .locator('[data-web-shell-toolbar-popover]:visible')
    .getByRole('button', { name: 'qwen-plus', exact: true })
    .click();
  await expect(modelButton).toContainText('qwen-plus');
  await expect(modelButton).not.toContainText('Extra High');

  await modelButton.click();
  await page
    .locator('[data-web-shell-toolbar-popover]:visible')
    .getByRole('button', { name: 'qwen3.8-max', exact: true })
    .click();
  await expect(modelButton).toContainText('qwen3.8-max · Extra High');
  await modelButton.click();
  await page.locator('[data-web-shell-effort="medium"]').click();
  await expect(modelButton).toContainText('qwen3.8-max · Medium');
  expect(
    daemon.requests.filter(
      (request) => request.method === 'POST' && request.path === '/session',
    ),
  ).toHaveLength(0);

  await page.keyboard.press('Escape');
  scenario.providersDelayMs = 500;
  const staleProvidersResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/workspace/providers',
  );
  await fillComposer(page, 'Create the lazy session');
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect
    .poll(
      () =>
        daemon.requests.filter(
          (request) => request.method === 'POST' && request.path === '/session',
        ).length,
    )
    .toBe(1);
  await expect.poll(() => daemon.configOptionRequests().length).toBe(1);
  expect(
    requestBodyRecord(firstRequest(daemon.configOptionRequests())),
  ).toEqual({
    configId: 'reasoning_effort',
    value: 'medium',
    persist: true,
  });
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await daemon.sendEvent(
    turnCompleteEvent('persisted-reasoning-prompt', { id: 1 }),
  );
  await staleProvidersResponse;
  await page.waitForTimeout(50);
  const configRequestIndex = daemon.requests.findIndex(
    (request) =>
      request.method === 'POST' &&
      /\/session\/[^/]+\/config-option$/.test(request.path),
  );
  const promptRequestIndex = daemon.requests.findIndex(
    (request) =>
      request.method === 'POST' &&
      /\/session\/[^/]+\/prompt\/?$/.test(request.path),
  );
  expect(configRequestIndex).toBeGreaterThanOrEqual(0);
  const modelRequestIndex = daemon.requests.findIndex(
    (request) =>
      request.method === 'POST' &&
      /\/session\/[^/]+\/model$/.test(request.path),
  );
  expect(modelRequestIndex).toBeGreaterThanOrEqual(0);
  expect(modelRequestIndex).toBeLessThan(configRequestIndex);
  expect(configRequestIndex).toBeLessThan(promptRequestIndex);
  await expect(modelButton).toContainText('qwen3.8-max · Medium');
  await modelButton.click();
  await expect(page.locator('[data-web-shell-thinking-toggle]')).toBeChecked();
  await expect(page.locator('[data-web-shell-thinking-toggle]')).toBeEnabled();
  await expect(
    page.locator('[data-web-shell-effort="medium"]'),
  ).toHaveAttribute('aria-pressed', 'true');

  const qualifiedProviderRequestCount = () =>
    daemon.requests.filter(
      (request) =>
        request.method === 'GET' &&
        /^\/workspaces\/[^/]+\/providers\/?$/.test(request.path),
    ).length;
  const providersBeforeClear = qualifiedProviderRequestCount();
  await page.keyboard.press('Escape');
  await page
    .getByRole('button', { name: 'New session', exact: true })
    .first()
    .click();
  await expect.poll(() => new URL(page.url()).pathname).toBe('/');
  await expect(modelButton).toContainText('qwen3.8-max · Medium');
  expect(qualifiedProviderRequestCount()).toBe(providersBeforeClear);
  expect(
    daemon.requests.filter(
      (request) => request.method === 'POST' && request.path === '/session',
    ),
  ).toHaveLength(1);
});

// 【補足】思考必須モデルをウェルカム画面（gotoEmptyMobileWelcomeHarness のハーネス）で扱う場合も、
// 強さを変更でき、セッション作成後に config-option として送られることを確認する。
test('keeps mandatory qwen3.8-max effort switchable before lazy session creation @smoke', async ({
  page,
}, testInfo) => {
  const stableModel = {
    modelId: 'qwen3.8-max',
    baseModelId: 'qwen3.8-max',
    name: 'qwen3.8-max',
    contextLimit: 131_072,
    isCurrent: true,
    isRuntime: false,
    configOptions: qwen38MandatoryReasoningConfigOptions(),
  };
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    state: {
      configOptions: qwen38MandatoryReasoningConfigOptions(),
      models: {
        currentModelId: 'qwen3.8-max',
        availableModels: [
          {
            modelId: 'qwen3.8-max',
            baseModelId: 'qwen3.8-max',
            name: 'qwen3.8-max',
            contextLimit: 131_072,
          },
        ],
      },
    },
    providers: {
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'qwen-oauth',
          current: true,
          models: [stableModel],
        },
      ],
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoEmptyMobileWelcomeHarness(page);

  const modelButton = page.locator('[data-web-shell-model-button]');
  await modelButton.click();
  const thinking = page.locator('[data-web-shell-thinking-toggle]');
  await expect(thinking).toBeChecked();
  await expect(thinking).toBeDisabled();
  await expect(modelButton).toContainText('Extra High');
  const medium = page.locator('[data-web-shell-effort="medium"]');
  await expect(medium).toBeEnabled();
  await medium.click();
  await expect(medium).toHaveAttribute('aria-pressed', 'true');
  await expect(modelButton).toContainText('Medium');
  expect(daemon.configOptionRequests()).toHaveLength(0);

  await page.keyboard.press('Escape');
  await fillComposer(page, 'Create the mandatory-thinking session');
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect.poll(() => daemon.configOptionRequests().length).toBe(1);
  expect(
    requestBodyRecord(firstRequest(daemon.configOptionRequests())),
  ).toEqual({
    configId: 'reasoning_effort',
    value: 'medium',
    persist: true,
  });
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
});

// 【補足】ウェルカム画面で別モデルに切り替えてから元に戻した場合、元モデルの設定（Medium）が保たれ、
// もともとデーモン側の設定と同じなので送信時に余計な config-option 要求を送らないことを確認する。
test('keeps the target welcome preference when switching away and back @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    state: {
      configOptions: qwen38ReasoningConfigOptions('medium'),
      models: undefined,
    },
    providers: {
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'qwen-oauth',
          current: true,
          models: [
            {
              modelId: 'qwen3.8-max',
              baseModelId: 'qwen3.8-max',
              name: 'qwen3.8-max',
              isCurrent: true,
              isRuntime: false,
              configOptions: qwen38ReasoningConfigOptions('medium'),
            },
            {
              modelId: 'qwen-plus',
              baseModelId: 'qwen-plus',
              name: 'qwen-plus',
              isCurrent: false,
              isRuntime: false,
            },
          ],
        },
      ],
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoEmptyMobileWelcomeHarness(page);

  const modelButton = page.locator('[data-web-shell-model-button]');
  await expect(modelButton).toContainText('qwen3.8-max · Medium');
  await modelButton.click();
  await page.locator('[data-web-shell-model-submenu-trigger]').click();
  await page
    .locator('[data-web-shell-model-submenu]')
    .getByRole('button', { name: 'qwen-plus', exact: true })
    .click();
  await expect(modelButton).toContainText('qwen-plus');
  await expect(modelButton).not.toContainText('Medium');

  await modelButton.click();
  await page
    .locator('[data-web-shell-toolbar-popover]:visible')
    .getByRole('button', { name: 'qwen3.8-max', exact: true })
    .click();
  await expect(modelButton).toContainText('qwen3.8-max · Medium');

  await page.keyboard.press('Escape');
  await fillComposer(page, 'Use the existing model preference');
  await page.locator('[data-web-shell-composer-submit]').click();

  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(daemon.configOptionRequests()).toEqual([]);
});

// 【補足】ウェルカムで Medium を選んで送信したが、作成されたセッションの実際の設定（configOptions）が空
// ＝推論設定に対応していない場合、プロンプトを送らずに中止し、入力内容と選択を残す（再送できるように）。
// デーモン側が対応状態になってから再送すると、設定 → prompt の順で正常に送られる。
test('cancels the first prompt when live reasoning capability is missing @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    state: { configOptions: [], models: undefined },
    providers: {
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'qwen-oauth',
          current: true,
          models: [
            {
              modelId: 'qwen3.8-max',
              baseModelId: 'qwen3.8-max',
              name: 'qwen3.8-max',
              isCurrent: true,
              isRuntime: false,
              configOptions: qwen38ReasoningConfigOptions(),
            },
          ],
        },
      ],
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoEmptyMobileWelcomeHarness(page);

  const modelButton = page.locator('[data-web-shell-model-button]');
  await modelButton.click();
  await page.locator('[data-web-shell-effort="medium"]').click();
  await page.keyboard.press('Escape');
  const prompt = 'Keep this prompt for retry';
  await fillComposer(page, prompt);
  await page.locator('[data-web-shell-composer-submit]').click();

  await expect.poll(() => daemon.configOptionRequests().length).toBe(1);
  await expect(
    page.locator('[data-web-shell-composer-editor] .cm-content'),
  ).toContainText(prompt);
  await expect(modelButton).toContainText('qwen3.8-max · Medium');
  expect(daemon.promptRequests()).toHaveLength(0);

  scenario.state.configOptions = qwen38ReasoningConfigOptions('none');
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect.poll(() => daemon.configOptionRequests().length).toBe(2);
  expect(requestBodyRecord(daemon.configOptionRequests()[1]!)).toEqual({
    configId: 'reasoning_effort',
    value: 'medium',
    persist: true,
  });
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
});

// 【補足】古いデーモン（プロバイダー情報に configOptions が無い）では、ウェルカム画面で推論 UI を
// 勝手にでっち上げない（表示しない）こと。存在しない設定を送ると古いデーモンでエラーになるため。
test('does not invent welcome reasoning for an older daemon @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    providers: {
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'qwen-oauth',
          current: true,
          models: [
            {
              modelId: 'qwen3.8-max',
              baseModelId: 'qwen3.8-max',
              name: 'qwen3.8-max',
              isCurrent: true,
              isRuntime: false,
            },
          ],
        },
      ],
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoEmptyMobileWelcomeHarness(page);

  const modelButton = page.locator('[data-web-shell-model-button]');
  await expect(modelButton).toContainText('qwen3.8-max');
  await expect(modelButton).not.toContainText('Extra High');
  await modelButton.click();
  await expect(page.locator('[data-web-shell-model-reasoning]')).toHaveCount(0);
  expect(
    daemon.requests.filter(
      (request) => request.method === 'POST' && request.path === '/session',
    ),
  ).toHaveLength(0);
});

// 【補足】送信でセッションが作られた後は、実際のセッション情報（GET /session/<id>/context）を正とする。
// contextDelayMs で応答を 2 秒遅らせ、その間もウェルカム時のプレビュー表示（Extra High）に戻らないこと、
// 応答後も推論表示が出ないこと（セッションが推論非対応のため）を確認する。
test('does not fall back to welcome preview when live context lacks reasoning @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    contextDelayMs: 2_000,
    state: {
      configOptions: [],
      models: undefined,
    },
    providers: {
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'qwen-oauth',
          current: true,
          models: [
            {
              modelId: 'qwen3.8-max',
              baseModelId: 'qwen3.8-max',
              name: 'qwen3.8-max',
              isCurrent: true,
              isRuntime: false,
              configOptions: qwen38ReasoningConfigOptions(),
            },
          ],
        },
      ],
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoEmptyMobileWelcomeHarness(page);

  const modelButton = page.locator('[data-web-shell-model-button]');
  await expect(modelButton).toContainText('qwen3.8-max · Extra High');
  await fillComposer(page, 'Attach a session without reasoning capability');
  const contextResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      response.request().method() === 'GET' &&
      /^\/session\/[^/]+\/context\/?$/.test(url.pathname) &&
      response.ok()
    );
  });
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect
    .poll(
      () =>
        daemon.requests.filter(
          (request) => request.method === 'POST' && request.path === '/session',
        ).length,
    )
    .toBe(1);
  await expect
    .poll(
      () =>
        daemon.requests.some(
          (request) =>
            request.method === 'GET' &&
            /^\/session\/[^/]+\/context\/?$/.test(request.path),
        ),
      { timeout: 1_000 },
    )
    .toBe(true);
  await expect(modelButton).not.toContainText('Extra High', { timeout: 1_000 });
  await contextResponse;
  await expect(modelButton).toContainText('qwen3.8-max');
  await expect(modelButton).not.toContainText('Extra High');
  await expect(modelButton).not.toContainText('Thinking');
  await modelButton.click();
  await expect(page.locator('[data-web-shell-model-reasoning]')).toHaveCount(0);
});

// 【補足】オン/オフだけのモデル（toggleOnly）では強さボタンや「Effort」「Default」表示を出さず、
// トグルで value: 'none'（オフ）/ 'default'（オン）を送ることを確認する。
test('toggles reasoning without effort tiers for qwen3.7-plus @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.7-plus',
    state: {
      configOptions: toggleOnlyReasoningConfigOptions(),
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  const modelButton = page.locator('[data-web-shell-model-button]');
  await modelButton.click();
  const controls = page.locator('[data-web-shell-model-reasoning]');
  const thinking = controls.locator('[data-web-shell-thinking-toggle]');
  await expect(controls).toBeVisible();
  await expect(thinking).toBeChecked();
  await expect(controls.locator('[data-web-shell-effort]')).toHaveCount(0);
  await expect(controls.getByText('Effort', { exact: true })).toHaveCount(0);
  await expect(controls.getByText('Default', { exact: true })).toHaveCount(0);
  await expect(modelButton).toContainText('Thinking');

  await thinking.click();
  await expect.poll(() => daemon.configOptionRequests().length).toBe(1);
  expect(
    requestBodyRecord(firstRequest(daemon.configOptionRequests())),
  ).toEqual({
    configId: 'reasoning_effort',
    value: 'none',
    persist: true,
  });
  await expect(thinking).not.toBeChecked();
  await expect(modelButton).toContainText('Thinking Off');

  await thinking.click();
  await expect.poll(() => daemon.configOptionRequests().length).toBe(2);
  expect(requestBodyRecord(daemon.configOptionRequests()[1]!)).toEqual({
    configId: 'reasoning_effort',
    value: 'default',
    persist: true,
  });
  await expect(thinking).toBeChecked();
  await expect(modelButton).toContainText('Thinking');
});

// 【補足】オン/オフだけのモデルをウェルカム画面で操作しても空のセッションを作らず（POST /session なし）、
// 送信時にセッションを作ってから現在の値（default）を送ることを確認する。
test('configures toggle-only reasoning on Welcome without creating an empty session @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.7-plus',
    state: {
      configOptions: toggleOnlyReasoningConfigOptions(),
      models: undefined,
    },
    providers: {
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'qwen-oauth',
          current: true,
          models: [
            {
              modelId: 'qwen3.7-plus',
              baseModelId: 'qwen3.7-plus',
              name: 'qwen3.7-plus',
              isCurrent: true,
              isRuntime: false,
              configOptions: toggleOnlyReasoningConfigOptions(),
            },
          ],
        },
      ],
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoEmptyMobileWelcomeHarness(page);

  const modelButton = page.locator('[data-web-shell-model-button]');
  await modelButton.click();
  const controls = page.locator('[data-web-shell-model-reasoning]');
  const thinking = controls.locator('[data-web-shell-thinking-toggle]');
  await expect(controls).toBeVisible();
  await expect(controls.locator('[data-web-shell-effort]')).toHaveCount(0);
  await expect(controls.getByText('Effort', { exact: true })).toHaveCount(0);
  await expect(controls.getByText('Default', { exact: true })).toHaveCount(0);

  await thinking.click();
  await expect(thinking).not.toBeChecked();
  await thinking.click();
  await expect(thinking).toBeChecked();
  expect(daemon.configOptionRequests()).toHaveLength(0);
  expect(
    daemon.requests.filter(
      (request) => request.method === 'POST' && request.path === '/session',
    ),
  ).toHaveLength(0);

  await page.keyboard.press('Escape');
  await fillComposer(page, 'Create the toggle-only session');
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect.poll(() => daemon.configOptionRequests().length).toBe(1);
  expect(
    requestBodyRecord(firstRequest(daemon.configOptionRequests())),
  ).toEqual({
    configId: 'reasoning_effort',
    value: 'default',
    persist: true,
  });
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
});

// 【補足】`/extensions` の管理画面から拡張機能（Extension）のアーカイブ（.zip / .tar.gz）をアップロードするテスト。
// アップロード API（install-archive）と操作状態 API（operations/op-upload）はこのテスト内の page.route() で横取りする。
// 検証の流れ:
// 1. キャンセルするとファイル選択がリセットされる（古い選択が残らない）。
// 2. クライアント側の事前検証: 拡張子が違う（.gz）、ファイル名が 255 バイト超（漢字 84 文字 × 3 バイト + .zip）、
//    バックスラッシュや制御文字を含む、空ファイル、10MB 超、はいずれもエラー表示で Install 無効。
//    ちょうど 255 バイトの名前・ちょうど 10MB は許可（境界値の確認）。
// 3. サーバーが 400 で拒否した場合はエラーを表示し、ダイアログと選択を残して再試行できる。
// 4. 成功時は ?filename=...&consent=true 付きで、本文はファイルの生バイト（application/octet-stream）、
//    x-qwen-client-id ヘッダー付きで送られる。成功後はダイアログを閉じて完了メッセージを出し、
//    次に開いたときは初期状態（Source タブ・選択なし）に戻る。
test('uploads an Extension archive from the manager @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  let uploadUrl = '';
  let uploadHeaders: Record<string, string> = {};
  let uploadBody: Buffer | null = null;
  let rejectUpload = false;
  await page.route(
    '**/workspace/extensions/install-archive?*',
    async (route) => {
      uploadUrl = route.request().url();
      uploadHeaders = route.request().headers();
      uploadBody = route.request().postDataBuffer();
      await route.fulfill({
        contentType: 'application/json',
        status: rejectUpload ? 400 : 202,
        body: JSON.stringify(
          rejectUpload
            ? { error: 'Archive rejected for test' }
            : { accepted: true, operationId: 'op-upload' },
        ),
      });
    },
  );
  await page.route(
    '**/workspace/extensions/operations/op-upload',
    async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          v: 1,
          operationId: 'op-upload',
          operation: 'install',
          status: 'succeeded',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          result: {
            status: 'installed',
            source: 'upload:demo.zip',
            name: 'demo',
            version: '1.0.0',
          },
        }),
      });
    },
  );

  await gotoSession(page, scenario, daemon);
  await submitLocalCommand(page, '/extensions');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByRole('tab', { name: 'Archive' }).click();
  const archiveInput = page.getByLabel('Select a .zip or .tar.gz archive.');
  await archiveInput.setInputFiles({
    name: 'stale.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from('stale-archive'),
  });
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByRole('tab', { name: 'Archive' }).click();
  await expect(page.getByText('Selected archive: stale.zip')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Install' })).toBeDisabled();

  await archiveInput.setInputFiles({
    name: 'backup.gz',
    mimeType: 'application/gzip',
    buffer: Buffer.from('archive-content'),
  });
  await expect(
    page.getByText(
      'Select a .zip or .tar.gz Extension archive with a valid filename up to 255 bytes.',
    ),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Install' })).toBeDisabled();

  await archiveInput.setInputFiles({
    name: `${'扩'.repeat(84)}.zip`,
    mimeType: 'application/zip',
    buffer: Buffer.from('archive-content'),
  });
  await expect(
    page.getByText(
      'Select a .zip or .tar.gz Extension archive with a valid filename up to 255 bytes.',
    ),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Install' })).toBeDisabled();

  for (const name of ['bad\\name.zip', 'bad\u007fname.zip']) {
    await archiveInput.setInputFiles({
      name,
      mimeType: 'application/zip',
      buffer: Buffer.from('archive-content'),
    });
    await expect(
      page.getByText(
        'Select a .zip or .tar.gz Extension archive with a valid filename up to 255 bytes.',
      ),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Install' })).toBeDisabled();
  }

  await archiveInput.setInputFiles({
    name: 'empty.zip',
    mimeType: 'application/zip',
    buffer: Buffer.alloc(0),
  });
  await expect(
    page.getByText('The selected Extension archive is empty.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Install' })).toBeDisabled();

  await archiveInput.setInputFiles({
    name: `${'a'.repeat(251)}.zip`,
    mimeType: 'application/zip',
    buffer: Buffer.from('archive-content'),
  });
  await expect(page.getByRole('button', { name: 'Install' })).toBeEnabled();

  await archiveInput.setInputFiles({
    name: 'exact.zip',
    mimeType: 'application/zip',
    buffer: Buffer.alloc(10 * 1024 * 1024),
  });
  await expect(page.getByRole('button', { name: 'Install' })).toBeEnabled();

  await archiveInput.setInputFiles({
    name: 'large.zip',
    mimeType: 'application/zip',
    buffer: Buffer.alloc(10 * 1024 * 1024 + 1),
  });
  await expect(
    page.getByText('Extension archives must be 10 MB or smaller.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Install' })).toBeDisabled();

  await archiveInput.setInputFiles({
    name: 'demo.tar.gz',
    mimeType: 'application/gzip',
    buffer: Buffer.from('archive-content'),
  });
  await expect(page.getByText('Selected archive: demo.tar.gz')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Install' })).toBeEnabled();

  await archiveInput.setInputFiles({
    name: 'demo.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from('archive-content'),
  });
  await expect(page.getByText('Selected archive: demo.zip')).toBeVisible();
  rejectUpload = true;
  await page.getByRole('button', { name: 'Install' }).click();
  await expect(page.getByText('Archive rejected for test')).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Add Extension' }),
  ).toBeVisible();
  await expect(page.getByText('Selected archive: demo.zip')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Install' })).toBeEnabled();

  uploadUrl = '';
  uploadHeaders = {};
  uploadBody = null;
  rejectUpload = false;
  await page.getByRole('button', { name: 'Install' }).click();

  await expect
    .poll(() => uploadUrl)
    .toContain(
      '/workspace/extensions/install-archive?filename=demo.zip&consent=true',
    );
  expect(uploadHeaders['content-type']).toBe('application/octet-stream');
  expect(uploadHeaders['x-qwen-client-id']).toBe(scenario.clientId);
  expect(uploadBody?.toString()).toBe('archive-content');
  await expect(
    page.getByRole('heading', { name: 'Add Extension' }),
  ).toHaveCount(0);
  await expect(page.getByText('Extension "demo" installed.')).toBeVisible();
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Source' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.getByRole('tab', { name: 'Archive' }).click();
  await expect(page.getByText('Selected archive: demo.zip')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Install' })).toBeDisabled();
});

// 【補足】長いテキスト（1000 文字超）を貼り付けても「Pasted Content」のような折りたたみ表示にせず、
// 普通に編集できるテキストとして入力欄に入り、編集後の内容がそのまま送信されることを確認する。
test('pastes long plain text as editable composer content @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  const pasted = `${'original '.repeat(151)}end`;
  const edited = `${pasted} edited`;

  await gotoSession(page, scenario, daemon);
  await pasteComposerText(page, pasted);

  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await expect(editor).toHaveText(pasted);
  await expect(editor).not.toContainText('Pasted Content');

  await page.keyboard.type(' edited');
  await expect(editor).toHaveText(edited);
  await page.locator('[data-web-shell-composer-submit]').click();

  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expectPromptBodyToContainText(
    requestBodyRecord(firstRequest(daemon.promptRequests())),
    edited,
  );
});

// 【補足】セッション履歴の読み込み（/session/<id>/load）中でも入力欄に下書きでき、ただし送信はできない
// （送信ボタン無効・Enter でも送られない）ことを確認する。読み込みが終わると下書きが残ったまま送信できる。
// Promise.withResolvers() で「resolve を外から呼べる Promise」を作り、読み込み応答を任意のタイミングまで止めている。
// route.fallback() は横取りをやめて次のハンドラ（モックデーモン）に処理を渡す。
test('allows drafting while session history loads and sends after replay @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  const loadPath = `/session/${encodeURIComponent(scenario.sessionId)}/load`;
  const loadGate = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === loadPath,
    async (route) => {
      await loadGate.promise;
      await route.fallback();
    },
  );
  const loadStarted = page.waitForRequest(
    (request) => new URL(request.url()).pathname === loadPath,
  );
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await loadStarted;

  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  const send = page.locator('[data-web-shell-composer-submit]');
  const draft = 'Draft written while history is loading';
  await expect(editor).toBeEditable();
  await fillComposer(page, draft);
  await expect(send).toBeDisabled();
  await page.keyboard.press('Enter');
  await expect(editor).toHaveText(draft);
  expect(daemon.promptRequests()).toHaveLength(0);

  loadGate.resolve();
  await completeReplay(page, daemon, scenario.sessionId);
  await expect(editor).toHaveText(draft);
  await expect(send).toBeEnabled();
  await send.click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  const request = firstRequest(daemon.promptRequests());
  expect(request.path).toBe(`/session/${scenario.sessionId}/prompt`);
  expectPromptBodyToContainText(requestBodyRecord(request), draft);
});

// 【補足】リロードで最初の SSE 接続が切断（キャンセル）されても、後から張られた新しい接続が
// モックデーモン側で誤って破棄されず、ストリーミング応答が届くことを確認する（モックの接続管理の回帰テスト）。
test('keeps later SSE connections alive when an earlier one is cancelled @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  await page.reload();
  await daemon.sse.waitForConnection(scenario.sessionId);
  await completeReplay(page, daemon, scenario.sessionId);
  await fillComposer(page, 'Second connection should still stream');
  await page.locator('[data-web-shell-composer-submit]').click();

  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await daemon.sse.split(
    assistantTextEvent('Reconnect-safe SSE payload', { id: 20 }),
  );
  await daemon.sendEvent(turnCompleteEvent('prompt-reconnect', { id: 21 }));

  await expect(page.locator('[data-web-shell-message-list]')).toContainText(
    'Reconnect-safe SSE payload',
  );
});

// 【補足】モックの SSE トランスポート（./utils/sseTransport.ts）自体のテスト。ストリームを正常終了（close）または
// エラー（error）させると接続記録が消えることを確認する。記録が残ると、後続の waitForConnection が
// 古い接続を拾って誤動作するため。アプリを使わず data: URL の空ページから直接 SSE を開いている。
test('clears fake SSE connection records when streams close or error @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  const baseURL = String(testInfo.project.use.baseURL);

  await page.goto('data:text/html,<html></html>');
  await openRawSseConnection(page, baseURL, scenario.sessionId);
  const firstConnection = await daemon.sse.waitForConnection(
    scenario.sessionId,
  );
  expect(firstConnection.sessionId).toBe(scenario.sessionId);

  await daemon.sse.close();
  await expect
    .poll(async () => (await daemon.sse.connections()).length)
    .toBe(0);

  await openRawSseConnection(page, baseURL, scenario.sessionId);
  const secondConnection = await daemon.sse.waitForConnection(
    scenario.sessionId,
  );
  expect(secondConnection.sessionId).toBe(scenario.sessionId);

  await daemon.sse.error('test SSE error');
  await expect
    .poll(async () => (await daemon.sse.connections()).length)
    .toBe(0);
});

// 【補足】ツール実行の許可要求（permission_request）パネルで「allow_once」を選ぶと、
// POST /session/<id>/permission/<requestId> に選択結果が送られることを確認する。
// 選択肢が少ない場合は「Approval options」メニューボタンを出さない。
test('submits permission decisions through the fake daemon @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    events: [permissionRequestEvent('perm-1', { id: 1 })],
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);

  const panel = page.locator('[data-web-shell-permission-panel]');
  await expect(panel).toBeVisible();
  await expect(
    panel.getByRole('button', { name: 'Approval options' }),
  ).toHaveCount(0);
  await panel
    .locator('[data-web-shell-permission-option][data-option-id="allow_once"]')
    .click();

  await expect.poll(() => daemon.permissionRequests().length).toBe(1);
  const permissionRequest = firstRequest(daemon.permissionRequests());
  expect(permissionRequest.method).toBe('POST');
  expect(permissionRequest.path).toBe(
    `/session/${scenario.sessionId}/permission/perm-1`,
  );
  expect(requestBodyRecord(permissionRequest)).toEqual({
    outcome: { outcome: 'selected', optionId: 'allow_once' },
  });
});

// 【補足】許可パネルの「範囲付き許可（このユーザーで常に許可 / このプロジェクトで常に許可）」をメニューから選ぶテスト。
// デスクトップ幅（1280px）とモバイル幅（375px）の 2 本を生成する。
// - パネルのレイアウト: アイコン・説明・コマンドの左端が揃い、Reject / Allow / メニューボタンが横並びになる。
// - preflight.css（CSS リセット）をあとから読み込んでも、ボタンの枠線・背景・余白が崩れないこと
//   （他ページに埋め込まれた際の CSS カスケードを再現）。
// - メニューは画面内に収まり、Escape で閉じてフォーカスがボタンに戻り、閉じただけでは送信されない。
// - デスクトップはキーボード（End → Enter）、モバイルはクリックで「プロジェクトで常に許可」を選び、
//   optionId: proceed_always_project が送られることを確認する。
for (const width of [1280, 375]) {
  test(`submits permission scopes from the approval menu at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await page.addInitScript(() => {
      localStorage.setItem('qwen-code-web-shell-theme', 'light');
    });
    const scenario = createWebShellDaemonScenario({
      events: [
        {
          id: 1,
          v: 1,
          type: 'permission_request',
          data: {
            requestId: 'perm-scopes',
            toolCall: {
              title: 'Shell',
              kind: 'execute',
              rawInput: {
                command: 'printf web-shell-e2e',
                description: 'Print a test message',
              },
            },
            options: [
              {
                optionId: 'proceed_always_project',
                label: 'Project',
                kind: 'allow_always',
              },
              {
                optionId: 'proceed_always_user',
                label: 'User',
                kind: 'allow_always',
              },
              { optionId: 'allow_once', label: 'Allow', kind: 'allow_once' },
              { optionId: 'cancel', label: 'Reject', kind: 'reject_once' },
            ],
          },
        },
      ],
    });
    const daemon = await installScenario(page, scenario, testInfo);
    await gotoSession(page, scenario, daemon);

    const panel = page.locator('[data-web-shell-permission-panel]');
    await expect(panel.getByText('Shell', { exact: true })).toHaveCSS(
      'font-size',
      '13px',
    );
    const icon = panel.getByText('?', { exact: true });
    const description = panel.getByText('Print a test message', {
      exact: true,
    });
    const commandBlock = panel.locator('div:has(> pre)').filter({
      hasText: 'printf web-shell-e2e',
    });
    const iconLeft = (await icon.boundingBox())!.x;
    expect((await description.boundingBox())!.x).toBeCloseTo(iconLeft, 0);
    expect((await commandBlock.boundingBox())!.x).toBeCloseTo(iconLeft, 0);
    const reject = panel.getByRole('button', { name: 'Reject', exact: true });
    const allow = panel.getByRole('button', {
      name: 'Yes, allow once',
      exact: true,
    });
    const trigger = panel.getByRole('button', { name: 'Approval options' });
    await expect(panel.locator('[data-option-id]')).toHaveCount(2);
    // Reproduce the embedded cascade with preflight after the component CSS.
    // コンポーネントの CSS より後に preflight を読み込み、埋め込み時の CSS カスケードを再現する。
    await page.addStyleTag({
      path: fileURLToPath(new URL('../styles/preflight.css', import.meta.url)),
    });
    await expect(reject).toHaveCSS('border-top-width', '1px');
    await expect(reject).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(reject).toHaveCSS('padding', '6px 12px');
    for (const button of [allow, trigger]) {
      await expect(button).toHaveCSS('background-color', 'rgb(21, 21, 23)');
      await expect(button).toHaveCSS('color', 'rgb(250, 250, 250)');
    }
    await expect(allow).toHaveCSS('padding', '6px 12px');
    await expect(trigger).toHaveCSS('padding', '6px 8px');
    const rejectBox = (await reject.boundingBox())!;
    const allowBox = (await allow.boundingBox())!;
    const triggerBox = (await trigger.boundingBox())!;
    const panelBox = (await panel.boundingBox())!;
    expect(rejectBox.x + rejectBox.width).toBeLessThan(allowBox.x);
    expect(allowBox.x + allowBox.width).toBeCloseTo(triggerBox.x, 0);
    expect(
      panelBox.x + panelBox.width - triggerBox.x - triggerBox.width,
    ).toBeLessThan(24);

    await trigger.press('ArrowDown');
    const menu = page.getByRole('menu', { name: 'Approval options' });
    await expect(menu.getByRole('menuitem')).toHaveText([
      'Yes, allow once',
      'Always allow for this user',
      'Always allow in this project',
    ]);
    await expect(menu).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
    expect(daemon.permissionRequests()).toHaveLength(0);

    if (width === 1280) {
      await trigger.press('ArrowDown');
      await page.keyboard.press('End');
      await expect(
        menu.getByRole('menuitem', { name: 'Always allow in this project' }),
      ).toBeFocused();
      await page.keyboard.press('Enter');
    } else {
      await trigger.click();
      await menu
        .getByRole('menuitem', { name: 'Always allow in this project' })
        .click();
    }
    await expect
      .poll(() => daemon.permissionRequests().map(requestBodyRecord))
      .toEqual([
        {
          outcome: { outcome: 'selected', optionId: 'proceed_always_project' },
        },
      ]);
  });
}

// 【補足】静的フィクスチャ（e2e/fixtures/inline-approval.html）を使ったテスト。メニューを開いた状態で
// 許可要求が別のものに差し替わると、メニューを閉じて選択状態をリセットし、フォーカスを Reject に戻すこと。
// 古い要求向けのメニュー操作が新しい要求に誤って適用されるのを防ぐため。
// 最後に、メニュー非表示時の Escape は新しい要求（second）の拒否として扱われることを確認する。
test('resets inline permission scopes when the request changes @smoke', async ({
  page,
}) => {
  await page.goto('/e2e/fixtures/inline-approval.html');
  const trigger = page.getByRole('button', { name: 'Approval options' });
  const menu = page.locator('#portal').getByRole('menu');
  const reject = page.getByRole('button', { name: 'Reject' });
  const decision = page.getByRole('status', { name: 'Decision' });

  await expect(reject).toBeFocused();
  await trigger.press('Enter');
  await expect(menu).toBeVisible();
  await page
    .getByRole('button', { name: 'Replace request' })
    .evaluate((button: HTMLButtonElement) => button.click());
  await expect(menu).toBeHidden();
  await expect(reject).toBeFocused();
  await expect(decision).toBeEmpty();

  await trigger.press('Enter');
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(decision).toBeEmpty();
  await page.keyboard.press('Escape');
  await expect(decision).toHaveText('second/reject');
});

// 【補足】シェルコマンドの許可パネルで、「Explain」（コマンドの説明を AI に生成させる。session_generation 機能が必要）
// ボタンと選択肢グループが、広い画面では縦方向の中心が揃い（差 2px 以内）、
// 狭い画面（600px）では選択肢が Explain の下に折り返されることを確認する。
test('aligns shell explanation and permission actions @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      permissionRequestEvent('perm-layout', {
        id: 1,
        toolCall: {
          title: 'Shell',
          kind: 'execute',
          _meta: { toolName: 'run_shell_command' },
          rawInput: {
            command: 'printf web-shell-e2e',
            description: 'Print a test message',
          },
        },
      }),
    ],
  });
  scenario.capabilities.features.push('session_generation');
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  const panel = page.locator('[data-web-shell-permission-panel]');
  const explain = panel.getByRole('button', { name: 'Explain', exact: true });
  const options = panel.getByRole('radiogroup');
  await expect(explain).toBeVisible();
  await expect(options).toBeVisible();

  await expect
    .poll(async () => {
      const explainBox = (await explain.boundingBox())!;
      const optionsBox = (await options.boundingBox())!;
      return Math.abs(
        explainBox.y +
          explainBox.height / 2 -
          (optionsBox.y + optionsBox.height / 2),
      );
    })
    .toBeLessThanOrEqual(2);

  await page.setViewportSize({ width: 600, height: 900 });
  await expect
    .poll(async () => {
      const explainBox = (await explain.boundingBox())!;
      const optionsBox = (await options.boundingBox())!;
      return optionsBox.y - (explainBox.y + explainBox.height);
    })
    .toBeGreaterThan(0);
});

// 【補足】入力欄から呼び出すローカルコマンドのダイアログ群をまとめて確認する:
// 1. `/` でスラッシュメニューが開く。IME 変換中（isComposing: true）の Escape はアプリ側で横取り
//    （preventDefault）せず、メニューも閉じない。日本語入力の変換取り消しを妨げないため。
// 2. `/resume` で過去セッション選択ダイアログ → 選ぶとそのセッションへ切り替わる。
// 3. `/model` でモデルを選ぶと POST /session/<id>/model が送られ、リロード後も選択状態が反映される。
// 4. `/theme` でテーマ（light）を選ぶとダイアログが閉じる。
test('opens slash menu, resume dialog, model dialog, and theme dialog @smoke', async ({
  page,
}, testInfo) => {
  const resumedSessionId = 'previous-session';
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  await fillComposer(page, '/');
  await expect(page.locator('[data-web-shell-slash-menu]')).toBeVisible();
  const composingEscapePrevented = await page.evaluate(() => {
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    (document.activeElement ?? document.body).dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(composingEscapePrevented).toBe(false);
  await expect(page.locator('[data-web-shell-slash-menu]')).toBeVisible();

  await submitLocalCommand(page, '/resume');
  await expect(page.locator('[data-web-shell-resume-dialog]')).toBeVisible();
  await page
    .locator(
      `[data-web-shell-resume-session][data-session-id="${resumedSessionId}"]`,
    )
    .click();
  await expect(page.locator('[data-web-shell-resume-dialog]')).toHaveCount(0);
  await completeReplay(page, daemon, resumedSessionId);

  await submitLocalCommand(page, '/model');
  await expect(page.locator('[data-web-shell-model-dialog]')).toBeVisible();
  await page
    .locator('[data-web-shell-model-option][data-model-id="qwen-test-alt"]')
    .click();
  await expect(page.locator('[data-web-shell-model-dialog]')).toHaveCount(0);
  await expect.poll(() => daemon.modelRequests().length).toBe(1);
  const modelRequest = firstRequest(daemon.modelRequests());
  expect(modelRequest.method).toBe('POST');
  expect(modelRequest.path).toBe(`/session/${resumedSessionId}/model`);
  expect(requestBodyRecord(modelRequest)).toEqual({
    modelId: 'qwen-test-alt',
  });

  await page.reload();
  await completeReplay(page, daemon);
  await submitLocalCommand(page, '/model');
  await expect(page.locator('[data-web-shell-model-dialog]')).toBeVisible();
  await expect(
    page.locator(
      '[data-web-shell-model-option][data-model-id="qwen-test-alt"]',
    ),
  ).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: 'close' }).click();
  await expect(page.locator('[data-web-shell-model-dialog]')).toHaveCount(0);

  await submitLocalCommand(page, '/theme');
  await expect(page.locator('[data-web-shell-theme-dialog]')).toBeVisible();
  await page
    .locator('[data-web-shell-theme-option][data-theme-id="light"]')
    .click();
  await expect(page.locator('[data-web-shell-theme-dialog]')).toHaveCount(0);
});

// 【補足】スケジュールタスク（定期実行タスク）の作成フォームで、プロンプト欄に拡張機能などへの参照タグを挿入するテスト。
// - 参照ボタン（Extensions / Skills / MCP）はプロンプト欄と同じ背景色だが文字色・枠線色は控えめで、
//   ホバーすると本文と同じ色になる。
// - 拡張機能 20 件の参照ピッカーはスクロール可能で、マウスホイールでスクロールできる。
// - 選んだ項目は `@ext:extension-20` としてシリアライズされるタグになる。
// - 欄内の空白部分へのホバー/クリックでタグの削除ボタンが反応しない（誤削除の防止）。削除ボタンを押すと消える。
test('selects and scrolls scheduled-task prompt references @smoke', async ({
  page,
}, testInfo) => {
  const extensions = Array.from({ length: 20 }, (_, index) => ({
    id: `extension-${index + 1}`,
    name: `extension-${index + 1}`,
    displayName: `Extension ${index + 1}`,
    description: '',
    version: '1.0.0',
    isActive: true,
    path: `/extensions/${index + 1}`,
    capabilities: {},
  }));
  const scenario = createWebShellDaemonScenario({
    extensions: { extensions },
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await page.route('**/scheduled-tasks', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ tasks: [] }),
    });
  });

  await gotoSession(page, scenario, daemon);
  await page.getByRole('button', { name: 'Scheduled Tasks' }).click();
  await page.getByRole('button', { name: 'New scheduled task' }).click();

  const prompt = page.getByRole('textbox', { name: 'Prompt' });
  await expect
    .poll(() => prompt.evaluate((element) => getComputedStyle(element).cursor))
    .toBe('text');

  const extensionsButton = page.getByRole('button', { name: 'Extensions' });
  const promptStyles = await prompt.evaluate((element) => {
    const style = getComputedStyle(element);
    return { backgroundColor: style.backgroundColor, color: style.color };
  });
  const referenceButtonStyles = await page
    .getByRole('button', { name: /^(Extensions|Skills|MCP)$/ })
    .evaluateAll((elements) =>
      elements.map((element) => {
        const style = getComputedStyle(element);
        return {
          backgroundColor: style.backgroundColor,
          borderColor: style.borderColor,
          color: style.color,
        };
      }),
    );
  expect(referenceButtonStyles).toHaveLength(3);
  for (const style of referenceButtonStyles) {
    expect(style.backgroundColor).toBe(promptStyles.backgroundColor);
    expect(style.borderColor).not.toBe(promptStyles.color);
    expect(style.color).not.toBe(promptStyles.color);
  }

  await extensionsButton.hover();
  await expect
    .poll(() =>
      extensionsButton.evaluate((element) => {
        const style = getComputedStyle(element);
        return { borderColor: style.borderColor, color: style.color };
      }),
    )
    .toEqual({
      borderColor: promptStyles.color,
      color: promptStyles.color,
    });
  await extensionsButton.click();

  const picker = page.getByRole('listbox', { name: 'Reference picker' });
  await expect(picker).toBeVisible();
  await expect
    .poll(() =>
      picker.evaluate(
        (element) => element.scrollHeight > element.clientHeight + 1,
      ),
    )
    .toBe(true);

  await picker.hover();
  await page.mouse.wheel(0, 400);
  await expect
    .poll(() => picker.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);

  await page.getByRole('option', { name: /extension-20 Extension 20/ }).click();
  const tag = prompt.locator(
    '[data-prompt-tag-serialized="@ext:extension-20"]',
  );
  await expect(tag).toBeVisible();
  const promptBox = await prompt.boundingBox();
  if (!promptBox) throw new Error('Prompt editor has no bounding box');
  const blankPosition = {
    x: promptBox.width - 40,
    y: promptBox.height / 2,
  };
  const remove = tag.locator('[data-prompt-tag-remove]');

  await prompt.hover({ position: blankPosition });
  await expect(
    remove.evaluate((element) => element.matches(':hover')),
  ).resolves.toBe(false);
  await prompt.click({ position: blankPosition });
  await expect(tag).toBeVisible();

  await remove.click();
  await expect(tag).toHaveCount(0);
});

// 【補足】音声入力（voice dictation）ボタンは、デーモンが voice_transcribe 機能を持っていても、
// ワークスペースの音声設定が無効なら表示しない。設定を有効にしてリロードすると表示されることを確認する。
test('gates voice dictation on the workspace voice setting @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    voice: {
      enabled: false,
    },
  });
  scenario.capabilities.features = [
    ...scenario.capabilities.features,
    'voice_transcribe',
  ];
  const daemon = await installScenario(page, scenario, testInfo);
  const voiceButton = page.getByRole('button', {
    name: 'Start voice dictation',
  });

  await gotoSession(page, scenario, daemon);
  await expect(voiceButton).toHaveCount(0);

  scenario.voice.enabled = true;
  await page.reload();
  await completeReplay(page, daemon);
  await expect(voiceButton).toBeVisible();
});

// 【補足】複数ワークスペースがある場合、音声設定は「現在のセッションが属するワークスペース（secondary）」の
// ワークスペース修飾 API（GET /workspaces/secondary/voice）から読み、プライマリ用の旧 API
// （/workspace/voice）は呼ばないことを確認する。別ワークスペースの設定を誤って使わないため。
test('loads Voice status from the active secondary workspace @smoke', async ({
  page,
}, testInfo) => {
  const secondaryCwd = '/work/secondary';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: secondaryCwd,
    capabilities: {
      workspaceCwd: '/work/primary',
      features: [
        'session_events',
        'workspace_qualified_voice',
        'workspace_qualified_rest_core',
        'workspace_settings',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: secondaryCwd,
          primary: false,
          trusted: true,
        },
      ],
    },
    voice: { enabled: true, workspaceCwd: secondaryCwd },
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  await expect(
    page.getByRole('button', { name: 'Start voice dictation' }),
  ).toBeVisible();
  await expect
    .poll(
      () =>
        daemon.requests.filter(
          (request) =>
            request.method === 'GET' &&
            request.path === '/workspaces/secondary/voice',
        ).length,
    )
    .toBeGreaterThan(0);
  expect(
    daemon.requests.some(
      (request) =>
        request.method === 'GET' && request.path === '/workspace/voice',
    ),
  ).toBe(false);
});

// 【補足】空の新規チャット（ウェルカム画面）でのモバイル用レイアウトのテスト（ハーネス
// e2e/composer-layout-harness.html を使用。判定は ./utils/emptyMobileComposer.ts のヘルパー）。
// 幅 760px（ブレークポイント以下）では入力欄がチャットペインの下端に固定（absolute）され、
// 761px ではウェルカムフッターが通常配置（relative）になり、760px に戻すと再び固定されることを確認する。
test('anchors the empty mobile composer to the chat pane across the breakpoint @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 760, height: 900 });
  const scenario = createWebShellDaemonScenario();
  await installScenario(page, scenario, testInfo);

  await gotoEmptyMobileWelcomeHarness(page);
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await expectEmptyMobileWelcomeChromeVisible(page);

  const narrowLayout = await emptyMobileComposerLayout(page);
  expectEmptyMobileComposerAnchored(narrowLayout);

  await editor.click();
  await page.keyboard.type('Composer remains interactive');
  await expect(editor).toContainText('Composer remains interactive');

  await page.setViewportSize({ width: 761, height: 900 });
  await expect
    .poll(() => emptyMobileComposerLayout(page))
    .toMatchObject({
      chatViewPosition: 'static',
      footerPosition: 'relative',
    });
  const wideLayout = await emptyMobileComposerLayout(page);
  if (
    wideLayout.welcomeFooterTop === null ||
    wideLayout.welcomeFooterBottom === null
  ) {
    throw new Error('Expected a visible welcome footer above the breakpoint.');
  }
  expect(wideLayout.welcomeFooterBottom).toBeGreaterThan(
    wideLayout.welcomeFooterTop,
  );

  await page.setViewportSize({ width: 760, height: 900 });
  await expect
    .poll(() => emptyMobileComposerLayout(page))
    .toMatchObject({
      chatViewPosition: 'static',
      footerPosition: 'absolute',
    });
  const narrowLayoutAfterResize = await emptyMobileComposerLayout(page);
  expectEmptyMobileComposerAnchored(narrowLayoutAfterResize);
});

// 【補足】ウェルカムフッターが無いバリエーションでも、入力欄がチャットペイン下端に固定されること。
test('anchors the empty mobile composer without a welcome footer @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 760, height: 900 });
  const scenario = createWebShellDaemonScenario();
  await installScenario(page, scenario, testInfo);

  await gotoEmptyMobileWelcomeHarness(page, { welcomeFooter: false });
  await expectEmptyMobileWelcomeChromeVisible(page, {
    requireWelcomeFooter: false,
  });

  const layout = await emptyMobileComposerLayout(page, {
    requireWelcomeFooter: false,
  });
  expectEmptyMobileComposerAnchored(layout, {
    requireWelcomeFooter: false,
  });
});

// 【補足】ホスト独自フッター（customFooter）付きのバリエーションで、下部のステータス項目が
// チャットペインの範囲内に見えていることを確認する。
test('keeps the bottom status panel visible in the custom footer mobile welcome variant @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 760, height: 900 });
  const scenario = createWebShellDaemonScenario();
  await installScenario(page, scenario, testInfo);

  await gotoEmptyMobileWelcomeHarness(page, { customFooter: true });
  const composer = page.locator(emptyMobileComposerSelectors.composerSurface);
  const customFooter = page.locator('[data-e2e-custom-footer]');
  const statusItem = page.getByText('Bottom status item');
  const chatPane = page.getByTestId('chat-pane-container');

  await expect(composer).toBeVisible();
  await expect(customFooter).toBeVisible();
  await expect(statusItem).toHaveCount(1);

  const statusPanelBox = await statusItem.boundingBox();
  const chatPaneBox = await chatPane.boundingBox();
  if (!statusPanelBox || !chatPaneBox) {
    throw new Error('Expected the status panel and chat pane to be measured.');
  }
  expect(statusPanelBox.height).toBeGreaterThan(0);
  expect(statusPanelBox.y).toBeGreaterThanOrEqual(chatPaneBox.y);
  expect(statusPanelBox.y + statusPanelBox.height).toBeLessThanOrEqual(
    chatPaneBox.y + chatPaneBox.height,
  );

  // This variant renders the composer footer `display: contents`, so the
  // anchored-layout helper has no footer box to measure and must reject
  // instead of reporting a misleading zero rect.
  // このバリエーションは入力欄のフッターを `display: contents` で描くため、固定レイアウト判定ヘルパーには
  // 測るべきフッターの箱が無い。誤解を招くゼロサイズの矩形を返すのではなく、例外で拒否しなければならない。
  await expect(emptyMobileComposerLayout(page)).rejects.toThrow(
    /custom footer welcome variant/,
  );
});

// 【補足】独自フッターあり・ウェルカムフッターなしの組み合わせでも、入力欄が正しく固定されること。
test('anchors the empty mobile composer with a custom footer but no welcome footer @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 760, height: 900 });
  const scenario = createWebShellDaemonScenario();
  await installScenario(page, scenario, testInfo);

  await gotoEmptyMobileWelcomeHarness(page, {
    customFooter: true,
    welcomeFooter: false,
  });
  await expect(page.locator('[data-e2e-custom-footer]')).toBeVisible();
  await expectEmptyMobileWelcomeChromeVisible(page, {
    requireWelcomeFooter: false,
  });

  const layout = await emptyMobileComposerLayout(page, {
    requireWelcomeFooter: false,
  });
  expectEmptyMobileComposerAnchored(layout, {
    requireWelcomeFooter: false,
  });
});

// 【補足】高さ 300px の低いウィンドウでも、Ctrl+R の入力履歴検索パネルが画面内で操作できる（中心点が
// 他の要素に覆われていない）ことを確認する。履歴は localStorage の 'qwen-web-shell-history' に事前投入する。
// Escape で閉じると、検索前の下書き（working draft）が残り、エディタにフォーカスが戻り、何も送信されない。
test('keeps desktop history search reachable in a short window @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 300 });
  await page.addInitScript(() =>
    localStorage.setItem(
      'qwen-web-shell-history',
      JSON.stringify(
        Array.from({ length: 8 }, (_, index) => `saved input ${index + 1}`),
      ),
    ),
  );
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  await replaceComposerText(page, 'working draft');
  await page.keyboard.press('Control+r');
  const search = page.locator('[data-web-shell-composer-history-search]');
  await expect(search).toBeFocused();
  await expect(
    page.getByRole('button', { name: /saved input 1/ }),
  ).toBeVisible();
  await expect
    .poll(() =>
      search.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        return [rect.top + 1, rect.top + rect.height / 2].every((y) =>
          element.contains(document.elementFromPoint(x, y)),
        );
      }),
    )
    .toBe(true);
  const panel = search.locator('..').locator('..');
  const surface = page.locator('[data-web-shell-composer-surface]');
  const panelBox = (await panel.boundingBox())!;
  const surfaceBox = (await surface.boundingBox())!;
  expect(panelBox.y + panelBox.height).toBeGreaterThan(surfaceBox.y);
  await page.keyboard.press('Escape');
  await expect(search).toHaveCount(0);
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await expect(editor).toHaveText('working draft');
  await expect(editor).toBeFocused();
  expect(daemon.promptRequests()).toHaveLength(0);
});

// 【補足】承認モード（permission mode）ピッカーの見た目のテスト。幅 400px、4 項目のラベル・説明は 13px。
// 「Full Access (yolo)」（全ツールを確認なしで実行するモード）は、アイコン・ラベル・説明が危険色
// （CSS 変数 --destructive）で表示され、選択後はモードボタン自体も危険色になる。
// 危険色の実際の値は、一時的な span に var(--destructive) を当てて計算済みの色を取り出して比較する。
test('keeps the permission picker compact and marks full access as dangerous @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  await page.locator('[data-web-shell-mode-button]').click();
  const modeDropdown = page.locator(
    '[data-web-shell-mode-popover][data-state="open"]',
  );
  await expect(modeDropdown).toBeVisible();
  await expect(modeDropdown).toHaveCSS('width', '400px');

  const labels = modeDropdown.locator('[class*="dropdownItemLabel"]');
  const descriptions = modeDropdown.locator('[class*="dropdownItemDesc"]');
  await expect(labels).toHaveCount(4);
  await expect(descriptions).toHaveCount(4);
  for (const text of [...(await labels.all()), ...(await descriptions.all())]) {
    await expect(text).toHaveCSS('font-size', '13px');
  }

  const fullAccess = modeDropdown.getByRole('button', {
    name: /Full Access \(yolo\)/,
  });
  const dangerColor = await modeDropdown.evaluate((element) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--destructive)';
    element.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  for (const selector of [
    '[class*="dropdownItemIcon"]',
    '[class*="dropdownItemLabel"]',
    '[class*="dropdownItemDesc"]',
  ]) {
    await expect(fullAccess.locator(selector)).toHaveCSS('color', dangerColor);
  }

  await fullAccess.click();
  await expect(modeDropdown).toHaveCount(0);
  const modeTrigger = page.locator('[data-web-shell-mode-button]');
  await expect(modeTrigger).toHaveClass(/modeToolBtnDanger/);
  await expect(modeTrigger.locator('[class*="toolBtnText"]')).toHaveCSS(
    'color',
    dangerColor,
  );
});

for (const viewportHeight of COMPOSER_VIEWPORT_HEIGHTS) {
  // 【補足】入力欄の自動伸長テスト（ビューポート高さ 1000/800/600px の 3 本）。
  // 1. 初期の高さは 116px。10 行入れると伸び、80 行入れると上限（min(350px, 画面高さの 40%)）で止まり、
  //    内部のエディタだけがスクロールする（expectCappedComposerLayout で確認）。
  // 2. 上限に達した状態でも、履歴検索パネルやモードのドロップダウンは入力欄の上に重ならず配置される。
  // 3. モデルのポップオーバーには検索欄があり、モードのドロップダウンには無い。
  // 4. 短い文に戻すと初期の高さに戻る。
  test(`grows long text to the responsive composer cap at ${viewportHeight}px @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: viewportHeight });
    const scenario = createWebShellDaemonScenario();
    const daemon = await installScenario(page, scenario, testInfo);

    await gotoSession(page, scenario, daemon);
    const surface = page.locator('[data-web-shell-composer-surface]');
    const initialHeight = await composerHeight(page);
    expect(initialHeight).toBe(116);

    await replaceComposerText(
      page,
      Array.from(
        { length: 10 },
        (_, index) => `Visible line ${index + 1}`,
      ).join('\n'),
    );
    await expect
      .poll(() => composerHeight(page))
      .toBeGreaterThan(initialHeight);

    await replaceComposerText(
      page,
      Array.from({ length: 80 }, (_, index) => `Capped line ${index + 1}`).join(
        '\n',
      ),
    );
    await expectCappedComposerLayout(page, viewportHeight);
    await expect(surface).toBeVisible();

    await page.keyboard.press('Control+r');
    const historySearch = surface.locator(
      '[data-web-shell-composer-history-search]',
    );
    await expect(historySearch).toBeVisible();
    const searchPanel = historySearch.locator('..').locator('..');
    await expect
      .poll(async () => {
        const [panelBox, surfaceBox] = await Promise.all([
          searchPanel.boundingBox(),
          surface.boundingBox(),
        ]);
        if (!panelBox || !surfaceBox) return Number.POSITIVE_INFINITY;
        return panelBox.y + panelBox.height - surfaceBox.y;
      })
      .toBeLessThanOrEqual(-7);
    // The search input takes focus asynchronously after Ctrl+R; Escape only
    // dismisses the panel when it lands on that input, so pin focus first.
    // 検索欄は Ctrl+R の後に非同期でフォーカスを得る。Escape はフォーカスがその欄にあるときだけ
    // パネルを閉じるので、先にフォーカスを確認しておく。
    await expect(historySearch).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(historySearch).toHaveCount(0);

    const modeButton = page.locator('[data-web-shell-mode-button]');
    await modeButton.click();
    const modeDropdown = page.locator(
      '[data-web-shell-toolbar-popover][data-state="open"]',
    );
    await expect(modeDropdown).toBeVisible();
    await expect
      .poll(async () => {
        const [dropdownBox, buttonBox] = await Promise.all([
          modeDropdown.boundingBox(),
          modeButton.boundingBox(),
        ]);
        if (!dropdownBox || !buttonBox) return Number.POSITIVE_INFINITY;
        return dropdownBox.y + dropdownBox.height - buttonBox.y;
      })
      .toBeLessThanOrEqual(-3);

    const modelButton = page.locator('[data-web-shell-model-button]');
    await modelButton.click();
    await expect(
      page.locator('[data-web-shell-toolbar-popover] input[type="search"]'),
    ).toBeVisible();
    await modeButton.click();
    await expect(modeDropdown).toBeVisible();
    await expect(modeDropdown.locator('input[type="search"]')).toHaveCount(0);
    await page.keyboard.press('Escape');

    await replaceComposerText(page, 'Short draft');
    await expect.poll(() => composerHeight(page)).toBe(initialHeight);
  });
}

for (const viewportHeight of COMPOSER_VIEWPORT_HEIGHTS) {
  // 【補足】添付（タグ 18 個 + 画像 8 枚）と長文を同時に入れた場合のレイアウト上限のテスト。
  // ハーネス（e2e/composer-layout-harness.html）が最初から 18 個の添付タグを入れた状態で開く。
  // - 入力欄全体は上限の高さに収まり、添付エリアは高さ 136px 以下でスクロール可能になる。
  // - 600px の低い画面では、タグのツールチップがポータルルート内に描かれ、画面端から 8px 以内に収まる。
  // - 添付エリアを最下部までスクロールすると最後のタグが見える。
  test(`bounds attachments and long text at ${viewportHeight}px @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: viewportHeight });
    const scenario = createWebShellDaemonScenario({
      sessionId: `composer-layout-${viewportHeight}`,
    });
    const daemon = await installScenario(page, scenario, testInfo);

    await gotoComposerLayoutHarness(page, scenario, daemon);
    const tags = page.locator('[data-web-shell-composer-tag]');
    await expect(tags).toHaveCount(18);
    await expect(tags.first()).toBeVisible();

    await pasteComposerImages(page, 8);
    const images = page.locator(
      '[data-web-shell-composer-images] img[src^="data:image/png;base64,"]',
    );
    await expect(images).toHaveCount(8);
    await expectImagesDecoded(images);
    await replaceComposerText(
      page,
      Array.from(
        { length: 80 },
        (_, index) => `Attachment line ${index + 1}`,
      ).join('\n'),
    );

    await expectCappedComposerLayout(page, viewportHeight);
    const attachments = page.locator('[data-web-shell-composer-attachments]');
    await expect(attachments).toBeVisible();
    await expect
      .poll(async () => (await attachments.boundingBox())?.height ?? 0)
      .toBeLessThanOrEqual(136);
    await expect
      .poll(() =>
        attachments.evaluate(
          (element) => element.scrollHeight > element.clientHeight + 1,
        ),
      )
      .toBe(true);

    if (viewportHeight === 600) {
      await tags
        .first()
        .locator('[data-web-shell-composer-tag-trigger]')
        .hover();
      const portalRoot = page.locator('[data-web-shell-portal-root]');
      const tooltip = portalRoot.locator(
        '[data-web-shell-composer-tag-tooltip]',
      );
      await expect(tooltip).toBeVisible();
      await expect
        .poll(async () =>
          tooltip.evaluate((element) => {
            const rect = element.getBoundingClientRect();
            const tolerance = 1;
            return (
              getComputedStyle(element).overflowY === 'auto' &&
              rect.top >= 8 - tolerance &&
              rect.left >= 8 - tolerance &&
              rect.right <= window.innerWidth - 8 + tolerance &&
              rect.bottom <= window.innerHeight - 8 + tolerance
            );
          }),
        )
        .toBe(true);
    }

    await attachments.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect
      .poll(async () => {
        const [attachmentsBox, tagBox] = await Promise.all([
          attachments.boundingBox(),
          tags.last().boundingBox(),
        ]);
        if (!attachmentsBox || !tagBox) return false;
        const tolerance = 1;
        return (
          tagBox.y >= attachmentsBox.y - tolerance &&
          tagBox.y + tagBox.height <=
            attachmentsBox.y + attachmentsBox.height + tolerance
        );
      })
      .toBe(true);
  });
}

// 【補足】画像を 1 枚貼り付けると入力欄が高くなるが、テキスト入力部分は最低 44px を保つ（潰れない）。
// 画像を削除すると元の高さに戻る。
test('lets a pasted image grow the composer without collapsing the text viewport @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  const initialHeight = await composerHeight(page);
  await pasteComposerImages(page, 1);

  const image = page.locator(
    '[data-web-shell-composer-surface] img[src^="data:image/png;base64,"]',
  );
  await expect(image).toHaveCount(1);
  await expectImagesDecoded(image);
  await expect.poll(() => composerHeight(page)).toBeGreaterThan(initialHeight);
  await expect
    .poll(async () => {
      const box = await page
        .locator('[data-web-shell-composer-editor]')
        .boundingBox();
      return box?.height ?? 0;
    })
    .toBeGreaterThanOrEqual(44);

  await image.locator('..').getByRole('button').click();
  await expect(image).toHaveCount(0);
  await expect.poll(() => composerHeight(page)).toBe(initialHeight);
});

// 【補足】ドラッグ＆ドロップで PNG と BMP を落とすテスト。
// - dragenter でドロップ受付中の表示（data-image-drag-active）が付き、drop 後に外れる。
// - テキストなし・画像だけでも送信でき、prompt は [空テキスト, PNG, BMP] の順のブロック配列になる
//   （ドロップした順序が保たれる）。画像は base64 で送られ、会話表示にも 2 枚描画される。
test('drops ordered PNG and BMP images and submits them without text @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  const surface = page.locator('[data-web-shell-composer-surface]');
  await dragComposerFileOver(surface);
  await expect(surface).toHaveAttribute('data-image-drag-active', 'true');

  await dropComposerImages(surface);
  await expect(surface).not.toHaveAttribute('data-image-drag-active');
  await expect(surface).not.toHaveAttribute('aria-busy');
  const images = surface.locator(
    '[data-web-shell-composer-images] img[src^="data:image/"]',
  );
  await expect(images).toHaveCount(2);
  await expectImagesDecoded(images);

  const submit = page.locator('[data-web-shell-composer-submit]');
  await expect(submit).toBeEnabled();
  await submit.click();

  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  const prompt = requestBodyRecord(firstRequest(daemon.promptRequests()))[
    'prompt'
  ];
  expect(Array.isArray(prompt)).toBe(true);
  const blocks = prompt as Array<Record<string, unknown>>;
  expect(blocks[0]).toMatchObject({ type: 'text', text: '' });
  expect(blocks.slice(1)).toEqual([
    {
      type: 'image',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      mimeType: 'image/png',
    },
    {
      type: 'image',
      data: 'Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAD/AA==',
      mimeType: 'image/bmp',
    },
  ]);
  const transcriptImages = page.locator(
    '[data-web-shell-message-list] img[src^="data:image/"]',
  );
  await expect(transcriptImages).toHaveCount(2);
  await expectImagesDecoded(transcriptImages);
});

// 【補足】以下はこのファイル内で使うヘルパー群。
// installScenario: Playwright プロジェクトの baseURL を渡してモックデーモンを仕込む。
async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

// 【補足】セッション画面を開き、起動ゲートが外れるのを待ってから replay を完了させる。
async function gotoSession(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
): Promise<void> {
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await completeReplay(
    page,
    daemon,
    scenario.sessionId,
    scenario.events.length,
  );
}

// 【補足】入力欄レイアウト検証用ハーネスページ（添付タグ入り）をセッション ID 付きで開く。
async function gotoComposerLayoutHarness(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
): Promise<void> {
  await page.goto(
    `/e2e/composer-layout-harness.html?sessionId=${encodeURIComponent(scenario.sessionId)}`,
  );
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await completeReplay(page, daemon, scenario.sessionId);
}

// 【補足】SSE 接続を待って replay_complete を送り、「Loading...」表示が消える（操作可能になる）まで待つ。
// sessionId 省略時は最初に見つかった接続を使う。
async function completeReplay(
  page: Page,
  daemon: MockDaemonController,
  sessionId?: string,
  replayedCount = 0,
): Promise<void> {
  const connection = await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
}

// 【補足】入力欄を全選択（macOS は Meta+A、他は Control+A）してから 1 文字ずつタイプする（キー入力の経路を通す）。
// replaceComposerText は insertText で一括挿入する版（高速。長文用）。
async function fillComposer(page: Page, text: string): Promise<void> {
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+A' : 'Control+A',
  );
  await page.keyboard.type(text);
}

async function replaceComposerText(page: Page, text: string): Promise<void> {
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+A' : 'Control+A',
  );
  await page.keyboard.insertText(text);
}

// 【補足】クリップボード権限を付与し、navigator.clipboard に書き込んでから Ctrl/Meta+V で本物の貼り付けを行う。
async function pasteComposerText(page: Page, text: string): Promise<void> {
  const origin = new URL(page.url()).origin;
  await page
    .context()
    .grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await page.evaluate((clipboardText) => {
    return navigator.clipboard.writeText(clipboardText);
  }, text);
  await page.locator('[data-web-shell-composer-editor] .cm-content').click();
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+V' : 'Control+V',
  );
}

// 【補足】1x1 の PNG を count 枚入れた DataTransfer を作り、paste イベントをエディタに直接発火して画像貼り付けを再現する。
// （Playwright から OS のクリップボードに画像を置くのは難しいため、イベントを合成している。）
async function pasteComposerImages(page: Page, count: number): Promise<void> {
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.evaluate((element, imageCount) => {
    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const binary = atob(pngBase64);
    const pngBytes = Uint8Array.from(binary, (byte) => byte.charCodeAt(0));
    const clipboard = new DataTransfer();
    for (let index = 0; index < imageCount; index += 1) {
      clipboard.items.add(
        new File([pngBytes], `pasted-${index + 1}.png`, { type: 'image/png' }),
      );
    }
    element.dispatchEvent(
      new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: clipboard,
      }),
    );
  }, count);
}

// 【補足】ファイルを持ってドラッグ中であることを示す dragenter イベントを合成する。
async function dragComposerFileOver(surface: Locator): Promise<void> {
  await surface.evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File([new Uint8Array([0])], 'dragged.png', { type: 'image/png' }),
    );
    element.dispatchEvent(
      new DragEvent('dragenter', {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
      }),
    );
  });
}

// 【補足】PNG と、手作りの 1x1 BMP（BITMAPINFOHEADER 形式。ヘッダー 54 バイト + 画素 4 バイト = 58 バイト）を
// この順で DataTransfer に入れ、dragover → drop を合成する。DataView でリトルエンディアンの各フィールドを書いている。
async function dropComposerImages(surface: Locator): Promise<void> {
  await surface.evaluate((element) => {
    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const binary = atob(pngBase64);
    const pngBytes = Uint8Array.from(binary, (byte) => byte.charCodeAt(0));
    const bmpBytes = new Uint8Array(58);
    const view = new DataView(bmpBytes.buffer);
    bmpBytes.set([0x42, 0x4d]);
    view.setUint32(2, bmpBytes.length, true);
    view.setUint32(10, 54, true);
    view.setUint32(14, 40, true);
    view.setInt32(18, 1, true);
    view.setInt32(22, 1, true);
    view.setUint16(26, 1, true);
    view.setUint16(28, 24, true);
    view.setUint32(34, 4, true);
    bmpBytes.set([0x00, 0x00, 0xff, 0x00], 54);
    const transfer = new DataTransfer();
    transfer.items.add(
      new File([pngBytes], 'first.png', { type: 'image/png' }),
    );
    transfer.items.add(
      new File([bmpBytes], 'second.bmp', { type: 'image/bmp' }),
    );
    element.dispatchEvent(
      new DragEvent('dragover', {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
      }),
    );
    element.dispatchEvent(
      new DragEvent('drop', {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
      }),
    );
  });
}

// 【補足】すべての img が読み込み完了し、幅・高さが 0 でない（＝実際に画像としてデコードできた）ことを確認する。
async function expectImagesDecoded(images: Locator): Promise<void> {
  await expect
    .poll(() =>
      images.evaluateAll((elements) =>
        elements.every(
          (element) =>
            element instanceof HTMLImageElement &&
            element.complete &&
            element.naturalWidth > 0 &&
            element.naturalHeight > 0,
        ),
      ),
    )
    .toBe(true);
}

// 【補足】入力欄が上限の高さで止まっていることの詳細な確認:
// 1. 高さが min(350px, ビューポート高さ × 0.4) ±1px。
// 2. テキスト部分は最低 44px、ツールバーは入力欄の内側に収まる。
// 3. 外側の要素は overflow-y: clip ではみ出さず、CodeMirror のスクローラー（.cm-scroller）だけが
//    スクロールし（auto）、カーソル追従のため最下部付近までスクロール済み（scrollTop > 0）。
// 4. エディタのフォーカスは保たれている。
async function expectCappedComposerLayout(
  page: Page,
  viewportHeight: number,
): Promise<void> {
  const maximumHeight = Math.min(350, viewportHeight * 0.4);
  await expect
    .poll(() => composerHeight(page))
    .toBeGreaterThanOrEqual(maximumHeight - 1);
  await expect
    .poll(() => composerHeight(page))
    .toBeLessThanOrEqual(maximumHeight + 1);

  const surface = page.locator('[data-web-shell-composer-surface]');
  const editorHost = page.locator('[data-web-shell-composer-editor]');
  const editorArea = editorHost.locator('..');
  const scroller = editorHost.locator('.cm-scroller');
  const content = scroller.locator('.cm-content');
  const toolbar = page
    .locator('[data-web-shell-composer-submit]')
    .locator('..')
    .locator('..');

  await expect
    .poll(async () => (await editorArea.boundingBox())?.height ?? 0)
    .toBeGreaterThanOrEqual(44);
  await expect(toolbar).toBeVisible();
  await expect
    .poll(async () => {
      const [surfaceBox, toolbarBox] = await Promise.all([
        surface.boundingBox(),
        toolbar.boundingBox(),
      ]);
      if (!surfaceBox || !toolbarBox) return false;
      return (
        toolbarBox.y >= surfaceBox.y - 1 &&
        toolbarBox.y + toolbarBox.height <= surfaceBox.y + surfaceBox.height + 1
      );
    })
    .toBe(true);

  await expect
    .poll(() =>
      editorArea.evaluate((element) => getComputedStyle(element).overflowY),
    )
    .toBe('clip');
  await expect
    .poll(() =>
      editorHost.evaluate((element) => getComputedStyle(element).overflowY),
    )
    .toBe('clip');
  await expect
    .poll(() =>
      scroller.evaluate((element) => getComputedStyle(element).overflowY),
    )
    .toBe('auto');
  await expect
    .poll(() =>
      editorArea.evaluate(
        (element) => element.scrollHeight <= element.clientHeight + 1,
      ),
    )
    .toBe(true);
  await expect
    .poll(() =>
      editorHost.evaluate(
        (element) => element.scrollHeight <= element.clientHeight + 1,
      ),
    )
    .toBe(true);
  await expect
    .poll(() =>
      scroller.evaluate(
        (element) => element.scrollHeight > element.clientHeight + 1,
      ),
    )
    .toBe(true);
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollTop > 0))
    .toBe(true);
  await expect(content).toBeFocused();
}

async function composerHeight(page: Page): Promise<number> {
  const box = await page
    .locator('[data-web-shell-composer-surface]')
    .boundingBox();
  if (!box) throw new Error('Expected the composer surface to be visible.');
  return box.height;
}

async function submitLocalCommand(page: Page, text: string): Promise<void> {
  await fillComposer(page, text);
  await page.locator('[data-web-shell-composer-submit]').click();
}

// 【補足】アプリを介さず fetch で SSE エンドポイントを直接開く（モック SSE トランスポートの単体確認用）。
// Response を window に保持しておくのは、ガベージコレクションで接続が閉じられないようにするため【推測】。
async function openRawSseConnection(
  page: Page,
  baseURL: string,
  sessionId: string,
): Promise<void> {
  await page.evaluate(
    async ({ baseURL, sessionId }) => {
      const response = await fetch(
        `${baseURL}/session/${encodeURIComponent(sessionId)}/events`,
      );
      const holder = window as Window & {
        __webShellRawSseResponses?: Response[];
      };
      holder.__webShellRawSseResponses ??= [];
      holder.__webShellRawSseResponses.push(response);
    },
    { baseURL, sessionId },
  );
}

function firstRequest(
  requests: readonly DaemonRequestRecord[],
): DaemonRequestRecord {
  const request = requests[0];
  if (!request) throw new Error('Expected a recorded daemon request.');
  return request;
}

// 【補足】要求本文がオブジェクトであることを expect で確認したうえで、Record 型として返す。
function requestBodyRecord(
  request: DaemonRequestRecord,
): Record<string, unknown> {
  expect(typeof request.body).toBe('object');
  expect(request.body).not.toBeNull();
  expect(Array.isArray(request.body)).toBe(false);
  return request.body as Record<string, unknown>;
}

// 【補足】prompt はコンテンツブロックの配列（{type:'text', text} や {type:'image', ...}）。
// その中に指定テキストと完全一致するテキストブロックがあることを確認する。
function expectPromptBodyToContainText(
  body: Record<string, unknown>,
  text: string,
): void {
  const prompt = body['prompt'];
  expect(Array.isArray(prompt)).toBe(true);
  const blocks = prompt as readonly unknown[];
  expect(
    blocks.some(
      (block) =>
        isRecord(block) && block['type'] === 'text' && block['text'] === text,
    ),
  ).toBe(true);
}

// 【補足】`value is Record<...>` は型ガード（type guard）: true を返したとき、呼び出し側で value の型が絞り込まれる。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
