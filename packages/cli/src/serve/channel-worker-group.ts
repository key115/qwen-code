/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ChannelStartupAttemptFailure,
  ChannelWorkerLogEntry,
  ChannelWorkerRestartPolicy,
  ChannelWorkerSnapshot,
  ChannelWorkerSupervisor,
  CreateChannelWorkerSupervisorOptions,
} from './channel-worker-supervisor.js';
import { ChannelWorkerStartupError } from './channel-worker-supervisor.js';
import { CHANNEL_LOOP_MCP_SERVER_NAME } from '@qwen-code/channel-base';
import {
  CLIENT_MCP_OVER_WS_CONFIG_FLAG,
  type ClientMcpOverWsRuntimeConfig,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import { ChannelDeliveryError } from '../runtime/channel-delivery-ipc.js';
import { ChannelWebhookEnqueueError } from './channel-webhook-ipc.js';
import type { ChannelWorkspaceGroup } from './channel-workspace-grouping.js';
import type { WorkspaceRegistry } from './workspace-registry.js';
import { assertChannelControlWorkspaceCapacity } from './channel-control-capacity.js';

// 【補足】このファイルの役割: チャネルワーカー子プロセスを「ワークスペースごとに 1 つ」束ねて管理する
// ChannelWorkerGroup を実装する。個々の子プロセスの起動・監視・再起動は ChannelWorkerSupervisor
// （channel-worker-supervisor.ts）が担い、このグループはその上で
//   - どのワークスペースにどのチャネル選択を割り当てるか（ChannelWorkspaceGroup の一覧）の反映（reconcile）
//   - 変更失敗時のロールバック（停止した旧ワーカーの再起動）
//   - ワークスペースの退避（drain）・削除・復元
//   - チャネル名からワーカーを引いての配信（deliverChannelMessage）・Webhook 投入
// を行う。上位の channel-worker-manager.ts がこのグループを操作し、生成は run-qwen-serve.ts の
// createChannelWorkerGroup({...}) 呼び出しで行われる。
// 非同期処理の競合（起動中に停止要求が来る、reconcile 中に drain が始まる等）を、
// generation（世代番号）・stopping フラグ・drainingWorkspaces で検出して安全側に倒す設計になっている。

/** A channel worker snapshot annotated with its owning workspace. （所有ワークスペースの情報を付加したチャネルワーカーのスナップショット） */
export interface ChannelWorkerGroupSnapshot extends ChannelWorkerSnapshot {
  workspaceId: string;
  workspaceCwd: string;
  primary: boolean;
}

// 【補足】reconcile() の結果。changed はワーカー構成が実際に変わったか、workers は反映後の状態。
export interface ChannelWorkerGroupReconcileResult {
  changed: boolean;
  workers: ChannelWorkerGroupSnapshot[];
}

// 【補足】reconcile 失敗を表す例外。ロールバックの成否を呼び出し元（channel-worker-manager.ts）へ伝える:
//   rolledBack     … 変更前の状態へ戻せたか（false なら一部のワーカーが停止したまま等の中途半端な状態）
//   rollbackError  … ロールバック中に起きた最初のエラー
//   stopFailed     … 旧ワーカーの停止段階で失敗したか（グループ停止中に reconcile が呼ばれた場合も true）
//   startupFailures / startupFailuresTruncated … 新ワーカー起動時の各チャネルの接続失敗の詳細
// startupFailures は配列要素をコピーして保持し、呼び出し元の配列変更の影響を受けないようにしている。
export class ChannelWorkerReconcileError extends Error {
  readonly rolledBack: boolean;
  readonly rollbackError?: string;
  readonly stopFailed: boolean;
  readonly startupFailures?: ChannelStartupAttemptFailure[];
  readonly startupFailuresTruncated?: boolean;

  constructor(
    message: string,
    options: {
      rolledBack: boolean;
      rollbackError?: string;
      stopFailed?: boolean;
      startupFailures?: readonly ChannelStartupAttemptFailure[];
      startupFailuresTruncated?: boolean;
    },
  ) {
    super(message);
    this.name = 'ChannelWorkerReconcileError';
    this.rolledBack = options.rolledBack;
    this.rollbackError = options.rollbackError;
    this.stopFailed = options.stopFailed === true;
    this.startupFailures = options.startupFailures?.map((failure) => ({
      ...failure,
    }));
    this.startupFailuresTruncated = options.startupFailuresTruncated;
  }
}

/**
 * Manages one `ChannelWorkerSupervisor` per owning workspace. Single-workspace
 * runs collapse to one primary supervisor, preserving the legacy behavior.
 *
 * 日本語
 * 所有ワークスペースごとに 1 つの `ChannelWorkerSupervisor` を管理する。単一ワークスペースでの実行は
 * プライマリの supervisor 1 つにまとまり、従来の挙動を保つ。
 *
 * 【補足】主なメソッド:
 *   start/stop … 全ワーカーの起動・停止。reconcile … 目標のグループ構成へ差分適用。
 *   killAllSync … プロセス終了時などに同期的に全子プロセスを kill する。
 *   beginWorkspaceDrain/cancelWorkspaceDrain/removeWorkspace/restoreWorkspace … ワークスペース単位の退避・削除・復元。
 *   workspaceActivity … そのワークスペースでワーカーが動作中（または起動・再起動予定）なら 1、そうでなければ 0。
 *   deliverChannelMessage/enqueueWebhookTask … チャネル名で担当ワーカーを探して転送する。
 */
export interface ChannelWorkerGroup {
  start(): Promise<void>;
  stop(): Promise<void>;
  reconcile(
    groups: readonly ChannelWorkspaceGroup[],
    options?: {
      force?: boolean;
      forceWorkspaceCwd?: string;
      onRollingBack?: () => void;
    },
  ): Promise<ChannelWorkerGroupReconcileResult>;
  isHealthy(): boolean;
  killAllSync(): void;
  snapshots(): ChannelWorkerGroupSnapshot[];
  /** Primary workspace snapshot, backing the legacy single-worker fields. （プライマリワークスペースのスナップショット。従来の単一ワーカー用フィールドの値の元になる） */
  primarySnapshot(): ChannelWorkerSnapshot;
  beginWorkspaceDrain(workspaceCwd: string): void;
  cancelWorkspaceDrain(workspaceCwd: string): void;
  workspaceActivity(workspaceCwd: string): number;
  removeWorkspace(
    workspaceCwd: string,
    options?: { permanent?: boolean },
  ): Promise<void>;
  restoreWorkspace(workspaceCwd: string): Promise<void>;
  deliverChannelMessage(
    request: Parameters<
      NonNullable<ChannelWorkerSupervisor['deliverChannelMessage']>
    >[0],
    workspaceCwd?: string,
  ): ReturnType<NonNullable<ChannelWorkerSupervisor['deliverChannelMessage']>>;
  enqueueWebhookTask: ChannelWorkerSupervisor['enqueueWebhookTask'];
}

// 【補足】全ワークスペースの supervisor に共通で渡す設定（CLI エントリパス、デーモン URL・トークン、
// TLS CA 証明書パス、再起動ポリシー、起動・ハートビートのタイムアウト）。
export interface ChannelWorkerGroupSharedOptions {
  cliEntryPath: string;
  daemonUrl: string;
  daemonToken?: string;
  workerTlsCaCertPath?: string;
  restartPolicy?: ChannelWorkerRestartPolicy;
  startupTimeoutMs?: number;
  heartbeatTimeoutMs?: number;
}

// 【補足】createChannelWorkerGroup() の引数。createSupervisor はファクトリ関数として注入され、
// テストではモックの supervisor に差し替えられる。onReady/onExit/onStateChange/onLog は
// ワーカーの状態変化を上位（run-qwen-serve.ts）へ通知するコールバック。
export interface CreateChannelWorkerGroupOptions {
  groups: readonly ChannelWorkspaceGroup[];
  registry: WorkspaceRegistry;
  createSupervisor: (
    opts: CreateChannelWorkerSupervisorOptions,
  ) => ChannelWorkerSupervisor;
  shared: ChannelWorkerGroupSharedOptions;
  onReady?: (snapshot: ChannelWorkerGroupSnapshot) => void;
  onExit?: (snapshot: ChannelWorkerGroupSnapshot) => void;
  onStateChange?: () => void;
  onLog?: (entry: ChannelWorkerLogEntry & { workspaceCwd: string }) => void;
}

const DISABLED_SNAPSHOT: ChannelWorkerSnapshot = {
  enabled: false,
  state: 'disabled',
  channels: [],
};

// 【補足】グループ内部で 1 ワークスペース分を表すエントリ。generation は作成ごとに増える世代番号で、
// 同じワークスペースのエントリが作り直された後に古い supervisor から届いたイベント（ready/exit）を
// 見分けて無視するために使う。stopPromise は停止処理の重複実行を防ぐためのキャッシュ。
interface ChannelWorkerGroupEntry {
  workspaceId: string;
  workspaceCwd: string;
  primary: boolean;
  selection: ChannelWorkspaceGroup['selection'];
  generation: number;
  supervisor: ChannelWorkerSupervisor;
  stopPromise?: Promise<void>;
}

// 【補足】2 つのチャネル選択が同じか（'all' 同士、または names が順序込みで一致）を判定する。
// 同じなら reconcile でそのワーカーを再起動せずに済む。
function selectionsEqual(
  left: ChannelWorkspaceGroup['selection'],
  right: ChannelWorkspaceGroup['selection'],
): boolean {
  if (left.mode !== right.mode) return false;
  if (left.mode === 'all') return true;
  if (right.mode === 'all' || left.names.length !== right.names.length) {
    return false;
  }
  return left.names.every((name, index) => name === right.names[index]);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 【補足】起動エラーがチャネル接続失敗の詳細を持つ ChannelWorkerStartupError なら、その詳細を取り出す。
function startupFailureDetails(error: unknown): {
  startupFailures?: readonly ChannelStartupAttemptFailure[];
  startupFailuresTruncated?: boolean;
} {
  if (!(error instanceof ChannelWorkerStartupError)) return {};
  return {
    startupFailures: error.startupFailures,
    ...(error.startupFailuresTruncated
      ? { startupFailuresTruncated: true }
      : {}),
  };
}

// 【補足】ChannelWorkerGroup を生成するファクトリ関数。クラスではなく、クロージャ（関数内のローカル変数を
// 返却オブジェクトのメソッドが捕捉する仕組み）で private な状態を保持する。Java でいえば
// 匿名クラスがローカル変数を捕捉するのに近いが、こちらは変数の再代入も可能。
// 内部状態:
//   entries            … 現在確定しているワークスペース → エントリ
//   groupsByWorkspace  … 「本来あるべき」構成。removeWorkspace 後の restoreWorkspace で復元に使う
//   pendingEntries / pendingGenerations … reconcile 中に作成中で、まだ確定していないエントリ
//   drainingWorkspaces … 退避中のワークスペース（新規配信・構成変更を拒否する）
//   removalPromises    … 進行中の削除処理（同じワークスペースへの重複削除要求を合流させる）
//   reconciling        … 進行中の reconcile の Promise（同時に 1 つだけ実行し、重複要求は同じ Promise を返す）
//   stopping / groupStarted … グループ全体の停止中・起動済みフラグ
export function createChannelWorkerGroup(
  opts: CreateChannelWorkerGroupOptions,
): ChannelWorkerGroup {
  assertChannelControlWorkspaceCapacity(
    opts.groups.map((group) => group.workspaceCwd),
  );
  let generation = 0;
  let entries = new Map<string, ChannelWorkerGroupEntry>();
  const groupsByWorkspace = new Map(
    opts.groups.map((group) => [group.workspaceCwd, group]),
  );
  const pendingEntries = new Set<ChannelWorkerGroupEntry>();
  const pendingGenerations = new Map<string, number>();
  const drainingWorkspaces = new Set<string>();
  const removalPromises = new Map<string, Promise<void>>();
  let reconciling: Promise<ChannelWorkerGroupReconcileResult> | undefined;
  let stopping = false;
  let groupStarted = false;

  // 【補足】supervisor のスナップショットにワークスペース情報を付け、startupFailures も複製して返す
  // （外部へ渡した配列の変更が内部状態に波及しないようにする防御的コピー）。
  const withMeta = (
    entry: ChannelWorkerGroupEntry,
    snapshot: ChannelWorkerSnapshot,
  ): ChannelWorkerGroupSnapshot => ({
    ...snapshot,
    ...(snapshot.startupFailures
      ? {
          startupFailures: snapshot.startupFailures.map((failure) => ({
            ...failure,
          })),
        }
      : {}),
    workspaceId: entry.workspaceId,
    workspaceCwd: entry.workspaceCwd,
    primary: entry.primary,
  });
  // 【補足】1 つのワークスペース用にエントリ（と supervisor）を作る。ワークスペースが登録済みかつ
  // 信頼済み（trusted）でなければ例外（code: 'untrusted_workspace'）。【推測】信頼されていない
  // ワークスペースで子プロセスを起動すると、そのワークスペースの設定を無条件に適用することになるため。
  // ここでは supervisor を作るだけで、子プロセスの起動（supervisor.start()）は呼び出し側が行う。
  const createEntry = (
    group: ChannelWorkspaceGroup,
  ): ChannelWorkerGroupEntry => {
    const runtime = opts.registry.getByWorkspaceCwd(group.workspaceCwd);
    if (!runtime) {
      throw new Error(
        `Channel worker group references unregistered workspace "${group.workspaceCwd}".`,
      );
    }
    if (!runtime.trusted) {
      throw Object.assign(
        new Error(
          `Channel worker group workspace "${runtime.workspaceCwd}" is not trusted.`,
        ),
        { code: 'untrusted_workspace' },
      );
    }

    const entryGeneration = ++generation;
    const withRuntimeMeta = (
      snapshot: ChannelWorkerSnapshot,
    ): ChannelWorkerGroupSnapshot => ({
      ...snapshot,
      workspaceId: runtime.workspaceId,
      workspaceCwd: runtime.workspaceCwd,
      primary: runtime.primary,
    });
    const supervisor = opts.createSupervisor({
      cliEntryPath: opts.shared.cliEntryPath,
      daemonUrl: opts.shared.daemonUrl,
      ...(opts.shared.daemonToken
        ? { daemonToken: opts.shared.daemonToken }
        : {}),
      ...(opts.shared.workerTlsCaCertPath
        ? { tlsCaCertPath: opts.shared.workerTlsCaCertPath }
        : {}),
      workspace: runtime.workspaceCwd,
      selection: group.selection,
      // Multi-workspace runtimes expose a per-workspace env overlay; a
      // parent-process runtime leaves it undefined so the supervisor inherits
      // process.env exactly as before.
      // マルチワークスペースのランタイムはワークスペースごとの環境変数オーバーレイを公開する。
      // 親プロセスのランタイムでは undefined のままにして、supervisor が従来どおり process.env をそのまま継承する。
      ...(runtime.env.effectiveEnv
        ? { workerBaseEnv: runtime.env.effectiveEnv }
        : {}),
      ...(opts.shared.restartPolicy
        ? { restartPolicy: opts.shared.restartPolicy }
        : {}),
      ...(opts.shared.startupTimeoutMs !== undefined
        ? { startupTimeoutMs: opts.shared.startupTimeoutMs }
        : {}),
      ...(opts.shared.heartbeatTimeoutMs !== undefined
        ? { heartbeatTimeoutMs: opts.shared.heartbeatTimeoutMs }
        : {}),
      // 【補足】チャネルループ用 MCP サーバー（ワーカー側で提供される MCP ツール群）を、指定セッションに
      // 「クライアント提供 MCP（WebSocket 経由）」として登録するコールバック。ワーカーから要求されたときに
      // supervisor が呼ぶ。手順:
      //   1. 送信関数（sendMessage）をセッション単位のレジストリへ登録。
      //   2. ブリッジ経由でセッションのランタイム MCP サーバーとして追加。
      //   3. 追加がスキップされた／既存の設定と衝突した／その間に別の登録へ置き換わった場合はエラー。
      //   4. エラー時は自分の登録だけを取り消し（ownerId で所有者を確認）、ブリッジからも削除して例外を再送出。
      registerChannelLoopMcp: async ({ sessionId, ownerId, sendMessage }) => {
        runtime.clientMcpSenderRegistry.setSession(
          CHANNEL_LOOP_MCP_SERVER_NAME,
          sessionId,
          sendMessage,
          ownerId,
        );
        try {
          const config: ClientMcpOverWsRuntimeConfig = {
            type: 'sdk',
            [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true,
          };
          const result = await runtime.bridge.addSessionRuntimeMcpServer(
            sessionId,
            CHANNEL_LOOP_MCP_SERVER_NAME,
            config,
            ownerId,
          );
          if ((result as { skipped?: boolean }).skipped) {
            throw new Error(
              `runtime MCP add skipped: ${
                (result as { reason?: string }).reason ?? 'unknown'
              }`,
            );
          }
          if ((result as { shadowedSettings?: boolean }).shadowedSettings) {
            throw new Error(
              `channel loop MCP server conflicts with a configured MCP server`,
            );
          }
          if (
            !runtime.clientMcpSenderRegistry.ownsSession(
              CHANNEL_LOOP_MCP_SERVER_NAME,
              sessionId,
              ownerId,
            )
          ) {
            throw new Error('Channel loop MCP registration was superseded.');
          }
        } catch (error) {
          if (
            runtime.clientMcpSenderRegistry.deleteSession(
              CHANNEL_LOOP_MCP_SERVER_NAME,
              sessionId,
              ownerId,
            )
          ) {
            await runtime.bridge
              .removeSessionRuntimeMcpServer(
                sessionId,
                CHANNEL_LOOP_MCP_SERVER_NAME,
                ownerId,
              )
              .catch(() => {});
          }
          throw error;
        }
      },
      // 【補足】登録の取り消し。レジストリ上で自分（ownerId）の登録でなければ何もしない。
      // セッションがすでに存在しない（SessionNotFoundError）場合は、目的は達成済みなので無視する。
      unregisterChannelLoopMcp: async (sessionId, ownerId) => {
        if (
          !runtime.clientMcpSenderRegistry.deleteSession(
            CHANNEL_LOOP_MCP_SERVER_NAME,
            sessionId,
            ownerId,
          )
        ) {
          return;
        }
        try {
          await runtime.bridge.removeSessionRuntimeMcpServer(
            sessionId,
            CHANNEL_LOOP_MCP_SERVER_NAME,
            ownerId,
          );
        } catch (error) {
          if (!(error instanceof SessionNotFoundError)) throw error;
        }
      },
      // 【補足】ready / exit 通知は、そのエントリが現在の世代（entries に登録済みの generation）の場合のみ上位へ転送する。
      // 作成中（pendingGenerations）の世代なら黙って捨て、それ以外の古い世代ならログに残して無視する。
      // `opts.onReady!` の `!` は非 null アサーション（外側の三項演算子で存在確認済み）。
      ...(opts.onReady
        ? {
            onReady: (snapshot) => {
              if (
                entries.get(runtime.workspaceCwd)?.generation ===
                entryGeneration
              ) {
                opts.onReady!(withRuntimeMeta(snapshot));
              } else if (
                pendingGenerations.get(runtime.workspaceCwd) !== entryGeneration
              ) {
                opts.onLog?.({
                  stream: 'stderr',
                  line: `Ignored stale channel worker ready (generation=${entryGeneration}).`,
                  workspaceCwd: runtime.workspaceCwd,
                });
              }
            },
          }
        : {}),
      ...(opts.onExit
        ? {
            onExit: (snapshot) => {
              if (
                entries.get(runtime.workspaceCwd)?.generation ===
                entryGeneration
              ) {
                opts.onExit!(withRuntimeMeta(snapshot));
              } else if (
                pendingGenerations.get(runtime.workspaceCwd) !== entryGeneration
              ) {
                opts.onLog?.({
                  stream: 'stderr',
                  line: `Ignored stale channel worker exit (generation=${entryGeneration}).`,
                  workspaceCwd: runtime.workspaceCwd,
                });
              }
            },
          }
        : {}),
      ...(opts.onLog
        ? {
            onLog: (logEntry) =>
              opts.onLog!({
                ...logEntry,
                workspaceCwd: runtime.workspaceCwd,
              }),
          }
        : {}),
    });
    return {
      workspaceId: runtime.workspaceId,
      workspaceCwd: runtime.workspaceCwd,
      primary: runtime.primary,
      selection: group.selection,
      generation: entryGeneration,
      supervisor,
    };
  };

  // 【補足】初期構成のエントリを作成する（この時点では子プロセスはまだ起動しない）。
  for (const group of opts.groups) {
    const entry = createEntry(group);
    entries.set(entry.workspaceCwd, entry);
  }

  const entrySnapshots = (): ChannelWorkerGroupSnapshot[] =>
    [...entries.values()].map((entry) =>
      withMeta(entry, entry.supervisor.snapshot()),
    );

  // 【補足】1 エントリを停止する。停止中の Promise を entry.stopPromise にキャッシュし、同時に複数回
  // 呼ばれても supervisor.stop() は 1 回だけ実行する。完了（成功・失敗どちらでも）したら、
  // それが自分の Promise である場合に限りキャッシュを消す。`void` は戻り値の Promise を
  // 意図的に待たないことを示す（floating promise の lint 警告回避）。
  const stopEntry = (entry: ChannelWorkerGroupEntry): Promise<void> => {
    if (!entry.stopPromise) {
      const stopPromise = entry.supervisor
        .stop()
        .finally(() => opts.onStateChange?.());
      entry.stopPromise = stopPromise;
      void stopPromise.then(
        () => {
          if (entry.stopPromise === stopPromise) entry.stopPromise = undefined;
        },
        () => {
          if (entry.stopPromise === stopPromise) entry.stopPromise = undefined;
        },
      );
    }
    return entry.stopPromise;
  };

  // 【補足】並行停止し、失敗は無視する（ベストエフォート）。Promise.allSettled は全件の完了を待ち、
  // 1 件が失敗しても他を中断しない（Promise.all は最初の失敗で reject する点が異なる）。
  const stopEntriesBestEffort = async (
    entriesToStop: readonly ChannelWorkerGroupEntry[],
  ): Promise<void> => {
    await Promise.allSettled(entriesToStop.map((entry) => stopEntry(entry)));
  };

  // 【補足】並行停止し、全件完了後に最初の失敗があれば投げる。
  const stopAllEntries = async (
    entriesToStop: readonly ChannelWorkerGroupEntry[],
  ): Promise<void> => {
    const results = await Promise.allSettled(
      entriesToStop.map((entry) => stopEntry(entry)),
    );
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failure) throw failure.reason;
  };

  // 【補足】ロールバック用に順番に停止し、失敗したエントリと最初のエラーを返す（例外は投げない）。
  // `firstError ??= x` は firstError が null/undefined のときだけ代入する（最初のエラーだけを保持）。
  const stopEntriesForRollback = async (
    entriesToStop: readonly ChannelWorkerGroupEntry[],
  ): Promise<{
    error?: string;
    failedEntries: ChannelWorkerGroupEntry[];
  }> => {
    let firstError: string | undefined;
    const failedEntries: ChannelWorkerGroupEntry[] = [];
    for (const entry of entriesToStop) {
      try {
        await stopEntry(entry);
      } catch (error) {
        firstError ??= errorMessage(error);
        failedEntries.push(entry);
      }
    }
    return {
      ...(firstError ? { error: firstError } : {}),
      failedEntries,
    };
  };

  // 【補足】ロールバックとして、停止した旧ワーカーを再起動する。1 件でも失敗すれば rolledBack: false。
  const restoreEntries = async (
    entriesToRestore: readonly ChannelWorkerGroupEntry[],
  ): Promise<{ rolledBack: boolean; rollbackError?: string }> => {
    let firstError: string | undefined;
    for (const entry of entriesToRestore) {
      try {
        await entry.supervisor.start();
      } catch (error) {
        firstError ??= errorMessage(error);
      }
    }
    return firstError
      ? { rolledBack: false, rollbackError: firstError }
      : { rolledBack: true };
  };

  // 【補足】チャネル名から担当エントリを探す。workspaceCwd 指定時はそのワークスペースのみ、
  // 未指定なら全エントリから最初に該当したもの（'all' 選択はすべてのチャネルに該当）を返す。
  const routeEntry = (
    channelName: string,
    workspaceCwd?: string,
  ): ChannelWorkerGroupEntry | undefined => {
    if (workspaceCwd !== undefined) {
      const entry = entries.get(workspaceCwd);
      if (
        entry &&
        (entry.selection.mode === 'all' ||
          entry.selection.names.includes(channelName))
      ) {
        return entry;
      }
      return undefined;
    }
    for (const entry of entries.values()) {
      if (
        entry.selection.mode === 'all' ||
        entry.selection.names.includes(channelName)
      ) {
        return entry;
      }
    }
    return undefined;
  };

  // 【補足】エントリを内部の管理表から外す。ただし同じワークスペースに新しい世代のエントリが
  // 登録済みなら、それを消さないよう generation を確認してから削除する。
  const detachEntry = (entry: ChannelWorkerGroupEntry): void => {
    if (entries.get(entry.workspaceCwd)?.generation === entry.generation) {
      entries.delete(entry.workspaceCwd);
    }
    pendingEntries.delete(entry);
    if (pendingGenerations.get(entry.workspaceCwd) === entry.generation) {
      pendingGenerations.delete(entry.workspaceCwd);
    }
  };

  const group: ChannelWorkerGroup = {
    async start() {
      // Start sequentially so a failing initial launch can roll back every
      // worker that already reached ready before propagating the failure.
      // 順番に起動する。こうすれば初回起動が失敗したとき、失敗を伝える前に
      // すでに ready に達したワーカーをすべてロールバック（停止）できる。
      stopping = false;
      const started: ChannelWorkerGroupEntry[] = [];
      try {
        for (const entry of entries.values()) {
          if (drainingWorkspaces.has(entry.workspaceCwd)) {
            throw new Error('Workspace drained during channel worker startup.');
          }
          if (stopping) {
            throw new Error('Channel worker group stopped during startup.');
          }
          started.push(entry);
          await entry.supervisor.start();
          if (stopping) {
            throw new Error('Channel worker group stopped during startup.');
          }
          if (
            entries.get(entry.workspaceCwd)?.generation !== entry.generation ||
            drainingWorkspaces.has(entry.workspaceCwd)
          ) {
            throw new Error('Workspace drained during channel worker startup.');
          }
        }
        groupStarted = true;
      } catch (error) {
        groupStarted = false;
        await stopEntriesBestEffort(started);
        throw error;
      }
    },
    // 【補足】グループ停止。stopping を立てて進行中の起動・reconcile を中断させ、
    // reconcile の完了（失敗含む）を待ってから全エントリを停止する。
    async stop() {
      stopping = true;
      groupStarted = false;
      await reconciling?.catch(() => {});
      await stopAllEntries([...entries.values()]);
    },
    // 【補足】目標のグループ構成（targetGroups）に合わせてワーカーを差し替える。手順:
    //   1. 停止中・drain 中なら即座に拒否。実行中の reconcile があればその Promise を返す（同時実行は 1 つ）。
    //   2. forceWorkspaceCwd 指定時は、そのワークスペース以外を対象外にする。
    //   3. 既存エントリを「変更なし（unchanged）」と「影響あり（oldAffected）」に分類。
    //      健全（running）で選択が同じで force でなければ変更なし。
    //   4. 残った目標から新エントリを作成（pending として登録）。
    //   5. 影響ありの旧ワーカーを停止 → 失敗したら停止済みのものを再起動してエラー。
    //   6. 新ワーカーを順に起動 → 失敗・停止・drain 検出時は、起動済みの新ワーカーを止め、旧ワーカーを再起動してエラー
    //      （ただし新ワーカーの停止に失敗した場合や、グループ停止中の場合は旧ワーカーを再起動せず rolledBack: false）。
    //   7. 成功したら entries と groupsByWorkspace を新構成で確定する。
    // onRollingBack はロールバック開始を上位へ知らせるコールバック（状態表示を 'rolling_back' にするため）。
    reconcile(targetGroups, reconcileOptions) {
      if (stopping) {
        return Promise.reject(
          new ChannelWorkerReconcileError(
            'Channel worker group has not completed stopping.',
            { rolledBack: true, stopFailed: true },
          ),
        );
      }
      if (drainingWorkspaces.size > 0) {
        return Promise.reject(
          new ChannelWorkerReconcileError(
            'Channel worker configuration cannot change while a workspace is draining.',
            { rolledBack: true },
          ),
        );
      }
      if (reconciling) return reconciling;
      // 【補足】`(async () => {...})()` は即時実行の非同期関数（IIFE）。末尾でその Promise に finally を付け、
      // 成功・失敗にかかわらず作成中の情報をクリアして次の reconcile を受け付けられるようにする。
      reconciling = (async () => {
        const targets = new Map(
          targetGroups.map((target) => [target.workspaceCwd, target]),
        );
        if (reconcileOptions?.forceWorkspaceCwd) {
          for (const workspaceCwd of targets.keys()) {
            if (workspaceCwd !== reconcileOptions.forceWorkspaceCwd) {
              targets.delete(workspaceCwd);
            }
          }
        }
        // Failed rollback can retain both the previous and candidate owners.
        // ロールバックに失敗すると、旧所有者と候補の所有者の両方が残り得る（そのため両方を数えて上限を確認する）。
        assertChannelControlWorkspaceCapacity([
          ...entries.keys(),
          ...groupsByWorkspace.keys(),
          ...Array.from(pendingEntries, (entry) => entry.workspaceCwd),
          ...targets.keys(),
        ]);
        const unchanged = new Map<string, ChannelWorkerGroupEntry>();
        const oldAffected: ChannelWorkerGroupEntry[] = [];
        const newEntries: ChannelWorkerGroupEntry[] = [];

        for (const [workspaceCwd, entry] of entries) {
          const target = targets.get(workspaceCwd);
          const healthy = entry.supervisor.snapshot().state === 'running';
          const forceWorkspace =
            reconcileOptions?.forceWorkspaceCwd === workspaceCwd;
          const preserveOtherWorkspace =
            reconcileOptions?.forceWorkspaceCwd !== undefined &&
            !forceWorkspace;
          if (preserveOtherWorkspace) {
            unchanged.set(workspaceCwd, entry);
            targets.delete(workspaceCwd);
            continue;
          }
          if (
            target &&
            !reconcileOptions?.force &&
            !forceWorkspace &&
            healthy &&
            selectionsEqual(entry.selection, target.selection)
          ) {
            unchanged.set(workspaceCwd, entry);
            targets.delete(workspaceCwd);
          } else {
            oldAffected.push(entry);
          }
        }
        for (const target of targets.values()) {
          const entry = createEntry(target);
          newEntries.push(entry);
          pendingEntries.add(entry);
          pendingGenerations.set(entry.workspaceCwd, entry.generation);
        }
        if (oldAffected.length === 0 && newEntries.length === 0) {
          return { changed: false, workers: entrySnapshots() };
        }

        const stoppedOld: ChannelWorkerGroupEntry[] = [];
        try {
          for (const entry of oldAffected) {
            await stopEntry(entry);
            stoppedOld.push(entry);
          }
        } catch (error) {
          reconcileOptions?.onRollingBack?.();
          const rollback = await restoreEntries(stoppedOld);
          throw new ChannelWorkerReconcileError(errorMessage(error), {
            ...rollback,
            stopFailed: true,
          });
        }

        const startedNew: ChannelWorkerGroupEntry[] = [];
        try {
          for (const entry of newEntries) {
            if (drainingWorkspaces.has(entry.workspaceCwd)) {
              throw new Error(
                'Workspace drained during channel worker reconcile.',
              );
            }
            if (stopping) {
              throw new Error('Channel worker group stopped during reconcile.');
            }
            startedNew.push(entry);
            await entry.supervisor.start();
            if (stopping) {
              throw new Error('Channel worker group stopped during reconcile.');
            }
            if (drainingWorkspaces.has(entry.workspaceCwd)) {
              throw new Error(
                'Workspace drained during channel worker reconcile.',
              );
            }
          }
          if (drainingWorkspaces.size > 0) {
            throw new Error(
              'Workspace drained during channel worker reconcile.',
            );
          }
        } catch (error) {
          reconcileOptions?.onRollingBack?.();
          const startupDetails = startupFailureDetails(error);
          const cleanup = await stopEntriesForRollback(startedNew);
          if (cleanup.error) {
            for (const entry of cleanup.failedEntries) {
              entries.set(entry.workspaceCwd, entry);
            }
            throw new ChannelWorkerReconcileError(errorMessage(error), {
              rolledBack: false,
              rollbackError: cleanup.error,
              ...startupDetails,
            });
          }
          if (stopping) {
            throw new ChannelWorkerReconcileError(errorMessage(error), {
              rolledBack: false,
              ...startupDetails,
            });
          }
          const rollback = await restoreEntries(stoppedOld);
          throw new ChannelWorkerReconcileError(errorMessage(error), {
            ...rollback,
            ...startupDetails,
          });
        }

        // 【補足】手順 7: 変更なしのエントリ + 新エントリで確定し、「あるべき構成」も更新する。
        const committed = new Map(unchanged);
        for (const entry of newEntries) {
          committed.set(entry.workspaceCwd, entry);
        }
        entries = committed;
        const targetWorkspaceCwds = new Set(committed.keys());
        for (const workspaceCwd of groupsByWorkspace.keys()) {
          if (!targetWorkspaceCwds.has(workspaceCwd)) {
            groupsByWorkspace.delete(workspaceCwd);
          }
        }
        for (const entry of committed.values()) {
          groupsByWorkspace.set(entry.workspaceCwd, {
            workspaceCwd: entry.workspaceCwd,
            selection: entry.selection,
          });
        }
        return { changed: true, workers: entrySnapshots() };
      })().finally(() => {
        pendingEntries.clear();
        pendingGenerations.clear();
        reconciling = undefined;
      });
      return reconciling;
    },
    isHealthy() {
      return (
        entries.size > 0 &&
        [...entries.values()].every(
          (entry) => entry.supervisor.snapshot().state === 'running',
        )
      );
    },
    // 【補足】同期的に全子プロセス（作成中のものも含む）を kill する。run-qwen-serve.ts の
    // drain 中に 2 回目のシグナルを受けて強制終了する場面など、非同期処理を待てない場面から
    // （channel-worker-manager.ts の killAllSync() 経由で）呼ばれる。
    killAllSync() {
      stopping = true;
      groupStarted = false;
      for (const entry of entries.values()) {
        entry.supervisor.killAllSync();
      }
      for (const entry of pendingEntries) {
        entry.supervisor.killAllSync();
      }
    },
    snapshots: entrySnapshots,
    primarySnapshot() {
      const primary = [...entries.values()].find((entry) => entry.primary);
      return primary?.supervisor.snapshot() ?? { ...DISABLED_SNAPSHOT };
    },
    beginWorkspaceDrain(workspaceCwd) {
      drainingWorkspaces.add(workspaceCwd);
    },
    cancelWorkspaceDrain(workspaceCwd) {
      drainingWorkspaces.delete(workspaceCwd);
    },
    // 【補足】ワークスペースでチャネルワーカーが活動中なら 1 を返す（作成中、起動中、実行中、再起動予定のいずれか）。
    // run-qwen-serve.ts の drain 処理（getActivity の channelWorkers）で、ワークスペース退避の完了待ち判定や、
    // 信頼設定変更後にワーカーが残っていないかの確認に使われる。
    workspaceActivity(workspaceCwd) {
      if (pendingGenerations.has(workspaceCwd)) return 1;
      const entry = entries.get(workspaceCwd);
      if (!entry) return 0;
      const snapshot = entry.supervisor.snapshot();
      return snapshot.state === 'starting' ||
        snapshot.state === 'running' ||
        snapshot.nextRestartAt !== undefined
        ? 1
        : 0;
    },
    // 【補足】ワークスペースのワーカーを停止してグループから外す。
    //   - 同じワークスペースの削除が進行中なら、その Promise に合流する。
    //   - 削除中は drain 扱いにして新規配信を拒否し、reconcile の完了を待ってから停止する。
    //   - 正常停止できなければ killAllSync で強制終了する。
    //   - permanent: true なら「あるべき構成」からも消し、後で restoreWorkspace しても復活しないようにする。
    removeWorkspace(workspaceCwd, options) {
      const existing = removalPromises.get(workspaceCwd);
      if (existing) {
        return options?.permanent
          ? existing.finally(() => groupsByWorkspace.delete(workspaceCwd))
          : existing;
      }
      drainingWorkspaces.add(workspaceCwd);
      const removal = (async () => {
        try {
          await reconciling?.catch(() => {});
          const entry = entries.get(workspaceCwd);
          if (!entry) return;
          let killError: unknown;
          try {
            await stopEntry(entry);
          } catch {
            try {
              entry.supervisor.killAllSync();
            } catch (err) {
              killError = err;
            }
          } finally {
            detachEntry(entry);
          }
          if (killError) throw killError;
        } finally {
          drainingWorkspaces.delete(workspaceCwd);
          if (options?.permanent) groupsByWorkspace.delete(workspaceCwd);
        }
      })();
      removalPromises.set(workspaceCwd, removal);
      void removal.then(
        () => {
          if (removalPromises.get(workspaceCwd) === removal) {
            removalPromises.delete(workspaceCwd);
          }
        },
        () => {
          if (removalPromises.get(workspaceCwd) === removal) {
            removalPromises.delete(workspaceCwd);
          }
        },
      );
      return removal;
    },
    // 【補足】一時的に外したワークスペース（permanent でない removeWorkspace 後）のワーカーを、
    // groupsByWorkspace に残っている構成から作り直して起動する。グループ自体が未起動・停止中なら起動しない。
    // 起動中にグループが停止された場合や起動に失敗した場合は、エントリを片付ける。
    async restoreWorkspace(workspaceCwd) {
      if (entries.has(workspaceCwd)) return;
      const target = groupsByWorkspace.get(workspaceCwd);
      if (!target) return;
      assertChannelControlWorkspaceCapacity([
        ...entries.keys(),
        ...groupsByWorkspace.keys(),
        ...Array.from(pendingEntries, (entry) => entry.workspaceCwd),
        target.workspaceCwd,
      ]);
      const entry = createEntry(target);
      entries.set(workspaceCwd, entry);
      if (!groupStarted || stopping) {
        detachEntry(entry);
        return;
      }
      try {
        await entry.supervisor.start();
        if (stopping || !groupStarted) {
          await stopEntry(entry).catch(() => {
            try {
              entry.supervisor.killAllSync();
            } catch {
              // Best-effort cleanup after the group stopped concurrently.
              // グループが並行して停止した後の、ベストエフォートの後始末。
            }
          });
          detachEntry(entry);
        }
      } catch (err) {
        await stopEntry(entry).catch(() => {
          try {
            entry.supervisor.killAllSync();
          } catch {
            // Preserve the start failure that caused the rollback.
            // ロールバックの原因となった起動失敗の方を（kill の失敗で上書きせずに）保持する。
          }
        });
        detachEntry(entry);
        throw err;
      }
    },
    // 【補足】デーモン側からチャネルへメッセージを配信する要求を、担当ワーカーへ転送する。
    // drain 中や担当ワーカーなしなら ChannelDeliveryError。`deliver.call(entry.supervisor, request)` は
    // メソッドを取り出した後でも this を supervisor に束縛して呼ぶためのもの。
    async deliverChannelMessage(request, workspaceCwd) {
      const entry = routeEntry(request.channelName, workspaceCwd);
      const deliver = entry?.supervisor.deliverChannelMessage;
      if (entry && drainingWorkspaces.has(entry.workspaceCwd)) {
        throw new ChannelDeliveryError(
          'channel_worker_unavailable',
          `Channel worker for channel "${request.channelName}" is unavailable while its workspace is draining.`,
        );
      }
      if (!entry || !deliver) {
        const hint = workspaceCwd
          ? `No channel worker for the selected workspace owns channel "${request.channelName}".`
          : `No channel worker owns channel "${request.channelName}".`;
        throw new ChannelDeliveryError('channel_worker_unavailable', hint);
      }
      return deliver.call(entry.supervisor, request);
    },
    // 【補足】Webhook タスクを担当ワーカーへ転送する（ワークスペース指定はなく、チャネル名だけで探す）。
    async enqueueWebhookTask(task) {
      const entry = routeEntry(task.channelName);
      if (entry && drainingWorkspaces.has(entry.workspaceCwd)) {
        throw new ChannelWebhookEnqueueError(
          'channel_worker_unavailable',
          `Channel worker for channel "${task.channelName}" is unavailable while its workspace is draining.`,
        );
      }
      if (!entry) {
        throw new ChannelWebhookEnqueueError(
          'channel_worker_unavailable',
          `No channel worker owns channel "${task.channelName}".`,
        );
      }
      return entry.supervisor.enqueueWebhookTask(task);
    },
  };
  return group;
}
