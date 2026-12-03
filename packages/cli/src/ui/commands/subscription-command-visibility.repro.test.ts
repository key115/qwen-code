/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import {
  filterSubscriptionCommands,
  logoutCommand,
  upgradeCommand,
} from './subscription-commands.js';

// 【補足】このファイルの役割: サブスクリプション用コマンド（/logout, /upgrade、
// subscription-commands.ts）の表示・動作に関する不具合の再現テスト（repro = reproduction）。
// 「認証方式は QWEN_SUBSCRIPTION が選ばれているが、実際にはサインインしていない」状態で
//   - filterSubscriptionCommands() がアカウント系コマンドを一覧から隠すこと
//   - /upgrade がプラン購入ページをブラウザで開かないこと
// および、別プロバイダー（OpenAI 互換など）選択時にも /upgrade がブラウザを開かないことを確認する。
// 実ファイルシステム上の一時ディレクトリを ~/.qwen の代わりに使い、資格情報ファイルが
// 存在しない＝未サインイン、という状況を本物の QwenSubscriptionSession で作り出している。

// 【補足】vi.hoisted() は、vi.mock() のファクトリ（ファイル先頭に巻き上げられて import より
// 先に実行される）から参照する変数を、同じく巻き上げて先に作るための仕組み。
// ブラウザ起動関数をスパイに差し替え、テスト中に本物のブラウザが開かないようにする。
const browser = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/qwen-code-core/utils/secure-browser-launcher.js', () => ({
  openBrowserSecurely: browser,
}));

// 【補足】各テストごとに空の一時ディレクトリを作り、Storage.getGlobalQwenDir()（通常は ~/.qwen）
// をそこへ向ける。これで開発者の実際のログイン状態に左右されず、必ず「未サインイン」から始まる。
// afterEach でスパイを元に戻し、一時ディレクトリを削除する。
let qwenDirectory: string;
beforeEach(async () => {
  qwenDirectory = await mkdtemp(path.join(os.tmpdir(), 'qwen-command-repro-'));
  vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(qwenDirectory);
  browser.mockReset().mockResolvedValue(undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(qwenDirectory, { recursive: true, force: true });
});

// 【補足】前提として getUserInfo() が null（＝未サインイン）であることを確認してから、
// 認証方式が QWEN_SUBSCRIPTION でも /logout と /upgrade が一覧から除外されることを検証する。
// 認証方式だけで判定すると、サインアウト済みなのに /logout が表示される不具合になる。
it('hides account commands when the selected subscription connection has no signed-in account', async () => {
  expect(await new QwenSubscriptionSession().getUserInfo()).toBeNull();

  expect(
    filterSubscriptionCommands(
      [logoutCommand, upgradeCommand],
      AuthType.QWEN_SUBSCRIPTION,
    ),
  ).toEqual([]);
});

it('does not launch the plans page for a signed-out subscription connection', async () => {
  expect(await new QwenSubscriptionSession().getUserInfo()).toBeNull();
  const context = createMockCommandContext({
    services: {
      config: {
        getAuthType: () => AuthType.QWEN_SUBSCRIPTION,
        isBrowserLaunchSuppressed: () => false,
      },
    },
  });

  await upgradeCommand.action!(context, '');

  expect(browser).not.toHaveBeenCalled();
});

// 【補足】サブスクリプション以外（USE_OPENAI）の認証方式では、/upgrade はプランページを開く
// 対象外なのでブラウザを起動しないことを確認する。
it('does not launch the plans page for another provider', async () => {
  const context = createMockCommandContext({
    services: {
      config: {
        getAuthType: () => AuthType.USE_OPENAI,
        isBrowserLaunchSuppressed: () => false,
      },
    },
  });

  await upgradeCommand.action!(context, '');

  expect(browser).not.toHaveBeenCalled();
});
