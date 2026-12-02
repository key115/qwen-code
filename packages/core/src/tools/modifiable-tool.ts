/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「ユーザーが外部エディタで提案内容を書き換えてから実行できる」ツール
// （edit / write-file / notebook-edit など）の共通インターフェースと処理を定義する。
// ツール承認の確認画面で「エディタで修正（Modify with editor）」が選ばれると、
// packages/core/src/core/coreToolScheduler.ts が tool.getModifyContext() を取得して
// modifyWithEditor() を呼ぶ。流れ:
//   1. 現在の内容と提案内容を一時ファイル 2 つに書き出す
//   2. 外部エディタ（VS Code / vim 等）で差分（diff）表示を開き、ユーザーが提案側を編集する
//   3. エディタを閉じたら一時ファイルを読み戻し、ツール引数（params）と差分を作り直す
//   4. 一時ファイルを削除する

import type { EditorType } from '../utils/editor.js';
import { openDiff } from '../utils/editor.js';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createPatchSmart } from './diffOptions.js';
import { isNodeError } from '../utils/errors.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type {
  AnyDeclarativeTool,
  DeclarativeTool,
  ToolResult,
} from './tools.js';

const debugLogger = createDebugLogger('MODIFIABLE_TOOL');

/**
 * A declarative tool that supports a modify operation.
 * （変更（modify）操作をサポートする宣言的ツール）
 * 【補足】`TParams extends object` は Java の `<T extends Object>` に相当する境界付きジェネリクス。
 */
export interface ModifiableDeclarativeTool<TParams extends object>
  extends DeclarativeTool<TParams, ToolResult> {
  getModifyContext(
    abortSignal: AbortSignal,
    callId?: string,
  ): ModifyContext<TParams>;
}

// 【補足】ツールごとに「どのファイルを」「現在の内容/提案内容をどう得るか」
// 「編集後の内容からどうツール引数を再構築するか」を提供するコールバック群。
// - getFilePath: 対象ファイルのパス（差分表示のファイル名にも使う）
// - getCurrentContent: ディスク上の現在の内容
// - getProposedContent: LLM が提案した変更後の内容
// - createUpdatedParams: ユーザー編集後の内容から新しいツール引数を作る
export interface ModifyContext<ToolParams> {
  getFilePath: (params: ToolParams) => string;

  getCurrentContent: (params: ToolParams) => Promise<string>;

  getProposedContent: (params: ToolParams) => Promise<string>;

  createUpdatedParams: (
    oldContent: string,
    modifiedProposedContent: string,
    originalParams: ToolParams,
  ) => ToolParams;
}

// 【補足】modifyWithEditor() の戻り値。更新後のツール引数と、確認画面に再表示する差分（unified diff）。
export interface ModifyResult<ToolParams> {
  updatedParams: ToolParams;
  updatedDiff: string;
}

/**
 * Type guard to check if a declarative tool is modifiable.
 * （宣言的ツールが変更可能かどうかを判定する型ガード）
 * 【補足】`tool is ...` の戻り値型により、true の分岐で tool の型が絞り込まれる。
 * Java の instanceof に近いが、TypeScript のインターフェースは実行時に存在しないため
 * `'getModifyContext' in tool` でメソッドの有無（ダックタイピング）を調べている。
 */
export function isModifiableDeclarativeTool(
  tool: AnyDeclarativeTool,
): tool is ModifiableDeclarativeTool<object> {
  return 'getModifyContext' in tool;
}

// 【補足】OS の一時ディレクトリ配下（qwen-code-tool-modify-diffs）に、現在内容と提案内容の
// 一時ファイルを作る。元の拡張子を残すのはエディタのシンタックスハイライトを効かせるため、
// タイムスタンプを付けるのは同名ファイルの衝突を避けるため。
function createTempFilesForModify(
  currentContent: string,
  proposedContent: string,
  file_path: string,
): { oldPath: string; newPath: string } {
  const tempDir = os.tmpdir();
  const diffDir = path.join(tempDir, 'qwen-code-tool-modify-diffs');

  if (!fs.existsSync(diffDir)) {
    fs.mkdirSync(diffDir, { recursive: true });
  }

  const ext = path.extname(file_path);
  const fileName = path.basename(file_path, ext);
  const timestamp = Date.now();
  const tempOldPath = path.join(
    diffDir,
    `qwen-code-modify-${fileName}-old-${timestamp}${ext}`,
  );
  const tempNewPath = path.join(
    diffDir,
    `qwen-code-modify-${fileName}-new-${timestamp}${ext}`,
  );

  fs.writeFileSync(tempOldPath, currentContent, 'utf8');
  fs.writeFileSync(tempNewPath, proposedContent, 'utf8');

  return { oldPath: tempOldPath, newPath: tempNewPath };
}

// 【補足】エディタを閉じた後の一時ファイルを読み戻し、ツール引数と差分を再構築する。
// ユーザーがファイルを削除していた場合（ENOENT）は空文字列として扱い、それ以外の読み込みエラーは投げ直す。
function getUpdatedParams<ToolParams>(
  tmpOldPath: string,
  tempNewPath: string,
  originalParams: ToolParams,
  modifyContext: ModifyContext<ToolParams>,
): { updatedParams: ToolParams; updatedDiff: string } {
  let oldContent = '';
  let newContent = '';

  try {
    oldContent = fs.readFileSync(tmpOldPath, 'utf8');
  } catch (err) {
    if (!isNodeError(err) || err.code !== 'ENOENT') throw err;
    oldContent = '';
  }

  try {
    newContent = fs.readFileSync(tempNewPath, 'utf8');
  } catch (err) {
    if (!isNodeError(err) || err.code !== 'ENOENT') throw err;
    newContent = '';
  }

  const updatedParams = modifyContext.createUpdatedParams(
    oldContent,
    newContent,
    originalParams,
  );
  const updatedDiff = createPatchSmart(
    path.basename(modifyContext.getFilePath(originalParams)),
    oldContent,
    newContent,
    'Current',
    'Proposed',
  );

  return { updatedParams, updatedDiff };
}

// 【補足】一時ファイルの後片付け。削除失敗は致命的ではないので警告ログのみ出して処理を続ける。
function deleteTempFiles(oldPath: string, newPath: string): void {
  try {
    fs.unlinkSync(oldPath);
  } catch {
    debugLogger.warn(`Error deleting temp diff file: ${oldPath}`);
  }

  try {
    fs.unlinkSync(newPath);
  } catch {
    debugLogger.warn(`Error deleting temp diff file: ${newPath}`);
  }
}

/**
 * Triggers an external editor for the user to modify the proposed content,
 * and returns the updated tool parameters and the diff after the user has modified the proposed content.
 *
 * 日本語
 * 外部エディタを起動してユーザーに提案内容を修正させ、修正後の更新されたツール引数と差分を返す。
 * 【補足】coreToolScheduler.ts のツール承認処理（ModifyWithEditor 選択時）から呼ばれる。
 * `_abortSignal` は先頭のアンダースコアが「未使用の引数」であることを示す慣習。
 * onEditorClose はエディタ終了時に呼ばれ、UI の再描画などに使われる。
 * finally で、エディタ起動や読み戻しが失敗しても一時ファイルを必ず削除する。
 */
export async function modifyWithEditor<ToolParams>(
  originalParams: ToolParams,
  modifyContext: ModifyContext<ToolParams>,
  editorType: EditorType,
  _abortSignal: AbortSignal,
  onEditorClose: () => void,
): Promise<ModifyResult<ToolParams>> {
  const currentContent = await modifyContext.getCurrentContent(originalParams);
  const proposedContent =
    await modifyContext.getProposedContent(originalParams);

  const { oldPath, newPath } = createTempFilesForModify(
    currentContent,
    proposedContent,
    modifyContext.getFilePath(originalParams),
  );

  try {
    await openDiff(oldPath, newPath, editorType, onEditorClose);
    const result = getUpdatedParams(
      oldPath,
      newPath,
      originalParams,
      modifyContext,
    );

    return result;
  } finally {
    deleteTempFiles(oldPath, newPath);
  }
}
