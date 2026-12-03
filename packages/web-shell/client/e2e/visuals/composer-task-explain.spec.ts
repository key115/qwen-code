/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄（Composer）の上に出る「実行中タスクのチップ」と、
// 各タスクについて AI に説明を求める「?」ボタン（composer-task-explain）の visuals テスト。
// - 背景で動いているサブエージェント（Explore エージェント 2 件）とシェルコマンド（npm test 1 件）を
//   モックデーモンの workflowTasks として与え、チップに「2 local agents」「1 shell」と集約表示させる。
// - 「?」を押すと btw（"by the way" の略。本題を中断せずに脇道の質問をする機能）パネルに
//   モデルの説明（btwAnswer に設定した固定文）がストリーミング表示される。
// - 型 DaemonSessionAgentTaskStatus 等は @qwen-code/sdk/daemon（デーモン API の型定義）から取り込む。
import { expect, test } from '@playwright/test';
import type {
  DaemonSessionAgentTaskStatus,
  DaemonSessionShellTaskStatus,
} from '@qwen-code/sdk/daemon';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from '../utils/mockDaemon';
import {
  captureScreenshot,
  clearFocus,
  FIXED_CAPTURE_TIME,
  gotoSession,
  installScenario,
  resolveBaseURL,
  VISUAL_VIEWPORT,
  type VisualTheme,
} from './harness';

// 【補足】撮影用の固定ビューポートを全テストに適用する。
test.use({ viewport: { ...VISUAL_VIEWPORT } });

// Running-task elapsed derives from `now - startTime` on the frozen page
// clock, so the start instants come from the capture constant, not a
// hardcoded epoch that would render a months-long runtime.
// 実行中タスクの経過時間は、固定したページ時計上の `now - startTime` から求まる。そのため開始時刻は
// 撮影用の定数から作り、ハードコードした時刻（エポック）は使わない。そうしないと実行時間が数か月と表示されてしまう。
// 【補足】s(n) は秒をミリ秒に変換する小さなヘルパー。
const T0 = FIXED_CAPTURE_TIME.getTime();
const s = (n: number) => n * 1000;

// 【補足】バックグラウンドで実行中のサブエージェント 2 件（README.md と package.json を読む Explore エージェント）。
// recentActivities は直近のツール実行履歴で、タスク説明の材料として使われる。
const agentTasks: DaemonSessionAgentTaskStatus[] = [
  {
    kind: 'agent',
    id: 'task-readme',
    label: 'Read README.md',
    description: 'Reading README.md',
    status: 'running',
    startTime: T0 - s(74),
    runtimeMs: s(74),
    isBackgrounded: true,
    subagentType: 'Explore',
    toolUseId: 'agent-readme',
    prompt: 'Read README.md and summarize the project layout.',
    recentActivities: [
      { name: 'read_file', description: 'Read README.md', at: T0 - s(9) },
    ],
  },
  {
    kind: 'agent',
    id: 'task-package',
    label: 'Read package.json',
    description: 'Reading package.json',
    status: 'running',
    startTime: T0 - s(41),
    runtimeMs: s(41),
    isBackgrounded: true,
    subagentType: 'Explore',
    toolUseId: 'agent-package',
    prompt: 'Read package.json and list the build scripts.',
    recentActivities: [
      { name: 'read_file', description: 'Read package.json', at: T0 - s(6) },
    ],
  },
];

const shellTask: DaemonSessionShellTaskStatus = {
  kind: 'shell',
  id: 'task-shell',
  label: 'npm test',
  description: 'npm test',
  status: 'running',
  startTime: T0 - s(12),
  runtimeMs: s(12),
  command: 'npm test',
  cwd: '/workspace',
};

// 【補足】btw パネルに流れるモデルの回答（固定文）。パネルにこの文が表示されることを後で確認する。
const EXPLAIN_ANSWER =
  'Two Explore agents are reading README.md and package.json to prepare a repository orientation, while npm test runs the unit suite in the background. Next: combine the findings into a summary.';

// 【補足】トランスクリプト（ユーザー発話 → Agent ツール呼び出し 2 件 → シェル実行 → AI の返答 → ターン完了）と、
// 実行中タスク一覧・btw 回答をまとめたモックシナリオを作る。
function createComposerTaskExplainScenario() {
  return createWebShellDaemonScenario({
    workflowTasks: [...agentTasks, shellTask],
    btwAnswer: EXPLAIN_ANSWER,
    events: [
      userTextEvent('Prepare a repository orientation and run the tests.', {
        id: 1,
      }),
      toolCallEvent(
        'agent-readme',
        'Agent',
        { description: 'Read README.md', subagent_type: 'Explore' },
        { id: 2 },
      ),
      toolCallEvent(
        'agent-package',
        'Agent',
        { description: 'Read package.json', subagent_type: 'Explore' },
        { id: 3 },
      ),
      toolCallEvent(
        'shell-test',
        'run_shell_command',
        { command: 'npm test' },
        { id: 4 },
      ),
      assistantTextEvent('Both explorations and the test run are underway.', {
        id: 5,
      }),
      turnCompleteEvent('prompt-task-explain', { id: 6 }),
    ],
  });
}

// 【補足】`as const satisfies readonly VisualTheme[]` は、配列をリテラル型（'light' | 'dark'）のまま固定しつつ、
// VisualTheme の配列として妥当かを型チェックする TypeScript の書き方（Java には相当する構文が無い）。
for (const theme of [
  'light',
  'dark',
] as const satisfies readonly VisualTheme[]) {
  test(`composer task explain ${theme}`, async ({ page }, testInfo) => {
    const scenario = createComposerTaskExplainScenario();
    const daemon = await installScenario(
      page,
      scenario,
      resolveBaseURL(testInfo),
    );
    await gotoSession(page, scenario, daemon, theme);

    const chips = page.locator('[data-testid="composer-task-chips"]');
    await expect(chips).toBeVisible();
    await expect(chips.locator('[data-kind="agent"]')).toContainText(
      '2 local agents',
    );
    await expect(chips.locator('[data-kind="shell"]')).toContainText('1 shell');
    // Only the single-task shell chip carries a "?" at the chip row itself.
    // チップの行に直接「?」が付くのは、タスクが 1 件だけのシェルのチップのみ。
    // 【補足】複数件のエージェントチップは、開いた一覧の各行に「?」が付く（下で確認）。
    const chipExplain = chips.locator('[data-testid="composer-task-explain"]');
    await expect(chipExplain).toHaveCount(1);
    await expect(chipExplain).toBeVisible();
    await expect(chipExplain.locator('svg')).toHaveCount(1);
    await clearFocus(page);
    await captureScreenshot(page, `composer-task-explain-chips-${theme}`);

    // Keyboard focus lands on the "?" with the same ring as its chip; a
    // fill alone would be indistinguishable from hover in the light theme.
    // キーボードフォーカスは、チップと同じフォーカスリングを伴って「?」に移る。
    // 塗りつぶしだけだと、ライトテーマではホバー状態と見分けがつかなくなる。
    await chips.locator('[data-kind="shell"]').focus();
    await page.keyboard.press('Tab');
    await expect(chipExplain).toBeFocused();
    await captureScreenshot(page, `composer-task-explain-focus-${theme}`);

    // The multi-task chip opens a list with one "?" per row.
    // 複数タスクのチップは、行ごとに「?」が付いた一覧を開く。
    await chips.locator('[data-kind="agent"]').click();
    const list = page.locator('[data-testid="composer-task-list"]');
    await expect(list).toBeVisible();
    await expect(list.locator('[data-testid="composer-task-row"]')).toHaveCount(
      2,
    );
    const rowExplains = list.locator('[data-testid="composer-task-explain"]');
    await expect(rowExplains).toHaveCount(2);
    await expect(rowExplains.first()).toBeVisible();
    await expect(rowExplains.last()).toBeVisible();
    await captureScreenshot(page, `composer-task-explain-list-${theme}`);

    // Asking streams the model's explanation into the btw panel; the list
    // stays open so another task can be asked about next. The panel echoes
    // the short display line, never the composed fact dump.
    // 質問すると、モデルの説明が btw パネルにストリーミング表示される。一覧は開いたままなので、
    // 続けて別のタスクについて質問できる。パネルに表示されるのは短い表示用の 1 行であり、
    // モデルに渡すために組み立てた事実の羅列（'Task facts:' 以下）ではない。
    await list.locator('[data-testid="composer-task-explain"]').first().click();
    const panel = page.locator('[class*="btwPanel"]');
    await expect(panel).toContainText(EXPLAIN_ANSWER);
    await expect(panel).toContainText(
      'Explain what this task is doing: Read README.md',
    );
    await expect(panel).not.toContainText('Task facts:');
    await expect(list).toBeVisible();
    await captureScreenshot(page, `composer-task-explain-answer-${theme}`);
  });
}
