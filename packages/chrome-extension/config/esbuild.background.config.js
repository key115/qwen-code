/**
 * @file esbuild configuration for the background service worker
 * Transpiles the TS/JS entry point into MV3-ready JS while keeping file layout.
 *
 * 日本語
 * バックグラウンドのサービスワーカー（service worker）用の esbuild 設定。
 * TS/JS のエントリーポイントを、ファイル配置を保ったまま Manifest V3（MV3）で動く JS に変換する。
 */

// 【補足】このファイルの役割: Chrome 拡張のビルドスクリプト本体（Node から直接実行する設定兼スクリプト）。
// - package.json の build / build:bg / build:bg:watch と、scripts/dev-watch.js（--watch 付き）から実行される
// - 2 つのエントリーをバンドルする: src/background/service-worker（拡張のバックグラウンド処理）と
//   src/sidepanel/capability-status（グローバル変数 QwenCapabilityStatus として public/sidepanel.js から使われる）
// - 出力先は既定で dist/extension（環境変数 EXTENSION_OUT_DIR で上書き可）。静的ファイルのコピーは
//   scripts/sync-extension.js の担当で、このファイルは JS の変換だけを行う
// - 非 watch 時は esbuild のメタファイル（入出力の対応表）を dist/esbuild.json に書き出し、
//   scripts/artifact-scan.js が成果物の検査に使う

// 【補足】次行の global コメントは ESLint への指示で、process と console を既知のグローバル変数として扱わせる。
/* global process, console */

import * as esbuild from 'esbuild';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const isWatch = process.argv.includes('--watch');
const isProduction = process.argv.includes('--production');
const outDir = path.resolve(
  projectRoot,
  process.env.EXTENSION_OUT_DIR || 'dist/extension',
);

// Resolve an entry point, preferring .ts when present (fallback to .js)
// エントリーポイントのパスを解決する。.ts があればそれを優先し、無ければ .js にフォールバックする
function resolveEntry(relativePathWithoutExt) {
  const tsPath = path.join(projectRoot, `${relativePathWithoutExt}.ts`);
  if (fs.existsSync(tsPath)) {
    return tsPath;
  }
  return path.join(projectRoot, `${relativePathWithoutExt}.js`);
}

// 【補足】ビルド対象ごとの個別オプション。共通オプションは build() 内でスプレッド構文（...）で合成する。
// globalName を指定すると、IIFE 形式の出力が window.QwenCapabilityStatus として公開される。
const builds = [
  {
    entryPoints: [resolveEntry('src/background/service-worker')],
  },
  {
    entryPoints: [resolveEntry('src/sidepanel/capability-status')],
    globalName: 'QwenCapabilityStatus',
  },
];

// 【補足】esbuild.context() は増分ビルド用のコンテキストを作る API。watch 時は ctx.watch() で
// ファイル変更を監視し続け、通常ビルド時は ctx.rebuild() を 1 回だけ実行して dispose() で後始末する。
// Promise.all で全エントリーを並列に処理する。format: 'iife' はモジュール機構を使わない即時実行関数形式で、
// <script> タグやサービスワーカーでそのまま読み込める。production では minify し、開発時は sourcemap を付ける。
async function build() {
  const contexts = await Promise.all(
    builds.map((buildOptions) =>
      esbuild.context({
        ...buildOptions,
        bundle: true,
        platform: 'browser',
        format: 'iife',
        target: ['chrome115'],
        minify: isProduction,
        sourcemap: !isProduction,
        metafile: !isWatch,
        outdir: outDir,
        outbase: path.join(projectRoot, 'src'),
        logLevel: 'info',
      }),
    ),
  );

  if (isWatch) {
    console.log('Watching background/content scripts...');
    await Promise.all(contexts.map((ctx) => ctx.watch()));
  } else {
    const results = await Promise.all(contexts.map((ctx) => ctx.rebuild()));
    // 【補足】各ビルドのメタファイル（inputs/outputs）を 1 つのオブジェクトにマージする。
    const metafile = results.reduce(
      (combined, result) => ({
        inputs: { ...combined.inputs, ...result.metafile.inputs },
        outputs: { ...combined.outputs, ...result.metafile.outputs },
      }),
      { inputs: {}, outputs: {} },
    );
    // Lands next to the output directory root (dist/esbuild.json by default)
    // so artifact-scan.js resolves the same path, including overrides.
    //
    // 日本語
    // 出力ディレクトリのルートの隣（既定では dist/esbuild.json）に置く。
    // こうすることで、EXTENSION_OUT_DIR の上書きを含め、artifact-scan.js が同じパスを解決できる。
    const metafilePath = path.join(path.dirname(outDir), 'esbuild.json');
    fs.mkdirSync(path.dirname(metafilePath), { recursive: true });
    fs.writeFileSync(metafilePath, JSON.stringify(metafile, null, 2));
    await Promise.all(contexts.map((ctx) => ctx.dispose()));
    console.log('Background/content build complete!');
  }
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
