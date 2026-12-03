/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プラグイン画面（PluginBrowser）が「プロジェクト単位のプラグイン」を
// 解決するときの基準ディレクトリを決める。
// - 呼び出し元: usePluginManager.ts と useInstalledPluginItems.ts。
// - Worktree に入ると process.cwd() は worktree 側に変わるが、プロジェクトに紐づくプラグインは
//   元のプロジェクトディレクトリ（getSessionArtifactProjectRoot）を基準にしないと見え方が変わってしまう。
// - Config がない（null/undefined）場合だけ process.cwd() にフォールバックする。
import type { Config } from '@qwen-code/core';

/** 项目插件的适用范围始终以原项目目录为准。 */
// プロジェクトのプラグインの適用範囲は、常に元のプロジェクトディレクトリを基準とする。
// 【補足】`Pick<Config, '...'>` は Config 型から指定メソッドだけを抜き出した型。
// 必要最小限のメソッドだけ要求するので、テストでは小さなモックオブジェクトを渡せる。
export function getPluginBrowserCwd(
  config: Pick<Config, 'getSessionArtifactProjectRoot'> | null | undefined,
): string {
  return config?.getSessionArtifactProjectRoot() ?? process.cwd();
}
