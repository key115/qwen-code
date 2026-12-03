import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';
import {
  completeReplay,
  fillComposer,
  submitLocalCommand,
} from './visuals/harness';

// 【補足】このファイルの役割: ホストアプリが web-shell に渡す「モデル管理ポリシー」
// （allowAdd = モデル/プロバイダーの追加を許可、allowDelete = モデル削除を許可）が、設定画面の
// モデル管理 UI・/auth コマンド・/model 切り替えに正しく反映されることを確かめる Playwright E2E テスト。
// settings-harness.html（settings-harness.tsx）をモックデーモン（utils/mockDaemon.ts）付きで開き、
// ポリシーはクエリパラメータで初期指定、または CustomEvent('model-management-change') で実行中に変更する。

// 【補足】共通準備処理: 管理対象のテスト用モデル（Managed Test Model）を 1 件持つプロバイダーを追加したシナリオで
// ハーネスを開き、再生完了まで待つ。/workspace/models の GET は固定応答、それ以外のメソッドはモックデーモンへ委ねる。
// policy の各値はクエリパラメータ（allowAdd=true など）としてハーネスに渡す。戻り値はモックデーモンのコントローラ。
async function openHarness(
  page: Page,
  testInfo: TestInfo,
  policy: { allowAdd?: boolean; allowDelete?: boolean } = {},
) {
  const scenario = createWebShellDaemonScenario();
  scenario.providers.providers.push({
    kind: 'model_provider',
    status: 'ok',
    authType: 'openai',
    current: false,
    models: [
      {
        modelId: 'managed-test-model',
        configurationKey: 'managed-test-key',
        baseModelId: 'managed-test-model',
        name: 'Managed Test Model',
        isCurrent: false,
        isRuntime: false,
      },
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route('**/workspace/models', async (route) => {
    if (route.request().method() === 'GET')
      await route.fulfill({
        json: {
          models: [
            {
              key: 'managed-test-key',
              authType: 'openai',
              modelId: 'managed-test-model',
              name: 'Managed Test Model',
              purpose: 'chat',
            },
          ],
        },
      });
    else await route.fallback();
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
  const params = new URLSearchParams({ sessionId: scenario.sessionId });
  for (const [key, value] of Object.entries(policy))
    params.set(key, String(value));
  await page.goto(`/e2e/settings-harness.html?${params}`);
  await completeReplay(page, daemon, scenario.sessionId);
  return daemon;
}
// 【補足】/settings を開いて「Model」セクションへ移動し、モデル管理画面にテスト用モデルが出るまで待つ。
async function openModels(page: Page) {
  await submitLocalCommand(page, '/settings');
  await page
    .getByRole('navigation', { name: 'Settings' })
    .getByRole('button', { name: /^Model/ })
    .click();
  await expect(page.getByTestId('model-management')).toContainText(
    'Managed Test Model',
  );
}
// 【補足】確認用スクリーンショットを git 管理外の .qwen/e2e-tests/model-management-evidence/ に保存する。
// 環境変数 QWEN_MODEL_MANAGEMENT_EVIDENCE=1 のときは、設計ドキュメント用の before/after 画像も assets/ 配下に出力する。
async function evidence(page: Page, name: string) {
  const directory = resolve('../../.qwen/e2e-tests/model-management-evidence');
  await mkdir(directory, { recursive: true });
  await page.screenshot({
    path: resolve(directory, `${name}.png`),
    fullPage: true,
  });
  if (
    process.env['QWEN_MODEL_MANAGEMENT_EVIDENCE'] === '1' &&
    (name === 'default-model-controls' || name === 'disabled-model-controls')
  ) {
    // Stays inside the git-ignored tree: refreshing the tracked
    // docs/design/assets PNGs is a deliberate copy from here, never a test
    // side effect.
    // 日本語訳: 出力先は git 管理外のディレクトリ内に留める。管理対象の docs/design/assets の PNG を更新するのは、
    // ここから意図的にコピーする作業であって、決してテストの副作用で行ってはならない。
    const assets = resolve(directory, 'assets');
    await mkdir(assets, { recursive: true });
    await page.getByTestId('model-management').screenshot({
      path: resolve(
        assets,
        `web-shell-model-management-${name === 'default-model-controls' ? 'before' : 'after'}.png`,
      ),
    });
  }
}
// 【補足】ポリシー未指定（既定）のホストでは、「+ Add Model」と削除ボタンの両方が表示されることを検証する。
test('default host retains add and delete controls @smoke', async ({
  page,
}, testInfo) => {
  await openHarness(page, testInfo);
  await openModels(page);
  await expect(
    page.getByRole('button', { name: '+ Add Model', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', {
      name: 'Delete Managed Test Model',
      exact: true,
    }),
  ).toBeVisible();
  await evidence(page, 'default-model-controls');
});
// 【補足】allowAdd × allowDelete の 4 通りすべてで、追加・削除ボタンの有無がポリシーどおりになり、
// どの組み合わせでも「Provider window limit」（ウィンドウ上限）ボタンは常に表示されることを検証する。
for (const allowAdd of [true, false]) {
  for (const allowDelete of [true, false]) {
    test(`host controls add=${allowAdd} delete=${allowDelete} @smoke`, async ({
      page,
    }, testInfo) => {
      await openHarness(page, testInfo, {
        allowAdd,
        allowDelete,
      });
      await openModels(page);
      await expect(
        page.getByRole('button', { name: '+ Add Model', exact: true }),
      ).toHaveCount(allowAdd ? 1 : 0);
      await expect(
        page.getByRole('button', {
          name: 'Delete Managed Test Model',
          exact: true,
        }),
      ).toHaveCount(allowDelete ? 1 : 0);
      await expect(
        page.getByRole('button', {
          name: 'Provider window limit Managed Test Model',
          exact: true,
        }),
      ).toBeVisible();
      if (!allowAdd && !allowDelete)
        await evidence(page, 'disabled-model-controls');
    });
  }
}
// 【補足】/auth（プロバイダー接続）コマンドも allowAdd に従うことを検証する。
// - allowAdd=true: スラッシュメニューに /auth が出て、実行するとプロバイダー接続ダイアログが開く
// - allowAdd=false: メニューに出ず、直接入力しても「Adding models is disabled by the host.」と拒否される
for (const allowAdd of [true, false]) {
  test(`auth command respects add=${allowAdd} @smoke`, async ({
    page,
  }, testInfo) => {
    const daemon = await openHarness(page, testInfo, { allowAdd });
    await fillComposer(page, '/');
    const menu = page.locator('[data-web-shell-slash-menu]');
    await expect(menu).toBeVisible();
    await expect(menu.getByText('/auth', { exact: true })).toHaveCount(
      allowAdd ? 1 : 0,
    );
    await submitLocalCommand(page, '/auth');
    const dialog = page.getByRole('dialog', { name: 'Connect a Provider' });
    if (allowAdd) await expect(dialog).toBeVisible();
    else {
      await expect(
        page.getByText('Adding models is disabled by the host.'),
      ).toBeVisible();
      await expect(dialog).toHaveCount(0);
      // /prompt is the only refusal-relevant route the mock daemon records;
      // the /auth/provider half was decorative, so the request-level install
      // guarantee is carried by AuthMessage.dom.test.tsx instead.
      // Positive control: a plain prompt on this same arm must reach the
      // recorder, then verify both its identity and the total request count.
      // 日本語訳: /prompt は、モックデーモンが記録するルートのうち拒否に関係する唯一のものだ。/auth/provider 側の確認は
      // 飾りにすぎなかったので、リクエスト単位で「インストールが行われない」保証は AuthMessage.dom.test.tsx が担っている。
      // 陽性対照（positive control）: 同じ分岐で普通のプロンプトを送ると記録側に届くことを確かめ、
      // その中身と総リクエスト数（1 件＝/auth はプロンプトとして送られていない）の両方を検証する。
      await submitLocalCommand(page, 'plain text prompt');
      await expect
        .poll(() =>
          daemon
            .promptRequests()
            .some(({ body }) =>
              JSON.stringify(body).includes('plain text prompt'),
            ),
        )
        .toBe(true);
      expect(daemon.promptRequests()).toHaveLength(1);
      expect(JSON.stringify(daemon.promptRequests()[0]?.body)).toContain(
        'plain text prompt',
      );
      await evidence(page, 'disabled-auth-command');
    }
  });
}
// 【補足】プロバイダー接続ダイアログを開いている最中にホストが追加権限を取り消したら、ダイアログが即座に閉じることを検証する。
// ホストからのポリシー変更は、ハーネスが受け取る CustomEvent('model-management-change') で再現する。
test('closing add permission dismisses an open provider dialog @smoke', async ({
  page,
}, testInfo) => {
  await openHarness(page, testInfo);
  await submitLocalCommand(page, '/auth');
  const dialog = page.getByRole('dialog', { name: 'Connect a Provider' });
  await expect(dialog).toBeVisible();
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('model-management-change', {
        detail: { allowAdd: false, allowDelete: false },
      }),
    ),
  );
  await expect(dialog).toHaveCount(0);
});

// 【補足】追加・削除の両方を禁止しても、既存モデル間の切り替え（/model での選択）は従来どおりでき、
// デーモンへモデル変更リクエストが 1 件送られることを検証する（管理の禁止が選択まで巻き込まないこと）。
test('disabled model management preserves model switching @smoke', async ({
  page,
}, testInfo) => {
  const daemon = await openHarness(page, testInfo, {
    allowAdd: false,
    allowDelete: false,
  });
  await submitLocalCommand(page, '/model');
  await expect(page.locator('[data-web-shell-model-dialog]')).toBeVisible();
  await page
    .locator('[data-web-shell-model-option][data-model-id="qwen-test-alt"]')
    .click();
  await expect(page.locator('[data-web-shell-model-dialog]')).toHaveCount(0);
  await expect.poll(() => daemon.modelRequests().length).toBe(1);
});

// 【補足】削除ボタンを押して確認ボタン（Confirm）が出ている状態で削除権限が取り消されたら、確認状態が破棄されることを検証する。
// その後に権限を戻しても確認状態は復活せず、通常の削除ボタンからやり直しになる（意図しない削除を防ぐ）。
test('closing deletion permission clears pending confirmation @smoke', async ({
  page,
}, testInfo) => {
  await openHarness(page, testInfo);
  await openModels(page);
  await page
    .getByRole('button', { name: 'Delete Managed Test Model', exact: true })
    .click();
  const confirm = page.getByRole('button', {
    name: /Confirm.*Managed Test Model/,
  });
  await expect(confirm).toBeVisible();
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('model-management-change', {
        detail: { allowAdd: false, allowDelete: false },
      }),
    ),
  );
  await expect(confirm).toHaveCount(0);
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('model-management-change', {
        detail: { allowAdd: false, allowDelete: true },
      }),
    ),
  );
  await expect(
    page.getByRole('button', {
      name: 'Delete Managed Test Model',
      exact: true,
    }),
  ).toBeVisible();
  await expect(confirm).toHaveCount(0);
});
