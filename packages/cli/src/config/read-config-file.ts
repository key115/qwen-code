/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { dirname } from 'node:path';

/**
 * Reads a configuration file without repairing anything. Returns `undefined`
 * only when the file is really absent: a dangling link on the path, a
 * non-regular file, a read failure or a file that changes while it is read
 * throws, so a caller never mistakes unreadable configuration for none.
 *
 * 日本語
 * 修復を行わず設定ファイルを読む。ファイルが実際に存在しない場合だけ `undefined` を返す。
 * パス途中のリンク切れ、通常ファイル以外、読み取り失敗、読み取り中の変更は例外にし、
 * 呼び出し元が読めない設定を未設定と誤認しないようにする。
 */
export function readConfigFile(filePath: string): string | undefined {
  let before: fs.Stats;
  try {
    before = fs.statSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    let ancestor = filePath;
    for (;;) {
      try {
        fs.lstatSync(ancestor);
      } catch (entryError) {
        if ((entryError as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw entryError;
        }
        const parent = dirname(ancestor);
        if (parent === ancestor) throw entryError;
        ancestor = parent;
        continue;
      }
      // The closest existing entry must be a directory reached without a
      // dangling link; statting a dangling link throws.
      //
      // 日本語
      // 既存の最も近い親は、リンク切れを経由せずに到達できるディレクトリである必要がある。
      // 切れたリンクの stat は例外を投げる。
      if (!fs.statSync(ancestor).isDirectory()) {
        throw error;
      }
      return undefined;
    }
  }
  if (!before.isFile()) {
    throw new Error('Configuration path is not a regular file.');
  }
  const content = fs.readFileSync(filePath, 'utf8');
  const after = fs.statSync(filePath);
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs ||
    before.ctimeMs !== after.ctimeMs
  ) {
    throw new Error('Configuration file changed while it was read.');
  }
  return content;
}
