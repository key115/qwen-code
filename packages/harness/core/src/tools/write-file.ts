/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { writeContract } from '../codemode/contracts.js';
import {
  isFullFileRead,
  normalizeFileStateContent,
  isSameFileContent,
  readBaselineFor,
  type FileState,
} from '../utils/fileStateCache.js';
import { withFileWriteFeedback } from './file-write-feedback.js';
import {
  FileWriteContentChangedError,
  withFileWriteLock,
  pinFileWriteTarget,
  resolveFileWritePath,
} from '../utils/fileWriteTarget.js';
import { fileReadPermission } from '../permissions/file-read.js';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import * as Diff from 'diff';


import { WRITE_FILE_TOOL_NAME, WRITE_FILE_DISPLAY_NAME } from './tool-names.js';
import { getStructuredPatch } from './diff-utils.js';
import type { Config } from '../config/config.js';
import type { ToolUseContext } from './tool-types.js';

import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type FileDiff,
  type FileWriteResult,
  type ToolInvocation,
  type ToolLocation,
  type ToolResult,
} from './tools.js';
import { ToolErrorType } from './tool-error.js';
import { createToolParameterDiagnosticData } from './tool-parameter-diagnostics.js';
import { makeRelative, shortenPath } from '../utils/paths.js';
import { isFsTouchUnsafePath } from '../utils/pathShape.js';
import { isNodeError } from '../utils/errors.js';
import { DEFAULT_DIFF_OPTIONS, getDiffStat } from './diffOptions.js';
import type {
  ModifiableDeclarativeTool,
  ModifyContext,
} from './modifiable-tool.js';
import { CORE_TOOL_SET } from './definitions/coreTools.js';
import { runLogger } from '../utils/runLogger.js';
import { activateConditionalSkillsForPath } from './jit-context.js';
import {
  FileNotTextError,
  notTextWriteRefusal,
  preserveBOM,
  readFileWithMetadata,
  writeTextContent,
  type LineEndingType,
  type NotTextReason,
} from '../utils/fileWriteUtils.js';
import { validateAutoMemoryWriteScope } from '../memory/structured-memory-store.js';
import { resolvePlanModeWritePath } from './plan-mode-memory-write.js';
import { resolvePromptBundleForModel } from '../prompts/bundle-resolver.js';
import { getWriteFileDescription } from './definitions/tool-prompts/write-file.js';

// 【補足】このファイルの役割: モデルが呼ぶ Write ツール（ファイルを丸ごと新規作成・上書きする）の実装。
// 主な安全策:
// - 「既存ファイルは先に Read してから書く」ルール（fileReadState との照合）で、モデルが知らない内容を
//   上書きして消す事故や、読んだ後に外部で変更された内容を巻き戻す事故を防ぐ。
// - 権限確認の前（validateBeforePermission）と実行時（ロック取得後）の 2 回同じ検査をする（TOCTOU 対策）。
// - 書き込みは一時ファイル＋rename のアトミック書き込みで、元の文字コード・改行コード・BOM を保持する。
// - 設定ファイルの妥当性検査、自動メモリの書き込み先スコープ検査、プランモード時の書き込み先の付け替え。
// ツール登録は tools/definitions/coreTools.ts（CORE_TOOL_SET.Write）。基底クラスは tools.ts。
// 確認ダイアログでユーザーが内容を編集する機能は modifiable-tool.ts（getModifyContext）経由。

/**
 * Parameters for the WriteFile tool
 *
 * 日本語
 * WriteFile ツールの引数。
 */
export interface WriteFileToolParams {
  /**
   * The absolute path to the file to write to
   *
   * 日本語
   * 書き込み先ファイルの絶対パス。
   */
  file_path: string;

  /**
   * The content to write to the file
   *
   * 日本語
   * ファイルに書き込む内容（ファイル全体）。
   */
  content: string;

  /**
   * Whether the proposed content was modified by the user.
   *
   * 日本語
   * 提案された内容をユーザーが（確認ダイアログでエディタを開いて）修正したかどうか。
   * 【補足】モデルではなく確認 UI 側が getModifyContext().createUpdatedParams() で設定する。
   */
  modified_by_user?: boolean;

  /**
   * Initially proposed content.
   *
   * 日本語
   * 最初に（AI が）提案した内容。ユーザー修正時に元の提案を残しておくためのもの。
   */
  ai_proposed_content?: string;
}


/**
 * Error message used when a file was modified between validation and execution.
 *
 * 日本語
 * 検証から実行までの間にファイルが変更された場合に使うエラーメッセージ。
 */
export const FILE_UNEXPECTEDLY_MODIFIED_ERROR =
  'File has been modified since it was last read. Read it again before attempting to write it.';

/**
 * Reads the original content of a file for diff display purposes.
 * Also detects encoding and line endings for preservation during write.
 * No LLM content correction — the model's output is written as-is.
 *
 * 日本語
 * 差分表示のために、ファイルの元の内容を読み込む。
 * 書き込み時に保持するため、文字コード（encoding）と改行コード（line endings）も検出する。
 * LLM による内容補正は行わない — モデルの出力をそのまま書き込む。
 * 【補足】戻り値のパターン:
 * - 読めた → originalContent と検出結果（バイナリ等なら notText に理由）
 * - ファイルが無い（ENOENT）→ fileExists: false、新規ファイル扱い（utf8 / LF）
 * - それ以外の読み取り失敗（権限など）→ error に詳細を入れる（呼び出し側で書き込みを中止）
 */
async function readOriginalContent(
  _config: Config,
  filePath: string,
): Promise<{
  originalContent: string;
  fileExists: boolean;
  encoding: BufferEncoding;
  lineEndings: LineEndingType;
  notText?: NotTextReason;
  error?: { message: string; code?: string };
}> {
  try {
    // Use readFileWithMetadata to detect encoding and line endings
    // while reading the file content. This resolves symlinks automatically.
    // readFileWithMetadata を使い、ファイル内容を読むと同時に文字コードと改行コードを検出する。
    // シンボリックリンクは自動的に解決される。
    const meta = readFileWithMetadata(filePath);
    return {
      originalContent: meta.content,
      fileExists: true,
      encoding: meta.encoding,
      lineEndings: meta.lineEndings,
      notText: meta.notText,
    };
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') {
      return {
        originalContent: '',
        fileExists: false,
        encoding: 'utf8',
        lineEndings: 'LF',
      };
    }
    // File exists but could not be read (permissions, etc.)
    // ファイルは存在するが読めなかった（権限など）
    return {
      originalContent: '',
      fileExists: true,
      encoding: 'utf8',
      lineEndings: 'LF',
      error: {
        message: isNodeError(err) ? err.message : String(err),
        code: isNodeError(err) ? err.code : undefined,
      },
    };
  }
}

// 【補足】prepareWrite() の検査を通過したときに、実際の書き込みに必要な情報をまとめたもの。
interface PreparedWrite {
  originalContent: string;
  fileExists: boolean;
  isNewFile: boolean;
  encoding: BufferEncoding;
  lineEndings: LineEndingType;
}

// 【補足】「prepared だけを持つ」か「error だけを持つ」かのどちらかを表すユニオン型。
// `?: never` は「そのプロパティを持ってはいけない」という指定で、両方同時に存在する形を型で禁止する。
// 呼び出し側は `if (result.error)` で分岐すれば、else 側で prepared が必ずあると推論される。
type WritePreparationResult =
  | { prepared: PreparedWrite; error?: never }
  | { prepared?: never; error: ToolResult };

// 【補足】Write ツールの 1 回分の実行を担うクラス。WriteFileTool.createInvocation() から生成される。
class WriteFileToolInvocation extends BaseToolInvocation<
  WriteFileToolParams,
  ToolResult
> {
  // 【補足】実際の書き込み先。プランモード中はプランファイル等への書き込み先に付け替えられることがある
  // （resolvePlanModeWritePath、plan-mode-memory-write.ts）。
  private readonly resolvedPath: string;

  constructor(
    private readonly config: Config,
    params: WriteFileToolParams,
    toolName?: string,
    displayName?: string,
  ) {
    super(params, toolName, displayName);

    this.resolvedPath = resolvePlanModeWritePath(
      this.config,
      this.params.file_path,
    );
    // Keep permission checks, hooks and execution on the same pinned target.
    // 権限確認・hooks・実行がすべて同じ確定済みの書き込み先を対象にするようにする。
    // 【補足】params 自体を書き換えるので、権限ダイアログや PreToolUse hook に見えるパスも付け替え後のものになる。
    this.params.file_path = this.resolvedPath;
  }

  override toolLocations(): ToolLocation[] {
    return [{ path: this.resolvedPath }];
  }

  override getDescription(): string {
    const relativePath = makeRelative(
      this.resolvedPath,
      this.config.getTargetDir(),
    );
    return shortenPath(relativePath);
  }

  /**
   * Performs the non-mutating checks required before a write can proceed.
   * This is called both before permission confirmation and again while the
   * write is being executed so mutable file state is never trusted across the
   * confirmation boundary.
   *
   * 日本語
   * 書き込みを進める前に必要な、（ファイルを変更しない）検査を行う。
   * 権限確認の前と、書き込み実行中の 2 回呼ばれる。確認待ちをまたいで、
   * 変化しうるファイル状態を信用しないようにするため。
   * 【補足】検査の順序:
   * 1. このファイルの読み取り権限（fileReadPermission）。拒否なら書き込みも不可。
   * 2. 元の内容を読み込む（読めない・テキストでない場合はエラー）。
   * 3. 既存ファイルなら「先に Read したか／Read 後に変更されていないか」を fileReadState と照合する。
   * 4. 設定ファイル（settings.json 等）なら書き込み後の内容が妥当か検証する。
   * 5. 自動メモリ（auto memory）の書き込みなら、正しいスコープのディレクトリか検証する。
   */
  private async prepareWrite(
    ctx?: ToolUseContext,
  ): Promise<WritePreparationResult> {
    const permission = await fileReadPermission(
      {
        signal: ctx?.signal ?? new AbortController().signal,
        ...ctx,
        config: this.config,
      },
      this.resolvedPath,
    );
    if (permission.denied) {
      const message = 'Read permission denied for this file.';
      return {
        error: {
          llmContent: message,
          returnDisplay: message,
          error: { message, type: ToolErrorType.FILE_WRITE_FAILURE },
        },
      };
    }

    const { content } = this.params;
    const fileReadState = ctx?.fileReadState ?? this.config.fileReadState;
    const result = await readOriginalContent(this.config, this.resolvedPath);

    if (result.error) {
      const errDetails = result.error;
      const errorMsg = errDetails.code
        ? `Error checking existing file '${this.resolvedPath}': ${errDetails.message} (${errDetails.code})`
        : `Error checking existing file: ${errDetails.message}`;
      return {
        error: {
          llmContent: errorMsg,
          returnDisplay: errorMsg,
          error: {
            message: errorMsg,
            type: ToolErrorType.FILE_WRITE_FAILURE,
          },
        },
      };
    }

    if (result.notText) {
      const message = notTextWriteRefusal(result.notText);
      return {
        error: {
          llmContent: message,
          returnDisplay: message,
          error: { message, type: ToolErrorType.FILE_NOT_TEXT },
        },
      };
    }

    const { originalContent, fileExists, encoding, lineEndings } = result;
    const isNewFile = !fileExists;

    // A full matching baseline can tolerate an mtime-only change.
    // 全文を読んだ記録（ベースライン）と内容が一致していれば、更新時刻（mtime）だけの変化は許容する。
    // 【補足】判定ロジック:
    // - 「Read 記録が無い」「部分的にしか読んでいない」「Read 後に mtime が新しくなった」のいずれかなら要注意。
    // - そのうえで、全文 Read 済みかつ現在の内容が記録と同一なら OK（touch されただけ等）。
    // - Read 記録が無くても、読み取り権限が自動許可（autoAllowed）で .ipynb 以外なら例外的に OK。
    //   【推測】確認なしで読めるファイルなので、未読でも上書きを止める意味が薄いという判断。
    // - それ以外はエラー。未読なら「先に Read して」、読んだ後の変更なら FILE_UNEXPECTEDLY_MODIFIED。
    // モデルはこのエラーを見て Read し直してから再度 Write する。
    if (fileExists) {
      try {
        const lastWriteTime = Math.floor(
          fs.statSync(this.resolvedPath).mtimeMs,
        );
        const lastRead = readBaselineFor(
          fileReadState.get(this.resolvedPath),
          ctx?.resultConsumption,
        );
        if (
          !lastRead ||
          lastRead.isPartialView ||
          lastWriteTime > lastRead.timestamp
        ) {
          const isFullRead = lastRead && isFullFileRead(lastRead);
          // originalContent is CRLF-normalized (readFileWithMetadata returns LF
          // form), which matches readFileState's normalized form.
          // originalContent は CRLF が正規化済み（readFileWithMetadata は LF 形式で返す）なので、
          // readFileState 側の正規化された形式と比較できる。
          if (
            (!isFullRead || !isSameFileContent(lastRead, originalContent)) &&
            !(
              !lastRead &&
              permission.autoAllowed &&
              path.extname(this.resolvedPath).toLowerCase() !== '.ipynb'
            )
          ) {
            const unread = !lastRead || lastRead.isPartialView;
            const message = unread
              ? 'File has not been read yet. Read it first before writing to it.'
              : FILE_UNEXPECTEDLY_MODIFIED_ERROR;
            return {
              error: {
                llmContent: message,
                returnDisplay: message,
                error: {
                  message,
                  type: unread
                    ? ToolErrorType.FILE_WRITE_FAILURE
                    : ToolErrorType.FILE_UNEXPECTEDLY_MODIFIED,
                },
              },
            };
          }
        }
      } catch (error) {
        const message = `Cannot verify file before writing: ${error}`;
        return {
          error: {
            llmContent: message,
            returnDisplay: message,
            error: { message, type: ToolErrorType.FILE_WRITE_FAILURE },
          },
        };
      }
    }

    // For existing files, only block invalid settings if the original was
    // valid, so Write can still be used to repair an already-invalid file.
    // 既存ファイルについては、元の内容が妥当だった場合にだけ不正な設定の書き込みを阻止する。
    // こうすることで、既に壊れているファイルを Write で修復することはできる。
    // 【補足】validateSettingsContent() は設定ファイル以外のパスなら何も返さない（エラーなし）と思われる【推測】。
    const afterError = this.config.validateSettingsContent(
      this.resolvedPath,
      content,
    );
    if (
      afterError &&
      (isNewFile ||
        !this.config.validateSettingsContent(
          this.resolvedPath,
          originalContent,
        ))
    ) {
      return {
        error: {
          llmContent: `Settings validation failed:\n${afterError}`,
          returnDisplay: `Error: Settings validation failed.`,
          error: {
            message: afterError,
            type: ToolErrorType.SETTINGS_VALIDATION_FAILED,
          },
        },
      };
    }

    const scopeError = validateAutoMemoryWriteScope(
      this.resolvedPath,
      content,
      this.config,
    );
    if (scopeError) {
      return {
        error: {
          llmContent: scopeError,
          returnDisplay: `Error: Memory written to the wrong scope directory.`,
          error: {
            message: scopeError,
            type: ToolErrorType.FILE_WRITE_FAILURE,
          },
        },
      };
    }

    return {
      prepared: {
        originalContent,
        fileExists,
        isNewFile,
        encoding,
        lineEndings,
      },
    };
  }

  // 【補足】権限確認ダイアログを出す前の事前検査（ToolInvocation.validateBeforePermission の実装）。
  // 「未読ファイルへの書き込み」などは確認を出すまでもなく失敗させる。
  async validateBeforePermission(
    ctx: ToolUseContext,
  ): Promise<ToolResult | undefined> {
    const result = await this.prepareWrite(ctx);
    return result.error;
  }

  /**
   * Execute logic:
   * 1. Validate path access
   * 2. Second staleness check (close the race window between validation and execution)
   * 3. Read original file content with metadata (encoding, line endings)
   * 4. Ensure parent directory exists
   * 5. Write content via atomic write, preserving encoding and line endings
   * 6. Return structured result for UI (FileDiff) and simple message for LLM
   *
   * 日本語
   * 実行ロジック:
   * 1. パスへのアクセスを検証する
   * 2. 2 回目の鮮度チェック（検証から実行までの間の競合の隙を塞ぐ）
   * 3. 元のファイル内容をメタ情報（文字コード・改行コード）付きで読む
   * 4. 親ディレクトリの存在を保証する
   * 5. 文字コードと改行コードを保ったまま、アトミック書き込みで内容を書き込む
   * 6. UI 向けには構造化結果（FileDiff）を、LLM 向けには簡潔なメッセージを返す
   * 【補足】activateConditionalSkillsForPath() は、書き込むパスに応じて条件付きの skill
   * （特定ディレクトリ用の指示など）を有効化する（jit-context.ts）。
   */
  async execute(abortSignal: AbortSignal): Promise<ToolResult> {
    activateConditionalSkillsForPath(this.config, this.resolvedPath);
    const result = await this._executeInternal({
      signal: abortSignal,
      fileReadState: this.config.fileReadState,
    });
    return result;
  }

  override async executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    activateConditionalSkillsForPath(this.config, this.resolvedPath);
    return this._executeInternal(ctx);
  }

  // 【補足】このメソッドは 2 段階で自分自身を呼ぶ（再帰）:
  // - 1 回目（target なし）: prepareWrite() で検査 → ファイル履歴（巻き戻し用）に記録 →
  //   ファイル単位の書き込みロック（withFileWriteLock）を取り、書き込み先を固定（pin）して 2 回目を呼ぶ。
  // - 2 回目（target あり）: ロック内で prepareWrite() を再実行（他の書き込みと競合していないか再確認）し、
  //   実際に書き込んで結果を組み立てる。
  // ロックにより、同じファイルへの並行書き込み（他のツールやサブエージェント）が直列化される。
  private async _executeInternal(
    ctx?: ToolUseContext,
    target?: ReturnType<typeof pinFileWriteTarget>,
  ): Promise<ToolResult> {
    const preparation = await this.prepareWrite(ctx);
    if (preparation.error) return preparation.error;

    const expectedPath = resolveFileWritePath(this.resolvedPath);
    const { modified_by_user } = this.params;
    const fileReadState = ctx?.fileReadState ?? this.config.fileReadState;
    const { originalContent, fileExists, isNewFile, encoding, lineEndings } =
      preparation.prepared;
    // 【補足】元のファイルに BOM（Byte Order Mark）があれば、新しい内容にも付けて保持する。
    const content = preserveBOM(originalContent, this.params.content);

    try {
      if (!target) {
        if (ctx?.fileHistory && ctx.messageId)
          await ctx.fileHistory.trackEdit(this.resolvedPath, ctx.messageId);
        return await withFileWriteLock(this.resolvedPath, ctx?.signal, () =>
          this._executeInternal(
            ctx,
            pinFileWriteTarget(this.resolvedPath, expectedPath),
          ),
        );
      }

      // Ensure the parent exists while holding the write queue.
      // 書き込みキュー（ロック）を保持したまま、親ディレクトリの存在を保証する。
      const dirName = path.dirname(this.resolvedPath);
      try {
        await fsPromises.access(dirName);
      } catch {
        await fsPromises.mkdir(dirName, { recursive: true });
      }

      // Write content via atomic write (temp file + rename), preserving the
      // original file's encoding and line endings for existing files.
      // For new files, use utf8 encoding with LF line endings.
      // アトミック書き込み（一時ファイルに書いてから rename）で内容を書く。既存ファイルは
      // 元の文字コードと改行コードを保持する。新規ファイルは utf8・LF を使う。
      // 【補足】最後の引数のコールバックは、rename 直前に呼ばれる最終確認。
      // 中断されていないか、書き込み先が差し替わっていないか（recheckBeforeWrite）、
      // ディスク上の内容が検査時の originalContent から変わっていないかを確かめ、変わっていれば例外で中止する。
      await writeTextContent(
        target.ioPath,
        content,
        isNewFile ? 'utf8' : encoding,
        isNewFile ? 'LF' : lineEndings,
        () => {
          ctx?.signal.throwIfAborted();
          target.recheckBeforeWrite();
          if (!fileExists) return;
          const beforeWrite = readFileWithMetadata(this.resolvedPath);
          if (beforeWrite.notText)
            throw new FileNotTextError(beforeWrite.notText);
          if (beforeWrite.content !== originalContent)
            throw new FileWriteContentChangedError(
              FILE_UNEXPECTEDLY_MODIFIED_ERROR,
            );
        },
      );

      // Update file state cache to invalidate stale writes.
      // After writing, record the new content and timestamp so that subsequent
      // write/edit tools can detect if the file was modified externally.
      // 古い前提に基づく書き込みを防ぐため、ファイル状態キャッシュを更新する。
      // 書き込み後に新しい内容とタイムスタンプを記録し、後続の Write/Edit ツールが
      // 外部でファイルが変更されたかを検出できるようにする。
      // 【補足】contentNotInModelContext は「書いた内容をモデルが知らない」ことの印
      // （ユーザーや hook が内容を書き換えた場合）。
      let writtenState: FileState | undefined;
      try {
        const postWriteStat = await fsPromises.stat(this.resolvedPath);
        const fileStateCache = fileReadState;
        fileStateCache.set(this.resolvedPath, {
          content: normalizeFileStateContent(content),
          contentNotInModelContext:
            modified_by_user === true || ctx?.inputModifiedByHook === true,
          timestamp: Math.floor(postWriteStat.mtimeMs),
          offset: undefined,
          limit: undefined,
        });
        writtenState = fileReadState.get(this.resolvedPath);
      } catch {
        fileReadState.delete(this.resolvedPath);
        // Non-fatal: if we can't update the cache, subsequent writes may
        // require an extra read but the write itself succeeded.
        // 致命的ではない: キャッシュを更新できなくても、後続の書き込みで Read が 1 回余分に
        // 必要になるかもしれないだけで、書き込み自体は成功している。
      }

      // Fire FileChanged hook (fire-and-forget, observability only)
      // FileChanged hook を発火する（完了を待たない fire-and-forget。観測目的のみ）
      void this.config
        .getHookSystem()
        ?.fireFileChangedEvent(this.resolvedPath, isNewFile ? 'add' : 'change')
        .catch((err) => runLogger.debug(`FileChanged hook error: ${err}`));
      // Generate diff for display result
      // 表示用の差分（unified diff）を生成する
      const fileName = path.basename(this.resolvedPath);
      const fileDiff = Diff.createPatch(
        fileName,
        isNewFile ? '' : originalContent,
        content,
        'Original',
        'Written',
        DEFAULT_DIFF_OPTIONS,
      );

      const diffStat = getDiffStat(
        fileName,
        isNewFile ? '' : originalContent,
        content,
        content,
      );

      // LLM receives a simple success message, not a diff snippet.
      // LLM には差分の断片ではなく、簡潔な成功メッセージを返す（トークン節約）。
      let llmContent: string;
      if (isNewFile) {
        llmContent = `File created successfully at: ${this.resolvedPath}`;
      } else {
        llmContent = `The file ${this.resolvedPath} has been updated successfully.`;
      }

      // If user modified content, append that info
      // ユーザーが内容を修正した場合は、その旨（と実際に書いた内容）を追記する。
      // 【補足】モデルは自分の提案どおりに書かれたと思い込むため、実際の内容を知らせる必要がある。
      // hook が引数を変えた場合も同様に「読み直して」と伝える。
      if (modified_by_user) {
        llmContent += ` User modified the \`content\` to be: ${content}`;
      }
      if (ctx?.inputModifiedByHook) {
        llmContent +=
          ' A hook modified the write parameters. Read the affected code before relying on its contents.';
      }

      const displayResult: FileDiff = {
        fileDiff,
        fileName,
        filePath: this.resolvedPath,
        originalContent: isNewFile ? null : originalContent,
        newContent: content,
        diffStat,
        isNewFile,
      };
      const toolUseResult: FileWriteResult = {
        type: isNewFile ? 'create' : 'update',
        filePath: this.resolvedPath,
        content,
        structuredPatch: isNewFile
          ? []
          : getStructuredPatch(fileName, originalContent, content, 'Written'),
        originalFile: isNewFile ? null : originalContent,
      };

      // 【補足】withFileWriteFeedback（file-write-feedback.ts）で、書き込み後のフィードバック
      // （診断情報など）を結果に付け足して返す。fileWrite はホスト専用の事実情報（tools.ts の FileWriteFacts）。
      return withFileWriteFeedback(
        {
          llmContent,
          returnDisplay: displayResult,
          toolUseResult,
          fileWrite: {
            filePath: this.resolvedPath,
            workspacePath: this.config.getTargetDir(),
            originalContent: isNewFile ? '' : originalContent,
            proposedContent:
              this.params.modified_by_user &&
              this.params.ai_proposed_content !== undefined
                ? this.params.ai_proposed_content
                : content,
            writtenContent: content,
          },
        },
        fileReadState,
        this.resolvedPath,
        writtenState,
      );
    } catch (error) {
      // 【補足】中断時は例外をそのまま上に投げる（キャンセル処理は実行系に任せる）。
      // それ以外は Node.js のエラーコード（EACCES＝権限なし、ENOSPC＝容量不足、EISDIR＝ディレクトリ）
      // に応じて分かりやすいメッセージとエラー種別に変換し、ToolResult として返す。
      if (ctx?.signal.aborted) throw error;
      let errorMsg: string;
      let errorType =
        error instanceof FileWriteContentChangedError
          ? ToolErrorType.FILE_UNEXPECTEDLY_MODIFIED
          : ToolErrorType.FILE_WRITE_FAILURE;

      if (error instanceof FileNotTextError) {
        errorMsg = error.message;
        errorType = ToolErrorType.FILE_NOT_TEXT;
      } else if (isNodeError(error)) {
        errorMsg = `Error writing to file '${this.resolvedPath}': ${error.message} (${error.code})`;

        if (error.code === 'EACCES') {
          errorMsg = `Permission denied writing to file: ${this.resolvedPath} (${error.code})`;
          errorType = ToolErrorType.PERMISSION_DENIED;
        } else if (error.code === 'ENOSPC') {
          errorMsg = `No space left on device: ${this.resolvedPath} (${error.code})`;
          errorType = ToolErrorType.NO_SPACE_LEFT;
        } else if (error.code === 'EISDIR') {
          errorMsg = `Target is a directory, not a file: ${this.resolvedPath} (${error.code})`;
          errorType = ToolErrorType.TARGET_IS_DIRECTORY;
        }
      } else if (error instanceof Error) {
        errorMsg = `Error writing to file: ${error.message}`;
      } else {
        errorMsg = `Error writing to file: ${String(error)}`;
      }

      return {
        llmContent: errorMsg,
        returnDisplay: errorMsg,
        error: {
          message: errorMsg,
          type: errorType,
        },
      };
    }
  }
}

/**
 * Implementation of the WriteFile tool logic
 *
 * 日本語
 * WriteFile ツールのロジックの実装（ツール定義クラス）。
 * 【補足】ModifiableDeclarativeTool を実装しているので、確認ダイアログで
 * 「エディタで修正（ModifyWithEditor）」を選べる。Kind.Edit なので通常は書き込み前に権限確認が入る。
 */
export class WriteFileTool
  extends BaseDeclarativeTool<WriteFileToolParams, ToolResult>
  implements ModifiableDeclarativeTool<WriteFileToolParams>
{
  static readonly Name = WRITE_FILE_TOOL_NAME;
  // 【補足】CodeMode のスクリプトから呼ばれたときの結果の受け渡し形式（書き込み用の契約）。
  override get programmatic() {
    return writeContract;
  }

  constructor(private readonly config: Config) {
    super(
      WriteFileTool.Name,
      WRITE_FILE_DISPLAY_NAME,
      CORE_TOOL_SET.Write.description!,
      Kind.Edit,
      CORE_TOOL_SET.Write.parametersJsonSchema,
      true,
      false,
    );
  }

  // 【補足】ツール説明文をモデルごとのプロンプトバンドルから生成する（モデルにより最適な説明が異なるため）。
  override getSchema(modelId?: string) {
    return {
      ...CORE_TOOL_SET.Write,
      description: getWriteFileDescription(
        resolvePromptBundleForModel(modelId),
      ),
    };
  }

  // 【補足】content が文字列以外（オブジェクト等）のときは、基底クラスのスキーマ検証より先に
  // 明示的に拒否する。【推測】JSON 等の内容を誤ってオブジェクトで渡されたケースへの対策。
  override validateToolParams(params: WriteFileToolParams): string | null {
    if (params.content !== undefined && typeof params.content !== 'string') {
      return 'params/content must be string';
    }

    return super.validateToolParams(params);
  }

  /**
   * Validates file_path presence and detects directory collisions.
   * Runtime read-state checks run before permission and again during execution.
   *
   * 日本語
   * file_path があるかを検証し、ディレクトリとの衝突を検出する。
   * 実行時の Read 状態の検査は、権限確認の前と実行中にもう一度行う（prepareWrite）。
   */
  protected override validateToolParamValues(
    params: WriteFileToolParams,
  ): string | null {
    const filePath = params.file_path;

    if (!filePath) {
      return `Missing or empty "file_path"`;
    }

    const resolvedPath = resolvePlanModeWritePath(this.config, filePath);

    // SECURITY: not a verdict — an fs-touch avoidance. The checks below call
    // existsSync/statSync, which on a network path performs the SMB/NTLM
    // handshake, and this runs before the permission layer has decided
    // anything. The permission layer denies network writes outright.
    // セキュリティ: これは判定ではなく、ファイルシステムに触れること自体の回避である。
    // 下のチェックは existsSync/statSync を呼ぶが、ネットワークパス（例: Windows の \\server\share）では
    // SMB/NTLM のハンドシェイクが発生してしまう（資格情報ハッシュの漏えいにつながりうる）。
    // しかもこれは権限レイヤーが何も判断する前に実行される。ネットワークへの書き込みは権限レイヤーが一律に拒否する。
    if (isFsTouchUnsafePath(filePath) || isFsTouchUnsafePath(resolvedPath)) {
      return null;
    }

    try {
      if (fs.existsSync(resolvedPath)) {
        const stats = fs.lstatSync(resolvedPath);
        if (stats.isDirectory()) {
          return `Path is a directory, not a file: ${resolvedPath}`;
        }
      }
    } catch (statError: unknown) {
      return `Error accessing path properties for validation: ${resolvedPath}. Reason: ${
        statError instanceof Error ? statError.message : String(statError)
      }`;
    }

    return null;
  }

  // 【補足】validateToolParamValues() のエラーメッセージから分類（presence / path_kind / path_access）を
  // 判定し、精度の高い診断データを返す。該当しなければ基底クラスの汎用診断にフォールバック。
  protected override createCustomParameterValidationDiagnostic(
    params: WriteFileToolParams,
    validationError: string,
  ) {
    let constraintCategory: string | undefined;
    if (validationError === 'Missing or empty "file_path"') {
      constraintCategory = 'presence';
    } else if (validationError.startsWith('Path is a directory, not a file:')) {
      constraintCategory = 'path_kind';
    } else if (
      validationError.startsWith(
        'Error accessing path properties for validation:',
      )
    ) {
      constraintCategory = 'path_access';
    }

    if (constraintCategory) {
      return createToolParameterDiagnosticData('file_precondition', {
        validation_source: 'custom',
        parameter_path: 'params.file_path',
        constraint_category: constraintCategory,
        quality: 'precise',
        validation_phase: 'build',
      });
    }
    return super.createCustomParameterValidationDiagnostic(
      params,
      validationError,
    );
  }

  protected createInvocation(
    params: WriteFileToolParams,
  ): ToolInvocation<WriteFileToolParams, ToolResult> {
    return new WriteFileToolInvocation(
      this.config,
      params,
      this.name,
      this.displayName,
    );
  }

  // 【補足】ファイル書き込みは他のツールと並列に走らせない（排他実行）。
  override isConcurrencySafe(_input?: WriteFileToolParams): boolean {
    return false;
  }

  // 【補足】既存内容を丸ごと上書きしうるので破壊的操作として扱う。
  override isDestructive(_input?: WriteFileToolParams): boolean {
    return true;
  }

  // === Permission Pipeline methods ===
  // === 権限パイプライン用のメソッド ===

  /**
   * No LLM content correction. Proposed content is the raw
   * model output; current content is read directly from disk.
   *
   * 日本語
   * LLM による内容補正は行わない。提案内容はモデルの生の出力で、現在の内容はディスクから直接読む。
   * 【補足】確認ダイアログで「エディタで修正」を選んだときに使われる。現在の内容と提案内容を
   * エディタで差分表示し、ユーザーが編集した結果を createUpdatedParams() で新しい引数にする
   * （content を編集後の内容に、ai_proposed_content に元の提案を、modified_by_user を true に）。
   */
  getModifyContext(
    _abortSignal: AbortSignal,
  ): ModifyContext<WriteFileToolParams> {
    return {
      getFilePath: (params: WriteFileToolParams) => params.file_path,
      getCurrentContent: async (params: WriteFileToolParams) => {
        const result = await readOriginalContent(this.config, params.file_path);
        return result.originalContent;
      },
      getProposedContent: async (params: WriteFileToolParams) =>
        // No LLM correction, return raw content as-is
        // LLM による補正はせず、生の内容をそのまま返す
        params.content,
      createUpdatedParams: (
        _oldContent: string,
        modifiedProposedContent: string,
        originalParams: WriteFileToolParams,
      ) => {
        const content = originalParams.content;
        return {
          ...originalParams,
          ai_proposed_content: content,
          content: modifiedProposedContent,
          modified_by_user: true,
        };
      },
    };
  }
}
