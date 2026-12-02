/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview MonitorRegistry — tracks long-running monitor processes.
 *
 * When the Monitor tool is called, a background process is spawned whose stdout
 * lines are pushed back to the agent as event notifications. This registry
 * manages the lifecycle of each monitor entry: running → completed/failed/cancelled.
 *
 * Follows the same structural pattern as BackgroundTaskRegistry (background-tasks.ts)
 * so the two can be unified into a single registry when #3488 lands.
 *
 * 日本語
 * MonitorRegistry ― 長時間実行される監視（モニター）プロセスを追跡する。
 *
 * Monitor ツールが呼ばれると、バックグラウンドプロセスが起動され、その標準出力（stdout）の
 * 各行がイベント通知としてエージェントに送り返される。このレジストリは各モニターエントリの
 * ライフサイクル（running → completed/failed/cancelled）を管理する。
 *
 * BackgroundTaskRegistry（background-tasks.ts）と同じ構造パターンに従っているので、
 * #3488 が入った時点で両者を単一のレジストリに統合できる。
 */

// 【補足】このファイルの役割: Monitor ツールのプロセス管理台帳。
// - プロセスの起動・stdout 読み取り自体は packages/core/src/tools/monitor.ts が行い、
//   そこから register() / emitEvent() / complete() / fail() / cancel() が呼ばれる。
// - 各イベントや終了は <task-notification> 形式の XML テキストに整形され、通知コールバック
//   経由でモデル（エージェント）の次のターンに注入される。表示用テキストも同時に渡す。
// - サブエージェントが所有するモニター（ownerAgentId あり）は、そのエージェント専用の
//   コールバックへ通知を振り分ける。
// - UI 側（packages/cli/src/ui/hooks/useBackgroundTaskView.ts など）は
//   setStatusChangeCallback() で状態変化を購読し、バックグラウンドタスク一覧を表示する。

import * as path from 'node:path';
import { sanitizeFilenameComponent } from '../agents/agent-transcript.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getInvocationContext } from '../utils/invocation-context.js';
import {
  promptIdContext,
  todoWorkChainContext,
} from '../utils/promptIdContext.js';
import {
  stripDisplayControlChars,
  truncateNotificationLabel,
} from '../utils/terminalSafe.js';
import { escapeXml } from '../utils/xml.js';
import type { TaskBase, TaskRegistration } from '../agents/tasks/types.js';

const debugLogger = createDebugLogger('MONITOR_REGISTRY');

// 【補足】定数:
// - EVENT_LINE_TRUNCATE: 1 イベント行の最大文字数（超えた分は切り捨て）
// - MAX_CONCURRENT_MONITORS: 同時に実行できるモニター数の上限
// - MAX_RETAINED_TERMINAL_MONITORS: 終了済みエントリを保持する上限（古いものから削除）
const EVENT_LINE_TRUNCATE = 2000;
export const MAX_CONCURRENT_MONITORS = 16;
export const MAX_RETAINED_TERMINAL_MONITORS = 128;

// 【補足】モニターの状態。running 以外は終端状態（terminal）で、一度遷移したら戻らない。
export type MonitorStatus = 'running' | 'completed' | 'failed' | 'cancelled';

/**
 * Resolves a per-monitor reserved output path.
 *
 * Today no writer is attached at this path — monitors deliver their
 * events through the parent's chat record via the notification callback.
 * The path is reserved on every `MonitorTask` so the `TaskBase` contract
 * ("every task has a path it would write to if it produces a primary
 * stream") holds, and so a future per-monitor file writer can land
 * without changing the type signature.
 *
 * 日本語
 * モニターごとに予約された出力パスを解決する。
 *
 * 現時点ではこのパスに書き込む処理は無い ― モニターはイベントを通知コールバック経由で
 * 親の会話記録に届ける。パスをすべての `MonitorTask` に予約しておくのは、`TaskBase` の
 * 契約（「主要な出力ストリームを生成するなら、すべてのタスクは書き込み先パスを持つ」）を
 * 満たすためと、将来モニターごとのファイル書き込み処理を型シグネチャを変えずに
 * 追加できるようにするため。
 * 【補足】形式: <projectDir>/monitors/<sessionId>/monitor-<monitorId>.log
 * （各要素はファイル名として安全な文字にサニタイズされる）。
 */
export function getMonitorOutputPath(
  projectDir: string,
  sessionId: string,
  monitorId: string,
): string {
  return path.join(
    projectDir,
    'monitors',
    sanitizeFilenameComponent(sessionId),
    `monitor-${sanitizeFilenameComponent(monitorId)}.log`,
  );
}

/**
 * Monitor kind of `TaskState`. Tracks one long-running monitor process
 * whose stdout lines are pushed to the parent agent as event
 * notifications. `outputFile` is reserved on registration but no writer
 * is attached today — events stream into the parent's chat record.
 *
 * 日本語
 * `TaskState` のモニター種別。stdout の各行がイベント通知として親エージェントに送られる、
 * 長時間実行のモニタープロセス 1 つを追跡する。`outputFile` は登録時に予約されるが、
 * 現時点では書き込み処理は無い ― イベントは親の会話記録へ流れる。
 *
 * 【補足】主なフィールド: command（実行コマンド）、eventCount/maxEvents（受信イベント数と上限）、
 * idleTimeoutMs/idleTimer（無出力が続いたら自動停止するタイマー）、droppedLines（スロットリングで
 * 捨てた行数）、ownerAgentId（サブエージェントが所有する場合のエージェント ID）。
 * abortController や description、startTime/endTime などは TaskBase から継承する。
 */
export interface MonitorTask extends TaskBase {
  /** Turn that registered this monitor. （このモニターを登録したターン。） */
  sourceTurnId?: string;
  kind: 'monitor';
  /**
   * @deprecated Read `id` instead; kept as a synonym during the back-compat
   * window. Always equals `id`.
   * （非推奨: 代わりに `id` を読むこと。後方互換の期間中だけ同義語として残している。常に `id` と等しい。）
   */
  monitorId: string;
  command: string;
  status: MonitorStatus;
  pid?: number;
  toolUseId?: string;
  ownerAgentId?: string;
  eventCount: number;
  lastEventTime: number;
  maxEvents: number;
  idleTimeoutMs: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  droppedLines: number;
  /** Exit code from the underlying process, when known. （判明している場合、元のプロセスの終了コード。） */
  exitCode?: number;
  /**
   * Reason for terminal status, when one exists. Mirrors
   * `ShellTask.error`. Populated for:
   *   - `failed` — spawn error (passed to `fail(monitorId, error)`).
   *   - `completed` via auto-stop — currently `'Max events reached'`
   *     from `emitEvent` and `'Idle timeout'` from the idle timer; any
   *     future auto-stop reason should populate this field too so the
   *     detail view stays a complete record of why the monitor stopped.
   * Not populated for `cancelled` (no semantic reason — the user / agent
   * just asked to stop) or for `completed` via natural process exit
   * (the `exitCode` field carries that signal instead).
   * Surfaced in the dialog's `MonitorDetailBody`.
   *
   * 日本語
   * 終端状態になった理由（ある場合）。`ShellTask.error` と同じ役割。次の場合に設定される:
   *   - `failed` ― 起動エラー（`fail(monitorId, error)` に渡されたもの）。
   *   - 自動停止による `completed` ― 現在は `emitEvent` の `'Max events reached'` と
   *     アイドルタイマーの `'Idle timeout'`。今後追加する自動停止理由もこのフィールドに
   *     設定し、詳細ビューがモニター停止理由の完全な記録であり続けるようにすること。
   * `cancelled`（意味のある理由は無い ― ユーザー/エージェントが停止を求めただけ）や、
   * プロセスの自然終了による `completed`（その情報は `exitCode` が持つ）では設定しない。
   * ダイアログの `MonitorDetailBody` に表示される。
   */
  error?: string;
}

/**
 * @deprecated Renamed to `MonitorTask`. Kept as a one-release type alias
 * for external SDK consumers; will be removed in the release after PR 2
 * lands.
 *
 * 日本語
 * 非推奨: `MonitorTask` に改名された。外部 SDK 利用者のために 1 リリース分だけ型エイリアスとして
 * 残しており、PR 2 が入った次のリリースで削除される。
 */
export type MonitorEntry = MonitorTask;

/**
 * Shape callers pass to {@link MonitorRegistry.register}; the registry
 * derives the shared `TaskBase` envelope (`id`, `kind`, `outputOffset`,
 * `notified`) from these. Callers are responsible for computing
 * `outputFile` via {@link getMonitorOutputPath} so the registry stays
 * decoupled from the project/session paths owned by `Config`.
 *
 * 日本語
 * 呼び出し元が {@link MonitorRegistry.register} に渡す形。レジストリはこれをもとに、共通の
 * `TaskBase` の外枠（`id`, `kind`, `outputOffset`, `notified`）を導出する。
 * `outputFile` は呼び出し元が {@link getMonitorOutputPath} で計算する責任を持つ。これにより
 * レジストリは `Config` が所有するプロジェクト/セッションのパスから切り離されたままでいられる。
 */
export type MonitorTaskRegistration = TaskRegistration<MonitorTask>;

// 【補足】通知コールバックに渡すメタデータ。UI やエージェント側が通知をどのモニター・ツール呼び出し・
// ターンに紐づけるかの判断に使う。
export interface MonitorNotificationMeta {
  monitorId: string;
  status: MonitorStatus;
  eventCount: number;
  toolUseId?: string;
  ownerAgentId?: string;
  todoWorkChainId?: string;
  sourceTurnId?: string;
}

// 【補足】通知コールバックの型。displayText はユーザー表示用の 1 行、modelText はモデルに渡す
// <task-notification> XML。
export type MonitorNotificationCallback = (
  displayText: string,
  modelText: string,
  meta: MonitorNotificationMeta,
) => void;

// 【補足】所有エージェントを「起こす」ためのコールバック（サイレントキャンセル時に通知の代わりに使う）。
export type MonitorOwnerLifecycleCallback = () => void;

// 【補足】メインエージェント所有のモニターが登録されたときに呼ばれるコールバック。
export type MonitorRegisterCallback = (entry: MonitorTask) => void;

/**
 * Fires on any change to the registry's contents that a snapshot
 * subscriber needs to observe — concretely: `register()` (nothing →
 * running), `settle()` (running → terminal: complete / fail / cancel /
 * emitEvent's auto-stop at maxEvents / idle timeout), and `reset()`
 * (mass clear, fired with no entry).
 *
 * Does NOT fire on `emitEvent` per se — per-event registry mutations
 * (eventCount / droppedLines) are deliberately excluded so the footer
 * pill and AppContainer don't churn under heavy event traffic. The
 * dialog's detail view re-resolves selected monitor entries from the
 * registry directly when it needs live counters.
 *
 * Symmetric with `BackgroundTaskRegistry.setStatusChangeCallback` and
 * `BackgroundShellRegistry.setStatusChangeCallback` so the same UI hook
 * can subscribe to all three registries.
 *
 * 日本語
 * スナップショットを購読する側が観測すべき、レジストリ内容の変化のたびに発火する ―
 * 具体的には `register()`（無し → running）、`settle()`（running → 終端: complete / fail /
 * cancel / emitEvent の maxEvents 到達による自動停止 / アイドルタイムアウト）、
 * `reset()`（一括消去。entry なしで発火）。
 *
 * `emitEvent` 自体では発火「しない」 ― イベントごとのレジストリ変更（eventCount / droppedLines）は
 * 意図的に除外しており、大量のイベントが来てもフッターのピル表示や AppContainer が
 * 無駄に再描画されないようにしている。ダイアログの詳細ビューは、最新のカウンタが必要なときに
 * 選択中のモニターエントリをレジストリから直接引き直す。
 *
 * `BackgroundTaskRegistry.setStatusChangeCallback` や
 * `BackgroundShellRegistry.setStatusChangeCallback` と対称的な作りなので、同じ UI フックで
 * 3 つのレジストリすべてを購読できる。
 */
export type MonitorStatusChangeCallback = (entry?: MonitorTask) => void;

// 【補足】cancel() のオプション。notify: false で「サイレントキャンセル」（終了通知を送らない）。
interface MonitorCancelOptions {
  notify?: boolean;
}

// 【補足】モニターエントリを monitorId をキーに Map で保持するレジストリ本体。
// 通知先はメインエージェント用（notificationCallback）とサブエージェント用
// （agentNotificationCallbacks、エージェント ID ごと）の 2 系統がある。
export class MonitorRegistry {
  private readonly monitors = new Map<string, MonitorTask>();
  private readonly agentNotificationCallbacks = new Map<
    string,
    MonitorNotificationCallback
  >();
  private readonly agentLifecycleCallbacks = new Map<
    string,
    MonitorOwnerLifecycleCallback
  >();
  private notificationCallback?: MonitorNotificationCallback;
  private registerCallback?: MonitorRegisterCallback;
  private statusChangeCallback?: MonitorStatusChangeCallback;

  // 【補足】モニターを登録する。同時実行数が上限なら例外を投げる。
  // packages/core/src/tools/monitor.ts のプロセス起動処理から呼ばれる。
  // todoWorkChainId / sourceTurnId は未指定なら AsyncLocalStorage（非同期処理をまたいで
  // 値を引き継ぐ Node.js の仕組み。Java の ThreadLocal に近い）から現在の値を補う。
  // `??=` は「左辺が null/undefined のときだけ代入する」演算子。
  register(registration: MonitorTaskRegistration): MonitorTask {
    if (this.getRunning().length >= MAX_CONCURRENT_MONITORS) {
      throw new Error(
        `Cannot start monitor: maximum concurrent monitors (${MAX_CONCURRENT_MONITORS}) reached. Stop an existing monitor first.`,
      );
    }
    // Mutate the registration in place to graduate it to a `MonitorTask`.
    // Returning the same reference lets the caller continue using the
    // variable for the post-register mutations (`status`, `droppedLines`,
    // …) the existing monitor.ts flow relies on; the registry stores this
    // exact reference, so external mutations remain observable through
    // `get()` / `getAll()`.
    //
    // 日本語
    // 登録情報をその場で書き換えて `MonitorTask` に「昇格」させる。同じ参照を返すことで、
    // 呼び出し元は既存の monitor.ts の処理が依存している登録後の変更（`status`, `droppedLines`, …）
    // に同じ変数を使い続けられる。レジストリはまさにこの参照を保存するので、外部からの変更は
    // `get()` / `getAll()` を通して観測できる。
    const entry = registration as MonitorTask;
    entry.id = registration.monitorId;
    entry.kind = 'monitor';
    entry.outputOffset = 0;
    entry.notified = false;
    entry.todoWorkChainId ??= todoWorkChainContext.getStore();
    entry.sourceTurnId ??=
      getInvocationContext()?.promptId ?? promptIdContext.getStore();
    this.monitors.set(entry.monitorId, entry);
    debugLogger.info(`Registered monitor: ${entry.monitorId}`);
    this.resetIdleTimer(entry);

    // 【補足】登録コールバックはメインエージェント所有（ownerAgentId なし）のモニターでのみ呼ぶ。
    if (!entry.ownerAgentId && this.registerCallback) {
      try {
        this.registerCallback(entry);
      } catch (error) {
        debugLogger.error('Failed to emit register callback:', error);
      }
    }
    // Mirror BackgroundTaskRegistry / BackgroundShellRegistry: registration
    // is a status transition (nothing → running) so subscribers that only
    // care about "what's in the registry now" can subscribe to a single
    // callback and see new entries the same way they see status changes.
    // BackgroundTaskRegistry / BackgroundShellRegistry と同様: 登録も状態遷移（無し → running）
    // なので、「今レジストリに何があるか」だけに関心のある購読者は、単一のコールバックを
    // 購読するだけで、状態変化と同じように新規エントリも把握できる。
    this.fireStatusChange(entry);
    return entry;
  }

  /**
   * Push a stdout line as an event notification to the agent.
   * Increments eventCount, resets idle timer, auto-stops if maxEvents reached.
   * No-op if the monitor is no longer running.
   *
   * 日本語
   * stdout の 1 行をイベント通知としてエージェントに送る。
   * eventCount を増やし、アイドルタイマーをリセットし、maxEvents に達したら自動停止する。
   * モニターが既に実行中でなければ何もしない。
   */
  emitEvent(monitorId: string, line: string): void {
    const entry = this.monitors.get(monitorId);
    if (!entry || entry.status !== 'running') return;

    entry.eventCount++;
    entry.lastEventTime = Date.now();
    this.resetIdleTimer(entry);

    const truncatedLine =
      line.length > EVENT_LINE_TRUNCATE
        ? line.slice(0, EVENT_LINE_TRUNCATE) + '...[truncated]'
        : line;

    this.emitNotification(entry, truncatedLine);

    // Auto-stop if max events reached. Settle BEFORE aborting so that any
    // synchronous abort listener that flushes buffered output back through
    // `registry.emitEvent()` (see Monitor tool's flushPartialLineBuffers)
    // finds `entry.status !== 'running'` and short-circuits, instead of
    // incrementing `eventCount` past `maxEvents` and emitting a duplicate
    // terminal notification.
    //
    // 日本語
    // maxEvents に達したら自動停止する。abort より「前に」settle する。そうすれば、
    // バッファ済みの出力を `registry.emitEvent()` 経由で書き出す同期的な abort リスナー
    // （Monitor ツールの flushPartialLineBuffers を参照）が `entry.status !== 'running'` を見て
    // 即座に抜けるので、`eventCount` が `maxEvents` を超えて増えたり、終了通知が重複して
    // 送られたりしない。
    if (entry.eventCount >= entry.maxEvents) {
      debugLogger.info(
        `Monitor ${monitorId} reached max events (${entry.maxEvents}), stopping`,
      );
      // Persist the reason so the dialog's detail view can surface it
      // after the monitor terminates. The chat-history notification is
      // separate from the registry's persistent state, so reopening the
      // Background tasks dialog or running `/tasks` later won't surface
      // it on its own — the persisted `entry.error` is what those
      // surfaces actually read.
      // 理由を永続化し、モニター終了後もダイアログの詳細ビューで表示できるようにする。
      // 会話履歴への通知はレジストリの永続的な状態とは別物なので、後でバックグラウンドタスクの
      // ダイアログを開き直したり `/tasks` を実行したりしてもそれだけでは表示されない ―
      // それらの画面が実際に読むのは永続化された `entry.error` である。
      entry.error = 'Max events reached';
      this.settle(entry, 'completed');
      entry.abortController.abort();
      this.emitTerminalNotification(entry, 'Max events reached');
    }
  }

  // No-op if not 'running' — guards against race with concurrent cancellation.
  // 'running' でなければ何もしない ― 同時に行われるキャンセルとの競合を防ぐ。
  // 【補足】プロセスが正常終了したときに monitor.ts の settleFromExit() から呼ばれる。
  // 0 以外の終了コードやシグナルによる終了は monitor.ts 側で fail() に振り分けられるので、
  // ここに来る exitCode は 0 か null（終了コード不明）。
  complete(monitorId: string, exitCode: number | null): void {
    const entry = this.monitors.get(monitorId);
    if (!entry || entry.status !== 'running') return;

    if (exitCode !== null) entry.exitCode = exitCode;
    this.settle(entry, 'completed');
    debugLogger.info(
      `Monitor completed: ${monitorId} (exit ${exitCode}, ${entry.eventCount} events)`,
    );
    this.emitTerminalNotification(
      entry,
      exitCode !== null ? `Exited with code ${exitCode}` : undefined,
    );
  }

  // No-op if not 'running' — guards against race with concurrent cancellation.
  // 'running' でなければ何もしない ― 同時に行われるキャンセルとの競合を防ぐ。
  fail(monitorId: string, error: string): void {
    const entry = this.monitors.get(monitorId);
    if (!entry || entry.status !== 'running') return;

    entry.error = error;
    this.settle(entry, 'failed');
    debugLogger.info(`Monitor failed: ${monitorId}: ${error}`);
    this.emitTerminalNotification(entry, error);
  }

  /**
   * Cancel a running monitor. No-op if not 'running' — guards against a race
   * with concurrent cancellation.
   *
   * The two branches order `settle()` and `abort()` differently on purpose:
   *
   * - `notify: false` (silent cancel, e.g. owner-agent teardown): settle to
   *   `'cancelled'` *first*, then abort. The status transition is locked in
   *   before any abort-listener can run, so an abort-triggered `fail()` or
   *   `complete()` can't race in and overwrite the terminal status. The
   *   owner is woken via `dispatchOwnerLifecycleWake()` instead of the
   *   notification channel.
   *
   * - Default (user-visible cancel): abort *first*, then re-check `status`.
   *   This lets a naturally-completing operation settle itself through its
   *   own terminal path (so the user sees `completed`/`failed` rather than
   *   a forced `cancelled` when the abort arrives at the finish line). Only
   *   if `status` is still `'running'` after abort do we force `'cancelled'`
   *   and emit the terminal notification.
   *
   * 日本語
   * 実行中のモニターをキャンセルする。'running' でなければ何もしない ― 同時に行われる
   * キャンセルとの競合を防ぐ。
   *
   * 2 つの分岐では `settle()` と `abort()` の順序を意図的に変えている:
   *
   * - `notify: false`（サイレントキャンセル。例: 所有エージェントの後片付け）: 先に `'cancelled'` へ
   *   settle し、その後 abort する。abort リスナーが走る前に状態遷移が確定するので、abort が
   *   引き起こした `fail()` や `complete()` が割り込んで終端状態を上書きすることはない。
   *   所有者には通知チャネルではなく `dispatchOwnerLifecycleWake()` で知らせる。
   *
   * - 既定（ユーザーに見えるキャンセル）: 先に abort し、その後 `status` を再確認する。
   *   これにより、ちょうど自然に完了しかけていた処理は自分の終端経路で settle できる
   *   （abort がゴール直前に届いた場合に、強制的な `cancelled` ではなく `completed`/`failed` が
   *   ユーザーに見える）。abort 後も `status` が `'running'` のままの場合に限り、`'cancelled'` を
   *   強制して終了通知を送る。
   *
   * 【補足】AbortController.abort() は登録済みの abort リスナーを「同期的に」呼ぶので、
   * abort() の直後に status を見ればリスナー内で settle されたかどうかが分かる。
   */
  cancel(monitorId: string, options: MonitorCancelOptions = {}): void {
    const entry = this.monitors.get(monitorId);
    if (!entry || entry.status !== 'running') return;

    if (options.notify === false) {
      this.settle(entry, 'cancelled');
      entry.notified = true;
      debugLogger.info(`Monitor cancelled: ${monitorId}`);
      entry.abortController.abort();
      this.dispatchOwnerLifecycleWake(entry);
      return;
    }

    entry.abortController.abort();
    if (entry.status !== 'running') return;
    this.settle(entry, 'cancelled');
    debugLogger.info(`Monitor cancelled: ${monitorId}`);
    this.emitTerminalNotification(entry);
  }

  get(monitorId: string): MonitorTask | undefined {
    return this.monitors.get(monitorId);
  }

  getAll(): MonitorTask[] {
    return Array.from(this.monitors.values());
  }

  getRunning(): MonitorTask[] {
    return Array.from(this.monitors.values()).filter(
      (e) => e.status === 'running',
    );
  }

  // 【補足】指定エージェントが所有する実行中モニターがあるか。packages/core/src/tools/agent/agent.ts で、
  // サブエージェントがモニターからの外部メッセージを待ち続けるべきかの判定に使われる。
  hasRunningForOwner(ownerAgentId: string): boolean {
    for (const entry of this.monitors.values()) {
      if (entry.ownerAgentId === ownerAgentId && entry.status === 'running') {
        return true;
      }
    }
    return false;
  }

  setNotificationCallback(cb: MonitorNotificationCallback | undefined): void {
    this.notificationCallback = cb;
  }

  // 【補足】サブエージェントごとの通知先を登録/解除する（cb に undefined を渡すと解除）。
  setAgentNotificationCallback(
    agentId: string,
    cb: MonitorNotificationCallback | undefined,
  ): void {
    if (cb) {
      this.agentNotificationCallbacks.set(agentId, cb);
    } else {
      this.agentNotificationCallbacks.delete(agentId);
    }
  }

  setAgentLifecycleCallback(
    agentId: string,
    cb: MonitorOwnerLifecycleCallback | undefined,
  ): void {
    if (cb) {
      this.agentLifecycleCallbacks.set(agentId, cb);
    } else {
      this.agentLifecycleCallbacks.delete(agentId);
    }
  }

  setRegisterCallback(cb: MonitorRegisterCallback | undefined): void {
    this.registerCallback = cb;
  }

  /**
   * Subscribe to status transitions (register + every running → terminal
   * settle). Single-subscriber on purpose — the dialog hook is the only
   * consumer in the codebase, and a list would invite drift in
   * error-handling.
   *
   * 日本語
   * 状態遷移（登録 + running → 終端への settle すべて）を購読する。購読者は意図的に 1 つだけ ―
   * コードベース内の利用者はダイアログのフックだけであり、リストにすると
   * エラー処理の食い違いを招きやすいため。
   */
  setStatusChangeCallback(cb: MonitorStatusChangeCallback | undefined): void {
    this.statusChangeCallback = cb;
  }

  // 【補足】自分が登録したコールバックのときだけ解除する（別の購読者が後から上書き登録していた場合に
  // それを誤って消さないため）。
  clearStatusChangeCallback(cb: MonitorStatusChangeCallback): void {
    if (this.statusChangeCallback === cb) this.statusChangeCallback = undefined;
  }

  // 【補足】すべてのモニターをキャンセルする。Array.from で値のスナップショットを取ってから回すのは、
  // cancel() 内の settle → pruneTerminalEntries() が反復中に Map を変更しうるため。
  abortAll(options: MonitorCancelOptions = {}): void {
    for (const entry of Array.from(this.monitors.values())) {
      this.cancel(entry.monitorId, options);
    }
    debugLogger.info('Aborted all monitors');
  }

  // 【補足】指定エージェントが所有する実行中モニターをまとめてキャンセルする。
  // 先に ID を集めてからキャンセルするのも、反復中の Map 変更を避けるため。
  cancelRunningForOwner(
    ownerAgentId: string,
    options: MonitorCancelOptions = {},
  ): void {
    const monitorIds: string[] = [];
    for (const entry of this.monitors.values()) {
      if (entry.ownerAgentId === ownerAgentId && entry.status === 'running') {
        monitorIds.push(entry.monitorId);
      }
    }

    for (const monitorId of monitorIds) {
      this.cancel(monitorId, options);
    }
  }

  // 【補足】レジストリを完全に初期化する。/clear・セッション再開・ブランチ切り替えなどのセッション切り替え時に
  // packages/cli/src/ui/utils/backgroundWorkUtils.ts の resetBackgroundStateForSessionSwitch() から呼ばれる。
  // 実行中のプロセスは abort するが、終了通知は送らない。
  reset(): void {
    this.agentNotificationCallbacks.clear();
    this.agentLifecycleCallbacks.clear();
    if (this.monitors.size === 0) return;
    for (const entry of this.monitors.values()) {
      this.clearIdleTimer(entry);
      if (entry.status === 'running') {
        entry.abortController.abort();
      }
    }
    this.monitors.clear();
    // Notify subscribers that the registry's contents changed wholesale
    // — without this, the dialog snapshot in `useBackgroundTaskView`
    // would keep rendering the now-cleared rows until an unrelated
    // register/settle event happens. Mirrors BackgroundShellRegistry /
    // BackgroundTaskRegistry's reset paths.
    // レジストリの内容が丸ごと変わったことを購読者に知らせる ― これが無いと、
    // `useBackgroundTaskView` のダイアログのスナップショットは、無関係な register/settle イベントが
    // 起きるまで消去済みの行を描画し続けてしまう。BackgroundShellRegistry /
    // BackgroundTaskRegistry の reset 処理と同じ。
    this.fireStatusChange();
  }

  // --- Internal helpers ---
  // --- 内部ヘルパー ---

  // 【補足】running → 終端状態への遷移を確定する共通処理。終了時刻を記録し、アイドルタイマーを止め、
  // 古い終端エントリを間引き、購読者に通知する。
  private settle(
    entry: MonitorTask,
    status: 'completed' | 'failed' | 'cancelled',
  ): void {
    entry.status = status;
    entry.endTime = Date.now();
    this.clearIdleTimer(entry);
    this.pruneTerminalEntries();
    this.fireStatusChange(entry);
  }

  private fireStatusChange(entry?: MonitorTask): void {
    if (!this.statusChangeCallback) return;
    try {
      this.statusChangeCallback(entry);
    } catch (error) {
      debugLogger.error('statusChange callback failed:', error);
    }
  }

  private dispatchOwnerLifecycleWake(entry: MonitorTask): void {
    if (!entry.ownerAgentId) return;
    const callback = this.agentLifecycleCallbacks.get(entry.ownerAgentId);
    if (!callback) return;
    try {
      callback();
    } catch (error) {
      debugLogger.error('owner lifecycle callback failed:', error);
    }
  }

  // 【補足】終端エントリが上限（MAX_RETAINED_TERMINAL_MONITORS）を超えたら、終了時刻の古い順に削除する。
  // ソート比較関数の `||` は「第 1 キーが同値（差が 0）なら第 2 キー（開始時刻）で比較」の意味。
  private pruneTerminalEntries(): void {
    const terminalEntries = Array.from(this.monitors.values())
      .filter((entry) => entry.status !== 'running')
      .sort(
        (a, b) =>
          (a.endTime ?? a.startTime) - (b.endTime ?? b.startTime) ||
          a.startTime - b.startTime,
      );

    while (terminalEntries.length > MAX_RETAINED_TERMINAL_MONITORS) {
      const oldest = terminalEntries.shift();
      if (oldest) {
        this.monitors.delete(oldest.monitorId);
      }
    }
  }

  // 【補足】アイドルタイマーを張り直す。idleTimeoutMs の間イベントが無ければ abort して
  // 'completed'（理由 'Idle timeout'）にする。abort リスナー側で既に settle されていれば何もしない。
  // unref() はこのタイマーだけが残っていても Node プロセスの終了を妨げないようにする指定。
  private resetIdleTimer(entry: MonitorTask): void {
    this.clearIdleTimer(entry);
    entry.idleTimer = setTimeout(() => {
      if (entry.status === 'running') {
        debugLogger.info(
          `Monitor ${entry.monitorId} idle timeout (${entry.idleTimeoutMs}ms), stopping`,
        );
        entry.abortController.abort();
        if (entry.status !== 'running') return;
        // Same rationale as the max-events branch in `emitEvent`: persist
        // the reason so the dialog detail view can show it after settle.
        // `emitEvent` の maxEvents 分岐と同じ理由: settle 後もダイアログの詳細ビューで表示できるよう
        // 理由を永続化する。
        entry.error = 'Idle timeout';
        this.settle(entry, 'completed');
        this.emitTerminalNotification(entry, 'Idle timeout');
      }
    }, entry.idleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  private clearIdleTimer(entry: MonitorTask): void {
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  }

  /** Emit a streaming event notification (status=running, includes stdout line). （ストリーミングのイベント通知を送る（status=running、stdout の行を含む）。） */
  // 【補足】表示用テキストは端末制御文字を除去し、モデル用 XML は escapeXml でエスケープする。
  // 監視対象プロセスの出力は信頼できない入力なので、端末の乗っ取りや XML タグ注入
  // （プロンプトインジェクション）を防ぐ意味がある。
  private emitNotification(entry: MonitorTask, eventLine: string): void {
    const desc = truncateNotificationLabel(entry.description);
    const safeEventLine = stripDisplayControlChars(eventLine);
    const displayLine = `Monitor "${desc}" event #${entry.eventCount}: ${safeEventLine}`;

    const xmlParts: string[] = [
      '<task-notification>',
      `<task-id>${escapeXml(entry.monitorId)}</task-id>`,
    ];
    if (entry.toolUseId) {
      xmlParts.push(`<tool-use-id>${escapeXml(entry.toolUseId)}</tool-use-id>`);
    }
    xmlParts.push(
      '<kind>monitor</kind>',
      '<status>running</status>',
      `<event-count>${entry.eventCount}</event-count>`,
      `<summary>Monitor "${escapeXml(desc)}" emitted event #${entry.eventCount}.</summary>`,
      `<result>${escapeXml(safeEventLine)}</result>`,
      '</task-notification>',
    );

    const meta: MonitorNotificationMeta = {
      monitorId: entry.monitorId,
      status: 'running',
      eventCount: entry.eventCount,
      toolUseId: entry.toolUseId,
      ownerAgentId: entry.ownerAgentId,
      todoWorkChainId: entry.todoWorkChainId,
      sourceTurnId: entry.sourceTurnId,
    };

    this.dispatchNotification(entry, displayLine, xmlParts.join('\n'), meta);
  }

  /** Emit a terminal notification (completed/failed/cancelled). （終了通知を送る（completed/failed/cancelled）。） */
  // 【補足】entry.notified で二重送信を防ぐ（終了経路が複数あるため）。
  private emitTerminalNotification(entry: MonitorTask, detail?: string): void {
    if (entry.notified) return;
    entry.notified = true;

    const statusText =
      entry.status === 'completed'
        ? 'completed'
        : entry.status === 'failed'
          ? 'failed'
          : 'was cancelled';

    const desc = truncateNotificationLabel(entry.description);
    const droppedSuffix =
      entry.droppedLines > 0
        ? `, ${entry.droppedLines} lines dropped due to throttling`
        : '';
    const displayLine = `Monitor "${desc}" ${statusText}. (${entry.eventCount} events${droppedSuffix})`;

    const xmlParts: string[] = [
      '<task-notification>',
      `<task-id>${escapeXml(entry.monitorId)}</task-id>`,
    ];
    if (entry.toolUseId) {
      xmlParts.push(`<tool-use-id>${escapeXml(entry.toolUseId)}</tool-use-id>`);
    }
    xmlParts.push(
      '<kind>monitor</kind>',
      `<status>${escapeXml(entry.status)}</status>`,
      `<event-count>${entry.eventCount}</event-count>`,
      `<summary>Monitor "${escapeXml(desc)}" ${statusText}. Total events: ${entry.eventCount}.${entry.droppedLines > 0 ? ` ${entry.droppedLines} lines dropped due to throttling.` : ''}</summary>`,
      `<command>${escapeXml(stripDisplayControlChars(entry.command))}</command>`,
    );
    if (detail) {
      xmlParts.push(
        `<result>${escapeXml(stripDisplayControlChars(detail))}</result>`,
      );
    }
    xmlParts.push('</task-notification>');

    const meta: MonitorNotificationMeta = {
      monitorId: entry.monitorId,
      status: entry.status,
      eventCount: entry.eventCount,
      toolUseId: entry.toolUseId,
      ownerAgentId: entry.ownerAgentId,
      todoWorkChainId: entry.todoWorkChainId,
      sourceTurnId: entry.sourceTurnId,
    };

    this.dispatchNotification(entry, displayLine, xmlParts.join('\n'), meta);
  }

  // 【補足】通知の振り分け: 所有エージェントがあればそのエージェント用コールバック、無ければ
  // メインの notificationCallback。所有エージェントのコールバックが無い場合は警告して破棄する。
  private dispatchNotification(
    entry: MonitorTask,
    displayLine: string,
    modelText: string,
    meta: MonitorNotificationMeta,
  ): void {
    const callback = entry.ownerAgentId
      ? this.agentNotificationCallbacks.get(entry.ownerAgentId)
      : this.notificationCallback;
    if (!callback) {
      if (entry.ownerAgentId) {
        debugLogger.warn(
          `Dropping monitor notification for ${entry.monitorId}: owner agent ${entry.ownerAgentId} has no notification callback`,
        );
      }
      return;
    }

    try {
      callback(displayLine, modelText, meta);
    } catch (error) {
      debugLogger.error('Failed to emit monitor notification:', error);
    }
  }
}
