/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 取得元が「アーカイブ（ZIP の URL + SHA-256 ハッシュ）」のプラグインを
// ダウンロード・検証・展開する。
// 主な呼び出し元: management/pluginInstallationHelpers.ts（プラグインのインストール処理で、取得元の種類が archive の場合）。
// ハッシュ検証は改ざんされた ZIP をインストールしないためのセキュリティ対策（downloadVerifiedZip が担当）。

import { randomUUID } from 'node:crypto';
import { rename, rm } from 'node:fs/promises';

import { runLogger } from '../../utils/runLogger.js';
import { detectSingleWrapperDir } from '../pluginArchiveRoot.js';
import type { PluginSource } from '../schemas.js';
import { extractZipToDirectory } from '../zipCache.js';
import { downloadVerifiedZip } from '../verifiedZipDownload.js';

// 【補足】PluginSource（ユニオン型）のうち source: 'archive' のものだけを取り出した型。
export type ArchivePluginSource = Extract<PluginSource, { source: 'archive' }>;

// 【補足】ダウンロードを許すアーカイブの最大サイズ（100 MiB）。巨大ファイルによるディスク圧迫を防ぐ。
export const MAX_PLUGIN_ARCHIVE_BYTES = 100 * 1024 * 1024;

// 【補足】`source is ArchivePluginSource` は型ガード。true なら呼び出し側で source が ArchivePluginSource として扱われる。
// PluginSource は文字列（相対パス）の場合もあるため、まず object かを確認している。
export function isArchivePluginSource(
  source: PluginSource,
): source is ArchivePluginSource {
  return typeof source === 'object' && source.source === 'archive';
}

/**
 * Download, verify and unpack an archive plugin source into `targetDir`.
 * `targetDir` must exist and be empty; it is replaced by the plugin root
 * (a single wrapper directory inside the ZIP is stripped).
 *
 * 日本語
 * アーカイブ形式のプラグイン取得元をダウンロード・検証し、`targetDir` に展開する。
 * `targetDir` は存在して空である必要がある。展開後はプラグインのルートで置き換えられる
 * （ZIP 内に 1 つだけラッパーディレクトリがある場合は、それを取り除く）。
 * 【補足】手順: (1) SHA-256 を検証しつつ ZIP をダウンロード → (2) `<targetDir>-extract-<UUID>` に展開 →
 * (3) ラッパーディレクトリを検出してプラグインルートを特定 → (4) targetDir を削除して rename で差し替え。
 * finally で一時 ZIP と展開用ディレクトリを必ず削除する（`.catch(() => {})` で削除失敗は無視）。
 * 例: ZIP の中身が my-plugin-1.0/.qwen-plugin/plugin.json なら、my-plugin-1.0/ がプラグインルートになる。
 */
export async function fetchArchiveSource(
  source: ArchivePluginSource,
  targetDir: string,
  onProgress?: (message: string) => void,
): Promise<void> {
  onProgress?.(`Downloading ${source.url}...`);
  const { zipPath } = await downloadVerifiedZip({
    url: source.url,
    sha256: source.sha256,
    maxBytes: MAX_PLUGIN_ARCHIVE_BYTES,
  });
  const extractDir = `${targetDir}-extract-${randomUUID()}`;
  try {
    onProgress?.('Verifying and extracting archive...');
    await extractZipToDirectory(zipPath, extractDir);
    const pluginRoot = await detectSingleWrapperDir(extractDir);
    await rm(targetDir, { recursive: true, force: true });
    await rename(pluginRoot, targetDir);
    runLogger.log(
      `[PluginArchive] Extracted archive from ${source.url} (sha256 ${source.sha256})`,
    );
  } finally {
    await rm(zipPath, { force: true }).catch(() => {});
    await rm(extractDir, { recursive: true, force: true }).catch(() => {});
  }
}
