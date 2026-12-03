import { expect, test, type Page } from '@playwright/test';
import {
  installMockDaemon,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';
import { createGitWorkspaceScenario } from './utils/gitScenario';

// 【補足】このファイルの役割: コンポーザー（入力欄）ツールバーの「Git モードチップ」の E2E テスト。
// 新しいセッションを始める時の作業場所を次の 3 モードから選べる:
// - 現在のブランチ（既定）: そのまま作業する。セッション作成要求に branch/worktree を付けない。
// - 新しいブランチ（New branch）: POST /session の body に branch: { name } を付ける。
// - ワークツリー（Worktree）: body に worktree: {} を付け、デーモン側で git worktree を自動作成させる。
// 後半は git-status-bar-harness.html（ツールバー単体のハーネス）で、幅に応じてチップの表示
// （ブランチ名・状態表示・重要度ドット）が段階的に縮むことを検証する。
// シナリオは ./utils/gitScenario.ts の createGitWorkspaceScenario()（Git 情報を持つワークスペース）。
async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  baseURL: string,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, { baseURL });
}

// 【補足】入力欄（CodeMirror エディター）を全選択してから文字を打ち込む。OS に応じて Meta+A / Control+A を使い分ける。
async function fillComposer(page: Page, text: string): Promise<void> {
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+A' : 'Control+A',
  );
  await page.keyboard.type(text);
}

// 【補足】最初の POST /session（新規セッション作成）の body を返す。まだ送られていなければ undefined。
// `?.` はオプショナルチェーンで、record が undefined ならエラーにせず undefined を返す。
function sessionCreateBody(
  daemon: MockDaemonController,
): Record<string, unknown> | undefined {
  const record = daemon.requests.find(
    (r) => r.method === 'POST' && r.path === '/session',
  );
  return record?.body as Record<string, unknown> | undefined;
}

// 【補足】チップ → ポップオーバー → 「New branch」選択 → ブランチ名入力 → 確定 → 送信の一連の流れで、
// セッション作成要求に branch.name が入り worktree は入らないことを検証する。途中でスクリーンショットも保存する。
test('git mode chip shows popover with three modes and captures screenshots', async ({
  page,
}, testInfo) => {
  const scenario = createGitWorkspaceScenario();
  const daemon = await installScenario(
    page,
    scenario,
    String(testInfo.project.use.baseURL),
  );

  await page.goto('/');

  // Wait for the git mode chip to appear in the composer toolbar
  // コンポーザーのツールバーに Git モードチップが表示されるまで待つ
  const chip = page.locator('[data-testid="git-mode-chip"]');
  await expect(chip).toBeVisible({ timeout: 10_000 });

  // Screenshot 1: default state with git chip
  // スクリーンショット 1: Git チップがある初期状態
  await page.screenshot({
    path: 'client/e2e/test-results/git-mode-1-default.png',
    animations: 'disabled',
  });

  // Click the chip to open the popover
  // チップをクリックしてポップオーバーを開く
  await chip.click();

  // Wait for the popover to appear
  // ポップオーバーが表示されるまで待つ
  const popover = page.locator('[data-slot="popover-content"]');
  await expect(popover).toBeVisible({ timeout: 5_000 });

  // Screenshot 2: popover open showing three modes
  // スクリーンショット 2: 3 つのモードを表示したポップオーバー
  await page.screenshot({
    path: 'client/e2e/test-results/git-mode-2-popover.png',
    animations: 'disabled',
  });

  // Click "New branch" option (match by role: the option's text is split
  // across a name + description span, so getByText('New branch') is ambiguous)
  // 「New branch」を選ぶ（ロールで一致させる。選択肢のテキストは名前と説明の 2 つの span に
  // 分かれているので、getByText('New branch') だと曖昧になる）
  await popover.getByRole('radio', { name: /New branch/ }).click();

  // Wait for the branch input to appear
  // ブランチ名の入力欄が表示されるまで待つ
  const branchInput = page.locator('[data-testid="git-mode-branch-input"]');
  await expect(branchInput).toBeVisible({ timeout: 5_000 });
  // Regression guard: clicking an option used to steal focus to the composer
  // (via the surface onClick bubbling through the portal), dismissing the
  // popover ~100ms after the input flashed visible. Assert it stays open.
  // 回帰防止（regression guard）: 以前は選択肢をクリックすると、ポータル越しにバブリングした
  // 入力面の onClick がフォーカスをコンポーザーへ奪い、入力欄が一瞬見えた約 100ms 後にポップオーバーが閉じていた。
  // 開いたままであることを確認する。
  // 【補足】300ms 待ってから再確認するのは、その「少し遅れて閉じる」不具合を捕まえるため。
  await expect(branchInput).toBeVisible();
  await page.waitForTimeout(300);
  await expect(popover).toBeVisible();
  await expect(branchInput).toBeVisible();

  // Type a branch name
  // ブランチ名を入力する
  await branchInput.fill('feat/git-mode-selector');

  // Screenshot 3: branch input with valid name
  // スクリーンショット 3: 有効な名前を入力したブランチ入力欄
  await page.screenshot({
    path: 'client/e2e/test-results/git-mode-3-branch-input.png',
    animations: 'disabled',
  });

  // Confirm the branch selection
  // ブランチの選択を確定する
  const confirmBtn = page.locator('[data-testid="git-mode-confirm-branch"]');
  await expect(confirmBtn).toBeEnabled();
  await confirmBtn.click();

  // Popover should close, chip should show the branch name
  // ポップオーバーが閉じ、チップにブランチ名が表示されるはず
  await expect(popover).not.toBeVisible();
  await expect(chip).toContainText('feat/git-mode-selector');

  // Screenshot 4: chip showing selected branch
  // スクリーンショット 4: 選択したブランチを表示するチップ
  await page.screenshot({
    path: 'client/e2e/test-results/git-mode-4-branch-selected.png',
    animations: 'disabled',
  });

  // Send a message and verify the branch is passed to the daemon
  // メッセージを送信し、ブランチがデーモンに渡されることを確認する
  // 【補足】expect.poll は要求が記録されるまで繰り返し評価して待つ（非同期送信のため）。
  await fillComposer(page, 'implement the feature');
  await page.locator('[data-web-shell-composer-submit]').click();

  await expect.poll(() => sessionCreateBody(daemon) !== undefined).toBe(true);
  expect(sessionCreateBody(daemon)?.['branch']).toEqual({
    name: 'feat/git-mode-selector',
  });
  expect(sessionCreateBody(daemon)?.['worktree']).toBeUndefined();
});

// 【補足】Worktree を選んだ時点ではセッションを作らず（POST /session 無し）、
// 最初のメッセージ送信時に worktree: {} 付きで 1 回だけ作成要求を送ることを検証する。
// 選んだだけでワークツリーが作られると、使わないディレクトリが残ってしまうため。
test('selecting worktree defers automatic creation until the first message', async ({
  page,
}, testInfo) => {
  const scenario = createGitWorkspaceScenario();
  const daemon = await installScenario(
    page,
    scenario,
    String(testInfo.project.use.baseURL),
  );

  await page.goto('/');

  const chip = page.locator('[data-testid="git-mode-chip"]');
  await expect(chip).toBeVisible({ timeout: 10_000 });
  await chip.click();

  const popover = page.locator('[data-slot="popover-content"]');
  await expect(popover).toBeVisible({ timeout: 5_000 });

  // Click "Worktree" option (match by role; see the branch test above)
  // 「Worktree」を選ぶ（ロールで一致させる。理由は上のブランチのテストを参照）
  await popover.getByRole('radio', { name: /Worktree/ }).click();

  await expect(popover).not.toBeVisible();
  await expect(chip).toContainText('Worktree');
  expect(sessionCreateBody(daemon)).toBeUndefined();

  // Send a message and verify worktree is passed
  // メッセージを送信し、worktree が渡されることを確認する
  await fillComposer(page, 'worktree task');
  await page.locator('[data-web-shell-composer-submit]').click();

  await expect.poll(() => sessionCreateBody(daemon) !== undefined).toBe(true);
  expect(sessionCreateBody(daemon)?.['worktree']).toEqual({});
  expect(sessionCreateBody(daemon)?.['branch']).toBeUndefined();
  expect(
    daemon.requests.filter((r) => r.method === 'POST' && r.path === '/session'),
  ).toHaveLength(1);
});

// 【補足】何も選ばない既定（現在のブランチ）では、作成要求に branch も worktree も含めないことを検証する。
test('git mode chip default current-branch mode sends neither branch nor worktree', async ({
  page,
}, testInfo) => {
  const scenario = createGitWorkspaceScenario();
  const daemon = await installScenario(
    page,
    scenario,
    String(testInfo.project.use.baseURL),
  );

  await page.goto('/');

  const chip = page.locator('[data-testid="git-mode-chip"]');
  await expect(chip).toBeVisible({ timeout: 10_000 });
  // Leave the git mode intent at its default (current branch): do not open
  // the popover or select branch/worktree before submitting.
  // Git モードの意図は既定（現在のブランチ）のままにする: 送信前にポップオーバーを開いたり、
  // ブランチ/ワークツリーを選んだりしない。

  await fillComposer(page, 'plain task on current branch');
  await page.locator('[data-web-shell-composer-submit]').click();

  await expect.poll(() => sessionCreateBody(daemon) !== undefined).toBe(true);
  expect(sessionCreateBody(daemon)?.['branch']).toBeUndefined();
  expect(sessionCreateBody(daemon)?.['worktree']).toBeUndefined();
});

// 【補足】branch / worktree の各モードで、チップのクリア（×）ボタンを押すと現在のブランチ（main）に戻り、
// 送信時に何も付かないことを検証する。`as const` で配列要素をリテラル型 'branch' | 'worktree' に固定している。
for (const mode of ['branch', 'worktree'] as const) {
  test(`git mode chip clear button resets ${mode} to current branch`, async ({
    page,
  }, testInfo) => {
    const scenario = createGitWorkspaceScenario();
    const daemon = await installScenario(
      page,
      scenario,
      String(testInfo.project.use.baseURL),
    );

    await page.goto('/');

    const chip = page.locator('[data-testid="git-mode-chip"]');
    await expect(chip).toBeVisible({ timeout: 10_000 });
    await chip.click();

    const popover = page.locator('[data-slot="popover-content"]');
    await expect(popover).toBeVisible({ timeout: 5_000 });

    if (mode === 'branch') {
      await popover.getByRole('radio', { name: /New branch/ }).click();
      const branchInput = page.locator('[data-testid="git-mode-branch-input"]');
      await branchInput.fill('feat/temp');
      await page.locator('[data-testid="git-mode-confirm-branch"]').click();
    } else {
      await popover.getByRole('radio', { name: /Worktree/ }).click();
    }
    await expect(popover).not.toBeVisible();

    await expect(chip).toContainText(
      mode === 'branch' ? 'feat/temp' : 'Worktree',
    );
    expect(sessionCreateBody(daemon)).toBeUndefined();
    const clearBtn = page.locator('[data-testid="git-mode-clear"]');
    await expect(clearBtn).toBeVisible();

    // Click clear to reset
    // クリアをクリックしてリセットする
    await clearBtn.click();
    await expect(chip).toContainText('main');
    await expect(clearBtn).not.toBeVisible();

    // Submit a message and verify neither branch nor worktree is sent
    // メッセージを送信し、branch も worktree も送られないことを確認する
    await fillComposer(page, 'task after clear');
    await page.locator('[data-web-shell-composer-submit]').click();

    await expect.poll(() => sessionCreateBody(daemon) !== undefined).toBe(true);
    expect(sessionCreateBody(daemon)?.['branch']).toBeUndefined();
    expect(sessionCreateBody(daemon)?.['worktree']).toBeUndefined();
  });
}

// 【補足】gitStatus が無い（Git リポジトリでない）ワークスペースではチップを表示しないことを検証する。
test('git mode chip is hidden when workspace is not a git repo', async ({
  page,
}, testInfo) => {
  const scenario = createGitWorkspaceScenario({ gitStatus: undefined });
  const daemon = await installScenario(
    page,
    scenario,
    String(testInfo.project.use.baseURL),
  );

  await page.goto('/');

  // Wait for git status request to complete
  // Git 状態の要求が完了するまで待つ
  await expect
    .poll(() =>
      daemon.requests.some((r) => /^\/workspaces\/.+\/git/.test(r.path)),
    )
    .toBe(true);

  // Git mode chip should not be visible (falls back to regular branch indicator)
  // Git モードチップは表示されないはず（通常のブランチ表示にフォールバックする）
  await expect(page.locator('[data-testid="git-mode-chip"]')).toHaveCount(0);
});

// 【補足】狭いツールバー（幅 360px）では、チップがアイコンだけのコンパクト表示（data-compact="true"）になり、
// ラベルは隠しても Git 状態の重要度ドットは 7px 以上で見え続けることを、状態ごとに検証する。
// 状態と色調（tone）の対応: 競合 conflicted → error、rebase 中・detached HEAD → warning、未コミット変更 dirty → accent。
// コンパクト表示でもポップオーバーからモード変更できることも確かめる。
for (const { status, expectedTone } of [
  { status: 'conflicted', expectedTone: 'error' },
  { status: 'rebase', expectedTone: 'warning' },
  { status: 'detached', expectedTone: 'warning' },
  { status: 'dirty', expectedTone: 'accent' },
] as const) {
  test(`keeps compact ${status} git badge visible in narrow desktop toolbar`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(
      `/e2e/git-status-bar-harness.html?width=360&status=${status}`,
    );

    const chip = page.locator('[data-testid="git-mode-chip"]');
    await expect(chip).toBeVisible({ timeout: 10_000 });
    await expect(chip).toHaveAttribute('data-compact', 'true');

    const dot = chip.locator('[data-tone]');
    await expect(dot).toHaveAttribute('data-tone', expectedTone);
    await expect(dot).toBeVisible();

    const display = await dot.evaluate((el) => getComputedStyle(el).display);
    expect(display).toBe('block');

    const box = await dot.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThanOrEqual(7);
    expect(box!.height).toBeGreaterThanOrEqual(7);

    const labelDisplay = await chip
      .locator('[data-compact="true"]')
      .evaluateAll((els) => {
        const textEl = els.find((el) => el.textContent?.trim().length);
        return textEl ? getComputedStyle(textEl).display : null;
      });
    expect(labelDisplay).toBe('none');

    await chip.click();
    const popover = page.locator('[data-slot="popover-content"]');
    await expect(popover).toBeVisible({ timeout: 5_000 });
    await popover.getByRole('radio', { name: /Worktree/ }).click();
    await expect(popover).not.toBeVisible();
    await expect(chip).toHaveAttribute('data-git-mode', 'worktree');
  });
}

// 【補足】ツールバー幅に応じた 3 段階の表示切り替えを検証する。どの段階でも
// チップの右端が隣のボタン（Approval mode 等）の左端を超えない（重ならない）ことを外接矩形で確認する。
// - 広い（900px）: ブランチ名 + 「Rebasing」などの状態文字。ドットは非表示。
// - 中間（700px）: ブランチ名 + 重要度ドット。状態文字は畳む。
// - 狭い（360px）: アイコン + ドットのみ。ブランチ名は非表示。
test('progressively adapts git status details by available toolbar width without overlap', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });

  // Wide tier: full branch label + inline status indicators, no overlap.
  // 広い段階: ブランチ名をすべて表示し、状態表示もインラインで出す。重なりなし。
  await page.goto('/e2e/git-status-bar-harness.html?width=900&status=rich');
  const chip = page.locator('[data-testid="git-mode-chip"]');
  const label = chip.locator('[data-web-shell-git-branch-label]');
  const modeBtn = page.getByRole('button', { name: 'Approval mode' });
  await expect(chip).toBeVisible({ timeout: 10_000 });
  await expect(label).toBeVisible();
  await expect(chip).toContainText('feat/compact-git-status');
  await expect(chip).toContainText('Rebasing');
  await expect
    .poll(() =>
      chip
        .locator('[data-tone]')
        .evaluate((el) => getComputedStyle(el).display),
    )
    .toBe('none');
  const wideChipBox = (await chip.boundingBox())!;
  const wideModeBox = (await modeBtn.boundingBox())!;
  expect(wideChipBox.x + wideChipBox.width).toBeLessThanOrEqual(wideModeBox.x);

  // Medium tier: branch label + severity dot, verbose indicators collapsed.
  // 中間の段階: ブランチ名 + 重要度ドット。詳しい状態表示は畳む。
  await page.goto('/e2e/git-status-bar-harness.html?width=700&status=rich');
  await expect(chip).toBeVisible({ timeout: 10_000 });
  await expect(chip).not.toHaveAttribute('data-compact', 'true');
  await expect(label).toBeVisible();
  expect(await label.evaluate((el) => getComputedStyle(el).display)).not.toBe(
    'none',
  );
  await expect(chip).toContainText('feat/compact-git-status');
  await expect(chip).not.toContainText('Rebasing');
  const mediumDot = chip.locator('[data-tone]');
  await expect(mediumDot).toBeVisible();
  expect(await mediumDot.evaluate((el) => getComputedStyle(el).display)).toBe(
    'block',
  );
  const mediumDotBox = (await mediumDot.boundingBox())!;
  expect(mediumDotBox.width).toBeGreaterThanOrEqual(7);
  expect(mediumDotBox.height).toBeGreaterThanOrEqual(7);
  const mediumChipBox = (await chip.boundingBox())!;
  const mediumModeBox = (await modeBtn.boundingBox())!;
  expect(mediumChipBox.x + mediumChipBox.width).toBeLessThanOrEqual(
    mediumModeBox.x,
  );

  // Narrow tier: 28px icon + severity dot, label hidden, no overlap.
  // 狭い段階: 28px のアイコン + 重要度ドット。ラベルは隠し、重なりなし。
  await page.goto('/e2e/git-status-bar-harness.html?width=360&status=rich');
  await expect(chip).toHaveAttribute('data-compact', 'true');
  expect(await label.evaluate((el) => getComputedStyle(el).display)).toBe(
    'none',
  );
  const narrowDot = chip.locator('[data-tone]');
  await expect(narrowDot).toBeVisible();
  const narrowChipBox = (await chip.boundingBox())!;
  const narrowNextBox = (await page
    .locator('[data-testid="harness-composer"] button')
    .nth(2)
    .boundingBox())!;
  expect(narrowChipBox.x + narrowChipBox.width).toBeLessThanOrEqual(
    narrowNextBox.x,
  );
});
