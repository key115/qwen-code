/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: リリース時のバージョン更新（`pnpm version`）で
// package.json の書式（依存の並び順や空ブロック）が勝手に変わらないようにする
// 小さなヘルパー。scripts/version.js から呼ばれ、更新前のテキストの
// "version" 行だけを新しい値に差し替える。
// 【補足】`m` フラグ付き正規表現なので行頭 `^` は各行の先頭に一致する。
// インデントがちょうど 2 スペースの "version" 行＝トップレベルのキーだけを対象にし、
// ネストしたオブジェクト内の "version" には一致しないようにしている。
const TOP_LEVEL_VERSION = /^( {2}"version": )"[^"]*"/m;

/**
 * Carry the version `pnpm version` wrote into the manifest text as it was
 * before, so a release bump changes the version and nothing else.
 *
 * `pnpm version` re-serializes every manifest it touches: it sorts dependency
 * blocks and drops empty ones. The v0.24.4 bump moved
 * `@modelcontextprotocol/sdk` inside the VS Code companion's dependencies,
 * which reordered its generated NOTICES.txt and failed main CI (#12486).
 *
 * 日本語
 * `pnpm version` がマニフェスト（package.json）に書き込んだバージョンを、
 * 実行前のマニフェストテキストへ移し替える。これによりリリースの
 * バージョン更新で変わるのはバージョン番号だけになる。
 *
 * `pnpm version` は触ったマニフェストをすべて再シリアライズし、依存ブロックを
 * ソートし、空のブロックを削除してしまう。v0.24.4 の更新では VS Code companion の
 * dependencies 内で `@modelcontextprotocol/sdk` の位置が変わり、自動生成される
 * NOTICES.txt の順序が変わって main の CI が失敗した（#12486）。
 *
 * 【補足】処理の流れ:
 * 1. 更新後テキストを JSON.parse して新しい version を取り出す。
 * 2. version が文字列でない、または元テキストにトップレベル version 行が
 *    見つからない場合は、安全側に倒して更新後テキストをそのまま返す。
 * 3. 見つかった場合は元テキストの該当行の値だけを置換する
 *    （JSON.stringify で引用符とエスケープを付ける）。
 *
 * @param {string} original - Manifest text before `pnpm version` ran（`pnpm version` 実行前のマニフェストテキスト）
 * @param {string} updated - Manifest text after `pnpm version` ran（`pnpm version` 実行後のマニフェストテキスト）
 * @returns {string} `original` with its top-level version replaced, or
 *   `updated` when the version cannot be located in `original`
 *   （トップレベルの version だけを差し替えた `original`。`original` 内に
 *   version が見つからない場合は `updated` をそのまま返す）
 */
export function keepManifestLayout(original, updated) {
  const { version } = JSON.parse(updated);
  if (typeof version !== 'string' || !TOP_LEVEL_VERSION.test(original)) {
    return updated;
  }
  return original.replace(
    TOP_LEVEL_VERSION,
    (_, prefix) => `${prefix}${JSON.stringify(version)}`,
  );
}
