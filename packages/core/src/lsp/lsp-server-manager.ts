/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config as CoreConfig } from '../config/config.js';
import type { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import { spawn, type ChildProcess } from 'node:child_process';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { globSync } from 'glob';
import { LspConnectionFactory } from './LspConnectionFactory.js';
import {
  DEFAULT_LSP_COMMAND_CHECK_TIMEOUT_MS,
  DEFAULT_LSP_MAX_RESTARTS,
  DEFAULT_LSP_SHUTDOWN_TIMEOUT_MS,
  DEFAULT_LSP_SOCKET_MAX_RETRY_DELAY_MS,
  DEFAULT_LSP_SOCKET_RETRY_DELAY_MS,
  DEFAULT_LSP_STARTUP_TIMEOUT_MS,
  DEFAULT_LSP_WARMUP_DELAY_MS,
} from './constants.js';
import { resolveTextDocumentSync } from './types.js';
import type {
  LspConnectionResult,
  LspProcessDiagnostics,
  LspReconcileResult,
  LspServerConfig,
  LspServerHandle,
  LspServerStatus,
  LspSocketOptions,
  LspTextDocumentSync,
} from './types.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { lspServerConfigHash } from './configHash.js';

const debugLogger = createDebugLogger('LSP');
const SECURITY_SENSITIVE_ENV_KEYS = new Set([
  // Loader and interpreter preload vectors.
  //
  // 日本語
  // ローダーやインタープリターの事前読み込みに使える経路です。
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'LD_AUDIT',
  'LD_LIBRARY_PATH',
  'LD_PRELOAD',
  'NODE_OPTIONS',
  // Shell startup files and npm's own node-options alias: npm maps
  // npm_config_node_options onto the child's NODE_OPTIONS, so blocking only
  // NODE_OPTIONS leaves the same preload reachable one level down.
  //
  // 日本語
  // シェルの起動ファイルと npm 独自の node-options の別名です。
  // npm は npm_config_node_options を子プロセスの NODE_OPTIONS に対応付けるため、
  // NODE_OPTIONS だけを禁止しても、1段下で同じ事前読み込みが可能です。
  'BASH_ENV',
  'ENV',
  'NPM_CONFIG_NODE_OPTIONS',
]);

export interface LspServerManagerOptions {
  requireTrustedWorkspace: boolean;
  workspaceRoot: string;
}

/**
 * Owns the per-session lifecycle of configured LSP servers.
 *
 * The manager is deliberately session-local: it stores one handle per server
 * name, starts/stops subprocess or socket-backed connections, and reconciles
 * config changes without replacing unchanged handles. Callers must pass only
 * configs that have already passed service-level admission checks.
 *
 * 日本語
 * 設定済みの LSP サーバーのセッション単位のライフサイクルを管理します。
 * 意図的にセッション内に閉じ、サーバー名ごとにハンドルを1つ保持します。サブプロセスやソケットで接続を開始、終了し、変わっていないハンドルを置き換えずに設定変更を反映します。呼び出し元から渡す設定は、サービス単位の起動許可の判定を通過済みのものに限ります。
 */
export class LspServerManager {
  private serverHandles: Map<string, LspServerHandle> = new Map();
  private serverConfigHashes: Map<string, string> = new Map();
  /** Serializes hot-reload reconcile calls so stop/start operations do not race. （停止と開始が競合しないよう、稼働中の設定再読み込みによる反映を直列化します。） */
  private reconcileQueue: Promise<unknown> = Promise.resolve();
  private stoppingAll = false;
  private requireTrustedWorkspace: boolean;
  private workspaceRoot: string;

  constructor(
    private readonly config: CoreConfig,
    private readonly workspaceContext: WorkspaceContext,
    private readonly fileDiscoveryService: FileDiscoveryService,
    options: LspServerManagerOptions,
  ) {
    this.requireTrustedWorkspace = options.requireTrustedWorkspace;
    this.workspaceRoot = options.workspaceRoot;
  }

  setServerConfigs(configs: LspServerConfig[]): void {
    this.serverHandles.clear();
    this.serverConfigHashes.clear();
    for (const config of configs) {
      this.serverHandles.set(config.name, {
        config,
        status: 'NOT_STARTED',
      });
      this.serverConfigHashes.set(config.name, lspServerConfigHash(config));
    }
    debugLogger.info(
      `Prepared ${configs.length} LSP server config(s): ${formatServerNames(
        configs.map((config) => config.name),
      )}`,
    );
  }

  /** Drops all prepared handles without attempting process shutdown. （プロセスのシャットダウンは試みず、準備済みのすべてのハンドルを破棄します。） */
  clearServerHandles(): void {
    if (this.serverHandles.size > 0) {
      debugLogger.info(
        `Clearing ${this.serverHandles.size} LSP server handle(s): ${formatServerNames(
          Array.from(this.serverHandles.keys()),
        )}`,
      );
    }
    this.serverHandles.clear();
    this.serverConfigHashes.clear();
  }

  getHandles(): ReadonlyMap<string, LspServerHandle> {
    return this.serverHandles;
  }

  getStatus(): Map<string, LspServerStatus> {
    const statusMap = new Map<string, LspServerStatus>();
    for (const [name, handle] of Array.from(this.serverHandles)) {
      statusMap.set(name, handle.status);
    }
    return statusMap;
  }

  async startAll(): Promise<void> {
    for (const [name, handle] of Array.from(this.serverHandles)) {
      await this.startServer(name, handle);
    }
  }

  /**
   * Stops every server after any in-flight reconcile has drained.
   *
   * This prevents shutdown from clearing handles while a queued reconcile is
   * still able to start a new process.
   *
   * 日本語
   * 進行中の設定反映がすべて終わってから、全サーバーを停止します。
   * 待ち行列にある反映処理がまだ新しいプロセスを起動できる間に、終了処理がハンドルを消さないようにします。
   */
  async stopAll(): Promise<void> {
    this.stoppingAll = true;
    const stop = async () => {
      try {
        for (const [name, handle] of Array.from(this.serverHandles)) {
          await this.stopServer(name, handle);
        }
        this.serverHandles.clear();
        this.serverConfigHashes.clear();
      } finally {
        this.stoppingAll = false;
      }
    };
    const next = this.reconcileQueue.then(stop, stop);
    this.reconcileQueue = next.catch(() => undefined);
    return next;
  }

  async reconcileServerConfigs(
    configs: LspServerConfig[],
  ): Promise<LspReconcileResult> {
    // Keep the returned promise as the caller-visible result, but store a
    // swallowed version in the queue so one failed reconcile does not poison
    // every future hot reload.
    //
    // 日本語
    // 呼び出し元には元の Promise を結果として返します。
    // 待ち行列には失敗を握りつぶした版を保存し、1回の失敗によって
    // 今後の設定再読み込みがすべて失敗しないようにします。
    const run = async () => this.doReconcileServerConfigs(configs);
    const next = this.reconcileQueue.then(run, run);
    this.reconcileQueue = next.catch(() => undefined);
    return next;
  }

  /**
   * Applies a desired config set incrementally.
   *
   * Hashes identify semantic config changes. Unchanged servers keep their
   * existing connection and warm state; removed or changed servers are stopped
   * before their handles are deleted or replaced.
   *
   * 日本語
   * 指定した設定の集合を増分で適用します。
   * 意味のある設定変更をハッシュで識別します。変更のないサーバーでは接続と準備済みの状態を維持します。削除または変更したサーバーは、ハンドルを削除または置き換える前に停止します。
   */
  private async doReconcileServerConfigs(
    configs: LspServerConfig[],
  ): Promise<LspReconcileResult> {
    debugLogger.info(
      `Reconciling LSP server configs: desired=${formatServerNames(
        configs.map((config) => config.name),
      )}`,
    );
    const desiredConfigs = new Map<string, LspServerConfig>();
    const desiredHashes = new Map<string, string>();
    for (const config of configs) {
      desiredConfigs.set(config.name, config);
      desiredHashes.set(config.name, lspServerConfigHash(config));
    }

    const result: LspReconcileResult = {
      added: [],
      removed: [],
      restarted: [],
      unchanged: [],
      failed: [],
    };

    for (const [name, handle] of Array.from(this.serverHandles)) {
      const nextConfig = desiredConfigs.get(name);
      if (!nextConfig) {
        await this.abortAndWaitForStartup(handle);
        await this.stopServer(name, handle);
        this.serverHandles.delete(name);
        this.serverConfigHashes.delete(name);
        result.removed.push(name);
        continue;
      }

      const nextHash = desiredHashes.get(name);
      if (this.serverConfigHashes.get(name) === nextHash) {
        result.unchanged.push(name);
      } else {
        await this.abortAndWaitForStartup(handle);
        await this.stopServer(name, handle);
        const nextHandle: LspServerHandle = {
          config: nextConfig,
          status: 'NOT_STARTED',
        };
        this.serverHandles.set(name, nextHandle);
        await this.startServer(name, nextHandle);
        if (nextHandle.status === 'FAILED') {
          this.serverConfigHashes.delete(name);
          result.failed.push(name);
        } else {
          if (nextHash) {
            this.serverConfigHashes.set(name, nextHash);
          }
          result.restarted.push(name);
        }
      }
    }

    for (const [name, config] of desiredConfigs) {
      if (this.serverHandles.has(name)) {
        continue;
      }
      const handle: LspServerHandle = {
        config,
        status: 'NOT_STARTED',
      };
      this.serverHandles.set(name, handle);
      await this.startServer(name, handle);
      if (handle.status === 'FAILED') {
        this.serverConfigHashes.delete(name);
        result.failed.push(name);
      } else {
        const hash = desiredHashes.get(name);
        if (hash) {
          this.serverConfigHashes.set(name, hash);
        }
        result.added.push(name);
      }
    }

    debugLogger.info(
      `LSP reconcile result: added=${formatServerNames(
        result.added,
      )}, removed=${formatServerNames(
        result.removed,
      )}, restarted=${formatServerNames(
        result.restarted,
      )}, unchanged=${formatServerNames(
        result.unchanged,
      )}, failed=${formatServerNames(result.failed)}`,
    );
    return result;
  }

  /**
   * Ensure tsserver has at least one file open so navto/navtree requests succeed.
   * Latches unsupported attempts to avoid repeated discovery; delivery failures retry.
   *
   *
   * 日本語
   * navto と navtree の要求が成功するよう、tsserver で少なくとも1ファイルが開いている状態にします。対応しない試行は記録して検出を繰り返さず、配信に失敗した場合は再試行します。
   * @param handle - The LSP server handle
   *
   * LSP サーバーのハンドル
   * @param force - Force re-warmup even if already warmed up
   *
   * 準備済みでも再度準備するかどうか
   * @param synchronizeDocument - Service-owned synchronization of the warmup file
   *
   * サービスが行う準備用ファイルの同期
   */
  async warmupTypescriptServer(
    handle: LspServerHandle,
    synchronizeDocument: (uri: string, languageId: string) => boolean,
    force = false,
  ): Promise<void> {
    if (!handle.connection || !this.isTypescriptServer(handle)) {
      return;
    }
    if (handle.warmedUp && !force) {
      return;
    }
    const connection = handle.connection;
    const tsFile = this.findFirstTypescriptFile();
    if (!tsFile) {
      return;
    }
    // A failed forced attempt must stay retryable instead of latching warm. Kept
    // below the discovery guard so a forced attempt that never reaches delivery
    // (no TypeScript file found) cannot permanently destroy an established latch.
    //
    // 日本語
    // 強制試行が失敗した場合は準備済みにせず、再試行できる状態を保ちます。
    // TypeScript ファイルが見つからず配信に至らない場合に、既存の準備済みの印を失わないよう、
    // この処理はファイルの確認より後に置きます。
    if (force) handle.warmedUp = false;

    const uri = pathToFileURL(tsFile).toString();
    const languageId = tsFile.endsWith('.tsx')
      ? 'typescriptreact'
      : tsFile.endsWith('.jsx')
        ? 'javascriptreact'
        : tsFile.endsWith('.js')
          ? 'javascript'
          : 'typescript';
    try {
      const sent = synchronizeDocument(uri, languageId);
      const { change, openClose } = resolveTextDocumentSync(
        handle.textDocumentSync,
      );
      if (!sent && (!openClose || (force && change !== 1 && change !== 2))) {
        debugLogger.warn(
          `TypeScript server ${handle.config.name} warm-up delivered no notification (textDocumentSync=${JSON.stringify(handle.textDocumentSync)})`,
        );
        handle.warmedUp = true;
        return;
      }
      // Give tsserver a moment to build the project.
      //
      // 日本語
      // tsserver がプロジェクトを構築するまで短時間待ちます。
      await new Promise((resolve) =>
        setTimeout(resolve, DEFAULT_LSP_WARMUP_DELAY_MS),
      );
      // Only mark the connection whose warmup has actually settled.
      //
      // 日本語
      // 準備が実際に完了した接続だけに印を付けます。
      if (handle.connection === connection) handle.warmedUp = true;
    } catch (error) {
      // Do not set warmedUp to true on failure, allowing retry
      //
      // 日本語
      // 失敗時は warmedUp を true にせず、再試行できるようにします。
      debugLogger.warn('TypeScript server warm-up failed:', error);
      return;
    }
  }

  /**
   * Check if the given handle is a TypeScript language server.
   *
   *
   * 日本語
   * 指定したハンドルが TypeScript の言語サーバーか確認します。
   * @param handle - The LSP server handle
   *
   * LSP サーバーのハンドル
   * @returns true if it's a TypeScript server
   *
   * TypeScript のサーバーなら true
   */
  isTypescriptServer(handle: LspServerHandle): boolean {
    return (
      handle.config.name.includes('typescript') ||
      (handle.config.command?.includes('typescript') ?? false)
    );
  }

  /**
   * Start individual LSP server with lock to prevent concurrent startup attempts.
   *
   *
   * 日本語
   * 同時に起動しないようロックを使い、個別の LSP サーバーを起動します。
   * @param name - The name of the LSP server
   *
   * LSP サーバーの名前
   * @param handle - The LSP server handle
   *
   * LSP サーバーのハンドル
   */
  private async startServer(
    name: string,
    handle: LspServerHandle,
  ): Promise<void> {
    // A handle can be reached by startAll(), reconcile, or crash restart. Share
    // one startup promise so concurrent callers cannot spawn duplicate servers.
    //
    // 日本語
    // startAll()、設定の反映、異常終了後の再起動から同じハンドルに到達できます。
    // 起動の Promise を共用し、同時の呼び出しでサーバーが重複して起動しないようにします。
    if (handle.startingPromise) {
      return handle.startingPromise;
    }

    if (handle.status === 'IN_PROGRESS' || handle.status === 'READY') {
      return;
    }
    handle.stopRequested = false;
    handle.processExitedUnexpectedly = false;

    handle.startingPromise = this.doStartServer(name, handle).finally(() => {
      handle.startingPromise = undefined;
      handle.startupAbortController = undefined;
    });

    return handle.startingPromise;
  }

  /**
   * Performs startup after the per-handle startup lock is installed.
   *
   * All admission and command safety checks happen before process creation.
   * If creation or initialize fails after resources exist, the catch path tears
   * them down and leaves a FAILED handle for status reporting.
   *
   *
   * 日本語
   * ハンドル単位の起動ロックを設定した後で、起動処理を行います。
   * 起動の許可とコマンドの安全性の確認を、すべてプロセスを作成する前に行います。リソースの作成後に起動や initialize が失敗した場合、catch がリソースを解放し、状態を報告するため FAILED のハンドルを残します。
   * @param name - The name of the LSP server
   *
   * LSP サーバーの名前
   * @param handle - The LSP server handle
   *
   * LSP サーバーのハンドル
   */
  private async doStartServer(
    name: string,
    handle: LspServerHandle,
  ): Promise<void> {
    const workspaceTrusted = this.config.isTrustedFolder();
    if (
      ((this.requireTrustedWorkspace || handle.config.trustRequired) &&
        !workspaceTrusted) ||
      (handle.config.source === 'workspace' &&
        !this.config.isExplicitlyTrustedFolder())
    ) {
      debugLogger.warn(
        `LSP server ${name} requires trusted workspace, skipping startup. Workspace .lsp.json requires explicit trust: enable security.folderTrust.enabled in user settings and trust this folder, or grant IDE workspace trust.`,
      );
      // The admission early-returns precede the `try` that assigns
      // handle.error, so record the cause here — a bare FAILED state gives
      // the diagnostics surfaces nothing to render. processDiagnostics is
      // cleared alongside so a stderr tail from an earlier attempt is not
      // mistaken for the cause of this refusal.
      //
      // 日本語
      // 起動を許可する判定による早期 return は、handle.error を設定する `try` より前にあるので、
      // ここで原因を記録します。FAILED の状態だけでは診断表示に描画する理由がありません。
      // processDiagnostics も同時に消去し、
      // 以前の試行の標準エラー出力の末尾を、
      // 今回の拒否の原因と誤解しないようにします。
      handle.error = new Error('server requires a trusted workspace');
      handle.processDiagnostics = undefined;
      handle.status = 'FAILED';
      this.serverConfigHashes.delete(name);
      return;
    }

    // Check workspace trust before starting the server
    //
    // 日本語
    // サーバーの起動前に、ワークスペースの信頼状態を確認します。
    const trusted = await this.checkWorkspaceTrust(
      name,
      handle.config,
      workspaceTrusted,
    );
    if (!trusted) {
      debugLogger.warn(
        `Workspace trust check failed, not starting LSP server ${name}`,
      );
      // The gate above rejects on the same predicate this check uses, so this
      // branch is unreachable and records no cause; the reachable gate does.
      //
      // 日本語
      // 上の判定が同じ条件で拒否するため、この分岐には到達せず、原因を記録しません。
      // 到達できる上の判定で記録します。
      handle.status = 'FAILED';
      this.serverConfigHashes.delete(name);
      return;
    }

    // Check if command exists
    //
    // 日本語
    // コマンドが存在するか確認します。
    if (handle.config.command) {
      const commandCwd = handle.config.workspaceFolder ?? this.workspaceRoot;
      // Check path safety before any command probe can spawn the configured
      // executable.
      //
      // 日本語
      // コマンドを確認する処理が設定済みの実行ファイルを起動する前に、
      // パスの安全性を検証します。
      if (
        !this.isPathSafe(handle.config.command, this.workspaceRoot, commandCwd)
      ) {
        debugLogger.warn(
          `LSP server ${name} command path is unsafe: ${handle.config.command}`,
        );
        handle.error = new Error(
          `command path is unsafe: ${handle.config.command}`,
        );
        handle.processDiagnostics = undefined;
        handle.status = 'FAILED';
        this.serverConfigHashes.delete(name);
        return;
      }

      if (
        !(await this.commandExists(
          handle.config.command,
          handle.config.env,
          commandCwd,
        ))
      ) {
        debugLogger.warn(
          `LSP server ${name} command not found: ${handle.config.command}`,
        );
        handle.error = new Error(`command not found: ${handle.config.command}`);
        handle.processDiagnostics = undefined;
        handle.status = 'FAILED';
        this.serverConfigHashes.delete(name);
        return;
      }
    }

    try {
      const startupAbortController = new AbortController();
      handle.startupAbortController = startupAbortController;
      handle.error = undefined;
      handle.processDiagnostics = undefined;
      handle.warmedUp = false;
      handle.textDocumentSync = undefined;
      handle.status = 'IN_PROGRESS';
      debugLogger.info(
        `Starting LSP server ${name}: command=${
          handle.config.command ?? '<none>'
        }, transport=${handle.config.transport}, languages=${formatServerNames(
          handle.config.languages,
        )}`,
      );

      // Create LSP connection
      //
      // 日本語
      // LSP 接続を作成します。
      const connection = await this.createLspConnection(
        handle.config,
        startupAbortController.signal,
      );
      handle.connection = connection.connection;
      handle.process = connection.process;
      handle.processDiagnostics = connection.processDiagnostics;

      const startupExit = this.createStartupExitWatcher(name, handle);
      try {
        // Initialize LSP server
        //
        // 日本語
        // LSP サーバーを初期化します。
        handle.textDocumentSync = await this.raceStartupAbort(
          this.initializeLspServer(connection, handle.config),
          startupAbortController.signal,
          undefined,
          startupExit?.promise,
        );
      } finally {
        startupExit?.dispose();
      }

      handle.status = 'READY';
      this.attachRestartHandler(name, handle);
      debugLogger.info(`LSP server ${name} started successfully`);
    } catch (error) {
      handle.status = 'FAILED';
      handle.error = error as Error;
      const processDiagnostics =
        typeof error === 'object' && error !== null
          ? (error as { processDiagnostics?: LspProcessDiagnostics })
              .processDiagnostics
          : undefined;
      if (processDiagnostics) {
        handle.processDiagnostics = processDiagnostics;
      }
      this.serverConfigHashes.delete(name);
      if (!handle.processExitedUnexpectedly) {
        handle.stopRequested = true;
      }
      await this.releaseServerResources(name, handle, false);
      if (handle.processDiagnostics) {
        debugLogger.error(
          `LSP server ${name} process diagnostics:`,
          handle.processDiagnostics,
        );
      }
      handle.connection = undefined;
      handle.process = undefined;
      debugLogger.error(`LSP server ${name} failed to start:`, error);
    }
  }

  /**
   * Stops a server and resets runtime-only handle state.
   *
   * 日本語
   * サーバーを停止し、ハンドルの実行時専用の状態をリセットします。
   */
  private async stopServer(
    name: string,
    handle: LspServerHandle,
  ): Promise<void> {
    debugLogger.info(`Stopping LSP server ${name}`);
    handle.stopRequested = true;
    handle.startupAbortController?.abort();

    if (handle.startingPromise) {
      await handle.startingPromise;
    }
    await this.releaseServerResources(name, handle, true);
    handle.connection = undefined;
    handle.process = undefined;
    handle.processDiagnostics = undefined;
    handle.status = 'NOT_STARTED';
    handle.warmedUp = false;
    handle.restartAttempts = 0;
    debugLogger.info(`LSP server ${name} stopped`);
  }

  private async abortAndWaitForStartup(handle: LspServerHandle): Promise<void> {
    if (!handle.startingPromise) {
      return;
    }
    handle.startupAbortController?.abort();
    await handle.startingPromise.catch(() => undefined);
  }

  /**
   * Releases runtime resources for a handle without changing its logical config.
   *
   * Connection shutdown and process termination are intentionally isolated so a
   * broken JSON-RPC stream cannot prevent killing an owned server process.
   *
   * 日本語
   * ハンドルの論理設定を変更せず、実行時リソースを解放します。
   * JSON-RPC ストリームが壊れた場合も、所有するサーバープロセスを終了できるよう、接続のシャットダウンとプロセスの終了を分離しています。
   */
  private async releaseServerResources(
    name: string,
    handle: LspServerHandle,
    graceful: boolean,
  ): Promise<void> {
    // Connection teardown and process kill are separate on purpose: a broken
    // pipe during end()/shutdown() must not prevent killing an owned process.
    //
    // 日本語
    // 接続の後始末とプロセスの終了は意図的に分けています。
    // end() または shutdown() でパイプが壊れても、所有するプロセスを終了できる必要があります。
    if (handle.connection) {
      try {
        if (graceful) {
          await this.shutdownConnection(handle);
        } else {
          handle.connection.end();
        }
      } catch (error) {
        debugLogger.error(`Error closing LSP server ${name}:`, error);
      }
    }

    if (handle.process && handle.process.exitCode === null) {
      try {
        handle.process.kill();
      } catch (error) {
        debugLogger.warn(`Error killing LSP server ${name} process:`, error);
      }
    }
  }

  /**
   * Performs graceful LSP shutdown with a bounded wait, then always closes the
   * underlying JSON-RPC connection to avoid retaining streams or sockets.
   *
   * 日本語
   * 待機時間に上限を設けて LSP を正常にシャットダウンします。その後、ストリームやソケットが残らないよう、基盤の JSON-RPC 接続を必ず閉じます。
   */
  private async shutdownConnection(handle: LspServerHandle): Promise<void> {
    if (!handle.connection) {
      return;
    }
    try {
      const shutdownPromise = handle.connection.shutdown();
      void shutdownPromise.catch(() => undefined);
      const timeout =
        handle.config.shutdownTimeout ?? DEFAULT_LSP_SHUTDOWN_TIMEOUT_MS;
      let timerId: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          shutdownPromise,
          new Promise<void>((resolve) => {
            timerId = setTimeout(resolve, timeout);
            if (
              typeof timerId === 'object' &&
              timerId !== null &&
              'unref' in timerId
            ) {
              timerId.unref();
            }
          }),
        ]);
      } finally {
        if (timerId !== undefined) {
          clearTimeout(timerId);
        }
      }
    } finally {
      // Always end the JSON-RPC connection, even if shutdown rejects or times
      // out, so streams and socket handles are not retained.
      //
      // 日本語
      // シャットダウンが失敗したりタイムアウトしたりしても、ストリームやソケットのハンドルを
      // 残さないよう、JSON-RPC 接続を必ず終了します。
      handle.connection.end();
    }
  }

  private attachRestartHandler(name: string, handle: LspServerHandle): void {
    if (!handle.process) {
      return;
    }
    handle.process.once('exit', (code, signal) => {
      if (handle.stopRequested) {
        return;
      }
      handle.processExitedUnexpectedly = true;
      // The exit the diagnostics surfaces render as the cause: without it a
      // crash-exhausted handle reads as a bare `failed`, indistinguishable
      // from a missing binary.
      //
      // 日本語
      // 診断の表示先が原因として表示する終了情報です。
      // 情報がなければ、異常終了後の再試行を使い切ったハンドルに `failed` とだけ表示され、
      // バイナリが見つからない場合と区別できません。
      const exitCause = () =>
        new Error(
          `server process exited (code ${code ?? 'unknown'}, signal ${signal ?? 'unknown'})`,
        );
      // Only unexpected process exits can trigger restart. Explicit stops set
      // stopRequested before terminating the process.
      //
      // 日本語
      // 再起動を発動するのは、予期しないプロセスの終了だけです。
      // 明示的に停止するときは、プロセスを終了する前に stopRequested を設定します。
      if (!handle.config.restartOnCrash) {
        debugLogger.warn(
          `LSP server ${name} exited but restartOnCrash is disabled`,
        );
        handle.error = exitCause();
        handle.status = 'FAILED';
        this.serverConfigHashes.delete(name);
        return;
      }
      const maxRestarts = handle.config.maxRestarts ?? DEFAULT_LSP_MAX_RESTARTS;
      if (maxRestarts <= 0) {
        debugLogger.warn(
          `LSP server ${name} exited but maxRestarts is ${maxRestarts}`,
        );
        handle.error = exitCause();
        handle.status = 'FAILED';
        this.serverConfigHashes.delete(name);
        return;
      }
      const attempts = handle.restartAttempts ?? 0;
      if (attempts >= maxRestarts) {
        debugLogger.warn(
          `LSP server ${name} reached max restart attempts (${maxRestarts}), stopping restarts`,
        );
        handle.error = exitCause();
        handle.status = 'FAILED';
        this.serverConfigHashes.delete(name);
        return;
      }
      handle.restartAttempts = attempts + 1;
      debugLogger.warn(
        `LSP server ${name} exited (code ${code ?? 'unknown'}), restarting (${handle.restartAttempts}/${maxRestarts})`,
      );
      this.enqueueCrashRestart(name, handle);
    });
  }

  private createStartupExitWatcher(
    name: string,
    handle: LspServerHandle,
  ):
    | {
        promise: Promise<never>;
        dispose: () => void;
      }
    | undefined {
    if (!handle.process) {
      return undefined;
    }
    let onExit:
      | ((code: number | null, signal: NodeJS.Signals | null) => void)
      | undefined;
    const promise = new Promise<never>((_, reject) => {
      onExit = (code, signal) => {
        handle.processExitedUnexpectedly = true;
        reject(
          new Error(
            `LSP server ${name} exited before initialization completed (code ${
              code ?? 'unknown'
            }, signal ${signal ?? 'unknown'})`,
          ),
        );
      };
      handle.process!.once('exit', onExit);
    });
    return {
      promise,
      dispose: () => {
        if (onExit) {
          handle.process?.off('exit', onExit);
        }
      },
    };
  }

  private enqueueCrashRestart(name: string, handle: LspServerHandle): void {
    const restart = async () => {
      if (handle.startingPromise) {
        await handle.startingPromise.catch(() => undefined);
      }
      if (
        this.stoppingAll ||
        this.serverHandles.get(name) !== handle ||
        handle.stopRequested
      ) {
        return;
      }
      this.resetHandle(handle);
      await this.startServer(name, handle);
      if (handle.status === 'FAILED') {
        this.serverConfigHashes.delete(name);
      }
    };
    const next = this.reconcileQueue.then(restart, restart);
    this.reconcileQueue = next.catch(() => undefined);
    void next.catch((error) => {
      debugLogger.warn(`LSP server ${name} crash restart failed:`, error);
    });
  }

  private resetHandle(handle: LspServerHandle): void {
    // Crash restart reuses the same logical handle, so clear runtime resources
    // while preserving config and restartAttempts.
    //
    // 日本語
    // 異常終了後の再起動では同じ論理ハンドルを使うため、実行時リソースを消去し、
    // config と restartAttempts は維持します。
    if (handle.connection) {
      try {
        handle.connection.end();
      } catch (error) {
        debugLogger.warn('Error closing LSP connection during reset:', error);
      }
    }
    if (handle.process && handle.process.exitCode === null) {
      try {
        handle.process.kill();
      } catch (error) {
        debugLogger.warn('Error killing LSP process during reset:', error);
      }
    }
    handle.connection = undefined;
    handle.process = undefined;
    handle.processDiagnostics = undefined;
    handle.status = 'NOT_STARTED';
    handle.error = undefined;
    handle.warmedUp = false;
    handle.stopRequested = false;
    handle.processExitedUnexpectedly = false;
  }

  private buildProcessEnv(
    env: Record<string, string> | undefined,
  ): NodeJS.ProcessEnv | undefined {
    if (!env || Object.keys(env).length === 0) {
      return undefined;
    }
    const filteredEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
      if (SECURITY_SENSITIVE_ENV_KEYS.has(key.toUpperCase())) {
        debugLogger.warn(
          `Ignoring security-sensitive LSP server env override: ${key}`,
        );
        continue;
      }
      filteredEnv[key] = value;
    }
    return { ...process.env, ...filteredEnv };
  }

  /**
   * Builds the environment used only for the pre-start command probe.
   *
   * The probe runs `command --version`, so a workspace-controlled PATH could
   * redirect a bare command such as `clangd` to an unintended executable before
   * the real LSP server startup path is reached. Keep regular env values that
   * probes may need, but always resolve commands through the current process
   * PATH instead of `.lsp.json`.
   *
   * 日本語
   * 起動前のコマンド確認だけに使う環境を組み立てます。
   * 確認では `command --version` を実行します。ワークスペースが PATH を指定できると、本来の LSP サーバーを起動する前に、`clangd` などパスを持たないコマンドを意図しない実行ファイルへ向けられます。確認に必要な通常の環境変数は維持しつつ、コマンドは常に現在のプロセスの PATH で解決し、`.lsp.json` の PATH は使いません。
   */
  private buildCommandProbeEnv(
    env: Record<string, string> | undefined,
  ): NodeJS.ProcessEnv | undefined {
    if (!env || Object.keys(env).length === 0) {
      return undefined;
    }
    const filteredEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
      const normalizedKey = key.toUpperCase();
      if (
        normalizedKey === 'PATH' ||
        SECURITY_SENSITIVE_ENV_KEYS.has(normalizedKey)
      ) {
        debugLogger.warn(
          `Ignoring security-sensitive LSP command probe env override: ${key}`,
        );
        continue;
      }
      filteredEnv[key] = value;
    }
    return { ...process.env, ...filteredEnv };
  }

  private async connectSocketWithRetry(
    socket: LspSocketOptions,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<
    Awaited<ReturnType<typeof LspConnectionFactory.createSocketConnection>>
  > {
    // Socket-based servers may need a short boot window after the command is
    // spawned. Retry until the startup deadline instead of failing immediately.
    //
    // 日本語
    // ソケット接続を使うサーバーは、コマンドを起動してから短い準備時間が必要な場合があります。
    // 即座に失敗させず、起動期限まで再試行します。
    const deadline = Date.now() + timeoutMs;
    let attempt = 0;
    while (true) {
      this.throwIfStartupAborted(signal);
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error('LSP server connection timeout');
      }
      try {
        return await this.raceStartupAbort(
          LspConnectionFactory.createSocketConnection(socket, remaining),
          signal,
          (connection) => connection.connection.end(),
        );
      } catch (error) {
        attempt += 1;
        if (Date.now() >= deadline) {
          throw error;
        }
        const delay = Math.min(
          DEFAULT_LSP_SOCKET_RETRY_DELAY_MS * attempt,
          DEFAULT_LSP_SOCKET_MAX_RETRY_DELAY_MS,
        );
        await this.delayWithAbort(delay, signal);
      }
    }
  }

  private throwIfStartupAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
      throw new Error('LSP server startup cancelled');
    }
  }

  private async delayWithAbort(
    delayMs: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (!signal) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return;
    }
    this.throwIfStartupAborted(signal);
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timerId);
        signal.removeEventListener('abort', onAbort);
        reject(new Error('LSP server startup cancelled'));
      };
      const timerId = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, delayMs);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async raceStartupAbort<T>(
    promise: Promise<T>,
    signal: AbortSignal | undefined,
    cleanupAfterAbort?: (value: T) => void,
    failurePromise?: Promise<never>,
  ): Promise<T> {
    if (!signal) {
      if (!failurePromise) {
        return promise;
      }
      void promise.catch(() => undefined);
      void failurePromise.catch(() => undefined);
      return Promise.race([promise, failurePromise]);
    }
    this.throwIfStartupAborted(signal);
    let abortWon = false;
    const observedPromise = promise.then(
      (value) => {
        if (abortWon) {
          cleanupAfterAbort?.(value);
        }
        return value;
      },
      (error: unknown) => {
        throw error;
      },
    );
    void observedPromise.catch(() => undefined);
    if (failurePromise) {
      void failurePromise.catch(() => undefined);
    }
    let onAbort: (() => void) | undefined;
    try {
      const raceInputs: Array<Promise<T> | Promise<never>> = [
        observedPromise,
        new Promise<T>((_, reject) => {
          onAbort = () => {
            abortWon = true;
            signal.removeEventListener('abort', onAbort!);
            reject(new Error('LSP server startup cancelled'));
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ];
      if (failurePromise) {
        raceInputs.push(failurePromise);
      }
      return await Promise.race(raceInputs);
    } finally {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  /**
   * Creates a transport-specific LSP connection.
   *
   * For stdio, the spawned process is always owned by this manager. For
   * tcp/socket, the process is owned only when a command was provided; otherwise
   * the connection is to an externally managed daemon.
   *
   * 日本語
   * 通信方式に応じた LSP 接続を作成します。
   * 標準入出力の場合、起動したプロセスは常にこのマネージャーが所有します。TCP やソケット接続では、コマンドを指定したときだけプロセスを所有し、それ以外は外部で管理されるデーモンに接続します。
   */
  private async createLspConnection(
    config: LspServerConfig,
    signal?: AbortSignal,
  ): Promise<LspConnectionResult> {
    const workspaceFolder = config.workspaceFolder ?? this.workspaceRoot;
    const startupTimeout =
      config.startupTimeout ?? DEFAULT_LSP_STARTUP_TIMEOUT_MS;
    const env = this.buildProcessEnv(config.env);

    if (config.transport === 'stdio') {
      if (!config.command) {
        throw new Error('LSP stdio transport requires a command');
      }

      // Fix: use cwd as cwd instead of rootUri
      //
      // 日本語
      // 作業ディレクトリに rootUri ではなく cwd を使います。
      const lspConnection = await LspConnectionFactory.createStdioConnection(
        config.command,
        config.args ?? [],
        { cwd: workspaceFolder, env },
        startupTimeout,
      );

      return {
        connection: lspConnection.connection,
        process: lspConnection.process as ChildProcess,
        processDiagnostics: lspConnection.processDiagnostics,
        shutdown: async () => {
          await lspConnection.connection.shutdown();
        },
        exit: () => {
          if (lspConnection.process && !lspConnection.process.killed) {
            (lspConnection.process as ChildProcess).kill();
          }
          lspConnection.connection.end();
        },
        initialize: async (params: unknown) =>
          lspConnection.connection.initialize(params),
      };
    } else if (config.transport === 'tcp' || config.transport === 'socket') {
      if (!config.socket) {
        throw new Error('LSP socket transport requires host/port or path');
      }

      let process: ChildProcess | undefined;
      let processDiagnostics: LspProcessDiagnostics | undefined;
      let earlyExit:
        | {
            promise: Promise<never>;
            dispose: () => void;
          }
        | undefined;
      if (config.command) {
        this.throwIfStartupAborted(signal);
        processDiagnostics = { stderrTail: '' };
        process = spawn(config.command, config.args ?? [], {
          cwd: workspaceFolder,
          env,
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        process.stderr?.on('data', (chunk: Buffer | string) => {
          processDiagnostics!.stderrTail = (
            processDiagnostics!.stderrTail + chunk.toString()
          ).slice(-4000);
        });
        earlyExit = this.watchSocketProcessEarlyExit(
          process,
          processDiagnostics,
        );
        await this.waitForSocketProcessSpawn(process, signal);
      }

      try {
        const socketConnection = this.connectSocketWithRetry(
          config.socket,
          startupTimeout,
          signal,
        );
        const lspConnection = process
          ? await this.waitForSocketConnectionOrProcessExit(
              socketConnection,
              earlyExit!,
            )
          : await socketConnection;

        return {
          connection: lspConnection.connection,
          process,
          processDiagnostics,
          shutdown: async () => {
            await lspConnection.connection.shutdown();
          },
          exit: () => {
            lspConnection.connection.end();
          },
          initialize: async (params: unknown) =>
            lspConnection.connection.initialize(params),
        };
      } catch (error) {
        if (
          processDiagnostics &&
          error instanceof Error &&
          !('processDiagnostics' in error)
        ) {
          (
            error as Error & { processDiagnostics: LspProcessDiagnostics }
          ).processDiagnostics = processDiagnostics;
        }
        if (process && process.exitCode === null) {
          process.kill();
        }
        throw error;
      }
    } else {
      throw new Error(`Unsupported transport: ${config.transport}`);
    }
  }

  private async waitForSocketConnectionOrProcessExit(
    socketConnection: Promise<
      Awaited<ReturnType<typeof LspConnectionFactory.createSocketConnection>>
    >,
    earlyExit: { promise: Promise<never>; dispose: () => void },
  ): Promise<
    Awaited<ReturnType<typeof LspConnectionFactory.createSocketConnection>>
  > {
    try {
      return await Promise.race([socketConnection, earlyExit.promise]);
    } finally {
      earlyExit.dispose();
    }
  }

  /**
   * Waits for the LSP server child process to successfully spawn.
   *
   * Resolves when the 'spawn' event fires, rejects if an error occurs during
   * spawning or if the provided abort signal is triggered. Ensures all event
   * listeners are cleaned up regardless of outcome to prevent memory leaks.
   *
   *
   * 日本語
   * LSP サーバーの子プロセスが起動するのを待ちます。
   * 'spawn' イベントで完了し、起動時のエラーか、渡した中断シグナルで拒否します。メモリリークを防ぐため、結果にかかわらずイベントリスナーを後始末します。
   * @param process - The child process to monitor for successful spawn
   *
   * 起動の成否を監視する子プロセス
   * @param signal - Optional AbortSignal to cancel the wait; if already aborted,
   *                 the process is killed immediately and the promise rejects
   *
   * 待機を取り消す任意の AbortSignal。すでに中断済みならプロセスを直ちに終了し、Promise を拒否します。
   */
  private async waitForSocketProcessSpawn(
    process: ChildProcess,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    this.throwIfStartupAborted(signal);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        process.off('spawn', onSpawn);
        process.off('error', onError);
        signal?.removeEventListener('abort', onAbort);
      };
      const settle = (complete: () => void) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        complete();
      };
      const onSpawn = () => settle(resolve);
      const onError = (error: Error) =>
        settle(() =>
          reject(new Error(`Failed to spawn LSP server: ${error.message}`)),
        );
      const onAbort = () =>
        settle(() => {
          if (process.exitCode === null) {
            try {
              process.kill();
            } catch (error) {
              debugLogger.warn(
                'Error killing aborted LSP socket process:',
                error,
              );
            }
          }
          reject(new Error('LSP server startup cancelled'));
        });

      process.once('spawn', onSpawn);
      process.once('error', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
      }
    });
  }

  private watchSocketProcessEarlyExit(
    process: ChildProcess,
    diagnostics: LspProcessDiagnostics | undefined,
  ): { promise: Promise<never>; dispose: () => void } {
    let onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
    const promise = new Promise<never>((_, reject) => {
      onExit = (code, signal) => {
        if (diagnostics) {
          diagnostics.exitCode = code;
          diagnostics.exitSignal = signal;
        }
        reject(
          new Error(
            `LSP server exited before socket connection was ready: code=${
              code ?? 'unknown'
            }, signal=${signal ?? 'none'}`,
          ),
        );
      };
      process.once('exit', onExit);
    });
    return {
      promise,
      dispose: () => {
        process.off('exit', onExit);
      },
    };
  }

  /**
   * Initialize LSP server
   *
   * 日本語
   * LSP サーバーを初期化します。
   */
  private async initializeLspServer(
    connection: LspConnectionResult,
    config: LspServerConfig,
  ): Promise<LspTextDocumentSync | undefined> {
    const workspaceFolderPath = config.workspaceFolder ?? this.workspaceRoot;
    const workspaceFolder = {
      name: path.basename(workspaceFolderPath) || workspaceFolderPath,
      uri: config.rootUri,
    };

    const initializeParams = {
      processId: process.pid,
      rootUri: config.rootUri,
      rootPath: workspaceFolderPath,
      workspaceFolders: [workspaceFolder],
      capabilities: {
        textDocument: {
          completion: { dynamicRegistration: false },
          hover: { dynamicRegistration: false },
          definition: { dynamicRegistration: false },
          references: { dynamicRegistration: false },
          documentSymbol: { dynamicRegistration: false },
          codeAction: { dynamicRegistration: false },
        },
        workspace: {
          workspaceFolders: true,
        },
      },
      initializationOptions: config.initializationOptions,
    };

    const result = (await connection.initialize(initializeParams)) as
      | { capabilities?: { textDocumentSync?: LspTextDocumentSync } }
      | undefined;

    // Send initialized notification and workspace folders change to help servers (e.g. tsserver)
    // create projects in the correct workspace.
    //
    // 日本語
    // tsserver などが正しいワークスペースにプロジェクトを作れるよう、
    // 初期化済みの通知とワークスペースフォルダーの変更を送ります。
    connection.connection.send({
      jsonrpc: '2.0',
      method: 'initialized',
      params: {},
    });
    connection.connection.send({
      jsonrpc: '2.0',
      method: 'workspace/didChangeWorkspaceFolders',
      params: {
        event: {
          added: [workspaceFolder],
          removed: [],
        },
      },
    });

    if (config.settings && Object.keys(config.settings).length > 0) {
      connection.connection.send({
        jsonrpc: '2.0',
        method: 'workspace/didChangeConfiguration',
        params: {
          settings: config.settings,
        },
      });
    }

    return result?.capabilities?.textDocumentSync;
  }

  /**
   * Check if command exists by spawning it with --version.
   * Only returns false when the spawn itself fails (e.g. ENOENT).
   * A timeout means the process started successfully (command exists)
   * but didn't exit in time — common for servers like jdtls that
   * don't support --version and start their full runtime instead.
   *
   *
   * 日本語
   * --version 付きで起動し、コマンドが存在するか確認します。false を返すのは起動自体が失敗した場合（ENOENT など）だけです。タイムアウトした場合は、コマンドが存在してプロセスが起動したものの、期限内に終了しなかったことを示します。たとえば jdtls は --version に対応せず、代わりにランタイム全体を起動します。
   * @param command - The command to check
   *
   * 確認するコマンド
   * @param env - Optional environment variables
   *
   * 任意の環境変数
   * @param cwd - Optional working directory
   *
   * 任意の作業ディレクトリ
   * @returns true if the command can be spawned, false if not found
   *
   * コマンドを起動できれば true、見つからなければ false
   */
  private async commandExists(
    command: string,
    env?: Record<string, string>,
    cwd?: string,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const settle = (value: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timerId);
        resolve(value);
      };
      const child = spawn(command, ['--version'], {
        stdio: ['ignore', 'ignore', 'ignore'],
        cwd: cwd ?? this.workspaceRoot,
        env: this.buildCommandProbeEnv(env),
      });

      child.on('error', () => {
        settle(false);
      });

      child.on('exit', (code) => {
        // 127 typically indicates command not found in shell
        //
        // 日本語
        // 終了コード127は通常、シェルがコマンドを見つけられなかったことを示します。
        settle(code !== 127);
      });

      // If the process is still running after the timeout, it means the
      // command was found and started — it just didn't finish in time.
      // This is expected for servers like jdtls that don't support --version.
      //
      // 日本語
      // タイムアウト後もプロセスが動作中なら、
      // コマンドが見つかって起動し、時間内に終了しなかっただけです。
      // --version に対応しない jdtls などのサーバーでは想定内の挙動です。
      const timerId = setTimeout(() => {
        if (!settled) {
          child.kill();
          settle(true);
        }
      }, DEFAULT_LSP_COMMAND_CHECK_TIMEOUT_MS);
      if (
        typeof timerId === 'object' &&
        timerId !== null &&
        'unref' in timerId
      ) {
        timerId.unref();
      }
    });
  }

  /**
   * Check path safety.
   *
   * Allows:
   * - Bare command names (resolved via PATH, e.g. "clangd")
   * - Absolute paths (explicit user intent, e.g. "/usr/bin/clangd")
   *
   * Blocks:
   * - Relative paths that escape the workspace (e.g. "../../bin/evil")
   *
   * 日本語
   * パスの安全性を確認します。PATH から解決するパスのないコマンド名（"clangd" など）と、ユーザーの意図が明確な絶対パス（"/usr/bin/clangd" など）を許可します。上の拒否例のように、ワークスペースの外へ出る相対パスは拒否します。
   */
  private isPathSafe(
    command: string,
    workspacePath: string,
    cwd?: string,
  ): boolean {
    // Allow commands without path separators (global PATH commands like 'typescript-language-server')
    // These are resolved by the shell from PATH and are generally safe
    //
    // 日本語
    // パス区切り文字のないコマンド（'typescript-language-server' など PATH 上のコマンド）を許可します。
    // シェルが PATH から解決し、通常は安全です。
    if (!command.includes(path.sep) && !command.includes('/')) {
      return true;
    }

    // Allow absolute paths — the user explicitly specified a full path to
    // the server binary (e.g. /usr/bin/clangd, /opt/tools/jdtls/bin/jdtls).
    // Trust checks (workspace trust + user consent) already gate server startup.
    //
    // 日本語
    // ユーザーがサーバーバイナリの完全なパスを明示しているため、絶対パスを許可します。
    // /usr/bin/clangd や /opt/tools/jdtls/bin/jdtls などが該当します。
    // ワークスペースの信頼とユーザーの同意は、サーバーの起動前に別途確認します。
    if (path.isAbsolute(command)) {
      return true;
    }

    // For relative paths, verify they resolve within the workspace to prevent
    // path traversal attacks (e.g. "../../malicious-binary").
    //
    // 日本語
    // パストラバーサルを防ぐため、相対パスの解決先が
    // ワークスペースの内側に収まることを確認します。
    const resolvedWorkspacePath = path.resolve(workspacePath);
    const basePath = cwd ? path.resolve(cwd) : resolvedWorkspacePath;
    const resolvedPath = path.resolve(basePath, command);

    return (
      resolvedPath.startsWith(resolvedWorkspacePath + path.sep) ||
      resolvedPath === resolvedWorkspacePath
    );
  }

  /**
   * Check whether the workspace trust level allows starting an LSP server.
   *
   * Auto-allows in trusted workspaces. In untrusted workspaces, blocks
   * servers that require trust (`trustRequired` or global
   * `requireTrustedWorkspace`), and cautiously allows the rest.
   *
   * 日本語
   * ワークスペースの信頼レベルで LSP サーバーの起動を許可するか確認します。信頼されている場合は自動で許可します。信頼されていない場合は、`trustRequired` または全体の `requireTrustedWorkspace` により信頼を必要とするサーバーを拒否し、その他は慎重に許可します。
   */
  private async checkWorkspaceTrust(
    serverName: string,
    serverConfig: LspServerConfig,
    workspaceTrusted: boolean,
  ): Promise<boolean> {
    if (workspaceTrusted) {
      return true; // Auto-allow in trusted workspace（信頼済みのワークスペースでは自動で許可します。）
    }

    if (this.requireTrustedWorkspace || serverConfig.trustRequired) {
      debugLogger.warn(
        `Workspace not trusted, skipping LSP server ${serverName} (${serverConfig.command ?? serverConfig.transport})`,
      );
      return false;
    }

    debugLogger.info(
      `Untrusted workspace, but LSP server ${serverName} has trustRequired=false, attempting cautious startup`,
    );
    return true;
  }

  /**
   * Find a representative TypeScript/JavaScript file to warm up tsserver.
   *
   * 日本語
   * tsserver の準備に使う代表的な TypeScript または JavaScript のファイルを探します。
   */
  private findFirstTypescriptFile(): string | undefined {
    const patterns = ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'];
    const excludePatterns = [
      '**/node_modules/**',
      '**/.git/**',
      '**/dist/**',
      '**/build/**',
    ];

    for (const root of this.workspaceContext.getDirectories()) {
      for (const pattern of patterns) {
        try {
          const matches = globSync(pattern, {
            cwd: root,
            ignore: excludePatterns,
            absolute: true,
            nodir: true,
          });
          for (const file of matches) {
            if (this.fileDiscoveryService.shouldIgnoreFile(file)) {
              continue;
            }
            return file;
          }
        } catch (_error) {
          // ignore glob errors
          //
          // 日本語
          // glob のエラーは無視します。
        }
      }
    }

    return undefined;
  }
}

function formatServerNames(names: readonly string[]): string {
  return names.length === 0 ? '<none>' : names.join(',');
}
