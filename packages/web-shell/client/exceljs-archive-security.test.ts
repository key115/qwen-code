// 【補足】このファイルの役割: ExcelJS が内部で依存する ZIP 展開ライブラリ unzipper の安全性と、
// ExcelJS のストリーム読み書き（WorkbookWriter / WorkbookReader）の互換性を検証する回帰テスト。
// .xlsx は実体が ZIP なので、悪意あるエントリ名（"../" を含むパス）で展開先の外へ書き込む
// 「Zip Slip」脆弱性が問題になる。依存バージョンを上げ下げ・パッチした際に、
// 安全性と機能の両方が壊れていないことをここで確認する。
// 関連: packages/web-shell/exceljs-build.ts（ブラウザ向けに ExcelJS をバンドルする Vite プラグイン）
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Readable, type Writable } from 'node:stream';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { afterEach, beforeEach, expect, it } from 'vitest';

// 【補足】ESM では CommonJS の require が使えないため createRequire で作る。
// unzipper は exceljs の依存として入っているので、exceljs の場所を基準に解決する
// （excelRequire）。こうすることで「ExcelJS が実際に使う版の unzipper」をテストできる。
// as {...} は TypeScript の型アサーション（Java のキャストに近いが実行時チェックはない）で、
// unzipper に型定義がないため、このテストで使う API だけを手書きで型付けしている。
const require = createRequire(import.meta.url);
const excelRequire = createRequire(require.resolve('exceljs'));
const unzipper = excelRequire('unzipper') as {
  Extract(options: { path: string }): Writable & { promise(): Promise<void> };
  Open: {
    file(filename: string): Promise<{
      extract(options: { path: string }): Promise<void>;
    }>;
  };
};

// 【補足】各テストごとに作る一時ディレクトリ。beforeEach で作成し afterEach で丸ごと削除する。
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'qwen-excel-archive-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

// 【補足】Zip Slip 対策の検証。unzipper の 2 種類の展開 API（ストリーム版 Extract と
// Open.file(...).extract）それぞれについて、次を確認する:
//   1. 展開先を <tmp>/out とし、ZIP に正常エントリ ok.txt と "../out-evil/marker.txt" を入れる
//   2. 展開後、ok.txt は out/ に正しく書かれている
//   3. 兄弟ディレクトリ <tmp>/out-evil/ には何も書かれていない（ENOENT）
// "out" と "out-evil" は先頭文字列が同じなので、単純な startsWith によるパス検査だと
// 通ってしまう。そのバグ（same-prefix sibling）が無いことを確かめるのが狙い。
// it.each は同じテストをパラメータ違いで繰り返す vitest の機能（JUnit の @ParameterizedTest 相当）。
// as const はリテラル型 'Extract' | 'Open.file.extract' として扱わせるための指定。
it.each(['Extract', 'Open.file.extract'] as const)(
  '%s does not write into a same-prefix sibling directory',
  async (method) => {
    const destination = path.join(directory, 'out');
    const archive = path.join(directory, 'input.zip');
    const zip = new JSZip();
    zip.file('ok.txt', 'normal entry');
    zip.file('../out-evil/marker.txt', 'controlled marker', {
      createFolders: false,
    });
    await writeFile(archive, await zip.generateAsync({ type: 'nodebuffer' }));

    if (method === 'Extract') {
      await createReadStream(archive)
        .pipe(unzipper.Extract({ path: destination }))
        .promise();
    } else {
      await (await unzipper.Open.file(archive)).extract({ path: destination });
    }

    expect(await readFile(path.join(destination, 'ok.txt'), 'utf8')).toBe(
      'normal entry',
    );
    await expect(
      readFile(path.join(directory, 'out-evil', 'marker.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

// 【補足】ExcelJS のストリーミング API が依存更新後も動くことを確認する往復（round-trip）テスト。
// PassThrough ストリームに .xlsx を書き出してバイト列を集め、それを WorkbookReader で読み直し、
// 書いた 2 行がそのまま得られるかを検証する。row.values は 1 始まり（先頭が空要素）なので slice(1) している。
// for await ... of は非同期イテレータを順に消費する構文（ワークシート→行の順に非同期で読み進める）。
it('preserves ExcelJS stream writer and reader compatibility', async () => {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  const writer = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream,
    useSharedStrings: false,
  });
  const sheet = writer.addWorksheet('Data');
  sheet.addRow(['name', 'count']).commit();
  sheet.addRow(['example', 7]).commit();
  await writer.commit();

  const reader = new ExcelJS.stream.xlsx.WorkbookReader(
    Readable.from([Buffer.concat(chunks)]),
    { worksheets: 'emit', sharedStrings: 'cache' },
  );
  const rows: ExcelJS.CellValue[][] = [];
  for await (const worksheet of reader) {
    for await (const row of worksheet) {
      expect(Array.isArray(row.values)).toBe(true);
      rows.push((row.values as ExcelJS.CellValue[]).slice(1));
    }
  }
  expect(rows).toEqual([
    ['name', 'count'],
    ['example', 7],
  ]);
});
