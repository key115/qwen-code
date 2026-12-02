/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('HOOK_MATCHER');

// 【補足】このファイルの役割: フック設定の `matcher`（例: "Bash"、"read_.*|edit"、"*"）が、イベントの対象
// （ツール名など）にマッチするかを判定する。設定ファイルのフックとセッションフック、全イベントで同じ規則を使う。
// 主な呼び出し元: packages/core/src/hooks/hookPlanner.ts（実行するフックの選定）、
// packages/core/src/hooks/sessionHooksManager.ts、packages/cli/src/serve/hosted-hook-session.ts。
// 正規表現と「| 区切りのリスト」の両方を受け付けるため、`|` が区切りなのか正規表現の一部なのかを丁寧に判定している。

// 【補足】マッチ判定のオプション。
export interface HookPatternOptions {
  /**
   * Other exact names the subject is known by, such as tool display names and
   * legacy aliases. They only match exactly, never through a regex, so an
   * alias cannot widen what a regex matches.
   *
   * 日本語
   * 対象の別名（ツールの表示名や旧来の別名など）。これらは完全一致でのみマッチし、正規表現では照合しない。
   * そのため別名によって正規表現のマッチ範囲が広がることはない。
   */
  aliases?: readonly string[];
}

/**
 * Splits a matcher at the pipes that separate list entries. A pipe escaped by
 * a backslash, or inside `[...]` or a group, is part of the regular expression,
 * so it does not split and the spaces around it stay. Backslashes are read in
 * pairs: in `C:\\temp\\|D:\\data` the pipe follows an escaped backslash, so it
 * does separate entries.
 *
 * 日本語
 * matcher を、リストの要素を区切るパイプ（`|`）の位置で分割する。バックスラッシュでエスケープされたパイプや、
 * `[...]`（文字クラス）やグループ `(...)` の中のパイプは正規表現の一部なので分割せず、その周りの空白も残す。
 * バックスラッシュは 2 文字ずつ組で読む: `C:\\temp\\|D:\\data` ではパイプはエスケープされたバックスラッシュの後に
 * あるだけなので、要素を区切る。
 * 【補足】1 文字ずつ走査する簡易な状態機械（escaped / inCharacterClass / groupDepth の 3 状態）で実装している。
 */
export function splitListEntries(pattern: string): string[] {
  const entries: string[] = [];
  let current = '';
  let escaped = false;
  let inCharacterClass = false;
  let groupDepth = 0;
  for (const char of pattern) {
    if (escaped) {
      escaped = false;
    } else if (char === '\\') {
      escaped = true;
    } else if (inCharacterClass) {
      inCharacterClass = char !== ']';
    } else if (char === '[') {
      inCharacterClass = true;
    } else if (char === '(') {
      groupDepth++;
    } else if (char === ')') {
      groupDepth = Math.max(0, groupDepth - 1);
    } else if (char === '|' && groupDepth === 0) {
      entries.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  entries.push(current);
  return entries;
}

/**
 * Removes padding whitespace around the whole matcher without eating
 * whitespace the expression escapes: a trailing whitespace char preceded by
 * an odd number of backslashes is part of the regular expression (`\.env\ `
 * matches "a.env "), so trimming it would leave a trailing backslash that
 * fails to compile. An even number of backslashes is an escaped backslash, so
 * the whitespace after it stays padding. Leading escaped whitespace starts
 * with a backslash, so `trimStart` can never touch it.
 *
 * 日本語
 * matcher 全体の前後の余白を取り除く。ただし正規表現がエスケープしている空白は削らない:
 * 奇数個のバックスラッシュが前にある末尾の空白文字は正規表現の一部であり（`\.env\ ` は "a.env " にマッチする）、
 * それを削るとコンパイルできない末尾バックスラッシュが残ってしまう。偶数個のバックスラッシュはエスケープされた
 * バックスラッシュなので、その後の空白は単なる余白のまま。先頭のエスケープされた空白はバックスラッシュで始まるので、
 * `trimStart` がそれに触れることはない。
 */
function trimMatcherEdges(matcher: string): string {
  let end = matcher.length;
  while (end > 0 && /\s/.test(matcher[end - 1])) {
    let backslashes = 0;
    for (let i = end - 2; i >= 0 && matcher[i] === '\\'; i--) {
      backslashes++;
    }
    if (backslashes % 2 === 1) {
      break;
    }
    end--;
  }
  return matcher.slice(0, end).trimStart();
}

/**
 * Removes the padding around a list entry. Trailing whitespace preceded by an
 * odd run of backslashes is escaped, so it belongs to the expression and
 * stays; after an even run the backslashes escape each other, so `C:\\ `
 * still trims to `C:\\`. Leading whitespace is always padding, because an
 * escaped leading space starts with its backslash.
 *
 * 日本語
 * リスト要素の前後の余白を取り除く。奇数個連続したバックスラッシュが前にある末尾の空白はエスケープされているので
 * 正規表現に属し、残す。偶数個の場合はバックスラッシュ同士がエスケープし合うので、`C:\\ ` は `C:\\` に削られる。
 * 先頭の空白は常に余白とみなす。エスケープされた先頭の空白はバックスラッシュから始まるため。
 */
function trimEntryEdges(entry: string): string {
  const start = entry.length - entry.trimStart().length;
  let end = entry.length;
  while (end > start && /\s/.test(entry[end - 1])) {
    let backslashes = 0;
    while (entry[end - 2 - backslashes] === '\\') {
      backslashes++;
    }
    if (backslashes % 2 === 1) {
      break;
    }
    end--;
  }
  return entry.slice(start, end);
}

/**
 * Tests a hook `matcher` against the value an event is matched on, using the
 * same rules for every event and for both settings and session hooks:
 *
 * - An empty matcher, `*` or `.*` matches everything.
 * - The matcher matches the subject or an alias exactly.
 * - Unless the whole matcher starts with `^` or `(`, a `|`-separated list
 *   matches when any entry, with surrounding spaces removed, is `*`, `.*`, or
 *   exactly the subject or an alias. Only a `|` outside `[...]` and groups
 *   and not escaped by a backslash separates entries: the pipes in
 *   `notes\|todo\.md`, `foo[ |]bar` and `a(b | c)` belong to the expression,
 *   spaces around them included. Entries are never compiled on their own.
 *   An escaped space at an entry's edge, as in `\.env\ |\.pem`, is kept.
 * - Otherwise the matcher is an unanchored regular expression tested against
 *   the subject only; aliases are never matched through a regex. For a list
 *   that does not start with `^` or `(`, the expression is rebuilt from the
 *   trimmed, non-empty entries, so a stray `|` never turns it into a
 *   match-all and a matcher made only of `|` matches nothing. A matcher that
 *   starts with `^` or `(` is compiled as written, so a trailing `|` there
 *   does match everything. An invalid expression matches nothing further.
 *
 * 日本語
 * フックの `matcher` を、イベントの照合対象の値と照合する。すべてのイベント、設定ファイルのフックとセッションフックの
 * 両方で同じ規則を使う:
 * - 空の matcher、`*`、`.*` はすべてにマッチする。
 * - matcher が対象または別名に完全一致すればマッチする。
 * - matcher 全体が `^` か `(` で始まらない限り、`|` 区切りのリストは、前後の空白を除いたいずれかの要素が
 *   `*`、`.*`、または対象/別名と完全一致すればマッチする。要素を区切るのは、`[...]` やグループの外にあり、
 *   バックスラッシュでエスケープされていない `|` だけ: `notes\|todo\.md`、`foo[ |]bar`、`a(b | c)` のパイプは
 *   周りの空白も含めて正規表現に属する。要素が単独でコンパイルされることはない。
 *   `\.env\ |\.pem` のように要素の端にあるエスケープされた空白は残す。
 * - それ以外の場合、matcher はアンカー無しの正規表現として対象だけに照合する（別名は正規表現では照合しない）。
 *   `^` や `(` で始まらないリストは、空白を除いた空でない要素から正規表現を組み直すので、余計な `|` で
 *   「何にでもマッチ」になることはなく、`|` だけの matcher は何にもマッチしない。`^` や `(` で始まる matcher は
 *   書かれたままコンパイルされるので、末尾の `|` はすべてにマッチしてしまう。不正な正規表現はそれ以上何にもマッチしない。
 * 【補足】例: matcher "Bash" は対象 "Bash" に完全一致。"read_.* | edit" は正規表現 "read_.*|edit" として扱われ、
 * "read_file" にもマッチする。アンカー無しなので "Bash" は "MyBashTool" にも部分一致する点に注意。
 */
export function matchesHookPattern(
  matcher: string,
  subject: string,
  options: HookPatternOptions = {},
): boolean {
  const pattern = trimMatcherEdges(matcher);
  if (pattern === '' || pattern === '*' || pattern === '.*') {
    return true;
  }

  const exactTargets = [subject, ...(options.aliases ?? [])];
  if (exactTargets.includes(pattern)) {
    return true;
  }

  let expression = pattern;
  if (
    pattern.includes('|') &&
    !pattern.startsWith('^') &&
    !pattern.startsWith('(')
  ) {
    // Split only where a pipe separates list entries, and compare and rebuild
    // from the same trimmed entries, so `read_.* | edit` reads as
    // `read_.*|edit` while `foo[ |]bar` keeps its space.
    //
    // 日本語
    // パイプがリスト要素を区切る位置でだけ分割し、比較と組み直しに同じ（空白除去済みの）要素を使う。
    // これにより `read_.* | edit` は `read_.*|edit` として読まれ、`foo[ |]bar` は空白を保つ。
    const alternatives = splitListEntries(pattern)
      .map((entry) => trimEntryEdges(entry))
      .filter((entry) => entry !== '');
    if (
      alternatives.some(
        (entry) =>
          entry === '*' || entry === '.*' || exactTargets.includes(entry),
      )
    ) {
      return true;
    }
    if (alternatives.length === 0) {
      return false;
    }
    // Only empty entries are dropped; a pipe inside a group or class was never
    // split, so `a(b|c)|` rebuilds as `a(b|c)`.
    //
    // 日本語
    // 取り除くのは空の要素だけ。グループや文字クラス内のパイプはそもそも分割されていないので、
    // `a(b|c)|` は `a(b|c)` として組み直される。
    expression = alternatives.join('|');
  }

  try {
    return new RegExp(expression).test(subject);
  } catch (error) {
    debugLogger.warn(
      `Invalid regex in hook matcher "${pattern}" for "${subject}": ${error}`,
    );
    return false;
  }
}
