/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 既存メモリで使われているキーワードの一覧（語彙スナップショット）を
// プロンプト用の文字列に描画する。メモリを書く側のエージェント（writer）に渡し、新しいメモリでも
// 既存の表記に揃えたキーワードを使わせることで、検索（想起）時のヒット率を上げる狙い【推測】。
// 呼び出し元: packages/core/src/memory/extractionAgentPlanner.ts、dreamAgentPlanner.ts、
// user-dream-agent-planner.ts、remember.ts、metadata-migration.ts。
import { AUTO_MEMORY_SCOPES, type AutoMemoryScope } from './types.js';
import {
  normalizeAutoMemoryKeyword,
  type ScannedAutoMemoryDocument,
} from './structured-scan.js';

// 【補足】スナップショット全体の最大文字数と、スコープごとの予算のうち高頻度キーワード
// （stable）に割り当てる割合（70%、残り 30% は最近使われた低頻度キーワード（recent）用）。
const DEFAULT_MAX_CHARS = 8_000;
const HIGH_FREQUENCY_BUDGET_RATIO = 0.7;
const TRUNCATION_WARNING =
  '> WARNING: Keyword vocabulary snapshot was truncated.';

const SCOPE_ORDER: readonly AutoMemoryScope[] = AUTO_MEMORY_SCOPES;

// 【補足】キーワードごとの集計値。documentFrequency は出現した文書数、recencyMs はそのキーワードを
// 含む文書の最新の更新時刻（mtime）。
interface KeywordStats {
  value: string;
  normalized: string;
  documentFrequency: number;
  recencyMs: number;
}

interface WriterKeywordVocabularyOptions {
  scopes?: readonly AutoMemoryScope[];
}

// 【補足】他のメモリでも再利用する価値がある一般的なキーワードかを判定する。次は除外する:
// URL、パス区切りを含むもの、issue/PR 番号（"issue 123", "#123" など）、
// 全大文字の定数風識別子（例: "MAX_TURNS"）、括弧・ドット・"::" を含むコード風の表記。
// つまり特定の対象を指す固有の識別子は語彙として推奨しない。
function isReusableKeyword(keyword: string): boolean {
  const normalized = keyword.trim();
  if (!normalized) return false;
  if (/https?:\/\//i.test(normalized)) return false;
  if (/[\\/]/.test(normalized)) return false;
  if (/(?:^|\b)(?:issue|pr|pull request)\s*#?\d+\b/i.test(normalized)) {
    return false;
  }
  if (/^#\d+$/.test(normalized)) return false;
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(normalized)) return false;
  if (/[().]|::/.test(normalized)) return false;
  return true;
}

// 【補足】文書群からキーワードを集計する（大文字小文字を無視、同一文書内の重複は 1 回に数える）。
// 表示用の value には最初に現れた表記を使う。
function collectKeywordStats(
  docs: readonly ScannedAutoMemoryDocument[],
): KeywordStats[] {
  const stats = new Map<string, KeywordStats>();

  for (const doc of docs) {
    const seenInDoc = new Set<string>();
    for (const rawKeyword of doc.keywords) {
      const keyword = normalizeAutoMemoryKeyword(rawKeyword);
      const normalized = keyword.toLocaleLowerCase('en-US');
      if (!isReusableKeyword(keyword) || seenInDoc.has(normalized)) {
        continue;
      }
      seenInDoc.add(normalized);
      const existing = stats.get(normalized);
      if (existing) {
        existing.documentFrequency += 1;
        existing.recencyMs = Math.max(existing.recencyMs, doc.mtimeMs);
      } else {
        stats.set(normalized, {
          value: keyword,
          normalized,
          documentFrequency: 1,
          recencyMs: doc.mtimeMs,
        });
      }
    }
  }

  return [...stats.values()];
}

// 【補足】高頻度用の並び順: 出現文書数の多い順 → 新しい順 → 辞書順。
function sortHighFrequency(a: KeywordStats, b: KeywordStats): number {
  return (
    b.documentFrequency - a.documentFrequency ||
    b.recencyMs - a.recencyMs ||
    a.normalized.localeCompare(b.normalized)
  );
}

// 【補足】低頻度用の並び順: 新しい順 → 辞書順。
function sortRecentLowFrequency(a: KeywordStats, b: KeywordStats): number {
  return b.recencyMs - a.recencyMs || a.normalized.localeCompare(b.normalized);
}

// 【補足】候補を先頭から順に、描画後の文字数（"keyword (N)" と区切り ", " の 2 文字）が
// maxChars に収まる範囲で選ぶ。収まらない候補が出た時点で打ち切る。used は選択済みキーワードの
// 集合で、stable と recent の両方に同じキーワードが出ないようにするために共有される。
function takeWithinBudget(
  candidates: readonly KeywordStats[],
  maxChars: number,
  used: Set<string>,
): KeywordStats[] {
  const selected: KeywordStats[] = [];
  let chars = 0;
  for (const candidate of candidates) {
    if (used.has(candidate.normalized)) continue;
    const rendered = `${candidate.value} (${candidate.documentFrequency})`;
    const nextChars = chars + rendered.length + (selected.length > 0 ? 2 : 0);
    if (nextChars > maxChars) break;
    selected.push(candidate);
    used.add(candidate.normalized);
    chars = nextChars;
  }
  return selected;
}

function renderKeywords(keywords: readonly KeywordStats[]): string {
  return keywords
    .map((keyword) => `${keyword.value} (${keyword.documentFrequency})`)
    .join(', ');
}

// 【補足】語彙スナップショットを描画する。出力例:
//   ## Existing keyword vocabulary
//   ...
//   project scope:
//   stable: build cache (5), vitest (3)
//   recent: release notes (1)
//   omitted: 12 keywords due to budget
// 手順:
// 1. 指定スコープ（既定は全スコープ）ごとにキーワードを集計する。
// 2. 各スコープの見出し等の固定部分の最大文字数を先に差し引き、残りをスコープ数で等分する。
// 3. スコープごとに、出現 2 文書以上を stable、2 文書以下を recent の候補として予算内で選ぶ
//    （ちょうど 2 文書のものは両方の候補になるが、used により重複しない）。
// 4. それでも DEFAULT_MAX_CHARS を超えた場合は末尾を切り詰め、警告行を付ける。
export function renderWriterKeywordVocabularySnapshot(
  docs: readonly ScannedAutoMemoryDocument[],
  options: WriterKeywordVocabularyOptions = {},
): string {
  const requestedScopes = options.scopes ?? SCOPE_ORDER;
  const scopes = SCOPE_ORDER.filter((scope) => requestedScopes.includes(scope));
  const lines = [
    '## Existing keyword vocabulary',
    '',
    'Prefer reusing these canonical retrieval terms or short phrases when they match the memory meaning. Create a new discriminative term or phrase when none fits.',
  ];

  const scopedStats = scopes
    .map((scope) => ({
      scope,
      stats: collectKeywordStats(docs.filter((doc) => doc.scope === scope)),
    }))
    .filter(({ stats }) => stats.length > 0);
  // Worst-case cost of the per-scope frame the loop below emits: every label
  // present and `omitted` at its widest. This literal must mirror that frame —
  // if the wording below drifts, the budget stops covering the render and the
  // snapshot falls back to the raw slice at the end, cutting a scope mid-token.
  //
  // 日本語
  // 下のループが出力するスコープごとの枠（見出しやラベル）の最悪ケースの文字数。すべてのラベルが
  // 出力され、`omitted` の数値が最大桁になる場合を想定する。このリテラルはその枠と完全に
  // 一致させなければならない。下の文言がずれると予算が描画結果を賄えなくなり、スナップショットは
  // 最後の単純な切り詰めにフォールバックして、スコープの途中（トークンの途中）で切れてしまう。
  const structuralOverhead = scopedStats.reduce(
    (total, { scope, stats }) =>
      total +
      `\n\n${scope} scope:\nstable: \nrecent: \nomitted: ${stats.length} keywords due to budget`
        .length,
    0,
  );
  const scopeBudget = Math.floor(
    (DEFAULT_MAX_CHARS - lines.join('\n').length - structuralOverhead) /
      Math.max(1, scopedStats.length),
  );

  for (const { scope, stats } of scopedStats) {
    const highBudget = Math.floor(scopeBudget * HIGH_FREQUENCY_BUDGET_RATIO);
    const lowBudget = scopeBudget - highBudget;
    const used = new Set<string>();
    const high = takeWithinBudget(
      stats
        .filter((keyword) => keyword.documentFrequency >= 2)
        .sort(sortHighFrequency),
      highBudget,
      used,
    );
    const low = takeWithinBudget(
      stats
        .filter((keyword) => keyword.documentFrequency <= 2)
        .sort(sortRecentLowFrequency),
      lowBudget,
      used,
    );

    lines.push('', `${scope} scope:`);
    if (high.length > 0) {
      lines.push(`stable: ${renderKeywords(high)}`);
    }
    if (low.length > 0) {
      lines.push(`recent: ${renderKeywords(low)}`);
    }
    const omitted = stats.length - high.length - low.length;
    if (omitted > 0) {
      lines.push(`omitted: ${omitted} keywords due to budget`);
    }
  }

  const rendered = lines.join('\n').trim();
  if (rendered.length <= DEFAULT_MAX_CHARS) {
    return rendered;
  }
  const contentBudget = DEFAULT_MAX_CHARS - TRUNCATION_WARNING.length - 2;
  return `${rendered.slice(0, contentBudget).trimEnd()}\n\n${TRUNCATION_WARNING}`;
}
