/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs, { type Stats } from 'node:fs';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import {
  captureRuntimeFileVersion,
  writeRuntimeFile,
} from '../sandbox/runtime-file.js';
import { getSandboxFileVersion } from '../sandbox/file-version.js';
import {
  getAutoMemoryRoot,
  isAnyAutoMemPath,
  isTeamAutoMemPath,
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
import type {
  FileDiff,
  ToolCallConfirmationDetails,
  ToolEditConfirmationDetails,
  ToolInvocation,
  ToolLocation,
  ToolResult,
} from './tools.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  ToolConfirmationOutcome,
} from './tools.js';
import { ToolErrorType } from './tool-error.js';
import {
  FileEncoding,
  needsUtf8Bom,
  detectLineEnding,
  encodeTextFileContentAsync,
} from '../services/fileSystemService.js';
import type {
  LineEnding,
  TextFileMutation,
  TextFileObservation,
} from '../services/fileSystemService.js';
import { makeRelative, shortenPath, unescapePath } from '../utils/paths.js';
import { getErrorMessage, isNodeError } from '../utils/errors.js';
import { createPatchSmart, getDiffStat } from './diffOptions.js';
import { checkPriorRead, StructuredToolError } from './priorReadEnforcement.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import type {
  ModifiableDeclarativeTool,
  ModifyContext,
} from './modifiable-tool.js';
import { logFileOperation } from '../telemetry/loggers.js';
import { FileOperationEvent } from '../telemetry/types.js';
import { FileOperation } from '../telemetry/metrics.js';
import {
  getSpecificMimeType,
  fileExists as isFilefileExists,
} from '../utils/fileUtils.js';
import { getLanguageFromFilePath } from '../utils/language-detection.js';
import { CommitAttributionService } from '../services/commitAttribution.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  buildWorkspaceArtifactCandidate,
  formatRecordArtifactReminder,
} from './artifact/workspace-auto-record.js';
import { backgroundFixHolding } from './autofix-pr-grants.js';
import { getCurrentAgentId } from '../agents/runtime/agent-context.js';

// 【補足】このファイルの役割: write_file ツール（ファイル全体を新しい内容で作成／上書きするツール）の実装。
// LLM が Tool Calling でこのツールを呼ぶと、次の流れで処理される:
// 1. WriteFileTool.validateToolParamValues(): パス正規化・絶対パス確認・ディレクトリでないか・チームメモリの秘密情報検査
// 2. WriteFileToolInvocation.getDefaultPermission(): 既定は 'ask'（ユーザー確認）。自動メモリの私的ファイルのみ 'allow'
// 3. getConfirmationDetails(): 確認ダイアログ用の差分（diff）を作る
// 4. execute(): 「事前読み取りの強制（prior-read enforcement）」で、モデルが読んでいない／読んだ後に変更された
//    ファイルの上書きを拒否しつつ書き込み、差分・テレメトリ・コミット帰属（commit attribution）・成果物（artifact）登録を行う
// TOCTOU（Time-of-check to time-of-use: 検査と使用の間に状態が変わる競合）対策として checkPriorRead を
// 読み取り前・読み取り後・書き込み直前の複数回実行している点が特徴。
// 登録箇所: packages/core/src/config/config.ts のツールレジストリ。関連: packages/core/src/tools/edit.ts（部分編集ツール）、
// packages/core/src/tools/priorReadEnforcement.ts（checkPriorRead）、packages/core/src/sandbox/runtime-file.ts（実際の書き込み）。

const debugLogger = createDebugLogger('WRITE_FILE');

/**
 * Parameters for the WriteFile tool
 *
 * 日本語
 * WriteFile ツールのパラメータ。
 * 【補足】LLM が送る JSON 引数の型。modified_by_user / ai_proposed_content はモデルではなく、
 * 確認ダイアログでユーザーが内容を編集した際にシステム側（getModifyContext の createUpdatedParams）が設定する。
 */
export interface WriteFileToolParams {
  /**
   * The absolute path to the file to write to
   *
   * 日本語: 書き込み先ファイルの絶対パス。
   */
  file_path: string;

  /**
   * The content to write to the file
   *
   * 日本語: ファイルに書き込む内容。
   */
  content: string;

  /**
   * Whether the proposed content was modified by the user.
   *
   * 日本語: 提案された内容をユーザーが修正したかどうか。
   */
  modified_by_user?: boolean;

  /**
   * Initially proposed content.
   *
   * 日本語: 最初に（AI が）提案した内容。
   */
  ai_proposed_content?: string;

  /**
   * When false, skip the automatic session-artifact registration that
   * write_file otherwise does for artifact-like files (html, pdf, images,
   * csv, markdown, json, python, and sql).
   * Use this for intermediate files that will be deleted, such as HTML
   * written only to print a PDF. An artifact the session already has for
   * this path is still refreshed.
   *
   * 日本語
   * false の場合、成果物らしいファイル（html, pdf, 画像, csv, markdown, json, python, sql）に対して write_file が
   * 通常行うセッション成果物（session artifact）への自動登録をスキップする。
   * PDF を印刷するためだけに書く HTML のような、後で削除する中間ファイルに使う。このパスに対して
   * セッションが既に持っている成果物は、それでも更新される。
   */
  record_as_artifact?: boolean;
}

// 【補足】write_file の 1 回分の呼び出し。権限判定・確認ダイアログ・実行を担う。
class WriteFileToolInvocation extends BaseToolInvocation<
  WriteFileToolParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: WriteFileToolParams,
  ) {
    super(params);
  }

  override toolLocations(): ToolLocation[] {
    return [{ path: this.params.file_path }];
  }

  override getDescription(): string {
    const relativePath = makeRelative(
      this.params.file_path,
      this.config.getTargetDir(),
    );
    return `Writing to ${shortenPath(relativePath)}`;
  }

  /**
   * A write into the worktree of a fix of /autofix-pr running in the
   * background, by anyone but its own agent, is the user's to approve: that
   * agent builds and runs what is there without asking.
   *
   * 日本語
   * バックグラウンドで実行中の /autofix-pr の修正用ワークツリー（worktree）への書き込みは、その修正を担当する
   * エージェント自身以外が行う場合、ユーザーの承認が必要: そのエージェントは、そこにあるものを確認なしで
   * ビルド・実行してしまうため。
   * 【補足】true を返すと、承認モード（YOLO 等）にかかわらずユーザーへの確認が強制される。
   */
  override requiresUserInteraction(): boolean {
    return (
      // As written: resolved as the kernel will.
      // 書かれたパスのまま渡す（カーネルと同じ方法で解決される）。
      backgroundFixHolding(this.params.file_path, getCurrentAgentId()) !==
      undefined
    );
  }

  /**
   * Write operations always need user confirmation, except for the private
   * managed auto-memory files (user/project) which are written autonomously.
   * Team memory is shared and committed to the repo, so it is NOT auto-allowed
   * like the private tiers — writes default to 'ask'. (In AUTO_EDIT/YOLO the
   * user has globally opted into auto-approval; team writes still surface in the
   * git diff for review before commit.)
   *
   * 日本語
   * 書き込み操作には常にユーザー確認が必要。ただし、自律的に書き込まれる非公開の管理された自動メモリ
   * （user/project）ファイルは例外。チームメモリは共有されリポジトリにコミットされるので、非公開の階層のように
   * 自動許可はされない — 書き込みの既定は 'ask'。（AUTO_EDIT/YOLO ではユーザーが全体として自動承認を選んでいる。
   * チームメモリへの書き込みは、それでもコミット前に git diff に現れてレビューできる。）
   * 【補足】textFileIo（ファイル I/O を別の実装に委譲する仕組み）が有効な場合は常に 'ask'。
   * 戻り値の 'allow' / 'ask' は権限マネージャー（packages/core/src/permissions/）の既定判定として使われる。
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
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
   * Constructs the write-file diff confirmation details.
   *
   * 日本語
   * write-file の差分確認ダイアログの詳細を組み立てる。
   * 【補足】ユーザー承認が必要な場合にスケジューラー（packages/core/src/core/coreToolScheduler.ts）から
   * 呼ばれ、現在の内容と提案内容の差分（unified diff）を UI に渡す。「常に許可（ProceedAlways）」を選ぶと
   * 承認モードを AUTO_EDIT に切り替える。
   */
  override async getConfirmationDetails(
    _abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    let originalContent = '';
    let observation: TextFileObservation | undefined;
    try {
      observation = await this.config
        .getFileSystemService()
        .textFileIo?.inspect(this.params.file_path, _abortSignal);
    } catch (error) {
      if (isNodeError(error) && error.code === 'EISDIR')
        throw new StructuredToolError(
          `Path is a directory, not a file: ${this.params.file_path}`,
          ToolErrorType.TARGET_IS_DIRECTORY,
        );
      throw error;
    }
    let fileExists = observation
      ? observation.kind === 'file'
      : await isFilefileExists(this.params.file_path);
    // Run prior-read enforcement *before* we read the file to render
    // a confirmation diff. Otherwise the user could approve a diff
    // computed from current bytes that the model has never received,
    // and the subsequent execute() would still reject the call —
    // confusing UX for any approve flow.
    //
    // Run unconditionally (not gated on `fileExists`): checkPriorRead's
    // own stat decides whether the file actually exists right now.
    // ENOENT means the path is genuinely absent → ok:true → fall
    // through to the new-file diff; any other "stat says yes" outcome
    // (including the file appearing between isFilefileExists() and
    // here, a race window the pre-fix gating left wide open) means
    // the model is about to clobber bytes it never read → reject.
    //
    // 日本語
    // 確認用の差分を描画するためにファイルを読む *前に*、事前読み取りの強制を実行する。そうしないと、モデルが
    // 一度も受け取っていない現在のバイト列から計算した差分をユーザーが承認でき、しかも続く execute() はその呼び出しを
    // 拒否してしまう — どんな承認フローにとっても混乱を招く UX になる。
    //
    // `fileExists` の条件に関係なく常に実行する: ファイルが今実際に存在するかは checkPriorRead 自身の stat が判断する。
    // ENOENT はパスが本当に存在しないことを意味し → ok:true → 新規ファイルの差分へ進む。それ以外の「stat で存在する」
    // 結果（isFilefileExists() からここまでの間にファイルが現れた場合を含む。修正前の条件付きの形ではこの競合の窓が
    // 大きく開いていた）は、モデルが読んだことのないバイト列を上書きしようとしていることを意味する → 拒否。
    if (!this.config.getFileReadCacheDisabled()) {
      // No `requireFullRead`-style option is passed — by design,
      // and applies to all 5 checkPriorRead call sites in this file.
      // PR #3932 added that option to require a full read before
      // overwrite; PR #4002 removed it because the truncate-tool-
      // output limit makes "fully read" an impossible precondition
      // on large files (issue #3945 deadlock). WriteFile and Edit
      // now share the same contract — any prior read clears
      // enforcement and mtime/size drift is the safety net. The
      // `fileReadCacheDisabled: true` config check above goes the
      // OTHER way (skipping `checkPriorRead` entirely so application-
      // level locking can take over), it is not an opt-in to
      // stricter behaviour. See the docstring on `checkPriorRead`
      // for the full rationale and the residual #2499 risk this
      // stance accepts.
      //
      // 日本語
      // `requireFullRead` のようなオプションは渡さない — これは設計どおりで、このファイル内の 5 か所すべての
      // checkPriorRead 呼び出しに当てはまる。PR #3932 で上書き前に全文の読み取りを要求するオプションが追加されたが、
      // PR #4002 で削除された。ツール出力の切り詰め上限があるため、大きなファイルでは「全文を読んだ」ことが
      // 満たし得ない前提条件になる（issue #3945 のデッドロック）。WriteFile と Edit は今では同じ契約を共有している —
      // 何らかの事前読み取りがあれば強制は解除され、mtime/size の変化が安全網になる。上の
      // `fileReadCacheDisabled: true` 設定のチェックは *逆方向* の働きで（アプリケーション側のロックに任せるため
      // `checkPriorRead` を完全にスキップする）、より厳格な挙動を選ぶためのものではない。完全な理由と、この方針が
      // 受け入れている #2499 の残存リスクについては `checkPriorRead` のドキュメントを参照。
      const decision = await checkPriorRead(
        this.config.getFileReadCache(),
        this.params.file_path,
        'overwriting',
      );
      if (!decision.ok) {
        // Surface the structured ToolErrorType through scheduler.
        // A plain `throw new Error` would hit the scheduler's catch
        // block and be reported as UNHANDLED_EXCEPTION — losing the
        // EDIT_REQUIRES_PRIOR_READ / FILE_CHANGED_SINCE_READ contract
        // for any flow that requires confirmation.
        //
        // 日本語
        // 構造化された ToolErrorType をスケジューラー経由で表面化させる。素の `throw new Error` だとスケジューラーの
        // catch ブロックに入り UNHANDLED_EXCEPTION として報告されるので、確認を必要とするすべてのフローで
        // EDIT_REQUIRES_PRIOR_READ / FILE_CHANGED_SINCE_READ という契約が失われてしまう。
        throw new StructuredToolError(decision.rawMessage, decision.type);
      }
    }
    if (fileExists) {
      try {
        const { content } =
          observation?.kind === 'file'
            ? observation.response
            : await this.config
                .getFileSystemService()
                .readTextFile({ path: this.params.file_path });
        originalContent = content;
      } catch (err) {
        // ENOENT here means the file disappeared between
        // isFilefileExists() and readTextFile (a disappearance
        // race). The pre-read checkPriorRead above already returned
        // ok:true for ENOENT and let us fall through; mirror that
        // in this read by falling back to the new-file diff (empty
        // originalContent) instead of throwing a plain Error that
        // the scheduler would surface as UNHANDLED_EXCEPTION.
        //
        // 日本語
        // ここでの ENOENT は、isFilefileExists() と readTextFile の間にファイルが消えた（消失の競合）ことを意味する。
        // 上の読み取り前の checkPriorRead は ENOENT に対して既に ok:true を返して先へ進ませている。この読み取りでも
        // それに合わせ、スケジューラーが UNHANDLED_EXCEPTION として表面化させる素の Error を投げる代わりに、
        // 新規ファイルの差分（空の originalContent）にフォールバックする。
        if (isNodeError(err) && err.code === 'ENOENT') {
          fileExists = false;
        } else {
          throw new Error(
            `Error reading existing file for confirmation: ${getErrorMessage(err)}`,
          );
        }
      }
    }

    // Post-read freshness re-check. Closes the TOCTOU window between
    // the pre-read checkPriorRead above and the readTextFile that
    // produced `originalContent`: showing the user a diff computed
    // from bytes the model never saw is the very confusing-approval
    // UX this enforcement block exists to prevent.
    //
    // 日本語
    // 読み取り後の鮮度の再確認。上の読み取り前の checkPriorRead と、`originalContent` を生成した readTextFile の間の
    // TOCTOU の窓を閉じる: モデルが見たことのないバイト列から計算した差分をユーザーに見せることこそ、
    // この強制ブロックが防ぐために存在する「混乱を招く承認」UX である。
    if (fileExists && !this.config.getFileReadCacheDisabled()) {
      const postDecision = await checkPriorRead(
        this.config.getFileReadCache(),
        this.params.file_path,
        'overwriting',
        { expectExisting: true },
      );
      if (!postDecision.ok) {
        debugLogger.warn('post-read TOCTOU rejection (confirmation)', {
          path: this.params.file_path,
          reason: postDecision.type,
        });
        throw new StructuredToolError(
          postDecision.rawMessage,
          postDecision.type,
        );
      }
    }

    const relativePath = makeRelative(
      this.params.file_path,
      this.config.getTargetDir(),
    );
    const fileName = path.basename(this.params.file_path);

    const fileDiff = createPatchSmart(
      fileName,
      originalContent,
      this.params.content,
      'Current',
      'Proposed',
    );

    const confirmationDetails: ToolEditConfirmationDetails = {
      type: 'edit',
      title: `Confirm Write: ${shortenPath(relativePath)}`,
      fileName,
      filePath: this.params.file_path,
      fileDiff,
      originalContent,
      newContent: this.params.content,
      onConfirm: async (outcome: ToolConfirmationOutcome) => {
        if (outcome === ToolConfirmationOutcome.ProceedAlways) {
          this.config.setApprovalMode(ApprovalMode.AUTO_EDIT);
        }
      },
    };
    return confirmationDetails;
  }

  // 【補足】実行の入口。textFileIo があればその withMutation（対象ファイルの排他的な変更スコープ）内で
  // executeObserved を実行し、無ければ直接実行する。中断以外の例外は writeFailure で ToolResult に変換する。
  async execute(abortSignal: AbortSignal): Promise<ToolResult> {
    const io = this.config.getFileSystemService().textFileIo;
    if (!io) return this.executeObserved(abortSignal);
    try {
      return await io.withMutation(
        this.params.file_path,
        abortSignal,
        (mutation) => this.executeObserved(abortSignal, mutation),
      );
    } catch (error) {
      if (abortSignal.aborted) throw error;
      return this.writeFailure(error);
    }
  }

  // 【補足】書き込み処理の本体。主な手順:
  // 1. 書き込み先のバージョンを取得（サンドボックス／プロジェクトメモリ用。後で「準備時点から変更されていないか」を確認する）
  // 2. チームメモリへの秘密情報の書き込みを拒否
  // 3. 事前読み取りの強制（読む前）→ 既存内容の読み取り（BOM・エンコーディング・改行コードを検出）→ 再確認（読んだ後）
  // 4. 新規ファイルなら BOM の要否を設定から決定
  // 5. ファイル履歴のバックアップ → 書き込み直前の最終確認 → 親ディレクトリ作成 → 書き込み
  // 6. コミット帰属の記録・読み取りキャッシュの更新・差分生成・成果物登録・テレメトリ記録
  private async executeObserved(
    abortSignal: AbortSignal,
    mutation?: TextFileMutation,
  ): Promise<ToolResult> {
    const { file_path, content, ai_proposed_content, modified_by_user } =
      this.params;

    // 【補足】ReturnType<typeof f> は関数 f の戻り値の型を取り出す型演算。
    let sandboxFileVersion: ReturnType<typeof captureRuntimeFileVersion>;
    const owner = this.config.getProjectMemoryOwner?.();
    const projectMemoryRoot =
      mutation || this.config.getShellExecutionSandbox?.()
        ? undefined
        : getProjectMemoryWriteRoot(
            getAutoMemoryRoot(this.config.getProjectRoot(), owner),
            file_path,
          );
    try {
      sandboxFileVersion = projectMemoryRoot
        ? getSandboxFileVersion(file_path)
        : captureRuntimeFileVersion(this.config, file_path);
    } catch (error) {
      const message = `${file_path}: ${getErrorMessage(error)}`;
      return {
        llmContent: message,
        returnDisplay: message,
        error: {
          message,
          type:
            isNodeError(error) && error.code === 'EISDIR'
              ? ToolErrorType.TARGET_IS_DIRECTORY
              : ToolErrorType.FILE_WRITE_FAILURE,
        },
      };
    }

    let fileExists = mutation
      ? mutation.original.kind === 'file'
      : await isFilefileExists(file_path);
    let originalContent = '';
    let useBOM = false;
    let detectedEncoding: string | undefined;
    let detectedLineEnding: LineEnding | undefined;
    const dirName = path.dirname(file_path);

    const teamMemoryError = (
      this.config.getFileSystemService().textFileIo
        ? checkWorkspaceTeamMemorySecrets
        : checkTeamMemorySecrets
    )(file_path, content, this.config.getProjectRoot());
    if (teamMemoryError) {
      // Must carry `error` so the framework treats the blocked write as a
      // failure (retry/telemetry), not a silent success. Mirrors edit.ts.
      // 日本語: フレームワークがブロックされた書き込みを黙った成功ではなく失敗（リトライ／テレメトリ）として扱うよう、`error` を必ず付ける。edit.ts と同じ。
      return {
        llmContent: `[ERROR: ${teamMemoryError}]`,
        returnDisplay: teamMemoryError,
        error: {
          message: teamMemoryError,
          type: ToolErrorType.INVALID_TOOL_PARAMS,
        },
      };
    }

    // Prior-read enforcement runs BEFORE we read the existing file:
    //  - rejecting a write should not first slurp the entire file
    //    into memory (wasted I/O on every reject), and
    //  - we should not be holding bytes of a file the model never
    //    legitimately saw, even transiently.
    // Mirrors the order in getConfirmationDetails() above.
    //
    // Run unconditionally (not gated on `fileExists`): checkPriorRead
    // re-stats so a file that sprang into existence between
    // isFilefileExists() and here — exactly the TOCTOU window pointed
    // out in review — is now caught and rejected instead of being
    // silently overwritten.
    //
    // 日本語
    // 事前読み取りの強制は、既存ファイルを読む *前に* 実行する:
    //  - 書き込みを拒否するのに、先にファイル全体をメモリに読み込むべきではない（拒否のたびに I/O が無駄になる）。
    //  - モデルが正当に見たことのないファイルのバイト列を、一時的にでも保持すべきではない。
    // 上の getConfirmationDetails() の順序と同じ。
    //
    // `fileExists` の条件に関係なく常に実行する: checkPriorRead は stat し直すので、isFilefileExists() からここまでの間に
    // 突然現れたファイル — まさにレビューで指摘された TOCTOU の窓 — は、黙って上書きされるのではなく、検出され拒否される。
    if (!this.config.getFileReadCacheDisabled()) {
      const decision = await checkPriorRead(
        this.config.getFileReadCache(),
        file_path,
        'overwriting',
      );
      if (!decision.ok) {
        return {
          llmContent: decision.rawMessage,
          returnDisplay: `Error: ${decision.displayMessage}`,
          error: {
            message: decision.rawMessage,
            type: decision.type,
          },
        };
      }
    }

    if (fileExists) {
      try {
        const fileInfo =
          mutation?.original.kind === 'file'
            ? mutation.original.response
            : await this.config
                .getFileSystemService()
                .readTextFile({ path: file_path });
        if (fileInfo._meta?.bom !== undefined) {
          useBOM = fileInfo._meta.bom;
        } else {
          useBOM =
            fileInfo.content.length > 0 &&
            fileInfo.content.codePointAt(0) === 0xfeff;
        }
        detectedEncoding = fileInfo._meta?.encoding || 'utf-8';
        detectedLineEnding = detectLineEnding(fileInfo.content);
        originalContent = fileInfo.content;
        fileExists = true; // File exists and was read （ファイルが存在し、読み取れた）
      } catch (err) {
        if (isNodeError(err) && err.code === 'ENOENT') {
          fileExists = false;
        } else {
          const error = {
            message: getErrorMessage(err),
            code: isNodeError(err) ? err.code : undefined,
          };
          const errorMsg = error.code
            ? `Error checking existing file '${file_path}': ${error.message} (${error.code})`
            : `Error checking existing file: ${error.message}`;
          return {
            llmContent: errorMsg,
            returnDisplay: errorMsg,
            error: {
              message: errorMsg,
              type: ToolErrorType.FILE_WRITE_FAILURE,
            },
          };
        }
      }
    }

    // Post-read freshness re-check. Closes the TOCTOU window between
    // the pre-read checkPriorRead above and the readTextFile that
    // produced `originalContent`: an external write that lands
    // between those two syscalls would otherwise overwrite bytes the
    // model never saw, even though enforcement was supposed to block
    // exactly that.
    //
    // 日本語
    // 読み取り後の鮮度の再確認。上の読み取り前の checkPriorRead と、`originalContent` を生成した readTextFile の間の
    // TOCTOU の窓を閉じる: その 2 つのシステムコールの間に外部からの書き込みが入ると、強制処理がまさに防ぐはずだった
    // 「モデルが見ていないバイト列の上書き」が起きてしまう。
    if (fileExists && !this.config.getFileReadCacheDisabled()) {
      const postDecision = await checkPriorRead(
        this.config.getFileReadCache(),
        file_path,
        'overwriting',
        { expectExisting: true },
      );
      if (!postDecision.ok) {
        debugLogger.warn('post-read TOCTOU rejection (execute)', {
          path: file_path,
          reason: postDecision.type,
        });
        return {
          llmContent: postDecision.rawMessage,
          returnDisplay: `Error: ${postDecision.displayMessage}`,
          error: {
            message: postDecision.rawMessage,
            type: postDecision.type,
          },
        };
      }
    }

    if (!fileExists) {
      const userEncoding = this.config.getDefaultFileEncoding();
      if (userEncoding === FileEncoding.UTF8_BOM) {
        // User explicitly configured UTF-8 BOM for all new files
        // ユーザーがすべての新規ファイルに UTF-8 BOM を明示的に設定している
        useBOM = true;
      } else if (userEncoding === undefined) {
        // No explicit setting: auto-detect based on platform/extension.
        // e.g. .ps1 on Windows with a non-UTF-8 code page needs BOM so
        // PowerShell 5.1 reads the file as UTF-8 instead of the system ANSI page
        // 日本語: 明示的な設定なし: プラットフォーム／拡張子から自動判定する。例えば UTF-8 以外のコードページの Windows 上の .ps1 には BOM が必要で、そうすれば PowerShell 5.1 がシステムの ANSI コードページではなく UTF-8 として読む。
        useBOM = needsUtf8Bom(file_path);
      }
      // else: user explicitly set 'utf-8' (no BOM) — respect it
      // それ以外: ユーザーが 'utf-8'（BOM なし）を明示的に設定している — それを尊重する
      detectedEncoding = undefined;
    }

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
    // check below then rejects the write, we keep an unused-but-correct
    // backup of the pre-overwrite state — not corrupt state.
    //
    // 日本語
    // 編集前の内容のバックアップは、最終の鮮度確認より *前に* 取る。上流の `claude-code/src/tools/FileEditTool` の順序に
    // 合わせており、そちらの同等のブロックには次の明示的なコメントがある:
    //
    //   「これらの await は下のクリティカルセクションの外に置かなければならない — 古さの確認と writeTextContent の間で
    //    制御を譲る（yield）と、並行する編集が割り込めてしまう。」
    //
    // `trackEdit` は `stat` と `copyFile` を行い、大きなファイルでは数百ミリ秒かかることがある。以前の順序では
    // `checkPriorRead` の後、`writeTextFile` の前にこれを実行していたため、既に認識されていた「stat してから書く」窓が、
    // 「隣接する 2 つのシステムコール」から「鮮度確認 → 数秒かかりうるバックアップ → 書き込み」へと広がっていた。
    // そのため、バックアップの窓の中で起きた外部の変更は、書き込みで上書きされる前に検出されなくなっていた。
    //
    // 先にバックアップするのは安全: バックアップは冪等（決定的な `{hash}@v{version}` のファイル名）でスナップショット単位。
    // 下の鮮度確認が書き込みを拒否した場合も、残るのは使われないが正しい上書き前状態のバックアップであり、壊れた状態ではない。
    try {
      await this.config.getFileHistoryService().trackEdit(file_path);
    } catch {
      // File history is best-effort; never block core tool operations.
      // ファイル履歴はベストエフォート。コアのツール操作を決して妨げない。
    }

    // Final pre-write freshness check. The earlier post-read check
    // ran before encoding detection; we re-stat here so an external
    // mutation that lands in the gap between those operations and
    // the writeTextFile below is caught.
    //
    // It does NOT eliminate the race. A concurrent writer that
    // lands between this stat and the writeTextFile call below
    // can still be clobbered. Atomic replacement is not compare-and-swap;
    // the sandbox worker rechecks the prepared version before commit,
    // but strict protection against concurrent writers requires locking.
    //
    // Run unconditionally (not gated on `fileExists`): if the path
    // was absent during the earlier checkPriorRead but a different
    // process creates it before this writeTextFile, the gated form
    // would skip enforcement and silently overwrite a pre-existing
    // file the model never read. ENOENT inside checkPriorRead
    // returns ok:true so the genuine new-file creation path is
    // unchanged.
    //
    // 日本語
    // 書き込み前の最終の鮮度確認。先の読み取り後の確認はエンコーディング検出より前に実行されたので、ここで stat し直し、
    // それらの処理と下の writeTextFile の間の隙間に入った外部の変更を検出する。
    //
    // これで競合が *なくなるわけではない*。この stat と下の writeTextFile 呼び出しの間に入った並行書き込みは、
    // それでも上書きされうる。アトミックな置き換えは比較交換（compare-and-swap）ではない。サンドボックスのワーカーは
    // コミット前に準備したバージョンを再確認するが、並行書き込みを厳密に防ぐにはロックが必要。
    //
    // `fileExists` の条件に関係なく常に実行する: 先の checkPriorRead の時点ではパスが存在しなかったのに、
    // この writeTextFile より前に別プロセスがそれを作った場合、条件付きの形では強制をスキップして、モデルが読んだことの
    // ない既存ファイルを黙って上書きしてしまう。checkPriorRead 内の ENOENT は ok:true を返すので、本当に新規ファイルを
    // 作る経路は変わらない。
    if (!this.config.getFileReadCacheDisabled()) {
      const writeDecision = await checkPriorRead(
        this.config.getFileReadCache(),
        file_path,
        'overwriting',
        // If the file existed when we read it (`fileExists` is still
        // true after readTextFile), ENOENT here means the original
        // target disappeared between the post-read check and now —
        // reject rather than fall through and silently re-create the
        // file from stale bytes. For new-file creation
        // (`fileExists === false`), ENOENT is the expected pre-write
        // state (ok:true → writeTextFile creates).
        //
        // 日本語
        // 読んだ時点でファイルが存在していた（readTextFile 後も `fileExists` が true）なら、ここでの ENOENT は
        // 元の対象が読み取り後の確認から今までの間に消えたことを意味する — 先へ進んで古いバイト列から黙ってファイルを
        // 作り直すのではなく拒否する。新規ファイルの作成（`fileExists === false`）では、ENOENT が想定どおりの
        // 書き込み前の状態（ok:true → writeTextFile が作成する）。
        { expectExisting: fileExists },
      );
      if (!writeDecision.ok) {
        debugLogger.warn('pre-write TOCTOU rejection', {
          path: file_path,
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
    // directories on the failure path (rejected new-file writes
    // would otherwise litter the filesystem with empty mkdir'd
    // ancestors).
    //
    // 日本語
    // 親ディレクトリは、書き込み前の強制チェックに通った *後で* 作る。先に作ると失敗経路で途中のディレクトリが漏れ出す
    // （拒否された新規ファイルの書き込みが、mkdir で作った空の祖先ディレクトリでファイルシステムを散らかしてしまう）。
    const createParent =
      !mutation && !fileExists && !this.config.getShellExecutionSandbox?.();
    if (createParent && !projectMemoryRoot) {
      fs.mkdirSync(dirName, { recursive: true });
    }
    try {
      const writeParams = {
        path: file_path,
        content,
        toolWriteOrigin: 'write_file' as const,
        _meta: {
          bom: useBOM,
          encoding: detectedEncoding,
          lineEnding: detectedLineEnding,
        },
      };
      // 【補足】書き込み経路は 3 つ:
      // - mutation あり: textFileIo のスコープ付き書き込み（コミット後の stats が返る）
      // - プロジェクトメモリ: commitProjectMemoryWrite（エンコード済みバイト列をバージョン確認付きでコミット）
      // - それ以外: writeRuntimeFile（サンドボックス有無に応じた通常の書き込み）
      let committedStats: Stats | undefined;
      if (mutation) {
        committedStats = await mutation.write(writeParams);
      } else if (projectMemoryRoot) {
        await commitProjectMemoryWrite(
          projectMemoryRoot,
          file_path,
          sandboxFileVersion,
          await encodeTextFileContentAsync(
            file_path,
            content,
            writeParams._meta,
          ),
          owner,
        );
      } else {
        await writeRuntimeFile(
          this.config,
          writeParams,
          sandboxFileVersion,
          abortSignal,
        );
      }

      // Track AI contribution for commit attribution.
      // Pass null only when the file truly did not exist before this write;
      // an empty string means the file existed but was empty.
      //
      // 日本語
      // コミット帰属（commit attribution）のために AI の寄与を記録する。
      // 書き込み前にファイルが本当に存在しなかった場合のみ null を渡す。空文字列は「ファイルは存在したが空だった」を意味する。
      if (!mutation && !modified_by_user) {
        CommitAttributionService.getInstance().recordEdit(
          file_path,
          fileExists ? originalContent : null,
          content,
        );
      }

      // Mark the cache entry written, capturing the post-write stats
      // so a follow-up Read sees `lastReadAt < lastWriteAt` and falls
      // through to the full pipeline instead of returning the
      // pre-write placeholder. Best-effort: a stat failure here does
      // not undo the successful write — the next Read will re-stat
      // and either see fresh content or treat the entry as stale.
      //
      // 日本語
      // キャッシュのエントリを書き込み済みとし、書き込み後の stats を記録する。そうすれば後続の Read で
      // `lastReadAt < lastWriteAt` となり、書き込み前のプレースホルダーを返すのではなく完全な処理経路に進む。
      // ベストエフォート: ここで stat に失敗しても成功した書き込みは取り消さない — 次の Read が stat し直し、
      // 新しい内容を見るか、エントリを古いものとして扱う。
      // 【補足】ただし mutation 経路では stats が得られないこと自体を異常とみなし、例外を再送出する。
      let postWriteSizeBytes: number | undefined;
      try {
        if (mutation && !committedStats)
          throw new Error('Scoped file write returned no committed stats.');
        const postWriteStats = mutation
          ? committedStats!
          : fs.statSync(file_path);
        postWriteSizeBytes = postWriteStats.size;
        this.config.getFileReadCache().recordWrite(file_path, postWriteStats);
      } catch (error) {
        if (mutation) throw error;
        // Non-fatal: leaving a stale entry is preferable to failing
        // the user-visible Write on a transient stat failure.
        // 日本語: 致命的ではない: 一時的な stat の失敗でユーザーに見える Write を失敗させるより、古いエントリを残すほうがよい。
      }

      // Generate diff for display result
      // 表示用の結果として差分を生成する
      const fileName = path.basename(file_path);
      // If there was a readError, originalContent in correctedContentResult is '',
      // but for the diff, we want to show the original content as it was before the write if possible.
      // However, if it was unreadable, currentContentForDiff will be empty.
      //
      // 日本語
      // 読み取りエラーがあった場合、correctedContentResult の originalContent は '' になるが、差分には可能なら書き込み前の
      // 元の内容を表示したい。ただし読み取れなかった場合、currentContentForDiff は空になる。
      // 【注意: 実装との差異】このファイルには correctedContentResult という変数は存在しない（過去の実装の名残）。
      // また現在の実装では、ENOENT 以外の読み取りエラーは上で早期リターンするので、ここに来る時点の originalContent は
      // 「読み取れた内容」か「新規ファイル（または消失）による空文字列」のどちらか。
      const currentContentForDiff = originalContent;

      const fileDiff = createPatchSmart(
        fileName,
        currentContentForDiff,
        content,
        'Original',
        'Written',
      );

      // 【補足】diffStat は「AI の提案」と「最終的に書いた内容（ユーザー修正後）」の両方から行数の増減を集計する。
      const originallyProposedContent = ai_proposed_content || content;
      const diffStat = getDiffStat(
        fileName,
        currentContentForDiff,
        originallyProposedContent,
        content,
      );

      const llmSuccessMessageParts = [
        !fileExists
          ? `Successfully created and wrote to new file: ${file_path}.`
          : `Successfully overwrote file: ${file_path}.`,
      ];
      if (modified_by_user) {
        llmSuccessMessageParts.push(
          `User modified the \`content\` to be: ${content}`,
        );
      }
      // 【補足】成果物らしいファイルなら成果物の候補を作り、新規の場合は LLM への応答に「成果物として記録した」旨の
      // リマインダーを付ける（updateOnly は既存成果物の更新のみの場合）。
      const artifact = buildWorkspaceArtifactCandidate(this.config, file_path, {
        recordAsArtifact: this.params.record_as_artifact,
        sizeBytes: postWriteSizeBytes,
      });
      if (artifact && !artifact.updateOnly) {
        llmSuccessMessageParts.push(
          formatRecordArtifactReminder(artifact.workspacePath),
        );
      }

      // Log file operation for telemetry (without diff_stat to avoid double-counting)
      // テレメトリ用にファイル操作をログ記録する（二重計上を避けるため diff_stat は含めない）
      const mimetype = getSpecificMimeType(file_path);
      const programmingLanguage = getLanguageFromFilePath(file_path);
      const extension = path.extname(file_path);
      const operation = !fileExists
        ? FileOperation.CREATE
        : FileOperation.UPDATE;

      const lineCount = content.split('\n').length;
      logFileOperation(
        this.config,
        new FileOperationEvent(
          WriteFileTool.Name,
          operation,
          lineCount,
          mimetype,
          extension,
          programmingLanguage,
        ),
      );

      const displayResult: FileDiff = {
        fileDiff,
        fileName,
        filePath: file_path,
        originalContent,
        newContent: content,
        diffStat,
      };

      // 【補足】llmContent はモデルへ返すテキスト、returnDisplay は UI に表示する差分情報。
      // `...(cond ? {...} : {})` は条件付きでプロパティを追加するスプレッドの定番パターン。
      return {
        llmContent: llmSuccessMessageParts.join(' '),
        returnDisplay: displayResult,
        ...(artifact ? { artifacts: [artifact] } : {}),
      };
    } catch (error) {
      return this.writeFailure(error);
    }
  }
  // 【補足】書き込み失敗時の例外を、エラー種別（ToolErrorType）付きの ToolResult に変換する。
  // Node のエラーコード（EACCES / ENOSPC / EISDIR、サンドボックス時の ESTALE）ごとに分かりやすいメッセージと種別を割り当てる。
  private writeFailure(error: unknown): ToolResult {
    const file_path = this.params.file_path;
    // Capture detailed error information for debugging
    // デバッグ用に詳細なエラー情報を取得する
    let errorMsg: string;
    let errorType = ToolErrorType.FILE_WRITE_FAILURE;

    if (isNodeError(error)) {
      // Handle specific Node.js errors with their error codes
      // Node.js 固有のエラーをエラーコードとともに扱う
      errorMsg = `Error writing to file '${file_path}': ${error.message} (${error.code})`;

      // Log specific error types for better debugging
      // デバッグしやすいよう、特定のエラー種別を記録する
      // 【補足】ESTALE は packages/core/src/sandbox/file-version.ts が「準備時点からファイルが変更された」ことを示すのに使う。
      if (error.code === 'ESTALE' && this.config.getShellExecutionSandbox?.()) {
        errorType = ToolErrorType.FILE_CHANGED_SINCE_READ;
      } else if (error.code === 'EACCES') {
        errorMsg = `Permission denied writing to file: ${file_path} (${error.code})`;
        errorType = ToolErrorType.PERMISSION_DENIED;
      } else if (error.code === 'ENOSPC') {
        errorMsg = `No space left on device: ${file_path} (${error.code})`;
        errorType = ToolErrorType.NO_SPACE_LEFT;
      } else if (error.code === 'EISDIR') {
        errorMsg = `Target is a directory, not a file: ${file_path} (${error.code})`;
        errorType = ToolErrorType.TARGET_IS_DIRECTORY;
      }

      // Include stack trace in debug mode for better troubleshooting
      // 問題の切り分けのため、デバッグモードではスタックトレースも含める
      if (this.config.getDebugMode() && error.stack) {
        debugLogger.debug('Write file error stack:', error.stack);
      }
    } else {
      errorMsg = `Error writing to file: ${getErrorMessage(error)}`;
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

// 【補足】ツール説明（モデルに提示するプロンプトの一部）に埋め込む、成果物自動登録の説明文。packages/core/src/tools/execution-tool.ts からも参照される。
export const WRITE_FILE_ARTIFACT_DESCRIPTION =
  'Artifact-like files such as HTML, PDF, images, notebooks, office documents, CSV, Markdown, JSON, SQL, and Python files are automatically registered as session artifacts. Set record_as_artifact=false for intermediates, such as HTML written only to print a PDF: that does not create an artifact, but one the session already has for the path is still refreshed. Files under .qwen/tmp/ are not registered. Delete intermediates when done.';

/**
 * Implementation of the WriteFile tool logic
 *
 * 日本語
 * WriteFile ツールのロジックの実装。
 * 【補足】BaseDeclarativeTool（ツール名・説明・JSON スキーマを持つ定義）を継承し、ModifiableDeclarativeTool を
 * 実装することで「確認ダイアログで外部エディタを開いてユーザーが内容を修正する」機能に対応する。
 * `implements` は Java と同様のインターフェース実装宣言。
 */
export class WriteFileTool
  extends BaseDeclarativeTool<WriteFileToolParams, ToolResult>
  implements ModifiableDeclarativeTool<WriteFileToolParams>
{
  static readonly Name: string = ToolNames.WRITE_FILE;

  constructor(private readonly config: Config) {
    super(
      WriteFileTool.Name,
      ToolDisplayNames.WRITE_FILE,
      `Writes content to a specified file in the local filesystem. A request to create or generate a file does not establish that the target path is new. Unless the target's absence or current text contents have already been established in this session, you MUST use the ${ToolNames.READ_FILE} tool first; if the file does not exist, then create it. With prior-read enforcement enabled, blind overwrites are rejected. The file_path argument MUST be an absolute path. Always construct it by combining the project root with the file's relative path (e.g. project root '/path/to/project/' + relative 'foo/bar.txt' = '/path/to/project/foo/bar.txt'). If the user provides a relative path, resolve it against the project root first.

${WRITE_FILE_ARTIFACT_DESCRIPTION}

The user has the ability to modify \`content\`. If modified, this will be stated in the response.`,
      Kind.Edit,
      {
        properties: {
          file_path: {
            description:
              "The absolute path to the file to write to (e.g., '/home/user/project/file.txt'). Relative paths are not supported.",
            type: 'string',
          },
          content: {
            description: 'The content to write to the file.',
            type: 'string',
          },
          record_as_artifact: {
            description:
              'Set false to skip creating a session artifact. An artifact the session already has for this path is still refreshed. Defaults to true for artifact-like extensions.',
            type: 'boolean',
          },
        },
        required: ['file_path', 'content'],
        type: 'object',
      },
    );
  }

  protected override validateToolParamValues(
    params: WriteFileToolParams,
  ): string | null {
    // Normalize shell-escaped paths (e.g. "my\ file.txt" → "my file.txt")
    // that may reach the LLM via at-completion or manual typing.
    // 日本語: シェルでエスケープされたパス（例: "my\ file.txt" → "my file.txt"）を正規化する。@ 補完や手入力経由で LLM に届くことがあるため。
    // 【補足】params.file_path を書き換えるので、以降の処理はすべて正規化後のパスを使う。
    const filePath = unescapePath(params.file_path.trim());
    params.file_path = filePath;

    if (!filePath) {
      return `Missing or empty "file_path"`;
    }

    if (!path.isAbsolute(filePath)) {
      return `File path must be absolute: ${filePath}`;
    }
    // 【補足】プロジェクトメモリのインデックスファイル（MEMORY.md）への直接書き込みを拒否する（packages/core/src/memory/project-write.ts）。
    const indexError = projectMemoryIndexWriteError(
      getAutoMemoryRoot(
        this.config.getProjectRoot(),
        this.config.getProjectMemoryOwner?.(),
      ),
      filePath,
      !this.config.getFileSystemService().textFileIo,
    );
    if (indexError) return indexError;

    try {
      if (
        !this.config.getFileSystemService().textFileIo &&
        fs.existsSync(filePath)
      ) {
        const stats = fs.lstatSync(filePath);
        if (stats.isDirectory()) {
          return `Path is a directory, not a file: ${filePath}`;
        }
      }
    } catch (statError: unknown) {
      return `Error accessing path properties for validation: ${filePath}. Reason: ${getErrorMessage(
        statError,
      )}`;
    }

    const teamMemoryError = (
      this.config.getFileSystemService().textFileIo
        ? checkWorkspaceTeamMemorySecrets
        : checkTeamMemorySecrets
    )(filePath, params.content ?? '', this.config.getProjectRoot());
    if (teamMemoryError) {
      return teamMemoryError;
    }

    return null;
  }

  protected createInvocation(
    params: WriteFileToolParams,
  ): ToolInvocation<WriteFileToolParams, ToolResult> {
    return new WriteFileToolInvocation(this.config, params);
  }

  // 【補足】自動承認の分類器（auto classifier: 操作が安全かを LLM で判定する仕組み）に渡す入力を作る。
  // 全文ではなく先頭 300 文字のプレビューとバイト数だけを渡してトークンを節約する。
  override toAutoClassifierInput(
    params: WriteFileToolParams,
  ): Record<string, unknown> {
    const content = params.content ?? '';
    // 300-char window for the same reason as EditTool's projection —
    // out-of-workspace writes need enough headroom for the classifier
    // to spot a malicious registry / shell / env line hidden behind
    // a benign prefix.
    // 日本語: EditTool の投影と同じ理由で 300 文字の窓にしている — ワークスペース外への書き込みでは、無害な前置きの後ろに隠れた悪意のあるレジストリ／シェル／環境変数の行を分類器が見つけられるだけの余裕が必要。
    return {
      file_path: params.file_path,
      byte_count: Buffer.byteLength(content, 'utf8'),
      content_preview: content.slice(0, 300),
      content_truncated: content.length > 300,
    };
  }

  // 【補足】ModifiableDeclarativeTool の実装。確認ダイアログで「修正（Modify）」を選んだときに、
  // 現在の内容と提案内容をエディタで開き、ユーザーが編集した結果から新しいパラメータを作るための関数群を返す。
  // createUpdatedParams は元の提案を ai_proposed_content に退避し、modified_by_user を true にする。
  getModifyContext(
    _abortSignal: AbortSignal,
  ): ModifyContext<WriteFileToolParams> {
    return {
      getFilePath: (params: WriteFileToolParams) => params.file_path,
      getCurrentContent: async (params: WriteFileToolParams) => {
        const observation = await this.config
          .getFileSystemService()
          .textFileIo?.inspect(params.file_path, _abortSignal);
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
      getProposedContent: async (params: WriteFileToolParams) => params.content,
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
