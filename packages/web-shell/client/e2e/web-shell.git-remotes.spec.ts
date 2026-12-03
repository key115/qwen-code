/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page } from '@playwright/test';
import {
  installMockDaemon,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';
import { createGitWorkspaceScenario } from './utils/gitScenario';

// 【補足】このファイルの役割: ブランチピッカー内の「リモート管理（Manage remotes）」パネルの E2E テスト。
// git remote の一覧表示・追加（POST .../git/remote）・削除（POST .../git/remote/remove、2 回クリック確認）・
// 重複追加エラー表示・名前/URL 検索・多数行時のレイアウト（ポップオーバーの表示領域からはみ出さない）を検証する。
// デーモンは ./utils/mockDaemon のモックで、scenario.gitRemotes がリモート一覧として返る。
//
// 【補足】セッション画面を開き、環境パネルのブランチ行をクリックしてブランチピッカー（ポップオーバー）を開く。
async function openBranchPicker(page: Page, scenario: WebShellDaemonScenario) {
  // Post-#11700 the branch picker's trigger in the session view is the
  // environment panel's branch row (the composer chip only renders in
  // layouts this harness does not produce), same route the visual spec uses.
  // 日本語
  // #11700 以降、セッション画面でブランチピッカーを開くトリガーは環境パネルのブランチ行になった
  // （コンポーザーのチップは、このハーネスが作らないレイアウトでしか描画されない）。ビジュアル spec と同じ経路。
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(page.locator('[data-web-shell-composer]')).toBeVisible({
    timeout: 10_000,
  });
  await page.locator('[data-web-shell-environment-toggle]').click();
  const environment = page.getByTestId('environment-panel');
  await expect(environment).toBeVisible();
  const branchRow = environment.getByRole('button', {
    name: scenario.gitStatus?.branch ?? 'main',
    exact: true,
  });
  await expect(branchRow).toBeVisible({ timeout: 10_000 });
  await branchRow.click();
  const popover = page.locator('[data-slot="popover-content"]');
  await expect(popover).toBeVisible({ timeout: 5_000 });
  return popover;
}

// 【補足】ブランチピッカーから「リモート管理」パネルに切り替える（戻るボタンが出たら切り替え完了）。
async function openRemotesPanel(page: Page, scenario: WebShellDaemonScenario) {
  const popover = await openBranchPicker(page, scenario);
  await popover.locator('[data-testid="branch-picker-manage-remotes"]').click();
  await expect(popover.locator('[data-testid="remotes-back"]')).toBeVisible();
  return popover;
}

// 【補足】/workspaces/:id/git/remote... への要求のうち、パスの末尾が suffix のものを取り出す。
function remoteRequests(daemon: MockDaemonController, suffix: string) {
  return daemon.requests.filter(
    (r) =>
      /^\/workspaces\/.+\/git\/remote/.test(r.path) && r.path.endsWith(suffix),
  );
}

// 【補足】一覧 → 追加 → 削除（2 段階確認）→ 戻る、の基本操作と、送信される要求の body を検証する。
test('git picker manages remotes: list, add, remove @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createGitWorkspaceScenario();
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const popover = await openRemotesPanel(page, scenario);

  // The default fixture lists origin with its URL.
  // 既定のフィクスチャでは origin とその URL が一覧に出る。
  const originRow = popover.locator('[data-testid="remote-remove-origin"]');
  await expect(originRow).toBeVisible();
  await expect(popover.getByText('https://example.com/o/r.git')).toBeVisible();

  // Add a remote; the mock answers with the fresh list.
  // リモートを追加する。モックは更新後の一覧を返す。
  await popover.locator('[data-testid="remote-add-name"]').fill('fork');
  await popover
    .locator('[data-testid="remote-add-url"]')
    .fill('https://example.com/f/r.git');
  await popover.locator('[data-testid="remote-add-submit"]').click();
  await expect(
    popover.locator('[data-testid="remote-remove-fork"]'),
  ).toBeVisible();
  await expect(popover.getByText('Added remote fork')).toBeVisible();

  const adds = remoteRequests(daemon, '/git/remote');
  expect(adds).toHaveLength(1);
  expect(adds[0]!.method).toBe('POST');
  expect(adds[0]!.body).toEqual({
    name: 'fork',
    url: 'https://example.com/f/r.git',
  });

  // Remove uses a two-click confirm: the first click only arms the button.
  // 削除は 2 回クリックで確定する: 1 回目のクリックはボタンを確認待ち状態にするだけ。
  await originRow.click();
  // Armed-state witness: the row button flips to the confirm label with
  // no remove request yet — a single-click regression fails HERE, not
  // as a click timeout on the second click.
  // 確認待ち状態の証拠: 行のボタンが「Confirm」表示に変わり、削除要求はまだ送られていない。
  // 1 回クリックで削除してしまう回帰が起きたら、2 回目のクリックのタイムアウトではなく「ここ」で失敗する
  // （失敗原因が分かりやすい）。
  await expect(originRow).toHaveText('Confirm');
  expect(remoteRequests(daemon, '/git/remote/remove')).toHaveLength(0);
  await originRow.click();
  await expect(originRow).toHaveCount(0);
  await expect(popover.getByText('Removed remote origin')).toBeVisible();

  const removes = remoteRequests(daemon, '/git/remote/remove');
  expect(removes).toHaveLength(1);
  expect(removes[0]!.body).toEqual({ name: 'origin' });

  // Back returns to the branch listing.
  // 戻るとブランチ一覧に戻る。
  await popover.locator('[data-testid="remotes-back"]').click();
  await expect(popover.getByText('Update Project')).toBeVisible();
});

// 【補足】既存名（origin）で追加した時、git のエラー文言をそのまま表示し、一覧は変わらず、
// フォーカスが追加ボタンに戻ることを検証する。モックは重複名に対して git と同じエラーを返す。
test('remotes panel surfaces a duplicate add as an error', async ({
  page,
}, testInfo) => {
  const scenario = createGitWorkspaceScenario();
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const popover = await openRemotesPanel(page, scenario);

  await popover.locator('[data-testid="remote-add-name"]').fill('origin');
  await popover
    .locator('[data-testid="remote-add-url"]')
    .fill('https://example.com/other.git');
  // Submit from the focused BUTTON (mouse or Tab+Enter): the in-flight
  // disable blurs it, and the restore must put focus back on it.
  // フォーカスのある「ボタン」から送信する（マウス、または Tab+Enter 相当）。送信中はボタンが無効化されて
  // フォーカスが外れるので、元に戻す時にフォーカスもボタンへ戻さなければならない。
  // 【補足】キーボード利用者が続けて操作できるようにするためのアクセシビリティ要件。
  await popover.locator('[data-testid="remote-add-submit"]').focus();
  await page.keyboard.press('Enter');

  await expect(
    popover.getByText('error: remote origin already exists.'),
  ).toBeVisible();
  // The failed add changed nothing: still exactly one remote row.
  // 失敗した追加では何も変わらない: リモートの行は 1 行のまま。
  await expect(popover.locator('[data-testid="remote-row"]')).toHaveCount(1);
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          (document.activeElement as HTMLElement | null)?.dataset?.['testid'] ??
          null,
      ),
    )
    .toBe('remote-add-submit');
});

// 【補足】検索欄がリモート名だけでなく URL の部分文字列でも絞り込むことを検証する。
test('remotes panel search filters by name and URL', async ({
  page,
}, testInfo) => {
  const scenario = createGitWorkspaceScenario({
    gitStatus: {
      v: 2,
      workspaceCwd: '/tmp/qwen-web-shell-e2e',
      branch: 'feat/x',
    },
    gitRemotes: [
      {
        name: 'origin',
        fetchUrl: 'https://example.com/o/r.git',
        pushUrl: 'https://example.com/o/r.git',
        extraFetchUrls: 0,
        extraPushUrls: 0,
        promisor: false,
        customRefspec: false,
        otherSettings: 0,
      },
      {
        name: 'upstream',
        fetchUrl: 'git@example.com:u/r.git',
        pushUrl: 'git@example.com:u/r.git',
        extraFetchUrls: 0,
        extraPushUrls: 0,
        promisor: false,
        customRefspec: false,
        otherSettings: 0,
      },
    ],
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const popover = await openRemotesPanel(page, scenario);
  await expect(popover.locator('[data-testid="remote-row"]')).toHaveCount(2);

  await popover.locator('[data-testid="remotes-search"]').fill('upstream');
  await expect(popover.locator('[data-testid="remote-row"]')).toHaveCount(1);
  await expect(popover.getByText('upstream')).toBeVisible();

  // A URL substring matches too.
  // URL の部分文字列でも一致する。
  await popover.locator('[data-testid="remotes-search"]').fill('o/r.git');
  await expect(popover.locator('[data-testid="remote-row"]')).toHaveCount(1);
  await expect(popover.getByText('origin')).toBeVisible();
});

// 【補足】追加フォーム（名前・URL 入力と Add ボタン）がポップオーバーの表示領域（clip）の右端からはみ出さず、1 行に収まることを検証する。
test('the add form fits inside the popover clip', async ({
  page,
}, testInfo) => {
  const scenario = createGitWorkspaceScenario();
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const popover = await openRemotesPanel(page, scenario);
  // Geometry, not fill()/click(): Playwright scrolls the overflow container
  // into place before interacting, so an off-clip Add button still passes a
  // click-based assertion.
  // fill()/click() ではなく座標（ジオメトリ）で確認する: Playwright は操作前にオーバーフローした
  // コンテナをスクロールして要素を表示させるため、表示領域外にはみ出した Add ボタンでも
  // クリックベースの検証は通ってしまう。
  const form = popover.locator('[data-testid="remote-add-form"]');
  const formBox = await form.boundingBox();
  const popBox = await popover.boundingBox();
  expect(formBox).toBeTruthy();
  expect(popBox).toBeTruthy();
  expect(formBox!.x + formBox!.width).toBeLessThanOrEqual(
    popBox!.x + popBox!.width + 1,
  );
  const addBtn = popover.locator('[data-testid="remote-add-submit"]');
  const btnBox = await addBtn.boundingBox();
  expect(btnBox).toBeTruthy();
  expect(btnBox!.x + btnBox!.width).toBeLessThanOrEqual(
    popBox!.x + popBox!.width + 1,
  );
  // Single-row layout: the inputs must shrink, not wrap the Add button
  // onto a second line that would also sit inside the clip.
  // 1 行レイアウト: 入力欄が縮むべきで、Add ボタンを 2 行目に折り返してはならない
  // （折り返しても表示領域内には収まってしまうので、上のチェックでは検出できない）。
  // 【補足】そのため Add ボタンと名前入力欄の y 座標の差が 2px 未満であることで「同じ行」を確認する。
  const nameBox = await popover
    .locator('[data-testid="remote-add-name"]')
    .boundingBox();
  expect(nameBox).toBeTruthy();
  expect(Math.abs(btnBox!.y - nameBox!.y)).toBeLessThan(2);
});

// 【補足】リモートが 15 件あってスクロールする状態でも、各行と削除ボタン、固定表示（sticky）の
// ヘッダー（戻るボタン）と追加フォームが、ポップオーバーの表示領域内に収まることを検証する。
test('the remotes list keeps rows and chrome inside the clip while scrolled', async ({
  page,
}, testInfo) => {
  // A stressed fixture: enough rows to scroll the 480px clip, and a long
  // single-token name carrying a badge so the row's shrink rules engage.
  // 負荷をかけたフィクスチャ: 480px の表示領域がスクロールするだけの行数と、バッジ付きの
  // 長い（区切りの無い 1 語の）名前を用意し、行の縮小ルールが働くようにする。
  // 【補足】i === 0 の行だけ promisor/customRefspec/otherSettings を立て、「特殊設定あり」のバッジを出させる。
  const longName = 'staging-mirror-for-the-payments-monorepo';
  const scenario = createGitWorkspaceScenario({
    gitRemotes: Array.from({ length: 15 }, (_, i) => ({
      name: i === 0 ? longName : `remote-${i}`,
      fetchUrl: `https://example.com/${i}/r.git`,
      pushUrl: `https://example.com/${i}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: i === 0,
      customRefspec: i === 0,
      otherSettings: i === 0 ? 2 : 0,
    })),
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const popover = await openRemotesPanel(page, scenario);

  const rows = popover.locator('[data-testid="remote-row"]');
  await expect(rows).toHaveCount(15);
  // Preconditions of the shrink witness: row 0's badge is what makes the
  // row overflow, and its name is what gets clipped.
  // 縮小の証拠となる前提条件: 0 行目はバッジのせいで行があふれ、名前が切り詰められる（scrollWidth > clientWidth）。
  await expect(
    rows.nth(0).locator('[data-testid="remote-badge"]'),
  ).toBeVisible();
  expect(
    await rows
      .nth(0)
      .locator('[data-testid="remote-name"]')
      .evaluate((el) => el.scrollWidth > el.clientWidth),
  ).toBe(true);
  // The URL keeps a floor: shrink must not lay it out at zero width.
  // URL には最小幅がある: 縮小しても幅 0 で配置してはならない。
  expect(
    (await rows.nth(0).locator('[data-testid="remote-url"]').boundingBox())!
      .width,
  ).toBeGreaterThan(0);

  // Measure the clip on the settled layout (rows rendered), not on the
  // loading commit's shorter box.
  // 表示領域は、読み込み中の（短い）描画ではなく、行が描画されて落ち着いたレイアウトで測る。
  const popBox = await popover.boundingBox();
  expect(popBox).toBeTruthy();
  for (let i = 0; i < 15; i++) {
    const row = rows.nth(i);
    const box = await row.boundingBox();
    expect(box).toBeTruthy();
    expect(box!.x + box!.width).toBeLessThanOrEqual(
      popBox!.x + popBox!.width + 1,
    );
    const btnBox = await row
      .locator('[data-testid^="remote-remove-"]')
      .boundingBox();
    expect(btnBox).toBeTruthy();
    expect(btnBox!.x + btnBox!.width).toBeLessThanOrEqual(
      popBox!.x + popBox!.width + 1,
    );
  }

  // The sticky header and add form must stay pinned inside the clip at
  // both scroll extremes.
  // 固定表示のヘッダーと追加フォームは、スクロールの両端（最下部・最上部）で表示領域内に留まっていなければならない。
  // 【補足】list は追加フォームの親要素（＝スクロールするコンテナ）。
  const list = popover.locator('[data-testid="remote-add-form"]').locator('..');
  const chromeInClip = async () => {
    const formBox = await popover
      .locator('[data-testid="remote-add-form"]')
      .boundingBox();
    const backBox = await popover
      .locator('[data-testid="remotes-back"]')
      .boundingBox();
    expect(formBox).toBeTruthy();
    expect(backBox).toBeTruthy();
    expect(formBox!.y).toBeGreaterThanOrEqual(popBox!.y - 1);
    expect(formBox!.y + formBox!.height).toBeLessThanOrEqual(
      popBox!.y + popBox!.height + 1,
    );
    expect(backBox!.y).toBeGreaterThanOrEqual(popBox!.y - 1);
  };
  await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  // Pin the precondition: without overflow the sticky assertions below
  // would measure an unscrolled layout and certify nothing.
  // 前提条件を固定する: オーバーフローしていなければ、下の sticky の検証はスクロールしていない状態を測るだけで何も保証しない。
  expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await chromeInClip();
  await list.evaluate((el) => {
    el.scrollTop = 0;
  });
  await chromeInClip();

  // Focus-scrolling the last Remove button must clear the sticky add form
  // (scroll-padding on the scrollport), not land behind its opaque band.
  // 最後の削除ボタンにフォーカスしてスクロールした時、ボタンは固定表示の追加フォームを避けた位置に来なければならず
  // （スクロール領域の scroll-padding による）、フォームの不透明な帯の裏に隠れてはならない。
  const lastBtn = rows.nth(14).locator('[data-testid^="remote-remove-"]');
  await lastBtn.focus();
  const lastBox = await lastBtn.boundingBox();
  const formBox = await popover
    .locator('[data-testid="remote-add-form"]')
    .boundingBox();
  expect(lastBox).toBeTruthy();
  expect(formBox).toBeTruthy();
  expect(lastBox!.y + lastBox!.height).toBeLessThanOrEqual(formBox!.y + 1);
});
