/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Agent View（バックグラウンドで動く複数のエージェントセッションを
// 一覧・操作する機能）のスーパーバイザー（常駐デーモン）側の処理本体。
// - createAgentViewSupervisorHandler() が返すハンドラーが、ソケット経由で届く要求
//   （list / dispatch / adopt / attachStream / send / stop / remove など）を処理する。
//   ソケットサーバー本体は ./supervisor-server.ts、起動処理は ./supervisor-runner.ts の
//   runAgentViewSupervisor() で、そこからこのハンドラーが生成される。
// - 各セッションのワーカー（qwen CLI 本体）は PTY ホスト（疑似端末を持つ子プロセス、
//   ./pty-host-process.ts）の中で動く。そのハンドル管理は下部の WorkerRegistry クラスが担う。
// - セッション状態・アクティビティ・ワーカー PID などは ./supervisor-store.ts 経由で
//   ディスク上の JSON に永続化され、スーパーバイザーが再起動しても状態を復元できる。
// - ワーカーからの状態通知（workerEvent）と、ワーカーへの指示（workerControl のポーリング）は
//   「サイドバンド」通信（./worker-sideband.ts）で、トークン認証付きで行う。
// - アイドルなセッションの休止（hibernation）と、スーパーバイザー自身の自動終了も扱う。

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Socket } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import {
  AgentViewAttachLeaseManager,
  DEFAULT_AGENT_VIEW_ATTACH_LEASE_TTL_MS,
} from './attach-lease.js';
import type { AgentViewAttachLease } from './attach-lease.js';
import { AGENT_VIEW_PROTOCOL_VERSION } from './protocol.js';
import type {
  AgentViewActivityFile,
  AgentViewLaunchFile,
  AgentViewRosterEntry,
  AgentViewSessionSnapshot,
  AgentViewSessionStateFile,
  AgentViewWorkerFile,
  AgentViewWorkerControlEvent,
  AgentViewWorkerEvent,
} from './protocol.js';
import type {
  AgentViewPtyHostExit,
  AgentViewPtyHostHandle,
} from './pty-host.js';
import {
  connectAgentViewPtyHostProcess,
  createAgentViewPtyHostIdentity,
  launchAgentViewPtyHostProcess,
} from './pty-host-process.js';
import type { AgentViewPtyHostIdentity } from './pty-host-process.js';
import { bridgeAgentViewTerminal } from './terminal-bridge.js';
import { dispatchAgentViewSession } from './supervisor-dispatch.js';
import {
  clearAgentViewWorkerPids,
  digestAgentViewWorkerToken,
  getAgentViewSessionPaths,
  getAgentViewStorePaths,
  inputKindValue,
  isAgentViewSessionState,
  listAgentViewSessionSnapshots,
  listAgentViewSessionStates,
  patchAgentViewActivityIf,
  patchAgentViewSessionState,
  patchAgentViewSessionStateIf,
  readAgentViewLaunch,
  readAgentViewActivity,
  readAgentViewRosterStrict,
  readAgentViewSessionState,
  readAgentViewWorker,
  redactAgentViewActivity,
  redactAgentViewWorker,
  removeAgentViewRosterEntry,
  sanitizeSessionId,
  upsertAgentViewRosterEntry,
  updateAgentViewRosterEntry,
  writeAgentViewActivity,
  writeAgentViewLaunch,
  writeAgentViewSessionState,
  writeAgentViewWorker,
} from './supervisor-store.js';
import type { AgentViewSupervisorHandler } from './supervisor-server.js';
import {
  createAgentViewWorkerSidebandEnv,
  QWEN_AGENT_VIEW_TOKEN,
} from './worker-sideband.js';
import {
  buildCurrentQwenCliArgv,
  getCurrentQwenCliEntrypoint,
} from './current-cli-argv.js';
import {
  canAgentViewHibernate,
  canAgentViewQueueFollowUp,
  getAgentViewActivityInputState,
} from './presentation.js';

// 【補足】セッションの作業ディレクトリを正規化する。シンボリックリンクを解決した実パス
// （realpath）を優先し、存在しないなどで失敗したら絶対パス化だけ行う。
// 同じディレクトリを別表記で指定しても同一セッションとして比較できるようにするため。
function resolveSessionCwd(cwd: string): string {
  try {
    return fs.realpathSync(cwd);
  } catch {
    return path.resolve(cwd);
  }
}

// 【補足】各種のしきい値。
// - UNIX_SOCKET_PATH_LIMIT: Unix ドメインソケットのパス長上限（OS により約 104〜108 バイト）に
//   余裕を持たせた値。
// - DEFAULT_IDLE_HIBERNATION_MS: 何も操作されないセッションを休止させるまでの時間（30 分）。
// - DEFAULT_SUPERVISOR_AUTO_EXIT_GRACE_MS: 全セッション休止後にスーパーバイザーが自動終了するまでの猶予（10 分）。
// - DEFAULT_WORKER_READY_TIMEOUT_MS: ワーカー起動後に ready イベントを待つ上限。
// - DEFAULT_GRACEFUL_STOP_TIMEOUT_MS / DEFAULT_HOST_EXIT_TIMEOUT_MS: 正常停止・ホスト終了を待つ上限。
// - UNMANAGED_TOMBSTONE_RETENTION_MS: 管理外セッションの「削除済み」記録を残す期間（7 日）。
// - DEFAULT_ATTACH_LEASE_HEARTBEAT_MS: アタッチのリース（貸与権）を延長する間隔。TTL の 1/3 ごとに更新して失効を防ぐ。
const UNIX_SOCKET_PATH_LIMIT = 100;
const DEFAULT_IDLE_HIBERNATION_MS = 30 * 60 * 1000;
const DEFAULT_SUPERVISOR_AUTO_EXIT_GRACE_MS = 10 * 60 * 1000;
const DEFAULT_WORKER_READY_TIMEOUT_MS = 15_000;
const DEFAULT_GRACEFUL_STOP_TIMEOUT_MS = 10_000;
const DEFAULT_HOST_EXIT_TIMEOUT_MS = 10_000;
const UNMANAGED_TOMBSTONE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_ATTACH_LEASE_HEARTBEAT_MS =
  DEFAULT_AGENT_VIEW_ATTACH_LEASE_TTL_MS / 3;

// 【補足】休止ポリシー。idleMs は休止までのアイドル時間、autoExit はセッションが全部休止したら
// スーパーバイザー自身を終了させるか、autoExitGraceMs はその猶予時間。
// supervisor-runner.ts の runAgentViewSupervisor() からオプションとして渡される。
export interface AgentViewSupervisorHibernationPolicy {
  idleMs?: number;
  autoExit?: boolean;
  autoExitGraceMs?: number;
}

export interface AgentViewSupervisorHibernationResult {
  hibernated: string[];
}

export interface AgentViewSupervisorMaintenanceResult
  extends AgentViewSupervisorHibernationResult {
  shutdownRequested: boolean;
}

type AgentViewStoreOptions = { globalDir?: string };

// 【補足】定期メンテナンス用のインターフェース。supervisor-runner.ts が setInterval で
// tickIdleHibernation() を定期的に呼び、アイドルセッションの休止と自動終了判定を行う。
export interface AgentViewSupervisorMaintenance {
  hibernateIdleSessions(): Promise<AgentViewSupervisorHibernationResult>;
  tickIdleHibernation(): Promise<AgentViewSupervisorMaintenanceResult>;
}

// 【補足】ワーカーの ready イベントを待っている側の情報。Java の CompletableFuture を
// 手動で完了させるイメージで、resolve/reject を保持しておき、workerEvent で ready が届いたら呼ぶ。
// generation は起動の世代番号で、古い起動に対する遅れた ready を誤って受理しないために使う。
interface AgentViewWorkerReadyWaiter {
  expectedCwd: string;
  timeout: NodeJS.Timeout;
  resolve(): void;
  reject(error: Error): void;
  generation: number;
}

interface PreparedAttach {
  host: AgentViewPtyHostHandle;
  lease: AgentViewAttachLease;
}

export interface AgentViewSupervisorPathOptions {
  globalDir?: string;
  platform?: NodeJS.Platform;
  runtimeDir?: string;
}

// 【補足】ハンドラー生成時のオプション。launchPtyHost / now / waitForWorkerReady などは
// 主にテストで差し替えるための注入ポイント（依存性注入）。onShutdown はシャットダウン要求時に
// supervisor-runner.ts がサーバーを閉じるためのコールバック。
export interface AgentViewSupervisorProcessOptions
  extends AgentViewSupervisorPathOptions {
  launchPtyHost?: (
    launch: AgentViewLaunchFile,
  ) => Promise<AgentViewPtyHostHandle>;
  hibernationPolicy?: AgentViewSupervisorHibernationPolicy;
  waitForWorkerReady?: boolean;
  workerReadyTimeoutMs?: number;
  now?: () => Date;
  onShutdown?: () => void | Promise<void>;
}

// 【補足】スーパーバイザーが待ち受けるソケットのパスを決める。
// クライアント（ensureAgentViewSupervisor など）とサーバー（runAgentViewSupervisor）が
// 同じ規則で同じパスを導くため、globalDir のハッシュからパスを決定的に作る。
// 手順:
// 1. Windows なら名前付きパイプ（\\.\pipe\...）を使う。
// 2. それ以外は <daemonDir>/supervisor.sock を第一候補にする。
// 3. パス長が上限を超えるなら、実行時ディレクトリ（既定は os.tmpdir()）配下の UID 別ディレクトリにする。
// 4. それでも長ければ、さらに短い qav-<uid>/<digest>.sock を試し、だめなら例外。
export function getAgentViewSupervisorSocketPath(
  options: AgentViewSupervisorPathOptions = {},
): string {
  const platform = options.platform ?? process.platform;
  const globalDir = getAgentViewStorePaths({
    ...(options.globalDir ? { globalDir: options.globalDir } : {}),
  }).globalDir;
  const digest = shortHash(globalDir);

  if (platform === 'win32') {
    return `\\\\.\\pipe\\qwen-agent-view-${digest}`;
  }

  const primaryPath = path.join(
    getAgentViewStorePaths({ globalDir }).daemonDir,
    'supervisor.sock',
  );
  if (Buffer.byteLength(primaryPath) < UNIX_SOCKET_PATH_LIMIT) {
    return primaryPath;
  }

  // Fall back to a per-uid directory under the runtime dir. prepareSocketPath
  // creates it 0700 when missing and the socket file is 0600, but the directory
  // name is predictable: on a shared multi-user tmpdir a pre-existing directory
  // is reused with its current owner and mode. Callers that need a hardened
  // path should pass a private 0700 runtimeDir (e.g. XDG_RUNTIME_DIR).
  //
  // 日本語
  // 代替手段として、実行時ディレクトリの下にある UID ごとのディレクトリを使う。
  // prepareSocketPath は、ディレクトリがなければモード 0700 で作成し、ソケットは 0600 にする。
  // ただしディレクトリ名は予測できるため、複数ユーザーの共有一時ディレクトリに
  // 既存のディレクトリがあると、所有者とモードを変えずに再利用する。安全性を高めたい呼び出し元は、
  // 0700 の専用 runtimeDir（例として XDG_RUNTIME_DIR）を渡す。
  const uid = process.getuid?.();
  const fallbackDir =
    uid === undefined ? `qwen-agent-view-${digest}` : `qwen-agent-view-${uid}`;
  const fallbackPath = path.join(
    options.runtimeDir ?? os.tmpdir(),
    fallbackDir,
    `supervisor-${digest}.sock`,
  );
  if (Buffer.byteLength(fallbackPath) < UNIX_SOCKET_PATH_LIMIT) {
    return fallbackPath;
  }

  const compactPath = path.join(
    options.runtimeDir ?? os.tmpdir(),
    uid === undefined ? `qav-${digest.slice(0, 8)}` : `qav-${uid}`,
    `${digest}.sock`,
  );
  if (Buffer.byteLength(compactPath) < UNIX_SOCKET_PATH_LIMIT) {
    return compactPath;
  }
  throw new Error(
    `Agent View supervisor socket path is too long: ${compactPath}`,
  );
}

// 【補足】外部公開用のファクトリー関数。戻り値の型 `A & B` は交差型（intersection type）で、
// 両方のインターフェースを満たすことを表す（Java で 2 つのインターフェースを implements した
// クラスを返すのに近い）。実装クラス自体は export せず隠蔽している。
// 呼び出し元: supervisor-runner.ts の runAgentViewSupervisor()。
export function createAgentViewSupervisorHandler(
  options: AgentViewSupervisorProcessOptions = {},
): AgentViewSupervisorHandler & AgentViewSupervisorMaintenance {
  return new AgentViewSupervisorProcessHandler(options);
}

// 【補足】スーパーバイザーの要求ハンドラー本体。各 public メソッドがソケットの操作名
// （status / list / dispatch / ... ）に 1 対 1 で対応し、supervisor-server.ts から呼ばれる。
// 主なフィールドの役割:
// - attachSockets: セッション ID → 現在アタッチ中のクライアントソケット（1 セッション 1 アタッチ）。
// - attachLeases: アタッチの貸与権（リース）を管理し、古いアタッチの取り残しを検出する。
// - subscribers: 一覧の変更通知を購読しているクライアントソケット。
// - pendingWorkerControls: ワーカーがまだ取りに来ていない制御メッセージ（prompt/answer/stop/redraw）のキュー。
//   ワーカーは workerControl 要求でこれをポーリングして受け取る（プル型）。
// - promptQueues / attachSetupQueues: セッション単位の非同期ロック。Promise を数珠つなぎにして
//   同じセッションへの処理を直列化する（Java の synchronized の代わり）。
// - activeHibernations: 休止処理中のセッション ID。
// - workers: PTY ホストの管理を委譲する WorkerRegistry。
class AgentViewSupervisorProcessHandler
  implements AgentViewSupervisorHandler, AgentViewSupervisorMaintenance
{
  private readonly socketPath: string;
  private readonly startedAt: string;
  private readonly attachSockets = new Map<string, Socket>();
  private readonly attachLeases = new AgentViewAttachLeaseManager();
  private readonly subscribers = new Set<Socket>();
  private readonly snapshotCache = new SessionSnapshotCache();
  private readonly pendingWorkerControls = new Map<
    string,
    AgentViewWorkerControlEvent[]
  >();
  private readonly promptQueues = new Map<string, Promise<void>>();
  private readonly attachSetupQueues = new Map<string, Promise<void>>();
  private readonly activeHibernations = new Set<string>();
  private readonly workers: WorkerRegistry;
  private workerControlSequence = 0;
  private shuttingDown = false;
  private autoExitRequested = false;
  private autoExitEligibleSinceMs: number | undefined;

  constructor(
    private readonly options: AgentViewSupervisorProcessOptions = {},
  ) {
    this.socketPath = getAgentViewSupervisorSocketPath(options);
    this.startedAt = new Date().toISOString();
    // 【補足】WorkerRegistry にはハンドラー側の状態を直接渡さず、コールバック（関数）として渡す。
    // 順に: 変更通知、制御キューの全消去、ワーカー交換時の制御キュー整理、停止制御の保留有無、
    // ライブなアタッチの有無、停止制御の投入、休止処理中かどうか。
    // 相互参照を避けつつ、レジストリがハンドラーの状態を問い合わせられるようにしている。
    this.workers = new WorkerRegistry(
      options,
      () => this.notifyChanged(),
      (sessionId) => {
        this.pendingWorkerControls.delete(sessionId);
      },
      (sessionId) => {
        // prompt/answer controls hold accepted user input and survive a
        // worker replacement; superseded stop/redraw controls must not
        // reach the replacement worker.
        //
        // 日本語
        // prompt と answer の制御メッセージには受理済みのユーザー入力が入り、
        // ワーカーを交換しても保持する。交換前の stop と redraw の制御メッセージは
        // 後継ワーカーに渡さない。
        const kept = (this.pendingWorkerControls.get(sessionId) ?? []).filter(
          (event) => event.type === 'prompt' || event.type === 'answer',
        );
        if (kept.length > 0) {
          this.pendingWorkerControls.set(sessionId, kept);
        } else {
          this.pendingWorkerControls.delete(sessionId);
        }
      },
      (sessionId) => this.hasPendingWorkerStopControl(sessionId),
      (sessionId) => this.hasLiveAttach(sessionId),
      (sessionId) => this.queueWorkerStop(sessionId),
      (sessionId) => this.activeHibernations.has(sessionId),
    );
  }

  private get store(): AgentViewStoreOptions {
    return storeOptions(this.options);
  }

  private nextSequence(): number {
    return ++this.workerControlSequence;
  }

  // 【補足】状態が変わったときに呼ぶ。一覧キャッシュを無効化し、購読中のクライアントへ
  // 変更イベントを送る（クライアントはそれを受けて list を取り直す）。
  private notifyChanged(): void {
    this.snapshotCache.markDirty();
    notifyAgentViewSubscribers(this.subscribers);
  }

  // 【補足】スーパーバイザーの基本情報を返す（'status' 要求）。クライアントは接続確認と
  // プロトコルバージョンの互換性確認に使う。
  status() {
    return {
      protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
      pid: process.pid,
      socketPath: this.socketPath,
      startedAt: this.startedAt,
    };
  }
  // 【補足】セッション一覧を返す（'list' 要求）。処理の流れ:
  // 1. キャッシュ（SessionSnapshotCache）経由でディスク上の全セッションを読む。
  // 2. 管理外（unmanaged）の古い記録は削除（GC）し、一覧から外す。
  // 3. 削除中（removing）のものは削除を完了させて一覧から外す。
  // 4. それ以外は、ワーカーが消えていないかの修復と、古い保留プロンプトの掃除を行う。
  // 5. activity は秘匿情報を除いて（redact）返す。cwd 指定があれば、そのディレクトリ配下のセッションに絞る。
  // 一覧取得のついでに状態の自己修復を行う設計なので、「読み取り」でもディスクへの書き込みが起こりうる。
  async list(params?: Record<string, unknown>) {
    const store = this.store;
    const snapshots = [];
    let changed = false;
    for (const snapshot of await this.snapshotCache.list(
      store,
      (this.options.now?.() ?? new Date()).getTime(),
    )) {
      if (snapshot.state.ownership === 'unmanaged') {
        if (await this.gcUnmanagedSession(snapshot.state)) {
          changed = true;
        }
        continue;
      }
      if (snapshot.state.ownership === 'removing') {
        try {
          await this.finishRemovingSession(snapshot.sessionId);
          changed = true;
        } catch {
          // Keep the durable removing intent for an explicit retry.
          //
          // 日本語
          // 明示的に再試行できるよう、永続化した削除中の状態を維持する。
        }
        continue;
      }
      let state = snapshot.state;
      let activity = snapshot.activity;
      try {
        state = await this.workers.refreshMissingWorkerState(snapshot.state);
        activity = await clearStalePendingPromptIfNeeded(
          state,
          snapshot.activity,
          store,
          this.hasPendingWorkerInputControl(snapshot.sessionId),
        );
      } catch {
        // Per-session healing is best-effort: one unreadable session
        // directory must not reject the whole listing — fall back to the
        // cached snapshot and continue.
        //
        // 日本語
        // セッションごとの修復は可能な範囲で行う。読み取れないディレクトリが 1 つあっても
        // 一覧全体の取得を失敗させず、
        // キャッシュ済みのスナップショットで補って続行する。
        state = snapshot.state;
        activity = snapshot.activity;
      }
      if (state !== snapshot.state || activity !== snapshot.activity) {
        changed = true;
      }
      snapshots.push({
        ...snapshot,
        state,
        activity: redactAgentViewActivity(activity),
      });
    }
    if (changed) {
      this.notifyChanged();
    }
    const cwd = typeof params?.['cwd'] === 'string' ? params['cwd'] : undefined;
    if (!cwd) return snapshots;
    // 【補足】指定 cwd と、セッションの projectCwd / activeCwd を、絶対パスと実パスの両方で比較する。
    // prefix は末尾に区切り文字を付けたもので、"/a/foo" が "/a/foobar" に誤一致しないようにしている。
    const roots = [path.resolve(cwd), resolveSessionCwd(cwd)].map((root) => ({
      root,
      prefix: root.endsWith(path.sep) ? root : `${root}${path.sep}`,
    }));
    return snapshots.filter((snapshot) =>
      [snapshot.state.projectCwd, snapshot.state.activeCwd]
        .flatMap((candidate) => [
          path.resolve(candidate),
          resolveSessionCwd(candidate),
        ])
        .some((candidate) =>
          roots.some(
            ({ root, prefix }) =>
              candidate === root || candidate.startsWith(prefix),
          ),
        ),
    );
  }

  // 【補足】管理外（unmanaged）セッションの記録が保持期間（7 日）を過ぎていればディレクトリごと削除する。
  // ホスト準備ロックの中で最新状態を読み直し、updatedAt が変わっていない（その間に誰も触っていない）
  // ことを確認してから消す、楽観的チェックの形になっている。削除したら true を返す。
  private async gcUnmanagedSession(
    snapshotState: AgentViewSessionStateFile,
  ): Promise<boolean> {
    const cutoff =
      (this.options.now?.() ?? new Date()).getTime() -
      UNMANAGED_TOMBSTONE_RETENTION_MS;
    const updatedAt = Date.parse(snapshotState.updatedAt);
    if (!Number.isFinite(updatedAt) || updatedAt >= cutoff) {
      return false;
    }
    try {
      return await this.workers.withHostSetupLock(
        snapshotState.sessionId,
        async () => {
          const state = await readAgentViewSessionState(
            snapshotState.sessionId,
            this.store,
          );
          if (
            state?.ownership !== 'unmanaged' ||
            state.updatedAt !== snapshotState.updatedAt ||
            Date.parse(state.updatedAt) >= cutoff
          ) {
            return false;
          }
          await fs.promises.rm(
            getAgentViewSessionPaths(state.sessionId, this.store).sessionDir,
            { recursive: true, force: true },
          );
          return true;
        },
      );
    } catch {
      return false;
    }
  }
  // 【補足】変更通知の購読（'subscribe' 要求）。応答を 1 行の JSON（改行区切り = NDJSON）で
  // 返したあと、ソケットを購読者に登録して開いたままにする。以後 notifyChanged() のたびに通知が流れる。
  // ソケットが閉じるかエラーになったら購読者から外す。
  subscribe(
    _params: Record<string, unknown> | undefined,
    socket: Socket,
    requestId: string,
  ) {
    socket.write(
      `${JSON.stringify({
        id: requestId,
        ok: true,
        result: { subscribed: true },
      })}\n`,
    );
    this.subscribers.add(socket);
    socket.once('close', () => {
      this.subscribers.delete(socket);
    });
    socket.once('error', () => {
      this.subscribers.delete(socket);
    });
  }
  // 【補足】新しいセッションを起動する（'dispatch' 要求、例: ユーザーがプロンプトを指定して
  // バックグラウンドエージェントを開始）。処理の流れ:
  // 1. supervisor-dispatch.ts の dispatchAgentViewSession() でセッションのディレクトリと
  //    起動情報（launch ファイル）を作る。ready 待ちをしない設定ならプロンプトを argv に含める。
  // 2. ホスト準備ロックの中で、ready の待機を先に登録 → ホストの識別情報を保存 → PTY ホストを起動
  //    → PID を即座に保存 → 起動可能か再確認 → ready を待つ。
  // 3. ready 待ちをする設定なら、ready 後にプロンプトを制御キュー経由でワーカーへ送る。
  // 4. 一覧（roster）に登録し、変更を通知する。
  // 失敗時は、意図的な停止による中断なら停止として記録し、それ以外は失敗（failed）として記録する。
  async dispatch(params?: Record<string, unknown>) {
    const prompt =
      typeof params?.['prompt'] === 'string' ? params['prompt'] : '';
    const cwd =
      typeof params?.['cwd'] === 'string' ? params['cwd'] : process.cwd();
    if (!prompt.trim()) {
      throw new Error('Agent View dispatch prompt cannot be empty.');
    }
    const store = {
      ...(this.options.globalDir ? { globalDir: this.options.globalDir } : {}),
    };
    const result = await dispatchAgentViewSession(prompt, cwd, {
      ...store,
      sidebandEndpoint: this.socketPath,
      publishRoster: false,
      promptInArgv: !shouldWaitForWorkerReady(this.options),
    });
    const launch = await readAgentViewLaunch(result.sessionId, store);
    if (!launch) {
      throw new Error('Agent View dispatch launch record was not written.');
    }

    let readyCompleted = false;
    let host: AgentViewPtyHostHandle | undefined;
    try {
      await this.workers.withHostSetupLock(result.sessionId, async () => {
        const ready = this.workers.waitForWorkerReadyIfNeeded(
          result.sessionId,
          launch.activeCwd,
        );
        // 【補足】ready の待機はホスト起動より前に登録する（起動直後に届く ready を取りこぼさないため）。
        // `void ready.catch(() => {})` は、後で await するまでの間に reject されても
        // 「未処理の Promise 拒否（unhandled rejection）」としてプロセスが落ちないようにする定石。
        void ready.catch(() => {});
        const hostIdentity = this.workers.createHostIdentity(result.sessionId);
        if (hostIdentity) {
          await writeAgentViewWorker(
            result.sessionId,
            {
              schemaVersion: 1,
              hostId: hostIdentity.hostId,
              hostEndpoint: hostIdentity.endpoint,
              hostAuthToken: hostIdentity.authToken,
              protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
              platform: process.platform,
              recentOutputBytes: 0,
            },
            store,
          );
        }
        host = await this.workers.launchPtyHostForSupervisor(
          launch,
          store,
          hostIdentity,
        );
        // Persist the pids right after spawn, before any store I/O: a crash
        // before the ready wait must not leave an unsignalable orphan host
        // holding the deterministic session socket (mirrors adopt()).
        //
        // 日本語
        // 起動したら、ストアへのほかの入出力より先に PID を保存する。
        // 準備完了を待つ前にクラッシュしても、シグナルを送れない孤立ホストに
        // セッション固有のソケットが占有されないようにする。adopt() と同じ扱い。
        await writeAgentViewWorker(
          result.sessionId,
          {
            schemaVersion: 1,
            hostPid: host.pid,
            workerPid: host.workerPid,
            ...(host.hostId ? { hostId: host.hostId } : {}),
            ...(host.endpoint ? { hostEndpoint: host.endpoint } : {}),
            ...(host.authToken ? { hostAuthToken: host.authToken } : {}),
            protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
            platform: process.platform,
            recentOutputBytes: 0,
          },
          store,
        );
        await ensureSessionStillLaunchable(result.sessionId, store, host);
        this.workers.set(result.sessionId, host);
        await ready;
        readyCompleted = true;
        await ensureSessionStillLaunchable(result.sessionId, store);
      });
      if (shouldWaitForWorkerReady(this.options)) {
        await this.queuePromptForSession(result.sessionId, prompt);
      }
      const state = await readAgentViewSessionState(result.sessionId, store);
      const publishedAt = new Date().toISOString();
      try {
        await upsertAgentViewRosterEntry(
          {
            sessionId: result.sessionId,
            projectCwd: launch.projectCwd,
            activeCwd: launch.activeCwd,
            createdAt: state?.createdAt ?? publishedAt,
            updatedAt: publishedAt,
          },
          store,
        );
      } catch {
        // The worker is already running and ready; a roster publication
        // failure must not fail the dispatch or orphan the live worker.
        //
        // 日本語
        // ワーカーはすでに稼働し、準備もできている。
        // 一覧の更新に失敗しても起動要求を失敗扱いにしたり、稼働中のワーカーを孤立させたりしない。
      }
      this.notifyChanged();
      return result;
    } catch (error) {
      if (!readyCompleted) {
        await this.workers.withHostSetupLock(result.sessionId, async () => {
          if (isStoppedError(error)) {
            // A deliberate stop during the ready wait must not be mislabeled
            // as a launch failure. If the racing stop found no host and no
            // stored pid to signal, it queued no stop control, so nothing
            // graceful will ever reach the just-launched host —
            // terminate it. A pending stop control means a graceful stop is
            // already in flight and must not be hard-killed — it also owns
            // the verdict (its stopped+alive write; an 'exited' verdict here
            // would falsely declare a still-draining worker gone).
            //
            // 日本語
            // 準備完了待ちの間に意図的に停止した場合、起動失敗として扱わない。
            // 並行した停止処理がホストも保存済みの PID も見つけられなかった場合、
            // 停止の制御メッセージはキューに追加されていない。
            // 起動直後のホストには正常停止の指示が届かないので、
            // ここで終了させる。停止の制御メッセージが保留中なら、
            // 正常停止がすでに進行しているので強制終了しない。
            // 停止結果の記録（stopped と alive の書き込み）も正常停止の処理に任せる。
            // ここで 'exited' と記録すると、終了前の処理を続けているワーカーを終了済みと誤認する。
            if (!this.hasPendingWorkerStopControl(result.sessionId)) {
              if (host) {
                await this.workers.retireSessionHost(result.sessionId, host);
              }
              await markStoppedSession(result.sessionId, store, 'exited');
            }
          } else {
            this.workers.rejectPendingWorkerReady(result.sessionId, error);
            if (host) {
              await this.workers.retireSessionHost(result.sessionId, host);
            }
            await markFailedSession(result.sessionId, error, store);
          }
        });
        this.notifyChanged();
      }
      throw error;
    }
  }
  // 【補足】既存の対話セッションをスーパーバイザーの管理下に引き取る（'adopt' 要求）。
  // 呼び出し元: managed-detach.ts（前面のセッションをバックグラウンドへ移す処理）。
  // 処理の流れ:
  // 1. すでに managed、または adopting でホスト/PID が生きていれば何もせず alreadyManaged を返す（冪等）。
  // 2. 新しいワーカートークンを発行し、状態を 'adopting' として保存。
  // 3. --resume 付きの起動情報（launch）、アクティビティ、ワーカー情報（トークンのダイジェスト）、一覧項目を書き込む。
  // 4. PTY ホストを起動して PID を即保存し、状態を 'managed' に更新して ready を待つ。
  // 失敗時は元の状態に戻すか（restorableState）、unmanaged + exited として記録し、一覧から外す。
  // トークンそのものは保存せず、ダイジェスト（ハッシュ値）だけを保存する点に注意（漏えい対策）。
  async adopt(params?: Record<string, unknown>) {
    const adoption = parseAdoptParams(params);
    const store = this.store;
    return this.workers.withHostSetupLock(adoption.sessionId, async () => {
      const existingState = await readAgentViewSessionState(
        adoption.sessionId,
        store,
      );
      if (existingState?.ownership === 'managed') {
        return {
          sessionId: adoption.sessionId,
          adopted: false,
          alreadyManaged: true,
        };
      }
      if (existingState?.ownership === 'adopting') {
        const connected =
          this.workers.has(adoption.sessionId) ||
          (await this.workers.reconnectSessionHostLocked(adoption.sessionId));
        const worker = await readAgentViewWorkerForLiveness(
          adoption.sessionId,
          store,
        );
        const pidAlive =
          isPidRunning(worker?.hostPid) || isPidRunning(worker?.workerPid);
        if (connected || pidAlive || worker?.hostEndpoint) {
          return {
            sessionId: adoption.sessionId,
            adopted: false,
            alreadyManaged: true,
          };
        }
      }
      if (this.workers.has(adoption.sessionId)) {
        throw new Error(
          `Agent View session ${adoption.sessionId} is already running.`,
        );
      }

      const token = randomUUID();
      const now = new Date().toISOString();
      const activeCwd = path.resolve(adoption.activeCwd);
      const projectCwd = path.resolve(adoption.projectCwd);
      const createdAt = existingState?.createdAt ?? now;
      // 【補足】`as const` はリテラル型に固定する指定。これが無いと 'adopting' が string 型に
      // 広がり、ユニオン型（'unmanaged' | 'adopting' | ...）のフィールドに代入できなくなる。
      const adoptingState = {
        schemaVersion: 1 as const,
        sessionId: adoption.sessionId,
        ownership: 'adopting' as const,
        sessionState: 'idle' as const,
        processState: 'starting' as const,
        attachState: 'detached' as const,
        projectCwd,
        originalCwd: activeCwd,
        activeCwd,
        createdAt,
        updatedAt: now,
        worktree: { mode: 'none' as const },
      };

      let readyCompleted = false;
      let host: AgentViewPtyHostHandle | undefined;
      try {
        await writeAgentViewSessionState(adoptingState, store);
        await writeAgentViewLaunch(
          {
            schemaVersion: 1,
            sessionId: adoption.sessionId,
            // --resume needs the spelling the native session store knows;
            // sessionId is the canonical (directory-safe) form.
            //
            // 日本語
            // --resume には、ネイティブのセッションストアが認識する元の表記が必要。
            // sessionId はディレクトリ名に使えるよう正規化されている。
            resumeSessionId: adoption.resumeSessionId,
            argv: buildResumeWorkerArgv(
              adoption.resumeSessionId,
              adoption.approvalMode,
            ),
            env: createAgentViewWorkerSidebandEnv({
              sessionId: adoption.sessionId,
              sidebandEndpoint: this.socketPath,
              token,
              activeCwd,
            }),
            entrypoint: getCurrentQwenCliEntrypoint(),
            projectCwd,
            activeCwd,
            ...(adoption.approvalMode
              ? { approvalMode: adoption.approvalMode }
              : {}),
            ...(adoption.sandbox ? { sandbox: adoption.sandbox } : {}),
            includeDirectories: [],
            terminal: adoption.terminal,
          },
          store,
        );
        await writeAgentViewActivity(
          adoption.sessionId,
          {
            schemaVersion: 1,
            summary: 'Backgrounded from native session',
            lastActivityAt: now,
            capabilities: [],
          },
          store,
        );
        await writeAgentViewWorker(
          adoption.sessionId,
          {
            schemaVersion: 1,
            endpoint: this.socketPath,
            tokenDigest: digestAgentViewWorkerToken(token),
            protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
            platform: process.platform,
            recentOutputBytes: 0,
          },
          store,
        );
        await upsertAgentViewRosterEntry(
          {
            sessionId: adoption.sessionId,
            projectCwd,
            activeCwd,
            createdAt,
            updatedAt: now,
          },
          store,
        );
        const launch = await readAgentViewLaunch(adoption.sessionId, store);
        if (!launch) {
          throw new Error('Agent View adoption launch record was not written.');
        }
        const ready = this.workers.waitForWorkerReadyIfNeeded(
          adoption.sessionId,
          activeCwd,
        );
        void ready.catch(() => {});
        const hostIdentity = this.workers.createHostIdentity(
          adoption.sessionId,
        );
        if (hostIdentity) {
          await writeAgentViewWorker(
            adoption.sessionId,
            {
              schemaVersion: 1,
              hostId: hostIdentity.hostId,
              hostEndpoint: hostIdentity.endpoint,
              hostAuthToken: hostIdentity.authToken,
              protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
              platform: process.platform,
              recentOutputBytes: 0,
            },
            store,
          );
        }
        host = await this.workers.launchPtyHostForSupervisor(
          launch,
          store,
          hostIdentity,
        );
        // Persist the pids immediately: a crash anywhere between spawn
        // and the ready wait must not leave an unsignalable orphan host
        // (every later adopt of this session would hit EADDRINUSE).
        //
        // 日本語
        // PID はすぐに保存する。起動から準備完了待ちまでの途中でクラッシュしても、
        // シグナルを送れない孤立ホストを残さないため。
        // ホストが残ると、このセッションで adopt を試みるたびに EADDRINUSE になる。
        await writeAgentViewWorker(
          adoption.sessionId,
          {
            schemaVersion: 1,
            hostPid: host.pid,
            workerPid: host.workerPid,
            ...(host.hostId ? { hostId: host.hostId } : {}),
            ...(host.endpoint ? { hostEndpoint: host.endpoint } : {}),
            ...(host.authToken ? { hostAuthToken: host.authToken } : {}),
            protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
            platform: process.platform,
            recentOutputBytes: 0,
          },
          store,
        );
        await ensureSessionStillLaunchable(adoption.sessionId, store, host);
        this.workers.set(adoption.sessionId, host);
        // 【補足】ここで 'managed' に昇格させる。ready より先にワーカーの state イベントが届いて
        // processState が alive になっている可能性があるため、その場合は既存値を尊重する。
        await patchAgentViewSessionStateIf(
          adoption.sessionId,
          (existing) => ({
            ownership: 'managed',
            sessionState:
              existing.processState === 'alive'
                ? existing.sessionState
                : 'starting',
            processState:
              existing.processState === 'alive' ? 'alive' : 'starting',
            attachState: 'detached',
            updatedAt: new Date().toISOString(),
          }),
          store,
        );
        await ready;
        readyCompleted = true;
        await ensureSessionStillLaunchable(adoption.sessionId, store);
        this.notifyChanged();
        return { sessionId: adoption.sessionId, adopted: true };
      } catch (error) {
        if (!readyCompleted) {
          if (isStoppedError(error)) {
            // A pending stop control owns the verdict; otherwise retire the
            // host a racing stop missed.
            //
            // 日本語
            // 保留中の停止制御があれば、結果の確定はその処理に任せる。
            // なければ、並行した停止処理が見つけられなかったホストを終了させる。
            if (!this.hasPendingWorkerStopControl(adoption.sessionId)) {
              if (host) {
                await this.workers.retireSessionHost(adoption.sessionId, host);
              }
              await markStoppedSession(adoption.sessionId, store, 'exited');
            }
          } else {
            this.workers.rejectPendingWorkerReady(adoption.sessionId, error);
            if (host) {
              await this.workers.retireSessionHost(adoption.sessionId, host);
            }
            const failedAt = new Date().toISOString();
            const failedError = {
              code: 'adoption_failed',
              message:
                error instanceof Error
                  ? error.message
                  : 'Agent View adoption failed.',
              at: failedAt,
            };
            const restorableState =
              existingState && existingState.ownership !== 'adopting'
                ? existingState
                : undefined;
            await patchAgentViewSessionStateIf(
              adoption.sessionId,
              (existing) => {
                if (
                  existing.sessionState === 'stopped' ||
                  existing.sessionState === 'completed'
                ) {
                  return undefined;
                }
                return restorableState
                  ? { ...restorableState, updatedAt: failedAt }
                  : {
                      ownership: 'unmanaged',
                      processState: 'exited',
                      updatedAt: failedAt,
                      lastError: failedError,
                    };
              },
              store,
            );
          }
          await removeAgentViewRosterEntry(adoption.sessionId, store);
          this.notifyChanged();
        }
        throw error;
      }
    });
  }
  // 【補足】ワーカー（PTY 内の qwen CLI）から届く状態通知を処理する（'workerEvent' 要求、サイドバンド通信）。
  // イベントの種類: ready（起動完了）/ state（作業中・入力待ちなどの状態変化）/ heartbeat（生存通知）/
  // detach（ワーカー側からのデタッチ要求）など。必ずワーカートークンを検証してから処理する。
  // ready の世代番号（readyGeneration）はトークン検証などの await より前に取得しておき、
  // 待っている間に再起動が起きても、古い起動の ready を新しい待機者に渡さないようにしている。
  // state イベントはプロンプトキューのロック内で適用し、プロンプト投入処理との競合を防ぐ。
  async workerEvent(params?: Record<string, unknown>) {
    const event = parseWorkerEvent(params);
    const readyGeneration =
      event.type === 'ready'
        ? (this.workers.getBootGeneration(event.sessionId) ?? null)
        : undefined;
    await requireValidWorkerToken(event.sessionId, params, this.store);
    if (event.type === 'ready') {
      this.workers.validatePendingWorkerReady(event, readyGeneration);
    }
    if (event.type === 'detach') {
      await requireKnownSession(event.sessionId, this.store);
      this.attachSockets.get(event.sessionId)?.destroy();
      await writeAttachState(event.sessionId, 'detached', this.store);
      this.notifyChanged();
      return { sessionId: event.sessionId, accepted: true };
    }
    if (event.type === 'heartbeat') {
      await applyWorkerHeartbeatEvent(event, this.store);
      return { sessionId: event.sessionId, accepted: true };
    }
    let applied = true;
    try {
      const apply = async () => {
        if (event.type === 'state') {
          await requireValidWorkerToken(event.sessionId, params, this.store);
        }
        return applyWorkerEvent(
          event,
          this.store,
          this.hasPendingWorkerInputControl(event.sessionId),
          this.workers.has(event.sessionId),
          this.workers.hasPendingWorkerReady(event.sessionId),
        );
      };
      applied =
        event.type === 'state'
          ? await this.withPromptQueueLock(event.sessionId, apply)
          : await apply();
    } catch (error) {
      if (event.type === 'ready') {
        this.workers.rejectPendingWorkerReady(
          event.sessionId,
          error,
          readyGeneration,
        );
      }
      throw error;
    }
    if (event.type === 'ready') {
      if (applied) {
        this.workers.resolvePendingWorkerReady(
          event.sessionId,
          readyGeneration,
        );
      } else {
        // The ready was dropped (dead-worker guard or in-queue re-validation):
        // fail the waiter fast instead of hanging until the ready timeout.
        //
        // 日本語
        // 準備完了イベントが破棄された。ワーカーの終了判定か、キュー内の再検証で除外された。
        // 準備完了のタイムアウトまで待たず、待機側にすぐ失敗を返す。
        this.workers.rejectPendingWorkerReady(
          event.sessionId,
          new AgentViewSessionStoppedError(event.sessionId, 'worker'),
          readyGeneration,
        );
      }
    }
    this.notifyChanged();
    return { sessionId: event.sessionId, accepted: true };
  }
  // 【補足】ワーカーが自分宛ての制御メッセージを取りに来る（'workerControl' 要求、ポーリング）。
  // 保留キューを取り出して空にし、prompt 以外（answer / stop / redraw）はそのまま返す。
  // prompt については、ディスク上の activity に「未配達のキュー済みプロンプト」が記録されていれば
  // それを正とし（スーパーバイザー再起動後でも配達できるように）、メモリ上の保留分は ID が一致する時だけ使う。
  async workerControl(params?: Record<string, unknown>) {
    const sessionId = requireSessionId(params);
    await requireKnownSession(sessionId, this.store);
    return this.withPromptQueueLock(sessionId, async () => {
      await requireValidWorkerToken(sessionId, params, this.store);
      const activity = await readAgentViewActivity(sessionId, this.store);
      const pendingEvents = this.pendingWorkerControls.get(sessionId) ?? [];
      this.pendingWorkerControls.delete(sessionId);
      const events: AgentViewWorkerControlEvent[] = pendingEvents.filter(
        (event) => event.type !== 'prompt',
      );
      const pendingPrompt = pendingEvents.find(
        (event) => event.type === 'prompt',
      );
      if (
        activity?.queuedPromptId &&
        activity.queuedPromptText &&
        !activity.queuedPromptDeliveredAt
      ) {
        events.push(
          pendingPrompt?.promptId === activity.queuedPromptId
            ? pendingPrompt
            : {
                type: 'prompt',
                sequence: this.nextSequence(),
                promptId: activity.queuedPromptId,
                text: activity.queuedPromptText,
                at: activity.lastQueuedPromptAt ?? new Date().toISOString(),
              },
        );
      } else if (!activity?.queuedPromptId && pendingPrompt) {
        events.push(pendingPrompt);
      }
      return { sessionId, events };
    });
  }
  // 【補足】クライアントの端末をセッションの PTY に接続する（'attachStream' 要求）。
  // 処理の流れ:
  // 1. シャットダウン中なら not_running エラー。セッション ID を管理対象の正式 ID に解決する。
  // 2. アタッチ準備ロック → プロンプトキューロックの順に取り、その中で
  //    prepareSessionForAttach()（必要ならホスト再接続・再起動）と beginAttach()（リース取得）を行う。
  //    await の合間に shuttingDown が変わりうるので、各段階で再確認している。
  // 3. ロック外で attachSessionStream() により、ソケットと PTY の双方向転送を開始する。
  // 以後このソケットは JSON 要求ではなく端末の生データの通り道になる。
  async attachStream(
    params: Record<string, unknown> | undefined,
    socket: Socket,
    requestId: string,
  ) {
    if (this.shuttingDown) {
      writeAttachError(
        socket,
        requestId,
        'not_running',
        'Agent View supervisor is shutting down.',
      );
      return;
    }
    const sessionId = await resolveManagedSessionId(
      requireSessionId(params),
      this.store,
    );
    const prepared = await this.withAttachSetupLock(sessionId, () =>
      this.withPromptQueueLock(sessionId, async () => {
        if (this.shuttingDown) {
          writeAttachError(
            socket,
            requestId,
            'not_running',
            'Agent View supervisor is shutting down.',
          );
          return undefined;
        }
        if (
          !(await this.prepareSessionForAttach(sessionId, socket, requestId))
        ) {
          return undefined;
        }
        if (this.shuttingDown) {
          writeAttachError(
            socket,
            requestId,
            'not_running',
            'Agent View supervisor is shutting down.',
          );
          return undefined;
        }
        return this.beginAttach(sessionId, socket, requestId);
      }),
    );
    if (!prepared) return;
    await this.attachSessionStream(sessionId, socket, requestId, prepared);
  }

  // 【補足】アタッチ前に PTY ホストを使える状態にする。成功なら true、失敗ならエラーをソケットに書いて false。
  // 順に: 取り残された古いアタッチ状態の解除 → 停止/失敗済みセッションの再起動 →
  // メモリにホストが無ければ既存ホストへの再接続 → それも無理なら（非アクティブなら）再起動。
  // 休止中のセッションにアタッチすると、ここで自動的に復帰（再起動）する。
  private async prepareSessionForAttach(
    sessionId: string,
    socket: Socket,
    requestId: string,
  ): Promise<boolean> {
    try {
      const state = await readAgentViewSessionState(sessionId, this.store);
      if (state) {
        await this.detachIfAttachIsStale(state);
      }
      if (await this.workers.respawnStoppedOrFailedSessionIfNeeded(sessionId)) {
        this.notifyChanged();
      }
    } catch (error) {
      writeAttachError(
        socket,
        requestId,
        'pty_launch_failed',
        error instanceof Error ? error.message : String(error),
      );
      this.notifyChanged();
      return false;
    }
    if (!this.workers.has(sessionId)) {
      if (!(await this.workers.reconnectSessionHost(sessionId))) {
        try {
          if (
            !(await this.workers.respawnSessionForAttachIfInactive(sessionId))
          ) {
            writeAttachError(
              socket,
              requestId,
              'stale_host',
              `Agent View session ${sessionId} has no live PTY host.`,
            );
            this.notifyChanged();
            return false;
          }
        } catch (error) {
          writeAttachError(
            socket,
            requestId,
            'pty_launch_failed',
            error instanceof Error ? error.message : String(error),
          );
          this.notifyChanged();
          return false;
        }
      }
      this.notifyChanged();
    }
    return true;
  }

  // 【補足】セッション単位の非同期ロック（Promise チェーンによる直列化）。仕組み:
  // 1. 直前の処理の Promise（previous）に action をつなぐ。成功・失敗どちらでも次を実行する（then(action, action)）。
  // 2. キューに保存する Promise（queued）はエラーを握りつぶしたもので、後続が前の失敗に巻き込まれない。
  // 3. 自分が最後の待ち行列なら finally で Map から消し、メモリリークを防ぐ。
  // 呼び出し元には action の結果（current）を返すので、エラーは呼び出し元に伝わる。
  // `<T>` はジェネリクス（Java と同様の型パラメーター）。
  private async withAttachSetupLock<T>(
    sessionId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    const previous = this.attachSetupQueues.get(sessionId) ?? Promise.resolve();
    const current = previous.then(action, action);
    const queued = current
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.attachSetupQueues.get(sessionId) === queued) {
          this.attachSetupQueues.delete(sessionId);
        }
      });
    this.attachSetupQueues.set(sessionId, queued);
    return current;
  }

  // 【補足】アタッチのリース（排他的な接続権）を取得する。既に別クライアントがアタッチ中なら
  // already_attached エラー。リース取得後に失敗する経路では、必ずリースを解放してから返している。
  // 成功すると状態を attaching（接続処理中）にし、ホストとリースの組（PreparedAttach）を返す。
  // attached への更新は、ブリッジ確立時に attachSessionStream() が行う。
  private async beginAttach(
    sessionId: string,
    socket: Socket,
    requestId: string,
  ): Promise<PreparedAttach | undefined> {
    const leaseResult = this.attachLeases.acquire(sessionId);
    if (!leaseResult.ok) {
      writeAttachError(
        socket,
        requestId,
        'already_attached',
        `Agent View session ${sessionId} is already attached.`,
      );
      return undefined;
    }
    const liveBridge = this.attachSockets.get(sessionId);
    if (liveBridge && !liveBridge.destroyed) {
      this.attachLeases.release(sessionId, leaseResult.lease.leaseId);
      writeAttachError(
        socket,
        requestId,
        'already_attached',
        `Agent View session ${sessionId} is already attached.`,
      );
      return undefined;
    }
    const host = this.workers.get(sessionId);
    if (!host) {
      this.attachLeases.release(sessionId, leaseResult.lease.leaseId);
      writeAttachError(
        socket,
        requestId,
        'not_running',
        `Agent View session ${sessionId} is not running.`,
      );
      return undefined;
    }
    try {
      await writeAttachState(sessionId, 'attaching', this.store);
    } catch (error) {
      this.attachLeases.release(sessionId, leaseResult.lease.leaseId);
      throw error;
    }
    this.attachSockets.set(sessionId, socket);
    return { host, lease: leaseResult.lease };
  }

  // 【補足】クライアント端末のサイズ変更を PTY に伝える（'resize' 要求）。メモリ上にホストが無ければ
  // 既存ホストへの再接続を試み、それでも無ければ未稼働エラー。
  async resize(params?: Record<string, unknown>) {
    const sessionId = await resolveManagedSessionId(
      requireSessionId(params),
      this.store,
    );
    const host = await this.workers.getOrReconnectSessionHost(sessionId);
    if (!host) {
      throw new Error(`Agent View session ${sessionId} is not running.`);
    }
    host.resize({
      columns: positiveIntegerParam(params, 'columns'),
      rows: positiveIntegerParam(params, 'rows'),
    });
    return { sessionId, resized: true };
  }
  // 【補足】アタッチせずにセッションの状態・アクティビティ・ワーカー情報を覗き見る（'peek' 要求）。
  // list と同様に、ワーカー消失の修復と古い保留プロンプトの掃除をついでに行い、
  // 返す前に秘匿情報（トークン類）を redact で取り除く。live はメモリ上にホストがあるかどうか。
  async peek(params?: Record<string, unknown>) {
    const store = this.store;
    const sessionId = await resolveManagedSessionId(
      requireSessionId(params),
      store,
    );
    const storedState = await readAgentViewSessionState(sessionId, store);
    const state = storedState
      ? await this.workers.refreshMissingWorkerState(storedState)
      : undefined;
    if (state && state !== storedState) {
      this.notifyChanged();
    }
    if (!state) {
      throw new Error(`No Agent View session found for ${sessionId}.`);
    }
    const storedActivity = await readAgentViewActivity(sessionId, store);
    const activity = await clearStalePendingPromptIfNeeded(
      state,
      storedActivity,
      store,
      this.hasPendingWorkerInputControl(sessionId),
    );
    if (activity !== storedActivity) {
      this.notifyChanged();
    }
    return {
      sessionId,
      state,
      activity: redactAgentViewActivity(activity),
      worker: redactAgentViewWorker(
        await readAgentViewWorker(sessionId, store),
      ),
      live: this.workers.has(sessionId),
    };
  }
  // 【補足】アタッチせずにセッションへ追加のプロンプトを送る（'send' 要求）。
  // 実際の配達はワーカーが workerControl でポーリングしたときに行われる（queuePromptForSession を参照）。
  async send(params?: Record<string, unknown>) {
    const sessionId = await resolveManagedSessionId(
      requireSessionId(params),
      this.store,
    );
    const text = requireText(params);
    await this.queuePromptForSession(sessionId, text);
    this.notifyChanged();
    return { sessionId, sent: true };
  }
  // 【補足】ワーカーが入力待ち（例: ツール実行の承認待ち）のときの回答を送る（'answer' 要求）。
  async answer(params?: Record<string, unknown>) {
    const sessionId = await resolveManagedSessionId(
      requireSessionId(params),
      this.store,
    );
    const text = requireText(params);
    await this.queueAnswerForSession(sessionId, text);
    this.notifyChanged();
    return { sessionId, answered: true };
  }
  // 【補足】PTY ホストが保持している直近の端末出力を返す（'logs' 要求）。
  // getOutput?.() はオプショナルなメソッド呼び出しで、メソッドが無ければ undefined になり、
  // `??` で host.output（バッファ）の文字列にフォールバックする。
  async logs(params?: Record<string, unknown>) {
    const sessionId = await resolveManagedSessionId(
      requireSessionId(params),
      this.store,
    );
    const host = await this.workers.getOrReconnectSessionHost(sessionId);
    return {
      sessionId,
      output: host
        ? ((await host.getOutput?.()) ?? host.output.toString())
        : '',
      live: Boolean(host),
    };
  }
  // 【補足】セッションを正常停止させる（'stop' 要求）。停止の制御メッセージをワーカーに送り、
  // 一定時間で終わらなければ WorkerRegistry 側のフォールバックで強制終了する。
  async stop(params?: Record<string, unknown>) {
    const sessionId = await resolveManagedSessionId(
      requireSessionId(params),
      this.store,
    );
    await this.withPromptQueueLock(sessionId, () =>
      this.workers.stopSession(sessionId, () =>
        this.queueWorkerStop(sessionId),
      ),
    );
    this.notifyChanged();
    return { sessionId, stopped: true };
  }
  // 【補足】セッションを即座に強制終了する（'kill' 要求、SIGKILL）。
  // 配達前のキュー済みプロンプトも破棄する。
  async kill(params?: Record<string, unknown>) {
    const sessionId = await resolveManagedSessionId(
      requireSessionId(params),
      this.store,
    );
    await this.withPromptQueueLock(sessionId, async () => {
      await this.workers.killSession(sessionId, 'SIGKILL');
      await clearPersistedPromptQueue(sessionId, this.store);
    });
    this.notifyChanged();
    return { sessionId, killed: true };
  }
  // 【補足】セッションのワーカーを再起動する（'respawn' 要求）。all=true なら管理下の全セッションが対象で、
  // 再起動できない理由（getRespawnBlockReason）があるものや失敗したものは skipped として結果に含める。
  // 1 件の失敗で全体を止めない作り。単一指定の場合は失敗をそのまま例外として返す。
  async respawn(params?: Record<string, unknown>) {
    const all = params?.['all'] === true;
    if (all) {
      const states = await listAgentViewSessionStates(this.store);
      const results = [];
      for (const state of states) {
        if (state.ownership !== 'managed') continue;
        const attachRefreshedState = await this.detachIfAttachIsStale(state);
        const refreshedState =
          await this.workers.refreshMissingWorkerState(attachRefreshedState);
        const blockReason = getRespawnBlockReason(
          refreshedState,
          await readAgentViewActivity(state.sessionId, this.store),
        );
        if (blockReason) {
          results.push({
            sessionId: state.sessionId,
            skipped: true,
            reason: blockReason,
          });
          continue;
        }
        try {
          results.push(
            await this.withPromptQueueLock(state.sessionId, () =>
              this.workers.respawnSession(state.sessionId),
            ),
          );
        } catch (error) {
          results.push({
            sessionId: state.sessionId,
            skipped: true,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
      this.notifyChanged();
      return { all: true, results };
    }
    const sessionId = await resolveManagedSessionId(
      requireSessionId(params),
      this.store,
    );
    const state = await readAgentViewSessionState(sessionId, this.store);
    if (state) {
      await this.detachIfAttachIsStale(state);
    }
    const result = await this.withPromptQueueLock(sessionId, () =>
      this.workers.respawnSession(sessionId),
    );
    this.notifyChanged();
    return result;
  }
  // 【補足】セッションを Agent View の管理から外す（'remove' 要求）。手順:
  // 1. 3 つのロック（アタッチ準備 → プロンプトキュー → ホスト準備）をこの順に取る（順序を揃えてデッドロックを防ぐ）。
  // 2. 状態を 'removing' として先に永続化する（途中でクラッシュしても list() が削除を完了できる）。
  // 3. アタッチ中のソケットを切断し、finishRemovingSessionLocked() でホスト終了・キュー消去・一覧削除を行う。
  // セッションのディレクトリ自体は消さず unmanaged として残し、gcUnmanagedSession() が後で掃除する。
  async remove(params?: Record<string, unknown>) {
    const store = this.store;
    const sessionId = await resolveManagedSessionId(
      requireSessionId(params),
      store,
      { allowRemoving: true },
    );
    await this.withAttachSetupLock(sessionId, () =>
      this.withPromptQueueLock(sessionId, () =>
        this.workers.withHostSetupLock(sessionId, async () => {
          await patchAgentViewSessionStateIf(
            sessionId,
            (state) =>
              state.ownership === 'managed'
                ? {
                    ownership: 'removing',
                    updatedAt: new Date().toISOString(),
                  }
                : undefined,
            store,
          );
          this.attachSockets.get(sessionId)?.destroy();
          await this.finishRemovingSessionLocked(sessionId);
        }),
      ),
    );
    this.notifyChanged();
    return { sessionId, removed: true };
  }
  // 【補足】削除処理の後半。呼び出し側がロックを保持している前提（名前の Locked はその意味）。
  // ホストを終了させ、永続化されたプロンプトキューと一覧項目を消し、最後に unmanaged + exited にする。
  private async finishRemovingSessionLocked(sessionId: string): Promise<void> {
    const state = await readAgentViewSessionState(sessionId, this.store);
    if (state?.ownership !== 'removing') {
      throw new Error(`Agent View session ${sessionId} is not being removed.`);
    }
    await this.workers.retireSessionLocked(sessionId);
    await clearPersistedPromptQueue(sessionId, this.store);
    await removeAgentViewRosterEntry(sessionId, this.store);
    await patchAgentViewSessionStateIf(
      sessionId,
      (current) =>
        current.ownership === 'removing'
          ? {
              ownership: 'unmanaged',
              processState: 'exited',
              updatedAt: new Date().toISOString(),
            }
          : undefined,
      this.store,
    );
  }

  // 【補足】list() から呼ばれ、中断された削除（ownership が removing のまま）を完了させる。
  // remove() と同じ順序でロックを取ってから finishRemovingSessionLocked() を呼ぶ。
  private async finishRemovingSession(sessionId: string): Promise<void> {
    return this.withAttachSetupLock(sessionId, () =>
      this.withPromptQueueLock(sessionId, () =>
        this.workers.withHostSetupLock(sessionId, async () => {
          this.attachSockets.get(sessionId)?.destroy();
          await this.finishRemovingSessionLocked(sessionId);
        }),
      ),
    );
  }
  // 【補足】一覧上のピン留めを切り替える（'pin' 要求）。pinned が真偽値で指定されなければ現在値を反転する。
  // 一覧項目（roster entry）が無ければ一度だけ再登録して再試行する。
  async pin(params?: Record<string, unknown>) {
    const store = this.store;
    const sessionId = await resolveManagedSessionId(
      requireSessionId(params),
      store,
    );
    const pinned =
      typeof params?.['pinned'] === 'boolean' ? params['pinned'] : undefined;
    const now = new Date().toISOString();
    const update = (current: AgentViewRosterEntry): AgentViewRosterEntry => ({
      ...current,
      pinned: pinned ?? !current.pinned,
      updatedAt: now,
    });
    let entry = await updateAgentViewRosterEntry(sessionId, update, store);
    if (!entry) {
      // The dispatch-time roster publication is best-effort (it must not
      // fail a live dispatch); heal the missing entry lazily so pin/rename
      // do not wedge forever after a transient roster write failure.
      //
      // 日本語
      // 起動時の一覧への登録は、失敗しても稼働中のセッションの起動を妨げない。
      // 一時的な一覧の書き込み失敗でピン留めや名前変更が
      // できなくなったままにならないよう、項目の欠落は必要になった時点で修復する。
      await this.republishMissingRosterEntry(sessionId);
      entry = await updateAgentViewRosterEntry(sessionId, update, store);
    }
    if (!entry) {
      throw new Error(`No Agent View roster entry found for ${sessionId}.`);
    }
    this.notifyChanged();
    return { sessionId, pinned: Boolean(entry.pinned) };
  }
  // 【補足】一覧上の表示名を変更する（'rename' 要求）。空文字なら表示名を削除して既定表示に戻す。
  async rename(params?: Record<string, unknown>) {
    const store = this.store;
    const sessionId = await resolveManagedSessionId(
      requireSessionId(params),
      store,
    );
    const displayName =
      typeof params?.['displayName'] === 'string'
        ? params['displayName'].trim()
        : '';
    const now = new Date().toISOString();
    const update = (current: AgentViewRosterEntry): AgentViewRosterEntry => {
      const next = {
        ...current,
        updatedAt: now,
      };
      if (displayName) {
        return {
          ...next,
          displayName,
        };
      }
      delete next.displayName;
      return next;
    };
    let entry = await updateAgentViewRosterEntry(sessionId, update, store);
    if (!entry) {
      await this.republishMissingRosterEntry(sessionId);
      entry = await updateAgentViewRosterEntry(sessionId, update, store);
    }
    if (!entry) {
      throw new Error(`No Agent View roster entry found for ${sessionId}.`);
    }
    this.notifyChanged();
    return { sessionId, displayName: entry.displayName ?? '' };
  }
  // 【補足】セッション状態ファイルの内容から一覧項目を作り直す（欠落時の修復用）。
  private async republishMissingRosterEntry(sessionId: string): Promise<void> {
    const state = await readAgentViewSessionState(sessionId, this.store);
    if (!state) {
      return;
    }
    await upsertAgentViewRosterEntry(
      {
        sessionId,
        projectCwd: state.projectCwd,
        activeCwd: state.activeCwd,
        createdAt: state.createdAt,
        updatedAt: new Date().toISOString(),
      },
      this.store,
    );
  }
  // 【補足】スーパーバイザーを終了させる（'shutdown' 要求）。まず shuttingDown を立てて新規アタッチを拒否し、
  // 進行中のアタッチ準備が終わるのを待つ（Promise.allSettled は成功・失敗を問わず全部の完了を待つ）。
  // keepWorkers=true ならワーカー（PTY ホスト）は動かしたままデーモンだけ終了する
  // （次に起動したスーパーバイザーが reconnect で再接続できる）。そうでなければ全アタッチを切断し、全ホストを停止する。
  async shutdown(params?: Record<string, unknown>) {
    this.shuttingDown = true;
    await Promise.allSettled(this.attachSetupQueues.values());
    if (params?.['keepWorkers'] === true) {
      await this.options.onShutdown?.();
      return { shuttingDown: true, keepWorkers: true };
    }
    for (const socket of this.attachSockets.values()) {
      socket.destroy();
    }
    this.attachSockets.clear();
    const workerCount = await this.workers.shutdownAll();
    await this.options.onShutdown?.();
    return { shuttingDown: true, workersStopped: workerCount };
  }
  // 【補足】アイドルセッションの休止を 1 回だけ行う（自動終了判定はしない）。主にテストや手動実行用。
  async hibernateIdleSessions() {
    const result = await this.hibernateIdleSessionsWithPolicy(
      getHibernationPolicy(this.options),
    );
    if (result.hibernated.length > 0) {
      this.notifyChanged();
    }
    return result;
  }
  // 【補足】定期メンテナンスの 1 回分。supervisor-runner.ts の setInterval から呼ばれる。
  // 1. アイドルセッションを休止させる。
  // 2. 自動終了の条件（shouldAutoExitAfterHibernation）を満たし始めた時刻を記録し、
  //    その状態が猶予時間（autoExitGraceMs）続いたら onShutdown を呼んでスーパーバイザーを終了させる。
  //    条件を一度でも外れたら記録をリセットする（一時的な静けさで終了しないためのデバウンス）。
  async tickIdleHibernation() {
    const policy = getHibernationPolicy(this.options);
    const hibernation = await this.hibernateIdleSessionsWithPolicy(policy);
    if (hibernation.hibernated.length > 0) {
      this.notifyChanged();
    }
    const autoExitEligible =
      !this.autoExitRequested &&
      (await this.shouldAutoExitAfterHibernation(policy));
    const nowMs = (this.options.now?.() ?? new Date()).getTime();
    if (!autoExitEligible) {
      this.autoExitEligibleSinceMs = undefined;
    } else if (this.autoExitEligibleSinceMs === undefined) {
      this.autoExitEligibleSinceMs = nowMs;
    }
    const shutdownRequested =
      autoExitEligible &&
      this.autoExitEligibleSinceMs !== undefined &&
      nowMs - this.autoExitEligibleSinceMs >= policy.autoExitGraceMs;
    if (shutdownRequested) {
      this.autoExitRequested = true;
      await this.options.onShutdown?.();
    }
    return {
      ...hibernation,
      shutdownRequested: shutdownRequested || this.autoExitRequested,
    };
  }

  // 【補足】休止処理の本体。休止 = ワーカー（PTY ホスト）を終了させてメモリ等を解放し、
  // 状態を 'hibernated' として記録すること。次にアタッチや send があれば --resume で再起動して復帰する。
  // 各セッションについて:
  // 1. removing は削除を完了させ、adopting / ホストなしのものは修復処理（refreshMissingWorkerState）だけ行って対象外。
  // 2. アタッチ中・保留入力あり・停止中・アイドル条件未達（canHibernateSession）なら対象外。
  // 3. ロック内で条件を再確認し、ピン留め（休止させない指定）も一覧を厳密に読んで確認する。
  // 4. 'hibernating' を記録 → 最新状態で再々確認 → ホスト停止 → 'hibernated' を記録。
  //    途中で条件が崩れたら 'alive' に戻す（ロールバック）。
  // スナップショット取得からロック取得までの間に状態が変わりうるため、確認を何度も繰り返している。
  // `ReturnType<typeof getHibernationPolicy>` は「関数の戻り値の型」を取り出す TypeScript の型演算。
  private async hibernateIdleSessionsWithPolicy(
    policy: ReturnType<typeof getHibernationPolicy>,
  ): Promise<AgentViewSupervisorHibernationResult> {
    const snapshots = await listAgentViewSessionSnapshots(this.store);
    const nowMs = (this.options.now?.() ?? new Date()).getTime();
    const hibernated: string[] = [];
    for (const snapshot of snapshots) {
      if (snapshot.state.ownership === 'removing') {
        await this.finishRemovingSession(snapshot.sessionId).catch(() => {});
        continue;
      }
      if (snapshot.state.ownership === 'adopting') {
        await this.workers.refreshMissingWorkerState(snapshot.state);
        continue;
      }
      const host = this.workers.get(snapshot.sessionId);
      if (!host) {
        await this.workers.refreshMissingWorkerState(snapshot.state);
        continue;
      }
      if (
        this.hasLiveAttach(snapshot.sessionId) ||
        this.hasPendingWorkerInputControl(snapshot.sessionId) ||
        this.hasPendingWorkerStopControl(snapshot.sessionId) ||
        !canHibernateSession(snapshot, nowMs, policy.idleMs)
      ) {
        continue;
      }

      const didHibernate = await this.withPromptQueueLock(
        snapshot.sessionId,
        () =>
          this.workers.withHostSetupLock(snapshot.sessionId, async () => {
            // Re-check inside the lock: a concurrent dispatch or respawn
            // may have changed the session between the snapshot and now.
            //
            // 日本語
            // ロックの内側で再確認する。スナップショットの取得後に
            // 並行した起動や再起動がセッションを変更している可能性がある。
            if (
              this.workers.get(snapshot.sessionId) !== host ||
              this.hasLiveAttach(snapshot.sessionId) ||
              this.hasPendingWorkerInputControl(snapshot.sessionId) ||
              this.hasPendingWorkerStopControl(snapshot.sessionId)
            ) {
              return false;
            }
            // Re-verify the pin inside the lock: the snapshot's rosterEntry
            // comes from a soft-fail join, so a transient roster read error
            // must not silently void the user's keep-alive opt-out. An
            // unreadable or corrupt roster fails closed (skip this
            // candidate).
            //
            // 日本語
            // ロックの内側でピン留めを再確認する。スナップショットの rosterEntry は
            // 読み取りの失敗を許容する結合で得られるため、一時的に一覧を読めなくても
            // ユーザーがセッションを稼働させ続ける指定を暗黙に無効化してはいけない。
            // 一覧を読めないか内容が壊れている場合は安全のため続行せず、
            // この休止候補をスキップする。
            let roster;
            try {
              roster = await readAgentViewRosterStrict(this.store);
            } catch {
              return false;
            }
            if (
              roster.sessions.some(
                (entry) =>
                  entry.pinned &&
                  sanitizeSessionId(entry.sessionId) === snapshot.sessionId,
              )
            ) {
              return false;
            }
            this.activeHibernations.add(snapshot.sessionId);
            try {
              if (!(await markSessionHibernating(snapshot.state, this.store))) {
                return false;
              }
              const latestState = await readAgentViewSessionState(
                snapshot.sessionId,
                this.store,
              );
              const latestActivity = await readAgentViewActivity(
                snapshot.sessionId,
                this.store,
              );
              // A pin committed after the pre-hibernating roster check above
              // must not be ignored either; an unreadable roster fails closed.
              //
              // 日本語
              // 上の休止開始前チェックの後に確定したピン留めも適用する。
              // 一覧を読み取れない場合は、安全のため休止しない。
              let pinnedLate = true;
              try {
                pinnedLate = (
                  await readAgentViewRosterStrict(this.store)
                ).sessions.some(
                  (entry) =>
                    entry.pinned &&
                    sanitizeSessionId(entry.sessionId) === snapshot.sessionId,
                );
              } catch {
                // pinnedLate stays true.
                //
                // 日本語
                // pinnedLate は true のまま。
              }
              if (
                !latestState ||
                pinnedLate ||
                latestState.sessionState === 'stopped' ||
                latestState.sessionState === 'working' ||
                latestState.processState !== 'hibernating' ||
                this.hasLiveAttach(snapshot.sessionId) ||
                this.hasPendingWorkerInputControl(snapshot.sessionId) ||
                this.hasPendingWorkerStopControl(snapshot.sessionId) ||
                hasPendingPrompt(latestActivity) ||
                // Re-run the idle-window freshness check against the re-read
                // record: activity a worker reported since the pre-lock
                // snapshot makes hibernating now cost the user a respawn.
                //
                // 日本語
                // 読み直したレコードで、アイドル時間の条件を再確認する。
                // ロック取得前のスナップショット以降にワーカーからアクティビティの報告があれば、
                // ここで休止するとユーザーはワーカーを再起動することになる。
                (latestActivity?.lastActivityAt !== undefined &&
                  nowMs - Date.parse(latestActivity.lastActivityAt) <
                    policy.idleMs)
              ) {
                if (latestState?.processState === 'hibernating') {
                  // Flip back inside the queued mutation: a concurrent stop
                  // verdict enqueued between the re-read above and this
                  // rollback must not be re-asserted away by a stale snapshot.
                  //
                  // 日本語
                  // キューに入れた更新の中で状態を戻す。上で読み直してから
                  // このロールバックまでの間に停止結果がキューに入った場合、
                  // 古いスナップショットをそのまま書き戻すと停止結果を消してしまう。
                  await patchAgentViewSessionStateIf(
                    snapshot.sessionId,
                    (existing) =>
                      existing.processState === 'hibernating'
                        ? {
                            processState: 'alive',
                            updatedAt: new Date().toISOString(),
                          }
                        : undefined,
                    this.store,
                  );
                }
                return false;
              }
              try {
                await this.workers.shutdownHost(snapshot.sessionId, host);
              } catch {
                await patchAgentViewSessionStateIf(
                  snapshot.sessionId,
                  (existing) =>
                    existing.processState === 'hibernating'
                      ? {
                          processState: 'alive',
                          updatedAt: new Date().toISOString(),
                        }
                      : undefined,
                  this.store,
                );
                return false;
              }
              return markSessionHibernated(snapshot.state, this.store);
            } finally {
              this.activeHibernations.delete(snapshot.sessionId);
            }
          }),
      );
      if (didHibernate) {
        hibernated.push(snapshot.sessionId);
      }
    }

    return { hibernated };
  }

  // 【補足】スーパーバイザーが自動終了してよいかを判定する。条件はすべて満たす必要がある:
  // - ポリシーで autoExit が有効。
  // - 購読者もアタッチ中のクライアントもいない（閉じたソケットは先に掃除する）。
  // - adopt 中・削除中のセッションがない。
  // - セッションが 1 つ以上あり、管理下のすべてが生存状態でない（休止済み・終了済みなど）。
  private async shouldAutoExitAfterHibernation(
    policy: ReturnType<typeof getHibernationPolicy>,
  ): Promise<boolean> {
    if (!policy.autoExit) {
      return false;
    }
    pruneClosedSockets(this.subscribers);
    pruneClosedSocketMap(this.attachSockets);
    if (this.subscribers.size > 0 || this.attachSockets.size > 0) {
      return false;
    }

    const states = await listAgentViewSessionStates(this.store);
    // An adoption in flight launches a detached host and waits for ready; do
    // not auto-exit underneath it.
    //
    // 日本語
    // 進行中の adopt は切り離したホストを起動し、準備完了を待っている。
    // その途中でデーモンを自動終了しない。
    if (
      states.some(
        (state) =>
          state.ownership === 'adopting' || state.ownership === 'removing',
      )
    ) {
      return false;
    }
    const managed = states.filter((state) => state.ownership === 'managed');
    return (
      states.length > 0 &&
      managed.every((state) => !isAliveProcessState(state.processState))
    );
  }

  // 【補足】アタッチ確立後の双方向転送を行う。処理の流れ:
  // 1. 中断シグナル（AbortController）を用意し、ソケットのクローズかホスト終了で abort する。
  //    abort が bridgeAgentViewTerminal（terminal-bridge.ts）への「デタッチせよ」の合図になる。
  // 2. リースの TTL が切れないよう定期的にハートビートする（unref でこのタイマーがプロセス終了を妨げないようにする）。
  // 3. ホストやリースが入れ替わっていないことを確認し、成功応答（リース情報付き）を 1 行 JSON で返す。
  // 4. ワーカーに再描画（redraw）を依頼し、ソケットを stdin/stdout として PTY とつなぐ。
  // 5. finally で後片付け。自分が現在のアタッチである場合だけ detached を記録しソケットを閉じる。
  private async attachSessionStream(
    sessionId: string,
    socket: Socket,
    requestId: string,
    prepared: PreparedAttach,
  ): Promise<void> {
    const { host, lease } = prepared;

    const controller = new AbortController();
    if (socket.destroyed) {
      controller.abort();
    }
    socket.once('close', () => controller.abort());
    void host.exited
      .catch(() => {})
      .finally(() => {
        controller.abort();
      });
    const heartbeat = setInterval(() => {
      this.attachLeases.heartbeat(sessionId, lease.leaseId);
    }, DEFAULT_ATTACH_LEASE_HEARTBEAT_MS);
    heartbeat.unref?.();
    let bridged = false;
    let propagatingError = false;
    try {
      if (
        controller.signal.aborted ||
        this.workers.get(sessionId) !== host ||
        this.attachLeases.get(sessionId)?.leaseId !== lease.leaseId
      ) {
        return;
      }
      await writeAttachState(sessionId, 'attached', this.store);
      this.attachSockets.set(sessionId, socket);
      socket.write(
        `${JSON.stringify({
          id: requestId,
          ok: true,
          result: { sessionId, lease },
        })}\n`,
      );
      this.queueWorkerRedraw(sessionId);
      bridged = true;
      await bridgeAgentViewTerminal({
        stdin: socket,
        stdout: socket,
        pty: host,
        detachSignal: controller.signal,
      });
    } catch (error) {
      propagatingError = true;
      throw error;
    } finally {
      clearInterval(heartbeat);
      const wasCurrent = this.attachSockets.get(sessionId) === socket;
      if (wasCurrent) {
        this.attachSockets.delete(sessionId);
      }
      const released = this.attachLeases.release(sessionId, lease.leaseId);
      if (released && (wasCurrent || !bridged)) {
        // Identity-guarded like the map deletion: a superseded bridge's
        // teardown must not flip the persisted state to detached under a
        // live attach.
        //
        // 日本語
        // マップから削除する場合と同様に、同じブリッジかどうかを確認する。
        // 交代前のブリッジを片付けるときに、その後の接続が生きていれば
        // 永続化した状態を切断済みに戻してはいけない。
        try {
          await writeAttachState(sessionId, 'detached', this.store);
        } catch {
          // Best-effort: a store error during detach must not mask
          // the original error from the try block.
          //
          // 日本語
          // 切断は可能な範囲で行う。ストアのエラーが発生しても、
          // try ブロックで起きた元のエラーを覆い隠さない。
        }
        if (bridged || !propagatingError) {
          socket.end();
        }
      }
      // Pre-bridge failure: leave the socket open so the RPC layer can
      // deliver the structured error envelope instead of a bare EOF.
      //
      // 日本語
      // ブリッジの確立前に失敗したら、ソケットは開いたままにする。
      // RPC 層から、単なる EOF ではなく構造化されたエラー応答を送れるようにする。
    }
  }

  // 【補足】ワーカーへ画面の再描画を依頼する制御メッセージを積む。アタッチ直後に
  // クライアント端末に現在の画面を表示させるため。sequence は単調増加の通番。
  private queueWorkerRedraw(sessionId: string): void {
    const events = this.pendingWorkerControls.get(sessionId) ?? [];
    events.push({
      type: 'redraw',
      sequence: this.nextSequence(),
      at: new Date().toISOString(),
    });
    this.pendingWorkerControls.set(sessionId, events);
  }

  // 【補足】ワーカーへ正常停止を依頼する制御メッセージを積む。stop() が WorkerRegistry.stopSession() に渡す
  // コールバックと、コンストラクターで WorkerRegistry に渡す「停止制御の投入」コールバックの両方から呼ばれる。
  private queueWorkerStop(sessionId: string): void {
    const events = this.pendingWorkerControls.get(sessionId) ?? [];
    events.push({
      type: 'stop',
      sequence: this.nextSequence(),
      at: new Date().toISOString(),
    });
    this.pendingWorkerControls.set(sessionId, events);
  }

  // 【補足】プロンプトをセッションへ送る入口（send / dispatch から呼ばれる）。プロンプトキューのロック内で実行する。
  private async queuePromptForSession(
    sessionId: string,
    text: string,
  ): Promise<void> {
    return this.withPromptQueueLock(sessionId, async () => {
      await this.queuePromptForSessionLocked(sessionId, text);
    });
  }

  // 【補足】プロンプト投入の本体（ロック保持前提）。手順:
  // 1. 他所でアタッチ中なら拒否（アタッチ中は利用者が直接端末で入力するため）。
  // 2. 停止・失敗済みなら再起動し、ワーカー消失状態を修復、古い保留プロンプトを掃除する。
  // 3. 前のプロンプトの応答待ちなら拒否、追加入力を受け付けられる状態でなければ拒否。
  // 4. ホストが無ければ再接続、無理なら再起動（休止からの復帰もここで起こる）。
  // 5. ホスト準備ロック内で再確認したうえで、activity にキュー済みプロンプトを永続化し、
  //    メモリ上の制御キューに prompt を積む。ワーカーは workerControl のポーリングで受け取る。
  // 永続化しておくことで、スーパーバイザーが再起動しても未配達のプロンプトを配達できる。
  private async queuePromptForSessionLocked(
    sessionId: string,
    text: string,
  ): Promise<void> {
    let state = await readAgentViewSessionState(sessionId, this.store);
    if (!state) {
      throw new Error(`No Agent View session found for ${sessionId}.`);
    }
    if (state.attachState === 'attached') {
      state = await this.detachIfAttachIsStale(state);
    }
    if (state.attachState === 'attached' || this.hasLiveAttach(sessionId)) {
      throw new Error(
        `Agent View session ${sessionId} is currently attached elsewhere.`,
      );
    }

    const respawnedStoppedOrFailed =
      await this.workers.respawnStoppedOrFailedSessionIfNeeded(sessionId);
    if (respawnedStoppedOrFailed) {
      state = await readAgentViewSessionState(sessionId, this.store);
      if (!state) {
        throw new Error(`No Agent View session found for ${sessionId}.`);
      }
    }
    // Heal a dead-but-non-terminal session (e.g. persisted 'working' after a
    // daemon restart) so its orphaned pending-prompt marker can be cleared.
    //
    // 日本語
    // ワーカーが終了していてもセッションが終端状態でない場合（デーモン再起動後も
    // 'working' が残る場合など）は状態を修復し、残留したプロンプトのマーカーを消せるようにする。
    state = await this.workers.refreshMissingWorkerState(state);

    const storedActivity = await readAgentViewActivity(sessionId, this.store);
    const activity = await clearStalePendingPromptIfNeeded(
      state,
      storedActivity,
      this.store,
      this.hasPendingWorkerInputControl(sessionId),
    );
    if (
      hasPendingPrompt(activity) ||
      this.hasPendingWorkerInputControl(sessionId)
    ) {
      throw new Error(
        `Agent View session ${sessionId} is waiting for the previous response.`,
      );
    }
    if (
      !respawnedStoppedOrFailed &&
      !canAgentViewQueueFollowUp(state, activity)
    ) {
      throw new Error(
        `Agent View session ${sessionId} is not ready for follow-up.`,
      );
    }

    if (!this.workers.has(sessionId)) {
      await this.workers.reconnectSessionHost(sessionId);
    }
    if (!this.workers.has(sessionId)) {
      await this.workers.respawnSession(sessionId);
    }

    await this.workers.withHostSetupLock(sessionId, async () => {
      state = await readAgentViewSessionState(sessionId, this.store);
      if (!state) {
        throw new Error(`No Agent View session found for ${sessionId}.`);
      }
      if (state.attachState === 'attached') {
        state = await this.detachIfAttachIsStale(state);
      }
      if (state.attachState === 'attached' || this.hasLiveAttach(sessionId)) {
        throw new Error(
          `Agent View session ${sessionId} is currently attached elsewhere.`,
        );
      }
      if (
        state.processState === 'hibernating' ||
        state.processState === 'hibernated'
      ) {
        throw new Error(
          `Agent View session ${sessionId} is not ready for follow-up.`,
        );
      }

      const now = new Date().toISOString();
      const promptId = randomUUID();
      const latestActivity = await readAgentViewActivity(sessionId, this.store);
      await writeAgentViewActivity(
        sessionId,
        {
          schemaVersion: 1,
          ...getQueuedPromptActivityPatch(text, promptId, now),
          lastActivityAt: now,
          capabilities:
            latestActivity?.capabilities ?? activity?.capabilities ?? [],
        },
        this.store,
      );
      const events = this.pendingWorkerControls.get(sessionId) ?? [];
      events.push({
        type: 'prompt',
        sequence: this.nextSequence(),
        promptId,
        text,
        at: now,
      });
      this.pendingWorkerControls.set(sessionId, events);
    });
  }

  // 【補足】プロンプトキュー用の非同期ロック。仕組みは withAttachSetupLock と同じ（Promise チェーンで直列化）。
  // prompt/answer の投入、state イベントの適用、stop/kill/respawn などを同一セッション内で順番に実行させる。
  private async withPromptQueueLock<T>(
    sessionId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    const previous = this.promptQueues.get(sessionId) ?? Promise.resolve();
    const current = previous.then(action, action);
    const queued = current
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.promptQueues.get(sessionId) === queued) {
          this.promptQueues.delete(sessionId);
        }
      });
    this.promptQueues.set(sessionId, queued);
    return current;
  }

  // 【補足】回答（answer）を送る入口。プロンプトキューのロック内で実行する。
  private async queueAnswerForSession(
    sessionId: string,
    text: string,
  ): Promise<void> {
    return this.withPromptQueueLock(sessionId, async () => {
      await this.queueAnswerForSessionLocked(sessionId, text);
    });
  }

  // 【補足】回答投入の本体。セッションが needs_input（入力待ち）であることが前提。
  // - 「ソフトな質問」（soft_question、会話上の問いかけ）への回答は通常のプロンプトとして送る。
  // - それ以外（承認待ちなどのブロッキング入力）は、待っている内容が投入時と同じか
  //   （updatedAt / lastActivityAt / waitingFor / inputKind が変わっていないか）を確認してから answer を積む。
  //   別の質問に対して誤って回答が届くのを防ぐため（楽観的な同時実行制御）。
  private async queueAnswerForSessionLocked(
    sessionId: string,
    text: string,
  ): Promise<void> {
    let state = await readAgentViewSessionState(sessionId, this.store);
    if (!state) {
      throw new Error(`No Agent View session found for ${sessionId}.`);
    }
    if (state.attachState === 'attached') {
      state = await this.detachIfAttachIsStale(state);
    }
    if (state.attachState === 'attached') {
      throw new Error(
        `Agent View session ${sessionId} is currently attached elsewhere.`,
      );
    }
    if (state.sessionState !== 'needs_input') {
      throw new Error(
        `Agent View session ${sessionId} is not waiting for input.`,
      );
    }

    const now = new Date().toISOString();
    const activity = await readAgentViewActivity(sessionId, this.store);
    const inputStateUpdatedAt = state.updatedAt;
    if (getAgentViewActivityInputState(activity) === 'soft_question') {
      await this.queuePromptForSessionLocked(sessionId, text);
      return;
    }
    if (!this.workers.has(sessionId)) {
      await this.workers.reconnectSessionHost(sessionId);
    }
    if (!this.workers.has(sessionId)) {
      throw new Error(`Agent View session ${sessionId} is not running.`);
    }
    state = await readAgentViewSessionState(sessionId, this.store);
    const latestActivity = await readAgentViewActivity(sessionId, this.store);
    if (!state) {
      throw new Error(`No Agent View session found for ${sessionId}.`);
    }
    if (state.attachState === 'attached') {
      state = await this.detachIfAttachIsStale(state);
    }
    if (state.attachState === 'attached' || this.hasLiveAttach(sessionId)) {
      throw new Error(
        `Agent View session ${sessionId} is currently attached elsewhere.`,
      );
    }
    if (
      state.sessionState !== 'needs_input' ||
      state.updatedAt !== inputStateUpdatedAt ||
      latestActivity?.lastActivityAt !== activity?.lastActivityAt ||
      latestActivity?.waitingFor !== activity?.waitingFor ||
      latestActivity?.inputKind !== activity?.inputKind
    ) {
      throw new Error(
        `Agent View session ${sessionId} is no longer waiting for the same input.`,
      );
    }
    if (this.hasPendingWorkerInputControl(sessionId)) {
      throw new Error(
        `Agent View session ${sessionId} is waiting for the previous response.`,
      );
    }
    // Touch the activity record before pushing the in-memory control: if
    // this write fails the RPC rejects with no side effects, and a retry
    // still passes the pending-answer checks. Queued answers are
    // intentionally ephemeral — the in-memory control is their only record.
    //
    // 日本語
    // メモリ内の制御メッセージを追加する前にアクティビティレコードを更新する。
    // 書き込みに失敗した場合、RPC は副作用を残さず失敗し、
    // 再試行時も回答待ちのチェックを通過する。待機中の回答は意図的に永続化せず、
    // メモリ内の制御メッセージだけに記録する。
    await writeAgentViewActivity(
      sessionId,
      {
        schemaVersion: 1,
        lastActivityAt: now,
        capabilities: activity?.capabilities ?? [],
      },
      this.store,
    );
    const events = this.pendingWorkerControls.get(sessionId) ?? [];
    events.push({
      type: 'answer',
      sequence: this.nextSequence(),
      text,
      at: now,
    });
    this.pendingWorkerControls.set(sessionId, events);
  }

  // 【補足】ワーカーへ未配達の入力（prompt / answer）があるか。あれば休止させない・新しい入力を拒否するなどの判断に使う。
  private hasPendingWorkerInputControl(sessionId: string): boolean {
    return (this.pendingWorkerControls.get(sessionId) ?? []).some(
      (event) => event.type === 'prompt' || event.type === 'answer',
    );
  }

  // 【補足】未配達の停止依頼があるか。あれば正常停止が進行中とみなし、強制終了や結果の上書きを避ける。
  private hasPendingWorkerStopControl(sessionId: string): boolean {
    return (this.pendingWorkerControls.get(sessionId) ?? []).some(
      (event) => event.type === 'stop',
    );
  }

  // 【補足】現在アタッチ中か。ソケットが登録済み、またはリースが有効（準備中を含む）なら true。
  private hasLiveAttach(sessionId: string): boolean {
    return (
      this.attachSockets.has(sessionId) ||
      this.attachLeases.get(sessionId) !== undefined
    );
  }

  // 【補足】永続化された attachState が attached/attaching なのに、メモリ上にソケットもリースも無い場合
  // （例: スーパーバイザーがアタッチ中にクラッシュして再起動した）に、状態を detached に直す。
  // 修正後の状態を返す。そうでなければ入力をそのまま返す。
  private async detachIfAttachIsStale(
    state: AgentViewSessionStateFile,
  ): Promise<AgentViewSessionStateFile> {
    if (
      (state.attachState !== 'attached' && state.attachState !== 'attaching') ||
      this.attachSockets.has(state.sessionId) ||
      this.attachLeases.get(state.sessionId)
    ) {
      return state;
    }
    // Patch only the owned field through the queued mutation: re-asserting
    // a whole stale snapshot here would erase a concurrent exit verdict.
    // Keep the original updatedAt: clearing a stale attach flag is a
    // reconciliation, not a lifecycle change — bumping it would reset the
    // clock isStaleStartingState uses to recover a stuck starting session.
    //
    // 日本語
    // キューに入れた更新で、ここが担当するフィールドだけを書き換える。
    // 古いスナップショットを丸ごと書き戻すと、並行して確定した終了結果が消えてしまう。
    // 元の updatedAt を保持する。古い接続フラグのクリアは記録の整合を取る処理で、
    // ライフサイクルの変更ではない。時刻を更新してしまうと、
    // isStaleStartingState が起動途中で止まったセッションを復旧するための起点が変わってしまう。
    await patchAgentViewSessionState(
      state.sessionId,
      { attachState: 'detached' },
      this.store,
    );
    this.notifyChanged();
    return { ...state, attachState: 'detached' };
  }
}

// 【補足】セッションごとの PTY ホスト（ワーカーを動かす子プロセス）のハンドルとライフサイクルを管理するクラス。
// 責務: ホストの登録・取得、起動（launch）、再接続（reconnect）、停止・強制終了・退役（retire）、
// 再起動（respawn）、ready 待ちの管理、停止のフォールバック（猶予後の強制終了）、
// ホスト終了の監視と状態ファイルへの反映（refreshMissingWorkerState）。
// フィールド:
// - ptyHosts: セッション ID → ホストハンドル（このスーパーバイザーが現在つかんでいるもの）。
// - hostSetupQueues: ホストの起動・停止を直列化するセッション単位の非同期ロック。
// - pendingWorkerReady / bootGeneration: ready 待ちと起動の世代番号。
// - stopFallbacks: 正常停止を依頼したホストに対する、強制終了用タイマー。
class WorkerRegistry {
  private readonly ptyHosts = new Map<string, AgentViewPtyHostHandle>();
  private readonly hostSetupQueues = new Map<string, Promise<void>>();
  private readonly pendingWorkerReady = new Map<
    string,
    AgentViewWorkerReadyWaiter
  >();
  private readonly bootGeneration = new Map<string, number>();
  private readonly stopFallbacks = new Map<
    string,
    { host: AgentViewPtyHostHandle; timeout: NodeJS.Timeout }
  >();

  constructor(
    private readonly options: AgentViewSupervisorProcessOptions,
    private readonly onChanged: () => void,
    private readonly onHostReleased: (sessionId: string) => void,
    private readonly preserveQueuedInputControls: (sessionId: string) => void,
    private readonly hasPendingStopControl: (sessionId: string) => boolean,
    private readonly hasLiveAttach: (sessionId: string) => boolean,
    private readonly queueStop: (sessionId: string) => void,
    private readonly isHibernationInProgress: (sessionId: string) => boolean,
  ) {}

  private get store(): AgentViewStoreOptions {
    return storeOptions(this.options);
  }

  has(sessionId: string): boolean {
    return this.ptyHosts.has(sessionId);
  }

  get(sessionId: string): AgentViewPtyHostHandle | undefined {
    return this.ptyHosts.get(sessionId);
  }

  // 【補足】ホストを登録し、終了監視（trackHostExit）を開始する。別のホストが既に登録されていれば
  // 二重起動のバグなので例外にする（同じホストの再登録は許可）。
  set(sessionId: string, host: AgentViewPtyHostHandle): void {
    const previous = this.ptyHosts.get(sessionId);
    if (previous && previous !== host) {
      throw new Error(
        `Agent View session ${sessionId} already has a registered PTY host.`,
      );
    }
    this.ptyHosts.set(sessionId, host);
    this.trackHostExit(sessionId, host);
  }

  async stopSession(sessionId: string, queueStop: () => void): Promise<void> {
    return this.withHostSetupLock(sessionId, () =>
      this.stopSessionLocked(sessionId, queueStop),
    );
  }

  // 【補足】正常停止の本体。ready 待ちがあれば停止エラーで打ち切る。
  // - ホストがあれば: stop 制御を積み、猶予後の強制終了タイマーを仕掛け、状態を stopped（プロセスは alive）にする。
  //   実際のプロセス終了は trackHostExit が検知して exited を記録する。
  // - ホストが無ければ: 保存済み PID のプロセスがまだ生きている場合は、本当に自分のワーカーか確認できないので
  //   誤って他プロセスへシグナルを送らないよう例外にする。生きていなければ PID を消して exited とする。
  private async stopSessionLocked(
    sessionId: string,
    queueStop: () => void,
  ): Promise<void> {
    const host = await this.getOrReconnectSessionHostLocked(sessionId);
    const generation = this.bootGeneration.get(sessionId);
    this.rejectPendingWorkerReady(
      sessionId,
      new AgentViewSessionStoppedError(sessionId, 'worker'),
      generation,
    );
    if (host) {
      queueStop();
      this.scheduleStopFallback(sessionId, host);
      await markStoppedSession(sessionId, this.store, 'alive');
      return;
    }
    const storedWorker = await readAgentViewWorkerForLiveness(
      sessionId,
      this.store,
    );
    if (
      [storedWorker?.hostPid, storedWorker?.workerPid].some(
        (pid) => pid !== undefined && isPidRunning(pid),
      )
    ) {
      throw new Error(
        `Agent View session ${sessionId} has a stored worker whose identity cannot be verified.`,
      );
    }
    await clearAgentViewWorkerPids(sessionId, this.store);
    await markStoppedSession(sessionId, this.store, 'exited');
  }

  async killSession(
    sessionId: string,
    signal: NodeJS.Signals = 'SIGTERM',
  ): Promise<void> {
    return this.withHostSetupLock(sessionId, () =>
      this.killSessionLocked(sessionId, signal),
    );
  }

  // 【補足】強制終了の本体。ホストがあれば指定シグナルで終了させ、無ければ残存プロセスが無いことを確認して
  // 制御キューを消す。最後に stopped + exited を記録する。
  private async killSessionLocked(
    sessionId: string,
    signal: NodeJS.Signals,
  ): Promise<void> {
    const host = await this.getOrReconnectSessionHostLocked(sessionId);
    if (host) {
      await this.retireSessionHost(sessionId, host, false, signal);
    } else {
      await this.ensureNoStoredWorkerProcess(sessionId);
      this.onHostReleased(sessionId);
    }
    await markStoppedSession(sessionId, this.store, 'exited');
  }

  // 【補足】セッションのホストを退役させる（remove から呼ばれる）。kill と同様だが既定のシグナルで終了させる。
  async retireSessionLocked(sessionId: string): Promise<void> {
    const host = await this.getOrReconnectSessionHostLocked(sessionId);
    if (host) {
      await this.retireSessionHost(sessionId, host);
    } else {
      await this.ensureNoStoredWorkerProcess(sessionId);
      this.onHostReleased(sessionId);
    }
    await markStoppedSession(sessionId, this.store, 'exited');
  }

  // 【補足】特定のホストを終了させ、登録から外す共通処理。
  // - preserveInput=true（respawn 時）なら、未配達の prompt/answer を後継ワーカーへ引き継ぐ。
  // - 終了を確認できない（unreachable）場合は、状態を壊さないよう例外にする。
  // - 登録中のホストが引数と同一のときだけ登録解除・PID 消去を行う（既に新しいホストに替わっていれば触らない）。
  async retireSessionHost(
    sessionId: string,
    host: AgentViewPtyHostHandle,
    preserveInput = false,
    signal?: NodeJS.Signals,
  ): Promise<void> {
    const generation = this.bootGeneration.get(sessionId);
    this.rejectPendingWorkerReady(
      sessionId,
      new AgentViewSessionStoppedError(sessionId, 'worker'),
      generation,
    );
    const exit = await terminatePtyHost(sessionId, host, signal);
    if (exit.kind === 'unreachable') {
      throw new Error(
        `Agent View session ${sessionId} host became unreachable before its exit was confirmed.`,
      );
    }
    if (this.ptyHosts.get(sessionId) === host) {
      this.clearStopFallback(sessionId, host);
      this.ptyHosts.delete(sessionId);
      await clearAgentViewWorkerPids(sessionId, this.store);
      if (preserveInput) {
        this.preserveQueuedInputControls(sessionId);
      } else {
        this.onHostReleased(sessionId);
      }
    }
  }

  async shutdownHost(
    sessionId: string,
    host: AgentViewPtyHostHandle,
  ): Promise<void> {
    await this.retireSessionHost(sessionId, host);
  }

  // 【補足】登録中の全ホストを並行して停止する（スーパーバイザー終了時）。戻り値は対象セッション数。
  async shutdownAll(): Promise<number> {
    const sessionIds = Array.from(this.ptyHosts.keys());
    await Promise.allSettled(
      sessionIds.map((sessionId) =>
        this.withHostSetupLock(sessionId, async () => {
          const host = this.ptyHosts.get(sessionId);
          if (!host) return;
          await this.shutdownHost(sessionId, host);
          await markStoppedSession(sessionId, this.store, 'exited');
        }),
      ),
    );
    return sessionIds.length;
  }

  // 【補足】PTY ホストを起動する。resume 用の起動情報なら最新の CLI パスなどで更新してから起動する。
  // テストでは options.launchPtyHost の差し替え実装が使われる。本番は pty-host-process.ts の
  // launchAgentViewPtyHostProcess() が、独立した子プロセスとしてホストを起動する。
  async launchPtyHostForSupervisor(
    launchRecord: AgentViewLaunchFile,
    store: AgentViewStoreOptions,
    identity?: AgentViewPtyHostIdentity,
  ): Promise<AgentViewPtyHostHandle> {
    const launch = await refreshStoredResumeWorkerLaunchIfNeeded(
      launchRecord,
      store,
    );
    if (this.options.launchPtyHost) {
      return this.options.launchPtyHost(launch);
    }
    return launchAgentViewPtyHostProcess(launch, {
      ...store,
      ...(identity ? { identity } : {}),
    });
  }

  // 【補足】ホストの識別情報（ID・接続先エンドポイント・認証トークン）を事前に作る。
  // 起動前に保存しておくことで、スーパーバイザーが再起動してもホストへ再接続できる。テスト用の差し替え時は作らない。
  createHostIdentity(sessionId: string): AgentViewPtyHostIdentity | undefined {
    return this.options.launchPtyHost
      ? undefined
      : createAgentViewPtyHostIdentity(sessionId, this.store);
  }

  // 【補足】ワーカーの ready を待つ Promise を作る。手順:
  // 0. ready を待たない設定（shouldWaitForWorkerReady が偽、主にテスト用の差し替え時）なら即座に解決済みの Promise を返す。
  // 1. 既存の待機者がいれば「置き換えられた」エラーで打ち切る。
  // 2. 起動の世代番号を 1 増やす。
  // 3. タイムアウト付きの待機者を登録する。resolve/reject はタイマーの解除も兼ねる。
  // `new Promise((resolve, reject) => ...)` は、コールバック型の処理を Promise に変換する定番の書き方。
  waitForWorkerReadyIfNeeded(
    sessionId: string,
    expectedCwd: string,
  ): Promise<void> {
    if (!shouldWaitForWorkerReady(this.options)) {
      return Promise.resolve();
    }

    this.rejectPendingWorkerReady(
      sessionId,
      new Error(`Agent View worker ${sessionId} was superseded before ready.`),
    );

    const generation = (this.bootGeneration.get(sessionId) ?? 0) + 1;
    this.bootGeneration.set(sessionId, generation);

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingWorkerReady.delete(sessionId);
        reject(
          new Error(
            `Agent View worker ${sessionId} did not report ready before timeout.`,
          ),
        );
      }, this.options.workerReadyTimeoutMs ?? DEFAULT_WORKER_READY_TIMEOUT_MS);
      timeout.unref?.();
      this.pendingWorkerReady.set(sessionId, {
        expectedCwd: resolveSessionCwd(expectedCwd),
        timeout,
        generation,
        resolve: () => {
          clearTimeout(timeout);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timeout);
          reject(error);
        },
      });
    });
  }

  hasPendingWorkerReady(sessionId: string): boolean {
    return this.pendingWorkerReady.has(sessionId);
  }

  getBootGeneration(sessionId: string): number | undefined {
    return this.bootGeneration.get(sessionId);
  }

  // 【補足】届いた ready イベントが、現在の待機者に対応するものか検証する。
  // 世代番号の不一致や作業ディレクトリ（cwd）の不一致なら待機者を失敗させ、例外を投げる。
  // `Extract<Union, { type: 'ready' }>` はユニオン型から type が 'ready' の型だけを取り出す型演算。
  validatePendingWorkerReady(
    event: Extract<AgentViewWorkerEvent, { type: 'ready' }>,
    expectedGeneration?: number | null,
  ): void {
    const waiter = this.pendingWorkerReady.get(event.sessionId);
    if (!waiter) return;
    if (
      expectedGeneration !== undefined &&
      waiter.generation !== expectedGeneration
    ) {
      throw new Error(
        `Agent View worker ${event.sessionId} reported ready for a stale generation.`,
      );
    }

    const actualCwd = resolveSessionCwd(event.cwd);
    if (actualCwd !== waiter.expectedCwd) {
      const error = new Error(
        `Agent View worker ${event.sessionId} reported cwd ${actualCwd}, expected ${waiter.expectedCwd}.`,
      );
      this.pendingWorkerReady.delete(event.sessionId);
      waiter.reject(error);
      throw error;
    }
  }

  // 【補足】ready 待ちを成功で完了させる。世代番号が指定され、待機者の世代と違えば何もしない
  // （古い起動に対する ready で新しい待機者を完了させないため）。
  // 引数の `number | null` と省略（undefined）は区別される: undefined は「世代を問わない」、
  // null は「ready 受信時点で待機者がいなかった」ことを表し、どの世代とも一致しない。
  resolvePendingWorkerReady(
    sessionId: string,
    expectedGeneration?: number | null,
  ): void {
    const waiter = this.pendingWorkerReady.get(sessionId);
    if (!waiter) return;
    if (
      expectedGeneration !== undefined &&
      waiter.generation !== expectedGeneration
    ) {
      return;
    }
    this.pendingWorkerReady.delete(sessionId);
    waiter.resolve();
  }

  // 【補足】ready 待ちを失敗で完了させる。世代番号の扱いは resolvePendingWorkerReady と同じ。
  // unknown 型のエラーは Error に包んでから渡す（TypeScript の catch 句の値は unknown 型のため）。
  rejectPendingWorkerReady(
    sessionId: string,
    error: unknown,
    expectedGeneration?: number | null,
  ): void {
    const waiter = this.pendingWorkerReady.get(sessionId);
    if (!waiter) return;
    if (
      expectedGeneration !== undefined &&
      waiter.generation !== expectedGeneration
    ) {
      return;
    }
    this.pendingWorkerReady.delete(sessionId);
    waiter.reject(error instanceof Error ? error : new Error(String(error)));
  }

  async reconnectSessionHost(sessionId: string): Promise<boolean> {
    return this.withHostSetupLock(sessionId, () =>
      this.reconnectSessionHostLocked(sessionId),
    );
  }

  // 【補足】保存済みのホスト接続先（hostEndpoint）と認証トークンを使い、既に動いている PTY ホストへ再接続する。
  // スーパーバイザーが再起動（keepWorkers 付きの shutdown やクラッシュ）した後でも、
  // ワーカーを止めずに管理を取り戻すための仕組み。expectedHostId で別ホストへの誤接続を防ぐ。
  // 成功したら true、接続先が無いか接続に失敗したら false。
  async reconnectSessionHostLocked(sessionId: string): Promise<boolean> {
    if (this.ptyHosts.has(sessionId)) {
      return true;
    }
    const [launch, worker] = await Promise.all([
      readAgentViewLaunch(sessionId, this.store),
      readAgentViewWorker(sessionId, this.store),
    ]);
    if (!launch || !worker?.hostEndpoint) {
      return false;
    }

    try {
      const host = await connectAgentViewPtyHostProcess(
        launch,
        worker.hostEndpoint,
        worker.hostAuthToken,
        worker.hostId ? { expectedHostId: worker.hostId } : {},
      );
      this.set(sessionId, host);
      try {
        await writeAgentViewWorker(
          sessionId,
          {
            schemaVersion: 1,
            hostPid: host.pid,
            workerPid: host.workerPid,
            ...(host.hostId ? { hostId: host.hostId } : {}),
            hostEndpoint: worker.hostEndpoint,
            ...(worker.hostAuthToken
              ? { hostAuthToken: worker.hostAuthToken }
              : {}),
            protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
            platform: process.platform,
            recentOutputBytes: worker.recentOutputBytes,
          },
          this.store,
        );
      } catch {
        // The reconnected worker is already alive; do not kill it just because
        // pid bookkeeping could not be refreshed.
        //
        // 日本語
        // 再接続したワーカーはすでに稼働中なので、
        // PID の記録を更新できなかっただけで強制終了しない。
      }
      return true;
    } catch {
      return false;
    }
  }

  async getOrReconnectSessionHost(
    sessionId: string,
  ): Promise<AgentViewPtyHostHandle | undefined> {
    return this.withHostSetupLock(sessionId, () =>
      this.getOrReconnectSessionHostLocked(sessionId),
    );
  }

  // 【補足】登録済みのホストを返し、無ければ再接続を試みる。どちらも無理なら undefined。
  private async getOrReconnectSessionHostLocked(
    sessionId: string,
  ): Promise<AgentViewPtyHostHandle | undefined> {
    const existing = this.ptyHosts.get(sessionId);
    if (existing) {
      return existing;
    }
    if (await this.reconnectSessionHostLocked(sessionId)) {
      return this.ptyHosts.get(sessionId);
    }
    return undefined;
  }

  async respawnSession(
    sessionId: string,
  ): Promise<{ sessionId: string; respawned: true }> {
    return this.withHostSetupLock(sessionId, () =>
      this.respawnSessionLocked(sessionId),
    );
  }

  // 【補足】ワーカーを再起動する本体（ロック保持前提）。ワーカーは --resume 付きで起動し直されるので、
  // 会話履歴を引き継いで再開できる。処理の流れ:
  // 1. 管理下のセッションか、アタッチ中でないか、再起動を妨げる理由が無いかを確認。
  // 2. サイドバンドトークンを新しくし、resume 用の起動情報を書き直す。
  // 3. 未配達の prompt/answer は引き継ぎ、配達済みマークは外す（新ワーカーに再配達させる）。
  // 4. 旧ホストがあれば終了させて登録解除。無ければ保存済み PID のプロセスが残っていないことを確認。
  // 5. 起動前に状態を 'starting' とトークンのダイジェストを永続化 → ready 待ち登録 → ホスト起動 → PID 保存 → ready を待つ。
  // 6. 失敗したら起動したホストを片付け、失敗または停止として記録する。
  private async respawnSessionLocked(
    sessionId: string,
  ): Promise<{ sessionId: string; respawned: true }> {
    const state = await readAgentViewSessionState(sessionId, this.store);
    if (!state) {
      throw new Error(`No Agent View session found for ${sessionId}.`);
    }
    if (state.ownership !== 'managed') {
      throw new Error(`Agent View session ${sessionId} is not managed.`);
    }
    const refreshedState = await this.refreshMissingWorkerState(state, () =>
      this.reconnectSessionHostLocked(sessionId),
    );
    if (this.hasLiveAttach(sessionId)) {
      throw new Error(
        `Agent View session ${sessionId} cannot be respawned: it is currently attached.`,
      );
    }
    const activity = await readAgentViewActivity(sessionId, this.store);
    const blockReason = getRespawnBlockReason(refreshedState, activity);
    if (blockReason) {
      throw new Error(
        `Agent View session ${sessionId} cannot be respawned: ${blockReason}.`,
      );
    }
    const launch = await readAgentViewLaunch(sessionId, this.store);
    if (!launch) {
      throw new Error(`No Agent View launch record found for ${sessionId}.`);
    }
    // Rotate the worker sideband token on respawn so the replaced worker's
    // predecessor token can no longer authenticate worker-side calls.
    //
    // 日本語
    // 再起動時にワーカーのサイドバンドトークンを更新する。
    // これで交代前のワーカーのトークンでは、ワーカー側の呼び出しを認証できなくなる。
    const token = randomUUID();
    const resumeLaunch = await writeResumeWorkerLaunch(
      launch,
      token,
      this.store,
    );
    // The replacement worker must not inherit stop/redraw controls queued
    // for its predecessor; prompt/answer controls are preserved.
    //
    // 日本語
    // 旧ワーカー向けの stop と redraw の制御メッセージを後継ワーカーに渡さない。
    // prompt と answer の制御メッセージは保持する。
    this.preserveQueuedInputControls(sessionId);
    await patchAgentViewActivityIf(
      sessionId,
      (activity) =>
        hasPendingPrompt(activity) && activity.queuedPromptDeliveredAt
          ? { queuedPromptDeliveredAt: undefined }
          : undefined,
      this.store,
    );
    const existingHost = this.ptyHosts.get(sessionId);
    if (existingHost) {
      await this.retirePredecessorHost(sessionId, existingHost);
      if (this.ptyHosts.get(sessionId) === existingHost) {
        // Release the registry entry before launching: the graceful-stop
        // fallback timer matches the registered host, and a stale match
        // mid-respawn would record an 'exited' verdict for the replacement
        // (the revive path releases its entry the same way).
        //
        // 日本語
        // 起動前にレジストリから旧ホストを外す。正常停止の補助タイマーは
        // 登録中のホストと照合するため、再起動の途中で旧登録と一致してしまうと、
        // 後継ワーカーに対して 'exited' と記録してしまう。
        // 復帰処理でも同様に、レジストリから旧ホストを外す。
        this.ptyHosts.delete(sessionId);
      }
    } else {
      // No in-memory host: a persisted worker process may still be running
      // after a supervisor restart. Without an authenticated handle its
      // identity cannot be trusted, so fail closed unless every pid is gone.
      //
      // 日本語
      // メモリにホストがなくても、監視プロセスの再起動後に
      // 保存済みのワーカープロセスがまだ動いている可能性がある。認証済みハンドルがなく
      // 同一性を確認できないため、すべての PID の終了を確認できるまで安全のため処理を打ち切る。
      await this.ensureNoStoredWorkerProcess(sessionId);
    }
    let host: AgentViewPtyHostHandle | undefined;
    try {
      // Persist the respawn bookkeeping before launch so any event the
      // replacement worker emits right away authenticates against the
      // rotated tokenDigest and passes the dead-worker guard (processState
      // 'starting'); writing them after launch lets a fast ready die at
      // the ready timeout.
      //
      // 日本語
      // 起動前に再起動の状態を永続化する。
      // 後継ワーカーがすぐに出したイベントも、更新後の
      // tokenDigest で認証され、processState が 'starting' なので終了判定を通過できる。
      // 起動後に書き込むと、先に届いた準備完了イベントが破棄され、
      // 準備完了待ちがタイムアウトすることがある。
      const latestState =
        (await readAgentViewSessionState(sessionId, this.store)) ?? state;
      let preLaunchPatchApplied = false;
      await patchAgentViewSessionStateIf(
        sessionId,
        (existing) => {
          // Re-validate inside the queue: a concurrent stop verdict enqueued
          // after the pre-launch read must not be overwritten by 'starting'.
          //
          // 日本語
          // キューの中で再検証する。並行した停止結果がキューに入っていれば、
          // 起動直前の読み取りより後に届いたその結果を 'starting' で上書きしない。
          if (
            existing.sessionState === 'stopped' &&
            (latestState.sessionState !== 'stopped' ||
              existing.updatedAt !== latestState.updatedAt)
          ) {
            return undefined;
          }
          preLaunchPatchApplied = true;
          // A stopped session's 'alive' marker is a straggler this respawn
          // just signalled; the replacement starts fresh instead of
          // inheriting the stale alive verdict.
          //
          // 日本語
          // 停止済みセッションの 'alive' マーカーは、再起動処理がシグナルを送った
          // 旧ワーカーのもの。後継ワーカーには
          // 古い稼働判定を引き継がず、新しい状態から始める。
          const keepAlive =
            existing.processState === 'alive' &&
            existing.sessionState !== 'stopped';
          return {
            sessionState: keepAlive ? existing.sessionState : 'starting',
            processState: keepAlive ? 'alive' : 'starting',
            attachState: 'detached',
            updatedAt: new Date().toISOString(),
          };
        },
        this.store,
      );
      if (!preLaunchPatchApplied) {
        throw new AgentViewSessionStoppedError(sessionId, 'session');
      }
      await writeAgentViewWorker(
        sessionId,
        {
          schemaVersion: 1,
          protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
          platform: process.platform,
          tokenDigest: digestAgentViewWorkerToken(token),
          recentOutputBytes: 0,
        },
        this.store,
      );
      const ready = this.waitForWorkerReadyIfNeeded(
        sessionId,
        resumeLaunch.activeCwd,
      );
      void ready.catch(() => {});
      const hostIdentity = this.createHostIdentity(sessionId);
      if (hostIdentity) {
        await writeAgentViewWorker(
          sessionId,
          {
            schemaVersion: 1,
            hostId: hostIdentity.hostId,
            hostEndpoint: hostIdentity.endpoint,
            hostAuthToken: hostIdentity.authToken,
            protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
            platform: process.platform,
            tokenDigest: digestAgentViewWorkerToken(token),
            recentOutputBytes: 0,
          },
          this.store,
        );
      }
      host = await this.launchPtyHostForSupervisor(
        resumeLaunch,
        this.store,
        hostIdentity,
      );
      await writeAgentViewWorker(
        sessionId,
        {
          schemaVersion: 1,
          hostPid: host.pid,
          workerPid: host.workerPid,
          ...(host.hostId ? { hostId: host.hostId } : {}),
          ...(host.endpoint ? { hostEndpoint: host.endpoint } : {}),
          ...(host.authToken ? { hostAuthToken: host.authToken } : {}),
          protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
          platform: process.platform,
          recentOutputBytes: 0,
        },
        this.store,
      );
      await ensureSessionStillLaunchable(sessionId, this.store, host, {
        allowStopped: refreshedState.sessionState === 'stopped',
        stoppedUpdatedAt: refreshedState.updatedAt,
      });
      this.set(sessionId, host);
      await ready;
      await ensureSessionStillLaunchable(sessionId, this.store);
    } catch (error) {
      this.rejectPendingWorkerReady(sessionId, error);
      if (isStoppedError(error) && this.hasPendingStopControl(sessionId)) {
        // A concurrent graceful stop already owns this shutdown: it queued
        // a stop control and scheduled the fallback. Hard-killing the host
        // and dropping the registry entry here would strand the queued
        // control with no host to deliver it to, and an 'exited' verdict
        // would contradict the still-running host.
        //
        // 日本語
        // 並行した正常停止処理がすでにこの終了を担当し、停止の制御メッセージをキューに追加し、
        // 補助処理も予約済み。ここでホストを強制終了して
        // 登録を削除すると、キューに残っている制御メッセージの
        // 行き先がなくなる。'exited' と記録しても、
        // 稼働中のホストの実態と一致しない。
        throw error;
      }
      if (host) {
        // SIGTERM alone can leave a draining host holding the session
        // socket lock, failing the next relaunch with EADDRINUSE: retire
        // it fully (SIGKILL escalation + exit wait) before rethrowing.
        //
        // 日本語
        // SIGTERM だけでは、終了前の処理中のホストがセッションソケットのロックを
        // 保持し続け、次の起動が EADDRINUSE で失敗することがある。
        // 元のエラーを投げ直す前に、SIGKILL への切り替えと終了待ちを含めて確実に終了させる。
        await this.retirePredecessorHost(sessionId, host);
      }
      if (host && this.ptyHosts.get(sessionId) === host) {
        // Only drop the registry entry — preserveQueuedInputControls already
        // saved the pending prompt/answer controls for the next respawn.
        //
        // 日本語
        // 削除するのはレジストリの項目だけ。preserveQueuedInputControls が、
        // 次の再起動に備えて保留中の prompt と answer の制御メッセージを保存している。
        this.ptyHosts.delete(sessionId);
      }
      if (isStoppedError(error)) {
        await markStoppedSession(sessionId, this.store, 'exited');
      } else {
        await markFailedSession(sessionId, error, this.store);
      }
      throw error;
    }
    return { sessionId, respawned: true };
  }

  // 【補足】ホストの起動・停止・再接続を直列化するセッション単位の非同期ロック。仕組みは
  // AgentViewSupervisorProcessHandler.withAttachSetupLock と同じ。ハンドラー側からも
  // dispatch / adopt / remove / 休止処理などで使われる。ロックは再入不可なので、
  // ロック内からは *Locked という名前のメソッドを直接呼ぶ約束になっている（再取得するとデッドロックする）。
  async withHostSetupLock<T>(
    sessionId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    const previous = this.hostSetupQueues.get(sessionId) ?? Promise.resolve();
    const current = previous.then(action, action);
    const queued = current
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.hostSetupQueues.get(sessionId) === queued) {
          this.hostSetupQueues.delete(sessionId);
        }
      });
    this.hostSetupQueues.set(sessionId, queued);
    return current;
  }

  // 【補足】再起動の前に旧ホストを確実に終了させる（必要なら SIGKILL まで段階的に強める）。
  // 終了が確認できたら保存済みの PID を消す。
  private async retirePredecessorHost(
    sessionId: string,
    host: AgentViewPtyHostHandle,
  ): Promise<void> {
    // SIGTERM alone leaves a draining worker holding the per-session socket
    // lock, failing the replacement launch with EADDRINUSE: shut down with
    // SIGKILL escalation and wait for the actual exit before relaunching.
    //
    // 日本語
    // SIGTERM だけでは、終了前の処理中のワーカーがセッションごとのソケットロックを
    // 保持したままになり、後継ワーカーの起動が EADDRINUSE で失敗する。
    // 必要なら SIGKILL に切り替え、実際に終了したことを確認してから起動し直す。
    const exit = await terminatePtyHost(sessionId, host);
    if (exit.kind === 'unreachable') {
      throw new Error(
        `Agent View session ${sessionId} host became unreachable before its exit was confirmed.`,
      );
    }
    await clearAgentViewWorkerPids(sessionId, this.store);
  }

  // 【補足】保存済みのホスト/ワーカー PID のプロセスが生きていないことを確認し、PID 記録を消す。
  // 生きていれば例外（assertNoStoredWorkerProcess）。PID は再利用されうるため、生きているプロセスが
  // 本当に自分のワーカーか分からない。分からない以上シグナルは送らず、処理を止める（フェイルクローズ）。
  async ensureNoStoredWorkerProcess(sessionId: string): Promise<void> {
    await this.assertNoStoredWorkerProcess(sessionId);
    await clearAgentViewWorkerPids(sessionId, this.store);
  }

  private async assertNoStoredWorkerProcess(sessionId: string): Promise<void> {
    const worker = await readAgentViewWorkerForLiveness(sessionId, this.store);
    for (const pid of [worker?.hostPid, worker?.workerPid]) {
      if (!pid) continue;
      if (isPidRunning(pid)) {
        throw new Error(
          `Agent View session ${sessionId} has a stored worker whose identity cannot be verified.`,
        );
      }
    }
  }

  async respawnSessionForAttachIfInactive(sessionId: string): Promise<boolean> {
    return this.withHostSetupLock(sessionId, () =>
      this.respawnSessionForAttachIfInactiveLocked(sessionId),
    );
  }

  // 【補足】アタッチしようとしたがホストが無い場合に、必要なら再起動してアタッチ可能にする。
  // - 起動中（starting/restarting）でまだ新しければ、二重起動を避けるため例外。
  // - 起動中のまま長時間止まっている（stale）なら、残存プロセスが無いことを確認して failed にする。
  // - stopped なら exited に揃える。
  // その後、再起動を妨げる理由が無ければ respawnSessionLocked() で再起動して true、あれば false を返す。
  private async respawnSessionForAttachIfInactiveLocked(
    sessionId: string,
  ): Promise<boolean> {
    let state = await readAgentViewSessionState(sessionId, this.store);
    if (!state) {
      throw new Error(`No Agent View session found for ${sessionId}.`);
    }
    if (state.ownership !== 'managed') {
      throw new Error(`Agent View session ${sessionId} is not managed.`);
    }
    if (
      (state.processState === 'starting' ||
        state.processState === 'restarting') &&
      !isStaleStartingState(state, this.options)
    ) {
      throw new Error(
        `Agent View session ${sessionId} is still ${state.processState}.`,
      );
    }
    const staleStarting = isStaleStartingState(state, this.options);
    if (state.attachState === 'attached') {
      state = {
        ...state,
        attachState: 'detached',
        updatedAt: new Date().toISOString(),
      };
      await patchAgentViewSessionState(
        sessionId,
        { attachState: 'detached', updatedAt: state.updatedAt },
        this.store,
      );
    }
    if (staleStarting) {
      // A reconnect failure is not proof of death. Stored pids are only
      // liveness probes; an unverified live process blocks this verdict.
      //
      // 日本語
      // 再接続に失敗しても、終了したとは断定できない。保存済みの PID は稼働確認にだけ使い、
      // 正体を確認できない稼働中のプロセスがあれば、終了とは判定しない。
      await this.ensureNoStoredWorkerProcess(sessionId);
      const failedAt = new Date().toISOString();
      let failedApplied = false;
      await patchAgentViewSessionStateIf(
        sessionId,
        (existing) => {
          // Re-validate inside the queue: a concurrent stop (or completed)
          // verdict that landed first must not be rewritten as a failure.
          //
          // 日本語
          // キューの中で再検証する。並行した停止（または完了）の結果が先に届いていれば、
          // その結果を失敗に書き換えてはいけない。
          if (
            existing.sessionState === 'stopped' ||
            existing.sessionState === 'completed'
          ) {
            return undefined;
          }
          failedApplied = true;
          return {
            sessionState: 'failed',
            processState: 'exited',
            attachState: 'detached',
            updatedAt: failedAt,
          };
        },
        this.store,
      );
      state = failedApplied
        ? {
            ...state,
            sessionState: 'failed',
            processState: 'exited',
            attachState: 'detached',
            updatedAt: failedAt,
          }
        : ((await readAgentViewSessionState(sessionId, this.store)) ?? state);
    }
    if (state.sessionState === 'stopped') {
      state = {
        ...state,
        processState: 'exited',
        attachState: 'detached',
        updatedAt: new Date().toISOString(),
      };
      await patchAgentViewSessionState(
        sessionId,
        {
          processState: 'exited',
          attachState: 'detached',
          updatedAt: state.updatedAt,
        },
        this.store,
      );
    }
    state = await this.refreshMissingWorkerState(state, () =>
      this.reconnectSessionHostLocked(sessionId),
    );
    const blockReason = getRespawnBlockReason(
      state,
      await readAgentViewActivity(sessionId, this.store),
    );
    if (!blockReason) {
      await this.respawnSessionLocked(sessionId);
      return true;
    }
    return false;
  }

  // 【補足】停止済み（stopped）または失敗（failed）のセッションを再起動して復帰させる。
  // アタッチ時（prepareSessionForAttach）やプロンプト送信時（queuePromptForSessionLocked）に呼ばれ、
  // 「止まったセッションに話しかけると自動で再開する」動作を実現する。再起動したら true。
  async respawnStoppedOrFailedSessionIfNeeded(
    sessionId: string,
  ): Promise<boolean> {
    return this.withHostSetupLock(sessionId, async () => {
      const state = await readAgentViewSessionState(sessionId, this.store);
      if (
        !state ||
        (state.sessionState !== 'stopped' && state.sessionState !== 'failed')
      ) {
        return false;
      }

      let host = this.ptyHosts.get(sessionId);
      const refreshedState = host
        ? state
        : await this.refreshMissingWorkerState(state, () =>
            this.reconnectSessionHostLocked(sessionId),
          );
      host ??= this.ptyHosts.get(sessionId);
      // A live attach must block the respawn even when a host is still
      // registered (e.g. draining inside the graceful-stop window); the
      // surviving process itself is handled below, so only the attach check
      // applies to the stopped/failed states this method revives.
      //
      // 日本語
      // ホストがまだ登録されていても、生きている接続があれば再起動を止める。
      // たとえば正常停止の猶予期間中に終了前の処理を続けているホストが該当する。
      // 残存プロセスそのものは下で処理するため、このメソッドが復帰させる
      // 停止または失敗の状態に対しては、ここでは接続だけを確認する。
      if (
        refreshedState.attachState !== 'detached' ||
        this.hasLiveAttach(sessionId)
      ) {
        throw new Error(
          `Agent View session ${sessionId} cannot be respawned: it is currently attached.`,
        );
      }
      if (host) {
        await this.retirePredecessorHost(sessionId, host);
        if (this.ptyHosts.get(sessionId) === host) {
          // Reviving releases only the registry entry: queued prompt/answer
          // controls and the persisted marker belong to accepted user input
          // the replacement worker must still deliver. respawnSessionLocked
          // filters out superseded stop/redraw controls before launching.
          //
          // 日本語
          // 復帰時はレジストリの項目だけを解放する。キュー内の prompt と answer の制御メッセージと
          // 永続化したマーカーは受理済みの入力であり、
          // 後継ワーカーでも届ける必要がある。respawnSessionLocked は
          // 旧ワーカー向けの stop と redraw の制御メッセージを除外してから起動する。
          this.ptyHosts.delete(sessionId);
        }
      } else {
        await this.ensureNoStoredWorkerProcess(sessionId);
      }
      await patchAgentViewSessionState(
        sessionId,
        {
          processState: 'exited',
          attachState: 'detached',
          updatedAt: new Date().toISOString(),
        },
        this.store,
      );
      await this.respawnSessionLocked(sessionId);
      return true;
    });
  }

  // 【補足】ホストの終了を監視し、自発的に終了したとき状態ファイルに反映する。
  // host.exited は終了時に解決される Promise。ready 前に終了したら ready 待ちを失敗させる。
  // 記録はホスト準備ロック内で行い、その時点でも登録中のホストが同じ場合だけ処理する
  // （計画的な退役や再起動では先に登録が外されるので、ここは自発的な終了の場合だけ動く）。
  private trackHostExit(sessionId: string, host: AgentViewPtyHostHandle): void {
    const generation = this.bootGeneration.get(sessionId);
    void host.exited
      .then((exit) => {
        if (exit.kind === 'exited' && generation !== undefined) {
          this.rejectPendingWorkerReady(
            sessionId,
            new Error(`Agent View worker ${sessionId} exited before ready.`),
            generation,
          );
        }
        // Serialize the exit verdict with respawn: a superseded host killed
        // during respawnSessionLocked must not clobber the replacement's
        // freshly written state once the registry has swapped.
        //
        // 日本語
        // 終了結果の記録と再起動を直列化する。respawnSessionLocked の途中で
        // 交代前のホストを強制終了しても、レジストリの入れ替え後に
        // 後継ホストの新しい状態が上書きされないようにする。
        return this.withHostSetupLock(sessionId, async () => {
          if (this.ptyHosts.get(sessionId) !== host) {
            return;
          }
          try {
            if (exit.kind === 'exited') {
              await updateExitedSession(sessionId, exit, this.store);
            }
          } finally {
            // Reaching here means the host exited on its own: planned releases
            // remove the registry entry first. Keep the queued prompt/answer
            // controls and the persisted queue marker so a later respawn can
            // still deliver accepted user input.
            //
            // 日本語
            // ここに到達した場合、ホストは自ら終了した。計画的に終了する場合は
            // 先にレジストリから項目を取り除く。キュー内の prompt と answer の制御メッセージと
            // 永続化したキューのマーカーを維持し、
            // 後の再起動で受理済みのユーザー入力を届けられるようにする。
            this.clearStopFallback(sessionId, host);
            this.ptyHosts.delete(sessionId);
            this.preserveQueuedInputControls(sessionId);
            this.onChanged();
          }
        });
      })
      .catch(() => {});
  }

  // 【補足】正常停止のフォールバック。stop 制御を送ってから一定時間（DEFAULT_GRACEFUL_STOP_TIMEOUT_MS）経っても
  // 同じホストが登録されたままなら、強制的に退役させて exited を記録する。
  // 同じホストに対するタイマーが既にあれば二重に仕掛けない。未配達の入力は引き継ぐ（preserveInput=true）。
  private scheduleStopFallback(
    sessionId: string,
    host: AgentViewPtyHostHandle,
  ): void {
    const existing = this.stopFallbacks.get(sessionId);
    if (existing?.host === host) {
      return;
    }
    if (existing) {
      clearTimeout(existing.timeout);
    }
    const timeout = setTimeout(() => {
      void this.withHostSetupLock(sessionId, async () => {
        if (this.ptyHosts.get(sessionId) !== host) {
          return;
        }
        await this.retireSessionHost(sessionId, host, true);
        await markStoppedSession(sessionId, this.store, 'exited');
      })
        .catch(() => {})
        .finally(() => {
          this.clearStopFallback(sessionId, host);
          this.onChanged();
        });
    }, DEFAULT_GRACEFUL_STOP_TIMEOUT_MS);
    timeout.unref?.();
    this.stopFallbacks.set(sessionId, { host, timeout });
  }

  // 【補足】停止フォールバックのタイマーを解除する。host が指定されていれば、そのホスト用のタイマーだけを解除する。
  private clearStopFallback(
    sessionId: string,
    host?: AgentViewPtyHostHandle,
  ): void {
    const fallback = this.stopFallbacks.get(sessionId);
    if (!fallback || (host && fallback.host !== host)) {
      return;
    }
    clearTimeout(fallback.timeout);
    this.stopFallbacks.delete(sessionId);
  }

  // 【補足】永続化された状態と、実際のプロセスの生死を突き合わせて状態を修復する（自己修復）。
  // list / peek / 休止処理 / 再起動など多くの場所から呼ばれる。主なケース:
  // 1. stopped かつ alive: ホストにつながれば停止を再依頼（フォールバック付き）。プロセスが無ければ exited にする。
  // 2. adopting のまま長時間経過: ホストにつながれば managed に昇格、無ければ unmanaged + adoption_failed。
  // 3. hibernating: 休止処理中でなければ、ホストが生きていれば alive に戻し、死んでいれば hibernated にする。
  // 4. alive/starting/restarting なのにホストが無い: 再接続を試み、だめでプロセスも無ければ
  //    作業中だったものは failed（stale_worker）、それ以外は exited にする。
  // reconnect 引数は「呼び出し側がホスト準備ロックを保持している」ことの印でもあり、
  // 無い場合は自分でロックを取って最新状態を読み直してから再帰呼び出しする。
  // いずれも PID が生きている限りは「死んだ」と断定しない（誤判定で状態を壊さないため）。
  async refreshMissingWorkerState(
    state: AgentViewSessionStateFile,
    reconnect?: () => Promise<boolean>,
  ): Promise<AgentViewSessionStateFile> {
    // A supplied reconnect callback is used only by callers already holding
    // the host-setup lock; lockless stopped-state healing must revalidate.
    //
    // 日本語
    // 渡された再接続コールバックを使うのは、ホストのセットアップロックを取得済みの
    // 呼び出し元だけ。ロックなしで停止状態を修復する場合は再検証が必要。
    if (
      !reconnect &&
      state.sessionState === 'stopped' &&
      state.processState === 'alive'
    ) {
      if (this.hostSetupQueues.has(state.sessionId)) {
        return state;
      }
      return this.withHostSetupLock(state.sessionId, async () => {
        const latest = await readAgentViewSessionState(
          state.sessionId,
          this.store,
        );
        if (!latest) return state;
        return this.refreshMissingWorkerState(latest, () =>
          this.reconnectSessionHostLocked(state.sessionId),
        );
      });
    }
    const reconnectHost =
      reconnect ?? (() => this.reconnectSessionHost(state.sessionId));
    if (state.sessionState === 'stopped' && state.processState === 'alive') {
      const connected =
        this.ptyHosts.has(state.sessionId) || (await reconnectHost());
      if (connected) {
        const host = this.ptyHosts.get(state.sessionId);
        if (host) {
          if (!this.hasPendingStopControl(state.sessionId)) {
            this.queueStop(state.sessionId);
          }
          this.scheduleStopFallback(state.sessionId, host);
        }
        return state;
      }
      const worker = await readAgentViewWorkerForLiveness(
        state.sessionId,
        this.store,
      );
      if (isPidRunning(worker?.hostPid) || isPidRunning(worker?.workerPid)) {
        return state;
      }
      await clearAgentViewWorkerPids(state.sessionId, this.store);
      await markStoppedSession(state.sessionId, this.store, 'exited');
      return { ...state, processState: 'exited' };
    }
    if (
      state.ownership === 'adopting' &&
      isStaleStartingState(state, this.options) &&
      !this.hasPendingWorkerReady(state.sessionId)
    ) {
      const connected =
        this.ptyHosts.has(state.sessionId) || (await reconnectHost());
      if (!connected) {
        const worker = await readAgentViewWorkerForLiveness(
          state.sessionId,
          this.store,
        );
        if (isPidRunning(worker?.hostPid) || isPidRunning(worker?.workerPid)) {
          return state;
        }
      }
      const now = new Date().toISOString();
      const patch: Partial<AgentViewSessionStateFile> = connected
        ? { ownership: 'managed', processState: 'alive', updatedAt: now }
        : {
            ownership: 'unmanaged',
            processState: 'exited',
            updatedAt: now,
            lastError: {
              code: 'adoption_failed',
              message: 'Agent View adoption did not complete.',
              at: now,
            },
          };
      let applied = false;
      await patchAgentViewSessionStateIf(
        state.sessionId,
        (existing) => {
          if (
            existing.ownership !== 'adopting' ||
            existing.updatedAt !== state.updatedAt
          ) {
            return undefined;
          }
          applied = true;
          return patch;
        },
        this.store,
      );
      if (applied && !connected) {
        await clearAgentViewWorkerPids(state.sessionId, this.store);
        await removeAgentViewRosterEntry(state.sessionId, this.store);
      }
      if (applied) {
        return { ...state, ...patch };
      }
      return (
        (await readAgentViewSessionState(state.sessionId, this.store)) ?? state
      );
    }
    if (state.processState === 'hibernating') {
      if (this.isHibernationInProgress(state.sessionId)) {
        return state;
      }
      let host = this.ptyHosts.get(state.sessionId);
      if (!host && (await reconnectHost())) {
        host = this.ptyHosts.get(state.sessionId);
      }
      if (host) {
        const patch = {
          processState: 'alive' as const,
          updatedAt: new Date().toISOString(),
        };
        let applied = false;
        await patchAgentViewSessionStateIf(
          state.sessionId,
          (existing) => {
            if (existing.processState !== 'hibernating') {
              return undefined;
            }
            applied = true;
            return patch;
          },
          this.store,
        );
        return applied
          ? { ...state, ...patch }
          : ((await readAgentViewSessionState(state.sessionId, this.store)) ??
              state);
      }
      const worker = await readAgentViewWorkerForLiveness(
        state.sessionId,
        this.store,
      );
      if (isPidRunning(worker?.hostPid) || isPidRunning(worker?.workerPid)) {
        return state;
      }
      const patch = {
        processState: 'hibernated' as const,
        attachState: 'detached' as const,
        updatedAt: new Date().toISOString(),
      };
      // Decide inside the queued mutation so a concurrent stop verdict
      // that lands mid-heal is not overwritten.
      //
      // 日本語
      // キューに入れた更新の中で判定し、
      // 修復の途中で届いた並行停止の結果を上書きしないようにする。
      let applied = false;
      await patchAgentViewSessionStateIf(
        state.sessionId,
        (existing) => {
          if (
            existing.processState !== 'hibernating' ||
            existing.sessionState === 'stopped'
          ) {
            return undefined;
          }
          applied = true;
          return patch;
        },
        this.store,
      );
      return applied ? { ...state, ...patch } : state;
    }
    if (
      state.processState !== 'alive' &&
      state.processState !== 'starting' &&
      state.processState !== 'restarting'
    ) {
      return state;
    }
    if (this.ptyHosts.has(state.sessionId)) {
      return state;
    }
    if (
      (state.processState === 'starting' ||
        state.processState === 'restarting') &&
      !isStaleStartingState(state, this.options)
    ) {
      return state;
    }
    if (!reconnect) {
      if (this.hostSetupQueues.has(state.sessionId)) {
        return state;
      }
      return this.withHostSetupLock(state.sessionId, async () => {
        const latest = await readAgentViewSessionState(
          state.sessionId,
          this.store,
        );
        if (!latest) return state;
        return this.refreshMissingWorkerState(latest, () =>
          this.reconnectSessionHostLocked(state.sessionId),
        );
      });
    }
    if (await reconnectHost()) {
      return state;
    }

    const worker = await readAgentViewWorkerForLiveness(
      state.sessionId,
      this.store,
    );
    if (isPidRunning(worker?.hostPid) || isPidRunning(worker?.workerPid)) {
      return state;
    }

    const now = new Date().toISOString();
    // Decide the heal inside the queued mutation so a concurrent terminal
    // verdict (stop/complete) that lands mid-heal is not overwritten.
    //
    // 日本語
    // 修復するかどうかをキューに入れた更新の中で判定し、修復中に届いた
    // 終端結果（停止または完了）を上書きしないようにする。
    let appliedPatch: Partial<AgentViewSessionStateFile> | undefined;
    await patchAgentViewSessionStateIf(
      state.sessionId,
      (existing) => {
        // Freshness guard: a record updated after the caller's snapshot
        // means an authenticated worker event landed mid-heal, so the
        // worker is not stale and the heal must not overwrite it.
        //
        // 日本語
        // 呼び出し元がスナップショットを取得した後にレコードが更新されていれば、
        // 修復中に認証済みのワーカーイベントが届いている。
        // そのワーカーは古くなっていないため、修復処理で状態を上書きしてはいけない。
        if (existing.updatedAt !== state.updatedAt) {
          return undefined;
        }
        const nextSessionState =
          existing.sessionState === 'starting' ||
          existing.sessionState === 'working' ||
          existing.sessionState === 'needs_input'
            ? 'failed'
            : existing.sessionState;
        appliedPatch = {
          sessionState: nextSessionState,
          processState: 'exited' as const,
          attachState: 'detached' as const,
          updatedAt: now,
          ...(nextSessionState === 'failed'
            ? {
                lastError: {
                  code: 'stale_worker',
                  message: 'Agent View worker process is no longer running.',
                  at: now,
                },
              }
            : {}),
        };
        return appliedPatch;
      },
      this.store,
    );
    if (appliedPatch) {
      await clearAgentViewWorkerPids(state.sessionId, this.store);
    }
    return appliedPatch ? { ...state, ...appliedPatch } : state;
  }
}

// 【補足】セッション一覧（ディスク読み込み結果）の短命キャッシュ。有効期限は 1 秒で、
// notifyChanged() が markDirty() で即座に無効化する。list 要求が短時間に集中しても
// 毎回全セッションのファイルを読まずに済むようにするため。
class SessionSnapshotCache {
  private snapshots: AgentViewSessionSnapshot[] | undefined;
  private expiresAt = 0;

  markDirty(): void {
    this.snapshots = undefined;
  }

  async list(
    store: AgentViewStoreOptions,
    nowMs: number,
  ): Promise<AgentViewSessionSnapshot[]> {
    if (this.snapshots && nowMs < this.expiresAt) {
      return this.snapshots;
    }
    this.snapshots = await listAgentViewSessionSnapshots(store);
    this.expiresAt = nowMs + 1000;
    return this.snapshots;
  }
}

// 【補足】ホストに正常終了を依頼する。shutdown メソッドがあればそれを使い（ホスト内のワーカーを丁寧に止める）、
// 無ければ SIGTERM を送る。
async function shutdownPtyHost(host: AgentViewPtyHostHandle): Promise<void> {
  if (host.shutdown) {
    await host.shutdown();
    return;
  }
  host.kill('SIGTERM');
}

// 【補足】ホストを終了させ、実際に終了するまで待つ。手順:
// 1. シグナル指定があればそれを送り、無ければ shutdownPtyHost で正常終了を依頼する。
// 2. 終了をタイムアウト付きで待つ。
// 3. タイムアウトしたら SIGKILL に格上げしてもう一度待つ（最初から SIGKILL なら諦めて例外）。
async function terminatePtyHost(
  sessionId: string,
  host: AgentViewPtyHostHandle,
  signal?: NodeJS.Signals,
): Promise<AgentViewPtyHostExit> {
  if (signal) {
    host.kill(signal);
  } else {
    await shutdownPtyHost(host);
  }
  try {
    return await waitForPtyHostExit(sessionId, host);
  } catch (error) {
    if (signal === 'SIGKILL') throw error;
    host.kill('SIGKILL');
    return waitForPtyHostExit(sessionId, host);
  }
}

// 【補足】host.exited とタイムアウト用の Promise を Promise.race で競わせ、先に決着した方を採用する。
// `Promise<never>` は「決して正常に解決しない」Promise の型。finally でタイマーを必ず解除する。
async function waitForPtyHostExit(
  sessionId: string,
  host: AgentViewPtyHostHandle,
): Promise<AgentViewPtyHostExit> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      host.exited,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () =>
            reject(
              new Error(
                `Timed out waiting for Agent View session ${sessionId} host to exit.`,
              ),
            ),
          DEFAULT_HOST_EXIT_TIMEOUT_MS,
        );
        timeout.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

// 【補足】ホスト起動の前後で、セッションがまだ起動してよい状態かを確認する。
// 起動中にユーザーが stop / remove した場合などに、起動したばかりのホストを SIGTERM で止めて
// AgentViewSessionStoppedError を投げる（呼び出し元はこれを「意図的な停止」として扱う）。
// allowStopped / stoppedUpdatedAt は respawn 用: 停止済みセッションの再起動は許すが、
// 起動後に新たな停止が記録された（updatedAt が変わった）場合は中断する。
async function ensureSessionStillLaunchable(
  sessionId: string,
  store: AgentViewStoreOptions,
  host?: AgentViewPtyHostHandle,
  options: { allowStopped?: boolean; stoppedUpdatedAt?: string } = {},
): Promise<void> {
  const state = await readAgentViewSessionState(sessionId, store);
  const stoppedAfterLaunch =
    state?.sessionState === 'stopped' &&
    options.allowStopped &&
    options.stoppedUpdatedAt !== undefined &&
    state.updatedAt !== options.stoppedUpdatedAt;
  if (!state) {
    // Distinguish a transient state-read failure (EMFILE/EIO/EACCES —
    // readAgentViewSessionState fail-softs and returns undefined) from a
    // genuine deletion: if the state file still exists, the read failure is
    // transient and the just-launched host must not be killed.
    //
    // 日本語
    // 状態を一時的に読み取れない場合（EMFILE、EIO、EACCES などで
    // readAgentViewSessionState が例外にせず undefined を返す場合）と、
    // 実際に削除された場合を区別する。状態ファイルが残っていれば一時的な読み取り失敗なので、
    // 起動したばかりのホストを強制終了してはいけない。
    const paths = getAgentViewSessionPaths(sessionId, store);
    try {
      await fs.promises.access(paths.statePath);
      return;
    } catch {
      host?.kill('SIGTERM');
      throw new AgentViewSessionStoppedError(sessionId, 'session');
    }
  }
  if (
    (state.ownership !== 'managed' && state.ownership !== 'adopting') ||
    (state.sessionState === 'stopped' && !options.allowStopped) ||
    stoppedAfterLaunch
  ) {
    host?.kill('SIGTERM');
    throw new AgentViewSessionStoppedError(sessionId, 'session');
  }
}

// 【補足】プロセスが生存中（または生存に向かう途中）とみなす状態か。自動終了判定に使う。
function isAliveProcessState(
  processState: AgentViewSessionStateFile['processState'],
): boolean {
  return (
    processState === 'starting' ||
    processState === 'alive' ||
    processState === 'hibernating' ||
    processState === 'restarting'
  );
}

// 【補足】休止の候補かどうかを判定する（ロック取得前の一次判定）。
// 管理下であること、presentation.ts の canAgentViewHibernate()（表示上の状態が休止可能か）、
// 既に休止・終了していないこと、保留プロンプトが無いこと、最後の活動から idleMs 以上経っていること。
function canHibernateSession(
  snapshot: AgentViewSessionSnapshot,
  nowMs: number,
  idleMs: number,
): boolean {
  if (snapshot.state.ownership !== 'managed') return false;
  if (!canAgentViewHibernate(snapshot)) {
    return false;
  }
  if (
    snapshot.state.processState === 'hibernated' ||
    snapshot.state.processState === 'exited' ||
    hasPendingPrompt(snapshot.activity)
  ) {
    return false;
  }

  const activityAt = Date.parse(
    snapshot.activity?.lastActivityAt ?? snapshot.state.updatedAt,
  );
  if (!Number.isFinite(activityAt)) {
    return false;
  }
  return nowMs - activityAt >= idleMs;
}

// 【補足】状態を alive → hibernating に変える。patchAgentViewSessionStateIf は
// supervisor-store.ts でセッション単位に直列化された「読み取り → 判定 → 書き込み」を行う関数で、
// 判定関数が undefined を返すと書き込まない（比較してから更新する、CAS に近い使い方）。適用したら true。
async function markSessionHibernating(
  state: AgentViewSessionStateFile,
  options: { globalDir?: string },
): Promise<boolean> {
  const latest = await readAgentViewSessionState(state.sessionId, options);
  if (!latest || latest.ownership !== 'managed') return false;
  if (latest.sessionState === 'stopped' || latest.processState !== 'alive') {
    return false;
  }
  let applied = false;
  await patchAgentViewSessionStateIf(
    state.sessionId,
    (existing) => {
      // Re-validate inside the queue: a concurrent kill verdict enqueued
      // after the read above must not be re-asserted as hibernating.
      //
      // 日本語
      // キューの中で再検証する。並行した強制終了の結果がキューに入っていれば、
      // 上の読み取りより後に届いたその結果を休止処理中に書き換えてはいけない。
      if (
        existing.ownership !== 'managed' ||
        existing.sessionState === 'stopped' ||
        existing.processState !== 'alive'
      ) {
        return undefined;
      }
      applied = true;
      return {
        processState: 'hibernating',
        updatedAt: new Date().toISOString(),
      };
    },
    options,
  );
  return applied;
}

// 【補足】状態を hibernating → hibernated に変える（ホスト停止後）。仕組みは markSessionHibernating と同じ。
async function markSessionHibernated(
  state: AgentViewSessionStateFile,
  options: { globalDir?: string },
): Promise<boolean> {
  const latest = await readAgentViewSessionState(state.sessionId, options);
  if (!latest || latest.ownership !== 'managed') return false;
  if (
    latest.sessionState === 'stopped' ||
    latest.processState !== 'hibernating'
  ) {
    return false;
  }
  let applied = false;
  await patchAgentViewSessionStateIf(
    state.sessionId,
    (existing) => {
      // Re-validate inside the queue: a concurrent kill verdict enqueued
      // after the read above must not be re-asserted as hibernated.
      //
      // 日本語
      // キューの中で再検証する。並行した強制終了の結果がキューに入っていれば、
      // 上の読み取りより後に届いたその結果を休止済みに書き換えてはいけない。
      if (
        existing.ownership !== 'managed' ||
        existing.sessionState === 'stopped' ||
        existing.processState !== 'hibernating'
      ) {
        return undefined;
      }
      applied = true;
      return {
        processState: 'hibernated',
        updatedAt: new Date().toISOString(),
      };
    },
    options,
  );
  return applied;
}

// 【補足】破棄済みのソケットを集合から取り除く。JavaScript の Set/Map は反復中の削除が安全に行える。
function pruneClosedSockets(sockets: Set<Socket>): void {
  for (const socket of sockets) {
    if (socket.destroyed) {
      sockets.delete(socket);
    }
  }
}

function pruneClosedSocketMap(sockets: Map<string, Socket>): void {
  for (const [sessionId, socket] of sockets) {
    if (socket.destroyed) {
      sockets.delete(sessionId);
    }
  }
}

// 【補足】オプションの休止ポリシーに既定値を埋めて返す。`Required<T>` は T の全プロパティを必須にする型演算。
function getHibernationPolicy(
  options: AgentViewSupervisorProcessOptions,
): Required<AgentViewSupervisorHibernationPolicy> {
  return {
    idleMs: options.hibernationPolicy?.idleMs ?? DEFAULT_IDLE_HIBERNATION_MS,
    autoExit: options.hibernationPolicy?.autoExit ?? true,
    autoExitGraceMs:
      options.hibernationPolicy?.autoExitGraceMs ??
      DEFAULT_SUPERVISOR_AUTO_EXIT_GRACE_MS,
  };
}

// 【補足】購読者全員に {type:'changed'} を 1 行 JSON で送る。中身は「変わった」という合図だけで、
// クライアントは受け取ったら list を取り直す。書き込みに失敗したソケットは購読者から外して破棄する。
function notifyAgentViewSubscribers(subscribers: Set<Socket>): void {
  const payload = `${JSON.stringify({
    type: 'changed',
    at: new Date().toISOString(),
  })}\n`;
  for (const socket of subscribers) {
    if (socket.destroyed) {
      subscribers.delete(socket);
      continue;
    }
    socket.write(payload, (error) => {
      if (error) {
        subscribers.delete(socket);
        socket.destroy();
      }
    });
  }
}

// 【補足】アタッチ要求へのエラー応答を書き、ソケットを閉じる（end はデータを送ってから閉じる）。
function writeAttachError(
  socket: Socket,
  requestId: string,
  code: string,
  message: string,
): void {
  socket.end(
    `${JSON.stringify({
      id: requestId,
      ok: false,
      error: { code, message },
    })}\n`,
  );
}

// 【補足】永続化された attachState（detached / attaching / attached）を更新する。
async function writeAttachState(
  sessionId: string,
  attachState: AgentViewSessionStateFile['attachState'],
  options: { globalDir?: string },
): Promise<void> {
  // Patch only the owned fields: re-asserting a whole stale snapshot here
  // would erase a concurrent exit verdict from updateExitedSession.
  //
  // 日本語
  // この処理が担当するフィールドだけを更新する。古いスナップショットを丸ごと書き戻すと、
  // 並行して実行された updateExitedSession の終了結果が消えてしまう。
  await patchAgentViewSessionState(
    sessionId,
    { attachState, updatedAt: new Date().toISOString() },
    options,
  );
}

// 【補足】以下はキュー済みプロンプトを activity ファイルに記録・消去するためのヘルパー群。
// 一覧表示用のプレビューは最大 500 文字に切り詰める（全文は queuedPromptText に保持し、ワーカーへの配達に使う）。
// 値に undefined を入れたパッチは、そのフィールドを消す意味で使われている。
const MAX_QUEUED_PROMPT_PREVIEW_CHARS = 500;

function getQueuedPromptActivityPatch(
  text: string,
  promptId: string,
  at: string,
): Partial<AgentViewActivityFile> {
  return {
    queuedPromptCount: 1,
    queuedPromptPreview: text.slice(0, MAX_QUEUED_PROMPT_PREVIEW_CHARS),
    queuedPromptId: promptId,
    queuedPromptText: text,
    queuedPromptDeliveredAt: undefined,
    lastQueuedPromptAt: at,
  };
}

function getDequeuedPromptActivityPatch(): Partial<AgentViewActivityFile> {
  return {
    queuedPromptCount: undefined,
    queuedPromptPreview: undefined,
    queuedPromptId: undefined,
    queuedPromptText: undefined,
    queuedPromptDeliveredAt: undefined,
    lastQueuedPromptAt: undefined,
  };
}

// 【補足】activity の queuedPromptCount を安全に数値化する（壊れた値や負数は 0 扱い）。
function getQueuedPromptCount(
  activity: AgentViewActivityFile | undefined,
): number {
  return typeof activity?.queuedPromptCount === 'number' &&
    Number.isFinite(activity.queuedPromptCount)
    ? Math.max(0, Math.floor(activity.queuedPromptCount))
    : 0;
}

function hasPendingPrompt(
  activity: AgentViewActivityFile | undefined,
): boolean {
  return getQueuedPromptCount(activity) > 0;
}

// 【補足】resume 用の起動情報なら、現在の CLI 実行ファイルや引数で更新して保存し直す
// （CLI のバージョンアップ後に古いパスで起動しないようにするため）。それ以外はそのまま返す。
async function refreshStoredResumeWorkerLaunchIfNeeded(
  launch: AgentViewLaunchFile,
  store: { globalDir?: string },
): Promise<AgentViewLaunchFile> {
  if (!isResumeWorkerLaunch(launch)) {
    return launch;
  }
  const refreshed = refreshResumeWorkerLaunch(launch);
  await writeAgentViewLaunch(refreshed, store);
  return refreshed;
}

// 【補足】ready を待つかどうか。明示指定が無ければ、本物の PTY ホストを使うとき（テスト用の差し替えが無いとき）は待つ。
function shouldWaitForWorkerReady(
  options: AgentViewSupervisorProcessOptions,
): boolean {
  return options.waitForWorkerReady ?? !options.launchPtyHost;
}

// 【補足】再起動してはいけない理由を文字列で返す（再起動してよければ undefined）。
// アタッチ中、プロセスが生存中、作業中・起動中、ブロッキングな入力待ちの場合は再起動しない。
// 実行中の作業を中断して会話を壊さないため。
function getRespawnBlockReason(
  state: AgentViewSessionStateFile,
  activity?: AgentViewActivityFile,
): string | undefined {
  if (state.attachState !== 'detached') {
    return 'it is currently attached';
  }
  if (
    state.processState === 'alive' ||
    state.processState === 'starting' ||
    state.processState === 'restarting' ||
    state.processState === 'hibernating'
  ) {
    // A stopped session's 'alive' marker is a straggler inside the stop
    // fallback's grace window; respawn retires its authenticated host before
    // launching the replacement.
    //
    // 日本語
    // 停止済みセッションの 'alive' は、停止の補助処理の猶予期間中に残った記録。
    // 再起動処理では、認証済みのホストを終了させてから
    // 後継ホストを起動する。
    if (!(state.sessionState === 'stopped' && state.processState === 'alive')) {
      return `its process is ${state.processState}`;
    }
  }
  if (
    state.sessionState === 'starting' ||
    state.sessionState === 'working' ||
    (state.sessionState === 'needs_input' &&
      getAgentViewActivityInputState(activity) !== 'soft_question')
  ) {
    return `it is ${state.sessionState}`;
  }
  return undefined;
}

// 【補足】PID のプロセスが存在するか調べる。process.kill(pid, 0) はシグナル 0（実際には何も送らない）で
// 存在確認だけを行う Unix の定番手法。EPERM（権限なし）は「存在するが他ユーザーのもの」なので true とする。
// 'code' in error は型ガードで、unknown 型の error から code プロパティを安全に読むために使っている。
function isPidRunning(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'EPERM'
    );
  }
}

// 【補足】starting / restarting のまま ready のタイムアウトより長く経過しているか（起動が止まっているか）を判定する。
function isStaleStartingState(
  state: AgentViewSessionStateFile,
  options: AgentViewSupervisorProcessOptions,
): boolean {
  if (
    state.processState !== 'starting' &&
    state.processState !== 'restarting'
  ) {
    return false;
  }
  const updatedAt = Date.parse(state.updatedAt);
  if (!Number.isFinite(updatedAt)) {
    return false;
  }
  const timeoutMs =
    options.workerReadyTimeoutMs ?? DEFAULT_WORKER_READY_TIMEOUT_MS;
  return (options.now?.() ?? new Date()).getTime() - updatedAt > timeoutMs;
}

// 【補足】起動・ready 待ちの途中でセッションが意図的に停止・削除されたことを表すエラー。
// 呼び出し元は isStoppedError() でこれを見分け、「起動失敗（failed）」ではなく「停止」として扱う。
class AgentViewSessionStoppedError extends Error {
  constructor(sessionId: string, kind: 'worker' | 'session') {
    super(`Agent View ${kind} ${sessionId} was stopped.`);
    this.name = 'AgentViewSessionStoppedError';
  }
}

function isStoppedError(error: unknown): boolean {
  return error instanceof AgentViewSessionStoppedError;
}

// 【補足】管理下のセッションを stopped として記録する。processState は、まだプロセスが終了処理中なら
// 'alive'、終了済みなら 'exited' を渡す。
async function markStoppedSession(
  sessionId: string,
  options: { globalDir?: string },
  processState: AgentViewSessionStateFile['processState'] = 'exited',
): Promise<void> {
  // Always write, even when the values are unchanged: the bumped updatedAt
  // is what lets a concurrent respawn observe a repeated stop through
  // ensureSessionStillLaunchable's stoppedAfterLaunch check.
  //
  // 日本語
  // 値が変わらなくても必ず書き込む。updatedAt を進めることで、
  // 並行した再起動が、停止操作が繰り返されたことを
  // ensureSessionStillLaunchable の stoppedAfterLaunch チェックで検知できる。
  await patchAgentViewSessionStateIf(
    sessionId,
    (existing) =>
      existing.ownership === 'managed'
        ? {
            sessionState: 'stopped',
            processState,
            updatedAt: new Date().toISOString(),
          }
        : undefined,
    options,
  );
}

// 【補足】ホストが自発的に終了したときの状態更新（trackHostExit から呼ばれる）。
// 既に終端状態（stopped/failed/completed）ならそれを維持し、そうでなければ終了コード 0 なら completed、
// それ以外（または起動中の終了）は failed にする。休止済み（hibernated）なら終了は想定どおりなので何もしない。
// 【注意: 実装との差異】下の英語コメントは「上の読み取り（the read above）」に言及しているが、
// この関数内には事前の読み取りは無い。判定はすべて patchAgentViewSessionStateIf のキュー内で行われる。
async function updateExitedSession(
  sessionId: string,
  exit: Extract<AgentViewPtyHostExit, { kind: 'exited' }>,
  options: { globalDir?: string },
): Promise<void> {
  const applied = await patchAgentViewSessionStateIf(
    sessionId,
    (existing) => {
      // Re-validate inside the queue: a concurrent stop verdict enqueued
      // after the read above must keep its terminal sessionState.
      //
      // 日本語
      // キューの中で再検証する。上の読み取りの後に並行した停止結果がキューに入った場合、
      // その終端の sessionState を維持しなければならない。
      if (
        existing.ownership !== 'managed' ||
        existing.processState === 'hibernated'
      ) {
        return undefined;
      }
      return {
        sessionState:
          existing.sessionState === 'stopped' ||
          existing.sessionState === 'failed' ||
          existing.sessionState === 'completed'
            ? existing.sessionState
            : exit.exitCode === 0 && existing.sessionState !== 'starting'
              ? 'completed'
              : 'failed',
        processState: 'exited',
        updatedAt: new Date().toISOString(),
      };
    },
    options,
  );
  if (applied) {
    // The exit verdict is authoritative: drop the persisted pids so later
    // liveness probes and signaling paths cannot target a reused pid.
    //
    // 日本語
    // 終了判定が確定したら、保存した PID を削除する。
    // 後の稼働確認やシグナル送信が、同じ PID を再利用した別プロセスに向かうのを防ぐ。
    await clearAgentViewWorkerPids(sessionId, options);
  }
}

// 【補足】起動失敗などで failed として記録する（code の既定は pty_launch_failed）。
// 既に stopped/completed なら終端状態を維持し、processState だけ exited に揃える。
// 【注意: 実装との差異】下の英語コメントの「上の読み取り（the read above）」に当たる処理は、
// この関数内には無い（updateExitedSession と同様）。
async function markFailedSession(
  sessionId: string,
  error: unknown,
  options: { globalDir?: string },
  code = 'pty_launch_failed',
): Promise<void> {
  const now = new Date().toISOString();
  const message = error instanceof Error ? error.message : String(error);
  await patchAgentViewSessionStateIf(
    sessionId,
    (existing) => {
      // Re-validate inside the queued mutation: a concurrent stop verdict
      // enqueued after the read above must keep its terminal sessionState.
      //
      // 日本語
      // キューに入れた更新の中で再検証する。並行した停止結果が
      // 上の読み取りの後でキューに入っていれば、その終端の sessionState を維持する。
      if (
        existing.ownership !== 'managed' ||
        existing.sessionState === 'stopped' ||
        existing.sessionState === 'completed'
      ) {
        return existing.ownership === 'managed' &&
          existing.processState !== 'exited'
          ? { processState: 'exited', updatedAt: now }
          : undefined;
      }
      return {
        sessionState: 'failed',
        processState: 'exited',
        updatedAt: now,
        lastError: { code, message, at: now },
      };
    },
    options,
  );
}

// A store read that returns nothing can mean the file never existed or a
// transient read failure (concurrent rewrite/rename). Only a missing file
// proves absence; fail closed on the present-but-unread case instead of
// reporting "not found", which would misroute the caller's verdict.
//
// 日本語
// ストアから値が返らない場合は、ファイルが存在しない場合と、
// 並行した書き換えや名前変更で一時的に読めない場合がある。
// 不在を確認できるのはファイルがない場合だけ。存在しても読めない場合は安全のため中止する。
// ここで「見つからない」と報告すると、呼び出し元が判定を誤る。
async function readOrThrowIfAbsent<T>(
  filePath: string,
  read: () => Promise<T | undefined>,
  missingMessage: string,
): Promise<T> {
  const filePresent = () =>
    fs.promises
      .access(filePath)
      .then(() => true)
      .catch(() => false);
  let value = await read();
  if (value) {
    return value;
  }
  if (!(await filePresent())) {
    throw new Error(missingMessage);
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    value = await read();
    if (value) {
      return value;
    }
    if (!(await filePresent())) {
      throw new Error(missingMessage);
    }
  }
  throw new Error(
    `Agent View record at ${filePath} is temporarily unreadable. Retry the operation.`,
  );
}

// 【補足】生死判定用にワーカー情報（PID など）を読む。ファイルが存在しない（ENOENT）なら undefined を返すが、
// 存在するのに読めない場合は短い待ち（50, 100, 150 ms）を挟んで再試行し、それでもだめなら例外にする。
// 「読めない」を「無い」と誤判定すると、生きているプロセスを死んだと扱ってしまうため。
// `(error as NodeJS.ErrnoException)` は型アサーション（Java のキャストに近いが実行時チェックは無い）。
async function readAgentViewWorkerForLiveness(
  sessionId: string,
  options: AgentViewStoreOptions,
): Promise<AgentViewWorkerFile | undefined> {
  const workerPath = getAgentViewSessionPaths(sessionId, options).workerPath;
  for (let attempt = 0; attempt <= 3; attempt++) {
    const worker = await readAgentViewWorker(sessionId, options);
    if (worker) {
      return worker;
    }
    try {
      await fs.promises.access(workerPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
    if (attempt < 3) {
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
  throw new Error(
    `Agent View record at ${workerPath} is temporarily unreadable. Retry the operation.`,
  );
}

// 【補足】ready / state などのワーカーイベントを状態・アクティビティ・ワーカーファイルへ反映する（workerEvent から呼ばれる）。
// 戻り値: 反映したら true、ガードにより破棄したら false。処理の流れ:
// 1. 状態を読む（一時的に読めない場合は readOrThrowIfAbsent が再試行）。管理対象外なら例外。
// 2. 持ち主のいない adopting 記録や、終了・休止・停止済みのセッションへの ready/state は破棄する
//    （死んだワーカーから遅れて届いたイベントで状態を巻き戻さないため）。
// 3. 状態を alive + 新しい sessionState に更新する（キュー内で再検証）。
// 4. activity を更新する: 要約・待ち内容・入力の種類・最終結果・機能一覧、配達済みマークなど。
// 5. 応答が返った（キュー済みプロンプトが処理された）と判断できれば、プロンプトのマーカーを消す。
// 6. ワーカーファイルの最終ハートビート時刻を更新する。
async function applyWorkerEvent(
  event: AgentViewWorkerEvent,
  options: { globalDir?: string },
  hasPendingInputControl = false,
  hostRegistered = false,
  readyWaiterPending = false,
): Promise<boolean> {
  const state = await readOrThrowIfAbsent(
    getAgentViewSessionPaths(event.sessionId, options).statePath,
    () => readAgentViewSessionState(event.sessionId, options),
    `No Agent View session found for ${event.sessionId}.`,
  );
  if (state.ownership !== 'managed' && state.ownership !== 'adopting') {
    throw new Error(`Agent View session ${event.sessionId} is not managed.`);
  }
  if (
    state.ownership === 'adopting' &&
    !hostRegistered &&
    !readyWaiterPending
  ) {
    // A ghost 'adopting' record left by a supervisor that died mid-adopt:
    // with no registered host and no pending ready wait, no live adoption
    // owns it, so its events must not advance it (toward 'managed').
    //
    // 日本語
    // adopt の途中に監視プロセスが終了すると、'adopting' レコードだけが残ることがある。
    // 登録されたホストも準備完了待ちもなければ、このレコードを担当する adopt は進行していない。
    // そのイベントによって 'managed' に向けて状態を進めてはいけない。
    return false;
  }
  if (
    (state.sessionState === 'stopped' ||
      state.processState === 'exited' ||
      state.processState === 'hibernated' ||
      // The hibernation sweep's point of no return: a straggler event must
      // not flip the record back to 'alive' once the sweep has committed
      // to hibernating (hibernation does not rotate the worker token, so
      // the event still authenticates).
      //
      // 日本語
      // ここは休止処理を取り消せなくなる境界。巡回処理が休止開始を確定したら、
      // 遅れて届いたイベントでレコードを 'alive' に戻してはいけない。
      // 休止処理はワーカーのトークンを更新しないため、
      // そのイベント自体の認証は引き続き成功する。
      state.processState === 'hibernating') &&
    (event.type === 'ready' || event.type === 'state')
  ) {
    // A buffered/in-flight event from a dead worker must not clobber the
    // exit verdict. A legitimate replacement worker's ready arrives only
    // after respawn writes processState 'starting'.
    //
    // 日本語
    // 終了したワーカーからバッファーに残ったイベントや伝送中だったイベントが届いても、
    // 終了判定を上書きしてはいけない。正当な後継ワーカーから準備完了が届くのは、
    // 再起動処理が processState を 'starting' にした後だけ。
    return false;
  }

  const now = event.at ?? new Date().toISOString();
  const activeCwd =
    event.type === 'ready' || event.type === 'state'
      ? path.resolve(event.cwd ?? state.activeCwd)
      : state.activeCwd;
  const sessionState =
    event.type === 'ready'
      ? 'idle'
      : event.type === 'state'
        ? event.sessionState
        : state.sessionState;

  let statePatchApplied = false;
  await patchAgentViewSessionStateIf(
    event.sessionId,
    (existing) => {
      // Re-validate inside the queued mutation: an exit verdict enqueued
      // after the guard read above must not be clobbered by this patch.
      //
      // 日本語
      // キューに入れた更新の中で再検証する。上の確認用読み取りの後にキューに入った
      // 終了結果を、この更新で上書きしてはいけない。
      if (
        (existing.ownership !== 'managed' &&
          existing.ownership !== 'adopting') ||
        ((existing.sessionState === 'stopped' ||
          existing.processState === 'exited' ||
          existing.processState === 'hibernated' ||
          existing.processState === 'hibernating') &&
          (event.type === 'ready' || event.type === 'state'))
      ) {
        return undefined;
      }
      statePatchApplied = true;
      return {
        sessionState,
        processState: 'alive',
        // The event authenticated against a registered host while the
        // record still says 'adopting' (e.g. refresh reconnected the
        // adoption's surviving host): finish the interrupted adoption.
        //
        // 日本語
        // レコードがまだ 'adopting' でも、登録済みホストでイベントの認証が成功した。
        // たとえば更新処理が、adopt の途中から生き残っていたホストへ再接続した場合。
        // 中断されていた adopt を完了させる。
        ...(existing.ownership === 'adopting' && hostRegistered
          ? { ownership: 'managed' }
          : {}),
        activeCwd,
        updatedAt: now,
        ...(event.type === 'ready' ? { lastError: undefined } : {}),
      };
    },
    options,
  );
  if (!statePatchApplied) {
    return false;
  }

  const existingActivity = await readAgentViewActivity(
    event.sessionId,
    options,
  );
  const dequeuePendingPrompt = shouldClearPendingPrompt(
    event,
    state,
    existingActivity,
    hasPendingInputControl,
  );
  const activityPatch =
    event.type === 'state' || event.type === 'ready'
      ? {
          ...(event.summary ? { summary: event.summary } : {}),
          ...(event.type === 'state'
            ? { waitingFor: event.waitingFor || undefined }
            : { waitingFor: undefined }),
          ...(event.type === 'state'
            ? {
                inputKind:
                  event.inputKind ??
                  inferInputKind(event.sessionState, event.waitingFor),
              }
            : { inputKind: undefined }),
          ...(event.type === 'state' && event.lastResult
            ? { lastResult: event.lastResult }
            : { lastResult: undefined }),
          capabilities:
            event.type === 'ready'
              ? (event.capabilities ?? [])
              : (existingActivity?.capabilities ?? []),
          ...(event.type === 'state' &&
          existingActivity &&
          event.promptId === existingActivity.queuedPromptId &&
          !existingActivity.queuedPromptDeliveredAt
            ? { queuedPromptDeliveredAt: now }
            : {}),
        }
      : { capabilities: [] };
  const lastActivityAt = shouldAdvanceActivityTime({
    event,
    previousState: state,
    nextSessionState: sessionState,
    existingActivity,
    activityPatch,
    hasPendingInputControl,
  })
    ? now
    : (existingActivity?.lastActivityAt ?? now);
  await writeAgentViewActivity(
    event.sessionId,
    {
      schemaVersion: 1,
      ...activityPatch,
      lastActivityAt,
    },
    options,
  );
  if (dequeuePendingPrompt) {
    // Route the dequeue through the queued mutation, re-validating the
    // marker inside it: a concurrent kill/send may have replaced the
    // marker after the activity read above, and erasing a fresh marker
    // would drop the double-submit guard for the newly queued prompt.
    //
    // 日本語
    // マーカーをキューから外す処理も、キューに入れた更新を通し、その中でマーカーを再検証する。
    // 並行した強制終了や送信により、上でアクティビティを読み取った後に
    // マーカーが置き換わっている可能性がある。新しいマーカーを消すと
    // 新たにキューに入ったプロンプトを二重送信から守れなくなる。
    const baselineMarker = existingActivity?.lastQueuedPromptAt;
    await patchAgentViewActivityIf(
      event.sessionId,
      (latest) =>
        hasPendingPrompt(latest) && latest.lastQueuedPromptAt === baselineMarker
          ? getDequeuedPromptActivityPatch()
          : undefined,
      options,
    );
  }
  await writeAgentViewWorker(
    event.sessionId,
    {
      schemaVersion: 1,
      protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
      platform: process.platform,
      lastHeartbeatAt: now,
      recentOutputBytes: 0,
    },
    options,
  );
  return true;
}

// 【補足】heartbeat イベントの反映。状態は変えず、ワーカーファイルの lastHeartbeatAt だけを更新する。
async function applyWorkerHeartbeatEvent(
  event: Extract<AgentViewWorkerEvent, { type: 'heartbeat' }>,
  options: { globalDir?: string },
): Promise<void> {
  const state = await readAgentViewSessionState(event.sessionId, options);
  if (!state) {
    throw new Error(`No Agent View session found for ${event.sessionId}.`);
  }
  if (state.ownership !== 'managed' && state.ownership !== 'adopting') {
    throw new Error(`Agent View session ${event.sessionId} is not managed.`);
  }

  await writeAgentViewWorker(
    event.sessionId,
    {
      schemaVersion: 1,
      protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
      platform: process.platform,
      lastHeartbeatAt: event.at ?? new Date().toISOString(),
      recentOutputBytes: 0,
    },
    options,
  );
}

// 【補足】キュー済みプロンプトのマーカー（二重送信防止の印）を消してよいかを判定する。
// 基本方針: ワーカーがそのプロンプトを受け取り、処理を終えた（idle / needs_input / completed などに戻った）と
// 確実に言えるときだけ消す。promptId による対応付けができればそれを優先する。
function shouldClearPendingPrompt(
  event: AgentViewWorkerEvent,
  previousState: AgentViewSessionStateFile,
  activity: AgentViewActivityFile | undefined,
  hasPendingInputControl = false,
): boolean {
  if (!hasPendingPrompt(activity)) {
    return false;
  }
  // A prompt/answer control still queued for the worker means the persisted
  // marker is the only durable record of an accepted prompt; a replacement
  // worker's ready must not erase it until the control is consumed.
  //
  // 日本語
  // ワーカーのキューに prompt または answer の制御メッセージが残っている場合、
  // 保存済みのマーカーが、受理済みプロンプトを永続化した唯一の記録になる。
  // 後継ワーカーの準備完了イベントで消してよいのは、制御メッセージが取り出された後。
  if (hasPendingInputControl) {
    return false;
  }
  const promptCorrelated =
    activity?.queuedPromptId !== undefined &&
    event.type === 'state' &&
    event.promptId === activity.queuedPromptId;
  if (activity?.queuedPromptId && !promptCorrelated) {
    return false;
  }
  // A queued-prompt marker newer than this event belongs to a prompt the
  // worker has not seen yet; a stale buffered event must not erase it.
  //
  // 日本語
  // このイベントより新しいプロンプトのマーカーは、ワーカーがまだ受け取っていない
  // プロンプトのもの。バッファーに残っていた古いイベントで消してはいけない。
  const queuedAt = activity?.lastQueuedPromptAt;
  if (!promptCorrelated && queuedAt && event.at && event.at <= queuedAt) {
    return false;
  }
  return (
    event.type === 'state' &&
    (event.sessionState === 'idle' ||
      event.sessionState === 'completed' ||
      (event.sessionState === 'needs_input' &&
        (event.waitingFor === 'response' || event.inputKind === 'soft') &&
        previousState.sessionState !== 'needs_input'))
  );
}

// 【補足】lastActivityAt（最後の活動時刻）を今の時刻に進めるべきかを判定する。
// この時刻は休止判定（アイドル時間）と古いプロンプトマーカーの掃除の根拠になるため、
// 意味のある変化（ready、working、状態遷移、要約・待ち内容・結果の変化、プロンプトの完了）があった時だけ進める。
// 同じ内容の state イベントが繰り返し届いても時刻を進めない。
// 引数は分割代入（destructuring）付きのオブジェクト 1 つで受け取る形（名前付き引数の代わり）。
function shouldAdvanceActivityTime({
  event,
  previousState,
  nextSessionState,
  existingActivity,
  activityPatch,
  hasPendingInputControl = false,
}: {
  event: AgentViewWorkerEvent;
  previousState: AgentViewSessionStateFile;
  nextSessionState: AgentViewSessionStateFile['sessionState'];
  existingActivity: AgentViewActivityFile | undefined;
  activityPatch: Partial<AgentViewActivityFile>;
  hasPendingInputControl?: boolean;
}): boolean {
  if (!existingActivity) {
    return true;
  }
  // While an input control is still queued the marker dequeue is
  // deliberately suppressed; advancing lastActivityAt here would poison the
  // wall-clock evidence shouldClearStalePendingPrompt trusts to declare the
  // queued-prompt marker drained.
  //
  // 日本語
  // 入力の制御メッセージがキューに残っている間は、意図的にマーカーを外さない。
  // ここで lastActivityAt を進めると、shouldClearStalePendingPrompt が
  // キュー内のプロンプトのマーカーを処理済みと判断するための
  // 実時間の根拠が崩れてしまう。
  if (hasPendingInputControl && hasPendingPrompt(existingActivity)) {
    return false;
  }
  if (event.type === 'ready') {
    return true;
  }
  if (event.type !== 'state') {
    return false;
  }
  if (event.sessionState === 'working') {
    return true;
  }
  if (previousState.sessionState !== nextSessionState) {
    return true;
  }
  if (
    activityPatch.summary !== undefined &&
    activityPatch.summary !== existingActivity.summary
  ) {
    return true;
  }
  if (
    activityPatch.waitingFor !== existingActivity.waitingFor ||
    activityPatch.inputKind !== existingActivity.inputKind
  ) {
    return true;
  }
  if (
    activityPatch.lastResult !== undefined &&
    activityPatch.lastResult !== existingActivity.lastResult
  ) {
    return true;
  }
  return (
    shouldClearPendingPrompt(
      event,
      previousState,
      existingActivity,
      hasPendingInputControl,
    ) && getQueuedPromptCount(existingActivity) > 0
  );
}

// 【補足】ワーカーが inputKind を明示しなかったときに推定する。入力待ちで waitingFor が 'response'
// （会話上の応答待ち）なら soft、それ以外（ツール承認待ちなど）は blocking とする。
function inferInputKind(
  sessionState: AgentViewSessionStateFile['sessionState'],
  waitingFor: string | undefined,
): 'blocking' | 'soft' | undefined {
  if (sessionState !== 'needs_input') {
    return undefined;
  }
  // Presentation compares waitingFor case-insensitively; infer must agree.
  //
  // 日本語
  // 表示側では waitingFor の大文字と小文字を区別しないため、推定側も同じように比較する。
  return waitingFor?.toLowerCase() === 'response' ? 'soft' : 'blocking';
}

// 【補足】取り残されたキュー済みプロンプトのマーカーを掃除する（list / peek / プロンプト投入時に呼ばれる）。
// 消さない場合: メモリ上に未配達の入力がある、promptId 付き（ワーカーからの明示的な対応付けを待つ）、
// shouldClearStalePendingPrompt が偽。消す場合はキュー内で最新値に対して再検証してから消す。
// 戻り値は（必要なら更新後の）activity。
async function clearStalePendingPromptIfNeeded(
  state: AgentViewSessionStateFile,
  activity: AgentViewActivityFile | undefined,
  store: { globalDir?: string },
  hasLiveInputControl: boolean,
): Promise<AgentViewActivityFile | undefined> {
  if (!activity || !hasPendingPrompt(activity)) {
    return activity;
  }
  if (hasLiveInputControl) {
    // This daemon still holds the undelivered input control, so the
    // persisted marker is provably not stale.
    //
    // 日本語
    // このデーモンが未配信の入力制御メッセージを保持しているので、
    // 永続化したマーカーは有効と判断できる。
    return activity;
  }
  if (activity.queuedPromptId) {
    return activity;
  }
  if (!shouldClearStalePendingPrompt(state, activity)) {
    return activity;
  }
  // Decide inside the queued mutation, re-validating against the latest
  // persisted record: a concurrent send may have written a fresh marker
  // after the read above, and an unqueued full write landing last would
  // erase it and drop the double-submit guard for the new prompt.
  //
  // 日本語
  // キューに入れた更新の中で、最新の保存済みレコードを再検証して判定する。
  // 上の読み取り後に、並行した送信が新しいマーカーを書いた可能性がある。
  // キューを通さない全体更新が後から書き込まれると、そのマーカーが消え、
  // 新しいプロンプトの二重送信を防げなくなる。
  const baselineMarker = activity.lastQueuedPromptAt;
  let result: AgentViewActivityFile | undefined;
  await patchAgentViewActivityIf(
    state.sessionId,
    (latest) => {
      if (
        !hasPendingPrompt(latest) ||
        latest.lastQueuedPromptAt !== baselineMarker
      ) {
        result = latest;
        return undefined;
      }
      if (latest.queuedPromptId) {
        result = latest;
        return undefined;
      }
      if (!shouldClearStalePendingPrompt(state, latest)) {
        result = latest;
        return undefined;
      }
      result = { ...latest, ...getDequeuedPromptActivityPatch() };
      return getDequeuedPromptActivityPatch();
    },
    store,
  );
  return result ?? activity;
}

// 【補足】永続化されたキュー済みプロンプトのマーカーを消す（kill / remove 時）。消したら true。
async function clearPersistedPromptQueue(
  sessionId: string,
  store: { globalDir?: string },
): Promise<boolean> {
  const activity = await readAgentViewActivity(sessionId, store);
  if (!activity || !hasPendingPrompt(activity)) {
    return false;
  }
  // Re-validate inside the queued mutation: a concurrent send may have
  // replaced the marker after the read above, and erasing a fresh marker
  // would drop the double-submit guard for the newly queued prompt.
  //
  // 日本語
  // キューに入れた更新の中で再検証する。上の読み取り後に並行した送信が
  // マーカーを置き換えた可能性があり、新しいマーカーを消すと
  // 新たにキューに入ったプロンプトを二重送信から守れなくなる。
  const baselineMarker = activity.lastQueuedPromptAt;
  return patchAgentViewActivityIf(
    sessionId,
    (latest) => {
      if (
        !hasPendingPrompt(latest) ||
        latest.lastQueuedPromptAt !== baselineMarker
      ) {
        return undefined;
      }
      return getDequeuedPromptActivityPatch();
    },
    store,
  );
}

// 【補足】マーカーが「もう処理済み」とみなせるかの判定。入力待ち（応答待ち・soft）で、
// 最後の活動時刻がプロンプト投入時刻より後なら、ワーカーはそのプロンプトを処理し終えたと判断する。
// 戻り値の型 `activity is AgentViewActivityFile` はユーザー定義の型ガードで、true の場合に
// 呼び出し元で activity が undefined でないと型が絞り込まれる。
function shouldClearStalePendingPrompt(
  state: AgentViewSessionStateFile,
  activity: AgentViewActivityFile | undefined,
): activity is AgentViewActivityFile {
  if (
    state.sessionState !== 'needs_input' ||
    (activity?.waitingFor !== 'response' && activity?.inputKind !== 'soft') ||
    !hasPendingPrompt(activity) ||
    !activity.lastQueuedPromptAt
  ) {
    return false;
  }
  const lastActivityAt = Date.parse(activity.lastActivityAt);
  const lastQueuedPromptAt = Date.parse(activity.lastQueuedPromptAt);
  return (
    Number.isFinite(lastActivityAt) &&
    Number.isFinite(lastQueuedPromptAt) &&
    lastActivityAt > lastQueuedPromptAt
  );
}

// 【補足】以下は RPC パラメーターの検証ヘルパー。params は外部から来る未検証の値なので
// Record<string, unknown> 型で受け取り、typeof などで実行時に型を確認してから使う。
function requireSessionId(params: Record<string, unknown> | undefined): string {
  const sessionId = params?.['sessionId'];
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error('Agent View session id is required.');
  }
  return sessionId;
}

function requireText(params: Record<string, unknown> | undefined): string {
  const text = params?.['text'];
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new Error('Agent View message text is required.');
  }
  return text;
}

function positiveIntegerParam(
  params: Record<string, unknown> | undefined,
  key: string,
): number {
  const value = params?.[key];
  if (!Number.isInteger(value) || Number(value) <= 0) {
    throw new Error(`Agent View ${key} must be a positive integer.`);
  }
  return Number(value);
}

// 【補足】adopt 要求のパラメーターを検証・整形する。セッション ID が '-' で始まるのを禁止しているのは、
// 【推測】CLI のオプションと誤認されるのを防ぐ多重防御（引数インジェクション対策）。
// buildResumeWorkerArgv() は --resume=<id> の連結形式を使うので、そこだけでも誤認は起きない。
function parseAdoptParams(params: Record<string, unknown> | undefined): {
  sessionId: string;
  resumeSessionId: string;
  projectCwd: string;
  activeCwd: string;
  approvalMode?: string;
  sandbox?: string;
  terminal: { columns: number; rows: number };
} {
  if (!params) {
    throw new Error('Agent View adoption params are required.');
  }
  // Canonicalize at the RPC boundary: registry keys, control-queue keys,
  // worker env values, and store-resolved ids must be one string; the
  // store lowercases directory names, so a raw mixed-case id here would
  // fork every lookup keyed on it. The raw spelling is kept separately:
  // the native session store is case-sensitive, so --resume must use it.
  //
  // 日本語
  // RPC の境界で ID を正規化する。レジストリ、制御キュー、
  // ワーカーの環境変数、ストアで解決した ID では同じ文字列を使う必要がある。
  // ストアはディレクトリ名を小文字にするため、ここで大文字混じりの ID を使うと、
  // その ID をキーとする検索で別々に扱われる。元の表記は別に保持する。
  // ネイティブのセッションストアは大文字と小文字を区別するため、--resume には元の表記を渡す。
  const rawSessionId = requireSessionId(params);
  if (rawSessionId.startsWith('-')) {
    throw new Error('Agent View sessionId must not start with "-".');
  }
  const sessionId = sanitizeSessionId(rawSessionId);
  const projectCwd = stringParam(params, 'projectCwd', { required: true });
  const activeCwd = stringParam(params, 'activeCwd', { required: true });
  if (!projectCwd || !activeCwd) {
    throw new Error('Agent View adoption cwd is required.');
  }
  const terminal = params['terminal'];
  if (!isRecord(terminal)) {
    throw new Error('Agent View adoption terminal size is required.');
  }
  const approvalMode = stringParam(params, 'approvalMode');
  const sandbox = stringParam(params, 'sandbox');
  return {
    sessionId,
    resumeSessionId: rawSessionId,
    projectCwd,
    activeCwd,
    ...(approvalMode !== undefined ? { approvalMode } : {}),
    ...(sandbox !== undefined ? { sandbox } : {}),
    terminal: {
      columns: positiveIntegerParam(terminal, 'columns'),
      rows: positiveIntegerParam(terminal, 'rows'),
    },
  };
}

// 【補足】サイドバンド経由で届いたワーカーイベントのパラメーターを検証し、型付きのイベント（判別可能なユニオン型、
// discriminated union）に変換する。type フィールドの値（ready / heartbeat / detach / state）で形が決まり、
// 未知の type は例外にする。`...(x !== undefined ? { x } : {})` は値があるときだけプロパティを含める定番の書き方。
function parseWorkerEvent(
  params: Record<string, unknown> | undefined,
): AgentViewWorkerEvent {
  if (!params) {
    throw new Error('Agent View worker event is required.');
  }
  const type = params['type'];
  const sessionId = params['sessionId'];
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error('Agent View worker event session id is required.');
  }
  if (type === 'ready') {
    const cwd = stringParam(params, 'cwd', { required: true });
    if (!cwd) {
      throw new Error('Agent View worker event cwd is required.');
    }
    const summary = stringParam(params, 'summary');
    const at = stringParam(params, 'at');
    return {
      type,
      sessionId,
      cwd,
      ...(summary !== undefined ? { summary } : {}),
      ...(at !== undefined ? { at } : {}),
      capabilities: stringArrayParam(params, 'capabilities'),
    };
  }
  if (type === 'heartbeat') {
    const at = stringParam(params, 'at');
    return {
      type,
      sessionId,
      ...(at !== undefined ? { at } : {}),
    };
  }
  if (type === 'detach') {
    const at = stringParam(params, 'at');
    return {
      type,
      sessionId,
      ...(at !== undefined ? { at } : {}),
    };
  }
  if (type === 'state') {
    const sessionState = params['sessionState'];
    if (!isAgentViewSessionState(sessionState)) {
      throw new Error('Agent View worker event state is invalid.');
    }
    const cwd = stringParam(params, 'cwd');
    const summary = stringParam(params, 'summary');
    const waitingForRaw = stringParam(params, 'waitingFor');
    // Normalize case at ingest: the dequeue gates and the presentation
    // layer compare waitingFor case-insensitively, so every consumer must
    // see the same casing.
    //
    // 日本語
    // 受信時に大文字と小文字を正規化する。キューから外す条件と表示層は、
    // waitingFor の大文字と小文字を区別せずに比較するため、
    // すべての利用側が同じ表記を受け取るようにする。
    const waitingFor = waitingForRaw?.toLowerCase();
    const inputKind = inputKindValue(params['inputKind']);
    const lastResult = stringParam(params, 'lastResult');
    const promptId = stringParam(params, 'promptId');
    const at = stringParam(params, 'at');
    return {
      type,
      sessionId,
      sessionState,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(waitingFor !== undefined ? { waitingFor } : {}),
      ...(inputKind !== undefined ? { inputKind } : {}),
      ...(lastResult !== undefined ? { lastResult } : {}),
      ...(promptId !== undefined ? { promptId } : {}),
      ...(at !== undefined ? { at } : {}),
    };
  }
  throw new Error('Agent View worker event type is invalid.');
}

function stringParam(
  params: Record<string, unknown>,
  key: string,
  options: { required?: boolean } = {},
): string | undefined {
  const value = params[key];
  if (typeof value === 'string' && value.length > 0) return value;
  if (options.required) {
    throw new Error(`Agent View ${key} is required.`);
  }
  return undefined;
}

// 【補足】配列パラメーターから文字列要素だけを取り出す。filter の `(item): item is string` は型ガードで、
// 結果の型を string[] に絞り込む。
function stringArrayParam(
  params: Record<string, unknown>,
  key: string,
): string[] {
  const value = params[key];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

// 【補足】既存セッションを再開するためのワーカー起動引数（--resume=<id> と承認モード）を、
// 現在の qwen CLI の起動コマンド（current-cli-argv.ts）に付けて組み立てる。
function buildResumeWorkerArgv(
  sessionId: string,
  approvalMode?: string,
): string[] {
  // Attached form: the id stays one token even if it starts with '-', so
  // the argument parser can never drop or reinterpret it as a flag.
  //
  // 日本語
  // フラグに値を連結すると、ID が '-' で始まっても 1 つのトークンのままになる。
  // 引数パーサーが ID を落としたり、フラグとして解釈したりすることを防げる。
  return buildCurrentQwenCliArgv([
    `--resume=${sessionId}`,
    ...(approvalMode ? [`--approval-mode=${approvalMode}`] : []),
  ]);
}

// 【補足】resume 用の起動情報を現在の環境に合わせて作り直す。実行ファイルのパス、引数、
// サンドボックス用の環境変数を更新し、token が渡されればサイドバンド認証トークンの環境変数（QWEN_AGENT_VIEW_TOKEN）も差し替える。
// `{ [QWEN_AGENT_VIEW_TOKEN]: token }` は計算されたプロパティ名（定数の値をキーにする書き方）。
function refreshResumeWorkerLaunch(
  launch: AgentViewLaunchFile,
  token?: string,
): AgentViewLaunchFile {
  return {
    ...launch,
    entrypoint: getCurrentQwenCliEntrypoint(),
    // --resume must keep the original spelling: the native session store
    // is case-sensitive and the canonical id may rewrite it.
    //
    // 日本語
    // --resume では元の表記を保つ。ネイティブのセッションストアは大文字と小文字を区別し、
    // 正規化した ID では元の表記と異なる場合がある。
    argv: buildResumeWorkerArgv(
      launch.resumeSessionId ?? launch.sessionId,
      launch.approvalMode,
    ),
    env: {
      ...launch.env,
      ...getResumeWorkerSandboxEnv(launch.sandbox),
      ...(token === undefined ? {} : { [QWEN_AGENT_VIEW_TOKEN]: token }),
    },
  };
}

// 【補足】保存されたサンドボックス設定を環境変数（QWEN_SANDBOX / QWEN_SANDBOX_IMAGE）に変換する。
// 設定は JSON（{command, image}）の場合と、単なるコマンド名の場合があるので両方に対応する。
function getResumeWorkerSandboxEnv(
  sandbox: string | undefined,
): Record<string, string> {
  if (!sandbox) return {};
  try {
    const parsed: unknown = JSON.parse(sandbox);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'command' in parsed &&
      typeof parsed.command === 'string'
    ) {
      return {
        QWEN_SANDBOX: parsed.command,
        ...('image' in parsed && typeof parsed.image === 'string'
          ? { QWEN_SANDBOX_IMAGE: parsed.image }
          : {}),
      };
    }
  } catch {
    // Plain command names are not JSON.
    //
    // 日本語
    // コマンド名をそのまま書いた値は JSON ではない。
  }
  return { QWEN_SANDBOX: sandbox };
}

// 【補足】新しいトークン入りの resume 用起動情報を作って保存し、それを返す（respawn から呼ばれる）。
async function writeResumeWorkerLaunch(
  launch: AgentViewLaunchFile,
  token: string,
  store: { globalDir?: string },
): Promise<AgentViewLaunchFile> {
  const resumeLaunch = refreshResumeWorkerLaunch(launch, token);
  await writeAgentViewLaunch(resumeLaunch, store);
  return resumeLaunch;
}

// 【補足】起動情報が「既存セッションの再開（--resume）」用かどうかを判定する。新形式（--resume=<id>）と旧形式の両方を認識する。
function isResumeWorkerLaunch(launch: AgentViewLaunchFile): boolean {
  const expected = launch.resumeSessionId ?? launch.sessionId;
  if (launch.argv.includes(`--resume=${expected}`)) {
    return true;
  }
  // Legacy launches used the split form; keep accepting it so stored
  // records still get refreshed to the attached form.
  //
  // 日本語
  // 以前の起動記録ではフラグと値を別の引数にしていた。その形式も引き続き受け付け、
  // 保存済みの記録を連結形式に更新できるようにする。
  const resumeIndex = launch.argv.indexOf('--resume');
  return resumeIndex >= 0 && launch.argv[resumeIndex + 1] === expected;
}

// 【補足】ワーカーからの要求に含まれるトークンを検証する（認証）。ディスクにはトークンそのものではなく
// ダイジェスト（ハッシュ値）だけが保存されているので、受け取ったトークンをハッシュ化して比較する。
// 検証に失敗したら例外。呼び出し元: このファイルの workerEvent / workerControl と、
// supervisor-runner.ts の authorizeSideband（サイドバンド要求の認可）。
export async function requireValidWorkerToken(
  sessionId: string,
  params: Record<string, unknown> | undefined,
  options: { globalDir?: string },
): Promise<void> {
  const token = params?.['token'];
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('Agent View worker token is required.');
  }
  const worker = await readOrThrowIfAbsent(
    getAgentViewSessionPaths(sessionId, options).workerPath,
    () => readAgentViewWorker(sessionId, options),
    `No Agent View worker token found for ${sessionId}.`,
  );
  if (!worker.tokenDigest) {
    throw new Error(`No Agent View worker token found for ${sessionId}.`);
  }
  if (!tokenDigestMatches(token, worker.tokenDigest)) {
    throw new Error('Agent View worker token is invalid.');
  }
}

// 【補足】timingSafeEqual は比較にかかる時間が内容によらず一定になる比較関数で、
// 処理時間の差から正解を推測するタイミング攻撃（timing attack）を防ぐ。長さが違うと例外になるため先に長さを比べている。
function tokenDigestMatches(token: string, expectedDigest: string): boolean {
  const actual = Buffer.from(digestAgentViewWorkerToken(token), 'hex');
  const expected = Buffer.from(expectedDigest, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// 【補足】値が（配列でない）プレーンなオブジェクトかを調べる型ガード。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】セッションが存在し、管理下（managed）であることを確認する。そうでなければ例外。
async function requireKnownSession(
  sessionId: string,
  options: { globalDir?: string },
): Promise<void> {
  const state = await readAgentViewSessionState(sessionId, options);
  if (!state) {
    throw new Error(`No Agent View session found for ${sessionId}.`);
  }
  if (state.ownership !== 'managed') {
    throw new Error(`Agent View session ${sessionId} is not managed.`);
  }
}

// 【補足】ユーザーが指定したセッション ID（先頭の一部だけでもよい、git の短縮ハッシュのような使い方）を
// 正式なセッション ID に解決する。手順:
// 1. 完全一致するセッションがあればそれを使う（管理下でなければ例外。allowRemoving なら removing も許可）。
// 2. 完全一致のディレクトリはあるが読めない場合は、前方一致に進まず例外（誤ったセッションを操作しないため）。
// 3. セッションディレクトリを列挙し、大文字小文字を無視した前方一致で候補を集める。
// 4. 候補が 1 件ならそれ、複数なら「曖昧」エラー、0 件なら「見つからない」エラー。
async function resolveManagedSessionId(
  requestedSessionId: string,
  options: { globalDir?: string },
  resolveOptions: { allowRemoving?: boolean } = {},
): Promise<string> {
  const exact = await readAgentViewSessionState(requestedSessionId, options);
  if (exact) {
    if (
      exact.ownership !== 'managed' &&
      !(resolveOptions.allowRemoving && exact.ownership === 'removing')
    ) {
      throw new Error(
        `Agent View session ${requestedSessionId} is not managed.`,
      );
    }
    return exact.sessionId;
  }

  // The exact session directory exists but its state is unreadable right
  // now: refuse instead of falling through to prefix matching, which
  // could route a stop/kill at a different session.
  //
  // 日本語
  // 完全一致するセッションディレクトリは存在するが、今は状態を読み取れない。
  // 前方一致に切り替えると、停止や強制終了が別のセッションに向く可能性があるので、
  // ここでは処理を拒否する。
  const exactDirExists = await fs.promises
    .access(getAgentViewSessionPaths(requestedSessionId, options).sessionDir)
    .then(() => true)
    .catch(() => false);
  if (exactDirExists) {
    throw new Error(
      `Agent View session ${requestedSessionId} is temporarily unreadable. Retry the operation.`,
    );
  }

  const requestedPrefix = requestedSessionId.toLowerCase();
  // Enumerate the session directories directly: listAgentViewSessionStates
  // fail-softs unreadable entries, which would shrink the candidate set and
  // could route this operation at the wrong session.
  //
  // 日本語
  // セッションディレクトリを直接列挙する。listAgentViewSessionStates は
  // 読み取れない項目を飛ばすため、候補が減り、
  // 誤ったセッションに操作を送る可能性がある。
  let candidates: string[];
  try {
    candidates = await fs.promises.readdir(
      getAgentViewStorePaths(options).jobsDir,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      candidates = [];
    } else {
      throw new Error(
        `Agent View session ${requestedSessionId} is temporarily unreadable. Retry the operation.`,
      );
    }
  }
  const matches: string[] = [];
  for (const candidate of candidates) {
    if (!candidate.toLowerCase().startsWith(requestedPrefix)) {
      continue;
    }
    const state = await readAgentViewSessionState(candidate, options);
    if (!state) {
      throw new Error(
        `Agent View session ${candidate} is temporarily unreadable. Retry the operation.`,
      );
    }
    if (
      state.ownership === 'managed' ||
      (resolveOptions.allowRemoving && state.ownership === 'removing')
    ) {
      matches.push(state.sessionId);
    }
  }
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length > 1) {
    throw new Error(
      `Agent View session id ${requestedSessionId} is ambiguous. Use a longer id.`,
    );
  }
  throw new Error(`No Agent View session found for ${requestedSessionId}.`);
}

// 【補足】オプションからストア（supervisor-store.ts）用の設定（globalDir）だけを取り出す。
function storeOptions(options: AgentViewSupervisorProcessOptions): {
  globalDir?: string;
} {
  return {
    ...(options.globalDir ? { globalDir: options.globalDir } : {}),
  };
}

// 【補足】SHA-256 の先頭 12 桁（16 進）を返す。ソケットのパスやパイプ名を短く決定的に作るために使う。
function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}
