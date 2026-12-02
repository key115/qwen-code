/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: LLM が呼び出す Edit ツール（ファイル内の文字列置換・新規作成）の定義。
// old_string を new_string に置き換える。old_string が空でファイルが存在しなければ新規作成になる。
// 主な構成:
//  - applyReplacement(): 置換の純粋関数（ModifyContext のプレビューでも再利用）
//  - EditToolInvocation.calculateEdit(): 現在の内容を読み、事前 Read の強制（prior-read enforcement）、
//    文字列の正規化（空白・引用符などの曖昧一致）、一致件数の検証、チームメモリの秘密情報チェックを行い結果を計算
//  - getConfirmationDetails(): 差分（diff）付きの確認ダイアログ / execute(): 鮮度の最終確認後に書き込み
//  - EditTool: ツール宣言、引数検証、自動分類器（auto mode）向けの入力、IDE 等で修正して承認する ModifyContext
// 事前 Read の強制は packages/core/src/tools/priorReadEnforcement.ts の checkPriorRead() で、
// 「モデルが読んでいない/読んだ後に変更されたファイル」への書き込みを防ぐ（TOCTOU 対策で複数回確認する）。
// 登録元: packages/core/src/config/config.ts。読み取り権限判定に packages/core/src/tools/file-read-permission.ts を使う。

import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  FileDiff,
  ToolCallConfirmationDetails,
  ToolEditConfirmationDetails,
  ToolInvocation,
  ToolLocation,
  ToolResult,
} from './tools.js';
import type { PermissionDecision } from '../permissions/types.js';
import { BaseDeclarativeTool, Kind, ToolConfirmationOutcome } from './tools.js';
import { ToolErrorType } from './tool-error.js';
import { makeRelative, shortenPath, unescapePath } from '../utils/paths.js';
import { getErrorMessage, isNodeError } from '../utils/errors.js';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import {
  captureRuntimeFileVersion,
  writeRuntimeFile,
} from '../sandbox/runtime-file.js';
import {
  getSandboxFileVersion,
  type SandboxFileVersion,
} from '../sandbox/file-version.js';
import {
  getAutoMemoryRoot,
  isAnyAutoMemPath,
  isTeamAutoMemPath,
  type ProjectMemoryOwner,
} from '../memory/paths.js';
import {
  commitProjectMemoryWrite,
  getProjectMemoryWriteRoot,
  projectMemoryIndexWriteError,
} from '../memory/project-write.js';
import {
  checkTeamMemorySecrets,
  checkWorkspaceTeamMemorySecrets,
} from '../memory/team-memory-secret-guard.js';
import {
  FileEncoding,
  needsUtf8Bom,
  detectLineEnding,
  ensureCrlfLineEndings,
  encodeTextFileContentAsync,
} from '../services/fileSystemService.js';
import type {
  LineEnding,
  TextFileObservation,
  TextFileMutation,
} from '../services/fileSystemService.js';
import type { Stats } from 'node:fs';
import { createPatchSmart, getDiffStat } from './diffOptions.js';
import {
  checkPriorRead,
  StructuredToolError,
  type PriorReadFailure,
  type StaleFileSnapshot,
} from './priorReadEnforcement.js';
import { getFileReadDefaultPermission } from './file-read-permission.js';
import {
  buildPermissionCheckContext,
  evaluatePermissionRules,
} from '../core/permission-helpers.js';
import { ReadFileTool } from './read-file.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import { logFileOperation } from '../telemetry/loggers.js';
import { FileOperationEvent } from '../telemetry/types.js';
import { FileOperation } from '../telemetry/metrics.js';
import {
  getSpecificMimeType,
  fileExists as isFilefileExists,
} from '../utils/fileUtils.js';
import { getLanguageFromFilePath } from '../utils/language-detection.js';
import type {
  ModifiableDeclarativeTool,
  ModifyContext,
} from './modifiable-tool.js';
import { CommitAttributionService } from '../services/commitAttribution.js';
import { safeLiteralReplace } from '../utils/textUtils.js';
import {
  countOccurrences,
  extractEditSnippet,
  findLineBasedMatchOffsets,
  maybeAugmentOldStringForDeletion,
  normalizeEditStrings,
} from '../utils/editHelper.js';
import {
  buildWorkspaceArtifactCandidate,
  formatRecordArtifactReminder,
} from './artifact/workspace-auto-record.js';
import { backgroundFixHolding } from './autofix-pr-grants.js';
import { getCurrentAgentId } from '../agents/runtime/agent-context.js';

const debugLogger = createDebugLogger('EDIT_PRIOR_READ');

// 【補足】置換後の内容を返す純粋関数。
//  - isNewFile なら new_string がそのまま新しい内容になる
//  - matchOffsets（行単位の曖昧一致で求めた一致位置）があれば、その位置だけを順に置き換える
//  - それ以外は safeLiteralReplace でリテラル置換（String.replace の `$&` などの特殊置換パターンを無効化）
// 呼び出し元: calculateEdit()（実行時）と EditTool.getModifyContext().getProposedContent()（修正用プレビュー）。
export function applyReplacement(
  currentContent: string | null,
  oldString: string,
  newString: string,
  isNewFile: boolean,
  matchOffsets?: readonly number[],
): string {
  if (isNewFile) {
    return newString;
  }
  if (currentContent === null) {
    // Should not happen if not a new file, but defensively return empty or newString if oldString is also empty （新規ファイルでなければ起こらないはずだが、防御的に、old_string も空なら new_string、そうでなければ空文字を返す）
    return oldString === '' ? newString : '';
  }
  // If oldString is empty and it's not a new file, do not modify the content.
  // old_string が空で新規ファイルでもない場合は、内容を変更しない。
  if (oldString === '' && !isNewFile) {
    return currentContent;
  }

  if (matchOffsets !== undefined) {
    const pieces: string[] = [];
    let cursor = 0;
    for (const offset of matchOffsets) {
      pieces.push(currentContent.slice(cursor, offset), newString);
      cursor = offset + oldString.length;
    }
    pieces.push(currentContent.slice(cursor));
    return pieces.join('');
  }

  // Use intelligent replacement that handles $ sequences safely
  // `$` を含む置換パターンを安全に扱う賢い置換を使う
  return safeLiteralReplace(currentContent, oldString, newString);
}

/**
 * Parameters for the Edit tool
 * （Edit ツールの引数）
 * 【補足】LLM が渡す JSON 引数。modified_by_user / ai_proposed_content はユーザーが確認時に内容を修正した場合に
 * createUpdatedParams() が設定する内部用の項目で、ツールのスキーマには含まれない。
 */
export interface EditToolParams {
  /**
   * The absolute path to the file to modify
   * （変更するファイルの絶対パス）
   */
  file_path: string;

  /**
   * The text to replace
   * （置き換え対象のテキスト）
   */
  old_string: string;

  /**
   * The text to replace it with
   * （置き換え後のテキスト）
   */
  new_string: string;

  /**
   * Replace every occurrence of old_string instead of requiring a unique match.
   * （一意の一致を要求する代わりに、old_string のすべての出現箇所を置き換える）
   */
  replace_all?: boolean;

  /**
   * Whether the edit was modified manually by the user.
   * （ユーザーが手動で編集内容を修正したかどうか）
   */
  modified_by_user?: boolean;

  /**
   * Initially proposed content.
   * （AI が最初に提案した内容）
   */
  ai_proposed_content?: string;

  /**
   * When false, do not create a session artifact for this edit. An artifact
   * the session already has for this path is still refreshed.
   * （false の場合、この編集でセッションの成果物（artifact）を作成しない。ただし、このパスについて
   * セッションが既に持っている成果物は更新される）
   */
  record_as_artifact?: boolean;
}

// 【補足】calculateEdit() の計算結果。書き込み前の現在内容・置換後内容・一致件数・エラー、
// 元ファイルのエンコーディング/BOM/改行コード（書き込み時に保持するため）、
// サンドボックス/プロジェクトメモリ書き込み用の情報、古い Read からの回復（stale recovery）の状態を持つ。
interface CalculatedEdit {
  sandboxFileVersion?: SandboxFileVersion | null;
  projectMemoryRoot?: string;
  owner?: ProjectMemoryOwner;
  currentContent: string | null;
  newContent: string;
  occurrences: number;
  error?: { display: string; raw: string; type: ToolErrorType };
  isNewFile: boolean;
  /** Detected encoding of the existing file (e.g. 'utf-8', 'gbk') （既存ファイルで検出したエンコーディング） */
  encoding: string;
  /** Whether the existing file has a UTF-8 BOM （既存ファイルに UTF-8 の BOM があるか） */
  bom: boolean;
  /** Original line ending style of the existing file （既存ファイルの元の改行スタイル） */
  lineEnding: LineEnding;
  recoveredFromStale?: boolean;
  staleSnapshot?: StaleFileSnapshot;
}

// 【補足】1 回分の Edit 呼び出し。BaseToolInvocation を継承せず ToolInvocation インターフェースを直接実装している。
// confirmationCompleted / confirmedStaleSnapshot: 確認ダイアログで承認した時点の「古い Read からの回復」状態を記録し、
// 実行時に同じ前提（同じスナップショット）であることを確認するために使う。
class EditToolInvocation implements ToolInvocation<EditToolParams, ToolResult> {
  private confirmationCompleted = false;
  private confirmedStaleSnapshot?: StaleFileSnapshot;

  constructor(
    private readonly config: Config,
    public params: EditToolParams,
  ) {}

  // 【補足】「最後の Read 以降にファイルが変更された」場合に、確認なしで現在の内容を読み直して回復してよいかを判定する。
  // そのファイルを read_file で確認なしに読める（既定権限が 'allow' で、権限ルールでも 'allow' かつ強制 ask でない）
  // 場合だけ true。.qwenignore 対象やワークスペース外のファイルでは回復を試みない（読む権限の迂回を防ぐため）。
  private async canAutoReadFileForStaleRecovery(
    filePath: string,
  ): Promise<boolean> {
    if (this.config.getFileSystemService().textFileIo) {
      return false;
    }
    if (this.config.getFileService?.()?.shouldQwenIgnoreFile?.(filePath)) {
      return false;
    }
    const defaultPermission = getFileReadDefaultPermission(
      this.config,
      filePath,
    );
    if (defaultPermission !== 'allow') {
      return false;
    }
    const pm = this.config.getPermissionManager?.();
    if (!pm) {
      return true;
    }
    const pmCtx = buildPermissionCheckContext(
      ToolNames.READ_FILE,
      { file_path: filePath },
      this.config.getTargetDir(),
    );
    const { finalPermission, pmForcedAsk } = await evaluatePermissionRules(
      pm,
      defaultPermission,
      pmCtx,
    );
    return finalPermission === 'allow' && !pmForcedAsk;
  }

  toolLocations(): ToolLocation[] {
    return [{ path: this.params.file_path }];
  }

  /**
   * Calculates the potential outcome of an edit operation.
   * @param params Parameters for the edit operation
   * @returns An object describing the potential edit outcome
   * @throws File system errors if reading the file fails unexpectedly (e.g., permissions)
   *
   * 日本語
   * 編集操作の結果（になるはずのもの）を計算する。
   * @param params の訳: 編集操作の引数
   * @returns の訳: 編集結果を表すオブジェクト
   * @throws の訳: ファイル読み込みが予期せず失敗した場合のファイルシステムエラー（例: 権限）
   * 【補足】引数 original は textFileIo（スコープ付きファイル I/O）利用時に、既に観測済みのファイル内容。
   */
  private async calculateEdit(
    params: EditToolParams,
    original?: TextFileObservation,
    signal?: AbortSignal,
  ): Promise<CalculatedEdit> {
    // 【補足】プロジェクトメモリ配下への書き込みなら専用の書き込みルートを使う（textFileIo やシェルのサンドボックス
    // 利用時は対象外）。sandboxFileVersion は書き込み時に「準備時点から変更されていないか」を確認するための版情報。
    const owner = this.config.getProjectMemoryOwner?.();
    const projectMemoryRoot =
      this.config.getFileSystemService().textFileIo ||
      this.config.getShellExecutionSandbox?.()
        ? undefined
        : getProjectMemoryWriteRoot(
            getAutoMemoryRoot(this.config.getProjectRoot(), owner),
            params.file_path,
          );
    const sandboxFileVersion = projectMemoryRoot
      ? getSandboxFileVersion(params.file_path)
      : captureRuntimeFileVersion(this.config, params.file_path);
    const observation =
      original ??
      (await this.config
        .getFileSystemService()
        .textFileIo?.inspect(params.file_path, signal));
    const replaceAll = params.replace_all ?? false;
    let currentContent: string | null = null;
    let fileExists = observation
      ? observation.kind === 'file'
      : await isFilefileExists(params.file_path);
    let isNewFile = false;
    let finalNewString = params.new_string;
    let finalOldString = params.old_string;
    let occurrences = 0;
    let error:
      | { display: string; raw: string; type: ToolErrorType }
      | undefined = undefined;
    let useBOM = false;
    let detectedEncoding = 'utf-8';
    let detectedLineEnding: LineEnding = 'lf';
    let recoveredFromStale = false;
    let staleSnapshot: StaleFileSnapshot | undefined;
    let staleRejection: PriorReadFailure | undefined;
    // Prior-read enforcement runs before any content is read so that
    // the read pipeline below (and the content-derived error codes
    // it can produce — NO_OCCURRENCE_FOUND, EXPECTED_OCCURRENCE_MISMATCH,
    // NO_CHANGE) cannot be used as a read-less content oracle on a
    // file the model has never legitimately Read.
    //
    // Run unconditionally (not gated on `fileExists`): checkPriorRead
    // re-stats so a file that sprang into existence between
    // isFilefileExists() and here — the same TOCTOU window WriteFile
    // had — is now caught. ENOENT (genuinely absent) returns ok:true
    // and falls through to the new-file path; an existing file that
    // appeared in the race window is rejected as unread.
    //
    // 日本語
    // 事前 Read の強制は、内容を読む前に実行する。こうすることで、下の読み込み処理（とそれが生み出し得る
    // 内容由来のエラーコード — NO_OCCURRENCE_FOUND, EXPECTED_OCCURRENCE_MISMATCH, NO_CHANGE）を、
    // モデルが正当に Read していないファイルの内容を Read なしで探る手段（オラクル）として使えないようにする。
    //
    // 無条件に実行する（`fileExists` で条件分けしない）: checkPriorRead は stat し直すので、
    // isFilefileExists() からここまでの間に出現したファイル — WriteFile にもあったのと同じ TOCTOU
    // （確認と使用の間の競合）の窓 — も捕捉できる。ENOENT（本当に存在しない）は ok:true を返して新規作成の
    // 処理に進み、競合の窓で出現した既存ファイルは未読として拒否される。
    if (!this.config.getFileReadCacheDisabled()) {
      // 【補足】古い Read からの回復を試みてよい条件: replace_all でない・old_string が空でない・
      // 実際に変更がある・（承認済みなら）承認時にも回復状態だった・確認なしで読み直せるファイルである。
      const canAttemptStaleRecovery =
        !replaceAll &&
        params.old_string !== '' &&
        params.old_string !== params.new_string &&
        !(this.confirmationCompleted && !this.confirmedStaleSnapshot) &&
        (await this.canAutoReadFileForStaleRecovery(params.file_path));
      const decision = await checkPriorRead(
        this.config.getFileReadCache(),
        params.file_path,
        'editing',
        {
          allowStaleRecovery: canAttemptStaleRecovery,
          ...(this.confirmationCompleted && this.confirmedStaleSnapshot
            ? { expectedStaleSnapshot: this.confirmedStaleSnapshot }
            : {}),
        },
      );
      if (!decision.ok) {
        return {
          currentContent: null,
          newContent: '',
          occurrences: 0,
          error: {
            display: decision.displayMessage,
            raw: decision.rawMessage,
            type: decision.type,
          },
          isNewFile: false,
          encoding: 'utf-8',
          bom: false,
          lineEnding: 'lf',
        };
      }
      if (decision.recoveredFromStale) {
        recoveredFromStale = true;
        staleSnapshot = decision.staleSnapshot;
        staleRejection = decision.staleRejection;
      }
    }
    if (fileExists) {
      try {
        const fileInfo =
          observation?.kind === 'file'
            ? observation.response
            : await this.config
                .getFileSystemService()
                .readTextFile({ path: params.file_path });
        if (fileInfo._meta?.bom !== undefined) {
          useBOM = fileInfo._meta.bom;
        } else {
          useBOM =
            fileInfo.content.length > 0 &&
            fileInfo.content.codePointAt(0) === 0xfeff;
        }
        detectedEncoding = fileInfo._meta?.encoding || 'utf-8';
        // Detect original line ending style before normalizing
        // 正規化する前に元の改行スタイルを検出する
        detectedLineEnding = detectLineEnding(fileInfo.content);
        // Normalize line endings to LF for consistent processing.
        // 一貫した処理のため、改行を LF に正規化する。
        currentContent = fileInfo.content.replace(/\r\n/g, '\n');
        fileExists = true;
        // Encoding and BOM are returned from the same I/O pass, avoiding redundant reads.
        // エンコーディングと BOM は同じ I/O で返されるので、余分な読み込みを避けられる。
      } catch (err: unknown) {
        if (!isNodeError(err) || err.code !== 'ENOENT') {
          // Rethrow unexpected FS errors (permissions, etc.)
          // 想定外のファイルシステムエラー（権限など）は投げ直す
          throw err;
        }
        fileExists = false;
      }
    }

    // Post-read freshness re-check. The pre-read checkPriorRead above
    // and readTextFile are two separate syscalls; if the file is
    // modified between them, currentContent reflects post-write bytes
    // the model never saw and any edit applied to it would still be
    // a stale-write. Re-running checkPriorRead here closes the TOCTOU
    // window: a stale state now (mtime/size drifted) means we read
    // bytes the cache no longer trusts, and we reject before
    // returning a CalculatedEdit that the call sites would honour.
    //
    // 日本語
    // 読み込み後の鮮度の再確認。上の読み込み前の checkPriorRead と readTextFile は別々のシステムコールなので、
    // その間にファイルが変更されると、currentContent はモデルが見ていない書き込み後のバイト列を反映し、
    // それに適用した編集は依然として古い前提での書き込み（stale-write）になる。ここで checkPriorRead を
    // 再実行することで TOCTOU の窓を閉じる: この時点で古い状態（mtime/サイズがずれた）なら、キャッシュが
    // もう信頼しないバイト列を読んだことになるので、呼び出し側が採用してしまう CalculatedEdit を返す前に拒否する。
    if (fileExists && !this.config.getFileReadCacheDisabled()) {
      const postDecision = await checkPriorRead(
        this.config.getFileReadCache(),
        params.file_path,
        'editing',
        {
          expectExisting: true,
          ...(recoveredFromStale && staleSnapshot
            ? { expectedStaleSnapshot: staleSnapshot }
            : {}),
        },
      );
      if (!postDecision.ok) {
        // Forensic trail for post-read TOCTOU rejections. These are
        // rare ("file changed between stat and read") and the model
        // self-heals by re-reading, so without a debug record an
        // operator investigating "why did this Edit fail once?" has
        // nothing to grep.
        //
        // 日本語
        // 読み込み後の TOCTOU による拒否を追跡するための記録。これは稀（「stat と read の間にファイルが変わった」）で、
        // モデルは読み直して自己回復するので、デバッグ記録がないと「なぜこの Edit は一度失敗したのか」を
        // 調べる運用者が grep する手がかりがない。
        debugLogger.warn('post-read TOCTOU rejection', {
          path: params.file_path,
          reason: postDecision.type,
        });
        return {
          currentContent: null,
          newContent: '',
          occurrences: 0,
          error: {
            display: postDecision.displayMessage,
            raw: postDecision.rawMessage,
            type: postDecision.type,
          },
          isNewFile: false,
          encoding: 'utf-8',
          bom: false,
          lineEnding: 'lf',
        };
      }
    }

    let matchOffsets: number[] | undefined;
    let lineBasedMatch = false;
    if (recoveredFromStale) {
      // Stale recovery permits exact literal unique matching only — do not
      // apply fuzzy whitespace, curly-quote, or Unicode escape normalization.
      // 古い Read からの回復では、完全一致のリテラルかつ一意の一致だけを許可する — 空白の曖昧一致、
      // カーリークォート（“ ” などの装飾引用符）、Unicode エスケープの正規化は適用しない。
      finalOldString = finalOldString.replace(/\r\n/g, '\n');
      finalNewString = finalNewString.replace(/\r\n/g, '\n');
    } else {
      // 【補足】通常時は、モデルの old_string/new_string をファイル内容に合わせて正規化する
      // （空白やインデントの違い、装飾引用符などを吸収。必要なら行単位の一致 lineBasedMatch を使う）。
      // 実装は packages/core/src/utils/editHelper.ts。
      const normalizedStrings = normalizeEditStrings(
        currentContent,
        finalOldString,
        finalNewString,
      );
      finalOldString = normalizedStrings.oldString;
      finalNewString = normalizedStrings.newString;
      lineBasedMatch = Boolean(normalizedStrings.lineBasedMatch);
    }

    // 【補足】ここから一致件数とエラーの判定。主なケース:
    //  - old_string が空 + ファイルなし → 新規作成
    //  - ファイルなし → FILE_NOT_FOUND（回復中なら元の stale エラー）
    //  - ファイルあり → 一致件数を数え、0 件 / 複数件（replace_all でない）/ 変更なし / 既存ファイルの作成 をエラーにする
    if (finalOldString === '' && !fileExists) {
      // Creating a new file （新規ファイルを作成する）
      isNewFile = true;
    } else if (!fileExists) {
      if (recoveredFromStale && staleRejection) {
        error = {
          display: staleRejection.displayMessage,
          raw: staleRejection.rawMessage,
          type: staleRejection.type,
        };
      } else {
        // Trying to edit a nonexistent file (and old_string is not empty) （存在しないファイルを編集しようとしている（かつ old_string が空でない））
        error = {
          display: `File not found. Cannot apply edit. Use an empty old_string to create a new file.`,
          raw: `File not found: ${params.file_path}`,
          type: ToolErrorType.FILE_NOT_FOUND,
        };
      }
    } else if (currentContent !== null) {
      if (recoveredFromStale) {
        const rawOccurrences = countOccurrences(currentContent, finalOldString);
        if (rawOccurrences === 1) {
          // 【補足】削除（new_string が空）の場合に、末尾の改行も含めて消すよう old_string を補う補助処理。
          finalOldString = maybeAugmentOldStringForDeletion(
            currentContent,
            finalOldString,
            finalNewString,
            false,
          );
          occurrences = countOccurrences(currentContent, finalOldString);
        } else {
          occurrences = 0;
        }
      } else {
        finalOldString = maybeAugmentOldStringForDeletion(
          currentContent,
          finalOldString,
          finalNewString,
          lineBasedMatch,
        );

        if (lineBasedMatch) {
          matchOffsets = findLineBasedMatchOffsets(
            currentContent,
            finalOldString,
          );
        }
        occurrences =
          matchOffsets?.length ??
          countOccurrences(currentContent, finalOldString);
      }
      if (
        recoveredFromStale &&
        staleRejection &&
        (occurrences !== 1 || finalOldString === finalNewString)
      ) {
        error = {
          display: staleRejection.displayMessage,
          raw: staleRejection.rawMessage,
          type: staleRejection.type,
        };
      } else if (params.old_string === '') {
        // Error: Trying to create a file that already exists （エラー: 既に存在するファイルを作成しようとしている）
        error = {
          display: `Failed to edit. Attempted to create a file that already exists.`,
          raw: `File already exists, cannot create: ${params.file_path}`,
          type: ToolErrorType.ATTEMPT_TO_CREATE_EXISTING_FILE,
        };
      } else if (occurrences === 0) {
        error = {
          display: `Failed to edit, could not find the string to replace.`,
          raw: `Failed to edit, 0 occurrences found for old_string in ${params.file_path}. No edits made. The exact text in old_string was not found. Ensure you're not escaping content incorrectly and check whitespace, indentation, and context. Use ${ReadFileTool.Name} tool to verify.`,
          type: ToolErrorType.EDIT_NO_OCCURRENCE_FOUND,
        };
      } else if (!replaceAll && occurrences > 1) {
        error = {
          display: `Failed to edit because the text matches multiple locations. Provide more context or set replace_all to true.`,
          raw: `Failed to edit. Found ${occurrences} occurrences for old_string in ${params.file_path} but replace_all was not enabled.`,
          type: ToolErrorType.EDIT_EXPECTED_OCCURRENCE_MISMATCH,
        };
      } else if (finalOldString === finalNewString) {
        error = {
          display: `No changes to apply. The old_string and new_string are identical.`,
          raw: `No changes to apply. The old_string and new_string are identical in file: ${params.file_path}`,
          type: ToolErrorType.EDIT_NO_CHANGE,
        };
      }
    } else {
      // Should not happen if fileExists and no exception was thrown, but defensively: （fileExists で例外も出ていなければ起こらないはずだが、防御的に:）
      error = {
        display: `Failed to read content of file.`,
        raw: `Failed to read content of existing file: ${params.file_path}`,
        type: ToolErrorType.READ_CONTENT_FAILURE,
      };
    }

    const newContent = !error
      ? applyReplacement(
          currentContent,
          finalOldString,
          finalNewString,
          isNewFile,
          matchOffsets,
        )
      : (currentContent ?? '');

    if (!error && fileExists && currentContent === newContent) {
      error = {
        display:
          'No changes to apply. The new content is identical to the current content.',
        raw: `No changes to apply. The new content is identical to the current content in file: ${params.file_path}`,
        type: ToolErrorType.EDIT_NO_CHANGE,
      };
    }

    // Scan the full resulting content, not just new_string, so a secret split
    // across multiple edits (each fragment alone undetectable) is still caught.
    // new_string だけでなく結果の内容全体を検査する。こうすると、複数の編集に分割された秘密情報
    // （断片ごとには検出できない）も捕捉できる。
    // 【補足】チームメモリ（リポジトリにコミットされ共有されるメモリ）に API キー等の秘密情報を書き込ませないためのガード。
    if (!error) {
      const teamMemoryError = (
        this.config.getFileSystemService().textFileIo
          ? checkWorkspaceTeamMemorySecrets
          : checkTeamMemorySecrets
      )(params.file_path, newContent, this.config.getProjectRoot());
      if (teamMemoryError) {
        // If the secret is already in the on-disk file, this edit can't clear it
        // — tell the user to remove the committed secret, not just retry.
        // 秘密情報が既にディスク上のファイルにある場合、この編集では消せない
        // — 再試行するだけでなく、コミット済みの秘密情報を削除するようユーザーに伝える。
        const preExisting =
          currentContent !== null &&
          (this.config.getFileSystemService().textFileIo
            ? checkWorkspaceTeamMemorySecrets
            : checkTeamMemorySecrets)(
            params.file_path,
            currentContent,
            this.config.getProjectRoot(),
          ) !== null;
        const message = preExisting
          ? `${teamMemoryError} Note: the secret already exists in the current file content, so removing it from your edit alone is not enough — delete the committed secret from the file.`
          : teamMemoryError;
        error = {
          display: message,
          raw: message,
          type: ToolErrorType.INVALID_TOOL_PARAMS,
        };
      }
    }

    return {
      currentContent,
      newContent,
      sandboxFileVersion,
      projectMemoryRoot,
      owner,
      occurrences,
      error,
      isNewFile,
      bom: useBOM,
      encoding: detectedEncoding,
      lineEnding: detectedLineEnding,
      recoveredFromStale,
      staleSnapshot,
    };
  }

  /**
   * A write into the worktree of a fix of /autofix-pr running in the
   * background, by anyone but its own agent, is the user's to approve: that
   * agent builds and runs what is there without asking.
   *
   * 日本語
   * バックグラウンドで実行中の /autofix-pr の修正用 worktree への、その修正エージェント以外による書き込みは、
   * ユーザーの承認が必要: そのエージェントはそこにあるものを確認なしにビルド・実行するため。
   * 【補足】true を返すと権限フローが強制的に確認を求める（YOLO などでも自動承認されない）。
   */
  requiresUserInteraction(): boolean {
    return (
      // As written: resolved as the kernel will. （書かれたとおりのパスで: カーネルが解決するのと同じように解決される）
      backgroundFixHolding(this.params.file_path, getCurrentAgentId()) !==
      undefined
    );
  }

  /**
   * Edit operations always need user confirmation, except for the private
   * managed auto-memory files (user/project) which are written autonomously.
   * Team memory is shared and committed to the repo, so it is NOT auto-allowed
   * like the private tiers — edits default to 'ask'. (In AUTO_EDIT/YOLO the user
   * has globally opted into auto-approval; team writes still surface in the git
   * diff for review before commit.)
   *
   * 日本語
   * 編集操作は常にユーザー確認が必要。ただし、自律的に書き込まれる非公開の管理対象自動メモリファイル
   * （ユーザー/プロジェクト）は例外。チームメモリは共有されリポジトリにコミットされるので、非公開の層のようには
   * 自動許可しない — 編集は既定で 'ask'。（AUTO_EDIT/YOLO ではユーザーが全体として自動承認を選んでいる。
   * チームへの書き込みはコミット前に git の差分でレビューできる。）
   * 【補足】textFileIo（実行環境側のスコープ付き I/O）を使う場合は常に 'ask'。
   */
  async getDefaultPermission(): Promise<PermissionDecision> {
    if (this.config.getFileSystemService().textFileIo) return 'ask';
    const projectRoot = this.config.getProjectRoot();
    const filePath = path.resolve(this.params.file_path);
    if (isTeamAutoMemPath(filePath, projectRoot)) {
      return 'ask';
    }
    if (
      isAnyAutoMemPath(
        filePath,
        projectRoot,
        this.config.getProjectMemoryOwner?.(),
      )
    ) {
      return 'allow';
    }
    return 'ask';
  }

  /**
   * Constructs the edit diff confirmation details.
   * （編集の差分を表示する確認ダイアログの内容を組み立てる）
   * 【補足】calculateEdit() を実行し、エラーがあれば例外（StructuredToolError）にしてスケジューラ経由でモデルに返す。
   * 成功時は承認状態を記録し、unified diff を作る。「常に許可」を選ぶと承認モードを AUTO_EDIT にする。
   */
  async getConfirmationDetails(
    abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    let editData: CalculatedEdit;
    try {
      editData = await this.calculateEdit(this.params, undefined, abortSignal);
    } catch (error) {
      if (abortSignal.aborted) {
        throw error;
      }
      const errorMsg =
        isNodeError(error) && error.code === 'EISDIR'
          ? `Target is a directory, not a file: ${this.params.file_path} (${error.code})`
          : getErrorMessage(error);
      throw new Error(`Error preparing edit: ${errorMsg}`);
    }

    if (editData.error) {
      // Use the full `raw` message, not the short `display` form:
      // the scheduler propagates `error.message` straight into the
      // model-facing tool response. `raw` carries the remediation
      // detail (file path, stale-vs-unread distinction, "without
      // offset / limit / pages" hint) that `execute()` already
      // surfaces — confirmation-required flows should not lose it.
      //
      // 日本語
      // 短い `display` ではなく完全な `raw` メッセージを使う: スケジューラは `error.message` をそのまま
      // モデル向けのツール応答に流す。`raw` には対処のための詳細（ファイルパス、古い Read と未読の区別、
      // 「offset / limit / pages なしで」という助言）が含まれ、`execute()` も既にそれを提示している
      // — 確認が必要なフローでそれを失うべきではない。
      throw new StructuredToolError(editData.error.raw, editData.error.type);
    }

    this.confirmationCompleted = true;
    this.confirmedStaleSnapshot = editData.staleSnapshot;

    const fileName = path.basename(this.params.file_path);
    const fileDiff = createPatchSmart(
      fileName,
      editData.currentContent ?? '',
      editData.newContent,
      'Current',
      'Proposed',
    );
    const confirmationDetails: ToolEditConfirmationDetails = {
      type: 'edit',
      title: `Confirm Edit: ${shortenPath(makeRelative(this.params.file_path, this.config.getTargetDir()))}`,
      fileName,
      filePath: this.params.file_path,
      fileDiff,
      originalContent: editData.currentContent,
      newContent: editData.newContent,
      ...(editData.recoveredFromStale
        ? {
            warnings: [
              'The file changed since the last Read. Review the current diff before approving.',
            ],
          }
        : {}),
      onConfirm: async (outcome: ToolConfirmationOutcome) => {
        if (outcome === ToolConfirmationOutcome.ProceedAlways) {
          this.config.setApprovalMode(ApprovalMode.AUTO_EDIT);
        }
      },
    };
    return confirmationDetails;
  }

  // 【補足】UI に表示する短い説明（新規作成なら "Create ..."、変更なしならその旨、通常は相対パス）。
  getDescription(): string {
    const relativePath = makeRelative(
      this.params.file_path,
      this.config.getTargetDir(),
    );
    if (this.params.old_string === '') {
      return `Create ${shortenPath(relativePath)}`;
    }

    if (this.params.old_string === this.params.new_string) {
      return `No file changes to ${shortenPath(relativePath)}`;
    }
    return shortenPath(relativePath);
  }

  /**
   * Executes the edit operation with the given parameters.
   * @param params Parameters for the edit operation
   * @returns Result of the edit operation
   *
   * 日本語
   * 与えられた引数で編集操作を実行する。
   * @param params の訳: 編集操作の引数（【注意: 実装との差異】実際のメソッドは params を受け取らず this.params を使う）
   * @returns の訳: 編集操作の結果
   * 【補足】textFileIo がある場合は withMutation でファイルの排他的な変更スコープ内で executeObserved() を実行する。
   */
  async execute(signal: AbortSignal): Promise<ToolResult> {
    try {
      const io = this.config.getFileSystemService().textFileIo;
      return io
        ? await io.withMutation(this.params.file_path, signal, (mutation) =>
            this.executeObserved(signal, mutation),
          )
        : await this.executeObserved(signal);
    } catch (error) {
      if (signal.aborted) throw error;
      return this.writeFailure(error);
    }
  }

  // 【補足】実行本体。流れ:
  //  1. calculateEdit() で置換結果を再計算（確認後に時間が経っている可能性があるため）
  //  2. ファイル履歴（巻き戻し用バックアップ）を記録
  //  3. 書き込み直前の鮮度の最終確認（checkPriorRead）
  //  4. 親ディレクトリを作成し、エンコーディング/BOM/改行を保って書き込む
  //  5. コミット帰属（AI の寄与）・読み取りキャッシュ・テレメトリを更新
  //  6. LLM 向けの成功メッセージ（必要なら編集箇所の抜粋や成果物登録の案内）と差分表示を返す
  // 引数 mutation: textFileIo 利用時の変更スコープ（元の内容の観測と書き込み手段を持つ）。
  private async executeObserved(
    signal: AbortSignal,
    mutation?: TextFileMutation,
  ): Promise<ToolResult> {
    let editData: CalculatedEdit;
    try {
      editData = await this.calculateEdit(
        this.params,
        mutation?.original,
        signal,
      );
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      const errorMsg = getErrorMessage(error);
      return {
        llmContent: `Error preparing edit: ${errorMsg}`,
        returnDisplay: `Error preparing edit: ${errorMsg}`,
        error: {
          message: errorMsg,
          type: ToolErrorType.EDIT_PREPARATION_FAILURE,
        },
      };
    }

    if (editData.error) {
      return {
        llmContent: editData.error.raw,
        returnDisplay: `Error: ${editData.error.display}`,
        error: {
          message: editData.error.raw,
          type: editData.error.type,
        },
      };
    }

    try {
      // Backup the pre-edit content BEFORE the final freshness check.
      // Mirrors the upstream `claude-code/src/tools/FileEditTool` ordering,
      // which has an explicit comment on the equivalent block:
      //
      //   "These awaits must stay OUTSIDE the critical section below — a
      //    yield between the staleness check and writeTextContent lets
      //    concurrent edits interleave."
      //
      // `trackEdit` does `stat` + `copyFile` and on large files can take
      // hundreds of milliseconds. The previous ordering ran it AFTER
      // `checkPriorRead` and before `writeTextFile`, which widened the
      // already-acknowledged stat-then-write window from "two adjacent
      // syscalls" to "freshness check → potentially-multi-second backup →
      // write". An external mutation landing inside the backup window was
      // therefore no longer detected before the write clobbered it.
      //
      // Backing up first is safe: backups are idempotent (deterministic
      // `{hash}@v{version}` filename) and per-snapshot. If the freshness
      // check below then rejects the edit, we keep an unused-but-correct
      // backup of the pre-edit state — not corrupt state. The next
      // makeSnapshot will reuse it if the file is unchanged.
      //
      // 日本語
      // 最終的な鮮度チェックの「前に」編集前の内容をバックアップする。上流の `claude-code/src/tools/FileEditTool`
      // の順序に合わせたもので、そちらでは同等のブロックに明示的なコメントがある:
      //
      //   「これらの await は下のクリティカルセクションの外に置かなければならない — 古さのチェックと
      //    writeTextContent の間で処理を譲る（yield する）と、並行する編集が割り込んでしまう。」
      //
      // `trackEdit` は `stat` + `copyFile` を行い、大きなファイルでは数百ミリ秒かかることがある。以前の順序では
      // `checkPriorRead` の後、`writeTextFile` の前にこれを実行していたため、既に認識されていた stat→write の窓が
      // 「隣接する 2 つのシステムコール」から「鮮度チェック → 数秒かかり得るバックアップ → 書き込み」に広がっていた。
      // その結果、バックアップ中に入った外部の変更は、書き込みで上書きされる前に検出されなくなっていた。
      //
      // 先にバックアップしても安全: バックアップは冪等（決定的な `{hash}@v{version}` のファイル名）で
      // スナップショット単位である。下の鮮度チェックが編集を拒否した場合も、使われないが正しい編集前状態の
      // バックアップが残るだけで、壊れた状態にはならない。ファイルが変わっていなければ次の makeSnapshot がそれを再利用する。
      try {
        await this.config
          .getFileHistoryService()
          .trackEdit(this.params.file_path);
      } catch {
        // File history is best-effort; never block core tool operations. （ファイル履歴はベストエフォート。ツールの中核動作を決して妨げない）
      }

      // Final pre-write freshness check. calculateEdit() ran a
      // post-read check, but execute() can be called arbitrarily
      // long after that (user approval, modify-and-confirm, etc.).
      // Between the post-read check and the writeTextFile below,
      // an external mutation could land and be silently overwritten.
      // This last guard tightens the window from "post-read →
      // writeTextFile (unbounded)" to "stat → writeTextFile (two
      // adjacent syscalls)".
      //
      // It does NOT eliminate the race. A concurrent writer that
      // lands between this stat and the writeTextFile call below
      // can still be clobbered. Atomic replacement is not compare-and-swap;
      // the sandbox worker rechecks the prepared version before commit,
      // but strict protection against concurrent writers requires locking.
      //
      // Run unconditionally (not gated on `editData.isNewFile`):
      // `isNewFile` was decided back in calculateEdit, but a file
      // could be created in the gap between then and now and a
      // confirmation-pending Edit would otherwise clobber it
      // without enforcement. ENOENT inside checkPriorRead returns
      // ok:true so genuine new-file creation is unaffected.
      //
      // 日本語
      // 書き込み前の最終的な鮮度チェック。calculateEdit() は読み込み後のチェックを行ったが、execute() は
      // その後いくらでも遅れて呼ばれ得る（ユーザーの承認、修正して承認、など）。読み込み後のチェックと下の
      // writeTextFile の間に外部の変更が入ると、黙って上書きされてしまう。この最後のガードで、窓を
      // 「読み込み後 → writeTextFile（無制限）」から「stat → writeTextFile（隣接する 2 つのシステムコール）」に狭める。
      //
      // 競合を「なくす」わけではない。この stat と下の writeTextFile の間に入った並行の書き込みは
      // 上書きされ得る。アトミックな置換は compare-and-swap ではない。サンドボックスのワーカーはコミット前に
      // 準備した版を再確認するが、並行の書き込みに対する厳密な保護にはロックが必要。
      //
      // 無条件に実行する（`editData.isNewFile` で条件分けしない）: `isNewFile` は calculateEdit の時点で
      // 決まったが、その後から今までの間にファイルが作られる可能性があり、確認待ちの Edit がそれを
      // 強制チェックなしに上書きしてしまう。checkPriorRead 内の ENOENT は ok:true を返すので、
      // 本当の新規作成には影響しない。
      if (!this.config.getFileReadCacheDisabled()) {
        const expectedStaleSnapshot =
          this.confirmedStaleSnapshot ?? editData.staleSnapshot;
        const writeDecision = await checkPriorRead(
          this.config.getFileReadCache(),
          this.params.file_path,
          'editing',
          // For an in-place edit (`!isNewFile`), the file existed at
          // read time and must still exist now — an ENOENT here
          // means the original target disappeared and we should
          // reject rather than fall through to a new-file write
          // that would silently re-create a file from stale bytes.
          // For genuine new-file creation, ENOENT is the expected
          // pre-write state (ok:true → writeTextFile creates).
          //
          // 日本語
          // その場での編集（`!isNewFile`）では、ファイルは読み込み時に存在しており、今も存在しなければならない
          // — ここでの ENOENT は元の対象が消えたことを意味し、古いバイト列からファイルを黙って作り直す
          // 新規作成の書き込みに進むのではなく、拒否すべきである。
          // 本当の新規作成では、ENOENT が想定どおりの書き込み前の状態（ok:true → writeTextFile が作成する）。
          {
            expectExisting: !editData.isNewFile,
            ...(editData.recoveredFromStale && expectedStaleSnapshot
              ? { expectedStaleSnapshot }
              : {}),
          },
        );
        if (!writeDecision.ok) {
          debugLogger.warn('pre-write TOCTOU rejection', {
            path: this.params.file_path,
            reason: writeDecision.type,
          });
          return {
            llmContent: writeDecision.rawMessage,
            returnDisplay: `Error: ${writeDecision.displayMessage}`,
            error: {
              message: writeDecision.rawMessage,
              type: writeDecision.type,
            },
          };
        }
      }

      // Create parent directories AFTER the pre-write enforcement
      // check passes. Doing it before would leak intermediate
      // directories on the failure path — a real (if minor) FS
      // litter that the previous order created on every rejected
      // edit.
      //
      // 日本語
      // 書き込み前の強制チェックを通過した「後で」親ディレクトリを作る。先に作ると失敗時に途中のディレクトリが
      // 残ってしまう — 以前の順序では、拒否された編集のたびに（小さいが実際の）ファイルシステムのゴミを作っていた。
      if (
        !mutation &&
        !editData.projectMemoryRoot &&
        !this.config.getShellExecutionSandbox?.()
      ) {
        this.ensureParentDirectoriesExist(this.params.file_path);
      }

      // For new files, apply default file encoding setting
      // For existing files, preserve the original encoding (BOM and charset)
      // 新規ファイルには既定のファイルエンコーディング設定を適用する
      // 既存ファイルでは元のエンコーディング（BOM と文字コード）を保持する
      // 【補足】write() は書き込み先に応じて 3 通りに振り分ける: (1) textFileIo の変更スコープ、
      // (2) プロジェクトメモリの専用コミット処理、(3) 通常（サンドボックス対応）のランタイム書き込み。
      // `Parameters<typeof writeRuntimeFile>[1]` は「writeRuntimeFile の第 2 引数の型」を取り出すユーティリティ型。
      let committedStats: Stats | undefined;
      const write = async (params: Parameters<typeof writeRuntimeFile>[1]) => {
        if (mutation) {
          committedStats = await mutation.write(params);
        } else if (editData.projectMemoryRoot) {
          await commitProjectMemoryWrite(
            editData.projectMemoryRoot,
            params.path,
            editData.sandboxFileVersion,
            await encodeTextFileContentAsync(
              params.path,
              params.content,
              params._meta,
            ),
            editData.owner,
          );
        } else {
          await writeRuntimeFile(
            this.config,
            params,
            editData.sandboxFileVersion,
            signal,
          );
        }
      };
      if (editData.isNewFile) {
        const userEncoding = this.config.getDefaultFileEncoding();
        let useBOM = false;
        if (userEncoding === FileEncoding.UTF8_BOM) {
          useBOM = true;
        } else if (userEncoding === undefined) {
          // No explicit setting: auto-detect (e.g. .ps1 on non-UTF-8 Windows) （明示的な設定がない場合: 自動判定する（例: 非 UTF-8 の Windows での .ps1））
          useBOM = needsUtf8Bom(this.params.file_path);
        }
        await write({
          path: this.params.file_path,
          content: editData.newContent,
          toolWriteOrigin: 'edit',
          _meta: {
            bom: useBOM,
          },
        });
      } else {
        await write({
          path: this.params.file_path,
          content: editData.newContent,
          toolWriteOrigin: 'edit',
          _meta: {
            bom: editData.bom,
            encoding: editData.encoding,
            lineEnding: editData.lineEnding,
          },
        });
      }

      // Track AI contribution for commit attribution
      // コミットの帰属（attribution）のために AI の寄与を記録する
      if (!mutation && !this.params.modified_by_user) {
        CommitAttributionService.getInstance().recordEdit(
          this.params.file_path,
          editData.currentContent,
          editData.newContent,
        );
      }

      // A recovered write preserves unread external bytes. Carry that state
      // explicitly onto the post-write inode so subsequent Edit uses recovery
      // guards and WriteFile waits for an actual Read.
      // 回復による書き込みは、読んでいない外部のバイト列を保持している。その状態を書き込み後の inode に
      // 明示的に引き継ぎ、以後の Edit が回復用のガードを使い、WriteFile が実際の Read を待つようにする。
      // 【補足】`committedStats!` の `!` は「null/undefined ではない」とコンパイラに伝える非 null アサーション。
      let postWriteSizeBytes: number | undefined;
      try {
        if (mutation && !committedStats)
          throw new Error('Scoped file write returned no committed stats.');
        const postWriteStats = mutation
          ? committedStats!
          : fs.statSync(this.params.file_path);
        postWriteSizeBytes = postWriteStats.size;
        this.config
          .getFileReadCache()
          .recordWrite(
            this.params.file_path,
            postWriteStats,
            editData.recoveredFromStale
              ? { readBaselineNeedsRefresh: true }
              : {},
          );
        if (this.params.modified_by_user) {
          // The bounded result may omit user-authored bytes. A partial Read
          // must not make a later full Read quote those bytes from history.
          // 上限付きの結果にはユーザーが書いたバイト列が含まれないことがある。部分的な Read によって、
          // 後の完全な Read が履歴からそれらのバイト列を引用してしまってはならない。
          this.config
            .getFileReadCache()
            .markReadEvictedFromHistory(postWriteStats);
        }
      } catch (error) {
        if (mutation) throw error;
        // Non-fatal: leaving a stale entry is preferable to failing
        // the user-visible Edit on a transient stat failure. The
        // entry's mtime/size still does not match the on-disk bytes
        // post-write, so the next ReadFile will report stale and
        // refresh the entry.
        //
        // 日本語
        // 致命的ではない: 一時的な stat の失敗でユーザーに見える Edit を失敗させるより、古いエントリを残す方がよい。
        // エントリの mtime/サイズは書き込み後のディスク上のバイト列と一致しないので、次の ReadFile が
        // 古い（stale）と報告してエントリを更新する。
      }

      if (editData.recoveredFromStale) {
        debugLogger.debug('stale edit recovery', {
          path: this.params.file_path,
        });
      }

      const fileName = path.basename(this.params.file_path);
      const originallyProposedContent =
        this.params.ai_proposed_content || editData.newContent;
      const diffStat = getDiffStat(
        fileName,
        editData.currentContent ?? '',
        originallyProposedContent,
        editData.newContent,
      );

      const fileDiff = createPatchSmart(
        fileName,
        editData.currentContent ?? '',
        editData.newContent,
        'Current',
        'Proposed',
      );
      const displayResult: FileDiff = {
        fileDiff,
        fileName,
        filePath: this.params.file_path,
        originalContent: editData.currentContent,
        newContent: editData.newContent,
        diffStat,
      };

      // Log file operation for telemetry (without diff_stat to avoid double-counting)
      // テレメトリ用にファイル操作を記録する（二重計上を避けるため diff_stat は含めない）
      const mimetype = getSpecificMimeType(this.params.file_path);
      const programmingLanguage = getLanguageFromFilePath(
        this.params.file_path,
      );
      const extension = path.extname(this.params.file_path);
      const operation = editData.isNewFile
        ? FileOperation.CREATE
        : FileOperation.UPDATE;

      logFileOperation(
        this.config,
        new FileOperationEvent(
          EditTool.Name,
          operation,
          editData.newContent.split('\n').length,
          mimetype,
          extension,
          programmingLanguage,
        ),
      );

      // 【補足】LLM への成功メッセージを部品ごとに組み立て、最後に空白で連結する。
      const llmSuccessMessageParts = [
        editData.isNewFile
          ? `Created new file: ${this.params.file_path} with provided content.`
          : `The file: ${this.params.file_path} has been updated.`,
      ];

      if (editData.recoveredFromStale) {
        llmSuccessMessageParts.push(
          `Note: The file had been modified since it was last read in this session, but \`old_string\` still matched uniquely and the edit was applied. Other content may have changed; Read the file before using WriteFile. Further Edits still use recovery checks.`,
        );
      }

      const artifact = buildWorkspaceArtifactCandidate(
        this.config,
        this.params.file_path,
        {
          recordAsArtifact: this.params.record_as_artifact,
          sizeBytes: postWriteSizeBytes,
        },
      );
      if (artifact && !artifact.updateOnly) {
        llmSuccessMessageParts.push(
          formatRecordArtifactReminder(artifact.workspacePath),
        );
      }

      if (this.params.modified_by_user) {
        llmSuccessMessageParts.push(
          `User modified the \`new_string\` content before approving.`,
        );
      }
      // 【補足】ユーザーが修正した場合や古い Read から回復した場合は、モデルが知らない内容が含まれるので、
      // 編集箇所の周辺を抜粋して返す（8,000 文字を超える場合は Read を促す）。
      if (this.params.modified_by_user || editData.recoveredFromStale) {
        const snippetResult = extractEditSnippet(
          editData.currentContent ?? '',
          editData.newContent,
        );
        if (snippetResult && snippetResult.content.length <= 8_000) {
          const snippetText = `Showing lines ${snippetResult.startLine}-${snippetResult.endLine} of ${snippetResult.totalLines} from the edited file:\n\n---\n\n${snippetResult.content}`;
          llmSuccessMessageParts.push(snippetText);
        } else {
          llmSuccessMessageParts.push(
            'Use Read to inspect the updated content.',
          );
        }
      }

      return {
        llmContent: llmSuccessMessageParts.join(' '),
        returnDisplay: displayResult,
        ...(artifact ? { artifacts: [artifact] } : {}),
      };
    } catch (error) {
      return this.writeFailure(error);
    }
  }

  // 【補足】書き込み失敗時の ToolResult を作る。エラーコードで種類を分ける:
  // サンドボックスでの ESTALE → FILE_CHANGED_SINCE_READ、EISDIR → TARGET_IS_DIRECTORY、それ以外 → FILE_WRITE_FAILURE。
  private writeFailure(error: unknown): ToolResult {
    const errorMsg = getErrorMessage(error);
    return {
      llmContent: `Error executing edit: ${errorMsg}`,
      returnDisplay: `Error writing file: ${errorMsg}`,
      error: {
        message: errorMsg,
        type:
          isNodeError(error) &&
          error.code === 'ESTALE' &&
          this.config.getShellExecutionSandbox?.()
            ? ToolErrorType.FILE_CHANGED_SINCE_READ
            : isNodeError(error) && error.code === 'EISDIR'
              ? ToolErrorType.TARGET_IS_DIRECTORY
              : ToolErrorType.FILE_WRITE_FAILURE,
      },
    };
  }

  /**
   * Creates parent directories if they don't exist
   * （親ディレクトリが存在しなければ作成する）
   */
  private ensureParentDirectoriesExist(filePath: string): void {
    const dirName = path.dirname(filePath);
    if (!fs.existsSync(dirName)) {
      fs.mkdirSync(dirName, { recursive: true });
    }
  }
}

/**
 * Implementation of the Edit tool logic
 * （Edit ツールのロジックの実装）
 * 【補足】ModifiableDeclarativeTool を実装しているので、確認時にユーザーが外部エディタ等で内容を修正できる
 * （getModifyContext() を参照）。Kind.Edit は編集系ツールの分類で、AUTO_EDIT モードの自動承認対象になる。
 */
export class EditTool
  extends BaseDeclarativeTool<EditToolParams, ToolResult>
  implements ModifiableDeclarativeTool<EditToolParams>
{
  static readonly Name = ToolNames.EDIT;
  constructor(private readonly config: Config) {
    super(
      EditTool.Name,
      ToolDisplayNames.EDIT,
      `Replaces text within a file. By default, replaces a single occurrence. Set \`replace_all\` to true when you intend to modify every instance of \`old_string\`. This tool requires providing significant context around the change to ensure precise targeting. Always use the ${ReadFileTool.Name} tool to examine the file's current content before attempting a text replacement.

The user has the ability to modify the \`new_string\` content. If modified, this will be stated in the response.

Expectation for required parameters:
1. \`file_path\` MUST be an absolute path; otherwise an error will be thrown.
2. \`old_string\` MUST be the exact literal text to replace (including all whitespace, indentation, newlines, and surrounding code etc.).
3. \`new_string\` MUST be the exact literal text to replace \`old_string\` with (also including all whitespace, indentation, newlines, and surrounding code etc.). Ensure the resulting code is correct and idiomatic.
4. NEVER escape \`old_string\` or \`new_string\`, that would break the exact literal text requirement.
**Important:** If ANY of the above are not satisfied, the tool will fail. CRITICAL for \`old_string\`: Must uniquely identify the single instance to change. Include enough context to uniquely identify the target, matching whitespace and indentation precisely. If this string matches multiple locations, or does not match exactly, the tool will fail.`,
      Kind.Edit,
      {
        properties: {
          file_path: {
            description:
              "The absolute path to the file to modify. Must start with '/'.",
            type: 'string',
          },
          old_string: {
            description:
              'The exact literal text to replace, preferably unescaped. For single replacements (default), include enough context to uniquely identify the target, matching whitespace and indentation precisely. If this string is not the exact literal text (i.e. you escaped it) or does not match exactly, the tool will fail.',
            type: 'string',
          },
          new_string: {
            description:
              'The exact literal text to replace `old_string` with, preferably unescaped. Provide the EXACT text. Ensure the resulting code is correct and idiomatic.',
            type: 'string',
          },
          replace_all: {
            type: 'boolean',
            description:
              'Replace all occurrences of old_string (default false).',
          },
          record_as_artifact: {
            type: 'boolean',
            description: 'Refresh existing only.',
          },
        },
        required: ['file_path', 'old_string', 'new_string'],
        type: 'object',
      },
    );
  }

  /**
   * Validates the parameters for the Edit tool
   * @param params Parameters to validate
   * @returns Error message string or null if valid
   *
   * 日本語
   * Edit ツールの引数を検証する。
   * @param params の訳: 検証する引数
   * @returns の訳: エラーメッセージ文字列、または有効なら null
   * 【補足】絶対パスであること、プロジェクトメモリのインデックスファイルへの直接書き込みでないこと、
   * チームメモリに秘密情報を書き込まないことを確認する。params.file_path はここで正規化して書き換える。
   */
  protected override validateToolParamValues(
    params: EditToolParams,
  ): string | null {
    // Normalize shell-escaped paths (e.g. "my\ file.txt" → "my file.txt")
    // that may reach the LLM via at-completion or manual typing.
    // シェル用にエスケープされたパスを正規化する（例: "my\ file.txt" → "my file.txt"）。
    // これは @ 補完や手入力を通じて LLM に届くことがある。
    params.file_path = unescapePath(params.file_path.trim());

    if (!params.file_path) {
      return "The 'file_path' parameter must be non-empty.";
    }

    if (!path.isAbsolute(params.file_path)) {
      return `File path must be absolute: ${params.file_path}`;
    }
    const indexError = projectMemoryIndexWriteError(
      getAutoMemoryRoot(
        this.config.getProjectRoot(),
        this.config.getProjectMemoryOwner?.(),
      ),
      params.file_path,
      !this.config.getFileSystemService().textFileIo,
    );
    if (indexError) return indexError;

    const teamMemoryError = (
      this.config.getFileSystemService().textFileIo
        ? checkWorkspaceTeamMemorySecrets
        : checkTeamMemorySecrets
    )(params.file_path, params.new_string ?? '', this.config.getProjectRoot());
    if (teamMemoryError) {
      return teamMemoryError;
    }

    return null;
  }

  protected createInvocation(
    params: EditToolParams,
  ): ToolInvocation<EditToolParams, ToolResult> {
    return new EditToolInvocation(this.config, params);
  }

  // 【補足】auto モード（自動承認を LLM 分類器で判定するモード）の分類器に渡す入力を作る。
  // 内容全体ではなく先頭 300 文字のプレビューと変更行数だけを渡す。
  override toAutoClassifierInput(
    params: EditToolParams,
  ): Record<string, unknown> {
    const oldStr = params.old_string ?? '';
    const newStr = params.new_string ?? '';
    // 300 chars is enough headroom for the classifier to spot a malicious
    // registry / shell / env line that hides behind a benign-looking
    // prefix (~80 chars). In-workspace edits take the acceptEdits fast-
    // path and never reach this projection; the preview is therefore
    // only consulted for the smaller set of out-of-workspace writes
    // (~/.npmrc, /etc/hosts, etc.) — exactly the case where the
    // classifier needs the longer window.
    //
    // 日本語
    // 300 文字あれば、無害に見える接頭部（約 80 文字）の後ろに隠れた悪意あるレジストリ / シェル / 環境変数の行を
    // 分類器が見つけるのに十分な余裕がある。ワークスペース内の編集は acceptEdits の高速経路を通り、この射影には
    // 到達しない。したがってプレビューが参照されるのは、ワークスペース外への書き込み（~/.npmrc、/etc/hosts など）
    // という少数のケースだけで、まさに分類器が長い窓を必要とするケースである。
    return {
      file_path: params.file_path,
      old_string_preview: oldStr.slice(0, 300),
      new_string_preview: newStr.slice(0, 300),
      old_string_truncated: oldStr.length > 300,
      new_string_truncated: newStr.length > 300,
      lines_changed:
        (newStr.match(/\n/g)?.length ?? 0) - (oldStr.match(/\n/g)?.length ?? 0),
    };
  }

  // 【補足】確認ダイアログで「修正して承認」する際に使うコンテキスト（packages/core/src/tools/modifiable-tool.ts）。
  //  - getCurrentContent: 現在のファイル内容（無ければ空文字）
  //  - getProposedContent: 編集適用後の内容（calculateEdit と同じ正規化と置換を行い、CRLF なら CRLF に戻す）
  //  - createUpdatedParams: ユーザーが修正した内容から新しい引数を作る（ファイル全体を old_string/new_string にし、
  //    modified_by_user: true を立てる）
  getModifyContext(signal: AbortSignal): ModifyContext<EditToolParams> {
    return {
      getFilePath: (params: EditToolParams) => params.file_path,
      getCurrentContent: async (params: EditToolParams): Promise<string> => {
        const observation = await this.config
          .getFileSystemService()
          .textFileIo?.inspect(params.file_path, signal);
        if (observation)
          return observation.kind === 'file'
            ? observation.response.content
            : '';
        const fileExists = await isFilefileExists(params.file_path);
        if (fileExists) {
          try {
            const { content } = await this.config
              .getFileSystemService()
              .readTextFile({ path: params.file_path });
            return content;
          } catch (err) {
            if (!isNodeError(err) || err.code !== 'ENOENT') throw err;
            return '';
          }
        } else {
          return '';
        }
      },
      getProposedContent: async (params: EditToolParams): Promise<string> => {
        const observation = await this.config
          .getFileSystemService()
          .textFileIo?.inspect(params.file_path, signal);
        let currentContent: string;
        if (observation) {
          if (observation.kind === 'missing') return '';
          currentContent = observation.response.content;
        } else if (fs.existsSync(params.file_path)) {
          try {
            const { content } = await this.config
              .getFileSystemService()
              .readTextFile({ path: params.file_path });
            currentContent = content;
          } catch (err) {
            if (!isNodeError(err) || err.code !== 'ENOENT') throw err;
            return '';
          }
        } else {
          return '';
        }
        const originalContent = currentContent;
        const lineEnding = detectLineEnding(currentContent);
        currentContent = currentContent.replace(/\r\n/g, '\n');
        const normalized = normalizeEditStrings(
          currentContent,
          params.old_string,
          params.new_string,
        );
        const oldString = maybeAugmentOldStringForDeletion(
          currentContent,
          normalized.oldString,
          normalized.newString,
          normalized.lineBasedMatch,
        );
        const proposed = applyReplacement(
          currentContent,
          oldString,
          normalized.newString,
          params.old_string === '' && currentContent === '',
          normalized.lineBasedMatch
            ? findLineBasedMatchOffsets(currentContent, oldString)
            : undefined,
        );
        if (proposed === currentContent) return originalContent;
        return lineEnding === 'crlf'
          ? ensureCrlfLineEndings(proposed)
          : proposed;
      },
      createUpdatedParams: (
        oldContent: string,
        modifiedProposedContent: string,
        originalParams: EditToolParams,
      ): EditToolParams => ({
        ...originalParams,
        ai_proposed_content: oldContent,
        old_string: oldContent,
        new_string: modifiedProposedContent,
        modified_by_user: true,
      }),
    };
  }
}
