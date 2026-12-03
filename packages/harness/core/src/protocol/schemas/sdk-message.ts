/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * SDKMessage — CLI 写到 stdout 的 JSONL 线协议消息类型。
 *
 * SDK consumer（`QueryRunner`）逐行读取并路由这些消息。
 * 每个 schema 的字段名、可选性、discriminant（`type` / `subtype`）
 * 都必须与 SDK 协议保持一致。
 *
 * Most message types come from `../wire/messages.ts`. Each matching schema
 * here is constrained to that protocol type via
 * `satisfies z.ZodType<X>`. CLI-owned
 * protocol additions are declared locally so the CLI can ship them independently of an SDK
 * release.
 *
 * 日本語
 * SDKMessage — CLI が stdout に書き出す JSONL のワイヤープロトコル（wire protocol）メッセージ型。
 *
 * SDK の利用側（`QueryRunner`）はこれらを 1 行ずつ読み、種類ごとに振り分ける。
 * 各スキーマのフィールド名・省略可否・判別子（`type` / `subtype`）は、すべて SDK のプロトコルと一致させなければならない。
 *
 * ほとんどのメッセージ型は `../wire/messages.ts` 由来。ここで対応するスキーマは
 * `satisfies z.ZodType<X>` によってそのプロトコル型に制約される。CLI 独自のプロトコル追加分はこのファイル内で
 * 宣言しているので、SDK のリリースを待たずに CLI だけで出荷できる。
 *
 * 【補足】このファイルの役割: CLI を SDK（親プロセス、IDE 拡張、Web UI など）から使うときの「出力メッセージ」の
 * 型と Zod スキーマを一か所に集めたもの。メッセージは大きく次の種類がある:
 * - user / assistant: 会話のメッセージ（assistant は 1 ターン分の完成した応答）
 * - stream_event: ストリーミング中の差分（includePartialMessages 有効時のみ）
 * - result: エージェントループ終了時の最終結果（成功/失敗、トークン数、費用）
 * - system: 各種イベント（init、圧縮境界、フック、タスク、権限拒否、モデル一覧更新など、subtype で区別）
 * 型定義（export type/interface）はコンパイル時の型チェック用、`...Schema` は実行時の検証や JSON Schema 化用。
 * 主な利用箇所: core/src/engine/headless-projection.ts（内部イベント → SDK メッセージへの変換）、
 * core/src/protocol/index.ts（再エクスポート）。
 */

import { z } from 'zod';
import type { HookDiagnosticsSnapshot } from '../../hooks/hookDiagnostics.js';
import { SHELL_OUTPUT_PREVIEW_MAX_BYTES } from '../../utils/shellOutputPolicy.js';
import type {
  SDKAssistantMessage as ProtoSDKAssistantMessage,
  SDKUserMessage as ProtoSDKUserMessage,
  SDKUserMessageReplay as ProtoSDKUserMessageReplay,
  SDKResultSuccess as ProtoSDKResultSuccess,
  SDKResultError as ProtoSDKResultError,
  SDKSystemMessage as ProtoSDKSystemMessage,
  SDKPartialAssistantMessage as ProtoSDKPartialAssistantMessage,
  SDKStatusMessage as ProtoSDKStatusMessage,
  SDKSessionStateChangedMessage as ProtoSDKSessionStateChangedMessage,
  SDKSessionTitleChangedMessage as ProtoSDKSessionTitleChangedMessage,
  SDKCompactBoundaryMessage as ProtoSDKCompactBoundaryMessage,
  SDKAPIRetryMessage as ProtoSDKAPIRetryMessage,
  SDKLocalCommandOutputMessage as ProtoSDKLocalCommandOutputMessage,
  SDKHookStartedMessage as ProtoSDKHookStartedMessage,
  SDKHookProgressMessage as ProtoSDKHookProgressMessage,
  SDKHookResponseMessage as ProtoSDKHookResponseMessage,
  SDKTaskNotificationMessage as ProtoSDKTaskNotificationMessage,
  SDKTaskStartedMessage as ProtoSDKTaskStartedMessage,
  SDKTaskProgressMessage as ProtoSDKTaskProgressMessage,
  SDKBridgeStateMessage as ProtoSDKBridgeStateMessage,
  SDKFilesPersistedEvent as ProtoSDKFilesPersistedEvent,
  SDKElicitationCompleteMessage as ProtoSDKElicitationCompleteMessage,
  SDKPromptSuggestionMessage as ProtoSDKPromptSuggestionMessage,
  SDKPermissionDeniedMessage as ProtoSDKPermissionDeniedMessage,
  ModelInfo as ProtoModelInfo,
  SDKMessage as ProtoSDKMessage,
} from '../wire/index.js';
import type {
  ModelUsage,
  NonNullableUsage,
  SDKPermissionDenial,
  SDKPermissionDeniedReasonType,
  SDKToolResultMeta,
} from './common.js';
import { lazySchema } from '../utils/lazySchema.js';
import {
  APIUserMessagePlaceholder,
  APIAssistantMessagePlaceholder,
  RawMessageStreamEventPlaceholder,
  UUIDPlaceholder,
  NonNullableUsagePlaceholder,
  ModelUsageSchema,
  ApiKeySourceSchema,
  PermissionModeSchema,
  FastModeStateSchema,
  SDKAssistantMessageErrorSchema,
  SDKStatusSchema,
  SDKPermissionDenialSchema,
  SDKPermissionDeniedReasonTypeSchema,
  SDKToolDenialKindSchema,
  SDKToolResultMetaSchema,
  PluginInfoSchema,
} from './common.js';

// ---------------------------------------------------------------------------
// Re-export wire-protocol message types — single source `../wire/messages.ts`.
// ---------------------------------------------------------------------------
// wire プロトコルのメッセージ型を再エクスポートする。定義元は `../wire/messages.ts` の 1 か所。
export type {
  SDKSystemMessage,
  SDKPartialAssistantMessage,
  SDKSessionStateChangedMessage,
  SDKSessionTitleChangedMessage,
  SDKAPIRetryMessage,
  SDKLocalCommandOutputMessage,
  SDKHookStartedMessage,
  SDKHookProgressMessage,
  SDKHookResponseMessage,
  SDKTaskNotificationMessage,
  SDKTaskStartedMessage,
  SDKTaskProgressMessage,
  SDKBridgeStateMessage,
  SDKFilesPersistedEvent,
  SDKElicitationCompleteMessage,
  SDKPromptSuggestionMessage,
} from '../wire/index.js';

// 【補足】以下はいずれも wire の型に CLI 独自のフィールドを足した拡張型（交差型 `&` で追加）。
// tool_result_meta: ツールが実行されなかった理由などの表示用メタ（common.ts の SDKToolResultMeta）、
// origin: 入力の発生元、selected_skills: ユーザーが選んだスキル。
export type SDKUserMessage = ProtoSDKUserMessage & {
  tool_result_meta?: SDKToolResultMeta[];
  origin?: SDKMessageOrigin;
  selected_skills?: Array<{ name: string; arguments?: string }>;
};

export type SDKUserMessageReplay = ProtoSDKUserMessageReplay & {
  tool_result_meta?: SDKToolResultMeta[];
  origin?: SDKMessageOrigin;
  selected_skills?: Array<{ name: string; arguments?: string }>;
};

export type SDKAssistantMessage = ProtoSDKAssistantMessage & {
  request_id?: string;
};

// 【補足】`z.infer<...>` は Zod スキーマから TypeScript の型を自動生成する。`ReturnType<typeof f>` は関数 f の戻り値型。
// lazySchema は「スキーマを返す関数」なので、ReturnType でスキーマ本体の型を取り出してから infer している。
// host_tool_use / host_tool_result は「コードモード（code mode）」でホスト側にツール実行を依頼・回答するメッセージ【推測】。
export type SDKHostToolUseMessage = z.infer<ReturnType<typeof SDKHostToolUseMessageSchema>>;
export type SDKHostToolResultMessage = z.infer<ReturnType<typeof SDKHostToolResultMessageSchema>>;
export type SDKCodeModeHostResult =
  Pick<SDKHostToolResultMessage['message']['content'][0], 'content' | 'is_error'> &
  Pick<SDKHostToolResultMessage, 'tool_use_result' | 'tool_result_meta'>;

// 【補足】host_tool_use / host_tool_result で共通のフィールド群。オブジェクトを返す関数にして、
// 各スキーマで `...HostToolEnvelopeSchema()` と展開して使う。`z.tuple([...])` は要素数と各要素の型が固定の配列
// （ここでは content ブロックがちょうど 1 個であることを強制）。
const HostToolEnvelopeSchema = () => ({
  type: z.literal('system'),
  code_mode_tool_use_id: z.string().min(1),
  uuid: UUIDPlaceholder(),
  session_id: z.string(),
  parent_tool_use_id: z.string().nullable(),
});

export const SDKHostToolUseMessageSchema = lazySchema(() =>
  z.object({
    ...HostToolEnvelopeSchema(),
    subtype: z.literal('host_tool_use'),
    message: z.object({
      role: z.literal('assistant'),
      content: z.tuple([
        z.object({
          type: z.literal('tool_use'),
          id: z.string().min(1),
          name: z.string(),
          input: z.record(z.string(), z.unknown()),
        }),
      ]),
    }),
  }),
);

export const SDKHostToolResultMessageSchema = lazySchema(() =>
  z.object({
    ...HostToolEnvelopeSchema(),
    subtype: z.literal('host_tool_result'),
    message: z.object({
      role: z.literal('user'),
      content: z.tuple([
        z.object({
          type: z.literal('tool_result'),
          tool_use_id: z.string().min(1),
          content: z.union([
            z.string(),
            z.array(z.object({ type: z.string() }).passthrough()),
          ]),
          is_error: z.boolean().optional(),
        }),
      ]),
    }),
    tool_use_result: z.unknown().optional(),
    tool_result_meta: z.array(SDKToolResultMetaSchema()).optional(),
  }),
);

// 【補足】result メッセージの型。wire の型から 3 つのフィールドを Omit で外し、CLI 版の型で付け直している
// （拡張された権限拒否情報、クレジット付きのモデル別使用量、数値または文字列のエラーコード）。
export type SDKResultSuccess = Omit<
  ProtoSDKResultSuccess,
  'permission_denials' | 'modelUsage' | 'error_code'
> & {
  permission_denials: SDKPermissionDenial[];
  total_credits: number;
  /** When true, total_credits is only the known subtotal, not full history. （true のとき、total_credits は判明している分の小計であり、履歴全体の合計ではない） */
  credits_history_incomplete?: true;
  modelUsage: Record<string, ModelUsage>;
  origin?: SDKMessageOrigin;
  error_code?: number | string;
};

export type SDKResultError = Omit<
  ProtoSDKResultError,
  'permission_denials' | 'modelUsage' | 'error_code'
> & {
  permission_denials: SDKPermissionDenial[];
  total_credits: number;
  /** When true, total_credits is only the known subtotal, not full history. （true のとき、total_credits は判明している分の小計であり、履歴全体の合計ではない） */
  credits_history_incomplete?: true;
  modelUsage: Record<string, ModelUsage>;
  origin?: SDKMessageOrigin;
  error_code?: number | string;
  /** 服务端业务说明，仅做必要脱敏；不替换 errors 展示文案。 （サーバー側の業務上の説明文。必要最小限の機密情報除去（マスキング）だけを行う。errors の表示文言を置き換えるものではない） */
  error_message?: string;
};

/** 当前轮输入的来源。 （現在のターンの入力の発生元） */
// 【補足】kind で区別するユニオン型: task-notification（バックグラウンドタスクの通知）、peer（他のエージェント/セッションから
// のメッセージ。from・name・body で送信元と内容を表す）、human（人間の入力）、bridge（ブリッジ経由の別セッション）。
export type SDKMessageOrigin =
  | { kind: 'task-notification' }
  | {
      kind: 'peer';
      from?: string;
      senderTaskId?: string;
      name?: string;
      body?: string;
    }
  | { kind: 'human' }
  | { kind: 'bridge'; sessionId?: string };

/** @deprecated 请使用 SDKMessageOrigin。 （非推奨。SDKMessageOrigin を使うこと） */
export type SDKResultOrigin = SDKMessageOrigin;

const SDKMessageOriginSchema = () =>
  z.union([
    z.object({ kind: z.literal('task-notification') }),
    z.object({
      kind: z.literal('peer'),
      from: z.string().optional(),
      senderTaskId: z.string().optional(),
      name: z.string().optional(),
      body: z.string().optional(),
    }),
    z.object({ kind: z.literal('human') }),
    z.object({
      kind: z.literal('bridge'),
      sessionId: z.string().optional(),
    }),
  ]);

export type SDKResultMessage = SDKResultSuccess | SDKResultError;

// 【補足】ホスト UI 上でユーザーが応答に対して行う操作（コピー、役に立った/立たなかった、ブランチタスク作成など）。
// `as const` を付けると配列が readonly のリテラル型タプルになり、下の `(typeof HOST_ACTIONS)[number]` で
// 'copy_text' | 'helpful' | ... というユニオン型を配列から自動生成できる（値と型を一か所で管理する定番の書き方）。
export const HOST_ACTIONS = [
  'copy_text',
  'helpful',
  'not_helpful',
  'create_branch_task',
  'copy_markdown',
  'add_reply_to_task',
] as const;

export type HostAction = (typeof HOST_ACTIONS)[number];

export type HostActionEvent = {
  type: 'feedback';
  subtype: 'action';
  uuid: string;
  action: HostAction;
  session_id: string;
  parent_result_uuid: string;
};

// 【補足】バックグラウンドタスク（サブエージェントやシェル）の状態変化を差分（patch）で通知するメッセージ。
export interface SDKTaskUpdatedMessage {
  type: 'system';
  subtype: 'task_updated';
  task_id: string;
  patch: {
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
  uuid: string;
  session_id: string;
}

export interface SDKBackgroundTasksChangedMessage {
  type: 'system';
  subtype: 'background_tasks_changed';
  tasks: Array<{
    task_id: string;
    task_type: string;
    description: string;
  }>;
  uuid: string;
  session_id: string;
}

// 【補足】圧縮境界・状態メッセージの usage を CLI 独自の形（コンテキスト使用率とクレジット）に差し替えた拡張型。
export type SDKCompactBoundaryMessage = Omit<ProtoSDKCompactBoundaryMessage, 'usage'> & {
  usage?: { context_usage_ratio?: number; credits?: number };
  modelRequestIds?: string[];
  agent_id?: string;
};

export type SDKStatusMessage = Omit<ProtoSDKStatusMessage, 'usage'> & {
  usage?: { context_usage_ratio?: number; credits?: number };
  modelRequestIds?: string[];
  agent_id?: string;
};

// 【補足】ターン完了後にスキル（再利用可能な手順書）の作成・更新を提案する「スキル進化」機能の結果通知。
// status: suggested（提案あり）/ no_change / skipped / failed。suggestions に提案内容と確信度が入る。
export interface SDKSkillEvolutionMessage {
  type: 'system';
  subtype: 'skill_evolution';
  result: {
    status: 'suggested' | 'no_change' | 'skipped' | 'failed';
    attemptId: string;
    reason?: string;
    origin: 'turn_complete';
    reviewScore?: number;
    sourceRequestIds?: string[];
    modelRequestIds?: string[];
    suggestions: Array<{
      skillName: string;
      action: 'create' | 'update';
      summary: string;
      confidence: number;
      rationale?: string;
    }>;
    durationMs: number;
    usage?: NonNullableUsage;
  };
  uuid: string;
  session_id: string;
}

export const SDKSkillEvolutionMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('skill_evolution'),
    result: z.object({
      status: z.enum(['suggested', 'no_change', 'skipped', 'failed']),
      attemptId: z.string(),
      reason: z.string().optional(),
      origin: z.literal('turn_complete'),
      reviewScore: z.number().optional(),
      sourceRequestIds: z.array(z.string()).optional(),
      modelRequestIds: z.array(z.string()).optional(),
      suggestions: z.array(z.object({
        skillName: z.string(),
        action: z.enum(['create', 'update']),
        summary: z.string(),
        confidence: z.number(),
        rationale: z.string().optional(),
      })),
      durationMs: z.number(),
      usage: NonNullableUsagePlaceholder().optional(),
    }),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }) satisfies z.ZodType<SDKSkillEvolutionMessage>,
);

/**
 * Internal stream-json delivery state for a UUID-stamped queued command.
 *
 * This output is advertised with the `msg_lifecycle_v1` capability.
 * It is intentionally separate from the public Agent SDK message union.
 *
 * 日本語
 * UUID が付いたキュー投入済みコマンドの、stream-json 内部での配信状態。
 *
 * この出力は `msg_lifecycle_v1` ケイパビリティ（capability）を通知した場合に出る。
 * 公開されている Agent SDK のメッセージユニオンとは意図的に分けている。
 * 【補足】state: queued（キュー待ち）→ started → completed / cancelled / discarded（破棄）。
 */
export interface SDKCommandLifecycleMessage {
  type: 'command_lifecycle';
  command_uuid: string;
  state: 'queued' | 'started' | 'completed' | 'cancelled' | 'discarded';
  uuid: string;
  session_id: string;
}

/** Progress for an SDK control request that runs outside the main turn. （メインのターンの外で実行される SDK 制御リクエストの進捗。API 再試行中なら attempt 等が入る） */
export interface SDKControlRequestProgressMessage {
  type: 'system';
  subtype: 'control_request_progress';
  request_id: string;
  status: 'started' | 'api_retry';
  attempt?: number;
  max_retries?: number;
  retry_delay_ms?: number;
  error_status?: number | null;
  uuid: string;
  session_id: string;
}

export type SDKPermissionDeniedMessage = Omit<
  ProtoSDKPermissionDeniedMessage,
  'decision_reason_type'
> & {
  decision_reason_type?: SDKPermissionDeniedReasonType;
  tool_denial_kind?: import('./common.js').SDKToolDenialKind;
};

// 【補足】セッション中に変更・提示されたファイル（成果物＝artifact）の情報。`{共通部分} & (A | B)` の形で、
// kind が 'changed'（変更されたファイル。追加/削除行数あり）か 'presented'（ユーザーに提示しただけ）かで追加フィールドが変わる。
export type SDKArtifactInfo = {
  path: string;
  display_path: string;
  name: string;
  group?: {
    key: string;
    name: string;
  };
  relative_path?: string;
  size?: number;
  mime?: string;
  mtime?: number;
} & (
  | {
      kind: 'changed';
      additions: number;
      deletions: number;
      is_new: boolean;
    }
  | {
      kind: 'presented';
    }
);

export type SDKArtifactUpdateMessage = {
  type: 'system';
  subtype: 'artifacts_update';
  artifacts: readonly SDKArtifactInfo[];
  uuid: string;
  session_id: string;
};

export type SDKAvailableModelInfo = Omit<ProtoModelInfo, 'source'> & {
  source?: 'system' | 'user' | 'organization' | 'custom';
  outerProvider?: string;
  descriptionEn?: string;
};

export type SDKAvailableModelsUpdateMessage = {
  type: 'system';
  subtype: 'available_models_update';
  models: SDKAvailableModelInfo[];
  currentModel: string;
  uuid: string;
  session_id: string;
};

export type SDKCommandInfo = {
  name: string;
  description: string;
  argumentHint: string;
};

export type SDKCommandsChangedMessage = {
  type: 'system';
  subtype: 'commands_changed';
  commands: SDKCommandInfo[];
  uuid: string;
  session_id: string;
};

// 【補足】AGENTS.md（プロジェクト向けの指示ファイル）の合計サイズが閾値を超えたときの警告。
// threshold_source はサーバー設定（qcs【推測】）由来か既定値か、load_status は全部読めたか一部だけか。
export interface SDKAgentsMdSizeWarningMessage {
  type: 'system';
  subtype: 'agents_md_size_warning';
  code: 'AGENTS_MD_SIZE_THRESHOLD_REACHED';
  severity: 'warning';
  total_bytes: number;
  threshold_bytes: number;
  threshold_source: 'qcs' | 'default';
  files: Array<{ path: string; bytes: number }>;
  load_status: 'complete' | 'partial';
  truncated: false;
  uuid: string;
  session_id: string;
}

/** CLI-owned until the matching SDK protocol addition is published. （対応する SDK プロトコルの追加が公開されるまでは CLI 側で定義する。フック設定の診断結果を通知する） */
export interface SDKHookDiagnosticsMessage {
  type: 'system';
  subtype: 'hook_diagnostics';
  read_status: HookDiagnosticsSnapshot['readStatus'];
  checked_at: string;
  diagnostics: HookDiagnosticsSnapshot['diagnostics'];
  uuid: string;
  session_id: string;
}

// 【補足】CLI が出力しうる全メッセージのユニオン型。
// `Exclude<ProtoSDKMessage, ...>` で wire 側の元の型のうち CLI が拡張版で置き換えるものを除き、
// 代わりに拡張版（SDKAssistantMessage など）と CLI 独自メッセージを加えている。
export type SDKMessage =
  | SDKHostToolUseMessage
  | SDKHostToolResultMessage
  | SDKHookDiagnosticsMessage
  | SDKToolProgressMessage
  | SDKAgentsMdSizeWarningMessage
  | Exclude<
      ProtoSDKMessage,
      | ProtoSDKAssistantMessage
      | ProtoSDKUserMessage
      | ProtoSDKUserMessageReplay
      | ProtoSDKResultSuccess
      | ProtoSDKResultError
      | ProtoSDKStatusMessage
      | ProtoSDKCompactBoundaryMessage
      | ProtoSDKPermissionDeniedMessage
    >
  | SDKAssistantMessage
  | SDKUserMessage
  | SDKUserMessageReplay
  | SDKResultMessage
  | SDKPermissionDeniedMessage
  | SDKArtifactUpdateMessage
  | SDKAvailableModelsUpdateMessage
  | SDKCommandsChangedMessage
  | SDKBackgroundTasksChangedMessage
  | SDKPlanModeChangedMessage
  | SDKGoalUpdatedMessage
  | SDKGoalClearedMessage
  | SDKTaskUpdatedMessage
  | SDKCommandLifecycleMessage
  | SDKSkillEvolutionMessage
  | SDKCompactBoundaryMessage
  | SDKStatusMessage
  | SDKControlRequestProgressMessage;

// ============================================================================
// SDKUserMessage (type: 'user')
// ============================================================================
// SDKUserMessage（ユーザーメッセージ）

/**
 * 用户消息。
 *
 * `uuid` / `session_id` 可选——SDK consumer 向 CLI 发消息时可以不带，
 * 但 CLI 回放历史时一定会带上。
 *
 * 日本語
 * ユーザーメッセージ。
 *
 * `uuid` / `session_id` は省略可能。SDK 利用側が CLI へメッセージを送るときは付けなくてよいが、
 * CLI が履歴を再生（replay）するときは必ず付ける。
 * 【補足】このスキーマは入力（SDK → CLI の stdin）でも使われる。priority はキュー投入時の優先度
 * （now=割り込み / next / later）、shouldQuery は false ならモデル呼び出しをせず履歴に積むだけ【推測】。
 */
const SDKUserMessageContentSchema = lazySchema(() =>
  z.object({
    type: z.literal('user'),
    message: APIUserMessagePlaceholder(),
    parent_tool_use_id: z.string().nullable(),
    selected_skills: z
      .array(
        z.object({
          name: z.string(),
          arguments: z.string().optional(),
        }),
      )
      .optional(),
    isSynthetic: z.boolean().optional(),
    tool_use_result: z.unknown().optional(),
    tool_result_meta: z.array(SDKToolResultMetaSchema()).optional(),
    origin: SDKMessageOriginSchema().optional(),
    priority: z.enum(['now', 'next', 'later']).optional(),
    shouldQuery: z.boolean().optional(),
    timestamp: z.string().optional(),
  }),
);

export const SDKUserMessageSchema = lazySchema(
  () =>
    SDKUserMessageContentSchema().extend({
      uuid: UUIDPlaceholder().optional(),
      session_id: z.string().optional(),
    }) satisfies z.ZodType<SDKUserMessage>,
);

/**
 * 回放变体——恢复会话 / 历史重播时使用。
 * 内容字段与 SDKUserMessage 相同，但 `uuid`、`session_id`、`isReplay` 全部必填。
 *
 * 注意：在 z.union 里必须排在 SDKUserMessage 前面，
 * 否则 base schema 的 optional uuid/session_id 会先匹配，`isReplay` 会被吞掉。
 *
 * 日本語
 * 再生（replay）用の変種。セッション再開や履歴の再生時に使う。
 * 内容のフィールドは SDKUserMessage と同じだが、`uuid`・`session_id`・`isReplay` がすべて必須。
 *
 * 注意: z.union の中では SDKUserMessage より前に置かなければならない。
 * そうしないと、基本スキーマ（uuid/session_id が省略可能）の方が先に一致してしまい、`isReplay` が捨てられる。
 * 【補足】z.union は先頭から順に試して最初に通ったスキーマを採用し、z.object は未知のキーを除去するため。
 */
export const SDKUserMessageReplaySchema = lazySchema(
  () =>
    SDKUserMessageContentSchema().extend({
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
      isReplay: z.literal(true),
    }) satisfies z.ZodType<SDKUserMessageReplay>,
);

// ============================================================================
// SDKAssistantMessage (type: 'assistant')
// ============================================================================
// SDKAssistantMessage（アシスタントの完成した応答）

/**
 * 一个完整的 assistant 回复（单 turn）。
 * `message` 是完整的 Anthropic `BetaMessage`，包含所有 content blocks
 * （text / thinking / tool_use 等）。流式传输结束后才发射。
 *
 * 日本語
 * 完成したアシスタントの応答 1 つ（1 ターン分）。
 * `message` は完全な Anthropic の `BetaMessage` で、すべてのコンテンツブロック（text / thinking / tool_use など）を含む。
 * ストリーミングが終わってから初めて送出される。
 */
export const SDKAssistantMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('assistant'),
      message: APIAssistantMessagePlaceholder(),
      parent_tool_use_id: z.string().nullable(),
      error: SDKAssistantMessageErrorSchema().optional(),
      isVisibleInTranscriptOnly: z.literal(true).optional(),
      aborted: z.literal(true).optional(),
      request_id: z.string().optional(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<SDKAssistantMessage>,
);

// ============================================================================
// SDKPartialAssistantMessage (type: 'stream_event')
// ============================================================================
// SDKPartialAssistantMessage（ストリーミング中の部分イベント）

/**
 * 流式 SSE 事件（text delta / thinking delta 等），原样透传。
 * 只在 SDK 选项 `includePartialMessages` 开启时才会发射。
 * 主 Agent 的 `parent_tool_use_id` 为 null；Subagent 事件通过非空值关联到父级 Agent 工具调用。
 *
 * 日本語
 * ストリーミングの SSE イベント（text delta / thinking delta など）をそのまま中継する。
 * SDK のオプション `includePartialMessages` が有効なときだけ送出される。
 * メインエージェントの `parent_tool_use_id` は null。サブエージェントのイベントは null でない値で、
 * 親エージェントのツール呼び出しに関連付けられる。
 * 【補足】このコメントは直後の SDKAbandonedBlocksSchema ではなく、その下の SDKPartialAssistantMessageSchema の説明。
 * abandoned_blocks は「このメッセージ ID のこのブロック番号以降は破棄された（再試行などで無効）」ことを UI に伝える【推測】。
 */
export const SDKAbandonedBlocksSchema = lazySchema(() =>
  z.object({
    api_message_id: z.string(),
    from_block_index: z.number().int().nonnegative(),
  }),
);

export const SDKPartialAssistantMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('stream_event'),
      event: RawMessageStreamEventPlaceholder(),
      parent_tool_use_id: z.string().nullable(),
      abandoned_blocks: SDKAbandonedBlocksSchema().optional(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<ProtoSDKPartialAssistantMessage>,
);

// ============================================================================
// SDKResultMessage (type: 'result')
// ============================================================================
// SDKResultMessage（エージェントループの最終結果）

/** agentic loop 成功完成。包含最终文本、累计 token 用量、花费和可选的 structured output。 （エージェントループが正常に完了した。最終テキスト、累計トークン使用量、費用、任意の構造化出力を含む） */
export const SDKResultSuccessSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('result'),
      subtype: z.literal('success'),
      duration_ms: z.number(),
      duration_api_ms: z.number(),
      is_error: z.boolean(),
      num_turns: z.number(),
      result: z.string(),
      stop_reason: z.string().nullable(),
      total_cost_usd: z.number(),
      total_credits: z.number(),
      credits_history_incomplete: z.literal(true).optional(),
      usage: NonNullableUsagePlaceholder(),
      modelUsage: z.record(z.string(), ModelUsageSchema()),
      permission_denials: z.array(SDKPermissionDenialSchema()),
      error_code: z.union([z.number(), z.string()]).optional(),
      structured_output: z.unknown().optional(),
      deferred_tool_use: z.unknown().optional(),
      terminal_reason: z.string().nullable().optional(),
      fast_mode_state: FastModeStateSchema().optional(),
      origin: SDKMessageOriginSchema().optional(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<SDKResultSuccess>,
);

/** agentic loop 异常终止。`subtype` 区分原因：运行时错误 / 超轮次 / 超预算 / structured output 重试超限。 （エージェントループが異常終了した。`subtype` で原因を区別する: 実行時エラー / ターン数上限超過 / 予算超過 / 構造化出力の再試行上限超過） */
export const SDKResultErrorSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('result'),
      subtype: z.enum([
        'error_during_execution',
        'error_max_turns',
        'error_max_budget_usd',
        'error_max_structured_output_retries',
      ]),
      duration_ms: z.number(),
      duration_api_ms: z.number(),
      is_error: z.boolean(),
      num_turns: z.number(),
      stop_reason: z.string().nullable(),
      total_cost_usd: z.number(),
      total_credits: z.number(),
      credits_history_incomplete: z.literal(true).optional(),
      usage: NonNullableUsagePlaceholder(),
      modelUsage: z.record(z.string(), ModelUsageSchema()),
      permission_denials: z.array(SDKPermissionDenialSchema()),
      errors: z.array(z.string()),
      error_message: z.string().optional(),
      error_code: z.union([z.number(), z.string()]).optional(),
      terminal_reason: z.string().nullable().optional(),
      fast_mode_state: FastModeStateSchema().optional(),
      origin: SDKMessageOriginSchema().optional(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<SDKResultError>,
);

/** 成功或失败，按 `subtype` 区分。 （成功か失敗か。`subtype` で区別する） */
export const SDKResultMessageSchema = lazySchema(
  () =>
    z.union([
      SDKResultSuccessSchema(),
      SDKResultErrorSchema(),
    ]) satisfies z.ZodType<SDKResultMessage>,
);

// 【補足】ホスト UI からの操作イベント（SDK → CLI 方向の入力）を厳密に検証するスキーマ。
// z.guid() は GUID/UUID 形式の文字列であることを検証する。.strict() で余計なキーを拒否する。
export const HostActionEventSchema = lazySchema(
  () =>
    z
      .object({
        type: z.literal('feedback'),
        subtype: z.literal('action'),
        uuid: z.guid(),
        action: z.enum(HOST_ACTIONS),
        session_id: z.string().min(1),
        parent_result_uuid: z.guid(),
      })
      .strict() satisfies z.ZodType<HostActionEvent>,
);

// ============================================================================
// SDKSystemMessage (type: 'system', subtype: 'init')
// ============================================================================
// SDKSystemMessage（初期化メッセージ）

/**
 * 初始化握手，session 开始时发射一次。
 * 上报运行环境信息（model / tools / MCP servers / plugins / permissionMode 等），
 * SDK consumer 据此填充 `initializationResult()`。
 *
 * 日本語
 * 初期化のハンドシェイク。セッション開始時に 1 回だけ送出される。
 * 実行環境の情報（model / tools / MCP サーバー / プラグイン / permissionMode など）を報告し、
 * SDK の利用側はこれを元に `initializationResult()` の結果を埋める。
 */
export const SDKSystemMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('init'),
      agents: z.array(z.string()).optional(),
      apiKeySource: ApiKeySourceSchema(),
      betas: z.array(z.string()).optional(),
      protocol_version: z.string().optional(),
      cwd: z.string(),
      tools: z.array(z.string()),
      mcp_servers: z.array(
        z.object({
          name: z.string(),
          status: z.string(),
        }),
      ),
      model: z.string(),
      permissionMode: PermissionModeSchema(),
      slash_commands: z.array(z.string()),
      output_style: z.string(),
      skills: z.array(z.string()),
      plugins: z.array(PluginInfoSchema()),
      fast_mode_state: FastModeStateSchema().optional(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<ProtoSDKSystemMessage>,
);

// ============================================================================
// SDKArtifactUpdateMessage (type: 'system', subtype: 'artifacts_update')
// ============================================================================
// SDKArtifactUpdateMessage（成果物ファイル一覧の更新通知）
// 【補足】SDKArtifactInfo 型の「共通部分 & (changed | presented)」を、Zod では共通フィールドを
// 両方のオブジェクトに書き下した z.union で表現している。

const SDKArtifactInfoSchema = () =>
  z.union([
    z.object({
      path: z.string(),
      display_path: z.string(),
      name: z.string(),
      group: z
        .object({
          key: z.string(),
          name: z.string(),
        })
        .optional(),
      relative_path: z.string().optional(),
      size: z.number().optional(),
      mime: z.string().optional(),
      mtime: z.number().optional(),
      kind: z.literal('changed'),
      additions: z.number(),
      deletions: z.number(),
      is_new: z.boolean(),
    }),
    z.object({
      path: z.string(),
      display_path: z.string(),
      name: z.string(),
      group: z
        .object({
          key: z.string(),
          name: z.string(),
        })
        .optional(),
      relative_path: z.string().optional(),
      size: z.number().optional(),
      mime: z.string().optional(),
      mtime: z.number().optional(),
      kind: z.literal('presented'),
    }),
  ]) satisfies z.ZodType<SDKArtifactInfo>;

export const SDKArtifactUpdateMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('artifacts_update'),
      artifacts: z.array(SDKArtifactInfoSchema()),
      uuid: z.string(),
      session_id: z.string(),
    }) satisfies z.ZodType<SDKArtifactUpdateMessage>,
);

// ============================================================================
// SDKAvailableModelsUpdateMessage (type: 'system', subtype: 'available_models_update')
// ============================================================================
// SDKAvailableModelsUpdateMessage（選択可能なモデル一覧と現在のモデルの通知）

const SDKAvailableModelInfoSchema = () =>
  z
    .object({
      value: z.string(),
      modelId: z.string().optional(),
      displayName: z.string(),
      description: z.string(),
      descriptionEn: z.string().optional(),
      source: z.enum(['system', 'user', 'organization', 'custom']).optional(),
    })
    .passthrough() satisfies z.ZodType<SDKAvailableModelInfo>;

export const SDKAvailableModelsUpdateMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('available_models_update'),
      models: z.array(SDKAvailableModelInfoSchema()),
      currentModel: z.string(),
      uuid: z.string(),
      session_id: z.string(),
    }) satisfies z.ZodType<SDKAvailableModelsUpdateMessage>,
);

// ============================================================================
// SDKCommandsChangedMessage (type: 'system', subtype: 'commands_changed')
// ============================================================================
// SDKCommandsChangedMessage（利用可能なスラッシュコマンド一覧の変更通知）

export const SDKCommandsChangedMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('commands_changed'),
      commands: z.array(
        z.object({
          name: z.string(),
          description: z.string(),
          argumentHint: z.string(),
        }),
      ),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<SDKCommandsChangedMessage>,
);

// ============================================================================
// SDKStatusMessage (type: 'system', subtype: 'status')
// ============================================================================
// SDKStatusMessage（一時的な状態の通知）

/** 瞬态状态变更。`status` 为 `'compacting'` 表示正在压缩上下文，`null` 表示空闲。 （一時的な状態の変化。`status` が `'compacting'` ならコンテキストを圧縮中、`null` なら特に何もしていない） */
export const SDKStatusMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('status'),
      status: SDKStatusSchema(),
      permissionMode: PermissionModeSchema().optional(),
      usage: z.object({
        context_usage_ratio: z.number().optional(),
        credits: z.number().optional(),
      }).optional(),
      modelRequestIds: z.array(z.string()).optional(),
      agent_id: z.string().optional(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<SDKStatusMessage>,
);

// ============================================================================
// SDKPermissionDeniedMessage (type: 'system', subtype: 'permission_denied')
// ============================================================================
// SDKPermissionDeniedMessage（ツール呼び出しが権限で拒否されたことの通知）

export const SDKPermissionDeniedMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('permission_denied'),
      tool_name: z.string(),
      tool_use_id: z.string(),
      message: z.string(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
      agent_id: z.string().optional(),
      decision_reason_type: SDKPermissionDeniedReasonTypeSchema().optional(),
      decision_reason: z.string().optional(),
      tool_denial_kind: SDKToolDenialKindSchema().optional(),
    }) satisfies z.ZodType<SDKPermissionDeniedMessage>,
);

// ============================================================================
// SDKSessionStateChangedMessage (type: 'system', subtype: 'session_state_changed')
// ============================================================================
// SDKSessionStateChangedMessage（セッション状態の変化）

/**
 * Session 生命周期变更。
 * - `idle` — turn 结束，等待新输入
 * - `running` — 模型/工具执行中
 * - `requires_action` — 等待用户操作（如权限确认）
 *
 * 日本語
 * セッションのライフサイクルの変化。
 * - `idle` — ターンが終わり、新しい入力を待っている
 * - `running` — モデル/ツールを実行中
 * - `requires_action` — ユーザーの操作待ち（権限確認など）
 */
export const SDKSessionStateChangedMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('session_state_changed'),
      state: z.enum(['idle', 'running', 'requires_action']),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<ProtoSDKSessionStateChangedMessage>,
);

// ============================================================================
// Plan Mode messages (type: 'system', subtype: 'plan_mode_changed')
// ============================================================================
// Plan Mode（計画モード）関連のメッセージ
// 【補足】Plan Mode は、ファイル変更などを行わずに作業計画だけを立てるモード。

/** Structured snapshot of the main session's independent Plan Mode state. （メインセッションの、権限モードとは独立した Plan Mode 状態の構造化スナップショット） */
export interface SDKPlanModeSnapshot {
  active: boolean;
}

/** The main session entered or left Plan Mode. （メインセッションが Plan Mode に入った、または抜けた） */
export interface SDKPlanModeChangedMessage {
  type: 'system';
  subtype: 'plan_mode_changed';
  plan_mode: SDKPlanModeSnapshot;
  uuid: string;
  session_id: string;
}

export const SDKPlanModeSnapshotSchema = lazySchema(
  () =>
    z.object({
      active: z.boolean(),
    }) satisfies z.ZodType<SDKPlanModeSnapshot>,
);

export const SDKPlanModeChangedMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('plan_mode_changed'),
      plan_mode: SDKPlanModeSnapshotSchema(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<SDKPlanModeChangedMessage>,
);

// ============================================================================
// Goal messages (type: 'system', subtype: 'goal_updated' | 'goal_cleared')
//
// Wire types are defined locally (CLI is the protocol owner for goal control);
// SDKs mirror this shape by convention, like the Python SDK does for the rest
// of the protocol.
// ============================================================================
// Goal（セッションの目標）関連のメッセージ
//
// wire の型はこのファイル内で定義している（goal 制御のプロトコルは CLI が所有者）。各 SDK は慣例としてこの形を
// 真似る。Python SDK がプロトコルの他の部分について行っているのと同じやり方。
// 【補足】goal は「この目標を達成するまで自律的に作業を続ける」機能の状態（ターン数・時間・クレジット予算付き）【推測】。

/** Lifecycle status values of the session goal on the wire. Single source of truth. （wire 上のセッション目標のライフサイクル状態の値一覧。唯一の定義元） */
// 【補足】active=進行中 / paused=一時停止 / blocked=障害で停止 / usage_limited=利用上限 / budget_limited=予算上限 / complete=完了。
export const SDK_GOAL_STATUSES = [
  'active',
  'paused',
  'blocked',
  'usage_limited',
  'budget_limited',
  'complete',
] as const;

/** Lifecycle status of the session goal on the wire. （wire 上のセッション目標のライフサイクル状態） */
export type SDKGoalStatus = (typeof SDK_GOAL_STATUSES)[number];

/** Structured snapshot of the session goal (wire shape). （セッション目標の構造化スナップショット（wire 上の形）） */
export interface SDKGoalSnapshot {
  id: string;
  objective: string;
  status: SDKGoalStatus;
  turns_used: number;
  max_turns?: number;
  time_used_seconds: number;
  credits_budget?: number;
  credits_used?: number;
  created_at: number;
  updated_at: number;
}

/** Goal created / redirected / transitioned / budget changed. （目標が作成された／方向転換された／状態遷移した／予算が変わった） */
export interface SDKGoalUpdatedMessage {
  type: 'system';
  subtype: 'goal_updated';
  goal: SDKGoalSnapshot;
  reason?: string;
  uuid: string;
  session_id: string;
}

/** Goal was cleared. （目標が解除された） */
export interface SDKGoalClearedMessage {
  type: 'system';
  subtype: 'goal_cleared';
  goal_id: string;
  reason?: string;
  uuid: string;
  session_id: string;
}



/** Structured snapshot of the session goal (wire shape shared by all goal messages). （セッション目標の構造化スナップショット。すべての goal メッセージで共通の wire 形式） */
// 【補足】z.enum(SDK_GOAL_STATUSES) で、上の `as const` 配列をそのまま列挙値として再利用している。
export const SDKGoalSnapshotSchema = lazySchema(
  () =>
    z.object({
      id: z.string(),
      objective: z.string(),
      status: z.enum(SDK_GOAL_STATUSES),
      turns_used: z.number(),
      max_turns: z.number().optional(),
      time_used_seconds: z.number(),
      credits_budget: z.number().optional(),
      credits_used: z.number().optional(),
      created_at: z.number(),
      updated_at: z.number(),
    }) satisfies z.ZodType<SDKGoalSnapshot>,
);

/** Goal created / redirected / transitioned / budget changed. （目標が作成された／方向転換された／状態遷移した／予算が変わった） */
export const SDKGoalUpdatedMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('goal_updated'),
      goal: SDKGoalSnapshotSchema(),
      reason: z.string().optional(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<SDKGoalUpdatedMessage>,
);

/** Goal cleared. （目標が解除された） */
export const SDKGoalClearedMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('goal_cleared'),
      goal_id: z.string(),
      reason: z.string().optional(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<SDKGoalClearedMessage>,
);

// ============================================================================
// SDKSessionTitleChangedMessage (type: 'system', subtype: 'session_title_changed')
// ============================================================================
// SDKSessionTitleChangedMessage（セッションタイトルの変更）

/** Session title update. Emitted only when the host negotiated support. （セッションタイトルの更新。ホストが対応していると取り決めた（ネゴシエーションした）場合にのみ送出される） */
// 【補足】source は AI 生成か手動指定か、revision は更新ごとに増える版番号（古い通知を無視するため【推測】）。
export const SDKSessionTitleChangedMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('session_title_changed'),
      title: z.string(),
      source: z.enum(['ai', 'custom']),
      revision: z.number(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<ProtoSDKSessionTitleChangedMessage>,
);

// ============================================================================
// SDKCompactBoundaryMessage (type: 'system', subtype: 'compact_boundary')
// ============================================================================
// SDKCompactBoundaryMessage（コンテキスト圧縮の境界）

/** 上下文压缩边界标记。记录压缩触发方式和保留片段信息。 （コンテキスト圧縮の境界マーカー。圧縮のきっかけと、残した区間の情報を記録する） */
// 【補足】transcript/message.ts の CompactMetadata（camelCase）の wire 版（snake_case）。
export const SDKCompactBoundaryMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('compact_boundary'),
      compact_metadata: z.object({
        trigger: z.enum(['manual', 'auto']),
        pre_tokens: z.number(),
        post_tokens: z.number().optional(),
        messages_summarized: z.number().optional(),
        duration_ms: z.number().optional(),
        preserved_segment: z
          .object({
            head_uuid: UUIDPlaceholder(),
            anchor_uuid: UUIDPlaceholder(),
            tail_uuid: UUIDPlaceholder(),
          })
          .optional(),
      }),
      usage: z.object({
        context_usage_ratio: z.number().optional(),
        credits: z.number().optional(),
      }).optional(),
      modelRequestIds: z.array(z.string()).optional(),
      agent_id: z.string().optional(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<SDKCompactBoundaryMessage>,
);

// ============================================================================
// SDKAPIRetryMessage (type: 'system', subtype: 'api_retry')
// ============================================================================
// SDKAPIRetryMessage（API 再試行の通知）

/** API 请求重试通知。包含重试次数、延迟和错误信息。 （API リクエストの再試行通知。試行回数、待ち時間、エラー情報を含む） */
export const SDKAPIRetryMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('api_retry'),
      attempt: z.number(),
      max_retries: z.number(),
      retry_delay_ms: z.number(),
      error_status: z.number().nullable(),
      error: SDKAssistantMessageErrorSchema(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<ProtoSDKAPIRetryMessage>,
);

// ============================================================================
// SDKLocalCommandOutputMessage (type: 'system', subtype: 'local_command_output')
// ============================================================================
// SDKLocalCommandOutputMessage（ローカルコマンドの出力）

/** 本地命令（如 slash command）的文本输出。 （ローカルコマンド（スラッシュコマンドなど）のテキスト出力） */
export const SDKLocalCommandOutputMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('local_command_output'),
      content: z.string(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<ProtoSDKLocalCommandOutputMessage>,
);

// ============================================================================
// SDKHookStartedMessage (type: 'system', subtype: 'hook_started')
// ============================================================================
// SDKHookStartedMessage（フック実行の開始）
// 【補足】この見出しの直後には hook_diagnostics のスキーマが置かれており、hook_started のスキーマはその後に続く。

/** Existing static configuration diagnostics, independent of execution events. （既存の静的な設定診断。実行イベントとは独立している） */
// 【補足】フック設定の読み込み・検証時に見つかった問題（検証エラー、設定ファイル読み込みエラーなど）の一覧を通知する。
export const SDKHookDiagnosticsMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('hook_diagnostics'),
      read_status: z.enum(['complete', 'partial', 'failed']),
      checked_at: z.string(),
      diagnostics: z.array(
        z.object({
          code: z.enum([
            'hook_validation_error',
            'settings_load_error',
            'plugin_hook_load_error',
            'hook_reload_error',
          ]),
          message: z.string(),
          event: z.string().optional(),
          field: z.string().optional(),
          hook_ref: z.string().optional(),
        }),
      ),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<SDKHookDiagnosticsMessage>,
);

/** Hook 开始执行通知。 （フックの実行開始通知） */
export const SDKHookStartedMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('hook_started'),
      hook_id: z.string(),
      hook_name: z.string(),
      hook_event: z.string(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<ProtoSDKHookStartedMessage>,
);

// ============================================================================
// SDKHookProgressMessage (type: 'system', subtype: 'hook_progress')
// ============================================================================
// SDKHookProgressMessage（フック実行の途中経過）

/** Hook 执行中间输出。 （フック実行中の途中出力） */
export const SDKHookProgressMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('hook_progress'),
      hook_id: z.string(),
      hook_name: z.string(),
      hook_event: z.string(),
      stdout: z.string(),
      stderr: z.string(),
      output: z.string(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<ProtoSDKHookProgressMessage>,
);

// ============================================================================
// SDKHookResponseMessage (type: 'system', subtype: 'hook_response')
// ============================================================================
// SDKHookResponseMessage（フック実行の完了）

/** Hook 执行完成响应，包含退出码和结果。 （フック実行完了の応答。終了コードと結果を含む） */
export const SDKHookResponseMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('hook_response'),
      hook_id: z.string(),
      hook_name: z.string(),
      hook_event: z.string(),
      output: z.string(),
      stdout: z.string(),
      stderr: z.string(),
      exit_code: z.number().optional(),
      outcome: z.enum(['success', 'error', 'cancelled']),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<ProtoSDKHookResponseMessage>,
);

// ============================================================================
// SDKTaskNotificationMessage (type: 'system', subtype: 'task_notification')
// ============================================================================
// SDKTaskNotificationMessage（子タスクの終了通知）

/** 子任务完成/失败/停止通知。 （子タスク（サブエージェント等）の完了／失敗／停止の通知） */
export const SDKTaskNotificationMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('task_notification'),
      task_id: z.string(),
      tool_use_id: z.string().optional(),
      status: z.enum(['completed', 'failed', 'stopped']),
      output_file: z.string(),
      summary: z.string(),
      usage: z
        .object({
          total_tokens: z.number().optional(),
          tool_uses: z.number(),
          duration_ms: z.number(),
        })
        .optional(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<ProtoSDKTaskNotificationMessage>,
);

// ============================================================================
// SDKTaskStartedMessage (type: 'system', subtype: 'task_started')
// ============================================================================
// SDKTaskStartedMessage（子タスクの開始通知）

/** 子任务启动通知。 （子タスクの開始通知） */
export const SDKTaskStartedMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('task_started'),
      task_id: z.string(),
      tool_use_id: z.string().optional(),
      description: z.string(),
      task_type: z.string().optional(),
      subagent_type: z.string().optional(),
      workflow_name: z.string().optional(),
      prompt: z.string().optional(),
      tools: z.array(z.string()).optional(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<ProtoSDKTaskStartedMessage>,
);

// ============================================================================
// SDKTaskProgressMessage (type: 'system', subtype: 'task_progress')
// ============================================================================
// SDKTaskProgressMessage（子タスクの進捗）

/** 子任务执行进度更新。 （子タスクの実行進捗の更新） */
export const SDKTaskProgressMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('task_progress'),
      task_id: z.string(),
      tool_use_id: z.string().optional(),
      description: z.string(),
      usage: z
        .object({
          total_tokens: z.number().optional(),
          tool_uses: z.number(),
          duration_ms: z.number(),
        })
        .optional(),
      last_tool_name: z.string().optional(),
      subagent_type: z.string().optional(),
      summary: z.string().optional(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<ProtoSDKTaskProgressMessage>,
);

// 【補足】以下の 2 つは CLI 独自メッセージ（task_updated / background_tasks_changed）のスキーマ。
// 他と違い `satisfies` による型の結び付けが無いため、上の interface とのずれはコンパイルで検出されない点に注意。
export const SDKTaskUpdatedMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('task_updated'),
    task_id: z.string(),
    patch: z.object({
      status: z
        .enum(['pending', 'running', 'completed', 'failed', 'killed', 'paused'])
        .optional(),
      description: z.string().optional(),
      end_time: z.number().optional(),
      total_paused_ms: z.number().optional(),
      error: z.string().optional(),
      is_backgrounded: z.boolean().optional(),
    }),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }),
);

export const SDKBackgroundTasksChangedMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('background_tasks_changed'),
    tasks: z.array(
      z.object({
        task_id: z.string(),
        task_type: z.string(),
        description: z.string(),
      }),
    ),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }),
);

// ============================================================================
// SDKBridgeStateMessage (type: 'system', subtype: 'bridge_state')
// ============================================================================
// SDKBridgeStateMessage（ブリッジ接続の状態）

/** Bridge 状态变更通知。 （ブリッジの状態変化の通知） */
export const SDKBridgeStateMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('bridge_state'),
      state: z.string(),
      detail: z.string().optional(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<ProtoSDKBridgeStateMessage>,
);

// ============================================================================
// SDKFilesPersistedEvent (type: 'system', subtype: 'files_persisted')
// ============================================================================
// SDKFilesPersistedEvent（ファイル永続化の完了）

/** 文件持久化完成事件。报告成功和失败的文件列表。 （ファイルの永続化完了イベント。成功したファイルと失敗したファイルの一覧を報告する） */
export const SDKFilesPersistedEventSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('files_persisted'),
      files: z.array(
        z.object({
          filename: z.string(),
          file_id: z.string(),
        }),
      ),
      failed: z.array(
        z.object({
          filename: z.string(),
          error: z.string(),
        }),
      ),
      processed_at: z.string(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<ProtoSDKFilesPersistedEvent>,
);

// ============================================================================
// SDKElicitationCompleteMessage (type: 'system', subtype: 'elicitation_complete')
// ============================================================================
// SDKElicitationCompleteMessage（MCP の情報要求の完了）

/** MCP elicitation 完成通知。 （MCP の elicitation（サーバーがユーザーに追加入力を求める仕組み）の完了通知） */
export const SDKElicitationCompleteMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('elicitation_complete'),
      mcp_server_name: z.string(),
      elicitation_id: z.string(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<ProtoSDKElicitationCompleteMessage>,
);

// ============================================================================
// SDKPromptSuggestionMessage (type: 'prompt_suggestion')
// ============================================================================
// SDKPromptSuggestionMessage（次の入力候補の提案）

/** 提示建议消息。 （プロンプトの提案メッセージ。ユーザーが次に入力しそうな文の候補【推測】） */
export const SDKPromptSuggestionMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('prompt_suggestion'),
      suggestion: z.string(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<ProtoSDKPromptSuggestionMessage>,
);

// ============================================================================
// SDKCommandLifecycleMessage (type: 'command_lifecycle')
// ============================================================================
// SDKCommandLifecycleMessage（キュー投入コマンドの配信状態）。直後には制御リクエスト進捗のスキーマも置かれている

export const SDKCommandLifecycleMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('command_lifecycle'),
      command_uuid: z.string(),
      state: z.enum([
        'queued',
        'started',
        'completed',
        'cancelled',
        'discarded',
      ]),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    }) satisfies z.ZodType<SDKCommandLifecycleMessage>,
);

export const SDKControlRequestProgressMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('control_request_progress'),
      request_id: z.string(),
      status: z.enum(['started', 'api_retry']),
      attempt: z.number().int().optional(),
      max_retries: z.number().int().optional(),
      retry_delay_ms: z.number().optional(),
      error_status: z.number().nullable().optional(),
      uuid: z.string(),
      session_id: z.string(),
    }) satisfies z.ZodType<SDKControlRequestProgressMessage>,
);

// ============================================================================
// SDKMessage — 顶层 union
// ============================================================================
// SDKMessage — 最上位のユニオン

/**
 * 所有 SDK 线协议消息的联合类型，按 `type`（+ `subtype`）区分。
 * z.union 的顺序有讲究——更严格的 schema 要排前面（如 Replay 在 User 前）。
 *
 * 完整对齐 `../wire/messages.ts` 的 `SDKMessage`。
 *
 * 日本語
 * すべての SDK ワイヤープロトコルメッセージのユニオン型。`type`（＋ `subtype`）で区別する。
 * z.union の並び順には意味がある。より厳しいスキーマを前に置く必要がある（例: Replay を User より前に）。
 *
 * `../wire/messages.ts` の `SDKMessage` と完全に対応させている。
 *
 * 【補足】z.union は各候補を先頭から順に試すため、メッセージ種別が多いと検証コストがかかる。
 * 下の SDKAgentsMdSizeWarningMessageSchema や SDKToolProgressMessageSchema はこの定義より後ろで宣言されているが、
 * lazySchema の関数内で参照しているので、実際に呼ばれる時点では定義済みになっており問題ない。
 */
export const SDKMessageSchema = lazySchema(
  () =>
    z.union([
      // --- Core agentic loop messages ---
      // --- エージェントループの中核メッセージ ---
      SDKHostToolUseMessageSchema(),
      SDKHostToolResultMessageSchema(),
      SDKAssistantMessageSchema(),
      SDKUserMessageReplaySchema(),
      SDKUserMessageSchema(),
      SDKResultMessageSchema(),
      SDKPartialAssistantMessageSchema(),
      // --- System messages (type: 'system', discriminated by subtype) ---
      // --- system メッセージ（type: 'system'、subtype で区別） ---
      SDKSystemMessageSchema(),
      SDKArtifactUpdateMessageSchema(),
      SDKAvailableModelsUpdateMessageSchema(),
      SDKCommandsChangedMessageSchema(),
      SDKStatusMessageSchema(),
      SDKPermissionDeniedMessageSchema(),
      SDKSessionStateChangedMessageSchema(),
      SDKPlanModeChangedMessageSchema(),
      SDKGoalUpdatedMessageSchema(),
      SDKGoalClearedMessageSchema(),
      SDKSessionTitleChangedMessageSchema(),
      SDKCompactBoundaryMessageSchema(),
      SDKAPIRetryMessageSchema(),
      SDKLocalCommandOutputMessageSchema(),
      SDKHookDiagnosticsMessageSchema(),
      SDKHookStartedMessageSchema(),
      SDKHookProgressMessageSchema(),
      SDKHookResponseMessageSchema(),
      SDKTaskNotificationMessageSchema(),
      SDKTaskStartedMessageSchema(),
      SDKTaskProgressMessageSchema(),
      SDKToolProgressMessageSchema(),
      SDKBackgroundTasksChangedMessageSchema(),
      SDKTaskUpdatedMessageSchema(),
      SDKBridgeStateMessageSchema(),
      SDKFilesPersistedEventSchema(),
      SDKElicitationCompleteMessageSchema(),
      SDKPromptSuggestionMessageSchema(),
      SDKCommandLifecycleMessageSchema(),
      SDKSkillEvolutionMessageSchema(),
      SDKAgentsMdSizeWarningMessageSchema(),
      SDKControlRequestProgressMessageSchema(),
    ]) satisfies z.ZodType<SDKMessage>,
);

export const SDKAgentsMdSizeWarningMessageSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('system'),
      subtype: z.literal('agents_md_size_warning'),
      code: z.literal('AGENTS_MD_SIZE_THRESHOLD_REACHED'),
      severity: z.literal('warning'),
      total_bytes: z.number().int().nonnegative(),
      threshold_bytes: z.number().int().positive(),
      threshold_source: z.enum(['qcs', 'default']),
      files: z.array(
        z.object({ path: z.string(), bytes: z.number().int().nonnegative() }),
      ),
      load_status: z.enum(['complete', 'partial']),
      truncated: z.literal(false),
      uuid: z.string(),
      session_id: z.string(),
    }) satisfies z.ZodType<SDKAgentsMdSizeWarningMessage>,
);

/** 工具耗时通知；显式订阅时可附带前台命令的有界替换预览。 （ツールの経過時間の通知。明示的に購読している場合は、フォアグラウンドのコマンド出力の、サイズ上限付きの置き換えプレビューを添付できる） */
// 【補足】長時間かかるツール（シェルコマンドや MCP ツール）の実行中に定期的に送られる進捗。
// output は SHELL_OUTPUT_PREVIEW_MAX_BYTES 以下のバイト数（UTF-8）であることを refine で検証している。
// mcp は MCP サーバーから届いた進捗（progress / total）を中継する。
export const SDKToolProgressMessageSchema = lazySchema(() => z.object({
  type: z.literal('tool_progress'),
  parent_tool_use_id: z.string().nullable(),
  elapsed_time_seconds: z.number().int().nonnegative(),
  task_id: z.string().optional(),
  heartbeat: z.boolean().optional(),
  uuid: z.string().min(1),
  session_id: z.string().min(1),
  tool_use_id: z.string().min(1),
  tool_name: z.string().min(1),
  execution_id: z.string().min(1).optional(),
  progress_sequence: z.number().int().positive().optional(),
  phase: z.enum(['running', 'ended']).optional(),
  started_at_ms: z.number().finite().nonnegative().optional(),
  elapsed_ms: z.number().finite().nonnegative().optional(),
  output: z.string().refine(value => new TextEncoder().encode(value).length <= SHELL_OUTPUT_PREVIEW_MAX_BYTES).optional(),
  total_bytes: z.number().int().nonnegative().optional(),
  total_lines: z.number().int().nonnegative().optional(),
  preview_truncated: z.boolean().optional(),
  mcp: z.object({
    server_name: z.string(),
    progress: z.number().finite(),
    total: z.number().finite().optional(),
    message: z.string().optional(),
  }).optional(),
}));
export type SDKToolProgressMessage = z.infer<ReturnType<typeof SDKToolProgressMessageSchema>>;
