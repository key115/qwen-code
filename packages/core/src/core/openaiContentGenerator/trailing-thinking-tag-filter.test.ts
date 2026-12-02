/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./trailing-thinking-tag-filter.ts（TrailingThinkingTagFilter）のテスト。
// このフィルターは、開きタグ無しで回答の末尾行にだけ漏れ出た孤立した閉じタグ（`</thinking>` など）を、
// ストリームが正常完了したときに取り除く。一方、コード例・HTML/XML 例など閉じタグがリテラルとして
// 意図されている可能性がある場合は除去しない。本テストでは特に「チャンクの区切り方（SSE デルタの
// 切れ目）に関係なく同じ結果になること（チャンク不変性）」を、全分割パターンの網羅で確かめている。
// 本番での利用元: converter.ts（requestContext.trailingThinkingTagFilter）。
import { describe, expect, it } from 'vitest';

import { TrailingThinkingTagFilter } from './trailing-thinking-tag-filter.js';

/** Feeds `chunks` in order; the last call is the final one. （`chunks` を順に投入し、最後の呼び出しを final とする） */
// 【補足】completed=false を渡すと「ストリームが途中で切れた」扱いになり、フィルターは何も除去しない。
const run = (chunks: string[], completed = true): string => {
  const filter = new TrailingThinkingTagFilter();
  const last = chunks.length - 1;
  return chunks
    .map((chunk, index) =>
      filter.parse(chunk, index === last, index === last && completed),
    )
    .join('');
};

/** Splits `text` into single characters. （`text` を 1 文字ずつに分割する。最も細かいチャンク分割の例） */
const byChar = (text: string): string[] => [...text];

/**
 * Every chunking of `text` that uses at most `maxCuts` cut points, including
 * the unsplit one. Chunk-invariance is a property, so the exhaustive set is
 * the evidence rather than a seeded sample.
 */
// 【補足】日本語訳: 区切り位置を最大 `maxCuts` 個使った `text` のあらゆる分割（分割しないものも含む）を返す。
// チャンク不変性は「性質（property）」なので、シード付きのランダムサンプルではなく網羅的な集合を根拠とする。
// 実装: walk() が再帰的に区切り位置の組み合わせ（昇順）を列挙し、build() がそれを文字列の配列に変換する。
// 例: text='abc', maxCuts=1 → [['abc'], ['a','bc'], ['ab','c']]
const chunkingsUpTo = (text: string, maxCuts: number): string[][] => {
  const out: string[][] = [];
  const build = (cuts: number[]): string[] => {
    const points = [0, ...cuts, text.length];
    const chunks: string[] = [];
    for (let index = 0; index < points.length - 1; index++) {
      const end = points[index + 1]!;
      const start = points[index]!;
      if (end > start) chunks.push(text.slice(start, end));
    }
    return chunks;
  };
  const walk = (start: number, acc: number[]): void => {
    out.push(build(acc));
    if (acc.length === maxCuts) return;
    for (let cut = start; cut < text.length; cut++) {
      walk(cut + 1, [...acc, cut]);
    }
  };
  walk(1, []);
  return out;
};

describe('TrailingThinkingTagFilter', () => {
  // 【補足】末尾の閉じタグ候補は確定するまで保留され、正常完了時に捨てられる。
  it('holds a trailing candidate and drops it on a normal finish', () => {
    const filter = new TrailingThinkingTagFilter();
    expect(filter.parse('Answer.\n</thi', false, false)).toBe('Answer.');
    expect(filter.parse('nking>', false, false)).toBe('');
    expect(filter.parse('', true, true)).toBe('');
  });

  // 【補足】ストリームが完了しなかった（切断された）場合は、保留分を除去せずそのまま出力する。
  it('releases the held candidate when the stream did not complete', () => {
    expect(run(['Answer.\n</thinking>'], false)).toBe('Answer.\n</thinking>');
  });

  // 【補足】可視の本文が無く閉じタグだけの応答は、除去すると空になるので残す。
  it('keeps a tag-only response, which has no prose to orphan', () => {
    expect(run(['\n</thinking>'])).toBe('\n</thinking>');
  });

  // 【補足】前のチャンクにあるコードフェンス（```）がリテラル扱いのラッチを立て、以後の閉じタグは除去されない。
  it('carries a literal marker across chunk boundaries', () => {
    expect(run(['Use ```xml\n', '</thinking>\n```\n</thinking>'])).toBe(
      'Use ```xml\n</thinking>\n```\n</thinking>',
    );
  });

  it('carries a literal marker across three or more parse calls', () => {
    // The marker window is only consulted when the marker itself is split;
    // a two-piece split still lands inside one window here.
    // マーカー用のウィンドウが参照されるのは、マーカー自体が分割されたときだけである。
    // ここでの 2 分割は、まだ 1 つのウィンドウ内に収まる。
    // 【補足】そのため 3 分割以上と 1 文字ずつの分割で、<textarea> の検出がチャンク境界をまたいでも効くかを確かめる。
    const text = 'Use:\n<textarea>\n</thinking>';
    expect(run(['Use:\n<text', 'area', '>\n</thinking>'])).toBe(text);
    expect(run(byChar(text))).toBe(text);
  });

  it('releases an incomplete trailing fragment on a normal finish', () => {
    // A gateway finishing a cut stream, or a model emitting a truncated
    // closer: `</thi` is not a closer, so it is not a leak.
    // ゲートウェイが途中で切れたストリームを正常終了扱いにした場合や、モデルが途切れた閉じタグを
    // 出した場合: `</thi` は閉じタグではないので漏れではない（除去しない）。
    expect(run(['Answer.\n</thi'])).toBe('Answer.\n</thi');
    expect(run(['Answer.\n</th', 'i'])).toBe('Answer.\n</thi');
  });

  // 【補足】既に出力済みの本文に閉じタグが現れていれば、末尾の閉じタグも意図的なものとみなして残す。
  it('treats an earlier closing tag as literal content', () => {
    expect(run(['The closer is </thinking>.\nAgain:\n</thinking>'])).toBe(
      'The closer is </thinking>.\nAgain:\n</thinking>',
    );
  });

  it('accepts a CRLF split across chunks without leaking the carriage return', () => {
    expect(run(['Answer.\r', '\n', '</thinking>'])).toBe('Answer.');
    // An earlier line break must not disable the hold: `candidateStart` then
    // comes from the line start rather than the `\r`.
    // 先行する改行があっても保留が無効になってはならない。その場合 `candidateStart` は
    // `\r` ではなく行頭から取られる。
    expect(run(['Answer.\nMore.\r', '\n</thinking>'])).toBe('Answer.\nMore.');
  });

  it('preserves an indented code block but strips a lazy continuation', () => {
    // A blank line plus four spaces or a tab is CommonMark indented code.
    // 空行の後に 4 つの空白またはタブで始まる行は、CommonMark のインデントコードブロックである。
    expect(run(['Sample:\n\n    </thinking>'])).toBe(
      'Sample:\n\n    </thinking>',
    );
    expect(run(['Sample:\n\n\t</thinking>'])).toBe('Sample:\n\n\t</thinking>');
    // A single newline plus indent only continues the paragraph.
    // 改行 1 つ + インデントは段落の継続（lazy continuation）にすぎない（よって除去対象）。
    expect(run(['Sample:\n    </thinking>'])).toBe('Sample:');
  });

  it('holds a tail up to the cap mid-stream and releases a longer one', () => {
    const padded = (spaces: number) =>
      'Answer.\n</thinking>' + ' '.repeat(spaces);
    const held = new TrailingThinkingTagFilter();
    // 12 + 115 = 127 stays within the cap, so only the prose is emitted.
    // 12 + 115 = 127 は上限内なので、本文だけが出力される。
    // 【補足】上限は trailing-thinking-tag-filter.ts の MAX_PENDING_LENGTH（128）。12 は '\n</thinking>' の長さ。
    expect(held.parse(padded(115), false, false)).toBe('Answer.');
    const released = new TrailingThinkingTagFilter();
    // 12 + 117 = 129 exceeds it, so the whole tail is released at once.
    // 12 + 117 = 129 は上限を超えるので、末尾全体が一度に出力される。
    expect(released.parse(padded(117), false, false)).toBe(padded(117));
  });

  // 【補足】上限を超える末尾は、一括でも 1 文字ずつでも同じく除去されずに残ることを確認する。
  it('preserves over-cap suffixes consistently at every framing', () => {
    const inputs = [
      'Answer.\n' + ' '.repeat(200) + '</thinking>',
      'Answer.\n</thinking>' + ' '.repeat(200),
      'Answer.\n</thinking>\n' + ' '.repeat(200),
    ];
    for (const input of inputs) {
      expect(run([input])).toBe(input);
      expect(run(byChar(input))).toBe(input);
    }
    expect(run(['Answer.\n</thinking>'])).toBe('Answer.');
  });

  // 【補足】HTML/XML 風のマークアップ（タグ、コメント、処理命令、CDATA）が前にあれば除去しない。
  // 最後の行は対照として、通常の孤立した閉じタグは除去されることを示す。
  it('preserves HTML and XML markup while controlling an ordinary orphan', () => {
    const inputs = [
      'Example:\n<div>\n</thinking>',
      'Example:\n<th colspan="2">\n</thinking>',
      'Example:\n<th' + ' '.repeat(200) + 'colspan="2">\n</thinking>',
      'Example:\n</div>\n</thinking>',
      'Example:\n<!--\n</thinking>',
      'Example:\n<?xml\n</thinking>',
      'Example:\n<![CDATA[\n</thinking>',
    ];
    for (const input of inputs) {
      expect(run([input])).toBe(input);
      expect(run(byChar(input))).toBe(input);
    }
    expect(run(['Answer.\n</thinking>'])).toBe('Answer.');
  });

  // 【補足】未確定の思考開きタグ接頭辞（`<t`〜`<thinkin`）はリテラル扱いのラッチを立てない。
  // converter 側の隔離（quarantine）ロジックがこれらを処理するため、ここでは閉じタグだけが除去される。
  it.each([
    ['<t', '<t'],
    ['<th', '<th'],
    ['<thi', '<thi'],
    ['<thin', '<thin'],
    ['<thinki', '<thinki'],
    ['<thinkin', '<thinkin'],
  ])(
    'leaves an unresolved thinking opener available to quarantine: %s',
    (prefix, expected) => {
      expect(run([prefix, '\n</thinking>'])).toBe(expected);
    },
  );

  // 【補足】完全な `<think` / `<thinking` はリテラル本文扱いになり、続く閉じタグも残る。
  it.each(['<think', '<thinking'])(
    'keeps a complete thinking opener literal before a closing tag: %s',
    (prefix) => {
      expect(run([prefix, '\n</thinking>'])).toBe(`${prefix}\n</thinking>`);
    },
  );

  // 【補足】`~ ~~` や `< a` のように、区切られるとマーカー（`~~~` や `<a`）に見えうる文字列が、
  // 1 文字ずつ投入しても誤検出されないこと（空白が保たれること）を確認する。
  it.each(['Answer~ ~~', 'Answer.< a'])(
    'preserves marker separation across chunks: %s',
    (answer) => {
      const input = `${answer}\n</thinking>`;
      expect(run([input])).toBe(answer);
      expect(run(byChar(input))).toBe(answer);
    },
  );

  it('keeps a repeated closer however the deltas were cut', () => {
    // One-shot is the reference; the earlier closer lands at index 0 in the
    // split framings, so a prefix-only check saw an empty string and let the
    // identical suffix be deleted.
    // 一括投入の結果を基準とする。分割した場合は先の閉じタグが index 0 に来るため、接頭辞だけを
    // 調べる判定では空文字列しか見えず、同一の末尾が削除されてしまっていた（過去の不具合）。
    const input = '\n</thinking>\nAnswer.\n</thinking>';
    expect(run([input])).toBe(input);
    expect(run(['\n</thinking>', '\nAnswer.', '\n</thinking>'])).toBe(input);
    expect(run(byChar(input))).toBe(input);
  });

  it('keeps a repeated closer behind an HTML comment at any framing', () => {
    const input = '<!-- </thinking> -->\nTail.\n</thinking>';
    expect(run([input])).toBe(input);
    expect(run(byChar(input))).toBe(input);
    // Split inside the earlier closer: neither half alone is a closer.
    // 先の閉じタグの途中で分割する: どちらの片割れも単独では閉じタグではない。
    expect(run(['<!-- </thi', 'nking> -->\nTail.\n</thinking>'])).toBe(input);
  });

  it('is invariant to chunk boundaries when a closer repeats', () => {
    // Identical model bytes must not keep or lose their final closing tag
    // depending on where the provider cut the SSE deltas.
    // モデルが出力したバイト列が同一なら、プロバイダーが SSE デルタをどこで区切ったかによって
    // 最後の閉じタグが残ったり消えたりしてはならない。
    // 【補足】各入力について、区切り位置 2 個以下の全分割で一括投入と同じ結果になるかを網羅的に検証する。
    const inputs = [
      '\n</thinking>\n</thinking>',
      '</thinking>\nAnswer.\n</thinking>',
      '\n</thinking>\n\nAnswer.\n</thinking>',
      '<!-- </thinking> -->\nTail.\n</thinking>',
      'First the closer:\n</thinking>\nthen again:\n</thinking>',
      'Answer.\n</thinking>',
      'Answer.\nMore.\r\n</thinking>',
    ];
    for (const input of inputs) {
      const oneShot = run([input]);
      for (const chunks of chunkingsUpTo(input, 2)) {
        expect(run(chunks)).toBe(oneShot);
      }
    }
  });
});
