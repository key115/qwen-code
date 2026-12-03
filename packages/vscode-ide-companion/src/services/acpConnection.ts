/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { logger } from '../utils/logger.js';
import {
  ClientSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
} from '@agentclientprotocol/sdk';
import type {
  Client,
  Agent,
  ContentBlock,
  SessionNotification,
  RequestPermissionRequest,
  RequestPermissionResponse,
  ReadTextFileRequest,
  ReadTextFileResponse,
  WriteTextFileRequest,
  WriteTextFileResponse,
  AuthenticateResponse,
  NewSessionResponse,
  LoadSessionResponse,
  ListSessionsResponse,
  PromptResponse,
  SetSessionModeResponse,
  SetSessionModelResponse,
} from '@agentclientprotocol/sdk';
import type {
  AuthenticateUpdateNotification,
  AskUserQuestionRequest,
  SlashCommandNotification,
} from '../types/acpTypes.js';
import type { ApprovalModeValue } from '../types/approvalModeValueTypes.js';
import type { ChildProcess, SpawnOptions } from 'child_process';
import { execFile, spawn } from 'child_process';
import { Readable, Writable } from 'node:stream';
import * as fs from 'node:fs';
import { AcpFileHandler } from './acpFileHandler.js';
import { ACP_ERROR_CODES } from '../constants/acpSchema.js';
import type { PromptSubmissionOptions } from '../types/connectionTypes.js';

// 【補足】このファイルの役割:
// VS Code 拡張と qwen CLI（AI エージェント本体）をつなぐ ACP（Agent Client Protocol）接続の実装。
// 1. 拡張に同梱された CLI を `--acp` モードの子プロセスとして起動する（connect）
// 2. 子プロセスの標準入出力を、改行区切り JSON（ndJSON）の JSON-RPC ストリームとして扱う
//    （@agentclientprotocol/sdk の ClientSideConnection + ndJsonStream）
// 3. 拡張 → CLI の要求: initialize / authenticate / session/new / session/prompt / session/load など
// 4. CLI → 拡張の要求・通知: ストリーミング出力（sessionUpdate）、ツール実行の許可要求（requestPermission）、
//    ファイル読み書き（readTextFile / writeTextFile → acpFileHandler.ts）、Qwen 独自の拡張通知（extNotification）
// 受け取った通知は onXxx コールバックで上位へ渡す。主な利用元は qwenAgentManager.ts の QwenAgentManager で、
// 接続とセッション作成の手順は qwenConnectionHandler.ts が担う。
// 「connection superseded（接続が置き換えられた）」チェックが多いのは、再接続で古い接続からの
// 遅れた応答・通知が新しい接続の状態を壊さないようにするため。

// 【補足】切断時に CLI が自主的に終了するのを待つ猶予（75 秒）。標準入力を閉じた後、この時間を過ぎても
// 生きていれば SIGTERM（Windows では taskkill）を送る。会話履歴の保存などを終えさせるため長めにしている【推測】。
const SHUTDOWN_GRACE_MS = 75_000;
// 【補足】SIGTERM を送ってから、まだ生きていれば SIGKILL（強制終了）を送るまでの猶予（75 秒）。
const SIGTERM_GRACE_MS = 75_000;
// 【補足】Windows でプロセスツリーごと終了させる taskkill.exe の絶対パス。PATH 経由の偽物を実行しないよう
// SystemRoot（既定 C:\Windows）から組み立てる。
const WINDOWS_TASKKILL = `${process.env['SystemRoot'] || 'C:\\Windows'}\\System32\\taskkill.exe`;

/**
 * ACP Connection Handler for VSCode Extension
 *
 * External API preserved for backward compatibility.
 * Internally uses SDK ClientSideConnection + ndJsonStream for protocol handling.
 *
 * 日本語
 * VS Code 拡張機能用の ACP 接続ハンドラー。
 *
 * 後方互換性のため、外部向けの API（メソッドやコールバックの形）は以前のまま維持している。
 * 内部では、プロトコル処理に SDK の ClientSideConnection と ndJsonStream を使う。
 */
export class AcpConnection {
  // 【補足】起動した CLI の子プロセス。null なら未接続。
  private child: ChildProcess | null = null;
  // 【補足】SDK の JSON-RPC 接続。再接続のたびに新しいインスタンスに置き換わる。
  private sdkConnection: ClientSideConnection | null = null;
  // 【補足】現在の ACP セッション ID（session/new や session/load で設定）。プロンプト送信先になる。
  private sessionId: string | null = null;
  // 【補足】作業ディレクトリ。セッション一覧・削除などの拡張メソッドに cwd として渡す。
  private workingDir: string = process.cwd();
  private fileHandler = new AcpFileHandler();

  // 【補足】以下は上位層（QwenAgentManager）が差し替えるコールバック。既定値は何もしない／キャンセル扱い。
  // - onSessionUpdate: エージェントのストリーミング出力・思考・ツール呼び出し状況などの通知
  // - onPermissionRequest: ツール実行の許可要求（ユーザーが選んだ optionId を返す）
  // - onAuthenticateUpdate: 認証状態の更新（OAuth ログイン中の URL 通知など）
  // - onSlashCommandNotification: 利用可能なスラッシュコマンドの通知
  // - onEndTurn: 1 ターンの終了 / onDisconnected: 子プロセス終了
  // - onAskUserQuestion: エージェントからの選択式の質問 / onInitialized: initialize 応答の受け取り
  onSessionUpdate: (data: SessionNotification) => void = () => {};
  onPermissionRequest: (data: RequestPermissionRequest) => Promise<{
    optionId: string;
  }> = () => Promise.resolve({ optionId: 'cancel' });
  onAuthenticateUpdate: (data: AuthenticateUpdateNotification) => void =
    () => {};
  onSlashCommandNotification: (data: SlashCommandNotification) => void =
    () => {};
  onEndTurn: (reason?: string, source?: string) => void = () => {};
  /** Invoked when the child process exits (expected or unexpected). （子プロセスが終了したときに呼ばれる。想定内・想定外どちらの終了でも呼ばれる） */
  onDisconnected: (code: number | null, signal: string | null) => void =
    () => {};
  onAskUserQuestion: (data: AskUserQuestionRequest) => Promise<{
    optionId: string;
    answers?: Record<string, string>;
  }> = () => Promise.resolve({ optionId: 'cancel' });
  onInitialized: (init: unknown) => void = () => {};

  // 【補足】CLI を子プロセスとして起動し、ACP の initialize まで済ませる。
  // cliEntryPath: 同梱 CLI のエントリースクリプト / workingDir: 作業ディレクトリ
  // extraArgs: 追加の CLI 引数（qwenConnectionHandler.ts が --proxy を渡す）
  // 既に接続していれば先に切断する。呼び出し元: qwenConnectionHandler.ts の connect()。
  async connect(
    cliEntryPath: string,
    workingDir: string = process.cwd(),
    extraArgs: string[] = [],
  ): Promise<void> {
    if (this.child) {
      this.disconnect();
    }

    this.workingDir = workingDir;

    // 【補足】子プロセスの環境変数。VS Code（Electron）の実行ファイルを Node.js として動かすため
    // ELECTRON_RUN_AS_NODE=1 を設定する。QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE は CLI 側の再起動処理
    // （packages/cli/src/utils/relaunch.ts）がこの設定を扱うための印。
    // --proxy 指定があれば、CLI 内の HTTP クライアントにも効くよう HTTP(S)_PROXY 環境変数にも設定する。
    const env = { ...process.env };
    env['ELECTRON_RUN_AS_NODE'] = '1';
    env['QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE'] = '1';

    const proxyArg = extraArgs.find(
      (arg, i) => arg === '--proxy' && i + 1 < extraArgs.length,
    );
    if (proxyArg) {
      const proxyIndex = extraArgs.indexOf('--proxy');
      const proxyUrl = extraArgs[proxyIndex + 1];
      logger.log('[ACP] Setting proxy environment variables:', proxyUrl);
      env['HTTP_PROXY'] = proxyUrl;
      env['HTTPS_PROXY'] = proxyUrl;
      env['http_proxy'] = proxyUrl;
      env['https_proxy'] = proxyUrl;
    }

    const spawnCommand: string = process.execPath;
    const spawnArgs: string[] = [
      cliEntryPath,
      '--acp',
      '--channel=VSCode',
      ...extraArgs,
    ];

    if (!fs.existsSync(cliEntryPath)) {
      throw new Error(
        `Bundled Qwen CLI entry not found at ${cliEntryPath}. The extension may not have been packaged correctly.`,
      );
    }

    logger.log('[ACP] Spawning command:', spawnCommand, spawnArgs.join(' '));

    // 【補足】stdio はすべてパイプ（stdin/stdout は ACP 通信、stderr はログ用）。shell: false でシェルを経由しない
    // （引数のインジェクションを防ぐ）。Windows 以外では detached: true で新しいプロセスグループを作り、
    // 切断時に `process.kill(-pid)` でグループ（CLI が起動した孫プロセスを含む）ごと終了できるようにする。
    const options: SpawnOptions = {
      cwd: workingDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
      shell: false,
      detached: process.platform !== 'win32',
    };

    this.child = spawn(spawnCommand, spawnArgs, options);
    await this.setupChildProcessHandlers();
  }

  // 【補足】起動した子プロセスにイベントハンドラーを設定し、ACP の接続と initialize を行う。流れ:
  // 1. stderr をログに流しつつ蓄積（失敗時のエラーメッセージに末尾 500 文字を含める）
  // 2. 'exit' で状態をクリアし onDisconnected を通知。initialize 待ちなら processExitPromise を reject
  // 3. 1 秒待って、起動直後に落ちていないか確認（落ちていればエラー）
  // 4. stdout/stdin を Web Streams に変換し、ndJSON ストリームと ClientSideConnection を作る
  // 5. initialize を送り、応答とプロセス終了のどちらか早い方を待つ（CLI がクラッシュしても固まらない）
  // ownChild を変数に固定しておくのは、途中で再接続されて this.child が別物に変わっても判別できるようにするため。
  private async setupChildProcessHandlers(): Promise<void> {
    let spawnError: Error | null = null;
    const stderrChunks: string[] = [];
    const ownChild = this.child!;
    let ownExitCode: number | null = null;
    let ownExitSignal: string | null = null;

    // 【補足】プロセス終了時に reject される（resolve はされない＝型は Promise<never>）Promise。
    // initialize と Promise.race させるのに使う。どこにも await されないまま reject されると
    // 「未処理の Promise 拒否」警告になるため、空の catch を付けておく。
    let rejectOnExit: ((error: Error) => void) | null = null;
    const processExitPromise = new Promise<never>((_resolve, reject) => {
      rejectOnExit = reject;
    });
    void processExitPromise.catch(() => {});

    ownChild.stderr?.on('data', (data: Buffer) => {
      const message = data.toString();
      stderrChunks.push(message);
      if (
        message.toLowerCase().includes('error') &&
        !message.includes('Loaded cached')
      ) {
        logger.error(`[ACP qwen]:`, message);
      } else {
        logger.log(`[ACP qwen]:`, message);
      }
    });

    ownChild.on('error', (error: Error) => {
      spawnError = error;
    });

    ownChild.on('exit', (code: number | null, signal: string | null) => {
      logger.error(
        `[ACP qwen] Process exited with code: ${code}, signal: ${signal}`,
      );
      ownExitCode = code;
      ownExitSignal = signal;

      const stderrOutput = stderrChunks.join('').trim();
      const stderrSuffix = stderrOutput
        ? `\nCLI stderr: ${stderrOutput.slice(-500)}`
        : '';
      rejectOnExit?.(
        new Error(
          `Qwen ACP process exited unexpectedly (exit code: ${code}, signal: ${signal})${stderrSuffix}`,
        ),
      );

      // 【補足】終了したのが現役の子プロセスのときだけ状態をクリアして通知する
      // （disconnect() 済み、または再接続で置き換えられた古いプロセスの終了では通知しない）。
      if (this.child === ownChild) {
        this.sdkConnection = null;
        this.sessionId = null;
        this.child = null;
        this.onDisconnected(code, signal);
      }
    });

    // 【補足】起動直後の失敗（実行ファイルなし、即時クラッシュ等）を検出するための 1 秒の猶予期間。
    // qwenConnectionHandler.ts のリトライ処理のコメントにある「1 秒の起動猶予」はこれのこと。
    await new Promise((resolve) => setTimeout(resolve, 1000));

    if (spawnError) {
      throw spawnError;
    }

    if (this.child !== ownChild || ownChild.killed) {
      const code = ownExitCode ?? ownChild.exitCode ?? null;
      const signal = ownExitSignal ?? ownChild.signalCode ?? null;
      const stderrOutput = stderrChunks.join('').trim();
      const stderrSuffix = stderrOutput
        ? `\nCLI stderr: ${stderrOutput.slice(-500)}`
        : '';
      throw new Error(
        `Qwen ACP process failed to start (exit code: ${code}, signal: ${signal})${stderrSuffix}`,
      );
    }

    // Convert Node.js child process streams to Web Streams for SDK
    // SDK 向けに、Node.js の子プロセスのストリームを Web Streams に変換する
    // 【補足】Node.js 独自の Readable/Writable と、ブラウザ標準の ReadableStream/WritableStream は別物。
    // SDK は後者を受け取るので toWeb() で変換する。ndJsonStream は「1 行 = 1 JSON メッセージ」で送受信する。
    const stdout = Readable.toWeb(
      ownChild.stdout!,
    ) as ReadableStream<Uint8Array>;
    const stdin = Writable.toWeb(ownChild.stdin!) as WritableStream;

    const stream = ndJsonStream(stdin, stdout);

    // Build the SDK Client implementation that bridges to our callbacks.
    // SDK の Client 実装（CLI から呼ばれる側のハンドラー群）を組み立て、こちらのコールバックへ橋渡しする。
    // 【補足】ClientSideConnection の第 1 引数は「Agent（CLI 側）を受け取り、Client（拡張側）の実装を返す関数」。
    // 各ハンドラーの先頭の `this.sdkConnection !== wiredConnection` は、既に置き換えられた古い接続から
    // 届いた要求を無視・拒否するためのチェック。
    const wiredConnection = new ClientSideConnection(
      (_agent: Agent): Client => ({
        sessionUpdate: (params: SessionNotification): Promise<void> => {
          if (this.sdkConnection !== wiredConnection) {
            return Promise.resolve();
          }
          this.onSessionUpdate(params as unknown as SessionNotification);
          return Promise.resolve();
        },

        requestPermission: async (
          params: RequestPermissionRequest,
        ): Promise<RequestPermissionResponse> => {
          if (this.sdkConnection !== wiredConnection) {
            throw RequestError.internalError(
              { details: 'connection superseded' },
              'connection superseded',
            );
          }
          const permissionData = params as unknown as RequestPermissionRequest;
          try {
            // Check if this is an ask_user_question request by inspecting rawInput
            // rawInput（ツールへの入力）を調べ、ask_user_question（ユーザーへの質問）の要求かどうかを判定する
            // 【補足】rawInput に questions 配列があれば質問ツールとみなす。
            // （daemonIdeConnection.ts 版は toolCall.kind も確認しており、判定条件が少し異なる）
            const rawInput = permissionData.toolCall?.rawInput as
              | Record<string, unknown>
              | undefined;
            const isAskUserQuestion = Array.isArray(rawInput?.questions);

            if (isAskUserQuestion) {
              // Handle ask_user_question separately via dedicated callback
              // ask_user_question は専用のコールバックで別に処理する
              // 【補足】optionId に 'reject' を含むか 'cancel' ならキャンセル。それ以外は選択として扱い、
              // optionId がなければ 'proceed_once' を使う。ユーザーの回答（answers）もあわせて返す。
              const questions = (rawInput?.questions ??
                []) as AskUserQuestionRequest['questions'];
              const metadata =
                rawInput?.metadata as AskUserQuestionRequest['metadata'];

              const response = await this.onAskUserQuestion({
                sessionId: permissionData.sessionId,
                questions,
                metadata,
              });

              const optionId = response?.optionId;
              const answers = response?.answers;
              logger.log('[ACP] AskUserQuestion response:', optionId);

              let outcome: 'selected' | 'cancelled';
              if (
                optionId &&
                (optionId.includes('reject') || optionId === 'cancel')
              ) {
                outcome = 'cancelled';
              } else {
                outcome = 'selected';
              }

              if (outcome === 'cancelled') {
                return { outcome: { outcome: 'cancelled' } };
              }
              return {
                outcome: {
                  outcome: 'selected',
                  optionId: optionId || 'proceed_once',
                },
                answers,
              } as RequestPermissionResponse;
            }

            // Handle regular permission request
            // 通常の許可要求を処理する
            // 【補足】UI の回答が拒否・キャンセル系ならキャンセル。それ以外は resolvePermissionOptionId で
            // 要求に実在する optionId に変換して返す。UI 処理が例外を投げた場合も（下の catch で）キャンセル扱い。
            const response = await this.onPermissionRequest(permissionData);
            const optionId = response?.optionId;
            logger.log('[ACP] Permission request:', optionId);
            let outcome: 'selected' | 'cancelled';
            if (
              optionId &&
              (optionId.includes('reject') || optionId === 'cancel')
            ) {
              outcome = 'cancelled';
            } else {
              outcome = 'selected';
            }
            logger.log('[ACP] Permission outcome:', outcome);

            if (outcome === 'cancelled') {
              return { outcome: { outcome: 'cancelled' } };
            }
            const selectedOptionId = this.resolvePermissionOptionId(
              permissionData,
              optionId,
            );
            if (!selectedOptionId) {
              return { outcome: { outcome: 'cancelled' } };
            }
            return {
              outcome: {
                outcome: 'selected',
                optionId: selectedOptionId,
              },
            };
          } catch (_error) {
            return { outcome: { outcome: 'cancelled' } };
          }
        },

        // 【補足】CLI からのファイル読み込み要求。acpFileHandler.ts に委譲し、
        // 「ファイルなし」は ACP の RESOURCE_NOT_FOUND エラーに変換して返す。
        readTextFile: async (
          params: ReadTextFileRequest,
        ): Promise<ReadTextFileResponse> => {
          if (this.sdkConnection !== wiredConnection) {
            throw RequestError.internalError(
              { details: 'connection superseded' },
              'connection superseded',
            );
          }
          try {
            const result = await this.fileHandler.handleReadTextFile({
              path: params.path,
              sessionId: params.sessionId,
              line: params.line ?? null,
              limit: params.limit ?? null,
            });
            return { content: result.content };
          } catch (error) {
            throw this.mapReadTextFileError(error, params.path);
          }
        },

        // 【補足】CLI からのファイル書き込み要求。acpFileHandler.ts に委譲する（VS Code 経由で書くので文字コードを維持できる）。
        writeTextFile: async (
          params: WriteTextFileRequest,
        ): Promise<WriteTextFileResponse> => {
          if (this.sdkConnection !== wiredConnection) {
            throw RequestError.internalError(
              { details: 'connection superseded' },
              'connection superseded',
            );
          }
          await this.fileHandler.handleWriteTextFile({
            path: params.path,
            content: params.content,
            sessionId: params.sessionId,
          });
          return {};
        },

        // 【補足】ACP 標準外の、Qwen Code 独自の拡張通知（下の handleExtNotification で振り分け）。
        extNotification: async (
          method: string,
          params: Record<string, unknown>,
        ): Promise<void> => {
          if (this.sdkConnection !== wiredConnection) return;
          this.handleExtNotification(method, params);
        },
      }),
      stream,
    );
    this.sdkConnection = wiredConnection;

    // Race the SDK initialize against process exit so we don't hang forever
    // if the CLI crashes before responding.
    //
    // 日本語
    // CLI が応答前にクラッシュしても永遠に待ち続けないよう、SDK の initialize とプロセス終了を競争（race）させる。
    // 【補足】initialize では、クライアント（拡張）がファイルの読み書き機能（fs.readTextFile / writeTextFile）を
    // 提供できることを宣言する。これにより CLI はファイル操作を拡張経由で行うようになる。
    logger.log('[ACP] Sending initialize request...');
    const initResponse = await Promise.race([
      wiredConnection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: {
            readTextFile: true,
            writeTextFile: true,
          },
        },
      }),
      processExitPromise,
    ]);

    if (this.sdkConnection !== wiredConnection || this.child !== ownChild) {
      throw RequestError.internalError(
        { details: 'connection superseded' },
        'connection superseded',
      );
    }

    logger.log('[ACP] Initialize successful');
    logger.log(
      '[ACP] Initialization response protocol:',
      initResponse.protocolVersion,
    );
    try {
      this.onInitialized(initResponse);
    } catch (err) {
      logger.warn('[ACP] onInitialized callback error:', err);
    }
  }

  // 【補足】Qwen 独自の拡張通知を種類ごとにコールバックへ振り分ける。
  // - 'authenticate/update': 認証の進捗（ログイン URL など）
  // - '_qwencode/slash_command': スラッシュコマンド関連の通知
  // - '_qwencode/end_turn': ターン終了（理由 reason と発生元 source 付き）
  handleExtNotification(method: string, params: Record<string, unknown>): void {
    if (method === 'authenticate/update') {
      logger.log('[ACP] Processing authenticate update');
      this.onAuthenticateUpdate(
        params as unknown as AuthenticateUpdateNotification,
      );
    } else if (method === '_qwencode/slash_command') {
      this.onSlashCommandNotification(
        params as unknown as SlashCommandNotification,
      );
    } else if (method === '_qwencode/end_turn') {
      const reason =
        typeof params['reason'] === 'string' ? params['reason'] : undefined;
      const source =
        typeof params['source'] === 'string' ? params['source'] : undefined;
      this.onEndTurn(reason, source);
    } else {
      logger.warn(`[ACP] Unhandled extension notification: ${method}`);
    }
  }

  private ensureConnection(): ClientSideConnection {
    // sdkConnection is cleared asynchronously by the exit handler;
    // isConnected (via exitCode) catches the race window before the exit event fires.
    //
    // 日本語
    // sdkConnection は exit ハンドラーによって非同期にクリアされる。
    // プロセスは終了したが exit イベントがまだ発火していない「すき間」の時間帯は、
    // isConnected（exitCode を見る）で検出する。
    if (!this.sdkConnection || !this.isConnected) {
      throw new Error('Not connected to ACP agent');
    }
    return this.sdkConnection;
  }

  // 【補足】ファイル読み込みエラーを ACP のエラーに変換する。ENOENT（ファイルなし）なら
  // RESOURCE_NOT_FOUND の RequestError をこの関数内で直接投げ、それ以外は元のエラーを返す
  // （呼び出し側がそれを throw する）。CLI 側はこのエラーコードで「ファイルが存在しない」と判別できる。
  private mapReadTextFileError(error: unknown, filePath: string): unknown {
    const errorCode =
      typeof error === 'object' && error !== null && 'code' in error
        ? (error as { code?: unknown }).code
        : undefined;

    if (errorCode === 'ENOENT') {
      throw new RequestError(
        ACP_ERROR_CODES.RESOURCE_NOT_FOUND,
        `File not found: ${filePath}`,
      );
    }

    return error;
  }

  private resolvePermissionOptionId(
    request: RequestPermissionRequest,
    preferredOptionId?: string,
  ): string | undefined {
    // ACP permission options expose two different identifiers:
    // - `kind` (e.g. "allow_once"), used for UX intent
    // - `optionId` (e.g. "proceed_once"), which the CLI parses as ToolConfirmationOutcome.
    // We must always return a real optionId from request.options; sending `kind`
    // as optionId (like "allow_once") will fail enum parsing on the CLI side.
    //
    // 日本語
    // ACP の許可の選択肢には 2 種類の識別子がある:
    // - `kind`（例: "allow_once"）: UX 上の意図を表す
    // - `optionId`（例: "proceed_once"）: CLI が ToolConfirmationOutcome として解析する値
    // 必ず request.options に実在する optionId を返さなければならない。`kind` を optionId として送ると
    // （例: "allow_once"）、CLI 側の列挙型（enum）の解析に失敗する。
    // 【補足】選び方: 1) UI が選んだ optionId が実在すればそれ 2) なければ kind='allow_once' の選択肢
    // 3) optionId が 'proceed_once' のもの 4) 'proceed_once' を含むもの 5) 先頭の選択肢。
    // 【注意】UI の値が不正なとき「1 回だけ許可」側に倒れる（daemonIdeConnection.ts 版はキャンセルに倒す）。
    const options = Array.isArray(request.options) ? request.options : [];
    if (options.length === 0) {
      return undefined;
    }

    if (
      preferredOptionId &&
      options.some((option) => option.optionId === preferredOptionId)
    ) {
      return preferredOptionId;
    }

    return (
      options.find((option) => option.kind === 'allow_once')?.optionId ||
      options.find((option) => option.optionId === 'proceed_once')?.optionId ||
      options.find((option) => option.optionId.includes('proceed_once'))
        ?.optionId ||
      options[0]?.optionId
    );
  }

  // 【補足】ACP の authenticate を送る。methodId は認証方式（未指定なら 'default'）。
  // qwenConnectionHandler.ts で session/new が「認証が必要」で失敗したときに呼ばれる。
  async authenticate(methodId?: string): Promise<AuthenticateResponse> {
    const conn = this.ensureConnection();
    const authMethodId = methodId || 'default';
    logger.log(
      '[ACP] Sending authenticate request with methodId:',
      authMethodId,
    );
    const response = await conn.authenticate({ methodId: authMethodId });
    logger.log('[ACP] Authenticate successful');
    return response;
  }

  // 【補足】新しいチャットセッションを作成し（session/new）、その ID を現在のセッションにする。
  // mcpServers は空（MCP サーバーの設定は CLI 側の設定ファイルに任せる）。
  async newSession(cwd: string = process.cwd()): Promise<NewSessionResponse> {
    const conn = this.ensureConnection();
    logger.log('[ACP] Sending session/new request with cwd:', cwd);
    const response: NewSessionResponse = await conn.newSession({
      cwd,
      mcpServers: [],
    });
    if (this.sdkConnection !== conn) {
      throw RequestError.internalError(
        { details: 'connection superseded' },
        'connection superseded',
      );
    }
    this.sessionId = response.sessionId || null;
    logger.log('[ACP] Session created with ID:', this.sessionId);
    return response;
  }

  // 【補足】ユーザーのプロンプトを現在のセッションに送り（session/prompt）、ターン終了まで待つ。
  // エージェントの応答本文はこの戻り値ではなく、並行して届く sessionUpdate 通知（onSessionUpdate）で逐次受け取る。
  // 戻り値の stopReason（'end_turn' / 'cancelled' など）は onEndTurn にも渡される。
  async sendPrompt(
    prompt: string | ContentBlock[],
    options?: PromptSubmissionOptions,
  ): Promise<PromptResponse> {
    const conn = this.ensureConnection();
    const promptSessionId = this.sessionId;
    if (!promptSessionId) {
      throw new Error('No active ACP session');
    }
    const promptBlocks =
      typeof prompt === 'string'
        ? [{ type: 'text' as const, text: prompt }]
        : prompt;
    const response: PromptResponse = await conn.prompt({
      sessionId: promptSessionId,
      prompt: promptBlocks,
      ...(options?.submittedPrompt !== undefined && {
        _meta: { 'qwen.submittedPrompt': options.submittedPrompt },
      }),
    });
    // Only a truly superseded connection (or a prompt rejected/cancelled by
    // the SDK) should error. Switching to another session on the SAME live
    // connection reassigns `this.sessionId` (see `newSession`) without
    // replacing `sdkConnection`, so folding `this.sessionId !==
    // promptSessionId` into this guard would misreport a successfully
    // completed turn as "connection superseded".
    //
    // 日本語
    // エラーにすべきなのは、本当に接続が置き換えられた場合（または SDK がプロンプトを拒否・キャンセルした場合）だけ。
    // 同じ生きた接続のまま別のセッションに切り替えると、`sdkConnection` は置き換えずに `this.sessionId` だけを
    // 付け替える（`newSession` を参照）。そのため `this.sessionId !== promptSessionId` をこの判定に含めると、
    // 正常に完了したターンを誤って「connection superseded」と報告してしまう。
    if (this.sdkConnection !== conn) {
      throw RequestError.internalError(
        { details: 'connection superseded' },
        'connection superseded',
      );
    }
    // Emit end-of-turn from stopReason
    // stopReason を基にターン終了を通知する
    if (response.stopReason) {
      this.onEndTurn(response.stopReason);
    } else {
      this.onEndTurn();
    }
    return response;
  }

  // 【補足】Qwen 独自の拡張メソッド rewindSession を呼び、会話を指定したユーザーターンの直前まで巻き戻す。
  // 戻り値の historyBeforeRewind は巻き戻す前の履歴で、失敗時に restoreSessionHistory で元に戻すのに使う
  // （チャット画面で過去の発言を編集して再送信する機能から使われる）。
  async rewindSession(
    targetTurnIndex: number,
  ): Promise<{ historyBeforeRewind?: unknown[] }> {
    const conn = this.ensureConnection();
    if (!this.sessionId) {
      throw new Error('No active ACP session');
    }

    return (await conn.extMethod('rewindSession', {
      sessionId: this.sessionId,
      targetTurnIndex,
      cwd: this.workingDir,
    })) as { historyBeforeRewind?: unknown[] };
  }

  // 【補足】拡張メソッド restoreSessionHistory で、CLI 側のセッション履歴を指定の内容に戻す。
  async restoreSessionHistory(history: unknown[]): Promise<void> {
    const conn = this.ensureConnection();
    if (!this.sessionId) {
      throw new Error('No active ACP session');
    }

    await conn.extMethod('restoreSessionHistory', {
      sessionId: this.sessionId,
      history,
      cwd: this.workingDir,
    });
  }

  // 【補足】保存済みのセッションを読み込み（session/load）、現在のセッションにする。
  // 読み込み中、CLI は過去の会話を sessionUpdate 通知として再送してくるので、チャット画面に履歴が再表示される。
  // cwdOverride を指定すると、そのセッションが作られた別ディレクトリを cwd として使える。
  async loadSession(
    sessionId: string,
    cwdOverride?: string,
  ): Promise<LoadSessionResponse> {
    const conn = this.ensureConnection();
    logger.log('[ACP] Sending session/load request for session:', sessionId);
    const cwd = cwdOverride || this.workingDir;
    let response: LoadSessionResponse;
    try {
      response = await conn.loadSession({
        sessionId,
        cwd,
        mcpServers: [],
      });
    } catch (error) {
      logger.error(
        '[ACP] Session load request failed:',
        error instanceof Error ? error.message : String(error),
      );
      throw error;
    }
    if (this.sdkConnection !== conn) {
      throw RequestError.internalError(
        { details: 'connection superseded' },
        'connection superseded',
      );
    }
    logger.log('[ACP] Session load succeeded for session:', sessionId);
    this.sessionId = sessionId;
    return response;
  }

  // 【補足】セッション一覧を取得する（ACP の unstable_listSessions。仕様がまだ不安定な API）。
  // cursor はページング用の位置、size は 1 ページの件数。
  async listSessions(options?: {
    cursor?: number | string;
    size?: number;
  }): Promise<ListSessionsResponse> {
    const conn = this.ensureConnection();
    logger.log('[ACP] Requesting session list...');
    try {
      const params: Record<string, unknown> = { cwd: this.workingDir };
      if (options?.cursor !== undefined) {
        params['cursor'] = String(options.cursor);
      }
      if (options?.size !== undefined) {
        // ACP ListSessionsRequest schema has no `size` field; the SDK's zod
        // validator strips unknown top-level keys, so the agent would never
        // see it. Carry it via `_meta` instead, matching the pattern used for
        // other Qwen Code ACP extensions.
        //
        // 日本語
        // ACP の ListSessionsRequest スキーマには `size` フィールドがなく、SDK の zod バリデーターが
        // 未知のトップレベルのキーを取り除いてしまうため、エージェントには届かない。
        // そこで、他の Qwen Code の ACP 拡張と同じパターンに合わせて `_meta` に入れて渡す。
        const existingMeta = (params['_meta'] ?? {}) as Record<string, unknown>;
        params['_meta'] = { ...existingMeta, size: options.size };
      }
      const response = await conn.unstable_listSessions(
        params as Parameters<typeof conn.unstable_listSessions>[0],
      );
      const sessionCount = Array.isArray(response.sessions)
        ? response.sessions.length
        : undefined;
      logger.log('[ACP] Session list response count:', sessionCount);
      return response;
    } catch (error) {
      logger.error('[ACP] Failed to get session list:', error);
      throw error;
    }
  }

  // 【補足】拡張メソッドでセッションを削除する / 次の renameSession は名前を変更する。
  async deleteSession(sessionId: string): Promise<{ success: boolean }> {
    const conn = this.ensureConnection();
    try {
      const result = await conn.extMethod('deleteSession', {
        sessionId,
        cwd: this.workingDir,
      });
      return result as { success: boolean };
    } catch (error) {
      logger.error('[ACP] Failed to delete session:', error);
      throw error;
    }
  }

  async renameSession(
    sessionId: string,
    title: string,
  ): Promise<{ success: boolean }> {
    const conn = this.ensureConnection();
    try {
      const result = await conn.extMethod('renameSession', {
        sessionId,
        title,
        cwd: this.workingDir,
      });
      return result as { success: boolean };
    } catch (error) {
      logger.error('[ACP] Failed to rename session:', error);
      throw error;
    }
  }

  // 【補足】セッションを切り替える。CLI 側に切り替え用のメソッドはないので、ローカルの sessionId を
  // 書き換えるだけ（以後の prompt の送信先が変わる）。履歴の読み込みは loadSession で行う。
  async switchSession(sessionId: string): Promise<void> {
    logger.log('[ACP] Switching to session:', sessionId);
    this.sessionId = sessionId;
    logger.log(
      '[ACP] Session ID updated locally (switch not supported by CLI)',
    );
  }

  // 【補足】実行中のターンの中断を CLI に通知する（session/cancel は応答のない通知）。
  // CLI が中断すると、実行中の sendPrompt が stopReason='cancelled' で完了する。
  async cancelSession(): Promise<void> {
    const conn = this.ensureConnection();
    if (!this.sessionId) {
      logger.warn('[ACP] No active session to cancel');
      return;
    }
    logger.log('[ACP] Cancelling session:', this.sessionId);
    await conn.cancel({ sessionId: this.sessionId });
    logger.log('[ACP] Cancel notification sent');
  }

  // 【補足】承認モード（ツール実行時に毎回確認するか、自動で許可するか等）を切り替える（session/set_mode）。
  async setMode(modeId: ApprovalModeValue): Promise<SetSessionModeResponse> {
    const conn = this.ensureConnection();
    if (!this.sessionId) {
      throw new Error('No active ACP session');
    }
    logger.log('[ACP] Sending session/set_mode:', modeId);
    const res = await conn.setSessionMode({
      sessionId: this.sessionId,
      modeId,
    });
    logger.log('[ACP] set_mode response:', res);
    return res;
  }

  // 【補足】拡張メソッド getAccountInfo で、認証方式・モデル・API のベース URL・API キーの環境変数名を取得する。
  // 値が欠けていれば null に揃える（API キーそのものではなく、キーを読む環境変数の「名前」）。
  async getAccountInfo(): Promise<{
    authType: string | null;
    model: string | null;
    baseUrl: string | null;
    apiKeyEnvKey: string | null;
  }> {
    const conn = this.ensureConnection();
    const result = await conn.extMethod('getAccountInfo', {
      sessionId: this.sessionId,
    });
    return {
      authType: (result['authType'] as string | null) ?? null,
      model: (result['model'] as string | null) ?? null,
      baseUrl: (result['baseUrl'] as string | null) ?? null,
      apiKeyEnvKey: (result['apiKeyEnvKey'] as string | null) ?? null,
    };
  }

  // 【補足】現在のセッションで使う LLM モデルを切り替える（unstable_setSessionModel）。
  async setModel(modelId: string): Promise<SetSessionModelResponse> {
    const conn = this.ensureConnection();
    if (!this.sessionId) {
      throw new Error('No active ACP session');
    }
    logger.log('[ACP] Sending session/set_model:', modelId);
    const res = await conn.unstable_setSessionModel({
      sessionId: this.sessionId,
      modelId,
    });
    logger.log('[ACP] set_model response:', res);
    return res;
  }

  // 【補足】CLI との接続を切る。段階的に終了させる:
  // 1. 状態を先にクリア（以後の exit イベントでは onDisconnected を呼ばない）
  // 2. 標準入力を閉じる → CLI は入力の終わり（EOF）を検知して自主的に終了する想定
  // 3. SHUTDOWN_GRACE_MS 経っても生きていれば、Windows は taskkill /f /t（ツリーごと強制終了）、
  //    それ以外はプロセスグループ全体（-pid）に SIGTERM
  // 4. さらに SIGTERM_GRACE_MS 経っても生きていれば SIGKILL
  // プロセスが終了したら、残っているタイマーはすべて解除する。
  // このメソッド自体は終了を待たずにすぐ戻る（同期メソッド）。
  disconnect(): void {
    const child = this.child;
    this.child = null;
    this.sdkConnection = null;
    this.sessionId = null;
    if (!child) return;

    if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
      child.stdin.once('error', () => {});
      try {
        child.stdin.end();
      } catch (error) {
        logger.error(
          '[ACP] Failed to close CLI stdin during disconnect:',
          error,
        );
      }
    }

    const childPid = child.pid;
    if (!childPid) return;

    let killTimer: NodeJS.Timeout | undefined;
    const graceTimer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;

      if (process.platform === 'win32') {
        execFile(
          WINDOWS_TASKKILL,
          ['/f', '/t', '/pid', String(childPid)],
          { windowsHide: true, timeout: 2_000 },
          (error) => {
            if (!error) return;
            logger.error('[ACP] taskkill failed for the CLI tree:', error);
            try {
              child.kill();
            } catch {
              // Already gone.
              // （既に終了している）
            }
          },
        );
        return;
      }

      try {
        process.kill(-childPid, 'SIGTERM');
      } catch {
        try {
          child.kill('SIGTERM');
        } catch {
          // Already gone.
          // （既に終了している）
        }
      }
      killTimer = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        try {
          process.kill(-childPid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // Already gone.
            // （既に終了している）
          }
        }
      }, SIGTERM_GRACE_MS);
    }, SHUTDOWN_GRACE_MS);
    child.once('exit', () => {
      clearTimeout(graceTimer);
      if (killTimer) clearTimeout(killTimer);
    });
  }

  // 【補足】子プロセスが存在し、kill されておらず、まだ終了していなければ接続中とみなす。
  get isConnected(): boolean {
    return (
      this.child !== null && !this.child.killed && this.child.exitCode === null
    );
  }

  get hasActiveSession(): boolean {
    return this.sessionId !== null;
  }

  get currentSessionId(): string | null {
    return this.sessionId;
  }
}
