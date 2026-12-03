// 【補足】このファイルの役割: ./markdown.ts の DingTalk 向け Markdown ユーティリティのテスト。
// - splitChunks: 長文を DingTalk の 1 メッセージに収まる長さ（目標 3800 / 絶対上限 20000、
//   単位は UTF-16 コード単位）に分割する。コードフェンス（```）の閉じ直し・開き直し、
//   サロゲートペア（絵文字など 2 単位で 1 文字の文字）を途中で切らないこと等を確認する。
// - extractTitle: 通知プレビュー用の短いタイトル（20 単位以内）を 1 行目から作る。
// - normalizeDingTalkMarkdown: splitChunks の別名。表がそのまま残ることなどを確認する。
// これらは DingtalkAdapter.ts / DingtalkWebhookChannel.ts / managed-dingtalk-deps.ts の送信処理で使われ、
// 分割を誤ると DingTalk API に長さ超過で拒否されたり、表示が崩れたりする。
import { describe, it, expect } from 'vitest';
import {
  splitChunks,
  extractTitle,
  normalizeDingTalkMarkdown,
} from './markdown.js';

describe('DingTalk markdown utilities', () => {
  describe('splitChunks', () => {
    it('returns single chunk for short text', () => {
      expect(splitChunks('short text')).toEqual(['short text']);
    });

    it('returns single chunk for empty text', () => {
      expect(splitChunks('')).toEqual(['']);
    });

    // 【補足】チャンク上限がコードフェンスの開閉記号すら収まらないほど小さいと、分割が先へ進めず
    // 無限ループになり得る。その場合は RangeError で明示的に失敗させることを確認する。
    it.each([1, 4, 7])(
      'rejects code-fence limit %i when it cannot make progress',
      (chunkLimit) => {
        expect(() =>
          splitChunks('```\nabc\n```', chunkLimit, chunkLimit),
        ).toThrow(RangeError);
      },
    );

    it('splits long text into chunks', () => {
      const line = 'a'.repeat(100) + '\n';
      // 【補足】行末コメント: 101 文字 × 50 行 = 5050 文字で、目標の 3800 文字を超える。
      const text = line.repeat(50); // 5050 chars > 3800
      const chunks = splitChunks(text);
      expect(chunks.length).toBeGreaterThan(1);
      chunks.forEach((chunk) => {
        expect(chunk.length).toBeLessThanOrEqual(3800);
      });
    });

    it('splits a single long line', () => {
      const text = 'a'.repeat(5000);
      const chunks = splitChunks(text);
      expect(chunks.length).toBe(2);
      expect(chunks.join('')).toBe(text);
      chunks.forEach((chunk) => {
        expect(chunk.length).toBeLessThanOrEqual(3800);
      });
    });

    // 【補足】'😀' は UTF-16 で 2 単位（上位サロゲート 0xD800-0xDBFF + 下位サロゲート 0xDC00-0xDFFF）。
    // 奇数の上限（3799）で分割しても、チャンク末尾が上位サロゲートで終わったり、先頭が下位サロゲートで
    // 始まったりしない（＝文字化けしない）ことを確認する。
    it('does not split surrogate pairs at an odd chunk boundary', () => {
      const text = '😀'.repeat(2500);
      const chunks = splitChunks(text, 3799);

      expect(chunks.join('')).toBe(text);
      chunks.forEach((chunk) => {
        expect(chunk.length).toBeLessThanOrEqual(3799);
        const last = chunk.charCodeAt(chunk.length - 1);
        const first = chunk.charCodeAt(0);
        expect(last < 0xd800 || last > 0xdbff).toBe(true);
        expect(first < 0xdc00 || first > 0xdfff).toBe(true);
      });
    });

    it('preserves surrounding newlines when splitting a long line', () => {
      const text = ['before', 'b'.repeat(5000), 'after'].join('\n');
      const chunks = splitChunks(text);
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.join('')).toBe(text);
    });

    // 【補足】ちょうどチャンク境界の直前に改行があるケース。join で元に戻せる（改行が消えない）ことを確認する。
    it('preserves the newline when the chunk boundary falls before a long line', () => {
      const text = 'a'.repeat(3799) + '\n' + 'b'.repeat(5000);
      const chunks = splitChunks(text);
      expect(chunks.join('')).toBe(text);
      chunks.forEach((chunk) => {
        expect(chunk.length).toBeLessThanOrEqual(3800);
      });
    });

    // 【補足】行内のバッククォート 3 つはコードフェンスではないので、分割時にフェンスを補ってはならない。
    it('does not add fences for long plain text with inline backticks', () => {
      const text = 'before ``` inline ``` ' + 'x'.repeat(21000);
      const chunks = splitChunks(text);
      expect(chunks.join('')).toBe(text);
      chunks.forEach((chunk) => {
        expect(chunk.length).toBeLessThanOrEqual(3800);
      });
    });

    // 【補足】コードブロックが複数チャンクにまたがる場合、各チャンクで閉じフェンスと開きフェンスを補い、
    // それぞれ単独で正しいコードブロックとして表示されるようにする。
    it('closes and reopens code fences across boundaries', () => {
      const longCode = '```\n' + 'x\n'.repeat(11000) + '```';
      const chunks = splitChunks(longCode);
      expect(chunks.length).toBeGreaterThan(1);
      // First chunk should end with closing fence
      // （訳）1 つ目のチャンクは閉じフェンスで終わるべき
      expect(chunks[0]).toContain('```');
      // Second chunk should start with opening fence
      // （訳）2 つ目のチャンクは開きフェンスで始まるべき
      if (chunks.length > 1) {
        expect(chunks[1]!.trimStart().startsWith('```')).toBe(true);
      }
    });

    it('reopens code fences without inserting a blank line', () => {
      const longCode = '```\n' + 'x\n'.repeat(11000) + '```';
      const chunks = splitChunks(longCode);
      expect(chunks.length).toBeGreaterThan(1);
      // The reopened fence must be followed by the code, not a blank line.
      // A blank line here renders as spurious leading whitespace in the
      // continued code block.
      // 日本語
      // 開き直したフェンスの直後はコードが続くべきで、空行であってはならない。
      // ここに空行が入ると、続きのコードブロックの先頭に余計な空白行として表示されてしまう。
      expect(chunks[1]!.startsWith('```\n\n')).toBe(false);
      expect(chunks[1]!.startsWith('```\nx')).toBe(true);
    });

    it('splits a long code line while preserving fences', () => {
      const longCode = '```\n' + 'x'.repeat(21000) + '\n```';
      const chunks = splitChunks(longCode);
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks[0]!.endsWith('\n```')).toBe(true);
      expect(chunks[1]!.startsWith('```\nx')).toBe(true);
      chunks.forEach((chunk) => {
        expect(chunk.length).toBeLessThanOrEqual(3800);
      });
    });

    // 【補足】補う閉じフェンス（"\n```"）の分の長さも見込んで分割し、上限を超えないことを確認する。
    it('accounts for closing fence overhead when splitting code chunks', () => {
      const longCode = '```\n' + 'x'.repeat(19993) + '\n```';
      const chunks = splitChunks(longCode);
      expect(chunks.length).toBeGreaterThan(1);
      chunks.forEach((chunk) => {
        expect(chunk.length).toBeLessThanOrEqual(3800);
      });
    });

    it('keeps chunks within limit when a long code line ends with a fence', () => {
      const longCode = '```\n' + 'x'.repeat(21000) + '```';
      const chunks = splitChunks(longCode);
      expect(chunks.length).toBeGreaterThan(1);
      chunks.forEach((chunk) => {
        expect(chunk.length).toBeLessThanOrEqual(3800);
      });
    });

    // 【補足】言語指定部分（```の直後）が上限を超えるほど長い異常な入力は、コードブロックとして扱えないため
    // 「原文を分割して続ける」旨の注意書き付きのプレーンテキストとして送る。
    it('sends an oversized code language marker as plain text with a notice', () => {
      const longCode = '```' + 'x'.repeat(20001) + '\ny\n```';
      const chunks = splitChunks(longCode);
      expect(chunks.length).toBeGreaterThan(1);
      expect(
        chunks.every((chunk) =>
          chunk.includes('original text follows in parts'),
        ),
      ).toBe(true);
      chunks.forEach((chunk) => {
        expect(chunk.length).toBeLessThanOrEqual(20_000);
      });
    });

    // 【補足】開きフェンス ``` がチャンク境界で `` と ` に分断されないことを確認する（分断されると
    // 次のチャンクでコードブロックとして認識されなくなる）。
    it('does not split an opening fence delimiter across chunks', () => {
      const longCode =
        'a'.repeat(3794) + '\n```' + 'x'.repeat(100) + '\ny\n```';
      const chunks = splitChunks(longCode);
      expect(chunks.join('')).toBe(longCode);
      expect(chunks[0]!.endsWith('\n`')).toBe(false);
      expect(chunks[1]!.startsWith('```')).toBe(true);
      chunks.forEach((chunk) => {
        expect(chunk.length).toBeLessThanOrEqual(3800);
      });
    });
  });

  // 【補足】extractTitle は DingTalk の Markdown メッセージの title（通知やプレビューに出る見出し）を作る。
  describe('extractTitle', () => {
    it('extracts title from first line', () => {
      expect(extractTitle('Hello World\nmore text')).toBe('Hello World');
    });

    it('strips markdown heading markers', () => {
      expect(extractTitle('## My Title\ncontent')).toBe('My Title');
    });

    it('strips bold/list markers', () => {
      expect(extractTitle('* Item one')).toBe('Item one');
      expect(extractTitle('> Quote text')).toBe('Quote text');
    });

    it('truncates to 20 chars', () => {
      expect(
        extractTitle('This is a very long title that should be truncated')
          .length,
      ).toBeLessThanOrEqual(20);
    });

    // 【補足】'\u{1f680}'（🚀）は 2 単位。20 単位で切ったときにサロゲートペアを半分に割らず、
    // 入りきらなければ丸ごと落とすことを確認する。
    it.each([
      ['a'.repeat(19) + '\u{1f680}', 'a'.repeat(19)],
      ['a'.repeat(18) + '\u{1f680}', 'a'.repeat(18) + '\u{1f680}'],
      ['\u{1f680}'.repeat(11), '\u{1f680}'.repeat(10)],
    ])(
      'keeps complete surrogate pairs within 20 UTF-16 units (%s)',
      (text, expected) => {
        const title = extractTitle(text);
        expect(title).toBe(expected);
        expect(title.length).toBeLessThanOrEqual(20);
      },
    );

    // 【補足】空文字や記号だけの行（### など）で中身が空になる場合は既定値 'Reply' を使う。
    it('returns Reply for empty text', () => {
      expect(extractTitle('')).toBe('Reply');
      expect(extractTitle('###')).toBe('Reply');
    });
  });

  describe('normalizeDingTalkMarkdown', () => {
    it('preserves markdown tables while splitting into chunks', () => {
      const input = ['| A | B |', '| --- | --- |', '| 1 | 2 |'].join('\n');
      const result = normalizeDingTalkMarkdown(input);
      expect(result).toEqual([input]);
    });

    // 【補足】呼び出し側が各チャンクの前に接頭辞（ここでは 'source\n\n'）を付ける前提で、
    // その分を差し引いた上限（chunkLimit / maxLength）を渡したとき、接頭辞込みでも 20000 を超えないことを確認する。
    // 分割できない長いリンクが含まれていても上限を守ることがポイント。
    it('forwards a caller-reserved hard budget with a source prefix', () => {
      const prefix = 'source\n\n';
      const chunks = normalizeDingTalkMarkdown(
        '[source](https://docs.example.com/' +
          'x'.repeat(20_000 - '[source](https://docs.example.com/)'.length) +
          ')',
        3800 - prefix.length,
        20_000 - prefix.length,
      ).map((chunk) => prefix + chunk);
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks)
        expect(chunk.length).toBeLessThanOrEqual(20_000);
    });

    it('passes through plain text', () => {
      const result = normalizeDingTalkMarkdown('simple text');
      expect(result).toEqual(['simple text']);
    });
  });
});
