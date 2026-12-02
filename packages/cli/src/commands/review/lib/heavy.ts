/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: レビュー対象のファイルが「heavy（大規模な書き換え）」かを判定する。
// heavy と判定されたファイルには、差分の区画（chunk）単位の担当エージェントに加えて、
// ファイル全体を読んで不変条件（invariant）を確認するエージェントが割り当てられる。
// - 呼び出し元: packages/cli/src/commands/review/lib/report.ts（各ファイルの preLines を差分から算出して classifyHeavy を呼び、
//   heavy なら addedRanges と diffRange を計画に含める）
// - PathKind（'source' | 'test' | 'generated' | 'docs'）は lib/diff-plan.ts で定義。
// `import type` は型だけを読み込む ESM 構文で、コンパイル後の JS には残らない。

import type { PathKind } from './diff-plan.js';

/**
 * Heaviness thresholds.
 *
 * Only `source` files qualify. The invariant checklist is about a long-lived
 * stateful object — its fields, timers, collections, error taxonomy. A test
 * file, a lockfile, and a page of prose have none of that, and three whole-file
 * agents on one would be spent for nothing.
 *
 * A file must already have existed at some real size (`HEAVY_MIN_PRE_LINES`) —
 * a brand-new file has `rewriteRatio` 1.0 by definition but is not a *rewrite*,
 * and its chunk agents already own every line of it. On top of that it must be
 * either mostly-new (`HEAVY_REWRITE_RATIO`) or changed in sheer volume
 * (`HEAVY_CHANGED_LINES`), which catches a big edit to a very large file whose
 * ratio stays low.
 */
// 規模の大きい変更を選ぶしきい値。
// 対象は `source` ファイルだけ。
// 不変条件のチェックリストは長期間状態を持つオブジェクトのフィールド、タイマー、コレクション、エラー分類などを確認するもので、テスト、ロックファイル、文書に三つの全ファイル担当を割り当てても意味がない。
// すでに一定の大きさ（`HEAVY_MIN_PRE_LINES`）だったファイルを対象にする。
// 新規ファイルは定義上 `rewriteRatio` が1.0 でも書き換えではなく、すべての行に区画担当がいる。
// その上で、新しい内容の比率（`HEAVY_REWRITE_RATIO`）か変更行数（`HEAVY_CHANGED_LINES`）のどちらかを満たすことを求める。
// 後者で、非常に大きなファイルで比率が低くても変更量が多いケースを拾える。
const HEAVY_MIN_PRE_LINES = 300;
const HEAVY_REWRITE_RATIO = 0.4;
const HEAVY_CHANGED_LINES = 800;

/**
 * Pure heaviness rule, kept free of git so it can be tested on its own.
 *
 * The threshold is compared against the **exact** ratio; only the reported
 * `rewriteRatio` is rounded to 2dp. Rounding first would smear the boundary —
 * 399/1000 rounds to 0.40 and would clear a 0.40 threshold it does not meet.
 */
// Git に依存しない純粋な判定として単独でテストできるようにする。
// しきい値との比較には正確な比率を使い、表示する `rewriteRatio` だけ小数点以下2桁に丸める。
// 先に丸めると 399/1000 が 0.40 になり、本来満たさない 0.40 の境界を通ってしまう。
export function classifyHeavy(input: {
  preLines: number;
  fileLines: number;
  changedLines: number;
  binary: boolean;
  kind: PathKind;
}): { rewriteRatio: number; heavy: boolean } {
  const { preLines, fileLines, changedLines, binary, kind } = input;
  const exactRatio = fileLines > 0 ? changedLines / fileLines : 0;

  // 【補足】heavy になる条件（すべて満たす）:
  //   1. バイナリでない  2. kind が 'source'  3. 変更後のファイルが存在する（fileLines > 0）
  //   4. 変更前が 300 行以上  5. 書き換え比率 >= 0.4 または 変更行数 >= 800
  // 例: 1000 行のファイルで 400 行変更 → 比率 0.4 で heavy。5000 行中 800 行変更 → 比率 0.16 だが行数条件で heavy。
  const heavy =
    !binary &&
    kind === 'source' &&
    // A deletion clears the volume threshold trivially but has no post-image,
    // and the whole-file invariant agents are told to read exactly that.
    // 削除は変更量のしきい値を簡単に超えるが、変更後のファイルはない。
    // 全ファイルの不変条件担当に読むよう指示しているのは、まさにその変更後の内容である。
    fileLines > 0 &&
    preLines >= HEAVY_MIN_PRE_LINES &&
    (exactRatio >= HEAVY_REWRITE_RATIO || changedLines >= HEAVY_CHANGED_LINES);
  return { rewriteRatio: Math.round(exactRatio * 100) / 100, heavy };
}
