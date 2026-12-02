/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: メモリのインデックスファイル MEMORY.md（各トピックファイルへの
// リンク一覧）の大きさを制限する「予算（budget）」と、エントリ行の整形・解析を提供する。
// MEMORY.md はシステムプロンプトに注入されるため、大きすぎるとコンテキストウィンドウを圧迫する。
// 主な呼び出し元: ./indexer.ts（MEMORY.md の生成・書き込み時のトリミング）、
// ./prompt.ts（プロンプトへ読み込む際のトリミングと getProjectIndexBudget）。

// 【補足】1 エントリ行の推奨最大文字数 / 最大行数 / 全体の最大文字数。
// SMALL_CONTEXT_WINDOW 未満のモデルでは予算を半分にする。
export const MAX_INDEX_LINE_CHARS = 150;
export const MAX_INDEX_LINES = 200;
export const MAX_INDEX_CHARS = 25_000;
const SMALL_CONTEXT_WINDOW = 128_000;

// 【補足】コンテキストウィンドウ（トークン数）が 128K 未満と分かっている場合は行数・文字数の予算を半分に、
// 不明（undefined や 0 以下）なら通常予算を返す。
export function getProjectIndexBudget(contextWindowSize?: number): {
  maxLines: number;
  maxChars: number;
} {
  const small =
    contextWindowSize !== undefined &&
    contextWindowSize > 0 &&
    contextWindowSize < SMALL_CONTEXT_WINDOW;
  return small
    ? { maxLines: MAX_INDEX_LINES / 2, maxChars: MAX_INDEX_CHARS / 2 }
    : { maxLines: MAX_INDEX_LINES, maxChars: MAX_INDEX_CHARS };
}

// 【補足】MEMORY.md が予算超過で切り詰められた／全トピックを列挙できなかったときに付ける警告文。
// *_START は既存ファイル中の警告を検出・除去するための先頭部分としても使われる（indexer.ts 等）。
export const INDEX_TRUNCATION_NOTICE_START =
  '\n\n> WARNING: MEMORY.md is too large; only part of it was written.';
export const INDEX_SCAN_CAP_NOTICE_START =
  '\n\n> WARNING: MEMORY.md does not list every topic file.';
export const INDEX_TRUNCATION_WARNING = `${INDEX_TRUNCATION_NOTICE_START.trimStart()} Keep index entries concise and move detail into topic files.`;
export const INDEX_TRUNCATION_NOTICE = `\n\n${INDEX_TRUNCATION_WARNING}`;

// 【補足】切り捨てたエントリを診断文で名前付き表示する最大件数（残りは "+N more"）と、
// その診断文全体の最大長（各名前 60 文字 + 引用符・区切り 4 文字 ×3 + 固定部 80 文字）。
export const MAX_NAMED_DROPPED_ENTRIES = 3;
const MAX_DROPPED_ENTRY_NAME_CHARS = 60;
export const MAX_DROPPED_INDEX_DESCRIPTION_CHARS =
  MAX_NAMED_DROPPED_ENTRIES * (MAX_DROPPED_ENTRY_NAME_CHARS + 4) + 80;
const INDEX_ENTRY_TITLE = /^\s*-\s*\[([^\]]+)\]/;

// 【補足】切り捨てた行から表示名を作る。"- [タイトル](file.md)" 形式ならタイトル、そうでなければ行全体。
// 60 文字を超えたら 59 文字 + "…" に短縮する。
function droppedEntryName(line: string): string {
  const title = INDEX_ENTRY_TITLE.exec(line)?.[1]?.trim();
  const text = title || line.trim();
  if (text.length <= MAX_DROPPED_ENTRY_NAME_CHARS) {
    return text;
  }
  let head = text.slice(0, MAX_DROPPED_ENTRY_NAME_CHARS - 1);
  // Do not split an astral character at the diagnostic's name limit.
  // 診断メッセージの名前上限で、アストラル文字（サロゲートペアで表現される絵文字など）を分断しない。
  // 【補足】JS の文字列は UTF-16 単位なので、末尾が上位サロゲート（0xD800〜0xDBFF）なら 1 単位削る。
  const lastUnit = head.charCodeAt(head.length - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    head = head.slice(0, -1);
  }
  return `${head}…`;
}

// 【補足】" Dropped 5 of 40 entries: "A", "B", "C", +2 more." のような診断文を作る。
// 空行を除いた削除行が無ければ空文字列を返す。unit で "entries" / "topic files" を切り替える。
// droppedCount は indexer.ts の describeScanOmissions() が、先頭 3 件だけ整形した行と総数を渡すときに使う。
/** `droppedCount` includes omissions beyond a caller's preformatted sample. （`droppedCount` は、呼び出し元が事前に整形して渡したサンプル以外の省略分も含む総数。） */
export function describeDroppedIndexEntries(
  dropped: readonly string[],
  total: number,
  unit: 'entries' | 'topic files' = 'entries',
  droppedCount?: number,
): string {
  const removed = dropped.filter((line) => line.trim().length > 0);
  if (removed.length === 0) {
    return '';
  }
  const names = removed
    .slice(0, MAX_NAMED_DROPPED_ENTRIES)
    .map((line) => `"${droppedEntryName(line)}"`)
    .join(', ');
  const count = droppedCount ?? removed.length;
  const rest = count - Math.min(removed.length, MAX_NAMED_DROPPED_ENTRIES);
  return ` Dropped ${count} of ${total} ${unit}: ${names}${
    rest > 0 ? `, +${rest} more` : ''
  }.`;
}

// 【補足】インデックス 1 行の書式: "- [タイトル](file.md) — 説明（フック） (also: a.md, b.md)"。
// INDEX_HOOK_SEPARATOR はリンクと説明の区切り、INDEX_ALSO_OPEN は関連ファイル列挙の開始。
export const INDEX_HOOK_SEPARATOR = ' — ';
export const INDEX_ALSO_OPEN = ' (also: ';

// 【補足】インデックス行を 3 部品に分解した表現。description が undefined なら区切りごと無し、
// '' なら区切り（" —"）だけある状態を表す。
interface IndexEntry {
  link: string;
  description: string | undefined;
  suffix: string;
}

// 【補足】IndexEntry を 1 行の文字列に戻す（parseIndexEntry の逆変換）。引数は分割代入で受け取っている。
export function formatIndexEntry({
  link,
  description,
  suffix,
}: IndexEntry): string {
  return `${link}${description === undefined ? '' : `${INDEX_HOOK_SEPARATOR}${description}`}${suffix}`;
}

// 【補足】インデックス行を解析する。手順:
// 1. 先頭の "- [タイトル](パス)" をリンク部分として取り出す（無ければ undefined）
// 2. 末尾の " (also: x.md, y.md)" を suffix として取り出す
// 3. 残りをフック（説明）とし、" — " で始まるなら description に。形式外なら undefined
// 説明文の途中に " (also: " が紛れていると曖昧になるため、その場合も undefined を返す。
export function parseIndexEntry(line: string): IndexEntry | undefined {
  const trimmed = line.trimEnd();
  const link = /^-\s+\[(?:(?!\]\().)+\]\([^()\s]+\)/.exec(trimmed)?.[0];
  if (!link) {
    return undefined;
  }
  const rest = trimmed.slice(link.length);
  const suffix =
    / \(also: [^()\s,]+\.md(?:, [^()\s,]+\.md)*\)[.!?]*$/i.exec(rest)?.[0] ??
    '';
  const hook = rest.slice(0, rest.length - suffix.length);
  if (hook.includes(INDEX_ALSO_OPEN)) {
    return undefined;
  }
  if (hook === '') {
    return { link, description: undefined, suffix };
  }
  if (hook === INDEX_HOOK_SEPARATOR.trimEnd()) {
    return { link, description: '', suffix };
  }
  if (!hook.startsWith(INDEX_HOOK_SEPARATOR)) {
    return undefined;
  }
  return { link, description: hook.slice(INDEX_HOOK_SEPARATOR.length), suffix };
}

// 【補足】trimIndexToBudgetDetailed の戻り値。
export interface IndexTrimResult {
  /** Surviving entries, in index order. （残ったエントリ。インデックス内の元の順序のまま。） */
  content: string;
  /** Entries removed by the line cap or the character budget, in index order. （行数上限または文字数予算で削除されたエントリ。元の順序のまま。） */
  dropped: readonly string[];
}

// 【補足】インデックス行の配列を行数・文字数予算に収める。
// - まず maxLines を超える行は無条件に削除（overLineCap）
// - 残りが maxChars 以内ならそのまま返す
// - 超える場合は貪欲法で残す行を選ぶ:
//   区間 [0, priorityPrefixLength)（優先区間）→ 残り区間 の順に、それぞれ
//   「150 文字以下の短い行」→「長い行」の 2 パスで、予算に収まる行を採用する。
//   最後に元の順序へ戻して surviving/dropped に振り分ける。
// これにより、長いリンク 1 本のために多数の短いエントリが押し出されることを防ぐ。
export function trimIndexToBudgetDetailed(
  lines: readonly string[],
  priorityPrefixLength = 0,
  maxLines = MAX_INDEX_LINES,
  maxChars = MAX_INDEX_CHARS,
): IndexTrimResult {
  const entries = lines.slice(0, maxLines);
  const overLineCap = lines.slice(maxLines);
  const raw = entries.join('\n');
  if (raw.length <= maxChars) {
    return { content: raw, dropped: overLineCap };
  }

  // Reserve space for ordinary entries before long links, then restore order.
  // 長いリンクより先に通常のエントリの領域を確保し、その後で元の順序に戻す。
  const kept = new Set<number>();
  let size = 0;
  // Imported user entries may use spare capacity, but must not displace
  // native entries, including long links the ordinary pass reserves last.
  //
  // 日本語
  // 取り込み（import）されたユーザーエントリは余った容量を使ってよいが、ネイティブのエントリ
  // （通常パスが最後に確保する長いリンクも含む）を押し出してはならない。
  // 【補足】indexer.ts の buildManagedAutoMemoryIndex() がネイティブのエントリを先頭に並べ替え、
  // 最初の取り込みエントリの位置を priorityPrefixLength として渡す。
  const boundary = Math.min(priorityPrefixLength, entries.length);
  for (const [start, end] of [
    [0, boundary],
    [boundary, entries.length],
  ]) {
    for (const limit of [MAX_INDEX_LINE_CHARS, maxChars]) {
      for (let index = start; index < end; index++) {
        const line = entries[index];
        if (kept.has(index) || line.length > limit) {
          continue;
        }
        const next = size + (kept.size > 0 ? 1 : 0) + line.length;
        if (next > maxChars) {
          continue;
        }
        size = next;
        kept.add(index);
      }
    }
  }
  const surviving: string[] = [];
  const dropped: string[] = [];
  for (const [index, line] of entries.entries()) {
    (kept.has(index) ? surviving : dropped).push(line);
  }
  return {
    content: surviving.join('\n'),
    dropped: [...dropped, ...overLineCap],
  };
}

// 【補足】trimIndexToBudgetDetailed の簡易版。残った内容の文字列だけを返す（既定の予算を使用）。
export function trimIndexToBudget(
  lines: readonly string[],
  priorityPrefixLength = 0,
): string {
  return trimIndexToBudgetDetailed(lines, priorityPrefixLength).content;
}
