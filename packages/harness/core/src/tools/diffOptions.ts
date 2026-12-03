/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as Diff from 'diff';
import type { DiffStat } from './tools.js';

// 【補足】このファイルの役割:
// ファイル編集系ツール（Edit / Write / NotebookEdit）が、確認ダイアログや結果表示・統計（テレメトリ）用の
// 差分と差分統計（追加・削除の行数・文字数）を作るための共通設定とヘルパー。
// 主な利用箇所: tools/edit.ts、tools/notebook-edit.ts、tools/confirmation-details-builder.ts、
// tool-executor/state-manager.ts。
// 差分のオプションは「前後 3 行のコンテキスト、空白の違いも差分とみなす」で統一している。

const DEFAULT_STRUCTURED_PATCH_OPTS: Diff.StructuredPatchOptionsNonabortable = {
  context: 3,
  ignoreWhitespace: false,
};

export const DEFAULT_DIFF_OPTIONS: Diff.CreatePatchOptionsNonabortable = {
  context: 3,
  ignoreWhitespace: false,
};

// 【補足】AI の変更量とユーザーの手直し量を分けて集計する。
// - oldStr: 現在のファイル内容、aiStr: AI（モデル）が提案した内容、userStr: ユーザーが確認画面などで修正した最終内容。
// - model_*: oldStr → aiStr の差分（AI が変えた量）。
// - user_*: aiStr → userStr の差分（ユーザーが AI の提案をさらに変えた量）。
// 各差分の行頭が '+' なら追加行、'-' なら削除行として数え、文字数は先頭の記号 1 文字を除いて数える。
export function getDiffStat(
  fileName: string,
  oldStr: string,
  aiStr: string,
  userStr: string,
): DiffStat {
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

  const modelPatch = Diff.structuredPatch(
    fileName,
    fileName,
    oldStr,
    aiStr,
    'Current',
    'Proposed',
    DEFAULT_STRUCTURED_PATCH_OPTS,
  );
  const modelStats = getStats(modelPatch);

  const userPatch = Diff.structuredPatch(
    fileName,
    fileName,
    aiStr,
    userStr,
    'Proposed',
    'User',
    DEFAULT_STRUCTURED_PATCH_OPTS,
  );
  const userStats = getStats(userPatch);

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

/**
 * Shifts hunk line numbers in a unified diff patch string by a given offset.
 * Used when the patch was generated from a file slice (readEditContext)
 * rather than the full file — converts slice-relative to file-relative
 * line numbers.
 *
 * 日本語
 * unified diff 形式のパッチ文字列にある hunk の行番号を、指定したオフセットだけずらす。
 * パッチをファイル全体ではなくファイルの一部（readEditContext で読んだ範囲）から作った場合に使い、
 * 「抜粋内での行番号」を「ファイル全体での行番号」に変換する。
 *
 * 【補足】正規表現は `@@ -旧開始行,旧行数 +新開始行,新行数 @@` という hunk 見出し行にマッチする（`m` フラグで各行頭、
 * `g` フラグで全件）。例: offset=99 なら `@@ -1,3 +1,4 @@` → `@@ -100,3 +100,4 @@`。行数部分（`,3`）はそのまま残す。
 * 大きなファイルを全部読まずに編集する場合に、確認画面で正しい行番号を見せるために必要
 * （tools/confirmation-details-builder.ts から呼ばれる）。
 */
export function adjustPatchLineNumbers(patch: string, offset: number): string {
  if (offset === 0) return patch;
  return patch.replace(
    /^@@ -(\d+)(,\d+)? \+(\d+)(,\d+)? @@/gm,
    (_match, oldStart, oldCount, newStart, newCount) => {
      const adjustedOld = parseInt(oldStart, 10) + offset;
      const adjustedNew = parseInt(newStart, 10) + offset;
      return `@@ -${adjustedOld}${oldCount ?? ''} +${adjustedNew}${newCount ?? ''} @@`;
    },
  );
}
/**
 * Extracts line and character stats from a unified diff patch string.
 * This is useful for reconstructing stats for rejected or errored operations
 * where the full strings may no longer be easily accessible.
 *
 * 日本語
 * unified diff 形式のパッチ文字列から、行数と文字数の統計を取り出す。
 * 拒否された操作やエラーになった操作のように、元の文字列全体をもう簡単には参照できない場合に
 * 統計を再構成するのに便利。
 * 【補足】パッチしか無いので、すべて model_* として数え、user_* は 0 にする。
 */
export function getDiffStatFromPatch(patch: string): DiffStat {
  let addedLines = 0;
  let removedLines = 0;
  let addedChars = 0;
  let removedChars = 0;

  const lines = patch.split('\n');
  for (const line of lines) {
    // Only count lines that are additions or removals,
    // excluding the diff headers (--- and +++) and metadata (\)
    //
    // 日本語
    // 追加行・削除行だけを数え、差分ヘッダー（--- と +++）とメタデータ行（\ で始まる行）は除外する。
    // 【補足】\ の行は "\ No newline at end of file"（末尾に改行なし）のような注記。
    if (line.startsWith('+') && !line.startsWith('+++')) {
      addedLines++;
      addedChars += line.length - 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      removedLines++;
      removedChars += line.length - 1;
    }
  }

  return {
    model_added_lines: addedLines,
    model_removed_lines: removedLines,
    model_added_chars: addedChars,
    model_removed_chars: removedChars,
    user_added_lines: 0,
    user_removed_lines: 0,
    user_added_chars: 0,
    user_removed_chars: 0,
  };
}
