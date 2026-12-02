/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionListItem } from '@qwen-code/qwen-code-core';
import { getCachedStringWidth } from './textUtils.js';

// 【補足】このファイルの役割: セッション選択画面（`/resume` 等のセッションピッカー）で使う
// 小さなユーティリティ群。ページング状態の型、表示幅に合わせた文字列の切り詰め、
// ブランチ/検索語によるセッションの絞り込み、メッセージ数の表示文字列を提供する。
// 主な利用元: packages/cli/src/ui/hooks/useSessionPicker.ts、
// packages/cli/src/ui/components/SessionPicker.tsx、packages/cli/src/ui/opentui/session-picker.tsx。

// 【補足】書記素（grapheme＝利用者が 1 文字と認識する単位。絵文字や結合文字を含む）単位で
// 文字列を分割する Intl.Segmenter。String の length（UTF-16 コード単位）で切ると絵文字が
// 途中で壊れるため、これを使う。
const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: 'grapheme',
});

/**
 * State for managing loaded sessions in the session picker.
 *
 * 日本語
 * セッションピッカーで読み込み済みのセッションを管理するための状態。
 * 【補足】hasMore は続きのページがあるか、nextCursor は次ページ取得に渡すカーソル。
 */
export interface SessionState {
  sessions: SessionListItem[];
  hasMore: boolean;
  /** Opaque continuation token from {@link ListSessionsResult.nextCursor}. （{@link ListSessionsResult.nextCursor} から得た、中身を解釈しない継続トークン） */
  nextCursor?: number | string;
}

/**
 * Page size for loading sessions.
 *
 * 日本語
 * セッションを読み込む際の 1 ページあたりの件数。
 */
export const SESSION_PAGE_SIZE = 20;

/**
 * Truncates text to fit within a given width, adding ellipsis if needed.
 *
 * 日本語
 * 指定した表示幅に収まるようテキストを切り詰め、必要なら省略記号（...）を付ける。
 * 【補足】1 行目だけを対象にする。幅は全角文字＝2 桁などの「ターミナル上の表示幅」で数える。
 * 幅が 3 以下なら "..." を付ける余地が無いので単純に切るだけ。
 */
export function truncateText(text: string, maxWidth: number): string {
  const widthLimit = Math.max(0, Math.floor(maxWidth));
  if (widthLimit === 0) {
    return '';
  }

  const firstLine = text.split(/\r?\n/, 1)[0];
  if (getCachedStringWidth(firstLine) <= widthLimit) {
    return firstLine;
  }

  if (widthLimit <= 3) {
    return truncateToDisplayWidth(firstLine, widthLimit);
  }

  return `${truncateToDisplayWidth(firstLine, widthLimit - 3)}...`;
}

// 【補足】書記素ごとに表示幅を足していき、maxWidth を超える直前までの文字列を返す。
function truncateToDisplayWidth(text: string, maxWidth: number): string {
  let width = 0;
  let result = '';

  for (const { segment } of graphemeSegmenter.segment(text)) {
    const segmentWidth = getCachedStringWidth(segment);
    if (width + segmentWidth > maxWidth) {
      break;
    }
    result += segment;
    width += segmentWidth;
  }

  return result;
}

/**
 * Returns true when the session matches the query as a substring on any of:
 * customTitle, first prompt, Goal objective, gitBranch.
 *
 * Empty queries match everything. The query is expected pre-normalized —
 * `filterSessions` does the trim+lowercase once before the per-session
 * loop, so this helper can do straight `includes()` checks per haystack.
 *
 * 日本語
 * customTitle、最初のプロンプト、Goal の目的、gitBranch のいずれかに検索語が部分文字列として
 * 含まれていれば true を返す。
 *
 * 空の検索語はすべてに一致する。検索語は正規化済みであることを前提とする。
 * `filterSessions` がセッションごとのループの前に trim と小文字化を一度だけ行うので、
 * このヘルパーは検索対象（haystack）ごとに単純な `includes()` で判定できる。
 */
function matchesQuery(
  session: SessionListItem,
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true;
  const haystacks: Array<string | undefined> = [
    session.customTitle,
    session.prompt,
    session.goalObjective,
    session.gitBranch,
  ];
  for (const h of haystacks) {
    if (h && h.toLowerCase().includes(normalizedQuery)) return true;
  }
  return false;
}

/**
 * Filters sessions by branch and/or a free-text query.
 *
 * Branch filter and query filter compose (AND): when both are active, a
 * session must satisfy both. Query is matched case-insensitively against
 * customTitle, prompt, Goal objective, and gitBranch — branch is included in
 * query matching so users can type a branch name without first toggling
 * branch-filter.
 *
 * 日本語
 * ブランチと（または）自由入力の検索語でセッションを絞り込む。
 *
 * ブランチフィルタと検索語フィルタは AND で組み合わさる。両方有効なら、セッションは両方を
 * 満たす必要がある。検索語は customTitle、prompt、Goal の目的、gitBranch に対して大文字小文字を
 * 区別せず照合する。ブランチも検索対象に含めているので、ユーザーはブランチフィルタを
 * 切り替えなくてもブランチ名を入力して探せる。
 * 【補足】`query?.toLowerCase().trim() ?? ''` は、query が undefined ならオプショナルチェーン
 * `?.` が undefined を返し、null 合体演算子 `??` で空文字にする書き方。
 */
export function filterSessions(
  sessions: SessionListItem[],
  filterByBranch: boolean,
  currentBranch?: string,
  query?: string,
): SessionListItem[] {
  const normalizedQuery = query?.toLowerCase().trim() ?? '';
  return sessions.filter((session) => {
    if (filterByBranch && currentBranch) {
      if (session.gitBranch !== currentBranch) return false;
    }
    return matchesQuery(session, normalizedQuery);
  });
}

/**
 * Formats message count for display with proper pluralization.
 *
 * 日本語
 * メッセージ数を、英語の単数/複数形を正しく使い分けた表示文字列にする（例: "1 message" / "3 messages"）。
 */
export function formatMessageCount(count: number): string {
  return count === 1 ? '1 message' : `${count} messages`;
}
