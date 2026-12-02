/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Jupyter Notebook（.ipynb、中身は JSON）の解析・整形・編集補助。
//   - 読み取り: ノートブックを LLM 向けの読みやすいテキスト（セルごとのコードブロック＋出力）に変換する。
//     packages/core/src/utils/fileUtils.ts（read_file ツール等のファイル読み込み）から呼ばれる。
//   - 編集: セル ID の解決・生成、source の配列/文字列形式の維持、元の JSON インデントを保ったシリアライズ。
//     packages/core/src/tools/notebook-edit.ts（ノートブック編集ツール）から呼ばれる。
// ノートブックは外部（リポジトリ）由来の信頼できない入力なので、ANSI エスケープや MIME キー経由の
// プロンプトインジェクションを防ぐ無害化も行う。

import fs from 'node:fs';

// 【補足】1 セルの出力をこの文字数で切り詰める。
const LARGE_OUTPUT_THRESHOLD = 10000;
// 【補足】ノートブック全体のテキスト化結果の上限文字数。超えたら残りのセルを省略する。
const MAX_NOTEBOOK_OUTPUT_CHARS = 100000;

/**
 * Strip ANSI escape sequences so terminal control codes emitted by
 * ipykernel (and any tool that writes to the cell's stdout/stderr) don't
 * leak into the LLM prompt. Covers the four common families:
 *   CSI: ESC [ … final            — colour / cursor / SGR
 *   OSC: ESC ] … BEL or ST        — hyperlinks (`OSC 8`), titles
 *   DCS / APC / PM / SOS: ESC P/_/^/X … ST  — long-form sequences
 *   Lone two-byte escapes in the C1 Fe set (0x40-0x5A, 0x5C-0x5F):
 *     e.g. IND `ESC D`, NEL `ESC E`, HTS `ESC H`, RI `ESC M`.
 *     (CSI's `[` 0x5B is excluded here since it's handled above.)
 * Matching ESC (\x1B) is intentional, so disable no-control-regex here.
 *
 * 日本語
 * ANSI エスケープシーケンスを除去し、ipykernel（およびセルの stdout/stderr に書き込むあらゆるツール）が
 * 出す端末制御コードが LLM のプロンプトに漏れないようにする。よくある 4 系統に対応:
 *   CSI: ESC [ … 終端文字          — 色 / カーソル / SGR
 *   OSC: ESC ] … BEL または ST     — ハイパーリンク（`OSC 8`）、タイトル
 *   DCS / APC / PM / SOS: ESC P/_/^/X … ST — 長い形式のシーケンス
 *   C1 Fe 集合（0x40-0x5A, 0x5C-0x5F）の単独 2 バイトエスケープ:
 *     例: IND `ESC D`、NEL `ESC E`、HTS `ESC H`、RI `ESC M`。
 *     （CSI の `[` 0x5B は上で扱うのでここでは除外。）
 * ESC（\x1B）へのマッチは意図的なので、ここでは no-control-regex を無効化している。
 * 【補足】直下の 2 行は正規表現行に対する特殊コメント（整形抑止・lint 抑止）なので、
 * 間に他のコメントを挟んではいけない。
 */
// prettier-ignore
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[P_^X][^\x1B]*\x1B\\|[@-Z\\-_])/g;
function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, '');
}

// IANA MIME-type grammar: type "/" subtree.subtype with optional
// suffix and parameters. We accept a permissive but ASCII-printable
// shape and reject anything else (newlines, control chars, "[", "]"
// — which would let an attacker-authored notebook break out of the
// `[non-text output: ...]` placeholder and inject prompt-shaped text).
// IANA の MIME タイプ文法: type "/" ツリー.サブタイプ に、任意の接尾辞とパラメータ。
// 寛容だが ASCII 印字可能文字だけの形を受け付け、それ以外（改行、制御文字、"[", "]"）は拒否する。
// これらを許すと、攻撃者が作ったノートブックが `[non-text output: ...]` のプレースホルダーから
// はみ出して、プロンプトのようなテキストを注入できてしまう。
const MIME_TYPE_RE =
  /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:\+[A-Za-z0-9!#$&^_.+-]+)?$/;
function sanitizeMimeTypes(keys: string[]): string[] {
  return keys.filter((k) => MIME_TYPE_RE.test(k));
}

/**
 * Jupyter Notebook cell output types.
 *
 * 日本語
 * Jupyter Notebook のセル出力の型。
 * 【補足】output_type ごとに使うフィールドが異なる: stream → text、execute_result/display_data → data
 * （MIME タイプ → 内容の辞書）、error → ename/evalue/traceback。
 */
export interface NotebookCellOutput {
  output_type: 'stream' | 'execute_result' | 'display_data' | 'error';
  text?: string | string[];
  data?: Record<string, unknown>;
  ename?: string;
  evalue?: string;
  traceback?: string[];
}

/**
 * Jupyter Notebook cell.
 *
 * 日本語
 * Jupyter Notebook のセル。
 * 【補足】直下はセル種別の型で、セル本体の型は下の NotebookCell。編集ツールで作成・変更できるのは
 * 'code' と 'markdown' のみ（EditableNotebookCellType）。
 * source は「1 つの文字列」または「行ごとの文字列配列」のどちらの形式もありうる（nbformat の仕様）。
 */
export type NotebookCellType = 'code' | 'markdown' | 'raw';
export type EditableNotebookCellType = 'code' | 'markdown';

export interface NotebookCell {
  cell_type: NotebookCellType;
  source: string | string[];
  metadata?: Record<string, unknown>;
  outputs?: NotebookCellOutput[];
  execution_count?: number | null;
  id?: string;
}

/**
 * Jupyter Notebook top-level structure.
 *
 * 日本語
 * Jupyter Notebook の最上位構造。
 * 【補足】`[key: string]: unknown` はインデックスシグネチャで、未知のキーも保持できることを表す
 * （再シリアライズ時に元の metadata を失わないため）。
 */
export interface NotebookContent {
  cells: NotebookCell[];
  metadata?: {
    language_info?: { name?: string };
    kernelspec?: { language?: string; display_name?: string };
    [key: string]: unknown;
  };
  nbformat?: number;
  nbformat_minor?: number;
}

// 【補足】読み取り結果。isTruncated は MAX_NOTEBOOK_OUTPUT_CHARS により途中のセルで打ち切ったかどうか。
export interface NotebookReadResult {
  content: string;
  isTruncated: boolean;
}

// 【補足】元ファイルの JSON 書式（インデントと末尾改行）。編集後に書き戻すとき差分を最小にするため保持する。
export interface NotebookJsonFormat {
  indent?: number | string;
  trailingNewline: boolean;
}

// 【補足】source が配列なら連結して 1 つの文字列にする（各要素は末尾に改行を含むので区切りは不要）。
export function normalizeSource(source: string | string[]): string {
  return Array.isArray(source) ? source.join('') : source;
}

// 【補足】JSON を解析し、最低限の構造（オブジェクトであること、cells 配列、各セルがオブジェクト）を検証する。
// 先頭の BOM（U+FEFF）は JSON.parse が受け付けないため除去する。
export function parseNotebook(content: string): NotebookContent {
  const jsonContent =
    content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const parsed = JSON.parse(jsonContent) as unknown;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid notebook: expected a JSON object');
  }

  const notebook = parsed as NotebookContent;
  if (!Array.isArray(notebook.cells)) {
    throw new Error('Invalid notebook: missing cells array');
  }

  for (let i = 0; i < notebook.cells.length; i++) {
    const cell = notebook.cells[i];
    if (!cell || typeof cell !== 'object' || Array.isArray(cell)) {
      throw new Error(`Invalid notebook: cell at index ${i} is not an object`);
    }
  }

  return notebook;
}

// 【補足】元の JSON テキストからインデント（スペース数またはタブ文字列）と末尾改行の有無を推定する。
// 最初の「改行＋空白＋"」の空白部分をインデントとみなす。
export function inferNotebookJsonFormat(content: string): NotebookJsonFormat {
  const lineMatch = content.match(/\n([ \t]+)"/);
  const indent = lineMatch?.[1];
  let inferredIndent: number | string | undefined;
  if (indent !== undefined) {
    inferredIndent = /^ +$/.test(indent) ? indent.length : indent;
  }
  return {
    indent: inferredIndent,
    trailingNewline: content.endsWith('\n'),
  };
}

// 【補足】ノートブックを JSON 文字列に戻す。既定は Jupyter 標準のインデント 1・末尾改行あり。
export function serializeNotebook(
  notebook: NotebookContent,
  format: NotebookJsonFormat = { indent: 1, trailingNewline: true },
): string {
  const serialized = JSON.stringify(notebook, null, format.indent);
  return format.trailingNewline ? `${serialized}\n` : serialized;
}

// 【補足】`cell-<数字>` 形式の ID をセル番号（0 始まりのインデックス）に変換する。形式外なら undefined。
export function parseCellId(cellId: string): number | undefined {
  const match = cellId.match(/^cell-(\d+)$/);
  if (!match?.[1]) {
    return undefined;
  }

  const index = Number.parseInt(match[1], 10);
  return Number.isNaN(index) ? undefined : index;
}

// 【補足】表示・指定用のセル ID。ノートブックにセル固有の id があればそれを、無ければ `cell-<index>` を使う。
// LLM はこの ID でセルを指定して編集する。
export function getCellDisplayId(cell: NotebookCell, index: number): string {
  return typeof cell.id === 'string' && cell.id.length > 0
    ? cell.id
    : `cell-${index}`;
}

// 【補足】全セルが固有 id を持つか。持たない場合 `cell-<index>` はセルの挿入・削除でずれるので不安定。
export function hasStableCellIds(notebook: NotebookContent): boolean {
  return notebook.cells.every(
    (cell) => typeof cell.id === 'string' && cell.id.length > 0,
  );
}

export function findCellIndexesByDisplayId(
  notebook: NotebookContent,
  cellId: string,
): number[] {
  const indexes: number[] = [];
  notebook.cells.forEach((cell, index) => {
    if (getCellDisplayId(cell, index) === cellId) {
      indexes.push(index);
    }
  });
  return indexes;
}

// 【補足】同じ表示 ID が複数セルに該当するか（例: 固有 id が `cell-3` のセルと 3 番目のセルが衝突）。
export function isAmbiguousCellId(
  notebook: NotebookContent,
  cellId: string,
): boolean {
  return findCellIndexesByDisplayId(notebook, cellId).length > 1;
}

// 【補足】ID に一致するセルがちょうど 1 つならそのインデックス、0 個または曖昧なら -1。
export function findCellIndex(
  notebook: NotebookContent,
  cellId: string,
): number {
  const indexes = findCellIndexesByDisplayId(notebook, cellId);
  return indexes.length === 1 ? indexes[0]! : -1;
}

// 【補足】コードブロックの言語名。language_info → kernelspec の順に探し、無ければ 'python'。
export function getNotebookLanguage(notebook: NotebookContent): string {
  return (
    notebook.metadata?.language_info?.name ??
    notebook.metadata?.kernelspec?.language ??
    'python'
  );
}

// 【補足】nbformat 4.5 以降はセル id が仕様上必須なので、新規セルに id を生成すべきかを判定する。
export function shouldGenerateCellIds(notebook: NotebookContent): boolean {
  return (
    (notebook.nbformat ?? 0) > 4 ||
    ((notebook.nbformat ?? 0) === 4 && (notebook.nbformat_minor ?? 0) >= 5)
  );
}

// 【補足】新規セル用に、既存の表示 ID と衝突しない `qwen-cell-<n>` を作る。id 不要な形式なら undefined。
export function makeCellId(notebook: NotebookContent): string | undefined {
  if (!shouldGenerateCellIds(notebook)) {
    return undefined;
  }

  const existingDisplayIds = new Set(
    notebook.cells.map((cell, index) => getCellDisplayId(cell, index)),
  );

  let fallbackIndex = 1;
  let fallback = `qwen-cell-${fallbackIndex}`;
  while (existingDisplayIds.has(fallback)) {
    fallbackIndex++;
    fallback = `qwen-cell-${fallbackIndex}`;
  }
  return fallback;
}

// 【補足】ノートブックが source を配列形式で書いているかを、source を持つ最初のセルから推定する（既定は配列）。
export function inferNotebookSourceArrayStyle(
  notebook: NotebookContent,
): boolean {
  const sourceCell = notebook.cells.find((cell) => cell.source !== undefined);
  return sourceCell ? Array.isArray(sourceCell.source) : true;
}

// 【補足】挿入位置の前のセル → 後ろのセル → ノートブック全体、の順に形式を真似て、書式の一貫性を保つ。
export function inferInsertedCellSourceArrayStyle(
  notebook: NotebookContent,
  insertAt: number,
): boolean {
  const previousCell = notebook.cells[insertAt - 1];
  if (previousCell?.source !== undefined) {
    return Array.isArray(previousCell.source);
  }

  const nextCell = notebook.cells[insertAt];
  if (nextCell?.source !== undefined) {
    return Array.isArray(nextCell.source);
  }

  return inferNotebookSourceArrayStyle(notebook);
}

// 【補足】文字列を source 形式に変換する。配列形式なら各行の末尾の '\n' を残したまま行ごとに分割する
// （例: "a\nb" → ["a\n", "b"]）。nbformat の慣例に合わせるため。
export function toNotebookSource(
  source: string,
  preferArray: boolean,
): string | string[] {
  if (!preferArray) {
    return source;
  }

  if (source.length === 0) {
    return [];
  }

  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\n') {
      lines.push(source.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < source.length) {
    lines.push(source.slice(start));
  }
  return lines;
}

// 【補足】編集後のセルを種別に合わせて整える（引数のセルを直接書き換える）。
// code セルは内容が変わったので古い出力と実行番号を消す。markdown 等ではこれらのキー自体を削除する
// （nbformat では code セル以外は outputs/execution_count を持たない）。
export function normalizeEditedCell(
  cell: NotebookCell,
  finalType: NotebookCellType,
): void {
  cell.cell_type = finalType;
  cell.metadata ??= {};

  if (finalType === 'code') {
    cell.execution_count = null;
    cell.outputs = [];
    return;
  }

  delete cell.execution_count;
  delete cell.outputs;
}

// 【補足】出力テキスト（文字列または行配列）を 1 つの文字列にする。
function processOutputText(text: string | string[] | undefined): string {
  if (!text) return '';
  return Array.isArray(text) ? text.join('') : text;
}

/**
 * Process a single cell output into a text representation.
 * Images are skipped since the primary target models are text-only.
 *
 * 日本語
 * セル出力 1 つをテキスト表現に変換する。
 * 主な対象モデルはテキストのみなので、画像はスキップする。
 */
function processOutput(output: NotebookCellOutput): string {
  switch (output.output_type) {
    case 'stream':
      return stripAnsi(processOutputText(output.text));
    case 'execute_result':
    case 'display_data': {
      const textData = output.data?.['text/plain'];
      if (typeof textData === 'string') return stripAnsi(textData);
      if (Array.isArray(textData)) return stripAnsi(textData.join(''));
      // Non-textual output (image/png, text/html, application/json, widget
      // views, ...): we don't render the payload but don't silently drop
      // it either — surface a placeholder so the LLM knows something
      // was in the cell. Filter to well-formed MIME types so a malicious
      // notebook can't inject prompt-shaped text via crafted data keys.
      // テキスト以外の出力（image/png、text/html、application/json、ウィジェット表示など）:
      // 中身は描画しないが黙って捨てることもしない。セルに何かがあったと LLM に分かるよう
      // プレースホルダーを出す。悪意あるノートブックが細工した data のキーでプロンプトのような
      // テキストを注入できないよう、正しい形式の MIME タイプだけに絞り込む。
      const mimeTypes = output.data
        ? sanitizeMimeTypes(Object.keys(output.data))
        : [];
      if (mimeTypes.length > 0) {
        return `[non-text output: ${mimeTypes.join(', ')}]`;
      }
      return '';
    }
    case 'error': {
      const parts: string[] = [];
      if (output.ename) parts.push(output.ename);
      if (output.evalue) parts.push(output.evalue);
      if (output.traceback?.length) {
        parts.push(output.traceback.join('\n'));
      }
      // ipykernel emits ANSI colour codes in tracebacks by default.
      // ipykernel は既定でトレースバックに ANSI カラーコードを出力する。
      return stripAnsi(parts.join(': '));
    }
    default:
      return '';
  }
}

/**
 * Format a single notebook cell into a readable text block.
 *
 * 日本語
 * ノートブックのセル 1 つを読みやすいテキストブロックに整形する。
 * 【補足】例（code セル）:
 *   --- Code Cell cell-0 [3] ---
 *   ```python
 *   print(1)
 *   ```
 *   Output:
 *   1
 * 出力が長すぎる場合は切り詰め、jq で全出力を見る方法を案内する。
 */
function processCell(
  cell: NotebookCell,
  index: number,
  language: string,
): string {
  const cellId = getCellDisplayId(cell, index);
  const source = normalizeSource(cell.source);
  const parts: string[] = [];

  switch (cell.cell_type) {
    case 'code': {
      const execLabel =
        cell.execution_count != null ? ` [${cell.execution_count}]` : '';
      parts.push(`--- Code Cell ${cellId}${execLabel} ---`);
      parts.push(`\`\`\`${language}`);
      parts.push(source);
      parts.push('```');

      if (cell.outputs?.length) {
        const outputTexts = cell.outputs
          .map(processOutput)
          .filter((t) => t.length > 0);

        if (outputTexts.length > 0) {
          let combined = outputTexts.join('\n');
          if (combined.length > LARGE_OUTPUT_THRESHOLD) {
            combined =
              combined.substring(0, LARGE_OUTPUT_THRESHOLD) +
              `\n... [output truncated, total ${combined.length} chars. Use shell: cat <notebook_path> | jq '.cells[${index}].outputs']`;
          }
          parts.push('Output:');
          parts.push(combined);
        }
      }
      break;
    }
    case 'markdown':
      parts.push(`--- Markdown Cell ${cellId} ---`);
      parts.push(source);
      break;
    case 'raw':
      parts.push(`--- Raw Cell ${cellId} ---`);
      parts.push(source);
      break;
    default:
      parts.push(`--- Cell ${cellId} ---`);
      parts.push(source);
      break;
  }

  return parts.join('\n');
}

/**
 * Read and parse a Jupyter notebook file (.ipynb) into a structured text
 * representation, plus whether the cell listing was truncated.
 *
 * 日本語
 * Jupyter Notebook ファイル（.ipynb）を読み込んで解析し、構造化されたテキスト表現と、
 * セル一覧が切り詰められたかどうかを返す。
 */
export async function readNotebookWithMetadata(
  filePath: string,
): Promise<NotebookReadResult> {
  const raw = await fs.promises.readFile(filePath, 'utf-8');
  return formatNotebookWithMetadata(raw);
}

// 【補足】ノートブックの JSON テキストを LLM 向けのテキストに変換する本体。
// 先頭にヘッダー（言語とセル数）、以降セルごとのブロックを空行区切りで並べ、
// 合計が MAX_NOTEBOOK_OUTPUT_CHARS を超えたら残りのセル数を案内して打ち切る。
export function formatNotebookWithMetadata(raw: string): NotebookReadResult {
  const notebook = parseNotebook(raw);
  const language = getNotebookLanguage(notebook);

  if (!notebook.cells || notebook.cells.length === 0) {
    return { content: '(empty notebook)', isTruncated: false };
  }

  const header = `Jupyter Notebook (${language}, ${notebook.cells.length} cells)`;
  const cellTexts: string[] = [];
  let totalLength = header.length;
  let isTruncated = false;

  for (let i = 0; i < notebook.cells.length; i++) {
    const cellText = processCell(notebook.cells[i]!, i, language);
    totalLength += cellText.length + 2; // +2 for "\n\n" separator （区切りの "\n\n" の 2 文字分）
    if (totalLength > MAX_NOTEBOOK_OUTPUT_CHARS) {
      isTruncated = true;
      cellTexts.push(
        `... [${notebook.cells.length - i} remaining cells truncated, total ${notebook.cells.length} cells. Use shell to inspect: cat <path> | jq '.cells[${i}:]']`,
      );
      break;
    }
    cellTexts.push(cellText);
  }

  return {
    content: `${header}\n\n${cellTexts.join('\n\n')}`,
    isTruncated,
  };
}

/**
 * Read and parse a Jupyter notebook file (.ipynb) into a structured text
 * representation. Returns a formatted string with all cells and their outputs.
 *
 * 日本語
 * Jupyter Notebook ファイル（.ipynb）を読み込んで解析し、構造化されたテキスト表現にする。
 * すべてのセルとその出力を含む整形済み文字列を返す。
 * 【補足】切り詰め有無が不要な呼び出し側向けの簡易版。
 */
export async function readNotebook(filePath: string): Promise<string> {
  return (await readNotebookWithMetadata(filePath)).content;
}
