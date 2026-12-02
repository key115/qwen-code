/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `@qwen-code/core/plugin-management` サブパスの公開窓口。
// プラグイン管理（インストール・有効化・移行・設定アクセス）関連の API だけを公開する。
// メインの index.ts を読み込むと core 全体が評価されるため、プラグイン管理 UI など
// 必要な部分だけを使う側（例: packages/harness/cli/src/ui/components/PluginBrowser/
// usePluginManager.ts）はこのサブパスから import する。
export * from './src/plugins/management/pluginManagement.js';
export { migrateLegacyPluginIdentities } from './src/plugins/management/migrateLegacyPluginIdentities.js';
export { loadSessionPluginRuntime } from './src/plugins/management/sessionPluginRuntime.js';
export { getPluginDisplayLabel } from './src/plugins/management/pluginManager.js';
export {
  createCorePluginManager,
  createPluginSettingsAccessor,
} from './src/plugins/management/pluginManagerSettings.js';
