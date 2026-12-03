import { expect, test, type Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';
import { submitLocalCommand } from './visuals/harness';

// 【補足】このファイルの役割: Web Shell を組み込む「ホスト」の構成がどうであっても、
// ユーザーがテーマ（ダーク/ライト）を切り替える手段が失われないこと（互換性）を検証する
// Playwright の E2E テスト。検証する入口は次のとおり:
// - サイドバー無しのホストでも表示されるフッターのテーマ切り替えボタン
// - 通常のスタンドアロン版の「More」メニュー内のテーマ操作
// - ワークスペース無しのスタンドアロン版
// - `/theme` スラッシュコマンドで開くテーマピッカー
// - 組み込みの設定画面（Settings）の ui.theme 項目
// ハーネスは e2e/navigation-rail-harness.tsx（クエリ `?minimal` / `?default` でサイドバー構成を
// 切り替える）。デーモンは ./utils/mockDaemon.ts の installMockDaemon() で模擬する。

// 【補足】左端のナビゲーションレール（サイドバー）を指す CSS セレクター。
// 各テストで「レールが存在しない（toHaveCount(0)）構成でもテーマ操作が残る」ことの確認に使う。
const rail = '[data-web-shell-navigation-rail]';

// 【補足】入力欄（コンポーザー、CodeMirror エディタの `.cm-content`）が表示されるまで待つ。
// これが見えれば Web Shell の初期化が終わり、操作可能になったとみなす。
async function ready(page: Page) {
  await expect(
    page.locator('[data-web-shell-composer-editor] .cm-content'),
  ).toBeVisible();
}

// 【補足】`?minimal` 構成（ホーム画面のみ、レール無し）でも、フッターに明示的なテーマ切り替え
// ボタンと Settings ボタンが残ることを検証する。クリック後にボタンのラベルが
// 「Switch to light theme」→「Switch to dark theme」に変われば切り替えが効いた証拠。
// info.outputPath() はこのテスト専用の出力フォルダ。スクリーンショットは目視確認用の記録。
test('Home-only hosts retain an explicit theme footer without custom settings @smoke', async ({
  page,
  baseURL,
}, info) => {
  await installMockDaemon(page, createWebShellDaemonScenario(), { baseURL });
  await page.goto('/e2e/navigation-rail-harness.html?minimal');
  await ready(page);
  await expect(page.locator(rail)).toHaveCount(0);
  await page
    .getByRole('button', { name: 'Switch to light theme', exact: true })
    .click();
  await expect(
    page.getByRole('button', { name: 'Switch to dark theme', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Settings', exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: info.outputPath('home-only-native-theme.png'),
  });
});

// 【補足】フル機能のスタンドアロン版（`/` を直接開く）では、テーマ操作がレールの「More」
// メニュー内にあり、切り替え後にもう一度メニューを開くとラベルが逆向きに変わっていることを確認する。
test('full standalone keeps More and its theme action @smoke', async ({
  page,
  baseURL,
}, info) => {
  await installMockDaemon(page, createWebShellDaemonScenario(), { baseURL });
  await page.goto('/?language=en-US');
  await ready(page);
  await expect(page.locator(rail)).toBeVisible();
  await page
    .locator(rail)
    .getByRole('button', { name: 'More', exact: true })
    .click();
  const menu = page.locator('[data-web-shell-sidebar-more]');
  await expect(
    menu.getByRole('button', { name: 'Settings', exact: true }),
  ).toBeVisible();
  await menu
    .getByRole('button', { name: 'Switch to light theme', exact: true })
    .click();
  await page
    .locator(rail)
    .getByRole('button', { name: 'More', exact: true })
    .click();
  await expect(
    menu.getByRole('button', { name: 'Switch to dark theme', exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: info.outputPath('standalone-more-theme.png') });
});

// 【補足】ワークスペースが 1 つも登録されていないスタンドアロン版（standalone_sessions_v1 機能あり）
// ではレールが出ない。その状態でもテーマ切り替えボタンが残ることを検証する。
// シナリオオブジェクトを直接書き換えて（workspaces を空、workspaceCwd を削除）この状態を作る。
test('no-workspace standalone keeps its theme action without custom settings', async ({
  page,
  baseURL,
}) => {
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities.workspaces = [];
  delete scenario.capabilities.workspaceCwd;
  scenario.capabilities.features.push('standalone_sessions_v1');
  await installMockDaemon(page, scenario, { baseURL });
  await page.goto('/?language=en-US');
  await ready(page);
  await expect(page.locator(rail)).toHaveCount(0);
  await page
    .getByRole('button', { name: 'Switch to light theme', exact: true })
    .click();
  await expect(
    page.getByRole('button', { name: 'Switch to dark theme', exact: true }),
  ).toBeVisible();
});

// 【補足】SDK 利用者がサイドバー設定を省略した既定構成（`?default`）でも、`/theme` コマンドで
// テーマピッカー（listbox）が開き、選択結果が保持されることを検証する。
// 最後に POST /session が 0 件であることを確認しているのは、`/theme` がクライアント内で完結する
// ローカルコマンドであり、誤ってエージェントへのプロンプトとして送信され新しいセッションが
// 作られていないことを保証するため。
test('omitting sidebar customization preserves the theme command picker @smoke', async ({
  page,
  baseURL,
}, info) => {
  const daemon = await installMockDaemon(page, createWebShellDaemonScenario(), {
    baseURL,
  });
  await page.goto('/e2e/navigation-rail-harness.html?default');
  await ready(page);
  await expect(page.locator(rail)).toHaveCount(0);
  await submitLocalCommand(page, '/theme');
  const picker = page.getByRole('listbox', { name: 'Theme', exact: true });
  await expect(picker).toBeVisible();
  await picker.locator('[data-theme-id="light"]').click();
  await submitLocalCommand(page, '/theme');
  await expect(picker.locator('[data-theme-id="light"]')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  expect(
    daemon.requests.filter(
      (request) => request.method === 'POST' && request.path === '/session',
    ),
  ).toHaveLength(0);
  await page.screenshot({
    path: info.outputPath('sdk-default-theme-picker.png'),
  });
});

// 【補足】ホストが独自の設定画面を持たない場合、組み込みの設定パネルに ui.theme 項目が残ることを
// 検証する。手順: Settings → User タブ → UI カテゴリ → Theme コンボボックスで Light を選択。
// 1. デーモンへ POST /workspace/settings（設定の保存）が送られるまで expect.poll で待つ
//    （保存は非同期なので、条件が満たされるまで繰り返し評価する）。
// 2. パネルを閉じ、フッターのボタンが「Switch to dark theme」＝ライトテーマ適用済みになったことを確認する。
test('built-in settings retain a theme field for hosts without custom settings', async ({
  page,
  baseURL,
}, info) => {
  const scenario = createWebShellDaemonScenario({
    settings: {
      settings: [
        {
          key: 'ui.theme',
          type: 'string',
          label: 'Theme',
          category: 'UI',
          requiresRestart: false,
          default: 'Qwen Dark',
          values: { effective: 'Qwen Dark' },
        },
      ],
    },
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.goto('/e2e/navigation-rail-harness.html?minimal');
  await ready(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.getByTestId('inline-panel');
  await settings.getByRole('tab', { name: 'User', exact: true }).click();
  await settings.getByRole('button', { name: /^UI\b/ }).click();
  await settings.getByRole('combobox', { name: 'Theme', exact: true }).click();
  await page.getByRole('option', { name: 'Light', exact: true }).click();
  await expect
    .poll(
      () =>
        daemon.requests.filter(
          (request) =>
            request.method === 'POST' && request.path === '/workspace/settings',
        ).length,
    )
    .toBeGreaterThan(0);
  await page.getByTestId('panel-back').click();
  await expect(
    page.getByRole('button', { name: 'Switch to dark theme', exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: info.outputPath('built-in-settings-theme.png'),
  });
});
