/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プラグインのキャッシュディレクトリ（バージョンごとの展開先）に関する小さなユーティリティ。
// プラグインのアンインストール時・別バージョンへの更新時に、古いバージョンのディレクトリへ
// `.orphaned_at`（孤立した時刻）マーカーファイルを書き込む。
// 主な呼び出し元: plugins/management/pluginOperations.ts（uninstall / update 処理）、
// plugins/management/marketplaceManager.ts（マーケットプレイス削除時）。
// 【推測】マーカーは「もう誰も参照していないバージョン」を後から掃除（GC）する処理の目印として使う想定。
// その場ですぐ削除しないのは、実行中のセッションがまだ古いパスのファイルを使っている可能性があるため。
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { runLogger } from '../utils/runLogger.js';

const ORPHANED_AT_FILENAME = '.orphaned_at';

/**
 * Mark a plugin version directory as orphaned.
 * Called when a plugin is uninstalled or updated to a new version.
 *
 * 日本語
 * プラグインのバージョンディレクトリを「孤立（orphaned）」として印を付ける。
 * プラグインがアンインストールされた時、または新しいバージョンに更新された時に呼ばれる。
 * 【補足】`<versionPath>/.orphaned_at` に現在時刻（エポックミリ秒）を書くだけで、ディレクトリ自体は消さない。
 * 書き込みに失敗しても警告ログを出すだけで例外は投げない（後片付け用の目印なので、失敗しても
 * アンインストール・更新処理そのものは止めたくないため）。
 */
export async function markPluginVersionOrphaned(
  versionPath: string,
): Promise<void> {
  try {
    await writeFile(
      join(versionPath, ORPHANED_AT_FILENAME),
      `${Date.now()}`,
      'utf-8',
    );
  } catch (error) {
    runLogger.warn(`Failed to write .orphaned_at: ${versionPath}: ${error}`);
  }
}
