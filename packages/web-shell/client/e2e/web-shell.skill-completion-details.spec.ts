/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 入力欄（コンポーザー）で `/` を打ったときのスラッシュコマンド補完一覧と、
// 候補にホバーしたときの詳細パネル（[data-web-shell-slash-detail]）の Playwright E2E テスト。
// 対象は「スキル（skill）」: 拡張機能（Extension）に同梱されたスキルは `拡張名:スキル名` という
// 修飾名（qualified name）を持つが、一覧ではスキル名だけを見せ、所属する拡張名は詳細パネルの
// バッジ（extension badge）として分けて表示する、という UI 仕様を検証する。
// - 長い（区切りの無い）名前が横にはみ出さず折り返されること
// - 拡張バッジが説明文と見た目で区別できること（色・背景・太さ・枠線）
// - 選択時はエディタに修飾名がそのまま挿入されること
// デーモン側のコマンド一覧（supportedCommands）とスキル一覧（skills）は ./utils/mockDaemon.ts のシナリオで与える。

test('wraps Skill details and separates the owning Extension', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const extension = 'dataworks-data-analysis-extension';
  const skill =
    'dataanalysis-personal-directory-with-a-very-long-unbroken-skill-name';
  const qualifiedName = `${extension}:${skill}`;
  const standalone = 'standalone-skill-with-a-very-long-unbroken-name';
  const colonName = 'analysis:report';
  const description = 'Manage SQL, Markdown, Jupyter Notebook, and HTML files.';
  // 【補足】4 種類の候補を用意する:
  // 1. qualifiedName: 拡張機能付きスキル（`拡張名:スキル名`、非常に長い名前）
  // 2. standalone: 拡張に属さない単独スキル（長い名前）
  // 3. ordinary-command: スキルではない普通のコマンド（比較用）
  // 4. colonName: 名前に `:` を含むが拡張に属さないスキル（`:` だけで拡張名と誤認しないことの確認）
  // _meta.source はコマンドの出どころ、availableSkills はスキルとして扱う名前の一覧。
  // skills.skills 側の extensionName が、詳細パネルに出す拡張名の情報源になる。
  // `as const` はリテラル型（'skill' など）に固定する TS の構文で、文字列型に広がって型エラーになるのを防ぐ。
  const scenario = createWebShellDaemonScenario({
    supportedCommands: {
      availableCommands: [
        {
          name: qualifiedName,
          description,
          input: { hint: '<request>' },
          _meta: { source: 'plugin-command' },
        },
        {
          name: standalone,
          description,
          input: { hint: '<request>' },
          _meta: { source: 'skill' },
        },
        {
          name: 'ordinary-command',
          description: 'Ordinary command description.',
          input: { hint: '<request>' },
          _meta: { source: 'plugin-command' },
        },
        {
          name: colonName,
          description,
          input: { hint: '<request>' },
          _meta: { source: 'skill' },
        },
      ],
      availableSkills: [qualifiedName, standalone, colonName],
    },
    skills: {
      skills: [
        {
          kind: 'skill',
          name: qualifiedName,
          description,
          level: 'extension',
          status: 'ok',
          modelInvocable: true,
          extensionName: extension,
        },
        ...[standalone, colonName].map((name) => ({
          kind: 'skill' as const,
          name,
          description,
          level: 'user' as const,
          status: 'ok' as const,
          modelInvocable: true,
        })),
      ],
    },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}`);
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId, replayedCount: 0 }),
  );
  // 【補足】入力欄は CodeMirror エディタ（.cm-content が編集領域）。`/` を入力して補完一覧を開く。
  // 一覧の候補ではスキル名だけを表示し、拡張名は含めないことを確認する。
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await expect(editor).toBeVisible();
  await editor.fill('/');
  const option = page.getByRole('option').filter({ hasText: `/${skill}` });
  await expect(option).toBeVisible();
  const optionLabel = option.locator(':scope > span').first();
  await expect(optionLabel).toContainText(`/${skill}`);
  await expect(option).not.toContainText(extension);
  await option.hover();
  const detail = page.locator('[data-web-shell-slash-detail]');
  await expect(detail).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('extension-skill.png') });
  const title = detail.getByText(new RegExp(`^/?${skill}$`));
  await expect(title).toBeVisible();
  const extensionBadge = detail.getByText(extension, { exact: true });
  await expect(extensionBadge).toBeVisible();
  const descriptionBlock = detail.getByText(description, { exact: true });
  await expect(descriptionBlock).toBeVisible();
  // 【補足】詳細パネルのタイトルの折り返し確認:
  // - 高さが 1 行分の line-height より大きい → 複数行に折り返されている
  // - scrollWidth <= clientWidth → 横方向にはみ出していない
  // - white-space が nowrap ではない
  const layout = await title.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      height: element.getBoundingClientRect().height,
      lineHeight: Number.parseFloat(style.lineHeight),
      width: element.clientWidth,
      scrollWidth: element.scrollWidth,
      whiteSpace: style.whiteSpace,
    };
  });
  expect(layout.height).toBeGreaterThan(layout.lineHeight);
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.width);
  expect(layout.whiteSpace).not.toBe('nowrap');
  // 【補足】拡張バッジと説明文の計算済みスタイルを比べ、バッジが「色・背景色が異なる、
  // 文字が太い、枠線がある」ことで視覚的に区別できるかを確認する。
  const extensionStyle = await extensionBadge.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      color: style.color,
      backgroundColor: style.backgroundColor,
      fontWeight: Number.parseFloat(style.fontWeight),
      borderTopWidth: Number.parseFloat(style.borderTopWidth),
      width: element.clientWidth,
      scrollWidth: element.scrollWidth,
    };
  });
  const descriptionStyle = await descriptionBlock.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      color: style.color,
      backgroundColor: style.backgroundColor,
      fontWeight: Number.parseFloat(style.fontWeight),
    };
  });
  expect(extensionStyle.scrollWidth).toBeLessThanOrEqual(extensionStyle.width);
  expect(extensionStyle.color).not.toBe(descriptionStyle.color);
  expect(extensionStyle.backgroundColor).not.toBe(
    descriptionStyle.backgroundColor,
  );
  expect(extensionStyle.fontWeight).toBeGreaterThan(
    descriptionStyle.fontWeight,
  );
  expect(extensionStyle.borderTopWidth).toBeGreaterThan(0);
  // 【補足】候補を選ぶと、表示は短い名前でもエディタには修飾名（拡張名:スキル名）が挿入される。
  // 拡張名を省くと別のスキルと衝突しうるため、実際に送る名前は完全な名前である必要がある。
  await option.click();
  await page.keyboard.insertText('test-request');
  await expect(editor).toHaveText(`/${qualifiedName} test-request`);

  // 【補足】単独スキル: 一覧のラベルがはみ出さず、詳細パネルに拡張バッジが出ないこと。
  await editor.fill('/');
  const standaloneOption = page
    .getByRole('option')
    .filter({ hasText: standalone });
  const standaloneLabel = standaloneOption.locator(':scope > span').first();
  await expect(standaloneLabel).toContainText(standalone);
  const labelLayout = await standaloneLabel.evaluate((label) => ({
    width: label.clientWidth,
    scrollWidth: label.scrollWidth,
  }));
  expect(labelLayout.scrollWidth).toBeLessThanOrEqual(labelLayout.width);
  await standaloneOption.hover();
  await expect(detail.getByText(new RegExp(`^/?${standalone}$`))).toBeVisible();
  await expect(detail).not.toContainText(extension);

  // 【補足】名前に `:` を含むだけのスキル（analysis:report）は拡張扱いせず、バッジを出さないこと。
  // 次の ordinary-command は通常コマンドでも詳細パネルが名前と説明を表示することの確認。
  await page
    .getByRole('option')
    .filter({ hasText: `/${colonName}` })
    .hover();
  await expect(detail.getByText(new RegExp(`^/?${colonName}$`))).toBeVisible();
  await expect(detail).not.toContainText(extension);

  await page
    .getByRole('option')
    .filter({ hasText: '/ordinary-command' })
    .hover();
  await expect(detail).toContainText('/ordinary-command');
  await expect(detail).toContainText('Ordinary command description.');

  // 【補足】「New session」でセッション未作成のワークスペース画面（URL が `/`）に移っても、
  // 同じ補完と拡張バッジが表示されること。最後に POST /session が 0 件であることを確認し、
  // 補完一覧を出すだけでセッションが勝手に作られない（下書き状態のまま）ことを保証する。
  await page.getByRole('button', { name: 'New session', exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await editor.fill('/');
  await expect(option).toBeVisible();
  await expect(option).not.toContainText(extension);
  await option.hover();
  await expect(title).toBeVisible();
  await expect(extensionBadge).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('workspace-extension-skill.png'),
  });
  expect(
    daemon.requests.filter(
      (request) => request.method === 'POST' && request.path === '/session',
    ),
  ).toHaveLength(0);
});

test('keeps Extension badge visually distinct in light theme and without description', async ({
  page,
}, testInfo) => {
  // 【補足】2 つ目のテスト: ライトテーマ + 中国語 UI でも拡張バッジが説明文と区別できること、
  // および説明文が空のスキルでも詳細パネルに名前と拡張バッジが出ることを確認する。
  // addInitScript() はページ読み込み前に毎回実行されるスクリプトで、localStorage に
  // テーマと言語を書いておくことで、アプリ起動時からその設定で描画させる。
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.addInitScript(() => {
    localStorage.setItem('qwen-code-web-shell-theme', 'light');
    localStorage.setItem('qwen-code-web-shell-language', 'zh-CN');
  });
  const extension = 'dataworks-suite';
  const withDescSkill = 'sql-review';
  const noDescSkill = 'quick-export';
  const description = '检查 SQL 查询并生成优化建议。';
  const scenario = createWebShellDaemonScenario({
    supportedCommands: {
      availableCommands: [
        {
          name: `${extension}:${withDescSkill}`,
          description,
          _meta: { source: 'plugin-command' },
        },
        {
          name: `${extension}:${noDescSkill}`,
          description: '',
          _meta: { source: 'plugin-command' },
        },
      ],
      availableSkills: [
        `${extension}:${withDescSkill}`,
        `${extension}:${noDescSkill}`,
      ],
    },
    skills: {
      skills: [
        {
          kind: 'skill',
          name: `${extension}:${withDescSkill}`,
          description,
          level: 'extension',
          status: 'ok',
          modelInvocable: true,
          extensionName: extension,
        },
        {
          kind: 'skill',
          name: `${extension}:${noDescSkill}`,
          description: '',
          level: 'extension',
          status: 'ok',
          modelInvocable: true,
          extensionName: extension,
        },
      ],
    },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}`);
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId, replayedCount: 0 }),
  );
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await expect(editor).toBeVisible();
  await editor.fill('/');

  const withDescOption = page
    .getByRole('option')
    .filter({ hasText: `/${withDescSkill}` });
  await expect(withDescOption).toBeVisible();
  await expect(withDescOption).not.toContainText(extension);
  await withDescOption.hover();

  const detail = page.locator('[data-web-shell-slash-detail]');
  await expect(detail).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('extension-skill-light-zh.png'),
  });
  const extensionBadge = detail.getByText(extension, { exact: true });
  const descriptionBlock = detail.getByText(description, { exact: true });
  await expect(extensionBadge).toBeVisible();
  await expect(descriptionBlock).toBeVisible();
  // 【補足】Promise.all で 2 つの evaluate を並行実行し、両方の結果を配列の分割代入で受け取る。
  const [extensionStyle, descriptionStyle] = await Promise.all([
    extensionBadge.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        color: style.color,
        backgroundColor: style.backgroundColor,
        fontWeight: Number.parseFloat(style.fontWeight),
        borderTopWidth: Number.parseFloat(style.borderTopWidth),
      };
    }),
    descriptionBlock.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        color: style.color,
        backgroundColor: style.backgroundColor,
        fontWeight: Number.parseFloat(style.fontWeight),
      };
    }),
  ]);
  expect(extensionStyle.color).not.toBe(descriptionStyle.color);
  expect(extensionStyle.backgroundColor).not.toBe(
    descriptionStyle.backgroundColor,
  );
  expect(extensionStyle.fontWeight).toBeGreaterThan(
    descriptionStyle.fontWeight,
  );
  expect(extensionStyle.borderTopWidth).toBeGreaterThan(0);

  // 【補足】説明文が空のスキル: 説明が無くても詳細パネルが崩れず、名前と拡張バッジは表示されること。
  const noDescOption = page
    .getByRole('option')
    .filter({ hasText: `/${noDescSkill}` });
  await expect(noDescOption).toBeVisible();
  await expect(noDescOption).not.toContainText(extension);
  await noDescOption.hover();
  await expect(detail.getByText(noDescSkill, { exact: true })).toBeVisible();
  await expect(detail.getByText(extension, { exact: true })).toBeVisible();
});
