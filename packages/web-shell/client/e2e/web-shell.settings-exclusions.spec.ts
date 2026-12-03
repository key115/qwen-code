import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { DaemonWorkspaceSettingsStatus } from '@qwen-code/sdk/daemon';
import {
  spawnDaemon,
  type SpawnedDaemon,
} from '../../../../integration-tests/cli/_daemon-harness.js';
import { WEB_SHELL_SETTING_ITEM_IDS } from '../settings';
import { createWebShellDaemonScenario } from './utils/mockDaemon';
import {
  completeReplay,
  installScenario,
  resolveBaseURL,
  submitLocalCommand,
} from './visuals/harness';

// 【補足】このファイルの役割: Web Shell を埋め込むホスト側が URL の include（許可リスト）/ exclude（除外リスト）で
// 設定画面の項目を絞り込めることを検証する Playwright E2E テスト。
// 特徴: モックではなく本物のデーモン（packages/cli/dist/index.js）を integration-tests/cli/_daemon-harness.js の
// spawnDaemon() で 1 度だけ起動し、/workspace/settings の実際の設定項目定義（descriptor）を取得する。
// それをモックシナリオに渡してブラウザーに表示させることで、テスト内に設定スキーマのコピーを持たずに済み、
// デーモン側の定義変更とテストがずれない。項目 ID の一覧は ../settings.ts の WEB_SHELL_SETTING_ITEM_IDS。
// 事前に packages/cli のビルドが必要。Windows では POSIX 前提のハーネスのためスキップする。

const token = 'settings-exclusions-test';
let daemon: SpawnedDaemon | undefined;
let directory: string | undefined;
let settings: DaemonWorkspaceSettingsStatus;

// Each case declares its own expectations on the descriptor: `baseline` marks
// the unfiltered compatibility case, `language` whether the language row is
// expected, and `screenshot` which cases produce the design-doc PNGs, leaving
// `name` as only the artifact filename.
//
// 日本語
// 各ケースは自分の期待値を記述子に宣言する: `baseline` は絞り込みなし（互換性確認）のケース、
// `language` は言語設定の行が表示されるはずかどうか、`screenshot` は設計ドキュメント用の PNG を撮るケースを示す。
// `name` は成果物のファイル名としてだけ使う。
//
// 【補足】各ケースの意味:
// - default: exclude が空 → 全項目表示（従来どおり）。
// - exclude-all: 全項目 ID を除外 → 空状態の表示。
// - allowlist-desktop / allowlist-mobile: 言語とチャット幅の 2 項目だけ許可（デスクトップ／モバイル幅）。
// - empty-allowlist: include が空文字 → 何も許可しない（空状態）。include が「未指定」とは区別される。
// - conflict: 許可と除外の両方に言語がある → 除外が優先され、チャット幅だけが残る。
const cases: Array<{
  name: string;
  include?: string;
  exclude?: string;
  empty: boolean;
  mobile?: boolean;
  baseline?: boolean;
  language?: boolean;
  screenshot?: boolean;
}> = [
  {
    name: 'default',
    exclude: '',
    empty: false,
    baseline: true,
    screenshot: true,
  },
  {
    name: 'exclude-all',
    exclude: WEB_SHELL_SETTING_ITEM_IDS.join(','),
    empty: true,
  },
  {
    name: 'allowlist-desktop',
    include: 'setting:language,builtin:chat-width',
    empty: false,
    screenshot: true,
  },
  { name: 'empty-allowlist', include: '', empty: true, screenshot: true },
  {
    name: 'conflict',
    include: 'setting:language,builtin:chat-width',
    exclude: 'setting:language',
    empty: false,
    language: false,
  },
  {
    name: 'allowlist-mobile',
    include: 'setting:language,builtin:chat-width',
    empty: false,
    mobile: true,
    screenshot: true,
  },
];

// One daemon serves every case: spawning it per case would multiply the
// heaviest fixture in the suite. Each case is its own test so it owns a full
// timeout budget and a failure names the case instead of reporting a bare
// timeout somewhere in a twelve-navigation loop (#16065).
//
// 日本語
// 1 つのデーモンを全ケースで共有する: ケースごとに起動すると、スイートで最も重いフィクスチャを何倍にも
// 増やしてしまう。各ケースは独立した test にして、それぞれが丸ごとのタイムアウト予算を持ち、失敗時には
// 12 回のページ遷移ループのどこかで単にタイムアウトしたと報告するのではなく、ケース名が分かるようにする（#16065）。
//
// 【補足】beforeAll（JUnit の @BeforeAll 相当）で一時ディレクトリを作り、QWEN_HOME 等をその中に向けて
// 利用者の実環境の設定を汚さないようにデーモンを起動する。取得した設定に 'omni.enabled' が含まれることを
// 確かめ、baseline ケースで「Enable Omni Media Delivery」が表示されるかの前提にしている。
test.beforeAll(async () => {
  test.skip(process.platform === 'win32', 'Daemon harness requires POSIX');
  directory = await mkdtemp(join(tmpdir(), 'qwen-settings-exclusions-'));
  daemon = await spawnDaemon({
    workspaceCwd: directory,
    token,
    cliBin: fileURLToPath(
      new URL('../../../cli/dist/index.js', import.meta.url),
    ),
    bootTimeoutMs: 30_000,
    env: {
      QWEN_HOME: join(directory, 'config'),
      QWEN_RUNTIME_DIR: join(directory, 'runtime'),
    },
  });
  const response = await fetch(`${daemon.base}/workspace/settings`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });
  expect(response.status).toBe(200);
  settings = (await response.json()) as DaemonWorkspaceSettingsStatus;
  expect(settings.settings.some(({ key }) => key === 'omni.enabled')).toBe(
    true,
  );
});

// 【補足】全テスト後にデーモンプロセスを終了し、一時ディレクトリを削除する（プロセスやファイルの残留防止）。
test.afterAll(async () => {
  const spawned = daemon;
  daemon = undefined;
  await spawned?.dispose();
  if (directory) {
    await rm(directory, { recursive: true, force: true });
    directory = undefined;
  }
});

for (const scenarioCase of cases) {
  test(`live daemon settings honor host inclusion and exclusion lists: ${scenarioCase.name} @smoke`, async ({
    page,
  }, testInfo) => {
    // Use live descriptors with the existing browser harness: no copied schema
    // or hidden-key list can drift independently from the daemon and page.
    // （本物のデーモンから得た設定記述子を既存のブラウザー用ハーネスで使う。こうすれば、テスト内にコピーした
    // スキーマや非表示キーの一覧が、デーモンやページと無関係に食い違っていくことが起こらない）
    //
    // 【補足】手順: モデル一覧と live/setup は不要なので固定応答にし、include/exclude をクエリに載せて
    // settings-harness.html を開く → 再生完了を通知 → /settings コマンドで設定画面を開く →
    // Workspace / User の両タブで、表示されるナビゲーション項目と設定行がケースの期待どおりかを確認する。
    const scenario = createWebShellDaemonScenario({ settings });
    const mock = await installScenario(
      page,
      scenario,
      resolveBaseURL(testInfo),
    );
    await page.route('**/workspace/models', (route) =>
      route.fulfill({ json: { models: [] } }),
    );
    await page.route('**/live/setup', (route) =>
      route.fulfill({
        status: 404,
        json: { error: 'not available in fixture' },
      }),
    );
    await page.setViewportSize(
      scenarioCase.mobile
        ? { width: 390, height: 844 }
        : { width: 1280, height: 900 },
    );
    const params = new URLSearchParams({ sessionId: scenario.sessionId });
    if (scenarioCase.include !== undefined) {
      params.set('include', scenarioCase.include);
    }
    if (scenarioCase.exclude !== undefined) {
      params.set('exclude', scenarioCase.exclude);
    }
    const loaded = page.waitForResponse(
      (res) =>
        res.url().endsWith('/workspace/settings') &&
        res.request().method() === 'GET',
    );
    await page.goto(`/e2e/settings-harness.html?${params}`);
    await completeReplay(
      page,
      mock,
      scenario.sessionId,
      scenario.events.length,
    );
    await submitLocalCommand(page, '/settings');
    await loaded;
    const nav = page.getByRole('navigation', { name: 'Settings' });
    for (const scope of ['Workspace', 'User']) {
      await page.getByRole('tab', { name: scope, exact: true }).click();
      if (scenarioCase.baseline) {
        await nav.getByRole('button', { name: /^Experimental/ }).click();
        await expect(
          page.getByText('Enable Omni Media Delivery', { exact: true }),
        ).toBeVisible();
      } else if (scenarioCase.empty) {
        await expect(nav.getByRole('button')).toHaveCount(0);
        await expect(page.locator('[data-slot="empty"]')).toBeVisible();
      } else {
        const languageIncluded = scenarioCase.language ?? true;
        await expect(nav.getByRole('button')).toHaveCount(
          languageIncluded ? 2 : 1,
        );
        if (languageIncluded) {
          await nav.getByRole('button', { name: /^General/ }).click();
          await expect(
            page.getByText('Language: UI', { exact: true }),
          ).toBeVisible();
          await expect(page.getByRole('combobox')).toHaveCount(1);
        } else {
          await expect(
            nav.getByRole('button', { name: /^General/ }),
          ).toHaveCount(0);
        }
        await nav.getByRole('button', { name: /^UI/ }).click();
        await expect(
          page.getByText('Chat width', { exact: true }),
        ).toBeVisible();
        await expect(page.getByRole('combobox')).toHaveCount(1);
        await expect(
          page.getByText('Task notifications', { exact: true }),
        ).toHaveCount(0);
      }
    }
    if (scenarioCase.baseline) {
      await nav.getByRole('button', { name: /^UI/ }).click();
      await expect(page.getByText('Chat width', { exact: true })).toBeVisible();
    }
    if (scenarioCase.screenshot) {
      await page.screenshot({
        path: testInfo.outputPath(`${scenarioCase.name}.png`),
        fullPage: true,
        animations: 'disabled',
      });
    }
  });
}
