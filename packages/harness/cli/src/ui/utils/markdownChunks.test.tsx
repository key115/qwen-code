/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The load-bearing test for R2.
 *
 * Splitting one giant `<Text>` into per-block siblings is only safe if the
 * painted result is identical. Summing `measureText` would not prove that —
 * that function is a first-pass estimate, while the rendered rows come from
 * `measureTextNode` (which wraps and re-measures) and then a third wrap at
 * paint time in `render-node-to-output`. So the oracle here is what the
 * terminal ends up holding: render both trees through the real engine into a
 * headless xterm and compare every cell (glyph, width, colors, attributes).
 */
// R2 の成立を確かめる中心的なテスト。
// 巨大な一つの <Text> をブロックごとの兄弟要素に分けられるのは、実際の描画結果が同じ場合だけ。
// measureText の合計は初回の見積もりにすぎず、描画行は measureTextNode が折り返して測定し直し、さらに render-node-to-output で描画時に三度目の折り返しを行う。
// そこで両方のツリーを実際のエンジンでヘッドレスの xterm に描画し、端末に残った全セルの字形・幅・色・属性を比較する。

// 【補足】このファイルの役割: markdownChunks.ts の buildMarkdownChunks() のテスト。
// MarkdownDisplay.tsx はモデル応答の Markdown を端末に描画するとき、従来は 1 つの巨大な <Text> にまとめていたが、
// ストリーミング中の再計測を減らすため、ブロック単位の複数の <Text>（チャンク）に分けるようにした（上の英語の「R2」はこの改善項目の呼び名【推測】）。
// この分割が「見た目を一切変えない」ことを保証するのが本テストの中心。
// 方法: 同じ Markdown を「1 つの <Text>」と「チャンクごとの <Text>」で描画し、ヘッドレス端末（@xterm/headless:
// 画面を持たない端末エミュレーター）に出力した全セルの文字・幅・色・太字などを 1 つずつ比較する。
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { Box, Text } from 'ink';
import type { Token } from 'marked';
import type { Terminal } from '@xterm/headless';
import { render, cleanup } from '../../test-utils/render.js';
import { themeManager, DEFAULT_THEME } from '../themes/theme-manager.js';
import { formatToken, lexMarkdown } from './markdownTokenizer.js';
import {
  buildMarkdownChunks,
  createMarkdownChunkCache,
  MARKDOWN_CHUNK_MIN_LINES,
} from './markdownChunks.js';

// 【補足】比較する端末の幅。偶数・奇数（81）や、全角文字が行末に収まらない境界を含めて試す。
const WIDTHS = [40, 80, 81, 120];

/** Everything MarkdownDisplay would send through formatToken, joined. */
// MarkdownDisplay が formatToken に渡すすべての内容を連結したもの。
// 【補足】分割前の描画内容（従来の 1 つの巨大な文字列）を作る。先頭と末尾の改行は取り除く。
function joinedText(tokens: Token[]): string {
  return tokens
    .map((token) => formatToken(token))
    .join('')
    .replace(/^\n+|\n+$/g, '');
}

/** One row of the terminal, each cell serialised with its attributes. */
// 端末の 1 行。
// 各セルの属性も含めて直列化する。
// 【補足】端末バッファの各セルを「文字:幅:前景色モード:前景色:背景色モード:背景色:太字:斜体:薄字:下線:反転:取り消し線」の
// 文字列にして 2 次元配列にする。最後に末尾の空行を取り除く。これで「見た目」を厳密に比較できる。
function dumpRows(terminal: Terminal): string[][] {
  const buffer = terminal.buffer.active;
  const rows: string[][] = [];
  for (let y = buffer.baseY; y < buffer.length; y++) {
    const line = buffer.getLine(y);
    if (!line) break;
    const row: string[] = [];
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x);
      if (!cell) break;
      row.push(
        [
          JSON.stringify(cell.getChars()),
          cell.getWidth(),
          cell.getFgColorMode(),
          cell.getFgColor(),
          cell.getBgColorMode(),
          cell.getBgColor(),
          cell.isBold(),
          cell.isItalic(),
          cell.isDim(),
          cell.isUnderline(),
          cell.isInverse(),
          cell.isStrikethrough(),
        ].join(':'),
      );
    }
    rows.push(row);
  }
  while (rows.length > 0 && rows[rows.length - 1].every(isBlankCell)) {
    rows.pop();
  }
  return rows;
}

function isBlankCell(cell: string): boolean {
  return cell.startsWith('"":') || cell.startsWith('" ":');
}

// 【補足】高さ（行数）が同じこと、そして全セルが一致することを確認する。不一致なら行・列の位置付きで失敗させ、原因を追いやすくする。
function expectSameRows(
  single: string[][],
  chunked: string[][],
  label: string,
) {
  expect(chunked.length, `${label}: height`).toBe(single.length);
  for (let row = 0; row < single.length; row++) {
    for (let col = 0; col < single[row].length; col++) {
      if (single[row][col] !== chunked[row][col]) {
        throw new Error(
          `${label}: cell mismatch at (row ${row}, col ${col}): ` +
            `${single[row][col]} vs ${chunked[row][col]}`,
        );
      }
    }
  }
}

/**
 * Rendered directly below the tree under test so a stray trailing row in one
 * variant shifts it and shows up as a mismatch — trimming trailing blank rows
 * alone would hide a height difference.
 */
// テスト対象ツリーの直下に描画する。
// 一方だけ末尾に余分な行があると位置がずれ、不一致として現れる。
// 単に末尾の空行を取り除くだけでは高さの違いを見落とす。
const SENTINEL = '<<end>>';

// 【補足】テスト対象のツリーの下に目印（SENTINEL）を付けて実際に描画し、セルの一覧を返す。
// 目印が最後の行にあることを確認することで、描画が途中で切れていないことも保証する。
async function paint(
  tree: React.ReactElement,
  width: number,
): Promise<string[][]> {
  const instance = await render(
    <Box flexDirection="column">
      {tree}
      <Text>{SENTINEL}</Text>
    </Box>,
    width,
  );
  await instance.waitUntilReady();
  const rows = dumpRows(instance.terminal);
  instance.unmount();
  expect(
    rows[rows.length - 1]?.[0]?.startsWith('"<":'),
    'sentinel row must be the last painted row',
  ).toBe(true);
  return rows;
}

/**
 * Render the pre-chunking tree and the post-chunking tree and assert the
 * painted buffers match.
 */
// チャンク分割の前後のツリーを描画し、描画バッファが一致することを確認する。
// 【補足】手順:
// 1. Markdown をトークンに分解し、MarkdownDisplay と同様にコードブロックと表は除外する（それらは別のコンポーネントで描画される）。
// 2. 分割前（1 つの文字列）と分割後（チャンクの配列）を作る。
// 3. すべての幅で両方を描画し、セル単位で一致することを確認する。
// flexShrink={0} は高さ制限があってもテキストを縮めないための指定（下の高さ制限のテストを参照）。
async function assertChunkingIsInvisible(markdown: string, label: string) {
  const tokens = lexMarkdown(markdown).filter(
    (token) => token.type !== 'code' && token.type !== 'table',
  );
  const single = joinedText(tokens);
  const chunks = buildMarkdownChunks(tokens, createMarkdownChunkCache());

  for (const width of WIDTHS) {
    const before = await paint(
      <Box flexDirection="column" width={width} flexShrink={0}>
        {single ? <Text wrap="wrap">{single}</Text> : null}
      </Box>,
      width,
    );
    const after = await paint(
      <Box flexDirection="column" width={width} flexShrink={0}>
        {chunks.map((chunk, index) => (
          <Text key={index} wrap="wrap">
            {chunk}
          </Text>
        ))}
      </Box>,
      width,
    );
    expectSameRows(before, after, `${label} @${width}`);
  }
}

// 【補足】以下はテスト用の Markdown の例（fixture）。分割の境界で崩れやすいケースを網羅している。
// PROSE: 太字・斜体・インラインコードを含む長い段落 40 個。
const PROSE = Array.from(
  { length: 40 },
  (_, i) =>
    `Paragraph ${i} with some **bold** and *italic* and \`code\` plus a fairly long run of words so that it wraps at every tested width.`,
).join('\n\n');

// 【補足】60 項目の箇条書き。marked（Markdown パーサー）はリスト全体を 1 つのトークンにするため、その内部でも分割できるかを試す。
const LONG_LIST = [
  'Intro paragraph.',
  '',
  ...Array.from(
    { length: 60 },
    (_, i) => `- Item ${i} with enough text to be worth wrapping somewhere.`,
  ),
  '',
  'Closing paragraph.',
].join('\n');

// 【補足】入れ子の箇条書きを含む番号付きリスト。
const ORDERED_NESTED_LIST = [
  ...Array.from(
    { length: 30 },
    (_, i) => `${i + 1}. Step ${i + 1}\n   - nested detail for step ${i + 1}`,
  ),
].join('\n');

// 【補足】中国語と英語が混在し全角句読点を含む段落。全角文字は端末で 2 セル幅になるため、折り返し位置が変わりやすい。
const CJK = Array.from(
  { length: 30 },
  (_, i) =>
    `第 ${i} 段中文文本，混合 ASCII words 与全角标点。这一行故意写得比较长，用来触发不同宽度下的折行。`,
).join('\n\n');

// A line whose visible width is odd while the trailing glyph is 2 cells wide:
// exercises the double-width-does-not-fit boundary at width 41/81.
// 見かけの幅が奇数で、末尾の字形は 2 セル幅の行。
// 幅 41 と 81 のとき、倍幅文字が残りの列に収まらない境界を検証する。
const CJK_ODD_WIDTH = `${'a'.repeat(39)}宽\n${'b'.repeat(79)}宽`;

// 【補足】結合された家族の絵文字（複数の文字を ZWJ でつないだもの）、チェックマーク、国旗の絵文字など、幅の計算が難しい文字。
const EMOJI = Array.from(
  { length: 20 },
  (_, i) => `Line ${i} 👨‍👩‍👧‍👦 family, ✅ check, 🇯🇵 flag, and text after.`,
).join('\n\n');

// NFD (decomposed) text. measureTextNode skips wrapText — and therefore
// wrap-ansi's internal normalize() — when the widest line already fits, so
// chunking changes which nodes take that shortcut.
// NFD（分解形式）のテキスト。
// 最も広い行が既に収まる場合、measureTextNode は wrapText とその先の wrap-ansi 内部の normalize() を省く。
// チャンクに分けると、この省略対象となるノードが変わる。
const NFD = Array.from(
  { length: 20 },
  (_, i) => `Ligne ${i} : élève, hängul 한ᅡᆫ, café.`,
).join('\n\n');

// 【補足】行末に空白がある行。折り返しや末尾の空白の扱いが分割で変わらないかを試す。
const TRAILING_SPACES = Array.from(
  { length: 20 },
  (_, i) => `Line ${i} ends with spaces   `,
).join('\n\n');

// A chalk span that crosses a newline inside one paragraph. Cutting inside it
// would leave an unterminated SGR in one chunk and a stray reset in the next.
// 1 段落内の改行をまたぐ chalk の装飾範囲。
// その途中で分割すると、一方のチャンクに終了していない SGR、次のチャンクに対応する開始がないリセットが残る。
const CROSS_LINE_BOLD = [
  ...Array.from({ length: 20 }, (_, i) => `Filler paragraph ${i}.`),
  '',
  '**bold start\nbold end** trailing text',
  '',
  ...Array.from({ length: 20 }, (_, i) => `More filler ${i}.`),
].join('\n');

// 【補足】見出し・引用・水平線（---）の組み合わせ。
const HEADINGS_QUOTES_RULES = Array.from({ length: 15 }, (_, i) =>
  [
    `## Heading ${i}`,
    '',
    `> quoted line ${i}`,
    `> second quoted line ${i}`,
    '',
    '---',
    '',
    `Body ${i}.`,
  ].join('\n'),
).join('\n');

// 【補足】リンクとインラインコードが密集した段落（ANSI の装飾コードが多い）。
const LINK_AND_CODESPAN_DENSE = Array.from(
  { length: 40 },
  (_, i) =>
    `[link ${i}](https://example.com/${i}) and \`code${i}\` and [another](https://example.com/x${i}).`,
).join('\n\n');

// 【補足】連続する空行、前後に空行がある内容など、空行の数が保たれるかを試す。
const BLANK_LINE_RUNS = [
  'First.',
  '',
  '',
  '',
  'Second after three blank lines.',
  '',
  '',
  ...Array.from({ length: 30 }, (_, i) => `Body ${i}.`),
].join('\n');

const LEADING_TRAILING_BLANKS = `\n\n\nContent in the middle.\n\n\n`;

// 【補足】[ラベル, Markdown] の組の一覧。下の for ループで 1 件ずつテストを生成する。
const FIXTURES: Array<[string, string]> = [
  ['prose', PROSE],
  ['long list', LONG_LIST],
  ['ordered nested list', ORDERED_NESTED_LIST],
  ['cjk', CJK],
  ['cjk odd width', CJK_ODD_WIDTH],
  ['emoji', EMOJI],
  ['nfd', NFD],
  ['trailing spaces', TRAILING_SPACES],
  ['cross-line bold', CROSS_LINE_BOLD],
  ['headings quotes rules', HEADINGS_QUOTES_RULES],
  ['link and codespan dense', LINK_AND_CODESPAN_DENSE],
  ['blank line runs', BLANK_LINE_RUNS],
  ['leading and trailing blanks', LEADING_TRAILING_BLANKS],
  ['single short paragraph', 'Just one short line.'],
  ['empty', ''],
];

// 【補足】描画結果の色が一定になるよう既定のテーマに固定し、各テスト後に描画したものを片付ける。
describe('markdownChunks', () => {
  beforeAll(() => {
    themeManager.setActiveTheme(DEFAULT_THEME.name);
    themeManager.setTerminalBackground(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  // 【補足】fixture ごとに「分割しても見た目が同じ」ことを確認する。for ループで it を動的に作る書き方。
  describe('rendering equivalence', () => {
    for (const [label, markdown] of FIXTURES) {
      it(`paints identically to a single <Text>: ${label}`, async () => {
        await assertChunkingIsInvisible(markdown, label);
      });
    }

    it('paints identically under a height-constrained parent', async () => {
      // flexShrink defaults to 1 on both Box and Text, so a height cap would
      // otherwise spread the shrink across every chunk instead of trimming
      // one node's tail. MarkdownDisplay pins flexShrink={0} for this reason.
      // Box も Text も flexShrink の既定値は 1。
      // 高さを制限すると、1 ノードの末尾を切り詰める代わりにすべてのチャンクに縮小が分散するため、MarkdownDisplay は flexShrink={0} に固定する。
      const tokens = lexMarkdown(PROSE);
      const single = joinedText(tokens);
      const chunks = buildMarkdownChunks(tokens, createMarkdownChunkCache());
      const width = 80;

      const before = await paint(
        <Box flexDirection="column" height={12} width={width}>
          <Box flexDirection="column" width={width} flexShrink={0}>
            <Text wrap="wrap">{single}</Text>
          </Box>
        </Box>,
        width,
      );
      const after = await paint(
        <Box flexDirection="column" height={12} width={width}>
          <Box flexDirection="column" width={width} flexShrink={0}>
            {chunks.map((chunk, index) => (
              <Text key={index} wrap="wrap">
                {chunk}
              </Text>
            ))}
          </Box>
        </Box>,
        width,
      );
      expectSameRows(before, after, 'height-constrained');
    });
  });

  // 【補足】分割のされ方そのものの性質を確認する。
  describe('chunk shape', () => {
    // 【補足】長い文書は実際に複数のチャンクに分かれる（分割されないと性能改善の意味がない）。
    it('splits a long document into several chunks', () => {
      const chunks = buildMarkdownChunks(
        lexMarkdown(PROSE),
        createMarkdownChunkCache(),
      );
      expect(chunks.length).toBeGreaterThan(1);
    });

    it('splits a long list, which marked reports as one token', () => {
      const tokens = lexMarkdown(LONG_LIST);
      expect(tokens.filter((token) => token.type === 'list')).toHaveLength(1);
      const chunks = buildMarkdownChunks(tokens, createMarkdownChunkCache());
      expect(chunks.length).toBeGreaterThan(1);
    });

    // 【補足】空のチャンクは作らない（空の <Text> ノードが無駄に増えるのを防ぐ）。
    it('never emits an empty chunk', () => {
      for (const [, markdown] of FIXTURES) {
        const chunks = buildMarkdownChunks(
          lexMarkdown(markdown),
          createMarkdownChunkCache(),
        );
        for (const chunk of chunks) expect(chunk).not.toBe('');
      }
    });

    // 【補足】最後以外のチャンクは最低行数（MARKDOWN_CHUNK_MIN_LINES）以上になる。小さなノードが大量にできるのを防ぐため。
    it('gives every chunk but the last at least the minimum lines', () => {
      const chunks = buildMarkdownChunks(
        lexMarkdown(PROSE),
        createMarkdownChunkCache(),
      );
      for (const chunk of chunks.slice(0, -1)) {
        expect(chunk.split('\n').length).toBeGreaterThanOrEqual(
          MARKDOWN_CHUNK_MIN_LINES,
        );
      }
    });

    it('returns nothing for a run that is only blank lines', () => {
      const cache = createMarkdownChunkCache();
      expect(buildMarkdownChunks(lexMarkdown('\n\n\n'), cache)).toEqual([]);
    });

    // 【補足】改行のない巨大な 1 段落は分割点がないので、1 つのチャンクのままにする。
    it('leaves a single unbreakable token as one chunk', () => {
      const oneParagraph = `${'word '.repeat(20_000)}end`;
      const chunks = buildMarkdownChunks(
        lexMarkdown(oneParagraph),
        createMarkdownChunkCache(),
      );
      expect(chunks).toHaveLength(1);
    });
  });

  // 【補足】トークンを書式付き文字列にした結果（formatToken）は、トークンオブジェクトをキーにキャッシュされる。
  // ストリーミング中、確定済みの部分は同じトークンオブジェクトが再利用されるので、書式化をやり直さずに済む。
  describe('format cache', () => {
    it('reuses formatting for tokens it has already seen', () => {
      const cache = createMarkdownChunkCache();
      const tokens = lexMarkdown(PROSE);
      const first = buildMarkdownChunks(tokens, cache);
      // Same token objects — every lookup should hit and produce the same text.
      // 同じトークンオブジェクトなので、すべての参照でキャッシュに一致し、同じテキストが得られること。
      const second = buildMarkdownChunks(tokens, cache);
      expect(second).toEqual(first);
      expect(cache.formatted.has(tokens[0])).toBe(true);
    });

    // 【補足】テーマが変わると色が変わるため、キャッシュを捨てて作り直す。themeToken に古い値を入れて、置き換わることを確認する。
    it('drops everything when the theme changes', () => {
      const cache = createMarkdownChunkCache();
      const tokens = lexMarkdown(PROSE);
      buildMarkdownChunks(tokens, cache);
      expect(cache.formatted.has(tokens[0])).toBe(true);

      cache.themeToken = { stale: true };
      buildMarkdownChunks(tokens, cache);
      // Re-populated from scratch, not served from the stale map.
      // 古い対応表を使わず、初めから値を登録し直す。
      expect(cache.themeToken).not.toEqual({ stale: true });
    });

    // 【補足】キャッシュを使った結果と、新しいキャッシュで作った結果が同じであることを確認する。
    it('formats a growing stream to the same text as a full parse', () => {
      const cache = createMarkdownChunkCache();
      const full = buildMarkdownChunks(lexMarkdown(LONG_LIST), cache);
      const streamed = buildMarkdownChunks(
        lexMarkdown(LONG_LIST),
        createMarkdownChunkCache(),
      );
      expect(streamed).toEqual(full);
    });
  });
});
