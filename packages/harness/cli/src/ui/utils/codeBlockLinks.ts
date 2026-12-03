/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コードブロックの 1 行から http/https の URL を探し、
// クリック可能なリンクにする範囲（start〜end の文字位置）と URL を返す。
// 主な呼び出し元: CodeColorizer.tsx（構文ハイライト時に URL 部分を <Link> で包む）。
// 安全のため、制御文字やバックスラッシュを含むもの、URL として解析できないものは除外する。
export interface CodeBlockLink {
  start: number;
  end: number;
  href: string;
}

// 【補足】閉じ括弧 → 対応する開き括弧。URL の末尾に付いた閉じ括弧が URL の一部か、
// 外側の文章の括弧かを判定するために使う。
const closingPairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

export function findCodeBlockLinks(line: string): CodeBlockLink[] {
  const links: CodeBlockLink[] = [];
  // 【補足】正規表現の意味: 直前が英数字・コロン・スラッシュでない位置から始まる「http:// または https://」と、
  // それに続く空白・< > " ` 以外の文字列。g フラグ付きなので exec を繰り返すと次の一致に進む。
  const pattern = /(?<![\w:/])https?:\/\/[^\s<>"`]+/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(line)) !== null) {
    let href = match[0];
    const quote = line[match.index - 1];
    // 【補足】URL の直前がシングルクォートなら、次のシングルクォートまでを URL とし、検索位置もそこまで戻す。
    if (quote === "'") {
      href = href.split("'")[0];
      pattern.lastIndex = match.index + href.length;
    }
    const isQuoted =
      ["'", '"', '`'].includes(quote) &&
      line[match.index + href.length] === quote;

    // 【補足】例: "(see https://example.com/a)" の末尾の ")" は、URL 内で開き括弧より閉じ括弧が多いので取り除く。
    // 一方 "https://en.wikipedia.org/wiki/Foo_(bar)" のように括弧が対応していれば残す。
    while (href && !isQuoted) {
      const close = href.at(-1)!;
      const open = closingPairs[close];
      if (!open || href.split(close).length <= href.split(open).length) break;
      href = href.slice(0, -1);
    }

    // 【補足】ここから下は危険・不正な URL の除外: 制御文字、"https:///" のような 3 本スラッシュ、
    // バックスラッシュ、不正な % エンコード、ホスト名なしや http(s) 以外のプロトコル。
    // 端末のハイパーリンク機能に不正な文字列を渡さないための防御。
    const hasControls = [...href].some((char) => {
      const code = char.charCodeAt(0);
      return code < 32 || (code >= 127 && code <= 159);
    });
    if (
      /^https?:\/\/\//i.test(href) ||
      hasControls ||
      href.includes('\\') ||
      /%(?![\da-f]{2})/i.test(href)
    ) {
      continue;
    }
    try {
      const parsed = new URL(href);
      if (!parsed.hostname || !['http:', 'https:'].includes(parsed.protocol)) {
        continue;
      }
    } catch {
      continue;
    }
    links.push({ start: match.index, end: match.index + href.length, href });
  }
  return links;
}
