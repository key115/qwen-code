/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 音声セッション（/voice/stream の WebSocket）の同時実行数と、
// ワークスペースのランタイム停止（drain / dispose）との連携を管理する。
// - 音声セッションを開始するときに acquire() で「リース（lease: 使用権）」を取得し、
//   終了時に release() で返す。ランタイム停止時はリースの AbortSignal を発火して強制終了させる。
// - 呼び出し元: serve/server.ts、serve/run-qwen-serve.ts（生成・ドレイン連携）、
//   voice-ws.ts（リースの取得と解放）【推測】。
// - getWorkspaceActivity() の値は workspace-activity.ts の voiceSessions として集計される【推測】。
import type { WorkspaceRuntime } from '../workspace-registry.js';

// 【補足】デーモン全体（全ワークスペース合計）での同時音声セッション上限。
export const MAX_CONCURRENT_VOICE_SESSIONS = 8;
// 【補足】disposeRuntime() がリースの解放を待つ最大時間（ミリ秒）。`5_000` の `_` は数値区切り。
const DISPOSE_WAIT_MS = 5_000;

// 【補足】リースが中断された理由を表すエラー。AbortController.abort(reason) の reason として渡され、
// voice-ws.ts 側で kind を見てクライアントへの終了理由を決める【推測】。
// `readonly kind` のようにコンストラクター引数に修飾子を付けると、同名のフィールドが自動で
// 宣言・代入される（TypeScript の parameter properties。Java にはない省略記法）。
export class VoiceLeaseAbortError extends Error {
  constructor(
    readonly kind:
      | 'daemon_shutdown'
      | 'workspace_removed'
      | 'trust_reconfigured',
    message: string,
  ) {
    super(message);
    this.name = 'VoiceLeaseAbortError';
  }
}

// 【補足】呼び出し側に公開するリースの最小インターフェース。signal が中断されたら
// 音声セッションを閉じ、終了時は必ず release() を呼ぶ（複数回呼んでも安全）。
export interface VoiceAdmissionLease {
  readonly signal: AbortSignal;
  release(): void;
}

// 【補足】acquire() の結果を表す判別共用体（discriminated union）。kind の値で分岐でき、
// TypeScript は分岐内で型を自動的に絞り込む（Java の sealed interface + パターンマッチに近い）。
// 拒否理由: 'draining' = ワークスペース停止中、'capacity' = 同時実行数の上限到達。
export type VoiceAdmissionResult =
  | { readonly kind: 'admitted'; readonly lease: VoiceAdmissionLease }
  | { readonly kind: 'rejected'; readonly reason: 'draining' | 'capacity' };

// 【補足】ワークスペースランタイムごとの音声状態。
// - draining: 停止処理中（新規受付を拒否）
// - completed: 停止が確定（以後キャンセル不可、リースが 0 になったら状態を破棄）
// - leases: 現在有効なリース
// - idleWaiters: 「リースが 0 になったら」通知してほしい待機者（disposeRuntime が使う）
interface RuntimeVoiceState {
  draining: boolean;
  completed: boolean;
  leases: Set<Lease>;
  idleWaiters: Set<() => void>;
}

// 【補足】リースの実装。released フラグで release() を冪等（何度呼んでも 1 回分の効果）にする。
class Lease implements VoiceAdmissionLease {
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private released = false;

  constructor(private readonly onRelease: (lease: Lease) => void) {}

  release(): void {
    if (this.released) return;
    this.released = true;
    this.onRelease(this);
  }

  abort(reason: Error): void {
    if (!this.signal.aborted) this.controller.abort(reason);
  }
}

// 【補足】デーモンに 1 つ存在するコーディネーター。
// - states: ランタイム → 音声状態
// - disposed: 破棄済みランタイム。WeakSet なのでランタイムが GC されれば自動的に消える
//   （Java の WeakHashMap のキー集合に近い）。破棄後に acquire() されても必ず拒否するため。
// - active: 全ランタイム合計の有効リース数（上限チェック用）
export class WorkspaceVoiceCoordinator {
  private readonly states = new Map<WorkspaceRuntime, RuntimeVoiceState>();
  private readonly disposed = new WeakSet<WorkspaceRuntime>();
  private active = 0;

  // 【補足】音声セッションの受付。破棄済み/停止中なら 'draining'、上限なら 'capacity' で拒否。
  acquire(runtime: WorkspaceRuntime): VoiceAdmissionResult {
    if (this.disposed.has(runtime)) {
      return { kind: 'rejected', reason: 'draining' };
    }
    const state = this.stateFor(runtime);
    if (state.draining) return { kind: 'rejected', reason: 'draining' };
    if (this.active >= MAX_CONCURRENT_VOICE_SESSIONS) {
      return { kind: 'rejected', reason: 'capacity' };
    }

    const lease = new Lease((current) => this.release(runtime, current));
    state.leases.add(lease);
    this.active++;
    return { kind: 'admitted', lease };
  }

  // 【補足】ワークスペース削除の準備段階。新規受付だけを止め、既存セッションは続行させる。
  // 削除が取り消されたら cancelWorkspaceDrain()、確定したら completeWorkspaceDrain() が呼ばれる。
  beginWorkspaceDrain(runtime: WorkspaceRuntime): void {
    this.stateFor(runtime).draining = true;
  }

  cancelWorkspaceDrain(runtime: WorkspaceRuntime): void {
    const state = this.states.get(runtime);
    if (!state || state.completed) return;
    state.draining = false;
    if (state.leases.size === 0) this.states.delete(runtime);
  }

  // 【補足】削除確定。残っているリースをすべて 'workspace_removed' で中断する。
  // 解放を待たない点が disposeRuntime() との違い。
  completeWorkspaceDrain(runtime: WorkspaceRuntime): void {
    this.disposed.add(runtime);
    const state = this.states.get(runtime);
    if (!state) return;
    state.draining = true;
    state.completed = true;
    const abortReason = new VoiceLeaseAbortError(
      'workspace_removed',
      'Workspace drain completed',
    );
    for (const lease of state.leases) lease.abort(abortReason);
    this.deleteIfIdle(runtime, state);
  }

  getWorkspaceActivity(runtime: WorkspaceRuntime): number {
    return this.states.get(runtime)?.leases.size ?? 0;
  }

  // 【補足】ランタイム破棄（デーモン終了・ワークスペース削除・信頼設定の再構成）時に呼ぶ。
  // 1. 以後の受付を拒否し、全リースを理由付きで中断する。
  // 2. リースが無ければ即終了。あれば「全リース解放」と「5 秒タイムアウト」の早い方まで待つ
  //    （Promise.race）。音声セッション側の後始末が終わるのを待つため。
  // 3. タイムアウトでリースが残っていれば stderr に警告を出す（処理は続行）。
  // timeout.unref?.() は、タイマーが Node.js の終了を妨げないようにする（?. は存在すれば呼ぶ）。
  async disposeRuntime(
    runtime: WorkspaceRuntime,
    reason: 'daemon_shutdown' | 'workspace_removed' | 'trust_reconfigured',
  ): Promise<void> {
    this.disposed.add(runtime);
    const state = this.states.get(runtime);
    if (!state) return;
    state.draining = true;
    state.completed = true;
    const abortReason = new VoiceLeaseAbortError(
      reason,
      reason === 'daemon_shutdown'
        ? 'Daemon is shutting down'
        : reason === 'workspace_removed'
          ? 'Workspace runtime was removed'
          : 'Workspace trust was reconfigured',
    );
    for (const lease of state.leases) lease.abort(abortReason);
    if (state.leases.size === 0) {
      this.deleteIfIdle(runtime, state);
      return;
    }
    let resolveIdle: (() => void) | undefined;
    const idle = new Promise<void>((resolve) => {
      resolveIdle = resolve;
      state.idleWaiters.add(resolve);
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      await Promise.race([
        idle,
        new Promise<void>((resolve) => {
          timeout = setTimeout(() => {
            timedOut = true;
            resolve();
          }, DISPOSE_WAIT_MS);
          timeout.unref?.();
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
      if (resolveIdle) state.idleWaiters.delete(resolveIdle);
    }
    if (timedOut && state.leases.size > 0) {
      process.stderr.write(
        `qwen serve: Voice runtime disposal timed out with ${state.leases.size} active lease(s).\n`,
      );
    }
  }

  private stateFor(runtime: WorkspaceRuntime): RuntimeVoiceState {
    let state = this.states.get(runtime);
    if (!state) {
      state = {
        draining: false,
        completed: false,
        leases: new Set(),
        idleWaiters: new Set(),
      };
      this.states.set(runtime, state);
    }
    return state;
  }

  // 【補足】Lease.release() から呼ばれる。件数を減らし、0 件になったら待機者を起こす。
  // 停止確定（completed）でなければ状態は残す（deleteIfIdle は completed のときだけ削除）。
  private release(runtime: WorkspaceRuntime, lease: Lease): void {
    const state = this.states.get(runtime);
    if (!state || !state.leases.delete(lease)) return;
    this.active--;
    if (state.leases.size === 0) {
      for (const resolve of state.idleWaiters) resolve();
      state.idleWaiters.clear();
    }
    this.deleteIfIdle(runtime, state);
  }

  private deleteIfIdle(
    runtime: WorkspaceRuntime,
    state: RuntimeVoiceState,
  ): void {
    if (state.completed && state.leases.size === 0) this.states.delete(runtime);
  }
}
