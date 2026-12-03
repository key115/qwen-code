/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: link-click.ts（OpenTUI の描画バッファの 1 行から URL を見つけ、
// クリックされたセル列にある URL を返す処理）の単体テスト。
// OpenTUI の描画バッファは「幅 × 高さ」のセル配列（Uint32Array）で、各セルに文字コードが入る。
// 全角文字（CJK など）は 2 セルを使い、2 セル目は「継続セル（continuation）」になる。
// そのため「テキスト上の位置」と「画面上のセル列」がずれる点が主なテスト対象。
// 検証の観点:
//   1. readBufferRow / decodeRowCells: セルから行テキストと、各文字→セル列の対応表を正しく作れるか
//      （JS 側の簡易バッファと、ネイティブ（zig 実装）バッファのフラグ付き値の両方）
//   2. extractUrlHits: URL の抽出規則（末尾句読点の除去、括弧の扱い、危険なスキームの拒否など）
//   3. findUrlAtRow: クリック位置（セル列）に URL があるかの当たり判定
// 実際の端末やレンダラーは使わず、テスト用のセルグリッドを手作りして渡す。
import { describe, expect, it } from 'vitest';
import {
  decodeRowCells,
  extractUrlHits,
  findUrlAtRow,
  readBufferRow,
  type CellGrid,
} from './link-click.js';

// 【補足】文字列の配列から、1 文字 = 1 セル（コードポイントをそのまま格納）の簡易グリッドを作る。
// ASCII だけのテスト用。y 行 x 列のセルは char[y * width + x] に入る（行優先の 1 次元配列）。
function gridFromRows(rows: string[]): CellGrid {
  const width = Math.max(...rows.map((r) => r.length), 1);
  const char = new Uint32Array(width * rows.length);
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      char[y * width + x] = row.codePointAt(x) ?? 0;
    }
  });
  return { buffers: { char }, width, height: rows.length };
}

/**
 * Minimal east-asian-wide check — enough for the test fixtures ('文' is
 * U+6587: BMP, but two columns wide).
 *
 * 日本語
 * 東アジアの全角文字（east-asian-wide）かどうかの最小限の判定。テストデータにはこれで十分
 * （'文' は U+6587 で BMP 内だが、表示幅は 2 列）。
 * 【補足】cp > 0xffff（絵文字など BMP 外）もここでは一律に全角扱いにしている。
 */
function isWideChar(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    cp > 0xffff
  );
}

/**
 * Native-buffer simulation: `char` holds flag-tagged sentinel values (not
 * code points) and text resolves through `getRealCharBytes`, mirroring the
 * zig-backed OptimizedBuffer encoding.
 *
 * 日本語
 * ネイティブバッファの模擬: `char` にはコードポイントではなくフラグ付きの番兵値（sentinel）が入り、
 * テキストは `getRealCharBytes` 経由で取得する。zig 実装の OptimizedBuffer のエンコードを模している。
 * 【補足】全セルを 0x800100ff（番兵値）で埋め、全角文字の 2 セル目だけ 0xc0000001（継続マーク）にする。
 * 実際の文字は getRealCharBytes() が返す UTF-8 バイト列から復元される。
 */
function nativeGridFromLines(lines: string[]): CellGrid {
  const displayWidth = (line: string) =>
    [...line].reduce(
      (w, ch) => w + (isWideChar(ch.codePointAt(0)!) ? 2 : 1),
      0,
    );
  const width = Math.max(...lines.map(displayWidth), 1);
  const char = new Uint32Array(width * lines.length).fill(0x800100ff);
  lines.forEach((line, y) => {
    let x = 0;
    for (const ch of line) {
      if (isWideChar(ch.codePointAt(0)!)) {
        char[y * width + x + 1] = 0xc0000001; // wide-char continuation （全角文字の継続セル）
      }
      x += isWideChar(ch.codePointAt(0)!) ? 2 : 1;
    }
  });
  return {
    buffers: { char },
    width,
    height: lines.length,
    getRealCharBytes: (addLineBreaks = true) =>
      new TextEncoder().encode(
        addLineBreaks ? lines.join('\n') : lines.join(''),
      ),
  };
}

// 【補足】セルグリッドの 1 行を「テキスト」と「cellColumns（テキストの各位置 → セル列番号）」に変換する処理の検証。
describe('readBufferRow', () => {
  it('reads a plain ASCII row', () => {
    const row = readBufferRow(gridFromRows(['see https://a.dev now']), 0);
    expect(row.text).toBe('see https://a.dev now');
    expect(row.cellColumns.slice(4, 8)).toEqual([4, 5, 6, 7]);
  });

  it('skips zero cells (wide-char continuation / untouched)', () => {
    // '文' occupies cell 0; cell 1 is its zero continuation.
    // '文' はセル 0 を占め、セル 1 は値 0 の継続セル。
    // 【補足】そのため 'h' はテキスト上は 1 文字目だが、セル列は 2 になる（cellColumns = [0, 2, 3]）。
    const grid: CellGrid = {
      buffers: {
        char: Uint32Array.from([0x6587, 0, 0x68, 0x69]), // 文 h i （文・h・i）
      },
      width: 4,
      height: 1,
    };
    const row = readBufferRow(grid, 0);
    expect(row.text).toBe('文hi');
    expect(row.cellColumns).toEqual([0, 2, 3]);
  });

  // 【補足】行末の空白は除去され、範囲外の行番号（負数や高さ超え）では例外ではなく空文字を返す。
  it('trims trailing whitespace and returns empty for out-of-range rows', () => {
    const grid = gridFromRows(['abc   ']);
    expect(readBufferRow(grid, 0).text).toBe('abc');
    expect(readBufferRow(grid, 5).text).toBe('');
    expect(readBufferRow(grid, -1).text).toBe('');
  });

  it('decodes native flag-tagged cells through getRealCharBytes', () => {
    // Regression: native char cells hold flag bits (e.g. 0x800100FF
    // sentinels, 0xC0000000 continuation marks), not code points — decoding
    // them directly crashed with a code-point RangeError.
    // 回帰テスト: ネイティブの char セルにはコードポイントではなくフラグビット
    // （例: 0x800100FF の番兵値、0xC0000000 の継続マーク）が入っている。これを直接デコードすると
    // コードポイントの RangeError でクラッシュしていた。
    const grid = nativeGridFromLines(['hi 文 there']);
    const row = readBufferRow(grid, 0);
    expect(row.text).toBe('hi 文 there');
    // '文' occupies columns 3-4; the continuation cell is skipped.
    // '文' は列 3〜4 を占め、継続セル（列 4）は飛ばされる。
    expect(row.cellColumns).toEqual([0, 1, 2, 3, 5, 6, 7, 8, 9, 10]);
  });

  // 【補足】decodeRowCells はセルごとの文字配列を返し、継続セルは '' で表す。範囲外の行は null。
  it('decodeRowCells marks continuation cells and spaces on native grids', () => {
    const grid = nativeGridFromLines(['a文b']);
    expect(decodeRowCells(grid, 0)).toEqual(['a', '文', '', 'b']);
    expect(decodeRowCells(grid, -1)).toBeNull();
    expect(decodeRowCells(grid, 1)).toBeNull();
  });

  it('pushes one cellColumns entry per UTF-16 unit for non-BMP cells (R1-88)', () => {
    // The emoji is a single cell but occupies two UTF-16 units in `text`;
    // findUrlAtRow indexes cellColumns with UTF-16 offsets, so both units
    // must map back to the emoji's cell column.
    // 絵文字は 1 セルだが `text` 上では UTF-16 の 2 単位（サロゲートペア）を占める。findUrlAtRow は
    // cellColumns を UTF-16 オフセットで引くので、両方の単位が絵文字のセル列に対応付けられていなければならない。
    // 【補足】そうしないと絵文字以降の対応が 1 つずれ、URL の当たり判定が 1 セルずれる（R1-88 は過去の指摘番号）。
    const grid: CellGrid = {
      buffers: {
        char: Uint32Array.from([
          0x1f600,
          0x20,
          ...'https://a.dev'.split('').map((c) => c.codePointAt(0)!),
        ]),
      },
      width: 15,
      height: 1,
    };
    const row = readBufferRow(grid, 0);
    expect(row.text).toBe('😀 https://a.dev');
    expect(row.cellColumns).toEqual([
      0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14,
    ]);
    expect(findUrlAtRow(row, 2)?.url).toBe('https://a.dev');
    expect(findUrlAtRow(row, 14)?.url).toBe('https://a.dev');
    expect(findUrlAtRow(row, 1)).toBeNull(); // on the space cell （空白セル上）
    expect(findUrlAtRow(row, 15)).toBeNull(); // past the row （行の範囲外）
  });
});

// 【補足】行テキストから URL を抽出する規則の検証。クリックで開く URL を決めるので、
// 余計な句読点を含めない・危険なスキームを開かないことが重要。
describe('extractUrlHits', () => {
  // 【補足】https:// 付きの URL に加え、'www.' で始まるものも https:// を補って検出する。
  it('finds scheme URLs and www matches', () => {
    const hits = extractUrlHits('a https://a.dev/path b www.b.io c');
    expect(hits.map((h) => h.url)).toEqual([
      'https://a.dev/path',
      'https://www.b.io',
    ]);
  });

  // 【補足】OpenTUI は Markdown リンクを「ラベル (url)」と表示する。その url 部分だけが当たり判定の対象で、
  // 外側の括弧は URL に含めない。
  it('renders markdown links as "label (url)" — the url half is hit-able', () => {
    const hits = extractUrlHits('Docs (https://docs.example.com/x) end');
    expect(hits).toHaveLength(1);
    expect(hits[0]!.url).toBe('https://docs.example.com/x');
  });

  // 【補足】文末の ',' や '.' は URL の一部ではないとみなして除去する。
  it('trims trailing punctuation', () => {
    const hits = extractUrlHits('see https://a.dev/x, then https://b.dev/y.');
    expect(hits.map((h) => h.url)).toEqual([
      'https://a.dev/x',
      'https://b.dev/y',
    ]);
  });

  // 【補足】Wikipedia のように URL 自体が対応の取れた括弧を含む場合は、末尾の ')' を除去しない。
  it('keeps balanced parentheses inside the URL', () => {
    const hits = extractUrlHits('https://en.wikipedia.org/wiki/Foo_(bar)');
    expect(hits[0]!.url).toBe('https://en.wikipedia.org/wiki/Foo_(bar)');
  });

  // 【補足】セキュリティ上重要: javascript: や file: などのスキームはクリックで開かせない
  // （上流の OpenTUI は許可リストを持たないため、ここが唯一の防御）。
  it('refuses unsafe schemes', () => {
    expect(extractUrlHits('javascript:alert(1)')).toEqual([]);
    expect(extractUrlHits('file:///etc/passwd')).toEqual([]);
  });

  // 【補足】Markdown のインラインコード（`...`）や引用符で囲まれた URL は、囲み文字を含めずに抽出する。
  it('stops at quotes and backticks', () => {
    const hits = extractUrlHits('`https://a.dev/x` "https://b.dev/y"');
    expect(hits.map((h) => h.url)).toEqual([
      'https://a.dev/x',
      'https://b.dev/y',
    ]);
  });

  it('stops the body at CJK/fullwidth punctuation glued to the URL', () => {
    // The shared linkification break set (osc8 BARE_URL_BREAK_CHARACTERS):
    // the ASCII-only trailing trimmer cannot remove fullwidth punctuation,
    // so the grammar itself must stop there.
    // 共通のリンク化区切り文字セット（osc8 の BARE_URL_BREAK_CHARACTERS）を使う。末尾の除去処理は
    // ASCII 専用で全角句読点を取り除けないので、URL の文法（正規表現）自体がそこで止まる必要がある。
    // 【補足】例: '…/docs。其余' で '。' を含めてしまうと、開いた URL が 404 になる。
    expect(extractUrlHits('文档 https://example.com/docs。其余文字')).toEqual([
      expect.objectContaining({ url: 'https://example.com/docs' }),
    ]);
    expect(extractUrlHits('见https://example.com/a，然后')).toEqual([
      expect.objectContaining({ url: 'https://example.com/a' }),
    ]);
    expect(extractUrlHits('（见https://example.com/x）')).toEqual([
      expect.objectContaining({ url: 'https://example.com/x' }),
    ]);
  });
});

// 【補足】クリックされたセル列 x に URL があるかの当たり判定の検証。
describe('findUrlAtRow', () => {
  it('hits inside the URL and misses outside', () => {
    const row = readBufferRow(gridFromRows(['see https://a.dev now']), 0);
    expect(findUrlAtRow(row, 6)?.url).toBe('https://a.dev');
    expect(findUrlAtRow(row, 0)).toBeNull(); // on 's' （'s' の上）
    expect(findUrlAtRow(row, 17)).toBeNull(); // on 'n' of 'now' （'now' の 'n' の上）
  });

  it('hit-tests in cell space when wide characters precede the URL', () => {
    // '文档 ' takes cells 0-3 (文=0,1 档=2,3), space at cell 4, url from 5.
    // '文档' がセル 0〜3（文=0,1、档=2,3）を占め、空白がセル 4、URL はセル 5 から始まる。
    // 【補足】テキスト上の位置（URL は 3 文字目から）ではなくセル列で判定できていることを確認する。
    const grid: CellGrid = {
      buffers: {
        char: Uint32Array.from([
          0x6587,
          0,
          0x6863,
          0,
          0x20,
          ...'https://a.dev'.split('').map((c) => c.codePointAt(0)!),
        ]),
      },
      width: 18,
      height: 1,
    };
    const row = readBufferRow(grid, 0);
    expect(findUrlAtRow(row, 5)?.url).toBe('https://a.dev');
    expect(findUrlAtRow(row, 4)).toBeNull();
  });

  it('returns null on empty rows', () => {
    expect(findUrlAtRow({ text: '', cellColumns: [] }, 3)).toBeNull();
  });
});
