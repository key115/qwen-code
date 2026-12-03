/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * NotebookEditTool — Jupyter notebook cell editing.
 *
 * Supports replace, insert, and delete operations on individual cells.
 *
 * 日本語
 * NotebookEditTool — Jupyter ノートブックのセル編集ツール。
 *
 * 個々のセルに対する置換（replace）・挿入（insert）・削除（delete）に対応する。
 *
 * 【補足】このファイルの役割: LLM が .ipynb ファイル（中身は JSON）をセル単位で安全に編集するためのツール。
 * 通常の Edit ツールで JSON を文字列置換すると構造を壊しやすいため、専用ツールを用意している。
 * config/config.ts のツールレジストリ構築時に登録される。
 * 安全策として、(1) 事前に Read していないファイルや Read 後に変更されたファイルは編集させない、
 * (2) ファイル単位の書き込みロックと書き込み直前の再確認で、並行書き込みやシンボリックリンクのすり替えを防ぐ、
 * (3) 文字コード・改行コード・BOM を元のファイルに合わせて保つ。
 */

import {
  withFileWriteLock,
  pinFileWriteTarget,
  resolveFileWritePath,
} from '../utils/fileWriteTarget.js';
import fs from 'node:fs';
import * as path from 'node:path';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
} from './tools.js';
import { ToolErrorType } from './tool-error.js';
import { readBaselineFor } from '../utils/fileStateCache.js';
import type { Config } from '../config/config.js';
import type { ToolUseContext } from './tool-types.js';
import { DEFAULT_DEFERRED_HINTS } from '../codemode/types.js';
import { isNodeError } from '../utils/errors.js';
import { rewritePosixDrivePath } from '../utils/paths.js';
import { activateConditionalSkillsForPath } from './jit-context.js';
import {
  FileNotTextError,
  notTextWriteRefusal,
  preserveBOM,
  readFileWithMetadata,
  writeTextContent,
} from '../utils/fileWriteUtils.js';
import { stripBOM } from '../utils/stripBom.js';
import {
  type NotebookCell,
  type NotebookContent,
  normalizeNotebook,
  parseCellId,
  getCellSourceText,
} from '../utils/notebook.js';
import { NOTEBOOK_EDIT_TOOL_NAME } from './definitions/base-declarations.js';
import { NOTEBOOK_EDIT_DISPLAY_NAME } from './tool-names.js';
import * as Diff from 'diff';
import { DEFAULT_DIFF_OPTIONS, getDiffStat } from './diffOptions.js';
import { runLogger } from '../utils/runLogger.js';

// ────────────────────────────────────────────────────────────────────────────
// Constants
// （定数の定義）
// ────────────────────────────────────────────────────────────────────────────

// 【補足】LLM に提示するツール説明（短い説明 + 詳しい使い方）。プロンプトの一部なので文字列は変更しない。

const NOTEBOOK_EDIT_DESCRIPTION =
  'Replace the contents of a specific cell in a Jupyter notebook.';

const NOTEBOOK_EDIT_PROMPT = `Completely replaces the contents of a specific cell in a Jupyter notebook (.ipynb file) with new source. Jupyter notebooks are interactive documents that combine code, text, and visualizations, commonly used for data analysis and scientific computing. The notebook_path parameter must be an absolute path, not a relative path. The cell_id is the ID of the cell to edit (as shown in the Read output), or a 0-indexed cell-N format (e.g. cell-0, cell-1). Use edit_mode=insert to add a new cell after the cell specified by cell_id. Use edit_mode=delete to delete the cell specified by cell_id.`;

// ────────────────────────────────────────────────────────────────────────────
// Schema
// （引数の JSON Schema）
// ────────────────────────────────────────────────────────────────────────────

const NOTEBOOK_EDIT_SCHEMA = {
  type: 'object',
  properties: {
    notebook_path: {
      type: 'string',
      description:
        'The absolute path to the Jupyter notebook file to edit (must be absolute, not relative)',
    },
    cell_id: {
      type: 'string',
      description:
        'The ID of the cell to edit. When inserting a new cell, the new cell will be inserted after the cell with this ID, or at the beginning if not specified.',
    },
    new_source: {
      type: 'string',
      description:
        'The new source for the cell. Not required when edit_mode is delete.',
    },
    cell_type: {
      type: 'string',
      enum: ['code', 'markdown'],
      description:
        'The type of the cell (code or markdown). If not specified, it defaults to the current cell type. If using edit_mode=insert, this is required.',
    },
    edit_mode: {
      type: 'string',
      enum: ['replace', 'insert', 'delete'],
      description:
        'The type of edit to make (replace, insert, delete). Defaults to replace.',
    },
  },
  required: ['notebook_path'],
  additionalProperties: false,
};

// ────────────────────────────────────────────────────────────────────────────
// Params
// （引数の型）
// ────────────────────────────────────────────────────────────────────────────

// 【補足】notebook_path=対象ファイル、cell_id=セル ID または "cell-N"（0 始まりの番号）、
// new_source=新しいセル内容、cell_type=code/markdown、edit_mode=replace（既定）/insert/delete。

export interface NotebookEditToolParams {
  notebook_path: string;
  cell_id?: string;
  new_source?: string;
  cell_type?: 'code' | 'markdown';
  edit_mode?: 'replace' | 'insert' | 'delete';
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// （補助的な関数）
// ────────────────────────────────────────────────────────────────────────────

// 【補足】JSON として解析し、失敗したら例外を投げずに null を返す（検証用）。
function safeParseJSON(content: string): unknown | null {
  try {
    return JSON.parse(content);
  } catch {
    return null;
  }
}

// 【補足】ファイルの最終更新時刻（ミリ秒、整数に切り捨て）。取得できなければ 0。
// Read 時に記録した時刻と比べて「Read 後に外部で変更されたか」を判定するのに使う。
function getFileModificationTime(filePath: string): number {
  try {
    return Math.floor(fs.statSync(filePath).mtimeMs);
  } catch {
    return 0;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Invocation
// （ツール呼び出し 1 回分の実行処理）
// ────────────────────────────────────────────────────────────────────────────

class NotebookEditToolInvocation extends BaseToolInvocation<
  NotebookEditToolParams,
  ToolResult
> {
  // 【補足】編集対象の絶対パス。相対パスなら作業ディレクトリ（targetDir）基準で解決する。
  private readonly fullPath: string;

  constructor(
    private readonly config: Config,
    params: NotebookEditToolParams,
    toolName?: string,
    displayName?: string,
  ) {
    super(params, toolName, displayName);
    const notebookPath = rewritePosixDrivePath(params.notebook_path);
    this.fullPath = path.isAbsolute(notebookPath)
      ? notebookPath
      : path.resolve(this.config.getTargetDir(), notebookPath);
  }

  // 【補足】UI 表示用の説明。例: `analysis.ipynb@cell-3`
  getDescription(): string {
    const fileName = path.basename(this.fullPath);
    const cellSuffix = this.params.cell_id ? `@${this.params.cell_id}` : '';
    return `${fileName}${cellSuffix}`;
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    return this.executeWithContext({ signal });
  }

  // 【補足】編集前に、このパスに対応する条件付きスキルを有効化（jit-context.ts）してから本処理へ進む。
  override async executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    activateConditionalSkillsForPath(this.config, this.fullPath);
    const result = await this._executeInternal(ctx);
    return result;
  }

  // 【補足】権限確認（ユーザー承認）の前に呼ばれる検証。Read していない/古いファイルなら、
  // 承認ダイアログを出す前にエラーで止める（無駄な承認をさせないため）。
  async validateBeforePermission(
    ctx: ToolUseContext,
  ): Promise<ToolResult | undefined> {
    return this.validateReadBaseline(ctx);
  }

  // 【補足】「先に Read したか」「Read 後にファイルが変更されていないか」を確認する（read-before-edit）。
  // fileReadState は Read ツールが記録したファイルごとの読み取り時刻・内容のキャッシュ。
  // 問題なければ undefined、問題があればエラーの ToolResult を返す。
  // これが無いと、LLM が古い内容を前提に編集して、ユーザーや別プロセスの変更を上書きしてしまう。
  private validateReadBaseline(ctx: ToolUseContext): ToolResult | undefined {
    const cache = ctx.fileReadState ?? this.config.fileReadState;
    const baseline = readBaselineFor(
      cache.get(this.fullPath),
      ctx.resultConsumption,
    );
    if (
      baseline &&
      getFileModificationTime(this.fullPath) <= baseline.timestamp
    ) {
      return undefined;
    }

    const message = !baseline
      ? 'File has not been read yet. Read it first before writing to it.'
      : 'File has been modified since read. Read it again before editing.';
    return {
      llmContent: message,
      returnDisplay: message,
      error: { message, type: ToolErrorType.FILE_UNEXPECTEDLY_MODIFIED },
    };
  }

  // 【補足】編集の本体。2 段階で呼ばれる:
  // - 1 回目（target なし）: 内容を読み、編集後の内容を計算した上で、ファイル履歴に記録し、
  //   ファイル書き込みロックを取って、書き込み先を固定（pin）した状態で自分自身を再度呼ぶ。
  // - 2 回目（target あり）: ロック内で同じ計算をやり直し（ロック待ちの間に変わっている可能性があるため）、
  //   実際に書き込み、キャッシュ更新・フック発火・結果生成を行う。
  // 編集の手順:
  // 1. ファイルを読む（テキストでなければ拒否）→ BOM を除いて JSON 解析・正規化。
  // 2. cell_id からセル位置を求める（実 ID → "cell-N" の順）。insert なら指定セルの「後ろ」。
  // 3. 末尾の 1 つ先を replace しようとした場合は insert に読み替える。
  // 4. nbformat 4.5 以上ならセル ID が必須なので、新規セルにはランダム ID を振る。
  // 5. delete / insert / replace を実行（replace でコードセルなら実行結果をクリア）。
  // 6. インデント 1 の JSON に戻し、元の BOM・文字コード・改行コードを保って書き込む。
  private async _executeInternal(
    ctx: ToolUseContext,
    target?: ReturnType<typeof pinFileWriteTarget>,
  ): Promise<ToolResult> {
    const expectedPath = resolveFileWritePath(this.fullPath);
    const baselineError = this.validateReadBaseline(ctx);
    if (baselineError) return baselineError;
    const { cell_id, edit_mode: originalEditMode } = this.params;
    const new_source = this.params.new_source ?? '';
    let { cell_type } = this.params;

    try {
      // readFileWithMetadata gives content + encoding + lineEndings
      // readFileWithMetadata は内容 + 文字コード + 改行コードを返す
      const { content, encoding, lineEndings, notText } = readFileWithMetadata(
        this.fullPath,
      );
      if (notText) {
        const message = notTextWriteRefusal(notText);
        return {
          llmContent: message,
          returnDisplay: `Error: ${message}`,
          error: { message, type: ToolErrorType.FILE_NOT_TEXT },
        };
      }

      // Must use non-memoized JSON.parse (not safeParseJSON cache)
      // because we mutate the notebook in place below.
      // 下でノートブックをその場で書き換えるので、メモ化されていない JSON.parse を使う必要がある
      // （safeParseJSON のキャッシュは使わない）。
      // 【注意: 実装との差異】このファイルの safeParseJSON() は実際にはメモ化（キャッシュ）していない。
      // ここで JSON.parse を直接使うのは、失敗時に専用のエラー結果を返すため、という意味合いの方が強い。
      let notebook: NotebookContent;
      try {
        notebook = normalizeNotebook(JSON.parse(stripBOM(content)));
      } catch {
        return this.makeErrorResult(
          new_source,
          cell_type,
          cell_id,
          'Notebook is not valid JSON.',
        );
      }

      let cellIndex: number;
      if (!cell_id) {
        cellIndex = 0; // Default to inserting at the beginning if no cell_id （cell_id 未指定なら先頭に挿入する）
      } else {
        // First try to find the cell by its actual ID
        // まず実際のセル ID で探す
        cellIndex = notebook.cells.findIndex((cell) => cell.id === cell_id);

        // If not found, try to parse as a numeric index (cell-N format)
        // 見つからなければ、数値の位置（cell-N 形式）として解釈を試みる
        // 【補足】どちらでも見つからない場合 cellIndex は -1 のまま。insert なら +1 されて先頭（0）に挿入される。
        if (cellIndex === -1) {
          const parsedCellIndex = parseCellId(cell_id);
          if (parsedCellIndex !== undefined) {
            cellIndex = parsedCellIndex;
          }
        }

        if (originalEditMode === 'insert') {
          cellIndex += 1; // Insert after the cell with this ID （この ID のセルの後ろに挿入する）
        }
      }

      // Convert replace to insert if trying to replace one past the end
      // 末尾の 1 つ先を置換しようとしている場合は、置換を挿入に変換する
      let edit_mode = originalEditMode ?? 'replace';
      if (edit_mode === 'replace' && cellIndex === notebook.cells.length) {
        edit_mode = 'insert';
        if (!cell_type) {
          cell_type = 'code'; // Default to code if no cell_type specified （cell_type 未指定なら code にする）
        }
      }

      // Generate cell ID for nbformat >= 4.5
      // nbformat 4.5 以上ではセル ID を生成する
      // 【補足】Jupyter のファイル形式は 4.5 からセルごとの id が必須。Math.random() の 36 進表記から
      // 最大 13 文字を切り出した簡易的な ID。insert 以外では既存の cell_id を表示用ラベルとして流用する。
      let new_cell_id: string | undefined = undefined;
      if (
        notebook.nbformat > 4 ||
        (notebook.nbformat === 4 && notebook.nbformat_minor >= 5)
      ) {
        if (edit_mode === 'insert') {
          new_cell_id = Math.random().toString(36).substring(2, 15);
        } else if (cell_id !== null) {
          new_cell_id = cell_id;
        }
      }

      // 【補足】diff 表示用に、変更前のセル内容を控えておく（insert では変更前は空）。
      let oldCellSource = '';
      if (edit_mode !== 'insert') {
        const targetCell = notebook.cells[cellIndex];
        if (targetCell) {
          oldCellSource = getCellSourceText(targetCell);
        }
      }

      if (edit_mode === 'delete') {
        // Delete the specified cell
        // 指定されたセルを削除する
        notebook.cells.splice(cellIndex, 1);
      } else if (edit_mode === 'insert') {
        let new_cell: NotebookCell;
        if (cell_type === 'markdown') {
          new_cell = {
            cell_type: 'markdown',
            id: new_cell_id,
            source: new_source,
            metadata: {},
          };
        } else {
          new_cell = {
            cell_type: 'code',
            id: new_cell_id,
            source: new_source,
            metadata: {},
            execution_count: null,
            outputs: [],
          };
        }
        // Insert the new cell
        // 新しいセルを挿入する
        notebook.cells.splice(cellIndex, 0, new_cell);
      } else {
        // Replace: find the specified cell
        // 置換: 指定されたセルを取得する
        const targetCell = notebook.cells[cellIndex];
        targetCell.source = new_source;
        if (targetCell.cell_type === 'code') {
          // Reset execution count and clear outputs since cell was modified
          // セルが変更されたので、実行回数をリセットし出力をクリアする
          // 【補足】古い実行結果が新しいコードの結果と誤解されないようにするため。
          targetCell.execution_count = null;
          targetCell.outputs = [];
        }
        if (cell_type && cell_type !== targetCell.cell_type) {
          targetCell.cell_type = cell_type;
        }
      }

      // Write back to file with indent=1
      // インデント 1 でファイルに書き戻す
      // 【補足】Jupyter 自身がインデント 1 で保存するため、それに合わせて余計な差分を出さないようにしている。
      const IPYNB_INDENT = 1;
      const updatedContent = preserveBOM(
        content,
        JSON.stringify(notebook, null, IPYNB_INDENT),
      );
      // 【補足】1 回目の呼び出し: 変更前の状態をファイル履歴（巻き戻し機能用）に記録し、
      // ロックを取ってから書き込み先を固定して 2 回目を実行する。pinFileWriteTarget() は、
      // 最初に解決したパスとロック取得後のパスが変わっていない（シンボリックリンクのすり替え等がない）ことを確認する。
      if (!target) {
        if (ctx.fileHistory && ctx.messageId)
          await ctx.fileHistory.trackEdit(this.fullPath, ctx.messageId);
        return await withFileWriteLock(this.fullPath, ctx.signal, () =>
          this._executeInternal(
            ctx,
            pinFileWriteTarget(this.fullPath, expectedPath),
          ),
        );
      }
      // 【補足】書き込み直前のコールバックで、中断の確認・書き込み先の再確認・テキストファイルであることの再確認を行う。
      await writeTextContent(
        target.ioPath,
        updatedContent,
        encoding,
        lineEndings,
        () => {
          ctx.signal.throwIfAborted();
          target.recheckBeforeWrite();
          const beforeWrite = readFileWithMetadata(this.fullPath);
          if (beforeWrite.notText)
            throw new FileNotTextError(beforeWrite.notText);
        },
      );

      // Update readFileState with post-write mtime
      // 書き込み後の更新時刻で readFileState を更新する
      // 【補足】これにより、続けて NotebookEdit を呼んでも「Read 後に変更された」と誤判定されない。
      // contentNotInModelContext: true は「この内容をモデルはまだ見ていない」という印。
      const fileStateCache = ctx.fileReadState ?? this.config.fileReadState;
      try {
        fileStateCache.set(this.fullPath, {
          content: updatedContent,
          timestamp: Math.floor(fs.statSync(this.fullPath).mtimeMs),
          offset: undefined,
          limit: undefined,
          contentNotInModelContext: true,
        });
      } catch {
        fileStateCache.delete(this.fullPath);
      }

      // Fire FileChanged hook (fire-and-forget, observability only)
      // FileChanged フックを発火する（完了を待たない fire-and-forget。観測目的のみ）
      void this.config
        .getHookSystem()
        ?.fireFileChangedEvent(this.fullPath, 'change')
        .catch((err) => runLogger.debug(`FileChanged hook error: ${err}`));

      // 【補足】LLM 向けの結果メッセージと、UI 向けの diff（変更前後のセル内容の差分）を作る。
      // fileWrite は書き込み内容の記録で、上位層（変更追跡や IDE 連携など）が使う。
      const cellLabel = new_cell_id || cell_id || 'beginning';
      let llmContent: string;
      switch (edit_mode) {
        case 'delete':
          llmContent = `Deleted cell ${cellLabel}`;
          break;
        case 'insert':
          llmContent = `Inserted cell ${cellLabel} with ${new_source}`;
          break;
        default:
          llmContent = `Updated cell ${cellLabel} with ${new_source}`;
          break;
      }

      const newCellSource = edit_mode === 'delete' ? '' : new_source;
      const fileName = path.basename(this.fullPath);
      const fileDiff = Diff.createPatch(
        fileName,
        oldCellSource,
        newCellSource,
        'Current',
        'Proposed',
        DEFAULT_DIFF_OPTIONS,
      );
      const diffStat = getDiffStat(
        fileName,
        oldCellSource,
        newCellSource,
        newCellSource,
      );

      const toolUseResult = {
        fileDiff,
        fileName,
        filePath: this.fullPath,
        originalContent: oldCellSource,
        newContent: newCellSource,
        diffStat,
        isNewFile: edit_mode === 'insert',
      };

      return {
        llmContent,
        returnDisplay: toolUseResult,
        toolUseResult,
        fileWrite: {
          filePath: this.fullPath,
          workspacePath: this.config.getTargetDir(),
          originalContent: content,
          proposedContent: updatedContent,
          writtenContent: updatedContent,
        },
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      return this.makeErrorResult(
        new_source,
        cell_type,
        cell_id,
        errorMsg,
        error instanceof FileNotTextError
          ? ToolErrorType.FILE_NOT_TEXT
          : ToolErrorType.EXECUTION_FAILED,
      );
    }
  }

  // 【補足】エラー結果を作る。先頭 3 つの引数は現在使われていない（`_` 接頭辞は未使用引数の慣例）。
  private makeErrorResult(
    _newSource: string,
    _cellType: string | undefined,
    _cellId: string | undefined,
    errorMessage: string,
    errorType = ToolErrorType.EXECUTION_FAILED,
  ): ToolResult {
    return {
      llmContent: errorMessage,
      returnDisplay: `Error: ${errorMessage}`,
      error: {
        message: errorMessage,
        type: errorType,
      },
    };
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Tool
// （ツール定義）
// ────────────────────────────────────────────────────────────────────────────

// 【補足】NotebookEdit のツール定義。exposureHints の DEFAULT_DEFERRED_HINTS により、CodeMode を持つ
// エージェントには既定で直接ツールとして見せない（遅延扱い）。Kind.Edit かつ isDestructive=true（ファイルを変更する）。

export class NotebookEditTool extends BaseDeclarativeTool<
  NotebookEditToolParams,
  ToolResult
> {
  static readonly Name = NOTEBOOK_EDIT_TOOL_NAME;

  override get exposureHints() {
    return DEFAULT_DEFERRED_HINTS;
  }

  constructor(private readonly config: Config) {
    super(
      NotebookEditTool.Name,
      NOTEBOOK_EDIT_DISPLAY_NAME,
      `${NOTEBOOK_EDIT_DESCRIPTION}\n${NOTEBOOK_EDIT_PROMPT}`,
      Kind.Edit,
      NOTEBOOK_EDIT_SCHEMA,
      true, // isOutputMarkdown （出力を Markdown として表示する）
      false, // canUpdateOutput （実行中の出力更新はしない）
    );
  }

  override isDestructive(_input?: NotebookEditToolParams): boolean {
    return true;
  }

  /**
   * Validation: extension check, edit_mode validation,
   * read-before-edit, staleness check, notebook JSON parsing, cell ID resolution.
   *
   * 日本語
   * 検証: 拡張子のチェック、edit_mode の検証、編集前の Read 済み確認、古さ（staleness）のチェック、
   * ノートブック JSON の解析、セル ID の解決。
   * 【注意: 実装との差異】Read 済み確認と古さのチェックはこのメソッドではなく、
   * NotebookEditToolInvocation.validateReadBaseline()（権限確認前と実行時）で行われている。
   */
  protected override validateToolParamValues(
    params: NotebookEditToolParams,
  ): string | null {
    const notebookPath = rewritePosixDrivePath(params.notebook_path);
    const fullPath = path.isAbsolute(notebookPath)
      ? notebookPath
      : path.resolve(this.config.getTargetDir(), notebookPath);

    const edit_mode = params.edit_mode ?? 'replace';

    // .ipynb extension check
    // 拡張子が .ipynb かを確認する
    if (path.extname(fullPath) !== '.ipynb') {
      return 'File must be a Jupyter notebook (.ipynb file). For editing other file types, use the Edit tool.';
    }

    // edit_mode validation
    // edit_mode の検証
    if (
      edit_mode !== 'replace' &&
      edit_mode !== 'insert' &&
      edit_mode !== 'delete'
    ) {
      return 'Edit mode must be replace, insert, or delete.';
    }

    if (edit_mode !== 'delete' && params.new_source === undefined) {
      return 'New source is required unless using edit_mode=delete.';
    }

    // cell_type required for insert
    // insert では cell_type が必須
    if (edit_mode === 'insert' && !params.cell_type) {
      return 'Cell type is required when using edit_mode=insert.';
    }

    // Read and parse notebook JSON for validation
    // 検証のためにノートブックの JSON を読み込んで解析する
    let content: string;
    try {
      const meta = readFileWithMetadata(fullPath);
      if (meta.notText) return notTextWriteRefusal(meta.notText);
      content = meta.content;
    } catch (e) {
      if (isNodeError(e) && e.code === 'ENOENT') {
        return 'Notebook file does not exist.';
      }
      throw e;
    }

    const parsed = safeParseJSON(stripBOM(content));
    if (!parsed) {
      return 'Notebook is not valid JSON.';
    }
    const notebook = normalizeNotebook(parsed as Partial<NotebookContent>);

    // cell_id validation
    // cell_id の検証
    if (!params.cell_id) {
      if (edit_mode !== 'insert') {
        return 'Cell ID must be specified when not inserting a new cell.';
      }
      // insert without cell_id → insert at beginning (valid for empty notebooks)
      // cell_id なしの insert → 先頭に挿入（空のノートブックでも有効）
    } else if (edit_mode !== 'insert') {
      // For replace/delete, the target cell MUST exist
      // replace/delete では対象セルが必ず存在しなければならない
      const cellIndex = notebook.cells.findIndex(
        (cell) => cell.id === params.cell_id,
      );

      if (cellIndex === -1) {
        const parsedCellIndex = parseCellId(params.cell_id);
        if (parsedCellIndex !== undefined) {
          if (!notebook.cells[parsedCellIndex]) {
            return `Cell with index ${parsedCellIndex} does not exist in notebook.`;
          }
        } else {
          return `Cell with ID "${params.cell_id}" not found in notebook.`;
        }
      }
    }
    // For insert with cell_id, the cell_id is used as a position hint
    // ("insert after this cell"). If the cell doesn't exist, the execute
    // phase handles fallback gracefully (inserts at index 0).
    // cell_id 付きの insert では、cell_id は位置のヒント（「このセルの後ろに挿入」）として使われる。
    // セルが存在しなくても、実行段階で穏当にフォールバックする（位置 0 に挿入する）。

    return null;
  }

  protected createInvocation(
    params: NotebookEditToolParams,
    toolName?: string,
    displayName?: string,
  ): ToolInvocation<NotebookEditToolParams, ToolResult> {
    return new NotebookEditToolInvocation(
      this.config,
      params,
      toolName,
      displayName,
    );
  }
}
