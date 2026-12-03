/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolvePath } from './resolvePath.js';

// 【補足】このファイルの役割: ディレクトリパスの入力補完（Tab 補完）候補を返す。
// 主な呼び出し元: ui/commands/addDirCommand.tsx（/add-dir）、ui/components/shared/DirectoryPathInput.tsx。

/**
 * Returns sub-directory candidates that complete a user-typed path fragment.
 *
 * The fragment may be absolute (`/foo/bar`), relative (`./foo`), or start
 * with `~` for the home directory. The function walks the resolved parent
 * directory, drops dotfiles, keeps only directories, and returns paths in
 * the same style the user typed (absolute → absolute, relative → relative).
 *
 * Shared between:
 *   - the `/add-dir` slash command (Tab completion in the prompt)
 *   - the AddWorkspaceDirectory flow inside the /permissions Trust tab
 *
 * Errors (missing parent dir, permission denied, etc.) collapse to an
 * empty list so callers never need to wrap the call.
 */
// ユーザーが途中まで入力したパスを補完する、サブディレクトリの候補を返す。
// 入力は絶対パス（`/foo/bar`）、相対パス（`./foo`）、
// ホームを表す `~` から始まるパスに対応する。
// 解決した親ディレクトリを調べ、隠し項目を除いたディレクトリだけを、
// 入力と同じ形式（絶対なら絶対、相対なら相対）で返す。
// 次の箇所で共有する。
// - `/add-dir` スラッシュコマンド（プロンプトでの Tab 補完）
// - /permissions の Trust タブにある AddWorkspaceDirectory の操作
// 親ディレクトリの不在や権限不足などのエラーでは空の一覧を返すため、
// 呼び出し側で例外を処理する必要はない。
export function getDirectoryCompletions(
  partialArg: string,
  cwd: string = process.cwd(),
): string[] {
  // 【補足】処理の流れ（例: cwd=/home/u、入力 "./sr"）:
  //  1. resolvePath() で ~ や %USERPROFILE% を展開し、相対なら cwd と結合 → /home/u/sr
  //  2. 末尾が区切り文字でなく、そのパスが存在しなければ「途中まで入力した名前」とみなし、
  //     親ディレクトリ /home/u を検索し、"sr" を前方一致の接頭辞にする。
  //     存在する（または末尾が /）なら、そのディレクトリ直下の全サブディレクトリが候補。
  //  3. 隠しディレクトリ（. 始まり）を除いたディレクトリだけを残し、入力と同じ形式（絶対/相対）で返す → ["src"]
  // 同期 API（existsSync/readdirSync）を使っているのは、キー入力ごとの補完で結果をすぐ返すため。
  try {
    const expanded = resolvePath(partialArg);
    const base = path.isAbsolute(expanded)
      ? expanded
      : path.join(cwd, expanded);

    const isPartialSegment = !base.endsWith(path.sep) && !fs.existsSync(base);
    const searchDir = isPartialSegment ? path.dirname(base) : base;
    const prefix = isPartialSegment ? path.basename(base) : '';

    if (!fs.existsSync(searchDir)) return [];

    const entries = fs.readdirSync(searchDir, { withFileTypes: true });
    return entries
      .filter(
        (e) =>
          e.isDirectory() &&
          !e.name.startsWith('.') &&
          e.name.startsWith(prefix),
      )
      .map((e) => {
        const full = path.join(searchDir, e.name);
        return path.isAbsolute(partialArg) || partialArg.startsWith('~')
          ? full
          : path.relative(cwd, full);
      });
  } catch {
    return [];
  }
}
