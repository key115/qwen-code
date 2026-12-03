/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Markdown tokenizer and ANSI formatter based on the `marked` library.
 *
 * Replaces the previous hand-rolled regex parser with a proper AST-based
 * approach. Code blocks and tables are NOT rendered here — they are handled
 * as React components in MarkdownDisplay.
 *
 * Architecture: markdown text → marked.lexer() → Token[] → formatToken() → ANSI string
 */
// marked を使う Markdown の字句解析器と ANSI 整形処理。
// 以前の手書きの正規表現パーサーを構文木ベースの解析に置き換えた。
// Markdown テキストを marked.lexer() でトークン列にし、formatToken() で ANSI 文字列にする。
// コードブロックと表は MarkdownDisplay の React コンポーネントが描画する。
//
// 【補足】このファイルの役割: モデル応答などの Markdown 文字列を marked ライブラリでトークン（構文木の要素）に
// 分解し、見出し・太字・リスト・引用・リンクなどを chalk で ANSI 装飾付きの端末文字列に変換する。
// 主な呼び出し元:
// - ui/utils/MarkdownDisplay.tsx: lexMarkdown / lexStreamingMarkdown でトークン化し、コード・表・mermaid は
//   自前の React コンポーネントで、それ以外は formatToken（markdownChunks.ts 経由）で描画する。
// - ui/utils/InlineMarkdownRenderer.tsx、TableRenderer.tsx: applyMarkdown で短い文字列を一括変換する。

import chalk from 'chalk';
import { marked, type Token, type Tokens } from 'marked';
import stripAnsi from 'strip-ansi';
import { theme } from '../semantic-colors.js';
import { resolveColor, INK_SUPPORTED_NAMES } from '../themes/color-utils.js';

const EOL = '\n';
const BLOCKQUOTE_BAR = '│';

// ---------------------------------------------------------------------------
// Marked configuration
// ---------------------------------------------------------------------------
// marked の設定。

// 【補足】marked はモジュール全体で共有されるシングルトンなので、拡張（marked.use）は 1 回だけ登録する。
let markedConfigured = false;

/**
 * Configure GFM with strikethrough restricted to double tildes, so range
 * separators such as `3~5` and `90~94` remain literal text.
 */
// GFM の取り消し線は二重チルダだけに限定し、3~5 や 90~94 の範囲表記をそのまま残す。
export function configureMarked(): void {
  if (markedConfigured) return;
  markedConfigured = true;

  marked.use({
    tokenizer: {
      del(src: string): Tokens.Del | undefined {
        // 【補足】正規表現の意味: 先頭が ~~、直後は空白でも ~ でもない文字、本文（\ によるエスケープを許す）、
        // 本文の最後は空白・~ 以外、閉じの ~~ の後ろに ~ が続かない。例: "~~消す~~" は取り消し線、"3~5" はそのまま。
        // Keep marked's content/escape rules, but require a double delimiter.
        // marked の内容とエスケープの規則を保ち、区切り記号だけを二重に限定する。
        const match =
          /^~~(?=[^\s~])((?:\\.|[^\\])*?(?:\\.|[^\s~\\]))~~(?=[^~]|$)/.exec(
            src,
          );
        const text = match?.[1];
        // `false` falls back to marked's single-tilde rule; undefined skips it.
        // false では marked の単一チルダ規則に戻る。
        // undefined ならこの規則を使わない。
        if (!match || text === undefined) return undefined;
        return {
          type: 'del',
          raw: match[0],
          text,
          tokens: this.lexer.inlineTokens(text),
        };
      },
    },
  });
}

// ---------------------------------------------------------------------------
// Fast-path detection
// ---------------------------------------------------------------------------
// 解析を省ける入力の判定。

/**
 * Quick regex that matches any character that *could* start a markdown
 * construct. If this test fails we can skip parsing entirely.
 */
// Markdown の構文が始まり得る文字を探す簡単な正規表現。
// 一致しなければ解析全体を省ける。
const MD_SYNTAX_RE = /[#*`|[>\-_~]|\n\n|^\d+\. |\n\d+\. /;

export function hasMarkdownSyntax(content: string): boolean {
  return MD_SYNTAX_RE.test(content);
}

// ---------------------------------------------------------------------------
// Tokenization
// ---------------------------------------------------------------------------
// 字句解析。
// 【補足】ここからは Markdown 文字列をトークン列に変換する処理（ストリーミング向けの差分解析を含む）。

/**
 * Tokenize markdown content into a `marked` AST.
 */
// Markdown の内容を解析して marked の構文木にする。
export function lexMarkdown(content: string): Token[] {
  configureMarked();
  return marked.lexer(content);
}

/**
 * Incremental lexer state for a growing markdown response.
 *
 * Only complete top-level blocks are retained. The final non-space token is
 * always considered mutable because another chunk may change how marked
 * parses it (for example, an unfinished paragraph or fenced code block).
 */
// 追記されていく Markdown 応答の字句解析状態。
// 保持するのは完結した最上位ブロックだけ。
// 最後の空白以外のトークンは常に変更され得る。
// たとえば未完の段落やコードフェンスは、次のチャンクが来ると marked での解析結果が変わることがある。
export interface StreamingMarkdownLexerState {
  stablePrefix: string;
  stableTokens: Token[];
}

export function createStreamingMarkdownLexerState(): StreamingMarkdownLexerState {
  return {
    stablePrefix: '',
    stableTokens: [],
  };
}

/**
 * Tokenize an append-only markdown stream without repeatedly lexing completed
 * top-level blocks. The returned token sequence is consumed by the exact same
 * renderer as a normal full parse, so this optimization does not introduce a
 * separate streaming layout or delay incomplete text.
 */
// 追記型の Markdown ストリームで、完結済みの最上位ブロックを繰り返し解析せずにトークン化する。
// 返したトークン列は一括解析と同じ処理で描画するため、ストリーミング専用の配置を設けず、未完のテキストも待たずに表示できる。
export function lexStreamingMarkdown(
  content: string,
  state: StreamingMarkdownLexerState,
): Token[] {
  // Reference definitions can retroactively change links in earlier blocks,
  // so no prefix is truly stable once one appears. Preserve full-parse
  // semantics for this uncommon cross-block construct.
  // リンクの参照定義は前のブロック内のリンクにもさかのぼって影響する。
  // 参照定義が現れると確定した先頭部分はなくなるので、このまれなブロック間の構文では一括解析と同じ意味を保つ。
  if (/^ {0,3}\[[^\]]+\]:/m.test(content)) {
    state.stablePrefix = '';
    state.stableTokens = [];
    return lexMarkdown(content);
  }

  // A replacement, truncation, or edit invalidates the append-only cache.
  // テキストの置き換え、切り詰め、編集があれば、追記を前提とするキャッシュは無効になる。
  if (!content.startsWith(state.stablePrefix)) {
    state.stablePrefix = '';
    state.stableTokens = [];
  }

  // 【補足】差分解析の手順:
  // 1. 確定済み部分（stablePrefix）より後ろだけを marked で解析する。
  // 2. 末尾の space トークンを飛ばして「最後の内容トークン」を見つける。それはまだ伸びる可能性があるので確定しない。
  // 3. それより前のトークンを確定済みとして stableTokens に追加し、stablePrefix をその raw 長さ分だけ進める。
  // 4. 確定済みトークン + 未確定トークンを返す。
  // 例: "# 見出し\n\n本文の途中" → 見出しトークンは確定、"本文の途中" の段落は次回も再解析される。
  // 確定済みトークンは同じオブジェクトが毎回返るため、markdownChunks.ts の WeakMap キャッシュが効く。
  const boundary = state.stablePrefix.length;
  const suffixTokens = lexMarkdown(content.slice(boundary));

  // The final content token is still growing. Spaces after it remain in the
  // suffix as well, since a following chunk can make them block-significant.
  // 最後の内容トークンはまだ伸び得る。
  // その後ろの空白も、次のチャンクによってブロックの解釈に影響し得るため、再解析する末尾に残す。
  let lastContentIndex = suffixTokens.length - 1;
  while (
    lastContentIndex >= 0 &&
    suffixTokens[lastContentIndex]?.type === 'space'
  ) {
    lastContentIndex--;
  }

  let stableTokenCount = 0;
  let advance = 0;
  for (let index = 0; index < lastContentIndex; index++) {
    advance += suffixTokens[index]?.raw.length ?? 0;
    stableTokenCount++;
  }

  if (advance > 0) {
    state.stablePrefix = content.slice(0, boundary + advance);
    state.stableTokens.push(...suffixTokens.slice(0, stableTokenCount));
  }

  return [...state.stableTokens, ...suffixTokens.slice(stableTokenCount)];
}

// ---------------------------------------------------------------------------
// Fenced code helpers
// ---------------------------------------------------------------------------
// コードフェンスの補助処理。

const OPEN_FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Whether a fenced code token has its closing fence. marked also emits a
 * `code` token for a fence that is still streaming or was never closed; in
 * that case `raw` simply has no closing line.
 *
 * The closing line may be indented 0-3 spaces independently of the opener and
 * must use the opener's character, at least as many times (CommonMark).
 * Indented (non-fenced) code blocks are reported as not closed.
 */
// フェンスで囲むコードのトークンに閉じフェンスがあるかを判定する。
// marked は受信中や未閉鎖の場合にも code トークンを返すが、その raw には閉じる行がない。
// CommonMark に従い、閉じる行は開始行とは独立に空白 0～3 個で字下げでき、開始と同じ文字を同数以上使う必要がある。
// 字下げによるコードブロックは未閉鎖と判定する。
// 【補足】MarkdownDisplay.tsx は、閉じていないコードブロック（受信途中）のシンタックスハイライトや
// mermaid 図の描画を後回しにする判断などにこれを使う【推測】。
export function isFencedCodeClosed(token: Tokens.Code): boolean {
  const lines = token.raw.replace(/\n$/, '').split('\n');
  if (lines.length < 2) return false;
  const open = OPEN_FENCE_RE.exec(lines[0] ?? '');
  if (!open) return false;
  const fence = open[1] ?? '';
  const marker = fence[0] === '~' ? '~' : '`';
  const closeRe = new RegExp(`^ {0,3}\\${marker}{${fence.length},} *$`);
  return closeRe.test(lines[lines.length - 1] ?? '');
}

/**
 * Whether a code fence info string names mermaid. Only the first
 * whitespace-separated word counts, case-insensitively, so
 * `Mermaid title="x"` matches and `mermaid-js` does not.
 */
// コードフェンスの情報文字列で mermaid が指定されたかを判定する。
// 空白で区切った最初の語だけを大文字と小文字を区別せず比較する。
// 原文の Mermaid にタイトルを付けた例には一致し、mermaid-js には一致しない。
export function isMermaidLang(lang: string | null | undefined): boolean {
  return lang?.trim().split(/\s+/)[0]?.toLowerCase() === 'mermaid';
}

// ---------------------------------------------------------------------------
// Color helper
// ---------------------------------------------------------------------------
// 色を設定する補助処理。

/**
 * Apply a semantic color to text using ANSI escape codes, consistent with
 * the way Ink resolves color values.
 */
// Ink の色解決と整合するよう、ANSI エスケープコードで意味に応じた色をテキストに付ける。
// 【補足】テーマの色指定は '#rrggbb' 形式か色名（'red' など）。16 進なら chalk.hex、
// 既知の色名なら対応する chalk の関数、どちらでもなければ色を付けずにそのまま返す。
function applyColor(text: string, color: string | undefined): string {
  if (!color) return text;
  const resolved = resolveColor(color);
  if (!resolved) return text;

  if (resolved.startsWith('#')) {
    return chalk.hex(resolved)(text);
  }

  if (INK_SUPPORTED_NAMES.has(resolved)) {
    switch (resolved) {
      case 'black':
        return chalk.black(text);
      case 'red':
        return chalk.red(text);
      case 'green':
        return chalk.green(text);
      case 'yellow':
        return chalk.yellow(text);
      case 'blue':
        return chalk.blue(text);
      case 'magenta':
        return chalk.magenta(text);
      case 'cyan':
        return chalk.cyan(text);
      case 'white':
        return chalk.white(text);
      case 'gray':
      case 'grey':
      case 'blackbright':
        return chalk.blackBright(text);
      case 'redbright':
        return chalk.redBright(text);
      case 'greenbright':
        return chalk.greenBright(text);
      case 'yellowbright':
        return chalk.yellowBright(text);
      case 'bluebright':
        return chalk.blueBright(text);
      case 'magentabright':
        return chalk.magentaBright(text);
      case 'cyanbright':
        return chalk.cyanBright(text);
      case 'whitebright':
        return chalk.whiteBright(text);
      default:
        return text;
    }
  }

  return text;
}

// ---------------------------------------------------------------------------
// Token formatting
// ---------------------------------------------------------------------------
// トークンの整形。

/**
 * Recursively format a `marked` token into an ANSI-styled string.
 *
 * `code` and `table` tokens are intentionally no-ops here — they are
 * rendered as React/Ink components in `MarkdownDisplay`.
 */
// marked のトークンを再帰的に ANSI スタイル付きの文字列に整形する。
// code と table のトークンは MarkdownDisplay の React/Ink コンポーネントが描画するため、ここでは処理しない。
export function formatToken(
  token: Token,
  listDepth = 0,
  orderedListNumber: number | null = null,
  parent: Token | null = null,
  defaultColor?: string,
  codespanColor?: string,
): string {
  // Helper to colorize text with the default color when provided
  // 既定色を指定した場合に、その色をテキストに付ける補助処理。
  const colorText = (text: string): string =>
    defaultColor ? applyColor(text, defaultColor) : text;

  // Helper shorthand for recursive calls preserving defaultColor
  // defaultColor を保ったまま再帰呼び出しするための短縮形。
  const fmt = (
    t: Token,
    depth = 0,
    num: number | null = null,
    par: Token | null = null,
  ) => formatToken(t, depth, num, par, defaultColor, codespanColor);

  // 【補足】token.type で分岐し、子トークン（token.tokens）があれば fmt で再帰的に整形して連結する。
  // listDepth はリストのネストの深さ（インデント量）、orderedListNumber は番号付きリストの番号（無ければ null）、
  // parent は親トークン（リスト項目内のテキストに「- 」や「1. 」を付ける判定に使う）。
  switch (token.type) {
    // ----- Block-level tokens -----
    // ブロック単位のトークン。

    case 'blockquote': {
      const inner = (token.tokens ?? [])
        .map((t) => fmt(t, 0, null, null))
        .join('');
      const bar = chalk.dim(BLOCKQUOTE_BAR);
      return inner
        .split(EOL)
        .map((line) =>
          stripAnsi(line).trim() ? `${bar} ${chalk.italic(line)}` : line,
        )
        .join(EOL);
    }

    case 'code':
      // Handled as a React component in MarkdownDisplay.
      // Safety fallback only — should never be reached in normal flow.
      // MarkdownDisplay の React コンポーネントで処理する。
      // ここは予備の処理であり、通常の経路では到達しない。
      return token.text + EOL;

    case 'heading': {
      const content = (token.tokens ?? [])
        .map((t) => fmt(t, 0, null, null))
        .join('');
      switch (token.depth) {
        case 1:
        case 2:
          return chalk.bold(content) + EOL + EOL;
        case 3:
          return chalk.bold(content) + EOL + EOL;
        case 4:
          return (
            applyColor(chalk.italic(content), theme.text.secondary) + EOL + EOL
          );
        default:
          return chalk.bold(content) + EOL + EOL;
      }
    }

    case 'hr':
      return chalk.dim('---') + EOL;

    case 'list':
      return (token as Tokens.List).items
        .map((item: Tokens.ListItem, index: number) =>
          fmt(
            item,
            listDepth,
            (token as Tokens.List).ordered
              ? (((token as Tokens.List).start as number) || 1) + index
              : null,
            token,
          ),
        )
        .join('');

    case 'list_item':
      return (token.tokens ?? [])
        .map(
          (t) =>
            `${'  '.repeat(listDepth)}${fmt(
              t,
              listDepth + 1,
              orderedListNumber,
              token,
            )}`,
        )
        .join('');

    case 'paragraph':
      return (
        (token.tokens ?? []).map((t) => fmt(t, 0, null, null)).join('') + EOL
      );

    case 'table':
      // Handled as a React component in MarkdownDisplay.
      // MarkdownDisplay の React コンポーネントで処理する。
      return '';

    case 'space':
      return EOL;

    // ----- Inline tokens -----
    // インラインのトークン。

    case 'br':
      return EOL;

    case 'codespan':
      if (codespanColor) {
        return chalk.bold(applyColor(token.text, codespanColor));
      }
      return applyColor(token.text, theme.text.accent);

    case 'del':
      return chalk.strikethrough(
        (token.tokens ?? []).map((t) => fmt(t, 0, null, parent)).join(''),
      );

    case 'em':
      return chalk.italic(
        (token.tokens ?? []).map((t) => fmt(t, 0, null, parent)).join(''),
      );

    case 'strong':
      return chalk.bold(
        (token.tokens ?? []).map((t) => fmt(t, 0, null, parent)).join(''),
      );

    case 'link': {
      const linkText = (token.tokens ?? [])
        .map((t) => fmt(t, 0, null, token))
        .join('');
      const plainLinkText = stripAnsi(linkText);
      if (plainLinkText && plainLinkText !== token.href) {
        const coloredUrl = applyColor(token.href, theme.text.accent);
        return `${linkText} (${coloredUrl})`;
      }
      return applyColor(token.href, theme.text.accent);
    }

    case 'image':
      return token.href as string;

    case 'text': {
      if (parent?.type === 'list_item') {
        const prefix =
          orderedListNumber === null ? '- ' : `${orderedListNumber}. `;
        const content = token.tokens
          ? token.tokens
              .map((t) => fmt(t, listDepth, orderedListNumber, token))
              .join('')
          : colorText(token.text);
        return `${colorText(prefix)}${content}${EOL}`;
      }
      // text tokens may contain sub-tokens (e.g. inline formatting)
      // text トークンはインライン書式などの子トークンを含むことがある。
      if (token.tokens) {
        return token.tokens
          .map((t) => fmt(t, listDepth, orderedListNumber, parent))
          .join('');
      }
      return colorText(token.text);
    }

    case 'escape':
      return colorText(token.text);

    case 'def':
    case 'html':
      return '';

    default:
      return '';
  }
}

// ---------------------------------------------------------------------------
// Convenience entry point
// ---------------------------------------------------------------------------
// まとめて処理するための入口。

/**
 * Parse markdown content and return a fully formatted ANSI string.
 *
 * Code blocks and tables are rendered as plain text — use `lexMarkdown` +
 * per-token handling in a React component for full rendering.
 */
// Markdown の内容を解析し、書式を適用した ANSI 文字列を返す。
// コードブロックと表はプレーンテキストとして表示する。
// 完全な描画には lexMarkdown と React コンポーネント内でのトークン別処理を使う。
// 【注意: 実装との差異】上の説明では表もプレーンテキストとして表示するとあるが、formatToken の
// 'table' 分岐は空文字列を返すため、この関数では表の内容は出力されない（コードブロックは本文がそのまま出る）。
export function applyMarkdown(
  content: string,
  defaultColor?: string,
  codespanColor?: string,
): string {
  if (!hasMarkdownSyntax(content)) {
    return defaultColor ? applyColor(content, defaultColor) : content;
  }
  return lexMarkdown(content)
    .map((t) => formatToken(t, 0, null, null, defaultColor, codespanColor))
    .join('')
    .trimEnd();
}
