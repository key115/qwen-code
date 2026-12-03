/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ACP File Operation Handler
 *
 * Responsible for handling file read and write operations in the ACP protocol
 *
 * 日本語
 * ACP ファイル操作ハンドラー。
 * ACP プロトコルにおけるファイルの読み書き操作を担当する。
 */

// 【補足】このファイルの役割:
// ACP（Agent Client Protocol）は、エディタ（クライアント）と AI エージェント（ここでは qwen CLI の子プロセス）が
// JSON-RPC でやり取りするためのプロトコル。エージェントはファイルを直接ディスクから読む代わりに、
// クライアントへ `fs/read_text_file` / `fs/write_text_file` を要求できる。
// このクラスはその要求を VS Code 側で処理する。VS Code の API 経由で読み書きするので、
// 1) 未保存の編集内容（エディタ上の最新状態）を読める
// 2) ファイルの文字コード（GBK、Shift-JIS など）を VS Code が自動判定・維持してくれる
// という利点がある。
// 呼び出し元: acpConnection.ts の AcpConnection が、CLI から届いた fs/* リクエストをここに委譲する。

import { logger } from '../utils/logger.js';
import * as path from 'path';
import * as vscode from 'vscode';
import { getErrorMessage } from '../utils/errorMessage.js';

/**
 * ACP File Operation Handler Class
 * Provides file read and write functionality according to ACP protocol specifications
 *
 * 日本語
 * ACP ファイル操作ハンドラーのクラス。
 * ACP プロトコル仕様に沿ったファイルの読み書き機能を提供する。
 * 【補足】状態を持たないので、AcpConnection のフィールドとして 1 つ生成して使い回される。
 */
export class AcpFileHandler {
  /**
   * Handle read text file request
   *
   * 日本語
   * テキストファイル読み込み要求（fs/read_text_file）を処理する。
   * 【補足】line / limit が指定されていれば、その範囲の行だけを返す（大きなファイルを部分的に読むため）。
   * line / limit は「省略可能」だが、型は `number | null`（値なしは undefined ではなく null で届く）。
   *
   * @param params - File read parameters （ファイル読み込みのパラメータ）
   * @param params.path - File path （ファイルの絶対パス）
   * @param params.sessionId - Session ID （要求元の ACP セッション ID。ログ出力にのみ使用）
   * @param params.line - Starting line number (optional) （読み始める行番号。1 始まり。省略可）
   * @param params.limit - Read line limit (optional) （読み込む最大行数。省略可）
   * @returns File content （ファイル内容）
   * @throws Error when file reading fails （読み込みに失敗したときに Error を投げる）
   */
  async handleReadTextFile(params: {
    path: string;
    sessionId: string;
    line: number | null;
    limit: number | null;
  }): Promise<{ content: string }> {
    logger.log(`[ACP] fs/read_text_file request received for: ${params.path}`);
    logger.log(`[ACP] Parameters:`, {
      line: params.line,
      limit: params.limit,
      sessionId: params.sessionId,
    });

    try {
      const uri = vscode.Uri.file(params.path);
      // openTextDocument handles encoding detection (BOM, files.encoding setting,
      // chardet) and returns properly decoded Unicode text regardless of the
      // source encoding (UTF-8, GBK, Shift-JIS, etc.).
      //
      // 日本語
      // openTextDocument は文字コードの判定（BOM、files.encoding 設定、chardet による推定）を行い、
      // 元の文字コード（UTF-8、GBK、Shift-JIS など）に関係なく、正しくデコードされた Unicode テキストを返す。
      // 【補足】既にエディタで開いていて未保存の変更がある場合は、ディスクではなくエディタ上の内容が返る。
      const document = await vscode.workspace.openTextDocument(uri);
      const content = document.getText();
      logger.log(
        `[ACP] Successfully read file: ${params.path} (${content.length} chars)`,
      );

      // Handle line offset and limit.
      // ACP spec: `line` is 1-based (first line = 1).
      //
      // 日本語
      // 行オフセットと行数制限を処理する。ACP 仕様では `line` は 1 始まり（先頭行 = 1）。
      // 【補足】例: line=10, limit=5 → 配列インデックス 9〜13（10〜14 行目）を返す。
      // `params.line ?? 1` の `??` は null/undefined のときだけ右辺を使う演算子（0 はそのまま残る）。
      // limit が null（または 0）のときは末尾まで読む。
      if (params.line !== null || params.limit !== null) {
        const lines = content.split('\n');
        const startLine = Math.max(0, (params.line ?? 1) - 1);
        const endLine = params.limit ? startLine + params.limit : lines.length;
        const selectedLines = lines.slice(startLine, endLine);
        const result = { content: selectedLines.join('\n') };
        logger.log(`[ACP] Returning ${selectedLines.length} lines`);
        return result;
      }

      const result = { content };
      logger.log(`[ACP] Returning full file content`);
      return result;
    } catch (error) {
      const errorMsg = getErrorMessage(error);
      logger.error(`[ACP] Failed to read file ${params.path}:`, errorMsg);

      // Detect "file not found" from both Node.js (code === 'ENOENT') and
      // VS Code's FileSystemError.FileNotFound (code === 'FileNotFound').
      //
      // 日本語
      // 「ファイルが存在しない」エラーを、Node.js 形式（code === 'ENOENT'）と
      // VS Code の FileSystemError.FileNotFound（code === 'FileNotFound'）の両方から検出する。
      // 【補足】catch した error は TypeScript では unknown 型なので、`'code' in error` で
      // プロパティの有無を確認してから取り出している（Java の instanceof チェックに近い型の絞り込み）。
      const errorCode =
        typeof error === 'object' && error !== null && 'code' in error
          ? (error as { code?: unknown }).code
          : undefined;

      if (errorCode === 'ENOENT' || errorCode === 'FileNotFound') {
        // Normalise to a Node-style ENOENT so downstream ACP layers
        // (mapReadTextFileError → AcpFileSystemService) can recognise it.
        //
        // 日本語
        // Node 形式の ENOENT エラーにそろえて投げ直す。こうすることで後段の ACP 層
        // （mapReadTextFileError → AcpFileSystemService）が「ファイルなし」と認識できる。
        // 【補足】CLI 側はファイルなしを特別扱い（例: 新規作成として扱う）するため、ここで形をそろえないと
        // 単なる読み込み失敗として扱われてしまう。
        const enoent = new Error(
          `ENOENT: no such file or directory, open '${params.path}'`,
        ) as NodeJS.ErrnoException;
        enoent.code = 'ENOENT';
        enoent.path = params.path;
        throw enoent;
      }

      throw new Error(`Failed to read file '${params.path}': ${errorMsg}`);
    }
  }

  /**
   * Handle write text file request
   *
   * 日本語
   * テキストファイル書き込み要求（fs/write_text_file）を処理する。
   * 【補足】処理の流れ:
   * 1. 親ディレクトリを作成（既にあれば何もしない）
   * 2. ファイルが既存なら、VS Code のドキュメントとして開き全体を置換して保存（元の文字コードを維持）
   * 3. 新規なら UTF-8 のバイト列として直接書き込む
   *
   * @param params - File write parameters （ファイル書き込みのパラメータ）
   * @param params.path - File path （ファイルの絶対パス）
   * @param params.content - File content （書き込む内容全体）
   * @param params.sessionId - Session ID （要求元の ACP セッション ID）
   * @returns null indicates success （null を返したら成功）
   * @throws Error when file writing fails （書き込みに失敗したときに Error を投げる）
   */
  async handleWriteTextFile(params: {
    path: string;
    content: string;
    sessionId: string;
  }): Promise<null> {
    logger.log(`[ACP] fs/write_text_file request received for: ${params.path}`);
    // 【補足】ログでは "bytes" と表示しているが、実際の値は文字列長（UTF-16 の文字数）であり、バイト数ではない。
    logger.log(`[ACP] Content size: ${params.content.length} bytes`);

    try {
      const uri = vscode.Uri.file(params.path);

      // Ensure the parent directory exists.
      // 親ディレクトリが存在することを保証する（createDirectory は既存でもエラーにならない）。
      const dirUri = vscode.Uri.file(path.dirname(params.path));
      logger.log(`[ACP] Ensuring directory exists: ${dirUri.fsPath}`);
      await vscode.workspace.fs.createDirectory(dirUri);

      // Determine whether the file already exists so we can choose the right
      // write strategy.
      //
      // 日本語
      // 適切な書き込み方法を選ぶため、ファイルが既に存在するかを調べる（stat が例外を投げたら存在しない）。
      let fileExists = false;
      try {
        await vscode.workspace.fs.stat(uri);
        fileExists = true;
      } catch {
        fileExists = false;
      }

      if (fileExists) {
        // Open the document so VS Code tracks its original encoding, replace
        // all content via WorkspaceEdit, then save.  VS Code writes back using
        // the same encoding it detected on open (e.g. GBK), preserving the
        // original encoding without any manual codec work.
        //
        // 日本語
        // ドキュメントとして開くことで VS Code に元の文字コードを把握させ、WorkspaceEdit で内容全体を置換してから保存する。
        // VS Code は開いたときに判定した文字コード（例: GBK）で書き戻すので、
        // 自前で文字コード変換をしなくても元の文字コードが維持される。
        // 【補足】WorkspaceEdit を使うため、ユーザーは通常の編集と同様に Undo（元に戻す）もできる。
        // 置換後に isDirty（未保存の変更あり）なら save() する。内容が同一なら保存は不要。
        const document = await vscode.workspace.openTextDocument(uri);
        const edit = new vscode.WorkspaceEdit();
        const fullRange = new vscode.Range(
          document.positionAt(0),
          document.positionAt(document.getText().length),
        );
        edit.replace(uri, fullRange, params.content);
        const applied = await vscode.workspace.applyEdit(edit);
        if (!applied) {
          throw new Error('WorkspaceEdit was not applied');
        }
        const updatedDoc = await vscode.workspace.openTextDocument(uri);
        if (updatedDoc.isDirty) {
          const saved = await updatedDoc.save();
          if (!saved) {
            throw new Error(`File could not be saved: ${params.path}`);
          }
        }
      } else {
        // New file – write UTF-8 bytes directly.
        // 新規ファイル: UTF-8 のバイト列を直接書き込む。
        const bytes = Buffer.from(params.content, 'utf-8');
        await vscode.workspace.fs.writeFile(uri, bytes);
      }

      logger.log(`[ACP] Successfully wrote file: ${params.path}`);
      return null;
    } catch (error) {
      const errorMsg = getErrorMessage(error);
      logger.error(`[ACP] Failed to write file ${params.path}:`, errorMsg);

      throw new Error(`Failed to write file '${params.path}': ${errorMsg}`);
    }
  }
}
