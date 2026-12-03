/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スクリプトが `node scripts/xxx.js` として直接実行されたのか、
// それとも別のスクリプト／テストから import されたのかを判定する共通ヘルパー。
// Java の `public static void main` に相当する「直接実行時だけ main 処理を走らせる」
// 判定を ESM で行うためのもので、scripts/verify-pr-*.mjs や scripts/setup-worktree.js 等で
// `if (isEntryPoint(import.meta.url, process.argv[1])) main();` の形で使われる。
// これがないと、テストがスクリプトを import しただけで本処理が動いてしまう。
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Whether the module is the executed entry point rather than an import.
 *
 * `import.meta.url` is a percent-encoded file URL, so comparing it to a plain
 * `file://` + path breaks on spaces or non-ASCII characters. Both sides are
 * resolved through `realpath`, because Node resolves the entry module's
 * symlinks while `argv[1]` keeps the path the shell was given.
 *
 * 日本語
 * このモジュールが import されたのではなく、実行されたエントリーポイント
 * そのものかどうかを返す。
 *
 * `import.meta.url` はパーセントエンコードされた file URL なので、単純に
 * `file://` + パスと文字列比較すると、空白や非 ASCII 文字を含むパスで失敗する。
 * Node はエントリーモジュールのシンボリックリンクを解決する一方、`argv[1]` は
 * シェルに渡されたパスのままなので、両方を `realpath` で実体パスに解決してから比べる。
 * 【補足】ファイルが存在しない等で realpathSync が例外を投げた場合は false
 * （エントリーポイントではない）として扱う。
 */
export function isEntryPoint(metaUrl, argv1) {
  if (!argv1) return false;
  try {
    return (
      realpathSync(resolve(argv1)) === realpathSync(fileURLToPath(metaUrl))
    );
  } catch {
    return false;
  }
}
