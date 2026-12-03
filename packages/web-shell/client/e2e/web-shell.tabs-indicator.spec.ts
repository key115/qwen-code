/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: サイドバーのセッション一覧上部にある「Tasks / Channels」
// 切り替えタブ（session source switch）の、選択中タブの背後に表示される丸い背景
// （pill 型のスライドインジケーター、`data-slot="tabs-list-indicator"`）を検証する
// Playwright の E2E テスト。
// - 通常時: インジケーターが選択タブにぴったり重なり、切り替え時に「滑って」移動すること。
// - prefers-reduced-motion（OS の「視差効果を減らす」設定）時: アニメーションせず瞬時に移動すること。
// バックエンド（qwen デーモン）は ./utils/mockDaemon.ts の installMockDaemon() で
// page.route() により HTTP を横取りして模擬する。実サーバーは起動しない。

// 【補足】テスト用ハーネスページ（e2e/navigation-rail-harness.html の single モード）を開き、
// Web Shell 本体の描画完了まで待つヘルパー。
// capabilities.features に 'session_source_metadata' を入れているのは、デーモンがこの機能を
// 公開しているときだけ Tasks/Channels の切り替えタブが表示されるため【推測】。
// `[data-web-shell-root]:not([data-web-shell-gate])` は「起動ゲート（接続待ち画面）ではない
// 本体のルート要素」を指し、これが見えれば初期化完了とみなす。
async function openSidebarWithSourceSwitch(page: Page, baseURL: string) {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: '/tmp/qwen-web-shell-e2e',
    capabilities: {
      features: ['session_events', 'session_source_metadata'],
    },
  });
  await installMockDaemon(page, scenario, { baseURL });
  await page.goto('/e2e/navigation-rail-harness.html?single');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
}

// 【補足】要素の横方向の位置（left）と幅（width）だけをブラウザ側で計測して返す。
// locator.evaluate() のコールバックはブラウザのページ内で実行され、戻り値は
// JSON シリアライズされて Node.js 側のテストコードへ返る（DOMRect をそのままは返せない）。
async function horizontalBox(locator: Locator) {
  const rect = await locator.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return { left: box.left, width: box.width };
  });
  return rect;
}

// 【補足】タイトル末尾の `@smoke` はタグ。`--grep @smoke` で CI のスモークテスト対象として
// 絞り込み実行するために付けている。
test.describe('session source switch sliding indicator', () => {
  // 【補足】検証内容: (1) 初期状態でインジケーターが Tasks タブに重なる、(2) Channels を
  // クリックすると最終的に Channels タブに重なる、(3) 移動途中の中間位置が観測される
  // （＝その場でフェードするのではなく、実際にスライドしている）。
  test('pill overlays the active trigger and slides on switch @smoke', async ({
    page,
  }, testInfo) => {
    await openSidebarWithSourceSwitch(
      page,
      String(testInfo.project.use.baseURL),
    );

    const tasksTab = page.getByRole('tab', { name: 'Tasks' });
    const channelsTab = page.getByRole('tab', { name: 'Channels' });
    const indicator = page.locator('[data-slot="tabs-list-indicator"]');
    await expect(indicator).toBeVisible();
    // Let the first measurement finish arming transitions before the first switch.
    // 最初の切り替えの前に、初回計測が完了して CSS トランジションが有効化されるのを待つ。
    // 【補足】1 フレーム（requestAnimationFrame 1 回分）待つだけ。初回描画時はアニメーション
    // なしで配置し、その後にトランジションを有効にする実装のため、待たずにクリックすると
    // まだトランジションが効いておらず、スライドが観測できない可能性がある。
    await page.evaluate(() => new Promise(requestAnimationFrame));

    // 【補足】インジケーターの left/width がタブとほぼ一致する（toBeCloseTo の第 2 引数 0 は
    // 「小数点以下 0 桁で一致」＝誤差 0.5px 未満）ことを確認するヘルパー。
    const expectOverlay = async (tab: Locator) => {
      const [tabBox, pillBox] = await Promise.all([
        horizontalBox(tab),
        horizontalBox(indicator),
      ]);
      expect(pillBox.left).toBeCloseTo(tabBox.left, 0);
      expect(pillBox.width).toBeCloseTo(tabBox.width, 0);
    };

    await expectOverlay(tasksTab);

    // Record the pill's left edge through the switch to prove it slides
    // (intermediate positions) instead of cross-fading in place.
    //
    // 日本語
    // 切り替え中のインジケーターの左端位置を記録し、その場でクロスフェードするのではなく
    // スライドしている（中間位置を通過する）ことを証明する。
    // 【補足】手順:
    // 1. ブラウザ内で 400ms の間、毎フレーム（requestAnimationFrame）left を採取し続ける
    //    処理を開始する。ここでは await せず Promise を保持しておくのがポイント。
    // 2. 採取が走っている間に Channels タブをクリックする。
    // 3. 採取結果を受け取り、開始位置と終了位置の「間」にある値が 1 つ以上あることを確認する
    //    （±1px は端点の誤差を除外するための余裕）。
    const tracePromise = page.evaluate(async () => {
      const pill = document.querySelector('[data-slot="tabs-list-indicator"]');
      if (!pill) {
        return [];
      }
      const samples: number[] = [];
      const start = performance.now();
      await new Promise<void>((resolve) => {
        const tick = () => {
          samples.push(pill.getBoundingClientRect().left);
          if (performance.now() - start < 400) {
            requestAnimationFrame(tick);
          } else {
            resolve();
          }
        };
        requestAnimationFrame(tick);
      });
      return samples;
    });
    await channelsTab.click();
    const trace = await tracePromise;

    await expectOverlay(channelsTab);

    const startLeft = (await horizontalBox(tasksTab)).left;
    const endLeft = (await horizontalBox(channelsTab)).left;
    const intermediate = trace.filter(
      (left) =>
        left > startLeft + 1 && left < endLeft - 1 && Number.isFinite(left),
    );
    expect(intermediate.length).toBeGreaterThan(0);
  });

  // 【補足】アクセシビリティ対応の検証。OS で「動きを減らす」を設定しているユーザーには
  // スライドアニメーションを見せず、即座に移動（snap）すること。
  // page.emulateMedia() で CSS メディアクエリ prefers-reduced-motion: reduce を模擬する。
  // 前のテストと同じ採取処理を使い、今度は「中間位置が 1 つも無い」ことを確かめる。
  test('snaps without a transition under prefers-reduced-motion @smoke', async ({
    page,
  }, testInfo) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openSidebarWithSourceSwitch(
      page,
      String(testInfo.project.use.baseURL),
    );

    const indicator = page.locator('[data-slot="tabs-list-indicator"]');
    await expect(indicator).toBeVisible();

    const tasksLeft = (
      await horizontalBox(page.getByRole('tab', { name: 'Tasks' }))
    ).left;
    const channelsLeft = (
      await horizontalBox(page.getByRole('tab', { name: 'Channels' }))
    ).left;

    const tracePromise = page.evaluate(async () => {
      const pill = document.querySelector('[data-slot="tabs-list-indicator"]');
      if (!pill) {
        return [];
      }
      const samples: number[] = [];
      const start = performance.now();
      await new Promise<void>((resolve) => {
        const tick = () => {
          samples.push(pill.getBoundingClientRect().left);
          if (performance.now() - start < 400) {
            requestAnimationFrame(tick);
          } else {
            resolve();
          }
        };
        requestAnimationFrame(tick);
      });
      return samples;
    });
    await page.getByRole('tab', { name: 'Channels' }).click();
    const trace = await tracePromise;

    // The pill jumps: every sampled position is one of the two endpoints.
    // インジケーターはジャンプする: 採取したすべての位置が 2 つの端点（Tasks か Channels）のどちらかになる。
    // 【補足】さらに最後の expect で、少なくとも 1 回は Channels 側の位置に到達したことも確認し、
    // 「そもそも動いていない」ケースを合格させないようにしている。
    const endpoints = [tasksLeft, channelsLeft];
    const offEndpoint = trace.filter((left) =>
      endpoints.every((end) => Math.abs(left - end) > 1),
    );
    expect(offEndpoint).toEqual([]);
    expect(trace.some((left) => Math.abs(left - channelsLeft) <= 1)).toBe(true);
  });
});
