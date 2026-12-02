/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: sessionTree.ts の純粋関数（buildSessionTree 等）を React の状態管理と結び付ける
// カスタムフック。展開中の親 id 集合を useState で持ち、トグル時に localStorage へ保存する。
// WebShellSidebar.tsx と WorkspaceSection.tsx から呼ばれ、各セッション行の描画に使われる。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  buildSessionTree,
  readSessionTreeExpanded,
  writeSessionTreeExpanded,
  type SessionTreeOptions,
  type SessionTreeRenderOptions,
  type SessionTreeRow,
} from './sessionTree';

// 【補足】フックの戻り値。呼び出し側は buildRows で行配列を作り、各行に renderOptions を渡して描画する。
export interface SessionTreeControllers {
  /** Rows for one surface (a flat list or one group section). （1 つの表示面（フラットな一覧、または 1 つのグループセクション）分の行） */
  buildRows: (sessions: readonly DaemonSessionSummary[]) => SessionTreeRow[];
  /** Per-row state to hand to the session row renderer. （セッション行の描画処理に渡す行ごとの状態） */
  renderOptions: (row: SessionTreeRow) => SessionTreeRenderOptions;
}

/**
 * Expansion state for the sidebar's session tree, persisted per surface
 * (`storageId` is the workspace's sidebar storage id). Search results force
 * every matched parent open so a matched child is never hidden.
 *
 * 日本語
 * サイドバーのセッションツリーの展開状態。表示面ごとに永続化する（`storageId` はワークスペースの
 * サイドバー用ストレージ id）。検索結果では一致したすべての親を強制的に開き、一致した子が隠れないようにする。
 *
 * 【補足】引数: searchedSessions = 検索で絞り込まれたセッション、searchActive = 検索中かどうか。
 */
export function useSessionTree(
  storageId: string,
  searchedSessions: readonly DaemonSessionSummary[],
  searchActive: boolean,
): SessionTreeControllers {
  const [expandedParentIds, setExpandedParentIds] = useState<Set<string>>(() =>
    readSessionTreeExpanded(storageId),
  );
  // The lazy initializer already read this id; only a real id change (the
  // sidebar switching its primary workspace) re-reads storage. Without the
  // guard the mount effect would replace the Set and re-render every row once
  // for nothing.
  // 遅延初期化関数（useState に渡した関数）がすでにこの id を読み込んでいる。本当に id が変わったとき
  // （サイドバーがプライマリワークスペースを切り替えたとき）だけストレージを読み直す。このガードが無いと、
  // マウント時のエフェクトが Set を置き換え、意味もなく全行を 1 回再描画してしまう。
  // 【補足】useRef は再描画をまたいで値を保持する入れ物（変更しても再描画は起きない）。
  const previousStorageIdRef = useRef(storageId);
  useEffect(() => {
    if (previousStorageIdRef.current === storageId) return;
    previousStorageIdRef.current = storageId;
    setExpandedParentIds(readSessionTreeExpanded(storageId));
  }, [storageId]);

  // 【補足】親の展開/折りたたみを反転させる。setState に関数を渡す形（関数型アップデート）にすることで、
  // 常に最新の状態を基に新しい Set を作る（React の状態は不変として扱うため、元の Set は変更しない）。
  const toggle = useCallback(
    (parentId: string) => {
      setExpandedParentIds((current) => {
        const next = new Set(current);
        if (next.has(parentId)) next.delete(parentId);
        else next.add(parentId);
        writeSessionTreeExpanded(storageId, next);
        return next;
      });
    },
    [storageId],
  );

  // 【補足】検索中は、ヒットした子セッションの親 id をすべて強制展開対象にする。useMemo で入力が変わるまで再計算しない。
  const forcedExpandedParentIds = useMemo(() => {
    if (!searchActive) return undefined;
    const parents = new Set<string>();
    for (const session of searchedSessions) {
      if (session.parentSessionId) parents.add(session.parentSessionId);
    }
    return parents;
  }, [searchActive, searchedSessions]);

  const buildRows = useCallback(
    (sessions: readonly DaemonSessionSummary[]) => {
      // 【補足】forceExpandedParentIds は値があるときだけプロパティごと含める（条件付きスプレッド構文）。
      // 検索中でなければプロパティ自体が存在しないオブジェクトになる。
      const treeOptions: SessionTreeOptions = {
        expandedParentIds,
        ...(forcedExpandedParentIds
          ? { forceExpandedParentIds: forcedExpandedParentIds }
          : {}),
      };
      return buildSessionTree(sessions, treeOptions);
    },
    [expandedParentIds, forcedExpandedParentIds],
  );

  const renderOptions = useCallback(
    (row: SessionTreeRow): SessionTreeRenderOptions => ({
      depth: row.depth,
      childCount: row.childCount,
      expanded: row.expanded,
      onToggle: () => toggle(row.session.sessionId),
    }),
    [toggle],
  );

  // 【補足】戻り値オブジェクト自体もメモ化し、依存が変わらない限り同じ参照を返す（子の不要な再描画を防ぐ）。
  return useMemo(
    () => ({ buildRows, renderOptions }),
    [buildRows, renderOptions],
  );
}
