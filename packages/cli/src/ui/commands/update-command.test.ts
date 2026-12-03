/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/update` コマンド（update-command.ts）のテスト。
// /update は新バージョンの有無を確認し、インストール形態と実行モードに応じて次のどれかを行う:
//   - 対話モード + 自動更新有効: 親プロセスに更新と再起動を任せる（relaunchForUpdate）
//   - 非対話/ACP モード、または自動更新無効: 手動で更新するためのコマンドを案内する
//   - スタンドアロン版（npm ではなく単体インストール）: 非対話モードなら自前でダウンロード更新する
//   - サンドボックス（コンテナ）内: ホスト側の更新機能を使う、またはホストでの更新を案内する
// 更新確認・再起動・スタンドアロン更新・インストール形態検出をモックして、分岐ごとの結果を検証する。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { setLanguageAsync } from '../../i18n/index.js';

// 【補足】モック関数をトップレベルで作り、下の vi.mock ファクトリから参照する。
// vi.mock は巻き上げ（hoist）されるが、ファクトリが実際に評価されるのは対象モジュールを import したとき
// （38 行付近の動的 import）なので、この時点で定義済みの変数を参照できる。
const checkForUpdatesDetailed = vi.fn();
const relaunchForUpdate = vi.fn();
const performStandaloneUpdate = vi.fn();
const getInstallationInfo = vi.fn();
const standaloneGuidanceLine =
  'Standalone install detected. Please rerun the standalone installer to update:';
const standaloneUpdateCommand =
  'curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash';
const standaloneUpdateMessage = `${standaloneGuidanceLine} ${standaloneUpdateCommand}`;
vi.mock('../utils/updateCheck.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/updateCheck.js')>()),
  checkForUpdatesDetailed,
}));
vi.mock('../../utils/processUtils.js', () => ({
  CUSTOM_SANDBOX_IMAGE_ENV_VAR: 'QWEN_CODE_CUSTOM_SANDBOX_IMAGE',
  HOST_UPDATE_RELAUNCH_ENV_VAR: 'QWEN_CODE_HOST_UPDATE_RELAUNCH',
  relaunchForUpdate,
}));
vi.mock('../standalone-update.js', () => ({
  performStandaloneUpdate,
}));
// Only the detector is stubbed; the real formatter runs so the composed
// content matches what /update actually emits.
// 日本語
// インストール形態の検出器（getInstallationInfo）だけを差し替え、整形処理は本物を動かす。
// そうすることで、組み立てられたメッセージが /update が実際に出す内容と一致する。
vi.mock('../../utils/installationInfo.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/installationInfo.js')>()),
  getInstallationInfo,
}));
// 【補足】モックを設定し終えてから動的 import（`await import(...)`）でテスト対象を読み込む。
// トップレベル await は ESM でのみ使える構文。
const { updateCommand } = await import('./update-command.js');

// 【補足】実行モードと設定 general.enableAutoUpdate（未指定なら undefined＝既定で有効）を指定して
// テスト用コンテキストを作るヘルパー。
function context(
  executionMode: 'interactive' | 'non_interactive' | 'acp',
  enableAutoUpdate?: boolean,
) {
  return createMockCommandContext({
    executionMode,
    services: {
      settings: {
        merged: { general: { enableAutoUpdate } },
      },
      config: {
        getProjectRoot: () => '/repo',
      },
    },
  });
}

describe('updateCommand', () => {
  // 【補足】既定では「1.2.3 に更新可能」「npm でのグローバルインストール」という状況にしておく。
  // サンドボックス関連の環境変数はテスト間で漏れないよう毎回削除する。
  beforeEach(() => {
    vi.clearAllMocks();
    relaunchForUpdate.mockReset();
    delete process.env['QWEN_CODE_CUSTOM_SANDBOX_IMAGE'];
    delete process.env['QWEN_CODE_HOST_UPDATE_RELAUNCH'];
    checkForUpdatesDetailed.mockResolvedValue({
      status: 'update',
      info: {
        message: 'Update available: 1.2.3',
        update: { latest: '1.2.3' },
      },
    });
    getInstallationInfo.mockReturnValue({
      isStandalone: false,
      updateCommand: 'npm install -g @qwen-code/qwen-code@latest',
    });
  });

  // 【補足】対話モードでは更新処理を親プロセスに引き渡し（relaunchForUpdate）、戻り値は undefined。
  // 設定値 enableAutoUpdate を書き換えないことも確認している。
  it('hands an interactive update off to the parent process', async () => {
    const commandContext = context('interactive');

    const result = await updateCommand.action!(commandContext, '');

    expect(result).toBeUndefined();
    expect(relaunchForUpdate).toHaveBeenCalledTimes(1);
    expect(
      commandContext.services.settings.merged.general?.enableAutoUpdate,
    ).toBeUndefined();
    expect(getInstallationInfo).toHaveBeenCalledWith('/repo', true);
  });

  // 【補足】非対話モードでは自動更新せず、最新バージョン指定の npm コマンドを案内する。
  it('returns the manual update command in non-interactive mode', async () => {
    const result = await updateCommand.action!(context('non_interactive'), '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Update available: 1.2.3\nRun the following to update:\n  npm install -g @qwen-code/qwen-code@1.2.3',
    });
    expect(relaunchForUpdate).not.toHaveBeenCalled();
  });

  // 【補足】自動更新が無効（enableAutoUpdate: false）なら対話モードでも案内だけにする。ユーザー設定を尊重するため。
  it('returns manual instructions in interactive mode when auto-update is disabled', async () => {
    const commandContext = context('interactive', false);

    const result = await updateCommand.action!(commandContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Update available: 1.2.3\nRun the following to update:\n  npm install -g @qwen-code/qwen-code@1.2.3',
    });
    expect(relaunchForUpdate).not.toHaveBeenCalled();
    expect(
      commandContext.services.settings.merged.general?.enableAutoUpdate,
    ).toBe(false);
  });

  // 【補足】スタンドアロン版でも自動更新が無効なら、更新は実行せずインストーラの再実行方法を案内する。
  it('does not update standalone installs in interactive mode when auto-update is disabled', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/tmp/qwen-code',
      updateMessage: standaloneUpdateMessage,
    });

    const result = await updateCommand.action!(
      context('interactive', false),
      '',
    );

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: `Update available: 1.2.3\n${standaloneGuidanceLine}\n ${standaloneUpdateCommand}`,
    });
    expect(getInstallationInfo).toHaveBeenCalledWith('/repo', false);
    expect(relaunchForUpdate).not.toHaveBeenCalled();
    expect(performStandaloneUpdate).not.toHaveBeenCalled();
  });

  it('hands standalone updates off to the parent process', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/tmp/qwen-code',
    });
    const commandContext = context('interactive');

    const result = await updateCommand.action!(commandContext, '');

    expect(result).toBeUndefined();
    expect(relaunchForUpdate).toHaveBeenCalledTimes(1);
  });

  // 【補足】再起動処理が例外を投げても、設定値 enableAutoUpdate を変更した状態で残さないこと。
  it('does not mutate enableAutoUpdate when relaunching throws', async () => {
    const commandContext = context('interactive');
    relaunchForUpdate.mockImplementation(() => {
      throw new Error('spawn failed');
    });

    await expect(updateCommand.action!(commandContext, '')).rejects.toThrow(
      'spawn failed',
    );
    expect(
      commandContext.services.settings.merged.general?.enableAutoUpdate,
    ).toBeUndefined();
  });

  // 【補足】更新コマンドを決められないインストール形態では、再インストールを促す案内に切り替える。
  it('falls back to manual guidance in interactive mode when auto-update cannot act', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: false,
    });

    const result = await updateCommand.action!(context('interactive'), '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Update available: 1.2.3\nManual update required. Please reinstall Qwen Code.',
    });
    expect(relaunchForUpdate).not.toHaveBeenCalled();
  });

  it('returns the manual update command in ACP mode', async () => {
    const result = await updateCommand.action!(context('acp'), '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Update available: 1.2.3\nRun the following to update:\n  npm install -g @qwen-code/qwen-code@1.2.3',
    });
  });

  // 【補足】ユーザーが独自のサンドボックスイメージを指定している場合、そのイメージはユーザー管理なので
  // 自動更新せず「イメージを更新して再起動して」と案内する。
  it('keeps explicitly configured sandbox images user-managed', async () => {
    process.env['QWEN_CODE_CUSTOM_SANDBOX_IMAGE'] =
      'example.com/custom-qwen:1.0.0';

    try {
      const result = await updateCommand.action!(context('interactive'), '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content:
          'Update available: 1.2.3\nThis session uses the custom sandbox image example.com/custom-qwen:1.0.0. Update that image and restart Qwen Code.',
      });
      expect(relaunchForUpdate).not.toHaveBeenCalled();
    } finally {
      delete process.env['QWEN_CODE_CUSTOM_SANDBOX_IMAGE'];
    }
  });

  // 【補足】コンテナ内で動作中でも、ホストが更新機能を提供していれば（環境変数 = 'true'）それを使う。
  it('uses the host update capability inside a container', async () => {
    process.env['QWEN_CODE_HOST_UPDATE_RELAUNCH'] = 'true';

    const result = await updateCommand.action!(context('interactive'), '');

    expect(result).toBeUndefined();
    expect(relaunchForUpdate).toHaveBeenCalledTimes(1);
  });

  // 【補足】ホスト更新が可能でも自動更新が無効なら、ホストで更新するよう案内だけする。
  it('respects disabled auto-update for a supported host installation', async () => {
    process.env['QWEN_CODE_HOST_UPDATE_RELAUNCH'] = 'true';

    const result = await updateCommand.action!(
      context('interactive', false),
      '',
    );

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Update available: 1.2.3\nUpdate Qwen Code on the host, then restart the sandbox.',
    });
    expect(relaunchForUpdate).not.toHaveBeenCalled();
  });

  it('shows manual guidance for an unsupported host installation', async () => {
    process.env['QWEN_CODE_HOST_UPDATE_RELAUNCH'] = 'false';

    const result = await updateCommand.action!(context('interactive'), '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Update available: 1.2.3\nUpdate Qwen Code on the host, then restart the sandbox.',
    });
    expect(relaunchForUpdate).not.toHaveBeenCalled();
  });

  // 【補足】インストール情報に専用メッセージ（例: npx 実行中なので更新不要）があれば、汎用の案内を付け足さない。
  it('does not append generic fallback when installation info has updateMessage', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: false,
      updateMessage: 'Running via npx, update not applicable.',
    });

    const result = await updateCommand.action!(context('non_interactive'), '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Update available: 1.2.3\nRunning via npx, update not applicable.',
    });
  });

  // 【補足】非対話モードのスタンドアロン版は、その場でダウンロード更新を行い結果を報告する。
  it('updates standalone installs in non-interactive mode', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/tmp/qwen-code',
    });
    performStandaloneUpdate.mockResolvedValue('done');

    const result = await updateCommand.action!(context('non_interactive'), '');

    expect(performStandaloneUpdate).toHaveBeenCalledWith(
      '/tmp/qwen-code',
      '1.2.3',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Update available: 1.2.3\nDownloading update...\nUpdate successful! The new version will be used on your next run.',
    });
  });

  it('does not update standalone installs in non-interactive mode when auto-update is disabled', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/tmp/qwen-code',
      updateMessage: standaloneUpdateMessage,
    });

    const result = await updateCommand.action!(
      context('non_interactive', false),
      '',
    );

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: `Update available: 1.2.3\n${standaloneGuidanceLine}\n ${standaloneUpdateCommand}`,
    });
    expect(getInstallationInfo).toHaveBeenCalledWith('/repo', false);
    expect(performStandaloneUpdate).not.toHaveBeenCalled();
  });

  // 【補足】スタンドアロン向けの案内文が i18n（多言語対応）で翻訳されることを確認する。
  // 言語を中国語にして実行し、finally で英語に戻して他テストへの影響を防ぐ。
  it('translates the standalone guidance line in the rendered /update output', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/tmp/qwen-code',
      updateMessage: standaloneUpdateMessage,
    });

    await setLanguageAsync('zh');
    try {
      const result = await updateCommand.action!(
        context('non_interactive', false),
        '',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: `Update available: 1.2.3\n检测到独立安装。请重新运行独立安装程序以更新：\n ${standaloneUpdateCommand}`,
      });
    } finally {
      await setLanguageAsync('en');
    }
  });

  // 【補足】実行中のバイナリは置き換えられないため、更新が「保留（deferred）」になり終了後に適用されるケース。
  it('returns deferred message when standalone update is not yet active', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/tmp/qwen-code',
    });
    performStandaloneUpdate.mockResolvedValue('deferred');

    const result = await updateCommand.action!(context('non_interactive'), '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Update available: 1.2.3\nDownloading update...\nUpdate downloaded. It will be applied after you exit this session.',
    });
  });

  it('returns an error when standalone update fails in non-interactive mode', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/tmp/qwen-code',
    });
    performStandaloneUpdate.mockRejectedValue(new Error('boom'));

    const result = await updateCommand.action!(context('non_interactive'), '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Update available: 1.2.3\nUpdate failed: boom',
    });
  });

  it('returns manual reinstall guidance when no update command is available', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: false,
    });

    const result = await updateCommand.action!(context('non_interactive'), '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Update available: 1.2.3\nManual update required. Please reinstall Qwen Code.',
    });
  });

  // 【補足】ここから下は更新確認そのものの結果（最新 / 確認失敗 / 確認スキップ）の扱い。
  // 更新がない・確認できない場合はインストール形態を調べる必要がないので getInstallationInfo は呼ばれない。
  it('returns the current version when no update is available', async () => {
    checkForUpdatesDetailed.mockResolvedValue({
      status: 'up-to-date',
      currentVersion: '1.0.0',
    });

    const result = await updateCommand.action!(context('non_interactive'), '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Qwen Code 1.0.0 is up to date!',
    });
  });

  it('returns an error when the update check fails', async () => {
    checkForUpdatesDetailed.mockResolvedValue({
      status: 'error',
      error: new Error('registry unavailable'),
    });

    const result = await updateCommand.action!(context('non_interactive'), '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        'Failed to check for updates (registry error). Please check your network or registry configuration.',
    });
    expect(getInstallationInfo).not.toHaveBeenCalled();
  });

  it('returns an error when the update check is skipped', async () => {
    checkForUpdatesDetailed.mockResolvedValue({
      status: 'skipped',
      reason: 'development mode',
    });

    const result = await updateCommand.action!(context('non_interactive'), '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Unable to check for updates: development mode',
    });
    expect(getInstallationInfo).not.toHaveBeenCalled();
  });
});
