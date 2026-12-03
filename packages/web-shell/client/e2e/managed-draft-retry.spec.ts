// 【補足】このファイルの役割: Managed モード（Java の managed-agent-server をバックエンドにする
// ManagedAgentWebShell）で、送信結果が「未確認（unconfirmed）」になったメッセージの再試行（retry）と、
// 複数の会話（セッション）の下書きが混ざらないことを E2E 検証する。
// 「未確認」とは、サーバーが受け付けたか分からない状態（例: 503 unconfirmed）のこと。二重送信を避けるため
// 自動では再送せず、ユーザーが Retry / Discard を選ぶ。再試行では同じ idempotencyKey（冪等キー）を使い、
// サーバー側で同じ要求として扱わせる。
// 「owner（所有者）」= 未確認の要求を出した会話 A、「foreign（他者）」= それ以外の会話 B。
import { expect, test } from '@playwright/test';
import type { JavaAgentSession } from '../components/managed/java-managed-agent-client';

// 【補足】再試行をどこから実行するかの 3 パターン:
// - owner: 会話 A に戻って再試行する
// - foreign: 会話 B の通知から「Open the original conversation」で A へ移動して再試行する
// - restored-foreign: ページを再読み込みしてから B で同様に行う（状態の復元も確認）
// 流れ: B に下書き → A で送信（1 回目は 503 unconfirmed）→ エラー内の再試行リンク（Ctrl+Y）を押す
// → 2 回目は 202 accepted（replayed: true）。受理後は A のコンポーザーが空になり、
// B の下書きはそのまま残る。2 回目の要求が 1 回目と同じ input・idempotencyKey であることも確認する。
for (const retryFrom of ['owner', 'foreign', 'restored-foreign']) {
  test(`accepted retry from ${retryFrom} clears the remounted owning composer and preserves a foreign draft @smoke`, async ({
    page,
  }) => {
    const sessions: JavaAgentSession[] = ['a', 'b'].map((id) => ({
      sessionId: `session-${id}`,
      title: `Conversation ${id.toUpperCase()}`,
      agentId: 'agent-a',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      lastSequence: 0,
      capabilities: {
        actions: false,
        artifacts: false,
        tasks: false,
        workspaceTurns: false,
      },
    }));
    const requests: Record<string, unknown>[] = [];
    const unexpected: string[] = [];
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/api/agent/web-shell/v1/**', async (route) => {
      if (
        new URL(route.request().url()).pathname.endsWith('/runtime-nodes/query')
      )
        return route.fulfill({ json: { supported: false, data: [] } });
      const path = new URL(route.request().url()).pathname;
      const body = route.request().postDataJSON();
      if (path.endsWith('/user-messages/query'))
        return route.fulfill({ json: { paused: false, messages: [] } });
      if (path.endsWith('/sessions/query'))
        return route.fulfill({ json: { data: sessions, hasMore: false } });
      if (path.endsWith('/sessions/get'))
        return route.fulfill({
          json: sessions.find(
            (session) => session.sessionId === body.sessionId,
          ),
        });
      if (path.endsWith('/workspaces/query'))
        return route.fulfill({
          json: {
            data: [],
            hasMore: false,
            capabilities: { workspaceBinding: true },
          },
        });
      if (path.endsWith('/transcript/query'))
        return route.fulfill({
          json: { items: [], events: [], lastSequence: 0, hasMore: false },
        });
      if (path.endsWith('/events/stream'))
        return route.fulfill({ contentType: 'text/event-stream', body: '' });
      if (path.endsWith('/turns/submit')) {
        requests.push(body);
        return requests.length === 1
          ? route.fulfill({
              status: 503,
              json: {
                error: {
                  code: 'unconfirmed',
                  message: 'Unconfirmed admission',
                },
              },
            })
          : route.fulfill({
              status: 202,
              json: {
                sessionId: body.sessionId,
                turnId: 'accepted-turn',
                operationId: 'submit-accepted-turn',
                admissionStage: 'java_durable',
                deliveryState: 'pending',
                status: 'accepted',
                replayed: true,
              },
            });
      }
      unexpected.push(path);
      return route.fulfill({
        status: 500,
        json: { error: `Unexpected request: ${path}` },
      });
    });

    const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
    const send = page.getByRole('button', {
      name: 'Send message',
      exact: true,
    });
    const choose = async (name: string) => {
      await page
        .getByRole('button', { name: new RegExp(`^Conversation ${name}\\b`) })
        .click();
      await expect(editor).toBeVisible();
    };
    await page.goto('/e2e/fixtures/managed-usability.html');
    await choose('B');
    await editor.fill('Unrelated B draft');
    await choose('A');
    await editor.fill('  Accepted A input  ');
    await editor.press('Enter');
    // The failed send is an ordinary conversation error carrying the retry
    // link; there is no separate unconfirmed-request box beside the input.
    // 日本語
    // 失敗した送信は再試行リンク付きの通常の会話エラーとして表示される。入力欄の横に
    // 「未確認の要求」用の別ボックスは無い。
    const stream = page.locator('[data-web-shell-message-list]');
    await expect(
      stream.locator('pre').filter({ hasText: 'Unconfirmed admission' }),
    ).toBeVisible();
    const retry = stream.getByRole('button', { name: /Ctrl\+Y/ });
    await expect(retry).toBeVisible();
    await choose('B');
    await expect(editor).toContainText('Unrelated B draft');
    if (retryFrom === 'restored-foreign') {
      await page.reload();
      await choose('B');
      await expect(editor).toContainText('Unrelated B draft');
    }
    if (retryFrom === 'owner') {
      await choose('A');
      await expect(editor).toContainText('Accepted A input');
    } else {
      // Exercise the redirect entry; the same banner also offers Retry and
      // Discard, covered by the test below.
      // 日本語
      // リダイレクト（元の会話へ移動）の入口を試す。同じバナーには Retry と Discard もあり、
      // それらは下のテストで確認する。
      await page
        .getByRole('button', { name: 'Open the original conversation' })
        .click();
    }

    await retry.click();

    await expect(
      page.getByRole('button', { name: /^Conversation A\b/ }),
    ).toHaveAttribute('aria-current', 'page');
    await expect(editor).toHaveAttribute('contenteditable', 'true');
    await expect(editor).not.toContainText('Accepted A input');
    await expect(send).toBeDisabled();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({
      sessionId: 'session-a',
      input: requests[0].input,
      idempotencyKey: requests[0].idempotencyKey,
    });
    await editor.press('Enter');
    await choose('B');
    await expect(editor).toContainText('Unrelated B draft');
    expect(requests).toHaveLength(2);
    expect(unexpected).toEqual([]);
    expect(errors).toEqual([]);
  });
}

// 【補足】会話 A に未確認の要求があるとき、会話 B（foreign）では:
// - 「Another conversation has an unconfirmed request」の通知と、Retry / Discard / 元の会話を開く ボタンが出る
// - 下書きの編集はできるが送信だけは無効（Enter でも送信されない）
// - 幅 480px で通知とボタンが縦に積まれ、ボタンが画面からはみ出さない
// - Discard を押すと A へ移動して A の下書きが戻り、B で編集した下書きも失われない
// ことを検証する。/turns/submit は常に 503 unconfirmed を返す設定。
test('a foreign pending keeps its composer editable and resolves through its owner @smoke', async ({
  page,
}) => {
  const sessions: JavaAgentSession[] = ['a', 'b'].map((id) => ({
    sessionId: `session-${id}`,
    title: `Conversation ${id.toUpperCase()}`,
    agentId: 'agent-a',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    lastSequence: 0,
    capabilities: {
      actions: false,
      artifacts: false,
      tasks: false,
      workspaceTurns: false,
    },
  }));
  const requests: Record<string, unknown>[] = [];
  const unexpected: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    if (
      new URL(route.request().url()).pathname.endsWith('/runtime-nodes/query')
    )
      return route.fulfill({ json: { supported: false, data: [] } });
    const path = new URL(route.request().url()).pathname;
    const body = route.request().postDataJSON();
    if (path.endsWith('/user-messages/query'))
      return route.fulfill({ json: { paused: false, messages: [] } });
    if (path.endsWith('/sessions/query'))
      return route.fulfill({ json: { data: sessions, hasMore: false } });
    if (path.endsWith('/sessions/get'))
      return route.fulfill({
        json: sessions.find((session) => session.sessionId === body.sessionId),
      });
    if (path.endsWith('/workspaces/query'))
      return route.fulfill({
        json: {
          data: [],
          hasMore: false,
          capabilities: { workspaceBinding: true },
        },
      });
    if (path.endsWith('/transcript/query'))
      return route.fulfill({
        json: { items: [], events: [], lastSequence: 0, hasMore: false },
      });
    if (path.endsWith('/events/stream'))
      return route.fulfill({ contentType: 'text/event-stream', body: '' });
    if (path.endsWith('/turns/submit')) {
      requests.push(body);
      return route.fulfill({
        status: 503,
        json: {
          error: { code: 'unconfirmed', message: 'Unconfirmed admission' },
        },
      });
    }
    unexpected.push(path);
    return route.fulfill({
      status: 500,
      json: { error: `Unexpected request: ${path}` },
    });
  });

  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  const send = page.getByRole('button', {
    name: 'Send message',
    exact: true,
  });
  const choose = async (name: string) => {
    await page
      .getByRole('button', { name: new RegExp(`^Conversation ${name}\\b`) })
      .click();
    await expect(editor).toBeVisible();
  };

  // The foreign-pending banner only restacks below the 640px breakpoint, so
  // pin a narrow composer instead of the 1280px default this suite inherits.
  // 日本語
  // 他会話の保留バナーは 640px のブレークポイント未満でしか縦に積み直さないので、このスイートが
  // 継承する既定の 1280px ではなく、狭いコンポーザー幅に固定する。
  await page.setViewportSize({ width: 480, height: 800 });
  await page.goto('/e2e/fixtures/managed-usability.html');
  await choose('B');
  await editor.fill('Unrelated B draft');
  await choose('A');
  await editor.fill('For session A only');
  await editor.press('Enter');
  await expect(
    page
      .locator('[data-web-shell-message-list] pre')
      .filter({ hasText: 'Unconfirmed admission' }),
  ).toBeVisible();

  await choose('B');
  const foreignNotice = page.getByText(
    'Another conversation has an unconfirmed request',
    { exact: false },
  );
  await expect(foreignNotice).toBeVisible();
  // The record belongs to A: B keeps composing but cannot send, and offers
  // the same escapes instead of forcing a navigation to find them.
  // 日本語
  // この記録は A のもの: B は入力を続けられるが送信はできず、同じ逃げ道（Retry/Discard/移動）を
  // その場で提示する（探すために画面移動を強いない）。
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await expect(send).toBeDisabled();
  await editor.fill('Unrelated B draft, edited');
  await expect(editor).toContainText('Unrelated B draft, edited');
  const actions = [
    'Retry the same request',
    'Discard this request',
    'Open the original conversation',
  ].map((name) => page.getByRole('button', { name }));
  for (const action of actions) {
    await expect(action).toBeVisible();
    await expect(action).toBeEnabled();
    // Narrow composers stack the notice above the action row; a one-row
    // layout would push these buttons past the viewport edge.
    // 日本語
    // 狭いコンポーザーでは通知をボタン行の上に積む。1 行のレイアウトだとボタンが画面の端からはみ出す。
    const box = (await action.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(480);
  }
  await expect
    .poll(async () => {
      const noticeBox = (await foreignNotice.boundingBox())!;
      const actionBox = (await actions[0].boundingBox())!;
      return actionBox.y - (noticeBox.y + noticeBox.height);
    })
    .toBeGreaterThan(0);

  // Only submission is gated: Enter reaches no submit and keeps the draft.
  // The unit harness swallows `submitDisabled`, so this is the only level
  // where a regression in the composer's submit guard turns red.
  // 日本語
  // 止めるのは送信だけ: Enter を押しても送信に届かず、下書きは残る。
  // ユニットテストのハーネスは `submitDisabled` を握りつぶすので、コンポーザーの送信ガードの
  // 退行（regression）が赤（失敗）になるのはこのレベル（E2E）だけ。
  await editor.focus();
  await editor.press('Enter');
  await expect.poll(() => requests.length).toBe(1);
  await expect(editor).toHaveText('Unrelated B draft, edited');
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await expect(send).toBeDisabled();

  // Discard resolves in the owner, restoring the draft that only A can hold.
  // 日本語
  // Discard は所有者（A）側で解決され、A だけが保持できる下書きを復元する。
  await page.getByRole('button', { name: 'Discard this request' }).click();
  await expect(
    page.getByRole('button', { name: /^Conversation A\b/ }),
  ).toHaveAttribute('aria-current', 'page');
  await expect(editor).toContainText('For session A only');
  await expect(foreignNotice).toHaveCount(0);
  await choose('B');
  // The edit made before Discard must survive it: asserting the pre-edit
  // draft would pass even if Discard rolled the foreign composer back.
  // 日本語
  // Discard 前に行った編集は Discard 後も残っていなければならない。編集前の下書きで検証すると、
  // Discard が他会話のコンポーザーを巻き戻してしまった場合でも合格してしまう。
  await expect(editor).toHaveText('Unrelated B draft, edited');

  expect(requests).toHaveLength(1);
  expect(unexpected).toEqual([]);
  expect(errors).toEqual([]);
});
