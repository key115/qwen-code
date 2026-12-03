/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The export-document build inlines its renderer into a standalone HTML file,
// so it must run as format:'iife' — under which esbuild lowers import.meta
// to {}. Any import.meta read in the graph then breaks every exported
// document at evaluation time (import.meta.env.X becomes ({}).env.X and
// throws; import.meta.url becomes ({}).url). Exactly one read is deliberate:
// DaemonWorkspaceProvider.tsx's guarded module-copy id, which arrives via the
// prebuilt web-shell transcript bundle.
//
// 日本語
// エクスポート用ドキュメントのビルドはレンダラーを単独の HTML ファイルにインライン化するので、
// format:'iife' で動かす必要がある。その形式では esbuild は import.meta を {} に置き換える。
// そのため依存グラフのどこかで import.meta を読んでいると、エクスポートした全ドキュメントが
// 評価時に壊れる（import.meta.env.X は ({}).env.X になって例外、import.meta.url は ({}).url になる）。
// 意図的な読み取りはちょうど 1 箇所だけ: DaemonWorkspaceProvider.tsx にある、ガード付きの
// モジュールコピー用 ID。これはビルド済みの web-shell トランスクリプトバンドル経由で入ってくる。
//
// 【補足】このファイルの役割: 上記を守るためのビルド時チェック関数を提供する。
// export-html/build.mjs が esbuild の警告一覧を findUnexpectedImportMeta() に渡し、
// 想定外の import.meta 読み取りがあればビルドを失敗させる。

const TOLERATED_BUNDLE = /web-shell[/\\]dist[/\\]transcript\.js$/;

// The deliberate read is one ternary
// (`typeof import.meta.url === 'string' && import.meta.url ? … : …`), and
// esbuild emits one empty-import-meta warning per import.meta occurrence —
// three for that ternary. Re-measure this constant in the same change as any
// refactor of that expression.
//
// 日本語
// 意図的な読み取りは 1 つの三項演算子
// （`typeof import.meta.url === 'string' && import.meta.url ? … : …`）で、esbuild は
// import.meta の出現 1 回ごとに empty-import-meta 警告を 1 つ出す。この三項演算子では 3 つになる。
// その式をリファクタリングするときは、同じ変更の中でこの定数も測り直すこと。
export const TOLERATED_TRANSCRIPT_IMPORT_META_READS = 3;

function formatLocation(warning) {
  const location = warning.location;
  if (!location) return '<unknown>';
  return `${location.file}:${location.line}:${location.column}`;
}

/**
 * Returns the empty-import-meta warnings the build must not tolerate: any
 * read outside the prebuilt transcript bundle, or reads from it beyond the
 * one deliberate site (a file-level allowlist alone cannot see a fourth read
 * landing in the same bundle).
 *
 * 日本語
 * ビルドが許容してはならない empty-import-meta 警告を返す。対象は、ビルド済みトランスクリプト
 * バンドル以外での読み取りすべてと、同バンドル内でも意図的な 1 箇所を超える読み取り
 * （ファイル単位の許可リストだけでは、同じバンドルに 4 つ目の読み取りが入っても検知できないため）。
 * 【補足】戻り値は「ファイル:行:列」形式の文字列配列。空配列ならビルド続行してよい。
 */
export function findUnexpectedImportMeta(warnings) {
  const unexpected = [];
  let tolerated = 0;
  for (const warning of warnings) {
    if (warning.id !== 'empty-import-meta') continue;
    const file = warning.location?.file ?? '';
    if (!TOLERATED_BUNDLE.test(file)) {
      unexpected.push(`${formatLocation(warning)}`);
      continue;
    }
    tolerated += 1;
    if (tolerated > TOLERATED_TRANSCRIPT_IMPORT_META_READS) {
      unexpected.push(
        `${formatLocation(warning)} (beyond the tolerated reads)`,
      );
    }
  }
  return unexpected;
}
