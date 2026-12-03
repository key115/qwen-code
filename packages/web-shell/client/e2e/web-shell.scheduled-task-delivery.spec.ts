/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type { DaemonScheduledTask } from '../daemon/workspace/types';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 「スケジュールタスク（Scheduled tasks、cron で定期実行するプロンプト）」の
// 編集フォームにある「配信（Delivery）」設定、つまり実行結果を DingTalk 等のチャット Channel に
// 送る宛先の作成・保持・変更・解除を検証する Playwright E2E テスト。
// 仕組み:
// - ./utils/mockDaemon.ts で基本のデーモンを仕込み、その上に install() 内の page.route('**/*') で
//   /channels（Channel 一覧）、/channel/observed-contacts（最近観測した宛先候補）、
//   /scheduled-tasks（タスクの一覧・作成・更新）だけをこのテスト専用に差し替える。
// - 書き込み要求は writes、読み取り要求は reads に記録し、送られた JSON ボディを検証する。
// 重要な仕様: 保存時に配信設定を変えていなければボディに delivery を含めない（既存値を保持）、
// 明示的に「配信なし」にしたときだけ delivery: null を送る。
// 型 DaemonScheduledTask は ../daemon/workspace/types.ts の定義（デーモン API の形）。

const primaryCwd = '/tmp/qwen-delivery-primary';
const secondaryCwd = '/tmp/qwen-delivery-secondary';
const target = {
  channelName: 'release-bot',
  type: 'chat' as const,
  id: 'chat-1',
};
// 【補足】`as const` はリテラル型（'channel' という文字列そのもの）として固定する指定。
// これが無いと型が string に広がり、ユニオン型（'channel' | ...）を要求する型に代入できない。
const delivery = { kind: 'channel' as const, target };

// 【補足】既定値で埋めたスケジュールタスクを作り、overrides で一部だけ上書きするファクトリー。
// Partial<T> は「T の全プロパティを省略可能にした型」（Java のビルダーで一部だけ設定するイメージ）。
function task(
  overrides: Partial<DaemonScheduledTask> = {},
): DaemonScheduledTask {
  return {
    id: 'task-1',
    name: 'Daily summary',
    cron: '0 9 * * *',
    prompt: 'Summarize the project',
    recurring: true,
    enabled: true,
    createdAt: 1,
    lastFiredAt: null,
    nextRunAt: null,
    sessionId: null,
    sessionMode: 'persistent',
    runs: [],
    ...overrides,
  };
}

// 【補足】各テスト共通の準備。モックデーモンと追加の route を仕込み、/scheduled-tasks 画面を開く。
// options でシナリオを切り替える:
// - capable=false: 'channel_delivery' 機能を広告しない（配信非対応のデーモン）
// - multiWorkspace: 2 つ目のワークスペース（secondary）を追加
// - omitWorkspaces: capabilities から workspaces を消す（古いデーモンの起動時応答を再現）
// - channelsFail / contactsFail: 各 API を 500 エラーにする
// - deferPrimaryContacts: primary の宛先候補の応答を保留し、releaseContacts() で後から返す（遅延応答の再現）
// - configuredWebhook: 宛先が Channel 側で固定設定された送信専用 Webhook 型を ops-bot に割り当てる
// 戻り値は記録用配列と、保留応答の解放・宛先候補を空にする操作関数。
async function install(
  page: Page,
  baseURL: string,
  options: {
    tasks?: DaemonScheduledTask[];
    capable?: boolean;
    multiWorkspace?: boolean;
    omitWorkspaces?: boolean;
    channelsFail?: boolean;
    contactsFail?: boolean;
    deferPrimaryContacts?: boolean;
    configuredWebhook?:
      | 'dingtalk-webhook'
      | 'feishu-webhook'
      | 'wecom-webhook'
      | 'generic-webhook';
  } = {},
) {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: primaryCwd,
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'channel_management',
        'workspace_qualified_rest_core',
        'scheduled_task_owner_selection',
        'workspace_channel_observed_contacts',
        ...(options.capable === false ? [] : ['channel_delivery']),
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: primaryCwd,
          displayName: 'Main workspace',
          primary: true,
          trusted: true,
        },
        ...(options.multiWorkspace
          ? [
              {
                id: 'secondary',
                cwd: secondaryCwd,
                displayName: 'Release workspace',
                primary: false,
                trusted: true,
              },
            ]
          : []),
      ],
    },
    channelTypes: [
      {
        type: 'dingtalk',
        displayName: 'DingTalk',
        manageable: true,
        fields: [],
      },
      ...(options.configuredWebhook
        ? [
            {
              type: options.configuredWebhook,
              displayName:
                options.configuredWebhook === 'generic-webhook'
                  ? 'Generic Webhook'
                  : options.configuredWebhook === 'wecom-webhook'
                    ? 'WeCom Webhook'
                    : options.configuredWebhook === 'feishu-webhook'
                      ? 'Feishu Webhook'
                      : 'DingTalk Webhook',
              manageable: true,
              fields: [],
              outboundOnly: true,
              defaultDeliveryTarget: {
                type: 'chat' as const,
                id: 'default',
                label:
                  options.configuredWebhook === 'generic-webhook'
                    ? 'Configured endpoint'
                    : 'Configured group',
              },
            },
          ]
        : []),
    ],
  });
  if (options.omitWorkspaces) delete scenario.capabilities.workspaces;
  await installMockDaemon(page, scenario, { baseURL });
  const tasks = new Map<string, DaemonScheduledTask[]>([
    ['primary', options.tasks ?? []],
    ['secondary', []],
  ]);
  const writes: Array<{
    method: string;
    path: string;
    body: Record<string, unknown>;
  }> = [];
  const reads: string[] = [];
  const pendingContacts: Array<() => Promise<void>> = [];
  let contactsVisible = true;
  // 【補足】全リクエストを見る route。ページ遷移はそのまま通し、パスに 'secondary'（または
  // secondary の cwd）を含むかでどちらのワークスペース宛ての要求かを判定する。
  // 該当しない要求は route.fallback() で先に登録したモックデーモンへ回す。
  await page.route('**/*', async (route) => {
    if (route.request().isNavigationRequest()) return route.continue();
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    const secondary =
      path.includes('secondary') ||
      path.includes(encodeURIComponent(secondaryCwd));
    const workspace = secondary ? 'secondary' : 'primary';
    const channelName = secondary ? 'secondary-bot' : 'release-bot';
    if (path.endsWith('/channels')) {
      reads.push(path);
      if (options.channelsFail)
        return route.fulfill({
          status: 500,
          json: { error: 'Channels temporarily unavailable' },
        });
      return route.fulfill({
        json: {
          revision: '1',
          instances: Object.fromEntries(
            (secondary ? [channelName] : [channelName, 'ops-bot']).map(
              (name) => [
                name,
                {
                  name,
                  config: {
                    type:
                      options.configuredWebhook && name === 'ops-bot'
                        ? options.configuredWebhook
                        : 'dingtalk',
                  },
                  secrets: {},
                  startsWithServe: false,
                  runtime: { state: 'connected' },
                },
              ],
            ),
          ),
        },
      });
    }
    if (path.endsWith('/channel/observed-contacts')) {
      reads.push(path);
      if (options.contactsFail)
        return route.fulfill({
          status: 500,
          json: { error: 'Contacts temporarily unavailable' },
        });
      const respond = () =>
        route.fulfill({
          json: {
            users: [],
            groups: contactsVisible
              ? [
                  ...['chat-1', 'chat-2'].map((id) => ({
                    channelName,
                    id: secondary ? `secondary-${id}` : id,
                    label: 'Release team',
                    lastObservedAt: '2026-11-07T00:00:00Z',
                    users: [],
                    topics: [],
                  })),
                  ...(!secondary && !options.configuredWebhook
                    ? [
                        {
                          channelName: 'ops-bot',
                          id: 'ops-chat',
                          label: 'Operations team',
                          lastObservedAt: '2026-11-07T00:00:00Z',
                          users: [],
                          topics: [],
                        },
                      ]
                    : []),
                ]
              : [],
          },
        });
      // 【補足】応答関数を配列に溜めて返さずにおくと、ブラウザー側では要求が「処理中」のまま残る。
      // これで「ワークスペース切り替え後に古い応答が遅れて届く」競合状態を再現できる。
      if (options.deferPrimaryContacts && !secondary) {
        pendingContacts.push(respond);
        return;
      }
      return respond();
    }
    // 【補足】/scheduled-tasks（一覧・作成）と /scheduled-tasks/:id（更新）を扱う簡易インメモリ実装。
    // GET は一覧を返し、POST は新規タスクを追加、それ以外（PATCH 等）は既存タスクにボディをマージする。
    const match = path.match(/\/scheduled-tasks(?:\/([^/]+))?$/);
    if (!match) return route.fallback();
    if (method === 'GET')
      return route.fulfill({ json: { tasks: tasks.get(workspace) } });
    const body = route.request().postDataJSON() as Record<string, unknown>;
    writes.push({ method, path, body });
    const current = tasks.get(workspace)!;
    const next =
      method === 'POST'
        ? task(body as Partial<DaemonScheduledTask>)
        : { ...current.find((item) => item.id === match[1])!, ...body };
    tasks.set(
      workspace,
      method === 'POST'
        ? [...current, next]
        : current.map((item) => (item.id === match[1] ? next : item)),
    );
    return route.fulfill({ json: next });
  });
  await page.route('**/workspace/models', (route) =>
    route.fulfill({ json: { models: [] } }),
  );
  await page.goto('/scheduled-tasks?language=en-US');
  await expect(
    page.getByRole('button', { name: 'New scheduled task', exact: true }),
  ).toBeVisible();
  return {
    writes,
    reads,
    releaseContacts: () =>
      Promise.all(pendingContacts.splice(0).map((respond) => respond())),
    hideContacts: () => {
      contactsVisible = false;
    },
  };
}

// 【補足】新規作成フォームを開いてプロンプトを入力し、実行方式（Run in）を 'dedicated'
// （専用の永続セッションで実行）にする。'per_run'（毎回新規セッション）は Channel 配信と両立しないため。
async function createForm(page: Page) {
  await page
    .getByRole('button', { name: 'New scheduled task', exact: true })
    .click();
  await page
    .getByRole('textbox', { name: 'Prompt', exact: true })
    .fill('Summarize the project');
  await page
    .getByRole('combobox', { name: /^Run in/ })
    .selectOption('dedicated');
}

// 【補足】配信 Channel に release-bot を選び、宛先候補から chat-1 を選ぶ。候補の option の値は
// 宛先オブジェクトを JSON 文字列にしたものなので JSON.stringify(target) で指定する。
async function selectDelivery(page: Page) {
  await page
    .getByRole('combobox', { name: 'Delivery Channel', exact: true })
    .selectOption('release-bot');
  await page
    .getByRole('combobox', { name: 'Suggested destination', exact: true })
    .selectOption(JSON.stringify(target));
}

// 【補足】宛先が Channel 側で固定設定された Webhook 型（configuredWebhook）の共通検証シナリオ。手順:
// 1. ops-bot を選ぶと「設定済みの宛先に送る」旨のヒントが出て、宛先 ID 入力や候補は表示されず、
//    宛先候補 API（observed-contacts）も呼ばれない。
// 2. 通常の release-bot に切り替えると手入力欄が戻り、再び ops-bot にすると消える。
// 3. モバイル幅（390px）でダイアログが横にはみ出さないこと（scrollWidth <= clientWidth）を確認。
// 4. 作成時は宛先 id: 'default' が送られ、編集で変更しなければ delivery を送らず、
//    Channel を空にして保存すると delivery: null が送られる。
// 最後に、ページで JS エラーやコンソールエラーが発生していないことを確認する。
async function useConfiguredDestination(
  page: Page,
  baseURL: string,
  info: TestInfo,
  type:
    | 'dingtalk-webhook'
    | 'feishu-webhook'
    | 'wecom-webhook'
    | 'generic-webhook',
) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  const state = await install(page, baseURL, { configuredWebhook: type });
  const configuredHint =
    type === 'generic-webhook'
      ? 'Messages are sent to the endpoint configured for this Channel.'
      : 'Messages are sent to the group configured for this Channel.';
  await createForm(page);
  const channels = page.getByRole('combobox', {
    name: 'Delivery Channel',
    exact: true,
  });
  const id = page.getByRole('textbox', { name: 'Destination ID', exact: true });
  const suggestions = page.getByRole('combobox', {
    name: 'Suggested destination',
    exact: true,
  });
  await channels.selectOption('ops-bot');
  await expect(page.getByText(configuredHint, { exact: true })).toBeVisible();
  await expect(id).toHaveCount(0);
  await expect(suggestions).toHaveCount(0);
  expect(
    state.reads.filter((path) => path.endsWith('/channel/observed-contacts')),
  ).toEqual([]);
  await page
    .getByText(configuredHint, {
      exact: true,
    })
    .scrollIntoViewIfNeeded();
  await page.screenshot({
    path: info.outputPath('configured-delivery-desktop.png'),
  });

  await channels.selectOption('release-bot');
  await expect(id).toHaveValue('');
  await expect(suggestions).toContainText('chat-1');
  await id.fill('manual-target');
  await channels.selectOption('ops-bot');
  await expect(id).toHaveCount(0);
  await expect(suggestions).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .getByText(configuredHint, {
      exact: true,
    })
    .scrollIntoViewIfNeeded();
  const width = await page.getByRole('dialog').evaluate((element) => ({
    client: element.clientWidth,
    scroll: element.scrollWidth,
  }));
  expect(width.scroll).toBeLessThanOrEqual(width.client);
  await page.screenshot({
    path: info.outputPath('configured-delivery-mobile.png'),
  });
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0]!.body).toMatchObject({
    sessionMode: 'persistent',
    delivery: {
      kind: 'channel',
      target: { channelName: 'ops-bot', type: 'chat', id: 'default' },
    },
  });
  await expect(page.getByTestId('scheduled-task-delivery')).toContainText(
    'ops-bot · default',
  );
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(id).toHaveCount(0);
  await expect(channels).toHaveValue('ops-bot');
  await expect(page.getByText(configuredHint, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(2);
  expect(state.writes[1]!.body).not.toHaveProperty('delivery');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await channels.selectOption('');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(3);
  expect(state.writes[2]!.body.delivery).toBeNull();
  expect(errors).toEqual([]);
}

// 【補足】4 種類の Webhook 型それぞれについて同じシナリオを test として生成する（パラメーター化テスト）。
for (const type of [
  'dingtalk-webhook',
  'feishu-webhook',
  'wecom-webhook',
  'generic-webhook',
] as const) {
  test(`uses a ${type} configured destination without contacts and switches back to manual delivery @smoke`, async ({
    page,
    baseURL,
  }, info) => {
    await useConfiguredDestination(page, baseURL!, info, type);
  });
}

// 【補足】固定宛先型の Channel に、本来あり得ない宛先（type: 'user'、前後空白付きの id）が
// 保存済みだった場合、編集画面でもその値を勝手に書き換えずに保持し（名前変更だけなら delivery を送らない）、
// ユーザーが「Use configured destination」を押したときだけ既定宛先に修復することを検証する。
test('preserves an unsupported saved configured target until explicit repair @smoke', async ({
  page,
  baseURL,
}, info) => {
  const saved = {
    kind: 'channel' as const,
    target: { channelName: 'ops-bot', type: 'user' as const, id: ' old-id ' },
  };
  const state = await install(page, baseURL!, {
    configuredWebhook: 'dingtalk-webhook',
    tasks: [task({ delivery: saved })],
  });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const id = page.getByRole('textbox', { name: 'Destination ID', exact: true });
  await expect(id).toHaveValue(' old-id ');
  await expect(
    page.getByRole('combobox', { name: 'Destination type', exact: true }),
  ).toHaveValue('user');
  await expect(
    page.getByRole('button', {
      name: 'Use configured destination',
      exact: true,
    }),
  ).toBeVisible();
  expect(
    state.reads.filter((path) => path.endsWith('/channel/observed-contacts')),
  ).toEqual([]);
  await page
    .getByRole('textbox', { name: 'Name', exact: true })
    .fill('Renamed task');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0]!.body).not.toHaveProperty('delivery');

  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(id).toHaveValue(' old-id ');
  const repair = page.getByRole('button', {
    name: 'Use configured destination',
    exact: true,
  });
  await repair.scrollIntoViewIfNeeded();
  await page.screenshot({
    path: info.outputPath('configured-delivery-preserved-id.png'),
  });
  await repair.click();
  await expect(id).toHaveCount(0);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(2);
  expect(state.writes[1]!.body.delivery).toEqual({
    kind: 'channel',
    target: { channelName: 'ops-bot', type: 'chat', id: 'default' },
  });
});

// 【補足】配信設定のライフサイクル全体を 1 本で通す主要テスト:
// 1. 作成: 宛先候補は選んだ Channel のものだけ。Channel を切り替えると入力済みの宛先がリセットされる。
//    宛先 ID 未入力で Create するとエラー表示（alert）になり、要求は送られない。
// 2. 保持: 候補一覧から宛先が消えても（hideContacts）、保存済み ID は保持され注意書きが出る。
//    名前だけ変えて保存すると delivery を送らない。
// 3. 変更: 前後に空白がある ID には警告と「空白を除去」ボタンが出て、除去後の値で保存される。
// 4. 解除: Channel を空にして保存すると delivery: null が送られ、カードから配信表示が消える。
test('creates, preserves, changes and explicitly clears scheduled delivery @smoke', async ({
  page,
  baseURL,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const state = await install(page, baseURL!);
  await createForm(page);
  await expect(
    page.getByRole('combobox', { name: 'Delivery Channel', exact: true }),
  ).toHaveValue('');
  await selectDelivery(page);
  await expect(
    page.getByRole('combobox', { name: 'Suggested destination', exact: true }),
  ).toContainText('chat-1');
  await expect(
    page.getByRole('combobox', { name: 'Suggested destination', exact: true }),
  ).toContainText('chat-2');
  await expect(
    page.getByRole('combobox', { name: 'Suggested destination', exact: true }),
  ).not.toContainText('ops-bot');
  await page.screenshot({ path: info.outputPath('delivery-create.png') });
  await page
    .getByRole('button', { name: 'Create', exact: true })
    .scrollIntoViewIfNeeded();
  await page.screenshot({
    path: info.outputPath('delivery-create-details.png'),
  });
  await page
    .getByRole('combobox', { name: 'Destination type', exact: true })
    .selectOption('user');
  await page
    .getByRole('textbox', { name: 'Destination ID', exact: true })
    .fill('previous-user');
  await page
    .getByRole('combobox', { name: 'Delivery Channel', exact: true })
    .selectOption('ops-bot');
  await expect(
    page.getByRole('textbox', { name: 'Destination ID', exact: true }),
  ).toHaveValue('');
  await expect(
    page.getByRole('combobox', { name: 'Destination type', exact: true }),
  ).toHaveValue('chat');
  await expect(
    page.getByRole('combobox', { name: 'Suggested destination', exact: true }),
  ).toContainText('ops-chat');
  await expect(
    page.getByRole('combobox', { name: 'Suggested destination', exact: true }),
  ).not.toContainText('release-bot');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText(
    'Choose a Channel and enter a destination ID.',
  );
  expect(state.writes).toHaveLength(0);
  await selectDelivery(page);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0]).toMatchObject({
    method: 'POST',
    path: '/scheduled-tasks',
    body: { delivery, sessionMode: 'persistent' },
  });
  await expect(page.getByTestId('scheduled-task-delivery')).toContainText(
    'chat-1',
  );
  await page.screenshot({ path: info.outputPath('delivery-saved-card.png') });
  // 【補足】宛先候補を空にしてから編集を開く。waitForResponse はクリック前に仕掛けておかないと
  // 応答を取り逃すため、Promise を先に作ってからクリックし、その後 await する。
  state.hideContacts();
  const refreshedContacts = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname ===
      '/workspace/channel/observed-contacts',
  );
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const contactsResponse = await refreshedContacts;
  await contactsResponse.finished();
  expect(await contactsResponse.json()).toEqual({ users: [], groups: [] });
  const suggestions = page.getByRole('combobox', {
    name: 'Suggested destination',
    exact: true,
  });
  await expect(suggestions).toBeEnabled();
  await expect(suggestions).not.toContainText('chat-1');
  await expect(
    page.getByText(
      'This destination is not in the recent suggestions. Its ID is preserved; contact discovery is not required for delivery.',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    page.getByRole('textbox', { name: 'Destination ID', exact: true }),
  ).toHaveValue('chat-1');
  await page
    .getByRole('textbox', { name: 'Name', exact: true })
    .fill('Renamed summary');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(2);
  expect(state.writes[1]!.body).not.toHaveProperty('delivery');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page
    .getByRole('combobox', { name: 'Destination type', exact: true })
    .selectOption('user');
  await page
    .getByRole('textbox', { name: 'Destination ID', exact: true })
    .fill(' api-only-user ');
  await expect(
    page.getByText(
      'This ID has leading or trailing whitespace, which will be sent as part of the destination.',
      { exact: true },
    ),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Remove surrounding whitespace', exact: true })
    .scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('delivery-whitespace.png') });
  await page
    .getByRole('button', { name: 'Remove surrounding whitespace', exact: true })
    .click();
  await expect(
    page.getByRole('textbox', { name: 'Destination ID', exact: true }),
  ).toHaveValue('api-only-user');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(3);
  expect(state.writes[2]!.body.delivery).toEqual({
    kind: 'channel',
    target: { channelName: 'release-bot', type: 'user', id: 'api-only-user' },
  });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(
    page.getByRole('textbox', { name: 'Destination ID', exact: true }),
  ).toHaveValue('api-only-user');
  await page
    .getByRole('combobox', { name: 'Delivery Channel', exact: true })
    .selectOption('');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(4);
  expect(state.writes[3]!.body.delivery).toBeNull();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await expect(page.getByTestId('scheduled-task-delivery')).toHaveCount(0);
  await expect(page.getByTestId('scheduled-tasks-page')).not.toContainText(
    'Delivery off',
  );
  await page.screenshot({ path: info.outputPath('delivery-cleared-card.png') });
  expect(errors).toEqual([]);
});

// 【補足】起動時の capabilities に workspaces が無い（古い／簡易なデーモン）場合でも、
// primary の cwd を使って Channel 一覧を /workspaces/<cwd>/channels から読み、配信付きタスクを作れることを検証する。
test('uses the primary cwd when bootstrap capabilities omit workspaces @smoke', async ({
  page,
  baseURL,
}, info) => {
  const state = await install(page, baseURL!, { omitWorkspaces: true });
  await createForm(page);
  await selectDelivery(page);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0]).toMatchObject({
    method: 'POST',
    path: '/scheduled-tasks',
    body: { delivery, sessionMode: 'persistent' },
  });
  expect(state.reads).toContain(
    `/workspaces/${encodeURIComponent(primaryCwd)}/channels`,
  );
  expect(state.reads).toContain('/workspace/channel/observed-contacts');
  await expect(page.getByTestId('scheduled-task-delivery')).toContainText(
    'release-bot · chat-1',
  );
  await page.screenshot({
    path: info.outputPath('delivery-bootstrap-primary.png'),
  });
});

// 【補足】新規作成の既定の実行方式は 'per_run'（毎回新しいセッション）で、これは Channel 配信と両立しない。
// 配信を選ぶと競合のヒントが表示され、そのまま Create しても保存されず（実行方式を勝手に変えない）、
// ユーザーが配信をオフにして初めて保存されることを検証する。あわせて、モバイル幅で 200 文字の ID を
// 入れてもダイアログや宛先表示が横にはみ出さないことも確認する。
test('requires explicit per-run delivery resolution in a narrow Chromium viewport @smoke', async ({
  page,
  baseURL,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await install(page, baseURL!);
  await page
    .getByRole('button', { name: 'New scheduled task', exact: true })
    .click();
  await expect(page.getByRole('combobox', { name: /^Run in/ })).toHaveValue(
    'per_run',
  );
  const conflictHint = page.getByText(
    'A new session every run does not support Channel delivery. Choose a persistent session or turn delivery off before saving.',
    { exact: true },
  );
  await expect(conflictHint).not.toBeVisible();
  await page
    .getByRole('textbox', { name: 'Prompt', exact: true })
    .fill('Summarize the project');
  await selectDelivery(page);
  await expect(conflictHint).toBeVisible();
  await page
    .getByRole('combobox', { name: /^Run in/ })
    .selectOption('dedicated');
  await expect(conflictHint).not.toBeVisible();
  await page.getByRole('combobox', { name: /^Run in/ }).selectOption('per_run');
  await expect(conflictHint).toBeVisible();
  await expect(
    page.getByRole('textbox', { name: 'Destination ID', exact: true }),
  ).toHaveValue('chat-1');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  expect(state.writes).toHaveLength(0);
  await expect(page.getByRole('combobox', { name: /^Run in/ })).toHaveValue(
    'per_run',
  );
  await page
    .getByRole('textbox', { name: 'Destination ID', exact: true })
    .fill('x'.repeat(200));
  const dialogWidth = await page.getByRole('dialog').evaluate((element) => ({
    client: element.clientWidth,
    scroll: element.scrollWidth,
  }));
  expect(dialogWidth.scroll).toBeLessThanOrEqual(dialogWidth.client);
  const identity = page.getByText(`release-bot · Chat · ${'x'.repeat(200)}`, {
    exact: true,
  });
  await identity.scrollIntoViewIfNeeded();
  const identityWidth = await identity.evaluate((element) => ({
    client: element.clientWidth,
    scroll: element.scrollWidth,
  }));
  expect(identityWidth.scroll).toBeLessThanOrEqual(identityWidth.client);

  await page.screenshot({
    path: info.outputPath('delivery-per-run-mobile.png'),
  });
  await page
    .getByRole('combobox', { name: 'Delivery Channel', exact: true })
    .selectOption('');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0]!.body).toMatchObject({ sessionMode: 'per_run' });
  expect(state.writes[0]!.body).not.toHaveProperty('delivery');
});

// 【補足】デーモンが 'channel_delivery' 機能を持たない場合: 保存済みの宛先は表示されるが編集不可（disabled）、
// 'per_run' の選択肢も無効化され、名前変更の保存で delivery を送らず（既存値を壊さない）、
// Channel 系 API を一切読まない（reads が空）ことを検証する。
test('preserves saved targets without delivery capability @smoke', async ({
  page,
  baseURL,
}) => {
  const state = await install(page, baseURL!, {
    capable: false,
    tasks: [task({ delivery })],
  });
  await expect(page.getByTestId('scheduled-tasks-page')).toContainText(
    'chat-1',
  );
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(
    page.getByRole('textbox', { name: 'Destination ID', exact: true }),
  ).toBeDisabled();
  const runIn = page.getByRole('combobox', { name: /^Run in/ });
  await expect(runIn).toBeEnabled();
  await expect(runIn).toHaveValue('dedicated');
  await expect(
    runIn.getByRole('option', {
      name: 'A new session every run',
      exact: true,
    }),
  ).toHaveJSProperty('disabled', true);
  await page
    .getByRole('textbox', { name: 'Name', exact: true })
    .fill('Renamed without capability');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0]!.body).not.toHaveProperty('delivery');
  expect(state.reads).toEqual([]);
});

// 【補足】競合状態（race condition）の検証。primary の宛先候補の応答を保留したままワークスペースを
// secondary に切り替え、その後に primary の古い応答が遅れて届いても候補一覧や入力値を上書きしないこと、
// そして作成要求が /workspaces/secondary/scheduled-tasks に送られることを確認する。
test('ignores late contacts and scopes discovery and creation when workspace changes @smoke', async ({
  page,
  baseURL,
}) => {
  const state = await install(page, baseURL!, {
    multiWorkspace: true,
    deferPrimaryContacts: true,
  });
  await createForm(page);
  await page
    .getByRole('combobox', { name: 'Delivery Channel', exact: true })
    .selectOption('release-bot');
  await expect
    .poll(
      () =>
        state.reads.filter((path) =>
          path.endsWith('/channel/observed-contacts'),
        ).length,
    )
    .toBe(1);
  await expect(
    page.getByText('Loading suggested destinations…', { exact: true }),
  ).toBeVisible();
  await page
    .getByRole('textbox', { name: 'Destination ID', exact: true })
    .fill('primary-manual');
  await page
    .getByRole('combobox', { name: 'Workspace', exact: true })
    .selectOption('secondary');
  await expect(
    page.getByRole('combobox', { name: 'Delivery Channel', exact: true }),
  ).toHaveValue('');
  await expect(
    page.getByRole('combobox', { name: 'Delivery Channel', exact: true }),
  ).not.toContainText('release-bot');
  await page
    .getByRole('combobox', { name: 'Delivery Channel', exact: true })
    .selectOption('secondary-bot');
  const secondaryTarget = {
    channelName: 'secondary-bot',
    type: 'chat',
    id: 'secondary-chat-2',
  };
  await expect(
    page.getByRole('combobox', { name: 'Suggested destination', exact: true }),
  ).toContainText('secondary-chat-2');
  const lateResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname ===
      '/workspace/channel/observed-contacts',
  );
  await state.releaseContacts();
  await (await lateResponse).finished();
  await page
    .getByRole('combobox', { name: 'Suggested destination', exact: true })
    .selectOption(JSON.stringify(secondaryTarget));
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0]).toMatchObject({
    path: '/workspaces/secondary/scheduled-tasks',
    body: { delivery: { kind: 'channel', target: secondaryTarget } },
  });
  expect(state.reads).toContain(
    '/workspaces/secondary/channel/observed-contacts',
  );
  expect(state.reads).toContain(
    `/workspaces/${encodeURIComponent(secondaryCwd)}/channels`,
  );
});

// 【補足】宛先候補 API は Channel を選ぶまで呼ばれない（無駄な通信をしない）こと、
// 候補の取得に失敗してもエラー文言を出しつつ手入力の宛先 ID で作成できることを検証する。
test('loads contacts only for delivery and accepts manual IDs when discovery fails @smoke', async ({
  page,
  baseURL,
}) => {
  const state = await install(page, baseURL!, { contactsFail: true });
  await createForm(page);
  const channels = page.getByRole('combobox', {
    name: 'Delivery Channel',
    exact: true,
  });
  await expect(channels).toContainText('release-bot');
  expect(
    state.reads.filter((path) => path.endsWith('/channel/observed-contacts')),
  ).toEqual([]);
  await channels.selectOption('release-bot');
  await expect(
    page.getByText(
      'Could not load suggestions. You can still enter a destination ID; existing delivery is preserved.',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    page.getByText('Loading suggested destinations…', { exact: true }),
  ).not.toBeVisible();
  const id = page.getByRole('textbox', { name: 'Destination ID', exact: true });
  await expect(id).toBeEnabled();
  await id.fill('manual-chat');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0]!.body.delivery).toEqual({
    kind: 'channel',
    target: { ...target, id: 'manual-chat' },
  });
});

// 【補足】Channel 一覧と宛先候補の両方が取得失敗しても、保存済みの配信設定を「利用不可」扱いで
// 消したりせず保持し、名前変更の保存で delivery を送らないことを検証する（障害時のデータ保護）。
test('preserves saved delivery when Channels and contact discovery fail @smoke', async ({
  page,
  baseURL,
}) => {
  const state = await install(page, baseURL!, {
    tasks: [task({ delivery })],
    channelsFail: true,
    contactsFail: true,
  });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(
    page.getByText(
      'Could not load Channels. Close and reopen the form to retry; existing delivery is preserved.',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    page.getByText('This Channel is unavailable in this workspace.', {
      exact: false,
    }),
  ).not.toBeVisible();
  const id = page.getByRole('textbox', { name: 'Destination ID', exact: true });
  await expect(id).toBeEnabled();
  await expect(id).toHaveValue('chat-1');
  await page
    .getByRole('textbox', { name: 'Name', exact: true })
    .fill('Renamed after discovery failed');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0]!.body).not.toHaveProperty('delivery');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(
    page.getByRole('textbox', { name: 'Destination ID', exact: true }),
  ).toHaveValue('chat-1');
});
