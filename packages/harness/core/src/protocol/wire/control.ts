/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Control protocol (bidirectional CLI ↔ SDK requests outside the agentic
 * loop): permission prompts, model switches, MCP management, hooks, etc.
 *
 * Wire envelope is `control_request` / `control_response` /
 * `control_cancel_request` / `control_cancel`. Inner request payloads are
 * discriminated by `type` (with some legacy `subtype` variants).
 *
 * 日本語
 * 制御プロトコル（control protocol）: エージェントループ（agentic loop）の外側で CLI ↔ SDK が双方向に送り合う要求。
 * 権限確認、モデル切り替え、MCP 管理、フックなど。
 * ワイヤー上の外枠（envelope）は `control_request` / `control_response` /
 * `control_cancel_request` / `control_cancel`。内側の要求ペイロードは `type` で判別する（一部は旧形式の `subtype`）。
 *
 * 【補足】このファイルの役割と通信の流れ（JSON-RPC に似た「要求 ID 付きの要求/応答」方式）:
 * 1. 送信側が `{ type: 'control_request', request_id, request: {...} }` を 1 行の JSON で送る
 * 2. 受信側は処理後、同じ request_id を持つ `{ type: 'control_response', response: { subtype: 'success' | 'error', ... } }` を返す
 * 3. 途中で不要になった要求は `control_cancel_request` で取り消せる
 * 例: CLI がツール実行前に SDK へ `can_use_tool` を送り、SDK 側のユーザー判断（PermissionResult）を応答で受け取る。
 * 逆に SDK から CLI へ `initialize`・`set_model`・`interrupt` などを送る。
 * 型名が `type` と `subtype` の 2 系統あるのは、旧形式（subtype）との後方互換を保つため。
 * 最後の StdoutMessage は CLI の標準出力に流れうる全メッセージのユニオン。
 */
import type { JSONRPCMessage } from '@modelcontextprotocol/client';
import type { HookEvent, HookInput } from './hooks.js';
import type { McpServerStatus, McpSetServersResult, McpServerStatusConfig, McpServerConfigForProcessTransport, OAuthToken } from './mcp.js';
import type { PermissionMode, PermissionUpdate } from './permissions.js';
import type { SDKMessage } from './messages.js';
import type { AgentDefinition, AgentInfo } from './agents.js';
import type { AccountInfo, FastModeState, ModelInfo, SlashCommand, SdkPluginConfig } from './common.js';
export type SDKControlRequest = {
    type: 'control_request';
    request_id: string;
    request: SDKControlRequestInner;
};
type ControlSuccessResponse = {
    subtype: 'success';
    request_id: string;
    response?: Record<string, unknown>;
};
type ControlErrorResponse = {
    subtype: 'error';
    request_id: string;
    error: string;
    pending_permission_requests?: SDKControlRequest[];
};
export type SDKControlResponse = {
    type: 'control_response';
    response: ControlSuccessResponse | ControlErrorResponse;
};
export type SDKControlCancelRequest = {
    type: 'control_cancel_request' | 'control_cancel';
    request_id: string;
};
export type SDKControlInterruptRequest = {
    type: 'interrupt';
};
// 【補足】ツール承認 UI に渡す追加情報。`Record<string, unknown> & {...}` は「任意のキーを持てる辞書」に
// よく使うキー（type・title・計画ファイル情報など）を型付きで足したもの。
export type SDKControlConfirmationDetails = Record<string, unknown> & {
    type?: string;
    title?: string;
    planPath?: string;
    planContent?: string;
};
// 【補足】ツール実行の許可要求（CLI → SDK）。旧形式 `subtype: 'can_use_tool'` と新形式
// `type: 'permission_response'` の 2 つの形があり、フィールド名も一部異なる（input / tool_input、
// permission_suggestions / suggestions）。permission_suggestions は「今後は常に許可」などの選択肢として
// 提示できる権限更新の候補。
export type SDKControlPermissionRequest = {
    subtype: 'can_use_tool';
    tool_name: string;
    input: Record<string, unknown>;
    permission_suggestions?: PermissionUpdate[];
    blocked_path?: string;
    decision_reason?: string;
    title?: string;
    display_name?: string;
    description?: string;
    tool_use_id: string;
    agent_id?: string;
    /** Rich confirmation details for tool-specific approval UX. （ツールごとの承認 UI 向けの詳しい確認情報） */
    details?: SDKControlConfirmationDetails;
    /** ExitPlanMode plan path on disk (when tool_name === 'ExitPlanMode'). （ExitPlanMode の計画ファイルのディスク上のパス。tool_name が 'ExitPlanMode' のとき） */
    plan_path?: string;
    /** ExitPlanMode plan body (when tool_name === 'ExitPlanMode'). （ExitPlanMode の計画本文。tool_name が 'ExitPlanMode' のとき） */
    plan_content?: string;
} | {
    type: 'permission_response';
    tool_name: string;
    tool_input: Record<string, unknown>;
    suggestions?: PermissionUpdate[];
    blocked_path?: string;
    decision_reason?: string;
    title?: string;
    display_name?: string;
    description?: string;
    tool_use_id: string;
    agent_id?: string;
    details?: SDKControlConfirmationDetails;
    plan_path?: string;
    plan_content?: string;
};
/**
 * Wire form of MCP server config sent by SDK in `initialize` and
 * `mcp_set_servers` requests. Excludes the in-process variant
 * (`McpSdkServerConfigWithInstance`) because that carries a runtime
 * `McpServer` instance — the SDK substitutes a `McpSdkServerConfig`
 * (just `{ type: 'sdk', name }`) on the wire and registers the instance
 * locally.
 *
 * 日本語
 * SDK が `initialize` と `mcp_set_servers` 要求で送る MCP サーバー設定のワイヤー形式。
 * プロセス内で動く版（`McpSdkServerConfigWithInstance`）は実行時の `McpServer` インスタンスを持つため含めない。
 * SDK はワイヤー上では代わりに `McpSdkServerConfig`（`{ type: 'sdk', name }` だけ）を送り、インスタンスは手元に登録する。
 */
export type ControlMcpServerConfig = McpServerConfigForProcessTransport | McpServerStatusConfig;
// 【補足】セッション開始時に SDK → CLI へ最初に送る初期化要求。モデル・作業ディレクトリ・許可/禁止ツール・
// MCP サーバー・サブエージェント・システムプロンプト・権限モードなどをまとめて渡す。
// hooks はイベント種別ごとに「SDK 側で登録したコールバックの ID 一覧」を渡し、フック発火時に CLI が
// hook_callback 要求でその ID を指定して SDK に実行を依頼する。
// `Partial<Record<HookEvent, ...>>` は「全イベント名をキーに持つ辞書」の各キーを省略可能にした型。
// 応答は下の SDKControlInitializeResponse（コマンド・エージェント・モデル一覧など）。
export type SDKControlInitializeRequest = {
    type: 'initialize';
    model?: string;
    cwd?: string;
    allowedTools?: string[];
    disallowedTools?: string[];
    mcpServers?: Record<string, ControlMcpServerConfig>;
    agents?: Record<string, AgentDefinition>;
    plugins?: SdkPluginConfig[];
    systemPrompt?: string;
    appendSystemPrompt?: string;
    excludeDynamicSections?: boolean;
    permissionMode?: PermissionMode;
    maxThinkingTokens?: number;
    enableFileCheckpointing?: boolean;
    sdkMcpServers?: string[];
    jsonSchema?: Record<string, unknown>;
    promptSuggestions?: boolean;
    agentProgressSummaries?: boolean;
    hooks?: Partial<Record<HookEvent, Array<{
        hookCallbackIds: string[];
        timeout?: number;
        matcher?: string;
    }>>>;
    /**
     * Scene identifier for model filtering (e.g. 'quest', 'assistant').
     * @deprecated The SDK no longer sends this field; scene is now driven by
     * the `ENV_SCENE` environment variable at CLI process boot. Kept for
     * backward compatibility with older SDK versions.
     *
     * 日本語
     * モデルの絞り込みに使うシーン識別子（例: 'quest', 'assistant'）。
     * 非推奨: SDK はもうこのフィールドを送らない。シーンは CLI プロセス起動時の環境変数 `ENV_SCENE` で決まる。
     * 古い SDK との後方互換のためだけに残している。
     */
    scene?: string;
};
export type SDKControlSetPermissionModeRequest = {
    type: 'set_permission_mode';
    mode: PermissionMode;
};
export type SDKControlSetModelRequest = {
    type: 'set_model';
    model: string;
};
// 【補足】LLM 呼び出しの「用途」の列挙。get_model_policy 要求で CLI が SDK に伝え、SDK（ホスト）は用途ごとに
// 使うモデルを変えられる（例: タイトル生成は安いモデル、主対話は高性能モデル）。
// TypeScript では enum の代わりに「`as const` 付きオブジェクト ＋ 同名の型」で列挙を表すことが多い。
// `as const` で各値がリテラル型（'main' など）として固定され、下の
// `(typeof X)[keyof typeof X]` で「値のユニオン型 'main' | 'plan' | ...」を取り出している。
// 同名の const と type を並べられるのは、TypeScript では値と型の名前空間が別だから（Java には無い仕組み）。
// 各値の中国語 JSDoc の訳: Main=主対話の LLM 呼び出し、Plan=計画フェーズの呼び出し、Task=サブタスク実行、
// Compact=コンテキスト圧縮/要約、Title=タイトル生成、Suggestion=プロンプト候補の生成、
// Generate=独立した生成（対話モード以外）、HookPrompt=フックのプロンプト実行、Subagent=サブエージェント呼び出し、
// WebFetch=WebFetch ツールが起こす LLM 呼び出し、ImageGen=ImageGen ツールが起こす LLM 呼び出し、
// Compression=コンテキスト圧縮が起こす LLM 呼び出し、Utility=補助的な呼び出し（その他すべての受け皿）。
export const QoderModelPurpose = {
    /** 主对话 LLM 调用 */
  Main: 'main',
    /** 规划阶段调用 */
  Plan: 'plan',
    /** 子任务执行 */
  Task: 'task',
    /** 上下文压缩/摘要 */
  Compact: 'compact',
    /** 标题生成 */
  Title: 'title',
    /** 提示建议生成 */
  Suggestion: 'suggestion',
    /** 独立生成（非对话模式） */
  Generate: 'generate',
    /** Hook prompt 执行 （フックのプロンプト実行） */
  HookPrompt: 'hook_prompt',
    /** 子代理（subagent）调用 （サブエージェントの呼び出し） */
  Subagent: 'subagent',
    /** WebFetch 工具触发的 LLM 调用 （WebFetch ツールが起こす LLM 呼び出し） */
  WebFetch: 'web_fetch',
    /** ImageGen 工具触发的 LLM 调用 （ImageGen ツールが起こす LLM 呼び出し） */
  ImageGen: 'image_gen',
    /** 上下文压缩触发的 LLM 调用 */
  Compression: 'compression',
    /** 辅助性调用（兜底） */
  Utility: 'utility',
} as const;
export type QoderModelPurpose = (typeof QoderModelPurpose)[keyof typeof QoderModelPurpose];
/**
 * CLI sends this before each LLM request to ask the SDK which model to use.
 * The SDK delegates to the host's `resolveModel` callback.
 *
 * 日本語
 * CLI は LLM リクエストのたびに、どのモデルを使うべきかをこの要求で SDK に問い合わせる。
 * SDK はホスト（SDK を組み込んだアプリ）の `resolveModel` コールバックに判断を委ねる。
 *
 * 【補足】CLI 側の送信元は packages/harness/core/src/core/model-policy.ts。
 * retry は失敗後の再試行時に「何回目か・直前のエラー・直前のモデル」を伝え、ホストが別モデルへ
 * フォールバックする判断に使える。
 */
export type SDKControlGetModelPolicyRequest = {
    type: 'get_model_policy';
    /** The purpose of this LLM request. （この LLM リクエストの用途） */
    purpose: QoderModelPurpose;
    /** Current session ID. （現在のセッション ID） */
    sessionId: string;
    /** Current conversation turn index. （現在の会話ターン番号） */
    turnIndex: number;
    /** Current agent ID (for subagent scenarios). （現在のエージェント ID。サブエージェントの場合に使う） */
    agentId?: string;
    /** Context window usage ratio (0~1). （コンテキストウィンドウの使用率。0〜1） */
    contextUsage?: number;
    /** Estimated input token count for this prompt. （このプロンプトの推定入力トークン数） */
    estimatedInputTokens?: number;
    /** Estimated output token count for this prompt. （このプロンプトの推定出力トークン数） */
    estimatedOutputTokens?: number;
    /** Retry information when retrying after a failure. （失敗後に再試行するときの情報） */
    retry?: {
        attempt: number;
        lastError: string;
        lastModelId: string;
    };
    /** Currently available models. Provided by CLI on each request. （現在利用可能なモデル一覧。リクエストごとに CLI が付ける） */
    models?: ModelInfo[];
};
/**
 * SDK responds with the model the CLI should use for this request.
 *
 * 日本語
 * SDK は、このリクエストで CLI が使うべきモデルを応答する。
 */
export type SDKControlGetModelPolicyResponse = {
    type: 'get_model_policy';
    /** The model to use for this request. （このリクエストで使うモデル） */
    model: string;
    /** Optional parameter overrides (temperature, max_tokens, etc.). （任意のパラメータ上書き。temperature や max_tokens など） */
    parameters?: Record<string, unknown>;
    /**
     * Optional per-call BYOK credential payload. When present, the CLI
     * dispatches the LLM request through the third-party provider using
     * the supplied API key instead of the default upstream.
     *
     * 日本語
     * 呼び出しごとの BYOK（Bring Your Own Key: ユーザー自身の API キー）資格情報（任意）。
     * これがあると CLI は既定の上流サービスではなく、渡された API キーで第三者プロバイダー経由で LLM リクエストを送る。
     */
    custom_model?: CustomModel;
};
export type SDKControlSetMaxThinkingTokensRequest = {
    type: 'set_max_thinking_tokens';
    max_thinking_tokens: number | null;
};
export type SDKControlMcpStatusRequest = {
    type: 'mcp_status';
};
export type SDKControlGetContextUsageRequest = {
    type: 'get_context_usage';
};
export type SDKControlAccountInfoRequest = {
    type: 'account_info';
};
export type SDKHookCallbackRequest = {
    subtype: 'hook_callback';
    callback_id: string;
    input: HookInput;
    tool_use_id?: string;
} | {
    type: 'hook_callback';
    hook_id: string;
    hook_event: HookEvent;
    input: HookInput;
    tool_use_id?: string;
};
export type SDKControlMcpMessageRequest = {
    subtype: 'mcp_message';
    server_name: string;
    message: JSONRPCMessage;
} | {
    type: 'mcp_message';
    server_name: string;
    message: JSONRPCMessage;
};
export type SDKControlRewindFilesRequest = {
    type: 'rewind_files';
    user_message_id: string;
    dry_run?: boolean;
};
export type SDKControlCancelAsyncMessageRequest = {
    type: 'cancel_async_message';
    message_id: string;
};
export type SDKControlSeedReadStateRequest = {
    type: 'seed_read_state';
    path: string;
    mtime: number;
};
export type SDKControlMcpSetServersRequest = {
    type: 'mcp_set_servers';
    servers: Record<string, ControlMcpServerConfig>;
};
export type SDKControlReloadPluginsRequest = {
    type: 'reload_plugins';
};
export type SDKControlMcpReconnectRequest = {
    type: 'mcp_reconnect';
    serverName: string;
};
export type SDKControlMcpToggleRequest = {
    type: 'mcp_toggle';
    serverName: string;
    enabled: boolean;
};
export type SDKControlApplyFlagSettingsRequest = {
    type: 'apply_flag_settings';
    settings: Record<string, unknown>;
};
export type SDKControlGetSettingsRequest = {
    type: 'get_settings';
};
export type SDKControlElicitationRequest = {
    subtype: 'elicitation';
    mcp_server_name: string;
    message: string;
    mode?: 'form' | 'url';
    url?: string;
    elicitation_id?: string;
    requested_schema?: Record<string, unknown>;
    title?: string;
    display_name?: string;
    description?: string;
} | {
    type: 'elicitation_response';
    elicitation_id: string;
    prompt: string;
    options?: string[];
    tool_use_id?: string;
};
export type SDKControlStopTaskRequest = {
    type: 'stop_task';
    task_id: string;
};
export type SDKControlEndSessionRequest = {
    type: 'end_session';
    reason?: string;
};
export type SDKControlChannelEnableRequest = {
    type: 'channel_enable';
    channel: string;
    enabled: boolean;
};
/**
 * SDK requests the CLI's BYOK (Bring Your Own Key) configuration.
 * The CLI responds with the server-side provider/model catalog.
 *
 * 日本語
 * SDK が CLI の BYOK（Bring Your Own Key: ユーザーが自分の API キーを持ち込む方式）設定を要求する。
 * CLI はサーバー側にあるプロバイダー/モデルのカタログで応答する。
 */
export type SDKControlGetByokConfigRequest = {
    type: 'get_byok_config';
};
/**
 * Response to `get_byok_config`. Contains the BYOK provider catalog
 * from the server.
 *
 * 日本語
 * `get_byok_config` への応答。サーバーから取得した BYOK プロバイダーのカタログを含む。
 */
export type SDKControlGetByokConfigResponse = {
    providers: BYOKProviderInfo[];
};
/** A third-party LLM provider in the BYOK catalog. （BYOK カタログに載っている第三者 LLM プロバイダー 1 件） */
export type BYOKProviderInfo = {
    /** Provider identifier, e.g. "openai", "deepseek" （プロバイダー識別子） */
    key: string;
    /** Display name (may be localized object or plain string) （表示名。多言語化オブジェクトの場合もあれば素の文字列の場合もある） */
    display_name: string;
    /** URL where the user can obtain an API key （ユーザーが API キーを取得できる URL） */
    api_key_url: string;
    /** Base URL for inference requests （推論リクエストの送信先ベース URL） */
    url: string;
    /** Fields the user must fill in （ユーザーが入力すべき項目） */
    fields: BYOKFieldInfo[];
    /** Model groups offered by this provider （このプロバイダーが提供するモデルのグループ） */
    types: BYOKModelTypeInfo[];
};
/** A required field for a BYOK provider (e.g. "api_key"). （BYOK プロバイダーに必要な入力項目。例: "api_key"） */
export type BYOKFieldInfo = {
    key: string;
    display_name: string;
    type: string;
    /** Whether the user must fill this field. （ユーザーがこの項目を必ず入力する必要があるか） */
    mandatory?: boolean;
};
/** A model group within a provider (e.g. "Chat", "Reasoning"). （プロバイダー内のモデルグループ。例: "Chat", "Reasoning"） */
export type BYOKModelTypeInfo = {
    /** Group identifier, e.g. "cp" (coding plan), "tp" (token plan), "pg" (pay-as-you-go). （グループ識別子。例: "cp"=コーディングプラン、"tp"=トークンプラン、"pg"=従量課金） */
    key?: string;
    display_name: string;
    models: BYOKModelInfo[];
};
/** A specific model offered by a BYOK provider. （BYOK プロバイダーが提供する個々のモデル） */
// 【補足】is_vl は画像入力（Vision-Language）対応、is_reasoning は推論（思考）モデルか、format は API 形式、
// max_input_tokens は入力の上限トークン数。
export type BYOKModelInfo = {
    key: string;
    display_name: string;
    is_vl: boolean;
    is_reasoning: boolean;
    format: string;
    max_input_tokens: number;
    /** Explicit reasoning effort levels supported. （明示的に指定できる推論 effort レベルの一覧） */
    efforts?: string[];
    /** Whether this model supports disabling thinking explicitly. （このモデルが思考の明示的な無効化に対応しているか） */
    supports_disabled?: boolean;
};
/**
 * Per-call BYOK credential payload returned by `resolveModel`.
 *
 * Defined in the SDK protocol module so public npm builds do not depend on
 * internal protocol packages. When the host attaches
 * `custom_model` to a `ModelPolicyResult`, the SDK forwards it to the CLI
 * on the wire so the CLI dispatches the LLM call through the third-party
 * provider with the supplied API key.
 *
 * NOTE: `style` defaults to `"openai"` — the SDK fills the default before
 * forwarding to the CLI, so the CLI always receives an explicit value.
 *
 * 日本語
 * `resolveModel` が返す、呼び出しごとの BYOK 資格情報。
 * 公開 npm ビルドが内部プロトコルパッケージに依存しないよう、SDK のプロトコルモジュールで定義している。
 * ホストが `ModelPolicyResult` に `custom_model` を付けると、SDK はそれをワイヤー経由で CLI に転送し、
 * CLI は渡された API キーを使って第三者プロバイダー経由で LLM を呼び出す。
 * 注意: `style` の既定値は `"openai"`。SDK が CLI へ転送する前に既定値を埋めるので、CLI は常に明示的な値を受け取る。
 *
 * 【補足】api_key は秘密情報なので、ログ出力などで漏らさないよう扱いに注意が必要。
 */
export type CustomModel = {
    /** BYOK provider identifier, e.g. "openai", "deepseek", "kimi". （BYOK プロバイダー識別子） */
    provider: string;
    /** User-provided third-party API key. （ユーザーが用意した第三者サービスの API キー） */
    api_key: string;
    /** Third-party model identifier, typically matching the outer model value. （第三者側のモデル識別子。通常は外側の model の値と同じ） */
    model?: string;
    /** Optional provider base URL override. （プロバイダーのベース URL の上書き。任意） */
    url?: string;
    /** Provider wire format. The SDK defaults this to "openai" before forwarding. （プロバイダーの API 形式。SDK が転送前に既定値 "openai" を埋める） */
    style?: string;
};
export type SDKControlMcpInjectTokenRequest = {
    type: 'mcp_inject_token';
    serverName: string;
    token: OAuthToken;
};
export type SDKControlMcpAuthenticateRequest = {
    type: 'mcp_authenticate';
    serverName: string;
    redirectUri?: string;
};
export type SDKControlMcpOAuthCallbackUrlRequest = {
    type: 'mcp_oauth_callback_url';
    serverName: string;
    callbackUrl: string;
};
export type SDKControlMcpClearAuthRequest = {
    type: 'mcp_clear_auth';
    serverName: string;
};
// 【補足】control_request の中身になりうる全要求のユニオン。受信側は `type`（旧形式は `subtype`）を見て
// switch で処理を振り分ける。新しい制御要求を追加するときはここにも型を足す必要がある。
export type SDKControlRequestInner = SDKControlInterruptRequest | SDKControlPermissionRequest | SDKControlInitializeRequest | SDKControlSetPermissionModeRequest | SDKControlSetModelRequest | SDKControlSetMaxThinkingTokensRequest | SDKControlMcpStatusRequest | SDKControlGetContextUsageRequest | SDKControlGetModelPolicyRequest | SDKControlAccountInfoRequest | SDKHookCallbackRequest | SDKControlMcpMessageRequest | SDKControlRewindFilesRequest | SDKControlCancelAsyncMessageRequest | SDKControlSeedReadStateRequest | SDKControlMcpSetServersRequest | SDKControlReloadPluginsRequest | SDKControlMcpReconnectRequest | SDKControlMcpToggleRequest | SDKControlApplyFlagSettingsRequest | SDKControlGetSettingsRequest | SDKControlElicitationRequest | SDKControlStopTaskRequest | SDKControlEndSessionRequest | SDKControlChannelEnableRequest | SDKControlMcpInjectTokenRequest | SDKControlMcpAuthenticateRequest | SDKControlMcpOAuthCallbackUrlRequest | SDKControlMcpClearAuthRequest | SDKControlGetByokConfigRequest;
export type SDKControlInitializeResponse = {
    commands: SlashCommand[];
    agents: AgentInfo[];
    output_style: string;
    available_output_styles: string[];
    models: ModelInfo[];
    account: AccountInfo;
    fast_mode_state?: FastModeState;
};
// 【補足】get_context_usage への応答。コンテキストウィンドウの使用状況を、カテゴリ別（システムプロンプト・
// ツール定義・メモリファイル・MCP ツール・スキル・会話メッセージ等）のトークン数で返す。
// gridRows はマス目状の使用率表示（/context コマンドの可視化）用のデータ、autoCompactThreshold は
// 自動圧縮（auto compact）が走る閾値、apiUsage は直近の API 呼び出しの実測トークン数（無ければ null）。
export type SDKControlGetContextUsageResponse = {
    categories: Array<{
        name: string;
        tokens: number;
        color: string;
        isDeferred?: boolean;
    }>;
    totalTokens: number;
    maxTokens: number;
    rawMaxTokens: number;
    percentage: number;
    gridRows: Array<Array<{
        color: string;
        isFilled: boolean;
        categoryName: string;
        tokens: number;
        percentage: number;
        squareFullness: number;
    }>>;
    model: string;
    memoryFiles: Array<{
        path: string;
        type: string;
        tokens: number;
    }>;
    mcpTools: Array<{
        name: string;
        serverName: string;
        tokens: number;
        isLoaded?: boolean;
    }>;
    deferredBuiltinTools?: Array<{
        name: string;
        tokens: number;
        isLoaded: boolean;
    }>;
    systemTools?: Array<{
        name: string;
        tokens: number;
    }>;
    systemPromptSections?: Array<{
        name: string;
        tokens: number;
    }>;
    agents: Array<{
        agentType: string;
        source: string;
        tokens: number;
    }>;
    slashCommands?: {
        totalCommands: number;
        includedCommands: number;
        tokens: number;
    };
    skills?: {
        totalSkills: number;
        includedSkills: number;
        tokens: number;
        skillFrontmatter: Array<{
            name: string;
            source: string;
            tokens: number;
        }>;
    };
    autoCompactThreshold?: number;
    isAutoCompactEnabled: boolean;
    messageBreakdown?: {
        toolCallTokens: number;
        toolResultTokens: number;
        attachmentTokens: number;
        assistantMessageTokens: number;
        userMessageTokens: number;
        toolCallsByType: Array<{
            name: string;
            callTokens: number;
            resultTokens: number;
        }>;
        attachmentsByType: Array<{
            name: string;
            tokens: number;
        }>;
    };
    apiUsage: {
        input_tokens: number;
        output_tokens: number;
        cache_creation_input_tokens: number;
        cache_read_input_tokens: number;
    } | null;
};
export type SDKControlReloadPluginsResponse = {
    commands: SlashCommand[];
    agents: AgentInfo[];
    plugins: Array<{
        name: string;
        path: string;
        source?: string;
    }>;
    mcpServers: McpServerStatus[];
    error_count: number;
};
export type SDKControlMcpStatusResponse = {
    servers: McpServerStatus[];
};
export type SDKControlMcpSetServersResponse = McpSetServersResult;
export type SDKControlMcpAuthenticateResponse = {
    authUrl?: string;
    requiresUserAction: boolean;
};
// 【補足】接続維持（keep-alive）用の空メッセージ。長時間データが流れないときに相手側のタイムアウトを防ぐ【推測】。
export type SDKKeepAliveMessage = {
    type: 'keep_alive';
};
export type StdoutMessage = SDKMessage | SDKControlResponse | SDKControlRequest | SDKControlCancelRequest | SDKKeepAliveMessage;
// 【補足】`export {}` は空のエクスポート。ファイルを確実に ES モジュールとして扱わせるための定型句（実質的な効果は無い）。
export {};