/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstatSync, readdirSync, type Dirent } from 'node:fs';
import nodeModule, { type ResolveFnOutput } from 'node:module';

// 【補足】このファイルの役割: esbuild でバンドルした配布版（dist/cli.js + dist/chunks/*.js）で、
// チャンク間の相対 import の解決を Node.js のモジュールフック（module.registerHooks）で肩代わりする。
// 起動時に dist/chunks/ を 1 回だけ一覧して「ファイル名 → URL」の索引を作り、既知のチャンクへの
// import は索引から即答する（shortCircuit）。呼び出し元は cli.ts（`qwen serve` 経路と `--acp` 起動経路）。
// 【推測】目的は起動高速化: チャンク数が多いと、import ごとの既定の解決処理（ファイルシステムへの問い合わせ）が
// 積み重なるため、索引で省略している。esbuild.config.js の chunkNames（`chunks/[name]-[hash]`）と対になる。

// Keep this layout in sync with esbuild.config.js and core/utils/bundlePaths.ts.
//
// 日本語
// この構成を esbuild.config.js および core/utils/bundlePaths.ts とそろえる。
// 【補足】esbuild が出力するチャンク名（例: `serve-ABCDEFGH.js`）= 名前 + `-` + 8 文字のハッシュ + `.js` に一致する正規表現。
const generatedChunkName = /^[\w.-]+-[A-Z0-9]{8}\.js$/u;
// Keep loader spellings in sync with config/shared-env-keys.ts.
//
// 日本語
// ローダーの表記を config/shared-env-keys.ts とそろえる。
const nodeLoaderOption =
  /(?:^|\s)(?:--(?:experimental[-_]loader|loader|import|require)(?=[\s=]|$)|-r(?=\s|$))/u;

// 【補足】entryUrl はバンドルの入口ファイル（dist/cli.js）の URL（cli.ts から import.meta.url を渡す）。
// 次のいずれかの場合は何もせず、Node.js 標準の解決に任せる:
//   1. registerHooks が存在しない古い Node.js
//   2. entryUrl が file: URL でない
//   3. NODE_OPTIONS や起動引数で独自ローダー（--loader / --import / --require / -r）が指定されている
//      （他のフックと競合させないため）
//   4. chunks/ ディレクトリが無い（開発実行など）か、生成チャンクが 1 つも無い

export function installBundledChunkResolver(entryUrl: string): void {
  // Read the optional method from the default binding. Node versions before
  // 22.15 do not provide a registerHooks named export.
  //
  // 日本語
  // 任意のメソッドはデフォルトインポートから取得する。Node.js 22.15 より前には
  // registerHooks の名前付きエクスポートがない。
  const { registerHooks } = nodeModule;
  const nodeOptions = process.env['NODE_OPTIONS']?.replace(/["\\]/gu, '') ?? '';
  if (
    typeof registerHooks !== 'function' ||
    !entryUrl.startsWith('file:') ||
    nodeLoaderOption.test([nodeOptions, ...process.execArgv].join(' '))
  ) {
    return;
  }

  const directory = new URL('./chunks', entryUrl);
  let entries: Dirent[];
  try {
    if (!lstatSync(directory).isDirectory()) return;
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    // Development builds and installations with a non-listable directory can
    // use ordinary resolution.
    //
    // 日本語
    // 開発用ビルドや、ディレクトリ一覧を取得できないインストール環境では
    // 通常のモジュール解決を使える。
    return;
  }

  // 【補足】byName: チャンクファイル名 → 解決結果、chunkUrls: 既知チャンクの URL 集合（import 元の判定に使う）。
  const byName = new Map<string, ResolveFnOutput>();
  const chunkUrls = new Set<string>();
  for (const entry of entries) {
    if (!entry.isFile() || !generatedChunkName.test(entry.name)) continue;
    const url = directory.href + '/' + entry.name;
    byName.set(entry.name, { url, format: 'module', shortCircuit: true });
    chunkUrls.add(url);
  }
  if (byName.size === 0) return;

  // Only resolve esbuild's exact relative imports between known bundle files.
  // Node still loads the .js and uses its regular cache for the same file URL.
  //
  // 日本語
  // 既知のバンドルファイル間で esbuild が生成した相対インポートに完全一致する場合だけ解決する。
  // .js の読み込みは引き続き Node.js が担当し、同じファイル URL には通常のキャッシュを使う。
  registerHooks({
    // 【補足】フックは import のたびに呼ばれる。対象は (a) 入口ファイルからの `./chunks/xxx.js`、
    // (b) チャンク同士の `./xxx.js` の 2 パターンのみ。索引に無いものは nextResolve（既定の解決）へ委譲する。
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL;
      let chunk: ResolveFnOutput | undefined;
      if (parent === entryUrl && specifier.startsWith('./chunks/')) {
        chunk = byName.get(specifier.slice('./chunks/'.length));
      } else if (
        parent !== undefined &&
        specifier.startsWith('./') &&
        chunkUrls.has(parent)
      ) {
        chunk = byName.get(specifier.slice('./'.length));
      }
      return chunk ?? nextResolve(specifier, context);
    },
  });
}
