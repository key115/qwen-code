/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/update` コマンドの定義。Qwen Code の新バージョンを確認し、可能ならインストールする。
// 全モード（対話・非対話・ACP）で使え、状況ごとに挙動が分かれる:
// 1. 更新確認（checkForUpdatesDetailed）: 最新 / 確認失敗 / スキップならメッセージを返して終了。
// 2. 対話モード: カスタムサンドボックスイメージ使用中ならイメージ更新を案内、サンドボックス内なら
//    ホスト側での更新（再起動 relaunchForUpdate）または手動更新を案内、自動更新可能なら
//    relaunchForUpdate() でプロセスを再起動して更新させる（戻り値なしでプロセスは終了する）。
// 3. 上記以外（非対話/ACP など）でスタンドアロン版（単体バイナリ配布）なら performStandaloneUpdate() でその場で更新。
// 4. それ以外は手動更新手順（npm などのコマンド）を表示する。
// 起動時の更新通知は packages/cli/src/startup/startup-prefetch.ts が同じ判定ロジックで行っている。

import type { SlashCommand } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';

export const updateCommand: SlashCommand = {
  name: 'update',
  get description() {
    return t('Check for Qwen Code updates and install if available');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (context) => {
    // 【補足】動的 import（import()）で必要なモジュールを実行時に読み込む。起動時の読み込みコストを避け、
    // /update を実行したときだけロードするため。Promise.all で 4 つを並列に読み込み、
    // 配列の分割代入で各モジュールの必要なエクスポートを取り出している。
    const [
      { checkForUpdatesDetailed, describeUpdateCheckFailure },
      {
        CUSTOM_SANDBOX_IMAGE_ENV_VAR,
        HOST_UPDATE_RELAUNCH_ENV_VAR,
        relaunchForUpdate,
      },
      { performStandaloneUpdate },
      installationInfo,
    ] = await Promise.all([
      import('../utils/updateCheck.js'),
      import('../../utils/processUtils.js'),
      import('../standalone-update.js'),
      import('../../utils/installationInfo.js'),
    ]);
    const { formatUpdateInstructions, getInstallationInfo } = installationInfo;

    const settings = context.services.settings;
    const projectRoot = context.services.config?.getProjectRoot();

    const updateCheck = await checkForUpdatesDetailed();

    if (updateCheck.status === 'up-to-date') {
      const msg = t('Qwen Code {{version}} is up to date!', {
        version: updateCheck.currentVersion,
      });
      return {
        type: 'message' as const,
        messageType: 'info' as const,
        content: msg,
      };
    }

    if (updateCheck.status === 'error') {
      return {
        type: 'message' as const,
        messageType: 'error' as const,
        content: t(
          'Failed to check for updates ({{reason}}). Please check your network or registry configuration.',
          { reason: describeUpdateCheckFailure(updateCheck.error) },
        ),
      };
    }

    if (updateCheck.status === 'skipped') {
      return {
        type: 'message' as const,
        messageType: 'error' as const,
        content: t('Unable to check for updates: {{reason}}', {
          reason: updateCheck.reason,
        }),
      };
    }

    // 【補足】ここに来るのは status === 'update'（新バージョンあり）の場合のみ。
    // 設定 general.enableAutoUpdate が明示的に false でなければ自動更新を有効とみなす。
    const info = updateCheck.info;
    const isAutoUpdateEnabled =
      settings.merged.general?.enableAutoUpdate !== false;
    const installInfo = getInstallationInfo(
      projectRoot || process.cwd(),
      isAutoUpdateEnabled,
    );
    // 【補足】手動更新の案内メッセージを作る関数。インストール方法（npm、Homebrew など）に応じた手順を
    // formatUpdateInstructions() が返し、各行を t() で翻訳する。
    const manualInstructions = () => {
      const lines = [
        info.message,
        ...formatUpdateInstructions(installInfo, info.update.latest).map(
          (line) => t(line),
        ),
      ];
      return {
        type: 'message' as const,
        messageType: 'info' as const,
        content: lines.join('\n'),
      };
    };

    if (context.executionMode === 'interactive' && projectRoot) {
      const customSandboxImage = process.env[CUSTOM_SANDBOX_IMAGE_ENV_VAR];
      if (customSandboxImage) {
        return {
          type: 'message' as const,
          messageType: 'info' as const,
          content: `${info.message}\n${t(
            'This session uses the custom sandbox image {{image}}. Update that image and restart Qwen Code.',
            { image: customSandboxImage },
          )}`,
        };
      }
      // 【補足】サンドボックス内で動いているときは、サンドボックスの起動側（packages/cli/src/serve/sandbox.ts など）
      // がこの環境変数を渡す。'true' ならホスト側で更新して再起動できるので relaunchForUpdate() を呼ぶ。
      // それ以外の値が設定されていれば、ホスト側で手動更新してもらうよう案内する。
      const hostUpdateRelaunch = process.env[HOST_UPDATE_RELAUNCH_ENV_VAR];
      if (hostUpdateRelaunch === 'true' && isAutoUpdateEnabled) {
        await relaunchForUpdate();
        return;
      }
      if (hostUpdateRelaunch !== undefined) {
        return {
          type: 'message' as const,
          messageType: 'info' as const,
          content: `${info.message}\n${t(
            'Update Qwen Code on the host, then restart the sandbox.',
          )}`,
        };
      }
      // 【補足】更新コマンドが分かる（npm グローバルなど）か、スタンドアロン版でインストール先が分かれば自動更新できる。
      const canAutoUpdate =
        installInfo.updateCommand ||
        (installInfo.isStandalone && installInfo.standaloneDir);
      if (isAutoUpdateEnabled && canAutoUpdate) {
        await relaunchForUpdate();
        return;
      }
      return manualInstructions();
    }

    if (
      isAutoUpdateEnabled &&
      installInfo.isStandalone &&
      installInfo.standaloneDir
    ) {
      try {
        const result = await performStandaloneUpdate(
          installInfo.standaloneDir,
          info.update.latest,
        );
        // 【補足】'done' なら置き換え完了（次回起動から新版）、それ以外はダウンロード済みでセッション終了後に適用される。
        // 【推測】実行中のバイナリはその場で置き換えられない場合があるため。
        const message =
          result === 'done'
            ? t(
                'Update successful! The new version will be used on your next run.',
              )
            : t(
                'Update downloaded. It will be applied after you exit this session.',
              );
        return {
          type: 'message' as const,
          messageType: 'info' as const,
          content: `${info.message}\n${t('Downloading update...')}\n${message}`,
        };
      } catch (err) {
        const message = t('Update failed: {{error}}', {
          error: err instanceof Error ? err.message : String(err),
        });
        return {
          type: 'message' as const,
          messageType: 'error' as const,
          content: `${info.message}\n${message}`,
        };
      }
    }

    // Non-interactive / ACP mode: report the available update and manual command.
    // 非対話 / ACP モード: 利用可能な更新と、手動で更新するためのコマンドを伝える。
    return manualInstructions();
  },
};
