/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: markdownTokenizer.ts のテスト。モデル応答の Markdown を marked ライブラリでトークンに分解し、
// chalk（端末の文字色・装飾を付けるライブラリ）で ANSI エスケープシーケンス付きの文字列に変換する処理を検証する。
// 主に MarkdownDisplay.tsx や InlineMarkdownRenderer.tsx から使われる。期待値も chalk で同じ装飾を組み立てて比較する。
import { describe, it, expect, beforeAll, vi } from 'vitest';
import chalk from 'chalk';
import { marked, type Tokens } from 'marked';

// Mock the theme to use explicit colors instead of empty strings from the default theme.
// 既定テーマの空文字列の代わりに明示的な色を使うよう、テーマをモックにする。
// 【補足】vi.mock は import より前に巻き上げられるので、下の import { theme } はこのモックの値を受け取る。
vi.mock('../semantic-colors.js', () => ({
  theme: {
    text: {
      primary: 'white',
      accent: 'cyan',
      link: 'blue',
      secondary: 'gray',
    },
    ui: {
      focus: 'green',
    },
  },
}));

import { theme } from '../semantic-colors.js';
import { resolveColor, INK_NAME_TO_HEX_MAP } from '../themes/color-utils.js';
import { themeManager, DEFAULT_THEME } from '../themes/theme-manager.js';
import {
  applyMarkdown,
  createStreamingMarkdownLexerState,
  hasMarkdownSyntax,
  lexMarkdown,
  lexStreamingMarkdown,
  formatToken,
  isFencedCodeClosed,
  isMermaidLang,
} from './markdownTokenizer.js';

describe('markdownTokenizer', () => {
  beforeAll(() => {
    themeManager.setActiveTheme(DEFAULT_THEME.name);
    themeManager.setTerminalBackground(undefined);
  });

  /**
   * Helper to replicate the colorization logic for expected values.
   */
  // 期待値のために配色処理を再現する補助関数。
  // 【補足】色名を実際の装飾に変換する本体側の処理（color-utils.ts の resolveColor など）と同じ手順で期待値を作る。
  // 16 進カラー（#xxxxxx）や名前から 16 進に変換できる色は chalk.hex、それ以外は基本 8 色の chalk 関数を使う。
  const expectedColorize = (str: string, color: string) => {
    const resolved = resolveColor(color);
    if (!resolved) return str;
    if (resolved.startsWith('#')) return chalk.hex(resolved)(str);
    const mappedHex = INK_NAME_TO_HEX_MAP[resolved];
    if (mappedHex) return chalk.hex(mappedHex)(str);

    switch (resolved) {
      case 'black':
        return chalk.black(str);
      case 'red':
        return chalk.red(str);
      case 'green':
        return chalk.green(str);
      case 'yellow':
        return chalk.yellow(str);
      case 'blue':
        return chalk.blue(str);
      case 'magenta':
        return chalk.magenta(str);
      case 'cyan':
        return chalk.cyan(str);
      case 'white':
        return chalk.white(str);
      case 'gray':
      case 'grey':
        return chalk.gray(str);
      default:
        return str;
    }
  };

  const primary = (str: string) => expectedColorize(str, theme.text.primary);
  const accent = (str: string) => expectedColorize(str, theme.text.accent);
  const link = (str: string) => expectedColorize(str, theme.text.link);

  // 【補足】"redbright" などの明るい基本色は、chalk の色レベル（1: 16 色、2: 256 色、3: TrueColor）に関係なく、
  // 端末のパレット番号（SGR 90〜97）のまま出力することを確認する。16 進の色に変換すると、
  // ユーザーが端末側で設定した配色（テーマ）が反映されなくなるため。try/finally で chalk.level を必ず元に戻す。
  it.each([
    ['blackbright', 90],
    ['redbright', 91],
    ['greenbright', 92],
    ['yellowbright', 93],
    ['bluebright', 94],
    ['magentabright', 95],
    ['cyanbright', 96],
    ['whitebright', 97],
  ] as const)('preserves the terminal palette slot for %s', (color, sgr) => {
    const previousLevel = chalk.level;
    try {
      for (const level of [1, 2, 3] as const) {
        chalk.level = level;
        expect(applyMarkdown('sample', color)).toBe(
          `\x1b[${sgr}msample\x1b[39m`,
        );
      }
    } finally {
      chalk.level = previousLevel;
    }
  });

  // 【補足】Markdown の記号を含むかの簡易判定。含まなければ applyMarkdown が解析を省略して高速化する。
  describe('hasMarkdownSyntax', () => {
    it('returns false for plain text', () => {
      expect(hasMarkdownSyntax('Hello world')).toBe(false);
    });

    it('returns true for text with markdown markers', () => {
      expect(hasMarkdownSyntax('**bold**')).toBe(true);
      expect(hasMarkdownSyntax('`code`')).toBe(true);
      expect(hasMarkdownSyntax('# heading')).toBe(true);
    });
  });

  // 【補足】1 行の中の装飾（太字・斜体・取り消し線・インラインコード・リンク）を ANSI 付き文字列にする関数のテスト。
  // 第 2 引数は既定の文字色、第 3 引数はインラインコード用の色。
  describe('applyMarkdown (inline formatting)', () => {
    it('should return plain text with default color', () => {
      const input = 'Hello world';
      const output = applyMarkdown(input, theme.text.primary);
      expect(output).toBe(primary(input));
    });

    it('should return plain text without color when no defaultColor', () => {
      const input = 'Hello world';
      const output = applyMarkdown(input);
      expect(output).toBe(input);
    });

    it('should handle bold text', () => {
      const input = 'This is **bold** text';
      const output = applyMarkdown(input, theme.text.primary);
      expect(output).toBe(
        `${primary('This is ')}${chalk.bold(primary('bold'))}${primary(' text')}`,
      );
    });

    it('should handle italic text with *', () => {
      const input = 'This is *italic* text';
      const output = applyMarkdown(input, theme.text.primary);
      expect(output).toBe(
        `${primary('This is ')}${chalk.italic(primary('italic'))}${primary(' text')}`,
      );
    });

    it('should handle italic text with _', () => {
      const input = 'This is _italic_ text';
      const output = applyMarkdown(input, theme.text.primary);
      expect(output).toBe(
        `${primary('This is ')}${chalk.italic(primary('italic'))}${primary(' text')}`,
      );
    });

    // skip: 现存失败
    // 【補足】上の中国語コメントは「現在失敗しているためスキップ」の意味。*** による太字かつ斜体は現状未対応。
    it.skip('should handle bold italic text with ***', () => {
      const input = 'This is ***bold italic*** text';
      const output = applyMarkdown(input, theme.text.primary);
      expect(output).toBe(
        `${primary('This is ')}${chalk.bold(chalk.italic(primary('bold italic')))}${primary(' text')}`,
      );
    });

    it('should handle strikethrough text', () => {
      const input = 'This is ~~strikethrough~~ text';
      const output = applyMarkdown(input, theme.text.primary);
      expect(output).toBe(
        `${primary('This is ')}${chalk.strikethrough(primary('strikethrough'))}${primary(' text')}`,
      );
    });

    // 【補足】チルダ 1 つ（~）は取り消し線として扱わない。時刻や数値の範囲（"3~5 seconds"）が誤って取り消し線になるのを防ぐ。
    it.each([
      '~ordinary text~',
      '03:23~03:25:26, 0~4',
      '3~5 seconds, 2~3 retries',
    ])('preserves single tildes in %s', (input) => {
      expect(applyMarkdown(input)).toBe(input);
    });

    // 【補足】実際に報告された応答（中国語で「センサー 1 と 29 は最大 90~94°C」）の再現。
    // 範囲を表す ~ が取り消し線（del トークン）にならず、太字は正しく適用されることを、出力とトークンの両方で確認する。
    // marked.walkTokens はトークンの木を再帰的にたどる関数。
    it('preserves ranges and bold formatting from the reported response', () => {
      const input = 'level 4~5，传感器 1 和 29 高达 **90~94°C**';
      expect(applyMarkdown(input)).toBe(
        `level 4~5，传感器 1 和 29 高达 ${chalk.bold('90~94°C')}`,
      );
      const tokens = lexMarkdown(input);
      const deleted: string[] = [];
      marked.walkTokens(tokens, (token) => {
        if (token.type === 'del') deleted.push(token.raw);
      });
      expect(deleted).toEqual([]);
      expect((tokens[0] as Tokens.Paragraph).tokens).toContainEqual(
        expect.objectContaining({ type: 'strong', text: '90~94°C' }),
      );
    });

    // 【補足】チルダ 2 つ（~~）の明示的な取り消し線の中では、太字の入れ子や内部の ~ が保たれる。
    it('preserves nested formatting and internal tildes in explicit strikethrough', () => {
      expect(applyMarkdown('~~**3~5** seconds~~')).toBe(
        chalk.strikethrough(`${chalk.bold('3~5')} seconds`),
      );
    });

    // 【補足】インラインコードの中では装飾記号を解釈せず、そのまま表示する。
    it('keeps tilde syntax literal in inline code', () => {
      expect(applyMarkdown('`~range~ ~~literal~~`')).toBe(
        accent('~range~ ~~literal~~'),
      );
    });

    // 【補足】表のセル内でも範囲の ~ が取り消し線にならない。
    it('preserves multiple ranges within a table cell', () => {
      const [table] = lexMarkdown(
        '| Time | Count |\n|---|---|\n|03:23~03:25:26|0~4, then 5~8|',
      ) as Tokens.Table[];
      expect(table.rows[0]?.[1]?.tokens).toEqual([
        expect.objectContaining({ type: 'text', text: '0~4, then 5~8' }),
      ]);
    });

    it('should handle inline code', () => {
      const input = 'This is `code` text';
      const output = applyMarkdown(input, theme.text.primary);
      expect(output).toBe(
        `${primary('This is ')}${accent('code')}${primary(' text')}`,
      );
    });

    // skip: 现存失败
    // 【補足】上の中国語コメントは「現在失敗しているためスキップ」の意味。リンクを「テキスト (URL)」の形で出す期待値は現状と一致しない。
    it.skip('should handle links', () => {
      const input = 'Check [this link](https://example.com)';
      const output = applyMarkdown(input, theme.text.primary);
      expect(output).toBe(
        `${primary('Check ')}${primary('this link')} (${link('https://example.com')})`,
      );
    });

    it('should respect custom default color', () => {
      const customColor = 'cyan';
      const input = 'Hello **world**';
      const output = applyMarkdown(input, customColor);
      const cyan = (str: string) => expectedColorize(str, 'cyan');
      expect(output).toBe(`${cyan('Hello ')}${chalk.bold(cyan('world'))}`);
    });

    it('should handle nested formatting in bold/italic', () => {
      const input = '**Bold with *italic* inside**';
      const output = applyMarkdown(input, theme.text.primary);
      expect(output).toBe(
        chalk.bold(
          `${primary('Bold with ')}${chalk.italic(primary('italic'))}${primary(
            ' inside',
          )}`,
        ),
      );
    });

    it('should handle hex colors as default', () => {
      const hexColor = '#ff00ff';
      const input = 'Hello **world**';
      const output = applyMarkdown(input, hexColor);
      const magenta = (str: string) => chalk.hex('#ff00ff')(str);
      expect(output).toBe(
        `${magenta('Hello ')}${chalk.bold(magenta('world'))}`,
      );
    });

    it('should override default color with accent color for code', () => {
      const input = 'Code: `const x = 1`';
      const output = applyMarkdown(input, 'green');
      const green = (str: string) => expectedColorize(str, 'green');
      expect(output).toBe(`${green('Code: ')}${accent('const x = 1')}`);
    });

    // 【補足】インラインコード用の色を指定すると、アクセント色ではなく、その色の太字で表示される。
    it('should use codespanColor for inline code when provided', () => {
      const input = 'Code: `const x = 1`';
      const output = applyMarkdown(input, 'green', 'green');
      const green = (str: string) => expectedColorize(str, 'green');
      expect(output).toBe(
        `${green('Code: ')}${chalk.bold(green('const x = 1'))}`,
      );
    });

    it('should still use accent for code when codespanColor is undefined', () => {
      const input = 'Code: `const x = 1`';
      const output = applyMarkdown(input);
      expect(output).toBe(`Code: ${accent('const x = 1')}`);
    });

    it('should handle nested formatting with color overrides', () => {
      const input = '**Bold with `code` inside**';
      const output = applyMarkdown(input, theme.text.primary);
      expect(output).toBe(
        chalk.bold(
          `${primary('Bold with ')}${accent('code')}${primary(' inside')}`,
        ),
      );
    });
  });

  describe('lexMarkdown', () => {
    it('should return tokens for markdown content', () => {
      const tokens = lexMarkdown('# Hello\n\nWorld');
      expect(tokens.length).toBeGreaterThan(0);
      expect(tokens[0].type).toBe('heading');
    });
  });

  // 【補足】ストリーミング中は応答テキストが少しずつ伸びるため、毎回全体を解析し直すと重い。
  // lexStreamingMarkdown は確定済みのブロック（stablePrefix / stableTokens）の解析結果を再利用し、
  // 末尾の未確定部分だけを解析し直す。どの時点でも全体解析（lexMarkdown）と同じ結果になることが条件。
  describe('lexStreamingMarkdown', () => {
    // 【補足】文字列を細切れのチャンクで少しずつ追加し、毎回全体解析と一致すること、最後には確定済みの部分がキャッシュされていることを確認する。
    it('matches a full parse after every chunk while retaining stable blocks', () => {
      const chunks = [
        'H',
        'ello',
        '\n\n',
        '## Tit',
        'le',
        '\n\n',
        '- first',
        '\n- sec',
        'ond',
        '\n\n```ts\nconst value =',
        ' 1;',
        '\n```',
      ];
      const state = createStreamingMarkdownLexerState();
      let text = '';

      for (const chunk of chunks) {
        text += chunk;
        expect(lexStreamingMarkdown(text, state)).toEqual([
          ...lexMarkdown(text),
        ]);
      }

      expect(state.stablePrefix).toContain('Hello');
      expect(state.stableTokens.length).toBeGreaterThan(0);
    });

    // 【補足】テキストが追記ではなく別の内容に置き換わった場合（先頭が一致しない）は、キャッシュを捨てて解析し直す。
    it('resets the stable cache when streamed text is replaced', () => {
      const state = createStreamingMarkdownLexerState();
      lexStreamingMarkdown('First paragraph.\n\nSecond', state);

      const replacement = '# Replacement';
      expect(lexStreamingMarkdown(replacement, state)).toEqual([
        ...lexMarkdown(replacement),
      ]);
      expect(state.stablePrefix).toBe('');
      expect(state.stableTokens).toEqual([]);
    });

    // 【補足】Markdown の参照リンク（[Qwen][cli] と、後ろで定義する [cli]: URL）は、後から来た定義が前のブロックの解析結果を変える。
    // このような場合はキャッシュを使わず全体を解析し直すことを確認する。
    it('falls back to a full parse for cross-block reference definitions', () => {
      const state = createStreamingMarkdownLexerState();
      lexStreamingMarkdown('First paragraph.\n\n[Qwen][cli]', state);

      const text =
        'First paragraph.\n\n[Qwen][cli]\n\n[cli]: https://example.com';
      expect(lexStreamingMarkdown(text, state)).toEqual(lexMarkdown(text));
      expect(state.stablePrefix).toBe('');
      expect(state.stableTokens).toEqual([]);
    });
  });

  // 【補足】見出し・水平線・箇条書き・引用などのブロック単位のトークンを、端末表示用の文字列にする関数のテスト。
  // 引用は先頭に縦線（│）を付けて表示する。
  describe('formatToken (block-level)', () => {
    it('should format headings with correct styles', () => {
      const tokens = lexMarkdown('# H1\n## H2\n### H3');
      // Each heading should end with double newline
      // 各見出しの末尾に改行が二つあること。
      for (const token of tokens) {
        if (token.type === 'heading') {
          const result = formatToken(token);
          expect(result).toContain('\n\n');
        }
      }
    });

    it('should format horizontal rules', () => {
      const tokens = lexMarkdown('---');
      const hrToken = tokens.find((t) => t.type === 'hr');
      expect(hrToken).toBeDefined();
      if (hrToken) {
        const result = formatToken(hrToken);
        expect(result).toContain('---');
      }
    });

    it('should format unordered lists', () => {
      const tokens = lexMarkdown('- item A\n- item B');
      const listToken = tokens.find((t) => t.type === 'list');
      expect(listToken).toBeDefined();
      if (listToken) {
        const result = formatToken(listToken);
        expect(result).toContain('- item A');
        expect(result).toContain('- item B');
      }
    });

    it('should format ordered lists', () => {
      const tokens = lexMarkdown('1. First\n2. Second');
      const listToken = tokens.find((t) => t.type === 'list');
      expect(listToken).toBeDefined();
      if (listToken) {
        const result = formatToken(listToken);
        expect(result).toContain('1. First');
        expect(result).toContain('2. Second');
      }
    });

    it('should format blockquotes with bar prefix', () => {
      const tokens = lexMarkdown('> quoted text');
      const bqToken = tokens.find((t) => t.type === 'blockquote');
      expect(bqToken).toBeDefined();
      if (bqToken) {
        const result = formatToken(bqToken);
        expect(result).toContain('│');
        expect(result).toContain('quoted text');
      }
    });
  });

  // 【補足】コードブロック（``` や ~~~ で囲む）がもう閉じられているかの判定。ストリーミング中で閉じていない Mermaid の図などを
  // まだ図として描画しない判断に使われる（MarkdownDisplay.tsx）。CommonMark の規則どおり、閉じる記号は開始と同じ文字で同じ長さ以上、
  // インデントは 3 文字まで、末尾の空白や CRLF の改行は許される。インデントによるコードブロックは対象外（false）。
  describe('isFencedCodeClosed', () => {
    const codeToken = (markdown: string): Tokens.Code => {
      const token = lexMarkdown(markdown).find((t) => t.type === 'code');
      if (!token)
        throw new Error(`no code token in ${JSON.stringify(markdown)}`);
      return token as Tokens.Code;
    };

    it.each([
      ['closed backtick fence', '```mermaid\ngraph TD\n```', true],
      ['closed tilde fence', '~~~mermaid\ngraph TD\n~~~', true],
      ['longer closing fence', '```mermaid\ngraph TD\n`````', true],
      [
        'opener and closer indented 3 spaces, trailing spaces',
        '   ```mermaid\ngraph TD\n   ```   \n',
        true,
      ],
      [
        'unindented opener, closer indented 3',
        '```mermaid\ngraph TD\n   ```',
        true,
      ],
      ['CRLF line endings', '```mermaid\r\ngraph TD\r\n```\r\n', true],
      ['unclosed fence', '```mermaid\ngraph TD\nA-->B\n', false],
      ['opener only', '```mermaid', false],
      ['shorter closing fence', '````mermaid\ngraph TD\n```', false],
      ['closer of the other character', '```mermaid\ngraph TD\n~~~', false],
      ['indented code block', 'para\n\n    graph TD\n    A-->B', false],
    ])('%s', (_name, markdown, expected) => {
      expect(isFencedCodeClosed(codeToken(markdown))).toBe(expected);
    });
  });

  // 【補足】コードブロックの言語指定が Mermaid かの判定。大文字・小文字や前後の空白、後ろに続く属性は許すが、
  // "mermaid-js" のような別名は対象外。null / undefined（言語指定なし）も false。テスト名の %j は値を JSON 形式で埋め込む。
  describe('isMermaidLang', () => {
    it.each([
      ['mermaid', true],
      ['Mermaid title="x"', true],
      ['MERMAID', true],
      ['mermaid\tfoo', true],
      [' mermaid ', true],
      ['mermaid-js', false],
      ['js', false],
      ['', false],
      [null, false],
      [undefined, false],
    ])('%j -> %s', (lang, expected) => {
      expect(isMermaidLang(lang)).toBe(expected);
    });
  });
});
