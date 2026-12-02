// 【補足】このファイルの役割: チャネル（Slack/Feishu/GitHub などのアダプター）とエージェントの間をつなぐ
// ChannelAgentBridge インターフェースの「デーモン版」実装。エージェントを子プロセスで直接起動する
// AcpBridge.ts と違い、`qwen serve` デーモンのセッション API（HTTP + SSE イベントストリーム）を
// DaemonChannelSessionClient 経由で使う。
// - 生成: packages/cli/src/commands/channel/daemon-worker.ts（デーモン管理下のチャネルワーカー）が、
//   デーモン SDK を包んだ sessionFactory と、デーモンが広告する機能フラグ（capabilities）を渡して作る。
// - 主な責務:
//   1. セッションの作成/読み込み/worktree 引き継ぎと、セッションごとのイベント購読（pumpEvents）
//   2. prompt(): 画像の添付（アップロード or インライン）→ プロンプト送信 → ストリームのテキスト断片を集めて返す
//   3. デーモンのイベント（session_update / permission_request など）を EventEmitter のイベント
//      （textChunk, toolCall, permissionRequest, sessionDied …）に変換して ChannelBase に通知
//   4. 権限（permission）要求への応答の中継と、要求 ID ↔ セッションの対応管理
//   5. channel_loop_* などのチャネル用 MCP ツールをセッションごとに登録/解除（ChannelLoopTools.ts）
// - EventEmitter は Node 標準の Observer パターン実装（Java の Listener 登録に近い）。on/off/emit で購読・通知する。
import { EventEmitter } from 'node:events';
import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import {
  BACKGROUND_WORKFLOW_APPROVAL_META_KEY,
  CHANNEL_PROMPT_AUTHORIZATION_META_KEY,
  CHANNEL_PROMPT_DISPLAY_TEXT_META_KEY,
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_OUTPUT_MODE_META_KEY,
  CHANNEL_TASK_OUTPUT_META_KEY,
  CHANNEL_TURN_NOTICE_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
  ChannelPromptCancelledError,
  parseBackgroundResponseContext,
  resolvePromptImages,
  type AvailableCommand,
  type BridgeSessionInfo,
  type ChannelAgentBridge,
  type ChannelBtwResult,
  type ChannelAgentBridgePromptOptions,
  type ChannelAgentBridgeSessionOptions,
  type ChannelLoopToolHandler,
  type ChannelToolDefinition,
  type ToolCallEvent,
} from './ChannelAgentBridge.js';
import { readAvailableCommandAltNames } from './AcpBridge.js';
import { sanitizeLogText } from './sanitize.js';
import {
  CHANNEL_LOOP_MCP_TOOLS,
  ChannelLoopMcpServer,
  selectChannelToolsForSession,
  type JsonRpcMessage,
} from './ChannelLoopTools.js';
import type { SessionScope } from './types.js';

// 【補足】応答済みの権限要求を覚えておく最大件数。応答後に届く permission_resolved を
// 正しいセッションに結び付けるために保持するが、無制限に増えないよう古いものから捨てる。
const MAX_RESPONDED_PERMISSION_REQUESTS = 256;

// 【補足】デーモンの SSE イベント 1 件。id は再接続時の再開位置（lastEventId）、type はイベント種別、
// data は種別ごとのペイロード（unknown なので使う前に必ず形を検証する）。
export interface DaemonChannelEvent {
  id?: number;
  v: 1;
  type: string;
  data: unknown;
  originatorClientId?: string;
}

// 【補足】ブリッジが使う「デーモン上の 1 セッション」のクライアント抽象。実体はデーモン SDK の
// DaemonSessionClient（daemon-worker.ts の createDaemonSessionFactory で生成）。
// `?` 付きのメソッド（btw, uploadAttachment など）はデーモン/SDK のバージョンによって存在しない場合があり、
// 呼ぶ前に有無を確認する。events() は AsyncGenerator で、`for await` でイベントを 1 件ずつ受け取る。
export interface DaemonChannelSessionClient {
  readonly sessionId: string;
  readonly workspaceCwd: string;
  readonly worktree?: { slug: string; path: string; branch: string };
  readonly worktreeState?: 'persisted-v1';
  readonly lastEventId?: number;
  prompt(
    req: {
      prompt: Array<Record<string, unknown>>;
      _meta?: Record<string, unknown>;
    },
    signal?: AbortSignal,
  ): Promise<{ stopReason?: string; [key: string]: unknown }>;
  btw?(
    question: string,
    opts?: { signal?: AbortSignal },
  ): Promise<ChannelBtwResult>;
  uploadAttachment?(
    data: Blob,
    name: string,
    mimeType: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>>;
  removeAttachment?(attachmentId: string): Promise<boolean>;
  events(opts?: {
    signal?: AbortSignal;
    lastEventId?: number;
    resume?: boolean;
  }): AsyncGenerator<DaemonChannelEvent>;
  detach?(): Promise<void>;
  cancel(): Promise<void>;
  interrupt?(): Promise<void>;
  setModel(modelId: string): Promise<Record<string, unknown>>;
  respondToPermission(
    requestId: string,
    response: RequestPermissionResponse,
  ): Promise<boolean>;
  respondToSessionPermission?(
    requestId: string,
    response: RequestPermissionResponse,
  ): Promise<boolean>;
  shellCommand?(
    command: string,
    signal?: AbortSignal,
  ): Promise<{ exitCode: number | null; output: string; aborted: boolean }>;
}

// 【補足】セッション作成/読み込みの要求。sessionId があれば既存セッションの読み込み、
// worktreeReset があれば worktree の所有権移譲、どちらも無ければ新規作成になる。
export interface DaemonChannelSessionFactoryRequest {
  workspaceCwd: string;
  modelServiceId?: string;
  sessionId?: string;
  sessionScope?: SessionScope;
  approvalMode?: string;
  /** Channel instance name stamped as daemon `sourceId`. （デーモンの `sourceId` として刻まれるチャネルインスタンス名） */
  sourceId?: string;
  worktree?: Record<string, never>;
  /**
   * Worktree ownership transfer: replace this session with a fresh session
   * that takes over its worktree (daemon `session_worktree_reset_v1`).
   *
   * 日本語
   * worktree の所有権移譲: このセッションを、その worktree を引き継ぐ新しいセッションで置き換える
   * （デーモンの `session_worktree_reset_v1`）。
   */
  worktreeReset?: { sessionId: string };
}

// 【補足】セッションクライアントを作る非同期関数の型（Java の関数型インターフェースに相当）。
export type DaemonChannelSessionFactory = (
  req: DaemonChannelSessionFactoryRequest,
) => Promise<DaemonChannelSessionClient>;

// 【補足】チャネル用 MCP サーバー（ChannelLoopMcpServer）をセッションに登録/解除するホスト。
// register されたハンドラーは、エージェントからの MCP フレームを受けて応答を返す。
export interface DaemonChannelLoopMcpHost {
  register(
    sessionId: string,
    handler: (message: JsonRpcMessage) => Promise<JsonRpcMessage | undefined>,
  ): Promise<void>;
  unregister(sessionId: string): Promise<void>;
}

// 【補足】ブリッジの構成。sessionAttachments 以降の boolean は、デーモンが広告する機能（capability）の有無で、
// daemon-worker.ts が capabilities.features から設定する。古いデーモンでは false になり、旧来の経路を使う。
// promptAuthorization はプロンプトの _meta に載せる認可トークン（デーモンがチャネル由来のターンを判別する）。
export interface DaemonChannelBridgeOptions {
  cwd: string;
  sessionFactory: DaemonChannelSessionFactory;
  modelServiceId?: string;
  sessionScope?: SessionScope;
  channelLoopMcpHost?: DaemonChannelLoopMcpHost;
  deleteSessionData?: (sessionId: string) => Promise<void>;
  promptAuthorization?: string;
  /**
   * The daemon advertises the `session_attachments` capability. Daemons
   * predating the attachment upload routes receive prompt images inline
   * instead, as before the upload path existed.
   *
   * 日本語
   * デーモンが `session_attachments` 機能を広告している。添付アップロード用ルートより古いデーモンは、
   * アップロード経路ができる前と同様に、プロンプトの画像をインラインで受け取る。
   */
  sessionAttachments?: boolean;
  /**
   * The daemon advertises the `session_permission_vote` capability.
   *
   * Unconditional in `SERVE_CAPABILITY_REGISTRY` since the session-scoped route
   * landed, and older than the channel worker itself, so the daemon-managed
   * worker never takes the legacy branch below. Retained for parity with
   * `sessionAttachments`, and for hosts that construct this bridge themselves.
   *
   * 日本語
   * デーモンが `session_permission_vote` 機能を広告している。
   *
   * セッション単位のルートが入って以来 `SERVE_CAPABILITY_REGISTRY` では無条件に有効で、チャネルワーカー
   * 自体よりも古いため、デーモン管理のワーカーが下の旧来分岐を通ることはない。`sessionAttachments` との
   * 対称性のため、またこのブリッジを自前で構築するホストのために残している。
   */
  sessionPermissionVote?: boolean;
  /** Daemon guarantees durable worktree create/restore attestation. （デーモンが worktree の作成/復元を永続的に保証する） */
  sessionWorktreePersistence?: boolean;
  /** Daemon supports worktree ownership transfer (`session_worktree_reset_v1`). （デーモンが worktree の所有権移譲に対応している） */
  sessionWorktreeReset?: boolean;
}

// 【補足】以下 3 つはブリッジが emit するイベントのペイロード型。ChannelBase 側
// （packages/channels/base/src/ChannelBase.ts）が bridge.on(...) で受け取る。
// permissionRequest: ツール実行の許可を求める要求、permissionResolved: 要求が解決された通知、
// promptComplete: プロンプト 1 回分の応答テキストが確定した通知。
export interface DaemonPermissionRequestEvent {
  requestId: string;
  sessionId: string;
  request: RequestPermissionRequest;
}

export interface DaemonPermissionResolvedEvent {
  requestId: string;
  outcome?: DaemonPermissionOutcome;
}

export interface DaemonPromptCompleteEvent {
  sessionId: string;
  text: string;
  stopReason?: string;
}

// 【補足】以下はデーモンから来た unknown 値を安全に読むための小さな型ガード/取り出し関数群。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function getTextContent(content: unknown): string | undefined {
  if (!isRecord(content)) {
    return undefined;
  }
  return getString(content['text']);
}

// Mirrors the daemon attachment store's SUPPORTED_IMAGE_MIME_TYPES
// (packages/acp-bridge/src/sessionAttachments.ts): the store rejects uploads
// outside that set, and channels/base keeps no acp-bridge dependency, so the
// set is repeated here and checked before uploading.
// デーモンの添付ストアの SUPPORTED_IMAGE_MIME_TYPES（packages/acp-bridge/src/sessionAttachments.ts）に
// 合わせている: ストアはその集合外のアップロードを拒否し、channels/base は acp-bridge に依存しないため、
// 集合をここに重複して書き、アップロード前に確認する。
const CHANNEL_IMAGE_EXTENSIONS = ['bmp', 'gif', 'jpeg', 'png', 'webp'];

// Mirrors the store's SESSION_ATTACHMENT_MAX_ITEM_BYTES and empty-image
// rejection (same file): checked before delivery so one inadmissible image
// degrades by omission instead of failing the whole turn.
// ストアの SESSION_ATTACHMENT_MAX_ITEM_BYTES と空画像の拒否（同じファイル）に合わせている:
// 送信前に確認することで、受け付けられない画像が 1 枚あってもターン全体を失敗させず、その画像を省くだけで済む。
const CHANNEL_IMAGE_MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

// Daemons without `session_attachments` parse the prompt body with
// express.json({ limit: '10mb' }), so the inline fallback keeps the
// aggregate base64 payload below that cap with headroom for the text
// prompt and the JSON envelope.
// `session_attachments` 非対応のデーモンはプロンプト本文を express.json({ limit: '10mb' }) で解析するので、
// インライン送信のフォールバックでは base64 ペイロードの合計を、テキストプロンプトと JSON の外枠の分の
// 余裕を残してその上限未満に抑える。
const CHANNEL_IMAGE_INLINE_MAX_BASE64_BYTES = 8 * 1024 * 1024;

// 【補足】MIME タイプからアップロード用のファイル名を作る（例: image/png → image.png、2 枚目は image-2.png）。
// 対応外の形式なら undefined を返し、呼び出し側はその画像をスキップする。
function channelImageName(mimeType: string, index = 0): string | undefined {
  if (!mimeType.startsWith('image/')) {
    return undefined;
  }
  const extension = mimeType.slice('image/'.length);
  if (!CHANNEL_IMAGE_EXTENSIONS.includes(extension)) {
    return undefined;
  }
  return index === 0 ? `image.${extension}` : `image-${index + 1}.${extension}`;
}

// 【補足】base64 の画像データをバイト列に復号する。サイズ超過・空データなら { skip: 理由 } を返す。
// 戻り値はユニオン型で、呼び出し側は `'skip' in decoded` で分岐する。
function decodeChannelImage(
  data: string,
  oversizedReason: string,
): { bytes: Buffer<ArrayBuffer> } | { skip: string } {
  // Valid base64 decodes to at most this many bytes, so an oversized image
  // is rejected on length alone instead of allocating a buffer the size
  // check would discard. Padding is subtracted only when the input length
  // completes a quantum: Node's decoder ignores a stray trailing '=' on
  // malformed input, and counting it would undercount the decoded size.
  // 正しい base64 は復号後このバイト数以下になるので、サイズ超過の画像は長さだけで拒否でき、
  // サイズ確認で捨てるだけのバッファを確保せずに済む。パディング（'='）は入力長が 4 の倍数のときだけ
  // 差し引く: Node のデコーダーは不正な入力末尾の余分な '=' を無視するので、それを数えると復号後の
  // サイズを過小評価してしまう。
  let estimatedBytes = Math.floor((data.length * 3) / 4);
  if (data.length % 4 === 0) {
    if (data.endsWith('==')) estimatedBytes -= 2;
    else if (data.endsWith('=')) estimatedBytes -= 1;
  }
  if (estimatedBytes > CHANNEL_IMAGE_MAX_UPLOAD_BYTES) {
    return { skip: oversizedReason };
  }
  const bytes = Buffer.from(data, 'base64');
  if (bytes.byteLength === 0) {
    return { skip: 'empty once base64-decoded' };
  }
  return { bytes };
}

/**
 * Structural match for the daemon SDK's definite prompt-admission
 * rejections: `DaemonHttpError` from the admission request itself, or
 * `DaemonPendingPromptLimitError` raised before any request. channels/base
 * keeps no dependency on the SDK, so match by shape; post-admission turn
 * errors carry `_daemonTurnError` and must NOT match — by then the daemon
 * may already have resolved the uploaded attachments.
 *
 * 日本語
 * デーモン SDK の「プロンプト受け付けの確定的な拒否」に構造で一致させる: 受け付けリクエスト自体が返した
 * `DaemonHttpError`、またはリクエスト前に投げられる `DaemonPendingPromptLimitError`。channels/base は
 * SDK に依存しないので形（name 等のプロパティ）で照合する。受け付け後のターンエラーは
 * `_daemonTurnError` を持ち、一致してはならない — その時点ではデーモンがアップロード済みの添付を
 * 既に解決（使用）している可能性があるため。
 * 【補足】true のとき prompt() はアップロード済み添付をロールバック（削除）する。
 */
function isDefinitePromptAdmissionRejection(error: unknown): boolean {
  if (!isRecord(error)) {
    return false;
  }
  if (error['name'] === 'DaemonPendingPromptLimitError') {
    return true;
  }
  return (
    error['name'] === 'DaemonHttpError' &&
    typeof error['status'] === 'number' &&
    error['_daemonTurnError'] !== true
  );
}

// 【補足】session_update イベントの data から ACP の update オブジェクトを取り出す。
function getSessionUpdate(data: unknown): Record<string, unknown> | undefined {
  if (!isRecord(data) || !isRecord(data['update'])) {
    return undefined;
  }
  return data['update'];
}

function isAvailableCommand(value: unknown): value is AvailableCommand {
  if (!isRecord(value) || typeof value['name'] !== 'string') return false;
  // altNames is optional; when present it MUST be a string[] (so the type guard is
  // honest). A malformed wire payload — e.g. `altNames: 5` — would otherwise survive
  // onto the command and throw at the downstream `altNames.some(...)` recognition
  // site in ChannelBase.matchAgentCommand.
  // altNames は省略可能だが、存在するなら string[] でなければならない（型ガードを正直に保つため）。
  // 不正な通信ペイロード — 例えば `altNames: 5` — がそのままコマンドに残ると、後段の
  // ChannelBase.matchAgentCommand での `altNames.some(...)` の認識箇所で例外になってしまう。
  const altNames = value['altNames'];
  return (
    altNames === undefined ||
    (Array.isArray(altNames) && altNames.every((n) => typeof n === 'string'))
  );
}

// 【補足】permission_request イベントの data が ACP の RequestPermissionRequest + requestId の形かを検証する。
function isPermissionRequestData(
  value: unknown,
): value is RequestPermissionRequest & { requestId: string } {
  if (
    !isRecord(value) ||
    typeof value['requestId'] !== 'string' ||
    !isRecord(value['toolCall']) ||
    typeof value['toolCall']['toolCallId'] !== 'string' ||
    typeof value['toolCall']['kind'] !== 'string' ||
    !Array.isArray(value['options'])
  ) {
    return false;
  }
  return value['options'].every(
    (option) => isRecord(option) && typeof option['optionId'] === 'string',
  );
}

// 【補足】権限要求の解決結果: キャンセル、またはユーザーが選んだ選択肢（optionId）。
type DaemonPermissionOutcome =
  | { outcome: 'cancelled' }
  | { outcome: 'selected'; optionId: string };

function parsePermissionOutcome(
  value: unknown,
): DaemonPermissionOutcome | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (value['outcome'] === 'cancelled') {
    return { outcome: 'cancelled' };
  }
  if (
    value['outcome'] === 'selected' &&
    typeof value['optionId'] === 'string'
  ) {
    return { outcome: 'selected', optionId: value['optionId'] };
  }
  return undefined;
}

// 【補足】プロトコルエラー報告用に、詳細情報から ID 類の文字列フィールドだけを抜き出す。
// ペイロード全体（プロンプト本文やツール入力を含み得る）をログやエラーに載せないための要約。
function summarizeProtocolDetails(details: unknown): unknown {
  if (!isRecord(details)) {
    return { type: typeof details };
  }
  const summary: Record<string, unknown> = {};
  for (const key of [
    'requestId',
    'sessionId',
    'sessionUpdate',
    'modelId',
    'requestedModelId',
    'toolCallId',
    'kind',
  ]) {
    const value = details[key];
    if (typeof value === 'string') {
      summary[key] = value;
    }
  }
  return summary;
}

// 【補足】デーモン版ブリッジ本体。EventEmitter を継承し（extends）、ChannelAgentBridge を実装する（implements）。
// 状態はほぼすべて「セッション ID → 値」の Map で持つ。主なフィールド:
//   - sessions: 結び付いているセッションクライアント
//   - sessionBindingTokens: セッションを結び付けた呼び出し元の識別子。discardSession() で
//     「自分が結び付けたものだけを外す」判定に使う（object の同一性で比較）
//   - eventControllers: セッションごとのイベント購読を止めるための AbortController
//   - requestToSession / respondedRequestToSession: 権限要求 ID → セッション（未応答 / 応答済み）
//   - activePrompts / activePromptControllers: 実行中プロンプトの有無と、中断用コントローラー
//   - taskOutputs: per_task 出力モードで集めるバックグラウンドタスクの最終出力
//   - turnBarriers: turn_complete を待つための Promise の resolve 関数
//   - lifecycleGeneration: stop() で増える世代番号。セッション作成中に停止されたら作成結果を捨てる
export class DaemonChannelBridge
  extends EventEmitter
  implements ChannelAgentBridge
{
  private readonly options: DaemonChannelBridgeOptions;
  private readonly sessions = new Map<string, DaemonChannelSessionClient>();
  private readonly sessionBindingTokens = new Map<string, object | undefined>();
  private readonly eventControllers = new Map<string, AbortController>();
  private readonly requestToSession = new Map<string, string>();
  private readonly respondedRequestToSession = new Map<string, string>();
  private readonly activePrompts = new Set<string>();
  private readonly taskOutputs = new Map<
    string,
    { text?: string; turnId?: string; partial?: boolean }
  >();
  private readonly activePromptControllers = new Map<
    string,
    Set<AbortController>
  >();
  private readonly availableCommandsBySession = new Map<
    string,
    AvailableCommand[]
  >();
  private readonly toolCallKindsBySession = new Map<
    string,
    Map<string, string>
  >();
  private readonly turnBarriers = new Map<string, () => void>();
  private readonly channelLoopToolHandlers: ChannelLoopToolHandler[] = [];
  private readonly channelTools: ChannelToolDefinition[] = [];
  /** Channel instance that owns each session, for adapter-tool scoping. （各セッションを所有するチャネルインスタンス。アダプターツールの公開範囲の決定に使う） */
  private readonly sessionOwners = new Map<string, string>();
  private readonly channelLoopDisabledSessions = new Set<string>();
  private readonly registeredChannelLoopMcpSessions = new Set<string>();
  private readonly channelLoopMcpOperations = new Map<string, Promise<void>>();
  private channelLoopMcpServer: ChannelLoopMcpServer | undefined;
  private connected = false;
  private lifecycleGeneration = 0;
  private latestAvailableCommandsSessionId: string | undefined;
  private lastError: unknown;
  readonly deleteSessionData?: (sessionId: string) => Promise<void>;

  constructor(options: DaemonChannelBridgeOptions) {
    super();
    this.options = options;
    // 【補足】セッションデータ削除が渡されていれば、削除後にブリッジ内の結び付けも外すラッパーとして公開する。
    // 'error' リスナーを必ず登録するのは、Node の EventEmitter はリスナー無しで 'error' を emit すると
    // 例外を投げてプロセスを落とすため。ここでは最後のエラーを記録するだけにする。
    const deleteSessionData = options.deleteSessionData;
    if (deleteSessionData) {
      this.deleteSessionData = async (sessionId) => {
        await deleteSessionData(sessionId);
        this.removeSessionBinding(sessionId);
      };
    }
    this.on('error', (error) => {
      this.lastError = error;
    });
  }

  // 【補足】直近に available_commands_update を受けたセッションのスラッシュコマンド一覧
  // （セッション指定のない旧 API 向け）。セッション別は getAvailableCommands() を使う。
  get availableCommands(): AvailableCommand[] {
    if (this.latestAvailableCommandsSessionId) {
      return (
        this.availableCommandsBySession.get(
          this.latestAvailableCommandsSessionId,
        ) ?? []
      );
    }
    return Array.from(this.availableCommandsBySession.values()).at(-1) ?? [];
  }

  get lastDaemonError(): unknown {
    return this.lastError;
  }

  getAvailableCommands(sessionId: string): AvailableCommand[] {
    return this.availableCommandsBySession.get(sessionId) ?? [];
  }

  listSessions(): BridgeSessionInfo[] {
    const result: BridgeSessionInfo[] = [];
    for (const session of this.sessions.values()) {
      result.push({
        sessionId: session.sessionId,
        workspaceCwd: session.workspaceCwd,
        hasActivePrompt: this.activePrompts.has(session.sessionId),
        ...(session.worktree ? { worktree: { ...session.worktree } } : {}),
        ...(session.worktreeState
          ? { worktreeState: session.worktreeState }
          : {}),
      });
    }
    return result;
  }

  // 【補足】デーモン版では接続処理は無く、フラグを立てるだけ（実際の通信はセッション単位で行う）。
  async start(): Promise<void> {
    this.connected = true;
  }

  // 【補足】新しいセッションを作成して結び付ける。流れ:
  //   1. worktree 要求があるのにデーモンが永続化非対応なら即エラー
  //   2. sessionFactory でデーモンにセッションを作らせる（await 中に stop() されたら rejectStaleSession で破棄）
  //   3. attachSession でイベント購読を開始し、所有チャネル（sourceId）を記録
  //   4. チャネル用 MCP ツールの登録を調整。ループ無効のセッションは登録完了を待たない（void）
  // newSession/loadSession/resetWorktreeSession は ChannelBase / SessionRouter から呼ばれる。
  async newSession(
    cwd: string,
    options?: ChannelAgentBridgeSessionOptions,
    bindingToken?: object,
  ): Promise<string> {
    if (options?.worktree && !this.options.sessionWorktreePersistence) {
      throw new Error(
        'The daemon does not support durable Channel worktree sessions.',
      );
    }
    const lifecycleGeneration = this.lifecycleGeneration;
    const session = await this.options.sessionFactory({
      workspaceCwd: cwd || this.options.cwd,
      modelServiceId: this.options.modelServiceId,
      sessionScope: this.options.sessionScope ?? 'thread',
      ...(options?.approvalMode ? { approvalMode: options.approvalMode } : {}),
      ...(options?.sourceId ? { sourceId: options.sourceId } : {}),
      ...(options?.worktree ? { worktree: options.worktree } : {}),
    });
    if (lifecycleGeneration !== this.lifecycleGeneration) {
      await this.rejectStaleSession(session);
    }
    this.attachSession(session, bindingToken);
    if (options?.sourceId) {
      this.sessionOwners.set(session.sessionId, options.sourceId);
    }
    if (options?.enableChannelLoops === false) {
      this.channelLoopDisabledSessions.add(session.sessionId);
      void this.reconcileChannelLoopMcpForSession(session.sessionId);
    } else {
      await this.reconcileChannelLoopMcpForSession(session.sessionId);
    }
    return session.sessionId;
  }

  // 【補足】既存セッションを読み込む（デーモン再起動後の再接続など）。デーモンが別 ID のセッションを
  // 返した場合は、それを解放してエラーにする（取り違えたセッションに会話を流さないため）。
  async loadSession(
    sessionId: string,
    cwd: string,
    options?: ChannelAgentBridgeSessionOptions,
    bindingToken?: object,
  ): Promise<string> {
    const lifecycleGeneration = this.lifecycleGeneration;
    const session = await this.options.sessionFactory({
      workspaceCwd: cwd || this.options.cwd,
      modelServiceId: this.options.modelServiceId,
      sessionId,
      sessionScope: this.options.sessionScope ?? 'thread',
      ...(options?.approvalMode ? { approvalMode: options.approvalMode } : {}),
      ...(options?.sourceId ? { sourceId: options.sourceId } : {}),
    });
    if (lifecycleGeneration !== this.lifecycleGeneration) {
      await this.rejectStaleSession(session);
    }
    if (session.sessionId !== sessionId) {
      void this.releaseSessionClient(session).catch((error: unknown) => {
        this.lastError = error;
      });
      throw new Error(
        `Daemon returned session ${session.sessionId} while loading ${sessionId}`,
      );
    }
    this.attachSession(session, bindingToken);
    if (options?.sourceId) {
      this.sessionOwners.set(session.sessionId, options.sourceId);
    }
    if (options?.enableChannelLoops === false) {
      this.channelLoopDisabledSessions.add(session.sessionId);
      void this.reconcileChannelLoopMcpForSession(session.sessionId);
    } else {
      await this.reconcileChannelLoopMcpForSession(session.sessionId);
    }
    return session.sessionId;
  }

  /**
   * Transfer a worktree session's checkout ownership to a fresh replacement
   * session (daemon `session_worktree_reset_v1`). The returned id is the
   * replacement's; the superseded session's clients stay bound to it (and
   * are forgotten by the caller). Gated on the capability flag so a daemon
   * without reset support fails before any session is created.
   *
   * 日本語
   * worktree セッションのチェックアウト所有権を、新しい置き換えセッションに移す
   * （デーモンの `session_worktree_reset_v1`）。返す ID は置き換え側のもの。置き換えられたセッションの
   * クライアントはそのセッションに結び付いたまま残る（呼び出し側がそれを忘れる）。機能フラグで
   * 判定するので、リセット非対応のデーモンではセッションを作る前に失敗する。
   */
  async resetWorktreeSession(
    sessionId: string,
    cwd: string,
    options?: ChannelAgentBridgeSessionOptions,
    bindingToken?: object,
  ): Promise<string> {
    if (!this.options.sessionWorktreeReset) {
      throw new Error(
        'The daemon does not support worktree reset for Channel tasks.',
      );
    }
    const lifecycleGeneration = this.lifecycleGeneration;
    const session = await this.options.sessionFactory({
      workspaceCwd: cwd || this.options.cwd,
      modelServiceId: this.options.modelServiceId,
      sessionScope: this.options.sessionScope ?? 'thread',
      ...(options?.approvalMode ? { approvalMode: options.approvalMode } : {}),
      ...(options?.sourceId ? { sourceId: options.sourceId } : {}),
      worktreeReset: { sessionId },
    });
    if (lifecycleGeneration !== this.lifecycleGeneration) {
      await this.rejectStaleSession(session);
    }
    this.attachSession(session, bindingToken);
    if (options?.sourceId) {
      this.sessionOwners.set(session.sessionId, options.sourceId);
    }
    if (options?.enableChannelLoops === false) {
      this.channelLoopDisabledSessions.add(session.sessionId);
      void this.reconcileChannelLoopMcpForSession(session.sessionId);
    } else {
      await this.reconcileChannelLoopMcpForSession(session.sessionId);
    }
    return session.sessionId;
  }

  // 【補足】channel_loop_* ツールの処理担当（ChannelBase ごとに 1 つ）を登録し、既存セッションにも
  // MCP サーバーの登録を反映する。複数チャネルが同じブリッジを共有するので配列で持つ。
  registerChannelLoopToolHandler(handler: ChannelLoopToolHandler): void {
    if (!this.channelLoopToolHandlers.includes(handler)) {
      this.channelLoopToolHandlers.push(handler);
    }
    this.ensureChannelToolServer();
    for (const sessionId of this.sessions.keys()) {
      if (this.needsChannelToolServer(sessionId)) {
        void this.reconcileChannelLoopMcpForSession(sessionId);
      }
    }
  }

  // 【補足】アダプター独自ツールを登録し、全セッションの MCP 登録状態を調整する。
  registerChannelTool(tool: ChannelToolDefinition): void {
    if (!this.addChannelTool(tool)) return;
    this.ensureChannelToolServer();
    for (const sessionId of this.sessions.keys()) {
      void this.reconcileChannelLoopMcpForSession(sessionId);
    }
  }

  /**
   * A session needs the client MCP server while it still exists and either
   * wants loops or has adapter tools to serve it (owned by its channel, or
   * ownerless). Another channel's owned tools are not this session's tools.
   *
   * 日本語
   * セッションがまだ存在し、かつループを使いたいか、そのセッションに提供すべきアダプターツール
   * （自チャネル所有、または所有者なし）がある場合に、クライアント MCP サーバーが必要になる。
   * 他チャネルが所有するツールはこのセッションのツールではない。
   */
  private needsChannelToolServer(sessionId: string): boolean {
    return (
      this.sessions.has(sessionId) &&
      (!this.channelLoopDisabledSessions.has(sessionId) ||
        this.channelToolsForSession(sessionId).length > 0)
    );
  }

  /**
   * Shared registration guard: one tool per name per owning channel, and never
   * a name the built-in channel_loop_* tools already own. Two instances of the
   * same channel type register the same names, so the owner scopes the entry
   * instead of the second registration being dropped.
   *
   * 日本語
   * 共通の登録ガード: 所有チャネルごとに 1 つの名前につき 1 ツール。組み込みの channel_loop_* ツールが
   * 持つ名前は決して使わせない。同じ種類のチャネルの 2 インスタンスは同じ名前を登録するので、
   * 2 つ目の登録を捨てるのではなく、所有者でエントリの範囲を分ける。
   */
  private addChannelTool(tool: ChannelToolDefinition): boolean {
    if (
      CHANNEL_LOOP_MCP_TOOLS.some((loopTool) => loopTool.name === tool.name)
    ) {
      process.stderr.write(
        `[DaemonChannelBridge] Channel tool "${sanitizeLogText(tool.name, 64)}" ignored: name is reserved for the built-in channel loop tools\n`,
      );
      return false;
    }
    if (
      this.channelTools.some(
        (existing) =>
          existing.name === tool.name && existing.owner === tool.owner,
      )
    ) {
      process.stderr.write(
        `[DaemonChannelBridge] Channel tool "${sanitizeLogText(tool.name, 64)}" ignored: already registered for owner "${sanitizeLogText(tool.owner ?? '', 64)}"\n`,
      );
      return false;
    }
    this.channelTools.push(tool);
    return true;
  }

  private channelToolsForSession(sessionId: string): ChannelToolDefinition[] {
    return selectChannelToolsForSession(
      this.channelTools,
      this.sessionOwners.get(sessionId),
    );
  }

  // 【補足】ChannelLoopMcpServer を初回だけ生成する（`??=` は左辺が null/undefined のときだけ代入する演算子）。
  // ツール呼び出しは、セッションに対応する ChannelLoopToolHandler に委譲する。
  private ensureChannelToolServer(): ChannelLoopMcpServer {
    return (this.channelLoopMcpServer ??= new ChannelLoopMcpServer(
      {
        create: (sessionId, input) =>
          this.resolveChannelLoopToolHandler(sessionId).create(
            sessionId,
            input,
          ),
        list: (sessionId) =>
          this.resolveChannelLoopToolHandler(sessionId).list(sessionId),
        cancel: (sessionId, id) =>
          this.resolveChannelLoopToolHandler(sessionId).cancel(sessionId, id),
      },
      {
        extraTools: (sessionId) => this.channelToolsForSession(sessionId),
        loopToolsEnabled: (sessionId) =>
          this.channelLoopToolHandlers.length > 0 &&
          !this.channelLoopDisabledSessions.has(sessionId),
      },
    ));
  }

  // 【補足】セッションにプロンプトを 1 回送り、エージェントの最終応答テキストを返す（ChannelBase から呼ばれる中核処理）。
  // 流れ:
  //   1. 同じセッションで実行中なら拒否（1 セッション 1 プロンプト）。中断用 AbortController を登録
  //   2. 自分自身の EventEmitter イベント（textChunk など）を購読し、このセッションの応答断片を集める
  //   3. 画像を添付: デーモンが対応していれば並列アップロード、非対応ならインライン（base64）で同梱
  //   4. _meta（チャネル由来であることの印、出力モード、認可トークン、表示用テキスト）を付けて session.prompt()
  //   5. turn_complete（turnBarrier）か 1 tick のどちらか早い方を待ってから、集めたテキストを組み立てて返す
  //   6. finally でリスナー解除・状態の後片付け。受け付けられなかった場合はアップロード済み添付を削除
  // 応答テキストの優先順位: per_task のタスク出力 → 通常のテキスト断片 → スラッシュコマンド出力。
  // ターン通知（turnNotice）があれば先頭に付ける。
  async prompt(
    sessionId: string,
    text: string,
    options?: ChannelAgentBridgePromptOptions,
  ): Promise<string> {
    const session = this.ensureSession(sessionId);
    if (this.activePrompts.has(sessionId)) {
      throw new Error(
        `Prompt already in flight for daemon session ${sessionId}`,
      );
    }
    this.activePrompts.add(sessionId);
    const taskOutput:
      | { text?: string; turnId?: string; partial?: boolean }
      | undefined = options?.outputMode === 'per_task' ? {} : undefined;
    if (taskOutput) this.taskOutputs.set(sessionId, taskOutput);

    const controller = new AbortController();
    let controllers = this.activePromptControllers.get(sessionId);
    if (!controllers) {
      controllers = new Set();
      this.activePromptControllers.set(sessionId, controllers);
    }
    controllers.add(controller);

    const chunks: string[] = [];
    let slashCommandOutput = '';
    // A turn notice rides the reply, so it keeps its own buffer that response
    // boundaries never clear.
    // ターン通知は返信に同乗するため、応答境界（responseBoundary）でクリアされない専用のバッファを持つ。
    let turnNotice = '';
    const onChunk = (sid: string, chunk: string) => {
      if (sid === sessionId) {
        chunks.push(chunk);
      }
    };
    const onSlashCommandOutput = (sid: string, chunk: string) => {
      if (sid === sessionId) {
        slashCommandOutput = chunk;
      }
    };
    const onTurnNotice = (sid: string, notice: string) => {
      if (sid === sessionId) {
        turnNotice = notice;
      }
    };
    // 【補足】responseBoundary（ツール呼び出しや計画の開始）で、それまでの断片を捨てる。
    // 最終応答だけを返すため、ツール呼び出し前の「考え中」の文章はチャットに送らない。
    const clearChunks = (sid: string) => {
      if (sid === sessionId) {
        chunks.length = 0;
        slashCommandOutput = '';
      }
    };
    const onSessionDied = (info: { sessionId: string }) => {
      if (info.sessionId === sessionId) {
        controller.abort();
      }
    };
    this.on('textChunk', onChunk);
    this.on('slashCommandOutput', onSlashCommandOutput);
    this.on('turnNotice', onTurnNotice);
    this.on('responseBoundary', clearChunks);
    this.on('sessionDied', onSessionDied);
    const turnBarrier = this.createTurnBarrier(sessionId);
    const uploadedAttachmentIds: string[] = [];
    let rollbackUploadedAttachments = false;
    const uploadAttachment = session.uploadAttachment?.bind(session);
    const removeAttachment = session.removeAttachment?.bind(session);

    try {
      const prompt: Array<Record<string, unknown>> = [];
      const images = resolvePromptImages(options);
      if (
        this.options.sessionAttachments &&
        uploadAttachment &&
        removeAttachment
      ) {
        try {
          // Fan the uploads out like the browser attachment path: names are
          // index-disambiguated and prompt order comes from the array order,
          // so nothing serializes the uploads themselves.
          // ブラウザの添付経路と同じくアップロードを並列に行う: 名前はインデックスで区別し、プロンプト内の
          // 順序は配列の順序で決まるので、アップロード自体を直列化する必要はない。
          // 【補足】Promise.allSettled は全 Promise の成否を待つ（Promise.all と違い 1 つの失敗で即終了しない）。
          // 全部終わってから最初の失敗を投げることで、成功済みのアップロード ID を漏れなくロールバック対象にできる。
          const uploads = await Promise.allSettled(
            images.map(async (image, index) => {
              const name = channelImageName(image.mimeType, index);
              if (!name) {
                // One unrecognized subtype must not fail the whole turn;
                // degrade by omission.
                // 認識できないサブタイプが 1 つあってもターン全体を失敗させてはならない。省略して縮退する。
                process.stderr.write(
                  `[DaemonChannelBridge] skipped channel image with unsupported MIME type ${sanitizeLogText(image.mimeType, 128)} for session ${sanitizeLogText(sessionId, 128)}\n`,
                );
                return undefined;
              }
              const decoded = decodeChannelImage(
                image.data,
                'above the daemon attachment size limit',
              );
              if ('skip' in decoded) {
                process.stderr.write(
                  `[DaemonChannelBridge] skipped channel image ${decoded.skip} ${sanitizeLogText(image.mimeType, 128)} for session ${sanitizeLogText(sessionId, 128)}\n`,
                );
                return undefined;
              }
              const attachment = await uploadAttachment(
                new Blob([decoded.bytes], {
                  type: image.mimeType,
                }),
                name,
                image.mimeType,
                controller.signal,
              );
              const attachmentId = getString(attachment['attachmentId']);
              if (attachmentId) uploadedAttachmentIds.push(attachmentId);
              return attachment;
            }),
          );
          const failure = uploads.find(
            (upload): upload is PromiseRejectedResult =>
              upload.status === 'rejected',
          );
          if (failure) {
            throw failure.reason;
          }
          for (const upload of uploads) {
            if (upload.status === 'fulfilled' && upload.value) {
              prompt.push(upload.value);
            }
          }
        } catch (error) {
          rollbackUploadedAttachments = true;
          throw error;
        }
      } else {
        // Daemons without `session_attachments` take images inline.
        // `session_attachments` 非対応のデーモンには画像をインラインで渡す。
        let inlineBase64Bytes = 0;
        for (const image of images) {
          const decoded = decodeChannelImage(
            image.data,
            'above the inline image budget',
          );
          if ('skip' in decoded) {
            process.stderr.write(
              `[DaemonChannelBridge] skipped channel image ${decoded.skip} ${sanitizeLogText(image.mimeType, 128)} for session ${sanitizeLogText(sessionId, 128)}\n`,
            );
            continue;
          }
          if (
            inlineBase64Bytes + image.data.length >
            CHANNEL_IMAGE_INLINE_MAX_BASE64_BYTES
          ) {
            process.stderr.write(
              `[DaemonChannelBridge] skipped channel image to keep the inline prompt under the daemon body limit ${sanitizeLogText(image.mimeType, 128)} for session ${sanitizeLogText(sessionId, 128)}\n`,
            );
            continue;
          }
          inlineBase64Bytes += image.data.length;
          prompt.push({
            type: 'image',
            data: image.data,
            mimeType: image.mimeType,
          });
        }
      }
      prompt.push({ type: 'text', text });
      if (controller.signal.aborted) {
        rollbackUploadedAttachments = true;
        controller.signal.throwIfAborted();
      }
      // Always presented: the daemon validates it for the channel-turn
      // classification as well as the display projection, and channel
      // prompts without display text still need the classification.
      // 常に提示する: デーモンはこれを表示用の投影だけでなく「チャネルのターンか」の分類にも検証に使い、
      // 表示用テキストの無いチャネルプロンプトでも分類は必要なため。
      const promptAuthorization = this.options.promptAuthorization;

      // Aborted after the uploads settled but before admission: the SDK
      // rejects an already-aborted signal with a pre-request AbortError that
      // isDefinitePromptAdmissionRejection does not match, so the uploads
      // would leak. Non-admission is certain at this point; roll back.
      // アップロードが終わった後、受け付け前に中断された場合: SDK は中断済みのシグナルを、リクエスト前の
      // AbortError で拒否するが、isDefinitePromptAdmissionRejection はそれに一致しないので、アップロードが
      // 漏れてしまう。この時点では受け付けられていないことが確実なので、ロールバックする。
      if (controller.signal.aborted) {
        rollbackUploadedAttachments = true;
        throw controller.signal.reason;
      }

      let result: { stopReason?: string; [key: string]: unknown };
      try {
        result = await session.prompt(
          {
            prompt,
            _meta: {
              [CHANNEL_PROMPT_META_KEY]: true,
              ...(options?.workflowOrigin
                ? { [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: options.workflowOrigin }
                : {}),
              ...(options?.outputMode === 'per_task'
                ? { [CHANNEL_OUTPUT_MODE_META_KEY]: 'per_task' }
                : {}),
              ...(promptAuthorization
                ? {
                    [CHANNEL_PROMPT_AUTHORIZATION_META_KEY]:
                      promptAuthorization,
                  }
                : {}),
              ...(options?.displayText !== undefined
                ? {
                    [CHANNEL_PROMPT_DISPLAY_TEXT_META_KEY]: options.displayText,
                  }
                : {}),
            },
          },
          controller.signal,
        );
      } catch (error) {
        // Roll back only when the turn was never admitted; once admitted the
        // daemon may already have resolved the uploads.
        // ターンが受け付けられなかった場合だけロールバックする。受け付け後はデーモンが既にアップロードを
        // 解決（プロンプトに取り込み）している可能性がある。
        if (isDefinitePromptAdmissionRejection(error)) {
          rollbackUploadedAttachments = true;
        }
        throw error;
      }
      // Prefer turn_complete for deterministic chunk collection (SSE path).
      // Fall back to one event-loop tick for non-SSE prompt paths (blocking
      // HTTP, non-202 responses) where turn_complete never arrives.
      // テキスト断片を確定的に集めるため turn_complete を優先する（SSE 経路）。turn_complete が決して
      // 届かない SSE 以外のプロンプト経路（ブロッキング HTTP、202 以外の応答）では、イベントループ
      // 1 tick 分の待機にフォールバックする。
      await Promise.race([
        turnBarrier,
        new Promise<void>((resolve) => setTimeout(resolve, 0)),
      ]);
      if (
        options?.outputMode === 'per_task' &&
        result.stopReason === 'cancelled'
      ) {
        throw new ChannelPromptCancelledError();
      }
      if (taskOutput) {
        options?.onTaskResult?.({ partial: taskOutput.partial === true });
      }
      const body = taskOutput?.text || chunks.join('') || slashCommandOutput;
      const textResult =
        turnNotice && body ? `${turnNotice}\n\n${body}` : turnNotice || body;
      // 【補足】`satisfies` は「この値が型に適合するか」をコンパイル時に検査しつつ、値の型推論は変えない演算子。
      this.emit('promptComplete', {
        sessionId,
        text: textResult,
        stopReason: result.stopReason,
      } satisfies DaemonPromptCompleteEvent);
      return textResult;
    } finally {
      // 【補足】成功・失敗どちらでも、リスナーと実行中状態を必ず片付ける（リスナーのリークや
      // 「実行中のまま」でセッションが使えなくなるのを防ぐ）。Map の値が自分のものか確認してから消すのは、
      // 並行して新しいプロンプトが登録した値を誤って消さないため。
      this.clearTurnBarrier(sessionId);
      this.off('textChunk', onChunk);
      this.off('slashCommandOutput', onSlashCommandOutput);
      this.off('turnNotice', onTurnNotice);
      this.off('responseBoundary', clearChunks);
      this.off('sessionDied', onSessionDied);
      this.activePrompts.delete(sessionId);
      if (this.taskOutputs.get(sessionId) === taskOutput) {
        this.taskOutputs.delete(sessionId);
      }
      controllers.delete(controller);
      if (
        controllers.size === 0 &&
        this.activePromptControllers.get(sessionId) === controllers
      ) {
        this.activePromptControllers.delete(sessionId);
      }
      if (rollbackUploadedAttachments && removeAttachment) {
        const removals = await Promise.allSettled(
          uploadedAttachmentIds.map((attachmentId) =>
            removeAttachment(attachmentId),
          ),
        );
        removals.forEach((removal, index) => {
          if (removal.status === 'rejected') {
            const reason =
              removal.reason instanceof Error
                ? removal.reason.message
                : String(removal.reason);
            process.stderr.write(
              `[DaemonChannelBridge] failed to remove channel image ${sanitizeLogText(uploadedAttachmentIds[index] ?? '', 128)} for session ${sanitizeLogText(sessionId, 128)} during rollback: ${sanitizeLogText(reason, 256)}\n`,
            );
          }
        });
      }
    }
  }

  // 【補足】/btw（本筋のターンを邪魔せずに横から質問する機能）をデーモンセッションに委譲する。
  async btw(
    sessionId: string,
    question: string,
    signal?: AbortSignal,
  ): Promise<ChannelBtwResult> {
    const session = this.ensureSession(sessionId);
    if (!session.btw) {
      throw new Error('BTW is not supported by this daemon session');
    }
    return session.btw(question, signal ? { signal } : undefined);
  }

  async shellCommand(
    sessionId: string,
    command: string,
    signal?: AbortSignal,
  ): Promise<{ exitCode: number | null; output: string; aborted: boolean }> {
    const session = this.ensureSession(sessionId);
    if (!session.shellCommand) {
      throw new Error('Shell command not supported by this session client');
    }
    return session.shellCommand(command, signal);
  }

  // 【補足】実行中のターンを取り消す。ターン待ちを解放し、ローカルのプロンプトを中断してからデーモンにも cancel を送る。
  async cancelSession(sessionId: string): Promise<void> {
    const session = this.ensureSession(sessionId);
    this.resolveTurnBarrier(sessionId);
    this.abortActivePrompts(sessionId);
    this.activePrompts.delete(sessionId);
    await session.cancel();
  }

  // 【補足】セッションとの結び付けを外してクライアントを解放する（デーモン上のセッション自体は残る）。
  // expectedBindingToken が指定され、現在の結び付けが別の呼び出し元のものなら何もしない
  // （古い所有者が、後から結び付け直した新しい所有者のセッションを外してしまう競合を防ぐ）。
  async discardSession(
    sessionId: string,
    expectedBindingToken?: object,
  ): Promise<void> {
    if (
      expectedBindingToken !== undefined &&
      this.sessionBindingTokens.get(sessionId) !== expectedBindingToken
    ) {
      return;
    }
    const session = this.removeSessionBinding(sessionId);
    if (!session) return;
    await this.releaseSessionClient(session);
  }

  private async releaseSessionClient(
    session: DaemonChannelSessionClient,
  ): Promise<void> {
    if (session.detach) {
      try {
        await session.detach();
        return;
      } catch {
        // Fall back to cancellation for clients that cannot detach cleanly.
        // きれいに切り離せないクライアントは、取り消し（cancel/interrupt）にフォールバックする。
      }
    }
    await (session.interrupt ? session.interrupt() : session.cancel());
  }

  async setSessionModel(
    sessionId: string,
    modelId: string,
  ): Promise<Record<string, unknown>> {
    return await this.ensureSession(sessionId).setModel(modelId);
  }

  // 【補足】チャネル上のユーザーが選んだ権限要求への回答をデーモンに中継する。
  // 要求 ID からセッションを引き、デーモンがセッション単位の投票ルートに対応していればそちらを使う。
  // 受理されたら「応答済み」として覚えておき、後で届く permission_resolved を正しく処理できるようにする。
  async respondToPermission(
    requestId: string,
    response: RequestPermissionResponse,
  ): Promise<boolean> {
    const sessionId = this.requestToSession.get(requestId);
    if (!sessionId) {
      return false;
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      this.requestToSession.delete(requestId);
      this.respondedRequestToSession.delete(requestId);
      return false;
    }
    try {
      const accepted =
        this.options.sessionPermissionVote &&
        typeof session.respondToSessionPermission === 'function'
          ? await session.respondToSessionPermission(requestId, response)
          : await session.respondToPermission(requestId, response);
      this.requestToSession.delete(requestId);
      if (accepted) {
        this.rememberRespondedPermissionRequest(requestId, sessionId);
      } else {
        this.respondedRequestToSession.delete(requestId);
      }
      return accepted;
    } catch (error) {
      this.requestToSession.delete(requestId);
      this.respondedRequestToSession.delete(requestId);
      throw error;
    }
  }

  // 【補足】ブリッジ停止。世代番号を進めて作成途中のセッションを無効にし、全セッションを中断・切り離す。
  stop(): void {
    this.lifecycleGeneration++;
    for (const sessionId of Array.from(this.sessions.keys())) {
      const session = this.sessions.get(sessionId);
      if (session) {
        void (session.interrupt ? session.interrupt() : session.cancel()).catch(
          (error: unknown) => {
            this.lastError = error;
          },
        );
      }
      this.dropSession(sessionId, 'bridge_stopped', false);
    }
    this.latestAvailableCommandsSessionId = undefined;
    this.connected = false;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  // 【補足】セッションクライアントを結び付け、イベント購読（pumpEvents）を開始する。同じ ID の古い
  // クライアントがあれば解放し、sessionDied（session_replaced）を通知して実行中プロンプトを終わらせる。
  private attachSession(
    session: DaemonChannelSessionClient,
    bindingToken?: object,
  ): void {
    const replacedSession = this.removeSessionBinding(session.sessionId, false);
    if (replacedSession) {
      void this.releaseSessionClient(replacedSession).catch(
        (error: unknown) => {
          this.lastError = error;
        },
      );
      this.emit('sessionDied', {
        sessionId: session.sessionId,
        reason: 'session_replaced',
      });
    }

    this.sessions.set(session.sessionId, session);
    this.sessionBindingTokens.set(session.sessionId, bindingToken);
    const controller = new AbortController();
    this.eventControllers.set(session.sessionId, controller);
    void this.pumpEvents(session, controller.signal);
  }

  // 【補足】作成中にブリッジが停止された場合の後始末。セッションを解放し、常に例外を投げる
  // （async 関数なので呼び出し側の await で reject として伝わる）。
  private async rejectStaleSession(
    session: DaemonChannelSessionClient,
  ): Promise<void> {
    void this.releaseSessionClient(session).catch((error: unknown) => {
      this.lastError = error;
    });
    throw new Error('Daemon channel bridge stopped during session creation');
  }

  private ensureSession(sessionId: string): DaemonChannelSessionClient {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`No daemon session bound for ${sessionId}`);
    }
    return session;
  }

  // 【補足】セッションのイベントストリームを読み続けるループ（attachSession から待たずに起動される）。
  // resume: true と lastEventId で、再接続時に取りこぼしたイベントから再開する。
  // ストリームが終わる/エラーになったら、まだ自分が現役の購読であればセッションを落とす（sessionDied）。
  // 置き換えや中断の後に届いたイベントは isCurrentPump() で無視する。
  private async pumpEvents(
    session: DaemonChannelSessionClient,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      for await (const event of session.events({
        signal,
        lastEventId: session.lastEventId,
        resume: true,
      })) {
        if (!this.isCurrentPump(session, signal)) {
          return;
        }
        this.handleEvent(session, event);
      }
      if (!signal.aborted && this.isCurrentPump(session, signal)) {
        this.dropSession(session.sessionId, 'stream_ended');
      }
    } catch (error) {
      if (!signal.aborted && this.isCurrentPump(session, signal)) {
        this.emit('error', error);
        this.dropSession(
          session.sessionId,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  private isCurrentPump(
    session: DaemonChannelSessionClient,
    signal: AbortSignal,
  ): boolean {
    return (
      this.sessions.get(session.sessionId) === session &&
      this.eventControllers.get(session.sessionId)?.signal === signal
    );
  }

  // 【補足】デーモンのイベント種別ごとに処理を振り分ける。
  //   session_update → 応答テキスト・ツール呼び出し等 / permission_* → 権限要求 / model_* → モデル切替結果
  //   session_died・client_evicted・stream_error → セッションを落とす / turn_complete・turn_error → ターン待ちを解放
  // turn_complete でも backgroundTurn（バックグラウンドタスクのターン）はフォアグラウンドの待ちを解放しない。
  private handleEvent(
    session: DaemonChannelSessionClient,
    event: DaemonChannelEvent,
  ): void {
    switch (event.type) {
      case 'session_update':
        if (
          isRecord(event.data) &&
          typeof event.data['sessionId'] === 'string' &&
          event.data['sessionId'] !== session.sessionId
        ) {
          break;
        }
        this.handleSessionUpdate(session.sessionId, event.data);
        break;
      case 'permission_request':
        this.handlePermissionRequest(session.sessionId, event.data);
        break;
      case 'permission_resolved':
        this.handlePermissionResolved(session.sessionId, event.data);
        break;
      case 'model_switched':
        this.handleModelSwitched(session.sessionId, event.data);
        break;
      case 'model_switch_failed':
        this.handleModelSwitchFailed(session.sessionId, event.data);
        break;
      case 'session_died':
        this.handleSessionDied(session.sessionId, event.data);
        break;
      case 'client_evicted':
        this.dropSession(
          session.sessionId,
          this.getStringField(event.data, 'reason', 'client_evicted'),
        );
        break;
      case 'stream_error':
        this.dropSession(
          session.sessionId,
          this.getStringField(event.data, 'error', 'stream_error'),
        );
        break;
      case 'turn_complete':
        if (isRecord(event.data) && event.data['backgroundTurn']) break;
        this.resolveTurnBarrier(session.sessionId);
        break;
      case 'turn_error':
        this.emitProtocolError(
          `Daemon turn error for session ${session.sessionId}`,
          event.data,
        );
        this.resolveTurnBarrier(session.sessionId);
        break;
      default:
        break;
    }
  }

  // 【補足】ACP の session_update を解釈して、ブリッジのイベントに変換する中心処理。
  // - agent_message_chunk: 応答テキスト。サブエージェント内（parentToolCallId あり）は無視。
  //   qwenDiscreteMessage（独立したメッセージ）は、バックグラウンドタスクの応答・視覚ブリッジの通知などを個別に扱う
  // - agent_thought_chunk: 思考過程 → thoughtChunk
  // - tool_call / tool_call_update: ツール呼び出し → toolCall（実行開始時は responseBoundary も）
  // - plan: 計画の更新 → responseBoundary
  // - available_commands_update: 利用可能なスラッシュコマンド一覧を保存
  // 最後に、すべての update を生のまま sessionUpdate として通知する。
  private handleSessionUpdate(sessionId: string, data: unknown): void {
    const update = getSessionUpdate(data);
    if (!update) {
      this.emitProtocolError('Malformed daemon session_update event', data);
      return;
    }

    const type = getString(update['sessionUpdate']);
    switch (type) {
      case 'agent_message_chunk': {
        const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
        if (typeof meta?.['parentToolCallId'] === 'string') {
          break;
        }
        const text = getTextContent(update['content']);
        if (meta?.['qwenDiscreteMessage'] === true) {
          if (
            meta['source'] === 'background_notification_response' &&
            meta['rewritten'] !== true &&
            meta[CHANNEL_TASK_OUTPUT_META_KEY] === true
          ) {
            const taskOutput = this.taskOutputs.get(sessionId);
            if (taskOutput) {
              const context = parseBackgroundResponseContext(
                meta['backgroundTask'],
              );
              if (text?.trim()) {
                taskOutput.text = text;
                taskOutput.turnId = context?.turnId;
                taskOutput.partial = context?.partial === true;
              } else if (
                context?.turnComplete &&
                context.turnId !== undefined &&
                context.turnId === taskOutput.turnId
              ) {
                taskOutput.partial = context.partial === true;
              }
            }
            break;
          }
          if (
            meta['source'] === 'background_notification_response' &&
            meta['rewritten'] !== true &&
            meta[CHANNEL_TASK_OUTPUT_META_KEY] !== true
          ) {
            const context = parseBackgroundResponseContext(
              meta['backgroundTask'],
            );
            if (text || context?.turnComplete) {
              this.emit('backgroundResponse', sessionId, text ?? '', context);
            }
          } else if (meta['source'] === 'vision_bridge_notice' && text) {
            this.emit('textChunk', sessionId, text);
          }
          break;
        }
        if (text) {
          if (meta?.[CHANNEL_TURN_NOTICE_META_KEY] === true) {
            // Keep notices outside the text buffer cleared by tool boundaries.
            // 通知は、ツール境界でクリアされるテキストバッファの外に置く。
            this.emit('turnNotice', sessionId, text);
            break;
          }
          this.emit(
            meta?.['source'] === 'slash_command'
              ? 'slashCommandOutput'
              : 'textChunk',
            sessionId,
            text,
          );
        }
        break;
      }
      case 'agent_thought_chunk': {
        const text = getTextContent(update['content']);
        if (text) {
          this.emit('thoughtChunk', sessionId, text);
        }
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const lifecycleMeta = isRecord(update['_meta'])
          ? update['_meta']
          : undefined;
        if (
          lifecycleMeta?.['toolLifecycle'] !== undefined &&
          update['status'] === undefined &&
          update['content'] === undefined
        )
          break;
        const toolCallId = getString(update['toolCallId']);
        const explicitKind = getString(update['kind']);
        const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
        if (
          type === 'tool_call_update' &&
          meta?.[BACKGROUND_WORKFLOW_APPROVAL_META_KEY] === true
        ) {
          break;
        }
        if (
          !explicitKind &&
          toolCallId &&
          getString(update['status']) === 'in_progress' &&
          (meta?.['shellProgress'] !== undefined ||
            meta?.['subagentProgress'] === true)
        ) {
          // Silent-shell liveness heartbeat OR subagent progress update.
          // A kind-less in_progress frame carrying only the id, status, and
          // _meta.shellProgress stats OR _meta.subagentProgress. Drop without
          // flagging the session as malformed. Gate on kind-absent + in_progress
          // (matching the qwen-agent and web-shell normalizer guards) so a
          // kind-bearing or terminal frame — including the compacted parent
          // Agent slot, which inherits subagentProgress additively — still
          // reaches the normal flow below instead of being silently swallowed.
          //
          // 日本語
          // 出力の無いシェルの生存確認ハートビート、またはサブエージェントの進捗更新。
          // id・status・_meta.shellProgress の統計、または _meta.subagentProgress だけを持つ、kind 無しの
          // in_progress フレーム。セッションを不正扱いにせず破棄する。条件を「kind 無し + in_progress」に
          // 絞る（qwen-agent と web-shell の正規化処理のガードに合わせる）ことで、kind を持つフレームや
          // 終端フレーム — subagentProgress を追加的に引き継ぐ、圧縮された親 Agent スロットを含む — は
          // 黙って飲み込まれず、下の通常の流れに届く。
          break;
        }
        // Terminal frames from the daemon's transcript replay carry no kind by
        // construction; restore the kind remembered from the initial frame
        // (same contract as AcpBridge) before judging the frame malformed.
        // デーモンの記録再生（transcript replay）から来る終端フレームは、作りとして kind を持たない。
        // フレームを不正と判断する前に、最初のフレームで覚えておいた kind を復元する（AcpBridge と同じ取り決め）。
        let sessionKinds = this.toolCallKindsBySession.get(sessionId);
        const kind = explicitKind || sessionKinds?.get(toolCallId ?? '');
        if (!toolCallId || !kind) {
          this.emitProtocolError(`Malformed daemon ${type} event`, update);
          break;
        }
        if (type === 'tool_call' || explicitKind) {
          const kinds = sessionKinds ?? new Map<string, string>();
          kinds.set(toolCallId, kind);
          this.toolCallKindsBySession.set(sessionId, kinds);
          sessionKinds = kinds;
        }
        const event: ToolCallEvent = {
          sessionId,
          toolCallId,
          kind,
          title: getString(update['title']) ?? '',
          status: getString(update['status']) ?? 'pending',
          rawInput: isRecord(update['rawInput'])
            ? update['rawInput']
            : undefined,
        };
        if (event.status === 'pending' || event.status === 'in_progress') {
          this.emitResponseBoundary(sessionId);
        }
        this.emit('toolCall', event);
        if (event.status === 'completed' || event.status === 'failed') {
          sessionKinds?.delete(toolCallId);
          if (sessionKinds?.size === 0) {
            this.toolCallKindsBySession.delete(sessionId);
          }
        }
        break;
      }
      case 'plan': {
        this.emitResponseBoundary(sessionId);
        break;
      }
      case 'available_commands_update': {
        if (Array.isArray(update['availableCommands'])) {
          const commands = update['availableCommands']
            .filter(isAvailableCommand)
            .map((cmd) => {
              const altNames = readAvailableCommandAltNames(cmd);
              return altNames ? { ...cmd, altNames } : cmd;
            });
          this.availableCommandsBySession.set(sessionId, commands);
          this.latestAvailableCommandsSessionId = sessionId;
        } else {
          this.emitProtocolError(
            'Malformed daemon available_commands_update event',
            data,
          );
        }
        break;
      }
      default:
        break;
    }

    this.emit('sessionUpdate', data);
  }

  // 【補足】権限要求を受けたら要求 ID → セッションを記録し、permissionRequest を通知する
  // （ChannelBase がチャットにボタン等で承認を求める）。バックグラウンドワークフローの承認以外は
  // 応答境界も通知し、それまでの途中テキストを確定させない。
  private handlePermissionRequest(sessionId: string, data: unknown): void {
    if (!isPermissionRequestData(data)) {
      this.emitProtocolError('Malformed daemon permission_request event', data);
      return;
    }
    const requestId = data['requestId'];
    this.requestToSession.set(requestId, sessionId);
    if (data.toolCall._meta?.[BACKGROUND_WORKFLOW_APPROVAL_META_KEY] !== true) {
      this.emitResponseBoundary(sessionId);
    }
    this.emit('permissionRequest', {
      requestId,
      sessionId,
      request: data as unknown as RequestPermissionRequest,
    } satisfies DaemonPermissionRequestEvent);
  }

  // 【補足】応答済みの要求を記録し、上限を超えたら古いものから消す。Map は挿入順を保持するので、
  // keys().next() が最も古いキーになる（簡易的な FIFO キャッシュ）。
  private rememberRespondedPermissionRequest(
    requestId: string,
    sessionId: string,
  ): void {
    this.respondedRequestToSession.set(requestId, sessionId);
    while (
      this.respondedRequestToSession.size > MAX_RESPONDED_PERMISSION_REQUESTS
    ) {
      const oldestRequestId = this.respondedRequestToSession
        .keys()
        .next().value;
      if (oldestRequestId === undefined) {
        return;
      }
      this.respondedRequestToSession.delete(oldestRequestId);
    }
  }

  // 【補足】権限要求の解決通知を検証して permissionResolved を emit する。未知の要求、別セッションからの
  // 通知、不正な outcome はプロトコルエラーとして報告し無視する（他セッションの要求を勝手に解決させない）。
  private handlePermissionResolved(sessionId: string, data: unknown): void {
    if (!isRecord(data) || typeof data['requestId'] !== 'string') {
      this.emitProtocolError(
        'Malformed daemon permission_resolved event',
        data,
      );
      return;
    }
    const requestId = data['requestId'];
    const mappedSessionId =
      this.requestToSession.get(requestId) ??
      this.respondedRequestToSession.get(requestId);
    if (!mappedSessionId) {
      this.emitProtocolError(
        `Ignoring daemon permission_resolved for unknown request ${requestId}`,
        data,
      );
      return;
    }
    if (mappedSessionId !== sessionId) {
      this.requestToSession.delete(requestId);
      this.respondedRequestToSession.delete(requestId);
      this.emitProtocolError(
        `Ignoring daemon permission_resolved for request ${requestId} from non-owning session ${sessionId}`,
        data,
      );
      return;
    }
    const outcome = parsePermissionOutcome(data['outcome']);
    if (!outcome) {
      this.requestToSession.delete(requestId);
      this.respondedRequestToSession.delete(requestId);
      this.emitProtocolError(
        'Malformed daemon permission_resolved outcome',
        data,
      );
      return;
    }
    this.requestToSession.delete(requestId);
    this.respondedRequestToSession.delete(requestId);
    this.emit('permissionResolved', {
      requestId,
      outcome,
    } satisfies DaemonPermissionResolvedEvent);
  }

  private handleModelSwitched(sessionId: string, data: unknown): void {
    if (!isRecord(data) || typeof data['modelId'] !== 'string') {
      this.emitProtocolError('Malformed daemon model_switched event', data);
      return;
    }
    this.emit('modelSwitched', {
      sessionId,
      modelId: data['modelId'],
    });
  }

  private handleModelSwitchFailed(sessionId: string, data: unknown): void {
    if (!isRecord(data)) {
      this.emitProtocolError(
        'Malformed daemon model_switch_failed event',
        data,
      );
      return;
    }
    this.emit('modelSwitchFailed', {
      sessionId,
      requestedModelId: getString(data['requestedModelId']),
      error: getString(data['error']) ?? 'model_switch_failed',
    });
  }

  private handleSessionDied(sessionId: string, data: unknown): void {
    this.dropSession(
      sessionId,
      this.getStringField(data, 'reason', 'session_died'),
    );
  }

  // 【補足】セッションを結び付けから外し、必要ならクライアントを解放して sessionDied を通知する。
  // stop() からは releaseClient=false で呼ぶ（中断は stop() 側で既に送っているため）。
  private dropSession(
    sessionId: string,
    reason: string,
    releaseClient = true,
  ): void {
    const session = this.removeSessionBinding(sessionId);
    if (!session) return;
    if (releaseClient) {
      void this.releaseSessionClient(session).catch((error: unknown) => {
        this.lastError = error;
      });
    }
    this.emit('sessionDied', { sessionId, reason });
  }

  // 【補足】セッションに関するブリッジ内の状態をすべて消す（イベント購読の中断、実行中プロンプトの中断、
  // コマンド一覧・権限要求の対応表など）。unregisterChannelLoopMcp=false は attachSession での置き換え時で、
  // 直後に同じ ID で登録し直すので MCP 登録を外さない。
  private removeSessionBinding(
    sessionId: string,
    unregisterChannelLoopMcp = true,
  ): DaemonChannelSessionClient | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    this.resolveTurnBarrier(sessionId);
    this.eventControllers.get(sessionId)?.abort();
    this.eventControllers.delete(sessionId);
    this.sessions.delete(sessionId);
    this.sessionBindingTokens.delete(sessionId);
    this.sessionOwners.delete(sessionId);
    this.channelLoopDisabledSessions.delete(sessionId);
    this.abortActivePrompts(sessionId);
    this.activePrompts.delete(sessionId);
    this.availableCommandsBySession.delete(sessionId);
    this.toolCallKindsBySession.delete(sessionId);
    if (this.latestAvailableCommandsSessionId === sessionId) {
      this.latestAvailableCommandsSessionId = Array.from(
        this.availableCommandsBySession.keys(),
      ).at(-1);
    }
    for (const [requestId, mappedSessionId] of this.requestToSession) {
      if (mappedSessionId === sessionId) {
        this.requestToSession.delete(requestId);
      }
    }
    for (const [requestId, mappedSessionId] of this.respondedRequestToSession) {
      if (mappedSessionId === sessionId) {
        this.respondedRequestToSession.delete(requestId);
      }
    }
    if (unregisterChannelLoopMcp) {
      void this.reconcileChannelLoopMcpForSession(sessionId);
    }
    return session;
  }

  // 【補足】セッションのチャネル用 MCP サーバー登録を「あるべき状態」に合わせる（reconcile）。
  // - 同じセッションへの操作は channelLoopMcpOperations の Promise チェーンで直列化する
  // - 必要なら register、不要になっていれば unregister。register 中に不要になった場合も解除し直す
  // - エラーは lastError に記録するだけで投げない（呼び出し側の多くが void で待たないため）
  private reconcileChannelLoopMcpForSession(sessionId: string): Promise<void> {
    const previous =
      this.channelLoopMcpOperations.get(sessionId) ?? Promise.resolve();
    const operation = previous
      .catch(() => undefined)
      .then(async () => {
        const host = this.options.channelLoopMcpHost;
        const server = this.channelLoopMcpServer;
        const shouldRegister =
          host !== undefined &&
          server !== undefined &&
          this.needsChannelToolServer(sessionId);
        if (!shouldRegister) {
          if (host && this.registeredChannelLoopMcpSessions.has(sessionId)) {
            await host.unregister(sessionId);
            this.registeredChannelLoopMcpSessions.delete(sessionId);
          }
          return;
        }
        if (this.registeredChannelLoopMcpSessions.has(sessionId)) return;
        await host.register(sessionId, (message) =>
          server.handleMessage(message, { sessionId }),
        );
        this.registeredChannelLoopMcpSessions.add(sessionId);
        if (!this.needsChannelToolServer(sessionId)) {
          await host.unregister(sessionId);
          this.registeredChannelLoopMcpSessions.delete(sessionId);
        }
      })
      .catch((error: unknown) => {
        this.lastError = error;
      })
      .finally(() => {
        if (this.channelLoopMcpOperations.get(sessionId) === operation) {
          this.channelLoopMcpOperations.delete(sessionId);
        }
      });
    this.channelLoopMcpOperations.set(sessionId, operation);
    return operation;
  }

  // 【補足】セッションを担当するループツールハンドラーを選ぶ。canHandle(sessionId) が true のもの、
  // またはハンドラーが 1 つだけで canHandle を持たない場合はそれを使う。見つからなければエラー
  // （JSON-RPC のエラー応答としてエージェントに返る）。
  private resolveChannelLoopToolHandler(
    sessionId: string,
  ): ChannelLoopToolHandler {
    if (
      !this.sessions.has(sessionId) ||
      this.channelLoopDisabledSessions.has(sessionId)
    ) {
      throw new Error('Channel loop tools are unavailable for this session');
    }
    const handler = this.channelLoopToolHandlers.find(
      (candidate) =>
        candidate.canHandle?.(sessionId) === true ||
        (this.channelLoopToolHandlers.length === 1 && !candidate.canHandle),
    );
    if (handler) return handler;
    throw new Error(`No channel loop handler matched session ${sessionId}.`);
  }

  private getStringField(
    data: unknown,
    field: string,
    fallback: string,
  ): string {
    return isRecord(data) && typeof data[field] === 'string'
      ? (data[field] as string)
      : fallback;
  }

  private abortActivePrompts(sessionId: string): void {
    const promptControllers = this.activePromptControllers.get(sessionId);
    if (!promptControllers) {
      return;
    }
    for (const controller of promptControllers) {
      controller.abort();
    }
    this.activePromptControllers.delete(sessionId);
  }

  private emitResponseBoundary(sessionId: string): void {
    this.emit('responseBoundary', sessionId);
  }

  // 【補足】ターン完了待ちの仕組み。Promise の resolve 関数を Map に保存しておき、turn_complete などの
  // イベント受信時に resolveTurnBarrier() で外から解決する（Java の CompletableFuture.complete に近い）。
  private createTurnBarrier(sessionId: string): Promise<void> {
    return new Promise<void>((resolve) => {
      this.turnBarriers.set(sessionId, resolve);
    });
  }

  private resolveTurnBarrier(sessionId: string): void {
    const resolve = this.turnBarriers.get(sessionId);
    if (resolve) {
      this.turnBarriers.delete(sessionId);
      resolve();
    }
  }

  private clearTurnBarrier(sessionId: string): void {
    this.turnBarriers.delete(sessionId);
  }

  private emitProtocolError(message: string, details: unknown): void {
    const error = new Error(message) as Error & { details?: unknown };
    error.details = summarizeProtocolDetails(details);
    this.emit('error', error);
  }
}
