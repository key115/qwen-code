/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: 派生セッション（`create_sub_session` で親セッションから生成された子セッション。parentSessionId を持つ）を
// 親の直下にインデントして表示するための「セッションツリー」構築と、展開状態の localStorage 保存を担う。
// buildSessionTree は WebShellSidebar.tsx / WorkspaceSection.tsx / useSessionTree.ts から、
// read/writeSessionTreeExpanded は useSessionTree.ts から呼ばれる。
// 【補足】展開状態の保存キーの接頭辞。後ろに storageId（表示面ごとの識別子）を付けて別々に保存する。
const STORAGE_PREFIX = 'qwen.web-shell.sidebar.session-tree-expanded:';

export interface SessionTreeOptions {
  expandedParentIds?: ReadonlySet<string>;
  /**
   * Parent ids rendered expanded regardless of the stored toggle. A search
   * uses this so a matched child is never hidden behind a collapsed parent.
   *
   * 日本語
   * 保存されたトグル状態にかかわらず展開表示する親 id。検索中はこれを使い、ヒットした子が
   * 折りたたまれた親の下に隠れないようにする。
   */
  forceExpandedParentIds?: ReadonlySet<string>;
}

// 【補足】描画用の 1 行。depth は 0（ルート）か 1（子）だけを取るリテラル型のユニオン。
export interface SessionTreeRow {
  session: DaemonSessionSummary;
  depth: 0 | 1;
  childCount: number;
  expanded: boolean;
}

/** Tree state a session row needs to render its chevron and indentation. （セッション行が展開矢印（シェブロン）とインデントを描画するのに必要なツリー状態） */
export interface SessionTreeRenderOptions {
  depth: 0 | 1;
  childCount: number;
  expanded: boolean;
  onToggle: () => void;
}

/**
 * Orders a page of sessions so derived sessions render under their spawner.
 * The daemon caps nesting at one level, so the result never has a depth above
 * one. A child is emitted right after its parent and only when the parent is
 * expanded; roots keep the page's activity order. A child whose parent is not
 * in the page keeps its own row (depth 0) so it stays reachable.
 *
 * 日本語
 * 1 ページ分のセッションを、派生セッションが生成元の下に表示されるよう並べ替える。
 * デーモンはネストを 1 段に制限しているので、結果の深さは 1 を超えない。子は親が展開されているときだけ
 * 親の直後に出力され、ルートはページのアクティビティ順を保つ。親がページ内に無い子は、
 * 到達できるよう自分自身の行（depth 0）を持つ。
 *
 * 【補足】処理手順:
 * 1. 親を持たないセッションの id を rootIds に集める。
 * 2. 親がルートにいる子セッションを親 id ごとに childrenByParent へまとめる。
 * 3. 元の順に走査し、ルートなら行を出力し、展開中なら続けて子を出力する。
 *    親がページに無い子だけはフラットな行として出力する。
 */
export function buildSessionTree(
  sessions: readonly DaemonSessionSummary[],
  options: SessionTreeOptions = {},
): SessionTreeRow[] {
  const expandedParentIds = options.expandedParentIds;
  const forceExpandedParentIds = options.forceExpandedParentIds;
  const rootIds = new Set<string>();
  for (const session of sessions) {
    if (!session.parentSessionId) rootIds.add(session.sessionId);
  }
  const childrenByParent = new Map<string, DaemonSessionSummary[]>();
  for (const session of sessions) {
    const parentId = session.parentSessionId;
    if (!parentId || !rootIds.has(parentId)) continue;
    const children = childrenByParent.get(parentId) ?? [];
    children.push(session);
    childrenByParent.set(parentId, children);
  }

  const rows: SessionTreeRow[] = [];
  for (const session of sessions) {
    const parentId = session.parentSessionId;
    if (!parentId) {
      const children = childrenByParent.get(session.sessionId) ?? [];
      const expanded =
        children.length > 0 &&
        (expandedParentIds?.has(session.sessionId) === true ||
          forceExpandedParentIds?.has(session.sessionId) === true);
      rows.push({
        session,
        depth: 0,
        childCount: children.length,
        expanded,
      });
      if (!expanded) continue;
      for (const child of children) {
        rows.push({ session: child, depth: 1, childCount: 0, expanded: false });
      }
      continue;
    }
    // A child whose parent is in the page was already emitted under it. When
    // the parent is absent — archived, pinned into another surface, or outside
    // the loaded page — the child keeps a flat row so it stays reachable: no
    // other sidebar list would show an unarchived child of an archived parent.
    // 親がページ内にいる子は、すでに親の下に出力済み。親が存在しない場合（アーカイブ済み、
    // 別の表示面にピン留め、読み込み済みページの外）は、子をフラットな行として残して到達可能にする。
    // アーカイブされた親の、アーカイブされていない子を表示するサイドバー一覧は他に無いため。
    if (rootIds.has(parentId)) continue;
    rows.push({ session, depth: 0, childCount: 0, expanded: false });
  }
  return rows;
}

// 【補足】展開中の親 id 集合を localStorage から読む。読めない・壊れている場合は空集合（= 全部折りたたみ）。
export function readSessionTreeExpanded(storageId: string): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${storageId}`);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((value): value is string => typeof value === 'string')
        : [],
    );
  } catch {
    return new Set();
  }
}

export function writeSessionTreeExpanded(
  storageId: string,
  parentIds: ReadonlySet<string>,
): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      `${STORAGE_PREFIX}${storageId}`,
      JSON.stringify([...parentIds]),
    );
  } catch {
    // localStorage can be unavailable in private or embedded contexts.
    // プライベートブラウジングや埋め込み環境では localStorage が使えないことがある。
  }
}
