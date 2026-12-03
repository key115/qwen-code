/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  type AgentForestNode,
  computeAgentTreeInfo,
  computeUserBlockingIds,
  reorderChildrenUnderParents,
  treeRowPrefix,
} from './agent-forest.js';

// 【補足】このファイルの役割:
// - ./agent-forest.ts（ネストしたサブエージェントをツリー表示するための純粋関数群）の単体テスト。
//   サブエージェントはさらにサブエージェントを起動でき、全員が同じフラットな一覧
//   （BackgroundTaskRegistry）に登録される。その一覧を「親の直下に子を並べる」表示順へ直したり、
//   インデントの深さを計算したりする。
// - 呼び出し元: packages/cli/src/ui/hooks/useBackgroundTaskView.ts（並べ替え）、
//   BackgroundTasksDialog.tsx / LiveAgentPanel.tsx（深さ・接頭辞・[blocking] 判定）。
// - 親が一覧から消えている（evict 済み）・親子が循環している、などの壊れたデータでも
//   行を落とさず安全に表示できることを重点的に検証している。

// 【補足】テスト用ノード型。AgentForestNode（parentAgentId などを持つ）を拡張し、
// 'agent' 以外の kind（'shell'・'dream' など）も表現できるようにしている。
interface TestNode extends AgentForestNode {
  kind: string;
  agentId?: string;
  label?: string;
}

function agent(agentId: string, overrides: Partial<TestNode> = {}): TestNode {
  return { kind: 'agent', agentId, ...overrides };
}

// 【補足】結果の並び順を比較しやすいよう、エージェントは agentId、それ以外は kind の文字列に変換する。
function idsOf(entries: readonly TestNode[]): Array<string | undefined> {
  return entries.map((e) => (e.kind === 'agent' ? e.agentId : e.kind));
}

// 【補足】reorderChildrenUnderParents: 登録順に並んだ一覧を、子が親の直後に来るよう並べ替える。
describe('reorderChildrenUnderParents', () => {
  // 【補足】親子関係がなければ順序は一切変えない。
  it('keeps a flat roster unchanged', () => {
    const entries = [agent('a'), agent('b'), agent('c')];
    expect(idsOf(reorderChildrenUnderParents(entries))).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  it('pulls a child from behind an interleaving sibling up under its parent', () => {
    // Registration order: P, Q, P-child — the panel bug this feature fixes.
    // 登録順が P, Q, P の子 になるケース。この機能が直す、パネル表示のバグそのもの
    // （修正前は P の子が無関係な Q の下に表示されていた）。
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

  // 【補足】多段のツリーは深さ優先（root → child-1 → grandchild → child-2）で並び、
  // 兄弟同士は入力順を保つ。ルート同士（root / other-root）の順序も入力順のまま。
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

  // 【補足】シェルや dream などエージェント以外の項目は、元の位置（インデックス）に固定されたまま。
  // エージェントだけが残りの枠の中で並べ替えられる。
  it('keeps non-agent entries at their exact positions', () => {
    const shell: TestNode = { kind: 'shell' };
    const dream: TestNode = { kind: 'dream' };
    const entries = [
      agent('p'),
      shell,
      agent('q'),
      agent('p-child', { parentAgentId: 'p' }),
      dream,
    ];
    const result = reorderChildrenUnderParents(entries);
    expect(idsOf(result)).toEqual(['p', 'shell', 'p-child', 'q', 'dream']);
  });

  // 【補足】親が一覧から消えた（evict 済み）子は、エラーにせずルートとして元の位置に置く。
  it('treats an agent with an evicted parent as a root in input order', () => {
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

  // 【補足】x の親が y、y の親が x という循環データでも、無限ループにならず全件残ることを確認
  // （順序は問わないので Set で比較している）。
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

  // 【補足】自分自身を親に指定した壊れたデータは親子関係として扱わない。
  it('ignores a self-parent reference', () => {
    const entries = [agent('a', { parentAgentId: 'a' }), agent('b')];
    expect(idsOf(reorderChildrenUnderParents(entries))).toEqual(['a', 'b']);
  });
});

// 【補足】computeAgentTreeInfo: 各エージェントについて、画面上のインデント深さ（visibleDepth）と、
// 親が見つからない孤児（orphaned）かどうかを Map<agentId, 情報> で返す。
describe('computeAgentTreeInfo', () => {
  // 【補足】親が全員見えていれば、深さはそのまま 0, 1, 2 と増える。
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

  // 【補足】親が消えた子は深さ 0（ルート扱い）に繰り上げ、orphaned: true で印を付ける。
  it('promotes an agent with an evicted parent to visible root and flags it', () => {
    const entries = [agent('orphan', { parentAgentId: 'gone' })];
    expect(computeAgentTreeInfo(entries).get('orphan')).toEqual({
      visibleDepth: 0,
      orphaned: true,
    });
  });

  it('counts depth up to the nearest missing ancestor only', () => {
    // grandparent evicted: parent is an orphaned root, child sits at depth 1.
    // 祖父母が evict 済み: 親は孤児のルート（深さ 0）になり、子は深さ 1 に位置する。
    const entries = [
      agent('parent', { parentAgentId: 'gone' }),
      agent('child', { parentAgentId: 'parent' }),
    ];
    const info = computeAgentTreeInfo(entries);
    expect(info.get('parent')).toEqual({ visibleDepth: 0, orphaned: true });
    expect(info.get('child')).toEqual({ visibleDepth: 1, orphaned: false });
  });

  it('terminates on parent cycles', () => {
    // reorderChildrenUnderParents appends cycle members flat, so their
    // depth must be 0 — otherwise they'd indent under no rendered parent.
    // reorderChildrenUnderParents は循環のメンバーを平らに（インデントなしで）末尾へ追加するので、
    // その深さは 0 でなければならない。そうしないと、描画されていない親の下にインデントされてしまう。
    const entries = [
      agent('x', { parentAgentId: 'y' }),
      agent('y', { parentAgentId: 'x' }),
    ];
    const info = computeAgentTreeInfo(entries);
    expect(info.get('x')).toEqual({ visibleDepth: 0, orphaned: false });
    expect(info.get('y')).toEqual({ visibleDepth: 0, orphaned: false });
  });
});

// 【補足】computeUserBlockingIds: キャンセルすると「ユーザーの現在のターン」が終わってしまう
// エージェント ID の集合を返す。ダイアログで [blocking] 警告を出す対象の判定に使う。
// 条件は「自分がフォアグラウンドで、トップレベルまでの祖先チェーンもすべてフォアグラウンド」。
// チェーンを証明できない場合（祖先不明・循環）は、誤警告より警告なしの方が安全なので対象外。
describe('computeUserBlockingIds', () => {
  it('tags a top-level foreground agent', () => {
    const entries = [
      agent('fg', { isBackgrounded: false, parentAgentId: null }),
    ];
    expect(computeUserBlockingIds(entries)).toEqual(new Set(['fg']));
  });

  // 【補足】バックグラウンド実行のエージェントはユーザーを待たせないので対象外。
  it('never tags background agents', () => {
    const entries = [
      agent('bg', { isBackgrounded: true, parentAgentId: null }),
    ];
    expect(computeUserBlockingIds(entries).size).toBe(0);
  });

  // 【補足】フォアグラウンドの子でも、それを待っているのがバックグラウンドの親なら
  // ブロックされているのは親であってユーザーではないので対象外。
  it('does not tag a foreground child awaited by a background parent', () => {
    const entries = [
      agent('bg-parent', { isBackgrounded: true, parentAgentId: null }),
      agent('fg-child', { isBackgrounded: false, parentAgentId: 'bg-parent' }),
    ];
    expect(computeUserBlockingIds(entries).size).toBe(0);
  });

  it('tags a fully-foreground chain down from the top-level session', () => {
    const entries = [
      agent('fg-parent', { isBackgrounded: false, parentAgentId: null }),
      agent('fg-child', { isBackgrounded: false, parentAgentId: 'fg-parent' }),
    ];
    expect(computeUserBlockingIds(entries)).toEqual(
      new Set(['fg-parent', 'fg-child']),
    );
  });

  // 【補足】祖先が一覧に無い（evict 済み）とチェーン全体がフォアグラウンドか証明できないので対象外。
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

  // 【補足】parentAgentId を持たない旧形式（legacy）のエントリは、トップレベルとして扱う後方互換性の確認。
  it('treats a legacy entry without parentAgentId as top-level', () => {
    const entries = [agent('legacy', { isBackgrounded: false })];
    expect(computeUserBlockingIds(entries)).toEqual(new Set(['legacy']));
  });
});

// 【補足】treeRowPrefix: 行の先頭に付けるインデント文字列（深さ 1 につき空白 4 つ＋子の印 '↳ '）を返す。
describe('treeRowPrefix', () => {
  it('indents by visible depth with a marker on spawned rows', () => {
    expect(
      treeRowPrefix(agent('root'), { visibleDepth: 0, orphaned: false }),
    ).toBe('');
    expect(
      treeRowPrefix(agent('child', { parentAgentId: 'root' }), {
        visibleDepth: 1,
        orphaned: false,
      }),
    ).toBe('    ↳ ');
  });

  it('clamps the indent at TREE_INDENT_MAX_LEVELS for deep trees', () => {
    // Maintainer mutation-testing on #6191 found removing the clamp
    // survived the suite. A depth-4 row must indent 3 levels (12 spaces),
    // not 4 (16) — the detail view's level badge carries the exact depth.
    //
    // 日本語
    // #6191 でのメンテナーによるミューテーションテスト（mutation testing: コードをわざと壊して
    // テストが失敗するか確かめる手法）で、上限処理（clamp）を消してもテストが通ってしまうことが判明した。
    // 深さ 4 の行は 4 段（16 空白）ではなく 3 段（12 空白）でインデントされなければならない。
    // 正確な深さは詳細ビューのレベル表示（badge）が示す。
    expect(
      treeRowPrefix(agent('deep', { parentAgentId: 'p3' }), {
        visibleDepth: 4,
        orphaned: false,
      }),
    ).toBe('            ↳ ');
  });
});
