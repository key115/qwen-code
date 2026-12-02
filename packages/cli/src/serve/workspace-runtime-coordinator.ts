/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SERVE_CONTROL_EXT_METHODS,
  STATUS_SCHEMA_VERSION,
  type ServeWorkspaceRuntimeCapabilityStatus,
  type ServeWorkspaceRuntimeStatus,
  type ServeWorkspaceSkillsRefreshResult,
} from '@qwen-code/acp-bridge/status';
import type {
  AcpSessionBridge,
  BridgeWorkspaceRuntimeLifecycleSnapshot,
} from './acp-session-bridge.js';
import {
  AcpChildCapacityExceededError,
  WorkspaceDrainingError,
} from './acp-session-bridge.js';
import type { WorkspaceRuntime } from './workspace-registry.js';

// 【補足】このファイルの役割: 1 つのワークスペースランタイムについて、ACP 子プロセス（エージェント本体）の
// 起動確認（ensure）と、Skills・MCP の準備状態（not_started / starting / ready / stale / error）を管理する調整役。
// - ensure(): ランタイムを起動（preheat）し、Skills と MCP の準備完了を待って状態を返す。
// - reconcile*Configuration(): 設定変更時に Skills / MCP を再読み込みする（ランタイム停止中は保留して後で再開）。
// - runMcpRuntimeMutation(): MCP サーバー追加・削除などの変更を直列に実行し、その後 MCP 準備をやり直す。
// - beginDrain / beginStop / dispose: 削除・停止中は新規作業を受け付けない（WorkspaceDrainingError）。
// 状態は「revision（設定変更のたびに増える番号）」と「runtimeEpoch（子プロセスが再起動するたびに変わる番号）」で
// 世代管理し、古い revision・epoch の処理結果で現在の状態を上書きしないようにしている。
// 主な利用箇所: serve/routes/workspace-runtime*.ts、routes/workspace-skills.ts、routes/workspace-mcp-config.ts、
// routes/workspace-management.ts、serve/workspace-activity.ts、serve/run-qwen-serve.ts。
// インスタンスは getWorkspaceRuntimeCoordinator() で WorkspaceRuntime.runtimeCoordinator に遅延生成・キャッシュされる。

// 【補足】主要な定数: ensure の既定タイムアウト 60 秒、preheat 時のキープアライブ 10 分、
// MCP 準備（サーバー探索完了待ち）の上限 2 分、MCP 状態のポーリング間隔 250ms。
const DEFAULT_ENSURE_TIMEOUT_MS = 60_000;
export const ENSURE_KEEP_ALIVE_MS = 10 * 60_000;
const MCP_PREPARE_TIMEOUT_MS = 2 * 60_000;
const MCP_POLL_INTERVAL_MS = 250;

// 【補足】ensure() のオプション。timeoutMs: 待ち時間上限 / keepAliveMs: preheat 時に子プロセスを保持する時間。
export type EnsureOptions = {
  timeoutMs?: number;
  keepAliveMs?: number;
  /**
   * Skip keep-alive preheat when the runtime is already live.
   * Object-form `ensure({})` defaults this to true unless `keepAliveMs` is
   * set. Numeric `ensure()` / `ensure(timeoutMs)` never skip. Daemon boot
   * after ACP warm-up must pass `keepAliveMs` so the default
   * `channelIdleTimeoutMs=0` policy does not reap the child before MCP
   * prepare finishes.
   *
   * 日本語
   * ランタイムが既に稼働中なら、キープアライブの preheat（事前起動）を省略する。
   * オブジェクト形式の `ensure({})` では、`keepAliveMs` を指定しない限り既定で true。
   * 数値形式の `ensure()` / `ensure(timeoutMs)` は決して省略しない。ACP のウォームアップ後の
   * デーモン起動処理では `keepAliveMs` を渡さなければならない。そうしないと既定の
   * `channelIdleTimeoutMs=0` ポリシーにより、MCP の準備が終わる前に子プロセスが回収されてしまう。
   */
  skipKeepAlivePreheat?: boolean;
};

// 【補足】ライフサイクルスナップショット取得メソッドを必ず持つブリッジの型（交差型 & で必須化）。
// supportsWorkspaceRuntimeLifecycle() の型ガードでこの型に絞り込む。
type LifecycleAcpSessionBridge = AcpSessionBridge & {
  getWorkspaceRuntimeLifecycleSnapshot(): BridgeWorkspaceRuntimeLifecycleSnapshot;
};

// 【補足】タイムアウト時に「まだ起動中」を表す例外。serve/server/error-response.ts で
// 503（code: 'runtime_still_starting'、Retry-After: 5）に変換される。
export class WorkspaceRuntimeStillStartingError extends Error {
  constructor() {
    super('Workspace runtime is still starting');
    this.name = 'WorkspaceRuntimeStillStartingError';
  }
}

// 【補足】ランタイムの初期化に失敗したことを表す例外。元の例外は cause に保持する（ES2022 の Error cause）。
export class WorkspaceRuntimeInitializationError extends Error {
  constructor(cause: unknown) {
    super('Workspace runtime failed to initialize', { cause });
    this.name = 'WorkspaceRuntimeInitializationError';
  }
}

// 【補足】Promise にタイムアウトを付ける。Promise.race で「本処理」と「timeoutMs 後に reject するタイマー」を競わせる。
// 本処理自体はキャンセルされない（JS の Promise は中断できない）点に注意。timer.unref() で、このタイマーだけが
// 残っていてもプロセス終了を妨げないようにし、finally でタイマーを必ず解除する。
function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    operation,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new WorkspaceRuntimeStillStartingError()),
        timeoutMs,
      );
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// 【補足】型ガード関数（戻り値型 `bridge is ...`）。true を返した分岐では TypeScript が bridge を
// LifecycleAcpSessionBridge 型として扱う（Java の instanceof 後のキャストを関数化したようなもの）。
export function supportsWorkspaceRuntimeLifecycle(
  bridge: AcpSessionBridge,
): bridge is LifecycleAcpSessionBridge {
  return typeof bridge.getWorkspaceRuntimeLifecycleSnapshot === 'function';
}

// 【補足】フィールドの役割:
// - disposed / draining / stopping: 受付停止フラグ。stopping は beginStop() ごとの一意トークン（Symbol）。
// - activeManagementOperations: 実行中の管理操作数（runManagementOperation）。
// - skillsRevision / mcpRevision: 準備要求の世代番号。mcpConfigRevision は MCP 設定変更の世代番号。
// - skillsUserSettingsRequested / Applied: ユーザー設定込みのリフレッシュ要求数と適用済み数。
// - *Status: クライアントへ返す準備状態。*ReconcileDeferred: 受付停止中に保留された再調整があるか。
// - skillsRefreshRetryRevision / FailedRevision: リフレッシュの再試行・失敗を記録した revision。
// - skillsTail / mcpPhysicalTail: Skills / MCP それぞれの直列実行キュー（Promise チェーン）。*QueuedWork はその件数。
export class WorkspaceRuntimeCoordinator {
  private disposed = false;

  private draining = false;
  private stopping: symbol | undefined;

  // 【補足】新規作業の受付を一時停止中か（ドレイン中または停止処理中）。
  private get admissionPaused(): boolean {
    return this.draining || this.stopping !== undefined;
  }

  // 【補足】管理系の作業（管理操作・Skills/MCP キュー）が残っているか。ランタイム停止前の確認に使われる。
  hasManagementWork(): boolean {
    return (
      this.activeManagementOperations > 0 ||
      this.skillsQueuedWork > 0 ||
      this.mcpQueuedWork > 0
    );
  }

  // 【補足】ランタイム停止処理の開始（routes/workspace-runtime-stop.ts から）。受付を止め、
  // 停止を取り消すための関数を返す。その関数は、自分のトークンがまだ有効で、破棄・ドレイン中でなければ
  // 受付を再開し、保留していた再調整を実行して true を返す。
  beginStop(): () => boolean {
    this.assertAcceptingWork();
    const token = Symbol('workspace-stop');
    this.stopping = token;
    return () => {
      if (this.stopping !== token) return false;
      this.stopping = undefined;
      if (this.disposed || this.draining) return false;
      this.resumeDeferredWork();
      return true;
    };
  }

  private activeManagementOperations = 0;

  private skillsRevision = 0;

  private skillsUserSettingsRequested = 0;

  private skillsUserSettingsApplied = 0;

  private mcpRevision = 0;

  private mcpConfigRevision = 0;

  private skillsStatus: ServeWorkspaceRuntimeCapabilityStatus = {
    state: 'not_started',
    revision: 0,
  };

  private mcpStatus: ServeWorkspaceRuntimeCapabilityStatus = {
    state: 'not_started',
    revision: 0,
  };

  private skillsReconcileDeferred = false;

  private skillsRefreshRetryRevision: number | undefined;

  private skillsRefreshFailedRevision: number | undefined;

  private skillsTail: Promise<void> = Promise.resolve();

  private skillsQueuedWork = 0;

  private mcpReconcileDeferred = false;

  private mcpPhysicalTail: Promise<void> = Promise.resolve();

  private mcpQueuedWork = 0;

  constructor(
    private readonly runtime: WorkspaceRuntime,
    private readonly bridge: LifecycleAcpSessionBridge,
  ) {}

  /**
   * MCP, Skills and workspace commands run on the workspace-control channel
   * (Legacy on a paired Bridge), so another live engine neither makes this
   * runtime live nor restamps its epoch. Activity stays aggregate.
   *
   * 日本語
   * MCP・Skills・ワークスペースコマンドはワークスペース制御チャネル（ペアの Bridge では Legacy）上で動くため、
   * 別の稼働中エンジンがあってもこのランタイムが稼働中にはならず、エポックも振り直されない。
   * アクティビティ（activeWork）は全体の集計のまま扱う。
   * 【補足】つまり workspaceControl が 'live' 以外なら、state をその値にし runtimeLive を false に置き換える。
   */
  private lifecycle(): BridgeWorkspaceRuntimeLifecycleSnapshot {
    const snapshot = this.bridge.getWorkspaceRuntimeLifecycleSnapshot();
    const control = snapshot.workspaceControl;
    return control === undefined || control === 'live'
      ? snapshot
      : { ...snapshot, state: control, runtimeLive: false };
  }

  // 【補足】ワークスペース削除のためのドレイン開始（新規作業の受付停止）。
  beginDrain(): void {
    this.draining = true;
  }

  // 【補足】ドレイン取り消し。受付が再開できる状態なら保留していた再調整を再開する。
  cancelDrain(): void {
    if (this.disposed) return;
    this.draining = false;
    if (!this.admissionPaused) this.resumeDeferredWork();
  }

  private resumeDeferredWork(): void {
    if (this.skillsReconcileDeferred) {
      this.skillsReconcileDeferred = false;
      this.scheduleSkillsReconciliation();
    }
    if (this.mcpReconcileDeferred) {
      this.mcpReconcileDeferred = false;
      this.scheduleMcpReconciliation();
    }
  }

  // 【補足】管理作業に加えて、子プロセス側のアクティビティ（実行中のプロンプト等）も含めて作業中かを返す。
  hasActiveWork(): boolean {
    return (
      this.activeManagementOperations > 0 ||
      this.skillsQueuedWork > 0 ||
      this.mcpQueuedWork > 0 ||
      this.lifecycle().activeWork
    );
  }

  dispose(): void {
    this.disposed = true;
    this.draining = true;
  }

  // 【補足】現在の状態をクライアント向けの形式で返す。記録した Skills/MCP の状態が別の runtimeEpoch のもの、
  // またはランタイムが停止している場合は 'stale'（古い）に置き換えて返す。
  // `'stale' as const` はリテラル型として扱わせるための const アサーション（string に広がるのを防ぐ）。
  status(): ServeWorkspaceRuntimeStatus {
    const snapshot = this.lifecycle();
    const skillsStatus =
      this.skillsStatus.runtimeEpoch !== undefined &&
      (!snapshot.runtimeLive ||
        this.skillsStatus.runtimeEpoch !== snapshot.runtimeEpoch)
        ? {
            state: 'stale' as const,
            revision: this.skillsStatus.revision,
            runtimeEpoch: this.skillsStatus.runtimeEpoch,
          }
        : this.skillsStatus;
    const mcpStatus =
      this.mcpStatus.runtimeEpoch !== undefined &&
      (!snapshot.runtimeLive ||
        this.mcpStatus.runtimeEpoch !== snapshot.runtimeEpoch)
        ? {
            state: 'stale' as const,
            revision: this.mcpStatus.revision,
            runtimeEpoch: this.mcpStatus.runtimeEpoch,
          }
        : this.mcpStatus;
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd: this.runtime.workspaceCwd,
      state: snapshot.state,
      runtimeLive: snapshot.runtimeLive,
      runtimeEpoch: snapshot.runtimeEpoch,
      capabilities: { mcp: mcpStatus, skills: skillsStatus },
    };
  }

  /**
   * `ensure(timeoutMs)` always keep-alive preheats. `ensure({ ... })` skips
   * that preheat on a live runtime unless `skipKeepAlivePreheat` is false or
   * `keepAliveMs` is set. Boot discovery must pass `keepAliveMs` so the
   * already-warm child stays held through `initializeWorkspaceMcp`.
   *
   * 日本語
   * `ensure(timeoutMs)` は常にキープアライブの preheat を行う。`ensure({ ... })` は、`skipKeepAlivePreheat` が
   * false でも `keepAliveMs` 指定でもない限り、稼働中のランタイムでは preheat を省略する。起動時の探索処理では
   * `keepAliveMs` を渡さなければならず、そうすることで既に温まった子プロセスが `initializeWorkspaceMcp` の間も保持される。
   *
   * 【補足】処理の流れ:
   * 1. 必要なら preheat（子プロセス起動）をタイムアウト付きで待つ。失敗は InitializationError に包む
   *    （StillStarting と子プロセス数上限超過はそのまま投げる）。
   * 2. ランタイムが稼働中でなければ初期化エラー。Skills と MCP が現エポックで ready なら即返す。
   * 3. そうでなければ Skills / MCP の準備をそれぞれのキューで開始し、残り時間だけ待つ。
   *    時間切れ（StillStarting）は例外にせず、その時点の状態を返す（準備は裏で継続し、エラーは状態に記録される）。
   */
  async ensure(
    timeoutMsOrOptions: number | EnsureOptions = DEFAULT_ENSURE_TIMEOUT_MS,
  ): Promise<ServeWorkspaceRuntimeStatus> {
    const options =
      typeof timeoutMsOrOptions === 'number'
        ? { timeoutMs: timeoutMsOrOptions }
        : timeoutMsOrOptions;
    const timeoutMs = options.timeoutMs ?? DEFAULT_ENSURE_TIMEOUT_MS;
    this.assertAcceptingWork();
    const deadline = Date.now() + timeoutMs;
    const snapshot = this.lifecycle();
    const skipKeepAlivePreheat =
      snapshot.runtimeLive &&
      options.keepAliveMs === undefined &&
      (options.skipKeepAlivePreheat ?? typeof timeoutMsOrOptions !== 'number');
    if (!skipKeepAlivePreheat) {
      try {
        await withTimeout(
          this.bridge.preheat({
            keepAliveMs: options.keepAliveMs ?? ENSURE_KEEP_ALIVE_MS,
          }),
          timeoutMs,
        );
      } catch (error) {
        this.assertAcceptingWork(error);
        if (
          error instanceof WorkspaceRuntimeStillStartingError ||
          error instanceof AcpChildCapacityExceededError
        )
          throw error;
        throw new WorkspaceRuntimeInitializationError(error);
      }
    }
    this.assertAcceptingWork();
    const status = this.status();
    if (!status.runtimeLive) {
      throw new WorkspaceRuntimeInitializationError(
        new Error(
          skipKeepAlivePreheat
            ? 'Runtime is not live after skipping keep-alive preheat'
            : 'ACP preheat completed without a live runtime',
        ),
      );
    }
    const skillsReady =
      status.capabilities?.skills?.state === 'ready' &&
      status.capabilities.skills.runtimeEpoch === status.runtimeEpoch;
    const mcpReady =
      status.capabilities?.mcp?.state === 'ready' &&
      status.capabilities.mcp.runtimeEpoch === status.runtimeEpoch;
    if (skillsReady && mcpReady) {
      return status;
    }
    const skillsRevision = this.skillsRevision;
    const mcpRevision = this.mcpRevision;
    const skillsPrep = skillsReady ? Promise.resolve() : this.prepareSkills();
    void skillsPrep.catch((error: unknown) => {
      this.recordSkillsError(skillsRevision, status.runtimeEpoch, error);
    });
    const mcpPrep = mcpReady ? Promise.resolve() : this.prepareMcp();
    void mcpPrep.catch((error: unknown) => {
      this.recordMcpError(mcpRevision, status.runtimeEpoch, error);
    });
    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) {
      try {
        await withTimeout(Promise.all([skillsPrep, mcpPrep]), remainingMs);
      } catch (error) {
        this.assertAcceptingWork(error);
        if (!(error instanceof WorkspaceRuntimeStillStartingError)) {
          throw new WorkspaceRuntimeInitializationError(error);
        }
      }
    }
    const finalStatus = this.status();
    if (!finalStatus.runtimeLive) {
      throw new WorkspaceRuntimeInitializationError(
        new Error('Workspace runtime stopped during Skills/MCP preparation'),
      );
    }
    return finalStatus;
  }

  // 【補足】管理操作を実行し、実行中はカウンターを増やしておく（hasManagementWork で検出できるように）。
  async runManagementOperation<T>(run: () => Promise<T>): Promise<T> {
    this.assertAcceptingWork();
    this.activeManagementOperations += 1;
    try {
      return await run();
    } finally {
      this.activeManagementOperations -= 1;
    }
  }

  // 【補足】Skills の設定変更を反映する（routes/workspace-skills.ts から）。revision を進めて再調整を予約する。
  // userSettings: true ならユーザー設定（~/.qwen 側）も含めてリフレッシュする。
  // 戻り値 'deferred' は「ランタイム停止中・受付停止中のため保留」、'reconciling' は「開始した」。
  reconcileSkillsConfiguration(
    options: { userSettings?: boolean } = {},
  ): 'deferred' | 'reconciling' {
    if (options.userSettings) this.skillsUserSettingsRequested += 1;
    this.skillsRevision += 1;
    this.skillsRefreshRetryRevision = undefined;
    this.skillsRefreshFailedRevision = undefined;
    return this.scheduleSkillsReconciliation();
  }

  // 【補足】Skills の再調整を実際にキューへ積む。
  // - リフレッシュ不可（停止中）・受付停止中・破棄済みなら状態を not_started/stale にして 'deferred'。
  //   受付停止が原因なら skillsReconcileDeferred を立て、再開時（resumeDeferredWork）に再実行する。
  //   起動中（starting）なら次回の準備でリフレッシュを再試行するよう記録する。
  // - それ以外は Skills キューで「ブリッジ経由のリフレッシュ → 準備（状態確認）」を実行し、途中で revision が
  //   進んでいれば古い処理として中断する。
  // `||=` は「左辺が falsy のときだけ代入」する論理代入演算子。
  private scheduleSkillsReconciliation(): 'deferred' | 'reconciling' {
    const snapshot = this.lifecycle();
    const pendingUserSettings =
      this.skillsUserSettingsRequested > this.skillsUserSettingsApplied;
    const canRefresh =
      snapshot.runtimeLive ||
      (pendingUserSettings &&
        this.bridge.getWorkspaceRuntimeLifecycleSnapshot().runtimeLive);
    if (!canRefresh || this.admissionPaused || this.disposed) {
      this.skillsReconcileDeferred ||= canRefresh && this.admissionPaused;
      if (snapshot.state === 'starting') {
        this.skillsRefreshRetryRevision = this.skillsRevision;
      }
      this.skillsStatus = {
        state:
          this.skillsStatus.runtimeEpoch === undefined
            ? 'not_started'
            : 'stale',
        revision: this.skillsRevision,
        ...(this.skillsStatus.runtimeEpoch === undefined
          ? {}
          : { runtimeEpoch: this.skillsStatus.runtimeEpoch }),
      };
      return 'deferred';
    }
    const revision = this.skillsRevision;
    this.skillsStatus = {
      state: 'starting',
      revision,
      runtimeEpoch: snapshot.runtimeEpoch,
    };
    void this.queueSkillsWork(async () => {
      if (revision !== this.skillsRevision) return;
      await this.refreshSkillsRevision(revision);
      if (revision !== this.skillsRevision) return;
      if (pendingUserSettings && !this.lifecycle().runtimeLive) {
        this.skillsStatus = {
          state: 'stale',
          revision,
          runtimeEpoch: snapshot.runtimeEpoch,
        };
        return;
      }
      await this.prepareSkillsRevision(revision);
    }).catch((error: unknown) => {
      if (this.admissionPaused && !this.disposed)
        this.skillsReconcileDeferred = true;
      if (
        !this.admissionPaused &&
        !this.disposed &&
        revision === this.skillsRevision
      ) {
        this.skillsRefreshRetryRevision = revision;
      }
      this.recordSkillsError(revision, snapshot.runtimeEpoch, error);
    });
    return 'reconciling';
  }

  // 【補足】MCP 設定変更を反映する（routes/workspace-mcp-config.ts から）。
  reconcileMcpConfiguration(): 'deferred' | 'reconciling' {
    this.mcpRevision += 1;
    this.mcpConfigRevision += 1;
    return this.scheduleMcpReconciliation();
  }

  // 【補足】MCP の再調整をキューへ積む。停止中・受付停止中は保留。実行時は MCP の再読み込み
  // （reloadWorkspaceMcp）の後、サーバー探索完了まで待つ（prepareMcpRevision）。
  // 待機中に新しい設定変更があれば（configRevision 不一致）古い再読み込みは行わない。
  private scheduleMcpReconciliation(): 'deferred' | 'reconciling' {
    const snapshot = this.lifecycle();
    if (!snapshot.runtimeLive || this.admissionPaused || this.disposed) {
      this.mcpReconcileDeferred ||=
        snapshot.runtimeLive && this.admissionPaused;
      this.mcpStatus = {
        state:
          this.mcpStatus.runtimeEpoch === undefined ? 'not_started' : 'stale',
        revision: this.mcpRevision,
        ...(this.mcpStatus.runtimeEpoch === undefined
          ? {}
          : { runtimeEpoch: this.mcpStatus.runtimeEpoch }),
      };
      return 'deferred';
    }
    this.mcpStatus = {
      state: 'starting',
      revision: this.mcpRevision,
      runtimeEpoch: snapshot.runtimeEpoch,
    };
    const revision = this.mcpRevision;
    const configRevision = this.mcpConfigRevision;
    void this.queueMcpWork(async () => {
      if (configRevision !== this.mcpConfigRevision) return;
      await this.bridge.reloadWorkspaceMcp();
      await this.prepareMcpRevision(revision);
    }).catch((error: unknown) => {
      if (this.admissionPaused && !this.disposed)
        this.mcpReconcileDeferred = true;
      this.recordMcpError(revision, snapshot.runtimeEpoch, error);
    });
    return 'reconciling';
  }

  // 【補足】ensure() から呼ばれる Skills 準備。既に ready、または同じ revision で失敗済みなら何もしない。
  // 再試行指示やユーザー設定の反映待ちがあれば先にリフレッシュし、その後状態確認で ready にする。
  private prepareSkills(): Promise<void> {
    const revision = this.skillsRevision;
    return this.queueSkillsWork(async () => {
      const status = this.status();
      if (
        status.capabilities?.skills?.state === 'ready' &&
        status.capabilities.skills.runtimeEpoch === status.runtimeEpoch
      ) {
        return;
      }
      if (
        status.capabilities?.skills?.state === 'error' &&
        status.capabilities.skills.revision === revision &&
        status.capabilities.skills.runtimeEpoch === status.runtimeEpoch &&
        this.skillsRefreshFailedRevision === revision
      ) {
        return;
      }
      if (
        this.skillsRefreshRetryRevision === revision ||
        this.skillsUserSettingsRequested > this.skillsUserSettingsApplied
      ) {
        try {
          await this.refreshSkillsRevision(revision);
        } catch (error) {
          if (this.skillsRefreshRetryRevision === revision) {
            this.skillsRefreshRetryRevision = undefined;
          }
          this.skillsRefreshFailedRevision = revision;
          const snapshot = this.lifecycle();
          this.recordSkillsError(revision, snapshot.runtimeEpoch, error);
          return;
        }
      }
      await this.prepareSkillsRevision(revision);
    });
  }

  // 【補足】ブリッジにワークスペースコマンド（workspaceSkillsRefresh）を送り、子プロセス側で Skills を再読み込みさせる。
  // 設定の読み込み失敗やセッション側の反映失敗があればエラー。成功し、開始時点でランタイムが稼働中だった場合のみ
  // ユーザー設定の適用済みカウンターを進める（稼働していなかったら次回起動時に改めて反映が必要なため【推測】）。
  private async refreshSkillsRevision(revision: number): Promise<void> {
    const controlWasLive = this.lifecycle().runtimeLive;
    const userSettingsRequest = this.skillsUserSettingsRequested;
    const includeUserSettings =
      userSettingsRequest > this.skillsUserSettingsApplied;
    const result =
      await this.bridge.invokeWorkspaceCommand<ServeWorkspaceSkillsRefreshResult>(
        SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
        {
          cwd: this.runtime.workspaceCwd,
          reason: 'all',
          ...(includeUserSettings ? { includeUserSettings: true } : {}),
        },
      );
    if (
      (result.configsFailed ?? 0) > 0 ||
      (includeUserSettings && (result.sessionsFailed ?? 0) > 0)
    ) {
      throw new Error('Skills runtime refresh failed');
    }
    if (includeUserSettings && controlWasLive) {
      this.skillsUserSettingsApplied = Math.max(
        this.skillsUserSettingsApplied,
        userSettingsRequest,
      );
    }
    if (revision === this.skillsRefreshRetryRevision) {
      this.skillsRefreshRetryRevision = undefined;
    }
  }

  // 【補足】MCP サーバー構成を変更する操作（run）を MCP キュー上で直列に実行する（routes/workspace-runtime-mcp.ts から）。
  // 1. revision を進め、状態を starting（または not_started）にする。
  // 2. キュー上でランタイムが停止中なら preheat して起動する。
  // 3. run() を実行。失敗したら MCP 準備を別途キューに積んで状態を立て直し、例外はそのまま再スローする。
  // 4. 成功したら MCP 準備（探索完了待ち）を行って結果を返す。
  // キューに入る前に失敗した（started=false、受付停止など）場合もエラーを状態に記録する。
  async runMcpRuntimeMutation<T>(run: () => Promise<T>): Promise<T> {
    this.assertAcceptingWork();
    const revision = ++this.mcpRevision;
    const initial = this.lifecycle();
    this.mcpStatus = {
      state: initial.runtimeLive ? 'starting' : 'not_started',
      revision,
      ...(initial.runtimeLive ? { runtimeEpoch: initial.runtimeEpoch } : {}),
    };
    let started = false;
    const operation = this.queueMcpWork(async () => {
      started = true;
      let snapshot = this.lifecycle();
      let mutationRejected = false;
      try {
        if (!snapshot.runtimeLive) {
          try {
            await this.bridge.preheat({ keepAliveMs: ENSURE_KEEP_ALIVE_MS });
          } catch (error) {
            if (
              error instanceof WorkspaceRuntimeStillStartingError ||
              error instanceof AcpChildCapacityExceededError
            )
              throw error;
            throw new WorkspaceRuntimeInitializationError(error);
          }
          snapshot = this.lifecycle();
          if (!snapshot.runtimeLive) {
            throw new WorkspaceRuntimeInitializationError(
              new Error('ACP preheat completed without a live runtime'),
            );
          }
        }
        if (revision === this.mcpRevision) {
          this.mcpStatus = {
            state: 'starting',
            revision,
            runtimeEpoch: snapshot.runtimeEpoch,
          };
        }
        let result: T;
        try {
          result = await run();
        } catch (error) {
          mutationRejected = true;
          void this.queueMcpWork(() => this.prepareMcpRevision(revision)).catch(
            (prepareError: unknown) => {
              this.recordMcpError(
                revision,
                snapshot.runtimeEpoch,
                prepareError,
              );
            },
          );
          throw error;
        }
        await this.prepareMcpRevision(revision);
        return result;
      } catch (error) {
        if (!mutationRejected) {
          this.recordMcpError(revision, snapshot.runtimeEpoch, error);
        }
        throw error;
      }
    });
    try {
      return await operation;
    } catch (error) {
      if (!started) {
        if (this.admissionPaused && !this.disposed)
          this.mcpReconcileDeferred = true;
        this.recordMcpError(revision, initial.runtimeEpoch, error);
      }
      throw error;
    }
  }

  private prepareMcp(): Promise<void> {
    const revision = this.mcpRevision;
    return this.queueMcpWork(() => this.prepareMcpRevision(revision));
  }

  // 【補足】Skills 用の直列キュー。前の処理の成否にかかわらず（catch で握りつぶして）次を実行し、
  // 実行直前に受付可否を確認する。tail には「失敗しない」Promise を保存し、呼び出し側には本来の結果を返す。
  private queueSkillsWork<T>(run: () => Promise<T>): Promise<T> {
    this.skillsQueuedWork += 1;
    const operation = this.skillsTail
      .catch(() => undefined)
      .then(async () => {
        this.assertAcceptingWork();
        return await run();
      })
      .finally(() => {
        this.skillsQueuedWork -= 1;
      });
    this.skillsTail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  // 【補足】MCP 用の直列キュー（queueSkillsWork と同じ仕組み）。Skills と MCP は別キューなので互いに並行して進む。
  private queueMcpWork<T>(run: () => Promise<T>): Promise<T> {
    this.mcpQueuedWork += 1;
    const operation = this.mcpPhysicalTail
      .catch(() => undefined)
      .then(async () => {
        this.assertAcceptingWork();
        return await run();
      })
      .finally(() => {
        this.mcpQueuedWork -= 1;
      });
    this.mcpPhysicalTail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  // 【補足】Skills の状態を確認して ready にする。停止中なら preheat で起動し、キャッシュを無効化してから
  // ワークスペースサービス経由で最新の Skills 状態を取得する。途中でエポックが変わった・受付停止した場合は stale、
  // エラーがあれば error、未初期化なら stale とする。
  private async prepareSkillsRevision(revision: number): Promise<void> {
    let snapshot = this.lifecycle();
    if (!snapshot.runtimeLive) {
      await withTimeout(
        this.bridge.preheat({ keepAliveMs: ENSURE_KEEP_ALIVE_MS }),
        DEFAULT_ENSURE_TIMEOUT_MS,
      );
      snapshot = this.lifecycle();
    }
    const runtimeEpoch = snapshot.runtimeEpoch;
    if (revision !== this.skillsRevision) return;
    this.skillsStatus = { state: 'starting', revision, runtimeEpoch };
    try {
      this.runtime.workspaceService.invalidateWorkspaceSkillsStatus();
      const status =
        await this.runtime.workspaceService.getWorkspaceSkillsRuntimeStatus({
          route: 'workspace runtime Skills preparation',
          workspaceCwd: this.runtime.workspaceCwd,
        });
      const current = this.lifecycle();
      if (revision !== this.skillsRevision) return;
      if (
        this.admissionPaused ||
        !current.runtimeLive ||
        current.runtimeEpoch !== runtimeEpoch ||
        status.runtimeEpoch !== runtimeEpoch
      ) {
        this.skillsStatus = { state: 'stale', revision, runtimeEpoch };
        return;
      }
      if (status.errors?.length) {
        throw new Error(
          status.errors?.[0]?.error ??
            'Skills runtime did not return a live snapshot',
        );
      }
      if (!status.initialized) {
        this.skillsStatus = { state: 'stale', revision, runtimeEpoch };
        return;
      }
      this.skillsStatus = { state: 'ready', revision, runtimeEpoch };
    } catch (error) {
      this.recordSkillsError(revision, runtimeEpoch, error);
    }
  }

  // 【補足】MCP サーバーの探索完了（discoveryState === 'completed'）まで 250ms 間隔でポーリングする（最大 2 分）。
  // - 現エポックの live な状態で探索が未開始なら、1 度だけ initializeWorkspaceMcp() で探索を開始させる。
  // - revision が進んだら中断、受付停止・停止・エポック変化なら stale（受付停止だけが原因なら保留フラグを立てる）。
  // - 探索エラーは error、期限切れは StillStartingError を投げ、いずれも catch 内の recordMcpError で状態に記録する
  //   （期限切れは mcp_prepare_timed_out）。開始時にランタイムが停止中なら先に preheat で起動する。
  private async prepareMcpRevision(revision: number): Promise<void> {
    const deadline = Date.now() + MCP_PREPARE_TIMEOUT_MS;
    let snapshot = this.lifecycle();
    if (!snapshot.runtimeLive) {
      try {
        await this.bridge.preheat({ keepAliveMs: ENSURE_KEEP_ALIVE_MS });
      } catch (error) {
        if (
          error instanceof WorkspaceRuntimeStillStartingError ||
          error instanceof AcpChildCapacityExceededError
        )
          throw error;
        throw new WorkspaceRuntimeInitializationError(error);
      }
      snapshot = this.lifecycle();
    }
    const epoch = snapshot.runtimeEpoch;
    if (revision !== this.mcpRevision) return;
    this.mcpStatus = { state: 'starting', revision, runtimeEpoch: epoch };
    try {
      let status = await this.runtime.workspaceService.getWorkspaceMcpStatus({
        route: 'workspace runtime MCP preparation',
        workspaceCwd: this.runtime.workspaceCwd,
      });
      let initializationRequested = false;
      while (true) {
        if (revision !== this.mcpRevision) return;
        const current = this.lifecycle();
        if (
          this.admissionPaused ||
          this.disposed ||
          !current.runtimeLive ||
          current.runtimeEpoch !== epoch
        ) {
          if (
            this.admissionPaused &&
            !this.disposed &&
            current.runtimeLive &&
            current.runtimeEpoch === epoch
          ) {
            this.mcpReconcileDeferred = true;
          }
          this.mcpStatus = { state: 'stale', revision, runtimeEpoch: epoch };
          return;
        }
        const currentEpochStatus =
          status.runtimeEpoch === epoch && status.source === 'live';
        if (
          currentEpochStatus &&
          status.discoveryState === 'not_started' &&
          !initializationRequested
        ) {
          initializationRequested = true;
          await this.bridge.initializeWorkspaceMcp();
        }
        if (currentEpochStatus && status.errors?.length) {
          throw new Error(
            status.errors[0]?.error ?? 'MCP discovery failed to initialize',
          );
        }
        if (currentEpochStatus && status.discoveryState === 'completed') break;
        if (Date.now() >= deadline) {
          throw new WorkspaceRuntimeStillStartingError();
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, MCP_POLL_INTERVAL_MS);
          timer.unref?.();
        });
        status = await this.runtime.workspaceService.getWorkspaceMcpStatus({
          route: 'workspace runtime MCP preparation',
          workspaceCwd: this.runtime.workspaceCwd,
        });
      }
      const current = this.lifecycle();
      if (revision !== this.mcpRevision) return;
      if (!current.runtimeLive || current.runtimeEpoch !== epoch) {
        this.mcpStatus = { state: 'stale', revision, runtimeEpoch: epoch };
        return;
      }
      this.mcpStatus = { state: 'ready', revision, runtimeEpoch: epoch };
    } catch (error) {
      this.recordMcpError(revision, epoch, error);
    }
  }

  // 【補足】Skills のエラーを状態に記録する。古い revision なら無視し、受付停止・停止・エポック変化なら
  // エラーではなく stale として記録する（ランタイムの入れ替わりによる失敗を利用者にエラーとして見せないため）。
  private recordSkillsError(
    revision: number,
    runtimeEpoch: number,
    error: unknown,
  ): void {
    const current = this.lifecycle();
    if (revision !== this.skillsRevision) return;
    if (
      this.admissionPaused ||
      !current.runtimeLive ||
      current.runtimeEpoch !== runtimeEpoch
    ) {
      this.skillsStatus = { state: 'stale', revision, runtimeEpoch };
      return;
    }
    this.skillsStatus = {
      state: 'error',
      revision,
      runtimeEpoch,
      error: {
        code: 'skills_prepare_failed',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }

  // 【補足】MCP 版の recordSkillsError。タイムアウトは mcp_prepare_timed_out、それ以外は mcp_prepare_failed。
  private recordMcpError(
    revision: number,
    runtimeEpoch: number,
    error: unknown,
  ): void {
    const current = this.lifecycle();
    if (revision !== this.mcpRevision) return;
    if (
      this.admissionPaused ||
      !current.runtimeLive ||
      current.runtimeEpoch !== runtimeEpoch
    ) {
      this.mcpStatus = { state: 'stale', revision, runtimeEpoch };
      return;
    }
    this.mcpStatus = {
      state: 'error',
      revision,
      runtimeEpoch,
      error: {
        code:
          error instanceof WorkspaceRuntimeStillStartingError
            ? 'mcp_prepare_timed_out'
            : 'mcp_prepare_failed',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }

  // 【補足】作業を受け付けられるか確認する。世代が閉じていれば WorkspaceGenerationClosedError、
  // 破棄済み・受付停止中なら WorkspaceDrainingError（cause に元の例外を付けられる）を投げる。
  private assertAcceptingWork(cause?: unknown): void {
    this.runtime.generationGuard?.assertOpen();
    if (this.disposed || this.admissionPaused) {
      throw new WorkspaceDrainingError(this.runtime.workspaceCwd, cause);
    }
  }
}

// 【補足】ブリッジがライフサイクル API に対応していればコーディネーターを返す（なければ undefined）。
// runtime.runtimeCoordinator に未設定なら生成して保存する（`??=` による遅延初期化）。
export function getWorkspaceRuntimeCoordinatorIfSupported(
  runtime: WorkspaceRuntime,
): WorkspaceRuntimeCoordinator | undefined {
  if (!supportsWorkspaceRuntimeLifecycle(runtime.bridge)) return undefined;
  runtime.runtimeCoordinator ??= new WorkspaceRuntimeCoordinator(
    runtime,
    runtime.bridge,
  );
  return runtime.runtimeCoordinator;
}

// 【補足】対応必須版。非対応のブリッジなら例外を投げる。
export function getWorkspaceRuntimeCoordinator(
  runtime: WorkspaceRuntime,
): WorkspaceRuntimeCoordinator {
  const coordinator = getWorkspaceRuntimeCoordinatorIfSupported(runtime);
  if (!coordinator) {
    throw new Error('Workspace runtime lifecycle is not supported');
  }
  return coordinator;
}
