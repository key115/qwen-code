/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseSdkInputBlock } from '@qwen-code/core';

/**
 * Pure headless 会话：`-p` 一次性 prompt，输出 text/json；也支持文档承诺的
 * `--input-format stream-json` 结构化输入与 `--output-format stream-json` 帧输出。
 *
 * 由 Framework 在 init 阶段创建并注入已启动的 ThreadManager；`run()` 打开会话、
 * 装配执行内核、接管输入输出并收尾。
 *
 * 日本語
 * Pure headless（純粋な非対話モード）のセッション。`-p` による 1 回限りのプロンプトを実行し、text/json で出力する。
 * ドキュメントで約束している `--input-format stream-json` による構造化入力と、
 * `--output-format stream-json` によるフレーム出力にも対応する。
 *
 * Framework が init 段階で生成し、起動済みの ThreadManager を注入する。`run()` はセッションを開き、
 * 実行カーネルを組み立て、入出力を引き受け、最後に後始末をする。
 */

// 【補足】このファイルの役割: `qwen -p "..."` や `echo ... | qwen` のような非対話実行の本体。
// 生成元は framework/headlessAppFramework.ts の createSession()、実行は startup/options/headless.ts の
// `session.run()`。製品側は headless.ts 経由でこのクラスを継承し、protected メソッド
// （validateCompatibility / decorateInitMessage / applyStartupModel 等）を上書きして独自処理を足せる。
// 全体の流れ（run()）:
//   1. 終了コードのリセットと引数の組み合わせチェック（initInput）
//   2. セッションを開く（openSession: 再開情報の解決 → ThreadManager.open → worktree/モデル等の準備）
//   3. text 入力なら 1 ターンだけ実行（runTextTurn）、stream-json 入力なら stdin の行ごとにターン実行
//   4. 結果を出力形式（text / json / stream-json）に合わせて書き、終了コードを決める
//   5. finally で権限チャネル・セッション・ThreadManager を閉じ、exitHeadlessMode() で終了
// ターンの完了は「result 型メッセージ（または turnFailed イベント）を受け取ったとき」で判定し、
// TurnWaiter（自前の Promise と resolve の組）で submitTurn() の呼び出し側に結果を返す。

import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import {
  BRAND_CLI_BIN,
  FatalError,
  FatalInputError,
  ExitCodes,
  ForkSessionService,
  TranscriptStore,
  OutputFormat,
  buildTurnFailureResult,
  createWorkingStdio,
  getResultErrorCode,
  ndjsonSafeStringify,
  runLogger,
  writeToStderr,
  type SDKSystemMessage,
  type BackgroundWindDownPolicy,
  type Config,
  type SDKMessage,
  type SessionResumeData,
} from '@qwen-code/core';
import type { CliArgs } from '../config/config.js';
import type { LoadedSettings } from '../config/settings.js';
import type { WorktreeStartupRequest } from '../utils/worktreeStartupRequest.js';
import { applyWorktreeStartupRequest } from '../utils/worktreeStartupRequest.js';
import { applyResumeWorktreeState } from '../utils/applyResumeWorktreeState.js';
import { restoreRuntimeConfigFromResumeData } from '../utils/resumeModel.js';
import { isStdioPermissionPromptTool } from '../utils/headlessPermissionPrompt.js';
import { initializeOutputListenersAndFlush } from '../utils/outputListeners.js';
import { readStdin } from '../utils/readStdin.js';
import {
  buildErrorResultMessage,
  formatResultErrorMessage,
} from '../utils/errors.js';
import {
  setStreamJsonResultExitCode,
  writeHeadlessTextResult,
} from '../utils/nonInteractiveOutput.js';
import {
  exitHeadlessMode,
  resetHeadlessExitCode,
  HeadlessStartupAbort,
} from './exit.js';
import type {
  ThreadCallContext,
  ThreadCanUseToolDecision,
  ThreadCanUseToolRequest,
  ThreadEvent,
  ThreadEventSink,
  ThreadHost,
  ThreadHostRequests,
  ThreadReverseRequestOptions,
} from '../thread-manager/thread-session/contract/hostContext.js';
import type { ThreadUserMessage } from '../thread-manager/thread-session/contract/threadSessionTypes.js';
import { SessionPhaseLog } from '../thread-manager/thread-session/phase-log/sessionPhaseLog.js';
import type { ThreadManager } from '../thread-manager/threadManager.js';
import {
  applyUpdatedPermissions,
  createNamedToolAskHandler,
} from './permission.js';
import { StdioPermissionChannel } from './controlStream.js';
import { StreamJsonOutput } from './streamJsonOutput.js';
import { resolveHeadlessResume } from './sessionResume.js';
import { prepareHeadlessSession } from './startup.js';
import { createStartupModelApplier } from '../startup/applyStartupModel.js';
import { ToolFailureLog } from './toolFailureLog.js';
import { readPrintBackgroundWindDownPolicy } from './backgroundWindDownPolicy.js';

// 【補足】コンストラクター引数。inheritedWorktreeRequest は、起動前段で既に決まった git worktree 作成要求を
// 引き継ぐためのもの（無ければ --worktree 引数から作る）。
export interface HeadlessSessionParams {
  readonly settings: LoadedSettings;
  readonly cliArgs: CliArgs;
  readonly threadManager: ThreadManager;
  readonly workspaceRoot: string;
  readonly inheritedWorktreeRequest?: WorktreeStartupRequest;
}

type HeadlessResultMode = 'text' | 'json';

// 【補足】1 ターン分の完了待ち。外部から resolve を呼べる Promise（いわゆる deferred）。
// Java の CompletableFuture に相当する使い方をしている。
type TurnWaiter = {
  promise: Promise<SDKMessage>;
  resolve: (message: SDKMessage) => void;
};

/** 纯 headless 对 /plan 的固定拒绝文案与退出语义。 （pure headless で /plan コマンドを拒否するときの固定文言と終了時の扱い） */
const PLAN_MODE_UNAVAILABLE_MESSAGE =
  'Plan mode is not available in headless mode.';
const PLAN_COMMAND_PATTERN = /^\/plan(\s|$)/;

function isPlanCommand(input: string): boolean {
  return PLAN_COMMAND_PATTERN.test(input.trim());
}

/** 落盘类错误：text 输出额外把原始错误打到 stderr。 （ディスク書き込み系のエラーコード。text 出力のときは元のエラーを追加で stderr にも出す） */
const FILESYSTEM_ERROR_CODES = new Set([
  'EPERM',
  'EACCES',
  'EEXIST',
  'ENOTDIR',
  'ENOENT',
  'ENOSPC',
  'EROFS',
  'EBUSY',
  'EISDIR',
  'EMFILE',
  'ENFILE',
]);

function isFilesystemError(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null
      ? (error as { code?: unknown }).code
      : undefined;
  return typeof code === 'string' && FILESYSTEM_ERROR_CODES.has(code);
}

export class HeadlessSession {
  // 【補足】主なフィールド:
  //   - outputFormat / resultMode: 出力形式。resultMode は stream-json 以外のときの最終結果の書き方（text か json）。
  //   - streamJsonInput / streamJsonOutput: stream-json の入力・出力を使うか（出力はオブジェクトの有無で判定）。
  //   - permissionChannel: `--permission-prompt-tool stdio` 時の stdin/stdout 権限チャネル。
  //   - openedSessionId / host: ThreadManager.open() で得たセッション ID と、セッションに渡すホスト（イベント受信・逆方向リクエスト処理）。
  //   - turnWaiter: 実行中ターンの完了待ち（同時に 1 つだけ）。
  //   - pendingFork: --fork-session で作った複製履歴。初期化に失敗したら finish() で削除（ロールバック）する。
  private readonly toolFailureLog = new ToolFailureLog();
  protected readonly outputFormat: OutputFormat;
  private readonly resultMode: HeadlessResultMode;
  private readonly streamJsonInput: boolean;
  private readonly streamJsonOutput: StreamJsonOutput | undefined;
  private permissionChannel: StdioPermissionChannel | undefined;
  private readonly manager: ThreadManager;
  private openedSessionId: string | undefined;
  private host: ThreadHost | undefined;
  private turnWaiter: TurnWaiter | undefined;
  private stdinText: string | undefined;
  private stdoutErrorHandler: ((error: Error) => void) | undefined;
  private finished = false;
  private pendingFork:
    | {
        projectRoot: string;
        sessionId: string;
        sessionPath: string;
      }
    | undefined;

  constructor(private readonly params: HeadlessSessionParams) {
    this.manager = params.threadManager;
    // 【補足】出力形式の優先順位: CLI 引数 --output-format → 設定 output.format → 既定 TEXT。
    this.outputFormat = (params.cliArgs.outputFormat ??
      (params.settings.merged.output as { format?: OutputFormat } | undefined)
        ?.format ??
      OutputFormat.TEXT) as OutputFormat;
    this.resultMode = this.outputFormat === OutputFormat.JSON ? 'json' : 'text';
    this.streamJsonInput = params.cliArgs.inputFormat === 'stream-json';
    this.streamJsonOutput =
      this.outputFormat === OutputFormat.STREAM_JSON
        ? new StreamJsonOutput(
            (line) => {
              createWorkingStdio().stdout.write(line);
            },
            {
              getSessionId: () => this.sessionId,
              decorateInitMessage: (message, version) =>
                this.decorateInitMessage(message, version),
              includeHookEvents: params.cliArgs.includeHookEvents === true,
              replayUserMessages: params.cliArgs.replayUserMessages === true,
            },
          )
        : undefined;
  }

  // 【補足】headless 実行のエントリーポイント。最後に exitHeadlessMode() でプロセスを終了するため、
  // 正常時もこのメソッドから呼び出し元へは実質的に戻らない。
  // try/catch/finally の役割:
  //   - catch: 起動中断（HeadlessStartupAbort）と stream-json での予期しない失敗は、ここで result フレームを書いて吸収する。
  //            それ以外（text 出力時のエラーや FatalError）は再 throw して入口側のエラー処理（stderr + 終了コード）に任せる。
  //   - finally: 成否に関係なく権限チャネルと stdout エラーハンドラーを外し、セッションを閉じる。
  async run(): Promise<void> {
    resetHeadlessExitCode();
    this.validateCompatibility();
    await this.initInput();
    initializeOutputListenersAndFlush({
      skipUserFeedback: this.streamJsonOutput !== undefined,
    });
    this.installStdoutErrorHandler();
    try {
      await this.openSession();
      if (
        !this.streamJsonInput &&
        isStdioPermissionPromptTool(this.params.cliArgs.permissionPromptTool)
      ) {
        this.startPermissionConnection();
      }
      if (this.streamJsonInput) {
        await this.runStreamJsonInput();
      } else {
        await this.runTextTurn();
      }
    } catch (error) {
      if (error instanceof HeadlessStartupAbort) {
        this.renderStartupFailure(error.failure);
      } else if (
        this.streamJsonOutput &&
        this.openedSessionId &&
        !(error instanceof FatalError)
      ) {
        // stream-json 的会话级意外失败以单帧 result 收尾；text 与 FatalError
        // 仍走入口的错误出口（stderr + 对应退出码）。
        //
        // 日本語
        // stream-json でのセッション単位の予期しない失敗は、result フレーム 1 つで締めくくる。
        // text 出力と FatalError は、従来どおり入口のエラー出口（stderr ＋ 対応する終了コード）を通す。
        this.renderSessionFailure(error);
      } else {
        throw error;
      }
    } finally {
      this.permissionChannel?.close();
      this.permissionChannel = undefined;
      this.removeStdoutErrorHandler();
      try {
        await this.finish();
      } finally {
        this.toolFailureLog.clear();
      }
    }
    await exitHeadlessMode();
  }

  /** 读取输入并校验只有 stream-json 输出才支持的选项；入口不再做特判。 （入力を読み込み、stream-json 出力でしか使えないオプションの組み合わせを検証する。入口側ではもう個別判定しない） */
  private async initInput(): Promise<void> {
    const streamJsonOutput = this.outputFormat === OutputFormat.STREAM_JSON;
    // 参数组合错误固定带 Error: 前缀与句号，退出码 1。
    // 引数の組み合わせエラーは必ず「Error: 」接頭辞と末尾の句点を付け、終了コード 1 にする。
    if (this.streamJsonInput && !streamJsonOutput) {
      throw new FatalError(
        'Error: --input-format=stream-json requires output-format=stream-json.',
        1,
      );
    }
    if (this.params.cliArgs.includePartialMessages && !streamJsonOutput) {
      throw new FatalError(
        'Error: --include-partial-messages requires --print and --output-format=stream-json.',
        1,
      );
    }
    // 仅在 stream-json 输入输出同时开启时回显用户消息。
    // ユーザーメッセージのエコーは、stream-json の入力と出力が両方有効なときだけ行う。
    if (
      this.params.cliArgs.replayUserMessages &&
      !(this.streamJsonInput && streamJsonOutput)
    ) {
      throw new FatalError(
        'Error: --replay-user-messages requires both --input-format=stream-json and --output-format=stream-json.',
        1,
      );
    }
    // hook 三帧由 StreamJsonOutput 转发。
    // フックの 3 種のフレームは StreamJsonOutput が転送する。
    // 【補足】直下の判定は --bare（セッション制御専用の最小モード【推測】）の組み合わせチェック。
    if (
      this.params.cliArgs.bare === true &&
      !(this.streamJsonInput && streamJsonOutput)
    ) {
      throw new FatalInputError(
        'bare_session_control_only: --bare requires --input-format stream-json --output-format stream-json; ordinary prompts are not supported',
      );
    }
    if (
      this.streamJsonInput &&
      isStdioPermissionPromptTool(this.params.cliArgs.permissionPromptTool)
    ) {
      throw new FatalError(
        '--permission-prompt-tool stdio cannot be combined with --input-format stream-json',
        1,
      );
    }
    if (this.streamJsonInput) return;

    // stdio 权限工具下 stdin 属于控制通道，不能当 prompt 读。
    // stdio 権限ツール使用時は stdin が制御チャネルになるので、プロンプトとして読んではならない。
    // 【補足】TTY（端末）でない＝パイプやリダイレクトで入力が来ている場合だけ stdin を読む。
    if (
      !process.stdin.isTTY &&
      !isStdioPermissionPromptTool(this.params.cliArgs.permissionPromptTool)
    ) {
      this.stdinText = (await readStdin()) || undefined;
    }
  }

  /** 文本输入由会话自己的 Config 组装：argv prompt + session agent 的 initialPrompt，再拼 stdin。 （テキスト入力はセッション自身の Config から組み立てる: 引数のプロンプト＋セッションエージェントの initialPrompt に、stdin を連結する） */
  // 【補足】stdin とプロンプトの両方があれば「stdin の内容 → 空行 → プロンプト」の順に連結する。
  // 例: `cat log.txt | qwen -p "要約して"` → ログ本文の後に指示が続く 1 つの入力になる。
  private composeTextInput(): string {
    const prompt = this.currentConfig().getEffectiveQuestion() ?? '';
    const stdin = this.stdinText;
    if (!stdin) return prompt;
    return prompt ? `${stdin}\n\n${prompt}` : stdin;
  }

  protected get sessionId(): string {
    if (!this.openedSessionId) {
      throw new Error('headless session is not opened');
    }
    return this.openedSessionId;
  }

  /** 产品层读会话自己的 Config；它由 ThreadManager 从 argv 装配，不是入口 Config。 （製品層はセッション自身の Config を読む。これは ThreadManager が argv から組み立てたもので、入口の Config ではない） */
  protected get settings(): LoadedSettings {
    return this.params.settings;
  }

  protected get cliArgs(): CliArgs {
    return this.params.cliArgs;
  }

  // 【補足】セッションごとの Config を返す。セッションを開く前に呼ぶと例外になる。
  protected currentConfig(): Config {
    const session = this.manager?.get(this.sessionId);
    if (!session) {
      throw new Error('headless session is not initialized');
    }
    return session.requireConfig();
  }

  /** `adoptProcessAuth` 消费的进程运行期选项。 （製品層の `adoptProcessAuth` が使う、プロセス実行時のオプション。現状は --proxy のみ） */
  protected get authRuntime(): { proxy?: string } {
    return {
      ...(this.params.cliArgs.proxy
        ? { proxy: this.params.cliArgs.proxy }
        : {}),
    };
  }

  // 【補足】セッションを開いて実行可能な状態まで準備する。手順:
  //   1. resolveHeadlessResume(): --continue / --resume / --fork-session の再開データを解決
  //   2. fork した場合は pendingFork に記録（初期化前に失敗したら finish() で複製を消す）
  //   3. ThreadManager.open(): セッション生成（再開データ・起動モード・バックグラウンド終了ポリシー等を渡す）
  //   4. ホスト生成、再開 transcript の書き込み可否チェック、再開時の設定と worktree の復元
  //   5. prepareHeadlessSession()（fast hooks）、起動モデルの適用、init フレーム用のモデル表示名の取得
  protected async openSession(): Promise<void> {
    const resumedSessionData = await resolveHeadlessResume({
      cliArgs: this.params.cliArgs,
      workspaceRoot: this.params.workspaceRoot,
    });
    // The resolver creates these artifacts in this invocation. Keep ownership
    // until initialization succeeds; Manager only borrows the resume data.
    // これらは今回の呼び出しで解決処理が作った成果物。初期化が成功するまで
    // 所有権を持ち続け、Manager には再開用データを貸すだけにする。
    if (
      this.params.cliArgs.forkSession &&
      resumedSessionData?.forkTranscriptPath &&
      resumedSessionData.sourceSessionId &&
      resumedSessionData.sourceSessionId !== resumedSessionData.sessionId &&
      resumedSessionData.transcriptProjectRoot
    ) {
      this.pendingFork = {
        projectRoot: resumedSessionData.transcriptProjectRoot,
        sessionId: resumedSessionData.sessionId,
        sessionPath: resumedSessionData.forkTranscriptPath,
      };
    }
    // 恢复/续接沿用源会话身份；fork 沿用 builder 生成的 fork id（与旧入口一致）。
    // 再開・継続では元セッションの ID を引き継ぐ。fork ではビルダーが生成した fork 用 ID を使う（旧入口と同じ）。
    const declaredSessionId =
      this.params.cliArgs.sessionId ?? resumedSessionData?.sessionId;
    try {
      this.openedSessionId = await this.manager.open({
        ...(declaredSessionId === undefined
          ? {}
          : { sessionId: declaredSessionId }),
        cwd: this.params.workspaceRoot,
        cliArgs:
          resumedSessionData && this.params.cliArgs.resume !== undefined
            ? { ...this.params.cliArgs, resume: resumedSessionData.sessionId }
            : this.params.cliArgs,
        ...(resumedSessionData?.sessionPath
          ? { resumeTranscriptPath: resumedSessionData.sessionPath }
          : {}),
        ...(resumedSessionData?.resumeCandidate
          ? { resumeCandidate: resumedSessionData.resumeCandidate }
          : {}),
        ...(resumedSessionData?.forkTranscriptPath &&
        resumedSessionData.transcriptReadState
          ? {
              resumeData: {
                ...resumedSessionData,
                resumeState: resumedSessionData.transcriptReadState,
                sourceSessionId:
                  resumedSessionData.sourceSessionId ??
                  resumedSessionData.sessionId,
                fileHistorySnapshots:
                  resumedSessionData.fileHistorySnapshots ?? [],
              },
            }
          : {}),
        // headless 的 resume/fork 前置链（buildResumedSessionData）已把 fork 副本落盘；
        // Manager 只接收「已是 fork 产物」的事实，不重复 fork。
        //
        // 日本語
        // headless の resume/fork 前処理（buildResumedSessionData）が fork の複製を既にディスクへ書き出している。
        // Manager は「既に fork 済みの成果物である」という事実だけを受け取り、fork を重ねて行わない。
        forked: this.params.cliArgs.forkSession === true,
        startupMode: 'headless',
        backgroundWindDownPolicy: this.backgroundWindDownPolicy(),
        ...(declaredSessionId === undefined
          ? {}
          : { phaseLog: new SessionPhaseLog(declaredSessionId) }),
      });
    } finally {
      // 【補足】open の成否に関わらず、再開の試行（ロック等の資源を持つ【推測】）を終了させる。
      resumedSessionData?.resumeAttempt?.finish();
    }
    this.host = this.createThreadHost();
    // 在首个 append 前打开 resume transcript；不可写时在会话 init 之前失败。
    // 这里用一次 append 打开复刻该时序。
    //
    // 日本語
    // 最初の追記（append）より前に再開対象の transcript を開き、書き込めなければセッションの init 前に失敗させる。
    // ここでは追記モードで一度開くことで、その順序を再現している。
    await this.assertResumeTranscriptWritable(resumedSessionData?.sessionPath);
    await this.applyResumeAndWorktreeState(
      resumedSessionData,
      this.resolveWorktreeStartupRequest(),
    );
    await prepareHeadlessSession({
      config: this.currentConfig(),
      settings: this.params.settings,
      cliArgs: this.params.cliArgs,
    });
    await this.applyStartupModel();
    await this.recordModelDisplayName();
  }

  /** 本地入口在初始恢复完成后校正启动模型；产品子类自行决定认证后的时机。 （ローカル入口では初期の再開処理が終わった後に起動モデル〔-m 指定〕を適用する。製品のサブクラスは認証後など適用時期を自分で決める） */
  protected async applyStartupModel(): Promise<void> {
    await createStartupModelApplier(this.cliArgs.model)(this.currentConfig());
  }

  /**
   * init 帧的 model 用展示名：会话快照只带内部 key，装配期查成展示名；
   * 查询失败或自定义 provider 模型保留内部 key。
   *
   * 日本語
   * init フレームの model には表示名を使う。セッションのスナップショットは内部キーしか持たないので、
   * 組み立て段階で表示名を引いておく。取得に失敗した場合や独自プロバイダーのモデルは内部キーのままにする。
   * 【補足】stream-json 出力でなければ init フレームを出さないので何もしない。失敗はデバッグログのみで握りつぶす。
   */
  private async recordModelDisplayName(): Promise<void> {
    const output = this.streamJsonOutput;
    if (output === undefined) return;
    const config = this.currentConfig();
    const modelKey = config.getModel() || 'auto';
    try {
      const model = await config.getModelProviderManager().getModel(modelKey);
      if (model?.displayName) {
        output.recordModelDisplayName(modelKey, model.displayName);
      }
    } catch (error) {
      runLogger.debug('[headless] resolve model display name failed', {
        sessionId: this.sessionId,
        modelKey,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * 恢复会话的 transcript 是否可追加；不可写时在 init 帧与任何 turn 之前抛出。
   *
   * 日本語
   * 再開するセッションの transcript に追記できるかを確認する。書き込めなければ、init フレームやターンより前に例外を投げる。
   * 【補足】セッションの永続化が無効なら書き込まないのでチェック不要。open(path, 'a') は追記モードで開くだけで内容は変えない。
   */
  private async assertResumeTranscriptWritable(
    filePath: string | undefined,
  ): Promise<void> {
    if (filePath === undefined) return;
    if (!this.currentConfig().getSessionPersistence()) return;
    const handle = await open(filePath, 'a');
    await handle.close();
  }

  // 【補足】git worktree の作成要求を決める。親から引き継いだ要求を優先し、無ければ --worktree <name> から作る。
  private resolveWorktreeStartupRequest(): WorktreeStartupRequest | undefined {
    if (this.params.inheritedWorktreeRequest) {
      return this.params.inheritedWorktreeRequest;
    }
    const name = this.params.cliArgs.worktree;
    if (name === undefined) return undefined;
    return {
      kind: 'create',
      name,
      originalCwd: this.params.workspaceRoot,
    };
  }

  // 【補足】再開データに含まれる実行時設定（モデル等）を Config に戻し、必要なら worktree の状態を復元・作成する。
  private async applyResumeAndWorktreeState(
    resumed: SessionResumeData | undefined,
    worktreeStartupRequest: WorktreeStartupRequest | undefined,
  ): Promise<void> {
    const session = this.manager.requireSession(this.sessionId);
    const config = session.requireConfig();
    if (resumed) {
      restoreRuntimeConfigFromResumeData(config, resumed);
    }
    if (!resumed?.worktreeSession && !worktreeStartupRequest) {
      return;
    }
    // transcript writer 与 runtime binding 由 runner 建立；worktree 恢复需要它们。
    // transcript の書き込み器とランタイムの紐付けは runner（クエリ実行器）が作る。worktree の復元にはそれらが必要。
    await session.getQueryRunner();
    if (resumed) {
      await applyResumeWorktreeState(
        config,
        resumed.worktreeSession,
        config.recordWorktreeState.bind(config),
      );
    }
    if (worktreeStartupRequest) {
      await applyWorktreeStartupRequest(config, worktreeStartupRequest, {
        record: config.recordWorktreeState.bind(config),
      });
    }
  }

  /** 进程内 initialize：没有 wire 握手，直接完成会话装配。 （プロセス内での initialize。通信上のハンドシェイクは無く、直接セッションの組み立てを完了させる） */
  // 【補足】初期化に成功したら --name のタイトルを保存し、pendingFork を消す（以後は fork を残す＝ロールバックしない）。
  // stream-json 出力の init フレームはこの初期化の中でセッションスナップショットとして発行される【推測】。
  private async initializeSession(): Promise<void> {
    const session = this.manager.requireSession(this.sessionId);
    const result = await this.manager.initialize(
      this.callContext(session.signal),
      this.sessionId,
      this.params.cliArgs.includePartialMessages
        ? { includePartialMessages: true }
        : {},
    );
    await result.afterResponseSent();
    await this.persistInitialTitle();
    this.pendingFork = undefined;
  }

  private async persistInitialTitle(): Promise<void> {
    const title = this.params.cliArgs.name;
    if (!title) return;
    try {
      await this.currentConfig().persistSessionTitle(title);
    } catch (error) {
      runLogger.warn('[headless] persist initial session title failed', {
        sessionId: this.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private callContext(signal: AbortSignal): ThreadCallContext {
    if (!this.host) {
      throw new Error('headless session host is not initialized');
    }
    return { signal, host: this.host };
  }

  // 【補足】後始末。1 回だけ実行される（finished フラグ）。
  //   1. セッションを閉じる → 2. ThreadManager を停止（書き込み器の書き出し完了＝writersDrained）
  //   3. 初期化前に終わった fork があれば、その複製ファイルを削除してロールバックする。
  //      ただし停止が不完全で書き込み中の可能性があるときは、壊さないよう削除せず残す。
  // 各段階の失敗は警告ログだけにして、後続の後始末を続ける。
  protected async finish(): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    const sessionId = this.openedSessionId;
    let writersDrained = sessionId === undefined;
    if (sessionId) {
      try {
        await this.manager.close(sessionId);
      } catch (error) {
        runLogger.warn('[headless] close session failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    try {
      await this.manager.shutdown();
      writersDrained = true;
    } catch (error) {
      runLogger.warn('[headless] shutdown manager failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const fork = this.pendingFork;
    this.pendingFork = undefined;
    if (fork && !writersDrained) {
      runLogger.warn('[headless] preserving fork after incomplete shutdown', {
        sessionId: fork.sessionId,
      });
      return;
    }
    if (fork) {
      const store = new TranscriptStore();
      try {
        await new ForkSessionService(store).deleteForkArtifacts(fork);
      } catch (error) {
        runLogger.warn('[headless] rollback fork failed', {
          sessionId: fork.sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        await store.close();
      }
    }
  }

  /** Product metadata is added at the output boundary. */
  // 製品のメタデータは出力する時点で加える。
  protected decorateInitMessage(
    _message: SDKSystemMessage,
    _version: string,
  ): void {}

  /** Product layers reject legacy SDK worker entrypoints here; the base ignores them. */
  // 製品層ではここで旧 SDK ワーカーの入口を拒否する。基底の実装は無視する。
  protected validateCompatibility(): void {}

  /** Print sessions use the branded wait override, or the default bounded shutdown. */
  // 出力専用セッションではブランド別の待機上限を使い、指定がなければ既定の時間内に終了する。
  protected backgroundWindDownPolicy(): BackgroundWindDownPolicy {
    return readPrintBackgroundWindDownPolicy();
  }

  // 【補足】stdio 権限チャネルを開始する。stdin を直接渡さず PassThrough に pipe するのは、
  // チャネル側の readline が stdin を独占・終了させないよう間に緩衝を挟むため【推測】。
  private startPermissionConnection(): void {
    const input = new PassThrough();
    if (!process.stdin.readableEnded) {
      process.stdin.pipe(input);
    }
    this.permissionChannel = new StdioPermissionChannel(
      input,
      createWorkingStdio().stdout,
      this.sessionId,
    );
  }

  /** Framework 用它把 Manager 的 createHost 接到会话上。 （Framework はこれを使って Manager の createHost をセッションに接続する。headlessAppFramework.ts の provideHost から呼ばれる） */
  // 【補足】ThreadHost はセッション（エージェント実行側）からホスト（このクラス）への窓口で、2 つの役割を持つ:
  //   - events.emit: セッションからのイベント受信。ツール失敗ログ・stream-json 出力に流し、
  //     result メッセージや turnFailed でターン完了（resolveTurn）とする。
  //   - requests: セッションからホストへの逆方向リクエスト。権限確認（canUseTool）以外の
  //     elicit・フックコールバック・SDK MCP 等は headless では使えないので、キャンセルや例外を返す。
  // 一度作ったら同じインスタンスを返す（キャッシュ）。
  createThreadHost(): ThreadHost {
    if (this.host) return this.host;
    const permissionPromptTool = this.params.cliArgs.permissionPromptTool;
    const namedPermissionPromptTool =
      permissionPromptTool && !isStdioPermissionPromptTool(permissionPromptTool)
        ? permissionPromptTool
        : undefined;
    const events: ThreadEventSink = {
      emit: (event: ThreadEvent) => {
        if (event.kind === 'threadMessage') {
          this.toolFailureLog.observe(event.message);
        }
        this.streamJsonOutput?.handle(event);
        if (event.kind === 'threadMessage' && event.message.type === 'result') {
          this.resolveTurn(event.message);
          return;
        }
        if (event.kind === 'turnFailed') {
          // text 输出对落盘失败是双通道：stdout 出合成 result，stderr 另打一条
          // critical error；json / stream-json 只有 result。
          //
          // 日本語
          // text 出力ではディスク書き込み失敗を 2 経路で伝える: stdout には合成した result、stderr には別途
          // critical error を出す。json / stream-json では result だけを出す。
          if (
            this.streamJsonOutput === undefined &&
            this.resultMode === 'text' &&
            isFilesystemError(event.error)
          ) {
            this.writeCriticalErrorToStderr(event.error);
          }
          const failure = buildTurnFailureResult(
            this.sessionId,
            event.error,
          ) as unknown as SDKMessage;
          this.streamJsonOutput?.writeMessage(failure);
          this.resolveTurn(failure);
        }
      },
    };
    const requests: ThreadHostRequests = {
      // 没有提示工具时不给回调：会话按「没人可问」走 hook-only 串行裁决，而不是拿到
      // 一个立刻 deny 的回调，把 PermissionRequest hook 的 allow 裁决抢掉。
      //
      // 日本語
      // 権限確認ツールが無いときはコールバックを渡さない（undefined）。そうするとセッションは「問い合わせ先が無い」
      // ものとして、フックだけで順に判定する。即座に deny するコールバックを渡してしまうと、
      // PermissionRequest フックが出した allow 判定を横取りして潰してしまうため。
      // 【補足】3 通り: 名前付きツール → createNamedToolAskHandler、stdio → 制御チャネル経由、それ以外 → undefined。
      canUseTool: namedPermissionPromptTool
        ? createNamedToolAskHandler({
            getConfig: () => this.currentConfig(),
            permissionPromptToolName: namedPermissionPromptTool,
          })
        : isStdioPermissionPromptTool(permissionPromptTool)
          ? (request, options) => this.askOverControlChannel(request, options)
          : undefined,
      permissionPromptChannel:
        namedPermissionPromptTool === undefined
          ? 'stdio_control'
          : 'named_tool',
      hiddenToolName: namedPermissionPromptTool,
      elicit: async () => ({ action: 'cancel' }),
      runHookCallback: async () => {
        throw new Error('Hook callbacks are not available in headless mode.');
      },
      getModelPolicy: async () => {
        throw new Error('Model policy is not available in headless mode.');
      },
      resolveSessionArtifacts: async () => null,
      // 内核原始错误：text 输出对落盘失败额外打 stderr critical error。
      // カーネル（実行エンジン）が報告する元のエラー。text 出力でディスク書き込み失敗なら、stderr に critical error を追加で出す。
      reportQueryError: (error) => {
        if (
          this.streamJsonOutput === undefined &&
          this.resultMode === 'text' &&
          isFilesystemError(error)
        ) {
          this.writeCriticalErrorToStderr(error);
        }
      },
      sendMcpMessage: async () => {
        throw new Error('SDK MCP is not available in headless mode.');
      },
      shouldGenerateMemory: async () => false,
      shouldReviewSkillEvolution: async () => false,
    };
    this.host = { events, requests };
    return this.host;
  }

  // 【補足】stdio 権限チャネルで問い合わせ、応答に権限ルール更新があれば Config に反映してから判定を返す。
  private async askOverControlChannel(
    request: ThreadCanUseToolRequest,
    options?: ThreadReverseRequestOptions,
  ): Promise<ThreadCanUseToolDecision> {
    if (!this.permissionChannel) {
      return {
        behavior: 'deny',
        message: 'Permission channel is not available.',
        interrupt: false,
      };
    }
    const result = await this.permissionChannel.requestCanUseTool(request, {
      signal: options?.signal,
    });
    applyUpdatedPermissions(this.currentConfig(), result.updatedPermissions);
    return result.decision;
  }

  /**
   * 文本输入的一轮：空 prompt 只记运行日志、stderr 保持干净、退出码 42；
   * /plan 按固定文案拒绝。
   *
   * 日本語
   * テキスト入力での 1 ターン。プロンプトが空なら運用ログに記録するだけで stderr は汚さず、終了コード 42 にする。
   * /plan は固定文言で拒否する。
   * 【補足】42 は ExitCodes.FATAL_INPUT_ERROR の値。通常は initializeSession → submitTurn → renderResult の順。
   */
  private async runTextTurn(): Promise<void> {
    const prompt = this.composeTextInput();
    if (prompt.length === 0) {
      runLogger.error(
        `No input provided via stdin. Input can be provided by piping data into ${BRAND_CLI_BIN} or using -p/--print with a positional prompt.`,
      );
      process.exitCode = ExitCodes.FATAL_INPUT_ERROR;
      return;
    }
    await this.initializeSession();
    if (isPlanCommand(prompt)) {
      this.emitPlanRejection();
      return;
    }
    const result = await this.submitTurn(prompt);
    this.renderResult(result);
  }

  // 【補足】/plan（計画モード）は対話的な承認が必要なため headless では使えない。エラー結果（error_code 500）を出す。
  private emitPlanRejection(): void {
    const failure = buildErrorResultMessage(this.sessionId, {
      errors: [PLAN_MODE_UNAVAILABLE_MESSAGE],
      errorCode: 500,
    }) as unknown as SDKMessage;
    if (this.streamJsonOutput) {
      this.streamJsonOutput.writeMessage(failure);
      setStreamJsonResultExitCode(failure);
      return;
    }
    this.renderResult(failure);
  }

  // 【補足】stream-json 入力: stdin を 1 行ずつ非同期に読み（for await ... of で readline を反復）、
  // type: 'user' の行ごとに 1 ターン実行する。前のターンの完了を待ってから次の行を処理するので、ターンは直列に進む。
  // stdin が閉じる（EOF）とループを抜ける。
  private async runStreamJsonInput(): Promise<void> {
    const reader = createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
    });
    let initialized = false;
    let lineNumber = 0;
    try {
      for await (const line of reader) {
        lineNumber += 1;
        if (line.trim().length === 0) continue;
        const parsed = this.tryParseStreamJsonLine(
          line.trim(),
          lineNumber,
          line.length,
        );
        // 坏帧：已发出唯一失败结果，停止读取。
        // 壊れたフレーム: 唯一の失敗結果を既に出したので、読み取りを止める。
        if (parsed === undefined) return;
        // 非 user 类型静默跳过（不报错、不建会话）。
        // user 以外の type は黙って読み飛ばす（エラーにせず、セッション初期化もしない）。
        if (parsed === null || parsed['type'] !== 'user') continue;
        const prompt = this.tryParseUserPrompt(parsed);
        // 缺 content：同样静默跳过。
        // content が無い場合も同様に黙って読み飛ばす。
        if (prompt === undefined || prompt.length === 0) continue;
        // init 延迟到第一条有效用户消息之前，空输入/坏帧不会先发 init。
        // init は最初の有効なユーザーメッセージの直前まで遅らせる。空入力や壊れたフレームだけなら init は出ない。
        if (!initialized) {
          await this.initializeSession();
          initialized = true;
        }
        if (isPlanCommand(typeof prompt === 'string' ? prompt : prompt.filter(block => block.type === 'text').map(block => block.text).join(''))) {
          this.emitPlanRejection();
          continue;
        }
        await this.submitTurn(prompt);
      }
    } finally {
      reader.close();
    }
  }

  /**
   * 坏帧以单帧 result（`API Error: invalid_stream_json…`）收尾，rc=1，不先发 init。
   *
   * 日本語
   * 壊れたフレームは result フレーム 1 つ（`API Error: invalid_stream_json…`）で締めくくり、終了コード 1 とする。init は先に出さない。
   * 【補足】戻り値の 3 状態: オブジェクト＝解析成功、null＝JSON だがオブジェクトでない（読み飛ばし）、
   * undefined＝JSON として不正（失敗結果を出力済み、読み取り終了）。
   */
  private tryParseStreamJsonLine(
    line: string,
    lineNumber: number,
    charCount: number,
  ): Record<string, unknown> | null | undefined {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      const error = new Error(
        `invalid_stream_json: stream-json input line ${lineNumber} (${charCount} chars)`,
      );
      this.emitStreamJsonInputFailure(error);
      return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null) return null;
    return parsed as Record<string, unknown>;
  }

  private emitStreamJsonInputFailure(error: Error): void {
    const failure = buildErrorResultMessage(this.sessionId, {
      error,
      errors: [formatResultErrorMessage(error)],
    }) as unknown as SDKMessage;
    if (this.streamJsonOutput) {
      this.streamJsonOutput.writeMessage(failure);
      setStreamJsonResultExitCode(failure);
      return;
    }
    this.renderResult(failure);
  }

  // 【補足】user フレームの message.content からプロンプトを取り出す。文字列ならそのまま、
  // 配列なら各要素を入力ブロック（テキスト・画像等）に変換する。不正なブロックは FatalInputError。
  // 空テキストだけの配列や content 無しは undefined（呼び出し側で読み飛ばす）。
  private tryParseUserPrompt(
    message: Record<string, unknown>,
  ): string | ThreadUserMessage['message']['content'] | undefined {
    const body = message['message'] as
      | { content?: unknown }
      | null
      | undefined;
    const content = body?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content) && content.length > 0) {
      // Keep structured blocks for the shared input pipeline (including images).
      // Legacy string entries remain accepted as text blocks.
      // 画像を含め、共通の入力処理に渡す構造化ブロックをそのまま保持する。
      // 旧形式の文字列エントリーも引き続きテキストブロックとして受け付ける。
      const blocks = content.map((block) => {
        if (typeof block === 'string') return { type: 'text' as const, text: block };
        const parsed = parseSdkInputBlock(block);
        if (parsed) return parsed;
        throw new FatalInputError('Invalid stream-json user content block');
      });
      if (blocks.some((block) => block.type !== 'text' || block.text)) {
        return blocks;
      }
    }
    return undefined;
  }

  // 【補足】ターンの完了待ちを作る。`let resolve!:` の `!` は確定代入アサーションで、
  // 「Promise のコンストラクター内で必ず代入される」ことをコンパイラーに伝えている。
  private beginTurn(): TurnWaiter {
    if (this.turnWaiter) {
      throw new Error('A headless turn is already in progress.');
    }
    let resolve!: (message: SDKMessage) => void;
    const promise = new Promise<SDKMessage>((done) => {
      resolve = done;
    });
    const waiter = { promise, resolve };
    this.turnWaiter = waiter;
    return waiter;
  }

  // 【補足】ターンを完了させる。events.emit の result / turnFailed から呼ばれ、submitTurn() の待ちを解く。
  private resolveTurn(message: SDKMessage): void {
    this.toolFailureLog.clearTurn();
    const waiter = this.turnWaiter;
    this.turnWaiter = undefined;
    waiter?.resolve(message);
  }

  // 【補足】ユーザーメッセージを組み立てて ThreadManager に送信し、ターン完了（result）まで待つ。
  // submitMessage() 自体は受付で戻るので、結果は beginTurn() で作った Promise で受け取る。
  private async submitTurn(
    prompt: string | ThreadUserMessage['message']['content'],
  ): Promise<SDKMessage> {
    if (prompt.length === 0) {
      throw new FatalInputError(
        `No input provided via stdin. Input can be provided by piping data into ${BRAND_CLI_BIN} or using -p/--print with a positional prompt.`,
      );
    }
    const waiter = this.beginTurn();
    const manager = this.manager;
    const session = manager.requireSession(this.sessionId);
    const message: ThreadUserMessage = {
      type: 'user',
      message: {
        role: 'user',
        content:
          typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt,
      },
      parent_tool_use_id: null,
      session_id: this.sessionId,
      uuid: randomUUID(),
    };
    await manager.submitMessage(
      this.callContext(session.signal),
      this.sessionId,
      message,
    );
    return waiter.promise;
  }

  // 【補足】最終結果の出力。stream-json では result フレームは events 経由で既に出ているので終了コードだけ設定する。
  // json なら result を JSON 1 行で、text なら結果本文を writeHeadlessTextResult() で出す（終了コードもそちらで設定）。
  private renderResult(result: SDKMessage): void {
    if (this.streamJsonOutput) {
      setStreamJsonResultExitCode(result);
      return;
    }
    const output = createWorkingStdio().stdout;
    if (this.resultMode === 'json') {
      output.write(ndjsonSafeStringify(result) + '\n');
      setStreamJsonResultExitCode(result);
      return;
    }
    writeHeadlessTextResult(
      result as Extract<SDKMessage, { type: 'result' }>,
      output,
    );
  }

  /**
   * 启动失败（如非法 -m）的终态结果：三种输出格式都要让消费者拿到 result 帧与
   * rc=1，不能只留 stderr / 空 stdout。stream-json 的帧出口不经 renderResult，
   * 这里显式写一帧。
   *
   * 日本語
   * 起動失敗（例: 不正な -m）の最終結果。3 種の出力形式のいずれでも、利用側が result フレームと終了コード 1 を
   * 受け取れるようにし、stderr だけ・stdout が空のままにはしない。stream-json のフレーム出力は renderResult を
   * 通らないので、ここで明示的に 1 フレーム書く。
   */
  private renderStartupFailure(error: unknown): void {
    const failure = buildTurnFailureResult(
      this.sessionId,
      error,
    ) as unknown as SDKMessage;
    if (this.streamJsonOutput) {
      this.streamJsonOutput.writeMessage(failure);
      setStreamJsonResultExitCode(failure);
      return;
    }
    this.renderResult(failure);
  }

  private writeCriticalErrorToStderr(error: unknown): void {
    writeToStderr('An unexpected critical error occurred:');
    writeToStderr(
      (error instanceof Error ? error.stack : String(error)) + '\n',
    );
  }

  /**
   * stream-json 的会话级失败终态：单帧 result，错误文案走旧映射（EPERM 等映射成
   * 权限提示），`error_code` 取结构化错误码。不补 init/artifacts/hook 帧。
   *
   * 日本語
   * stream-json でのセッション単位の失敗の最終状態: result フレーム 1 つを出す。エラー文言は旧来の対応付けを使い
   * （EPERM などは権限に関する案内文に変換）、`error_code` には構造化されたエラーコードを入れる。
   * init/artifacts/hook フレームを後から補うことはしない。
   */
  private renderSessionFailure(error: unknown): void {
    const failure = buildErrorResultMessage(this.sessionId, {
      error,
      errors: [formatResultErrorMessage(error)],
      errorCode: getResultErrorCode(error),
    }) as unknown as SDKMessage;
    this.streamJsonOutput?.writeMessage(failure);
    setStreamJsonResultExitCode(failure);
  }

  // 【補足】stdout への書き込みエラー（例: `qwen -p ... | head` で読み手が先に終了し EPIPE になる）を処理する。
  // 未処理の 'error' イベントはプロセスを落とすため、ハンドラーを登録して警告ログに留め、終了コードを 0 にし、
  // 権限チャネルも閉じる（応答を書けない以上、問い合わせを続けられないため）。
  private installStdoutErrorHandler(): void {
    const handler = (error: Error) => {
      runLogger.warn('[headless] stdout stream failed', {
        sessionId: this.sessionId,
        errorName: error.name,
      });
      process.exitCode = 0;
      this.permissionChannel?.close();
    };
    this.stdoutErrorHandler = handler;
    process.stdout.on('error', handler);
  }

  private removeStdoutErrorHandler(): void {
    if (!this.stdoutErrorHandler) return;
    process.stdout.removeListener('error', this.stdoutErrorHandler);
    this.stdoutErrorHandler = undefined;
  }
}
