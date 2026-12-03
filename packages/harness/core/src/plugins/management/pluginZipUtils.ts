/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { BRAND_TEMP_PATH_SLUG } from '../../config/brand.js';
import { Downloader } from '../../utils/downloader.js';
import { runLogger } from '../../utils/runLogger.js';
import { looksLikePluginRoot } from '../pluginLoader.js';
import {
  installLocalPluginOp,
  type InstallPluginResult,
  type PluginOperationError,
} from './pluginOperations.js';
import {
  assertContainedSymlinks,
  extractArchiveSafely,
} from '../../utils/archiveUtils.js';

// 【補足】このファイルの役割: HTTPS の .zip URL からプラグインを直接インストールする処理。
// 流れ: URL 検証 → 一時ディレクトリへダウンロード（サイズ上限付き）→ 安全に展開（パス逸脱・
// シンボリックリンク逸脱の防止）→ プラグインのルートを特定 → 既存のローカルインストール処理
// （installLocalPluginOp）に渡す → 一時ディレクトリを削除。
// 呼び出し元: management/pluginManagerSettings.ts が動的 import で installRemotePluginZip を呼ぶ
// （zip 関連の依存を必要時まで読み込まないため）。

/** Hard cap for direct remote plugin downloads (100 MB). （リモートからの直接ダウンロードのサイズ上限 100 MB） */
const MAX_REMOTE_PLUGIN_ZIP_BYTES = 100 * 1024 * 1024;
// 【補足】Windows でファイル名に使えない文字の集合。new Set(文字列) は 1 文字ずつの集合になる。
const INVALID_ARCHIVE_DIR_CHARS = new Set('<>:"/\\|?*');

/**
 * Derive a safe extraction directory from the URL filename. Besides making the
 * temp tree easier to diagnose, this becomes the fallback plugin name for a
 * flat, manifest-less archive when it enters the local installer.
 *
 * 日本語
 * URL のファイル名部分から、安全な展開先ディレクトリ名を作る。一時ディレクトリを調べやすくするだけでなく、
 * マニフェスト（plugin.json）を持たないフラットなアーカイブをローカルインストーラーに渡したとき、
 * この名前がプラグイン名のフォールバックになる。
 *
 * 【補足】例: `https://example.com/dl/my%20plugin.zip` → `my plugin`。
 * 制御文字（0x20 未満）と禁止文字は '-' に置換し、先頭の '.'（隠しファイル化・`..` 防止）と
 * 末尾の '.'/空白（Windows で問題になる）を除く。結果が空なら 'remote-plugin'。
 */
function deriveArchiveDirectoryName(url: URL): string {
  const encodedBasename = path.posix.basename(url.pathname);
  let decodedBasename = encodedBasename;
  try {
    decodedBasename = decodeURIComponent(encodedBasename);
  } catch {
    // Keep the encoded filename when percent escapes are malformed.
    // % エスケープが不正な場合は、エンコードされたままのファイル名を使う。
  }

  const stem = decodedBasename.replace(/\.zip$/i, '');
  const sanitizedStem = stem.replace(/[\s\S]/gu, (char) =>
    (char.codePointAt(0) ?? 0) < 0x20 || INVALID_ARCHIVE_DIR_CHARS.has(char)
      ? '-'
      : char,
  );
  const safeStem = sanitizedStem.replace(/^\.+/, '').replace(/[. ]+$/g, '');
  return safeStem || 'remote-plugin';
}

/**
 * Resolve a conventional plugin root after extraction. Archives may either be
 * flat or contain one wrapper directory. Finder metadata is ignored while
 * detecting that wrapper.
 *
 * 日本語
 * 展開後、慣例的な配置に従ってプラグインのルートディレクトリを決める。アーカイブは中身が直下に
 * 並ぶ「フラット」型と、ラッパーディレクトリが 1 つだけある型のどちらもあり得る。ラッパーを検出する際、
 * macOS の Finder が付けるメタデータ（__MACOSX、.DS_Store、._*）は無視する。
 *
 * 【補足】例: zip 内が `my-plugin/plugin.json` なら `extractDir/my-plugin` を返す。
 * どちらにも当てはまらなければ extractDir をそのまま返し、後続の検証に任せる。
 */
async function resolveExtractedPluginRoot(extractDir: string): Promise<string> {
  if (await looksLikePluginRoot(extractDir)) return extractDir;

  const entries = await fs.readdir(extractDir, { withFileTypes: true });
  const meaningfulEntries = entries.filter(
    (entry) =>
      entry.name !== '__MACOSX' &&
      entry.name !== '.DS_Store' &&
      !entry.name.startsWith('._'),
  );
  if (meaningfulEntries.length !== 1 || !meaningfulEntries[0].isDirectory()) {
    return extractDir;
  }

  const child = path.join(extractDir, meaningfulEntries[0].name);
  return (await looksLikePluginRoot(child)) ? child : extractDir;
}

/**
 * Download, safely extract, and install a plugin ZIP through the existing local
 * plugin validation/cache/registration path.
 *
 * 日本語
 * プラグイン ZIP をダウンロードし、安全に展開し、既存のローカルプラグイン用の
 * 検証・キャッシュ・登録処理を通してインストールする。
 *
 * 【補足】HTTPS 以外や .zip で終わらない URL は例外で拒否する（平文 HTTP での改ざんを防ぐため）。
 * 戻り値は成功結果（InstallPluginResult）か業務エラー（PluginOperationError）のユニオン型。
 * finally で一時ディレクトリを必ず削除する。
 */
export async function installRemotePluginZip(
  source: string,
  scope: 'user' | 'project' | 'local',
  options?: { projectPath?: string },
): Promise<InstallPluginResult | PluginOperationError> {
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    throw new Error('Remote plugin install requires a valid HTTPS .zip URL.');
  }
  if (
    url.protocol !== 'https:' ||
    !url.pathname.toLowerCase().endsWith('.zip')
  ) {
    throw new Error('Remote plugin install requires an HTTPS .zip URL.');
  }

  const tempDir = await fs.mkdtemp(
    path.join(os.tmpdir(), `${BRAND_TEMP_PATH_SLUG}-plugin-remote-`),
  );
  const zipPath = path.join(tempDir, 'download.zip');
  const extractDir = path.join(tempDir, deriveArchiveDirectoryName(url));

  try {
    await new Downloader({ maxSize: MAX_REMOTE_PLUGIN_ZIP_BYTES }).download(
      source,
      zipPath,
    );
    await extractArchiveSafely(zipPath, extractDir, {
      symlinkPolicy: 'allow-contained',
    });
    const pluginRoot = await resolveExtractedPluginRoot(extractDir);
    // A wrapper archive may contain siblings outside the actual plugin root.
    // Links installed with the plugin must remain inside that narrower root.
    // ラッパー型のアーカイブでは、実際のプラグインルートの外側に兄弟ファイルがある場合がある。
    // プラグインと一緒にインストールされるシンボリックリンクは、その狭いルートの内側を指していなければならない。
    // 【補足】展開時の検査は extractDir 基準なので、ルートを絞った後にもう一度検査し、
    // プラグイン外（兄弟ディレクトリ）を指すリンクでキャッシュ外のファイルを読ませる攻撃を防ぐ。
    await assertContainedSymlinks(pluginRoot);
    return await installLocalPluginOp(pluginRoot, scope, options);
  } finally {
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch (error) {
      // Installation may already be registered at this point. Temp cleanup
      // must never turn that success into a reported failure.
      // この時点でインストール自体はすでに登録済みかもしれない。一時ファイルの後片付けの失敗で、
      // 成功を失敗として報告してはならない（だから例外を投げずに警告ログだけ出す）。
      runLogger.warn(
        `[plugin-zip] Failed to clean temporary directory ${tempDir}`,
        error,
      );
    }
  }
}
