#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// CLI sources import the vendored Ink engine as 'ink'. The tsconfig paths,
// Vitest aliases and Bun build config resolve that to src/ink/index.ts, but
// plain Node would look for a package named "ink" in node_modules. Rewrite
// the compiled specifiers in dist/ to relative paths so unbundled Node loads
// the vendored copy without any workspace package named "ink".
//
// 日本語
// CLI のソースは同梱（vendored）した Ink エンジンを 'ink' という名前で import している。tsconfig の paths、
// Vitest のエイリアス、Bun のビルド設定はこれを src/ink/index.ts に解決するが、素の Node は
// node_modules から "ink" という名前のパッケージを探してしまう。そこで dist/ 内のコンパイル済みの
// import 指定子（specifier）を相対パスに書き換え、"ink" という名前のワークスペースパッケージが無くても、
// バンドルしない素の Node で同梱版を読み込めるようにする。
// 【補足】このファイルの役割: package.json の "build" スクリプトで、tsc によるビルド（../scripts/build_package.js）の
// 直後に実行される後処理。Ink は React でターミナル UI を描画するライブラリで、本リポジトリでは
// src/ink/ にフォークして同梱している。tsc は paths エイリアスを出力時に書き換えないため、この後処理が必要。

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(scriptDir, '..');

// 【補足】書き換え対象の正規表現。次の 3 形式の 'ink' / "ink" を捕捉する:
//   1. `from 'ink'`（静的 import / export ... from）
//   2. `import('ink')`（動的 import）
//   3. 行頭の `import 'ink'`（副作用のみの import）
// `(['"])ink\2` の \2 は「開きと同じ種類の引用符で閉じる」ことを表す後方参照。
// `\b` により 'ink' の前後が単語境界であることを保証し、'ink-xxx' のような別パッケージは対象外になる
// （引用符で閉じる必要があるため）。フラグ g=全置換、m=^ を各行頭にマッチさせる。
const bareInkSpecifier =
  /(\bfrom\s*|\bimport\s*\(\s*|^\s*import\s*)(['"])ink\2/gm;

// 【補足】ソース文字列中の 'ink' 指定子を specifier（相対パス）に置き換える。前置部分と引用符の種類は保持する。
// export されているのはユニットテストから直接呼べるようにするため【推測】。
export function rewriteInkSpecifiers(source, specifier) {
  return source.replace(
    bareInkSpecifier,
    (_match, prefix, quote) => `${prefix}${quote}${specifier}${quote}`,
  );
}

// 【補足】file から Ink のエントリー（dist/src/ink/index.js）への相対パスを ESM の指定子として作る。
// Windows の区切り文字 `\` を `/` に変換し、'./' や '../' で始まらない場合は './' を付ける
// （ESM では 'foo/bar.js' のような裸の指定子はパッケージ名と解釈されるため）。
export function inkSpecifierFor(file, inkEntry) {
  const relative = path
    .relative(path.dirname(file), inkEntry)
    .split(path.sep)
    .join('/');
  return relative.startsWith('.') ? relative : `./${relative}`;
}

// 【補足】dist/ 配下の全 .js / .d.ts ファイルを再帰的に走査し、内容が変わったファイルだけ書き戻す。
// 戻り値は書き換えたファイル数。Ink のエントリーがまだ無い（ビルド未完了）場合はエラーで止める。
export function rewriteDistInkImports(distDir) {
  const inkEntry = path.join(distDir, 'src/ink/index.js');
  if (!existsSync(inkEntry)) {
    throw new Error(`Vendored Ink entry not found: ${inkEntry}`);
  }
  let rewritten = 0;
  for (const relative of readdirSync(distDir, { recursive: true })) {
    if (!/\.(?:js|d\.ts)$/.test(relative)) continue;
    const file = path.join(distDir, relative);
    const source = readFileSync(file, 'utf8');
    const next = rewriteInkSpecifiers(source, inkSpecifierFor(file, inkEntry));
    if (next !== source) {
      writeFileSync(file, next);
      rewritten++;
    }
  }
  return rewritten;
}

// 【補足】このファイルが `node rewrite-ink-imports.mjs` として直接実行されたときだけ本処理を走らせる
// （Python の `if __name__ == '__main__':` 相当）。import された場合は関数定義だけを提供する。
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const count = rewriteDistInkImports(path.join(cliRoot, 'dist'));
  process.stdout.write(`Rewrote vendored Ink imports in ${count} files.\n`);
}
