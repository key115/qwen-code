// 【補足】このファイルの役割: ./markdown-chunks.ts の splitMarkdown() の単体テスト。splitMarkdown は長い Markdown を
// チャットの 1 メッセージ上限に収まる複数チャンクへ「情報を失わずに」分割する関数で、
// packages/channels/dingtalk/src/markdown.ts（UTF-16 単位）や packages/channels/wecom/src/WeComAdapter.ts
// （UTF-8 バイト単位）から呼ばれる。テストの基本方針は次のとおり:
//   1. 各チャンクを remark（Markdown パーサー）で再解析し、リンク・表の行・コードブロックが元文書と一致するか確認する
//      （単なる文字列比較ではなく「表示したときに壊れていないか」を構文木で検証する）。
//   2. すべてのチャンクがハード上限（maxLength）以下で、壊れた UTF-16（孤立サロゲート）を含まないことを確認する。
//   3. 構造を保てない巨大要素は「original text follows in parts」の注意書き付き ```text ブロックに入れて原文を
//      そのまま送る最終手段（フォールバック）になるため、その場合はコードブロックの中身を連結すると原文に戻ることを確認する。
//   4. 予算の境界値付近で、チャンク数や総出力量が爆発しない（入力サイズに比例する範囲に収まる）ことを確認する。
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { Nodes } from 'mdast';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { splitMarkdown } from './markdown-chunks.js';

// 【補足】検証用のパーサー（GFM＝表などの拡張付き）と、検索結果風の合成 Markdown フィクスチャ
// （./fixtures/synthetic-knowledge-search.md、引用リンク 12 個・表の行 6 行を含む）。
// 以下のヘルパーは、テキストを解析して構文木の全ノードを列挙し（nodes）、そこからリンク URL（links）、
// コードブロック（code）、表のデータ行を「セル|セル」形式の文字列にしたもの（rows、見出し行を除く）を取り出す。
const parser = unified().use(remarkParse).use(remarkGfm);
const fixture = readFileSync(
  new URL('./fixtures/synthetic-knowledge-search.md', import.meta.url),
  'utf8',
);
function nodes(text: string): Nodes[] {
  const result: Nodes[] = [];
  const visit = (node: Nodes) => {
    result.push(node);
    if ('children' in node) node.children.forEach(visit);
  };
  visit(parser.parse(text));
  return result;
}
const links = (text: string) =>
  nodes(text).flatMap((node) => (node.type === 'link' ? [node.url] : []));
const code = (text: string) =>
  nodes(text).flatMap((node) => (node.type === 'code' ? [node] : []));
const rows = (text: string) =>
  nodes(text).flatMap((node) =>
    node.type === 'table'
      ? node.children
          .slice(1)
          .map((row) =>
            row.children
              .map((cell) =>
                cell.children
                  .map((child) => ('value' in child ? child.value : ''))
                  .join(''),
              )
              .join('|'),
          )
      : [],
  );

// 【補足】同じテスト群をサイズの数え方 2 種（utf16 = string.length、utf8 = バイト数）で繰り返し実行する。
// 既定の予算は目標 3800・ハード上限 20,000。split() ヘルパーは分割結果の全チャンクについて
// 「ハード上限以下」「isWellFormed（孤立サロゲートなし）」を毎回確認してから返す。
describe.each(['utf16', 'utf8'] as const)('Markdown chunks (%s)', (unit) => {
  const options = { targetLength: 3800, maxLength: 20_000, unit };
  const measure = (text: string) =>
    unit === 'utf8' ? Buffer.byteLength(text) : text.length;
  const split = (text: string) => {
    const parts = splitMarkdown(text, options);
    for (const part of parts) {
      expect(measure(part)).toBeLessThanOrEqual(20_000);
      expect(part.isWellFormed()).toBe(true);
    }
    return parts;
  };
  // 【補足】フィクスチャが複数メッセージに分割されても、引用リンク 12 個と表の 6 行がすべて元の順序で残り、
  // 各リンクがちょうど 1 つのチャンクにだけ現れる（重複も欠落もない）ことを検証。
  it('keeps synthetic citation URLs and all rows intact across multiple messages', () => {
    const parts = split(fixture);
    expect(parts.length).toBeGreaterThan(1);
    expect(links(fixture)).toHaveLength(12);
    expect(
      links(fixture).every(
        (url) => new URL(url).hostname === 'docs.example.com',
      ),
    ).toBe(true);
    expect(parts.flatMap(links)).toEqual(links(fixture));
    expect(parts.flatMap(rows)).toEqual(rows(fixture));
    expect(parts.flatMap(rows)).toHaveLength(6);
    for (const url of links(fixture))
      expect(parts.filter((part) => part.includes(url))).toHaveLength(1);
  });
  // 【補足】普通の段落は目標サイズ以下で分割され、連結すると元に戻り、漢字や絵文字の途中で切れないことを検証。
  it('splits ordinary paragraphs near the target without cutting Unicode', () => {
    const text = '合成😀 prose. '.repeat(1500);
    const parts = split(text);
    expect(parts.join('')).toBe(text);
    expect(parts.every((part) => measure(part) <= 3800)).toBe(true);
  });
  // 【補足】15 段の入れ子リストの奥に巨大な制御文字列がある場合、入れ子の接頭辞だけで予算を使い切るので、
  // 原文から分割を計画し直して（フォールバックの ```text ブロックで）すべて上限内・原文保存で送ることを検証。
  it('replans from source when nested container budgets cannot fit a fragment', () => {
    const text =
      Array.from(
        { length: 15 },
        (_, i) => '  '.repeat(i) + '- level ' + i,
      ).join('\n') +
      '\n' +
      '  '.repeat(15) +
      '\u0001'.repeat(32000);
    const parts = splitMarkdown(text, {
      targetLength: 1250,
      maxLength: 1250,
      unit,
    });
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((part) => measure(part) <= 1250)).toBe(true);
    expect(
      parts
        .flatMap(code)
        .map((block) => block.value)
        .join(''),
    ).toBe(text);
  });
  // 【補足】リンク・インラインコード・裸の URL・取り消し線・表・コードブロックのような「途中で切ると壊れる」要素は、
  // 目標サイズ（3800）を超えていてもハード上限内なら分割せず丸ごと 1 チャンクで送ることを検証。
  it.each([
    '[source](https://docs.example.com/' + 'x'.repeat(6000) + ')',
    '`' + 'x'.repeat(6000) + '`',
    'https://docs.example.com/' + 'x'.repeat(6000),
    '~~' + 'x'.repeat(6000) + '~~',
    '| a | b |\n|---|---|\n| x |' + 'x'.repeat(6000) + '|',
    '```ts example\n' + 'x'.repeat(6000) + '\n```',
  ])(
    'keeps a complete structure above the target within the hard limit',
    (text) => {
      expect(split(text)).toEqual([text]);
    },
  );
  // 【補足】大きな表を分割するとき、各チャンクの先頭に元と完全に同じ見出し行（配置指定 :--- / ---: 含む）を繰り返し、
  // 行を 1 つも失わないことを検証（分割後の各メッセージが単独で表として表示されるように）。
  it('repeats exact table headers and never loses a row in a large document', () => {
    const header = '| key | value |\n|:---|---:|\n';
    const data = Array.from(
      { length: 900 },
      (_, index) => `| row-${index} | ${'x'.repeat(140)} |`,
    ).join('\n');
    const parts = split(header + data);
    expect(parts.every((part) => part.startsWith(header))).toBe(true);
    expect(parts.flatMap(rows)).toEqual(rows(header + data));
  });
  // 【補足】「a | b」の次行が `-----`（パイプなしの下線＝見出しの setext 記法）の場合、2 列の表と誤認しないことを検証。
  it('does not misclassify a pipe-free underline as a two-column table', () => {
    const text = 'lead '.repeat(900) + '\na | b\n-----\ntail';
    const parts = split(text);
    expect(parts.flatMap(rows)).toHaveLength(0);
    expect(parts.join('\n')).toContain('a | b');
  });
  // 【補足】インデントされたコードフェンスは、そのインデントが中身の解釈（先頭空白の除去量）を決めるので保持すること、
  // 閉じられていないフェンスには閉じフェンスを補うことを検証。
  it('retains the indentation that defines fenced code content', () => {
    const text = '  ```ts\n  x\n  ```';
    expect(
      split(text)
        .flatMap(code)
        .map((block) => block.value),
    ).toEqual(['x']);
    expect(split('```ts')[0]).toMatch(/\n```$/u);
  });
  // 【補足】巨大なコードブロックは行の境界で分割し、各チャンクを言語（ts）とメタ情報（example）付きの
  // フェンスで包み直す（シンタックスハイライトを保つ）こと、中身を連結すると元の本文になることを検証。
  it('splits oversized code at lines with language and metadata retained', () => {
    const body = Array.from(
      { length: 2000 },
      (_, index) => `line${index} 中😀`,
    ).join('\n');
    const text = `~~~ts example\n${body}\n~~~`;
    const parts = split(text);
    const blocks = parts.flatMap(code);
    expect(blocks.length).toBe(parts.length);
    expect(
      blocks.every((block) => block.lang === 'ts' && block.meta === 'example'),
    ).toBe(true);
    expect(blocks.map((block) => block.value).join('\n')).toBe(body);
  });
  // 【補足】フェンスの情報文字列（言語・メタ）に文字参照（&#10; = 改行、&#65; = 'A'）やバックスラッシュエスケープが
  // 含まれていても、フェンスを張り直すとき原文の表記のまま再利用し、解析結果の lang / meta が変わらないことを検証。
  // 改行コード 3 種（LF / CRLF / CR）と、閉じフェンスの有無の全組み合わせで確認し、HTML として解釈される
  // 断片（node.type === 'html'）が生じないことも見ている。
  it.each(['js`&#10;~~~', '&#65; example\\*&#10;meta'])(
    'preserves source info when re-fencing encoded or escaped metadata: %s',
    (info) => {
      for (const newline of ['\n', '\r\n', '\r']) {
        for (const closed of [false, true]) {
          const body = '<span> synthetic **text** </span>'.repeat(900);
          const text = `~~~${info}${newline}${body}${closed ? `${newline}~~~` : ''}`;
          const original = code(text)[0]!;
          const parts = split(text);
          const blocks = parts.flatMap(code);
          expect(blocks).toHaveLength(parts.length);
          expect(blocks.every((block) => block.lang === original.lang)).toBe(
            true,
          );
          expect(blocks.every((block) => block.meta === original.meta)).toBe(
            true,
          );
          expect(blocks.map((block) => block.value).join('')).toBe(body);
          expect(
            parts.every((part) => part.split('\n')[0]!.endsWith(info)),
          ).toBe(true);
          expect(
            parts.flatMap(nodes).some((node) => node.type === 'html'),
          ).toBe(false);
        }
      }
    },
  );
  // 【補足】改行のない巨大な 1 行のコードは行の途中でも（コードポイント単位で）分割し、閉じられていないフェンスも
  // 各チャンクで閉じることを検証。
  it('splits an oversized code line and closes an unfinished fence', () => {
    const body = '中😀'.repeat(9000);
    const parts = split('```ts\n' + body);
    expect(
      parts
        .flatMap(code)
        .map((block) => block.value)
        .join(''),
    ).toBe(body);
    expect(parts.every((part) => part.endsWith('```'))).toBe(true);
  });
  // 【補足】ハード上限（20,000）を超える分割不能な要素（巨大リンク・巨大な表のセル）は、
  // 「original text follows in parts」の注意書き付き ```text ブロックで原文を分割送信し、連結すると元に戻ることを検証。
  it.each([
    '[source](https://docs.example.com/' + 'x'.repeat(21000) + ')',
    '| a | b |\n|---|---|\n| source |' + 'x'.repeat(21000) + '|',
  ])(
    'labels oversized indivisible source and retains it losslessly',
    (text) => {
      const parts = split(text);
      expect(
        parts.every((part) => part.includes('original text follows in parts')),
      ).toBe(true);
      expect(
        parts
          .flatMap(code)
          .map((block) => block.value)
          .join(''),
      ).toBe(text);
    },
  );
  // 【補足】見出しは直後の内容と同じチャンクに置き（見出しだけが孤立しない）、リンク参照定義（`[ref]: URL`）は
  // 全チャンクに複製して、どのチャンクでも `[ref]` がリンクとして解決されることを検証（参照 800 個すべて）。
  it('retains headings with their first content and repeats reference definitions', () => {
    const url = 'https://docs.example.com/ref';
    const text =
      '# First\n\n' + 'hello [ref]. '.repeat(800) + '\n\n[ref]: ' + url;
    const parts = split(text);
    expect(parts[0]).toContain('# First\n\nhello [ref]');
    expect(parts.every((part) => part.includes('[ref]: ' + url))).toBe(true);
    expect(
      parts.flatMap(nodes).filter((node) => node.type === 'linkReference'),
    ).toHaveLength(800);
  });
  // 【補足】巨大な参照定義（約 19,700 文字）と、切ってはいけない長い文字参照（&#000…065;）が共存する場合、
  // 参照定義の予算を先に確保してから処理し、上限超過やチャンク数の爆発（入力に比例する上限の 4 倍以内）を起こさず、
  // フォールバックで原文を保存することを検証。
  it('reserves large reference definitions before protecting entities', () => {
    const definition = '[ref]: https://docs.example.com/' + 'x'.repeat(19700);
    const text =
      'x'.repeat(4000) +
      '&' +
      '#0000000000000000000000000000065;' +
      '\n\n' +
      definition;
    const parts = split(text);
    expect(parts.every((part) => measure(part) <= 20000)).toBe(true);
    expect(parts.length).toBeLessThanOrEqual(
      4 * Math.ceil(measure(text) / 3800),
    );
    expect(
      parts.every((part) => part.includes('original text follows in parts')),
    ).toBe(true);
    expect(
      parts
        .flatMap(code)
        .map((block) => block.value)
        .join(''),
    ).toBe(text);
  });
  // 【補足】長い引用（> ）やリスト項目（- ）を分割するとき、各チャンクの先頭に同じコンテナ記号を付け直し、
  // リンクをすべて保持することを検証。
  it.each(['> ', '- '])(
    'splits long %s containers and retains their links',
    (marker) => {
      const text =
        marker + 'hello [source](https://docs.example.com/page) '.repeat(900);
      const parts = split(text);
      expect(parts.length).toBeGreaterThan(1);
      expect(parts.every((part) => part.startsWith(marker))).toBe(true);
      expect(parts.flatMap(links)).toEqual(links(text));
    },
  );
  // 【補足】リスト項目の継続行がタブでインデントされたコードブロックでも、言語と中身を正しく保持することを検証。
  it('preserves code content in a list with tab-indented continuation lines', () => {
    const text = '- intro\n\t```ts\n\t' + 'x'.repeat(5000) + '\n\t```';
    const blocks = split(text).flatMap(code);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.lang).toBe('ts');
    expect(blocks[0]!.value).toBe('x'.repeat(5000));
  });
  // 【補足】長いリストは既存の項目境界で分割し、すべてのチャンクがリストとして解析され、リンクを失わないことを検証。
  it('splits lists at existing item boundaries', () => {
    const text = Array.from(
      { length: 1000 },
      (_, i) => `- item ${i} [source](https://docs.example.com/${i})`,
    ).join('\n');
    const parts = split(text);
    expect(parts.flatMap(links)).toEqual(links(text));
    expect(
      parts.every((part) => nodes(part).some((node) => node.type === 'list')),
    ).toBe(true);
  });
  // 【補足】目標サイズが極端に小さい（10）場合でも、フォールバックの出力がハード上限（200）以内に収まり原文を保存することを検証。
  it('keeps fallback within the hard budget when the soft budget is small', () => {
    for (const text of [
      '[source](https://docs.example.com/' + 'x'.repeat(201) + ')',
      '\n'.repeat(200) + '[ref]: https://docs.example.com/ref',
    ]) {
      const parts = splitMarkdown(text, {
        targetLength: 10,
        maxLength: 200,
        unit,
      });
      expect(parts.every((part) => measure(part) <= 200)).toBe(true);
      expect(
        parts
          .flatMap(code)
          .map((block) => block.value)
          .join(''),
      ).toBe(text);
    }
  });
  // 【補足】入れ子の深さ上限（16 段）に達してフォールバックに切り替わる位置が改行から始まる場合でも、
  // 奥の本文が失われないことを検証。
  it('retains deeply nested list content when the depth fallback begins with a newline', () => {
    const body = 'tail ' + 'y'.repeat(6000);
    const text =
      Array.from(
        { length: 16 },
        (_, i) => ' '.repeat(2 * i) + '- level' + i,
      ).join('\n') +
      '\n' +
      ' '.repeat(32) +
      body;
    const parts = split(text);
    expect(
      parts
        .flatMap(code)
        .map((block) => block.value)
        .join(''),
    ).toContain(body);
  });
  // 【補足】先頭の空行の連続が目標サイズ（やハード上限付近）を使い切る場合でも、後ろの本文が失われず、
  // チャンク数も爆発しないことを、境界付近の長さ（3801 / 19895 / 19900）で検証。
  it.each(['> quoted body', '- item body', 'x'.repeat(3000)])(
    'keeps content after a gap that consumes the target',
    (body) => {
      for (const length of [3801, 19895, 19900]) {
        const text = '\n'.repeat(length) + body;
        const parts = split(text);
        expect(parts.length).toBeLessThan(20);
        expect(parts.join('')).toBe(text);
      }
    },
  );
  // 【補足】目標サイズぎりぎりの見出しの後に中身のないリスト項目（`1.`）が続いても、何も失わないことを検証。
  it('keeps bare list items after a nearly full heading', () => {
    const text = '# ' + 'h'.repeat(3795) + '\n\n1.\n\nrest';
    expect(split(text).join('')).toBe(text);
  });
  // 【補足】見出し自体が参照（[ref]）を含み、参照定義用に確保した予算を使い切る場合でも、定義が全チャンクに付き、
  // 参照が 1 回だけ解決されることを検証。
  it('retains heading references when their reserved budget is exhausted', () => {
    const definition = '[ref]: https://docs.example.com/ref';
    const text = '# [ref] ' + 'h'.repeat(3740) + '\n\nbody\n\n' + definition;
    const parts = split(text);
    expect(parts.every((part) => part.includes(definition))).toBe(true);
    expect(
      parts.flatMap(nodes).filter((node) => node.type === 'linkReference'),
    ).toHaveLength(1);
  });
  // 【補足】言語名が目標サイズ近くまで長いコードブロックでも、フェンスの繰り返しで予算を食い尽くして
  // 1 文字ずつの断片（大量のチャンク）にならないことを検証。
  it('preserves large code metadata without one-character fragments', () => {
    const language = 'x'.repeat(3797);
    const body = 'y'.repeat(30000);
    const blocks = split('```' + language + '\n' + body + '\n```').flatMap(
      code,
    );
    expect(blocks.length).toBeLessThan(100);
    expect(blocks.every((block) => block.lang === language)).toBe(true);
    expect(blocks.map((block) => block.value).join('')).toBe(body);
  });
  // 【補足】情報文字列がハード上限の半分を超えても、本文を入れる余地があるなら言語・メタ情報を保ったまま
  // 分割し、フォールバックに落ちないことを検証。
  it.each([10500, 11000, 15000])(
    'retains affordable code language and metadata above half the hard budget (%s)',
    (length) => {
      const metadata = 'x'.repeat(length - 3);
      const body = '中😀y'.repeat(7500);
      const parts = split('```ts ' + metadata + '\n' + body + '\n```');
      const blocks = parts.flatMap(code);
      expect(blocks).toHaveLength(parts.length);
      expect(
        blocks.every((block) => block.lang === 'ts' && block.meta === metadata),
      ).toBe(true);
      expect(blocks.map((block) => block.value).join('')).toBe(body);
      expect(
        parts.every((part) => !part.includes('original text follows in parts')),
      ).toBe(true);
    },
  );
  // 【補足】見出し行がハード上限の半分を超える大きな表でも、余地があれば見出しを各チャンクに繰り返し、
  // 100 行すべてを保持することを検証。
  it.each([10500, 11000])(
    'retains affordable large table headers and every row (%s)',
    (length) => {
      const header = '| ' + 'h'.repeat(length) + ' |\n|---|\n';
      const data = Array.from(
        { length: 100 },
        (_, i) => '| row-' + i + ' ' + '中😀'.repeat(100) + ' |',
      ).join('\n');
      const parts = split(header + data);
      expect(parts.every((part) => part.startsWith(header))).toBe(true);
      expect(
        parts.every((part) =>
          nodes(part).some((node) => node.type === 'table'),
        ),
      ).toBe(true);
      expect(parts.map((part) => part.slice(header.length)).join('')).toBe(
        data,
      );
      expect(parts.flatMap(rows)).toHaveLength(100);
    },
  );
  // 【補足】情報文字列の長さを予算の境界値（目標・上限の半分・上限の前後）に置き、フェンスの繰り返しによる
  // 出力の膨張に上限がある（チャンク数 ≤ 入力サイズ/目標 の 4 倍、総出力量 ≤ 入力の 4 倍 + ハード上限）ことを検証。
  // フォールバックになった場合は原文全体、そうでなければ本文と言語名が保存されていることも確認する。
  it.each([
    1891, 1892, 3788, 3789, 3790, 3797, 9983, 9984, 19985, 19988, 19989, 19990,
    19991, 19992,
  ])(
    'bounds fence repetition around budget boundaries (info length %s)',
    (length) => {
      const info = 'x'.repeat(length);
      const body = '中😀y'.repeat(7500);
      const text = '```' + info + '\n' + body + '\n```';
      const parts = split(text);
      expect(parts.length).toBeLessThanOrEqual(
        4 * Math.ceil(measure(text) / options.targetLength),
      );
      expect(
        parts.reduce((sum, part) => sum + measure(part), 0),
      ).toBeLessThanOrEqual(4 * measure(text) + options.maxLength);
      const blocks = parts.flatMap(code);
      if (
        parts.some((part) => part.includes('original text follows in parts'))
      ) {
        expect(blocks.map((block) => block.value).join('')).toBe(text);
      } else {
        expect(blocks.every((block) => block.lang === info)).toBe(true);
        expect(blocks.map((block) => block.value).join('')).toBe(body);
      }
    },
  );
  // 【補足】目標予算から開始フェンスを引くと本文用の残りがちょうど 3 文字になる境界で、
  // 1 万通ものメッセージに分割してしまわない（目標を超えてもハード上限内で 2 チャンクにまとめる）ことを検証。
  it('does not turn the exact three-character fence budget into 10000 messages', () => {
    const info = 'x'.repeat(3789);
    const body = 'y'.repeat(30000);
    const parts = split('```' + info + '\n' + body + '\n```');
    expect(parts).toHaveLength(2);
    expect(parts.flatMap(code).every((block) => block.lang === info)).toBe(
      true,
    );
    expect(
      parts
        .flatMap(code)
        .map((block) => block.value)
        .join(''),
    ).toBe(body);
  });
  // 【補足】巨大な見出し行を持つ表について、見出しの繰り返しによる出力の膨張に上限があり、原文がすべて保存されることを検証。
  it.each([3780, 9980, 19960])(
    'bounds repeated table headers and preserves all source (%s)',
    (length) => {
      const header = '| ' + 'h'.repeat(length) + ' |\n|---|\n';
      const data = Array(3000).fill('| 中😀 |').join('\n');
      const text = header + data;
      const parts = split(text);
      expect(parts.length).toBeLessThanOrEqual(
        4 * Math.ceil(measure(text) / 3800),
      );
      expect(
        parts.reduce((sum, part) => sum + measure(part), 0),
      ).toBeLessThanOrEqual(4 * measure(text) + 20000);
      if (
        parts.some((part) => part.includes('original text follows in parts'))
      ) {
        expect(
          parts
            .flatMap(code)
            .map((block) => block.value)
            .join(''),
        ).toBe(text);
      } else {
        expect(parts.every((part) => part.startsWith(header))).toBe(true);
        expect(parts.map((part) => part.slice(header.length)).join('')).toBe(
          data,
        );
      }
    },
  );
  // 【補足】長い番号付きリスト記号が 16 段入れ子になった接頭辞を各チャンクに繰り返す場合でも、出力の膨張に上限があり、
  // 本文（7500 回の繰り返し）が欠けずに残ることを検証。
  it.each(['123456789. ', '123456789.   '])(
    'bounds deep repeated list prefixes (%s)',
    (marker) => {
      const body = '中😀y'.repeat(7500);
      const text = marker.repeat(16) + body;
      const parts = split(text);
      expect(parts.length).toBeLessThanOrEqual(
        4 * Math.ceil(measure(text) / 3800),
      );
      expect(
        parts.reduce((sum, part) => sum + measure(part), 0),
      ).toBeLessThanOrEqual(4 * measure(text) + 20000);
      const restored = parts
        .flatMap(code)
        .map((block) => block.value)
        .join('');
      expect(restored).toContain(body);
      expect(restored.match(/中😀y/gu)).toHaveLength(7500);
    },
  );
  // 【補足】大量の空行で予算をほぼ使い切った後に、引用 > リスト > コードブロックという入れ子が来ても、
  // コードの言語と中身を保持することを検証。
  it('preserves nested code after a nearly exhausted prefix budget', () => {
    const body = 'x'.repeat(39500);
    const text = '\n'.repeat(19883) + '> - ```sh\n>   ' + body + '\n>   ```';
    const blocks = split(text).flatMap(code);
    expect(blocks.every((block) => block.lang === 'sh')).toBe(true);
    expect(blocks.map((block) => block.value).join('')).toBe(body);
  });
  // 【補足】見出し行だけで上限を超える表（1400 列）は、前置きの段落を別チャンクとしてそのまま残し、
  // 表本体はフォールバックで原文を保存することを検証。
  it('retains an oversized header-only table after its introduction', () => {
    const table =
      Array.from({ length: 1400 }, (_, i) => 'column-' + i).join('|') +
      '\n' +
      Array(1400).fill('---').join('|');
    const parts = split('Synthetic lead-in.\n' + table);
    expect(parts[0]).toBe('Synthetic lead-in.\n');
    expect(
      parts
        .flatMap(code)
        .map((block) => block.value)
        .join(''),
    ).toBe(table);
  });
  // 【補足】タスクリストのチェックボックス（- [x]）の項目内の巨大なコードを分割するとき、各チャンクの先頭に
  // チェックボックス付きの項目記号を付け直し、コードの中身を保持することを検証。
  it('preserves task checkboxes with continued fenced code', () => {
    const body = 'a'.repeat(25000);
    const text = '- [x]\n    ```bash\n    ' + body + '\n    ```';
    const parts = split(text);
    expect(parts.every((part) => part.startsWith('- [x]'))).toBe(true);
    expect(
      parts
        .flatMap(code)
        .map((block) => block.value)
        .join(''),
    ).toBe(code(text)[0]!.value);
  });
  // 【補足】リスト項目内のコードと項目間の区切りがちょうどハード上限に達する場合でも、言語情報を保ち、
  // 次の項目（- next）も失わないことを検証。
  it('keeps code metadata when a list item and its gap reach the hard limit', () => {
    const body = 'x'.repeat(19982);
    const parts = split('- ```ts\n  ' + body + '\n  ```\n- next');
    const blocks = parts.flatMap(code);
    expect(blocks.every((block) => block.lang === 'ts')).toBe(true);
    expect(blocks.map((block) => block.value).join('')).toBe(body);
    expect(parts.at(-1)).toContain('- next');
  });
  // 【補足】リスト項目間の区切り（改行 1 つ＝詰めたリスト / 2 つ＝緩いリスト）をチャンク境界でも元のまま保ち、
  // 連結すると原文と完全一致することを、フィクスチャ全体でも検証。
  it('preserves original list item gaps across chunk boundaries', () => {
    for (const separator of ['\n', '\n\n']) {
      const text = Array.from(
        { length: 60 },
        (_, i) => '- bullet ' + i + ' filler '.repeat(15),
      ).join(separator);
      expect(split(text).join('')).toBe(text);
    }
    expect(split(fixture).join('')).toBe(fixture);
  });
  // 【補足】文中のバッククォートの連続（```）がチャンク境界付近に来ても、分割の結果それがインラインコードや
  // コードブロックの開始として解釈されてしまわない（元は単なる文字だった）ことを検証。
  it('does not turn a split literal backtick run into inline code', () => {
    const stem = '[a](https://docs.example.com/';
    const link = stem + 'x'.repeat(3798 - stem.length - 1) + ')';
    for (const prefix of [
      'x'.repeat(3798) + '```',
      link + '```',
      stem + ')' + '`'.repeat(3801 - stem.length - 1),
    ]) {
      const text = prefix + 'y'.repeat(10) + '`' + 'z'.repeat(10);
      const parts = split(text);
      expect(parts.join('')).toBe(text);
      expect(parts.flatMap(links)).toEqual(links(text));
      expect(
        parts
          .flatMap(nodes)
          .filter((node) => node.type === 'inlineCode' || node.type === 'code'),
      ).toEqual([]);
      expect(parts.filter((part) => part.includes('```'))).toHaveLength(1);
    }
  });
  // 【補足】分割後の続きのチャンクが ``` / ~~~ で始まると、本来は地の文なのにコードフェンスと解釈されて
  // 後続が見えなくなる。その場合は該当部分を text 言語のコードブロックで包み、文章が表示されることを検証。
  it.each(['```', '~~~'])(
    'keeps prose visible when a continuation begins with %s',
    (marker) => {
      const stem = '[a](https://docs.example.com/';
      const link = stem + 'x'.repeat(3800 - stem.length - 1) + ')';
      for (const prefix of ['word '.repeat(760), link]) {
        const text =
          prefix + marker + ' fences like this. ' + 'tail '.repeat(600);
        const parts = split(text);
        const blocks = parts.flatMap(code);
        expect(blocks.length).toBeGreaterThan(0);
        expect(blocks.every((block) => block.lang === 'text')).toBe(true);
        expect(
          parts
            .map((part) =>
              code(part).length
                ? code(part)
                    .map((block) => block.value)
                    .join('')
                : part,
            )
            .join(''),
        ).toBe(text);
        expect(parts.flatMap(links)).toEqual(links(text));
      }
    },
  );
  // 【補足】全チャンクに複製する参照定義の分を目標サイズの内側に確保し、各チャンクが目標以下に収まることを検証。
  it('reserves reference definitions within the ordinary prose target', () => {
    const definition = '[ref]: https://docs.example.com/' + 'a'.repeat(70);
    const text = 'Ordinary [ref] sentence. '.repeat(600) + '\n\n' + definition;
    const parts = split(text);
    expect(parts.every((part) => measure(part) <= 3800)).toBe(true);
    expect(parts.every((part) => part.includes(definition))).toBe(true);
    expect(
      parts.flatMap(nodes).filter((node) => node.type === 'linkReference'),
    ).toHaveLength(600);
  });
  // 【補足】分割位置の近くにあるバックスラッシュエスケープ（\*）や文字参照（&amp;）を途中で切らずに保持することを検証。
  it('preserves escaped punctuation and character references across cuts', () => {
    const text = 'x'.repeat(3799) + '\\* &amp; ' + 'y'.repeat(5000);
    const parts = split(text);
    expect(parts.join('')).toBe(text);
    expect(parts.some((part) => part.includes('\\*'))).toBe(true);
    expect(parts.some((part) => part.includes('&amp;'))).toBe(true);
  });
});

// 【補足】性能面の回帰テスト。開始フェンスだけでほぼハード上限に達するコードブロックで、予算超過の分割候補を
// 早々に諦めず「フェンスを何千回も繰り返した候補」を組み立ててしまうと非常に遅くなる。Buffer.byteLength を
// スパイして、開始フェンスで始まる候補文字列のサイズ計測回数が 100 回未満に収まることで確認している。
// finally で mockRestore し、失敗時もスパイが他のテストに残らないようにしている。
it('abandons an over-budget candidate before constructing thousands of repeated fences', () => {
  const opener = '```' + 'x'.repeat(19985) + '\n';
  const text = opener + 'y'.repeat(30000) + '\n```';
  const byteLength = Buffer.byteLength;
  let wrappedMeasurements = 0;
  const spy = vi
    .spyOn(Buffer, 'byteLength')
    .mockImplementation((value, encoding) => {
      if (typeof value === 'string' && value.startsWith(opener))
        wrappedMeasurements++;
      return byteLength(value, encoding);
    });
  let parts: string[];
  try {
    parts = splitMarkdown(text, {
      targetLength: 3800,
      maxLength: 20000,
      unit: 'utf8',
    });
  } finally {
    spy.mockRestore();
  }
  expect(wrappedMeasurements).toBeLessThan(100);
  expect(
    parts
      .flatMap(code)
      .map((block) => block.value)
      .join(''),
  ).toBe(text);
});

// 【補足】上限（64 バイト）が小さすぎて注意書き付きのフォールバックブロックすら入らない場合は、黙って壊れた出力を
// 返すのではなく、'Markdown budget cannot contain a fenced fragment' の例外で失敗することを検証。
it('reports an impossible literal budget instead of swallowing the final failure', () => {
  expect(() =>
    splitMarkdown(
      '[source](https://docs.example.com/' + 'x'.repeat(400) + ')',
      {
        targetLength: 64,
        maxLength: 64,
        unit: 'utf8',
      },
    ),
  ).toThrow('Markdown budget cannot contain a fenced fragment');
});
