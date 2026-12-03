/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * SDKMessage — the JSONL line format the CLI emits to stdout.
 *
 * Single source of truth for both the CLI (which writes them) and the SDK
 * (which parses them). CLI-side zod schemas in
 * `@google/gemini-cli-core/protocol/schemas` are kept aligned via
 * `satisfies z.ZodType<...>` against these types.
 *
 * 日本語
 * SDKMessage — CLI が標準出力（stdout）に書き出す JSONL の 1 行ごとの形式。
 * 書き出す側の CLI と、解析する側の SDK の両方にとっての唯一の正（single source of truth）。
 * CLI 側の zod スキーマ（`@google/gemini-cli-core/protocol/schemas`）は、これらの型に対する
 * `satisfies z.ZodType<...>` によって形がずれないよう保たれている。
 *
 * 【補足】このファイルの役割: CLI が出力するメッセージの全種類の型。代表的なものは:
 * - `assistant`: モデルの応答 1 件（Anthropic の BetaMessage 形式）
 * - `user`: ユーザー入力やツール実行結果（tool_result）
 * - `stream_event`: ストリーミング中の差分イベント（SDKPartialAssistantMessage）
 * - `result`: 1 回の問い合わせ（query）の最終結果。所要時間・ターン数・コスト・トークン使用量を含む
 * - `system`: subtype で細分化された各種通知（init・compact_boundary・api_retry・hook_*・task_* など）
 * parent_tool_use_id はサブエージェント内のメッセージの場合に「どのツール呼び出し（Agent ツール等）から
 * 派生したか」を示し、トップレベルの会話なら null。
 * 実装側の zod スキーマは packages/harness/core/src/protocol/schemas/sdk-message.ts にある。
 */
import type { BetaMessage, BetaRawMessageStreamEvent, MessageParam, UUID, SDKAssistantMessageError, FastModeState, ApiKeySource, ModelUsage, NonNullableUsage, PluginInfo, SDKStatus } from './common.js';
import type { PermissionMode } from './permissions.js';
export type SDKAssistantMessage = {
    type: 'assistant';
    message: BetaMessage;
    parent_tool_use_id: string | null;
    /** 仅标记压缩保留段的重放交付，宿主不将其作为本轮新输出；不写回历史。 */
    // （上の中国語 JSDoc の訳）圧縮（compaction）で保持された区間を再送（リプレイ）していることだけを示す印。
    // ホストはこれを今回のターンの新しい出力として扱わず、履歴にも書き戻さない。
    isVisibleInTranscriptOnly?: true;
    error?: SDKAssistantMessageError;
    uuid: UUID;
    session_id: string;
};
export type SDKUserMessage = {
    type: 'user';
    message: MessageParam;
    parent_tool_use_id: string | null;
    file_attachments?: SDKFileAttachment[];
    isSynthetic?: boolean;
    tool_use_result?: unknown;
    priority?: 'now' | 'next' | 'later';
    timestamp?: string;
    uuid?: UUID;
    session_id?: string;
};
// 【補足】セッション再開（resume）時などに過去のユーザーメッセージを再送するときの形。
// 通常の SDKUserMessage と違い uuid / session_id が必須で、isReplay: true が付く。
export type SDKUserMessageReplay = {
    type: 'user';
    message: MessageParam;
    parent_tool_use_id: string | null;
    file_attachments?: SDKFileAttachment[];
    isSynthetic?: boolean;
    tool_use_result?: unknown;
    priority?: 'now' | 'next' | 'later';
    timestamp?: string;
    uuid: UUID;
    session_id: string;
    isReplay: true;
};
// 【補足】問い合わせ完了時に最後に 1 回だけ出る結果メッセージ（成功版）。result は最終回答テキスト、
// modelUsage はモデル名をキーにした使用量、permission_denials は実行中に拒否されたツール呼び出しの一覧、
// structured_output は構造化出力（JSON Schema 指定時）の結果。
// エラー版 SDKResultError は subtype で原因（実行中エラー・最大ターン超過・予算超過・構造化出力の再試行上限）を示す。
export type SDKResultSuccess = {
    type: 'result';
    subtype: 'success';
    duration_ms: number;
    duration_api_ms: number;
    is_error: boolean;
    num_turns: number;
    result: string;
    stop_reason: string | null;
    total_cost_usd: number;
    usage: NonNullableUsage;
    modelUsage: Record<string, ModelUsage>;
    permission_denials: SDKPermissionDenial[];
    structured_output?: unknown;
    deferred_tool_use?: unknown;
    terminal_reason?: string | null;
    fast_mode_state?: FastModeState;
    uuid: UUID;
    session_id: string;
};
export type SDKResultError = {
    type: 'result';
    subtype: 'error_during_execution' | 'error_max_turns' | 'error_max_budget_usd' | 'error_max_structured_output_retries';
    duration_ms: number;
    duration_api_ms: number;
    is_error: boolean;
    num_turns: number;
    stop_reason: string | null;
    total_cost_usd: number;
    usage: NonNullableUsage;
    modelUsage: Record<string, ModelUsage>;
    permission_denials: SDKPermissionDenial[];
    errors: string[];
    terminal_reason?: string | null;
    fast_mode_state?: FastModeState;
    uuid: UUID;
    session_id: string;
};
export type SDKFileAttachment = {
    file_id: string;
    relative_path: string;
};
export type SDKResultMessage = SDKResultSuccess | SDKResultError;
export type SDKSystemMessage = {
    type: 'system';
    subtype: 'init';
    agents?: string[];
    apiKeySource: ApiKeySource;
    /**
     * Wire protocol version (`WIRE_PROTOCOL_VERSION` from `src/protocol/version.ts`).
     *
     * Optional for backward compatibility with older CLIs that predate the
     * handshake — the SDK falls back to a warning when absent. New CLI
     * builds always emit this field.
     *
     * 日本語
     * ワイヤープロトコルのバージョン（`src/protocol/version.ts` の `WIRE_PROTOCOL_VERSION`）。
     * ハンドシェイク導入前の古い CLI との後方互換のため省略可能。無い場合 SDK は警告を出すだけにとどめる。
     * 新しい CLI ビルドは常にこのフィールドを出力する。
     *
     * 【注意: 実装との差異】現在 `WIRE_PROTOCOL_VERSION` は src/protocol/version.ts ではなく
     * packages/harness/core/src/protocol/index.ts で定義されている（wire/version.ts は型のみ）。
     */
    protocol_version?: string;
    cwd: string;
    tools: string[];
    mcp_servers: Array<{
        name: string;
        status: string;
    }>;
    model: string;
    permissionMode: PermissionMode;
    slash_commands: string[];
    output_style: string;
    skills: string[];
    plugins: PluginInfo[];
    fast_mode_state?: FastModeState;
    uuid: UUID;
    session_id: string;
};
// 【補足】ストリーミング途中で破棄されたコンテンツブロックの範囲（どの API メッセージの何番目のブロック以降か）。
// 再試行などで途中まで流した出力を無効にする際、SDK 側が表示済みの部分を取り消すために使う【推測】。
export type SDKAbandonedBlocks = {
    api_message_id: string;
    from_block_index: number;
};
export type SDKPartialAssistantMessage = {
    type: 'stream_event';
    event: BetaRawMessageStreamEvent;
    parent_tool_use_id: string | null;
    abandoned_blocks?: SDKAbandonedBlocks;
    uuid: UUID;
    session_id: string;
};
// 【補足】会話履歴の圧縮（compaction: 古い履歴を要約に置き換えてトークンを節約する処理）が行われた境界を示す。
// pre_tokens は圧縮前のトークン数、preserved_segment は要約せずに残した区間の先頭/基準/末尾メッセージ UUID。
export type SDKCompactBoundaryMessage = {
    type: 'system';
    subtype: 'compact_boundary';
    compact_metadata: {
        trigger: 'manual' | 'auto';
        pre_tokens: number;
        preserved_segment?: {
            head_uuid: UUID;
            anchor_uuid: UUID;
            tail_uuid: UUID;
        };
    };
    uuid: UUID;
    session_id: string;
};
export type SDKStatusMessage = {
    type: 'system';
    subtype: 'status';
    status: SDKStatus;
    permissionMode?: PermissionMode;
    uuid: UUID;
    session_id: string;
};
// 【補足】LLM API 呼び出しが失敗して再試行するときの通知（何回目か・最大回数・待ち時間・HTTP ステータス）。
export type SDKAPIRetryMessage = {
    type: 'system';
    subtype: 'api_retry';
    attempt: number;
    max_retries: number;
    retry_delay_ms: number;
    error_status: number | null;
    error: SDKAssistantMessageError;
    uuid: UUID;
    session_id: string;
};
export type SDKLocalCommandOutputMessage = {
    type: 'system';
    subtype: 'local_command_output';
    content: string;
    uuid: UUID;
    session_id: string;
};
// 【補足】フック実行の開始 → 進捗（標準出力/標準エラー）→ 応答（終了コードと結果）を SDK に知らせる 3 種のメッセージ。
export type SDKHookStartedMessage = {
    type: 'system';
    subtype: 'hook_started';
    hook_id: string;
    hook_name: string;
    hook_event: string;
    uuid: UUID;
    session_id: string;
};
export type SDKHookProgressMessage = {
    type: 'system';
    subtype: 'hook_progress';
    hook_id: string;
    hook_name: string;
    hook_event: string;
    stdout: string;
    stderr: string;
    output: string;
    uuid: UUID;
    session_id: string;
};
export type SDKHookResponseMessage = {
    type: 'system';
    subtype: 'hook_response';
    hook_id: string;
    hook_name: string;
    hook_event: string;
    output: string;
    stdout: string;
    stderr: string;
    exit_code?: number;
    outcome: 'success' | 'error' | 'cancelled';
    uuid: UUID;
    session_id: string;
};
// 【補足】バックグラウンドタスク（バックグラウンドのサブエージェントやシェル等）の開始・進捗・完了通知。
export type SDKTaskNotificationMessage = {
    type: 'system';
    subtype: 'task_notification';
    task_id: string;
    tool_use_id?: string;
    status: 'completed' | 'failed' | 'stopped';
    output_file: string;
    summary: string;
    usage?: {
        total_tokens?: number;
        tool_uses: number;
        duration_ms: number;
    };
    uuid: UUID;
    session_id: string;
};
export type SDKTaskStartedMessage = {
    type: 'system';
    subtype: 'task_started';
    task_id: string;
    tool_use_id?: string;
    description: string;
    task_type?: string;
    workflow_name?: string;
    prompt?: string;
    uuid: UUID;
    session_id: string;
};
export type SDKTaskProgressMessage = {
    type: 'system';
    subtype: 'task_progress';
    task_id: string;
    tool_use_id?: string;
    description: string;
    usage?: {
        total_tokens?: number;
        tool_uses: number;
        duration_ms: number;
    };
    last_tool_name?: string;
    summary?: string;
    uuid: UUID;
    session_id: string;
};
export type SDKSessionStateChangedMessage = {
    type: 'system';
    subtype: 'session_state_changed';
    state: 'idle' | 'running' | 'requires_action';
    uuid: UUID;
    session_id: string;
};
/**
 * Session title update. Emitted only when the host negotiated support.
 * (Was missing on the SDK side before protocol extraction.)
 *
 * 日本語
 * セッションタイトルの更新。ホストが対応を（ネゴシエーションで）表明した場合にだけ送られる。
 * （プロトコル定義を切り出す前は SDK 側にこの型が欠けていた。）
 * 【補足】source は AI 自動生成か利用者指定か、revision は更新のたびに増える番号で、古い通知を無視するのに使える。
 */
export type SDKSessionTitleChangedMessage = {
    type: 'system';
    subtype: 'session_title_changed';
    title: string;
    source: 'ai' | 'custom';
    revision: number;
    uuid: UUID;
    session_id: string;
};
export type SDKBridgeStateMessage = {
    type: 'system';
    subtype: 'bridge_state';
    state: string;
    detail?: string;
    uuid: UUID;
    session_id: string;
};
export type SDKFilesPersistedEvent = {
    type: 'system';
    subtype: 'files_persisted';
    files: Array<{
        filename: string;
        file_id: string;
    }>;
    failed: Array<{
        filename: string;
        error: string;
    }>;
    processed_at: string;
    uuid: UUID;
    session_id: string;
};
export type SDKElicitationCompleteMessage = {
    type: 'system';
    subtype: 'elicitation_complete';
    mcp_server_name: string;
    elicitation_id: string;
    uuid: UUID;
    session_id: string;
};
export type SDKPromptSuggestionMessage = {
    type: 'prompt_suggestion';
    suggestion: string;
    uuid: UUID;
    session_id: string;
};
export type SDKCloudAgentEventMessage = {
    type: 'cloud_agent_event';
    event: string;
    id?: string;
    data: unknown;
    uuid: UUID;
    session_id: string;
};
export type SDKPermissionDenial = {
    tool_name: string;
    tool_use_id: string;
    tool_input: Record<string, unknown>;
    message?: string;
    decision_reason_type?: SDKPermissionDeniedReasonType;
    decision_reason?: string;
};
export type SDKPermissionDeniedReasonType = 'rule' | 'mode' | 'subcommandResults' | 'permissionPromptTool' | 'hook' | 'asyncAgent' | 'sandboxOverride' | 'workingDir' | 'safetyCheck' | 'classifier' | 'other';
export type SDKPermissionDeniedMessage = {
    type: 'system';
    subtype: 'permission_denied';
    tool_name: string;
    tool_use_id: string;
    message: string;
    uuid: UUID;
    session_id: string;
    agent_id?: string;
    decision_reason_type?: SDKPermissionDeniedReasonType;
    decision_reason?: string;
};
// 【補足】CLI が出力しうる全メッセージのユニオン。SDK 側は `type`（と system の場合は `subtype`）で振り分ける。
export type SDKMessage = SDKAssistantMessage | SDKUserMessage | SDKUserMessageReplay | SDKResultMessage | SDKSystemMessage | SDKPermissionDeniedMessage | SDKPartialAssistantMessage | SDKCompactBoundaryMessage | SDKStatusMessage | SDKAPIRetryMessage | SDKLocalCommandOutputMessage | SDKHookStartedMessage | SDKHookProgressMessage | SDKHookResponseMessage | SDKTaskNotificationMessage | SDKTaskStartedMessage | SDKTaskProgressMessage | SDKSessionStateChangedMessage | SDKSessionTitleChangedMessage | SDKBridgeStateMessage | SDKFilesPersistedEvent | SDKElicitationCompleteMessage | SDKPromptSuggestionMessage | SDKCloudAgentEventMessage;