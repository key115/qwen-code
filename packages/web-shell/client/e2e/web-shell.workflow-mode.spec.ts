/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page } from '@playwright/test';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';
import { gotoEmptyMobileWelcomeHarness } from './utils/emptyMobileComposer';

// 【補足】このファイルの役割: 入力欄「+」メニューの Workflow モードトグルと、ツールバーの
// Workflow チップを、モックデーモン相手に検証する Playwright E2E テスト（デスクトップ中心）。
// Workflow モードはセッション単位の設定（configOption id: workflow_mode）で、UI は
// POST /session/<id>/config-option で変更を要求し、デーモンからの config_option_update
// （SSE のライブ通知）や /context の取得結果で状態を同期する。
// 特に「競合状態（race condition）」の扱いを重点的に検証している:
// - 古い /context 応答や遅れて届いた ACK（変更要求への応答）が、より新しいライブ通知を上書きしないこと。
// - セッションを A→B→A と切り替えたとき、A の古い ACK が新しい A の表示を書き換えないこと。
// - 分割表示（split pane）の各ペインが自分のセッションの設定だけを読み書きすること。
// 実デーモンでの検証は ./web-shell.workflow-mode.runtime.spec.ts、モバイルは .mobile.spec.ts。

// 【補足】workflow_mode の configOption を作る。requested はユーザーが要求した値（on/off）、
// available は現在ワークフロー機能が使えるか。effective（実際に効いているか）は両方が true のときだけ true。
// `...(cond ? {...} : {})` は条件付きでプロパティを追加するスプレッドの定番パターン。
const workflowOption = (requested = false, available = true) => ({
  id: 'workflow_mode',
  name: 'Workflow mode',
  type: 'select',
  currentValue: requested ? 'on' : 'off',
  options: [
    { value: 'off', name: 'Off' },
    { value: 'on', name: 'On' },
  ],
  _meta: {
    'qwen.workflowMode': {
      available,
      effective: requested && available,
      ...(!available ? { reason: 'workflow_unavailable' } : {}),
    },
  },
});

// 【補足】推論の強さ（reasoning effort）の configOption。Workflow の切替が他の設定を
// 巻き添えで書き換えないことを確かめるために一緒に置く。
const reasoningOption = (currentValue = 'medium') => ({
  id: 'reasoning_effort',
  name: 'Reasoning effort',
  type: 'select',
  currentValue,
  options: [
    { value: 'low', name: 'Low' },
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
  ],
  _meta: {
    'qwenCode/reasoning': {
      defaultEffort: 'medium',
      thinkingMandatory: true,
    },
  },
});

// 【補足】release() が呼ばれるまで解決しない Promise。モック応答を意図的に保留し、
// 「応答が遅れて届く」順序をテストで再現するために使う。
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

// 【補足】「+」メニューを（閉じていれば）開き、Workflow トグル行の Locator を返す。
// トグルをクリックするとメニューは閉じるので、状態確認のたびにこれで開き直す。
async function modeSwitch(page: Page) {
  const trigger = page.getByTestId('composer-add-menu-trigger');
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') {
    await trigger.click();
  }
  return page.getByTestId('composer-add-menu-workflow');
}

// 【補足】シナリオの現在の configOptions をそのまま載せた config_option_update イベントを作る。
// structuredClone で深いコピーを取り、後でシナリオを書き換えても送信済みイベントが変わらないようにする。
// wrapped=false なら data に sessionId を付けない旧形式（直接 update を入れる）で送る。
function configUpdate(
  scenario: WebShellDaemonScenario,
  id: number,
  wrapped = true,
): DaemonEvent {
  const update = {
    sessionUpdate: 'config_option_update',
    configOptions: structuredClone(scenario.state.configOptions),
  };
  return {
    v: 1,
    id,
    type: 'session_update',
    originatorClientId: scenario.clientId,
    data: wrapped ? { sessionId: scenario.sessionId, update } : update,
  };
}

// 【補足】セッション画面を開いて SSE 接続と履歴再生完了まで進め、入力欄が表示され、
// 「+」メニューはまだ閉じている状態にする共通処理。
async function openSession(
  page: Page,
  daemon: MockDaemonController,
  sessionId = daemon.scenario.sessionId,
) {
  await page.goto(`/session/${sessionId}`);
  await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(replayCompleteEvent({ sessionId }));
  await expect(page.locator('[data-web-shell-composer-editor]')).toBeVisible();
  await expect(page.getByTestId('composer-add-menu-workflow')).toHaveCount(0);
}

// 【補足】まだセッションが無い新規チャット画面では、トグルは無効の案内表示だけで、
// 状態確認のためにセッションを作ったり（POST /session）設定を書いたりしないことを確認する。
test('keeps new-chat Workflow informational without creating a session @smoke', async ({
  page,
  baseURL,
}) => {
  const daemon = await installMockDaemon(page, createWebShellDaemonScenario(), {
    baseURL,
  });
  await gotoEmptyMobileWelcomeHarness(page);
  const row = await modeSwitch(page);
  await expect(row).toBeDisabled();
  await expect(row).toContainText(
    'Create or resume a session to check availability.',
  );
  expect(daemon.configOptionRequests()).toHaveLength(0);
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(
    daemon.requests.filter(
      (request) => request.method === 'POST' && request.path === '/session',
    ),
  ).toHaveLength(0);
});

// 【補足】手順:
// 1. キーボード（Space）でオン → config-option 要求は workflow_mode=on の 1 件だけ、推論設定は不変。
// 2. モデルボタンから推論強度を low に変更（persist: true 付き）してもトグルはオンのまま。
// 3. メッセージを送信してターン実行中（busy）にしても、トグルは操作でき、オフにできる。
//    このとき実行中のターンをキャンセル（/cancel）しない。推論設定 low も保たれる。
test('toggles only session Workflow, remains usable while busy, and preserves effort @smoke', async ({
  page,
  baseURL,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    state: { configOptions: [workflowOption(), reasoningOption()] },
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await openSession(page, daemon);
  const toggle = await modeSwitch(page);
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  await toggle.focus();
  await page.keyboard.press('Space');
  await expect(toggle).toBeHidden();
  await modeSwitch(page);
  await expect(toggle).toBeChecked();
  expect(daemon.configOptionRequests().map((request) => request.body)).toEqual([
    { configId: 'workflow_mode', value: 'on' },
  ]);
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(scenario.state.configOptions).toContainEqual(reasoningOption());

  await page.keyboard.press('Escape');

  await expect(page.getByTestId('composer-add-menu-workflow')).toBeHidden();
  await page.locator('[data-web-shell-model-button]').click();
  await page.locator('[data-web-shell-effort="low"]').click();
  await expect.poll(() => daemon.configOptionRequests().length).toBe(2);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('composer-add-menu-workflow')).toBeHidden();
  await expect(await modeSwitch(page)).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('composer-add-menu-workflow')).toBeHidden();
  expect(daemon.configOptionRequests()[1]?.body).toEqual({
    configId: 'reasoning_effort',
    value: 'low',
    persist: true,
  });
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.fill('DW04B busy fixture');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await modeSwitch(page);
  await expect(toggle).toBeEnabled();
  await toggle.click();
  await expect(toggle).toBeHidden();
  await modeSwitch(page);
  await expect(toggle).not.toBeChecked();
  expect(daemon.configOptionRequests()[2]?.body).toEqual({
    configId: 'workflow_mode',
    value: 'off',
  });
  expect(scenario.state.configOptions).toContainEqual(reasoningOption('low'));
  expect(daemon.promptRequests()).toHaveLength(1);
  expect(
    daemon.requests.filter((request) => /\/cancel$/.test(request.path)),
  ).toHaveLength(0);
  await page.screenshot({ path: testInfo.outputPath('workflow-busy-off.png') });
});

// 【補足】要求はオンだが利用不可（available: false）のとき、トグルはオン表示のまま操作可能で、
// 「オンだが利用不可」の説明（支援技術向けの accessible description と 1 行の要約）を出す。
// オフにすると再オンはできなくなる（無効化）。さらにデーモンが workflow_mode 自体を
// configOptions から外した（非対応になった）ら、トグル行そのものが消えることを確認する。
test('preserves requested on when unavailable, permits off, and clears omitted support @smoke', async ({
  page,
  baseURL,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    state: { configOptions: [workflowOption(true, false)] },
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await openSession(page, daemon);
  const toggle = await modeSwitch(page);
  await expect(toggle).toBeChecked();
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveAccessibleDescription(
    /Workflow mode is on, but currently unavailable\./,
  );
  const summary = toggle.locator('[data-workflow-summary]');
  await expect(summary).toHaveText('On, but unavailable now');
  const summaryBounds = await summary.boundingBox();
  expect(summaryBounds).not.toBeNull();
  expect(summaryBounds!.height).toBeLessThanOrEqual(17);
  await page.screenshot({
    path: testInfo.outputPath('workflow-unavailable-on.png'),
  });
  await toggle.click();
  await expect(toggle).toBeHidden();
  await modeSwitch(page);
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeDisabled();
  scenario.state.configOptions = [];
  await daemon.sendEvent(configUpdate(scenario, 1, false));
  await expect(page.getByTestId('composer-add-menu-workflow')).toHaveCount(0);
  expect(daemon.configOptionRequests().map((request) => request.body)).toEqual([
    { configId: 'workflow_mode', value: 'off' },
  ]);
});

// 【補足】モードをオンにすると入力欄ツールバーに Workflow チップ（押下状態）が現れ、
// ツールチップに「クリックでオフ」と出て、クリックするとオフ要求を送りチップが消えることを確認する。
test('shows a dismissible toolbar chip while Workflow is requested @smoke', async ({
  page,
  baseURL,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    state: { configOptions: [workflowOption()] },
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await openSession(page, daemon);
  const chip = page.locator('[data-web-shell-workflow-chip]');
  await expect(chip).toHaveCount(0);
  await (await modeSwitch(page)).click();
  await expect(chip).toBeVisible();
  await expect(chip).toHaveAttribute('aria-pressed', 'true');
  await expect(chip).not.toHaveAttribute('data-unavailable', /.*/);
  await chip.hover();
  await expect(page.getByRole('tooltip')).toContainText('Click to turn off.');
  await page.screenshot({ path: testInfo.outputPath('workflow-chip-on.png') });

  await chip.click();
  await expect(chip).toHaveCount(0);
  expect(daemon.configOptionRequests().map((request) => request.body)).toEqual([
    { configId: 'workflow_mode', value: 'on' },
    { configId: 'workflow_mode', value: 'off' },
  ]);
  expect(daemon.promptRequests()).toHaveLength(0);
});

// 【補足】要求オンだが利用不可の場合、チップに data-unavailable 属性と説明が付き、
// クリックでオフにできることを確認する。
test('marks the chip while the requested mode is unavailable', async ({
  page,
  baseURL,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    state: { configOptions: [workflowOption(true, false)] },
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await openSession(page, daemon);
  const chip = page.locator('[data-web-shell-workflow-chip]');
  await expect(chip).toHaveAttribute('data-unavailable', '');
  await expect(chip).toHaveAccessibleDescription(
    /Workflow mode is on, but currently unavailable\./,
  );
  await page.screenshot({
    path: testInfo.outputPath('workflow-chip-unavailable.png'),
  });
  await chip.click();
  await expect(chip).toHaveCount(0);
  expect(daemon.configOptionRequests().map((request) => request.body)).toEqual([
    { configId: 'workflow_mode', value: 'off' },
  ]);
});

// 【補足】競合状態のテスト: 「既に送信中の /context 取得の応答（古い状態）」と
// 「その後に届いたライブの config 通知（新しい状態）」では、後者が勝つべき。
// 1. settings_reloaded イベントで UI に /context を再取得させ、その応答を保留する（中身は off の旧状態）。
// 2. 保留中にライブ通知でオンを届け、トグルがオンになる。
// 3. 保留を解放して古い応答を届け、2 フレーム（requestAnimationFrame 2 回）待って描画を確定させても、
//    オンのまま（古い応答で巻き戻らない）であることを確認する。
test('a live config push beats an already pending context response', async ({
  page,
  baseURL,
}) => {
  const scenario = createWebShellDaemonScenario({
    state: { configOptions: [workflowOption()] },
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await openSession(page, daemon);
  await expect(await modeSwitch(page)).toBeEnabled();
  const readStarted = barrier();
  const releaseRead = barrier();
  const delivered = barrier();
  let holdNextRead = true;
  await page.route('**/session/*/context', async (route) => {
    if (!holdNextRead) return route.fallback();
    holdNextRead = false;
    const oldState = structuredClone(scenario.state);
    readStarted.release();
    await releaseRead.promise;
    await route.fulfill({
      json: {
        v: 1,
        sessionId: scenario.sessionId,
        workspaceCwd: scenario.workspaceCwd,
        state: oldState,
      },
    });
    delivered.release();
  });
  try {
    await daemon.sendEvent({
      v: 1,
      id: 1,
      type: 'settings_reloaded',
      data: { workspaceCwd: scenario.workspaceCwd },
    });
    await readStarted.promise;
    scenario.state.configOptions = [workflowOption(true)];
    await daemon.sendEvent(configUpdate(scenario, 2));
    await expect(await modeSwitch(page)).toBeChecked();
    const response = page.waitForResponse('**/session/*/context');
    releaseRead.release();
    await delivered.promise;
    await (await response).finished();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect(await modeSwitch(page)).toBeChecked();
    expect(daemon.configOptionRequests()).toHaveLength(0);
  } finally {
    releaseRead.release();
  }
});

// 【補足】競合状態のテスト（成功 / 拒否の 2 通り）: 自分のオン要求の ACK が保留中に、
// 他クライアント由来のライブ通知でオン→オフと変わった場合、後から届いた ACK（成功でオンを返す、
// または 403 拒否）が最新のオフ状態を巻き戻さないことを確認する。
// 要求中はトグルが無効化され、ACK 受信後に再び操作可能になる。
for (const outcome of ['success', 'rejected'] as const) {
  test(`a late ${outcome} mode ACK cannot reverse a newer remote push`, async ({
    page,
    baseURL,
  }) => {
    const scenario = createWebShellDaemonScenario({
      state: { configOptions: [workflowOption()] },
    });
    const daemon = await installMockDaemon(page, scenario, { baseURL });
    await openSession(page, daemon);
    await expect(await modeSwitch(page)).toBeEnabled();
    const ackStarted = barrier();
    const releaseAck = barrier();
    const delivered = barrier();
    const writes: unknown[] = [];
    await page.route('**/session/*/config-option', async (route) => {
      writes.push(route.request().postDataJSON());
      ackStarted.release();
      await releaseAck.promise;
      await route.fulfill({
        status: outcome === 'success' ? 200 : 403,
        json:
          outcome === 'success'
            ? { configOptions: [workflowOption(true)], persisted: true }
            : { error: 'Workflow update rejected by owner' },
      });
      delivered.release();
    });
    try {
      await (await modeSwitch(page)).click();
      await expect(page.getByTestId('composer-add-menu-workflow')).toBeHidden();
      await ackStarted.promise;
      await expect(await modeSwitch(page)).toBeDisabled();
      scenario.state.configOptions = [workflowOption(true)];
      await daemon.sendEvent(configUpdate(scenario, 1));
      await expect(await modeSwitch(page)).toBeChecked();
      scenario.state.configOptions = [workflowOption()];
      await daemon.sendEvent(configUpdate(scenario, 2));
      await expect(await modeSwitch(page)).not.toBeChecked();
      releaseAck.release();
      await delivered.promise;
      await expect(await modeSwitch(page)).toBeEnabled();
      await expect(await modeSwitch(page)).not.toBeChecked();
      expect(writes).toEqual([{ configId: 'workflow_mode', value: 'on' }]);
      expect(daemon.promptRequests()).toHaveLength(0);
    } finally {
      releaseAck.release();
    }
  });
}

// 【補足】ACK に configOptions が含まれない（persisted: true だけ）場合でも、UI は成功とみなし、
// デーモンから現在の状態を読み直してオン表示にすることを確認する（古いデーモン応答形式への互換）。
test('accepts a successful ACK without configOptions and reads the current owner state', async ({
  page,
  baseURL,
}) => {
  const scenario = createWebShellDaemonScenario({
    state: { configOptions: [workflowOption()] },
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await openSession(page, daemon);
  let writes = 0;
  await page.route('**/session/*/config-option', async (route) => {
    writes += 1;
    expect(route.request().postDataJSON()).toEqual({
      configId: 'workflow_mode',
      value: 'on',
    });
    scenario.state.configOptions = [workflowOption(true)];
    await route.fulfill({ json: { persisted: true } });
  });
  await expect(await modeSwitch(page)).toBeEnabled();
  await (await modeSwitch(page)).click();
  await expect(page.getByTestId('composer-add-menu-workflow')).toBeHidden();
  await expect(await modeSwitch(page)).toBeChecked();
  await expect(await modeSwitch(page)).toBeEnabled();
  expect(writes).toBe(1);
  expect(daemon.promptRequests()).toHaveLength(0);
});

// 【補足】SSE 再接続時の整合（reconcile）のテスト。
// 1. オン状態で config 通知と session_snapshot（configOptions を含まないスナップショット）を受けても、
//    「configOptions が無い＝非対応」と誤解して消したり（synthetic omission）しない。
// 2. SSE を切断・再接続し、再生（replay）で過去の config 通知（id 1, 中身はオフ）が届いても、
//    その履歴上の値を現在値として採用しない。現在の所有者（owner）側の状態（オン）が維持される。
// 3. この間 UI から設定書き込みは発生しない。
test('reconciles after reconnect without installing historical mode or synthetic omission', async ({
  page,
  baseURL,
}) => {
  const scenario = createWebShellDaemonScenario({
    state: { configOptions: [workflowOption(true)] },
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await openSession(page, daemon);
  await expect(await modeSwitch(page)).toBeChecked();
  await daemon.sendEvent(configUpdate(scenario, 1));
  await daemon.sendEvent({
    v: 1,
    id: 2,
    type: 'session_snapshot',
    data: {
      sessionId: scenario.sessionId,
      currentModelId: scenario.currentModel,
    },
  });
  await expect(await modeSwitch(page)).toBeChecked();
  await daemon.sse.close();
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent({
    ...configUpdate(scenario, 1),
    data: {
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [workflowOption()],
      },
    },
  });
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId }),
  );
  await expect(await modeSwitch(page)).toBeEnabled();
  await expect(await modeSwitch(page)).toBeChecked();
  expect(daemon.configOptionRequests()).toHaveLength(0);
});

// 【補足】セッション切替をまたぐ古い ACK の隔離テスト。
// 1. セッション A でオン要求を送り、その ACK を保留する。
// 2. サイドバーで B に移り、B でオンにする（B の ACK は即時）。
// 3. A のデーモン側の値をオフに戻してから A に再接続（新しいアタッチ）→ オフ表示。
// 4. 保留していた A の古い ACK（オンを返す）を解放しても、新しい A の表示はオフのまま。
// values は各セッションの「デーモン側の真の値」で、/context と config-option のモックが共有する。
test('isolates an old mode ACK across A to B to a new A attachment', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const scenario = createWebShellDaemonScenario({
    sessionId: 'workflow-a',
    displayName: 'Workflow session A',
    state: { configOptions: [workflowOption()] },
  });
  scenario.sessions.push({
    ...scenario.sessions[0]!,
    sessionId: 'workflow-b',
    displayName: 'Workflow session B',
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  const values = new Map([
    ['workflow-a', false],
    ['workflow-b', false],
  ]);
  await page.route('**/session/*/context', (route) => {
    const sessionId = new URL(route.request().url()).pathname.split('/')[2]!;
    return route.fulfill({
      json: {
        v: 1,
        sessionId,
        workspaceCwd: scenario.workspaceCwd,
        state: {
          ...scenario.state,
          configOptions: [workflowOption(values.get(sessionId))],
        },
      },
    });
  });
  await openSession(page, daemon);
  await expect(await modeSwitch(page)).toBeEnabled();
  const started = barrier();
  const release = barrier();
  const writes: Array<{ sessionId: string; body: unknown }> = [];
  await page.route('**/session/*/config-option', async (route) => {
    const sessionId = new URL(route.request().url()).pathname.split('/')[2]!;
    const body = route.request().postDataJSON();
    writes.push({ sessionId, body });
    values.set(sessionId, body.value === 'on');
    if (sessionId === 'workflow-a') {
      started.release();
      await release.promise;
    }
    await route.fulfill({
      json: { configOptions: [workflowOption(true)], persisted: true },
    });
  });
  const sidebar = page.locator('[data-sidebar-shell]');
  try {
    await (await modeSwitch(page)).click();
    await expect(page.getByTestId('composer-add-menu-workflow')).toBeHidden();
    await started.promise;
    await sidebar.getByText('Workflow session B', { exact: true }).click();
    await expect(page.getByTestId('composer-add-menu-workflow')).toBeHidden();
    await daemon.sse.waitForConnection('workflow-b');
    await daemon.sendEvent(replayCompleteEvent({ sessionId: 'workflow-b' }));
    await expect(await modeSwitch(page)).toBeEnabled();
    await expect(await modeSwitch(page)).not.toBeChecked();
    await (await modeSwitch(page)).click();
    await expect(page.getByTestId('composer-add-menu-workflow')).toBeHidden();
    await expect(await modeSwitch(page)).toBeChecked();
    values.set('workflow-a', false);
    await sidebar.getByText('Workflow session A', { exact: true }).click();
    await expect(page.getByTestId('composer-add-menu-workflow')).toBeHidden();
    await daemon.sse.waitForConnection('workflow-a');
    await daemon.sendEvent(replayCompleteEvent({ sessionId: 'workflow-a' }));
    await expect(await modeSwitch(page)).toBeEnabled();
    await expect(await modeSwitch(page)).not.toBeChecked();
    const ack = page.waitForResponse('**/session/workflow-a/config-option');
    release.release();
    const response = await ack;
    expect(response.status()).toBe(200);
    await response.finished();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect(await modeSwitch(page)).not.toBeChecked();
    await expect(await modeSwitch(page)).toBeEnabled();
    expect(writes).toEqual([
      {
        sessionId: 'workflow-a',
        body: { configId: 'workflow_mode', value: 'on' },
      },
      {
        sessionId: 'workflow-b',
        body: { configId: 'workflow_mode', value: 'on' },
      },
    ]);
    expect(daemon.promptRequests()).toHaveLength(0);
  } finally {
    release.release();
  }
});

// 【補足】?split=left,right で 2 つのセッションを左右に並べた分割表示で、各ペインの「+」メニューが
// 自分のセッションの値を表示し（右はオン、左はオフ）、左でオンにしても書き込みは左セッションにだけ
// 送られ、右の表示は影響を受けないことを確認する。
test('split panes read and write their own Workflow owner', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const scenario = createWebShellDaemonScenario({
    sessionId: 'workflow-left',
    state: { configOptions: [workflowOption()] },
  });
  scenario.sessions.push({
    ...scenario.sessions[0]!,
    sessionId: 'workflow-right',
    displayName: 'Workflow right',
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  const values = new Map([
    ['workflow-left', false],
    ['workflow-right', true],
  ]);
  await page.route('**/session/*/context', (route) => {
    const sessionId = new URL(route.request().url()).pathname.split('/')[2]!;
    return route.fulfill({
      json: {
        v: 1,
        sessionId,
        workspaceCwd: scenario.workspaceCwd,
        state: {
          ...scenario.state,
          configOptions: [workflowOption(values.get(sessionId))],
        },
      },
    });
  });
  const writes: string[] = [];
  await page.route('**/session/*/config-option', (route) => {
    const sessionId = new URL(route.request().url()).pathname.split('/')[2]!;
    expect(route.request().postDataJSON()).toEqual({
      configId: 'workflow_mode',
      value: 'on',
    });
    values.set(sessionId, true);
    writes.push(sessionId);
    return route.fulfill({
      json: { configOptions: [workflowOption(true)], persisted: true },
    });
  });
  await page.goto('/?split=workflow-left,workflow-right');
  for (const sessionId of values.keys()) {
    await daemon.sse.waitForConnection(sessionId);
    await daemon.sendEvent(replayCompleteEvent({ sessionId }));
  }
  const leftTrigger = page
    .locator('[data-pane-session-id="workflow-left"]')
    .getByTestId('composer-add-menu-trigger');
  const rightTrigger = page
    .locator('[data-pane-session-id="workflow-right"]')
    .getByTestId('composer-add-menu-trigger');
  const row = page.getByTestId('composer-add-menu-workflow');
  await rightTrigger.click();
  await expect(row).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('composer-add-menu-workflow')).toBeHidden();
  await leftTrigger.click();
  await expect(row).toBeEnabled();
  await expect(row).not.toBeChecked();
  await row.click();
  await expect(row).toBeHidden();
  await leftTrigger.click();
  await expect(row).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('composer-add-menu-workflow')).toBeHidden();
  await rightTrigger.click();
  await expect(row).toBeChecked();
  expect(writes).toEqual(['workflow-left']);
  expect(daemon.promptRequests()).toHaveLength(0);
});
