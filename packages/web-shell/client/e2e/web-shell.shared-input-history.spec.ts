import {
  devices,
  expect,
  test,
  type Locator,
  type Page,
} from '@playwright/test';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DaemonClient, DaemonSessionClient } from '@qwen-code/sdk';
import {
  spawnDaemon,
  type SpawnedDaemon,
} from '../../../../integration-tests/cli/_daemon-harness.js';

// 【補足】このファイルの役割: 入力履歴（過去に送信したプロンプトを ↑↓ で呼び出す機能）がワークスペース単位で
// 複数クライアント間に共有されることを検証する Playwright E2E テスト。
// モバイル端末で履歴パネルを開いたまま、別のデスクトップクライアントからプロンプトを送信すると、
// モバイル側の履歴がその場で更新され、デーモンのファイルにも永続化されることを確認する。
// 特徴: 本物のデーモン（ビルド済みの dist/cli.js）を spawnDaemon() で起動し、LLM と通信する ACP 子プロセスだけを
// integration-tests/fixtures/mock-acp-child/agent.mjs のモックに差し替える。事前に npm run bundle が必要。
// SDK の DaemonClient / DaemonSessionClient（@qwen-code/sdk）でセッションを作り、ブラウザーは
// live-input-history-harness.html（E2E 用ハーネスページ）でそのセッションに接続する。

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const token = 'shared-input-history-test';
const editorSelector =
  '[data-web-shell-composer-editor] .cm-content, textarea[data-web-shell-composer-editor]';
let daemon: SpawnedDaemon;
let root: string;
let workspace: string;

// Only the ACP model child is replaced; HTTP, SSE and history files are real.
// （差し替えるのは ACP（Agent Client Protocol）のモデル子プロセスだけで、HTTP・SSE・履歴ファイルは本物）
test.skip(process.platform === 'win32', 'Daemon harness requires POSIX');
test.setTimeout(120_000);

// 【補足】全テストの前に 1 回だけ実行する準備:
// 1. 一時ディレクトリ（realpath でシンボリックリンクを解決した実パス）に workspace と home を作り、
//    フォルダー信頼（folderTrust）を有効にした settings.json を置く。
// 2. 環境変数の QWEN_ / OPENAI_ / ANTHROPIC_ / AWS_ 系を除外（envDrop）して、開発者の実 API キー等が漏れ込まないようにする。
// 3. Web Shell の origin からのアクセスを許可（--allow-origin）し、シェル実行も有効にしてデーモンを起動する。
// 4. MOCK_ACP_PROMPT_DELAY_MS でモック応答を 500ms 遅らせ、実行中状態も現実的に再現する。
// 5. ワークスペースを信頼済みにする（未信頼だとプロンプトを受け付けない）。
// 引数の `browserName: _browserName` は未使用だが、Playwright が第 2 引数 testInfo を渡すためにフィクスチャの分割代入が必要なので置いている（【推測】）。
test.beforeAll(async ({ browserName: _browserName }, testInfo) => {
  root = await realpath(
    await mkdtemp(join(tmpdir(), 'qwen-shared-input-history-')),
  );
  workspace = join(root, 'workspace');
  const home = join(root, 'home');
  await Promise.all([
    mkdir(join(workspace, '.qwen'), { recursive: true }),
    mkdir(home, { recursive: true }),
  ]);
  const settings = JSON.stringify({
    security: { folderTrust: { enabled: true } },
  });
  await Promise.all([
    writeFile(join(workspace, '.qwen', 'settings.json'), settings),
    writeFile(join(home, 'settings.json'), settings),
  ]);
  const configuredBaseUrl =
    testInfo.project.use.baseURL ??
    process.env['PLAYWRIGHT_BASE_URL'] ??
    `http://127.0.0.1:${Number(process.env['PLAYWRIGHT_PORT'] ?? 5174)}`;
  const allowedOrigin = new URL(configuredBaseUrl).origin;
  daemon = await spawnDaemon({
    workspaceCwd: workspace,
    token,
    cliBin: join(repoRoot, 'dist/cli.js'),
    bootTimeoutMs: 30_000,
    extraArgs: ['--enable-session-shell', '--allow-origin', allowedOrigin],
    envDrop: [/^QWEN_/, /^OPENAI_/, /^ANTHROPIC_/, /^AWS_/],
    env: {
      HOME: home,
      QWEN_HOME: home,
      QWEN_RUNTIME_DIR: join(root, 'runtime'),
      QWEN_CLI_ENTRY: join(
        repoRoot,
        'integration-tests/fixtures/mock-acp-child/agent.mjs',
      ),
      MOCK_ACP_PROMPT_DELAY_MS: '500',
    },
  });
  await daemon.client.grantWorkspaceTrust();
});

test.afterAll(async () => {
  await daemon?.dispose();
  if (root) {
    await rm(root, { recursive: true, force: true });
  }
});

// 【補足】入力欄は環境により CodeMirror（.cm-content）か textarea のどちらかになるため、両方に対応するセレクターを使う。
const editor = (page: Page) => page.locator(editorSelector).first();

// 【補足】入力欄の中身が期待値になるまで待つ。textarea なら value、CodeMirror なら textContent を読む。
async function expectEditorText(locator: Locator, text: string) {
  await expect
    .poll(() =>
      locator.evaluate((element) =>
        element instanceof HTMLInputElement ||
        element instanceof HTMLTextAreaElement
          ? element.value
          : element.textContent,
      ),
    )
    .toBe(text);
}

async function writeDraft(page: Page, text: string) {
  await editor(page).click();
  await editor(page).press('ControlOrMeta+A');
  await editor(page).pressSequentially(text);
}

// 【補足】下書きを書いて送信し、デーモンが POST .../prompt を受理（200/202 と promptId）したことまで確認する。
// waitForResponse は送信より前に仕掛けておく（後から待つと応答を取り逃すため）。
async function submit(page: Page, text: string) {
  const admitted = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.url().endsWith('/prompt'),
  );
  await writeDraft(page, text);
  await page.getByRole('button', { name: 'Send message' }).click();
  const response = await admitted;
  expect([200, 202]).toContain(response.status());
  await expect(response.json()).resolves.toMatchObject({
    promptId: expect.any(String),
  });
}

// 【補足】検証の流れ:
// 1. SDK クライアントでセッションを作り、シェルコマンドを 1 回実行（シェル実行は入力履歴に入らないことの前提づくり）。
// 2. モバイル（Pixel 7）で、localStorage に未同期のローカル履歴 'local-only-pending' を入れた状態で開き、
//    下書きを入力してから「Input history」パネルを開く（この時点で 1 件）。
// 3. 別ページ（デスクトップ）から 2 回送信すると、開いたままのモバイルの履歴が新しい順に更新される。
// 4. パネルを閉じると下書きが復元され、↑↓ ボタンで共有履歴を辿って、最後に下書きへ戻れる。
// 5. 入力行の履歴ボタンからも同じ履歴を直接開ける。
// 6. デーモンの /workspace/input-history には送信された 2 件だけが古い順に永続化されている
//    （ローカル専用の項目や下書きはサーバーに送られない）。
test('refreshes an open mobile history from another desktop client @smoke', async ({
  browser,
  baseURL,
}) => {
  const client = await DaemonSessionClient.createOrAttach(
    new DaemonClient({ baseUrl: daemon.base, token }),
    { workspaceCwd: workspace },
    'desktop-sdk-client',
  );
  expect((await client.shellCommand('printf desktop-shell')).exitCode).toBe(0);
  const context = await browser.newContext({
    ...devices['Pixel 7'],
    viewport: { width: 390, height: 844 },
  });
  let desktop: Page | undefined;
  try {
    const mobile = await context.newPage();
    await mobile.addInitScript(() => {
      localStorage.setItem(
        'qwen-web-shell-history',
        JSON.stringify(['local-only-pending']),
      );
    });
    const harnessUrl = (clientId: string) => {
      const params = new URLSearchParams({
        daemon: daemon.base,
        token,
        sessionId: client.sessionId,
        clientId,
        cwd: workspace,
      });
      return `${baseURL}/e2e/live-input-history-harness.html?${params}`;
    };
    await mobile.goto(harnessUrl('browser-mobile'));
    await expect(editor(mobile)).toBeEditable();
    await writeDraft(mobile, 'draft-not-submitted');
    await mobile.getByRole('button', { name: 'Add to message' }).click();
    await mobile
      .locator('[data-web-shell-mobile-add-menu]')
      .getByRole('button', { name: 'Input history' })
      .click();
    const historyPanel = mobile
      .locator('[data-web-shell-composer-history-search]')
      .locator('..')
      .locator('..');
    const historyEntries = historyPanel.locator('button:has(span)');
    await expect(historyEntries).toHaveCount(1);
    await expect(historyPanel).toContainText('local-only-pending');

    desktop = await browser.newPage({
      viewport: { width: 1280, height: 900 },
    });
    await desktop.goto(harnessUrl('browser-desktop'));
    await expect(editor(desktop)).toBeEditable();
    await submit(desktop, 'desktop-original');
    await expect
      .poll(() =>
        historyEntries.locator(':scope > span:nth-child(2)').allTextContents(),
      )
      .toEqual(['desktop-original', 'local-only-pending']);
    await submit(desktop, 'desktop-followup');
    await expect
      .poll(() =>
        historyEntries.locator(':scope > span:nth-child(2)').allTextContents(),
      )
      .toEqual(['desktop-followup', 'desktop-original', 'local-only-pending']);

    await historyPanel
      .getByRole('button', { name: 'close', exact: true })
      .click();
    await expectEditorText(editor(mobile), 'draft-not-submitted');

    // Touch editing-row Up/Down buttons also page shared history and restore the draft.
    // （タッチ用の入力行にある上下ボタンでも共有履歴をたどれ、最後は下書きに戻る）
    const mobileUp = mobile.locator('[data-web-shell-mobile-caret-up]');
    const mobileDown = mobile.locator('[data-web-shell-mobile-caret-down]');
    await mobileUp.click();
    await expectEditorText(editor(mobile), 'desktop-followup');
    await mobileUp.click();
    await expectEditorText(editor(mobile), 'desktop-original');
    await mobileDown.click();
    await expectEditorText(editor(mobile), 'desktop-followup');
    await mobileDown.click();
    await expectEditorText(editor(mobile), 'draft-not-submitted');

    // The editing-row entry reaches the same shared history in one tap,
    // without opening the Add drawer first.
    // （入力行の履歴ボタンなら、先に「追加（Add）」ドロワーを開かなくても 1 タップで同じ共有履歴に届く）
    await mobile.locator('[data-web-shell-mobile-history]').click();
    await expect(historyEntries).toHaveCount(3);
    await expect(historyPanel).toContainText('desktop-followup');
    await expect(historyPanel).toContainText('desktop-original');
    await historyPanel
      .getByRole('button', { name: 'close', exact: true })
      .click();
    await expectEditorText(editor(mobile), 'draft-not-submitted');

    const persisted = await fetch(`${daemon.base}/workspace/input-history`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(persisted.status).toBe(200);
    await expect(persisted.json()).resolves.toMatchObject({
      entries: ['desktop-original', 'desktop-followup'],
    });
  } finally {
    await desktop?.close().catch(() => {});
    await context.close().catch(() => {});
  }
});
