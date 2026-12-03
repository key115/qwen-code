import { expect, test, type Locator } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 送信済みのユーザーメッセージを「Edit message」で編集するときの
// インライン編集欄（テキストエリア + Send / cancel ボタン）が、画面幅を変えても吹き出し（bubble）や
// 画面からはみ出さないことを検証する Playwright E2E テスト（レイアウトの回帰テスト）。

const SIDEBAR_WIDTH_STORAGE_KEY = 'qwen-code-web-shell-sidebar-width';
const EDITOR_PREFERRED_WIDTH = 420;
// The `60vw` arm of the editor's `width: min(420px, 60vw)`.
// 編集欄の CSS `width: min(420px, 60vw)` のうち `60vw`（画面幅の 60%）側の係数。
const EDITOR_VIEWPORT_FRACTION = 0.6;

// 【補足】吹き出しが画面外にはみ出した量と、中のテキストエリア・ボタンが吹き出しからはみ出した量の
// 最大値（px）をブラウザ内で計算し、1px 以下になるまで待つ。はみ出しが無ければ値は 0 以下になる。
async function expectEditorInsideBubble(bubble: Locator, width: number) {
  await expect
    .poll(
      () =>
        bubble.evaluate((element) => {
          const bubbleRect = element.getBoundingClientRect();
          return Math.max(
            -bubbleRect.left,
            bubbleRect.right - window.innerWidth,
            ...Array.from(element.querySelectorAll('textarea, button')).flatMap(
              (control) => {
                const rect = control.getBoundingClientRect();
                return [
                  bubbleRect.left - rect.left,
                  rect.right - bubbleRect.right,
                ];
              },
            ),
          );
        }),
      { message: `px of editor/viewport overflow at ${width}px viewport` },
    )
    .toBeLessThanOrEqual(1);
}

// 【補足】手順: 1 ターン分の会話を表示 → メッセージ操作メニューから「Edit message」→ 文字を入力 →
// 画面幅を 800 / 390 / 1440px と変えながら、入力内容が保たれ、編集欄が吹き出し内に収まり、
// 想定どおりの幅になり、Send が押せることを確認 → cancel で元の文面に戻ることを確認する。
test('message editor stays inside its bubble while resizing @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 850 });
  // Pin the sidebar to its default width: the 800px step only exercises the
  // shrink-to-fit clamp while the sidebar leaves the bubble narrower than
  // the editor's preferred width.
  //
  // 日本語
  // サイドバーを既定幅に固定する。800px のステップで「縮めて収める（shrink-to-fit）」制限が
  // 働くのは、サイドバーのせいで吹き出しが編集欄の希望幅より狭くなっている場合だけだからである。
  await page.addInitScript(
    ([key, value]) => {
      window.localStorage.setItem(key, value);
    },
    [SIDEBAR_WIDTH_STORAGE_KEY, '260'] as const,
  );
  const original =
    'Where is this view saved, and is it automatically cleaned up?';
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent(original, { id: 1 }),
      assistantTextEvent('The view is saved in your workspace.', { id: 2 }),
      turnCompleteEvent('prompt-edit-layout', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}?lang=en`);
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await page
    .getByRole('button', { name: 'More message actions', exact: true })
    .hover();
  await page
    .getByRole('menuitem', { name: 'Edit message', exact: true })
    .click();
  const bubble = page.locator('[data-web-shell-user-bubble]');
  const editor = bubble.getByRole('textbox', { name: 'Edit message' });
  await editor.fill('Updated question');

  // Each step carries the width oracle for its own viewport, so retuning the
  // sweep moves the guards with it instead of orphaning bare-literal checks.
  //
  // 日本語
  // 各ステップは、その画面幅での「期待される幅」の判定（オラクル）を一緒に持つ。こうしておけば
  // 幅の組み合わせを調整したときに判定も一緒に動き、数値をベタ書きしたチェックが取り残されない。
  const measureEditorWidth = () =>
    editor.evaluate((el) => el.getBoundingClientRect().width);
  const widthSteps: ReadonlyArray<{
    viewport: number;
    expectEditorWidth: (viewport: number) => Promise<void>;
  }> = [
    {
      // Sidebar pinned inline: the bubble content box is narrower than the
      // editor's preferred width here, so the shrink-to-fit clamp must
      // engage; otherwise the containment poll would pass vacuously.
      //
      // 日本語
      // サイドバーが横に並んで表示される状態。ここでは吹き出しの内容幅が編集欄の希望幅より狭いので、
      // 縮めて収める制限が必ず働くはずである。そうでなければ、はみ出しチェックは
      // 何も検証しないまま通ってしまう（vacuous pass）。
      viewport: 800,
      expectEditorWidth: () =>
        expect.poll(measureEditorWidth).toBeLessThan(EDITOR_PREFERRED_WIDTH),
    },
    {
      // Sidebar out of layout: only the 60vw arm of the editor's
      // `width: min(420px, 60vw)` sets the width at this viewport.
      //
      // 日本語
      // サイドバーはレイアウトから外れている（モバイル幅）。この画面幅では、編集欄の
      // `width: min(420px, 60vw)` のうち 60vw 側だけが幅を決める。
      // 【補足】toBeCloseTo(x, -1) は精度 -1 桁＝おおよそ ±5px の誤差を許容する比較。
      viewport: 390,
      expectEditorWidth: (viewport) =>
        expect
          .poll(measureEditorWidth)
          .toBeCloseTo(viewport * EDITOR_VIEWPORT_FRACTION, -1),
    },
    {
      viewport: 1440,
      expectEditorWidth: () =>
        expect(editor).toHaveCSS('width', `${EDITOR_PREFERRED_WIDTH}px`),
    },
  ];

  // 【補足】test.step() はレポート上でステップ名ごとに結果を分けて表示するための区切り。
  for (const step of widthSteps) {
    await test.step(`viewport ${step.viewport}px`, async () => {
      await page.setViewportSize({ width: step.viewport, height: 850 });
      await expect(editor).toHaveValue('Updated question');
      await expectEditorInsideBubble(bubble, step.viewport);
      await step.expectEditorWidth(step.viewport);
      await expect(
        bubble.getByRole('button', { name: 'Send', exact: true }),
      ).toBeEnabled();
    });
  }

  await bubble.getByRole('button', { name: 'cancel', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(bubble).toHaveText(original);
});
