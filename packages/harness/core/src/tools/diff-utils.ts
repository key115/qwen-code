/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as Diff from 'diff';
import type { StructuredPatchHunk } from './tools.js';

// 【補足】このファイルの役割:
// 2 つの文字列（変更前・変更後のファイル内容）の差分を作る小さなユーティリティ。npm の `diff` ライブラリを使う。
// - getDiffContextSnippet: 変更箇所の前後数行だけを抜き出した「抜粋」を作る。
//   attachments/generators/file-generators.ts で、ファイルが外部で変更されたことを LLM に通知する際に使う。
// - getStructuredPatch: 差分を hunk（変更のかたまり）の配列として返す。
//   tools/edit.ts と tools/write-file.ts がツール結果（UI 表示用の structuredPatch）に使う。

/**
 * Generates a snippet of the diff between two strings, including a few lines of context around the changes.
 *
 * 日本語
 * 2 つの文字列の差分について、変更箇所の前後数行（コンテキスト）を含む抜粋を生成する。
 *
 * 【補足】処理の流れ（行番号はすべて「新しい内容」側の 0 始まりインデックス）:
 * 1. diffLines で行単位の差分を取り、追加行の範囲・削除位置を ranges に記録する。
 *    削除行は新しい内容には存在しないので、削除位置を長さ 0 の範囲（start === end）として記録する。
 * 2. 各範囲を前後 contextLines 行（既定 5 行）ずつ広げる。
 * 3. 開始位置でソートし、重なる・接する範囲を 1 つに併合する。
 * 4. 範囲の間の省略部分を '...' で表して連結する。
 * 例: 100 行のファイルの 50 行目だけ変わった場合 → "...\n(45〜55 行目)\n..." のような文字列になる。
 * 元の内容が空（新規作成）なら、また差分が無いなら、新しい内容全体を返す。
 */
export function getDiffContextSnippet(
  originalContent: string,
  newContent: string,
  contextLines = 5,
): string {
  if (!originalContent) {
    return newContent;
  }

  const changes = Diff.diffLines(originalContent, newContent);
  const newLines = newContent.split(/\r?\n/);
  const ranges: Array<{ start: number; end: number }> = [];
  let newLineIdx = 0;

  for (const change of changes) {
    if (change.added) {
      ranges.push({ start: newLineIdx, end: newLineIdx + (change.count ?? 0) });
      newLineIdx += change.count ?? 0;
    } else if (change.removed) {
      ranges.push({ start: newLineIdx, end: newLineIdx });
    } else {
      newLineIdx += change.count ?? 0;
    }
  }

  if (ranges.length === 0) {
    return newContent;
  }

  const expandedRanges = ranges.map((r) => ({
    start: Math.max(0, r.start - contextLines),
    end: Math.min(newLines.length, r.end + contextLines),
  }));
  expandedRanges.sort((a, b) => a.start - b.start);
  const mergedRanges: Array<{ start: number; end: number }> = [];

  if (expandedRanges.length > 0) {
    let current = expandedRanges[0];
    for (let i = 1; i < expandedRanges.length; i++) {
      const next = expandedRanges[i];
      if (next.start <= current.end) {
        current.end = Math.max(current.end, next.end);
      } else {
        mergedRanges.push(current);
        current = next;
      }
    }
    mergedRanges.push(current);
  }

  const outputParts: string[] = [];
  let lastEnd = 0;

  for (const range of mergedRanges) {
    if (range.start > lastEnd) outputParts.push('...');
    outputParts.push(newLines.slice(range.start, range.end).join('\n'));
    lastEnd = range.end;
  }

  if (lastEnd < newLines.length) {
    outputParts.push('...');
  }
  return outputParts.join('\n');
}

/**
 * Generates structured patch hunks from a diff between two strings.
 *
 * 日本語
 * 2 つの文字列の差分から、構造化されたパッチの hunk（変更のかたまり）配列を生成する。
 * 【補足】前後 3 行のコンテキスト付き、空白の違いも差分として扱う。newHeader はパッチ見出しの
 * 「変更後」側のラベル（Edit では 'Modified'、Write では 'Written' など）。
 * diff ライブラリの hunk から必要なフィールドだけを取り出し、tools.ts の StructuredPatchHunk 型に揃える。
 */
export function getStructuredPatch(
  fileName: string,
  oldContent: string,
  newContent: string,
  newHeader = 'Modified',
): StructuredPatchHunk[] {
  return Diff.structuredPatch(
    fileName,
    fileName,
    oldContent,
    newContent,
    'Original',
    newHeader,
    { context: 3, ignoreWhitespace: false },
  ).hunks.map((hunk) => ({
    oldStart: hunk.oldStart,
    oldLines: hunk.oldLines,
    newStart: hunk.newStart,
    newLines: hunk.newLines,
    lines: hunk.lines,
  }));
}
