/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import path from 'node:path';

/**
 * Options for writeWithBackup function.
 *
 * 日本語
 * writeWithBackup 関数のオプション。
 */
export interface WriteWithBackupOptions {
  /** Suffix for backup file (default: '.orig') （バックアップファイルの接尾辞。既定値は '.orig'。） */
  backupSuffix?: string;
  /** File encoding (default: 'utf-8') （ファイルのエンコード。既定値は 'utf-8'。） */
  encoding?: BufferEncoding;
}

/**
 * Safely writes content to a file with backup protection.
 *
 * Staging and backup files belong to a private directory beside the target.
 * Publication replaces the target with one rename, keeping existing settings
 * readable throughout the save. Failed publication retains a recovery copy
 * unless it matches the current target; it never restores the copy over another
 * writer's newer data.
 * Successful saves clean up their private directory on a best-effort basis.
 *
 *
 * 日本語
 * バックアップを取りながら、ファイルに内容を安全に書き込む。
 * 書き込み途中のファイルとバックアップは、対象の隣にある専用ディレクトリに置く。
 * 反映時は 1 回の名前変更で対象を置き換え、保存処理の間も既存の設定を読めるようにする。
 * 反映に失敗したら、現在の対象と同じ内容でない限り、復旧用コピーを残す。
 * 別の書き込み処理による新しいデータを復旧用コピーで上書きしない。
 * 保存に成功した場合は、可能な範囲で専用ディレクトリを片付ける。
 * @param targetPath - The path to write to
 *
 * 書き込み先のパス
 * @param content - The content to write
 *
 * 書き込む内容
 * @param options - Optional configuration
 *
 * 任意の設定
 * @throws Error if any step of the write process fails
 *
 *
 * 書き込みのいずれかの段階で失敗すると Error を投げる。
 * @example
 * ```typescript
 * await writeWithBackup('/path/to/settings.json', JSON.stringify(settings, null, 2));
 * // On success only /path/to/settings.json remains if cleanup succeeds.
 * ```
 */
export async function writeWithBackup(
  targetPath: string,
  content: string,
  options: WriteWithBackupOptions = {},
): Promise<void> {
  // Async version delegates to sync version since file operations are synchronous
  //
  // 日本語
  // ファイル操作は同期処理なので、非同期版も同期版に処理を任せる。
  writeWithBackupSync(targetPath, content, options);
}

/**
 * Synchronous version of writeWithBackup.
 *
 *
 * 日本語
 * writeWithBackup の同期版。
 * @param targetPath - The path to write to
 *
 * 書き込み先のパス
 * @param content - The content to write
 *
 * 書き込む内容
 * @param options - Optional configuration
 *
 * 任意の設定
 * @throws Error if any step of the write process fails
 *
 * 書き込みのいずれかの段階で失敗すると Error を投げる。
 */
export function writeWithBackupSync(
  targetPath: string,
  content: string,
  options: WriteWithBackupOptions = {},
): void {
  const { backupSuffix = '.orig', encoding = 'utf-8' } = options;
  const existing = fs.existsSync(targetPath)
    ? fs.statSync(targetPath)
    : undefined;
  if (existing?.isDirectory()) {
    throw new Error(
      `Cannot write to '${targetPath}' because it is a directory`,
    );
  }

  const workingDirectory = fs.mkdtempSync(`${targetPath}.write-`);
  const basename = path.basename(targetPath);
  const tempPath = path.join(workingDirectory, `${basename}.tmp`);
  const backupPath = path.join(workingDirectory, `${basename}${backupSuffix}`);
  let backupCreated = false;

  try {
    const mode =
      existing && fs.lstatSync(targetPath, { throwIfNoEntry: false })?.isFile()
        ? existing.mode & 0o777
        : undefined;
    fs.writeFileSync(tempPath, content, {
      encoding,
      flag: 'wx',
      flush: true,
      mode,
    });
    // Creation applies umask; restore the existing permissions before publishing.
    //
    // 日本語
    // 作成時には umask が適用される。反映前に従来の権限に戻す。
    if (mode !== undefined) {
      try {
        fs.chmodSync(tempPath, mode);
      } catch (error) {
        // Some filesystems reject chmod; do not publish broader permissions.
        //
        // 日本語
        // 一部のファイルシステムでは chmod が失敗する。以前より広い権限で反映しない。
        const code =
          error instanceof Error && 'code' in error ? error.code : undefined;
        if (
          (code !== 'ENOSYS' && code !== 'ENOTSUP' && code !== 'EPERM') ||
          (fs.statSync(tempPath).mode & 0o777 & ~mode) !== 0
        ) {
          throw error;
        }
      }
    }

    if (fs.existsSync(targetPath)) {
      try {
        fs.copyFileSync(targetPath, backupPath, fs.constants.COPYFILE_EXCL);
        backupCreated = true;
      } catch (backupError) {
        throw new Error(
          `Failed to backup existing file: ${backupError instanceof Error ? backupError.message : String(backupError)}`,
        );
      }
    }

    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    // Identical copies recover nothing and would accumulate on persistent failures.
    //
    // 日本語
    // 内容が同じコピーは復旧に役立たず、失敗が続くと蓄積してしまう。
    const recoveryRetained =
      backupCreated && !sameContents(backupPath, targetPath);
    try {
      if (recoveryRetained) {
        fs.unlinkSync(tempPath);
      } else {
        fs.rmSync(workingDirectory, { recursive: true, force: true });
      }
    } catch {
      // Cleanup must not obscure the write failure or remove a recovery copy.
      //
      // 日本語
      // 後片付けによって書き込みエラーを覆い隠したり、復旧用コピーを削除したりしてはいけない。
    }
    if (recoveryRetained) {
      throw new Error(
        `Failed to write file: ${error instanceof Error ? error.message : String(error)}. ` +
          `Recovery copy retained at '${backupPath}'; inspect the current target before restoring it.`,
      );
    }
    throw error;
  }

  try {
    fs.rmSync(workingDirectory, { recursive: true, force: true });
  } catch {
    // Publication already succeeded; leftover artifacts do not invalidate it.
    //
    // 日本語
    // 反映はすでに成功している。後片付けの対象が残っても、反映は成功として扱う。
  }
}

function sameContents(first: string, second: string): boolean {
  try {
    return fs.readFileSync(first).equals(fs.readFileSync(second));
  } catch {
    return false;
  }
}
