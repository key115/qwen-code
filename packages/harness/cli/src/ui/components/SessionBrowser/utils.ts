/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションブラウザー（../SessionBrowser.tsx）で使う純粋関数（副作用の少ない処理）群。
// - sortSessions: 日付・メッセージ数・名前での並べ替え
// - filterSessions / findTextMatches: 検索語でのセッション絞り込みと、本文中の一致箇所の抜粋作成
// - splitTextMatches: 一致部分を強調表示するための文字列分割
// UI から切り離してあるので単体テストしやすい。
import {
  cleanMessage,
  type SessionInfo,
  type TextMatch,
} from '../../../utils/sessionUtils.js';

// 【補足】文字列を「一致部分 / 不一致部分」に分けた 1 区間。isMatch=true の区間を強調色で描画する。
export interface TextMatchSegment {
  text: string;
  isMatch: boolean;
}

/**
 * Sorts an array of sessions by the specified criteria.
 * @param sessions - Array of sessions to sort
 * @param sortBy - Sort criteria: 'date' (lastUpdated), 'messages' (messageCount), or 'name' (displayName)
 * @param reverse - Whether to reverse the sort order (ascending instead of descending)
 * @returns New sorted array of sessions
 */
// セッション配列 sessions を sortBy の基準で並べ替え、新しい配列を返す。
// 'date' は lastUpdated（更新日時）、'messages' は messageCount（メッセージ数）、'name' は displayName（表示名）を使う。
// reverse が有効なら降順から昇順に切り替える。
export const sortSessions = (
  sessions: SessionInfo[],
  sortBy: 'date' | 'messages' | 'name',
  reverse: boolean,
): SessionInfo[] => {
  // 【補足】[...sessions] でコピーしてから sort する（JS の Array.sort は元配列を書き換えるため）。
  // 比較関数は負なら a が先、正なら b が先。date と messages は b - a なので新しい順・多い順（降順）、
  // name は a.localeCompare(b) なので名前の昇順（あいうえお・ABC 順）が既定になる。
  // 【注意: 実装との差異】JSDoc は reverse を「降順ではなく昇順にする」と説明しているが、
  // name の場合は既定が昇順なので、reverse=true で逆に降順（Z→A）になる。
  const sorted = [...sessions].sort((a, b) => {
    switch (sortBy) {
      case 'date':
        return (
          new Date(b.lastUpdated).getTime() - new Date(a.lastUpdated).getTime()
        );
      case 'messages':
        return b.messageCount - a.messageCount;
      case 'name':
        return a.displayName.localeCompare(b.displayName);
      default:
        return 0;
    }
  });

  return reverse ? sorted.reverse() : sorted;
};

/**
 * Finds all text matches for a search query within conversation messages.
 * Creates TextMatch objects with context (10 chars before/after) and role information.
 * @param messages - Array of messages to search through
 * @param query - Search query string (case-insensitive)
 * @returns Array of TextMatch objects containing match context and metadata
 */
// 会話中のメッセージを大文字・小文字を区別せずに検索する。
// 一致する箇所ごとに前後10文字と発言者の役割を含む TextMatch を作り、配列で返す。
export const findTextMatches = (
  messages: Array<{ role: 'user' | 'assistant'; content: string }>,
  query: string,
): TextMatch[] => {
  if (!query.trim()) return [];

  const lowerQuery = query.toLowerCase();
  const matches: TextMatch[] = [];

  // 【補足】各メッセージについて、一致位置を startIndex から順に探し続ける（1 メッセージに複数一致があれば全部拾う）。
  // 例: 本文 "please fix the login bug now"、query "login" なら
  //   before="…e fix the "（先頭を省略したので … を付ける）、match="login"、after=" bug now"。
  // startIndex = matchIndex + 1 なので、"aa" 中の "a" のように重なり合う一致も数える。
  for (const message of messages) {
    const m = cleanMessage(message.content);
    const lowerContent = m.toLowerCase();
    let startIndex = 0;

    while (true) {
      const matchIndex = lowerContent.indexOf(lowerQuery, startIndex);
      if (matchIndex === -1) break;

      const contextStart = Math.max(0, matchIndex - 10);
      const contextEnd = Math.min(m.length, matchIndex + query.length + 10);

      const snippet = m.slice(contextStart, contextEnd);
      const relativeMatchStart = matchIndex - contextStart;
      const relativeMatchEnd = relativeMatchStart + query.length;

      let before = snippet.slice(0, relativeMatchStart);
      const match = snippet.slice(relativeMatchStart, relativeMatchEnd);
      let after = snippet.slice(relativeMatchEnd);

      if (contextStart > 0) before = '…' + before;
      if (contextEnd < m.length) after = after + '…';

      matches.push({ before, match, after, role: message.role });
      startIndex = matchIndex + 1;
    }
  }

  return matches;
};

/**
 * Splits text into alternating non-match/match segments for a case-insensitive query.
 * Preserves original casing in the returned segments.
 */
// 大文字・小文字を区別せずに検索し、元の文字列を不一致部分と一致部分が交互に並ぶ区間に分ける。
// 返す文字列では元の大文字・小文字を保つ。
export const splitTextMatches = (
  text: string,
  query: string,
): TextMatchSegment[] => {
  if (!query.trim()) {
    return [{ text, isMatch: false }];
  }

  // 【補足】小文字化した文字列で位置を探し、切り出しは元の text から行うことで元の大文字・小文字を保つ。
  // 例: text="Fix the Bug", query="bug" → [{"Fix the ", false}, {"Bug", true}]。
  // 【補足】toLowerCase で文字列長が変わる特殊な文字（一部の Unicode）では位置がずれる可能性がある【推測】。
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const segments: TextMatchSegment[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const matchIndex = lowerText.indexOf(lowerQuery, cursor);
    if (matchIndex === -1) {
      segments.push({ text: text.slice(cursor), isMatch: false });
      break;
    }

    if (matchIndex > cursor) {
      segments.push({ text: text.slice(cursor, matchIndex), isMatch: false });
    }

    segments.push({
      text: text.slice(matchIndex, matchIndex + query.length),
      isMatch: true,
    });
    cursor = matchIndex + query.length;
  }

  return segments.length > 0 ? segments : [{ text, isMatch: false }];
};

/**
 * Filters sessions based on a search query, checking titles, IDs, and full content.
 * Also populates matchSnippets and matchCount for sessions with content matches.
 * @param sessions - Array of sessions to filter
 * @param query - Search query string (case-insensitive)
 * @returns Filtered array of sessions that match the query
 */
// タイトル、ID、本文を大文字・小文字を区別せずに照合し、検索語に一致したセッションの配列を返す。
// 本文に一致箇所があれば抜粋の matchSnippets と一致件数の matchCount も設定する。
export const filterSessions = (
  sessions: SessionInfo[],
  query: string,
): SessionInfo[] => {
  // 【補足】検索語が空なら全件を返す。前回の検索で付いた抜粋・件数を消すため、スプレッド構文 {...session} で
  // コピーを作って matchSnippets / matchCount を undefined にしている（元オブジェクトは変更しない）。
  if (!query.trim()) {
    return sessions.map((session) => ({
      ...session,
      matchSnippets: undefined,
      matchCount: undefined,
    }));
  }

  // 【補足】タイトル（表示名・ID・最初のユーザー発言）か本文全体（fullContent、読み込み済みの場合のみ）に
  // 含まれていれば一致とみなす。fullContent?.toLowerCase() の ?. は、本文未読み込み（undefined）なら
  // 例外にせず undefined を返すオプショナルチェーン。
  // 【補足】一致したセッションには matchSnippets / matchCount を直接書き込む（引数のオブジェクトを変更する副作用がある）。
  const lowerQuery = query.toLowerCase();
  return sessions.filter((session) => {
    const titleMatch =
      session.displayName.toLowerCase().includes(lowerQuery) ||
      session.id.toLowerCase().includes(lowerQuery) ||
      session.firstUserMessage.toLowerCase().includes(lowerQuery);

    const contentMatch = session.fullContent
      ?.toLowerCase()
      .includes(lowerQuery);

    if (titleMatch || contentMatch) {
      if (session.messages) {
        session.matchSnippets = findTextMatches(session.messages, query);
        session.matchCount = session.matchSnippets.length;
      }
      return true;
    }

    return false;
  });
};
