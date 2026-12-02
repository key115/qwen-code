/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

// 【補足】このファイルの役割: 「最新のファイルを指すエイリアス」用のシンボリックリンクを作成・更新する
// ベストエフォートなユーティリティ。
// 主な呼び出し元: packages/core/src/utils/debugLogger.ts（最新のデバッグログを指すエイリアスを
// fallbackCopy: false で更新する）。

export interface UpdateSymlinkOptions {
  /**
   * When true, falls back to copying the file if symlinks are not
   * available (e.g. Windows without elevated privileges).
   * Disable this for targets that keep changing after creation (like log
   * files) where a one-time copy would be immediately stale.
   *
   * 日本語
   * true の場合、シンボリックリンクが使えない環境（例: 管理者権限のない Windows）では
   * ファイルのコピーで代用する。作成後も内容が変わり続ける対象（ログファイル等）では、
   * 1 回きりのコピーはすぐ古くなってしまうので無効にすること。
   *
   * @default true
   */
  fallbackCopy?: boolean;
}

/**
 * Create or replace a symlink at {@link linkPath} pointing to
 * {@link targetPath}.
 *
 * The symlink uses a relative target so it stays valid even when the
 * parent directory is moved.
 *
 * All errors are swallowed — the operation is strictly best-effort.
 *
 * 日本語
 * {@link linkPath} に {@link targetPath} を指すシンボリックリンクを作成（既存なら置き換え）する。
 *
 * リンク先は相対パスで指定するため、親ディレクトリごと移動してもリンクは有効なまま。
 *
 * すべてのエラーは握りつぶされる。この操作は厳密にベストエフォートである。
 *
 * 【補足】手順: 1) 既存リンク/ファイルを unlink で削除 2) 相対パスで symlink 作成
 * 3) 失敗時、fallbackCopy が true ならファイルをコピー。
 * `const { fallbackCopy = true } = options ?? {}` は分割代入とデフォルト値の組み合わせ
 * （options が undefined でも安全に既定値 true を得る）。
 */
export async function updateSymlink(
  linkPath: string,
  targetPath: string,
  options?: UpdateSymlinkOptions,
): Promise<void> {
  const { fallbackCopy = true } = options ?? {};
  const linkDir = path.dirname(linkPath);
  const relativeTarget = path.relative(linkDir, targetPath);

  try {
    await fs.unlink(linkPath);
  } catch {
    // File doesn't exist, ignore
    // ファイルが存在しない場合は無視する
  }

  try {
    await fs.symlink(relativeTarget, linkPath);
    return;
  } catch {
    // Symlink not supported, try fallback
    // シンボリックリンクが使えないので、フォールバックを試す
  }

  if (fallbackCopy) {
    try {
      await fs.copyFile(targetPath, linkPath);
    } catch {
      // Best-effort; swallow error
      // ベストエフォートなのでエラーは握りつぶす
    }
  }
}
