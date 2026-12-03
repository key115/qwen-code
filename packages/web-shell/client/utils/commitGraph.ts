/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: git log のコミット一覧を、`git log --graph` のような
// 分岐・合流のグラフ（レーン＝縦線の列）として描画するためのレイアウト計算。
// 呼び出し元: components/dialogs/GitLogDialog.tsx（計算結果の各行を SVG 等で描画する）。
// 用語: レーン（lane）= グラフの縦の列。各レーンは「次に来るはずのコミット（親）」を待っている。

/** A line segment drawn across one row, addressed by lane index. （1 行を横切って描く線分。レーン番号で位置を表す） */
export interface CommitGraphLine {
  column: number;
  color: number;
}

// 【補足】1 コミット（1 行）分の描画情報。
export interface CommitGraphRow {
  /** Lane holding this commit's node. （このコミットのノード（丸印）を置くレーン） */
  column: number;
  /** Colour index of the node and of the lane it continues. （ノードと、それが続けるレーンの色番号） */
  color: number;
  /** Lanes entering the node from the row above (own lane and merged children). （上の行からノードに入ってくるレーン。自分のレーンと、合流してくる子のレーン） */
  incoming: CommitGraphLine[];
  /** Lanes leaving the node toward the row below (one per parent). （ノードから下の行へ出ていくレーン。親ごとに 1 本） */
  outgoing: CommitGraphLine[];
  /** Lanes that cross this row without touching the node. （ノードに触れずにこの行を通過するレーン） */
  through: CommitGraphLine[];
  /** Lanes still open below this row; drawn straight through expanded rows. （この行の下でまだ続いているレーン。展開表示された行ではまっすぐ描く） */
  after: CommitGraphLine[];
  /** Highest lane index touched on this row plus one. （この行で使った最大のレーン番号 + 1。描画幅の計算用） */
  width: number;
}

// 【補足】レーンの状態: 待っているコミットの SHA と、そのレーンの色。
interface Lane {
  sha: string;
  color: number;
}

// 【補足】空き（null）のレーンの最小番号。なければ末尾に新設する番号（= 現在の長さ）。
function firstFree(lanes: Array<Lane | null>): number {
  const free = lanes.indexOf(null);
  return free === -1 ? lanes.length : free;
}

/**
 * Lay out commits (newest first, parents never before children) into lanes.
 *
 * Each lane waits for one commit. A commit takes the lowest lane waiting for
 * it, or a fresh lane when none is; every other lane waiting for it merges in
 * at its node, so a mainline never jogs sideways to meet a fork. Its first
 * parent continues the lane; further parents each get the lane already
 * waiting for them or a new one.
 *
 * 日本語
 * コミット（新しい順で、親が子より前に来ることはない）をレーンに割り付ける。
 *
 * 各レーンは 1 つのコミットを待っている。コミットは自分を待っているレーンのうち最小のものを使い、
 * どれも待っていなければ新しいレーンを使う。自分を待っている他のレーンはすべてそのノードで合流する
 * ので、本流が分岐に合わせて横にずれることはない。第 1 親は同じレーンを引き継ぎ、2 番目以降の親は
 * それぞれ、すでにその親を待っているレーンか新しいレーンを割り当てられる。
 *
 * 【補足】各コミットでの処理手順:
 * 1. 自分を待つレーンを探し、ノードの列と色を決める（なければ空きレーンと新しい色）。
 * 2. 全レーンを走査し、自分を待つレーンは incoming として解放（null）、それ以外は through とする。
 * 3. 親ごとにレーンを割り当てて outgoing を作る（第 1 親は自分の列、マージコミットの 2 番目以降の親は
 *    既存の待ちレーンか新規レーン）。
 * 4. 末尾の空きレーンを詰め、残っているレーンを after に記録、行の幅を計算する。
 */
export function layoutCommitGraph(
  entries: ReadonlyArray<{ sha: string; parents: string[] }>,
): CommitGraphRow[] {
  const lanes: Array<Lane | null> = [];
  let nextColor = 0;
  const rows: CommitGraphRow[] = [];

  for (const entry of entries) {
    const found = lanes.findIndex((lane) => lane?.sha === entry.sha);
    const column = found === -1 ? firstFree(lanes) : found;
    const color = found === -1 ? nextColor++ : lanes[found]!.color;

    const incoming: CommitGraphLine[] = [];
    const through: CommitGraphLine[] = [];
    lanes.forEach((lane, index) => {
      if (!lane) return;
      if (lane.sha === entry.sha) {
        incoming.push({ column: index, color: lane.color });
        lanes[index] = null;
      } else {
        through.push({ column: index, color: lane.color });
      }
    });

    const outgoing: CommitGraphLine[] = [];
    entry.parents.forEach((parent, parentIndex) => {
      if (parentIndex === 0) {
        lanes[column] = { sha: parent, color };
        outgoing.push({ column, color });
        return;
      }
      const existing = lanes.findIndex((lane) => lane?.sha === parent);
      if (existing !== -1) {
        outgoing.push({ column: existing, color: lanes[existing]!.color });
      } else {
        const fresh = firstFree(lanes);
        const freshColor = nextColor++;
        lanes[fresh] = { sha: parent, color: freshColor };
        outgoing.push({ column: fresh, color: freshColor });
      }
    });

    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop();

    const after: CommitGraphLine[] = [];
    lanes.forEach((lane, index) => {
      if (lane) after.push({ column: index, color: lane.color });
    });
    const width =
      1 +
      Math.max(
        column,
        ...incoming.map((l) => l.column),
        ...outgoing.map((l) => l.column),
        ...through.map((l) => l.column),
      );
    rows.push({ column, color, incoming, outgoing, through, after, width });
  }
  return rows;
}
