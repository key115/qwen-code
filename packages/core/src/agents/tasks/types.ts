/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * 共通の TaskBase と、エージェント、シェル、モニターの三種類を扱う判別可能な共用体 TaskState です。BackgroundTaskRegistry、BackgroundShellRegistry、MonitorRegistry はそれぞれこの型を拡張する項目を保持し、種類固有の状態は交差型で加えます。
 * 共通のフィールドは必要なものに絞ります。id と kind はレジストリのキーと種類の判別子です。description はインジケーター、パネル、ダイアログの表示名です。status、startTime、endTime はライフサイクルを表します。outputFile と outputOffset はタスク固有の主ストリーム用に予約したパスと、差分読み取りのバイト位置です。notified は終了通知を一度に制限し、abortController は共通のキャンセルハンドルです。
 * outputFile は必須ですが、予約したパスなのでファイルがあるとは限りません。作成するかは種類ごとの処理が決めます。エージェントは最初の記録で JSONL を開き、シェルは起動時から標準出力と標準エラーを流し、現在のモニターはパスの予約だけを行います。一度も出力しなかったタスクは、状態にはパスを持ちますがディスク上にファイルはありません。
 * @fileoverview Shared `TaskBase` envelope and discriminated `TaskState`
 * union covering the three core task kinds (agent, shell, monitor). The
 * three existing per-kind registries (`BackgroundTaskRegistry`,
 * `BackgroundShellRegistry`, `MonitorRegistry`) each hold entries that
 * extend this base; their per-kind state is layered on via intersection.
 *
 * The base envelope is intentionally narrow:
 *   - `id` / `kind` — registry key + discriminator
 *   - `description` — human label for pill/panel/dialog
 *   - `status` / `startTime` / `endTime` — lifecycle
 *   - `outputFile` / `outputOffset` — reserved path for the per-task
 *     primary stream and a byte cursor for incremental reads
 *   - `notified` — terminal-notification idempotency flag
 *   - `abortController` — unified cancellation handle
 *
 * `outputFile` is mandatory but treated as a *reserved path*, not a
 * guaranteed file. Each kind decides whether it materializes the file:
 * agents lazily open their JSONL writer on the first emitted event,
 * shells stream stdout/stderr from spawn time, and monitors today reserve
 * a path but don't attach a writer. A task that never produces output
 * has a path on its state but no file on disk.
 */

/**
 * Discriminator over the task kinds tracked by the four core task
 * registries. Each kind's per-kind state intersects with `TaskBase`
 * to form the union member; see `TaskState`.
 *
 * Dream tasks (`MemoryManager`) are intentionally outside this union —
 * they have a separate lifecycle and their inclusion is deferred to a
 * follow-up.
 *
 * `workflow` (P4b) is registered/observed via `WorkflowRunRegistry`.
 * Foreground workflows return through their normal tool result; background
 * workflows emit one terminal notification through a separate completion
 * channel. The kind is widened here so the UI surfaces (pill / dialog /
 * detail body) can switch on `entry.kind === 'workflow'`.
 *
 * 日本語
 * 四つのコアのタスクレジストリが扱う種類の判別子です。種類固有の状態を TaskBase と組み合わせて共用体の構成要素にします。TaskState を参照してください。
 * MemoryManager が扱う dream のタスクは独自のライフサイクルを持つので、この共用体への追加は今後の作業です。
 * workflow（P4b）は WorkflowRunRegistry で登録と監視を行います。前景ワークフローは通常のツール結果を返し、バックグラウンドワークフローは別の完了経路で一度だけ終了通知を送ります。インジケーター、ダイアログ、詳細欄で entry.kind === 'workflow' を判定できるよう、種類に追加しています。
 */
export type TaskKind = 'agent' | 'shell' | 'monitor' | 'workflow';

/**
 * Lifecycle states a task can occupy. `paused` and `cancelled` are
 * qwen-code extensions used for resumable agents and explicit user
 * cancellation; not every kind uses every state (shells and monitors
 * never `paused`, for example).
 *
 * 日本語
 * タスクのライフサイクルで取り得る状態です。paused と cancelled は、再開できるエージェントとユーザーの明示的なキャンセルに使う qwen-code の拡張です。すべての種類がすべての状態を使うわけではありません。たとえばシェルやモニターは paused になりません。
 */
export type TaskStatus =
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

/**
 * Common envelope every task carries regardless of kind. Per-kind
 * modules extend this via intersection (`TaskBase & { kind: 'agent', ... }`).
 *
 * 日本語
 * 種類にかかわらず、各タスクが持つ共通の形式です。各種類のモジュールが交差型で拡張します。たとえば TaskBase & { kind: 'agent', ... } です。
 */
export interface TaskBase<Status extends string = TaskStatus> {
  /** Stable id used as the registry key. Per-kind types alias this to
   *  their existing field name (e.g. `agentId`) during the back-compat
   *
   * 日本語
   * レジストリのキーとして使う固定の ID です。後方互換性を保つ期間は、各種類で従来のフィールド名（agentId など）にも同じ値を設定します。登録時に両方のフィールドに値を入れます。
   *  window; both fields are populated to the same value at register time. */
  id: string;
  /** Discriminator selecting the per-kind shape. （種類固有の形式を選ぶための判別子です。） */
  kind: TaskKind;
  /** Human label rendered in the pill/panel/dialog. （インジケーター、パネル、ダイアログに表示する名称です。） */
  description: string;
  status: Status;
  /** ms epoch when the task was registered. （タスクを登録した時刻を、エポックからのミリ秒で表します。） */
  startTime: number;
  /** ms epoch when the task transitioned out of running. （タスクが running の状態から変わった時刻を、エポックからのミリ秒で表します。） */
  endTime?: number;
  /**
   * Absolute path of the per-task primary stream. Reserved at register
   * time even when no writer is attached today (monitors). Materialized
   * by each kind's writer on its first append, not at register time.
   * Note this is "first append", not "first runtime event": the agent
   * writer seeds the launch prompt as its first record at attach time,
   * so a foreground/background subagent with a prompt materializes its
   * JSONL immediately — before any tool call or model turn. A subagent
   * cancelled before any event therefore still leaves a JSONL (prompt
   * only) plus the meta sidecar, not meta alone.
   *
   * 日本語
   * タスクの主ストリームの絶対パスです。現在ファイルを書かないモニターでも、登録時にパスを予約します。各種類の処理は登録時ではなく、最初に追記するときにファイルを作ります。最初の追記は実行時の最初のイベントとは限りません。エージェントの記録処理は取り付け時に起動プロンプトを最初の記録にするので、プロンプトのある前景またはバックグラウンドのサブエージェントは、ツール呼び出しやモデルのターンの前に JSONL を作ります。イベントの前にキャンセルしても、メタデータの補助ファイルとプロンプトだけの JSONL が残ります。
   */
  outputFile: string;
  /**
   * Byte offset into `outputFile` for incremental reads. Initialized to
   * 0 and advanced by readers. Stays at 0 forever for kinds that don't
   * materialize the file (monitors).
   *
   * 日本語
   * 差分読み取りに使う、outputFile 内のバイト位置です。0 で初期化し、読み取り処理が進めます。モニターなど、ファイルを作らない種類では 0 のままです。
   */
  outputOffset: number;
  /** True once the kind's terminal notification has fired. （その種類の終了通知を送った時点で true になります。） */
  notified: boolean;
  /** Todo work chain that created this task, when it was model-launched. （モデルが起動した場合に、このタスクを作った Todo 作業の連鎖です。） */
  todoWorkChainId?: string;
  /** Unified cancellation handle. （共通のキャンセルハンドルです。） */
  abortController: AbortController;
}

/**
 * Shape callers pass to a registry's `register()`. The four `TaskBase`
 * fields the registry derives — `id`, `kind`, `outputOffset`, `notified`
 * — are omitted; everything else (including `outputFile`) is the
 * caller's responsibility unless the per-kind registration narrows it
 * further (e.g. shells let the registry alias `outputPath` →
 * `outputFile`).
 *
 * 日本語
 * 呼び出し元がレジストリの register() へ渡す形式です。レジストリが導出する TaskBase の id、kind、outputOffset、notified は省略します。それ以外の outputFile などは呼び出し元が用意します。種類固有の登録で範囲をさらに絞る場合があります。たとえばシェルは outputPath を outputFile の別名として扱います。
 */
export type TaskRegistration<T extends TaskBase<string>> = Omit<
  T,
  'id' | 'kind' | 'outputOffset' | 'notified'
>;

// Per-kind types live in their owning modules to keep the rename surface
// small; the union is composed here so consumers can switch on `kind`.
//
// 日本語
// 名前の変更が影響する範囲を狭くするため、種類固有の型は
// 各モジュールに置きます。利用側が kind で分岐できるよう、共用体はここで組み立てます。
import type { AgentTask } from '../background-tasks.js';
import type { ShellTask } from '../../services/backgroundShellRegistry.js';
import type { MonitorTask } from '../../services/monitorRegistry.js';
import type { WorkflowTask } from '../workflow-run-registry.js';

/**
 * Discriminated union over every task kind tracked by the four
 * registries. Switch on `kind` to narrow to the per-kind shape.
 *
 * 日本語
 * 四つのレジストリが扱うすべてのタスクの判別可能な共用体です。kind で分岐すると種類固有の型に絞れます。
 */
export type TaskState = AgentTask | ShellTask | MonitorTask | WorkflowTask;

export type { AgentTask, ShellTask, MonitorTask, WorkflowTask };
