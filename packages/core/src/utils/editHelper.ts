/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Helpers for reconciling LLM-proposed edits with on-disk text.
 *
 * The normalization pipeline intentionally stays deterministic: we first try
 * literal substring matches, then gradually relax comparison rules (smart
 * quotes, em-dashes, trailing whitespace, etc.) until we either locate the
 * exact slice from the file or conclude the edit cannot be applied.
 *
 * 日本語
 * LLM が提案した編集（old_string → new_string）を、ディスク上のテキストと突き合わせるためのヘルパー群。
 *
 * 正規化の流れは意図的に決定的（deterministic）にしている。まずリテラルの部分文字列一致を試し、
 * その後、比較規則を段階的に緩めていく（スマートクォート、全角ダッシュ、行末の空白など）。
 * そうしてファイル中の正確な該当部分を特定するか、編集は適用できないと結論づけるまで続ける。
 *
 * 【補足】このファイルの役割: Edit ツール（packages/core/src/tools/edit.ts）が old_string を
 * ファイル内で見つけられるようにする「あいまい一致」の仕組み。LLM は「“」と「"」、「—」と「-」、
 * 行末空白などを取り違えやすいので、それらを同一視して一致箇所を探し、置換にはディスク上の
 * 正確な文字列（canonical slice）を使う。また編集結果の確認用スニペット抽出（extractEditSnippet）も提供する。
 */

/* -------------------------------------------------------------------------- */
/* Character-level normalization                                             */
/* -------------------------------------------------------------------------- */
// 文字単位の正規化

// 【補足】見た目が似ている Unicode 文字を ASCII の代表文字に寄せる対応表。
// どの置換も「1 UTF-16 コード単位 → 1 コード単位」なので、正規化しても文字列の長さ（インデックス）が
// 変わらない。findMatchedSlice はこの性質を利用して、正規化後に見つけた位置で元の文字列を切り出している。

const UNICODE_EQUIVALENT_MAP: Record<string, string> = {
  // Hyphen variations → ASCII hyphen-minus.
  // 各種ハイフン・ダッシュ → ASCII のハイフンマイナス
  '\u2010': '-',
  '\u2011': '-',
  '\u2012': '-',
  '\u2013': '-',
  '\u2014': '-',
  '\u2015': '-',
  '\u2212': '-',
  // Curly single quotes → straight apostrophe.
  // 曲がった一重引用符 → まっすぐなアポストロフィ
  '\u2018': "'",
  '\u2019': "'",
  '\u201A': "'",
  '\u201B': "'",
  // Curly double quotes → straight double quote.
  // 曲がった二重引用符 → まっすぐなダブルクォート
  '\u201C': '"',
  '\u201D': '"',
  '\u201E': '"',
  '\u201F': '"',
  // Whitespace variants → normal space.
  // 各種空白（ノーブレークスペース、全角スペースなど） → 通常の半角スペース
  '\u00A0': ' ',
  '\u2002': ' ',
  '\u2003': ' ',
  '\u2004': ' ',
  '\u2005': ' ',
  '\u2006': ' ',
  '\u2007': ' ',
  '\u2008': ' ',
  '\u2009': ' ',
  '\u200A': ' ',
  '\u202F': ' ',
  '\u205F': ' ',
  '\u3000': ' ',
};

function normalizeBasicCharacters(text: string): string {
  if (text === '') {
    return text;
  }

  let normalized = '';
  for (const char of text) {
    normalized += UNICODE_EQUIVALENT_MAP[char] ?? char;
  }
  return normalized;
}

/* -------------------------------------------------------------------------- */
/* Line-based search helpers                                                 */
/* -------------------------------------------------------------------------- */
// 行単位の検索ヘルパー

// 【補足】一致結果。slice はファイル中の実際の文字列、removedTrailingFinalEmptyLine は
// old_string 末尾の空行を取り除いて一致させたか、lineBasedMatch は行単位のあいまい一致で見つけたか。

interface MatchedSliceResult {
  slice: string;
  removedTrailingFinalEmptyLine: boolean;
  lineBasedMatch?: boolean;
}

/**
 * Comparison passes become progressively more forgiving, making it possible to
 * match when only trailing whitespace differs. Leading whitespace (indentation)
 * is always preserved to avoid matching at incorrect scope levels.
 *
 * 日本語
 * 比較パスは段階的に寛容になり、行末の空白だけが異なる場合でも一致させられる。
 * 行頭の空白（インデント）は、誤ったスコープ階層で一致してしまわないよう常に保持する。
 */
const LINE_COMPARISON_PASSES: Array<(value: string) => string> = [
  (value) => value,
  (value) => value.trimEnd(),
];

// 【補足】最も寛容な比較: 文字の正規化 + 行末空白の除去（インデントは保持）。
function normalizeLineForComparison(value: string): string {
  return normalizeBasicCharacters(value).trimEnd();
}

/**
 * Finds the first index where {@link pattern} appears within {@link lines} once
 * both sequences are transformed in the same way.
 *
 * 日本語
 * 両方の行列に同じ変換を施したうえで、{@link pattern} が {@link lines} 内に最初に現れる
 * インデックスを返す（見つからなければ null）。
 * 【補足】`outer:` はラベル付きループ。`continue outer` で内側ループから外側ループの次の反復へ飛ぶ
 * （Java のラベル付き continue と同じ）。
 */
function seekSequenceWithTransform(
  lines: string[],
  pattern: string[],
  transform: (value: string) => string,
): number | null {
  if (pattern.length === 0) {
    return 0;
  }

  if (pattern.length > lines.length) {
    return null;
  }

  outer: for (let i = 0; i <= lines.length - pattern.length; i++) {
    for (let p = 0; p < pattern.length; p++) {
      if (transform(lines[i + p]) !== transform(pattern[p])) {
        continue outer;
      }
    }
    return i;
  }

  return null;
}

// 【補足】テキストを行に分割し、各行の開始文字位置（offsets）を記録する。offsets[行数] は全体の長さ。
// 行番号から元のテキスト上の位置へ戻すのに使う。
function buildLineIndex(text: string): {
  lines: string[];
  offsets: number[];
} {
  const lines = text.split('\n');
  const offsets = new Array<number>(lines.length + 1);
  let cursor = 0;

  for (let i = 0; i < lines.length; i++) {
    offsets[i] = cursor;
    cursor += lines[i].length;
    if (i < lines.length - 1) {
      cursor += 1; // Account for the newline that split() removed. （split() で取り除かれた改行の分を数える。）
    }
  }
  offsets[lines.length] = text.length;

  return { lines, offsets };
}

/**
 * Reconstructs the original characters for the matched lines, optionally
 * preserving the newline that follows the final line.
 *
 * 日本語
 * 一致した行に対応する元の文字列を復元する。必要に応じて最終行の後ろの改行も含める。
 */
function sliceFromLines(
  text: string,
  offsets: number[],
  lines: string[],
  startLine: number,
  lineCount: number,
  includeTrailingNewline: boolean,
): string {
  if (lineCount === 0) {
    return includeTrailingNewline ? '\n' : '';
  }

  const startIndex = offsets[startLine] ?? 0;
  const lastLineIndex = startLine + lineCount - 1;
  const lastLineStart = offsets[lastLineIndex] ?? 0;
  let endIndex = lastLineStart + (lines[lastLineIndex]?.length ?? 0);

  if (includeTrailingNewline) {
    const nextLineStart = offsets[startLine + lineCount];
    if (nextLineStart !== undefined) {
      endIndex = nextLineStart;
    } else if (text.endsWith('\n')) {
      endIndex = text.length;
    }
  }

  return text.slice(startIndex, endIndex);
}

// 【補足】行単位のあいまい一致。
// 1. needle を行に分割し、LINE_COMPARISON_PASSES（完全一致 → 行末空白無視）、最後に文字正規化 +
//    行末空白無視の順で、ファイルの行列から連続一致を探す。
// 2. 見つからず needle の最後が空行（"\n" で終わる）なら、その空行を除いてもう一度探す。
// 見つかった場合は、ファイル上の元の文字列（slice）を返す。
function findLineBasedMatch(
  haystack: string,
  needle: string,
): MatchedSliceResult | null {
  const { lines, offsets } = buildLineIndex(haystack);
  const patternLines = needle.split('\n');
  const endsWithNewline = needle.endsWith('\n');

  if (patternLines.length === 0) {
    return null;
  }

  const attemptMatch = (candidate: string[]): number | null => {
    for (const pass of LINE_COMPARISON_PASSES) {
      const idx = seekSequenceWithTransform(lines, candidate, pass);
      if (idx !== null) {
        return idx;
      }
    }
    return seekSequenceWithTransform(
      lines,
      candidate,
      normalizeLineForComparison,
    );
  };

  let matchIndex = attemptMatch(patternLines);
  if (matchIndex !== null) {
    return {
      slice: sliceFromLines(
        haystack,
        offsets,
        lines,
        matchIndex,
        // The trailing split element is covered by the newline flag.
        // split で生じる末尾の空要素は、改行フラグ（endsWithNewline）で扱う。
        patternLines.length - (endsWithNewline ? 1 : 0),
        endsWithNewline,
      ),
      removedTrailingFinalEmptyLine: false,
      lineBasedMatch: true,
    };
  }

  if (patternLines.at(-1) === '') {
    const trimmedPattern = patternLines.slice(0, -1);
    if (trimmedPattern.length === 0) {
      return null;
    }
    matchIndex = attemptMatch(trimmedPattern);
    if (matchIndex !== null) {
      return {
        slice: sliceFromLines(
          haystack,
          offsets,
          lines,
          matchIndex,
          trimmedPattern.length,
          false,
        ),
        removedTrailingFinalEmptyLine: true,
        lineBasedMatch: true,
      };
    }
  }

  return null;
}

/* -------------------------------------------------------------------------- */
/* Slice discovery                                                           */
/* -------------------------------------------------------------------------- */
// 該当部分（slice）の探索

// 【補足】一致探索の 3 段階: 1) そのままの部分文字列一致 2) 文字正規化後の部分文字列一致
// （長さが変わらないので同じ位置で元の文字列を切り出せる） 3) 行単位のあいまい一致。

function findMatchedSlice(
  haystack: string,
  needle: string,
): MatchedSliceResult | null {
  if (needle === '') {
    return null;
  }

  const literalIndex = haystack.indexOf(needle);
  if (literalIndex !== -1) {
    return {
      slice: haystack.slice(literalIndex, literalIndex + needle.length),
      removedTrailingFinalEmptyLine: false,
    };
  }

  const normalizedHaystack = normalizeBasicCharacters(haystack);
  const normalizedNeedleChars = normalizeBasicCharacters(needle);
  const normalizedIndex = normalizedHaystack.indexOf(normalizedNeedleChars);
  if (normalizedIndex !== -1) {
    return {
      slice: haystack.slice(normalizedIndex, normalizedIndex + needle.length),
      removedTrailingFinalEmptyLine: false,
    };
  }

  return findLineBasedMatch(haystack, needle);
}

/**
 * Returns the literal slice from {@link haystack} that best corresponds to the
 * provided {@link needle}, or {@code null} when no match is found.
 *
 * 日本語
 * 与えられた {@link needle} に最もよく対応する {@link haystack} 内のリテラルな部分文字列を返す。
 * 一致が見つからなければ {@code null} を返す。
 * 【注意: 実装との差異】この JSDoc は内容的に上の findMatchedSlice の説明だが、
 * findMatchedSlice の後ろ（区切りコメントの前）に置かれており、どの宣言にも付いていない。
 */
/* -------------------------------------------------------------------------- */
/* Replacement helpers                                                       */
/* -------------------------------------------------------------------------- */
// 置換用のヘルパー

// 【補足】末尾の改行（CRLF / LF / CR）を 1 つだけ取り除く。

function removeTrailingNewline(text: string): string {
  if (text.endsWith('\r\n')) {
    return text.slice(0, -2);
  }
  if (text.endsWith('\n') || text.endsWith('\r')) {
    return text.slice(0, -1);
  }
  return text;
}

// 【補足】old_string の末尾空行を除いて一致させた場合、new_string 側の末尾改行も 1 つ除いて整合させる。
function adjustNewStringForTrailingLine(
  newString: string,
  removedTrailingLine: boolean,
): string {
  return removedTrailingLine ? removeTrailingNewline(newString) : newString;
}

// 【補足】normalizeEditStrings の戻り値。実際の置換に使う old/new 文字列と、行単位一致だったかどうか。
export interface NormalizedEditStrings {
  oldString: string;
  newString: string;
  lineBasedMatch?: boolean;
}

// 【補足】以下は「Unicode エスケープの回復」処理。ファイル中では非 ASCII 文字が `\u00e9` のような
// エスケープ表記で書かれているのに、LLM が old_string に実際の文字（é）を書いた（またはその逆の）場合でも
// 一致させるための仕組み。UNICODE_ESCAPE_PATTERN は `\\`（エスケープされたバックスラッシュ）か
// `\uXXXX` に一致する。回復対象は短い文字列（256 コード単位以下）に限定している。
const UNICODE_ESCAPE_PATTERN = /\\\\|\\u[0-9a-fA-F]{4}/g;
const MAX_UNICODE_RECOVERY_CODE_UNITS = 256;

// 【補足】文字列中の `\uXXXX`（コードが 128 以上のもの）を実際の文字に変換する。`\\` はそのまま残すことで
// `\\u00e9`（バックスラッシュ自体のエスケープ）を誤って変換しない。変換後に対になっていない
// サロゲート（surrogate）が生じたら不正として null を返す。
function decodeUnicodeEscapes(text: string): string | null {
  const decoded = text.replace(UNICODE_ESCAPE_PATTERN, (escape) => {
    if (escape.length === 2) return escape;
    const code = parseInt(escape.slice(2), 16);
    return code >= 128 ? String.fromCharCode(code) : escape;
  });
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
    decoded,
  )
    ? null
    : decoded;
}

// 【補足】text の offset 位置が、エスケープシーケンス（`\n`、`\x41`、`\u00e9`、`\u{1F600}` など）の
// 途中を分断しているなら true。直前のバックスラッシュの連続数が奇数ならそのバックスラッシュ自体が
// エスケープされているので対象外にする。一致範囲の境界がエスケープの途中に来る置換は危険なので拒否するために使う。
function splitsEscapeSequence(text: string, offset: number): boolean {
  for (let start = Math.max(0, offset - 9); start < offset; start++) {
    if (text[start] !== '\\') continue;
    let runStart = start;
    while (runStart > 0 && text[runStart - 1] === '\\') runStart--;
    if ((start - runStart) % 2 === 1) continue;
    const escape =
      /^\\(?:u\{[0-9a-fA-F]{1,6}\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/.exec(
        text.slice(start, start + 10),
      );
    if (escape !== null && offset < start + escape[0].length) return true;
  }
  return false;
}

// 【補足】Unicode エスケープの表記揺れを考慮して old_string をファイル中で探す。
// 1. old_string をデコードし、非 ASCII 文字を「その文字そのもの、または `\uXXXX`（16 進の大文字小文字不問）」に
//    一致する正規表現に変換する。
// 2. ファイル内の全一致を調べ、エスケープの途中で切れる一致、表記が異なる複数の一致、リテラル検索と
//    位置がずれる一致があれば安全側に倒して null（回復しない）。
// 3. 一致した表記（canonical）がエスケープを含まなければ new_string もデコードして返す。含むなら
//    new_string の非 ASCII 文字をファイルと同じエスケープ表記（一致部分に同じ文字があればその表記、
//    なければ一致部分のエスケープで多数派の大文字／小文字の 16 進）に変換して返す。
function findUnicodeEscapeMatch(
  fileContent: string,
  oldString: string,
  newString: string,
): NormalizedEditStrings | null {
  const decoded = decodeUnicodeEscapes(oldString);
  if (
    decoded === null ||
    decoded.length > MAX_UNICODE_RECOVERY_CODE_UNITS ||
    !/[\u0080-\uffff]/.test(decoded)
  ) {
    return null;
  }
  if (decoded === oldString && !fileContent.includes('\\u')) return null;

  const pattern = decoded
    .split('')
    .map((char) => {
      const literal = char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (char.charCodeAt(0) < 128) return literal;
      const hex = char
        .charCodeAt(0)
        .toString(16)
        .padStart(4, '0')
        .replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
      return `(?:${literal}|(?<!\\\\)\\\\u${hex})`;
    })
    .join('');

  let canonical: string | undefined;
  let literalSearchStart = 0;
  const trailingBackslash = /(?:^|[^\\])(?:\\\\)*\\$/.test(newString);
  for (const match of fileContent.matchAll(new RegExp(pattern, 'g'))) {
    const end = match.index + match[0].length;
    if (
      splitsEscapeSequence(fileContent, match.index) ||
      splitsEscapeSequence(fileContent, end) ||
      (trailingBackslash && end < fileContent.length)
    ) {
      return null;
    }
    // A single canonical slice cannot represent different escaping styles.
    // 1 つの正規化済み slice で、異なるエスケープ表記を表すことはできない。
    if (canonical !== undefined && canonical !== match[0]) return null;
    canonical = match[0];
    // Literal replacement must use exactly the same eligible positions.
    // リテラル置換は、ここで適格と判断した位置とまったく同じ位置に適用されなければならない。
    if (fileContent.indexOf(canonical, literalSearchStart) !== match.index) {
      return null;
    }
    literalSearchStart = match.index + canonical.length;
  }
  if (canonical === undefined) return null;
  if (fileContent.indexOf(canonical, literalSearchStart) !== -1) return null;

  const escapes = Array.from(
    canonical.matchAll(UNICODE_ESCAPE_PATTERN),
    (match) => match[0],
  ).filter(
    (escape) => escape.length === 6 && parseInt(escape.slice(2), 16) >= 128,
  );
  if (escapes.length === 0) {
    return {
      oldString: canonical,
      newString: decodeUnicodeEscapes(newString) ?? newString,
    };
  }
  if (/[\u0080-\uffff]/.test(canonical)) return null;
  if (/(?:^|[^\\])(?:\\\\)*\\[\u0080-\uffff]/.test(newString)) return null;

  const byChar = new Map(
    escapes.map((escape) => [
      String.fromCharCode(parseInt(escape.slice(2), 16)),
      escape,
    ]),
  );
  const digits = escapes.join('').replace(/\\u/g, '');
  const uppercase =
    (digits.match(/[A-F]/g)?.length ?? 0) >
    (digits.match(/[a-f]/g)?.length ?? 0);
  return {
    oldString: canonical,
    newString: newString
      .split('')
      .map((char) => {
        if (char.charCodeAt(0) < 128) return char;
        const hex = char.charCodeAt(0).toString(16).padStart(4, '0');
        return (
          byChar.get(char) ?? '\\u' + (uppercase ? hex.toUpperCase() : hex)
        );
      })
      .join(''),
  };
}

/**
 * Runs the core normalization pipeline:
 *   1. Attempt to find the literal text inside {@link fileContent}.
 *   2. If found through a relaxed match (smart quotes, line trims, etc.),
 *      return the canonical slice from disk so later replacements operate on
 *      exact bytes.
 *   3. If those matches fail, recover non-ASCII Unicode escape representations
 *      only when all candidates have the same bytes and Unicode style.
 *      Otherwise preserve newString as-is (it represents the LLM's intent).
 *
 * Note: Trailing whitespace in newString is intentionally NOT stripped.
 * While LLMs may sometimes accidentally add trailing whitespace, stripping it
 * unconditionally breaks legitimate use cases where trailing whitespace is
 * intentional (e.g., multi-line strings, heredocs). See issue #1618.
 *
 * 日本語
 * 正規化処理の中核を実行する:
 *   1. {@link fileContent} の中でリテラルなテキストを探す。
 *   2. 緩和した一致（スマートクォート、行のトリムなど）で見つかった場合は、ディスク上の正規の slice を
 *      返し、後続の置換が正確なバイト列に対して行われるようにする。
 *   3. それらの一致が失敗した場合、すべての候補が同じバイト列・同じ Unicode 表記であるときに限り、
 *      非 ASCII の Unicode エスケープ表記を回復する。
 *      それ以外は newString をそのまま保つ（それが LLM の意図を表すため）。
 *
 * 注意: newString の行末空白は意図的に除去しない。LLM が誤って行末空白を付けることもあるが、
 * 無条件に除去すると、行末空白が意図的な正当なケース（例: 複数行文字列、ヒアドキュメント）が壊れる。
 * issue #1618 を参照。
 *
 * 【補足】呼び出し元: packages/core/src/tools/edit.ts。ファイルが存在しない（null）または
 * old_string が空（新規作成）の場合は何もしない。スプレッド `...(cond ? { lineBasedMatch: true } : {})`
 * は、条件が真のときだけプロパティを追加する書き方。
 */
export function normalizeEditStrings(
  fileContent: string | null,
  oldString: string,
  newString: string,
): NormalizedEditStrings {
  if (fileContent === null || oldString === '') {
    return {
      oldString,
      newString,
    };
  }

  const canonicalOriginal = findMatchedSlice(fileContent, oldString);
  if (canonicalOriginal !== null) {
    return {
      oldString: canonicalOriginal.slice,
      newString: adjustNewStringForTrailingLine(
        newString,
        canonicalOriginal.removedTrailingFinalEmptyLine,
      ),
      ...(canonicalOriginal.lineBasedMatch ? { lineBasedMatch: true } : {}),
    };
  }

  return (
    findUnicodeEscapeMatch(fileContent, oldString, newString) ?? {
      oldString,
      newString,
    }
  );
}

/**
 * When deleting text and the on-disk content contains the same substring with a
 * trailing newline, automatically consume that newline so the removal does not
 * leave a blank line behind.
 *
 * 日本語
 * テキストを削除する（newString が空）際、ディスク上の内容に同じ部分文字列 + 末尾改行があれば、
 * その改行も自動的に削除対象に含めて、削除後に空行が残らないようにする。
 * 【補足】行単位一致の場合は、改行付きの候補も「行全体として」存在するかで判定する。
 */
export function maybeAugmentOldStringForDeletion(
  fileContent: string | null,
  oldString: string,
  newString: string,
  lineBasedMatch = false,
): string {
  if (
    fileContent === null ||
    oldString === '' ||
    newString !== '' ||
    oldString.endsWith('\n')
  ) {
    return oldString;
  }

  const candidate = `${oldString}\n`;
  const hasCandidate = lineBasedMatch
    ? findLineBasedMatchOffsets(fileContent, candidate).length > 0
    : fileContent.includes(candidate);
  return hasCandidate ? candidate : oldString;
}

/**
 * Counts the number of non-overlapping occurrences of {@link substr} inside
 * {@link source}. Returns 0 when the substring is empty.
 *
 * 日本語
 * {@link source} 内の {@link substr} の重ならない出現回数を数える。部分文字列が空なら 0 を返す。
 * 【補足】Edit ツール（packages/core/src/tools/edit.ts）が old_string の出現件数を数え、0 件や
 * （replace_all でないのに）複数件の場合をエラーにする判定に使う。
 */
export function countOccurrences(source: string, substr: string): number {
  if (substr === '') {
    return 0;
  }

  let count = 0;
  let index = source.indexOf(substr);
  while (index !== -1) {
    count++;
    index = source.indexOf(substr, index + substr.length);
  }
  return count;
}

/** Exact canonical slices from fuzzy line matching must remain whole lines. （行単位のあいまい一致で得た正規の slice は、行全体として一致しなければならない。） */
// 【補足】substr が行頭から始まり行末（または改行込み）で終わる位置だけを、重ならないように集めて返す。
// 行の途中に偶然一致した箇所を置換対象から除外するため。
export function findLineBasedMatchOffsets(
  source: string,
  substr: string,
): number[] {
  const offsets: number[] = [];
  if (substr === '') {
    return offsets;
  }

  let index = source.indexOf(substr);
  while (index !== -1) {
    const end = index + substr.length;
    const startsLine = index === 0 || source[index - 1] === '\n';
    const endsLine =
      substr.endsWith('\n') || end === source.length || source[end] === '\n';
    if (startsLine && endsLine) {
      offsets.push(index);
      index = source.indexOf(substr, end);
    } else {
      index = source.indexOf(substr, index + 1);
    }
  }
  return offsets;
}

/**
 * Result from extracting a snippet showing the edited region.
 *
 * 日本語
 * 編集された領域を示すスニペットの抽出結果。
 */
export interface EditSnippetResult {
  /** Starting line number (1-indexed) of the snippet （スニペットの開始行番号（1 始まり）） */
  startLine: number;
  /** Ending line number (1-indexed) of the snippet （スニペットの終了行番号（1 始まり）） */
  endLine: number;
  /** Total number of lines in the new content （新しい内容の総行数） */
  totalLines: number;
  /** The snippet content (subset of lines from newContent) （スニペットの内容（newContent の行の一部）） */
  content: string;
}

// 【補足】変更箇所の前後に付ける文脈行数と、スニペットを作る変更領域の最大行数。
const SNIPPET_CONTEXT_LINES = 4;
const SNIPPET_MAX_LINES = 1000;

/**
 * Extracts a snippet from the edited file showing the changed region with
 * surrounding context. This compares the old and new content line-by-line
 * from both ends to locate the changed region.
 *
 * @param oldContent The original file content before the edit (null for new files)
 * @param newContent The new file content after the edit
 * @returns Snippet information, or null if no meaningful snippet can be extracted
 *
 * 日本語
 * 編集後のファイルから、変更された領域とその周辺の文脈を示すスニペットを抽出する。
 * 新旧の内容を両端から 1 行ずつ比較して、変更された領域を特定する。
 * oldContent は編集前の内容（新規ファイルなら null）、newContent は編集後の内容。
 * 戻り値はスニペット情報で、意味のあるスニペットを抽出できなければ null。
 *
 * 【補足】例: 先頭から一致する行を飛ばし、末尾からも一致する行を飛ばすと、残った範囲が変更箇所になる。
 * その前後 4 行を付けて返す。変更範囲が 1000 行を超える場合は null。
 * packages/core/src/tools/edit.ts で、ユーザーが new_string を修正した場合や古い Read から回復した場合に、
 * 編集後のファイルの該当部分を LLM への結果メッセージに含めるために使われる。
 */
export function extractEditSnippet(
  oldContent: string | null,
  newContent: string,
): EditSnippetResult | null {
  const newLines = newContent.split('\n');
  const totalLines = newLines.length;

  if (oldContent === null) {
    return {
      startLine: 1,
      endLine: totalLines,
      totalLines,
      content: newContent,
    };
  }

  // No changes case
  // 変更がない場合（または新しい内容が空の場合）
  if (oldContent === newContent || !newContent) {
    return null;
  }

  const oldLines = oldContent.split('\n');

  // Find the first line that differs from the start
  // 先頭から見て最初に異なる行を探す
  let firstDiffLine = 0;
  const minLength = Math.min(oldLines.length, newLines.length);

  while (firstDiffLine < minLength) {
    if (oldLines[firstDiffLine] !== newLines[firstDiffLine]) {
      break;
    }
    firstDiffLine++;
  }

  // Find the first line that differs from the end
  // 末尾から見て最初に異なる行を探す
  let oldEndIndex = oldLines.length - 1;
  let newEndIndex = newLines.length - 1;

  while (oldEndIndex >= firstDiffLine && newEndIndex >= firstDiffLine) {
    if (oldLines[oldEndIndex] !== newLines[newEndIndex]) {
      break;
    }
    oldEndIndex--;
    newEndIndex--;
  }

  // The changed region in the new content is from firstDiffLine to newEndIndex (inclusive)
  // Convert to 1-indexed line numbers
  // 新しい内容における変更領域は firstDiffLine から newEndIndex まで（両端を含む）。1 始まりの行番号に変換する。
  const changeStart = firstDiffLine + 1;
  const changeEnd = newEndIndex + 1;

  // If the change region is too large, don't generate a snippet
  // 変更領域が大きすぎる場合はスニペットを作らない
  if (changeEnd - changeStart > SNIPPET_MAX_LINES) {
    return null;
  }

  // Calculate snippet bounds with context
  // 文脈行を含めたスニペットの範囲を計算する
  const snippetStart = Math.max(1, changeStart - SNIPPET_CONTEXT_LINES);
  const snippetEnd = Math.min(totalLines, changeEnd + SNIPPET_CONTEXT_LINES);

  const snippetLines = newLines.slice(snippetStart - 1, snippetEnd);

  return {
    startLine: snippetStart,
    endLine: snippetEnd,
    totalLines,
    content: snippetLines.join('\n'),
  };
}
