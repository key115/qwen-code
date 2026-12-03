/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import { buildTimeline } from './buildTimeline';
import { summarizeTrajectory } from './summarizeTrajectory';
import { buildTrajectory } from './buildTrajectory';
import type {
  Trajectory,
  TrajectoryRow,
  TrajectoryToolRow,
  TrajectoryRequestRow,
  TrajectoryEntry,
} from './types';
import {
  buildTrajectoryLayout,
  trajectoryRowsInRange,
  visibleTrajectoryAncestor,
  visibleTrajectoryRows,
} from './buildTrajectoryLayout';

// 【補足】このファイルの役割: trajectory/buildTrajectoryLayout.ts を検証する。
// buildTrajectoryLayout() は Trajectory（buildTrajectory の結果）を、トラジェクトリパネルの表で
// 折りたたみ（collapse）可能なツリー表示にするためのレイアウトに変換する:
// - rows: ターン見出し行（キー 'turn:<user 行キー>' または 'turn:ordinal:<n>'）と各行を、元の到着順（wire order）で並べたもの
// - ancestors: 行キー → 祖先キーの配列（[ターン, 所属するメインのリクエスト]）。祖先が折りたたまれていれば行を隠す
// - groups: 子を持ち折りたためるキーの集合
// - groupIdentities: 再読み込み後も折りたたみ状態を復元するための永続 ID（レコード ID 等）
// - unresolvedParents: 親（起動元のツールやリクエスト）を一意に特定できなかった行
// 補助関数: trajectoryRowsInRange（範囲選択された行とその祖先だけ残す）、visibleTrajectoryRows（折りたたみで隠れる行を除く）、
// visibleTrajectoryAncestor（隠れた行の代わりに見えている最も近い祖先を返す）。
// 【補足】サブエージェントの行は「親ツール → そのツールが属するメインのリクエスト」と親をたどってグループを決める。
// 親が見つからない・複数候補がある・循環している場合は推測せず、ターン直下に置いて unresolvedParents に入れる。

// 【補足】request / tool / windowOf はテスト入力のファクトリ。windowOf は全行を 1 つの部分ターンにまとめた Trajectory を作る。
const request = (key: string, requestIndex = 1): TrajectoryRequestRow => ({
  kind: 'request',
  key,
  requestIndex,
  depth: 0,
  turnIndex: 1,
  status: 'ok',
  timing: { durationMs: 1000 },
});
const tool = (key: string, callId = key): TrajectoryToolRow => ({
  kind: 'tool',
  key,
  requestIndex: 1,
  depth: 0,
  turnIndex: 1,
  block: {
    kind: 'tool',
    id: key,
    toolCallId: callId,
    status: 'completed',
    title: key,
    content: [],
  },
});
function windowOf(rows: TrajectoryRow[]): Trajectory {
  return {
    rows,
    rowIndexByKey: new Map(rows.map((row, i) => [row.key, i])),
    turns: [
      {
        index: 1,
        rowKeys: rows.map((row) => row.key),
        requestCount: 1,
        toolCount: 1,
        requestMs: 1000,
        partial: true,
      },
    ],
  };
}

describe('trajectory layout', () => {
  // 【補足】入れ子のサブエージェント（メイン → root ツール → 子エージェント → nested ツール → 孫エージェント）でも、
  // 親ツールを順にたどって孫のリクエスト行がメインのリクエスト 'req:main' の下に入ることを確認する。
  // req:main を折りたたむと子孫がすべて隠れ、範囲選択では孫の祖先（ターン・req:main）も一緒に残る。
  it('folds nested subagents into their main request through recorded tool parents', () => {
    const spawn = (callId: string, parent?: string): TrajectoryEntry => ({
      kind: 'block',
      block: {
        kind: 'tool',
        id: `block-${callId}`,
        toolCallId: callId,
        status: 'completed',
        title: callId,
        toolName: 'task',
        clientReceivedAt: 0,
        createdAt: 0,
        updatedAt: 0,
        ...(parent
          ? { parentToolCallId: parent, parentBlockId: `block-${parent}` }
          : {}),
      },
    });
    const timing = (
      recordId: string,
      subagentId?: string,
    ): TrajectoryEntry => ({
      kind: 'timing',
      recordId,
      timing: {
        kind: 'request',
        durationMs: 1000,
        ...(subagentId ? { subagentId } : {}),
      },
    });
    const trajectory = buildTrajectory([
      timing('main'),
      spawn('root'),
      timing('child', 'general-purpose-root'),
      spawn('nested', 'root'),
      timing('grandchild', 'general-purpose-nested'),
    ]);
    const layout = buildTrajectoryLayout(trajectory);
    expect(
      trajectory.rows.find((row) => row.key === 'req:grandchild'),
    ).toMatchObject({
      parentToolCallId: 'nested',
      depth: 1,
    });
    expect(layout.ancestors.get('req:grandchild')).toEqual([
      'turn:ordinal:1',
      'req:main',
    ]);
    expect(layout.unresolvedParents.size).toBe(0);
    expect(
      visibleTrajectoryRows(layout, layout.rows, new Set(['req:main'])).map(
        (row) => row.key,
      ),
    ).toEqual(['turn:ordinal:1', 'req:main']);
    expect(
      trajectoryRowsInRange(layout, new Set(['req:grandchild'])).map(
        (row) => row.key,
      ),
    ).toEqual(['turn:ordinal:1', 'req:main', 'req:grandchild']);
  });

  // 【補足】ワークフロー（workflow ツール）が起動するエージェントは、ID の末尾に呼び出し元の callId
  // （'-call_wf'）を持つので、そこから親を特定して入れ子にする。末尾が無い古い形式の ID は親不明として扱う。
  it('nests workflow agents under the Workflow tool call in their id', () => {
    const timing = (
      recordId: string,
      subagentId?: string,
    ): TrajectoryEntry => ({
      kind: 'timing',
      recordId,
      timing: {
        kind: 'request',
        durationMs: 1000,
        ...(subagentId ? { subagentId } : {}),
      },
    });
    const trajectory = buildTrajectory([
      timing('main'),
      {
        kind: 'block',
        block: {
          kind: 'tool',
          id: 'block-call_wf',
          toolCallId: 'call_wf',
          status: 'completed',
          title: 'workflow',
          toolName: 'workflow',
          clientReceivedAt: 0,
          createdAt: 0,
          updatedAt: 0,
        },
      },
      timing('suffixed', 'workflow-agent-0123456789abcdef-call_wf'),
      // Before the call id was suffixed, nothing linked the agent to the call.
      // call id を末尾に付けるようになる前は、エージェントと呼び出しを結び付ける情報が何も無かった。
      timing('bare', 'workflow-agent-0123456789abcdef'),
    ]);
    const layout = buildTrajectoryLayout(trajectory);
    expect(
      trajectory.rows.find((row) => row.key === 'req:suffixed'),
    ).toMatchObject({ parentToolCallId: 'call_wf', depth: 1 });
    expect(layout.ancestors.get('req:suffixed')).toEqual([
      'turn:ordinal:1',
      'req:main',
    ]);
    expect([...layout.unresolvedParents]).toEqual(['req:bare']);
  });

  // 【補足】親をたどる際の異常系: a と b が互いを親に指す循環、同じ callId を持つツールが 2 つあって親が
  // 決まらない曖昧なケース、存在しない親。いずれもターン直下に置き unresolvedParents に入れる（無限ループもしない）。
  // 一方 duplicate1 自身の親 root は一意に決まるので、duplicate1 は正しく r1 の下に入る。
  it('rejects cycles and ambiguous intermediate parents', () => {
    const nested = (key: string, parentToolCallId: string) => ({
      ...tool(key),
      depth: 1,
      block: { ...tool(key).block, parentToolCallId },
    });
    const child = (key: string, parentToolCallId: string) => ({
      ...request(key),
      depth: 1,
      parentToolCallId,
    });
    const layout = buildTrajectoryLayout(
      windowOf([
        request('r1'),
        tool('root'),
        nested('a', 'b'),
        nested('b', 'a'),
        child('cyclic', 'a'),
        {
          ...nested('duplicate1', 'root'),
          block: {
            ...nested('duplicate1', 'root').block,
            toolCallId: 'duplicate',
          },
        },
        {
          ...nested('duplicate2', 'root'),
          block: {
            ...nested('duplicate2', 'root').block,
            toolCallId: 'duplicate',
          },
        },
        child('ambiguous', 'duplicate'),
        child('missing', 'absent'),
      ]),
    );
    for (const key of ['a', 'b', 'cyclic', 'ambiguous', 'missing']) {
      expect(layout.unresolvedParents.has(key)).toBe(true);
      expect(layout.ancestors.get(key)).toEqual(['turn:ordinal:1']);
    }
    expect(layout.ancestors.get('duplicate1')).toEqual([
      'turn:ordinal:1',
      'r1',
    ]);
  });

  // 【補足】折りたたみ状態を再読み込み後に復元するための永続 ID（recordId → 'request-record:...'、
  // responseId → 'request-response:...'）は、一意な場合だけ記録する。ID が無い r3（'req:0'）は対象外。
  // 同じ recordId を持つ行が後から増えると曖昧になるので、r1 の記録も外れることを確認する。
  it('tracks only unique persisted identities for refreshing folds', () => {
    const trajectory = windowOf([
      { ...request('r1'), recordId: 'record' },
      tool('root'),
      { ...request('r2', 2), responseId: 'response' },
      { ...tool('second'), requestIndex: 2 },
      request('req:0', 3),
      { ...tool('fallback'), requestIndex: 3 },
    ]);
    const layout = buildTrajectoryLayout(trajectory);
    expect([...layout.groupIdentities]).toEqual([
      ['r1', 'request-record:record'],
      ['r2', 'request-response:response'],
    ]);
    trajectory.rows.push({ ...request('duplicate', 4), recordId: 'record' });
    trajectory.turns[0]!.rowKeys.push('duplicate');
    expect(buildTrajectoryLayout(trajectory).groupIdentities.has('r1')).toBe(
      false,
    );
  });

  // 【補足】行は並べ替えず到着順のまま表示する。r2 の後ろに並んでいる child も、親ツール spawn が r1 に属するので
  // r1 のグループに入り、r1 を折りたたむと spawn・child・last が隠れて r2 は残る。隠れた child の代わりに
  // 見えている祖先は r1。元の trajectory.rows が書き換えられていないことも確認する。
  it('keeps interleaved wire order and collapses known request membership', () => {
    const child = { ...request('child'), depth: 1, parentToolCallId: 'spawn' };
    const trajectory = windowOf([
      request('r1'),
      tool('spawn'),
      request('r2', 2),
      child,
      tool('last'),
    ]);
    const layout = buildTrajectoryLayout(trajectory);
    expect(layout.rows.map((row) => row.key)).toEqual([
      'turn:ordinal:1',
      'r1',
      'spawn',
      'r2',
      'child',
      'last',
    ]);
    expect(layout.ancestors.get('child')).toEqual(['turn:ordinal:1', 'r1']);
    const visible = visibleTrajectoryRows(layout, layout.rows, new Set(['r1']));
    expect(visible.map((row) => row.key)).toEqual([
      'turn:ordinal:1',
      'r1',
      'r2',
    ]);
    expect(
      visibleTrajectoryAncestor(
        layout,
        'child',
        new Set(visible.map((row) => row.key)),
      ),
    ).toBe('r1');
    expect(trajectory.rows.map((row) => row.key)).toEqual([
      'r1',
      'spawn',
      'r2',
      'child',
      'last',
    ]);
  });

  // 【補足】親が存在しない・重複している・別のターンにある場合、いずれも親を推測せずターン直下に置く
  // （親の探索は同じターン内に限定される）。
  it('keeps missing, duplicate and cross-turn parents independent', () => {
    const children = ['missing', 'duplicate', 'elsewhere'].map(
      (parentToolCallId) => ({
        ...request(parentToolCallId),
        depth: 1,
        parentToolCallId,
      }),
    );
    const trajectory = windowOf([
      request('r1'),
      tool('a', 'duplicate'),
      tool('b', 'duplicate'),
      ...children,
    ]);
    const other = tool('other', 'elsewhere');
    trajectory.rows.push(other);
    trajectory.turns.push({
      ...trajectory.turns[0]!,
      index: 2,
      rowKeys: ['other'],
    });
    const layout = buildTrajectoryLayout(trajectory);
    for (const child of children) {
      expect(layout.ancestors.get(child.key)).toEqual(['turn:ordinal:1']);
      expect(layout.unresolvedParents.has(child.key)).toBe(true);
    }
  });

  // 【補足】タイムラインで範囲選択すると、該当行 a に加えて文脈として祖先（ターン・r1）も残す。範囲の計算は
  // 折りたたみより前に行うので、折りたたみで隠れても範囲判定は変わらない。空集合なら何も残らない。
  it('preserves range context before folding without pretending context is a hit', () => {
    const trajectory = windowOf([request('r1'), tool('a'), request('r2', 2)]);
    const layout = buildTrajectoryLayout(trajectory);
    const range = trajectoryRowsInRange(layout, new Set(['a']));
    expect(range.map((row) => row.key)).toEqual(['turn:ordinal:1', 'r1', 'a']);
    expect(
      visibleTrajectoryRows(layout, range, new Set(['r1'])).map(
        (row) => row.key,
      ),
    ).toEqual(['turn:ordinal:1', 'r1']);
    expect(trajectoryRowsInRange(layout, new Set())).toEqual([]);
  });

  // 【補足】requestIndex が同じリクエスト行が 2 つある（曖昧）、または該当するリクエスト行が無い（9 番）場合、
  // グループを作らずにツール行をターン直下に置く。
  it('does not invent a group for ambiguous request indices or absent headers', () => {
    const layout = buildTrajectoryLayout(
      windowOf([
        request('r1'),
        request('duplicate'),
        tool('a'),
        { ...tool('orphan'), requestIndex: 9 },
      ]),
    );
    expect(layout.groups.has('r1')).toBe(false);
    expect(layout.ancestors.get('a')).toEqual(['turn:ordinal:1']);
    expect(layout.ancestors.get('orphan')).toEqual(['turn:ordinal:1']);
  });

  // 【補足】折りたたみは表示だけの問題で、集計（summarizeTrajectory）やタイムライン（buildTimeline）の結果には
  // 影響しないことを確認する。並列に動いたツール a・b の重なりも実測どおり保たれる。
  // 経過 4500ms（0〜4500）、稼働 2100ms（0〜1600 と 4000〜4500）、メインのリクエスト合計 1500ms。
  it('keeps measured parallel timing and window metrics when records are folded', () => {
    const trajectory = windowOf([
      {
        ...request('r1'),
        timing: { startedAt: 1760000000000, durationMs: 1000 },
      },
      { ...tool('a'), timing: { startedAt: 1760000000800, durationMs: 600 } },
      { ...tool('b'), timing: { startedAt: 1760000001000, durationMs: 600 } },
      {
        ...request('r2', 2),
        timing: { startedAt: 1760000004000, durationMs: 500 },
      },
      { ...tool('c'), requestIndex: 2, timing: { durationMs: 300 } },
    ]);
    const summary = summarizeTrajectory(trajectory);
    expect(summary.elapsedMs).toBe(4500);
    expect(summary.activeMs).toBe(2100);
    expect(summary.mainRequestMs).toBe(1500);
    expect(
      buildTimeline(trajectory, { mode: 'clock' })?.spans.map((span) => [
        span.rowKey,
        span.start,
        span.end,
      ]),
    ).toEqual([
      ['r1', 0, 1000],
      ['a', 800, 1400],
      ['b', 1000, 1600],
      ['r2', 4000, 4500],
    ]);
    expect(
      buildTimeline(trajectory, { mode: 'active' })?.spans.find(
        (span) => span.rowKey === 'r2',
      ),
    ).toMatchObject({ start: 1600, end: 2100 });
    const layout = buildTrajectoryLayout(trajectory);
    expect(
      visibleTrajectoryRows(layout, layout.rows, new Set(['r1'])).map(
        (row) => row.key,
      ),
    ).toEqual(['turn:ordinal:1', 'r1', 'r2', 'c']);
    expect(summarizeTrajectory(trajectory)).toEqual(summary);
  });

  // 【補足】親の指定が parentBlockId（ブロック ID）だけでも親を特定できる。parentBlockId と parentToolCallId が
  // 別々のツールを指して矛盾する場合は、親不明として扱う。
  it('matches parentBlockId and rejects conflicting parent references', () => {
    const good = {
      ...tool('good'),
      depth: 1,
      block: { ...tool('good').block!, parentBlockId: 'spawn' },
    } as TrajectoryRow;
    const bad = {
      ...tool('bad'),
      depth: 1,
      block: {
        ...tool('bad').block!,
        parentBlockId: 'spawn',
        parentToolCallId: 'other',
      },
    } as TrajectoryRow;
    const layout = buildTrajectoryLayout(
      windowOf([request('r1'), tool('spawn'), tool('other'), good, bad]),
    );
    expect(layout.ancestors.get('good')).toEqual(['turn:ordinal:1', 'r1']);
    expect(layout.ancestors.get('bad')).toEqual(['turn:ordinal:1']);
  });
});
