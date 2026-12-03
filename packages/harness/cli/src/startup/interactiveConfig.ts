/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/core';

// 【補足】このファイルの役割: 対話型 UI（TUI）でだけ有効にする Config の機能
// （組み込みプラグインなど）をオンにする共通処理。
// 呼び出し元: packages/harness/cli/src/startup/route/interactiveRouteRunner.ts（初回起動）と
// packages/harness/cli/src/interactiveProjectRuntime.ts（プロジェクト切替時の再構築）。

/** 首次启动与项目重建共用 TUI 的能力开关，必须在 Config 初始化前调用。 */
// （上の中国語コメントの訳）初回起動とプロジェクト再構築で共用する TUI の機能スイッチ。
// Config の初期化より前に呼び出す必要がある。
// 【補足】localSession が true（ローカルで動くセッション）のときだけプラグインを
// 再読み込みする。`config.reloadPlugins?.()` の `?.` は、メソッドが未定義なら呼び出さずに
// undefined を返すオプショナル呼び出し。
export async function enableInteractiveConfigFeatures(
  config: Config,
  { localSession }: { localSession: boolean },
): Promise<void> {
  config.enableBuiltinPluginsForTui();
  if (localSession) {
    // Config was loaded before TUI admission. Reload plugins before Skills
    // initialization, both at startup and after a project rebuild.
    // TUI への移行前に Config は読み込み済み。起動時もプロジェクトの
    // 再ビルド後も、Skills の初期化前にプラグインを再読み込みする。
    await config.reloadPlugins?.();
  }
}
