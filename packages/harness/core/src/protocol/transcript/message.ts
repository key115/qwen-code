/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unified runtime message types.
 *
 * This union is used by conversation state, transcript persistence, and API
 * message projection, so all runtime messages should flow through one of these
 * variants.
 *
 * 日本語
 * 実行時メッセージ型を統一的に定義する。
 *
 * このユニオン型は会話状態・トランスクリプトの永続化・API 向けメッセージへの変換（projection）で使われるので、
 * 実行時のメッセージはすべてここで定義するいずれかの形を通るべきである。
 *
 * 【補足】このファイルの役割: エージェントの会話履歴（Message[]）を構成する型の定義。
 * - user: ユーザー入力やツール実行結果（tool_result）
 * - assistant: モデルの応答（テキスト・thinking・tool_use）
 * - system: 内部イベント（エラー、圧縮境界、タスク通知など）
 * - progress / attachment / tool_use_summary / tombstone: 表示用・付随情報・削除マーカー
 * 形式は Anthropic Messages API に近いが、プロバイダー非依存の「会話履歴の契約」として独自に定義している。
 * entry.ts（JSONL 保存形式）、conversions.ts（API 形式への変換）、message-utils.ts（生成ヘルパー）が依存する。
 */

import type {
  BetaStopReason,
  NonNullableUsage,
  ToolDenialKind,
  ToolPermissionDenialKind,
} from '../schemas/common.js';
import type { Attachment } from '../../attachments/types.js';
import type { McpResultMeta } from '../../mcp/tools/mcp-result.js';
import type { McpInfo } from '../../mcp/tools/mcp-tool.js';

// ---------------------------------------------------------------------------
// 会话／历史内容契约，不继承标准模型请求、事件或完成消息。
// ---------------------------------------------------------------------------
// 会話／履歴の内容に関する契約（型定義）。標準のモデルリクエスト・イベント・完了メッセージの型は継承しない。
// 【補足】つまり provider 層の型が変わっても、保存済みの会話履歴の形は影響を受けないよう独立させている。
// 以下の *Param 型はユーザー側（入力）のブロック、*Block 型はアシスタント側（出力）のブロック。
// cache_control はプロンプトキャッシュの指定（ephemeral＝一時キャッシュ、ttl は保持時間）。

export interface TextBlockParam {
  type: 'text';
  text: string;
  cache_control?: { type: 'ephemeral'; ttl?: string };
}

export interface ImageBlockParam {
  type: 'image';
  source:
    | { type: 'base64'; media_type: string; data: string }
    | { type: 'url'; url: string };
  cache_control?: { type: 'ephemeral'; ttl?: string };
}

// 【補足】OpenAI Responses API などの「reasoning item」（推論過程の要約・暗号化された推論内容）を
// 履歴に保存して次回リクエストで再送するための形【推測】。
export interface TranscriptReasoningItem {
  id?: string;
  type?: string;
  status?: 'in_progress' | 'completed' | 'incomplete';
  summary?: ReadonlyArray<{ type: string; text: string }>;
  content?: ReadonlyArray<{ type: string; text: string }>;
  encrypted_content?: string;
}

export interface TextBlock {
  type: 'text';
  text: string;
  citations?: null;
}

// 【補足】モデルの思考（extended thinking）ブロック。signature はプロバイダーが付ける署名で、
// 次のリクエストで thinking を送り返す際に改ざん検知に使われる（conversation-history.ts で除去されることがある）。
// redacted_thinking は内容が暗号化（秘匿）された思考ブロック。
export interface ThinkingBlock {
  type: 'thinking';
  thinking: string;
  signature: string;
  reasoning_item?: TranscriptReasoningItem;
}

export interface RedactedThinkingBlock {
  type: 'redacted_thinking';
  data: string;
  reasoning_item?: TranscriptReasoningItem;
}

// 【補足】モデルからのツール呼び出し要求。id は後で tool_result と対応付けるための ID、
// inputJson はストリーミングで受け取った生の JSON 文字列（provider/tool-input.ts で解析）、
// mcpInfo は MCP ツールの場合のサーバー情報。
export interface ToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
  inputJson?: string;
  mcpInfo?: McpInfo;
  /** Opaque provider data (Gemini thought signature) replayed with history. （履歴と一緒に再送される、プロバイダー固有の不透明データ（Gemini の thought signature）） */
  thoughtSignature?: string;
}

export type ContentBlock =
  | TextBlock
  | ThinkingBlock
  | RedactedThinkingBlock
  | ToolUseBlock;

/** 稳定会话载荷；transcript 直接存储此形状，不随推理契约变化。 （安定した会話ペイロード。transcript はこの形をそのまま保存し、推論側の契約が変わっても影響されない） */
// 【補足】Anthropic の Message オブジェクトとほぼ同じ形。container / context_management は常に null（未使用）。
export interface AssistantMessagePayload {
  id: string;
  type: 'message';
  role: 'assistant';
  model: string;
  stop_reason: BetaStopReason | null;
  stop_sequence: string | null;
  usage?: NonNullableUsage;
  content: ContentBlock[];
  container: null;
  context_management: null;
}

/**
 * A tool_result content block within a user message.
 *
 * `tool_use_id` links the tool output back to the assistant tool call that
 * produced it.
 *
 * 日本語
 * user メッセージ内の tool_result コンテンツブロック。
 *
 * `tool_use_id` によって、ツールの出力を、それを生み出したアシスタントのツール呼び出しへ結び付ける。
 * 【補足】Anthropic API では、ツール結果は「user ロールのメッセージ」として返す決まりになっている。
 */
export interface ToolResultBlockParam {
  type: 'tool_result';
  tool_use_id: string;
  content: string | ReadonlyArray<TextBlockParam | ImageBlockParam>;
  /** Omitted for successful results and set to true for errors. （成功時は省略し、エラー時に true を設定する） */
  is_error?: boolean;
}

/** Content block types that can appear in UserMessage.message.content arrays. （UserMessage.message.content 配列に現れうるコンテンツブロックの型） */
export type ContentBlockParam =
  | TextBlockParam
  | ImageBlockParam
  | ToolResultBlockParam;

// ---------------------------------------------------------------------------
// MessageBase — shared fields across all variants
// ---------------------------------------------------------------------------
// MessageBase — すべてのメッセージ種別に共通するフィールド

/**
 * Base fields shared by all Message variants.
 *
 * Session context fields are optional at runtime and become required when the
 * message is persisted as a transcript entry.
 *
 * 日本語
 * すべての Message 種別が共有する基本フィールド。
 *
 * セッション情報のフィールドは実行時には省略可能で、トランスクリプトのエントリーとして永続化されるときに
 * 必須になる（entry.ts の TranscriptMessage を参照）。
 */
export interface MessageBase {
  /** Unique identifier, assigned once at creation via crypto.randomUUID(). （一意な識別子。生成時に crypto.randomUUID() で一度だけ割り当てる） */
  uuid: string;
  /** ISO 8601 timestamp, assigned at creation. （ISO 8601 形式のタイムスタンプ。生成時に割り当てる） */
  timestamp: string;

  // ── Optional flags ──
  // ── 任意のフラグ ──
  /** Synthetic/meta message (not from real user/assistant interaction). （合成された／メタなメッセージ。実際のユーザー/アシスタントのやり取りではない） */
  isMeta?: boolean;
  /** Visible in transcript views but hidden from the default live conversation view. （トランスクリプト表示では見えるが、通常のライブ会話表示では隠す） */
  isVisibleInTranscriptOnly?: boolean;
  /** Runtime-only wrapper message that must not be forwarded back to the model. （実行時専用のラッパーメッセージ。モデルへ送り返してはならない） */
  isVirtual?: boolean;
  /** Whether this message is a compaction summary boundary. （このメッセージが圧縮（compaction）要約の境界かどうか） */
  isCompactSummary?: boolean;
  /** Session prefix retained by segmented compaction. （分割圧縮（segmented compaction）で残されたセッション先頭部分） */
  isCompactionPrefix?: boolean;

  // ── Session context (optional in Message, required in TranscriptMessage) ──
  // ── セッション情報（Message では任意、TranscriptMessage では必須） ──
  /** Working directory when the message was created. （メッセージ生成時の作業ディレクトリ） */
  cwd?: string;
  /** Session ID this message belongs to. （このメッセージが属するセッション ID） */
  sessionId?: string;
  /** User type, for example "external" for interactive messages. （ユーザー種別。例えば対話的なメッセージなら "external"） */
  userType?: string;
  /** Entrypoint identifier, for example "cli" or "sdk". （起動経路の識別子。例: "cli" や "sdk"） */
  entrypoint?: string;
  /** CLI/SDK version string. （CLI/SDK のバージョン文字列） */
  version?: string;
  /** Current git branch when available. （取得できる場合の現在の git ブランチ） */
  gitBranch?: string;
  /** Agent ID (for sub-agent/team scenarios). （エージェント ID。サブエージェント/チーム利用時） */
  agentId?: string;
  /** Team name (for multi-agent coordination). （チーム名。マルチエージェント連携用） */
  teamName?: string;
  /** Agent name (for multi-agent coordination). （エージェント名。マルチエージェント連携用） */
  agentName?: string;
  /** URL slug identifier. （URL 用のスラッグ識別子） */
  slug?: string;
  /** Identifier shared by messages created for the same user turn. （同じユーザーターンのために作られたメッセージ間で共有される識別子） */
  promptId?: string;
}

// ---------------------------------------------------------------------------
// UserMessage
// ---------------------------------------------------------------------------
// UserMessage（ユーザー入力・ツール結果）

// 【補足】ユーザーが実際に入力した原文。mode は通常のプロンプトか、`!` などで始まる bash コマンド入力か【推測】。
export interface HumanInputSnapshot {
  text: string;
  mode: 'prompt' | 'bash';
}

/**
 * A user message containing plain text input or tool execution results.
 *
 * 日本語
 * プレーンテキストの入力、またはツール実行結果を含む user メッセージ。
 *
 * 【補足】content は文字列か、ContentBlockParam の配列。ツール結果を返すときは tool_result ブロックの配列になる。
 * toolUseResult / mcpMeta / toolDenialKind / userFeedback などの「サイドチャネル」フィールドは、
 * 1 メッセージに複数の tool_result がある場合は位置（index）で対応する配列になる
 * （取り出しは tool-result-side-channel.ts の selectToolResultSideChannel を参照）。
 * これらはモデルには送られず、SDK/UI/再開処理だけが使う。
 */
export interface UserMessage extends MessageBase {
  type: 'user';
  message: {
    role: 'user';
    content: string | ContentBlockParam[];
  };
  /** Parent tool_use_id if this message was produced by a sub-agent. （サブエージェントが生成したメッセージの場合、親の tool_use_id） */
  parent_tool_use_id?: string | null;
  /** Task/request-set started by this human message, when applicable. （該当する場合、この人間のメッセージで開始されたタスク/リクエストセット） */
  requestSetId?: string;
  /** Model selected when this user turn began, for restored business attribution. （このユーザーターン開始時に選ばれていたモデル。復元時の業務上の帰属付けに使う） */
  businessModelKey?: string;
  /** 原轮次归属供标题等延迟请求复用，恢复时不读取当前 Query 的类型。 （元のターンの帰属情報。タイトル生成などの遅延リクエストで再利用し、復元時には現在の Query の種別を読まない） */
  // 【補足】Pick<T, K> は T から K のプロパティだけを取り出した型。`import('...').X` は型位置で使う動的 import 型。
  businessIdentity?: Pick<
    import('../../qoder/business-info.js').BusinessInfo,
    'product' | 'type' | 'id' | 'model_key'
  >;
  /** Links tool_result to the assistant message that requested the tool use. （tool_result を、そのツール使用を要求したアシスタントメッセージに結び付ける） */
  sourceToolAssistantUUID?: string;
  /** Permission mode from approval settings. （承認設定から取った権限モード） */
  permissionMode?: string;
  /** Origin metadata. （発生元のメタデータ） */
  origin?: { kind: 'human' | string };
  /** Structured tool result payload persisted alongside tool_result content. （tool_result の内容と一緒に永続化される、構造化されたツール結果） */
  toolUseResult?: unknown;
  /** MCP result metadata aligned with toolUseResult (scalar or positional). （toolUseResult に対応する MCP 結果メタデータ。単一値または位置対応の配列） */
  mcpMeta?: McpResultMeta | Array<McpResultMeta | null>;
  /** Host-only Read replacement paths, scalar or aligned with tool results. （ホスト専用の Read 置換パス。単一値またはツール結果と位置対応の配列） */
  readOutputReplacement?: string | Array<string | null>;
  /** Stable permission denial metadata aligned positionally with tool results. （ツール結果と位置で対応する、安定した権限拒否メタデータ） */
  toolDenialKind?: ToolDenialKind | Array<ToolDenialKind | undefined>;
  /** 原始用户拒绝反馈，与 tool_result 按位置对齐。 （ユーザーが拒否時に残した元のフィードバック。tool_result と位置で対応する） */
  userFeedback?: string | Array<string | undefined>;
  /** Whether this is a replayed message (from resume). （再開（resume）時に再生されたメッセージかどうか） */
  isReplay?: boolean;
  /** Exact human-authored input used to reconstruct a Rewind prefill. （巻き戻し（Rewind）時に入力欄を復元するための、人間が書いた入力そのもの） */
  humanInput?: HumanInputSnapshot;
  /** Meta text relaying a decision the user made in host UI; see QueuedCommand. （ユーザーがホスト UI で行った判断を伝えるメタテキスト。QueuedCommand を参照） */
  isUserDecision?: true;
  /** Task text a parent agent wrote for a subagent, not the user's own words. （親エージェントがサブエージェント向けに書いたタスク文。ユーザー本人の言葉ではない） */
  isDelegatedTask?: true;
}

// ---------------------------------------------------------------------------
// AssistantMessage
// ---------------------------------------------------------------------------
// AssistantMessage（モデルの応答）

/** 会话助手记录：独立历史载荷及宿主元数据，不依赖模型事件流。 （会話のアシスタント記録。独立した履歴ペイロードとホストのメタデータからなり、モデルのイベントストリームには依存しない） */
export interface AssistantMessage extends MessageBase {
  /** Host-generated identity shared by every history block of one model response. （1 つのモデル応答から作られた全履歴ブロックが共有する、ホスト生成の識別子） */
  // 【補足】1 回の応答が複数の AssistantMessage（ブロックごと）に分割保存されることがあるため、グループ化に使う。
  responseGroupId?: string;
  /** Internal block coverage for interrupted final projections, absent on SDK wire. （中断された最終変換で、どのブロックまで含んだかを示す内部値。SDK の wire には出ない） */
  partialStreamIndex?: number;
  type: 'assistant';
  message: AssistantMessagePayload;
  /**
   * The responding model's catalog source, persisted only when it is an
   * custom provider. Named `modelSource` rather than `provider` because
   * `Model.connection.provider` already means the upstream provider key
   * ('openai', 'deepseek', …), which is a different axis.
   *
   * 取值必须与 `CUSTOM_PROVIDER_SOURCE`
   * (provider/custom/types.ts) 一致；这里写字面量是为了不让 protocol
   * 层对该包产生运行时依赖。
   *
   * 日本語
   * 応答したモデルのカタログ上の出所。カスタムプロバイダーの場合にだけ永続化する。
   * `provider` ではなく `modelSource` という名前にしているのは、`Model.connection.provider` がすでに
   * 上流プロバイダーのキー（'openai', 'deepseek', …）という別の軸の意味で使われているため。
   *
   * 値は `CUSTOM_PROVIDER_SOURCE`（provider/custom/types.ts）と一致させる必要がある。ここでリテラルを
   * 直接書いているのは、protocol 層がそのパッケージに実行時依存しないようにするため。
   */
  modelSource?: 'custom';
  /**
   * Stable Custom Provider identity that produced this response.
   *
   * The wire-level `message.model` is not sufficient because different
   * Custom Providers may expose the same model ID. This field is intentionally
   * secret-free and is persisted so resumed sessions can decide whether
   * provider-scoped reasoning metadata is safe to replay.
   *
   * 日本語
   * この応答を生成したカスタムプロバイダーの安定した識別子。
   *
   * 異なるカスタムプロバイダーが同じモデル ID を公開することがあるため、wire 上の `message.model` だけでは
   * 不十分。このフィールドは意図的に秘密情報（API キー等）を含まない形にしてあり、再開したセッションが
   * 「プロバイダー固有の推論メタデータ（thinking 署名など）を再送しても安全か」を判断できるよう永続化する。
   */
  customProviderId?: string;
  /** Secret-free request identity validating reuse of this response's usage. （この応答の usage を再利用してよいか検証するための、秘密を含まないリクエスト識別情報） */
  requestTokenAnchor?: {
    request: string;
    response: string;
    requestId?: string;
  };
  /** x-request-id response header for tracing. （トレース用の x-request-id レスポンスヘッダー） */
  requestId?: string;
  /** Session ID (may differ from MessageBase.sessionId in fork scenarios). （セッション ID。fork した場合は MessageBase.sessionId と異なることがある） */
  session_id?: string;
  /** Parent tool_use_id if this is a sub-agent response. （サブエージェントの応答である場合、親の tool_use_id） */
  parent_tool_use_id?: string | null;
  /** Whether this is a synthetic API error message (not a real model response). （合成された API エラーメッセージかどうか。実際のモデル応答ではない） */
  isApiErrorMessage?: boolean;
  /** Whether this is the synthetic replacement emitted for HTTP 406. （HTTP 406（コンテンツフィルター）に対して出した合成の置き換えメッセージかどうか） */
  isContentFilteredMessage?: boolean;
  /** Classified error type (e.g. 'rate_limit', 'authentication_failed'). （分類済みのエラー種別。例: 'rate_limit', 'authentication_failed'） */
  error?: string;
  /** Raw error details (stack trace, API error body). （生のエラー詳細。スタックトレースや API エラーの本文） */
  errorDetails?: string;
  /** Original error code used by hosts to select dynamic error text. （ホストが動的なエラー文言を選ぶために使う元のエラーコード） */
  displayErrorCode?: string | number;
  /** Server-provided fallback when no dynamic text exists for the code. （そのコードに対応する動的文言が無いときに使う、サーバー提供の代替メッセージ） */
  errorFallbackMessage?: string;
  /** Provider error fact; hosts select presentation without parsing its message. （プロバイダーエラーの事実情報。ホストはメッセージ文を解析せずに表示方法を選べる） */
  modelError?: {
    kind: import('../../provider/modelInferenceError.js').ModelInferenceErrorKind;
    status?: number;
    providerSource?: string;
    emptyCompletionReason?: import('../../model-request/empty-assistant-completion.js').EmptyAssistantCompletionReason;
    causeCodes?: string[];
  };
  /**
   * The model stream ended because the turn was interrupted before a stop
   * reason arrived. The projected SDK assistant frame may end mid-token.
   *
   * 日本語
   * 停止理由（stop reason）が届く前にターンが中断されたため、モデルのストリームが途中で終わった。
   * SDK 向けに変換したアシスタントのフレームは、トークンの途中で切れている可能性がある。
   */
  aborted?: true;
}

// ---------------------------------------------------------------------------
// SystemMessage
// ---------------------------------------------------------------------------
// SystemMessage（内部イベント）

/**
 * System message subtypes used by the current runtime and transcript logic.
 *
 * Additional subtypes can be added later without changing the structure of
 * `SystemMessage`.
 *
 * 日本語
 * 現在の実行時処理とトランスクリプト処理で使われる system メッセージのサブタイプ。
 *
 * `SystemMessage` の構造を変えずに、後からサブタイプを追加できる。
 * 【補足】例: api_retry（API 再試行中）、compact_boundary（会話圧縮の境界）、hook_*（フック実行の開始/進捗/応答）、
 * permission_denied（権限拒否）、task_*（バックグラウンドタスク/サブエージェントの開始・進捗・通知）、
 * turn_duration（ターンの所要時間）など。
 */
export type SystemSubtype =
  | 'api_error'
  | 'api_retry'
  | 'background_tasks_changed'
  | 'compact_boundary'
  | 'error'
  | 'error_during_execution'
  | 'error_max_turns'
  | 'hook_started'
  | 'hook_progress'
  | 'hook_response'
  | 'informational'
  | 'init'
  | 'interrupt'
  | 'local_command'
  | 'local_command_output'
  | 'memory_saved'
  | 'model_queue_status'
  | 'permission_denied'
  | 'permission_mode_transient'
  | 'permission_retry'
  | 'session_state_changed'
  | 'status'
  | 'success'
  | 'task_notification'
  | 'task_progress'
  | 'task_started'
  | 'task_updated'
  | 'turn_duration';

/**
 * Structured metadata attached to `system/compact_boundary` messages so the
 * boundary entry in the JSONL transcript carries enough context to (a) drive
 * compression-v2's boundary detection on resume and (b) feed UI/reporting
 * without needing a separate sidecar file.
 *
 * Mirrors the wire shape defined in
 * `protocol/schemas/sdk-message.ts:SDKCompactBoundaryMessageSchema`, but
 * stays in camelCase for runtime ergonomics; serialization is direct since
 * transcript JSONL preserves the in-memory shape.
 *
 * 日本語
 * `system/compact_boundary` メッセージに付ける構造化メタデータ。これにより JSONL トランスクリプト内の
 * 境界エントリーが十分な文脈を持ち、(a) 再開時に compression-v2 が境界を検出でき、(b) 別のサイドカー
 * ファイルなしで UI やレポートにも情報を渡せる。
 *
 * `protocol/schemas/sdk-message.ts:SDKCompactBoundaryMessageSchema` の wire 形式と対応するが、実行時に
 * 扱いやすいよう camelCase のままにしている。トランスクリプト JSONL はメモリ上の形をそのまま保存するので、
 * シリアライズは直接行う。
 *
 * 【補足】「圧縮（compaction）」とは、会話履歴がコンテキストウィンドウを圧迫したときに古い部分を
 * 要約に置き換えてトークン数を減らす処理。trigger は手動（/compact コマンド等）か自動か。
 */
export interface CompactMetadata {
  trigger: 'manual' | 'auto';
  /** Token count of the runtime history before the compaction ran. （圧縮実行前の実行時履歴のトークン数） */
  preTokens: number;
  /** Token count of the resulting compacted history when known. （分かる場合、圧縮後の履歴のトークン数） */
  postTokens?: number;
  /** Number of pre-compact messages folded into the summary, when known. （分かる場合、要約に畳み込まれた圧縮前メッセージの数） */
  messagesSummarized?: number;
  /** Wall-clock duration of the compaction operation in milliseconds. （圧縮処理にかかった実時間（ミリ秒）） */
  durationMs?: number;
  /**
   * Identifies the original kept response segment and its new post-summary
   * anchor so resume can relink persisted records without changing their UUIDs.
   *
   * 日本語
   * 要約されずに残された元の応答区間と、要約後の新しいアンカー（接続点）を特定する。
   * これにより再開時に、永続化済みレコードの UUID を変えずにつなぎ直せる。
   */
  preservedSegment?: {
    headUuid: string;
    anchorUuid: string;
    tailUuid: string;
    /** Internal resume order, including parallel tool results with sibling parents. （内部的な再開順序。兄弟の親を持つ並列ツール結果も含む） */
    messageUuids?: string[];
  };
  /**
   * Names of deferred tools that had been pulled into the request before
   * compaction; the post-compact request path needs these so already-loaded
   * schemas keep flowing to the API. Optional; populated when available.
   *
   * 日本語
   * 圧縮前にリクエストへ取り込まれていた遅延ロード（deferred）ツールの名前。圧縮後のリクエスト経路は、
   * 読み込み済みのスキーマを引き続き API へ送るためにこれを必要とする。任意項目で、分かる場合に設定される。
   */
  preCompactDiscoveredTools?: string[];
}

/**
 * A system message for internal events and legacy transcript records.
 *
 * Current local command context is persisted as meta user messages. Legacy
 * `local_command` / `local_command_output` system entries remain in the type
 * union so older transcripts can be loaded and rendered, but they are not
 * projected to provider requests.
 *
 * 日本語
 * 内部イベントや古い形式のトランスクリプト記録のための system メッセージ。
 *
 * 現在、ローカルコマンドの文脈はメタな user メッセージとして永続化される。古い `local_command` /
 * `local_command_output` の system エントリーは、昔のトランスクリプトを読み込んで表示できるよう型のユニオンに
 * 残しているが、プロバイダーへのリクエストには変換されない。
 *
 * 【補足】多くのフィールドは subtype によって使われるかが変わる（例: task_* 系なら task_id / status / usage、
 * permission_denied なら tool_name / decision_reason_type、compact_boundary なら compactMetadata）。
 * Java のように subtype ごとにクラスを分けず、1 つの型に省略可能フィールドを並べている。
 */
export interface SystemMessage extends MessageBase {
  type: 'system';
  subtype: SystemSubtype;
  content: string;
  level: 'info' | 'error';
  task_id?: string;
  tool_use_id?: string;
  description?: string;
  task_type?: string;
  subagent_type?: string;
  workflow_name?: string;
  prompt?: string;
  status?: 'completed' | 'failed' | 'stopped' | 'queued' | 'ready';
  output_file?: string;
  summary?: string;
  usage?: {
    total_tokens?: number;
    tool_uses: number;
    duration_ms: number;
  };
  last_tool_name?: string;
  patch?: {
    status?:
      | 'pending'
      | 'running'
      | 'completed'
      | 'failed'
      | 'killed'
      | 'paused';
    description?: string;
    end_time?: number;
    total_paused_ms?: number;
    error?: string;
    is_backgrounded?: boolean;
  };
  /**
   * Present on `task_started` for subagent tasks. Names of all tools available
   * to the subagent at task start time, post tool whitelist / MCP discovery
   * / disallowedTools blacklist. Forwarded to SDKTaskStartedMessage.tools.
   *
   * 日本語
   * サブエージェントタスクの `task_started` に付く。タスク開始時にサブエージェントが使えるツール名の一覧で、
   * ツールの許可リスト・MCP の探索・disallowedTools の禁止リストを適用した後のもの。
   * SDKTaskStartedMessage.tools に転送される。
   */
  tools?: string[];
  tasks?: Array<{
    task_id: string;
    task_type: string;
    description: string;
  }>;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  message?: string;
  agent_id?: string;
  request_id?: string;
  request_set_id?: string;
  model_key?: string;
  queue_type?: string;
  queue_count?: number;
  wait_time_ms?: number;
  queue_wait_elapsed_ms?: number;
  queue_max_wait_ms?: number;
  service_available?: boolean;
  decision_reason_type?:
    | 'rule'
    | 'mode'
    | 'subcommandResults'
    | 'permissionPromptTool'
    | 'hook'
    | 'asyncAgent'
    | 'sandboxOverride'
    | 'workingDir'
    | 'safetyCheck'
    | 'classifier'
    | 'repeatedToolCall'
    | 'other';
  decision_reason?: string;
  tool_denial_kind?: ToolPermissionDenialKind;
  /**
   * Present iff `subtype === 'compact_boundary'`. Carries the compaction
   * trigger, pre-/post-token counts, and any preserved-segment anchors so
   * compression-v2 can rehydrate boundary state from the transcript alone.
   *
   * 日本語
   * `subtype === 'compact_boundary'` のときに限り存在する。圧縮のきっかけ、圧縮前後のトークン数、
   * 残した区間のアンカーを持ち、compression-v2 がトランスクリプトだけから境界の状態を復元できるようにする。
   */
  compactMetadata?: CompactMetadata;
  compactUsage?: NonNullableUsage;
  modelRequestIds?: string[];
  agentId?: string;
  /**
   * Persisted compact boundaries set this flag when pruning requires a later
   * active-leaf record whose `compactBoundaryUuid` matches this message.
   * Missing means the legacy, pre-commit-protocol boundary behavior.
   *
   * 日本語
   * 永続化された圧縮境界のうち、古い履歴の切り捨て（pruning）に「後続の active-leaf レコードで
   * `compactBoundaryUuid` がこのメッセージと一致すること」が必要なものに、このフラグを立てる。
   * 未設定なら、コミットプロトコル導入前の古い境界の挙動になる。
   * 【補足】つまり圧縮が途中で失敗した場合に、確定していない境界で履歴を切り捨てないための二段階コミットの仕組み。
   */
  requiresActiveLeafCommit?: boolean;
}

// ---------------------------------------------------------------------------
// ProgressMessage (not persisted)
// ---------------------------------------------------------------------------
// ProgressMessage（永続化されない）

/**
 * A progress message — display-only, never persisted to JSONL.
 *
 * `cleanMessagesForLogging()` filters out all `type === "progress"` messages
 * before persistence. They also don't participate in the parentUuid chain.
 *
 * 日本語
 * 進捗メッセージ。表示専用で、JSONL には決して永続化されない。
 *
 * `cleanMessagesForLogging()` が永続化の前に `type === "progress"` のメッセージをすべて取り除く。
 * parentUuid のチェーンにも参加しない。
 */
export interface ProgressMessage extends MessageBase {
  type: 'progress';
  data: unknown;
  toolUseID?: string;
}

// ---------------------------------------------------------------------------
// AttachmentMessage
// ---------------------------------------------------------------------------
// AttachmentMessage（添付メッセージ）

/**
 * Attachment types recognized by the runtime attachment pipeline.
 *
 * 日本語
 * 実行時の添付（attachment）パイプラインが認識する添付の種類。
 * 【補足】`Attachment['type']` は「Attachment 型の type プロパティの型」を取り出すインデックスアクセス型。
 */
export type AttachmentType = Attachment['type'] | 'hook_error';
// 【補足】`[key: string]: unknown` はインデックスシグネチャで、type 以外の任意のキーを許す（Java の Map に近い）。
export type TranscriptAttachment = {
  type: AttachmentType;
  [key: string]: unknown;
};

/**
 * An attachment message for hook results, memories, or structured output.
 *
 * Attachment messages are retained by the transcript writer. Provider
 * projection decides whether a given attachment contributes model context.
 *
 * 日本語
 * フック結果、メモリ、構造化出力などを運ぶ添付メッセージ。
 *
 * 添付メッセージはトランスクリプトの書き込み側で保持される。ある添付がモデルの文脈（コンテキスト）に
 * 含まれるかどうかは、プロバイダー向け変換（projection）側が決める。
 */
export interface AttachmentMessage extends MessageBase {
  type: 'attachment';
  attachment: TranscriptAttachment;
}

// ---------------------------------------------------------------------------
// ToolUseSummaryMessage
// ---------------------------------------------------------------------------
// ToolUseSummaryMessage（ツール使用の要約）

/**
 * A tool use summary — collapses multiple tool uses into a single
 * summary entry for display purposes.
 *
 * 日本語
 * ツール使用の要約。表示のために、複数のツール使用を 1 つの要約エントリーにまとめる。
 * 【補足】precedingToolUseIds は、まとめた対象の tool_use ID 一覧。
 */
export interface ToolUseSummaryMessage extends MessageBase {
  type: 'tool_use_summary';
  summary: unknown;
  precedingToolUseIds: string[];
}

// ---------------------------------------------------------------------------
// TombstoneMessage
// ---------------------------------------------------------------------------
// TombstoneMessage（削除マーカー）

/**
 * A tombstone message marks assistant content that should be deleted.
 *
 * This is useful for streaming flows that may emit partial assistant content
 * before deciding it should be discarded. The type exists now so runtime and
 * transcript code can evolve without changing the message union later.
 *
 * 日本語
 * トゥームストーン（墓標）メッセージ。削除すべきアシスタントの内容を示す。
 *
 * ストリーミング処理では、部分的なアシスタント内容を出した後で「やはり破棄すべき」と判断することがあり、
 * そうした場合に役立つ。後でメッセージのユニオンを変更せずに実行時・トランスクリプトのコードを発展させられるよう、
 * 型だけ先に用意している。
 */
export interface TombstoneMessage extends MessageBase {
  type: 'tombstone';
  /** The original message content being marked for deletion. （削除対象としてマークされた元のメッセージ内容） */
  message: unknown;
}

// ---------------------------------------------------------------------------
// Message union
// ---------------------------------------------------------------------------
// Message ユニオン

/**
 * The unified runtime message union.
 *
 * The `type` field is the discriminant for all message variants.
 *
 * 日本語
 * 統一された実行時メッセージのユニオン型。
 *
 * `type` フィールドが、すべてのメッセージ種別を見分ける判別子（discriminant）になる。
 * 【補足】`switch (msg.type) { case 'user': ... }` と書けば、各 case 内で msg が該当する型に絞り込まれる。
 */
export type Message =
  | UserMessage
  | AssistantMessage
  | SystemMessage
  | ProgressMessage
  | AttachmentMessage
  | ToolUseSummaryMessage
  | TombstoneMessage;

/**
 * MessageType — the discriminant values of the Message union.
 *
 * 日本語
 * MessageType — Message ユニオンの判別子の値（'user' | 'assistant' | 'system' | 'progress' | 'attachment' |
 * 'tool_use_summary' | 'tombstone'）。`Message['type']` で各種別の type を集めたユニオン型になる。
 */
export type MessageType = Message['type'];
