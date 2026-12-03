/**
 * Split plain text into URL and non-URL segments so callers can render the URL
 * parts as anchors. Only explicit `http://` / `https://` URLs match — bare
 * domains and emails are left as text on purpose. The character set is an
 * allowlist of the ASCII URL grammar, so anything else — whitespace, markup
 * delimiters, CJK prose, emoji — terminates the match (`详情见https://a.com即可`
 * splits at the boundary, `https://a.com👍` does not absorb the emoji).
 * Trailing ASCII sentence punctuation, markdown emphasis delimiters (`*`,
 * `_`, `~`), and closing brackets with no matching opener inside the URL are
 * trimmed from it (so `https://en.wikipedia.org/wiki/Foo_(bar)` keeps its `)`
 * while `(see https://example.com/foo)` drops it, and `**https://a.com**`
 * sheds the asterisks). A match that trims down to the bare scheme
 * (`https://`) is not a URL and stays text.
 *
 * 日本語
 * プレーンテキストを URL 部分とそれ以外の部分に分割し、呼び出し側が URL 部分をリンク（`<a>`）として
 * 描画できるようにする。明示的な `http://` / `https://` の URL だけを対象とし、スキームのない
 * ドメインやメールアドレスは意図的にテキストのまま残す。使える文字は ASCII の URL 文法の
 * 許可リストなので、それ以外（空白、マークアップの区切り文字、中国語・日本語などの CJK の文章、
 * 絵文字）が来たらそこでマッチが終わる（`详情见https://a.com即可` は境界で分割され、
 * `https://a.com👍` は絵文字を取り込まない）。
 * 末尾の ASCII の文末句読点、Markdown の強調記号（`*`、`_`、`~`）、URL 内に対応する開き括弧のない
 * 閉じ括弧は URL から取り除く（そのため `https://en.wikipedia.org/wiki/Foo_(bar)` は `)` を残し、
 * `(see https://example.com/foo)` では落とし、`**https://a.com**` からはアスタリスクが外れる）。
 * 取り除いた結果がスキームだけ（`https://`）になったものは URL ではなくテキストのまま扱う。
 * 【補足】主な呼び出し元: components/messages/LinkifiedText.tsx（Markdown を通さない
 * テキストの中の URL をクリック可能にする）。
 */

// 【補足】分割結果の 1 片。type が 'url' の片だけをリンクとして描画する。

export interface LinkifySegment {
  type: 'text' | 'url';
  value: string;
}

// RFC 3986-ish ASCII URL grammar as an allowlist: alphanumerics, unreserved
// marks, sub-delims, and the gen-delims that can appear inside a URL. Anything
// outside it terminates the match — non-ASCII characters are percent-encoded
// in real URLs, so they fail closed to plain text.
// RFC 3986 風の ASCII URL 文法を許可リストとして表したもの: 英数字、非予約記号、sub-delims、
// そして URL 内に現れうる gen-delims。これ以外の文字が来たらマッチを終える。実際の URL では
// 非 ASCII 文字はパーセントエンコードされるので、そうでないものは安全側に倒してプレーンテキスト扱いになる。
// 【補足】`g` フラグ付き正規表現は lastIndex という状態を持ち、exec() を繰り返し呼ぶと
// 次のマッチへ進む（下の splitTextByUrls で利用）。
const URL_PATTERN = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]{}@!$&'()*+,;=%]+/gi;

// 【補足】URL の末尾から削る候補の記号（文末句読点と Markdown の強調記号）。
const TRAILING_PUNCT = new Set([...".,;:!?'*_~"]);

// 【補足】閉じ括弧 → 対応する開き括弧の対応表。
const PAIRED_CLOSERS: Record<string, string> = {
  ')': '(',
  ']': '[',
  '}': '{',
};

const HAS_HOST = /^https?:\/\/./i;

function countChar(text: string, char: string): number {
  let count = 0;
  for (const c of text) {
    if (c === char) count += 1;
  }
  return count;
}

function trimTrailing(url: string): string {
  // A trailing closer belongs to the URL only when an opener inside the URL
  // matches it; each pair's excess closers is counted once up front so the
  // loop below trims by index in O(n) total.
  // 末尾の閉じ括弧は、URL 内に対応する開き括弧があるときだけ URL の一部とみなす。
  // 括弧の種類ごとに「閉じ括弧の余り数（閉じ - 開き）」を最初に 1 回だけ数えておくので、
  // 下のループは位置をずらしながら削るだけで、全体で O(n) で済む。
  // 【補足】例: "https://a.com/x)" は ')' が 1 つ余るので削る。"…Foo_(bar)" は余り 0 なので残す。
  const excess: Record<string, number> = {};
  for (const [closer, opener] of Object.entries(PAIRED_CLOSERS)) {
    excess[closer] = countChar(url, closer) - countChar(url, opener);
  }
  let end = url.length;
  while (end > 0) {
    const last = url.charAt(end - 1);
    if (Object.hasOwn(excess, last)) {
      if (excess[last] <= 0) break;
      excess[last]--;
      end--;
      continue;
    }
    if (!TRAILING_PUNCT.has(last)) break;
    end--;
  }
  return url.slice(0, end);
}

// 【補足】手順:
// 1. URL_PATTERN で次の URL 候補を探す（lastIndex を 0 に戻してから開始。モジュール共有の
//    正規表現オブジェクトなので、前回の呼び出しの状態が残っていると途中から検索してしまうため）。
// 2. 末尾の余分な記号を削り、スキームだけになったら URL として扱わず読み飛ばす。
// 3. 直前の URL の終わり（cursor）から今回の開始位置までをテキスト片として追加し、続けて URL 片を追加。
// 4. 最後に残ったテキストを追加する。
// 削った末尾記号は cursor が URL の長さ分しか進まないので、次のテキスト片に含まれる。
export function splitTextByUrls(text: string): LinkifySegment[] {
  const segments: LinkifySegment[] = [];
  let cursor = 0;
  URL_PATTERN.lastIndex = 0;
  for (
    let match = URL_PATTERN.exec(text);
    match !== null;
    match = URL_PATTERN.exec(text)
  ) {
    const url = trimTrailing(match[0]);
    if (!HAS_HOST.test(url)) continue;
    const start = match.index;
    if (start > cursor) {
      segments.push({ type: 'text', value: text.slice(cursor, start) });
    }
    segments.push({ type: 'url', value: url });
    cursor = start + url.length;
  }
  if (cursor < text.length) {
    segments.push({ type: 'text', value: text.slice(cursor) });
  }
  return segments;
}
