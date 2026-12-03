import { expect, test } from '@playwright/test';
import { setupConversationSearch } from './utils/conversationSearchScenario';

// 【補足】このファイルの役割: web-shell を「ホストアプリに埋め込まれた部品」として使うとき、
// ホスト側から特定メッセージ（recordId）へジャンプさせる外部ナビゲーション API
// （message-navigation-harness.tsx が window に公開する navigateSyntheticMessage /
// openSyntheticOverview）の Playwright E2E テスト。
// セッションデータは utils/conversationSearchScenario.ts の setupConversationSearch() が
// モックデーモン上に用意する（実デーモンや LLM には接続しない）。
// 検証の柱: (1) 初期表示に無い古い履歴のメッセージへもジャンプでき、入力中の下書きを壊さない
// (2) 存在しない recordId は not_found を返す (3) チャットが別パネルで隠れているときは
// not_ready を返し、開いていた会話内検索ダイアログも閉じる。

// 【補足】テーマ（light/dark）× 言語と画面幅（英語・デスクトップ幅 1440 / 中国語・スマホ幅 390）の
// 組み合わせごとに test を動的に生成している。Playwright では for ループ内で test() を呼ぶと、
// その数だけ独立したテストケースとして登録される（JUnit の @ParameterizedTest に近い）。
// `as const` はタプルの要素をリテラル型として固定し、[language, width] の分割代入で型が保たれるようにする。
for (const theme of ['light', 'dark']) {
  for (const [language, width] of [
    ['en', 1440],
    ['zh-CN', 390],
  ] as const) {
    test(`external record navigation with hidden timeline ${theme} ${language} ${width}`, async ({
      page,
      baseURL,
    }) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await setupConversationSearch(page, baseURL, {
        history: true,
        externalNavigation: true,
        theme,
        language,
      });
      // 【補足】外部ナビゲーションモード（タイムライン非表示）では、ターン移動 UI と
      // 「この会話を検索」ボタンが描画されないことを先に確認する。ホスト側が独自のナビゲーションを
      // 持つ前提なので、web-shell 内蔵の UI と二重にならないようにするため。
      await expect(page.locator('[data-global-turn-navigation]')).toHaveCount(
        0,
      );
      await expect(
        page.getByRole('button', {
          name: /Search this conversation|搜索当前会话/,
          exact: true,
        }),
      ).toHaveCount(0);
      const editor = page.locator(
        '[data-web-shell-composer-editor] .cm-content',
      );
      // 【補足】未送信の下書きを入力しておき、ジャンプ後も消えないこと（＝ナビゲーションが
      // セッションの再読み込みやコンポーザーのリセットを引き起こさないこと）を後で確認する。
      // .cm-content は CodeMirror エディタの編集領域。
      await editor.fill('Unsent synthetic draft');
      // 【補足】page.evaluate() のコールバックはテストプロセス（Node.js）ではなくブラウザ内で実行される。
      // window をハーネスが公開した API 型にキャストし、ホストアプリの立場で
      // navigateSyntheticMessage を呼ぶ。record-3 は初期表示の末尾 12 件に含まれない古いメッセージ。
      const status = await page.evaluate(async () => {
        const host = window as unknown as {
          navigateSyntheticMessage: (request: {
            sessionId: string;
            recordId: string;
          }) => Promise<{ status: string }>;
        };
        return host.navigateSyntheticMessage({
          sessionId: 'search-fixture',
          recordId: 'record-3',
        });
      });
      // 【補足】located = 対象メッセージを見つけて表示できた。履歴ビューポート（historical）に
      // 切り替わって該当テキストが表示され、ハイライト（クラス名に flash を含む要素）が付くことを確認する。
      expect(status).toEqual({ status: 'located' });
      const historical = page.locator('[data-history-viewport="historical"]');
      await expect(historical).toContainText('Archived UNIQUE-NEEDLE answer.');
      await expect(historical.locator('[class*="flash"]')).toBeVisible();
      await expect(editor).toHaveText('Unsent synthetic draft');
      // 【補足】目視確認用のスクリーンショットを /tmp に保存するだけで、アサーションではない。
      await page.screenshot({
        path: `/tmp/qwen-12234-external-navigation-${theme}-${language}-${width}.png`,
      });
      const missing = await page.evaluate(async () => {
        const host = window as unknown as {
          navigateSyntheticMessage: (request: {
            sessionId: string;
            recordId: string;
          }) => Promise<{ status: string }>;
        };
        return host.navigateSyntheticMessage({
          sessionId: 'search-fixture',
          recordId: 'missing-record',
        });
      });
      // 【補足】存在しない recordId では not_found を返し、表示中の履歴と下書きはそのまま残ること。
      // 失敗したジャンプで画面状態が壊れないことを確かめる。
      expect(missing).toEqual({ status: 'not_found' });
      await expect(historical).toContainText('Archived UNIQUE-NEEDLE answer.');
      await expect(editor).toHaveText('Unsent synthetic draft');
    });
  }
}

// 【補足】セッション概要（overview）パネルがチャットを覆っている間は、見えない場所でスクロールしても
// ユーザーには分からないため、ナビゲーションせず not_ready を返すことを検証する。
// テスト名の @smoke はタグで、`--grep @smoke` で軽量なスモークテストだけを選んで実行するために使う。
test('does not navigate behind a covering panel @smoke', async ({
  page,
  baseURL,
}) => {
  await setupConversationSearch(page, baseURL, {
    history: true,
    externalNavigation: true,
  });
  await page.evaluate(() =>
    (
      window as unknown as { openSyntheticOverview: () => void }
    ).openSyntheticOverview(),
  );
  await expect(page.locator('[data-web-shell-message-list]')).not.toBeVisible();
  const result = await page.evaluate(() =>
    (
      window as unknown as {
        navigateSyntheticMessage: (request: {
          sessionId: string;
          recordId: string;
        }) => Promise<{ status: string }>;
      }
    ).navigateSyntheticMessage({
      sessionId: 'search-fixture',
      recordId: 'record-3',
    }),
  );
  expect(result).toEqual({ status: 'not_ready' });
});

// 【補足】会話内検索ダイアログを開いて検索結果が 1 件出た状態で、ホスト側パネルがチャットを覆ったら、
// ダイアログが閉じ、ポータル（data-web-shell-portal-root）内にダイアログが残らないことを検証する。
// ダイアログはポータル経由でチャットの外に描画されるため、閉じ忘れると覆いパネルの上に浮いてしまう。
test('closes conversation search when a host panel covers chat @smoke', async ({
  page,
  baseURL,
}) => {
  await setupConversationSearch(page, baseURL, {
    history: true,
    externalNavigation: true,
    timeline: true,
  });
  await page
    .getByRole('button', { name: 'Search this conversation', exact: true })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Search this conversation',
    exact: true,
  });
  await dialog.getByRole('combobox').fill('UNIQUE-NEEDLE');
  await expect(dialog.getByRole('option')).toHaveCount(1);
  await page.evaluate(() =>
    (
      window as unknown as { openSyntheticOverview: () => void }
    ).openSyntheticOverview(),
  );
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-web-shell-message-list]')).not.toBeVisible();
  await expect(
    page.locator('[data-web-shell-portal-root] [role="dialog"]'),
  ).toHaveCount(0);
});
