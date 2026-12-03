// 【補足】このファイルの役割: Web Shell の「Managed（Java 製 managed-agent-server に接続するモード）」の
// 使い勝手を Playwright（ブラウザ自動操作の E2E テストフレームワーク）で検証する E2E テスト。
// - 実サーバーは起動せず、page.route() で `/api/agent/web-shell/v1/**` への HTTP リクエストを横取りし、
//   テスト内で作った偽レスポンス（モック）を返す。Java でいえば WireMock でバックエンドを差し替えるイメージ。
// - 画面は `/e2e/fixtures/managed-usability.html`（テスト用の HTML フィクスチャ）を開いて描画する。
// - 型 JavaAgentSession は ../components/managed/java-managed-agent-client.ts で定義された
//   セッション要約（サーバーが返す JSON の形）。`import type` は型だけを取り込み、実行時には消える。
// - タイトル末尾の `@smoke` はタグで、`--grep @smoke` のように絞り込み実行するために付けている。
import { expect, test } from '@playwright/test';
import type { JavaAgentSession } from '../components/managed/java-managed-agent-client';

// 【補足】デスクトップ幅（1280px）とモバイル幅（390px）の 2 通りで同じテストを生成する。
// for ループの中で test() を呼ぶと、幅ごとに別名のテストとして登録される（JUnit のパラメータ化テストに相当）。
// 新規セッション作成時に「選んだモデル・Workspace・最初の入力」がそのまま固定されて送信されることを検証する。
// 390px の場合だけ、最初の作成レスポンスをわざと失敗させ（loseResponse）、
// 「作成が未確認」状態からのリロード→同一リクエストの再送（冪等な再試行）も検証する。
for (const width of [1280, 390]) {
  test(`Managed native creation freezes model, Workspace and first input at ${width}px @smoke`, async ({
    page,
  }) => {
    // 【補足】モックサーバー側の状態。
    // - requests: /sessions/create に届いたリクエスト本文を記録（再送時に同一内容かを後で比較）
    // - summary: 作成後のセッション要約。作成前は undefined で、/sessions/query は空配列を返す
    // - laterInputs: 2 回目以降の入力（/turns/submit）の回数
    // - skillQueries / skillInput: スキル一覧の取得回数と、スキル付きで送られた入力内容
    // - loseResponse: true の間は作成レスポンスを通信失敗にする（モバイル幅のみ 1 回だけ）
    const requests: Record<string, unknown>[] = [];
    let summary: JavaAgentSession | undefined;
    let laterInputs = 0;
    let skillQueries = 0;
    let skillInput: unknown;
    let loseResponse = width === 390;
    // 【補足】選択肢として表示される 2 つの Workspace（作業領域）。
    // Project B だけ既定の作業ディレクトリ（defaultCwdRelative）が 'qwen-code' になっており、
    // 後でダイアログの初期値として表示されることを確認する。
    const workspaces = ['a', 'b'].map((id) => ({
      workspaceId: `ws-${id}`,
      displayName: `Project ${id.toUpperCase()}`,
      canCreateSession: true,
      state: 'active',
      defaultCwdRelative: id === 'b' ? 'qwen-code' : '.',
    }));
    // 【補足】ブラウザ内で捕捉されなかった JS 例外を集め、最後に空であることを確認する。
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    // 【補足】API モック本体。URL のパス末尾でエンドポイントを判定し、それぞれ偽の JSON を返す。
    // route.fulfill() は応答を返す、route.abort() は通信エラーを発生させる。
    // どれにも当てはまらないパスは 500 を返し、想定外の API 呼び出しがあれば画面上で失敗として表れる。
    await page.route('**/api/agent/web-shell/v1/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const body = request.postDataJSON();
      if (path.endsWith('/user-messages/query'))
        return route.fulfill({ json: { paused: false, messages: [] } });
      if (path.endsWith('/workspace-extensions/query'))
        return route.fulfill({ json: { supported: false, extensions: [] } });
      if (path.endsWith('/workspaces/worktrees/options'))
        return route.fulfill({
          json: {
            supported: true,
            baseCommit: 'a'.repeat(40),
            branches: ['main'],
            currentBranch: 'main',
          },
        });
      if (path.endsWith('/runtime-nodes/query'))
        return route.fulfill({ json: { supported: false, data: [] } });
      if (path.endsWith('/sessions/query'))
        return route.fulfill({
          json: { data: summary ? [summary] : [], hasMore: false },
        });
      if (path.endsWith('/workspaces/query'))
        return route.fulfill({
          json: {
            data: workspaces,
            hasMore: false,
            capabilities: { workspaceBinding: true },
          },
        });
      if (path.endsWith('/workspaces/get'))
        return route.fulfill({
          json: workspaces.find(
            (item) => item.workspaceId === body.workspaceId,
          ),
        });
      // 【補足】セッション作成。サーバー側ではセッションが作られた（summary を設定）うえで、
      // loseResponse が true なら応答だけを失わせる。これで「サーバーは受理したかもしれないが
      // クライアントは結果を知らない」状況を再現する。2 回目は replayed: true（同じ requestId の再送を
      // サーバーが重複として扱った）を返す。
      if (path.endsWith('/sessions/create')) {
        requests.push(body);
        summary = {
          sessionId: 'managed-ui-session',
          agentId: body.agentId,
          status: 'active',
          createdAt: 1,
          updatedAt: 1,
          lastSequence: 0,
          activeTurn: {
            sessionId: 'managed-ui-session',
            turnId: 'initial-turn',
            status: 'completed',
            submittedAt: 1,
          },
          workspace: { ...body.workspace, contextRevision: 1, state: 'ready' },
          capabilities: {
            actions: false,
            artifacts: false,
            tasks: false,
            workspaceTurns: true,
          },
        };
        if (loseResponse) {
          loseResponse = false;
          return route.abort('failed');
        }
        return route.fulfill({
          status: 202,
          json: {
            sessionId: summary.sessionId,
            turnId: 'initial-turn',
            status: 'accepted',
            replayed: requests.length > 1,
          },
        });
      }
      if (path.endsWith('/sessions/get'))
        return route.fulfill({ json: summary });
      if (path.endsWith('/transcript/query'))
        return route.fulfill({
          json: { items: [], events: [], lastSequence: 0, hasMore: false },
        });
      if (path.endsWith('/events/stream'))
        return route.fulfill({ contentType: 'text/event-stream', body: '' });
      // 【補足】セッションで使えるスキル（スラッシュコマンドとして挿入できる定型手順）の一覧。
      // 作成済みセッションの ID で問い合わせることを expect で確認している。
      if (path.endsWith('/session-skills/query')) {
        expect(body).toEqual({ sessionId: 'managed-ui-session' });
        skillQueries++;
        return route.fulfill({
          json: {
            skills: [
              {
                name: 'repository-review',
                description: 'Review using the pinned guide.',
              },
            ],
          },
        });
      }
      // 【補足】作成後の追加入力（1 ターン分の送信）。`summary!` の `!` は
      // 「ここでは undefined ではない」と TypeScript に伝える非 null アサーション。
      if (path.endsWith('/turns/submit')) {
        laterInputs++;
        skillInput = body.input;
        return route.fulfill({
          status: 202,
          json: {
            sessionId: summary!.sessionId,
            turnId: 'skill-turn',
            operationId: 'submit-skill-turn',
            admissionStage: 'java_durable',
            deliveryState: 'pending',
            status: 'accepted',
            replayed: false,
          },
        });
      }
      return route.fulfill({
        status: 500,
        json: { error: `Unexpected request: ${path}` },
      });
    });
    // 【補足】手順 1: 画面を開き、初期状態を確認する。
    // 作業ディレクトリ入力欄・「Relative directory」表示・会話領域の Refresh ボタンが
    // 最初から表に出ていない（余計な UI を出さない）ことを確認する。
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/e2e/fixtures/managed-usability.html');
    await expect(page.locator('[data-managed-standard-chat]')).toContainText(
      'Welcome to',
    );
    await expect(page.locator('#managed-workspace-cwd')).toHaveCount(0);
    await expect(
      page.getByText('Relative directory', { exact: false }),
    ).toHaveCount(0);
    await expect(
      page
        .getByRole('region', { name: 'Managed conversation' })
        .getByRole('button', { name: 'Refresh', exact: true }),
    ).toHaveCount(0);
    // 【補足】手順 2: Workspace に Project B、モデルに Model B を選ぶ。
    // モバイル幅ではモデル選択がボトムシート（画面下から出るパネル）になるため、Done で閉じる操作が追加で必要。
    await page.getByRole('button', { name: 'Workspace' }).click();
    await page.getByRole('menuitemradio', { name: 'Project B' }).click();
    await page.getByRole('button', { name: /^Select Model:/ }).click();
    await page.getByText('Model B', { exact: true }).last().click();
    if (width === 390) {
      const sheet = page.locator('[data-web-shell-model-sheet]');
      await expect(sheet).toBeVisible();
      await sheet.getByRole('button', { name: 'Done', exact: true }).click();
      await expect(sheet).toBeHidden();
    }
    // 【補足】手順 3: 入力欄（Composer）が画面内に収まり、十分な幅があることを確認してから入力する。
    // `.cm-content` は CodeMirror（入力欄に使っているエディタ部品）の編集領域。
    // Shift+Enter は送信せず改行する操作で、'!inspect' と 'x' の 2 行になることを確認する
    // （先頭 '!' でシェルモードに切り替わらないことの確認も兼ねる）。
    const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
    await expect(
      page.locator('[data-web-shell-composer-editor]'),
    ).toBeInViewport();
    expect(
      (await page.locator('[data-web-shell-composer-editor]').boundingBox())!
        .width,
    ).toBeGreaterThan(width === 1280 ? 500 : 220);
    await editor.fill('!inspect');
    await editor.press('Shift+Enter');
    await editor.press('x');
    await expect(editor.locator('.cm-line')).toHaveText(['!inspect', 'x']);
    // 【補足】手順 4: 作業ディレクトリのダイアログ。
    // (a) 初期値は Workspace の既定値 'qwen-code'、(b) 編集して cancel すると破棄され値が戻る、
    // (c) 'qwen-code/services/api' に変えて save すると保存される、の 3 点を確認する。
    // 保存後も入力中のテキストが消えていないことも確認する（ダイアログ操作で下書きを失わない）。
    await page.getByRole('button', { name: 'Workspace', exact: true }).click();
    await page
      .getByRole('menuitem', { name: 'Working directory', exact: true })
      .click();
    const directoryDialog = page.getByRole('dialog', {
      name: 'Working directory',
    });
    const directoryInput = directoryDialog.getByRole('textbox', {
      name: 'Directory relative to Workspace root',
    });
    await expect(directoryInput).toHaveValue('qwen-code');
    await directoryInput.fill('discarded');
    await directoryDialog
      .getByRole('button', { name: 'cancel', exact: true })
      .click();
    await page.getByRole('button', { name: 'Workspace', exact: true }).click();
    await page
      .getByRole('menuitem', { name: 'Working directory', exact: true })
      .click();
    await expect(directoryInput).toHaveValue('qwen-code');
    await directoryInput.fill('qwen-code/services/api');
    await directoryDialog
      .getByRole('button', { name: 'save', exact: true })
      .click();
    await expect(editor.locator('.cm-line')).toHaveText(['!inspect', 'x']);
    await expect(page.locator('#managed-workspace-cwd')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Shell mode' })).toHaveCount(
      0,
    );
    // 【補足】手順 5: Enter で送信 → セッション作成。
    // モバイル幅では 1 回目の応答が失われるので「Creation is unconfirmed（作成が未確認）」が出る。
    // リロードしても未確認状態が保持され、「Retry the same request」で同じ内容を再送できることを確認する。
    await editor.press('Enter');
    if (width === 390) {
      await expect(
        page.getByText('Creation is unconfirmed', { exact: false }),
      ).toBeVisible();
      await page.reload();
      await page
        .getByRole('button', { name: 'Retry the same request' })
        .click();
    }
    await expect(
      page.locator('[data-managed-workspace-binding]'),
    ).toContainText('ws-b');
    await expect(page.locator('[data-managed-model]')).toContainText('agent-b');
    // 【補足】手順 6: 作成リクエストの中身を検証する。選んだモデル（agent-b）、Workspace（ws-b）、
    // 保存した作業ディレクトリ、2 行の入力がすべて最初のリクエストに含まれていること。
    // 再送した場合は requestId 以外が完全に一致することを、分割代入で requestId を取り除いて比較する
    // （`{ requestId: _first, ...first }` は requestId を _first に、残りのプロパティを first に取り出す構文）。
    expect(requests).toHaveLength(width === 390 ? 2 : 1);
    expect(requests[0]).toMatchObject({
      agentId: 'agent-b',
      workspace: { workspaceId: 'ws-b', cwdRelative: 'qwen-code/services/api' },
      input: [{ type: 'input_text', text: '!inspect\nx' }],
    });
    if (width === 390) {
      const { requestId: _first, ...first } = requests[0];
      const { requestId: _second, ...second } = requests[1];
      expect(second).toEqual(first);
    }
    // 【補足】最初の入力は作成リクエストに同梱されるので、/turns/submit はまだ 0 回。
    // スキル一覧もメニューを開くまで取得しない（遅延取得）ことを確認する。
    expect(laterInputs).toBe(0);
    expect(skillQueries).toBe(0);
    // 【補足】手順 7: 「＋」メニューからスキルを選ぶと、入力の先頭に `/repository-review ` が挿入され、
    // Enter でそのテキストが /turns/submit に送られることを確認する。
    // expect.poll() は条件が満たされるまで値を繰り返し取得して待つ（非同期に届くリクエストの待機用）。
    await editor.fill('inspect the patch');
    await page.getByTestId('composer-add-menu-trigger').click();
    await page.getByTestId('composer-add-menu-skills').click();
    await page.getByTestId('composer-add-menu-skills-item').click();
    await expect(editor).toHaveText('/repository-review inspect the patch');
    expect(skillQueries).toBe(1);
    await editor.press('Enter');
    await expect
      .poll(() => skillInput)
      .toEqual([
        { type: 'input_text', text: '/repository-review inspect the patch' },
      ]);
    // 【補足】最後に、JS 例外が起きていないことと、横スクロールが発生していない
    // （ページ幅が画面幅に収まっている）ことを確認する。page.evaluate() はブラウザ内で関数を実行する。
    expect(errors).toEqual([]);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  });
}

// 【補足】作成リクエストの結果が分からないまま「ローカルでの確認を諦める（Abandon local confirmation）」を
// 選んだときの挙動を検証する。
// - サーバーは実はセッションを作っている（admitted）が、応答は通信失敗で返る。
// - UI は「同じ入力のセッションが既に存在・実行中かもしれない」「再送すると効果が重複しうる」と警告すべき。
// - Abandon を押すとセッション一覧を再取得し、サーバー側で作られていたセッションが一覧に現れること、
//   入力欄の下書きが残り再編集可能であることを確認する。
// held/release は Promise を使った「ゲート」: 応答を保留しておき、保留中は警告がまだ出ていないことを確認してから解放する。
test('abandoning an unconfirmed first input warns about execution and refreshes Sessions @smoke', async ({
  page,
}) => {
  let admitted: JavaAgentSession | undefined;
  const requests: Record<string, unknown>[] = [];
  const errors: string[] = [];
  const unexpected: string[] = [];
  let queries = 0;
  // 【補足】`let release!:` の `!` は「代入前に使わない」ことを TypeScript に保証する明確な代入アサーション。
  // 下の new Promise のコールバック内で resolve 関数が代入される。
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  page.on('pageerror', (error) => errors.push(error.message));
  const workspace = {
    workspaceId: 'ws-a',
    displayName: 'Project A',
    canCreateSession: true,
    state: 'active',
  };
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const body = route.request().postDataJSON();
    if (path.endsWith('/user-messages/query'))
      return route.fulfill({ json: { paused: false, messages: [] } });
    if (path.endsWith('/workspace-extensions/query'))
      return route.fulfill({ json: { supported: false, extensions: [] } });
    if (path.endsWith('/workspaces/worktrees/options'))
      return route.fulfill({
        json: {
          supported: true,
          baseCommit: 'a'.repeat(40),
          branches: ['main'],
          currentBranch: 'main',
        },
      });
    if (path.endsWith('/runtime-nodes/query'))
      return route.fulfill({ json: { supported: false, data: [] } });
    if (path.endsWith('/sessions/query')) {
      queries++;
      return route.fulfill({
        json: { data: admitted ? [admitted] : [], hasMore: false },
      });
    }
    if (path.endsWith('/workspaces/query'))
      return route.fulfill({
        json: {
          data: [workspace],
          hasMore: false,
          capabilities: { workspaceBinding: true },
        },
      });
    if (path.endsWith('/workspaces/get'))
      return route.fulfill({ json: workspace });
    if (path.endsWith('/sessions/create')) {
      requests.push(body);
      admitted = {
        sessionId: 'orphan-session',
        title: 'Possibly admitted task',
        agentId: body.agentId,
        status: 'active',
        createdAt: 1,
        updatedAt: 1,
        lastSequence: 0,
        workspace: { ...body.workspace, contextRevision: 1, state: 'ready' },
        capabilities: {
          actions: false,
          artifacts: false,
          tasks: false,
          workspaceTurns: true,
        },
      };
      await held;
      return route.abort('failed');
    }
    unexpected.push(path);
    return route.fulfill({
      status: 500,
      json: { error: `Unexpected request: ${path}` },
    });
  });
  await page.goto('/e2e/fixtures/managed-usability.html');
  await page.getByRole('button', { name: 'Workspace', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'Project A' }).click();
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.fill('Inspect README');
  await editor.press('Enter');
  // 【補足】作成リクエストがサーバーに届いて保留中の間は、まだ「未確認」表示や Abandon ボタンが
  // 出ていないこと（＝応答待ちを失敗と誤認しないこと）を確認する。finally で必ずゲートを解放し、
  // 途中で expect が失敗してもルートハンドラが永久に待ち続けないようにしている。
  await expect.poll(() => requests.length).toBe(1);
  try {
    await expect(
      page.getByText('Creation is unconfirmed', { exact: false }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: 'Abandon local confirmation' }),
    ).toHaveCount(0);
  } finally {
    release();
  }
  await expect(
    page.getByText(
      'A session with this input may already exist or be running.',
      { exact: false },
    ),
  ).toBeVisible();
  await expect(
    page.getByText('may repeat its effects', { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: /^Possibly admitted task\b/ }),
  ).toHaveCount(0);
  // 【補足】Abandon 前は一覧に出ていない → 押した後に /sessions/query が再実行され一覧に出る、を確認。
  // 作成リクエストは 1 回だけ（自動再送しない）で、想定外の API 呼び出しも無いこと。
  const before = queries;
  await page
    .getByRole('button', { name: 'Abandon local confirmation' })
    .click();
  await expect(
    page.getByRole('button', { name: /^Possibly admitted task\b/ }),
  ).toBeVisible();
  expect(queries).toBeGreaterThan(before);
  await expect(editor).toContainText('Inspect README');
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  expect(requests).toHaveLength(1);
  expect(unexpected).toEqual([]);
  expect(errors).toEqual([]);
});
