/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: AI からの質問パネル（ask_user_question ツール）に付いている
// 「詳細を聞く（Ask for details / 问细节）」ボタンのビジュアルテスト。
// - visuals スイート（playwright.visuals.config.ts で実行、通常の e2e とは別）に属し、
//   captureScreenshot() で撮った画像は CI で変更前後（before/after）の見た目比較に使われる。
// - バックエンド（デーモン）は ../utils/mockDaemon.ts のモックで置き換え、SSE で権限要求イベントを流し込む。
// - 検証内容: ボタンを押すと「サイドタスク（本題と並行して質問の意味を AI に尋ねる別セッション）」が開き、
//   元の質問には回答されず保留のまま残ること。狭い画面でもボタンがはみ出さず押せること。
import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  permissionRequestEvent,
} from '../utils/mockDaemon';
import {
  captureScreenshot,
  gotoSession,
  installScenario,
  resolveBaseURL,
  VISUAL_VIEWPORT,
  type VisualTheme,
} from './harness';

// 【補足】このファイルの全テストで撮影用の固定ビューポートを使う（スクリーンショットの比較を安定させるため）。
test.use({ viewport: { ...VISUAL_VIEWPORT } });

const THEMES: readonly VisualTheme[] = ['dark', 'light'];

// Same wire shape the browser-notifications spec uses for a live AskUser
// question: toolCall._meta.toolName plus rawInput.questions.
// 実行中の AskUser 質問として、browser-notifications の spec と同じ通信データの形
// （toolCall._meta.toolName と rawInput.questions）を使う。
// 【補足】AskUser は「AI がユーザーに選択肢付きで質問する」ツール。デーモンからは権限要求（permission request）
// イベントとして届くため、permissionRequestEvent() で包んで作る。質問文は中国語 UI の表示確認用に中国語にしている
// （「キャッシュにはどのストレージバックエンドを使うか？」の意）。
function askUserQuestionEvent(sessionId: string) {
  return permissionRequestEvent('ask-details-visual', {
    id: 1,
    sessionId,
    toolCall: {
      toolCallId: 'ask-details-visual',
      title: 'Ask user 1 question',
      kind: 'think',
      _meta: { toolName: 'ask_user_question' },
      rawInput: {
        questions: [
          {
            header: 'Backend',
            question: '缓存用哪种存储后端？',
            options: [
              { label: 'SQLite', description: '本地文件数据库，无需额外服务' },
              { label: 'Redis', description: '内存存储，需要常驻服务' },
            ],
          },
        ],
      },
    },
  });
}

// 【補足】ダーク/ライトの両テーマで撮影する。
// 手順: (1) シナリオに 'session_side_task' 機能を追加して、サイドタスク作成 API をモックする
// (2) 中国語 UI でセッションを開き、質問イベントを送る (3) 「问细节」ボタンの表示とツールチップ文言を確認して撮影
// (4) ボタンを押してサイドタスクのタブが開くことを確認して撮影 (5) 元の質問パネルがまだ残っていることを確認
for (const theme of THEMES) {
  test(`ask-user details action opens a side task (${theme})`, async ({
    page,
  }, testInfo) => {
    const scenario = createWebShellDaemonScenario({ events: [] });
    scenario.capabilities.features.push('session_side_task');
    const daemon = await installScenario(
      page,
      scenario,
      resolveBaseURL(testInfo),
    );
    await page.route(`**/session/${scenario.sessionId}/side-task`, (route) =>
      route.fulfill({
        json: {
          sessionId: 'ask-details-side-task',
          workspaceCwd: scenario.workspaceCwd,
          attached: false,
          clientId: 'side-task-fixture-client',
          createdAt: '2026-11-06T00:00:00.000Z',
          hasActivePrompt: false,
          displayName: 'Side task',
          parentSessionId: scenario.sessionId,
          state: scenario.state,
        },
      }),
    );
    await gotoSession(page, scenario, daemon, theme, { language: 'zh-CN' });
    await daemon.sendEvent(askUserQuestionEvent(scenario.sessionId));

    const panel = page.locator('[data-web-shell-ask-panel]');
    await expect(panel).toBeVisible();
    const details = panel.getByRole('button', { name: '问细节' });
    await expect(details).toBeVisible();
    await expect(details).toHaveAttribute(
      'title',
      '打开侧边任务，在作答前解释这个问题',
    );
    await captureScreenshot(page, `ask-user-details-panel-${theme}`);

    await details.click();
    await expect(page.locator('button[title="侧边任务"]')).toBeVisible();
    await captureScreenshot(page, `ask-user-details-side-task-${theme}`);
    // The question stays pending: the details action never answers it.
    // 質問は保留のまま残る。「詳細を聞く」操作は質問に回答しない。
    await expect(panel).toBeVisible();
    await expect(panel.getByText('缓存用哪种存储后端？')).toBeVisible();
  });
}

test.describe('narrow viewport', () => {
  test.use({ viewport: { width: 320, height: 700 } });

  // A flex-end row without wrap overflows to the LEFT, which scrollWidth
  // does not report — assert every action button's box stays inside the
  // panel instead, and prove the details button is actually clickable.
  // 折り返しなしの flex-end（右寄せ）の行は「左側」にはみ出すが、scrollWidth はそれを検出しない。
  // そのため、各アクションボタンの矩形がパネル内に収まっていることを直接 assert し、
  // さらに詳細ボタンが実際にクリックできることを確かめる。
  // 【補足】質問が 2 つあるとボタンが増えて横幅が足りなくなりやすい。320px 幅でそれを再現している。
  test('details button stays reachable on a multi-question panel', async ({
    page,
  }, testInfo) => {
    const scenario = createWebShellDaemonScenario({
      events: [
        permissionRequestEvent('ask-details-narrow', {
          id: 1,
          toolCall: {
            toolCallId: 'ask-details-narrow',
            title: 'Ask user 2 questions',
            kind: 'think',
            _meta: { toolName: 'ask_user_question' },
            rawInput: {
              questions: [
                {
                  header: 'Backend',
                  question:
                    'Which storage backend should the session cache use?',
                  options: [
                    { label: 'SQLite', description: 'Local file database' },
                    { label: 'Redis', description: 'In-memory store' },
                  ],
                },
                {
                  header: 'TTL',
                  question: 'How long should entries live?',
                  options: [
                    { label: '5 minutes', description: 'Short' },
                    { label: '1 hour', description: 'Long' },
                  ],
                },
              ],
            },
          },
        }),
      ],
    });
    scenario.capabilities.features.push('session_side_task');
    const daemon = await installScenario(
      page,
      scenario,
      resolveBaseURL(testInfo),
    );
    await page.route(`**/session/${scenario.sessionId}/side-task`, (route) =>
      route.fulfill({
        json: {
          sessionId: 'ask-details-narrow-side-task',
          workspaceCwd: scenario.workspaceCwd,
          attached: false,
          clientId: 'side-task-fixture-client',
          createdAt: '2026-11-06T00:00:00.000Z',
          hasActivePrompt: false,
          displayName: 'Side task',
          parentSessionId: scenario.sessionId,
          state: scenario.state,
        },
      }),
    );
    await gotoSession(page, scenario, daemon, 'dark', { language: 'en' });
    const panel = page.locator('[data-web-shell-ask-panel]');
    await expect(panel).toBeVisible();

    // 【補足】ブラウザ内で各ボタンの左右の余白（パネル端からの距離）を計算し、負の値（はみ出し）のものだけを集める。
    // `class*="actions"` は CSS Modules でクラス名にハッシュが付くため、部分一致で探している。
    const overflow = await panel.evaluate((el) => {
      const panelRect = el.getBoundingClientRect();
      const actions = el.querySelector('div[class*="actions"]')!;
      return Array.from(actions.querySelectorAll('button'))
        .map((b) => {
          const r = b.getBoundingClientRect();
          return {
            text: (b.textContent || '').trim().slice(0, 20),
            left: Math.round(r.left - panelRect.left),
            right: Math.round(panelRect.right - r.right),
          };
        })
        .filter((b) => b.left < 0 || b.right < 0);
    });
    expect(overflow).toEqual([]);

    const details = panel.getByRole('button', { name: 'Ask for details' });
    await expect(details).toBeVisible();
    await details.click();
    await expect(page.locator('button[title="Side task"]')).toBeVisible();
  });
});
