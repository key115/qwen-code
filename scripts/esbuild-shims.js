/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shims for esbuild ESM bundles.
 *
 * With code-splitting enabled, the inject is applied per-chunk and the
 * exported bindings cannot collide with `var __dirname` polyfills that
 * vendored libraries (e.g. yargs) emit in their own ESM compat layers.
 * To stay collision-free, this file exposes prefixed names; the build
 * config uses esbuild `define` to rewrite free `__dirname` / `__filename`
 * references in source to these prefixed identifiers, while leaving
 * vendor-declared locals untouched.
 *
 * 日本語
 * esbuild で ESM バンドルを作るときに注入（inject）するシム（shim: 互換用の穴埋めコード）。
 *
 * コード分割（code-splitting）を有効にすると、inject はチャンク（分割された出力ファイル）ごとに
 * 適用される。そのとき、ここで export する名前が、同梱ライブラリ（例: yargs）が独自の ESM 互換層で
 * 宣言する `var __dirname` ポリフィルと衝突してはならない。衝突を避けるため、このファイルは
 * 接頭辞付きの名前（__qwen_dirname など）を公開する。ビルド設定側は esbuild の `define` で
 * ソース中の「自由な（どこにも宣言されていない）」`__dirname` / `__filename` 参照をこれらの
 * 接頭辞付き識別子に書き換え、ライブラリが自前で宣言したローカル変数には手を付けない。
 *
 * 【補足】このファイルの役割: ルートの esbuild.config.js から `inject` として読み込まれる。
 * ESM（ES Modules）には CommonJS にあった `require` / `__dirname` / `__filename` が存在しないため、
 * それらに依存するコード（自前コード・依存ライブラリ双方）をバンドル後の dist/cli.js でも
 * 動かせるようにする。これがないと実行時に「require is not defined」等で落ちる。
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

// 【補足】createRequire は ESM の中から CommonJS 形式の require 関数を作る Node.js API。
// import.meta.url（このモジュール自身の file:// URL）を基準にモジュールを解決する。
const _require = createRequire(import.meta.url);

// 【補足】グローバルに require が無い場合だけ設定する。動的に `require(...)` を呼ぶ
// 依存ライブラリ（ESM バンドル内では本来未定義）が動くようにするための保険。

if (typeof globalThis.require === 'undefined') {
  globalThis.require = _require;
}

export const require = _require;
// IMPORTANT: __qwen_filename / __qwen_dirname always resolve to this shim's
// chunk file — i.e. dist/chunks/ in a built bundle, NOT the directory of any
// source file that uses bare __dirname / __filename. esbuild's `define`
// rewrites all free references in source code to these symbols, so to get a
// per-file path you MUST declare a local shadow at the top of your module:
//   const __filename = fileURLToPath(import.meta.url);
//   const __dirname = path.dirname(__filename);
// Even with a local shadow, under code-splitting the path can still point to
// dist/chunks/ rather than the source dir — sibling-asset lookups (vendor/,
// bundled/, locales/) must strip a trailing `chunks` segment. See
// skill-manager.ts / ripgrepUtils.ts / i18n/index.ts for the pattern.
//
// 日本語
// 重要: __qwen_filename / __qwen_dirname は常に「このシムが入ったチャンクファイル」の位置、
// つまりビルド済みバンドルでは dist/chunks/ を指す。素の __dirname / __filename を使っている
// ソースファイル自身のディレクトリではない。esbuild の `define` がソース中の自由な参照を
// すべてこれらのシンボルに書き換えるため、ファイルごとのパスが欲しいならモジュール先頭で
// 次のようにローカル変数で覆い隠す（shadow する）必要がある:
//   const __filename = fileURLToPath(import.meta.url);
//   const __dirname = path.dirname(__filename);
// ローカルで覆い隠しても、コード分割下ではパスがソースのディレクトリでなく dist/chunks/ を
// 指すことがある。そのため同階層のアセット（vendor/, bundled/, locales/）を探す処理では、
// 末尾の `chunks` セグメントを取り除かなければならない。実例は
// skill-manager.ts / ripgrepUtils.ts / i18n/index.ts を参照。
export const __qwen_filename = fileURLToPath(import.meta.url);
export const __qwen_dirname = dirname(__qwen_filename);
