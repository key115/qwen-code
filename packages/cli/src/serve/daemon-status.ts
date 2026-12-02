/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MAX_REGISTERED_WORKSPACES } from './workspace-inputs.js';
import type { ServeProtocolVersions } from './capabilities.js';
import type { AcpHttpHandle, AcpHttpSnapshot } from './acp-http/index.js';
import {
  ACP_PRE_ATTACH_MAX_FRAMES_GLOBAL,
  ACP_PRE_ATTACH_MAX_FRAMES_PER_CONNECTION,
  ACP_PRE_ATTACH_MAX_FRAMES_PER_STREAM,
  ACP_PRE_ATTACH_MAX_PAYLOAD_BYTES_GLOBAL,
  ACP_PRE_ATTACH_MAX_PAYLOAD_BYTES_PER_CONNECTION,
} from './acp-http/pre-attach-budget.js';
import type { DeviceFlowRegistry } from './auth/device-flow.js';
import type {
  DaemonLogger,
  DaemonLogHealth,
  DaemonLogIssue,
  DaemonLogMode,
} from './daemon-logger.js';
import type {
  AcpSessionBridge,
  BridgeDaemonStatusSnapshot,
} from './acp-session-bridge.js';
import {
  MAX_CHILD_HEAP_MB,
  MIN_CHILD_HEAP_MB,
  recommendedChildShareMb,
  type DaemonMemoryBudget,
} from '@qwen-code/acp-bridge/daemonMemoryBudget';
import type {
  ChildHeapMode,
  ChildHeapPolicySnapshot,
} from '@qwen-code/acp-bridge/childHeapPolicy';
import {
  computeDaemonMemoryPressure,
  type DaemonMemoryPressure,
} from './daemon-memory-pressure.js';
import { isLoopbackBind } from './loopback-binds.js';
import type { RateLimiterInstance, RateLimitTier } from './rate-limit.js';
import type { ServeOptions } from './types.js';
import type { ChannelWorkerSnapshot } from './channel-worker-supervisor.js';
import type { ChannelRestoreFailure } from './channel-restore-failures.js';
import {
  MAX_CHANNEL_STARTUP_FAILURES,
  MAX_CHANNEL_STARTUP_FAILURE_CHANNEL_LENGTH,
} from './channel-worker-startup-ipc.js';
import type { ChannelWorkerGroupSnapshot } from './channel-worker-group.js';
import type { DaemonMetricsBucket } from './daemon-metrics-ring.js';
import type {
  DaemonWorkspaceService,
  WorkspaceRequestContext,
} from './workspace-service/index.js';
import type { TotalSessionAdmissionSnapshot } from './total-session-admission.js';
import type { LoadAdmissionSnapshot } from './load-admission.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import { isInternalWorkspaceRuntime } from './workspace-runtime-visibility.js';
import type { ListenerKind } from './local-control/listener-identity.js';
import type { StreamOccupancySnapshot } from './sse-occupancy.js';

// 【補足】このファイルの役割: `qwen serve` デーモンの総合ステータス（`GET /daemon/status`）の
// レスポンスを組み立てる。デーモンのバージョン・起動情報、セキュリティ設定、各種上限値（limits）、
// 実行時の状態（セッション数・権限待ち・ACP 接続・レート制限・メモリ・チャネルワーカー・ログの健全性）、
// ワークスペースごとの環境/プリフライト情報を集め、問題があれば issues（warning/error）として列挙する。
// 主な呼び出し元: packages/cli/src/serve/routes/daemon-status.ts の `/daemon/status` ハンドラーが
// parseDaemonStatusDetail() と buildDaemonStatusResponse() を呼ぶ。入力となる各種スナップショット取得関数は
// run-qwen-serve.ts → server.ts 経由で渡される。
// また SSE（長時間ストリーム）の受け入れ上限の算出（resolveSseAdmissionCaps / sseMaxConnections 等）も
// ここに置かれ、server.ts・routes/sse-events.ts・routes/health.ts などから利用される。
// 関連: daemon-memory-pressure.ts（メモリ逼迫度）、daemon-metrics-ring.ts（時系列メトリクス）、
// daemon-logger.ts（ログの健全性）、daemon-status-provider.ts（ワークスペースのプリフライト）。

// Re-export so downstream consumers (server.ts, routes, the SDK type mirror)
// import the bucket shape from the status module alongside the rest of the
// response contract, matching how DaemonPerfSnapshot is sourced.
// 再エクスポートしておくことで、下流の利用者（server.ts、各ルート、SDK 側の型ミラー）が
// バケットの形をレスポンス契約の他の部分と一緒にこのステータスモジュールから import できる。
// DaemonPerfSnapshot の取得元と揃えるためでもある。
export type { DaemonMetricsBucket };

// 【補足】DEFAULT_LISTENER_MAX_CONNECTIONS: リスナーの最大接続数が未指定時の既定値（server.maxConnections 相当）。
// SECTION_TIMEOUT_MS: 各ワークスペースセクション（ACP 子プロセスへの問い合わせ等）を待つ上限。超えたら timeout 扱い。
// CAPACITY_WARNING_RATIO: 上限の 80% に達したら警告（warning）issue を出す。
const DEFAULT_LISTENER_MAX_CONNECTIONS = 256;
const SECTION_TIMEOUT_MS = 1_000;
const CAPACITY_WARNING_RATIO = 0.8;

// 【補足】detail=summary は軽量な要約、detail=full はセッション一覧や ACP 接続一覧などを含む詳細。
export type DaemonStatusDetail = 'summary' | 'full';
export type DaemonStatusLevel = 'ok' | 'warning' | 'error';
type SectionStatus = DaemonStatusLevel | 'unavailable';
type IssueSeverity = 'warning' | 'error';
type SectionSummary = Record<string, string | number | boolean | null>;
type StatusRecord = Record<string, unknown>;

export type DaemonStartupPreheatStatus =
  | 'external_bridge'
  | 'not_scheduled'
  | 'scheduled'
  | 'running'
  | 'succeeded'
  | 'failed';

// 【補足】起動時の計測値。プロセス開始から listen 完了までの時間や、ACP 子プロセスの事前起動
// （preheat: 初回リクエストを速くするための予熱）の状態を記録する。
export interface DaemonStartupSnapshot {
  processStartedAt: string;
  listenerReadyAt?: string;
  processToListenMs?: number;
  runQwenServeToListenMs?: number;
  preheat: {
    status: DaemonStartupPreheatStatus;
    durationMs?: number;
    error?: string;
  };
}

// 【補足】ステータスに載る「問題」1 件。code は機械可読な種別、severity は warning/error、
// section は関連するセクション名（任意）。全 issue の最悪の severity が全体の status になる（rollupStatus）。
export interface DaemonStatusIssue {
  code:
    | 'session_capacity_high'
    | 'total_session_capacity_high'
    | 'connection_capacity_high'
    | 'pending_permissions'
    | 'acp_channel_down'
    | 'preflight_error'
    | 'mcp_budget_warning'
    | 'mcp_budget_exhausted'
    | 'rate_limit_hits'
    | 'workspace_status_unavailable'
    | 'channel_worker_exited'
    | 'channel_worker_partial_connect'
    | 'channel_restore_failed'
    | 'daemon_runtime_starting'
    | 'daemon_runtime_failed'
    | 'daemon_log_degraded'
    | 'daemon_memory_pressure'
    | 'system_overloaded';
  severity: IssueSeverity;
  message: string;
  section?: string;
}

export interface ParseDaemonStatusDetailResult {
  ok: boolean;
  detail?: DaemonStatusDetail;
}

// 【補足】buildDaemonStatusResponse の入力。デーモン各部の状態を「取得関数（getter）」として受け取り、
// ステータス要求のたびに最新値を読む。`?` 付きの項目は構成によって存在しない（例: 単一ワークスペース時の
// getChannelWorkerSnapshots、メモリ予算なしの getChildHeapPolicySnapshot）。
export interface BuildDaemonStatusOptions {
  opts: ServeOptions;
  boundWorkspace: string;
  bridge: AcpSessionBridge;
  workspaceRegistry?: WorkspaceRegistry;
  workspace: DaemonWorkspaceService;
  daemonLog?: DaemonLogger;
  qwenCodeVersion?: string;
  acpHandle?: AcpHttpHandle;
  rateLimiter?: RateLimiterInstance;
  getRestSseActive: () => number;
  getStreamOccupancy: () => StreamOccupancySnapshot;
  features: readonly string[];
  protocolVersions: ServeProtocolVersions;
  supportedDeviceFlowProviders: readonly string[];
  deviceFlowRegistry: DeviceFlowRegistry;
  sessionShellCommandEnabled: boolean;
  startup?: DaemonStartupSnapshot;
  getChannelWorkerSnapshot?: () => ChannelWorkerSnapshot;
  getChannelWorkerSnapshots?: () => ChannelWorkerGroupSnapshot[];
  getChannelRestoreFailures?: () => readonly ChannelRestoreFailure[];
  maxChannelControlWorkspaces?: number;
  getPerfSnapshot?: () => DaemonPerfSnapshot;
  getMetricsSeries?: () => DaemonMetricsBucket[];
  getTotalSessionAdmissionSnapshot?: () => TotalSessionAdmissionSnapshot;
  getLoadAdmissionSnapshot?: () => LoadAdmissionSnapshot;
  /** Returns undefined when no policy was built — direct-embed, or no budget. （ポリシーが構築されていない場合（直接埋め込み、または予算なし）は undefined を返す） */
  getChildHeapPolicySnapshot?: () => ChildHeapPolicySnapshot | undefined;
  getCommittedAcpChildCount?: () => number;
  childAdmissionEnforced?: boolean;
}

// 【補足】ワークスペースごとの各セクション（env / preflight など）の結果の入れ物。ジェネリクス T は data の型。
// 取得に失敗・タイムアウトした場合は status='unavailable' で error に理由を入れる（collectSection 参照）。
interface DaemonStatusSection<T> {
  status: SectionStatus;
  durationMs: number;
  summary?: SectionSummary;
  data?: T;
  error?: {
    kind: 'timeout' | 'error';
    message: string;
  };
}

type WorkspaceStatusSection = DaemonStatusSection<unknown>;

interface FullDaemonStatus {
  sessions: BridgeDaemonStatusSnapshot['sessions'];
  acpMounts: AcpHttpSnapshot['mounts'];
  acpConnections: AcpHttpSnapshot['connections'];
  workspace: Record<string, WorkspaceStatusSection>;
  auth: {
    supportedDeviceFlowProviders: string[];
    pendingDeviceFlowCount: number;
  };
}

interface WorkspaceBridgeStatusSnapshot {
  workspaceCwd: string;
  internal?: boolean;
  snapshot: BridgeDaemonStatusSnapshot;
  lastActivity: number | null;
}

interface DaemonStatusSecurity {
  tokenConfigured: boolean;
  requireAuth: boolean;
  loopbackBind: boolean;
  allowOriginConfigured: boolean;
  allowOriginMode: string;
  sessionShellCommandEnabled: boolean;
}

interface DaemonStatusLimits {
  maxRegisteredWorkspaces: number;
  maxChannelControlWorkspaces?: number;
  maxSessions: number | null;
  maxTotalSessions: number | null;
  maxPendingPromptsPerSession: number | null;
  listenerMaxConnections: number | null;
  /**
   * Effective admission cap for concurrent long-lived streams across every
   * surface (`runtime.transport.streamOccupancy.total` is the live
   * occupancy; `restSseActive` remains the REST event surface alone).
   * `null` = unlimited (listener cap disabled, or explicit opt-out).
   *
   * 日本語
   * すべての経路（surface）をまたいだ、同時に存在できる長時間ストリームの実効的な受け入れ上限
   * （現在の占有数は `runtime.transport.streamOccupancy.total`。`restSseActive` は引き続き
   * REST のイベント経路だけの値）。`null` は無制限（リスナー上限が無効、または明示的なオプトアウト）。
   */
  maxSseConnections?: number | null;
  /**
   * Per-listener admission clamps paired with `maxSseConnections`
   * (issue #17554). Each pairing listener keeps its own short-request
   * headroom; `null` = unlimited. Additive — older daemons omit it.
   *
   * 日本語
   * `maxSseConnections` と対になる、リスナーごとの受け入れ上限（issue #17554）。各ペアリング用
   * リスナーは短いリクエスト用の余裕を独自に確保する。`null` は無制限。追加的なフィールドで、
   * 古いデーモンはこれを出力しない。
   * 【補足】`Record<ListenerKind, ...>` は「ListenerKind の各値をキーに持つオブジェクト」の型（Java の EnumMap に近い）。
   */
  maxSseConnectionsPerListener?: Record<ListenerKind, number | null>;
  eventRingSize: number;
  eventRingMaxBytes: number;
  compactedReplayMaxBytes: number;
  maxJournalEvents: number;
  maxJournalBytes: number;
  promptDeadlineMs: number | null;
  writerIdleTimeoutMs: number | null;
  channelIdleTimeoutMs: number;
  sessionIdleTimeoutMs: number;
  sessionPromptSettledCloseGraceMs: number;
  acpConnectionCap: number | null;
  acpPreAttachMaxFramesPerStream: number | null;
  acpPreAttachMaxFramesPerConnection: number | null;
  acpPreAttachMaxFramesGlobal: number | null;
  acpPreAttachMaxPayloadBytesPerConnection: number | null;
  acpPreAttachMaxPayloadBytesGlobal: number | null;
  /**
   * The daemon's resolved memory figures and child policy. `null` on paths
   * that resolve none, such as direct-embed bridges.
   *
   * 日本語
   * デーモンが解決したメモリ関連の数値と子プロセスのポリシー。何も解決しない経路
   * （直接埋め込みのブリッジなど）では `null`。
   */
  memory: DaemonStatusMemoryLimits | null;
}

// 【補足】ステータスの limits.memory に載るメモリ予算の情報。ACP 子プロセス（実際に LLM・ツールを動かす
// 別プロセス）の同時起動数と、子ごとの V8 ヒープ上限（--max-old-space-size）をメモリ予算から割り当てる仕組みの状態。
// mode は off / observe / admit / enforce（観測のみ〜実際に強制まで）。
export interface DaemonStatusMemoryLimits {
  /**
   * True only when managed child-count admission and the fixed old-space
   * ceiling are both applied. Does not bound total process RSS. Adaptive
   * journal growth is reported separately under `journalGrowth`.
   *
   * 日本語
   * 管理された子プロセス数の受け入れ制御と、固定の old 領域上限の両方が適用されている場合にのみ true。
   * プロセスの RSS 合計を制限するものではない。適応的なジャーナル拡張は `journalGrowth` で別途報告される。
   */
  enforced: boolean;
  /**
   * Adaptive live-journal growth derived from this budget: session caps really do
   * grow within this pool mid-turn (per-session effective limits appear on
   * each session diagnostic in `detail=full`). `null` when growth is
   * disabled (an operator-pinned journal cap, or a budget that leaves no
   * usable pool). The pool is owned daemon-wide: every workspace bridge
   * accounts its sessions against the same single aggregate.
   *
   * 日本語
   * この予算から導かれる、ライブジャーナル（セッションのイベント履歴）の適応的な拡張。セッションの上限は
   * ターンの途中でもこのプールの範囲内で実際に拡大する（セッションごとの実効上限は `detail=full` の
   * 各セッション診断に表示される）。拡張が無効な場合は `null`（運用者がジャーナル上限を固定した、
   * または予算に使えるプールが残らない場合）。プールはデーモン全体で 1 つであり、すべての
   * ワークスペースのブリッジが自分のセッションを同じ単一の集計に対して計上する。
   */
  journalGrowth: {
    poolBytes: number;
    hardCapBytes: number;
    baselineMaxEvents: number;
    baselineMaxBytes: number;
  } | null;
  /**
   * The fixed per-child heap partition, applied only under `enforce`.
   * `null` when no policy was built.
   *
   * 日本語
   * 子プロセスごとの固定ヒープ割り当て。実際に適用されるのは `enforce` の場合のみ。
   * ポリシーが構築されていなければ `null`。
   */
  childHeap: {
    mode: ChildHeapMode;
    admissionEnforced: boolean;
    /**
     * Children the pool could host at once. 0 when no partition can be
     * modeled — either the pool cannot cover one child at the minimum heap,
     * or the ceiling would land under that minimum once capped at today's
     * host-derived one. `null` under `off`, which models nothing and so is
     * not the same claim as a pool that hosts zero children.
     *
     * 日本語
     * プールが同時に収容できる子プロセス数。割り当てをモデル化できない場合は 0
     * （プールが最小ヒープで子 1 つ分も賄えない、または現在のホスト由来の上限で頭打ちにすると
     * 上限値が最小値を下回ってしまう場合）。`off` では `null`。`off` は何もモデル化しないので、
     * 「子を 0 個収容するプール」と同じ主張ではないため区別している。
     */
    maxConcurrentChildren: number | null;
    /**
     * What each receives under `enforce`. Never 0 and never below
     * `modeled.minChildHeapMb`; `null` instead, both under `off` and wherever
     * the partition cannot be modeled within that floor.
     *
     * 日本語
     * `enforce` で各子プロセスが受け取るヒープ上限（MB）。0 になることも `modeled.minChildHeapMb` を
     * 下回ることもない。代わりに、`off` の場合と、その下限内で割り当てをモデル化できない場合は `null`。
     */
    perChildCeilingMb: number | null;
    /**
     * Spawns that would have exceeded `maxConcurrentChildren`. Admission
     * pressure only: 0 does **not** prove the workload fits the ceiling.
     * Under `observe` and `admit`, children retain the legacy heap arguments.
     *
     * Two known sources of counts that are not capacity pressure: a channel
     * swap on a daemon already at `maxConcurrentChildren` books one, because
     * the terminating child is counted until it exits; and on a host too
     * small to model a partition this equals the total ACP spawn count, with
     * `insufficientMemory` as the field that says why.
     *
     * 日本語
     * `maxConcurrentChildren` を超えていたはずの起動（spawn）の回数。受け入れ圧力を示すだけであり、
     * 0 でもワークロードが上限に収まっていることの **証明にはならない**。`observe` と `admit` では、
     * 子プロセスは従来のヒープ引数のまま起動される。
     *
     * 容量圧力ではないのに計上される既知のケースが 2 つある: (1) 既に `maxConcurrentChildren` に
     * 達しているデーモンでチャネルを差し替えると 1 回計上される（終了中の子が終了するまで数えられるため）。
     * (2) 割り当てをモデル化できないほど小さいホストでは、この値は ACP の起動総数と等しくなり、
     * その理由は `insufficientMemory` フィールドが示す。
     */
    refusals: number;
  } | null;
  /** What was asked for: the flag value, or half of available memory. （要求された予算: フラグの値、または利用可能メモリの半分） */
  configuredBudgetMb: number;
  /** `configured` capped at resolved cgroup/host memory. （`configured` を解決済みの cgroup/ホストのメモリ量で頭打ちにした値） */
  effectiveBudgetMb: number;
  budgetSource: 'flag' | 'derived';
  /** Cgroup limit when one applies, otherwise host total. （cgroup の上限があればその値、無ければホストの総メモリ） */
  availableMemoryMb: number;
  availableMemorySource: 'constrained' | 'host';
  insufficientMemory: boolean;
  /**
   * Derived memory model used to calculate child-count admission and the
   * fixed old-space ceiling. These values do not reserve physical memory.
   *
   * 日本語
   * 子プロセス数の受け入れ制御と固定の old 領域上限の計算に使う、導出されたメモリモデル。
   * これらの値は物理メモリを予約するものではない。
   */
  modeled: {
    rootReserveMb: number;
    childPoolMb: number;
    minChildHeapMb: number;
    maxChildHeapMb: number;
    /**
     * A conservative model of the ceiling an ACP child receives today, with no
     * budget involved. Re-derived rather than observed, so it can sit below
     * the figure a child actually receives (see the spawn-path divergences).
     *
     * 日本語
     * 予算が関与しない場合に、ACP 子プロセスが現在受け取るヒープ上限の保守的なモデル値。
     * 観測値ではなく再導出した値なので、子が実際に受け取る値より低く出ることがある
     * （起動経路ごとの差異を参照）。
     */
    legacyChildCeilingMb: number;
  };
}

// 【補足】acp-bridge 側の DaemonMemoryBudget（内部表現）と子ヒープポリシーのスナップショットを、
// ステータス API 用の DaemonStatusMemoryLimits（公開のワイヤー形式）に変換する。予算が無ければ null。
// `admissionEnforced = false` は既定値付き引数。
export function toDaemonStatusMemoryLimits(
  budget: DaemonMemoryBudget | undefined,
  childHeap?: ChildHeapPolicySnapshot,
  journalGrowth?: DaemonStatusMemoryLimits['journalGrowth'],
  admissionEnforced = false,
): DaemonStatusMemoryLimits | null {
  if (!budget) return null;
  return {
    enforced: admissionEnforced && childHeap?.mode === 'enforce',
    journalGrowth: journalGrowth ?? null,
    childHeap: childHeap
      ? {
          mode: childHeap.mode,
          admissionEnforced,
          maxConcurrentChildren: childHeap.maxConcurrentChildren,
          perChildCeilingMb: childHeap.perChildCeilingMb,
          refusals: childHeap.refusals,
        }
      : null,
    configuredBudgetMb: budget.configuredBudgetMb,
    effectiveBudgetMb: budget.effectiveBudgetMb,
    budgetSource: budget.budgetSource,
    availableMemoryMb: budget.availableMemoryMb,
    availableMemorySource: budget.availableMemorySource,
    insufficientMemory: budget.insufficientMemory,
    modeled: {
      rootReserveMb: budget.rootReserveMb,
      childPoolMb: budget.childPoolMb,
      minChildHeapMb: MIN_CHILD_HEAP_MB,
      maxChildHeapMb: MAX_CHILD_HEAP_MB,
      legacyChildCeilingMb: budget.legacyChildCeilingMb,
    },
  };
}

// 【補足】ステータスの runtime セクション: その時点の実行状態（セッション数、権限要求の待ち数、ACP チャネルの
// 生死、チャネルワーカー、トランスポート、レート制限、メモリ、負荷による受け入れ制御、性能指標、活動状況、
// process.memoryUsage()）。loading/error はランタイムがまだ起動中・起動失敗のときに使われる【推測】。
interface DaemonStatusRuntime {
  loading?: boolean;
  error?: string;
  sessions: { active: number; admissionInFlight?: number };
  permissions: {
    pending: number;
    policy: string;
  };
  channel: { live: boolean };
  channelWorker: ChannelWorkerSnapshot;
  /**
   * Per-workspace channel workers on a multi-workspace daemon. Additive to
   * `channelWorker` (which stays as the primary workspace snapshot). Absent on
   * single-workspace daemons.
   *
   * 日本語
   * 複数ワークスペースのデーモンにおける、ワークスペースごとのチャネルワーカー。`channelWorker`
   * （主ワークスペースのスナップショットとして残る）への追加情報。単一ワークスペースのデーモンでは存在しない。
   */
  channelWorkers?: ChannelWorkerGroupSnapshot[];
  transport: {
    restSseActive: number;
    /**
     * Listener-slot occupancy across every long-lived stream surface
     * (issue #17554), broken down by surface and by listener. Includes
     * ACP WebSocket connections: the gauge measures slots, not frames.
     * Additive — older daemons omit it.
     *
     * 日本語
     * すべての長時間ストリーム経路にまたがるリスナースロットの占有状況（issue #17554）。経路別・
     * リスナー別に内訳を持つ。ACP WebSocket 接続も含む（このゲージはフレーム数ではなくスロット数を測る）。
     * 追加的なフィールドで、古いデーモンはこれを出力しない。
     */
    streamOccupancy?: StreamOccupancySnapshot;
    acp: {
      enabled: boolean;
      connections: number;
      connectionStreams: number;
      sessionStreams: number;
      sseStreams: number;
      wsStreams: number;
      pendingClientRequests: number;
      preAttach: {
        bufferedConnectionFrames: number;
        bufferedSessionFrames: number;
        pendingDeliveryFrames: number;
        usedFrames: number;
        usedBytes: number;
        highWaterFrames: number;
        highWaterBytes: number;
        guardFailures: number;
      };
    };
  };
  rateLimit: {
    enabled: boolean;
    rejectedSinceStart: Record<RateLimitTier, number>;
  };
  /**
   * Live counts against the resolved memory budget, and what a per-child share
   * would come to at each count. The shares are advisory: nothing applies
   * them, and the gap between the registered and live figures is the reason a
   * capacity policy has to key on live children rather than registrations.
   * Absent when no budget resolved.
   *
   * 日本語
   * 解決済みのメモリ予算に対する現在の各カウントと、それぞれのカウントで子プロセス 1 つあたりの
   * 取り分がいくらになるか。取り分は参考値であり、どこにも適用されない。登録数と稼働数の値の差こそが、
   * 容量ポリシーが登録数ではなく稼働中の子プロセス数を基準にしなければならない理由である。
   * 予算が解決されていない場合は存在しない。
   */
  memory?: DaemonStatusRuntimeMemory;
  /**
   * Load-based fresh-session admission state. `enabled: false` when the
   * operator passed `--no-load-admission`; `overloaded` is the cached
   * monitor verdict that refuses new child spawns with 503
   * `system_overloaded`. Live sessions and the control plane are never
   * gated by it.
   *
   * 日本語
   * 負荷に基づく新規セッションの受け入れ制御の状態。運用者が `--no-load-admission` を指定すると
   * `enabled: false`。`overloaded` はモニターの判定結果（キャッシュ値）で、真なら新しい子プロセスの
   * 起動を 503 `system_overloaded` で拒否する。稼働中のセッションや制御系（control plane）は
   * これによって制限されることはない。
   */
  loadAdmission?: LoadAdmissionSnapshot;
  perf?: DaemonPerfSnapshot;
  /**
   * Rolling per-interval activity series backing the Daemon Status charts
   * (requests, latency, tokens, memory over time). Optional/additive to v=1:
   * absent when the daemon predates it or the sampler has not sealed a bucket
   * yet. Ordered oldest→newest.
   *
   * 日本語
   * Daemon Status 画面のグラフ（リクエスト数・レイテンシ・トークン・メモリの時間推移）の元になる、
   * 一定間隔ごとの活動系列（直近分を保持）。v=1 に対する任意・追加的なフィールドで、それより古い
   * デーモンや、サンプラーがまだバケットを 1 つも確定していない場合は存在しない。古い順→新しい順。
   * 【補足】中身は daemon-metrics-ring.ts の DaemonMetricsRing.snapshot() の結果。
   */
  metrics?: { series: DaemonMetricsBucket[] };
  activity: {
    activePrompts: number;
    pendingPrompts: number;
    queuedPrompts: number;
    lastActivityAt: string | null;
    idleSinceMs: number | null;
  };
  process: NodeJS.MemoryUsage;
}

// 【補足】runtime.memory の中身。デーモン配下の ACP 子プロセスのメモリ状況（登録数・稼働数・RSS 合計・
// V8 ヒープのピーク値）と、ルートプロセス自身のメモリ逼迫度（pressure）をまとめる。すべて観測値・参考値。
interface DaemonStatusRuntimeMemory {
  /**
   * Registration count: every non-removed workspace entry, including ones
   * mid-drain, mid-replacement, or blocked. Registration is not allocation, so
   * this can exceed the live child count and is unsafe to divide the pool by.
   *
   * 日本語
   * 登録数: 削除されていないすべてのワークスペースのエントリ数（排出中・置き換え中・ブロック中のものを含む）。
   * 登録は割り当てではないので、稼働中の子プロセス数を上回ることがあり、プールをこの値で割るのは危険である。
   */
  registeredWorkspaces: number;
  /**
   * Daemon-managed ACP children with a live (non-dying) channel, including
   * transitioning or blocked entries. Excludes a workspace whose kill has
   * started (dying channel) even if the child process has not exited yet.
   * Deliberately narrow — it also excludes channel workers, MCP descendants,
   * and spawn reservations that have not attached, so a later admission policy
   * cannot mistake it for a process-tree count. Such a policy will additionally
   * need an in-flight spawn count to admit without racing.
   *
   * 日本語
   * デーモンが管理する ACP 子プロセスのうち、チャネルが生きている（終了処理中でない）もの。遷移中や
   * ブロック中のエントリも含む。kill が始まったワークスペース（終了中のチャネル）は、子プロセスが
   * まだ終了していなくても除外する。意図的に狭い定義であり、チャネルワーカー、MCP の子孫プロセス、
   * まだ接続されていない起動予約も除外する。後で導入される受け入れポリシーがこれをプロセスツリー全体の
   * 数と取り違えないようにするためである。そうしたポリシーは、競合なく受け入れるために、別途
   * 「起動処理中の数」も必要になる。
   */
  activeAcpChildren: number;
  committedAcpChildren: number | null;
  /**
   * Which children the daemon's RSS sampling covers: every ACP child with a
   * live channel, i.e. the same set `activeAcpChildren` counts. Still not
   * process-tree observation — channel workers and the children's own MCP
   * descendants report nothing (see `children`).
   *
   * Sampling is gated on an active SSE/WS watcher; with no client observing,
   * `children.sampled` falls to 0 even though children are live. The drop is
   * not instant: after the last watcher detaches, each reading persists until
   * it ages out of the staleness window (~30s).
   *
   * 日本語
   * デーモンの RSS サンプリングがどの子プロセスを対象にするか: チャネルが生きているすべての ACP 子プロセス、
   * つまり `activeAcpChildren` が数えるのと同じ集合。それでもプロセスツリー全体の観測ではない
   * （チャネルワーカーや、子プロセス自身が起動した MCP の子孫プロセスは何も報告しない。`children` 参照）。
   *
   * サンプリングは、SSE/WS の監視者（watcher）が接続しているときだけ行われる。観測しているクライアントが
   * いなければ、子プロセスが稼働中でも `children.sampled` は 0 になる。ただし即座には落ちない。最後の
   * 監視者が切断された後も、各読み取り値は鮮度の期限（約 30 秒）を過ぎるまで残る。
   */
  childRssCoverage: 'active_children';
  /**
   * Aggregate RSS across the children `childRssCoverage` names.
   *
   * Read it as a floor and an over-count at the same time. Over, because
   * summing per-process RSS double-counts pages the children share (the node
   * binary, libc). Under, because each child reports only its own process —
   * MCP servers it spawned are invisible here, and channel workers have no
   * reporting path at all. It is not "the daemon tree's memory".
   *
   * 日本語
   * `childRssCoverage` が示す子プロセス群の RSS 合計。
   *
   * これは「下限」でもあり「過大計上」でもあるものとして読むこと。過大なのは、プロセスごとの RSS を
   * 合計すると子プロセス間で共有されるページ（node バイナリ、libc）を二重に数えるため。過小なのは、
   * 各子プロセスが自分自身のプロセスしか報告しないため（子が起動した MCP サーバーはここに現れず、
   * チャネルワーカーには報告経路自体が無い）。「デーモンのプロセスツリーのメモリ」ではない。
   */
  children: {
    /**
     * Sum over children that produced a reading. When `sampled` is below the
     * sibling `activeAcpChildren`, this is a floor rather than a total.
     *
     * 日本語
     * 読み取り値を出した子プロセスについての合計。`sampled` が兄弟フィールドの `activeAcpChildren` を
     * 下回る場合、これは合計ではなく下限である。
     */
    rssBytes: number;
    /**
     * How many children contributed. The denominator is `activeAcpChildren`,
     * deliberately not repeated here. 0 with live children means nothing was
     * measured — either no watcher is gating the sampler open, or the daemon
     * was built without a workspace registry to enumerate.
     *
     * 日本語
     * 値を提供した子プロセスの数。分母は `activeAcpChildren` で、意図的にここでは繰り返さない。
     * 子プロセスが稼働中なのに 0 なら何も計測されていないことを意味する（サンプラーを動かす監視者が
     * いない、または列挙に使うワークスペースレジストリ無しでデーモンが構築された）。
     */
    sampled: number;
    /**
     * Age of the oldest reading in the sum, so a caller can tell how far apart
     * its parts were taken. `null` when nothing was sampled — and also when
     * every contributor predates the field, so `null` never means "fresh".
     *
     * 日本語
     * 合計に含まれる最も古い読み取り値の経過時間。呼び出し側は、各部分がどれだけ時間的に離れて
     * 取得されたかを判断できる。何もサンプリングされていない場合、およびすべての提供元がこの
     * フィールドより古い実装の場合は `null`。したがって `null` が「新鮮」を意味することはない。
     */
    oldestReadingAgeMs: number | null;
    /**
     * Lifetime V8 old-generation high-water marks across the sampled children,
     * as a **maximum, not a sum**. A heap ceiling applies per child, and the
     * peaks were reached at different times, so a total answers no question
     * anybody has; each field is an independent maximum, not a portrait of
     * one child. A per-child ceiling is judged against each axis on its own.
     *
     * `null` — never a zeroed object — when no sampled child reported. The
     * gating on `childRssCoverage` makes this the common case rather than an
     * edge one: with no SSE/WS watcher attached the daemon takes no sample at
     * all while children keep running. Publishing zeros there would assert
     * that no child needs any heap.
     *
     * Observational. Nothing in this block sizes a child or refuses a spawn;
     * `limits.memory.enforced` reports whether the modeled child ceiling is
     * currently applied.
     *
     * 日本語
     * サンプリングされた子プロセス群にわたる、プロセス生存期間中の V8 old 世代のピーク値（high-water mark）。
     * **合計ではなく最大値** である。ヒープ上限は子プロセスごとに適用され、各ピークは異なる時刻に
     * 到達したものなので、合計しても誰の疑問にも答えない。各フィールドは独立した最大値であり、
     * 1 つの子プロセスの姿を表すものではない。子ごとの上限は、各軸それぞれに対して判断すること。
     *
     * どのサンプル対象の子も報告しなかった場合は `null`（0 埋めのオブジェクトには決してしない）。
     * `childRssCoverage` のゲート条件により、これは例外的ではなくむしろよくあるケースである。SSE/WS の
     * 監視者が接続していなければ、子プロセスが動き続けていてもデーモンは一切サンプリングしない。
     * そこで 0 を公開すると「どの子もヒープを必要としていない」と主張することになってしまう。
     *
     * 観測用である。このブロックのどの値も子プロセスのサイズを決めたり起動を拒否したりはしない。
     * モデル化された子の上限が現在適用されているかどうかは `limits.memory.enforced` が報告する。
     */
    heap: {
      /** Committed high-water. Rises with the ceiling the child was given, so
       *  it bounds what the workload needs rather than stating it.
       *  （コミット済みサイズのピーク。子に与えた上限に応じて増えるので、ワークロードが必要とする量を
       *  述べるのではなく、その上限（上から押さえる値）を示す） */
      peakOldGenerationBytes: number;
      /** Retained-after-major-GC high-water, independent of the ceiling. The
       *  figure able to say a child cannot fit one.
       *  （メジャー GC 後にも残った量（ライブセット）のピーク。上限とは無関係。子が上限に収まらないことを
       *  示せるのはこの値である） */
      peakLiveSetBytes: number;
      /** `total_heap_size` high-water. Includes the young generation. （`total_heap_size` のピーク。young 世代も含む） */
      peakTotalHeapBytes: number;
      majorGcCount: number;
      majorGcMs: number;
      /**
       * Union across the sampled children of heap spaces none of them could
       * classify. Non-empty means the byte figures are incomplete and must not
       * be read as a full measurement — a V8 taxonomy change is the way this
       * goes wrong, and it under-counts, making a child look like it fits.
       *
       * 日本語
       * サンプル対象の子プロセスの誰も分類できなかったヒープ空間名の和集合。空でなければバイト数は
       * 不完全であり、完全な計測値として読んではならない。V8 のヒープ空間の分類体系が変わると
       * こうなり、その場合は過小計上となって、子が上限に収まっているように見えてしまう。
       */
      unclassifiedSpaceNames: string[];
      /**
       * How many of `children.sampled` contributed a heap report. Below
       * `sampled` when some children predate the fields, so the maxima above
       * cover only part of the sampled set.
       *
       * 日本語
       * `children.sampled` のうちヒープの報告を提供した子の数。一部の子がこれらのフィールドより古い実装だと
       * `sampled` を下回り、その場合上の最大値はサンプル集合の一部しかカバーしていない。
       */
      reported: number;
    } | null;
  };
  /**
   * Modeled per-child shares. Advisory; nothing applies them. Each is capped
   * at the legacy child ceiling, and floored at the minimum child heap only
   * when the ceiling allows — on a small host the ceiling sits below the
   * floor, so share x count can exceed the child pool. Read a share as
   * advisory, not a partition of the pool.
   *
   * 日本語
   * モデル化された子プロセス 1 つあたりの取り分。参考値であり、どこにも適用されない。それぞれ従来の
   * 子の上限で頭打ちにし、上限が許す場合に限り最小子ヒープで下限を設ける。小さなホストでは上限が
   * 下限より低くなるため、取り分×数が子プールを超えることがある。取り分はプールの分割ではなく
   * 参考値として読むこと。
   */
  modeled: {
    /** `null` when no workspace is registered — there is no share to divide. （ワークスペースが 1 つも登録されていなければ `null`。分ける対象が無いため） */
    recommendedShareAtRegisteredMb: number | null;
    /** `null` when no ACP child is active — there is no share to divide. （稼働中の ACP 子プロセスが無ければ `null`。分ける対象が無いため） */
    recommendedShareAtActiveMb: number | null;
  };
  /**
   * The daemon root's own memory pressure. Reported in both modes; only
   * `observe` also raises a status issue from it. Covers the root process
   * alone: these figures are `process.memoryUsage()` of this process, so a
   * daemon whose children are the ones growing still reports `normal`.
   * Compare against `children.rssBytes` to see that gap.
   *
   * The computed shape is referenced rather than restated so the two cannot
   * drift: a field added or renamed in `daemon-memory-pressure.ts` would not
   * be caught by a hand copy, since spreading an object with an extra property
   * is not an excess-property error. `availableBytes` is the same figure as
   * `limits.memory.availableMemoryMb`, repeated here in bytes so the ratio can
   * be checked without cross-referencing.
   *
   * Nested here rather than at `runtime`, so it is absent whenever no budget
   * resolved — even though the heap half of the signal needs no budget. That
   * reaches direct-embed callers, and also the bootstrap `/daemon/status`
   * route — which omits `runtime.memory` wholesale even though the budget is
   * resolved before the bootstrap app exists, so `limits.memory` is populated
   * there while `pressure` is not. That window is not only startup: a daemon
   * whose runtime fails to start keeps serving the bootstrap app for its
   * lifetime, which is exactly when the reading would explain the most. Do
   * not write a client against "budget resolved implies pressure present".
   * Hoisting it out would restructure the block for a path that does not need
   * the reading.
   *
   * 日本語
   * デーモンのルートプロセス自身のメモリ逼迫度。どちらのモードでも報告されるが、ステータスの issue を
   * 発生させるのは `observe` だけ。対象はルートプロセスのみで、値はこのプロセスの `process.memoryUsage()`
   * なので、子プロセス側が肥大化しているデーモンでも `normal` を報告する。その差を見るには
   * `children.rssBytes` と比較すること。
   *
   * 計算結果の形は書き写さずに型を参照しているので、両者がずれることはない。手でコピーした型だと、
   * `daemon-memory-pressure.ts` でフィールドが追加・改名されても検出できない（余分なプロパティを持つ
   * オブジェクトをスプレッドしても excess-property エラーにはならないため）。`availableBytes` は
   * `limits.memory.availableMemoryMb` と同じ値をバイト単位で再掲したもので、相互参照せずに比率を検算できる。
   *
   * `runtime` 直下ではなくここに入れ子にしているため、予算が解決されていない場合は常に存在しない
   * （シグナルのヒープ側の半分は予算を必要としないにもかかわらず）。これは直接埋め込みの呼び出し元に
   * 影響し、ブートストラップ用の `/daemon/status` ルートにも影響する。後者は `runtime.memory` を丸ごと
   * 省略するが、予算はブートストラップアプリが存在する前に解決されているので、そこでは `limits.memory` は
   * 埋まっていても `pressure` は無い。この期間は起動時だけではない。ランタイムの起動に失敗したデーモンは
   * 生存中ずっとブートストラップアプリを提供し続けるが、それこそがこの値が最も多くを説明できる場面である。
   * 「予算が解決されていれば pressure もある」という前提でクライアントを書いてはならない。
   * これを外に出すと、値を必要としない経路のためにブロック構造を作り直すことになる。
   * 【補足】`A & { mode: ... }` は交差型（intersection type）で、A の全フィールドに mode を足した型になる。
   */
  pressure: DaemonMemoryPressure & { mode: 'off' | 'observe' };
}

export interface DaemonPipeStatsSnapshot {
  count: number;
  totalBytes: number;
  maxBytes: number;
}

export interface DaemonPerfSnapshot {
  eventLoop: {
    meanMs: number;
    p50Ms: number;
    p99Ms: number;
    maxMs: number;
  };
  promptQueueWait: {
    count: number;
    meanMs: number;
    maxMs: number;
    lastMs: number | null;
  };
  pipe: {
    inbound: DaemonPipeStatsSnapshot;
    outbound: DaemonPipeStatsSnapshot;
  };
}

// 【補足】`GET /daemon/status` のレスポンス全体の型（公開のワイヤー契約、バージョン v=1）。
// `v: 1` はリテラル型で、値が必ず 1 であることを型レベルで表す。full は detail=full のときだけ付く。
export interface DaemonStatusResponse {
  v: 1;
  detail: DaemonStatusDetail;
  generatedAt: string;
  status: DaemonStatusLevel;
  issues: DaemonStatusIssue[];
  daemon: StatusRecord & {
    pid: number;
    uptimeMs: number;
    mode: ServeOptions['mode'];
    workspaceCwd: string;
    runId?: string;
    logMode?: DaemonLogMode;
    logHealth?: DaemonLogHealth;
    logIssues?: readonly DaemonLogIssue[];
    logDroppedRecords?: number;
    logDroppedBytes?: number;
  };
  security: DaemonStatusSecurity;
  limits: DaemonStatusLimits;
  workspaces?: Array<{
    id: string;
    cwd: string;
    displayName?: string;
    primary: boolean;
    trusted: boolean;
  }>;
  capabilities: {
    protocolVersions: ServeProtocolVersions;
    features: string[];
  };
  runtime: DaemonStatusRuntime;
  full?: FullDaemonStatus;
}

// 【補足】セクションの取得が SECTION_TIMEOUT_MS を超えたことを表す例外。collectSection で
// error.kind='timeout' として区別するために専用クラスにしている。
// コンストラクタ引数の `readonly section` はパラメータプロパティ（引数宣言と同時にフィールドを定義する TS の構文）。
class SectionTimeoutError extends Error {
  constructor(
    readonly section: string,
    readonly timeoutMs: number,
  ) {
    super(`${section} status timed out after ${timeoutMs}ms`);
    this.name = 'SectionTimeoutError';
  }
}

// 【補足】クエリパラメータ `?detail=` を検証する。未指定なら summary、'summary'/'full' 以外は ok:false
// （ルート側で 400 エラーにする）。
export function parseDaemonStatusDetail(
  raw: unknown,
): ParseDaemonStatusDetailResult {
  if (raw === undefined) return { ok: true, detail: 'summary' };
  if (raw === 'summary' || raw === 'full') {
    return { ok: true, detail: raw };
  }
  return { ok: false };
}

// 【補足】ステータスレスポンスを組み立てる中心関数（routes/daemon-status.ts の `/daemon/status` から呼ばれる）。
// 処理の流れ:
// 1. 全ワークスペースのブリッジからスナップショットを集め、セッション数・権限待ち数・チャネル生存を集計
// 2. メモリ予算があれば、ACP 子プロセスの稼働数・RSS・ヒープのピーク値と、ルートプロセスのメモリ逼迫度を計算
// 3. ACP トランスポート、レート制限、プロンプトのキュー状況、チャネルワーカー、受け入れ制御の状態を集める
// 4. 各種しきい値と照らして issues（警告/エラー）を積み上げる（pushRuntimeIssues 等）
// 5. detail=full なら各ワークスペースの詳細セクションを（タイムアウト付きで）取得
// 6. 全体の status を issues から算出（rollupStatus）してレスポンスを返す
export async function buildDaemonStatusResponse(
  detail: DaemonStatusDetail,
  input: BuildDaemonStatusOptions,
): Promise<DaemonStatusResponse> {
  const daemonLogStatus = input.daemonLog?.getStatus();
  const bridgeSnapshot = input.bridge.getDaemonStatusSnapshot();
  const lastActivity = input.bridge.lastActivityAt ?? null;
  const workspaceRuntimes = input.workspaceRegistry?.list();
  const aggregateRuntimes =
    input.workspaceRegistry?.listAll?.() ?? workspaceRuntimes;
  // 【補足】ワークスペースごとのスナップショット。主ワークスペース（input.bridge）は既に取得済みの値を再利用し、
  // 他はそれぞれのブリッジから取得する。レジストリが無い（単一ワークスペース）構成では主ワークスペース 1 件だけ。
  // `listAll?.()` はメソッド自体が存在しない場合も undefined になるオプショナル呼び出し。
  const workspaceSnapshots: WorkspaceBridgeStatusSnapshot[] =
    aggregateRuntimes?.map((runtime) => ({
      workspaceCwd: runtime.workspaceCwd,
      internal: isInternalWorkspaceRuntime(runtime),
      snapshot:
        runtime.bridge === input.bridge
          ? bridgeSnapshot
          : runtime.bridge.getDaemonStatusSnapshot(),
      lastActivity:
        runtime.bridge === input.bridge
          ? lastActivity
          : (runtime.bridge.lastActivityAt ?? null),
    })) ?? [
      {
        workspaceCwd: input.boundWorkspace,
        snapshot: bridgeSnapshot,
        lastActivity,
      },
    ];
  const aggregatedSessionCount = workspaceSnapshots.reduce(
    (sum, item) => sum + item.snapshot.sessionCount,
    0,
  );
  const aggregatedPendingPermissionCount = workspaceSnapshots.reduce(
    (sum, item) => sum + item.snapshot.pendingPermissionCount,
    0,
  );
  const aggregatedChannelLive = workspaceSnapshots.some(
    (item) => item.snapshot.channelLive,
  );
  const memoryBudget = input.opts.daemonMemoryBudget;
  let runtimeMemory: DaemonStatusRuntimeMemory | undefined;
  if (memoryBudget) {
    // Count the live (non-dying) channels of managed runtimes, not what is
    // merely active-state. `list()` (active-state only) drops workspaces
    // mid-replacement or blocked, which would under-report children in exactly
    // the window an admission policy must not treat as free capacity.
    // `listManaged()` is the managed set; `listEntries()` is the registration
    // count. A workspace whose kill has started but whose child has not exited
    // is excluded (dying channel); registered-but-dormant workspaces have no
    // live child, so the registered count remains unsafe to divide by. A
    // paired runtime holds up to one live child per engine.
    //
    // 日本語
    // 単に active 状態のものではなく、管理対象ランタイムの「生きている（終了処理中でない）チャネル」を数える。
    // `list()`（active 状態のみ）は置き換え中やブロック中のワークスペースを落としてしまい、受け入れポリシーが
    // 空き容量とみなしてはならないまさにその期間に、子プロセス数を過小報告してしまう。
    // `listManaged()` は管理対象の集合、`listEntries()` は登録数である。kill が始まったが子プロセスがまだ
    // 終了していないワークスペースは除外する（終了中のチャネル）。登録済みだが休止中のワークスペースには
    // 生きた子プロセスが無いので、登録数で割るのは引き続き危険である。ペアのランタイムはエンジンごとに
    // 最大 1 つの生きた子プロセスを持つ。
    const managedRuntimes = input.workspaceRegistry?.listManaged();
    const liveChildren = (runtime: WorkspaceRuntime): number =>
      runtime.bridge.liveChannelCount ??
      (runtime.bridge.isChannelLive() ? 1 : 0);
    const activeAcpChildCount = managedRuntimes
      ? managedRuntimes.reduce((sum, runtime) => sum + liveChildren(runtime), 0)
      : workspaceSnapshots.filter((item) => item.snapshot.channelLive).length;
    const registeredWorkspaceCount = input.workspaceRegistry
      ? (
          input.workspaceRegistry.listAllEntries?.() ??
          input.workspaceRegistry.listEntries()
        ).length
      : workspaceSnapshots.length;
    // Summed in the SAME synchronous pass that produced `activeAcpChildCount`
    // above, over the same array. Keep it that way: an `await` slipped between
    // them would not break `sampled <= activeAcpChildren` — a child that dies
    // drops out of the sum, and one that starts has no cached reading yet — it
    // would instead make the two figures describe different instants, so the
    // gap between them would quietly absorb children that came or went while
    // the response was being built. That gap is the entire reason `sampled` is
    // reported, and no assertion would catch it going wrong.
    //
    // 日本語
    // 上の `activeAcpChildCount` を算出したのと *同じ* 同期処理の中で、同じ配列に対して合計する。この形を
    // 保つこと。間に `await` が入っても `sampled <= activeAcpChildren` は崩れない（死んだ子は合計から外れ、
    // 起動した子にはまだキャッシュされた読み取り値が無いため）。しかし 2 つの値が異なる時点を表すように
    // なり、レスポンス組み立て中に増減した子プロセスを、2 値の差が黙って吸収してしまう。その差こそが
    // `sampled` を報告する唯一の理由であり、それが壊れてもどのアサーションも検出できない。
    // 【補足】JS はシングルスレッドで、await しない限り途中で他の処理に割り込まれない。この性質を利用して
    // 一貫したスナップショットを得ている。
    let childRssBytesTotal = 0;
    let childRssSampled = 0;
    let oldestChildReadingAgeMs: number | null = null;
    // Maxima, not running totals — see the `heap` field docs. `heapReported`
    // is tracked separately from `childRssSampled` because a sampled child
    // that predates the fields contributes rss but no heap.
    // 累計ではなく最大値（`heap` フィールドの説明を参照）。`heapReported` を `childRssSampled` と別に
    // 数えるのは、これらのフィールドより古い実装の子は rss は提供してもヒープ情報は提供しないため。
    let heapReported = 0;
    let peakOldGenerationBytes = 0;
    let peakLiveSetBytes = 0;
    let peakTotalHeapBytes = 0;
    let heapMajorGcCount = 0;
    let heapMajorGcMs = 0;
    const heapUnclassified = new Set<string>();
    for (const runtime of managedRuntimes ?? []) {
      // Gate on the same predicate `activeAcpChildCount` used, rather than
      // trusting `getChildResourceSnapshot` to return nothing for a dead
      // channel. It does today, but that is another package's internal, and
      // leaning on it would make `sampled <= activeAcpChildren` — the one
      // thing this block promises — hold by coincidence instead of by
      // construction.
      // `getChildResourceSnapshot` が死んだチャネルに対して何も返さないことを当てにせず、
      // `activeAcpChildCount` が使ったのと同じ判定条件でゲートする。現状はそう動くが、それは別パッケージの
      // 内部実装であり、それに頼ると `sampled <= activeAcpChildren`（このブロックが約束する唯一のこと）が
      // 構造上の保証ではなく偶然で成り立つことになってしまう。
      const children = liveChildren(runtime);
      if (children === 0) continue;
      const snapshot = runtime.bridge.getChildResourceSnapshot?.();
      if (!snapshot) continue;
      childRssBytesTotal += snapshot.rssBytes;
      // Capped by the same count `activeAcpChildCount` added for this runtime.
      // このランタイムについて `activeAcpChildCount` に加算したのと同じ数で頭打ちにする。
      const sampled = Math.min(children, snapshot.children ?? 1);
      childRssSampled += sampled;
      // Absent on bridges predating the field; such a child still counts
      // toward the sum, it just cannot say how old its reading is.
      // このフィールドより古いブリッジでは存在しない。そうした子も合計には数えるが、読み取り値の古さは示せない。
      if (snapshot.ageMs !== undefined) {
        oldestChildReadingAgeMs = Math.max(
          oldestChildReadingAgeMs ?? 0,
          snapshot.ageMs,
        );
      }
      // Absent on a child spawned without the daemon marker or predating the
      // fields. Skipped rather than counted as zero, so `reported` stays an
      // honest denominator for the maxima.
      // デーモンのマーカー無しで起動された子や、これらのフィールドより古い実装の子では存在しない。
      // 0 として数えるのではなくスキップするので、`reported` は最大値の分母として正直な値であり続ける。
      const heap = snapshot.heap;
      if (!heap) continue;
      heapReported += Math.min(sampled, snapshot.heapReported ?? 1);
      peakOldGenerationBytes = Math.max(
        peakOldGenerationBytes,
        heap.peakOldGenerationBytes,
      );
      peakLiveSetBytes = Math.max(peakLiveSetBytes, heap.peakLiveSetBytes);
      peakTotalHeapBytes = Math.max(
        peakTotalHeapBytes,
        heap.peakTotalHeapBytes,
      );
      heapMajorGcCount = Math.max(heapMajorGcCount, heap.majorGcCount);
      heapMajorGcMs = Math.max(heapMajorGcMs, heap.majorGcMs);
      // Union, not max: one child seeing an unknown space is enough to make
      // the aggregate incomplete, and naming which space is the whole point.
      // 最大値ではなく和集合。1 つの子が未知の空間を見ただけで集計は不完全になり、どの空間かを
      // 名指しすることこそが目的だから。
      for (const name of heap.unclassifiedSpaceNames) {
        heapUnclassified.add(name);
      }
    }
    const pressureMode = input.opts.memoryPressureMode ?? 'observe';
    // One reading for the two figures of a single ratio. Reading twice would
    // divide an rss and a heapUsed sampled at different instants.
    //
    // Deliberately not shared with `runtime.process` further down: a
    // `detail=full` request awaits the workspace sections between here and
    // there, so reusing this snapshot would silently change which instant that
    // pre-existing field reports. A second syscall is cheaper than a semantics
    // change to a field this PR is not about.
    //
    // 日本語
    // 1 つの比率に使う 2 つの値は 1 回の読み取りから取る。2 回読むと、異なる時点に計測した rss と heapUsed で
    // 割り算することになってしまう。
    //
    // 後の `runtime.process` とは意図的に共有しない。`detail=full` のリクエストでは、ここからそこまでの間に
    // ワークスペースのセクションを await するので、このスナップショットを再利用すると既存フィールドが
    // 報告する時点が黙って変わってしまう。システムコールを 2 回行う方が、この PR の対象ではないフィールドの
    // 意味を変えるより安上がりである。
    const pressureMemory = process.memoryUsage();
    runtimeMemory = {
      registeredWorkspaces: registeredWorkspaceCount,
      activeAcpChildren: activeAcpChildCount,
      committedAcpChildren: input.getCommittedAcpChildCount?.() ?? null,
      childRssCoverage: 'active_children',
      children: {
        rssBytes: childRssBytesTotal,
        sampled: childRssSampled,
        oldestReadingAgeMs: oldestChildReadingAgeMs,
        // `null` on zero reporters, so an unmeasured daemon never publishes a
        // zeroed object that reads as "no child needs any heap".
        // 報告者が 0 なら `null`。計測していないデーモンが「どの子もヒープを必要としない」と読める
        // 0 埋めオブジェクトを公開しないようにする。
        heap:
          heapReported > 0
            ? {
                peakOldGenerationBytes,
                peakLiveSetBytes,
                peakTotalHeapBytes,
                majorGcCount: heapMajorGcCount,
                majorGcMs: heapMajorGcMs,
                unclassifiedSpaceNames: [...heapUnclassified],
                reported: heapReported,
              }
            : null,
      },
      modeled: {
        recommendedShareAtRegisteredMb:
          registeredWorkspaceCount > 0
            ? recommendedChildShareMb(memoryBudget, registeredWorkspaceCount)
            : null,
        recommendedShareAtActiveMb:
          activeAcpChildCount > 0
            ? recommendedChildShareMb(memoryBudget, activeAcpChildCount)
            : null,
      },
      pressure: {
        ...computeDaemonMemoryPressure({
          rssBytes: pressureMemory.rss,
          heapUsedBytes: pressureMemory.heapUsed,
          // `availableMemoryMb`, not `effectiveBudgetMb`: pressure asks how
          // close this process is to being killed, and what kills it is the
          // cgroup limit or host memory. An operator's budget is a policy
          // number — exceeding it is not fatal, so classifying against it
          // would report `critical` for a daemon in no danger.
          // Note the unit change: the budget carries megabytes.
          // `effectiveBudgetMb` ではなく `availableMemoryMb` を使う。pressure が問うのは「このプロセスが
          // kill されるまでどれだけ近いか」であり、kill するのは cgroup の上限かホストのメモリだからである。
          // 運用者の予算はポリシー上の数値で、超えても致命的ではないので、それに対して分類すると危険の無い
          // デーモンに `critical` と報告してしまう。単位の変換に注意（予算は MB 単位）。
          availableBytes: memoryBudget.availableMemoryMb * 1024 * 1024,
        }),
        // After the spread, so the flag stays authoritative if the computed
        // shape ever grows a field of this name.
        // スプレッドの後に置くことで、計算結果の型に同名フィールドが将来追加されても、このフラグの値が優先される。
        mode: pressureMode,
      },
    };
  }
  // 【補足】全ワークスペースのうち最も新しい活動時刻（無ければ null）。reduce<number | null> は
  // 累積値の型をジェネリクスで明示している。
  const aggregatedLastActivity = workspaceSnapshots.reduce<number | null>(
    (latest, item) =>
      item.lastActivity !== null &&
      (latest === null || item.lastActivity > latest)
        ? item.lastActivity
        : latest,
    null,
  );
  const acpSnapshot = input.acpHandle?.registry.getSnapshot();
  // Aggregate across all mounts (primary + trusted secondaries) so the transport
  // summary matches the metrics sampler; the connection cap below stays
  // primary-scoped because it is the uniform per-mount cap.
  // すべてのマウント（主＋信頼済みのセカンダリ）にわたって集計し、トランスポートの要約をメトリクスの
  // サンプラーと一致させる。下の接続上限は主マウント単位のままにする。マウントごとに一律の上限だからである。
  const acpAggregate = input.acpHandle?.getSnapshot();
  const rateLimitHits = input.rateLimiter?.getHitCounts() ?? zeroRateHits();
  // 【補足】プロンプトの数の集計。pendingPrompts=実行中＋待機中の合計、queuedPrompts=待機中のみ
  // （各セッションで実行中の 1 件を差し引く）。ブリッジが pendingPromptTotal を提供していればそれを優先し、
  // 無ければセッション一覧から導出した値を使う。
  let pendingPrompts = 0;
  let derivedQueuedPrompts = 0;
  const derivedQueuedPromptsByWorkspace: number[] = [];
  for (const [index, { snapshot }] of workspaceSnapshots.entries()) {
    let derivedQueuedPromptsForWorkspace = 0;
    for (const session of snapshot.sessions) {
      pendingPrompts += session.pendingPromptCount;
      const sessionQueuedPrompts = Math.max(
        0,
        session.pendingPromptCount - (session.hasActivePrompt ? 1 : 0),
      );
      derivedQueuedPrompts += sessionQueuedPrompts;
      derivedQueuedPromptsForWorkspace += sessionQueuedPrompts;
    }
    derivedQueuedPromptsByWorkspace[index] = derivedQueuedPromptsForWorkspace;
  }
  const queuedPrompts =
    aggregateRuntimes?.reduce(
      (sum, runtime, index) =>
        sum +
        (runtime.bridge.pendingPromptTotal ??
          derivedQueuedPromptsByWorkspace[index] ??
          0),
      0,
    ) ??
    input.bridge.pendingPromptTotal ??
    derivedQueuedPrompts;
  const channelWorker = input.getChannelWorkerSnapshot?.() ?? {
    enabled: false,
    state: 'disabled',
    channels: [],
  };
  // Per-workspace worker list is multi-workspace only; single-workspace status
  // keeps the byte-identical `channelWorker` shape.
  // ワークスペースごとのワーカー一覧は複数ワークスペース時のみ。単一ワークスペースのステータスは、
  // バイト単位で従来と同一の `channelWorker` の形を保つ。
  const channelWorkers =
    (workspaceRuntimes?.length ?? 1) > 1
      ? input.getChannelWorkerSnapshots?.()
      : undefined;
  const totalAdmissionSnapshot = input.getTotalSessionAdmissionSnapshot?.();
  const loadAdmissionSnapshot = input.getLoadAdmissionSnapshot?.();
  const issues: DaemonStatusIssue[] = [];
  let full: FullDaemonStatus | undefined;

  if (loadAdmissionSnapshot?.overloaded) {
    issues.push({
      code: 'system_overloaded',
      // `warning`, not `error`: same calibration caution as
      // `daemon_memory_pressure` — the thresholds are new, and the rollup
      // should not claim a daemon-wide error on their first deployments.
      // `error` ではなく `warning`。`daemon_memory_pressure` と同じく較正上の慎重さによる。しきい値は
      // 新しく、最初の導入段階でロールアップ（全体 status）がデーモン全体のエラーを主張すべきではない。
      severity: 'warning',
      message:
        `System overloaded (${loadAdmissionSnapshot.reason}); new sessions ` +
        'are paused until load subsides ' +
        `(load ratio ${loadAdmissionSnapshot.loadRatio.toFixed(2)}, ` +
        `event-loop p99 ${Math.round(loadAdmissionSnapshot.eventLoopLagP99Ms)} ms).`,
    });
  }

  pushRuntimeIssues(
    issues,
    acpSnapshot,
    acpAggregate,
    rateLimitHits,
    input,
    channelWorker,
    channelWorkers,
    totalAdmissionSnapshot,
    workspaceSnapshots,
  );
  // Only `observe` turns the level into an issue. `off` still reported the
  // figures above; what it withholds is the effect on `rollupStatus`, which
  // any one issue flips from `ok` to `warning`. The thresholds are inherited
  // from an interactive-CLI monitor and are not yet calibrated for a
  // long-running daemon, so a deployment that alerts on the top-level status
  // needs a way to take the reading without the verdict.
  //
  // 日本語
  // レベルを issue にするのは `observe` だけ。`off` でも上の数値は報告されており、差し控えるのは
  // `rollupStatus` への影響（issue が 1 つでもあれば `ok` が `warning` に変わる）である。しきい値は
  // 対話型 CLI 用のモニターから受け継いだもので、長時間稼働するデーモン向けにはまだ較正されていないので、
  // トップレベルの status で警報を出す運用では、判定抜きで値だけを得る手段が必要になる。
  if (
    runtimeMemory &&
    runtimeMemory.pressure.mode === 'observe' &&
    runtimeMemory.pressure.level !== 'normal'
  ) {
    const { level, ratio, source } = runtimeMemory.pressure;
    issues.push({
      code: 'daemon_memory_pressure',
      // `warning` at every level, including `critical`. An `error` severity
      // makes `rollupStatus` return `error` for the whole daemon, which is a
      // strong claim to stake on thresholds borrowed from an interactive-CLI
      // monitor and not yet calibrated here. The level itself is reported in
      // `runtime.memory.pressure`, so nothing is lost by keeping the rollup
      // at `warning` until the numbers have been checked against real
      // deployments — which is what this phase is for.
      // `critical` を含め、どのレベルでも `warning`。`error` の severity にすると `rollupStatus` がデーモン全体を
      // `error` にするが、対話型 CLI のモニターから借りてきて、ここではまだ較正していないしきい値に賭けるには
      // 強すぎる主張である。レベル自体は `runtime.memory.pressure` で報告されるので、実環境で数値を確認するまで
      // ロールアップを `warning` に留めても何も失われない。それを確認するのがこの段階の目的である。
      severity: 'warning',
      // Name the denominator, not the numerator: "% of the rss limit" would
      // call the measured value a limit. `section` is omitted because every
      // other use of it names a workspace status section, and this is a
      // daemon-level concern — the same reason `daemon_log_degraded` omits it.
      // One decimal, not zero: at 0 decimals a ratio of 0.795 rounds to "80%"
      // while `level` still reads `hard`, and 80% is critical's documented
      // threshold. An oncall engineer comparing the two sees a contradiction
      // in the one feature whose whole purpose is trustworthy triage.
      //
      // 日本語
      // 分子ではなく分母の名前を示す（"% of the rss limit" と書くと計測値を上限と呼ぶことになる）。
      // `section` を省略するのは、他の用途ではすべてワークスペースのステータスセクション名を指すが、これは
      // デーモンレベルの問題だから（`daemon_log_degraded` が省略するのと同じ理由）。
      // 小数点以下は 0 桁ではなく 1 桁。0 桁だと比率 0.795 が "80%" に丸められる一方で `level` は `hard` の
      // ままになり、80% は critical の文書化されたしきい値である。両者を見比べた当番エンジニアは、信頼できる
      // 一次切り分け（triage）こそが目的の機能の中で矛盾を目にすることになる。
      message:
        `Daemon memory pressure is ${level} at ` +
        `${(ratio * 100).toFixed(1)}% of ` +
        `${source === 'heap' ? 'the V8 heap limit' : 'available memory'}.`,
    });
  }
  if (daemonLogStatus?.health === 'degraded') {
    issues.push({
      code: 'daemon_log_degraded',
      severity: 'warning',
      message:
        'Daemon file logging is degraded; inspect full status for details.',
    });
  }

  // 【補足】detail=full のときだけ、ワークスペースごとの詳細セクション（各ワークスペースへの問い合わせを伴う）を
  // 取得する。内部用ワークスペースのセッションは一覧から除外する。
  if (detail === 'full') {
    full = await buildFullStatus(
      input,
      acpAggregate,
      workspaceSnapshots
        .filter((item) => item.internal !== true)
        .flatMap((item) => item.snapshot.sessions),
    );
    pushFullIssues(issues, full);
  }

  // 【補足】レスポンス本体。`...(cond ? { key: value } : {})` は条件付きでプロパティを追加するイディオムで、
  // 値が無いときはキー自体を出力しない（undefined を出さないことで JSON を簡潔に保つ）。
  // logPath などファイルパスを含む情報は detail=full のときだけ返す。
  return {
    v: 1,
    detail,
    generatedAt: new Date().toISOString(),
    status: rollupStatus(issues),
    issues,
    daemon: {
      pid: process.pid,
      uptimeMs: Math.round(process.uptime() * 1000),
      mode: input.opts.mode,
      workspaceCwd: input.boundWorkspace,
      ...(input.startup ? { startup: cloneStartup(input.startup) } : {}),
      ...(input.qwenCodeVersion
        ? { qwenCodeVersion: input.qwenCodeVersion }
        : {}),
      ...(input.daemonLog?.getDaemonId()
        ? { daemonId: input.daemonLog.getDaemonId() }
        : {}),
      ...(daemonLogStatus
        ? {
            runId: daemonLogStatus.runId,
            logMode: daemonLogStatus.mode,
            logHealth: daemonLogStatus.health,
          }
        : {}),
      ...(detail === 'full' && input.daemonLog?.getLogPath()
        ? { logPath: input.daemonLog.getLogPath() }
        : {}),
      ...(detail === 'full' && daemonLogStatus
        ? {
            logIssues: daemonLogStatus.issues,
            logDroppedRecords: daemonLogStatus.droppedRecords,
            logDroppedBytes: daemonLogStatus.droppedBytes,
          }
        : {}),
    },
    security: {
      tokenConfigured: Boolean(input.opts.token),
      requireAuth: input.opts.requireAuth === true,
      loopbackBind: isLoopbackBind(input.opts.hostname),
      allowOriginConfigured:
        input.opts.allowOrigins !== undefined &&
        input.opts.allowOrigins.length > 0,
      allowOriginMode: allowOriginMode(input.opts.allowOrigins),
      sessionShellCommandEnabled: input.sessionShellCommandEnabled,
    },
    limits: {
      maxRegisteredWorkspaces:
        input.opts.maxRegisteredWorkspaces ?? MAX_REGISTERED_WORKSPACES,
      ...(input.maxChannelControlWorkspaces !== undefined
        ? { maxChannelControlWorkspaces: input.maxChannelControlWorkspaces }
        : {}),
      maxSessions: bridgeSnapshot.limits.maxSessions,
      maxTotalSessions: positiveFiniteOrNull(input.opts.maxTotalSessions),
      maxPendingPromptsPerSession:
        bridgeSnapshot.limits.maxPendingPromptsPerSession,
      listenerMaxConnections: listenerMaxConnections(input.opts.maxConnections),
      maxSseConnections: sseMaxConnections(
        input.opts.maxConnections,
        input.opts.maxSseConnections,
      ),
      maxSseConnectionsPerListener: sseListenerCapsForStatus(
        input.opts.maxConnections,
        input.opts.maxSseConnections,
      ),
      eventRingSize: bridgeSnapshot.limits.eventRingSize,
      eventRingMaxBytes: bridgeSnapshot.limits.eventRingMaxBytes,
      compactedReplayMaxBytes: bridgeSnapshot.limits.compactedReplayMaxBytes,
      maxJournalEvents: bridgeSnapshot.limits.maxJournalEvents,
      maxJournalBytes: bridgeSnapshot.limits.maxJournalBytes,
      promptDeadlineMs: positiveFiniteOrNull(input.opts.promptDeadlineMs),
      // Effective budget, not the raw flag: the reaper is default-on, so
      // `null` here means "disabled" (direct embeds passing 0), never
      // "no writer eviction" — an unset flag reports the 60s default.
      // 生のフラグ値ではなく実効的な予算を返す。回収処理（reaper）は既定で有効なので、ここでの `null` は
      // 「無効」（直接埋め込みで 0 を渡した場合）を意味し、決して「writer の追い出しなし」ではない。
      // フラグ未設定なら既定の 60 秒が報告される。
      writerIdleTimeoutMs: positiveFiniteOrNull(
        resolveWriterIdleBudgetMs(input.opts.writerIdleTimeoutMs),
      ),
      channelIdleTimeoutMs: bridgeSnapshot.limits.channelIdleTimeoutMs,
      sessionIdleTimeoutMs: bridgeSnapshot.limits.sessionIdleTimeoutMs,
      sessionPromptSettledCloseGraceMs:
        bridgeSnapshot.limits.sessionPromptSettledCloseGraceMs,
      acpConnectionCap: acpSnapshot?.connectionCap ?? null,
      acpPreAttachMaxFramesPerStream:
        acpSnapshot !== undefined ? ACP_PRE_ATTACH_MAX_FRAMES_PER_STREAM : null,
      acpPreAttachMaxFramesPerConnection:
        acpSnapshot !== undefined
          ? ACP_PRE_ATTACH_MAX_FRAMES_PER_CONNECTION
          : null,
      acpPreAttachMaxFramesGlobal:
        acpSnapshot !== undefined ? ACP_PRE_ATTACH_MAX_FRAMES_GLOBAL : null,
      acpPreAttachMaxPayloadBytesPerConnection:
        acpSnapshot !== undefined
          ? ACP_PRE_ATTACH_MAX_PAYLOAD_BYTES_PER_CONNECTION
          : null,
      acpPreAttachMaxPayloadBytesGlobal:
        acpSnapshot !== undefined
          ? ACP_PRE_ATTACH_MAX_PAYLOAD_BYTES_GLOBAL
          : null,
      memory: toDaemonStatusMemoryLimits(
        memoryBudget,
        input.getChildHeapPolicySnapshot?.(),
        bridgeSnapshot.limits.journalGrowth
          ? {
              ...bridgeSnapshot.limits.journalGrowth,
              baselineMaxEvents: bridgeSnapshot.limits.maxJournalEvents,
              baselineMaxBytes: bridgeSnapshot.limits.maxJournalBytes,
            }
          : null,
        input.childAdmissionEnforced,
      ),
    },
    ...(workspaceRuntimes && workspaceRuntimes.length > 1
      ? {
          workspaces: workspaceRuntimes.map((runtime) => ({
            id: runtime.workspaceId,
            cwd: runtime.workspaceCwd,
            ...(runtime.displayName !== undefined
              ? { displayName: runtime.displayName }
              : {}),
            primary: runtime.primary,
            trusted: runtime.trusted,
          })),
        }
      : {}),
    capabilities: {
      protocolVersions: input.protocolVersions,
      features: [...input.features],
    },
    runtime: {
      sessions: {
        active: aggregatedSessionCount,
        ...(totalAdmissionSnapshot
          ? { admissionInFlight: totalAdmissionSnapshot.inFlight }
          : {}),
      },
      permissions: {
        pending: aggregatedPendingPermissionCount,
        policy: bridgeSnapshot.permissionPolicy,
      },
      channel: { live: aggregatedChannelLive },
      channelWorker,
      ...(channelWorkers && channelWorkers.length > 0
        ? { channelWorkers }
        : {}),
      transport: {
        restSseActive: input.getRestSseActive(),
        streamOccupancy: input.getStreamOccupancy(),
        acp: {
          enabled: acpSnapshot !== undefined,
          connections: acpAggregate?.connectionCount ?? 0,
          connectionStreams: acpAggregate?.connectionStreams ?? 0,
          sessionStreams: acpAggregate?.sessionStreams ?? 0,
          sseStreams: acpAggregate?.sseStreams ?? 0,
          wsStreams: acpAggregate?.wsStreams ?? 0,
          pendingClientRequests: acpAggregate?.pendingClientRequests ?? 0,
          preAttach: {
            bufferedConnectionFrames:
              acpAggregate?.bufferedConnectionFrames ?? 0,
            bufferedSessionFrames: acpAggregate?.bufferedSessionFrames ?? 0,
            pendingDeliveryFrames: acpAggregate?.pendingDeliveryFrames ?? 0,
            usedFrames: acpAggregate?.preAttach.usedFrames ?? 0,
            usedBytes: acpAggregate?.preAttach.usedBytes ?? 0,
            highWaterFrames: acpAggregate?.preAttach.highWaterFrames ?? 0,
            highWaterBytes: acpAggregate?.preAttach.highWaterBytes ?? 0,
            guardFailures: acpAggregate?.preAttach.guardFailures ?? 0,
          },
        },
      },
      rateLimit: {
        enabled: input.opts.rateLimit === true,
        rejectedSinceStart: rateLimitHits,
      },
      ...(input.getPerfSnapshot ? { perf: input.getPerfSnapshot() } : {}),
      ...(input.getMetricsSeries
        ? { metrics: { series: input.getMetricsSeries() } }
        : {}),
      activity: {
        activePrompts:
          aggregateRuntimes?.reduce(
            (sum, runtime) => sum + (runtime.bridge.activePromptCount ?? 0),
            0,
          ) ??
          input.bridge.activePromptCount ??
          0,
        pendingPrompts,
        queuedPrompts,
        lastActivityAt:
          aggregatedLastActivity !== null
            ? new Date(aggregatedLastActivity).toISOString()
            : null,
        idleSinceMs:
          aggregatedLastActivity !== null
            ? Date.now() - aggregatedLastActivity
            : null,
      },
      ...(runtimeMemory ? { memory: runtimeMemory } : {}),
      ...(loadAdmissionSnapshot
        ? { loadAdmission: loadAdmissionSnapshot }
        : {}),
      process: process.memoryUsage(),
    },
    ...(full ? { full } : {}),
  };
}

// 【補足】起動スナップショットのコピーを作る。undefined の項目はキーごと省き、呼び出し元が保持する
// 元オブジェクトをレスポンス経由で共有・変更されないようにする。
function cloneStartup(startup: DaemonStartupSnapshot): DaemonStartupSnapshot {
  return {
    processStartedAt: startup.processStartedAt,
    ...(startup.listenerReadyAt
      ? { listenerReadyAt: startup.listenerReadyAt }
      : {}),
    ...(startup.processToListenMs !== undefined
      ? { processToListenMs: startup.processToListenMs }
      : {}),
    ...(startup.runQwenServeToListenMs !== undefined
      ? { runQwenServeToListenMs: startup.runQwenServeToListenMs }
      : {}),
    preheat: {
      status: startup.preheat.status,
      ...(startup.preheat.durationMs !== undefined
        ? { durationMs: startup.preheat.durationMs }
        : {}),
      ...(startup.preheat.error ? { error: startup.preheat.error } : {}),
    },
  };
}

// 【補足】detail=full 用の詳細情報を組み立てる。ワークスペースの 8 つのセクション（MCP、skills、tools、
// providers、env、preflight、hooks、extensions）を Promise.all で並列に取得する。各セクションは
// collectSection でタイムアウトと例外を吸収するので、Promise.all 全体が reject することはない。
// env/preflight の一部は daemon-status-provider.ts（DaemonStatusProvider）経由で組み立てられる。
async function buildFullStatus(
  input: BuildDaemonStatusOptions,
  acpSnapshot: AcpHttpSnapshot | undefined,
  sessions: BridgeDaemonStatusSnapshot['sessions'],
): Promise<FullDaemonStatus> {
  const ctx: WorkspaceRequestContext = {
    route: 'GET /daemon/status',
    workspaceCwd: input.boundWorkspace,
  };
  const [mcp, skills, tools, providers, env, preflight, hooks, extensions] =
    await Promise.all([
      collectSection('workspace.mcp', () =>
        input.workspace.getWorkspaceMcpStatus(ctx),
      ),
      collectSection('workspace.skills', () =>
        input.workspace.getWorkspaceSkillsStatus(ctx),
      ),
      collectSection('workspace.tools', () =>
        input.bridge.getWorkspaceToolsStatus(),
      ),
      collectSection('workspace.providers', () =>
        input.workspace.getWorkspaceProvidersStatus(ctx),
      ),
      collectSection('workspace.env', () =>
        input.workspace.getWorkspaceEnvStatus(ctx),
      ),
      collectSection('workspace.preflight', () =>
        input.workspace.getWorkspacePreflightStatus(ctx),
      ),
      collectSection('workspace.hooks', () =>
        input.workspace.getWorkspaceHooksStatus(ctx),
      ),
      collectSection('workspace.extensions', () =>
        input.workspace.getWorkspaceExtensionsStatus(ctx),
      ),
    ]);

  return {
    sessions,
    acpMounts: acpSnapshot?.mounts ?? [],
    acpConnections: acpSnapshot?.connections ?? [],
    workspace: {
      mcp,
      skills,
      tools,
      providers,
      env,
      preflight,
      hooks,
      extensions,
    },
    auth: {
      supportedDeviceFlowProviders: [...input.supportedDeviceFlowProviders],
      pendingDeviceFlowCount: input.deviceFlowRegistry.listPending().length,
    },
  };
}

// 【補足】1 つのセクションを SECTION_TIMEOUT_MS 以内で読み取り、所要時間・ステータス・要約付きで返す。
// 失敗時は例外を投げず status='unavailable' と error（timeout か error か）を返す。
async function collectSection<T>(
  name: string,
  read: () => Promise<T>,
): Promise<DaemonStatusSection<T>> {
  const startMs = Date.now();
  try {
    const data = await withTimeout(read(), name, SECTION_TIMEOUT_MS);
    return {
      status: inferSectionStatus(data),
      durationMs: Date.now() - startMs,
      summary: summarizeStatusData(data),
      data,
    };
  } catch (err) {
    return {
      status: 'unavailable',
      durationMs: Date.now() - startMs,
      error: {
        kind: err instanceof SectionTimeoutError ? 'timeout' : 'error',
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

// 【補足】Promise.race で「本来の処理」と「timeoutMs 後に reject するタイマー」を競わせる。どちらが勝っても
// finally でタイマーを解除し、不要なタイマーがイベントループに残らないようにする。
// 注意: タイムアウトしても元の処理自体はキャンセルされず裏で走り続ける（結果が捨てられるだけ）。
async function withTimeout<T>(
  promise: Promise<T>,
  section: string,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new SectionTimeoutError(section, timeoutMs)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 【補足】実行時の状態から issues を積み上げる。判定する項目:
// - ワークスペースごとのセッション数が上限の 80% 以上 → session_capacity_high
// - 全体のセッション数（稼働中＋受け入れ処理中）が全体上限の 80% 以上 → total_session_capacity_high
// - 最も混んでいる ACP マウントの接続数が上限の 80% 以上 → connection_capacity_high
// - 権限要求（ツール実行の承認待ちなど）が残っている → pending_permissions
// - セッションがあるのに ACP チャネルが死んでいる → acp_channel_down（error）
// - レート制限で拒否されたリクエストがある → rate_limit_hits
// - チャネルワーカーやチャネル復元の失敗 → pushChannelWorkerIssues / pushChannelRestoreIssues
// 引数の issues 配列を直接変更する（戻り値なし）。
function pushRuntimeIssues(
  issues: DaemonStatusIssue[],
  acpSnapshot: ReturnType<AcpHttpHandle['registry']['getSnapshot']> | undefined,
  acpAggregate: AcpHttpSnapshot | undefined,
  rateLimitHits: Record<RateLimitTier, number>,
  input: BuildDaemonStatusOptions,
  channelWorker: ChannelWorkerSnapshot,
  channelWorkers: readonly ChannelWorkerGroupSnapshot[] | undefined,
  totalAdmissionSnapshot: TotalSessionAdmissionSnapshot | undefined,
  workspaceSnapshots: readonly WorkspaceBridgeStatusSnapshot[],
): void {
  for (const { workspaceCwd, internal, snapshot } of workspaceSnapshots) {
    if (
      snapshot.limits.maxSessions !== null &&
      snapshot.limits.maxSessions > 0 &&
      snapshot.sessionCount / snapshot.limits.maxSessions >=
        CAPACITY_WARNING_RATIO
    ) {
      issues.push({
        code: 'session_capacity_high',
        severity: 'warning',
        message:
          workspaceSnapshots.length > 1
            ? internal
              ? `An internal runtime's active sessions are at ${snapshot.sessionCount}/${snapshot.limits.maxSessions}.`
              : `Workspace ${workspaceCwd} active sessions are at ${snapshot.sessionCount}/${snapshot.limits.maxSessions}.`
            : `Active sessions are at ${snapshot.sessionCount}/${snapshot.limits.maxSessions}.`,
      });
    }
  }

  const maxTotalSessions = positiveFiniteOrNull(input.opts.maxTotalSessions);
  if (maxTotalSessions !== null) {
    const fallbackLiveCount = workspaceSnapshots.reduce(
      (sum, item) => sum + item.snapshot.sessionCount,
      0,
    );
    const totalActive =
      (totalAdmissionSnapshot?.liveCount ?? fallbackLiveCount) +
      (totalAdmissionSnapshot?.inFlight ?? 0);
    if (totalActive / maxTotalSessions >= CAPACITY_WARNING_RATIO) {
      issues.push({
        code: 'total_session_capacity_high',
        severity: 'warning',
        message: `Total active and in-flight sessions are at ${totalActive}/${maxTotalSessions}.`,
      });
    }
  }

  if (
    acpSnapshot !== undefined &&
    acpSnapshot.connectionCap !== null &&
    acpSnapshot.connectionCap > 0
  ) {
    // Per-mount cap is uniform (opts.maxConnections); warn on the busiest mount
    // so a saturated secondary workspace is visible, not just the primary's.
    // マウントごとの上限は一律（opts.maxConnections）なので、最も混んでいるマウントについて警告する。
    // こうすれば主ワークスペースだけでなく、飽和したセカンダリワークスペースも見えるようになる。
    const cap = acpSnapshot.connectionCap;
    const busiest = (acpAggregate?.mounts ?? []).reduce(
      (max, m) => Math.max(max, m.connectionCount),
      acpSnapshot.connectionCount,
    );
    if (busiest / cap >= CAPACITY_WARNING_RATIO) {
      issues.push({
        code: 'connection_capacity_high',
        severity: 'warning',
        message: `ACP connections are at ${busiest}/${cap} on the busiest workspace mount.`,
      });
    }
  }

  const pendingPermissionCount = workspaceSnapshots.reduce(
    (sum, item) => sum + item.snapshot.pendingPermissionCount,
    0,
  );
  if (pendingPermissionCount > 0) {
    issues.push({
      code: 'pending_permissions',
      severity: 'warning',
      message: `${pendingPermissionCount} permission request(s) are pending.`,
    });
  }

  const downWorkspaces = workspaceSnapshots.filter(
    (item) => item.snapshot.sessionCount > 0 && !item.snapshot.channelLive,
  );
  if (downWorkspaces.length > 0) {
    issues.push({
      code: 'acp_channel_down',
      severity: 'error',
      message:
        downWorkspaces.length === 1
          ? downWorkspaces[0]!.internal
            ? 'Active sessions exist but the ACP channel is not live for an internal runtime.'
            : `Active sessions exist but the ACP channel is not live for ${downWorkspaces[0]!.workspaceCwd}.`
          : `Active sessions exist but the ACP channel is not live for ${downWorkspaces.length} workspace(s).`,
    });
  }

  if (input.opts.rateLimit === true && sumRateHits(rateLimitHits) > 0) {
    issues.push({
      code: 'rate_limit_hits',
      severity: 'warning',
      message: `${sumRateHits(rateLimitHits)} request(s) have been rejected by rate limiting since start.`,
    });
  }

  const groupedWorkers =
    channelWorkers && channelWorkers.length > 0 ? channelWorkers : undefined;
  const workers = groupedWorkers ?? [channelWorker];
  for (const worker of workers) {
    pushChannelWorkerIssues(issues, worker, groupedWorkers !== undefined);
  }
  pushChannelRestoreIssues(issues, input.getChannelRestoreFailures?.() ?? []);
}

// A channel that failed to restore has no worker, so nothing above sees it.
// One issue per workspace, naming each channel with its own error; the same
// error is the channel's `runtime.lastError` in the workspace channel list.
// Exported because the bootstrap status route builds its own response, and
// boot records are written before the runtime app that serves the other one.
//
// 日本語
// 復元に失敗したチャネルにはワーカーが無いので、上の処理ではどれも検出できない。ワークスペースごとに
// issue を 1 つ作り、各チャネルをそれぞれのエラー付きで列挙する。同じエラーはワークスペースのチャネル一覧で
// そのチャネルの `runtime.lastError` にも出る。export しているのは、ブートストラップ用のステータスルートが
// 独自にレスポンスを組み立てるためであり、起動時の記録は、もう一方（通常のステータス）を提供する
// ランタイムアプリより前に書かれるからである。
export function pushChannelRestoreIssues(
  issues: DaemonStatusIssue[],
  failures: readonly ChannelRestoreFailure[],
): void {
  const byWorkspace = new Map<string, ChannelRestoreFailure[]>();
  for (const failure of failures) {
    const list = byWorkspace.get(failure.workspaceCwd) ?? [];
    list.push(failure);
    byWorkspace.set(failure.workspaceCwd, list);
  }
  for (const [workspaceCwd, list] of byWorkspace) {
    // Bounded the way the sibling surface bounds the same class of data: a
    // `serve.channels` list is not length-limited, and this message is
    // returned on every status poll.
    // 兄弟の経路が同種のデータを制限しているのと同じ方法で件数・長さを制限する。`serve.channels` の
    // リストには長さ制限が無く、このメッセージはステータスのポーリングのたびに返されるため。
    const shown = list.slice(0, MAX_CHANNEL_STARTUP_FAILURES);
    const omitted = list.length - shown.length;
    issues.push({
      code: 'channel_restore_failed',
      severity: 'warning',
      message:
        `serve.channels for workspace ${workspaceCwd} were not restored: ` +
        `${shown
          .map(
            (failure) =>
              `${failure.channel.slice(
                0,
                MAX_CHANNEL_STARTUP_FAILURE_CHANNEL_LENGTH,
              )} (${failure.message})`,
          )
          .join('; ')}` +
        `${omitted > 0 ? `; and ${omitted} more` : ''}.`,
    });
  }
}

// 【補足】チャネルワーカー（外部チャットサービス等と接続する子プロセス【推測】）の状態から issue を作る。
// - 終了/失敗状態（channel_worker_exited）: state='failed' かつ再起動予定（nextRestartAt）が無ければ error、
//   それ以外（state='exited'、または再起動予定のある failed）は warning
// - 稼働中だが要求したチャネルの一部しか接続できていない: channel_worker_partial_connect
// `'workspaceCwd' in channelWorker` は in 演算子による型の絞り込み（グループ版スナップショットかどうか）。
function pushChannelWorkerIssues(
  issues: DaemonStatusIssue[],
  channelWorker: ChannelWorkerSnapshot | ChannelWorkerGroupSnapshot,
  grouped: boolean,
): void {
  const workspace =
    'workspaceCwd' in channelWorker
      ? ` for workspace ${channelWorker.workspaceCwd}`
      : '';
  const section = grouped ? 'runtime.channelWorkers' : 'runtime.channelWorker';

  if (
    channelWorker.enabled &&
    (channelWorker.state === 'exited' || channelWorker.state === 'failed')
  ) {
    const detailParts = [
      channelWorker.pid !== undefined ? `pid=${channelWorker.pid}` : undefined,
      channelWorker.exitCode !== undefined
        ? `code=${channelWorker.exitCode ?? 'null'}`
        : undefined,
      channelWorker.signal ? `signal=${channelWorker.signal}` : undefined,
      channelWorker.restartCount !== undefined
        ? `restarts=${channelWorker.restartCount}`
        : undefined,
      channelWorker.lastExitAt
        ? `lastExitAt=${channelWorker.lastExitAt}`
        : undefined,
      channelWorker.lastRestartAt
        ? `lastRestartAt=${channelWorker.lastRestartAt}`
        : undefined,
      channelWorker.nextRestartAt
        ? `nextRestartAt=${channelWorker.nextRestartAt}`
        : undefined,
      channelWorker.lastHeartbeatAt
        ? `lastHeartbeatAt=${channelWorker.lastHeartbeatAt}`
        : undefined,
      channelWorker.staleHeartbeatAt
        ? `staleHeartbeatAt=${channelWorker.staleHeartbeatAt}`
        : undefined,
    ].filter(Boolean);
    const details =
      detailParts.length > 0 ? ` (${detailParts.join(', ')})` : '';
    const error = channelWorker.error ? `: ${channelWorker.error}` : '';
    const isPermanentFailure =
      channelWorker.state === 'failed' && !channelWorker.nextRestartAt;
    issues.push({
      code: 'channel_worker_exited',
      severity: isPermanentFailure ? 'error' : 'warning',
      message: `Channel worker${workspace} is ${channelWorker.state}${details}${error}.`,
      section,
    });
  }

  if (
    channelWorker.enabled &&
    channelWorker.state === 'running' &&
    channelWorker.requestedChannels !== undefined
  ) {
    const connected = new Set(channelWorker.channels);
    const failed = channelWorker.requestedChannels.filter(
      (channel) => !connected.has(channel),
    );
    if (failed.length > 0) {
      issues.push({
        code: 'channel_worker_partial_connect',
        severity: 'warning',
        message:
          `Channel worker${workspace} connected ${channelWorker.channels.length}/${channelWorker.requestedChannels.length} channel(s). ` +
          `Failed: ${failed.join(', ')}.`,
        section,
      });
    }
  }
}

// 【補足】detail=full で取得したワークスペースセクションから issue を作る: 取得できなかったセクション、
// プリフライトのエラー、MCP クライアント予算の逼迫・枯渇。
function pushFullIssues(
  issues: DaemonStatusIssue[],
  full: FullDaemonStatus,
): void {
  for (const [name, section] of Object.entries(full.workspace)) {
    if (section.status === 'unavailable') {
      issues.push({
        code: 'workspace_status_unavailable',
        severity: 'warning',
        section: name,
        message: `${name} status is unavailable.`,
      });
    }
  }

  const preflight = full.workspace['preflight'];
  if (preflight && sectionHasStatus(preflight, 'error')) {
    issues.push({
      code: 'preflight_error',
      severity: 'error',
      section: 'preflight',
      message: 'Workspace preflight reports an error.',
    });
  }

  const mcp = full.workspace['mcp'];
  const mcpBudget = mcp ? inspectMcpBudget(mcp) : undefined;
  if (mcpBudget === 'exhausted') {
    issues.push({
      code: 'mcp_budget_exhausted',
      severity: 'error',
      section: 'mcp',
      message: 'MCP client budget is exhausted.',
    });
  } else if (mcpBudget === 'warning') {
    issues.push({
      code: 'mcp_budget_warning',
      severity: 'warning',
      section: 'mcp',
      message: 'MCP client budget is near capacity.',
    });
  }
}

// 【補足】セクションのデータ内を再帰的に探索し、どこかに status:'error' があれば error、'warning' があれば warning。
function inferSectionStatus(data: unknown): DaemonStatusLevel {
  const statuses = collectStatuses(data);
  if (statuses.includes('error')) return 'error';
  if (statuses.includes('warning')) return 'warning';
  return 'ok';
}

// 【補足】セクションのデータから要約（summary）を作る。代表的なスカラー値をコピーし、配列フィールドは
// `<key>Count` として件数だけを載せる。MCP サーバー一覧があれば接続/エラー/無効の数も数える。
function summarizeStatusData(data: unknown): SectionSummary {
  const summary: SectionSummary = {};
  if (!isRecord(data)) return summary;

  copyBoolean(data, summary, 'initialized');
  copyBoolean(data, summary, 'acpChannelLive');
  copyString(data, summary, 'discoveryState');
  copyString(data, summary, 'budgetMode');
  copyNumber(data, summary, 'clientCount');
  copyNumber(data, summary, 'clientBudget');

  for (const key of [
    'cells',
    'errors',
    'servers',
    'budgets',
    'skills',
    'tools',
    'providers',
    'hooks',
    'extensions',
  ]) {
    const value = data[key];
    if (Array.isArray(value)) {
      summary[`${key}Count`] = value.length;
    }
  }

  summarizeMcpServers(data, summary);

  return summary;
}

function summarizeMcpServers(
  data: StatusRecord,
  summary: SectionSummary,
): void {
  const servers = data['servers'];
  if (!Array.isArray(servers)) return;
  let connected = 0;
  let errored = 0;
  let disabled = 0;
  for (const server of servers) {
    if (!isRecord(server)) continue;
    if (server['disabled'] === true) {
      disabled++;
    } else if (server['status'] === 'error') {
      errored++;
    } else if (server['mcpStatus'] === 'connected') {
      connected++;
    }
  }
  summary['serversConnected'] = connected;
  summary['serversErrored'] = errored;
  summary['serversDisabled'] = disabled;
}

function collectStatuses(data: unknown): string[] {
  const statuses: string[] = [];
  visitStatusContainers(data, (record) => {
    const status = record['status'];
    if (typeof status === 'string') statuses.push(status);
  });
  return statuses;
}

function sectionHasStatus(
  section: WorkspaceStatusSection,
  status: string,
): boolean {
  return collectStatuses(section.data).includes(status);
}

// 【補足】MCP（Model Context Protocol）サーバーのクライアント予算の状態を判定する。まず入れ子のコンテナ内の
// 予算関連の印（budget_exhausted 等）を調べ、無ければ clientCount / clientBudget の比率で判定する
// （100% 以上で exhausted、75% 以上で warning）。
function inspectMcpBudget(
  section: WorkspaceStatusSection,
): 'warning' | 'exhausted' | undefined {
  const data = section.data;
  if (!isRecord(data)) return undefined;
  const budgetIssue = inspectBudgetContainers(data);
  if (budgetIssue) return budgetIssue;

  const clientCount = numberValue(data['clientCount']);
  const clientBudget = numberValue(data['clientBudget']);
  if (
    clientCount !== undefined &&
    clientBudget !== undefined &&
    clientBudget > 0
  ) {
    const ratio = clientCount / clientBudget;
    if (ratio >= 1) return 'exhausted';
    if (ratio >= 0.75) return 'warning';
  }
  return undefined;
}

function inspectBudgetContainers(
  data: unknown,
): 'warning' | 'exhausted' | undefined {
  let result: 'warning' | 'exhausted' | undefined;
  visitStatusContainers(data, (record) => {
    if (result === 'exhausted') return;
    const errorKind = record['errorKind'];
    const disabledReason = record['disabledReason'];
    const status = record['status'];
    const kind = record['kind'];
    const refusedCount = numberValue(record['refusedCount']);
    if (
      errorKind === 'budget_exhausted' ||
      disabledReason === 'budget' ||
      (kind === 'mcp_budget' && status === 'error') ||
      (refusedCount !== undefined && refusedCount > 0)
    ) {
      result = 'exhausted';
      return;
    }
    if (kind === 'mcp_budget' && status === 'warning') {
      result = 'warning';
    }
  });
  return result;
}

// 【補足】データ自身と、既知の配列フィールド（cells / servers / tools など）の各要素を再帰的に訪問する
// 深さ優先の走査。visit コールバックに各オブジェクトを渡す（Visitor パターンに近い）。
function visitStatusContainers(
  data: unknown,
  visit: (record: StatusRecord) => void,
): void {
  if (!isRecord(data)) return;
  visit(data);
  for (const key of [
    'cells',
    'errors',
    'servers',
    'budgets',
    'skills',
    'tools',
    'providers',
    'hooks',
    'extensions',
  ]) {
    const value = data[key];
    if (!Array.isArray(value)) continue;
    for (const item of value) visitStatusContainers(item, visit);
  }
}

// 【補足】全体の status を決める: error の issue が 1 つでもあれば error、issue があれば warning、無ければ ok。
function rollupStatus(issues: readonly DaemonStatusIssue[]): DaemonStatusLevel {
  if (issues.some((issue) => issue.severity === 'error')) return 'error';
  if (issues.length > 0) return 'warning';
  return 'ok';
}

// 【補足】CORS の許可オリジン設定を none / specific / any（'*' を含む）に分類する（セキュリティ情報の表示用）。
export function allowOriginMode(
  allowOrigins: readonly string[] | undefined,
): 'none' | 'specific' | 'any' {
  if (!allowOrigins || allowOrigins.length === 0) return 'none';
  return allowOrigins.includes('*') ? 'any' : 'specific';
}

// 【補足】リスナーの最大接続数を解決する。未指定なら既定の 256、0 や Infinity は無制限（null）、
// 正の有限値ならその値、それ以外（負数・NaN）は null。
export function listenerMaxConnections(
  value: number | undefined,
): number | null {
  if (value === undefined) return DEFAULT_LISTENER_MAX_CONNECTIONS;
  if (value === 0 || value === Infinity) return null;
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Fraction of the listener cap reserved for long-lived REST SSE streams.
 * The remainder is headroom for short requests (`/health`, static assets,
 * JSON API calls) so SSE accumulation can never silently occupy every
 * listener slot and take the whole HTTP surface down at accept time.
 *
 * 日本語
 * リスナー上限のうち、長時間接続の REST SSE ストリームに割り当てる割合。残りは短いリクエスト
 * （`/health`、静的アセット、JSON API 呼び出し）用の余裕であり、SSE が溜まってリスナーのスロットを
 * 黙って使い切り、接続受け付け時点で HTTP 全体を落としてしまうことが決して起きないようにする。
 */
export const SSE_LISTENER_CAP_FRACTION = 0.8;

/**
 * Effective admission cap for concurrent REST SSE streams (`null` means
 * unlimited). Without an explicit `maxSseConnections`, the cap derives
 * from the effective listener cap (80%, at least one stream); a disabled
 * listener cap disables the derived SSE cap too. An explicit value is
 * honoured downward but normalised: fractional values floor to at least
 * one stream (so `0.8` cannot collapse into the enforcement site's
 * `> 0` "unlimited" gate while status publishes `0`), and the result is
 * clamped to the listener's headroom ceiling so an explicit cap above the
 * listener budget cannot silently erase the reserved short-request
 * headroom. `0` / `Infinity` keep meaning unlimited even when the
 * listener cap is disabled — an explicit cap still applies in that case.
 *
 * 日本語
 * 同時 REST SSE ストリームの実効的な受け入れ上限（`null` は無制限）。明示的な `maxSseConnections` が無ければ、
 * 実効的なリスナー上限から導出する（80%、最低 1 本）。リスナー上限が無効なら、導出される SSE 上限も無効になる。
 * 明示的な値は下方向には尊重されるが正規化される: 小数は切り捨てて最低 1 本にし（`0.8` が、ステータスでは `0` と
 * 公開されつつ強制箇所の `> 0`「無制限」判定に落ちてしまう、ということが起きないように）、結果はリスナーの
 * 余裕を残した上限値で頭打ちにする（リスナー予算を超える明示的な上限が、確保してある短いリクエスト用の
 * 余裕を黙って消してしまわないように）。`0` / `Infinity` は、リスナー上限が無効な場合でも引き続き無制限を
 * 意味する。その場合でも明示的な上限は適用される。
 * 【補足】例: リスナー上限 256・SSE 指定なし → floor(256×0.8)=204。SSE に 500 を指定 → min(204, 500)=204。
 */
export function sseMaxConnections(
  listenerCap: number | undefined,
  sseCap: number | undefined,
): number | null {
  const listener = listenerMaxConnections(listenerCap);
  // At least one stream must be admittable even for tiny listener caps.
  // リスナー上限がごく小さくても、最低 1 本のストリームは受け入れられなければならない。
  const ceiling =
    listener === null
      ? null
      : Math.max(1, Math.floor(listener * SSE_LISTENER_CAP_FRACTION));
  if (sseCap !== undefined) {
    if (sseCap === 0 || sseCap === Infinity) return null;
    if (!Number.isFinite(sseCap) || sseCap < 0) return null;
    const floor = Math.max(1, Math.floor(sseCap));
    return ceiling === null ? floor : Math.min(ceiling, floor);
  }
  return ceiling;
}

/**
 * Socket budget of the pairing listeners (local-control and remote-access).
 * Shared by `local-control/service.ts` and `remote-access.ts` so the budget
 * and the per-listener SSE clamp derived from it cannot drift.
 *
 * 日本語
 * ペアリング用リスナー（local-control と remote-access）のソケット予算。`local-control/service.ts` と
 * `remote-access.ts` で共有し、予算とそこから導かれるリスナーごとの SSE 上限がずれないようにする。
 */
export const PAIRING_LISTENER_MAX_CONNECTIONS = 64;

/**
 * Admission caps for long-lived stream surfaces (issue #17554). `undefined`
 * means unlimited. `aggregate` bounds the daemon-wide total across every
 * surface and listener; `byListener` additionally clamps each listener so
 * the pairing surfaces keep the same short-request headroom guarantee as
 * the primary listener.
 *
 * 日本語
 * 長時間ストリームの経路に対する受け入れ上限（issue #17554）。`undefined` は無制限。`aggregate` は
 * すべての経路・リスナーにまたがるデーモン全体の合計を制限する。`byListener` はさらに各リスナーを
 * 個別に制限し、ペアリング用の経路でも主リスナーと同じ「短いリクエスト用の余裕」の保証を保つ。
 */
export interface SseAdmissionCaps {
  aggregate: number | undefined;
  byListener: Record<ListenerKind, number | undefined>;
}

/**
 * Resolve the effective admission caps. The aggregate reuses
 * {@link sseMaxConnections} unchanged (explicit override floors/clamps;
 * `0`/`Infinity` and a disabled listener cap derive unlimited). The primary
 * listener's clamp IS the aggregate — it is already clamped to the primary
 * listener's headroom ceiling. Each pairing listener clamps at 80% of its
 * own 64-socket budget while the aggregate is enabled; when the operator
 * disables the cap, the per-listener clamps are disabled too (parity with
 * the primary listener's opt-out semantics).
 *
 * 日本語
 * 実効的な受け入れ上限を解決する。aggregate は {@link sseMaxConnections} をそのまま再利用する（明示的な
 * 上書きは切り捨て・頭打ちされ、`0`/`Infinity` やリスナー上限の無効化からは無制限が導かれる）。主リスナーの
 * 上限は aggregate そのものである（既に主リスナーの余裕を残した上限で頭打ちされているため）。各ペアリング用
 * リスナーは、aggregate が有効な間は自身の 64 ソケット予算の 80% で制限される。運用者が上限を無効にした場合は、
 * リスナーごとの上限も無効になる（主リスナーのオプトアウトの意味論と揃える）。
 * 【補足】呼び出し元: server.ts（実際の受け入れ制御）、および下の sseListenerCapsForStatus（ステータス表示用）。
 */
export function resolveSseAdmissionCaps(opts: {
  maxConnections?: number;
  maxSseConnections?: number;
}): SseAdmissionCaps {
  const aggregate =
    sseMaxConnections(opts.maxConnections, opts.maxSseConnections) ?? undefined;
  const pairing =
    aggregate === undefined
      ? undefined
      : Math.max(
          1,
          Math.floor(
            PAIRING_LISTENER_MAX_CONNECTIONS * SSE_LISTENER_CAP_FRACTION,
          ),
        );
  return {
    aggregate,
    byListener: {
      primary: aggregate,
      'local-control': pairing,
      'remote-access': pairing,
    },
  };
}

/** Status-payload view of the per-listener clamps (`null` = unlimited). （ステータス応答用に表した、リスナーごとの上限（`null` は無制限）。undefined を JSON で表現できる null に変換する） */
export function sseListenerCapsForStatus(
  listenerCap: number | undefined,
  sseCap: number | undefined,
): Record<ListenerKind, number | null> {
  const { byListener } = resolveSseAdmissionCaps({
    maxConnections: listenerCap,
    maxSseConnections: sseCap,
  });
  return {
    primary: byListener.primary ?? null,
    'local-control': byListener['local-control'] ?? null,
    'remote-access': byListener['remote-access'] ?? null,
  };
}

// 【補足】正の有限値ならその値、それ以外（未指定・0・負・Infinity・NaN）は null（＝無制限/無効）に正規化する。
export function positiveFiniteOrNull(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : null;
}

/**
 * Default writer-stall budget applied when `--writer-idle-timeout-ms` is
 * unset. The reaper only fires while a write is stuck waiting for `drain`
 * (the consumer stopped reading and the kernel send buffer is full), so
 * healthy idle streams — whose 15s heartbeats keep flushing — are never
 * evicted regardless of this value. 60s bounds how long a stalled writer
 * can pin a listener slot before it is force-evicted.
 *
 * 日本語
 * `--writer-idle-timeout-ms` が未設定のときに適用される、書き込み停滞（writer stall）の既定予算。回収処理
 * （reaper）が発動するのは、書き込みが `drain` 待ちで詰まっている間（受信側が読むのをやめ、カーネルの
 * 送信バッファが満杯）だけなので、正常なアイドル状態のストリーム（15 秒ごとのハートビートで送信が流れ続ける）は、
 * この値にかかわらず追い出されることはない。60 秒は、停滞した writer が強制的に追い出されるまでリスナーの
 * スロットを占有できる時間の上限である。
 */
export const DEFAULT_WRITER_IDLE_TIMEOUT_MS = 60_000;

/**
 * Resolve the effective writer-stall budget. Unset ⇒ default-on reaper;
 * an explicit positive value wins; non-positive (direct embeds only — the
 * CLI flag validates positive integers) disables the reaper. Lives here
 * (not in the route module) so status surfaces can report the effective
 * budget without importing route code.
 *
 * 日本語
 * 実効的な書き込み停滞の予算を解決する。未設定 ⇒ 既定で有効な reaper（60 秒）。明示的な正の値はそれを優先。
 * 0 以下（直接埋め込みの場合のみ。CLI フラグは正の整数であることを検証する）は reaper を無効にする（0 を返す）。
 * ルートモジュールではなくここに置いているのは、ステータス側がルートのコードを import せずに実効予算を
 * 報告できるようにするため。
 */
export function resolveWriterIdleBudgetMs(
  flagValue: number | undefined,
): number {
  if (flagValue === undefined) return DEFAULT_WRITER_IDLE_TIMEOUT_MS;
  return flagValue > 0 ? flagValue : 0;
}

function zeroRateHits(): Record<RateLimitTier, number> {
  return { prompt: 0, mutation: 0, read: 0 };
}

function sumRateHits(hits: Record<RateLimitTier, number>): number {
  return hits.prompt + hits.mutation + hits.read;
}

// 【補足】`value is StatusRecord` はユーザー定義の型ガード。true を返した分岐では value が StatusRecord 型として
// 扱われる（Java の instanceof 後のキャストを関数として切り出したようなもの）。配列と null は除外する。
function isRecord(value: unknown): value is StatusRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function copyBoolean(
  from: StatusRecord,
  to: SectionSummary,
  key: string,
): void {
  const value = from[key];
  if (typeof value === 'boolean') to[key] = value;
}

function copyString(from: StatusRecord, to: SectionSummary, key: string): void {
  const value = from[key];
  if (typeof value === 'string') to[key] = value;
}

function copyNumber(from: StatusRecord, to: SectionSummary, key: string): void {
  const value = numberValue(from[key]);
  if (value !== undefined) to[key] = value;
}
