/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import { detectLineEnding } from '../services/fileSystemService.js';
import type { LineEnding } from '../services/fileSystemService.js';
import type {
  ToolCallConfirmationDetails,
  ToolEditConfirmationDetails,
  ToolInvocation,
  ToolLocation,
  ToolResult,
} from './tools.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  ToolConfirmationOutcome,
} from './tools.js';
import type { PermissionDecision } from '../permissions/types.js';
import { createPatchSmart, getDiffStat } from './diffOptions.js';
import { FileOperation } from '../telemetry/metrics.js';
import { FileOperationEvent } from '../telemetry/types.js';
import { logFileOperation } from '../telemetry/loggers.js';
import { getSpecificMimeType } from '../utils/fileUtils.js';
import { makeRelative, shortenPath, unescapePath } from '../utils/paths.js';
import {
  findCellIndex,
  getCellDisplayId,
  getNotebookLanguage,
  hasStableCellIds,
  inferInsertedCellSourceArrayStyle,
  inferNotebookJsonFormat,
  isAmbiguousCellId,
  makeCellId,
  normalizeEditedCell,
  normalizeSource,
  parseNotebook,
  serializeNotebook,
  toNotebookSource,
  type EditableNotebookCellType,
  type NotebookCell,
  type NotebookCellType,
} from '../utils/notebook.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import { ToolErrorType } from './tool-error.js';
import { StructuredToolError } from './priorReadEnforcement.js';
import type {
  ModifiableDeclarativeTool,
  ModifyContext,
} from './modifiable-tool.js';
import { CommitAttributionService } from '../services/commitAttribution.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { checkTeamMemorySecrets } from '../memory/team-memory-secret-guard.js';
import {
  buildWorkspaceArtifactCandidate,
  formatRecordArtifactReminder,
} from './artifact/workspace-auto-record.js';
import { backgroundFixHolding } from './autofix-pr-grants.js';
import { getCurrentAgentId } from '../agents/runtime/agent-context.js';

// 【補足】このファイルの役割:
// - Jupyter ノートブック（.ipynb）のセル単位編集ツール「NotebookEdit」を定義する。
//   置換（replace）・挿入（insert）・削除（delete）の 3 モードをサポートする。
// - JSON の解析/直列化やセル ID 解決などの低レベル処理は packages/core/src/utils/notebook.ts に委譲する。
// - 書き込み前に「このセッションでノートブックを全文読んだか（prior read）」をファイル読み取りキャッシュで
//   確認し、読んでいない・読んだ後に変更された場合は拒否する（edit.ts と同じ思想。priorReadEnforcement.ts 参照）。
// - ツールは packages/core/src/config/config.ts のツール登録で生成される。ModifiableDeclarativeTool を
//   実装しているので、確認ダイアログでユーザーが外部エディタで提案内容を手直しできる（getModifyContext）。
const debugLogger = createDebugLogger('NOTEBOOK_EDIT');

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列。
export type NotebookEditMode = 'replace' | 'insert' | 'delete';

// 【補足】LLM が渡すツール引数。スキーマは NotebookEditTool のコンストラクタにある。
export interface NotebookEditToolParams {
  notebook_path: string;
  cell_id?: string;
  new_source?: string;
  cell_type?: EditableNotebookCellType;
  edit_mode?: NotebookEditMode;

  /**
   * When false, do not create a session artifact for this edit. An artifact
   * the session already has for this path is still refreshed.
   *
   * 日本語
   * false のとき、この編集についてセッションのアーティファクトを新規作成しない。
   * セッションがこのパスのアーティファクトを既に持っている場合は、それは引き続き更新される。
   */
  record_as_artifact?: boolean;
}

// 【補足】ユーザーが確認ダイアログで内容を手直しした場合のメタデータ。
// modifiedByUser: ユーザー編集の有無、aiProposedContent: AI が元々提案した内容（差分統計用）、
// modifiedNotebookContent: ユーザーが最終的に確定したノートブック全文。
interface NotebookEditModifyMetadata {
  modifiedByUser?: boolean;
  aiProposedContent?: string;
  modifiedNotebookContent?: string;
}

// 【補足】編集の計算結果。requiresReadAfterWrite が true の場合、書き込み後にキャッシュを無効化し、
// 次の編集前に read_file での再読み込みを強制する（セル ID が安定でなく位置がずれる可能性があるため）。
interface NotebookEditResult {
  updatedContent: string;
  editedCellId: string;
  editedCellType?: NotebookCellType;
  language: string;
  mode: NotebookEditMode;
  requiresReadAfterWrite: boolean;
}

// 【補足】書き戻し時に元ファイルの BOM・文字コード・改行コードを保つための情報を加えたもの。
interface PreparedNotebookEdit extends NotebookEditResult {
  originalContent: string;
  bom: boolean;
  encoding: string | undefined;
  lineEnding: LineEnding;
}

// 【補足】事前読み取りチェックの結果。`ok` をタグにした判別可能ユニオン（discriminated union）で、
// `if (!d.ok)` と書くと TypeScript が自動的にエラー側の型へ絞り込む（Java の sealed interface に近い）。
type NotebookPriorReadDecision =
  | { ok: true }
  | {
      ok: false;
      type: ToolErrorType;
      rawMessage: string;
      displayMessage: string;
    };

// 【補足】拒否理由をデバッグログに残してから、渡された拒否結果をそのまま返す小さなヘルパー。
// `Exclude<..., { ok: true }>` はユニオンから ok:true 側を除いた型（= 失敗側のみ）。
function rejectNotebookPriorRead(
  notebookPath: string,
  reason: string,
  decision: Exclude<NotebookPriorReadDecision, { ok: true }>,
): NotebookPriorReadDecision {
  debugLogger.debug('prior-read-rejected', {
    path: notebookPath,
    reason,
    type: decision.type,
    displayMessage: decision.displayMessage,
  });
  return decision;
}

// 【補足】ノートブック編集ロジック内部用の例外。ToolErrorType を保持し、prepareEdit() で
// StructuredToolError に変換されてツール結果のエラー種別になる。
class NotebookEditError extends Error {
  constructor(
    message: string,
    readonly type: ToolErrorType,
  ) {
    super(message);
    this.name = 'NotebookEditError';
  }
}

function requireNotebookSource(
  source: string | undefined,
  mode: NotebookEditMode,
): string {
  if (mode === 'delete') {
    return '';
  }
  if (typeof source !== 'string') {
    throw new NotebookEditError(
      `new_source is required when edit_mode is "${mode}".`,
      ToolErrorType.INVALID_TOOL_PARAMS,
    );
  }
  return source;
}

function displayCellId(cell: NotebookCell | undefined, index: number): string {
  return cell ? getCellDisplayId(cell, index) : `cell-${index}`;
}

// 【補足】cell_id から対象セルの配列インデックスを求める。
// - cell_id 省略: insert なら -1（先頭に挿入の意味）、それ以外はエラー。
// - 表示上同じ ID が複数ある（曖昧）場合はエラーにして再読み込みを促す。
// - 見つからなければ NOTEBOOK_CELL_NOT_FOUND。
function resolveTargetIndex(
  notebook: ReturnType<typeof parseNotebook>,
  cellId: string | undefined,
  mode: NotebookEditMode,
): number {
  if (!cellId) {
    if (mode === 'insert') {
      return -1;
    }
    throw new NotebookEditError(
      'cell_id is required for replace and delete operations.',
      ToolErrorType.INVALID_TOOL_PARAMS,
    );
  }

  if (isAmbiguousCellId(notebook, cellId)) {
    throw new NotebookEditError(
      `Cell ID "${cellId}" is ambiguous in the rendered notebook. Re-read the notebook and target a stable real cell ID before editing.`,
      ToolErrorType.INVALID_TOOL_PARAMS,
    );
  }

  const index = findCellIndex(notebook, cellId);
  if (index === -1) {
    throw new NotebookEditError(
      `Cell with ID "${cellId}" not found in notebook.`,
      ToolErrorType.NOTEBOOK_CELL_NOT_FOUND,
    );
  }
  return index;
}

function createNotebookCell(
  notebook: ReturnType<typeof parseNotebook>,
  cellType: EditableNotebookCellType,
  source: string,
  preferSourceArray: boolean,
): NotebookCell {
  const cell: NotebookCell = {
    cell_type: cellType,
    metadata: {},
    source: toNotebookSource(source, preferSourceArray),
  };
  const id = makeCellId(notebook);
  if (id) {
    cell.id = id;
  }
  normalizeEditedCell(cell, cellType);
  return cell;
}

// 【補足】ノートブック JSON 文字列に編集を適用し、新しい JSON 文字列などを返す純粋関数（ファイル I/O なし）。
// prepareEdit()（実行・確認ダイアログ）と getModifyContext()（提案内容の生成）から呼ばれる。
// 元ファイルの JSON 書式（インデント等）を inferNotebookJsonFormat で推定し、直列化時に再現して差分を最小化する。
export function applyNotebookEdit(
  rawContent: string,
  params: NotebookEditToolParams,
): NotebookEditResult {
  let notebook: ReturnType<typeof parseNotebook>;
  try {
    notebook = parseNotebook(rawContent);
  } catch (error) {
    throw new NotebookEditError(
      error instanceof Error ? error.message : String(error),
      ToolErrorType.NOTEBOOK_INVALID_JSON,
    );
  }

  const mode = params.edit_mode ?? 'replace';
  const source = requireNotebookSource(params.new_source, mode);
  const originalHasStableCellIds = hasStableCellIds(notebook);
  const targetIndex = resolveTargetIndex(notebook, params.cell_id, mode);
  const language = getNotebookLanguage(notebook);
  const jsonFormat = inferNotebookJsonFormat(rawContent);
  const buildResult = (
    updatedNotebook: ReturnType<typeof parseNotebook>,
    result: Omit<
      NotebookEditResult,
      'updatedContent' | 'requiresReadAfterWrite'
    >,
  ): NotebookEditResult => {
    // 【補足】挿入/削除はセル位置をずらすため、編集前後ともに安定した実セル ID を持つ場合を除き、
    // 再読み込みを必須にする（cell-N 形式のフォールバック ID がずれて誤編集するのを防ぐ）。
    const structuralEdit = mode === 'insert' || mode === 'delete';
    return {
      ...result,
      updatedContent: serializeNotebook(updatedNotebook, jsonFormat),
      requiresReadAfterWrite:
        structuralEdit &&
        !(originalHasStableCellIds && hasStableCellIds(updatedNotebook)),
    };
  };

  switch (mode) {
    case 'insert': {
      const cellType = params.cell_type ?? 'code';
      const insertAt = targetIndex === -1 ? 0 : targetIndex + 1;
      const newCell = createNotebookCell(
        notebook,
        cellType,
        source,
        inferInsertedCellSourceArrayStyle(notebook, insertAt),
      );
      notebook.cells.splice(insertAt, 0, newCell);
      return buildResult(notebook, {
        editedCellId: displayCellId(newCell, insertAt),
        editedCellType: cellType,
        language,
        mode,
      });
    }

    case 'delete': {
      const [removed] = notebook.cells.splice(targetIndex, 1);
      return buildResult(notebook, {
        editedCellId: displayCellId(removed, targetIndex),
        editedCellType: removed?.cell_type,
        language,
        mode,
      });
    }

    case 'replace': {
      const target = notebook.cells[targetIndex];
      if (!target) {
        throw new NotebookEditError(
          `Cell index ${targetIndex} is out of range.`,
          ToolErrorType.NOTEBOOK_CELL_NOT_FOUND,
        );
      }

      const finalType = params.cell_type ?? target.cell_type;
      target.source = toNotebookSource(source, Array.isArray(target.source));
      normalizeEditedCell(target, finalType);
      return buildResult(notebook, {
        editedCellId: displayCellId(target, targetIndex),
        editedCellType: finalType,
        language,
        mode,
      });
    }

    default:
      throw new NotebookEditError(
        `Unsupported notebook edit mode: ${mode}`,
        ToolErrorType.INVALID_TOOL_PARAMS,
      );
  }
}

// 【補足】ユーザーが確認ダイアログで手直ししたノートブック全文をそのまま採用する場合の結果を作る。
// JSON として妥当かだけ検証し、セル ID が安定でなければ書き込み後の再読み込みを要求する。
function prepareModifiedNotebookContent(
  originalContent: string,
  modifiedContent: string,
  params: NotebookEditToolParams,
): NotebookEditResult {
  let notebook: ReturnType<typeof parseNotebook>;
  let originalNotebook: ReturnType<typeof parseNotebook>;
  try {
    notebook = parseNotebook(modifiedContent);
    originalNotebook = parseNotebook(originalContent);
  } catch (error) {
    throw new NotebookEditError(
      error instanceof Error ? error.message : String(error),
      ToolErrorType.NOTEBOOK_INVALID_JSON,
    );
  }

  return {
    updatedContent: modifiedContent,
    editedCellId: params.cell_id ?? 'user-modified-notebook',
    editedCellType: undefined,
    language: getNotebookLanguage(notebook),
    mode: params.edit_mode ?? 'replace',
    requiresReadAfterWrite:
      !hasStableCellIds(originalNotebook) || !hasStableCellIds(notebook),
  };
}

// 【補足】「このセッションでノートブックを全文読んだか、その後変更されていないか」を検証する。
// 判定はファイル読み取りキャッシュ（config.getFileReadCache()）に対する stat 比較で行う:
//   - キャッシュ無効設定 → 常に OK
//   - ファイルが無い → 新規扱いで OK（ただし expectExisting なら「読んだ後に消えた」エラー）
//   - ディレクトリ/特殊ファイル → エラー
//   - fresh かつ全文読み取り済み → OK
//   - fresh だが切り詰め読み取り → 大きすぎてセル編集不可
//   - stale（読んだ後に変更）/ unverifiable（inode=0 で同一性確認不可）/ 未読 → エラー
// prepareEdit() で読み込み前後に 2 回、execute() の書き込み直前に 1 回呼ばれる（TOCTOU 対策）。
async function checkPriorNotebookRead(
  config: Config,
  notebookPath: string,
  options: { expectExisting?: boolean } = {},
): Promise<NotebookPriorReadDecision> {
  if (config.getFileReadCacheDisabled()) {
    return { ok: true };
  }

  let stats: fs.Stats;
  try {
    stats = await fs.promises.stat(notebookPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      if (options.expectExisting) {
        return rejectNotebookPriorRead(notebookPath, 'missing-after-read', {
          ok: false,
          type: ToolErrorType.FILE_CHANGED_SINCE_READ,
          rawMessage: `Notebook ${notebookPath} disappeared after it was read. Re-read it with the ${ToolNames.READ_FILE} tool before editing it.`,
          displayMessage: `notebook disappeared after last read; re-run ${ToolNames.READ_FILE} first.`,
        });
      }
      return { ok: true };
    }

    return rejectNotebookPriorRead(notebookPath, 'stat-failed', {
      ok: false,
      type: ToolErrorType.PRIOR_READ_VERIFICATION_FAILED,
      rawMessage: `Could not stat ${notebookPath} to verify prior notebook read (${code ?? 'unknown error'}). Re-read it with the ${ToolNames.READ_FILE} tool before editing it.`,
      displayMessage: `cannot verify prior read of ${notebookPath}; re-run ${ToolNames.READ_FILE} before editing this notebook.`,
    });
  }

  if (stats.isDirectory()) {
    return rejectNotebookPriorRead(notebookPath, 'target-is-directory', {
      ok: false,
      type: ToolErrorType.TARGET_IS_DIRECTORY,
      rawMessage: `${notebookPath} is a directory. The NotebookEdit tool only operates on .ipynb files.`,
      displayMessage: 'path is a directory; cannot edit as a notebook.',
    });
  }

  if (!stats.isFile()) {
    return rejectNotebookPriorRead(notebookPath, 'target-not-regular-file', {
      ok: false,
      type: ToolErrorType.TARGET_NOT_REGULAR_FILE,
      rawMessage: `${notebookPath} is not a regular file. The NotebookEdit tool only operates on .ipynb files.`,
      displayMessage: 'special file; cannot edit as a notebook.',
    });
  }

  const status = config.getFileReadCache().check(stats);
  if (
    status.state === 'fresh' &&
    status.entry.lastReadAt !== undefined &&
    status.entry.lastReadWasFull
  ) {
    return { ok: true };
  }

  if (
    status.state === 'fresh' &&
    status.entry.lastReadAt !== undefined &&
    !status.entry.lastReadWasFull
  ) {
    return rejectNotebookPriorRead(notebookPath, 'truncated-cache-entry', {
      ok: false,
      type: ToolErrorType.EDIT_REQUIRES_PRIOR_READ,
      rawMessage: `Notebook ${notebookPath} is too large for cell-level editing because its rendered output was truncated when read. Reduce the notebook output size or split the notebook before editing cells.`,
      displayMessage: 'notebook too large for cell-level editing.',
    });
  }

  if (status.state === 'stale') {
    return rejectNotebookPriorRead(notebookPath, 'stale-cache-entry', {
      ok: false,
      type: ToolErrorType.FILE_CHANGED_SINCE_READ,
      rawMessage: `Notebook ${notebookPath} has been modified since you last read it. Re-read it with the ${ToolNames.READ_FILE} tool before editing it.`,
      displayMessage: `notebook changed since last read; re-run ${ToolNames.READ_FILE} first.`,
    });
  }

  if (status.state === 'unverifiable') {
    return rejectNotebookPriorRead(notebookPath, 'unverifiable-cache-entry', {
      ok: false,
      type: ToolErrorType.PRIOR_READ_VERIFICATION_FAILED,
      rawMessage: `Notebook ${notebookPath} is on a filesystem that does not provide a verifiable inode identity (ino=0), so NotebookEdit cannot safely confirm a prior read. Use a different mechanism to edit this notebook.`,
      displayMessage: `cannot verify prior read of ${notebookPath}; use a different mechanism to edit it.`,
    });
  }

  return rejectNotebookPriorRead(notebookPath, `cache-${status.state}`, {
    ok: false,
    type: ToolErrorType.EDIT_REQUIRES_PRIOR_READ,
    rawMessage: `Notebook ${notebookPath} has not been fully read in this session. Use the ${ToolNames.READ_FILE} tool first, without offset or limit, before editing cells.`,
    displayMessage: `${ToolNames.READ_FILE} required before editing this notebook.`,
  });
}

// 【補足】1 回の NotebookEdit 呼び出し。既定の権限は常に 'ask'（AUTO_EDIT モード等で自動承認される）。
class NotebookEditInvocation extends BaseToolInvocation<
  NotebookEditToolParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: NotebookEditToolParams,
    private readonly modifyMetadata?: NotebookEditModifyMetadata,
  ) {
    super(params);
  }

  override toolLocations(): ToolLocation[] {
    return [{ path: this.params.notebook_path }];
  }

  override getDescription(): string {
    const relativePath = makeRelative(
      this.params.notebook_path,
      this.config.getTargetDir(),
    );
    const mode = this.params.edit_mode ?? 'replace';
    const cell = this.params.cell_id ?? 'beginning';
    return `${mode} notebook cell ${cell} in ${shortenPath(relativePath)}`;
  }

  override async getDefaultPermission(): Promise<PermissionDecision> {
    return 'ask';
  }

  /**
   * A write into the worktree of a fix of /autofix-pr running in the
   * background, by anyone but its own agent, is the user's to approve: that
   * agent builds and runs what is there without asking.
   *
   * 日本語
   * バックグラウンドで動いている /autofix-pr の修正用 worktree への書き込みは、その修正専用エージェント
   * 以外が行う場合、ユーザーの承認が必要である。そのエージェントは worktree の中身を確認なしに
   * ビルド・実行するためである。
   */
  override requiresUserInteraction(): boolean {
    return (
      // As written: resolved as the kernel will.
      // 書かれたとおりのパスで判定する: カーネル（OS）が解決するのと同じように解決される。
      backgroundFixHolding(this.params.notebook_path, getCurrentAgentId()) !==
      undefined
    );
  }

  override async getConfirmationDetails(
    abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    const prepared = await this.prepareEdit(abortSignal);
    const fileName = path.basename(this.params.notebook_path);
    const fileDiff = createPatchSmart(
      fileName,
      prepared.originalContent,
      prepared.updatedContent,
      'Current',
      'Proposed',
    );

    const confirmationDetails: ToolEditConfirmationDetails = {
      type: 'edit',
      title: `Confirm Notebook Edit: ${shortenPath(makeRelative(this.params.notebook_path, this.config.getTargetDir()))}`,
      fileName,
      filePath: this.params.notebook_path,
      fileDiff,
      originalContent: prepared.originalContent,
      newContent: prepared.updatedContent,
      onConfirm: async (outcome: ToolConfirmationOutcome) => {
        // 【補足】「常に許可」が選ばれたらセッションを AUTO_EDIT（編集系ツールを自動承認）モードに切り替える。
        if (outcome === ToolConfirmationOutcome.ProceedAlways) {
          this.config.setApprovalMode(ApprovalMode.AUTO_EDIT);
        }
      },
    };
    return confirmationDetails;
  }

  // 【補足】編集内容を計算する共通処理（確認ダイアログ用と実行用の両方から呼ばれる）。
  // 手順: 1) 事前読み取りチェック → 2) ファイル読み込み（BOM/文字コード/改行コードも取得）
  //   → 3) 読み込み後に再チェック（読み込み中の変更検出）
  //   → 4) ユーザー手直し版があればそれを、無ければ applyNotebookEdit() の結果を返す。
  private async prepareEdit(
    abortSignal: AbortSignal,
  ): Promise<PreparedNotebookEdit> {
    const preDecision = await checkPriorNotebookRead(
      this.config,
      this.params.notebook_path,
    );
    if (!preDecision.ok) {
      throw new StructuredToolError(preDecision.rawMessage, preDecision.type);
    }

    let originalContent: string;
    let bom = false;
    let encoding: string | undefined;
    let lineEnding: LineEnding = 'lf';
    try {
      const fileInfo = await this.config.getFileSystemService().readTextFile({
        path: this.params.notebook_path,
      });
      originalContent = fileInfo.content;
      bom = fileInfo._meta?.bom ?? false;
      encoding = fileInfo._meta?.encoding;
      lineEnding =
        fileInfo._meta?.lineEnding ?? detectLineEnding(fileInfo.content);
    } catch (error) {
      if (abortSignal.aborted) {
        throw error;
      }
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        throw new StructuredToolError(
          `Notebook file not found: ${this.params.notebook_path}`,
          ToolErrorType.FILE_NOT_FOUND,
        );
      }
      throw new StructuredToolError(
        `Error reading notebook: ${
          error instanceof Error ? error.message : String(error)
        }`,
        ToolErrorType.READ_CONTENT_FAILURE,
      );
    }

    const postDecision = await checkPriorNotebookRead(
      this.config,
      this.params.notebook_path,
      { expectExisting: true },
    );
    if (!postDecision.ok) {
      throw new StructuredToolError(postDecision.rawMessage, postDecision.type);
    }

    try {
      if (this.modifyMetadata?.modifiedNotebookContent !== undefined) {
        return {
          ...prepareModifiedNotebookContent(
            originalContent,
            this.modifyMetadata.modifiedNotebookContent,
            this.params,
          ),
          originalContent,
          bom,
          encoding,
          lineEnding,
        };
      }

      return {
        ...applyNotebookEdit(originalContent, this.params),
        originalContent,
        bom,
        encoding,
        lineEnding,
      };
    } catch (error) {
      if (error instanceof NotebookEditError) {
        throw new StructuredToolError(error.message, error.type);
      }
      throw error;
    }
  }

  override async execute(signal: AbortSignal): Promise<ToolResult> {
    let prepared: PreparedNotebookEdit;
    try {
      prepared = await this.prepareEdit(signal);
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      const errorType =
        error instanceof StructuredToolError
          ? error.errorType
          : ToolErrorType.NOTEBOOK_EDIT_FAILURE;
      const message = error instanceof Error ? error.message : String(error);
      return {
        llmContent: message,
        returnDisplay: `Error: ${message}`,
        error: {
          message,
          type: errorType,
        },
      };
    }

    // Scan the serialized notebook that will hit disk: a notebook under
    // .qwen/team-memory/ could otherwise carry credentials past the guard
    // that write-file.ts/edit.ts enforce. Block before any disk side effects.
    // ディスクに書かれる直列化後のノートブックを検査する。そうしないと .qwen/team-memory/ 配下の
    // ノートブックが、write-file.ts/edit.ts が強制しているガードをすり抜けて認証情報（シークレット）を
    // 持ち込めてしまう。ディスクへの副作用が起きる前にブロックする。
    const teamMemoryError = checkTeamMemorySecrets(
      this.params.notebook_path,
      prepared.updatedContent,
      this.config.getProjectRoot(),
    );
    if (teamMemoryError) {
      return {
        llmContent: `[ERROR: ${teamMemoryError}]`,
        returnDisplay: teamMemoryError,
        error: {
          message: teamMemoryError,
          type: ToolErrorType.INVALID_TOOL_PARAMS,
        },
      };
    }

    try {
      try {
        await this.config
          .getFileHistoryService()
          .trackEdit(this.params.notebook_path);
      } catch {
        // File history is best-effort; never block core tool operations.
        // ファイル履歴は best-effort（できれば行う）であり、ツールの中核処理を決して妨げない。
      }

      // 【補足】書き込み直前にもう一度事前読み取りチェックを行い、確認待ちの間に外部で
      // 変更された場合の上書きを防ぐ。

      const writeDecision = await checkPriorNotebookRead(
        this.config,
        this.params.notebook_path,
        { expectExisting: true },
      );
      if (!writeDecision.ok) {
        return {
          llmContent: writeDecision.rawMessage,
          returnDisplay: `Error: ${writeDecision.displayMessage}`,
          error: {
            message: writeDecision.rawMessage,
            type: writeDecision.type,
          },
        };
      }

      await this.config.getFileSystemService().writeTextFile({
        path: this.params.notebook_path,
        content: prepared.updatedContent,
        toolWriteOrigin: 'notebook_edit',
        _meta: {
          bom: prepared.bom,
          encoding: prepared.encoding,
          lineEnding: prepared.lineEnding,
        },
      });

      // 【補足】AI による変更だけをコミット帰属（どの変更が AI 由来か）に記録する。ユーザー手直し時は記録しない。
      if (!this.modifyMetadata?.modifiedByUser) {
        CommitAttributionService.getInstance().recordEdit(
          this.params.notebook_path,
          prepared.originalContent,
          prepared.updatedContent,
        );
      }

      let postWriteSizeBytes: number | undefined;
      try {
        const postWriteStats = fs.statSync(this.params.notebook_path);
        postWriteSizeBytes = postWriteStats.size;
        const cache = this.config.getFileReadCache();
        // 【補足】再読み込み必須ならキャッシュを無効化（次の編集で prior read エラーになる）。
        // そうでなければ「自分が書いた」ことを記録し、続けての編集を許す。
        if (prepared.requiresReadAfterWrite) {
          cache.invalidate(postWriteStats);
        } else {
          cache.recordWrite(this.params.notebook_path, postWriteStats, {
            cacheable: false,
          });
        }
      } catch (error) {
        // Non-fatal: the write succeeded. A subsequent read will re-stat and
        // refresh the cache if this best-effort cache update failed.
        // 致命的ではない: 書き込み自体は成功している。この best-effort のキャッシュ更新が
        // 失敗しても、次回の読み取りで再度 stat してキャッシュが更新される。
        debugLogger.warn(
          `[NotebookEdit] post-write cache update failed for ${this.params.notebook_path}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }

      const fileName = path.basename(this.params.notebook_path);
      const fileDiff = createPatchSmart(
        fileName,
        prepared.originalContent,
        prepared.updatedContent,
        'Current',
        'Proposed',
      );
      const diffStat = getDiffStat(
        fileName,
        prepared.originalContent,
        this.modifyMetadata?.aiProposedContent ?? prepared.updatedContent,
        prepared.updatedContent,
      );

      logFileOperation(
        this.config,
        new FileOperationEvent(
          NotebookEditTool.Name,
          FileOperation.UPDATE,
          prepared.updatedContent.split('\n').length,
          getSpecificMimeType(this.params.notebook_path),
          '.ipynb',
          prepared.language,
        ),
      );

      const displayResult = {
        fileDiff,
        fileName,
        filePath: this.params.notebook_path,
        originalContent: prepared.originalContent,
        newContent: prepared.updatedContent,
        diffStat,
      };

      // 【補足】編集したファイルをセッションのアーティファクトとして記録する候補を作り、
      // 新規記録の場合は LLM 向けメッセージにリマインダーを付ける。
      const artifact = buildWorkspaceArtifactCandidate(
        this.config,
        this.params.notebook_path,
        {
          recordAsArtifact: this.params.record_as_artifact,
          sizeBytes: postWriteSizeBytes,
        },
      );
      const reminder =
        artifact && !artifact.updateOnly
          ? ` ${formatRecordArtifactReminder(artifact.workspacePath)}`
          : '';
      const llmContent =
        this.modifyMetadata?.modifiedNotebookContent !== undefined
          ? `Notebook ${this.params.notebook_path} has been updated.${reminder} Notebook content was modified by the user before approval; the final saved notebook may differ from the original ${prepared.mode} cell ${prepared.editedCellId} proposal.`
          : `Notebook ${this.params.notebook_path} has been updated.${reminder} ${prepared.mode} cell ${prepared.editedCellId}.${
              prepared.mode === 'delete'
                ? ''
                : `\n\nUpdated source:\n\n---\n\n${normalizeSource(this.params.new_source ?? '')}`
            }`;
      return {
        llmContent,
        returnDisplay: displayResult,
        resultFilePaths: [this.params.notebook_path],
        ...(artifact ? { artifacts: [artifact] } : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        llmContent: `Error writing notebook: ${message}`,
        returnDisplay: `Error writing notebook: ${message}`,
        error: {
          message,
          type: ToolErrorType.FILE_WRITE_FAILURE,
        },
      };
    }
  }
}

// 【補足】NotebookEdit ツールの宣言クラス。
// ユーザー手直しのメタデータは、確認フローで作られた新しい params オブジェクトと次の createInvocation() を
// 結び付けるために 2 つの表で保持する:
//   - modifyMetadataByParams: params オブジェクトの同一性で引く WeakMap（GC を妨げない）
//   - modifyMetadataByKey: params が複製された場合に備え、内容の JSON 文字列をキーにした FIFO キュー
export class NotebookEditTool
  extends BaseDeclarativeTool<NotebookEditToolParams, ToolResult>
  implements ModifiableDeclarativeTool<NotebookEditToolParams>
{
  static readonly Name = ToolNames.NOTEBOOK_EDIT;
  private readonly modifyMetadataByParams = new WeakMap<
    NotebookEditToolParams,
    NotebookEditModifyMetadata
  >();
  private readonly modifyMetadataByKey = new Map<
    string,
    NotebookEditModifyMetadata[]
  >();

  constructor(private readonly config: Config) {
    super(
      NotebookEditTool.Name,
      ToolDisplayNames.NOTEBOOK_EDIT,
      `Edits a Jupyter notebook (.ipynb). Use this instead of ${ToolNames.EDIT} or ${ToolNames.WRITE_FILE} for cells. Always read the notebook first with ${ToolNames.READ_FILE}, then use the cell IDs from that output.`,
      Kind.Edit,
      {
        properties: {
          notebook_path: {
            description:
              'Absolute path to the Jupyter notebook file to edit. Must end with .ipynb.',
            type: 'string',
          },
          cell_id: {
            description:
              'Target cell ID from read_file output, or cell-N 0-based fallback. Required for replace and delete. For insert, the new cell is inserted after this cell; if omitted, inserted at the beginning.',
            type: 'string',
          },
          new_source: {
            description:
              'New source content for replace and insert operations. Not required for delete.',
            type: 'string',
          },
          cell_type: {
            description:
              'Cell type for inserted cells or type conversion on replace.',
            type: 'string',
            enum: ['code', 'markdown'],
          },
          edit_mode: {
            description: 'Notebook edit operation. Defaults to replace.',
            type: 'string',
            enum: ['replace', 'insert', 'delete'],
          },
          record_as_artifact: {
            description: 'Refresh existing only.',
            type: 'boolean',
          },
        },
        required: ['notebook_path'],
        additionalProperties: false,
        type: 'object',
      },
    );
  }

  protected override validateToolParamValues(
    params: NotebookEditToolParams,
  ): string | null {
    // 【補足】検証と同時にパスを正規化（前後空白除去・エスケープ解除）して params を書き換えている点に注意。
    params.notebook_path = unescapePath(params.notebook_path.trim());

    if (!params.notebook_path) {
      return "The 'notebook_path' parameter must be non-empty.";
    }

    if (!path.isAbsolute(params.notebook_path)) {
      return `Notebook path must be absolute: ${params.notebook_path}`;
    }

    if (path.extname(params.notebook_path).toLowerCase() !== '.ipynb') {
      return 'File must be a Jupyter notebook (.ipynb). Use the edit tool for other file types.';
    }

    const mode = params.edit_mode ?? 'replace';
    if (!['replace', 'insert', 'delete'].includes(mode)) {
      return "edit_mode must be 'replace', 'insert', or 'delete'.";
    }

    if (params.cell_type && !['code', 'markdown'].includes(params.cell_type)) {
      return "cell_type must be 'code' or 'markdown'.";
    }

    if (mode !== 'insert' && !params.cell_id) {
      return 'cell_id is required for replace and delete operations.';
    }

    if (mode !== 'delete' && typeof params.new_source !== 'string') {
      return `new_source is required when edit_mode is "${mode}".`;
    }

    const fileService = this.config.getFileService();
    if (fileService.shouldQwenIgnoreFile(params.notebook_path)) {
      return `File path '${params.notebook_path}' is ignored by ${fileService.getQwenIgnoreFileDisplayForPath(params.notebook_path)} pattern(s).`;
    }

    // Scan the cell source at validate time too — for parity with edit/write-file
    // — so a team-memory write carrying a secret is rejected before scheduling.
    // execute() still scans the full serialized notebook, which catches secrets
    // split across cells that this single-cell check cannot.
    // edit/write-file と揃えるため、検証時にもセルのソースを検査し、シークレットを含む
    // team-memory への書き込みをスケジュール前に拒否する。execute() でも直列化後のノートブック全体を
    // 検査するので、この単一セルの検査では見つけられない「複数セルにまたがるシークレット」も捕まえられる。
    if (typeof params.new_source === 'string') {
      const teamMemoryError = checkTeamMemorySecrets(
        params.notebook_path,
        params.new_source,
        this.config.getProjectRoot(),
      );
      if (teamMemoryError) {
        return teamMemoryError;
      }
    }

    return null;
  }

  protected createInvocation(
    params: NotebookEditToolParams,
  ): ToolInvocation<NotebookEditToolParams, ToolResult> {
    return new NotebookEditInvocation(
      this.config,
      params,
      this.consumeModifyMetadata(params),
    );
  }

  private getModifyMetadataKey(params: NotebookEditToolParams): string {
    return JSON.stringify({
      notebook_path: unescapePath(params.notebook_path.trim()),
      cell_id: params.cell_id,
      new_source: params.new_source,
      cell_type: params.cell_type,
      edit_mode: params.edit_mode,
    });
  }

  private rememberModifyMetadata(
    params: NotebookEditToolParams,
    metadata: NotebookEditModifyMetadata,
  ): void {
    this.modifyMetadataByParams.set(params, metadata);
    const key = this.getModifyMetadataKey(params);
    const queue = this.modifyMetadataByKey.get(key) ?? [];
    queue.push(metadata);
    this.modifyMetadataByKey.set(key, queue);
  }

  private consumeModifyMetadata(
    params: NotebookEditToolParams,
  ): NotebookEditModifyMetadata | undefined {
    const metadata = this.modifyMetadataByParams.get(params);
    if (metadata) {
      this.modifyMetadataByParams.delete(params);
      this.removeQueuedModifyMetadata(params, metadata);
      return metadata;
    }

    const key = this.getModifyMetadataKey(params);
    const queue = this.modifyMetadataByKey.get(key);
    const queuedMetadata = queue?.shift();
    if (queue && queue.length === 0) {
      this.modifyMetadataByKey.delete(key);
    }
    return queuedMetadata;
  }

  private removeQueuedModifyMetadata(
    params: NotebookEditToolParams,
    metadata: NotebookEditModifyMetadata,
  ): void {
    const key = this.getModifyMetadataKey(params);
    const queue = this.modifyMetadataByKey.get(key);
    if (!queue) {
      return;
    }

    const index = queue.indexOf(metadata);
    if (index !== -1) {
      queue.splice(index, 1);
    }
    if (queue.length === 0) {
      this.modifyMetadataByKey.delete(key);
    }
  }

  // 【補足】確認ダイアログで「外部エディタで編集」する機能（modifiable-tool.ts）のためのフック群を返す。
  // 現在内容はパスごとにスナップショットして一貫させ、createUpdatedParams() でユーザー手直し版を
  // メタデータとして記憶する。params 自体は複製するだけで内容は変えない（実際の内容はメタデータ側）。
  getModifyContext(
    _abortSignal: AbortSignal,
  ): ModifyContext<NotebookEditToolParams> {
    const currentContentSnapshots = new Map<string, string>();
    const readCurrentContentSnapshot = async (
      params: NotebookEditToolParams,
    ): Promise<string> => {
      const cached = currentContentSnapshots.get(params.notebook_path);
      if (cached !== undefined) {
        return cached;
      }

      const { content } = await this.config
        .getFileSystemService()
        .readTextFile({ path: params.notebook_path });
      currentContentSnapshots.set(params.notebook_path, content);
      return content;
    };

    return {
      getFilePath: (params: NotebookEditToolParams) => params.notebook_path,
      getCurrentContent: async (
        params: NotebookEditToolParams,
      ): Promise<string> => readCurrentContentSnapshot(params),
      getProposedContent: async (
        params: NotebookEditToolParams,
      ): Promise<string> => {
        const content = await readCurrentContentSnapshot(params);
        return applyNotebookEdit(content, params).updatedContent;
      },
      createUpdatedParams: (
        oldContent: string,
        modifiedProposedContent: string,
        originalParams: NotebookEditToolParams,
      ): NotebookEditToolParams => {
        let aiProposedContent =
          this.modifyMetadataByParams.get(originalParams)?.aiProposedContent;
        if (aiProposedContent === undefined) {
          try {
            aiProposedContent = applyNotebookEdit(
              oldContent,
              originalParams,
            ).updatedContent;
          } catch {
            aiProposedContent = modifiedProposedContent;
          }
        }
        const updatedParams: NotebookEditToolParams = {
          ...originalParams,
        };
        this.rememberModifyMetadata(updatedParams, {
          aiProposedContent,
          modifiedByUser: true,
          modifiedNotebookContent: modifiedProposedContent,
        });
        return updatedParams;
      },
    };
  }
}
