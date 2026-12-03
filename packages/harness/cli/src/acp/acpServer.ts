/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * ACP 宿主：协议入口与胶水层。
 *
 * 与 SDK daemon 同构：`AcpServer` 只负责 ACP 的连接、认证方式、方法路由、协议错误与
 * per-session 协议状态；会话的全部业务语义（装配、执行、权限、MCP、回滚、后台任务）
 * 由 `ThreadManager` 承担。会话级 `ThreadHost` 适配器在 `acpSessionHost.ts`。
 *
 * 日本語
 * ACP ホスト: プロトコルの入口であり、接着層（glue layer）。
 *
 * SDK デーモンと同じ構造で、`AcpServer` が担当するのは ACP の接続、認証方式、メソッドのルーティング、
 * プロトコルエラー、セッション単位のプロトコル状態だけ。セッションの業務的な意味（組み立て、実行、
 * 権限、MCP、巻き戻し、バックグラウンドタスク）はすべて `ThreadManager` が受け持つ。
 * セッション単位の `ThreadHost` アダプターは `acpSessionHost.ts` にある。
 */
// 【補足】このファイルの役割: `qwen --acp` 起動時の ACP（Agent Client Protocol）サーバー本体。
// エディタ（Zed / JetBrains / VS Code 拡張など）と stdin/stdout 上の改行区切り JSON-RPC（ndjson）で通信する。
// - src/startup/options/acp.ts が runAcpServer() を呼び、src/framework/acpAppFramework.ts が
//   `new AcpServer(params)` でインスタンスを作る（製品版は acp.ts 経由でこのクラスを継承できる）。
// - クライアントからの各リクエスト（initialize / session/new / session/load / session/prompt など）は
//   @agentclientprotocol/sdk の AgentSideConnection が同名メソッド（newSession, prompt …）へ振り分ける。
// - 実際の会話処理は ThreadManager（../thread-manager/threadManager.ts）に委譲し、
//   ストリーミング出力のクライアント送信は acpSessionHost.ts の ThreadHost 実装が担う。

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import {
  BRAND_CLI_NAME,
  BRAND_CLI_SLUG,
  Storage,
  TranscriptSessionError,
  ResumeReadError,
  deleteSessionArtifactsAsync,
  deleteSubagentTranscriptDirAndArtifactsAsync,
  findTranscriptSessionForDeletion,
  getErrorMessage,
  getSessionTranscriptPath,
  getVersion,
  MCPServerConfig,
  createWorkingStdio,
  parseReasoningEffortLevel,
  isFsTouchUnsafePath,
  isSafeSessionFileStem,
  resolveSameRepoTranscriptSession,
  runLogger,
  raceWithAbortSignal,
  toAttachedForkWorktreeSession,
  type AuthType,
  type Config,
  type FileSystemService,
} from '@qwen-code/core';
import { getAcpErrorMessage } from './acpErrors.js';
import { getPreferredReasoningEffort } from '../utils/modelPreference.js';
import {
  createDefaultAcpModelAdapter,
  disableAskUserQuestionWithoutElicitation,
  toLoadedSessionState,
  type AcpModelAdapter,
} from './acpSupport.js';
import {
  createAcpSessionHost,
  getAcpSessionResponse,
  getSingleTextPrompt,
  normalizePermissionModeId,
  parseRewindInvocation,
  refreshAcpSessionState,
  sendSessionUpdate,
  toAcpRequestError,
  type AcpSessionState,
} from './acpSessionHost.js';
import { AcpFileSystemService } from './fileSystemService.js';
import { flattenConfigOptionValues } from './acpSupport.js';
import { permissionModeIdToSdk } from '../session/permissionMode.js';
import { runAfterAuthAttemptStartup } from '../core/startupLifecycle.js';
import { resolveAcpPromptContent } from './acpPromptContent.js';
import type { ThreadInferencePreparation } from '../thread-manager/thread-session/contract/hostContext.js';
import type { ThreadManager } from '../thread-manager/threadManager.js';
import type { CliArgs } from '../config/config.js';
import {
  registerCleanup,
  registerExitCancellation,
  runExitCleanupWithTimeout,
} from '../utils/cleanup.js';
import type {
  ThreadInitializeResult,
  ThreadSessionDeclarations,
  ThreadUserMessage,
} from '../thread-manager/thread-session/contract/threadSessionTypes.js';
import {
  resolveWorktreeStartupRequest,
  type WorktreeStartupRequest,
} from '../utils/worktreeStartupRequest.js';

export interface AcpServerParams {
  readonly argv: CliArgs;
  readonly connection: acp.AgentSideConnection;
  readonly manager: ThreadManager;
  /** Framework 发起的 ThreadManager 初始化；会话 open 之前等它结算。 （フレームワークが開始した ThreadManager の初期化処理。セッションを open する前に、これが完了（settle）するのを待つ） */
  readonly managerReady: Promise<unknown>;
  readonly worktreeStartupRequest?: WorktreeStartupRequest;
}

// 【補足】additionalDirectories（作業ディレクトリ以外に追加で扱うディレクトリ）を引数に取りうる
// ACP メソッド名の集合。下の createAcpStream() で null 値の正規化対象を絞るために使う。
const sessionDirectoryMethods = new Set<string>([
  acp.AGENT_METHODS.session_new,
  acp.AGENT_METHODS.session_load,
  acp.AGENT_METHODS.session_resume,
  acp.AGENT_METHODS.session_fork,
]);

// 【補足】stdin/stdout（Web Streams API の ReadableStream/WritableStream）から ACP 用の
// メッセージストリームを作る。acp.ndJsonStream が「1 行 = 1 JSON メッセージ」に分解し、
// さらに TransformStream を挟んで、受信メッセージの additionalDirectories: null を undefined に
// 置き換えてから SDK に渡す（一部クライアントが null を送ってくるため。そのままだと SDK が拒否する）。
export function createAcpStream(
  stdout: WritableStream<Uint8Array>,
  stdin: ReadableStream<Uint8Array>,
): acp.Stream {
  const stream = acp.ndJsonStream(stdout, stdin);
  const readable = stream.readable.pipeThrough(
    new TransformStream<acp.AnyMessage, acp.AnyMessage>({
      transform(message, controller) {
        // The pinned SDK accepts omission but rejects null before dispatch.
        // 固定バージョンの SDK では省略は受け付けるが、null は処理を振り分ける前に拒否する。
        if (
          message &&
          typeof message === 'object' &&
          'id' in message &&
          'method' in message &&
          sessionDirectoryMethods.has(message.method) &&
          message.params &&
          typeof message.params === 'object' &&
          'additionalDirectories' in message.params &&
          message.params.additionalDirectories === null
        ) {
          controller.enqueue({
            ...message,
            params: { ...message.params, additionalDirectories: undefined },
          });
          return;
        }
        controller.enqueue(message);
      },
    }),
  );
  return { ...stream, readable };
}

/** ACP 连接胶水：建立 stdio 流、创建产品 AcpServer、在断连时释放资源。 （ACP 接続の接着処理: stdio ストリームを用意し、製品の AcpServer を生成し、切断時にリソースを解放する） */
// 【補足】src/startup/options/acp.ts から呼ばれる。createServer はファクトリ関数で、
// SDK が接続（AgentSideConnection）を作った時点で呼ばれ AcpServer を返す。
// createWorkingStdio() は本来の stdout を ACP 専用に確保する仕組み【推測】で、
// ログなどが stdout に混ざって JSON-RPC を壊さないようにしている。
// connection.closed（接続終了で解決する Promise）を await し、終了時に server.dispose() と
// 終了時クリーンアップを実行する。プロセス終了シグナル時にも dispose されるよう登録しておく。
export async function runAcpServer(
  createServer: (connection: acp.AgentSideConnection) => AcpServer,
): Promise<void> {
  const { stdout: workingStdout } = createWorkingStdio();
  const stdout = Writable.toWeb(workingStdout) as WritableStream;
  const stdin = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  const stream = createAcpStream(stdout, stdin);

  let server: AcpServer | undefined;
  const connection = new acp.AgentSideConnection((conn) => {
    server = createServer(conn);
    return server;
  }, stream);

  const unregisterCancellation = registerExitCancellation(() =>
    server?.dispose(),
  );
  const unregisterCleanup = registerCleanup(() => server?.dispose());

  try {
    await connection.closed.finally(() =>
      disposeAcpConnectionResources(server),
    );
  } finally {
    unregisterCancellation();
    unregisterCleanup();
  }
}

// 【補足】サーバーの dispose と終了時クリーンアップを両方必ず試み、失敗が 1 件ならその例外を、
// 複数なら AggregateError（複数の例外をまとめる標準エラー型）として投げ直す。
async function disposeAcpConnectionResources(
  server: AcpServer | undefined,
): Promise<void> {
  const errors: unknown[] = [];
  try {
    await server?.dispose();
  } catch (error) {
    errors.push(error);
  }
  try {
    await runExitCleanupWithTimeout();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(
      errors,
      'Failed to clean up ACP connection resources.',
    );
  }
}

// 【補足】ACP のエージェント側ハンドラ。SDK の AgentSideConnection が、受信した JSON-RPC メソッドを
// このクラスの同名メソッド（initialize, newSession, prompt, cancel …）に振り分ける。
// `protected` のフック（prepareAuth, buildAuthMethods, ensureAuthenticated など）は製品版サブクラスが
// オーバーライドして認証などを差し込むための拡張点で、オープン版では何もしない既定実装になっている。
// 主な状態:
// - sessions: セッション ID → AcpSessionState（acpSessionHost.ts で定義。ホストや中断用コントローラ等を持つ）
// - sessionLifecycleOperations: 同じセッション ID への new/load/close/fork/delete を直列化するための Promise チェーン
export class AcpServer {
  private readonly sessions = new Map<string, AcpSessionState>();
  private readonly sessionLifecycleOperations = new Map<
    string,
    Promise<unknown>
  >();
  private disposalPromise: Promise<void> | undefined;
  protected clientCapabilities: acp.ClientCapabilities | undefined;
  protected readonly argv: CliArgs;
  protected readonly connection: acp.AgentSideConnection;
  protected readonly manager: ThreadManager;
  protected readonly managerReady: Promise<unknown>;
  private pendingWorktreeStartupRequest: WorktreeStartupRequest | undefined;
  private worktreeStartupRequestResolved: boolean;

  constructor(params: AcpServerParams) {
    this.argv = params.argv;
    this.connection = params.connection;
    this.manager = params.manager;
    this.managerReady = params.managerReady;
    this.pendingWorktreeStartupRequest = params.worktreeStartupRequest;
    this.worktreeStartupRequestResolved =
      params.worktreeStartupRequest !== undefined;
    // 【補足】ThreadManager がセッション用のホスト（出力先）を必要としたとき、
    // このサーバーが作った AcpSessionState のホストを返すよう登録する。
    // また、セッション終了イベント（sessionTerminated）を購読し、対応する状態を破棄する。
    this.manager.provideHost({
      createHost: (sessionId) => this.requireSessionState(sessionId).host,
    });
    this.manager.subscribe((event) => {
      if (event.type !== 'sessionTerminated') {
        return;
      }
      const session = this.sessions.get(event.sessionId);
      if (session) {
        this.sessions.delete(event.sessionId);
        void session.host.dispose().catch(() => {});
      }
    });
  }

  // 【補足】ACP の最初のハンドシェイク（initialize）。クライアントの能力（ファイル読み書き可否など）を
  // 記録し、プロトコルバージョン・認証方式・エージェント情報・エージェントの能力を返す。
  async initialize(
    args: acp.InitializeRequest,
  ): Promise<acp.InitializeResponse> {
    this.clientCapabilities = args.clientCapabilities;
    await this.prepareAuth();
    const version = await getVersion();
    const response: acp.InitializeResponse = {
      protocolVersion: acp.PROTOCOL_VERSION,
      authMethods: this.buildAuthMethods(),
      agentInfo: this.buildAgentInfo(version),
      agentCapabilities: this.buildAgentCapabilities(),
    };
    return response;
  }

  protected async prepareAuth(): Promise<void> {}

  /**
   * Auth methods are owned by product builds; the open build exposes none and
   * requires authentication to complete before the session starts.
   */
  // 認証方式は製品ごとのビルドが提供する。公開ビルドでは方式を公開せず、
  // セッション開始前に認証を終えておく必要がある。
  protected buildAuthMethods(): acp.AuthMethod[] {
    return [];
  }

  protected buildAgentInfo(version: string): acp.Implementation {
    return {
      name: BRAND_CLI_SLUG,
      title: BRAND_CLI_NAME,
      version,
    };
  }

  // 【補足】クライアントに通知するエージェントの能力。セッションの load/close/delete/fork/list/resume、
  // プロンプト中の画像・埋め込みコンテキスト、MCP の HTTP/SSE トランスポートに対応していることを示す。
  protected buildAgentCapabilities(): acp.AgentCapabilities {
    return {
      loadSession: true,
      sessionCapabilities: {
        additionalDirectories: {},
        close: {},
        delete: {},
        fork: {},
        list: {},
        resume: {},
      },
      promptCapabilities: {
        image: true,
        embeddedContext: true,
      },
      mcpCapabilities: {
        http: true,
        sse: true,
      },
    };
  }

  async authenticate(request: acp.AuthenticateRequest): Promise<void> {
    throw new acp.RequestError(
      -32602,
      `Unknown auth method: ${request.methodId}`,
    );
  }

  // 【補足】以下のセッション系メソッドはすべて runSessionLifecycle() を通し、
  // 同じセッション ID への操作が並行実行されないよう直列化している。
  // loadSession は履歴をクライアントへ再送（replay）し、resumeSession は再送しない点が違う。
  // `unstable_` 接頭辞のメソッドは SDK 側でまだ不安定扱いの API 名に対応する。
  newSession(params: acp.NewSessionRequest): Promise<acp.NewSessionResponse> {
    const sessionId = randomUUID();
    return this.runSessionLifecycle(sessionId, () =>
      this.createSession(sessionId, params),
    );
  }

  loadSession(
    params: acp.LoadSessionRequest,
  ): Promise<acp.LoadSessionResponse> {
    return this.runSessionLifecycle(params.sessionId, () =>
      this.resumeSessionInternal(params, true),
    );
  }

  resumeSession(
    params: acp.ResumeSessionRequest,
  ): Promise<acp.ResumeSessionResponse> {
    return this.runSessionLifecycle(params.sessionId, () =>
      this.resumeSessionInternal(params, false),
    );
  }

  async unstable_resumeSession(
    params: acp.ResumeSessionRequest,
  ): Promise<acp.ResumeSessionResponse> {
    return this.resumeSession(params);
  }

  closeSession(params: acp.CloseSessionRequest): Promise<void> {
    return this.runSessionLifecycle(params.sessionId, async () => {
      this.discardPendingWorktreeStartupRequest();
      await this.closeSessionInternal(params.sessionId);
    });
  }

  async unstable_closeSession(params: acp.CloseSessionRequest): Promise<void> {
    await this.closeSession(params);
  }

  unstable_forkSession(
    params: acp.ForkSessionRequest,
  ): Promise<acp.ForkSessionResponse> {
    return this.runSessionLifecycle(params.sessionId, () =>
      this.forkSession(params),
    );
  }

  unstable_deleteSession(params: acp.DeleteSessionRequest): Promise<void> {
    return this.runSessionLifecycle(params.sessionId, () =>
      this.deleteSession(params),
    );
  }

  async listSessions(
    params: acp.ListSessionsRequest,
  ): Promise<acp.ListSessionsResponse> {
    await this.ensureAuthenticated();
    const filterCwd = params.cwd ?? undefined;
    const sessions = await this.manager.listSessions(filterCwd);
    const infos: acp.SessionInfo[] = sessions.map((session) => ({
      sessionId: session.getSessionId(),
      cwd: session.getCwd(),
      title: session.getDisplayName(),
      updatedAt: session.getUpdatedAt(),
    }));
    // 【補足】ディスク上の記録にまだ無い（まだ保存されていない）稼働中セッションも一覧に加える。
    // cwd 指定がある場合は、シンボリックリンク等も考慮して同じプロジェクトかを判定する。
    const seen = new Set(infos.map((session) => session.sessionId));
    for (const sessionId of this.manager.getActiveSessionIds()) {
      if (seen.has(sessionId)) continue;
      const live = this.manager.get(sessionId);
      if (!live) continue;
      if (
        filterCwd !== undefined &&
        !(await pathsReferToSameProject(live.cwd, filterCwd))
      ) {
        continue;
      }
      infos.push({
        sessionId,
        cwd: live.cwd,
        title: sessionId,
        updatedAt: new Date().toISOString(),
      });
    }
    return { sessions: infos };
  }

  // 【補足】session/prompt: ユーザー入力 1 回分を処理する ACP の中心メソッド。流れは次のとおり。
  // 1. 製品版で禁止されたスラッシュコマンドなら「Unknown command」を即返す。
  // 2. `/rewind <message-id>` なら会話の巻き戻しを実行して終わる。
  // 3. resolveAcpPromptContent() でプロンプト（テキスト・画像・リソース参照）をモデル入力形式に変換する。
  // 4. host.beginPrompt() で応答完了を待つハンドルを作り、ThreadManager.submitMessage() に投入する。
  // 5. 戻り値 handle.promise は、モデルのターンが終わった時点（stopReason 確定時）に解決する。
  //    途中経過（テキスト断片・ツール呼び出し）は host が session/update 通知として逐次送る。
  async prompt(params: acp.PromptRequest): Promise<acp.PromptResponse> {
    await this.ensureAuthenticated();
    const state = this.requireSessionState(params.sessionId);
    state.active = true;

    const blockedCommand = this.findBlockedPromptCommand(params.prompt);
    if (blockedCommand !== null) {
      return state.host.sendDirectText(`Unknown command: /${blockedCommand}`);
    }

    const config = this.requireConfig(state);

    const rewind = parseRewindInvocation(params.prompt);
    if (rewind !== null) {
      return this.executeRewind(state, rewind);
    }

    const content = await resolveAcpPromptContent({
      message: params.prompt,
      signal: state.abortController.signal,
      config,
      sendUpdate: (update) => sendSessionUpdate(state, this.connection, update),
      requestPermission: (request) =>
        this.connection.requestPermission(request),
    });

    const userMessageUuid = params.messageId ?? randomUUID();
    const handle = state.host.beginPrompt(
      userMessageUuid,
      getSingleTextPrompt(params.prompt),
    );
    const message: ThreadUserMessage = {
      type: 'user',
      message: {
        role: 'user',
        content: content as ThreadUserMessage['message']['content'],
      },
      parent_tool_use_id: null,
      uuid: userMessageUuid,
    };

    try {
      await this.manager.submitMessage(
        state.callContext,
        state.sessionId,
        message,
      );
    } catch (error) {
      handle.fail(error);
      throw toAcpRequestError(error);
    }
    return handle.promise;
  }

  // 【補足】session/cancel 通知（応答不要）。実行中のターンを中断し、キュー済みの入力も取り消したうえで、
  // 待機中の prompt() の Promise を「cancelled」で終わらせる。
  async cancel(params: acp.CancelNotification): Promise<void> {
    const state = this.sessions.get(params.sessionId);
    if (!state) {
      return;
    }
    await this.manager.interrupt(state.callContext, state.sessionId, {
      cancelQueued: true,
    });
    await state.host.cancelPendingPrompts();
  }

  async setSessionMode(
    params: acp.SetSessionModeRequest,
  ): Promise<acp.SetSessionModeResponse> {
    await this.ensureAuthenticated();
    const state = this.requireSessionState(params.sessionId);
    state.active = true;
    const canonical = normalizePermissionModeId(params.modeId);
    if (canonical === state.modes.currentModeId) {
      return {};
    }
    const mode = state.modes.availableModes.find(
      (entry) => entry.id === canonical,
    );
    if (!mode) {
      throw acp.RequestError.invalidParams(
        { modeId: params.modeId },
        `Invalid or unavailable mode: ${params.modeId}`,
      );
    }
    // ACP advertises the internal vocabulary (`yolo`), while ThreadManager
    // validates SDK wire values (`bypassPermissions`). Translate at the
    // boundary so an advertised mode can always be selected.
    // ACP が案内するモードは内部名（`yolo`）で、ThreadManager は
    // SDK の通信形式の値（`bypassPermissions`）を検証する。
    // 案内されたモードを確実に選べるよう、境界で変換する。
    const sdkMode = permissionModeIdToSdk(canonical);
    if (!sdkMode) {
      throw acp.RequestError.invalidParams(
        { modeId: params.modeId },
        `Invalid or unavailable mode: ${params.modeId}`,
      );
    }
    // 【補足】identity はモデル要求の「世代」を表す値。await の間に別の操作でモデル設定が変わったり
    // セッションが破棄されたりした場合は、古い結果をクライアントへ送らないよう途中で打ち切る。
    const config = this.requireConfig(state);
    const identity = config.getModelRequestIdentity();
    await this.manager.setPermissionMode(state.callContext, state.sessionId, {
      mode: sdkMode,
    });
    if (state.disposed || identity !== config.getModelRequestIdentity())
      return {};
    await refreshAcpSessionState(state, this.requireConfig(state));
    if (state.disposed || identity !== config.getModelRequestIdentity())
      return {};
    await sendSessionUpdate(state, this.connection, {
      sessionUpdate: 'current_mode_update',
      currentModeId: state.modes.currentModeId,
    });
    await sendSessionUpdate(state, this.connection, {
      sessionUpdate: 'config_option_update',
      configOptions: state.configOptions,
    });
    return {};
  }

  async unstable_setSessionModel(
    params: acp.SetSessionModelRequest,
  ): Promise<acp.SetSessionModelResponse> {
    await this.ensureAuthenticated();
    const state = this.requireSessionState(params.sessionId);
    state.active = true;
    if (params.modelId === state.models.currentModelId) {
      return {};
    }
    const validModel = state.models.availableModels.find(
      (model) => model.modelId === params.modelId,
    );
    if (!validModel) {
      throw acp.RequestError.invalidParams(
        { modelId: params.modelId },
        `Invalid or unavailable model: ${params.modelId}`,
      );
    }
    const config = this.requireConfig(state);
    const identity = config.getModelRequestIdentity();
    await this.manager.setModel(state.callContext, state.sessionId, {
      model: params.modelId,
      persisted: true,
    });
    if (state.disposed || identity !== config.getModelRequestIdentity())
      return {};
    await refreshAcpSessionState(state, this.requireConfig(state));
    if (state.disposed || identity !== config.getModelRequestIdentity())
      return {};
    await sendSessionUpdate(state, this.connection, {
      sessionUpdate: 'config_option_update',
      configOptions: state.configOptions,
    });
    return {};
  }

  // 【補足】汎用の設定変更 API。configId が mode / model / reasoning_effort のいずれかで、
  // 値を検証した後、それぞれ専用メソッドへ振り分ける。
  async setSessionConfigOption(
    params: acp.SetSessionConfigOptionRequest,
  ): Promise<acp.SetSessionConfigOptionResponse> {
    await this.ensureAuthenticated();
    if (typeof params.value !== 'string') {
      throw acp.RequestError.invalidParams(
        { configId: params.configId, value: params.value },
        `Invalid value for config option ${params.configId}: ${params.value}`,
      );
    }
    const state = this.requireSessionState(params.sessionId);
    state.active = true;
    const option = state.configOptions.find(
      (entry) => entry.id === params.configId,
    );
    if (!option) {
      throw acp.RequestError.invalidParams(
        { configId: params.configId },
        `Unknown config option: ${params.configId}`,
      );
    }
    const normalizedValue =
      params.configId === 'mode'
        ? normalizePermissionModeId(params.value)
        : params.value;
    const allowedValues = flattenConfigOptionValues(option);
    if (!allowedValues.some((entry) => entry.value === normalizedValue)) {
      throw acp.RequestError.invalidParams(
        { configId: params.configId, value: params.value },
        `Invalid value for config option ${params.configId}: ${params.value}`,
      );
    }

    if (params.configId === 'mode') {
      await this.setSessionMode({
        sessionId: params.sessionId,
        modeId: normalizedValue,
      });
    } else if (params.configId === 'model') {
      await this.unstable_setSessionModel({
        sessionId: params.sessionId,
        modelId: params.value,
      });
    } else if (params.configId === 'reasoning_effort') {
      await this.setReasoningEffort(state, params.value);
    } else {
      throw acp.RequestError.invalidParams(
        { configId: params.configId },
        `Unknown config option: ${params.configId}`,
      );
    }
    return { configOptions: state.configOptions };
  }

  // 【補足】`??=` は「未設定（null/undefined）のときだけ代入」する演算子。これにより dispose() を
  // 何度呼んでも破棄処理は 1 回だけ実行され、同じ Promise が返る（冪等）。
  async dispose(): Promise<void> {
    this.disposalPromise ??= (async () => {
      const states = [...this.sessions.values()];
      this.sessions.clear();
      const errors: unknown[] = [];
      for (const state of states) {
        try {
          await state.host.dispose();
        } catch (error) {
          errors.push(error);
        }
      }
      try {
        await this.manager.shutdown();
      } catch (error) {
        errors.push(error);
      }
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, 'Failed to dispose ACP server.');
      }
    })();
    return this.disposalPromise;
  }

  // 【補足】session/new の本体。起動引数 --worktree の要求があれば最初のセッションにだけ適用し、
  // セッション状態を作って ThreadManager で open する。失敗時は作りかけの状態とセッションを片付ける。
  private async createSession(
    sessionId: string,
    request: acp.NewSessionRequest,
  ): Promise<acp.NewSessionResponse> {
    await this.ensureAuthenticated();
    const worktreeRequest = this.takeWorktreeStartupRequest(request.cwd);
    const resourceRoot = await this.resolveWorktreeStartupResourceRoot(
      worktreeRequest,
      request.cwd,
    );
    const state = this.createSessionState({
      sessionId,
      cwd: resourceRoot,
      mcpServers: request.mcpServers ?? [],
      additionalDirectories: this.resolveAdditionalDirectories(request),
    });
    try {
      await this.openAcpSession(state, {
        ...(worktreeRequest === undefined ? {} : { worktreeRequest }),
      });
      // session/new acknowledges a resumable ID, including an empty session.
      // session/new は、空のセッションについても再開できる ID を応答で返す。
      await this.manager.requireSession(sessionId).persistSessionCheckpoint();
      this.scheduleAvailableCommands(state);
      return getAcpSessionResponse(state);
    } catch (error) {
      this.sessions.delete(sessionId);
      await state.host.dispose().catch(() => {});
      await this.closeSessionInternal(sessionId).catch(() => {});
      throw this.toRequestError(error);
    }
  }

  // 【補足】session/load と session/resume の共通処理。ディスク上のトランスクリプト（会話記録）を
  // 同じリポジトリ内から探し、記録された元の cwd（worktree なら元のプロジェクト）でセッションを開き直す。
  // resumeCandidate/resumeAttempt は記録の安全な読み込みを管理するオブジェクトで、
  // 読み込み中にファイルが差し替わった等の不整合があれば ResumeReadError('unsafe') で中止する。
  private async resumeSessionInternal(
    request: acp.ResumeSessionRequest,
    replayHistory: boolean,
  ): Promise<acp.ResumeSessionResponse> {
    await this.ensureAuthenticated();
    const worktreeRequest = this.takeWorktreeStartupRequest(request.cwd);
    const resourceRoot = await this.resolveWorktreeStartupResourceRoot(
      worktreeRequest,
      request.cwd,
    );
    const resolved = await this.resolveAcpTranscriptSession(
      resourceRoot,
      request.sessionId,
    );
    let state: AcpSessionState | undefined;
    try {
      const resumeProjectCwd =
        resolved.sessionInfo.worktreeSession?.originalCwd ??
        resolved.sessionInfo.originalCwd ??
        resourceRoot;
      const additionalDirectories = this.resolveAdditionalDirectories(request);
      if (
        resolved.resumeAttempt &&
        resolved.resumeAttempt !== resolved.resumeCandidate?.attempt
      ) {
        throw new ResumeReadError('unsafe');
      }
      resolved.resumeCandidate?.attempt.check();
      state = this.createSessionState({
        sessionId: request.sessionId,
        cwd: resumeProjectCwd,
        mcpServers: request.mcpServers ?? [],
        additionalDirectories,
      });
      await this.openAcpSession(state, {
        resumeTranscriptPath: resolved.sessionPath,
        ...(resolved.resumeCandidate === undefined
          ? {}
          : { resumeCandidate: resolved.resumeCandidate }),
        sourceSessionId: resolved.sessionInfo.id,
        ...(worktreeRequest === undefined ? {} : { worktreeRequest }),
      });
      if (replayHistory) await this.replayHistory(state);
      this.scheduleAvailableCommands(state);
      return toLoadedSessionState(getAcpSessionResponse(state));
    } catch (error) {
      if (state) {
        this.sessions.delete(request.sessionId);
        await state.host.dispose().catch(() => {});
        await this.closeSessionInternal(request.sessionId).catch(() => {});
      }
      throw this.toRequestError(error);
    } finally {
      // openAcpSession 已等待 runner 完成；成功由会话释放，其他出口在此幂等兜底。
      // openAcpSession は runner の準備完了まで待っている。成功時はセッション側が解放するが、
      // それ以外の経路でもここで冪等（何度呼んでも安全）に後始末する。
      resolved.resumeCandidate?.attempt.finish();
      resolved.resumeAttempt?.finish();
    }
  }

  // 【補足】session/fork: 既存セッションの記録をコピー元として、新しい ID のセッションを作る。
  // 元セッションが worktree 上なら、フォーク先も同じ worktree に紐づける。
  // 記録サイズが保持上限（maxRetainedBytes）を超える場合は安全のため拒否する。
  private async forkSession(
    request: acp.ForkSessionRequest,
  ): Promise<acp.ForkSessionResponse> {
    await this.ensureAuthenticated();
    const worktreeRequest = this.takeWorktreeStartupRequest(request.cwd);
    const projectRoot = await this.resolveWorktreeStartupResourceRoot(
      worktreeRequest,
      request.cwd,
    );
    const resolved = await this.resolveAcpTranscriptSession(
      projectRoot,
      request.sessionId,
    ).then((result) => {
      try {
        const candidate = result.resumeCandidate;
        if (
          candidate &&
          candidate.snapshot.size > candidate.attempt.limits.maxRetainedBytes
        ) {
          throw new ResumeReadError('unsafe');
        }
        return {
          sessionPath: result.sessionPath,
          sessionInfo: result.sessionInfo,
        };
      } finally {
        result.resumeCandidate?.attempt.finish();
        result.resumeAttempt?.finish();
      }
    });
    const forkSessionId = randomUUID();
    const sourceProjectRoot =
      resolved.sessionInfo.transcriptProjectRoot ?? projectRoot;
    const artifactProjectRoot =
      resolved.sessionInfo.worktreeSession?.originalCwd ??
      resolved.sessionInfo.originalCwd ??
      sourceProjectRoot;
    const targetWorktreeSession = resolved.sessionInfo.worktreeSession
      ? toAttachedForkWorktreeSession(
          resolved.sessionInfo.worktreeSession,
          forkSessionId,
        )
      : null;
    const state = this.createSessionState({
      sessionId: forkSessionId,
      cwd: targetWorktreeSession?.originalCwd ?? artifactProjectRoot,
      mcpServers: request.mcpServers ?? [],
      additionalDirectories: this.resolveAdditionalDirectories(request),
    });
    try {
      await this.openAcpSession(state, {
        fork: {
          sourceSessionId: request.sessionId,
          sourceTranscriptPath: resolved.sessionPath,
          sourceProjectRoot,
          sourceSessionInfo: resolved.sessionInfo,
          targetProjectRoot: artifactProjectRoot,
          targetCwd:
            targetWorktreeSession?.worktreeCwd ??
            targetWorktreeSession?.worktreePath ??
            artifactProjectRoot,
          targetWorktreeSession,
        },
        sourceSessionId: request.sessionId,
        forkSession: true,
        ...(worktreeRequest === undefined ? {} : { worktreeRequest }),
      });
      this.scheduleAvailableCommands(state);
      return getAcpSessionResponse(state);
    } catch (error) {
      this.sessions.delete(forkSessionId);
      await state.host.dispose().catch(() => {});
      await this.closeSessionInternal(forkSessionId).catch(() => {});
      throw this.toRequestError(error);
    }
  }

  private async deleteSession(
    request: acp.DeleteSessionRequest,
  ): Promise<void> {
    await this.ensureAuthenticated();
    this.discardPendingWorktreeStartupRequest();

    // 【補足】セキュリティ対策: セッション ID はファイル名に使われるため、パス区切りなどを含む
    // 危険な値（パストラバーサル）や数字だけの ID を拒否する。
    if (
      !isSafeSessionFileStem(request.sessionId) ||
      /^\d+$/.test(request.sessionId)
    ) {
      throw new acp.RequestError(-32602, 'Invalid session identifier.', {
        code: 'INVALID_SESSION_IDENTIFIER',
        sessionId: request.sessionId,
      });
    }

    const active = this.sessions.get(request.sessionId);
    // ACP 删除请求不带 cwd：先按 sessionId 找磁盘记录拿会话项目根，再全量扫 transcript。
    // ACP の削除リクエストには cwd が含まれない。まず sessionId でディスク上の記録を探して
    // セッションのプロジェクトルートを得て、その後トランスクリプトを全体走査する。
    // 【補足】以降で、稼働中かどうかに応じて「一時ディレクトリ」「トランスクリプトのパス」を決め、
    // セッション本体・サブエージェントの記録・関連成果物（artifacts）を順に削除する。
    const inactiveRecord = active
      ? undefined
      : (await this.manager.listSessions()).find(
          (session) => session.getSessionId() === request.sessionId,
        );
    const projectRoot = active
      ? this.manager
          .requireSession(request.sessionId)
          .requireConfig()
          .getSessionArtifactProjectRoot()
      : inactiveRecord?.getProjectDir() || inactiveRecord?.getCwd() || '';
    const resolved = active
      ? undefined
      : await findTranscriptSessionForDeletion(projectRoot, request.sessionId);
    if (!active && !inactiveRecord && !resolved) {
      return;
    }
    const transcriptProjectRoot = active
      ? projectRoot
      : resolved?.transcriptProjectRoot || projectRoot;
    const tempDir =
      (active
        ? this.manager
            .requireSession(request.sessionId)
            .requireConfig()
            .storage.getProjectTempDir()
        : undefined) ??
      (transcriptProjectRoot
        ? Storage.getProjectTempDirForProjectRoot(transcriptProjectRoot)
        : resolved
          ? path.join(
              Storage.getGlobalTempDir(),
              path.basename(path.dirname(resolved.sessionPath)),
            )
          : Storage.getGlobalTempDir());
    const transcriptPath =
      (active
        ? await this.getActiveTranscriptPath(request.sessionId)
        : undefined) ??
      resolved?.sessionPath ??
      getSessionTranscriptPath(projectRoot, request.sessionId);

    if (active) {
      await this.closeSessionInternal(request.sessionId);
    }
    await this.manager.deleteSession(
      transcriptProjectRoot || projectRoot,
      request.sessionId,
    );
    await deleteSubagentTranscriptDirAndArtifactsAsync(
      { sessionTranscriptPath: transcriptPath },
      request.sessionId,
      tempDir,
    );
    await deleteSessionArtifactsAsync(request.sessionId, tempDir);
  }

  private async closeSessionInternal(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    await this.manager.close(sessionId);
    if (state) {
      this.sessions.delete(sessionId);
      await state.host.dispose();
    }
  }

  // 【補足】セッション 1 つ分の ACP 側状態と ThreadHost を作り、sessions に登録する。
  // ここで渡すコールバック（認証確認、推論前準備、Config 取得、プランモード終了時のモード変更）は、
  // acpSessionHost.ts 側から必要なときに呼び戻される。
  private createSessionState(params: {
    sessionId: string;
    cwd: string;
    mcpServers: readonly acp.McpServer[];
    additionalDirectories: readonly string[];
  }): AcpSessionState {
    const { state } = createAcpSessionHost({
      ...params,
      modelAdapter: this.createModelAdapter(),
      connection: this.connection,
      clientCapabilities: this.clientCapabilities,
      ensureAuthReady: () => this.ensureAuthReady(),
      prepareInference: (input) => this.prepareInference(input),
      resolveConfig: (sessionId) =>
        this.manager.requireSession(sessionId).requireConfig(),
      setModeForExitPlan: async (sessionId, modeId) => {
        await this.setSessionMode({ sessionId, modeId });
      },
    });
    this.sessions.set(params.sessionId, state);
    return state;
  }

  // 【補足】ThreadManager 上でセッションを実際に開く共通処理（new/load/resume/fork から呼ばれる）。
  // 1. ThreadManager の初期化（managerReady）完了を待つ（再開時は中断シグナルと競争させる）。
  // 2. manager.open(): CLI 引数、ACP 用の起動モード、クライアントがファイル操作に対応していれば
  //    エディタ経由でファイルを読み書きする AcpFileSystemService、クライアント指定の MCP サーバーを渡す。
  // 3. worktree 要求の適用、認証後の起動処理、ユーザーへの質問ツールの無効化（クライアント非対応時）。
  // 4. manager.initialize() で宣言を渡し、ACP 状態（モード・モデル・設定項目）を更新する。
  private async openAcpSession(
    state: AcpSessionState,
    options: {
      resumeTranscriptPath?: string;
      resumeCandidate?: import('@qwen-code/core').ResumeTranscriptResult;
      sourceSessionId?: string;
      forkSession?: boolean;
      fork?: import('../thread-manager/thread-session/contract/threadOpenRequest.js').ThreadForkRequest;
      worktreeRequest?: WorktreeStartupRequest;
    } = {},
  ): Promise<void> {
    if (options.resumeCandidate) {
      await raceWithAbortSignal(
        this.managerReady,
        options.resumeCandidate.attempt.signal,
      );
      options.resumeCandidate.attempt.check();
    } else {
      await this.managerReady;
    }
    const fsCapabilities = state.clientCapabilities?.fs;
    const dynamicMcpServers = buildDynamicMcpServers(
      state.mcpServers,
      state.cwd,
    );
    await this.manager.open({
      sessionId: state.sessionId,
      cwd: state.cwd,
      cliArgs: this.buildCliArgs(state, options),
      startupMode: 'acp',
      ...(this.getSessionAuthType() === undefined
        ? {}
        : { authType: this.getSessionAuthType() }),
      ...(fsCapabilities === undefined
        ? {}
        : {
            fileSystemServiceFactory: (
              sessionConfig: Config,
              fallback: FileSystemService,
            ) =>
              new AcpFileSystemService(
                this.connection,
                state.sessionId,
                fsCapabilities,
                fallback,
                () => sessionConfig.getWorkingDir(),
              ),
          }),
      ...(Object.keys(dynamicMcpServers).length === 0
        ? {}
        : { dynamicMcpServers }),
      ...(options.fork === undefined ? {} : { fork: options.fork }),
      ...(options.fork !== undefined ||
      options.resumeTranscriptPath === undefined
        ? {}
        : { resumeTranscriptPath: options.resumeTranscriptPath }),
      ...(options.resumeCandidate === undefined
        ? {}
        : { resumeCandidate: options.resumeCandidate }),
    });

    if (options.worktreeRequest) {
      await this.manager.applyWorktreeStartupRequest(
        state.callContext,
        state.sessionId,
        options.worktreeRequest,
      );
    }
    const sessionConfig = this.requireConfig(state);
    await runAfterAuthAttemptStartup(sessionConfig);
    disableAskUserQuestionWithoutElicitation(
      sessionConfig,
      state.clientCapabilities,
    );

    const declarations: ThreadSessionDeclarations = {
      includePartialMessages: true,
      supportsCommandsChanged: true,
      supportsAvailableModelsUpdate: true,
    };
    const initialized = await this.manager.initialize(
      state.callContext,
      state.sessionId,
      declarations,
    );
    await refreshAcpSessionState(state, this.requireConfig(state));
    this.scheduleAfterResponse(state, initialized);
    // 与旧 ACP 一样在 newSession 阶段把执行内核装配好：transcript writer 与
    // Config 的标题持久化都依赖它，编辑器可能在首个 prompt 之前就 resume/rename。
    // 旧 ACP と同様に、newSession の段階で実行カーネル（QueryRunner）を組み立てておく。
    // トランスクリプトの書き込みや Config のタイトル永続化がこれに依存しており、エディタは
    // 最初の prompt より前に resume や名前変更を行うことがあるため。
    await this.manager.requireSession(state.sessionId).getQueryRunner();
  }

  // 【補足】ACP セッション用の CLI 引数を組み立てる。内部的には SDK（stream-json 入出力）モードと
  // 同じ経路で動かすため、入出力形式や権限確認の方式（stdio）をここで固定している。
  // `as CliArgs` は型アサーション（Java のキャストに近いが実行時チェックは無い）。
  private buildCliArgs(
    state: AcpSessionState,
    options: {
      sourceSessionId?: string;
      forkSession?: boolean;
    },
  ): CliArgs {
    return {
      ...this.argv,
      ...(state.additionalDirectories.length === 0
        ? {}
        : {
            addDir: [
              ...(this.argv.addDir ?? []),
              ...state.additionalDirectories,
            ],
          }),
      outputFormat: 'stream-json',
      inputFormat: 'stream-json',
      includePartialMessages: true,
      permissionPromptTool: 'stdio',
      ...(options.forkSession ? { forkSession: true } : {}),
      ...(options.sourceSessionId === undefined
        ? {}
        : { resume: options.sourceSessionId }),
    } as CliArgs;
  }

  // 【補足】setTimeout(…, 0) で現在の処理（＝ACP 応答の返送）が終わった後のイベントループに回し、
  // 応答送信後に行うべき処理（afterResponseSent）を実行する。失敗はログに残すだけで握りつぶす。
  private scheduleAfterResponse(
    state: AcpSessionState,
    initialized: ThreadInitializeResult,
  ): void {
    setTimeout(() => {
      if (state.disposed) {
        return;
      }
      void initialized.afterResponseSent().catch((error: unknown) => {
        runLogger.warn('[acp] session after-response work failed', {
          sessionId: state.sessionId,
          error: getErrorMessage(error),
        });
      });
    }, 0);
  }

  private scheduleAvailableCommands(state: AcpSessionState): void {
    // Schedule only after all awaited session preparation (including checkpoint
    // persistence/history replay), so clients can register the response session
    // before receiving its initial command list.
    // クライアントが初期コマンド一覧を受け取る前に応答のセッションを
    // 登録できるよう、チェックポイントの保存や履歴の再生など、
    // 待機が必要な準備がすべて終わった後で予定する。
    setTimeout(() => {
      if (!state.disposed) {
        void state.host.sendAvailableCommands();
      }
    }, 0);
  }

  private async replayHistory(state: AcpSessionState): Promise<void> {
    const messages = await this.manager
      .requireSession(state.sessionId)
      .peekQueryRunner()
      ?.getMessages();
    if (messages) {
      await state.host.replayHistory(messages);
    }
  }

  // 【補足】`/rewind <message-id>` の実行。指定メッセージより前まで会話とファイル（scope: 'both'）を戻し、
  // 結果（拒否 / 準備のみ / 完了と復元ファイル数）をテキストとしてクライアントに直接返す。
  private async executeRewind(
    state: AcpSessionState,
    messageId: string | undefined,
  ): Promise<acp.PromptResponse> {
    if (!messageId) {
      return state.host.sendDirectText('Usage: /rewind <message-id>');
    }
    const result = await this.manager.rewind(
      state.callContext,
      state.sessionId,
      { userMessageId: messageId, scope: 'both' },
    );
    const status = result['status'];
    if (status === 'rejected') {
      const reason = result['error'];
      return state.host.sendDirectText(
        typeof reason === 'string'
          ? reason
          : `Unable to rewind to before message ${messageId}.`,
      );
    }
    if (status === 'ready') {
      return state.host.sendDirectText(
        `Ready to rewind to before message ${messageId}.`,
      );
    }
    const filesChanged = result['filesChanged'];
    const fileCount = Array.isArray(filesChanged) ? filesChanged.length : 0;
    const fileSummary =
      fileCount > 0
        ? ` Restored ${fileCount} file${fileCount === 1 ? '' : 's'}.`
        : '';
    const failedFiles = result['failedFiles'];
    const failure =
      Array.isArray(failedFiles) && failedFiles.length > 0
        ? ` Warning: ${failedFiles.length} file(s) could not be restored.`
        : '';
    return state.host.sendDirectText(
      `Rewound to before message ${messageId}.${fileSummary}${failure}`,
    );
  }

  private async setReasoningEffort(
    state: AcpSessionState,
    value: string,
  ): Promise<acp.SetSessionConfigOptionResponse> {
    const config = this.requireConfig(state);
    const modelKey = config.getModel();
    const identity = config.getModelRequestIdentity();
    const model = await config.getModelProviderManager().getModel(modelKey);
    // 【補足】await の間に Config・モデル・要求 identity のいずれかが変わっていたら、
    // 古い前提での更新を避けるため中止する（エラーメッセージは中国語で「セッションの対象が変わったため
    // 設定更新を取り消した」の意）。
    if (
      config !== this.requireConfig(state) ||
      modelKey !== config.getModel() ||
      identity !== config.getModelRequestIdentity()
    )
      throw acp.RequestError.invalidParams(
        { value },
        '会话目标已变化，配置更新已取消。',
      );
    if (value === getPreferredReasoningEffort(config, model)) {
      return { configOptions: state.configOptions };
    }
    const effort = parseReasoningEffortLevel(value);
    if (!effort) {
      throw acp.RequestError.invalidParams(
        { value },
        `Invalid reasoning effort: ${value}`,
      );
    }
    await this.manager.setModel(state.callContext, state.sessionId, {
      model: config.getModel(),
      reasoningEffort: effort,
    });
    await refreshAcpSessionState(state, config);
    await sendSessionUpdate(state, this.connection, {
      sessionUpdate: 'config_option_update',
      configOptions: state.configOptions,
    });
    return { configOptions: state.configOptions };
  }

  private requireSessionState(sessionId: string): AcpSessionState {
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    return state;
  }

  private requireConfig(state: AcpSessionState): Config {
    return this.manager.requireSession(state.sessionId).requireConfig();
  }

  // 【補足】セッション ID ごとの簡易ミューテックス。直前の操作の Promise にチェーンして順番に実行する
  // （直前の失敗は .catch で無視し、後続を止めない）。完了後、自分が最新ならマップから取り除く。
  // `<T>` はジェネリクスで、operation の戻り値型をそのまま返す。
  private runSessionLifecycle<T>(
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.sessionLifecycleOperations.get(sessionId);
    const next = (previous ?? Promise.resolve())
      .catch(() => {})
      .then(operation);
    this.sessionLifecycleOperations.set(sessionId, next);
    const cleanup = () => {
      if (this.sessionLifecycleOperations.get(sessionId) === next) {
        this.sessionLifecycleOperations.delete(sessionId);
      }
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  // 【補足】以下の protected メソッドは製品版サブクラス向けの拡張点（テンプレートメソッドパターン）。
  // オープン版では「何もしない」「既定値を返す」実装になっている。
  protected findBlockedPromptCommand(
    _prompt: readonly acp.ContentBlock[],
  ): string | null {
    return null;
  }

  protected async ensureAuthenticated(): Promise<void> {}

  protected async ensureAuthReady(): Promise<void> {}

  protected async prepareInference(
    _input: ThreadInferencePreparation,
  ): Promise<void> {}

  protected getSessionAuthType(): AuthType | undefined {
    return undefined;
  }

  protected createModelAdapter(): AcpModelAdapter {
    return createDefaultAcpModelAdapter();
  }

  // 【補足】起動引数 --worktree の要求を 1 回だけ取り出す。最初に開かれるセッションに適用し、
  // 以降のセッションには undefined を返す。
  private takeWorktreeStartupRequest(
    cwd: string,
  ): WorktreeStartupRequest | undefined {
    if (!this.worktreeStartupRequestResolved) {
      this.worktreeStartupRequestResolved = true;
      this.pendingWorktreeStartupRequest = resolveWorktreeStartupRequest({
        requestedName: this.argv.worktree,
        originalCwd: cwd,
      });
    }
    const request = this.pendingWorktreeStartupRequest;
    this.pendingWorktreeStartupRequest = undefined;
    return request;
  }

  private discardPendingWorktreeStartupRequest(): void {
    const hadRequest =
      this.pendingWorktreeStartupRequest !== undefined ||
      (!this.worktreeStartupRequestResolved &&
        this.argv.worktree !== undefined);
    this.worktreeStartupRequestResolved = true;
    if (hadRequest) {
      runLogger.warn(
        '[ACP Session] discarded an unapplied --worktree request because no session was opened.',
      );
      this.pendingWorktreeStartupRequest = undefined;
    }
  }

  // 【補足】親プロセスから引き継いだ worktree（restore-inherited）の場合、要求された cwd が
  // その worktree と同じプロジェクトかを確認し、元のプロジェクトディレクトリを返す。別プロジェクトなら拒否する。
  private async resolveWorktreeStartupResourceRoot(
    request: WorktreeStartupRequest | undefined,
    cwd: string,
  ): Promise<string> {
    if (request?.kind !== 'restore-inherited') return cwd;
    const { originalCwd, worktreePath, worktreeCwd } = request.state;
    const roots = [originalCwd, worktreePath, worktreeCwd].filter(
      (directory): directory is string => directory !== undefined,
    );
    const matches = (
      await Promise.all(
        roots.map((directory) => pathsReferToSameProject(directory, cwd)),
      )
    ).some(Boolean);
    if (!matches) {
      throw new acp.RequestError(
        -32602,
        'The inherited worktree request belongs to a different project than this ACP session.',
      );
    }
    return originalCwd;
  }

  private resolveAdditionalDirectories(
    request: Pick<acp.NewSessionRequest, 'additionalDirectories' | '_meta'>,
  ): string[] {
    // JetBrains clients may still send the legacy field. An explicit empty
    // standard list takes precedence, including when reopening a session.
    // JetBrains のクライアントが旧フィールドを送ることがある。
    // セッションを開き直す場合も、標準のリストが明示されていれば、空でもそちらを優先する。
    const directories =
      request.additionalDirectories ?? request._meta?.['additionalRoots'] ?? [];
    if (
      !Array.isArray(directories) ||
      directories.some((directory) => typeof directory !== 'string')
    ) {
      throw acp.RequestError.invalidParams(
        undefined,
        'additionalDirectories must be an array of strings.',
      );
    }
    for (const directory of directories) {
      if (!path.isAbsolute(directory)) {
        throw acp.RequestError.invalidParams(
          { directory },
          'additionalDirectories entries must be absolute paths.',
        );
      }
    }
    return directories;
  }

  // 【補足】core の resolveSameRepoTranscriptSession() の例外を ACP の RequestError に変換する。
  // 不正な ID は -32602（Invalid params）、それ以外（見つからない等）は -32002 として返す。
  private async resolveAcpTranscriptSession(
    projectRoot: string,
    sessionId: string,
  ): ReturnType<typeof resolveSameRepoTranscriptSession> {
    try {
      return await resolveSameRepoTranscriptSession(projectRoot, sessionId);
    } catch (error) {
      if (error instanceof TranscriptSessionError) {
        const code =
          error.code === 'INVALID_SESSION_IDENTIFIER' ? -32602 : -32002;
        throw new acp.RequestError(code, error.message, {
          code: error.code,
          sessionId,
          projectRoot,
        });
      }
      throw error;
    }
  }

  private async getActiveTranscriptPath(
    sessionId: string,
  ): Promise<string | undefined> {
    return this.manager.get(sessionId)?.getTranscriptPath();
  }

  private toRequestError(error: unknown): acp.RequestError {
    if (error instanceof acp.RequestError) {
      return error;
    }
    return new acp.RequestError(500, getAcpErrorMessage(error));
  }
}

// 【補足】クライアントが session/new 等で渡した MCP サーバー定義を、core の MCPServerConfig に変換する。
// SSE/HTTP 型は URL とヘッダー、stdio 型はコマンド・引数・環境変数・cwd を設定する
// （MCPServerConfig のコンストラクタは位置引数なので undefined で穴埋めしている）。
function buildDynamicMcpServers(
  servers: readonly acp.McpServer[],
  cwd: string,
): Record<string, MCPServerConfig> {
  const dynamicMcpServers: Record<string, MCPServerConfig> = {};
  for (const server of servers) {
    if ('type' in server && (server.type === 'sse' || server.type === 'http')) {
      const headers = Object.fromEntries(
        server.headers.map(({ name, value }) => [name, value]),
      );
      dynamicMcpServers[server.name] = new MCPServerConfig(
        undefined,
        undefined,
        undefined,
        undefined,
        server.type === 'sse' ? server.url : undefined,
        server.type === 'http' ? server.url : undefined,
        headers,
      );
    } else if ('command' in server) {
      const env: Record<string, string> = {};
      for (const { name, value } of server.env) {
        env[name] = value;
      }
      dynamicMcpServers[server.name] = new MCPServerConfig(
        server.command,
        server.args,
        env,
        cwd,
      );
    }
  }
  return dynamicMcpServers;
}

// 【補足】2 つのパスが同じ場所を指すかを判定する。まず正規化した文字列で比較し、違えば
// realpath でシンボリックリンクを解決して再比較する。危険なパス（触るとハングしうる特殊パス等【推測】）は
// ファイルシステムに触れず false にする。Windows では大文字小文字を区別しない。
async function pathsReferToSameProject(
  left: string,
  right: string,
): Promise<boolean> {
  if (isFsTouchUnsafePath(left) || isFsTouchUnsafePath(right)) {
    return false;
  }
  if (normalizeComparablePath(left) === normalizeComparablePath(right)) {
    return true;
  }
  try {
    const [canonicalLeft, canonicalRight] = await Promise.all([
      fs.realpath(left),
      fs.realpath(right),
    ]);
    return (
      normalizeComparablePath(canonicalLeft) ===
      normalizeComparablePath(canonicalRight)
    );
  } catch {
    return false;
  }
}

function normalizeComparablePath(filePath: string): string {
  const normalized = path.resolve(filePath).normalize('NFC');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}
