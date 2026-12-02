/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Monitor ツール（シェルコマンドを監視し続け、標準出力の行を
// 「観測（observation）」としてエージェントに通知する機能）の 1 件分の観測ループ HostedMonitorLoop を実装する。
// 記録の永続化は HostedMonitorSession（hosted-monitor-session.ts）が、物理的な監視プロセスの起動・停止は
// 注入される MonitorWatchExecutor（managed-monitor-watcher.ts の ManagedMonitorWatcher、
// hosted-monitor-remote-executor.ts の HostedMonitorRemoteExecutor）が担い、このループは「時間」を管理する:
// - デバウンス窓（最低 1 秒）ごとに溜まった行を 1 件の観測としてコミットし、通知入力を作る
// - 観測回数の上限（max_events）、無通信タイムアウト（idle_timeout）、監視の終了（exited）で自ら確定する
// - 停止が「証明」できない場合は確定させず runtime_lost として保留（park）する
// 主な呼び出し元: hosted-workspace-tool-turn.ts（new HostedMonitorLoop(...) で Monitor ツール実行時に生成）。
import type { HostedMonitorSession } from './hosted-monitor-session.js';
import type { ManagedSessionInputRequest } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import type { ManagedChildRunProcess } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-supervisor.js';
import { buildMonitorNotificationInput } from './hosted-monitor-notification.js';

// H3 of #12827: the observation loop of one admitted Monitor. The funnel
// owns the record line; this loop owns time: stdout lines aggregate into one
// observation per debounce window (floored at one second so the reopen
// replay bound holds whatever command the watch runs), and the run settles
// itself on the contract's own terminal conditions — the observation quota,
// the idle timeout, or the watch ending. The executor is injected: the
// managed-runtime worker's cgroup watch plugs in behind this interface, and
// tests drive the loop with a fake executor and fake timers. Notification
// composition is the Legacy task-notification envelope; the embedded
// scheduler that consumes the wake it raises is the next increment. See
// docs/design/2026-10-03-managed-shell-monitor-runtime.md.
//
// 日本語
// #12827 の H3: 受理された 1 つの Monitor の観測ループ。記録の行（record line）は経路（funnel）が持ち、
// このループは時間を持つ: 標準出力の行はデバウンス窓ごとに 1 件の観測にまとめられ
// （窓は最低 1 秒。監視するコマンドが何であれ、再オープン時のリプレイ量の上限を保つため）、
// 実行は契約で定めた終了条件 — 観測数の上限、無通信タイムアウト、監視の終了 — によって自ら確定する。
// 実行器（executor）は注入される: managed-runtime ワーカーの cgroup 監視がこのインターフェースの裏に差し込まれ、
// テストは偽の実行器と偽のタイマーでループを駆動する。通知の組み立ては Legacy の task-notification 封筒であり、
// それが起こす wake を消費する組み込みスケジューラは次の段階で実装する。
// docs/design/2026-10-03-managed-shell-monitor-runtime.md を参照。

export const MONITOR_DEBOUNCE_FLOOR_MS = 1000;

/** The physical watch; the worker's cgroup owner implements this. （物理的な監視。ワーカーの cgroup 所有者がこれを実装する） */
export interface MonitorWatchExecutor {
  /**
   * Starts the watch; resolves with its handle, rejects when it cannot.
   * `onLine` fires per stdout line; `onExit` fires exactly once, after the
   * start promise resolved (so the host attaches before it settles), with
   * whether the watch failed mid-run.
   *
   * 日本語
   * 監視を開始する。成功すればハンドルで resolve し、開始できなければ reject する。
   * `onLine` は標準出力 1 行ごとに呼ばれる。`onExit` は開始の Promise が resolve した後に
   * （ホストが確定前に紐付けできるように）ちょうど 1 回、監視が途中で失敗したかどうかを伴って呼ばれる。
   */
  start(
    command: Readonly<Record<string, unknown>>,
    onLine: (line: string) => void,
    /**
     * Fires exactly once, after the start promise resolved. May return a
     * promise carrying the exit's flush and settle in order; an owner
     * that awaits it never settles ahead of the last observation.
     *
     * 日本語
     * 開始の Promise が resolve した後にちょうど 1 回呼ばれる。終了時のフラッシュと確定を
     * 順に運ぶ Promise を返してもよい。それを await する所有者は、最後の観測より先に確定することがない。
     */
    onExit: (
      failed: boolean,
      /** #13856 A8: the end followed a platform-requested stop. （#13856 A8: プラットフォームが要求した停止によって終了した） */
      stopRequested?: boolean,
    ) => Promise<void> | void,
    identity?: {
      readonly unitName: string;
      readonly cwd?: string;
      /**
       * Raw bytes of both streams, ahead of any line decode: the durable
       * capture reproduces the command's output exactly — no line
       * splitting, no dropped blanks, no lost tail — while onLine keeps
       * the Legacy stdout-only observation-line semantics. (Round-5
       * finding: a capture rebuilt from lines cannot do both.)
       *
       * 日本語
       * 両ストリームの生バイト列（行への分解より前）: 永続的な記録（capture）はコマンドの出力を正確に再現する
       * — 行分割なし、空行の欠落なし、末尾の欠落なし — 一方で onLine は Legacy の「標準出力のみの観測行」の
       * 意味を保つ（Round-5 の指摘: 行から再構築した記録では両立できない）。
       */
      readonly onChunk?: (stream: 'stdout' | 'stderr', chunk: Buffer) => void;
    },
  ): Promise<MonitorWatchHandle>;
}

export interface MonitorWatchHandle {
  /** The physical start receipt the record sets once at attach. （記録が紐付け（attach）時に一度だけ設定する、物理的な開始の受領証） */
  readonly receipt: Readonly<Record<string, unknown>>;
  /** The supervised physical unit, exposed to the worker's own registry. （監視下の物理ユニット。ワーカー自身のレジストリに公開される） */
  readonly process?: ManagedChildRunProcess;
  /**
   * Ends the watch and reports whether that stop is proven. A handle whose
   * watch runs in the worker answers `true` only on the worker's exit
   * evidence (#13896); anything less parks the record instead of claiming
   * a settlement the physical side never confirmed (#13856).
   *
   * 日本語
   * 監視を終了し、その停止が証明されたかを報告する。ワーカー内で監視が動くハンドルは、
   * ワーカーの終了証跡があるときだけ `true` を返す（#13896）。それに満たない場合は、物理側が確認していない
   * 確定を主張する代わりに記録を保留（park）させる（#13856）。
   */
  terminate(): Promise<boolean>;
}

// 【補足】時計の抽象。本番は GLOBAL_CLOCK（実時間）、テストは偽のタイマーを注入する。
export interface MonitorLoopClock {
  now(): number;
  setTimeout(handler: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

const GLOBAL_CLOCK: MonitorLoopClock = {
  now: () => Date.now(),
  // Never anchor the process to an observation window: a live Runtime
  // always has other handles, and a dead one rewinds on the next resume.
  // 【補足】（上の 2 行の訳）プロセスを観測窓に繋ぎ止めない: 稼働中のランタイムには常に他のハンドルがあり、
  // 停止したランタイムは次の再開時に巻き戻される。
  // 【補足】unref() したタイマーは Node.js のイベントループを生かし続けないので、
  // このタイマーだけが残ってもプロセスは終了できる。
  setTimeout: (handler, ms) => setTimeout(handler, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle),
};

// 【補足】ループの起動パラメータ。maxEvents は観測回数の上限、idleTimeoutMs は無通信タイムアウト、
// debounceMs は観測をまとめる窓の長さ、runtime は監視を実行するランタイムの束縛情報。
interface MonitorLoopParams {
  readonly ownerScopeId: string;
  readonly executionCallId: string;
  readonly args: Record<string, unknown>;
  readonly maxEvents: number;
  readonly idleTimeoutMs: number;
  readonly debounceMs: number;
  readonly runtime: { runtimeBindingId: string; generation: string };
}

// 【補足】状態フラグの関係:
// - ended: ループが自身の観測と計時をやめた（保留時は settled にならずに ended だけ立つ）
// - settled: 記録が終端状態に達した（以後の証跡で書き換えない）
// - stopping: 自動停止（max_events/idle_timeout/exited）がワーカーの応答待ちのときの確定理由
// - pending/idleWaiters/failure: enqueue() で積まれた非同期処理の完了待ちと最初の失敗の保持
export class HostedMonitorLoop {
  private params: MonitorLoopParams | undefined;
  private handle: MonitorWatchHandle | undefined;
  private debounceMs = MONITOR_DEBOUNCE_FLOOR_MS;
  private buffered: string[] = [];
  private window: ReturnType<typeof setTimeout> | undefined;
  private idle: ReturnType<typeof setTimeout> | undefined;
  /**
   * The loop stopped its own observing and time-keeping. A park sets this
   * without {@link settled}, so the watch's later physical evidence still
   * has a record to settle (#13856).
   *
   * 日本語
   * ループは自身の観測と計時をやめた。保留（park）は {@link settled} を立てずにこれを立てるので、
   * 監視の後続の物理的証跡が確定させる記録がまだ残っている（#13856）。
   */
  private ended = false;
  /** The record reached a terminal state; no later evidence revises it. （記録が終端状態に達した。以後の証跡で書き換えない） */
  private settled = false;
  /**
   * The reason an auto-stop still waiting on the worker settles at. The
   * worker answers a stop only after the finalize that carries the watch's
   * exit returns, so an exit that arrives meanwhile is that stop's own
   * evidence: it settles the record at this reason from inside its chain,
   * and the answer that follows finds the record settled. A proven stop
   * whose finalize the publisher refused keeps the reason for that
   * finalize's redrive (#13896).
   *
   * 日本語
   * ワーカーの応答をまだ待っている自動停止が確定する理由。ワーカーは、監視の終了を運ぶ finalize が
   * 戻った後にだけ停止に応答するので、その間に届いた終了はその停止自身の証跡である: それはこの理由で
   * 自分のチェーン内から記録を確定させ、後に続く応答は記録が確定済みであることを見る。
   * 発行側（publisher）が finalize を拒否した「証明済みの停止」は、その finalize の再駆動（redrive）のために
   * この理由を保持し続ける（#13896）。
   */
  private stopping: 'exited' | 'max_events' | 'idle_timeout' | undefined;
  /** The auto-stop's whole arm, which a stop call waits out first. （自動停止の処理全体。停止呼び出しはまずこれの完了を待つ） */
  private autoStop: Promise<void> | undefined;
  private pending = 0;
  private readonly idleWaiters: Array<() => void> = [];
  private failure: unknown;
  private lifecycleCleanup = false;

  constructor(
    private readonly monitors: HostedMonitorSession,
    private readonly monitorId: string,
    private readonly executor: MonitorWatchExecutor,
    private readonly clock: MonitorLoopClock = GLOBAL_CLOCK,
    private readonly onNotification?: () => void,
  ) {}

  /**
   * Whether the loop still observes. The owning Session's map keeps every
   * loop it ever started, so idle-suspension eligibility tests this flag
   * rather than the map's size; a parked or stopped loop no longer holds
   * the Session resident.
   *
   * 日本語
   * ループがまだ観測中かどうか。所有するセッションのマップはこれまでに開始したすべてのループを保持するので、
   * アイドル時のサスペンド可否はマップのサイズではなくこのフラグで判定する。保留・停止したループは
   * もうセッションを常駐させない。
   */
  get live(): boolean {
    return !this.ended;
  }

  /** Resolves once every settle queued so far has finished. （これまでに積まれた確定処理がすべて終わったら resolve する） */
  get done(): Promise<void> {
    // 【補足】処理が溜まっていなければ即座に結果を返し、溜まっていれば完了時に呼ばれる待ち手（waiter）を登録する。
    if (this.pending === 0) {
      return this.failure === undefined
        ? Promise.resolve()
        : Promise.reject(this.failure);
    }
    return new Promise<void>((resolve, reject) => {
      this.idleWaiters.push(() => {
        if (this.failure === undefined) resolve();
        else reject(this.failure);
      });
    });
  }

  /**
   * Admits the record, dispatches onto the binding, starts the watch and
   * runs until a terminal condition settles it.
   *
   * 日本語
   * 記録を受理し、束縛先へ配送し、監視を開始し、終了条件が記録を確定させるまで動かし続ける。
   * 【補足】手順: admit（意図の記録）→ dispatchStarted（配送開始の記録）→ executor.start（物理開始）
   * → attach（開始受領証の記録）→ 観測窓とアイドルタイマーを起動。物理開始に失敗したら start_failed で確定する。
   */
  async start(params: MonitorLoopParams): Promise<void> {
    this.params = params;
    this.debounceMs = Math.max(params.debounceMs, MONITOR_DEBOUNCE_FLOOR_MS);
    await this.monitors.admit({
      monitorId: this.monitorId,
      ownerScopeId: params.ownerScopeId,
      executionCallId: params.executionCallId,
      args: params.args,
      maxEvents: params.maxEvents,
      idleTimeoutMs: params.idleTimeoutMs,
      debounceMs: params.debounceMs,
    });
    await this.monitors.dispatchStarted(this.monitorId, params.runtime);
    let handle: MonitorWatchHandle;
    try {
      handle = await this.executor.start(
        params.args,
        (line) => this.onLine(line),
        (failed, stopRequested) => this.onExit(failed, stopRequested),
      );
    } catch (error) {
      await this.monitors.settleFailed(this.monitorId, {
        stopReason: 'start_failed',
        started: false,
      });
      throw error;
    }
    this.handle = handle;
    await this.monitors.attach(this.monitorId, params.runtime, {
      ...handle.receipt,
    });
    this.armWindow();
    this.armIdle();
  }

  /**
   * Resumes the observation lifecycle for a watch whose admission arm
   * already committed intent, dispatch and the start receipt (the hosted
   * turn path). This loop must never re-commit any of those: a record
   * without its start receipt refuses instead of silently minting one. A
   * record the publisher already settled — the watch ended before its
   * observer could register — has nothing left to resume.
   *
   * 日本語
   * 受理処理が既に意図・配送・開始受領証をコミット済みの監視（hosted ターン経路）について、
   * 観測のライフサイクルを再開する。このループはそれらを決して再コミットしてはならない:
   * 開始受領証の無い記録は、黙って受領証を作る代わりに拒否する。発行側が既に確定させた記録
   * — 監視が観測者の登録前に終わった — には再開すべきものが何も無い。
   */
  async resumeAttached(params: MonitorLoopParams): Promise<void> {
    this.params = params;
    this.debounceMs = Math.max(params.debounceMs, MONITOR_DEBOUNCE_FLOOR_MS);
    const record = this.monitors.record(this.monitorId);
    if (record === undefined || record.startReceiptRef === null) {
      throw new Error(
        `Monitor ${this.monitorId} has no attached watch to resume.`,
      );
    }
    if (record.stopReason !== null) {
      // The Session close stops every registered loop; unmarked, that stop
      // writes a second terminal revision the settled record refuses, and
      // the close fails (#13984).
      // 【補足】（上の 3 行の訳）セッションのクローズは登録済みのループをすべて停止する。印を付けておかないと、
      // その停止が 2 つ目の終端リビジョンを書こうとし、確定済みの記録がそれを拒否してクローズが失敗する（#13984）。
      this.ended = true;
      this.settled = true;
      return;
    }
    this.handle = await this.executor.start(
      params.args,
      (line) => this.onLine(line),
      (failed, stopRequested) => this.onExit(failed, stopRequested),
      { unitName: this.monitorId },
    );
    this.armWindow();
    this.armIdle();
  }

  /**
   * The watch's physical end. The returned chain carries the exit's own
   * flush and settle in order, so an owner that awaits it settles nothing
   * ahead of the last observation's commit — a caller that settles first
   * (and lets the successor rule reject the late observe) is exactly how
   * a final window once died silently between two async hops. A platform
   * stop arrives with stopRequested set and projects as the requested
   * stop, never as a bare exit (#13856 A8). A loop that parked on an
   * unproven auto-stop is still open here: the watch kept running, so its
   * physical end is the evidence that finally settles the record. An exit
   * that arrives while an auto-stop waits on the worker, or that a refused
   * finalize's redrive delivers after the stop proved the end, settles at
   * that stop's reason instead of its own stop marker (#13896).
   *
   * 日本語
   * 監視の物理的な終了。返すチェーンは終了自身のフラッシュと確定を順に運ぶので、それを await する所有者は
   * 最後の観測のコミットより先に何も確定させない — 先に確定させて遅れた観測を後継規則に拒否させる呼び出し元は、
   * まさにかつて最後の窓が 2 つの非同期ホップの間で黙って消えた原因である。プラットフォームによる停止は
   * stopRequested 付きで届き、単なる終了ではなく要求された停止として投影される（#13856 A8）。
   * 証明されない自動停止で保留したループはここではまだ開いている: 監視は動き続けていたので、
   * その物理的な終了こそが最終的に記録を確定させる証跡になる。自動停止がワーカーを待っている間に届いた終了、
   * または停止が終了を証明した後に拒否された finalize の再駆動が届けた終了は、自身の停止マーカーではなく
   * その停止の理由で確定する（#13896）。
   */
  private onExit(failed: boolean, stopRequested = false): Promise<void> {
    if (this.settled && !failed) return Promise.resolve();
    return this.enqueue(async () => {
      if (failed) {
        if (this.settled) return;
        this.ended = true;
        this.settled = true;
        this.disarm();
        await this.monitors.settleFailed(this.monitorId, {
          stopReason: 'watch_failed',
          started: true,
        });
        return;
      }
      if (this.settled) return;
      // The watch's physical end supersedes its quota: this final window
      // commits, but the quota must not park the record ahead of the exit's
      // own settle (#13856 R1-30).
      // 【補足】（上の 3 行の訳）監視の物理的な終了は観測数の上限より優先する: この最後の窓はコミットするが、
      // 上限によって終了自身の確定より先に記録を保留させてはならない（#13856 R1-30）。
      await this.flush(false);
      if (this.settled) return;
      if (this.stopping !== undefined) {
        this.settled = true;
        await this.monitors.settleQuiet(this.monitorId, this.stopping);
        return;
      }
      if (stopRequested) {
        this.ended = true;
        this.settled = true;
        this.disarm();
        await this.monitors.settleStopRequested(this.monitorId);
        return;
      }
      await this.settle('exited', false);
    });
  }

  /** Work that crosses async boundaries, so callers can await `done`. （非同期の境界をまたぐ処理を積む。呼び出し元は `done` で完了を待てる） */
  private enqueue(work: () => Promise<void>): Promise<void> {
    this.pending += 1;
    // 【補足】即時実行の async 関数（IIFE）で処理を包み、pending の増減と最初の失敗の記録を行う。
    // `void tracked.catch(...)` は未処理の Promise 拒否（unhandled rejection）警告を防ぐためのもの
    // （呼び出し元には tracked 自体を返すので、エラーは呼び出し元でも受け取れる）。
    const tracked = (async () => {
      try {
        await work();
      } catch (error) {
        this.failure ??= error;
        throw error;
      } finally {
        this.pending -= 1;
        if (this.pending === 0) {
          const waiters = this.idleWaiters.splice(0);
          for (const waiter of waiters) waiter();
        }
      }
    })();
    void tracked.catch(() => undefined);
    return tracked;
  }

  /**
   * The stop call: end the loop's own time-keeping, terminate the physical
   * watch, then settle the record at the outcome the caller may claim. A
   * caller that cannot prove the Runtime stopped the watch — its release
   * was refused, so the physical side was never told at all — must not
   * mint a `stop_requested` settlement; it parks the record on the
   * runtime_lost line where a later open rebuilds it (read-only) or keeps
   * it accurately blocked instead of reporting a stopped task that never
   * stopped. A loop that parked on an unproven auto-stop is still stoppable
   * here, so the close's proven drain upgrades that parked record to the
   * requested stop instead of leaving it blocked forever. The runtime_lost
   * arm parks the same open way: the failed close that asks for it keeps the
   * Session and its publisher alive for a retry, and that retry's proven
   * drain — or the watch's own end — still owes the record its settlement
   * (#13856). An auto-stop already waiting on the worker goes first: its
   * proof settles the record, and only its park leaves the record to this
   * call. A proven auto-stop whose final output never landed settles here
   * at its own reason, with no second stop. The exit a stop causes may
   * settle the record before the stop's own answer returns, and that
   * settlement stands (#13896).
   *
   * 日本語
   * 停止呼び出し: ループ自身の計時を終え、物理的な監視を終了させ、呼び出し元が主張できる結果で記録を確定させる。
   * ランタイムが監視を停止したことを証明できない呼び出し元 — 解放が拒否され、物理側に一切伝わらなかった —
   * は `stop_requested` の確定を作ってはならない。代わりに runtime_lost の行で記録を保留させ、後のオープンが
   * それを（読み取り専用で）再構築するか、止まっていないタスクを停止済みと報告する代わりに正確にブロック状態のまま保つ。
   * 証明されない自動停止で保留したループもここでは停止可能なので、クローズの証明済みの排出（drain）が
   * その保留された記録を要求された停止へ格上げし、永遠にブロックされたままにしない。runtime_lost の分岐も
   * 同じく開いたまま保留する: それを求めた失敗したクローズはセッションと発行側を再試行のために生かしておき、
   * その再試行の証明済みの排出 — または監視自身の終了 — が依然として記録の確定を負う（#13856）。
   * ワーカーを待っている自動停止が先に行く: その証明が記録を確定させ、保留した場合だけ記録をこの呼び出しに委ねる。
   * 最後の出力が届かなかった証明済みの自動停止は、2 度目の停止なしにここで自身の理由で確定する。
   * 停止が引き起こした終了は停止自身の応答が戻る前に記録を確定させることがあり、その確定が優先される（#13896）。
   */
  async stop(
    settle: 'stop_requested' | 'runtime_lost' = 'stop_requested',
  ): Promise<void> {
    await this.autoStop?.catch(() => undefined);
    if (this.settled) return;
    if (this.stopping !== undefined) {
      const stopReason = this.stopping;
      this.stopping = undefined;
      this.settled = true;
      await this.monitors.settleQuiet(this.monitorId, stopReason);
      return;
    }
    this.ended = true;
    this.disarm();
    await this.handle?.terminate();
    if (this.settled) return;
    if (settle === 'runtime_lost') {
      await this.monitors.blockedRuntimeLost(this.monitorId);
      return;
    }
    this.settled = true;
    await this.monitors.settleStopRequested(this.monitorId);
  }

  // 【補足】ライフサイクル（クローズ・サスペンド等）処理の準備。以後の観測では通知入力を作らず、
  // アイドルタイマーも止める（片付け中に新しい wake を起こさないため【推測】）。
  prepareLifecycle(): void {
    this.lifecycleCleanup = true;
    if (this.idle !== undefined) this.clock.clearTimeout(this.idle);
    this.idle = undefined;
  }

  // 【補足】行は窓が閉じるまでバッファに溜めるだけ。コミットは flush() で行う。
  private onLine(line: string): void {
    if (this.ended) return;
    this.buffered.push(line);
  }

  // 【補足】デバウンス窓のタイマーを張る。発火するたびに flush() し、まだ観測中なら次の窓を張り直す。
  private armWindow(): void {
    this.window = this.clock.setTimeout(
      () =>
        this.enqueue(async () => {
          await this.flush();
          if (!this.ended) this.armWindow();
        }),
      this.debounceMs,
    );
  }

  // 【補足】無通信タイムアウトのタイマーを（張り直しを含めて）張る。観測をコミットするたびに延長される。
  private armIdle(): void {
    if (this.params === undefined || this.ended) return;
    if (this.idle !== undefined) this.clock.clearTimeout(this.idle);
    this.idle = this.clock.setTimeout(
      () => this.enqueue(() => this.settle('idle_timeout', true)),
      this.params.idleTimeoutMs,
    );
  }

  /** Commits whatever the window buffered as one observation revision. （窓の間にバッファした行を 1 件の観測リビジョンとしてコミットする） */
  private async flush(settleQuota: boolean = true): Promise<void> {
    if (this.ended || this.buffered.length === 0) return;
    const lines = this.buffered;
    this.buffered = [];
    // 【補足】次の観測番号で通知入力（エージェントを起こすための入力）を作り、観測と一緒にコミットする。
    // 観測数が上限に達したら max_events で自動停止する（settleQuota=false のときは onExit からの最終フラッシュ）。
    const nextSequence =
      (this.monitors.record(this.monitorId)?.observationSequence ?? 0) + 1;
    const input = this.lifecycleCleanup
      ? undefined
      : await this.notification(nextSequence, lines);
    await this.monitors.observe(
      this.monitorId,
      { lines },
      this.lifecycleCleanup || !input ? undefined : { input },
    );
    if (!this.lifecycleCleanup) {
      this.onNotification?.();
      this.armIdle();
    }
    const sequence = this.monitors.record(this.monitorId)?.observationSequence;
    if (
      settleQuota &&
      !this.lifecycleCleanup &&
      this.params !== undefined &&
      sequence !== undefined &&
      sequence >= this.params.maxEvents
    )
      await this.settle('max_events', true);
  }

  /** One notification per accepted observation, as the Legacy wake did. （受理した観測 1 件につき通知 1 件（Legacy の wake と同じ）） */
  private async notification(
    sequence: number,
    lines: readonly string[],
  ): Promise<ManagedSessionInputRequest> {
    const args = this.params?.args ?? {};
    const description =
      typeof args['description'] === 'string' && args['description'].trim()
        ? (args['description'] as string)
        : typeof args['command'] === 'string'
          ? (args['command'] as string)
          : this.monitorId;
    return buildMonitorNotificationInput({
      monitorId: this.monitorId,
      toolUseId: this.params?.executionCallId ?? null,
      description,
      sequence,
      lines,
      resourceStore: this.monitors.resourceStore,
    });
  }

  // 【補足】自動停止の理由で確定させる。terminate=true（max_events/idle_timeout）なら物理的な監視の停止を
  // autoStopWatch() に任せ、false（exited: 既に終了済み）なら直ちに静かに（quiet）確定する。
  private async settle(
    stopReason: 'exited' | 'max_events' | 'idle_timeout',
    terminate: boolean,
  ): Promise<void> {
    // A quota or idle stop belongs to a loop that still observes: a window
    // or timer that fired while another stop was under way has nothing left
    // to stop.
    // 【補足】（上の 3 行の訳）上限や無通信による停止は、まだ観測中のループに属する: 別の停止の最中に
    // 発火した窓やタイマーには、止めるべきものがもう無い。
    if (this.settled || (terminate && this.ended)) return;
    this.ended = true;
    this.disarm();
    if (terminate && this.handle !== undefined) {
      this.autoStop = this.autoStopWatch(this.handle, stopReason);
      return this.autoStop;
    }
    this.settled = true;
    await this.monitors.settleQuiet(this.monitorId, stopReason);
  }

  /**
   * The quota or the idle window ended this loop's own observing; only a
   * proven stop may settle the record at that reason. An unproven one parks
   * on the same honest line `stop()` uses, so a watch that still runs never
   * reports as a task that ended — and the park leaves the record open,
   * because that watch's own end is still to come (#13856). A proven stop
   * normally finds the record already settled by its exit (D5). One that
   * does not means the publisher refused the finalize carrying that exit,
   * and its redrive must still advance the record's output to the sealed
   * manifest, which a terminal record refuses: the record stays open at
   * this reason until that exit lands, or the Session close settles it
   * (#13896).
   *
   * 日本語
   * 観測数の上限または無通信の窓がこのループ自身の観測を終わらせた。その理由で記録を確定できるのは
   * 証明済みの停止だけである。証明されない停止は `stop()` と同じ正直な行で保留するので、まだ動いている監視が
   * 終わったタスクとして報告されることはない — そして保留は記録を開いたままにする。その監視自身の終了が
   * まだこれから来るからである（#13856）。証明済みの停止は通常、終了によって既に確定した記録を見る（D5）。
   * そうでない場合は発行側がその終了を運ぶ finalize を拒否したことを意味し、その再駆動は記録の出力を
   * 封印済みのマニフェストまで進めなければならないが、終端の記録はそれを拒否する: そのため記録は
   * その終了が届くか、セッションのクローズが確定させるまで、この理由で開いたままになる（#13896）。
   */
  private async autoStopWatch(
    handle: MonitorWatchHandle,
    stopReason: 'exited' | 'max_events' | 'idle_timeout',
  ): Promise<void> {
    this.stopping = stopReason;
    let proven = false;
    try {
      proven = await handle.terminate();
    } finally {
      if (!proven || this.settled) this.stopping = undefined;
    }
    if (this.settled || proven) return;
    await this.monitors.blockedRuntimeLost(this.monitorId);
  }

  // 【補足】観測窓とアイドルのタイマーを両方解除する。
  private disarm(): void {
    if (this.window !== undefined) this.clock.clearTimeout(this.window);
    if (this.idle !== undefined) this.clock.clearTimeout(this.idle);
    this.window = undefined;
    this.idle = undefined;
  }
}
