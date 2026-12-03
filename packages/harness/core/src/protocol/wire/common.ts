/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Shared primitive value types for the CLI ↔ SDK wire protocol.
 *
 * Anything callback-shaped or carrying a runtime instance lives in the SDK
 * package, not here.
 *
 * 日本語
 * CLI ↔ SDK 間のワイヤープロトコルで共有される、基本的な値の型。
 * コールバック（関数）の形をしたものや実行時インスタンスを持つものは SDK パッケージ側に置き、ここには置かない。
 *
 * 【補足】このファイルの役割: CLI（エージェント本体）と SDK（それを外部プログラムから操作するライブラリ）が
 * 標準入出力で JSONL をやり取りする際の「共通部品」の型定義。JSON にシリアライズできる純粋なデータ型だけを置く
 * （関数や AbortSignal は JSON にできないため）。messages.ts・control.ts・hooks.ts などがここから import する。
 * Anthropic SDK の型（BetaMessage 等）を再エクスポートしているのは、メッセージ形式を Anthropic Messages API
 * 互換にしているため。
 */
import type { BetaMessage, BetaRawMessageStreamEvent, BetaUsage, BetaStopReason } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs';
import type { MessageParam } from '@anthropic-ai/sdk/resources';
export type { BetaMessage, BetaRawMessageStreamEvent, BetaUsage, BetaStopReason, MessageParam, };
/**
 * Wire-level UUID. We deliberately type it as plain `string` rather than
 * `crypto.UUID`'s template literal — the wire is a string, and using a
 * template literal made downstream zod schemas unable to express required
 * fields (zod treats template literals as `T | undefined` in `_input`).
 *
 * Consumers that want stricter UUID handling can cast at the boundary.
 *
 * 日本語
 * ワイヤー上の UUID。`crypto.UUID` のテンプレートリテラル型ではなく、あえて素の `string` にしている。
 * ワイヤー上ではただの文字列であり、テンプレートリテラル型にすると下流の zod スキーマで必須フィールドを
 * 表現できなくなったため（zod は `_input` 側でテンプレートリテラルを `T | undefined` と扱う）。
 * より厳密な UUID 扱いが必要な利用側は、境界でキャストすればよい。
 */
export type UUID = string;
/**
 * `BetaUsage` with every field non-null AND required.
 *
 * Anthropic's BetaUsage marks fields like `cache_creation_input_tokens` as
 * `number | null | undefined`, but the runtime always emits a number (zeroed
 * if absent). We tighten that here to remove null-checking noise on the
 * SDK side. The optional `request_id` is a product-specific extension threaded
 * through for tracing persisted transcripts.
 *
 * 日本語
 * すべてのフィールドを非 null かつ必須にした `BetaUsage`（トークン使用量）。
 * Anthropic の BetaUsage は `cache_creation_input_tokens` などを `number | null | undefined` としているが、
 * ランタイムは常に数値（無ければ 0）を出力する。SDK 側での null チェックの手間を省くため、ここで型を締める。
 * 任意の `request_id` は製品独自の拡張で、保存された会話記録（transcript）を追跡するために引き回す。
 *
 * 【補足】`[K in keyof BetaUsage]-?: NonNullable<...>` はマップ型（mapped type）。BetaUsage の全キー K について、
 * `-?` で「省略可能」を外し、NonNullable で null/undefined を型から除く。Java には無い、型を機械的に
 * 変換する TypeScript の機能。`& { ... }` は交差型（intersection）で、フィールドを追加している。
 */
export type NonNullableUsage = {
    [K in keyof BetaUsage]-?: NonNullable<BetaUsage[K]>;
} & {
    request_id?: string;
};
// 【補足】以下は SDK に返すアカウント情報・各種状態の列挙。文字列リテラルのユニオン型
// （`'a' | 'b'`）は Java の enum に相当するが、実行時はただの文字列として JSON に載る。
export type AccountInfo = {
    userId?: string;
    name?: string;
    email?: string;
    organization?: string;
    organizationName?: string;
    subscriptionType?: string;
    tokenSource?: string;
    apiKeySource?: string;
    apiProvider?: 'firstParty' | 'bedrock' | 'vertex' | 'foundry';
};
export type ApiKeySource = 'none' | 'user' | 'project' | 'org' | 'temporary' | 'oauth';
export type ExitReason = 'clear' | 'resume' | 'logout' | 'prompt_input_exit' | 'other' | 'bypass_permissions_disabled';
export type FastModeState = 'off' | 'cooldown' | 'on';
export type ConfigScope = 'local' | 'user' | 'project';
export type SettingSource = 'user' | 'project' | 'local';
export type SDKAssistantMessageError = 'authentication_failed' | 'billing_error' | 'rate_limit' | 'invalid_request' | 'server_error' | 'unknown' | 'max_output_tokens';
export type SDKStatus = 'compacting' | null;
// 【補足】EffortLevel はモデルにどれだけ推論の手間（effort）をかけさせるかの段階。
// ThinkingConfig は拡張思考（extended thinking）の設定で、type フィールドの値で 3 種類を区別する
// 判別可能ユニオン（discriminated union）。`if (cfg.type === 'enabled')` と書くと TypeScript が
// その分岐内で budgetTokens（思考に使えるトークン上限）が使える型だと自動で絞り込む。
export type EffortLevel = 'low' | 'medium' | 'high' | 'max';
export type ThinkingAdaptive = {
    type: 'adaptive';
};
export type ThinkingEnabled = {
    type: 'enabled';
    budgetTokens?: number;
};
export type ThinkingDisabled = {
    type: 'disabled';
};
export type ThinkingConfig = ThinkingAdaptive | ThinkingEnabled | ThinkingDisabled;
// 【補足】構造化出力（structured output）の指定。JSON Schema を渡すと、最終結果をそのスキーマに沿った JSON で返させる。
export type OutputFormatType = 'json_schema';
export type JsonSchemaOutputFormat = {
    type: 'json_schema';
    schema: Record<string, unknown>;
};
export type OutputFormat = JsonSchemaOutputFormat;
export type BaseOutputFormat = {
    type: OutputFormatType;
};
export type ModelInfo = {
    value: string;
    displayName: string;
    description: string;
    isEnabled?: boolean;
    isNew?: boolean;
};
export type PluginInfo = {
    name: string;
    path: string;
    source?: string;
};
// 【補足】モデルごとの使用量集計（入出力トークン・キャッシュ読み書きトークン・Web 検索回数・推定コスト USD・
// コンテキストウィンドウ長・最大出力トークン）。結果メッセージ（messages.ts の SDKResultMessage）に載る。
export type ModelUsage = {
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens: number;
    cacheCreationInputTokens: number;
    webSearchRequests: number;
    costUSD: number;
    contextWindow: number;
    maxOutputTokens: number;
};
export type SlashCommand = {
    name: string;
    description: string;
    argumentHint: string;
};
export type ToolConfig = {
    askUserQuestion?: {
        previewFormat?: 'markdown' | 'html';
    };
};
export type SdkPluginConfig = {
    type: 'local';
    path: string;
};