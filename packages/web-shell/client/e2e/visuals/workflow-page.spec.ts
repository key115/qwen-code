/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell の「Workflows」ページのビジュアルキャプチャ（スクリーンショット撮影）用 spec。
// PR の見た目の before/after 比較（visuals プレビュー）のために、light/dark の各テーマで
// Saved（保存済みワークフロー一覧）→ 定義の詳細とソース表示 → Running（実行中の依存グラフ）
// → History（過去の実行）の 4 画面を撮影する。
// - 実行設定は packages/web-shell/playwright.visuals.config.ts（通常の playwright.config.ts は visuals/** を除外）。
// - 本物のデーモンは使わず、../utils/mockDaemon.ts の createWebShellDaemonScenario() で作った
//   シナリオを ./harness.ts の installScenario() でページの通信に差し込む（モック）。
// - 合否判定は expect によるアサーションのみで、撮影画像の差分比較は別の仕組み（visuals プレビュー）が行う。

import { expect, test } from '@playwright/test';
import type { DaemonSessionWorkflowTaskStatus } from '@qwen-code/sdk/daemon';
import { createWebShellDaemonScenario } from '../utils/mockDaemon';
import {
  captureScreenshot,
  gotoSession,
  installScenario,
  resolveBaseURL,
  VISUAL_VIEWPORT,
  type VisualTheme,
} from './harness';

// 【補足】このファイル内の全テストのブラウザ表示サイズを固定（1280x800）。サイズが揺れると撮影画像が比較できない。
test.use({ viewport: { ...VISUAL_VIEWPORT } });

// Fixed clock so the captured timestamps and runtimes are identical between
// the base and head render passes of the visuals preview.
//
// 日本語
// 時刻を固定値にしておくことで、visuals プレビューの base（変更前）と head（変更後）の
// 2 回の描画で、画面に出るタイムスタンプや経過時間が完全に一致するようにする。
// 【補足】T0 はエポックミリ秒（2025 年 8 月頃）。s(n) は「n 秒」をミリ秒に変換する小さなヘルパー。
const T0 = 1_756_100_000_000;
const s = (n: number) => n * 1000;

// 【補足】ワークフロー実行状態（DaemonSessionWorkflowTaskStatus）の既定値を作り、overrides で必要な項目だけ上書きする
// ファクトリ関数。Partial<T> は「T の全プロパティを省略可能にした型」（Java のビルダーで一部だけ設定するイメージ）。
// 末尾の `...overrides`（スプレッド構文）で、既定値の後に渡された値が上書きされる。
function base(
  overrides: Partial<DaemonSessionWorkflowTaskStatus>,
): DaemonSessionWorkflowTaskStatus {
  return {
    kind: 'workflow',
    id: 'wf_ec511ac4f8818c74',
    label: 'review-changes',
    description: 'Review changed files across dimensions, verify each finding',
    status: 'running',
    startTime: T0,
    runtimeMs: s(96),
    isBackgrounded: true,
    currentPhase: 'Review',
    phaseVisits: [],
    dispatches: [],
    agentsDispatched: 0,
    agentsCompleted: 0,
    tokensSpent: 0,
    tokenBudgetTotal: null,
    recentLogs: [],
    pendingApprovalCount: 0,
    pendingApprovals: [],
    ...overrides,
  };
}

// 【補足】「実行中」のワークフロー実行。3 つのフェーズ（Scan → Review → Verify）と 6 件のディスパッチ
// （サブエージェントへの作業依頼）を持つ。dependsOn がディスパッチ間の依存関係で、Running タブの
// 依存グラフ表示の元になる。状態は completed / running / queued が混在し、さらに承認待ち
// （pendingApprovals: サブエージェント sa-4 が Bash ツールの実行許可を待っている）が 1 件ある。
const running = base({
  phaseVisits: [
    { id: 'p1', index: 0, title: 'Scan', startedAt: T0, endedAt: T0 + s(14) },
    { id: 'p2', index: 1, title: 'Review', startedAt: T0 + s(14) },
    { id: 'p3', index: 2, title: 'Verify', startedAt: T0 + s(60) },
  ],
  dispatches: [
    {
      id: 'd1',
      phaseVisitId: 'p1',
      label: 'Scope changed files',
      prompt:
        'List the files changed on this branch relative to main and group them by package.',
      status: 'completed',
      dependsOn: [],
      queuedAt: T0,
      startedAt: T0 + s(1),
      endedAt: T0 + s(13),
    },
    {
      id: 'd2',
      phaseVisitId: 'p2',
      label: 'review:bugs',
      prompt:
        'Review the changed files for correctness bugs. Report each finding with file, line, and a concrete failure scenario.',
      subagentId: 'sa-2',
      status: 'running',
      dependsOn: ['d1'],
      queuedAt: T0 + s(14),
      startedAt: T0 + s(15),
    },
    {
      id: 'd3',
      phaseVisitId: 'p2',
      label: 'review:perf',
      prompt: 'Review the changed files for efficiency regressions.',
      subagentId: 'sa-3',
      status: 'running',
      dependsOn: ['d1'],
      queuedAt: T0 + s(14),
      startedAt: T0 + s(15),
    },
    {
      id: 'd4',
      phaseVisitId: 'p2',
      label: 'review:security',
      prompt:
        'Review the changed files for security issues. Do not modify files.',
      subagentId: 'sa-4',
      status: 'running',
      dependsOn: ['d1'],
      queuedAt: T0 + s(14),
      startedAt: T0 + s(16),
    },
    {
      id: 'd5',
      phaseVisitId: 'p3',
      label: 'verify:bugs',
      prompt: 'Adversarially verify each bug finding.',
      status: 'queued',
      dependsOn: ['d2'],
      queuedAt: T0 + s(60),
    },
    {
      id: 'd6',
      phaseVisitId: 'p3',
      label: 'verify:perf',
      prompt: 'Adversarially verify each perf finding.',
      status: 'queued',
      dependsOn: ['d3'],
      queuedAt: T0 + s(60),
    },
  ],
  agentsDispatched: 6,
  agentsCompleted: 1,
  tokensSpent: 4_200,
  tokenBudgetTotal: 50_000,
  pendingApprovalCount: 1,
  pendingApprovals: [
    {
      approvalId: 'ap-1',
      subagentId: 'sa-4',
      name: 'Bash',
      description: 'npm audit --json',
      at: T0 + s(70),
    },
  ],
});

// 【補足】running のディスパッチをすべて completed に変換したもの。開始/終了時刻が無いものは
// `??`（null 合体演算子: 左辺が null/undefined のときだけ右辺を使う）で queuedAt から補う。
// `as const` は 'completed' を string ではなくリテラル型として扱わせ、status の型に合わせるため。
const completedDispatches = running.dispatches.map((d) => ({
  ...d,
  status: 'completed' as const,
  startedAt: d.startedAt ?? d.queuedAt + s(1),
  endedAt: d.endedAt ?? d.queuedAt + s(30),
}));

// 【補足】30 分前に完了した過去の実行（isHistorical: true）。History タブに表示される。
const completed = base({
  id: 'wf_9f2c0a11b7e0d3c2',
  label: 'release-readiness',
  status: 'completed',
  startTime: T0 - s(1800),
  runtimeMs: s(142),
  endTime: T0 - s(1800) + s(142),
  currentPhase: null,
  isHistorical: true,
  phaseVisits: running.phaseVisits.map((p) => ({
    ...p,
    endedAt: p.endedAt ?? T0 + s(140),
  })),
  dispatches: completedDispatches,
  agentsDispatched: 6,
  agentsCompleted: 6,
  tokensSpent: 18_400,
  tokenBudgetTotal: 50_000,
  pendingApprovalCount: 0,
});

// 【補足】さらに古い（2 時間前の）同じワークフローの実行。History に複数行が並ぶ状態を再現する。
const olderRun: DaemonSessionWorkflowTaskStatus = {
  ...completed,
  id: 'wf_5b7d3e0f2a19c4d8',
  startTime: T0 - s(7200),
  runtimeMs: s(131),
  tokensSpent: 17_900,
};

// The Workflows page needs the mock daemon to expose Workflow controls
// (`workflowsEnabled` + `savedWorkflows` on supported-commands), a task
// snapshot with workflow runs, and one readable saved definition. Each theme
// walks Saved → definition detail (with source) → Running (expanded graph) →
// History (expanded saved run).
//
// 日本語
// Workflows ページを表示するには、モックデーモンが Workflow 操作の対応を示す情報
// （supported-commands の `workflowsEnabled` と `savedWorkflows`）、ワークフロー実行を含む
// タスクのスナップショット、そして読み取り可能な保存済み定義 1 件を返す必要がある。
// 各テーマで Saved → 定義の詳細（ソース付き）→ Running（グラフ展開）→ History（保存済み実行を展開）の順に巡回する。
// 【補足】`as const satisfies readonly VisualTheme[]` は、配列を読み取り専用のリテラル型に固定しつつ
// （as const）、要素が VisualTheme 型として正しいことだけをコンパイル時に確認する（satisfies は型を変えずに検査する）。
for (const theme of [
  'light',
  'dark',
] as const satisfies readonly VisualTheme[]) {
  test(`workflow page ${theme}`, async ({ page }, testInfo) => {
    const scenario = createWebShellDaemonScenario({
      supportedCommands: {
        workflowsEnabled: true,
        // What a current daemon reports. Without it the history tab hides
        // the restart controls, the way it does against an older one.
        // （訳）現行のデーモンが報告する機能フラグ。これが無いと、古いデーモンに接続したときと
        // 同様に History タブで再実行（restart）系のボタンが隠れてしまう。
        workflowToolFeatures: {
          sourceRef: true,
          agentStepId: true,
          workflowStepId: true,
          runSavedArgs: true,
          runScript: true,
          retryHistorical: true,
        },
        savedWorkflows: [
          { name: 'review-changes', source: 'project' },
          { name: 'release-readiness', source: 'project' },
          { name: 'find-flaky-tests', source: 'user' },
        ],
      },
      workflowTasks: [running, completed, olderRun],
      // 【補足】保存済みワークフロー 'review-changes' の定義本体。script は詳細画面の「Show source」で表示される
      // ソースコード（文字列の配列を改行で連結）、meta はその定義のメタ情報（フェーズ一覧など）。
      savedWorkflowDetails: {
        'review-changes': {
          source: 'project',
          scriptPath: '/workspace/.qwen/workflows/review-changes.js',
          script: [
            'export const meta = {',
            "  name: 'review-changes',",
            "  description: 'Review changed files across dimensions, verify each finding',",
            "  whenToUse: 'Before opening a PR, or when a review needs independent verification',",
            '  phases: [',
            "    { title: 'Scan', detail: 'list changed files and group them by package' },",
            "    { title: 'Review', detail: 'one agent per dimension: bugs, perf, security' },",
            "    { title: 'Verify', detail: 'adversarially verify each finding' },",
            '  ],',
            '}',
            "const DIMENSIONS = ['bugs', 'perf', 'security']",
            "phase('Scan')",
            "const scope = await agent('List the files changed on this branch relative to main.', { schema: SCOPE })",
            "phase('Review')",
            'const findings = await parallel(DIMENSIONS.map((d) => () =>',
            '  agent(`Review ${scope.files.join(", ")} for ${d}.`, { label: `review:${d}`, schema: FINDINGS })))',
            "phase('Verify')",
            'return await pipeline(findings.flat(), (f) => agent(`Adversarially verify: ${f.title}`, { schema: VERDICT }))',
            '',
          ].join('\n'),
          meta: {
            name: 'review-changes',
            description:
              'Review changed files across dimensions, verify each finding',
            whenToUse:
              'Before opening a PR, or when a review needs independent verification',
            phases: [
              {
                title: 'Scan',
                detail: 'list changed files and group them by package',
              },
              {
                title: 'Review',
                detail: 'one agent per dimension: bugs, perf, security',
              },
              { title: 'Verify', detail: 'adversarially verify each finding' },
            ],
          },
        },
      },
    });
    // 【補足】シナリオをモックデーモンとして組み込み、指定テーマでセッション画面を開く。
    const daemon = await installScenario(
      page,
      scenario,
      resolveBaseURL(testInfo),
    );
    await gotoSession(page, scenario, daemon, theme);

    // 【補足】(1) Saved タブ: 保存済みワークフロー一覧を撮影。waitForTimeout はアニメーション等の
    // 描画が落ち着くまで待つための固定待機（撮影の安定化目的）。
    await page.getByRole('button', { name: 'Workflows' }).first().click();
    await expect(page.getByRole('tab', { name: /Saved/ })).toBeVisible();
    await expect(page.getByText('/review-changes')).toBeVisible();
    await page.waitForTimeout(400);
    await captureScreenshot(page, `workflow-page-saved-${theme}`);

    // 【補足】(2) 定義の詳細を開き、フェーズ数表示を確認してからソースを表示して撮影。
    // 撮影後にもう一度同じボタンを押して詳細を閉じ、次の画面に影響しないようにする。
    await page
      .getByRole('button', { name: 'Show details for review-changes' })
      .click();
    await expect(
      page.locator('[data-workflow-detail="review-changes"]'),
    ).toContainText('Phases (3)');
    await page.getByRole('button', { name: 'Show source' }).click();
    await expect(
      page.locator('[data-workflow-source] pre').first(),
    ).toBeVisible();
    await page.waitForTimeout(600);
    await captureScreenshot(page, `workflow-page-saved-detail-${theme}`);
    await page
      .getByRole('button', { name: 'Show details for review-changes' })
      .click();

    // 【補足】(3) Running タブ: 折りたたまれた（expanded: false）最初の行を展開し、
    // ディスパッチ d2 のノードが見えることを確認してから依存グラフを撮影。
    await page.getByRole('tab', { name: /Running/ }).click();
    const runningRow = page
      .getByRole('tabpanel')
      .getByRole('button', { expanded: false })
      .first();
    await runningRow.click();
    await expect(page.locator('[data-workflow-dispatch="d2"]')).toBeVisible();
    await page.waitForTimeout(400);
    await captureScreenshot(page, `workflow-page-running-${theme}`);

    // 【補足】(4) History タブ: 過去の実行行を展開し、ディスパッチ d1 が表示されてから撮影。
    await page.getByRole('tab', { name: /History/ }).click();
    const historyRow = page
      .getByRole('tabpanel')
      .getByRole('button', { expanded: false })
      .first();
    await historyRow.click();
    await expect(
      page.getByRole('tabpanel').locator('[data-workflow-dispatch="d1"]'),
    ).toBeVisible();
    await page.waitForTimeout(400);
    await captureScreenshot(page, `workflow-page-history-${theme}`);
  });
}
