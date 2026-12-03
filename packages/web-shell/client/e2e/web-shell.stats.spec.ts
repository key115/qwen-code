import { expect, test } from '@playwright/test';
import type { DaemonSessionStatsStatus } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: `/stats model` コマンドで表示される「モデル別統計テーブル」の
// Playwright E2E テスト。非常に大きな統計データ（JSON で 100KB 超）でも、
// (1) テーブルが正しく描画され、(2) 内部の識別子（web-shell:session-stats センチネル）や
// '[truncated]'（切り詰め表示）が画面に漏れず、(3) 列見出しと値の位置が揃い、
// (4) 狭い画面では横スクロールで最後の列まで見られることを検証する。
// 描画側は client/components/messages/StatsMessage.tsx。
// 統計 API（GET /session/<id>/stats）はこのテスト内の page.route() で大きなデータを返すよう上書きする。
// 【補足】for 文で幅 390px（スマホ相当）と 1200px（デスクトップ）の 2 本のテストを生成している。

for (const width of [390, 1200]) {
  test(`large model statistics stay readable at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const scenario = createWebShellDaemonScenario();
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    // 【補足】1 モデル分の指標。2 つのモデルで同じ値を共有する。モデル名には中国語や
    // `::研究员`（サブエージェント名付き）を含め、長く特殊な名前でもレイアウトが崩れないか確かめる。
    // sources に 800 件のエージェントを入れて JSON を巨大化させる（次の expect で 100KB 超を確認）。
    // 【推測】メッセージ本文の長さ制限で切り詰められる経路を通らず、構造化データとして表示されることの確認が狙い。
    const metrics = {
      api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 2345 },
      tokens: {
        prompt: 1234567,
        candidates: 12345,
        total: 1246912,
        cached: 10000,
        thoughts: 12,
      },
    };
    const stats: DaemonSessionStatsStatus = {
      v: 1,
      sessionId: scenario.sessionId,
      workspaceCwd: scenario.workspaceCwd,
      sessionStartTimeMs: 1000,
      durationMs: 42000,
      promptCount: 2,
      models: {
        '通义千问-qwen3-coder-plus-2025-09-23': metrics,
        'claude-sonnet-4-20250514::研究员': metrics,
      },
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        byName: {},
      },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
      sources: Array.from({ length: 800 }, (_, i) => ({
        id: `agent-${i}`,
        type: 'researcher',
        name: `研究员-${i}`,
        tokens: metrics.tokens,
      })),
    };
    expect(JSON.stringify(stats).length).toBeGreaterThan(100000);
    await page.route('**/session/*/stats', (route) =>
      route.fulfill({ json: stats }),
    );
    await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
    const connection = await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: connection.sessionId,
        replayedCount: 0,
      }),
    );
    // 【補足】読み込み表示が消えてから `/stats model` を送信し、統計テーブルの表示を待つ。
    // 合計トークン 1246912 は 3 桁区切り（1,246,912）で表示されること。
    await expect(page.getByText('Loading...')).toHaveCount(0);
    const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
    await editor.fill('/stats model');
    await page
      .getByRole('button', { name: 'Send message', exact: true })
      .click();
    const table = page
      .getByRole('table')
      .filter({ hasText: '通义千问-qwen3-coder-plus-2025-09-23' });
    await expect(table).toBeVisible();
    await expect(table).toContainText('1,246,912');
    await expect(
      page.locator('[data-web-shell-message-list]'),
    ).not.toContainText('web-shell:session-stats');
    await expect(
      page.locator('[data-web-shell-message-list]'),
    ).not.toContainText('[truncated]');
    // 【補足】ブラウザ内でテーブルの幾何情報を集める:
    // - textBounds: 各見出しセルの「文字そのもの」の左右端（Range で文字範囲の矩形を取る）
    // - headerLefts / valueLefts: 見出しセルと 2 行目（requests 行）の値セルの左端
    // - scrollWidth / clientWidth: テーブルを包むスクロール領域の内容幅と表示幅
    // その後、(a) 2 列目と 3 列目の見出し文字が重ならない、(b) 見出しと値の列位置が揃う、
    // (c) 390px 幅では横スクロールが発生する、(d) 右端までスクロールすると最後の列見出しが見える、を確認する。
    const geometry = await table.evaluate((element) => {
      const headers = Array.from(element.querySelectorAll('thead th'));
      const requests = element.querySelectorAll('tbody tr')[1];
      const cells = Array.from(requests.querySelectorAll('td'));
      const textBounds = headers.map((header) => {
        const range = document.createRange();
        range.selectNodeContents(header);
        const rect = range.getBoundingClientRect();
        return { left: rect.left, right: rect.right };
      });
      return {
        textBounds,
        headerLefts: headers.map((cell) => cell.getBoundingClientRect().left),
        valueLefts: cells.map((cell) => cell.getBoundingClientRect().left),
        scrollWidth: element.parentElement!.scrollWidth,
        clientWidth: element.parentElement!.clientWidth,
      };
    });
    expect(geometry.textBounds[1].right).toBeLessThanOrEqual(
      geometry.textBounds[2].left,
    );
    geometry.headerLefts.forEach((left, i) =>
      expect(left).toBeCloseTo(geometry.valueLefts[i], 1),
    );
    if (width === 390)
      expect(geometry.scrollWidth).toBeGreaterThan(geometry.clientWidth);
    await table.evaluate((element) => {
      element.parentElement!.scrollLeft = element.parentElement!.scrollWidth;
    });
    const lastHeader = table.getByRole('columnheader').last();
    await expect(lastHeader).toBeInViewport();
  });
}
