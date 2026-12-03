/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツールの実行承認時に、ユーザーが「提案内容を外部エディタで修正する
// （Modify with external editor）」を選んだときの仕組み。Edit / WriteFile ツール（edit.ts, write-file.ts）が
// getModifyContext() を実装して「修正可能なツール」となり、modifyWithEditor() が
// 1. 現在の内容と提案内容を一時ファイルに書き出す → 2. エディタで diff 表示して編集させる →
// 3. 編集後の内容から新しいツール引数と diff を作る → 4. 一時ファイルを削除する、を行う。
// isModifiableDeclarativeTool() は execution-tool.ts / managed-tool-runtime.ts 等で
// 「このツールは修正操作に対応しているか」を判定するのに使われる。

import { openDiff, type EditorType } from '../utils/editor.js';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import * as Diff from 'diff';
import { DEFAULT_DIFF_OPTIONS } from './diffOptions.js';
import { isNodeError } from '../utils/errors.js';
import type {
  AnyDeclarativeTool,
  DeclarativeTool,
  ToolResult,
} from './tools.js';
import { runLogger } from '../utils/runLogger.js';
import { BRAND_CLI_SLUG } from '../config/brand.js';

/**
 * A declarative tool that supports a modify operation.
 *
 * 日本語
 * 修正（modify）操作に対応した宣言的ツール。
 * 【補足】`TParams extends object` はジェネリクスの型制約（Java の `<T extends Object>` に相当）。
 */
export interface ModifiableDeclarativeTool<TParams extends object>
  extends DeclarativeTool<TParams, ToolResult> {
  getModifyContext(abortSignal: AbortSignal): ModifyContext<TParams>;
}

// 【補足】修正操作に必要な情報をツール側から提供するためのコールバック群。
// - getFilePath: 対象ファイルのパス
// - getCurrentContent: 現在のファイル内容（diff の左側）
// - getProposedContent: ツール実行後に予定される内容（diff の右側）
// - createUpdatedParams: ユーザーが編集した内容から、ツールに渡し直す新しい引数を作る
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

// 【補足】修正結果。更新後のツール引数と、更新後の diff（統一 diff 形式の文字列）。
export interface ModifyResult<ToolParams> {
  updatedParams: ToolParams;
  updatedDiff: string;
}

// 【補足】呼び出し元がすでに内容を持っている場合に、ModifyContext から読み直す代わりに使う上書き値。
// キーが存在するかどうか（`in` 演算子）で判定するので、値が null/undefined でも「上書きあり」と扱われる。
export interface ModifyContentOverrides {
  currentContent?: string | null;
  proposedContent?: string;
}

/**
 * Type guard to check if a declarative tool is modifiable.
 *
 * 日本語
 * 宣言的ツールが修正可能かを判定する型ガード（type guard）。
 * 【補足】戻り値の型 `tool is ModifiableDeclarativeTool<object>` により、true が返った分岐では
 * コンパイラが tool をその型として扱う（Java の instanceof 後のキャストを自動でやってくれるイメージ）。
 * 判定は getModifyContext メソッドを持つかどうか（ダックタイピング）。
 */
export function isModifiableDeclarativeTool(
  tool: AnyDeclarativeTool,
): tool is ModifiableDeclarativeTool<object> {
  return 'getModifyContext' in tool;
}

// 【補足】OS の一時ディレクトリ配下に専用ディレクトリ（mkdtemp で一意な名前）を作り、
// 現在の内容（old）と提案内容（new）をファイルに書き出す。元の拡張子を保つのは、エディタが
// シンタックスハイライトを効かせられるようにするため。
// パーミッションをディレクトリ 0o700・ファイル 0o600（所有者のみ読み書き）にするのは、
// 他ユーザーからファイル内容を覗かれないようにするセキュリティ対策。
function createTempFilesForModify(
  currentContent: string,
  proposedContent: string,
  file_path: string,
): { oldPath: string; newPath: string; dirPath: string } {
  const cliSlug = BRAND_CLI_SLUG;
  const diffDir = fs.mkdtempSync(
    path.join(os.tmpdir(), `${cliSlug}-tool-modify-`),
  );

  try {
    fs.chmodSync(diffDir, 0o700);
  } catch (e) {
    runLogger.error(
      `Error setting permissions on temp diff directory: ${diffDir}`,
      e,
    );
    throw e;
  }

  const ext = path.extname(file_path);
  const fileName = path.basename(file_path, ext);
  const timestamp = Date.now();
  const tempOldPath = path.join(
    diffDir,
    `${cliSlug}-modify-${fileName}-old-${timestamp}${ext}`,
  );
  const tempNewPath = path.join(
    diffDir,
    `${cliSlug}-modify-${fileName}-new-${timestamp}${ext}`,
  );

  fs.writeFileSync(tempOldPath, currentContent, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.writeFileSync(tempNewPath, proposedContent, {
    encoding: 'utf8',
    mode: 0o600,
  });

  return { oldPath: tempOldPath, newPath: tempNewPath, dirPath: diffDir };
}

// 【補足】エディタで編集された一時ファイルを読み戻し、新しいツール引数と diff を作る。
// ユーザーがファイルを削除した場合（ENOENT）は空文字列として扱い、それ以外の読み込みエラーは再送出する。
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
  const updatedDiff = Diff.createPatch(
    path.basename(modifyContext.getFilePath(originalParams)),
    oldContent,
    newContent,
    'Current',
    'Proposed',
    DEFAULT_DIFF_OPTIONS,
  );

  return { updatedParams, updatedDiff };
}

// 【補足】一時ファイルとディレクトリを削除する。失敗してもログを出すだけで例外にはしない
// （後片付けの失敗でツール実行全体を失敗させないため）。
function deleteTempFiles(
  oldPath: string,
  newPath: string,
  dirPath: string,
): void {
  try {
    fs.unlinkSync(oldPath);
  } catch {
    runLogger.error(`Error deleting temp diff file: ${oldPath}`);
  }

  try {
    fs.unlinkSync(newPath);
  } catch {
    runLogger.error(`Error deleting temp diff file: ${newPath}`);
  }

  try {
    fs.rmdirSync(dirPath);
  } catch {
    runLogger.error(`Error deleting temp diff directory: ${dirPath}`);
  }
}

/**
 * Triggers an external editor for the user to modify the proposed content,
 * and returns the updated tool parameters and the diff after the user has modified the proposed content.
 *
 * 日本語
 * 外部エディタを起動してユーザーに提案内容を修正させ、修正後のツール引数と diff を返す。
 * 【補足】openDiff() はエディタ（VS Code、vim など）の diff 表示を開き、閉じられるまで待つ。
 * try/finally により、エディタでエラーが起きても一時ファイルは必ず削除される。
 * 呼び出し元: 【推測】ツール承認 UI の「エディタで修正」選択時の処理（packages/core 側の coreToolScheduler.ts 等）。
 */
export async function modifyWithEditor<ToolParams>(
  originalParams: ToolParams,
  modifyContext: ModifyContext<ToolParams>,
  editorType: EditorType,
  _abortSignal: AbortSignal,
  overrides?: ModifyContentOverrides,
): Promise<ModifyResult<ToolParams>> {
  const hasCurrentOverride =
    overrides !== undefined && 'currentContent' in overrides;
  const hasProposedOverride =
    overrides !== undefined && 'proposedContent' in overrides;

  const currentContent = hasCurrentOverride
    ? (overrides.currentContent ?? '')
    : await modifyContext.getCurrentContent(originalParams);

  const proposedContent = hasProposedOverride
    ? (overrides.proposedContent ?? '')
    : await modifyContext.getProposedContent(originalParams);

  const { oldPath, newPath, dirPath } = createTempFilesForModify(
    currentContent ?? '',
    proposedContent ?? '',
    modifyContext.getFilePath(originalParams),
  );

  try {
    await openDiff(oldPath, newPath, editorType);
    const result = getUpdatedParams(
      oldPath,
      newPath,
      originalParams,
      modifyContext,
    );

    return result;
  } finally {
    deleteTempFiles(oldPath, newPath, dirPath);
  }
}
