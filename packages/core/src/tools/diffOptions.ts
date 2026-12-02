/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ファイル編集系ツールが使う unified diff（統一差分形式）の生成と、
// 差分統計（DiffStat: 追加/削除の行数・文字数）の計算を行うユーティリティ。
// 主な利用元:
// - packages/core/src/tools/edit.ts / write-file.ts / notebook-edit.ts / shell.ts
//   （createPatchSmart() で確認ダイアログ用の差分を作り、getDiffStat() でテレメトリ用の統計を作る）
// - packages/core/src/tools/modifiable-tool.ts（ユーザーが外部エディタで修正した後の差分再生成）
// 外部ライブラリ `diff`（jsdiff）をラップし、「空白だけの変更」でも差分が消えないようにしている。

import * as Diff from 'diff';
import type { DiffStat } from './tools.js';

// 【補足】既定の差分オプション。context は各ハンク（hunk）前後に付ける文脈行数、
// ignoreWhitespace は空白差を無視するか。`Pick<型, 'キー'|...>` は TypeScript のユーティリティ型で、
// 元の型から指定プロパティだけを抜き出した型を作る（Java には直接の対応物がない）。
export const DEFAULT_DIFF_OPTIONS: Pick<
  Diff.StructuredPatchOptionsNonabortable,
  'context' | 'ignoreWhitespace'
> = {
  context: 3,
  ignoreWhitespace: true,
};

/**
 * Returns true when the unified diff patch string contains at least one hunk.
 *
 * 日本語
 * unified diff のパッチ文字列にハンク（変更箇所のまとまり）が 1 つ以上含まれていれば true を返す。
 * 【補足】ハンクは `@@ -a,b +c,d @@` で始まる行なので、改行直後の `@@ ` の有無で判定している。
 */
export function hasHunks(patch: string): boolean {
  return patch.includes('\n@@ ');
}

/**
 * Creates a unified diff patch with smart whitespace handling.
 *
 * Uses ignoreWhitespace:true first to produce clean diffs when content and
 * whitespace change together. Falls back to ignoreWhitespace:false when no
 * hunks are found, so that whitespace-only edits (e.g. re-indentation) still
 * produce a visible diff instead of "No changes detected".
 *
 * 日本語
 * 空白を賢く扱う unified diff パッチを作成する。
 *
 * まず ignoreWhitespace:true で作成し、内容と空白が同時に変わった場合でも見やすい差分にする。
 * ハンクが 1 つも見つからなければ ignoreWhitespace:false で作り直す。これにより、空白だけの編集
 * （例: インデントの付け直し）でも「No changes detected（変更なし）」ではなく差分が表示される。
 * 【補足】oldHeader / newHeader はパッチのヘッダー行に表示されるラベル（例: 'Current' / 'Proposed'）。
 * `?` 付き引数は省略可能（Java のオーバーロードの代わりに使われる TypeScript の書き方）。
 */
export function createPatchSmart(
  filename: string,
  oldStr: string,
  newStr: string,
  oldHeader?: string,
  newHeader?: string,
): string {
  const cleanPatch = Diff.createPatch(
    filename,
    oldStr,
    newStr,
    oldHeader,
    newHeader,
    DEFAULT_DIFF_OPTIONS,
  );

  if (hasHunks(cleanPatch)) {
    return cleanPatch;
  }

  return Diff.createPatch(filename, oldStr, newStr, oldHeader, newHeader, {
    ...DEFAULT_DIFF_OPTIONS,
    ignoreWhitespace: false,
  });
}

// 【補足】createPatchSmart() の構造化版。文字列ではなく hunks 配列を持つオブジェクトを返し、
// getDiffStat() で行単位の集計に使う。空白無視で差分が出なければ空白込みで再計算する点は同じ。
function structuredPatchSmart(
  filename: string,
  oldStr: string,
  newStr: string,
  oldHeader?: string,
  newHeader?: string,
): Diff.StructuredPatch {
  const result = Diff.structuredPatch(
    filename,
    filename,
    oldStr,
    newStr,
    oldHeader,
    newHeader,
    DEFAULT_DIFF_OPTIONS,
  );

  if (result.hunks.length > 0) {
    return result;
  }

  return Diff.structuredPatch(
    filename,
    filename,
    oldStr,
    newStr,
    oldHeader,
    newHeader,
    {
      ...DEFAULT_DIFF_OPTIONS,
      ignoreWhitespace: false,
    },
  );
}

// 【補足】差分統計を計算する。3 つの版を比べる点がポイント:
//   1. oldStr（現在のファイル内容）→ aiStr（モデルが最初に提案した内容）= model_* の統計
//   2. aiStr → userStr（ユーザーが確認時に修正した最終内容）= user_* の統計
// ユーザーが修正していなければ（aiStr === userStr）user_* は全て 0。
// edit.ts などの execute() から呼ばれ、結果は ToolResult の FileDiff.diffStat に入りテレメトリで使われる。
export function getDiffStat(
  fileName: string,
  oldStr: string,
  aiStr: string,
  userStr: string,
): DiffStat {
  // 【補足】パッチ内の各行を数える内部関数（アロー関数）。'+' で始まる行は追加、'-' は削除。
  // 文字数は先頭の記号 1 文字を除いた長さ。文脈行（' ' 始まり）は数えない。
  const getStats = (patch: Diff.StructuredPatch) => {
    let addedLines = 0;
    let removedLines = 0;
    let addedChars = 0;
    let removedChars = 0;

    patch.hunks.forEach((hunk: Diff.StructuredPatchHunk) => {
      hunk.lines.forEach((line: string) => {
        if (line.startsWith('+')) {
          addedLines++;
          addedChars += line.length - 1;
        } else if (line.startsWith('-')) {
          removedLines++;
          removedChars += line.length - 1;
        }
      });
    });
    return { addedLines, removedLines, addedChars, removedChars };
  };

  const modelPatch = structuredPatchSmart(
    fileName,
    oldStr,
    aiStr,
    'Current',
    'Proposed',
  );
  const modelStats = getStats(modelPatch);

  const userStats =
    aiStr === userStr
      ? {
          addedLines: 0,
          removedLines: 0,
          addedChars: 0,
          removedChars: 0,
        }
      : getStats(
          structuredPatchSmart(fileName, aiStr, userStr, 'Proposed', 'User'),
        );

  return {
    model_added_lines: modelStats.addedLines,
    model_removed_lines: modelStats.removedLines,
    model_added_chars: modelStats.addedChars,
    model_removed_chars: modelStats.removedChars,
    user_added_lines: userStats.addedLines,
    user_removed_lines: userStats.removedLines,
    user_added_chars: userStats.addedChars,
    user_removed_chars: userStats.removedChars,
  };
}
