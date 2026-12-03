/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: visuals スイートのうち、静止画ではなく「操作の流れ」を動画で録画するテスト。
// - recordFlow()（./harness.ts）が録画付きの専用ブラウザコンテキストを作り、コールバック内の操作を
//   `<output>/video/<name>.webm` に保存する。CI ではこれを GIF に変換して PR に載せる。
// - beat() は人が GIF を見て追えるようにわざと間を置くための待機。
// - バックエンドは ../utils/mockDaemon.ts のモックデーモン。
import { expect, test } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  turnCompleteEvent,
} from '../utils/mockDaemon';
import {
  beat,
  fillComposer,
  gotoSession,
  installScenario,
  recordFlow,
  resolveBaseURL,
} from './harness';

// Flows are recorded as video (later converted to an inline GIF). Each flow
// runs in its own browser context (recordFlow) rather than the shared page
// fixture. Dark theme only — the animation, not the palette, is the point.
// (No serial mode: a flake in one flow must not skip/lose the other's recording.)
//
// 日本語
// フローは動画として録画される（後でインライン GIF に変換される）。各フローは共有の page フィクスチャではなく、
// 専用のブラウザコンテキスト（recordFlow）で実行する。テーマはダークのみ。見せたいのは配色ではなく動きだからである。
// （serial モードは使わない: あるフローが不安定に失敗しても、他のフローの録画がスキップされたり失われたりしてはならない。）

// 【補足】入力欄で `/` を打ってスラッシュメニューを開き、`/model` を実行してモデル選択ダイアログから
// 別モデル（qwen-test-alt）に切り替える流れを録画する。
test('flow: open the slash menu and switch model', async ({
  browser,
}, testInfo) => {
  const url = resolveBaseURL(testInfo);
  await recordFlow(browser, url, 'model-switch', async (page) => {
    const scenario = createWebShellDaemonScenario();
    const daemon = await installScenario(page, scenario, url);
    await gotoSession(page, scenario, daemon, 'dark');
    await beat(page);

    const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
    await editor.click();
    await page.keyboard.type('/');
    await expect(page.locator('[data-web-shell-slash-menu]')).toBeVisible();
    await beat(page);
    await page.keyboard.type('model');
    await beat(page);
    await page.locator('[data-web-shell-composer-submit]').click();

    await expect(page.locator('[data-web-shell-model-dialog]')).toBeVisible();
    await beat(page);
    await page
      .locator('[data-web-shell-model-option][data-model-id="qwen-test-alt"]')
      .click();
    await expect(page.locator('[data-web-shell-model-dialog]')).toHaveCount(0);
    // Confirm the switch actually reached the daemon (not just the dialog UI
    // closing), so the "switch model" GIF reflects a real model change.
    // ダイアログ UI が閉じただけでなく、切り替え要求が実際にデーモンに届いたことを確認する。
    // これで「モデル切り替え」の GIF が本当のモデル変更を表すものになる。
    await expect.poll(() => daemon.modelRequests().length).toBe(1);
    await beat(page, 900);
  });
});

// 【補足】プロンプトを送信し、AI の返答がストリーミング表示される流れを録画する。
// daemon.sse.split() は SSE イベントを分割して送り、少しずつ届くストリーミングを再現する【推測】。
test('flow: submit a prompt and watch the reply stream in', async ({
  browser,
}, testInfo) => {
  const url = resolveBaseURL(testInfo);
  await recordFlow(browser, url, 'prompt-stream', async (page) => {
    const scenario = createWebShellDaemonScenario();
    const daemon = await installScenario(page, scenario, url);
    await gotoSession(page, scenario, daemon, 'dark');
    await beat(page);

    await fillComposer(page, 'Summarize the web-shell architecture.');
    await beat(page);
    await page.locator('[data-web-shell-composer-submit]').click();

    await expect.poll(() => daemon.promptRequests().length).toBe(1);
    await daemon.sse.split(
      assistantTextEvent('Streaming a reply from the mock daemon', { id: 10 }),
    );
    await beat(page);
    // The mock returns promptId 'prompt-e2e' for a prompt with no
    // _meta.promptId, so complete the live turn with that id (clears the
    // streaming spinner before the recording ends).
    // モックは _meta.promptId の無いプロンプトに promptId 'prompt-e2e' を返すので、その ID で実行中のターンを
    // 完了させる（録画終了前にストリーミング中のスピナーを消すため）。
    await daemon.sendEvent(turnCompleteEvent('prompt-e2e', { id: 11 }));

    await expect(page.locator('[data-web-shell-message-list]')).toContainText(
      'Streaming a reply',
    );
    await beat(page, 900);
  });
});

// Guards the error-handling path in recordFlow: a throwing `drive` must
// surface its own error (not a masked video-save / context-close error), even
// though the video is saved best-effort.
// recordFlow のエラー処理経路を守るテスト。例外を投げる `drive` は、動画保存がベストエフォートであっても、
// 動画保存やコンテキストクローズのエラーに覆い隠されず、自分自身のエラーを呼び出し元に伝えなければならない。
// 【補足】`rejects.toThrow()` は Promise が指定メッセージの例外で reject されることを検証する。
test('flow: a drive error propagates instead of being masked', async ({
  browser,
}, testInfo) => {
  const url = resolveBaseURL(testInfo);
  await expect(
    recordFlow(browser, url, 'drive-error', async () => {
      throw new Error('drive-boom');
    }),
  ).rejects.toThrow('drive-boom');
});
