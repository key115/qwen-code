/**
 * @license
 * Copyright 2025 Qwen team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

// 【補足】このファイルの役割: esbuild でバンドルした配布物（dist/cli.js と dist/chunks/*.js）でも、
// ソース実行時でも、同じ方法で「cli.js と同じ階層にある資産ディレクトリ」（bundled/, vendor/, locales/ 等）
// を見つけられるようにする。ESM では Java の getResource() に相当する手段として import.meta.url
// （現在のモジュールファイルの URL）からパスを組み立てるのが定石。
// 主な呼び出し元: packages/cli/src/config/agent-execution.ts、packages/cli/src/config/mem0-settings.ts、
// packages/cli/src/ui/opentui/opentui-assets.ts。

/**
 * Name of the directory under `dist/` that esbuild emits shared chunks into.
 *
 * Hardcoded here to match `esbuild.config.js`'s
 * `chunkNames: 'chunks/[name]-[hash]'` setting. The two files each define
 * their own copy (esbuild.config.js runs before any TS compile step and so
 * cannot import this module), so renaming here requires renaming the
 * `BUNDLE_CHUNK_DIR` constant in `esbuild.config.js` in the same commit.
 * The comment block in `esbuild.config.js` cross-references this file as
 * the authoritative definition for runtime callers.
 *
 * If you change this value, also re-check anything that filters or lists
 * `dist/` entries (e.g. `scripts/prepare-package.js`,
 * `scripts/create-standalone-package.js`,
 * `vscode-ide-companion/scripts/copy-bundled-cli.js`).
 *
 * 日本語
 * esbuild が共有チャンク（shared chunk）を出力する `dist/` 配下のディレクトリ名。
 *
 * `esbuild.config.js` の `chunkNames: 'chunks/[name]-[hash]'` 設定に合わせてここでハードコードしている。
 * 2 つのファイルはそれぞれ独自に値を定義している（esbuild.config.js は TS のコンパイルより前に実行されるため
 * このモジュールを import できない）。したがってここで名前を変えるなら、同じコミットで `esbuild.config.js` の
 * `BUNDLE_CHUNK_DIR` 定数も変更する必要がある。`esbuild.config.js` のコメントブロックは、実行時の呼び出し元に
 * とっての正規の定義としてこのファイルを相互参照している。
 *
 * この値を変える場合は、`dist/` のエントリを絞り込んだり列挙したりする処理
 * （例: `scripts/prepare-package.js`、`scripts/create-standalone-package.js`、
 * `vscode-ide-companion/scripts/copy-bundled-cli.js`）も再確認すること。
 */
export const BUNDLE_CHUNK_DIR = 'chunks';

/**
 * Resolves the on-disk directory a module should treat as a sibling of the
 * bundled `cli.js` entry, given the caller's `import.meta.url`.
 *
 * Why this exists: `esbuild.config.js` ships with `splitting: true` and
 * `chunkNames: '<BUNDLE_CHUNK_DIR>/[name]-[hash]'`, so modules that are
 * hoisted into a shared chunk live at `dist/<BUNDLE_CHUNK_DIR>/<chunk>.js`.
 * Any code that derives a path from `import.meta.url` and joins a sibling
 * asset (e.g. `bundled/`, `vendor/`, `locales/`, `examples/`) would
 * otherwise land in `dist/<BUNDLE_CHUNK_DIR>/<asset>` and miss the actual
 * `dist/<asset>` location.
 *
 * The fix is intentionally narrow: only strip the trailing path segment
 * when its basename matches `BUNDLE_CHUNK_DIR`. In source / transpiled /
 * non-split builds the trailing segment is the source directory's own
 * name, never that constant, so this is a no-op there.
 *
 * Centralising the check keeps the coupling to esbuild's `chunkNames`
 * setting in one place — if that ever changes, only `BUNDLE_CHUNK_DIR`
 * needs updating (and `esbuild.config.js` picks up the new value via the
 * imported constant).
 *
 * 日本語
 * 呼び出し元の `import.meta.url` を受け取り、そのモジュールがバンドル済み `cli.js` エントリの
 * 「兄弟（同じ階層）」として扱うべきディスク上のディレクトリを解決する。
 *
 * これが存在する理由: `esbuild.config.js` は `splitting: true` と
 * `chunkNames: '<BUNDLE_CHUNK_DIR>/[name]-[hash]'` で出力するため、共有チャンクに巻き上げられた
 * モジュールは `dist/<BUNDLE_CHUNK_DIR>/<chunk>.js` に置かれる。`import.meta.url` からパスを導出して
 * 兄弟の資産（例: `bundled/`, `vendor/`, `locales/`, `examples/`）を join するコードは、そのままだと
 * `dist/<BUNDLE_CHUNK_DIR>/<asset>` を指してしまい、実際の `dist/<asset>` を見つけられない。
 *
 * 修正は意図的に狭くしている: 末尾のパス要素のベース名が `BUNDLE_CHUNK_DIR` と一致するときだけ取り除く。
 * ソース実行・トランスパイル済み・非分割ビルドでは末尾要素はソースディレクトリ自身の名前であり、
 * この定数と一致することはないので、そこでは何もしない（no-op）。
 *
 * チェックを一か所にまとめることで、esbuild の `chunkNames` 設定への依存を一か所に閉じ込める。
 * それが変わっても `BUNDLE_CHUNK_DIR` だけ更新すればよい（`esbuild.config.js` は import した定数経由で
 * 新しい値を拾う）。
 * 【注意: 実装との差異】上の定数の説明にあるとおり、実際の esbuild.config.js はこのモジュールを
 * import しておらず、独自に `const BUNDLE_CHUNK_DIR = 'chunks'` を定義している。
 * したがって変更時は両方を手で揃える必要がある。
 *
 * 【補足】例: dist/chunks/foo-ABC123.js から呼ぶと dist/ を返し、
 * packages/cli/src/config/x.ts（ソース実行）から呼ぶと packages/cli/src/config を返す。
 *
 * @param importMetaUrl Pass `import.meta.url` from the caller. It must be
 *   evaluated at the caller's chunk so the resolution matches that chunk's
 *   on-disk location; centralising the `fileURLToPath`/`dirname` work here
 *   does not change that.
 *   （呼び出し元の `import.meta.url` を渡すこと。解決結果がそのチャンクのディスク上の位置と一致するよう、
 *   呼び出し元のチャンクで評価される必要がある。`fileURLToPath`/`dirname` の処理をここに集約しても
 *   その点は変わらない。）
 * @returns The directory that should be used as the anchor for sibling
 *   asset lookups (`path.join(result, 'bundled')`, etc.).
 *   （兄弟資産を探す際の基準として使うべきディレクトリ（`path.join(result, 'bundled')` など）。）
 */
export function resolveBundleDir(importMetaUrl: string): string {
  const moduleDir = path.dirname(fileURLToPath(importMetaUrl));
  return path.basename(moduleDir) === BUNDLE_CHUNK_DIR
    ? path.dirname(moduleDir)
    : moduleDir;
}
