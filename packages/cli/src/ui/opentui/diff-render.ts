/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unified-diff parsing and coloring shared by the tool-confirmation dialog
 * (pre-approval preview) and the message-list tool card (post-execution
 * result). Both are ports of ink's DiffRenderer: an all-additions diff (new
 * file) renders as the file content with a dim line-number gutter; a mixed
 * diff renders gutter + colored +/- prefix lines; the raw diff envelope
 * (Index:/===/---/+++ headers) never reaches the screen.
 *
 * 日本語
 * unified diff（統一差分形式）の解析と色付けを行い、ツール確認ダイアログ
 * （承認前のプレビュー）とメッセージ一覧のツールカード（実行後の結果）で共有する。
 * どちらも ink 版 DiffRenderer の移植で、すべてが追加行の diff（新規ファイル）は
 * 薄い色の行番号ガター（gutter）付きでファイル内容として表示し、追加・削除が
 * 混在する diff はガター + 色付きの +/- 接頭辞付き行で表示する。生の diff の
 * 外枠（Index:/===/---/+++ ヘッダー）は画面に出さない。
 */

// 【補足】このファイルの役割: OpenTUI 版 UI で diff 文字列を「色付きスパンの行配列」に変換する。
// 主な呼び出し元は dialogs-confirm.tsx（編集ツールの承認ダイアログ内プレビュー）と
// transcript-view.tsx（実行済みツールカードの diff 表示）の renderDiffBody()。
// ink 版（packages/cli/src/ui/components/messages/DiffRenderer.tsx 相当）と同じ見た目を
// 保つための移植であり、描画そのものは呼び出し側の OpenTUI コンポーネントが担当する。
// 処理の流れ: parseDiffLines() で行種別と行番号を付与 → renderDiffBody() で
// ガター・接頭辞・色を決めた DiffLine[] を返す。

import { C } from './theme.js';
import { escapeAnsiCtrlCodes } from '../utils/textUtils.js';

/** One rendered diff line = a row of colored spans, so a dim line-number
 * gutter can sit next to normally colored content. */
// 描画される diff の 1 行 = 色付きスパン（span）の並び。これにより薄い色の
// 行番号ガターを通常色の本文の隣に置ける。
// 【補足】type エイリアスで「{text, color} の配列」を表す。Java ならクラス
// List<Span> に相当するが、TS では構造的型付けなのでオブジェクトリテラルをそのまま渡せる。
export type DiffLine = Array<{ text: string; color: string }>;

// 【補足】解析済みの diff 1 行。type はユニオン型（文字列リテラルのどれか 1 つ）で、
// Java の enum に近い役割。oldLine/newLine は該当しない行種別では undefined になる。
interface ParsedDiffLine {
  type: 'add' | 'del' | 'context' | 'hunk' | 'other';
  oldLine?: number;
  newLine?: number;
  content: string;
}

// Port of ink DiffRenderer's parseDiffWithLineNumbers: hunk headers set the
// line counters; everything before the first hunk is skipped.
// ink の DiffRenderer にある parseDiffWithLineNumbers の移植。ハンクヘッダー（@@ 行）で
// 行番号カウンタを設定し、最初のハンクより前（ファイルヘッダー等）はすべて読み飛ばす。
// 【補足】行頭文字で種別を判定する: '+' 追加 / '-' 削除 / ' ' 文脈行 /
// '\' は "\ No newline at end of file" のような注記。本文は escapeAnsiCtrlCodes() で
// ANSI 制御コードを無害化し、ファイル内容に紛れた端末エスケープが画面を壊さないようにする。
function parseDiffLines(diffContent: string): ParsedDiffLine[] {
  const result: ParsedDiffLine[] = [];
  let currentOldLine = 0;
  let currentNewLine = 0;
  let inHunk = false;
  const hunkHeaderRegex = /^@@ -(\d+),?\d* \+(\d+),?\d* @@/;
  for (const line of diffContent.split('\n')) {
    const hunkMatch = line.match(hunkHeaderRegex);
    if (hunkMatch) {
      currentOldLine = parseInt(hunkMatch[1], 10) - 1;
      currentNewLine = parseInt(hunkMatch[2], 10) - 1;
      inHunk = true;
      result.push({ type: 'hunk', content: line });
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+')) {
      currentNewLine++;
      result.push({
        type: 'add',
        newLine: currentNewLine,
        content: escapeAnsiCtrlCodes(line.substring(1)),
      });
    } else if (line.startsWith('-')) {
      currentOldLine++;
      result.push({
        type: 'del',
        oldLine: currentOldLine,
        content: escapeAnsiCtrlCodes(line.substring(1)),
      });
    } else if (line.startsWith(' ')) {
      currentOldLine++;
      currentNewLine++;
      result.push({
        type: 'context',
        oldLine: currentOldLine,
        newLine: currentNewLine,
        content: escapeAnsiCtrlCodes(line.substring(1)),
      });
    } else if (line.startsWith('\\')) {
      result.push({ type: 'other', content: line });
    }
  }
  return result;
}

/** ink DiffRenderer parity: colored, guttered lines for one unified diff. （ink の DiffRenderer と同等: 1 つの unified diff を、色付き・ガター付きの行に変換する） */
// 【補足】2 つの表示モードがある:
//   1. 新規ファイル（追加行・ハンク・注記しか無い）→ 1 から振り直した連番ガター + 本文のみ。
//   2. それ以外 → 削除行は旧行番号、それ以外は新行番号をガターに出し、+/-/空白 の接頭辞を色付け。
// どちらも表示行が無ければ "No changes detected." の 1 行を返す。
export function renderDiffBody(fileDiff: string): DiffLine[] {
  const parsed = parseDiffLines(fileDiff);
  const isNewFile =
    parsed.length > 0 &&
    parsed.every(
      (l) => l.type === 'add' || l.type === 'hunk' || l.type === 'other',
    );
  if (isNewFile) {
    const added = parsed.filter((l) => l.type === 'add');
    if (added.length === 0) {
      return [[{ text: 'No changes detected.', color: C.dim }]];
    }
    const gutterWidth = String(added.length).length;
    return added.map((l, i) => [
      { text: `${String(i + 1).padStart(gutterWidth)} `, color: C.dim },
      { text: l.content, color: C.text },
    ]);
  }
  const displayable = parsed.filter(
    (l) => l.type !== 'hunk' && l.type !== 'other',
  );
  if (displayable.length === 0) {
    return [[{ text: 'No changes detected.', color: C.dim }]];
  }
  const maxLineNumber = Math.max(
    0,
    ...displayable.map((l) => l.oldLine ?? 0),
    ...displayable.map((l) => l.newLine ?? 0),
  );
  const gutterWidth = Math.max(1, String(maxLineNumber).length);
  return displayable.map((l) => {
    const lineNumber = l.type === 'del' ? l.oldLine : l.newLine;
    const prefix = l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' ';
    return [
      {
        text: `${String(lineNumber ?? '').padStart(gutterWidth)} `,
        color: C.dim,
      },
      {
        text: `${prefix} `,
        color: l.type === 'add' ? C.green : l.type === 'del' ? C.red : C.text,
      },
      { text: l.content, color: C.text },
    ];
  });
}
