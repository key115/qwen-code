// 【補足】このファイルの役割: Web Shell のビルド（Vite）で `import 'exceljs'` を
// ブラウザ向けに自前バンドルしたものへ差し替える Vite プラグイン exceljsBrowser() を定義する。
// - 呼び出し元: packages/web-shell/vite.config.ts と vite.lib.config.ts（plugins と worker.plugins の両方）。
// - 背景: exceljs が配布する dist バンドルには古い依存が埋め込まれており、package.json の
//   overrides で依存バージョンを差し替えても直せない。そこで Browserify でソース（exceljs.bare.js）から
//   バンドルし直し、ESM の default export として Vite に渡している。
import { createRequire } from 'node:module';
import { PassThrough, Transform } from 'node:stream';
import browserify from 'browserify';
import { normalizePath, transformWithEsbuild, type Plugin } from 'vite';

// 【補足】ESM には CommonJS の require が無いため、createRequire で require.resolve を使えるようにする。
const require = createRequire(import.meta.url);
// 【補足】先頭の '\0' は Rollup/Vite の「仮想モジュール」慣習。実ファイルではないことを示し、
// 他のプラグインがこの ID をファイルとして処理しないようにする。
const EXCELJS_BROWSER_ID = '\0web-shell-exceljs-browser';

// 【補足】Browserify の transform（ファイルごとのストリーム変換）。uuid パッケージの .js だけを
// esbuild で ES2019 に下げ、それ以外は PassThrough（素通し）にする。
function transformUuid(file: string) {
  if (!normalizePath(file).includes('/uuid/') || !file.endsWith('.js'))
    return new PassThrough();
  let source = '';
  // Browserify's parser predates the logical assignments used by UUID 11.
  // Browserify のパーサーは UUID 11 が使う論理代入演算子（`||=` など）より古く、解析できない。
  // 【補足】そのためストリームを全部ため込み（transform）、終端（flush）で esbuild により変換して出力する。
  return new Transform({
    transform(chunk, _encoding, callback) {
      source += chunk.toString();
      callback();
    },
    flush(callback) {
      void transformWithEsbuild(source, file, { target: 'es2019' }).then(
        ({ code }) => callback(null, code),
        callback,
      );
    },
  });
}

// 【補足】Vite プラグイン本体。
// 1. resolveId: 'exceljs' の import を仮想モジュール ID に置き換える。
// 2. load: その ID が要求されたら Browserify でバンドルし、CommonJS の module.exports を
//    ESM の `export default` で包んだ文字列を返す。
// 3. 'file' イベントで読み込んだファイルを addWatchFile し、開発時に変更を検知できるようにする。
export function exceljsBrowser(): Plugin {
  return {
    name: 'web-shell-exceljs-browser',
    enforce: 'pre',
    resolveId(source) {
      if (source === 'exceljs') return EXCELJS_BROWSER_ID;
      return undefined;
    },
    load(id) {
      if (id !== EXCELJS_BROWSER_ID) return undefined;
      return new Promise<string>((resolve, reject) => {
        // The upstream dist bundle embeds dependencies that overrides cannot fix.
        // 上流（exceljs）の dist バンドルは依存を埋め込み済みで、overrides では直せない。
        // 【補足】だから bare エントリからバンドルし直す。standalone: 'ExcelJS' は UMD 形式で出力する指定。
        browserify({
          entries: [require.resolve('exceljs/lib/exceljs.bare.js')],
          standalone: 'ExcelJS',
        })
          .transform(transformUuid, { global: true })
          .on('file', (file: string) => this.addWatchFile(file))
          .bundle((error, buffer) => {
            if (error) return reject(error);
            resolve(
              `const module = { exports: {} };\nconst exports = module.exports;\n${buffer.toString()}\nexport default module.exports;`,
            );
          });
      });
    },
  };
}
