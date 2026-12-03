/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoadedSettings } from '../config/settings.js';

// 【補足】このファイルの役割: update-relaunch.ts の updateBeforeRelaunch()（CLI を再起動する直前に
// 更新を確認・適用し、「再起動すべきか」を boolean で返す関数）の単体テスト。
// 更新確認・npm 等での自動更新・インストール方法判定・スタンドアロン版更新・stderr 出力・i18n を
// すべてモックにし、各モックの戻り値（Promise の解決タイミングを含む）を操作して分岐を検証する。
// 引数 relaunchOnFailure は「更新に失敗しても再起動するか」で、失敗時の戻り値にそのまま反映される。
// モック関数は vi.mock() のファクトリから参照するので vi.hoisted() で作成している。
const checkForUpdatesDetailed = vi.hoisted(() => vi.fn());
const handleAutoUpdate = vi.hoisted(() => vi.fn());
const getInstallationInfo = vi.hoisted(() => vi.fn());
const performStandaloneUpdate = vi.hoisted(() => vi.fn());
const writeStderrLine = vi.hoisted(() => vi.fn());

vi.mock('./utils/updateCheck.js', () => ({
  checkForUpdatesDetailed,
  // Classification behavior is covered by updateCheck.test.ts; a fixed reason
  // keeps this suite from importing the real update-notifier chain.
  // 失敗理由の分類ロジックは updateCheck.test.ts で検証済み。ここでは固定の理由を返すことで、
  // このテストが本物の update-notifier 依存チェーンを import しないようにする。
  describeUpdateCheckFailure: () => 'registry error',
}));
vi.mock('./handleAutoUpdate.js', () => ({ handleAutoUpdate }));
vi.mock('../utils/installationInfo.js', () => ({ getInstallationInfo }));
vi.mock('./standalone-update.js', () => ({ performStandaloneUpdate }));
vi.mock('../utils/stdioHelpers.js', () => ({ writeStderrLine }));
// 【補足】i18n の t() は翻訳せず、'{{name}}' 形式のプレースホルダーだけを置換する簡易版に差し替える。
// これにより期待値を英語の完成文で書ける。
vi.mock('../i18n/index.js', () => ({
  t: (message: string, params?: Record<string, string | number>) =>
    params
      ? message.replace(/\{\{(\w+)\}\}/g, (match, name) =>
          name in params ? String(params[name]) : match,
        )
      : message,
}));

// 【補足】モック定義の後で対象モジュールを読み込むため、トップレベル await による動的 import を使っている
// （ESM ではモジュール直下で await が書ける）。
const { updateBeforeRelaunch } = await import('./update-relaunch.js');

describe('updateBeforeRelaunch', () => {
  const settings = {
    merged: { general: { enableAutoUpdate: true } },
  } as LoadedSettings;

  // 【補足】既定では「新版 2.0.0 あり」「npm でグローバル導入（更新コマンドあり）」の状態から始める。
  beforeEach(() => {
    vi.clearAllMocks();
    checkForUpdatesDetailed.mockResolvedValue({
      status: 'update',
      info: {
        message: 'Update available',
        update: { latest: '2.0.0' },
      },
    });
    getInstallationInfo.mockReturnValue({
      updateCommand: 'npm install -g @qwen-code/qwen-code@latest',
    });
  });

  // 【補足】handleAutoUpdate が返す Promise の resolve 関数を外に取り出し（finishUpdate）、
  // 更新完了前には「成功」メッセージが出ず、完了後に初めて出ることを確認する。
  // 更新を待たずに再起動すると古いバージョンのまま起動してしまうため、この待機が重要。
  // `let finishUpdate!:` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
  it('waits for the package-manager update before reporting success', async () => {
    let finishUpdate!: (success: boolean) => void;
    handleAutoUpdate.mockReturnValue(
      new Promise((resolve) => {
        finishUpdate = resolve;
      }),
    );

    const update = updateBeforeRelaunch(settings, '/repo', false);
    await vi.waitFor(() => expect(handleAutoUpdate).toHaveBeenCalledTimes(1));
    expect(writeStderrLine).toHaveBeenCalledWith('Update available');
    expect(writeStderrLine).not.toHaveBeenCalledWith(
      'Update successful! The new version will be used on your next run.',
    );

    finishUpdate(true);
    await expect(update).resolves.toBe(true);

    expect(writeStderrLine).toHaveBeenCalledWith(
      'Update successful! The new version will be used on your next run.',
    );
  });

  // 【補足】更新失敗時は失敗メッセージを出し、戻り値は relaunchOnFailure の値になる。
  // 明示的な更新（true）なら旧版のまま再起動し、終了時のバックグラウンド更新（false）なら再起動しない。
  it.each([
    ['explicit update', true, true],
    ['background update-on-exit', false, false],
  ] as const)(
    'reports %s failure and returns %s',
    async (_source, relaunchOnFailure, expected) => {
      handleAutoUpdate.mockResolvedValue(false);

      const update = updateBeforeRelaunch(settings, '/repo', relaunchOnFailure);
      await expect(update).resolves.toBe(expected);

      expect(writeStderrLine).toHaveBeenCalledWith(
        'Automatic update failed. Please try updating manually.',
      );
    },
  );

  it('relaunches the old version when the update check fails', async () => {
    checkForUpdatesDetailed.mockResolvedValue({ status: 'error' });

    await expect(updateBeforeRelaunch(settings, '/repo', true)).resolves.toBe(
      true,
    );
    expect(writeStderrLine).toHaveBeenCalledWith(
      'Failed to check for updates (registry error). Please check your network or registry configuration.',
    );
  });

  // 【補足】スタンドアロン版（npm ではなく単体配布）として導入されている場合は、npm 用の
  // handleAutoUpdate ではなく performStandaloneUpdate(導入先, 新バージョン) を使い、その完了を待つ。
  it('waits for a standalone host update before relaunching', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/qwen',
    });
    let finishUpdate: (result: 'done') => void;
    performStandaloneUpdate.mockReturnValue(
      new Promise((resolve) => {
        finishUpdate = resolve;
      }),
    );

    const update = updateBeforeRelaunch(settings, '/repo', false);
    await vi.waitFor(() =>
      expect(performStandaloneUpdate).toHaveBeenCalledWith('/qwen', '2.0.0'),
    );
    expect(handleAutoUpdate).not.toHaveBeenCalled();

    finishUpdate!('done');
    await expect(update).resolves.toBe(true);
  });

  // 【補足】スタンドアロン更新が 'deferred'（ダウンロード済みだが適用はセッション終了後。
  // 【推測】実行中のバイナリを置き換えられない Windows などのケース）の場合は、
  // 再起動せず（false）監督プロセス（supervisor）を終了させ、適用予定であることを伝える。
  it('exits the supervisor for a deferred standalone update', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/qwen',
    });
    performStandaloneUpdate.mockResolvedValue('deferred');

    await expect(updateBeforeRelaunch(settings, '/repo', false)).resolves.toBe(
      false,
    );
    expect(writeStderrLine).toHaveBeenCalledWith(
      'Update downloaded. It will be applied after you exit this session.',
    );
  });

  it('surfaces the real error when a standalone update throws', async () => {
    const pendingSwapMessage =
      'A previous update left a pending swap at /qwen.new. ' +
      'If no qwen-update.bat process is running, remove the pending swap and .qwen-update.lock, then try again.';
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/qwen',
    });
    performStandaloneUpdate.mockRejectedValue(new Error(pendingSwapMessage));

    await expect(updateBeforeRelaunch(settings, '/repo', true)).resolves.toBe(
      true,
    );
    // Full rendered literal, not stringContaining: a catch that printed
    // error.message alone would still contain the pending-swap text while
    // dropping the remediation half this message exists to carry.
    //
    // 日本語
    // stringContaining ではなく、表示される文字列全体で比較する。もし catch が error.message だけを
    // 出力していても pending-swap の文言は含まれてしまうが、このメッセージが伝えるべき
    // 「対処方法」の後半部分が抜け落ちることになるため、それを検出できるようにしている。
    expect(writeStderrLine).toHaveBeenCalledWith(
      `Automatic update failed: ${pendingSwapMessage}. Re-run the installer to update manually.`,
    );
  });

  // 【補足】更新確認そのものが予期せず例外を投げても、再起動処理を止めずに実際のエラー内容を表示する。
  it('surfaces the real error when the update check throws unexpectedly', async () => {
    checkForUpdatesDetailed.mockRejectedValue(new Error('registry boom'));

    await expect(updateBeforeRelaunch(settings, '/repo', true)).resolves.toBe(
      true,
    );
    expect(writeStderrLine).toHaveBeenCalledWith(
      'Automatic update failed: registry boom. Re-run the installer to update manually.',
    );
  });
});
