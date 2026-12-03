// 【補足】このファイルの役割: Transport インターフェース（Transport.ts）のローカル実装。
// Qwen Code CLI を子プロセスとして起動し、stdin/stdout 上で 1 行 1 JSON（stream-json 形式）の
// メッセージをやり取りする。packages/sdk-typescript/src/query/createQuery.ts で生成され、
// Query.ts がこれを使って CLI へユーザー入力・制御メッセージを送り、応答を読み取る。
// 主な責務:
//   1. SDK のオプション（TransportOptions）を CLI のコマンドライン引数に変換して起動（spawn / fork）
//   2. write() で stdin に書き込み、readMessages() で stdout を行ごとに JSON として読む
//   3. 中断（AbortController）・close 時の子プロセス終了（SIGTERM → 5 秒後 SIGKILL へ格上げ）
//   4. 親プロセス終了時に子プロセスを残さない後始末、終了コードからのエラー判定
import { spawn, fork, type ChildProcess } from 'node:child_process';
import * as readline from 'node:readline';
import type { Writable, Readable } from 'node:stream';
import type { TransportOptions } from '../types/types.js';
import type { Transport } from './Transport.js';
import { parseJsonLinesStream } from '../utils/jsonLines.js';
import { prepareSpawnInfo } from '../utils/cliPath.js';
import { AbortError } from '../types/errors.js';
import { SdkLogger } from '../utils/logger.js';

const logger = SdkLogger.createLogger('ProcessTransport');

export class ProcessTransport implements Transport {
  // 【補足】static メンバーは全インスタンスで共有（Java の static と同じ）。
  // 親プロセスの 'exit' ハンドラは 1 つだけ登録し、生きている全トランスポートの子プロセスを kill する。
  // インスタンスごとに process.on('exit') を登録するとリスナーが増え続けて警告が出るため、集約している。
  private static activeTransports = new Set<ProcessTransport>();
  private static hasProcessExitHandler = false;
  private static readonly globalProcessExitHandler = (): void => {
    for (const transport of ProcessTransport.activeTransports) {
      transport.killChildProcessOnProcessExit();
    }
  };

  private childProcess: ChildProcess | null = null;
  private childStdin: Writable | null = null;
  private childStdout: Readable | null = null;
  private options: TransportOptions;
  private ready = false;
  private _exitError: Error | null = null;
  private closed = false;
  private inputClosed = false;
  private abortController: AbortController;
  private abortHandler: (() => void) | null = null;
  // 【補足】SIGTERM 後に SIGKILL へ格上げするためのタイマーと、実際に送ったシグナルの記録。
  // sentSignals は、終了が「自分が要求した停止」か「異常終了」かを getProcessExitError() で判定するのに使う。
  private killEscalationTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly sentSignals = new Set<NodeJS.Signals>();

  constructor(options: TransportOptions) {
    this.options = options;
    this.abortController =
      this.options.abortController ?? new AbortController();
    SdkLogger.configure({
      debug: options.debug,
      stderr: options.stderr,
      logLevel: options.logLevel,
    });
    this.initialize();
  }

  // 【補足】コンストラクタから同期的に呼ばれ、CLI 子プロセスを起動する。手順:
  //   1. 既に中断済みなら AbortError
  //   2. CLI 引数・cwd・環境変数（親の env に options.env を上書き）を用意
  //   3. 実行方法（spawnInfo: node / bun / ネイティブバイナリ等）を決定（utils/cliPath.ts）
  //   4. FORK_MODE=1 なら fork（Electron 統合向け）、それ以外は spawn
  //   5. stderr のログ転送、abort 時の kill、親プロセス終了時の後始末、イベントハンドラを登録
  // 失敗時は登録したハンドラを外してから例外を再 throw する。
  private initialize(): void {
    try {
      if (this.abortController.signal.aborted) {
        throw new AbortError('Transport start aborted');
      }

      const cliArgs = this.buildCliArguments();
      const cwd = this.options.cwd ?? process.cwd();
      const env = { ...process.env, ...this.options.env };

      const spawnInfo =
        this.options.spawnInfo ??
        prepareSpawnInfo(this.options.pathToQwenExecutable);

      const stderrMode =
        this.options.debug || this.options.stderr ? 'pipe' : 'ignore';

      // Check if we should use fork for Electron integration
      // Electron 統合のために fork を使うべきかを確認する。
      // 【補足】fork は Node 専用の子プロセス起動で、stdio に加えて 'ipc' チャネルを持つ。
      const useFork = env.FORK_MODE === '1';

      if (useFork) {
        // Detect Electron environment
        // Electron 環境かどうかを検出する。
        const isElectron =
          typeof process !== 'undefined' &&
          process.versions &&
          !!process.versions.electron;

        // In Electron, process.execPath points to Electron, not Node.js
        // When spawnInfo uses process.execPath to run a JS file, we need to handle it specially
        // Electron では process.execPath は Node.js ではなく Electron 本体を指す。
        // spawnInfo が process.execPath で JS ファイルを実行しようとしている場合は特別扱いが必要。
        const isUsingExecPathForJs =
          spawnInfo.args.length > 0 &&
          (spawnInfo.args[0]?.endsWith('.js') ||
            spawnInfo.args[0]?.endsWith('.mjs') ||
            spawnInfo.args[0]?.endsWith('.cjs'));

        let forkModulePath: string;
        let forkArgs: string[];
        let forkExecPath: string | undefined;

        if (isElectron && isUsingExecPathForJs) {
          // In Electron with JS file: use the JS file as module path, rest as args
          // Electron で JS ファイルの場合: JS ファイルをモジュールパスにし、残りを引数にする。
          forkModulePath = spawnInfo.args[0] ?? '';
          forkArgs = [...spawnInfo.args.slice(1), ...cliArgs];
        } else if (
          (spawnInfo.type === 'node' || spawnInfo.type === 'bun') &&
          spawnInfo.args.length > 0
        ) {
          // For node/bun type: command is the runtime, args[0] is the JS module
          // node/bun 型の場合: command がランタイム、args[0] が JS モジュール。
          forkModulePath = spawnInfo.args[0] ?? '';
          forkArgs = [...spawnInfo.args.slice(1), ...cliArgs];
          forkExecPath = spawnInfo.command;
        } else {
          // Native or other types: cannot use fork, fall back to spawn
          // ネイティブなど他の型: fork は使えないので spawn にフォールバックする。
          logger.debug(
            `FORK_MODE enabled but CLI type '${spawnInfo.type}' does not support fork. Falling back to spawn.`,
          );
          forkModulePath = '';
          forkArgs = [];
        }

        // Only use fork if we have a valid module path
        // 有効なモジュールパスがある場合だけ fork を使う。
        // 【補足】`Parameters<typeof fork>[2]` は「fork 関数の第 3 引数の型」を取り出すユーティリティ型。
        // signal に AbortSignal を渡すと、中断時に Node が子プロセスを kill する。
        if (forkModulePath) {
          logger.debug(
            `Forking CLI (${spawnInfo.type}): ${forkModulePath} ${forkArgs.join(' ')}`,
          );

          const forkOptions: Parameters<typeof fork>[2] = {
            cwd,
            env,
            stdio:
              stderrMode === 'pipe'
                ? ['pipe', 'pipe', 'pipe', 'ipc']
                : ['pipe', 'pipe', 'ignore', 'ipc'],
            signal: this.abortController.signal,
          };

          if (forkExecPath) {
            forkOptions.execPath = forkExecPath;
          }

          this.childProcess = fork(forkModulePath, forkArgs, forkOptions);
        } else {
          // Fallback to spawn for native/unsupported types
          // ネイティブ・非対応の型では spawn にフォールバックする。
          logger.debug(
            `Spawning CLI (${spawnInfo.type}): ${spawnInfo.command} ${[...spawnInfo.args, ...cliArgs].join(' ')}`,
          );

          this.childProcess = spawn(
            spawnInfo.command,
            [...spawnInfo.args, ...cliArgs],
            {
              cwd,
              env,
              stdio: ['pipe', 'pipe', stderrMode],
              signal: this.abortController.signal,
            },
          );
        }
      } else {
        logger.debug(
          `Spawning CLI (${spawnInfo.type}): ${spawnInfo.command} ${[...spawnInfo.args, ...cliArgs].join(' ')}`,
        );

        this.childProcess = spawn(
          spawnInfo.command,
          [...spawnInfo.args, ...cliArgs],
          {
            cwd,
            env,
            stdio: ['pipe', 'pipe', stderrMode],
            signal: this.abortController.signal,
          },
        );
      }

      // 【補足】stdin は CLI への入力（write() で使う）、stdout は CLI からの出力（readMessages() で読む）。
      this.childStdin = this.childProcess.stdin;
      this.childStdout = this.childProcess.stdout;

      if (this.options.debug || this.options.stderr) {
        this.childProcess.stderr?.on('data', (data) => {
          logger.debug(data.toString());
        });
      }

      this.abortHandler = () => {
        this.killChildProcess();
      };
      this.abortController.signal.addEventListener('abort', this.abortHandler);
      this.registerForProcessExit();

      this.setupEventHandlers();

      this.ready = true;
      logger.info('CLI process started successfully');
    } catch (error) {
      this.unregisterForProcessExit();
      if (this.abortHandler) {
        this.abortController.signal.removeEventListener(
          'abort',
          this.abortHandler,
        );
        this.abortHandler = null;
      }
      this.ready = false;
      logger.error('Failed to initialize CLI process:', error);
      throw error;
    }
  }

  // 【補足】このインスタンスを、親プロセス終了時に子プロセスを kill する対象として登録する。
  private registerForProcessExit(): void {
    ProcessTransport.activeTransports.add(this);
    if (!ProcessTransport.hasProcessExitHandler) {
      process.on('exit', ProcessTransport.globalProcessExitHandler);
      ProcessTransport.hasProcessExitHandler = true;
    }
  }

  // 【補足】登録解除。最後の 1 つが外れたら共有の 'exit' ハンドラも外す。
  private unregisterForProcessExit(): void {
    ProcessTransport.activeTransports.delete(this);
    if (
      ProcessTransport.hasProcessExitHandler &&
      ProcessTransport.activeTransports.size === 0
    ) {
      process.off('exit', ProcessTransport.globalProcessExitHandler);
      ProcessTransport.hasProcessExitHandler = false;
    }
  }

  private killChildProcess(): void {
    this.requestChildProcessExit();
  }

  // 【補足】穏当な終了要求: まず SIGTERM を送り（CLI が後始末して終了できる）、
  // 5 秒経っても終わらなければ SIGKILL で強制終了する（scheduleChildProcessKillEscalation）。
  private requestChildProcessExit(): void {
    if (!this.childProcess || this.childProcess.exitCode !== null) {
      return;
    }

    if (!this.childProcess.killed) {
      if (this.childProcess.kill('SIGTERM')) {
        this.sentSignals.add('SIGTERM');
      }
    }

    this.scheduleChildProcessKillEscalation(this.childProcess);
  }

  // 【補足】タイマーは unref() して、このタイマーだけが SDK 利用側の Node プロセスの終了を妨げないようにする。
  // 発火時に this.childProcess が同じ子プロセスか確認し、既に別の子・終了済みなら何もしない。
  private scheduleChildProcessKillEscalation(childProcess: ChildProcess): void {
    this.clearKillEscalationTimer();

    this.killEscalationTimer = setTimeout(() => {
      if (
        this.childProcess === childProcess &&
        childProcess.exitCode === null
      ) {
        if (childProcess.kill('SIGKILL')) {
          this.sentSignals.add('SIGKILL');
        }
      }
      this.killEscalationTimer = null;
    }, 5000);

    this.killEscalationTimer.unref?.();
  }

  private clearKillEscalationTimer(): void {
    if (this.killEscalationTimer) {
      clearTimeout(this.killEscalationTimer);
      this.killEscalationTimer = null;
    }
  }

  private killChildProcessOnProcessExit(): void {
    if (!this.childProcess || this.childProcess.exitCode !== null) {
      return;
    }

    try {
      this.childProcess.kill('SIGTERM');
    } catch {
      return;
    }

    // Timers do not reliably run during process exit, so use a best-effort
    // synchronous escalation to avoid leaving child processes behind.
    // プロセス終了中はタイマーが確実には動かないので、子プロセスを残さないよう、
    // ベストエフォートで同期的に（SIGTERM 直後に SIGKILL へ）格上げする。
    try {
      this.childProcess.kill('SIGKILL');
    } catch {
      // Ignore failures during process teardown.
      // プロセス後始末中の失敗は無視する。
    }
  }

  // 【補足】子プロセスの 'error'（起動失敗など）と 'close'（終了し stdio も閉じた）を監視し、
  // ready を false にして、異常終了なら _exitError に記録する。ユーザーによる中断なら AbortError にする。
  // _exitError は waitForExit() / write() / exitError ゲッターを通じて Query.ts 側に伝わる。
  private setupEventHandlers(): void {
    if (!this.childProcess) return;

    this.childProcess.on('error', (error) => {
      this.unregisterForProcessExit();
      this.ready = false;
      if (this.abortController.signal.aborted) {
        this._exitError = new AbortError('CLI process aborted by user');
      } else {
        this._exitError = new Error(`CLI process error: ${error.message}`);
        logger.error(this._exitError.message);
      }
    });

    this.childProcess.on('close', (code, signal) => {
      this.clearKillEscalationTimer();
      this.unregisterForProcessExit();
      this.ready = false;
      if (this.abortController.signal.aborted) {
        this._exitError = new AbortError('CLI process aborted by user');
      } else {
        const error = this.getProcessExitError(code, signal);
        if (error) {
          this._exitError = error;
          logger.error(error.message);
        }
      }
    });
  }

  private getProcessExitError(
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Error | undefined {
    // The CLI can handle SIGTERM by exiting with a cancellation code, and
    // Windows TerminateProcess reports code 1 instead of a signal.
    // CLI は SIGTERM を受けるとキャンセル用の終了コードで終了することがあり、
    // Windows の TerminateProcess はシグナルではなく終了コード 1 を報告する。
    // 【補足】つまり close() 後に自分で送ったシグナルによる終了（シグナル一致、または SIGTERM 後の 130/143、
    // Windows での 1）は「要求どおりの停止」なのでエラーにしない。130=128+SIGINT(2)、143=128+SIGTERM(15)。
    const requestedShutdown =
      this.closed &&
      (signal
        ? this.sentSignals.has(signal)
        : (this.sentSignals.has('SIGTERM') && (code === 130 || code === 143)) ||
          (process.platform === 'win32' &&
            code === 1 &&
            (this.sentSignals.has('SIGTERM') ||
              this.sentSignals.has('SIGKILL'))));
    if (requestedShutdown) return undefined;

    if (code !== 0 && code !== null) {
      return new Error(`CLI process exited with code ${code}`);
    } else if (signal) {
      return new Error(`CLI process terminated by signal ${signal}`);
    }
    return undefined;
  }
  // 【補足】SDK のオプションを CLI のコマンドライン引数に変換する。常に stream-json の入出力と
  // --channel=SDK を指定し（CLI 側が SDK 経由の起動だと分かるように）、指定されたオプションだけを追加する。
  // resume / continue / sessionId は排他で、この優先順位で 1 つだけ使う。extraArgs は最後にそのまま付ける。
  private buildCliArguments(): string[] {
    const args: string[] = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--channel=SDK',
    ];

    if (this.options.model) {
      args.push('--model', this.options.model);
    }

    if (this.options.systemPrompt) {
      args.push('--system-prompt', this.options.systemPrompt);
    }

    if (this.options.appendSystemPrompt) {
      args.push('--append-system-prompt', this.options.appendSystemPrompt);
    }

    if (this.options.permissionMode) {
      args.push('--approval-mode', this.options.permissionMode);
    }

    if (this.options.maxSessionTurns !== undefined) {
      args.push('--max-session-turns', String(this.options.maxSessionTurns));
    }

    if (this.options.coreTools && this.options.coreTools.length > 0) {
      args.push('--core-tools', this.options.coreTools.join(','));
    }

    if (this.options.excludeTools && this.options.excludeTools.length > 0) {
      args.push('--exclude-tools', this.options.excludeTools.join(','));
    }

    if (this.options.allowedTools && this.options.allowedTools.length > 0) {
      args.push('--allowed-tools', this.options.allowedTools.join(','));
    }

    if (this.options.authType) {
      args.push('--auth-type', this.options.authType);
    }

    if (this.options.includePartialMessages) {
      args.push('--include-partial-messages');
    }

    if (this.options.resume) {
      // Resume existing session
      // 既存セッションを再開する。
      args.push('--resume', this.options.resume);
    } else if (this.options.continue) {
      args.push('--continue');
    } else if (this.options.sessionId) {
      // Start new session with specific session ID (for SDK-CLI alignment)
      // 指定したセッション ID で新しいセッションを開始する（SDK と CLI でセッション ID を揃えるため）。
      args.push('--session-id', this.options.sessionId);
    }

    if (this.options.forkSession) {
      args.push('--fork-session');
    }

    if (this.options.maxToolCalls !== undefined) {
      args.push('--max-tool-calls', String(this.options.maxToolCalls));
    }

    if (this.options.maxSubagentDepth !== undefined) {
      args.push('--max-subagent-depth', String(this.options.maxSubagentDepth));
    }

    if (
      this.options.includeDirectories &&
      this.options.includeDirectories.length > 0
    ) {
      args.push(
        '--include-directories',
        this.options.includeDirectories.join(','),
      );
    }

    if (this.options.extensions && this.options.extensions.length > 0) {
      args.push('--extensions', this.options.extensions.join(','));
    }

    if (
      this.options.allowedMcpServerNames &&
      this.options.allowedMcpServerNames.length > 0
    ) {
      args.push(
        '--allowed-mcp-server-names',
        this.options.allowedMcpServerNames.join(','),
      );
    }

    if (this.options.fallbackModel && this.options.fallbackModel.length > 0) {
      args.push('--fallback-model', this.options.fallbackModel.join(','));
    }

    if (this.options.proxy) {
      args.push('--proxy', this.options.proxy);
    }

    if (this.options.sandbox) {
      args.push('--sandbox=true');
    }

    if (this.options.safeMode) {
      args.push('--safe-mode');
    }

    if (this.options.insecure) {
      args.push('--insecure');
    }

    if (this.options.worktree) {
      args.push('--worktree');
    }

    if (
      this.options.disabledSlashCommands &&
      this.options.disabledSlashCommands.length > 0
    ) {
      args.push(
        '--disabled-slash-commands',
        this.options.disabledSlashCommands.join(','),
      );
    }

    if (this.options.extraArgs && this.options.extraArgs.length > 0) {
      args.push(...this.options.extraArgs);
    }

    return args;
  }

  // 【補足】トランスポートを閉じる: stdin を end（CLI に入力終了を伝える）、ハンドラ解除、
  // 子プロセスに終了要求（SIGTERM → 必要なら SIGKILL）。終了完了は待たない（それは waitForExit()）。
  async close(): Promise<void> {
    // Closing must not hide a failure already visible before our shutdown.
    // close する前から既に見えていた失敗を、close によって隠してはならない。
    // 【補足】closed=true にすると以後の終了は「要求どおりの停止」と判定されるので、その前に既存の異常終了を記録しておく。
    if (!this.closed && this.childProcess) {
      const { exitCode, signalCode } = this.childProcess;
      if (exitCode !== null || signalCode !== null) {
        this._exitError ??= this.abortController.signal.aborted
          ? new AbortError('Operation aborted')
          : (this.getProcessExitError(exitCode, signalCode) ?? null);
      }
    }
    this.closed = true;

    if (this.childStdin) {
      this.childStdin.end();
      this.childStdin = null;
    }

    this.unregisterForProcessExit();

    if (this.abortHandler) {
      this.abortController.signal.removeEventListener(
        'abort',
        this.abortHandler,
      );
      this.abortHandler = null;
    }

    this.requestChildProcessExit();

    this.ready = false;
    this.inputClosed = true;
  }

  // 【補足】CLI 子プロセスの終了を待つ。正常終了なら resolve、異常終了・中断なら reject。
  // 既に終了済みなら即座に判定し、そうでなければ 'close' / 'error' イベントを一度だけ待つ。
  // readMessages() が stdout を読み切った後に呼ぶ。
  async waitForExit(): Promise<void> {
    if (!this.childProcess) {
      if (this._exitError) {
        throw this._exitError;
      }
      return;
    }

    if (
      this.childProcess.exitCode !== null ||
      this.childProcess.signalCode !== null
    ) {
      const error =
        this._exitError ??
        (this.abortController.signal.aborted
          ? new AbortError('Operation aborted')
          : this.getProcessExitError(
              this.childProcess.exitCode,
              this.childProcess.signalCode,
            ));
      if (error) {
        this._exitError ??= error;
        throw error;
      }
      return;
    }

    return new Promise<void>((resolve, reject) => {
      const exitHandler = (
        code: number | null,
        signal: NodeJS.Signals | null,
      ) => {
        if (this.abortController.signal.aborted) {
          reject(new AbortError('Operation aborted'));
          return;
        }

        const error = this._exitError ?? this.getProcessExitError(code, signal);
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };

      this.childProcess!.once('close', exitHandler);

      const errorHandler = (error: Error) => {
        this.childProcess!.off('close', exitHandler);
        reject(error);
      };

      this.childProcess!.once('error', errorHandler);

      this.childProcess!.once('close', () => {
        this.childProcess!.off('error', errorHandler);
      });
    });
  }

  // 【補足】CLI の stdin に 1 メッセージ（通常は改行付きの JSON 文字列）を書き込む。
  // 書き込めない状態（中断済み・未準備・close 済み・入力終了・子プロセス終了・異常終了済み）は事前に例外にする。
  // stdin.write() が false を返すのはバッファが満杯という意味で、データ自体はキューされる（Node のバックプレッシャー）。
  write(message: string): void {
    if (this.abortController.signal.aborted) {
      throw new AbortError('Cannot write: operation aborted');
    }

    if (!this.ready || !this.childStdin) {
      throw new Error('Transport not ready for writing');
    }

    if (this.closed) {
      throw new Error('Cannot write to closed transport');
    }

    if (this.inputClosed) {
      throw new Error('Input stream closed');
    }

    if (this.childStdin.writableEnded || this.childStdin.destroyed) {
      this.inputClosed = true;
      logger.warn(
        `Cannot write to ${this.childStdin.writableEnded ? 'ended' : 'destroyed'} stdin stream`,
      );
      throw new Error('Input stream closed');
    }

    if (this.childProcess?.killed || this.childProcess?.exitCode !== null) {
      throw new Error('Cannot write to terminated process');
    }

    if (this._exitError) {
      throw new Error(
        `Cannot write to process that exited with error: ${this._exitError.message}`,
      );
    }

    logger.debug(
      `Writing to stdin (${message.length} bytes): ${message.trim()}`,
    );

    try {
      const written = this.childStdin.write(message);
      if (!written) {
        logger.warn(
          `Write buffer full (${message.length} bytes), data queued. Waiting for drain event...`,
        );
      } else {
        logger.debug(`Write successful (${message.length} bytes)`);
      }
    } catch (error) {
      // Check if this is a stream-closed error (EPIPE, ERR_STREAM_WRITE_AFTER_END, etc.)
      // ストリームが閉じたことによるエラー（EPIPE、ERR_STREAM_WRITE_AFTER_END など）かを確認する。
      const errorMsg = error instanceof Error ? error.message : String(error);
      const isStreamClosedError =
        errorMsg.includes('EPIPE') ||
        errorMsg.includes('ERR_STREAM_WRITE_AFTER_END') ||
        errorMsg.includes('write after end');

      if (isStreamClosedError) {
        this.inputClosed = true;
        logger.warn(`Stream closed, cannot write: ${errorMsg}`);
        throw new Error('Input stream closed');
      }

      // For other errors, maintain original behavior
      // それ以外のエラーは元の挙動を維持する（ready を false にして例外を投げる）。
      this.ready = false;
      const fullErrorMsg = `Failed to write to stdin: ${errorMsg}`;
      logger.error(fullErrorMsg);
      throw new Error(fullErrorMsg);
    }
  }

  // 【補足】CLI の stdout を 1 行ずつ読み、JSON として解析したメッセージを順に yield する非同期ジェネレーター。
  // `async *` で定義し、呼び出し側は `for await (const msg of transport.readMessages())` で読む
  // （Java でいうと非同期版の Iterator）。stdout が閉じたら waitForExit() で異常終了を例外として伝える。
  // finally で readline を必ず閉じる。crlfDelay: Infinity は \r\n を 1 つの改行として扱う指定。
  async *readMessages(): AsyncGenerator<unknown, void, unknown> {
    if (!this.childStdout) {
      throw new Error('Cannot read messages: process not started');
    }

    const rl = readline.createInterface({
      input: this.childStdout,
      crlfDelay: Infinity,
      terminal: false,
    });

    try {
      for await (const message of parseJsonLinesStream(
        rl,
        'ProcessTransport',
      )) {
        yield message;
      }

      await this.waitForExit();
    } finally {
      rl.close();
    }
  }

  get isReady(): boolean {
    return this.ready;
  }

  get exitError(): Error | null {
    return this._exitError;
  }

  // 【補足】stdin だけを閉じて CLI に「これ以上入力しない」と伝える（プロセスは止めない）。
  // Query.ts の TransportWithEndInput 経由で使われる。
  endInput(): void {
    if (this.childStdin) {
      this.childStdin.end();
      this.inputClosed = true;
    }
  }

  getInputStream(): Writable | undefined {
    return this.childStdin || undefined;
  }

  getOutputStream(): Readable | undefined {
    return this.childStdout || undefined;
  }
}
