/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ホスト型ランタイムの Hook 実行用内部 HTTP プロトコル（v3）の型定義と定数。
// Hook カタログ（どの Hook が登録されているか）の取得、Hook の実行、状態照会、取り消しの
// リクエスト/レスポンス形状を定義する。実装はなく型のみ。
// 主な利用箇所: packages/cli/src/serve/managed-hook-routes.ts（ルート実装）、
// packages/cli/src/serve/managed-hook-runtime.ts（Hook 実行ランタイム）、
// packages/cli/src/serve/managed-extension-runtime.ts。
import type {
  HookEventName,
  HooksConfigSource,
  HookExecutionOutcome,
  HookInput,
  HookOutput,
  PromptHookConfig,
} from '../hooks/types.js';
import type { OperationGrant } from './managed-extension-record.js';
import type { ManagedSessionKey } from './managed-session-records.js';

// 【補足】内部ルートのパス、同時実行数の上限（16）、リクエスト本文の最大サイズ（8 MiB）。
export const MANAGED_HOOK_ROUTE = '/internal/managed-runtime/v3/hooks';
export const MANAGED_HOOK_MAX_RUNNING = 16;
export const MANAGED_HOOK_MAX_REQUEST_BYTES = 8 * 1024 * 1024;

// 【補足】登録済みハンドラー（function 型 Hook の実体）への参照。ID と改訂番号で特定する。
export interface RegisteredHandlerRef {
  readonly handlerId: string;
  readonly handlerRevision: number;
}

// 【補足】カタログの特定の版を固定（pin）する識別子。definitionDigest で定義内容の改ざん・食い違いを検出する。
export interface ManagedHookCatalogPin {
  readonly catalogId: string;
  readonly catalogRevision: number;
  readonly definitionDigest: string;
}

// 【補足】カタログ内の 1 つの Hook の記述。
// - eventName / matcher: どのイベント（ツール名等）で発火するか
// - sequential: 他の Hook と順番に実行するか、onceKey: 1 回だけ実行するためのキー
// - failClosed: Hook 失敗時に処理をブロック（安全側）するか、async: 非同期実行か
// - config: Prompt Hook の設定、または command/http/function 型の概要
// - source / sourceTrusted / owner / agentScope: 出所と適用範囲（信頼性判断用）
export interface ManagedHookDescriptor {
  readonly source?: HooksConfigSource;
  readonly sourceTrusted?: boolean;
  readonly enabled?: boolean;
  readonly agentScope?: string;
  readonly owner?: {
    readonly sessionId: string;
    readonly agentId: string | null;
  };
  readonly plannerKey?: string;
  readonly hookId: string;
  readonly eventName: HookEventName;
  readonly matcher?: string;
  readonly sequential: boolean;
  readonly onceKey: string | null;
  readonly failClosed: boolean;
  readonly async: boolean;
  readonly config:
    | PromptHookConfig
    | {
        readonly type: 'command' | 'http' | 'function';
        readonly name?: string;
      };
  readonly handler?: RegisteredHandlerRef;
}

export interface ManagedHookCatalog extends ManagedHookCatalogPin {
  readonly hooks: readonly ManagedHookDescriptor[];
}

// 【補足】全リクエスト共通の識別情報（どのセッションのどの操作か）。
interface Identity {
  readonly sessionKey: ManagedSessionKey;
  readonly operationId: string;
}

export interface ManagedHookCatalogRequest extends Identity {
  readonly kind: 'hook-catalog';
  readonly pin: ManagedHookCatalogPin;
}

export interface ManagedHookExecute extends Identity {
  readonly kind: 'hook-execute';
  readonly pin: ManagedHookCatalogPin;
  readonly hookId: string;
  readonly input: HookInput;
  readonly grant: OperationGrant;
}

// 【補足】既存操作（targetOperationId）の状態照会 or 取り消し。交差型（&）とユニオン型（|）を
// 組み合わせ、kind が 'hook-status' か 'hook-cancel' のどちらかになる型を表す。
export type ManagedHookLookup = Identity & {
  readonly targetOperationId: string;
} & ({ readonly kind: 'hook-status' } | { readonly kind: 'hook-cancel' });

// 【補足】ルートが受け付ける全リクエストの判別可能ユニオン（discriminated union）。
// kind フィールドで分岐すると TypeScript が型を自動で絞り込む（Java の sealed interface + switch に近い）。
export type ManagedHookControl =
  | ManagedHookCatalogRequest
  | ManagedHookExecute
  | ManagedHookLookup;

// 【補足】Hook 1 回の実行結果（成否、結果区分、所要時間、出力、標準出力/エラー）。
export interface ManagedHookResult {
  readonly success: boolean;
  readonly outcome: HookExecutionOutcome;
  readonly duration: number;
  readonly output?: HookOutput;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly error?: string;
  // Stamped by the Runtime only on a receipt whose callback provably never
  // ran — the evaluation-fence republish and the pre-dispatch aborts — so a
  // reconciler never infers non-execution from a measured duration: at
  // millisecond resolution a callback cancelled or timed out inside its own
  // starting millisecond publishes a receipt otherwise identical to a
  // republish.
  //
  // 日本語
  // コールバックが確実に一度も実行されなかったレシート（評価フェンスによる再公開と、ディスパッチ前の
  // 中断）に限り、ランタイムがこのフラグを付ける。こうすることで、照合処理（reconciler）が計測された
  // 所要時間から「未実行」を推測しなくて済む。ミリ秒精度では、開始したその 1 ミリ秒内に取り消し・
  // タイムアウトしたコールバックのレシートは、再公開のレシートと見分けがつかないため。
  readonly notStarted?: true;
}

// 【補足】操作の状態ビュー。running（実行中）/ settled（確定）/ outcome_unknown（結果不明。
// 例: 実行中にプロセスが落ちて実行されたかどうか分からない）。
export interface ManagedHookOperationView {
  readonly operationId: string;
  readonly state: 'running' | 'settled' | 'outcome_unknown';
  readonly catalog?: ManagedHookCatalog;
  readonly result?: ManagedHookResult;
  readonly error?: { readonly code: string };
}
