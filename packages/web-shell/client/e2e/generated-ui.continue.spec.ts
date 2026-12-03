/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Generated UI（AI が MCP ツール generated_ui_show で生成する
// 対話型ビュー）の「Continue the analysis（続きの分析）」機能を Playwright で E2E 検証する。
// ユーザーがビュー内のパラメーター（input 要素）を変えて計算を実行すると、その値が
// JSON スナップショットとしてコンポーザー（入力欄）のタグに入り、ボタンで次のプロンプトとして送信される。
// デーモン（バックエンド）の HTTP/SSE だけを ./utils/mockDaemon.ts で偽装し、MCP App サンドボックスは
// ./utils/generatedUiSandbox.ts で本物の CLI 実装を起動して使う。
// 構成: Web Shell ページ > サンドボックス iframe（"Interactive view"） > App iframe > ユーザー HTML の #view iframe。
import { startGeneratedUiSandbox } from './utils/generatedUiSandbox';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】テスト用の生成 UI ドキュメント。html/css/javascript はサンドボックス内の App が描画・実行する。
// - #bounded は max=10 なので、JS の ui.value("bounded", "99") は 10 に丸められる（テストで確認）。
// - hidden/disabled/空値/未チェックのチェックボックスも、スナップショットに含まれることを確認するための要素。
// - summary は「メッセージに含めてはならない」ことを検証するための文字列。
const resourceUri = 'ui://qwen-code-generated-ui/view-v1.html';
const input = {
  title: 'Parameter continuation fixture',
  summary: 'Initial result: 4. This summary must not enter the message.',
  html:
    '<label for="rate">Rate</label><input id="rate" type="number" value="2">' +
    '<input id="bounded" type="range" min="0" max="10" value="3">' +
    '<input id="empty" value=""><input id="unchecked" type="checkbox">' +
    '<input id="hidden" value="hidden parameter"><input id="disabled" disabled value="fixed parameter">' +
    '<select id="choice"><option value="first">First</option><option value="second">Second</option></select>' +
    '<output id="answer">Initial</output><button id="calculate">Calculate</button>',
  css: '#hidden { display: none; }',
  javascript:
    'function calculate() { ui.text("answer", String(Number(ui.input("rate").value) * 2)); }' +
    'ui.on("calculate", "click", calculate); ui.value("bounded", "99"); calculate();',
};

// 【補足】「続きの分析」で送信されるプロンプト中の JSON の形。
// inputs は要素 id → { value, checked } のマップ（Record<K, V> は Java の Map<K, V> に近い型）。
// rejectedEvents は App が拒否したイベント数。
interface SnapshotMessage {
  kind: string;
  title: string;
  snapshot: {
    schemaVersion: number;
    documentId: string;
    activationId: string;
    appliedSequence: number;
    baseInputRevision: number;
    inputRevision: number;
    inputs: Record<string, { value: string; checked: boolean }>;
  };
  rejectedEvents: number;
}

// 【補足】beforeAll で一度だけサンドボックスサーバーを起動し、全テストで共有する。
// Awaited<ReturnType<typeof f>> は「非同期関数 f の戻り値（Promise を外した型）」を表す TypeScript の型演算。
let appHtml: string;
let toolResult: Record<string, unknown>;
let sandbox: Awaited<ReturnType<typeof startGeneratedUiSandbox>>;

test.beforeAll(async () => {
  sandbox = await startGeneratedUiSandbox();
  appHtml = sandbox.appHtml;
  toolResult = sandbox.createShowResult(input);
});

test.afterAll(async () => {
  await sandbox?.close();
});

// 【補足】生成 UI カードを count 個表示したセッション画面を開くヘルパー。
// 1. mockDaemon のシナリオに「ユーザー発話 → generated_ui_show ツール呼び出し × count → ターン完了」を積む
// 2. セッションの /load 応答と /mcp-app-sandbox への要求を page.route() で差し替える
// 3. ページを開き、各カードが ready 状態で「続きの分析」ボタンが押せるまで待つ
// 4. Worker（App が使う Web Worker）がカード数ぶん起動したことも確認する
// 戻り値の app(index) は index 番目のカード内の App iframe を指すロケーターを返す関数。
async function openCards(page: Page, testInfo: TestInfo, count = 1) {
  const scenario = createWebShellDaemonScenario({
    state: { _meta: { generatedUi: { version: 1, enabled: true } } },
    events: [
      userTextEvent('Show a parameter simulation.', { id: 1 }),
      ...Array.from({ length: count }, (_, index) =>
        toolCallEvent(
          `generated-${index}`,
          'mcp__generated-ui__generated_ui_show',
          input,
          {
            id: index + 2,
            rawOutput: {
              type: 'mcp_app',
              requiredFeature: 'generated-ui',
              serverName: 'generated-ui',
              resourceUri,
              html: appHtml,
              toolResult,
              toolArguments: input,
              fallbackText: input.summary,
            },
          },
        ),
      ),
      turnCompleteEvent('generated', { id: count + 2 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  // Only daemon HTTP/SSE is mocked. The sandbox, App/Worker, host bridge,
  // review dialog and ordinary prompt admission use their production code.
  // 日本語
  // モックするのはデーモンの HTTP/SSE だけ。サンドボックス、App/Worker、ホストブリッジ、
  // レビューダイアログ、通常のプロンプト受付（admission）は本番コードをそのまま使う。
  // 【補足】/load は履歴（compactedReplay）と generatedUi 有効フラグを返す。lastEventId を
  // イベント数に合わせ、SSE 再開位置の整合を取っている。
  await page.route(`**/session/${scenario.sessionId}/load`, (route) =>
    route.fulfill({
      json: {
        sessionId: scenario.sessionId,
        clientId: scenario.clientId,
        workspaceCwd: scenario.workspaceCwd,
        attached: true,
        createdAt: '2026-10-23T00:00:00.000Z',
        hasActivePrompt: false,
        generatedUi: { version: 1, enabled: true },
        state: scenario.state,
        compactedReplay: scenario.events,
        liveJournal: [],
        lastEventId: count + 2,
      },
    }),
  );
  // 【補足】ブラウザーからの /mcp-app-sandbox 要求を、テスト内で起動した本物のサンドボックスサーバーへ
  // Node 側の fetch で中継する（redirect: 'manual' でリダイレクトもそのまま返す）。
  await page.route('**/mcp-app-sandbox?*', async (route) => {
    const requested = new URL(route.request().url());
    const response = await fetch(
      `${sandbox.url}${requested.pathname}${requested.search}`,
      { redirect: 'manual' },
    );
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
    });
  });
  const workers: string[] = [];
  page.on('worker', (worker) => workers.push(worker.url()));
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  const cards = page.locator('iframe[title="Interactive view"]');
  await expect(cards).toHaveCount(count);
  const app = (index = 0) =>
    cards.nth(index).contentFrame().frameLocator('iframe');
  for (let index = 0; index < count; index++) {
    await expect(app(index).locator('#status')).toHaveAttribute(
      'data-state',
      'ready',
    );
    await expect(app(index).locator('#continue-analysis')).toBeEnabled();
  }
  expect(workers).toHaveLength(count);
  return { daemon, scenario, app, cards };
}

// 【補足】プロンプト本文から最初の "{" 〜最後の "}" を切り出して JSON として解釈する。
// プロンプトは説明文 + JSON の形なので、JSON 部分だけを検証するためのヘルパー。
function parameters(text: string): SnapshotMessage {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  expect(start).toBeGreaterThan(-1);
  return JSON.parse(text.slice(start, end + 1)) as SnapshotMessage;
}

// 【補足】コンポーザーに付くタグ（送信前）や送信後のメッセージに表示されるラベル文字列。
const contextTag = 'Interactive view values: Parameter continuation fixture';

// 【補足】基本フロー（@smoke はスモークテスト用タグ）:
// 1. 幅 375px でボタンが重ならず画面内に収まることを確認し、スクリーンショットを添付
// 2. 値を変えた直後（未計算 = dirty）は「続きの分析」が無効になる
// 3. Calculate で値を確定すると、コンポーザーにタグが 1 つ付く（まだ送信しない）
// 4. Enter で送信 → プロンプトに全 input の値が入り、summary/html/javascript は入らない
// 5. 送信後はタグがコンポーザーから消え、メッセージ側のラベルとして表示される
test('sends applied parameters directly and offers them to the next message @smoke', async ({
  page,
}, testInfo) => {
  const { app, daemon, scenario } = await openCards(page, testInfo);
  await page.setViewportSize({ width: 375, height: 900 });
  // The card refits after the resize, so measure once the layout settles.
  // リサイズ後にカードが再レイアウトされるので、レイアウトが落ち着いてから測る。
  // 【補足】expect.poll() は条件が true になるまで関数を繰り返し呼ぶ（固定 sleep を避けるため）。
  await expect
    .poll(async () => {
      const continueBounds = await app()
        .locator('#continue-analysis')
        .boundingBox();
      const stopBounds = await app().locator('#stop').boundingBox();
      if (!continueBounds || !stopBounds) return false;
      return (
        continueBounds.y >= stopBounds.y + stopBounds.height &&
        continueBounds.x + continueBounds.width <= 375
      );
    })
    .toBe(true);
  await app().locator('#continue-analysis').scrollIntoViewIfNeeded();
  await expect(app().locator('#continue-analysis')).toBeVisible();
  const screenshot = testInfo.outputPath('continuation-narrow.png');
  await page.screenshot({ path: screenshot, fullPage: true });
  await testInfo.attach('Generated UI fixture at 375px', {
    path: screenshot,
    contentType: 'image/png',
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  const composerTag = page.locator('[data-web-shell-composer-tag]', {
    hasText: contextTag,
  });
  await expect(composerTag).toHaveCount(0);
  const view = app().frameLocator('#view');
  await expect(view.locator('#bounded')).toHaveValue('10');
  await view.locator('#rate').fill('7');
  await expect(app().locator('#continue-analysis')).toBeDisabled();
  await view.getByRole('button', { name: 'Calculate' }).click();
  await expect(view.locator('#answer')).toHaveText('14');
  // Applied values settle into one removable composer tag for the next message.
  // 確定した値は、次のメッセージ用の削除可能なコンポーザータグ 1 つにまとまる。
  await expect(composerTag).toHaveCount(1);
  expect(daemon.promptRequests()).toHaveLength(0);
  await expect(app().locator('#continue-analysis')).toBeEnabled();
  await app().locator('#continue-analysis').focus();
  await page.keyboard.press('Enter');

  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const request = daemon.promptRequests()[0];
  expect(request.path).toBe(`/session/${scenario.sessionId}/prompt`);
  const prompt = (request.body as { prompt: Array<{ text: string }> }).prompt[0]
    .text;
  expect(parameters(prompt)).toMatchObject({
    kind: 'qwen.generated-ui.parameters',
    title: input.title,
    snapshot: {
      schemaVersion: 1,
      inputs: {
        rate: { value: '7', checked: false },
        bounded: { value: '10', checked: false },
        empty: { value: '', checked: false },
        unchecked: { value: 'on', checked: false },
        hidden: { value: 'hidden parameter', checked: false },
        disabled: { value: 'fixed parameter', checked: false },
        choice: { value: 'first', checked: false },
      },
    },
    rejectedEvents: 0,
  });
  expect(prompt).toContain('Continue the analysis');
  expect(prompt).not.toContain(input.summary);
  expect(prompt).not.toContain(input.html);
  expect(prompt).not.toContain(input.javascript);
  await expect(app().locator('#continuation-status')).toHaveAttribute(
    'data-state',
    'accepted',
  );
  // The sent values leave the composer and show as a labelled reference.
  // 送信した値はコンポーザーから消え、ラベル付きの参照として表示される。
  await expect(composerTag).toHaveCount(0);
  await expect(page.getByText(contextTag).first()).toBeVisible();
  await expect(
    page.getByText('"kind": "qwen.generated-ui.parameters"'),
  ).toHaveCount(0);
  await page.setViewportSize({ width: 375, height: 900 });
  await app()
    .locator('#continuation-help')
    .evaluate((element) => element.scrollIntoView({ block: 'center' }));
  await expect(app().locator('#continuation-help')).toBeInViewport({
    ratio: 1,
  });
  await expect(app().locator('#continuation-status')).toBeInViewport({
    ratio: 1,
  });
  const feedbackScreenshot = testInfo.outputPath(
    'continuation-feedback-narrow.png',
  );
  await page.screenshot({ path: feedbackScreenshot, fullPage: true });
  await testInfo.attach('Generated UI fixture feedback at 375px', {
    path: feedbackScreenshot,
    contentType: 'image/png',
  });
});

// 【補足】同じ内容のカード 2 つが独立して状態を持つこと、また 1 つ目の送信でセッションが
// 実行中（busy）のとき 2 つ目は送信されず理由が表示されることを検証する。
// mockDaemon は 1 回目のプロンプトのターンを完了させないので、セッションは busy のまま。
test('keeps identical cards independent and explains a busy session @smoke', async ({
  page,
}, testInfo) => {
  const { app, daemon, cards } = await openCards(page, testInfo, 2);
  await cards.nth(0).scrollIntoViewIfNeeded();
  await app(0).locator('#continue-analysis').click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await expect(app(0).locator('#continuation-status')).toHaveAttribute(
    'data-state',
    'accepted',
  );

  // The first request's turn is still running, so nothing is sent.
  // 最初の要求のターンがまだ実行中なので、何も送信されない。
  await cards.nth(1).scrollIntoViewIfNeeded();
  await app(1).locator('#continue-analysis').click();
  await expect(app(1).locator('#continuation-status')).toHaveText(
    'Not sent. The session is busy. Wait for it to finish, then send the message again.',
  );
  await expect(app(1).locator('#continue-analysis')).toBeEnabled();
  expect(daemon.promptRequests()).toHaveLength(1);
  // The first card keeps its own outcome.
  // 1 つ目のカードは自分の結果（accepted）を保持する。
  await expect(app(0).locator('#continuation-status')).toHaveAttribute(
    'data-state',
    'accepted',
  );
  const sent = parameters(
    (daemon.promptRequests()[0].body as { prompt: Array<{ text: string }> })
      .prompt[0].text,
  );
  expect(sent.title).toBe(input.title);
});

// 【補足】UI イベントを経由せず DOM の value を直接書き換えた場合でも、送信時（capture 時）に
// DOM を再確認して未確定（dirty）を検出し、送信を止めることを検証する。
// 計算し直した後は、書き換えた値 8 が送信される。
test('rechecks the DOM at capture before sending @smoke', async ({
  page,
}, testInfo) => {
  const { app, daemon } = await openCards(page, testInfo);
  const view = app().frameLocator('#view');
  await view.locator('#rate').evaluate((element) => {
    (element as HTMLInputElement).value = '8';
  });
  await expect(app().locator('#continue-analysis')).toBeEnabled();
  await app().locator('#continue-analysis').click();
  await expect(app().locator('#status')).toHaveAttribute('data-state', 'dirty');
  await expect(app().locator('#continuation-status')).toContainText(
    'Parameters are not ready',
  );
  expect(daemon.promptRequests()).toHaveLength(0);
  await view.getByRole('button', { name: 'Calculate' }).click();
  await expect(view.locator('#answer')).toHaveText('16');
  await app().locator('#continue-analysis').click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(
    parameters(
      (daemon.promptRequests()[0].body as { prompt: Array<{ text: string }> })
        .prompt[0].text,
    ).snapshot.inputs['rate'],
  ).toEqual({ value: '8', checked: false });
});

// 【補足】page.clock でブラウザーの時刻を制御し、プロンプト送信（App → ホストの RPC）が
// 受付待ちの間に 61 秒経っても pending のまま失敗扱いにならないことを検証する。
// /prompt 要求を held（未解決の Promise）で保留し、release() で解放して accepted になるのを確認。
// route.fallback() で mockDaemon 側のハンドラーへ処理を渡す。finally で必ず解放する。
test('keeps the real App RPC pending across the admission window', async ({
  page,
}, testInfo) => {
  await page.clock.install({ time: new Date('2026-10-23T00:00:00.000Z') });
  await page.clock.pauseAt(new Date('2026-10-23T01:00:00.000Z'));
  const { app, daemon, scenario } = await openCards(page, testInfo);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let dispatched = false;
  await page.route(`**/session/${scenario.sessionId}/prompt`, async (route) => {
    dispatched = true;
    await held;
    await route.fallback();
  });
  try {
    await app().locator('#continue-analysis').click();
    await expect.poll(() => dispatched).toBe(true);
    await page.clock.fastForward(61_000);
    await expect(app().locator('#continuation-status')).toHaveAttribute(
      'data-state',
      'pending',
    );
    release();
    await expect(app().locator('#continuation-status')).toHaveAttribute(
      'data-state',
      'accepted',
    );
    expect(daemon.promptRequests()).toHaveLength(1);
  } finally {
    release();
  }
});

// 【補足】応答の無い RPC が 210 秒でタイムアウトし「unconfirmed（未確認）」になること、
// その後も自動再送しない（重複送信を避ける）ことを検証する。
// 送信されたか不明な要求を勝手に再送すると、同じプロンプトが二重に届く恐れがあるため。
test('times out an unanswered App RPC at 210 seconds without resending an unknown request', async ({
  page,
}, testInfo) => {
  await page.clock.install({ time: new Date('2026-10-23T00:00:00.000Z') });
  await page.clock.pauseAt(new Date('2026-10-23T01:00:00.000Z'));
  // Observe actual RPC requests without replacing either SDK or host.
  // SDK もホストも置き換えず、実際の RPC 要求を観測する。
  // 【補足】addInitScript はページ読み込み前に毎回実行されるスクリプト。サンドボックスのフレームで
  // App から送られる 'ui/message' の postMessage を数え、body の data 属性に書き出す。
  await page.addInitScript(() => {
    if (location.pathname !== '/mcp-app-sandbox') return;
    let requests = 0;
    window.addEventListener(
      'message',
      (event) => {
        if (!event.data || typeof event.data !== 'object') return;
        const message = event.data as Record<string, unknown>;
        if (
          event.source !== window.parent &&
          message['method'] === 'ui/message'
        ) {
          document.body.dataset['continuationRequests'] = String(++requests);
        }
      },
      { capture: true },
    );
  });
  const { app, scenario } = await openCards(page, testInfo);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let attempts = 0;
  await page.route(`**/session/${scenario.sessionId}/prompt`, async (route) => {
    attempts++;
    await held;
    await route.abort().catch(() => {});
  });
  try {
    await app().locator('#continue-analysis').click();
    await expect.poll(() => attempts).toBe(1);
    const proxy = page
      .locator('iframe[title="Interactive view"]')
      .contentFrame();
    await page.clock.fastForward(209_999);
    await expect(app().locator('#continuation-status')).toHaveAttribute(
      'data-state',
      'pending',
    );
    await page.clock.fastForward(1);
    await expect(app().locator('#continuation-status')).toHaveAttribute(
      'data-state',
      'unconfirmed',
    );
    await page.clock.fastForward(60_000);
    expect(attempts).toBe(1);
    await expect(proxy.locator('body')).toHaveAttribute(
      'data-continuation-requests',
      '1',
    );
    await expect(app().locator('#continuation-status')).toContainText(
      'Nothing is retried automatically.',
    );
  } finally {
    release();
  }
});
