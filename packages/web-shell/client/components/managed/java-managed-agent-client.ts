// 【補足】このファイルの役割: Java 製 managed-agent-server（packages/managed-agent-server）の
// WebShell API（/api/agent/web-shell/v1/...）を呼び出す HTTP クライアント。
// ほぼすべての API は「POST + JSON ボディ」で呼ぶ RPC 風の設計で、型は OpenAPI から自動生成された
// ./generated/managed-agent-api の components['schemas'] を使う。
// イベントは SSE（Server-Sent Events、text/event-stream）を fetch の ReadableStream で自前パースし、
// 非同期ジェネレーター（streamEvents）として 1 イベントずつ返す。
// 主な利用元: java-managed-agent-provider.ts の createJavaManagedAgentProvider() が
// new JavaManagedAgentClient(...) を生成し、各 API 呼び出しをこのクラスに委譲する。
import type {
  ManagedExtensionManifest,
  ManagedExtensionPin,
  ManagedExtensionCatalog,
  ManagedExtensionPackageOperation,
  ManagedExtensionSettings,
  ManagedExtensionSnapshot,
  ManagedExtensionSelection,
  ManagedExtensionImportMetadata,
  ManagedExtensionInspection,
  ManagedRuntimeSkillCandidates,
  ManagedRuntimeSkillSnapshot,
  ManagedRuntimeSkillImport,
  ManagedRuntimeSkillOwner,
} from './managed-extension-types';
import type { components } from './generated/managed-agent-api';
import type { ManagedMcpManagementSnapshot } from './managed-mcp-management-types';
import type {
  ManagedWorkspaceFileQueryRequest,
  ManagedWorkspaceFileReadRequest,
  ManagedWorkspaceFileUploadRequest,
} from './managed-agent-provider';
import type {
  ManagedArtifact,
  ManagedArtifactPage,
  ManagedArtifactResponse,
  ManagedToolResultResponse,
} from './managed-tool-result-types';
import type {
  ManagedSideQuery,
  ManagedSideQueryContext,
  ManagedSideQueryCreate,
  ManagedSideQueryPage,
} from './managed-side-query-types';

// 【補足】OpenAPI 生成型から schemas 部分を取り出した別名。Schemas['WebShellTurn'] のように
// インデックスアクセス型で各 DTO 型を参照する（Java で言えば生成された DTO クラス群への参照）。
type Schemas = components['schemas'];

export type JavaAgentTurn = Schemas['WebShellTurn'];

export interface JavaAgentEnvironment {
  environmentId?: string;
  state?: string;
  errorCode?: string;
}

// 【補足】Omit<T, K> で生成型から environment を除き、& （交差型）でクライアント側の緩い定義に差し替えている。
export type JavaAgentSession = Omit<
  Schemas['WebShellSession'],
  'environment'
> & {
  environment?: JavaAgentEnvironment | null;
};

export type JavaAgentWorkspace = Schemas['WebShellWorkspace'];

export type JavaAgentWorkspacePage = Schemas['WebShellWorkspacePage'];

export type JavaAgentSessionPage = Omit<
  Schemas['WebShellSessionPage'],
  'data'
> & {
  data: JavaAgentSession[];
};

export type JavaAgentEvent = Schemas['WebShellEvent'];

export type JavaAgentResyncRequired = Schemas['WebShellResyncRequired'];

export type JavaAgentTerminalTicket = Schemas['WebShellTerminalTicket'];

// 【補足】「再同期が必要」を表すイベント名。サーバーのリプレイ範囲より古いカーソルで接続した場合などに届き、
// クライアントは永続スナップショット（トランスクリプト）を読み直す必要がある。
const RESYNC_REQUIRED = 'agent.session.resync_required';

// Corrupt frames tolerated in a row before the stream resyncs past the
// poisoned run. Only a decoded event resets the count: heartbeats must not
// dilute a stream that serves nothing but corrupt frames.
//
// 日本語
// ストリームが「汚染された連続区間」を飛ばして再同期するまでに、連続して許容する破損フレーム数。
// カウントをリセットするのは正常にデコードできたイベントだけ。ハートビートでリセットすると、
// 破損フレームしか流さないストリームでも破損が薄まって検出できなくなるため。
const MAX_CONSECUTIVE_CORRUPT_FRAMES = 3;
// Skip warnings are rate-limited per connection: the first carries the frame
// identity, and alternating corruption would otherwise log at stream rate.
//
// 日本語
// スキップ時の警告ログは接続ごとにレート制限する。最初の 1 件でフレームの識別情報を出し、
// 以降は 50 件ごと。正常と破損が交互に来るとストリームの速度でログが出てしまうのを防ぐ。
const SKIP_LOG_EVERY = 50;

// The only corrupt frames a skip can survive: delta text the durable
// snapshot re-assembles. Anything else resyncs — a lost approval update
// leaves the Hosted approval unreachable, a lost turn terminal leaves the
// last message streaming forever, a lost turn.accepted drops the user's own
// prompt, a lost stream.reconciled keeps retracted text on screen, and an
// unknown name is by definition one the panel has not budgeted for.
//
// 日本語
// 破損していてもスキップで済ませてよいのは、永続スナップショットが後で再構成できる差分テキスト（delta）だけ。
// それ以外はすべて再同期する。理由: 承認の更新を失うと Hosted の承認に到達できなくなる、ターン終了を失うと
// 最後のメッセージが永遠にストリーミング中のままになる、turn.accepted を失うとユーザー自身のプロンプトが消える、
// stream.reconciled を失うと取り消されたテキストが画面に残る、未知のイベント名はそもそも UI が想定していないもの。
export const SKIP_ON_CORRUPT: ReadonlySet<string> = new Set([
  'item.output_text.delta',
  'item.reasoning.delta',
]);

// 【補足】型ガード関数（戻り値型 `frame is ...`）。true を返した分岐では TypeScript が frame を
// JavaAgentResyncRequired として扱う。通常イベントは sequence を持つので、その有無でも区別している。
export function isJavaAgentResyncRequired(
  frame: JavaAgentEvent | JavaAgentResyncRequired,
): frame is JavaAgentResyncRequired {
  return frame.type === RESYNC_REQUIRED && !('sequence' in frame);
}

export type JavaAgentContentPart = Schemas['WebShellContentPart'];

export type JavaAgentItem = Schemas['WebShellItem'];

export type JavaAgentCommandAdmission = Schemas['WebShellAdmission'];
export type JavaAgentTurnAdmission = Schemas['WebShellTurnAdmission'];

export type JavaAgentTranscript = Schemas['WebShellTranscript'];
export type JavaAgentAction = Schemas['WebShellAction'];
export type JavaAgentActionPage = Schemas['WebShellActionPage'];

// 【補足】クライアント設定。getHeaders は呼び出しごとに評価されるので、認証トークンの更新が反映される。
// credentials の既定は 'include'（Cookie を送る）。fetch はテスト用に差し替え可能。
export interface JavaManagedAgentClientOptions {
  baseUrl: string;
  getHeaders?: () => HeadersInit | Promise<HeadersInit>;
  credentials?: RequestCredentials;
  fetch?: typeof fetch;
}

// 【補足】HTTP エラーを表す例外。status（HTTP ステータス）・code（サーバーのエラーコード）・requestId を保持する。
// constructor 引数の `readonly status: number` は「パラメータプロパティ」で、宣言とフィールド代入を兼ねる TS 構文。
export class JavaManagedAgentHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = 'JavaManagedAgentHttpError';
  }
}

const API_PREFIX = '/api/agent/web-shell/v1';

// 【補足】API クライアント本体。以下のメソッドの大半は this.post('/<リソース>/<動詞>', body, signal) を呼ぶ
// 薄いラッパーで、エンドポイントと型の対応表として読める。signal（AbortSignal）を渡すと呼び出しを中断できる。
export class JavaManagedAgentClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly credentials: RequestCredentials;

  // 【補足】baseUrl を正規化する: 相対 URL はブラウザの origin（SSR/テストなど window が無い環境では
  // http://localhost）基準で解決し、クエリ・ハッシュ・末尾スラッシュを除去する。
  // globalThis.fetch.bind(globalThis) は、fetch をメソッドとして切り離して呼ぶと
  // "Illegal invocation" になるブラウザ仕様への対策。
  constructor(private readonly options: JavaManagedAgentClientOptions) {
    const base = new URL(
      options.baseUrl,
      typeof window === 'undefined'
        ? 'http://localhost'
        : window.location.origin,
    );
    base.search = '';
    base.hash = '';
    this.baseUrl = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.credentials = options.credentials ?? 'include';
  }

  listSessions(
    request: Schemas['WebShellListRequest'],
    signal?: AbortSignal,
  ): Promise<JavaAgentSessionPage> {
    return this.post('/sessions/query', request, signal);
  }

  getSession(sessionId: string, signal?: AbortSignal) {
    return this.post<JavaAgentSession>('/sessions/get', { sessionId }, signal);
  }

  terminalTicket(
    sessionId: string,
    terminalId: string,
    signal?: AbortSignal,
  ): Promise<JavaAgentTerminalTicket> {
    return this.post(
      '/sessions/terminal-ticket',
      { sessionId, terminalId },
      signal,
    );
  }

  // 【補足】ターミナル用 WebSocket の URL を組み立てる（http→ws、https→wss）。replay=1 で過去出力の再送を要求する。
  // java-managed-agent-provider.ts のターミナル接続処理で terminalTicket() と組で呼ばれる。
  terminalWebSocketUrl(sessionId: string, terminalId: string): string {
    const url = new URL(
      `${this.baseUrl}${API_PREFIX}/sessions/${encodeURIComponent(sessionId)}/terminal`,
    );
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('terminalId', terminalId);
    url.searchParams.set('replay', '1');
    return url.toString();
  }

  getRecovery(sessionId: string, signal?: AbortSignal) {
    return this.post<Schemas['SessionRecovery']>(
      '/session-recovery/query',
      { sessionId },
      signal,
    );
  }

  recheckRecovery(sessionId: string, turnId: string, signal?: AbortSignal) {
    return this.post<Schemas['SessionRecovery']>(
      '/session-recovery/recheck',
      { sessionId, turnId },
      signal,
    );
  }

  // 【補足】リネームは 200 以外の成功系ステータス（202 Accepted 等）を「確定していない」とみなして例外にする。
  async renameSession(
    request: Schemas['WebShellRenameRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellRenameResult']> {
    const response = await this.request(
      '/sessions/rename',
      request,
      signal,
      false,
    );
    if (response.status !== 200) {
      throw new JavaManagedAgentHttpError(
        response.status,
        'session_rename_unconfirmed',
        'Managed Agent rename was not confirmed',
      );
    }
    return (await response.json()) as Schemas['WebShellRenameResult'];
  }

  listWorkspaces(
    request: Schemas['WebShellWorkspaceQueryRequest'],
    signal?: AbortSignal,
  ): Promise<JavaAgentWorkspacePage> {
    return this.post('/workspaces/query', request, signal);
  }

  getWorkspace(workspaceId: string, signal?: AbortSignal) {
    return this.post<JavaAgentWorkspace>(
      '/workspaces/get',
      { workspaceId },
      signal,
    );
  }

  listRuntimeNodes(signal?: AbortSignal) {
    return this.post<Schemas['WebShellRuntimeNodePage']>(
      '/runtime-nodes/query',
      {},
      signal,
    );
  }

  checkWorkspaceDirectory(
    request: Schemas['WebShellWorkspaceDirectoryRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellWorkspaceDirectory']>(
      '/workspaces/check-directory',
      request,
      signal,
    );
  }

  registerWorkspace(
    request: Schemas['WebShellWorkspaceRegisterRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellWorkspaceCreateOperation']>(
      '/workspaces/register',
      request,
      signal,
    );
  }

  getWorkspaceOperation(operationId: string, signal?: AbortSignal) {
    return this.post<Schemas['WebShellWorkspaceCreateOperation']>(
      '/workspaces/operations/get',
      { operationId },
      signal,
    );
  }

  createWorkspace(
    request: Schemas['WebShellWorkspaceCreateRequest'],
    signal?: AbortSignal,
  ): Promise<JavaAgentWorkspace> {
    return this.post('/workspaces/create', request, signal);
  }

  queryWorkspaceFiles(
    request: ManagedWorkspaceFileQueryRequest,
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellWorkspaceFilePage']> {
    return this.post('/workspaces/files/query', request, signal);
  }

  readWorkspaceFile(
    request: ManagedWorkspaceFileReadRequest,
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellWorkspaceFileSnapshot']> {
    return this.post('/workspaces/files/read', request, signal);
  }

  // 【補足】ファイルアップロードはメタデータをクエリ文字列、本体をバイナリ（application/octet-stream）で送る。
  async uploadWorkspaceFile(
    request: ManagedWorkspaceFileUploadRequest,
    data: Blob,
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellWorkspaceFileUploadResult']> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(request)) {
      if (value !== undefined) query.set(key, value);
    }
    const response = await this.fetchRequest(
      `/workspaces/files/upload?${query}`,
      data,
      signal,
      false,
      'application/octet-stream',
    );
    return (await response.json()) as Schemas['WebShellWorkspaceFileUploadResult'];
  }

  queryWorkspaceFileUpload(
    uploadId: string,
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellWorkspaceFileUploadStatus']> {
    return this.post('/workspaces/files/uploads/query', { uploadId }, signal);
  }

  workspaceDirectories(
    request: Schemas['WebShellWorkspaceDirectoryQueryRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellWorkspaceDirectoryPage']> {
    return this.post('/workspaces/directories/query', request, signal);
  }

  getSessionApproval(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellSessionApproval']> {
    return this.post('/session-approval/query', { sessionId }, signal);
  }

  changeApproval(
    request: Schemas['WebShellChangeApprovalRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellApprovalChangeResult']> {
    return this.post('/session-approval/change', request, signal);
  }

  getSessionOptions(
    agentId: string,
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellSessionOptions']> {
    return this.post('/session-options/query', { agentId }, signal);
  }

  lifecycleCommand(
    kind: 'close' | 'archive' | 'delete',
    request: Schemas['WebShellLifecycleRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellCommandOperation']>(
      `/sessions/${kind}`,
      request,
      signal,
    );
  }

  unarchiveSession(
    request: Schemas['WebShellLifecycleRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<JavaAgentSession>('/sessions/unarchive', request, signal);
  }

  exportSnapshot(
    request: Schemas['WebShellExportRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellExportPage']>(
      '/sessions/export/query',
      request,
      signal,
    );
  }

  getTranscript(
    request: Schemas['WebShellTranscriptRequest'],
    signal?: AbortSignal,
  ): Promise<JavaAgentTranscript> {
    return this.post('/transcript/query', request, signal);
  }

  getRecentTranscriptItems(
    request: Schemas['WebShellExportRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellExportPage']> {
    return this.post('/transcript/items/query', request, signal);
  }

  createSession(
    request: Schemas['WebShellCreateRequest'],
    signal?: AbortSignal,
  ): Promise<JavaAgentCommandAdmission> {
    return this.post('/sessions/create', request, signal);
  }

  worktreeOptions(
    request: Schemas['WebShellSessionWorktreeOptionsRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellSessionWorktreeOptions']> {
    return this.post('/workspaces/worktrees/options', request, signal);
  }

  listSessionWorktrees(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellSessionWorktreePage']> {
    return this.post('/workspaces/worktrees/query', { workspaceId }, signal);
  }

  inspectSessionWorktree(
    workspaceId: string,
    worktreeId: string,
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellSessionWorktreeInspection']> {
    return this.post(
      '/workspaces/worktrees/inspect',
      { workspaceId, worktreeId },
      signal,
    );
  }

  cleanupSessionWorktree(
    request: Schemas['WebShellSessionWorktreeCleanupRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellSessionWorktree']> {
    return this.post('/workspaces/worktrees/cleanup', request, signal);
  }

  // 【補足】プロンプト送信（新しいターンの開始）。戻り値は受理結果（admission）のみで、
  // ターンの進行・完了は streamEvents() のイベントで通知される。
  submitTurn(
    request: Schemas['WebShellSubmitRequest'],
    signal?: AbortSignal,
  ): Promise<JavaAgentTurnAdmission> {
    return this.post('/turns/submit', request, signal);
  }

  cancelTurn(
    request: Schemas['WebShellCancelRequest'],
    signal?: AbortSignal,
  ): Promise<JavaAgentTurnAdmission> {
    return this.post('/turns/cancel', request, signal);
  }

  queryActions(
    request: Schemas['WebShellActionQueryRequest'],
    signal?: AbortSignal,
  ): Promise<JavaAgentActionPage> {
    return this.post('/actions/query', request, signal);
  }

  listTasks(
    request: Schemas['WebShellTaskQueryRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellTaskPage']>(
      '/tasks/query',
      request,
      signal,
    );
  }

  getTask(request: Schemas['WebShellTaskGetRequest'], signal?: AbortSignal) {
    return this.post<Schemas['WebShellTask']>('/tasks/get', request, signal);
  }

  listTaskEvents(
    request: Schemas['WebShellTaskEventQueryRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellTaskEventPage']>(
      '/tasks/events/query',
      request,
      signal,
    );
  }

  cancelTask(
    request: Schemas['WebShellTaskCancelRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellCommandOperation']>(
      '/tasks/cancel',
      request,
      signal,
    );
  }

  respondAction(
    request: Schemas['WebShellActionRespondRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellCommandOperation']> {
    return this.post('/actions/respond', request, signal);
  }

  /** Reads an operation's latest durable status; polling is not a replay. （操作の最新の永続ステータスを読む。ポーリングはイベントの再生ではない） */
  queryOperation(
    request: Schemas['WebShellOperationRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellOperation']> {
    return this.post('/operations/query', request, signal);
  }

  compressContext(
    request: Schemas['WebShellContextCompressionRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellContextCompressionOperation']> {
    return this.post('/sessions/compress', request, signal);
  }

  getSessionModels(sessionId: string, signal?: AbortSignal) {
    return this.post<Schemas['WebShellSessionModels']>(
      '/session-models/query',
      { sessionId },
      signal,
    );
  }

  getSessionSkills(sessionId: string, signal?: AbortSignal) {
    return this.post<Schemas['WebShellSessionSkills']>(
      '/session-skills/query',
      { sessionId },
      signal,
    );
  }

  getDiagnosticContextUsage(sessionId: string, signal?: AbortSignal) {
    return this.post<Schemas['ManagedDiagnosticContextUsage']>(
      '/session-context-usage/query',
      { sessionId },
      signal,
    );
  }

  getDiagnosticStatistics(sessionId: string, signal?: AbortSignal) {
    return this.post<Schemas['ManagedDiagnosticStats']>(
      '/session-stats/query',
      { sessionId },
      signal,
    );
  }

  getActivityStatistics(sessionId: string, signal?: AbortSignal) {
    return this.post<Schemas['ManagedDiagnosticActivityStats']>(
      '/session-activity-stats/query',
      { sessionId },
      signal,
    );
  }

  listActivity(
    request: Schemas['WebShellActivityQueryRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['ManagedDiagnosticActivityPage']>(
      '/session-activity/query',
      request,
      signal,
    );
  }

  getDiagnosticResources(sessionId: string, signal?: AbortSignal) {
    return this.post<Schemas['ManagedDiagnosticResources']>(
      '/session-resources/query',
      { sessionId },
      signal,
    );
  }

  listDiagnosticAgentTrace(
    request: Schemas['WebShellDiagnosticTraceRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['ManagedDiagnosticAgentTrace']>(
      '/session-agent-trace/query',
      request,
      signal,
    );
  }

  getSessionMcp(sessionId: string, signal?: AbortSignal) {
    return this.post<Schemas['PublicMcpCatalog']>(
      '/session-mcp/query',
      { sessionId },
      signal,
    );
  }

  /**
   * The transport the client filesystem bridge drives: the WebShell API base
   * plus a fetch that attaches the provider's auth headers (resolved per call
   * so token refresh is honoured) and credentials. The bridge owns the
   * register/SSE/response exchange; this only supplies the authenticated pipe.
   *
   * 日本語
   * クライアントファイルシステムブリッジが使う transport。WebShell API のベース URL と、
   * プロバイダーの認証ヘッダー（トークン更新が反映されるよう呼び出しごとに解決）と credentials を
   * 付与する fetch を返す。登録/SSE/応答のやり取りはブリッジ側が担当し、ここは認証済みの経路を提供するだけ。
   * 【補足】ブリッジ本体は packages/web-shell/client/local-files/managed-client-files-bridge.ts。
   * 戻り値型の `import('...').ManagedFetch` はインライン型インポート（ファイル先頭に import を書かずに型だけ参照する構文）。
   */
  clientFilesTransport(): {
    baseUrl: string;
    fetch: import('../../local-files/managed-client-files-bridge.js').ManagedFetch;
  } {
    return {
      baseUrl: `${this.baseUrl}${API_PREFIX}`,
      fetch: async (url, init) => {
        const supplied = await this.options.getHeaders?.();
        const headers = new Headers(supplied);
        if (init?.headers) {
          for (const [key, value] of Object.entries(init.headers)) {
            headers.set(key, value);
          }
        }
        if (!headers.has('content-type')) {
          headers.set('content-type', 'application/json');
        }
        return this.fetchImpl(url, {
          method: init?.method,
          headers,
          body: init?.body,
          signal: init?.signal,
          credentials: this.credentials,
        });
      },
    };
  }

  listExtensionPackages(workspaceId: string, signal?: AbortSignal) {
    return this.post<ManagedExtensionCatalog>(
      '/workspace-extensions/query',
      { workspaceId },
      signal,
    );
  }

  async publishExtensionPackage(
    workspaceId: string,
    extensionId: string | undefined,
    packageDigest: string,
    manifest: ManagedExtensionManifest,
    archive: Blob,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<ManagedExtensionPackageOperation> {
    // 【補足】拡張パッケージの公開。100 MiB 上限をクライアントでも先に検査する。
    // manifest は JSON → UTF-8 バイト列 → Base64 → URL セーフ Base64（+→-, /→_, 末尾 = 除去）にしてクエリに載せる。
    // Idempotency-Key ヘッダーで、再送しても二重公開にならないようにする（冪等性キー）。
    if (archive.size > 100 * 1024 * 1024)
      throw new Error('Managed package exceeds 100 MiB');
    const encoded = btoa(
      String.fromCharCode(
        ...new TextEncoder().encode(JSON.stringify(manifest)),
      ),
    )
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replace(/=+$/, '');
    const query = new URLSearchParams({
      workspaceId,
      packageDigest,
      manifest: encoded,
    });
    if (extensionId) query.set('extensionId', extensionId);
    const headers = new Headers(await this.options.getHeaders?.());
    headers.set('Content-Type', 'application/octet-stream');
    headers.set('Idempotency-Key', idempotencyKey);
    const response = await this.fetchImpl(
      `${this.baseUrl}${API_PREFIX}/workspace-extensions/publish?${query}`,
      {
        method: 'POST',
        headers,
        body: archive,
        credentials: this.credentials,
        signal,
      },
    );
    if (!response.ok) throw await toHttpError(response);
    return response.json();
  }

  getExtensionSettings(
    workspaceId: string,
    extensionId: string,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionSettings>(
      '/workspace-extensions/settings/query',
      { workspaceId, extensionId },
      signal,
    );
  }

  async importExtensionPackage(
    workspaceId: string,
    extensionId: string | undefined,
    metadata: ManagedExtensionImportMetadata,
    source: Blob,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<ManagedExtensionPackageOperation> {
    if (source.size > 100 * 1024 * 1024)
      throw new Error('Managed package exceeds 100 MiB');
    const query = new URLSearchParams({
      workspaceId,
      metadata: JSON.stringify(metadata),
    });
    if (extensionId) query.set('extensionId', extensionId);
    const headers = new Headers(await this.options.getHeaders?.());
    headers.set('Content-Type', 'application/octet-stream');
    headers.set('Idempotency-Key', idempotencyKey);
    const response = await this.fetchImpl(
      `${this.baseUrl}${API_PREFIX}/workspace-extensions/imports?${query}`,
      {
        method: 'POST',
        headers,
        body: source,
        credentials: this.credentials,
        signal,
      },
    );
    if (!response.ok) throw await toHttpError(response);
    return response.json();
  }

  inspectExtensionPackage(
    workspaceId: string,
    pin: ManagedExtensionPin,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionInspection>(
      '/workspace-extensions/inspection/query',
      { workspaceId, pin },
      signal,
    );
  }

  async previewExtensionPackage(
    workspaceId: string,
    metadata: ManagedExtensionImportMetadata,
    source: Blob,
    signal?: AbortSignal,
  ): Promise<ManagedExtensionInspection> {
    if (source.size > 100 * 1024 * 1024)
      throw new Error('Managed package exceeds 100 MiB');
    const query = new URLSearchParams({
      workspaceId,
      metadata: JSON.stringify(metadata),
    });
    const headers = new Headers(await this.options.getHeaders?.());
    headers.set('Content-Type', 'application/octet-stream');
    const response = await this.fetchImpl(
      `${this.baseUrl}${API_PREFIX}/workspace-extensions/imports/preview?${query}`,
      {
        method: 'POST',
        headers,
        body: source,
        credentials: this.credentials,
        signal,
      },
    );
    if (!response.ok) throw await toHttpError(response);
    return response.json();
  }

  lookupExtensionPackageOperation(
    workspaceId: string,
    kind: 'publish' | 'settings',
    idempotencyKey: string,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionPackageOperation>(
      '/workspace-extensions/operations/lookup',
      { workspaceId, kind, idempotencyKey },
      signal,
    );
  }

  lookupExtensionApplyOperation(
    sessionId: string,
    idempotencyKey: string,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionSnapshot>(
      '/session-extensions/operations/lookup',
      { sessionId, idempotencyKey },
      signal,
    );
  }

  getRuntimeSkillCandidates(sessionId: string, signal?: AbortSignal) {
    return this.post<ManagedRuntimeSkillCandidates>(
      '/session-extensions/skills/candidates/query',
      { sessionId },
      signal,
    );
  }

  snapshotRuntimeSkill(
    sessionId: string,
    input: {
      owner: ManagedRuntimeSkillOwner;
      path: string;
      digest: string;
      target: ManagedExtensionImportMetadata['target'];
    },
    signal?: AbortSignal,
  ) {
    return this.post<ManagedRuntimeSkillSnapshot>(
      '/session-extensions/skills/snapshot',
      { sessionId, ...input },
      signal,
    );
  }

  importRuntimeSkill(
    sessionId: string,
    input: ManagedRuntimeSkillImport & { extensionId?: string },
    idempotencyKey: string,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionPackageOperation>(
      '/session-extensions/skills/imports',
      { ...input, sessionId, idempotencyKey },
      signal,
    );
  }

  saveExtensionSettings(
    workspaceId: string,
    extensionId: string,
    expectedRevision: number,
    values: Record<string, string>,
    idempotencyKey: string,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionPackageOperation>(
      '/workspace-extensions/settings/submit',
      { workspaceId, extensionId, expectedRevision, values, idempotencyKey },
      signal,
    );
  }

  queryExtensionConfiguration(
    sessionId: string,
    operationId?: string,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionSnapshot>(
      '/session-extensions/query',
      { sessionId, ...(operationId ? { operationId } : {}) },
      signal,
    );
  }

  applyExtensionConfiguration(
    sessionId: string,
    command: ManagedExtensionSelection,
    idempotencyKey: string,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionSnapshot>(
      '/session-extensions/submit',
      { sessionId, command, idempotencyKey },
      signal,
    );
  }

  resumeExtensionConfiguration(
    sessionId: string,
    operationId: string,
    recoverPrevious: boolean,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionSnapshot>(
      `/session-extensions/${recoverPrevious ? 'recover-previous' : 'continue'}`,
      { sessionId, operationId },
      signal,
    );
  }

  getExtensionPackage(
    workspaceId: string,
    pin: ManagedExtensionPin,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionCatalog['extensions'][number]>(
      '/workspace-extensions/packages/query',
      { workspaceId, pin },
      signal,
    );
  }

  queryMcpManagement(
    request: Schemas['WebShellMcpManagementQuery'],
    signal?: AbortSignal,
  ) {
    return this.post<ManagedMcpManagementSnapshot>(
      '/session-mcp/management/query',
      request,
      signal,
    );
  }

  submitMcpManagement(
    request: Schemas['WebShellMcpManagementSubmit'],
    signal?: AbortSignal,
  ) {
    return this.post<ManagedMcpManagementSnapshot>(
      '/session-mcp/management/submit',
      request,
      signal,
    );
  }

  getMcpManagementOperation(
    request: Schemas['WebShellMcpManagementOperationQuery'],
    signal?: AbortSignal,
  ) {
    return this.post<ManagedMcpManagementSnapshot>(
      '/session-mcp/management/operations/query',
      request,
      signal,
    );
  }

  changeModel(
    request: Schemas['WebShellChangeModelRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellModelChangeResult']>(
      '/session-models/change',
      request,
      signal,
    );
  }

  getToolDetails(sessionId: string, itemId: string, signal?: AbortSignal) {
    return this.post<Schemas['WebShellToolDetails']>(
      '/tool-details/get',
      { sessionId, itemId },
      signal,
    );
  }

  getToolResult(sessionId: string, itemId: string, signal?: AbortSignal) {
    return this.post<ManagedToolResultResponse>(
      '/tool-results/get',
      { sessionId, itemId },
      signal,
    );
  }

  listArtifacts(
    request: { sessionId: string; cursor?: string; limit?: number },
    signal?: AbortSignal,
  ) {
    return this.post<ManagedArtifactPage>('/artifacts/query', request, signal);
  }

  listWorkspaceArtifacts(
    request: { workspaceId: string; cursor?: string; limit?: number },
    signal?: AbortSignal,
  ) {
    return this.post<ManagedArtifactPage>(
      '/workspaces/artifacts/query',
      request,
      signal,
    );
  }

  getArtifact(sessionId: string, artifactId: string, signal?: AbortSignal) {
    return this.post<ManagedArtifactResponse>(
      '/artifacts/get',
      { sessionId, artifactId },
      signal,
    );
  }

  // 【補足】成果物（artifact）の一部バイト範囲を HTTP Range リクエストで読む（プレビュー用、最大 1 MiB）。
  // 応答が 206 Partial Content かつ Content-Range が要求と完全一致することを確認し、
  // 受信バイト数が範囲を超えたり不足したりしたら例外にする（改ざん・不整合の検出）。
  async readArtifactRange(
    artifact: ManagedArtifact,
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 1 ||
      length > 1024 * 1024 ||
      offset >= artifact.byte_length
    ) {
      throw new Error('Invalid artifact byte range');
    }
    const end = Math.min(offset + length, artifact.byte_length) - 1;
    const response = await this.artifactContent(
      artifact,
      signal,
      `bytes=${offset}-${end}`,
    );
    if (
      response.status !== 206 ||
      response.headers.get('content-range') !==
        `bytes ${offset}-${end}/${artifact.byte_length}`
    ) {
      await response.body?.cancel();
      throw new Error('Artifact response does not match the requested range');
    }
    const bytes = new Uint8Array(end - offset + 1);
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Artifact response has no byte stream');
    let received = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (received + chunk.value.byteLength > bytes.byteLength) {
          throw new Error('Artifact response exceeds the requested range');
        }
        bytes.set(chunk.value, received);
        received += chunk.value.byteLength;
      }
      if (received !== bytes.byteLength) {
        throw new Error('Artifact response ended before the requested range');
      }
      return bytes;
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  // 【補足】成果物全体をストリームで取得する（ダウンロード用）。TransformStream を挟んで受信バイト数を数え、
  // 宣言長（byte_length）を超えたら途中で、足りなければ終了時（flush）にエラーにする。
  async openArtifactStream(
    artifact: ManagedArtifact,
    signal?: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>> {
    const response = await this.artifactContent(artifact, signal);
    if (
      response.status !== 200 ||
      response.headers.get('content-length') !== String(artifact.byte_length) ||
      !response.body
    ) {
      await response.body?.cancel();
      throw new Error('Artifact download does not match its metadata');
    }
    let received = 0;
    return response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          received += chunk.byteLength;
          if (received > artifact.byte_length) {
            throw new Error('Artifact download exceeds its declared length');
          }
          controller.enqueue(chunk);
        },
        flush() {
          if (received !== artifact.byte_length) {
            throw new Error('Artifact download is incomplete');
          }
        },
      }),
      { signal },
    );
  }

  // 【補足】成果物コンテンツ取得の共通処理。
  //   1. revision が 64 桁 16 進（SHA-256）で sha256 と一致することを検査する（内容アドレス方式の同一性）。
  //   2. If-Match に sha256 を付けた GET を送る。redirect: 'error' でリダイレクトを拒否する（認証ヘッダーの漏洩防止）。
  //   3. 429/503 のときだけ 1 回限り再試行する。Retry-After（秒数または日時）を解釈し、5 秒を超える待ちなら諦める。
  //      待機中も AbortSignal で中断できるよう、setTimeout と abort リスナーを自前で組み合わせている。
  //   4. 応答の ETag が sha256 と一致し、Content-Encoding が無し/identity（圧縮されていない）ことを確認する。
  // 【補足】このパスだけ API_PREFIX ではなく /v1/agents/... の公開 API を使っている。
  private async artifactContent(
    artifact: ManagedArtifact,
    signal?: AbortSignal,
    range?: string,
  ): Promise<Response> {
    if (
      !/^[a-f0-9]{64}$/.test(artifact.revision) ||
      artifact.sha256 !== artifact.revision ||
      !Number.isSafeInteger(artifact.byte_length) ||
      artifact.byte_length < 0
    ) {
      throw new Error('Artifact byte identity is invalid');
    }
    const headers = new Headers(await this.options.getHeaders?.());
    headers.set('accept', 'application/octet-stream');
    headers.set('if-match', `"${artifact.sha256}"`);
    if (range) headers.set('range', range);
    const path = `/v1/agents/sessions/${encodeURIComponent(artifact.session_id)}/artifacts/${encodeURIComponent(artifact.id)}/content`;
    let response: Response;
    for (let attempt = 0; ; attempt++) {
      response = await this.fetchImpl(
        `${this.baseUrl}${path}?revision=${encodeURIComponent(artifact.revision)}`,
        {
          method: 'GET',
          headers,
          credentials: this.credentials,
          signal,
          redirect: 'error',
        },
      );
      if (attempt > 0 || ![429, 503].includes(response.status)) break;
      const retryAfter = response.headers.get('retry-after');
      const delay =
        retryAfter === null
          ? 1000
          : Number.isFinite(Number(retryAfter))
            ? Number(retryAfter) * 1000
            : Date.parse(retryAfter) - Date.now();
      const wait = Number.isFinite(delay) ? Math.max(0, delay) : 1000;
      if (wait > 5000) break;
      await response.body?.cancel();
      signal?.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, wait);
        const onAbort = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    if (!response.ok) throw await toHttpError(response);
    if (
      response.headers.get('etag') !== `"${artifact.sha256}"` ||
      ![null, 'identity'].includes(response.headers.get('content-encoding'))
    ) {
      await response.body?.cancel();
      throw new Error('Artifact validator does not match its metadata');
    }
    return response;
  }

  // 【補足】セッションイベントの SSE ストリームを購読する非同期ジェネレーター（`async *`）。
  // 呼び出し側は `for await (const event of client.streamEvents(...))` で 1 件ずつ受け取る。
  // 処理の流れ:
  //   1. POST /events/stream を Accept: text/event-stream で送り、応答ボディの ReadableStream を読む。
  //   2. 受信バイトを TextDecoder で文字列化してバッファに溜め、空行（\n\n）でフレームに切り出す。
  //   3. decodeFrame で 1 フレームを解析: 正常イベントは yield、ハートビートは onAlive 通知のみ、
  //      破損フレームは delta 系ならスキップ、それ以外または連続破損なら resync フレームを yield する。
  //   4. ストリーム終了時に残ったバッファ（途中切断の断片）を処理し、破損しか届かなかった接続なら最後に resync を返す。
  // onOpen は応答ヘッダー受信時点（接続確立）、onAlive はハートビート受信時に呼ばれ、
  // 呼び出し元（java-managed-agent-provider.ts）が接続状態の監視に使う。
  async *streamEvents(
    request: Schemas['WebShellStreamRequest'],
    signal?: AbortSignal,
    onOpen?: () => void,
    onAlive?: () => void,
  ): AsyncGenerator<JavaAgentEvent | JavaAgentResyncRequired> {
    const response = await this.request(
      '/events/stream',
      request,
      signal,
      true,
    );
    if (!response.body) {
      throw new JavaManagedAgentHttpError(
        response.status,
        'agent_api_stream_unavailable',
        'Managed Agent event stream is unavailable',
      );
    }
    // The response headers are back and the body is attached: the stream
    // is established even when it then idles on heartbeats, which never
    // decode into events.
    //
    // 日本語
    // 応答ヘッダーが返りボディも付いた。この後イベントにデコードされないハートビートだけで
    // アイドル状態が続いたとしても、ストリームは確立済みとみなす。
    onOpen?.();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let consecutiveCorrupt = 0;
    let skippedTotal = 0;
    let yieldedAny = false;
    // The fields are informational and never read, hence the placeholders.
    // （クライアント側で合成する resync フレーム）各フィールドは参考情報で読まれないため、仮の値を入れている。
    const resyncFrame = (): JavaAgentResyncRequired => ({
      type: RESYNC_REQUIRED,
      sessionId: request.sessionId,
      replayFloorSequence: 0,
      snapshotThroughSequence: 0,
      action: 'reload_snapshot',
    });
    const decodeFrame = (
      frame: string,
      trailing = false,
    ): JavaAgentEvent | JavaAgentResyncRequired | undefined => {
      let event: JavaAgentEvent | JavaAgentResyncRequired | undefined;
      let failure: unknown;
      try {
        event = decodeEventFrame(frame);
      } catch (error) {
        failure = error;
      }
      if (event) {
        consecutiveCorrupt = 0;
        return event;
      }
      const { data, id, name } = parseEventFrameFields(frame);
      if (data.length === 0) {
        const hasContent = frame
          .split(/\r?\n/)
          .some((line) => line && !line.startsWith(':'));
        if (!hasContent) {
          // A complete heartbeat or comment frame is the server answering:
          // on an idle Session it is the only sign of life the stream
          // gives. A trailing fragment is a mid-frame disconnect, never a
          // complete frame, so it does not count.
          //
          // 日本語
          // 完結したハートビート/コメントフレームはサーバーが応答している証拠で、アイドルなセッションでは
          // ストリームが示す唯一の生存サインになる。末尾の断片は途中切断であり完結したフレームではないので数えない。
          if (!trailing) onAlive?.();
          return undefined;
        }
        if (!trailing) {
          // A mid-stream frame with id/event lines but no data line is
          // malformed server output, not a heartbeat: count it as corrupt
          // below instead of dropping it silently.
          //
          // 日本語
          // ストリーム途中で id/event 行はあるのに data 行が無いフレームは、ハートビートではなく
          // サーバー出力の不正。黙って捨てずに下で破損として数える。
          // 【補足】`??=` は「左辺が null/undefined のときだけ代入」する論理代入演算子。
          failure ??= new Error('frame has no data payload');
        }
      }
      if (trailing) {
        // A leftover buffer at end of stream is a mid-frame disconnect, not
        // a corrupt persisted frame: log it as such and spare the budget.
        //
        // 日本語
        // ストリーム終了時に残ったバッファは途中切断であり、永続化されたフレームの破損ではない。
        // そのようにログを出し、破損の許容回数（budget）は消費しない。
        console.warn(
          `[web-shell] the Managed Agent event stream closed mid-frame; the frame at id ${id ?? 'none'} was discarded`,
        );
        return undefined;
      }
      // Corrupt frame: unparseable JSON, a payload that is not an event
      // object, or a mid-stream frame with no data line. Skip it and let
      // later frames move the consumer's cursor past it — except the shapes
      // a skip cannot recover from, which resync.
      //
      // 日本語
      // 破損フレーム: パースできない JSON、イベントオブジェクトでないペイロード、途中にある data 行無しのフレーム。
      // これはスキップし、後続フレームで利用側のカーソルを先へ進めてもらう。ただしスキップでは
      // 回復できない種類のものは再同期（resync）する。
      consecutiveCorrupt += 1;
      if (
        // A run of corrupt frames means the log itself is poisoned: resync
        // past the whole run instead of skipping forever. (The id-less
        // resync marker is covered by the fail-closed rule too.)
        // 破損が連続するならログ自体が汚染されている。永遠にスキップし続けず、その区間ごと再同期する
        // （id の無い resync マーカーもフェイルクローズドの規則で同様に扱われる）。
        consecutiveCorrupt > MAX_CONSECUTIVE_CORRUPT_FRAMES ||
        // Fail closed: only delta text the snapshot re-assembles may skip.
        // フェイルクローズド: スキップしてよいのはスナップショットで再構成できる差分テキストだけ。
        !SKIP_ON_CORRUPT.has(name ?? '')
      ) {
        console.warn(
          `[web-shell] resyncing on a corrupt Managed Agent frame (id: ${id ?? 'none'}, event: ${name ?? 'unknown'}):`,
          failure ?? 'non-event payload',
        );
        consecutiveCorrupt = 0;
        return resyncFrame();
      }
      skippedTotal += 1;
      if (skippedTotal === 1 || skippedTotal % SKIP_LOG_EVERY === 0) {
        console.warn(
          `[web-shell] skipping a corrupt Managed Agent event frame (id: ${id ?? 'none'}, event: ${name ?? 'unknown'}):`,
          failure ?? 'non-event payload',
        );
      }
      return undefined;
    };
    // 【補足】読み取りループ。decode の stream: true は、マルチバイト文字がチャンク境界で分断されても
    // 次のチャンクと結合してデコードするための指定。finally で reader.cancel() し、
    // 呼び出し側が for-await を途中で抜けた場合も HTTP 接続を確実に閉じる。
    try {
      while (true) {
        const result = await reader.read();
        buffer += decoder.decode(result.value, { stream: !result.done });
        let boundary = nextFrameBoundary(buffer);
        while (boundary) {
          const frame = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary.length);
          const event = decodeFrame(frame);
          if (event) {
            yieldedAny = true;
            yield event;
          }
          boundary = nextFrameBoundary(buffer);
        }
        if (result.done) break;
      }
      const event = decodeFrame(buffer, true);
      if (event) {
        yieldedAny = true;
        yield event;
      }
      // A connection that delivered nothing but skips means the rest of the
      // replay log is undeliverable: end with a resync so the consumer
      // reloads the durable transcript instead of retrying the same cursor.
      //
      // 日本語
      // スキップしか起きなかった接続は、リプレイログの残りが配信不能であることを意味する。最後に resync を返し、
      // 利用側が同じカーソルで再試行し続けるのではなく、永続トランスクリプトを読み直すようにする。
      if (!yieldedAny && skippedTotal > 0) {
        console.warn(
          `[web-shell] resyncing a Managed Agent stream that delivered only corrupt frames (${skippedTotal} skipped)`,
        );
        yield resyncFrame();
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  sideQueryContext(sessionId: string, signal?: AbortSignal) {
    return this.post<ManagedSideQueryContext>(
      '/session-side-queries/context',
      { sessionId },
      signal,
    );
  }

  createSideQuery(
    sessionId: string,
    request: ManagedSideQueryCreate,
    idempotencyKey: string,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedSideQuery>(
      '/session-side-queries/create',
      { sessionId, ...request, idempotencyKey },
      signal,
    );
  }

  listSideQueries(
    request: { sessionId: string; cursor?: string; limit?: number },
    signal?: AbortSignal,
  ) {
    return this.post<ManagedSideQueryPage>(
      '/session-side-queries/list',
      request,
      signal,
    );
  }

  getSideQuery(sessionId: string, queryId: string, signal?: AbortSignal) {
    return this.post<ManagedSideQuery>(
      '/session-side-queries/get',
      { sessionId, queryId },
      signal,
    );
  }

  cancelSideQuery(sessionId: string, queryId: string, signal?: AbortSignal) {
    return this.post<ManagedSideQuery>(
      '/session-side-queries/cancel',
      { sessionId, queryId },
      signal,
    );
  }

  // 【補足】サイドクエリ（本筋の会話とは別の脇道の質問）の結果を SSE で購読する。
  // 各フレームは結果全体のスナップショットで、セッション/クエリ ID が一致しなければ例外、
  // resultRevision が増えたものだけを yield する（重複・逆順の更新を無視）。
  async *streamSideQuery(
    request: { sessionId: string; queryId: string; afterRevision?: number },
    signal?: AbortSignal,
  ): AsyncGenerator<ManagedSideQuery> {
    const response = await this.request(
      '/session-side-queries/stream',
      request,
      signal,
      true,
    );
    if (!response.body) throw new Error('Side query stream is unavailable');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let revision = request.afterRevision ?? -1;
    try {
      while (true) {
        const result = await reader.read();
        buffer += decoder.decode(result.value, { stream: !result.done });
        let boundary = nextFrameBoundary(buffer);
        while (boundary) {
          const frame = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary.length);
          const { data } = parseEventFrameFields(frame);
          if (data.length) {
            const value = JSON.parse(data.join('\n')) as ManagedSideQuery;
            if (
              value.sessionId !== request.sessionId ||
              value.queryId !== request.queryId ||
              !Number.isSafeInteger(value.resultRevision)
            )
              throw new Error('Side query stream identity mismatch');
            if (value.resultRevision > revision) {
              revision = value.resultRevision;
              yield value;
            }
          }
          boundary = nextFrameBoundary(buffer);
        }
        if (result.done) break;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  queryUserMessages(sessionId: string, signal?: AbortSignal) {
    return this.post<
      import('./use-managed-user-messages').ManagedUserMessageSnapshot
    >('/user-messages/query', { sessionId }, signal);
  }

  commandUserMessages(
    sessionId: string,
    command: import('./use-managed-user-messages').ManagedUserMessageCommand,
    idempotencyKey: string,
    signal?: AbortSignal,
  ) {
    return this.post<
      import('./use-managed-user-messages').ManagedUserMessageSnapshot
    >('/user-messages/command', { sessionId, command, idempotencyKey }, signal);
  }

  // 【補足】共通の JSON POST。ジェネリクス T は戻り値の型を呼び出し側が指定するためのもの。
  // `as T` は実行時検証のない型アサーション（Java のキャストと違い実行時チェックは行われない）。
  private async post<T>(
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await this.request(path, body, signal, false);
    return (await response.json()) as T;
  }

  private async request(
    path: string,
    body: unknown,
    signal: AbortSignal | undefined,
    stream: boolean,
  ): Promise<Response> {
    return this.fetchRequest(
      path,
      JSON.stringify(body),
      signal,
      stream,
      'application/json',
    );
  }

  // 【補足】全 POST の最下層。呼び出しごとに getHeaders() で認証ヘッダーを取得し、Content-Type/Accept を設定して送る。
  // バイナリ送信時は呼び出し元ヘッダーの Content-Type より octet-stream を優先する。
  // 2xx 以外は toHttpError で JavaManagedAgentHttpError に変換して throw する。
  private async fetchRequest(
    path: string,
    body: BodyInit,
    signal: AbortSignal | undefined,
    stream: boolean,
    contentType: string,
  ): Promise<Response> {
    const supplied = await this.options.getHeaders?.();
    const headers = new Headers(supplied);
    if (
      contentType === 'application/octet-stream' ||
      !headers.has('content-type')
    ) {
      headers.set('content-type', contentType);
    }
    headers.set('accept', stream ? 'text/event-stream' : 'application/json');
    const response = await this.fetchImpl(
      `${this.baseUrl}${API_PREFIX}${path}`,
      {
        method: 'POST',
        headers,
        credentials: this.credentials,
        body,
        signal,
      },
    );
    if (!response.ok) {
      throw await toHttpError(response);
    }
    return response;
  }
}

// 【補足】SSE のフレーム境界（空行 = 改行 2 つ。\r\n も許容）を探し、位置と長さを返す。無ければ undefined。
function nextFrameBoundary(
  value: string,
): { index: number; length: number } | undefined {
  const match = /\r?\n\r?\n/.exec(value);
  return match?.index === undefined
    ? undefined
    : { index: match.index, length: match[0].length };
}

// 【補足】SSE フレームを行単位で解析し、data 行（複数可）・id（数値のみ採用）・event 名を取り出す。
// ':' で始まる行は SSE のコメント（ハートビートに使われる）なので無視する。
// フィールド値の先頭の空白 1 文字は SSE 仕様どおり除去する。
function parseEventFrameFields(frame: string): {
  data: string[];
  id?: number;
  name?: string;
} {
  const data: string[] = [];
  let id: number | undefined;
  let name: string | undefined;
  for (const line of frame.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const separator = line.indexOf(':');
    const field = separator < 0 ? line : line.slice(0, separator);
    const value =
      separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '');
    if (field === 'data') data.push(value);
    if (field === 'id' && /^\d+$/.test(value)) id = Number(value);
    if (field === 'event') name = value;
  }
  return { data, id, name };
}

function decodeEventFrame(
  frame: string,
): JavaAgentEvent | JavaAgentResyncRequired | undefined {
  const { data, id, name } = parseEventFrameFields(frame);
  if (data.length === 0) return undefined;
  const parsed: unknown = JSON.parse(data.join('\n'));
  // Both frame shapes this stream carries are objects with a string `type`
  // (WebShellEvent and WebShellResyncRequired); anything else is corrupt.
  //
  // 日本語
  // このストリームが運ぶフレームの形は 2 種類（WebShellEvent と WebShellResyncRequired）で、どちらも
  // 文字列の `type` を持つオブジェクト。それ以外は破損とみなす。
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof (parsed as { type?: unknown }).type !== 'string'
  )
    return undefined;
  // The server's only frame without an id: the cursor fell below the replay
  // floor, and the stream ends after it.
  //
  // 日本語
  // サーバーが送る唯一の id 無しフレーム: カーソルがリプレイ下限を下回ったことを示し、この後ストリームは終わる。
  if (name === RESYNC_REQUIRED && id === undefined) {
    return parsed as JavaAgentResyncRequired;
  }
  // 【補足】SSE の id 行をイベントの sequence の正とし、ペイロード側の sequence と食い違えば id で上書きする。
  const event = parsed as JavaAgentEvent;
  return id === undefined || event.sequence === id
    ? event
    : { ...event, sequence: id };
}

// 【補足】エラー応答を JavaManagedAgentHttpError に変換する。ボディが {"error": {code, message, request_id}} 形式なら
// その値を使い、JSON でなければ http_<status> などの既定値と x-request-id ヘッダーを使う。
async function toHttpError(
  response: Response,
): Promise<JavaManagedAgentHttpError> {
  let code = `http_${response.status}`;
  let message = `Managed Agent request failed (${response.status})`;
  let requestId = response.headers.get('x-request-id')?.trim() || undefined;
  try {
    const payload: unknown = await response.json();
    if (typeof payload === 'object' && payload !== null) {
      const error = (payload as Record<string, unknown>)['error'];
      if (typeof error === 'object' && error !== null) {
        const fields = error as Record<string, unknown>;
        if (typeof fields['code'] === 'string') code = fields['code'];
        if (typeof fields['message'] === 'string') message = fields['message'];
        if (typeof fields['request_id'] === 'string')
          requestId = fields['request_id'].trim() || undefined;
      }
    }
  } catch {
    // Preserve the stable HTTP fallback when the response is not JSON.
    // 応答が JSON でない場合は、安定した HTTP ベースの既定値をそのまま使う。
  }
  return new JavaManagedAgentHttpError(
    response.status,
    code,
    message,
    requestId,
  );
}
