/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { layoutCommitGraph } from './commitGraph';

// 【補足】このファイルの役割: utils/commitGraph.ts の layoutCommitGraph() の単体テスト。
// git log のようなコミット一覧（新しい順）から、`git log --graph` 風の描画レイアウトを計算する。
// 各行（row）について次を求める:
//   - column: そのコミットの丸印を置くレーン（縦線の列番号）、color: 線の色番号
//   - incoming: 上の行からノードに入ってくる線 / outgoing: ノードから親へ向かう線（親ごとに 1 本）
//   - through: ノードに触れずに素通りする線 / after: この行より下でまだ続いている線
//   - width: その行で使うレーン数
// アルゴリズムの要点: 各レーンは「次に来るはずのコミット」を待つ。コミットは自分を待つ最小番号の
// レーンに置かれ、同じコミットを待つ他のレーンはそこで合流する。空いたレーンは再利用される。

// 【補足】テストデータを短く書くためのヘルパー。c('m', 'a', 'b') は「コミット m、親は a と b」。
// `...parents` は可変長引数（Java の String... と同じ）。
const c = (sha: string, ...parents: string[]) => ({ sha, parents });

describe('layoutCommitGraph', () => {
  it('keeps a linear history in one lane with one colour', () => {
    const rows = layoutCommitGraph([c('c', 'b'), c('b', 'a'), c('a')]);
    expect(rows.map((r) => r.column)).toEqual([0, 0, 0]);
    expect(rows.map((r) => r.color)).toEqual([0, 0, 0]);
    expect(rows[0].incoming).toEqual([]);
    expect(rows[0].outgoing).toEqual([{ column: 0, color: 0 }]);
    expect(rows[1].incoming).toEqual([{ column: 0, color: 0 }]);
    expect(rows[2].outgoing).toEqual([]);
    expect(rows[2].after).toEqual([]);
    expect(rows.every((r) => r.width === 1)).toBe(true);
  });

  it('opens a second lane for a merge and closes it at the fork point', () => {
    // m merges f into main; both descend from base.
    // （訳）m は f を main にマージしたコミット。どちらも base から分岐している。
    const rows = layoutCommitGraph([
      c('m', 'main1', 'f'),
      c('f', 'base'),
      c('main1', 'base'),
      c('base'),
    ]);
    const [merge, feature, main1, base] = rows;
    expect(merge.column).toBe(0);
    expect(merge.outgoing).toEqual([
      { column: 0, color: 0 },
      { column: 1, color: 1 },
    ]);
    expect(merge.width).toBe(2);
    expect(feature.column).toBe(1);
    expect(feature.color).toBe(1);
    expect(feature.through).toEqual([{ column: 0, color: 0 }]);
    expect(feature.outgoing).toEqual([{ column: 1, color: 1 }]);
    expect(main1.column).toBe(0);
    expect(main1.through).toEqual([{ column: 1, color: 1 }]);
    expect(main1.width).toBe(2);
    // Both lanes wait for base; they converge on the lowest one at its node.
    // （訳）両方のレーンが base を待っており、base のノードで番号の小さい方のレーンに合流する。
    expect(base.column).toBe(0);
    expect(base.incoming).toEqual([
      { column: 0, color: 0 },
      { column: 1, color: 1 },
    ]);
    expect(base.after).toEqual([]);
  });

  it('merges every lane waiting for a commit into its node', () => {
    // Two branch tips share the same parent.
    // （訳）2 つのブランチの先端（x と y）が同じ親 p を持つ。
    const rows = layoutCommitGraph([c('x', 'p'), c('y', 'p'), c('p')]);
    expect(rows[1].column).toBe(1);
    expect(rows[1].outgoing).toEqual([{ column: 1, color: 1 }]);
    expect(rows[2].column).toBe(0);
    expect(rows[2].incoming).toEqual([
      { column: 0, color: 0 },
      { column: 1, color: 1 },
    ]);
    expect(rows[2].through).toEqual([]);
  });

  // 【補足】t1 / t2 は別の親を持つ独立したブランチ先端。空きレーンがあればそれを使い、
  // なければ新しいレーンを開く（グラフが不必要に横に広がらないようにするため）。
  it('reuses freed lanes before opening new ones', () => {
    const rows = layoutCommitGraph([
      c('a', 'b'),
      c('t1', 'old'),
      c('b', 'c'),
      c('t2', 'old2'),
      c('c'),
    ]);
    expect(rows.map((r) => r.column)).toEqual([0, 1, 0, 2, 0]);
    // c has no parents: lane 0 closes and the trailing lanes stay open.
    // （訳）c には親がないのでレーン 0 は閉じ、後ろのレーン（old / old2 待ち）は開いたまま残る。
    // 【補足】一覧の範囲外にある親（old, old2）を待つレーンは閉じられない。
    expect(rows[4].after).toEqual([
      { column: 1, color: 1 },
      { column: 2, color: 2 },
    ]);
  });

  it('gives an unseen parent of a merge a fresh lane and colour', () => {
    const rows = layoutCommitGraph([c('m', 'a', 'b'), c('a'), c('b')]);
    expect(rows[0].outgoing).toEqual([
      { column: 0, color: 0 },
      { column: 1, color: 1 },
    ]);
    expect(rows[2].column).toBe(1);
    expect(rows[2].color).toBe(1);
  });
});
