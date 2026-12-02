/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Host-owned settings/update-display types used by installation products.
 * Runtime exit and update events already live at @qwen-code/cli; reuse that
 * entry. Do not add execution helpers or commercial runtime forwarding here.
 * New exports require an actual host caller and boundary review, not just a move.
 * This comment documents intent rather than enforcing access.
 *
 * 日本語
 * インストール系製品が使う、ホスト所有の設定型・更新表示型。
 * 実行時の終了イベントや更新イベントは既に @qwen-code/cli にあるので、そちらのエントリーを再利用すること。
 * ここに実行用ヘルパーや商用ランタイムへの転送を追加しないこと。
 * 新しい export を足すには、実際のホスト側呼び出し元と境界レビューが必要（単なる移動では不可）。
 * このコメントは意図を記すもので、アクセスを強制するものではない。
 * 【補足】このファイルの役割: package.json の exports "./installation-host" の実体（型のみの再エクスポート）。
 * `export type` は型だけを公開し、実行時コードを一切含まない（Java のインターフェース公開に近い）。
 */
export type { InstallationSettings } from './src/installation/settings.js';
export type { UpdateObject } from './src/ui/utils/updateCheck.js';
