/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 「チャンネル（Channel）」機能の Web Shell 画面の E2E テスト。
// チャンネルとは、DingTalk・Feishu・WeCom・WeChat・GitHub・Email などの外部サービスと Qwen Code を
// つなぐボットの設定（インスタンス）で、外部から届いたメッセージごとにセッションが作られる。
// - サイドバーの Channels ビュー: チャンネル由来のセッションをプラットフォーム別に表示し、通常のタスク一覧と分ける。
// - 設定ダイアログ: プラットフォームごとのフィールド定義（channelTypes[].fields）から動的にフォームを生成し、
//   保存時に PUT /workspaces/:cwd/channels/:name を送る。秘密情報（secret）は replace / preserve / clear の
//   操作として送られ、値そのものは画面に再表示しない。
// - 楽観的排他制御: 保存/削除要求には expectedRevision（設定スナップショットのリビジョン）を付け、競合を検出する。
// - ペアリング（pairing）: 未知の送信者からの DM/グループに承認コードを発行し、管理者が承認/取り消しする仕組み。
// utils/mockDaemon.ts のモックデーモンがチャンネル API を模擬し、必要に応じて page.route() で個別 API を差し替える。

// 【補足】サイドバーのチャンネル一覧テスト:
// 1. ホーム（Tasks）には通常セッションだけが表示され、チャンネル由来のセッションは出ない。
// 2. Channels ボタンでチャンネル一覧へ切り替えると、DingTalk / Feishu / sourceId 不明の "Other channels" に
//    グループ分けして表示され、ワークスペース管理系のボタンは出ない。
// 3. グループの折りたたみ/展開、新しいチャンネルセッションの追加（ポーリングで反映）を確認する。
// 4. ナビゲーションレール（左端の縦アイコン列）、幅 300px の列、設定パネル（inline-panel）、
//    セッションを開いた後の表示、Ctrl+B でのサイドバー開閉、Home への戻りを確認する。
test('shows channel sessions in the sidebar channel catalog', async ({
  page,
}, testInfo) => {
  const workspaceCwd = '/tmp/qwen-web-shell-e2e';
  // DaemonSessionSummary requires workspaceCwd; keep a shared base so every
  // fixture matches the shape the real daemon returns.
  //
  // 日本語
  // DaemonSessionSummary は workspaceCwd が必須なので、共通のベースを用意して
  // すべてのフィクスチャが実デーモンの返す形と一致するようにする。
  const baseSession = { workspaceCwd };
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    capabilities: {
      features: [
        'session_events',
        'permission_vote',
        'session_permission_vote',
        'session_scope_override',
        'session_source_metadata',
        'channel_management',
      ],
    },
    channelTypes: [
      {
        type: 'dingtalk',
        displayName: 'DingTalk',
        manageable: true,
        fields: [],
      },
      {
        type: 'feishu',
        displayName: 'Feishu',
        manageable: true,
        fields: [],
      },
    ],
    channels: {
      revision: '1',
      instances: {
        'release-bot': {
          name: 'release-bot',
          config: { type: 'dingtalk' },
          secrets: {},
          startsWithServe: false,
          runtime: { state: 'connected' },
        },
        'ops-bot': {
          name: 'ops-bot',
          config: { type: 'dingtalk' },
          secrets: {},
          startsWithServe: false,
          runtime: { state: 'connected' },
        },
        'feishu-main': {
          name: 'feishu-main',
          config: { type: 'feishu' },
          secrets: {},
          startsWithServe: false,
          runtime: { state: 'connected' },
        },
      },
    },
    sessions: [
      {
        ...baseSession,
        sessionId: 'task-session',
        displayName: 'Web Shell task',
        sourceType: 'default',
      },
      {
        ...baseSession,
        sessionId: 'dingtalk-session',
        displayName: 'DingTalk conversation',
        sourceType: 'channel',
        sourceId: 'release-bot',
      },
      {
        ...baseSession,
        sessionId: 'dingtalk-ops-session',
        displayName: 'DingTalk ops conversation',
        sourceType: 'channel',
        sourceId: 'ops-bot',
        isPinned: true,
      },
      {
        ...baseSession,
        sessionId: 'feishu-session',
        displayName: 'Feishu conversation',
        sourceType: 'channel',
        sourceId: 'feishu-main',
      },
      {
        ...baseSession,
        sessionId: 'legacy-channel-session',
        displayName: 'Legacy channel conversation',
        sourceType: 'channel',
      },
    ],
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
    replayCompleteEvent({ sessionId: connection.sessionId }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);

  await expect(page.getByText('Web Shell task', { exact: true })).toBeVisible();
  await expect(page.getByText('DingTalk conversation')).toHaveCount(0);
  await expect(page.getByText('Legacy channel conversation')).toHaveCount(0);
  await page.getByRole('button', { name: 'Channels', exact: true }).click();
  await expect(
    page.getByText('DingTalk conversation', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Web Shell task')).toHaveCount(0);
  await expect(page.getByTestId('inline-panel')).toBeVisible();
  const sidebar = page.locator('[data-web-shell-sidebar-section="channels"]');
  await expect(sidebar.getByTestId('manage-workspaces')).toHaveCount(0);
  await expect(
    sidebar.getByRole('button', { name: 'Add workspace', exact: true }),
  ).toHaveCount(0);
  await expect(sidebar.locator('[aria-label="Workspace actions"]')).toHaveCount(
    0,
  );

  const dingTalkGroup = page.getByRole('region', { name: 'DingTalk' });
  await expect(dingTalkGroup).toContainText('DingTalk conversation');
  await expect(dingTalkGroup).toContainText('DingTalk ops conversation');
  await expect(dingTalkGroup).not.toContainText('Feishu conversation');
  await expect(page.getByRole('region', { name: 'Feishu' })).toContainText(
    'Feishu conversation',
  );
  await expect(
    page.getByRole('region', { name: 'Other channels' }),
  ).toContainText('Legacy channel conversation');

  const dingTalkToggle = dingTalkGroup.getByRole('button').first();
  await expect(dingTalkToggle).toHaveAttribute('aria-expanded', 'true');
  await dingTalkToggle.click();
  await expect(dingTalkToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(
    page.getByText('DingTalk conversation', { exact: true }),
  ).toHaveCount(0);
  await dingTalkToggle.click();
  await expect(dingTalkToggle).toHaveAttribute('aria-expanded', 'true');

  // 【補足】シナリオのセッション配列に直接追加すると、次のセッション一覧ポーリングでモックが返す内容に反映される。
  scenario.sessions.push({
    ...baseSession,
    sessionId: 'new-dingtalk-session',
    displayName: 'New DingTalk conversation',
    sourceType: 'channel',
    sourceId: 'release-bot',
  });
  await expect(
    page.getByText('New DingTalk conversation', { exact: true }),
  ).toBeVisible({ timeout: 5_000 });
  await expect(dingTalkGroup).toContainText('New DingTalk conversation');

  const column = page.locator('[data-web-shell-sidebar-section="channels"]');
  const channelNav = page
    .locator('[data-web-shell-navigation-rail]')
    .getByRole('button', { name: 'Channels', exact: true });
  await expect(column).toBeVisible();
  await expect(column).toHaveCSS('width', '300px');
  await expect(page.getByRole('tab', { name: 'Channels' })).toHaveCount(0);
  await expect(column.getByRole('button', { name: 'Settings' })).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'Settings', exact: true }),
  ).toBeVisible();
  await channelNav.click();
  await expect(page.getByTestId('inline-panel')).toBeVisible();
  await expect(column).toBeVisible();
  await expect(channelNav).toHaveAttribute('aria-current', 'page');
  await column.getByText('DingTalk conversation', { exact: true }).click();
  const channelConnection =
    await daemon.sse.waitForConnection('dingtalk-session');
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: channelConnection.sessionId }),
  );
  await expect(page.getByTestId('inline-panel')).toHaveCount(0);
  await expect(channelNav).toHaveAttribute('aria-current', 'page');
  await expect(column).toBeVisible();
  await page.keyboard.press('Control+b');
  await expect(column).toBeHidden();
  await channelNav.click();
  await expect(column).toBeVisible();
  await expect(page.getByTestId('inline-panel')).toBeVisible();
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await expect(page.getByText('Web Shell task', { exact: true })).toBeVisible();
  await expect(page.getByTestId('manage-workspaces')).toBeAttached();
  await expect(page.locator('[aria-label="Workspace actions"]')).toBeAttached();
  await expect(
    page.getByText('DingTalk conversation', { exact: true }),
  ).toHaveCount(0);
});

// 【補足】DingTalk チャンネル設定の作成〜削除までの一連のテスト:
// 1. 「Configure DingTalk」でダイアログを開き、保存先ワークスペースを 2 つ目に変更、名前・Client ID・Secret を入力。
//    会話の管理単位（By user / By chat or thread / Share all）を選んで保存。
// 2. PUT 要求の本文を検証: expectedRevision '1'、config（非秘密値。既定値の privatePolicy 等も含む）と
//    secrets（clientSecret は operation: 'replace' で値付き）が分けて送られる。
// 3. 編集ダイアログで保留中のペアリング要求（個人 Ada / グループ Release Team）を承認し、approve API が順に呼ばれる。
// 4. 承認済みペアリングを確認ダイアログ経由で取り消し、DELETE .../pairing-approvals に groupId / senderId が送られる。
// 5. DM/グループのポリシーを allowlist に変え、許可 ID をカンマ区切りで入力して保存。
//    リスト（allowedUsers）やマップ（groups）に変換され、変更しない秘密は operation: 'preserve' で送られる。
// 6. メニューから削除し、DELETE 要求に最新の expectedRevision '3' が付くことを確認する。
test('creates and deletes a typed Channel configuration', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [
        'session_events',
        'permission_vote',
        'session_permission_vote',
        'session_scope_override',
        'session_source_metadata',
        'workspace_settings',
        'workspace_voice',
        'channel_management',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/qwen-web-shell-e2e',
          displayName: 'Main workspace',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/qwen-channel-secondary',
          displayName: 'Release workspace',
          primary: false,
          trusted: true,
        },
      ],
    },
    channelTypes: [
      {
        type: 'dingtalk',
        displayName: 'DingTalk',
        manageable: true,
        fields: [
          {
            key: 'clientId',
            label: 'Client ID',
            kind: 'string',
            required: true,
            envResolvable: true,
          },
          {
            key: 'clientSecret',
            label: 'Client Secret',
            kind: 'secret',
            required: true,
            envResolvable: true,
          },
          {
            key: 'privatePolicy',
            label: 'Private Policy',
            kind: 'enum',
            required: true,
            default: 'pairing',
            options: [
              { value: 'disabled', label: 'Disabled' },
              { value: 'pairing', label: 'Pairing' },
              { value: 'allowlist', label: 'Allowlist' },
              { value: 'open', label: 'Open' },
            ],
          },
          {
            key: 'allowedUsers',
            label: 'Allowed Users',
            kind: 'string-list',
          },
          {
            key: 'groupPolicy',
            label: 'Group Policy',
            kind: 'enum',
            required: true,
            default: 'disabled',
            options: [
              { value: 'disabled', label: 'Disabled' },
              { value: 'pairing', label: 'Pairing' },
              { value: 'allowlist', label: 'Allowlist' },
              { value: 'open', label: 'Open' },
            ],
          },
          {
            key: 'sessionScope',
            label: 'Session Scope',
            kind: 'enum',
            required: true,
            default: 'user',
            options: [
              { value: 'user', label: 'Per user and chat' },
              { value: 'thread', label: 'Per thread' },
              { value: 'chat_thread', label: 'Per chat and thread' },
              { value: 'single', label: 'One shared session' },
            ],
          },
        ],
      },
      {
        type: 'wecom',
        displayName: 'WeCom',
        manageable: true,
        fields: [],
      },
      {
        type: 'feishu',
        displayName: 'Feishu',
        manageable: true,
        fields: [],
      },
    ],
    pairingRequests: {
      'release-bot': [
        {
          senderId: 'user-42',
          senderName: 'Ada',
          code: 'ABCD1234',
          createdAt: Date.parse('2026-07-28T00:00:00.000Z'),
        },
        {
          senderId: 'user-77',
          senderName: 'Grace',
          subject: { type: 'group', id: 'group-9', name: 'Release Team' },
          code: 'QW3N5678',
          createdAt: Date.parse('2026-07-28T00:02:00.000Z'),
        },
      ],
    },
  });
  // 【補足】デーモン認証トークンを sessionStorage に入れておく。チャンネル管理 API は認証済みクライアントにだけ
  // 許可される前提のため【推測】。以降のテストでも同じ準備をしている。
  await page.addInitScript(() => {
    window.sessionStorage.setItem('qwen-daemon-token', 'e2e-token');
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
    replayCompleteEvent({ sessionId: connection.sessionId }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);

  await page.getByRole('button', { name: 'Channels', exact: true }).click();
  await page.getByRole('button', { name: 'Configure DingTalk' }).click();
  await expect(
    page.getByRole('heading', { name: 'Configure DingTalk' }),
  ).toBeVisible();
  const editor = page.getByRole('dialog');
  await expect(editor.getByLabel('Workspace')).toContainText('Main workspace');
  await editor.getByLabel('Workspace').click();
  await page.getByRole('option', { name: 'Release workspace' }).click();
  await expect(editor.getByLabel('Workspace')).toContainText(
    'Release workspace',
  );
  await page.getByLabel('Instance name').fill('release-bot');
  await page.getByLabel('Client ID (AppKey)').fill('ding-client-id');
  await page.getByLabel('Client Secret (AppSecret)').fill('ding-client-secret');
  await expect(page.getByLabel('Direct message policy')).toContainText(
    'Pairing',
  );
  await expect(page.getByLabel('Allowed user IDs')).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Conversation management' }),
  ).toBeVisible();
  await expect(page.getByText('By user', { exact: true })).toBeVisible();
  await expect(
    page.getByText('By chat or thread', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Share all', { exact: true })).toBeVisible();
  await page.getByLabel('By chat or thread').click();
  await expect(
    page.getByText(
      'Messages in the same group or topic share one conversation; best for collaboration.',
    ),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Save' }).click();

  await expect(
    page.getByRole('heading', { name: 'Configure DingTalk' }),
  ).toHaveCount(0);
  await expect(page.getByText('release-bot', { exact: true })).toBeVisible();
  // 【補足】モックが記録した要求から該当 PUT を絞り込み、本文を検証する。ワークスペースのパスは
  // URL エンコード（/ → %2F）されて URL に入る。expect.objectContaining は指定キーだけ一致すればよい部分一致。
  await expect
    .poll(() =>
      daemon.requests.filter(
        (request) =>
          request.method === 'PUT' &&
          request.path ===
            '/workspaces/%2Ftmp%2Fqwen-channel-secondary/channels/release-bot',
      ),
    )
    .toEqual([
      expect.objectContaining({
        body: {
          expectedRevision: '1',
          config: {
            type: 'dingtalk',
            clientId: 'ding-client-id',
            privatePolicy: 'pairing',
            groupPolicy: 'disabled',
            sessionScope: 'chat_thread',
          },
          secrets: {
            clientSecret: {
              operation: 'replace',
              value: 'ding-client-secret',
            },
          },
        },
      }),
    ]);

  await page.getByRole('button', { name: 'Edit release-bot' }).click();
  await expect(
    page.getByRole('heading', { name: 'Edit DingTalk' }),
  ).toBeVisible();
  await expect(page.getByLabel('By chat or thread')).toBeChecked();
  await expect(page.getByText('Ada', { exact: true })).toBeVisible();
  await expect(page.getByText('ABCD1234', { exact: true })).toBeVisible();
  await page
    .getByRole('button', { name: 'Approve Ada, code ABCD1234' })
    .click();
  await page
    .getByRole('button', {
      name: 'Approve Group: Release Team, code QW3N5678',
    })
    .click();
  await expect(page.getByText('No pending requests')).toBeVisible();
  await expect
    .poll(() =>
      daemon.requests.filter(
        (request) =>
          request.method === 'POST' &&
          request.path.endsWith(
            '/channels/release-bot/pairing-requests/approve',
          ),
      ),
    )
    .toEqual([
      expect.objectContaining({
        body: { code: 'ABCD1234' },
      }),
      expect.objectContaining({
        body: { code: 'QW3N5678' },
      }),
    ]);
  await expect(
    page.getByRole('button', { name: 'Revoke Group: group-9' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Revoke Group: group-9' }).click();
  const groupRevokeConfirmation = page.getByRole('alertdialog');
  await expect(groupRevokeConfirmation).toContainText(
    'Only the approval created through pairing will be removed.',
  );
  await groupRevokeConfirmation
    .getByRole('button', { name: 'Revoke approval' })
    .click();
  await expect(
    page.getByRole('button', { name: 'Revoke user-42' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Revoke user-42' }).click();
  const revokeConfirmation = page.getByRole('alertdialog');
  await expect(revokeConfirmation).toContainText(
    'Only the approval created through pairing will be removed.',
  );
  await revokeConfirmation
    .getByRole('button', { name: 'Revoke approval' })
    .click();
  await expect(page.getByText('No pairing approvals')).toBeVisible();
  await expect
    .poll(() =>
      daemon.requests.filter(
        (request) =>
          request.method === 'DELETE' &&
          request.path.endsWith('/channels/release-bot/pairing-approvals'),
      ),
    )
    .toEqual([
      expect.objectContaining({
        body: { groupId: 'group-9' },
      }),
      expect.objectContaining({
        body: { senderId: 'user-42' },
      }),
    ]);

  await page.getByLabel('Direct message policy').click();
  await page.getByRole('option', { name: 'Allowlist' }).click();
  await page.getByLabel('Allowed user IDs').fill('staff-a, staff-b');
  await page.getByLabel('Group policy').click();
  await page.getByRole('option', { name: 'Allowlist' }).click();
  await page.getByLabel('Allowed group IDs').fill('group-a, group-b');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(
    page.getByRole('heading', { name: 'Edit DingTalk' }),
  ).toHaveCount(0);
  await expect
    .poll(() =>
      daemon.requests.filter(
        (request) =>
          request.method === 'PUT' &&
          request.path.endsWith('/channels/release-bot'),
      ),
    )
    .toHaveLength(2);
  expect(
    daemon.requests.filter(
      (request) =>
        request.method === 'PUT' &&
        request.path.endsWith('/channels/release-bot'),
    )[1],
  ).toEqual(
    expect.objectContaining({
      body: {
        expectedRevision: '2',
        config: {
          type: 'dingtalk',
          clientId: 'ding-client-id',
          privatePolicy: 'allowlist',
          allowedUsers: ['staff-a', 'staff-b'],
          groupPolicy: 'allowlist',
          sessionScope: 'chat_thread',
          groups: { 'group-a': {}, 'group-b': {} },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      },
    }),
  );

  await page
    .getByRole('button', { name: 'More actions for release-bot' })
    .click();
  await page.getByRole('menuitem', { name: 'Delete release-bot' }).click();
  const confirmation = page.getByRole('alertdialog');
  await confirmation.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByText('release-bot', { exact: true })).toHaveCount(0);
  await expect
    .poll(() =>
      daemon.requests.filter(
        (request) =>
          request.method === 'DELETE' &&
          request.path.endsWith('/channels/release-bot'),
      ),
    )
    .toEqual([
      expect.objectContaining({
        body: { expectedRevision: '3' },
      }),
    ]);
});

// 【補足】Qwen Live 由来（sourceType: 'qwen-live'）のセッションの扱いのテスト:
// - ホーム（Tasks）には表示され、Channels には出ない。チャンネル由来のセッションはその逆。
// - Qwen Live セッションには削除・アーカイブ操作が出ない（通常セッションには出る）。
//   外部の仕組みが管理しているセッションをユーザーが消して不整合を起こさないためと考えられる【推測】。
// locator('..') は親要素を指す XPath 風の指定で、タイトル要素の行全体を取得している。
test('shows Qwen Live sessions in Tasks and excludes them from Channels @smoke', async ({
  page,
}, testInfo) => {
  const workspaceCwd = '/tmp/qwen-web-shell-e2e';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessions: [
      {
        workspaceCwd,
        sessionId: 'qwen-live-task',
        clientCount: 1,
        hasActivePrompt: false,
        displayName: 'Qwen Live task fixture',
        sourceType: 'qwen-live',
      },
      {
        workspaceCwd,
        sessionId: 'ordinary-task',
        displayName: 'Ordinary task fixture',
        sourceType: 'default',
      },
      {
        workspaceCwd,
        sessionId: 'channel-task',
        displayName: 'Channel task fixture',
        sourceType: 'channel',
      },
    ],
  });
  scenario.capabilities.features.push(
    'session_archive',
    'workspace_session_metadata',
  );
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  await page.goto('/');
  await expect(
    page.getByRole('button', { name: 'Home', exact: true }),
  ).toHaveAttribute('aria-current', 'page');
  await expect(
    page.getByText('Qwen Live task fixture', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('Channel task fixture', { exact: true }),
  ).toHaveCount(0);

  const liveRow = page
    .locator('[data-web-shell-session-title]', {
      hasText: 'Qwen Live task fixture',
    })
    .locator('..');
  await liveRow.hover();
  await expect(
    liveRow.getByRole('button', { name: 'Delete', exact: true }),
  ).toHaveCount(0);
  await liveRow.getByRole('button', { name: 'More actions' }).click();
  await expect(
    page.getByRole('menuitem', { name: 'Delete', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('menuitem', { name: 'Archive', exact: true }),
  ).toHaveCount(0);
  await page.keyboard.press('Escape');

  const ordinaryRow = page
    .locator('[data-web-shell-session-title]', {
      hasText: 'Ordinary task fixture',
    })
    .locator('..');
  await ordinaryRow.hover();
  await ordinaryRow.getByRole('button', { name: 'More actions' }).click();
  await expect(
    page.getByRole('menuitem', { name: 'Delete', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('menuitem', { name: 'Archive', exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Channels', exact: true }).click();
  await expect(
    page.getByText('Channel task fixture', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('Qwen Live task fixture', { exact: true }),
  ).toHaveCount(0);

  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await expect(
    page.getByText('Qwen Live task fixture', { exact: true }),
  ).toBeVisible();
});

// 【補足】GitHub チャンネルの「PR に紐付いたセッションへのアクションテンプレート」（boundSessionActions）編集テスト。
// boundSessionActions は「イベント種別 → そのセッションに送るプロンプトのテンプレート」の対応表（kind: 'record'）。
// 1. 新規作成時は候補ごとの入力欄を一斉に出さず、「追加」ピッカーから必要なキーだけ行を追加する（on-demand）。
// 2. ダイアログの全画面トグル（aria-pressed）で幅がほぼ画面幅になり、戻せる。
// 3. 2 つキーを追加し 1 つは空のまま保存すると、空の行は除外されて送られる。
// 4. 再編集で保存済みテンプレートが復元され、行を削除して保存するとキー自体が送られなくなる。
test('edits GitHub bound-session action templates on demand and toggles fullscreen @smoke', async ({
  page,
}, testInfo) => {
  const workspaceCwd = '/tmp/qwen-web-shell-e2e';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    capabilities: {
      features: [
        'session_events',
        'permission_vote',
        'session_permission_vote',
        'session_scope_override',
        'session_source_metadata',
        'channel_management',
      ],
    },
    channelTypes: [
      {
        type: 'github',
        displayName: 'GitHub',
        manageable: true,
        fields: [
          {
            key: 'useLocalGh',
            label: 'Use Local GitHub CLI Authentication',
            kind: 'boolean',
          },
          {
            key: 'groupPolicy',
            label: 'Group Policy',
            kind: 'enum',
            required: true,
            default: 'open',
            options: [
              { value: 'open', label: 'Open' },
              { value: 'allowlist', label: 'Allowlist' },
              { value: 'pairing', label: 'Pairing' },
              { value: 'disabled', label: 'Disabled' },
            ],
          },
          {
            key: 'deliverToBoundSessions',
            label: 'Deliver To PR-Bound Sessions',
            kind: 'boolean',
            default: 'false',
          },
          {
            key: 'boundSessionActions',
            label: 'Bound Session Actions',
            kind: 'record',
            options: [
              {
                value: 'default',
                label: 'default',
                description: 'Fallback for any unmatched event',
                group: 'any',
              },
              {
                value: 'watch:ci_failure',
                label: 'watch:ci_failure',
                description: 'CI checks turn red on a head commit',
                group: 'any',
              },
              {
                value: 'comment',
                label: 'comment',
                description: 'A new comment notification',
                group: 'any',
              },
              {
                value: 'review:watch:ci_failure',
                label: 'review:watch:ci_failure',
                description: 'CI checks turn red on a head commit',
                group: 'review',
              },
              {
                value: 'fix:comment',
                label: 'fix:comment',
                description: 'A new comment notification',
                group: 'fix',
              },
            ],
          },
        ],
      },
    ],
  });
  await page.addInitScript(() => {
    window.sessionStorage.setItem('qwen-daemon-token', 'e2e-token');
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
    replayCompleteEvent({ sessionId: connection.sessionId }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);

  await page.getByRole('button', { name: 'Channels', exact: true }).click();
  await page.getByRole('button', { name: 'Configure GitHub' }).click();
  const editor = page.getByRole('dialog');
  await expect(
    editor.getByRole('heading', { name: 'Configure GitHub' }),
  ).toBeVisible();

  // On-demand rows: a fresh draft shows the add picker, not one input per
  // descriptor option.
  //
  // 日本語
  // 必要に応じて追加する行: 新しい下書きでは追加用ピッカーが出るだけで、
  // 定義（descriptor）の選択肢ごとに入力欄が 1 つずつ並ぶわけではない。
  const addPicker = editor.getByLabel('Bound Session Actions');
  await expect(addPicker).toBeVisible();
  await expect(editor.locator('textarea')).toHaveCount(0);

  // Fullscreen toggle enlarges the dialog and back. Locate by aria-pressed:
  // the accessible name flips between Fullscreen and Exit fullscreen.
  //
  // 日本語
  // 全画面トグルでダイアログが拡大し、また元に戻る。アクセシブルネームは Fullscreen と
  // Exit fullscreen の間で切り替わるので、aria-pressed 属性でボタンを特定する。
  const fullscreenButton = editor.locator('button[aria-pressed]');
  await expect(fullscreenButton).toHaveAttribute('aria-label', 'Fullscreen');
  await fullscreenButton.click();
  await expect(fullscreenButton).toHaveAttribute('aria-pressed', 'true');
  const viewport = page.viewportSize();
  // The dialog size transitions over 100ms; poll the settled width.
  // （日本語）ダイアログのサイズは 100ms かけてアニメーションするので、落ち着いた後の幅をポーリングで確認する。
  await expect
    .poll(async () => (await editor.boundingBox())?.width ?? 0)
    .toBeGreaterThan((viewport?.width ?? 1280) - 64);
  await fullscreenButton.click();
  await expect(fullscreenButton).toHaveAttribute('aria-pressed', 'false');

  await editor.getByLabel('Instance name').fill('gh-bot');
  await editor
    .getByRole('switch', { name: 'Use Local GitHub CLI Authentication' })
    .click();
  await editor
    .getByRole('switch', { name: 'Deliver To PR-Bound Sessions' })
    .click();

  // Add two keys; leave one empty — the save must filter it out.
  // （日本語）キーを 2 つ追加し、1 つは空のままにする。保存時には空のものを除外しなければならない。
  // 【補足】テンプレート中の %repo% / %pr% は送信時にリポジトリ名や PR 番号に置換されるプレースホルダー【推測】。
  await addPicker.click();
  await page.getByRole('option', { name: /review:watch:ci_failure/ }).click();
  const template = 'Review CI failure on %repo%#%pr%\nRun /verify-pr';
  await editor
    .getByRole('textbox', { name: 'review:watch:ci_failure' })
    .fill(template);
  await addPicker.click();
  await page.getByRole('option', { name: /fix:comment/ }).click();
  await editor.getByRole('button', { name: 'Save' }).click();
  await expect(
    editor.getByRole('heading', { name: 'Configure GitHub' }),
  ).toHaveCount(0);

  const upserts = () =>
    daemon.requests.filter(
      (request) =>
        request.method === 'PUT' && request.path.endsWith('/channels/gh-bot'),
    );
  await expect.poll(() => upserts().length).toBe(1);
  expect(upserts()[0]?.body).toEqual(
    expect.objectContaining({
      config: expect.objectContaining({
        type: 'github',
        useLocalGh: true,
        deliverToBoundSessions: true,
        boundSessionActions: { 'review:watch:ci_failure': template },
      }),
    }),
  );

  // Reopen: the stored row round-trips; deleting it drops the key on save.
  // （日本語）再度開く: 保存した行がそのまま復元される。その行を削除して保存すると、キーごと送られなくなる。
  await page.getByRole('button', { name: 'Edit gh-bot' }).click();
  await expect(
    editor.getByRole('textbox', { name: 'review:watch:ci_failure' }),
  ).toHaveValue(template);
  await editor
    .getByRole('button', { name: 'Remove review:watch:ci_failure' })
    .click();
  await expect(editor.locator('textarea')).toHaveCount(0);
  await editor.getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => upserts().length).toBe(2);
  const secondBody = upserts()[1]?.body as {
    config: Record<string, unknown>;
  };
  expect(secondBody.config['boundSessionActions']).toBeUndefined();
});

// 【補足】WeChat（weixin）チャンネルをブラウザ内の QR コードログインで設定するテスト。
// WeChat は Client Secret のような入力ではなく、スマホで QR を読み取ってログインしトークンを得る方式。
// 1. /auth/weixin 系 API を page.route() で状態機械として模擬する:
//    POST /flows でフロー開始（waiting）→ GET するたびに waiting → scanned → ready と進み、ready で configured=true。
// 2. パネルに QR（テキストで描いた ▄▀）と状態メッセージが順に表示され、完了後は QR が消えてユーザー ID が出る。
// 3. ログアウト（POST /revoke）で未ログインに戻る。ログインしていなくても設定は保存できる。
// 4. 完了済みフローは、エディタを閉じても DELETE（キャンセル）されない。
test('configures a WeChat channel with in-browser QR login', async ({
  page,
}, testInfo) => {
  const workspaceCwd = '/tmp/qwen-web-shell-e2e';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    capabilities: {
      features: [
        'session_events',
        'permission_vote',
        'session_permission_vote',
        'session_scope_override',
        'session_source_metadata',
        'channel_management',
      ],
    },
    channelTypes: [
      {
        type: 'weixin',
        displayName: 'WeChat',
        manageable: true,
        fields: [
          {
            key: 'groupPolicy',
            label: 'Group Policy',
            kind: 'enum',
            required: true,
            default: 'disabled',
            options: [{ value: 'disabled', label: 'Disabled' }],
          },
          {
            key: 'privatePolicy',
            label: 'Private Policy',
            kind: 'enum',
            required: true,
            default: 'pairing',
            options: [
              { value: 'disabled', label: 'Disabled' },
              { value: 'pairing', label: 'Pairing' },
              { value: 'allowlist', label: 'Allowlist' },
              { value: 'open', label: 'Open' },
            ],
          },
          {
            key: 'sessionScope',
            label: 'Session Scope',
            kind: 'enum',
            required: true,
            default: 'user',
            options: [
              { value: 'user', label: 'Per user and chat' },
              { value: 'single', label: 'One shared session' },
            ],
          },
        ],
      },
    ],
    channels: { revision: '1', instances: {} },
    sessions: [
      {
        workspaceCwd,
        sessionId: 'task-session',
        displayName: 'Web Shell task',
        sourceType: 'default',
      },
    ],
  });
  await page.addInitScript(() => {
    window.sessionStorage.setItem('qwen-daemon-token', 'e2e-token');
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  // The WeChat login routes are process-global, so the workspace mock daemon
  // does not serve them. Registered after installMockDaemon so this handler
  // takes precedence; anything else falls through to the shared mock.
  //
  // 日本語
  // WeChat のログイン用ルートはプロセス全体で共通（ワークスペース単位ではない）なので、
  // ワークスペースのモックデーモンは応答しない。installMockDaemon の後に登録するので
  // このハンドラが優先され、それ以外の要求は共通のモックへフォールバックする。
  // 【補足】Playwright の page.route() は後から登録したハンドラが先に評価され、route.fallback() で前のハンドラへ回せる。
  let configured = false;
  let flowStatus: 'waiting' | 'scanned' | 'ready' = 'waiting';
  let revokes = 0;
  let cancels = 0;
  await page.route('**/auth/weixin**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === '/auth/weixin' && method === 'GET') {
      await route.fulfill({
        json: {
          enabled: true,
          configured,
          ...(configured ? { userId: 'wx-user-1' } : {}),
        },
      });
      return;
    }
    if (path === '/auth/weixin/flows' && method === 'POST') {
      flowStatus = 'waiting';
      await route.fulfill({
        status: 201,
        json: {
          id: 'flow-1',
          status: 'waiting',
          qrText: '▄▀▄▀',
          qrcodeUrl: 'https://scan.example/qr-1',
        },
      });
      return;
    }
    if (path === '/auth/weixin/flows/flow-1' && method === 'DELETE') {
      // The panel drops a live flow when the editor closes; the daemon would
      // keep polling the upstream otherwise. Answer it like the real route.
      //
      // 日本語
      // パネルはエディタを閉じるときに進行中のフローを破棄する。そうしないとデーモンが
      // 上流（WeChat 側）へのポーリングを続けてしまう。実際のルートと同じように応答する。
      cancels += 1;
      await route.fulfill({ status: 204 });
      return;
    }
    if (path === '/auth/weixin/flows/flow-1' && method === 'GET') {
      const status = flowStatus;
      if (flowStatus === 'waiting') flowStatus = 'scanned';
      else if (flowStatus === 'scanned') {
        flowStatus = 'ready';
        configured = true;
      }
      await route.fulfill({
        json: {
          id: 'flow-1',
          status,
          ...(status === 'ready' ? {} : { qrText: '▄▀▄▀' }),
        },
      });
      return;
    }
    if (path === '/auth/weixin/revoke' && method === 'POST') {
      revokes += 1;
      configured = false;
      await route.fulfill({ status: 204 });
      return;
    }
    await route.fallback();
  });

  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);

  await page.getByRole('button', { name: 'Channels', exact: true }).click();
  // The platform must be offered at all — before this feature weixin was
  // filtered out of the Web Shell allowlist.
  //
  // 日本語
  // そもそもこのプラットフォームが選択肢に出ていなければならない。この機能以前は、
  // weixin は Web Shell の許可リスト（allowlist）で除外されていた。
  await page.getByRole('button', { name: 'Configure WeChat' }).click();
  const editor = page.getByRole('dialog');
  await expect(
    editor.getByRole('heading', { name: 'Configure WeChat' }),
  ).toBeVisible();

  const panel = editor.getByTestId('weixin-login-panel');
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Not logged in');
  // No credential input: the token comes from the QR login, not the form.
  // （日本語）資格情報の入力欄は無い。トークンはフォームではなく QR ログインから得る。
  await expect(editor.locator('input[type="password"]')).toHaveCount(0);

  await panel.getByRole('button', { name: 'Log in with QR code' }).click();
  await expect(panel.locator('pre')).toHaveText('▄▀▄▀');
  await expect(panel).toContainText('Scan the QR code with WeChat.');
  await expect(panel).toContainText('Scanned. Confirm on your phone.');
  await expect(panel).toContainText('WeChat connected.');
  await expect(panel).toContainText('Logged in');
  await expect(panel).toContainText('User ID: wx-user-1');
  // The QR is gone once the flow is terminal.
  // （日本語）フローが終端状態になったら QR は消える。
  await expect(panel.locator('pre')).toHaveCount(0);

  await panel.getByRole('button', { name: 'Log out' }).click();
  await expect.poll(() => revokes).toBe(1);
  await expect(panel).toContainText('Not logged in');

  // Saving must not require being logged in.
  // （日本語）保存はログイン済みであることを要求してはならない。
  await editor.getByLabel('Instance name').fill('my-weixin');
  await editor.getByRole('button', { name: 'Save' }).click();
  const upserts = () =>
    daemon.requests.filter(
      (request) =>
        request.method === 'PUT' &&
        request.path.endsWith('/channels/my-weixin'),
    );
  await expect.poll(() => upserts().length).toBe(1);
  expect(upserts()[0]?.body).toEqual(
    expect.objectContaining({
      config: expect.objectContaining({
        type: 'weixin',
        groupPolicy: 'disabled',
      }),
    }),
  );
  // Closing the editor drops a *live* flow, never a finished one — cancelling
  // here would delete the retained terminal view for no reason.
  //
  // 日本語
  // エディタを閉じたときに破棄するのは「進行中」のフローだけで、完了済みのものは決して破棄しない。
  // ここでキャンセルすると、保持している終端状態の表示を理由もなく消してしまう。
  expect(cancels).toBe(0);
});

// 【補足】Email チャンネルのテスト:
// 1. 既に設定済みで稼働中の Email インスタンスが一覧に表示されること（以前は許可リストの絞り込みで消えていた不具合の回帰テスト）。
// 2. 設定ダイアログで IMAP ホストやメールアドレス、DM ポリシーは表示されるが、
//    Email では意味を持たないグループ関連の操作（グループポリシー・許可グループ ID 等）は表示されないこと。
test('lists a configured Email channel and hides its inert group controls @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [
        'session_events',
        'permission_vote',
        'session_permission_vote',
        'session_scope_override',
        'session_source_metadata',
        'channel_management',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/qwen-web-shell-e2e',
          displayName: 'Main workspace',
          primary: true,
          trusted: true,
        },
      ],
    },
    channelTypes: [
      {
        type: 'email',
        displayName: 'Email',
        manageable: true,
        fields: [
          {
            key: 'address',
            label: 'address',
            kind: 'string',
            required: true,
            envResolvable: true,
          },
          {
            key: 'imapHost',
            label: 'imapHost',
            kind: 'string',
            required: true,
            envResolvable: true,
          },
          {
            key: 'imapPassword',
            label: 'imapPassword',
            kind: 'secret',
            required: true,
            envResolvable: true,
          },
          {
            key: 'smtpPassword',
            label: 'smtpPassword',
            kind: 'secret',
            required: true,
            envResolvable: true,
          },
          {
            key: 'privatePolicy',
            label: 'Private Policy',
            kind: 'enum',
            required: true,
            default: 'allowlist',
            options: [
              { value: 'disabled', label: 'Disabled' },
              { value: 'allowlist', label: 'Allowlist' },
              { value: 'open', label: 'Open' },
            ],
          },
          {
            key: 'allowedUsers',
            label: 'Allowed Users',
            kind: 'string-list',
          },
          // Injected by the registry because the plugin does not declare it.
          // Email builds every envelope with isGroup:false, so it is inert.
          //
          // 日本語
          // プラグインが宣言していないため、レジストリが自動で注入したフィールド。
          // Email はすべてのメッセージ封筒（envelope）を isGroup:false で作るので、この設定は何の効果も持たない。
          {
            key: 'groupPolicy',
            label: 'Group Policy',
            kind: 'enum',
            required: true,
            default: 'disabled',
            options: [
              { value: 'disabled', label: 'Disabled' },
              { value: 'pairing', label: 'Pairing' },
              { value: 'allowlist', label: 'Allowlist' },
              { value: 'open', label: 'Open' },
            ],
          },
        ],
      },
    ],
    channels: {
      revision: '1',
      instances: {
        'agent-mail': {
          name: 'agent-mail',
          config: {
            type: 'email',
            address: 'agent@example.com',
            imapHost: 'imap.example.com',
            privatePolicy: 'allowlist',
          },
          secrets: {
            imapPassword: { present: true, source: 'environment' },
            smtpPassword: { present: true, source: 'environment' },
          },
          startsWithServe: false,
          runtime: { state: 'connected' },
        },
      },
    },
  });
  await page.addInitScript(() => {
    window.sessionStorage.setItem('qwen-daemon-token', 'e2e-token');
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
    replayCompleteEvent({ sessionId: connection.sessionId }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);

  await page.getByRole('button', { name: 'Channels', exact: true }).click();

  // The instance list filtered on the same allowlist as the picker, so a
  // running Email channel used to be absent from the page entirely.
  //
  // 日本語
  // インスタンス一覧がプラットフォーム選択と同じ許可リストで絞り込まれていたため、
  // 稼働中の Email チャンネルがページにまったく表示されないことがあった。
  await expect(
    page.getByRole('button', { name: 'Edit agent-mail' }),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Configure Email' }).click();
  const editor = page.getByRole('dialog');
  await expect(
    editor.getByRole('heading', { name: 'Configure Email' }),
  ).toBeVisible();
  // Locate by role and accessible name, not by label text: FieldShell appends
  // an aria-hidden "*" to every required label, so the label's text is
  // "IMAP Host*" and an exact getByLabel matches nothing. The accessible name
  // skips aria-hidden content, so an exact role name matches the control.
  //
  // 日本語
  // ラベルの文字列ではなく、ロールとアクセシブルネームで要素を探す。FieldShell は必須項目の
  // ラベルすべてに aria-hidden の "*" を付けるので、ラベル文字列は "IMAP Host*" となり、完全一致の
  // getByLabel では何も見つからない。アクセシブルネームは aria-hidden の内容を含まないので、
  // ロール名の完全一致なら入力欄に一致する。
  await expect(
    editor.getByRole('textbox', { name: 'IMAP Host', exact: true }),
  ).toBeVisible();
  await expect(
    editor.getByRole('textbox', { name: 'Mailbox Address', exact: true }),
  ).toBeVisible();
  await expect(
    editor.getByRole('combobox', {
      name: 'Direct message policy',
      exact: true,
    }),
  ).toBeVisible();
  // Substring name matchers on purpose: an exact matcher would also miss a
  // rendered "Group policy*", letting this guard pass while the control it
  // forbids is on screen. Cover the whole group axis, not just the policy.
  //
  // 日本語
  // 意図的に部分一致の名前指定を使っている。完全一致だと "Group policy*" と描画された場合も
  // 見逃してしまい、禁止すべき操作が画面にあるのにこのチェックが通ってしまう。
  // ポリシーだけでなく、グループに関する項目全体を対象にする。
  await expect(
    editor.getByRole('combobox', { name: /Group policy/ }),
  ).toHaveCount(0);
  await expect(
    editor.getByRole('textbox', { name: /Allowed group IDs/ }),
  ).toHaveCount(0);
  await expect(
    editor.getByRole('combobox', { name: /Who can talk in groups/ }),
  ).toHaveCount(0);
});

// 【補足】送信専用（outbound-only）の Webhook チャンネルを設定・起動・停止する共通シナリオ。
// 下のテストから platform（dingtalk / feishu / wecom / generic）を変えて呼ばれる。
// 1. ページエラーとコンソールエラーを収集し、最後にエラーが 0 件であることを確認する。
// 2. 2 つ目のワークスペース（Notification workspace）を保存先に選び、Webhook URL と署名シークレット
//    （generic は Bearer トークン、wecom は署名無し）を環境変数参照（$XXX_WEBHOOK_URL 形式）で入力して保存。
// 3. generic の場合は「詳細設定」でプライベートネットワーク宛て送信の許可スイッチを操作できる。
// 4. 再編集で何も変えずに保存すると秘密は preserve、Replace/Clear 操作で replace/clear が送られる。
// 5. Start で「Ready to send」になり、Stop で「Not ready」に戻る。送信専用なのでセッションやプロンプトは作られない。
// 6. モバイル幅（390px）でもダイアログが横にはみ出さない。各段階でスクリーンショットを保存する。
async function configureWebhook(
  page: Page,
  testInfo: TestInfo,
  platform: {
    type: 'dingtalk' | 'feishu' | 'wecom' | 'generic';
    displayName: string;
  },
) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  // 【補足】プラットフォームごとの差分をここで決める。`$${...}` はテンプレートリテラル内でリテラルの '$' を
  // 出力するための書き方で、結果は '$DINGTALK_WEBHOOK_URL' のような環境変数参照文字列になる。
  // signed は署名シークレットを持つか（WeCom の Webhook は署名無し）。
  const webhookType = `${platform.type}-webhook`;
  const generic = platform.type === 'generic';
  const platformName = generic ? 'Generic Webhook' : platform.displayName;
  const webhookUrl = `$${platform.type.toUpperCase()}_WEBHOOK_URL`;
  const signingSecret = `$${platform.type.toUpperCase()}_SIGNING_SECRET`;
  const secretKey = generic ? 'bearerToken' : 'signingSecret';
  const secretLabel = generic ? 'Bearer token' : 'Signing secret';
  const config = {
    type: webhookType,
    ...(generic ? { allowPrivateNetwork: true } : {}),
  };
  const signed = platform.type !== 'wecom';
  const primaryWorkspaceCwd = '/tmp/qwen-web-shell-e2e';
  const workspaceCwd = '/tmp/qwen-outbound-webhook-secondary';
  const scenario = createWebShellDaemonScenario({
    channels: { revision: '7', instances: {} },
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'channel_management',
        'channel_delivery',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: primaryWorkspaceCwd,
          displayName: 'Main workspace',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: workspaceCwd,
          displayName: 'Notification workspace',
          primary: false,
          trusted: true,
        },
      ],
    },
    channelTypes: [
      ...(!generic
        ? [
            {
              type: platform.type,
              displayName: platform.displayName,
              manageable: true,
              fields: [],
            },
          ]
        : []),
      {
        type: webhookType,
        displayName: `${platform.displayName} Webhook`,
        manageable: true,
        outboundOnly: true,
        defaultDeliveryTarget: {
          type: 'chat',
          id: 'default',
          label: generic ? 'Configured endpoint' : 'Configured group',
        },
        fields: [
          {
            key: 'webhookUrl',
            label: 'Webhook URL',
            kind: 'secret',
            required: true,
            envResolvable: true,
          },
          ...(signed
            ? [
                {
                  key: secretKey,
                  label: secretLabel,
                  kind: 'secret' as const,
                  envResolvable: true,
                },
              ]
            : []),
          ...(generic
            ? [
                {
                  key: 'allowPrivateNetwork',
                  label: 'Allow local and private endpoints',
                  kind: 'boolean' as const,
                },
              ]
            : []),
        ],
      },
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route('**/workspace/models', (route) =>
    route.fulfill({ json: { models: [] } }),
  );
  await page.addInitScript(() => {
    window.sessionStorage.setItem('qwen-daemon-token', 'e2e-token');
  });
  // 【補足】プライマリワークスペースのチャンネル一覧取得を横取りして回数を数える。チャンネル画面を開いたとき
  // プライマリ側のスナップショットも読まれていること（＝ページが初期化されたこと）の確認に使う。
  let primarySnapshotRequests = 0;
  await page.route(
    (url) =>
      url.pathname ===
      `/workspaces/${encodeURIComponent(primaryWorkspaceCwd)}/channels`,
    async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback();
        return;
      }
      primarySnapshotRequests += 1;
      await route.fulfill({ json: { revision: '1', instances: {} } });
    },
  );
  // 【補足】Start/Stop 要求が「選択した 2 つ目のワークスペース」宛てに送られることを検証しつつ、
  // シナリオのインスタンスの runtime 状態を connected / stopped に書き換えて応答する。
  await page.route(
    /\/workspaces\/[^/]+\/channels\/notices\/(start|stop)$/,
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      expect(path).toMatch(
        new RegExp(
          `^/workspaces/${encodeURIComponent(workspaceCwd)}/channels/notices/(start|stop)$`,
        ),
      );
      const instance = scenario.channels.instances['notices'];
      instance.runtime = {
        state: path.endsWith('/start') ? 'connected' : 'stopped',
      };
      await route.fulfill({ json: { snapshot: scenario.channels, instance } });
    },
  );

  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(page).toHaveTitle('Qwen Code Web chat');
  await expect(page).toHaveURL(new RegExp(`/session/${scenario.sessionId}$`));
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
  await page.getByRole('button', { name: 'Channels', exact: true }).click();
  await expect(
    page.getByTestId(
      `channel-platform-${generic ? webhookType : platform.type}`,
    ),
  ).toBeVisible();
  await expect.poll(() => primarySnapshotRequests).toBeGreaterThan(0);
  if (!generic) {
    await expect(
      page.getByTestId(`channel-platform-${webhookType}`),
    ).toHaveCount(0);
  }
  await page
    .getByRole('button', {
      name: `Configure ${platformName}`,
      exact: true,
    })
    .click();
  // 【補足】generic 以外は、まず接続方式の選択ダイアログ（アプリボット/インテリジェントボット or Webhook 送信専用）が出る。
  // アクセシブルネーム・説明文が正しく付いていることも確認し、Webhook を選ぶ。
  if (!generic) {
    const methodDialog = page.getByRole('dialog');
    const methodTitle = `Choose a ${platform.displayName} connection`;
    await expect(methodDialog).toHaveAccessibleName(methodTitle);
    await expect(methodDialog.getByRole('heading')).toHaveText(methodTitle);
    await expect(methodDialog).toHaveAccessibleDescription(
      `Choose how this Channel connects to ${platform.displayName}.`,
    );
    await expect(
      methodDialog.getByRole('button', {
        name:
          platform.type === 'wecom' ? /^Intelligent bot/ : /^Application bot/,
      }),
    ).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath('outbound-channel-methods.png'),
      animations: 'disabled',
    });
    await methodDialog
      .getByRole('button', { name: /^Webhook \(send only\)/ })
      .click();
  }
  const editor = page.getByRole('dialog');
  await expect(
    editor.getByRole('heading', {
      name: `Configure ${platform.displayName} Webhook`,
    }),
  ).toBeVisible();
  await expect(editor.getByText('Access control', { exact: true })).toHaveCount(
    0,
  );
  await expect(
    editor.getByText('Conversation management', { exact: true }),
  ).toHaveCount(0);
  await expect(editor.getByText('Pairing', { exact: true })).toHaveCount(0);
  await editor.getByLabel('Workspace').click();
  await page.getByRole('option', { name: 'Notification workspace' }).click();
  await expect(editor.getByLabel('Workspace')).toContainText(
    'Notification workspace',
  );
  await editor.getByLabel('Instance name').fill('notices');
  await editor.getByLabel('Webhook URL', { exact: false }).fill(webhookUrl);
  if (signed) {
    await editor.getByLabel(secretLabel, { exact: false }).fill(signingSecret);
  } else {
    await expect(
      editor.getByLabel('Signing secret', { exact: false }),
    ).toHaveCount(0);
    await expect(editor.getByLabel('Bot ID', { exact: false })).toHaveCount(0);
    await expect(editor.getByLabel('Bot Secret', { exact: false })).toHaveCount(
      0,
    );
  }
  if (generic) {
    await expect(
      editor.getByRole('switch', { name: 'Allow local and private endpoints' }),
    ).toHaveCount(0);
    await editor.getByRole('button', { name: 'Advanced settings' }).click();
    const privateNetwork = editor.getByRole('switch', {
      name: 'Allow local and private endpoints',
    });
    await expect(privateNetwork).not.toBeChecked();
    await privateNetwork.check();
    await expect(editor).toContainText(
      'Localhost refers to the Qwen Code daemon host or container.',
    );
    await expect(
      editor.getByRole('button', { name: /send.*test/i }),
    ).toHaveCount(0);
  }
  await page.screenshot({
    path: testInfo.outputPath('outbound-channel-editor.png'),
  });
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(editor).toHaveCount(0);
  // 【補足】初回保存の PUT は選択したワークスペースのパスに送られ、秘密値は replace 操作で送られる。
  const upsert = daemon.requests.find(
    (request) =>
      request.method === 'PUT' && request.path.endsWith('/channels/notices'),
  );
  expect(upsert?.path).toBe(
    `/workspaces/${encodeURIComponent(workspaceCwd)}/channels/notices`,
  );
  expect(upsert?.body).toEqual({
    expectedRevision: '7',
    config,
    secrets: {
      webhookUrl: { operation: 'replace', value: webhookUrl },
      ...(signed
        ? { [secretKey]: { operation: 'replace', value: signingSecret } }
        : {}),
    },
  });
  const card = page
    .locator('[data-slot="card"]')
    .filter({ has: page.getByText('notices', { exact: true }) });
  await card.getByRole('button', { name: 'Edit notices', exact: true }).click();
  await expect(editor.getByLabel('Webhook URL', { exact: false })).toHaveCount(
    0,
  );
  await expect(editor.getByLabel(secretLabel, { exact: false })).toHaveCount(0);
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(editor).toHaveCount(0);
  const updates = () =>
    daemon.requests.filter(
      (request) =>
        request.method === 'PUT' && request.path.endsWith('/channels/notices'),
    );
  expect(updates().at(-1)?.body).toEqual({
    expectedRevision: expect.any(String),
    config,
    secrets: {
      webhookUrl: { operation: 'preserve' },
      ...(signed ? { [secretKey]: { operation: 'preserve' } } : {}),
    },
  });
  await card.getByRole('button', { name: 'Edit notices', exact: true }).click();
  await editor
    .getByRole('button', { name: 'Replace', exact: true })
    .first()
    .click();
  await editor
    .getByLabel('Webhook URL', { exact: false })
    .fill(`${webhookUrl}_V2`);
  if (signed) {
    await editor.getByRole('button', { name: 'Clear', exact: true }).click();
  } else {
    await expect(
      editor.getByRole('button', { name: 'Clear', exact: true }),
    ).toHaveCount(0);
  }
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect(updates().at(-1)?.body).toEqual({
    expectedRevision: expect.any(String),
    config,
    secrets: {
      webhookUrl: { operation: 'replace', value: `${webhookUrl}_V2` },
      ...(signed ? { [secretKey]: { operation: 'clear' } } : {}),
    },
  });
  // 【補足】起動しても送信専用チャンネルなので、セッション作成やプロンプト送信の要求が発生しないことを確認する。
  await card.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(card.getByText('Ready to send', { exact: true })).toBeVisible();
  expect(
    daemon.requests.filter(
      (request) =>
        request.method === 'POST' &&
        /\/session$|\/standalone\/sessions$|\/prompt$/.test(request.path),
    ),
  ).toHaveLength(0);
  await page.screenshot({
    path: testInfo.outputPath('outbound-channel-ready.png'),
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({
    path: testInfo.outputPath('outbound-channel-mobile.png'),
  });
  if (generic) {
    await card
      .getByRole('button', { name: 'Edit notices', exact: true })
      .click();
    const privateNetwork = editor.getByRole('switch', {
      name: 'Allow local and private endpoints',
    });
    await expect(privateNetwork).toBeChecked();
    await privateNetwork.uncheck();
    const width = await editor.evaluate((element) => ({
      client: element.clientWidth,
      scroll: element.scrollWidth,
    }));
    expect(width.scroll).toBeLessThanOrEqual(width.client);
    await page.screenshot({
      path: testInfo.outputPath('generic-webhook-editor-mobile.png'),
    });
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(editor).toHaveCount(0);
    expect(updates().at(-1)?.body).toMatchObject({
      config: { type: webhookType, allowPrivateNetwork: false },
      secrets: {
        webhookUrl: { operation: 'preserve' },
        bearerToken: { operation: 'clear' },
      },
    });
  }
  await card.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(
    card.getByText('Not ready to send notifications.', { exact: true }),
  ).toBeVisible();
  await expect(card.getByText('Ready to send', { exact: true })).toHaveCount(0);
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
  expect(errors).toEqual([]);
}

// 【補足】Generic Webhook（任意の HTTP エンドポイント）での共通シナリオ実行。
test('configures a Generic Webhook endpoint and preserves secrets in the selected workspace @smoke', async ({
  page,
}, testInfo) => {
  await configureWebhook(page, testInfo, {
    type: 'generic',
    displayName: 'Generic',
  });
});

// 【補足】DingTalk / Feishu / WeCom の各プラットフォームの Webhook 方式で共通シナリオを実行するパラメータ化テスト。
for (const platform of [
  { type: 'dingtalk', displayName: 'DingTalk' },
  { type: 'feishu', displayName: 'Feishu' },
  { type: 'wecom', displayName: 'WeCom' },
] as const) {
  test(`configures and starts a ${platform.displayName} webhook method in the selected workspace`, async ({
    page,
  }, testInfo) => {
    await configureWebhook(page, testInfo, platform);
  });
}
