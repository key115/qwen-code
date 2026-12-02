/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/** Standalone command settings and the Core operations used by product hosts. */
// 日本語訳: 製品ホストが使う、独立コマンド用の設定と Core のプラグイン管理操作を公開する。
// 【補足】このファイルの役割: package.json の exports "./plugin-management" の実体。
// `export * as operations from ...` は、Core のプラグイン管理モジュールの全 export を
// `operations` という 1 つの名前空間オブジェクトにまとめて公開する ESM 構文（利用側は operations.xxx() と呼ぶ）。
// 設定サービスの生成（createCliSettingsService）や --settings 系フラグの解決ヘルパーも併せて公開する。
export * as operations from '@qwen-code/core/plugin-management';
export {
  createCliSettingsService,
  resolveCommandSettings,
} from './src/config/createCliSettingsService.js';
export {
  getFlagSettingsInput,
  getFlagSettingsPath,
  restoreLoadedEnvironment,
  type SettingSource,
} from './src/config/settings.js';
