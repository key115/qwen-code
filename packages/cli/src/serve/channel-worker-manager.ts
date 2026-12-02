/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChannelWebhookTask } from '@qwen-code/channel-base';
import { ChannelWebhookEnqueueError } from './channel-webhook-ipc.js';
import {
  ChannelDeliveryError,
  type ChannelDeliveryRequest,
} from '../runtime/channel-delivery-ipc.js';
import type {
  ChannelWorkerGroup,
  ChannelWorkerGroupSnapshot,
} from './channel-worker-group.js';
import { ChannelWorkerReconcileError } from './channel-worker-group.js';
import {
  ChannelWorkerStartupError,
  ChannelWorkerStopError,
} from './channel-worker-supervisor.js';
import type {
  ChannelStartupAttemptFailure,
  ChannelWorkerSnapshot,
} from './channel-worker-supervisor.js';
import type { ChannelWorkspaceGroup } from './channel-workspace-grouping.js';
import type { ServeChannelSelection } from './types.js';
import {
  assertChannelControlWorkspaceCapacity,
  ChannelControlWorkspaceLimitError,
} from './channel-control-capacity.js';

// 【補足】このファイルの役割: デーモン全体で「どのチャネルを動かすか（チャネル選択）」を管理する
// ChannelWorkerManager を実装する。下位の ChannelWorkerGroup（channel-worker-group.ts。ワークスペースごとの
// ワーカー群）を生成・差し替えし、確定済みの選択（committedSelection）と遷移状態（transition）を保持する。
// 主な呼び出し元:
//   - run-qwen-serve.ts（createChannelWorkerManager({...}) で生成、起動時の startInitial、ワークスペースの drain/削除連携）
//   - routes/workspace-channel-control.ts（チャネルの開始・停止・リロード API）
//   - channel-management-service.ts（設定保存後のチャネル有効化など）
//   - server.ts（状態表示）
// 設計上の要点:
//   1. すべての変更操作は enqueue() による「レーン（lane）」で直列化される。Promise チェーンを
//      ミューテックス代わりに使い、前の操作が終わってから次の操作が始まる（Java の単一スレッド Executor に近い）。
//   2. 変更の失敗は ChannelWorkerControlError に分類され、ロールバックの成否を含めて HTTP 応答へ伝わる。
//   3. lease（実体は run-qwen-serve.ts のチャネルサービス用 pidfile 予約）を、チャネルが有効な間だけ保持する。
//   4. draining（シャットダウン中）・hardKilled（同期 kill 済み）で新規操作を拒否する。
//
// 【補足】UI・API に公開される遷移状態: idle（待機）/ starting（初回起動中）/ reconciling（構成変更中）/
// stopping（停止中）/ rolling_back（失敗からの巻き戻し中）。
export type ChannelWorkerControlTransition =
  | 'idle'
  | 'starting'
  | 'reconciling'
  | 'stopping'
  | 'rolling_back';

// 【補足】マネージャーの公開状態。selection は確定済みの選択（null = 無効）、
// pendingSelection は変更中に目標としている選択、workers は各ワークスペースのワーカー状態。
export interface ChannelWorkerControlState {
  enabled: boolean;
  selection: ServeChannelSelection | null;
  pendingSelection?: ServeChannelSelection;
  transition: ChannelWorkerControlTransition;
  workers: ChannelWorkerGroupSnapshot[];
}

// 【補足】選択変更の結果。changed=何か変わったか、replaced=既存の選択を置き換えたか、
// partial=要求したチャネルの一部しか接続できていないか。
export interface ChannelWorkerSetResult {
  changed: boolean;
  replaced: boolean;
  partial: boolean;
  state: ChannelWorkerControlState;
  /** Internal HTTP status hint; omitted from the response body. （内部用の HTTP ステータスのヒント。レスポンス本文には含めない） */
  // 【補足】true（チャネルが無効 → 有効になった）のとき routes/workspace-channel-control.ts が 201 Created を返し、
  // それ以外は 200 を返す。応答前に分割代入で取り除かれる。
  created?: boolean;
}

export interface ChannelWorkerStopResult {
  changed: boolean;
  state: ChannelWorkerControlState;
}

// 【補足】チャネル制御操作の失敗。code は HTTP 応答の分類に使われる:
//   channel_worker_start_failed / channel_worker_stop_failed … 起動・停止の失敗
//   channel_worker_not_enabled … リロード対象のワーカーがない
//   channel_runtime_owner_mismatch … チャネルが期待したワークスペースに属していない
//   daemon_draining … デーモンがシャットダウン中
export class ChannelWorkerControlError extends Error {
  readonly code:
    | 'channel_worker_start_failed'
    | 'channel_worker_stop_failed'
    | 'channel_worker_not_enabled'
    | 'channel_runtime_owner_mismatch'
    | 'daemon_draining';
  readonly rolledBack?: boolean;
  readonly rollbackError?: string;
  readonly startupFailures?: ChannelStartupAttemptFailure[];
  readonly startupFailuresTruncated?: boolean;

  constructor(
    code: ChannelWorkerControlError['code'],
    message: string,
    details: {
      rolledBack?: boolean;
      rollbackError?: string;
      startupFailures?: readonly ChannelStartupAttemptFailure[];
      startupFailuresTruncated?: boolean;
    } = {},
  ) {
    super(message);
    this.name = 'ChannelWorkerControlError';
    this.code = code;
    this.rolledBack = details.rolledBack;
    this.rollbackError = details.rollbackError;
    this.startupFailures = details.startupFailures?.map((failure) => ({
      ...failure,
    }));
    this.startupFailuresTruncated = details.startupFailuresTruncated;
  }
}

// 【補足】createChannelWorkerManager() の引数。すべて run-qwen-serve.ts から注入される:
//   resolveGroups … チャネル選択を「ワークスペースごとのグループ」に解決する（channel-workspace-grouping.ts 経由）
//   createGroup   … ChannelWorkerGroup を生成する（createChannelWorkerGroup）
//   reserveLease / releaseLease … チャネルサービスの pidfile（他プロセスとの排他）を予約・解放する
//   initialLeaseReserved … 起動時点ですでに予約済みか
//   onCommittedSelection / onStateChange … 確定・状態変化の通知
export interface CreateChannelWorkerManagerOptions {
  resolveGroups: (
    selection: ServeChannelSelection,
    operation: 'initial' | 'set' | 'reload',
  ) => Promise<readonly ChannelWorkspaceGroup[]>;
  createGroup: (groups: readonly ChannelWorkspaceGroup[]) => ChannelWorkerGroup;
  reserveLease: (selection: ServeChannelSelection) => void;
  releaseLease: () => void;
  initialLeaseReserved?: boolean;
  onCommittedSelection?: (
    selection: ServeChannelSelection | undefined,
    groups: readonly ChannelWorkspaceGroup[],
  ) => void;
  onStateChange?: (state: ChannelWorkerControlState) => void;
}

// 【補足】マネージャーの公開インターフェース。setSelection（選択の置き換え）、setChannelEnabled（1 チャネルの有効/無効）、
// addChannels（追加のみ）、stopSelection（全停止）、reload / reloadWorkspace（強制再起動）、
// refreshWorkspaces（ワークスペース構成の変化に追従）、shutdown / killAllSync（終了）など。
export interface ChannelWorkerManager {
  startInitial(selection: ServeChannelSelection): Promise<void>;
  setSelection(
    selection: ServeChannelSelection,
    requiredOwner?: ChannelWorkerRequiredOwner,
  ): Promise<ChannelWorkerSetResult>;
  setChannelEnabled(
    owner: ChannelWorkerRequiredOwner,
    enabled: boolean,
  ): Promise<ChannelWorkerSetResult | ChannelWorkerStopResult>;
  /**
   * Adds names to the committed selection, reading that selection inside the
   * control lane so the result builds on every change queued before it. Names
   * already committed are left alone, and a committed `all` selection is never
   * rewritten. `precondition` is evaluated in the lane too, immediately before
   * anything is committed; when it returns false nothing changes.
   *
   * 日本語
   * 確定済みの選択に名前を追加する。その選択の読み取りは制御レーンの中で行うので、結果はそれより前に
   * キューに入ったすべての変更の上に積み上がる。すでに確定済みの名前はそのまま残し、確定済みの
   * `all` 選択は決して書き換えない。`precondition` もレーンの中で、何かを確定する直前に評価され、
   * false を返した場合は何も変わらない。
   */
  addChannels(
    names: readonly string[],
    options?: { precondition?: () => boolean },
  ): Promise<ChannelWorkerSetResult | ChannelWorkerStopResult>;
  stopSelection(): Promise<ChannelWorkerStopResult>;
  reload(): Promise<ChannelWorkerSnapshot>;
  reloadWorkspace(
    workspaceCwd: string,
    name: string,
  ): Promise<ChannelWorkerSnapshot>;
  state(): ChannelWorkerControlState;
  primarySnapshot(): ChannelWorkerSnapshot;
  snapshots(): ChannelWorkerGroupSnapshot[];
  committedChannelNames(): string[];
  enqueueWebhookTask(
    task: ChannelWebhookTask,
  ): ReturnType<ChannelWorkerGroup['enqueueWebhookTask']>;
  deliverChannelMessage(
    workspaceCwd: string,
    request: ChannelDeliveryRequest,
  ): ReturnType<ChannelWorkerGroup['deliverChannelMessage']>;
  beginWorkspaceDrain(workspaceCwd: string): void;
  cancelWorkspaceDrain(workspaceCwd: string): void;
  workspaceActivity(workspaceCwd: string): number;
  removeWorkspace(
    workspaceCwd: string,
    options?: { permanent?: boolean },
  ): Promise<void>;
  restoreWorkspace(workspaceCwd: string): Promise<void>;
  refreshWorkspaces(): Promise<void>;
  workerChanged(): void;
  shutdown(): Promise<void>;
  killAllSync(): void;
}

// 【補足】「このチャネルはこのワークスペースが所有しているはず」という期待値。
// 別のワークスペースに解決されたら channel_runtime_owner_mismatch として拒否する（誤操作防止）。
export interface ChannelWorkerRequiredOwner {
  name: string;
  workspaceCwd: string;
}

const DISABLED_SNAPSHOT: ChannelWorkerSnapshot = {
  enabled: false,
  state: 'disabled',
  channels: [],
};

// 【補足】選択・グループのディープコピー。内部状態を外部と共有しないための防御的コピー。
function cloneSelection(
  selection: ServeChannelSelection,
): ServeChannelSelection {
  return selection.mode === 'all'
    ? { mode: 'all' }
    : { mode: 'names', names: [...selection.names] };
}

function cloneGroups(
  groups: readonly ChannelWorkspaceGroup[],
): ChannelWorkspaceGroup[] {
  return groups.map((group) => ({
    workspaceCwd: group.workspaceCwd,
    selection: cloneSelection(group.selection),
  }));
}

function selectionsEqual(
  left: ServeChannelSelection | undefined,
  right: ServeChannelSelection,
): boolean {
  if (!left || left.mode !== right.mode) return false;
  if (left.mode === 'all') return true;
  if (right.mode === 'all' || left.names.length !== right.names.length) {
    return false;
  }
  return left.names.every((name, index) => name === right.names[index]);
}

// 【補足】要求したチャネル（requestedChannels）のうち、接続済み（channels）でないものが 1 つでもあれば部分成功。
function isPartial(workers: readonly ChannelWorkerGroupSnapshot[]): boolean {
  return workers.some((worker) => {
    if (!worker.requestedChannels) return false;
    const connected = new Set(worker.channels);
    return worker.requestedChannels.some((name) => !connected.has(name));
  });
}

function groupIncludesName(
  group: ChannelWorkspaceGroup,
  name: string,
): boolean {
  return group.selection.mode === 'all' || group.selection.names.includes(name);
}

// 【補足】解決後のグループで、指定チャネルを含むワークスペースがちょうど 1 つで、それが期待したものかを検証する。
function assertRequiredOwner(
  targetGroups: readonly ChannelWorkspaceGroup[],
  requiredOwner: ChannelWorkerRequiredOwner,
): void {
  const owners = targetGroups.filter((target) =>
    groupIncludesName(target, requiredOwner.name),
  );
  if (
    owners.length !== 1 ||
    owners[0]!.workspaceCwd !== requiredOwner.workspaceCwd
  ) {
    throw new ChannelWorkerControlError(
      'channel_runtime_owner_mismatch',
      `Channel "${requiredOwner.name}" does not resolve to workspace "${requiredOwner.workspaceCwd}".`,
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 【補足】起動エラー（supervisor 由来またはグループの reconcile 由来）から、チャネル接続失敗の詳細を取り出す。
function startupFailureDetails(error: unknown): {
  startupFailures?: readonly ChannelStartupAttemptFailure[];
  startupFailuresTruncated?: boolean;
} {
  if (
    !(
      error instanceof ChannelWorkerStartupError ||
      error instanceof ChannelWorkerReconcileError
    ) ||
    !error.startupFailures
  ) {
    return {};
  }
  return {
    startupFailures: error.startupFailures,
    ...(error.startupFailuresTruncated
      ? { startupFailuresTruncated: true }
      : {}),
  };
}

// 【補足】ChannelWorkerManager を生成するファクトリ関数。状態はクロージャ内のローカル変数で保持する:
//   committedSelection / committedGroups … 最後に確定した選択とグループ構成
//   pendingSelection / transition … 変更中の目標と遷移状態
//   group … 現在の ChannelWorkerGroup（チャネル無効時は undefined）
//   leaseReserved … pidfile を予約中か
//   draining … shutdown 開始後（新規操作を拒否）/ hardKilled … killAllSync 済み（進行中の操作も中断）
//   lane … 操作を直列化する Promise チェーンの末尾
//   workspaceDrains … drain 中のワークスペース（グループ作り直し時に引き継ぐ）
export function createChannelWorkerManager(
  opts: CreateChannelWorkerManagerOptions,
): ChannelWorkerManager {
  let committedSelection: ServeChannelSelection | undefined;
  let committedGroups: ChannelWorkspaceGroup[] = [];
  let pendingSelection: ServeChannelSelection | undefined;
  let transition: ChannelWorkerControlTransition = 'idle';
  let group: ChannelWorkerGroup | undefined;
  let leaseReserved = opts.initialLeaseReserved === true;
  let draining = false;
  let hardKilled = false;
  let lane: Promise<void> = Promise.resolve();
  const workspaceDrains = new Set<string>();

  const snapshot = (): ChannelWorkerControlState => ({
    enabled:
      committedSelection !== undefined || group !== undefined || leaseReserved,
    selection: committedSelection ? cloneSelection(committedSelection) : null,
    ...(pendingSelection
      ? { pendingSelection: cloneSelection(pendingSelection) }
      : {}),
    transition,
    workers: group?.snapshots() ?? [],
  });

  const notify = () => {
    opts.onStateChange?.(snapshot());
  };

  // 【補足】操作を直列化するレーン。`<T>` はジェネリクス（Java と同様だが、アロー関数では引数の前に書く）。
  // 前の操作が成功しても失敗しても（then の第 2 引数）次の operation を実行する。lane 自体は
  // 結果を捨てて常に成功する Promise にしておき、1 つの失敗が後続の操作を巻き込まないようにする。
  // 呼び出し元には operation 自身の結果（成功・失敗）をそのまま返す。
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = lane.then(operation, operation);
    lane = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const drainingError = () =>
    new ChannelWorkerControlError(
      'daemon_draining',
      'Daemon is shutting down.',
    );

  // 【補足】lease（pidfile）の予約・解放。二重予約・二重解放を防ぐため leaseReserved フラグで冪等にしている。
  const reserve = (selection: ServeChannelSelection) => {
    if (leaseReserved) return;
    opts.reserveLease(selection);
    leaseReserved = true;
  };

  const release = () => {
    if (!leaseReserved) return;
    opts.releaseLease();
    leaseReserved = false;
  };

  // 【補足】遷移状態を更新して通知する。状態表示 API がリアルタイムに進捗を見られるようにするため。
  const setTransition = (
    next: ChannelWorkerControlTransition,
    pending?: ServeChannelSelection,
  ) => {
    transition = next;
    pendingSelection = pending ? cloneSelection(pending) : undefined;
    notify();
  };

  // 【補足】変更成功時に選択とグループ構成を確定し、遷移を idle に戻して通知する。
  const commit = (
    selection: ServeChannelSelection | undefined,
    groups: readonly ChannelWorkspaceGroup[],
  ) => {
    committedSelection = selection ? cloneSelection(selection) : undefined;
    committedGroups = cloneGroups(groups);
    transition = 'idle';
    pendingSelection = undefined;
    opts.onCommittedSelection?.(committedSelection, groups);
    notify();
  };

  // 【補足】下位からの各種エラーを ChannelWorkerControlError に変換する。ワークスペース数の上限エラーはそのまま返す。
  // reconcile エラーなら stopFailed を見て stop/start のどちらの失敗かを決め、ロールバック情報を引き継ぐ。
  const classifyFailure = (
    error: unknown,
    fallbackCode: 'channel_worker_start_failed' | 'channel_worker_stop_failed',
  ): ChannelWorkerControlError | ChannelControlWorkspaceLimitError => {
    if (error instanceof ChannelControlWorkspaceLimitError) return error;
    if (error instanceof ChannelWorkerReconcileError) {
      return new ChannelWorkerControlError(
        error.stopFailed ? 'channel_worker_stop_failed' : fallbackCode,
        error.message,
        {
          rolledBack: error.rolledBack,
          ...(error.rollbackError
            ? { rollbackError: error.rollbackError }
            : {}),
          ...startupFailureDetails(error),
        },
      );
    }
    return new ChannelWorkerControlError(
      error instanceof ChannelWorkerStopError
        ? 'channel_worker_stop_failed'
        : fallbackCode,
      errorMessage(error),
      startupFailureDetails(error),
    );
  };

  // 【補足】選択を適用する中核処理（必ずレーン内から呼ばれる）。手順:
  //   1. 同じ選択でワーカーが健全なら何もしない（changed: false）。
  //   2. 遷移を starting / reconciling にし、選択をワークスペースごとのグループに解決、上限確認、lease 予約。
  //   3. グループがまだなければ新規作成して start()。失敗したら停止・lease 解放して rolledBack を報告。
  //      initial（起動時）は lease が最初から予約済みなので、失敗時も解放しない。
  //   4. グループがあれば reconcile() で差分適用。失敗時は classifyFailure で分類して投げる。
  //   5. 成功したら commit して結果を返す。
  // hardKilled はどの await の後でも再確認する（await 中に killAllSync が呼ばれ得るため）。
  const applySelection = async (
    selection: ServeChannelSelection,
    initial: boolean,
    resolvedGroups?: readonly ChannelWorkspaceGroup[],
  ): Promise<ChannelWorkerSetResult> => {
    if (hardKilled) throw drainingError();
    const enabling = !snapshot().enabled;
    const replacing = committedSelection !== undefined;
    const sameSelection = selectionsEqual(committedSelection, selection);
    if (sameSelection && group?.isHealthy()) {
      return {
        changed: false,
        replaced: false,
        partial: isPartial(group.snapshots()),
        state: snapshot(),
        created: false,
      };
    }

    setTransition(replacing ? 'reconciling' : 'starting', selection);
    let targetGroups: readonly ChannelWorkspaceGroup[];
    try {
      targetGroups =
        resolvedGroups ??
        (await opts.resolveGroups(selection, initial ? 'initial' : 'set'));
      if (hardKilled) throw drainingError();
      assertChannelControlWorkspaceCapacity(
        targetGroups.map((target) => target.workspaceCwd),
      );
      reserve(selection);
    } catch (error) {
      setTransition('idle');
      throw error;
    }

    if (!group) {
      let candidate: ChannelWorkerGroup;
      try {
        candidate = opts.createGroup(targetGroups);
      } catch (error) {
        let cleanupError: unknown;
        if (!initial) {
          try {
            release();
          } catch (releaseError) {
            cleanupError = releaseError;
          }
        }
        setTransition('idle');
        if (
          error instanceof ChannelControlWorkspaceLimitError &&
          !cleanupError
        ) {
          throw error;
        }
        throw new ChannelWorkerControlError(
          'channel_worker_start_failed',
          errorMessage(error),
          cleanupError
            ? { rolledBack: false, rollbackError: errorMessage(cleanupError) }
            : { rolledBack: !initial },
        );
      }
      group = candidate;
      for (const workspaceCwd of workspaceDrains) {
        candidate.beginWorkspaceDrain(workspaceCwd);
      }
      notify();
      try {
        await candidate.start();
      } catch (error) {
        const startupDetails = startupFailureDetails(error);
        let cleanupError: unknown;
        try {
          await candidate.stop();
        } catch (stopError) {
          cleanupError = stopError;
        }
        if (!cleanupError) {
          if (!initial) {
            try {
              release();
            } catch (releaseError) {
              cleanupError = releaseError;
            }
          }
          if (!cleanupError) group = undefined;
        }
        setTransition('idle');
        throw new ChannelWorkerControlError(
          'channel_worker_start_failed',
          errorMessage(error),
          cleanupError
            ? {
                rolledBack: false,
                rollbackError: errorMessage(cleanupError),
                ...startupDetails,
              }
            : { rolledBack: true, ...startupDetails },
        );
      }
      commit(selection, targetGroups);
      return {
        changed: true,
        replaced: false,
        partial: isPartial(candidate.snapshots()),
        state: snapshot(),
        created: enabling,
      };
    }

    try {
      const result = await group.reconcile(targetGroups, {
        onRollingBack: () => setTransition('rolling_back', selection),
      });
      commit(selection, targetGroups);
      return {
        changed: result.changed || !sameSelection,
        replaced: !sameSelection,
        partial: isPartial(result.workers),
        state: snapshot(),
        created: enabling,
      };
    } catch (error) {
      setTransition('idle');
      throw classifyFailure(error, 'channel_worker_start_failed');
    }
  };

  // 【補足】確定済みのチャネル名一覧。`all` 選択の場合は名前が設定に現れないので、
  // 実際のワーカーが要求・接続しているチャネル名を集めて返す。
  const committedChannelNames = (): string[] => {
    if (!committedSelection) return [];
    if (committedSelection.mode === 'names') {
      return [...committedSelection.names];
    }
    const names = new Set<string>();
    for (const worker of group?.snapshots() ?? []) {
      for (const name of worker.requestedChannels ?? worker.channels) {
        names.add(name);
      }
    }
    return [...names];
  };

  // 【補足】稼働中のワーカーの中で、指定チャネルを持つものがちょうど 1 つで、期待したワークスペースのものかを検証する。
  const assertCommittedOwner = (
    requiredOwner: ChannelWorkerRequiredOwner,
  ): void => {
    const owners = (group?.snapshots() ?? []).filter(
      (worker) =>
        worker.adapters?.some(
          (adapter) => adapter.name === requiredOwner.name,
        ) ||
        worker.requestedChannels?.includes(requiredOwner.name) ||
        worker.channels.includes(requiredOwner.name),
    );
    if (
      owners.length !== 1 ||
      owners[0]!.workspaceCwd !== requiredOwner.workspaceCwd
    ) {
      throw new ChannelWorkerControlError(
        'channel_runtime_owner_mismatch',
        `Channel "${requiredOwner.name}" does not have one confirmed runtime owner in workspace "${requiredOwner.workspaceCwd}".`,
      );
    }
  };

  // 【補足】全ワーカーを停止し lease を解放して、選択を「なし」で確定する（レーン内から呼ばれる）。
  const stopSelectionNow = async (): Promise<ChannelWorkerStopResult> => {
    const hadState = group !== undefined || leaseReserved;
    if (!hadState) {
      return { changed: false, state: snapshot() };
    }
    setTransition('stopping');
    try {
      if (group) {
        await group.stop();
        group = undefined;
      }
      release();
    } catch (error) {
      setTransition('idle');
      throw classifyFailure(error, 'channel_worker_stop_failed');
    }
    commit(undefined, []);
    return { changed: hadState, state: snapshot() };
  };

  const manager: ChannelWorkerManager = {
    async startInitial(selection) {
      if (draining) throw drainingError();
      await enqueue(async () => {
        await applySelection(selection, true);
      });
    },
    // 【補足】以下の公開メソッドは共通して、draining なら即座に拒否し、そうでなければ enqueue で
    // レーンに積んで直列実行する（setSelection は選択の丸ごと置き換え）。
    setSelection(selection, requiredOwner) {
      if (draining) {
        return Promise.reject(drainingError());
      }
      return enqueue(async () => {
        if (!requiredOwner) return applySelection(selection, false);
        const targetGroups = await opts.resolveGroups(selection, 'set');
        assertRequiredOwner(targetGroups, requiredOwner);
        if (hardKilled) throw drainingError();
        return applySelection(selection, false, targetGroups);
      });
    },
    addChannels(names, options = {}) {
      if (draining) {
        return Promise.reject(drainingError());
      }
      return enqueue(async () => {
        const unchanged = () => ({ changed: false, state: snapshot() });
        if (options.precondition && !options.precondition()) {
          return unchanged();
        }
        if (committedSelection?.mode === 'all') return unchanged();
        const committedNames = committedChannelNames();
        const pending = names.filter((name) => !committedNames.includes(name));
        if (pending.length === 0) return unchanged();
        return applySelection(
          { mode: 'names', names: [...committedNames, ...pending] },
          false,
        );
      });
    },
    // 【補足】1 チャネルだけを有効化・無効化する。無効化で残りが空になったら全停止する。
    setChannelEnabled(owner, enabled) {
      if (draining) {
        return Promise.reject(drainingError());
      }
      return enqueue(async () => {
        const committedNames = committedChannelNames();
        const currentlyEnabled = committedNames.includes(owner.name);
        if (currentlyEnabled) assertCommittedOwner(owner);
        if (enabled) {
          if (currentlyEnabled) {
            return {
              changed: false,
              replaced: false,
              partial: isPartial(group?.snapshots() ?? []),
              state: snapshot(),
              created: false,
            };
          }
          const selection: ServeChannelSelection = {
            mode: 'names',
            names: [...committedNames, owner.name],
          };
          const targetGroups = await opts.resolveGroups(selection, 'set');
          assertRequiredOwner(targetGroups, owner);
          if (hardKilled) throw drainingError();
          return applySelection(selection, false, targetGroups);
        }
        if (!currentlyEnabled) {
          return { changed: false, state: snapshot() };
        }
        const names = committedNames.filter((name) => name !== owner.name);
        return names.length === 0
          ? stopSelectionNow()
          : applySelection({ mode: 'names', names }, false);
      });
    },
    stopSelection() {
      if (draining) {
        return Promise.reject(drainingError());
      }
      return enqueue(stopSelectionNow);
    },
    // 【補足】確定済みの選択で全ワーカーを強制的に再起動する（【推測】設定ファイル変更の反映用）。
    // 戻り値はプライマリ（なければ先頭）のワーカーのスナップショット。
    reload() {
      if (draining) {
        return Promise.reject(drainingError());
      }
      return enqueue(async () => {
        if (!group || !committedSelection) {
          throw new ChannelWorkerControlError(
            'channel_worker_not_enabled',
            'This daemon has no channel worker to reload.',
          );
        }
        setTransition('reconciling', committedSelection);
        let targetGroups: readonly ChannelWorkspaceGroup[];
        try {
          targetGroups = await opts.resolveGroups(committedSelection, 'reload');
        } catch (error) {
          setTransition('idle');
          throw error;
        }
        if (hardKilled) throw drainingError();
        try {
          await group.reconcile(targetGroups, {
            force: true,
            onRollingBack: () =>
              setTransition('rolling_back', committedSelection),
          });
        } catch (error) {
          setTransition('idle');
          throw classifyFailure(error, 'channel_worker_start_failed');
        }
        commit(committedSelection, targetGroups);
        const snapshots = group.snapshots();
        return (
          snapshots.find((worker) => worker.primary) ??
          snapshots[0] ?? { ...DISABLED_SNAPSHOT }
        );
      });
    },
    // 【補足】指定ワークスペースのワーカーだけを強制的に再起動する。そのワークスペースが本当に
    // name のチャネルを所有していることを事前に検証する。
    reloadWorkspace(workspaceCwd, name) {
      if (draining) {
        return Promise.reject(drainingError());
      }
      return enqueue(async () => {
        if (!group || !committedSelection) {
          throw new ChannelWorkerControlError(
            'channel_worker_not_enabled',
            'This daemon has no channel worker to reload.',
          );
        }
        setTransition('reconciling', committedSelection);
        let targetGroups: readonly ChannelWorkspaceGroup[];
        try {
          targetGroups = await opts.resolveGroups(committedSelection, 'reload');
          assertRequiredOwner(targetGroups, { name, workspaceCwd });
          if (
            targetGroups.filter(
              (target) => target.workspaceCwd === workspaceCwd,
            ).length !== 1 ||
            committedGroups.filter(
              (target) => target.workspaceCwd === workspaceCwd,
            ).length !== 1
          ) {
            throw new ChannelWorkerControlError(
              'channel_runtime_owner_mismatch',
              `Workspace "${workspaceCwd}" does not own a committed channel worker.`,
            );
          }
        } catch (error) {
          setTransition('idle');
          throw error;
        }
        if (hardKilled) throw drainingError();
        try {
          await group.reconcile(targetGroups, {
            forceWorkspaceCwd: workspaceCwd,
            onRollingBack: () =>
              setTransition('rolling_back', committedSelection),
          });
        } catch (error) {
          setTransition('idle');
          throw classifyFailure(error, 'channel_worker_start_failed');
        }
        const targetGroup = targetGroups.find(
          (target) => target.workspaceCwd === workspaceCwd,
        )!;
        const nextCommittedGroups = committedGroups.map((committedGroup) =>
          committedGroup.workspaceCwd === workspaceCwd
            ? targetGroup
            : committedGroup,
        );
        commit(committedSelection, nextCommittedGroups);
        const worker = group
          .snapshots()
          .find((snapshot) => snapshot.workspaceCwd === workspaceCwd);
        if (!worker) {
          throw new ChannelWorkerControlError(
            'channel_runtime_owner_mismatch',
            `Workspace "${workspaceCwd}" has no channel worker after reload.`,
          );
        }
        return worker;
      });
    },
    state: snapshot,
    primarySnapshot: () => group?.primarySnapshot() ?? { ...DISABLED_SNAPSHOT },
    snapshots: () => group?.snapshots() ?? [],
    committedChannelNames,
    // 【補足】Webhook 投入とメッセージ配信はレーンを通さず即座にグループへ転送する（【推測】高頻度で、構成変更と直列化する必要がないため）。
    // `as ReturnType<...>` は型アサーションで、reject 済み Promise の型をメソッドの戻り値型に合わせているだけ。
    enqueueWebhookTask(task) {
      if (!group || draining) {
        return Promise.reject(
          new ChannelWebhookEnqueueError(
            'channel_worker_unavailable',
            draining
              ? 'Daemon is shutting down.'
              : 'Channel worker is not running.',
          ),
        ) as ReturnType<ChannelWorkerGroup['enqueueWebhookTask']>;
      }
      return group.enqueueWebhookTask(task);
    },
    deliverChannelMessage(workspaceCwd, request) {
      if (!group || draining) {
        return Promise.reject(
          new ChannelDeliveryError(
            'channel_worker_unavailable',
            draining
              ? 'Daemon is shutting down.'
              : 'Channel worker is not running.',
          ),
        ) as ReturnType<ChannelWorkerGroup['deliverChannelMessage']>;
      }
      return group.deliverChannelMessage(request, workspaceCwd);
    },
    // 【補足】ワークスペースの drain 開始・取り消し。グループが後で作り直されても引き継げるよう、マネージャー側でも記録する。
    beginWorkspaceDrain(workspaceCwd) {
      workspaceDrains.add(workspaceCwd);
      group?.beginWorkspaceDrain(workspaceCwd);
    },
    cancelWorkspaceDrain(workspaceCwd) {
      workspaceDrains.delete(workspaceCwd);
      group?.cancelWorkspaceDrain(workspaceCwd);
    },
    workspaceActivity(workspaceCwd) {
      return group?.workspaceActivity(workspaceCwd) ?? 0;
    },
    // 【補足】ワークスペースのワーカーを外す。permanent なら確定済みの選択・グループ構成からも
    // そのワークスペースのチャネルを取り除き、残りが空なら全停止する。グループ側の削除失敗と
    // マネージャー状態の更新失敗が両方起きた場合は AggregateError（複数のエラーを束ねる標準の例外）で両方を伝える。
    removeWorkspace(workspaceCwd, options) {
      return enqueue(async () => {
        try {
          let removalError: unknown;
          try {
            await group?.removeWorkspace(workspaceCwd, options);
          } catch (error) {
            removalError = error;
          }
          try {
            if (!options?.permanent) {
              notify();
            } else {
              const removedNames = new Set<string>();
              const nextGroups = committedGroups.filter((committedGroup) => {
                if (committedGroup.workspaceCwd !== workspaceCwd) return true;
                if (committedGroup.selection.mode === 'names') {
                  for (const name of committedGroup.selection.names) {
                    removedNames.add(name);
                  }
                }
                return false;
              });
              if (!committedSelection || committedSelection.mode === 'all') {
                commit(committedSelection, nextGroups);
              } else {
                const names = committedSelection.names.filter(
                  (name) => !removedNames.has(name),
                );
                if (names.length > 0) {
                  commit({ mode: 'names', names }, nextGroups);
                } else {
                  await stopSelectionNow();
                }
              }
            }
          } catch (error) {
            if (removalError) {
              throw new AggregateError(
                [removalError, error],
                'Failed to remove channel workspace and converge manager state.',
              );
            }
            throw error;
          }
          if (removalError) throw removalError;
        } finally {
          workspaceDrains.delete(workspaceCwd);
        }
      });
    },
    restoreWorkspace(workspaceCwd) {
      return enqueue(async () => {
        await group?.restoreWorkspace(workspaceCwd);
        notify();
      });
    },
    // 【補足】ワークスペースの登録・信頼状態の変化に追従して、確定済みの選択を再解決し reconcile する（強制再起動はしない）。
    refreshWorkspaces() {
      return enqueue(async () => {
        if (!group || !committedSelection) return;
        setTransition('reconciling', committedSelection);
        let targetGroups: readonly ChannelWorkspaceGroup[];
        try {
          targetGroups = await opts.resolveGroups(committedSelection, 'reload');
        } catch (error) {
          setTransition('idle');
          throw error;
        }
        if (hardKilled) throw drainingError();
        try {
          await group.reconcile(targetGroups);
        } catch (error) {
          setTransition('idle');
          throw classifyFailure(error, 'channel_worker_start_failed');
        }
        commit(committedSelection, targetGroups);
      });
    },
    workerChanged: notify,
    // 【補足】デーモン終了時の正常停止。draining を立てて新規操作を拒否し、レーンに積まれた操作の後で全停止する。
    shutdown() {
      draining = true;
      return enqueue(async () => {
        if (group || leaseReserved) setTransition('stopping');
        try {
          if (group) {
            await group.stop();
            group = undefined;
          }
          release();
        } catch (error) {
          setTransition('idle');
          throw classifyFailure(error, 'channel_worker_stop_failed');
        }
        commit(undefined, []);
      });
    },
    // 【補足】同期的な強制終了（run-qwen-serve.ts で drain 中に 2 回目のシグナルを受けた時など）。レーンを待たずに子プロセスを kill し、
    // hardKilled により進行中の操作も以後の await 後に中断させる。
    killAllSync() {
      draining = true;
      hardKilled = true;
      group?.killAllSync();
      pendingSelection = undefined;
      transition = 'idle';
      notify();
    },
  };
  return manager;
}
