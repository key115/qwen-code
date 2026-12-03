/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: サイドバーのワークスペース行（フォルダ単位の見出し）の
// 「概要（overview）」表示を検証する Playwright E2E テスト。
// - 見出しにホバーすると詳細ポップオーバーが開き、フルパス・ブランチ・セッション数・
//   各ファセット（MCP / Skills / Extensions / Channels / Context=メモリ）の件数を表示する。
// - 「…」メニュー（Workspace actions）の項目がプライマリ / セカンダリで異なること。
// - 概要データ（/workspaces/<cwd>/mcp 等）は詳細やメニューが開いている間だけ取得し、
//   開いている間は 30 秒ごとに再取得、閉じたら取得しないこと（無駄な通信をしない）。
// - デーモンがローカル（loopback）ならフォルダ / ターミナルをローカルで開くボタンが出ること。

// 【補足】プライマリ（デーモン起動時のワークスペース）とセカンダリ（追加ワークスペース）のパス。
const PRIMARY_CWD = '/tmp/qwen-web-shell-e2e';
const SECONDARY_CWD = '/tmp/qwen-api-service';

// 【補足】2 つのワークスペースを持つシナリオを作る。プライマリは MCP 3 台（接続 1・失敗 1・無効 1）と
// スキル 2 件（うち 1 件は既定で無効）、セカンダリはスキル 3 件・メモリ 2 ファイル・MCP 0 台。
// 両者で件数をわざと変え、行ごとに正しいワークスペースのデータが出ているかを判別できるようにしている。
function createScenario(): WebShellDaemonScenario {
  return createWebShellDaemonScenario({
    workspaceCwd: PRIMARY_CWD,
    displayName: 'Run auth migration',
    capabilities: {
      features: [
        'session_events',
        'permission_vote',
        'session_permission_vote',
        'session_scope_override',
        'session_source_metadata',
        'workspace_settings',
        'workspace_voice',
        'workspace_runtime_removal',
      ],
      workspaces: [
        { id: 'ws-primary', cwd: PRIMARY_CWD, primary: true, trusted: true },
        {
          id: 'ws-api',
          cwd: SECONDARY_CWD,
          primary: false,
          trusted: true,
          removable: true,
        },
      ],
    },
    gitStatus: { v: 2, workspaceCwd: PRIMARY_CWD, branch: 'main' },
    // The secondary workspace answers with its own counts so a row showing
    // another workspace's facets would be caught.
    //
    // 日本語
    // セカンダリワークスペースは独自の件数を返す。こうすれば、行が別のワークスペースの
    // ファセットを表示してしまった場合に検出できる。
    workspaceOverviews: {
      [SECONDARY_CWD]: {
        skills: {
          skills: [
            {
              kind: 'skill',
              status: 'ok',
              name: 'a',
              description: '',
              level: 'project',
              modelInvocable: true,
            },
            {
              kind: 'skill',
              status: 'ok',
              name: 'b',
              description: '',
              level: 'project',
              modelInvocable: true,
            },
            {
              kind: 'skill',
              status: 'ok',
              name: 'c',
              description: '',
              level: 'project',
              modelInvocable: true,
            },
          ],
        },
        memory: { fileCount: 2, ruleCount: 7 },
        mcp: { servers: [] },
      },
    },
    mcp: {
      servers: [
        {
          kind: 'mcp_server',
          name: 'github',
          status: 'ok',
          transport: 'stdio',
          disabled: false,
          mcpStatus: 'connected',
        },
        {
          kind: 'mcp_server',
          name: 'jira',
          status: 'error',
          error: 'spawn failed',
          transport: 'stdio',
          disabled: false,
          mcpStatus: 'disconnected',
        },
        {
          kind: 'mcp_server',
          name: 'legacy',
          status: 'ok',
          transport: 'stdio',
          disabled: true,
          disabledReason: 'config',
        },
      ],
    },
    skills: {
      skills: [
        {
          kind: 'skill',
          status: 'ok',
          name: 'review',
          description: 'Review a PR',
          level: 'project',
          modelInvocable: true,
        },
        {
          kind: 'skill',
          status: 'ok',
          name: 'deploy',
          description: 'Deploy',
          level: 'user',
          modelInvocable: true,
          disabledReason: 'default',
        },
      ],
    },
  });
}

// 【補足】installScenario / gotoSession: モックデーモンを入れてセッション画面を開き、
// 起動ゲートが消えて SSE 接続・履歴再生完了まで進める共通処理。
async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

async function gotoSession(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
): Promise<void> {
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
}

/**
 * Facet names requested for one workspace, in request order. `hooks` stays
 * out: the project-hooks approval card probes it once per mount, which is not
 * sidebar overview traffic and would break the exact facet counts below.
 *
 * 日本語
 * 1 つのワークスペースについて要求されたファセット名を、要求順に返す。`hooks` は対象外にする:
 * プロジェクトフック承認カードがマウントのたびに 1 回それを問い合わせるが、これはサイドバーの
 * 概要取得の通信ではなく、以下のテストでの厳密なファセット数の比較を壊してしまうため。
 * 【補足】モックデーモンが記録した要求から、GET /workspaces/<cwd>/(mcp|skills|extensions|channels|memory)
 * だけを抜き出し、末尾のファセット名の配列（例: ['mcp', 'skills', ...]）にする。
 */
function overviewRequests(
  daemon: MockDaemonController,
  workspaceCwd: string,
): string[] {
  const prefix = `/workspaces/${encodeURIComponent(workspaceCwd)}/`;
  return daemon.requests
    .filter(
      (request) =>
        request.method === 'GET' &&
        request.path.startsWith(prefix) &&
        /\/(mcp|skills|extensions|channels|memory)$/.test(request.path),
    )
    .map((request) => request.path.slice(prefix.length));
}

// 【補足】見出しには件数を出さず、ホバーで開く詳細ポップオーバーに件数が出ることを確認する。
// あわせて、ポップオーバーを開いた回数だけ既定ファセット 5 種を 1 回ずつ取得し、
// 行の展開/折りたたみだけでは取得しないこと（通信量の厳密な検証）も確認する。
test('shows workspace details on hover and no counts in the header', async ({
  page,
}, testInfo) => {
  const scenario = createScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  const sidebar = page.getByRole('complementary');
  const primaryHeader = sidebar.getByRole('button', {
    name: /^qwen-web-shell-e2e/,
  });
  await expect(primaryHeader).toHaveAttribute('aria-expanded', 'true');

  // The header itself carries no counts; they moved into the popover.
  // 見出し自体には件数を出さない。件数はポップオーバーに移した。
  await expect(primaryHeader.getByLabel('2 sessions')).toHaveCount(0);

  // Hovering the workspace header opens the details popover: full path,
  // branch, session counts, and every known facet, zeros included.
  //
  // 日本語
  // ワークスペース見出しにホバーすると詳細ポップオーバーが開く: フルパス、ブランチ、
  // セッション数、そして既知のすべてのファセット（0 件のものも含む）を表示する。
  await primaryHeader.hover();
  const primaryDetails = page.getByRole('dialog', {
    name: 'qwen-web-shell-e2e',
  });
  await expect(primaryDetails).toBeVisible();
  // The primary workspace lists two sessions; nothing is running.
  // プライマリワークスペースにはセッションが 2 つあり、実行中のものは無い。
  const primarySessions = primaryDetails.locator(
    '[data-web-shell-workspace-sessions]',
  );
  await expect(primarySessions).toHaveText('Sessions2');
  await expect(primarySessions).toHaveAttribute('title', '2 sessions');
  await expect(
    primaryDetails.locator('[data-web-shell-workspace-path]'),
  ).toHaveText(PRIMARY_CWD);
  const primaryMcp = primaryDetails.locator(
    '[data-web-shell-workspace-overview="mcp"]',
  );
  // 【補足】'MCP1/2' は「有効な 2 台中 1 台が接続済み」の意味（無効化された legacy は分母に入らない）。
  // title には「3 台中 1 台接続、1 台失敗、1 台無効」の詳細が入る。
  await expect(primaryMcp).toHaveText('MCP1/2');
  await expect(primaryMcp).toHaveAttribute(
    'title',
    'MCP: 1 of 3 connected, 1 failed, 1 disabled',
  );
  await expect(
    primaryDetails.locator('[data-web-shell-workspace-overview="skills"]'),
  ).toHaveText('Skills1');
  // The popover takes no persistent space, so known zeros show too.
  // ポップオーバーは常時スペースを占有しないので、既知の 0 件も表示する。
  await expect(
    primaryDetails.locator('[data-web-shell-workspace-overview="extensions"]'),
  ).toHaveText('Extensions0');
  await expect(
    primaryDetails.locator('[data-web-shell-workspace-overview="channels"]'),
  ).toHaveText('Channels0');
  await expect(
    primaryDetails.locator('[data-web-shell-workspace-overview="context"]'),
  ).toHaveText('Context0');
  await page.mouse.move(0, 0);
  await expect(primaryDetails).toBeHidden();

  // The secondary row shows its own facets, not the primary's.
  // セカンダリの行は、プライマリのものではなく自分自身のファセットを表示する。
  const secondaryHeader = sidebar.getByRole('button', {
    name: /^qwen-api-service/,
  });
  await secondaryHeader.hover();
  const secondaryDetails = page.getByRole('dialog', {
    name: 'qwen-api-service',
  });
  await expect(secondaryDetails).toBeVisible();
  await expect(
    secondaryDetails.locator('[data-web-shell-workspace-overview="skills"]'),
  ).toHaveText('Skills3');
  await expect(
    secondaryDetails.locator('[data-web-shell-workspace-overview="context"]'),
  ).toHaveText('Context2');
  await expect(
    secondaryDetails.locator('[data-web-shell-workspace-overview="mcp"]'),
  ).toHaveText('MCP0');
  await page.mouse.move(0, 0);
  await expect(secondaryDetails).toBeHidden();

  // Each opened details popover requests exactly the default facet set
  // (hooks stay opt-in). The section owns the fetch and it is gated on open
  // state, so one open is one round and raw request counts are exact.
  //
  // 日本語
  // 詳細ポップオーバーを開くたびに、既定のファセット一式をちょうど 1 回ずつ要求する
  // （hooks は明示的に要求したときだけ）。取得はセクション自身が担当し、開いている状態に
  // 連動しているので、1 回開けば 1 巡で、生の要求数を厳密に比較できる。
  // 【補足】`[...new Set(arr)].sort()` は重複を除いて並べ替える定番の書き方。
  const facets = (cwd: string) =>
    [...new Set(overviewRequests(daemon, cwd))].sort();
  await expect
    .poll(() => facets(PRIMARY_CWD))
    .toEqual(['channels', 'extensions', 'mcp', 'memory', 'skills']);
  await expect
    .poll(() => facets(SECONDARY_CWD))
    .toEqual(['channels', 'extensions', 'mcp', 'memory', 'skills']);
  // Once settled, nothing bursts within the settle window; the 30 s poll
  // itself is pinned by the clock-driven spec below.
  //
  // 日本語
  // 落ち着いた後は、待機時間内に要求が連発しない。30 秒周期のポーリング自体は、
  // 下の時計制御（clock）を使うテストで固定的に検証する。
  const settled = overviewRequests(daemon, PRIMARY_CWD).length;
  await page.waitForTimeout(1_500);
  expect(overviewRequests(daemon, PRIMARY_CWD)).toHaveLength(settled);

  // Expanding a row alone does not read facets; reopening its details does.
  // 行を展開するだけではファセットを読まない。詳細を開き直したときに読む（+5 件）。
  const beforeCollapse = overviewRequests(daemon, SECONDARY_CWD).length;
  await secondaryHeader.click();
  await expect(secondaryHeader).toHaveAttribute('aria-expanded', 'false');
  await secondaryHeader.click();
  await expect(secondaryHeader).toHaveAttribute('aria-expanded', 'true');
  await expect(secondaryDetails).toBeHidden();
  await page.waitForTimeout(500);
  expect(overviewRequests(daemon, SECONDARY_CWD)).toHaveLength(beforeCollapse);
  await page.mouse.move(0, 0);
  await secondaryHeader.hover();
  await expect(secondaryDetails).toBeVisible();
  await expect
    .poll(() => overviewRequests(daemon, SECONDARY_CWD).length)
    .toBe(beforeCollapse + 5);
  expect(overviewRequests(daemon, PRIMARY_CWD)).toHaveLength(settled);
});

// 【補足】「Workspace actions」メニューの項目を検証する。セカンダリにはファセット管理項目が無いが
// 削除（Remove workspace）でき、プライマリにはファセット（MCP 等）と Settings が並ぶ。
// 「New worktree session」で worktree（git の作業ツリー）モードの下書きが開くこと、
// MCP 項目から MCP Servers 画面へ遷移できることも確認する。
test('opens the workspace menu with management entries on the primary workspace only', async ({
  page,
}, testInfo) => {
  const scenario = createScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  const sidebar = page.getByRole('complementary');

  // A secondary workspace has no management entries yet, but can be removed.
  // セカンダリワークスペースには（まだ）管理項目が無いが、削除はできる。
  const secondaryRow = sidebar
    .getByRole('button', { name: /^qwen-api-service/ })
    .locator('..');
  await secondaryRow.hover();
  await secondaryRow.getByRole('button', { name: 'Workspace actions' }).click();
  const secondaryMenu = page.getByRole('menu');
  await expect(secondaryMenu.getByRole('menuitem')).toHaveText([
    'Copy path',
    'New session',
    'New worktree session',
    'Move up',
    'Reload runtime',
    'Remove workspace',
  ]);
  // "New worktree session" opens a draft in that workspace with the composer's
  // git mode armed for a worktree.
  //
  // 日本語
  // 「New worktree session」は、そのワークスペースで下書きを開き、入力欄の git モードを
  // worktree 用に設定した状態にする。
  await secondaryMenu
    .getByRole('menuitem', { name: 'New worktree session' })
    .click();
  await expect(secondaryMenu).toBeHidden();
  await expect(page.getByRole('button', { name: 'Worktree' })).toBeVisible();

  const primaryRow = sidebar
    .getByRole('button', { name: /^qwen-web-shell-e2e/ })
    .locator('..');
  await primaryRow.hover();
  await primaryRow.getByRole('button', { name: 'Workspace actions' }).click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem')).toHaveText([
    'Copy path',
    'New session',
    'New worktree session',
    'Move down',
    'MCP1/2',
    'Skills1',
    'Extensions0',
    'Channels0',
    'Settings',
    'Reload runtime',
  ]);
  await menu.getByRole('menuitem', { name: /^MCP/ }).click();
  await expect(page.getByRole('region', { name: 'MCP Servers' })).toBeVisible();
});

test('reads workspace metadata only while details or its menu are open @smoke', async ({
  page,
}, testInfo) => {
  // 【補足】Playwright の偽時計（page.clock）でページ内の時間を手動で進め、ポーリング間隔を厳密に検証する。
  // 1. 何も開いていない間は 60 秒進めても概要も git も取得しない。
  // 2. 詳細を開くと 5 ファセット + git を 1 回取得。29 秒では再取得せず、30 秒を越えると再取得（計 10）。
  // 3. 閉じた後は 60 秒進めても、ウィンドウの focus イベントが来ても取得しない。
  // 4. メニューを開いても同様に取得し（15）、60 秒で 2 周分（25）再取得。閉じれば止まる。
  // runFor() は偽時計を指定ミリ秒だけ進め、その間のタイマーを発火させる。
  const scenario = createScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await page.clock.install({ time: new Date('2026-01-01T00:00:00.000Z') });
  await page.clock.pauseAt(new Date('2026-01-01T01:00:00.000Z'));
  await gotoSession(page, scenario, daemon);
  const header = page.getByRole('complementary').getByRole('button', {
    name: /^qwen-web-shell-e2e/,
  });
  const details = page.getByRole('dialog', { name: 'qwen-web-shell-e2e' });
  const gitRequests = () =>
    daemon.requests.filter(
      (request) =>
        request.method === 'GET' &&
        request.path === `/workspaces/${encodeURIComponent(PRIMARY_CWD)}/git`,
    ).length;

  await expect(header).toHaveAttribute('aria-expanded', 'true');
  await page.clock.runFor(60_000);
  await page.waitForTimeout(200);
  expect(overviewRequests(daemon, PRIMARY_CWD)).toHaveLength(0);
  expect(gitRequests()).toBe(0);

  await header.hover();
  await page.clock.runFor(300);
  await expect(details).toBeVisible();
  await expect.poll(() => overviewRequests(daemon, PRIMARY_CWD).length).toBe(5);
  await expect.poll(gitRequests).toBe(1);
  expect([...new Set(overviewRequests(daemon, PRIMARY_CWD))].sort()).toEqual([
    'channels',
    'extensions',
    'mcp',
    'memory',
    'skills',
  ]);
  await page.clock.runFor(29_000);
  await page.waitForTimeout(200);
  expect(overviewRequests(daemon, PRIMARY_CWD)).toHaveLength(5);
  await page.clock.runFor(2_000);
  await expect
    .poll(() => overviewRequests(daemon, PRIMARY_CWD).length)
    .toBe(10);

  await page.mouse.move(0, 0);
  await page.clock.runFor(150);
  await expect(details).toBeHidden();
  await page.clock.runFor(60_000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForTimeout(200);
  expect(overviewRequests(daemon, PRIMARY_CWD)).toHaveLength(10);
  expect(gitRequests()).toBe(1);

  await header.hover();
  await header
    .locator('..')
    .getByRole('button', { name: 'Workspace actions' })
    .click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await expect
    .poll(() => overviewRequests(daemon, PRIMARY_CWD).length)
    .toBe(15);
  await expect.poll(gitRequests).toBe(2);
  await page.clock.runFor(60_000);
  await expect
    .poll(() => overviewRequests(daemon, PRIMARY_CWD).length)
    .toBe(25);
  await expect.poll(gitRequests).toBe(3);

  await page.keyboard.press('Escape');
  await page.locator('[data-web-shell-composer-editor] .cm-content').click();
  await page.clock.runFor(150);
  await expect(menu).toBeHidden();
  await expect(details).toBeHidden();
  await page.clock.runFor(60_000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForTimeout(200);
  expect(overviewRequests(daemon, PRIMARY_CWD)).toHaveLength(25);
  expect(gitRequests()).toBe(3);
});

// 【補足】デーモンが workspace_local_open / workspace_local_terminal を申告する（＝同じマシンの
// loopback で動いている）場合、詳細ポップオーバーに「フォルダを開く」「ターミナルを開く」ボタンが出て、
// POST /workspaces/<cwd>/open を送ること（ターミナルは body に target: 'terminal'）、
// メニューにも同じ操作が並ぶことを確認する。
test('opens the workspace folder and terminal locally when the daemon is loopback', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: PRIMARY_CWD,
    displayName: 'Run auth migration',
    capabilities: {
      features: [
        'session_events',
        'permission_vote',
        'session_permission_vote',
        'session_scope_override',
        'session_source_metadata',
        'workspace_settings',
        'workspace_voice',
        'workspace_local_open',
        'workspace_local_terminal',
      ],
      workspaces: [
        { id: 'ws-primary', cwd: PRIMARY_CWD, primary: true, trusted: true },
      ],
    },
    gitStatus: { v: 2, workspaceCwd: PRIMARY_CWD, branch: 'main' },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );

  const sidebar = page.getByRole('complementary');
  const header = sidebar.getByRole('button', { name: /^qwen-web-shell-e2e/ });
  await expect(header).toBeVisible();

  // The hover popover's path row carries the open-locally buttons.
  // ホバーで開くポップオーバーのパス行に、ローカルで開くボタンが並ぶ。
  await header.hover();
  const details = page.getByRole('dialog', { name: 'qwen-web-shell-e2e' });
  await expect(details).toBeVisible();
  const openRequests = () =>
    daemon.requests.filter(
      (request) =>
        request.method === 'POST' &&
        /\/workspaces\/.+\/open\/?$/.test(request.path),
    );
  const openButton = details.locator('[data-web-shell-open-workspace-folder]');
  await expect(openButton).toBeVisible();
  await openButton.click();
  await expect.poll(() => openRequests()).toHaveLength(1);

  const terminalButton = details.locator(
    '[data-web-shell-open-workspace-terminal]',
  );
  await expect(terminalButton).toBeVisible();
  await terminalButton.click();
  await expect.poll(() => openRequests()).toHaveLength(2);
  expect(openRequests()[1]?.body).toEqual({ target: 'terminal' });

  // The workspace menu offers the same actions. The button clicks focused
  // the popover content, which now holds the popover open (keyboard parity),
  // so dismiss it explicitly.
  //
  // 日本語
  // ワークスペースメニューにも同じ操作がある。ボタンのクリックでポップオーバーの中身に
  // フォーカスが移り、その間はポップオーバーが開いたままになる（キーボード操作と同じ挙動）ので、
  // 明示的に閉じる。
  await page.keyboard.press('Escape');
  await expect(details).toBeHidden();
  await header.hover();
  await header
    .locator('..')
    .getByRole('button', { name: 'Workspace actions' })
    .click();
  const menu = page.getByRole('menu');
  await expect(
    menu.getByRole('menuitem', { name: 'Open folder' }),
  ).toBeVisible();
  await expect(
    menu.getByRole('menuitem', { name: 'Open terminal' }),
  ).toBeVisible();
});
