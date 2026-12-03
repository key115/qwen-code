// 【補足】このファイルの役割: packages/web-shell/exceljs-build.ts の Vite プラグイン exceljsBrowser() が、
// Excel プレビュー用パーサー（client/components/artifacts/excel-preview-parser.ts）を
// 意図どおりバンドルできるかを、実際に Vite の build() を（ファイル出力なしで）実行して確認する。
// ExcelJS の配布済み dist バンドルには古い依存が埋め込まれていて差し替えられないため、
// プラグインは lib/exceljs.bare.js（ソース）から browserify で組み直している。その前提が守られているかを検証する。
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { build, normalizePath } from 'vite';
import { expect, it } from 'vitest';
import { exceljsBrowser } from '../exceljs-build';

const require = createRequire(import.meta.url);

// 【補足】検証内容:
//   1. 追加したインスペクト用プラグインの generateBundle() で、ビルドが読み込んだ全ファイル
//      （getWatchFiles）を収集する
//   2. exceljs.bare.js（ソース版エントリ）が含まれていること
//   3. ブラウザでは不要な Node 向け依存（archiver / glob / minimatch / unzipper 等）が混入していないこと
//   4. exceljs/dist/（埋め込み依存入りの配布バンドル）を使っていないこと
//   5. uuid はブラウザ向け CJS ビルドが使われ、そのバージョンが 11.1.1 に固定されていること
// 第 3 引数 30_000 はタイムアウト（ミリ秒）。実ビルドを行うため既定より長くしている。
it('builds the spreadsheet parser from ExcelJS sources with patched browser dependencies', async () => {
  let files: string[] = [];
  await build({
    configFile: false,
    root: resolve(__dirname, '..'),
    logLevel: 'silent',
    plugins: [
      exceljsBrowser(),
      {
        name: 'inspect-spreadsheet-dependencies',
        generateBundle() {
          files = this.getWatchFiles().map(normalizePath);
        },
      },
    ],
    build: {
      write: false,
      minify: false,
      lib: {
        entry: 'client/components/artifacts/excel-preview-parser.ts',
        formats: ['es'],
      },
    },
  });
  expect(files).toContain(
    normalizePath(require.resolve('exceljs/lib/exceljs.bare.js')),
  );
  expect(
    files.filter((file) =>
      /\/(?:archiver|archiver-utils|glob|inflight|minimatch|unzipper)\//.test(
        file,
      ),
    ),
  ).toEqual([]);
  expect(files.some((file) => /\/exceljs\/dist\//.test(file))).toBe(false);
  const uuidEntry = files.find((file) =>
    file.endsWith('/uuid/dist/cjs-browser/index.js'),
  );
  expect(uuidEntry).toBeDefined();
  const uuid = JSON.parse(
    readFileSync(resolve(dirname(uuidEntry!), '../../package.json'), 'utf8'),
  ) as { version: string };
  expect(uuid.version).toBe('11.1.1');
}, 30_000);
