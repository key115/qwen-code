// 【補足】このファイルの役割: バックグラウンドで動くサブエージェント（agent ツールを run_in_background: true で
// 起動したもの）の結果表示に関する E2E テスト。
// 流れ: ユーザーのターンで 2 つのサブエージェントをバックグラウンド起動 → ターン終了 → 後から各エージェントが
// 完了すると、デーモンが「バックグラウンド通知ターン（background turn）」を自動で開始し、
// 結果を受けたアシスタントの応答を流す。Web Shell はこれを新しいユーザーターンとして増やさず、
// 元のユーザーターンの中に「ステップ」としてまとめ、最終回答だけを前面に出す。
// 2 つ目のテストはサイドバーのセッション行に出る「バックグラウンドタスク実行中」インジケーターの表示を検証する。
import { expect, test } from '@playwright/test';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

test('keeps two returned agent results in one user turn with the final answer visible', async ({
  page,
}, testInfo) => {
  // 【補足】検証の流れ:
  // 1. 準備: 詳細表示用に transcript / subagents / 子セッション load の各 API をモックする
  // 2. ユーザーターン（2 つのバックグラウンドエージェント起動）を SSE で流して完了させる
  // 3. agent-b → agent-a の順に完了通知ターンを流す（b の応答は途中経過、a の応答が最終回答）
  // 4. ユーザー行は 1 つのまま。ステップを展開すると完了マーカーが返ってきた順に 2 つ並ぶ
  // 5. 折りたたみ時は最終回答のみ表示、途中経過は隠れる
  // 6. マーカーの「View details」で右パネルに子セッションの中身が開き、「Source」で元の位置へ戻る
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const transcriptRequests: string[] = [];
  const childSessionId = 'rendering-agent-session';
  const detailEvidence =
    'Rendering detail: MessageList keeps both completion cards.';
  // 【補足】transcript API: 親セッションの履歴（agent-b の起動ツール呼び出し）を返し、呼び出し回数を記録する。
  await page.route('**/session/**/transcript?*', async (route) => {
    transcriptRequests.push(route.request().url());
    await route.fulfill({
      json: {
        v: 1,
        sessionId: scenario.sessionId,
        hasMore: false,
        events: [
          toolCallEvent(
            'call-agent-b',
            'agent',
            {
              description: 'Rendering investigation',
              prompt: 'Inspect MessageList',
              run_in_background: true,
            },
            { id: 1, rawOutput: { task_id: 'agent-b' } },
          ),
        ],
      },
    });
  });
  // 【補足】ツール呼び出し ID から、そのサブエージェントが動いている子セッション ID を引く API。
  await page.route('**/session/**/subagents/call-agent-b', async (route) => {
    await route.fulfill({
      json: { sessionId: childSessionId, status: 'completed' },
    });
  });
  // 【補足】子セッションの読み込み API。compactedReplay（圧縮済みの再生用履歴）に、ファイル読み取りと
  // 回答を含む完了済みの会話を入れておき、詳細パネルで表示されることを確認する。
  await page.route(`**/session/${childSessionId}/load`, async (route) => {
    await route.fulfill({
      json: {
        sessionId: childSessionId,
        workspaceCwd: scenario.workspaceCwd,
        attached: true,
        clientId: 'rendering-detail-client',
        hasActivePrompt: false,
        createdAt: new Date().toISOString(),
        state: scenario.state,
        compactedReplay: [
          userTextEvent('Inspect rendering evidence', {
            id: 1,
            sessionId: childSessionId,
          }),
          toolCallEvent(
            'read-rendering-evidence',
            'read_file',
            { file_path: 'rendering-evidence.txt' },
            {
              id: 2,
              rawOutput: { output: 'Completion cards retain return order.' },
            },
          ),
          assistantTextEvent(detailEvidence, {
            id: 3,
            sessionId: childSessionId,
          }),
          turnCompleteEvent('rendering-detail-turn', {
            id: 4,
            sessionId: childSessionId,
          }),
        ],
        liveJournal: [],
        lastEventId: 4,
      },
    });
  });
  await page.goto(`/session/${scenario.sessionId}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  // 【補足】SSE イベント ID の連番。`++sequence` は加算後の値を使う前置インクリメント。
  let sequence = 0;
  await daemon.sendEvent(
    userTextEvent('Investigate ownership and rendering', {
      id: ++sequence,
      sessionId: scenario.sessionId,
    }),
  );
  for (const [taskId, label] of [
    ['agent-a', 'Ownership investigation'],
    ['agent-b', 'Rendering investigation'],
  ]) {
    await daemon.sendEvent(
      toolCallEvent(
        `call-${taskId}`,
        'agent',
        {
          description: label,
          prompt: label,
          run_in_background: true,
        },
        { id: ++sequence, rawOutput: { task_id: taskId } },
      ),
    );
  }
  await daemon.sendEvent(
    assistantTextEvent('Both investigations are running.', {
      id: ++sequence,
      sessionId: scenario.sessionId,
    }),
  );
  await daemon.sendEvent(
    turnCompleteEvent('user-turn', {
      id: ++sequence,
      sessionId: scenario.sessionId,
    }),
  );
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: sequence,
    }),
  );

  const finalAnswer =
    'Ownership and rendering findings are complete. The final answer includes both results.';
  const intermediateAnswer =
    'Rendering is understood; ownership is still being investigated.';
  // 【補足】各エージェントの完了を通知ターンとして流す。update() は agent_message_chunk イベントを作って送る関数で、
  // _meta.source でメッセージの種類（完了通知 / 通知ターン開始 / 生の結果 / アシスタントの応答）を表し、
  // backgroundTurn・backgroundTask でどのタスクのどのターンか（元のユーザーターン sourceTurnId）を紐づける。
  // qwenDiscreteMessage: true は【推測】チャンクを前のメッセージに連結せず独立したメッセージとして扱わせる指定。
  for (const [taskId, label, response] of [
    ['agent-b', 'Rendering investigation', intermediateAnswer],
    ['agent-a', 'Ownership investigation', finalAnswer],
  ]) {
    const backgroundTurn = {
      turnId: `automatic-${taskId}`,
      taskId,
      kind: 'agent',
      label,
      toolUseId: `call-${taskId}`,
      sourceTurnId: 'user-turn',
      startedAt: Date.now() - 42000,
    };
    const backgroundTask = {
      taskId,
      kind: 'agent',
      status: 'completed',
      toolUseId: `call-${taskId}`,
      sourceTurnId: 'user-turn',
    };
    const update = async (source: string, text: string) => {
      const event: DaemonEvent = {
        id: ++sequence,
        v: 1,
        type: 'session_update',
        promptId: backgroundTurn.turnId,
        data: {
          sessionId: scenario.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
            _meta: {
              source,
              qwenDiscreteMessage: true,
              backgroundTurn,
              backgroundTask,
            },
          },
        },
      };
      await daemon.sendEvent(event);
    };
    await update('background_task_completed', `${label} finished`);
    await update('background_notification_turn_started', label);
    // 【補足】通知ターン開始後は「Processing <label> results」という進行中表示が出る。
    await expect(
      page.getByText(`Processing ${label} results`, { exact: true }),
    ).toBeVisible();
    await update('background_notification', `${label} raw result`);
    await update('background_notification_response', response);
    await daemon.sendEvent(
      turnCompleteEvent(backgroundTurn.turnId, {
        id: ++sequence,
        sessionId: scenario.sessionId,
      }),
    );
  }

  // 【補足】通知ターンが 2 回あってもユーザー行は 1 つ（新たなユーザーターンとして表示しない）。
  await expect(page.locator('[data-web-shell-user-row]')).toHaveCount(1);
  const markers = page.locator('[data-background-turn-start]');
  const expand = page.getByRole('button', {
    name: 'Expand steps',
    exact: true,
  });
  await expect(expand).toBeVisible();
  await expand.click();
  await expect(markers).toHaveCount(2);
  await expect(markers.nth(0)).toContainText('Rendering investigation');
  await expect(markers.nth(1)).toContainText('Ownership investigation');
  for (const marker of [markers.nth(0), markers.nth(1)]) {
    await expect(
      marker.getByRole('img', {
        name: 'Background task completed',
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      marker.getByRole('button', { name: 'Source', exact: true }),
    ).toBeVisible();
    await expect(
      marker.getByRole('button', { name: 'View details', exact: true }),
    ).toBeVisible();
  }
  const collapse = page.getByRole('button', {
    name: 'Collapse steps',
    exact: true,
  });
  // 【補足】折りたたみ状態に戻し、最終回答だけが見えて途中経過とマーカーが隠れることを確認する。
  if (await collapse.count()) await collapse.click();
  await expect(
    page.getByRole('button', { name: 'Expand steps', exact: true }),
  ).toHaveCount(1);
  await expect(page.getByText(finalAnswer, { exact: true })).toBeVisible();
  await expect(page.getByText(intermediateAnswer, { exact: true })).toHaveCount(
    0,
  );
  await expect(markers).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath('two-agents-collapsed.png'),
    animations: 'disabled',
    fullPage: true,
  });
  await expand.click();
  await expect(markers).toHaveCount(2);
  await expect(page.getByText(finalAnswer, { exact: true })).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('two-agents-expanded.png'),
    animations: 'disabled',
    fullPage: true,
  });

  // 【補足】「View details」はモーダル（dialog）ではなく右パネルのタブで子セッションを開く。
  // transcript の取得は 1 回だけで、子セッションの回答とツール実行（読み取ったファイル名）が表示される。
  await markers
    .nth(0)
    .getByRole('button', { name: 'View details', exact: true })
    .click();
  const rightPanel = page.getByRole('tablist', {
    name: 'Right panel',
    exact: true,
  });
  await expect(rightPanel).toBeVisible();
  await expect(
    rightPanel.getByRole('tab', {
      name: 'Rendering investigation',
      exact: true,
    }),
  ).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(() => transcriptRequests.length).toBe(1);
  const detailPanel = page.locator('aside[aria-label="Right panel"]');
  await expect(
    detailPanel.getByText(detailEvidence, { exact: true }),
  ).toBeVisible();
  await detailPanel
    .getByRole('button', { name: 'Expand steps', exact: true })
    .click();
  await expect(
    detailPanel.getByText('rendering-evidence.txt', { exact: false }),
  ).toBeVisible();
  await expect(
    detailPanel.getByText('Loading...', { exact: true }),
  ).toHaveCount(0);

  await expect(page.getByText(finalAnswer, { exact: true })).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('two-agents-details.png'),
    fullPage: true,
  });
  // 【補足】「Source」はメッセージ一覧の該当ステップへ戻る操作。ステップが展開され、途中経過の応答も見えるようになる。
  await markers
    .nth(0)
    .getByRole('button', { name: 'Source', exact: true })
    .click();
  await expect(
    page
      .locator('[data-web-shell-message-list]')
      .first()
      .getByRole('button', { name: 'Collapse steps', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(intermediateAnswer, { exact: true }),
  ).toBeVisible();
});

test('keeps the background task sidebar indicator visible on hover and prioritizes the prompt spinner', async ({
  page,
}, testInfo) => {
  // 【補足】サイドバーのセッション行に出るバックグラウンド実行中インジケーター（点滅する点）を検証する:
  // 1. タスク実行中は点がタイトルの左に表示され、アニメーションしている（文字の説明は出さない）
  // 2. 行ホバー時も点は見えたまま、操作ボタン（sessionActions）が表示される
  // 3. 点そのものにホバーすると操作ボタンは隠れてクリックも無効（pointer-events: none）になる
  // 4. プロンプト実行中（hasActivePrompt）は点ではなく通常の「Running」スピナーを優先して表示する
  // 5. どちらも終わったら何も表示しない
  // hasActivePrompt / hasRunningBackgroundTasks を書き換えて updateSession() とリロードで状態を切り替える。
  const scenario = createWebShellDaemonScenario();
  let hasActivePrompt = false;
  let hasRunningBackgroundTasks = true;
  const updateSession = () => {
    scenario.sessions[0] = {
      ...scenario.sessions[0],
      hasActivePrompt,
      hasRunningBackgroundTasks,
      activeWorkState: hasRunningBackgroundTasks ? 'active' : 'idle',
    };
  };
  updateSession();
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  // 【補足】ライブ状態 API を、上の変数の現在値を返すように差し替える。
  await page.route(
    /\/workspaces\/.*\/sessions\/live-state(?:\?.*)?$/,
    async (route) => {
      await route.fulfill({
        json: {
          v: 1,
          catalogVersion: scenario.sessionCatalogVersion,
          sessions: [
            {
              sessionId: scenario.sessionId,
              clientCount: 1,
              hasActivePrompt,
              hasRunningBackgroundTasks,
              activeWorkState: hasRunningBackgroundTasks ? 'active' : 'idle',
              isWaitingForPermission: false,
              isWaitingForUserQuestion: false,
            },
          ],
        },
      });
    },
  );
  await page.goto(`/session/${scenario.sessionId}`);
  const marker = page.locator('[data-web-shell-session-background-running]');
  await expect(marker).toBeVisible();
  await expect
    .poll(() =>
      marker.evaluate((element) => Number(getComputedStyle(element).opacity)),
    )
    .toBeGreaterThan(0);
  const row = marker.locator('xpath=ancestor::*[@role="button"][1]');
  const title = row.locator('[data-web-shell-session-title]');
  const dotBox = await marker.boundingBox();
  const titleBox = await title.boundingBox();
  expect(dotBox!.x + dotBox!.width).toBeLessThanOrEqual(titleBox!.x);
  await expect(marker).not.toHaveCSS('animation-name', 'none');
  await expect(
    page.getByText('Background tasks running', { exact: true }),
  ).toHaveCount(0);
  const actions = row.locator('[class*="sessionActions"]').first();
  await row.locator('[data-web-shell-session-title]').hover();
  await expect
    .poll(() =>
      marker.evaluate((element) => Number(getComputedStyle(element).opacity)),
    )
    .toBeGreaterThan(0);
  await expect(actions).toHaveCSS('opacity', '1');
  await marker.hover();
  await expect(marker).toBeVisible();
  await expect
    .poll(() =>
      marker.evaluate((element) => Number(getComputedStyle(element).opacity)),
    )
    .toBeGreaterThan(0);
  await expect(actions).toHaveCSS('opacity', '0');
  await expect(actions).toHaveCSS('pointer-events', 'none');
  await row.locator('[data-web-shell-session-title]').hover();
  await expect(actions).toHaveCSS('opacity', '1');
  await expect
    .poll(() =>
      marker.evaluate((element) => Number(getComputedStyle(element).opacity)),
    )
    .toBeGreaterThan(0);
  await page.screenshot({
    path: testInfo.outputPath('background-sidebar-hover.png'),
    fullPage: true,
  });

  hasActivePrompt = true;
  updateSession();
  await page.reload();
  await expect(marker).toHaveCount(0);
  const running = page.locator('[data-web-shell-session-running]');
  await expect(running).toBeVisible();
  const activeRow = running.locator('xpath=ancestor::*[@role="button"][1]');
  await expect(activeRow.locator('[aria-label="Running"]')).toBeVisible();

  hasActivePrompt = false;
  hasRunningBackgroundTasks = false;
  updateSession();
  await page.reload();
  await expect(
    page.getByText(scenario.displayName, { exact: true }).first(),
  ).toBeVisible();
  await expect(marker).toHaveCount(0);
  await expect(running).toHaveCount(0);
});
