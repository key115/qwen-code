/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import {
  ShellTerminationError,
  type ProcessExecutionTiming,
} from '../utils/ShellCommand.js';
import type { ShellType } from '../utils/shell/shellProvider.js';
import { runLogger } from '../utils/runLogger.js';
import {
  evictTaskOutput,
  MAX_TASK_OUTPUT_BYTES_DISPLAY,
} from '../utils/task/diskOutput.js';
import { sanitizeOutput } from '../utils/textUtils.js';
import {
  enqueuePendingNotification,
  removeByFilter,
} from './messageQueueManager.js';
import {
  buildTaskNotificationXml,
  buildCompletionSummary,
  buildMonitorCompletionSummary,
  type TaskNotificationStatus,
} from './taskNotification.js';
import {
  createTaskUpdatedEvent,
  enqueueSubagentSdkEvent,
} from '../agents/subagent-sdk-events.js';

// 【補足】このファイルの役割: シェルコマンド・PTY・Monitor・サブエージェント・フックなど
// 「時間のかかる実行」を ID で一元管理し、フォアグラウンド⇔バックグラウンドの切り替え、
// 出力の購読、終了時の通知、強制終了（kill）までのライフサイクルを受け持つ。
// 全メソッドが static で、プロセス全体で 1 つのレジストリ（Map）を共有するシングルトン的な設計。
// 実行の 2 種類:
// - external: 実プロセスを持つ実行（core/src/services/shellExecutionService.ts、core/src/tools/bash-pty.ts が
//   attachExecution() で登録。ID は OS の PID）
// - virtual: プロセスを持たない論理的な実行（サブエージェントやフック。core/src/agents/subagent-tool.ts、
//   hooks/hookSystem.ts などが createExecution() で作成。ID は 2,000,000,000 以上の採番値）
// 典型的な流れ: 登録 → 呼び出し元は result（Promise）を待つ → ユーザー操作やタイムアウトで background() →
//   呼び出し元の待ちは即解決（「バックグラウンドに移った」結果）→ 実行が終わったら settleExecution() で
//   <task-notification> XML をメッセージキューに積み、次のターンで LLM に完了を知らせる。
// 終了処理: cli/src/utils/cleanup.ts などが terminateAll() を呼んで残りを全部止める。

// 【補足】実行方式。child_process = 子プロセス、none = プロセスを持たない（virtual）実行。
export type ExecutionMethod = 'child_process' | 'none';

// 【補足】実行結果。フォアグラウンドで完了した場合は実際の終了コード等が入り、
// バックグラウンドに移った場合は backgrounded: true と、その時点までの出力が入る。
// - output: 表示用にデコード済みの出力、rawOutput: 生のバイト列
// - exitCode / signal: どちらも null なら「まだ終わっていない」（バックグラウンド移行時など）
// - aborted: ユーザーによるキャンセル、timedOut: タイムアウト
export interface ExecutionResult {
  processTiming?: ProcessExecutionTiming;
  rawOutput?: Buffer;
  output: string;
  /** Captured stdout when the caller requests stream-preserving execution. （呼び出し元がストリームを分けて保持する実行を要求した場合に取得した stdout） */
  stdout?: string;
  /** Captured stderr when the caller requests stream-preserving execution. （同様に取得した stderr） */
  stderr?: string;
  exitCode: number | null;
  signal: number | null;
  error: Error | null;
  aborted: boolean;
  timedOut?: boolean;
  timeoutMs?: number;
  /** The command was terminated after its task output file exceeded the hard cap. （タスクの出力ファイルが上限サイズを超えたため、コマンドが強制終了された） */
  outputLimitExceeded?: boolean;
  pid: number | undefined;
  executionMethod: ExecutionMethod;
  backgrounded?: boolean;
  backgroundReason?: BackgroundReason;
  /** Path to the raw .output file when it was too large to read fully into memory. （出力が大きすぎてメモリに全部読み込めない場合の、生の .output ファイルのパス） */
  outputFilePath?: string;
  /** Size in bytes of the raw .output file. （生の .output ファイルのバイト数） */
  outputFileSize?: number;
}

/**
 * Why a foreground execution was detached into the background.
 * - `user`: the user explicitly pressed the background shortcut.
 * - `model`: the model requested background execution via tool parameters.
 * - `timeout`: foreground execution hit its timeout and was preserved.
 * - `auto`: the system proactively detached execution for policy or budget reasons.
 *
 * 日本語
 * フォアグラウンドの実行がバックグラウンドに切り離された理由。
 * - `user`: ユーザーがバックグラウンド化のショートカットを明示的に押した。
 * - `model`: モデルがツールのパラメータでバックグラウンド実行を要求した。
 * - `timeout`: フォアグラウンド実行がタイムアウトに達し、（止めずに）保持された。
 * - `auto`: ポリシーや予算上の理由で、システムが自発的に切り離した。
 */
export type BackgroundReason = 'user' | 'model' | 'timeout' | 'auto';

// 【補足】登録・作成時に返すハンドル。pid は実行 ID（external なら OS の PID）。
// result は実行の完了、またはバックグラウンドへの移行のどちらか早い方で解決される Promise。
export interface ExecutionHandle {
  pid: number | undefined;
  result: Promise<ExecutionResult>;
}

// 【補足】subscribe() の購読者に届くイベント。type の値で形が決まる判別可能なユニオン型:
// 'data' = 出力の断片（またはスナップショット全体）、'exit' = 終了。
export type ExecutionOutputEvent =
  | {
      type: 'data';
      chunk: string;
      /** Total line count (estimated for large files). （総行数。大きなファイルでは推定値） */
      totalLines?: number;
      /** Total byte count of all output so far. （これまでの出力全体のバイト数） */
      totalBytes?: number;
      /** True when `chunk` is a full output snapshot instead of an incremental delta. （`chunk` が差分ではなく出力全体のスナップショットなら true） */
      isSnapshot?: boolean;
    }
  | {
      type: 'exit';
      exitCode: number | null;
      signal: number | null;
    };

// 【補足】completeExecution() に渡す完了情報。省略時は正常終了（exitCode 0）扱い。
export interface ExecutionCompletionOptions {
  exitCode?: number | null;
  signal?: number | null;
  error?: Error | null;
  aborted?: boolean;
}

// 【補足】実プロセスを持つ実行（external）を attachExecution() で登録するときの情報。
// 関数型のプロパティ（getBackgroundOutput, writeInput, background, kill, isActive など）は、
// 実プロセスを実際に操作するための「コールバック」で、このサービスは中身を知らずに呼ぶだけ
// （Java でいえばインターフェースの実装を渡す Strategy パターンに近い）。
export interface ExternalExecutionRegistration {
  shellType?: ShellType;
  executionMethod: ExecutionMethod;
  /** Stable task identifier exposed to model tools and SDK consumers. （モデルのツールや SDK 利用者に公開する、安定したタスク ID） */
  taskId?: string;
  /** Session that owns the execution. （この実行を所有するセッション） */
  sessionId?: string;
  /** Subagent that created the execution. Undefined for the main session. （この実行を作ったサブエージェント。メインセッションなら undefined） */
  ownerAgentId?: string;
  /** Distinguishes ordinary background Bash from Monitor. （通常のバックグラウンド Bash と Monitor を区別する） */
  taskKind?: 'bash' | 'monitor';
  /** Tool call that launched the execution. （この実行を起動したツール呼び出し） */
  toolUseId?: string;
  /** Per-turn identity snapshot captured when the execution was created. （実行作成時に取得した、ターン単位の識別情報のスナップショット） */
  customContext?: Readonly<Record<string, string>>;
  /** Makes this execution eligible for SDK foreground-to-background control. （SDK からのフォアグラウンド→バックグラウンド切り替えの対象にする） */
  backgroundControlType?: 'local_bash' | 'local_agent';
  /** Human-readable label for the background task UI (e.g. the command string). （バックグラウンドタスク UI に表示する人間向けのラベル（例: コマンド文字列）） */
  label?: string;
  /** Original shell command for local Bash and Monitor tasks. （ローカルの Bash/Monitor タスクの元のシェルコマンド） */
  command?: string;
  /** Output file path for the background task (used in XML notification). （バックグラウンドタスクの出力ファイルのパス（XML 通知で使う）） */
  outputPath?: string;
  // 【補足】以下 initialOutput〜isActive: 初期出力、現在の出力取得、購読開始時のスナップショット取得、
  // 標準入力への書き込みなど、実プロセス側の操作を委ねるコールバック。
  initialOutput?: string;
  getBackgroundOutput?: () => string;
  getSubscriptionSnapshot?: () => string | undefined;
  writeInput?: (input: string) => void;
  /** Transition the underlying execution before releasing the foreground caller. （フォアグラウンドの呼び出し元を解放する前に、下層の実行をバックグラウンド状態へ移行させる。false を返すと移行を拒否） */
  background?: (taskId?: string) => boolean;
  kill?: () => void | Promise<void>;
  isActive?: () => boolean;
  formatInjection?: FormatInjectionFn;
  completionBehavior?: CompletionBehavior;
}

// 【補足】createExecution() や setTaskMetadata() で付与するタスク情報（各項目の意味は上の登録情報と同じ）。
export interface ExecutionTaskMetadata {
  shellType?: ShellType;
  taskId?: string;
  sessionId?: string;
  ownerAgentId?: string;
  taskKind?: 'bash' | 'monitor';
  toolUseId?: string;
  /** Per-turn identity snapshot captured when the execution was created. （実行作成時に取得した、ターン単位の識別情報のスナップショット） */
  customContext?: Readonly<Record<string, string>>;
  /** Makes this execution eligible for SDK foreground-to-background control. （SDK からのフォアグラウンド→バックグラウンド切り替えの対象にする） */
  backgroundControlType?: 'local_bash' | 'local_agent';
  outputPath?: string;
}

/**
 * Callback that an execution creator provides to control how its output
 * is formatted when reinjected into the model conversation after backgrounding.
 * Return `null` to skip injection entirely.
 *
 * 日本語
 * バックグラウンド化した実行が終わったとき、その出力をモデルとの会話へ再注入する際の整形方法を
 * 実行の作成者が制御するためのコールバック。`null` を返すと注入自体を行わない。
 */
export type FormatInjectionFn = (
  output: string,
  error: Error | null,
) => string | null;

/**
 * Controls what happens when a backgrounded execution completes:
 * - `'inject'`  — full formatted output is injected into the conversation; task auto-dismisses from UI.
 * - `'notify'`  — a short pointer (e.g. "output saved to /tmp/...") is injected; task auto-dismisses from UI.
 * - `'silent'`  — nothing is injected; task stays in the UI until manually dismissed.
 *
 * Background shell commands always use `'notify'` (unconditional).
 * The `'silent'` option is reserved for internal tasks (e.g. skill extraction) that
 * should not trigger agent responses.
 *
 * The distinction between `inject` and `notify` is semantic for now (both inject + dismiss),
 * but enables the system to treat them differently in the future (e.g. LLM-decided injection).
 *
 * 日本語
 * バックグラウンド化した実行が完了したときの扱いを制御する:
 * - `'inject'`  — 整形済みの出力全体を会話に注入する。タスクは UI から自動的に消える。
 * - `'notify'`  — 短い案内（例: 「出力は /tmp/... に保存されました」）を注入する。タスクは UI から自動的に消える。
 * - `'silent'`  — 何も注入しない。手動で閉じるまでタスクは UI に残る。
 *
 * バックグラウンドのシェルコマンドは常に `'notify'` を使う（無条件）。
 * `'silent'` は、エージェントの応答を引き起こすべきでない内部タスク（例: スキル抽出）のために予約されている。
 *
 * `inject` と `notify` の違いは現時点では意味上のものだけ（どちらも注入して消える）だが、
 * 将来的に両者を別扱いできるようにしている（例: 注入するかを LLM が決める）。
 */
export type CompletionBehavior = 'inject' | 'notify' | 'silent';

// 【補足】内部で保持する実行状態の共通部分。backgrounded（バックグラウンド化済みか）と
// notified（完了通知を積んだか）がライフサイクル上の重要なフラグ。
interface ManagedExecutionBase {
  backgroundReason?: BackgroundReason;
  shellType?: ShellType;
  startedAt: number;
  executionMethod: ExecutionMethod;
  taskId?: string;
  sessionId?: string;
  ownerAgentId?: string;
  taskKind?: 'bash' | 'monitor';
  toolUseId?: string;
  /** Per-turn identity snapshot captured when the execution was created. （実行作成時に取得した、ターン単位の識別情報のスナップショット） */
  customContext?: Readonly<Record<string, string>>;
  backgroundControlType?: 'local_bash' | 'local_agent';
  label?: string;
  command?: string;
  output: string;
  backgrounded?: boolean;
  /** Atomic dedup flag — once set, no duplicate notification is enqueued. （重複防止フラグ。一度立てば通知が二重に積まれることはない） */
  notified?: boolean;
  /** Output file path for the background task (used in XML notification). （バックグラウンドタスクの出力ファイルのパス（XML 通知で使う）） */
  outputPath?: string;
  formatInjection?: FormatInjectionFn;
  completionBehavior?: CompletionBehavior;
  getBackgroundOutput?: () => string;
  getSubscriptionSnapshot?: () => string | undefined;
}

/**
 * Payload emitted when an execution is moved to the background.
 *
 * 日本語
 * 実行がバックグラウンドに移されたときに通知されるデータ。
 * 【補足】UI はこれを受けてバックグラウンドタスク一覧に項目を追加する。
 */
export interface BackgroundStartInfo {
  shellType?: ShellType;
  executionId: number;
  executionMethod: ExecutionMethod;
  taskId?: string;
  sessionId?: string;
  ownerAgentId?: string;
  taskKind?: 'bash' | 'monitor';
  toolUseId?: string;
  /** Per-turn identity snapshot captured when the execution was created. （実行作成時に取得した、ターン単位の識別情報のスナップショット） */
  customContext?: Readonly<Record<string, string>>;
  outputPath?: string;
  command?: string;
  label: string;
  output: string;
  reason?: BackgroundReason;
  completionBehavior: CompletionBehavior;
}

export type BackgroundStartListener = (info: BackgroundStartInfo) => void;

/**
 * Payload emitted when a previously-backgrounded execution settles.
 *
 * 日本語
 * 以前にバックグラウンド化した実行が決着（完了・失敗・中断）したときに通知されるデータ。
 * 【補足】購読者の例: core/src/tasks/execution-bridge.ts（タスク一覧の状態更新）。
 */
export interface BackgroundCompletionInfo {
  shellType?: ShellType;
  taskKind?: 'bash' | 'monitor';
  backgroundReason?: BackgroundReason;
  processTiming?: ProcessExecutionTiming;
  aborted: boolean;
  timedOut?: boolean;
  executionId: number;
  executionMethod: ExecutionMethod;
  taskId?: string;
  sessionId?: string;
  toolUseId?: string;
  command?: string;
  startedAt: number;
  exitCode: number | null;
  signal: number | null;
  output: string;
  error: Error | null;
  /** Pre-formatted injection text from the execution creator, or `null` if skipped. （実行の作成者が整形済みの注入テキスト。注入しない場合は `null`） */
  injectionText: string | null;
  completionBehavior: CompletionBehavior;
}

export type BackgroundCompletionListener = (
  info: BackgroundCompletionInfo,
) => void;

// 【補足】virtual（プロセスなし）実行の状態。kill 時は onKill コールバックを呼ぶ。
interface VirtualExecutionState extends ManagedExecutionBase {
  kind: 'virtual';
  onKill?: (reason?: string) => void | Promise<void>;
}

// 【補足】external（実プロセスあり）実行の状態。登録時に渡されたコールバックを保持する。
interface ExternalExecutionState extends ManagedExecutionBase {
  kind: 'external';
  writeInput?: (input: string) => void;
  background?: (taskId?: string) => boolean;
  kill?: () => void | Promise<void>;
  isActive?: () => boolean;
}

// 【補足】kind プロパティで判別するユニオン型。`execution.kind === 'external'` と比較すると、
// その分岐内で TS が自動的に ExternalExecutionState 型に絞り込む（型の narrowing）。
type ManagedExecutionState = VirtualExecutionState | ExternalExecutionState;

/** Resolve the effective completion behavior for a managed execution. （管理対象の実行について、実際に適用する完了時の挙動を決める） */
// 【補足】明示指定があればそれ。なければ整形関数（formatInjection）があるときは 'inject'、無ければ 'notify'。
function resolveCompletionBehavior(
  execution: ManagedExecutionBase,
): CompletionBehavior {
  return (
    execution.completionBehavior ??
    (execution.formatInjection ? 'inject' : 'notify')
  );
}

// 【補足】virtual 実行の ID はここから採番する。OS の PID と衝突しないよう十分大きな値にしている
// （isActive() でも、この値以上なら OS プロセスではないと判断する）。
const NON_PROCESS_EXECUTION_ID_START = 2_000_000_000;

/**
 * Central owner for execution backgrounding lifecycle across shell and tools.
 *
 * 日本語
 * シェルや各種ツールにまたがって、実行のバックグラウンド化のライフサイクルを一元的に所有するクラス。
 *
 * 【補足】static フィールドの役割:
 * - activeExecutions: 実行 ID → 実行状態（実行中のもの）
 * - activeResolvers: 実行 ID → 呼び出し元が待っている result Promise の resolve 関数
 *   （バックグラウンド化または完了で呼ばれ、削除される。残っている = フォアグラウンドで待たれている）
 * - activeListeners: 実行 ID → 出力・終了イベントの購読者
 * - pendingKills: 実行 ID → 進行中の kill 処理（二重 kill を防ぐ）
 * - exitedExecutionInfo: 終了済み実行の終了コード（5 分間だけ保持。終了直後に onExit() されても答えられるように）
 * - backgroundStartListeners / backgroundCompletionListeners: バックグラウンド化・完了の購読者（主に UI）
 */
export class ExecutionLifecycleService {
  private static readonly EXIT_INFO_TTL_MS = 5 * 60 * 1000;
  private static nextExecutionId = NON_PROCESS_EXECUTION_ID_START;

  private static activeExecutions = new Map<number, ManagedExecutionState>();
  private static activeResolvers = new Map<
    number,
    (result: ExecutionResult) => void
  >();
  private static activeListeners = new Map<
    number,
    Set<(event: ExecutionOutputEvent) => void>
  >();
  private static pendingKills = new Map<number, Promise<void>>();
  private static exitedExecutionInfo = new Map<
    number,
    { exitCode: number; signal?: number }
  >();
  private static backgroundCompletionListeners =
    new Set<BackgroundCompletionListener>();

  private static backgroundStartListeners = new Set<BackgroundStartListener>();

  /**
   * Registers a listener that fires when any execution is moved to the background.
   * This is the hook for the UI to automatically discover backgrounded executions.
   *
   * 日本語
   * いずれかの実行がバックグラウンドに移されたときに呼ばれるリスナーを登録する。
   * UI がバックグラウンド化された実行を自動的に見つけるためのフック（接続点）である。
   */
  static onBackground(listener: BackgroundStartListener): void {
    this.backgroundStartListeners.add(listener);
  }

  /**
   * Unregisters a background start listener.
   *
   * 日本語
   * バックグラウンド開始リスナーの登録を解除する。
   */
  static offBackground(listener: BackgroundStartListener): void {
    this.backgroundStartListeners.delete(listener);
  }

  /**
   * Registers a listener that fires when a previously-backgrounded
   * execution settles (completes or errors).
   *
   * 日本語
   * 以前にバックグラウンド化された実行が決着（完了またはエラー）したときに呼ばれるリスナーを登録する。
   */
  static onBackgroundComplete(listener: BackgroundCompletionListener): void {
    this.backgroundCompletionListeners.add(listener);
  }

  /**
   * Unregisters a background completion listener.
   *
   * 日本語
   * バックグラウンド完了リスナーの登録を解除する。
   */
  static offBackgroundComplete(listener: BackgroundCompletionListener): void {
    this.backgroundCompletionListeners.delete(listener);
  }

  // 【補足】終了情報を一定時間（EXIT_INFO_TTL_MS = 5 分）だけ保持し、タイマーで自動削除する。
  // unref() により、このタイマーがプロセスの終了を妨げない。
  private static storeExitInfo(
    executionId: number,
    exitCode: number,
    signal?: number,
  ): void {
    this.exitedExecutionInfo.set(executionId, {
      exitCode,
      signal,
    });
    setTimeout(() => {
      this.exitedExecutionInfo.delete(executionId);
    }, this.EXIT_INFO_TTL_MS).unref();
  }

  // 【補足】virtual 実行用の新しい ID を採番する（使用中の ID は飛ばす）。
  private static allocateExecutionId(): number {
    let executionId = ++this.nextExecutionId;
    while (this.activeExecutions.has(executionId)) {
      executionId = ++this.nextExecutionId;
    }
    return executionId;
  }

  // 【補足】呼び出し元に返す「まだ決まっていない結果」の Promise を作り、resolve 関数を保存しておく。
  // 後で background() や settleExecution() がこの resolve を呼んで呼び出し元の await を解く
  // （Java の CompletableFuture を作って後から complete() するのと同じ発想）。
  private static createPendingResult(
    executionId: number,
  ): Promise<ExecutionResult> {
    return new Promise<ExecutionResult>((resolve) => {
      this.activeResolvers.set(executionId, resolve);
    });
  }

  // 【補足】kill されたときの結果を作る。終了コード 130 は Unix で Ctrl+C（SIGINT）終了を表す慣例値。
  private static createAbortedResult(
    executionId: number,
    execution: ManagedExecutionState,
  ): ExecutionResult {
    const output = execution.getBackgroundOutput?.() ?? execution.output;
    return {
      rawOutput: Buffer.from(output, 'utf8'),
      output,
      exitCode: 130,
      signal: null,
      error: new Error('Operation cancelled by user.'),
      aborted: true,
      pid: executionId,
      executionMethod: execution.executionMethod,
    };
  }

  /**
   * Resets lifecycle state for isolated unit tests.
   *
   * 日本語
   * 単体テストを互いに独立させるため、ライフサイクルの状態をすべて初期化する。
   * 【補足】static 状態はテスト間で共有されてしまうため、テストの beforeEach 等から呼ぶ。
   */
  static resetForTest(): void {
    this.activeExecutions.clear();
    this.activeResolvers.clear();
    this.activeListeners.clear();
    this.pendingKills.clear();
    this.exitedExecutionInfo.clear();
    this.backgroundCompletionListeners.clear();
    this.backgroundStartListeners.clear();
    this.nextExecutionId = NON_PROCESS_EXECUTION_ID_START;
  }

  // 【補足】実プロセスを持つ実行（external）を、指定の ID（通常は OS の PID）で登録する。
  // 同じ ID が既に登録済みなら例外。前回同じ PID で終了した情報が残っていれば消す（PID 再利用対策）。
  // 呼び出し元: core/src/services/shellExecutionService.ts、core/src/tools/bash-pty.ts。
  static attachExecution(
    executionId: number,
    registration: ExternalExecutionRegistration,
  ): ExecutionHandle {
    if (
      this.activeExecutions.has(executionId) ||
      this.activeResolvers.has(executionId)
    ) {
      throw new Error(`Execution ${executionId} is already attached.`);
    }
    this.exitedExecutionInfo.delete(executionId);

    runLogger.debug(
      `[Lifecycle] attachExecution: id=${executionId}, method=${registration.executionMethod}, ` +
        `completionBehavior=${registration.completionBehavior}`,
    );

    this.activeExecutions.set(executionId, {
      startedAt: Date.now(),
      executionMethod: registration.executionMethod,
      taskId: registration.taskId,
      sessionId: registration.sessionId,
      ownerAgentId: registration.ownerAgentId,
      taskKind: registration.taskKind,
      shellType: registration.shellType,
      toolUseId: registration.toolUseId,
      customContext: registration.customContext,
      backgroundControlType: registration.backgroundControlType,
      label: registration.label,
      command: registration.command,
      output: registration.initialOutput ?? '',
      kind: 'external',
      outputPath: registration.outputPath,
      getBackgroundOutput: registration.getBackgroundOutput,
      getSubscriptionSnapshot: registration.getSubscriptionSnapshot,
      writeInput: registration.writeInput,
      background: registration.background,
      kill: registration.kill,
      isActive: registration.isActive,
      formatInjection: registration.formatInjection,
      completionBehavior: registration.completionBehavior,
    });

    return {
      pid: executionId,
      result: this.createPendingResult(executionId),
    };
  }

  // 【補足】プロセスを持たない論理的な実行（virtual）を作る。ID は自動採番。
  // 出力は appendOutput() で溜めていき、getBackgroundOutput/getSubscriptionSnapshot はその溜めた出力を返す。
  // 呼び出し元: core/src/agents/subagent-tool.ts（サブエージェント）、hooks/hookSystem.ts など。
  static createExecution(
    initialOutput = '',
    onKill?: (reason?: string) => void | Promise<void>,
    executionMethod: ExecutionMethod = 'none',
    formatInjection?: FormatInjectionFn,
    label?: string,
    completionBehavior?: CompletionBehavior,
    metadata?: ExecutionTaskMetadata,
  ): ExecutionHandle {
    const executionId = this.allocateExecutionId();

    this.activeExecutions.set(executionId, {
      startedAt: Date.now(),
      executionMethod,
      taskId: metadata?.taskId,
      sessionId: metadata?.sessionId,
      ownerAgentId: metadata?.ownerAgentId,
      taskKind: metadata?.taskKind,
      shellType: metadata?.shellType,
      toolUseId: metadata?.toolUseId,
      customContext: metadata?.customContext,
      backgroundControlType: metadata?.backgroundControlType,
      outputPath: metadata?.outputPath,
      label,
      output: initialOutput,
      kind: 'virtual',
      onKill,
      formatInjection,
      completionBehavior,
      getBackgroundOutput: () => {
        const state = this.activeExecutions.get(executionId);
        return state?.output ?? initialOutput;
      },
      getSubscriptionSnapshot: () => {
        const state = this.activeExecutions.get(executionId);
        return state?.output ?? initialOutput;
      },
    });

    return {
      pid: executionId,
      result: this.createPendingResult(executionId),
    };
  }

  // 【補足】完了時に通知が出る（silent でない）実行がまだ残っているか。
  // 例えば「バックグラウンドタスクの完了を待ってからセッションを終えるか」の判断に使われる【推測】。
  static hasActiveNotifiableExecutions(): boolean {
    for (const execution of this.activeExecutions.values()) {
      if (resolveCompletionBehavior(execution) !== 'silent') {
        return true;
      }
    }
    return false;
  }

  // 【補足】virtual 実行などの出力を追記し、購読者に 'data' イベントで知らせる。
  static appendOutput(executionId: number, chunk: string): void {
    const execution = this.activeExecutions.get(executionId);
    if (!execution || chunk.length === 0) {
      return;
    }

    execution.output += chunk;
    this.emitEvent(executionId, { type: 'data', chunk });
  }

  // 【補足】登録後にタスク情報（taskId 等）を後から付け足す。Object.assign はプロパティを上書きコピーする。
  static setTaskMetadata(
    executionId: number,
    metadata: ExecutionTaskMetadata,
  ): void {
    const execution = this.activeExecutions.get(executionId);
    if (!execution) return;
    Object.assign(execution, metadata);
  }

  // 【補足】ある実行の購読者全員にイベントを配信する。
  static emitEvent(executionId: number, event: ExecutionOutputEvent): void {
    const listeners = this.activeListeners.get(executionId);
    if (listeners) {
      listeners.forEach((listener) => listener(event));
    }
  }

  // 【補足】呼び出し元がまだ結果を待っていれば（フォアグラウンド中なら）resolve する。
  // バックグラウンド化済みなら resolve は既に削除されているので何もしない。
  private static resolvePending(
    executionId: number,
    result: ExecutionResult,
  ): void {
    const resolve = this.activeResolvers.get(executionId);
    if (!resolve) {
      return;
    }

    resolve(result);
    this.activeResolvers.delete(executionId);
  }

  // 【補足】<task-notification> 形式の XML をメッセージキューに積む。次のターンでモデルへの入力として
  // 渡され、モデルはバックグラウンドタスクの完了等を知ることができる。
  // - sessionId / targetAgentId: どのセッション・どのエージェント（サブエージェント含む）宛てか
  // - priority: 完了状態付きかつ taskKind の無い実行（サブエージェント等）は 'later'、それ以外は 'next'
  //   （'next' は次の機会にすぐ、'later' は後回しで配信される【推測】）
  private static enqueueBackgroundNotification(
    executionId: number,
    execution: ManagedExecutionState,
    summary: string,
    status?: TaskNotificationStatus,
  ): void {
    enqueuePendingNotification({
      prompt: buildTaskNotificationXml({
        taskId: execution.taskId ?? executionId,
        outputPath: execution.outputPath ?? '',
        status,
        summary,
        toolUseId: execution.toolUseId,
      }),
      commandMode: 'task-notification',
      priority: status && !execution.taskKind ? 'later' : 'next',
      sessionId: execution.sessionId,
      targetAgentId: execution.ownerAgentId,
      ...(execution.customContext !== undefined
        ? { customContext: execution.customContext }
        : {}),
    });
  }

  // 【補足】バックグラウンド実行がタイムアウトし、停止しようとしたが失敗したことをモデルに知らせる。
  // 「まだ動いているかもしれないので TaskStop ツールで止められる」と伝える。
  static notifyBackgroundTimeoutStopFailed(
    executionId: number,
    timeoutMs: number,
  ): void {
    const execution = this.activeExecutions.get(executionId);
    if (!execution?.backgrounded || resolveCompletionBehavior(execution) === 'silent') {
      return;
    }
    const description = execution.label ?? `PID ${executionId}`;
    this.enqueueBackgroundNotification(
      executionId,
      execution,
      `Background command "${description}" timed out after ${timeoutMs} ms. The stop attempt failed. The task may still be running and is available to TaskStop.`,
    );
  }

  // 【補足】実行を決着させる中核処理（completeExecution / completeWithResult / kill から呼ばれる）。
  // 1. バックグラウンド化済みなら（中断は Bash/Monitor のみ対象）:
  //    a. 完了時の挙動を決め、注入テキストを整形・サニタイズ
  //    b. 未通知なら状態（completed/failed/killed）と要約文を作り、SDK イベントと <task-notification> を積む。
  //       通知を積んだらメモリ上のタスク出力（DiskTaskOutput）を解放
  //    c. 完了リスナー全員に BackgroundCompletionInfo を配信（1 つのリスナーの例外で他を止めない）
  // 2. フォアグラウンドで待っている呼び出し元があれば結果を返す
  // 3. 'exit' イベントを配信し、購読者と実行状態を削除、終了情報を一定時間保存する
  private static settleExecution(
    executionId: number,
    result: ExecutionResult,
  ): void {
    const execution = this.activeExecutions.get(executionId);
    if (!execution) {
      runLogger.debug(
        `[Lifecycle] settleExecution: id=${executionId} — no active execution found, skipping`,
      );
      return;
    }

    runLogger.debug(
      `[Lifecycle] settleExecution: id=${executionId}, backgrounded=${execution.backgrounded}, ` +
        `aborted=${result.aborted}, completionBehavior=${execution.completionBehavior}, ` +
        `notified=${execution.notified}, exitCode=${result.exitCode}`,
    );

    // Fire background completion listeners if this was a backgrounded execution.
    // バックグラウンド化された実行だった場合は、バックグラウンド完了リスナーを呼ぶ。
    if (
      execution.backgrounded &&
      (!result.aborted || execution.taskKind !== undefined)
    ) {
      const behavior = resolveCompletionBehavior(execution);

      runLogger.debug(
        `[Lifecycle] settleExecution: id=${executionId}, resolved behavior=${behavior}`,
      );
      const rawInjection =
        behavior !== 'silent' && execution.formatInjection
          ? execution.formatInjection(result.output, result.error)
          : null;

      const injectionText = rawInjection ? sanitizeOutput(rawInjection) : null;

      // Enqueue XML notification via messageQueueManager.
      // Atomic dedup: only enqueue once per execution.
      //
      // 日本語
      // messageQueueManager 経由で XML 通知をキューに積む。
      // 重複防止: 1 つの実行につき 1 回だけ積む。
      // 【補足】状態の判定順: タイムアウトまたはプロセスツリーの停止が確認できない → failed、
      // 中断またはシグナルで終了 → killed、エラーあり／終了コードが 0 以外 → failed、それ以外 → completed。
      if (!execution.notified && behavior !== 'silent') {
        execution.notified = true;

        const status: 'completed' | 'failed' | 'killed' =
          result.timedOut || result.error instanceof ShellTerminationError
            ? 'failed'
            : result.aborted || result.signal
              ? 'killed'
              : result.error ||
                  (result.exitCode !== null && result.exitCode !== 0)
                ? 'failed'
                : 'completed';
        const description = execution.label ?? `PID ${executionId}`;
        let summary: string;
        if (result.timedOut) {
          const timeLimit =
            result.timeoutMs !== undefined ? ` after ${result.timeoutMs} ms` : '';
          const outcome =
            result.error instanceof ShellTerminationError
              ? 'Process tree termination could not be confirmed.'
              : 'The command was stopped.';
          summary = `Background command "${description}" timed out${timeLimit}. ${outcome}`;
        } else if (result.outputLimitExceeded) {
          summary = `Background command "${description}" was stopped: output file exceeded ${MAX_TASK_OUTPUT_BYTES_DISPLAY}`;
        } else {
          const buildSummary =
            execution.taskKind === 'monitor'
              ? buildMonitorCompletionSummary
              : buildCompletionSummary;
          summary = buildSummary(
            description,
            status,
            result.exitCode ?? undefined,
          );
        }
        const outputPath = execution.outputPath ?? '';

        if (execution.sessionId && execution.taskId) {
          enqueueSubagentSdkEvent(
            execution.sessionId,
            createTaskUpdatedEvent({
              sessionId: execution.sessionId,
              taskId: execution.taskId,
              status,
              endTime: Date.now(),
            }),
          );
        }

        this.enqueueBackgroundNotification(executionId, execution, summary, status);

        runLogger.debug(
          `[Lifecycle] enqueued task-notification: id=${executionId}, status=${status}`,
        );

        // Evict DiskTaskOutput from memory now that the notification is queued.
        // 通知をキューに積んだので、DiskTaskOutput をメモリから追い出す（出力はディスク上のファイルに残る）。
        // タスク ID は出力ファイル名（<taskId>.output）から取り出す。
        if (outputPath) {
          const taskId = path.basename(outputPath, '.output');
          if (taskId) {
            evictTaskOutput(taskId).catch((err) => {
              runLogger.debug(`[Lifecycle] evictTaskOutput failed: ${err}`);
            });
          }
        }
      }

      const info: BackgroundCompletionInfo = {
        shellType: execution.shellType,
        taskKind: execution.taskKind,
        backgroundReason: execution.backgroundReason,
        processTiming: result.processTiming,
        aborted: result.aborted,
        ...(result.timedOut ? { timedOut: true } : {}),
        executionId,
        executionMethod: execution.executionMethod,
        taskId: execution.taskId,
        sessionId: execution.sessionId,
        toolUseId: execution.toolUseId,
        command: execution.command,
        startedAt: execution.startedAt,
        exitCode: result.exitCode,
        signal: result.signal,
        output: result.output,
        error: result.error,
        injectionText,
        completionBehavior: behavior,
      };

      for (const listener of this.backgroundCompletionListeners) {
        try {
          listener(info);
        } catch (error) {
          runLogger.warn(`Background completion listener failed: ${error}`);
        }
      }
    }

    this.resolvePending(executionId, result);
    this.emitEvent(executionId, {
      type: 'exit',
      exitCode: result.exitCode,
      signal: result.signal,
    });

    this.activeListeners.delete(executionId);
    this.activeExecutions.delete(executionId);
    this.storeExitInfo(
      executionId,
      result.exitCode ?? 0,
      result.signal ?? undefined,
    );
  }

  // 【補足】virtual 実行などを、オプションの終了情報で完了させる。終了コード省略時はエラーがあれば 1、なければ 0。
  static completeExecution(
    executionId: number,
    options?: ExecutionCompletionOptions,
  ): void {
    const execution = this.activeExecutions.get(executionId);
    if (!execution) {
      return;
    }

    const {
      error = null,
      aborted = false,
      exitCode = error ? 1 : 0,
      signal = null,
    } = options ?? {};

    const output = execution.getBackgroundOutput?.() ?? execution.output;

    this.settleExecution(executionId, {
      rawOutput: Buffer.from(output, 'utf8'),
      output,
      exitCode,
      signal,
      error,
      aborted,
      pid: executionId,
      executionMethod: execution.executionMethod,
    });
  }

  // 【補足】完成した ExecutionResult をそのまま使って完了させる（実プロセス側から呼ばれる）。
  static completeWithResult(
    executionId: number,
    result: ExecutionResult,
  ): void {
    runLogger.debug(
      `[Lifecycle] completeWithResult: id=${executionId}, exitCode=${result.exitCode}, aborted=${result.aborted}`,
    );
    this.settleExecution(executionId, result);
  }

  // 【補足】実行をバックグラウンドに移す。
  // 1. フォアグラウンドで待たれていない（resolve が無い）、または実行が無ければ何もしない（undefined）
  // 2. external の場合は登録されたコールバックで下層の実行を移行させ、拒否（false）されたら中止
  // 3. 呼び出し元の待ちを「backgrounded: true、終了コード null」の結果で解決し、フラグを立てる
  //    → ツールは「バックグラウンドで実行中です」という結果をモデルに返せる
  // 4. バックグラウンド開始リスナー（UI など）に通知し、その情報を返す
  static background(
    executionId: number,
    reason?: BackgroundReason,
  ): BackgroundStartInfo | undefined {
    runLogger.debug(`[Lifecycle] background: id=${executionId}`);
    const resolve = this.activeResolvers.get(executionId);
    if (!resolve) {
      return undefined;
    }

    const execution = this.activeExecutions.get(executionId);
    if (!execution) {
      return undefined;
    }

    if (
      execution.kind === 'external' &&
      execution.background?.(execution.taskId) === false
    ) {
      return undefined;
    }

    const output = execution.getBackgroundOutput?.() ?? execution.output;

    resolve({
      rawOutput: Buffer.from(''),
      output,
      exitCode: null,
      signal: null,
      error: null,
      aborted: false,
      pid: executionId,
      executionMethod: execution.executionMethod,
      backgrounded: true,
      backgroundReason: reason,
    });

    this.activeResolvers.delete(executionId);
    execution.backgrounded = true;
    execution.backgroundReason = reason;

    // Notify listeners that an execution was moved to the background.
    // 実行がバックグラウンドに移されたことをリスナーに通知する。
    const info: BackgroundStartInfo = {
      executionId,
      executionMethod: execution.executionMethod,
      taskId: execution.taskId,
      sessionId: execution.sessionId,
      ownerAgentId: execution.ownerAgentId,
      taskKind: execution.taskKind,
      shellType: execution.shellType,
      toolUseId: execution.toolUseId,
      customContext: execution.customContext,
      outputPath: execution.outputPath,
      command: execution.command,
      label:
        execution.label ?? `${execution.executionMethod} (ID: ${executionId})`,
      output,
      reason,
      completionBehavior: resolveCompletionBehavior(execution),
    };
    for (const listener of this.backgroundStartListeners) {
      listener(info);
    }
    return info;
  }

  /**
   * Background eligible foreground executions for one session. When a tool
   * use ID is provided, only the execution created by that tool call is
   * targeted. Returns true when at least one execution transitioned.
   *
   * 日本語
   * 1 つのセッションについて、対象となるフォアグラウンド実行をバックグラウンド化する。ツール使用 ID が
   * 指定された場合は、そのツール呼び出しが作った実行だけを対象にする。少なくとも 1 つの実行が
   * 移行したら true を返す。
   * 【補足】対象になるのは backgroundControlType が設定された（SDK から切り替え可能な）実行のみ。
   * 反復中に Map が変更されても安全なよう、エントリを配列にコピーしてから回している。
   * 呼び出し元: cli/src/thread-manager/ 配下（threadSession.ts、handlers/taskHandlers.ts など）。
   */
  static backgroundTasks(options: {
    sessionId?: string;
    toolUseId?: string;
    reason?: BackgroundReason;
  }): boolean {
    let backgrounded = false;
    for (const [executionId, execution] of [
      ...this.activeExecutions.entries(),
    ]) {
      if (execution.backgrounded) continue;
      if (execution.backgroundControlType === undefined) continue;
      if (
        options.sessionId !== undefined &&
        execution.sessionId !== options.sessionId
      ) {
        continue;
      }
      if (
        options.toolUseId !== undefined &&
        execution.toolUseId !== options.toolUseId
      ) {
        continue;
      }
      if (this.background(executionId, options.reason ?? 'user')) {
        backgrounded = true;
      }
    }
    return backgrounded;
  }

  // 【補足】ある実行の出力・終了イベントを購読する。購読開始時に、それまでの出力をスナップショット
  // （isSnapshot: true）として 1 回届ける（途中から購読しても全体が分かるように）。
  // 戻り値は購読解除関数（呼ぶと解除され、購読者が 0 になれば Map のエントリも消す）。
  static subscribe(
    executionId: number,
    listener: (event: ExecutionOutputEvent) => void,
  ): () => void {
    if (!this.activeListeners.has(executionId)) {
      this.activeListeners.set(executionId, new Set());
    }
    this.activeListeners.get(executionId)?.add(listener);

    const execution = this.activeExecutions.get(executionId);
    if (execution) {
      const snapshot =
        execution.getSubscriptionSnapshot?.() ??
        (execution.output.length > 0 ? execution.output : undefined);
      if (snapshot && (typeof snapshot !== 'string' || snapshot.length > 0)) {
        listener({ type: 'data', chunk: snapshot, isSnapshot: true });
      }
    }

    return () => {
      this.activeListeners.get(executionId)?.delete(listener);
      if (this.activeListeners.get(executionId)?.size === 0) {
        this.activeListeners.delete(executionId);
      }
    };
  }

  // 【補足】実行の終了時に 1 回だけコールバックを呼ぶ。
  // - 実行中なら 'exit' イベントを購読し、届いたら呼んで購読解除
  // - 既に終了していて終了情報が残っていれば（5 分以内）即座に呼ぶ
  // - どちらでもなければ何もしない
  // `const unsubscribe` を listener 内で参照しているが、listener が呼ばれるのは代入後なので問題ない。
  static onExit(
    executionId: number,
    callback: (exitCode: number, signal?: number) => void,
  ): () => void {
    if (this.activeExecutions.has(executionId)) {
      const listener = (event: ExecutionOutputEvent) => {
        if (event.type === 'exit') {
          callback(event.exitCode ?? 0, event.signal ?? undefined);
          unsubscribe();
        }
      };
      const unsubscribe = this.subscribe(executionId, listener);
      return unsubscribe;
    }

    const exitedInfo = this.exitedExecutionInfo.get(executionId);
    if (exitedInfo) {
      callback(exitedInfo.exitCode, exitedInfo.signal);
    }

    return () => {};
  }

  /** External Shell, PTY and Monitor executions still registered for this agent. （このエージェントについてまだ登録されている、外部の Shell・PTY・Monitor 実行の一覧） */
  static shellIdsForAgent(sessionId: string, agentId: string): number[] {
    const ids: number[] = [];
    for (const [id, execution] of this.activeExecutions) {
      if (
        execution.kind === 'external' &&
        execution.sessionId === sessionId &&
        execution.ownerAgentId === agentId
      ) {
        ids.push(id);
      }
    }
    return ids;
  }

  // 【補足】サブエージェント終了時に、そのエージェントが起動したシェル等をすべて停止する。
  // 全部の停止が成功すれば true。10 秒以内に終わらなければ警告を出して false を返す
  // （Promise.race でタイムアウトを実装。Promise.allSettled は失敗があっても全部の完了を待つ）。
  // finally で、そのエージェント宛ての未配信の <task-notification> もキューから削除する
  // （終了したエージェントに通知を届けても意味がないため）。
  // 呼び出し元: core/src/agents/subagent-tool.ts、run-agent.ts など。
  static async stopShellsForAgent(
    sessionId: string,
    agentId: string,
  ): Promise<boolean> {
    const ids = this.shellIdsForAgent(sessionId, agentId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (ids.length === 0) return true;
      const stops = ids.map((id) => this.kill(id, 'subagent_exit'));
      return await Promise.race([
        Promise.allSettled(stops).then((results) =>
          results.every((r) => r.status === 'fulfilled'),
        ),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => {
            runLogger.warn('[Lifecycle] timed out stopping subagent shells', {
              sessionId,
              agentId,
            });
            resolve(false);
          }, 10_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      try {
        removeByFilter(
          (command) =>
            command.commandMode === 'task-notification' &&
            command.sessionId === sessionId &&
            command.targetAgentId === agentId,
        );
      } catch (error) {
        runLogger.warn('[Lifecycle] failed to clear subagent notifications', {
          sessionId,
          agentId,
          error: String(error),
        });
      }
    }
  }

  // 【補足】実行を停止する。
  // - 同じ実行の kill が進行中なら、その Promise を返す（二重 kill 防止）
  // - virtual なら onKill、external なら kill コールバックを呼ぶ
  // - external の kill が失敗したら例外を再送出し、実行状態は残す（終了処理時に再試行できるように）
  // - 成功したら、中断結果（終了コード 130）で決着させる
  // 即時実行の async 関数 `(async () => {...})()` で Promise を作り、完了・失敗どちらでも pendingKills から消す。
  static kill(executionId: number, reason?: string): Promise<void> {
    runLogger.debug(
      `[Lifecycle] kill: id=${executionId}, reason=${reason ?? 'unknown'}`,
    );
    const pendingKill = this.pendingKills.get(executionId);
    if (pendingKill) {
      return pendingKill;
    }

    const execution = this.activeExecutions.get(executionId);
    if (!execution) {
      return Promise.resolve();
    }

    const killPromise = (async () => {
      try {
        if (execution.kind === 'virtual') {
          await execution.onKill?.(reason);
        }

        if (execution.kind === 'external') {
          await execution.kill?.();
        }
      } catch (error) {
        runLogger.warn(
          `[Lifecycle] kill callback failed: id=${executionId}, error=${String(error)}`,
        );
        if (execution.kind === 'external') {
          // Keep ownership and the task's running state so a failed OS-level
          // stop can be surfaced to the caller and retried during shutdown.
          // 所有関係とタスクの実行中状態を保ったままにする。これにより、OS レベルの停止に失敗したことを
          // 呼び出し元に伝えられ、終了処理の際に再試行できる。
          throw error;
        }
      }

      // The execution may have completed naturally while its asynchronous kill
      // callback was running. Only settle the exact state that initiated this
      // kill, so a reused execution ID cannot be affected.
      //
      // 日本語
      // 非同期の kill コールバックの実行中に、実行が自然に完了している可能性がある。この kill を開始した
      // まさにその状態だけを決着させることで、再利用された実行 ID（新しい別の実行）に影響が及ばないようにする。
      if (this.activeExecutions.get(executionId) === execution) {
        this.completeWithResult(
          executionId,
          this.createAbortedResult(executionId, execution),
        );
      }
    })();

    this.pendingKills.set(executionId, killPromise);
    const removePendingKill = () => {
      if (this.pendingKills.get(executionId) === killPromise) {
        this.pendingKills.delete(executionId);
      }
    };
    void killPromise.then(removePendingKill, removePendingKill);
    return killPromise;
  }

  /**
   * Terminates every execution still owned by this CLI process and waits for
   * all registered kill callbacks to finish.
   *
   * This intentionally uses the lifecycle registry rather than the task UI
   * registry: foreground executions are attached here immediately, while only
   * background executions are exposed as tasks.
   *
   * 日本語
   * この CLI プロセスがまだ所有しているすべての実行を終了させ、登録されたすべての kill コールバックが
   * 終わるのを待つ。
   *
   * これはあえてタスク UI のレジストリではなく、ライフサイクルのレジストリを使っている:
   * フォアグラウンドの実行はすぐにここへ登録されるが、タスクとして公開されるのは
   * バックグラウンドの実行だけだからである。
   * 【補足】既に進行中の kill も含めて全部を待つ。失敗があっても allSettled なので最後まで待つ。
   * 呼び出し元: cli/src/utils/cleanup.ts（プロセス終了時）、threadSession.ts など。
   */
  static async terminateAll(reason = 'session_shutdown'): Promise<void> {
    const executionIds = [...this.activeExecutions.keys()];
    runLogger.debug(
      `[Lifecycle] terminateAll: activeExecutions=${executionIds.length}, pendingKills=${this.pendingKills.size}`,
    );

    const pending = new Set<Promise<void>>(this.pendingKills.values());
    for (const executionId of executionIds) {
      pending.add(this.kill(executionId, reason));
    }
    await Promise.allSettled(pending);
  }

  // 【補足】実行がまだ生きているか。
  // - 未登録で virtual 範囲の ID → false。未登録で PID 範囲 → OS にシグナル 0 で存在確認
  // - virtual → 登録されている限り true
  // - external → isActive コールバックがあればそれ、無ければ OS で存在確認
  static isActive(executionId: number): boolean {
    const execution = this.activeExecutions.get(executionId);
    if (!execution) {
      if (executionId >= NON_PROCESS_EXECUTION_ID_START) {
        return false;
      }
      try {
        return process.kill(executionId, 0);
      } catch {
        return false;
      }
    }

    if (execution.kind === 'virtual') {
      return true;
    }

    if (execution.kind === 'external' && execution.isActive) {
      try {
        return execution.isActive();
      } catch {
        return false;
      }
    }

    try {
      return process.kill(executionId, 0);
    } catch {
      return false;
    }
  }

  // 【補足】external 実行の標準入力へ書き込む（対話的なコマンドへの入力など）。virtual には無効。
  static writeInput(executionId: number, input: string): void {
    const execution = this.activeExecutions.get(executionId);
    if (execution?.kind === 'external') {
      execution.writeInput?.(input);
    }
  }

  /**
   * Mark an execution as notified to suppress a pending notification.
   * Used when backgrounding raced with completion — the tool result already
   * carries the full output, so the `<task-notification>` would be redundant.
   *
   * 日本語
   * 実行を「通知済み」にして、保留中の通知を抑止する。バックグラウンド化と完了が競合した場合に使う。
   * ツールの結果が既に出力全体を含んでいるので、`<task-notification>` は冗長になるため。
   */
  static markNotified(executionId: number): void {
    const execution = this.activeExecutions.get(executionId);
    if (execution) {
      execution.notified = true;
    }
  }
}
