/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Existing host services for standalone product commands; the root entry stays lightweight. */
// 日本語訳: 製品の独立コマンド向けに、既存のホストサービスを公開する。ルートエントリーは軽量のまま保つ。
// 【補足】このファイルの役割: package.json の exports "./command-runtime" の実体。
// CLI 終了処理（exitCli）と、更新パッケージのダウンロード・SHA-256 検証・HTTPS 強制のヘルパーを
// 製品側コマンド（インストール/自己更新など）から使えるように再公開する。
// enforceHTTPS / verifySHA256 は改ざん・中間者攻撃を防ぐためのセキュリティ上の要（src/installation/update/manifest.ts）。
export { exitCli } from './src/utils/exitCli.js';
export {
  downloadFile,
  verifySHA256,
  enforceHTTPS,
} from './src/installation/update/manifest.js';
