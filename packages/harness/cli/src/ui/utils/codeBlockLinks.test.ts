/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: codeBlockLinks.ts の findCodeBlockLinks() のテスト。
// コードブロックの 1 行から http/https の URL を見つけ、クリック可能なリンクにする範囲を返す関数で、
// CodeColorizer.tsx の構文ハイライト時に使われる。端末上でリンク化（OSC 8 エスケープシーケンス）するため、
// 誤検出や危険な URL の混入はターミナルを壊したり不正なリンクを生む原因になる。
import { describe, expect, it } from 'vitest';
import { findCodeBlockLinks } from './codeBlockLinks.js';

describe('findCodeBlockLinks', () => {
  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。各行は [入力行, 期待する URL 一覧]。
  // 引用符・括弧・カンマなどコード中によくある区切り文字を URL に含めず、URL 内の正当な括弧
  // （例: a(b)）や IPv6 ホスト、日本語などの非 ASCII 文字は保持することを確認する。
  // ループでは返された start/end で元の行を切り出すと href と一致すること、つまり位置情報が正確なことも確認する。
  it.each([
    ['https://example.com/path', ['https://example.com/path']],
    [
      '"https://example.com/a?x=1&y=%2F#part",',
      ['https://example.com/a?x=1&y=%2F#part'],
    ],
    ["fetch('https://example.com/a');", ['https://example.com/a']],
    [
      "['https://example.com/a','http://example.com/b']",
      ['https://example.com/a', 'http://example.com/b'],
    ],
    ['(https://example.com/a(b))', ['https://example.com/a(b)']],
    ['{(https://example.com/a)}', ['https://example.com/a']],
    ['[https://[::1]:8080/a]', ['https://[::1]:8080/a']],
    ['https://example.com/a!;,.?x=1#f', ['https://example.com/a!;,.?x=1#f']],
    ["https://example.com/O'Reilly", ["https://example.com/O'Reilly"]],
    ['HTTP://example.com/%E4%B8%AD', ['HTTP://example.com/%E4%B8%AD']],
    [
      '中😀 https://example.com/中 http://127.0.0.1:18749/a',
      ['https://example.com/中', 'http://127.0.0.1:18749/a'],
    ],
  ])('finds exact original targets in %s', (line, expected) => {
    const links = findCodeBlockLinks(line);
    expect(links.map((link) => link.href)).toEqual(expected);
    for (const link of links) {
      expect(line.slice(link.start, link.end)).toBe(link.href);
    }
  });

  // 【補足】3 種の引用符 × 3 種の閉じ括弧の全組み合わせ（9 通り）を flatMap で生成する。
  // 引用符で囲まれた URL では末尾の ) ] } も URL の一部として残すべき（例: ?q=) という検索語）ことを確認する。
  // テスト名の $close / $quote はオブジェクト形式のパラメータを名前に埋め込む書き方。
  it.each(
    ["'", '"', '`'].flatMap((quote) =>
      [')', ']', '}'].map((close) => ({ quote, close })),
    ),
  )(
    'preserves a trailing $close inside $quote delimiters',
    ({ quote, close }) => {
      const href = `https://example.com/search?q=${close}`;
      const line = `fetch(${quote}${href}${quote});`;
      const start = line.indexOf(href);
      expect(findCodeBlockLinks(line)).toEqual([
        { start, end: start + href.length, href },
      ]);
    },
  );

  // 【補足】リンク化してはいけない入力の一覧。http/https 以外のスキーム（javascript: など）、
  // 単語の途中から始まる URL、ホストやポートが不正なもの、不正なパーセントエンコード、
  // バックスラッシュや制御文字（ESC や C1 制御文字 \u009c など）を含むものはすべて空配列になるべき。
  // 特に `\u001b]8;;evil` は端末のリンク用エスケープシーケンスの注入を狙った入力で、セキュリティ上重要。
  it.each([
    'javascript:alert(1)',
    'file:///tmp/a',
    'mailto:someone@example.com',
    'ftp://example.com/a',
    'prefixhttps://example.com/a',
    'https://',
    'https:///example.com/a',
    'https://example.com:99999/a',
    'https://[broken/a',
    'https://example.com/%zz',
    'https://example.com/a\\b',
    'https://example.com/a\u0007b',
    'https://example.com/a\u001b]8;;evil',
    'https://example.com/a\u009cb',
    'https://example.com/a\u0000b',
  ])('does not annotate unsafe or invalid input %s', (line) => {
    expect(findCodeBlockLinks(line)).toEqual([]);
  });
});
