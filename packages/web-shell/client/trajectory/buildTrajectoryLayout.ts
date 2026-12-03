/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Trajectory,
  TrajectoryRow,
  TrajectoryTurn,
  TrajectoryToolRow,
  TrajectoryRequestRow,
} from './types';

// 【補足】このファイルの役割: buildTrajectory() の結果（ターンと行のフラットな一覧）を、
// トラジェクトリ表の「ツリー表示（折りたたみ可能なグループ）」用レイアウトに変換する。
// 階層は 「ターン見出し → メインセッションのリクエスト → その応答・ツール・サブエージェント行」。
// - components/artifacts/TrajectoryPanel.tsx が buildTrajectoryLayout() を呼び、範囲絞り込み
//   （trajectoryRowsInRange）と折りたたみ（visibleTrajectoryRows）を適用して描画する。
// 【補足】表示上の 1 行。ターン見出し行（'turn'）か、実データ行（'row'）のどちらか。
export type TrajectoryVisualRow =
  | { kind: 'turn'; key: string; turn: TrajectoryTurn }
  | { kind: 'row'; key: string; row: TrajectoryRow };

// 【補足】レイアウト結果:
// - rows: 表示順の行（ターン見出しを含む）。
// - ancestors: 行キー → 祖先キーの配列（[ターンキー, リクエスト行キー?]）。折りたたみ判定に使う。
// - groups: 子を持ち折りたためるキーの集合。
// - groupIdentities: グループキー → 永続的な識別子。再読み込み後も同じグループの折りたたみ状態を引き継ぐため。
// - unresolvedParents: 親（サブエージェント起動元など）を特定できなかった行。UI で印を付ける。
export interface TrajectoryLayout {
  rows: TrajectoryVisualRow[];
  ancestors: Map<string, string[]>;
  groups: Set<string>;
  groupIdentities: Map<string, string>;
  unresolvedParents: Set<string>;
}

// 【補足】ページ追加などで行キーの連番サフィックスが変わっても同じものを指せる、永続的な識別子を作る。
// リクエスト行は recordId/responseId、ユーザー行は segmentId/元レコード ID から作る。作れなければ undefined。
function persistentIdentity(row: TrajectoryRow): string | undefined {
  if (row.kind === 'request') {
    if (row.recordId !== undefined) return `request-record:${row.recordId}`;
    if (row.responseId !== undefined)
      return `request-response:${row.responseId}`;
  }
  if (row.kind === 'user') {
    if (row.block.segmentId !== undefined)
      return `user-segment:${row.block.segmentId}`;
    const recordId = row.block.sourceRecordIds?.[0];
    if (recordId !== undefined) return `user-record:${recordId}`;
  }
  return undefined;
}

// 【補足】行が指している親の参照 [親ツール呼び出し ID, 親ブロック ID] を取り出す。
// `'parentToolCallId' in row.block` は「そのプロパティを持つ型か」で型を絞り込む TypeScript の in 演算子ガード。
function parentReferences(
  row: TrajectoryRow,
): [string | undefined, string | undefined] {
  return [
    row.kind === 'request'
      ? row.parentToolCallId
      : 'parentToolCallId' in row.block
        ? row.block.parentToolCallId
        : undefined,
    row.kind !== 'request' && 'parentBlockId' in row.block
      ? row.block.parentBlockId
      : undefined,
  ];
}

// 【補足】ターンごとに次の手順でレイアウトを作る:
//   1. ターン見出し行を出す（キーはユーザー行キー、無ければ序数）。
//   2. ターン内のメインセッションのリクエスト行を requestIndex で索引化（重複していれば曖昧として undefined）。
//   3. ツール行を呼び出し ID / ブロック ID で索引化。
//   4. 各行について、親ツールを辿って最終的に属するリクエスト行（グループ）を求める（resolveGroup）。
//   5. 祖先 [ターン, リクエスト] を記録し、親を特定できない子行は unresolvedParents に入れる。
//   6. 一意な永続識別子を持つグループに groupIdentities を設定する。
// 識別子が重複する（複数行が同じ値を持つ）場合は曖昧なので使わない（uniqueIdentities で undefined にする）。
export function buildTrajectoryLayout(
  trajectory: Trajectory,
): TrajectoryLayout {
  const rows: TrajectoryVisualRow[] = [];
  const ancestors = new Map<string, string[]>();
  const groups = new Set<string>();
  const groupIdentities = new Map<string, string>();
  const unresolvedParents = new Set<string>();
  const byKey = new Map(trajectory.rows.map((row) => [row.key, row]));
  const uniqueIdentities = new Map<string, string | undefined>();
  for (const row of trajectory.rows) {
    const identity = persistentIdentity(row);
    if (identity !== undefined)
      uniqueIdentities.set(
        identity,
        uniqueIdentities.has(identity) ? undefined : row.key,
      );
  }
  for (const turn of trajectory.turns) {
    const turnKey = `turn:${turn.userRowKey ?? `ordinal:${turn.index}`}`;
    const members = turn.rowKeys.flatMap((key) => {
      const row = byKey.get(key);
      return row ? [row] : [];
    });
    const requests = new Map<number, TrajectoryRequestRow | undefined>();
    const toolsByCall = new Map<string, TrajectoryToolRow[]>();
    const toolsByBlock = new Map<string, TrajectoryToolRow[]>();
    for (const row of members) {
      if (
        row.kind === 'request' &&
        row.depth === 0 &&
        row.requestIndex !== undefined
      )
        requests.set(
          row.requestIndex,
          requests.has(row.requestIndex) ? undefined : row,
        );
      if (row.kind === 'tool') {
        const call = row.block.toolCallId;
        const calls = toolsByCall.get(call);
        if (calls) calls.push(row);
        else toolsByCall.set(call, [row]);
        const block = row.block.id;
        const blocks = toolsByBlock.get(block);
        if (blocks) blocks.push(row);
        else toolsByBlock.set(block, [row]);
      }
    }
    const groupOf = (row: TrajectoryRow): string | undefined =>
      row.requestIndex === undefined
        ? undefined
        : requests.get(row.requestIndex)?.key;
    // 【補足】親ツール行を探す。候補がちょうど 1 つに定まるときだけ返す（曖昧なら undefined）。
    const parentOf = (
      callId: string | undefined,
      blockId: string | undefined,
    ): TrajectoryToolRow | undefined => {
      const candidates =
        callId !== undefined
          ? (toolsByCall.get(callId) ?? [])
          : blockId !== undefined
            ? (toolsByBlock.get(blockId) ?? [])
            : [];
      const matching =
        blockId !== undefined && callId !== undefined
          ? candidates.filter((tool) => tool.block.id === blockId)
          : candidates;
      return matching.length === 1 ? matching[0] : undefined;
    };
    const toolGroups = new Map<string, string | undefined>();
    // 【補足】親を辿ってグループを決める。途中で通ったツール行の結果を toolGroups にメモ化し、
    // visited で循環参照による無限ループを防ぐ。
    const resolveGroup = (row: TrajectoryRow): string | undefined => {
      const path: TrajectoryToolRow[] = [];
      const visited = new Set<string>();
      let current: TrajectoryRow | undefined = row;
      let group: string | undefined;
      while (current) {
        if (current.kind === 'tool' && toolGroups.has(current.key)) {
          group = toolGroups.get(current.key);
          break;
        }
        if (visited.has(current.key)) break;
        visited.add(current.key);
        if (current.kind === 'tool') path.push(current);
        const [callId, blockId] = parentReferences(current);
        const hasParent = callId !== undefined || blockId !== undefined;
        if (!hasParent) {
          if (current.depth === 0) group = groupOf(current);
          break;
        }
        current = parentOf(callId, blockId);
      }
      for (const tool of path) toolGroups.set(tool.key, group);
      return group;
    };
    rows.push({ kind: 'turn', key: turnKey, turn });
    if (members.length > 0) groups.add(turnKey);
    for (const row of members) {
      const requestKey = row.kind === 'user' ? undefined : resolveGroup(row);
      if (
        requestKey === undefined &&
        (row.depth > 0 || parentReferences(row).some((id) => id !== undefined))
      )
        unresolvedParents.add(row.key);
      const parents = [turnKey];
      if (requestKey !== undefined && requestKey !== row.key) {
        parents.push(requestKey);
        groups.add(requestKey);
      }
      ancestors.set(row.key, parents);
      rows.push({ kind: 'row', key: row.key, row });
    }
    for (const row of members) {
      const identity = persistentIdentity(row);
      if (identity === undefined || uniqueIdentities.get(identity) !== row.key)
        continue;
      const key = row.key === turn.userRowKey ? turnKey : row.key;
      if (groups.has(key)) groupIdentities.set(key, identity);
    }
  }
  return { rows, ancestors, groups, groupIdentities, unresolvedParents };
}

/** Range context is computed before collapse, so hiding never changes a hit. （範囲の文脈は折りたたみより前に計算するので、隠しても該当行の判定は変わらない） */
// 【補足】タイムラインで選んだ時間範囲（inRange）に含まれる行に加え、その祖先（ターン・リクエスト）と
// ターンのユーザー行も残す。inRange が undefined なら絞り込みなし。
export function trajectoryRowsInRange(
  layout: TrajectoryLayout,
  inRange: ReadonlySet<string> | undefined,
): TrajectoryVisualRow[] {
  if (inRange === undefined) return layout.rows;
  const keep = new Set(inRange);
  for (const key of inRange) {
    for (const parent of layout.ancestors.get(key) ?? []) keep.add(parent);
  }
  for (const entry of layout.rows) {
    if (entry.kind === 'turn' && keep.has(entry.key) && entry.turn.userRowKey) {
      keep.add(entry.turn.userRowKey);
    }
  }
  return layout.rows.filter((entry) => keep.has(entry.key));
}

// 【補足】祖先のどれかが折りたたまれている行を除外する。
export function visibleTrajectoryRows(
  layout: TrajectoryLayout,
  rangeRows: TrajectoryVisualRow[],
  collapsed: ReadonlySet<string>,
): TrajectoryVisualRow[] {
  return rangeRows.filter(
    (entry) =>
      !(layout.ancestors.get(entry.key) ?? []).some((key) =>
        collapsed.has(key),
      ),
  );
}

// 【補足】行が非表示なら、表示中の最も近い祖先のキーを返す（選択行が折りたたまれた時のハイライト先）。
export function visibleTrajectoryAncestor(
  layout: TrajectoryLayout,
  key: string,
  visible: ReadonlySet<string>,
): string | undefined {
  if (visible.has(key)) return key;
  return [...(layout.ancestors.get(key) ?? [])]
    .reverse()
    .find((parent) => visible.has(parent));
}
