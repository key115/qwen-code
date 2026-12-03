/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: VS Code 拡張機能（Qwen Code Companion）のビルドスクリプト。
// esbuild で 2 種類の成果物を作る:
//   1. 拡張機能本体 src/extension.ts → dist/extension.cjs（Node.js 上の拡張ホストで動く CommonJS）
//   2. Webview（チャット UI）src/webview/index.tsx → dist/webview.js ほか（ブラウザ環境で動く ESM）
// package.json の scripts（compile / watch / package 等）から `node esbuild.js [--production] [--watch]`
// として呼ばれる。--production で minify、--watch でファイル変更を監視して再ビルドする。
// 後半の各プラグインは、バンドル時の「モジュール解決」「ファイル読み込み」を差し替えるためのもの。
import esbuild from 'esbuild';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wasmLoader } from 'esbuild-plugin-wasm';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

// 【補足】ESM では __dirname が使えないため、import.meta.url から自前で作る。
// rootRequire はリポジトリルートを基準にした require（モジュール解決）関数。
const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');
const rootRequire = createRequire(resolve(repoRoot, 'package.json'));

/**
 * @type {import('esbuild').Plugin}
 */
// 【補足】ビルドの開始・終了とエラーを VS Code の problem matcher（タスク出力からエラー位置を拾う機能）
// が解析できる形式でコンソールに出すプラグイン。`F5` デバッグ時の watch タスクと連携する。
// JSDoc の @type は JS ファイルに TypeScript の型情報を付ける書き方（型チェック・補完用）。
const esbuildProblemMatcherPlugin = {
  name: 'esbuild-problem-matcher',

  setup(build) {
    const isWatchMode = build.initialOptions.watch;
    build.onStart(() => {
      if (isWatchMode) {
        console.log('[watch] build started');
      }
    });
    build.onEnd((result) => {
      result.errors.forEach(({ text, location }) => {
        console.error(`✘ [ERROR] ${text}`);
        console.error(
          `    ${location.file}:${location.line}:${location.column}:`,
        );
      });
      if (isWatchMode) {
        console.log('[watch] build finished');
      }
    });
  },
};

/**
 * Ensure a single React copy in the webview bundle by resolving from repo root.
 * Prevents mixing React 18/19 element types when nested node_modules exist.
 *
 * 日本語
 * React をリポジトリルートから解決させ、Webview バンドル内の React を 1 つに統一する。
 * node_modules が入れ子になっている場合に React 18 と 19 の要素型が混ざるのを防ぐ。
 * @type {import('esbuild').Plugin}
 *
 * 【注意: 実装との差異】この JSDoc（説明と @type Plugin）は直後の resolveFromRoot（ヘルパー関数）に
 * 付いているが、内容は下の reactDedupPlugin を説明したもの。
 * 【補足】React が 2 つバンドルされると「Invalid hook call」等の実行時エラーになるため、
 * 'react' などの import をすべてルートの 1 か所に向けている。ルートで解決できないときは
 * undefined を返して esbuild の通常の解決に任せる。
 */
const resolveFromRoot = (moduleId) => {
  try {
    return rootRequire.resolve(moduleId);
  } catch {
    return null;
  }
};

const reactDedupPlugin = {
  name: 'react-dedup',
  setup(build) {
    const aliases = [
      'react',
      'react-dom',
      'react-dom/client',
      'react/jsx-runtime',
      'react/jsx-dev-runtime',
    ];

    for (const alias of aliases) {
      build.onResolve({ filter: new RegExp(`^${alias}$`) }, () => {
        const resolved = resolveFromRoot(alias);
        if (!resolved) {
          return undefined;
        }
        return { path: resolved };
      });
    }
  },
};

// 【補足】'@qwen-code/qwen-code/export'（CLI パッケージの公開エクスポート）の import を、
// ビルド済み dist ではなく packages/cli/src/export/index.ts のソースへ直接向けるプラグイン。
// 【推測】CLI 側を先にビルドしなくても拡張機能をバンドルできるようにするため。
const publicCliExportPlugin = {
  name: 'public-cli-export',
  setup(build) {
    build.onResolve({ filter: /^@qwen-code\/qwen-code\/export$/ }, () => ({
      path: resolve(repoRoot, 'packages/cli/src/export/index.ts'),
    }));
  },
};

/**
 * Resolve `*.wasm?binary` imports to embedded Uint8Array content.
 * This keeps the companion bundle compatible with core's inline-WASM loader.
 *
 * 日本語
 * `*.wasm?binary` 形式の import を、バイナリ内容を埋め込んだ Uint8Array に解決する。
 * これにより、core パッケージの「WASM をインラインで読み込む仕組み」と互換性を保つ。
 * 【補足】手順: (1) onResolve で ?binary を外した実ファイルパスを解決し、専用 namespace に入れる。
 * (2) onLoad でそのファイルを読み、loader: 'binary' で Uint8Array としてバンドルに埋め込む。
 * 拡張機能を単一ファイルで配布でき、実行時に .wasm ファイルを探す必要がなくなる。
 * @type {import('esbuild').Plugin}
 */
const wasmBinaryPlugin = {
  name: 'wasm-binary',
  setup(build) {
    build.onResolve({ filter: /\.wasm\?binary$/ }, (args) => {
      const specifier = args.path.replace(/\?binary$/, '');
      const localRequire = createRequire(
        resolve(args.resolveDir || repoRoot, '_dummy_.js'),
      );
      return {
        path: localRequire.resolve(specifier),
        namespace: 'wasm-binary',
      };
    });

    build.onLoad({ filter: /.*/, namespace: 'wasm-binary' }, (args) => ({
      contents: readFileSync(args.path),
      loader: 'binary',
    }));
  },
};

/**
 * @type {import('esbuild').Plugin}
 */
// 【補足】Webview 用: CSS ファイルを PostCSS（Tailwind CSS + Autoprefixer）で処理し、
// 「実行時に <style> 要素を作って document.head に追加する JS」に変換して埋め込むプラグイン。
// これで CSS を別ファイルとして Webview に読み込ませる手間（CSP 設定やパス指定）を省いている。
const cssInjectPlugin = {
  name: 'css-inject',
  setup(build) {
    // Handle CSS files
    // CSS ファイルを処理する
    build.onLoad({ filter: /\.css$/ }, async (args) => {
      const fs = await import('fs');
      const postcss = (await import('postcss')).default;
      const tailwindcss = (await import('tailwindcss')).default;
      const autoprefixer = (await import('autoprefixer')).default;

      let css = await fs.promises.readFile(args.path, 'utf8');

      // For styles.css, we need to resolve @import statements
      // styles.css については @import 文を解決する必要がある
      if (args.path.endsWith('styles.css')) {
        // Read all imported CSS files and inline them
        // import されている CSS ファイルをすべて読み込み、その場に展開（インライン化）する
        const importRegex = /@import\s+'([^']+)';/g;
        let match;
        const basePath = args.path.substring(0, args.path.lastIndexOf('/'));
        while ((match = importRegex.exec(css)) !== null) {
          const importPath = match[1];
          // Resolve relative paths correctly
          // 相対パスを正しく解決する
          let fullPath;
          if (importPath.startsWith('./')) {
            fullPath = basePath + importPath.substring(1);
          } else if (importPath.startsWith('../')) {
            fullPath = basePath + '/' + importPath;
          } else {
            fullPath = basePath + '/' + importPath;
          }

          try {
            const importedCss = await fs.promises.readFile(fullPath, 'utf8');
            css = css.replace(match[0], importedCss);
          } catch (err) {
            console.warn(`Could not import ${fullPath}: ${err.message}`);
          }
        }
      }

      // Process with PostCSS (Tailwind + Autoprefixer)
      // PostCSS（Tailwind + Autoprefixer）で処理する
      const result = await postcss([tailwindcss, autoprefixer]).process(css, {
        from: args.path,
        to: args.path,
      });

      return {
        contents: `
          const style = document.createElement('style');
          style.textContent = ${JSON.stringify(result.css)};
          document.head.appendChild(style);
        `,
        loader: 'js',
      };
    });
  },
};

async function main() {
  // Build extension
  // 拡張機能本体をビルドする
  // 【補足】VS Code の拡張ホストは CommonJS で読み込むため format: 'cjs'。'vscode' モジュールは
  // 実行時に VS Code が提供するので external（バンドルしない）にする。
  // CJS には import.meta が無いため、banner で import_meta オブジェクトを先頭に定義し、
  // define で import.meta.url をそれに置き換えている（core の ESM 前提コードを動かすため）。
  const extensionCtx = await esbuild.context({
    entryPoints: ['src/extension.ts'],
    bundle: true,
    format: 'cjs',
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    platform: 'node',
    outfile: 'dist/extension.cjs',
    external: ['vscode'],
    logLevel: 'silent',
    banner: {
      js: `const import_meta = { url: require('url').pathToFileURL(__filename).href };`,
    },
    define: {
      'import.meta.url': 'import_meta.url',
      // VS Code guards extension-host navigator reads with a throwing getter.
      // VS Code は拡張ホストでの navigator 参照を、例外を投げる getter で防いでいる。
      // 【補足】そのため navigator をビルド時に undefined へ置き換え、依存ライブラリが触っても落ちないようにする。
      navigator: 'undefined',
      'globalThis.navigator': 'undefined',
    },
    plugins: [
      publicCliExportPlugin,
      wasmBinaryPlugin,
      wasmLoader({ mode: 'embedded' }),
      /* add to the end of plugins array */
      // （上のコメント訳）plugins 配列の最後に追加すること
      esbuildProblemMatcherPlugin,
    ],
    loader: { '.node': 'file' },
  });

  // Build webview
  // Webview（ブラウザ側 UI）をビルドする
  const webviewCtx = await esbuild.context({
    entryPoints: ['src/webview/index.tsx'],
    bundle: true,
    // ES modules + splitting so the WebShell transcript renderer (and its
    // heavy transitive deps) is a lazily-loaded chunk instead of inflating the
    // entry bundle for every user. `splitting` requires ESM and an outdir.
    //
    // 日本語
    // ES モジュール + コード分割（splitting）にし、WebShell のトランスクリプト描画部分（と、それが
    // 依存する重いライブラリ群）を遅延読み込みのチャンクにする。こうすれば全ユーザーの初期バンドルが
    // 膨らまない。なお splitting には ESM 形式と outdir の指定が必須。
    format: 'esm',
    splitting: true,
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    platform: 'browser',
    outdir: 'dist',
    entryNames: 'webview',
    chunkNames: 'chunks/[name]-[hash]',
    logLevel: 'silent',
    plugins: [reactDedupPlugin, cssInjectPlugin, esbuildProblemMatcherPlugin],
    jsx: 'automatic', // Use new JSX transform (React 17+) （React 17 以降の新しい JSX 変換を使う）
    loader: {
      '.png': 'dataurl',
    },
    define: {
      'process.env.NODE_ENV': production ? '"production"' : '"development"',
    },
  });

  // 【補足】watch モードでは監視を開始してプロセスを常駐させる。通常は 1 回ビルドして
  // コンテキストを破棄（dispose）し終了する。2 つのビルドは Promise.all で並列に実行する。
  if (watch) {
    await Promise.all([extensionCtx.watch(), webviewCtx.watch()]);
  } else {
    await Promise.all([extensionCtx.rebuild(), webviewCtx.rebuild()]);
    await Promise.all([extensionCtx.dispose(), webviewCtx.dispose()]);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
