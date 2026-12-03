// 【補足】このファイルの役割: Managed モード（Java の managed-agent-server をバックエンドにする
// ManagedAgentWebShell）で、「コンテキスト圧縮（context compression）」の操作がページ再読み込みを
// またいで継続されることを E2E 検証する。コンテキスト圧縮とは、会話履歴を要約して LLM に渡す
// トークン数を減らし、コンテキストウィンドウの上限に達しないようにする処理。
// 画面は fixtures/managed-usability.html、API は page.route() で偽装する。
import { expect, test } from '@playwright/test';
import type { JavaAgentSession } from '../components/managed/java-managed-agent-client';

// 【補足】デスクトップ幅（1280px）とスマホ幅（390px）の 2 通りで同じ流れを検証する:
// 1. 下書きを入力し、コンテキスト使用量リングのポップオーバーから「Compress context」を押す
// 2. 圧縮中は「Compressing…」が表示され、エディターが編集不可（contenteditable=false）になる
// 3. 送信内容に expectedCompactionRevision（現在の圧縮リビジョン）と idempotencyKey
//    （二重実行を防ぐための冪等キー）が含まれる
// 4. ページを再読み込みしても、セッション情報の contextCompressionOperationId から実行中の操作を
//    見つけて /operations/query でポーリングし、編集不可のまま待つ（圧縮を再送しない）
// 5. complete=true にすると完了を検知してエディターが編集可能に戻り、下書きも残っている
// 6. 圧縮後は使用量が未観測になり、次のターンで観測される旨が表示される
// 圧縮中にターン送信が来たら 409 session_context_busy を返す設定だが、送信されない（turns が空）ことも確認する。
for (const width of [1280, 390]) {
  test(`Managed context compression resumes after refresh at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    let complete = false;
    let queries = 0;
    const submissions: Record<string, unknown>[] = [];
    const turns: unknown[] = [];
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const workspace = {
      workspaceId: 'ws',
      displayName: 'Project',
      state: 'active',
      canCreateSession: true,
    };
    // 【補足】session() と operation() は呼ぶたびに complete / submissions の現在値から応答を組み立てる関数。
    // テストの途中で complete を true にするだけで、以後の API 応答が「圧縮完了」に切り替わる。
    const session = (): JavaAgentSession => ({
      sessionId: 'compression-session',
      agentId: 'agent-a',
      title: 'Compression session',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      lastSequence: 10,
      workspace: {
        workspaceId: 'ws',
        cwdRelative: '.',
        contextRevision: 1,
        state: 'ready',
      },
      compactionRevision: complete ? 25 : 0,
      ...(submissions.length && !complete
        ? { contextCompressionOperationId: 'compression-op' }
        : {}),
      modelContext: complete
        ? undefined
        : {
            modelId: 'model-a',
            inputTokens: 4000,
            contextWindowSize: 10000,
            observedAt: 1,
          },
      capabilities: {
        workspaceTurns: true,
        contextCompression: true,
        actions: false,
        artifacts: false,
        tasks: false,
      },
    });
    const operation = () => ({
      sessionId: 'compression-session',
      operationId: 'compression-op',
      type: 'context_compression',
      status: complete ? 'completed' : 'running',
      expectedCompactionRevision: 0,
      replayed: false,
      ...(complete ? { compactionRevision: 25, outcome: 'compressed' } : {}),
    });
    await page.route('**/api/agent/web-shell/v1/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      const body = route.request().postDataJSON();
      if (path.endsWith('/user-messages/query'))
        return route.fulfill({ json: { paused: false, messages: [] } });
      if (path.endsWith('/runtime-nodes/query'))
        return route.fulfill({ json: { supported: false, data: [] } });
      if (path.endsWith('/sessions/query'))
        return route.fulfill({ json: { data: [session()], hasMore: false } });
      if (path.endsWith('/sessions/get'))
        return route.fulfill({ json: session() });
      if (path.endsWith('/workspaces/query'))
        return route.fulfill({ json: { data: [workspace], hasMore: false } });
      if (path.endsWith('/workspaces/get'))
        return route.fulfill({ json: workspace });
      if (path.endsWith('/transcript/query'))
        return route.fulfill({
          json: { items: [], events: [], lastSequence: 10, hasMore: false },
        });
      if (path.endsWith('/events/stream'))
        return route.fulfill({ contentType: 'text/event-stream', body: '' });
      if (path.endsWith('/sessions/compress')) {
        submissions.push(body);
        return route.fulfill({ status: 202, json: operation() });
      }
      if (path.endsWith('/operations/query')) {
        queries++;
        expect(body).toEqual({
          sessionId: 'compression-session',
          operationId: 'compression-op',
        });
        return route.fulfill({ json: operation() });
      }
      if (path.endsWith('/turns/submit')) {
        turns.push(body);
        return route.fulfill({
          status: 409,
          json: { error: { code: 'session_context_busy' } },
        });
      }
      return route.fulfill({
        status: 500,
        json: { error: `Unexpected request: ${path}` },
      });
    });
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      '/e2e/fixtures/managed-usability.html?session=compression-session',
    );
    const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
    await expect(editor).toBeVisible();
    await editor.fill('Keep this draft');
    const ring = page.locator('[data-web-shell-context-usage]');
    await ring.focus();
    await ring.press('ArrowDown');
    const popover = page.locator('[data-web-shell-context-popover]');
    await popover
      .getByRole('button', { name: 'Compress context', exact: true })
      .click();
    await expect(
      page.getByText('Compressing…', { exact: true }).first(),
    ).toBeVisible();
    await expect(editor).toHaveAttribute('contenteditable', 'false');
    expect(submissions).toHaveLength(1);
    expect(submissions[0]).toMatchObject({
      sessionId: 'compression-session',
      expectedCompactionRevision: 0,
      idempotencyKey: expect.any(String),
    });
    await page.reload();
    await expect.poll(() => queries).toBeGreaterThan(0);
    await expect(editor).toHaveAttribute('contenteditable', 'false');
    expect(submissions).toHaveLength(1);
    complete = true;
    await expect(editor).toHaveAttribute('contenteditable', 'true');
    await expect(editor).toHaveText('Keep this draft');
    await ring.focus();
    await ring.press('ArrowDown');
    await expect(popover).toContainText('Context usage has not been observed');
    await expect(popover).toContainText(
      'Compression completed. Context usage will be observed on the next turn.',
    );
    await expect(
      popover.getByRole('button', { name: 'Compress context', exact: true }),
    ).toBeEnabled();
    expect(submissions).toHaveLength(1);
    expect(turns).toEqual([]);
    expect(errors).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath('compression-completed.png'),
      animations: 'disabled',
    });
  });
}
