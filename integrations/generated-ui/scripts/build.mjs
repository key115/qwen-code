/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: Generated UI 拡張（integrations/generated-ui）のビルドスクリプト。
// package.json の "build" スクリプト（npm run clean && node scripts/build.mjs）から実行され、
// esbuild（高速な JS/TS バンドラー）で次の成果物を dist/ に作る。
//   1. dist/main.js / dist/bundled-main.js … Node.js で動く MCP サーバー本体（stdio で通信）
//   2. dist/app.html … ブラウザ（Web Shell など MCP Apps ホスト）の iframe に表示する 1 枚の HTML。
//      CSS・JS・Worker・QuickJS の WASM まで全部インライン化した自己完結ファイル
//   3. dist/skills/generated-ui/SKILL.md … モデル向けの使い方説明（スキル）
//   4. dist/THIRD_PARTY_NOTICES.txt … バンドルに含めた npm パッケージのライセンス一覧
// CLI 側は packages/cli/src/config/generated-ui-settings.ts がこの dist（bundled-main.js 等）を探して使う。
import { Buffer } from 'node:buffer';
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

// 【補足】(1) サーバー側のバンドル。src/main.ts（手動インストール版の拡張用）と
// src/bundled-main.ts（Qwen Code に同梱される版）の 2 つのエントリポイントを Node 22 向け ESM で出力する。
// banner で createRequire を差し込むのは、ESM 出力の中に CommonJS 由来の require() 呼び出しが
// 残っても動くようにするため（ESM には require が存在しない。Java でいうクラスローダーの差を埋める感覚）。
// metafile: true は「どのファイルをバンドルに含めたか」の一覧を得るためで、後半のライセンス収集で使う。
const server = await build({
  entryPoints: ['src/main.ts', 'src/bundled-main.ts'],
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  metafile: true,
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
});
// 【補足】ブラウザ向けバンドル共通の設定。iife（即時実行関数）形式・minify で 1 本の JS にまとめる。
// write: false なのでファイルには書かず、結果をメモリ上（outputFiles）で受け取り、後で HTML に埋め込む。
const browser = {
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'iife',
  minify: true,
  legalComments: 'inline',
  metafile: true,
  write: false,
};
// 【補足】(2) Web Worker 側（src/app/worker.ts。QuickJS の WASM を含むので大きい）をバンドルし、
// gzip 圧縮 → Base64 文字列にする。この文字列は次の app ビルドで定数 __WORKER_GZIP_BASE64__ として
// 埋め込まれ、実行時に src/app/main.ts の createWorker() が解凍して Blob URL から Worker を起動する。
// 外部ファイルを fetch せずに済むので、ネットワーク禁止（CSP）の iframe 内でも動く。
const worker = await build({
  ...browser,
  entryPoints: ['src/app/worker.ts'],
});
const workerGzip = gzipSync(worker.outputFiles[0].contents).toString('base64');
// 【補足】(3) iframe で動く App 本体（src/app/main.ts）をバンドル。define はビルド時の文字列置換で、
// Java の定数埋め込みに近い。process.env.NODE_ENV も "production" に固定して依存ライブラリの開発用コードを落とす。
const app = await build({
  ...browser,
  entryPoints: ['src/app/main.ts'],
  outfile: 'dist/app.js',
  define: {
    __WORKER_GZIP_BASE64__: JSON.stringify(workerGzip),
    'process.env.NODE_ENV': '"production"',
  },
});
// 【補足】(4) index.html のプレースホルダー（<!-- APP_STYLE --> / <!-- APP_SCRIPT -->）に CSS と JS を
// 直接埋め込み、単一 HTML にする。
// - replace の第 2 引数を関数にしているのは、文字列で渡すと "$&" などが置換パターンとして解釈されるのを防ぐため。
// - JS 中の "</script" を "<\/script" にエスケープするのは、HTML パーサーがそこで script 要素を
//   途中終了させてしまうのを防ぐため。
// - ホスト（MCP Apps）のリソース上限 1 MiB を超えたらビルドを失敗させる。
const script = app.outputFiles.find((file) => file.path.endsWith('.js')).text;
const style = app.outputFiles.find((file) => file.path.endsWith('.css')).text;
const html = (await readFile('src/app/index.html', 'utf8'))
  .replace('<!-- APP_STYLE -->', () => `<style>${style}</style>`)
  .replace(
    '<!-- APP_SCRIPT -->',
    () => `<script>${script.replace(/<\/script/gi, '<\\/script')}</script>`,
  );
if (Buffer.byteLength(html, 'utf8') > 1024 * 1024) {
  throw new Error('Generated UI bootstrap exceeds the host 1 MiB limit.');
}
await writeFile('dist/app.html', html);
await mkdir('dist/skills/generated-ui', { recursive: true });
await copyFile(
  'skills/generated-ui/SKILL.md',
  'dist/skills/generated-ui/SKILL.md',
);

// 【補足】(5) サードパーティーライセンス表記の生成。
// 3 つのバンドル（server / worker / app）の metafile.inputs から node_modules 配下の入力ファイルを拾い、
// そのファイルから親ディレクトリへ遡って最初に見つかった name 付き package.json を「所属パッケージ」とみなす
// （キーはパッケージのディレクトリなので、同じパッケージは 1 回だけ登録される）。
// その後パッケージ名@バージョン順に並べ、LICENSE/COPYING/NOTICE 系ファイルを連結して書き出す。
// ライセンスファイルが無いパッケージをバンドルした場合は、配布前に気付けるようビルドを失敗させる。
const packages = new Map();
for (const artifact of [server, worker, app]) {
  for (const input of Object.keys(artifact.metafile.inputs)) {
    if (!input.replaceAll('\\', '/').includes('node_modules/')) continue;
    let directory = dirname(resolve(input));
    while (directory !== dirname(directory)) {
      let manifest;
      try {
        manifest = JSON.parse(
          await readFile(join(directory, 'package.json'), 'utf8'),
        );
      } catch (error) {
        // 【補足】package.json が無いディレクトリ（ENOENT）は無視して 1 つ上へ進む。それ以外の失敗は異常として投げる。
        if (error.code !== 'ENOENT') throw error;
      }
      if (manifest?.name) {
        packages.set(directory, manifest);
        break;
      }
      directory = dirname(directory);
    }
  }
}
const notices = [];
for (const [directory, manifest] of [...packages].sort(([, a], [, b]) =>
  `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`),
)) {
  const licenses = (await readdir(directory, { withFileTypes: true }))
    .filter(
      (entry) =>
        entry.isFile() &&
        /^(licen[cs]e|copying|notice)([.-].*)?$/i.test(entry.name),
    )
    .map((entry) => entry.name)
    .sort();
  if (licenses.length === 0) {
    throw new Error(`Bundled dependency has no license file: ${manifest.name}`);
  }
  notices.push(
    `${manifest.name}@${manifest.version}\nLicense: ${manifest.license ?? 'See below'}\n` +
      (
        await Promise.all(
          licenses.map(
            async (file) =>
              `${file}\n${await readFile(join(directory, file), 'utf8')}`,
          ),
        )
      ).join('\n'),
  );
}
await writeFile('dist/THIRD_PARTY_NOTICES.txt', notices.join('\n\n---\n\n'));
