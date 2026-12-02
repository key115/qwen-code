/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import type {
  ToolCallConfirmationDetails,
  ToolConfirmationOutcome,
  ToolConfirmationPayload,
  ToolLocation,
  ToolResult,
  ToolResultDisplay,
} from '../tools/tools.js';
import { ToolNames } from '../tools/tool-names.js';

// 【補足】このファイルの役割: ツール実行を「どこで実行するか」から切り離すための抽象
// ExecutionEnvironment インターフェースと、関連する型・エラー・定数を定義する。
// 実装は local-execution-environment.ts（同一プロセス）、container-execution-environment.ts
// （コンテナ内のワーカープロセス）、ssh-execution-environment.ts（SSH 先）など。
// 利用側は packages/core/src/tools/execution-tool.ts（各ツール呼び出しを環境へ委譲）、
// packages/core/src/config/config.ts（環境の保持・後始末）、tools/tool-registry.ts など。
// 後半の ExecutionWorker* 型は、ホストとワーカープロセス間の 1 行 1 JSON プロトコルの形を定める
// （execution-worker.ts / container-execution-environment.ts が送受信する）。

// 【補足】実行環境へ委譲できるツール（ファイル読み書き・編集・検索・シェル等）の名前集合。
// 本番コードではなく主に packages/core/src/tools/agent/agent-override.test.ts で参照されている。
export const EXECUTION_TOOL_NAMES = new Set<string>([
  ToolNames.READ_FILE,
  ToolNames.WRITE_FILE,
  ToolNames.EDIT,
  ToolNames.NOTEBOOK_EDIT,
  ToolNames.GLOB,
  ToolNames.GREP,
  ToolNames.LS,
  ToolNames.SHELL,
  ToolNames.TASK_STOP,
]);

/**
 * The first-phase tools a Managed session runs in its Runtime worker, the
 * set that worker admits.
 *
 * 日本語
 * Managed セッションが Runtime ワーカー内で実行する第 1 段階のツール群で、
 * そのワーカーが受け付けるツールの集合。
 * 【補足】config.ts と tools/tool-registry.ts で、Managed Runtime に回すツールの判定に使われる。
 * ReadonlySet<string> 型で公開し、利用側から add/delete できないようにしている。
 */
export const MANAGED_RUNTIME_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  ToolNames.READ_FILE,
  ToolNames.WRITE_FILE,
  ToolNames.EDIT,
  ToolNames.SHELL,
]);

/** JSON with sorted object keys, so equal parameters compare equal. （オブジェクトのキーをソートして JSON 化する。キー順が違っても同じパラメータなら同じ文字列になる） */
// 【補足】JSON.stringify の第 2 引数（replacer）で、配列以外のオブジェクトをキー昇順に並べ替えた
// 新オブジェクトに置き換えている（入れ子にも再帰的に適用される）。
// packages/core/src/tools/execution-tool.ts で、prepare 済みパラメータが後から変更されていないかの比較に使われる。
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, nested: unknown) =>
    nested && typeof nested === 'object' && !Array.isArray(nested)
      ? Object.fromEntries(
          Object.entries(nested).sort(([left], [right]) =>
            left < right ? -1 : left > right ? 1 : 0,
          ),
        )
      : nested,
  );
}

/** The error kind a turn fails with when a Runtime call outcome is unknown. （Runtime 呼び出しの結果が不明なときに、ターンが失敗する際のエラー種別） */
export const MANAGED_RUNTIME_OUTCOME_UNKNOWN =
  'managed_runtime_outcome_unknown';

/**
 * A Runtime tool call ended without an outcome the host could learn: the
 * call may or may not have taken effect, so it must neither be reported as
 * failed nor run again.
 *
 * 日本語
 * Runtime のツール呼び出しが、ホストが知り得る結果なしに終了したことを表す。
 * 呼び出しが実際に効果を持ったかどうか分からないため、失敗として報告してはならず、
 * 再実行もしてはならない。
 * 【補足】packages/core/src/core/coreToolScheduler.ts で instanceof により判別され、
 * 通常のエラーとは別扱い（onManagedRuntimeOutcomeUnknown が指定されていれば、呼び出しを error 状態にせず
 * そのコールバックへ通知して例外を再送出する）になる。config.ts で生成される箇所がある。
 */
export class ManagedRuntimeOutcomeUnknownError extends Error {
  readonly errorKind = MANAGED_RUNTIME_OUTCOME_UNKNOWN;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ManagedRuntimeOutcomeUnknownError';
  }
}

// 【補足】実行環境の後始末（dispose 等）に失敗したことを表すエラー。retryCleanup があれば
// 呼び出し側（config.ts / tools/agent/agent.ts）が後で後始末を再試行できる。
// `options?: ErrorOptions & {...}` は交差型（intersection type）で、標準の ErrorOptions（cause など）に
// 独自プロパティを足している。
export class ExecutionCleanupError extends Error {
  readonly retryCleanup?: () => Promise<void>;

  constructor(
    message?: string,
    options?: ErrorOptions & { retryCleanup?: () => Promise<void> },
  ) {
    super(message, options);
    this.retryCleanup = options?.retryCleanup;
  }
}

export interface ExecutionModification {
  oldContent: string;
  newContent: string;
}

// 【補足】prepare() に渡す、1 回のツール呼び出し（invocation）の準備要求。
// id は環境内で呼び出しを識別するキーで、以降の permission/execute/release などで使う。
export interface ExecutionPreparation {
  id: string;
  toolName: string;
  params: Record<string, unknown>;
  modification?: ExecutionModification;
  /**
   * The scheduler's function-call id for the call this invocation serves,
   * when it carries one. The environment-facing `id` stays the invocation's
   * own; durable records key on the scheduler's id so the recorded history
   * and the Runtime log name one call the same.
   *
   * 日本語
   * この呼び出し（invocation）が担当する呼び出しについて、スケジューラーの function-call id を
   * 持っている場合はその値。環境向けの `id` は呼び出し自身のものを使い続ける。
   * 永続的な記録はスケジューラーの id をキーにするため、記録された履歴と
   * Runtime ログが同じ呼び出しを同じ名前で指すことになる。
   */
  callId?: string;
}

// 【補足】prepare() の結果。検証・正規化済みのパラメータ、UI 表示用の説明文、影響するファイル位置。
export interface PreparedExecution {
  params: Record<string, unknown>;
  description: string;
  locations: ToolLocation[];
}

// 【補足】条件型（conditional type）`T extends unknown ? ... : never` は、ユニオン型の各メンバーに
// 個別に Omit を適用する（分配条件型）ためのイディオム。ToolCallConfirmationDetails はユニオンなので、
// 単純に Omit すると共通部分だけが残ってしまう。onConfirm コールバック（関数）はプロセス間で
// シリアライズできないため除外した型を ExecutionConfirmation とする。
type WithoutCallback<T> = T extends unknown ? Omit<T, 'onConfirm'> : never;
export type ExecutionConfirmation =
  WithoutCallback<ToolCallConfirmationDetails>;

/** One tool session; the owner must dispose it before releasing its workspace. （1 つのツールセッション。所有者はワークスペースを解放する前に dispose しなければならない） */
// 【補足】ツール呼び出し 1 回のライフサイクル（すべて id = ExecutionPreparation.id で関連付け）:
//   1. prepare: パラメータ検証・説明文生成
//   2. permission: 権限判定（allow/ask/deny 等）
//   3. confirmation / confirm: ユーザー確認が必要な場合の詳細取得と回答反映
//   4. execute: 実行（updateOutput でストリーミング出力）
//   5. release: 呼び出し状態の解放
// すべての非同期メソッドは AbortSignal を受け取り、中断に対応する。
export interface ExecutionEnvironment {
  // 【補足】この環境が扱えるツール名。未指定なら制限なし（config.ts で has() により絞り込みに使う）。
  readonly toolNames?: ReadonlySet<string>;
  /** Temporary output store shared with the harness and owned by this session. （ハーネスと共有され、このセッションが所有する一時出力の保存先） */
  readonly outputDirectory?: string;
  prepare(
    request: ExecutionPreparation,
    signal: AbortSignal,
  ): Promise<PreparedExecution>;
  permission(id: string, signal: AbortSignal): Promise<PermissionDecision>;
  confirmation(id: string, signal: AbortSignal): Promise<ExecutionConfirmation>;
  confirm(
    id: string,
    outcome: ToolConfirmationOutcome,
    payload: ToolConfirmationPayload | undefined,
    signal: AbortSignal,
  ): Promise<void>;
  execute(
    id: string,
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
  ): Promise<ToolResult>;
  modificationContent(
    toolName: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ current: string; proposed: string }>;
  release(id: string, signal: AbortSignal): Promise<void>;
  invalidateReadCache(paths?: readonly string[]): Promise<void>;
  dispose(): Promise<void>;
}

// 【補足】Config と中断シグナルから実行環境を非同期に生成するファクトリ関数の型。
export type ExecutionEnvironmentFactory = (
  config: Config,
  signal: AbortSignal,
) => Promise<ExecutionEnvironment>;

// 【補足】ホスト→ワーカーの要求本体。method をタグにした判別可能ユニオン（discriminated union）で、
// ExecutionEnvironment の各メソッド呼び出しに 1 対 1 で対応する（execution-worker.ts の dispatch 参照）。
export type ExecutionWorkerRequest =
  | { method: 'prepare'; request: ExecutionPreparation }
  | {
      method: 'permission' | 'confirmation' | 'execute' | 'release';
      invocationId: string;
    }
  | {
      method: 'confirm';
      invocationId: string;
      outcome: ToolConfirmationOutcome;
      payload?: ToolConfirmationPayload;
    }
  | {
      method: 'modificationContent';
      toolName: string;
      params: Record<string, unknown>;
    }
  | { method: 'invalidateReadCache'; paths?: readonly string[] }
  | { method: 'dispose' };

// 【補足】ワーカープロセス起動時にコマンドライン引数（JSON）で渡す設定。
// container-execution-environment.ts が組み立て、execution-worker.ts の
// createExecutionWorkerEnvironment() が Config に反映する。
// `ReturnType<Config['getFileFilteringOptions']>` はメソッドの戻り値型を取り出す型演算で、
// Config 側の型変更に自動で追従させるための書き方。
export interface ExecutionWorkerOptions {
  workspace: string;
  outputDirectory?: string;
  sessionId: string;
  truncateToolOutputLines: number;
  truncateToolOutputThreshold?: number;
  fileReadCacheDisabled: boolean;
  fileFiltering?: ReturnType<Config['getFileFilteringOptions']>;
  defaultFileEncoding?: ReturnType<Config['getDefaultFileEncoding']>;
  shellDefaultTimeoutMs?: number;
  shellHeartbeatIntervalMs?: number;
  maxBufferedOutputBytes?: number;
}

// 【補足】stdin に流れる 1 行分のメッセージ。新規要求 { id, request } か、中断要求 { cancel: id }。
export type ExecutionWorkerMessage =
  | { id: string; request: ExecutionWorkerRequest }
  | { cancel: string };

// 【補足】stdout に流れる 1 行分の応答。成功（result）・失敗（error）・途中経過（update、execute のみ）の 3 種。
export type ExecutionWorkerReply =
  | { id: string; result: unknown }
  | { id: string; error: string }
  | { id: string; update: ToolResultDisplay };
