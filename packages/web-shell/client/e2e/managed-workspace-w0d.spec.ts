// 【補足】このファイルの役割: Managed モードの Workspace バインディング（W0D 段階）を、
// 本物の Java（Spring）サーバーと SQL データベースに対して検証する結合寄りの E2E テスト。
// - 他の多くの e2e テストと違い、API はモックせず route.fetch() で実サーバーへ中継する（プロキシ方式）。
// - 実サーバーは packages/managed-agent-server/verification/.../browserfixture/WorkspaceBrowserFixtureMain.java
//   を別途起動し、その URL を環境変数 W0D_SPRING_URL に設定する必要がある。未設定ならテスト全体をスキップする。
// - 画面は /e2e/fixtures/managed-workspace-w0d.html（同名 .tsx がフィクスチャ本体）。
import { expect, test } from '@playwright/test';

// 【補足】process.env['...'] は Java の System.getenv() に相当。未設定なら undefined。
const springUrl = process.env['W0D_SPRING_URL'];

// 【補足】ファイル直下で test.skip(条件, 理由) を呼ぶと、このファイル内の全テストが条件付きでスキップされる。
test.skip(
  !springUrl,
  'Start WorkspaceBrowserFixtureMain and set W0D_SPRING_URL',
);

// 【補足】デスクトップ幅とモバイル幅で「空のセッション（最初の入力なし）」を作成し、
// 選んだ Workspace と相対ディレクトリがサーバー側で正規化・固定されることを確認する。
// モバイル幅では作成応答をわざと失わせ、リロード後の再送が同じセッションに収束する（重複作成されない）ことも見る。
test('creates a fixed empty Session against Spring and SQL at desktop and mobile widths', async ({
  page,
}) => {
  // 【補足】dropNextCreate: true なら次の作成応答をクライアントに返さず通信失敗にする。
  // createRequests: ブラウザが送った作成リクエスト本文、createdIds: サーバーが返した sessionId の記録。
  let dropNextCreate = false;
  const createRequests: unknown[] = [];
  const createdIds: string[] = [];
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    // 【補足】SSE（Server-Sent Events）のイベントストリームは長時間つながり続けるため、
    // 中継せずに空のストリームを即座に返してテストを単純化している。
    if (path.endsWith('/events/stream')) {
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: '',
      });
      return;
    }
    if (path.endsWith('/sessions/create')) {
      createRequests.push(route.request().postDataJSON());
    }
    // 【補足】それ以外のリクエストはパスだけを引き継いで実サーバー（springUrl）へ転送する。
    // `springUrl!` の `!` は、上の test.skip により undefined ではないことを TypeScript に伝える。
    const response = await route.fetch({
      url: new URL(path, springUrl!).toString(),
    });
    // 【補足】作成はサーバー側で実際に行われたあとで応答だけを捨てる。
    // これで「サーバーは作ったがブラウザは結果を知らない」状況を本物の DB 上で再現する。
    if (path.endsWith('/sessions/create')) {
      const admission = await response.json();
      createdIds.push(admission.sessionId as string);
      if (dropNextCreate) {
        dropNextCreate = false;
        await route.abort('failed');
        return;
      }
    }
    await route.fulfill({ response });
  });

  for (const size of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    // 【補足】手順: (1) Workspace の選択肢で、権限のない Workspace は無効表示、非表示指定のものは出ないことを確認
    // (2) 相対ディレクトリに 'services/./api' を入力（サーバー側で 'services/api' に正規化されるはず）
    // (3) 作成ボタンを押す（モバイル幅は応答喪失 → リロード → 同一リクエスト再送）
    // (4) バインディング表示に正規化後のパスと既定 Workspace ID が出ることを確認
    await page.setViewportSize(size);
    await page.goto('/e2e/fixtures/managed-workspace-w0d.html');
    await expect(
      page.getByRole('button', { name: 'Create session' }),
    ).toBeEnabled();
    await page.getByRole('combobox', { name: 'Workspace' }).click();
    await expect(
      page.getByRole('option', { name: /Restricted Workspace/ }),
    ).toBeDisabled();
    await expect(
      page.getByRole('option', { name: /Hidden Workspace/ }),
    ).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.getByLabel('Relative directory').fill('services/./api');
    if (size.width === 390) dropNextCreate = true;
    await page.getByRole('button', { name: 'Create session' }).click();
    if (size.width === 390) {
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
    ).toContainText('services/api');
    await expect(
      page.locator('[data-managed-workspace-binding]'),
    ).toContainText('ws-default');
    if (size.width === 390) {
      // requestId is trace-only, so a retry carries a fresh one.
      // requestId は追跡（トレース）用にすぎないため、再送時は新しい値になる。
      // 【補足】createRequests は [0]=デスクトップ幅、[1]=モバイル幅の 1 回目、[2]=再送。
      // 再送は requestId 以外が 1 回目と同一で、サーバーが返す sessionId も同じ（＝重複作成されない）ことを確認する。
      // 重複判定は requestId ではなく別のキー（本文中の冪等キー等）で行われている【推測】。
      expect(createRequests[2]).toEqual({
        ...(createRequests[1] as Record<string, unknown>),
        requestId: expect.stringMatching(/^managed_/),
      });
      expect(createdIds[2]).toBe(createdIds[1]);
    }
    // 【補足】空セッションなのでターンは実行されておらず、進行表示・送信・キャンセルボタンが無いこと。
    await expect(page.locator('[data-managed-progress]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Send' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Cancel turn' })).toHaveCount(
      0,
    );
  }
  // 【補足】終了時にルート（横取り設定）を解除する。処理中の中継があってもエラーにしない。
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});
