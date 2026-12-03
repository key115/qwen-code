/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/core';
import type { Settings } from '../config/settings.js';
import { registerCleanup } from '../utils/cleanup.js';
import {
  cancelDeferredStartupCleanup,
  startDeferredStartupCleanup,
} from '../utils/deferredStartupTasks.js';
import {
  runAfterAuthAttemptStartup as runAfterAuthAttemptStartupLifecycle,
  runAfterConfigInitializedStartup as runAfterConfigInitializedStartupLifecycle,
} from '../core/startupLifecycle.js';
import type { StartupCleanupPhase, StartupPolicy } from './startupPolicy.js';

// 【補足】このファイルの役割: 起動ポリシー（startupPolicy.ts）に従って、
// 「遅延実行する起動時クリーンアップ（古いセッション用ディレクトリの掃除など。utils/deferredStartupTasks.ts）」を適切なタイミング
// （モード入口直後 / SDK 初期化後 / 初回描画後）で開始し、認証後・Config 初期化後の
// ライフサイクル処理（core/startupLifecycle.ts）を呼び出す調整役。
// 生成元: packages/harness/cli/src/startup/rootCommandHandler.ts（new StartupCoordinator）。
// 利用先: startup/options/*.ts の startAfterModeEntryCleanup() など。
// 【補足】constructor 引数の `readonly policy` / `private readonly settings` は
// パラメータプロパティ（parameter properties）で、宣言とフィールド代入を同時に行う
// TypeScript の省略記法（Java ならフィールド宣言＋コンストラクタでの this.x = x に相当）。
export class StartupCoordinator {
  constructor(
    readonly policy: StartupPolicy,
    private readonly settings: Settings,
  ) {}

  // 【補足】ポリシーで指定されたクリーンアップ段階と一致する呼び出しの時だけ、遅延
  // クリーンアップを開始する。各段階のメソッドは何度呼ばれても、該当段階以外では何もしない。
  private startCleanupForPhase(
    phase: StartupCleanupPhase,
    config: Config | undefined,
    options: { includeProjectCleanup?: boolean } = {},
  ): void {
    if (this.policy.cleanup.phase !== phase) {
      return;
    }
    startDeferredStartupCleanup(this.settings, config, {
      delayMs: this.policy.cleanup.delayMs,
      ref: this.policy.cleanup.ref,
      ...options,
    });
  }

  /** 无进程级 Config 的入口（ACP）只跑不依赖项目目录的全局清理。 */
  // （上の中国語コメントの訳）プロセス単位の Config を持たない入口（ACP）では、
  // プロジェクトディレクトリに依存しないグローバルなクリーンアップだけを実行する。
  startAfterModeEntryCleanup(config?: Config): void {
    this.startCleanupForPhase('afterModeEntry', config);
  }

  startAfterSdkInitializeCleanup(config: Config): void {
    this.startCleanupForPhase('afterSdkInitialize', config);
  }

  startAfterFirstRenderCleanup(
    config: Config,
    options: { includeProjectCleanup?: boolean } = {},
  ): void {
    this.startCleanupForPhase('afterFirstRender', config, options);
  }

  // 【補足】プロセス終了時に、まだ走っていない遅延クリーンアップを取り消すよう登録する。
  registerStartupCleanupOnExit(): void {
    registerCleanup(() => {
      cancelDeferredStartupCleanup(this.settings);
    });
  }

  async runAfterAuthAttemptStartup(config: Config): Promise<void> {
    await runAfterAuthAttemptStartupLifecycle(config);
  }

  async runAfterConfigInitializedStartup(config: Config): Promise<boolean> {
    return runAfterConfigInitializedStartupLifecycle(config);
  }
}

// 【補足】クラスを経由せず直接呼べるよう、ライフサイクル関数を元の名前で再エクスポートする。
export {
  runAfterAuthAttemptStartupLifecycle as runAfterAuthAttemptStartup,
  runAfterConfigInitializedStartupLifecycle as runAfterConfigInitializedStartup,
};
