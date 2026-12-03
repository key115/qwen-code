/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Fixtures mirror the TUI counterpart's tests
// (packages/cli/src/ui/components/background-view/agent-forest.test.ts) so
// the two ports can't silently diverge in semantics.
//
// 日本語
// テスト用のデータ（fixture）は TUI 側の対応するテスト
// （packages/cli/src/ui/components/background-view/agent-forest.test.ts）と揃えてある。
// 2 つの移植版（TUI 版と Web 版）の意味が気付かないうちにずれないようにするため。
//
// 【補足】このファイルの役割: agentForest.ts の純粋関数群の単体テスト。
// サブエージェントは入れ子で起動でき、タスクパネルにはフラットな一覧（スナップショット）で届く。
// それを「親の直下に子を並べる表示順」（reorderChildrenUnderParents）、「各行の見かけ上の深さと
// 親が消えたか」（computeAgentTreeInfo）、「ユーザーの操作を止めている前面のエージェント」
// （computeUserBlockingIds）に変換する処理を検証する。親が見当たらない・親子が循環している
// といった不完全なデータでも、要素を落とさず無限ループしないことが重要な観点。

import { describe, expect, it } from 'vitest';
import {
  type AgentForestNode,
  computeAgentTreeInfo,
  computeUserBlockingIds,
  reorderChildrenUnderParents,
} from './agentForest';

// 【補足】テスト用ノード型。kind は 'agent' / 'shell' / 'monitor' などのタスク種別。
// extends は Java のインターフェース継承と同様で、AgentForestNode の項目（parentAgentId など）も持つ。
interface TestNode extends AgentForestNode {
  kind: string;
  id?: string;
}

// 【補足】エージェントのノードを作るヘルパー。Partial<T> は T の全項目を省略可能にした型で、
// 親 ID などテストごとに変えたい項目だけを overrides で上書きする（スプレッド構文 `...`）。
function agent(id: string, overrides: Partial<TestNode> = {}): TestNode {
  return { kind: 'agent', id, ...overrides };
}

// 【補足】結果の並び順を比較しやすくするため、エージェントは id、それ以外は kind に置き換えた配列にする。
function idsOf(entries: readonly TestNode[]): Array<string | undefined> {
  return entries.map((e) => (e.kind === 'agent' ? e.id : e.kind));
}

// 【補足】フラットな一覧を「親のすぐ後ろに子孫を深さ優先で並べる」順に並べ替える処理の検証。
describe('reorderChildrenUnderParents', () => {
  it('keeps a flat roster unchanged', () => {
    const entries = [agent('a'), agent('b'), agent('c')];
    expect(idsOf(reorderChildrenUnderParents(entries))).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  // 【補足】親 p と子 p-child の間に無関係な q が挟まっていても、子が親の直後に移動すること。
  it('pulls a child from behind an interleaving sibling up under its parent', () => {
    const entries = [
      agent('p'),
      agent('q'),
      agent('p-child', { parentAgentId: 'p' }),
    ];
    expect(idsOf(reorderChildrenUnderParents(entries))).toEqual([
      'p',
      'p-child',
      'q',
    ]);
  });

  // 【補足】孫まである多段のツリーを深さ優先（root → child-1 → grandchild → child-2）で並べ、
  // 兄弟同士は入力順を保つこと。
  it('orders a multi-level tree depth-first with siblings in input order', () => {
    const entries = [
      agent('root'),
      agent('child-1', { parentAgentId: 'root' }),
      agent('other-root'),
      agent('grandchild', { parentAgentId: 'child-1' }),
      agent('child-2', { parentAgentId: 'root' }),
    ];
    expect(idsOf(reorderChildrenUnderParents(entries))).toEqual([
      'root',
      'child-1',
      'grandchild',
      'child-2',
      'other-root',
    ]);
  });

  // 【補足】シェルやモニターなどエージェント以外のタスクは並べ替えの対象外で、元の位置に留まること。
  // エージェントだけが、空いている位置に並べ替え後の順で詰め直される。
  it('keeps non-agent entries at their exact positions', () => {
    const shell: TestNode = { kind: 'shell', id: 'sh-1' };
    const monitor: TestNode = { kind: 'monitor', id: 'mon-1' };
    const entries = [
      agent('p'),
      shell,
      agent('q'),
      agent('p-child', { parentAgentId: 'p' }),
      monitor,
    ];
    const result = reorderChildrenUnderParents(entries);
    expect(idsOf(result)).toEqual(['p', 'shell', 'p-child', 'q', 'monitor']);
  });

  // 【補足】親がスナップショットから消えた（完了して登録解除された等）エージェントは、エラーにせず
  // ルート扱いとして元の位置に残すこと。
  it('treats an agent with a departed parent as a root in input order', () => {
    const entries = [
      agent('a'),
      agent('orphan', { parentAgentId: 'gone' }),
      agent('b'),
    ];
    expect(idsOf(reorderChildrenUnderParents(entries))).toEqual([
      'a',
      'orphan',
      'b',
    ]);
  });

  // 【補足】x の親が y、y の親が x という循環した異常データでも、要素を落とさず全件返すこと
  // （ルートが見つからず誰も出力されない、という事態を防ぐ）。
  it('does not drop members of a parent cycle', () => {
    const entries = [
      agent('x', { parentAgentId: 'y' }),
      agent('y', { parentAgentId: 'x' }),
      agent('z'),
    ];
    const result = reorderChildrenUnderParents(entries);
    expect(result).toHaveLength(3);
    expect(new Set(idsOf(result))).toEqual(new Set(['x', 'y', 'z']));
  });

  // 【補足】自分自身を親に指定した異常データは親子関係として扱わないこと。
  it('ignores a self-parent reference', () => {
    const entries = [agent('a', { parentAgentId: 'a' }), agent('b')];
    expect(idsOf(reorderChildrenUnderParents(entries))).toEqual(['a', 'b']);
  });

  it('ignores a shell task whose id collides with a parentAgentId', () => {
    // Only kind === 'agent' entries participate in the tree; a shell task
    // with the same id must not adopt the agent as its child.
    // ツリーに参加するのは kind === 'agent' のエントリだけ。同じ id を持つシェルタスクが、
    // そのエージェントを自分の子として引き取ってはならない。
    const shell: TestNode = { kind: 'shell', id: 'p' };
    const entries = [shell, agent('child', { parentAgentId: 'p' }), agent('q')];
    expect(idsOf(reorderChildrenUnderParents(entries))).toEqual([
      'shell',
      'child',
      'q',
    ]);
  });
});

// 【補足】各エージェント行のインデント量（visibleDepth: 見えている祖先の数）と、
// 親が消えて孤児（orphaned）になったかどうかの計算を検証する。戻り値は id → 情報 の Map。
describe('computeAgentTreeInfo', () => {
  it('computes visible depth along the present parent chain', () => {
    const entries = [
      agent('root'),
      agent('child', { parentAgentId: 'root' }),
      agent('grandchild', { parentAgentId: 'child' }),
    ];
    const info = computeAgentTreeInfo(entries);
    expect(info.get('root')).toEqual({ visibleDepth: 0, orphaned: false });
    expect(info.get('child')).toEqual({ visibleDepth: 1, orphaned: false });
    expect(info.get('grandchild')).toEqual({
      visibleDepth: 2,
      orphaned: false,
    });
  });

  // 【補足】親が見当たらないエージェントは深さ 0（ルート）に昇格し、orphaned: true の印が付くこと。
  it('promotes an agent with a departed parent to visible root and flags it', () => {
    const entries = [agent('orphan', { parentAgentId: 'gone' })];
    expect(computeAgentTreeInfo(entries).get('orphan')).toEqual({
      visibleDepth: 0,
      orphaned: true,
    });
  });

  // 【補足】深さは「消えた祖先の手前まで」しか数えないこと。orphaned になるのは親が直接消えた
  // parent だけで、その子 child は親が見えているので orphaned: false になる。
  it('counts depth up to the nearest missing ancestor only', () => {
    const entries = [
      agent('parent', { parentAgentId: 'gone' }),
      agent('child', { parentAgentId: 'parent' }),
    ];
    const info = computeAgentTreeInfo(entries);
    expect(info.get('parent')).toEqual({ visibleDepth: 0, orphaned: true });
    expect(info.get('child')).toEqual({ visibleDepth: 1, orphaned: false });
  });

  // 【補足】親子が循環していても祖先をたどる処理が無限ループせず終了すること。
  it('terminates on parent cycles', () => {
    const entries = [
      agent('x', { parentAgentId: 'y' }),
      agent('y', { parentAgentId: 'x' }),
    ];
    const info = computeAgentTreeInfo(entries);
    expect(info.get('x')).toEqual({ visibleDepth: 0, orphaned: false });
    expect(info.get('y')).toEqual({ visibleDepth: 0, orphaned: false });
  });
});

// 【補足】「ユーザーの入力を止めている（完了を待たされている）」エージェントの id 集合を求める処理の検証。
// 前面（フォアグラウンド、isBackgrounded: false）で、トップレベルのセッションから前面だけの親子の連鎖で
// たどれるエージェントだけが対象になる。バックグラウンドの親が待っている子はユーザーを止めていない。
describe('computeUserBlockingIds', () => {
  it('tags a top-level foreground agent', () => {
    const entries = [agent('fg', { isBackgrounded: false })];
    expect(computeUserBlockingIds(entries)).toEqual(new Set(['fg']));
  });

  it('never tags background agents', () => {
    const entries = [agent('bg', { isBackgrounded: true })];
    expect(computeUserBlockingIds(entries).size).toBe(0);
  });

  it('does not tag a foreground child awaited by a background parent', () => {
    const entries = [
      agent('bg-parent', { isBackgrounded: true }),
      agent('fg-child', { isBackgrounded: false, parentAgentId: 'bg-parent' }),
    ];
    expect(computeUserBlockingIds(entries).size).toBe(0);
  });

  it('tags a fully-foreground chain down from the top-level session', () => {
    const entries = [
      agent('fg-parent', { isBackgrounded: false }),
      agent('fg-child', { isBackgrounded: false, parentAgentId: 'fg-parent' }),
    ];
    expect(computeUserBlockingIds(entries)).toEqual(
      new Set(['fg-parent', 'fg-child']),
    );
  });

  // 【補足】祖先が見えない場合は、トップレベルまで前面の連鎖が続いているか確認できないので対象外にする。
  it('does not tag when an ancestor is missing from the visible set', () => {
    const entries = [
      agent('fg-child', { isBackgrounded: false, parentAgentId: 'gone' }),
    ];
    expect(computeUserBlockingIds(entries).size).toBe(0);
  });

  it('does not tag members of a parent cycle', () => {
    const entries = [
      agent('x', { isBackgrounded: false, parentAgentId: 'y' }),
      agent('y', { isBackgrounded: false, parentAgentId: 'x' }),
    ];
    expect(computeUserBlockingIds(entries).size).toBe(0);
  });

  it('does not tag entries missing the isBackgrounded flag', () => {
    // The daemon always sends isBackgrounded for agent tasks; a node
    // without it (defensive) must not be claimed as user-blocking.
    // デーモンはエージェントのタスクに必ず isBackgrounded を付けて送る。付いていないノードは
    // （防御的に）ユーザーを止めているものとは見なさない。
    const entries = [agent('unknown')];
    expect(computeUserBlockingIds(entries).size).toBe(0);
  });
});
