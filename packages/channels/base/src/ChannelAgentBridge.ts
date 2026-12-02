// 【補足】このファイルの役割: チャネル（Feishu / QQ / Telegram 等のチャットアダプター）と
// エージェント実行系をつなぐ「ブリッジ」の共通契約（インターフェース・イベント型・メタデータキー定数）を定義する。
// 実装は 2 系統ある:
//   - packages/channels/base/src/AcpBridge.ts … `qwen --acp` 子プロセスを直接 spawn して ACP で話す単独モード
//   - packages/channels/base/src/DaemonChannelBridge.ts … qwen serve デーモン経由で話すデーモンモード
// 呼び出し側は packages/channels/base/src/ChannelBase.ts（各チャネルの基底クラス）で、
// この ChannelAgentBridge インターフェースだけに依存するため、どちらの実装でも同じように動く。
// ここの文字列定数（`_meta` のキーや拡張メソッド名）は子プロセス／デーモン側と一致している必要があるワイヤー契約である。
import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import type { SessionTarget } from './types.js';

// 【補足】ACP の prompt リクエストの `_meta` に載せる、トランスクリプト表示用テキストのキー。
// モデルに渡す `text` に隠しコンテキストが含まれる場合でも、画面にはユーザーが書いた文だけを出すために使う。
export const CHANNEL_PROMPT_DISPLAY_TEXT_META_KEY =
  'qwen.daemon.promptDisplayText';
export const CHANNEL_PROMPT_AUTHORIZATION_META_KEY =
  'qwen.daemon.channelPromptAuthorization';
// Channel-turn classification marker. Trusted-parent metadata: the daemon
// strips it from untrusted callers and honors it only when an authenticated
// channel worker (or a private-parent channel bridge) set it.
//
// 日本語
// チャネル経由のターンであることを示す分類マーカー。信頼された親（trusted parent）だけが付けられるメタデータで、
// デーモンは信頼されない呼び出し元からはこれを取り除き、認証済みのチャネルワーカー
// （またはプライベート親ケイパビリティを持つチャネルブリッジ）が付けた場合にのみ有効とする。
export const CHANNEL_PROMPT_META_KEY = 'qwen.channel.prompt';
export const CHANNEL_WORKFLOW_ORIGIN_META_KEY = 'qwen.channel.workflowOrigin';
export const CHANNEL_OUTPUT_MODE_META_KEY = 'qwen.channel.outputMode';
// Marks a slash-command notice that must ride the turn's reply: a response
// boundary clears the chunk collection, so the notice needs its own slot and
// the producer and both bridges have to agree on the key.
//
// 日本語
// そのターンの返信に必ず添える必要があるスラッシュコマンドの通知（notice）を示すマーカー。
// レスポンス境界（response boundary）が来るとテキストチャンクの収集バッファはクリアされるため、
// 通知には専用の格納場所が必要で、生成側と両ブリッジ（AcpBridge / DaemonChannelBridge）がこのキーで合意していなければならない。
export const CHANNEL_TURN_NOTICE_META_KEY = 'turnNotice';
export const CHANNEL_TASK_RESULT_META_KEY = 'qwen.channel.taskResult';
export const CHANNEL_TASK_RESULT_PARTIAL_META_KEY =
  'qwen.channel.taskResultPartial';
export const CHANNEL_TASK_OUTPUT_META_KEY = 'qwen.channel.taskOutput';
// 【補足】上の CHANNEL_TASK_RESULT_META_KEY / CHANNEL_TASK_RESULT_PARTIAL_META_KEY は、per_task 出力モードで
// ターン結果（タスク結果本文）と部分結果フラグを prompt レスポンスの `_meta` から読むためのキー。
// CHANNEL_TASK_OUTPUT_META_KEY が付いたバックグラウンド通知は、AcpBridge では backgroundResponse として再送出しない。
// 下の BACKGROUND_WORKFLOW_APPROVAL_META_KEY はバックグラウンドワークフローが出した権限要求であることを示す印で、
// AcpBridge ではこの印がある権限要求をレスポンス境界の対象外にし、完了/失敗通知で自動キャンセルする。
export const BACKGROUND_WORKFLOW_APPROVAL_META_KEY =
  'backgroundWorkflowApproval';

// 【補足】per_task モードのターンがキャンセル（stopReason === 'cancelled'）で終わったことを呼び出し側へ伝える専用エラー。
// AcpBridge.prompt() が投げ、ChannelBase 側で通常のエラーと区別して扱う。
export class ChannelPromptCancelledError extends Error {
  constructor() {
    super('Channel task cancelled');
  }
}
// 【補足】BTW（by the way = 実行中ターンを中断せずに投げる横道の質問）用の ACP 拡張メソッド名。
export const CHANNEL_BTW_METHOD = 'qwen/control/session/btw';
// Private-parent capability handshake with the spawned `qwen --acp` child
// (packages/core/src/utils/invocation-context.ts owns the same constants).
// channel-base keeps a minimal dependency footprint, so the wire contract is
// pinned by value in a cross-package test instead of imported.
//
// 日本語
// spawn した `qwen --acp` 子プロセスとのプライベート親ケイパビリティ（private-parent capability）のハンドシェイク用定数
// （同じ定数は packages/core/src/utils/invocation-context.ts が所有している）。
// channel-base は依存を最小限に保つため core から import せず、値をパッケージ横断テストで固定（pin）している。
// 【補足】仕組み: 親（AcpBridge）がランダムなトークンを環境変数で子に渡し、initialize の `_meta` でも同じ値を送る。
// 子は両者が一致すれば「信頼できる親」とみなし、信頼された呼び出し元専用のメタデータを剥がさずに受け入れる。
export const ACP_PRIVATE_PARENT_CAPABILITY_META_KEY =
  'qwen-code/private-parent-capability';
export const ACP_PRIVATE_PARENT_CAPABILITY_ENV =
  'QWEN_CODE_PRIVATE_ACP_CAPABILITY';

// 【補足】エージェントが `available_commands_update` で通知するスラッシュコマンド 1 件分。
// チャネル側はこれを使ってチャット上のコマンド一覧・補完を表示する。
// `input?: { hint: string } | null` は「省略可能かつ null も取りうる」型（Java の Optional とは違い、undefined と null を区別する）。
export interface AvailableCommand {
  name: string;
  description: string;
  input?: { hint: string } | null;
  /**
   * Aliases the agent's parser also accepts for this command (for example
   * `summarize` for `compress`).
   *
   * 日本語
   * エージェントのパーサーがこのコマンドの別名として受け付ける名前（例: `compress` に対する `summarize`）。
   */
  altNames?: string[];
}

// 【補足】ツール呼び出し（tool_call / tool_call_update）をチャネルへ伝えるイベント。
// AcpBridge.handleSessionUpdate() が 'toolCall' イベントとして emit し、チャネルはリアクションや進捗カードの表示に使う。
// kind はツールの種類（read / edit / execute 等）、status は pending / in_progress / completed / failed。
export interface ToolCallEvent {
  sessionId: string;
  toolCallId: string;
  kind: string;
  title: string;
  status: string;
  rawInput?: Record<string, unknown>;
}

// 【補足】channel_loop 系 MCP ツール（定期実行ループの作成・一覧・キャンセル）の入出力型。
// エージェントが channel_loop_create 等を呼ぶと、ChannelLoopMcpServer（ChannelLoopTools.ts）経由で
// ChannelLoopToolHandler の各メソッドが呼ばれる。ハンドラーは ChannelBase 側（ChannelLoopScheduler 等）が登録する。
// canHandle?: そのセッションを担当できるかの判定。複数ハンドラー登録時の振り分けに使われる（省略可能なメソッド）。
export interface ChannelLoopToolCreateInput {
  cron: string;
  prompt: string;
  recurring?: boolean;
}

export interface ChannelLoopToolResult {
  text: string;
  isError?: boolean;
}

export interface ChannelLoopToolHandler {
  canHandle?(sessionId: string): boolean;
  create(
    sessionId: string,
    input: ChannelLoopToolCreateInput,
  ): Promise<string | ChannelLoopToolResult>;
  list(sessionId: string): Promise<string | ChannelLoopToolResult>;
  cancel(
    sessionId: string,
    id: string,
  ): Promise<string | ChannelLoopToolResult>;
}

/**
 * A platform action an adapter exposes to the agent as a client MCP tool.
 * The handler runs in the adapter, so it owns the platform credentials and
 * the platform-specific error mapping; the bridge only routes the call and
 * tells the adapter which agent session invoked it.
 *
 * 日本語
 * アダプター（各チャネル実装）がエージェントにクライアント MCP ツールとして公開するプラットフォーム操作。
 * ハンドラーはアダプター内で実行されるため、プラットフォームの認証情報とプラットフォーム固有のエラー変換は
 * アダプターが受け持つ。ブリッジは呼び出しを中継し、どのエージェントセッションが呼んだかをアダプターに伝えるだけである。
 * 【補足】例: packages/channels/qqbot/src/QQChannel.ts が registerChannelTool() で登録している。
 * inputSchema は MCP の tools/list で返す JSON Schema。
 */
export interface ChannelToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /**
   * Channel instance that owns the tool. One bridge can serve several
   * channels, and two instances of the same channel type register the same
   * tool names, so the bridge only offers a tool to sessions whose channel
   * matches this owner. Leave it unset for a tool every session may call.
   *
   * 日本語
   * このツールを所有するチャネルインスタンス。1 つのブリッジが複数チャネルを担当することがあり、
   * 同じ種類のチャネルのインスタンスが 2 つあると同じツール名を登録するため、ブリッジはチャネルがこの owner と
   * 一致するセッションにだけツールを提示する。全セッションから呼べるツールにするなら未設定にする。
   */
  owner?: string;
  handler(
    args: Record<string, unknown>,
    context: ChannelToolContext,
  ): Promise<string | ChannelLoopToolResult>;
}

export interface ChannelToolContext {
  sessionId: string;
}

export interface SessionDiedEvent {
  sessionId: string;
  reason?: string;
}

// 【補足】ツール実行の権限要求（permission request）をチャネルへ伝えるイベント。
// requestId はブリッジが採番した ID で、チャネルはユーザーの承認/拒否を受けて
// respondToPermission(requestId, response) で応答する。応答・タイムアウト・キャンセルで解決すると
// PermissionResolvedEvent（'permissionResolved'）が emit され、チャネルは承認ボタン等の表示を片付ける。
// `RequestPermissionResponse['outcome']` はインデックスアクセス型で、その型の outcome プロパティの型を取り出している。
export interface PermissionRequestEvent {
  requestId: string;
  sessionId: string;
  request: RequestPermissionRequest;
}

export interface PermissionResolvedEvent {
  requestId: string;
  outcome?: RequestPermissionResponse['outcome'];
}

// 【補足】ワークフロー（バックグラウンドで動く一連の処理）を起動したチャット上の宛先情報。
// `SessionTarget & {...}` は交差型（intersection type）で、SessionTarget（channelName / chatId / senderId 等）に
// フィールドを足した型。`Readonly<...>` で全プロパティを読み取り専用にしている（Java の final フィールドに近い）。
// `userInitiated?: true` のようにリテラル型 true を使い、「存在するなら必ず true」という状態だけを許す。
export type ChannelWorkflowOrigin = Readonly<
  SessionTarget & { userInitiated?: true; backgroundWorkflowBlocked?: true }
>;

// 【補足】ワイヤー（ACP の `_meta` など信頼できない入力）から来た値を検証して ChannelWorkflowOrigin に変換する。
// 必須の文字列フィールドが空・型違い、または任意フィールドの型が不正なら undefined を返す（部分的には受け入れない）。
// 戻り値は Object.freeze で凍結し、未定義の任意フィールドはキーごと含めない（スプレッド `...(cond ? {...} : {})` の書き方）。
// 呼び出し元: 下の parseBackgroundResponseContext()、packages/channels/base/src/ChannelBase.ts。
export function parseChannelWorkflowOrigin(
  value: unknown,
): ChannelWorkflowOrigin | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const {
    channelName,
    chatId,
    senderId,
    threadId,
    isGroup,
    messageRoute,
    userInitiated,
    backgroundWorkflowBlocked,
  } = value as Record<string, unknown>;
  if (
    typeof channelName !== 'string' ||
    !channelName ||
    typeof chatId !== 'string' ||
    !chatId ||
    typeof senderId !== 'string' ||
    !senderId ||
    (threadId !== undefined && (typeof threadId !== 'string' || !threadId)) ||
    (isGroup !== undefined && typeof isGroup !== 'boolean') ||
    (messageRoute !== undefined &&
      (typeof messageRoute !== 'string' || !messageRoute)) ||
    (userInitiated !== undefined && userInitiated !== true) ||
    (backgroundWorkflowBlocked !== undefined &&
      backgroundWorkflowBlocked !== true)
  ) {
    return undefined;
  }
  return Object.freeze({
    channelName,
    chatId,
    senderId,
    ...(threadId !== undefined ? { threadId } : {}),
    ...(isGroup !== undefined ? { isGroup } : {}),
    ...(messageRoute !== undefined ? { messageRoute } : {}),
    ...(userInitiated === true ? { userInitiated } : {}),
    ...(backgroundWorkflowBlocked === true
      ? { backgroundWorkflowBlocked }
      : {}),
  });
}

// 【補足】バックグラウンドタスク（サブエージェント・モニター・シェル・ワークフロー等）の完了通知に付随する文脈情報。
// エージェントが自発的に送る通知メッセージ（background_notification_response）を、チャネルがどのタスクのものか
// 判別して適切なスレッド/チャットへ届けるために使う。
export interface BackgroundResponseContext {
  taskId: string;
  status: string;
  /** `peer`: a message from another session; `taskId` is the message id. （`peer`: 別セッションからのメッセージ。この場合 `taskId` はメッセージ ID） */
  kind: 'agent' | 'monitor' | 'shell' | 'workflow' | 'peer';
  toolUseId?: string;
  label?: string;
  turnId?: string;
  turnComplete?: boolean;
  partial?: boolean;
  channelWorkflowOrigin?: ChannelWorkflowOrigin;
}

// 【補足】session update の `_meta.backgroundTask`（unknown 型の生データ）を検証して BackgroundResponseContext にする。
// taskId / status / kind が揃わなければ undefined。任意フィールドは型が正しいものだけコピーする。
// kind === 'workflow' のときだけ、起動元チャット情報（channelWorkflowOrigin）も取り出す。
// 呼び出し元: AcpBridge.handleSessionUpdate()、DaemonChannelBridge.ts。
export function parseBackgroundResponseContext(
  value: unknown,
): BackgroundResponseContext | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const taskId = record['taskId'];
  const status = record['status'];
  const kind = record['kind'];
  if (
    typeof taskId !== 'string' ||
    !taskId ||
    typeof status !== 'string' ||
    !status ||
    (kind !== 'agent' &&
      kind !== 'monitor' &&
      kind !== 'shell' &&
      kind !== 'workflow' &&
      kind !== 'peer')
  ) {
    return undefined;
  }

  const context: BackgroundResponseContext = { taskId, status, kind };
  // 【補足】`as const` で配列をリテラル型のタプルにし、field の型を 'toolUseId' | 'label' | 'turnId' に絞る。
  // これにより context[field] への代入が型安全になる（string 型のままだと任意キーへの代入となりコンパイルエラー）。
  for (const field of ['toolUseId', 'label', 'turnId'] as const) {
    const fieldValue = record[field];
    if (typeof fieldValue === 'string' && fieldValue) {
      context[field] = fieldValue;
    }
  }
  if (typeof record['turnComplete'] === 'boolean') {
    context.turnComplete = record['turnComplete'];
  }
  if (typeof record['partial'] === 'boolean') {
    context.partial = record['partial'];
  }
  if (kind === 'workflow') {
    const origin = parseChannelWorkflowOrigin(
      record[CHANNEL_WORKFLOW_ORIGIN_META_KEY],
    );
    if (origin) context.channelWorkflowOrigin = origin;
  }
  return context;
}

// 【補足】ブリッジが emit するイベント名 → リスナー引数（ラベル付きタプル型）の対応表。
// 下の ChannelAgentBridge.on/off のジェネリクス `K extends keyof ChannelAgentBridgeEventMap` と組み合わせ、
// イベント名ごとにリスナーの引数型を静的にチェックできるようにしている（Node の EventEmitter 自体は型が緩い）。
// textChunk: アシスタントの本文テキスト断片 / responseBoundary: ツール呼び出し等で「ここまでの本文は確定」した境界
// （AcpBridge.prompt() はこれを受けて収集中の本文をリセットし、最後の応答だけを返す）。
interface ChannelAgentBridgeEventMap {
  sessionDied: [SessionDiedEvent];
  /**
   * Standalone ACP bridge process exit. Daemon bridges never emit this; they
   * report per-session death through sessionDied instead. Listeners must
   * clear only turn-scoped transient state: crash recovery restores the
   * sessions on a fresh bridge, so routing state must stay.
   *
   * 日本語
   * 単独モードの ACP ブリッジでの子プロセス終了。デーモンブリッジはこれを emit せず、代わりにセッション単位の死亡を
   * sessionDied で報告する。リスナーはターン単位の一時状態だけをクリアすること: クラッシュ復旧で新しいブリッジ上に
   * セッションが復元されるので、ルーティング状態（チャット→セッションの対応）は残しておく必要がある。
   * 【補足】復旧処理は packages/cli/src/commands/channel/start.ts の attachDisconnectHandler 周辺にある。
   */
  disconnected: [code: number | null, signal: NodeJS.Signals | null];
  textChunk: [sessionId: string, chunk: string];
  /** Also prefixes prompt()'s result, with a blank line before a non-empty body. （prompt() の戻り値の先頭にも付く。本文が空でなければ間に空行を挟む） */
  turnNotice: [sessionId: string, notice: string];
  backgroundResponse: [
    sessionId: string,
    text: string,
    context?: BackgroundResponseContext,
  ];
  responseBoundary: [sessionId: string];
  toolCall: [ToolCallEvent];
  permissionRequest: [PermissionRequestEvent];
  permissionResolved: [PermissionResolvedEvent];
}

// 【補足】listSessions?() が返すセッション概要（主にデーモンブリッジが実装）。worktree はデーモン管理の git worktree 分離情報。
export interface BridgeSessionInfo {
  sessionId: string;
  workspaceCwd: string;
  hasActivePrompt: boolean;
  worktree?: { slug: string; path: string; branch: string };
  worktreeState?: 'persisted-v1';
}

// 【補足】newSession / loadSession に渡すセッション作成オプション。
// approvalMode はツール実行の承認モード（例: default / auto-edit / yolo 等）で、AcpBridge では作成直後に setSessionMode で適用する。
export interface ChannelAgentBridgeSessionOptions {
  approvalMode?: string;
  /** Whether daemon-managed Channel loop tools may be attached to the session. （デーモン管理のチャネルループツールをこのセッションに付けてよいか） */
  enableChannelLoops?: boolean;
  /**
   * Channel instance name (e.g. `feishu-main`) stamped as the daemon `sourceId`
   * for new sessions and restore-time attribution for legacy sessions resumed
   * through a channel. Adapter tools registered with an `owner` are only
   * offered to sessions whose sourceId matches, so a session created without it
   * sees only ownerless tools.
   *
   * 日本語
   * チャネルインスタンス名（例: `feishu-main`）。新規セッションではデーモンの `sourceId` として記録され、
   * チャネル経由で再開された旧セッションでは復元時の帰属先として使われる。`owner` 付きで登録されたアダプターツールは
   * sourceId が一致するセッションにだけ提示されるため、これ無しで作られたセッションには owner 無しのツールしか見えない。
   */
  sourceId?: string;
  /** Request daemon-managed git worktree isolation for a fresh session. （新規セッションにデーモン管理の git worktree 分離を要求する） */
  // 【補足】`Record<string, never>` は「空オブジェクト `{}` しか許さない」型。現状は有無だけが意味を持つフラグとして使う。
  worktree?: Record<string, never>;
}

export interface ChannelPromptImage {
  data: string;
  mimeType: string;
}

// 【補足】prompt() に渡すオプション。
// - outputMode 'per_task': ストリーム本文ではなく、ターン終了時に `_meta` で返されるタスク結果を返信本文にするモード。
// - workflowOrigin: このターンがワークフロー起点である場合の起動元チャット情報（`_meta` で子へ渡す）。
// - onTaskResult: per_task モードでタスク結果を受け取ったときのコールバック（部分結果かどうかを通知）。
// - images が新しい複数画像の契約、imageBase64 / imageMimeType は旧来の単一画像フィールド（後方互換）。
export interface ChannelAgentBridgePromptOptions {
  outputMode?: 'per_task';
  workflowOrigin?: ChannelWorkflowOrigin;
  onTaskResult?: (result: { partial: boolean }) => void;
  images?: ChannelPromptImage[];
  imageBase64?: string;
  imageMimeType?: string;
  /** User-authored text shown in transcripts when `text` includes hidden context.
   * `''` means no user-visible text and must not be treated as unset.
   *
   * 日本語
   * `text` に隠しコンテキストが含まれる場合に、トランスクリプトに表示するユーザー本人が書いたテキスト。
   * `''`（空文字）は「ユーザーに見せるテキストが無い」という意味であり、未設定（undefined）と同じに扱ってはならない。 */
  displayText?: string;
}

export interface ChannelBtwResult {
  sessionId: string;
  answer: string | null;
}

/**
 * Resolves the ordered `images` contract, falling back to the legacy
 * single-image pair, and normalizes MIME types in one place: channel
 * adapters forward CDN `content-type` headers verbatim, so values arrive
 * with parameters and mixed case (e.g. `image/png; charset=binary`), and
 * the non-standard `image/jpg` alias rides them too. Entries missing
 * `data` or `mimeType` are dropped so one malformed attachment degrades
 * to a prompt without that image, like the legacy field guards did.
 *
 * 日本語
 * 順序付きの `images` 契約を解決し（無ければ旧来の単一画像ペアにフォールバック）、MIME タイプの正規化を 1 か所で行う。
 * チャネルアダプターは CDN の `content-type` ヘッダーをそのまま転送するため、値にパラメーターや大文字小文字の揺れが
 * 混ざって届く（例: `image/png; charset=binary`）うえ、非標準の別名 `image/jpg` も紛れ込む。
 * `data` か `mimeType` が欠けた要素は捨てるので、壊れた添付が 1 つあっても、旧フィールドのガードと同様に
 * その画像だけを除いたプロンプトに縮退する。
 * 【補足】呼び出し元: AcpBridge.prompt() と DaemonChannelBridge.ts の prompt 送信処理。
 * 例: `{ mimeType: 'Image/JPG; q=1' }` → `'image/jpeg'`。
 */
export function resolvePromptImages(
  options?: ChannelAgentBridgePromptOptions,
): ChannelPromptImage[] {
  const images =
    options?.images && options.images.length > 0
      ? options.images
      : options?.imageBase64 && options.imageMimeType
        ? [{ data: options.imageBase64, mimeType: options.imageMimeType }]
        : [];
  return images
    .filter(
      (image) =>
        !!image &&
        typeof image.data === 'string' &&
        image.data.length > 0 &&
        typeof image.mimeType === 'string' &&
        image.mimeType.length > 0,
    )
    .map((image) => {
      const cleaned =
        image.mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
      return {
        data: image.data,
        // Normalize the alias like the daemon attachment store's own naming.
        // 別名（image/jpg）を、デーモンの添付ストア自身の命名と同じ形（image/jpeg）に正規化する。
        mimeType: cleaned === 'image/jpg' ? 'image/jpeg' : cleaned,
      };
    });
}

/**
 * Per-session bounds on undrained mid-turn input: a turn with no drain point
 * (a long tool-free generation) must not let a sender pin unbounded text in
 * memory for the rest of the session. Shared by the bridge queue and the
 * channel's inject→collect fallback so the two layers cannot drift apart.
 *
 * 日本語
 * まだ取り出されていない（undrained）ターン途中入力の、セッションごとの上限。取り出しポイントの無いターン
 * （ツールを使わない長い生成など）で、送信者がセッションの残り期間ずっと無制限のテキストをメモリに
 * 居座らせることがあってはならない。ブリッジのキューと、チャネルの inject→collect フォールバックの両方で
 * 共有し、2 つの層の上限がずれないようにしている。
 * 【補足】「ターン途中メッセージ（mid-turn message）」とは、エージェントが応答生成中にユーザーが追加で送った発言のこと。
 * 1 件ずつの上限ではなく、件数（20 件）と合計文字数（2 万文字）の両方で判定する。`20_000` は数値区切り文字（Java と同様）。
 */
export const MID_TURN_QUEUE_MAX_MESSAGES = 20;
export const MID_TURN_QUEUE_MAX_CHARS = 20_000;
/**
 * Most messages a single drain response may carry. The ACP child that consumes
 * `craft/drainMidTurnQueue` caps one response at this many items and DROPS the
 * rest, so the bridge must batch the queue rather than hand over everything.
 *
 * 日本語
 * 1 回の drain（取り出し）応答に載せられる最大メッセージ数。`craft/drainMidTurnQueue` を消費する ACP 子プロセスは
 * 1 応答をこの件数で打ち切り、残りを「捨てる」ため、ブリッジは全件を渡さずにバッチに分けて渡す必要がある。
 * 【補足】子側の対応箇所: packages/cli/src/acp-integration/session/Session.ts の MAX_MID_TURN_DRAIN_ITEMS（= この値）。
 */
export const MID_TURN_DRAIN_BATCH = 10;

/**
 * Outcome of handing a message to the bridge's mid-turn queue. When
 * `accepted` is false the bridge did NOT queue the text, so the caller owns
 * fallback delivery (or an explicit refusal); it must not report delivery.
 *
 * 日本語
 * ブリッジのターン途中キューにメッセージを渡した結果。`accepted` が false ならブリッジはテキストを
 * キューに入れていないので、代替配送（または明示的な拒否）は呼び出し側の責任となり、「配送済み」と報告してはならない。
 * 【補足】判別可能ユニオン（discriminated union）: `accepted` の値で型が絞り込まれ、false のときだけ `reason` が参照できる。
 * reason: 'blank' = 空白のみ / 'unknown-session' = 未知のセッション / 'capacity' = 上限超過。
 */
export type MidTurnQueueReceipt =
  | { accepted: true }
  | {
      accepted: false;
      reason: 'blank' | 'unknown-session' | 'capacity';
    };

// 【補足】チャネルから見たブリッジの共通インターフェース。実装は AcpBridge（単独モード）と DaemonChannelBridge（デーモンモード）。
// 末尾が `?` のメソッドは「実装しなくてもよい」オプショナルメソッドで（Java の default メソッドとは違い本体は無い）、
// 呼び出し側は `bridge.foo?.(...)` のように存在確認してから呼ぶ。未実装時は呼び出し側が安全側に倒す（fail closed）か代替手段を使う。
// on/off はジェネリクスでイベント名ごとにリスナー引数の型を決める（上の ChannelAgentBridgeEventMap 参照）。
export interface ChannelAgentBridge {
  readonly availableCommands: AvailableCommand[];
  getAvailableCommands?(sessionId: string): AvailableCommand[];
  on<K extends keyof ChannelAgentBridgeEventMap>(
    eventName: K,
    listener: (...args: ChannelAgentBridgeEventMap[K]) => void,
  ): unknown;
  off<K extends keyof ChannelAgentBridgeEventMap>(
    eventName: K,
    listener: (...args: ChannelAgentBridgeEventMap[K]) => void,
  ): unknown;
  newSession(
    cwd: string,
    options?: ChannelAgentBridgeSessionOptions,
    bindingToken?: object,
  ): Promise<string>;
  loadSession(
    sessionId: string,
    cwd: string,
    options?: ChannelAgentBridgeSessionOptions,
    bindingToken?: object,
  ): Promise<string>;
  /**
   * Transfer a worktree session's checkout ownership to a fresh replacement
   * session and return the replacement's id. Bridges without daemon-side
   * worktree reset support omit it; callers fail closed.
   *
   * 日本語
   * worktree セッションのチェックアウト所有権を新しい代替セッションへ移し、その代替セッションの ID を返す。
   * デーモン側の worktree リセットに対応していないブリッジは実装しない（その場合、呼び出し側は安全側に失敗させる）。
   */
  resetWorktreeSession?(
    sessionId: string,
    cwd: string,
    options?: ChannelAgentBridgeSessionOptions,
    bindingToken?: object,
  ): Promise<string>;
  prompt(
    sessionId: string,
    text: string,
    options?: ChannelAgentBridgePromptOptions,
  ): Promise<string>;
  btw?(
    sessionId: string,
    question: string,
    signal?: AbortSignal,
  ): Promise<ChannelBtwResult>;
  /**
   * Hand a user message to the session's RUNNING turn: the agent sees it at its
   * next drain boundary (between tool batches), not pre-emptively, and the text
   * is not carried as an attachment. The receipt says whether the text was
   * actually queued; a rejection is final for this call, so callers must fall
   * back to buffering (`collect`) or refuse visibly instead of reporting
   * delivery. Bridges that omit it make channels fall back to `collect`
   * directly.
   *
   * 日本語
   * ユーザーのメッセージを、そのセッションで「実行中の」ターンに渡す。エージェントは割り込みではなく次の
   * drain 境界（ツール実行バッチの合間）でそれを目にし、テキストは添付ファイルとしては扱われない。
   * 戻り値の受領結果（receipt）は実際にキューに入ったかを示す。拒否はこの呼び出しに対して最終的なものなので、
   * 呼び出し側はバッファリング（`collect`）にフォールバックするか、目に見える形で拒否すべきで、配送済みと報告してはならない。
   * これを実装しないブリッジでは、チャネルは直接 `collect` にフォールバックする。
   * 【補足】呼び出し元: packages/channels/base/src/ChannelBase.ts（実行中ターンへの追加メッセージ処理）。
   */
  queueMidTurnMessage?(sessionId: string, text: string): MidTurnQueueReceipt;
  /**
   * Take back accepted mid-turn messages the owning turn never drained, at its
   * turn boundary, so the channel can replay them as a new turn instead of
   * leaking them into whatever turn runs next. Called after the turn's prompt
   * has settled; bridges that settle the queue themselves omit it.
   *
   * 日本語
   * 受け付けたものの所有ターンが最後まで取り出さなかったターン途中メッセージを、ターン境界で回収する。
   * これによりチャネルは、それらを次に走る別のターンへ漏らすのではなく、新しいターンとして再実行できる。
   * ターンの prompt が確定（settle）した後に呼ばれる。キューを自前で処理するブリッジは実装しない。
   */
  takeUndrainedMidTurnMessages?(sessionId: string): string[];
  /**
   * Drop the session's not-yet-drained mid-turn messages when the owning turn
   * is cancelled. Callers surface the drop through the same buffer-drop
   * notification `collect` uses.
   *
   * 日本語
   * 所有ターンがキャンセルされたとき、そのセッションのまだ取り出されていないターン途中メッセージを破棄する。
   * 呼び出し側は、`collect` が使うのと同じ「バッファ破棄」通知でその破棄をユーザーに知らせる。
   */
  dropMidTurnMessages?(sessionId: string): void;
  cancelSession(sessionId: string): Promise<void>;
  /** Release a bridge-owned session that will not be routed to a caller. （呼び出し元にルーティングされることのない、ブリッジ所有のセッションを解放する） */
  discardSession?(
    sessionId: string,
    expectedBindingToken?: object,
  ): Promise<void>;
  /**
   * Daemon-mode hook for permanently removing an internal session's data.
   * Standalone bridges may omit it and fall back to discardSession.
   *
   * 日本語
   * 内部セッションのデータを恒久的に削除するための、デーモンモード用フック。
   * 単独モードのブリッジは実装せず、discardSession にフォールバックしてよい。
   */
  deleteSessionData?(sessionId: string): Promise<void>;
  respondToPermission?(
    requestId: string,
    response: RequestPermissionResponse,
  ): Promise<boolean>;
  shellCommand?(
    sessionId: string,
    command: string,
    signal?: AbortSignal,
  ): Promise<{ exitCode: number | null; output: string; aborted: boolean }>;
  /**
   * Answer a side question without interrupting the session's active turn.
   * The result must echo the request's sessionId. Bridges whose agent
   * connection cannot answer side questions omit it and channels fail closed.
   *
   * 日本語
   * セッションの実行中ターンを中断せずに、横道の質問（side question）に答える。結果にはリクエストの
   * sessionId をそのまま含めなければならない。エージェント接続が横道の質問に答えられないブリッジは
   * 実装せず、チャネルは安全側に失敗させる。
   * 【補足】btw? はこのインターフェース内で 2 回宣言されている（上は ChannelBtwResult、ここはインライン型）。
   * TypeScript ではインターフェースのメソッド宣言の重複はオーバーロードとして合成され、両者は構造的に同じ型なので問題にならない。
   */
  btw?(
    sessionId: string,
    question: string,
    signal?: AbortSignal,
  ): Promise<{ sessionId: string; answer: string | null }>;
  listSessions?(): BridgeSessionInfo[];
  registerChannelLoopToolHandler?(handler: ChannelLoopToolHandler): void;
  /**
   * Register an adapter-owned platform action for the agent session's client
   * MCP server. Bridges without client MCP tool support omit it; adapters
   * must then skip registration.
   *
   * 日本語
   * アダプターが所有するプラットフォーム操作を、エージェントセッションのクライアント MCP サーバーに登録する。
   * クライアント MCP ツールに対応していないブリッジは実装しないので、アダプターはその場合登録を省略しなければならない。
   */
  registerChannelTool?(tool: ChannelToolDefinition): void;
}
