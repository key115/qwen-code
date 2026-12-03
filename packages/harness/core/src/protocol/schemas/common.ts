/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * SDKMessage schemas 的公共构建块。
 *
 * "Placeholder" schemas 用 `z.custom<T>()` 包裹 Anthropic SDK 类型，
 * 只提供 TypeScript 类型推断，不做运行时结构校验。
 * 这是有意为之——provider adapter 层已经保证了数据格式正确，
 * schema 层再校验一遍是纯开销。后续如果需要可以收紧。
 *
 * Source of truth for the **types** is `../wire/common.ts`. Each zod schema
 * here uses `satisfies z.ZodType<X>` so any
 * field-level drift between the schema and the type breaks the CLI build at
 * compile time.
 *
 * 日本語
 * SDKMessage スキーマ群で共通に使う部品。
 *
 * 「プレースホルダー（Placeholder）」スキーマは Anthropic SDK の型を包むだけで、TypeScript の型推論だけを
 * 提供し、実行時の構造検証はしない。これは意図的な設計で、プロバイダーアダプター層がすでにデータ形式の正しさを
 * 保証しているため、スキーマ層でもう一度検証するのは純粋なオーバーヘッドになる。必要になれば後で厳しくできる。
 * （【注意: 実装との差異】原文は `z.custom<T>()` で包むと書いているが、実装は下の brandedPlaceholder
 * （`z.unknown().refine(...)`）を使っており、null/undefined でないことだけは実行時に検証している。）
 *
 * **型**の正となる定義は `../wire/common.ts`。ここの各 zod スキーマは `satisfies z.ZodType<X>` を使うので、
 * スキーマと型の間でフィールド単位のずれがあれば、コンパイル時に CLI のビルドが失敗する。
 *
 * 【補足】このファイルの役割: wire 型の再エクスポートに加え、ツール権限まわりの内部型
 * （ToolPermissionDecision, CanUseToolCallback など）と、列挙値の Zod スキーマを定義する。
 * sdk-message.ts（同じディレクトリ）がこのファイルのスキーマを組み合わせて SDK メッセージ全体のスキーマを作る。
 */

import { z } from 'zod';
import type {
  // Anthropic primitives
  // Anthropic SDK の基本型
  BetaRawMessageStreamEvent as ProtoBetaRawMessageStreamEvent,
  BetaMessage as ProtoBetaMessage,
  MessageParam as ProtoMessageParam,
  // Wire enums / value types
  // wire（通信路上の形式）の列挙型・値型
  PermissionMode as ProtoPermissionMode,
  ApiKeySource as ProtoApiKeySource,
  FastModeState as ProtoFastModeState,
  SDKAssistantMessageError as ProtoSDKAssistantMessageError,
  SDKStatus as ProtoSDKStatus,
  SDKPermissionDenial as ProtoSDKPermissionDenial,
  SDKPermissionDeniedReasonType as ProtoSDKPermissionDeniedReasonType,
  PluginInfo as ProtoPluginInfo,
  ModelUsage as ProtoModelUsage,
  NonNullableUsage as ProtoNonNullableUsage,
} from '../wire/index.js';
import { lazySchema } from '../utils/lazySchema.js';

// ---------------------------------------------------------------------------
// Re-export wire-protocol types — single source is `../wire/common.ts`.
// Existing internal imports continue to use `./common.js` or `../schemas/common.js`.
// ---------------------------------------------------------------------------
// wire プロトコルの型を再エクスポートする。定義元は `../wire/common.ts` の 1 か所だけ。
// 既存の内部 import は引き続き `./common.js` や `../schemas/common.js` から読み込める。
// 【補足】`export type { ... } from` は型だけを再エクスポートする構文で、実行時の JS には何も残らない。

export type {
  ApiKeySource,
  PermissionMode,
  FastModeState,
  SDKAssistantMessageError,
  SDKStatus,
  PluginInfo,
  BetaRawMessageStreamEvent,
  BetaMessage,
  BetaUsage,
  BetaStopReason,
} from '../wire/index.js';

/** Request-level metering metadata carried alongside token usage. （トークン使用量と一緒に運ばれる、リクエスト単位の課金計測メタデータ） */
// 【補足】wire の型に credits（消費クレジット）、original_credits（割引前クレジット【推測】）、billable（課金対象か）を
// 足した拡張型。usage-converter.ts の addAnthropicUsage では合算対象外として扱われる。
export type NonNullableUsage = ProtoNonNullableUsage & {
  credits?: number;
  original_credits?: number;
  billable?: boolean;
};

/** Session credits added to the SDK's existing per-model result shape. （SDK 既存の「モデル別の結果」の形に、セッションのクレジット数を追加したもの） */
export type ModelUsage = ProtoModelUsage & {
  credits?: number;
};

// 【補足】権限拒否の理由種別。wire 側の種別に 'repeatedToolCall'（同じツール呼び出しの繰り返し検出）を追加している。
export type SDKPermissionDeniedReasonType =
  | ProtoSDKPermissionDeniedReasonType
  | 'repeatedToolCall';

// 【補足】ツールが「権限判断によって」拒否された種類。
// user-rejected: ユーザーが拒否 / permission-rule: 権限ルールに一致して拒否 /
// automode-blocked: 自動モードの分類器がブロック / automode-unavailable: 自動モードの判定が利用不可 /
// automode-parsing-error: 自動モード分類器の出力が解析できなかった。
export type SDKToolDenialKind =
  | 'user-rejected'
  | 'permission-rule'
  | 'automode-blocked'
  | 'automode-unavailable'
  | 'automode-parsing-error';

// 【補足】ツールが「実行されなかった」理由全体。上の拒否種別に、権限判断とは無関係な
// interrupted（中断）と cancelled（キャンセル）を加えた上位集合。
export type SDKToolNonExecutionKind =
  | 'user-rejected'
  | 'permission-rule'
  | 'automode-blocked'
  | 'automode-unavailable'
  | 'automode-parsing-error'
  | 'interrupted'
  | 'cancelled';

/**
 * 外层展示元数据：给 SDK/IDE 消费方的那一份结构化说明——这个结果没有正常工具
 * 输出，原因是什么、用户留了什么话。它与模型可见的 tool_result 文案**并行**：
 * 拒绝话术和用户留言同样会写进 tool_result 内容，这里不是唯一载体，只是外部
 * 消费方不必去解析文案就能拿到的那一份。
 *
 * 日本語
 * 外側の表示用メタデータ: SDK/IDE などの利用側に渡す構造化された説明。「この結果には通常のツール出力がない。
 * その理由は何か、ユーザーがどんなメッセージを残したか」を表す。モデルから見える tool_result の文面とは
 * **並行して**存在する。拒否の文言やユーザーのメッセージは tool_result の内容にも書き込まれるので、
 * ここが唯一の置き場所ではない。外部の利用側が文面を解析せずに取得できる版、というだけである。
 *
 * 【補足】id は対応する tool_use_id。
 */
export type SDKToolResultMeta = {
  id: string;
  non_execution_kind: SDKToolNonExecutionKind;
  user_feedback?: string;
};

// 【補足】Omit<T, K> は T から K のプロパティを除いた型。wire の decision_reason_type を一度外し、
// 拡張版の SDKPermissionDeniedReasonType で付け直している（型の上書き）。
export type SDKPermissionDenial = Omit<
  ProtoSDKPermissionDenial,
  'decision_reason_type'
> & {
  decision_reason_type?: SDKPermissionDeniedReasonType;
  tool_denial_kind?: SDKToolDenialKind;
};

// ---------------------------------------------------------------------------
// Tool permission vocabulary — host-side spellings of the wire enums above
// ---------------------------------------------------------------------------
// ツール権限の用語 — 上記 wire 列挙型のホスト側での呼び名

/**
 * Why a tool call did not run. Set by whichever code made the call — the ask
 * prompt, a rule match, the auto-mode classifier, or execution control — and
 * carried with tool results and classifier transcript outcomes.
 *
 * Never infer it from model- or tool-authored error text: that text is
 * attacker-influenceable, and this value gates behaviour and reporting.
 *
 * This is the wire's `SDKToolNonExecutionKind` under the host's spelling, so
 * the two can never drift apart.
 *
 * 日本語
 * ツール呼び出しが実行されなかった理由。判断を下したコード（確認プロンプト、ルール一致、自動モード分類器、
 * 実行制御のいずれか）が設定し、ツール結果や分類器のトランスクリプト結果と一緒に運ばれる。
 *
 * モデルやツールが書いたエラー文から推測してはならない。その文面は攻撃者が影響を与えられる
 * （プロンプトインジェクション等）うえ、この値は動作や報告を左右するからである。
 *
 * これは wire の `SDKToolNonExecutionKind` をホスト側の名前で呼んだ別名（type alias）なので、両者がずれることはない。
 */
export type ToolDenialKind = SDKToolNonExecutionKind;

/**
 * The subset that is a genuine permission denial. Interruption and
 * cancellation end a call without any permission judgement having been made,
 * so permission summaries must not count them.
 *
 * 日本語
 * そのうち、本当の意味での「権限拒否」にあたる部分集合。中断やキャンセルは権限判断を一切経ずに呼び出しを
 * 終わらせるものなので、権限の集計に数えてはならない。
 */
export type ToolPermissionDenialKind = SDKToolDenialKind;

// ---------------------------------------------------------------------------
// SDK bidirectional tool permission protocol
//
// When the CLI runs as an SDK subprocess, tool execution requires explicit
// permission from the parent process. The permission protocol works as follows:
//
//   1. query() encounters a tool_use block in the assistant's response
//   2. Before executing, it calls the `canUseTool` callback (if provided)
//   3. The callback sends a `control_request(can_use_tool)` to stdout
//   4. The SDK parent responds with `control_response` (allow/deny)
//   5. If denied, a synthetic error tool_result is created
//   6. If allowed, the tool is executed normally
//
// In TUI mode, the canUseTool callback is either not set (Scheduler handles
// approval internally) or set to a UI-based permission prompt.
// ---------------------------------------------------------------------------
// SDK 双方向ツール権限プロトコル
//
// CLI が SDK のサブプロセスとして動くとき、ツールの実行には親プロセスの明示的な許可が必要になる。
// 権限プロトコルは次のように動く:
//
//   1. query() がアシスタントの応答内で tool_use ブロックに出会う
//   2. 実行前に `canUseTool` コールバックを呼ぶ（指定されている場合）
//   3. コールバックが stdout に `control_request(can_use_tool)` を送る
//   4. SDK の親プロセスが `control_response`（許可/拒否）で応答する
//   5. 拒否なら、合成したエラーの tool_result を作る
//   6. 許可なら、ツールを通常どおり実行する
//
// TUI モードでは、canUseTool コールバックは未設定（Scheduler が内部で承認を扱う）か、
// UI ベースの権限プロンプトが設定される。

/**
 * Result of a tool permission check in the SDK bidirectional protocol.
 *
 * Internal representation, separate from the SDK wire format
 * (`PermissionResult` with `behavior` / `updatedInput`).
 * Conversion between the two happens in `parsePermissionDecision`.
 *
 * 日本語
 * SDK 双方向プロトコルにおけるツール権限チェックの結果。
 *
 * 内部表現であり、SDK の wire 形式（`behavior` / `updatedInput` を持つ `PermissionResult`）とは別物。
 * 両者の変換は `parsePermissionDecision`（cli/src/headless/permission.ts）で行う。
 */
export interface ToolPermissionDecision {
  /** Whether the tool is allowed to execute. （ツールの実行が許可されたか） */
  allowed: boolean;
  /**
   * Scope of an allow decision. Omitted means allow this invocation only.
   * Used by repeated-tool-call prompts to support session-scoped exact-call
   * approvals in SDK/headless permission paths.
   *
   * 日本語
   * 許可の有効範囲。省略時はこの 1 回の呼び出しだけを許可する。
   * 繰り返しツール呼び出しの確認プロンプトで使われ、SDK/ヘッドレスの権限経路でも
   * 「セッション中は全く同じ呼び出しを許可する」承認をサポートする。
   */
  permissionScope?: 'once' | 'session';
  /** Reason for denial (only meaningful when allowed=false). （拒否理由。allowed=false のときだけ意味を持つ） */
  reason?: string;
  /** Structured reason category for denial reports and SDK messages. （拒否レポートや SDK メッセージ用の、構造化された理由カテゴリ） */
  decisionReasonType?: SDKPermissionDeniedReasonType;
  /** Human-readable structured reason detail for denial reports and SDK messages. （拒否レポートや SDK メッセージ用の、人が読める理由の詳細） */
  decisionReason?: string;
  /** Stable denial outcome supplied by the permission decision boundary. （権限判断の境界で設定される、安定した拒否結果の種別） */
  toolDenialKind?: ToolDenialKind;
  /**
   * Replacement tool input provided by the SDK parent.
   *
   * When allowed, the agent-loop uses this value instead of the original
   * `block.input`, allowing the SDK to modify parameters before execution.
   *
   * 日本語
   * SDK の親プロセスが指定した、差し替え用のツール入力。
   *
   * 許可された場合、agent-loop は元の `block.input` の代わりにこの値を使う。これにより SDK は
   * 実行前にパラメーターを書き換えられる。
   */
  updatedInput?: Record<string, unknown>;
}

// 【補足】同じツール呼び出しが繰り返されたときに確認を求めるための情報。
// repeatCount: 繰り返し回数、threshold: 確認を出す閾値、inputKey: 同一判定に使う入力のキー、
// inputPreview: ユーザーに見せる入力の抜粋。
export interface RepeatedToolCallPermissionContext {
  toolName: string;
  repeatCount: number;
  threshold: number;
  inputKey: string;
  inputPreview: string;
}

// 【補足】権限確認を求める際の追加文脈。permissionKind が 'repeated_tool_call' なら繰り返し検出による確認。
export interface ToolPermissionRequestContext {
  permissionKind?: 'tool' | 'repeated_tool_call';
  repeatedToolCall?: RepeatedToolCallPermissionContext;
  decisionReasonType?: ToolPermissionDecision['decisionReasonType'];
  decisionReason?: string;
}

/**
 * Callback invoked before each tool execution to check permission.
 *
 * Implementations:
 *   - SDK mode: sends `control_request(can_use_tool)` to stdout, waits for response
 *   - TUI mode: shows a permission prompt to the user (future)
 *   - Test mode: returns a fixed decision
 *
 * 日本語
 * 各ツールの実行前に権限を確認するために呼ばれるコールバック。
 *
 * 実装例:
 *   - SDK モード: stdout に `control_request(can_use_tool)` を送り、応答を待つ
 *   - TUI モード: ユーザーに権限確認プロンプトを表示する（将来対応）
 *   - テストモード: 固定の判断結果を返す
 *
 * 【補足】Java の関数型インターフェースに相当する「関数型（function type）」の定義。戻り値は Promise なので、
 * 呼び出し側は await で親プロセスやユーザーの応答を非同期に待つ。
 *
 * @param toolName  - Name of the tool to be executed (e.g., "Bash", "Write") （実行するツール名）
 * @param toolInput - Tool input parameters （ツールの入力パラメーター）
 * @param toolUseId - Unique ID for this tool invocation (from the assistant's response) （このツール呼び出しの一意な ID。アシスタント応答由来）
 * @returns Permission decision (allow or deny with optional reason) （権限判断。許可、または理由付きの拒否）
 */
export type CanUseToolCallback = (
  toolName: string,
  toolInput: Record<string, unknown>,
  toolUseId: string,
  context?: ToolPermissionRequestContext,
) => Promise<ToolPermissionDecision>;

/**
 * Told to the model when the PermissionDenied hook reverses a refusal.
 *
 * The hook fires after a denial and may say the command is acceptable after all.
 * The call has already been refused at that point, so the only thing left is to
 * tell the model it may try again — silently retrying would hide a permission
 * decision from the transcript.
 *
 * 日本語
 * PermissionDenied フックが拒否を覆したときにモデルへ伝えるメッセージ。
 *
 * このフックは拒否の後に発火し、「やはりこのコマンドは許可してよい」と返すことがある。その時点で呼び出しは
 * すでに拒否済みなので、できるのはモデルに「再試行してよい」と伝えることだけ。黙って再試行すると、
 * 権限判断がトランスクリプトから見えなくなってしまう。
 * 【補足】core/src/tools/streaming-tool-executor.ts で使われる。
 */
export const PERMISSION_DENIED_HOOK_RETRY_MESSAGE =
  'The PermissionDenied hook indicated this command is now approved. You may retry it if you would like.';

// ---------------------------------------------------------------------------
// Placeholder schemas — 只给类型，不做运行时校验
// ---------------------------------------------------------------------------
// プレースホルダースキーマ — 型だけを与え、実行時の検証はしない

/**
 * "Branded passthrough" placeholder factory: validates at runtime that the
 * value is non-null/non-undefined (anything else passes), but types it as `T`.
 *
 * Why not `z.custom<T>()`? `z.custom` infers `T | undefined` for required
 * fields, which breaks `satisfies z.ZodType<MessageWithRequiredField>`.
 * `z.unknown().refine(...)` keeps the field strictly required.
 *
 * 日本語
 * 「ブランド付き素通し（branded passthrough）」プレースホルダーの生成関数。実行時には値が null/undefined で
 * ないことだけを検証し（それ以外は何でも通す）、型としては `T` を付ける。
 *
 * なぜ `z.custom<T>()` を使わないのか？ `z.custom` は必須フィールドの型を `T | undefined` と推論してしまい、
 * `satisfies z.ZodType<必須フィールドを持つメッセージ型>` が通らなくなる。
 * `z.unknown().refine(...)` ならフィールドを厳密に必須のまま保てる。
 *
 * 【補足】`as unknown as X` は TypeScript の二段キャスト。直接キャストできない型同士を、一度 unknown を経由して
 * 強制的に変換する（Java のキャストと違い実行時チェックは無く、コンパイラへの宣言に過ぎない）。
 */
function brandedPlaceholder<T>(): z.ZodType<T, T> {
  return z
    .unknown()
    .refine((v) => v !== undefined && v !== null) as unknown as z.ZodType<T, T>;
}

/** 用户消息（Anthropic `MessageParam`）。有 TS 类型，无运行时校验。 （ユーザーメッセージ。TS の型はあるが実行時検証はしない） */
export const APIUserMessagePlaceholder = lazySchema(() =>
  brandedPlaceholder<ProtoMessageParam>(),
);

/** Assistant 完整回复（`BetaMessage`）。有 TS 类型，无运行时校验。 （アシスタントの完全な応答。TS の型はあるが実行時検証はしない） */
export const APIAssistantMessagePlaceholder = lazySchema(() =>
  brandedPlaceholder<ProtoBetaMessage>(),
);

/** 流式 SSE 事件（`BetaRawMessageStreamEvent`）。有 TS 类型，无运行时校验。 （ストリーミングの SSE イベント。TS の型はあるが実行時検証はしない） */
export const RawMessageStreamEventPlaceholder = lazySchema(() =>
  brandedPlaceholder<ProtoBetaRawMessageStreamEvent>(),
);

/**
 * UUID 字符串（`crypto.randomUUID` 格式）。
 * Protocol 包把 `UUID` 定义为 `string` 别名，所以这里用 `z.string()` 即可。
 *
 * 日本語
 * UUID 文字列（`crypto.randomUUID` の形式）。
 * プロトコルパッケージは `UUID` を `string` の別名として定義しているので、ここは `z.string()` で十分。
 */
export const UUIDPlaceholder = lazySchema(() => z.string());

/** `NonNullableUsage` 的 placeholder。有 TS 类型，无运行时校验。 （`NonNullableUsage` のプレースホルダー。TS の型はあるが実行時検証はしない） */
export const NonNullableUsagePlaceholder = lazySchema(() =>
  brandedPlaceholder<NonNullableUsage>(),
);

// ---------------------------------------------------------------------------
// ModelUsage — result 消息里按模型拆分的 token / 花费明细
// ---------------------------------------------------------------------------
// ModelUsage — result メッセージに含まれる、モデル別のトークン数・費用の内訳

export const ModelUsageSchema = lazySchema(
  () =>
    z.object({
      inputTokens: z.number(),
      outputTokens: z.number(),
      cacheReadInputTokens: z.number(),
      cacheCreationInputTokens: z.number(),
      webSearchRequests: z.number(),
      costUSD: z.number(),
      contextWindow: z.number(),
      maxOutputTokens: z.number(),
      credits: z.number().optional(),
    }) satisfies z.ZodType<ModelUsage>,
);

// ---------------------------------------------------------------------------
// ApiKeySource — API key 的来源
// ---------------------------------------------------------------------------
// ApiKeySource — API キーの取得元

export const ApiKeySourceSchema = lazySchema(
  () =>
    z.enum([
      'user',
      'project',
      'org',
      'temporary',
      'oauth',
      'none',
    ]) satisfies z.ZodType<ProtoApiKeySource>,
);

// ---------------------------------------------------------------------------
// PermissionMode — 工具执行的权限策略
// ---------------------------------------------------------------------------
// PermissionMode — ツール実行の権限ポリシー

/**
 * Modes as they appear on the wire.
 *
 * This list is pinned by the published SDK's `PermissionMode` type, so it is not
 * generated from the component's five names: `bypassPermissions` is the old name
 * for `yolo`, and `plan` was never a permission mode. Callers normalize what
 * arrives with `parsePermissionMode`, which maps both onto the internal
 * vocabulary; aligning the SDK type itself is a change to that package.
 *
 * 日本語
 * wire 上に現れるモード名。
 *
 * この一覧は公開済み SDK の `PermissionMode` 型で固定されているため、権限コンポーネントが持つ 5 つの名前から
 * 生成してはいない。`bypassPermissions` は `yolo` の旧名で、`plan` は本来権限モードではない。
 * 受け取った値は呼び出し側が `parsePermissionMode`（core/src/permissions/permission-modes/modes.ts）で
 * 正規化し、両方を内部の用語に対応付ける。SDK の型自体を揃えるのは、そのパッケージ側の変更になる。
 */
export const PermissionModeSchema = lazySchema(
  () =>
    z.enum([
      'default',
      'acceptEdits',
      'bypassPermissions',
      'plan',
      'dontAsk',
      'auto',
    ]) satisfies z.ZodType<ProtoPermissionMode>,
);

// ---------------------------------------------------------------------------
// FastModeState — Haiku 快速模式开关状态
// ---------------------------------------------------------------------------
// FastModeState — Haiku 高速モードのオン/オフ状態（cooldown は一時休止中）

export const FastModeStateSchema = lazySchema(
  () =>
    z.enum(['off', 'cooldown', 'on']) satisfies z.ZodType<ProtoFastModeState>,
);

// ---------------------------------------------------------------------------
// SDKAssistantMessageError — assistant 消息上的错误分类
// ---------------------------------------------------------------------------
// SDKAssistantMessageError — assistant メッセージに付くエラーの分類

export const SDKAssistantMessageErrorSchema = lazySchema(
  () =>
    z.enum([
      'authentication_failed',
      'billing_error',
      'rate_limit',
      'invalid_request',
      'server_error',
      'unknown',
      'max_output_tokens',
    ]) satisfies z.ZodType<ProtoSDKAssistantMessageError>,
);

// ---------------------------------------------------------------------------
// SDKStatus — 瞬态 session 状态（如 compacting）
// ---------------------------------------------------------------------------
// SDKStatus — 一時的なセッション状態（例: compacting＝会話履歴の圧縮中）。null は特別な状態なし

export const SDKStatusSchema = lazySchema(
  () =>
    z.union([
      z.literal('compacting'),
      z.null(),
    ]) satisfies z.ZodType<ProtoSDKStatus>,
);

// ---------------------------------------------------------------------------
// SDKPermissionDenial — 被用户拒绝的工具调用
// ---------------------------------------------------------------------------
// SDKPermissionDenial — ユーザー（または権限ルール）に拒否されたツール呼び出し
// 【補足】下の SDKPermissionDeniedReasonTypeSchema などはファイル後方で定義されているが、
// lazySchema の中（初回呼び出し時に実行）で参照しているため、定義順の問題は起きない。

export const SDKPermissionDenialSchema = lazySchema(
  () =>
    z.object({
      tool_name: z.string(),
      tool_use_id: z.string(),
      tool_input: z.record(z.string(), z.unknown()),
      message: z.string().optional(),
      decision_reason_type: SDKPermissionDeniedReasonTypeSchema().optional(),
      decision_reason: z.string().optional(),
      tool_denial_kind: SDKToolDenialKindSchema().optional(),
    }) satisfies z.ZodType<SDKPermissionDenial>,
);

export const SDKToolDenialKindSchema = lazySchema(() =>
  z.enum([
    'user-rejected',
    'permission-rule',
    'automode-blocked',
    'automode-unavailable',
    'automode-parsing-error',
  ]),
);

export const SDKToolNonExecutionKindSchema = lazySchema(
  () =>
    z.enum([
      'user-rejected',
      'permission-rule',
      'automode-blocked',
      'automode-unavailable',
      'automode-parsing-error',
      'interrupted',
      'cancelled',
    ]) satisfies z.ZodType<SDKToolNonExecutionKind>,
);

// 【補足】.describe() の文字列はスキーマの説明（JSON Schema 生成時などに使われる）。訳: 「tool_result ブロック用の
// 表示メタデータで、tool_use_id をキーとする。無ければツールは最後まで実行された。user_feedback は人間が書いた
// 権限フィードバックがある場合のみ存在する。これはラッパー階層の兄弟要素であり、モデルに再送されることはない」。
export const SDKToolResultMetaSchema = lazySchema(
  () =>
    z.object({
      id: z.string(),
      non_execution_kind: SDKToolNonExecutionKindSchema(),
      user_feedback: z.string().optional(),
    })
      .describe(
        'Display metadata for tool_result blocks, keyed by tool_use_id. Absent means the tool ran to completion. user_feedback is only present for human-authored permission feedback. This is a wrapper-level sibling and is never replayed to the model.',
      ) satisfies z.ZodType<SDKToolResultMeta>,
);

export const SDKPermissionDeniedReasonTypeSchema = lazySchema(
  () =>
    z.enum([
      'rule',
      'mode',
      'subcommandResults',
      'permissionPromptTool',
      'hook',
      'asyncAgent',
      // Retained for reading sessions written before tool sandbox removal.
      // ツールのサンドボックス機能が削除される前に書かれたセッションを読み込むために残している。
      'sandboxOverride',
      'workingDir',
      'safetyCheck',
      'classifier',
      'repeatedToolCall',
      'other',
    ]) satisfies z.ZodType<SDKPermissionDeniedReasonType>,
);

// ---------------------------------------------------------------------------
// PluginInfo — 插件信息（含可选 source）
// ---------------------------------------------------------------------------
// PluginInfo — プラグイン情報（省略可能な source を含む）

export const PluginInfoSchema = lazySchema(
  () =>
    z.object({
      name: z.string(),
      path: z.string(),
      source: z.string().optional(),
    }) satisfies z.ZodType<ProtoPluginInfo>,
);
