import { expect, test } from '@playwright/test';
import type { DaemonSessionContextUsageStatus } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 「コンテキスト圧縮（context compression）」の UI を検証する E2E テスト。
// - コンテキスト圧縮: 会話履歴が LLM のコンテキストウィンドウを圧迫したとき、`/compress` コマンドで
//   過去のやり取りを要約して使用トークン数を減らす機能。
// - Web Shell では入力欄の使用率リング → ポップオーバー（ホバーカード）や右側の詳細パネルにある
//   「Compress context」ボタンから実行でき、内部的には `/compress` をプロンプトとして送信する。
// - 圧縮中/完了/失敗/使用量の再取得失敗の各状態表示、キーボード操作（フォーカスの循環）、
//   入力中の下書きや過去のスナップショットカードが圧縮で壊れないこと、
//   デーモンが送る英語の進捗文をクライアントが自前の文言に置き換えて表示することを確認する。
// - /context-usage と /prompt の API は page.route() で差し替え、呼び出し回数や送信内容を記録している。

// 【補足】ライト/ダーク両テーマで、手動圧縮の一連の流れを通しで検証する長いテスト。
// 大まかな流れ:
// 1. 使用量 64% の状態で `/context` を実行し、トランスクリプトに「スナップショット」カードを残す。
//    カードの折りたたみ/展開は API を再呼び出ししない（reads が増えない）ことを確認。
// 2. リングのホバーカードの表示・キーボード操作（ArrowDown でカード内へ、Tab/Shift+Tab で 2 ボタン間を循環）。
// 3. 「Compress context」で `/compress` が送信され、圧縮中はボタンが無効化、下書きは保持される。
// 4. ターン完了で使用量を再取得し、リングが 20% に更新。過去のスナップショットは 64% のまま（履歴は書き換えない）。
// 5. 2 回目は turn_error で失敗表示（赤字のアラート）。3 回目は完了するが使用量の再取得が 503 で失敗し、
//    「Refresh」ボタンで再取得すると 15% に更新される。
for (const theme of ['light', 'dark']) {
  test(`@smoke manual context compression refreshes live usage and preserves snapshots in ${theme}`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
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
      state: {
        models: {
          currentModelId: 'qwen-test',
          availableModels: [
            { modelId: 'qwen-test', name: 'Qwen Test', contextLimit: 100_000 },
          ],
        },
      },
    });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    // 【補足】テスト中に書き換える状態:
    // used = API が返す使用トークン数、readFails = true なら /context-usage を 503 で失敗させる、
    // reads = /context-usage が呼ばれた回数、submitted = /prompt に送られたリクエスト本文の記録。
    // reading() は現在の used から API 応答（DaemonSessionContextUsageStatus）を組み立てる。
    let used = 64_000;
    let readFails = false;
    let reads = 0;
    const submitted: unknown[] = [];
    const reading = (detail: boolean): DaemonSessionContextUsageStatus => ({
      v: 1,
      sessionId: scenario.sessionId,
      workspaceCwd: scenario.workspaceCwd,
      formattedText: '',
      usage: {
        modelName: 'Qwen Test',
        totalTokens: used,
        contextWindowSize: 100_000,
        breakdown: {
          systemPrompt: 5_000,
          builtinTools: 5_000,
          mcpTools: 0,
          memoryFiles: 0,
          skills: 0,
          messages: used - 10_000,
          freeSpace: 90_000 - used,
          autocompactBuffer: 10_000,
        },
        builtinTools: [{ name: 'read_file', tokens: 5_000 }],
        mcpTools: [],
        memoryFiles: [],
        skills: [],
        showDetails: detail,
      },
    });
    await page.route(/\/session\/[^/]+\/context-usage(?:\?|$)/, (route) => {
      reads++;
      return readFails
        ? route.fulfill({
            status: 503,
            json: { error: 'Temporary usage read failure' },
          })
        : route.fulfill({
            json: reading(
              new URL(route.request().url()).searchParams.get('detail') ===
                'true',
            ),
          });
    });
    await page.route(/\/session\/[^/]+\/prompt$/, (route) => {
      submitted.push(route.request().postDataJSON());
      return route.fulfill({
        status: 202,
        json: { promptId: `compression-${submitted.length}`, lastEventId: 20 },
      });
    });
    await page.goto(`/session/${scenario.sessionId}?theme=${theme}`);
    await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({ sessionId: scenario.sessionId }),
    );
    await daemon.sendEvent({
      id: 20,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { usage: { inputTokens: used } },
        },
      },
    });
    const ring = page.locator('[data-web-shell-context-usage]');
    await expect(ring).toHaveAttribute('aria-label', '64.0% context used');
    // The ring opens the details panel, so the transcript snapshot this
    // scenario asserts on comes from the slash command instead.
    // （訳）リングは詳細パネルを開くので、このシナリオで検証するトランスクリプト上のスナップショットは
    // スラッシュコマンドから生成する。
    const snapshotEditor = page.locator(
      '[data-web-shell-composer-surface] .cm-content[contenteditable="true"]',
    );
    await snapshotEditor.fill('/context');
    await page
      .getByRole('button', { name: 'Send message', exact: true })
      .click();
    const historical = page
      .getByRole('group', { name: 'Context Usage', exact: true })
      .first();
    await expect(historical).toContainText('Snapshot');
    const snapshotMeter = historical.locator('[data-web-shell-context-meter]');
    await expect(snapshotMeter).toBeVisible();
    const readsBeforeCollapse = reads;
    await historical
      .getByRole('button', { name: 'Collapse', exact: true })
      .click();
    await expect(snapshotMeter).toBeHidden();
    await expect(historical).toHaveText('Context Usage Snapshot', {
      useInnerText: true,
    });
    const expandSnapshot = historical.getByRole('button', {
      name: 'Expand',
      exact: true,
    });
    await expect(expandSnapshot).toHaveAttribute('aria-expanded', 'false');
    await historical.screenshot({
      path: testInfo.outputPath(`context-snapshot-collapsed-${theme}.png`),
    });
    await expandSnapshot.press('Enter');
    await expect(snapshotMeter).toBeVisible();
    const collapseSnapshot = historical.getByRole('button', {
      name: 'Collapse',
      exact: true,
    });
    await expect(collapseSnapshot).toHaveAttribute('aria-expanded', 'true');
    await historical.screenshot({
      path: testInfo.outputPath(`context-snapshot-expanded-${theme}.png`),
    });
    await collapseSnapshot.press('Space');
    await expect(snapshotMeter).toBeHidden();
    await expandSnapshot.click();
    await expect(snapshotMeter).toBeVisible();
    expect(reads).toBe(readsBeforeCollapse);
    // 【補足】入力欄に下書きを入れておき、以降の圧縮操作で下書きが消えないこと、
    // ホバーだけではフォーカスを奪わず API も呼ばないこと（'36,000 tokens' は残り = 100k − 64k）を確認する。
    const editor = page.locator(
      '[data-web-shell-composer-surface] .cm-content[contenteditable="true"]',
    );
    await editor.click();
    await editor.fill('Keep this draft while compressing');
    const readsBeforeHover = reads;
    await ring.hover();
    const hover = page.locator('[data-web-shell-context-popover]');
    await expect(hover).toBeVisible();
    await expect(hover).toContainText('36,000 tokens');
    await expect(editor).toBeFocused();
    expect(reads).toBe(readsBeforeHover);
    expect(submitted).toHaveLength(0);
    await hover.hover();
    await page.mouse.move(5, 5);
    await expect(hover).not.toBeVisible();
    await expect(editor).toBeFocused();
    await ring.hover();
    await expect(hover).toBeVisible();
    await ring.focus();
    await ring.press('Escape');
    await ring.press('ArrowDown');
    const firstAction = hover.getByRole('button', {
      name: 'Compress context',
      exact: true,
    });
    const secondAction = hover.getByRole('button', {
      name: 'View details',
      exact: true,
    });
    await expect(firstAction).toBeFocused();
    await firstAction.press('Tab');
    await expect(secondAction).toBeFocused();
    await secondAction.press('Tab');
    await expect(firstAction).toBeFocused();
    await firstAction.press('Shift+Tab');
    await expect(secondAction).toBeFocused();
    await secondAction.press('Shift+Tab');
    await expect(firstAction).toBeFocused();
    // 【補足】キーボード操作が誤って承認モード（approval mode）切替などの別ショートカットとして
    // 解釈されていないことを、/approval-mode への要求が 0 件であることで確認する。
    expect(
      daemon.requests.filter((request) =>
        request.path.endsWith('/approval-mode'),
      ),
    ).toHaveLength(0);
    await firstAction.press('Escape');
    await editor.click();
    await expect(hover).not.toBeVisible();
    await expect(editor).toBeFocused();
    await ring.hover();
    await ring.focus();
    await ring.press('ArrowDown');
    await firstAction.press('Tab');
    await secondAction.press('Enter');
    await expect(hover).not.toBeVisible();
    await expect(ring).toBeFocused();
    await expect(
      page
        .getByRole('group', { name: 'Context Usage', exact: true })
        .filter({ hasText: 'Snapshot' }),
    ).toHaveCount(1);
    const panel = page.locator('[class*="panel"][aria-busy]');
    const feedbackColor =
      theme === 'dark' ? 'rgb(160, 160, 160)' : 'rgb(95, 98, 89)';
    const errorColor =
      theme === 'dark' ? 'rgb(252, 129, 129)' : 'rgb(192, 54, 44)';
    const compress = panel.getByRole('button', {
      name: 'Compress context',
      exact: true,
    });
    await expect(compress).toBeEnabled();
    await ring.focus();
    await ring.press('ArrowDown');
    const hoverCompress = hover.getByRole('button', {
      name: 'Compress context',
      exact: true,
    });
    await expect(hoverCompress).toBeFocused();
    await hoverCompress.press('Escape');
    await expect(hover).not.toBeVisible();
    await expect(ring).toBeFocused();
    await ring.press('ArrowDown');
    await expect(hoverCompress).toBeFocused();
    // 【補足】ホスト（Web Shell を埋め込むページ）側が window で Enter キーを監視している状況を模擬する。
    // 圧縮ボタンの Enter 後、フォーカスはホバーカード自体に移り、そこで押した Enter が
    // ホストのリスナーへ伝播しない（data-context-host-enter が付かない）ことを確認する。
    // また圧縮中は無効化されたボタンを飛ばして Tab 移動する。/prompt への送信は 1 回だけ。
    await page.evaluate(() => {
      window.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          document.body.dataset.contextHostEnter = 'true';
        }
      });
    });
    await hoverCompress.press('Enter');
    await expect(hover).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(secondAction).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(secondAction).toBeFocused();
    await hover.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('body')).not.toHaveAttribute(
      'data-context-host-enter',
      'true',
    );
    await expect.poll(() => submitted.length).toBe(1);
    expect(submitted[0]).toMatchObject({
      prompt: [{ type: 'text', text: '/compress' }],
    });
    await expect(
      panel.getByRole('button', { name: 'Compressing…', exact: true }),
    ).toBeDisabled();
    await expect(
      hover.getByRole('button', { name: 'Compressing…', exact: true }),
    ).toBeDisabled();
    await expect(
      panel.getByRole('button', { name: 'Refresh', exact: true }),
    ).toBeDisabled();
    await expect(editor).toHaveText('Keep this draft while compressing');
    await expect(panel.getByRole('status')).toHaveCSS('color', feedbackColor);
    await expect(hover.getByRole('status')).toHaveCSS('color', feedbackColor);
    await page.screenshot({
      path: testInfo.outputPath(`context-compressing-${theme}.png`),
    });
    used = 20_000;
    const readsBeforeCompletion = reads;
    // Deliberately no usage event: /compress emits text, so the completion
    // read must be responsible for reconciling the composer ring.
    // （訳）あえて使用量イベントは送らない。/compress はテキストしか出力しないので、
    // 完了時の再取得（/context-usage の読み直し）が入力欄のリングを最新に合わせる責任を持つ。
    await daemon.sendEvent(
      turnCompleteEvent('compression-1', {
        id: 30,
        sessionId: scenario.sessionId,
      }),
    );
    await expect(panel).toContainText(
      'Compression completed. Context usage refreshed.',
    );
    await expect(panel.getByRole('status')).toHaveCSS('color', feedbackColor);
    await expect(hover.getByRole('status')).toHaveCSS('color', feedbackColor);
    await expect.poll(() => reads).toBeGreaterThan(readsBeforeCompletion);
    await expect(ring).toHaveAttribute('aria-label', '20.0% context used');
    await expect(hover).toContainText('20,000 tokens');
    await expect(hover).toContainText(
      'Compression completed. Context usage refreshed.',
    );
    await expect(panel).toContainText('Remaining 80.0k');
    await expect(historical.locator('[class*="percentage"]')).toHaveText(
      '64.0%',
    );
    await expect(editor).toHaveText('Keep this draft while compressing');
    await expect(compress).toBeEnabled();
    await page.screenshot({
      path: testInfo.outputPath(`context-compressed-${theme}.png`),
    });

    // 【補足】2 回目の圧縮: turn_error（プロバイダー側の失敗）を送り、パネルとホバーカードの両方に
    // 赤字の失敗アラートが出て、ボタンが再度押せる状態に戻り、リングの値は前回（20%）のままであることを確認する。
    await hover
      .getByRole('button', { name: 'View details', exact: true })
      .click();
    await compress.click();
    await expect.poll(() => submitted.length).toBe(2);
    await ring.hover();
    await expect(hover).toHaveAttribute('data-state', 'open');
    await expect(
      hover.getByRole('button', { name: 'Compressing…', exact: true }),
    ).toBeDisabled();
    await daemon.sendEvent({
      id: 40,
      v: 1,
      type: 'turn_error',
      data: {
        sessionId: scenario.sessionId,
        promptId: 'compression-2',
        message: 'Provider compression failed',
        code: 'internal_error',
      },
    });
    await expect(panel.getByRole('alert')).toHaveText(
      'Compression failed. You can try again.',
    );
    await expect(panel.getByRole('alert')).toHaveCSS('color', errorColor);
    await expect(hover.getByRole('alert')).toHaveText(
      'Compression failed. You can try again.',
    );
    await expect(hover.getByRole('alert')).toHaveCSS('color', errorColor);
    await hover
      .getByRole('button', { name: 'View details', exact: true })
      .click();
    await expect(compress).toBeEnabled();
    await expect(ring).toHaveAttribute('aria-label', '20.0% context used');

    // 【補足】3 回目の圧縮: 圧縮自体は完了するが使用量の再取得が 503 で失敗するケース。
    // 「完了したが更新できなかった」旨のアラートを出し、リングは古い値（20%）のまま。
    // 「Refresh」で再取得に成功すると 15% に更新され、圧縮の再送信は起きない（submitted は 3 件のまま）。
    await compress.click();
    await expect.poll(() => submitted.length).toBe(3);
    used = 15_000;
    readFails = true;
    await daemon.sendEvent(
      turnCompleteEvent('compression-3', {
        id: 50,
        sessionId: scenario.sessionId,
      }),
    );
    await expect(panel.getByRole('alert')).toContainText(
      'Compression completed, but usage could not be refreshed.',
    );
    await expect(panel.getByRole('alert')).toHaveCSS('color', errorColor);
    await expect(ring).toHaveAttribute('aria-label', '20.0% context used');
    readFails = false;
    await panel.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(ring).toHaveAttribute('aria-label', '15.0% context used');
    await expect(panel).toContainText('Remaining 85.0k');
    expect(submitted).toHaveLength(3);
    await expect(historical.locator('[class*="percentage"]')).toHaveText(
      '64.0%',
    );
  });
}

// 【補足】`/btw`（by the way: 本筋の会話とは別の「ついでの質問」）の回答が表示されている状態で、
// コンテキストカードの圧縮ボタンを Enter / Space で押しても、その回答表示が消えないことを検証する。
// 【推測】btw の回答は一時表示のため、キー操作が「閉じる」操作として誤って伝わると消えてしまう。それを防ぐ回帰テスト。
// 圧縮後にカードへ移ったフォーカス上で同じキーをもう一度押しても、二重送信されない（submitted が 1 件のまま）。
for (const key of ['Enter', 'Space']) {
  test(`@smoke context card keeps a settled btw answer when activated with ${key}`, async ({
    page,
  }, testInfo) => {
    const answer = 'Keep this side answer while managing context.';
    const scenario = createWebShellDaemonScenario({
      btwAnswer: answer,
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
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    const submitted: unknown[] = [];
    await page.route(/\/session\/[^/]+\/prompt$/, (route) => {
      submitted.push(route.request().postDataJSON());
      return route.fulfill({
        status: 202,
        json: { promptId: 'btw-compression', lastEventId: 20 },
      });
    });
    await page.goto(`/session/${scenario.sessionId}`);
    await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({ sessionId: scenario.sessionId }),
    );
    await daemon.sendEvent({
      id: 20,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { usage: { inputTokens: 10_000 } },
        },
      },
    });
    const editor = page.locator(
      '[data-web-shell-composer-surface] .cm-content[contenteditable="true"]',
    );
    await editor.fill('/btw keep this answer');
    await editor.press('Enter');
    await expect(page.getByText(answer, { exact: true })).toBeVisible();
    await expect(editor.locator('.cm-placeholder')).toBeVisible();
    const ring = page.locator('[data-web-shell-context-usage]');
    const card = page.locator('[data-web-shell-context-popover]');
    const compress = card.getByRole('button', {
      name: 'Compress context',
      exact: true,
    });
    await ring.focus();
    await ring.press('ArrowDown');
    await expect(compress).toBeFocused();
    await compress.press('Escape');
    await expect(card).not.toBeVisible();
    await expect(ring).toBeFocused();
    await expect(page.getByText(answer, { exact: true })).toBeVisible();
    await ring.press('ArrowDown');
    await expect(compress).toBeFocused();
    await compress.press(key);
    await expect.poll(() => submitted.length).toBe(1);
    expect(submitted[0]).toMatchObject({
      prompt: [{ type: 'text', text: '/compress' }],
    });
    await expect(page.getByText(answer, { exact: true })).toBeVisible();
    await expect(card).toBeFocused();
    await page.keyboard.press(key);
    expect(submitted).toHaveLength(1);
    await expect(page.getByText(answer, { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(card).not.toBeVisible();
    await expect(ring).toBeFocused();
  });
}

// 【補足】デーモンが流す圧縮の進捗/結果メッセージを、クライアントがどう表示するかを検証する。
// デーモンは英語の文と一緒に _meta.contextCompression（phase: progress/done/noop と数値）を送る。
// クライアントは英語の文ではなくこの構造化データから自分の言語で文言を作り、同じ行を進捗→結果へ置き換える。
// また圧縮では使用量イベントが来ないので、結果表示をきっかけに /context-usage を読み直してリングを更新する。
test('@smoke a compression outcome replaces the daemon sentence and refreshes the ring', async ({
  page,
}, testInfo) => {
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
    state: {
      models: {
        currentModelId: 'qwen-test',
        availableModels: [
          { modelId: 'qwen-test', name: 'Qwen Test', contextLimit: 100_000 },
        ],
      },
    },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  let used = 64_000;
  let reads = 0;
  const reading = (): DaemonSessionContextUsageStatus => ({
    v: 1,
    sessionId: scenario.sessionId,
    workspaceCwd: scenario.workspaceCwd,
    formattedText: '',
    usage: {
      modelName: 'Qwen Test',
      totalTokens: used,
      contextWindowSize: 100_000,
      breakdown: {
        systemPrompt: 5_000,
        builtinTools: 5_000,
        mcpTools: 0,
        memoryFiles: 0,
        skills: 0,
        messages: used - 10_000,
        freeSpace: 90_000 - used,
        autocompactBuffer: 10_000,
      },
      builtinTools: [],
      mcpTools: [],
      memoryFiles: [],
      skills: [],
      showDetails: false,
    },
  });
  await page.route(/\/session\/[^/]+\/context-usage(?:\?|$)/, (route) => {
    reads++;
    return route.fulfill({ json: reading() });
  });
  // 【補足】スラッシュコマンドの出力を模したメッセージ片（_meta.source = 'slash_command'）を作るヘルパー。
  // meta には記録 ID（qwenTranscript.sourceRecordIds）や圧縮の構造化データを渡す。
  // `Record<string, unknown>` は「キーが文字列、値は何でもよい」オブジェクト型（Java の Map<String, Object> に近い）。
  const slashCommandChunk = (
    id: number,
    text: string,
    meta: Record<string, unknown>,
  ) => ({
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
        _meta: { source: 'slash_command', ...meta },
      },
    },
  });
  await page.goto(`/session/${scenario.sessionId}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId }),
  );
  await daemon.sendEvent({
    id: 20,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: { usage: { inputTokens: used } },
      },
    },
  });
  const ring = page.locator('[data-web-shell-context-usage]');
  await expect(ring).toHaveAttribute('aria-label', '64.0% context used');

  // Two commands are two turns in production, and the frames of one turn share
  // the record the daemon recorded them under: the reducer splits blocks on a
  // change in that identity (a successful turn_complete normalizes to nothing).
  // Held as one block instead, the fast no-op would overwrite the result payload
  // in place and the result row would only exist between the two commands.
  //
  // 日本語
  // 本番では 2 つのコマンドは 2 つのターンであり、1 ターン内のフレームはデーモンが記録した同じレコードを共有する。
  // リデューサー（reducer: イベントから表示状態を組み立てる関数）は、そのレコード ID が変わったところで
  // ブロックを分割する（成功した turn_complete は何も生成しない）。もし 1 つのブロックとして扱うと、
  // 後の高速版（compress-fast）の no-op 結果が前の結果ペイロードをその場で上書きしてしまい、
  // 結果の行は 2 つのコマンドの間しか存在しなくなる。
  // 【補足】そのため /compress と /compress-fast に別々のレコード ID を割り当てている。
  const compressRecord = {
    qwenTranscript: { sourceRecordIds: ['record-compress'] },
  };
  const compressFastRecord = {
    qwenTranscript: { sourceRecordIds: ['record-compress-fast'] },
  };
  await daemon.sendEvent(
    slashCommandChunk(
      29,
      'Compression instructions were truncated to 2000 characters.',
      {
        ...compressRecord,
        // Its own key, so folding this turn into one block cannot overwrite it
        // with the compression payload that follows.
        // （訳）専用のキーにしているので、このターンを 1 ブロックにまとめても、
        // 後に続く圧縮ペイロードで上書きされることはない。
        // 【補足】圧縮指示が 2000 文字に切り詰められたという通知。クライアントは '2,000' と桁区切りで表示する。
        contextCompressionNotice: { phase: 'notice', instructionsLimit: 2000 },
      },
    ),
  );
  await daemon.sendEvent(
    slashCommandChunk(30, 'Compressing context...', {
      ...compressRecord,
      contextCompression: { phase: 'progress' },
    }),
  );
  await expect(
    page.getByText(
      'Compression instructions were truncated to 2,000 characters.',
    ),
  ).toBeVisible();
  // The compression reports itself in the conversation while it runs, in the
  // client's own language rather than with the daemon's sentence.
  // （訳）圧縮の実行中は、デーモンの文ではなくクライアント自身の言語で会話内に進捗を表示する。
  await expect(page.getByText('Compressing…')).toBeVisible();
  await expect(page.getByText('Compressing context...')).toHaveCount(0);

  used = 20_000;
  await daemon.sendEvent(
    slashCommandChunk(31, 'Context compressed (263195 -> ~99799).', {
      ...compressRecord,
      contextCompression: {
        phase: 'done',
        originalTokenCount: 263_195,
        newTokenCount: 99_799,
        originalTokenCountIsEstimated: false,
        newTokenCountIsEstimated: true,
      },
    }),
  );

  // The result replaces that same row: the client renders the payload in its own
  // language, and the daemon's English sentence stays on the wire only for hosts
  // that render text as-is.
  //
  // 日本語
  // 結果は同じ行を置き換える。クライアントはペイロードを自分の言語で描画する。デーモンの英語の文は、
  // テキストをそのまま表示するホスト（他のクライアント）のためだけに通信データに残っている。
  // 【補足】newTokenCountIsEstimated: true（推定値）なので、新しいトークン数に '~' が付く。
  await expect(
    page.getByText('Context compressed 263,195 → ~99,799'),
  ).toBeVisible();
  await expect(page.getByText('Compressing…')).toHaveCount(0);
  await expect(
    page.getByText('Context compressed (263195 -> ~99799).'),
  ).toHaveCount(0);
  // The notice is its own row and survives the result it precedes.
  // （訳）通知は独立した行なので、その後に来た結果で消されずに残る。
  await expect(
    page.getByText(
      'Compression instructions were truncated to 2,000 characters.',
    ),
  ).toBeVisible();
  // The daemon emits no usage frame for a compression, so the transcript
  // outcome is what reconciles the composer ring.
  // （訳）デーモンは圧縮について使用量フレームを送らないので、トランスクリプト上の結果表示が
  // 入力欄のリングを最新に合わせるきっかけになる。
  await expect.poll(() => reads).toBeGreaterThan(0);
  await expect(ring).toHaveAttribute('aria-label', '20.0% context used');
  // `/compress-fast` with nothing to strip ends on a terminal no-op: the same
  // row flips to the outcome instead of staying on the pending copy and being
  // dropped once the turn's block stops streaming.
  //
  // 日本語
  // 削るものが無い場合の `/compress-fast` は、終端の no-op（何もしない）で終わる。同じ行は進行中の文言のまま
  // 残ってターンのストリーミング終了時に消えるのではなく、結果の表示に切り替わる。
  await daemon.sendEvent(
    slashCommandChunk(32, 'Compressing context (fast)...', {
      ...compressFastRecord,
      contextCompression: { phase: 'progress' },
    }),
  );
  await expect(page.getByText('Compressing…')).toBeVisible();
  await daemon.sendEvent(
    slashCommandChunk(33, 'No compression needed.', {
      ...compressFastRecord,
      contextCompression: { phase: 'noop' },
    }),
  );
  await daemon.sendEvent(
    turnCompleteEvent('compression-4', { sessionId: scenario.sessionId }),
  );
  // Exact, not a substring: the daemon's own sentence is the same string in EN,
  // so a substring match would also pass if the payload stopped rendering.
  // （訳）部分一致ではなく完全一致で確認する。英語ではデーモン自身の文が同じ文字列なので、
  // 部分一致だとペイロードの描画が壊れていても合格してしまうため。
  await expect(
    page.getByText('No compression needed.', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Compressing…')).toHaveCount(0);
  // Two commands, two turns: the fast no-op is its own row and left the first
  // command's rows standing.
  // （訳）2 つのコマンドは 2 つのターン。高速版の no-op は独立した行となり、最初のコマンドの行はそのまま残っている。
  await expect(
    page.getByText('Context compressed 263,195 → ~99,799'),
  ).toBeVisible();
  await expect(
    page.getByText(
      'Compression instructions were truncated to 2,000 characters.',
    ),
  ).toBeVisible();

  await page.screenshot({
    path: testInfo.outputPath('context-compression-transcript.png'),
  });
});
