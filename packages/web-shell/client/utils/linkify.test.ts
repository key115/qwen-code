// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { splitTextByUrls } from './linkify';

// 【補足】このファイルの役割: utils/linkify.ts の splitTextByUrls() のテスト。
// メッセージ本文中の http(s) URL を検出し、[{type:'text'}, {type:'url'}, ...] のセグメント配列に分割する。
// components/messages/LinkifiedText.tsx がこれを使って URL 部分だけをクリック可能なリンクにする。
// 難しいのは「URL の終わりをどこと判断するか」で、主な規則は以下:
//   - 末尾の句読点（ASCII の , . ! ? 等、全角の 。， 等）や Markdown の強調記号（** _ ~~）は URL から外す
//   - 括弧は対応が取れていれば URL に含め（Wikipedia の Foo_(bar) 等）、対応しない閉じ括弧は外す
//   - 許可文字リスト外の文字（" < > \ ^ ` | や CJK・絵文字・タイ文字）が来たら URL を打ち切る
// 誤るとリンク先が壊れたり、文章の一部がリンクに巻き込まれたりする。

describe('splitTextByUrls', () => {
  it('returns a single text segment when there is no URL', () => {
    expect(splitTextByUrls('hello world')).toEqual([
      { type: 'text', value: 'hello world' },
    ]);
  });

  it('returns an empty array for empty text', () => {
    expect(splitTextByUrls('')).toEqual([]);
  });

  it('splits an https URL from surrounding text', () => {
    expect(splitTextByUrls('see https://example.com/docs please')).toEqual([
      { type: 'text', value: 'see ' },
      { type: 'url', value: 'https://example.com/docs' },
      { type: 'text', value: ' please' },
    ]);
  });

  it('matches http URLs', () => {
    expect(splitTextByUrls('http://example.com')).toEqual([
      { type: 'url', value: 'http://example.com' },
    ]);
  });

  // 【補足】対象は http/https のみ。ftp やスキームなしのドメイン、メールアドレスはリンク化しない。
  it('does not match other schemes, bare domains, or emails', () => {
    for (const text of [
      'ftp://example.com/file',
      'www.example.com',
      'mail me at a@b.test',
    ]) {
      expect(splitTextByUrls(text)).toEqual([{ type: 'text', value: text }]);
    }
  });

  // 【補足】文末の句読点は URL の一部ではなく文章の一部とみなして切り離す（トリム）。
  it.each([',', '.', '!', '?', ';', ':', "'"])(
    'trims trailing ASCII punctuation %s',
    (punct) => {
      const text = `go https://example.com/foo${punct} end`;
      expect(splitTextByUrls(text)).toEqual([
        { type: 'text', value: 'go ' },
        { type: 'url', value: 'https://example.com/foo' },
        { type: 'text', value: `${punct} end` },
      ]);
    },
  );

  // The allowlist excludes seven printable ASCII characters outright; these
  // cases pin the termination (not the trimmer) for every one of them.
  // 許可リスト（URL に使える文字の集合）は印字可能 ASCII のうち 7 文字を最初から除外している。
  // これらのケースは、その 7 文字すべてについて（末尾トリムではなく）マッチの打ち切りで止まることを固定する。
  it.each(['"', '<', '>', '\\', '^', '`', '|'])(
    'terminates the match at markup delimiter %s',
    (d) => {
      const text = `go https://example.com/foo${d} end`;
      expect(splitTextByUrls(text)).toEqual([
        { type: 'text', value: 'go ' },
        { type: 'url', value: 'https://example.com/foo' },
        { type: 'text', value: `${d} end` },
      ]);
    },
  );

  // 【補足】Markdown の自動リンク記法 <https://...> の山括弧はリンク先に含めない。
  it('keeps the angle-bracket autolink form out of the href', () => {
    expect(splitTextByUrls('<https://example.com/a>')).toEqual([
      { type: 'text', value: '<' },
      { type: 'url', value: 'https://example.com/a' },
      { type: 'text', value: '>' },
    ]);
  });

  // 【補足】スキームの直前が単語境界でなくても検出する（中国語などは空白なしで URL が続くため）。
  it('needs no left boundary before the scheme', () => {
    expect(splitTextByUrls('xhttps://a.com')).toEqual([
      { type: 'text', value: 'x' },
      { type: 'url', value: 'https://a.com' },
    ]);
  });

  // Interior placement matters for the six that TRAILING_PUNCT also trims
  // (`: , ; ! * ~`): a trailing fixture for those would not discriminate the
  // character class. The other five are kept interior for a uniform fixture.
  // URL の途中に置くことが重要なのは、TRAILING_PUNCT（末尾トリム対象）にも含まれる 6 文字
  // （`: , ; ! * ~`）のため: それらを末尾に置いたテストでは、文字クラス（許可されているか）を判別できない。
  // 残りの 5 文字も、テストデータを統一するために途中に置いている。
  it.each([':', ',', ';', '!', '*', '$', '+', '-', '%', '~', '@'])(
    'keeps %s inside the URL',
    (c) => {
      const url = `https://example.com/a${c}b`;
      expect(splitTextByUrls(url)).toEqual([{ type: 'url', value: url }]);
    },
  );

  it('keeps the port in a host:port authority', () => {
    expect(splitTextByUrls('https://ci.example.com:8443/job/1')).toEqual([
      { type: 'url', value: 'https://ci.example.com:8443/job/1' },
    ]);
  });

  // 【補足】~~ は GitHub Flavored Markdown（GFM）の取り消し線記号なので、末尾の ~ は外す。
  it('trims a trailing tilde (GFM strikethrough delimiter)', () => {
    expect(splitTextByUrls('~~https://example.com~~')).toEqual([
      { type: 'text', value: '~~' },
      { type: 'url', value: 'https://example.com' },
      { type: 'text', value: '~~' },
    ]);
  });

  it('keeps an interior tilde', () => {
    expect(splitTextByUrls('https://example.com/~user')).toEqual([
      { type: 'url', value: 'https://example.com/~user' },
    ]);
  });

  // 【補足】括弧の対応チェック: URL 内に開き括弧がない閉じ括弧は外し、対応が取れている括弧は URL に残す。
  it.each([']', '}'])('trims an unmatched trailing bracket %s', (closer) => {
    const text = `(see https://example.com/foo${closer}`;
    expect(splitTextByUrls(text)).toEqual([
      { type: 'text', value: '(see ' },
      { type: 'url', value: 'https://example.com/foo' },
      { type: 'text', value: closer },
    ]);
  });

  it.each([']', '}'])('keeps a balanced bracket pair %s in the URL', (c) => {
    const o = c === ']' ? '[' : '{';
    const url = `https://example.com/a${o}0${c}`;
    expect(splitTextByUrls(`${url} end`)).toEqual([
      { type: 'url', value: url },
      { type: 'text', value: ' end' },
    ]);
  });

  // 【補足】以下、URL の直後に空白なしで続く CJK 文字・絵文字・タイ文字を URL に取り込まないこと。
  // 中国語の例文は「詳細は〜を参照」「〜で使えます」の意味。
  it('does not absorb CJK text written directly after the URL', () => {
    expect(splitTextByUrls('详情见https://example.com即可使用')).toEqual([
      { type: 'text', value: '详情见' },
      { type: 'url', value: 'https://example.com' },
      { type: 'text', value: '即可使用' },
    ]);
  });

  // 【補足】"https://" の後にホスト名がない（または句読点だけの）ものはリンク化しない。
  it('does not linkify a bare scheme', () => {
    for (const text of ['(https://)', 'https://.', 'https://，见下文']) {
      expect(splitTextByUrls(text)).toEqual([{ type: 'text', value: text }]);
    }
  });

  it('does not absorb an emoji written directly after the URL', () => {
    expect(splitTextByUrls('check https://example.com👍')).toEqual([
      { type: 'text', value: 'check ' },
      { type: 'url', value: 'https://example.com' },
      { type: 'text', value: '👍' },
    ]);
  });

  it('does not absorb Thai text written directly after the URL', () => {
    expect(splitTextByUrls('ดูhttps://example.comได้เลย')).toEqual([
      { type: 'text', value: 'ดู' },
      { type: 'url', value: 'https://example.com' },
      { type: 'text', value: 'ได้เลย' },
    ]);
  });

  // 【補足】アポストロフィは末尾ならトリム対象だが、途中にあれば URL の一部として残す。
  it("keeps an apostrophe inside the URL (L'Aquila)", () => {
    const url = "https://en.wikipedia.org/wiki/L'Aquila";
    expect(splitTextByUrls(url)).toEqual([{ type: 'url', value: url }]);
  });

  it('trims markdown emphasis delimiters around the URL', () => {
    expect(splitTextByUrls('see **https://example.com/docs** then')).toEqual([
      { type: 'text', value: 'see **' },
      { type: 'url', value: 'https://example.com/docs' },
      { type: 'text', value: '** then' },
    ]);
    expect(splitTextByUrls('_https://example.com/a_ and more')).toEqual([
      { type: 'text', value: '_' },
      { type: 'url', value: 'https://example.com/a' },
      { type: 'text', value: '_ and more' },
    ]);
  });

  it.each(['。', '，', '；', '：', '！', '？', '、'])(
    'trims trailing CJK punctuation %s',
    (punct) => {
      const text = `看 https://example.com/foo${punct}下一句`;
      expect(splitTextByUrls(text)).toEqual([
        { type: 'text', value: '看 ' },
        { type: 'url', value: 'https://example.com/foo' },
        { type: 'text', value: `${punct}下一句` },
      ]);
    },
  );

  // 【補足】"a())" のように対応する () の後に余分な ) が続く場合、余分な 1 つだけを外す。
  it('trims only the unmatched closer from a balanced-then-unmatched run', () => {
    expect(splitTextByUrls('(see https://x.com/a())')).toEqual([
      { type: 'text', value: '(see ' },
      { type: 'url', value: 'https://x.com/a()' },
      { type: 'text', value: ')' },
    ]);
  });

  it('keeps a balanced closing paren inside the URL', () => {
    expect(
      splitTextByUrls('https://en.wikipedia.org/wiki/Foo_(bar) done'),
    ).toEqual([
      { type: 'url', value: 'https://en.wikipedia.org/wiki/Foo_(bar)' },
      { type: 'text', value: ' done' },
    ]);
  });

  it('trims an unmatched closing paren after the URL', () => {
    expect(splitTextByUrls('(see https://example.com/foo)')).toEqual([
      { type: 'text', value: '(see ' },
      { type: 'url', value: 'https://example.com/foo' },
      { type: 'text', value: ')' },
    ]);
  });

  it('handles a URL ending in punctuation at end of text', () => {
    expect(splitTextByUrls('链接是 https://example.com/foo。')).toEqual([
      { type: 'text', value: '链接是 ' },
      { type: 'url', value: 'https://example.com/foo' },
      { type: 'text', value: '。' },
    ]);
  });

  it('splits multiple URLs in one message', () => {
    expect(
      splitTextByUrls('a https://one.example b https://two.example/x c'),
    ).toEqual([
      { type: 'text', value: 'a ' },
      { type: 'url', value: 'https://one.example' },
      { type: 'text', value: ' b ' },
      { type: 'url', value: 'https://two.example/x' },
      { type: 'text', value: ' c' },
    ]);
  });

  it('handles URLs at the start and end of text', () => {
    expect(splitTextByUrls('https://a.example mid https://b.example')).toEqual([
      { type: 'url', value: 'https://a.example' },
      { type: 'text', value: ' mid ' },
      { type: 'url', value: 'https://b.example' },
    ]);
  });

  it('preserves query strings and fragments', () => {
    const url = 'https://example.com/search?q=link&lang=zh#top';
    expect(splitTextByUrls(url)).toEqual([{ type: 'url', value: url }]);
  });
});
