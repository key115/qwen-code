import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: web-shell クライアントが「セッション live-state」
// （各セッションが実行中か等の状態。GET /workspaces/:id/sessions/live-state）を
// デーモンが capabilities で通知した間隔（sessionLiveStatePollIntervalMs）でポーリングするかを検証する。
// 通知が無い（古いデーモン）・不正値（0）の場合は既定の 5000ms に戻ることも確かめる。
// 間隔がずれるとサイドバーの実行中表示が遅れたり、デーモンへの無駄な負荷になる。

// 【補足】for...of で 4 パターンのテストケースを生成するデータ駆動（パラメータ化）テスト。
// JUnit の @ParameterizedTest に相当する。分割代入で各ケースの name 等を取り出している。
for (const { name, advertisedInterval, expectedInterval } of [
  {
    name: 'older daemon',
    advertisedInterval: undefined,
    expectedInterval: 5000,
  },
  {
    name: 'ten-second override',
    advertisedInterval: 10000,
    expectedInterval: 10000,
  },
  { name: 'custom interval', advertisedInterval: 7500, expectedInterval: 7500 },
  { name: 'invalid capability', advertisedInterval: 0, expectedInterval: 5000 },
]) {
  test(`uses the daemon live-state cadence for ${name}`, async ({
    page,
  }, testInfo) => {
    // 【補足】`...(cond ? {} : {...})` はスプレッド構文で「条件を満たす時だけプロパティを足す」書き方。
    // advertisedInterval が undefined のケースではキー自体を capabilities に含めない（古いデーモンの再現）。
    const scenario = createWebShellDaemonScenario({
      capabilities: {
        ...(advertisedInterval === undefined
          ? {}
          : { sessionLiveStatePollIntervalMs: advertisedInterval }),
        features: [
          'session_events',
          'session_source_metadata',
          'workspace_session_live_state',
        ],
      },
    });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    // 【補足】モックデーモンが記録した要求のうち live-state への GET の件数を数える。
    const liveRequests = () =>
      daemon.requests.filter(
        (request) =>
          request.method === 'GET' &&
          /^\/workspaces\/[^/]+\/sessions\/live-state\/?$/.test(request.path),
      ).length;
    // 【補足】ポーリング周期の検証手順（page.clock で時間を手動で進める）:
    // 1. expectedInterval だけ進め、少なくとも 1 回はポーリングが走ることを確認する。
    // 2. 続く 2 周期それぞれで「interval-1 ms 進めても要求は増えない」
    //    「さらに 1ms 進めるとちょうど 1 件増える」ことを確認し、周期が正確に一致するか見る。
    const expectCadence = async () => {
      const initial = liveRequests();
      await page.clock.runFor(expectedInterval);
      await expect.poll(liveRequests).toBeGreaterThan(initial);
      for (let cycle = 0; cycle < 2; cycle++) {
        const before = liveRequests();
        await page.clock.runFor(expectedInterval - 1);
        expect(liveRequests()).toBe(before);
        await page.clock.runFor(1);
        await expect.poll(liveRequests).toBe(before + 1);
      }
    };

    // Reconciliation reads live-state again after staging the full catalog.
    // 照合処理（reconciliation）は、セッション一覧（catalog）全体を取り込んだ後に
    // live-state をもう一度読む。
    // 【補足】そのため「sessions 一覧の応答 → live-state の応答」の順に待ってから周期を測る。
    // これを待たないと、起動時の読み込みを周期ポーリングと誤カウントしてしまう。
    const waitForBootstrap = () =>
      page
        .waitForResponse(/\/workspaces?\/[^/]+\/sessions(?:\?|$)/)
        .then(() => page.waitForResponse(/\/sessions\/live-state(?:\?|$)/));

    // 【補足】偽の時計（fake timers）を導入し、pauseAt で時間を止める。以後は runFor() で
    // 明示的に進めた分だけ setInterval/setTimeout が発火するので、周期を決定的に測れる。
    await page.clock.install({ time: new Date('2026-09-08T00:00:00Z') });
    await page.clock.pauseAt(new Date('2026-09-08T01:00:00Z'));
    const bootstrap = waitForBootstrap();
    await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
    await expect(page.locator('[data-web-shell-root]')).toBeVisible();
    await bootstrap;
    await expectCadence();

    // 【補足】リロード後も同じ周期になるか（起動経路が変わっても capability を尊重するか）を確認する。
    const reloadBootstrap = waitForBootstrap();
    await page.reload();
    await expect(page.locator('[data-web-shell-root]')).toBeVisible();
    await reloadBootstrap;
    await expectCadence();
  });
}
