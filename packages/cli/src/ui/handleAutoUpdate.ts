/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 起動時の更新チェック結果（UpdateObject）を受けて自動更新を実行し、
// その進捗・結果を updateEventEmitter 経由で UI に通知する。
// - handleAutoUpdate: インストール方法（npm / Homebrew / スタンドアロン等）に応じて更新コマンドを
//   子プロセスで実行する。呼び出し元: startup/startup-prefetch.ts、ui/update-relaunch.ts。
// - setUpdateHandler: updateEventEmitter のイベントを購読し、履歴（チャット欄）へ通知メッセージを追加する。
//   呼び出し元: ui/AppContainer.tsx、ui/opentui/use-update-notice-flush.ts。
// イベント名: 'update-received' / 'update-success' / 'update-failed' / 'update-info'。

import semver from 'semver';
import type { UpdateObject } from './utils/updateCheck.js';
import type { LoadedSettings } from '../config/settings.js';
import {
  getHomebrewLatestVersion,
  getInstallationInfo,
  PackageManager,
  resolveUpdateCommand,
} from '../utils/installationInfo.js';
import { updateEventEmitter } from '../utils/updateEventEmitter.js';
import type { HistoryItemWithoutId } from './types.js';
import { MessageType } from './types.js';
import { spawnWrapper } from '../utils/spawnWrapper.js';
import { performStandaloneUpdate } from './standalone-update.js';
import { t } from '../i18n/index.js';
import type { spawn } from 'node:child_process';
import os from 'node:os';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import { getNpmNodePath } from '../utils/npm-runtime.js';

const debugLogger = createDebugLogger('AUTO_UPDATE');

const UPDATE_SUCCESS_MESSAGE =
  'Update successful! The new version will be used on your next run.';
const UPDATE_FAILED_MESSAGE =
  'Automatic update failed. Please try updating manually.';

// 【補足】戻り値: info が null・通知のみ・スタンドアロン更新（結果は非同期にイベント通知）・
// 更新コマンドなしの場合は undefined。更新コマンドを子プロセスで実行した場合は成功/失敗を boolean で返す。
// spawnFn はテストで差し替えるための依存性注入（既定は spawnWrapper）。
export async function handleAutoUpdate(
  info: UpdateObject | null,
  settings: LoadedSettings,
  projectRoot: string,
  spawnFn: typeof spawn = spawnWrapper,
): Promise<boolean | undefined> {
  if (!info) {
    return;
  }

  // enableAutoUpdate is checked in llm.tsx before calling this function,
  // so if we get here, auto-update is enabled (or undefined, which defaults to enabled).
  // enableAutoUpdate はこの関数を呼ぶ前に llm.tsx でチェック済みなので、ここに来た時点で
  // 自動更新は有効（または未定義で、既定では有効扱い）である。
  // 【注意: 実装との差異】llm.tsx は現在のリポジトリに存在しない（古い記述）。現在の呼び出し元は
  // startup/startup-prefetch.ts と ui/update-relaunch.ts。
  // 【推測】呼び出し元に依らず安全側に倒すため、ここで設定を再確認している。
  const isAutoUpdateEnabled =
    settings.merged.general?.enableAutoUpdate !== false;

  const installationInfo = getInstallationInfo(
    projectRoot,
    isAutoUpdateEnabled,
  );

  if (installationInfo.packageManager === PackageManager.HOMEBREW) {
    const installedVersion = semver.coerce(info.update.current)?.version;
    const brewLatestVersion = semver.coerce(
      (await getHomebrewLatestVersion()) ?? undefined,
    )?.version;
    // The startup check resolves "latest" from the npm registry regardless of
    // installation type, but a Homebrew install can only be updated through
    // Homebrew. While the formula lags npm `latest`, `brew upgrade` is a
    // no-op and this notification would repeat on every startup with no way
    // to clear it (#9493) — notify only when local Homebrew metadata reports
    // something newer than the installed version. When the Homebrew version
    // cannot be determined, fall through and keep the previous behavior.
    // 起動時のチェックはインストール方法に関係なく npm レジストリから "latest" を解決するが、
    // Homebrew でのインストールは Homebrew 経由でしか更新できない。Formula が npm の `latest` より
    // 遅れている間は `brew upgrade` が何もせず、この通知が起動のたびに消せないまま繰り返される（#9493）。
    // そのため、ローカルの Homebrew メタデータがインストール済みより新しいバージョンを報告した場合のみ通知する。
    // Homebrew のバージョンが判定できない場合は、そのまま下へ進み従来の挙動を維持する。
    // 【補足】semver.coerce は "v1.2.3-foo" のような緩い文字列から正規のバージョンを取り出す。
    if (
      installedVersion &&
      brewLatestVersion &&
      !semver.gt(brewLatestVersion, installedVersion)
    ) {
      return;
    }
  }

  let combinedMessage = info.message;
  if (installationInfo.updateMessage) {
    combinedMessage += `\n${t(installationInfo.updateMessage)}`;
  }

  // 【補足】まず「更新があります」通知を出す。以降はインストール方法ごとに実際の更新処理を分岐する。
  updateEventEmitter.emit('update-received', {
    message: combinedMessage,
  });

  // 【補足】スタンドアロン版（同梱インストーラー版）は専用の更新処理を非同期で実行し、結果は
  // イベントで通知する（この関数自体は待たずに undefined を返す）。'deferred' はセッション終了後に適用される場合。
  if (
    installationInfo.isStandalone &&
    installationInfo.standaloneDir &&
    isAutoUpdateEnabled
  ) {
    performStandaloneUpdate(installationInfo.standaloneDir, info.update.latest)
      .then((result) => {
        const message =
          result === 'deferred'
            ? t(
                'Update downloaded. It will be applied after you exit this session.',
              )
            : t(
                'Update successful! The new version will be used on your next run.',
              );
        updateEventEmitter.emit('update-success', { message });
      })
      .catch((err: Error) => {
        updateEventEmitter.emit('update-failed', {
          message: t(
            'Automatic update failed: {{error}}. Re-run the installer to update manually.',
            { error: err.message },
          ),
        });
      });
    return;
  }

  // Don't automatically run the update if auto-update is disabled or no update command
  // 自動更新が無効、または更新コマンドがない場合は、自動では更新を実行しない
  // 【補足】ここから実行コマンドの組み立て:
  // - npm 管理のインストール: 現在の CLI エントリ（process.argv[1]）を Node で再起動し、
  //   環境変数 QWEN_CODE_MANAGED_NPM_UPDATE_VERSION を渡す。cli.ts がこれを検知して
  //   utils/managed-npm-update.js の installManagedNpmUpdate を実行する（detached で親と切り離す）。
  // - それ以外: Windows は cmd.exe /c、その他は bash -c で更新コマンド文字列を実行する。
  // `as const` は stdio 配列をタプル型（読み取り専用のリテラル型）として固定し、spawn の型に合わせるため。
  if (!installationInfo.updateCommand || !isAutoUpdateEnabled) {
    return;
  }
  const updateCommand = resolveUpdateCommand(
    installationInfo.updateCommand,
    info.update.latest,
  );
  const platform = os.platform();
  const isWindows = platform === 'win32';
  const isManagedNpmUpdate =
    installationInfo.packageManager === PackageManager.NPM;
  const command = isManagedNpmUpdate
    ? getNpmNodePath()
    : isWindows
      ? 'cmd.exe'
      : 'bash';
  const commandArgs = isManagedNpmUpdate
    ? [process.argv[1]!]
    : isWindows
      ? ['/c', updateCommand]
      : ['-c', updateCommand];
  const updateProcess = spawnFn(command, commandArgs, {
    ...(isManagedNpmUpdate
      ? {
          detached: true,
          env: {
            ...process.env,
            QWEN_CODE_MANAGED_NPM_UPDATE_VERSION: info.update.latest,
          },
          stdio: ['ignore', 'ignore', 'pipe'] as const,
          windowsHide: true,
        }
      : { stdio: ['pipe', 'ignore', 'pipe'] as const }),
  });
  // 【補足】失敗時のエラーメッセージ用に標準エラー出力を蓄積する。
  let errorOutput = '';
  updateProcess.stderr?.on('data', (data) => {
    errorOutput += data.toString();
  });

  // 【補足】子プロセスの 'close'（終了コード）と 'error'（起動失敗等）のどちらか先に来た方で一度だけ確定する。
  // settled フラグで二重通知を防ぐ。終了コード 0 なら成功イベント、それ以外は失敗イベントを出す。
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      try {
        if (error) throw error;
        updateEventEmitter.emit('update-success', {
          message: t(UPDATE_SUCCESS_MESSAGE),
        });
        resolve(true);
      } catch (error) {
        debugLogger.warn('Automatic update failed:', error);
        updateEventEmitter.emit('update-failed', {
          message: t(UPDATE_FAILED_MESSAGE),
        });
        resolve(false);
      }
    };
    updateProcess.once('close', (code) => {
      finish(
        code === 0
          ? undefined
          : new Error(
              `Command failed: ${updateCommand}; stderr: ${errorOutput.trim()}`,
            ),
      );
    });
    updateProcess.once('error', (error) => {
      finish(error);
    });
  });
}

// 【補足】更新イベントを UI の履歴に反映するハンドラーを登録する。
// isIdleRef.current が false（モデル応答中など）の間は通知を pendingNotifications に溜め、
// 呼び出し側が flush() を呼んだ時点でまとめて追加する（応答表示の途中に割り込まないため）。
// 戻り値の cleanup はイベント購読解除（React の useEffect のクリーンアップで呼ぶ想定）。
export function setUpdateHandler(
  addItem: (item: HistoryItemWithoutId, timestamp: number) => void,
  setUpdateInfo: (info: UpdateObject | null) => void,
  isIdleRef: { current: boolean } = { current: true },
) {
  let successfullyInstalled = false;
  const pendingNotifications: HistoryItemWithoutId[] = [];

  const addItemOrDefer = (item: HistoryItemWithoutId) => {
    if (isIdleRef.current) {
      addItem(item, Date.now());
    } else {
      pendingNotifications.push(item);
    }
  };

  const handleUpdateReceived = (info: UpdateObject) => {
    setUpdateInfo(info);
    const savedMessage = info.message;
    // 【補足】60 秒後にまだ更新が成功していなければ、更新案内メッセージを履歴に残し、
    // 通知バナー（updateInfo）を消す。
    setTimeout(() => {
      if (!successfullyInstalled) {
        addItemOrDefer({
          type: MessageType.INFO,
          text: savedMessage,
        });
      }
      setUpdateInfo(null);
    }, 60000);
  };

  const handleUpdateFailed = (data?: {
    message?: string;
    severity?: 'error' | 'warning';
  }) => {
    setUpdateInfo(null);
    addItemOrDefer({
      // Background update-check failures are emitted with severity 'warning'
      // (#7049); actual update installation failures stay errors.
      // バックグラウンドの更新チェック失敗は severity 'warning' で発行される（#7049）。
      // 実際の更新インストールの失敗はエラーのままとする。
      type:
        data?.severity === 'warning' ? MessageType.WARNING : MessageType.ERROR,
      text: data?.message ?? t(UPDATE_FAILED_MESSAGE),
    });
  };

  const handleUpdateSuccess = (data?: { message?: string }) => {
    successfullyInstalled = true;
    setUpdateInfo(null);
    addItemOrDefer({
      type: MessageType.INFO,
      text: data?.message ?? t(UPDATE_SUCCESS_MESSAGE),
    });
  };

  const handleUpdateInfo = (data: { message: string }) => {
    addItemOrDefer({
      type: MessageType.INFO,
      text: data.message,
    });
  };

  updateEventEmitter.on('update-received', handleUpdateReceived);
  updateEventEmitter.on('update-failed', handleUpdateFailed);
  updateEventEmitter.on('update-success', handleUpdateSuccess);
  updateEventEmitter.on('update-info', handleUpdateInfo);

  const cleanup = () => {
    updateEventEmitter.off('update-received', handleUpdateReceived);
    updateEventEmitter.off('update-failed', handleUpdateFailed);
    updateEventEmitter.off('update-success', handleUpdateSuccess);
    updateEventEmitter.off('update-info', handleUpdateInfo);
    pendingNotifications.length = 0;
  };

  const flush = () => {
    while (pendingNotifications.length > 0) {
      const item = pendingNotifications.shift()!;
      addItem(item, Date.now());
    }
  };

  return { cleanup, flush };
}
