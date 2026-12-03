/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Plugin Zip Cache Module
 *
 * Manages plugins as ZIP archives in a mounted directory (e.g., Filestore/NFS).
 * When ENV_PLUGIN_ZIP_CACHE is enabled and ENV_PLUGIN_CACHE_DIR is set,
 * plugins are stored as ZIPs in that directory and extracted to a session-local
 * temp directory at startup.
 *
 * Directory structure of the zip cache:
 * /mnt/plugins-cache/
 *   ├── known_marketplaces.json
 *   ├── installed_plugins.json
 *   ├── marketplaces/
 *   │   ├── official-marketplace.json
 *   │   └── company-marketplace.json
 *   └── plugins/
 *       ├── official-marketplace/
 *       │   └── plugin-a/
 *       │       └── 1.0.0.zip
 *       └── company-marketplace/
 *           └── plugin-b/
 *               └── 2.1.3.zip
 *
 * 日本語
 * プラグイン ZIP キャッシュ モジュール
 *
 * マウントされたディレクトリ（例: Filestore/NFS などの共有ストレージ）上で、プラグインを
 * ZIP アーカイブとして管理する。ENV_PLUGIN_ZIP_CACHE が有効かつ ENV_PLUGIN_CACHE_DIR が
 * 設定されている場合、プラグインはそのディレクトリに ZIP として保存され、起動時に
 * セッション専用の一時ディレクトリへ展開される。
 *
 * ZIP キャッシュのディレクトリ構成は上の図のとおり
 * （マーケットプレイス一覧・インストール済み一覧の JSON、マーケットプレイス JSON、
 *   `plugins/<マーケットプレイス>/<プラグイン>/<バージョン>.zip`）。
 *
 * 【補足】このファイルの役割: 上記キャッシュのパス解決、アトミック書き込み、ディレクトリ ⇔ ZIP の
 * 相互変換（実行権限ビットの保持、ZIP 爆弾・パストラバーサル対策込み）を提供する。
 * 主な利用元: plugins/management/pluginInstallationHelpers.ts（インストール後に ZIP 化）、
 * plugins/management/pluginArchiveFetch.ts（ダウンロードした ZIP の展開）、
 * plugins/headlessPluginInstall.ts（ヘッドレス起動時の設定・後始末）、zipCacheAdapters.ts。
 * 狙い: 使い捨てコンテナが毎回 git clone せずに、共有ボリュームの ZIP からプラグインを復元できるようにする。
 */

import { randomBytes } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { runLogger } from '../utils/runLogger.js';
import { expandTilde } from '../utils/expandTilde.js';
import type { MarketplaceSource } from './schemas.js';
import { ENV_PLUGIN_ZIP_CACHE, ENV_PLUGIN_CACHE_DIR } from '../config/brand.js';

// ---------------------------------------------------------------------------
// Env helpers
// ---------------------------------------------------------------------------
// （環境変数のヘルパー）

// 【補足】'true' / '1' / 'yes'（大文字小文字は無視）を真とみなす。
function isEnvTruthy(value: string | undefined): boolean {
  if (!value) return false;
  return ['true', '1', 'yes'].includes(value.toLowerCase());
}

// ---------------------------------------------------------------------------
// Configuration
// 設定まわり（キャッシュのパス解決）
// ---------------------------------------------------------------------------

/**
 * Check if the plugin zip cache mode is enabled.
 *
 * 日本語
 * プラグイン ZIP キャッシュモードが有効かどうかを返す（環境変数 ENV_PLUGIN_ZIP_CACHE で判定）。
 */
export function isPluginZipCacheEnabled(): boolean {
  return isEnvTruthy(process.env[ENV_PLUGIN_ZIP_CACHE]);
}

/**
 * Get the path to the zip cache directory.
 * Requires ENV_PLUGIN_CACHE_DIR to be set.
 * Returns undefined if zip cache is not enabled.
 *
 * 日本語
 * ZIP キャッシュディレクトリのパスを返す。ENV_PLUGIN_CACHE_DIR の設定が必要。
 * ZIP キャッシュが無効なら undefined を返す（有効でもディレクトリ未設定なら undefined）。
 * `~` で始まるパスはホームディレクトリに展開する。
 */
export function getPluginZipCachePath(): string | undefined {
  if (!isPluginZipCacheEnabled()) {
    return undefined;
  }
  const dir = process.env[ENV_PLUGIN_CACHE_DIR];
  return dir ? expandTilde(dir) : undefined;
}

/**
 * Get the path to known_marketplaces.json in the zip cache.
 *
 * 日本語
 * ZIP キャッシュ内の known_marketplaces.json のパスを返す（無効時は例外）。
 */
export function getZipCacheKnownMarketplacesPath(): string {
  const cachePath = getPluginZipCachePath();
  if (!cachePath) {
    throw new Error('Plugin zip cache is not enabled');
  }
  return join(cachePath, 'known_marketplaces.json');
}


/**
 * Get the marketplaces directory within the zip cache.
 *
 * 日本語
 * ZIP キャッシュ内の marketplaces ディレクトリのパスを返す（無効時は例外）。
 */
export function getZipCacheMarketplacesDir(): string {
  const cachePath = getPluginZipCachePath();
  if (!cachePath) {
    throw new Error('Plugin zip cache is not enabled');
  }
  return join(cachePath, 'marketplaces');
}

/**
 * Get the plugins directory within the zip cache.
 *
 * 日本語
 * ZIP キャッシュ内の plugins ディレクトリのパスを返す（無効時は例外）。
 */
export function getZipCachePluginsDir(): string {
  const cachePath = getPluginZipCachePath();
  if (!cachePath) {
    throw new Error('Plugin zip cache is not enabled');
  }
  return join(cachePath, 'plugins');
}

// ---------------------------------------------------------------------------
// Session plugin cache
// ---------------------------------------------------------------------------
// （セッション用プラグインキャッシュ）

// A temp directory on local disk (NOT in the mounted zip cache) that holds
// extracted plugins for the duration of the session.
// 日本語
// ローカルディスク上（マウントされた ZIP キャッシュ内ではない）の一時ディレクトリで、
// セッション中だけ展開済みプラグインを保持する。
// 【注意: 実装との差異】このファイル内（および harness/core/src 全体）でこの変数に
// 非 null を代入する箇所が見当たらないため、現状 cleanupSessionPluginCache() は常に何もしない。
let sessionPluginCachePath: string | null = null;

/**
 * Clean up the session plugin cache directory.
 * Should be called when the session ends.
 *
 * 日本語
 * セッション用プラグインキャッシュのディレクトリを削除する。セッション終了時に呼ぶこと。
 * 【補足】plugins/headlessPluginInstall.ts で registerCleanup() に登録される。
 * 削除に失敗しても警告ログのみで、変数は必ず null に戻す（finally）。
 */
export async function cleanupSessionPluginCache(): Promise<void> {
  if (!sessionPluginCachePath) {
    return;
  }
  try {
    await rm(sessionPluginCachePath, { recursive: true, force: true });
    runLogger.log(
      `Cleaned up session plugin cache at ${sessionPluginCachePath}`,
    );
  } catch (error) {
    runLogger.warn(`Failed to clean up session plugin cache: ${error}`);
  } finally {
    sessionPluginCachePath = null;
  }
}

// ---------------------------------------------------------------------------
// Atomic writes
// ---------------------------------------------------------------------------
// （アトミック書き込み）

/**
 * Write data to a file in the zip cache atomically.
 * Writes to a temp file in the same directory, then renames.
 *
 * 日本語
 * ZIP キャッシュ内のファイルへアトミック（不可分）に書き込む。
 * 同じディレクトリ内の一時ファイルに書いてから rename する。
 * 【補足】rename は同一ファイルシステム内なら置き換えが一瞬で行われるため、共有ボリュームを
 * 読む他のコンテナが「書きかけのファイル」を見ることがない。一時ファイル名は `.` 始まり
 * （隠しファイル）＋ランダムな 16 進数で、並行書き込み同士の衝突も避ける。
 */
export async function atomicWriteToZipCache(
  targetPath: string,
  data: string | Uint8Array,
): Promise<void> {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });

  const tmpName = `.${basename(targetPath)}.tmp.${randomBytes(4).toString('hex')}`;
  const tmpPath = join(dir, tmpName);

  try {
    await writeFile(tmpPath, data);
    await rename(tmpPath, targetPath);
  } catch (error) {
    try {
      await rm(tmpPath, { force: true });
    } catch {
      // ignore cleanup errors
      // 後始末のエラーは無視する（元のエラーを優先して投げ直す）
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Zip creation
// ---------------------------------------------------------------------------
// （ZIP の作成）

// fflate ZippableFile tuple: [data, opts]. Stores {os, attrs} so extraction
// can recover Unix exec bits.
// 日本語
// fflate（ZIP ライブラリ）の ZippableFile のタプル: [データ, オプション]。
// {os, attrs} を保存しておくことで、展開時に Unix の実行権限ビットを復元できる。
// 【補足】TypeScript のタプル型は「長さと各要素の型が決まった配列」。
type ZipEntry = [Uint8Array, { os: number; attrs: number }];

/**
 * Create a ZIP archive from a directory.
 * Resolves symlinks to actual file contents (replaces symlinks with real data).
 * Stores Unix mode bits in external_attr so extractZipToDirectory can restore
 * +x — otherwise the round-trip (git clone → zip → extract) loses exec bits.
 *
 *
 * 日本語
 * ディレクトリから ZIP アーカイブを作る。
 * シンボリックリンクは実体の内容に置き換えて格納する。
 * Unix のモードビットを external_attr に格納し、extractZipToDirectory が +x（実行権限）を
 * 復元できるようにする。そうしないと git clone → zip → 展開 の往復で実行権限が失われる。
 * 【補足】fflate は import() で遅延読み込みしている（使わない起動経路でロードコストを払わないため）。
 * level: 6 は圧縮レベル（速度と圧縮率のバランス）。
 *
 * @param sourceDir - Directory to zip
 * @returns ZIP file as Uint8Array
 * （sourceDir: ZIP 化するディレクトリ / 戻り値: ZIP ファイルのバイト列）
 */
export async function createZipFromDirectory(
  sourceDir: string,
): Promise<Uint8Array> {
  const files: Record<string, ZipEntry> = {};
  const visited = new Set<string>();
  await collectFilesForZip(sourceDir, '', files, visited);

  const { zipSync } = await import('fflate');
  const zipData = zipSync(files, { level: 6 });
  runLogger.log(
    `Created ZIP from ${sourceDir}: ${Object.keys(files).length} files, ${zipData.length} bytes`,
  );
  return zipData;
}

/**
 * Recursively collect files from a directory for zipping.
 * Uses lstat to detect symlinks and tracks visited inodes for cycle detection.
 *
 * 日本語
 * ZIP 化のためにディレクトリからファイルを再帰的に集める。
 * lstat でシンボリックリンクを検出し、訪問済みの inode を記録して循環を検出する。
 * 【補足】結果は files（ZIP 内パス → [データ, 属性]）に直接書き込む（出力引数）。
 * `.git` ディレクトリは除外する。
 */
async function collectFilesForZip(
  baseDir: string,
  relativePath: string,
  files: Record<string, ZipEntry>,
  visited: Set<string>,
): Promise<void> {
  const currentDir = relativePath ? join(baseDir, relativePath) : baseDir;
  let entries: string[];
  try {
    entries = await readdir(currentDir);
  } catch {
    return;
  }

  // Track visited directories by dev+ino to detect symlink cycles.
  // bigint: true avoids precision loss on Windows NTFS where file indices
  // can exceed Number.MAX_SAFE_INTEGER.
  // 日本語
  // シンボリックリンクの循環を検出するため、訪問済みディレクトリを dev+ino（デバイス番号＋inode 番号）で記録する。
  // bigint: true にするのは、Windows NTFS ではファイルインデックスが
  // Number.MAX_SAFE_INTEGER（JS の数値で正確に表せる整数の上限）を超えうるため。
  try {
    const dirStat = await stat(currentDir, { bigint: true });
    // ReFS/NFS/FUSE may report dev=0 and ino=0 for everything — fail open
    // and skip cycle detection rather than skip the directory.
    // 日本語
    // ReFS/NFS/FUSE では dev=0, ino=0 を全ファイルで返すことがある。その場合は安全側に倒さず
    // 「循環検出をしない」ことにし、ディレクトリ自体をスキップはしない（fail open）。
    // 【補足】`0n` は bigint のリテラル。
    if (dirStat.dev !== 0n || dirStat.ino !== 0n) {
      const key = `${dirStat.dev}:${dirStat.ino}`;
      if (visited.has(key)) {
        runLogger.log(`Skipping symlink cycle at ${currentDir}`);
        return;
      }
      visited.add(key);
    }
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry === '.git') {
      continue;
    }

    const fullPath = join(currentDir, entry);
    const relPath = relativePath ? `${relativePath}/${entry}` : entry;

    let fileStat;
    try {
      fileStat = await lstat(fullPath);
    } catch {
      continue;
    }

    // Skip symlinked directories (follow symlinked files)
    // ディレクトリへのシンボリックリンクはスキップ（ファイルへのリンクは辿って実体を格納）
    if (fileStat.isSymbolicLink()) {
      try {
        const targetStat = await stat(fullPath);
        if (targetStat.isDirectory()) {
          continue;
        }
        fileStat = targetStat;
      } catch {
        continue; // broken symlink （リンク切れ）
      }
    }

    if (fileStat.isDirectory()) {
      await collectFilesForZip(baseDir, relPath, files, visited);
    } else if (fileStat.isFile()) {
      try {
        const content = await readFile(fullPath);
        // os=3 (Unix) + st_mode in high 16 bits of external_attr
        // os=3（Unix）とし、external_attr の上位 16 ビットに st_mode（ファイル種別＋権限）を入れる（ZIP の慣習）
        files[relPath] = [
          new Uint8Array(content),
          { os: 3, attrs: (fileStat.mode & 0xffff) << 16 },
        ];
      } catch (error) {
        runLogger.warn(`Failed to read file for zip: ${relPath}: ${error}`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Zip extraction
// ---------------------------------------------------------------------------
// （ZIP の展開）

/**
 * Parse Unix mode bits from a ZIP's central directory external_attr fields.
 * fflate doesn't surface these, so we parse the raw central directory ourselves.
 *
 * Returns a map of relative-path → Unix mode (e.g., 0o755).
 *
 * 日本語
 * ZIP のセントラルディレクトリ（central directory）の external_attr 欄から Unix のモードビットを読み取る。
 * fflate はこの値を公開しないので、生のセントラルディレクトリを自前でパースする。
 *
 * 戻り値は「相対パス → Unix モード（例: 0o755）」のマップ。
 *
 * 【補足】ZIP の構造（バイナリ、リトルエンディアン）:
 * 1. ファイル末尾付近の EOCD（End of Central Directory、シグネチャ 0x06054b50）を後ろから探す。
 * 2. EOCD のオフセット +12 にセントラルディレクトリのサイズ、+16 に開始位置がある。
 * 3. セントラルディレクトリの各エントリ（シグネチャ 0x02014b50、固定部 46 バイト）から、
 *    +5: 作成 OS、+28/+30/+32: ファイル名/拡張/コメント長、+38: external_attr を読む。
 * 4. 作成 OS が 3（Unix）のときだけ external_attr の上位 16 ビットをモードとして採用する。
 * DataView はバイト配列から指定位置の整数を読むための API（Java の ByteBuffer に近い）。
 */
function parseZipModes(zipBuf: Uint8Array): Record<string, number> {
  const modes: Record<string, number> = {};
  const dv = new DataView(zipBuf.buffer, zipBuf.byteOffset, zipBuf.byteLength);

  // Find the End of Central Directory record (last 22+ bytes)
  // EOCD レコードを探す（末尾 22 バイト以上。コメントがあるとその分前にずれるので後ろから走査）
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= 0; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return modes;

  const cdOffset = dv.getUint32(eocdOffset + 16, true);
  const cdSize = dv.getUint32(eocdOffset + 12, true);
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  const decoder = new TextDecoder();

  while (pos < cdEnd && pos + 46 <= zipBuf.length) {
    if (dv.getUint32(pos, true) !== 0x02014b50) break; // central dir signature （セントラルディレクトリのシグネチャ）

    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    const externalAttr = dv.getUint32(pos + 38, true);
    const versionMadeBy = dv.getUint8(pos + 5); // high byte = OS （上位バイト＝作成元 OS）

    if (nameLen > 0 && pos + 46 + nameLen <= zipBuf.length) {
      const nameBytes = zipBuf.subarray(pos + 46, pos + 46 + nameLen);
      const name = decoder.decode(nameBytes);

      // OS = 3 (Unix) → high 16 bits of external_attr = st_mode
      // OS が 3（Unix）なら external_attr の上位 16 ビットが st_mode
      if (versionMadeBy === 3) {
        const mode = (externalAttr >>> 16) & 0xffff;
        if (mode) {
          modes[name] = mode;
        }
      }
    }

    pos += 46 + nameLen + extraLen + commentLen;
  }

  return modes;
}

/**
 * Extract a ZIP file to a target directory.
 *
 *
 * 日本語
 * ZIP ファイルを指定ディレクトリへ展開する。
 * 【補足】安全対策:
 * - ZIP 爆弾（展開後サイズが圧縮サイズの 50 倍超）を検出したら書き込み前に例外。
 * - `..` を含むエントリ（パストラバーサル）はスキップ。
 * - macOS が自動付加する `__MACOSX/` や `._*` は無視。
 * 実行権限ビット（0o111）があるファイルだけ chmod で権限を復元する。
 * plugins/management/pluginArchiveFetch.ts（ダウンロードした ZIP の展開）から呼ばれる。
 *
 * @param zipPath - Path to the ZIP file
 * @param targetDir - Directory to extract into
 * （zipPath: ZIP ファイルのパス / targetDir: 展開先ディレクトリ）
 */
export async function extractZipToDirectory(
  zipPath: string,
  targetDir: string,
): Promise<void> {
  const zipBuf = new Uint8Array(await readFile(zipPath));
  const { unzipSync } = await import('fflate');
  const files: Record<string, Uint8Array> = unzipSync(zipBuf);
  const modes = parseZipModes(zipBuf);

  await mkdir(targetDir, { recursive: true });

  // Zip bomb protection: reject if decompressed size > 50× compressed size
  // ZIP 爆弾対策: 展開後の合計サイズが圧縮サイズの 50 倍を超えたら拒否する
  // 【補足】unzipSync は先に全エントリをメモリへ展開するため、このチェックは
  // 「ディスクへの書き込み」は防ぐが、展開時のメモリ消費自体は防げない。
  let totalSize = 0;
  const maxSize = zipBuf.length * 50;
  for (const data of Object.values(files)) {
    totalSize += data.length;
    if (totalSize > maxSize) {
      throw new Error(
        `Zip bomb detected: decompressed size exceeds 50× compressed size (${zipBuf.length} bytes)`,
      );
    }
  }

  for (const [relPath, data] of Object.entries(files)) {
    // Path traversal protection
    // パストラバーサル対策（`..` を含むエントリは書き込まない）
    if (relPath.includes('..')) {
      runLogger.warn(`Skipping zip entry with path traversal: ${relPath}`);
      continue;
    }

    // Skip macOS-only resource-fork sidecars (`__MACOSX/`, `._*`). These get
    // added automatically when a Finder user zips a folder; they pollute the
    // extracted tree and confuse plugin loaders that look for known paths.
    // 日本語
    // macOS 専用のリソースフォーク付随ファイル（`__MACOSX/`, `._*`）はスキップする。これらは
    // Finder でフォルダを ZIP 化すると自動で追加され、展開結果を汚したり、既知のパスを探す
    // プラグインローダーを混乱させたりする。
    if (relPath.startsWith('__MACOSX/') || relPath === '__MACOSX') continue;
    if (basename(relPath).startsWith('._')) continue;

    // Skip directory entries (trailing slash)
    // ディレクトリエントリ（末尾が `/`）はファイルとして書かず、ディレクトリだけ作る
    if (relPath.endsWith('/')) {
      await mkdir(join(targetDir, relPath), { recursive: true });
      continue;
    }

    const fullPath = join(targetDir, relPath);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, data);

    const mode = modes[relPath];
    if (mode && mode & 0o111) {
      // Swallow EPERM/ENOTSUP (NFS root_squash, some FUSE mounts) — losing +x
      // is better than aborting mid-extraction.
      // 日本語
      // EPERM/ENOTSUP（NFS の root_squash や一部の FUSE マウント）は握りつぶす。
      // 実行権限が失われる方が、展開途中で中断するよりましなため。
      await chmod(fullPath, mode & 0o777).catch(() => {});
    }
  }

  runLogger.log(
    `Extracted ZIP to ${targetDir}: ${Object.keys(files).length} entries`,
  );
}

// ---------------------------------------------------------------------------
// In-place conversion
// ---------------------------------------------------------------------------
// （その場での変換）

/**
 * Convert a plugin directory to a ZIP in-place: zip → atomic write → delete dir.
 *
 * 日本語
 * プラグインのディレクトリをその場で ZIP に変換する: ZIP 作成 → アトミック書き込み → ディレクトリ削除。
 * 【補足】plugins/management/pluginInstallationHelpers.ts でインストール後に呼ばれ、
 * キャッシュ上は ZIP だけが残るようにする。
 */
export async function convertDirectoryToZipInPlace(
  dirPath: string,
  zipPath: string,
): Promise<void> {
  const zipData = await createZipFromDirectory(dirPath);
  await atomicWriteToZipCache(zipPath, zipData);
  await rm(dirPath, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Marketplace path helpers
// ---------------------------------------------------------------------------
// （マーケットプレイス用パスのヘルパー）

/**
 * Get the relative path for a marketplace JSON file within the zip cache.
 * Format: marketplaces/{marketplace-name}.json
 *
 * 日本語
 * ZIP キャッシュ内でのマーケットプレイス JSON の相対パスを返す。
 * 形式: marketplaces/{マーケットプレイス名}.json
 * 【補足】英数字・`-`・`_` 以外は `-` に置き換え、名前に `/` や `..` が含まれても
 * marketplaces ディレクトリの外に書かれないようにする。
 */
export function getMarketplaceJsonRelativePath(
  marketplaceName: string,
): string {
  const sanitized = marketplaceName.replace(/[^a-zA-Z0-9\-_]/g, '-');
  return join('marketplaces', `${sanitized}.json`);
}

/**
 * Check if a marketplace source type is supported by zip cache mode.
 *
 * Supported: github, git, url (clone to temp, rename into cacheDir).
 * Excluded: file, directory (paths outside cacheDir — nonsensical in containers),
 * npm (node_modules bloat on mount).
 *
 * 日本語
 * マーケットプレイスのソース種別が ZIP キャッシュモードで扱えるかを返す。
 *
 * 対応: github, git, url（一時ディレクトリにクローンし、キャッシュディレクトリへ rename する）。
 * 対象外: file, directory（キャッシュディレクトリ外のパスで、コンテナ内では意味をなさない）、
 * npm（マウント上に node_modules が肥大化するため）。
 * 【補足】plugins/headlessPluginInstall.ts で、ZIP キャッシュ対象外のソースを除外するフィルタに使われる。
 */
export function isMarketplaceSourceSupportedByZipCache(
  source: MarketplaceSource,
): boolean {
  return ['github', 'git', 'url'].includes(source.source);
}
