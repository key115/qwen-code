import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type {
  JavaAgentEvent,
  JavaAgentSession,
  JavaAgentTranscript,
} from '../components/managed/java-managed-agent-client';
import type { components } from '../components/managed/generated/managed-agent-api';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 「Managed（マネージド）モード」の会話画面の E2E テスト。
// Managed モードは、ローカルのデーモンではなくサーバー側の Java 製マネージドエージェントサービス
// （packages/managed-agent-server、HTTP API /api/agent/web-shell/v1/*）にセッションとターンを預けて動かす形態。
// URL の ?managed=1&managedProvider=java&managedSession=... で有効になる。
// ここでは Java API を page.route で丸ごと偽装し、次を検証する:
// - 長い会話でも一覧がスクロールでき、進捗表示（data-managed-progress）や最新の思考/ツール/回答が画面内に見える。
// - ツールの詳細（入力・出力）は展開した時に初めて /tool-details/get で取得する（遅延読み込み）。
// - 構造化されたシェル結果の表示、空出力と「出力なし（取得不可）」の区別、折りたたみ時の取得中断。
// - キャンセルは確定（turn.cancelled）を待ってから次の送信を許す。作成が恒久的に失敗した時の破棄（Discard）経路。
// いずれもローカルデーモンの prompt API は使われない（promptRequests が 0）ことも確かめる。
//
// 【補足】テスト対象のセッション ID と、過去ターンの長い回答（70 段落）。一覧をスクロール可能にするため。
const SESSION_ID = 'managed-progress-session';
const LONG_ANSWER = Array.from(
  { length: 70 },
  (_, index) => `Paragraph ${index}: a previous workspace inspection.`,
).join('\n\n');

// 【補足】Managed 用のモック環境を作り、画面を開いて最初のイベントストリームを受け取るまで待つ。
// 内部状態:
// - events: セッションのイベント列（sequence 連番）。append() で追加する。
// - summary: セッション概要（現在のターン activeTurn と lastSequence を含む）。
// - prompts / cancellations / detailRequests / streamCursors: 送られた要求の記録（検証用）。
// - toolDetails: /tool-details/get が返すツール詳細（itemId → 詳細）。テスト側で事前に set する。
// 戻り値の emit() でイベントを追加すると、次回の /events/stream 要求で配信される。
async function installManagedScenario(page: Page, testInfo: TestInfo) {
  const baseURL = String(testInfo.project.use.baseURL);
  const scenario = createWebShellDaemonScenario({ sessions: [] });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  const events: JavaAgentEvent[] = [];
  const prompts: Array<{ prompt: unknown; key?: string }> = [];
  const cancellations: unknown[] = [];
  const errors: string[] = [];
  const streamCursors: number[] = [];
  const detailRequests: Array<{ sessionId: string; itemId: string }> = [];
  const toolDetails = new Map<
    string,
    components['schemas']['WebShellToolDetails']
  >();
  page.on('pageerror', (error) => errors.push(error.message));
  let summary: JavaAgentSession = {
    sessionId: SESSION_ID,
    title: 'Managed progress regression',
    agentId: 'qwen-code',
    status: 'active',
    createdAt: Date.now() - 10_000,
    updatedAt: Date.now(),
    activeTurn: {
      turnId: 'p1',
      sessionId: SESSION_ID,
      status: 'completed',
      submittedAt: Date.now() - 10_000,
    },
    environment: { state: 'ready' },
    lastSequence: 0,
    capabilities: {
      tasks: true,
      artifacts: false,
      actions: false,
      workspaceTurns: false,
    },
  };
  // 【補足】イベントを 1 件追加する。item.tool_* 系には itemId を付け、
  // turn.completed / turn.cancelled は terminal（ターン終了）として印を付ける。
  function append(type: string, data: Record<string, unknown> = {}) {
    const sequence = events.length + 1;
    events.push({
      sequence,
      eventId: `event-${sequence}`,
      createdAt: Date.now(),
      sessionId: SESSION_ID,
      turnId: summary.activeTurn!.turnId,
      type,
      ...(type.startsWith('item.tool_')
        ? { itemId: String(data.itemId ?? data.toolCallId) }
        : {}),
      data,
      terminal: ['turn.completed', 'turn.cancelled'].includes(type),
    });
    summary.lastSequence = sequence;
  }
  append('turn.accepted', {
    input: [{ type: 'text', text: 'Previous inspection' }],
  });
  append('item.output_text.delta', { text: LONG_ANSWER });
  append('turn.completed');

  // 【補足】Java の Managed API を偽装する。全要求が POST で、テナント ID ヘッダー（x-qwen-tenant-id）が付くことも確認する。
  // パスごとの応答:
  // - /sessions/query・/sessions/get: セッション一覧・概要。/transcript/query: これまでのイベント列。
  // - /tool-details/get: toolDetails にあれば返し、無ければ 404（tool_details_not_found）。
  // - /events/stream: afterSequence より後のイベントを SSE 形式（id/event/data）でまとめて返す。
  //   受け取った afterSequence を streamCursors に記録し、「最新まで読んだか」の判定に使う。
  // - /turns/submit: 新しいターン（p2, p3...）を running で開始し、turn.accepted/turn.started を追加して 202 を返す。
  // - /turns/cancel: ターンを cancelling にし、turn.cancel.requested を追加する。/operations/query: 非同期操作の状態。
  // `satisfies` は「値がその型を満たすか」だけを検査し、推論された型は変えない TypeScript の演算子。
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const request = route.request();
    expect(request.method()).toBe('POST');
    expect(request.headers()['x-qwen-tenant-id']).toBe('local-java-demo');
    const path = new URL(request.url()).pathname.replace(
      '/api/agent/web-shell/v1',
      '',
    );
    const body = request.postDataJSON();
    if (path.endsWith('/user-messages/query'))
      return route.fulfill({ json: { paused: false, messages: [] } });
    const respond = (json: unknown, status = 200) =>
      route.fulfill({ status, json });
    if (path === '/sessions/query')
      return respond({ data: [summary], hasMore: false });
    if (path === '/sessions/get') return respond(summary);
    if (path === '/transcript/query')
      return respond({
        items: [],
        events,
        coveredSequence: summary.lastSequence,
        lastSequence: summary.lastSequence,
        hasMore: false,
      } satisfies JavaAgentTranscript);
    if (path === '/tool-details/get') {
      detailRequests.push({ sessionId: body.sessionId, itemId: body.itemId });
      const details = toolDetails.get(body.itemId);
      if (details) return respond(details);
      return respond(
        { error: { code: 'tool_details_not_found', message: 'Unavailable' } },
        404,
      );
    }
    if (path === '/events/stream') {
      streamCursors.push(body.afterSequence ?? 0);
      return route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: events
          .filter((event) => event.sequence > (body.afterSequence ?? 0))
          .map(
            (event) =>
              `id: ${event.sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
          )
          .join(''),
      });
    }
    if (path === '/turns/submit') {
      prompts.push({ prompt: body.input, key: body.idempotencyKey });
      summary = {
        ...summary,
        updatedAt: Date.now(),
        activeTurn: {
          sessionId: SESSION_ID,
          turnId: `p${prompts.length + 1}`,
          status: 'running',
          submittedAt: Date.now(),
        },
      };
      append('turn.accepted', {
        input: body.input.map((block: { text: string }) => ({
          type: 'text',
          text: block.text,
        })),
      });
      append('turn.started');
      return respond(
        {
          sessionId: SESSION_ID,
          turnId: summary.activeTurn!.turnId,
          status: 'accepted',
          replayed: false,
          operationId: `operation-${summary.activeTurn!.turnId}`,
          admissionStage: 'java_durable',
          deliveryState: 'pending',
        },
        202,
      );
    }
    if (path === '/turns/cancel') {
      cancellations.push({ turnId: body.turnId });
      summary.activeTurn!.status = 'cancelling';
      append('turn.cancel.requested');
      return respond(
        {
          sessionId: SESSION_ID,
          turnId: body.turnId,
          status: 'accepted',
          replayed: false,
          operationId: `operation-${summary.activeTurn!.turnId}`,
          admissionStage: 'java_durable',
          deliveryState: 'pending',
        },
        202,
      );
    }
    if (path === '/operations/query') {
      return respond({
        sessionId: SESSION_ID,
        operationId: body.operationId,
        type: 'cancel',
        status:
          summary.activeTurn?.status === 'cancelled' ? 'completed' : 'running',
        replayed: false,
      });
    }
    return respond({ error: `Unexpected Managed request: ${path}` }, 500);
  });

  // 【補足】テストからイベントを流す。ターン終了イベントなら summary の activeTurn.status も completed/cancelled に更新する。
  async function emit(type: string, data?: Record<string, unknown>) {
    if (type === 'turn.completed' || type === 'turn.cancelled') {
      summary.activeTurn!.status = type.slice('turn.'.length);
    }
    append(type, data);
  }
  // 【補足】クライアントが最新の lastSequence を起点に /events/stream を要求した（＝ここまでのイベントを受け取った）ことを待つ。
  async function waitForCurrentStream() {
    await expect
      .poll(() => streamCursors.includes(summary.lastSequence))
      .toBe(true);
  }
  await page.goto(
    `/?managed=1&managedProvider=java&managedSession=${SESSION_ID}`,
  );
  await expect(
    page
      .getByRole('region', { name: 'Managed conversation' })
      .locator('[data-web-shell-composer-editor] .cm-content'),
  ).toHaveAttribute('contenteditable', 'true');
  await waitForCurrentStream();
  return {
    daemon,
    prompts,
    cancellations,
    errors,
    emit,
    waitForCurrentStream,
    detailRequests,
    toolDetails,
  };
}

// 【補足】会話一覧が「親の高さに収まり（bounded）」「親自体ははみ出さず（contained）」「中身は 100px 以上あふれてスクロールでき（overflowing）」
// 「最下部までスクロールされている（atBottom）」ことを確認する。長い会話で画面全体が伸びてしまう回帰を防ぐ。
async function expectScrollableTranscript(page: Page) {
  const list = page
    .getByRole('region', { name: 'Managed conversation' })
    .locator('[data-web-shell-message-list]');
  await expect
    .poll(() =>
      list.evaluate((element) => {
        const parent = element.parentElement!;
        return {
          bounded: element.clientHeight <= parent.clientHeight + 1,
          contained: parent.scrollHeight <= parent.clientHeight + 1,
          overflowing: element.scrollHeight > element.clientHeight + 100,
          atBottom:
            element.scrollTop > 0 &&
            element.scrollHeight - element.clientHeight - element.scrollTop < 5,
        };
      }),
    )
    .toEqual({
      bounded: true,
      contained: true,
      overflowing: true,
      atBottom: true,
    });
}

// 【補足】画面幅 1000 / 1116 / 390px のいずれでも、メッセージ行の左右端がコンポーザーの左右端と 1px 以内で揃うことを検証する。
test('Managed transcript matches composer edges across viewport widths @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  const fixture = await installManagedScenario(page, testInfo);
  const pane = page.getByRole('region', { name: 'Managed conversation' });
  const message = pane
    .locator('[data-web-shell-message-row]')
    .filter({ hasText: 'Paragraph 0:' });
  const composer = pane.locator('[data-web-shell-composer]');
  await expect(message).toBeVisible();
  await expect(composer).toBeVisible();

  for (const width of [1000, 1116, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await expect
      .poll(async () => {
        const messageBox = await message.boundingBox();
        const composerBox = await composer.boundingBox();
        if (!messageBox || !composerBox) return Infinity;
        return Math.max(
          Math.abs(messageBox.x - composerBox.x),
          Math.abs(
            messageBox.x + messageBox.width - composerBox.x - composerBox.width,
          ),
        );
      })
      .toBeLessThanOrEqual(1);
  }
  expect(fixture.errors).toEqual([]);
});

// 【補足】長い会話の後に送信した時の進捗表示を検証する:
// 1. 送信直後に「Thinking / responding」と経過秒数の進捗が画面内に表示され、送信ボタンは「esc to cancel」（キャンセル）に変わる。
//    入力欄は編集可能なまま。
// 2. 思考（reasoning）・ツール呼び出し（read_file）・長い回答が届くたびに、最新のものが画面内に見える（自動追従スクロール）。
// 3. turn.completed で進捗表示が消える。送信は 1 件で、冪等キー（idempotencyKey）付き。
test('Managed progress stays visible through a long transcript and live thought/tool events @smoke', async ({
  page,
}, testInfo) => {
  const fixture = await installManagedScenario(page, testInfo);
  await expectScrollableTranscript(page);
  const composer = page
    .getByRole('region', { name: 'Managed conversation' })
    .locator('[data-web-shell-composer-editor] .cm-content');
  const send = page
    .getByRole('region', { name: 'Managed conversation' })
    .getByRole('button', { name: 'Send message', exact: true });
  await composer.fill('Inspect marker.txt');
  await send.click();
  await fixture.waitForCurrentStream();
  await expect(page.locator('[data-managed-progress]')).toContainText(
    'Thinking / responding',
  );
  await expect(page.locator('[data-managed-progress]')).toBeInViewport();
  await expect(composer).toHaveAttribute('contenteditable', 'true');
  await expect(
    page
      .getByRole('region', { name: 'Managed conversation' })
      .locator('[data-web-shell-composer-submit]'),
  ).toHaveAccessibleName('esc to cancel');
  await expect(
    page
      .getByRole('region', { name: 'Managed conversation' })
      .getByRole('button', { name: 'esc to cancel', exact: true }),
  ).toBeEnabled();
  await expect(page.locator('[data-managed-progress]')).toContainText(
    /[1-9]\d*s elapsed/,
  );

  await fixture.emit('item.reasoning.delta', {
    text: 'Checking the requested file.',
  });
  const list = page
    .getByRole('region', { name: 'Managed conversation' })
    .locator('[data-web-shell-message-list]');
  await expect(
    list.getByRole('button', { name: /^Thinking\b/ }),
  ).toBeInViewport();
  await fixture.emit('item.tool_call.updated', {
    toolCallId: 'read-marker',
    status: 'in_progress',
    toolName: 'read_file',
    input: { file_path: 'marker.txt' },
  });
  await expect(list.getByText('marker.txt', { exact: true })).toBeInViewport();
  await fixture.emit('item.tool_call.updated', {
    toolCallId: 'read-marker',
    toolName: 'read_file',
    status: 'completed',
    failed: false,
    output: 'marker contents',
  });
  await fixture.emit('item.output_text.delta', { text: `${LONG_ANSWER}\n\n` });
  await fixture.emit('item.output_text.delta', {
    text: 'Latest answer marker',
  });
  await expect(
    list.getByText('Latest answer marker', { exact: true }),
  ).toBeInViewport();
  await expectScrollableTranscript(page);
  await fixture.emit('turn.completed');
  await expect(page.locator('[data-managed-progress]')).toHaveCount(0);
  await expect(composer).toHaveAttribute('contenteditable', 'true');
  expect(fixture.prompts).toHaveLength(1);
  expect(fixture.prompts[0].key).toBeTruthy();
  expect(fixture.daemon.promptRequests()).toHaveLength(0);
  expect(fixture.errors).toEqual([]);
});

// 【補足】ツールの詳細はリロード後も、グループを展開しただけでは取得せず、個々のカードを開いた時に初めて
// /tool-details/get を 1 件ずつ要求することを検証する。詳細が保存されていないツール（item-old-read）は
// 「Output is unavailable for this tool call.」と表示する。大きな出力を一覧取得時に毎回送らないための遅延読み込み。
test('Managed tool details load only after expansion and remain readable after refresh @smoke', async ({
  page,
}, testInfo) => {
  const fixture = await installManagedScenario(page, testInfo);
  fixture.toolDetails.set('item-saved-read', {
    input: { file_path: '/tmp/example.diff' },
    output:
      'Hosted file tools require file_path relative to the saved Session working directory.',
    truncated: false,
  });
  fixture.toolDetails.set('item-saved-shell', {
    input: { command: "printf 'saved shell output'", directory: 'src' },
    output: 'saved shell output\nExit Code: 0',
    truncated: false,
  });
  await fixture.emit('item.tool_call.updated', {
    itemId: 'item-saved-read',
    toolCallId: 'saved-read',
    name: 'read_file',
    status: 'failed',
  });
  await fixture.emit('item.tool_call.updated', {
    itemId: 'item-saved-shell',
    toolCallId: 'saved-shell',
    name: 'run_shell_command',
    status: 'completed',
  });
  await fixture.emit('item.tool_call.updated', {
    itemId: 'item-old-read',
    toolCallId: 'old-read',
    name: 'read_file',
    status: 'failed',
  });
  await fixture.emit('turn.completed');
  await page.reload();
  const list = page
    .getByRole('region', { name: 'Managed conversation' })
    .locator('[data-web-shell-message-list]');
  const group = list.getByRole('button', {
    name: 'Ran 1 command Read files 2 times',
  });
  await expect(group).toBeVisible();
  expect(fixture.detailRequests).toEqual([]);
  await expect(list).not.toContainText('saved shell output');
  await group.click();
  expect(fixture.detailRequests).toEqual([]);
  const read = list.locator(
    '[data-transcript-tool-call-id="p1:item-saved-read"]',
  );
  const shell = list.locator(
    '[data-transcript-tool-call-id="p1:item-saved-shell"]',
  );
  const old = list.locator('[data-transcript-tool-call-id="p1:item-old-read"]');
  await read.getByRole('button').first().click();
  await expect(read).toContainText(
    'Hosted file tools require file_path relative',
  );
  expect(fixture.detailRequests).toEqual([
    { sessionId: SESSION_ID, itemId: 'item-saved-read' },
  ]);
  await shell.getByRole('button').first().click();
  await expect(shell).toContainText("printf 'saved shell output'");
  await expect(shell).toContainText('saved shell output\nExit Code: 0');
  expect(fixture.detailRequests).toEqual([
    { sessionId: SESSION_ID, itemId: 'item-saved-read' },
    { sessionId: SESSION_ID, itemId: 'item-saved-shell' },
  ]);
  await old.getByRole('button').first().click();
  await expect(old).toContainText('Output is unavailable for this tool call.');
  await expect.poll(() => fixture.detailRequests.length).toBe(3);
  await testInfo.attach('managed-tool-details', {
    body: await page.screenshot({ fullPage: true }),
    contentType: 'image/png',
  });
  expect(fixture.prompts).toHaveLength(0);
  expect(fixture.daemon.promptRequests()).toHaveLength(0);
  expect(fixture.errors).toEqual([]);
});

// 【補足】構造化シェル結果（shellResult）の 4 種類の結末（成功 / 終了コード 7 / タイムアウト / キャンセル）それぞれで、
// 共通の結果カードに状態・stdout・通知・「出力が切り詰められた」表示・実行ディレクトリ・出力ファイル・
// 終了コードまたはシグナル・エラー内容が出て、旧形式の表示テキスト（legacy display text）は使わないことを検証する。
for (const scenario of [
  { outcome: 'completed', exitCode: 0, signal: null, status: 'Succeeded' },
  {
    outcome: 'failed',
    exitCode: 7,
    signal: null,
    status: 'Exited with code 7',
  },
  { outcome: 'timed_out', exitCode: null, signal: 15, status: 'Timed out' },
  { outcome: 'cancelled', exitCode: null, signal: 15, status: 'Cancelled' },
] as const) {
  test(`Managed saved structured Shell ${scenario.outcome} uses the shared result card @smoke`, async ({
    page,
  }, testInfo) => {
    const fixture = await installManagedScenario(page, testInfo);
    fixture.toolDetails.set('item-structured-shell', {
      input: { command: 'synthetic command' },
      output: 'legacy display text',
      truncated: false,
      shellResult: {
        type: 'shell_result',
        version: 1,
        text: 'saved display text',
        output: 'structured stdout',
        directory: '/workspace/project',
        exitCode: scenario.exitCode,
        signal: scenario.signal,
        pid: 123,
        error: scenario.outcome === 'completed' ? null : 'saved failure',
        outcome: scenario.outcome,
        notices: ['saved notice'],
        truncated: true,
        outputFiles: ['/tmp/saved.log'],
      },
    });
    await fixture.emit('item.tool_call.updated', {
      itemId: 'item-structured-shell',
      toolCallId: 'structured-shell',
      name: 'run_shell_command',
      status: scenario.outcome === 'completed' ? 'completed' : 'failed',
    });
    await fixture.emit('turn.completed');
    await page.reload();
    expect(fixture.detailRequests).toEqual([]);
    await page.getByRole('button', { name: 'Shell', exact: true }).click();
    const shell = page.locator(
      '[data-transcript-tool-call-id="p1:item-structured-shell"]',
    );
    await expect(shell).toContainText(scenario.status);
    await expect(
      shell.getByText('structured stdout', { exact: true }),
    ).toBeVisible();
    await expect(
      shell.getByText('saved notice', { exact: true }),
    ).toBeVisible();
    await expect(shell).toContainText('Output preview truncated');
    await expect(shell).not.toContainText('legacy display text');
    await shell.getByText('Execution details', { exact: true }).click();
    await expect(
      shell.getByText('/workspace/project', { exact: true }),
    ).toBeVisible();
    await expect(
      shell.getByText('/tmp/saved.log', { exact: true }),
    ).toBeVisible();
    if (scenario.exitCode !== null) {
      await expect(
        shell
          .locator('dl')
          .getByText(String(scenario.exitCode), { exact: true }),
      ).toBeVisible();
    } else {
      await expect(shell).toContainText('Signal: 15');
    }
    if (scenario.outcome !== 'completed') {
      await expect(
        shell.getByText('saved failure', { exact: true }),
      ).toBeVisible();
    }
    expect(fixture.detailRequests).toEqual([
      { sessionId: SESSION_ID, itemId: 'item-structured-shell' },
    ]);
    expect(fixture.prompts).toHaveLength(0);
    expect(fixture.daemon.promptRequests()).toHaveLength(0);
    expect(fixture.errors).toEqual([]);
  });
}

// 【補足】出力が空文字として保存されたシェルは「No output」と表示し、「取得できない（unavailable）」とは区別すること、空の詳細リスト（dl）を出さないことを検証する。
test('Managed details distinguish saved empty output from unavailable output @smoke', async ({
  page,
}, testInfo) => {
  const fixture = await installManagedScenario(page, testInfo);
  fixture.toolDetails.set('item-empty-shell', {
    input: { command: 'true' },
    output: '',
    truncated: false,
  });
  await fixture.emit('item.tool_call.updated', {
    itemId: 'item-empty-shell',
    toolCallId: 'empty-shell',
    name: 'run_shell_command',
    status: 'completed',
  });
  await fixture.emit('turn.completed');
  await page.reload();
  await page.getByRole('button', { name: 'Shell', exact: true }).click();
  const shell = page.locator(
    '[data-transcript-tool-call-id="p1:item-empty-shell"]',
  );
  await expect(shell).toContainText('No output');
  await expect(shell).toContainText('true');
  await expect(shell).not.toContainText('Output is unavailable');
  await expect(shell.locator('dl:empty')).toHaveCount(0);
  expect(fixture.detailRequests).toEqual([
    { sessionId: SESSION_ID, itemId: 'item-empty-shell' },
  ]);
  expect(fixture.prompts).toHaveLength(0);
  expect(fixture.daemon.promptRequests()).toHaveLength(0);
  expect(fixture.errors).toEqual([]);
});

// 【補足】詳細の取得中にカードを折りたたむと、その要求を中断（abort → requestfailed）し、
// もう一度開くと新たに取得し直して表示することを検証する。手順:
// 1. 1 回目の /tool-details/get は pending が解決されるまで応答を保留する。
// 2. 開く → 要求 1 件 → すぐ閉じる → 要求が失敗（中断）として記録される。
// 3. finally で保留を解放（中断済みなので fulfill は失敗するが catch で無視）。
// 4. 再度開くと 2 回目の要求で詳細が表示される。
// `let release!: () => void` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
test('collapsing a Managed card cancels its pending detail read @smoke', async ({
  page,
}, testInfo) => {
  const fixture = await installManagedScenario(page, testInfo);
  await fixture.emit('item.tool_call.updated', {
    itemId: 'item-delayed-read',
    toolCallId: 'delayed-read',
    name: 'read_file',
    status: 'failed',
  });
  await fixture.emit('turn.completed');
  await page.reload();
  const failedReads: string[] = [];
  page.on('requestfailed', (request) => {
    if (new URL(request.url()).pathname.endsWith('/tool-details/get')) {
      failedReads.push(request.failure()?.errorText ?? 'request failed');
    }
  });
  let reads = 0;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    '**/api/agent/web-shell/v1/tool-details/get',
    async (route) => {
      reads += 1;
      const response = {
        status: 200,
        json: {
          input: { file_path: 'saved.txt' },
          output: 'saved detail after reopening',
          truncated: false,
        },
      };
      if (reads === 1) {
        await pending;
        await route.fulfill(response).catch(() => undefined);
        return;
      }
      await route.fulfill(response);
    },
  );
  const read = page.locator(
    '[data-transcript-tool-call-id="p1:item-delayed-read"]',
  );
  const header = page.getByRole('button', { name: 'ReadFile', exact: true });
  try {
    await header.click();
    await expect.poll(() => reads).toBe(1);
    await header.click();
    await expect(header).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(() => failedReads.length).toBe(1);
  } finally {
    release();
  }
  await expect(read).toHaveCount(0);
  await header.click();
  await expect(read).toContainText('saved detail after reopening');
  expect(reads).toBe(2);
  expect(fixture.prompts).toHaveLength(0);
  expect(fixture.daemon.promptRequests()).toHaveLength(0);
  expect(fixture.errors).toEqual([]);
});

// 【補足】キャンセルの流れを検証する:
// 1. 送信 → 「esc to cancel」でキャンセル要求（turnId p2）を送る → 進捗は「Cancelling」、送信ボタンは無効（入力欄は編集可）。
// 2. turn.cancelled が届いて初めて進捗が消え、同じセッションで次のメッセージを送れる。
// 3. 2 回の送信は別々の冪等キーを持ち、入力は input_text ブロックとして送られる。
test('Managed cancellation waits for settlement before continuing the same session @smoke', async ({
  page,
}, testInfo) => {
  const fixture = await installManagedScenario(page, testInfo);
  const composer = page
    .getByRole('region', { name: 'Managed conversation' })
    .locator('[data-web-shell-composer-editor] .cm-content');
  const send = page
    .getByRole('region', { name: 'Managed conversation' })
    .getByRole('button', { name: 'Send message', exact: true });
  await composer.fill('Turn to cancel');
  await send.click();
  await fixture.waitForCurrentStream();
  await page
    .getByRole('region', { name: 'Managed conversation' })
    .getByRole('button', { name: 'esc to cancel', exact: true })
    .click();
  await fixture.waitForCurrentStream();
  // waitForCurrentStream can pass on the still-running turn's stale cursor
  // while the cancel POST is still on the wire: poll the actual list.
  // waitForCurrentStream は、キャンセルの POST がまだ通信中でも、実行中ターンの古いカーソルで通ってしまうことがある。
  // そのため実際の記録リストをポーリングして確認する。
  await expect.poll(() => fixture.cancellations).toEqual([{ turnId: 'p2' }]);
  await expect(page.locator('[data-managed-progress]')).toContainText(
    'Cancelling',
  );
  await expect(composer).toHaveAttribute('contenteditable', 'true');
  await expect(
    page
      .getByRole('region', { name: 'Managed conversation' })
      .locator('[data-web-shell-composer-submit]'),
  ).toBeDisabled();
  await fixture.emit('turn.cancelled');
  await expect(page.locator('[data-managed-progress]')).toHaveCount(0);
  await expect(composer).toHaveAttribute('contenteditable', 'true');
  await composer.fill('Continue after cancellation');
  await send.click();
  await fixture.waitForCurrentStream();
  await fixture.emit('item.output_text.delta', {
    text: 'Continuation succeeded',
  });
  await fixture.emit('turn.completed');
  await expect(
    page.getByText('Continuation succeeded', { exact: true }),
  ).toBeInViewport();
  await expect(composer).toHaveAttribute('contenteditable', 'true');
  await expect(page).toHaveURL(new RegExp(`managedSession=${SESSION_ID}`));
  expect(fixture.prompts.map((request) => request.prompt)).toEqual([
    [{ type: 'input_text', text: 'Turn to cancel' }],
    [{ type: 'input_text', text: 'Continue after cancellation' }],
  ]);
  expect(new Set(fixture.prompts.map((request) => request.key)).size).toBe(2);
  expect(fixture.daemon.promptRequests()).toHaveLength(0);
  expect(fixture.errors).toEqual([]);
});

// 【補足】新規セッションの作成が恒久的に失敗する（500）場合に、エラーを表示して入力欄をロックしつつ、
// 「Discard this request」で要求を破棄すると、下書き（Fragile draft）が入力欄に戻り編集可能になること、
// 破棄しても再送（新しい冪等キーでの作成要求）は起きないことを検証する。
test('a permanently failing pending create exposes a discard path @smoke', async ({
  page,
}, testInfo) => {
  await installManagedScenario(page, testInfo);
  // Registered after the scenario's catch-all, so it wins for this path:
  // the create fails permanently and the pending prompt would otherwise
  // wedge the whole composer on an indefinite retry.
  // シナリオの全体ルート（catch-all）より後に登録しているので、このパスではこちらが優先される:
  // 作成が恒久的に失敗し、そのままだと保留中のプロンプトが無期限の再試行でコンポーザー全体を詰まらせてしまう。
  const attempts: string[] = [];
  await page.route(
    '**/api/agent/web-shell/v1/sessions/create',
    async (route) => {
      attempts.push(String(route.request().postDataJSON()?.idempotencyKey));
      await route.fulfill({
        status: 500,
        json: { error: { code: 'create_down', message: 'permanent failure' } },
      });
    },
  );

  await page.getByRole('button', { name: 'New session', exact: true }).click();
  const composer = page
    .getByRole('region', { name: 'Managed conversation' })
    .locator('[data-web-shell-composer-editor] .cm-content');
  await composer.fill('Fragile draft');
  await page
    .getByRole('region', { name: 'Managed conversation' })
    .getByRole('button', { name: 'Send message', exact: true })
    .click();

  await expect(
    page
      .locator('[data-web-shell-message-list] pre')
      .filter({ hasText: 'permanent failure' }),
  ).toBeVisible();
  await expect(composer).toHaveAttribute('contenteditable', 'false');

  // Retry alone cannot resolve a permanent failure, so the conversation also
  // offers Discard: it is the only way back to the single copy of the draft.
  // 再試行だけでは恒久的な失敗を解決できないので、会話には「破棄」も用意されている: 唯一残っている下書きの写しを取り戻す手段はこれしかない。
  await page.getByRole('button', { name: 'Discard this request' }).click();
  await expect(
    page
      .locator('[data-web-shell-message-list] pre')
      .filter({ hasText: 'permanent failure' }),
  ).toBeHidden();
  await expect(composer).toHaveAttribute('contenteditable', 'true');
  await expect(composer).toHaveText('Fragile draft');

  // Discard is quiet: no resubmission, no new idempotency key for the draft.
  // 破棄は静かに行う: 再送もしないし、下書きに新しい冪等キー（idempotency key）を発行することもない。
  expect(attempts).toHaveLength(1);
});
