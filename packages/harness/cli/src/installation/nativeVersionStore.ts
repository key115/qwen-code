/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  copyFile,
  mkdir,
  symlink,
  unlink,
  readlink,
  realpath,
  lstat,
  stat,
  readdir,
  rename,
  chmod,
  rm,
  writeFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, basename, dirname, extname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runLogger } from '@qwen-code/core';
import type { ManifestFile } from './update/updateTypes.js';
import { LOCAL_VERSION_FILENAME } from './update/updateTypes.js';
import { withErrorContext } from './update/updateErrors.js';
import { compareVersions } from './versions.js';

export interface NativePaths {
  readonly binaryName: string;
  readonly binDir: string;
  readonly linkPath: string;
}

/** @internal Native execution primitives for the CLI installation service.
 * Product-independent native filesystem operations. Constructed explicitly, with no global owner. */
// 内部用：CLI のインストールサービスで使う、ネイティブ処理の基本操作。
// 製品に依存しないネイティブのファイル操作。明示的にインスタンスを作り、グローバルな所有者を置かない。
export function createNativeVersionStore(paths: NativePaths) {
  const BRAND_CLI_BIN = paths.binaryName;
  const BIN_DIR = paths.binDir;
  const LINK_PATH = paths.linkPath;
  const execFileAsync = promisify(execFile);
  const STDERR_CLIP_CHARS = 200;

  /**
   * Archive-tool failures are only attributable through the exit code and stderr
   * (corrupt archive vs missing tool vs unwritable target). Both usually already
   * sit in the message, so append only what is missing — and bounded, because
   * log output truncates long messages.
   */
  // アーカイブツールの失敗原因（破損、ツールの欠落、書き込み不能など）を
  // 区別できるのは、終了コードと標準エラー出力だけ。通常はどちらも
  // メッセージ内にあるので、不足分だけを追記する。長いメッセージはログで切られるため、
  // 追記にも上限を設ける。
  function annotateExecError(error: unknown, command: string): Error {
    const base = error instanceof Error ? error : new Error(String(error));
    const parts: string[] = [];

    const exitCode = (base as { code?: unknown }).code;
    if (typeof exitCode === 'number') parts.push(`exit ${exitCode}`);

    const stderr = String((base as { stderr?: unknown }).stderr ?? '').trim();
    if (!base.message.includes(stderr.slice(0, 60))) {
      const clipped = stderr.slice(0, STDERR_CLIP_CHARS);
      parts.push(
        `stderr: ${clipped.replace(/\s*\n\s*/g, ' | ')}${
          stderr.length > clipped.length ? '…' : ''
        }`,
      );
    }

    return parts.length
      ? withErrorContext(base, `${command}: ${parts.join(', ')}`)
      : base;
  }

  async function writeLocalVersion(version: string): Promise<void> {
    await mkdir(BIN_DIR, { recursive: true });
    await writeFile(join(BIN_DIR, LOCAL_VERSION_FILENAME), `${version}\n`, {
      mode: 0o644,
    });
  }

  async function installVersionBinary(src: string, dst: string): Promise<void> {
    const tmpPath = `${dst}.tmp.${process.pid}.${Date.now()}`;
    try {
      await copyFile(src, tmpPath);
      await chmod(tmpPath, 0o755);
      await renameWithRetry(tmpPath, dst);
    } catch (err) {
      // Cleanup temp file on failure
      // 失敗時に一時ファイルを片付ける。
      try {
        await unlink(tmpPath);
      } catch {
        /* ignore */
        // 無視する
      }
      throw err;
    }
  }

  async function renameWithRetry(src: string, dst: string): Promise<void> {
    if (process.platform !== 'win32') {
      await rename(src, dst);
      return;
    }
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await rename(src, dst);
        return;
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException).code;
        if ((code === 'EPERM' || code === 'EBUSY') && attempt < maxAttempts) {
          runLogger.debug(
            `[BinaryUpdater] rename attempt ${attempt} failed with ${code}, retrying...`,
          );
          await new Promise((r) => setTimeout(r, 500 * attempt));
          continue;
        }
        throw err;
      }
    }
  }

  /**
   * Create/update a symlink from linkPath to target.
   *
   * Aligned with Go `UpdateLink()`:
   *   - Prefer symlink
   *   - If symlink fails (e.g. Windows, permission), fallback to file copy
   *   - On Windows, rename existing file before replacing
   */
  // linkPath から target へのシンボリックリンクを作成または更新する。
  // Go の `UpdateLink()` と動作をそろえる。
  // - シンボリックリンクを優先する。
  // - Windows や権限不足などでリンクを作れない場合は、ファイルをコピーする。
  // - Windows では既存ファイルの名前を変更してから置き換える。
  async function updateLink(target: string, linkPath: string): Promise<void> {
    // Ensure parent directory exists
    // 親ディレクトリを用意する。
    const parentDir = join(linkPath, '..');
    await mkdir(parentDir, { recursive: true });

    try {
      // Remove existing symlink/file first
      // 先に既存のシンボリックリンクまたはファイルを削除する。
      await removeOrRename(linkPath);
      await symlink(target, linkPath);
      runLogger.debug(
        `[BinaryUpdater] Symlink created: ${linkPath} -> ${target}`,
      );
    } catch {
      // Fallback: file copy (Windows or permission issues)
      // Windows や権限の問題でリンクを作れない場合は、ファイルをコピーする。
      runLogger.debug(
        '[BinaryUpdater] Symlink failed, falling back to file copy',
      );
      try {
        await removeOrRename(linkPath);
        await copyFile(target, linkPath);
        await chmod(linkPath, 0o755);

        // Copy install source marker to entry point directory (for Windows hardcopy scenario).
        // Without this, DetectSource cannot identify the installation method from the
        // entry point directory after a file-copy update on Windows.
        // Windows で実体をコピーする場合に備え、インストール元を示すマーカーを起動用ディレクトリにもコピーする。
        // Windows でコピーによる更新を行うと、これがない限り DetectSource は
        // 起動用ディレクトリからインストール方法を判定できない。
        await copyInstallMarker(join(target, '..'), join(linkPath, '..'));
      } catch (copyErr) {
        throw new Error(
          `Failed to update link at ${linkPath}: ${copyErr instanceof Error ? copyErr.message : String(copyErr)}`,
        );
      }
    }
  }

  /**
   * Remove a file, or on Windows rename it to .old.{timestamp} if busy.
   *
   * Aligned with Go `removeOrRename()`.
   */
  // ファイルを削除する。Windows で使用中なら .old.{timestamp} に名前を変える。
  // Go の `removeOrRename()` と動作をそろえる。
  async function removeOrRename(filePath: string): Promise<void> {
    try {
      await unlink(filePath);
    } catch (err: unknown) {
      const code = (err as { code?: string }).code;
      if (code === 'ENOENT') return; // Already gone （すでに削除されている。）

      // Windows: file may be locked by a running process
      // Windows では実行中のプロセスがファイルをロックしている場合がある。
      if (
        process.platform === 'win32' &&
        (code === 'EBUSY' || code === 'EPERM')
      ) {
        const oldPath = `${filePath}.old.${Date.now()}`;
        await rename(filePath, oldPath);
        runLogger.debug(
          `[BinaryUpdater] Renamed busy file: ${filePath} -> ${oldPath}`,
        );
        return;
      }

      throw err;
    }
  }

  /**
   * Copy the install source marker file from srcDir to dstDir.
   *
   * This is needed for Windows where symlinks require admin privileges, so updateLink
   * falls back to file copy. Without copying the marker, readInstallSourceMarker()
   * cannot identify the installation method from the entry point directory.
   */
  // インストール元のマーカーファイルを srcDir から dstDir にコピーする。
  // Windows はシンボリックリンクの作成に管理者権限が必要で、updateLink が実体の
  // コピーに切り替わることがある。マーカーもコピーしなければ、
  // readInstallSourceMarker() が起動用ディレクトリからインストール方法を判定できない。
  async function copyInstallMarker(
    srcDir: string,
    dstDir: string,
  ): Promise<void> {
    const markerName = `.${BRAND_CLI_BIN}-install-resource`;
    const srcMarker = join(srcDir, markerName);
    const dstMarker = join(dstDir, markerName);

    try {
      await copyFile(srcMarker, dstMarker);
      runLogger.debug(
        `[BinaryUpdater] Copied install marker: ${srcMarker} -> ${dstMarker}`,
      );
    } catch {
      // Source marker doesn't exist or copy failed — non-critical, skip silently
      // マーカーが存在しない場合やコピーに失敗した場合は、必須ではないので通知せずに続ける。
    }
  }

  /**
   * Extract a single binary from an archive.
   * Returns the path to the extracted binary.
   *
   * Supports .tar.gz and .zip (aligned with Go Extract / Unzip functions).
   */
  // アーカイブから実行ファイルを 1 つ取り出す。
  // 展開した実行ファイルのパスを返す。
  // .tar.gz と .zip に対応する（Go の Extract / Unzip 関数と同様）。
  async function extractArchive(
    archivePath: string,
    extractDir: string,
    file: ManifestFile,
  ): Promise<string> {
    const ext = getArchiveExtension(file.url);

    if (ext === '.tar.gz' || ext === '.tgz') {
      return extractTarGz(archivePath, extractDir);
    } else if (ext === '.zip') {
      return extractZip(archivePath, extractDir);
    }

    // If not an archive, treat the downloaded file as the binary itself
    // アーカイブでない場合は、ダウンロードしたファイル自体を実行ファイルとして扱う。
    return archivePath;
  }

  /**
   * Extract a .tar.gz archive and return the path to the extracted binary.
   *
   * Aligned with Go `ExtractTarGzSingleBinary()`.
   * Uses the system `tar` command for simplicity and broad compatibility.
   */
  // .tar.gz を展開し、取り出した実行ファイルのパスを返す。
  // Go の `ExtractTarGzSingleBinary()` と動作をそろえる。
  // 処理を簡潔に保ち、幅広い環境で使えるよう、システムの `tar` コマンドを使う。
  async function extractTarGz(
    archivePath: string,
    extractDir: string,
  ): Promise<string> {
    try {
      await execFileAsync('tar', ['xzf', archivePath, '-C', extractDir], {
        windowsHide: true,
      });
    } catch (error) {
      throw annotateExecError(error, 'tar xzf');
    }
    return findExtractedBinary(extractDir);
  }

  /**
   * Extract a .zip archive and return the path to the extracted binary.
   *
   * Aligned with Go `UnzipSingleBinary()`.
   * On Windows: uses built-in tar.exe (available since Windows 10 1803) which
   * handles zip natively. Falls back to PowerShell Expand-Archive if tar fails.
   * On other platforms: uses system `unzip`.
   */
  // .zip を展開し、取り出した実行ファイルのパスを返す。
  // Go の `UnzipSingleBinary()` と動作をそろえる。
  // Windows では 10 バージョン 1803 以降に標準搭載され、zip にも対応する tar.exe を使う。
  // tar が失敗した場合は PowerShell の Expand-Archive を試す。
  // 他のプラットフォームではシステムの `unzip` を使う。
  async function extractZip(
    archivePath: string,
    extractDir: string,
  ): Promise<string> {
    if (process.platform === 'win32') {
      let extracted = false;

      // Primary: Windows built-in tar.exe (more reliable with Bun's child_process)
      // まず Windows 標準の tar.exe を使う。Bun の child_process と組み合わせたときに安定している。
      try {
        await execFileAsync('tar', ['-xf', archivePath, '-C', extractDir], {
          windowsHide: true,
        });
        extracted = true;
      } catch (tarErr) {
        runLogger.debug(
          `[BinaryUpdater] tar.exe failed, falling back to PowerShell: ${tarErr instanceof Error ? tarErr.message : String(tarErr)}`,
        );
      }

      // Fallback: PowerShell Expand-Archive
      // 代替処理は PowerShell の Expand-Archive。
      if (!extracted) {
        try {
          const { stderr } = await execFileAsync(
            'powershell',
            [
              '-NoProfile',
              '-Command',
              `$ErrorActionPreference='Stop'; Expand-Archive -Path '${archivePath}' -DestinationPath '${extractDir}' -Force`,
            ],
            { windowsHide: true },
          );
          if (stderr) {
            runLogger.debug(`[BinaryUpdater] Expand-Archive stderr: ${stderr}`);
          }
        } catch (error) {
          throw annotateExecError(error, 'Expand-Archive');
        }
      }

      // Verify extraction produced files
      // 展開によってファイルが得られたかを確認する。
      const postEntries = await readdir(extractDir);
      if (postEntries.length === 0) {
        throw new Error(
          `Zip extraction produced no files. Archive: ${archivePath}, extractDir: ${extractDir}`,
        );
      }
    } else {
      try {
        await execFileAsync('unzip', ['-o', archivePath, '-d', extractDir], {
          windowsHide: true,
        });
      } catch (error) {
        throw annotateExecError(error, 'unzip');
      }
    }
    return findExtractedBinary(extractDir);
  }

  /**
   * Find the main binary in an extraction directory.
   * Looks for a file matching BRAND_CLI_BIN (with or without extension).
   */
  // 展開先のディレクトリで主な実行ファイルを探す。
  // 拡張子の有無を問わず、BRAND_CLI_BIN と一致するファイルを探す。
  async function findExtractedBinary(extractDir: string): Promise<string> {
    // Fast path: try the expected filename directly (avoids readdir issues on Windows/Bun)
    // まず想定したファイル名を直接試す。Windows/Bun での readdir の問題も避けられる。
    const suffixes = process.platform === 'win32' ? ['.exe', ''] : ['', '.bin'];
    for (const suffix of suffixes) {
      const candidate = join(extractDir, `${BRAND_CLI_BIN}${suffix}`);
      if (existsSync(candidate)) {
        return candidate;
      }
    }

    // Fallback: scan directory without recursive (covers flat archives)
    // 見つからなければ、平坦なアーカイブを想定してディレクトリ直下を調べる。
    let entries = await readdir(extractDir);

    for (const entry of entries) {
      const name = basename(entry.toString());
      const nameNoExt = name.replace(/\.(exe|bin)$/, '');
      if (nameNoExt === BRAND_CLI_BIN) {
        return join(extractDir, entry.toString());
      }
    }

    if (entries.length === 1) {
      return join(extractDir, entries[0].toString());
    }

    // Last resort: recursive scan for nested archives
    // 最後に、入れ子になったアーカイブを想定して再帰的に走査する。
    if (entries.length === 0) {
      entries = await readdir(extractDir, { recursive: true });
      for (const entry of entries) {
        const name = basename(entry.toString());
        const nameNoExt = name.replace(/\.(exe|bin)$/, '');
        if (nameNoExt === BRAND_CLI_BIN) {
          return join(extractDir, entry.toString());
        }
      }
      if (entries.length === 1) {
        return join(extractDir, entries[0].toString());
      }
    }

    // Diagnostic: check if directory itself exists
    // 診断のため、ディレクトリ自体が存在するかを確認する。
    const dirExists = existsSync(extractDir);
    throw new Error(
      `Could not find ${BRAND_CLI_BIN} binary in extracted archive. ` +
        `Dir exists: ${dirExists}, files: [${entries.join(', ')}]`,
    );
  }

  /**
   * Cleanup old version binaries, keeping the most recent N versions.
   * Additionally, always preserves the SAFE_ROLLBACK_VERSION (imported at Phase 3).
   *
   * Aligned with Go `CleanupOldVersions()`.
   */
  // 古いバージョンの実行ファイルを削除し、新しいものを N 件残す。
  // 加えて、フェーズ 3 でインポートした SAFE_ROLLBACK_VERSION は必ず残す。
  // Go の `CleanupOldVersions()` と動作をそろえる。
  async function cleanupOldVersions(
    binDir: string,
    keep: number,
    activeVersion?: string,
    previousVersion?: string,
  ): Promise<void> {
    try {
      const entries = await readdir(binDir);
      const prefix = `${BRAND_CLI_BIN}-`;

      // Filter for versioned binaries
      // バージョン付きの実行ファイルだけに絞る。
      const versionFiles: Array<{
        name: string;
        path: string;
        version: string;
      }> = [];

      for (const entry of entries) {
        if (!entry.startsWith(prefix)) continue;
        const fullPath = join(binDir, entry);
        const version = parseVersionFromFilename(entry);
        if (!version) continue;
        try {
          const s = await stat(fullPath);
          if (s.isFile()) {
            versionFiles.push({ name: entry, path: fullPath, version });
          }
        } catch {
          // skip unreadable entries
          // 読めないエントリーは読み飛ばす。
        }
      }

      // Sort by semantic version, newest first (not mtime which can be unreliable
      // when files are copied or restored from backup).
      // セマンティックバージョンで新しい順に並べる。コピーやバックアップから
      // の復元で変わり得る mtime は使わない。
      versionFiles.sort((a, b) => compareVersions(b.version, a.version));

      // Remove beyond keep count, but never remove the active version that
      // the symlink currently points to — it may sort lower than expected
      // when a nightly/prerelease is installed over a higher-numbered beta.
      // 保持件数を超えたものを削除するが、使用中のリンクが指すバージョンは
      // 必ず残す。番号の大きなベータ版の上にナイトリー版やプレリリース版を
      // 導入すると、使用中の版が想定より下に並ぶ場合があるため。
      const toRemove = versionFiles
        .slice(keep)
        .filter(
          (f) => f.version !== activeVersion && f.version !== previousVersion,
        );
      for (const file of toRemove) {
        try {
          await unlink(file.path);
          runLogger.debug(`[BinaryUpdater] Removed old version: ${file.name}`);
        } catch {
          // best-effort cleanup
          // 可能な範囲で片付ける。
        }
      }

      // Also clean up Windows .old.* files
      // Windows の .old.* ファイルも片付ける。
      if (process.platform === 'win32') {
        for (const entry of entries) {
          if (entry.includes('.old.')) {
            try {
              await unlink(join(binDir, entry));
            } catch {
              // ignore
              // 無視する
            }
          }
        }
      }
    } catch {
      // Cleanup is best-effort
      // 後片付けは可能な範囲で行う。
    }
  }

  // ---------------------------------------------------------------------------
  // Auto-rollback helpers (aligned with Go cmd/install/install.go)
  // ---------------------------------------------------------------------------
  // 自動ロールバックの補助関数（Go の cmd/install/install.go に合わせる）。

  /**
   * Rollback to the most recent previous version by switching the symlink.
   * Sorts candidate binaries by version (descending) and picks the first
   * one that isn't the failed version.
   *
   * Aligned with Go `rollbackToPreviousVersion()`.
   */
  // シンボリックリンクを切り替え、直近の以前のバージョンに戻す。
  // 候補をバージョンの降順に並べ、失敗したバージョン以外で
  // 最初の実行ファイルを選ぶ。
  // Go の `rollbackToPreviousVersion()` と動作をそろえる。
  async function rollbackToPreviousVersion(
    binDir: string,
    linkPath: string,
    failedVersion: string,
  ): Promise<boolean> {
    try {
      const entries = await readdir(binDir);
      const prefix = `${BRAND_CLI_BIN}-`;

      const candidates: Array<{ version: string; path: string }> = [];
      for (const entry of entries) {
        if (!entry.startsWith(prefix)) continue;
        const version = parseVersionFromFilename(entry);
        if (!version || version === failedVersion) continue;
        const fullPath = join(binDir, entry);
        const s = await stat(fullPath);
        if (s.isFile()) {
          candidates.push({ version, path: fullPath });
        }
      }

      if (candidates.length === 0) {
        runLogger.debug(
          '[BinaryUpdater] No previous version available for rollback',
        );
        return false;
      }

      // Sort by version descending, pick newest
      // バージョンの降順に並べ、最新のものを選ぶ。
      candidates.sort((a, b) => compareVersions(b.version, a.version));
      const best = candidates[0];

      runLogger.debug(`[BinaryUpdater] Rolling back to ${best.version}`);
      await updateLink(best.path, linkPath);
      return true;
    } catch (err) {
      runLogger.debug(
        `[BinaryUpdater] Rollback failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  // 補助関数

  /**
   * Determine archive extension from URL.
   */
  // URL からアーカイブの拡張子を判定する。
  function getArchiveExtension(url: string): string {
    const lowerUrl = url.toLowerCase();
    if (lowerUrl.endsWith('.tar.gz')) return '.tar.gz';
    if (lowerUrl.endsWith('.tgz')) return '.tgz';
    if (lowerUrl.endsWith('.zip')) return '.zip';
    // Default to .tar.gz for unknown extensions
    // 未知の拡張子は .tar.gz として扱う。
    return extname(url) || '.tar.gz';
  }

  /**
   * Ensure all required directories exist.
   */
  // 必要なディレクトリをすべて用意する。
  async function ensureDirectories(): Promise<void> {
    await mkdir(BIN_DIR, { recursive: true });
    // Ensure symlink parent directory exists
    // シンボリックリンクの親ディレクトリを用意する。
    const linkParent = join(LINK_PATH, '..');
    await mkdir(linkParent, { recursive: true });
  }

  /**
   * Cleanup temporary download/extract files.
   */
  // ダウンロードや展開に使った一時ファイルを片付ける。
  async function cleanupTemp(...paths: string[]): Promise<void> {
    for (const p of paths) {
      try {
        await rm(p, { recursive: true, force: true });
      } catch {
        // ignore
        // 無視する
      }
    }
  }

  /**
   * Parse version from a versioned binary filename.
   * e.g. "qwen-0.2.0" → "0.2.0"
   */
  // バージョン付きの実行ファイル名からバージョンを取り出す。
  // 例："qwen-0.2.0" → "0.2.0"。
  function parseVersionFromFilename(filename: string): string | null {
    const prefix = `${BRAND_CLI_BIN}-`;
    const name = basename(filename).replace(/\.(exe|bin)$/, '');
    if (!name.startsWith(prefix)) return null;
    return name.slice(prefix.length);
  }

  /**
   * Get the version that the current symlink/binary points to.
   */
  // 現在のシンボリックリンクまたは実行ファイルが指しているバージョンを取得する。
  async function getActiveLinkedVersion(): Promise<string | null> {
    try {
      const target = await readlink(LINK_PATH);
      return parseVersionFromFilename(target);
    } catch {
      return null;
    }
  }

  async function getActiveVersion(): Promise<string | undefined> {
    try {
      const entry = await lstat(LINK_PATH);
      if (entry.isSymbolicLink()) {
        const target = await realpath(LINK_PATH);
        if (dirname(target) === (await realpath(BIN_DIR)))
          return parseVersionFromFilename(target) ?? undefined;
      } else if (entry.isFile()) {
        // The entry can be a copy, so its filename carries no version.
        // 起動用エントリーがコピーの場合、ファイル名にバージョンは含まれない。
        const { stdout } = await execFileAsync(LINK_PATH, ['--version'], {
          timeout: 10_000,
          maxBuffer: 64 * 1024,
          windowsHide: true,
        });
        return stdout.trim() || undefined;
      }
    } catch {
      // An unreadable entry cannot establish rollback history.
      // 起動用エントリーが読めなければ、ロールバック履歴の根拠にはできない。
    }
    return undefined;
  }

  async function findLocalVersion(targetVersion: string): Promise<string | null> {
    try {
      if (!existsSync(BIN_DIR)) return null;
      for (const entry of await readdir(BIN_DIR)) {
        if (parseVersionFromFilename(entry) !== targetVersion) continue;
        const path = join(BIN_DIR, entry);
        if ((await stat(path)).isFile()) return path;
      }
    } catch { /* unavailable local version falls back to the selected artifact（ローカルの版を利用できなければ、選択した成果物を使う。） */ }
    return null;
  }

  return {
    findLocalVersion,
    installVersionBinary,
    updateLink,
    extractArchive,
    cleanupOldVersions,
    rollbackToPreviousVersion,
    getArchiveExtension,
    cleanupTemp,
    parseVersionFromFilename,
    getActiveLinkedVersion,
    getActiveVersion,
    writeLocalVersion,
    ensureDirectories,
    copyInstallMarker,
  };
}
