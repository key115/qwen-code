/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 「ローカルファイル（Local files）」機能の再認可通知の E2E テスト。
// Local files はブラウザの File System Access API でユーザーが選んだ手元のフォルダーを、
// MCP（client_mcp_over_ws: WebSocket 経由でクライアント側が MCP サーバーになる仕組み）でエージェントに公開する機能。
// フォルダーの許可（grant）は IndexedDB に保存されるが、ブラウザ再起動後は許可が「prompt（再確認が必要）」に
// 戻ることがあり、その場合はユーザー操作（gesture）が無いと再接続できない。その時にトーストで知らせることを確かめる。

// Real-browser regression for the re-authorization notice: when a persisted
// grant restores with permission=prompt, the bridge parks in needs-gesture and
// a one-time warning toast must reach the real toast host WITHOUT the user
// opening the popover. The grant store is intercepted at IndexedDB (a real
// FileSystemDirectoryHandle cannot be created without the native picker), but
// the whole requestToast -> ToastHost path is unmocked. This is the gap a
// stubbed-status unit test cannot see: the toast never reaching a real host.
// 日本語
// 再認可通知についての実ブラウザでの回帰テスト: 永続化された許可が permission=prompt の状態で復元されると、
// ブリッジは needs-gesture（ユーザー操作待ち）で待機し、ユーザーがポップオーバーを開かなくても、
// 1 回限りの警告トーストが本物のトースト表示先（toast host）に届かなければならない。許可の保存先は IndexedDB の段階で
// 差し替えている（本物の FileSystemDirectoryHandle はネイティブのピッカー無しには作れないため）が、
// requestToast → ToastHost の経路全体はモックしていない。これは状態をスタブ化した単体テストでは見えない隙間、
// つまり「トーストが本物の表示先に届かない」不具合を捕まえるためのもの。
test('local files needs-gesture grant raises a one-time toast on restore @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: '/tmp/qwen-local-files-toast-e2e',
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_settings',
        'client_mcp_over_ws',
      ],
      workspaces: [
        {
          id: 'project',
          cwd: '/tmp/qwen-local-files-toast-e2e',
          primary: true,
          trusted: true,
        },
      ],
    },
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  // Restore a "persisted" grant whose permission has fallen back to prompt.
  // Only the IDB get result is overridden; the transaction lifecycle is real.
  // 許可が prompt に戻ってしまった「永続化済み」の許可を復元させる。
  // 上書きするのは IDB の get の結果だけで、トランザクションのライフサイクルは本物。
  // 【補足】IDBObjectStore.prototype.get をラップし、'handles' ストアの 'directory...' キーの読み出しだけ、
  // 結果を偽のディレクトリハンドル（queryPermission/requestPermission が常に 'prompt'）にすり替える。
  // addInitScript なので、アプリのスクリプトが動く前に差し替えが済んでいる。
  await page.addInitScript(() => {
    const fakeHandle = {
      kind: 'directory',
      name: 'persisted-dir',
      queryPermission: async () => 'prompt',
      requestPermission: async () => 'prompt',
    };
    const origGet = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (
      ...args: Parameters<typeof origGet>
    ) {
      const req = origGet.apply(this, args);
      try {
        if (
          this.name === 'handles' &&
          String(args[0]).indexOf('directory') === 0
        ) {
          Object.defineProperty(req, 'result', {
            get: () => fakeHandle,
            configurable: true,
          });
        }
      } catch {
        // Leave unrelated stores untouched.
        // 無関係なストアには手を付けない。
      }
      return req;
    };
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?language=en');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();

  // The toast must appear on its own (no popover interaction) and name the grant.
  // トーストは（ポップオーバー操作なしで）ひとりでに表示され、許可（フォルダー名）を示していなければならない。重複せず 1 件だけ。
  const toast = page.locator('[data-web-shell-toast]', {
    hasText: 'persisted-dir',
  });
  await expect(toast).toBeVisible({ timeout: 20_000 });
  await expect(toast).toContainText('reconnected');
  await expect(toast).toHaveCount(1);

  // The trigger reflects needs-gesture with the warning-token dot, and the
  // panel offers Reconnect — the state the toast is announcing.
  // トリガーは警告色トークンのドットで needs-gesture を表し、パネルには「Reconnect」が出る — これがトーストの知らせている状態。
  // 【補足】レイアウトによっては Local files ボタンが More メニュー内にあるので、More があれば先に開く。
  const more = page.getByRole('button', { name: 'More', exact: true });
  if (await more.count()) {
    await more.click();
  }
  const trigger = page.getByRole('button', {
    name: 'Local files',
    exact: true,
  });
  await expect(trigger).toBeVisible({ timeout: 15_000 });
  await expect(
    trigger.locator('span[class*="var(--warning-color)"]'),
  ).toHaveCount(1);
  await trigger.click();
  const panel = page.locator('[data-web-shell-local-files-panel]');
  await expect(panel.getByRole('button', { name: 'Reconnect' })).toBeVisible({
    timeout: 15_000,
  });

  await page.screenshot({
    path: testInfo.outputPath('local-files-needs-gesture-toast.png'),
    fullPage: false,
  });
});
