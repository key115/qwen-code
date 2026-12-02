/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サイドバーのセッション検索で使う純粋関数群（React に依存しない）。
// - sessionMatchesGitQuery: git 情報（PR 番号・ブランチ名等）での一致判定
// - sessionMatchesSource: 「チャネル」「デフォルト」等のソースタブによる絞り込み
// - mergeSessionContentHits: ローカル一致とサーバー側の本文検索結果のマージ
// 呼び出し元: WebShellSidebar.tsx / WorkspaceSection.tsx / use-session-search.ts、各種ダイアログ。
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';

// Sidebar search matches git context beyond the label: PR number and the
// numbers of the issues a bound PR closes (with or without '#'), branch name,
// and worktree slug. `query` must already be lowercased.
// サイドバー検索はラベル以外に git の文脈にも一致させる: PR 番号、紐づいた PR がクローズする
// issue の番号（'#' の有無を問わない）、ブランチ名、worktree のスラッグ。`query` は事前に小文字化しておくこと。
// 【補足】番号は完全一致（"12" で #123 にはヒットしない）、文字列は部分一致。
export function sessionMatchesGitQuery(
  session: DaemonSessionSummary,
  query: string,
): boolean {
  const matchesNumber = (number: number): boolean =>
    query === String(number) || query === `#${number}`;
  for (const pr of session.prs ?? []) {
    if (matchesNumber(pr.number)) return true;
    if ((pr.issues ?? []).some((issue) => matchesNumber(issue.number))) {
      return true;
    }
  }
  const candidates = [
    session.branch?.name,
    session.worktree?.branch,
    session.worktree?.slug,
  ];
  return candidates.some(
    (candidate) =>
      candidate !== undefined && candidate.toLowerCase().includes(query),
  );
}

/**
 * The sidebar's session-source scope: the "channel" tab lists only
 * channel-source sessions, the "default" tab lists unattributed (legacy)
 * and default/Qwen Live tasks, every other source lists exact matches, and
 * no filter lists everything.
 *
 * 日本語
 * サイドバーのセッションソース（作成元）による絞り込み範囲: "channel" タブはチャネル由来のセッションのみ、
 * "default" タブはソース不明（旧形式）と default / Qwen Live のタスク、それ以外のソースは完全一致、
 * フィルタ無し（undefined）ならすべてを表示する。
 */
export function sessionMatchesSource(
  session: DaemonSessionSummary,
  source: string | undefined,
): boolean {
  if (source === 'default') {
    return (
      session.sourceType === undefined ||
      session.sourceType === 'default' ||
      session.sourceType === 'qwen-live'
    );
  }
  return source === undefined || session.sourceType === source;
}

/**
 * Merges daemon transcript-content search hits into the local title/id/git
 * matches, in place of the previously duplicated inline merges in
 * WebShellSidebar and WorkspaceSection. Local matches come first (catalog
 * order), then content hits in server (recency) order. Hits the loaded
 * catalog carries keep their catalog entry — it holds the live state the
 * persisted-only search summary lacks; `seen` dedupes sessions matched by
 * both paths; uncatalogued ("ghost") hits are dropped when they fall
 * outside the `source` scope, and pass through `mapSession` (the
 * optimistic-pin overlay) like every other rendered session.
 *
 * 日本語
 * デーモンのトランスクリプト本文検索のヒットを、ローカルのタイトル/id/git 一致結果にマージする。
 * 以前 WebShellSidebar と WorkspaceSection に重複していたインラインのマージ処理を置き換えるもの。
 * ローカル一致が先（カタログ順）、その後に本文ヒットがサーバー順（新しい順）で続く。
 * 読み込み済みカタログにあるヒットはカタログ側のエントリを使う（永続化情報だけの検索サマリには無い
 * ライブ状態を持っているため）。`seen` で両方の経路に一致したセッションの重複を除く。
 * カタログに無い（"ghost"）ヒットは `source` の範囲外なら捨て、範囲内なら他の描画セッションと同様に
 * `mapSession`（楽観的ピン留めの上書き）を通す。
 *
 * 【補足】`mapSession?.(x)` はオプショナル呼び出しで、関数が未指定なら undefined になり `??` で次の候補へ進む。
 */
export function mergeSessionContentHits(
  scopedSessions: readonly DaemonSessionSummary[],
  localMatches: readonly DaemonSessionSummary[],
  hits: ReadonlyMap<string, { session: DaemonSessionSummary; snippet: string }>,
  source: string | undefined,
  mapSession?: (session: DaemonSessionSummary) => DaemonSessionSummary,
): DaemonSessionSummary[] {
  if (hits.size === 0) return [...localMatches];
  const catalogById = new Map(
    scopedSessions.map((session) => [session.sessionId, session]),
  );
  const seen = new Set(localMatches.map((session) => session.sessionId));
  const merged = [...localMatches];
  for (const [sessionId, hit] of hits) {
    if (seen.has(sessionId)) continue;
    const catalogEntry = catalogById.get(sessionId);
    if (!catalogEntry && !sessionMatchesSource(hit.session, source)) continue;
    merged.push(catalogEntry ?? mapSession?.(hit.session) ?? hit.session);
  }
  return merged;
}
