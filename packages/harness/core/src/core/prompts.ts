/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話圧縮（compaction）まわりのプロンプト文字列を扱う。
// - getCompressionPrompt(): 圧縮（要約）を依頼するときのシステムプロンプトを返す。
// - parseCompactSummary() / formatCompactSummary(): モデルが返した要約テキストから
//   <analysis>（思考過程）を除き、<summary> の中身を整形して取り出す。
// - getCompactSummaryUserMessage(): 要約を「前の会話の続きです」という前置き付きの
//   ユーザーメッセージに包み、圧縮後の履歴の先頭に置けるようにする。
import type { Config } from '../config/config.js';
import * as snippets from '../prompts/snippets.js';

/**
 * Provides the system prompt for the history compression process.
 *
 * 日本語
 * 履歴圧縮処理で使うシステムプロンプトを返す。
 * 【補足】承認済みのプラン（plan モードで承認された計画）のファイルパスを渡し、要約に計画を含められるようにする。
 * omitAnalysis = true なら <analysis> ブロックを書かせない版のプロンプトになる。
 */
export function getCompressionPrompt(config: Config, omitAnalysis = false): string {
  return snippets.getCompressionPrompt(config.getApprovedPlanPath(), omitAnalysis);
}

// --- Internal Helpers ---
// --- 内部ヘルパー ---

// 【補足】CompactSummaryParseMode: 要約テキストのタグの付き方を表す（記録・計測用のメタデータ）。
// paired = <summary>...</summary> が揃っている / open_only = 開始タグのみ / close_only = 終了タグのみ /
// plain = タグなし / empty = 空文字。
// Exclude<T, 'empty'> はユニオン型から 'empty' を除いた型を作るユーティリティ型。

export type CompactSummaryParseMode =
  | 'paired'
  | 'open_only'
  | 'close_only'
  | 'plain'
  | 'empty';

export type CompactSummaryParseResult =
  | { summary: string; mode: Exclude<CompactSummaryParseMode, 'empty'> }
  | { summary: null; mode: 'empty' };

/**
 * Compact formatter: remove only the first
 * case-sensitive paired analysis block, then format the first paired summary.
 * Validate text before formatting; even an empty formatted result is accepted.
 * Parse modes are metadata only and never impose a tag requirement.
 *
 * 日本語
 * 圧縮結果の整形処理: 大文字小文字を区別して最初に見つかった対の analysis ブロックだけを削除し、
 * 最初に見つかった対の summary ブロックを整形する。整形の前に空でないかを検証し、
 * 整形後の結果が空でも受け入れる。パースモードはメタデータにすぎず、タグの存在を必須にはしない。
 *
 * 【補足】処理手順:
 * 1. 入力が空白のみなら { summary: null, mode: 'empty' } を返す。
 * 2. 最初の <analysis>...</analysis> を削除する（[\s\S]*? は改行を含む最短一致）。
 * 3. タグの有無から mode を判定する。
 * 4. 最初の <summary>本文</summary> を "Summary:\n本文" に置き換え、3 行以上の空行を 1 行の空行に詰める。
 * 例: "<analysis>考察</analysis><summary> A </summary>" → { summary: "Summary:\nA", mode: 'paired' }
 */
export function parseCompactSummary(raw: string): CompactSummaryParseResult {
  if (!raw.trim()) return { summary: null, mode: 'empty' };

  const withoutAnalysis = raw.replace(/<analysis>[\s\S]*?<\/analysis>/, '');
  const summaryBlock = /<summary>([\s\S]*?)<\/summary>/;
  const mode = summaryBlock.test(withoutAnalysis)
    ? 'paired'
    : withoutAnalysis.includes('<summary>')
      ? 'open_only'
      : withoutAnalysis.includes('</summary>')
        ? 'close_only'
        : 'plain';

  const summary = withoutAnalysis
    .replace(
      summaryBlock,
      (_match, content: string) => `Summary:\n${content.trim()}`,
    )
    .replace(/\n\n+/g, '\n\n')
    .trim();

  return { summary, mode };
}

/** Returns only the formatted summary for callers that do not need its mode. （mode が不要な呼び出し側向けに、整形済みの要約だけを返す） */
export function formatCompactSummary(raw: string): string | null {
  return parseCompactSummary(raw).summary;
}

export interface CompactSummaryMessageOptions {
  /**
   * Auto compact: suppress follow-up questions and resume
   * directly. Appends the "Continue the conversation from where it left off…"
   * block that is always included on auto-compact.
   *
   * 日本語
   * 自動圧縮用: 追加の質問を抑止し、そのまま作業を再開させる。自動圧縮では常に含まれる
   * 「Continue the conversation from where it left off…」のブロックを末尾に付ける。
   */
  suppressFollowUpQuestions?: boolean;
  /**
   * Full transcript path the model can reference if it needs pre-compaction
   * details (exact code snippets, error messages, etc.).
   *
   * 日本語
   * 圧縮前の詳細（正確なコード断片やエラーメッセージなど）が必要になったときにモデルが参照できる、
   * 全文トランスクリプトのファイルパス。
   */
  transcriptPath?: string;
}

/**
 * Wraps a formatted compact summary with a human-readable preamble that
 * tells the model it is resuming a compacted conversation.
 *
 * Used by:
 *   - `buildPostCompactHistory()` in compact-utils.ts (fork-compact path)
 *     → passes `{ suppressFollowUpQuestions: true }`
 *
 * 日本語
 * 整形済みの圧縮要約を、「圧縮された会話を再開している」ことをモデルに伝える人間が読める前置きで包む。
 *
 * 利用箇所:
 *   - compact-utils.ts の `buildPostCompactHistory()`（フォーク圧縮の経路）
 *     → `{ suppressFollowUpQuestions: true }` を渡す
 * 【補足】これが無いと、モデルは要約を「ユーザーの新しい依頼」と誤解して要約に返答したり、
 * ユーザーに確認の質問をしたりして作業が止まる。
 */
export function getCompactSummaryUserMessage(
  summary: string,
  options: CompactSummaryMessageOptions = {},
): string {
  const parts: string[] = [
    'This session is being continued from a previous conversation that ran out of context.',
    'The summary below covers the earlier portion of the conversation.',
    '',
    summary,
  ];

  if (options.transcriptPath) {
    parts.push(
      '',
      `If you need specific details from before compaction (like exact code snippets, error messages, ` +
        `or content you generated), read the full transcript at: ${options.transcriptPath}`,
    );
  }

  if (options.suppressFollowUpQuestions) {
    parts.push(
      '',
      'Continue the conversation from where it left off without asking the user any further questions.',
      'Resume directly — do not acknowledge the summary, do not recap what was happening, ' +
        'do not preface with "I\'ll continue" or similar.',
      'Pick up the last task as if the break never happened.',
    );
  }

  return parts.join('\n');
}
