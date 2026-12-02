/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Plain-text conversions for screen-reader parity. Ink's screen-reader path
 * renders squashed text only (no styles, borders or backgrounds), so the
 * OpenTUI equivalent needs ANSI-stripped, markdown-reduced text for anything
 * it would otherwise draw with colors or structure.
 *
 * The reduction stays line-based on purpose: ink's InlineMarkdownRenderer
 * guards underscore emphasis at word boundaries so identifiers like
 * `__init__` survive, and a CommonMark parser (markdown-it) emphasizes them.
 * Fences, code spans and quote prefixes below follow the CommonMark rules
 * ink's renderer applies.
 *
 * 日本語
 * スクリーンリーダー対応を Ink 版と揃えるためのプレーンテキスト変換。Ink のスクリーンリーダー経路は
 * 平坦化したテキストだけを描画する（スタイル・枠線・背景なし）。そのため OpenTUI 版でも、色や構造付きで
 * 描画するものはすべて、ANSI を除去し Markdown を簡略化したテキストにする必要がある。
 *
 * 簡略化は意図的に行単位のままにしている: Ink の InlineMarkdownRenderer はアンダースコアによる
 * 強調を単語境界でのみ認識して `__init__` のような識別子を守るが、CommonMark パーサー（markdown-it）
 * はそれを強調として扱ってしまう。以下のコードフェンス・コードスパン・引用プレフィックスの扱いは、
 * Ink のレンダラーが適用する CommonMark の規則に従う。
 *
 * 【補足】このファイルの役割: stripAnsi()（エスケープシーケンス除去）と markdownToPlainText()
 * （Markdown → 読み上げ用プレーンテキスト）を提供する。
 * 利用元: packages/cli/src/ui/opentui/a11y-screen-reader.ts（stripAnsi）、
 * packages/cli/src/ui/opentui/screen-reader-presentation.ts（markdownToPlainText）。
 */

import stripAnsiLib from 'strip-ansi';

// strip-ansi 7.x does not strip CSI sequences with intermediate bytes
// (0x20-0x2F) or private parameter markers (e.g. SGR mouse \x1b[<0;5;1M);
// remove the full CSI production first: parameter bytes 0x30-0x3F,
// intermediate bytes 0x20-0x2F, final byte 0x40-0x7E — one regex
// covers both private and non-private CSI.
//
// 日本語
// strip-ansi 7.x は、中間バイト（0x20-0x2F）やプライベートパラメーター記号を含む CSI シーケンス
// （例: SGR マウスの \x1b[<0;5;1M）を除去しない。そこで先に CSI の構文全体を除去する:
// パラメーターバイト 0x30-0x3F、中間バイト 0x20-0x2F、終端バイト 0x40-0x7E — 1 つの正規表現で
// プライベート/非プライベートの両方の CSI をカバーする。
/* eslint-disable no-control-regex */
const CSI_SEQUENCE = /\x1b\[[0-9;:<=>?]*[\x20-\x2F]*[@-~]/g;
/* eslint-enable no-control-regex */

// strip-ansi also leaves DCS/SOS/PM/APC sequences (only the 2-byte
// introducer of a DCS is consumed) and unterminated OSC bodies in place;
// consume them through ST/BEL/end-of-input so SIXEL payloads or tmux
// passthroughs never reach the screen reader as announced garbage.
//
// 日本語
// strip-ansi は DCS/SOS/PM/APC シーケンス（DCS は 2 バイトの導入部しか消費しない）や、終端の無い
// OSC 本体もそのまま残す。ST/BEL/入力末尾まで消費することで、SIXEL（画像）のペイロードや tmux の
// パススルーが、意味不明な文字列としてスクリーンリーダーに読み上げられないようにする。
/* eslint-disable no-control-regex */
const OTHER_ESCAPE_SEQUENCE =
  /\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07|$)|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g;
/* eslint-enable no-control-regex */

/** Strips all ANSI escape sequences, leaving the readable text. （ANSI エスケープシーケンスをすべて除去し、読めるテキストだけを残す。） */
export function stripAnsi(text: string): string {
  return stripAnsiLib(
    text.replace(CSI_SEQUENCE, '').replace(OTHER_ESCAPE_SEQUENCE, ''),
  );
}

/**
 * Reduces markdown to the plain text a screen reader should announce:
 * headings lose their hashes, fenced code keeps its body, emphasis markers
 * disappear, links and images reduce to their text/alt, blockquote prefixes
 * and horizontal rules are dropped. Bullet markers stay — they are readable
 * content in the ink parity path too.
 *
 * 日本語
 * Markdown を、スクリーンリーダーが読み上げるべきプレーンテキストに簡略化する:
 * 見出しは # を除き、フェンス付きコードは本文を残し、強調記号は消え、リンクと画像はテキスト/代替テキストに
 * なり、引用のプレフィックスと水平線は取り除かれる。箇条書きの記号は残す — Ink の同等経路でも
 * 読み上げ可能な内容だから。
 *
 * 【補足】処理の流れ（1 行ずつ）:
 * 1. コードフェンスの開閉を追跡し、ブロック内の行はそのまま出力する
 * 2. ブロック外では引用記号・見出し記号を除き、水平線は空行にする
 * 3. コードスパンを NUL 区切りのプレースホルダーに退避 → 画像/リンク/強調を除去 → コードスパンを復元
 */
export function markdownToPlainText(markdown: string): string {
  const result: string[] = [];
  // The character AND length of the fence that opened the current code
  // block, or null outside one. CommonMark: a fence only closes on the
  // same character with at least the opening length.
  // 現在のコードブロックを開いたフェンスの文字と長さ（ブロック外なら null）。
  // CommonMark では、フェンスは同じ文字かつ開始時以上の長さのときだけ閉じる。
  let fenceChar: '`' | '~' | null = null;
  let fenceLength = 0;

  // CommonMark line endings: \r\n, \n, and lone \r all terminate a line;
  // splitting on \n alone leaves \r on the line, which `.` excludes and
  // `$` cannot see past, deadening fence detection for CRLF markdown.
  // CommonMark の行末: \r\n、\n、単独の \r のいずれも行を終える。\n だけで分割すると行末に \r が残り、
  // `.` は \r にマッチせず `$` もその先を見られないため、CRLF の Markdown でフェンス検出が効かなくなる。
  for (const rawLine of markdown.split(/\r\n|\n|\r/)) {
    // CommonMark fence: 3+ backticks/tildes, optionally indented up to 3
    // spaces. An OPENING fence may carry info text (```js); a CLOSING
    // fence cannot — a fence-like line with trailing content inside a
    // block is literal body, not a close.
    // CommonMark のフェンス: 3 個以上のバッククォート/チルダで、最大 3 スペースまでのインデント可。
    // 開始フェンスには情報文字列（```js）を付けられるが、終了フェンスには付けられない —
    // ブロック内でフェンスに似ていて後ろに文字が続く行は、閉じではなく本文として扱う。
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (fenceMatch) {
      const run = fenceMatch[1]!;
      const trailing = fenceMatch[2] ?? '';
      const char = run.charAt(0) as '`' | '~';
      if (fenceChar === null) {
        fenceChar = char;
        fenceLength = run.length;
      } else if (
        fenceChar === char &&
        run.length >= fenceLength &&
        trailing.trim() === ''
      ) {
        fenceChar = null;
        fenceLength = 0;
      } else {
        result.push(rawLine);
      }
      continue;
    }
    if (fenceChar !== null) {
      result.push(rawLine);
      continue;
    }

    // Block-level passes run on the de-quoted view so headings inside
    // blockquotes are recognized; the prefix is not content. (Only outside
    // fences — a `>` line inside a fenced body is literal text.)
    // ブロックレベルの処理は引用記号を除いた形で行い、引用内の見出しも認識できるようにする。
    // プレフィックスは内容ではない。（フェンスの外でのみ — フェンス内の `>` 行はそのままのテキスト。）
    let text = rawLine.replace(/^(?:\s*>\s?)+/, '');
    // Headings: "# Title" -> "Title".
    // 見出し: "# Title" → "Title"。
    text = text.replace(/^ {0,3}#{1,6}\s+/, '');
    // Horizontal rules vanish in screen-reader output.
    // 水平線はスクリーンリーダー出力では消す（空行にする）。
    if (/^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(text)) {
      result.push('');
      continue;
    }
    // Extract code spans before the other inline passes: their contents are
    // literal text and must not be consumed as links/emphasis markup.
    // Mirrors ink's INLINE_CODE_SPAN_PATTERN_SOURCE: non-empty content, and
    // the closing run is neither preceded nor followed by another backtick,
    // so `` and stray runs stay literal instead of being consumed reordered.
    // コードスパンは他のインライン処理より先に取り出す: 中身はそのままのテキストであり、
    // リンクや強調の記法として消費されてはならない。
    // Ink の INLINE_CODE_SPAN_PATTERN_SOURCE と同じ規則: 中身は空でなく、閉じ側の連続バッククォートの
    // 前後に別のバッククォートが無いこと。これにより `` や孤立したバッククォートは、順序が入れ替わって
    // 消費されることなくそのまま残る。
    // 【補足】取り出した中身は \u0000<番号>\u0000 という NUL 区切りのプレースホルダーに置き換えておく。
    const codeSpans: string[] = [];
    text = text.replace(
      /(?<!`)(`+)(?!`)([\s\S]+?)(?<!`)\1(?!`)/g,
      (_, _ticks, span) => {
        codeSpans.push(span);
        return `\u0000${codeSpans.length - 1}\u0000`;
      },
    );
    // Images -> alt text, links -> link text.
    // 画像 → 代替テキスト、リンク → リンクテキスト。
    text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
    // Bold before italic so "**x**" is not eaten twice.
    // "**x**" が二重に処理されないよう、太字を斜体より先に処理する。
    text = text.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '$1');
    // Underscore emphasis only applies at word boundaries (CommonMark), so
    // "__init__" and snake_case identifiers survive untouched.
    // アンダースコアによる強調は単語境界でのみ有効（CommonMark）なので、
    // "__init__" や snake_case の識別子はそのまま残る。
    text = text.replace(/(^|\s)__(?=\S)([\s\S]*?\S)__(?=\s|$)/g, '$1$2');
    text = text.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1');
    text = text.replace(/\*(?=\S)([\s\S]*?\S)\*/g, '$1');
    text = text.replace(/(^|\s)_(?=\S)([\s\S]*?\S)_(?=\s|$)/g, '$1$2');
    // Restore the code-span contents last.
    // 最後にコードスパンの中身を復元する。
    text = text.replace(
      // eslint-disable-next-line no-control-regex -- NUL marks extracted code spans
      /\u0000(\d+)\u0000/g,
      (_, index: string) => codeSpans[Number(index)] ?? '',
    );

    result.push(text);
  }

  return result.join('\n');
}
