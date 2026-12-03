/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 右パネルの「トラジェクトリ（trajectory）」ビューを検証する Playwright の E2E テスト。
// トラジェクトリは、エージェントの実行過程（ユーザー発言・LLM へのリクエスト・回答・ツール呼び出し）を
// 時系列の表（仮想スクロールされるグリッド）と、上部の概要ストリップ（タイムライン上の区間 span）で
// 可視化し、各行の所要時間・TTFT（最初のトークンまでの時間）・ツールの入出力などを詳細パネル
// （インスペクター）で確認できる機能。主な検証観点:
// - 仮想化されたグリッドのスクロール・選択・キーボード操作・ライブ追従（Live / Paused）
// - 詳細パネルの表示形態（狭いときは drill-in で一覧を覆う、広いときは side で横に並ぶ）とリサイズ
// - フィルター・検索・ズーム・ページング読み込みなどで追加のデータ取得が起きないこと
// - パネル幅 320 / 480 / 960px、英語/中国語、ライト/ダークでレイアウトが崩れないこと
// デーモンは ./utils/mockDaemon.ts で模擬し、会話記録（transcript）のページは transcriptEvents() で生成する。
// 一部テストは .qwen/e2e-tests/trajectory-pr1, -pr2 にスクリーンショット（PR の証跡）を保存する。

/**
 * Turns in the served page. Five rows each — header, prompt, request, answer,
 * tool — is well past what fits, which is the point: the grid is virtualized,
 * so every assertion about scrolling needs rows that are not all mounted.
 *
 * 日本語
 * 配信されるページに含まれるターン数。1 ターンあたり 5 行（見出し・プロンプト・リクエスト・回答・ツール）
 * なので、画面に収まる量をはるかに超える。それが狙い: グリッドは仮想化（virtualized: 見えている行だけを
 * DOM に描画する方式）されているので、スクロールに関するあらゆる検証には「全部はマウントされていない行」が必要になる。
 */
const TURNS = 40;
const ROWS_PER_TURN = 5;
/**
 * Turns start a minute apart and each is busy for about a second, so the
 * overview's idle-time cut is what makes the spans wide enough to click.
 *
 * 日本語
 * 各ターンは 1 分間隔で始まり、それぞれ約 1 秒だけ処理中になる。概要ストリップが
 * アイドル時間（何もしていない時間）を切り詰めるので、区間（span）がクリックできる幅になる。
 * 【補足】SESSION_START はセッション開始時刻（エポックミリ秒）、turnStart(n) は n ターン目の開始時刻。
 */
const SESSION_START = 1_760_000_000_000;
const turnStart = (turn: number) => SESSION_START + turn * 60_000;

// 【補足】ACP の sessionUpdate 通知 1 件を、デーモンの SSE イベント（type: 'session_update'）に包む。
// `as unknown as DaemonEvent` は型チェックを意図的に迂回する二段キャスト。テスト用に
// 型定義に無いフィールド（_meta.timing など）を自由に入れるために使っている。
function sessionUpdate(update: Record<string, unknown>): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: update,
  } as unknown as DaemonEvent;
}

// 【補足】イベントに付ける _meta。会話記録ファイル上のどのレコードから作られたか
// （sourceRecordIds / recordId）を示し、トラジェクトリ側で行とレコードを対応付けるのに使われる。
function recordMeta(recordId: string): Record<string, unknown> {
  return {
    qwenTranscript: { sourceRecordIds: [recordId], segmentId: `${recordId}:0` },
    'qwen.session.recordId': recordId,
  };
}

/**
 * One page of transcript events in the shape paged replay produces: a prompt,
 * a request timing frame, an answer, and a tool call whose own frame carries
 * its duration.
 *
 * 日本語
 * ページング再生（paged replay）が生成するのと同じ形の、会話記録イベント 1 ページ分。
 * プロンプト、リクエストの計測フレーム、回答、そして自身の計測フレームに所要時間を持つツール呼び出し。
 * 【補足】1 ターン分のイベント列（turn は 1 始まりの通し番号）:
 * 1. user_message_chunk: 「Prompt number N」
 * 2. 空テキストの agent_message_chunk + _meta.timing（kind: 'request'）: LLM リクエストの所要時間・TTFT・モデル名
 * 3. agent_message_chunk: 「Answer number N」
 * 4. tool_call（in_progress）: read_file ツールの呼び出し（入力は file_path）
 * 5. 空テキストの agent_message_chunk + _meta.timing（kind: 'tool'）: ツールの所要時間
 * 6. tool_call_update（completed）: ツール完了（出力は無いので詳細では「Not recorded」になる）
 * 所要時間に turn を足しているのは、行ごとに値を変えて表示内容で行を特定できるようにするため。
 */
function transcriptEvents(turns: number, firstTurn = 1): DaemonEvent[] {
  const events: DaemonEvent[] = [];
  for (let turn = firstTurn; turn < firstTurn + turns; turn += 1) {
    const callId = `call_${String(turn).padStart(4, '0')}`;
    events.push(
      sessionUpdate({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: `Prompt number ${turn}` },
        _meta: recordMeta(`rec-${turn}-user`),
      }),
      sessionUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          timing: {
            kind: 'request',
            durationMs: 1000 + turn,
            startedAt: turnStart(turn),
            ttftMs: 400 + turn,
            status: 'ok',
            model: 'qwen3.8-max',
            responseId: `chatcmpl-${turn}`,
          },
          'qwen.session.recordId': `rec-${turn}-timing`,
        },
      }),
      sessionUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Answer number ${turn}` },
        _meta: recordMeta(`rec-${turn}-answer`),
      }),
      sessionUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        status: 'in_progress',
        title: `ReadFile: note-${turn}.txt`,
        kind: 'read',
        rawInput: { file_path: `/workspace/demo/note-${turn}.txt` },
        _meta: { toolName: 'read_file', ...recordMeta(`rec-${turn}-call`) },
      }),
      sessionUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          timing: {
            kind: 'tool',
            durationMs: 20 + turn,
            // The request's end: the tool ran as soon as the model asked.
            // リクエストの終了時刻: モデルが要求した直後にツールが実行されたとみなす。
            startedAt: turnStart(turn) + 1000 + turn,
            callId,
            toolName: 'read_file',
            toolStatus: 'success',
          },
          'qwen.session.recordId': `rec-${turn}-tooltiming`,
        },
      }),
      sessionUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        status: 'completed',
        _meta: { toolName: 'read_file', ...recordMeta(`rec-${turn}-result`) },
      }),
    );
  }
  return events;
}

/** Picks a facet in the toolbar's Filter popover, opening it when needed. （ツールバーのフィルターポップオーバーで条件を 1 つ選ぶ。閉じていれば先に開く） */
async function chooseFilter(
  page: Page,
  group: 'Record type' | 'Execution status',
  option: string,
) {
  const popover = page.getByRole('dialog');
  if (!(await popover.isVisible()))
    await page
      .locator('[data-trajectory-filters]')
      .getByRole('button', { name: /^Filter/ })
      .click();
  await popover
    .getByRole('radiogroup', { name: group })
    .getByRole('radio', { name: option, exact: true })
    .click();
}

// 【補足】フィルターポップオーバーで、指定グループ（記録の種類 / 実行状態）の指定項目が
// 選択済み（ラジオボタンがチェック状態）であることを確認する。閉じていれば開いてから確認する。
async function expectFilter(
  page: Page,
  group: 'Record type' | 'Execution status',
  option: string,
) {
  const popover = page.getByRole('dialog');
  if (!(await popover.isVisible()))
    await page
      .locator('[data-trajectory-filters]')
      .getByRole('button', { name: /^Filter/ })
      .click();
  await expect(
    popover
      .getByRole('radiogroup', { name: group })
      .getByRole('radio', { name: option, exact: true }),
  ).toBeChecked();
}

// 【補足】共通準備: TURNS ターン分の会話記録でセッション画面を開き、右パネルを開いて
// トラジェクトリビューに切り替え、行グリッド（trajectory-rows）の Locator を返す。
// options.hasMore: 会話記録に「さらに古いページがある」と応答させる（ページング読み込みの検証用）。
// options.transcriptPage: 会話記録ページの内容を丸ごと差し替える。
// ボタン名の正規表現は英語/中国語どちらの UI でも一致させるため。
async function openTrajectory(
  page: Page,
  baseURL: string,
  options: {
    hasMore?: boolean;
    transcriptPage?: WebShellDaemonScenario['transcriptPage'];
  } = {},
): Promise<Locator> {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: '/tmp/qwen-web-shell-e2e',
    transcriptPage: options.transcriptPage ?? {
      events: transcriptEvents(TURNS),
      ...(options.hasMore ? { hasMore: true } : {}),
    },
  });
  await installMockDaemon(page, scenario, { baseURL });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();

  await page
    .getByRole('button', { name: /Toggle right panel|切换右侧扩展区/ })
    .click();
  await page.getByTestId('right-panel-open-trajectory').click();
  const grid = page.getByTestId('trajectory-rows');
  await expect(grid).toBeVisible();
  return grid;
}

// 【補足】上部の概要ストリップ（trajectory-overview）にある区間（span）要素をすべて指す Locator。
function overviewSpans(page: Page): Locator {
  return page.locator(
    '[data-testid="trajectory-overview"] [data-testid="trajectory-span"]',
  );
}

async function activeRowOf(page: Page, grid: Locator): Promise<Locator> {
  await expect(grid).toHaveAttribute('aria-activedescendant', /.+/);
  const active = await grid.getAttribute('aria-activedescendant');
  // Matched as an attribute, not as `#id`: React's `useId` puts colons in
  // the value, which a CSS id selector cannot carry.
  // `#id` ではなく属性として照合する: React の `useId` は値にコロンを含めるため、CSS の id セレクターでは扱えない。
  // 【補足】グリッドは aria-activedescendant（フォーカスは grid に置いたまま「現在行」を ID で示す
  // ARIA の仕組み）で現在行を表す。この関数はその ID の行要素を返す。
  return page.locator(`[id="${active}"]`);
}

/** The right panel's edge; the details split has a handle of its own. （右パネルの境界のリサイズハンドル。詳細パネルの分割には別のハンドル「Resize details」がある） */
const RIGHT_PANEL_HANDLE =
  '[role="separator"][aria-orientation="vertical"]:not([aria-label="Resize details"])';

// 【補足】右パネルの境界ハンドルをマウスでドラッグして、トラジェクトリパネルを指定幅にする。
// パネルは画面右側にあるので、左へ（current - width だけ）動かすと広がる。
async function resizePanel(page: Page, width: number) {
  const panel = page.getByTestId('trajectory-panel');
  const current = (await panel.boundingBox())!.width;
  const handle = (await page.locator(RIGHT_PANEL_HANDLE).last().boundingBox())!;
  await page.mouse.move(
    handle.x + handle.width / 2,
    handle.y + handle.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    handle.x + handle.width / 2 + current - width,
    handle.y + handle.height / 2,
    { steps: 5 },
  );
  await page.mouse.up();
  await expect
    .poll(async () => Math.round((await panel.boundingBox())!.width))
    .toBe(width);
}

/** Rows the virtualizer has mounted, which is never the whole page. （仮想化によって DOM にマウントされている行。ページ全体の行になることはない） */
function mountedRows(page: Page): Locator {
  return page.locator('[data-testid="trajectory-rows"] [role="row"]');
}

test.describe('trajectory panel', () => {
  // 【補足】「最近の実行（Recent executions）」セクションのライブ追従を検証する。
  // - 通常は Live（新しい実行が来たら先頭へ追従）。End キーやスクロールで一覧を動かすと Paused になる。
  // - Paused 中に新しい実行が届いても、画面上の基準行（anchor: 一番上に見えている行のキーと位置）が
  //   動かず、「新しい実行が届いた」印だけが出る。全画面の切り替えやセクションの折りたたみ/展開の後も同じ。
  // - Live に戻すと先頭（scrollTop 0）へスクロールし、そのときだけ会話記録（/transcript）を 1 回再取得する。
  // 実行イベント（executionLifecycle）は /load の応答の compactedReplay に 40 件を入れて初期表示させる。
  test('preserves a paused execution anchor through live updates and collapse @smoke', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    const scenario = createWebShellDaemonScenario({
      transcriptPage: { events: transcriptEvents(TURNS) },
    });
    // 【補足】LLM リクエストの開始（phase: 'started'）を表す実行ライフサイクルイベントを作る。
    const execution = (index: number): DaemonEvent => ({
      v: 1,
      id: index + 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'agent_message_chunk',
        _meta: {
          executionLifecycle: {
            v: 1,
            kind: 'request',
            phase: 'started',
            executionId: `request-${index}`,
            sessionId: scenario.sessionId,
            promptId: 'p',
            model: `model-${index}`,
            startedAt: SESSION_START + index,
          },
        },
      },
    });
    scenario.events = Array.from({ length: 40 }, (_, index) =>
      execution(index),
    );
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    // 【補足】セッション読み込み API（/load）を横取りし、40 件の実行イベントを含む状態を返す。
    await page.route(`**/session/${scenario.sessionId}/load`, (route) =>
      route.fulfill({
        json: {
          sessionId: scenario.sessionId,
          workspaceCwd: scenario.workspaceCwd,
          clientId: scenario.clientId,
          attached: true,
          createdAt: Date.now(),
          hasActivePrompt: false,
          state: scenario.state,
          compactedReplay: scenario.events,
          liveJournal: [],
          lastEventId: 40,
          eventEpoch: 'trajectory-follow-test',
        },
      }),
    );
    await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
    await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent({ v: 1, type: 'replay_complete', data: {} });
    await page
      .getByRole('button', { name: /Toggle right panel|切换右侧扩展区/ })
      .click();
    await page.getByTestId('right-panel-open-trajectory').click();
    const section = page.getByTestId('trajectory-executions');
    const grid = section.getByRole('grid');
    await expect(page.getByTestId('trajectory-follow-status')).toHaveText(
      'Live',
    );
    await expect(grid).toHaveAttribute('aria-rowcount', '40');
    expect(await grid.getByRole('row').count()).toBeLessThan(40);
    await grid.focus();
    await grid.press('End');
    await expect(page.getByTestId('trajectory-follow-status')).toHaveText(
      'Paused',
    );
    await expect(grid.locator('[data-active="true"]')).toBeInViewport();
    await expect(grid).toHaveAttribute('aria-activedescendant', /.+/);
    await page.getByTestId('trajectory-follow-status').click();
    await expect(page.getByTestId('trajectory-follow-status')).toHaveText(
      'Live',
    );
    const historyReads = () =>
      daemon.requests.filter((request) => /\/transcript$/.test(request.path))
        .length;
    const beforeReads = historyReads();
    // 【補足】グリッドの上端に最初に見えている行の実行キーと、上端からのずれ（px）を返す。
    // これが変わらなければ「ユーザーが見ている位置が保たれている」と言える。
    const anchor = () =>
      grid.evaluate((element) => {
        const top = element.getBoundingClientRect().top;
        const row = Array.from(
          element.querySelectorAll<HTMLElement>('[role="row"]'),
        ).find((row) => row.getBoundingClientRect().bottom > top);
        return {
          key: row?.dataset.executionKey,
          offset: row
            ? Math.round(row.getBoundingClientRect().top - top)
            : undefined,
        };
      });
    await grid.evaluate((element) => {
      element.scrollTop = 347;
    });
    await expect(page.getByTestId('trajectory-follow-status')).toHaveText(
      'Paused',
    );
    const held = await anchor();
    expect(held.key).toBeTruthy();
    await daemon.sendEvent(execution(40));
    await expect(grid).toHaveAttribute('aria-rowcount', '41');
    await expect.poll(anchor).toEqual(held);
    await expect(
      page
        .getByTestId('trajectory-jump-latest')
        .getByRole('img', { name: 'New executions arrived' }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Fullscreen' }).click();
    await expect.poll(anchor).toEqual(held);
    await page.getByRole('button', { name: 'Exit fullscreen' }).click();
    await expect.poll(anchor).toEqual(held);
    await section.getByRole('button', { name: /Recent executions/ }).click();
    await daemon.sendEvent(execution(41));
    await expect(
      section.getByRole('button', { name: /Recent executions/ }),
    ).toContainText('(42)');
    await expect(grid).toHaveCount(0);
    await section.getByRole('button', { name: /Recent executions/ }).click();
    await expect.poll(anchor).toEqual(held);
    expect(historyReads()).toBe(beforeReads);
    const button = page.getByTestId('trajectory-follow-status');
    await button.click();
    await expect(page.getByTestId('trajectory-follow-status')).toHaveText(
      'Live',
    );
    await expect
      .poll(() => grid.evaluate((element) => element.scrollTop))
      .toBe(0);
    await expect(button).toBeFocused();
    expect(historyReads()).toBe(beforeReads + 1);
  });

  // 【補足】高さ 600px の低い画面でも、詳細パネル（drill-in 表示）をホイールでスクロールすれば
  // ツール入力の内容と「Copy Input」ボタンに届き、コピー結果が表示内容（JSON）と一致することを検証する。
  test('keeps inspector content and copy reachable in a short window @smoke', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1600, height: 600 });
    await page
      .context()
      .grantPermissions(['clipboard-read', 'clipboard-write']);
    await openTrajectory(page, String(testInfo.project.use.baseURL));
    const panel = page.getByTestId('trajectory-panel');
    await panel.getByTestId('trajectory-row-tool').last().click();
    const detail = panel.getByTestId('trajectory-detail');
    await expect(detail).toHaveAttribute('data-presentation', 'drill-in');
    const input = detail.locator('[data-section="input"]');
    const content = input.locator('pre');
    const copy = input.getByRole('button', { name: 'Copy Input' });
    const box = (await panel.boundingBox())!;
    await page.mouse.move(box.x + 20, box.y + 20);
    await page.mouse.wheel(0, 600);
    await expect(content).toBeInViewport();
    await expect(copy).toBeInViewport();
    await expect(content).toContainText('/workspace/demo/note-40.txt');
    await copy.click();
    await expect(copy).toBeFocused();
    await expect(detail.getByRole('status')).toHaveText('Copied');
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toBe(await content.textContent());
    expect(JSON.parse(copied)).toEqual({
      file_path: `/workspace/demo/note-${TURNS}.txt`,
    });
  });

  // 【補足】ツール行を選択して詳細を表示しても、追加の会話記録や添付ファイルの取得
  // （/transcript, /attachments）が発生しない（すでに読み込んだデータだけで表示する）ことを検証する。
  // あわせて、凡例のアイコンが文字と縦中央揃えであること、パネル幅 320 / 960px で行の計測値表示が
  // 行からはみ出さないこと、ID 欄に call_0040 が出ること、閉じるとグリッドにフォーカスが戻ることを確認する。
  // page.on('request') はページが発行した全リクエストを監視するイベントリスナー。
  test('inspects a selected tool without fetching more transcript data @smoke', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 2400, height: 900 });
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
    );
    const failedLegend = page.getByText('Failed', { exact: true });
    const legendBox = (await failedLegend.boundingBox())!;
    const iconBox = (await failedLegend.locator('svg').boundingBox())!;
    expect(
      Math.abs(
        iconBox.y + iconBox.height / 2 - (legendBox.y + legendBox.height / 2),
      ),
    ).toBeLessThanOrEqual(1);
    let detailRequests = 0;
    page.on('request', (request) => {
      if (/\/transcript(?:\?|$)|\/attachments?\//.test(request.url())) {
        detailRequests += 1;
      }
    });
    const tool = page.getByTestId('trajectory-row-tool').last();
    await tool.click();
    const inspector = page.getByTestId('trajectory-detail');
    await expect(inspector).toBeVisible();
    await expect(tool).toBeInViewport();
    await expect(inspector.locator('[data-section="input"]')).toContainText(
      `/workspace/demo/note-${TURNS}.txt`,
    );
    await expect(inspector.locator('[data-section="output"]')).toContainText(
      'Not recorded',
    );
    const evidenceDir = resolve(
      process.cwd(),
      '../../.qwen/e2e-tests/trajectory-pr2',
    );
    mkdirSync(evidenceDir, { recursive: true });
    const panel = page.getByTestId('trajectory-panel');
    const resizeHandle = page.locator(RIGHT_PANEL_HANDLE).last();
    for (const width of [320, 960]) {
      const current = (await panel.boundingBox())!.width;
      const handle = (await resizeHandle.boundingBox())!;
      await page.mouse.move(
        handle.x + handle.width / 2,
        handle.y + handle.height / 2,
      );
      await page.mouse.down();
      await page.mouse.move(
        handle.x + handle.width / 2 + current - width,
        handle.y + handle.height / 2,
        { steps: 5 },
      );
      await page.mouse.up();
      await expect
        .poll(async () => Math.round((await panel.boundingBox())!.width))
        .toBe(width);
      await expect(tool).toBeInViewport();
      const rowBox = (await tool.boundingBox())!;
      const metricsBox = (await tool
        .getByTestId('trajectory-row-metrics')
        .boundingBox())!;
      expect(metricsBox.y).toBeGreaterThanOrEqual(rowBox.y - 1);
      expect(metricsBox.y + metricsBox.height).toBeLessThanOrEqual(
        rowBox.y + rowBox.height + 1,
      );
      expect(metricsBox.x + metricsBox.width).toBeLessThanOrEqual(
        rowBox.x + rowBox.width + 1,
      );
      expect(
        await panel.evaluate(
          (element) => element.scrollWidth - element.clientWidth,
        ),
      ).toBeLessThanOrEqual(1);
      await panel.screenshot({
        path: resolve(evidenceDir, `inspector-${width}.png`),
      });
      const ids = inspector.locator('[data-section="ids"]');
      if (!(await ids.evaluate((node) => (node as HTMLDetailsElement).open)))
        await ids.locator('summary').click();
      await expect(ids.getByText('call_0040')).toBeVisible();
      await panel.screenshot({
        path: resolve(evidenceDir, `inspector-summary-${width}.png`),
      });
    }
    // 960 px is wide enough for details to sit beside the list.
    // 960px あれば、詳細パネルを一覧の横に並べる（side 表示）だけの幅がある。
    await expect(inspector).toHaveAttribute('data-presentation', 'side');
    await inspector.getByRole('button', { name: 'Close details' }).click();
    await expect(inspector).toHaveCount(0);
    await expect(grid).toBeFocused();
    expect(detailRequests).toBe(0);
  });

  // 【補足】狭いパネルで行を選ぶと詳細が一覧を覆う drill-in 表示になり、Escape で閉じると
  // 元のスクロール位置（誤差 34px 以内）と選択行（aria-activedescendant）に戻ることを検証する。
  test('drills into details when docked and returns to the same place @smoke', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
    );
    const panel = page.getByTestId('trajectory-panel');
    await grid.evaluate((element) => {
      element.scrollTop = element.scrollHeight / 2;
    });
    const target = page
      .getByTestId('trajectory-row-tool')
      .filter({ hasText: 'note-20.txt' });
    await target.click();
    await expect(target).toHaveAttribute('data-selected', 'true');
    const selectedId = await target.evaluate(
      (element) => element.closest('[role="row"]')!.id,
    );
    const offset = await grid.evaluate((element) => element.scrollTop);

    const detail = panel.getByTestId('trajectory-detail');
    await expect(detail).toHaveAttribute('data-presentation', 'drill-in');
    await expect(detail.locator('h3')).toBeFocused();
    // The summary bar and the strip stay; the toolbar and list are covered.
    // 集計バーと概要ストリップは表示されたまま。ツールバーと一覧は詳細パネルに覆われる。
    await expect(panel.getByTestId('trajectory-metrics')).toBeInViewport();
    await expect(panel.getByTestId('trajectory-overview')).toBeInViewport();
    const covered = (await detail.boundingBox())!;
    expect(covered.y).toBeLessThanOrEqual(
      (await panel
        .getByRole('searchbox', { name: 'Search loaded records' })
        .boundingBox())!.y,
    );
    // Room for at least 20 lines of 17 px content.
    // 17px の行が少なくとも 20 行分表示できる高さがある（見出し分の 40px を除いて）。
    expect(covered.height - 40).toBeGreaterThanOrEqual(20 * 17);

    await page.keyboard.press('Escape');
    await expect(detail).toHaveCount(0);
    await expect(grid).toBeFocused();
    expect(
      Math.abs((await grid.evaluate((element) => element.scrollTop)) - offset),
    ).toBeLessThanOrEqual(34);
    await expect(grid).toHaveAttribute('aria-activedescendant', selectedId);
  });

  // 【補足】side 表示の詳細パネルの幅を、境界ハンドル（Resize details）のドラッグと
  // キーボードの矢印キーで変えられること、および幅の下限（320px）・上限（パネルの 60%）を検証する。
  test('resizes side details with the pointer and the keyboard @smoke', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 2400, height: 900 });
    await openTrajectory(page, String(testInfo.project.use.baseURL));
    await resizePanel(page, 1200);
    await page.getByTestId('trajectory-row-tool').last().click();
    const detail = page.getByTestId('trajectory-detail');
    await expect(detail).toHaveAttribute('data-presentation', 'side');
    const width = async () => Math.round((await detail.boundingBox())!.width);
    // Starts at 40% of the panel.
    // 初期幅はパネルの 40%（1200px の 40% = 480px）。
    expect(Math.abs((await width()) - 480)).toBeLessThanOrEqual(8);

    const handle = page.getByRole('separator', { name: 'Resize details' });
    const drag = async (dx: number) => {
      const grip = (await handle.boundingBox())!;
      const y = grip.y + grip.height / 2;
      await page.mouse.move(grip.x + grip.width / 2, y);
      await page.mouse.down();
      await page.mouse.move(grip.x + grip.width / 2 + dx, y, { steps: 5 });
      await page.mouse.up();
    };
    await drag(-100);
    await expect.poll(width).toBeGreaterThan(560);

    const dragged = await width();
    await handle.focus();
    await page.keyboard.press('ArrowRight');
    await expect.poll(width).toBeLessThan(dragged);

    // Never narrower than 320 px, never wider than 60% of the panel.
    // 320px より狭くならず、パネルの 60%（720px）より広くならない。
    await drag(600);
    await expect.poll(width).toBeLessThanOrEqual(330);
    expect(await width()).toBeGreaterThanOrEqual(319);
    // In two steps, so the pointer stays inside the trajectory panel.
    // 2 回に分けてドラッグし、ポインターがトラジェクトリパネルの外に出ないようにする。
    await drag(-250);
    await drag(-250);
    await expect.poll(width).toBeLessThanOrEqual(721);
    expect(await width()).toBeGreaterThanOrEqual(700);
  });

  // 【補足】英語・ダーク / 中国語・ライトの 2 通りで、パネル幅 320 / 480 / 960px のレイアウトを検証し、
  // スクリーンショットを保存する。各幅で: 表示モード切り替え（active / clock）ボタンが見える、
  // リクエスト行のラベルが 95px 以上の幅を持ち、計測値が行からはみ出さない、パネルが横にはみ出さない。
  // 320px では指標の説明ダイアログ（about）を開いてもグリッドの位置がずれないことも確認する。
  // 最後に、時刻表示モード（clock）への切り替えやズームで、上部の集計値（trajectory-metrics）が変わらないことを確認する。
  for (const { language, theme } of [
    { language: 'en', theme: 'dark' },
    { language: 'zh-CN', theme: 'light' },
  ]) {
    test(`fits 320, 480 and 960px panel widths in ${language} ${theme}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 2400, height: 900 });
      await page.addInitScript(
        ({ language, theme }) => {
          localStorage.setItem('qwen-code-web-shell-language', language);
          localStorage.setItem('qwen-code-web-shell-theme', theme);
        },
        { language, theme },
      );
      await openTrajectory(page, String(testInfo.project.use.baseURL));
      const panel = page.getByTestId('trajectory-panel');
      const resizeHandle = page
        .locator('[role="separator"][aria-orientation="vertical"]')
        .last();
      const output = resolve(
        process.cwd(),
        '../../.qwen/e2e-tests/trajectory-pr1',
      );
      mkdirSync(output, { recursive: true });
      for (const width of [320, 480, 960]) {
        const current = (await panel.boundingBox())!.width;
        const handle = (await resizeHandle.boundingBox())!;
        const x = handle.x + handle.width / 2;
        const y = handle.y + handle.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + current - width, y, { steps: 5 });
        await page.mouse.up();
        await expect
          .poll(async () => Math.round((await panel.boundingBox())!.width))
          .toBe(width);
        await expect(panel.getByTestId('trajectory-mode-active')).toBeVisible();
        await expect(panel.getByTestId('trajectory-mode-clock')).toBeVisible();
        const request = panel.getByTestId('trajectory-row-request').last();
        await request.scrollIntoViewIfNeeded();
        const rowBox = (await request.boundingBox())!;
        const labelBox = (await request.locator('span').nth(1).boundingBox())!;
        const metricsBox = (await request
          .getByTestId('trajectory-row-metrics')
          .boundingBox())!;
        expect(labelBox.width).toBeGreaterThanOrEqual(95);
        expect(metricsBox.y).toBeGreaterThanOrEqual(rowBox.y - 1);
        expect(metricsBox.y + metricsBox.height).toBeLessThanOrEqual(
          rowBox.y + rowBox.height + 1,
        );
        expect(metricsBox.x + metricsBox.width).toBeLessThanOrEqual(
          rowBox.x + rowBox.width + 1,
        );
        const overflow = await panel.evaluate(
          (element) => element.scrollWidth - element.clientWidth,
        );
        expect(overflow).toBeLessThanOrEqual(1);
        await panel.screenshot({
          path: resolve(output, `${language}-${theme}-${width}.png`),
        });
        if (width === 320) {
          const gridY = (await panel
            .getByTestId('trajectory-rows')
            .boundingBox())!.y;
          await panel.getByTestId('trajectory-about').click();
          await expect(page.getByRole('dialog')).toBeVisible();
          expect(
            (await panel.getByTestId('trajectory-rows').boundingBox())!.y,
          ).toBe(gridY);
          await page.screenshot({
            path: resolve(output, `${language}-${theme}-metric-help.png`),
          });
          await page.keyboard.press('Escape');
        }
      }
      if (language === 'zh-CN') {
        await panel.getByTestId('trajectory-row-tool').last().click();
        const inspector = panel.getByTestId('trajectory-detail');
        await expect(inspector).toBeVisible();
        const evidenceDir = resolve(
          process.cwd(),
          '../../.qwen/e2e-tests/trajectory-pr2',
        );
        mkdirSync(evidenceDir, { recursive: true });
        await panel.screenshot({
          path: resolve(evidenceDir, 'inspector-zh-light-960.png'),
        });
        await inspector
          .getByRole('button', { name: /^(关闭详情|返回记录列表)$/ })
          .click();
      }
      const metricsBefore = await panel
        .getByTestId('trajectory-metrics')
        .innerText();
      await panel.getByTestId('trajectory-mode-clock').focus();
      await page.keyboard.press('Enter');
      await expect(panel.getByTestId('trajectory-mode-clock')).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(await panel.getByTestId('trajectory-metrics').innerText()).toBe(
        metricsBefore,
      );
      await panel.getByTestId('trajectory-zoom-in').click();
      expect(await panel.getByTestId('trajectory-metrics').innerText()).toBe(
        metricsBefore,
      );
    });
  }

  // 【補足】異常系の表示を検証する:
  // 1. 計測フレームから startedAt（開始時刻）を削除すると、概要ストリップに区間を配置できないため、
  //    「Recorded durations have no start time」という説明を表示する。
  // 2. 更新（Refresh）時に /transcript が 500 エラーになっても、前回読み込んだデータを表示し続け、
  //    警告に「Refresh failed; showing the last successful read」を出す。グリッドの位置も変わらない。
  test('explains timed rows with no start and a failed refresh over retained data', async ({
    page,
  }, testInfo) => {
    const events = transcriptEvents(1).map((event) => {
      const update = event.data as Record<string, unknown>;
      const meta = update['_meta'] as Record<string, unknown> | undefined;
      const timing = meta?.['timing'] as Record<string, unknown> | undefined;
      if (timing) delete timing['startedAt'];
      return event;
    });
    await openTrajectory(page, String(testInfo.project.use.baseURL), {
      transcriptPage: { events },
    });
    const panel = page.getByTestId('trajectory-panel');
    await expect(panel.getByTestId('trajectory-overview')).toContainText(
      'Recorded durations have no start time',
    );
    await panel.getByTestId('trajectory-about').click();
    await expect(page.getByRole('dialog')).toContainText('without start');
    await page.keyboard.press('Escape');
    const output = resolve(
      process.cwd(),
      '../../.qwen/e2e-tests/trajectory-pr1',
    );
    mkdirSync(output, { recursive: true });
    await panel.screenshot({ path: resolve(output, 'all-starts-missing.png') });
    const gridY = (await panel.getByTestId('trajectory-rows').boundingBox())!.y;

    await page.route('**/session/*/transcript*', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: '{"error":"refresh unavailable"}',
      });
    });
    await panel.getByRole('button', { name: 'Refresh' }).click();
    await panel.getByTestId('trajectory-warnings').click();
    await expect(page.getByRole('dialog')).toContainText(
      'Refresh failed; showing the last successful read',
    );
    await expect(panel.getByTestId('trajectory-rows')).toBeVisible();
    expect((await panel.getByTestId('trajectory-rows').boundingBox())!.y).toBe(
      gridY,
    );
    await panel.screenshot({
      path: resolve(output, 'refresh-failed-retained.png'),
    });
  });

  // 【補足】各リクエスト・ツール行に「コスト」（所要時間・モデル名など）が表示されることと、
  // パネルを開いた直後は最新ターン（一覧の末尾）が見えていることを検証する。
  test('shows what each request and tool cost @smoke', async ({
    page,
  }, testInfo) => {
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
    );

    await expect(grid).toHaveAttribute(
      'aria-rowcount',
      String(TURNS * ROWS_PER_TURN),
    );
    // The tail is where the panel opens: the newest turn is the one the reader
    // just watched run. Asserted on the real row rather than on a scroll
    // offset, because a stale offset leaves rows mounted below the viewport.
    //
    // 日本語
    // パネルが開いたときに表示されるのは末尾: 最新のターンこそ、読み手がたった今実行を見ていたもの。
    // スクロール量ではなく実際の行で検証する。古いスクロール量のままだと、ビューポートの下に行がマウントされたままになり得るため。
    const lastRow = mountedRows(page).last();
    await expect(lastRow).toHaveAttribute(
      'aria-rowindex',
      String(TURNS * ROWS_PER_TURN),
    );
    await expect(lastRow).toBeInViewport();

    const lastRequest = page
      .locator('[data-testid="trajectory-row-request"]')
      .last();
    await expect(lastRequest).toContainText('qwen3.8-max');
    await expect(lastRequest).toContainText(
      `${((1000 + TURNS) / 1000).toFixed(1)}s`,
    );
    await expect(
      page.locator('[data-testid="trajectory-row-tool"]').last(),
    ).toContainText('read_file');
  });

  // 【補足】全画面の切り替え前後で、仮想化グリッドの行が消えずに表示され続けることを検証する（回帰テスト）。
  test('keeps its rows through the fullscreen toggle @smoke', async ({
    page,
  }, testInfo) => {
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
    );
    const before = await mountedRows(page).count();
    expect(before).toBeGreaterThan(0);

    // Hiding the dock resets its scroll offset without a scroll event. The
    // virtualizer goes on rendering rows for the offset it last saw, so every
    // one of them lands below the viewport and the reader is left with a blank
    // table under a header still reporting the run's totals.
    //
    // 日本語
    // ドック表示を隠すと、scroll イベントが発生しないままスクロール位置がリセットされる。仮想化処理は
    // 最後に見たスクロール位置に合わせて行を描画し続けるので、その行はすべてビューポートの下に配置され、
    // 読み手には実行の合計値を表示したままのヘッダーの下に空っぽの表が残ってしまう。
    await page.getByRole('button', { name: 'Fullscreen' }).click();
    await expect(mountedRows(page).first()).toBeVisible();
    expect(await mountedRows(page).count()).toBeGreaterThan(0);
    const output = resolve(
      process.cwd(),
      '../../.qwen/e2e-tests/trajectory-pr1',
    );
    mkdirSync(output, { recursive: true });
    await page.getByTestId('trajectory-panel').screenshot({
      path: resolve(output, 'fullscreen.png'),
    });

    await page.getByRole('button', { name: 'Exit fullscreen' }).click();
    await expect(mountedRows(page).first()).toBeVisible();
    expect(await mountedRows(page).count()).toBeGreaterThan(0);
    await expect(grid).toBeVisible();
  });

  // 【補足】キーボード操作で行を移動できることを検証する。↓ で 1 行目、2 行目と選択が移り、
  // aria-selected と aria-activedescendant が更新される。End で最終行に移動し、その行が
  // DOM にあるだけでなく実際にグリッドの表示範囲内に収まっていることを確認する。
  test('walks the rows from the keyboard @smoke', async ({
    page,
  }, testInfo) => {
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
    );
    await grid.focus();

    await page.keyboard.press('ArrowDown');
    const first = grid.locator('[role="row"][aria-rowindex="1"]');
    await expect(first.getByRole('gridcell')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(grid).toHaveAttribute(
      'aria-activedescendant',
      (await first.getAttribute('id'))!,
    );
    await page.keyboard.press('ArrowDown');
    const second = grid.locator('[role="row"][aria-rowindex="2"]');
    await expect(second.getByRole('gridcell')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(grid).toHaveAttribute(
      'aria-activedescendant',
      (await second.getAttribute('id'))!,
    );

    // The last row has to be reachable and on screen, not merely mounted:
    // a stale scroll offset leaves rows in the DOM below the viewport.
    // 最終行は単にマウントされているだけでなく、到達可能で画面上に見えていなければならない:
    // 古いスクロール位置のままだと、ビューポートの下に行が DOM 上だけ存在することになる。
    await page.keyboard.press('End');
    const activeRow = grid.locator(
      `[role="row"][aria-rowindex="${TURNS * ROWS_PER_TURN}"]`,
    );
    await expect(activeRow.getByRole('gridcell')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(grid).toHaveAttribute(
      'aria-activedescendant',
      (await activeRow.getAttribute('id'))!,
    );
    await expect(activeRow).toBeVisible();
    const [rowBox, gridBox] = await Promise.all([
      activeRow.boundingBox(),
      grid.boundingBox(),
    ]);
    expect(rowBox).not.toBeNull();
    expect(gridBox).not.toBeNull();
    expect(rowBox!.y).toBeGreaterThanOrEqual(gridBox!.y - 1);
    expect(rowBox!.y + rowBox!.height).toBeLessThanOrEqual(
      gridBox!.y + gridBox!.height + 1,
    );
  });

  // 【補足】ページを再読み込みしても、トラジェクトリタブが復元され、行が表示されることを検証する。
  test('comes back with its rows after a reload @smoke', async ({
    page,
  }, testInfo) => {
    const baseURL = String(testInfo.project.use.baseURL);
    await openTrajectory(page, baseURL);

    await page.reload();
    await expect(
      page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
    ).toBeVisible();

    // The loader is a function and cannot be stored, so a restored tab is
    // inert until the host rewires it — which is what this asserts.
    // データ読み込み関数（loader）は関数なので保存できない。そのため復元されたタブは、ホストが
    // 改めて関数を接続し直すまで動かない。ここではその接続し直しが行われることを検証している。
    await expect(page.getByTestId('trajectory-rows')).toBeVisible();
    await expect(mountedRows(page).first()).toBeVisible();
  });

  // 【補足】デーモンが「まだ古いページがある（hasMore: true）」と答えつつ、次ページの位置を示す
  // カーソルを返さない（進まない）異常応答の場合、同じページを無限に読み込まないよう、
  // エラー表示を出して「さらに古い記録を読み込む」ボタンを出さず、再試行も無効化することを検証する。
  test('blocks historical navigation when the older cursor is missing @smoke', async ({
    page,
  }, testInfo) => {
    await openTrajectory(page, String(testInfo.project.use.baseURL), {
      hasMore: true,
    });

    await expect(page.getByTestId('trajectory-older-failed')).toContainText(
      'the page cursor did not advance',
    );
    // The same cursor cannot advance, so neither loading earlier records nor
    // a retry is offered.
    // 同じカーソルでは先へ進めないので、より古い記録の読み込みも再試行も提供しない。
    await expect(page.getByTestId('trajectory-window-older')).toHaveCount(0);
    await expect(page.getByTestId('trajectory-older-retry')).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  // 【補足】概要ストリップには、計測フレームを持つレコード 1 件につき 1 つの区間が描かれる。
  // 1 ターンにリクエストとツールの 2 件なので計 2×TURNS 個。レーン 0 がリクエスト、レーン 1 がツール。
  test('draws one span per timed record @smoke', async ({ page }, testInfo) => {
    await openTrajectory(page, String(testInfo.project.use.baseURL));

    await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
    await expect(
      page.locator('[data-testid="trajectory-span"][data-lane="0"]'),
    ).toHaveCount(TURNS);
    await expect(
      page.locator('[data-testid="trajectory-span"][data-lane="1"]'),
    ).toHaveCount(TURNS);
  });

  // 【補足】概要ストリップの区間をクリックすると、対応する行が選択され、画面外（未マウント）にあっても
  // スクロールして表示範囲内に現れることを検証する。
  test('clicking a span selects and reveals its row @smoke', async ({
    page,
  }, testInfo) => {
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
    );
    // Opened at the tail, so turn 3 is far above the viewport and unmounted.
    // 末尾の位置で開くので、3 ターン目はビューポートのはるか上にあり、マウントされていない。
    await expect(grid.getByText('note-3.txt')).toHaveCount(0);

    // Spans run in time order, request then tool, one pair per turn.
    // 区間は時刻順に並び、1 ターンにつき「リクエスト → ツール」の 1 組。
    // 【補足】したがって 3 ターン目のツールの区間は 0 始まりで 2×(3-1)+1 = 5 番目。
    await overviewSpans(page)
      .nth(2 * (3 - 1) + 1)
      .click();

    const row = await activeRowOf(page, grid);
    await expect(row).toContainText('note-3.txt');
    const [rowBox, gridBox] = await Promise.all([
      row.boundingBox(),
      grid.boundingBox(),
    ]);
    expect(rowBox).not.toBeNull();
    expect(gridBox).not.toBeNull();
    expect(rowBox!.y).toBeGreaterThanOrEqual(gridBox!.y - 1);
    expect(rowBox!.y + rowBox!.height).toBeLessThanOrEqual(
      gridBox!.y + gridBox!.height + 1,
    );
  });

  // 【補足】キーボードで選択した行に対応する区間が、概要ストリップで強調表示（data-current）されることを検証する。
  test('lights the span of the row the keyboard selected @smoke', async ({
    page,
  }, testInfo) => {
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
    );
    // A click on a row would open its details; only focus is wanted here.
    // 行をクリックすると詳細が開いてしまう。ここで必要なのはフォーカスだけ。
    await grid.focus();

    // The last row is the last turn's tool call, which is the last span.
    // 最終行は最終ターンのツール呼び出しで、それは最後の区間に対応する。
    await page.keyboard.press('End');

    const current = page.locator(
      '[data-testid="trajectory-span"][data-current]',
    );
    await expect(current).toHaveCount(1);
    await expect(current).toHaveAttribute('data-lane', '1');
    await expect(overviewSpans(page).last()).toHaveAttribute(
      'data-current',
      'true',
    );
  });

  // 【補足】更新（Refresh）で概要ストリップを読み直しても、ストリップの高さ（128px 固定）と
  // その下の表の位置が 1px も動かないことを検証する（読み込み中に表がガタつかない）。
  test('holds the table still while the overview reloads @smoke', async ({
    page,
  }, testInfo) => {
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
    );
    const overview = page.getByTestId('trajectory-overview');
    const refresh = page
      .getByTestId('trajectory-panel')
      .getByRole('button', { name: 'Refresh' });
    await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
    const before = await Promise.all([
      overview.boundingBox(),
      grid.boundingBox(),
    ]);

    await refresh.click();
    await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
    await expect(refresh).toBeEnabled();

    const after = await Promise.all([
      overview.boundingBox(),
      grid.boundingBox(),
    ]);
    // The overview is a flex sibling of the scrolled rows: if its height moved
    // at all, so would every row under the reader.
    // 概要ストリップはスクロールされる行一覧と flex レイアウト上の兄弟要素なので、その高さが少しでも
    // 変われば、読み手が見ているすべての行も動いてしまう。
    expect(before[0]!.height).toBe(128);
    expect(after[0]!.height).toBe(128);
    expect(after[1]!.y).toBe(before[1]!.y);
  });

  // 【補足】概要ストリップ上でドラッグして時間範囲を選び、表をその範囲の行だけに絞り込む機能の検証。
  test.describe('time selection', () => {
    /** Centre of a span, where a press lands on it rather than beside it. （区間の中心座標。ここを押せば区間の脇ではなく区間そのものを押せる） */
    async function centreOf(span: Locator) {
      const box = await span.boundingBox();
      expect(box).not.toBeNull();
      return { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 };
    }

    /** A real press, travel and release, as a hand makes it. （人の手で行うのと同じ、押す・動かす・離すの実際の操作） */
    async function dragBetween(
      page: Page,
      from: { x: number; y: number },
      to: { x: number; y: number },
    ) {
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 8 });
      await page.mouse.up();
    }

    /**
     * Drag from the middle of turn 11's request to the middle of turn 15's.
     * Idle time is cut, so the stretch covers all of turns 12–14, turn 11's
     * request and the tool after it, and turn 15's request but not its tool.
     * Each kept turn keeps its header and prompt, and no answer ran in time:
     * 5 headers + 5 prompts + 5 requests + 4 tools.
     *
     * 日本語
     * 11 ターン目のリクエストの中央から、15 ターン目のリクエストの中央までドラッグする。
     * アイドル時間は切り詰められるので、この範囲は 12〜14 ターン目の全体、11 ターン目のリクエストと
     * その後のツール、15 ターン目のリクエスト（ツールは含まない）にまたがる。残った各ターンは見出しと
     * プロンプトを保持し、回答は計測時間を持たない: 見出し 5 + プロンプト 5 + リクエスト 5 + ツール 4 = 19 行。
     */
    const NARROWED_ROWS = 19;
    const requestSpan = (page: Page, turn: number) =>
      overviewSpans(page).nth(2 * (turn - 1));

    // 【補足】上記の 11 → 15 ターン目のドラッグを行い、表を絞り込む共通操作。
    async function narrow(page: Page) {
      await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
      await dragBetween(
        page,
        await centreOf(requestSpan(page, 11)),
        await centreOf(requestSpan(page, 15)),
      );
    }

    // 【補足】ドラッグで表が 19 行に絞られ、状態表示が「表示中の記録 14 / 範囲内の記録 160」
    // （見出し行を除いた数）になり、選択範囲の帯がドラッグした区間と 1.5px 以内で一致し、
    // 範囲外の区間（2×TURNS - 9 個）が淡色表示（data-dimmed）になることを検証する。
    test('narrows the table to the dragged time @smoke', async ({
      page,
    }, testInfo) => {
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
      );
      const from = await centreOf(requestSpan(page, 11));
      const to = await centreOf(requestSpan(page, 15));

      await narrow(page);

      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(NARROWED_ROWS),
      );
      await expect(page.getByTestId('trajectory-range-status')).toHaveText(
        `Visible records ${NARROWED_ROWS - 5} / window records ${TURNS * (ROWS_PER_TURN - 1)} (including context)`,
      );
      // The band spans what the hand travelled, to within a pixel either end.
      // 選択範囲の帯は、手が動かした範囲と両端とも約 1px 以内で一致する。
      const band = await page.getByTestId('trajectory-range').boundingBox();
      expect(band).not.toBeNull();
      expect(Math.abs(band!.x - from.x)).toBeLessThanOrEqual(1.5);
      expect(Math.abs(band!.x + band!.width - to.x)).toBeLessThanOrEqual(1.5);
      await expect(
        overviewSpans(page).and(page.locator('[data-dimmed]')),
      ).toHaveCount(2 * TURNS - 9);
    });

    // 【補足】ドラッグせずにクリックしただけなら範囲選択にはならず、区間に対応する行が選択されるだけで、
    // 表は全行のまま残ることを検証する。
    test('a click without a drag selects the span and leaves the table whole @smoke', async ({
      page,
    }, testInfo) => {
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
      );
      const point = await centreOf(requestSpan(page, 3));
      await page.mouse.click(point.x, point.y);

      await expect(page.getByTestId('trajectory-range')).toHaveCount(0);
      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(TURNS * ROWS_PER_TURN),
      );
      const row = await activeRowOf(page, grid);
      await expect(row).toContainText('qwen3.8-max');
    });

    // 【補足】範囲選択は Escape キーでも、クリアボタンでも解除でき、表が全行に戻ることを検証する。
    test('Escape and the clear button bring every row back @smoke', async ({
      page,
    }, testInfo) => {
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
      );
      const all = String(TURNS * ROWS_PER_TURN);

      await narrow(page);
      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(NARROWED_ROWS),
      );
      await grid.focus();
      await page.keyboard.press('Escape');
      await expect(grid).toHaveAttribute('aria-rowcount', all);
      await expect(page.getByTestId('trajectory-range')).toHaveCount(0);

      await narrow(page);
      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(NARROWED_ROWS),
      );
      await page.getByTestId('trajectory-range-clear').click();
      await expect(grid).toHaveAttribute('aria-rowcount', all);
      await expect(page.getByTestId('trajectory-range-clear')).toHaveCount(0);
    });

    // 【補足】概要ストリップ上の右クリックでも範囲選択が解除されることを検証する。
    test('a right click on the overview clears the selection @smoke', async ({
      page,
    }, testInfo) => {
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
      );
      await narrow(page);
      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(NARROWED_ROWS),
      );

      const point = await centreOf(requestSpan(page, 30));
      await page.mouse.click(point.x, point.y, { button: 'right' });

      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(TURNS * ROWS_PER_TURN),
      );
      await expect(page.getByTestId('trajectory-range')).toHaveCount(0);
    });

    // 【補足】絞り込み・解除の前後で、表の上端位置が変わらないことを検証する。
    test('holds the table where it is while it narrows and widens @smoke', async ({
      page,
    }, testInfo) => {
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
      );
      const before = await grid.boundingBox();

      await narrow(page);
      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(NARROWED_ROWS),
      );
      const narrowed = await grid.boundingBox();
      await page.getByTestId('trajectory-range-clear').click();
      await expect(page.getByTestId('trajectory-range-clear')).toHaveCount(0);
      const after = await grid.boundingBox();

      // The header grows a button and says something else, and neither may
      // move the rows: the header and the overview are fixed-height siblings
      // of the scrolled box.
      // ヘッダーにはボタンが増え、表示文言も変わるが、どちらも行を動かしてはならない:
      // ヘッダーと概要ストリップは、スクロールする領域の高さ固定の兄弟要素だから。
      expect(narrowed!.y).toBe(before!.y);
      expect(after!.y).toBe(before!.y);
    });

    // 【補足】概要ストリップのズーム（ホイール）とパン（右ボタンドラッグで左右移動）の検証。
    test.describe('zoom and pan', () => {
      const plotBox = async (page: Page) => {
        const box = await page.getByTestId('trajectory-plot').boundingBox();
        expect(box).not.toBeNull();
        return box!;
      };

      /** The axis value names the track's right end, so it must end there. （軸の値表示はトラックの右端を示すので、右端で終わっていなければならない） */
      async function expectValueAtTrackEnd(page: Page) {
        const [value, plot] = await Promise.all([
          page.getByTestId('trajectory-overview-busy').boundingBox(),
          page.getByTestId('trajectory-plot').boundingBox(),
        ]);
        expect(
          Math.abs(value!.x + value!.width - (plot!.x + plot!.width)),
        ).toBeLessThanOrEqual(1);
      }

      /** Wait until the drawn layer says it is zoomed, or not. （描画レイヤーがズーム中か否かを示すまで待つ） */
      async function expectZoomed(page: Page, zoomed: boolean) {
        const domain = page.getByTestId('trajectory-domain');
        if (zoomed) await expect(domain).toHaveAttribute('data-zoomed', 'true');
        else await expect(domain).not.toHaveAttribute('data-zoomed');
      }

      // 【補足】マウスポインターの位置を中心にズームインすることを検証する。
      // ズーム後も、ポインターの下にあった区間と時刻座標がポインターの下にとどまり、
      // ストリップの高さと表の位置は変わらない。
      test('zooms in around the pointer @smoke', async ({ page }, testInfo) => {
        const grid = await openTrajectory(
          page,
          String(testInfo.project.use.baseURL),
        );
        await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
        const target = requestSpan(page, 20);
        const before = await target.boundingBox();
        const gridBefore = await grid.boundingBox();
        const point = await centreOf(target);
        // WheelEvent.clientX uses integer CSS pixels in Chromium. Track the
        // domain point at that coordinate, not the span's fractional centre.
        // Chromium の WheelEvent.clientX は整数の CSS ピクセルになる。区間の小数を含む中心ではなく、
        // その整数座標にある時間軸上の点を追跡する。
        point.x = Math.floor(point.x);
        const domain = page.getByTestId('trajectory-domain');
        const domainBefore = (await domain.boundingBox())!;
        const anchor = (point.x - domainBefore.x) / domainBefore.width;

        await page.mouse.move(point.x, point.y);
        // Three turns of 600px: exp(-2.7), about 15× the length per pixel.
        // 600px のホイールを 3 回: 倍率は exp(-2.7)、つまり 1px あたりの長さが約 15 倍になる。
        for (let i = 0; i < 3; i += 1) await page.mouse.wheel(0, -600);
        await expectZoomed(page, true);

        await expect
          .poll(async () => (await target.boundingBox())!.width)
          .toBeGreaterThan(before!.width * 5);
        const after = (await target.boundingBox())!;
        // The span that was under the pointer is still under it.
        // ポインターの下にあった区間は、まだポインターの下にある。
        expect(after.x).toBeLessThanOrEqual(point.x);
        expect(after.x + after.width).toBeGreaterThanOrEqual(point.x);
        const domainAfter = (await domain.boundingBox())!;
        // The same time coordinate stays under the actual pointer.
        // 同じ時刻座標が、実際のポインターの下にとどまっている。
        expect(
          Math.abs(domainAfter.x + anchor * domainAfter.width - point.x),
        ).toBeLessThanOrEqual(2);
        await expectValueAtTrackEnd(page);
        // Zooming happens inside the strip: nothing below it moves.
        // ズームはストリップ内部で完結する: その下にあるものは何も動かない。
        expect(
          (await page.getByTestId('trajectory-overview').boundingBox())!.height,
        ).toBe(128);
        expect((await grid.boundingBox())!.y).toBe(gridBefore!.y);
      });

      // 【補足】ズーム中は右ボタンのドラッグで時間軸を左右に移動（パン）でき、区間がドラッグ量
      // （100px）だけ移動すること、そしてパンは右クリック（＝範囲解除）として扱われないことを検証する。
      test('pans with the right button once zoomed @smoke', async ({
        page,
      }, testInfo) => {
        const grid = await openTrajectory(
          page,
          String(testInfo.project.use.baseURL),
        );
        await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
        const plot = await plotBox(page);
        const centre = {
          x: plot.x + plot.width / 2,
          y: plot.y + plot.height / 2,
        };
        await page.mouse.move(centre.x, centre.y);
        await page.mouse.wheel(0, -600);
        await expectZoomed(page, true);

        const target = requestSpan(page, 20);
        const before = (await target.boundingBox())!;
        await page.mouse.move(centre.x, centre.y);
        await page.mouse.down({ button: 'right' });
        await page.mouse.move(centre.x - 100, centre.y, { steps: 8 });
        await page.mouse.up({ button: 'right' });

        await expect
          .poll(async () => (await target.boundingBox())!.x)
          .toBeLessThan(before.x - 90);
        const after = (await target.boundingBox())!;
        expect(Math.abs(after.x - (before.x - 100))).toBeLessThanOrEqual(3);
        // A pan is not a right click: nothing was filtered or cleared.
        // パンは右クリックではない: 何も絞り込まれず、何も解除されていない。
        await expect(grid).toHaveAttribute(
          'aria-rowcount',
          String(TURNS * ROWS_PER_TURN),
        );
      });

      // 【補足】ズーム中にドラッグで範囲選択しても、ズームなしと同じ行（19 行）が選ばれることを検証する
      // （画面座標から時刻への変換がズーム倍率を正しく考慮している）。
      test('selects the same rows through the zoom @smoke', async ({
        page,
      }, testInfo) => {
        const grid = await openTrajectory(
          page,
          String(testInfo.project.use.baseURL),
        );
        await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
        // Halve the length around turn 13, which keeps turns 11–15 in view.
        // 13 ターン目を中心に表示範囲の長さを半分にする。これで 11〜15 ターン目が表示範囲内に収まる。
        const anchor = await centreOf(requestSpan(page, 13));
        await page.mouse.move(anchor.x, anchor.y);
        await page.mouse.wheel(0, -462);
        await expectZoomed(page, true);
        const plot = await plotBox(page);
        for (const turn of [11, 15]) {
          const box = (await requestSpan(page, turn).boundingBox())!;
          expect(box.x).toBeGreaterThanOrEqual(plot.x);
          expect(box.x + box.width).toBeLessThanOrEqual(plot.x + plot.width);
        }

        await narrow(page);

        await expect(grid).toHaveAttribute(
          'aria-rowcount',
          String(NARROWED_ROWS),
        );
      });

      // 【補足】ズームのリセットボタンで全体表示に戻り、最初と最後の区間が描画領域内に収まり、
      // リセットボタン自体が無効化（aria-disabled）されることを検証する。
      test('the reset button shows the whole run again @smoke', async ({
        page,
      }, testInfo) => {
        await openTrajectory(page, String(testInfo.project.use.baseURL));
        await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
        const plot = await plotBox(page);
        await page.mouse.move(plot.x + plot.width / 2, plot.y + 10);
        await page.mouse.wheel(0, -900);
        await expectZoomed(page, true);
        const first = overviewSpans(page).first();
        const last = overviewSpans(page).last();
        // Zoomed around the middle, both ends of the run are out of view.
        // 中央付近でズームしたので、実行の両端は表示範囲の外にある。
        expect((await first.boundingBox())!.x).toBeLessThan(plot.x);

        await page.getByTestId('trajectory-zoom-reset').click();

        await expectZoomed(page, false);
        const firstBox = (await first.boundingBox())!;
        const lastBox = (await last.boundingBox())!;
        expect(firstBox.x).toBeGreaterThanOrEqual(plot.x - 1);
        expect(lastBox.x + lastBox.width).toBeLessThanOrEqual(
          plot.x + plot.width + 1,
        );
        await expect(page.getByTestId('trajectory-zoom-reset')).toHaveAttribute(
          'aria-disabled',
          'true',
        );
        await expectValueAtTrackEnd(page);
      });
    });

    // 【補足】既定の「アクティブ時間」表示（アイドル時間を切り詰める）ではなく、「実時間（clock）」表示に
    // 切り替えた場合の検証。実時間ではターン間の 1 分間の空白もそのまま時間軸に現れる。
    test.describe('real time', () => {
      /**
       * Real time runs from turn 1's request to turn 40's tool: 39 idle-laden
       * minutes plus the last turn's 1100 ms. Worked out from the fixture
       * apart from the code, so a change to the projection shows up here.
       *
       * 日本語
       * 実時間の範囲は、1 ターン目のリクエストから 40 ターン目のツールまで: アイドル時間を含む 39 分と、
       * 最終ターンの 1100ms。実装のコードとは独立にフィクスチャから算出しているので、
       * 時間軸への投影（projection）の計算が変わればここで検出される。
       */
      const CLOCK_TOTAL_MS = 39 * 60_000 + 1100;

      // 【補足】実時間表示のトグルボタンを押し、押下状態（aria-pressed）になったことを確認してから返す。
      async function switchToClock(page: Page) {
        const toggle = page.getByTestId('trajectory-mode-clock');
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-pressed', 'true');
        return toggle;
      }

      const plotBox = async (page: Page) => {
        const box = await page.getByTestId('trajectory-plot').boundingBox();
        expect(box).not.toBeNull();
        return box!;
      };

      /** Halfway between two turns' request spans: in the idle minute. （2 つのターンのリクエスト区間の中間点。つまりアイドルの 1 分間の中） */
      async function between(page: Page, turn: number) {
        const [a, b] = await Promise.all([
          requestSpan(page, turn).boundingBox(),
          requestSpan(page, turn + 1).boundingBox(),
        ]);
        return { x: (a!.x + b!.x) / 2, y: a!.y + a!.height / 2 };
      }

      // 【補足】実時間表示に切り替えると、最初の区間が描画領域の左端、最後の区間が右端に来て、
      // ターン間の 1 分がトラック上で「全幅 × 60 秒 / 全体時間」の長さになり、
      // 開始時刻が hh:mm:ss 形式で表示されることを検証する。表の行数と位置は変わらない。
      test('spreads the run over real time when switched @smoke', async ({
        page,
      }, testInfo) => {
        const grid = await openTrajectory(
          page,
          String(testInfo.project.use.baseURL),
        );
        await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
        const gridBefore = (await grid.boundingBox())!;

        await switchToClock(page);

        await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
        const plot = await plotBox(page);
        const first = (await requestSpan(page, 1).boundingBox())!;
        const lastTool = (await overviewSpans(page).last().boundingBox())!;
        expect(Math.abs(first.x - plot.x)).toBeLessThanOrEqual(2);
        expect(
          Math.abs(lastTool.x + lastTool.width - (plot.x + plot.width)),
        ).toBeLessThanOrEqual(4);
        // A minute between turns is a minute of track.
        // ターン間の 1 分は、トラック上でも 1 分ぶんの長さになる。
        const [t20, t21] = await Promise.all([
          requestSpan(page, 20).boundingBox(),
          requestSpan(page, 21).boundingBox(),
        ]);
        expect(
          Math.abs(t21!.x - t20!.x - (plot.width * 60_000) / CLOCK_TOTAL_MS),
        ).toBeLessThanOrEqual(2);
        await expect(page.getByTestId('trajectory-overview-from')).toHaveText(
          /^\d{2}:\d{2}:\d{2}$/,
        );
        await expect(grid).toHaveAttribute(
          'aria-rowcount',
          String(TURNS * ROWS_PER_TURN),
        );
        expect((await grid.boundingBox())!.y).toBe(gridBefore.y);
      });

      // 【補足】アイドル時間だけを範囲選択すると表が空になり、「選択した時間にはリクエストもツールも
      // 実行されていない」という説明とクリアボタンが表示され、クリアすると全行に戻ることを検証する。
      test('a selection in idle time empties the table and can be cleared @smoke', async ({
        page,
      }, testInfo) => {
        await openTrajectory(page, String(testInfo.project.use.baseURL));
        await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
        await switchToClock(page);

        // At full width the idle minute is a few pixels; zoom in on turn 20
        // until it is wide enough to drag inside.
        // 全幅表示ではアイドルの 1 分は数ピクセルしかないので、20 ターン目付近をズームインして、
        // その中でドラッグできる幅（20px 以上）にする。
        const anchor = await centreOf(requestSpan(page, 20));
        await page.mouse.move(anchor.x, anchor.y);
        for (let i = 0; i < 3; i += 1) await page.mouse.wheel(0, -600);
        await expect(page.getByTestId('trajectory-domain')).toHaveAttribute(
          'data-zoomed',
          'true',
        );
        const tool20 = (await overviewSpans(page)
          .nth(2 * (20 - 1) + 1)
          .boundingBox())!;
        const request21 = (await requestSpan(page, 21).boundingBox())!;
        const from = { x: tool20.x + tool20.width + 6, y: anchor.y };
        const to = { x: request21.x - 6, y: anchor.y };
        expect(to.x - from.x).toBeGreaterThanOrEqual(20);

        await dragBetween(page, from, to);

        const empty = page.getByTestId('trajectory-range-empty');
        await expect(empty).toContainText(
          'No request or tool ran in the selected time.',
        );
        await expect(page.getByTestId('trajectory-range-status')).toHaveText(
          `Visible records 0 / window records ${TURNS * (ROWS_PER_TURN - 1)} (including context)`,
        );
        await expect(page.getByTestId('trajectory-rows')).toHaveCount(0);

        await empty.getByRole('button').click();

        await expect(empty).toHaveCount(0);
        await expect(page.getByTestId('trajectory-rows')).toHaveAttribute(
          'aria-rowcount',
          String(TURNS * ROWS_PER_TURN),
        );
      });

      // 【補足】実時間表示での範囲選択は、範囲に含まれるターンを丸ごと残すことを検証する。
      test('keeps the turns a real-time selection covers @smoke', async ({
        page,
      }, testInfo) => {
        const grid = await openTrajectory(
          page,
          String(testInfo.project.use.baseURL),
        );
        await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
        await switchToClock(page);

        // From the idle minute before turn 12 to the one after turn 15:
        // turns 12–15 whole, each with its header, prompt, request and tool.
        // 12 ターン目の前のアイドル時間から 15 ターン目の後のアイドル時間まで:
        // 12〜15 ターン目の全体で、それぞれ見出し・プロンプト・リクエスト・ツールを含む（4 ターン × 4 行）。
        await dragBetween(
          page,
          await between(page, 11),
          await between(page, 15),
        );

        await expect(grid).toHaveAttribute('aria-rowcount', String(4 * 4));
      });

      // 【補足】アクティブ時間表示に戻すと、アイドル時間が再び切り詰められ（開始表示が「0」）、
      // 実時間表示で作った範囲選択は破棄されて全行に戻ることを検証する。
      test('switching back cuts idle out again and drops the selection @smoke', async ({
        page,
      }, testInfo) => {
        const grid = await openTrajectory(
          page,
          String(testInfo.project.use.baseURL),
        );
        await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
        const toggle = await switchToClock(page);
        await dragBetween(
          page,
          await between(page, 11),
          await between(page, 15),
        );
        await expect(grid).toHaveAttribute('aria-rowcount', String(4 * 4));

        const active = page.getByTestId('trajectory-mode-active');
        await active.click();

        await expect(toggle).toHaveAttribute('aria-pressed', 'false');
        await expect(active).toHaveAttribute('aria-pressed', 'true');
        await expect(page.getByTestId('trajectory-range')).toHaveCount(0);
        await expect(page.getByTestId('trajectory-overview-from')).toHaveText(
          '0',
        );
        await expect(grid).toHaveAttribute(
          'aria-rowcount',
          String(TURNS * ROWS_PER_TURN),
        );
        const plot = await plotBox(page);
        const lastTool = (await overviewSpans(page).last().boundingBox())!;
        expect(
          Math.abs(lastTool.x + lastTool.width - (plot.x + plot.width)),
        ).toBeLessThanOrEqual(4);
      });
    });
  });

  // 【補足】会話記録のページング（古いページへさかのぼる / 新しいページへ戻る / 最新へ戻る）の検証。
  // デーモンの /transcript API は cursor クエリで古いページを返す。表示は最大 400 行（4 ページ分）の
  // 「窓（window）」として管理される。
  test.describe('walking back through pages', () => {
    /** Turns per served page; each page is a different run of records. （1 ページあたりのターン数。ページごとに別々のレコード列になる） */
    const PAGE_TURNS = 20;

    /**
     * Pages newest first, each older one reached by the cursor the one before
     * it handed out. Turn numbers, record ids and call ids never repeat across
     * pages: two pages of the same records would fold into one another by call
     * id and the row counts below would be measuring that instead.
     *
     * 日本語
     * ページは新しい順に並び、古いページへは直前のページが返したカーソルでたどる。ターン番号・
     * レコード ID・呼び出し ID はページ間で重複させない: 同じレコードのページが 2 つあると呼び出し ID で
     * 互いにまとめられてしまい、以下の行数の検証がそれを測ることになってしまうため。
     * 【補足】count ページ分のチェーンを作る。index 0 が最新ページで、index i のページは
     * カーソル `c{i}` で取得される。overrides で特定のカーソルの応答を HTTP エラー
     * （withPage なら、エラーの後の再試行で本来のページを返す）に差し替えられる。
     */
    function pageChain(
      count: number,
      overrides: Record<string, { status: number; withPage?: boolean }> = {},
    ): NonNullable<WebShellDaemonScenario['transcriptPage']> {
      const pageAt = (index: number) => {
        const firstTurn = (count - 1 - index) * PAGE_TURNS + 1;
        return {
          events: transcriptEvents(PAGE_TURNS, firstTurn),
          ...(index < count - 1
            ? { hasMore: true, nextCursor: `c${index + 1}` }
            : {}),
        };
      };
      const older: NonNullable<
        NonNullable<WebShellDaemonScenario['transcriptPage']>['older']
      > = {};
      for (let index = 1; index < count; index += 1) {
        const cursor = `c${index}`;
        const override = overrides[cursor];
        older[cursor] = override
          ? {
              status: override.status,
              ...(override.withPage ? { then: pageAt(index) } : {}),
            }
          : pageAt(index);
      }
      return { ...pageAt(0), older };
    }

    /** Cursors of the transcript reads the page has made so far. （ページがこれまでに行った会話記録取得のカーソル一覧。最新ページの取得は空文字になる） */
    function trackTranscriptCursors(page: Page): string[] {
      const cursors: string[] = [];
      page.on('request', (request) => {
        const url = new URL(request.url());
        if (/\/session\/[^/]+\/transcript\/?$/.test(url.pathname)) {
          cursors.push(url.searchParams.get('cursor') ?? '');
        }
      });
      return cursors;
    }

    // 【補足】9 ページのチェーンで履歴をさかのぼる総合テスト:
    // 1. 初期表示は最新 4 ページ分（400 行）。最新のツール行（note-180.txt）の詳細を開き、戻る。
    // 2. 検索語を入れた状態で古い窓へ移動すると、詳細は閉じ、検索語は保持され（該当なしの表示になる）、
    //    選択も解除される。フォーカスは「古い窓へ」ボタンに残り、この時点の「Newer」ボタンは無効（aria-disabled）。
    // 3. フィルターを解除すると 400 行が表示され、先頭へスクロールされる。
    // 4. さらに古い窓へ移動すると最古の 100 行になり、「Start of session」が表示される。
    // 5. 「より新しい」で戻ると、カーソル c4〜c7 を読み込む。
    // 6. 最新（follow status）ボタンで最新の窓に戻ると、'' と c1〜c3 を読み込み直す。
    test('browses bounded history while preserving queries and clearing old inspection @smoke', async ({
      page,
    }, testInfo) => {
      const cursors = trackTranscriptCursors(page);
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
        {
          transcriptPage: pageChain(9),
        },
      );
      const panel = page.getByTestId('trajectory-panel');
      const older = panel.getByTestId('trajectory-window-older');
      const newer = panel.getByTestId('trajectory-window-newer');
      const latest = panel.getByTestId('trajectory-follow-status');
      const evidence = resolve(
        process.cwd(),
        '../../.qwen/e2e-tests/pr5-evidence',
      );
      mkdirSync(evidence, { recursive: true });
      await expect(grid).toHaveAttribute('aria-rowcount', '400');
      await panel.screenshot({
        path: resolve(evidence, 'latest-fixture-en.png'),
      });
      await panel.getByTestId('trajectory-row-tool').last().click();
      const inspector = panel.getByTestId('trajectory-detail');
      await expect(
        inspector.locator('[data-section="input"] pre'),
      ).toContainText('note-180.txt');
      // Docked, details cover the toolbar; Back returns to it.
      // ドック表示では詳細がツールバーを覆う。「Back to records」で元に戻る。
      await inspector.getByRole('button', { name: 'Back to records' }).click();
      const search = page.getByRole('searchbox', {
        name: 'Search loaded records',
      });
      await search.fill('note-180.txt');
      await expect(panel.getByTestId('trajectory-row-tool')).toHaveCount(1);
      await older.focus();
      await older.press('Enter');
      await expect(inspector).toHaveCount(0);
      await expect(search).toHaveValue('note-180.txt');
      await expect(panel.getByTestId('trajectory-filter-empty')).toBeVisible();
      await expect(older).toBeFocused();
      await expect(newer).toHaveAttribute('aria-disabled', 'true');
      await expect(panel.locator('[data-selected="true"]')).toHaveCount(0);
      await panel
        .getByTestId('trajectory-filter-empty')
        .getByRole('button', { name: 'Clear filters', exact: true })
        .click();
      await expect(grid).toHaveAttribute('aria-rowcount', '400');
      await expect.poll(() => grid.evaluate((node) => node.scrollTop)).toBe(0);
      await panel.screenshot({
        path: resolve(evidence, 'history-fixture-en.png'),
      });

      await older.click();
      await expect(grid).toHaveAttribute('aria-rowcount', '100');
      await expect(older).toHaveCount(0);
      await expect(panel.getByTestId('trajectory-older-bar')).toHaveText(
        'Start of session',
      );
      await expect(grid).toBeFocused();
      await newer.click();
      await expect(grid).toHaveAttribute('aria-rowcount', '400');
      await expect(newer).toHaveAttribute('aria-disabled', 'true');
      expect(cursors.slice(-4)).toEqual(['c4', 'c5', 'c6', 'c7']);
      await latest.click();
      await expect(grid).toHaveAttribute('aria-rowcount', '400');
      await expect(latest).not.toHaveText('Earlier window');
      await expect(
        panel.getByRole('button', { name: 'Refresh', exact: true }),
      ).toBeVisible();
      await expect
        .poll(() => cursors.slice(-4))
        .toEqual(['', 'c1', 'c2', 'c3']);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const element = document.activeElement;
            // The pill keeps focus while it stays; the records take it when
            // the pill goes away with the history state.
            // ピル型ボタンが残っている間はそれがフォーカスを保ち、履歴状態の終了とともに
            // ピルが消えたときは記録一覧がフォーカスを受け取る。
            return ['trajectory-follow-status', 'trajectory-rows'].includes(
              element?.getAttribute('data-testid') ?? '',
            );
          }),
        )
        .toBe(true);
    });

    // 【補足】古いページの取得（カーソル c5）が 500 エラーで失敗した場合:
    // - 表示中の 400 行と開いている詳細パネルはそのまま残り、入力のコピーも機能する。
    // - 警告ダイアログに「Transcript page is unavailable」が出る。
    // - 「Try again」で再試行すると、失敗したページ（c5）から先だけ（c5〜c7）を読み込み直す。
    test('retains the old details on navigation failure and retries only its failed page @smoke', async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 2400, height: 900 });
      await page
        .context()
        .grantPermissions(['clipboard-read', 'clipboard-write']);
      const cursors = trackTranscriptCursors(page);
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
        {
          transcriptPage: pageChain(9, { c5: { status: 500, withPage: true } }),
        },
      );
      const panel = page.getByTestId('trajectory-panel');
      await resizePanel(page, 1000);
      await panel.getByTestId('trajectory-row-tool').last().click();
      const inspector = panel.getByTestId('trajectory-detail');
      await expect(inspector).toHaveAttribute('data-presentation', 'side');
      const input = inspector.locator('[data-section="input"]');
      const before = await input.locator('pre').textContent();
      await panel.getByTestId('trajectory-window-older').click();
      const warnings = panel.getByTestId('trajectory-warnings');
      await warnings.click();
      const error = page.getByRole('dialog');
      await expect(error).toContainText('Transcript page is unavailable');
      await page.keyboard.press('Escape');
      await expect(grid).toHaveAttribute('aria-rowcount', '400');
      await expect(input.locator('pre')).toHaveText(before!);
      await input.getByRole('button', { name: 'Copy Input' }).click();
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe(before);
      const evidence = resolve(
        process.cwd(),
        '../../.qwen/e2e-tests/pr5-evidence',
      );
      mkdirSync(evidence, { recursive: true });
      await panel.screenshot({
        path: resolve(evidence, 'failure-keeps-inspector-fixture-en.png'),
      });
      const calls = cursors.length;
      await warnings.click();
      await error
        .getByRole('button', { name: 'Try again', exact: true })
        .click();
      await expect(
        page.getByText('Transcript page is unavailable'),
      ).toHaveCount(0);
      await expect(inspector).toHaveCount(0);
      await expect(grid).toHaveAttribute('aria-rowcount', '400');
      expect(cursors.slice(calls)).toEqual(['c5', 'c6', 'c7']);
    });

    // 【補足】競合状態（race condition）の検証: 古いページ（c4）の応答が遅れている間に Refresh で
    // 最新へ戻ると、後から届いた c4 の応答は無視され（古い要求として破棄され）、最新の窓のままになる。
    // 手順:
    // 1. c4 へのリクエストだけを gate（未解決の Promise）で止めるルートを登録する。
    // 2. 古い窓へ移動 → c4 のリクエストが出たら、移動ボタンが無効化されている（読み込み中）ことを確認。
    // 3. Refresh で最新を再取得し、ボタンが再び有効になることを確認。
    // 4. release() で c4 の応答を返し、それでも「より新しい」ボタンが無く（最新の窓のまま）、
    //    c5 の追加取得も起きず、先頭行が最新窓の先頭（Prompt number 101）であることを確認する。
    test('returning to latest supersedes a delayed historical page @smoke', async ({
      page,
    }, testInfo) => {
      const cursors = trackTranscriptCursors(page);
      const configured = pageChain(9);
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
        {
          transcriptPage: configured,
        },
      );
      // 【補足】`let release!:` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
      // Promise のコンストラクター内で resolve 関数を外に取り出し、任意のタイミングで解決できるようにする。
      let release!: () => void;
      const gate = new Promise<void>((resolveGate) => {
        release = resolveGate;
      });
      await page.route('**/session/*/transcript?*', async (route) => {
        if (
          new URL(route.request().url()).searchParams.get('cursor') !== 'c4'
        ) {
          await route.fallback();
          return;
        }
        await gate;
        await route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            v: 1,
            sessionId: 'history-fixture',
            ...configured.older!['c4'],
          }),
        });
      });
      const requested = page.waitForRequest(
        (request) => new URL(request.url()).searchParams.get('cursor') === 'c4',
      );
      const panel = page.getByTestId('trajectory-panel');
      await panel.getByTestId('trajectory-window-older').click();
      await requested;
      await expect(grid).toHaveAttribute('aria-rowcount', '400');
      await expect(
        panel.getByTestId('trajectory-window-older'),
      ).toHaveAttribute('aria-disabled', 'true');
      const latestReads = cursors.filter((cursor) => cursor === '').length;
      await panel.getByRole('button', { name: 'Refresh', exact: true }).click();
      await expect
        .poll(() => cursors.filter((cursor) => cursor === '').length)
        .toBe(latestReads + 1);
      await expect(
        panel.getByTestId('trajectory-window-older'),
      ).not.toHaveAttribute('aria-disabled', 'true');
      const replied = page.waitForResponse(
        (response) =>
          new URL(response.url()).searchParams.get('cursor') === 'c4',
      );
      release();
      await replied;
      await expect(grid).toHaveAttribute('aria-rowcount', '400');
      // Superseded by the refresh: still the latest window, with nothing newer.
      // 更新によって置き換えられた: まだ最新の窓のままで、これより新しいものは無い。
      await expect(panel.getByTestId('trajectory-window-newer')).toHaveCount(0);
      expect(cursors).not.toContain('c5');
      await grid.focus();
      await page.keyboard.press('Home');
      await page.keyboard.press('ArrowDown');
      await expect(await activeRowOf(page, grid)).toContainText(
        'Prompt number 101',
      );
    });

    // 【補足】英語・ダーク / 中国語・ライトで、低い画面（高さ 600px）かつ狭いパネル幅（320 / 480px）でも
    // 履歴ナビゲーションのボタン群が表示範囲に収まり操作できることを検証する。
    for (const { language, theme } of [
      { language: 'en-US', theme: 'dark' },
      { language: 'zh-CN', theme: 'light' },
    ]) {
      test(`history controls fit narrow short panels in ${language} ${theme}`, async ({
        page,
      }, testInfo) => {
        await page.setViewportSize({ width: 1800, height: 600 });
        await page.addInitScript(
          ({ language, theme }) => {
            localStorage.setItem('qwen-code-web-shell-language', language);
            localStorage.setItem('qwen-code-web-shell-theme', theme);
          },
          { language, theme },
        );
        const grid = await openTrajectory(
          page,
          String(testInfo.project.use.baseURL),
          {
            transcriptPage: pageChain(9),
          },
        );
        const panel = page.getByTestId('trajectory-panel');
        await panel.getByTestId('trajectory-window-older').click();
        await expect(grid).toHaveAttribute('aria-rowcount', '400');
        const evidence = resolve(
          process.cwd(),
          '../../.qwen/e2e-tests/pr5-evidence',
        );
        mkdirSync(evidence, { recursive: true });
        for (const width of [320, 480]) {
          await panel.evaluate((node) => {
            node.scrollTop = 0;
          });
          const current = (await panel.boundingBox())!.width;
          const handle = (await page
            .locator('[role="separator"][aria-orientation="vertical"]')
            .last()
            .boundingBox())!;
          const x = handle.x + handle.width / 2;
          const y = handle.y + handle.height / 2;
          await page.mouse.move(x, y);
          await page.mouse.down();
          await page.mouse.move(x + current - width, y, { steps: 5 });
          await page.mouse.up();
          await expect
            .poll(async () => Math.round((await panel.boundingBox())!.width))
            .toBe(width);
          // Load earlier opens the records, Newer closes them, and the pill
          // returns to the latest window from anywhere.
          // 「Load earlier」は記録一覧の先頭に、「Newer」は末尾に置かれ、ピル型ボタンはどこからでも最新の窓に戻れる。
          // 【補足】そのため Newer の確認時だけ一覧を最下部へスクロールし、各ボタンが表示範囲内かつ
          // パネル幅に収まっていることを確認する。
          for (const testId of [
            'trajectory-window-older',
            'trajectory-follow-status',
            'trajectory-window-newer',
          ]) {
            await grid.evaluate((node, bottom) => {
              node.scrollTop = bottom ? node.scrollHeight : 0;
            }, testId === 'trajectory-window-newer');
            const button = panel.getByTestId(testId);
            await expect(button).toBeInViewport();
            const box = (await button.boundingBox())!;
            const panelBox = (await panel.boundingBox())!;
            expect(box.x).toBeGreaterThanOrEqual(panelBox.x);
            expect(box.x + box.width).toBeLessThanOrEqual(
              panelBox.x + panelBox.width + 1,
            );
          }
          await expect
            .poll(() =>
              panel.evaluate((node) => node.scrollWidth - node.clientWidth),
            )
            .toBeLessThanOrEqual(1);
          await panel.screenshot({
            path: resolve(
              evidence,
              `history-fixture-${language}-${theme}-${width}x600.png`,
            ),
          });
          await grid.scrollIntoViewIfNeeded();
          await grid.focus();
          await page.keyboard.press('Home');
          await page.keyboard.press('ArrowDown');
          await expect(await activeRowOf(page, grid)).toBeInViewport();
          await panel.screenshot({
            path: resolve(
              evidence,
              `history-records-fixture-${language}-${theme}-${width}x600.png`,
            ),
          });
        }
      });
    }

    // 【補足】初期表示で古いページを順にさかのぼって読み込んだ場合（3 ページ）、すべてのページの行が
    // 1 つの表にまとめられ（3×20 ターン = 300 行）、説明ダイアログに「60 turns」と出て、
    // 打ち切り表示（truncated）は出ず、表の先頭が最古ページの最初のターンになることを検証する。
    test('folds every page it walked back through @smoke', async ({
      page,
    }, testInfo) => {
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
        { transcriptPage: pageChain(3) },
      );

      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(3 * PAGE_TURNS * ROWS_PER_TURN),
      );
      await page.getByTestId('trajectory-about').click();
      await expect(page.getByRole('dialog')).toContainText(
        `${3 * PAGE_TURNS} turns`,
      );
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('trajectory-truncated')).toHaveCount(0);
      // The oldest page's first turn is in the table, not only the newest's.
      // 最新ページの最初のターンだけでなく、最古ページの最初のターンも表に含まれている。
      await grid.focus();
      await page.keyboard.press('Home');
      await page.keyboard.press('ArrowDown');
      await expect(await activeRowOf(page, grid)).toContainText(
        'Prompt number 1',
      );
    });

    // 【補足】6 ページある場合でも、読み込みはページ数の上限（4 ページ = 400 行）で止まり、
    // 「打ち切った」ことを表示する。上限を超えるカーソル（c4）は要求しない。
    test('stops at the page cap and says so @smoke', async ({
      page,
    }, testInfo) => {
      const cursors = trackTranscriptCursors(page);
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
        { transcriptPage: pageChain(6) },
      );

      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(4 * PAGE_TURNS * ROWS_PER_TURN),
      );
      await expect(page.getByTestId('trajectory-truncated')).toBeVisible();
      // Three older pages were read and the fourth cursor never asked for.
      // 古いページを 3 つ読み込み、4 つ目のカーソルは一度も要求していない。
      expect(cursors).toContain('c3');
      expect(cursors).not.toContain('c4');
    });

    // 【補足】古いページ（c1）の取得が失敗しても、読み込めた新しいページの行は表示し続け、
    // 「古い記録の読み込み失敗」の表示を出す。再試行で古いページが加わり、表示が消えることを検証する。
    test('keeps the newer pages when an earlier one fails, and fills in on retry @smoke', async ({
      page,
    }, testInfo) => {
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
        {
          transcriptPage: pageChain(2, { c1: { status: 500, withPage: true } }),
        },
      );

      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(PAGE_TURNS * ROWS_PER_TURN),
      );
      const failed = page.getByTestId('trajectory-older-failed');
      await expect(failed).toBeVisible();
      // The newest page read fine: nothing is raised as an alert.
      // 最新ページは正常に読めたので、alert（重大なエラー表示）は出さない。
      await expect(
        page.getByTestId('trajectory-panel').getByRole('alert'),
      ).toHaveCount(0);

      await page.getByTestId('trajectory-older-retry').click();

      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(2 * PAGE_TURNS * ROWS_PER_TURN),
      );
      await expect(failed).toHaveCount(0);
    });

    // 【補足】古いページを読み込みながら行数が段階的に増えて表がちらつくのではなく、全ページを
    // 読み終えてから一度に（300 行で）表示し、最新ターン（末尾）が見えている状態で開くことを検証する。
    // MutationObserver（DOM の変化を監視するブラウザ API）を addInitScript で最初から仕込み、
    // グリッドの aria-rowcount が取った値をすべて記録して、[300] の 1 種類だけであることを確認する。
    test('opens whole, at the newest turn, after walking back @smoke', async ({
      page,
    }, testInfo) => {
      // Record every row count the grid ever shows, from before it exists.
      // グリッドが存在する前から、グリッドが表示したすべての行数を記録する。
      await page.addInitScript(() => {
        const seen: string[] = [];
        (
          window as unknown as { __trajectoryRowCounts: string[] }
        ).__trajectoryRowCounts = seen;
        new MutationObserver(() => {
          const grid = document.querySelector(
            '[data-testid="trajectory-rows"]',
          );
          const count = grid?.getAttribute('aria-rowcount');
          if (count && seen[seen.length - 1] !== count) seen.push(count);
        }).observe(document, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['aria-rowcount'],
        });
      });
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
        { transcriptPage: pageChain(3) },
      );
      const total = String(3 * PAGE_TURNS * ROWS_PER_TURN);
      await expect(grid).toHaveAttribute('aria-rowcount', total);

      // No smaller table ever showed first: the walk lands once, whole.
      // 小さい表が先に表示されたことは一度もない: さかのぼりの結果は一度に、まとめて反映される。
      const counts = await page.evaluate(
        () =>
          (window as unknown as { __trajectoryRowCounts: string[] })
            .__trajectoryRowCounts,
      );
      expect(counts).toEqual([total]);
      const lastRow = mountedRows(page).last();
      await expect(lastRow).toHaveAttribute('aria-rowindex', total);
      await expect(lastRow).toBeInViewport();
    });

    // 【補足】更新によって上部バーの文言が「読み込み失敗」から「Start of session」に変わっても、
    // バーの高さ（34px 固定）と表の位置が変わらないことを検証する。
    test('holds the grid still when a refresh changes what the bar says @smoke', async ({
      page,
    }, testInfo) => {
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
        {
          transcriptPage: pageChain(2, { c1: { status: 500, withPage: true } }),
        },
      );
      const bar = page.getByTestId('trajectory-older-bar');
      await expect(page.getByTestId('trajectory-older-failed')).toBeVisible();
      const before = await Promise.all([bar.boundingBox(), grid.boundingBox()]);

      await page
        .getByTestId('trajectory-panel')
        .getByRole('button', { name: 'Refresh' })
        .click();
      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(2 * PAGE_TURNS * ROWS_PER_TURN),
      );
      await expect(bar).toHaveText('Start of session');

      const after = await Promise.all([bar.boundingBox(), grid.boundingBox()]);
      expect(before[0]!.height).toBe(34);
      expect(after[0]!.height).toBe(34);
      expect(after[1]!.y).toBe(before[1]!.y);
    });
  });
});

// 【補足】折りたたみ可能なウォーターフォール（ターン・リクエスト単位で子行を折りたたむ表示と、
// 各行の時間を横棒で示すウォーターフォール列）の検証。
test.describe('collapsible waterfall', () => {
  // 【補足】詳細を開いたツール行の親（リクエスト）を折りたたんでも、詳細パネルは閉じずに
  // 「このレコードを含むグループは折りたたまれている」と表示し、入力のコピーも機能し、
  // 上部の集計値も変わらないこと。「Expand and locate」で展開して元の行を選択表示できることを検証する。
  // 2 ターン分（10 行）で、リクエストを折りたたむと子行 2 つが隠れて 8 行になる。
  test('preserves inspector and clipboard while folding and reveals the original record @smoke', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 2400, height: 900 });
    await page
      .context()
      .grantPermissions(['clipboard-read', 'clipboard-write']);
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
      { transcriptPage: { events: transcriptEvents(2) } },
    );
    await resizePanel(page, 960);
    const totals = await page.getByTestId('trajectory-metrics').textContent();
    const tool = page.getByTestId('trajectory-row-tool').last();
    const key = await tool.getAttribute('data-row-key');
    await tool.click();
    const inspector = page.getByTestId('trajectory-detail');
    await expect(inspector).toHaveAttribute('data-presentation', 'side');
    const input = inspector.locator('[data-section="input"]');
    const content = await input.locator('pre').textContent();
    await page
      .getByTestId('trajectory-row-request')
      .last()
      .getByRole('button', { name: /^Collapse/ })
      .click();
    await expect(grid).toHaveAttribute('aria-rowcount', '8');
    await expect(page.getByTestId('trajectory-range-status')).toHaveText(
      /^Visible records \d+ \/ window records 8/,
    );
    await expect(inspector).toContainText(
      'The group containing this record is collapsed.',
    );
    await expect(input.locator('pre')).toHaveText(content!);
    await input.getByRole('button', { name: 'Copy Input' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      content,
    );
    await expect(page.getByTestId('trajectory-metrics')).toHaveText(totals!);
    await inspector.getByRole('button', { name: 'Expand and locate' }).click();
    await expect(grid).toHaveAttribute('aria-rowcount', '10');
    await expect(
      page.locator(`[data-row-key="${key}"][data-selected="true"]`),
    ).toBeInViewport();
    await expect(inspector).not.toContainText('is collapsed');
  });

  // 【補足】概要ストリップ（plot）と各行のウォーターフォール列（cell）が同じ表示範囲
  // （data-from / data-to = 時間軸の始点・終点）を共有することを検証する。
  // 連続ホイールでのズーム、パネル幅の変更（320 / 480px ではウォーターフォール列は非表示）、
  // 実時間表示への切り替え、ズームイン、全体表示へのリセットの各操作後も両者の範囲が一致する。
  test('shares viewport through rapid wheel, resize, mode changes and reset @smoke', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 2400, height: 900 });
    await openTrajectory(page, String(testInfo.project.use.baseURL));
    await resizePanel(page, 960);
    const plot = page.getByTestId('trajectory-plot');
    const cell = page.getByTestId('trajectory-waterfall-cell').last();
    const before = Number(await plot.getAttribute('data-to'));
    const box = (await plot.boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.8, box.y + box.height / 2);
    for (let i = 0; i < 3; i++) await page.mouse.wheel(0, -240);
    await expect
      .poll(
        async () =>
          Number(await plot.getAttribute('data-to')) -
          Number(await plot.getAttribute('data-from')),
      )
      .toBeLessThan(before * 0.5);
    await expect
      .poll(async () => await cell.getAttribute('data-from'))
      .toBe(await plot.getAttribute('data-from'));
    await expect(cell).toHaveAttribute(
      'data-to',
      (await plot.getAttribute('data-to'))!,
    );
    const from = await plot.getAttribute('data-from');
    const to = await plot.getAttribute('data-to');
    await resizePanel(page, 320);
    await expect(cell).not.toBeVisible();
    await resizePanel(page, 480);
    await expect(cell).not.toBeVisible();
    await resizePanel(page, 960);
    await expect(cell).toBeVisible();
    await expect(cell).toHaveAttribute('data-from', from!);
    await expect(cell).toHaveAttribute('data-to', to!);
    await page.getByTestId('trajectory-mode-clock').click();
    await expect(plot).toHaveAttribute('data-from', '0');
    await expect
      .poll(async () => await cell.getAttribute('data-to'))
      .toBe(await plot.getAttribute('data-to'));
    await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
    await expect(plot).not.toHaveAttribute('data-from', '0');
    await page
      .getByRole('button', { name: 'Show the whole run', exact: true })
      .click();
    await expect(plot).toHaveAttribute('data-from', '0');
    await expect
      .poll(async () => await cell.getAttribute('data-to'))
      .toBe(await plot.getAttribute('data-to'));
  });

  // 【補足】ターンとリクエストの両方を折りたたんで隠れたツール行を、概要ストリップの区間クリックで
  // 選択すると、必要な親（ターン・リクエスト）がすべて展開され、行が選択表示されることを検証する。
  // force: true は Playwright の操作可能性チェック（他要素に覆われていないか等）を省略するオプション。
  test('expands both a folded turn and request when overview selects a hidden row @smoke', async ({
    page,
  }, testInfo) => {
    await openTrajectory(page, String(testInfo.project.use.baseURL), {
      transcriptPage: { events: transcriptEvents(2) },
    });
    const grid = page.getByTestId('trajectory-rows');
    const tool = page.getByTestId('trajectory-row-tool').last();
    const key = await tool.getAttribute('data-row-key');
    await page
      .getByTestId('trajectory-row-request')
      .last()
      .getByRole('button', { name: /^Collapse/ })
      .click();
    await page
      .getByTestId('trajectory-turn')
      .last()
      .getByRole('button', { name: /^Collapse/ })
      .click();
    await expect(grid).toHaveAttribute('aria-rowcount', '6');
    const overview = page.locator(
      `[data-testid="trajectory-span"][data-row-key="${key}"]`,
    );
    await overview.click({ force: true });
    await expect(grid).toHaveAttribute('aria-rowcount', '10');
    await expect(
      page.locator(`[data-row-key="${key}"][data-selected="true"]`),
    ).toBeInViewport();
  });
});

// 【補足】トラジェクトリの検索ボックスとフィルター（記録の種類・実行状態）の検証。
// 検索・フィルターはユーザーの折りたたみ状態を一時的に上書きするだけで、解除すると元に戻ることが要点。
test.describe('trajectory search and filters', () => {
  // 【補足】検索語が無いときは件数表示が空で「Next」（次の一致へ）ボタンも無く、Enter を押しても
  // 何も起きない（折りたたみは保たれる）。検索して一致を表示した後に検索をクリアすると、
  // ユーザーが折りたたんでいた状態に戻ることを検証する。
  test('keeps unfiltered navigation disabled and preserves the original fold @smoke', async ({
    page,
  }, testInfo) => {
    await openTrajectory(page, String(testInfo.project.use.baseURL), {
      transcriptPage: { events: transcriptEvents(2) },
    });
    const filters = page.locator('[data-trajectory-filters]');
    await expect(filters.getByRole('status').first()).toBeEmpty();
    await expect(
      filters.getByRole('button', { name: 'Next', exact: true }),
    ).toHaveCount(0);
    const request = page.getByTestId('trajectory-row-request').first();
    await request.getByRole('button', { name: /^Collapse/ }).click();
    const search = page.getByRole('searchbox', {
      name: 'Search loaded records',
    });
    await search.press('Enter');
    await expect(
      request.getByRole('button', { name: /^Expand/ }),
    ).toBeVisible();
    await search.fill('note-1.txt');
    await expect(page.getByTestId('trajectory-row-tool')).toHaveCount(1);
    await filters
      .getByRole('button', { name: 'Clear search', exact: true })
      .click();
    await expect(
      request.getByRole('button', { name: /^Expand/ }),
    ).toBeVisible();
    await expect(filters.getByRole('status').first()).toBeEmpty();
  });

  // 【補足】検索に一致した行は、折りたたまれていても一時的に展開して表示する（親のリクエスト行は
  // 文脈として data-context="true" で表示）。検索中に再び折りたたむこともでき、Enter で次の一致へ
  // 移動するときはフォーカスを検索ボックスに残したまま行を選択表示し、詳細は開かない。
  // 検索をクリアすると元の折りたたみに戻り、一致が無い語では「Next」が無効になる。
  test('temporarily expands matches, navigates with input focus and restores folding @smoke', async ({
    page,
  }, testInfo) => {
    await openTrajectory(page, String(testInfo.project.use.baseURL), {
      transcriptPage: { events: transcriptEvents(2) },
    });
    const request = page.getByTestId('trajectory-row-request').last();
    await request.getByRole('button', { name: /^Collapse/ }).click();
    const search = page.getByRole('searchbox', {
      name: 'Search loaded records',
    });
    await search.fill('note-2.txt');
    await expect(page.getByTestId('trajectory-row-tool')).toHaveCount(1);
    await expect(page.getByTestId('trajectory-row-request')).toHaveAttribute(
      'data-context',
      'true',
    );
    await page
      .getByTestId('trajectory-row-request')
      .getByRole('button', { name: /^Collapse/ })
      .click();
    await expect(page.getByTestId('trajectory-row-tool')).toHaveCount(0);
    await search.press('Enter');
    await expect(search).toBeFocused();
    await expect(
      page.locator('[data-testid="trajectory-row-tool"][data-selected="true"]'),
    ).toBeInViewport();
    await expect(page.getByTestId('trajectory-detail')).toHaveCount(0);
    await page
      .getByRole('button', { name: 'Clear search', exact: true })
      .click();
    await expect(
      page
        .getByTestId('trajectory-row-request')
        .last()
        .getByRole('button', { name: /^Expand/ }),
    ).toBeVisible();
    await search.fill('impossible phrase');
    await expect(page.getByTestId('trajectory-filter-empty')).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Next', exact: true }),
    ).toBeDisabled();
  });

  // 【補足】詳細を開いた行が検索・フィルターで非表示になっても、詳細パネルは「現在のフィルターに
  // 一致しない」と表示しつつ内容とコピー機能を保つ。その後、概要ストリップでその行の区間をクリックすると、
  // 行を表示するために検索とフィルターが解除され（全種類・全状態に戻る）、行が選択表示されることを検証する。
  test('preserves hidden detail and clipboard, then overview clears diagnostic filters @smoke', async ({
    page,
  }, testInfo) => {
    await page
      .context()
      .grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.setViewportSize({ width: 2400, height: 900 });
    await openTrajectory(page, String(testInfo.project.use.baseURL), {
      transcriptPage: { events: transcriptEvents(2) },
    });
    await resizePanel(page, 1000);
    const tool = page.getByTestId('trajectory-row-tool').last();
    const key = await tool.getAttribute('data-row-key');
    await tool.click();
    const inspector = page.getByTestId('trajectory-detail');
    await expect(inspector).toHaveAttribute('data-presentation', 'side');
    const input = inspector.locator('[data-section="input"]');
    const content = await input.locator('pre').textContent();
    const search = page.getByRole('searchbox', {
      name: 'Search loaded records',
    });
    await search.fill('qwen3.8-max');
    await chooseFilter(page, 'Record type', 'Requests');
    await chooseFilter(page, 'Execution status', 'Success');
    await expect(inspector).toContainText(
      'This record does not match the current filters.',
    );
    await expect(input.locator('pre')).toHaveText(content!);
    await input.getByRole('button', { name: 'Copy Input' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      content,
    );
    await page
      .locator(`[data-testid="trajectory-span"][data-row-key="${key}"]`)
      .click({ force: true });
    await expect(search).toHaveValue('');
    await expectFilter(page, 'Record type', 'All types');
    await expectFilter(page, 'Execution status', 'All statuses');
    await expect(
      page.locator(
        `[data-testid="trajectory-row-tool"][data-row-key="${key}"][data-selected="true"]`,
      ),
    ).toBeInViewport();
    await expect(inspector).not.toContainText('does not match');
  });
});

// 【補足】フィルターは「記録の種類」と「実行状態」の積集合（AND）で絞り込むことを検証する。
// 種類 = ツール、状態 = 成功 なら一致は 2 件（ツール行 2 件）。親のリクエスト行は文脈（data-context）として
// 表示されるが一致件数には数えない（「2 matches」）。状態 = 失敗 にすると該当なしになり「Next」は無効、
// 「Clear filters」で全種類に戻る。
test('intersects type and recorded status without treating context as a hit @smoke', async ({
  page,
}, testInfo) => {
  await openTrajectory(page, String(testInfo.project.use.baseURL), {
    transcriptPage: { events: transcriptEvents(2) },
  });
  await chooseFilter(page, 'Record type', 'Tools');
  await chooseFilter(page, 'Execution status', 'Success');
  await expect(page.getByTestId('trajectory-row-tool')).toHaveCount(2);
  await expect(page.getByTestId('trajectory-row-request')).toHaveCount(2);
  await expect(
    page.getByTestId('trajectory-row-request').first(),
  ).toHaveAttribute('data-context', 'true');
  await expect(page.locator('[data-trajectory-filters]')).toContainText(
    '2 matches',
  );
  await chooseFilter(page, 'Execution status', 'Failed');
  await expect(page.getByTestId('trajectory-filter-empty')).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Next', exact: true }),
  ).toBeDisabled();
  // The open Filter popover covers the list.
  // 開いているフィルターのポップオーバーが一覧を覆っているので、先に Escape で閉じる。
  await page.keyboard.press('Escape');
  await page
    .getByTestId('trajectory-filter-empty')
    .getByRole('button', { name: 'Clear filters', exact: true })
    .click();
  await expect(page.getByTestId('trajectory-row-tool')).toHaveCount(2);
  await expectFilter(page, 'Record type', 'All types');
});
