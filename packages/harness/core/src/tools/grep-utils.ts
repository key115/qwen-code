/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: grep（ファイル内容検索）ツールの 1 件分のヒット結果を表す型だけを定義する。
// tools.ts の ToolResult 系の型（matches?: GrepMatch[]）から参照され、検索結果を
// UI 表示や後続処理に構造化データとして渡すために使われる。実行ロジックは持たない。

/**
 * Result object for a single grep match
 *
 * 日本語
 * grep の 1 件のマッチ（ヒット行）を表す結果オブジェクト。
 * 【補足】filePath は表示用の（作業ディレクトリからの）相対パス、absolutePath は絶対パス、
 * lineNumber は 1 始まりの行番号、line はその行の本文。isContext が true の行は
 * マッチそのものではなく、前後に表示する文脈行（grep -A/-B/-C 相当）であることを示す。
 * `?` 付きのプロパティは省略可能（Java でいう null 許容フィールドに近いが、キー自体が無くてもよい）。
 */
export interface GrepMatch {
  filePath: string;
  absolutePath: string;
  lineNumber: number;
  line: string;
  isContext?: boolean;
}
