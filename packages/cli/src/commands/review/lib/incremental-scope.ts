/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// One import hop past what the round actually touched.
//
// `narrow-diff.ts` decides which of the PR's own sections an incremental round
// publishes: the ones the delta touched, emitted whole. That is the saving
// incremental review exists for — a round touching 2 files of 40 reviews 2 —
// and it is also, on its own, unsound in one direction.
//
// "Clean" is a verdict about the code as it stood. The previous round cleared
// a caller against the callee it imported THEN; the fix under review moves the
// callee, and a scope holding only the touched files never re-opens the
// caller. The breakage retires silently and permanently, because the next
// clean round re-anchors past it. The caller is unchanged by definition, so no
// delta capture can show it — which is exactly why this cannot be a narrowing
// and has to be a widening.
//
// So every still-clean SOURCE file one import hop from a touched one re-enters
// the scope with its full-range hunks, and the plan records WHY
// (`incremental.scope.interaction[]`), so the chunk brief can point its agent
// at the seam — "do your uses of what changed still hold" — instead of a
// from-scratch re-review that re-reports what the earlier round already ruled
// on.
//
// One hop, dependents only, source files only. The callee-side risk lives in
// the changed file's own chunk (its agent reads callees from the worktree),
// test dependents are `build-test`'s job, and a barrel re-export between
// caller and callee hides the edge — a documented miss that leaves exactly the
// floor incremental review had before widening existed. The specifier scan is
// a regex heuristic on purpose, and its error directions are chosen: a false
// positive reviews a file once more than needed, a false negative never drops
// below the unwidened floor.
//
// Everything here is pure but for one injected reader, so the whole decision
// is unit-testable without a repository.
// ラウンドで変更されたファイルからインポート関係を 1 段たどる。
// narrow-diff.ts は PR 全体の差分から、増分ラウンドで変更されたセクションだけを選び、各セクションを丸ごと公開する。
// 40 ファイルのうち 2 件が変われば 2 件だけをレビューできるが、それだけでは見逃しが生じる。
// 前回確認済みという判定が保証するのは当時のコードであり、呼び出し先だけを修正すると、変更のない利用側と新しい呼び出し先の組み合わせを確認できない。
// 次のラウンドで問題なしとして起点が進むと、その不具合は以後も検出されない。
// 未変更の利用側は増分差分には出ないので、対象を広げて見つける必要がある。
// そこで変更ファイルを直接インポートする確認済みのソースを、元の全範囲のハンクとともに戻し、理由を incremental.scope.interaction[] に記録する。
// 各担当者には以前の指摘を一から繰り返すのではなく、変更部分の使い方が引き続き妥当かを確認するよう伝える。
// 追加は利用側のソースの 1 段目まで。
// 呼び出し先側は変更ファイルの担当者がワークツリーを読み、テストは build-test が担当する。
// 再エクスポートを経由する依存関係は見逃すが、それでも拡張前の確認範囲は確保される。
// 指定子の走査には意図的に正規表現を使う。
// 誤検出ではレビューが 1 回増え、未検出でも拡張前を下回らない。
// 読み取り関数だけを外部から渡すため、判断全体をリポジトリなしで単体テストできる。

// 【補足】このファイルの役割: 増分レビュー（`fetch-pr --since <sha>`）で、前回からの変更ファイルに加えて
// 「変更ファイルを直接 import している、前回問題なしだったソースファイル」もレビュー範囲に戻す。
// - 呼び出し元: packages/cli/src/commands/review/fetch-pr.ts（narrow-diff.ts の selectNarrowing の結果を widenScope に渡す）
// - 依存先: lib/import-graph.ts の dependentsOfChanged（import 指定子の正規表現走査）と discoverWorkspacePackages
// - 出力: WidenedScope.paths（公開する差分セクションのパス集合）と scope（計画 JSON の incremental.scope に入る記録）
// 例: a.ts を修正し、b.ts が a.ts を import していれば、b.ts も interaction として再レビュー対象になる。

import type { NarrowSelection } from './narrow-diff.js';
import {
  dependentsOfChanged,
  discoverWorkspacePackages,
} from './import-graph.js';

/** A still-clean file pulled in because it imports a changed one. */
// 変更ファイルをインポートするため再び対象になった、確認済みのファイル。
export interface InteractionFile {
  path: string;
  importsChanged: string[];
}

export interface IncrementalScope {
  /** The anchor this scope was computed against, full sha. */
  // この範囲を計算する基準にした起点の完全な SHA。
  anchor: string;
  /** Touched since the anchor, and carrying a section of the PR's own diff. */
  // 起点以降に変更され、PR 自身の差分にセクションがあるファイル。
  deltaFiles: string[];
  /** Still-clean files the widening pulled in, with the edges that did it. */
  // 範囲拡張で再び対象にした確認済みのファイルと、追加理由となった依存関係。
  interaction: InteractionFile[];
  /** Clean source files the widening considered and did NOT pull in. */
  // 範囲拡張で候補にしたものの、追加しなかった確認済みのソースファイル。
  contextFileCount: number;
}

export interface WidenedScope {
  /** Every path to publish: what the delta touched, plus what imports it. */
  // 公開対象の全パス。
  // 増分差分で変更されたものと、それをインポートするものを含む。
  paths: Set<string>;
  /** The record the plan carries and the chunk briefs read. */
  // 計画に記録し、各担当者への指示を作る際に参照する情報。
  scope: IncrementalScope;
}

export interface WidenInput {
  /** Full sha of the anchor, for the report. */
  // レポート用の、起点を示す完全な SHA。
  anchor: string;
  /** What `selectNarrowing` decided — its guards have already passed. */
  // selectNarrowing が選んだ結果。
  // そこでの前提条件はすでに満たしている。
  selection: NarrowSelection;
  /** Read a repo-relative file from the worktree; null when unreadable. */
  // リポジトリ相対パスでワークツリーのファイルを読む。
  // 読めなければ null。
  readWorktree: (repoRelPath: string) => string | null;
}

/**
 * Widen a narrowing by one import hop.
 *
 * This never declines and never narrows: with nothing to pull in it returns
 * exactly the paths the narrowing selected, so the unwidened round is the
 * floor rather than a separate path that could disagree with it.
 */
// 絞り込んだ範囲をインポート関係の 1 段分だけ広げる。
// 処理を取りやめたり、対象をさらに減らしたりはしない。
// 追加するものがなければ元のパスをそのまま返すので、拡張前の範囲が常に下限となる。
export function widenScope(input: WidenInput): WidenedScope {
  const { anchor, selection, readWorktree } = input;
  const touched = new Set(selection.touched);

  // Test and docs dependents stay out: re-running tests is `build-test`'s job,
  // and prose does not call functions.
  // 利用側がテストや文書であれば追加しない。
  // テストの再実行は build-test が担当し、文書の文章が関数を呼び出すことはない。
  const candidates = selection.sections
    .filter((f) => f.kind === 'source' && !f.binary && !touched.has(f.path))
    .map((f) => f.path);
  const packages = discoverWorkspacePackages(
    [...touched, ...candidates],
    readWorktree,
  );
  const interaction = dependentsOfChanged(
    touched,
    candidates,
    readWorktree,
    packages,
  );

  // 【補足】interaction は Map<依存側パス, import している変更ファイル[]>。
  // スプレッド構文 `[...a, ...b]` で配列を連結し Set で重複を除く。出力は決定的（テストや差分比較が安定する）に
  // なるよう sort / localeCompare で並べ替える。contextFileCount は候補のうち追加されなかったファイル数。
  const paths = new Set([...touched, ...interaction.keys()]);
  return {
    paths,
    scope: {
      anchor,
      deltaFiles: [...touched].sort(),
      interaction: [...interaction.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([path, importsChanged]) => ({ path, importsChanged })),
      contextFileCount: candidates.filter((p) => !interaction.has(p)).length,
    },
  };
}
