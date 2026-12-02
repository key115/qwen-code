/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * App-level URL detection behind OpenTUI click-to-open (audit gap #54,
 * option 1). Measured through a pty probe rather than read off the JS layer,
 * which does not carry this code: at @opentui 0.5.8 through 0.5.10 a markdown
 * link prints as `label (url)` *and* the `url` cells carry an OSC 8 hyperlink
 * whose target is that same text. The envelope comes from the native library,
 * so its absence from `index.node.js` proves nothing either way.
 *
 * This path stays load-bearing for two reasons. `useMouse: true` makes the
 * terminal hand pointer events to the app, terminal-native cmd+click on those
 * envelopes included, so a click only opens a URL if we open it. And upstream
 * applies no scheme allowlist — it emits a target for `javascript:alert(1)`
 * too — so the `isSafeOscScheme` filter below, reused from ink's OSC 8
 * constraints in `../utils/osc8.js`, is what keeps a click from reaching a
 * non-safe scheme.
 *
 * 0.5.11 stops printing the target text, which leaves nothing here to match;
 * that regression is why `packages/cli` pins 0.5.10.
 *
 * Known boundary: URLs wrapped across buffer rows are not stitched back
 * together — the same class of limitation terminal auto-detection has.
 *
 * 日本語
 * OpenTUI でのクリックによる URL オープン（click-to-open）を支える、アプリ側の
 * URL 検出処理（監査ギャップ #54 の案 1）。JS 層のコードを読んで確認したのではなく、
 * 疑似端末（pty）を使ったプローブで実測した。JS 層にはこの処理が含まれないためである。
 * パッケージ @opentui の 0.5.8〜0.5.10 では、Markdown のリンクは `label (url)` として表示され、
 * *さらに* `url` 部分のセルには、そのテキストと同じ URL を指す OSC 8 ハイパーリンクが付く。
 * このエンベロープ（OSC 8 の囲み）はネイティブライブラリが出力するため、
 * `index.node.js` に見当たらないことは、有無どちらの根拠にもならない。
 *
 * このコードパスが今も不可欠なのには 2 つ理由がある。`useMouse: true` にすると
 * 端末はポインタイベントをアプリへ渡すようになり、上記エンベロープに対する端末ネイティブの
 * cmd+click も例外ではない。そのため、アプリ側で開かない限りクリックしても URL は開かない。
 * また上流（OpenTUI）はスキームの許可リスト（allowlist）を適用しておらず、
 * `javascript:alert(1)` に対してもリンク先を出力してしまう。したがって、ink 側の OSC 8 制約
 * （`../utils/osc8.js`）から再利用している下記の `isSafeOscScheme` フィルタこそが、
 * クリックが安全でないスキームに到達するのを防いでいる。
 *
 * 0.5.11 ではリンク先テキストが表示されなくなり、ここで照合できるものが無くなる。
 * この退行が、`packages/cli` が 0.5.10 に固定（pin）している理由である。
 *
 * 既知の限界: バッファの複数行にまたがって折り返された URL はつなぎ直さない。
 * これは端末自身の URL 自動検出が持つ限界と同種のものである。
 *
 * 【補足】このファイルの役割: OpenTUI の描画バッファ（セルの 2 次元配列）から 1 行分の
 * テキストを復元し、その中の URL を正規表現で抽出して、クリックされた列（セル座標）に
 * 該当する URL を返す純粋関数群。処理の流れは
 *   1. decodeRowCells(): 行の各セルを文字に復号（全角文字の継続セルは空文字）
 *   2. readBufferRow(): セル列を連結して行テキスト + 各文字のセル列番号の対応表を作る
 *   3. extractUrlHits(): 行テキストから安全なスキームの URL 候補を抽出
 *   4. findUrlAtRow(): クリック列 x を覆う URL を返す
 * 【補足】基準コミット時点では、これらの関数を import しているのは
 * link-click.test.ts のみで、本番コードからの呼び出しは grep では見つからない（【推測】
 * OpenTUI アプリのマウスハンドラへ接続予定、または接続が外された状態）。
 */

import stringWidth from 'string-width';
import {
  BARE_URL_BREAK_CHARACTERS,
  isSafeOscScheme,
  trimTrailingUrlPunctuation,
} from '../utils/osc8.js';

// 【補足】UrlHit は 1 件の URL 検出結果。start/end は行テキスト（UTF-16 の文字列）上の
// 位置で、セル列ではない点に注意（セル列への変換は BufferRow.cellColumns で行う）。
export interface UrlHit {
  /** Openable URL; `www.` matches are normalized to `https://`. （開ける形の URL。`www.` で始まる一致は `https://` を前置して正規化する） */
  url: string;
  /** The matched text exactly as rendered. （画面に表示されたとおりの一致テキスト） */
  text: string;
  /** String index range [start, end) of `text` within the row text. （行テキスト内での `text` の文字列インデックス範囲 [start, end)。end は含まない半開区間） */
  start: number;
  end: number;
}

/** Structural slice of OptimizedBuffer so tests don't need the native lib. （OptimizedBuffer の構造的な部分集合。テストでネイティブライブラリを不要にするためのもの） */
// 【補足】TypeScript は構造的型付け（structural typing）なので、OpenTUI の
// OptimizedBuffer を implements 宣言なしでこの CellGrid として渡せる（Java の
// 名前的型付けとの違い）。テストでは単純な Uint32Array を持つスタブで代用できる。
export interface CellGrid {
  buffers: { char: Uint32Array };
  width: number;
  height: number;
  /**
   * Native buffers carry flag bits (not code points) in `char` and resolve
   * cell text through this API; plain-code-point stubs omit it.
   *
   * 日本語
   * ネイティブバッファでは `char` に（コードポイントではなく）フラグビットが入っており、
   * セルの文字はこの API で解決する。単純にコードポイントを入れたスタブでは省略される。
   * 【補足】メソッド名の後ろの `?` はオプショナルメソッドを表す。存在チェック
   * （typeof === 'function'）で分岐するのは decodeRowCells() 側。
   */
  getRealCharBytes?(addLineBreaks?: boolean): Uint8Array;
}

/** A buffer row as text, with the source cell column of each character. （バッファ 1 行分のテキストと、各文字の元のセル列番号） */
export interface BufferRow {
  text: string;
  /** cellColumns[i] is the terminal cell column of text[i]. （cellColumns[i] は text[i] が位置する端末セルの列番号） */
  cellColumns: number[];
}

// `scheme://…` or `www.…`, stopped by whitespace, quotes, backticks, control
// bytes, and the shared linkification break set (CJK/fullwidth punctuation
// glued to the URL — the same body grammar as osc8's BARE_URL_PATTERN, whose
// ASCII-only trailing trimmer cannot remove fullwidth punctuation). Trailing
// ASCII punctuation (and unsafe schemes) are filtered by the osc8 helpers
// afterwards, mirroring the ink renderer.
//
// 日本語
// `scheme://…` または `www.…` に一致し、空白・引用符・バッククォート・制御バイト、
// および共有のリンク化区切り文字集合（URL に密着した CJK/全角の句読点。osc8 の
// BARE_URL_PATTERN と同じ本体の文法で、あちらの ASCII 専用の末尾トリマーでは全角句読点を
// 除去できないため）で止まる。末尾の ASCII 句読点（と安全でないスキーム）は、ink の
// レンダラーと同様に、後から osc8 のヘルパーで除外する。
// 【補足】'g'（global）フラグ付きの RegExp は lastIndex という内部状態を持つため、
// extractUrlHits() では使用前に lastIndex を 0 に戻している。
const URL_PATTERN = new RegExp(
  `(?:[a-zA-Z][a-zA-Z0-9+.-]*://|www\\.)[^\\s<>"'\`\\u0000-\\u001f\\u007f${BARE_URL_BREAK_CHARACTERS}]+`,
  'g',
);

/**
 * High bits of native cell values are flags, not code points: 0xC0000000
 * marks a wide-character continuation (spacer) cell. Mirrors the flag
 * handling in @opentui/core's `OptimizedBuffer.getSpanLines`.
 *
 * 日本語
 * ネイティブのセル値の上位ビットはコードポイントではなくフラグである。0xC0000000 は
 * 全角文字の継続（スペーサー）セルを示す。@opentui/core の
 * `OptimizedBuffer.getSpanLines` におけるフラグ処理と同じ扱いをしている。
 * 【補足】全角文字（CJK 等）は端末で 2 セルを占め、2 セル目が「継続セル」になる。
 */
const CHAR_FLAG_CONTINUATION = 0xc0000000;

function isContinuationCell(codePoint: number): boolean {
  // `&` yields a signed int32 (0xC0000000 reads as negative there), so
  // coerce back to unsigned before comparing with the hex literal —
  // the signed comparison is always false and lets continuation cells
  // leak through as real characters.
  //
  // `&` の結果は符号付き 32 ビット整数になる（0xC0000000 はそこでは負数として読まれる）ため、
  // 16 進リテラルと比較する前に `>>> 0` で符号なしに戻す。符号付きのまま比較すると常に false
  // となり、継続セルが実在の文字として漏れ出してしまう。
  // 【補足】JavaScript のビット演算は Java の int と同様 32 ビット符号付きで行われるが、
  // 数値リテラル 0xc0000000 は number（倍精度浮動小数点）の正の値（3221225472）なので、
  // 符号付きの演算結果（負数）とは値が一致しない。
  return (codePoint & CHAR_FLAG_CONTINUATION) >>> 0 === CHAR_FLAG_CONTINUATION;
}

/**
 * Decoded character of every cell on a row, left to right; spacer and
 * untouched cells read as `''` on stub grids, `' '` on native grids (the
 * resolved text has no holes, so untouched cells fall back to a space).
 *
 * 日本語
 * 行の全セルを左から右へ復号した文字の配列。スペーサーセルと未書き込みセルは、スタブの
 * グリッドでは `''`、ネイティブのグリッドでは `' '` になる（解決済みテキストには欠けが
 * 無いため、未書き込みセルはスペースにフォールバックする）。
 * 【補足】y が範囲外なら null を返す。readBufferRow() から呼ばれる。
 */
export function decodeRowCells(grid: CellGrid, y: number): string[] | null {
  if (y < 0 || y >= grid.height) return null;
  const chars = grid.buffers.char;
  const base = y * grid.width;
  const cells: string[] = new Array(grid.width).fill('');
  // 【補足】ネイティブバッファの場合: getRealCharBytes(true) でバッファ全体の文字を
  // 改行区切りの UTF-8 バイト列として取得し、y 行目を取り出す。char 配列はフラグ判定
  // （継続セルかどうか）にのみ使い、継続セル以外の各セルへ行テキストの文字を順に割り当てる。
  // Array.from() は文字列をコードポイント単位で分割する（サロゲートペアを壊さない）。
  if (typeof grid.getRealCharBytes === 'function') {
    const realLines = new TextDecoder()
      .decode(grid.getRealCharBytes(true))
      .split('\n');
    const lineChars = Array.from(realLines[y] ?? '');
    let ci = 0;
    for (let x = 0; x < grid.width; x++) {
      const codePoint = chars[base + x];
      cells[x] = isContinuationCell(codePoint) ? '' : (lineChars[ci++] ?? ' ');
    }
    return cells;
  }
  // 【補足】スタブの場合: char 配列の値をそのままコードポイントとして解釈する。
  // 0（未書き込み）、Unicode 範囲外、継続セルは空文字にする。
  for (let x = 0; x < grid.width; x++) {
    const codePoint = chars[base + x];
    cells[x] =
      codePoint > 0 && codePoint <= 0x10ffff && !isContinuationCell(codePoint)
        ? String.fromCodePoint(codePoint)
        : '';
  }
  return cells;
}

/**
 * Extract a buffer row into text. Spacer cells (wide-character
 * continuation and untouched cells) are skipped; the mapping back to
 * cell columns is preserved so a click column can be matched exactly even
 * when CJK characters precede the URL. One entry is pushed per UTF-16
 * unit: a non-BMP character (emoji) from a single cell occupies two units
 * in `text`, and the hit-test indexes `cellColumns` with UTF-16 offsets.
 *
 * 日本語
 * バッファの 1 行をテキストとして取り出す。スペーサーセル（全角文字の継続セルと
 * 未書き込みセル）は読み飛ばすが、セル列への対応関係は保持するため、URL の前に CJK 文字が
 * あってもクリック列を正確に照合できる。UTF-16 の 1 単位ごとに 1 エントリを追加する。
 * 1 セルに入る非 BMP 文字（絵文字）は `text` 上で 2 単位を占め、ヒットテストは
 * UTF-16 のオフセットで `cellColumns` を参照するためである。
 * 【補足】JavaScript の文字列は（Java と同じく）UTF-16 なので、絵文字の length は 2 になる。
 */
export function readBufferRow(grid: CellGrid, y: number): BufferRow {
  const cells = decodeRowCells(grid, y);
  if (!cells) return { text: '', cellColumns: [] };
  let text = '';
  const cellColumns: number[] = [];
  for (let x = 0; x < cells.length; x++) {
    if (cells[x] === '') continue;
    text += cells[x];
    for (let i = 0; i < cells[x].length; i++) cellColumns.push(x);
  }
  // Trim trailing whitespace from the TEXT only. cellColumns must keep the
  // mapping for every character of the untrimmed text: truncating it to the
  // trimmed length degrades the hit-test end boundary to the last+1
  // fallback, which misses the right-half cell of a wide final glyph.
  //
  // 末尾の空白は TEXT からのみ取り除く。cellColumns は未トリムのテキストの全文字について
  // 対応を保持しなければならない。トリム後の長さに切り詰めると、ヒットテストの終端境界が
  // 「最後の列 + 1」のフォールバックに劣化し、行末の全角グリフの右半分のセルを取りこぼす。
  return { text: text.replace(/\s+$/, ''), cellColumns };
}

/** All safe URL candidates in a rendered row, left to right. （描画済みの行に含まれる安全な URL 候補をすべて、左から右の順で返す） */
// 【補足】手順: 1) 正規表現で候補を列挙 2) 直後の文字を考慮して末尾の句読点を除去
// 3) `www.` は https:// を補い、それ以外は isSafeOscScheme() で許可されたスキームのみ採用。
// matchAll() は全一致をイテレータで返す（Java の Matcher.find() ループ相当）。
export function extractUrlHits(rowText: string): UrlHit[] {
  const hits: UrlHit[] = [];
  URL_PATTERN.lastIndex = 0;
  for (const match of rowText.matchAll(URL_PATTERN)) {
    const raw = match[0];
    const start = match.index ?? 0;
    const nextCharacter = rowText[start + raw.length] ?? '';
    const trimmed = trimTrailingUrlPunctuation(raw, nextCharacter);
    if (!trimmed) continue;

    let url: string;
    if (/^www\./i.test(trimmed)) {
      url = `https://${trimmed}`;
    } else if (isSafeOscScheme(trimmed)) {
      url = trimmed;
    } else {
      // `javascript:`, `file:`, unknown schemes… never open those.
      //
      // `javascript:`、`file:`、未知のスキームなど……これらは決して開かない。
      continue;
    }
    hits.push({ url, text: trimmed, start, end: start + trimmed.length });
  }
  return hits;
}

/**
 * The URL covering click column `x` (terminal cells), or null. Comparison
 * runs in cell space via `row.cellColumns`, so wide characters earlier in
 * the row do not shift the hit test.
 *
 * 日本語
 * クリック列 `x`（端末セル単位）を覆う URL を返す。無ければ null。比較は
 * `row.cellColumns` を介してセル座標系で行うため、行の前方にある全角文字によって
 * ヒットテストがずれることはない。
 * 【補足】URL の開始セル = cellColumns[start]、終了セル（排他）= cellColumns[end]。
 * URL が行末まで続く場合は cellColumns[end] が存在しないため、最後の文字の表示幅
 * （stringWidth）から終了セルを計算する。
 */
export function findUrlAtRow(row: BufferRow, x: number): UrlHit | null {
  for (const hit of extractUrlHits(row.text)) {
    const startCell = row.cellColumns[hit.start];
    let endCellExclusive: number | undefined;
    if (hit.end < row.cellColumns.length) {
      endCellExclusive = row.cellColumns[hit.end];
    } else {
      // The URL run reaches the end of the row text. The last character
      // may occupy TWO columns (CJK/emoji): a wide final glyph owns both
      // its cells, so the boundary is its start column plus its width.
      // Use the last code POINT (not UTF-16 unit) so non-BMP emoji
      // (surrogate pairs) are measured correctly.
      //
      // URL の並びが行テキストの末尾まで達している場合。最後の文字は 2 列を占めることがある
      // （CJK/絵文字）。全角の最終グリフは両方のセルを持つので、境界は開始列 + 表示幅となる。
      // 絵文字などの非 BMP 文字（サロゲートペア）を正しく測るため、UTF-16 単位ではなく
      // 最後のコードポイントを使う。
      // 【補足】[...str] のスプレッド構文はコードポイント単位で分割する。`|| 1` は
      // 表示幅 0（結合文字など）のとき最低 1 セルとして扱うため。
      const lastChar = [...row.text.slice(0, hit.end)].at(-1) ?? '';
      const lastColumn = row.cellColumns[row.cellColumns.length - 1] ?? 0;
      endCellExclusive = lastColumn + (stringWidth(lastChar) || 1);
    }
    if (startCell === undefined || endCellExclusive === undefined) continue;
    if (x >= startCell && x < endCellExclusive) return hit;
  }
  return null;
}
