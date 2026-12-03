import { expect, test } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: Web Shell の「ファイル変更カード」（エージェントの write_file 等で
// 編集されたファイルを一覧表示するカード、例: "Edited 3 files"）と「Changes」レビュー画面が、
// ワークスペース外のファイルや .gitignore で無視されるファイルを除外して表示することを検証する
// Playwright E2E テスト。Git の無視判定は daemon の POST .../git/check-ignore に問い合わせる仕組みで、
// ここでは page.route() でそのエンドポイントを横取りして応答を固定している。

// A simulated daemon verifies UI behavior; real Git is covered by route tests.
// 模擬 daemon で UI の振る舞いを検証する。実際の Git の挙動はルート（サーバー側 API）のテストでカバーしている。
//
// 【補足】onlyNoise=false / true の 2 パターンでテストを生成する:
//   - false: 表示すべきファイル 3 件 + 除外すべき「ノイズ」ファイルが混在するターン
//   - true : ターン全体がノイズだけのケース。カード自体が表示されないことを、後続の
//            制御用ターン（control.ts を書き込む）のカードが 1 枚だけ出ることで間接的に確かめる
// ノイズとなるパス:
//   - ignored.log / .qwen/tmp/helper.py … check-ignore で「無視」と返す
//   - ${cwd}-other/outside.ts … cwd と前方一致するが別ディレクトリ（単純な startsWith 判定の誤りを検出）
//   - /Users/example/.qwen/memory/feedback.md … ワークスペース外の絶対パス
for (const onlyNoise of [false, true]) {
  test(`file change cards exclude external and Git-ignored files${onlyNoise ? ' when a turn only contains noise' : ''}`, async ({
    page,
    baseURL,
  }, testInfo) => {
    const cwd = '/tmp/qwen-file-changes';
    const visible = onlyNoise
      ? []
      : ['src/app.ts', 'tracked.log', 'tmp-script.sh'];
    const paths = [
      ...visible.map((file) => `${cwd}/${file}`),
      `${cwd}/ignored.log`,
      `${cwd}/.qwen/tmp/helper.py`,
      `${cwd}-other/outside.ts`,
      '/Users/example/.qwen/memory/feedback.md',
    ];
    const controlEvents = onlyNoise
      ? [
          userTextEvent('Create a visible control file.', {
            id: paths.length + 4,
          }),
          toolCallEvent(
            'control-write',
            'write_file',
            { file_path: `${cwd}/control.ts`, content: 'control\n' },
            {
              id: paths.length + 5,
              rawOutput: { originalContent: '', newContent: 'control\n' },
            },
          ),
          assistantTextEvent('Control ready.', { id: paths.length + 6 }),
          turnCompleteEvent('control', { id: paths.length + 7 }),
        ]
      : [];
    const scenario = createWebShellDaemonScenario({
      workspaceCwd: cwd,
      events: [
        userTextEvent('Update the project and auxiliary files.', {
          id: 1,
        }),
        ...paths.map((file_path, index) =>
          toolCallEvent(
            `write-${index}`,
            'write_file',
            { file_path, content: 'one line\n' },
            {
              id: index + 2,
              rawOutput: { originalContent: '', newContent: 'one line\n' },
            },
          ),
        ),
        assistantTextEvent('Project updated.', {
          id: paths.length + 2,
        }),
        turnCompleteEvent('file-changes', { id: paths.length + 3 }),
        ...controlEvents,
      ],
    });
    scenario.capabilities.features.push(
      'workspace_git_check_ignore',
      'workspace_qualified_rest_core',
    );
    scenario.transcriptPage = { events: scenario.events, hasMore: false };
    await page.setViewportSize({ width: 1500, height: 1000 });
    await installMockDaemon(page, scenario, { baseURL });
    // 【補足】batches: check-ignore に送られたパスのバッチを記録する（相対パスで送られることを後で検証）。
    // releases / holdRequests: リロード後の check-ignore 応答を保留するためのゲート。
    // 判定結果が返るまでは（ノイズが紛れ込む可能性があるので）カードを表示しないことを確認する。
    const batches: string[][] = [];
    const releases: Array<() => void> = [];
    let holdRequests = false;
    await page.route('**/git/check-ignore*', async (route) => {
      const body = route.request().postDataJSON() as { paths: string[] };
      batches.push(body.paths);
      if (holdRequests)
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
      await route.fulfill({
        json: { ignoredPaths: ['ignored.log', '.qwen/tmp/helper.py'] },
      });
    });
    await page.goto(`/session/${scenario.sessionId}?lang=en`);
    await expect(
      page.getByText('Project updated.', { exact: true }),
    ).toBeVisible();
    await expect.poll(() => batches.length).toBeGreaterThan(0);
    const rows = page.locator('[class*="fileRow"]');
    await expect(rows).toHaveCount(onlyNoise ? 1 : visible.length);
    await expect
      .poll(() => [...new Set(batches.flat())].sort())
      .toEqual(
        [
          ...visible,
          'ignored.log',
          '.qwen/tmp/helper.py',
          ...(onlyNoise ? ['control.ts'] : []),
        ].sort(),
      );
    expect(batches.flat().every((path) => !path.startsWith('/'))).toBe(true);
    if (!onlyNoise) {
      await expect(
        page.getByText('Edited 3 files', { exact: true }),
      ).toBeVisible();
      await expect(rows).toHaveText([
        'src/app.ts+1-0',
        'tracked.log+1-0',
        'tmp-script.sh+1-0',
      ]);
      await page.screenshot({
        path: testInfo.outputPath('filtered-card.png'),
        fullPage: true,
      });
      await page.getByRole('button', { name: 'Changes', exact: true }).click();
      const reviewRows = page.locator('[class*="reviewRowToggle"]');
      await expect(reviewRows).toHaveCount(3);
      await expect(reviewRows.nth(0)).toHaveAttribute(
        'aria-label',
        `${cwd}/src/app.ts`,
      );
      await expect(reviewRows.nth(1)).toHaveAttribute(
        'aria-label',
        `${cwd}/tracked.log`,
      );
      await expect(reviewRows.nth(2)).toHaveAttribute(
        'aria-label',
        `${cwd}/tmp-script.sh`,
      );
      // 【補足】リロードして check-ignore の応答を保留 → その間ファイル行が 0 件であること、
      // 応答を解放すると元どおり 3 件表示されることを確認する（判定前の誤表示防止）。
      holdRequests = true;
      await page.reload();
      await expect.poll(() => releases.length).toBeGreaterThan(0);
      await expect(page.locator('[class*="fileRow"]')).toHaveCount(0);
      holdRequests = false;
      for (const release of releases.splice(0)) release();
      await expect(
        page.getByText('Edited 3 files', { exact: true }),
      ).toBeVisible();
      await expect(page.locator('[class*="reviewRowToggle"]')).toHaveCount(3);
    } else {
      await expect(rows).toHaveText(['control.ts+1-0']);
      await expect(page.getByText(/^Edited \d+ files$/)).toHaveCount(1);
    }
  });
}
