/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サイドバーの検索ボックスに入力された文字列で、デーモン（バックエンド）に
// 会話本文（トランスクリプト）の全文検索を依頼するカスタムフック。WorkspaceSection.tsx から呼ばれ、
// 結果は sessionSearch.ts の mergeSessionContentHits でローカル一致結果とマージされる。
import { useEffect, useState } from 'react';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';

export interface SessionContentSearchHit {
  session: DaemonSessionSummary;
  snippet: string;
}

// 【補足】ヒット無しを表す共有の空 Map。毎回 new Map() しないことで参照が安定し、不要な再描画を避ける。
const EMPTY_HITS: ReadonlyMap<string, SessionContentSearchHit> = new Map();

// 【補足】入力が 300ms 止まってから検索する（デバウンス）。2 文字未満では検索しない。
const DEBOUNCE_MS = 300;
const MIN_QUERY_LENGTH = 2;
/** Matches the daemon route's `q` limit; over-long pastes search their prefix. （デーモン側ルートの `q` の上限に合わせている。長すぎる貼り付けは先頭部分で検索する） */
const MAX_QUERY_LENGTH = 200;

/**
 * Debounced conversation-content search behind the sidebar session search
 * box. Local title/id/git matching stays the client-side fast path; this
 * hook asks the daemon to scan persisted transcripts and returns the hits —
 * including sessions not yet loaded into the catalog, with a snippet of the
 * matched message — keyed by session id in server (recency) order. Any
 * request failure (including a 404 from a daemon too old to serve the
 * route) degrades to local-only filtering.
 *
 * 日本語
 * サイドバーのセッション検索ボックスの裏で動く、デバウンス付きの会話本文検索。ローカルでの
 * タイトル/id/git 一致はクライアント側の高速経路として残し、このフックはデーモンに永続化済み
 * トランスクリプトの走査を依頼してヒットを返す。ヒットにはまだカタログに読み込まれていない
 * セッションも含まれ、一致したメッセージの抜粋（snippet）を持ち、サーバー順（新しい順）の
 * セッション id をキーとする Map で返る。リクエストが失敗した場合（ルートを提供できない古いデーモンからの
 * 404 を含む）はローカルのみの絞り込みに縮退する。
 *
 * 【補足】invalidationKey: 値が変わると確定済みのヒットを破棄する（リロードやカタログ変更の検知用）。
 */
export function useSessionContentSearch(
  client: DaemonClient | undefined,
  workspaceCwd: string | undefined,
  query: string,
  invalidationKey: number | string = 0,
): ReadonlyMap<string, SessionContentSearchHit> {
  // Normalize at render scope: the effect depends on this value, so
  // whitespace-only edits neither blank hits nor re-fetch. The cap drops a
  // lead surrogate straddling the boundary instead of slicing mid-pair.
  // 正規化は描画スコープで行う: エフェクトはこの値に依存するので、空白だけの編集ではヒットを消したり
  // 再取得したりしない。上限での切り詰めでは、境界をまたぐ上位サロゲートを落とし、
  // サロゲートペアの途中で切らないようにする。
  // 【補足】JS の文字列は UTF-16 なので、絵文字などは 2 コードユニット（サロゲートペア）で表される。
  // slice で途中を切ると壊れた文字になるため、末尾が上位サロゲート（0xD800〜0xDBFF）なら 1 つ削る。
  let trimmed = query.trim().slice(0, MAX_QUERY_LENGTH);
  const lastUnit = trimmed.charCodeAt(trimmed.length - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    trimmed = trimmed.slice(0, -1);
  }

  const [state, setState] = useState<{
    client: DaemonClient | undefined;
    workspaceCwd: string | undefined;
    trimmed: string;
    invalidationKey: number | string;
    hits: ReadonlyMap<string, SessionContentSearchHit>;
  }>({ client, workspaceCwd, trimmed, invalidationKey, hits: EMPTY_HITS });

  // Reset during render, not in the passive effect (which runs after
  // paint): the first committed render after a query/workspace/client
  // change must not pair the new key with the previous key's settled hits.
  // The invalidation key (reload token + catalog membership) also drops
  // settled hits on catalog mutations — otherwise a session deleted or
  // archived while a query is active keeps rendering as a ghost row.
  // リセットはパッシブエフェクト（描画後に実行される）ではなく描画中に行う: クエリ/ワークスペース/クライアントが
  // 変わった後の最初の確定描画で、新しいキーと前のキーの確定済みヒットを組み合わせてはならないため。
  // invalidation キー（リロードトークン + カタログのメンバー構成）もカタログ変更時に確定済みヒットを破棄する。
  // そうしないと、クエリが有効なまま削除やアーカイブされたセッションが幽霊行として描画され続ける。
  // 【補足】描画中の setState は React が許容する「前回の props から状態を導出する」パターン。
  if (
    state.client !== client ||
    state.workspaceCwd !== workspaceCwd ||
    state.trimmed !== trimmed ||
    state.invalidationKey !== invalidationKey
  ) {
    setState({
      client,
      workspaceCwd,
      trimmed,
      invalidationKey,
      hits: EMPTY_HITS,
    });
  }

  // 【補足】非同期検索の流れ:
  // 1. 条件（クライアント・cwd があり、2 文字以上、API が存在）を満たさなければ何もしない。
  // 2. setTimeout で DEBOUNCE_MS 待ってから searchWorkspaceSessions を呼ぶ。
  // 3. 依存値が変わる/アンマウントされるとクリーンアップでタイマーを止め、AbortController で通信を中断する。
  //    中断後に届いた結果は signal.aborted を見て破棄し、古い結果で状態を上書きしない。
  useEffect(() => {
    if (
      !client ||
      !workspaceCwd ||
      trimmed.length < MIN_QUERY_LENGTH ||
      typeof client.searchWorkspaceSessions !== 'function'
    ) {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      client
        .searchWorkspaceSessions(workspaceCwd, trimmed, {
          signal: controller.signal,
        })
        .then((result) => {
          if (controller.signal.aborted) return;
          setState({
            client,
            workspaceCwd,
            trimmed,
            invalidationKey,
            hits: new Map(
              result.results.map((match) => [match.session.sessionId, match]),
            ),
          });
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setState({
            client,
            workspaceCwd,
            trimmed,
            invalidationKey,
            hits: EMPTY_HITS,
          });
        });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [client, workspaceCwd, trimmed, invalidationKey]);

  // 【補足】状態が現在のキーと一致するときだけヒットを返す（描画中リセット直後の 1 回でも古い結果を出さない保険）。
  return state.client === client &&
    state.workspaceCwd === workspaceCwd &&
    state.trimmed === trimmed &&
    state.invalidationKey === invalidationKey
    ? state.hits
    : EMPTY_HITS;
}
