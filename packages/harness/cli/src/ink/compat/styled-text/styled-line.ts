/**
 * StyledLine — span-based representation of a single line of styled terminal text.
 *
 * Ported from @jrichman/ink@6.6.7 build/styled-line.js to standalone TypeScript.
 * Origin licence: MIT (Copyright (c) Vadym Demedes <vadimdemedes@hey.com>)
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 *
 * Internal representation
 * ───────────────────────
 * • `text`     – concatenated UTF-16 chars for all visible graphemes
 * • `charData` – Uint16Array; each entry encodes the byte-offset of the
 *                corresponding grapheme cluster inside `text` in the low 15
 *                bits (MAX_SAFE_OFFSET = 0x7FFF) and a full-width flag in
 *                bit 15 (0x8000).
 * • `spans`    – run-length encoded style metadata (formatFlags, fgColor,
 *                bgColor, link) shared across consecutive equal-styled chars.
 */

// 日本語（上のヘッダーコメントの訳）
// StyledLine — 書式付き端末テキスト 1 行分を「書式区間（span）」単位で表現するクラス。
// @jrichman/ink@6.6.7 の build/styled-line.js を単独の TypeScript に移植したもの
// （元のライセンスは MIT。全文は packages/cli/src/ink/LICENSE を参照）。
//
// 内部表現:
// - `text`     … 表示される全書記素（grapheme）の UTF-16 文字を連結した文字列
// - `charData` … Uint16Array。各要素は、対応する書記素クラスタが `text` 内で始まる
//                オフセットを下位 15 ビット（MAX_SAFE_OFFSET = 0x7FFF）に、
//                全角フラグをビット 15（0x8000）に詰めて保持する。
// - `spans`    … 書式メタデータ（formatFlags, fgColor, bgColor, link）をランレングス
//                符号化したもの。同じ書式が連続する文字で 1 つの span を共有する。
//
// 【注意: 実装との差異】英語コメントは "byte-offset" と書いているが、実際に格納されるのは
// `text`（JavaScript の UTF-16 文字列）内のインデックス、つまり UTF-16 コード単位の位置である。
//
// 【補足】このファイルの役割:
// 1 行を「1 文字 1 オブジェクト」で持つとメモリと GC 負荷が大きいため、文字列 + 型付き配列 +
// ランレングスの書式配列という省メモリな構造にしている。インデックス i は「表示上の i 番目の
// 書記素（列ではない。全角 1 文字は 1 インデックスで 2 列）」を指す。
// 生成元: sgr-tokenize.ts の styledLineFromTokens()（pushChar で 1 文字ずつ追加）。
// 利用先: wrap.ts の wrapStyledChars()、measure.ts、compat/styled-text.ts 経由で
// src/ui/utils/TableRenderer.tsx など。
// 例: "a" + 赤字の "漢字" → text="a漢字", charData=[0, 1|0x8000, 2|0x8000],
//     spans=[{length:1, formatFlags:0}, {length:2, formatFlags:0, fgColor:赤}]

import { FULL_WIDTH_MASK, INVERSE_MASK } from './ansi-constants.js';

// 【補足】charData の下位 15 ビットで表せる最大オフセット（32767）。1 行の `text` がこれを
// 超えないよう、pushChar() などは超過分を切り捨てて末尾に '…' を付ける。
const MAX_SAFE_OFFSET = 0x7f_ff;

// ── Public types ─────────────────────────────────────────────────────────────
// ── 公開する型 ─────────────────────────────────────────────────────────────

// 【補足】Span は「length 文字ぶん同じ書式が続く」ことを表す。`?:` はオプショナル
// プロパティで、値が無ければ undefined（＝色やリンクなし）。
// StyledChar はイテレーター（下の [Symbol.iterator]）が 1 文字ずつ返す展開済みの形。
export interface Span {
  length: number;
  formatFlags: number;
  fgColor?: string;
  bgColor?: string;
  link?: string;
}

export interface StyledChar {
  value: string;
  formatFlags: number;
  fgColor?: string;
  bgColor?: string;
  link?: string;
  fullWidth: boolean;
  hasStyles: boolean;
}

// ── StyledLine class ─────────────────────────────────────────────────────────
// ── StyledLine クラス ─────────────────────────────────────────────────────────

export class StyledLine {
  // ── Static cache for empty lines ──────────────────────────────────────────
  // 空行用の静的キャッシュ。
  // 【補足】同じ長さの空行は何度も作られるため、凍結（Object.freeze）した原本を長さごとに
  // キャッシュし、呼び出し側には clone() を返す。原本を凍結するのは、誤って共有インスタンスが
  // 書き換えられるのを防ぐため。キャッシュが 100 件を超えたら全消去して肥大化を防ぐ。
  private static readonly emptyCache = new Map<number, StyledLine>();

  /** Return a mutable clone of an empty line padded to `length` spaces. */
  // length 個の空白で埋めた空行の、変更可能な複製を返す。
  static empty(length: number): StyledLine {
    const safeLength = Math.min(length, MAX_SAFE_OFFSET);
    if (safeLength <= 0) return new StyledLine();

    const cached = StyledLine.emptyCache.get(safeLength);
    if (cached) return cached.clone();

    const line = new StyledLine();
    line.length = safeLength;
    line.text = ' '.repeat(safeLength);
    line.charData = new Uint16Array(Math.max(safeLength, 16));
    for (let i = 0; i < safeLength; i++) line.charData[i] = i;
    line.spans = [{ length: safeLength, formatFlags: 0 }];

    if (StyledLine.emptyCache.size > 100) StyledLine.emptyCache.clear();
    Object.freeze(line.spans[0]);
    Object.freeze(line.spans);
    Object.freeze(line);
    StyledLine.emptyCache.set(safeLength, line);
    return line.clone();
  }

  /**
   * Legacy factory used by the old ink API — accepts parallel arrays of
   * grapheme strings and span descriptors.
   */
  // 旧 Ink API 用の生成関数。
  // 書記素の文字列と書式区間の記述を対応する二つの配列で受け取る。
  static legacyCreateStyledLine(
    values: string[] = [],
    spans: Span[] = [],
  ): StyledLine {
    const line = new StyledLine();
    line.applyValuesAndSpans(values, spans);
    return line;
  }

  // ── Instance fields ────────────────────────────────────────────────────────
  // ── インスタンスフィールド ────────────────────────────────────────────────────────
  // 【補足】`!:`（definite assignment assertion）は「コンストラクターで初期化していないが
  // 使う前に必ず代入される」とコンパイラーに伝える記法。実際には ensureInitialized() などで
  // 遅延初期化されるので、各メソッドは `=== undefined` を確認してから使っている。
  // length は書記素の数（表示列数ではない）。
  length: number;
  text!: string;
  charData!: Uint16Array;
  spans!: Span[];

  constructor() {
    this.length = 0;
  }

  // ── Per-index accessors ────────────────────────────────────────────────────
  // インデックスを指定して読み取るメソッド。

  // 【補足】index 番目の書記素の文字列を返す。charData[index] と charData[index+1] の
  // オフセット差で切り出すので、サロゲートペアや結合文字でも 1 書記素として取り出せる。
  getValue(index: number): string {
    if (this.text === undefined || index < 0 || index >= this.length) return '';
    const start = this.charData[index]! & 0x7f_ff;
    const end =
      index + 1 < this.length
        ? this.charData[index + 1]! & 0x7f_ff
        : this.text.length;
    return this.text.slice(start, end);
  }

  // 【補足】index を含む span を先頭から線形探索で探す（span 数は通常少ないため）。
  getSpan(index: number): Span | undefined {
    if (this.spans === undefined || index < 0 || index >= this.length)
      return undefined;
    let current = 0;
    for (const span of this.spans) {
      if (index < current + span.length) return span;
      current += span.length;
    }
    return undefined;
  }

  getFullWidth(index: number): boolean {
    if (this.charData === undefined || index < 0 || index >= this.length)
      return false;
    return (this.charData[index]! & 0x80_00) !== 0;
  }

  // 【補足】全角フラグ以外の書式・色・リンクのどれかがあれば「書式あり」とみなす。
  hasStyles(index: number): boolean {
    const span = this.getSpan(index);
    if (!span) return false;
    return (
      (span.formatFlags & ~FULL_WIDTH_MASK) !== 0 ||
      span.fgColor !== undefined ||
      span.bgColor !== undefined ||
      span.link !== undefined
    );
  }

  getFormatFlags(index: number): number {
    let flags = this.getSpan(index)?.formatFlags ?? 0;
    if (this.getFullWidth(index)) flags |= FULL_WIDTH_MASK;
    return flags;
  }

  getFgColor(index: number): string | undefined {
    return this.getSpan(index)?.fgColor;
  }

  getBgColor(index: number): string | undefined {
    return this.getSpan(index)?.bgColor;
  }

  getLink(index: number): string | undefined {
    return this.getSpan(index)?.link;
  }

  // ── Mutation helpers ───────────────────────────────────────────────────────
  // 内容を変更する補助処理。

  // 【補足】1 文字だけ書式を変える set* 系メソッドの共通手順:
  // 1. index の前後で span を分割し、対象文字だけの長さ 1 の span を作る。
  // 2. その span の属性を書き換える。
  // 3. mergeSpans() で隣と同じ書式になった span を再結合する。
  // 【推測】反転表示（INVERSE）はカーソル位置や選択範囲の表示に使われる。
  setInverted(index: number, inverted: boolean): void {
    if (index < 0 || index >= this.length) return;
    this.ensureInitialized();
    this.splitSpansAt(index);
    this.splitSpansAt(index + 1);
    let current = 0;
    for (const span of this.spans) {
      if (current === index && span.length === 1) {
        if (inverted) span.formatFlags |= INVERSE_MASK;
        else span.formatFlags &= ~INVERSE_MASK;
        break;
      }
      current += span.length;
    }
    this.mergeSpans();
  }

  setBackgroundColor(index: number, color: string | undefined): void {
    if (index < 0 || index >= this.length) return;
    this.ensureInitialized();
    this.splitSpansAt(index);
    this.splitSpansAt(index + 1);
    let current = 0;
    for (const span of this.spans) {
      if (current === index && span.length === 1) {
        span.bgColor = color;
        break;
      }
      current += span.length;
    }
    this.mergeSpans();
  }

  setForegroundColor(index: number, color: string | undefined): void {
    if (index < 0 || index >= this.length) return;
    this.ensureInitialized();
    this.splitSpansAt(index);
    this.splitSpansAt(index + 1);
    let current = 0;
    for (const span of this.spans) {
      if (current === index && span.length === 1) {
        span.fgColor = color;
        break;
      }
      current += span.length;
    }
    this.mergeSpans();
  }

  // 【補足】index 番目の文字を別の文字・書式に置き換える。新旧の文字列長が違う場合は、
  // それ以降の charData のオフセットを差分だけずらす（全角ビットは保持）。
  // eslint-disable-next-line max-params
  setChar(
    index: number,
    value: string,
    formatFlags: number,
    fgColor: string | undefined,
    bgColor: string | undefined,
    link: string | undefined,
  ): void {
    if (index < 0 || index >= this.length) return;
    this.ensureInitialized();
    const isFullWidth = (formatFlags & FULL_WIDTH_MASK) !== 0;
    const cleanFormatFlags = formatFlags & ~FULL_WIDTH_MASK;
    const start = this.charData[index]! & 0x7f_ff;
    const end =
      index + 1 < this.length
        ? this.charData[index + 1]! & 0x7f_ff
        : this.text.length;
    const oldLen = end - start;
    let newValue = value;
    if (this.text.length - oldLen + value.length > MAX_SAFE_OFFSET) {
      newValue = value.slice(
        0,
        Math.max(0, MAX_SAFE_OFFSET - (this.text.length - oldLen)),
      );
    }
    const newLen = newValue.length;
    this.text = this.text.slice(0, start) + newValue + this.text.slice(end);
    if (oldLen !== newLen) {
      const diff = newLen - oldLen;
      for (let i = index + 1; i < this.length; i++) {
        const data = this.charData[i]!;
        const oldOffset = data & 0x7f_ff;
        const fw = data & 0x80_00;
        this.charData[i] = (oldOffset + diff) | fw;
      }
    }
    this.charData[index] = start | (isFullWidth ? 0x80_00 : 0);
    this.splitSpansAt(index);
    this.splitSpansAt(index + 1);
    let current = 0;
    for (let i = 0; i < this.spans.length; i++) {
      const span = this.spans[i]!;
      if (current === index && span.length === 1) {
        this.spans[i] = {
          length: 1,
          formatFlags: cleanFormatFlags,
          fgColor,
          bgColor,
          link,
        };
        break;
      }
      current += span.length;
    }
    this.mergeSpans();
  }

  // 【補足】行末に 1 文字追加する。直前の span と書式が同じならその length を増やすだけで、
  // 違えば新しい span を積む。容量上限（MAX_SAFE_OFFSET）に近づいたら '…' を 1 つだけ付けて
  // 以降は無視する。charData は容量不足になると 2 倍に拡張する（Java の ArrayList と同じ発想）。
  // eslint-disable-next-line max-params
  pushChar(
    value: string,
    formatFlags: number,
    fgColor?: string,
    bgColor?: string,
    link?: string,
  ): void {
    this.ensureInitialized();
    const isFullWidth = (formatFlags & FULL_WIDTH_MASK) !== 0;
    const cleanFormatFlags = formatFlags & ~FULL_WIDTH_MASK;
    const offset = this.text.length;
    if (value !== '…' && offset + value.length > MAX_SAFE_OFFSET - 1) {
      if (offset < MAX_SAFE_OFFSET && !this.text.endsWith('…')) {
        this.pushChar('…', formatFlags, fgColor, bgColor, link);
      }
      return;
    }
    if (offset + value.length > MAX_SAFE_OFFSET) return;
    this.text += value;
    if (this.length >= this.charData.length) {
      const newData = new Uint16Array(this.charData.length * 2 || 16);
      newData.set(this.charData);
      this.charData = newData;
    }
    this.charData[this.length] = offset | (isFullWidth ? 0x80_00 : 0);
    const lastSpan = this.spans.at(-1);
    if (
      lastSpan &&
      lastSpan.formatFlags === cleanFormatFlags &&
      lastSpan.fgColor === fgColor &&
      lastSpan.bgColor === bgColor &&
      lastSpan.link === link
    ) {
      lastSpan.length++;
    } else {
      this.spans.push({
        length: 1,
        formatFlags: cleanFormatFlags,
        fgColor,
        bgColor,
        link,
      });
    }
    this.length++;
  }

  // ── Structural operations ──────────────────────────────────────────────────
  // 行構造に対する操作。

  clone(): StyledLine {
    if (this.charData === undefined) return new StyledLine();
    const result = new StyledLine();
    result.length = this.length;
    result.text = this.text;
    result.charData = this.charData.slice(0, Math.max(this.length, 16));
    result.spans = this.spans.map((s) => ({ ...s }));
    return result;
  }

  // 【補足】[start, end) の書記素範囲を切り出した新しい行を返す（Array.prototype.slice と同様に
  // end は含まない）。text・charData のオフセットを切り出し位置基準に付け替え、
  // 範囲に重なる span だけを長さを詰めて残す。
  slice(start: number, end?: number): StyledLine {
    if (this.charData === undefined) return new StyledLine();
    const actualStart = Math.max(0, start);
    const actualEnd =
      end === undefined ? this.length : Math.min(this.length, end);
    if (actualStart >= actualEnd) return new StyledLine();
    if (actualStart === 0 && actualEnd === this.length) return this.clone();

    const result = new StyledLine();
    result.length = actualEnd - actualStart;
    result.charData = new Uint16Array(Math.max(result.length, 16));

    const textStart = this.charData[actualStart]! & 0x7f_ff;
    const textEnd =
      actualEnd < this.length
        ? this.charData[actualEnd]! & 0x7f_ff
        : this.text.length;
    result.text = this.text.slice(textStart, textEnd);

    for (let i = 0; i < result.length; i++) {
      const oldData = this.charData[actualStart + i]!;
      const oldOffset = oldData & 0x7f_ff;
      const fw = oldData & 0x80_00;
      result.charData[i] = (oldOffset - textStart) | fw;
    }

    const newSpans: Span[] = [];
    let current = 0;
    for (const span of this.spans) {
      const spanStart = current;
      const spanEnd = current + span.length;
      const intersectStart = Math.max(actualStart, spanStart);
      const intersectEnd = Math.min(actualEnd, spanEnd);
      if (intersectStart < intersectEnd) {
        newSpans.push({ ...span, length: intersectEnd - intersectStart });
      }
      current += span.length;
      if (current >= actualEnd) break;
    }
    result.spans = newSpans;
    result.mergeSpans();
    return result;
  }

  // 【補足】this と others を連結した新しい行を返す（`...others` は可変長引数で、Java の
  // `StyledLine... others` に相当）。合計長が上限を超える場合は instanceConcat() で 1 行ずつ
  // 連結し、溢れた分を '…' で切り詰める。
  combine(...others: StyledLine[]): StyledLine {
    if (others.length === 0) return this.clone();
    const allLines = [this, ...others].filter((l) => l.length > 0);
    if (allLines.length === 0) return new StyledLine();
    if (allLines.length === 1) return allLines[0]!.clone();

    let totalTextLen = 0;
    let totalChars = 0;
    for (const line of allLines) {
      totalTextLen += line.getText().length;
      totalChars += line.length;
    }

    if (totalTextLen > MAX_SAFE_OFFSET) {
      let result = this.clone();
      for (const other of others) result = result.instanceConcat(other);
      return result;
    }

    const result = new StyledLine();
    result.length = totalChars;
    result.text = allLines.map((l) => l.getText()).join('');
    result.charData = new Uint16Array(Math.max(totalChars, 16));

    let currentChar = 0;
    let currentOffset = 0;
    for (const line of allLines) {
      const lineCharData = line.charData;
      const lineText = line.getText();
      if (lineCharData) {
        for (let i = 0; i < line.length; i++) {
          const data = lineCharData[i]!;
          const offset = data & 0x7f_ff;
          const fw = data & 0x80_00;
          result.charData[currentChar + i] = (currentOffset + offset) | fw;
        }
      } else {
        for (let i = 0; i < line.length; i++) {
          result.charData[currentChar + i] = currentOffset + i;
        }
      }
      currentChar += line.length;
      currentOffset += lineText.length;
    }

    result.spans = allLines.flatMap((l) => l.getSpans().map((s) => ({ ...s })));
    result.mergeSpans();
    return result;
  }

  // 【補足】末尾の「書式なしの半角空白」を除いた長さを返す。背景色などの書式付き空白は
  // 見た目に影響するので削らない。trimEnd() がこれを使って末尾空白を落とす。
  getTrimmedLength(): number {
    if (this.length === 0) return 0;
    if (this.text === undefined || this.charData === undefined) return 0;
    let currentIdx = this.length - 1;
    if (this.spans) {
      for (let s = this.spans.length - 1; s >= 0; s--) {
        const span = this.spans[s]!;
        const hasStyles =
          (span.formatFlags & ~FULL_WIDTH_MASK) !== 0 ||
          span.fgColor !== undefined ||
          span.bgColor !== undefined ||
          span.link !== undefined;
        if (hasStyles) return currentIdx + 1;
        for (let i = 0; i < span.length; i++) {
          const start = this.charData[currentIdx]! & 0x7f_ff;
          const end =
            currentIdx + 1 < this.length
              ? this.charData[currentIdx + 1]! & 0x7f_ff
              : this.text.length;
          if (end - start !== 1 || this.text[start] !== ' ')
            return currentIdx + 1;
          currentIdx--;
        }
      }
    }
    return 0;
  }

  trimEnd(): StyledLine {
    const trimmedLength = this.getTrimmedLength();
    if (trimmedLength === this.length) return this;
    if (trimmedLength === 0) return new StyledLine();
    return this.slice(0, trimmedLength);
  }

  // 【補足】テキスト・span・charData（全角フラグ含む）がすべて一致するかを比較する。
  // 【推測】描画結果の差分検出（前フレームと同じ行なら再出力しない）などに使われる。
  equals(other: StyledLine): boolean {
    if (this.length !== other.length) return false;
    if (this.length === 0) return true;
    if (this.getText() !== other.getText()) return false;
    const s1 = this.getSpans();
    const s2 = other.getSpans();
    if (s1.length !== s2.length) return false;
    for (let i = 0; i < s1.length; i++) {
      const sp1 = s1[i]!;
      const sp2 = s2[i]!;
      if (
        sp1.length !== sp2.length ||
        sp1.formatFlags !== sp2.formatFlags ||
        sp1.fgColor !== sp2.fgColor ||
        sp1.bgColor !== sp2.bgColor ||
        sp1.link !== sp2.link
      )
        return false;
    }
    const thisCharData = this.charData;
    const otherCharData = other.charData;
    if (thisCharData && otherCharData) {
      for (let i = 0; i < this.length; i++) {
        if (thisCharData[i] !== otherCharData[i]) return false;
      }
    }
    return true;
  }

  // ── Accessors ──────────────────────────────────────────────────────────────
  // ── アクセサー ──────────────────────────────────────────────────────────────

  getText(): string {
    return this.text ?? '';
  }

  getSpans(): Span[] {
    return this.spans ?? [];
  }

  getValues(): string[] {
    return Array.from({ length: this.length }, (_, i) => this.getValue(i));
  }

  // 【補足】`*[Symbol.iterator]` はジェネレーター関数で、これを定義すると
  // `for (const ch of line)` で 1 文字ずつ StyledChar を取り出せる（Java の Iterable 実装に相当）。
  // span を先頭から順に消費するので、getSpan() を毎回呼ぶより効率が良い。
  *[Symbol.iterator](): Generator<StyledChar> {
    if (this.length === 0) return;
    let currentSpanIdx = 0;
    let currentSpanPos = 0;
    const spans = this.getSpans();
    for (let i = 0; i < this.length; i++) {
      const span = spans[currentSpanIdx];
      const formatFlags = span ? span.formatFlags : 0;
      const isFullWidth = this.getFullWidth(i);
      yield {
        value: this.getValue(i),
        formatFlags: formatFlags | (isFullWidth ? FULL_WIDTH_MASK : 0),
        fgColor: span?.fgColor,
        bgColor: span?.bgColor,
        link: span?.link,
        fullWidth: isFullWidth,
        hasStyles:
          (formatFlags & ~FULL_WIDTH_MASK) !== 0 ||
          span?.fgColor !== undefined ||
          span?.bgColor !== undefined ||
          span?.link !== undefined,
      };
      if (span) {
        currentSpanPos++;
        if (currentSpanPos >= span.length) {
          currentSpanIdx++;
          currentSpanPos = 0;
        }
      }
    }
  }

  // ── Private helpers ────────────────────────────────────────────────────────
  // ── 非公開の補助関数 ────────────────────────────────────────────────────────

  // 【注意: 実装との差異】見出しは "Private helpers" だが、ensureInitialized() と
  // applyValuesAndSpans() には private 修飾子が付いておらず、外部からも呼べる。
  // 【補足】length だけ設定された未初期化の行（text/charData/spans が undefined）を、
  // length 個の空白で埋めた状態に初期化する。
  ensureInitialized(initialCapacity = 16): void {
    if (this.charData === undefined) {
      this.text = '';
      this.charData = new Uint16Array(Math.max(this.length, initialCapacity));
      this.spans =
        this.length > 0 ? [{ length: this.length, formatFlags: 0 }] : [];
      if (this.length > 0 && this.text.length === 0) {
        this.text = ' '.repeat(this.length);
        for (let i = 0; i < this.length; i++) this.charData[i] = i;
      }
    }
  }

  // 【補足】legacyCreateStyledLine() 用。書記素配列 values と spans から内部表現を組み立てる。
  // 上限を超える分は切り捨てて末尾に書式なしの '…' を 1 文字加える。
  // 全角フラグは spans の formatFlags から charData のビット 15 へ移し、span 側からは外す。
  applyValuesAndSpans(values: string[], spans: Span[]): void {
    let totalTextLen = 0;
    let visibleChars = 0;
    for (const val of values) {
      if (totalTextLen + val.length > MAX_SAFE_OFFSET - 1) break;
      totalTextLen += val.length;
      visibleChars++;
    }
    const truncated = visibleChars < values.length;
    this.length = visibleChars + (truncated ? 1 : 0);
    this.text = values.slice(0, visibleChars).join('') + (truncated ? '…' : '');
    this.charData = new Uint16Array(Math.max(this.length, 16));

    let currentOffset = 0;
    let spanIdx = 0;
    let spanPos = 0;
    for (let i = 0; i < visibleChars; i++) {
      const val = values[i]!;
      let isFullWidth = false;
      if (spans.length > 0 && spanIdx < spans.length) {
        const span = spans[spanIdx]!;
        if ((span.formatFlags & FULL_WIDTH_MASK) !== 0) isFullWidth = true;
        spanPos++;
        if (spanPos >= span.length) {
          spanIdx++;
          spanPos = 0;
        }
      }
      this.charData[i] = currentOffset | (isFullWidth ? 0x80_00 : 0);
      currentOffset += val.length;
    }
    if (truncated) this.charData[visibleChars] = currentOffset;

    if (truncated) {
      const newSpans: Span[] = [];
      let remaining = visibleChars;
      let sIdx = 0;
      while (remaining > 0 && sIdx < spans.length) {
        const span = spans[sIdx]!;
        const take = Math.min(remaining, span.length);
        newSpans.push({ ...span, length: take });
        remaining -= take;
        sIdx++;
      }
      newSpans.push({ length: 1, formatFlags: 0 });
      this.spans = newSpans;
    } else {
      this.spans = spans.map((s) => ({
        ...s,
        formatFlags: s.formatFlags & ~FULL_WIDTH_MASK,
      }));
    }
    this.mergeSpans();
  }

  // 【補足】this の後ろに other を、上限に収まる分だけ連結する（溢れたら '…' を付ける）。
  private instanceConcat(other: StyledLine): StyledLine {
    const spaceForOther = MAX_SAFE_OFFSET - 1 - this.getText().length;
    if (spaceForOther <= 0) {
      if (
        this.getText().length < MAX_SAFE_OFFSET &&
        !this.getText().endsWith('…')
      ) {
        const result = this.clone();
        result.pushChar('…', 0);
        return result;
      }
      return this.clone();
    }
    let otherTextLenToTake = 0;
    let otherCharsToTake = 0;
    for (let i = 0; i < other.length; i++) {
      const val = other.getValue(i);
      if (otherTextLenToTake + val.length > spaceForOther) break;
      otherTextLenToTake += val.length;
      otherCharsToTake++;
    }
    const truncated = otherCharsToTake < other.length;
    const result = new StyledLine();
    result.length = this.length + otherCharsToTake + (truncated ? 1 : 0);
    result.text =
      this.getText() +
      other.getText().slice(0, otherTextLenToTake) +
      (truncated ? '…' : '');
    result.charData = new Uint16Array(Math.max(result.length, 16));
    if (this.charData)
      result.charData.set(this.charData.subarray(0, this.length), 0);

    const textOffset = this.getText().length;
    const otherCharData = other.charData;
    if (otherCharData) {
      for (let i = 0; i < otherCharsToTake; i++) {
        const oldData = otherCharData[i]!;
        const oldOffset = oldData & 0x7f_ff;
        const fw = oldData & 0x80_00;
        result.charData[this.length + i] = (oldOffset + textOffset) | fw;
      }
    }
    if (truncated) {
      result.charData[this.length + otherCharsToTake] =
        this.getText().length + otherTextLenToTake;
    }

    const otherSpans: Span[] = [];
    let remaining = otherCharsToTake;
    for (const span of other.getSpans()) {
      if (remaining <= 0) break;
      const take = Math.min(remaining, span.length);
      otherSpans.push({ ...span, length: take });
      remaining -= take;
    }
    result.spans = [...this.getSpans(), ...otherSpans];
    if (truncated) result.spans.push({ length: 1, formatFlags: 0 });
    result.mergeSpans();
    return result;
  }

  // 【補足】index が span の途中にあれば、その span を index の位置で 2 つに分割する。
  private splitSpansAt(index: number): void {
    if (this.spans === undefined || index <= 0 || index >= this.length) return;
    let current = 0;
    for (let i = 0; i < this.spans.length; i++) {
      const span = this.spans[i]!;
      if (index > current && index < current + span.length) {
        const leftLen = index - current;
        const rightLen = span.length - leftLen;
        this.spans.splice(
          i,
          1,
          { ...span, length: leftLen },
          { ...span, length: rightLen },
        );
        return;
      }
      current += span.length;
    }
  }

  // 【補足】長さ 0 の span を捨て、隣り合う同一書式の span を 1 つにまとめる（正規化）。
  private mergeSpans(): void {
    if (this.spans === undefined) return;
    const newSpans: Span[] = [];
    for (const span of this.spans) {
      if (span.length === 0) continue;
      const last = newSpans.at(-1);
      if (
        last &&
        last.formatFlags === span.formatFlags &&
        last.fgColor === span.fgColor &&
        last.bgColor === span.bgColor &&
        last.link === span.link
      ) {
        last.length += span.length;
      } else {
        newSpans.push({ ...span });
      }
    }
    this.spans = newSpans;
  }
}
