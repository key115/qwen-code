/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { Buffer } from 'node:buffer';
import { readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

// 【補足】このファイルの役割: Test Failure Explorer 拡張（Vitest の JSON レポートを MCP 経由で検索・表示する拡張）の
// ビルドスクリプト。package.json の "build"（npm run clean && node scripts/build.mjs）から実行され、esbuild で 2 つを作る:
//   1. dist/main.js … Node.js で動く MCP サーバー（src/main.ts。qwen-extension.json から stdio で起動される）
//   2. dist/app.html … MCP App（React 製 UI、src/app/main.tsx）の CSS と JS をすべてインライン化した単一 HTML
// banner の createRequire は、ESM 出力の中に CommonJS の require() 呼び出しが残っても動くようにするためのもの。
await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/main.js',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
});
// 【補足】ブラウザ用 App のバンドル。write: false でファイルに書かず、メモリ上の outputFiles から JS と CSS を取り出す。
const app = await build({
  entryPoints: ['src/app/main.tsx'],
  outfile: 'dist/app.js',
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'iife',
  minify: true,
  legalComments: 'inline',
  define: { 'process.env.NODE_ENV': '"production"' },
  write: false,
});
// 【補足】index.html のプレースホルダーに CSS と JS を埋め込む。
// - replace の第 2 引数を関数にするのは、"$&" などの置換パターンが解釈されるのを防ぐため。
// - "</style" / "</script" をエスケープするのは、HTML パーサーがそこで要素を途中終了させないため。
// - MCP Apps ホストのリソース上限 1 MiB を超えたらビルドを失敗させる。
const script = app.outputFiles.find((file) => file.path.endsWith('.js')).text;
const style = app.outputFiles.find((file) => file.path.endsWith('.css')).text;
const html = (await readFile('src/app/index.html', 'utf8'))
  .replace(
    '<!-- APP_STYLE -->',
    () => `<style>${style.replace(/<\/style/gi, '<\\/style')}</style>`,
  )
  .replace(
    '<!-- APP_SCRIPT -->',
    () => `<script>${script.replace(/<\/script/gi, '<\\/script')}</script>`,
  );
if (Buffer.byteLength(html, 'utf8') > 1024 * 1024) {
  throw new Error('MCP App HTML exceeds the host 1 MiB resource limit.');
}
await writeFile('dist/app.html', html);
