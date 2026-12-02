/* eslint-disable @typescript-eslint/no-explicit-any */
import type {
  ApprovalModeValue,
  GoalSnapshotV2,
  SubagentConfig,
  McpToolProgressData,
  ShellProgressData,
} from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: 非対話モード（`--output-format json / stream-json`、`--input-format stream-json`）で
// CLI と SDK（TypeScript/Python SDK など外部プロセス）の間をやり取りするメッセージの型定義（ワイヤーフォーマット）。
// Anthropic の Messages API / Claude Agent SDK の形式に寄せており、フィールド名は snake_case。
// 大きく 3 種類:
// 1. データメッセージ CLIMessage（user / assistant / system / result / stream_event）
// 2. 制御メッセージ ControlMessage（control_request / control_response / control_cancel_request）
//    — 権限確認（can_use_tool）、初期化（initialize）、モデル変更などの双方向 RPC
// 3. 実行時に形を判別するための型ガード関数（isXxx）
// 主な利用元: nonInteractive/io/*OutputAdapter.ts（出力）、io/StreamJsonInputReader.ts（入力）、
// nonInteractive/session.ts、nonInteractive/control/**（制御プレーン）。
// 【補足】TypeScript の interface は構造的型付け（形が合えば適合）で、実行時には消える。
// そのため外部から来た JSON の判別には下部の型ガード関数を使う。
// 1 行目の eslint-disable は、型ガードの引数に any を使うためのもの。

/**
 * Annotation for attaching metadata to content blocks
 * （コンテンツブロックにメタデータを付与するための注釈）
 */
export interface Annotation {
  type: string;
  value: string;
}

/**
 * Usage information types
 * （使用量（トークン数）情報の型）
 * 【補足】LLM API のトークン使用量。cache_* はプロンプトキャッシュの作成/読み取りトークン数。
 */
export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  total_tokens?: number;
}

export interface ExtendedUsage extends Usage {
  server_tool_use?: {
    web_search_requests: number;
  };
  service_tier?: string;
  cache_creation?: {
    ephemeral_1h_input_tokens: number;
    ephemeral_5m_input_tokens: number;
  };
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  webSearchRequests: number;
  contextWindow: number;
}

/**
 * Permission denial information
 * （権限拒否の情報）
 * 【補足】result メッセージの permission_denials に、ユーザー/SDK が拒否したツール呼び出しを列挙する。
 */
export interface CLIPermissionDenial {
  tool_name: string;
  tool_use_id: string;
  tool_input: unknown;
}

/**
 * Content block types from Anthropic SDK
 * （Anthropic SDK 由来のコンテンツブロック型）
 * 【補足】メッセージ本文はブロックの配列で、text / thinking（思考過程）/ tool_use（ツール呼び出し要求）/
 * tool_result（ツール実行結果）の 4 種類。type フィールドで判別するユニオン型（判別可能なユニオン）になっている。
 */
export interface TextBlock {
  type: 'text';
  text: string;
  annotations?: Annotation[];
}

export interface ThinkingBlock {
  type: 'thinking';
  thinking: string;
  signature?: string;
  annotations?: Annotation[];
}

export interface ToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: unknown;
  annotations?: Annotation[];
}

export interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content?: string | ContentBlock[];
  is_error?: boolean;
  annotations?: Annotation[];
}

export type ContentBlock =
  | TextBlock
  | ThinkingBlock
  | ToolUseBlock
  | ToolResultBlock;

/**
 * Anthropic SDK Message types
 * （Anthropic SDK のメッセージ型（API レベルの user / assistant メッセージ本体））
 */
export interface APIUserMessage {
  role: 'user';
  content: string | ContentBlock[];
}

export interface APIAssistantMessage {
  id: string;
  type: 'message';
  role: 'assistant';
  model: string;
  content: ContentBlock[];
  stop_reason?: string | null;
  usage: Usage;
}

/**
 * CLI Message wrapper types
 * （CLI メッセージのラッパー型）
 * 【補足】API メッセージを session_id・uuid・parent_tool_use_id（サブエージェント由来なら親の tool_use ID）で包んだもの。
 * 1 つのラッパーが stream-json の 1 行に対応する。
 */
export interface CLIUserMessage {
  type: 'user';
  origin?: { kind: 'human' };
  uuid?: string;
  session_id: string;
  message: APIUserMessage;
  parent_tool_use_id: string | null;
  options?: Record<string, unknown>;
}

export interface CLIAssistantMessage {
  type: 'assistant';
  uuid: string;
  session_id: string;
  message: APIAssistantMessage;
  parent_tool_use_id: string | null;
}

export interface CLISystemMessage {
  type: 'system';
  subtype: string;
  uuid: string;
  session_id: string;
  parent_tool_use_id?: string | null;
  data?: unknown;
  cwd?: string;
  tools?: string[];
  mcp_servers?: Array<{
    name: string;
    status: string;
  }>;
  model?: string;
  permission_mode?: PermissionMode;
  slash_commands?: string[];
  qwen_code_version?: string;
  output_style?: string;
  agents?: string[];
  skills?: string[];
  capabilities?: Record<string, unknown>;
  compact_metadata?: {
    trigger: 'manual' | 'auto';
    pre_tokens: number;
  };
}

export interface CLIResultMessageSuccess {
  type: 'result';
  subtype: 'success';
  uuid: string;
  session_id: string;
  is_error: false;
  duration_ms: number;
  duration_api_ms: number;
  num_turns: number;
  result: string;
  usage: ExtendedUsage;
  modelUsage?: Record<string, ModelUsage>;
  permission_denials: CLIPermissionDenial[];
  [key: string]: unknown;
}

export interface CLIResultMessageError {
  type: 'result';
  subtype: 'error_max_turns' | 'error_during_execution';
  uuid: string;
  session_id: string;
  is_error: true;
  duration_ms: number;
  duration_api_ms: number;
  num_turns: number;
  usage: ExtendedUsage;
  modelUsage?: Record<string, ModelUsage>;
  permission_denials: CLIPermissionDenial[];
  error?: {
    type?: string;
    message: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export type CLIResultMessage = CLIResultMessageSuccess | CLIResultMessageError;

/**
 * Stream event types for real-time message updates
 * （リアルタイムなメッセージ更新のためのストリームイベント型）
 * 【補足】`--include-partial-messages` 指定時に stream_event として送られる差分イベント。
 * message_start → content_block_start → content_block_delta* → content_block_stop → ... → message_stop の順に流れる。
 * tool_progress と goal_state は Qwen Code 独自の拡張イベント。
 */
export interface MessageStartStreamEvent {
  type: 'message_start';
  message: {
    id: string;
    role: 'assistant';
    model: string;
    content: [];
  };
}

export interface ContentBlockStartEvent {
  type: 'content_block_start';
  index: number;
  content_block: ContentBlock;
}

export type ContentBlockDelta =
  | {
      type: 'text_delta';
      text: string;
    }
  | {
      type: 'thinking_delta';
      thinking: string;
    }
  | {
      type: 'input_json_delta';
      partial_json: string;
    };

export interface ContentBlockDeltaEvent {
  type: 'content_block_delta';
  index: number;
  delta: ContentBlockDelta;
}

export interface ContentBlockStopEvent {
  type: 'content_block_stop';
  index: number;
}

export interface MessageStopStreamEvent {
  type: 'message_stop';
}

export interface ToolProgressStreamEvent {
  type: 'tool_progress';
  tool_use_id: string;
  content: McpToolProgressData | ShellProgressData;
}

export interface GoalStateStreamEvent {
  type: 'goal_state';
  goal_state: GoalSnapshotV2;
}

export type StreamEvent =
  | MessageStartStreamEvent
  | ContentBlockStartEvent
  | ContentBlockDeltaEvent
  | ContentBlockStopEvent
  | MessageStopStreamEvent
  | ToolProgressStreamEvent
  | GoalStateStreamEvent;

export interface CLIPartialAssistantMessage {
  type: 'stream_event';
  uuid: string;
  session_id: string;
  event: StreamEvent;
  parent_tool_use_id: string | null;
}

export type PermissionMode = ApprovalModeValue;

/**
 * Permission suggestion for tool use requests
 * TODO: Align with `ToolCallConfirmationDetails`
 *
 * 日本語
 * ツール使用リクエストに対する権限の選択肢。
 * TODO: `ToolCallConfirmationDetails` と整合させる。
 * 【補足】生成は nonInteractive/permission-suggestions.ts の buildPermissionSuggestions()。
 */
export interface PermissionSuggestion {
  type: 'allow' | 'deny' | 'modify';
  label: string;
  description?: string;
  modifiedInput?: unknown;
}

/**
 * Hook callback placeholder for future implementation
 * （将来の実装のためのフックコールバックのプレースホルダー）
 */
export interface HookRegistration {
  event: string;
  callback_id: string;
}

/**
 * Hook callback result placeholder for future implementation
 * （将来の実装のためのフックコールバック結果のプレースホルダー）
 */
export interface HookCallbackResult {
  shouldSkip?: boolean;
  shouldInterrupt?: boolean;
  suppressOutput?: boolean;
  message?: string;
}

export interface CLIControlInterruptRequest {
  subtype: 'interrupt';
}

/**
 * Continue the most recent unfinished turn from existing history without
 * sending a new user message. The reply reports whether a continuation was
 * accepted; the resumed turn's output then flows as regular stream messages.
 *
 * 日本語
 * 新しいユーザーメッセージを送らずに、既存の履歴から最後の未完了ターンを続行する。
 * 応答は続行が受理されたかどうかを報告し、再開されたターンの出力はその後、通常のストリームメッセージとして流れる。
 */
export interface CLIControlContinueLastTurnRequest {
  subtype: 'continue_last_turn';
}

// 【補足】CLI → SDK 方向の権限確認リクエスト。SDK 側の canUseTool コールバックで許可/拒否を判断してもらう。
export interface CLIControlPermissionRequest {
  subtype: 'can_use_tool';
  tool_name: string;
  tool_use_id: string;
  input: unknown;
  permission_suggestions: PermissionSuggestion[] | null;
  blocked_path: string | null;
}

/**
 * Wire format for SDK MCP server config in initialization request.
 * The actual Server instance stays in the SDK process.
 *
 * 日本語
 * 初期化リクエスト内の SDK MCP サーバー設定のワイヤーフォーマット。
 * 実際の Server インスタンスは SDK プロセス内に留まる（CLI からは制御プレーン経由の mcp_message で呼び出す）。
 */
export interface SDKMcpServerConfig {
  type: 'sdk';
  name: string;
}

/**
 * Wire format for external MCP server config in initialization request.
 * Represents stdio/SSE/HTTP/TCP transports that must run in the CLI process.
 *
 * 日本語
 * 初期化リクエスト内の外部 MCP サーバー設定のワイヤーフォーマット。
 * CLI プロセス側で動かす必要がある stdio/SSE/HTTP/TCP トランスポートを表す。
 * 【補足】command/args なら stdio、url なら SSE、httpUrl なら Streamable HTTP、tcp なら TCP 接続【推測】。
 */
export interface CLIMcpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  httpUrl?: string;
  headers?: Record<string, string>;
  tcp?: string;
  timeout?: number;
  versionNegotiation?: 'auto' | 'legacy';
  appResourceMaxBytes?: number;
  appResourceTimeoutMs?: number;
  trust?: boolean;
  description?: string;
  includeTools?: string[];
  excludeTools?: string[];
  extensionName?: string;
  oauth?: {
    enabled?: boolean;
    clientId?: string;
    clientSecret?: string;
    authorizationUrl?: string;
    tokenUrl?: string;
    scopes?: string[];
    audiences?: string[];
    redirectUri?: string;
    tokenParamName?: string;
    registrationUrl?: string;
  };
  authProviderType?:
    | 'dynamic_discovery'
    | 'google_credentials'
    | 'service_account_impersonation';
  targetAudience?: string;
  targetServiceAccount?: string;
}

// 【補足】SDK → CLI 方向の最初の制御リクエスト。フック・MCP サーバー・サブエージェント・推論エフォート等を設定する。
export interface CLIControlInitializeRequest {
  subtype: 'initialize';
  hooks?: HookRegistration[] | null;
  timeout?: {
    canUseTool?: number;
  };
  /**
   * SDK MCP servers config
   * These are MCP servers running in the SDK process, connected via control plane.
   * External MCP servers are configured separately in settings, not via initialization.
   *
   * 日本語
   * SDK MCP サーバーの設定。これらは SDK プロセス内で動作し、制御プレーン経由で接続される MCP サーバー。
   * 外部 MCP サーバーは初期化ではなく設定（settings）で別途構成される。
   * 【注意: 実装との差異】直後に mcpServers フィールドがあり、外部 MCP サーバーも初期化リクエストで渡せる。
   * また Omit の対象 'instance' は SDKMcpServerConfig に存在しないため、実質 SDKMcpServerConfig と同じ型。
   */
  sdkMcpServers?: Record<string, Omit<SDKMcpServerConfig, 'instance'>>;
  /**
   * External MCP servers that the SDK wants the CLI to manage.
   * These run outside the SDK process and require CLI-side transport setup.
   *
   * 日本語
   * SDK が CLI に管理を任せたい外部 MCP サーバー。
   * SDK プロセスの外で動作し、CLI 側でのトランスポート設定が必要。
   */
  mcpServers?: Record<string, CLIMcpServerConfig>;
  agents?: SubagentConfig[];
  /**
   * Initial reasoning effort tier: 'low' | 'medium' | 'high' | 'xhigh' | 'max'.
   * Applied at session start via config.setReasoningEffort().
   *
   * 日本語
   * 初期の推論エフォート段階: 'low' | 'medium' | 'high' | 'xhigh' | 'max'。
   * セッション開始時に config.setReasoningEffort() で適用される。
   */
  effort?: string;
  workflowMode?: boolean;
}

export interface CLIControlSetPermissionModeRequest {
  subtype: 'set_permission_mode';
  mode: PermissionMode;
}

export interface CLIHookCallbackRequest {
  subtype: 'hook_callback';
  callback_id: string;
  input: unknown;
  tool_use_id: string | null;
}

export interface CLIControlMcpMessageRequest {
  subtype: 'mcp_message';
  server_name: string;
  message: {
    jsonrpc?: string;
    method: string;
    params?: Record<string, unknown>;
    id?: string | number | null;
  };
}

export interface CLIControlSetModelRequest {
  subtype: 'set_model';
  model: string;
}

export interface CLIControlSetEffortRequest {
  subtype: 'set_effort';
  effort: string;
}

export interface CLIControlGetWorkflowModeRequest {
  subtype: 'get_workflow_mode';
}

export interface CLIControlSetWorkflowModeRequest {
  subtype: 'set_workflow_mode';
  enabled: boolean;
}

export interface CLIControlGetAvailableModelsRequest {
  subtype: 'get_available_models';
}

export interface CLIControlGetUsageInfoRequest {
  subtype: 'get_usage_info';
  range?: 'today' | 'week' | 'month' | 'all';
}

export interface CLIControlMcpStatusRequest {
  subtype: 'mcp_server_status';
}

export interface CLIControlSupportedCommandsRequest {
  subtype: 'supported_commands';
}

export interface CLIControlGetContextUsageRequest {
  subtype: 'get_context_usage';
  show_details?: boolean;
}

// 【補足】制御リクエストの本体。subtype フィールドで種類を判別する（ControlDispatcher が subtype ごとに各コントローラーへ振り分ける）。
export type ControlRequestPayload =
  | CLIControlInterruptRequest
  | CLIControlContinueLastTurnRequest
  | CLIControlPermissionRequest
  | CLIControlInitializeRequest
  | CLIControlSetPermissionModeRequest
  | CLIHookCallbackRequest
  | CLIControlMcpMessageRequest
  | CLIControlSetModelRequest
  | CLIControlSetEffortRequest
  | CLIControlGetWorkflowModeRequest
  | CLIControlSetWorkflowModeRequest
  | CLIControlMcpStatusRequest
  | CLIControlSupportedCommandsRequest
  | CLIControlGetContextUsageRequest
  | CLIControlGetAvailableModelsRequest
  | CLIControlGetUsageInfoRequest;

// 【補足】制御リクエストの封筒。request_id で対応する control_response を突き合わせる（非同期 RPC）。
export interface CLIControlRequest {
  type: 'control_request';
  request_id: string;
  request: ControlRequestPayload;
}

/**
 * Permission approval result
 * （権限承認の結果）
 */
export interface PermissionApproval {
  allowed: boolean;
  reason?: string;
  modifiedInput?: unknown;
}

export interface ControlResponse {
  subtype: 'success';
  request_id: string;
  response: unknown;
}

export interface ControlErrorResponse {
  subtype: 'error';
  request_id: string;
  error: string | { message: string; [key: string]: unknown };
}

export interface CLIControlResponse {
  type: 'control_response';
  response: ControlResponse | ControlErrorResponse;
}

// 【補足】処理中の制御リクエスト（request_id）の取り消し要求。
export interface ControlCancelRequest {
  type: 'control_cancel_request';
  request_id?: string;
}

export type ControlMessage =
  | CLIControlRequest
  | CLIControlResponse
  | ControlCancelRequest;

/**
 * Union of all CLI message types
 * （すべての CLI メッセージ型のユニオン）
 */
export type CLIMessage =
  | CLIUserMessage
  | CLIAssistantMessage
  | CLISystemMessage
  | CLIResultMessage
  | CLIPartialAssistantMessage;

/**
 * Type guard functions for message discrimination
 * （メッセージを判別するための型ガード関数）
 * 【補足】`msg is T` を返す関数で、true のとき呼び出し側で msg が T 型に絞り込まれる。
 * type だけでなく必須フィールドの存在（`'uuid' in msg` など）も確認し、不完全な JSON を弾く。
 */

export function isCLIUserMessage(msg: any): msg is CLIUserMessage {
  return (
    msg && typeof msg === 'object' && msg.type === 'user' && 'message' in msg
  );
}

export function isCLIAssistantMessage(msg: any): msg is CLIAssistantMessage {
  return (
    msg &&
    typeof msg === 'object' &&
    msg.type === 'assistant' &&
    'uuid' in msg &&
    'message' in msg &&
    'session_id' in msg &&
    'parent_tool_use_id' in msg
  );
}

export function isCLISystemMessage(msg: any): msg is CLISystemMessage {
  return (
    msg &&
    typeof msg === 'object' &&
    msg.type === 'system' &&
    'subtype' in msg &&
    'uuid' in msg &&
    'session_id' in msg
  );
}

export function isCLIResultMessage(msg: any): msg is CLIResultMessage {
  return (
    msg &&
    typeof msg === 'object' &&
    msg.type === 'result' &&
    'subtype' in msg &&
    'duration_ms' in msg &&
    'is_error' in msg &&
    'uuid' in msg &&
    'session_id' in msg
  );
}

export function isCLIPartialAssistantMessage(
  msg: any,
): msg is CLIPartialAssistantMessage {
  return (
    msg &&
    typeof msg === 'object' &&
    msg.type === 'stream_event' &&
    'uuid' in msg &&
    'session_id' in msg &&
    'event' in msg &&
    'parent_tool_use_id' in msg
  );
}

export function isControlRequest(msg: any): msg is CLIControlRequest {
  return (
    msg &&
    typeof msg === 'object' &&
    msg.type === 'control_request' &&
    'request_id' in msg &&
    'request' in msg
  );
}

export function isControlResponse(msg: any): msg is CLIControlResponse {
  return (
    msg &&
    typeof msg === 'object' &&
    msg.type === 'control_response' &&
    'response' in msg
  );
}

export function isControlCancel(msg: any): msg is ControlCancelRequest {
  return (
    msg &&
    typeof msg === 'object' &&
    msg.type === 'control_cancel_request' &&
    'request_id' in msg
  );
}

/**
 * Content block type guards
 * （コンテンツブロックの型ガード）
 */

export function isTextBlock(block: any): block is TextBlock {
  return block && typeof block === 'object' && block.type === 'text';
}

export function isThinkingBlock(block: any): block is ThinkingBlock {
  return block && typeof block === 'object' && block.type === 'thinking';
}

export function isToolUseBlock(block: any): block is ToolUseBlock {
  return block && typeof block === 'object' && block.type === 'tool_use';
}

export function isToolResultBlock(block: any): block is ToolResultBlock {
  return block && typeof block === 'object' && block.type === 'tool_result';
}
