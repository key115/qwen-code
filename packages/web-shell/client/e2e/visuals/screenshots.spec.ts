/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell の主要画面を一通り撮影する visuals スイートの本体（最大のスクリーンショット集）。
// - playwright.visuals.config.ts で実行され、captureScreenshot() が `<output>/screenshots/<name>.png` に保存する。
//   CI（.github/workflows/web-shell-visuals.yml）は PR の変更前（base）と変更後（head）で同じテストを走らせ、
//   画像の差分（閾値 0.02%）を before/after プレビューとして PR に載せる。
// - バックエンドは ../utils/mockDaemon.ts のモックデーモン。各テストは createWebShellDaemonScenario() で
//   シナリオ（セッション・イベント列・設定など）を作り、必要に応じて page.route() で個別 API を追加偽装する。
// - 撮影結果を安定（決定的）させるため、時計の固定・アニメーション停止・フォーカス解除・非同期描画の完了待ちを
//   徹底している。各テスト内の expect は「撮る前に正しい画面になっているか」のゲート（関門）でもある。
// - 下の for ループでダーク/ライトの両テーマについて同じ describe ブロックを生成する。
import { devices, expect, test, type Page } from '@playwright/test';
import { plugin as githubChannelPlugin } from '@qwen-code/channel-github';
import type {
  DaemonEvent,
  DaemonSessionSummary,
  DaemonSessionContextUsageStatus,
  DaemonSettingDescriptor,
} from '@qwen-code/sdk/daemon';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  permissionRequestEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
  type WebShellDaemonScenario,
} from '../utils/mockDaemon';
import {
  captureScreenshot,
  completeReplay,
  FIXED_CAPTURE_TIME,
  fillComposer,
  freezeWallClock,
  gotoNewSession,
  gotoSession,
  gotoSettingsHarness,
  installScenario,
  resolveBaseURL,
  submitLocalCommand,
  VISUAL_VIEWPORT,
  type VisualTheme,
} from './harness';

const THEMES: readonly VisualTheme[] = ['dark', 'light'];

// The action-template editor captures use the plugin's own descriptor so the
// screenshots show the production key vocabulary, not a hand-pruned fixture.
// アクションテンプレート編集画面の撮影には、プラグイン自身の記述子（descriptor）を使う。
// こうすることで、手で間引いたフィクスチャではなく本番のキー語彙がスクリーンショットに写る。
// 【補足】management が未定義ならテスト以前の前提が崩れているので、モジュール読み込み時点で例外にする。
const githubManagement = githubChannelPlugin.management;
if (!githubManagement) {
  throw new Error('@qwen-code/channel-github declares no management metadata.');
}

test.use({ viewport: { ...VISUAL_VIEWPORT } });

/** Fixed so the subagent prompt ids below can name it before it is built. */
// 【補足】（上の訳）値を固定しておくことで、下のサブエージェントの promptId がシナリオ構築前にこの ID を参照できる。
const TRAJECTORY_SESSION_ID = 'web-shell-trajectory-session';

// 【補足】trajectory（実行の軌跡: リクエストやツール実行の時間をタイムライン表示する画面）用の
// session_update イベントを作るヘルパー。型定義より緩い形を渡すため `as unknown as` で二段キャストしている。
function trajectoryUpdate(update: Record<string, unknown>): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: update,
  } as unknown as DaemonEvent;
}

// 【補足】トランスクリプトの元記録 ID とセグメント ID を表す _meta を作る。リプレイ時の表示のまとまりを決める。
function trajectoryRecordMeta(recordId: string): Record<string, unknown> {
  return {
    qwenTranscript: { sourceRecordIds: [recordId], segmentId: `${recordId}:0` },
    'qwen.session.recordId': recordId,
  };
}

/**
 * A transcript page in the shape paged replay produces, covering what the
 * table has to say something about: a request that failed and was retried, a
 * tool with its own duration, and a delegated round rolled up onto the call
 * that spawned it.
 *
 * 日本語
 * ページ単位のリプレイが生成するのと同じ形のトランスクリプトページ。表が何か言及すべきものを網羅している:
 * 失敗して再試行されたリクエスト、自身の所要時間を持つツール、そして委任されたラウンド
 * （サブエージェントの処理）を、それを生み出した呼び出しにまとめて表示するもの。
 * 【補足】timing.kind が 'request'（LLM へのリクエスト）か 'tool'（ツール実行）かで行の種類が決まり、
 * promptId に subagentId を含むものはサブエージェント内部の処理として親の Agent 呼び出しに紐づく。
 */
function trajectoryTranscriptEvents(sessionId: string): DaemonEvent[] {
  const agentCallId = 'call_delegate01';
  const subagentId = `general-purpose-${agentCallId}`;
  // Recorded start times, in ms from the first request. The second turn opens
  // over a minute later, which the overview cuts out of its axis.
  // 記録された開始時刻（最初のリクエストからのミリ秒）。2 ターン目は 1 分以上後に始まるが、
  // 概要（overview）の時間軸ではその空白が切り詰められる。
  const at = (offset: number) => 1_760_000_000_000 + offset;
  return [
    trajectoryUpdate({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Audit the config loader and fix it.' },
      _meta: trajectoryRecordMeta('rec-1-user'),
    }),
    trajectoryUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'request',
          durationMs: 1840,
          startedAt: at(0),
          status: 'error',
          model: 'qwen3.8-max',
        },
        'qwen.session.recordId': 'rec-1-failed',
      },
    }),
    trajectoryUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'request',
          durationMs: 7823,
          startedAt: at(2100),
          ttftMs: 3908,
          status: 'ok',
          model: 'qwen3.8-max',
        },
        'qwen.session.recordId': 'rec-1-timing',
      },
    }),
    trajectoryUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: 'Reading the loader before changing anything.',
      },
      _meta: {
        usage: { inputTokens: 21_309, outputTokens: 252, totalTokens: 21_561 },
        ...trajectoryRecordMeta('rec-1-answer'),
      },
    }),
    trajectoryUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_read01',
      status: 'in_progress',
      title: 'ReadFile: config.ts',
      kind: 'read',
      _meta: { toolName: 'read_file', ...trajectoryRecordMeta('rec-1-call') },
    }),
    trajectoryUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'tool',
          durationMs: 16,
          startedAt: at(9923),
          callId: 'call_read01',
          toolName: 'read_file',
          toolStatus: 'success',
        },
        'qwen.session.recordId': 'rec-1-tooltiming',
      },
    }),
    trajectoryUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_read01',
      status: 'completed',
      _meta: { toolName: 'read_file', ...trajectoryRecordMeta('rec-1-result') },
    }),
    trajectoryUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: agentCallId,
      status: 'in_progress',
      title: 'Agent: map the call sites',
      kind: 'think',
      _meta: { toolName: 'agent', ...trajectoryRecordMeta('rec-1-agentcall') },
    }),
    trajectoryUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'request',
          durationMs: 4879,
          startedAt: at(9960),
          ttftMs: 1102,
          status: 'ok',
          model: 'qwen3.8-max',
          subagentId,
          promptId: `${sessionId}#${subagentId}#0`,
        },
        'qwen.session.recordId': 'rec-1-subreq',
      },
    }),
    trajectoryUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'tool',
          durationMs: 31,
          startedAt: at(14839),
          callId: 'call_subglob01',
          toolName: 'glob',
          toolStatus: 'success',
          promptId: `${sessionId}#${subagentId}#0`,
        },
        'qwen.session.recordId': 'rec-1-subtool',
      },
    }),
    trajectoryUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'tool',
          durationMs: 5101,
          startedAt: at(9939),
          callId: agentCallId,
          toolName: 'agent',
          toolStatus: 'success',
        },
        'qwen.session.recordId': 'rec-1-agenttiming',
      },
    }),
    trajectoryUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: agentCallId,
      status: 'completed',
      _meta: { toolName: 'agent', ...trajectoryRecordMeta('rec-1-agentdone') },
    }),
    trajectoryUpdate({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Now run the tests.' },
      _meta: trajectoryRecordMeta('rec-2-user'),
    }),
    trajectoryUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'request',
          durationMs: 3972,
          startedAt: at(75_000),
          ttftMs: 1030,
          status: 'ok',
          model: 'qwen3.8-max',
        },
        'qwen.session.recordId': 'rec-2-timing',
      },
    }),
    trajectoryUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Tests pass.' },
      _meta: {
        usage: { inputTokens: 12_307, outputTokens: 214, totalTokens: 12_521 },
        ...trajectoryRecordMeta('rec-2-answer'),
      },
    }),
  ];
}

// 【補足】ターンがエラー（turn_error イベント）で終わったセッションのシナリオ。
// 下の `terminal turn error` テストで、エラー行の Copy 操作の表示/非表示を検証するのに使う。
function createTerminalTurnErrorScenario(sessionId: string) {
  return createWebShellDaemonScenario({
    sessionId,
    events: [
      userTextEvent('Summarize the current workspace.', { id: 1 }),
      {
        id: 2,
        v: 1,
        type: 'turn_error',
        data: {
          sessionId,
          message:
            'The model provider closed the response stream before the answer finished. Retry the request or copy these details when reporting the failure.',
          promptId: 'prompt-turn-error-visual',
        },
      },
    ],
  });
}

// 【補足】「ゴール」（長時間の自律作業の目標）が終了状態になったことを示すイベントを作る。
// status は 'blocked'（行き詰まり）か 'usage_limited'（トークン予算などの上限到達）。
// 新しい V2 形式の goalState と、互換用の古い goalStatus カードの両方を同じイベントに載せている。
function createTerminalGoalStatusEvent(
  status: 'blocked' | 'usage_limited',
  objective: string,
  lastReason: string,
): DaemonEvent {
  return {
    id: 2,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          goalState: {
            v: 2,
            activity: 'idle',
            goal: {
              goalId: `goal-visual-${status.replace('_', '-')}`,
              revision: 2,
              objective,
              status,
              ...(status === 'usage_limited'
                ? { limitKind: 'token_budget' }
                : {}),
              evidenceCursor: { recordId: 'goal-visual-record' },
              turnCount: 4,
              activeTimeMs: 5000,
              tokensUsed: 1000,
              createdAt: 1234,
              updatedAt: 2345,
              lastReason,
            },
          },
          goalStatus: {
            kind: 'aborted',
            condition: objective,
            iterations: 4,
            durationMs: 5000,
            lastReason,
          },
        },
      },
    },
  };
}

/**
 * The settings panel's host-driven exclusions only exist when the host passes
 * the `settings` prop, which the standalone entry never does — so these
 * scenarios render the shell through the settings harness page, which maps
 * `?exclude=` onto that prop.
 *
 * 日本語
 * 設定パネルの「ホスト側からの除外」は、ホストが `settings` プロパティを渡したときにしか存在しない。
 * スタンドアロンのエントリはそれを決して渡さないので、これらのシナリオでは `?exclude=` をそのプロパティに
 * 対応付ける設定ハーネスページ経由でシェルを描画する。
 * 【補足】ここで作るのは設定項目の記述子（キー・型・ラベル・カテゴリ・現在値）の一覧で、
 * モックデーモンの設定 API がそのまま返す。テーマ設定の現在値は撮影テーマに合わせる。
 */
function createSettingsPanelScenario(
  theme: VisualTheme,
): WebShellDaemonScenario {
  const descriptors: DaemonSettingDescriptor[] = [
    {
      key: 'general.enableAutoUpdate',
      type: 'boolean',
      label: 'Auto-update',
      category: 'General',
      requiresRestart: false,
      default: true,
      values: { effective: true },
    },
    {
      key: 'general.showSessionRecap',
      type: 'boolean',
      label: 'Session Recap',
      category: 'General',
      requiresRestart: false,
      default: true,
      values: { effective: true },
    },
    {
      key: 'ui.theme',
      type: 'enum',
      label: 'Theme',
      category: 'UI',
      requiresRestart: false,
      default: 'Qwen Dark',
      options: [
        { value: 'Qwen Dark', label: 'Qwen Dark' },
        { value: 'Qwen Light', label: 'Qwen Light' },
      ],
      values: {
        effective: theme === 'light' ? 'Qwen Light' : 'Qwen Dark',
      },
    },
    {
      key: 'output.showTimestamps',
      type: 'boolean',
      label: 'Show Timestamps',
      // The real schema files this under General; the panel must render the
      // category set a daemon actually serves.
      // 実際のスキーマはこれを General に分類している。パネルはデーモンが実際に返すカテゴリ構成で描画できなければならない。
      category: 'General',
      requiresRestart: false,
      default: false,
      values: { effective: false },
    },
    {
      key: 'tools.webSearch.enabled',
      type: 'boolean',
      label: 'Web Search',
      category: 'Tools',
      requiresRestart: false,
      default: true,
      values: { effective: true },
    },
    {
      key: 'fastModel',
      type: 'string',
      label: 'Fast Model',
      category: 'Model',
      requiresRestart: false,
      default: '',
      values: { effective: '' },
    },
    {
      key: 'modelFallbacks',
      type: 'string',
      label: 'Model Fallbacks',
      category: 'Model',
      requiresRestart: false,
      default: '',
      values: { effective: '' },
    },
  ];
  return createWebShellDaemonScenario({
    settings: { settings: descriptors },
  });
}

// 【補足】`/settings` コマンドで設定パネルを開き、設定の取得が終わる（General のナビボタンが出る）まで待つ。
async function openSettingsPanel(page: Page): Promise<void> {
  await submitLocalCommand(page, '/settings');
  const nav = page.getByRole('navigation', { name: 'Settings' });
  await expect(nav).toBeVisible();
  // Rows render only for the active category, and which category is active
  // follows the fixture's descriptor order — gate on a descriptor-derived nav
  // button instead, which renders for every group. Only a General descriptor
  // creates one, so this still cannot resolve before the settings fetch lands.
  // 行は選択中のカテゴリ分しか描画されず、どのカテゴリが選択されるかはフィクスチャの記述子の順序に従う。
  // そこで、全グループについて描画される「記述子由来のナビボタン」を待つ。General の記述子があるときだけ
  // このボタンが作られるので、設定の取得が完了する前にこの待機が解決してしまうことはない。
  await expect(nav.getByRole('button', { name: /^General/ })).toBeVisible();
}

for (const theme of THEMES) {
  test.describe(`web-shell screenshots (${theme})`, () => {
    // 【補足】Android（Pixel 7）相当の専用コンテキストで「シンプル版」入力欄を撮影する。
    // composer-layout-harness.html（入力欄だけを描画するテスト用ページ）を開き、
    // 空のときはマイク（音声入力）ボタン、文字があるときは送信ボタンに切り替わること、
    // 展開/折りたたみ操作で入力が保たれることを確認してから撮影する。
    test('simple mobile composer', async ({ browser }, testInfo) => {
      const baseURL = resolveBaseURL(testInfo);
      const context = await browser.newContext({
        ...devices['Pixel 7'],
        viewport: { width: 390, height: 844 },
        baseURL,
        reducedMotion: 'reduce',
      });
      try {
        const page = await context.newPage();
        const scenario = createWebShellDaemonScenario({
          voice: { enabled: true },
        });
        scenario.capabilities.features.push('voice_transcribe');
        const daemon = await installScenario(page, scenario, baseURL);
        await freezeWallClock(page);
        const params = new URLSearchParams({
          composerVariant: 'simple',
          tags: 'false',
          theme,
          sessionId: scenario.sessionId,
        });
        await page.goto(
          `/e2e/composer-layout-harness.html?${params.toString()}`,
        );
        const root = page
          .locator('[data-web-shell-root]:not([data-web-shell-gate])')
          .last();
        await expect(root).toBeVisible();
        expect(
          (await root.getAttribute('class'))?.split(/\s+/).includes('dark'),
        ).toBe(theme === 'dark');
        await completeReplay(page, daemon, scenario.sessionId);
        const composer = page.locator('[data-web-shell-composer]');
        const microphone = composer.getByRole('button', {
          name: 'Start voice dictation',
          exact: true,
        });
        const send = composer.locator('[data-web-shell-composer-submit]');
        await expect(microphone).toBeVisible();
        await expect(send).toBeHidden();
        await composer
          .locator('textarea[data-web-shell-composer-editor]')
          .fill('Review the simple composer.\nKeep this working draft.');
        await composer.locator('[data-web-shell-composer-expand]').tap();
        await expect(microphone).toBeVisible();
        await composer.locator('[data-web-shell-composer-collapse]').tap();
        await expect(composer).toHaveAttribute(
          'data-web-shell-composer-variant',
          'simple',
        );
        await expect(microphone).toBeHidden();
        await expect(send).toBeVisible();
        await captureScreenshot(page, `simple-composer-${theme}`);
      } finally {
        await context.close();
      }
    });

    // 【補足】モバイル幅の通常入力欄（複数行の下書き入り）と、「Add to message」メニュー（ファイル参照の追加など）を撮影する。
    test('mobile composer controls', async ({ browser }, testInfo) => {
      const baseURL = resolveBaseURL(testInfo);
      const context = await browser.newContext({
        ...devices['Pixel 7'],
        viewport: { width: 390, height: 844 },
        baseURL,
        reducedMotion: 'reduce',
      });
      try {
        const page = await context.newPage();
        const scenario = createWebShellDaemonScenario();
        const daemon = await installScenario(page, scenario, baseURL);
        await gotoSession(page, scenario, daemon, theme);
        const textarea = page.locator(
          'textarea[data-web-shell-composer-editor]',
        );
        await textarea.fill(
          'Review the mobile layout\nKeep this working draft.',
        );
        await captureScreenshot(page, `mobile-composer-${theme}`);
        await page
          .getByRole('button', { name: 'Add to message', exact: true })
          .tap();
        await expect(
          page.getByText('Reference file', { exact: true }),
        ).toBeVisible();
        await captureScreenshot(page, `mobile-composer-add-${theme}`);
      } finally {
        await context.close();
      }
    });

    // 【補足】コンテキスト使用量パネル（モデルのコンテキストウィンドウのうち、システムプロンプト・ツール・
    // メモリ・メッセージ等が何トークンずつ使っているかの内訳）を撮影する。
    // /context-usage API を固定値でモックし（10 万トークン中 6 万使用 → 残り 40.0k）、Advanced を開いて
    // 「Compress context」（/compress コマンドで履歴を要約して空きを作る）ボタンが押せることを確認する。
    // `satisfies DaemonSessionContextUsageStatus` は値の型を変えずに SDK の型に適合するかだけを検査する構文。
    test('context usage', async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        supportedCommands: {
          availableCommands: [
            {
              name: 'compress',
              description: 'Compress context',
              input: null,
              _meta: { source: 'builtin-command' },
            },
          ],
        },
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await page.route(/\/session\/[^/]+\/context-usage(?:\?|$)/, (route) =>
        route.fulfill({
          json: {
            v: 1,
            sessionId: scenario.sessionId,
            workspaceCwd: scenario.workspaceCwd,
            formattedText: '',
            usage: {
              modelName: 'Qwen Test',
              totalTokens: 60_000,
              contextWindowSize: 100_000,
              breakdown: {
                systemPrompt: 10_000,
                builtinTools: 10_000,
                mcpTools: 5_000,
                memoryFiles: 5_000,
                skills: 10_000,
                messages: 20_000,
                freeSpace: 30_000,
                autocompactBuffer: 10_000,
              },
              builtinTools: [{ name: 'read_file', tokens: 10_000 }],
              mcpTools: [{ name: 'mcp__github__create_issue', tokens: 5_000 }],
              memoryFiles: [{ path: '/workspace/QWEN.md', tokens: 5_000 }],
              skills: [
                {
                  name: 'review',
                  tokens: 5_000,
                  loaded: true,
                  bodyTokens: 5_000,
                },
              ],
              showDetails: true,
            },
          } satisfies DaemonSessionContextUsageStatus,
        }),
      );
      await gotoSession(page, scenario, daemon, theme);
      await page
        .getByRole('button', { name: 'Context Usage', exact: true })
        .click();
      const panel = page.locator('[class*="panel"][aria-busy]');
      await expect(panel).toContainText('Remaining 40.0k');
      await panel.locator('summary').filter({ hasText: 'Advanced' }).click();
      await expect(
        panel.getByRole('button', { name: 'Compress context', exact: true }),
      ).toBeEnabled();
      await captureScreenshot(page, `context-usage-${theme}`);
    });

    // 【補足】コンテキスト内訳のうち「Instruction files」（AGENTS.md などの指示ファイル）の一覧と、
    // それをクリックしたときのファイル内容プレビューを撮影する。モックの workspaceFiles に AGENTS.md の本文を置いている。
    test('context instruction file preview', async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        workspaceCwd: '/workspace',
        workspaceFiles: {
          '/workspace/AGENTS.md':
            '# AGENTS.md\n\n## Working Principles\n\n- Simplicity first: minimum code that solves the problem.\n- No abstractions for single-use code.\n',
        },
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await page.route(/\/session\/[^/]+\/context-usage(?:\?|$)/, (route) =>
        route.fulfill({
          json: {
            v: 1,
            sessionId: scenario.sessionId,
            workspaceCwd: scenario.workspaceCwd,
            formattedText: '',
            usage: {
              modelName: 'Qwen Test',
              totalTokens: 60_000,
              contextWindowSize: 100_000,
              breakdown: {
                systemPrompt: 10_000,
                builtinTools: 10_000,
                mcpTools: 0,
                instructionFiles: 5_000,
                memoryFiles: 1_000,
                skills: 10_000,
                messages: 24_000,
                freeSpace: 30_000,
                autocompactBuffer: 10_000,
              },
              builtinTools: [],
              mcpTools: [],
              instructionFiles: [
                {
                  path: 'AGENTS.md',
                  tokens: 5_000,
                  absolutePath: '/workspace/AGENTS.md',
                },
              ],
              memoryFiles: [{ path: 'auto memory', tokens: 1_000 }],
              skills: [],
              showDetails: true,
            },
          } satisfies DaemonSessionContextUsageStatus,
        }),
      );
      await gotoSession(page, scenario, daemon, theme);
      await page
        .getByRole('button', { name: 'Context Usage', exact: true })
        .click();
      const panel = page.locator('[class*="panel"][aria-busy]');
      await expect(panel).toContainText('Remaining 40.0k');
      await panel.locator('summary').filter({ hasText: 'Advanced' }).click();
      await panel
        .locator('summary')
        .filter({ hasText: 'Instruction files' })
        .click();
      await expect(
        panel.getByRole('button', { name: 'AGENTS.md', exact: true }),
      ).toBeVisible();
      await captureScreenshot(page, `context-instruction-files-panel-${theme}`);
      await panel
        .getByRole('button', { name: 'AGENTS.md', exact: true })
        .click();
      await expect(
        page.getByText('Simplicity', { exact: false }).first(),
      ).toBeVisible();
      await captureScreenshot(
        page,
        `context-instruction-file-preview-${theme}`,
      );
    });

    // 【補足】右パネルの trajectory 画面（LLM リクエストとツール実行の時間をガントチャート風に並べた表示）を 4 状態で撮影する:
    // (1) 通常表示 (2) 概要上でドラッグして範囲選択 (3) マウスホイールでズーム (4) 実時間（clock）モードへの切り替え。
    test('trajectory', async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        transcriptPage: {
          events: trajectoryTranscriptEvents(TRAJECTORY_SESSION_ID),
        },
        sessionId: TRAJECTORY_SESSION_ID,
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);
      await page.getByRole('button', { name: 'Toggle right panel' }).click();
      await page.getByTestId('right-panel-open-trajectory').click();
      const rows = page.getByTestId('trajectory-rows');
      await expect(rows).toBeVisible();
      await expect(
        page.locator('[data-testid="trajectory-row-request"]').first(),
      ).toContainText('qwen3.8-max');
      // The failed request and its retry, the read, the delegation, the
      // subagent's own request and the second turn. The subagent's glob has
      // no row in the window, so it has nowhere to be drawn.
      // 失敗したリクエストとその再試行、ファイル読み込み、委任（Agent）、サブエージェント自身のリクエスト、
      // そして 2 ターン目。サブエージェントの glob はこの表示範囲に行が無いので、描画される場所が無い（計 6 本）。
      await expect(page.getByTestId('trajectory-span')).toHaveCount(6);
      await captureScreenshot(page, `trajectory-${theme}`);

      // The same run with a stretch of it selected on the overview.
      // 同じ実行を、概要上で一部の区間を選択した状態で。
      // 【補足】マウスを押したまま横に動かす（steps で途中経過も発生させる）ことでドラッグ選択を再現する。
      const plot = await page.getByTestId('trajectory-plot').boundingBox();
      expect(plot).not.toBeNull();
      const y = plot!.y + 10;
      await page.mouse.move(plot!.x + plot!.width * 0.3, y);
      await page.mouse.down();
      await page.mouse.move(plot!.x + plot!.width * 0.7, y, { steps: 8 });
      await page.mouse.up();
      await expect(page.getByTestId('trajectory-range')).toBeVisible();
      await expect(page.getByTestId('trajectory-range-status')).toBeVisible();
      await captureScreenshot(page, `trajectory-range-${theme}`);

      // Zoomed in on the middle of the run, the selection still drawn.
      // 実行の中央付近にズームイン。選択範囲は描画されたまま。
      await page.mouse.move(plot!.x + plot!.width * 0.5, y);
      await page.mouse.wheel(0, -900);
      await expect(page.getByTestId('trajectory-domain')).toHaveAttribute(
        'data-zoomed',
        'true',
      );
      await captureScreenshot(page, `trajectory-zoom-${theme}`);

      // The whole run again, over real time: the wait before the retry and
      // the pause between turns stay on the axis. Switching drops the zoom
      // and the selection, which belong to the other axis.
      // 実時間の軸で実行全体をもう一度。再試行前の待ち時間とターン間の休止も軸上に残る。
      // 切り替えるとズームと選択は破棄される（それらはもう一方の軸に属するため）。
      const clock = page.getByTestId('trajectory-mode-clock');
      await clock.click();
      await expect(clock).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('trajectory-domain')).not.toHaveAttribute(
        'data-zoomed',
      );
      await captureScreenshot(page, `trajectory-clock-${theme}`);
    });

    // 【補足】セッション概要（Session Overview: 全セッションを表形式で一覧する画面）と、行の詳細ダイアログを撮影する。
    // 1 件目は承認待ち、ブランチ名を非常に長くして、狭い領域でもメタデータが崩れないかを見る。
    test('session overview', async ({ page }, testInfo) => {
      const workspaceCwd = '/workspace/session-overview';
      const scenario = createWebShellDaemonScenario({
        workspaceCwd,
        sessions: [
          {
            displayName: 'Review release approval',
            isWaitingForPermission: true,
          },
          {
            displayName: 'Choose the export format',
            isWaitingForUserQuestion: true,
          },
          { displayName: 'Run the browser tests', hasActivePrompt: true },
          { displayName: 'Update session documentation' },
        ].map((session, index) => ({
          ...session,
          sessionId: `overview-${index}`,
          workspaceCwd,
          updatedAt: '2026-07-01T12:00:00.000Z',
          branch: {
            name:
              index === 0
                ? 'feature/session-overview-with-complete-metadata-in-constrained-viewports'
                : 'feature/session-overview',
            baseBranch: 'main',
          },
        })),
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);
      await page.getByRole('button', { name: 'More', exact: true }).click();
      await page
        .getByRole('button', { name: 'Session Overview', exact: true })
        .click();
      await expect(
        page.locator('[data-web-shell-session-panel]'),
      ).toContainText('Review release approval');
      await captureScreenshot(page, `session-overview-${theme}`);
      await page
        .getByRole('button', {
          name: 'Details for Review release approval',
          exact: true,
        })
        .click();
      await expect(
        page.getByRole('dialog', {
          name: 'Review release approval',
          exact: true,
        }),
      ).toBeVisible();
      await captureScreenshot(page, `session-overview-details-${theme}`);
    });

    // 【補足】途中で打ち切られたセッション（needsContinuation: true）に、サイドバーで「Continue」バッジが付くことを撮影する。
    // 実行中・通常のセッションも並べ、バッジが打ち切られたものにだけ出る状況を作っている。
    test('sidebar continuation badge', async ({ page }, testInfo) => {
      const workspaceCwd = '/workspace/continuation-badge';
      const scenario = createWebShellDaemonScenario({
        workspaceCwd,
        sessions: [
          {
            sessionId: 'cut-off',
            displayName: 'Refactor the config loader',
            needsContinuation: true,
          },
          {
            sessionId: 'running',
            displayName: 'Run the browser tests',
            hasActivePrompt: true,
          },
          { sessionId: 'clean', displayName: 'Update session documentation' },
        ].map((session) => ({
          ...session,
          workspaceCwd,
          updatedAt: '2026-07-01T12:00:00.000Z',
        })),
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);
      const badge = page
        .locator(`[data-sidebar-workspace="${workspaceCwd}"]`)
        .locator('[data-web-shell-session-continuation]');
      await expect(badge).toBeVisible();
      await expect(badge).toHaveText('Continue');
      await captureScreenshot(page, `sidebar-continuation-badge-${theme}`);
    });

    // 【補足】セッション概要で 101 件を一括削除したとき、クライアントが削除 API の上限（1 回 100 件）に合わせて
    // 100 件 + 1 件の 2 回に分けて送ることを検証する（撮影も兼ねる）。
    // - /sessions/delete のモックは 100 件を超える要求を 400 で拒否し、それ以外は実際にシナリオから削除する。
    // - 現在開いているセッション（使用中）は削除対象に含めず、最後まで残ることを確認する。
    // - ブラウザのコンソールのエラー/警告と未捕捉例外も集め、空であることを確認する。
    test('session overview bulk delete batches at the route limit', async ({
      page,
    }, testInfo) => {
      const workspaceCwd = '/workspace/session-overview-bulk-delete';
      // The mock catalog deliberately exceeds the real daemon's 100-row page cap.
      // モックのカタログは、実際のデーモンの 1 ページ 100 行という上限をわざと超えている。
      const sessions = Array.from({ length: 101 }, (_, index) => ({
        sessionId: `bulk-delete-${index}`,
        displayName: `Bulk delete fixture ${index}`,
        workspaceCwd,
        clientCount: 0,
        hasActivePrompt: false,
        updatedAt: '2026-07-01T12:00:00.000Z',
      }));
      const scenario = createWebShellDaemonScenario({
        workspaceCwd,
        sessions: [
          ...sessions,
          {
            sessionId: 'web-shell-e2e-session',
            displayName: 'Current session to keep',
            workspaceCwd,
            clientCount: 1,
            hasActivePrompt: true,
          },
        ],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      const batches: string[][] = [];
      const browserErrors: string[] = [];
      page.on('pageerror', (error) => browserErrors.push(error.message));
      page.on('console', (message) => {
        if (['error', 'warning'].includes(message.type())) {
          browserErrors.push(message.text());
        }
      });
      await page.route('**/workspace/models', (route) =>
        route.fulfill({ json: { models: [] } }),
      );
      await page.route('**/daemon/status?*', (route) =>
        route.fulfill({
          json: {
            v: 1,
            detail: 'full',
            generatedAt: '2026-07-01T12:00:00.000Z',
            status: 'ok',
            issues: [],
            daemon: { pid: 0, uptimeMs: 0, mode: 'http-bridge', workspaceCwd },
            full: {
              sessions: scenario.sessions.map((session) => ({
                ...session,
                subscriberCount: 0,
                attachCount: 0,
                pendingPromptCount: 0,
                pendingPermissionCount: 0,
                lastEventId: 0,
              })),
            },
          },
        }),
      );
      await page.route('**/sessions/delete', async (route) => {
        const { sessionIds } = route.request().postDataJSON() as {
          sessionIds: string[];
        };
        batches.push(sessionIds);
        if (sessionIds.length > 100) {
          await route.fulfill({
            status: 400,
            json: { error: 'max 100 session IDs', code: 'invalid_request' },
          });
          return;
        }
        const removed = scenario.sessions
          .filter((session) => sessionIds.includes(session.sessionId))
          .map((session) => session.sessionId);
        scenario.sessions = scenario.sessions.filter(
          (session) => !removed.includes(session.sessionId),
        );
        await route.fulfill({
          json: {
            removed,
            notFound: sessionIds.filter((id) => !removed.includes(id)),
            errors: [],
          },
        });
      });
      await gotoSession(page, scenario, daemon, theme);
      await page.getByRole('button', { name: 'More', exact: true }).click();
      await page
        .getByRole('button', { name: 'Session Overview', exact: true })
        .click();
      const panel = page.locator('[data-web-shell-session-panel]');
      await panel
        .getByRole('textbox', { name: 'Search title, branch, PR or ID…' })
        .fill('Bulk delete fixture');
      await expect(panel).toContainText('101 session(s)');
      await panel
        .getByRole('checkbox', { name: 'Select all', exact: true })
        .check();
      await expect(panel).toContainText('101 of 101 row(s) selected');
      await panel
        .locator('[data-web-shell-session-footer]')
        .getByRole('button', { name: 'Delete', exact: true })
        .click();
      await expect(page.getByRole('alertdialog')).toContainText(
        'Delete 101 sessions?',
      );
      await captureScreenshot(
        page,
        `session-overview-bulk-delete-confirm-${theme}`,
      );
      await page.locator('[data-slot="alert-dialog-action"]').click();
      await expect(
        panel
          .getByText('No data', { exact: true })
          .or(panel.getByText(/Failed to delete session/)),
      ).toBeVisible();
      await captureScreenshot(
        page,
        `session-overview-bulk-delete-result-${theme}`,
      );
      expect(batches.map((ids) => ids.length)).toEqual([100, 1]);
      expect(batches.flat().sort()).toEqual(
        sessions.map((session) => session.sessionId).sort(),
      );
      expect(scenario.sessions.map((session) => session.sessionId)).toEqual([
        scenario.sessionId,
      ]);
      await expect(panel.getByText('No data', { exact: true })).toBeVisible();
      await expect(panel).not.toContainText('Failed to delete session');
      expect(browserErrors).toEqual([]);
    });

    // 【補足】会話内検索: 12 往復の会話を作り、3 番目の回答にだけ 'search-marker' を含める。
    // 検索ボタン（入口）と、検索ダイアログで一致箇所が <mark> で強調表示された状態を撮影する。
    // `Array.from({ length: 12 }, ...)` は長さ 12 の配列を生成する定番の書き方、`.flat()` で二重配列を平坦化する。
    test('conversation search', async ({ page }, testInfo) => {
      const events = Array.from({ length: 12 }, (_, index) => [
        userTextEvent(`Explain synthetic example ${index + 1}.`, {
          id: index * 2 + 1,
        }),
        assistantTextEvent(
          index === 2
            ? 'The sample uses **search-marker** to locate an earlier answer.'
            : `Synthetic answer ${index + 1}: review the example and its expected output.`,
          { id: index * 2 + 2 },
        ),
      ]).flat();
      const scenario = createWebShellDaemonScenario({ events });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);
      const search = page.getByRole('button', {
        name: 'Search this conversation',
        exact: true,
      });
      await expect(search).toBeVisible();
      await captureScreenshot(page, `conversation-search-entry-${theme}`);
      await search.click();
      const dialog = page.getByRole('dialog', {
        name: 'Search this conversation',
        exact: true,
      });
      await dialog.getByRole('combobox').fill('search-marker');
      await expect(dialog.locator('mark')).toHaveText('search-marker');
      await captureScreenshot(page, `conversation-search-dialog-${theme}`);
    });

    // 【補足】基本的な会話画面（ユーザー発話、太字とコードブロックを含む AI の返答）を撮影する。
    test(`session transcript`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        events: [
          userTextEvent('Render the web-shell so I can review the layout.', {
            id: 1,
          }),
          assistantTextEvent(
            'Here is a **streamed** reply with a code block:\n\n```ts\nexport const greeting = "hello from web-shell";\n```',
            { id: 2 },
          ),
          turnCompleteEvent('prompt-visual', { id: 3 }),
        ],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await expect(page.locator('[data-web-shell-message-list]')).toContainText(
        'Here is a',
      );
      // Shiki swaps in `<pre class="shiki">` asynchronously; wait for it so the
      // code block is captured highlighted (not the plain fallback) every run.
      // Shiki（シンタックスハイライトのライブラリ）は `<pre class="shiki">` を非同期に差し替える。それを待つことで、
      // コードブロックが毎回（素の代替表示ではなく）ハイライト済みの状態で撮影される。
      await expect(
        page.locator('[data-web-shell-message-list] pre.shiki').first(),
      ).toBeVisible();
      await captureScreenshot(page, `session-transcript-${theme}`);
    });

    // 【補足】右から左に書く言語（ヘブライ語）と左から右の英語・パス・URL・コードが混在する Markdown の表示を検証する。
    // 1. プロンプトを送り、モックデーモンからヘブライ語混じりの返答をストリーミングで流す
    // 2. ストリーミング中（まだハイライト前）: メッセージ・インラインコード・コードブロックに dir="auto" が付き、
    //    CSS の unicode-bidi / direction が期待どおり（本文は rtl、インラインコードは ltr で隔離）であることを確認して撮影
    // 3. ターン完了後: Shiki のハイライト済みコードに差し替わっても同じ bidi 設定が保たれ、
    //    1 行目（ヘブライ語コメント）は右寄せ、2 行目（英語コード）は左寄せになっていることを座標で確認して撮影
    // expect.poll() で、CSS が適用されるまで値を繰り返し取得して待っている。
    test(`bidirectional Markdown`, async ({ page }, testInfo) => {
      const response = [
        'שלום, פתחו את `/workspace/docs/readme.md` ואת https://example.com/docs.',
        '',
        '```ts',
        '// שלום path = "/workspace/logs/app.log";',
        'const status = "ready";',
        '```',
      ].join('\n');
      const scenario = createWebShellDaemonScenario();
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await fillComposer(page, 'Render mixed-direction Markdown.');
      await page.locator('[data-web-shell-composer-submit]').click();
      await expect.poll(() => daemon.promptRequests().length).toBe(1);
      await daemon.sse.split(assistantTextEvent(response, { id: 10 }));

      const markdown = page.locator(
        '[data-web-shell-message-list] [data-markdown-source="assistant"]',
      );
      const inlineCode = markdown.locator('p code').first();
      const streamingCode = markdown.locator('pre').first();
      await expect(markdown).toHaveAttribute('dir', 'auto');
      await expect(inlineCode).toHaveAttribute('dir', 'auto');
      await expect(streamingCode).toHaveAttribute('dir', 'auto');
      await expect(markdown.locator('pre.shiki')).toHaveCount(0);
      await expect
        .poll(async () => ({
          message: await markdown.evaluate(
            (element) => window.getComputedStyle(element).unicodeBidi,
          ),
          messageDirection: await markdown.evaluate(
            (element) => window.getComputedStyle(element).direction,
          ),
          inline: await inlineCode.evaluate(
            (element) => window.getComputedStyle(element).unicodeBidi,
          ),
          inlineDirection: await inlineCode.evaluate(
            (element) => window.getComputedStyle(element).direction,
          ),
          code: await streamingCode.evaluate(
            (element) => window.getComputedStyle(element).unicodeBidi,
          ),
        }))
        .toEqual({
          message: 'plaintext',
          messageDirection: 'rtl',
          inline: 'isolate',
          inlineDirection: 'ltr',
          code: 'plaintext',
        });
      await captureScreenshot(
        page,
        `markdown-bidirectional-streaming-${theme}`,
      );

      await daemon.sendEvent(turnCompleteEvent('prompt-e2e', { id: 11 }));
      const highlightedCode = markdown.locator('pre.shiki').first();
      await expect(highlightedCode).toBeVisible();
      const highlightedWrapper = highlightedCode.locator('..');
      await expect(highlightedWrapper).toHaveAttribute('dir', 'auto');
      await expect
        .poll(async () => ({
          wrapper: await highlightedWrapper.evaluate(
            (element) => window.getComputedStyle(element).unicodeBidi,
          ),
          code: await highlightedCode.evaluate(
            (element) => window.getComputedStyle(element).unicodeBidi,
          ),
        }))
        .toEqual({ wrapper: 'plaintext', code: 'plaintext' });
      const lineInsets = await highlightedCode
        .locator('code .line')
        .evaluateAll((lines) => {
          const container = lines[0]?.closest('pre');
          if (!container) return [];
          const containerRect = container.getBoundingClientRect();
          return lines.slice(0, 2).map((line) => {
            const range = document.createRange();
            range.selectNodeContents(line);
            const lineRect = range.getBoundingClientRect();
            return {
              left: lineRect.left - containerRect.left,
              right: containerRect.right - lineRect.right,
            };
          });
        });
      expect(lineInsets).toHaveLength(2);
      expect(lineInsets[0]!.right).toBeLessThanOrEqual(1);
      expect(lineInsets[1]!.left).toBeLessThanOrEqual(1);
      await captureScreenshot(page, `markdown-bidirectional-settled-${theme}`);
    });

    // 【補足】ゴールが利用上限（トークン予算）で止まったときのステータスカードを撮影する。
    // 理由文（Token budget reached）は最初は折りたたまれ、「Expand details」で表示されることを確認する。
    test(`usage-limited goal status`, async ({ page }, testInfo) => {
      // Seed the compatibility card together with its canonical V2 state, as
      // emitted by both live goal updates and transcript replay.
      // 互換用カードを、その正規の V2 状態と一緒に投入する。ライブのゴール更新とトランスクリプトのリプレイは
      // どちらもこの形で出力するため。
      const usageLimitedGoalEvent = createTerminalGoalStatusEvent(
        'usage_limited',
        'Finish the evaluation suite',
        'Token budget reached',
      );
      const scenario = createWebShellDaemonScenario({
        events: [
          userTextEvent('Finish the evaluation suite.', { id: 1 }),
          usageLimitedGoalEvent,
          turnCompleteEvent('prompt-goal-usage-limited', { id: 3 }),
        ],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      const messageList = page.locator('[data-web-shell-message-list]');
      await expect(messageList).toContainText('Goal usage limited');
      await expect(messageList).not.toContainText('Token budget reached');
      await messageList
        .getByRole('button', { name: 'Expand details', exact: true })
        .click();
      await expect(messageList).toContainText('Token budget reached');
      await captureScreenshot(page, `goal-usage-limited-${theme}`);
    });

    // 【補足】ゴールが行き詰まり（blocked: ユーザーの権限が必要）になったときのステータスカードを撮影する。
    // 内部的には互換カードの kind が 'aborted' でも、表示は「Goal aborted」ではなく「Goal blocked」になることを確認する。
    test(`blocked goal status`, async ({ page }, testInfo) => {
      const blockedGoalEvent = createTerminalGoalStatusEvent(
        'blocked',
        'Wait for deployment approval',
        'User authority is required',
      );
      const scenario = createWebShellDaemonScenario({
        events: [
          userTextEvent('Wait for deployment approval.', { id: 1 }),
          blockedGoalEvent,
          turnCompleteEvent('prompt-goal-blocked', { id: 3 }),
        ],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      const messageList = page.locator('[data-web-shell-message-list]');
      await expect(messageList).toContainText('Goal blocked');
      await expect(messageList).not.toContainText('User authority is required');
      await messageList
        .getByRole('button', { name: 'Expand details', exact: true })
        .click();
      await expect(messageList).toContainText('User authority is required');
      await expect(messageList).not.toContainText('Goal aborted');
      await captureScreenshot(page, `goal-blocked-${theme}`);
    });

    // Assertions only, no captures. This scenario injects a fake turn_error so
    // the error row's Copy affordance (#10001) can be exercised. It is the only
    // visual test that hovers a message row DELIBERATELY, and its four captures
    // meant every web-shell preview led with full-height red error images no
    // matter what the PR touched -- readers repeatedly took the preview for a
    // live failure.
    //
    // Dropping them does not blind the hover timestamp entirely: the parallel
    // agents test leaves the cursor resting on the group header after
    // `summary.click()`, so `parallel-agents-expanded` paints the chip through
    // residual hover and moves when the chip moves. That is incidental rather
    // than intended coverage, and `visual-capture-contracts.test.ts` is what
    // actually pins the chip's anchor and background.
    //
    // The reveal/hide behaviour is pinned by the opacity assertions below on
    // every viewport and on touch; the captures added a misleading preview,
    // not coverage.
    //
    // 日本語
    // assert のみで撮影はしない。このシナリオは偽の turn_error を注入し、エラー行の Copy 操作（#10001）を試す。
    // メッセージ行に「意図的に」ホバーする唯一の visual テストであり、以前の 4 枚の撮影のせいで、PR が何を
    // 変更したかに関係なく、すべての web-shell プレビューが画面いっぱいの赤いエラー画像から始まっていた。
    // 読み手はそのプレビューを実際の失敗だと何度も誤解した。
    //
    // 撮影をやめても、ホバー時のタイムスタンプが完全に見えなくなるわけではない: parallel agents のテストは
    // `summary.click()` の後にカーソルをグループの見出し上に残すので、`parallel-agents-expanded` は残ったホバーで
    // チップを描画し、チップが動けば差分が出る。ただしそれは偶然の副産物であって意図したカバレッジではなく、
    // チップの位置と背景を実際に固定しているのは `visual-capture-contracts.test.ts` である。
    //
    // 表示/非表示の挙動は、下の opacity の assert があらゆるビューポートとタッチ環境で固定している。
    // 撮影は誤解を招くプレビューを増やしただけで、カバレッジにはなっていなかった。
    // 【補足】手順: (1) デスクトップ: 通常は操作ボタンが透明（opacity 0）、フォーカスやホバーで表示（1）
    // (2) 幅 720px でも同様 (3) タッチ端末（hover: none）では常に表示されることを確認する。
    test(`terminal turn error`, async ({ browser, page }, testInfo) => {
      const baseURL = resolveBaseURL(testInfo);
      const scenario = createTerminalTurnErrorScenario(
        'turn-error-copy-visual',
      );
      const daemon = await installScenario(page, scenario, baseURL);
      await gotoSession(page, scenario, daemon, theme);

      const errorRow = page
        .locator('[data-web-shell-message-row]')
        .filter({ hasText: 'The model provider closed the response stream' });
      const copyButton = errorRow.getByRole('button', {
        name: 'Copy',
        exact: true,
      });
      const actions = errorRow.locator('[data-web-shell-message-actions]');
      await expect(actions).toHaveCSS('opacity', '0');
      await copyButton.focus();
      await expect(actions).toHaveCSS('opacity', '1');
      await copyButton.evaluate((button) => button.blur());
      await expect(actions).toHaveCSS('opacity', '0');
      await errorRow.hover();
      await expect(actions).toHaveCSS('opacity', '1');

      await page.setViewportSize({ width: 720, height: 800 });
      await page.mouse.move(0, 0);
      await expect(actions).toHaveCSS('opacity', '0');
      await errorRow.hover();
      await expect(actions).toHaveCSS('opacity', '1');

      const touchContext = await browser.newContext({
        ...devices['Pixel 7'],
        baseURL,
      });
      try {
        const touchPage = await touchContext.newPage();
        const touchScenario = createTerminalTurnErrorScenario(
          'turn-error-copy-touch-visual',
        );
        const touchDaemon = await installScenario(
          touchPage,
          touchScenario,
          baseURL,
        );
        await gotoSession(touchPage, touchScenario, touchDaemon, theme);
        expect(
          await touchPage.evaluate(
            () => window.matchMedia('(hover: none)').matches,
          ),
        ).toBe(true);
        const touchErrorRow = touchPage
          .locator('[data-web-shell-message-row]')
          .filter({ hasText: 'The model provider closed the response stream' });
        const touchCopyButton = touchErrorRow.getByRole('button', {
          name: 'Copy',
          exact: true,
        });
        await expect(
          touchErrorRow.locator('[data-web-shell-message-actions]'),
        ).toHaveCSS('opacity', '1');
        await expect(touchCopyButton).toBeVisible();
        // No screenshot here on purpose. Touch is `hover: none`, so the hover
        // timestamp chip never renders and this view carries zero coverage of
        // it -- proven by a run that moved the chip and left these two captures
        // at 0% diff. The assertions above are what guard the touch behaviour
        // (#10001: actions stay visible without hover); the captures only added
        // two full-height error screenshots to every preview.
        // ここではわざと撮影しない。タッチは `hover: none` なので、ホバー時のタイムスタンプチップは描画されず、
        // この画面はそのチップを一切カバーしない。実際、チップを動かした実行でもこの 2 枚の撮影は差分 0% だった。
        // タッチ時の挙動（#10001: ホバーなしでも操作ボタンが表示されたまま）を守っているのは上の assert であり、
        // 撮影は全プレビューに画面いっぱいのエラー画像を 2 枚追加していただけだった。
      } finally {
        await touchContext.close();
      }
    });

    test(`parallel agents group`, async ({ page }, testInfo) => {
      // The group renders only when a turn carries two or more background
      // Agent tool calls; seed both as completed so the rows are static and
      // leave no final answer, which keeps the turn expanded around them.
      // このグループは、1 ターンにバックグラウンドの Agent ツール呼び出しが 2 つ以上あるときにだけ描画される。
      // 両方を完了済みとして投入して行を静的にし、最終回答は置かない。そうするとターンはそれらを囲んで展開されたままになる。
      // 【補足】折りたたみ状態（Parallel agents の見出し）と、クリックして展開した状態の 2 枚を撮影する。
      const agentToolCallEvent = (
        id: number,
        toolCallId: string,
        description: string,
      ): DaemonEvent =>
        toolCallEvent(
          toolCallId,
          'Agent',
          { description, run_in_background: true },
          { id },
        );
      const scenario = createWebShellDaemonScenario({
        events: [
          userTextEvent('Split the migration across parallel agents.', {
            id: 1,
          }),
          agentToolCallEvent(
            2,
            'call-agent-schema-audit',
            'Audit the schema drift between services',
          ),
          agentToolCallEvent(
            3,
            'call-agent-backfill-plan',
            'Draft the backfill plan for the users table',
          ),
          turnCompleteEvent('prompt-parallel-agents', { id: 4 }),
        ],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      const messageList = page.locator('[data-web-shell-message-list]');
      const summary = messageList.getByRole('button', {
        name: /Parallel agents/,
      });
      await expect(summary).toBeVisible();
      await captureScreenshot(page, `parallel-agents-collapsed-${theme}`);

      await summary.click();
      await expect(
        messageList.getByText('Audit the schema drift between services'),
      ).toBeVisible();
      await captureScreenshot(page, `parallel-agents-expanded-${theme}`);
    });

    test(`extensions manager`, async ({ page }, testInfo) => {
      // Seed a few extensions so the full-page manager renders real cards —
      // enabled + disabled, marketplace + local, with varied capability counts
      // — instead of its empty state. `capabilities` is required on every entry.
      // 拡張機能（extension: MCP サーバーやスキル、コマンドをまとめて追加するプラグイン）をいくつか投入し、
      // 全画面の管理画面が空状態ではなく実際のカード（有効 + 無効、マーケットプレイス + ローカル、能力の数もさまざま）を
      // 描画するようにする。`capabilities` はすべてのエントリで必須。
      const scenario = createWebShellDaemonScenario({
        extensions: {
          extensions: [
            {
              kind: 'extension',
              id: 'context7',
              name: 'context7',
              displayName: 'Context7',
              description:
                'Up-to-date library docs injected into your prompts.',
              version: '1.4.0',
              isActive: true,
              path: '/ext/context7',
              source: 'marketplace',
              capabilities: {
                mcpServerCount: 1,
                skillCount: 0,
                agentCount: 0,
                hookCount: 0,
                commandCount: 0,
                contextFileCount: 0,
                channelCount: 0,
                hasSettings: true,
              },
            },
            {
              kind: 'extension',
              id: 'playwright',
              name: 'playwright',
              displayName: 'Playwright',
              description: 'Drive a real browser for end-to-end checks.',
              version: '0.9.2',
              isActive: true,
              path: '/ext/playwright',
              source: 'marketplace',
              capabilities: {
                mcpServerCount: 1,
                skillCount: 1,
                agentCount: 0,
                hookCount: 0,
                commandCount: 2,
                contextFileCount: 0,
                channelCount: 0,
                hasSettings: false,
              },
            },
            {
              kind: 'extension',
              id: 'local-notes',
              name: 'local-notes',
              displayName: 'Local Notes',
              description: 'A scratchpad extension loaded from disk.',
              version: '0.1.0',
              isActive: false,
              path: '/ext/local-notes',
              source: 'local',
              capabilities: {
                mcpServerCount: 0,
                skillCount: 0,
                agentCount: 0,
                hookCount: 0,
                commandCount: 1,
                contextFileCount: 1,
                channelCount: 0,
                hasSettings: false,
              },
            },
          ],
        },
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);
      // Open the full-page Extensions manager via the `/extensions` command.
      // Gate on the page heading — a stable structural role, unlike card text a
      // refactor could reshape or that could also match a toast/sidebar — to
      // prove the manager PAGE (not a transcript/dialog) is reachable, then
      // confirm seeded cards rendered via their button role — both an enabled
      // marketplace one and the disabled, local-source one, so a regression
      // that hides `isActive: false` or local rows fails an assertion rather
      // than only differing in the (visually reviewed) screenshot.
      // `/extensions` コマンドで全画面の拡張機能管理画面を開く。
      // ページ見出しを待つ: 見出しは安定した構造上のロールであり、リファクタで形が変わったりトーストやサイドバーにも
      // 一致しうるカードの文言とは違う。これで管理「ページ」（トランスクリプトやダイアログではない）に到達できることを
      // 証明する。次に、投入したカードがボタンのロールで描画されたことを確認する。有効なマーケットプレイスのものと、
      // 無効でローカル由来のものの両方を確認するので、`isActive: false` やローカルの行を隠してしまうリグレッションは、
      // （目視レビューされる）スクリーンショットの差分だけでなく assert の失敗として表れる。
      await submitLocalCommand(page, '/extensions');
      await expect(
        page.getByRole('heading', { name: 'Manage Extensions' }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Context7' }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Local Notes' }),
      ).toBeVisible();
      await captureScreenshot(page, `extensions-manager-${theme}`);
    });

    // 【補足】「チャンネル」= DingTalk・WeCom・Feishu・Telegram・GitHub などの外部チャット/サービスから
    // エージェントに話しかけられるようにする接続設定。このテストはチャンネル管理画面を 3 状態で撮影する:
    // (1) 設定済みチャンネル一覧（接続中・エラー・非表示のもの）(2) DingTalk の新規設定ダイアログ
    // (3) 既存 dingtalk の編集画面（ペアリング要求 = 未承認ユーザーからの接続申請コード、承認済みユーザー一覧）。
    // channelTypes は各チャンネル種別の入力フィールド定義（文字列・秘密値・列挙など）で、フォームはこれから自動生成される。
    // addInitScript でページ読み込み前に sessionStorage へデーモン認証トークンを置き、管理 API を使える状態にする。
    test(`Channel manager`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            'session_events',
            'permission_vote',
            'session_permission_vote',
            'session_scope_override',
            'session_source_metadata',
            'workspace_settings',
            'workspace_voice',
            'channel_management',
          ],
        },
        channelTypes: [
          {
            type: 'dingtalk',
            displayName: 'DingTalk',
            manageable: true,
            fields: [
              {
                key: 'clientId',
                label: 'Client ID',
                kind: 'string',
                required: true,
                envResolvable: true,
              },
              {
                key: 'clientSecret',
                label: 'Client Secret',
                kind: 'secret',
                required: true,
                envResolvable: true,
              },
              {
                key: 'privatePolicy',
                label: 'Private Policy',
                kind: 'enum',
                required: true,
                default: 'allowlist',
                options: [
                  { value: 'disabled', label: 'Disabled' },
                  { value: 'pairing', label: 'Pairing' },
                  { value: 'allowlist', label: 'Allowlist' },
                  { value: 'open', label: 'Open' },
                ],
              },
              {
                key: 'allowedUsers',
                label: 'Allowed Users',
                kind: 'string-list',
              },
              {
                key: 'groupPolicy',
                label: 'Group Policy',
                kind: 'enum',
                required: true,
                default: 'disabled',
                options: [
                  { value: 'disabled', label: 'Disabled' },
                  { value: 'pairing', label: 'Pairing' },
                  { value: 'allowlist', label: 'Allowlist' },
                  { value: 'open', label: 'Open' },
                ],
              },
              {
                key: 'sessionScope',
                label: 'Session Scope',
                kind: 'enum',
                required: true,
                default: 'user',
                options: [
                  { value: 'user', label: 'Per user and chat' },
                  {
                    value: 'chat_thread',
                    label: 'Per chat and thread',
                  },
                  { value: 'single', label: 'One shared session' },
                ],
              },
            ],
          },
          {
            type: 'wecom',
            displayName: 'WeCom',
            manageable: true,
            fields: [
              {
                key: 'botId',
                label: 'Bot ID',
                kind: 'string',
                required: true,
              },
              {
                key: 'secret',
                label: 'Bot Secret',
                kind: 'secret',
                required: true,
              },
              {
                key: 'wsUrl',
                label: 'WebSocket URL',
                kind: 'string',
                required: false,
                envResolvable: true,
              },
            ],
          },
          {
            type: 'feishu',
            displayName: 'Feishu',
            manageable: true,
            fields: [
              {
                key: 'clientId',
                label: 'App ID',
                kind: 'string',
                required: true,
              },
              {
                key: 'clientSecret',
                label: 'App Secret',
                kind: 'secret',
                required: true,
              },
            ],
          },
          {
            type: 'telegram',
            displayName: 'Telegram',
            manageable: true,
            fields: [],
          },
        ],
        channels: {
          revision: '1',
          instances: {
            dingtalk: {
              name: 'dingtalk',
              config: {
                type: 'dingtalk',
                clientId: 'ding-visual-app',
                privatePolicy: 'pairing',
                groupPolicy: 'disabled',
                sessionScope: 'user',
              },
              secrets: {
                clientSecret: { present: true, source: 'literal' },
              },
              startsWithServe: true,
              runtime: { state: 'connected' },
            },
            feishu: {
              name: 'release-notifier',
              config: { type: 'feishu' },
              secrets: {
                clientSecret: { present: true, source: 'environment' },
              },
              startsWithServe: false,
              runtime: {
                state: 'error',
                lastError: 'The app credentials were rejected.',
              },
            },
            hidden: {
              name: 'hidden-telegram',
              config: { type: 'telegram' },
              secrets: {},
              startsWithServe: false,
              runtime: { state: 'stopped' },
            },
          },
        },
        pairingRequests: {
          dingtalk: [
            {
              senderId: 'user-42',
              senderName: 'Ada',
              code: 'ABCD1234',
              createdAt: Date.parse('2026-07-28T00:00:00.000Z'),
            },
            {
              senderId: 'user-91',
              senderName: 'Lin',
              code: 'WXYZ5678',
              createdAt: Date.parse('2026-07-28T00:04:00.000Z'),
            },
          ],
        },
        pairingApprovals: {
          dingtalk: ['user-18', 'release-manager'],
        },
      });
      await page.addInitScript(() => {
        window.sessionStorage.setItem('qwen-daemon-token', 'visual-token');
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await page.getByRole('button', { name: 'Channels' }).click();
      await expect(
        page.getByRole('heading', { name: 'Settings', level: 1 }),
      ).toBeVisible();
      const configuredChannels = page.getByLabel('Configured channels');
      await expect(
        configuredChannels.getByText('dingtalk', { exact: true }),
      ).toBeVisible();
      await expect(
        configuredChannels.getByText('release-notifier', { exact: true }),
      ).toBeVisible();
      await expect(page.getByText('hidden-telegram')).toHaveCount(0);
      await captureScreenshot(page, `channel-manager-${theme}`);
      await page.getByRole('button', { name: 'Configure DingTalk' }).click();
      await expect(
        page.getByRole('heading', { name: 'Configure DingTalk' }),
      ).toBeVisible();
      await captureScreenshot(page, `channel-editor-${theme}`);
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Edit dingtalk' }).click();
      const editHeading = page.getByRole('heading', {
        name: 'Edit DingTalk',
      });
      await expect(editHeading).toBeVisible();
      await expect(page.getByText('ABCD1234', { exact: true })).toBeVisible();
      await expect(page.getByText('user-18', { exact: true })).toBeVisible();
      await expect(
        page.getByText('release-manager', { exact: true }),
      ).toBeVisible();
      await editHeading.click();
      await page
        .getByRole('heading', { name: 'Pairing approvals' })
        .scrollIntoViewIfNeeded();
      await captureScreenshot(page, `channel-editor-existing-${theme}`);
    });

    // 【補足】GitHub チャンネルの「アクションテンプレート」（PR の CI 失敗やコメントなどのイベントごとに、
    // 紐づいたセッションへ送るプロンプトの雛形）編集 UI を撮影する。
    // 空の状態 → 追加ピッカーを開いた状態 → 2 件設定した状態 → 全画面表示、の 4 枚。
    // フィールド定義は本物の GitHub チャンネルプラグインのもの（githubManagement.fields）を使う。
    test(`Channel action template editor`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            'session_events',
            'permission_vote',
            'session_permission_vote',
            'session_scope_override',
            'session_source_metadata',
            'channel_management',
          ],
        },
        channelTypes: [
          {
            type: 'github',
            displayName: 'GitHub',
            manageable: true,
            fields: githubManagement.fields,
          },
        ],
      });
      await page.addInitScript(() => {
        window.sessionStorage.setItem('qwen-daemon-token', 'visual-token');
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await page.getByRole('button', { name: 'Channels' }).click();
      await page.getByRole('button', { name: 'Configure GitHub' }).click();
      const editor = page.getByRole('dialog');
      await expect(
        editor.getByRole('heading', { name: 'Configure GitHub' }),
      ).toBeVisible();
      await editor
        .getByRole('switch', { name: 'Use Local GitHub CLI Authentication' })
        .click();
      await editor
        .getByRole('switch', { name: 'Deliver To PR-Bound Sessions' })
        .click();

      // Anchors: the on-demand editor shows the add picker and zero rows on a
      // fresh draft. The pre-change renderer (one input per key, no picker
      // control behind the label) fails here instead of silently shipping an
      // old-UI capture.
      // 基準となる確認: オンデマンド型のエディタは、新規の下書きでは追加ピッカーを表示し、行は 0 件。
      // 変更前のレンダラー（キーごとに入力欄が 1 つずつあり、ラベルの裏にピッカーが無い）はここで失敗するので、
      // 古い UI のキャプチャを黙って出荷してしまうことがない。
      const addPicker = editor.getByLabel('Bound Session Actions');
      await addPicker.scrollIntoViewIfNeeded();
      await expect(addPicker).toBeVisible();
      await expect(editor.locator('textarea')).toHaveCount(0);
      await captureScreenshot(page, `channel-action-templates-empty-${theme}`);

      await addPicker.click();
      const reviewOption = page.getByRole('option', {
        name: /review:watch:ci_failure/,
      });
      await expect(reviewOption).toBeVisible();
      await captureScreenshot(page, `channel-action-templates-picker-${theme}`);
      await reviewOption.click();
      await editor
        .getByRole('textbox', { name: 'review:watch:ci_failure' })
        .fill('Review the CI failure on %repo%#%pr% and propose a fix.');
      await addPicker.click();
      await page.getByRole('option', { name: /^fix:comment/ }).click();
      await editor
        .getByRole('textbox', { name: 'fix:comment' })
        .fill('Address the new comments on %repo%#%pr%.');
      await expect(editor.locator('textarea')).toHaveCount(2);
      await editor
        .getByRole('textbox', { name: 'review:watch:ci_failure' })
        .scrollIntoViewIfNeeded();
      await captureScreenshot(
        page,
        `channel-action-templates-configured-${theme}`,
      );

      const fullscreenToggle = editor.locator('button[aria-pressed]');
      await fullscreenToggle.click();
      await expect(fullscreenToggle).toHaveAttribute('aria-pressed', 'true');
      await captureScreenshot(
        page,
        `channel-action-templates-fullscreen-${theme}`,
      );
    });

    // 【補足】GitHub チャンネルのリポジトリフィルタ（どのリポジトリのイベントを受け付けるか）の編集 UI を撮影する。
    // 既定の Off ではリポジトリ一覧欄が無く、Blocklist（列挙したもの以外すべて）を選ぶと一覧欄が出ることを確認する。
    test(`Channel repository filter editor`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            'session_events',
            'permission_vote',
            'session_permission_vote',
            'session_scope_override',
            'session_source_metadata',
            'channel_management',
          ],
        },
        channelTypes: [
          {
            type: 'github',
            displayName: 'GitHub',
            manageable: true,
            fields: githubManagement.fields,
          },
        ],
      });
      await page.addInitScript(() => {
        window.sessionStorage.setItem('qwen-daemon-token', 'visual-token');
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await page.getByRole('button', { name: 'Channels' }).click();
      await page.getByRole('button', { name: 'Configure GitHub' }).click();
      const editor = page.getByRole('dialog');
      await expect(
        editor.getByRole('heading', { name: 'Configure GitHub' }),
      ).toBeVisible();
      await editor
        .getByRole('switch', { name: 'Use Local GitHub CLI Authentication' })
        .click();

      // Anchors: the filter defaults to Off and the repository list stays
      // hidden until a mode is chosen. A renderer that always shows the list
      // (or lacks the field) fails here instead of shipping a stale capture.
      // 基準となる確認: フィルタの既定値は Off で、モードを選ぶまでリポジトリ一覧は隠れたまま。
      // 常に一覧を表示する（あるいはフィールド自体が無い）レンダラーはここで失敗し、古いキャプチャを出荷しない。
      const modeSelect = editor.getByLabel('Repository Filter');
      await modeSelect.scrollIntoViewIfNeeded();
      await expect(editor.getByLabel('Filtered Repositories')).toHaveCount(0);
      await captureScreenshot(page, `channel-repo-filter-off-${theme}`);

      await modeSelect.click();
      await page
        .getByRole('option', {
          name: 'Blocklist — all except listed repositories',
        })
        .click();
      const repositories = editor.getByLabel('Filtered Repositories');
      await expect(repositories).toBeVisible();
      await repositories.fill(
        'https://github.com/QwenLM/qwen-code/pull/16117, octo/noisy-repo',
      );
      await captureScreenshot(page, `channel-repo-filter-blocklist-${theme}`);
    });

    // 【補足】チャンネルイベント履歴（ポーリング・受信・タスク実行・投稿・スキップなどのジャーナル）画面を撮影する。
    // GitHub 関連の行は PR/Issue へのリンクになり、正しい URL（pull と issues の区別を含む）を持つこと、
    // GitHub 以外（DingTalk）の行はプレーンテキストのままであることを確認する。
    test(`Channel events`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            'session_events',
            'permission_vote',
            'session_permission_vote',
            'session_scope_override',
            'session_source_metadata',
            'workspace_settings',
            'workspace_voice',
            'channel_management',
          ],
        },
        channels: {
          revision: '1',
          instances: {
            'github-bot': {
              name: 'github-bot',
              config: { type: 'github' },
              secrets: { token: { present: true, source: 'environment' } },
              startsWithServe: true,
              runtime: { state: 'connected' },
            },
            dingtalk: {
              name: 'dingtalk',
              config: { type: 'dingtalk' },
              secrets: {},
              startsWithServe: false,
              runtime: { state: 'stopped' },
            },
          },
        },
      });
      await page.addInitScript(() => {
        window.sessionStorage.setItem('qwen-daemon-token', 'visual-token');
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      // The shared mock daemon does not serve the journal route yet; fulfill
      // it with a fixed GitHub-heavy journal registered after the catch-all
      // so this route wins. `user-gh` is deliberately absent from the channel
      // listing: it mirrors a channel inherited from user settings, whose
      // link metadata rides on the journal response instead.
      // 共有のモックデーモンはまだジャーナルのルートを提供していない。そこで、GitHub 中心の固定ジャーナルを返すルートを
      // 汎用ルート（catch-all）より後に登録し、こちらが優先されるようにする。`user-gh` はわざとチャンネル一覧に含めていない:
      // これはユーザー設定から継承したチャンネルを模したもので、そのリンク用メタデータは代わりにジャーナルの応答に載って届く。
      // 【補足】Playwright の page.route() は後から登録したものが先に評価される。
      await page.route('**/channels/events*', async (route) => {
        await route.fulfill({
          json: {
            truncated: false,
            channelLinkMeta: { 'user-gh': { type: 'github' } },
            events: [
              {
                at: '2026-11-02T01:58:00.000Z',
                channel: 'github-bot',
                type: 'poll',
                outcome: 'ok',
                durationMs: 840,
                detail: { notifications: 4 },
              },
              {
                at: '2026-11-02T01:58:05.000Z',
                channel: 'github-bot',
                type: 'inbound',
                outcome: 'accepted',
                triggerKind: 'comment',
                repository: 'QwenLM/qwen-code',
                thread: 'pr:16117',
                number: 16117,
                actor: 'wenshao',
              },
              {
                at: '2026-11-02T01:58:30.000Z',
                channel: 'github-bot',
                type: 'task',
                outcome: 'running',
                repository: 'QwenLM/qwen-code',
                thread: 'pr:16117',
                number: 16117,
              },
              {
                at: '2026-11-02T01:59:10.000Z',
                channel: 'github-bot',
                type: 'outbound',
                outcome: 'posted',
                triggerKind: 'comment',
                repository: 'QwenLM/qwen-code',
                thread: 'pr:16117',
                number: 16117,
              },
              {
                at: '2026-11-02T02:00:00.000Z',
                channel: 'github-bot',
                type: 'inbound',
                outcome: 'skipped',
                reason: 'reason_filter',
                triggerKind: 'ci_activity',
                repository: 'QwenLM/qwen-code',
                thread: 'issue:16171',
                number: 16171,
              },
              {
                at: '2026-11-02T02:01:00.000Z',
                channel: 'github-bot',
                type: 'inbound',
                outcome: 'accepted',
                triggerKind: 'mention',
                repository: 'QwenLM/qwen-code',
                thread: 'issue:16171',
                number: 16171,
                actor: 'contributor',
              },
              {
                at: '2026-11-02T02:02:00.000Z',
                channel: 'dingtalk',
                type: 'inbound',
                outcome: 'accepted',
                thread: 'group-42',
                actor: 'ada',
              },
              {
                at: '2026-11-02T02:03:00.000Z',
                channel: 'user-gh',
                type: 'inbound',
                outcome: 'accepted',
                triggerKind: 'review_requested',
                repository: 'QwenLM/qwen-code',
                thread: 'pr:16226',
                number: 16226,
                actor: 'wenshao',
              },
            ],
          },
        });
      });
      await gotoSession(page, scenario, daemon, theme);

      await page.getByRole('button', { name: 'Channel events' }).click();
      await expect(
        page.getByRole('heading', { name: 'Channel events', level: 1 }),
      ).toBeVisible();
      const list = page.getByTestId('channel-events-list');
      await expect(list).toBeVisible();
      // Anchored assertions: the GitHub targets must render as links with the
      // right web URLs, and the non-GitHub row must stay plain text.
      // 基準となる確認: GitHub の対象は正しい Web URL を持つリンクとして描画され、GitHub 以外の行はプレーンテキストのままでなければならない。
      await expect(
        list
          .getByRole('link', {
            name: 'Open QwenLM/qwen-code#16117 on GitHub',
          })
          .first(),
      ).toHaveAttribute(
        'href',
        'https://github.com/QwenLM/qwen-code/pull/16117',
      );
      await expect(
        list
          .getByRole('link', {
            name: 'Open QwenLM/qwen-code#16171 on GitHub',
          })
          .first(),
      ).toHaveAttribute(
        'href',
        'https://github.com/QwenLM/qwen-code/issues/16171',
      );
      // The inherited user-scope channel links through journal metadata.
      // ユーザースコープから継承したチャンネルは、ジャーナルのメタデータ経由でリンクになる。
      await expect(
        list
          .getByRole('link', {
            name: 'Open QwenLM/qwen-code#16226 on GitHub',
          })
          .first(),
      ).toHaveAttribute(
        'href',
        'https://github.com/QwenLM/qwen-code/pull/16226',
      );
      await expect(list.getByRole('link')).toHaveCount(6);
      await expect(list.getByText('group-42')).toBeVisible();
      await captureScreenshot(page, `channel-events-github-links-${theme}`);
    });

    // 【補足】GitHub チャンネルの新規設定ダイアログを段階的に撮影する:
    // (1) 既定のすっきりした表示（詳細設定は折りたたみ）(2) 詳細設定を開き、反応理由（mention 等）のチェックリスト
    // (3) PR 監視イベントが「PR に紐づくセッションへの配信」が OFF のため無効化された状態 (4) 配信を ON にして選択した状態
    // (5) 認証情報なしで保存して出るエラー (6) ローカル gh CLI 認証を ON にして保存すると、
    //     PUT /channels/github-bot に useLocalGh: true が送られダイアログが閉じること。
    test(`GitHub channel editor`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            'session_events',
            'permission_vote',
            'session_permission_vote',
            'session_scope_override',
            'session_source_metadata',
            'workspace_settings',
            'workspace_voice',
            'channel_management',
          ],
        },
        channelTypes: [
          {
            type: 'github',
            displayName: 'GitHub',
            manageable: true,
            fields: [
              {
                key: 'token',
                label: 'Personal Access Token',
                kind: 'secret',
                envResolvable: true,
              },
              {
                key: 'useLocalGh',
                label: 'Use Local GitHub CLI Authentication',
                kind: 'boolean',
              },
              {
                key: 'baseUrl',
                label: 'Base URL',
                kind: 'string',
                envResolvable: true,
              },
              {
                key: 'groupPolicy',
                label: 'Group Policy',
                kind: 'enum',
                required: true,
                default: 'open',
                options: [
                  { value: 'open', label: 'Open' },
                  { value: 'allowlist', label: 'Allowlist' },
                  { value: 'disabled', label: 'Disabled' },
                ],
              },
              {
                key: 'reasonFilter',
                label: 'Reason Filter',
                kind: 'string-list',
                options: [
                  { value: 'mention', label: 'mention' },
                  { value: 'review_requested', label: 'review_requested' },
                  { value: 'assign', label: 'assign' },
                  { value: 'ci_activity', label: 'ci_activity' },
                ],
              },
              {
                key: 'deliverToBoundSessions',
                label: 'Deliver To PR-Bound Sessions',
                kind: 'boolean',
              },
              {
                key: 'prWatchEvents',
                label: 'PR Watch Events',
                kind: 'string-list',
                options: [
                  { value: 'ci_failure', label: 'ci_failure' },
                  { value: 'merge_conflict', label: 'merge_conflict' },
                  { value: 'head_change', label: 'head_change' },
                  { value: 'state_change', label: 'state_change' },
                ],
              },
              {
                key: 'privatePolicy',
                label: 'Private Policy',
                kind: 'enum',
                required: true,
                options: [
                  { value: 'disabled', label: 'Disabled' },
                  { value: 'allowlist', label: 'Allowlist' },
                  { value: 'pairing', label: 'Pairing' },
                  { value: 'open', label: 'Open' },
                ],
              },
              {
                key: 'allowedUsers',
                label: 'Allowed Users',
                kind: 'string-list',
              },
            ],
          },
        ],
        channels: { revision: '1', instances: {} },
      });
      await page.addInitScript(() => {
        window.sessionStorage.setItem('qwen-daemon-token', 'visual-token');
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await page.getByRole('button', { name: 'Channels' }).click();
      await expect(
        page.getByRole('heading', { name: 'Settings', level: 1 }),
      ).toBeVisible();
      await page.getByRole('button', { name: 'Configure GitHub' }).click();
      await expect(
        page.getByRole('heading', { name: 'Configure GitHub' }),
      ).toBeVisible();
      await expect(
        page.getByRole('switch', {
          name: 'Use local GitHub CLI authentication',
        }),
      ).toBeVisible();
      // Anchor the slim default view: tuning lives behind the collapsed
      // advanced panel, so a regression that flattens it back out fails here
      // instead of shipping a stale picture.
      // すっきりした既定表示を基準として確認する: 細かな調整項目は折りたたまれた詳細設定パネルの中にあるので、
      // それを平らに展開し直してしまうリグレッションは、古い画像を出荷する代わりにここで失敗する。
      const advancedTrigger = page.getByRole('button', {
        name: 'Advanced settings',
      });
      await expect(advancedTrigger).toBeVisible();
      await expect(advancedTrigger).toHaveAttribute('data-state', 'closed');
      // The panel title must be reachable by heading navigation (a real h3
      // wrapping the trigger, not a span inside the button).
      // パネルのタイトルは見出しナビゲーションで到達できなければならない（ボタン内の span ではなく、トリガーを包む本物の h3）。
      await expect(
        page.getByRole('heading', { name: 'Advanced settings' }),
      ).toBeVisible();
      const reasonFilter = page.getByRole('group', { name: 'Reason Filter' });
      await expect(reasonFilter).toHaveCount(0);
      await captureScreenshot(page, `github-channel-editor-${theme}`);
      // Expand the panel and anchor the capture to the checklist so a
      // regression that falls back to a free-text filter fails here too.
      // パネルを開き、チェックリストを基準に撮影する。自由入力のフィルタに戻ってしまうリグレッションもここで失敗する。
      await advancedTrigger.click();
      await expect(reasonFilter.getByRole('checkbox')).toHaveCount(4);
      await expect(
        reasonFilter.getByRole('checkbox', {
          name: /mention — the bot is @mentioned/,
        }),
      ).toBeChecked({ checked: false });
      // The dialog body scrolls, and the checklist sits below the fold at this
      // viewport. Capture it separately and pin that it is fully on screen, so
      // the published picture cannot quietly omit the feature it documents.
      // ダイアログ本体はスクロールし、このビューポートではチェックリストが画面外（下）にある。別途撮影し、
      // それが画面内に完全に収まっていることを固定する。こうすれば公開される画像が、説明すべき機能を黙って写し漏らすことはない。
      await page
        .getByText('Reason Filter', { exact: true })
        .first()
        .scrollIntoViewIfNeeded();
      await expect(reasonFilter).toBeInViewport({ ratio: 1 });
      await captureScreenshot(page, `github-channel-editor-reasons-${theme}`);
      // The bound-session panel gates watch events on delivery. Capture the
      // gated state (disabled boxes + hint), then enabled with a selection,
      // so the published pictures document the dependency itself.
      // 紐づきセッション用のパネルは、監視イベントの選択を「配信」設定に依存させている。制限された状態（無効なチェックボックス
      // + ヒント）を撮影し、次に有効化して選択した状態を撮影する。こうして公開画像がその依存関係そのものを示すようにする。
      const watchGroup = page.getByRole('group', { name: 'PR Watch Events' });
      await watchGroup.scrollIntoViewIfNeeded();
      await expect(watchGroup).toBeInViewport({ ratio: 1 });
      await expect(watchGroup.getByRole('checkbox')).toHaveCount(4);
      const ciFailure = watchGroup.getByRole('checkbox', {
        name: /ci_failure/,
      });
      await expect(ciFailure).toBeDisabled();
      await captureScreenshot(
        page,
        `github-channel-editor-watch-gated-${theme}`,
      );
      await page
        .getByRole('switch', { name: 'Deliver To PR-Bound Sessions' })
        .click();
      await expect(ciFailure).toBeEnabled();
      await ciFailure.check();
      await watchGroup.scrollIntoViewIfNeeded();
      await expect(watchGroup).toBeInViewport({ ratio: 1 });
      await captureScreenshot(page, `github-channel-editor-watch-on-${theme}`);
      await page.getByLabel('Instance name').fill('github-bot');
      await page.getByRole('button', { name: 'Save' }).click();
      await expect(
        page.getByText(
          'Enter a token or enable local GitHub CLI authentication.',
        ),
      ).toBeVisible();
      await captureScreenshot(
        page,
        `github-channel-editor-credential-${theme}`,
      );
      await page
        .getByRole('switch', {
          name: 'Use local GitHub CLI authentication',
        })
        .click();
      await page.getByRole('button', { name: 'Save' }).click();
      await expect(
        page.getByText(
          'Enter a token or enable local GitHub CLI authentication.',
        ),
      ).toHaveCount(0);
      await expect(
        page.getByRole('heading', { name: 'Configure GitHub' }),
      ).toHaveCount(0);
      await expect
        .poll(() =>
          daemon.requests.filter(
            (request) =>
              request.method === 'PUT' &&
              request.path.endsWith('/channels/github-bot'),
          ),
        )
        .toEqual([
          expect.objectContaining({
            body: expect.objectContaining({
              config: expect.objectContaining({
                type: 'github',
                useLocalGh: true,
              }),
            }),
          }),
        ]);
    });

    // 【補足】既存の GitHub チャンネルを編集し、リポジトリ単位の設定行（メンション必須か・誰が話せるか・許可ユーザー）を撮影する。
    // config.groups の '*' がチャンネル全体の既定、'qwenlm/qwen-code' が個別にカスタマイズした行、
    // 'acme/widgets' は空（= 既定を継承）の行。各行の表示値がそれぞれ正しいかを行ごとに確認する。
    test(`GitHub channel repository settings`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            'session_events',
            'permission_vote',
            'session_permission_vote',
            'session_scope_override',
            'session_source_metadata',
            'workspace_settings',
            'workspace_voice',
            'channel_management',
          ],
        },
        channelTypes: [
          {
            type: 'github',
            displayName: 'GitHub',
            manageable: true,
            fields: [
              {
                key: 'token',
                label: 'Personal Access Token',
                kind: 'secret',
                envResolvable: true,
              },
              {
                key: 'useLocalGh',
                label: 'Use Local GitHub CLI Authentication',
                kind: 'boolean',
              },
              {
                key: 'baseUrl',
                label: 'Base URL',
                kind: 'string',
                envResolvable: true,
              },
              {
                key: 'pollInterval',
                label: 'Poll Interval (ms)',
                kind: 'number',
                exclusiveMinimum: 0,
                default: '60000',
              },
              {
                key: 'groupPolicy',
                label: 'Group Policy',
                kind: 'enum',
                required: true,
                default: 'open',
                options: [
                  { value: 'open', label: 'Open' },
                  { value: 'allowlist', label: 'Allowlist' },
                  { value: 'disabled', label: 'Disabled' },
                ],
              },
              {
                key: 'privatePolicy',
                label: 'Private Policy',
                kind: 'enum',
                required: true,
                options: [
                  { value: 'disabled', label: 'Disabled' },
                  { value: 'allowlist', label: 'Allowlist' },
                  { value: 'pairing', label: 'Pairing' },
                  { value: 'open', label: 'Open' },
                ],
              },
              {
                key: 'allowedUsers',
                label: 'Allowed Users',
                kind: 'string-list',
              },
            ],
          },
        ],
        channels: {
          revision: '1',
          instances: {
            'github-bot': {
              name: 'github-bot',
              config: {
                type: 'github',
                useLocalGh: true,
                pollInterval: 30000,
                groupPolicy: 'allowlist',
                groups: {
                  '*': { senders: 'allowlist', allowedUsers: ['operator'] },
                  'qwenlm/qwen-code': {
                    requireMention: false,
                    senders: 'allowlist',
                    allowedUsers: ['alice', 'bob'],
                  },
                  'acme/widgets': {},
                },
              },
              secrets: {},
              startsWithServe: false,
              runtime: { state: 'stopped' },
            },
          },
        },
      });
      await page.addInitScript(() => {
        window.sessionStorage.setItem('qwen-daemon-token', 'visual-token');
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await page.getByRole('button', { name: 'Channels' }).click();
      await page.getByRole('button', { name: 'Edit github-bot' }).click();
      await expect(
        page.getByRole('heading', { name: 'Edit GitHub' }),
      ).toBeVisible();

      // Anchor the capture to the rows themselves: a regression that drops them
      // must fail here rather than republish a picture of the old form.
      // 撮影を行そのものに結び付ける: 行を落としてしまうリグレッションは、古いフォームの画像を再公開するのではなくここで失敗しなければならない。
      await expect(page.getByText('Per-repository settings')).toBeVisible();
      await expect(page.getByLabel('Require a mention')).toHaveCount(2);
      await expect(page.getByLabel('Who may speak')).toHaveCount(2);
      await expect(page.getByLabel('Allowed speakers')).toHaveCount(2);
      // Scope every assertion to its own row: counting controls alone would
      // still pass if the rows were wired to the wrong repository, or if the
      // speaker boxes all showed the channel-wide list.
      // 各 assert を自分の行に限定する: コントロールの数を数えるだけでは、行が誤ったリポジトリに紐づいていたり、
      // 発言者欄がすべてチャンネル全体のリストを表示していたりしても通ってしまう。
      const customized = page.getByRole('group', { name: 'qwenlm/qwen-code' });
      const inheriting = page.getByRole('group', { name: 'acme/widgets' });
      await expect(customized.getByLabel('Require a mention')).toContainText(
        'Answer without a mention',
      );
      await expect(customized.getByLabel('Who may speak')).toContainText(
        'Allowlist only',
      );
      await expect(customized.getByLabel('Allowed speakers')).toHaveValue(
        'alice, bob',
      );
      await expect(inheriting.getByLabel('Require a mention')).toContainText(
        'Inherit (require a mention)',
      );
      await expect(inheriting.getByLabel('Who may speak')).toContainText(
        'Inherit (allowlist only)',
      );
      await expect(inheriting.getByLabel('Allowed speakers')).toHaveValue('');
      await expect(page.getByLabel('Poll Interval (ms)')).toHaveValue('30000');

      // Browser-side proof of the auto-open mitigation: this instance stores
      // an advanced value, so the panel must open on edit, and collapsing it
      // must report the configured count instead of hiding the value silently.
      // 自動展開による緩和策をブラウザ側で証明する: このインスタンスは詳細設定の値（pollInterval）を保存しているので、
      // 編集時にはパネルが開いていなければならない。また折りたたんだときは、値を黙って隠すのではなく設定済みの件数
      // （'1 configured'）を表示しなければならない。
      const advancedTrigger = page.getByRole('button', {
        name: /Advanced settings/,
      });
      await expect(advancedTrigger).toHaveAttribute('data-state', 'open');
      await advancedTrigger.click();
      await expect(advancedTrigger).toHaveAttribute('data-state', 'closed');
      await expect(advancedTrigger).toContainText('1 configured');
      await advancedTrigger.click();
      await expect(advancedTrigger).toHaveAttribute('data-state', 'open');

      // Put the last row in frame, not just the section title: a capture can
      // otherwise show the heading with every row below the fold. Only the last
      // row is required to fit — at this viewport the two rows together are
      // taller than the dialog body, so demanding both would fail on geometry
      // rather than on a regression.
      // セクションのタイトルだけでなく、最後の行を画面内に入れる: そうしないと、見出しだけが写り行はすべて画面外、という
      // 撮影になりうる。画面に収まる必要があるのは最後の行だけ。このビューポートでは 2 行合わせるとダイアログ本体より高いので、
      // 両方を要求するとリグレッションではなく寸法の都合で失敗してしまう。
      await inheriting.evaluate((element) =>
        element.scrollIntoView({ block: 'center', inline: 'nearest' }),
      );
      await expect(inheriting).toBeInViewport({ ratio: 1 });
      await captureScreenshot(page, `github-channel-repositories-${theme}`);
    });

    // 【補足】AI の返答に含まれる ```mermaid コードブロック（テキストでフローチャート等を記述する Mermaid 記法）が
    // SVG の図として描画されることを撮影する。
    test(`mermaid diagram`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        events: [
          userTextEvent('Diagram the tool-approval flow so I can review it.', {
            id: 1,
          }),
          assistantTextEvent(
            'Here is the tool-approval flow:\n\n' +
              '```mermaid\n' +
              'flowchart LR\n' +
              '  A[Tool call] --> B{Trusted?}\n' +
              '  B -->|Yes| C[Run]\n' +
              '  B -->|No| D{Approve?}\n' +
              '  D -->|Yes| C\n' +
              '  D -->|No| E[Cancel]\n' +
              '  C --> F[Result]\n' +
              '```',
            { id: 2 },
          ),
          turnCompleteEvent('prompt-mermaid', { id: 3 }),
        ],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      // MermaidBlock lazy-imports `mermaid` and renders asynchronously (behind a
      // ~150ms timer), swapping a "rendering…" placeholder for the injected
      // `<svg id="mermaid-N">`. Wait for that SVG so the diagram is captured
      // rendered — not the placeholder — on every run.
      // MermaidBlock は `mermaid` を遅延 import（必要になってから読み込む）し、非同期に描画する（約 150ms のタイマー後）。
      // その際「rendering…」のプレースホルダーを、注入された `<svg id="mermaid-N">` に差し替える。
      // その SVG を待つことで、毎回プレースホルダーではなく描画済みの図が撮影される。
      await expect(
        page.locator('[data-web-shell-message-list] svg[id^="mermaid-"]'),
      ).toBeVisible();
      await captureScreenshot(page, `mermaid-diagram-${theme}`);
    });

    // 【補足】分割表示（2 つのセッションを左右に並べる）を撮影する。
    // `?split=a,b` の URL で分割に入り、両ペインのリプレイ完了を待って撮影 → 1 つ目を最大化して撮影 →
    // 元に戻す（こちらは撮影せず挙動だけ確認）。
    test(`split view`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        events: [
          userTextEvent('Review two sessions side by side.', { id: 1 }),
          // Pane-neutral copy: the mock replays these same events into *both*
          // panes, so wording that names "the first pane" would read wrong in
          // the second one.
          // どちらのペインにも当てはまる文言にする: モックは同じイベントを「両方」のペインにリプレイするので、
          // 「最初のペイン」と名指しする文言だと 2 つ目のペインでおかしく読めてしまう。
          assistantTextEvent('Here are the two sessions, side by side.', {
            id: 2,
          }),
          turnCompleteEvent('prompt-split', { id: 3 }),
        ],
      });
      // Derive the second pane's session from the scenario's OWN sessions list
      // rather than hardcoding an id: a rename/removal of the default entry
      // would otherwise surface here as a confusing SSE connection timeout
      // instead of a clear, self-explaining error.
      // 2 つ目のペインのセッションは、ID をハードコードせずシナリオ「自身の」セッション一覧から導く:
      // そうしないと既定エントリの名前変更や削除が、分かりやすい自己説明的なエラーではなく、
      // 紛らわしい SSE 接続タイムアウトとしてここに表れてしまう。
      const secondSessionId = scenario.sessions.find(
        (s) => s.sessionId !== scenario.sessionId,
      )?.sessionId;
      if (!secondSessionId) {
        throw new Error(
          'split view scenario expects a second session in the list',
        );
      }
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      // Load the primary session (this also primes the theme), then enter the
      // split via the `?split=a,b` deep link so two panes render side by side.
      // 主セッションを読み込み（これでテーマも仕込まれる）、次に `?split=a,b` のディープリンクで分割に入り、
      // 2 つのペインを左右に並べて描画させる。
      await gotoSession(page, scenario, daemon, theme);
      await page.goto(
        `/session/${encodeURIComponent(scenario.sessionId)}` +
          `?split=${encodeURIComponent(scenario.sessionId)},${encodeURIComponent(secondSessionId)}` +
          `&theme=${theme}`,
      );
      await expect(page.locator('[data-testid="split-view"]')).toBeVisible();
      // Both panes reconnect on the split navigation; settle each replay so
      // neither pane is stuck on the loading state.
      // 分割への遷移で両ペインとも再接続する。それぞれのリプレイを完了させ、どちらのペインも読み込み中で止まらないようにする。
      await completeReplay(
        page,
        daemon,
        scenario.sessionId,
        scenario.events.length,
      );
      await completeReplay(page, daemon, secondSessionId, 0);
      // The maximize control only appears with 2+ panes (#6951); waiting on it
      // confirms the split actually rendered both panes.
      // 最大化ボタンはペインが 2 つ以上あるときだけ表示される（#6951）。これを待つことで、分割が実際に両ペインを描画したと確認できる。
      await expect(
        page.getByRole('button', { name: 'Maximize pane' }).first(),
      ).toBeVisible();
      await captureScreenshot(page, `split-view-${theme}`);

      // Maximize the first pane (#6951): it fills the split and the other pane
      // hides; the button flips to "Restore pane".
      // 1 つ目のペインを最大化する（#6951）: 分割領域いっぱいに広がり、もう一方のペインは隠れる。ボタンは「Restore pane」に切り替わる。
      await page.getByRole('button', { name: 'Maximize pane' }).first().click();
      await expect(
        page.getByRole('button', { name: 'Restore pane' }),
      ).toBeVisible();
      await captureScreenshot(page, `split-view-maximized-${theme}`);

      // Restore the tiled layout (#6951): the solo pane returns to the split and
      // the hidden pane reappears — so the maximize control is back on both
      // panes. Assert the restore path (behavioral coverage) but do NOT capture
      // a screenshot: the restored layout is visually identical to the tiled
      // `split view` shot above, and the reappearing pane re-renders its content
      // just after this click, so the capture is byte-nondeterministic between
      // identical runs — a flaky, redundant view that surfaces false-positive
      // "changed" previews unrelated to the PR under review.
      // タイル状のレイアウトに戻す（#6951）: 単独表示のペインが分割に戻り、隠れていたペインが再表示されるので、
      // 最大化ボタンが両ペインに戻る。復元の経路は assert する（挙動のカバレッジ）が、スクリーンショットは撮らない:
      // 復元後のレイアウトは上の `split view` の撮影と見た目が同一であり、再表示されたペインはこのクリック直後に内容を
      // 再描画するため、同一の実行どうしでもキャプチャがバイト単位で一致しない。それは、レビュー対象の PR と無関係な
      // 「変更あり」の偽陽性プレビューを生む、不安定で冗長な画面になってしまう。
      await page.getByRole('button', { name: 'Restore pane' }).click();
      await expect(
        page.getByRole('button', { name: 'Maximize pane' }).first(),
      ).toBeVisible();
    });

    // 【補足】サイドバーで「ユーザーの対応待ち」のセッション（権限の承認待ち・AI からの質問待ち）に
    // 注意を引くピル（小さなラベル）が付く表示を撮影する。実行中とアイドルのセッションも並べて比較できるようにしている。
    test(`sidebar attention`, async ({ page }, testInfo) => {
      const stamp = '2026-07-03T00:00:00.000Z';
      const base = {
        workspaceCwd: '/tmp/qwen-web-shell-e2e',
        createdAt: stamp,
        updatedAt: stamp,
        clientCount: 1,
      };
      const scenario = createWebShellDaemonScenario({
        sessionId: 'sess-running',
        displayName: 'Run test suite',
        sessions: [
          {
            ...base,
            sessionId: 'sess-approval',
            displayName: 'Deploy to staging',
            hasActivePrompt: true,
            isWaitingForPermission: true,
          },
          {
            ...base,
            sessionId: 'sess-question',
            displayName: 'Refactor auth module',
            hasActivePrompt: true,
            isWaitingForUserQuestion: true,
          },
          {
            ...base,
            sessionId: 'sess-running',
            displayName: 'Run test suite',
            hasActivePrompt: true,
          },
          {
            ...base,
            sessionId: 'sess-idle',
            displayName: 'Draft release notes',
            clientCount: 0,
            hasActivePrompt: false,
          },
        ],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);
      // The sidebar lists every session; #6956 adds an attention pill to the
      // ones waiting on the user. Assert on session names (present on both
      // `main` and the PR) so the frame is the same shape either way — the pill
      // itself is the PR's diff that the before/after preview surfaces.
      // サイドバーは全セッションを一覧表示し、#6956 でユーザー待ちのものに注意ピルが追加された。セッション名
      // （`main` にも PR にも存在する）で assert するので、どちらでも画面の形は同じになる。ピル自体が、
      // before/after プレビューで浮かび上がる PR の差分である。
      await expect(page.getByText('Deploy to staging')).toBeVisible();
      await expect(page.getByText('Refactor auth module')).toBeVisible();
      // Assert all four sessions render (not just the two waiting ones), so a
      // regression that truncates the running or idle session is caught. The
      // running session is also the loaded one, so its name shows in the main
      // view too — scope to the sidebar landmark to keep the match unambiguous.
      // 4 つのセッションすべて（待ち状態の 2 つだけでなく）が描画されることを assert し、実行中やアイドルのセッションを
      // 切り詰めてしまうリグレッションを捕まえる。実行中のセッションは読み込み中のセッションでもあるので、その名前は
      // メイン画面にも表示される。一致を一意にするため、サイドバーのランドマーク（complementary ロール）に範囲を絞る。
      const sidebar = page.getByRole('complementary');
      await expect(sidebar.getByText('Run test suite')).toBeVisible();
      await expect(sidebar.getByText('Draft release notes')).toBeVisible();
      await captureScreenshot(page, `sidebar-attention-${theme}`);
    });

    test(`workspace sidebar`, async ({ page }, testInfo) => {
      // Two workspaces make the sidebar group sessions per workspace.
      //
      // Pin the primary workspace cwd and its loaded session name explicitly,
      // rather than leaning on createWebShellDaemonScenario's defaults: the
      // basename ("qwen-web-shell-e2e") and the settle-wait below both depend on
      // them, so a rename of those defaults in mockDaemon.ts would otherwise
      // turn this into a cryptic "not visible" failure.
      // 日本語
      // Workspace が 2 つあると、サイドバーはセッションを Workspace ごとにグループ化する。
      //
      // 主 Workspace の cwd と読み込むセッション名は、createWebShellDaemonScenario の既定値に頼らず明示的に固定する:
      // ベース名（"qwen-web-shell-e2e"）と下の完了待ちはどちらもそれらに依存しているので、mockDaemon.ts の既定値が
      // 名前変更されると、この部分が意味不明な「not visible」の失敗になってしまう。
      const primaryCwd = '/tmp/qwen-web-shell-e2e';
      const primarySessionName = 'Run auth migration';
      const secondaryCwd = '/tmp/qwen-api-service';
      const secondarySessionName = 'Audit API retries';
      const sessions = [
        {
          sessionId: 'workspace-primary-session',
          workspaceCwd: primaryCwd,
          createdAt: '2026-07-03T00:00:00.000Z',
          updatedAt: '2026-07-03T00:00:00.000Z',
          displayName: primarySessionName,
          clientCount: 1,
          hasActivePrompt: false,
        },
        {
          sessionId: 'workspace-secondary-session',
          workspaceCwd: secondaryCwd,
          createdAt: '2026-07-03T00:00:00.000Z',
          updatedAt: '2026-07-03T00:00:00.000Z',
          displayName: secondarySessionName,
          clientCount: 0,
          hasActivePrompt: false,
        },
      ] satisfies DaemonSessionSummary[];
      const scenario = createWebShellDaemonScenario({
        workspaceCwd: primaryCwd,
        displayName: primarySessionName,
        sessions,
        sessionId: 'workspace-primary-session',
        capabilities: {
          workspaces: [
            {
              id: 'ws-primary',
              cwd: primaryCwd,
              primary: true,
              trusted: true,
            },
            {
              id: 'ws-api',
              cwd: secondaryCwd,
              primary: false,
              trusted: true,
            },
          ],
        },
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);
      // Each workspace renders a section headed by its basename.
      // 各 Workspace は、そのベース名（パスの最後の部分）を見出しにしたセクションを描画する。
      const sidebar = page.getByRole('complementary');
      await expect(
        sidebar.getByText('qwen-web-shell-e2e', { exact: true }),
      ).toBeVisible();
      await expect(
        sidebar.getByText('qwen-api-service', { exact: true }),
      ).toBeVisible();
      // The primary workspace auto-expands and streams its session rows in via a
      // per-workspace fetch. Wait for the loaded session's row before capturing
      // so the async load has settled — otherwise the row list races the
      // screenshot and the capture differs between runs.
      // 主 Workspace は自動で展開され、Workspace ごとの取得でセッション行を順次読み込む。撮影前に読み込み中セッションの行を
      // 待ち、非同期の読み込みを完了させる。そうしないと行の一覧と撮影が競合し、実行ごとにキャプチャが変わってしまう。
      // 【補足】`locator('..')` は親要素（行）を指し、aria-current="page" で現在開いているセッションだと分かる。
      const sessionRow = (name: string) =>
        sidebar.locator('[data-web-shell-session-title]').filter({
          hasText: name,
        });
      await expect(sessionRow(primarySessionName)).toHaveCount(1);
      await expect(sessionRow(secondarySessionName)).toHaveCount(1);
      await expect(
        sessionRow(primarySessionName).locator('..'),
      ).toHaveAttribute('aria-current', 'page');
      await captureScreenshot(page, `workspace-sidebar-${theme}`);
    });

    test(`git mode selector`, async ({ page }, testInfo) => {
      // The new-session composer offers a git-mode selector (current branch /
      // new branch / worktree) only when the workspace the next session would
      // use is trusted AND a git repo, and App.tsx wires the intent props only
      // while no session is loaded. So this empty state is the suite's only
      // view of the popover — without a scenario the whole selector (and the
      // empty-state composer around it) is invisible to the before/after
      // preview.
      // 新規セッションの入力欄は、次のセッションが使う Workspace が信頼済み（trusted）かつ git リポジトリであるときだけ
      // git モードの選択（現在のブランチ / 新しいブランチ / worktree）を提供する。また App.tsx は、セッションが
      // 読み込まれていない間だけ意図（intent）のプロパティを配線する。そのためこの空状態がスイートで唯一のポップオーバーの
      // 画面であり、このシナリオが無いと選択 UI 全体（とそれを囲む空状態の入力欄）が before/after プレビューから見えなくなる。
      // 【補足】worktree = 同じリポジトリの別ブランチを別ディレクトリに展開して並行作業する git の機能。
      const workspaceCwd = '/tmp/qwen-web-shell-e2e';
      const scenario = createWebShellDaemonScenario({
        workspaceCwd,
        capabilities: {
          workspaces: [
            { id: 'primary', cwd: workspaceCwd, primary: true, trusted: true },
          ],
        },
        gitStatus: { v: 2, workspaceCwd, branch: 'main' },
      });
      await installScenario(page, scenario, resolveBaseURL(testInfo));
      await gotoNewSession(page, theme);

      // Closed: the composer chip advertising the current git mode.
      // 閉じた状態: 現在の git モードを示す入力欄のチップ。
      const chip = page.locator('[data-testid="git-mode-chip"]');
      await expect(chip).toBeVisible();
      await captureScreenshot(page, `git-mode-chip-${theme}`);

      // Open: the three-mode popover (current / new branch / worktree). Assert
      // an option is visible (not just the chip's aria-label) so a regression
      // that fails to open the popover fails here, not only in the visually
      // reviewed screenshot.
      // 開いた状態: 3 モード（現在 / 新ブランチ / worktree）のポップオーバー。（チップの aria-label だけでなく）選択肢が
      // 見えていることを assert するので、ポップオーバーが開かないリグレッションは、目視レビューされるスクリーンショット
      // だけでなくここでも失敗する。
      await chip.click();
      await expect(
        page.getByText('Current branch', { exact: true }),
      ).toBeVisible();
      await captureScreenshot(page, `git-mode-popover-${theme}`);

      // #7668 keeps this sub-state open. Match the option by role — its label
      // spans a name + description span, so getByText is ambiguous.
      // #7668 によりこのサブ状態は開いたまま保たれる。選択肢はロールで一致させる。ラベルが名前と説明の 2 つの span に
      // またがっているので、getByText では曖昧になる。
      const popover = page.locator('[data-slot="popover-content"]');
      await popover.getByRole('radio', { name: /New branch/ }).click();
      const branchInput = page.locator('[data-testid="git-mode-branch-input"]');
      await expect(branchInput).toBeVisible();
      await branchInput.fill('feat/my-feature');
      // Regression guard for #7668: the input flashes visible on click, but the
      // pre-fix dismissal landed ~100ms later, so an immediate assertion still
      // passed. Settle past that window and re-assert, so a re-dismissal hard-fails
      // here — mirroring the functional web-shell.git-mode.spec.ts.
      // #7668 のリグレッション防止: 入力欄はクリック時に一瞬表示されるが、修正前は約 100ms 後に閉じてしまっていたため、
      // 直後の assert は通ってしまった。その時間帯をやり過ごしてから再度 assert し、再び閉じてしまう場合はここで確実に
      // 失敗させる。機能テスト web-shell.git-mode.spec.ts と同じ考え方。
      await page.waitForTimeout(300);
      await expect(popover).toBeVisible();
      await expect(branchInput).toBeVisible();
      await expect(
        page.locator('[data-testid="git-mode-confirm-branch"]'),
      ).toBeEnabled();
      await captureScreenshot(page, `git-mode-branch-${theme}`);
    });

    // 【補足】入力欄に `/` を入れたときに出るスラッシュコマンドのメニューを撮影する。
    test(`slash menu`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario();
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await fillComposer(page, '/');
      await expect(page.locator('[data-web-shell-slash-menu]')).toBeVisible();
      await captureScreenshot(page, `slash-menu-${theme}`);
    });

    // 【補足】PR 監視ページ（3 件の監視、うち 1 件は人の判断待ち）と、予約タスク画面に出る PR 監視カードを撮影する。
    // watch() は既定値に上書き分（over）をスプレッドで合成する小さなファクトリ関数、ago(分) は固定時刻から遡った ISO 文字列を返す。
    // /scheduled-tasks のモックは、一定間隔で `/autofix-pr tick` を実行する予約タスク（gate コマンドで実行要否を判定）を返す。
    test(`PR watches`, async ({ page }, testInfo) => {
      // The PR watches page and a watch's scheduled-task card render only
      // from `GET /autofix-pr/watches`, which no other scenario answers. One
      // watch fixes in the background with an item for a person, one runs in
      // a terminal, one's PR merged with nothing running it.
      // PR 監視ページと、監視の予約タスクカードは `GET /autofix-pr/watches` からしか描画されず、他のどのシナリオもそれに
      // 応答しない。1 つ目の監視は人向けの項目を伴ってバックグラウンドで修正中、2 つ目は端末で実行中、3 つ目は PR が
      // マージ済みで何も実行していない。
      // 【補足】PR 監視（autofix PR watch）= 指定した PR の CI 失敗やレビューコメントを監視し、AI が自動で修正を試みる機能。
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            'session_events',
            'workspace_settings',
            'scheduled_task_gate',
            'autofix_pr_watches',
          ],
        },
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      const now = FIXED_CAPTURE_TIME.getTime();
      const ago = (minutes: number) =>
        new Date(now - minutes * 60_000).toISOString();
      const watch = (over: Record<string, unknown>) => ({
        pr: 12,
        repo: 'acme/widgets',
        host: 'github.com',
        url: 'https://github.com/acme/widgets/pull/12',
        headRefName: 'feat/cache',
        headSha: 'a'.repeat(40),
        pushes: 3,
        maxPushes: 10,
        session: scenario.sessionId,
        preparedAt: ago(120),
        lastCheck: ago(1),
        checkedRecently: true,
        lastRound: ago(9),
        stopped: null,
        watch: {
          every: 2,
          reply: true,
          instructions: '',
          task: 'feedc0ffee12',
        },
        ended: null,
        needsHuman: [],
        worktreeExists: true,
        fix: null,
        ...over,
      });
      const origin = new URL(resolveBaseURL(testInfo)).origin;
      await page.route(`${origin}/autofix-pr/watches`, (route) =>
        route.fulfill({
          json: {
            v: 1,
            available: true,
            root: scenario.capabilities.workspaceCwd,
            now: FIXED_CAPTURE_TIME.toISOString(),
            watches: [
              watch({
                needsHuman: [
                  {
                    sha: 'a'.repeat(40),
                    at: ago(30),
                    text: 'Should the cache key include the locale? The reviewer and the issue disagree.',
                  },
                ],
                fix: {
                  attempt: '0123456789ab',
                  startedAt: ago(6),
                  fresh: true,
                },
              }),
              watch({
                pr: 40,
                url: 'https://github.com/acme/widgets/pull/40',
                session: 'a-terminal-session',
                pushes: 0,
                lastRound: null,
              }),
              watch({
                pr: 7,
                url: 'https://github.com/acme/widgets/pull/7',
                session: 'gone-session',
                stopped: 'merged',
                checkedRecently: false,
              }),
            ],
          },
        }),
      );
      await page.route(`${origin}/scheduled-tasks`, (route) =>
        route.fulfill({
          json: {
            v: 1,
            tasks: [
              {
                id: 'watch-task',
                name: null,
                cron: '*/2 * * * *',
                prompt:
                  'Run /autofix-pr tick acme/widgets#12 --task feedc0ffee12',
                gate: '"${QWEN_CODE_CLI:-qwen}" autofix-pr snapshot 12 --gate --repo acme/widgets --host github.com --session web-shell-e2e-session --task feedc0ffee12',
                gateStatus: {
                  lastAt: now - 60_000,
                  lastOutcome: 'quiet',
                  quietSinceDelivery: 4,
                  lastDeliveredAt: now - 9 * 60_000,
                  consecutiveFailures: 0,
                },
                recurring: true,
                enabled: true,
                createdAt: now - 3_600_000,
                lastFiredAt: now - 60_000,
                nextRunAt: now + 60_000,
                sessionId: scenario.sessionId,
                sessionMode: 'persistent',
                modelServiceId: null,
                groupId: null,
                runs: [],
              },
            ],
          },
        }),
      );
      await gotoSession(page, scenario, daemon, theme);

      await page.getByRole('button', { name: 'PR watches' }).first().click();
      const watchesPage = page.getByTestId('pr-watches-page');
      await expect(watchesPage.getByTestId('autofix-pr-watch')).toHaveCount(3);
      await watchesPage.getByText('Needs your decision (1)').click();
      await captureScreenshot(page, `pr-watches-${theme}`);

      await page
        .getByRole('button', { name: 'Scheduled tasks' })
        .first()
        .click();
      await expect(page.getByTestId('autofix-pr-watch')).toHaveCount(1);
      await captureScreenshot(page, `scheduled-task-pr-watch-${theme}`);
    });

    // 【補足】`/model` コマンドで開くモデル選択ダイアログを撮影する。
    test(`model dialog`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario();
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await submitLocalCommand(page, '/model');
      await expect(page.locator('[data-web-shell-model-dialog]')).toBeVisible();
      await captureScreenshot(page, `model-dialog-${theme}`);
    });

    // 【補足】`/theme` コマンドで開くテーマ選択ダイアログを撮影する。
    test(`theme dialog`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario();
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await submitLocalCommand(page, '/theme');
      await expect(page.locator('[data-web-shell-theme-dialog]')).toBeVisible();
      await captureScreenshot(page, `theme-dialog-${theme}`);
    });

    // 【補足】設定パネルの「Archived conversations（アーカイブ済みの会話）」画面を撮影する。
    // セッション一覧 API をモックし、クエリ archiveState=archived のときだけアーカイブ済みセッションを 1 件返す。
    // URL のパスから Workspace の cwd をデコードして、応答のセッションに埋め込んでいる。
    test('archived conversations settings', async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: ['session_events', 'workspace_settings', 'session_archive'],
        },
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await page.route(
        /\/workspaces?\/[^/]+\/sessions(?:\?|$)/,
        async (route) => {
          const url = new URL(route.request().url());
          const cwd = decodeURIComponent(url.pathname.split('/')[2]!);
          await route.fulfill({
            json: {
              sessions:
                url.searchParams.get('archiveState') === 'archived'
                  ? [
                      {
                        sessionId: 'visual-archive',
                        workspaceCwd: cwd,
                        displayName: 'Archived project discussion',
                        isArchived: true,
                        updatedAt: '2026-10-25T00:00:00Z',
                      },
                    ]
                  : [],
            },
          });
        },
      );
      await gotoSession(page, scenario, daemon, theme);
      await submitLocalCommand(page, '/settings');
      await page
        .getByRole('navigation', { name: 'Settings' })
        .getByRole('button', { name: 'Archived conversations', exact: true })
        .click();
      await expect(
        page.locator('[data-web-shell-archived-sessions]'),
      ).toContainText('Archived project discussion');
      await captureScreenshot(page, `archived-settings-${theme}`);
    });

    // 【補足】設定パネル全体を撮影する。設定ハーネスページ（gotoSettingsHarness）経由で開き、
    // UI・Tools・Model などのカテゴリが並び、Model カテゴリでモデル管理ブロックが表示されることを確認する。
    test(`settings panel`, async ({ page }, testInfo) => {
      const scenario = createSettingsPanelScenario(theme);
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      // The mock daemon has no GET /workspace/models route; answer with an
      // empty list so the model block renders providers without an error hint.
      // モックデーモンには GET /workspace/models のルートが無い。空の一覧で応答し、モデルブロックがエラーヒントなしで
      // プロバイダーを描画するようにする。
      // 【補足】GET 以外は route.fallback() で、先に登録された（モックデーモン側の）ハンドラに処理を委ねる。
      await page.route('**/workspace/models', async (route) => {
        if (route.request().method() === 'GET') {
          await route.fulfill({ json: { models: [] } });
        } else {
          await route.fallback();
        }
      });
      await gotoSettingsHarness(page, scenario, daemon, theme);
      await openSettingsPanel(page);

      const nav = page.getByRole('navigation', { name: 'Settings' });
      await expect(nav.getByRole('button', { name: /^UI/ })).toBeVisible();
      await expect(nav.getByRole('button', { name: /^Tools/ })).toBeVisible();
      await nav.getByRole('button', { name: /^Model/ }).click();
      await expect(page.getByText('Fast Model', { exact: true })).toBeVisible();
      await expect(page.getByTestId('model-management')).toBeVisible();
      await captureScreenshot(page, `settings-panel-${theme}`);
    });

    // 【補足】ホストがモデル管理の「追加」「削除」を許可しない（allowAdd/allowDelete: false）場合の設定パネルを撮影する。
    // 管理対象のモデル（Managed Test Model）を 1 件追加し、モデルは一覧表示されるが「+ Add Model」や「Delete」ボタンが
    // 出ないこと、一方で許可されている操作のボタンは表示されることを確認する。
    test('settings panel with model management disabled', async ({
      page,
    }, testInfo) => {
      const scenario = createSettingsPanelScenario(theme);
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
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await page.route('**/workspace/models', async (route) => {
        if (route.request().method() === 'GET') {
          await route.fulfill({
            json: {
              models: [
                {
                  key: 'managed-test-key',
                  authType: 'openai',
                  modelId: 'managed-test-model',
                  name: 'Managed Test Model',
                  purpose: 'chat',
                  contextWindowSize: 131072,
                },
              ],
            },
          });
        } else {
          await route.fallback();
        }
      });
      await gotoSettingsHarness(page, scenario, daemon, theme, [], {
        allowAdd: false,
        allowDelete: false,
      });
      await openSettingsPanel(page);
      await page
        .getByRole('navigation', { name: 'Settings' })
        .getByRole('button', { name: /^Model/ })
        .click();
      const models = page.getByTestId('model-management');
      await expect(
        models.getByText('Managed Test Model', { exact: true }),
      ).toBeVisible();
      await expect(
        models.getByText('Qwen Test', { exact: true }),
      ).toBeVisible();
      await expect(models.getByText('Current', { exact: true })).toBeVisible();
      await expect(
        models.getByRole('button', { name: '+ Add Model', exact: true }),
      ).toHaveCount(0);
      await expect(
        models.getByRole('button', { name: /^Delete / }),
      ).toHaveCount(0);
      await expect(
        models.getByRole('button', {
          name: 'Set current Managed Test Model',
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        models.getByRole('button', {
          name: 'Provider window limit Managed Test Model',
          exact: true,
        }),
      ).toBeVisible();
      await captureScreenshot(
        page,
        `settings-panel-model-management-disabled-${theme}`,
      );
    });

    // 【補足】ホスト（Web Shell を埋め込むアプリ）が特定の設定項目を除外した場合の設定パネルを撮影する。
    // 除外: チャット幅・モデル管理・Fast Model・タイムスタンプ表示・Web 検索。
    // 除外された行が消え、表示項目が無くなったカテゴリ（Tools）はナビから消え、一部だけ除外されたカテゴリは残ることを確認する。
    test(`settings panel with host exclusions`, async ({ page }, testInfo) => {
      const scenario = createSettingsPanelScenario(theme);
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await page.route('**/workspace/models', async (route) => {
        if (route.request().method() === 'GET') {
          await route.fulfill({ json: { models: [] } });
        } else {
          await route.fallback();
        }
      });
      await gotoSettingsHarness(page, scenario, daemon, theme, [
        'builtin:chat-width',
        'builtin:model-management',
        'setting:fast-model',
        'setting:timestamps',
        'setting:web-search',
      ]);
      await openSettingsPanel(page);

      // Excluded rows vanish, and a category left with nothing visible —
      // here Tools — drops out of the nav entirely.
      // 除外された行は消え、表示するものが何も残らないカテゴリ（ここでは Tools）はナビゲーションから丸ごと消える。
      const nav = page.getByRole('navigation', { name: 'Settings' });
      await expect(nav.getByRole('button', { name: /^Tools/ })).toHaveCount(0);
      // Rows render only for the active category, so the chat-width absence
      // is observable only after opening UI — pin the category itself first.
      // 行は選択中のカテゴリ分しか描画されないので、チャット幅が無いことは UI カテゴリを開いて初めて観測できる。
      // まずカテゴリ自体を確定させる。
      await nav.getByRole('button', { name: /^UI/ }).click();
      await expect(page.getByText('Theme', { exact: true })).toBeVisible();
      await expect(page.getByText('Chat width', { exact: true })).toHaveCount(
        0,
      );
      // General lost only `setting:timestamps`, so the category keeps its nav
      // button and its surviving rows while the excluded row leaves.
      // General が失ったのは `setting:timestamps` だけなので、カテゴリはナビボタンと残りの行を保ち、除外された行だけが消える。
      await nav.getByRole('button', { name: /^General/ }).click();
      await expect(
        page.getByText('Auto-update', { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText('Show Timestamps', { exact: true }),
      ).toHaveCount(0);
      await nav.getByRole('button', { name: /^Model/ }).click();
      await expect(
        page.getByText('Model Fallbacks', { exact: true }),
      ).toBeVisible();
      await expect(page.getByText('Fast Model', { exact: true })).toHaveCount(
        0,
      );
      await expect(page.getByTestId('model-management')).toHaveCount(0);
      await captureScreenshot(page, `settings-panel-exclusions-${theme}`);
    });

    // 【補足】ツール実行の許可を求めるパネル（permission request: AI がファイル編集やコマンド実行をする前にユーザーへ承認を求める）を撮影する。
    test(`permission panel`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        events: [permissionRequestEvent('perm-visual', { id: 1 })],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await expect(
        page.locator('[data-web-shell-permission-panel]'),
      ).toBeVisible();
      await captureScreenshot(page, `permission-panel-${theme}`);
    });

    // 【補足】ファイル編集の承認カードに、変更差分（diff）と Workspace 外への書き込み警告が両方表示されることを撮影する。
    test(`edit approval diff`, async ({ page }, testInfo) => {
      // Edit permission_request payloads carry the change as a `{ type: 'diff',
      // path, oldText, newText }` content block alongside outside-workspace
      // warnings. The Web Shell adapter used to drop the diff block, so the
      // approval card showed only the warning and the user approved a file
      // change without seeing it (#11966). Seed the exact shape
      // `permissionUtils.buildPermissionRequestContent` emits so a regression
      // in either the adapter or the approval card resurfaces here.
      // ファイル編集の permission_request のペイロードは、変更内容を `{ type: 'diff', path, oldText, newText }` の
      // コンテンツブロックとして、Workspace 外への書き込み警告と一緒に運ぶ。以前の Web Shell のアダプターは diff ブロックを
      // 捨てていたため、承認カードには警告しか表示されず、ユーザーは変更内容を見ないままファイル変更を承認していた（#11966）。
      // `permissionUtils.buildPermissionRequestContent` が出力するのとまったく同じ形を投入し、アダプターと承認カードの
      // どちらかでリグレッションが起きればここで再発が見えるようにする。
      const scenario = createWebShellDaemonScenario({
        events: [
          {
            id: 1,
            v: 1,
            type: 'permission_request',
            data: {
              requestId: 'perm-edit-visual',
              toolCall: {
                toolCallId: 'perm-edit-visual',
                title: 'Edit: /outside/example.txt',
                kind: 'edit',
                _meta: { toolName: 'replace' },
                content: [
                  {
                    type: 'content',
                    content: {
                      type: 'text',
                      text: 'Path is outside the workspace',
                    },
                  },
                  {
                    type: 'diff',
                    path: '/outside/example.txt',
                    oldText: 'hello world\nline two\n',
                    newText: 'hello Qwen\nline two\nline three\n',
                  },
                ],
              },
              options: [
                { optionId: 'allow_once', label: 'Allow once' },
                { optionId: 'reject_once', label: 'Reject' },
              ],
            },
          },
        ],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await expect(
        page.locator('[data-web-shell-permission-panel]'),
      ).toBeVisible();
      await expect(
        page.getByText('Path is outside the workspace'),
      ).toBeVisible();
      // The diff renderer paints deletion/addition rows before any option is
      // chosen — this is exactly what the pre-fix approval card was missing.
      // diff の描画は、どの選択肢も選ばれる前に削除行/追加行を表示する。これこそ修正前の承認カードに欠けていたもの。
      await expect(page.getByText('hello world')).toBeVisible();
      await expect(page.getByText('hello Qwen')).toBeVisible();
      await captureScreenshot(page, `edit-approval-diff-${theme}`);
    });

    // 【補足】コードレビュー結果の成果物を専用画面で開いた状態と、その全画面表示を撮影する。
    test(`code review artifact`, async ({ page }, testInfo) => {
      // The dedicated code-review renderer is gated three ways: the
      // `session_artifacts` capability, an artifact whose metadata marks it
      // `code_review`, and a readable workspace file behind it. Without a
      // scenario seeding all three, the whole detail view stays invisible to
      // the before/after preview.
      // 専用のコードレビュー表示は 3 つの条件で有効になる: `session_artifacts` 機能、メタデータで `code_review` と
      // 示された成果物（artifact）、そしてその裏にある読み取り可能な Workspace のファイル。この 3 つをすべて投入する
      // シナリオが無いと、詳細画面全体が before/after プレビューから見えないままになる。
      // 【補足】artifact = エージェントが record_artifact ツールで「成果物」として登録したファイル。ここではレビュー結果の JSON。
      // reviewDocument は判定（verdict）、指摘（findings）、件数集計（counts）を含むレビュー結果の本体。
      const reviewPath = '.qwen/reviews/pr-1234.json';
      const reviewDocument = {
        schemaVersion: 1,
        target: 'local',
        effort: 'high',
        verdict: {
          event: 'REQUEST_CHANGES',
          verdictLine: 'Verdict: Request changes (1 Critical, 1 Suggestion)',
          baseEvent: 'REQUEST_CHANGES',
          cappedBy: ['Critical finding f-critical is unresolved'],
          downgraded: false,
          downgradedFrom: null,
        },
        findings: [
          {
            id: 'f-critical',
            severity: 'Critical',
            confidence: 'high',
            source: 'review',
            summary:
              'Review verdict is reported even when the child process times out',
            shortSummary: 'timeout treated as success',
            failureScenario:
              'When `review run` times out, the CLI still prints a verdict as if the review completed.',
            witness:
              'Probe: forced a 1ms timeout — BASE prints "Verdict: Approve", PR exits 1 with "review incomplete" — flipped.',
            suggestedFix:
              'Fail closed when timedOut is true instead of reporting the verdict.',
            category: 'correctness',
            locations: [
              { file: 'packages/cli/src/commands/review.ts', line: 412 },
            ],
            outcome: 'fixed',
            outcomeNote: 'Timeouts now surface as incomplete.',
          },
          {
            id: 'f-suggestion',
            severity: 'Suggestion',
            confidence: 'low',
            source: 'lint',
            summary:
              'Artifact evidence links should render their file name only',
            shortSummary: 'verbose evidence labels',
            failureScenario:
              'Long asset URLs overflow the finding card in narrow panels.',
            locations: [
              {
                file: 'packages/web-shell/client/components/artifacts/CodeReviewArtifactDetail.tsx',
                line: 540,
              },
            ],
            assets: [
              'https://assets.example.com/reviews/pr-1234/f-suggestion.png',
            ],
          },
        ],
        counts: {
          total: 2,
          bySeverity: { Critical: 1, Suggestion: 1, 'Nice to have': 0 },
          byConfidence: { high: 1, low: 1 },
          byOutcome: { fixed: 1, skipped: 0, no_change_needed: 0 },
          held: 0,
        },
        outcomesRecorded: true,
        markdownReportPath: '.qwen/reviews/pr-1234.md',
      };
      const reviewDocumentJson = JSON.stringify(reviewDocument);
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            'session_events',
            'permission_vote',
            'session_permission_vote',
            'session_scope_override',
            'session_source_metadata',
            'workspace_settings',
            'workspace_voice',
            'session_artifacts',
          ],
        },
        events: [
          userTextEvent('Review my changes and save the report.', { id: 1 }),
          toolCallEvent(
            'call-record-review',
            'record_artifact',
            { title: 'Code review result', workspacePath: reviewPath },
            { id: 2, rawOutput: { recorded: true } },
          ),
          assistantTextEvent('Review saved to the workspace.', { id: 3 }),
          turnCompleteEvent('prompt-review', { id: 4 }),
        ],
        artifacts: [
          {
            id: 'artifact-code-review',
            kind: 'other',
            storage: 'workspace',
            source: 'tool',
            status: 'available',
            title: 'Code review result',
            workspacePath: reviewPath,
            mimeType: 'application/json',
            sizeBytes: reviewDocumentJson.length,
            metadata: { artifactType: 'code_review', schemaVersion: 1 },
            retention: 'restorable',
            clientRetained: false,
            createdAt: '2026-07-03T00:00:00.000Z',
            updatedAt: '2026-07-03T00:00:00.000Z',
            toolCallId: 'call-record-review',
            toolName: 'record_artifact',
          },
        ],
        workspaceFiles: { [reviewPath]: reviewDocumentJson },
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      // Open the artifact card the turn outputs render for the recorded
      // artifact; the right panel then loads the workspace file and renders
      // the dedicated detail view instead of the generic file preview.
      // 記録された成果物についてターンの出力に描画される成果物カードを開く。すると右パネルが Workspace のファイルを読み込み、
      // 汎用のファイルプレビューではなく専用の詳細画面を描画する。
      await page
        .locator('[data-web-shell-message-list]')
        .getByRole('button', { name: 'Open', exact: true })
        .click();
      await expect(page.getByText('Authoritative verdict')).toBeVisible();
      await expect(
        page.getByText('Verdict: Request changes (1 Critical, 1 Suggestion)'),
      ).toBeVisible();
      await expect(
        page.getByText(
          'Review verdict is reported even when the child process times out',
        ),
      ).toBeVisible();
      // The witness row — the executed evidence the witness rule delivers to
      // the author; gating the shot on it keeps this scenario a coverage
      // witness for the field, not just for the card.
      // witness の行（witness ルールが作成者に届ける、実際に実行して得た証拠）。撮影をこれにゲートすることで、
      // このシナリオがカードだけでなくこのフィールドのカバレッジの証人にもなる。
      await expect(page.getByText('forced a 1ms timeout')).toBeVisible();
      await captureScreenshot(page, `code-review-artifact-${theme}`);

      // Fullscreen is only reachable once the panel is open; without
      // expanding it here, the toggle and the fullscreen surface stay
      // invisible to the before/after preview.
      // 全画面表示はパネルを開いて初めて到達できる。ここで展開しないと、切り替えボタンと全画面表示は
      // before/after プレビューから見えないままになる。
      await page
        .getByRole('button', { name: 'Fullscreen', exact: true })
        .click();
      await expect(
        page.locator('[class*="artifactPanelFullscreen"]'),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Exit fullscreen', exact: true }),
      ).toBeVisible();
      await captureScreenshot(page, `code-review-artifact-fullscreen-${theme}`);

      // Escape shrinks the panel back to its dock. Assert the restore
      // path without a second capture: the docked layout is the same
      // view as the code-review-artifact shot above.
      // Escape でパネルはドック位置に戻る。復元の経路は 2 枚目の撮影なしで assert する: ドック表示は
      // 上の code-review-artifact の撮影と同じ画面だからである。
      await page.keyboard.press('Escape');
      await expect(
        page.locator('[class*="artifactPanelFullscreen"]'),
      ).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: 'Fullscreen', exact: true }),
      ).toBeVisible();
    });

    // 【補足】狭い画面（390px）でドロワーとして浮動表示される右パネルを全画面化した状態を撮影する。
    test(`drawer fullscreen`, async ({ page }, testInfo) => {
      // The floating drawer's fullscreen path is styled independently of the
      // docked surface (width, rounding, borders, safe-area padding); at a
      // narrow viewport the panel floats, so capture it there.
      // 浮動ドロワーの全画面表示は、ドック表示とは独立にスタイルが定義されている（幅、角丸、枠線、セーフエリアの余白）。
      // 狭いビューポートではパネルが浮動表示になるので、そこで撮影する。
      const reportPath = 'reports/summary.json';
      const reportJson = JSON.stringify({
        summary: 'Drawer fullscreen visual check',
      });
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            'session_events',
            'permission_vote',
            'session_permission_vote',
            'session_scope_override',
            'session_source_metadata',
            'workspace_settings',
            'workspace_voice',
            'session_artifacts',
          ],
        },
        events: [
          userTextEvent('Open the saved report.', { id: 1 }),
          toolCallEvent(
            'call-record-report',
            'record_artifact',
            { title: 'Summary report', workspacePath: reportPath },
            { id: 2, rawOutput: { recorded: true } },
          ),
          assistantTextEvent('Report saved to the workspace.', { id: 3 }),
          turnCompleteEvent('prompt-drawer', { id: 4 }),
        ],
        artifacts: [
          {
            id: 'artifact-report',
            kind: 'other',
            storage: 'workspace',
            source: 'tool',
            status: 'available',
            title: 'Summary report',
            workspacePath: reportPath,
            mimeType: 'application/json',
            sizeBytes: reportJson.length,
            retention: 'restorable',
            clientRetained: false,
            createdAt: '2026-07-03T00:00:00.000Z',
            updatedAt: '2026-07-03T00:00:00.000Z',
            toolCallId: 'call-record-report',
            toolName: 'record_artifact',
          },
        ],
        workspaceFiles: { [reportPath]: reportJson },
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      // Below the (min-width: 1001px) dock breakpoint the panel floats in a
      // drawer instead of docking.
      // （min-width: 1001px）のドック切り替え幅より狭いと、パネルはドックせずドロワー内に浮動表示される。
      // 【補足】ドロワーはポータル（data-web-shell-portal-root: 本体 DOM の外に描画する領域）内に出るので、そこから探す。
      await page.setViewportSize({ width: 390, height: 844 });
      await page
        .locator('[data-web-shell-message-list]')
        .getByRole('button', { name: 'Open', exact: true })
        .click();
      const drawerAside = page.locator(
        '[data-web-shell-portal-root] aside[aria-label="Right panel"]',
      );
      await expect(drawerAside).toBeVisible();

      await drawerAside
        .getByRole('button', { name: 'Fullscreen', exact: true })
        .click();
      await expect(
        page.locator('aside[class*="panelFullscreen"]'),
      ).toBeVisible();
      await captureScreenshot(page, `drawer-fullscreen-${theme}`);

      // Escape shrinks the surface back to the drawer width; the drawer
      // itself stays open.
      // Escape で表示はドロワーの幅に戻る。ドロワー自体は開いたまま。
      await page.keyboard.press('Escape');
      await expect(page.locator('aside[class*="panelFullscreen"]')).toHaveCount(
        0,
      );
      await expect(drawerAside).toBeVisible();
    });
  });
}
