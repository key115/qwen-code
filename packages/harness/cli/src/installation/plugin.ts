/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { runLogger, type BuiltinPluginContext } from '@qwen-code/core';
import type { AppPlugin } from '../app-plugins/types.js';
import { qwenInstallationCommands } from './qwen/commands.js';
import { AUTO_UPDATE_DELAY_MS } from './update/updateTypes.js';

// 【補足】このファイルの役割: Qwen のインストール管理をアプリプラグインとして CLI に組み込む。
// - 登録元: src/framework/*AppFramework.ts（tuiAppFramework.ts、headlessAppFramework.ts など）が
//   new QwenInstallationPlugin() をプラグイン一覧に加える。
// - getTerminalCommands(): `qwen install / update / rollback / configure-path` の
//   サブコマンド定義（qwen/commands.ts）を返す。
// - initialize(): 対話モード（TUI）のときだけ、起動の 8 秒後（AUTO_UPDATE_DELAY_MS）に
//   バックグラウンドで更新を確認し、設定に応じて通知または自動更新する。
// - 更新処理の実体は qwen/operations.ts。重いモジュールは必要になるまで動的 import で遅延読み込みする。

/** Qwen product composition; native execution remains in the common service. */
// Qwen 製品の構成を組み立てる。ネイティブ処理の実行は共通のサービスが担当する。
export class QwenInstallationPlugin implements AppPlugin {
  readonly apiVersion = 1 as const;
  readonly id: string = 'qwen-installation';
  private initialized = false;
  private disposed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private removeAbortListener?: () => void;

  constructor(private readonly workspaceRoot = process.cwd()) {}

  getTerminalCommands() {
    return qwenInstallationCommands();
  }

  // 【補足】二重初期化や破棄後の初期化を防ぐ。context.signal（AbortSignal）が中断されたら
  // タイマーを止めて破棄状態にする。DEV=true（ソースから実行する開発モード）や
  // 非対話モードでは自動更新を開始しない。start() は待たずに投げっぱなし（void）にし、
  // 失敗はデバッグログに残すだけでアプリの起動を妨げない。
  async initialize(context: BuiltinPluginContext): Promise<void> {
    if (this.initialized || this.disposed) return;
    this.initialized = true;
    const cancel = () => {
      this.disposed = true;
      if (this.timer) clearTimeout(this.timer);
      this.timer = undefined;
    };
    if (context.signal?.aborted) cancel();
    else context.signal?.addEventListener('abort', cancel, { once: true });
    this.removeAbortListener = () =>
      context.signal?.removeEventListener('abort', cancel);
    if (context.mode !== 'interactive' || process.env['DEV'] === 'true') return;
    void this.start(context).catch((error) =>
      runLogger.debug('[Qwen update] Startup failed', error),
    );
  }

  private async start(context: BuiltinPluginContext): Promise<void> {
    await context.whenReady();
    if (this.disposed || context.signal?.aborted) return;
    // Builds without a release source never poll an implicit remote service.
    // リリースの取得先を設定していないビルドが、暗黙に外部サービスを定期確認することはない。
    const { getQwenReleaseBaseURL } = await import('./qwen/paths.js');
    try {
      getQwenReleaseBaseURL();
    } catch {
      return;
    }
    // 【補足】unref() により、このタイマーだけが残っていてもプロセスの終了を妨げない。
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.checkForUpdate(context).catch((error) =>
        runLogger.debug('[Qwen update] Skipped/failed', error),
      );
    }, AUTO_UPDATE_DELAY_MS);
    this.timer.unref?.();
  }

  // 【補足】バックグラウンドの更新確認の流れ:
  // 1. 設定（ワークスペース設定に起動時設定を上書きでマージ）を読む。自動更新と通知が
  //    両方 false なら何もしない。
  // 2. ロールバック後の一時停止中（isPaused）なら何もしない。
  // 3. installation.check() で最新版を確認し、新しい版がなければ終了。
  // 4. 時間が経っているので設定と一時停止を読み直す。
  // 5. enableAutoUpdate === false なら通知だけ出す。そうでなければ update({ automatic: true })
  //    を実行し、結果を updateEventEmitter（UI 側が購読）に送る。
  // 各 await の後で active() を確認し、途中で破棄・中断されたら以降の処理をやめる。
  private async checkForUpdate(context: BuiltinPluginContext): Promise<void> {
    const active = () => !this.disposed && !context.signal?.aborted;
    if (!active()) return;
    const readSettings = async () => ({
      ...((await context.runtime?.getSetting(this.workspaceRoot, 'general')) as
        | { enableAutoUpdate?: boolean; enableAutoUpdateNotification?: boolean }
        | undefined),
      ...(context.getLaunchSetting('general') as
        | { enableAutoUpdate?: boolean; enableAutoUpdateNotification?: boolean }
        | undefined),
    });
    let settings = await readSettings();
    if (
      !active() ||
      (settings.enableAutoUpdate === false &&
        settings.enableAutoUpdateNotification === false)
    )
      return;
    const { createQwenInstallation } = await import('./qwen/operations.js');
    const installation = createQwenInstallation();
    if (await installation.isPaused()) return;
    const info = await installation.check();
    if (!active() || !info.available) return;
    settings = await readSettings();
    if (!active() || (await installation.isPaused())) return;
    const { updateEventEmitter } = await import(
      '../utils/updateEventEmitter.js'
    );
    if (settings.enableAutoUpdate === false) {
      if (settings.enableAutoUpdateNotification !== false)
        updateEventEmitter.emit('update-received', {
          message: `Qwen Code update available: ${info.current} → ${info.latest}`,
          update: {
            current: info.current,
            latest: info.latest,
            name: '@qwen-code/qwen-code',
          },
        });
      return;
    }
    updateEventEmitter.emit('update-received', {
      message: `Updating Qwen Code to ${info.latest}`,
      isUpdating: true,
      update: {
        current: info.current,
        latest: info.latest,
        name: '@qwen-code/qwen-code',
      },
    });
    try {
      const result = await installation.update({
        version: info.latest,
        automatic: true,
      });
      updateEventEmitter.emit('update-success', {
        message: result.changed
          ? `Qwen Code updated to ${result.version}. The next run uses this version.`
          : `Qwen Code remains at ${result.version}. No update was applied.`,
      });
    } catch (error) {
      updateEventEmitter.emit('update-failed', {
        message: `Qwen Code update failed: ${error instanceof Error ? error.message : String(error)}`,
      });
      throw error;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.removeAbortListener?.();
    this.removeAbortListener = undefined;
  }
}
