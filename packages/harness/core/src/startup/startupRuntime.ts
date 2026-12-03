/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 起動処理の「準備完了ゲート（readiness gate）」を管理する小さな台帳。
// CLI は起動を速く見せるため、設定・コマンド・メモリ（QWEN.md 等）・MCP サーバー接続などを並行して
// バックグラウンドで初期化する。各処理の完了を待ちたい側（例: スラッシュコマンド処理、最初のプロンプト送信）は
// runtime.when('commands') のように「ゲートが開く」のを待つ。
//  - ゲートの状態: pending（未完了）/ ready（完了）/ degraded（一部失敗したが使える）/ failed（失敗）
//  - 依存関係: 例えば 'commands' は 'base' に依存し、'base' が終わるまで ready にならない
//  - 変更イベント: skills や mcp の一覧が変わったことを、まとめて（デバウンスして）通知する
// 主な生成箇所: config/config.ts（createConfigStartupRuntime、Config ごとに 1 つ）、
// packages/harness/cli/src/ui/AppContainer.tsx（createSessionStartupRuntime）。
// 利用箇所の例: packages/harness/cli/src/ui/hooks/slashCommandProcessor.ts（config.getStartupRuntime()）。

import { performance } from 'node:perf_hooks';

// 【補足】Config の起動ゲート一覧。`as const` を付けると配列の要素が string ではなく
// 'base' | 'commands' | ... というリテラル型として保持され、下の ConfigStartupGate 型を導出できる。
export const CONFIG_STARTUP_GATES = [
  'base',
  'commands',
  'memory',
  'mcp-budget',
] as const;

export const SESSION_STARTUP_GATES = ['session-start'] as const;

// 【補足】`(typeof X)[number]` は「配列 X の要素の型」。ここでは 'base' | 'commands' | 'memory' | 'mcp-budget'。
export type ConfigStartupGate = (typeof CONFIG_STARTUP_GATES)[number];
export type SessionStartupGate = (typeof SESSION_STARTUP_GATES)[number];
export type StartupGate = ConfigStartupGate | SessionStartupGate;

// 【補足】起動後も繰り返し発生し得る「一覧が変わった」系のイベント種別（ゲートとは別の概念）。
export type StartupChangeEvent =
  | 'commands'
  | 'dynamic-commands'
  | 'extensions'
  | 'mcp'
  | 'skills';

// 【補足】ゲートが degraded / failed になった理由のコード。UI での表示や判定に使う。
export type StartupDegradationCode =
  | 'auth-degraded'
  | 'config-initialization-failed'
  | 'mcp-initialization-failed'
  | 'mcp-budget-timeout'
  | 'memory-refresh-failed'
  | 'session-start-initialization-failed'
  | 'session-hooks-failed'
  | 'skills-emit-failed'
  | 'skills-discovery-failed';

export interface StartupDegradation {
  code: StartupDegradationCode;
  message: string;
  error?: unknown;
}

// 【補足】ゲートの内部状態（判別可能なユニオン型）。`reasons: []` は「空配列のタプル型」で、
// ready/pending では理由を持たないことを型で保証している。
export type StartupGateState =
  | { status: 'pending'; reasons: [] }
  | { status: 'ready'; reasons: [] }
  | { status: 'degraded'; reasons: StartupDegradation[] }
  | { status: 'failed'; reasons: StartupDegradation[] };

// 【補足】when() が呼び出し側に返す結果。failed の場合は Promise が reject されるので、ここには含まれない。
export type StartupGateResult =
  | { status: 'ready'; reasons?: [] }
  | { status: 'degraded'; reasons: StartupDegradation[] };

export type StartupSnapshot<G extends string> = Record<G, StartupGateState>;

// 【補足】StartupRuntime の構築オプション。G はゲート名の型パラメータ（ジェネリクス。Java の <G extends String> 相当）。
//  - dependencies: ゲート → 依存先ゲートの配列。Partial<Record<...>> なので全ゲート分書かなくてよい。
//  - changeDebounceMs: 変更イベントをまとめる待ち時間（既定 175ms）
//  - changeMaxWaitMs: 変更が続いても最低この間隔で通知する上限（既定 debounce の 4 倍）
export interface StartupRuntimeOptions<G extends string> {
  gates: readonly G[];
  dependencies?: Partial<Record<G, readonly G[]>>;
  changeDebounceMs?: number;
  changeMaxWaitMs?: number;
}

export interface StartupWaitOptions {
  signal?: AbortSignal;
}

// 【補足】「ブランド型（branded type）」のテクニック。StartupTaskId<T> は実体はただの string だが、
// 型の上では結果の型 T と結び付けられる。これにより runOnce(taskId, task) で taskId と task の戻り値型が
// 一致しないとコンパイルエラーにできる。`declare const ... unique symbol` は実行時には存在しない、
// 型チェック専用のシンボル宣言。
declare const startupTaskResult: unique symbol;

export type StartupTaskId<T> = string & {
  readonly [startupTaskResult]: T;
};

export function startupTaskId<T>(taskId: string): StartupTaskId<T> {
  return taskId as StartupTaskId<T>;
}

export interface StartupTaskOptions<T> extends StartupWaitOptions {
  taskId: StartupTaskId<T>;
}

// 【補足】ゲート自身に記録された状態（依存先を考慮する前）。
type OwnGateState =
  | StartupGateState
  | {
      status: 'ready';
      reasons: StartupDegradation[];
    };

// 【補足】when() で待機中の呼び出し 1 件分。ゲートが確定したら resolve/reject を呼んで Promise を完了させる。
type Waiter<G extends string> = {
  gate: G;
  reject: (error: unknown) => void;
  resolve: (result: StartupGateResult) => void;
  signal?: AbortSignal;
  abortListener?: () => void;
};

// 【補足】変更イベントのデバウンス用タイマー 2 本（最後の変更から一定時間後 / 最初の変更から最大待ち時間後）。
type ChangeTimerState = {
  trailing: ReturnType<typeof setTimeout>;
  maxWait: ReturnType<typeof setTimeout>;
};

function pendingState(): StartupGateState {
  return { status: 'pending', reasons: [] };
}

function readyState(): StartupGateState {
  return { status: 'ready', reasons: [] };
}

function degradedState(reasons: StartupDegradation[]): StartupGateState {
  return { status: 'degraded', reasons };
}

function failedState(reasons: StartupDegradation[]): StartupGateState {
  return { status: 'failed', reasons };
}

// 【補足】劣化理由を、code と message が同じものは重複させずに追記する。
function mergeDegradationReasons(
  existing: StartupDegradation[],
  incoming: StartupDegradation[],
): StartupDegradation[] {
  const merged = [...existing];
  for (const reason of incoming) {
    const alreadyRecorded = merged.some(
      (existingReason) =>
        existingReason.code === reason.code &&
        existingReason.message === reason.message,
    );
    if (!alreadyRecorded) {
      merged.push(reason);
    }
  }
  return merged;
}

function makeAbortError(): Error {
  const error = new Error('Startup readiness wait aborted');
  error.name = 'AbortError';
  return error;
}

/**
 * Small readiness ledger for startup gates.
 *
 * It deliberately exposes two different concepts:
 * - readiness gates: one-shot, replayable, and dependency-aware
 * - change events: repeatable and debounced at the runtime boundary
 *
 * 日本語
 * 起動ゲートのための小さな準備完了台帳（readiness ledger）。
 *
 * 意図的に 2 つの異なる概念を公開している:
 * - 準備完了ゲート: 1 回限りで、後から購読しても結果を再生（replay）でき、依存関係を考慮する
 * - 変更イベント: 何度でも発生し得て、ランタイムの境界でデバウンスされる
 *
 * 【補足】使い方の例:
 *   runtime.markStarted('base'); ... 初期化 ...; runtime.markReady('base');
 *   await runtime.when('commands');            // commands と依存先 base が終わるまで待つ
 *   runtime.onChange('skills', () => 再描画());  // skills 一覧の変化を購読
 */
export class StartupRuntime<G extends string> {
  private readonly gates: readonly G[];
  private readonly dependencies: Partial<Record<G, readonly G[]>>;
  private readonly ownStates = new Map<G, OwnGateState>();
  private readonly startedElapsedMs = new Map<G, number>();
  private readonly settledElapsedMs = new Map<G, number>();
  private readonly waiters = new Set<Waiter<G>>();
  private readonly readyListeners = new Map<
    G,
    Set<(result: StartupGateResult) => void>
  >();
  private readonly notifiedGateStates = new Map<G, string>();
  private readonly gateNotificationVersions = new Map<G, number>();
  private readonly changeListeners = new Map<
    StartupChangeEvent,
    Set<() => void>
  >();
  private readonly taskPromises = new Map<string, Promise<unknown>>();
  private readonly changeTimers = new Map<
    StartupChangeEvent,
    ChangeTimerState
  >();
  private readonly changeDebounceMs: number;
  private readonly changeMaxWaitMs: number;
  private disposed = false;

  // 【補足】全ゲートを pending で初期化する。
  constructor(options: StartupRuntimeOptions<G>) {
    this.gates = options.gates;
    this.dependencies = options.dependencies ?? {};
    this.changeDebounceMs = options.changeDebounceMs ?? 175;
    this.changeMaxWaitMs =
      options.changeMaxWaitMs ?? Math.max(this.changeDebounceMs * 4, 1);
    for (const gate of this.gates) {
      this.ownStates.set(gate, pendingState());
    }
  }

  // 【補足】ゲートが確定するのを待つ Promise を返す。
  //  - 既に ready/degraded なら即座に解決、failed なら即座に reject。
  //  - pending なら Waiter を登録し、flushGateUpdates() で確定したときに解決される。
  //  - signal で中断されたら AbortError で reject し、Waiter を取り除く。
  //  - dispose 済みなら常に AbortError。
  when(gate: G, options: StartupWaitOptions = {}): Promise<StartupGateResult> {
    if (this.disposed) {
      return Promise.reject(makeAbortError());
    }
    const current = this.computeState(gate);
    if (current.status === 'ready') {
      return Promise.resolve({ status: 'ready' });
    }
    if (current.status === 'degraded') {
      return Promise.resolve({
        status: 'degraded',
        reasons: current.reasons,
      });
    }
    if (current.status === 'failed') {
      return Promise.reject(this.toGateFailure(gate, current.reasons));
    }

    if (options.signal?.aborted) {
      return Promise.reject(makeAbortError());
    }

    return new Promise<StartupGateResult>((resolve, reject) => {
      const waiter: Waiter<G> = {
        gate,
        reject,
        resolve,
        signal: options.signal,
      };
      if (options.signal) {
        waiter.abortListener = () => {
          this.waiters.delete(waiter);
          reject(makeAbortError());
        };
        options.signal.addEventListener('abort', waiter.abortListener, {
          once: true,
        });
      }
      this.waiters.add(waiter);
    });
  }

  // 【補足】ゲートが ready/degraded になったときのリスナーを登録し、解除関数を返す。
  // 既に確定済みなら、マイクロタスク（queueMicrotask: 現在の同期処理の直後に実行される）で結果を再生する。
  // 再生前に状態が変わっていたら（通知バージョンや通知キーが変化していたら）二重通知を避けるため再生しない。
  onReady(
    gate: G,
    listener: (result: StartupGateResult) => void,
  ): () => void {
    let listeners = this.readyListeners.get(gate);
    if (!listeners) {
      listeners = new Set();
      this.readyListeners.set(gate, listeners);
    }
    listeners.add(listener);

    const current = this.computeState(gate);
    if (current.status === 'ready' || current.status === 'degraded') {
      const replayVersion = this.gateNotificationVersions.get(gate) ?? 0;
      const replayKey = this.getNotificationKey(
        current.status === 'ready'
          ? { status: 'ready' }
          : { status: 'degraded', reasons: current.reasons },
      );
      queueMicrotask(() => {
        if (!listeners?.has(listener)) return;
        if ((this.gateNotificationVersions.get(gate) ?? 0) !== replayVersion) {
          return;
        }
        const latest = this.computeState(gate);
        if (latest.status !== 'ready' && latest.status !== 'degraded') {
          return;
        }
        const result: StartupGateResult =
          latest.status === 'ready'
            ? { status: 'ready' }
            : { status: 'degraded', reasons: latest.reasons };
        if (this.getNotificationKey(result) !== replayKey) {
          return;
        }
        listener(result);
      });
    }

    return () => {
      listeners?.delete(listener);
    };
  }

  // 【補足】変更イベントのリスナーを登録し、解除関数を返す。
  onChange(event: StartupChangeEvent, listener: () => void): () => void {
    let listeners = this.changeListeners.get(event);
    if (!listeners) {
      listeners = new Set();
      this.changeListeners.set(event, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
    };
  }

  // 【補足】同じ taskId のタスクは 1 回だけ実行し、2 回目以降は最初の Promise を返す（メモ化）。
  // `Promise.resolve().then(task)` とすることで、task が同期的に例外を投げても reject された Promise になる。
  runOnce<T>(
    taskId: StartupTaskId<T>,
    task: () => Promise<T> | T,
  ): Promise<T> {
    const existing = this.taskPromises.get(taskId) as Promise<T> | undefined;
    if (existing) {
      return existing;
    }

    const promise = Promise.resolve().then(task);
    this.taskPromises.set(taskId, promise);
    return promise;
  }

  // 【補足】ゲートが開くのを待ってから、taskId 単位で 1 回だけタスクを実行する。
  runOnceWhenReady<T>(
    gate: G,
    options: StartupTaskOptions<T>,
    task: (result: StartupGateResult) => Promise<T> | T,
  ): Promise<T> {
    return this.when(gate, options).then((result) =>
      this.runOnce(options.taskId, () => task(result)),
    );
  }

  emitChange(event: StartupChangeEvent): void {
    if (this.disposed) return;
    // Per-event debounce with a max wait. Bursty changes coalesce, but a
    // sustained stream still delivers periodic refreshes.
    // イベントごとに、最大待ち時間付きのデバウンスを行う。短時間に集中した変更はまとめられるが、
    // 変更が途切れず続く場合でも定期的に更新を届ける。
    // 【補足】例（既定値）: 175ms 以内に変更が続く限り trailing タイマーは延長されるが、最初の変更から
    // 700ms 経てば maxWait タイマーで強制的に通知される。
    const existing = this.changeTimers.get(event);
    if (existing) {
      clearTimeout(existing.trailing);
      existing.trailing = setTimeout(() => {
        this.flushChange(event);
      }, this.changeDebounceMs);
      return;
    }

    const timerState: ChangeTimerState = {
      trailing: setTimeout(() => {
        this.flushChange(event);
      }, this.changeDebounceMs),
      maxWait: setTimeout(() => {
        this.flushChange(event);
      }, this.changeMaxWaitMs),
    };
    this.changeTimers.set(event, timerState);
  }

  private flushChange(event: StartupChangeEvent): void {
    const timerState = this.changeTimers.get(event);
    if (!timerState) {
      return;
    }
    clearTimeout(timerState.trailing);
    clearTimeout(timerState.maxWait);
    this.changeTimers.delete(event);

    const listeners = this.changeListeners.get(event);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Readiness notifications must not break unrelated subscribers.
        // 通知処理が、無関係な購読者を巻き込んで壊してはならない（1 つのリスナーの例外を握りつぶす）。
      }
    }
  }

  // 【補足】ゲート自身を ready にし、待機者・リスナーへ反映する。markDegraded / markFailed も同様。
  markReady(gate: G): void {
    if (this.disposed) return;
    this.markSettled(gate);
    this.ownStates.set(gate, readyState());
    this.flushGateUpdates();
  }

  /** Records the first monotonic start offset for an observable startup gate. （観測対象の起動ゲートについて、最初の開始時刻（単調増加する時計による）を記録する） */
  markStarted(gate: G): void {
    if (this.disposed || this.startedElapsedMs.has(gate)) return;
    this.startedElapsedMs.set(gate, performance.now());
  }

  // 【補足】既に degraded なら理由を追記（重複は除く）、そうでなければ新しい理由で置き換える。
  markDegraded(
    gate: G,
    reasonOrReasons: StartupDegradation | StartupDegradation[],
  ): void {
    if (this.disposed) return;
    this.markSettled(gate);
    const reasons = Array.isArray(reasonOrReasons)
      ? reasonOrReasons
      : [reasonOrReasons];
    const current = this.ownStates.get(gate);
    const mergedReasons =
      current?.status === 'degraded'
        ? mergeDegradationReasons(current.reasons, reasons)
        : reasons;
    this.ownStates.set(gate, degradedState(mergedReasons));
    this.flushGateUpdates();
  }

  markFailed(
    gate: G,
    reasonOrReasons: StartupDegradation | StartupDegradation[],
  ): void {
    if (this.disposed) return;
    this.markSettled(gate);
    const reasons = Array.isArray(reasonOrReasons)
      ? reasonOrReasons
      : [reasonOrReasons];
    this.ownStates.set(gate, failedState(reasons));
    this.flushGateUpdates();
  }

  // 【補足】ゲートを pending に戻す（例: 設定の再読み込み）。通知バージョンを進めることで、
  // onReady の保留中の再生（replay）を無効にする。
  reset(gate: G): void {
    if (this.disposed) return;
    this.ownStates.set(gate, pendingState());
    this.startedElapsedMs.delete(gate);
    this.settledElapsedMs.delete(gate);
    this.notifiedGateStates.delete(gate);
    this.gateNotificationVersions.set(
      gate,
      (this.gateNotificationVersions.get(gate) ?? 0) + 1,
    );
    this.flushGateUpdates();
  }

  // 【補足】全ゲートの現在の状態（依存関係を考慮済み）をまとめて返す。
  snapshot(): StartupSnapshot<G> {
    const snapshot = {} as StartupSnapshot<G>;
    for (const gate of this.gates) {
      snapshot[gate] = this.computeState(gate);
    }
    return snapshot;
  }

  /**
   * Monotonic milliseconds from process time origin until this gate first
   * settled. Kept outside StartupGateState so readiness consumers do not start
   * depending on observability-only data.
   *
   * 日本語
   * プロセスの時刻原点からこのゲートが最初に確定するまでの単調増加ミリ秒。準備完了を使う側が
   * 観測専用のデータに依存し始めないよう、StartupGateState の外に置いている。
   */
  getSettledElapsedMs(gate: G): number | undefined {
    return this.settledElapsedMs.get(gate);
  }

  /** Monotonic milliseconds from process time origin until this gate started. （プロセスの時刻原点からこのゲートが開始するまでの単調増加ミリ秒） */
  getStartedElapsedMs(gate: G): number | undefined {
    return this.startedElapsedMs.get(gate);
  }

  // 【補足】待たずに「今使えるか」だけを知りたい場合用。degraded も使える扱い。
  ready(gate: G): boolean {
    const state = this.computeState(gate);
    return state.status === 'ready' || state.status === 'degraded';
  }

  private markSettled(gate: G): void {
    if (!this.settledElapsedMs.has(gate)) {
      this.settledElapsedMs.set(gate, performance.now());
    }
  }

  // 【補足】タイマーを止め、リスナーを全解除し、待機中の when() をすべて AbortError で reject する。
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.changeTimers.values()) {
      clearTimeout(timer.trailing);
      clearTimeout(timer.maxWait);
    }
    this.changeTimers.clear();
    this.readyListeners.clear();
    this.changeListeners.clear();
    this.notifiedGateStates.clear();
    this.gateNotificationVersions.clear();
    for (const waiter of this.waiters) {
      if (waiter.signal && waiter.abortListener) {
        waiter.signal.removeEventListener('abort', waiter.abortListener);
      }
      waiter.reject(makeAbortError());
    }
    this.waiters.clear();
  }

  // 【補足】依存関係を再帰的にたどってゲートの実効状態を計算する。規則:
  //  1. 自身が failed → failed
  //  2. 依存先に failed があれば failed、pending があれば pending
  //  3. 自身が pending → pending
  //  4. 依存先と自身の劣化理由を集め、1 つでもあれば degraded、なければ ready
  // seen は循環依存の検出用（同じゲートを再訪したら例外）。
  private computeState(gate: G, seen = new Set<G>()): StartupGateState {
    if (seen.has(gate)) {
      throw new Error(`Startup readiness dependency cycle at gate "${gate}"`);
    }
    seen.add(gate);
    try {
      const own = this.ownStates.get(gate) ?? pendingState();
      if (own.status === 'failed') {
        return own as StartupGateState;
      }

      const reasons: StartupDegradation[] = [];
      for (const dependency of this.dependencies[gate] ?? []) {
        const depState = this.computeState(dependency, seen);
        if (depState.status === 'failed') {
          return failedState(depState.reasons);
        }
        if (depState.status === 'pending') {
          return pendingState();
        }
        if (depState.status === 'degraded') {
          reasons.push(...depState.reasons);
        }
      }

      if (own.status === 'pending') {
        return pendingState();
      }
      reasons.push(...own.reasons);

      return reasons.length > 0 ? degradedState(reasons) : readyState();
    } finally {
      seen.delete(gate);
    }
  }

  // 【補足】状態変化を反映する。各ゲートについて:
  //  - failed なら、そのゲートの待機者を reject
  //  - ready/degraded なら、待機者を resolve し、前回と通知内容が異なる場合だけ onReady リスナーへ通知
  //    （依存関係により、あるゲートの変化が他のゲートにも波及するため全ゲートを見直す）
  private flushGateUpdates(): void {
    for (const gate of this.gates) {
      const state = this.computeState(gate);
      if (state.status === 'pending') continue;

      if (state.status === 'failed') {
        for (const waiter of [...this.waiters]) {
          if (waiter.gate !== gate) continue;
          this.removeWaiter(waiter);
          waiter.reject(this.toGateFailure(gate, state.reasons));
        }
        continue;
      }

      const result: StartupGateResult =
        state.status === 'ready'
          ? { status: 'ready' }
          : { status: 'degraded', reasons: state.reasons };

      for (const waiter of [...this.waiters]) {
        if (waiter.gate !== gate) continue;
        this.removeWaiter(waiter);
        waiter.resolve(result);
      }

      const notificationKey = this.getNotificationKey(result);
      if (this.notifiedGateStates.get(gate) === notificationKey) {
        continue;
      }

      this.notifiedGateStates.set(gate, notificationKey);
      this.gateNotificationVersions.set(
        gate,
        (this.gateNotificationVersions.get(gate) ?? 0) + 1,
      );
      const listeners = this.readyListeners.get(gate);
      if (listeners) {
        for (const listener of [...listeners]) {
          try {
            listener(result);
          } catch {
            // Keep readiness notification fan-out best-effort.
            // 準備完了通知の一斉配信（fan-out）はベストエフォートに留める（例外は無視）。
          }
        }
      }
    }
  }

  // 【補足】通知内容を文字列キーにする。同じキーなら同じ通知とみなし、重複通知を防ぐ。
  private getNotificationKey(result: StartupGateResult): string {
    if (result.status === 'ready') {
      return 'ready';
    }
    return `degraded:${result.reasons
      .map((reason) => `${reason.code}:${reason.message}`)
      .join('|')}`;
  }

  private removeWaiter(waiter: Waiter<G>): void {
    this.waiters.delete(waiter);
    if (waiter.signal && waiter.abortListener) {
      waiter.signal.removeEventListener('abort', waiter.abortListener);
    }
  }

  private toGateFailure(gate: G, reasons: StartupDegradation[]): Error {
    const details = reasons.map((reason) => reason.message).join('; ');
    return new Error(
      `Startup readiness gate "${gate}" failed${details ? `: ${details}` : ''}`,
    );
  }
}

// 【補足】Config 用のランタイムを作る。commands / memory / mcp-budget はいずれも base（基本設定の初期化）に依存する。
// 呼び出し元: config/config.ts。
export function createConfigStartupRuntime(): StartupRuntime<ConfigStartupGate> {
  return new StartupRuntime<ConfigStartupGate>({
    gates: CONFIG_STARTUP_GATES,
    dependencies: {
      commands: ['base'],
      memory: ['base'],
      'mcp-budget': ['base'],
    },
  });
}

// 【補足】TUI のセッション用ランタイム（SessionStart フックなどの完了を表す 'session-start' ゲートのみ）。
// 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx。
export function createSessionStartupRuntime(): StartupRuntime<SessionStartupGate> {
  return new StartupRuntime<SessionStartupGate>({
    gates: SESSION_STARTUP_GATES,
  });
}
