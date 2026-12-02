/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Markdown テキスト中のインライン数式 `$...$`（LaTeX）を検出する。
// 通貨表記の「$5」などを誤って数式扱いしないよう、Pandoc/KaTeX に近い保守的な規則で判定する。
// 主な利用元: packages/cli/src/ui/utils/InlineMarkdownRenderer.tsx（インライン描画）、
// TableRenderer.tsx、pending-rendered-height.ts（描画高さの見積もり）、osc8.ts、
// packages/cli/src/ui/commands/copyCommand.ts（数式の抽出）。

// 【補足】インライン数式の中身の最大文字数。これより長いものは数式とみなさない（誤検出と処理コストの抑制）。
export const INLINE_MATH_MAX_CHARS = 1024;

// 【補足】インラインコード（`code` や ``code``）にマッチする正規表現のソース文字列。
// 名前付きグループ inlineCodeFence で開始のバッククォート列を捕捉し、`\k<inlineCodeFence>` で
// 同じ長さの列で閉じることを要求する。前後に余分な ` が無いことを後読み/先読みで確認している。
// String.raw を使うのは、テンプレートリテラル内のバックスラッシュをそのまま正規表現に渡すため。
// コード内の $ を数式と誤認しないよう、mergeInlineMathMatches() にマークアップとして渡して先に消費させる。
export const INLINE_CODE_SPAN_PATTERN_SOURCE = String.raw`(?<!\`)(?<inlineCodeFence>\`+)(?!\`).+?(?<!\`)\k<inlineCodeFence>(?!\`)`;

const INLINE_CODE_SPAN_RE = new RegExp(INLINE_CODE_SPAN_PATTERN_SOURCE, 'g');

// 【補足】見つかったインライン数式。content は $ を除いた中身、index は開始 $ の位置、raw は $ を含む原文。
export interface InlineMathSpan {
  content: string;
  index: number;
  raw: string;
}

export type InlineToken =
  | { kind: 'markup'; match: RegExpMatchArray }
  | { kind: 'math'; span: InlineMathSpan };

// 【補足】index の文字が直前のバックスラッシュでエスケープされているか。連続するバックスラッシュの
// 個数が奇数ならエスケープ（例: `\$` はエスケープ、`\\$` は「\ の後の $」でエスケープでない）。
function isEscapedAt(text: string, index: number): boolean {
  let slashCount = 0;
  for (
    let cursor = index - 1;
    cursor >= 0 && text[cursor] === '\\';
    cursor -= 1
  ) {
    slashCount += 1;
  }
  return slashCount % 2 === 1;
}

function isUnescapedDollarAt(text: string, index: number): boolean {
  return text[index] === '$' && !isEscapedAt(text, index);
}

// 【補足】`\$` のエスケープを表示用に解除する。$ の直前のバックスラッシュ列を半分（切り捨て）にする
// （例: `\$` → `$`、`\\\$` → `\$`）。
export function unescapeMarkdownDollars(text: string): string {
  return text.replace(
    /(\\+)\$/g,
    (_match, slashes: string) =>
      `${'\\'.repeat(Math.floor(slashes.length / 2))}$`,
  );
}

// 【補足】数式の直前にあるテキスト片用。末尾のバックスラッシュ列が「次の数式の $」に対する
// エスケープとして扱われるよう、仮の `$` を付けて解除してから取り除く。
export function unescapeMarkdownBeforeMath(text: string): string {
  return unescapeMarkdownDollars(`${text}$`).slice(0, -1);
}

// Escape state depends on the parity of the complete backslash run, and an
// escaped dollar inside math must be skipped while looking for the real closer.
//
// 日本語
// エスケープ状態はバックスラッシュの連続全体の偶奇で決まる。また、数式の中のエスケープされた $ は、
// 本当の閉じ $ を探す間は読み飛ばさなければならない。
// 【補足】index の位置から始まるインライン数式を読み取る。数式とみなす条件:
// - 開始 $ がエスケープされておらず、直前が英数字や $ でない（`a$b` や `$$` を除外）
// - 開始 $ の直後が空白・数字・$ でない（`$ 5` や `$5`（通貨）を除外）
// - 同じ行内・最大文字数以内に、エスケープされていない閉じ $ がある
// - 中身の末尾が空白でなく、閉じ $ の直後が英数字や $ でない
// どれかを満たさなければ null。
function readInlineMathSpan(
  text: string,
  index: number,
): InlineMathSpan | null {
  if (!isUnescapedDollarAt(text, index)) {
    return null;
  }

  const previous = text[index - 1] ?? '';
  const next = text[index + 1] ?? '';
  if (
    /\w/.test(previous) ||
    isUnescapedDollarAt(text, index - 1) ||
    !next ||
    /[\s\d$]/.test(next)
  ) {
    return null;
  }

  let closingIndex = index + 1;
  while (
    closingIndex < text.length &&
    text[closingIndex] !== '\n' &&
    closingIndex - index - 1 <= INLINE_MATH_MAX_CHARS &&
    !isUnescapedDollarAt(text, closingIndex)
  ) {
    closingIndex += 1;
  }

  if (!isUnescapedDollarAt(text, closingIndex)) {
    return null;
  }

  const content = text.slice(index + 1, closingIndex);
  const following = text[closingIndex + 1] ?? '';
  if (
    content.length > INLINE_MATH_MAX_CHARS ||
    /\s$/.test(content) ||
    /[\w$]/.test(following)
  ) {
    return null;
  }

  return {
    content,
    index,
    raw: text.slice(index, closingIndex + 1),
  };
}

// 【補足】fromIndex 以降で最初に見つかるインライン数式を返す（無ければ null）。
export function findNextInlineMath(
  text: string,
  fromIndex = 0,
): InlineMathSpan | null {
  for (let index = fromIndex; index < text.length; index += 1) {
    const span = readInlineMathSpan(text, index);
    if (span) {
      return span;
    }
  }
  return null;
}

// 【補足】Markdown のインライン記法（太字・リンク・コード等、markupRegex で検出）とインライン数式を、
// 出現位置の順に 1 本のトークン列として yield するジェネレーター。
// 2 つの候補（次のマークアップ・次の数式）のうち位置が早い方を採用し、カーソルをその末尾まで進める。
// カーソルより前に始まる（＝採用済みトークンと重なる）候補は捨てて探し直すので、例えばコード中の $ は数式にならない。
// 同じ位置ならマークアップを優先する。enableInlineMath が false なら数式は検出しない。
// 【補足】markupRegex は g フラグ付きが前提（matchAll の要件）。lastIndex を 0 に戻してから使う。
export function* mergeInlineMathMatches(
  text: string,
  markupRegex: RegExp,
  enableInlineMath = true,
): Generator<InlineToken> {
  markupRegex.lastIndex = 0;
  const markupMatches = text.matchAll(markupRegex);
  let nextMarkup = markupMatches.next();
  let nextMath = enableInlineMath ? findNextInlineMath(text) : null;
  let cursor = 0;

  while (!nextMarkup.done || nextMath) {
    while (!nextMarkup.done && (nextMarkup.value.index ?? 0) < cursor) {
      nextMarkup = markupMatches.next();
    }

    if (nextMath && nextMath.index < cursor) {
      nextMath = findNextInlineMath(text, cursor);
    }

    const markupIndex = nextMarkup.done
      ? Number.POSITIVE_INFINITY
      : (nextMarkup.value.index ?? 0);
    const mathIndex = nextMath?.index ?? Number.POSITIVE_INFINITY;

    if (!nextMarkup.done && markupIndex <= mathIndex) {
      const match = nextMarkup.value;
      yield { kind: 'markup', match };
      cursor = markupIndex + match[0].length;
      nextMarkup = markupMatches.next();
    } else if (nextMath) {
      yield { kind: 'math', span: nextMath };
      cursor = mathIndex + nextMath.raw.length;
      nextMath = findNextInlineMath(text, cursor);
    }
  }
}

// 【補足】テキスト中のインライン数式の中身をすべて返す。インラインコード内の $ は除外される。
// 呼び出し元: packages/cli/src/ui/commands/copyCommand.ts。
export function findInlineMathExpressions(text: string): string[] {
  const expressions: string[] = [];

  for (const token of mergeInlineMathMatches(text, INLINE_CODE_SPAN_RE)) {
    if (token.kind === 'math') {
      expressions.push(token.span.content);
    }
  }

  return expressions;
}

// 【補足】index の位置から数式が始まっていればその原文（$ を含む）を返す。
// 呼び出し元: packages/cli/src/ui/utils/pending-rendered-height.ts。
export function readInlineMathSpanAt(
  text: string,
  index: number,
): string | null {
  return readInlineMathSpan(text, index)?.raw ?? null;
}
